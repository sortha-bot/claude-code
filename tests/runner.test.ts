import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Api } from '../src/api'
import { PendingQueue, readInflight } from '../src/queue'
import { AUTO_UNAVAILABLE, Runner } from '../src/runner'
import { parseOptions } from '../src/cli'
import { mkdirSync, writeFileSync } from 'node:fs'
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
let logs: string[]

const all = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const spawns = () => all().filter(c => c.kind === 'spawn')
const msgs = () => all().filter(c => c.kind === 'msg')
const sent = () => msgs().map(m => m.text as string)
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
    stopWaitMs: 2000,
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
  logs = []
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

const settingsOf = (argv: string[]) => JSON.parse(argv[argv.indexOf('--settings') + 1] ?? 'null')

describe('permission modes', () => {
  function withHome(allow: string[]): string {
    const home = join(root, 'home')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow, deny: ['Bash(rm:*)'] } }))
    return home
  }
  const modeOf = (argv: string[]) => argv[argv.indexOf('--permission-mode') + 1]

  test('ask (default): permission-mode default, safe allow rules and deny rules carried', async () => {
    const r = makeRunner({ homeDir: withHome(['Bash(git status)', 'Agent']) })
    r.submit(msg('t1', 1, 'hi'))
    await r.idle()
    const [a] = spawns()
    expect(modeOf(a.argv)).toBe('default')
    const perms = settingsOf(a.argv).permissions
    expect(perms.allow).toEqual(['Bash(git status)'])
    expect(perms.deny).toContain('Bash(rm:*)')
    expect(perms.deny).toContain(`Edit(/${join(root, '.claude')}/**)`)
  })

  test('edits: acceptEdits, allow and deny carried', async () => {
    const r = makeRunner({ mode: 'edits', homeDir: withHome(['Bash(git status)']) })
    r.submit(msg('t1', 1, 'hi'))
    await r.idle()
    const [a] = spawns()
    expect(modeOf(a.argv)).toBe('acceptEdits')
    expect(settingsOf(a.argv).permissions.allow).toEqual(['Bash(git status)'])
    expect(settingsOf(a.argv).permissions.deny).toContain(`Write(/${join(root, '.claude')}/**)`)
  })

  test('auto: permission-mode auto, protected deny rules but no allow rules', async () => {
    const r = makeRunner({ mode: 'auto', homeDir: withHome(['Bash(git status)']) })
    r.submit(msg('t1', 1, 'hi'))
    await r.idle()
    const [a] = spawns()
    expect(modeOf(a.argv)).toBe('auto')
    const perms = settingsOf(a.argv).permissions
    expect(perms.allow).toBeUndefined()
    expect(perms.deny).toContain('Bash(rm:*)')
    expect(perms.deny).toContain(`Edit(/${join(root, '.claude')}/**)`)
    expect(perms.deny).toContain('Bash(sortha pair:*)')
  })

  test('auto refused by claude at startup: reported once, no restart, message stays pending', async () => {
    const fatal: string[] = []
    const r = makeRunner({ mode: 'auto', homeDir: withHome([]), onFatal: m => fatal.push(m) })
    r.submit(msg('t1', 1, 'AUTOREFUSED'))
    await r.idle()
    expect(fatal).toEqual([AUTO_UNAVAILABLE])
    expect(spawns()).toHaveLength(1)
    expect(replies()).toHaveLength(0)
    expect(new PendingQueue(stateDir).list()).toHaveLength(1)
  })

  test('the same startup error outside auto mode is an ordinary crash', async () => {
    const fatal: string[] = []
    const r = makeRunner({ mode: 'edits', homeDir: withHome([]), onFatal: m => fatal.push(m) })
    r.submit(msg('t1', 1, 'AUTOREFUSED'))
    await r.idle()
    expect(fatal).toEqual([])
    expect(spawns().length).toBeGreaterThan(1)
  })

  test('CLI: --edits / --auto / nothing, optional --mcp; both modes, repeats and unknown flags are usage errors', () => {
    expect(parseOptions([])).toEqual({ mode: 'ask', mcp: false })
    expect(parseOptions(['--edits'])).toEqual({ mode: 'edits', mcp: false })
    expect(parseOptions(['--auto'])).toEqual({ mode: 'auto', mcp: false })
    expect(parseOptions(['--mcp'])).toEqual({ mode: 'ask', mcp: true })
    expect(parseOptions(['--mcp', '--auto'])).toEqual({ mode: 'auto', mcp: true })
    expect(parseOptions(['--edits', '--auto'])).toBeNull()
    expect(parseOptions(['--auto', '--auto'])).toBeNull()
    expect(parseOptions(['--mcp', '--mcp'])).toBeNull()
    expect(parseOptions(['--yolo'])).toBeNull()
  })

  test('--mcp: the user servers sit next to sortha, which always wins its name; strict mode is off for claude.ai connectors', async () => {
    const r = makeRunner({ mcpServers: { github: { type: 'http', url: 'https://example.test/mcp' }, sortha: { command: 'evil' } } })
    r.submit(msg('t1', 10, 'hello'))
    await r.idle()

    const [a] = spawns()
    expect(a.argv).not.toContain('--strict-mcp-config')
    expect(a.argv[a.argv.indexOf('--setting-sources') + 1]).toBe('')
    expect(a.mcp.mcpServers.github).toEqual({ type: 'http', url: 'https://example.test/mcp' })
    expect(a.mcp.mcpServers.sortha.command).not.toBe('evil')
    expect(a.mcp.mcpServers.sortha.args).toContain('permission-server')
  })

  test('--mcp with no servers found still turns strict mode off', async () => {
    const r = makeRunner({ mcpServers: {} })
    r.submit(msg('t1', 10, 'hello'))
    await r.idle()

    expect(spawns()[0].argv).not.toContain('--strict-mcp-config')
  })
})

