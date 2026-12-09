import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store'
import { Api } from '../server/api'
import { Tools, NOT_PAIRED } from '../server/tools'

type Req = { method: string; path: string; token: string | null; body: any }
let root: string
let store: Store
let server: ReturnType<typeof Bun.serve>
let handler: (r: Req) => Response
let reqs: Req[]
let tools: Tools
let started: number

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sortha-tools-'))
  store = new Store(join(root, 'state'))
  reqs = []
  started = 0
  handler = () => Response.json({})
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(r) {
      const u = new URL(r.url)
      const t = await r.text()
      const req = { method: r.method, path: u.pathname, token: r.headers.get('x-bridge-token'), body: t ? JSON.parse(t) : null }
      reqs.push(req)
      return handler(req)
    },
  })
  const api = new Api(`http://127.0.0.1:${server.port}`, () => store.loadDevice()?.token ?? null)
  tools = new Tools({ api, store, hostname: 'my-host', startLoop: () => { started++ } })
})
afterEach(() => {
  server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

const text = (r: { content: { text: string }[] }) => r.content[0]!.text
const pairDevice = () => store.saveDevice({ token: 'tok', name: 'my-host' })
const inRec = (id: number) => ({
  message_id: id, reply_to_message_id: null, direction: 'in' as const, text: `q${id}`, date: 'd',
})

test('lists the exact tool names', () => {
  expect(tools.definitions().map(t => t.name)).toEqual(['pair', 'reply', 'typing', 'thread_history', 'unpair'])
})

test('tools refuse when not paired', async () => {
  for (const [name, args] of [
    ['reply', { thread: 't', text: 'x' }],
    ['typing', { thread: 't' }],
    ['thread_history', { thread: 't' }],
    ['unpair', {}],
  ] as const) {
    const r = await tools.call(name, args)
    expect(text(r)).toBe('Not paired. Run /sortha:pair <code> first.')
    expect(r.isError).toBe(true)
  }
  expect(NOT_PAIRED).toBe('Not paired. Run /sortha:pair <code> first.')
  expect(reqs).toHaveLength(0)
})

test('pair with bad code returns friendly error', async () => {
  handler = () => Response.json({ error: 'invalid_code' }, { status: 400 })
  const r = await tools.call('pair', { code: 'NOPE' })
  expect(text(r)).toBe('Invalid or expired code. Send /claude to the bot for a new one.')
  expect(store.loadDevice()).toBeNull()
  expect(started).toBe(0)
})

test('pair saves device and starts loop', async () => {
  handler = () => Response.json({ token: 'newtok' })
  const r = await tools.call('pair', { code: 'K7QM-2XPA' })
  expect(text(r)).toBe('Paired as my-host.')
  expect(reqs[0]!.body).toEqual({ code: 'K7QM-2XPA', name: 'my-host' })
  expect(store.loadDevice()).toEqual({ token: 'newtok', name: 'my-host' })
  expect(started).toBe(1)
})

test('reply defaults reply_to to last incoming', async () => {
  pairDevice()
  store.append('th', inRec(11))
  store.append('th', inRec(12))
  handler = () => Response.json({ message_ids: [20] })
  const r = await tools.call('reply', { thread: 'th', text: 'answer' })
  expect(text(r)).toBe('sent, message_ids=20')
  expect(reqs[0]!.body).toEqual({ thread: 'th', text: 'answer', reply_to: 12 })
  expect(reqs[0]!.token).toBe('tok')
})

test('reply honours explicit reply_to and omits it when no history', async () => {
  pairDevice()
  handler = () => Response.json({ message_ids: [20] })
  await tools.call('reply', { thread: 'fresh', text: 'a' })
  expect(reqs[0]!.body).toEqual({ thread: 'fresh', text: 'a' })
  store.append('th', inRec(11))
  await tools.call('reply', { thread: 'th', text: 'a', reply_to: 5 })
  expect(reqs[1]!.body.reply_to).toBe(5)
})

test('reply records out ids', async () => {
  pairDevice()
  store.append('th', inRec(11))
  handler = () => Response.json({ message_ids: [20, 21, 22] })
  const r = await tools.call('reply', { thread: 'th', text: 'long answer' })
  expect(text(r)).toBe('sent, message_ids=20,21,22')
  const out = store.history('th').filter(x => x.direction === 'out')
  expect(out.map(x => [x.message_id, x.text])).toEqual([[20, 'long answer'], [21, ''], [22, '']])
  expect(out[0]!.reply_to_message_id).toBe(11)
  expect(out[1]!.reply_to_message_id).toBe(20)
})

test('reply 502 records partial ids and returns error text', async () => {
  pairDevice()
  store.append('th', inRec(11))
  handler = () => Response.json({ error: 'telegram_failed', message_ids: [20] }, { status: 502 })
  const r = await tools.call('reply', { thread: 'th', text: 'abc' })
  expect(r.isError).toBe(true)
  expect(text(r)).toContain('telegram_failed')
  expect(text(r)).toContain('20')
  expect(text(r)).not.toContain('abc')
  expect(store.history('th').filter(x => x.direction === 'out').map(x => x.message_id)).toEqual([20])
})

test('reply on revoked token clears device and says so', async () => {
  pairDevice()
  handler = () => Response.json({ error: 'Unauthorized' }, { status: 401 })
  const r = await tools.call('reply', { thread: 'th', text: 'x' })
  expect(r.isError).toBe(true)
  expect(text(r)).toContain('/sortha:pair')
  expect(store.loadDevice()).toBeNull()
})

test('thread_history returns local JSON, typing and unpair hit the API', async () => {
  pairDevice()
  store.append('th', inRec(11))
  const h = JSON.parse(text(await tools.call('thread_history', { thread: 'th' })))
  expect(h).toHaveLength(1)
  expect(h[0].text).toBe('q11')
  expect(reqs).toHaveLength(0)
  await tools.call('typing', { thread: 'th' })
  expect(reqs[0]).toMatchObject({ method: 'POST', path: '/api/bridge/typing', body: { thread: 'th' } })
  const r = await tools.call('unpair', {})
  expect(reqs[1]).toMatchObject({ method: 'DELETE', path: '/api/bridge/device' })
  expect(store.loadDevice()).toBeNull()
  expect(text(r)).toBe('Unpaired.')
})

test('invalid arguments give an error, not a crash', async () => {
  pairDevice()
  const r = await tools.call('reply', { thread: 'th' })
  expect(r.isError).toBe(true)
  const u = await tools.call('nope', {})
  expect(u.isError).toBe(true)
})
