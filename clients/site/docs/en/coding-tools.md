---
title: Using oort in coding tools
description: How to connect coding tools like Claude Code and Codex to oort as yourself, paste-in prompts, how to disconnect and what to watch out for.
status: partial
checked: 2026-12-27
sources:
- docs/adr/0216-oort-cli-terminal-access.md
- docs/adr/0190-local-terminal-lane.md
- server-rust/crates/momo-auth/src/dev_token.rs
- server-rust/crates/momo-mcp/src/human.rs
- server-rust/bins/momo-server/src/routes/human_mcp.rs
- server-rust/bins/oort-cli/src/cli.rs
- packages/momo-core/src/features/auth/devAccessModel.ts
- packages/momo-core/src/i18n/catalogs/ko-KR/auth.json
- packages/momo-core/src/i18n/catalogs/en-US/auth.json
- clients/web/src/features/settings/settingsNav.ts
- clients/web/src/features/settings/DevAccessSection.tsx
- clients/web/src/features/settings/DevAccessCreateForm.tsx
- clients/web/src/features/settings/DevAccessList.tsx
---

Connecting a coding tool such as Claude Code or Codex to oort's human MCP endpoint (`/v1/mcp/me`) lets you read and reply to channels from your terminal or editor. Unlike [Connecting agents](/docs/en/agents/), this does not create an agent member: it hands your own tool a narrowed slice of your own account's permissions.

Why it is Partial: today we only guide the environment-variable path for Claude Code and Codex. The `oort` CLI is not distributed yet, Grok Build and Antigravity have no confirmed secret-free HTTP path yet, and isolated CLI measurements and an end-to-end test-server run of the prompts are still pending.

## What you can do {partial}

The human MCP endpoint (`/v1/mcp/me`) exposes five tools today. Only tools covered by the connection's scopes appear in the tool list and can be called.

| Tool | What it does |
|---|---|
| `oort_me_whoami` | Shows who you are connected as, with which scopes and channel limits |
| `oort_me_channels` | Lists channels and DMs this connection can reach |
| `oort_me_read` | Reads channel messages and thread replies |
| `oort_me_inbox` | Reads your inbox items without marking anything read |
| `oort_me_post` | Sends a message right away (requires "Read and send") |

- Closed to developer connections: workspace structure changes (creating channels, inviting, changing roles), deciding approval cards, starting or approving runs, editing or deleting messages, uploading files, marking inbox items read, and creating or revoking other connections.
- Search (`dev:search`) is reserved as a name only and is not enabled yet. Any additional tools beyond the five above are not in this build and will be documented here only after they ship.

## Creating a connection and scopes {done}

Create connections in the web or desktop app under Settings › 앱·연결 › 명령줄·AI 도구 (Command-line and AI tools). The phone app lets you view the list and remove connections.

1. Open Settings › 앱·연결 › 명령줄·AI 도구 and go to the new connection card (새 연결 만들기).
2. Enter a recognizable name and choose a tool label (Claude Code, Codex or Direct command). The tool is whatever you picked, not a verified fact.
3. Choose a scope preset. "Read only" (읽기만) is selected by default.
4. Optionally turn on "Only chosen channels" (고른 채널만 쓰기) and pick up to 50 channels you are currently in.
5. Pick an expiry period (default 30 days, from 1 up to 90 days).
6. Enter your current password and create the connection.
7. Copy the one-time connection value somewhere safe and press "I've saved it" (저장했어요). Once closed, the value cannot be viewed again.

| Scope in Settings | What it allows |
|---|---|
| Read only | Check my profile, read channel list, read messages, read inbox. Cannot send anything |
| Read and send | Everything in Read only plus send messages in your name right away, with no approval card |
| Only chosen channels | Layered onto either preset. Messages outside those channels cannot be read or sent |

- Once created, the scope, channels and expiry cannot be changed. To change them, create a new connection and remove the old one.
- Each person can hold up to 20 live card tokens.
- Effective access is checked on every request. Leaving a channel or losing a role takes effect on the very next call.

## One-line setup by tool {partial}

