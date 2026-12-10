import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readInflight } from './queue'

/**
 * Who asked for a permission:
 * - `thread`: a per-thread subagent (named `t-<thread>` at launch);
 * - `dispatcher`: the main session itself; `thread` is the message it is working on right now (null when idle).
 */
export type Routed =
  | { kind: 'thread'; thread: string; agent: string }
  | { kind: 'dispatcher'; thread: string | null; agent: null }

const AGENT_NAME = /^t-([A-Za-z0-9_-]{1,64})$/
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/

/** True when a transcript line holds a `tool_use` block with exactly this id. Internal format: any surprise is "no". */
function hasToolUse(text: string, toolUseId: string): boolean {
  if (!text.includes(toolUseId)) return false
  for (const line of text.split('\n')) {
    if (!line.includes(toolUseId)) continue
    try {
      const content = JSON.parse(line)?.message?.content
      if (Array.isArray(content) && content.some((b: any) => b?.type === 'tool_use' && b.id === toolUseId)) return true
    } catch { /* partial line still being written */ }
  }
  return false
}

const read = (file: string): string => { try { return readFileSync(file, 'utf8') } catch { return '' } }
const ls = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }

/** The subagent whose transcript made this tool call (its name comes from the sibling meta.json), or 'main' for the session's own transcript. */
export function findCaller(claudeHome: string, sessionId: string, toolUseId: string): { kind: 'thread'; thread: string } | { kind: 'main' } | { kind: 'subagent-unnamed' } | null {
  if (!SESSION_ID.test(sessionId)) return null
  const projects = join(claudeHome, 'projects')
  const dirs = ls(projects)
  for (const d of dirs) {
    const sub = join(projects, d, sessionId, 'subagents')
    for (const n of ls(sub)) {
      if (!n.startsWith('agent-') || !n.endsWith('.jsonl')) continue
      if (!hasToolUse(read(join(sub, n)), toolUseId)) continue
      const metaFile = join(sub, n.replace(/\.jsonl$/, '.meta.json'))
      if (!existsSync(metaFile)) return { kind: 'subagent-unnamed' }
      try {
        const m = AGENT_NAME.exec(String(JSON.parse(read(metaFile))?.description ?? ''))
        return m ? { kind: 'thread', thread: m[1]! } : { kind: 'subagent-unnamed' }
      } catch { return { kind: 'subagent-unnamed' } }
    }
  }
  for (const d of dirs) {
    if (hasToolUse(read(join(projects, d, `${sessionId}.jsonl`)), toolUseId)) return { kind: 'main' }
  }
  return null
}

export type RouteOptions = {
  stateDir: string
  sessionId: string | null
  /** Default ~/.claude */
  claudeHome?: string
  /** How long to wait for a lagging transcript (default 3 s). */
  waitMs?: number
  stepMs?: number
}

/** Positive lookups by tool_use_id: ids are unique, so a hit never changes. */
const cache = new Map<string, Routed>()

/**
 * Which Telegram thread a permission request belongs to, found by the tool_use_id in the session's transcripts.
 * Anything that cannot be tied to a transcript is null (the caller must deny): no fallback to "the last thread".
 */
export async function routePermission(toolUseId: string | undefined, o: RouteOptions): Promise<Routed | null> {
  if (!toolUseId || !o.sessionId) return null
  const key = `${o.sessionId}:${toolUseId}`
  const cached = cache.get(key)
  if (cached?.kind === 'thread') return cached
  if (cached) return { ...cached, thread: readInflight(o.stateDir)?.thread ?? null } // the dispatcher's current message may differ
  const home = o.claudeHome ?? join(homedir(), '.claude')
  const deadline = Date.now() + (o.waitMs ?? 3000)
  for (;;) {
    const hit = findCaller(home, o.sessionId, toolUseId)
    if (hit?.kind === 'thread') {
      const r: Routed = { kind: 'thread', thread: hit.thread, agent: `t-${hit.thread}` }
      cache.set(key, r)
      return r
    }
    if (hit?.kind === 'subagent-unnamed') return null // a subagent we did not launch
    if (hit?.kind === 'main') {
      const r: Routed = { kind: 'dispatcher', thread: readInflight(o.stateDir)?.thread ?? null, agent: null }
      cache.set(key, r)
      return r
    }
    if (Date.now() >= deadline) return null
    await new Promise<void>(r => setTimeout(r, o.stepMs ?? 200))
  }
}

export const clearRouteCache = (): void => cache.clear()
