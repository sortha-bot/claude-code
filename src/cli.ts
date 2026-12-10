import { realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Api, InvalidCode, Unauthorized } from './api'
import { Bridge, DISCONNECTED_TEXT } from './bridge'
import { validateApiUrl } from './config'
import { Store } from './store'
import pkg from '../package.json'
import { DeviceGuard } from './device-guard'
import { acquireLock } from './lock'
import { runPermissionServer } from './permission-server'
import { PendingQueue, itemId } from './queue'
import { Runner } from './runner'
import { Sessions } from './sessions'

const USAGE = 'Usage: sortha pair <CODE> | sortha | sortha unpair | sortha --help | sortha --version'

const HELP = `sortha: chat with Claude Code on this computer from Telegram

Usage:
  sortha pair <CODE>   pair this computer (send /claude to the Sortha bot for a code)
  sortha               start the agent in the current project folder (Ctrl+C to stop)
  sortha unpair        revoke this device and delete the local token
  sortha --help        show this help
  sortha --version     show the version

Environment: SORTHA_API_URL (default https://api.sortha.com), SORTHA_STATE_DIR (default ~/.config/sortha)`

const version = (): string => pkg.version

function config(): { apiUrl: string; stateDir: string } {
  let apiUrl: string
  try {
    apiUrl = validateApiUrl(process.env.SORTHA_API_URL || 'https://api.sortha.com')
  } catch (err) {
    console.error((err as Error).message)
    process.exit(1)
  }
  return { apiUrl, stateDir: process.env.SORTHA_STATE_DIR || join(homedir(), '.config', 'sortha') }
}

const real = (p: string): string => { try { return realpathSync(p) } catch { return p } }

/** @returns why this folder must not be served, or null. Claude gets write access to the folder, so it must not contain the agent's own state. */
export function cwdRefusal(cwd: string, home: string, stateDir: string): string | null {
  const c = real(cwd)
  const state = real(stateDir)
  if (c === sep) return 'Refusing to run in the filesystem root. Start sortha in a project folder.'
  if (c === real(home)) return 'Refusing to run in your home directory. Start sortha in a project folder.'
  if (state === c || state.startsWith(c.endsWith(sep) ? c : c + sep)) return `Refusing to run in ${c}: it contains the Sortha state folder (${state}). Start sortha in a project folder.`
  return null
}

async function main(argv: string[]): Promise<number> {
  const [cmd, arg] = argv
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(HELP); return 0 }
  if (cmd === '--version' || cmd === '-v') { console.log(version()); return 0 }
  const { apiUrl, stateDir } = config()
  const store = new Store(stateDir)
  // Inside `claude`'s permission server the agent passes the hash of its device token: a swapped device.json is not used.
  const expected = process.env.SORTHA_DEVICE_SHA256
  const guard = cmd === 'permission-server' && expected
    ? new DeviceGuard(() => store.loadDevice(), expected, () => { console.error('sortha: device.json changed; stopping'); process.exit(1) })
    : null
  const api = new Api(apiUrl, () => (guard ? guard.check() : store.loadDevice()?.token ?? null))

  switch (cmd) {
    case 'pair': {
      if (!arg) { console.error(USAGE); return 2 }
      try {
        const token = await api.pair(arg.trim(), hostname())
        store.saveDevice({ token, name: hostname() })
      } catch (err) {
        console.error(err instanceof InvalidCode ? 'Invalid or expired code. Send /claude to the bot for a new one.' : 'Could not reach Sortha. Try again.')
        return 1
      }
      console.log(`Paired as ${hostname()}. Run "npx sortha" in a project folder to start.`)
      return 0
    }
    case 'unpair': {
      try {
        await api.unpair()
      } catch (err) {
        if (!(err instanceof Unauthorized)) { console.error('Could not reach Sortha. Try again.'); return 1 }
      }
      store.clearDevice()
      console.log('Unpaired.')
      return 0
    }
    case 'permission-server': {
      await runPermissionServer(api, store, stateDir, {
        cwd: process.env.SORTHA_CWD || process.cwd(),
        sessionId: process.env.SORTHA_SESSION_ID || null,
        waitMs: process.env.SORTHA_ROUTE_WAIT_MS ? Number(process.env.SORTHA_ROUTE_WAIT_MS) : undefined,
        claudeHome: process.env.SORTHA_CLAUDE_HOME || undefined,
      }) // serves until claude closes stdin
      return 0
    }
    case undefined:
      return await serve(store, apiUrl, stateDir)
    default:
      console.error(USAGE)
      return 2
  }
}

async function serve(store: Store, apiUrl: string, stateDir: string): Promise<number> {
  const device = store.loadDevice()
  if (!device) {
    console.error('Not paired. Send /claude to the Sortha bot, then run: sortha pair <CODE>')
    return 1
  }
  const cwd = process.cwd()
  const refusal = cwdRefusal(cwd, homedir(), stateDir)
  if (refusal) {
    console.error(refusal)
    return 1
  }
  const lock = acquireLock(stateDir)
  if ('heldBy' in lock) {
    console.error(`Another sortha agent is already running (pid ${lock.heldBy}) with this state folder. Stop it first.`)
    return 1
  }
  try {
    return await run(device, store, apiUrl, stateDir, cwd)
  } finally {
    lock.release()
  }
}

async function run(device: { token: string; name: string }, store: Store, apiUrl: string, stateDir: string, cwd: string): Promise<number> {
  console.log(`Sortha agent: ${device.name} → ${apiUrl}, folder ${cwd}. Ctrl+C to stop.`)
  const ctl = new AbortController()
  let disconnected = false
  let tokenChanged = false
  const guard = DeviceGuard.fromCurrent(() => store.loadDevice(), () => {
    tokenChanged = true
    console.error('sortha: device.json changed while the agent was running (re-paired or edited). Stopping; start sortha again.')
    ctl.abort()
  })!
  const api = new Api(apiUrl, () => guard.check())
  const watch = setInterval(() => guard.check(), 1000)

  const runner = new Runner({
    api,
    queue: new PendingQueue(stateDir),
    sessions: new Sessions(stateDir),
    cwd,
    deviceName: device.name,
    apiUrl,
    stateDir,
    deviceHash: guard.hash,
    self: { command: process.execPath, args: [realpathSync(process.argv[1]!)] }, // `node <this script> permission-server`
  })
  process.on('SIGINT', () => ctl.abort())
  process.on('SIGTERM', () => ctl.abort())

  const bridge = new Bridge({
    api,
    store,
    hubUrl: `${apiUrl}/.well-known/mercure`,
    notify: async (content, meta) => {
      if (meta.thread === 'system') {
        disconnected = true
        console.error(DISCONNECTED_TEXT.replace('/sortha:pair <code>', 'sortha pair <CODE>'))
        return
      }
      const messageId = Number(meta.message_id)
      runner.submit({ id: itemId(meta.thread!, messageId), thread: meta.thread!, message_id: messageId, content, new_thread: meta.new_thread === 'true' })
    },
  })
  store.pruneOlderThan(30, new Date())
  runner.resumePending()
  await bridge.run(ctl.signal).catch(() => {})
  clearInterval(watch)
  // Unanswered messages stay in pending.jsonl and are re-run on the next start.
  await runner.stop()
  runner.dispose()
  return disconnected || tokenChanged ? 1 : 0
}

/** True when this file is the script being run (not imported by a test). Works under node and bun, also through the npm bin symlink. */
function isEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try { return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isEntry()) process.exit(await main(process.argv.slice(2)))
