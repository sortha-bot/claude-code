export type BridgeEvent = {
  type: 'message'
  event_id: string
  thread: string
  new_thread: boolean
  message_id: number
  reply_to_message_id: number | null
  text: string
  /** Fragment of the replied-to message the user quoted in Telegram, if any. */
  quote?: string | null
  /** Author of a message the user forwarded (someone else's text); null if not a forward. */
  forward_from?: string | null
  /** Text of the message being replied to, as Telegram embeds it in the update. */
  reply_to_text?: string | null
  /** Descriptions of attached files (photo, document "x.pdf" (application/pdf), voice message (7 s)…); Claude cannot see them. */
  attachments?: string[]
  context: string | null
  link: string | null
  stale: boolean
}

export class InvalidCode extends Error {
  constructor() { super('invalid_code') }
}
export class Unauthorized extends Error {
  constructor() { super('unauthorized') }
}
export class ApiError extends Error {
  constructor(public readonly status: number, public readonly partialMessageIds: number[] = []) {
    super(`api error ${status}`)
  }
}

/** HTTP client for the Sortha bridge API. Errors never carry request or response text. */
export class Api {
  constructor(private readonly baseUrl: string, private readonly token: () => string | null) {}

  private async call(
    method: string,
    path: string,
    body?: unknown,
    opts: { auth?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ status: number; json: any }> {
    const headers: Record<string, string> = {}
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (opts.auth !== false) {
      const t = this.token()
      if (t) headers['x-bridge-token'] = t
    }
    const signals = [AbortSignal.timeout(opts.timeoutMs ?? 30_000)]
    if (opts.signal) signals.push(opts.signal)
    const res = await fetch(this.baseUrl.replace(/\/+$/, '') + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any(signals),
      redirect: 'error',
    })
    const json = await res.json().catch(() => null)
    return { status: res.status, json }
  }

  private async authed(method: string, path: string, body?: unknown, opts = {}): Promise<any> {
    const { status, json } = await this.call(method, path, body, opts)
    if (status === 401) throw new Unauthorized()
    if (status < 200 || status >= 300) {
      const ids = status === 502 && Array.isArray(json?.message_ids) ? (json.message_ids as number[]) : []
      throw new ApiError(status, ids)
    }
    return json
  }

  async pair(code: string, name: string): Promise<string> {
    const { status, json } = await this.call('POST', '/api/bridge/pair', { code, name }, { auth: false })
    if (status === 400 && json?.error === 'invalid_code') throw new InvalidCode()
    if (status !== 200 || typeof json?.token !== 'string') throw new ApiError(status)
    return json.token
  }

  /** Non-blocking: returns whatever is queued right now. */
  async poll(signal?: AbortSignal): Promise<BridgeEvent[]> {
    const json = await this.authed('GET', '/api/bridge/poll?wait=0', undefined, { signal })
    return Array.isArray(json?.events) ? (json.events as BridgeEvent[]) : []
  }

  async subscription(signal?: AbortSignal): Promise<{ topic: string; token: string; expires_at: number }> {
    const json = await this.authed('GET', '/api/bridge/subscription', undefined, { signal })
    if (typeof json?.topic !== 'string' || typeof json?.token !== 'string' || typeof json?.expires_at !== 'number') {
      throw new ApiError(200)
    }
    return { topic: json.topic, token: json.token, expires_at: json.expires_at }
  }

  async ack(ids: string[]): Promise<void> {
    await this.authed('POST', '/api/bridge/ack', { event_ids: ids })
  }

  async reply(thread: string, text: string, replyTo?: number | null): Promise<number[]> {
    const body: Record<string, unknown> = { thread, text }
    if (replyTo != null) body.reply_to = replyTo
    const json = await this.authed('POST', '/api/bridge/reply', body)
    return Array.isArray(json?.message_ids) ? (json.message_ids as number[]) : []
  }

  async typing(thread: string): Promise<void> {
    await this.authed('POST', '/api/bridge/typing', { thread })
  }

  /** Asks the user (Telegram buttons) whether Claude may use a tool; returns the request id. */
  async permissionCreate(thread: string, toolName: string, summary: string, scopeLabel?: string | null): Promise<string> {
    const body: Record<string, unknown> = { thread, tool_name: toolName, summary }
    if (scopeLabel != null) body.scope_label = scopeLabel
    const json = await this.authed('POST', '/api/bridge/permissions', body)
    if (typeof json?.id !== 'string') throw new ApiError(201)
    return json.id
  }

  async permissionStatus(id: string): Promise<'pending' | 'allow' | 'allow_thread' | 'deny' | 'expired'> {
    const json = await this.authed('GET', `/api/bridge/permissions/${encodeURIComponent(id)}`)
    return ['allow', 'allow_thread', 'deny', 'expired'].includes(json?.status) ? json.status : 'pending'
  }

  /** The caller stopped waiting: expires a still-pending request and takes the buttons off the Telegram message. */
  async permissionExpire(id: string): Promise<void> {
    await this.authed('DELETE', `/api/bridge/permissions/${encodeURIComponent(id)}`, undefined, { timeoutMs: 5000 })
  }

  async unpair(): Promise<void> {
    await this.authed('DELETE', '/api/bridge/device')
  }
}
