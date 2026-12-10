import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cwdRefusal } from '../src/cli'
import { DeviceGuard } from '../src/device-guard'
import { acquireLock } from '../src/lock'
import { Store } from '../../plugins/sortha/server/store'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sortha-safety-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('cwdRefusal (L6)', () => {
  test('refuses /, the home dir, and the state dir or any ancestor of it', () => {
    const home = join(root, 'home')
    const state = join(home, '.config', 'sortha')
    mkdirSync(state, { recursive: true })
    mkdirSync(join(home, 'proj'))
    expect(cwdRefusal('/', home, state)).toContain('filesystem root')
    expect(cwdRefusal(home, home, state)).toContain('home directory')
    expect(cwdRefusal(join(home, '.config'), home, state)).toContain('state folder')
    expect(cwdRefusal(state, home, state)).toContain('state folder')
    expect(cwdRefusal(root, home, state)).toContain('state folder')
    expect(cwdRefusal(join(home, 'proj'), home, state)).toBeNull()
    expect(cwdRefusal(join(home, '.config', 'sortha-other'), home, state)).toBeNull()
  })

  test('resolves symlinks', () => {
    const home = join(root, 'home')
    const state = join(home, 'state')
    mkdirSync(state, { recursive: true })
    symlinkSync(home, join(root, 'link'))
    expect(cwdRefusal(join(root, 'link'), '/nowhere', state)).toContain('state folder')
  })
})

describe('agent.lock (M3)', () => {
  test('exclusive while the holder is alive; released on request; a stale lock is taken over', () => {
    const a = acquireLock(root)
    expect('release' in a).toBe(true)
    expect(readFileSync(join(root, 'agent.lock'), 'utf8')).toBe(String(process.pid))
    // another live process (our parent) holds it
    rmSync(join(root, 'agent.lock'))
    writeFileSync(join(root, 'agent.lock'), String(process.ppid))
    expect(acquireLock(root)).toEqual({ heldBy: process.ppid })
    // stale: a pid that does not exist
    writeFileSync(join(root, 'agent.lock'), '2147483646')
    const b = acquireLock(root)
    expect('release' in b).toBe(true)
    ;(b as any).release()
    expect(() => readFileSync(join(root, 'agent.lock'))).toThrow()
    // garbage content counts as stale
    writeFileSync(join(root, 'agent.lock'), 'junk')
    expect('release' in acquireLock(root)).toBe(true)
  })

  test('release does not remove a lock someone else took', () => {
    const a = acquireLock(root) as { release: () => void }
    writeFileSync(join(root, 'agent.lock'), String(process.ppid))
    a.release()
    expect(readFileSync(join(root, 'agent.lock'), 'utf8')).toBe(String(process.ppid))
  })
})

describe('DeviceGuard (H5)', () => {
  test('hands out the token while device.json is unchanged, then stops the agent once', () => {
    const store = new Store(root)
    store.saveDevice({ token: 'tok-1', name: 'h' })
    let changes = 0
    const g = DeviceGuard.fromCurrent(() => store.loadDevice(), () => { changes++ })!
    expect(g.check()).toBe('tok-1')
    expect(changes).toBe(0)
    store.saveDevice({ token: 'tok-1', name: 'renamed' }) // same token: fine
    expect(g.check()).toBe('tok-1')
    store.saveDevice({ token: 'tok-2', name: 'h' })
    expect(g.check()).toBeNull()
    expect(g.check()).toBeNull()
    expect(changes).toBe(1)
    store.clearDevice()
    expect(g.check()).toBeNull()
    store.saveDevice({ token: 'tok-1', name: 'h' }) // restored, but we already stopped
    expect(g.check()).toBe('tok-1')
  })
})
