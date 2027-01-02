# oort self-host — clone to sign-in (SELF_HOST.md)

> **English is the canon.** Korean: [`SELF_HOST.ko.md`](SELF_HOST.ko.md).
>
> **This document is enough.** Follow it to the end and you sign in, in a
> browser, to oort running on your machine, and you send a message.
> At the start you pick one image source: a **local build** of the current
> checkout, or a **digest pull** of the published image pinned to an
> immutable digest. Both bring up the same Rust stack; the script refuses to
> mix the two paths.
> This quickstart's PostgreSQL named volume is **not a production backup**.
> Public operation and upgrades require a separate pgBackRest/WAL/PITR
> procedure and fresh signed evidence
> ([ops runbook](runbooks/pgbackrest-pitr.md)).
> To take data as a file from a Grok Bot VM or a personal instance, use
> [`runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md)
> (`scripts/self_host_pg_dump.sh`) — it is not a substitute for PITR.
> Attachment bytes live outside Postgres. Take the dump **and** the archive
> volume (`DRIVE_VOLUME_NAME`, default `oort-drive`) together (see
> [Attachment archive](#attachment-archive) below).
>
> Time is not a promise. Local mode bakes the image from scratch; digest mode
> fetches it from the registry. What this document promises is the
> **result**: after 1–4 the screen is there, and after
> [5](#5-make-an-agent-answer-ai-link) an agent answers. External tools such
> as Claude Code or CI use agent credentials from
> [6](#6-external-tools-claude-code--ci), not a human login token.
>
> Evidence: re-measured 2026-08-10 (#1229). A clean clone, this document
> followed as written, reached a browser round-trip, and **ad-lib steps not
> in the document: 0**. The prior measurement that same day
> (`docs/planning/research/2026-08-10-buzz-audit-C.md`) was 6.
>
> After sign-in — create a workspace, issue a web GUI invite, join a second
> user (web + `oort://join`), AI link GUI, first mention — is
> [`SELF_HOST_FIRST_DAY.md`](SELF_HOST_FIRST_DAY.md) (#1608). This document
> is the clone→sign-in (+ the two keys) canon. The path where an agent
> installs on the user's own VM (that user's account only) is
> [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md).

---

## Prerequisites

| You need | Check |
|---|---|
| Docker Engine + Compose v2 | `docker compose version` |
| git | `git --version` |

**Nothing else.** Do not install Rust, Node, or `psql` — the server, relay,
worker, migration runner, and web UI all live in one image, and compose
brings PostgreSQL and Centrifugo. No domain, TLS certificate, or external
API key is required on this path (attaching a domain is
[§Open on a public origin](#open-on-a-public-origin), a separate
procedure).

---

## 1. Clone

```sh
git clone https://github.com/yeomyeonggeori/oort.git oort
cd oort
```

> The repository is public today, so clone needs neither a GitHub login nor
> a personal access token. First publication of the public container still
> sits behind a separate owner-approval gate.

## 2. Choose an image mode and write env

Run **exactly one** of the following.

### A. Local build

```sh
scripts/self_host_env.sh --local-build
```

This builds `oort:local` from this checkout's `server-rust/Dockerfile`.
Rust and Node do not need to be installed on the host; they run only inside
the Docker build stages.

### B. Published digest pull

The latest immutable digest is the committed
[`releases/latest.json`](../releases/latest.json); GitHub
[Releases](https://github.com/yeomyeonggeori/oort/releases) is the source.
Do not take a `latest` or `sha-<commit>` tag. **Receive only**
`ghcr.io/yeomyeonggeori/oort` pinned to an immutable digest (`sha256:`
prefix + 64 hex); a bad shape fails before env is written. If the manifest
is missing, use A.

Read the app list digest from the manifest — do not write hex into prose
again.

```sh
IMAGE_REF="$(jq -r '"\(.images.app.ref)@\(.images.app.digest_list)"' releases/latest.json)"
scripts/self_host_env.sh --published-image "$IMAGE_REF"
```

Without a checkout, the raw URL:

```sh
IMAGE_REF="$(curl -fsSL https://raw.githubusercontent.com/yeomyeonggeori/oort/main/releases/latest.json | jq -r '"\(.images.app.ref)@\(.images.app.digest_list)"')"
```

The postgres list digest for the same publication is the manifest
`images.postgres` row. Pass only the app row to `--published-image`. The
postgres row is for the Release table and the ops/PITR path; it is not a
value this document's compose postgres service consumes.

```sh
jq -r '
  "app\t\(.images.app.ref)@\(.images.app.digest_list)",
  "PostgreSQL 18 + pgBackRest\t\(.images.postgres.ref)@\(.images.postgres.digest_list)"
' releases/latest.json
```

A public publication is a `linux/amd64`+`linux/arm64` **manifest list**.
The manifest `digest_list` is that list digest; one pin covers both
architectures. Apple Silicon and ARM servers native-pull this pin. The
first public publication v0.1.0 (`main=45a154d2`) was amd64-only, and a
native Apple Silicon pull of that digest was impossible (measured
2026-08-21). The operator pin is the list digest.

The publish workflow allows only a manual run of the `main` ref, and after
owner approval of the GitHub `release` Environment it attaches SLSA v1
provenance as OCI referrers on **per-arch digests and the manifest list
digest**. An attended setup/readback on 2026-08-12 confirmed the required
reviewer is `kwakseongjae` (user id `87296259`), `prevent_self_review=false`,
and the deployment branch policy is a single custom `main` branch. `sha-*`
tags are movable markers for finding a commit, not an immutable identity.
The operator pin is the list digest. Verify the digest itself like this
(optional step for operators who have `gh`):

```sh
gh attestation verify "oci://$IMAGE_REF" \
  --repo yeomyeonggeori/oort \
  --predicate-type https://slsa.dev/provenance/v1
```

The first multi-arch publication and the public GHCR round-trip (publish ·
anonymous inspect · two attestations) is measured complete against the
**v0.1.1 list digest**. Coordinates: Release
[v0.1.1](https://github.com/yeomyeonggeori/oort/releases/tag/v0.1.1),
build commit `main=1b79bc65`, anonymous inspect PASS, amd64+arm64 included,
two attestations PASS (orchestrator 2026-08-23). (Former `SELF_HOST.md:88`
`runtime-unverified` wording.) Procedure canon:
[`RELEASING.md`](RELEASING.md). This document does not grant release
authority.

It writes `infra/rust/local.secrets.env` — a file with **no blanks to fill
in**. It creates nine secrets with `openssl`, writes values that must match
(runtime-role passwords and the passwords inside connection URLs) the same,
and if a port is already taken it picks the next free one and tells you.
It also records the **first login account** and the chosen
`MOMO_SELF_HOST_MODE`. If stdout says it **adopted** an existing volume
(`oort-pgdata`), confirm that is the data you want (it may be another
checkout's) — to isolate this clone, see
[Using two checkouts](#using-two-checkouts-at-once).

Every value that goes from environment to file is first checked as a
one-line scalar. A value containing LF/CR, a duplicate env key, or a port
outside 1..65535 or not ASCII decimal fails before the file is written or
any shell arithmetic runs. Email and password accept only a literal form
that Compose dotenv will not re-interpret as interpolation, quoting, or
comment, and the password is 12..128 characters. An existing env must pass
the same checks again. The boundary that POSIX argv/env cannot express NUL
is pinned in the script comments and the contract tests. Errors and stdout
never print the password.

At the end it prints something like this — the next two steps are all here:

```
[self-host] infra/rust/local.secrets.env 를 만들었다 (권한 600).

[self-host] 준비됐다. 모드: 로컬 빌드 — 현재 checkout을 server-rust/Dockerfile로 짓는다.
[self-host] 다음 한 줄이 스택을 띄운다:

  scripts/self_host_env.sh --compose up -d --build --wait

[self-host] --wait 가 붙어 있으므로 그 명령이 끝나면 준비가 끝난 것이다.
[self-host] 주의: 이 quickstart는 로컬 named volume만 사용하며 production 백업/PITR가 아니다.
[self-host] 브라우저에서 열고 아래로 로그인한다:

  http://localhost:8088
  email    owner@oort.local
  password infra/rust/local.secrets.env 의 MOMO_INITIAL_OWNER_PASSWORD 값
```

The password is not on stdout; it lives only in the file
(`infra/rust/local.secrets.env`, mode 600, not a commit target). This
script **never overwrites the file if it already exists** — regenerating
secrets against an already-migrated DB would desync from that DB. Run it
again and it only re-shows the path of the file that already holds the
email and password. Duplicate keys in an existing file, or a different
mode/digest than the existing env, fail instead of changing quietly.

## 3. Bring-up

Paste the command step 2 printed, as-is, **when the env still has
`MOMO_INITIAL_OWNER_PASSWORD`**. Going through `--compose` is required on
that password path. Claim env is the subsection below — `--compose`
refuses it (ADR-0166). It strips every real key of the generated env, every
interpolation key of the canonical Compose files, and control keys such as
`COMPOSE_FILE`·`COMPOSE_PROFILES` from the process env, then invokes the
canon env/file set. Caller config-source override arguments and Compose
global control arguments are also rejected fail-closed. `DOCKER_HOST`·
`DOCKER_CONTEXT` are the operator-chosen daemon authority and are
preserved. This launcher's canon files are
`infra/rust/docker-compose.rust.yml`,
`infra/rust/docker-compose.rust.build.yml`,
`infra/rust/local.override.yml`. Local mode looks like this.

```sh
scripts/self_host_env.sh --compose up -d --build --wait
```

Digest mode has neither the build overlay nor `--build`. The script prints
this command:

```sh
scripts/self_host_env.sh --compose up -d --pull missing --wait
```

`--wait` is attached, so **the command having finished means ready**. In
order, what happens in between: image build or pull → PostgreSQL up →
least-privilege runtime roles created → all migrations applied (+ a 2-pass
idempotence check) → first login account created → api·relay·agent-worker·
web edge up.

A local-build stamps this checkout's commit SHA (or `unknown` if git is
unavailable) into the SPA as `<meta name="momo-build">` in `index.html`.
Confirm with `curl -s http://localhost:<port>/ | grep momo-build`. `/healthz`
does not carry the stamp.

This path **explicitly** records `MOMO_MIGRATE_ENV=development` and
evidence-gate-off in the generated env, and migrate logs the same fact as a
warning. The API's `MOMO_ENV=staging` security posture is unchanged. Do not
copy this local exception into operations: staging/production migrate fails
unless exactly one of signed PITR evidence not older than 15 minutes, or a
one-shot bootstrap probe of a truly empty DB, is present.

### Claim-mode bring-up

Pass `--claim` so the generator writes `MOMO_BOOTSTRAP_CLAIM=1` and does
**not** write `MOMO_INITIAL_OWNER_PASSWORD`. ADR-0166: the two keys are
mutually exclusive. `--compose` brings this env up; it refuses only when
**both** keys are present. Re-running `--claim` on a password env is
refused (never silently converted). After the first `up` the launcher
prints one line pointing at migrate logs
(`scripts/self_host_env.sh --compose logs migrate | grep MOMO_CLAIM_PATH`)
— never the token (ADR-0004).

```sh
scripts/self_host_env.sh --local-build --claim
scripts/self_host_env.sh --compose up -d --build --wait
```

Digest-mode claim is `--published-image … --claim` then
`--compose up -d --pull missing --wait` (no build overlay). The first-day
GUI after claim is [`SELF_HOST_FIRST_DAY.md`](SELF_HOST_FIRST_DAY.md).

**The team AI seated from the start (`MOMO_DEFAULT_IDENTITY_SEAT`).** When the first
owner claims the account — and when the operator creates another workspace —
the api seats one team AI member (코메토, handle `cometto`) in that workspace's
default channel. A server **newly installed** with the password path
(`MOMO_INITIAL_OWNER_PASSWORD`) gets it in its first workspace when the api
first starts (or at its next restart, if the api was already running when you
filled the two values in). Unset, blank or exactly `true` keeps this on; any other value
(for example `MOMO_DEFAULT_IDENTITY_SEAT=false`) turns it off, read once at api
start. A workspace already in use never changes by itself either way; its owner
or an admin can seat it (`POST /v1/workspaces/{ws}/default-identity`), and this
value does not close that. Use the same `HERMES_API_KEY` on api and agent-worker for an environment provider.

**Model master storage (ADR-0228 D4).** On first install the installer generates 32 random bytes once.
It writes one `PROVIDER_LINK_MASTER_KEY` assignment to `<shared env path>.model.secrets.env`
owned by the installer account with mode 0600. On upgrade, `scripts/oort upgrade` moves the
existing value out of the shared env, keeping the same generation and sealed rows. Conflicting
files stop the upgrade with both originals intact. Use `scripts/self_host_env.sh --compose`
to supply this file only to agent-worker. Back it up separately from the database. Keep rendered
Compose configuration and container inspection output private. A missing, empty, short
(under 32 bytes), placeholder or reused key disables model operations only. Restore the original
file for this installation before restarting the worker. Generating a replacement loses access to stored keys.

## 4. Sign in

Open the address step 2 printed — default **`http://localhost:8088`** — in
a browser. The sign-in screen shows three fields; fill two of them.

| Field on screen | Put this |
|---|---|
| **서버 주소** (optional) | **Leave it empty.** The address that served this page *is* this server — the hint under the field says so: 「비워 두면 이 페이지를 제공한 주소로 연결합니다」 |
| **이메일** (required) | The address step 2 told you (default `owner@oort.local`) |
| **비밀번호** (required) | `MOMO_INITIAL_OWNER_PASSWORD` in `infra/rust/local.secrets.env` — the script never prints this value, so read it from the file |

**You do not need to find a workspace field.** It is not open on the
screen — it sits behind the folded line `다른 워크스페이스로 로그인`, and
there is no reason to expand it on a self-host first run (expanding it and
leaving it empty is the same result). The label when expanded is
`워크스페이스 ID`, and the only value it accepts is **one UUID**. That
field is for after a server has several workspaces; the UUID to put in then
is on **설정 › 워크스페이스** after you sign in.

Press `로그인` and a screen with the channel list (`agent-lab` · `general`
— the list shows the name without `#`) appears. Pick any channel, send a
message, and it shows up in place. **You're in.**

## 5. Make an agent answer (AI link)

Through step 4 this is a **messenger among people**. If you create an agent
and mention it and get no answer, that is not a break — **you have not given
it a key yet**. This section is that one step.

### You are this instance's operator

The env step 2 wrote contains this line:

```
PLATFORM_ADMIN_EMAILS=owner@oort.local     # = MOMO_INITIAL_OWNER_EMAIL
```

That is the declaration 「the first owner of this instance is this
instance's operator」, and it is why **Settings → AI link** and workspace
creation open. The authorization rule itself is unchanged (MOMO-583:
instance-global surfaces open only to a `platform:read` token **or** an
owner/admin whose verified email is listed here). The self-host stack has
no way to issue a `platform:read` token, so without this line that surface
opens to **nobody** — including the person who installed it. What the
screen shows then is a single 403, and the agent stays quietly silent.

To add operators, join addresses with commas (`a@example.com,b@example.com`).
Each address must be a real owner/admin on this instance, and the email
must be **verified**.

### Put the key in

In the browser open **Settings → AI link** and put in the OpenAI-compatible
endpoint URL and the key. The same work can be done over REST (`<port>` is
the value step 2 told you):

```sh
TOKEN=$(curl -sS -X POST http://localhost:8088/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"owner@oort.local","password":"<MOMO_INITIAL_OWNER_PASSWORD>"}' \
  | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')

curl -sS -X PUT http://localhost:8088/v1/provider/link \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"baseUrl":"https://api.example.com/v1","bearer":"<키>"}'
```

The key is stored **encrypted** in this server's DB
(`PROVIDER_LINK_MASTER_KEY`); the response and the screen return only the
last four digits. The endpoint is normally an **external `https://`**
address. If the server refuses a same-machine address
(`http://127.0.0.1:...`, `localhost`), **Settings → AI link** shows what
happened and what to do; allowing a local provider is the operator's
self-host setting (next subsection), not a client switch.

### Local provider (same machine)

A provider that already runs on this laptop (hermes, Ollama, LM Studio) is
reached from the containers at `http://host.docker.internal:<port>/v1`, not
at `127.0.0.1` (that address inside the container is the container itself).
Write the opt-in when creating env, then put that URL in **설정 › AI 연결**.

Measured hermes procedure (OpenAI-compatible `/v1/chat/completions` on this
machine, non-streamed: `agent-worker` sends `"stream": false` and reads one
JSON answer → welcome kickoff reply). If you already run a real hermes, use
that process and skip the mock. This checkout has no hermes binary; the
stand-in is `scripts/mock_hermes.py`.

1. Start the provider on a host port Docker can reach. Pick a free port
   (`<provider-port>` below). Bind `0.0.0.0` — `host.docker.internal` is the
   host-gateway address (not `127.0.0.1` inside the container, and not the
   host loopback from the VM). Keep this process running in that terminal.

   ```sh
   MOCK_HERMES_TOOL_CALLS=0 python3 scripts/mock_hermes.py --host 0.0.0.0 --port <provider-port>
   ```

2. Write env with the local-provider opt-in (isolated project name if this
   checkout already has a stack):

   ```sh
   COMPOSE_PROJECT_NAME=<project> scripts/self_host_env.sh --local-build --allow-local-provider
   ```

   That writes `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1` and
   `AGENT_PROVIDER_LOCAL_HOSTS=host.docker.internal`. To turn it off, delete
   those two lines and restart api + agent-worker. Railway / public installs
   do not use this flag (`infra/railway/railway.json` is unchanged).

3. Bring the stack up with the `--compose` line step 2 printed
   ([§3](#3-bring-up)). Claim env (`MOMO_BOOTSTRAP_CLAIM=1`, no password
   key) uses the same launcher. Derive the browser port the same way
   [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.4 does:

   ```sh
   ENV_FILE=infra/rust/local.secrets.env
   WEB_PORT=$(awk -F= '$1=="MOMO_WEB_PORT"{print substr($0, index($0,"=")+1); exit}' "$ENV_FILE")
   ```

4. Sign in (step 4; claim-mode: the password set on `/claim/<token>`, not
   an env key), open **설정 › AI 연결**, and put
   `http://host.docker.internal:<provider-port>/v1` plus a hermes-facing
   bearer. That host is **not** loopback — the agent-create GUI
   (`createModel.agentBaseUrlIssue`) rejects it as `plaintextRemote`.
   **설정 › AI 연결** / `PUT /v1/provider/link` accept it when
   `--allow-local-provider` is on. REST equivalent (`<port>` is
   `$WEB_PORT`):

   ```sh
   TOKEN=$(curl -sS -X POST "http://127.0.0.1:${WEB_PORT}/v1/auth/login" \
     -H 'Content-Type: application/json' \
     -d '{"email":"owner@oort.local","password":"<MOMO_INITIAL_OWNER_PASSWORD>"}' \
     | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')

   curl -sS -X PUT "http://127.0.0.1:${WEB_PORT}/v1/provider/link" \
     -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"baseUrl":"http://host.docker.internal:<provider-port>/v1","bearer":"<hermes-facing-bearer>"}'
   ```

5. Create an agent and invite it to `#general`. The agent-create GUI
   accepts `https://…` and loopback `http://localhost` / `127.0.0.1` /
   `[::1]`; non-loopback `http://` (including
   `http://host.docker.internal:<port>/v1`) is `plaintextRemote`. The
   local-mock path that actually answers is the same address on
   `PUT /v1/provider/link` (step 4) plus REST
   `POST /v1/workspaces/{ws}/agents` with that `baseUrl` (E2E-B). Then let
   the welcome kickoff run (a new **human** member joins (invite/claim) —
   inviting an agent does not trigger it, ADR-0181 D2; or the first
   `@handle` mention). The reply is a durable channel message with
   `message.seq`. When that seq arrives, that is everything this document
   promised.

When you are done with an isolated project, reclaim it
(`scripts/self_host_env.sh --compose down -v`) so leftover compose
containers for that `COMPOSE_PROJECT_NAME` are 0.

Plugin path (Hermes treats oort as a messaging platform; copy mode writes
uppercase `PLUGIN.yaml` on a case-sensitive volume):

```sh
MOMO_HERMES_PLUGIN_INSTALL_MODE=copy scripts/momo hermes-gateway-install-plugin
```

Copy mode also writes uppercase `PLUGIN.yaml` next to `plugin.yaml` (Hermes
on a case-sensitive volume looks up the uppercase name). The installer is
the living check. The gateway REST door itself is proven by Rust PG tests
(`server-rust/bins/momo-server/tests/sec07_gateway_pg.rs`, run by
`scripts/verify_sec07_ported_claims.sh`); the Swift-host verifier was retired
in SEC-07 [#4245](https://github.com/yeomyeonggeori/oort/issues/4245).

See [`external-agent-provider/hermes-gateway-native-platform.md`](external-agent-provider/hermes-gateway-native-platform.md).

### Hermes on the same server (`--with-agents`)

To have Hermes come up with the stack and the 설정 › AI 연결 card
「같은 서버의 Hermes」 appear without hand-editing env, add one flag when you
create (or later add to) the env:

```sh
scripts/self_host_env.sh --local-build --with-agents      # or --published-image "$IMAGE_REF" --with-agents
scripts/self_host_env.sh --compose up -d --wait
```

The flag writes `COMPOSE_PROFILES=agents`, a generated `HERMES_API_KEY`,
`HERMES_BASE_URL=http://hermes:8642/v1`, `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1`,
`AGENT_PROVIDER_LOCAL_HOSTS` with the exact host `hermes` (merged with
`host.docker.internal` when both flags are used) and
`OORT_COHOSTED_AGENT_TOOLS_LOCKED=1` (`oort_cohosted_agent_env_keys`). Without
it none of these exist and no Hermes is started.

- The `hermes` service is the official image pinned by digest, on the private
  network only, with no published port. It runs `infra/hermes/lockgate.py gate`
  before the Hermes entrypoint (todo list, Codex subscription search and Codex
  subscription image generation allow-list, without `web_extract` and without `memory` and
  `session_search`, which would let one workspace's run read what another's left; connectors keep
  all `web` tools and `image_gen` off) and checks the oort image guard plugin, which
  refuses image addresses and file paths before the tool runs (the one exception,
  when `OORT_SELF_MEDIA_ORIGIN` is set, is this oort's own short-lived address of the
  photo a requester attached, so the agent can edit that photo). The gate also
  requires Hermes' strict media delivery (`HERMES_MEDIA_DELIVERY_STRICT=1`, which
  the compose file sets; see `docs/SELF_HOST_AGENT.md`): a failing
  gate means a container that restarts and never listens, so the probe
  reports `unreachable` (not connectable) instead of an unlocked Hermes.
- `OORT_COHOSTED_AGENT_TOOLS_LOCKED=1` is your own declaration; here the gate
  backs it. The gate also accepts only the config files of its own table (the
  default config, the default config with the team model fragment, and a connector-mode config per model fragment that
  `infra/hermes/render_model_config.py --catalog` lists, #4935, #5323): a config with any other
  byte does not start. Editing `infra/hermes/config.yaml` or the start command takes the
  backing back on yourself, and the gate's table with it.
- Hermes keeps its data (`hermesdata` volume → `/opt/data`) outside oort's
  database and `oort backup`; back it up yourself. `down -v` removes it.
- Model authentication is a separate step (#4073). Without it the card appears
  and a chat turn answers that Hermes is not connected to a provider.
- Existing env: the generated key is never replaced; the other keys are set to
  the bundled values (an empty value you chose is replaced). The flag refuses an env that already declares another `HERMES_BASE_URL`. Recreate api
  and agent-worker afterwards (`--compose up -d`).

Detailed manual steps and the Railway shape: `SELF_HOST_AGENT.md` §3.4.1,
`infra/railway/README.md` (Hermes).

### What takes effect immediately and what needs a restart

It splits on one line. **The key is a row; the allowlist is process env.**

| What you changed | Takes effect | Why |
|---|---|---|
| provider key (the PUT / GUI above) | **Immediately** — from the next job, within 2 seconds at latest | It is a DB row and the worker re-reads it on a 2 s cache. **Restart is not forbidden; it is unnecessary** |
| `PLATFORM_ADMIN_EMAILS` | **api restart** (`oort up -d`) | Read from process env at boot |

An env made before step 2 has no that line. For such a file,
`scripts/self_host_env.sh` **appends only that line** on the next run — it
does not regenerate any secret (doing so would desync from an already
migrated DB). After the append, restart api with `oort up -d`.

### Optional calls by name

Set `AGENT_NAME_CALLS_ENABLED=true` in your environment file and run `oort up -d api` to enable calls
by name in channels and DMs with at least three people. This is off by default. Try “Cometto, please summarize”
with an agent already in the room. The same permissions, approvals and spending limits apply as for a tag.
Use a tag to resolve an ambiguous name. Automatic listening can stay off. Remove the setting and run the same
command to disable new calls by name. DMs with at most two people keep their existing behavior.

## 6. External tools (Claude Code · CI)

Do not put a human login token into Claude Code or CI. That token dies in
**15 minutes**, and a refresh is discarded after one use — it is for a
browser session. Put the external tool in as an **agent member**, issue a
long-lived credential once, and let the tool keep it (ADR-0101). The
recommendation is this section's generic credential, not hosted pairing
(Grok Bot). Hosted pairing credentials are also issued from
**Settings → Connections → Agent credentials**.

Prerequisite: [4](#4-sign-in) is done and you are in as workspace owner.
If you have not created an agent yet, create one from the directory
(display name · handle · model · gateway URL). There is no API-key field
on the form — that is correct (ADR-0004). Invite that agent to a channel.
If you only need the **tool to write**, the invite is enough; no mention
required.

`<port>` below is the value step 2 told you (default web `8088`). Keep
passwords and tokens in shell variables, not on the screen.

```sh
OORT=http://localhost:<port>
WS='<설정 › 워크스페이스에 있는 워크스페이스 UUID>'
AGENT='<에이전트 멤버 UUID>'
CHANNEL='<글을 올릴 채널 UUID>'

HUMAN=$(curl -sS -X POST "$OORT/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"owner@oort.local\",\"password\":\"<MOMO_INITIAL_OWNER_PASSWORD>\",\"workspace\":\"$WS\"}" \
  | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')

# The plaintext exists only in this response. The list API returns metadata only.
curl -sS -X POST "$OORT/v1/workspaces/$WS/agents/$AGENT/credentials" \
  -H "Authorization: Bearer $HUMAN" -H 'Content-Type: application/json' \
  -d '{"label":"claude-code","scopes":["messages:write","messages:read"]}'
```

Put the response `token` line in the tool env, and drop the human `HUMAN`
variable. Example of writing a message with that credential:

```sh
curl -sS -X POST "$OORT/v1/workspaces/$WS/channels/$CHANNEL/messages" \
  -H "Authorization: Bearer $AGENT_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"clientMsgId\":\"$(uuidgen | tr '[:upper:]' '[:lower:]')\",\"type\":\"text\",\"body\":\"hello from an external tool\"}"
```

A 201 leaves a post in that channel under the agent's name. If you also
included `messages:read`, history `GET` and thread replies `GET` for
channels that agent is a member of are 200. This scope is non-default, so
omitting it at issue time makes reads 403 (ADR-0173). Credentials are
long-lived if you do not set an expiry; re-issuing kills the previous
value after a one-day grace (default). Revoke with
`POST …/credentials/{id}/revoke`.

**What does not work today.** Single-message `GET` · replies `POST` ·
search are closed. A hosted credential is 403 for the entire REST surface
— Agent Port MCP isolation (ADR-0162) is unchanged. Hitting generic issue
on a hosted-connection-only member returns `409 hosted_connection_managed`
— that member mints credentials only from the pairing screen.

Evidence and ruling: [EXT-1 credential research](planning/research/2026-08-27-ext1-agent-credential-external-tools.md)
(#1797) · [ADR-0173](adr/0173-external-tool-message-read.md).

### Hosted agent (Agent Port) on self-host

After Agent Port join ([`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.16),
an **active** credential's `tools/list` must advertise the inbox tools. If
that list is empty, hosted delivery is closed: set
`MOMO_HOSTED_DELIVERY_ENABLED=true` (lowercase only — `True` / `1` / `yes`
are closed) and restart **api** and **webhook-sender**. New env from
`scripts/self_host_env.sh` already writes that line; existing env is not
backfilled. `--platform railway` (alias `--railway`) does not emit this
key (the 45-key canonical set is unchanged by this gate — putting it in the heredoc would make doctor require it on
every existing install). To add the two gate lines, run the awk block in
[`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.17.2 — do not paste it
here.

`tools/list` needs the modern `params._meta` object
([`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.16). `tools/call` needs
the same `_meta` plus the `mcp-name` request header
([`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.17.4).

#### OAuth-only hosts (`MOMO_AGENT_PORT_OAUTH_*`)

Some MCP hosts connect only through OAuth (they have no field for a static
bearer). For them the Agent Port carries its own OAuth 2.1 authorization
server (ADR-0162 amendments 1, 11 and 21). It is **off** until you set all four
api variables below; the compose file passes them to **api** and nothing
else changes while they are blank.

```text
MOMO_AGENT_PORT_OAUTH_ENABLED=true
MOMO_AGENT_PORT_OAUTH_ISSUER=https://oort.example.com
MOMO_AGENT_PORT_OAUTH_CONSENT_URL=https://oort.example.com/oauth/consent
MOMO_AGENT_PORT_OAUTH_CLIENTS=client-id=https://host.example/callback
```

- **Issuer** — one fixed https origin, the public origin people open (no
  path, no trailing slash). Every OAuth address the server advertises is
  built from this value alone, never from request headers, so it must be
  the address the host reaches.
- **Consent URL** — the web app's consent screen: the issuer followed by
  `/oauth/consent`.
- **Clients** — the hosts you allow, written by you: `id=redirect`, several
  redirects of one client joined by `|`, several clients joined by `;`. An id
  is at most 200 characters: a name of letters, digits and `- . _ ~ :` that you
  make up (`oort-cli` is reserved), or the https address the host publishes as
  its own client id. Such an address has a path and no query or fragment. A
  redirect is an exact https URL (or `http://127.0.0.1:<port>`
  / `http://[::1]:<port>` for a local app) with no fragment. Ids and redirects
  are compared character for character. No client registers itself and no client
  secret exists.
- **A host with a published id** (dots are one) signs in under it without anyone
  typing a client id: write the id and the redirect the host publishes, and the
  server's metadata says that it takes such ids. Nothing is fetched from that
  address, so the redirect beside it is yours to write. For dots, as OpenAI
  published them in December 2026 (check them before you write them down):

  ```text
  MOMO_AGENT_PORT_OAUTH_CLIENTS=https://chatgpt.com/oauth/client.json=https://chatgpt.com/connector_platform_oauth_redirect
  ```
- **A wrong value stops the server**: with `ENABLED=true`, an issuer that is
  not one https origin, a consent URL that is not an absolute https URL, or a
  client list that does not parse (or is empty) makes the api refuse to start.
  Only the exact lowercase `true` turns it on.
- After a restart of **api** the edge hands three addresses to the api:
  `/.well-known/oauth-protected-resource`,
  `/.well-known/oauth-protected-resource/v1/mcp/agent-port` and
  `/.well-known/oauth-authorization-server`. While OAuth is off they answer
  404. With it on, an unauthenticated Agent Port call's 401 points at the
  first document and names every permission a connection can hold; the person
  who approves takes away what this agent does not need. An OAuth connection's
  `tools/list` marks each tool read-only or not. The other discovery addresses
  such a client tries (`openid-configuration`, the forms with a path added,
  `/register`) are a plain 404 at the edge.
- **A resting host stays connected.** Its access token lasts 30 minutes and is
  renewed when it next calls, for as long as its refresh token lives (30 days,
  counted anew at every renewal). People can call it all that time.
- Waking such a host when work arrives (event subscriptions) is turned on
  separately: [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.17.7.

#### Subscription agents kill switch (`MOMO_SUBSCRIPTION_AGENTS_ENABLED`)

An agent that joins through the subscription path (the person's own Claude
Code or Codex, logged into their own plan) is **the owner's alone**: only the
person who connected it can call it, and anyone else gets one sentence in the
thread pointing them to 설정 › AI 연결 ([ADR-0193](adr/0193-onboarding-2-subscription-agent-boundary.md)
D4–D6). The operator can turn the whole path off with one line:

```sh
MOMO_SUBSCRIPTION_AGENTS_ENABLED=false
```

Unset (the default) or exactly `true` keeps it on. **Any other value turns it
off** — the opposite direction from the hosted-delivery gate, so a typo in the
kill never leaves the path open. Restart **api**. While it is off, joining
through the subscription path is refused, existing subscription agents receive
no calls (not even their owner's), their Agent Port `tools/list` is empty, and
the agent answers once per thread and person with the "not available on this
server" sentence. Clients read the value as `subscriptionAgentsEnabled` on
`GET /v1/workspaces/{ws}` and hide the subscription rows. Turning it back on
resumes delivery without an announcement. Subscription agents are hosted
agents, so they also need `MOMO_HOSTED_DELIVERY_ENABLED=true` to receive
anything.

**Claude subscription agents are off by default** (`MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED`,
owner decision 2026-10-03 while Anthropic's reply is pending, [ADR-0193](adr/0193-onboarding-2-subscription-agent-boundary.md)
D17). Only an exact `true` lets the register-after-login endpoint accept a
Claude Code agent; otherwise it answers `409 claude_subscription_agent_paused`
and Claude subscription agents report `brainUnavailableReason`. Codex agents are
not affected. Off also keeps Claude Code from starting on a shared
(workspace-scoped or cloud) work host (`409 claude_subscription_agent_paused`,
#3431); a member's own host is unaffected. Restart **api** and **agent-worker**
after changing it.

**These switches do not apply to Hermes.** They gate subscription agents that
oort's server drives. A Hermes you host that authenticates its model with its
own Codex or Claude subscription OAuth, kept on Hermes' volume, is a separate
path ([ADR-0193](adr/0193-onboarding-2-subscription-agent-boundary.md) 증보
2026-10-19, owner decision #4071). oort's server and vault never receive, store
or log those tokens; usage comes from the subscription of whoever logged Hermes
in, and the vendor-terms judgment is the operator's. See `SELF_HOST_AGENT.md`
§3.4.1.

---

## What just came up

```text
browser ── http://localhost:8088 ──> web (Caddy, same-origin edge)
                                        ├── /            SPA (bundle inside the image)
                                        ├── /v1/*        ──> api
                                        ├── /join        ──> api (invite page; the SPA while it is off)
                                        └── /connection  ──> centrifugo
api ── transaction ──> PostgreSQL 18 (source of truth: message + seq + outbox)
                                          │
centrifugo (transport only) <── publish ── relay ┘
```

There is one write path: `REST → PostgreSQL commit → transactional outbox →
relay publish`. What defines channel order is `message.seq`, not a
transport offset. The full contract is the
[architecture overview](architecture/overview.md).

That the browser knows **one port only** is this path's design — SPA, REST,
and realtime all come from the same origin, so CORS has no room to arise,
and the realtime URL is the value the login response returns, which the
client uses as-is (ADR-0110). The SPA names the image's commit (or `unknown`)
in `<meta name="momo-build">` — same `grep momo-build` as §3.

## Using two checkouts at once

The default compose project name is `oort`, and the PostgreSQL named volume
is `oort-pgdata`. Those names are **bound to the project name, not the
checkout path.** After bringing a stack up from clone A, `--compose up`
from clone B with the same defaults used to recreate A's containers with
no warning, and even renaming the project to `oort-b` still started
PostgreSQL **twice against the same data directory** if the volume string
matched (#1613).

Now, before bring-up, the live container's
`com.docker.compose.project.working_dir` label is compared with this
checkout path. If another directory's stack is using the same project or
the same `DB_VOLUME_NAME`, `--compose up` / `down` is refused and the
cause and the fix are printed. **`up` again from the same checkout**
(resuming your stack) still works with no warning.

To separate, change **both lines** in env together. Changing only the
project name keeps sharing the volume:

```sh
# infra/rust/local.secrets.env — example. If the file already exists, do not
# regenerate secrets; edit only these two lines, confirm the other checkout's
# stack is down, then up.
COMPOSE_PROJECT_NAME=oort-lab
DB_VOLUME_NAME=oort-lab-pgdata
```

For this clone to inherit existing `oort-pgdata` data, keep the default
names (`oort` / `oort-pgdata`) and **`down` the other checkout first**
(leave the volume). An upgrade does not delete the volume or swap in a
new empty one. The meaning of `down -v` is unchanged: it deletes **the
volume this env points at**. The attachment archive volume
(`DRIVE_VOLUME_NAME`, default `oort-drive`) follows the same rule —
change it when you change the project name.

## Attachment archive

A generated self-host env defaults to `MOMO_DRIVE_ARCHIVE_BACKEND=local`
and `MOMO_DRIVE_LOCAL_DIR=/var/lib/oort/drive` (ADR-0169). Attachment
bytes live not in Postgres but in that directory (compose named volume
`DRIVE_VOLUME_NAME`, default `oort-drive`). The filename is metadata only;
the disk path is an opaque id the server made. A Google Workspace SA is
not needed on this path. `stub` is refused at boot when
`MOMO_ENV=staging`.

If an existing env is missing these keys, `scripts/self_host_env.sh`
**appends only those lines** — it does not regenerate secrets. Taking
effect needs an api restart
(`scripts/self_host_env.sh --compose up -d`). Leave the values empty and
attachments are 503 `Drive archive is not configured`, as before. A fresh
named volume is created root-owned. `drive-init` in `local.override.yml`
chowns the mount point to uid 10001 on first start — it does not ignore a
write failure; api comes up only after permissions are fixed.

**Backup target.** `pg_dump` takes messages and members only. To keep
attachment files, copy the archive volume at the same moment. One-line
procedure:
[`runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md).

**Cleaning up unattached uploads (off by default).** A file is uploaded before
the message that carries it, so some uploads are never sent: a draft nobody
sent, a cancelled schedule's files. The api can delete such a file 30 days
after it was uploaded (or last released from a schedule), together with its
row. It deletes **only** a file that no message, scheduled message, huddle
transcription or avatar holds, and it ships **off**: set
`MOMO_ATTACHMENT_RECLAIM=1` (exactly `1`; `true`, `yes` and blank stay off) in
`infra/rust/local.secrets.env` and restart the api. Switched off it still
writes one line per tick (every `MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS`, default
600000) to `logs api`:
`attachment reclaim dry-run: delete_enabled=false scope=touched looked_at=N workspaces=W candidates=C bytes=B …`.
That is how many files and bytes it *would* delete. Before turning it on,
run `infra/rust/sql/attachment_reclaim_check.sql` against the database as a
superuser (it only reads; its header says how to compare). The log line may be
smaller than the SQL's number but never larger (compared at the same moment: a
file bound in between can make a later run of the SQL smaller). A deleted file
cannot be brought back, so take a `pg_dump` and copy the archive volume (see
**Backup target** above) before you turn it on, and check that the volume really
holds your files (`oort exec api sh -c 'ls "$MOMO_DRIVE_LOCAL_DIR/objects" | head'`):
on an empty, unmounted volume a missing file counts as already
deleted and only the rows would go. Two limits are worth knowing:
the api looks only at workspaces whose uploads it has served **since it last
started** (it has no way to list every workspace), so an old draft in a
workspace nobody has uploaded to since the restart stays until somebody does;
and a file a deleted message carried is unreadable but is not cleaned up (its
row and bytes stay). On the Google Drive backend the notifier does the cleanup
instead of the api; the compose notifier services do not receive these keys, so
on a compose stack it runs only on the local volume.

## Sticker sets

People pick a set and add its pictures at once (ADR-0218 §23). **Default is off.** To turn it on, put one line in
env and restart `api`:

```sh
MOMO_STICKER_SETS_ENABLED=true
```

The pictures come from this project's public releases, so `api` needs `MOMO_UNFURL_ENABLED=1` too. Without it the sets
can be looked at and adding one says it is not available now. A request carries no name of a workspace, a person or
your server. Default Compose does not pass this setting to the API, so you can browse and preview sets but cannot download them.

To block pictures that were added, in every workspace and at once, write `<set>/<number>`. It holds with the switch off:

```sh
MOMO_STICKERS_BLOCKED=cats/3,cats/12
```

Restart `api` and every running notifier (including `huddle-notifier`) with the same list, in either order.
The API applies both its own list and the last list synced to the workspace. A synced block stays in effect until
a notifier updates that workspace. Without a notifier, apps drop blocked pictures on the next full read.
`oort doctor` checks the format (`env.stickers_blocked`). Startup logs warn about unknown entries.

**Before rolling back to an image predating migration 361, delete or hide every blocked picture in each workspace.
If you cannot do that, do not roll back.**

## Link previews (unfurl)

The server fetches title · description · image of http(s) links on a
message and advertises them as a card (ADR-0170). **Default is off.** Leave
it that way if you want conservative self-host egress.

To turn it on, put one line in env and restart `webhook-sender`:

```sh
MOMO_UNFURL_ENABLED=1
```

A workspace admin can turn fetch itself off per tenant with
`PUT /v1/workspaces/{id}/unfurl-settings` (this is not render-only). The
author deletes the card on their own message with
`DELETE …/messages/{id}/unfurls` — a deleted card is not made again.

**P9 boundary.** The server reads only the link *target*. This is not a
path that reads the message body for notification decisions or agent
context. It takes the URL string and fetches OG/Twitter tags; human
authors and agent authors share the same path. Private networks,
link-local, and loopback are refused every hop by the existing
OutboundHTTPPolicy. Preview images pass only through the server proxy —
the browser does not attach directly to an arbitrary host.

## Huddle (voice)

Huddles are **off by default** (every huddle route answers HTTP 503 while
`MOMO_LIVEKIT_API_KEY`, `MOMO_LIVEKIT_API_SECRET`, and `MOMO_LIVEKIT_URL` are
unset). Enable the compose `huddle` profile (`livekit` + `huddle-notifier`) in
one flag:

```sh
scripts/self_host_env.sh --local-build --huddle
```

To add huddles to an existing env file without regenerating secrets, run
`scripts/self_host_env.sh --huddle` (combines with `--with-agents` by merging
`COMPOSE_PROFILES`). The flag:

- Generates a LiveKit API key/secret pair once (`MOMO_LIVEKIT_API_KEY`,
  `MOMO_LIVEKIT_API_SECRET`) and never prints or overwrites an existing pair.
- Writes `MOMO_LIVEKIT_URL` (defaults to `ws://127.0.0.1:7880`; pass
  `MOMO_LIVEKIT_URL=wss://<signal-domain>` when clients connect over a public
  origin — plaintext `ws://`/`http://` is refused for external hosts per
  ADR-0122 D-H11).
- Merges `huddle` into `COMPOSE_PROFILES`.
- Ensures `infra/livekit.yaml` carries the TURN block template (ADR-0122
  D-H11·D-H12·D-H14: `room.max_participants: 15`, UDP `50000-50199`,
  `deny_peer_cidrs: [0.0.0.0/8, 100.64.0.0/10]`, never
  `allow_restricted_peer_cidrs`).

When the huddle profile (`huddle`) is on, the IP LiveKit advertises for ICE
is `MOMO_LIVEKIT_NODE_IP`. A local browser uses `127.0.0.1` (generated-env
default); a LAN or remote client uses that host's client-reachable IP;
unset, the container auto-detects a bridge IP that is usually unreachable
from outside.

**Single-host public 443 and closed port list (ADR-0122 D-H12 · D-H17).**
The standard `caddy:2-alpine` image in `infra/rust/caddy.override.yml` does not
ship the Caddy layer4 module, so it cannot split HTTPS signaling and TURN/TLS
by SNI on port 443. On a public host, either run the standalone UDP media
server installer ([`infra/livekit-udp/README.md`](../infra/livekit-udp/README.md),
recommended default path — uses two distinct hostnames for signal and TURN over
layer4 Caddy) or front LiveKit with your own layer4 TLS proxy (`external_tls:
true` in `infra/livekit.yaml`) using two distinct domains. Keep the firewall to
the closed list: `443/tcp`, `80/tcp`, `7881/tcp`, `3478/udp`,
`50000-50199/udp`, and admin SSH only (port `7880` stays loopback-only).

### Huddle on Railway (external UDP media server)

Railway does not route inbound UDP. The default path (ADR-0122 D-H10) keeps the
team stack (`api`, Postgres, Centrifugo, `notifier`, Caddy) on Railway and runs
LiveKit + built-in TURN on a small operator-owned UDP host (Ubuntu LTS) using
[`infra/livekit-udp/README.md`](../infra/livekit-udp/README.md). Do not pass
`--huddle` with `--platform railway` — the generator refuses that combination
because Railway runs no compose `livekit` service.

After the UDP media server installer finishes, set the three values it printed
on **both** the Railway `api` and `notifier` services (identical values; mark
the secret sealed):

| Railway variable | Where | Value |
|---|---|---|
| `MOMO_LIVEKIT_URL` | `api` + `notifier` | `wss://<signal-domain>` pointing at the external UDP host (`wss://` required; plaintext `ws://` to an external host is rejected at boot) |
| `MOMO_LIVEKIT_API_KEY` | `api` + `notifier` | Key generated on the UDP media server |
| `MOMO_LIVEKIT_API_SECRET` | `api` + `notifier` (sealed) | Secret generated on the UDP media server |

Also append `wss://<signal-domain>` to Caddy's `OORT_CSP_CONNECT_SRC` (exact
origin only, no wildcard). Keep the signal domain and TURN domain distinct
(ADR-0122 D-H12). All three `MOMO_LIVEKIT_*` variables must be set together —
missing any one keeps huddles off (HTTP 503). To disable huddles cleanly,
remove the three variables from `api` first, wait until active huddles drain to
zero via the sweep, then remove them from `notifier`. Running LiveKit inside
Railway over TCP only is the secondary, unmeasured fallback (ADR-0122 D-H16).

## Phone push

Dawn-operated APNs (the App Store app) needs three keys on the self-host
server. The server never holds Apple's `.p8`. Generate the identity with
`scripts/push_relay_keygen.sh`, give Dawn the server id plus the public
key, and set:

| key | where |
|---|---|
| `PUSH_RELAY_URL` | Dawn's `/v1/push` |
| `PUSH_RELAY_SERVER_ID` | the id Dawn registered |
| `MOMO_RELAY_SIGNING_KEY_HOST_PATH` | host path of the Ed25519 private key |

Own Apple account / own app build uses the same image with
`infra/rust/docker-compose.push.yml` (`command: ["push-relay"]`) and a
mounted `.p8`. Local stub never contacts Apple and refuses to boot without
`MOMO_APNS_ALLOW_STUB=1`. Contract: [docs/PUSH_RELAY_RUNBOOK.md](PUSH_RELAY_RUNBOOK.md).

`scripts/oort doctor` treats the overlay as configured when compose lists
`push-relay`/`notifier` or the overlay keys are set; pending `push_candidate`
rows then fail the outbox check. Without that overlay they are **info**
(count only), not fail.

## GitHub notifications (ADR-0205)

The instance can receive GitHub PR / issue / check events into channels. It
does so with **one GitHub App that this instance owns** (not a person's token).
The operator (`PLATFORM_ADMIN_EMAILS`) registers the App from oort's manifest
flow once; the server seals the App's private key and webhook secret in the
database. This slice stores and seals the credential; receiving events and
channel subscriptions arrive in follow-up slices.

**Requirements**

- A **public HTTPS address** that reaches the api (see "Open on a public
  origin"), written as **`MOMO_PUBLIC_BASE_URL=https://<host>`** — the api reads
  that variable to tell GitHub where to call back, and answers 409
  `public_address_required` to "create the GitHub app" while it is unset or not
  absolute https. GitHub only delivers webhooks to a public HTTPS URL, so a
  loopback / NAT-only install cannot receive them. `scripts/oort doctor`
  says so: 「공개 주소가 없어 GitHub 알림을 받을 수 없어요」 (info, not a failure).
- `GITHUB_APP_MASTER_KEY` — a dedicated sealing key (domain
  `momo.github_app.key.v1`). The generator writes it for new installs and
  `scripts/oort upgrade` backfills it (add-only, never overwrites a value you
  set, never printed). It is **optional**: when it is empty only the GitHub
  surface answers 503 and every other route is unaffected. It must differ from
  `JWT_HMAC` and both webhook master keys or api refuses to boot. Reusing the
  model master disables model calls. Only api and agent-worker receive the GitHub key.

**Permissions the App asks for** (exactly five lines, ADR-0205 amendment
2026-12-10): `metadata`, `issues` and `checks` **read**; `contents` and
`pull_requests` **write** — `contents: write` to make a branch and commit to it,
`pull_requests: write` to open a pull request (signal flow, ADR-0235). Nothing
else is asked for: no `workflows`, `administration`, `secrets`, `actions`,
`deployments` or issue writes. Install it on **"Only select repositories"**
rather than "All repositories": both writes are visible to the account owner at
install time, and a narrow install bounds what a leaked credential can reach.

**Raising an App registered before this change.** GitHub reads the manifest
only once, when the App is registered, so updating oort does **not** raise the
permissions of an App you already have. Two steps, both on GitHub:

1. The App's owner opens the App's settings → "Permissions & events" and sets
   **Contents** and **Pull requests** to **Read and write** (leave every other
   permission as it is), then saves.
2. The owner of each account the App is installed on accepts the new
   permissions (GitHub emails them a review request).

Until step 2 GitHub keeps the old read grant: notifications keep arriving, and
oort records the installation as "not yet" (`writePermissionsAccepted: false`
in `GET /v1/workspaces/{ws}/github`). When GitHub sends the signed
`installation.new_permissions_accepted` event whose permissions show both
writes, oort records it as accepted. **To lower them again**, set Contents and
Pull requests back to "Read-only" in the App's settings — a reduction applies
to every installation immediately, with no acceptance step.

**Events during downtime are lost (phase 1).** GitHub does not redeliver a
failed delivery automatically. While the server is down, events are dropped;
re-fetching missed deliveries is a phase-2 feature.

**Rotating `GITHUB_APP_MASTER_KEY`.** Rotation means re-sealing the stored
credential: open it with the old key, seal it with the new key, in one
transaction (ADR-0205 D7). The re-seal command is **not implemented in this
slice** — until it ships, rotate by replacing the key and re-registering the
App (the previously sealed credential becomes unreadable and must be entered
again). Never rotate by editing the value alone and expecting old rows to open.

**If the key and a database dump leak together**, the holder can read PR /
issue / check data **and code** (`contents`) of every installed repository,
and — on installations that accepted the write grant — **write** to them as
well (branches, commits, pull requests; a default branch is protected only by
its branch protection).
Respond in this order:

1. On GitHub, delete the App's private key and replace the webhook secret.
2. In oort, set a new `GITHUB_APP_MASTER_KEY`, restart the api and enter the
   new credential (re-seal).
3. If needed, delete the App on GitHub and register it again.

Installing on selected repositories only keeps step 1's blast radius small.

## Scheduled messages (ADR-0208)

A member can schedule a message for later; the **server** sends it at that time
even when none of their devices is on. The sender is a tick inside the `api`
process (one more loop beside the web server, on its own two database
connections, as the same `momo_app` role the requests use), so there is no extra
service to run and no extra credential. Several `api` replicas are safe: a row
is locked while it is sent, and every send goes through the same function a
normal message does, so a scheduled `@agent` mention starts the same run it
would have started live.

Every key is optional. Put the ones you want in `infra/rust/local.secrets.env`:

| key | default | meaning |
|---|---|---|
| `MOMO_SCHEDULER_ENABLED` | on | Unset, blank, `1`, `true`, `on` or `yes` keeps it on; any other value (use `0`) turns it off. Off is **visible**: creating, editing or sending-now a schedule answers 503 `scheduler_disabled`, so nothing is accepted that will not be sent. Listing and deleting still work. |
| `MOMO_SCHEDULER_TICK_MS` | 5000 | How often the tick looks for due schedules (at least 1000). A schedule goes out within about 30 seconds of its time; that is a target, not a promise. |
| `MOMO_SCHEDULER_BATCH` | 100 | Due schedules taken per look (1 to 200). One workspace never takes more than 25 of them, so a busy tenant cannot starve another. |
| `MOMO_SCHEDULER_GRACE_SECONDS` | 3600 | How late a schedule may still go out after its time (a rolling restart, a short outage): 300 to 86400. Past it the schedule is **not** sent; it is closed as failed (`missed`, or `send_error` when an attempt was made) and its author chooses to send it now, set a new time, or delete it. |

What an operator should know:

- **Restart the api to change a key.** The values are read at boot.
- **A schedule is the author's.** Its text is readable by the author only, not by
  workspace owners or admins, and is erased when the schedule is sent or
  cancelled. Sent and cancelled rows are kept as body-less records for 7 days,
  failed ones (with their text, so the author can re-send) for 30.
- **A sign-in that ends holds what it armed.** After a password change or reset,
  a suspension, a device unlink or a refresh-token reuse that ends the sign-in
  (every sign-in's by default; only a password sign-in's stops with
  `MOMO_REFRESH_REUSE_SWEEP_ALL_SESSIONS=false`, a linked phone's never does),
  the schedules that sign-in wrote
  are held as failed (`sessions_ended`) instead of going out; their author reads
  them and re-arms or sends them. A plain logout holds nothing.
  Removing a member or a member leaving cancels their schedules.
- **`oort doctor` checks it.** `stack.scheduler` fails (major) when a schedule is
  more than 5 minutes past its time and still pending — the tick is not running
  or cannot close it — and says so when the schedule is past the grace window.
  It reports **info** for schedules the server missed in the last 24 hours. It
  counts across workspaces, so it needs the owner connection (`MIGRATE_DATABASE_URL`
  on a platform install); a connection that cannot skip row-level security is
  reported as unknown, never as a pass.
- **Push is not part of this slice.** A schedule that fails shows up in the app
  (list, banner, sidebar badge) the next time it is open; a push for it is a
  separate decision (ADR-0208 D8).

## Work-item handoff notifications (ADR-0222 F1 · ADR-0229 D3)

`MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED` is **off by default** (only exact
lowercase `true` turns it on; restart the `api` after changing
`infra/rust/local.secrets.env`).

- **Departures while the switch is off are not backfilled:** open work items
  whose assignee left or was removed while the switch was off do **not** get a
  pending handoff when you turn the switch on later.
- Turning the switch off stops new departure handoff dispatches while keeping
  pending handoffs created before it was turned off readable and reassignable.

## Work items made from agent runs (ADR-0222 증보 2026-12-22 K7)

`MOMO_WORK_ITEM_FROM_RUN_ENABLED` is **off by default** (only exact lowercase
`true` turns it on; restart the `api` after changing
`infra/rust/local.secrets.env`). With it on, a call a person makes in the app
becomes a work item once the agent asks something, names a step or hands in a
result, and the item's state follows its runs.

- **What happened while the switch was off is not backfilled.** Only a new
  signal after it is on makes an item.
- Turning it off stops making, joining and following. Items that already exist
  stay, and their titles keep following an edited or deleted message.
- `oort doctor` checks two things: `env.bool.work_item_from_run` (a value that is
  not exactly `true` stays off) and `stack.work_item_follow` (how many runs the
  `api` gave up on after five tries; they block nothing else).

## Running tools in projects (ADR-0250)

`PROJECT_PANES_ENABLED` defaults to `false`. All inventory, stop and host routes return 404 while disabled.
Apply migrations through 354 and reapply the runtime role file. Update all API replicas and workd. Check that `MOMO_PROJECTS_ENABLED=true` and keep the same `MOMO_INSTANCE_ID` for device signatures.
Set `PROJECT_PANES_ENABLED=true` on all API replicas only after testing actual process exit on the desktop and confirming the same run on both screens.
Before enabling, verify that the app sends periodic live reports and withdraws the old registration before moving, hiding or sharing a terminal. Withdrawal clears the name, alias and activity and cancels pending stops. It leaves the process running.
Use the server's remaining time (`expiresInMs`) for stops. After expiry, a live report clears the pending stop. Only confirmed exit ends a run.
Offline commands are never queued. To disable, stop registration and polling in the app, wait 30 seconds and switch the feature off. Keep a server version that enforces personal project ownership.

## Stop · wipe

The argument bundle from step 3 is long, so from here it is written as one
function. From the repo root, paste **only the one line for the mode you
chose** (it is a function, not a variable, on purpose — zsh does not split
variables into words):

```sh
# Shared by both modes — env MOMO_SELF_HOST_MODE picks the canonical file set.
oort() { scripts/self_host_env.sh --compose "$@"; }
```

```sh
# Stop (data stays)
oort down

# Bring it back
oort up -d --wait

# See what happened
oort logs api
oort logs migrate

# Wipe the data too — messages, accounts, and the volume go. This cannot be undone.
oort down -v
```

After a `down -v` wipe, to start over, also delete
`infra/rust/local.secrets.env` and walk from step 2 again (a new DB matches
new secrets). Do not try to wipe another checkout's stack with this tree's
`--compose down -v` — a live other checkout using the same project/volume
is refused ([two checkouts](#using-two-checkouts-at-once)).

## Monitoring

`GET /metrics` gives Prometheus text from the api process alone (worker numbers come from the heartbeat table each worker writes; no worker opens a port). It is off by default: set `OORT_METRICS_ENABLED=true` **and** `OORT_STATUS_TOKEN` (32+ random bytes, distinct from every other key) in the api's env — the switch without the token refuses to boot. Scrape it over the private network (the compose network, or `api.railway.internal:8080` on Railway), sending the token in the `X-Oort-Status-Token` header (Prometheus: `http_headers` in the scrape config); without it, with a wrong one, or with any `Authorization` header the answer is 401, and repeated failures from one address get 429. Every edge Caddyfile answers `/metrics` with an explicit 403, so it is never reachable from the public origin. Labels are a closed list (`service` · `kind` · `route_group` · `status_class` · `version` and the reserved `format` · `result` · `reason` · `stage`) and never carry a workspace, channel, member or address id. For log shippers, `LOG_FORMAT=json` writes one JSON object per log line (unset keeps the text format; an unreadable value keeps the text format and says so in one line); secrets are hidden the same way in both. `LOG_FORMAT` applies to the api process only (the workers keep the text format). `http_headers` in a Prometheus scrape config needs Prometheus 2.52 or newer; on an older one, put the token through a proxy that adds the header.

### How often the app was used and went down

Off by default. With `MOMO_APP_RUNS=true` (exactly that word) in the api's env, the phone and Mac apps signed in to this server may send counts of a day: how often the app was used and how often it went down, per version. Nothing else is sent, who sent it is not stored, and nothing goes to anyone but you ([ADR-0238](adr/0238-app-run-and-crash-counts.md)). To read them, set `OORT_STATUS_ENABLED=true` and `OORT_STATUS_TOKEN` as well, then ask for one finished UTC week, Monday to Sunday (any other period is 400):

```bash
printf 'X-Oort-Status-Token: %s\n' "$OORT_STATUS_TOKEN" \
  | curl -fsS -H @- "https://<your-server>/v1/status/app-runs?from=2027-01-04&to=2027-01-10"
```

A row whose version is `other` holds what was over the day's limit of new versions. Weeks leave whole once they ended more than 90 days ago, with the switch off too. The table for two weeks in a row is in [docs/cicd/07](cicd/07-crash-analytics-spec.md), section 4.

### Where people reach you about a report

People report a message or a member to the owners and administrators of their workspace, never to you. Two cases are left over: nobody there may see the report (the only owner is the one reported), or nobody has looked at it for a day. Then the app shows the person who reported your address, if you set one: `MOMO_OPERATOR_CONTACT_URL` in the api's env, an `https://` page or a `mailto:` address. Anything else refuses to boot. Left empty, the app says that this server has no address ([ADR-0241](adr/0241-report-block-and-moderation.md)).

### Installation alerts setup and monitoring conditions

Installation alerts run inside `webhook-sender` via an independent monitor loop (`observe_and_send_until`) that gathers health observations on each tick and calls the direct sender (`send_installation_alert_until`) to POST to a single operator URL only when an alert opens or recovers (ADR-0234 D4 · H7 · P4).

- **Off by default and 0 calls when URL is missing.** `MOMO_INSTALLATION_ALERT_ENABLED` defaults to off (`false`) and turns on only for exact lowercase `true` with no extra whitespace (`True`, `1`, `yes`, and blanks stay off). While the switch is off or `MOMO_INSTALLATION_ALERT_URL` is unset or blank, both private status polling and alert delivery make **0 calls** (and 0 audit rows).
- **Configuring a single operator destination.** Set `MOMO_INSTALLATION_ALERT_ENABLED=true`, one destination URL (`MOMO_INSTALLATION_ALERT_URL`), and the payload format (`MOMO_INSTALLATION_ALERT_FORMAT`: `oort` default, `slack`, or `discord`; any other value refuses to boot) in the `webhook-sender` process environment and restart `webhook-sender`. The base `infra/rust/docker-compose.rust.yml` does not yet pass these variables to `webhook-sender`, so on Compose supply them via a separate override or service environment injection. Regardless of `allow_development_http`, only public `https://` URLs are allowed (plain HTTP, loopback/private IPs, private DNS answers, 3xx redirects, and proxies are rejected; each POST pins the vetted IP). `slack` accepts only `https://hooks.slack.com/services/<workspace>/<bot>/<path>` and `discord` accepts only `https://discord.com/api/webhooks/<id>/<path>` (or `/api/v<n>/webhooks/...`, no explicit port or query).
- **Optional private status polling conditions.** Private-network polling of `GET /v1/status` activates only when alerts are active **and** both `MOMO_INSTALLATION_ALERT_STATUS_URL` and `MOMO_INSTALLATION_ALERT_STATUS_TOKEN` are non-empty. It sends `X-Oort-Status-Token` with proxies and redirects disabled (`MOMO_INSTALLATION_ALERT_STATUS_TIMEOUT_MS` defaults to 5000 ms, floor 1 ms), reading only `components.scheduler.status` and `components.storage.status` from HTTP `200` or `503` responses (`degraded`/`down` = abnormal; `ok`/`inactive` = normal). If either variable is missing, status polling stays off, both kinds remain `Unknown`, and monitoring continues on the 5 database-backed kinds alone.
- **Why monitoring continues when normal delivery is blocked.** The monitor loop (`observe_and_send_until`) runs in a task separate from the normal webhook delivery drain every `MOMO_INSTALLATION_ALERT_POLL_INTERVAL_SECONDS` (default 30 s, floor 1 s) and never reads from or writes to the normal delivery queue (`webhook_delivery` / `outbox`). Worker heartbeats for `relay`, `webhook-sender`, `notifier`, and `agent-worker` (stale over 90 s or missing, pending lag ≥ 60 s for the three non-notifier workers, or `recent_failure_count > 0` for `notifier`) and migration count mismatch (`MOMO_MIGRATIONS_DIR` or `/opt/momo/migrations` file count vs. `schema_migrations` row count) are queried straight from Postgres so monitoring keeps running even while `api` is down, and alerts POST directly through `send_installation_alert_until`. Exclude workers this installation does not run via `OORT_STATUS_DISABLED_WORKERS` (comma list of `webhook-sender`, `notifier`, `agent-worker`; `relay` or any unknown name refuses to boot). Because the loop lives in `webhook-sender`, pair it with pull-based `GET /v1/status` to catch a dead sender process.

```text
# Example webhook-sender process environment (replace placeholders; never commit real secrets)
MOMO_INSTALLATION_ALERT_ENABLED=true
MOMO_INSTALLATION_ALERT_URL=https://alerts.example.invalid/oort-alerts
MOMO_INSTALLATION_ALERT_FORMAT=oort
MOMO_INSTALLATION_ALERT_STATUS_URL=http://api:8080/v1/status
MOMO_INSTALLATION_ALERT_STATUS_TOKEN=<OORT_STATUS_TOKEN>
MOMO_INSTALLATION_ALERT_STATUS_TIMEOUT_MS=5000
MOMO_INSTALLATION_ALERT_POLL_INTERVAL_SECONDS=30
OORT_STATUS_DISABLED_WORKERS=notifier
```

### Firing vs. recovery alerts

`observe_and_send_until` tracks 7 closed alert pairs (14 events) independently: `system.relay.lagging` / `.recovered`, `system.webhook_sender.stalled` / `.recovered`, `system.push.failing` / `.recovered`, `system.agent_worker.stalled` / `.recovered`, `system.scheduler.overdue` / `.recovered`, `system.storage.failing` / `.recovered`, and `system.database.migration_mismatch` / `.recovered` (workspace events such as `system.signal.paused` are not part of installation alerts). Each alert sends `{"kind":"<event>","status":"firing"|"recovered"}` formatted as `oort`, `slack`, or `discord`. The anti-flap sustain window is **120 seconds (2 minutes)**.

1. **Example 1 — Recovery at 119 s:** An abnormal state observed at `0 s` and still abnormal at `119 s` returns to normal at `119 s`. Because duration stayed under 120 s, **0 firing alerts and 0 recovery alerts** are sent and the window resets.
2. **Example 2 — Sustained for 2 minutes (120 s):** An abnormal state starting at `0 s` and still abnormal at `120 s` emits **1 firing alert** (`status: "firing"`, e.g. `system.relay.lagging`).
3. **Example 3 — Re-observation while still abnormal:** Repeated abnormal readings after firing (e.g. at `121 s` or `300 s`) or failed observations (`Unknown` from status/DB read errors) emit **0 additional alerts** (a fired alert never repeats until recovery, and `Unknown` neither closes an open alert nor resets a pending sustain window).
4. **Example 4 — Recovery:** On the first normal observation after an alert has fired, **1 recovery alert** (`status: "recovered"`, e.g. `system.relay.recovered`) is sent. Subsequent normal ticks send 0 alerts, and a later abnormal episode must last a fresh 2-minute window before firing again.

### Turning off, retries on failure, and URL redaction

- **Turning off.** Unset `MOMO_INSTALLATION_ALERT_ENABLED`, set it to `false` (any value other than exact `true`), or clear `MOMO_INSTALLATION_ALERT_URL`, then restart `webhook-sender` to drop status polling and alert sends to 0 calls. On `SIGTERM`/`SIGINT`, `webhook-sender` cancels any in-flight status probe, blocks new alert sends and remaining retries (including retry sleeps), and lets at most one already-started HTTP POST finish and record its outcome before exit (a signal during URL/DNS vetting produces 0 HTTP requests and 0 audit rows).
- **Retries on failure.** `send_installation_alert_until` tries once plus up to **2 retries (3 attempts total)** with a **1-second** delay between retries and per-request timeout `WEBHOOK_SENDER_TIMEOUT_MS` (default 5000 ms). Only `5xx` server failures, `429` rate limits, and transient network/timeout errors are retried. URL/format/private-IP vetting failures (0 HTTP calls), permanent `4xx` responses, and `3xx` redirects (stopped after 1 attempt) fail immediately without retry. The final outcome (`sent` or `failed`) is recorded as `(event, result)` in `installation_alert_audit`; failed alerts are never queued into the normal delivery queue.
- **URL redaction.** `MOMO_INSTALLATION_ALERT_URL`, `MOMO_INSTALLATION_ALERT_STATUS_URL`, and `MOMO_INSTALLATION_ALERT_STATUS_TOKEN` are omitted from `Debug` output and logs on `SenderConfig`, `AlertMonitor`, and `StatusProbe`, and the status token header is marked sensitive. Send logs (`event`, `format`, `result`), status-probe failure warnings (closed failure codes `Request`, `Timeout`, `HttpStatus`, `Body`), `installation_alert_audit` rows (`id`, `event`, `result`, `recorded_at`), and alert payloads never include raw alert URLs, tokens, upstream response/error text, or workspace/channel/member IDs.

## When stuck

| Symptom | Cause and action |
|---|---|
| Judge first whether the install is stuck | `scripts/oort doctor` (`--json` if you need it). Tools, env, and stack as one verdict. If the stack is not up yet those checks skip and only the env side is judged. |
| Day-2: is this stack healthy, current, behind? | `scripts/oort status` (`--json` if you need it). Same exit codes as doctor, plus image digest vs `releases/latest.json`. |
| Day-2: read service logs without leaking secrets | `scripts/oort logs` `[service] [--since 10m] [--follow]`. Env secret keys, Bearer tokens, and postgres URL passwords are `***`. |
| Day-2: replace the image (Update / new digest) | `scripts/oort upgrade` (`--to <image ref pinned by its list digest, read from releases/latest.json>` or `--manifest URL` or `--local-build`). Backs up first, refuses missing env/volumes. Before `compose build`/`pull` it backfills missing managed keys (`NOTIFIER_POSTGRES_PASSWORD`, `NOTIFIER_DATABASE_URL`) without rewriting existing values — a v0.1.5 (41-key) env upgrades without hand-edits. Local-build rebuilds (`compose build`, not `pull`) then `up -d --wait`; digest mode still `pull` then `up -d`. Restarts this project's edges (`web`, `caddy`) whose Caddyfile changed. Waits for `IDEMPOTENCY_OK`, then doctor PASS. On failure prints a rollback that is not the failed command (local-build: previous-commit checkout or `scripts/oort restore <dump>`); never auto-rolls back; never `down -v`. |
| Day-2: take or restore a dump | `scripts/oort backup` (`--out DIR`) and `scripts/oort restore <dump>`. Restore refuses a non-empty stack. If `momo_app`/`momo_relay`/`momo_worker` are absent it runs the stack's `runtime-roles` one-shot first, then `scripts/self_host_pg_restore.sh`. |
| Day-2: invite a human or issue an agent bearer | `scripts/oort member invite` and `scripts/oort member credential --agent <handle>`. The invite code and agent token print once. `invite` also prints the whole address to send (`link=`, see [The invite page](#the-invite-page-join)). An invite that brings an admin in (`--role admin`) needs the owner's token and stands for one person, 7 days at most. |
| Step 3 fails with `port is already allocated` | Something grabbed that port after step 2. `down`, change `MOMO_WEB_PORT` in `local.secrets.env`, `up` again. |
| Bind mount fails (`Caddyfile.local`: not a directory) or the clone is outside the Docker VM share | Docker Desktop / Colima often does not share `/tmp` (and other non-home paths) with the VM. Clone under the home directory (`~/oort`), matching [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.1. |
| Sign-in says `invalid credentials` | Use the values step 2 told you (`grep MOMO_INITIAL_OWNER infra/rust/local.secrets.env`). To change the password, the rotate command below. |
| The screen comes up but messages do not arrive in realtime | Check outbox first (query below). `broadcast \| done` means the server side is finished; look at the browser (`oort logs api`). `pending`/`failed` is relay (`oort logs relay`). |
| Settings → AI link is **403** | This instance has no listed operator. `grep PLATFORM_ADMIN_EMAILS infra/rust/local.secrets.env` — if the line is missing, re-run `scripts/self_host_env.sh --local-build` (or the mode you chose) and it appends only that line. Then restart api with `oort up -d`. [§5](#5-make-an-agent-answer-ai-link). |
| Settings → AI link is **503** | Check the original worker file, its permissions and the internal authentication key, then run `oort up -d`. |
| `api` or `agent-worker` refuses to boot on `MOMO_INSTANCE_ID` / `MODEL_VAULT_*` | Trailing newlines (`\r`/`\n`) or control characters in `MOMO_INSTANCE_ID`, `MODEL_VAULT_MASTER_KEY_REF`, or `MODEL_VAULT_WRAP_GENERATION` now stop boot instead of falling back to defaults; strip them (LF line endings, no control chars) and restart both services together. |
| You created an agent and it does not answer | You have not put the key in yet (§5), or the endpoint you put in does not respond. If the channel shows a 「응답하지 못했습니다」-style message, it is the latter (`oort logs agent-worker`). |
| `--compose up` refuses because another checkout uses the same project/volume | `down` on that checkout (leave the volume), or change this clone's `COMPOSE_PROJECT_NAME` and `DB_VOLUME_NAME` **together**. [Two checkouts](#using-two-checkouts-at-once). |
| After an upgrade, sign-in fails and the DB looks empty | The new env may be pointing at a volume that is not `oort-pgdata`. The data was not deleted — confirm `oort-pgdata` with `docker volume ls`, then adopt `DB_VOLUME_NAME=oort-pgdata` or recreate env with the default project name `oort`. |
| An ACME order appears (Let's Encrypt) | `OORT_SITE_ADDRESS` is someone else's host, not this one. The public template refuses to start if that key is unset. On local, do not name `caddy.override.yml`. |
| You want to start from scratch | `down -v` + `rm infra/rust/local.secrets.env` + from step 2. |

Query to see whether a message actually reached the rail (`broadcast | done`
is healthy):

```sh
oort exec postgres psql -U momo -d momo \
  -c "SELECT kind, status, count(*) FROM outbox GROUP BY 1,2;"
```

Relay does **not log** a successful publish (the happy path is quiet). So
the answer to 「did relay work」 is the query above, not the logs.

Password rotate (intentional change — every session is signed out):

```sh
MOMO_INITIAL_OWNER_EMAIL=owner@oort.local \
MOMO_INITIAL_OWNER_PASSWORD='<새 비밀번호>' \
  oort run --rm -e MOMO_INITIAL_OWNER_EMAIL -e MOMO_INITIAL_OWNER_PASSWORD migrate set-owner
```

Deeper (how to read migration logs, proving a round-trip with Centrifugo
history, the env-parity table, troubleshooting) lives in
[`infra/rust/README.md`](../infra/rust/README.md). This document is 「the
first time」; that document is 「everything after」.

## Tunnels and external exposure

This document's edge is loopback. When a remote client attaches through a
tunnel such as Tailscale or cloudflared, the symptom that login REST works
but only realtime dies is that the generator used to advertise the old
default `ws://localhost:<port>/connection/websocket` (ADR-0167). A new env
has `MOMO_CENTRIFUGO_WS_URL=same-origin`, so the login response derives
`wss://<public-host>/connection/websocket` from the request `Host`.

Idempotently add the public origin to the Centrifugo allowlist, then
restart the stack. The default localhost / 127.0.0.1 / tauri Origin stay.

```sh
scripts/self_host_env.sh --public-origin https://<공개호스트>
scripts/self_host_env.sh --compose up -d
```

Verify: login response `realtimeWebSocketUrl` ==
`wss://<공개호스트>/connection/websocket`. If an already-made env still
holds a loopback URL, change that one line to `same-origin`. Regenerating
the secrets file is forbidden.

## Open on a public origin

The edge on the path above is loopback (`Caddyfile.local`, `:80`, no ACME).
To attach TLS on a public host, **the same generator** derives the site
address and the CSP connect-src. The canon key names are
`oort_public_edge_env_keys` in `scripts/self_host_env.sh`
(`OORT_SITE_ADDRESS` · `OORT_CSP_CONNECT_SRC`). Do not type them by hand.

```sh
scripts/self_host_env.sh --public-origin https://<host>
```

The same call also updates the Centrifugo allowlist and the drive base URL
(existing rules). A wildcard origin (`https://*.example.test` and the like)
is refused (#1792). Run without `--public-origin` and the two keys are not
written — the local loopback path stays as-is.

Behind a reverse proxy, also set **`MOMO_PUBLIC_BASE_URL` to the absolute
https origin people actually open** (`https://<host>`, no trailing path).
The API reads it when it has to name this deployment to a person — the
one-time invite link an approval decision answers with (ADR-0186), the
address `scripts/oort member invite` prints and the picture on an invite's
card (ADR-0243). Unset, the link is built from that request's `Host` header,
which is correct when one site serves both the SPA and `/v1` and wrong when
it does not. A value that is not absolute https is **ignored** and the
server says so in one line at startup, rather than silently falling back.

Also make sure your reverse proxy strips any client-sent `X-Forwarded-For`
and forwards the real client IP as the first `X-Forwarded-For` hop. The API's
per-IP limits — including `POST /v1/auth/login`'s courtesy address axis
(30 failed logins per window, ADR-0227 D9) alongside `/v1/claim`, `/v1/join`,
and `/v1/auth/device-link/redeem` — key on `rate_limit::client_ip` (the first
`X-Forwarded-For` value, falling back to the socket peer). In any deployment
where every request arrives from one address (a proxy, tunnel, or load
balancer that drops or overwrites `X-Forwarded-For` with its own peer IP),
all callers share one bucket, so 30 failed logins from any caller lock out
password login for everyone during that window (passkeys and existing
sessions are unaffected). For Caddy behind an upstream edge, configure
`trusted_proxies` / `trusted_proxies_strict` and
`header_up X-Forwarded-For {client_ip}` (or pass the edge's real-client
header) and verify with the two-network Client-IP gate in
[`infra/railway/README.md`](../infra/railway/README.md#client-ip-the-per-ip-limits-and-what-feeds-them).
Whether to apply login's address axis only when a trusted proxy supplies the
client address is left as a separate decision (#6210).

The public overlay passes that env into the container. Empty env makes
compose/`caddy validate` fail. That is the actual ACME misfire block. Start
this overlay **only on a machine that holds DNS for that host**. Do not
name it on local. `--compose` cannot change the canonical file set, so on
the deploy host call compose directly for the public overlay. Keep
`local.override.yml` in the set: it carries the attachment archive the
generator turns on (`drive-init` and the `drive-archive` volume) and the
loopback `web` service that doctor `stack.compose_ps` requires. Without it
compose recreates the api with no archive volume and the api refuses to
boot (`MOMO_DRIVE_LOCAL_DIR could not be created or is not writable`,
restart loop — measured, #2609). This is the same three-file set
`infra/fly/entrypoint.sh` runs:

```sh
ENV_FILE=infra/rust/local.secrets.env
docker compose --env-file "$ENV_FILE" \
  -f infra/rust/docker-compose.rust.yml \
  -f infra/rust/local.override.yml \
  -f infra/rust/caddy.override.yml up -d
```

The public template is verified only with `caddy adapt` / `caddy validate`.
Do not bring containers up against a real host that is not a fixture host
and order ACME.

| | Local (this document's default) | Public origin |
|---|---|---|
| Edge | `local.override.yml` + `Caddyfile.local` (`:80`) | `caddy.override.yml` + `Caddyfile` (`{$OORT_SITE_ADDRESS}`), on top of `local.override.yml` (archive volume) |
| Address | `http://localhost:<port>` | Operator-declared `https://<host>` |
| CSP connect-src | loopback `ws://localhost:*` / `ws://127.0.0.1:*` | `OORT_CSP_CONNECT_SRC` derived by `--public-origin` |

## The invite page (`/join`)

An invite link is `https://<host>/join?code=<code>`. With the page switched on,
opening it shows which workspace the invite is for, with the ways into the apps
and the web; pasted into a messenger it shows an invite card
([ADR-0243](adr/0243-invite-page-card-and-qr.md)). Who invites and until when are
there only when the app that made the invite sent its language and time zone. An
invite made with `scripts/oort member invite` names the workspace alone. The page
is **off by default**.
Off, the same link opens the web app, which reads the code from the same
address, so links already sent keep working either way.

Turn it on in this order:

1. `scripts/oort upgrade`. The new route is in the edge's Caddyfile, so an edge
   that keeps running its old file keeps showing the web app. `upgrade` restarts
   the loopback edge (`web`) and the public one (`caddy`) of this project when
   their file changed. An edge it does not manage is yours to restart:

   | Edge | Command |
   |---|---|
   | started by hand (`docker compose … -f infra/rust/caddy.override.yml`, host network) | `docker compose -p <project> restart caddy` (or `web`) after updating the checkout |
   | Railway | redeploy the **caddy** service; its Caddyfile is inside that image |
   | your own proxy instead of these | hand `/join` and `/join/*` to the api, keep `Host`, send `X-Forwarded-Proto: https`, do not cache; when the api answers 404 or 5xx or not at all, show the web app |

2. `scripts/oort doctor`. `stack.join_page` and `public.join_page` say whether
   the edge hands `/join` to the api. Until the page answers that is an `info`
   line, not a failure, whether the switch is on or off.
3. Add `MOMO_JOIN_PAGE_ENABLED=true` to the env file and restart **api**
   (`scripts/self_host_env.sh --compose up -d`). Only the exact lowercase
   `true` turns it on.
4. `scripts/oort doctor` again: 「이 서버의 /join이 초대 페이지로 답해요」.

To turn it off, remove the line and restart **api**.

**Where a code can be left behind.** Whoever has the address can join until it
expires or is used up. The api and the four edges in this repository never write
the part after `/join` to a log, but two things around them can:

- **What stands in front of the edge** (a CDN, a load balancer, another proxy)
  may log whole addresses, `?code=…` included. Turn off or cut the query part
  for `/join`.
- **PostgreSQL statement logging** (`log_statement`,
  `log_min_duration_statement`) writes the values of a query, invite codes
  included. Both are off by default; if you turn one on, keep that log as you
  keep the database.

## Installation ID (`MOMO_INSTANCE_ID`)

`MOMO_INSTANCE_ID` names this installation. `api` and `agent-worker` read
the same value, and the model vault binds every new-format key it seals to it
(ADR-0228 D4). **Set it once and never change it.** With a different value the
keys sealed under the old one no longer open: the worker closes those calls
instead of falling back to the server's env key. The stored keys are not
rewritten, so the fix is to put the old value back on both `api` and
`agent-worker` and restart them; the keys open again. Restore it **before**
entering any key again: a key saved while the changed value was live is sealed
to that value and has to be entered once more after the restore. Only if the
old value is lost do the model keys have to be entered again.

- **Env file installs.** `scripts/self_host_env.sh` writes it once. On an
  existing env file (including `--ensure-managed-keys`, which `scripts/oort upgrade`
  runs) it only adds the line when it is missing and never rewrites a value
  that is already there. A missing line is filled from an exported
  `MOMO_INSTANCE_ID` if there is one, otherwise with a new random value.
- **Back it up, but apart from the dump.** `scripts/oort backup` dumps the database
  only. Keep a copy of the env file (`infra/rust/local.secrets.env`, mode
  0600) in a **separate place** (a secrets manager or another encrypted
  location), never in the same archive, folder or bucket as the dump: the
  env file holds the master keys, and one leaked dump would then carry the
  ciphertext and its keys together (ADR-0228 D4). A restore needs the same
  `MOMO_INSTANCE_ID` (and the same master keys) for the restored model keys to open.
- **Platforms (Railway and other T2) have no env file.** The platform output
  (`--platform railway`) prints a new random value for every generated secret
  that is not exported — `MOMO_INSTANCE_ID` and the master keys included. Never paste a
  fresh render over an existing project, and never write the output over your existing
  local copy of the secrets (the shell empties a `>` target before the script runs). Either export every value already in
  use before you run the generator again (copy them from the platform's
  variables screen; do not print them) and check that the output still carries
  them, or copy only the lines you are adding:

  ```bash
  export MOMO_INSTANCE_ID='<the value already in use>'   # and every other value in use (also RAILWAY_PUBLIC_DOMAIN and DATABASE_URL)
  umask 077; scripts/self_host_env.sh --platform railway --claim > ~/.momo-secrets/railway-oort.new.env
  ```

  Write to a **new** file name as above and compare it with the old copy
  before replacing it. To keep keys out of your shell history, load the
  values from a `0600` file instead of typing them (for example
  `set -a; . ~/.momo-secrets/railway-oort.env; set +a`).

- **Existing Railway deploys** from before the variable: create the shared
  variable `MOMO_INSTANCE_ID` first, then update the `api` and
  `agent-worker` services so both reference `${{shared.MOMO_INSTANCE_ID}}`
  ([`infra/railway/README.md`](../infra/railway/README.md)).

### Enabling and rolling back new-envelope writes (`MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED`)

`MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED` defaults to `false` and is enabled only on isolated verification installs (ADR-0228 D4, #7759). **Never roll back with an old binary or a DB dump alone**: an old binary cannot read format-2 rows whose `bearer_ciphertext` is `NULL`, and restoring a DB dump alone can resurrect keys revoked or suspended after the dump.

- **Pre-enable checks.** Confirm `MOMO_INSTANCE_ID` matches across `api` and `agent-worker`, `PROVIDER_LINK_MASTER_KEY` stays worker-only, `MODEL_VAULT_INTERNAL_AUTH_KEY` is distinct from all master keys, and the `momo_worker` unmigrated legacy inventory and revocation counts match with 0 quarantined rows.
- **Disable order and two rollback paths (automated coverage: isolated PG in-process compatibility tests with synthetic keys and mocked providers).**
  1. **Before the first new-format write:** reconcile the unmigrated inventory (primary, fallback, personal) and revocations to confirm 0 format-2 rows before rolling back to a prior reader release. Automated tests (`model_vault_seal_pg::envelope_write_enable_lock_revocation_and_two_rollbacks_7759`, `model_vault_envelope_pg::switch_off_two_restarts_preserve_legacy_three_kinds_and_rollback_reads_all_three`) verify inventory/revocation reconciliation on isolated PG and in-process compatibility by opening all three legacy ciphertexts with `open_bearer` and rebuilding `AgentWorker`/`ModelVaultConfig` under the same master.
  2. **After any new-format registration, replacement, or revocation:** set `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED=false` (or unset it) on `agent-worker` and restart, staying on the compatible release that understands both formats and latest revocations/suspensions. Automated in-process compatibility tests rebuild the switch-OFF worker and seal door in the same test process to verify that monotonic cutover state (`model_vault_cutover_state`) keeps new registrations and updates held (`503 model_vault_write_held`, 0 seals even after deleting all team keys, 0 concurrent `v2 -> v1` downgrades) while active v1/v2 reads continue and revoked keys send 0 times. **Actual release-binary swaps, OS process restarts, and Docker/production host cutover drills are not exercised by these tests (`runtime-unverified`) and remain a separate operational check.**

## Platforms

The same stack on a hosting platform. Tiers are ADR-0184 D1: **T1** runs
the compose canon on a VM you own (everything above applies, plus
[Open on a public origin](#open-on-a-public-origin)); **T2** is managed
containers + a PG plugin (image, edge and env derived from the canon;
`oort backup/restore/upgrade` and doctor `stack.*` wait for day-2 v2);
**T3** is edge only, never compute. The agent-driven recipe per row is
[`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §1 — including which steps are
human approval points (sign-up, billing, DNS delegation, OAuth consent).

Env derivation for every platform is **one generator flag reading one
table** — `platform_profiles` in `scripts/self_host_env.sh`. The
canonical key set (generator heredoc + `oort_public_edge_env_keys`, 43
keys) never grows except by an explicit role/URL key: a T1 row adds `MOMO_SELF_HOST_PLATFORM=<name>` outside
the heredoc, a T2 row prints the canonical set plus the same stamp
outside the heredoc (44 on stdout).

| `--platform` | Tier | Public origin from | Postgres | Keys set by hand | Output |
|---|---|---|---|---|---|
| `railway` (alias `--railway`) | T2 | `RAILWAY_PUBLIC_DOMAIN` | `DATABASE_URL` of the PG18 + pgvector image service, composed by hand (`infra/railway/README.md`) | the README's hand-mapped table (≥9; the generator's stderr names `CENT_API_URL` · `WORKER_DATABASE_URL` · `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS`) | KEY=value on stdout, no file, no `MOMO_HOSTED_DELIVERY_ENABLED`, stamp `MOMO_SELF_HOST_PLATFORM=railway` outside the heredoc |
| `fly` | T1 | `--public-origin https://<host>` (required) | compose `postgres` | none | `infra/rust/local.secrets.env` as the local path + `MOMO_SELF_HOST_PLATFORM=fly` |
| `aws-lightsail` | T1 | same | compose `postgres` | none | same, `MOMO_SELF_HOST_PLATFORM=aws-lightsail` |
| `gcp-vm` | T1 | same | compose `postgres` | none | same, `MOMO_SELF_HOST_PLATFORM=gcp-vm` |

An unknown name is refused. A T2 row refuses an image mode, `--compose`,
`--public-origin` and `--allow-local-provider`. A T1 row is created with an
image mode, or maintained alone with `--public-origin`; a different stamp
already in the file is refused (drop the volume and the env to switch).
Local, VPS and the Grok Bot VM have no row — they are the compose canon.
Cloudflare has no `--platform` row: it is T3 edge, never compute
(ADR-0184 D1). Do not put api, Postgres, or Centrifugo on Workers, Pages,
or Containers. After a T1 or T2 install already has doctor PASS, attach
DNS or a named tunnel in front of it — recipe
[`infra/cloudflare/README.md`](../infra/cloudflare/README.md) (SH-11d,
agent path [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.8). If the user
says “on Cloudflare”, pick a compute tier first.

### AWS Lightsail / EC2

T1 VM recipe: [`infra/aws/README.md`](../infra/aws/README.md). Canonical
compose on one Lightsail instance (EC2 is the same module,
`compute = "ec2"`). Extra disk at `/data`, Docker `data-root=/data/docker`,
firewall 22/80/443 only (Postgres 5432 stays private). Env:

```sh
scripts/self_host_env.sh --platform aws-lightsail --public-origin https://<host>
```

Human approval points (owner's account and bill): AWS login/SSO,
`terraform apply`, Budgets email, DNS A, `terraform destroy`. Gate:
`scripts/oort doctor --json`.

### Railway

Cloud install of the same stack: [`infra/railway/README.md`](../infra/railway/README.md).
Caddy is the public service (Railway TLS); api stays internal so
`/v1/centrifugo/*` stays an exclusive 403 (`infra/railway/Caddyfile.railway`).
Postgres is the compose PG18 + pgvector image as its own service with a
volume — the Railway Postgres template has no pgvector. LiveKit is not
included in the Railway stack; to enable voice huddles on Railway, point `api`
and `notifier` at an external UDP LiveKit host as described in
[Huddle on Railway](#huddle-on-railway-external-udp-media-server).

After you compose that service's `DATABASE_URL` (README) and the caddy
public hostname exists, the same generator prints Railway variables (no
file, no compose stack):

```sh
scripts/self_host_env.sh --platform railway --claim
```

`RAILWAY_PUBLIC_DOMAIN` and `DATABASE_URL` are required. `--claim` matches
`railway.json`, whose api variables carry `MOMO_BOOTSTRAP_CLAIM` rather than an
owner password; without it pre-deploy has the owner email and no password and
refuses to start (exit 2). For the password variant, generate without
`--claim` and on api replace `MOMO_BOOTSTRAP_CLAIM` with
`MOMO_INITIAL_OWNER_PASSWORD` = `${{shared.MOMO_INITIAL_OWNER_PASSWORD}}`. The output key set
is the generator heredoc plus `oort_public_edge_env_keys` — do not type
`OORT_SITE_ADDRESS` / `OORT_CSP_CONNECT_SRC` by hand. Local provider opt-in
(`--allow-local-provider`) is for local installs only; this template does
not carry those keys. Gate:
`scripts/oort doctor --json` (`public.healthz` · `public.websocket`), plus the
README's by-hand checks: the sign-in `realtimeWebSocketUrl` is `wss://` and a
QR device link carries `https://`. The README's client-IP gate must PASS before
the claim link is shared or anyone is invited.

### Fly.io

T1. One Machine + one volume runs the compose canon:
[`infra/fly/README.md`](../infra/fly/README.md). TLS passthrough on 443
lets Caddy inside the VM use `caddy.override.yml` + `Caddyfile` (no new
Caddyfile). Env is `scripts/self_host_env.sh --platform fly --public-origin https://<host>`
written on the volume only. Live `flyctl` deploy is the owner's login
(human approval: `fly auth login`, billing, optional DNS, `fly apps destroy`).

| 레포 경로 | 서버 위 이름 | 역할 |
|---|---|---|
| `scripts/verify_public_edge_centrifugo_boundary.sh` | `/opt/momo/scripts/` | 공개 403 · private API 인증 단계 · `CENT_PROXY_SECRET` SHA-256 동일성의 **읽기 전용** 배포 증거 |

## 시크릿 회전 — 웹훅 마스터키 (ADR-0004 증보 4)

웹훅 자격증명은 저장되지 않는다. DB에는 43자 **참조**만 있고, 실제 secret은 요청마다
`HMAC(마스터키, 도메인 || 참조)`로 다시 계산된다. 그래서 마스터키를 바꾸는 것은
「키를 바꾸는 일」이 아니라 **그 방향으로 발급한 secret 전부를 한 번에 무효화하는
일**이다. 키는 방향마다 하나씩 두 개다.

| env | 파생하는 것 | 바꾸면 깨지는 것 |
|---|---|---|
| `WEBHOOK_INGRESS_MASTER_KEY` | 인바운드 native ingress secret (`momo_whsec_v1.*`) | 외부 시스템이 우리에게 보내는 서명 — 설치 전원이 401 |
| `OUTBOUND_WEBHOOK_MASTER_KEY` | 아웃바운드 이벤트구독·doorbell secret (`momo_evtsec_v1.*`) | 우리가 구독자에게 보내는 서명 — 구독자 전원이 검증 실패 |

Slack 호환 `/hooks/<token>` URL은 파생이 아니라 **토큰 자체가 자격증명**이고 해시로
저장되므로 이 회전의 영향을 받지 않는다.

### 업그레이드 직후 상태: 두 값이 JWT_HMAC과 같다

#2066 이전 설치는 두 secret을 모두 `JWT_HMAC`에서 파생했다. `scripts/oort upgrade`
(내부적으로 `scripts/self_host_env.sh --ensure-managed-keys`)는 **지금 쓰이는 값의
복사**를 두 키에 넣는다. 파생 입력이 바이트 동일하므로 **재발급은 0건**이고, 그
순간부터 세 키는 독립 변수다 — 다음 `JWT_HMAC` 회전은 webhook secret을 건드리지
않는다. 이것이 이 티켓의 전부다.

이 상태에서 `scripts/oort doctor`는 경고 한 줄을 남긴다(판정은 PASS, 종료코드 0):

```
info   minor    env.webhook_master_keys   webhook 마스터키가 JWT 시크릿과 같다 — 회전 권고
```

경고는 「지금 고장났다」가 아니라 「아직 JWT와 같은 값이라 회전 이득을 다 못 받았다」는
뜻이다. 아래 절차로 닫을 수 있고, 닫지 않아도 기동·서명 모두 정상이다.

키를 지운 채로는 api가 **기동하지 않는다**(폴백 삭제, fail-closed). 손으로 env를 비운
경우의 복구도 같은 명령이다:

```bash
scripts/oort upgrade            # 또는 scripts/self_host_env.sh --ensure-managed-keys
```

### #2066 이전에 `OUTBOUND_WEBHOOK_MASTER_KEY`를 손으로 넣어 둔 설치

이 코호트는 **이미 어긋나 있었다**. #2066 이전 compose는 그 키를 api에 전달하지
않았으므로, api는 `JWT_HMAC`으로 아웃바운드 secret을 파생해 구독자에게 보여주고
`webhook-sender`는 운영자가 넣은 키로 서명했다 — 검증은 처음부터 실패하고 있었다.
#2066 이후 api가 같은 키를 읽으므로 **신규 발급은 sender와 일치한다**. 이 PR이 새로
무효화하는 secret은 없지만, 어긋난 채로 발급됐던 **기존 이벤트구독·doorbell secret은
재발급해야 한다**(아래 회전 절차 5단계의 아웃바운드 항목과 같은 조작). 인바운드
native secret은 양쪽 다 `JWT_HMAC` 파생이었으므로 영향이 없다.

### 플랫폼(T2: Railway 등)에는 env 파일이 없다

백필은 env 파일 위의 조작이므로 T2에는 그대로 적용되지 않는다. `scripts/oort upgrade`도
T2에서는 digest 교체 안내만 하고 키를 건드리지 않는다. 그래서 T2의 이행 창은
**생성기를 다시 돌릴 때 현재 값을 손에 쥐고 있는가**로 갈린다.

```bash
# 플랫폼 변수 화면에서 현재 JWT_HMAC 값을 복사해 온다(출력하지 않는다).
export JWT_HMAC='<지금 쓰이는 값>'
scripts/self_host_env.sh --platform railway > railway.env   # alias --railway
```

`JWT_HMAC`이 이렇게 주어지고 두 웹훅 키가 없으면 생성기는 두 키를 **그 값의 명시
복사**로 내고(재발급 0), stderr에 이행 복사를 했다고 한 줄 알린다(값은 출력하지 않는다).
`JWT_HMAC` 없이 돌리면 새 설치로 보고 두 키를 **새 난수**로 만든다 — 그 출력을 기존
설치에 붙이면 발급된 native ingress·이벤트구독·doorbell secret이 **전부 무효**가 된다.
이미 회전해 둔 키를 export해 두면 그 값이 그대로 유지된다.

플랫폼 변수를 직접 편집한다면 같은 결과를 손으로 만들 수 있다: `WEBHOOK_INGRESS_MASTER_KEY`와
`OUTBOUND_WEBHOOK_MASTER_KEY`를 **현재 `JWT_HMAC`과 같은 값**으로 추가하면 된다.
`OUTBOUND_WEBHOOK_MASTER_KEY`는 `api`와 `webhook-sender` **두 서비스 모두**에 같은 값으로
들어가야 한다(Railway는 compose 렌더링이 아니라 서비스별 변수 주입이고, sender의
`JWT_HMAC` 폴백은 #2066에서 삭제됐다 — `infra/railway/railway.json`의
`services.webhook-sender.variablesFromGenerator`).

### 회전 절차 (방향 하나씩)

무중단 이중 키 기간은 없다. 회전한 방향의 발급 secret은 즉시 전부 무효가 되므로,
**재발급까지가 한 창**이다.

1. 회전할 방향을 고른다. 두 키를 동시에 바꾸지 않는다 — 실패했을 때 어느 방향이
   깨졌는지 구분할 수 없게 된다.
2. 새 값을 만들어 env 파일에 넣는다. 값은 stdout에 내지 않는다.

   ```bash
   set +x
   python3 - <<'PY'
   import os, pathlib, re, secrets
   key = "OUTBOUND_WEBHOOK_MASTER_KEY"      # 또는 WEBHOOK_INGRESS_MASTER_KEY
   path = pathlib.Path("infra/rust/local.secrets.env")
   text = path.read_text(encoding="utf-8")
   assert re.search(rf"(?m)^{key}=", text), f"{key} 줄이 없다 — 먼저 oort upgrade"
   tmp = path.with_name(path.name + ".rotate")
   tmp.write_text(re.sub(rf"(?m)^{key}=.*$", f"{key}={secrets.token_hex(24)}", text),
                  encoding="utf-8")
   os.chmod(tmp, 0o600)
   tmp.replace(path)
   print(f"{key} rotated (value not printed)")
   PY
   ```

3. 두 키가 **서로 같으면 api는 기동을 거부한다**(두 방향의 폭발 반경을 한 값으로
   합치는 회전은 사고다). 새 값이 다른 키·`JWT_HMAC`·`PROVIDER_LINK_MASTER_KEY`와
   겹치지 않는지 확인한다.
4. 재시작한다. 아웃바운드 키는 `api`와 `webhook-sender`가 **같은 값**을 들어야 한다
   — api가 한 번 노출한 secret으로 sender가 서명하기 때문이다.

   ```bash
   ENV_FILE=infra/rust/local.secrets.env
   docker compose --env-file "$ENV_FILE" \
     -f infra/rust/docker-compose.rust.yml up -d --wait api webhook-sender
   scripts/oort doctor
   ```

5. **그 방향의 자격증명을 전부 재발급한다.** 이 단계를 건너뛰면 조용히 깨진 채로
   남는다.
   - 인바운드: 설치마다 `POST /v1/workspaces/{ws}/webhooks/{installation}/rotate` → 새 secret을
     한 번만 보여주므로 그 자리에서 발신 측에 옮긴다.
   - 아웃바운드: 이벤트구독을 지우고 다시 만든다(`POST …/event-subscriptions`).
     doorbell을 쓰면 재등록한다.
6. `scripts/oort doctor`가 `env.webhook_master_keys`를 `pass`로 바꾸는지 확인한다.

### 인그레스 예산 (ADR-0004 증보 4 D3)

유출된 토큰의 피해 상한은 revoke만이 아니다. 인그레스에는 **설치 단위 슬라이딩
윈도우**가 있다.

| env | 기본 | 뜻 |
|---|---|---|
| `RATE_LIMIT_WEBHOOK_PER_INSTALLATION` | `60` | 창 하나당 설치별 허용 요청 수. `0`이면 해제 |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | 창 길이(초). 이 스택의 다른 공개 표면과 공유한다 |

초과하면 `429` + `Retry-After`가 나가고, **버스트마다 감사 1행**이
`audit_log(action='webhook.rate_limited')`에 남는다(요청마다가 아니다 — 플러드가
감사 테이블 증폭이 되면 안 된다). 행에는 설치 id·방언·한도·창만 들어가고 토큰이나
본문, 그 지문은 들어가지 않는다.

기본값 60/분은 기존 ADR-0115 D3 값을 그대로 이어받은 것이다. 실측으로 올릴 근거가
생기기 전까지는 바꾸지 않는다.

## CENT_PROXY_SECRET 회전

`CENT_PROXY_SECRET`은 사용자 자격증명이 아니라 Centrifugo가 compose-private API
subscribe callback을 호출할 때 쓰는 공유 인증값이다. 그래도 **무중단 이중 키
기간은 없다**. API와 Centrifugo가 다른 값을 든 순간 모든 신규 구독이 401로
실패하므로, 둘을 같은 attended 창에서 함께 recreate하고 아래 verifier가 끝날
때까지 창을 닫지 않는다. 원문은 터미널 출력·이슈·PR·evidence에 붙이지 않는다.

아래 절차에서 `set +x`는 필수다. verifier는 env 파일과 두 컨테이너의 실행 환경을
읽지만 변경하지 않으며, 외부 요청에는 no-header/wrong/current를 각각 보내도
Caddy가 모두 403으로 끝내는지 확인한다. compose-private API에는 no/old/current를
보내 401/401/400인지 확인한다. current + 고의로 잘못된 JSON의 400은 **secret 인증을
통과한 뒤 body 검증에서 거절됐다는 증거**다. 마지막으로 host env · API env ·
Centrifugo static header 값의 SHA-256이 같은지 비교하고 hash만 기록한다.

`--edge-url`은 목적지를 신뢰하게 만드는 입력이 아니라 **정본과 같다는 주장**이다.
verifier는 자기와 함께 배포된 `/opt/momo/infra/rust/Caddyfile`의 단일 site label에서
`https://<site>`를 파생하고, 인자가 그 origin과 정확히 같지 않으면 env secret을
읽거나 Docker/curl을 실행하기 전에 종료한다. curlrc는 끄고 HTTPS만 허용하며
redirect는 0회라 3xx도 RED다. 따라서 오타·포트·userinfo·path/query/fragment 또는
다른 호스트로 현재 secret을 보내는 진단 명령으로 사용할 수 없다.

`--allow-http-local`은 회귀/격리 테스트 전용이다. env 파일의 `MOMO_ENV=test`,
프로세스의 exact `MOMO_NCP_TEST_TRUSTED_ORIGIN=http://127.0.0.1:<port>`, 그리고
`fixture-` synthetic secret을 모두 요구한다. production/staging env나 운영 secret은
이 escape를 활성화할 수 없으므로 NCP 호스트에서는 사용하지 않는다.

1. 서버에서 기존 env를 0600으로 백업하고 새 값을 **stdout 없이** 파일에 쓴다.
   env 파일은 컨테이너 bind mount가 아니므로 임시파일→replace가 안전하다.

   ```bash
   set +x
   umask 077
   cd /opt/momo/infra/rust
   stamp="$(date -u +%Y%m%dT%H%M%SZ)"
   old_env="smoke.secrets.env.before-cent-proxy-${stamp}"
   cp -p smoke.secrets.env "$old_env"

   new_secret="$(openssl rand -hex 32)"
   printf '%s\n' "$new_secret" | python3 -c '
import os, pathlib, sys
path = pathlib.Path(sys.argv[1])
secret = sys.stdin.readline().strip()
if not secret or any(ch.isspace() for ch in secret):
    raise SystemExit("generated secret has an invalid shape")
lines = path.read_text().splitlines(keepends=True)
hits = [i for i, line in enumerate(lines) if line.startswith("CENT_PROXY_SECRET=")]
if len(hits) != 1:
    raise SystemExit(f"expected exactly one CENT_PROXY_SECRET line, got {len(hits)}")
lines[hits[0]] = f"CENT_PROXY_SECRET={secret}\n"
tmp = path.with_name(path.name + ".rotate")
tmp.write_text("".join(lines))
os.chmod(tmp, 0o600)
os.replace(tmp, path)
' smoke.secrets.env
   unset new_secret
   chmod 600 smoke.secrets.env "$old_env"
   ```

2. 변경된 env도 raw Compose에 넘기지 않는다. 같은 attested app/PostgreSQL digest로
   새 attach PITR proof를 만든 뒤, 배포 절차 4의 wrapper가 5개 env를 private snapshot에
   고정하고 scoped rollout까지 끝내게 한다. 이 창에는 신규 realtime 연결이 재시도될
   수 있지만 DB/message/outbox는 바뀌지 않는다.

   ```bash
   # docs/runbooks/pgbackrest-pitr.md §5 attach 명령으로 <fresh-run-id> 생성 후
   /opt/momo/scripts/run_pitr_gated_migrate.sh \
     --operator-env smoke.secrets.env \
     --backup-env /run/momo-pitr/backup.env \
     --bindings-env /opt/momo/evidence/pgbackrest-pitr-<fresh-run-id>.env \
     --deploy-production-stack \
     --push-env push-relay.secrets.env \
     --overlays-env overlays.secrets.env
   ```

3. health 뒤 읽기 전용 verifier를 실행한다. 이 출력/JSON/Markdown에는 원문이 없고
   SHA-256 동일성과 403/401/400만 남는다. `--old-env-file`을 빼면 old-secret 자리에
   합성 invalid 값만 쓰므로, **회전 증거에는 반드시 백업 파일을 넘긴다**.

   ```bash
   curl -fsS https://app.oor7.com/healthz >/dev/null
   /opt/momo/scripts/verify_ncp_centrifugo_boundary.sh \
     --env-file /opt/momo/infra/rust/smoke.secrets.env \
     --old-env-file "/opt/momo/infra/rust/$old_env" \
     --edge-url https://app.oor7.com \
     --evidence-dir "/opt/momo/evidence/cent-proxy-${stamp}"
   ```

   PASS 뒤에도 백업은 즉시 지우지 않는다. 해당 배포 창 evidence와 직전 롤백 보존
   기간이 끝난 뒤 운영자 정책에 따라 회수한다. Git·이슈·PR에는 올리지 않는다.

### 회전 롤백

gated deploy 또는 verifier가 실패하면 새 env를 별도 0600 파일로 보존한 뒤 직전 env를
제자리 복원하고 **새 attach proof + gated deploy**를 다시 수행한다. 롤백 검증에서는 실패한
새 env가 `--old-env-file`이다. 즉, 이전 값으로 돌아온 API가 새 값을 401로 거절하는
것까지 확인한다.

```bash
set +x
cd /opt/momo/infra/rust
failed_env="smoke.secrets.env.failed-cent-proxy-${stamp}"
cp -p smoke.secrets.env "$failed_env"
cp -p "$old_env" smoke.secrets.env
chmod 600 smoke.secrets.env "$failed_env"

# docs/runbooks/pgbackrest-pitr.md §5 attach 명령으로 <rollback-run-id> 생성 후
/opt/momo/scripts/run_pitr_gated_migrate.sh \
  --operator-env smoke.secrets.env \
  --backup-env /run/momo-pitr/backup.env \
  --bindings-env /opt/momo/evidence/pgbackrest-pitr-<rollback-run-id>.env \
  --deploy-production-stack \
  --push-env push-relay.secrets.env \
  --overlays-env overlays.secrets.env

/opt/momo/scripts/verify_ncp_centrifugo_boundary.sh \
  --env-file /opt/momo/infra/rust/smoke.secrets.env \
  --old-env-file "/opt/momo/infra/rust/$failed_env" \
  --edge-url https://app.oor7.com \
  --evidence-dir "/opt/momo/evidence/cent-proxy-rollback-${stamp}"
```

이 PR/goal 자체는 운영 secret 회전이나 NCP reload/recreate를 수행하지 않는다.
따라서 실제 `app.oor7.com`의 403·hash equality·old-secret 401 증거는 배포 전까지
`runtime-unverified(public host)`이며, 위 attended 절차가 그 미검증 범위를 닫는다.

Hardening, backup, upgrade, and multi-workspace operations live in
[`docs/runbooks/pgbackrest-pitr.md`](runbooks/pgbackrest-pitr.md)
and [`docs/runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md).
