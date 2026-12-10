import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { protectedPaths, type PolicyContext } from './policy'

export type Mode = 'ask' | 'edits' | 'auto'

/**
 * The remotely driven session runs with `--setting-sources ""` (no allow rules, modes, hooks or
 * plugins from the user or the repo). Deny rules only take permissions away, so they are carried
 * over: the user's `Bash(rm:*)`-style protections keep working. A small, remotely safe subset of the allow rules is carried too
 * (see collectAllowRules).
 */
export function collectDenyRules(cwd: string, home: string = homedir()): string[] {
  const files = [
    join(home, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.local.json'),
  ]
  const rules = new Set<string>()
  for (const file of files) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      continue // missing or invalid: nothing to carry over
    }
    const deny = (parsed as { permissions?: { deny?: unknown } })?.permissions?.deny
    if (!Array.isArray(deny)) continue
    for (const rule of deny) if (typeof rule === 'string' && rule.trim() !== '') rules.add(rule.trim())
  }
  return [...rules]
}

const ALLOW_TOOLS = new Set(['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Glob', 'Grep', 'LS'])
const BARE_BASH = new Set(['Bash', 'Bash(*)', 'Bash(:*)', 'Bash()'])

/**
 * Allow rules worth carrying into the remote session: only from the user's own settings (home) and the local, uncommitted
 * project file, never from the committed `.claude/settings.json` (anyone who can push can edit it). Only plain tools are kept;
 * Agent, Task, SendMessage, MCP tools and a blanket Bash allow could undo the dispatcher/thread rules and go to `ignored`.
 */
export function collectAllowRules(cwd: string, home: string = homedir()): { rules: string[]; ignored: string[] } {
  const files = [join(home, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')]
  const rules = new Set<string>()
  const ignored = new Set<string>()
  for (const file of files) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const allow = (parsed as { permissions?: { allow?: unknown } })?.permissions?.allow
    if (!Array.isArray(allow)) continue
    for (const raw of allow) {
      if (typeof raw !== 'string' || raw.trim() === '') continue
      const rule = raw.trim()
      const tool = rule.split('(')[0]!.trim()
      ;(ALLOW_TOOLS.has(tool) && !BARE_BASH.has(rule) ? rules : ignored).add(rule)
    }
  }
  return { rules: [...rules], ignored: [...ignored] }
}

/** Deny rules for what `hardDeny` blocks, so the same things stay blocked in modes where claude does not ask us (edits, auto). */
export function protectedDenyRules(c: PolicyContext): string[] {
  const { dirs, files } = protectedPaths(c)
  const rules = new Set<string>()
  for (const d of dirs) for (const t of ['Edit', 'Write']) rules.add(`${t}(/${d}/**)`)
  for (const f of files) for (const t of ['Edit', 'Write']) rules.add(`${t}(/${f})`)
  for (const t of ['Edit', 'Write']) rules.add(`${t}(/${join(c.cwd, '.git', 'hooks')}/**)`)
  rules.add(`Read(/${c.stateDir}/**)`)
  rules.add(`Read(/${join(c.home ?? homedir(), '.ssh')}/**)`) // a broad user `Read(~/**)` allow must not reach SSH keys
  for (const cmd of ['sortha pair', 'sortha unpair', 'npx sortha']) rules.add(`Bash(${cmd}:*)`)
  return [...rules]
}

/** `--settings` arguments carrying the allow and deny rules (allow is dropped in auto mode; empty when there is nothing). */
export function sessionSettingsArgs(o: { mode: Mode; allow: string[]; deny: string[] }): string[] {
  const permissions: { allow?: string[]; deny?: string[] } = {}
  if (o.mode !== 'auto' && o.allow.length > 0) permissions.allow = o.allow
  if (o.deny.length > 0) permissions.deny = o.deny
  return Object.keys(permissions).length > 0 ? ['--settings', JSON.stringify({ permissions })] : []
}
