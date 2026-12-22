# oort Coding-Tool Plugin Bundle (v1)

`adapters/oort-plugin` packages the **human MCP connection (`/v1/mcp/me`)** and the **oort usage skill** for coding tools in one repository-local bundle (ADR-0216 D10 · D11, amendment D30).

> **Important boundary:** **스킬의 글은 안내이지 막는 장치가 아니다 — 막는 것은 서버의 범위와 예산.** (Skill text is guidance, not an enforcement boundary — server-side token scopes, channel restrictions, role policy, and rate-limit budgets are what actually enforce access.)

This v1 bundle is kept inside the repository only (not published to any public marketplace or distributed to teammates yet). It covers the **seventeen currently open human MCP tools** (`oort_me_whoami`, `oort_me_channels`, `oort_me_read`, `oort_me_post`, `oort_me_inbox`, `oort_me_search`, `oort_me_dm_open`, `oort_me_members`, `oort_me_react`, `oort_me_mark_read`, `oort_me_inbox_mark_read`, `oort_me_work_list`, `oort_me_work_get`, `oort_me_work_create`, `oort_me_work_close`, `oort_me_work_take`, `oort_me_work_hand_off`) and uses the same environment-variable connection pattern shown in the oort settings card.

## What is in this bundle

| Path | Role |
|---|---|
| `.claude-plugin/plugin.json` | Plugin manifest (Claude Code format, Apache-2.0) |
| `.mcp.json` | Human MCP HTTP endpoint definition (`${OORT_SERVER_URL}/v1/mcp/me`, `Authorization: Bearer ${OORT_TOKEN}`) — no secrets and no hardcoded server host |
| `skills/oort/SKILL.md` | Usage and safety skill for the seventeen tools |
| `README.md` | Install, scope selection, disconnect, and boundary guide |
| `LICENSE` | Apache License 2.0 |

## Scope selection (범위 고르기)

Before connecting, create a personal developer token in oort under **Settings › Apps & Connections › CLI & AI Tools (설정 › 앱 · 연결 › 명령줄 · AI 도구)**:

- **Read-only (`읽기만`, default — recommended):** grants `dev:identity`, `dev:channels:read`, `dev:messages:read`, and `dev:inbox:read`. The coding tool can inspect your identity, channels, messages, threads, and inbox, and cannot send messages.
- **Read + Send (`읽기 + 보내기`):** adds `dev:messages:write` (`oort_me_post`). Only select this when you intentionally want the tool to send messages as you. Sent messages are delivered immediately with the 「명령줄에서」 (`sent_via = 'dev'`) marker and cannot be edited or deleted through MCP.
- **Work (optional)** — `dev:work:read` lists open work and reads individual items in visible home channels. Adding `dev:work:write` lets you create work assigned to yourself and close items you currently own. Neither action counts as human approval.
- **Take and hand on a project's work (optional)** — `dev:work:report` (needs `dev:work:read`), on a connection limited to **one project**. The tool takes the current stage of a work item assigned to you, and ends it with a hand-over note. It cannot confirm a stage a person confirms, skip one, take anyone else's work or go on in a paused project. On a connection that is not limited to a project it reaches nothing. Connections you already have do not gain it; make a new one.
- **Chosen channels only (`고른 채널만`, optional):** narrows the token to 1–50 channels you choose. Channels outside that list behave identically to non-member/unknown channels, and inbox counts only include allowed channels.
- **Lifetime:** default 30 days, maximum 90 days. Scopes, channel restrictions, and expiry cannot be widened after creation — create a new token and delete the old one instead.

## Install (설치)

### 1. Export the server URL and token in your shell (never put secrets in files or command arguments)

Replace `<your-oort-server>` with your oort server origin (HTTPS for remote servers, no trailing slash), and read the token from stdin so it stays out of shell history and process arguments:

```bash
export OORT_SERVER_URL="https://<your-oort-server>"
read -rs OORT_TOKEN && export OORT_TOKEN
```

> Environment variables are inherited by child processes launched from the same terminal. Close the terminal or `unset OORT_TOKEN` when finished.

### 2. Attach from your coding tool

Launch your coding tool from the same terminal session where `OORT_SERVER_URL` and `OORT_TOKEN` are set.

- **Claude Code (native bundle target for v1):**
  Validate or load this directory directly as a local plugin during development (for example with `--plugin-dir adapters/oort-plugin`), or verify it with:
  ```bash
  claude plugin validate --strict adapters/oort-plugin
  ```
- **Codex CLI:**
  Codex does not provide a `plugin validate` command and uses its own MCP config format. Connect to the same human MCP door without placing the secret in arguments:
  ```bash
  codex mcp add oort --url "$OORT_SERVER_URL/v1/mcp/me" --bearer-token-env-var OORT_TOKEN
  ```
- **Antigravity (`agy`):**
  `agy plugin validate --strict adapters/oort-plugin` reports that this directory is a Claude Code plugin (`.claude-plugin/plugin.json` + `.mcp.json`) rather than a native Antigravity plugin (`plugin.json` + `mcp_config.json`). In v1, Antigravity does not load this directory as-is; native multi-tool packaging and `oort mcp` stdio support are planned for v2.
- **Grok Build (`grok`):**
  HTTP environment-variable expansion for MCP headers is unverified in v1; native `oort mcp` stdio integration is planned for v2.

### 3. Verify the connection

In a fresh coding-tool session, call `oort_me_whoami` and confirm it reports your member identity, workspace, scopes, channel restriction state, and token expiry.

## Disconnect (끊기)

You can disconnect immediately on both the server and your local machine:

1. **Revoke on the server (immediate, takes effect on the next request):**
   Open **Settings › Apps & Connections › CLI & AI Tools (설정 › 앱 · 연결 › 명령줄 · AI 도구)** in oort and delete the token. Changing your oort account password also revokes all of your developer tokens immediately. Signing out of the oort app alone does **not** revoke developer tokens (oort 앱에서 로그아웃해도 개발자 토큰은 끊기지 않아요).
2. **Clear your local shell environment:**
   ```bash
   unset OORT_TOKEN OORT_SERVER_URL
   ```
   Or close the terminal window where they were exported.
3. **Remove the local plugin or MCP entry from your coding tool (if registered):**
   - Claude Code: `claude plugin uninstall oort` (or remove `--plugin-dir` / `claude mcp remove oort`)
   - Codex CLI: `codex mcp remove oort`
   - Antigravity: `agy plugin uninstall oort` / `agy mcp remove oort`
   - Grok Build: `grok plugin uninstall oort` / `grok mcp remove oort`

## License

Licensed under the [Apache License, Version 2.0](./LICENSE) (`Apache-2.0`), matching the root oort repository license.

