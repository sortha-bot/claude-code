import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, type Api } from '../../plugins/sortha/server/api'
import { INSTRUCTIONS } from './prompt'
import type { PendingItem, PendingQueue } from './queue'
import type { Sessions } from './sessions'

export type RunnerApi = Pick<Api, 'reply' | 'typing'>

export type RunnerOptions = {
  api: RunnerApi
  queue: PendingQueue
  sessions: Sessions
  /** Folder `claude` runs in. */
  cwd: string
  deviceName: string
  apiUrl: string
  stateDir: string
  /** How to start `sortha permission-server`: e.g. { command: process.execPath, args: [cliPath] }. */
  self: { command: string; args: string[] }
  claudeBin?: string
  concurrency?: number
  typingMs?: number
  sleep?: (ms: number) => Promise<void>
}

type ClaudeOutcome =
  | { kind: 'ok'; text: string }
  | { kind: 'failed'; message: string; ran: boolean }
  | { kind: 'missing' }

const firstLine = (s: string, max = 200): string => (s.split('\n').find(l => l.trim() !== '') ?? '').trim().slice(0, max)

/** Runs `claude -p` once per incoming message: one session per thread, strictly ordered per thread. */
export class Runner {
  private readonly o: RunnerOptions
  private readonly chains = new Map<string, Promise<void>>()
  private readonly limit: number
  private active = 0
  private readonly waiters: (() => void)[] = []
  private readonly configDir: string
  private readonly inflight = new Set<Promise<void>>()

  constructor(o: RunnerOptions) {
    this.o = o
    this.limit = o.concurrency ?? 3
    this.configDir = mkdtempSync(join(tmpdir(), 'sortha-agent-'))
    chmodSync(this.configDir, 0o700)
  }

  /** Queues a new message (durably) and schedules it. A redelivered duplicate is ignored. */
  submit(item: PendingItem): void {
    if (!this.o.queue.add(item)) return
    this.schedule(item)
  }

  /** Re-schedules everything left in pending.jsonl by a previous run. */
  resumePending(): void {
    for (const item of this.o.queue.list()) this.schedule(item)
  }

  /** Resolves when everything scheduled so far has finished. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight])
  }

  dispose(): void {
    rmSync(this.configDir, { recursive: true, force: true })
  }

  private schedule(item: PendingItem): void {
    const prev = this.chains.get(item.thread) ?? Promise.resolve()
    const next = prev.then(() => this.process(item)).catch(() => {})
    this.chains.set(item.thread, next)
    this.inflight.add(next)
    void next.finally(() => {
      this.inflight.delete(next)
      if (this.chains.get(item.thread) === next) this.chains.delete(item.thread)
    })
  }

  private async acquire(): Promise<void> {
    if (this.active < this.limit) { this.active++; return }
    await new Promise<void>(r => this.waiters.push(r))
  }

  private release(): void {
    const w = this.waiters.shift()
    if (w) w() // hand the slot over
    else this.active--
  }

  private async process(item: PendingItem): Promise<void> {
    await this.acquire()
    let outcome: ClaudeOutcome
    try {
      outcome = await this.runClaude(item)
    } finally {
      this.release()
    }

    const text =
      outcome.kind === 'ok' ? outcome.text
      : outcome.kind === 'missing' ? `Claude Code (claude) is not installed or not on PATH on ${this.o.deviceName}.`
      : `Claude Code failed: ${outcome.message}`
    if (await this.sendReply(item, text)) this.o.queue.remove(item.id)
  }

  /** @returns true when the item is done (delivered, or undeliverable for good) */
  private async sendReply(item: PendingItem, text: string): Promise<boolean> {
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.o.api.reply(item.thread, text, item.message_id)
        return true
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return true // thread is gone: nobody to tell
        if (err instanceof ApiError && err.status === 502) return true // partly delivered: do not rerun Claude
        await sleep(1000 * (attempt + 1))
      }
    }
    return false // stays in pending.jsonl for the next start
  }

  private mcpConfig(thread: string): string {
    const file = join(this.configDir, `${thread.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
    writeFileSync(file, JSON.stringify({
      mcpServers: {
        sortha: {
          command: this.o.self.command,
          args: [...this.o.self.args, 'permission-server'],
          env: { SORTHA_THREAD: thread, SORTHA_API_URL: this.o.apiUrl, SORTHA_STATE_DIR: this.o.stateDir },
        },
      },
    }), { mode: 0o600 })
    return file
  }

  private async runClaude(item: PendingItem): Promise<ClaudeOutcome> {
    const session = this.o.sessions.getOrCreate(item.thread)
    const args = [
      '-p', item.content,
      session.started ? '--resume' : '--session-id', session.id,
      '--output-format', 'json',
      '--append-system-prompt', INSTRUCTIONS,
      '--mcp-config', this.mcpConfig(item.thread),
      '--permission-prompt-tool', 'mcp__sortha__approve',
    ]

    const typing = () => { void this.o.api.typing(item.thread).catch(() => {}) }
    typing()
    const timer = setInterval(typing, this.o.typingMs ?? 4000)
    try {
      let proc: ReturnType<typeof Bun.spawn>
      try {
        proc = Bun.spawn([this.o.claudeBin ?? 'claude', ...args], {
          cwd: this.o.cwd,
          env: process.env,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' }
        return { kind: 'failed', message: firstLine(String((err as Error)?.message ?? err)) || 'could not start', ran: false }
      }
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout as ReadableStream).text(),
        new Response(proc.stderr as ReadableStream).text(),
        proc.exited,
      ])

      let parsed: any = null
      try { parsed = JSON.parse(stdout) } catch { /* not JSON */ }
      if (parsed && typeof parsed === 'object') this.o.sessions.markStarted(item.thread)

      if (parsed && parsed.is_error !== true && code === 0) {
        const result = typeof parsed.result === 'string' ? parsed.result.trim() : ''
        return { kind: 'ok', text: result || '(Claude returned no text)' }
      }
      const reason = (parsed && typeof parsed.result === 'string' && firstLine(parsed.result)) || firstLine(stderr) || `exit code ${code}`
      return { kind: 'failed', message: reason, ran: parsed !== null }
    } finally {
      clearInterval(timer)
    }
  }
}

