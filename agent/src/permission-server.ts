import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { hostname } from 'node:os'
import type { Api } from '../../plugins/sortha/server/api'
import type { Store } from '../../plugins/sortha/server/store'
import { Tools } from '../../plugins/sortha/server/tools'
import { Sessions } from './sessions'
import { routePermission, type RouteOptions } from './routing'

const SUMMARY_MAX = 1000
const WRITE_PREVIEW = 300

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** What the user sees in Telegram for one tool call. */
export function buildSummary(tool: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  let s: string
  switch (tool) {
    case 'Bash':
      s = str(i.command)
      break
    case 'Write':
      s = str(i.file_path) + (str(i.content) ? '\n' + str(i.content).slice(0, WRITE_PREVIEW) : '')
      break
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      s = str(i.file_path) || str(i.notebook_path)
      break
    case 'WebFetch':
      s = str(i.url)
      break
    default:
      s = ''
  }
  if (s === '') s = JSON.stringify(input ?? {})
  return s.slice(0, SUMMARY_MAX)
}

export type PermissionApi = Pick<Api, 'permissionCreate' | 'permissionStatus'>

/** Orchestration and Telegram-reply tools never need a button: the real work they trigger is approved on its own. */
const AUTO_ALLOW = new Set(['Agent', 'Task', 'SendMessage', 'mcp__sortha__reply', 'mcp__sortha__typing', 'mcp__sortha__thread_history'])

export type Decision = { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }

/** Asks the user in Telegram and waits for the button. Never throws. */
export async function askPermission(
  api: PermissionApi,
  thread: string,
  args: { tool_name?: unknown; input?: unknown },
  opts: { pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; agent?: string | null } = {},
): Promise<Decision> {
  const pollMs = opts.pollMs ?? 2000
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const tool = str(args.tool_name) || 'tool'
  const input = args.input ?? {}

  let id: string
  try {
    const summary = opts.agent ? `[${opts.agent}] ${buildSummary(tool, input)}` : buildSummary(tool, input)
    id = await api.permissionCreate(thread, tool.slice(0, 64), summary.slice(0, SUMMARY_MAX))
  } catch {
    return { behavior: 'deny', message: 'Could not ask in Telegram' }
  }

  const deadline = Date.now() + timeoutMs
  let failures = 0
  while (Date.now() < deadline) {
    await sleep(pollMs)
    try {
      const status = await api.permissionStatus(id)
      failures = 0
      if (status === 'allow') return { behavior: 'allow', updatedInput: input }
      if (status === 'deny') return { behavior: 'deny', message: 'Denied in Telegram' }
    } catch {
      if (++failures >= 5) return { behavior: 'deny', message: 'Could not ask in Telegram' }
    }
  }
  return { behavior: 'deny', message: 'No answer in Telegram' }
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
  const mcp = new Server({ name: 'sortha', version: '0.2.0' }, { capabilities: { tools: {} } })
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
    if (typeof args.tool_name === 'string' && AUTO_ALLOW.has(args.tool_name)) {
      return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: args.input ?? {} }) }] }
    }
    const routed = await routePermission(typeof args.tool_use_id === 'string' ? args.tool_use_id : undefined, { stateDir, sessionId: null, ...route })
    const decision: Decision = routed
      ? await askPermission(api, routed.thread, args, { agent: routed.agent })
      : { behavior: 'deny', message: 'No Telegram message is being answered' }
    return { content: [{ type: 'text', text: JSON.stringify(decision) }] }
  })
  const closed = new Promise<void>(resolve => { mcp.onclose = resolve })
  await mcp.connect(new StdioServerTransport())
  process.stdin.on('end', () => process.exit(0))
  await closed
}
