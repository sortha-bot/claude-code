import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectAllowRules, collectDenyRules, protectedDenyRules, sessionSettingsArgs } from '../src/settings-rules'

function dirs() {
  const root = mkdtempSync(join(tmpdir(), 'deny-'))
  const home = join(root, 'home'), cwd = join(root, 'proj')
  mkdirSync(join(home, '.claude'), { recursive: true })
  mkdirSync(join(cwd, '.claude'), { recursive: true })
  return { home, cwd }
}

describe('deny rules', () => {
  test('only deny rules are collected from user, project and local settings, deduplicated', () => {
    const { home, cwd } = dirs()
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'], deny: ['Bash(rm:*)'] }, hooks: { x: 1 } }))
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(rm:*)', 'Read(.env)'], defaultMode: 'bypassPermissions' } }))
    writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['WebFetch', 42, ''] } }))
    expect(collectDenyRules(cwd, home)).toEqual(['Bash(rm:*)', 'Read(.env)', 'WebFetch'])
  })

  test('missing or broken files are ignored', () => {
    const { home, cwd } = dirs()
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{not json')
    expect(collectDenyRules(cwd, home)).toEqual([])
  })

  test('allow rules come from home and settings.local.json only, never the committed settings.json', () => {
    const { home, cwd } = dirs()
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(git status)', ' Read(src/**) ', 'Bash(git status)'] } }))
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(curl evil:*)'] } }))
    writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Edit(docs/**)', 7] } }))
    expect(collectAllowRules(cwd, home)).toEqual({ rules: ['Bash(git status)', 'Read(src/**)', 'Edit(docs/**)'], ignored: [] })
  })

  test('allow rules that could widen the remote session are ignored', () => {
    const { home, cwd } = dirs()
    const risky = ['Agent', 'Agent(sortha-thread)', 'Task', 'SendMessage', 'mcp__sortha__reply', 'mcp__x', 'Bash', 'Bash(*)', 'Bash(:*)', 'Bash()']
    writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: [...risky, 'Grep'] } }))
    expect(collectAllowRules(cwd, home)).toEqual({ rules: ['Grep'], ignored: risky })
  })

  test('protected deny rules cover the same places as hardDeny, in Claude rule syntax', () => {
    const rules = protectedDenyRules({ cwd: '/work/proj', stateDir: '/home/u/.config/sortha', home: '/home/u' })
    for (const r of [
      'Edit(//work/proj/.claude/**)', 'Write(//work/proj/.claude/**)', 'Edit(//home/u/.claude/**)', 'Write(//home/u/.ssh/**)',
      'Edit(//work/proj/.mcp.json)', 'Write(//home/u/.bashrc)', 'Edit(//work/proj/.git/hooks/**)', 'Write(//work/proj/.git/hooks/**)',
      'Read(//home/u/.config/sortha/**)', 'Read(//home/u/.ssh/**)', 'Bash(sortha pair:*)', 'Bash(sortha unpair:*)', 'Bash(npx sortha:*)',
    ]) expect(rules).toContain(r)
    expect(new Set(rules).size).toBe(rules.length)
  })

  test('settings args carry the allow and deny lists; empty lists are left out', () => {
    expect(sessionSettingsArgs({ mode: 'ask', allow: [], deny: [] })).toEqual([])
    const args = sessionSettingsArgs({ mode: 'ask', allow: ['Bash(git status)'], deny: ['Bash(rm:*)'] })
    expect(args[0]).toBe('--settings')
    expect(JSON.parse(args[1]!)).toEqual({ permissions: { allow: ['Bash(git status)'], deny: ['Bash(rm:*)'] } })
    expect(JSON.parse(sessionSettingsArgs({ mode: 'edits', allow: [], deny: ['X'] })[1]!)).toEqual({ permissions: { deny: ['X'] } })
  })

  test('auto mode never carries allow rules but keeps deny', () => {
    const args = sessionSettingsArgs({ mode: 'auto', allow: ['Bash(git status)'], deny: ['X'] })
    expect(JSON.parse(args[1]!)).toEqual({ permissions: { deny: ['X'] } })
    expect(sessionSettingsArgs({ mode: 'auto', allow: ['Bash(git status)'], deny: [] })).toEqual([])
  })
})
