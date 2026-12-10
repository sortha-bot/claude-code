import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readInflight, readLastThread } from './queue'

export type Routed = { thread: string; agent: string | null }

/** Claude Code keeps transcripts under ~/.claude/projects/<cwd with "/" and "." replaced by "-">. */
export const projectDirName = (cwd: string): string => cwd.replace(/[/.]/g, '-')

const AGENT_NAME = /^t-([A-Za-z0-9_-]{1,64})$/

/** Looks for the subagent transcript that contains `toolUseId`; its sibling meta.json holds the agent name given at launch. Internal format: any surprise is just "not found". */
export function threadFromSubagent(dir: string, toolUseId: string): Routed | null {
  let names: string[]
  try { names = readdirSync(dir) } catch { return null }
  for (const n of names) {
    if (!n.startsWith('agent-') || !n.endsWith('.jsonl')) continue
    try {
      if (!readFileSync(join(dir, n), 'utf8').includes(toolUseId)) continue
      const metaFile = join(dir, n.replace(/\.jsonl$/, '.meta.json'))
      if (!existsSync(metaFile)) continue
      const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
      const m = AGENT_NAME.exec(typeof meta?.description === 'string' ? meta.description : '')
      if (m) return { thread: m[1]!, agent: `t-${m[1]}` }
    } catch { /* unreadable file: next one */ }
  }
  return null
}

export type RouteOptions = {
  stateDir: string
  sessionId: string | null
  cwd: string
  /** Default ~/.claude */
  claudeHome?: string
  /** How long to wait for a lagging transcript. */
  waitMs?: number
  stepMs?: number
}

/** Which Telegram thread a permission request belongs to: its subagent, else the in-flight message, else the last user message. */
export async function routePermission(toolUseId: string | undefined, o: RouteOptions): Promise<Routed | null> {
  if (toolUseId && o.sessionId) {
    const dir = join(o.claudeHome ?? join(homedir(), '.claude'), 'projects', projectDirName(o.cwd), o.sessionId, 'subagents')
    const deadline = Date.now() + (o.waitMs ?? 2000)
    for (;;) {
      const hit = threadFromSubagent(dir, toolUseId)
      if (hit) return hit
      if (Date.now() >= deadline) break
      await new Promise<void>(r => setTimeout(r, o.stepMs ?? 200))
    }
  }
  const thread = readInflight(o.stateDir)?.thread ?? readLastThread(o.stateDir)
  return thread ? { thread, agent: null } : null
}