No command or prompt on this page contains a secret value. Never pass a token directly via `-H` or `--header` arguments, because arguments leak into shell history and process lists. The value is always entered by you directly through standard input or browser approval.

| Tool | Today (env var) | After `oort` CLI release |
|---|---|---|
| Claude Code | `add-json` or `.mcp.json` | `oort mcp` (`--help` checked) |
| Codex CLI | `--bearer-token-env-var` or `config.toml` | `oort mcp` (`--help` checked) |
| Grok Build | Not guided yet | Not guided yet |
| Antigravity | Not guided yet | `oort mcp` (`--help` checked) |

### Connecting without the CLI {partial}

This path works today with a card token. First, read your copied value into the `OORT_TOKEN` environment variable from standard input so it stays out of shell history (bash and zsh).

```sh
read -rs OORT_TOKEN && export OORT_TOKEN
```

Paste the token and press Enter, then start your coding tool from that same terminal. Environment variables are inherited by other programs launched from that terminal, so close the terminal when you finish.

For Claude Code, first check `claude mcp list` to make sure the name `oort` is not already taken, then register an environment-variable reference in the project's `.mcp.json`. Keep the single quotes so `${OORT_TOKEN}` is stored literally rather than expanded by your shell.

```sh
claude mcp add-json --scope project oort '{"type":"http","url":"<server-url>/v1/mcp/me","headers":{"Authorization":"Bearer ${OORT_TOKEN}"}}'
```

This writes the same `.mcp.json` reference shape shown in Settings. The file holds no token value, but it does contain your server address, so do not commit it to a repository.

For Codex CLI, check `codex mcp list` first, then pass the environment variable name (never the value).

```sh
codex mcp add oort --url <server-url>/v1/mcp/me --bearer-token-env-var OORT_TOKEN
```

Note: prior testing observed `codex mcp add` and `codex mcp remove` rewriting `~/.codex/config.toml` and dropping unrelated lines. Until re-measured, back up `~/.codex/config.toml` first or add the three lines below manually as shown in Settings.

```toml
[mcp_servers.oort]
url = "<server-url>/v1/mcp/me"
bearer_token_env_var = "OORT_TOKEN"
```

Grok Build and Antigravity are not guided yet for HTTP setup without the CLI. Antigravity's `agy mcp add --help` only documents `--header` (a command-line argument) with no confirmed secret-free environment-variable reference for HTTP servers, and Grok Build's `--help` and secret-free HTTP path have not been verified in this environment.

### Connecting with the oort CLI {planned}

The `oort` CLI (`oort-cli`) lives in the repository source, but is not yet distributed in the Mac app bundle or as a download. Once distributed, there are two ways to use it.

| What you want | Sign in | Command for the tool |
|---|---|---|
| Read and send as yourself from any folder | `oort login --server <server-url>` | `oort mcp --tool <tool> --anywhere` |
| Attach one repository to a project | `oort login --here --server <server-url>` in that folder | `oort mcp --tool <tool>` |

`oort mcp` on its own works only in an attached folder. In any other folder it lists no tools and sends nothing to the server, so attaching one repository never opens your account in the others. To use it from any folder, add `--anywhere` yourself. An attached folder keeps using its own connection even then.

The three lines below are for any folder. They are `--help`-verified command shapes; a live round trip to a real server has not been completed yet. Run each tool's `mcp list` command first to make sure `oort` is not already taken.

```sh
claude mcp add --scope user oort -- oort mcp --tool claude_code --anywhere
```

```sh
codex mcp add oort -- oort mcp --tool codex --anywhere
```

```sh
agy mcp add oort oort mcp --tool antigravity --anywhere
```

- Antigravity (`agy`) requires flags before `<name>` and its help states that `add` updates an existing server with the same name. Check `agy mcp list` first so nothing is overwritten.
- Grok Build is not guided yet because its CLI help and isolated behavior have not been verified.
- Install commands for the oort skills plugin bundle are not guided yet and will be added once the bundle is finalized in the repository.
- If you built `oort` yourself before, remove it or build it again. An older `oort` does not know about attached folders and always uses the one login. `which -a oort` shows how many you have.

