#!/usr/bin/env bun
import { realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { Api, InvalidCode, Unauthorized } from '../../plugins/sortha/server/api'
import { Bridge, DISCONNECTED_TEXT } from '../../plugins/sortha/server/bridge'
import { validateApiUrl } from '../../plugins/sortha/server/config'
import { Store } from '../../plugins/sortha/server/store'
import { runPermissionServer } from './permission-server'
import { PendingQueue, itemId } from './queue'
import { Runner } from './runner'
import { Sessions } from './sessions'

const USAGE = 'Usage: sortha pair <CODE> | sortha | sortha unpair'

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

async function main(argv: string[]): Promise<number> {
  const [cmd, arg] = argv
  const { apiUrl, stateDir } = config()
  const store = new Store(stateDir)
  const api = new Api(apiUrl, () => store.loadDevice()?.token ?? null)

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
      console.log(`Paired as ${hostname()}. Run "sortha" in a project folder to start.`)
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
      }) // serves until claude closes stdin
      return 0
    }
    case undefined:
      return await serve(api, store, apiUrl, stateDir)
    default:
      console.error(USAGE)
      return 2
  }
}

async function serve(api: Api, store: Store, apiUrl: string, stateDir: string): Promise<number> {
  const device = store.loadDevice()
  if (!device) {
    console.error('Not paired. Send /claude to the Sortha bot, then run: sortha pair <CODE>')
    return 1
  }
  const cwd = process.cwd()
  console.log(`Sortha agent: ${device.name} → ${apiUrl}, folder ${cwd}. Ctrl+C to stop.`)

  const runner = new Runner({
    api,
    queue: new PendingQueue(stateDir),
    sessions: new Sessions(stateDir),
    cwd,
    deviceName: device.name,
    apiUrl,
    stateDir,
    self: { command: process.execPath, args: [realpathSync(process.argv[1]!)] },
  })
  const ctl = new AbortController()
  let disconnected = false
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
  // Unanswered messages stay in pending.jsonl and are re-run on the next start.
  await runner.stop()
  runner.dispose()
  return disconnected ? 1 : 0
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
