import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Session = {
  id: string
  /** True once `claude` actually ran with this id, so later spawns must `--resume` it. */
  started: boolean
}

/** Key -> Claude session uuid (sessions.json, 0600). The agent uses one session, key `main`, for all threads. */
export class Sessions {
  private readonly file: string
  private data: Record<string, Session>

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = join(dir, 'sessions.json')
    this.data = this.load()
  }

  private load(): Record<string, Session> {
    if (!existsSync(this.file)) return {}
    try {
      const d = JSON.parse(readFileSync(this.file, 'utf8'))
      return d && typeof d === 'object' ? d : {}
    } catch {
      return {}
    }
  }

  private save(): void {
    writeFileSync(this.file, JSON.stringify(this.data), { mode: 0o600 })
    chmodSync(this.file, 0o600)
  }

  get(thread: string): Session | null {
    return this.data[thread] ?? null
  }

  /** Existing session, or a fresh one saved before anything runs. */
  getOrCreate(thread: string): Session {
    const cur = this.data[thread]
    if (cur) return cur
    const s = { id: crypto.randomUUID(), started: false }
    this.data[thread] = s
    this.save()
    return s
  }

  markStarted(thread: string): void {
    const s = this.data[thread]
    if (s && !s.started) {
      s.started = true
      this.save()
    }
  }

  /** Replaces the session with a fresh, not yet started one (the old conversation is abandoned). */
  rotate(thread: string): Session {
    const s = { id: crypto.randomUUID(), started: false }
    this.data[thread] = s
    this.save()
    return s
  }
}
