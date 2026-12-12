import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { McpServers } from './user-mcp'

/**
 * MCP servers of the user's enabled Claude Code plugins, for `sortha --mcp`, as plain MCP servers: the plugins
 * themselves (their hooks, skills, settings) are not loaded into the remote session, only their servers.
 *
 * Enabled = `enabledPlugins` in `~/.claude/settings.json` and in this folder's uncommitted
 * `.claude/settings.local.json` (wins). The committed `.claude/settings.json` is never read: anyone who can push to
 * the repo could enable a plugin there. Install paths come from `~/.claude/plugins/installed_plugins.json`.
 * Servers are declared in the plugin's `.mcp.json` (wrapped in `mcpServers` or not) or `plugin.json` `mcpServers`
 * (an object, or paths to such files). `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` are filled in and also
 * passed as env to stdio servers, as Claude Code does. A server needing plugin options (`${user_config.…}`) is skipped.
 * Names are Claude Code's own, `plugin:<plugin>:<server>` (tools `mcp__plugin_<plugin>_<server>__…`): its stored OAuth
 * logins are keyed by server name, so a plugin server signed in before stays signed in.
 */
export function collectPluginMcpServers(cwd: string, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): { servers: McpServers; skipped: string[] } {
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const enabled: Record<string, boolean> = {
    ...enabledPlugins(join(configDir, 'settings.json')),
    ...enabledPlugins(join(cwd, '.claude', 'settings.local.json')),
  }
  const installed = asRecord(asRecord(readJson(join(configDir, 'plugins', 'installed_plugins.json'))).plugins)

  const servers: McpServers = {}
  const skipped: string[] = []
  for (const [id, on] of Object.entries(enabled)) {
    if (on !== true) continue
    const [plugin = '', marketplace = ''] = id.split('@')
    if (plugin === '' || plugin === 'sortha') continue
    const root = installPath(installed[id], cwd)
    if (root === null) continue
    const vars = { CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: join(configDir, 'plugins', 'data', `${plugin}-${marketplace}`) }

    for (const [name, server] of Object.entries(declaredServers(root))) {
      const key = `plugin:${plugin}:${name}`
      const filled = fill(server, vars) as Record<string, unknown>
      if (JSON.stringify(filled).includes('${user_config.')) { skipped.push(key); continue }
      if (typeof filled.command === 'string') filled.env = { ...vars, ...asRecord(filled.env) }
      servers[key] = filled
    }
  }
  return { servers, skipped }
}

function enabledPlugins(file: string): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [id, on] of Object.entries(asRecord(asRecord(readJson(file)).enabledPlugins))) if (typeof on === 'boolean') out[id] = on
  return out
}

/** The install for the user, or for this very folder (local/project scope). */
function installPath(entries: unknown, cwd: string): string | null {
  for (const e of Array.isArray(entries) ? entries : [entries]) {
    const entry = asRecord(e)
    const path = entry.installPath
    if (typeof path !== 'string' || !existsSync(path)) continue
    if (entry.scope === 'user' || entry.projectPath === cwd) return path
  }
  return null
}

function declaredServers(root: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  const add = (value: unknown) => {
    const rec = asRecord(value)
    const map = 'mcpServers' in rec ? asRecord(rec.mcpServers) : rec
    for (const [name, server] of Object.entries(map)) {
      if (server && typeof server === 'object' && !Array.isArray(server)) out[name] = server as Record<string, unknown>
    }
  }
  add(readJson(join(root, '.mcp.json')))
  const declared = asRecord(readJson(join(root, '.claude-plugin', 'plugin.json'))).mcpServers
  for (const item of Array.isArray(declared) ? declared : [declared]) {
    if (typeof item === 'string') {
      const file = isAbsolute(item) ? item : resolve(root, item.replace('${CLAUDE_PLUGIN_ROOT}', root))
      if (file.startsWith(root)) add(readJson(file))
    } else {
      add(item)
    }
  }
  return out
}

function fill(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(/\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA)\}/g, (_, k: string) => vars[k]!)
  if (Array.isArray(value)) return value.map(v => fill(v, vars))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)]))
  return value
}

function readJson(file: string): unknown {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    return null
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
}
