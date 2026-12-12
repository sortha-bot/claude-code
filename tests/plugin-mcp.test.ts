import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { collectPluginMcpServers } from '../src/plugin-mcp'

const write = (file: string, data: unknown) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
}

/** A fake ~/.claude with installed plugins; returns { home, configDir, root(plugin) }. */
const setup = (plugins: Record<string, { files?: Record<string, unknown>; scope?: string; projectPath?: string }>, enabled: Record<string, boolean>) => {
  const home = mkdtempSync(join(tmpdir(), 'sortha-plugins-'))
  const configDir = join(home, '.claude')
  const installed: Record<string, unknown[]> = {}
  for (const [id, p] of Object.entries(plugins)) {
    const root = join(configDir, 'plugins', 'cache', id.replace('@', '/'), '1.0.0')
    mkdirSync(root, { recursive: true })
    for (const [rel, data] of Object.entries(p.files ?? {})) write(join(root, rel), data)
    installed[id] = [{ scope: p.scope ?? 'user', installPath: root, ...(p.projectPath ? { projectPath: p.projectPath } : {}) }]
  }
  write(join(configDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins: installed })
  write(join(configDir, 'settings.json'), { enabledPlugins: enabled })
  return { home, configDir, root: (id: string) => join(configDir, 'plugins', 'cache', id.replace('@', '/'), '1.0.0') }
}

describe('collectPluginMcpServers', () => {
  test('servers of enabled plugins, wrapped and flat .mcp.json, plugin root/data filled in and passed as env', () => {
    const { home, configDir, root } = setup({
      'mem@market': { files: { '.mcp.json': { mcpServers: { search: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } } } } },
      'docs@official': { files: { '.mcp.json': { docs: { type: 'http', url: 'https://docs.test/mcp' } } } },
      'off@official': { files: { '.mcp.json': { x: { command: 'x' } } } },
    }, { 'mem@market': true, 'docs@official': true, 'off@official': false })

    const { servers, skipped } = collectPluginMcpServers('/work/app', home, {})

    expect(Object.keys(servers).sort()).toEqual(['plugin:docs:docs', 'plugin:mem:search'])
    expect(servers['plugin:docs:docs']).toEqual({ type: 'http', url: 'https://docs.test/mcp' })
    expect(servers['plugin:mem:search']).toEqual({
      command: 'node',
      args: [`${root('mem@market')}/server.js`],
      env: { CLAUDE_PLUGIN_ROOT: root('mem@market'), CLAUDE_PLUGIN_DATA: join(configDir, 'plugins', 'data', 'mem-market') },
    })
    expect(skipped).toEqual([])
  })

  test('plugin.json mcpServers (object or file inside the plugin) are read too', () => {
    const { home } = setup({
      'a@m': { files: { '.claude-plugin/plugin.json': { name: 'a', mcpServers: { inline: { command: 'i' } } } } },
      'b@m': { files: { '.claude-plugin/plugin.json': { name: 'b', mcpServers: './servers.json' }, 'servers.json': { mcpServers: { fromfile: { command: 'f' } } } } },
      'c@m': { files: { '.claude-plugin/plugin.json': { name: 'c', mcpServers: '../../../../../../escape.json' } } },
    }, { 'a@m': true, 'b@m': true, 'c@m': true })

    expect(Object.keys(collectPluginMcpServers('/w', home, {}).servers).sort()).toEqual(['plugin:a:inline', 'plugin:b:fromfile'])
  })

  test('local settings of this folder can enable or disable; committed project settings are ignored; other folders\' installs are not used', () => {
    const { home } = setup({
      'u@m': { files: { '.mcp.json': { s: { command: 'u' } } } },
      'here@m': { scope: 'local', projectPath: '/work/app', files: { '.mcp.json': { s: { command: 'h' } } } },
      'there@m': { scope: 'local', projectPath: '/work/other', files: { '.mcp.json': { s: { command: 't' } } } },
      'proj@m': { files: { '.mcp.json': { s: { command: 'p' } } } },
    }, { 'u@m': true })
    const cwd = mkdtempSync(join(tmpdir(), 'sortha-cwd-'))
    write(join(cwd, '.claude', 'settings.local.json'), { enabledPlugins: { 'u@m': false, 'here@m': true, 'there@m': true } })
    write(join(cwd, '.claude', 'settings.json'), { enabledPlugins: { 'proj@m': true } })
    // installPath match is by projectPath, so point "here" at this cwd
    const reg = join(home, '.claude', 'plugins', 'installed_plugins.json')
    const data = JSON.parse(readFileSync(reg, 'utf8'))
    data.plugins['here@m'][0].projectPath = cwd
    write(reg, data)

    expect(Object.keys(collectPluginMcpServers(cwd, home, {}).servers)).toEqual(['plugin:here:s'])
  })

  test('servers needing plugin options are skipped; the sortha plugin is never loaded; CLAUDE_CONFIG_DIR is honoured; nothing installed gives nothing', () => {
    const { configDir } = setup({
      'cfg@m': { files: { '.mcp.json': { api: { command: 'x', env: { KEY: '${user_config.api_key}' } } } } },
      'sortha@sortha': { files: { '.mcp.json': { sortha: { command: 'old' } } } },
    }, { 'cfg@m': true, 'sortha@sortha': true })

    const r = collectPluginMcpServers('/w', '/nonexistent', { CLAUDE_CONFIG_DIR: configDir })
    expect(r.servers).toEqual({})
    expect(r.skipped).toEqual(['plugin:cfg:api'])
    expect(collectPluginMcpServers('/w', '/nonexistent', {})).toEqual({ servers: {}, skipped: [] })
  })
})
