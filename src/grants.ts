import { homedir } from 'node:os'
import { resolveReal, sanitize, within } from './policy'

export type Scope = { key: string; label: string }

const LABEL_MAX = 64
// Anything that can chain, redirect, substitute or continue a command: such a command is never covered by a grant.
const BASH_UNSAFE = /[;&|`$()<>\n\r]/
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
// Programs that run other code (or can write/execute through their arguments): one grant would cover too much.
const BASH_NEVER = new Set(['sh', 'bash', 'zsh', 'fish', 'env', 'sudo', 'xargs', 'eval', 'exec', 'nohup', 'time', 'watch', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'bun', 'deno', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'dd', 'find', 'awk', 'sed'])
const BASH_SUBCOMMAND = new Set(['git', 'npm', 'pnpm', 'yarn', 'npx', 'composer', 'docker', 'make', 'cargo', 'go', 'gh', 'kubectl'])
const EDIT_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' }

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const scope = (key: string, label: string): Scope => ({ key, label: sanitize(label).slice(0, LABEL_MAX) })

function bashScope(command: string): Scope | null {
  if (BASH_UNSAFE.test(command)) return null
  const tokens = command.trim().split(/\s+/)
  const first = tokens[0] ?? ''
  if (first === '' || ENV_ASSIGNMENT.test(first)) return null
  if (BASH_NEVER.has(first.split('/').pop()!)) return null
  if (BASH_SUBCOMMAND.has(first) && tokens[1] !== undefined) {
    if (tokens[1].startsWith('-')) return null // `git -c core.pager=...`: options before the subcommand can run code
    return scope(`bash:${first} ${tokens[1]}`, `${first} ${tokens[1]}`)
  }
  return scope(`bash:${first}`, first)
}

function fetchScope(url: string): Scope | null {
  try {
    const u = new URL(url)
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname === '') return null
    return scope(`fetch:${u.hostname}`, u.hostname)
  } catch {
    return null
  }
}

/**
 * What one «Allow in this thread» press would cover for this call, or null when the call is too open-ended to grant
 * (chained or interpreter commands, files outside the project folder, bad URLs).
 */
export function scopeOf(tool: string, input: unknown, cwd: string): Scope | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (tool === 'Bash') return bashScope(str(i.command))
  const field = EDIT_TOOLS[tool]
  if (field) {
    const path = str(i[field]) || str(i.file_path) || str(i.notebook_path)
    if (path === '') return null
    const home = homedir()
    return within(resolveReal(path, cwd, home), resolveReal(cwd, cwd, home)) ? scope('edit', 'file edits in this folder') : null
  }
  if (tool === 'WebFetch') return fetchScope(str(i.url))
  return scope(`tool:${tool}`, tool)
}

/** What the user allowed "in this thread", per thread. Lives in the permission server's memory, so it is gone when that process restarts. */
export class Grants {
  private readonly byThread = new Map<string, Set<string>>()

  has(thread: string, key: string): boolean {
    return this.byThread.get(thread)?.has(key) ?? false
  }

  add(thread: string, key: string): void {
    const keys = this.byThread.get(thread) ?? new Set<string>()
    keys.add(key)
    this.byThread.set(thread, keys)
  }
}
