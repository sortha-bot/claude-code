import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Api } from '../../plugins/sortha/server/api'
import { askPermission, buildSummary } from '../src/permission-server'
import type { Req } from './helpers'

let server: ReturnType<typeof Bun.serve>
let reqs: Req[]
let statuses: string[]
let createStatus: number
let api: Api
const noSleep = async () => {}

beforeEach(() => {
  reqs = []
  statuses = []
  createStatus = 201
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(r) {
      const u = new URL(r.url)
      const text = await r.text()
      reqs.push({ method: r.method, path: u.pathname, token: r.headers.get('x-bridge-token'), body: text ? JSON.parse(text) : null })
      if (u.pathname === '/api/bridge/reply') return Response.json({ message_ids: [8] })
      if (r.method === 'POST') return createStatus === 201 ? Response.json({ id: 'abc' }, { status: 201 }) : Response.json({}, { status: createStatus })
      return Response.json({ status: statuses.shift() ?? 'pending' })
    },
  })
  api = new Api(`http://127.0.0.1:${server.port}`, () => 'tok')
})
afterEach(() => server.stop(true))

describe('buildSummary', () => {
  test('per tool', () => {
    expect(buildSummary('Bash', { command: 'ls -la' })).toBe('ls -la')
    expect(buildSummary('Edit', { file_path: '/a/b.ts', old_string: 'x', new_string: 'y' })).toBe('/a/b.ts')
    expect(buildSummary('MultiEdit', { file_path: '/a/b.ts', edits: [] })).toBe('/a/b.ts')
    expect(buildSummary('NotebookEdit', { notebook_path: '/a/n.ipynb' })).toBe('/a/n.ipynb')
    expect(buildSummary('Write', { file_path: '/a/c.txt', content: 'z'.repeat(500) })).toBe('/a/c.txt\n' + 'z'.repeat(300))
    expect(buildSummary('WebFetch', { url: 'https://x.dev', prompt: 'p' })).toBe('https://x.dev')
    expect(buildSummary('Task', { a: 1 })).toBe('{"a":1}')
    expect(buildSummary('Bash', { command: 'x'.repeat(2000) })).toHaveLength(1000)
  })
})

describe('askPermission', () => {
  const args = { tool_name: 'Bash', input: { command: 'rm x' }, tool_use_id: 'u' }

  test('allow echoes the input back', async () => {
    statuses = ['pending', 'allow']
    const d = await askPermission(api, 't1', args, { pollMs: 1, sleep: noSleep })
    expect(d).toEqual({ behavior: 'allow', updatedInput: { command: 'rm x' } })
    expect(reqs[0]!.body).toEqual({ thread: 't1', tool_name: 'Bash', summary: 'rm x' })
    expect(reqs[0]!.token).toBe('tok')
    expect(reqs.filter(r => r.method === 'GET').map(r => r.path)).toEqual(['/api/bridge/permissions/abc', '/api/bridge/permissions/abc'])
  })

  test('deny', async () => {
    statuses = ['deny']
    expect(await askPermission(api, 't1', args, { sleep: noSleep })).toEqual({ behavior: 'deny', message: 'Denied in Telegram' })
  })

  test('no answer before the timeout', async () => {
    const d = await askPermission(api, 't1', args, { pollMs: 1, timeoutMs: 30 })
    expect(d).toEqual({ behavior: 'deny', message: 'No answer in Telegram' })
  })

  test('API errors', async () => {
    createStatus = 404
    expect(await askPermission(api, 't1', args, { sleep: noSleep })).toEqual({ behavior: 'deny', message: 'Could not ask in Telegram' })
    createStatus = 201
    await server.stop(true)
    expect(await askPermission(api, 't1', args, { sleep: noSleep })).toEqual({ behavior: 'deny', message: 'Could not ask in Telegram' })
  })
})

