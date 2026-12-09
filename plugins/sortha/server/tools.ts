import { z } from 'zod'
import { Api, ApiError, InvalidCode, Unauthorized } from './api'
import { DISCONNECTED_TEXT } from './bridge'
import type { Store, HistoryRecord } from './store'

export const NOT_PAIRED = 'Not paired. Run /sortha:pair <code> first.'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> }

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

const threadArg = z.object({ thread: z.string().min(1) })
const schemas = {
  pair: z.object({ code: z.string().min(1) }),
  reply: z.object({ thread: z.string().min(1), text: z.string().min(1), reply_to: z.number().int().optional() }),
  typing: threadArg,
  thread_history: threadArg,
  unpair: z.object({}),
}

export class Tools {
  private readonly api: Api
  private readonly store: Store
  private readonly hostname: string
  private readonly startLoop: () => void
  private readonly stopLoop: () => void

  constructor(o: { api: Api; store: Store; hostname: string; startLoop: () => void; stopLoop?: () => void }) {
    this.api = o.api
    this.store = o.store
    this.hostname = o.hostname
    this.startLoop = o.startLoop
    this.stopLoop = o.stopLoop ?? (() => {})
  }

  definitions(): ToolDef[] {
    const thread = { type: 'string', description: 'Thread id from the channel message' }
    return [
      {
        name: 'pair',
        description: 'Pair this computer with the Sortha Telegram bot using a one-time code from /claude',
        inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      },
      {
        name: 'reply',
        description: 'Send a message to the user in a Telegram thread. Defaults to replying to the latest incoming message of that thread.',
        inputSchema: {
          type: 'object',
          properties: {
            thread,
            text: { type: 'string' },
            reply_to: { type: 'number', description: 'Telegram message_id to reply to (optional)' },
          },
          required: ['thread', 'text'],
        },
      },
      {
        name: 'typing',
        description: 'Show the typing indicator in a Telegram thread',
        inputSchema: { type: 'object', properties: { thread }, required: ['thread'] },
      },
      {
        name: 'thread_history',
        description: 'Local history of a thread, root first: [{message_id, reply_to_message_id, direction, text, date}]',
        inputSchema: { type: 'object', properties: { thread }, required: ['thread'] },
      },
      {
        name: 'unpair',
        description: 'Disconnect this computer from the Sortha bot',
        inputSchema: { type: 'object', properties: {} },
      },
    ]
  }

  async call(name: string, args: unknown): Promise<ToolResult> {
    if (!(name in schemas)) return fail(`Unknown tool: ${name}`)
    const key = name as keyof typeof schemas
    const parsed = schemas[key].safeParse(args ?? {})
    if (key !== 'pair' && !this.store.loadDevice()) return fail(NOT_PAIRED)
    if (!parsed.success) return fail('Invalid arguments.')
    const a = parsed.data as any
    try {
      switch (key) {
        case 'pair': return await this.pair(a.code)
        case 'reply': return await this.reply(a.thread, a.text, a.reply_to)
        case 'typing':
          await this.api.typing(a.thread)
          return ok('typing')
        case 'thread_history':
          return ok(JSON.stringify(this.store.history(a.thread)))
        case 'unpair': return await this.unpair()
      }
    } catch (err) {
      if (err instanceof Unauthorized) {
        this.store.clearDevice()
        return fail(DISCONNECTED_TEXT)
      }
      if (err instanceof ApiError) return fail(`Sortha API error (${err.status}).`)
      return fail('Could not reach Sortha. Try again.')
    }
  }

  private async pair(code: string): Promise<ToolResult> {
    try {
      const token = await this.api.pair(code.trim(), this.hostname)
      this.store.saveDevice({ token, name: this.hostname })
    } catch (err) {
      if (err instanceof InvalidCode) return fail('Invalid or expired code. Send /claude to the bot for a new one.')
      throw err
    }
    this.startLoop()
    return ok(`Paired as ${this.hostname}.`)
  }

  private async reply(thread: string, text: string, replyTo?: number): Promise<ToolResult> {
    const target = replyTo ?? this.store.lastIncoming(thread) ?? undefined
    const record = (ids: number[], first: number | undefined) => {
      let prev = first ?? null
      ids.forEach((id, i) => {
        const rec: HistoryRecord = {
          message_id: id, reply_to_message_id: prev, direction: 'out',
          text: i === 0 ? text : '', date: new Date().toISOString(),
        }
        this.store.append(thread, rec)
        prev = id
      })
    }
    try {
      const ids = await this.api.reply(thread, text, target)
      record(ids, target)
      return ok(`sent, message_ids=${ids.join(',')}`)
    } catch (err) {
      if (err instanceof ApiError && err.status === 502) {
        record(err.partialMessageIds, target)
        return fail(
          `telegram_failed: message was not fully delivered (sent message_ids=${err.partialMessageIds.join(',') || 'none'}).`,
        )
      }
      if (err instanceof ApiError && err.status === 404) return fail('Thread not found.')
      throw err
    }
  }

  private async unpair(): Promise<ToolResult> {
    this.stopLoop()
    try {
      await this.api.unpair()
    } catch (err) {
      if (!(err instanceof Unauthorized)) {
        this.startLoop()
        throw err
      }
    }
    this.store.clearDevice()
    return ok('Unpaired.')
  }
}
