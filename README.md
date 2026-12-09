# Sortha plugin for Claude Code

Answers your Sortha Telegram messages with your local Claude Code session. A channel MCP server long-polls the Sortha backend, pushes each Telegram message into the running session and lets Claude answer with the `reply` tool. Conversation history is kept only on this machine.

## Install

```
claude plugin marketplace add /path/to/claude-plugin
claude plugin install sortha@sortha
```

Requires [Bun](https://bun.sh) on `PATH`.

## Run

Channels are a research preview and third-party channel plugins need the development flag:

```
claude --dangerously-load-development-channels plugin:sortha@sortha
```

Then send `/claude` to the Sortha bot to get a one-time code and run `/sortha:pair <code>` in the session.

## Environment

Read from the environment of the `claude` process:

| Variable | Default | |
|---|---|---|
| `SORTHA_API_URL` | `https://api.sortha.com` | Backend base URL, no trailing slash |
| `SORTHA_STATE_DIR` | `~/.config/sortha` | Local state (dir `0700`, files `0600`): `device.json`, `seen.json`, `threads/<thread>.jsonl`. Thread history older than 30 days is deleted on start. |

## Local development

```
SORTHA_API_URL=http://localhost SORTHA_STATE_DIR=/tmp/sortha-dev \
  claude --dangerously-load-development-channels plugin:sortha@sortha
```

Tests and typecheck (from `plugins/sortha`): `bun test`, `bunx tsc --noEmit`.
