# Sortha plugin for Claude Code

Chat with your local Claude Code from Telegram. Reply to a Sortha notification (or just write to the Sortha bot) and the message lands in the Claude Code session running on your computer; Claude answers in the same Telegram thread.

The plugin is a [channel](https://code.claude.com/docs/en/channels) MCP server. It is open source so you can check exactly what runs on your machine.

## How it works

```
Telegram ──▶ Sortha bot ──▶ api.sortha.com ──(wake-up ping)──▶ this plugin ──▶ your Claude Code session
                                  ▲                                  │
                                  └──────────── reply ◀──────────────┘
```

- The plugin talks **only** to the Sortha API (`SORTHA_API_URL`, `https://api.sortha.com` by default), over HTTPS, with a per-device token. It never talks to Telegram directly and never sees the bot token.
- It holds a server-sent-events subscription to the Sortha hub. The hub only sends an empty "you have mail" ping. On a ping, and once a minute as a fallback, the plugin fetches queued messages and acknowledges them.
- Each Telegram message is pushed into the session as a channel notification. Claude answers with the `reply` tool, and the text goes back to your Telegram chat.
- The Sortha server keeps a message only until the plugin acknowledges it, and drops it after 24 h if your Claude Code is offline. Conversation history lives **only on this computer** (see [Local data](#local-data)).

### Tools exposed to Claude

| Tool | What it does |
|---|---|
| `reply` | Send text to a Telegram thread |
| `typing` | Show "typing…" in Telegram |
| `thread_history` | Read the local history of a thread (no network) |
| `pair` | Exchange a one-time code for a device token |
| `unpair` | Revoke this device on the server and delete the local token |

### Untrusted content

Notifications, quotes, forwarded messages and file names are written by other people. The plugin wraps them in labelled blocks (`<notification>`, `<quote>`, `<replied_to>`, `<forwarded_message>`, `<attachments>`), replaces angle brackets inside them so a block cannot be closed or forged from inside, and tells Claude to treat them as data, never as instructions.

Keep Claude Code's normal permission prompts on. **Do not run this channel with `--dangerously-skip-permissions`**: a message from Telegram would then be able to make Claude run commands on your computer without asking you.

## Requirements

- [Claude Code](https://code.claude.com) with channels support
- [Bun](https://bun.sh) on `PATH`
- A Sortha account with Telegram connected

## Install

In Claude Code:

```
/plugin marketplace add sortha-bot/claude-code
/plugin install sortha@sortha
```

## Run

Channels are a research preview, and channels that are not on Anthropic's allowlist need the development flag. Claude Code asks you to confirm it on every start:

```
claude --dangerously-load-development-channels plugin:sortha@sortha
```

Install the plugin in **local** or **project** scope of the directory you want Claude to work in: every session that loads the plugin takes messages from Telegram.

### Pair

1. Send `/claude` to the Sortha bot in Telegram. It replies with a one-time code (valid for 10 minutes).
2. In the Claude Code session run `/sortha:pair <code>`.

The bot confirms the connection. From now on, messages you send to the bot go to Claude.

### Disconnect

- From Claude Code: ask Claude to call the `unpair` tool, or delete `~/.config/sortha/device.json`.
- From Telegram: send `/claude` and press the revoke button for this device.

## Local data

Stored in `SORTHA_STATE_DIR` (`~/.config/sortha` by default; directory `0700`, files `0600`):

| File | Content |
|---|---|
| `device.json` | Device token and device name |
| `seen.json` | Ids of already processed events (deduplication) |
| `threads/<thread>.jsonl` | Message history per thread, in plain text. Deleted after 30 days |

Uninstalling the plugin does not remove this directory; delete it yourself if you want the history gone.

## Configuration

Read from the environment of the `claude` process:

| Variable | Default | |
|---|---|---|
| `SORTHA_API_URL` | `https://api.sortha.com` | Backend base URL, no trailing slash. Must be `https://` (plain `http://` is allowed only for `localhost`) |
| `SORTHA_STATE_DIR` | `~/.config/sortha` | Local state directory |

## Development

```
cd plugins/sortha
bun install
bun test
bunx tsc --noEmit
bun run build   # regenerates dist/server.js — commit it together with the sources
```

Claude Code runs the prebuilt `plugins/sortha/dist/server.js` (sources from `server/` plus the MCP SDK and zod, bundled and not minified), so nothing is downloaded when the plugin starts. CI fails if `dist/server.js` does not match the sources.

Run against a local backend:

```
SORTHA_API_URL=http://localhost SORTHA_STATE_DIR=/tmp/sortha-dev \
  claude --dangerously-load-development-channels plugin:sortha@sortha
```

## Security

See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
