import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { hostname } from 'node:os'
import type { Api } from './api'
import type { Store } from './store'
import { Tools } from './tools'
import pkg from '../package.json'
import { Sessions } from './sessions'
import { checkAgentLaunch, hardDeny, sanitize, type PolicyContext } from './policy'
import { Grants, scopeOf } from './grants'
import { routePermission, type RouteOptions, type Routed } from './routing'

/** What fits in one Telegram message (the server accepts up to 4000). Longer requests are refused, never cut. */
export const SUMMARY_MAX = 3500

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** What the user sees in Telegram for one tool call: everything that matters, never truncated. */
export function buildSummary(tool: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const diff = (e: Record<string, unknown>) => `- ${str(e.old_string)}\n+ ${str(e.new_string)}`
  let s = ''
  switch (tool) {
    case 'Bash':
      s = str(i.command)
      break
    case 'Write':
      s = str(i.file_path) + '\n' + str(i.content)
      break
    case 'Edit':
      s = str(i.file_path) + '\n' + diff(i)
      break
    case 'MultiEdit':
      s = str(i.file_path) + (Array.isArray(i.edits) ? i.edits.map(e => '\n' + diff((e ?? {}) as Record<string, unknown>)).join('') : '')
      break
    case 'NotebookEdit':
      s = (str(i.notebook_path) || str(i.file_path)) + '\n' + str(i.new_source)
      break
    case 'WebFetch':
      s = str(i.url) + (str(i.prompt) ? '\n' + str(i.prompt) : '')
      break
  }
  if (s.trim() === '') s = JSON.stringify(input ?? {})
  return sanitize(s)
}

export type PermissionApi = Pick<Api, 'permissionCreate' | 'permissionStatus' | 'permissionExpire'>

export type Decision = { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }

const TOO_LONG = 'Request too long to review in Telegram'

/**
 * Asks the user in Telegram and waits for the button. Never throws. Ids of requests still waiting are in `pending`
 * (when given), so a shutdown can expire them; a request we stop waiting for is expired on the server too.
 */
export async function askPermission(
  api: PermissionApi,
  thread: string,
  args: { tool_name?: unknown; input?: unknown },
  opts: { pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; agent?: string | null; pending?: Set<string>; scopeLabel?: string | null; onThreadAllow?: () => void } = {},
): Promise<Decision> {
  const pollMs = opts.pollMs ?? 2000
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const rawTool = str(args.tool_name) || 'tool'
  const tool = sanitize(rawTool)
  const input = args.input ?? {}

  const body = buildSummary(rawTool, input)
  const summary = opts.agent ? `[${opts.agent}] ${body}` : body
  if (summary.length > SUMMARY_MAX) return { behavior: 'deny', message: TOO_LONG }

  let id: string
  try {
    id = await api.permissionCreate(thread, tool.slice(0, 64), summary, opts.scopeLabel)
  } catch {
    return { behavior: 'deny', message: 'Could not ask in Telegram' }
  }
  opts.pending?.add(id)
  const giveUp = async (message: string): Promise<Decision> => {
    await api.permissionExpire(id).catch(() => {})
    opts.pending?.delete(id)
    return { behavior: 'deny', message }
  }

  const deadline = Date.now() + timeoutMs
  let failures = 0
  while (Date.now() < deadline) {
    await sleep(pollMs)
    try {
      const status = await api.permissionStatus(id)
      failures = 0
      if (status === 'allow_thread') {
        opts.onThreadAllow?.()
        opts.pending?.delete(id)
        return { behavior: 'allow', updatedInput: input }
      }
      if (status === 'allow') { opts.pending?.delete(id); return { behavior: 'allow', updatedInput: input } }
      if (status === 'deny') { opts.pending?.delete(id); return { behavior: 'deny', message: 'Denied in Telegram' } }
      if (status === 'expired') { opts.pending?.delete(id); return { behavior: 'deny', message: 'No answer in Telegram' } }
    } catch {
      if (++failures >= 5) return await giveUp('Could not ask in Telegram')
    }
  }
  return await giveUp('No answer in Telegram')
}

export type ApproveDeps = {
  api: PermissionApi
  policy: PolicyContext
  route: (toolUseId: string | undefined) => Promise<Routed | null>
  pending?: Set<string>
  /** What the user allowed "in this thread" so far (kept by the caller for the life of the process). */
  grants?: Grants
  ask?: Partial<Parameters<typeof askPermission>[3]>
}

const SORTHA_TELEGRAM_TOOLS = new Set(['mcp__sortha__reply', 'mcp__sortha__typing', 'mcp__sortha__thread_history'])
const deny = (message: string): Decision => ({ behavior: 'deny', message })

