import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Req = { method: string; path: string; token: string | null; body: any }

/**
 * A fake `claude` in stream-json mode: logs its spawn to $FAKE_LOG, then reads one user JSON line per turn from stdin and
 * prints a system event plus one result per line. Behaviour comes from the message text:
 * SLOW (300 ms), HANGONCE (never answers the first delivery), HANG (never answers), WAKEUP (an extra unsolicited result 150 ms after the turn's own), CRASH (stderr + exit 1, always), CRASHONCE (exit 1 on the first delivery only), ERRORRESULT (is_error result), AUTOREFUSED (stderr about the auto permission mode + exit 1).
 */
export function writeFakeClaude(dir: string): string {
  const file = join(dir, 'claude')
  writeFileSync(file, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const argv = process.argv.slice(2)
const log = o => appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\\n')
const cfg = argv.indexOf('--mcp-config')
const mcp = cfg >= 0 ? JSON.parse(readFileSync(argv[cfg + 1], 'utf8')) : null
const stateDir = mcp?.mcpServers?.sortha?.env?.SORTHA_STATE_DIR
log({ kind: 'spawn', pid: process.pid, argv, cwd: process.cwd(), mcp })
const sessionId = argv[argv.indexOf('--session-id') + 1] ?? argv[argv.indexOf('--resume') + 1]
let buf = ''
let chain = Promise.resolve()
const handle = async line => {
  const ev = JSON.parse(line)
  const text = ev.message.content
  const start = Date.now()
  let inflight = null
  try { inflight = JSON.parse(readFileSync(join(stateDir, 'inflight.json'), 'utf8')) } catch {}
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }))
  if (text.includes('SLOW')) await Bun.sleep(300)
  log({ kind: 'msg', pid: process.pid, text, start, end: Date.now(), inflight })
  if (text.includes('HANGONCE')) {
    const marker = join(dirname(process.env.FAKE_LOG), 'hung-once')
    if (!existsSync(marker)) { writeFileSync(marker, '1'); await new Promise(() => {}) }
  } else if (text.includes('HANG')) await new Promise(() => {})
  if (text.includes('AUTOREFUSED')) { console.error('Error: permission mode auto is not available'); process.exit(1) }
  if (text.includes('CRASHONCE')) {
    const marker = join(dirname(process.env.FAKE_LOG), 'crashed-once')
    if (!existsSync(marker)) { writeFileSync(marker, '1'); process.exit(1) }
  } else if (text.includes('CRASH')) { console.error('boom happened\\nsecond line'); process.exit(1) }
  if (text.includes('ERRORRESULT')) { console.log(JSON.stringify({ type: 'result', result: 'Invalid API key\\nmore', is_error: true })); return }
  console.log(JSON.stringify({ type: 'assistant', message: { content: [] } }))
  console.log(JSON.stringify({ type: 'result', result: 'answer: ' + (text.match(/<user_message>\\n([^\\n]*)/)?.[1] ?? ''), is_error: false, session_id: sessionId }))
  if (text.includes('WAKEUP')) setTimeout(() => console.log(JSON.stringify({ type: 'result', result: 'wake-up text', is_error: false })), 150)
}
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk)
  let nl
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl)
    buf = buf.slice(nl + 1)
    if (line.trim()) chain = chain.then(() => handle(line))
  }
}
await chain
log({ kind: 'stdin-closed', pid: process.pid })
process.exit(0)
`)
  chmodSync(file, 0o755)
  return file
}

export const msg = (thread: string, id: number, text: string) => ({
  id: `${thread}:${id}`,
  thread,
  message_id: id,
  content: `<user_message>\n${text}\n</user_message>`,
})
