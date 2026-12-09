import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store'
import { Api } from '../server/api'
import { Bridge, formatContent } from '../server/bridge'

type Req = { method: string; path: string; token: string | null; body: any }
type Handler = (req: Req) => Response | Promise<Response>

let root: string
let store: Store
let server: ReturnType<typeof Bun.serve>
let handler: Handler
let reqs: Req[]
let api: Api
let notes: { content: string; meta: Record<string, string> }[]
let sleeps: number[]
let ctl: AbortController

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sortha-bridge-'))
  store = new Store(join(root, 'state'))
  store.saveDevice({ token: 'tok', name: 'h' })
  reqs = []
  notes = []
  sleeps = []
  ctl = new AbortController()
  handler = () => Response.json({ events: [] })
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(r) {
      const u = new URL(r.url)
      const text = await r.text()
      const req: Req = {
        method: r.method,
        path: u.pathname + u.search,
        token: r.headers.get('x-bridge-token'),
        body: text ? JSON.parse(text) : null,
      }
      reqs.push(req)
      return handler(req)
    },
  })
  api = new Api(`http://127.0.0.1:${server.port}`, () => store.loadDevice()?.token ?? null)
})
afterEach(() => {
  server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

const mk = () =>
  new Bridge({
    api,
    store,
    notify: async (content, meta) => { notes.push({ content, meta }) },
    sleep: async ms => { sleeps.push(ms) },
  })

const ev = (o: Record<string, unknown> = {}) => ({
  type: 'message',
  event_id: 'e1',
  thread: 'th1',
  new_thread: true,
  message_id: 11,
  reply_to_message_id: 10,
  text: 'what is needed?',
  context: 'PLRM-1 ctx',
  link: 'https://jira/x',
  stale: false,
  ...o,
})

test('pollOnce notifies with notification block for new thread and acks', async () => {
  handler = r => r.path.startsWith('/api/bridge/poll')
    ? Response.json({ events: [ev()] })
    : Response.json({ acked: 1 })
  await mk().pollOnce(25)
  expect(reqs[0]!.path).toBe('/api/bridge/poll?wait=25')
  expect(reqs[0]!.token).toBe('tok')
  expect(notes).toHaveLength(1)
  expect(notes[0]!.content).toBe(
    '<notification>\nPLRM-1 ctx\nhttps://jira/x\n</notification>\n<user_message>\nwhat is needed?\n</user_message>',
  )
  expect(notes[0]!.meta).toEqual({ thread: 'th1', new_thread: 'true', message_id: '11', stale: 'false' })
  const ack = reqs.find(r => r.path === '/api/bridge/ack')!
  expect(ack.method).toBe('POST')
  expect(ack.body).toEqual({ event_ids: ['e1'] })
  const h = store.history('th1')
  expect(h).toHaveLength(1)
  expect(h[0]).toMatchObject({
    message_id: 11, reply_to_message_id: 10, direction: 'in', text: 'what is needed?',
    context: 'PLRM-1 ctx', link: 'https://jira/x',
  })
  expect(store.isSeen('e1')).toBe(true)
})

test('follow-up event has no notification block', async () => {
  handler = r => r.path.startsWith('/api/bridge/poll')
    ? Response.json({ events: [ev({ new_thread: false, context: null, link: null, stale: true })] })
    : Response.json({ acked: 1 })
  await mk().pollOnce(25)
  expect(notes[0]!.content).toBe('<user_message>\nwhat is needed?\n</user_message>')
  expect(notes[0]!.meta.new_thread).toBe('false')
  expect(notes[0]!.meta.stale).toBe('true')
})

test('new thread without context has no notification block; link omitted when null', async () => {
  handler = r => r.path.startsWith('/api/bridge/poll')
    ? Response.json({ events: [ev({ context: null, link: null }), ev({ event_id: 'e2', link: null })] })
    : Response.json({ acked: 2 })
  await mk().pollOnce(25)
  expect(notes[0]!.content).toBe('<user_message>\nwhat is needed?\n</user_message>')
  expect(notes[1]!.content).toBe(
    '<notification>\nPLRM-1 ctx\n</notification>\n<user_message>\nwhat is needed?\n</user_message>',
  )
})

test('redelivered seen event is acked but not notified', async () => {
  store.markSeen(['e1'])
  handler = r => r.path.startsWith('/api/bridge/poll')
    ? Response.json({ events: [ev()] })
    : Response.json({ acked: 1 })
  await mk().pollOnce(25)
  expect(notes).toHaveLength(0)
  expect(store.history('th1')).toHaveLength(0)
  expect(reqs.find(r => r.path === '/api/bridge/ack')!.body).toEqual({ event_ids: ['e1'] })
})

test('crash between notify and ack: restart does not push twice', async () => {
  let ackFails = true
  handler = r => {
    if (r.path.startsWith('/api/bridge/poll')) return Response.json({ events: [ev()] })
    return ackFails ? new Response('boom', { status: 500 }) : Response.json({ acked: 1 })
  }
  await expect(mk().pollOnce(25)).rejects.toThrow()
  expect(notes).toHaveLength(1)
  ackFails = false
  await mk().pollOnce(25) // "restarted" bridge, backend redelivers
  expect(notes).toHaveLength(1)
  expect(store.history('th1')).toHaveLength(1)
})

test('401 clears device, sends one system message, stops', async () => {
  handler = () => Response.json({ error: 'Unauthorized' }, { status: 401 })
  await mk().run(ctl.signal)
  expect(store.loadDevice()).toBeNull()
  expect(notes).toHaveLength(1)
  expect(notes[0]!.content).toBe('Sortha disconnected this device. Run /sortha:pair <code> to reconnect.')
  expect(notes[0]!.meta).toEqual({ thread: 'system', new_thread: 'false', message_id: '0', stale: 'false' })
  expect(reqs).toHaveLength(1)
  expect(sleeps).toEqual([])
})

test('run does nothing when not paired', async () => {
  store.clearDevice()
  await mk().run(ctl.signal)
  expect(reqs).toHaveLength(0)
})

test('network error backs off 1s,2s,4s... capped at 30s and recovers', async () => {
  let n = 0
  handler = r => {
    if (!r.path.startsWith('/api/bridge/poll')) return Response.json({ acked: 1 })
    n++
    if (n <= 7) return new Response('down', { status: 503 })
    if (n === 8) return Response.json({ events: [ev()] })
    if (n === 9) return new Response('down', { status: 503 })
    ctl.abort()
    return Response.json({ events: [] })
  }
  await mk().run(ctl.signal)
  expect(sleeps).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 1000])
  expect(notes).toHaveLength(1)
})

