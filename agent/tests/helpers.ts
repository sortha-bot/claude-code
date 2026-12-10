import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Req = { method: string; path: string; token: string | null; body: any }

/** A fake `claude`: logs its call to $FAKE_LOG and prints a JSON result. Behaviour comes from the prompt text. */
export function writeFakeClaude(dir: string): string {
  const file = join(dir, 'claude')
  writeFileSync(file, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const prompt = argv[argv.indexOf('-p') + 1] ?? ''
const start = Date.now()
const cfg = argv.indexOf('--mcp-config')
const mcp = cfg >= 0 ? JSON.parse(readFileSync(argv[cfg + 1], 'utf8')) : null
if (prompt.includes('SLOW')) await Bun.sleep(300)
const end = Date.now()
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, cwd: process.cwd(), start, end, mcp }) + '\\n')
if (prompt.includes('CRASH')) { console.error('boom happened\\nsecond line'); process.exit(1) }
if (prompt.includes('ERRORRESULT')) { console.log(JSON.stringify({ result: 'Invalid API key\\nmore', is_error: true })); process.exit(1) }
console.log(JSON.stringify({ type: 'result', result: 'answer: ' + (prompt.match(/<user_message>\\n([^\\n]*)/)?.[1] ?? ''), is_error: false, session_id: argv[argv.indexOf('--session-id') + 1] ?? argv[argv.indexOf('--resume') + 1] }))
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
