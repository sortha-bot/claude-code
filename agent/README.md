# sortha agent

Runs Claude Code from Telegram without channels: a small CLI that takes your messages from the Sortha bot and feeds them to one long-lived `claude -p` session (stream-json), one message at a time in arrival order. All Telegram threads share that session; each answer goes back to the thread of its message. Risky tool calls (Bash, file edits…) are confirmed with Allow/Deny buttons in Telegram.

```
sortha pair <CODE>   # code from /claude in the bot (stores a device token in ~/.config/sortha)
sortha               # run in a project folder; Ctrl+C to stop
sortha unpair
```

Env: `SORTHA_API_URL` (default `https://api.sortha.com`; http only for localhost), `SORTHA_STATE_DIR` (default `~/.config/sortha`, shared with the plugin).

Requires Bun and the `claude` CLI on PATH. Build: `bun run build` (outputs `dist/sortha.js`). From source: `bun src/cli.ts`.

Messages are kept locally only until answered (`pending.jsonl`); nothing is logged.
