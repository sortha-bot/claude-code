import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The remotely driven session runs with `--setting-sources ""` (no allow rules, modes, hooks or
 * plugins from the user or the repo). Deny rules only take permissions away, so they are carried
 * over: the user's `Bash(rm:*)`-style protections keep working.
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

/** `--settings` arguments carrying only the deny rules (empty when there are none). */
export function denySettingsArgs(rules: string[]): string[] {
  return rules.length > 0 ? ['--settings', JSON.stringify({ permissions: { deny: rules } })] : []
}
