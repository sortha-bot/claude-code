import { Unauthorized, type Api, type BridgeEvent } from './api'
import type { Store } from './store'

export type Notify = (content: string, meta: Record<string, string>) => Promise<void>

export const DISCONNECTED_TEXT = 'Sortha disconnected this device. Run /sortha:pair <code> to reconnect.'

/** repliedKnown: the replied-to message is already in this thread's local history, so its text is not repeated. */
export function formatContent(e: BridgeEvent, opts: { repliedKnown?: boolean } = {}): string {
  const note =
    e.new_thread && e.context
      ? '<notification>\n' + e.context + (e.link ? '\n' + e.link : '') + '\n</notification>\n'
      : ''
  const quote = e.quote
    ? '<quote>\n' + e.quote + '\n</quote>\n'
    : e.reply_to_text && !opts.repliedKnown
      ? '<replied_to>\n' + e.reply_to_text + '\n</replied_to>\n'
      : ''
  const body = e.forward_from
    ? '<forwarded_message>\nFrom: ' + e.forward_from + '\n\n' + e.text + '\n</forwarded_message>'
    : '<user_message>\n' + e.text + '\n</user_message>'
  return note + quote + body
}

const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export class Bridge {
  private readonly api: Api
  private readonly store: Store
  private readonly notify: Notify
  private readonly sleep: (ms: number) => Promise<void>

  constructor(o: { api: Api; store: Store; notify: Notify; sleep?: (ms: number) => Promise<void> }) {
    this.api = o.api
    this.store = o.store
    this.notify = o.notify
    this.sleep = o.sleep ?? defaultSleep
  }

  async pollOnce(wait: number, signal?: AbortSignal): Promise<void> {
    const events = await this.api.poll(wait, signal)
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

  async run(signal: AbortSignal): Promise<void> {
    let backoff = 1000
    while (!signal.aborted && this.store.loadDevice()) {
      try {
        await this.pollOnce(25, signal)
        backoff = 1000
      } catch (err) {
        if (signal.aborted) return
        if (err instanceof Unauthorized) {
          this.store.clearDevice()
          await this.notify(DISCONNECTED_TEXT, {
            thread: 'system', new_thread: 'false', message_id: '0', stale: 'false',
          })
          return
        }
        await this.sleep(backoff)
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
  }
}
