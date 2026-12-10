# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue.

Include the affected version (`plugins/sortha/.claude-plugin/plugin.json`), steps to reproduce and the impact you see. We aim to acknowledge reports within 5 working days.

## Scope

- This plugin (the MCP channel server under `plugins/sortha`).
- How it handles the device token, local state and content received from the Sortha API, including prompt-injection paths into the Claude Code session.

Issues in Claude Code itself should go to Anthropic; issues in the Sortha service (api.sortha.com, the Telegram bot) can be reported the same way as above.

## Supported versions

Only the latest released version receives fixes.