describe('permission-server over stdio', () => {
  test('claude-style approve call returns one text block with the decision JSON', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { Store } = await import('../../plugins/sortha/server/store')
    const dir = mkdtempSync(join(tmpdir(), 'sortha-ps-'))
    new Store(dir).saveDevice({ token: 'tok', name: 'h' })
    const { writeInflight, clearInflight } = await import('../src/queue')
    writeInflight(dir, { thread: 't9', message_id: 1 })
    statuses = ['allow']
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, '../src/cli.ts'), 'permission-server'],
      env: { PATH: process.env.PATH ?? '', SORTHA_API_URL: `http://127.0.0.1:${server.port}`, SORTHA_STATE_DIR: dir, SORTHA_ROUTE_WAIT_MS: '0' },
    })
    const client = new Client({ name: 'test', version: '0' })
    try {
      await client.connect(transport)
      const tools = await client.listTools()
      expect(tools.tools.map(t => t.name)).toEqual(['approve', 'reply', 'typing', 'thread_history'])
      const res: any = await client.callTool({ name: 'approve', arguments: { tool_name: 'Write', input: { file_path: '/p/a.txt', content: 'hi' }, tool_use_id: 'x' } })
      expect(res.content).toHaveLength(1)
      expect(JSON.parse(res.content[0].text)).toEqual({ behavior: 'allow', updatedInput: { file_path: '/p/a.txt', content: 'hi' } })
      expect(reqs[0]!.body.thread).toBe('t9')
      // orchestration and sortha tools are allowed without asking
      for (const tool_name of ['Agent', 'SendMessage', 'mcp__sortha__reply']) {
        const a: any = await client.callTool({ name: 'approve', arguments: { tool_name, input: { x: 1 } } })
        expect(JSON.parse(a.content[0].text)).toEqual({ behavior: 'allow', updatedInput: { x: 1 } })
      }
      expect(reqs.filter(r => r.method === 'POST')).toHaveLength(1)
      // no message in flight: denied without asking Telegram
      clearInflight(dir)
      const none: any = await client.callTool({ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'x' } } })
      expect(JSON.parse(none.content[0].text).behavior).toBe('deny')
      expect(reqs.filter(r => r.method === 'POST')).toHaveLength(1)
    } finally {
      await client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  test('reply, typing and thread_history tools work against the bridge and the local history', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { Store } = await import('../../plugins/sortha/server/store')
    const dir = mkdtempSync(join(tmpdir(), 'sortha-ps-'))
    const store = new Store(dir)
    store.saveDevice({ token: 'tok', name: 'h' })
    store.append('t1', { message_id: 7, reply_to_message_id: null, direction: 'in', text: 'question', date: 'd' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, '../src/cli.ts'), 'permission-server'],
      env: { PATH: process.env.PATH ?? '', SORTHA_API_URL: `http://127.0.0.1:${server.port}`, SORTHA_STATE_DIR: dir },
    })
    const client = new Client({ name: 'test', version: '0' })
    try {
      await client.connect(transport)
      const rep: any = await client.callTool({ name: 'reply', arguments: { thread: 't1', text: 'answer' } })
      expect(rep.isError).toBeFalsy()
      expect(reqs.at(-1)!.path).toBe('/api/bridge/reply')
      expect(reqs.at(-1)!.body).toEqual({ thread: 't1', text: 'answer', reply_to: 7 }) // defaults to the latest incoming message
      await client.callTool({ name: 'typing', arguments: { thread: 't1' } })
      expect(reqs.at(-1)!.path).toBe('/api/bridge/typing')
      const hist: any = await client.callTool({ name: 'thread_history', arguments: { thread: 't1' } })
      expect(JSON.parse(hist.content[0].text).map((r: any) => [r.direction, r.text])).toEqual([['in', 'question'], ['out', 'answer']])
      const bad: any = await client.callTool({ name: 'reply', arguments: { thread: 't1' } })
      expect(bad.isError).toBe(true)
    } finally {
      await client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})

describe('askPermission agent label', () => {
  test('the request text names the agent', async () => {
    statuses = ['allow']
    await askPermission(api, 't1', { tool_name: 'Bash', input: { command: 'rm x' } }, { sleep: noSleep, agent: 't-t1' })
    expect(reqs[0]!.body.summary).toBe('[t-t1] rm x')
  })
})
