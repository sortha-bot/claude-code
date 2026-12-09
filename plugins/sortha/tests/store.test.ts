import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, statSync, readdirSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, type HistoryRecord } from '../server/store'

let dir: string
let store: Store
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'sortha-store-')), 'state')
  store = new Store(dir)
})
afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }))

const rec = (id: number, direction: 'in' | 'out' = 'in'): HistoryRecord => ({
  message_id: id,
  reply_to_message_id: null,
  direction,
  text: `m${id}`,
  date: '2026-12-09T10:00:00Z',
})

test('device roundtrip and clear', () => {
  expect(store.loadDevice()).toBeNull()
  store.saveDevice({ token: 't', name: 'host' })
  expect(store.loadDevice()).toEqual({ token: 't', name: 'host' })
  store.clearDevice()
  expect(store.loadDevice()).toBeNull()
  store.clearDevice() // idempotent
})

test('files are 0600 and dir 0700', () => {
  store.saveDevice({ token: 't', name: 'h' })
  store.markSeen(['a'])
  store.append('th1', rec(1))
  store.append('th1', rec(2))
  const mode = (p: string) => statSync(p).mode & 0o777
  expect(mode(dir)).toBe(0o700)
  expect(mode(join(dir, 'threads'))).toBe(0o700)
  expect(mode(join(dir, 'device.json'))).toBe(0o600)
  expect(mode(join(dir, 'seen.json'))).toBe(0o600)
  expect(mode(join(dir, 'threads', 'th1.jsonl'))).toBe(0o600)
})

test('seen keeps last 500', () => {
  store.markSeen(Array.from({ length: 600 }, (_, i) => `e${i}`))
  expect(store.isSeen('e0')).toBe(false)
  expect(store.isSeen('e99')).toBe(false)
  expect(store.isSeen('e100')).toBe(true)
  expect(store.isSeen('e599')).toBe(true)
  // persisted across instances
  expect(new Store(dir).isSeen('e599')).toBe(true)
})

test('history append/read and lastIncoming', () => {
  expect(store.history('t')).toEqual([])
  expect(store.lastIncoming('t')).toBeNull()
  store.append('t', rec(1, 'in'))
  store.append('t', rec(2, 'out'))
  store.append('t', { ...rec(3, 'in'), context: 'ctx', link: 'http://l' })
  store.append('t', rec(4, 'out'))
  expect(store.history('t').map(r => r.message_id)).toEqual([1, 2, 3, 4])
  expect(store.history('t')[2]!.context).toBe('ctx')
  expect(store.lastIncoming('t')).toBe(3)
})

test('prune removes old thread files only', () => {
  store.append('old', rec(1))
  store.append('new', rec(2))
  const now = new Date('2026-12-09T00:00:00Z')
  const old = new Date(now.getTime() - 31 * 86400_000)
  const fresh = new Date(now.getTime() - 5 * 86400_000)
  utimesSync(join(dir, 'threads', 'old.jsonl'), old, old)
  utimesSync(join(dir, 'threads', 'new.jsonl'), fresh, fresh)
  store.saveDevice({ token: 't', name: 'h' })
  store.pruneOlderThan(30, now)
  expect(readdirSync(join(dir, 'threads'))).toEqual(['new.jsonl'])
  expect(existsSync(join(dir, 'device.json'))).toBe(true)
})

test('rejects thread ids that would escape the threads dir', () => {
  expect(() => store.append('../x', rec(1))).toThrow()
})
