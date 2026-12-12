import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { ApiError, type Api } from './api'
import { collectAllowRules, collectDenyRules, protectedDenyRules, sessionSettingsArgs, type Mode } from './settings-rules'
import { AGENTS, DISPATCHER_INSTRUCTIONS } from './prompt'
import type { McpServers } from './user-mcp'
import { clearInflight, writeInflight, type PendingItem, type PendingQueue } from './queue'
import type { Sessions } from './sessions'

export type RunnerApi = Pick<Api, 'reply'>

export type RunnerOptions = {
  api: RunnerApi
  queue: PendingQueue
  sessions: Sessions
  /** Folder `claude` runs in. */
  cwd: string
  /** Home dir for reading ~/.claude/settings.json rules (tests). */
  homeDir?: string
  /** ask: every action asks in Telegram (default); edits: file edits in the folder run without asking; auto: Claude Code's own classifier decides, no buttons. */
  mode?: Mode
  /**
   * `sortha --mcp`: the user's own and plugin MCP servers, added next to the sortha server; also turns off
   * `--strict-mcp-config` so claude.ai connectors load. Undefined without --mcp. Their tool calls ask like any other.
   */
  mcpServers?: McpServers
  /** Called once when the agent cannot go on (e.g. auto mode is not available); the runner has stopped taking turns. */
  onFatal?: (message: string) => void
  deviceName: string
  apiUrl: string
  stateDir: string
  /** sha256 of the device token, passed to the permission server so it refuses a swapped token. */
  deviceHash?: string
  /** How to start `sortha permission-server`: e.g. { command: process.execPath, args: [cliPath] }. */
  self: { command: string; args: string[] }
  claudeBin?: string
  sleep?: (ms: number) => Promise<void>
  /** How long stop() waits for claude to exit after closing stdin. */
  stopWaitMs?: number
  /** A turn that takes longer is treated as a crash (default 10 min). */
  turnTimeoutMs?: number
  /** Messages kept waiting at most; the oldest are dropped beyond it (default 200). */
  maxPending?: number
  /** Local diagnostics (the agent's terminal, never Telegram). Default: stderr. */
  log?: (line: string) => void
}

type TurnOutcome =
  | { kind: 'ok' }
  | { kind: 'failed'; message: string }
  | { kind: 'crashed'; message: string }
  | { kind: 'missing' }
  | { kind: 'aborted' }

type Live = {
  proc: ChildProcessWithoutNullStreams
  stderr: string
  startedAt: number
  sawResult: boolean
  exited: Promise<void>
}