### Attaching a repository to a project {planned}

Attach one repository folder to one project. Only tools opened in that folder, or in its linked worktrees, see that project's work and hand it on. They cannot write messages. Open several repositories at once and each one sees only its own project.

In the Mac app: go to Work › the project › People and agents, and press "Attach a repository" under "This computer". Choose the folder and the tool, enter your password, and the app does the rest. For Codex, put the three lines the app shows you into `~/.codex/config.toml` once.

In a terminal: create a connection narrowed to that project in Settings, then attach it from the repository's top folder. The value is read from standard input only.

```sh
pbpaste | oort login --here --server <server-url> --with-token
```

Add it to each tool once per computer.

```sh
claude mcp add --scope user oort -- oort mcp --tool claude_code
```

```sh
codex mcp add oort -- oort mcp --tool codex
```

- `oort attached` lists the attached folders. To detach one, press Detach in the app or run `oort logout --here` in that folder.
- After attaching or detaching, reopen any tool you had open.
- If the repository's `.mcp.json` or that folder's own settings also have an entry named `oort`, Claude Code uses that one first. Check with `claude mcp list` in the repository and remove it yourself if you do not need it. The app never reads or changes that entry.
- Detach your folders before you delete the Mac app. Deleting it also removes the `oort` those entries start. You can remove leftover connections from the list in Settings.

## Paste-in prompts {partial}

Replace `<server-url>` with your team's oort server address (for example `https://team.example.com`), paste the prompt into your coding tool, and review each command permission prompt before approving. Both prompts keep secrets out of chat, files and arguments, avoid direct edits to config files, refuse to overwrite an existing `oort` entry, and stop on the first failure.

End-to-end execution of these prompts against an isolated test server and test account has not been recorded yet.

### Prompt 1: when the oort CLI is installed {planned}

Use this once the `oort` CLI is installed on your machine.

```text
Connect oort (our team messenger) to this coding tool. Follow the steps in order, and if any step fails, stop right there and tell me only what failed.

Rules
- Never ask me for a token or password. Never write one on screen, in a file, or in command arguments. I will complete login in the browser myself.
- Do not edit the tool's config files directly. Use only this tool's official CLI commands.
- If an MCP entry named oort already exists, do not overwrite it; stop and ask me.
- If any step fails, stop immediately and report only what failed.

Steps
1. Run oort --version to check that the oort CLI is installed. If not, stop and tell me the oort CLI is not installed yet.
2. Run oort whoami. If it says login is needed, run oort login --server <server-url> and wait until I approve it in the browser.
3. Check whether an MCP entry named oort already exists using this tool's official list command (claude mcp list, codex mcp list, or agy mcp list). If it already exists, do not overwrite it; stop and ask me.
4. If oort does not exist yet, add it with the official command for this tool. If this is another tool not listed below, stop and tell me it is not guided yet.
   - Claude Code: claude mcp add --scope user oort -- oort mcp --tool claude_code --anywhere
   - Codex CLI: codex mcp add oort -- oort mcp --tool codex --anywhere
   - Antigravity: agy mcp add oort oort mcp --tool antigravity --anywhere
5. In a new session, call the oort_me_whoami tool and report in one line who I am connected as and with what scopes.
```

### Prompt 2: without the oort CLI {partial}

First, create a connection yourself in Settings › 앱·연결 › 명령줄·AI 도구, run `read -rs OORT_TOKEN && export OORT_TOKEN` in your terminal (paste and press Enter), and start Claude Code or Codex CLI from that same terminal. If you use Codex CLI, back up `~/.codex/config.toml` first. Then paste the prompt below.

