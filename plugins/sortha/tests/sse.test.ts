import { test, expect } from 'bun:test'
import { parseSse, newSseState } from '../server/sse'

test('parseSse handles split chunks and comments', () => {
  let st = newSseState()
  let r = parseSse(': hb\n\nda', st)
  expect(r.events).toEqual([])
  st = r.state
  r = parseSse('ta: {"a":1}\n', st)
  expect(r.events).toEqual([])
  st = r.state
  r = parseSse('\ndata: x\r\ndata: y\r\n\r\nid: 5\ndata:z\n\n', st)
  expect(r.events).toEqual(['{"a":1}', 'x\ny', 'z'])
})

test('parseSse ignores events without data and non-data fields', () => {
  const r = parseSse('event: ping\nid: 1\n\n: c\n\n', newSseState())
  expect(r.events).toEqual([])
})

test('parseSse does not mutate the previous state', () => {
  const st = newSseState()
  parseSse('data: a\n', st)
  expect(st).toEqual(newSseState())
})
