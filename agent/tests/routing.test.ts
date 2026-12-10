import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeInflight, writeLastThread } from '../src/queue'
import { projectDirName, routePermission } from '../src/routing'

let root: string
let stateDir: string
let sub: string
const cwd = '/home/u/my.proj'
const opts = () => ({ stateDir, sessionId: 'sess1', cwd, claudeHome: root, waitMs: 0, stepMs: 10 })

const agent = (id: string, description: string, toolUseId: string) => {
  writeFileSync(join(sub, `agent-${id}.jsonl`), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId }] } }) + '\n')
  writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify({ description }))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sortha-route-'))
  stateDir = join(root, 'state')
  mkdirSync(stateDir)
  sub = join(root, 'projects', projectDirName(cwd), 'sess1', 'subagents')
  mkdirSync(sub, { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('routePermission', () => {
  test('project dir name replaces / and .', () => {
    expect(projectDirName('/home/u/my.proj')).toBe('-home-u-my-proj')
  })

  test('found by tool_use_id in the subagent transcript, named by meta.json', async () => {
    agent('a1', 't-other', 'toolu_AAA')
    agent('a2', 't-abc123', 'toolu_BBB')
    writeInflight(stateDir, { thread: 'inflight', message_id: 1 })
    expect(await routePermission('toolu_BBB', opts())).toEqual({ thread: 'abc123', agent: 't-abc123' })
  })

  test('a lagging transcript is waited for', async () => {
    setTimeout(() => agent('a1', 't-late', 'toolu_LATE'), 100)
    expect(await routePermission('toolu_LATE', { ...opts(), waitMs: 2000 })).toEqual({ thread: 'late', agent: 't-late' })
  })

  test('falls back to the in-flight thread, then to the last thread, then to nothing', async () => {
    agent('a1', 'not-a-thread-agent', 'toolu_X')
    expect(await routePermission('toolu_X', opts())).toBeNull()
    writeLastThread(stateDir, 'last')
    expect(await routePermission('toolu_X', opts())).toEqual({ thread: 'last', agent: null })
    writeInflight(stateDir, { thread: 'flight', message_id: 2 })
    expect(await routePermission('toolu_X', opts())).toEqual({ thread: 'flight', agent: null })
    expect(await routePermission(undefined, opts())).toEqual({ thread: 'flight', agent: null })
  })

  test('unknown id after a wait falls back, a missing subagents dir is fine', async () => {
    writeLastThread(stateDir, 'last')
    expect(await routePermission('toolu_NONE', { ...opts(), waitMs: 50 })).toEqual({ thread: 'last', agent: null })
    expect(await routePermission('toolu_NONE', { ...opts(), claudeHome: join(root, 'nowhere') })).toEqual({ thread: 'last', agent: null })
  })
})