```text
Connect oort (our team messenger) to this coding tool. My token is already in the OORT_TOKEN environment variable. Follow the rules and steps in order, and if any step fails, stop right there and tell me only what failed.

Rules
- Never ask me for a token or password. Never read, print, or write the value of OORT_TOKEN to any file or command argument; use only the variable name or reference syntax.
- Do not edit config files (.mcp.json, ~/.codex/config.toml, etc.) directly. Use only this tool's official CLI commands.
- If an MCP entry named oort already exists, do not overwrite it; stop and ask me.
- If any step fails, stop immediately and report only what failed.

Steps
1. Check whether an MCP entry named oort already exists using this tool's official list command (claude mcp list or codex mcp list). If it already exists, do not overwrite it; stop and ask me.
2. If oort does not exist yet, add it with the official command for this tool. For tools not listed below (such as Grok Build or Antigravity), stop and tell me secret-free HTTP setup is not guided yet.
   - Codex CLI: codex mcp add oort --url <server-url>/v1/mcp/me --bearer-token-env-var OORT_TOKEN
   - Claude Code: claude mcp add-json --scope project oort '{"type":"http","url":"<server-url>/v1/mcp/me","headers":{"Authorization":"Bearer ${OORT_TOKEN}"}}'
     (Keep the single quotes so ${OORT_TOKEN} is not expanded by the shell.)
3. In a new session, call the oort_me_whoami tool and report in one line who I am connected as and with what scopes.
```

## Disconnecting {partial}

To disconnect a tool, revoke its credential on the server. Revoking in Settings and via password change works today, cannot be undone, and takes effect on the very next request.

- Open Settings › 앱·연결 › 명령줄·AI 도구, find the connection in the list (연결 목록), and press Remove (지우기).
- Changing your password disconnects every developer connection on your account in the same transaction.
- Logging out of the oort app does not disconnect developer connections. Remove unused ones from the list.
- Once the `oort` CLI is distributed, `oort logout` will revoke that connection on the server and clear its local credential. Attached folders stay as they are; detach one with `oort logout --here` in that folder.

To remove the local MCP entry from your coding tool as well, run its official remove command. The three lines below are `--help`-verified shapes only and have not been measured in an isolated environment yet.

```sh
claude mcp remove --scope project oort
```

```sh
codex mcp remove oort
```

```sh
agy mcp remove oort
```

- If you added the entry to Claude Code with `--scope user`, pass `--scope user` when removing it.
- Back up `~/.codex/config.toml` before running `codex mcp remove`, since prior testing observed it rewriting the file.
- Removal for Grok Build is not guided yet.
- If you exported `OORT_TOKEN` in a terminal, run `unset OORT_TOKEN` or close that terminal.

## What admins control {partial}

- In this build, the workspace switch for command-line and AI tool access is fixed in server code to `admins` (owners and admins only). Regular members, guests and agent members cannot create or use developer connections yet.
- Owners and admins can switch the connection list to "All" (전체) under Settings › 앱·연결 › 명령줄·AI 도구 to inspect workspace connections. That view in the web UI is read-only.
- Role downgrades, suspension, removal and leaving a workspace take effect on the next request without waiting for a background sweep.
- Planned (not in this build yet): controls for owners and admins to switch command-line and AI tool access between `admins`, `members` and `off` (turning it `off` or narrowing to `admins` revokes affected connections in the same transaction), and admin UI controls to revoke another member's connections.

## Risks to know

- Prompt injection in messages: text inside a channel or inbox can try to steer a coding tool into unwanted actions. Keep "Read only" unless you actually need sending, and narrow access with "Only chosen channels".
- Immediate sends with no approval card: with "Read and send", `oort_me_post` posts in your name right away, and there is no edit or delete tool. The server marks those messages with `sent_via = 'dev'`, and mentioning an agent wakes it just like a normal message.
- Environment-variable exposure: while `OORT_TOKEN` is set in a terminal, any child process started from that terminal can read it. Close the terminal when done, and never commit `.mcp.json` or paste token values into chat, issues or shell commands.
- Tool config file rewrites: prior testing observed `codex mcp add` and `codex mcp remove` rewriting `~/.codex/config.toml`, and `agy mcp add` overwrites an entry with the same name. Always check `mcp list` and back up config files first.
- Rate limits and audit log: connections are capped at 240 requests per minute per connection, 480 per minute per member, and 30 writes per minute per connection. Every accepted request records an `auth.dev_token.used` audit row without message bodies or secrets.
