import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

export type PolicyContext = { cwd: string; stateDir: string; home?: string }

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Resolves a path to an absolute one, following symlinks as far as the path exists (the rest is appended as is). */
export function resolveReal(p: string, cwd: string, home: string): string {
  const expanded = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p
  const abs = resolve(cwd, expanded)
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try { return join(realpathSync(cur), ...tail.reverse()) } catch { /* not there (yet) */ }
    const up = dirname(cur)
    if (up === cur) return abs
    tail.push(basename(cur))
    cur = up
  }
}

export const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)

/** Files and folders a remotely driven Claude must never write: its own configuration, hooks, credentials and the agent's state. */
export function protectedPaths(c: PolicyContext): { dirs: string[]; files: string[] } {
  const home = c.home ?? homedir()
  const dirs = [join(c.cwd, '.claude'), join(home, '.claude'), c.stateDir, join(home, '.ssh'), join(home, '.config', 'fish')]
  const files = [join(c.cwd, '.mcp.json'), join(home, '.claude.json'), ...['.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile', '.bash_login', '.zshenv'].map(f => join(home, f))]
  const real = (p: string) => resolveReal(p, c.cwd, home)
  return { dirs: [...new Set([...dirs, ...dirs.map(real)])], files: [...new Set([...files, ...files.map(real)])] }
}

const inGitHooks = (p: string): boolean => /(^|\/)\.git\/hooks(\/|$)/.test(p.split(sep).join('/'))

export function isProtectedPath(path: string, c: PolicyContext): boolean {
  const home = c.home ?? homedir()
  const { dirs, files } = protectedPaths(c)
  for (const p of new Set([resolve(c.cwd, path.startsWith('~') ? join(home, path.slice(1)) : path), resolveReal(path, c.cwd, home)])) {
    if (dirs.some(d => within(p, d)) || files.includes(p) || inGitHooks(p)) return true
  }
  return false
}

const FILE_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' }

const BASH_MARKERS = ['.config/sortha', 'sortha pair', 'sortha unpair', 'device.json']

/**
 * Requests that are refused outright, without a button: the user could be talked into pressing Allow on something that
 * lets the remote session take over this machine or this agent (configs, hooks, the device token, re-pairing).
 * @returns the reason, or null when the request may go on.
 */
export function hardDeny(tool: string, input: unknown, c: PolicyContext): string | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const blocked = (what: string) => `Blocked for safety: ${what} is not allowed from a remote session.`
  if (/__(un)?pair$/.test(tool)) return blocked('pairing or unpairing a device')
  const field = FILE_TOOLS[tool]
  if (field) {
    const path = str(i[field]) || str(i.file_path) || str(i.notebook_path)
    if (path !== '' && isProtectedPath(path, c)) return blocked('changing Claude/agent configuration, hooks, shell startup files or SSH keys')
  }
  if (tool === 'Bash') {
    const cmd = str(i.command)
    const lower = cmd.toLowerCase()
    if (cmd.includes(c.stateDir) || BASH_MARKERS.some(m => lower.includes(m))) return blocked('a command touching the Sortha agent state or pairing')
  }
  return null
}

const AGENT_LAUNCH_KEYS = new Set(['description', 'prompt', 'subagent_type', 'name', 'run_in_background', 'model'])
const THREAD_AGENT_NAME = /^t-[A-Za-z0-9_-]{1,64}$/

/** The dispatcher may only start `sortha-thread` agents named `t-<thread>`, with nothing else in the call. @returns a deny reason, or null. */
export function checkAgentLaunch(input: unknown): string | null {
  const i = (input && typeof input === 'object' ? input : null) as Record<string, unknown> | null
  const bad = (why: string) => `Agent launch refused: ${why}`
  if (!i) return bad('no input')
  if (i.subagent_type !== 'sortha-thread') return bad('only sortha-thread agents may be started')
  if (typeof i.name !== 'string' || !THREAD_AGENT_NAME.test(i.name)) return bad('name must be t-<thread id>')
  if (i.description !== undefined && (typeof i.description !== 'string' || !THREAD_AGENT_NAME.test(i.description))) return bad('description must be t-<thread id>')
  const extra = Object.keys(i).filter(k => !AGENT_LAUNCH_KEYS.has(k))
  if (extra.length > 0) return bad('unexpected fields')
  return null
}

/** Visible stand-ins for characters that can hide what a request really does. */
export function sanitize(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠⁦-⁩﻿]/g, ch =>
    `\\u{${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}`)
}