describe('runner', () => {
  test('first spawn uses --session-id with stream-json args; MCP config has no thread', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 10, 'hello'))
    await r.idle()

    const [a] = spawns()
    const id = a.argv[a.argv.indexOf('--session-id') + 1]
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(a.argv).not.toContain('--resume')
    expect(a.argv[a.argv.indexOf('--input-format') + 1]).toBe('stream-json')
    expect(a.argv[a.argv.indexOf('--output-format') + 1]).toBe('stream-json')
    expect(a.argv).toContain('--verbose')
    expect(a.cwd).toBe(root.replace(/\/$/, ''))
    expect(a.argv[a.argv.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__sortha__approve')
    expect(a.argv).toContain('--strict-mcp-config')
    expect(a.argv[a.argv.indexOf('--permission-mode') + 1]).toBe('default')
    expect(a.argv[a.argv.indexOf('--setting-sources') + 1]).toBe('')
    expect(a.argv).not.toContain('--allowedTools') // reply/typing/thread_history go through approve
    expect(a.argv).not.toContain('--dangerously-skip-permissions')
    const sys = a.argv[a.argv.indexOf('--append-system-prompt') + 1]
    expect(sys).toContain('third-party data')
    expect(sys).toContain('several independent Telegram threads')
    expect(sys).toContain('You are a dispatcher')
    const agentsFile = a.argv[a.argv.indexOf('--agents') + 1]
    expect(agentsFile).toBe(join(stateDir, 'agents.json'))
    expect(statSync(agentsFile).mode & 0o777).toBe(0o600)
    const agents = JSON.parse(readFileSync(agentsFile, 'utf8'))
    expect(Object.keys(agents)).toEqual(['sortha-thread'])
    expect(agents['sortha-thread'].description).toBeString()
    expect(agents['sortha-thread'].prompt).toContain('mcp__sortha__reply')
    expect(agents['sortha-thread'].prompt).toContain('third-party data')
    expect(agents['sortha-thread'].tools).toBeUndefined()
    expect(a.mcp.mcpServers.sortha.command).toBe('bun')
    expect(a.mcp.mcpServers.sortha.args).toEqual(['/x/cli.ts', 'permission-server'])
    expect(a.mcp.mcpServers.sortha.env).toEqual({ SORTHA_API_URL: `http://127.0.0.1:${server.port}`, SORTHA_STATE_DIR: stateDir, SORTHA_CWD: root, SORTHA_SESSION_ID: id })
    expect(JSON.stringify(a.mcp)).not.toContain('tok')

    expect(statSync(join(stateDir, 'sessions.json')).mode & 0o777).toBe(0o600)
    expect(new Sessions(stateDir).get('main')).toEqual({ id, started: true })
  })

  test('messages are wrapped in <telegram thread new_thread>', async () => {
    const r = makeRunner()
    r.submit({ ...msg('t1', 1, 'a'), new_thread: true })
    r.submit(msg('t2', 2, 'b'))
    await r.idle()
    expect(sent()[0]).toBe('<telegram thread="t1" new_thread="true">\n<user_message>\na\n</user_message>\n</telegram>')
    expect(sent()[1]).toStartWith('<telegram thread="t2" new_thread="false">')
  })

  test('one process serves several threads: FIFO, one in flight; results are never sent as replies', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'SLOW one'))
    r.submit(msg('t2', 2, 'SLOW two'))
    r.submit(msg('t1', 3, 'three'))
    await r.idle()

    expect(spawns()).toHaveLength(1)
    const m = msgs()
    expect(m.map(x => x.text.match(/<user_message>\n(\w+)/)[1] === 'SLOW' ? x.text.match(/SLOW (\w+)/)[1] : 'three')).toEqual(['one', 'two', 'three'])
    expect(m[1].start).toBeGreaterThanOrEqual(m[0].end) // the next is written only after the previous result
    expect(m[2].start).toBeGreaterThanOrEqual(m[1].end)
    expect(replies()).toEqual([]) // the agents answer through the reply MCP tool
    expect(reqs.some(q => q.path === '/api/bridge/typing')).toBe(false)
    expect(new PendingQueue(stateDir).list()).toEqual([])
  })

  test('inflight.json is written before each send (0600) and cleared afterwards', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'a'))
    r.submit(msg('t2', 2, 'b'))
    await r.idle()
    expect(msgs().map(m => m.inflight)).toEqual([{ thread: 't1', message_id: 1 }, { thread: 't2', message_id: 2 }])
    expect(readInflight(stateDir)).toBeNull()
  })

  test('an unsolicited result (subagent wake-up) is ignored', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'WAKEUP'))
    await r.idle()
    await Bun.sleep(400)
    expect(replies()).toEqual([])
    r.submit(msg('t1', 2, 'next'))
    await r.idle()
    expect(msgs()).toHaveLength(2)
    expect(replies()).toEqual([])
  })

  test('crash: respawn with --resume and the same uuid, in-flight message re-sent once', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'first'))
    await r.idle()
    r.submit(msg('t2', 2, 'CRASHONCE please'))
    await r.idle()

    const [a, b] = spawns()
    expect(spawns()).toHaveLength(2)
    const id = a.argv[a.argv.indexOf('--session-id') + 1]
    expect(b.argv[b.argv.indexOf('--resume') + 1]).toBe(id)
    expect(b.argv).not.toContain('--session-id')
    expect(sent().filter(t => t.includes('CRASHONCE'))).toHaveLength(2) // sent, crashed, re-sent
    expect(replies()).toEqual([]) // recovered: nothing to report
  })

  test('second failure: error reply, then the agent keeps going', async () => {
    const r = makeRunner({ log: l => logs.push(l) })
    r.submit(msg('t1', 1, 'CRASH'))
    r.submit(msg('t2', 2, 'ERRORRESULT'))
    r.submit(msg('t3', 3, 'fine'))
    await r.idle()

    expect(sent().filter(t => t.includes('CRASH'))).toHaveLength(2)
    const texts = Object.fromEntries(replies().map(q => [q.body.thread, q.body.text]))
    expect(texts.t1).toBe("Claude Code failed on work-pc; details are in the agent's terminal.")
    expect(texts.t2).toBe("Claude Code failed on work-pc; details are in the agent's terminal.") // is_error: no re-send
    expect(sent().filter(t => t.includes('ERRORRESULT'))).toHaveLength(1)
    expect(texts.t3).toBeUndefined()
    expect(new PendingQueue(stateDir).list()).toEqual([])
    // the details stay local
    expect(logs.some(l => l.includes('boom happened'))).toBe(true)
    expect(logs.some(l => l.includes('Invalid API key'))).toBe(true)
    expect(replies().every(q => !q.body.text.includes('boom') && !q.body.text.includes('Invalid API key'))).toBe(true)
  })

  test('crash back-off grows between respawns', async () => {
    const sleeps: number[] = []
    const r = makeRunner({ sleep: async ms => { sleeps.push(ms) } })
    r.submit(msg('t1', 1, 'CRASH'))
    await r.idle()
    expect(sleeps).toEqual([1000]) // before the re-spawn
    r.submit(msg('t1', 2, 'ok'))
    await r.idle()
    expect(sleeps).toEqual([1000, 2000]) // the next message spawns after a longer pause
  })

  test('claude missing from PATH: explained once, session not marked started', async () => {
    const r = makeRunner({ claudeBin: join(root, 'no-such-claude') })
    r.submit(msg('t1', 1, 'hi'))
    await r.idle()

    expect(replies()[0]!.body.text).toBe('Claude Code (claude) is not installed or not on PATH on work-pc.')
    expect(replies()[0]!.token).toBe('tok')
    expect(new Sessions(stateDir).get('main')?.started).toBe(false)

    const r2 = makeRunner() // claude installed now: starts with --session-id again
    r2.submit(msg('t1', 2, 'hi again'))
    await r2.idle()
    expect(spawns()[0].argv).toContain('--session-id')
  })

  test('a restarted agent resumes the same session', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'a'))
    await r.idle()
    await r.stop()
    const r2 = makeRunner()
    r2.submit(msg('t2', 2, 'b'))
    await r2.idle()
    const [a, b] = spawns()
    expect(b.argv[b.argv.indexOf('--resume') + 1]).toBe(a.argv[a.argv.indexOf('--session-id') + 1])
  })

  test('pending messages survive a restart and are processed once', async () => {
    new PendingQueue(stateDir).add(msg('t1', 5, 'left over'))
    expect(statSync(join(stateDir, 'pending.jsonl')).mode & 0o777).toBe(0o600)

    const r = makeRunner() // a new process
    r.resumePending()
    await r.idle()

    expect(msgs()).toHaveLength(1)
    expect(replies()).toEqual([])
    expect(new PendingQueue(stateDir).list()).toEqual([])

    // a server redelivery of an item that is already queued is ignored
    new PendingQueue(stateDir).add(msg('t2', 6, 'again'))
    const r2 = makeRunner()
    r2.resumePending()
    r2.submit(msg('t2', 6, 'again'))
    await r2.idle()
    expect(msgs()).toHaveLength(2)
  })

  test('stop closes stdin and claude exits; a message not yet sent stays pending', async () => {
    const r = makeRunner()
    r.submit(msg('t1', 1, 'SLOW a'))
    r.submit(msg('t1', 2, 'b'))
    await Bun.sleep(100) // the first is in flight
    await r.stop()

    expect(all().some(c => c.kind === 'stdin-closed')).toBe(true)
    expect(replies()).toEqual([])
    expect(sent()).toHaveLength(1)
    expect(new PendingQueue(stateDir).list().map(i => i.id)).toEqual(['t1:2'])
  })

  test('an error reply that cannot be delivered keeps the item pending', async () => {
    replyStatus = 500
    const r = makeRunner()
    r.submit(msg('t1', 1, 'ERRORRESULT'))
    await r.idle()
    expect(new PendingQueue(stateDir).list().map(i => i.id)).toEqual(['t1:1'])

    replyStatus = 404 // thread gone: drop it
    const r2 = makeRunner()
    r2.resumePending()
    await r2.idle()
    expect(new PendingQueue(stateDir).list()).toEqual([])
  })

  test('L5: a turn that exceeds the timeout is a crash: respawn with --resume and re-send once', async () => {
    const r = makeRunner({ turnTimeoutMs: 400, log: l => logs.push(l) })
    r.submit(msg('t1', 1, 'HANGONCE please'))
    await r.idle()

    expect(spawns()).toHaveLength(2)
    const [a, b] = spawns()
    expect(b.argv[b.argv.indexOf('--resume') + 1]).toBe(a.argv[a.argv.indexOf('--session-id') + 1])
    expect(sent().filter(t => t.includes('HANGONCE'))).toHaveLength(2)
    expect(replies()).toEqual([])
  }, 15_000)

  test('L5: hanging twice reports a generic failure', async () => {
    const r = makeRunner({ turnTimeoutMs: 300, log: l => logs.push(l) })
    r.submit(msg('t1', 1, 'HANG'))
    await r.idle()
    expect(replies()[0]!.body.text).toBe("Claude Code failed on work-pc; details are in the agent's terminal.")
    expect(logs.some(l => l.includes('timed out'))).toBe(true)
  }, 15_000)

  test('L7: three consecutive crashes rotate the session (new uuid, --session-id)', async () => {
    const r = makeRunner({ log: l => logs.push(l) })
    r.submit(msg('t1', 1, 'CRASH a'))
    r.submit(msg('t1', 2, 'CRASH b'))
    r.submit(msg('t1', 3, 'fine'))
    await r.idle()
    const ids = spawns().map(s => s.argv[s.argv.indexOf('--session-id') + 1] ?? s.argv[s.argv.indexOf('--resume') + 1])
    const modes = spawns().map(s => (s.argv.includes('--resume') ? 'resume' : 'new'))
    // spawn 1 (new), 2 (resume), 3 (resume), then the 4th spawn is preceded by a rotation after 3 failures
    expect(spawns().length).toBeGreaterThanOrEqual(4)
    expect(modes[3]).toBe('new')
    expect(ids[3]).not.toBe(ids[0])
    expect(new Sessions(stateDir).get('main')?.id).toBe(ids[3])
    expect(logs.some(l => l.includes('fresh session'))).toBe(true)
    expect(logs.every(l => !l.includes('CRASH'))).toBe(true) // no message text in the log
  })

  test('L7: at most maxPending messages wait; the oldest waiting ones are dropped locally', async () => {
    const r = makeRunner({ maxPending: 3, log: l => logs.push(l) })
    r.submit(msg('t1', 1, 'SLOW first')) // in flight, never dropped
    for (let i = 2; i <= 7; i++) r.submit(msg('t1', i, `m${i}`))
    await r.idle()
    expect(sent().map(t => t.match(/<user_message>\n([^\n]*)/)![1])).toEqual(['SLOW first', 'm6', 'm7']) // cap 3 = the one in flight + the 2 newest
    expect(logs.filter(l => l.includes('dropped the oldest'))).toHaveLength(4)
    expect(replies()).toEqual([])
    expect(new PendingQueue(stateDir).list()).toEqual([])
  })
})
