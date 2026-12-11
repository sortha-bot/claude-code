import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type McpServers = Record<string, Record<string, unknown>>

/** Names a user server may not take: `sortha` is the agent's own server (it answers the permission prompts). */
const RESERVED = new Set(['sortha'])

/**
 * The user's own MCP servers for `sortha --mcp`, as Claude Code keeps them in `~/.claude.json`
 * (or `$CLAUDE_CONFIG_DIR/.claude.json`): user scope (`mcpServers`) and local scope
 * (`projects[<cwd>].mcpServers`, wins on a name clash). The project's committed `.mcp.json`
 * is never read: anyone who can push to the repo could put a server there.
 * Plugin servers are not included (plugins are not loaded in the remote session).
 */
export function collectUserMcpServers(cwd: string, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): { servers: McpServers; skipped: string[] } {
  const file = join(env.CLAUDE_CONFIG_DIR || home, '.claude.json')
  let config: Record<string, unknown> = {}
  try {
    if (existsSync(file)) config = asRecord(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return { servers: {}, skipped: [] }
  }
  const project = asRecord(asRecord(config.projects)[cwd])
  const merged: McpServers = {}
  const skipped: string[] = []
  for (const source of [asRecord(config.mcpServers), asRecord(project.mcpServers)]) {
    for (const [name, server] of Object.entries(source)) {
      if (RESERVED.has(name)) { if (!skipped.includes(name)) skipped.push(name); continue }
      if (server && typeof server === 'object' && !Array.isArray(server)) merged[name] = server as Record<string, unknown>
    }
  }
  return { servers: merged, skipped }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
}