test('connection refused is survived with backoff', async () => {
  const dead = new Api('http://127.0.0.1:1', () => 'tok')
  let calls = 0
  const b = new Bridge({
    api: dead,
    store,
    notify: async () => {},
    sleep: async ms => { sleeps.push(ms); if (++calls >= 3) ctl.abort() },
  })
  await b.run(ctl.signal)
  expect(sleeps).toEqual([1000, 2000, 4000])
})

test('api: pair, reply and error mapping', async () => {
  const { InvalidCode, Unauthorized, ApiError } = await import('../server/api')
  handler = r => {
    if (r.path === '/api/bridge/pair') {
      return r.body.code === 'GOOD' ? Response.json({ token: 'newtok' }) : Response.json({ error: 'invalid_code' }, { status: 400 })
    }
    if (r.path === '/api/bridge/reply') {
      if (r.body.thread === 'bad') return Response.json({ error: 'telegram_failed', message_ids: [5] }, { status: 502 })
      if (r.body.thread === 'gone') return Response.json({ error: 'Resource not found' }, { status: 404 })
      return Response.json({ message_ids: [7, 8] })
    }
    return new Response(null, { status: 401 })
  }
  const anon = new Api(`http://127.0.0.1:${server.port}`, () => null)
  expect(await anon.pair('GOOD', 'host')).toBe('newtok')
  expect(reqs.at(-1)!.token).toBeNull()
  await expect(anon.pair('BAD', 'host')).rejects.toBeInstanceOf(InvalidCode)
  expect(await api.reply('t', 'hi', 3)).toEqual([7, 8])
  expect(reqs.at(-1)!.body).toEqual({ thread: 't', text: 'hi', reply_to: 3 })
  await api.reply('t', 'hi')
  expect(reqs.at(-1)!.body).toEqual({ thread: 't', text: 'hi' })
  const e = await api.reply('bad', 'x').catch(e => e)
  expect(e).toBeInstanceOf(ApiError)
  expect(e.status).toBe(502)
  expect(e.partialMessageIds).toEqual([5])
  expect((await api.reply('gone', 'x').catch(e => e)).status).toBe(404)
  await expect(api.typing('t')).rejects.toBeInstanceOf(Unauthorized)
  await expect(api.unpair()).rejects.toBeInstanceOf(Unauthorized)
})

describe('quote', () => {
  test('quoted fragment goes before the user message', () => {
    const content = formatContent({
      type: 'message', event_id: 'q1', thread: 't1', new_thread: false, message_id: 9,
      reply_to_message_id: 7, text: 'видишь цитату?', quote: 'строка из ответа',
      context: null, link: null, stale: false,
    })
    expect(content).toBe('<quote>\nстрока из ответа\n</quote>\n<user_message>\nвидишь цитату?\n</user_message>')
  })
})

describe('forward', () => {
  test('forwarded text is wrapped with its author, not as the user message', () => {
    const content = formatContent({
      type: 'message', event_id: 'f1', thread: 't1', new_thread: false, message_id: 10,
      reply_to_message_id: null, text: 'Это уже сильно облегчает трекинг)', forward_from: 'Иван П.',
      context: null, link: null, stale: false,
    })
    expect(content).toBe('<forwarded_message>\nFrom: Иван П.\n\nЭто уже сильно облегчает трекинг)\n</forwarded_message>')
  })
})

describe('replied-to text', () => {
  const base = {
    type: 'message' as const, event_id: 'r1', thread: 't1', new_thread: true, message_id: 20,
    reply_to_message_id: 13, text: 'что тут?', reply_to_text: 'Claude Code isn\'t running right now',
    context: null, link: null, stale: false,
  }

  test('shown when the replied message is not in local history', () => {
    expect(formatContent(base)).toBe("<replied_to>\nClaude Code isn't running right now\n</replied_to>\n<user_message>\nчто тут?\n</user_message>")
  })

  test('omitted when the replied message is already known', () => {
    expect(formatContent(base, { repliedKnown: true })).toBe('<user_message>\nчто тут?\n</user_message>')
  })

  test('omitted when the user quoted a fragment', () => {
    expect(formatContent({ ...base, quote: 'running' })).toBe('<quote>\nrunning\n</quote>\n<user_message>\nчто тут?\n</user_message>')
  })
})
