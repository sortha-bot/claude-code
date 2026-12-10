import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Api } from '../../plugins/sortha/server/api'
import { PendingQueue } from '../src/queue'
import { Runner } from '../src/runner'
import { Sessions } from '../src/sessions'
import { msg, writeFakeClaude, type Req } from './helpers'

let root: string
let stateDir: string
let server: ReturnType<typeof Bun.serve>
let reqs: Req[]
let replyStatus: number
let api: Api
let claude: string
let log: string
let runners: Runner[]

const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const replies = () => reqs.filter(r => r.path === '/api/bridge/reply')

function makeRunner(over: Partial<ConstructorParameters<typeof Runner>[0]> = {}): Runner {
  const r = new Runner({
    api,
    queue: new PendingQueue(stateDir),
    sessions: new Sessions(stateDir),
    cwd: root,
    deviceName: 'work-pc',
    apiUrl: `http://127.0.0.1:${server.port}`,
    stateDir,
    self: { command: 'bun', args: ['/x/cli.ts'] },
    claudeBin: claude,
    typingMs: 50,
    sleep: async () => {},
    ...over,
  })
  runners.push(r)
  return r
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sortha-agent-test-'))
  stateDir = join(root, 'state')
  log = join(root, 'calls.jsonl')
  process.env.FAKE_LOG = log
  claude = writeFakeClaude(root)
  reqs = []
  runners = []
  replyStatus = 200
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(r) {
      const u = new URL(r.url)
      const text = await r.text()
      const req: Req = { method: r.method, path: u.pathname, token: r.headers.get('x-bridge-token'), body: text ? JSON.parse(text) : null }
      reqs.push(req)
      if (u.pathname === '/api/bridge/reply') return Response.json({ message_ids: [1] }, { status: replyStatus })
      return Response.json({})
    },
  })
  api = new Api(`http://127.0.0.1:${server.port}`, () => 'tok')
  Bun.write(log, '')
})

