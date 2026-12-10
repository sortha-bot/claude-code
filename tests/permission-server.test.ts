import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Api } from '../src/api'
import { Grants } from '../src/grants'
import { approve, askPermission, buildSummary, SUMMARY_MAX } from '../src/permission-server'
import type { Routed } from '../src/routing'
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
  test('per tool, never truncated', () => {
    expect(buildSummary('Bash', { command: 'ls -la' })).toBe('ls -la')
    expect(buildSummary('Bash', { command: 'x'.repeat(2000) })).toHaveLength(2000)
    expect(buildSummary('Edit', { file_path: '/a/b.ts', old_string: 'x', new_string: 'y' })).toBe('/a/b.ts\n- x\n+ y')
    expect(buildSummary('MultiEdit', { file_path: '/a/b.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] })).toBe('/a/b.ts\n- a\n+ b\n- c\n+ d')
    expect(buildSummary('NotebookEdit', { notebook_path: '/a/n.ipynb', new_source: 'print(1)' })).toBe('/a/n.ipynb\nprint(1)')
    expect(buildSummary('Write', { file_path: '/a/c.txt', content: 'z'.repeat(500) })).toBe('/a/c.txt\n' + 'z'.repeat(500))
    expect(buildSummary('WebFetch', { url: 'https://x.dev', prompt: 'p' })).toBe('https://x.dev\np')
    expect(buildSummary('WebFetch', { url: 'https://x.dev' })).toBe('https://x.dev')
    expect(buildSummary('Task', { a: 1 })).toBe('{"a":1}')
  })

  test('control, bidi and zero-width characters become visible', () => {
    expect(buildSummary('Bash', { command: 'a\u202Eb\u200Bc\u0007d\re\nf\tg\u0085h\uFEFF' })).toBe('a\\u{202E}b\\u{200B}c\\u{0007}d\\u{000D}e\nf\tg\\u{0085}h\\u{FEFF}')
    expect(buildSummary('Bash', { command: 'x\u2066y\u2069\u200E\u2060' })).toBe('x\\u{2066}y\\u{2069}\\u{200E}\\u{2060}')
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

  test('no answer before the timeout: the request is expired on the server', async () => {
    const pending = new Set<string>()
    const d = await askPermission(api, 't1', args, { pollMs: 1, timeoutMs: 30, pending })
    expect(d).toEqual({ behavior: 'deny', message: 'No answer in Telegram' })
    expect(reqs.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual(['/api/bridge/permissions/abc'])
    expect(pending.size).toBe(0)
  })

  test('a decided request is not expired and leaves the pending set', async () => {
    statuses = ['allow']
    const pending = new Set<string>()
    await askPermission(api, 't1', args, { sleep: noSleep, pending })
    expect(reqs.some(r => r.method === 'DELETE')).toBe(false)
    expect(pending.size).toBe(0)
  })

  test('an expired status ends the wait', async () => {
    statuses = ['expired']
    expect(await askPermission(api, 't1', args, { sleep: noSleep })).toEqual({ behavior: 'deny', message: 'No answer in Telegram' })
  })

  test('a request over the limit is denied without asking, never cut', async () => {
    const d = await askPermission(api, 't1', { tool_name: 'Write', input: { file_path: '/a', content: 'x'.repeat(SUMMARY_MAX) } }, { sleep: noSleep })
    expect(d).toEqual({ behavior: 'deny', message: 'Request too long to review in Telegram' })
    expect(reqs).toEqual([])
    statuses = ['allow']
    const ok = await askPermission(api, 't1', { tool_name: 'Bash', input: { command: 'x'.repeat(SUMMARY_MAX - 10) } }, { sleep: noSleep, agent: 't-1' })
    expect(ok.behavior).toBe('allow')
    expect(reqs[0]!.body.summary).toHaveLength(SUMMARY_MAX - 10 + 6)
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
    const { Store } = await import('../src/store')
    const dir = mkdtempSync(join(tmpdir(), 'sortha-ps-'))
    new Store(dir).saveDevice({ token: 'tok', name: 'h' })
    const { writeInflight, clearInflight } = await import('../src/queue')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    writeInflight(dir, { thread: 't9', message_id: 1 })
    // the dispatcher's own transcript holds these tool calls
    const SESSION = '99999999-aaaa-bbbb-cccc-dddddddddddd'
    mkdirSync(join(dir, 'home', 'projects', 'p'), { recursive: true })
    const uses = ['x', 'a1', 'a2', 'a3'].map(id => JSON.stringify({ message: { content: [{ type: 'tool_use', id }] } }))
    writeFileSync(join(dir, 'home', 'projects', 'p', `${SESSION}.jsonl`), uses.join('\n') + '\n')
    statuses = ['allow']
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, '../src/cli.ts'), 'permission-server'],
      env: { PATH: process.env.PATH ?? '', SORTHA_API_URL: `http://127.0.0.1:${server.port}`, SORTHA_STATE_DIR: dir, SORTHA_ROUTE_WAIT_MS: '0', SORTHA_SESSION_ID: SESSION, SORTHA_CLAUDE_HOME: join(dir, 'home') },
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
      const launch = { subagent_type: 'sortha-thread', name: 't-abc', description: 't-abc', prompt: 'go', run_in_background: true }
      for (const [tool_name, input, tool_use_id] of [['Agent', launch, 'a1'], ['SendMessage', { to: 't-abc' }, 'a2'], ['mcp__sortha__reply', { thread: 'abc', text: 'hi' }, 'a3']] as const) {
        const a: any = await client.callTool({ name: 'approve', arguments: { tool_name, input, tool_use_id } })
        expect(JSON.parse(a.content[0].text)).toEqual({ behavior: 'allow', updatedInput: input })
      }
      // an unknown tool_use_id cannot be tied to a thread: denied without asking
      const lost: any = await client.callTool({ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'x' }, tool_use_id: 'nope' } })
      expect(JSON.parse(lost.content[0].text)).toEqual({ behavior: 'deny', message: 'Could not tell which thread asked' })
      expect(reqs.filter(r => r.method === 'POST')).toHaveLength(1)
      // no message in flight: denied without asking Telegram
      clearInflight(dir)
      const none: any = await client.callTool({ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'x' }, tool_use_id: 'x' } })
      expect(JSON.parse(none.content[0].text)).toEqual({ behavior: 'deny', message: 'No Telegram message is being answered' })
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
    const { Store } = await import('../src/store')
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

describe('approve', () => {
  const cwd = '/work/proj'
  const stateDir = '/home/u/.config/sortha'
  const policy = { cwd, stateDir, home: '/home/u' }
  const dispatcher: Routed = { kind: 'dispatcher', thread: 'tm', agent: null }
  const asThread = (t: string): Routed => ({ kind: 'thread', thread: t, agent: `t-${t}` })
  const deps = (who: Routed | null) => ({ api, policy, route: async () => who, ask: { sleep: noSleep } })
  const call = (tool_name: string, input: unknown, who: Routed | null = dispatcher) => approve({ tool_name, input, tool_use_id: 'u' }, deps(who))
  const launch = { subagent_type: 'sortha-thread', name: 't-0123456789abcdef0123456789abcdef', description: 't-0123456789abcdef0123456789abcdef', prompt: 'p', run_in_background: true }

  test('H2: only a well-formed sortha-thread launch from the dispatcher is auto-allowed', async () => {
    for (const tool of ['Agent', 'Task']) expect((await call(tool, launch)).behavior).toBe('allow')
    expect((await call('Agent', { ...launch, description: undefined })).behavior).toBe('allow')
    for (const bad of [
      { ...launch, subagent_type: 'general-purpose' },
      { ...launch, subagent_type: undefined },
      { ...launch, name: 'evil' },
      { ...launch, name: undefined },
      { ...launch, description: 'do things' },
      { ...launch, name: 't-' + 'a'.repeat(65) },
      { ...launch, isolation: 'worktree' },
      { ...launch, tools: ['Bash'] },
    ]) {
      const d = await call('Agent', bad)
      expect(d.behavior).toBe('deny')
      expect((d as any).message).toStartWith('Agent launch refused')
    }
    expect((await call('Agent', launch, asThread('abc'))).behavior).toBe('deny') // a thread agent does not start agents
    expect((await call('Agent', launch, null)).behavior).toBe('deny')
    expect(reqs).toEqual([]) // none of this asked Telegram
  })

  test('M2: SendMessage only from the dispatcher', async () => {
    expect((await call('SendMessage', { to: 't-x' })).behavior).toBe('allow')
    expect((await call('SendMessage', { to: 't-x' }, asThread('x'))).behavior).toBe('deny')
    expect((await call('SendMessage', { to: 't-x' }, null)).behavior).toBe('deny')
  })

  test('M2: reply/typing/thread_history for the dispatcher, or for the agent own thread only', async () => {
    for (const tool of ['mcp__sortha__reply', 'mcp__sortha__typing', 'mcp__sortha__thread_history']) {
      expect((await call(tool, { thread: 'a' }, asThread('a'))).behavior).toBe('allow')
      expect((await call(tool, { thread: 'b' }, asThread('a'))).behavior).toBe('deny')
      expect((await call(tool, {}, asThread('a'))).behavior).toBe('deny')
      expect((await call(tool, { thread: 'b' }, dispatcher)).behavior).toBe('allow')
      expect((await call(tool, { thread: 'a' }, null))).toEqual({ behavior: 'deny', message: 'Could not tell which thread asked' })
    }
    expect(reqs).toEqual([])
  })

  test('other tools are asked in the caller thread, labelled with the agent; unknown callers are denied', async () => {
    statuses = ['allow']
    expect((await call('Bash', { command: 'ls' }, asThread('abc'))).behavior).toBe('allow')
    expect(reqs[0]!.body).toEqual({ thread: 'abc', tool_name: 'Bash', summary: '[t-abc] ls', scope_label: 'ls' })
    expect(await call('Bash', { command: 'ls' }, null)).toEqual({ behavior: 'deny', message: 'Could not tell which thread asked' })
    expect(await call('Bash', { command: 'ls' }, { kind: 'dispatcher', thread: null, agent: null })).toEqual({ behavior: 'deny', message: 'No Telegram message is being answered' })
    statuses = ['allow']
    await call('Bash', { command: 'ls' }, dispatcher)
    expect(reqs.filter(r => r.method === 'POST').at(-1)!.body.thread).toBe('tm') // the dispatcher asks in the message it is working on
  })

  test('H4/H5: protected targets are denied with no button', async () => {
    const blockedWrites = [
      '/work/proj/.claude/settings.json', '.claude/settings.local.json', '/home/u/.claude/CLAUDE.md', '~/.claude/x',
      '/home/u/.config/sortha/device.json', '/work/proj/.git/hooks/pre-commit', 'sub/.git/hooks/post-merge',
      '/work/proj/.mcp.json', '/home/u/.ssh/authorized_keys', '/home/u/.bashrc', '/home/u/.zshrc', '/home/u/.profile',
      '/home/u/.bash_profile', '/home/u/.zprofile', '/home/u/.config/fish/config.fish', '/work/proj/a/../.claude/x',
    ]
    for (const file_path of blockedWrites) {
      for (const [tool, key] of [['Write', 'file_path'], ['Edit', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']] as const) {
        const d = await call(tool, { [key]: file_path }, asThread('a'))
        expect(d.behavior).toBe('deny')
        expect((d as any).message).toStartWith('Blocked for safety')
      }
    }
    expect(reqs).toEqual([])
    statuses = ['allow']
    expect((await call('Write', { file_path: '/work/proj/src/a.ts', content: 'x' }, asThread('a'))).behavior).toBe('allow')
    statuses = ['allow']
    expect((await call('Write', { file_path: '/work/proj/.claudex/a', content: 'x' }, asThread('a'))).behavior).toBe('allow') // prefix lookalike
  })

  test('H4/H5: symlinks into protected places are resolved', async () => {
    const { mkdtempSync, mkdirSync, symlinkSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const base = mkdtempSync(join(tmpdir(), 'sortha-sym-'))
    try {
      mkdirSync(join(base, 'proj', '.claude'), { recursive: true })
      symlinkSync(join(base, 'proj', '.claude'), join(base, 'proj', 'innocent'))
      const d = await approve({ tool_name: 'Write', input: { file_path: join(base, 'proj', 'innocent', 'settings.json'), content: '{}' }, tool_use_id: 'u' },
        { api, policy: { cwd: join(base, 'proj'), stateDir: join(base, 'state'), home: join(base, 'home') }, route: async () => asThread('a') })
      expect(d.behavior).toBe('deny')
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  test('H4/H5: Bash touching the agent state or pairing, and pair/unpair tools, are denied with no button', async () => {
    for (const command of ['cat /home/u/.config/sortha/device.json', 'cp x ~/.config/sortha/y', 'sortha pair ABCD', 'SORTHA unpair', 'ls /home/u/.config/sortha']) {
      const d = await call('Bash', { command }, asThread('a'))
      expect(d.behavior).toBe('deny')
      expect((d as any).message).toStartWith('Blocked for safety')
    }
    for (const tool of ['mcp__sortha__pair', 'mcp__x__unpair', 'mcp__plugin_sortha_sortha__pair']) {
      expect((await call(tool, {}, asThread('a'))).behavior).toBe('deny')
    }
    expect(reqs).toEqual([])
    statuses = ['allow']
    expect((await call('Bash', { command: 'ls' }, asThread('a'))).behavior).toBe('allow')
  })

  describe('allow in this thread', () => {
    const grants = () => new Grants()
    const gcall = (g: Grants, tool: string, input: unknown, who: Routed | null) => approve({ tool_name: tool, input, tool_use_id: 'u' }, { ...deps(who), grants: g })
    const creates = () => reqs.filter(r => r.method === 'POST')

    test('first call asks with the scope label; after allow_thread the same call in that thread is not asked again', async () => {
      const g = grants()
      statuses = ['allow_thread']
      expect((await gcall(g, 'Bash', { command: 'git status' }, asThread('a'))).behavior).toBe('allow')
      expect(creates()).toHaveLength(1)
      expect(creates()[0]!.body.scope_label).toBe('git status')
      expect((await gcall(g, 'Bash', { command: 'git status -s' }, asThread('a'))).behavior).toBe('allow')
      expect(creates()).toHaveLength(1)
      statuses = ['deny']
      expect((await gcall(g, 'Bash', { command: 'git push' }, asThread('a'))).behavior).toBe('deny') // other subcommand: asks again
      expect(creates()).toHaveLength(2)
    })

    test('a plain allow does not create a grant', async () => {
      const g = grants()
      statuses = ['allow']
      await gcall(g, 'Bash', { command: 'git status' }, asThread('a'))
      statuses = ['allow']
      await gcall(g, 'Bash', { command: 'git status' }, asThread('a'))
      expect(creates()).toHaveLength(2)
    })

    test('grants are per thread: another thread and the dispatcher still ask', async () => {
      const g = grants()
      statuses = ['allow_thread']
      await gcall(g, 'Bash', { command: 'ls' }, asThread('a'))
      statuses = ['allow']
      await gcall(g, 'Bash', { command: 'ls' }, asThread('b'))
      expect(creates()).toHaveLength(2)
      expect(creates()[1]!.body.thread).toBe('b')
      statuses = ['allow']
      await gcall(g, 'Bash', { command: 'ls' }, dispatcher)
      expect(creates()).toHaveLength(3)
      expect(await gcall(g, 'Bash', { command: 'ls' }, { kind: 'dispatcher', thread: null, agent: null })).toEqual({ behavior: 'deny', message: 'No Telegram message is being answered' })
    })

    test('allow_thread on a call without a scope (chained command) grants nothing and sends no label', async () => {
      const g = grants()
      statuses = ['allow_thread']
      await gcall(g, 'Bash', { command: 'git status && rm -rf x' }, asThread('a'))
      expect(creates()[0]!.body.scope_label).toBeUndefined()
      statuses = ['allow']
      await gcall(g, 'Bash', { command: 'git status && rm -rf x' }, asThread('a'))
      expect(creates()).toHaveLength(2)
    })

    test('hard denies and protected paths are never bypassed by a grant', async () => {
      const g = grants()
      g.add('a', 'edit')
      const d = await gcall(g, 'Write', { file_path: '/work/proj/.claude/settings.json', content: 'x' }, asThread('a'))
      expect((d as any).message).toStartWith('Blocked for safety')
      expect(creates()).toHaveLength(0)
    })
  })

  test('H3: an over-long request is denied before anything is sent', async () => {
    const d = await call('Write', { file_path: '/work/proj/a', content: 'x'.repeat(4000) }, asThread('a'))
    expect(d).toEqual({ behavior: 'deny', message: 'Request too long to review in Telegram' })
    expect(reqs).toEqual([])
  })
})
