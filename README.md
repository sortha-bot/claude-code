# sortha

Chat with Claude Code on your own computer from Telegram. Reply to a Sortha notification (or just write to the Sortha bot) and the message goes to Claude Code running in your project folder; Claude answers in the same Telegram thread.

`sortha` is a small open-source CLI, so you can check exactly what runs on your machine.

```
Telegram ──▶ Sortha bot ──▶ api.sortha.com ──(wake-up ping)──▶ sortha (your computer) ──▶ claude -p
                                  ▲                                    │
                                  └──────────────── reply ◀────────────┘
```

## Requirements

- Node.js 20 or newer
- [Claude Code](https://code.claude.com) installed (`claude` on `PATH`) and signed in
- A Sortha account with Telegram connected

## Usage

1. Send `/claude` to the Sortha bot in Telegram. It replies with a one-time code (valid for 10 minutes).
2. Pair this computer once:

   ```
   npx sortha pair <CODE>
   ```

3. In the project folder you want Claude to work in:

   ```
   npx sortha
   ```

Keep that terminal open: while it runs, your messages to the bot go to Claude Code. Ctrl+C stops it; messages not yet answered are kept and handled on the next start.

Other commands: `sortha unpair`, `sortha --help`, `sortha --version`.

## How threads and subagents work

The agent keeps **one** long-lived `claude -p` session (stream-json) and feeds it Telegram messages one at a time, in arrival order. That session is only a dispatcher: it hands each Telegram thread to its own background `sortha-thread` subagent, so several conversations can run in parallel. A subagent answers through the `reply` MCP tool into its own thread only. Risky tool calls (Bash, file edits, ...) are confirmed with Allow/Deny buttons in Telegram, tagged with the thread that asked.

The Sortha server keeps a message only until the agent acknowledges it, and drops it after 24 h if your computer is offline. The agent talks **only** to the Sortha API (`SORTHA_API_URL`) over HTTPS with a per-device token; it never talks to Telegram directly and never sees the bot token.

## Safety model

Notifications, quotes, forwarded messages and file names are written by other people, so they reach Claude wrapped in labelled blocks with angle brackets neutralised, as data and not instructions. On top of that:

- **Defaults-only session.** Claude runs with Claude Code's defaults only: `--setting-sources ""`, `--strict-mcp-config` and `--permission-mode default`. Your user/project settings, allow rules, hooks, plugins and other MCP servers are intentionally **not** loaded for this remotely driven session. The one exception is **deny rules**: `permissions.deny` from `~/.claude/settings.json`, `.claude/settings.json` and `.claude/settings.local.json` is carried over (and nothing else from those files), so rules like `Bash(rm:*)` keep blocking without asking. Restart `sortha` after changing them.
- **Auto-allowed:** only what Claude Code's default mode allows without asking (reading and searching files) plus Sortha's own plumbing: the dispatcher starting `sortha-thread` agents and a thread's agent using `reply`/`typing`/`thread_history` for its own thread. Everything else asks.
- **Always needs a button.** Every other tool call (Bash, writes and edits, web fetches, ...) is confirmed with Allow/Deny buttons in Telegram, shown in full (never truncated; a request too long for one message is refused). Control, bidi and zero-width characters are shown as `\u{XXXX}`. Unanswered requests expire after 10 minutes (and on stop): the Telegram message gets "Expired" and loses its buttons.
- **Blocked without a button:** writes to `.claude/`, `~/.claude/`, the Sortha state folder, `.git/hooks/`, `.mcp.json`, `~/.ssh/` and shell startup files; shell commands touching the state folder or running `sortha pair`/`unpair`; any `*__pair`/`*__unpair` tool. This is defence in depth, not a sandbox: do not approve commands you do not understand.
- **Thread isolation.** Only the dispatcher starts `sortha-thread` agents, and an agent can reply only in its own thread; a request that cannot be tied to a thread via the transcripts is denied.
- **Run only in trusted folders.** Claude gets write access to the folder, and anyone who can message your bot can drive it. The agent refuses to start in `/`, your home folder, or a folder containing its state folder. It holds `agent.lock` in the state folder (one agent per state folder) and stops if `device.json` changes while it runs.
- **Limits.** If Claude Code crashes 3 times in a row the session is replaced by a fresh one; at most 200 unanswered messages are kept (the oldest are dropped with a warning in the terminal). A turn running longer than 10 minutes is killed and retried once. Failures are reported to Telegram only generically; details go to the agent's terminal.

See also [SECURITY.md](SECURITY.md).

## Local data

Stored in `SORTHA_STATE_DIR` (`~/.config/sortha` by default; directory `0700`, files `0600`). Nothing is logged.

| File | Content |
|---|---|
| `device.json` | Device token and device name |
| `seen.json` | Ids of already processed events (deduplication) |
| `threads/<thread>.jsonl` | Message history per thread, in plain text. Deleted after 30 days |
| `pending.jsonl` | Messages received but not yet answered; removed once answered |
| `sessions.json` | Id of the Claude Code session, so it is resumed on the next start |
| `agents.json` | Subagent definitions passed to `claude` |
| `agent.lock`, `inflight.json` | Runtime markers (running agent, message being handled) |

The agent never deletes this directory on its own; remove it yourself if you want the history gone.

## Configuration

| Variable | Default | |
|---|---|---|
| `SORTHA_API_URL` | `https://api.sortha.com` | Backend base URL. Must be `https://` (plain `http://` is allowed only for `localhost`/`127.0.0.1`) |
| `SORTHA_STATE_DIR` | `~/.config/sortha` | Local state directory |

## Disconnect

- `npx sortha unpair` revokes this device on the server and deletes the local token.
- From Telegram: send `/claude` and press the revoke button for this device. A running agent then stops.

## Development

```
bun install
bun test
bunx tsc --noEmit
bun run build        # dist/sortha.js, a single bundled file for Node.js (not committed)
node dist/sortha.js --version
```

Run against a local backend:

```
SORTHA_API_URL=http://localhost SORTHA_STATE_DIR=/tmp/sortha-dev node dist/sortha.js
```

The runtime code uses only Node.js APIs; Bun is used for building and for the tests.

### Releasing

1. Bump `version` in `package.json`.
2. Commit, tag `vX.Y.Z` (it must equal the version) and push the tag.
3. The `release` workflow tests, builds and runs `npm publish --provenance --access public` using npm trusted publishing (no token secret).

The first publish is manual: the owner runs `npm publish --access public` once. Then, on npmjs.com, configure a Trusted Publisher for this repository and workflow `release.yml`.

## License

[MIT](LICENSE)
