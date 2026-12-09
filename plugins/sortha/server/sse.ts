export class HubAuthError extends Error {
  constructor() { super('hub_auth') }
}

export type SseState = { buffer: string; data: string[] }

/** Upper bound for buffered, not yet dispatched data; a stream exceeding it is garbage or hostile. */
export const MAX_SSE_BUFFER = 64 * 1024

export const newSseState = (): SseState => ({ buffer: '', data: [] })

/** Pure incremental SSE parser: feed chunks, get the data payloads of completed events. */
export function parseSse(chunk: string, state: SseState): { events: string[]; state: SseState } {
  const parts = (state.buffer + chunk).split(/\r\n|\n|\r/)
  const buffer = parts.pop() ?? ''
  const data = [...state.data]
  const events: string[] = []
  for (const line of parts) {
    if (line === '') {
      if (data.length > 0) events.push(data.join('\n'))
      data.length = 0
    } else if (line.startsWith('data:')) {
      const v = line.slice(5)
      data.push(v.startsWith(' ') ? v.slice(1) : v)
    }
    // ':' comments and other fields (event, id, retry) are ignored.
  }
  const size = buffer.length + data.reduce((n, d) => n + d.length, 0)
  if (size > MAX_SSE_BUFFER) return { events, state: newSseState() }
  return { events, state: { buffer, data } }
}

/**
 * Holds one SSE connection to the hub. Resolves when the stream ends, is aborted or goes silent
 * for `idleMs`; throws HubAuthError on 401/403. Event bodies are passed on, never logged.
 */
export async function subscribe(
  url: string,
  token: string,
  onEvent: (data: string) => void,
  signal: AbortSignal,
  opts: { onOpen?: () => void; idleMs?: number } = {},
): Promise<void> {
  const idle = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(), opts.idleMs ?? 120_000)
  }
  const sig = AbortSignal.any([signal, idle.signal])
  try {
    arm()
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      signal: sig,
      redirect: 'error',
    })
    if (res.status === 401 || res.status === 403) throw new HubAuthError()
    if (!res.ok || !res.body) throw new Error(`hub status ${res.status}`)
    opts.onOpen?.()
    const decoder = new TextDecoder()
    let state = newSseState()
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      arm()
      const r = parseSse(decoder.decode(chunk, { stream: true }), state)
      state = r.state
      for (const e of r.events) onEvent(e)
    }
  } catch (err) {
    if (err instanceof HubAuthError) throw err
    if (sig.aborted) return
    throw err
  } finally {
    clearTimeout(timer)
  }
}
