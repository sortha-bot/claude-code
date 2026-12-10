import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, type Api } from '../../plugins/sortha/server/api'
import { AGENTS, DISPATCHER_INSTRUCTIONS } from './prompt'
import { clearInflight, writeInflight, writeLastThread, type PendingItem, type PendingQueue } from './queue'
import type { Sessions } from './sessions'

export type RunnerApi = Pick<Api, 'reply'>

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
  sleep?: (ms: number) => Promise<void>
  /** How long stop() waits for claude to exit after closing stdin. */
  stopWaitMs?: number
}

type TurnOutcome =
  | { kind: 'ok' }
  | { kind: 'failed'; message: string }
  | { kind: 'crashed'; message: string }
  | { kind: 'missing' }
  | { kind: 'aborted' }

type Live = {
  proc: ReturnType<typeof Bun.spawn>
  stderr: string
  exited: Promise<void>
}

const SESSION_KEY = 'main'
const MAX_SENDS = 2 // the first try plus one re-send after a crash

const firstLine = (s: string, max = 200): string => (s.split('\n').find(l => l.trim() !== '') ?? '').trim().slice(0, max)
const safeAttr = (s: string): string => s.replace(/[^A-Za-z0-9_:.-]/g, '_')

/**
 * Keeps ONE long-lived `claude -p --input-format stream-json` process, a dispatcher that hands every Telegram thread to its own background subagent.
 * Messages go in one at a time, in arrival order; a turn's `result` only means "ready for the next one".
 * Answers reach Telegram through the `reply` MCP tool (see permission-server.ts), never from `result`; only failures are reported here.
 */
export class Runner {
  private readonly o: RunnerOptions
  private readonly configDir: string
  private readonly fifo: PendingItem[] = []
  private looping = false
  private stopped = false
  private live: Live | null = null
  private failures = 0
  private turnDone: ((o: TurnOutcome) => void) | null = null
  private readonly idleWaiters: (() => void)[] = []

  constructor(o: RunnerOptions) {
    this.o = o
    this.configDir = mkdtempSync(join(tmpdir(), 'sortha-agent-'))
    chmodSync(this.configDir, 0o700)
  }

  /** Queues a new message (durably) and schedules it. A redelivered duplicate is ignored. */
  submit(item: PendingItem): void {
    if (!this.o.queue.add(item)) return
    this.fifo.push(item)
    this.kick()
  }

  /** Re-schedules everything left in pending.jsonl by a previous run. */
  resumePending(): void {
    for (const item of this.o.queue.list()) if (!this.fifo.some(i => i.id === item.id)) this.fifo.push(item)
    this.kick()
  }

  /** Resolves when everything scheduled so far has finished. */
  async idle(): Promise<void> {
    if (!this.looping) return
    await new Promise<void>(r => this.idleWaiters.push(r))
  }

  /** Closes claude's stdin (it exits on its own), waits a few seconds, then kills it. Unanswered messages stay in pending.jsonl. */
  async stop(): Promise<void> {
    this.stopped = true
    const live = this.live
    if (live) {
      try { void (live.proc.stdin as any)?.end?.() } catch { /* already closed */ }
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([live.exited, new Promise<void>(r => { timer = setTimeout(r, this.o.stopWaitMs ?? 5000) })])
      clearTimeout(timer)
      if (this.live === live) live.proc.kill()
      await live.exited
    }
    await this.idle()
  }

  dispose(): void {
    this.stopped = true
    this.live?.proc.kill()
    clearInflight(this.o.stateDir)
    rmSync(this.configDir, { recursive: true, force: true })
  }

  private kick(): void {
    if (this.looping || this.stopped) return
    this.looping = true
    void this.loop().finally(() => {
      this.looping = false
      this.idleWaiters.splice(0).forEach(r => r())
    })
  }

  private async loop(): Promise<void> {
    while (!this.stopped && this.fifo.length > 0) {
      const item = this.fifo[0]!
      const outcome = await this.attempt(item)
      if (outcome.kind === 'aborted') return // stays pending for the next start
      this.fifo.shift()
      if (outcome.kind === 'ok') { this.o.queue.remove(item.id); continue } // the agent answers through the reply tool
      const text =
        outcome.kind === 'missing' ? `Claude Code (claude) is not installed or not on PATH on ${this.o.deviceName}.`
        : `Claude Code failed: ${outcome.message}`
      if (await this.sendReply(item, text)) this.o.queue.remove(item.id)
    }
  }

  /** One message: up to two sends (the second one only after the process crashed). */
  private async attempt(item: PendingItem): Promise<TurnOutcome> {
    let last: TurnOutcome = { kind: 'aborted' }
    for (let sends = 0; sends < MAX_SENDS; sends++) {
      last = await this.turn(item)
      if (last.kind !== 'crashed') return last
      if (this.stopped) return { kind: 'aborted' }
    }
    return last
  }

