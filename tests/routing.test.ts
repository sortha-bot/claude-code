import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeInflight } from '../src/queue'
import { clearRouteCache, routePermission } from '../src/routing'

let root: string
let stateDir: string
let sub: string
let proj: string
const SESSION = '11111111-2222-3333-4444-555555555555'
const opts = (over = {}) => ({ stateDir, sessionId: SESSION, claudeHome: root, waitMs: 0, stepMs: 10, ...over })

const toolUse = (id: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id }] } }) + '\n'
const agent = (id: string, description: string, toolUseId: string) => {
  writeFileSync(join(sub, `agent-${id}.jsonl`), toolUse(toolUseId))
  writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify({ description }))
}
const main = (toolUseId: string) => writeFileSync(join(proj, `${SESSION}.jsonl`), toolUse(toolUseId))

beforeEach(() => {
  clearRouteCache()
  root = mkdtempSync(join(tmpdir(), 'sortha-route-'))
  stateDir = join(root, 'state')
  mkdirSync(stateDir)
  // any project dir name: the mangled name is never reconstructed
  proj = join(root, 'projects', '-some-mangled-dir')
  sub = join(proj, SESSION, 'subagents')
  mkdirSync(sub, { recursive: true })
  mkdirSync(join(root, 'projects', '-other-project', 'unrelated'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('routePermission', () => {
  test('found by tool_use_id in a subagent transcript under any project dir, named by meta.json', async () => {
    agent('a1', 't-other', 'toolu_AAA')
    agent('a2', 't-abc123', 'toolu_BBB')
    writeInflight(stateDir, { thread: 'inflight', message_id: 1 })
    expect(await routePermission('toolu_BBB', opts())).toEqual({ kind: 'thread', thread: 'abc123', agent: 't-abc123' })
  })

  test('only a real tool_use block counts, not any mention of the id', async () => {
    writeFileSync(join(sub, 'agent-x.jsonl'), JSON.stringify({ message: { content: [{ type: 'text', text: 'toolu_FAKE' }] } }) + '\n')
    writeFileSync(join(sub, 'agent-x.meta.json'), JSON.stringify({ description: 't-x' }))
    expect(await routePermission('toolu_FAKE', opts())).toBeNull()
  })

  test('found in the main transcript: the dispatcher, working on the in-flight thread', async () => {
    main('toolu_MAIN')
    expect(await routePermission('toolu_MAIN', opts())).toEqual({ kind: 'dispatcher', thread: null, agent: null })
    writeInflight(stateDir, { thread: 'flight', message_id: 2 })
    expect(await routePermission('toolu_MAIN', opts())).toEqual({ kind: 'dispatcher', thread: 'flight', agent: null })
  })

  test('a subagent that is not a thread agent is refused', async () => {
    agent('a1', 'not-a-thread-agent', 'toolu_X')
    writeInflight(stateDir, { thread: 'flight', message_id: 2 })
    expect(await routePermission('toolu_X', opts())).toBeNull()
  })

  test('a lagging transcript is waited for', async () => {
    setTimeout(() => agent('a1', 't-late', 'toolu_LATE'), 100)
    expect(await routePermission('toolu_LATE', opts({ waitMs: 2000 }))).toEqual({ kind: 'thread', thread: 'late', agent: 't-late' })
  })

  test('unknown id, no id, no session, bad session id, missing dirs: null, never a fallback', async () => {
    writeInflight(stateDir, { thread: 'flight', message_id: 2 })
    expect(await routePermission('toolu_NONE', opts({ waitMs: 50 }))).toBeNull()
    expect(await routePermission(undefined, opts())).toBeNull()
    expect(await routePermission('toolu_NONE', opts({ sessionId: null }))).toBeNull()
    expect(await routePermission('toolu_NONE', opts({ sessionId: '../..' }))).toBeNull()
    expect(await routePermission('toolu_NONE', opts({ claudeHome: join(root, 'nowhere') }))).toBeNull()
  })

  test('hits are cached: a later lookup does not need the transcript', async () => {
    agent('a1', 't-abc', 'toolu_C')
    const first = await routePermission('toolu_C', opts())
    rmSync(join(sub, 'agent-a1.jsonl'))
    expect(await routePermission('toolu_C', opts())).toEqual(first)
  })
})
