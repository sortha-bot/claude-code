import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectDenyRules, denySettingsArgs } from '../src/deny-rules'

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

  test('settings args carry nothing but the deny list', () => {
    expect(denySettingsArgs([])).toEqual([])
    const args = denySettingsArgs(['Bash(rm:*)'])
    expect(args[0]).toBe('--settings')
    expect(JSON.parse(args[1]!)).toEqual({ permissions: { deny: ['Bash(rm:*)'] } })
  })
})
