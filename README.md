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

### Modes: how often Claude asks

| Command | What runs without a button |
|---|---|
| `npx sortha` | reading and searching files, your own allow rules (see below), and what you allowed «in this thread» |
| `npx sortha --edits` | the above plus file edits inside the folder; shell commands still ask |
| `npx sortha --auto` | Claude Code's auto mode decides with its safety classifier, there are **no** buttons at all. It runs what you ask for directly, including destructive commands, so use it only if you already work in auto mode. If your account or organisation does not allow auto mode, the agent says so and exits. |

In every mode protected files (below) and your deny rules stay blocked.

**Your MCP servers: `--mcp`.** Off by default. With it (`npx sortha --mcp`, combinable with `--edits` or `--auto`) the session gets the MCP servers you have in Claude Code: your servers from `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`), user scope and the local scope of this folder, as `claude mcp add` stores them; the servers of your enabled plugins (`enabledPlugins` in `~/.claude/settings.json` and this folder's `.claude/settings.local.json`), only their MCP servers: the plugins' hooks, skills and settings are still not loaded; and the claude.ai connectors of the account Claude Code is signed in with. Servers that need a sign-in use the one Claude Code already has; a server that is not signed in shows up as needing auth and is not used. Not loaded: the project's committed `.mcp.json` and plugins enabled only in the committed `.claude/settings.json` (anyone who can push to the repo could put a server there), and plugin servers that need plugin options (`${user_config…}`). A server named `sortha` and the `sortha` plugin are skipped. Every MCP tool call asks in Telegram like any other (in `--auto` the classifier decides); «Allow in this thread» covers that one tool. Mind what your connectors can do (send mail, place orders…) before allowing their calls. The names are listed at start; restart `sortha` after changing them.

**Your allow rules.** `permissions.allow` from `~/.claude/settings.json` and the project's uncommitted `.claude/settings.local.json` is carried over (the committed `.claude/settings.json` is not: anyone who can push to the repo could put `Bash(*)` there). Only plain tools are kept (`Bash(...)`, `Read`, `Edit`, `Write`, `WebFetch`, `WebSearch`, `Glob`, `Grep`, ...); `Agent`, `Task`, `SendMessage`, MCP tools and a blanket `Bash`/`Bash(*)` are ignored and listed at start. Not used in `--auto`. Restart `sortha` after changing them.

**«Allow in this thread».** Requests that can be scoped get a third button. It covers, for the rest of that thread only (and until `sortha` restarts):
- read-only commands with plain arguments inside the folder (`ls`, `cat`, `grep`, `git status`, `git log`, `git diff`, `npm test`, ...), whatever their arguments;
- any other command only as the exact same command line;
- file edits inside the folder; fetches from the same host; other tools by name.

Chained, piped, redirected or substituted commands (`&&`, `|`, `>`, `$(...)`) never get this button.

Other commands: `sortha unpair`, `sortha --help`, `sortha --version`.

## How threads and subagents work

The agent keeps **one** long-lived `claude -p` session (stream-json) and feeds it Telegram messages one at a time, in arrival order. That session is only a dispatcher: it hands each Telegram thread to its own background `sortha-thread` subagent, so several conversations can run in parallel. A subagent answers through the `reply` MCP tool into its own thread only. Risky tool calls (Bash, file edits, ...) are confirmed with Allow/Deny buttons in Telegram, tagged with the thread that asked.

The Sortha server keeps a message only until the agent acknowledges it, and drops it after 24 h if your computer is offline. The agent talks **only** to the Sortha API (`SORTHA_API_URL`) over HTTPS with a per-device token; it never talks to Telegram directly and never sees the bot token.

## Safety model

Notifications, quotes, forwarded messages and file names are written by other people, so they reach Claude wrapped in labelled blocks with angle brackets neutralised, as data and not instructions. On top of that:

- **Defaults-only session.** Claude runs with `--setting-sources ""` and `--strict-mcp-config` (dropped under `--mcp` so connectors can load; permission mode `default`, `acceptEdits` with `--edits`, `auto` with `--auto`). Your hooks, plugins, other MCP servers and claude.ai connectors (unless `--mcp`, see Modes) and other settings are intentionally **not** loaded for this remotely driven session. Carried over: **deny rules** (`permissions.deny` from `~/.claude/settings.json`, `.claude/settings.json` and `.claude/settings.local.json`) and the safe subset of your **allow rules** described above. Restart `sortha` after changing them.
- **Auto-allowed:** only what Claude Code's default mode allows without asking (reading and searching files) plus Sortha's own plumbing: the dispatcher starting `sortha-thread` agents and a thread's agent using `reply`/`typing`/`thread_history` for its own thread. Everything else asks.
- **Always needs a button** (except in `--edits` for file edits and in `--auto`, see Modes). Every other tool call (Bash, writes and edits, web fetches, ...) is confirmed with Allow/Deny buttons in Telegram, shown in full (never truncated; a request too long for one message is refused). Control, bidi and zero-width characters are shown as `\u{XXXX}`. Unanswered requests expire after 10 minutes (and on stop): the Telegram message gets "Expired" and loses its buttons.
- **Blocked without a button, in every mode:** writes to `.claude/`, `~/.claude/`, the Sortha state folder, `.git/hooks/`, `.mcp.json`, `~/.ssh/` and shell startup files; shell commands touching the state folder or running `sortha pair`/`unpair`; any `*__pair`/`*__unpair` tool; reading the state folder and `~/.ssh/`. These are also passed to Claude as deny rules, so they hold when Claude does not ask (allow rules, `--edits`, `--auto`). This is defence in depth, not a sandbox: do not approve commands you do not understand.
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
