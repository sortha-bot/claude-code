import { Unauthorized, type Api, type BridgeEvent } from './api'
import { subscribe } from './sse'
import type { Store } from './store'

export type Notify = (content: string, meta: Record<string, string>) => Promise<void>

export const DISCONNECTED_TEXT = 'Sortha disconnected this device. Run /sortha:pair <code> to reconnect.'

/**
 * Every field here comes from a third party (or from the user's forwarded content): angle brackets are
 * swapped for look-alikes so no field can close its block or open a forged <user_message>.
 */
export const defang = (v: string): string => v.replace(/</g, '\u2039').replace(/>/g, '\u203a')

/** repliedKnown: the replied-to message is already in this thread's local history, so its text is not repeated. */
export function formatContent(e: BridgeEvent, opts: { repliedKnown?: boolean } = {}): string {
  const note =
    e.new_thread && e.context
      ? '<notification>\n' + defang(e.context) + (e.link ? '\n' + defang(e.link) : '') + '\n</notification>\n'
      : ''
  const quote = e.quote
    ? '<quote>\n' + defang(e.quote) + '\n</quote>\n'
    : e.reply_to_text && !opts.repliedKnown
      ? '<replied_to>\n' + defang(e.reply_to_text) + '\n</replied_to>\n'
      : ''
  const body = e.forward_from
    ? '<forwarded_message>\nFrom: ' + defang(e.forward_from) + '\n\n' + defang(e.text) + '\n</forwarded_message>'
    : '<user_message>\n' + defang(e.text) + '\n</user_message>'
  const files = e.attachments && e.attachments.length > 0
    ? '\n<attachments>\n' + e.attachments.map(defang).join('\n') + '\n</attachments>'
    : ''
  return note + quote + body + files
}

const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export class Bridge {
  private readonly api: Api
  private readonly store: Store
  private readonly notify: Notify
  private readonly sleep: (ms: number) => Promise<void>
  private readonly hubUrl: string
  private readonly connectedMs: number
  private readonly disconnectedMs: number
  private readonly now: () => number

  constructor(o: {
    api: Api
    store: Store
    notify: Notify
    hubUrl: string
    sleep?: (ms: number) => Promise<void>
    /** Safety-poll periods: slow while the SSE stream is up, fast while it is not. */
    intervals?: { connectedMs: number; disconnectedMs: number }
    now?: () => number
  }) {
    this.api = o.api
    this.store = o.store
    this.notify = o.notify
    this.hubUrl = o.hubUrl
    this.sleep = o.sleep ?? defaultSleep
    this.connectedMs = o.intervals?.connectedMs ?? 60_000
    this.disconnectedMs = o.intervals?.disconnectedMs ?? 10_000
    this.now = o.now ?? Date.now
  }

  /** One non-blocking poll: notify every new event, then ack them. */
  async pollOnce(signal?: AbortSignal): Promise<void> {
    const events = await this.api.poll(signal)
    if (events.length === 0) return
    for (const e of events) {
      if (this.store.isSeen(e.event_id)) continue
      const repliedKnown = e.reply_to_message_id !== null && this.store.history(e.thread).some(r => r.message_id === e.reply_to_message_id)
      this.store.append(e.thread, {
        message_id: e.message_id,
        reply_to_message_id: e.reply_to_message_id ?? null,
        direction: 'in',
        text: e.text,
        date: new Date().toISOString(),
        quote: e.quote ?? null,
        forward_from: e.forward_from ?? null,
        attachments: e.attachments ?? [],
        context: e.context ?? null,
        link: e.link ?? null,
      })
      await this.notify(formatContent(e, { repliedKnown }), {
        thread: e.thread,
        new_thread: e.new_thread ? 'true' : 'false',
        message_id: String(e.message_id),
        stale: e.stale ? 'true' : 'false',
      })
      // Persist "seen" per event before ack so a crash cannot double-deliver.
      this.store.markSeen([e.event_id])
    }
    const ids = events.map(e => e.event_id)
    this.store.markSeen(ids)
    await this.api.ack(ids)
  }

  /**
   * Drains the inbox now, then keeps an SSE subscription to the hub; each wake event runs a poll.
   * A safety poll covers a down hub or a lost wake. Stops when `signal` aborts or the device is revoked.
   */
  async run(signal: AbortSignal): Promise<void> {
    if (!this.store.loadDevice()) return
    const stop = new AbortController()
    const onAbort = () => stop.abort()
    signal.addEventListener('abort', onAbort)
    if (signal.aborted) stop.abort()

    let connected = false
    let nudge: (() => void) | null = null
    let polling = false
    let pending = false

    const disconnect = async () => {
      if (stop.signal.aborted) return
      stop.abort()
      this.store.clearDevice()
      await this.notify(DISCONNECTED_TEXT, { thread: 'system', new_thread: 'false', message_id: '0', stale: 'false' })
    }

    // Coalesced: wakes arriving during a poll cause at most one more poll afterwards, never a parallel one.
    const trigger = async () => {
      if (polling) { pending = true; return }
      polling = true
      try {
        do {
          pending = false
          if (stop.signal.aborted) break
          try {
            await this.pollOnce(stop.signal)
          } catch (err) {
            if (err instanceof Unauthorized) { await disconnect(); break }
            // Anything else: the next wake or safety poll retries.
          }
        } while (pending)
      } finally {
        polling = false
      }
    }

    const setConnected = (v: boolean) => { connected = v; nudge?.() }

    const safetyLoop = async () => {
      while (!stop.signal.aborted) {
        await new Promise<void>(resolve => {
          const t = setTimeout(done, connected ? this.connectedMs : this.disconnectedMs)
          function done() { clearTimeout(t); nudge = null; stop.signal.removeEventListener('abort', done); resolve() }
          nudge = done
          stop.signal.addEventListener('abort', done)
        })
        if (!stop.signal.aborted) void trigger()
      }
    }

    const sseLoop = async () => {
      let backoff = 1000
      while (!stop.signal.aborted) {
        let sub
        try {
          sub = await this.api.subscription(stop.signal)
        } catch (err) {
          if (stop.signal.aborted) return
          if (err instanceof Unauthorized) { await disconnect(); return }
          await this.sleep(backoff)
          backoff = Math.min(backoff * 2, 30_000)
          continue
        }
        const conn = new AbortController()
        const onStop = () => conn.abort()
        stop.signal.addEventListener('abort', onStop)
        // Clamped: setTimeout overflows past 2^31-1 ms.
        const lifetime = Math.min(2 ** 31 - 1, Math.max(0, (sub.expires_at * 1000 - this.now()) * 0.8))
        let expired = false
        const timer = setTimeout(() => { expired = true; conn.abort() }, lifetime)
        let opened = false
        try {
          await subscribe(
            `${this.hubUrl}?topic=${encodeURIComponent(sub.topic)}`,
            sub.token,
            () => { void trigger() },
            conn.signal,
            { onOpen: () => { opened = true; backoff = 1000; setConnected(true); void trigger() } },
          )
        } catch {
          // HubAuthError or a network error: fetch a fresh subscription after the backoff.
        } finally {
          clearTimeout(timer)
          stop.signal.removeEventListener('abort', onStop)
          setConnected(false)
        }
        if (stop.signal.aborted) return
        if (expired && opened) continue
        await this.sleep(backoff)
        if (!opened) backoff = Math.min(backoff * 2, 30_000)
      }
    }

    try {
      await trigger()
      if (stop.signal.aborted) return
      await Promise.all([safetyLoop(), sseLoop()])
    } finally {
      signal.removeEventListener('abort', onAbort)
      stop.abort()
    }
  }
}