const SESSION_KEY = 'main'
const PERMISSION_MODES: Record<Mode, string> = { ask: 'default', edits: 'acceptEdits', auto: 'auto' }
const EARLY_EXIT_MS = 10_000 // an exit this soon after the start, before any result, is a startup failure
export const AUTO_UNAVAILABLE = 'Auto mode is not available for this Claude account. Run without --auto.'
const MAX_SENDS = 2 // the first try plus one re-send after a crash
const ROTATE_AFTER_FAILURES = 3 // consecutive crashes before the session is replaced by a fresh one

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
  private readonly timedOut = new WeakSet<Live>()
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
    this.capPending()
    this.kick()
  }

  private log(line: string): void {
    (this.o.log ?? ((l: string) => console.error(l)))(`sortha: ${line}`)
  }

  /** Keeps at most maxPending messages; the oldest waiting ones (never the one in flight) are dropped with a local warning. */
  private capPending(): void {
    const max = this.o.maxPending ?? 200
    while (this.fifo.length > max) {
      const [dropped] = this.fifo.splice(this.looping ? 1 : 0, 1)
      if (!dropped) break
      this.o.queue.remove(dropped.id)
      this.log(`more than ${max} messages are waiting; dropped the oldest (thread ${safeAttr(dropped.thread)})`)
    }
  }

  /** Re-schedules everything left in pending.jsonl by a previous run. */
  resumePending(): void {
    for (const item of this.o.queue.list()) if (!this.fifo.some(i => i.id === item.id)) this.fifo.push(item)
    this.capPending()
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
      try { live.proc.stdin.end() } catch { /* already closed */ }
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
      if (outcome.kind !== 'missing') this.log(`Claude Code failed (thread ${safeAttr(item.thread)}): ${outcome.message}`)
      const text =
        outcome.kind === 'missing' ? `Claude Code (claude) is not installed or not on PATH on ${this.o.deviceName}.`
        : `Claude Code failed on ${this.o.deviceName}; details are in the agent's terminal.`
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
        ...this.o.mcpServers,
        // Last, so it always wins: it answers the permission prompts.
        sortha: {
          command: this.o.self.command,
          args: [...this.o.self.args, 'permission-server'],
          env: { SORTHA_API_URL: this.o.apiUrl, SORTHA_STATE_DIR: this.o.stateDir, SORTHA_CWD: this.o.cwd, SORTHA_SESSION_ID: sessionId, ...(this.o.deviceHash ? { SORTHA_DEVICE_SHA256: this.o.deviceHash } : {}) },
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

  private mode(): Mode {
    return this.o.mode ?? 'ask'
  }

  private settingsArgs(): string[] {
    const { cwd, homeDir, stateDir } = this.o
    return sessionSettingsArgs({
      mode: this.mode(),
      allow: collectAllowRules(cwd, homeDir).rules,
      deny: [...collectDenyRules(cwd, homeDir), ...protectedDenyRules({ cwd, stateDir, home: homeDir })],
    })
  }

  /** True when claude died right at the start of an auto-mode run with an error that names the mode. */
  private autoRefused(live: Live): boolean {
    return this.mode() === 'auto' && !live.sawResult && Date.now() - live.startedAt < EARLY_EXIT_MS && /auto/i.test(live.stderr)
  }

  /** The live process, or a fresh one (after a back-off if the previous one failed). */
  private async ensureLive(): Promise<Live | { kind: 'missing' } | { kind: 'failed'; message: string }> {
    if (this.live) return this.live
    if (this.failures > 0) await this.sleep(Math.min(1000 * 2 ** (this.failures - 1), 30_000))
    if (this.failures >= ROTATE_AFTER_FAILURES) {
      this.o.sessions.rotate(SESSION_KEY)
      this.failures = 0
      this.log(`Claude Code crashed ${ROTATE_AFTER_FAILURES} times in a row; starting a fresh session (the old conversation is not resumed)`)
    }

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
      // Only Claude Code's defaults plus the sortha server: no user/project settings (allow rules, hooks, plugins) and no
      // other MCP servers. With --mcp the user's and plugins' servers come in through --mcp-config, and strict mode is
      // dropped so the claude.ai connectors of the signed-in account connect too; `--setting-sources ""` still keeps the
      // project's .mcp.json (and plugins) out (checked with Claude Code 2.1.345).
      ...(this.o.mcpServers === undefined ? ['--strict-mcp-config'] : []),
      '--permission-mode', PERMISSION_MODES[this.mode()],
      '--setting-sources', '',
      // ...except the deny rules (user's, project's and our protected paths, which also hold when claude does not ask us) and the safe allow rules.
      ...this.settingsArgs(),
      '--permission-prompt-tool', 'mcp__sortha__approve',
    ]
    let proc: ChildProcessWithoutNullStreams
    try {
      proc = spawn(this.o.claudeBin ?? 'claude', args, { cwd: this.o.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      return { kind: 'failed', message: firstLine(String((err as Error)?.message ?? err)) || 'could not start' }
    }

    // A missing binary is reported asynchronously as an 'error' event ('spawn' fires once it started).
    const started = await new Promise<NodeJS.ErrnoException | null>(resolve => {
      proc.once('spawn', () => resolve(null))
      proc.once('error', err => resolve(err))
    })
    if (started) {
      if (started.code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'failed', message: firstLine(String(started.message ?? started)) || 'could not start' }
    }

    const live: Live = { proc, stderr: '', startedAt: Date.now(), sawResult: false, exited: Promise.resolve() }
    proc.stdin.on('error', () => { /* a dead process: its exit handler resolves the turn as crashed */ })
    proc.on('error', () => { /* after start: the close handler reports it */ })
    const stdoutDone = new Promise<void>(resolve => {
      const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
      rl.on('line', raw => { const line = raw.trim(); if (line) this.onEvent(line) })
      rl.on('close', resolve)
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (d: string) => { live.stderr = (live.stderr + d).slice(-4000) })
    const exitCode = new Promise<number | null>(resolve => proc.once('close', code => resolve(code)))
    live.exited = Promise.all([stdoutDone, exitCode]).then(([, code]) => {
      if (this.live === live) this.live = null
      const done = this.turnDone
      if (this.autoRefused(live) && !this.stopped) {
        this.stopped = true
        this.turnDone = null
        this.o.onFatal?.(AUTO_UNAVAILABLE)
        done?.({ kind: 'aborted' }) // stays pending; no restart loop
        return
      }
      if (done) {
        this.turnDone = null
        this.failures++
        done({ kind: 'crashed', message: this.timedOut.has(live) ? 'the turn timed out' : firstLine(live.stderr) || `exit code ${code}` })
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
    if (this.live) this.live.sawResult = true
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

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = new Promise<TurnOutcome>(r => { this.turnDone = r })
      timer = setTimeout(() => {
        // A hung turn is a crash: the exit handler reports it and the normal respawn/re-send rule applies.
        this.timedOut.add(live)
        live.proc.kill()
        setTimeout(() => { try { live.proc.kill('SIGKILL') } catch { /* gone */ } }, 5000).unref?.()
      }, this.o.turnTimeoutMs ?? 10 * 60_000)
      writeInflight(this.o.stateDir, { thread: item.thread, message_id: item.message_id })
      const content = `<telegram thread="${safeAttr(item.thread)}" new_thread="${item.new_thread ? 'true' : 'false'}">\n${item.content}\n</telegram>`
      const line = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
      try {
        live.proc.stdin.write(line)
      } catch {
        // a dead process: its exit handler resolves the turn as crashed
      }
      return await outcome
    } finally {
      clearTimeout(timer)
      this.turnDone = null
      clearInflight(this.o.stateDir)
    }
  }
}
