import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type PendingItem = {
  /** `${thread}:${message_id}`: Telegram message ids are unique per chat, so this dedupes redelivery. */
  id: string
  thread: string
  message_id: number
  /** Already formatted (defanged) prompt text. */
  content: string
}

export const itemId = (thread: string, messageId: number): string => `${thread}:${messageId}`

/** Messages acked on the server but not answered yet: pending.jsonl in the state dir (0600). */
export class PendingQueue {
  private readonly file: string
  private items: PendingItem[]

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = join(dir, 'pending.jsonl')
    this.items = this.load()
  }

  private load(): PendingItem[] {
    if (!existsSync(this.file)) return []
    const out: PendingItem[] = []
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line) continue
      try {
        const it = JSON.parse(line) as PendingItem
        if (typeof it.id === 'string' && typeof it.thread === 'string' && typeof it.content === 'string' && !out.some(o => o.id === it.id)) out.push(it)
      } catch { /* skip corrupt line */ }
    }
    return out
  }

  private save(): void {
    writeFileSync(this.file, this.items.map(i => JSON.stringify(i) + '\n').join(''), { mode: 0o600 })
    chmodSync(this.file, 0o600)
  }

  list(): PendingItem[] {
    return [...this.items]
  }

  has(id: string): boolean {
    return this.items.some(i => i.id === id)
  }

  /** @returns false when the item was already queued */
  add(item: PendingItem): boolean {
    if (this.has(item.id)) return false
    this.items.push(item)
    this.save()
    return true
  }

  remove(id: string): void {
    const before = this.items.length
    this.items = this.items.filter(i => i.id !== id)
    if (this.items.length !== before) this.save()
  }
}