  /** @returns true when the item is done (delivered, or undeliverable for good) */
  private async sendReply(item: PendingItem, text: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.o.api.reply(item.thread, text, item.message_id)
        return true
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return true // thread is gone: nobody to tell
        if (err instanceof ApiError && err.status === 502) return true // partly delivered: do not rerun Claude
        await this.sleep(1000 * (attempt + 1))
      }
    }
    return false // stays in pending.jsonl for the next start
  }

  private sleep(ms: number): Promise<void> {
    return (this.o.sleep ?? ((n: number) => new Promise<void>(r => setTimeout(r, n))))(ms)
  }

  private mcpConfig(sessionId: string): string {
    const file = join(this.configDir, 'mcp.json')
    writeFileSync(file, JSON.stringify({
      mcpServers: {
        sortha: {
          command: this.o.self.command,
          args: [...this.o.self.args, 'permission-server'],
          env: { SORTHA_API_URL: this.o.apiUrl, SORTHA_STATE_DIR: this.o.stateDir, SORTHA_CWD: this.o.cwd, SORTHA_SESSION_ID: sessionId },
        },
      },
    }), { mode: 0o600 })
    return file
  }

  private agentsFile(): string {
    const file = join(this.o.stateDir, 'agents.json')
    writeFileSync(file, JSON.stringify(AGENTS), { mode: 0o600 })
    chmodSync(file, 0o600)
    return file
  }

  /** The live process, or a fresh one (after a back-off if the previous one failed). */
  private async ensureLive(): Promise<Live | { kind: 'missing' } | { kind: 'failed'; message: string }> {
    if (this.live) return this.live
    if (this.failures > 0) await this.sleep(Math.min(1000 * 2 ** (this.failures - 1), 30_000))

    const session = this.o.sessions.getOrCreate(SESSION_KEY)
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      session.started ? '--resume' : '--session-id', session.id,
      '--append-system-prompt', DISPATCHER_INSTRUCTIONS,
      '--agents', this.agentsFile(),
      '--mcp-config', this.mcpConfig(session.id),
      '--allowedTools', 'mcp__sortha__reply,mcp__sortha__typing,mcp__sortha__thread_history',
      '--permission-prompt-tool', 'mcp__sortha__approve',
    ]
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn([this.o.claudeBin ?? 'claude', ...args], {
        cwd: this.o.cwd,
        env: process.env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'failed', message: firstLine(String((err as Error)?.message ?? err)) || 'could not start' }
    }

    const live: Live = { proc, stderr: '', exited: Promise.resolve() }
    const readStdout = async () => {
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
      const dec = new TextDecoder()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line) this.onEvent(line)
        }
      }
    }
    const readStderr = async () => {
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader()
      const dec = new TextDecoder()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        live.stderr = (live.stderr + dec.decode(value, { stream: true })).slice(-4000)
      }
    }
    live.exited = Promise.all([readStdout().catch(() => {}), readStderr().catch(() => {}), proc.exited]).then(([, , code]) => {
      if (this.live === live) this.live = null
      const done = this.turnDone
      if (done) {
        this.turnDone = null
        this.failures++
        done({ kind: 'crashed', message: firstLine(live.stderr) || `exit code ${code}` })
      }
    })
    this.live = live
    return live
  }

  private onEvent(line: string): void {
    let ev: any
    try { ev = JSON.parse(line) } catch { return }
    if (!ev || typeof ev !== 'object') return
    this.o.sessions.markStarted(SESSION_KEY) // claude is running with this id: later spawns resume it
    if (ev.type !== 'result') return
    const done = this.turnDone
    if (!done) return
    this.turnDone = null
    this.failures = 0
    if (ev.is_error === true) done({ kind: 'failed', message: firstLine(typeof ev.result === 'string' ? ev.result : '') || 'unknown error' })
    else done({ kind: 'ok' }) // the text is deliberately dropped
  }

  private async turn(item: PendingItem): Promise<TurnOutcome> {
    const live = await this.ensureLive()
    if ('kind' in live) return live
    if (this.stopped) return { kind: 'aborted' }

    try {
      const outcome = new Promise<TurnOutcome>(r => { this.turnDone = r })
      writeInflight(this.o.stateDir, { thread: item.thread, message_id: item.message_id })
      writeLastThread(this.o.stateDir, item.thread)
      const content = `<telegram thread="${safeAttr(item.thread)}" new_thread="${item.new_thread ? 'true' : 'false'}">\n${item.content}\n</telegram>`
      const line = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
      try {
        const stdin = live.proc.stdin as any
        stdin.write(line)
        void stdin.flush?.()
      } catch {
        // a dead process: its exit handler resolves the turn as crashed
      }
      return await outcome
    } finally {
      this.turnDone = null
      clearInflight(this.o.stateDir)
    }
  }
}