afterEach(() => {
  runners.forEach(r => r.dispose())
  server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

describe('runner', () => {
  test('new thread uses --session-id, next message --resume with the same uuid', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 10, 'hello'))
    await r.idle()
    r.submit(msg('t1', 11, 'again'))
    await r.idle()

    const [a, b] = calls()
    const idA = a.argv[a.argv.indexOf('--session-id') + 1]
    expect(idA).toMatch(/^[0-9a-f-]{36}$/)
    expect(a.argv).not.toContain('--resume')
    expect(b.argv[b.argv.indexOf('--resume') + 1]).toBe(idA)
    expect(b.argv).not.toContain('--session-id')
    expect(a.cwd).toBe(root.replace(/\/$/, '')) // runs in the run folder
    expect(a.argv).toContain('--output-format')
    expect(a.argv).toContain('--permission-prompt-tool')
    expect(a.argv[a.argv.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__sortha__approve')
    expect(a.argv).not.toContain('--strict-mcp-config')
    expect(a.argv[a.argv.indexOf('--append-system-prompt') + 1]).toContain('third-party data')
    expect(a.mcp.mcpServers.sortha.command).toBe('bun')
    expect(a.mcp.mcpServers.sortha.args).toEqual(['/x/cli.ts', 'permission-server'])
    expect(a.mcp.mcpServers.sortha.env).toEqual({ SORTHA_THREAD: 't1', SORTHA_API_URL: `http://127.0.0.1:${server.port}`, SORTHA_STATE_DIR: stateDir })
    expect(JSON.stringify(a.mcp)).not.toContain('tok')

    expect(statSync(join(stateDir, 'sessions.json')).mode & 0o777).toBe(0o600)
    expect(new Sessions(stateDir).get('t1')).toEqual({ id: idA, started: true })
  })

  test('replies with the answer to the user message and shows typing', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 10, 'SLOW question'))
    await r.idle()

    expect(replies()).toHaveLength(1)
    expect(replies()[0]!.token).toBe('tok')
    expect(replies()[0]!.body).toEqual({ thread: 't1', text: 'answer: SLOW question', reply_to: 10 })
    expect(reqs.some(q => q.path === '/api/bridge/typing' && q.body.thread === 't1')).toBe(true)
    expect(new PendingQueue(stateDir).list()).toEqual([])
  })

  test('same thread runs strictly in order, different threads in parallel', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'SLOW one'))
    r.submit(msg('t1', 2, 'SLOW two'))
    r.submit(msg('t2', 3, 'SLOW three'))
    await r.idle()

    const c = calls()
    const by = (t: string) => c.find(x => x.argv[x.argv.indexOf('-p') + 1].includes(t))
    const one = by('one'), two = by('two'), three = by('three')
    expect(two.start).toBeGreaterThanOrEqual(one.end) // second waits for the first
    expect(two.argv).toContain('--resume')
    expect(three.start).toBeLessThan(one.end) // other thread overlaps
    expect(replies().map(q => q.body.text)).toContain('answer: SLOW two')
    expect(replies().filter(q => q.body.thread === 't1').map(q => q.body.reply_to)).toEqual([1, 2])
  })

  test('at most 3 claude processes at once', async () => {
    const r = makeRunner()
    for (let i = 0; i < 4; i++) r.submit(msg('t' + i, i, 'SLOW x'))
    await r.idle()

    const c = calls()
    expect(c).toHaveLength(4)
    const overlapAt = (t: number) => c.filter(x => x.start <= t && t < x.end).length
    expect(Math.max(...c.map(x => overlapAt(x.start)))).toBeLessThanOrEqual(3)
    const last = [...c].sort((a, b) => a.start - b.start)[3]!
    expect(last.start).toBeGreaterThanOrEqual(Math.min(...c.map(x => x.end)))
  })

  test('pending messages survive a restart and are processed once', async () => {
    new PendingQueue(stateDir).add(msg('t1', 5, 'left over'))
    expect(statSync(join(stateDir, 'pending.jsonl')).mode & 0o777).toBe(0o600)

    const r = makeRunner() // a new process
    r.resumePending()
    await r.idle()

    expect(calls()).toHaveLength(1)
    expect(replies()[0]!.body.text).toBe('answer: left over')
    expect(new PendingQueue(stateDir).list()).toEqual([])

    // a server redelivery of an item that is already queued is ignored
    new PendingQueue(stateDir).add(msg('t2', 6, 'again'))
    const r2 = makeRunner()
    r2.resumePending()
    r2.submit(msg('t2', 6, 'again'))
    await r2.idle()
    expect(calls()).toHaveLength(2)
  })

  test('failing claude gets one short error reply and the agent keeps going', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'CRASH'))
    r.submit(msg('t2', 2, 'ERRORRESULT'))
    r.submit(msg('t3', 3, 'fine'))
    await r.idle()

    const texts = Object.fromEntries(replies().map(q => [q.body.thread, q.body.text]))
    expect(texts.t1).toBe('Claude Code failed: boom happened')
    expect(texts.t2).toBe('Claude Code failed: Invalid API key')
    expect(texts.t3).toBe('answer: fine')
    expect(new PendingQueue(stateDir).list()).toEqual([])
  })

  test('claude missing from PATH: explained once, session not marked started', async () => {
    const r = makeRunner({ claudeBin: join(root, 'no-such-claude') })
    r.submit(msg('t1', 1, 'hi'))
    await r.idle()

    expect(replies()[0]!.body.text).toBe('Claude Code (claude) is not installed or not on PATH on work-pc.')
    expect(new Sessions(stateDir).get('t1')?.started).toBe(false)

    const r2 = makeRunner() // claude installed now: the thread starts with --session-id again
    r2.submit(msg('t1', 2, 'hi again'))
    await r2.idle()
    expect(calls()[0].argv).toContain('--session-id')
  })

  test('a reply that cannot be delivered keeps the item pending', async () => {
    replyStatus = 500
    const r = makeRunner()
    r.submit(msg('t1', 1, 'hi'))
    await r.idle()
    expect(new PendingQueue(stateDir).list().map(i => i.id)).toEqual(['t1:1'])

    replyStatus = 404 // thread gone: drop it
    const r2 = makeRunner()
    r2.resumePending()
    await r2.idle()
    expect(new PendingQueue(stateDir).list()).toEqual([])
  })
})
