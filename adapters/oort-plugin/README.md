# oort Coding-Tool Plugin Bundle (v1)

`adapters/oort-plugin` packages the **human MCP connection (`/v1/mcp/me`)** and the **oort usage skill** for coding tools in one repository-local bundle (ADR-0216 D10 · D11, amendment D30).

> **Important boundary:** **스킬의 글은 안내이지 막는 장치가 아니다 — 막는 것은 서버의 범위와 예산.** (Skill text is guidance, not an enforcement boundary — server-side token scopes, channel restrictions, role policy, and rate-limit budgets are what actually enforce access.)

This v1 bundle is kept inside the repository only (not published to any public marketplace or distributed to teammates yet). It covers the **twenty currently open human MCP tools** (`oort_me_whoami`, `oort_me_channels`, `oort_me_read`, `oort_me_post`, `oort_me_inbox`, `oort_me_search`, `oort_me_dm_open`, `oort_me_members`, `oort_me_react`, `oort_me_mark_read`, `oort_me_inbox_mark_read`, `oort_me_work_list`, `oort_me_work_get`, `oort_me_work_create`, `oort_me_work_close`, `oort_me_work_start`, `oort_me_work_report`, `oort_me_work_link`, `oort_me_work_take`, `oort_me_work_hand_off`) and uses the same environment-variable connection pattern shown in the oort settings card.

No connection lists all twenty: one limited to a project works by taking and handing on, and does not list `oort_me_work_start`; every other one starts work with that, and does not list `oort_me_work_take` or `oort_me_work_hand_off`.

## What is in this bundle

| Path | Role |
|---|---|
| `.claude-plugin/plugin.json` | Plugin manifest (Claude Code format, Apache-2.0) |
| `.mcp.json` | Human MCP HTTP endpoint definition (`${OORT_SERVER_URL}/v1/mcp/me`, `Authorization: Bearer ${OORT_TOKEN}`) — no secrets and no hardcoded server host |
| `skills/oort/SKILL.md` | Usage and safety skill for the twenty tools |
| `work-guide.md` | The short text a repository's own `AGENTS.md` / `CLAUDE.md` carries so its sessions leave progress on work items |
| `README.md` | Install, scope selection, disconnect, and boundary guide |
| `LICENSE` | Apache License 2.0 |

## Scope selection (범위 고르기)

Before connecting, create a personal developer token in oort under **Settings › Apps & Connections › CLI & AI Tools (설정 › 앱 · 연결 › 명령줄 · AI 도구)**:

- **Read-only (`읽기만`, default — recommended):** grants `dev:identity`, `dev:channels:read`, `dev:messages:read`, and `dev:inbox:read`. The coding tool can inspect your identity, channels, messages, threads, and inbox, and cannot send messages.
- **Read + Send (`읽기 + 보내기`):** adds `dev:messages:write` (`oort_me_post`). Only select this when you intentionally want the tool to send messages as you. Sent messages are delivered immediately with the 「명령줄에서」 (`sent_via = 'dev'`) marker and cannot be edited or deleted through MCP.
- **Work (optional)** — `dev:work:read` lists open work and reads individual items in visible home channels. Adding `dev:work:write` lets you create work assigned to yourself and close items you currently own. Neither action counts as human approval.
- **Report progress and hand on work (optional)** — `dev:work:report` (needs `dev:work:read`), only on open work assigned to you. It cannot create, close or reassign work.
  - **A channel's work:** move it between planned and in progress, leave one line, and attach a pull request. Creating a missing work item also needs `dev:work:write`.
  - **A project's work**, on a connection limited to **that one project**: take the current stage and end it with a hand-over note, leave one line, and attach a pull request. It cannot confirm a stage a person confirms, skip one or go on in a paused project. On any other connection a project's work is not there.
  - Connections you already have do not gain this; make a new one.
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

### With the `oort` command (`oort` 명령이 있으면)

`oort mcp` opens only the connection of the folder it was started in. Name the tool each entry belongs to, and choose how wide it may reach:

- **One repository, one project** (attached with `oort login --here`, or from the macOS app under Work › project › People and agents):
  ```bash
  claude mcp add --scope user oort -- oort mcp --tool claude_code
  codex mcp add oort -- oort mcp --tool codex
  ```
  In a folder that is not attached this entry lists no tools and sends nothing.
- **Your one login from any folder** (`oort login`): add `--anywhere` yourself.
  ```bash
  claude mcp add --scope user oort -- oort mcp --tool claude_code --anywhere
  codex mcp add oort -- oort mcp --tool codex --anywhere
  ```

A repository's own `.mcp.json` entry named `oort` is used before the user-wide one in Claude Code. Check with `claude mcp list` in that repository and remove the one you do not want. An `oort` built before folders could be attached always uses the one login: rebuild or remove it.

## Leave progress on work items (업무에 진행 남기기)

Once per repository. Sessions there then report by themselves: on a project's work item they take it, attach the pull request and hand it on; on a channel's they leave a start, a finished step, a pull request and the end. Before a session stops to wait for your answer, it leaves one line saying what it is waiting for.

1. Connect as above with a token that has `dev:work:read` and `dev:work:report` (add `dev:work:write` if the session may create a missing work item).
2. From the repository root, append [`work-guide.md`](./work-guide.md) to the file your tool reads (`AGENTS.md` for Codex, `CLAUDE.md` for Claude Code; if `CLAUDE.md` imports `@AGENTS.md`, only `AGENTS.md`):
   ```bash
   cat <path-to-this-bundle>/work-guide.md >> AGENTS.md
   ```
   With the `oort` command, the same text with the channel for new work filled in:
   ```bash
   oort work guide --channel '#my-channel' >> AGENTS.md
   ```
3. Remove it by deleting the lines between `<!-- oort-work:start -->` and `<!-- oort-work:end -->`.

What leaves your machine is only the arguments of these tools: a work item number, one line of at most 200 characters or a hand-over note, a pull request address, the name you give the session, and a retry key. There is no hook in this bundle, and none is needed. If you add a session-start hook of your own, let it print this text and nothing else — never pass a hook's input (prompts, tool arguments, file contents) to `oort`.

Everyone who can see the work item can read the latest line and the hand-over notes; only you can see when and how often your tool reported.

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

