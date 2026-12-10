import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

/**
 * Exclusive `<stateDir>/agent.lock` holding our pid, so two agents (or an agent and a stale one) never share a state dir.
 * @returns a release function, or the pid of the live process that holds the lock.
 */
export function acquireLock(stateDir: string, pid = process.pid): { release: () => void } | { heldBy: number } {
  const file = join(stateDir, 'agent.lock')
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(file, String(pid), { flag: 'wx', mode: 0o600 })
      chmodSync(file, 0o600)
      return { release: () => { try { if (readFileSync(file, 'utf8').trim() === String(pid)) rmSync(file, { force: true }) } catch { /* already gone */ } } }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    let held = NaN
    try { held = Number.parseInt(readFileSync(file, 'utf8'), 10) } catch { continue } // vanished: retry
    if (Number.isInteger(held) && held > 0 && held !== pid && alive(held)) return { heldBy: held }
    rmSync(file, { force: true }) // stale: its owner is gone (or the file is garbage)
  }
  throw new Error('could not take the agent lock')
}
