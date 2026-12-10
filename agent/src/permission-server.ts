import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Api } from '../../plugins/sortha/server/api'
import { readInflight } from './queue'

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

export type Decision = { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }

/** Asks the user in Telegram and waits for the button. Never throws. */
export async function askPermission(
  api: PermissionApi,
  thread: string,
  args: { tool_name?: unknown; input?: unknown },
  opts: { pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Decision> {
  const pollMs = opts.pollMs ?? 2000
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const tool = str(args.tool_name) || 'tool'
  const input = args.input ?? {}

  let id: string
  try {
    id = await api.permissionCreate(thread, tool.slice(0, 64), buildSummary(tool, input))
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

/** MCP stdio server used by `claude -p --permission-prompt-tool mcp__sortha__approve`. Stdout is the protocol: print nothing. */
export async function runPermissionServer(api: PermissionApi, stateDir: string): Promise<void> {
  const mcp = new Server({ name: 'sortha', version: '0.1.0' }, { capabilities: { tools: {} } })
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: 'approve',
      description: 'Ask the user in Telegram whether Claude may use a tool',
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    }],
  }))
  mcp.setRequestHandler(CallToolRequestSchema, async req => {
    // One server lives as long as the claude process, so the thread is whatever message is in flight right now.
    const inflight = readInflight(stateDir)
    const decision: Decision = inflight
      ? await askPermission(api, inflight.thread, (req.params.arguments ?? {}) as any)
      : { behavior: 'deny', message: 'No Telegram message is being answered' }
    return { content: [{ type: 'text', text: JSON.stringify(decision) }] }
  })
  const closed = new Promise<void>(resolve => { mcp.onclose = resolve })
  await mcp.connect(new StdioServerTransport())
  process.stdin.on('end', () => process.exit(0))
  await closed
}
