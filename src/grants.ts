import { homedir } from 'node:os'
import { resolveReal, sanitize, within } from './policy'

export type Scope = { key: string; label: string }

const LABEL_MAX = 64
const EXACT_MAX = 60
// Anything that can chain, redirect, substitute or continue a command: such a command is never covered by a grant.
const BASH_UNSAFE = /[;&|`$()<>\n\r]/
const PLAIN_PROGRAM = /^[A-Za-z0-9._+-]+$/
// Read-only programs: one grant covers the program, as long as every argument stays inside the project folder.
const BASH_READ_ONLY = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pwd', 'tree', 'du', 'df', 'stat', 'file', 'diff', 'which', 'echo', 'date', 'uname'])
// Read-only subcommands: one grant covers `<program> <subcommand>` with any arguments except the risky options below.
const BASH_SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set(['status', 'log', 'diff', 'show', 'branch', 'blame', 'ls-files', 'grep', 'rev-parse']),
  npm: new Set(['test']),
  pnpm: new Set(['test']),
  yarn: new Set(['test']),
  bun: new Set(['test']),
}
const RISKY_OPTION = /^(--output|--ext-diff|--textconv|--exec|--config|--upload-pack|-c|-o)/
const LOCAL_ARG = (a: string): boolean => a.startsWith('-') || (!a.startsWith('/') && !a.startsWith('~') && !a.split('/').includes('..') && !/['"\\]/.test(a))
const EDIT_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' }

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const scope = (key: string, label: string): Scope => ({ key, label: sanitize(label).slice(0, LABEL_MAX) })

/**
 * Allowlist, not denylist: read-only programs and subcommands get a broad grant; any other command is granted only as the
 * exact same command line the user saw (so `find . -delete` never covers `find . -exec …`).
 */
function bashScope(command: string): Scope | null {
  const cmd = command.trim()
  if (cmd === '' || BASH_UNSAFE.test(cmd)) return null
  const tokens = cmd.split(/\s+/)
  const [first, second] = tokens as [string, string | undefined]
  if (!PLAIN_PROGRAM.test(first) || first.includes('=')) return null
  const rest = tokens.slice(1)
  if (BASH_READ_ONLY.has(first) && rest.every(LOCAL_ARG)) return scope(`bash:${first}`, first)
  const subs = BASH_SUBCOMMANDS[first]
  if (subs && second !== undefined && subs.has(second) && !tokens.slice(2).some(t => RISKY_OPTION.test(t))) {
    return scope(`bash:${first} ${second}`, `${first} ${second}`)
  }
  const exact = tokens.join(' ')
  return exact.length <= EXACT_MAX ? scope(`bash-exact:${exact}`, exact) : null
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
