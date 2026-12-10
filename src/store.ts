import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export type HistoryRecord = {
  message_id: number
  reply_to_message_id: number | null
  direction: 'in' | 'out'
  text: string
  date: string
  quote?: string | null
  forward_from?: string | null
  attachments?: string[]
  context?: string | null
  link?: string | null
}

export type Device = { token: string; name: string }

const SEEN_LIMIT = 500

/** Local state: device token, dedupe list, per-thread history. Dir 0700, files 0600. */
export class Store {
  private readonly threadsDir: string

  constructor(private readonly dir: string) {
    this.threadsDir = join(dir, 'threads')
    mkdirSync(this.threadsDir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    chmodSync(this.threadsDir, 0o700)
  }

  private write(path: string, data: string): void {
    writeFileSync(path, data, { mode: 0o600 })
    chmodSync(path, 0o600)
  }

  private readJson<T>(path: string): T | null {
    if (!existsSync(path)) return null
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T
    } catch {
      return null
    }
  }

  loadDevice(): Device | null {
    const d = this.readJson<Device>(join(this.dir, 'device.json'))
    return d && typeof d.token === 'string' && d.token !== '' ? d : null
  }

  saveDevice(d: Device): void {
    this.write(join(this.dir, 'device.json'), JSON.stringify({ token: d.token, name: d.name }))
  }

  clearDevice(): void {
    rmSync(join(this.dir, 'device.json'), { force: true })
  }

  private seenIds(): string[] {
    const s = this.readJson<string[]>(join(this.dir, 'seen.json'))
    return Array.isArray(s) ? s : []
  }

  isSeen(eventId: string): boolean {
    return this.seenIds().includes(eventId)
  }

  markSeen(eventIds: string[]): void {
    const cur = this.seenIds()
    const have = new Set(cur)
    for (const id of eventIds) if (!have.has(id)) { cur.push(id); have.add(id) }
    this.write(join(this.dir, 'seen.json'), JSON.stringify(cur.slice(-SEEN_LIMIT)))
  }

  private threadFile(thread: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(thread)) throw new Error('invalid thread id')
    return join(this.threadsDir, `${thread}.jsonl`)
  }

  append(thread: string, rec: HistoryRecord): void {
    const f = this.threadFile(thread)
    appendFileSync(f, JSON.stringify(rec) + '\n', { mode: 0o600 })
    chmodSync(f, 0o600)
  }

  history(thread: string): HistoryRecord[] {
    const f = this.threadFile(thread)
    if (!existsSync(f)) return []
    const out: HistoryRecord[] = []
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue
      try { out.push(JSON.parse(line) as HistoryRecord) } catch { /* skip corrupt line */ }
    }
    return out
  }

  lastIncoming(thread: string): number | null {
    const h = this.history(thread)
    for (let i = h.length - 1; i >= 0; i--) if (h[i]!.direction === 'in') return h[i]!.message_id
    return null
  }

  pruneOlderThan(days: number, now: Date): void {
    const cutoff = now.getTime() - days * 86400_000
    for (const name of readdirSync(this.threadsDir)) {
      if (!name.endsWith('.jsonl')) continue
      const p = join(this.threadsDir, name)
      if (statSync(p).mtimeMs < cutoff) unlinkSync(p)
    }
  }
}