/** The whole decision for one `approve` call, from the local safety rules to the Telegram button. Never throws. */
export async function approve(args: { tool_name?: unknown; input?: unknown; tool_use_id?: unknown }, d: ApproveDeps): Promise<Decision> {
  const tool = typeof args.tool_name === 'string' ? args.tool_name : ''
  if (tool === '') return deny('Unknown tool')
  const input = args.input ?? {}
  const blocked = hardDeny(tool, input, d.policy)
  if (blocked) return deny(blocked)
  const allow: Decision = { behavior: 'allow', updatedInput: input }
  const caller = () => d.route(typeof args.tool_use_id === 'string' ? args.tool_use_id : undefined)
  const unknownCaller = deny('Could not tell which thread asked')

  if (tool === 'Agent' || tool === 'Task') {
    const bad = checkAgentLaunch(input)
    if (bad) return deny(bad)
    const who = await caller()
    return who?.kind === 'dispatcher' ? allow : who ? deny('Only the dispatcher may start agents') : unknownCaller
  }
  if (tool === 'SendMessage') {
    const who = await caller()
    return who?.kind === 'dispatcher' ? allow : who ? deny('Only the dispatcher may send messages to agents') : unknownCaller
  }
  if (SORTHA_TELEGRAM_TOOLS.has(tool)) {
    const who = await caller()
    if (!who) return unknownCaller
    const thread = str((input as Record<string, unknown>).thread)
    return who.kind === 'dispatcher' || who.thread === thread ? allow : deny('An agent may only use its own thread')
  }

  if (buildSummary(tool, input).length > SUMMARY_MAX) return deny(TOO_LONG)
  const who = await caller()
  if (!who) return unknownCaller
  if (who.thread === null) return deny('No Telegram message is being answered')
  const thread = who.thread
  const scope = scopeOf(tool, input, d.policy.cwd)
  if (scope && d.grants?.has(thread, scope.key)) return allow
  const onThreadAllow = scope ? () => d.grants?.add(thread, scope.key) : undefined
  return await askPermission(d.api, thread, { tool_name: tool, input }, { agent: who.agent, pending: d.pending, scopeLabel: scope?.label ?? null, onThreadAllow, ...d.ask })
}

const TOOL_NAMES = ['reply', 'typing', 'thread_history'] as const

/**
 * MCP stdio server `sortha`, started by claude once per process: `approve` (--permission-prompt-tool) plus the Telegram tools
 * `reply`, `typing`, `thread_history`. Stdout is the protocol: print nothing.
 */
export async function runPermissionServer(
  api: Api,
  store: Store,
  stateDir: string,
  route: Partial<RouteOptions> & { cwd: string } = { cwd: process.cwd() },
): Promise<void> {
  const tools = new Tools({ api, store, hostname: hostname(), startLoop: () => {} })
  const pending = new Set<string>()
  const grants = new Grants()
  const policy: PolicyContext = { cwd: route.cwd, stateDir }
  const mcp = new Server({ name: 'sortha', version: pkg.version }, { capabilities: { tools: {} } })
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'approve',
        description: 'Ask the user in Telegram whether Claude may use a tool',
        inputSchema: { type: 'object', properties: {}, additionalProperties: true },
      },
      ...tools.definitions().filter(d => (TOOL_NAMES as readonly string[]).includes(d.name)),
    ],
  }))
  mcp.setRequestHandler(CallToolRequestSchema, async req => {
    const name = req.params.name
    if (name !== 'approve') {
      if (!(TOOL_NAMES as readonly string[]).includes(name)) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
      return await tools.call(name, req.params.arguments)
    }
    const args = (req.params.arguments ?? {}) as { tool_name?: unknown; input?: unknown; tool_use_id?: unknown }
    const decision = await approve(args, {
      api,
      policy,
      pending,
      grants,
      route: id => routePermission(id, { stateDir, sessionId: null, ...route }),
    })
    return { content: [{ type: 'text', text: JSON.stringify(decision) }] }
  })

  // On shutdown, requests still waiting for a button are expired so their Telegram messages lose the buttons.
  let expiring: Promise<void> | null = null
  const expirePending = (): Promise<void> => (expiring ??= (async () => {
    const all = Promise.allSettled([...pending].map(id => api.permissionExpire(id)))
    await Promise.race([all, new Promise<void>(r => setTimeout(r, 3000))])
    pending.clear()
  })())
  const closed = new Promise<void>(resolve => { mcp.onclose = resolve })
  await mcp.connect(new StdioServerTransport())
  process.stdin.on('end', () => void expirePending().finally(() => process.exit(0)))
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void expirePending().finally(() => process.exit(0)))
  await closed
  await expirePending()
}
