# sortha agent

Runs Claude Code from Telegram without channels: a small CLI that takes your messages from the Sortha bot and feeds them to one long-lived `claude -p` session (stream-json), one message at a time in arrival order. That session is only a dispatcher: it hands each Telegram thread to its own background `sortha-thread` subagent, which answers through the `reply` MCP tool. Risky tool calls (Bash, file edits…) are confirmed with Allow/Deny buttons in Telegram, tagged with the agent that asked.

```
sortha pair <CODE>   # code from /claude in the bot (stores a device token in ~/.config/sortha)
sortha               # run in a project folder; Ctrl+C to stop
sortha unpair
```

Env: `SORTHA_API_URL` (default `https://api.sortha.com`; http only for localhost), `SORTHA_STATE_DIR` (default `~/.config/sortha`, shared with the plugin).

Requires Bun and the `claude` CLI on PATH. Build: `bun run build` (outputs `dist/sortha.js`). From source: `bun src/cli.ts`.

Messages are kept locally only until answered (`pending.jsonl`); nothing is logged.

## Safety model

- Claude runs with Claude Code's defaults only: `--setting-sources ""`, `--strict-mcp-config` and `--permission-mode default`. Your user/project settings, allow rules, hooks, plugins and other MCP servers are intentionally **not** loaded for this remotely driven session.
- Every tool call is confirmed with Allow/Deny buttons in Telegram, shown in full (never truncated; a request too long for one message is refused). Control, bidi and zero-width characters are shown as `\u{XXXX}`.
- Refused without a button: writes to `.claude/`, `~/.claude/`, the Sortha state folder, `.git/hooks/`, `.mcp.json`, `~/.ssh/` and shell startup files; shell commands touching the state folder or running `sortha pair`/`unpair`; any `*__pair`/`*__unpair` tool. This is defence in depth, not a sandbox: do not approve commands you do not understand.
- Only the dispatcher starts `sortha-thread` agents, and an agent can reply only in its own thread; a request that cannot be tied to a thread via the transcripts is denied.
- The agent refuses to start in `/`, your home folder, or a folder containing its state folder. It holds `agent.lock` in the state folder (one agent per state folder) and stops if `device.json` changes while it runs.
- Unanswered permission requests expire after 10 minutes (and on stop): the Telegram message gets "Expired" and loses its buttons.
- Do not run the old `sortha` channel plugin at the same time as the agent.
- If Claude Code crashes 3 times in a row the session is replaced by a fresh one; at most 200 unanswered messages are kept (the oldest are dropped with a warning in the terminal). A turn running longer than 10 minutes is killed and retried once. Failures are reported to Telegram only generically; details go to the agent's terminal.
