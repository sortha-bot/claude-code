import { test, expect, afterEach } from 'bun:test'
import { validateApiUrl } from '../server/config'
import { Api } from '../server/api'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

test('validateApiUrl accepts https and local http, rejects the rest', () => {
  expect(validateApiUrl('https://api.sortha.com/')).toBe('https://api.sortha.com')
  expect(validateApiUrl('http://localhost:8080')).toBe('http://localhost:8080')
  expect(validateApiUrl('http://127.0.0.1')).toBe('http://127.0.0.1')
  expect(() => validateApiUrl('http://api.sortha.com')).toThrow()
  expect(() => validateApiUrl('ftp://localhost')).toThrow()
  expect(() => validateApiUrl('nonsense')).toThrow()
})

test('Api never follows redirects', async () => {
  let init: RequestInit | undefined
  globalThis.fetch = (async (_u: unknown, i?: RequestInit) => { init = i; return new Response('{}') }) as typeof fetch
  await new Api('https://x.test', () => 'tok').poll()
  expect(init?.redirect).toBe('error')
})
