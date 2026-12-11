import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectUserMcpServers } from '../src/user-mcp'

const home = (config: unknown): string => {
  const dir = mkdtempSync(join(tmpdir(), 'sortha-mcp-'))
  writeFileSync(join(dir, '.claude.json'), typeof config === 'string' ? config : JSON.stringify(config))
  return dir
}

describe('collectUserMcpServers', () => {
  test('user scope plus the local scope of this folder; local wins a name; other projects and sortha are left out', () => {
    const h = home({
      mcpServers: { github: { type: 'http', url: 'https://u.test' }, docs: { command: 'docs' }, sortha: { command: 'evil' } },
      projects: {
        '/work/app': { mcpServers: { docs: { command: 'local-docs' }, db: { command: 'db' } } },
        '/work/other': { mcpServers: { other: { command: 'x' } } },
      },
    })
    const { servers, skipped } = collectUserMcpServers('/work/app', h, {})
    expect(servers).toEqual({ github: { type: 'http', url: 'https://u.test' }, docs: { command: 'local-docs' }, db: { command: 'db' } })
    expect(skipped).toEqual(['sortha'])
  })

  test('CLAUDE_CONFIG_DIR is honoured; a missing or broken file gives nothing', () => {
    const h = home({ mcpServers: { a: { command: 'a' } } })
    expect(Object.keys(collectUserMcpServers('/x', '/nonexistent', { CLAUDE_CONFIG_DIR: h }).servers)).toEqual(['a'])
    expect(collectUserMcpServers('/x', '/nonexistent', {}).servers).toEqual({})
    expect(collectUserMcpServers('/x', home('{not json'), {}).servers).toEqual({})
  })
})
