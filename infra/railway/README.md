# oort on Railway — team instance (SH-11a / #2205)

This is the catalog for the team's always-on oort instance (ADR-0187 D2): the
shipped Rust stack, the same image and commands as
`infra/rust/docker-compose.rust.yml` + `caddy.override.yml`, plus the push path
(`push-relay` + `notifier`, ADR-0187 D4). It is **not** a measure-and-delete
run: there is no `railway down` step, and upgrades and backups keep the data.

`railway.json` is a service catalog, not Railway config-as-code. Every value
in it is typed into Railway (UI, CLI or MCP) by hand, service by service.
`scripts/tests/test_railway_template.sh` checks it against what Railway does
with those values (`scripts/tests/check_railway_catalog.py`): every start
command must parse to its canonical command list, and every variable name must
be one its compose twin sets.

Image pin: `releases/latest.json` (`images.app.ref` + `images.app.digest_list`).
`railway.json` (every oort-image service) and `Dockerfile.caddy` (`ARG
OORT_IMAGE`) copy that digest so a deploy is immutable; when `latest.json`
moves, update all of them in the same change
(`scripts/tests/check_railway_release_pins.py`).

## Services

| Service | Source | Start command | Volume | Public |
|---|---|---|---|---|
| **postgres** | `pgvector/pgvector:0.8.7-pg18-trixie@sha256:9d9c9302…` (compose pin) | image default | `/var/lib/postgresql` | no |
| **centrifugo** | `centrifugo/centrifugo:v6@sha256:8ba0c944…` (compose pin) | `centrifugo` | — | no — Caddy `/connection/*` |
| **api** | `ghcr.io/yeomyeonggeori/oort@sha256:…` | `/bin/sh -c '… exec setpriv … momo-rust-entrypoint api'` + pre-deploy | `/var/lib/oort/drive` | no — Caddy `/v1/*`, `/hooks/*`, `/__momo_stub/*`, `/join`, `/join/*`, `/healthz` |
| **relay** | same image | `momo-rust-entrypoint relay` | — | no |
| **webhook-sender** | same image | `momo-rust-entrypoint webhook-sender` | — | no |
| **agent-worker** | same image | `momo-rust-entrypoint agent-worker` | — | no |
| **hermes** | `nousresearch/hermes-agent@sha256:36099926…` (official image, v0.22.2, same pin as compose) | `/bin/sh -c '… lockgate.py gate …; lockgate.py report & exec …entrypoint-dispatch.sh gateway run'` | `/opt/data` | no — `hermes.railway.internal:8642` only |
| **notifier** | same image | `/bin/sh -c '… exec momo-rust-entrypoint notifier'` | — | no |
| **push-relay** | same image | `/bin/sh -c '… exec momo-rust-entrypoint push-relay'` | — | no |
| **caddy** | `infra/railway/Dockerfile.caddy` (Caddy 2 + SPA from the oort image), build context = repo root | `caddy run --config /etc/caddy/Caddyfile --adapter caddyfile` | — | **yes** (Railway TLS) |

Paste each start command decoded, not as the JSON text: the file escapes quotes
as `\"`, and a pasted `[ \"$(id -u)\" = 0 ]` compares `"0"` with `0`, so api
exits 78 with a misleading `RAILWAY_RUN_UID` message. Decode with
`jq -r '.services.api.startCommand' infra/railway/railway.json` (likewise every
service, and `.services.api.preDeployCommand[0]`). The table abbreviates.
LiveKit / huddle is not in this template.

- **Start commands.** Railway's start command *replaces* the image
  `ENTRYPOINT` in exec form. The oort image is `ENTRYPOINT
  ["momo-rust-entrypoint"]` and has no binary named `api`, so a bare `api`
  exits 127. Every oort-image service names `momo-rust-entrypoint <role>`.
- **Caddy is the only public service.** `/v1/centrifugo/*` is an exclusive 403
  in `Caddyfile.railway`, the same shape as `infra/rust/Caddyfile`; the api must
  not be the edge. `Dockerfile.caddy` stands in for compose `web-init`: Railway
  volumes are per service, so the SPA is copied at image build.
- **Healthchecks.** caddy's Railway healthcheck arrives with `Host:
  healthcheck.railway.app`, matches no site and gets an empty 200 — it only
  proves Caddy listens. The api healthcheck (`/healthz`, 200 only with
  `database: ok`) is the real one.

## Postgres: image service, and the `DATABASE_URL` you compose

Not the Railway Postgres template: migrations need PG18 (`uuidv7()` from
`001_init.sql`) and pgvector (`028_memory_search.sql`), and Railway's default
Postgres templates add no extensions. Use the compose pin as an image service
with a volume at `/var/lib/postgresql` (PGDATA is `/var/lib/postgresql/18/docker`,
a subdirectory, so the volume's `lost+found` does not trouble `initdb`; the image
entrypoint runs as root and owns the data dir itself).

An image service provides no `DATABASE_URL`. Compose it before running the
generator, with a URL-safe password:

```sh
PG_PASSWORD="$(openssl rand -hex 24)"
export DATABASE_URL="postgres://postgres:${PG_PASSWORD}@postgres.railway.internal:5432/oort"
```

The generator parses it and writes `POSTGRES_USER` / `POSTGRES_PASSWORD` /
`POSTGRES_DB` (the postgres service's own variables), `MIGRATE_DATABASE_URL`
(superuser, pre-deploy only) and three runtime-role URLs:
`MOMO_APP_DATABASE_URL`, `RELAY_DATABASE_URL`, `NOTIFIER_DATABASE_URL`. The
fourth role's URL, agent-worker's `WORKER_DATABASE_URL`, is assembled by hand
from `WORKER_POSTGRES_PASSWORD` and `POSTGRES_DB` (hand-mapped table below).

## Shared variables (generator) and per-service variables

`scripts/self_host_env.sh --platform railway` (alias `--railway`; the two are
byte-identical) reads `RAILWAY_PUBLIC_DOMAIN` and `DATABASE_URL` and prints the
canonical generator key set (heredoc keys + `oort_public_edge_env_keys`, 47)
plus `MOMO_SELF_HOST_PLATFORM=railway` outside the heredoc (48). The team
instance uses `--claim` (zero-base onboarding: the first owner sets their own
password). Write it outside the repo and outside any scratch directory:

```sh
export RAILWAY_PUBLIC_DOMAIN='<the caddy service public host>'
export MOMO_INITIAL_OWNER_EMAIL='<first owner email>'   # also PLATFORM_ADMIN_EMAILS
umask 077; scripts/self_host_env.sh --platform railway --claim > ~/.momo-secrets/railway-oort.env
```

Missing `RAILWAY_PUBLIC_DOMAIN` or `DATABASE_URL` is a hard fail (the compose
`:?` equivalent). `MOMO_CENTRIFUGO_WS_URL=same-origin`. Do not type
`OORT_SITE_ADDRESS` / `OORT_CSP_CONNECT_SRC` by hand.

| Key | Source |
|---|---|
| heredoc + `OORT_SITE_ADDRESS` + `OORT_CSP_CONNECT_SRC` | generator (47) |
| `MOMO_SELF_HOST_PLATFORM=railway` | stamp outside the heredoc (#2328). `railway.json` `notes.platformStamp`. |
| `NOTIFIER_POSTGRES_PASSWORD` / `NOTIFIER_DATABASE_URL` | generator (#2193). Role `momo_notifier`, BYPASSRLS, table-scoped GRANTs. |
| `MOMO_INSTANCE_ID` | generator (#6552). Shared identically by `api` and `agent-worker` via `${{shared.MOMO_INSTANCE_ID}}`; trailing newlines or control characters stop boot. |
| `MODEL_VAULT_INTERNAL_AUTH_KEY` | generator (#6665). Shared strictly by `api` and `agent-worker` via `${{shared.MODEL_VAULT_INTERNAL_AUTH_KEY}}` for mutual authentication on the private model-vault seal door; must differ from `PROVIDER_LINK_MASTER_KEY` and all other master keys. |

1. Paste the file into **Project Settings → Shared Variables** (Raw Editor).
   Then open `OORT_CSP_CONNECT_SRC` and `CENTRIFUGO_ALLOWED_ORIGINS` and check
   the stored values: the generator writes `OORT_CSP_CONNECT_SRC` inside
   dotenv double quotes, and whether the Raw Editor strips them is unmeasured.
   Literal quotes in the CSP header break the SPA; remove them if present.
   `CENTRIFUGO_ALLOWED_ORIGINS` is space separated and must keep every origin.
2. Give each service exactly `services.<name>.variables` from `railway.json`.
   `${{shared.KEY}}` is Railway's reference to a shared variable. Each service
   gets only what its compose twin gets — do not share every variable with
   every service (webhook-sender, for one, must not hold `CENT_API_KEY`).
   `check_railway_catalog.py` compares each service's names with its compose
   twin's `environment` keys plus the Railway-only extras it names.

**`MOMO_INSTANCE_ID` is set once and never changes** (ADR-0228 D4). The model
vault binds every new-format key to it; with a different value the keys sealed
under the old one no longer open (the worker closes those calls instead of
using the env key). Putting the old value back on `api` and `agent-worker`
and redeploying both opens them again. Restore it before entering any key
again: a key saved while the changed value was live is sealed to that value and
has to be entered once more after the restore. Only a lost value means entering
the model keys again. So:

- Running the generator again prints a **new random** value for every generated
  secret that is not exported — `MOMO_INSTANCE_ID` and the master keys included. Never
  paste a fresh render over an existing project's Shared Variables: either
  export every value in use first (`export MOMO_INSTANCE_ID='<the value in use>'`
  and the rest, copied from Shared Variables, not printed) and check the output
  still carries them (also `RAILWAY_PUBLIC_DOMAIN` and `DATABASE_URL`, which the
  generator requires), or copy only the lines you are adding. Write the output
  to a **new** file name (for example `railway-oort.new.env`), never over your
  existing local copy: the shell empties a `>` target before the script runs.
  Load values from a `0600` file instead of typing keys, so they stay out of
  shell history.
- Keep a copy of the shared variables (at least `MOMO_INSTANCE_ID` and the
  master keys) in a **separate place** from your database backups (a secrets
  manager or another encrypted location, never the dump's archive or bucket;
  ADR-0228 D4); a restore needs the same values.
- A project deployed before this variable existed: **create the shared variable
  `MOMO_INSTANCE_ID` first** (the generator's `MOMO_INSTANCE_ID=` line, or
  `inst-` followed by `openssl rand -hex 16`), **then update the `api` and
  `agent-worker` services** so both carry
  `MOMO_INSTANCE_ID` = `${{shared.MOMO_INSTANCE_ID}}`.
- **New-envelope write switch (`MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED`, default `false`, #7759):**
  enable only on an isolated verification project after confirming matching `MOMO_INSTANCE_ID`, worker-only `PROVIDER_LINK_MASTER_KEY`, distinct `MODEL_VAULT_INTERNAL_AUTH_KEY`, and a clean unmigrated inventory/revocation check. **Never roll back with an old binary or a DB backup alone.** Before the first new-format write, confirm 0 format-2 rows and revocations before returning to a prior reader; after any format-2 registration, replacement, or revocation, unset or set `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED=false` on `agent-worker`, redeploy, and stay on the dual-format + revocation-aware compatible release (monotonic `model_vault_cutover_state` keeps writes held with `503 model_vault_write_held` while active v1/v2 reads continue and revoked keys send 0 times; automated coverage is isolated-PG in-process compatibility testing with synthetic keys and mocked providers, while actual binary swaps and live redeploy restarts remain `runtime-unverified`).

### Hand-mapped variables

Compose renames, composes or hard-codes these; Railway does not, and the
generator does not print them (it names only three on stderr). Apart from this
table, the push table below and five Centrifugo literals, every value in
`services.<name>.variables` is an identity reference
(`JWT_HMAC` = `${{shared.JWT_HMAC}}`). Four of the literals stand in for the
mounted `infra/centrifugo.json` (`CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED`,
`CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT`,
`CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META`,
`CENTRIFUGO_CHANNEL_NAMESPACES`); the fifth, `CENTRIFUGO_LOG_LEVEL=info`, is
compose's default (`${CENTRIFUGO_LOG_LEVEL:-info}`). Paste them decoded, e.g.
`jq -r '.services.centrifugo.variables.CENTRIFUGO_CHANNEL_NAMESPACES' infra/railway/railway.json`.

| Service | Variable | Value |
|---|---|---|
| api | `DATABASE_URL` | `${{shared.MOMO_APP_DATABASE_URL}}` — role `momo_app`, NOBYPASSRLS. Never the superuser URL. |
| api | `HOST` | `0.0.0.0` (a *legacy* IPv6-only Railway environment needs `[::]` with the brackets; bare `::` fails the `host:port` parse) |
| api | `PORT` | `8080` |
| api | `RAILWAY_RUN_UID` | `0` — the start command drops to uid 10001 itself (see Drive) |
| api | `MOMO_ATTACHMENT_RECLAIM` | (선택, 기본 꺼짐) 로컬 볼륨 첨부 청소(#4443, ADR-0151 증보 2)를 켠다. **정확히 `1`일 때만 지운다**(`true`·`yes`·빈 값은 꺼짐). 꺼진 채로도 틱마다 지울 수 있는 파일 수·바이트를 로그 한 줄로 남긴다. 켜기 전에 `infra/rust/sql/attachment_reclaim_check.sql`로 대조한다(위 Drive 절). 주기 `MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS`(기본 600000, 최소 10000), 틱당 `MOMO_ATTACHMENT_RECLAIM_BATCH`(기본 50, 1..500). `local` 백엔드에서만 도는 api 프로세스의 잡이고 Google Drive는 notifier가 한다 |
| api | `MOMO_WORK_ITEM_FROM_RUN_ENABLED` | `false` — 사람이 앱에서 에이전트를 부른 일을 업무로 만든다(#8071, ADR-0222 증보 2026-12-22 K7). **정확히 `true`일 때만 켜진다.** 업무 화면이 나간 뒤에 켠다. 꺼진 동안의 일은 나중에 켜도 되짚지 않는다 |
| api | `MOMO_PROJECTS_ENABLED` | `false` — 프로젝트와 그 업무의 흐름을 연다(#8191, ADR-0236). **정확히 `true`일 때만 켜진다.** 꺼져 있으면 프로젝트의 모든 길이 404다. 프로젝트 화면이 나가고 모든 서버가 새 판이 된 뒤에 켠다. 켠 뒤 앞 판으로 되돌릴 때는 프로젝트로 좁힌 연결을 먼저 모두 끊는다(ADR-0236 D9) |
| api | `PROJECT_PANES_ENABLED` | `false` — ADR-0250 개인 목록과 끄기. 354와 역할 파일을 적용하고 앱의 실제 종료 확인을 두 화면에서 검증한 뒤 `MOMO_PROJECTS_ENABLED=true`인 모든 API에 `true`로 설정한다. 끌 때는 앱의 등록과 조회를 먼저 멈춘다. |
| api | `MOMO_JOIN_PAGE_ENABLED` | `false` — 초대 링크(`/join?code=…`)를 누르면 초대 페이지가, 메신저에 붙이면 초대 카드가 나온다(#4253, ADR-0243). **정확히 `true`일 때만 켜진다.** 꺼져 있으면 `/join`이 404라 엣지가 앱 화면을 주고, 앱이 같은 주소를 읽어 초대는 그대로 된다. 켜는 차례: api를 새 판으로 → **caddy 서비스를 다시 배포**(`/join` 줄은 그 이미지 안의 `Caddyfile.railway`에 있다) → `scripts/oort doctor --tier t2`의 `public.join_page`가 「엣지는 준비됐다」고 말하면 `true`로 바꾸고 api를 다시 배포 |
| api | `MOMO_AGENT_WAKE_ENABLED` | `false` — 바깥 에이전트의 신호 주소(#8092, ADR-0162 증보 22). 그 에이전트 쪽의 작은 스크립트가 「기다리는 일이 있나」만 보는 읽기 전용 주소다. **정확히 `true`일 때만 켜진다.** 꺼져 있으면 `/v1/agent-wake`는 404이고 초대 답과 도구 목록에도 나오지 않는다. 켠 api는 DB 연결을 셋 더 쓴다 |
| api | `MOMO_AGENT_WAKE_PREVIOUS_SECRET` | optional, **not in the template**. `JWT_HMAC`을 바꾸는 동안에만 앞 값을 적는다. 그동안 앞 값으로 만든 신호 주소도 열린다 |
| api | `MOMO_APP_RUNS` | `false` — 앱이 쓴 횟수와 꺼진 수를 받는다(#8174, ADR-0238). **정확히 `true`일 때만 켜진다.** 꺼져 있으면 두 길이 404다. 읽으려면 이 표에 없는 두 값(`OORT_STATUS_ENABLED=true` · `OORT_STATUS_TOKEN`, 32바이트 이상 무작위)을 api에 따로 넣는다. 읽는 법은 `docs/cicd/07-crash-analytics-spec.md` 4절 |
| api | `MOMO_OPERATOR_CONTACT_URL` | (선택, 비어 있음) — 신고를 볼 사람이 그 워크스페이스에 없거나 하루가 지나도 안 봤을 때, 신고한 사람에게 보이는 운영자의 문의처(#8175, ADR-0241 D2). `https://…`나 `mailto:…`만 받고 다른 값이면 api가 켜지지 않는다. 비워 두면 앱이 연락처가 없다고 말한다 |
| api | `MOMO_MESSAGE_DELETE_BACKFILL_WORKSPACES` | (선택, 비어 있음) — 적은 워크스페이스(id, 여럿이면 쉼표)의 먼저 지운 글에 지금의 지우기가 하는 일을 한 번 마저 한다(#8175, ADR-0241 D7). 모든 api가 새 판이 된 뒤에 적고, 로그에 `messages deleted earlier are finished`가 나오면 다시 비운다. id가 아닌 것이 섞이면 아무것도 하지 않는다 |
| api | `MOMO_CHANNEL_ARCHIVE_ENABLED` | `false` — 채널 보관과 복원을 연다(#6457, ADR-0229 D1-8). **정확히 `true`일 때만 켜진다.** 꺼져 있으면 두 길이 404이고, 이미 보관한 채널은 보관된 채로 남는다 |
| api | `MEMORY_TOPIC_READ_ENABLED` | `false` — 앱에서 팀 기억을 주제로 읽는 길 넷을 연다(#6504, ADR-0196 증보). **정확히 `true`일 때만 켜진다.** 꺼져 있으면 404다 |
| api | `CENT_API_URL` | `http://centrifugo.railway.internal:8000/api` |
| api | `MODEL_VAULT_SEAL_ORIGIN` | `http://agent-worker.railway.internal:8091` — `agent-worker`'s private internal seal door (`privateHostname` + `port`, plain `http` on Railway's private network, never public). `api` delegates all model key sealing here instead of sealing directly (#6665, ADR-0228 D4). api only The model key travels this hop in plaintext; the signature gives authenticity and freshness, not confidentiality. Keep `api` and `agent-worker` on the same host or an encrypted private network, and use `https` if they are ever split across hosts. |
| api | `MOMO_PUBLIC_BASE_URL` | `https://${{shared.OORT_SITE_ADDRESS}}` — the address GitHub is told to call (ADR-0205 D2) and the origin of the invite links an approval decision answers with (ADR-0186); api only. The generator does not write this key: the scheme is typed here, the host is the one already declared for this edge (see "GitHub App on this instance") |
| relay | `CENT_API_URL` | `http://centrifugo.railway.internal:8000/api` |
| agent-worker | `WORKER_DATABASE_URL` | `postgres://momo_worker:${{shared.WORKER_POSTGRES_PASSWORD}}@postgres.railway.internal:5432/${{shared.POSTGRES_DB}}` |
| agent-worker | `MODEL_VAULT_SEAL_HOST` | `0.0.0.0` — listen host for the private model-vault seal door on Railway's internal network (`public: false`, 0 public ports; #6665). agent-worker only |
| agent-worker | `MODEL_VAULT_SEAL_PORT` | `8091` — private port for the internal model-vault seal door (`agent-worker.railway.internal:8091`; #6665). agent-worker only |
| agent-worker | `PROVIDER_LINK_MASTER_KEY` | Sealed service variable only (ADR-0228 D4). Use an independent random secret of at least 32 bytes. Keep it out of shared variables, builds, dumps and the API. |
| agent-worker | `OORT_SELF_MEDIA_ORIGIN` | `https://${{shared.OORT_SITE_ADDRESS}}` — this edge's own public origin under the worker's own name (`MOMO_PUBLIC_BASE_URL` stays api only, ADR-0205 D1). With it the worker hands a co-hosted-Hermes turn whose request message carries a photo ONE short-lived (5 min), single-use address of that photo (`/v1/self-media/{workspace}/{token}`); without it no address is minted (#4820 C2a). The same value goes to `hermes` |
| hermes | `OORT_SELF_MEDIA_ORIGIN` | `https://${{shared.OORT_SITE_ADDRESS}}` — the ONE origin the oort image guard lets `image_url` carry. `lockgate.py` refuses a value that is not `https://<lowercase host>[:port]` (no trailing slash, no `:443`) and refuses the name in the volume's `.env` (the file has an allow-list, #4950); unset or empty means the exception is off and every address stays refused (#4820 C2a). The same value as agent-worker |
| agent-worker | `OORT_API_INTERNAL_ORIGIN` | `http://api.railway.internal:8080` — the api's own private address (`privateHostname` + `port` of the api service above), plain `http` on Railway's private network and **never the public edge**. With it the worker reads the picture a person sent (the one the team AI turns into their profile image) **through the api**: it mints a single-use, 60-second address for that one attachment in the database and spends it itself at `{origin}/v1/self-media/{workspace}/{token}`; the api re-judges ownership (the requester's own complete image in that conversation) and answers the bytes. A Railway volume attaches to one service, so the worker cannot mount api's drive volume, and no `MOMO_DRIVE_*` variable is needed on it (#4934, ADR-0151 증보 3). Unset or not a bare `http(s)://host[:port]` the worker reads its own `MOMO_DRIVE_*` archive as before (on Railway that means it cannot, and the proposal falls back to a plain answer). agent-worker only |
| agent-worker | `OORT_HOSTED_MEDIA_STRICT` | _(empty)_ — the operator's attestation that the hosted expression door may open (#4820 C2b, ADR-0218 G3.7 (b)): only an exact `1` opens it, and the template ships it EMPTY so the door is shut and a photo turn of the co-hosted Hermes is an ordinary turn (no failure card). Set `1` on this service only together with the `hermes` row below — and on an existing project last, in the order that row gives. Never a guess: the worker cannot see Hermes, so `1` is your statement that the Hermes it dials is this template's strict one |
| hermes | `HERMES_MEDIA_DELIVERY_STRICT` | `1` — Hermes' own strict media delivery flag: without it Hermes turns a `MEDIA:` line of an answer into the bytes of any readable file it names. `lockgate.py` requires exactly `1` in the process environment on every start, in every mode (it refuses to start otherwise; #4935) and refuses the name in the volume's `.env` whatever its value (the file has an allow-list, #4950); `report` re-checks both after start. A literal in the template, not an operator choice (#4820 C2b 3부). The hosted door opens only when this AND the `agent-worker` row above are on. **Updating an existing project, in this order:** (1) add `HERMES_MEDIA_DELIVERY_STRICT=1` to hermes first; (2) then replace `HERMES_LOCKGATE_B64` and the lockgate sha256 in the start command (one change) — the new gate refuses to start Hermes without (1), so doing (2) alone stops the agent; (3) when the `LOCKGATE` line of the deploy log shows `"media_strict": true`, last of all set `OORT_HOSTED_MEDIA_STRICT=1` on agent-worker |
| api | `HERMES_BASE_URL` | `http://hermes.railway.internal:8642/v1` |
| api | `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK` | `1` — a plain `http://` internal host is refused without this opt-in |
| api | `AGENT_PROVIDER_LOCAL_HOSTS` | `hermes.railway.internal` — the exact host, never a wildcard |
| api | `OORT_COHOSTED_AGENT_TOOLS_LOCKED` | `1` — your own declaration that the tool lock holds; the hermes service cannot listen unless the gate exits 0 (see Hermes). **The same value on api and agent-worker** (ADR-0201 증보 v4 G4 flips ADR-0203 K-S2's "api only": the team AI's worker reads it too, and `check_railway_catalog.py` fails when the two differ) |
| api | `OORT_COHOSTED_AGENT_CONNECTORS_LOCKED` | _(empty)_ — connection mode only (ADR-0203 K4): `1` declares that Hermes's connectors follow the checklist. The template ships it EMPTY = team default mode. **Set it on agent-worker to the same value, in the same change** — the worker shuts the team AI's Hermes delegation while it is non-empty (even `0`), so a Hermes with connected apps can never be reached through the helper |
| api | `OORT_COHOSTED_AGENT_CONNECTOR_APPS` | _(empty)_ — connection mode only (ADR-0203 K4): the app ids switched on in Hermes, comma separated. EMPTY = team default mode. **The same value on agent-worker**; non-empty on the worker shuts the team AI's Hermes delegation (any value, even a malformed one) |
| api | `HERMES_LOGIN_RELAY_URL` | `http://hermes.railway.internal:8643` — the login relay sidecar inside hermes (api only; empty/absent = `409 login_relay_off`) |
| api | `HERMES_LOGIN_RELAY_KEY` | `${{shared.HERMES_LOGIN_RELAY_KEY}}` — the same shared secret hermes holds (api only) |
| api | `HERMES_APP_LOGIN_GOOGLE_PUBLISHING` | optional. `testing` declares that the Google OAuth project is External and in Testing, so the app list shows an estimated 7-day re-login date for the three Google apps (#4081). oort cannot read the project's real status; absent = no such claim |
| api | `MOMO_AI_CONSENT_ENABLED` | ADR-0251에 따라 앱 서버를 처음 열 때 소문자 `true`를 써요. DB에 처음 켠 시각을 남겨 생략해도 유지해요. 한 번도 켜지 않으면 세 요청은 404예요. 그전에 만든 공간은 적용일을 정해야 묻고 이후에 만든 공간은 바로 적용해요. |
| api | `MOMO_AI_CONSENT_LOCAL_ORIGINS` | 다른 회사로 넘기지 않는 출처만 경로 없이 쉼표로 나눠 적어요. 알려진 회사 주소는 회사로 표시해요. 함께 도는 Hermes의 고정 연결에는 적용하지 않아요. |
| api | `MOMO_AGENT_INVITES_ENABLED` | optional (#8079, ADR-0162 증보 18), **not in the template**. `true` opens pre-approved agent invites; `MOMO_HOSTED_DELIVERY_ENABLED=true` is needed too. Absent, empty or anything else = off. Deploy the push relay of this release before turning it on: an older relay refuses the two invite pushes for good |
| api | `MOMO_HOSTED_QUICK_ADD_ENABLED` | optional (#7505, ADR-0162 증보 17), **not in the template**. `true` lets a workspace owner or administrator put a connected team agent into a channel they are in; `MOMO_HOSTED_DELIVERY_ENABLED=true` is needed too. Absent, empty or anything else = off |
| api | `TEAM_AI_DAILY_TOKEN_CAP` | optional (#4944, ADR-0201 증보 v3 B9), **not in the template**. The server operator's ceiling on the team AI's tokens per UTC day. Unset or empty = no ceiling (BYOK: an administrator sets any limit in Settings › AI); a positive number = a ceiling no workspace value gets past; `0` = the helper is off. Set the same value on api and agent-worker — agent-worker enforces it, api only reads it to say so on the settings screen |
| api | `TEAM_AI_DAILY_SEARCH_CAP` | optional, **not in the template**. The same ceiling for provider web searches per UTC day (`0` turns off web search only, not the helper). Same value on api and agent-worker |
| api | `TEAM_AI_HERMES_DAILY_CAP` | optional (#5369), **not in the template** — the same value as on agent-worker (the api reads it but does not enforce it; the settings screen shows it once the screen work lands, ADR-0201 증보 v4 P14-S6~S8). Empty/unset = no operator ceiling, `0` = delegation off (ADR-0201 증보 2026-11-12, #5685); a value it cannot read is a warning and reads as closed |
| api | `MOMO_GROUP_DM_ENABLED` | Optional (#5394), off by default. Set to lowercase `true` and restart api to open conversations of up to ten people and agents. |
| api | `MOMO_STICKER_SETS_ENABLED` | Optional (#8090, ADR-0218 §23), off by default, **not in the template**. Only lowercase `true` lets people look at and add sticker sets. Fetching them also needs `MOMO_UNFURL_ENABLED=1` on api. |
| api, notifier | `MOMO_STICKERS_BLOCKED` | Optional (#8090, ADR-0218 §23.4), **not in the template**. Pictures of sticker sets nobody may see, as `<set>/<number>` separated by commas (`cats/3,cats/12`). Holds with the switch above off. Restart the api and every running notifier with the same value in either order. Synced blocks lift once the notifier updates each workspace. An entry that cannot be read is an error line in the log and blocks nothing. |
| api | `AGENT_NAME_CALLS_ENABLED` | Optional (#8097), off by default. Set to lowercase `true` and restart api to accept explicit names in channels and DMs with at least three people. Uses the same permissions and limits as tags. Independent of automatic listening. Remove and restart api to turn off. |
| api | `DM_LISTEN_ENABLED` | optional (#8097, ADR-0217 증보 3), **not in the template**. `true` lets the team AI be asked, in a DM two people share with it and where one of them turned it on, whether to answer what nobody called it with. Absent, empty or anything else = off. Same value on api and agent-worker. Read `docs/runbooks/team-ai-listen.md` before turning it on |
| api | `MOMO_AGENT_MEMORY_DEFAULT` | optional (#8222, ADR-0196 증보 2026-12-23 MG10), **not in the template**. Whether the workspace default for agent team memory may count. Unset, empty or `true` = on; `false` or anything else = closed (never a boot refusal). One-by-one grants are untouched. Same value on api and agent-worker; close it on both **before** going back to an older version |
| api | `OORT_KEY_RELAY_ENABLED` | optional (#8099, ADR-0135 증보 2027-01-02), **not in the template**. `true` makes the team's AI keys one list: the next key takes over when the one before is refused, out of credit or silent, and a cheaper model of the same company answers while the chosen one cannot. Unset, empty or anything else = off. Same value on api and agent-worker. Turn it on only a week after the web, desktop and phone apps that show which model answered are out. Read as off while `OORT_LIVE_KEY_FAILOVER_ENABLED=true` |
| agent-worker | `OORT_KEY_RELAY_ENABLED` | optional, **not in the template** — the same value as on api; this is the process that asks the companies |
| agent-worker | `TEAM_AI_DAILY_TOKEN_CAP` | optional, **not in the template** — the same value as on api; this is the process that enforces it |
| agent-worker | `TEAM_AI_DAILY_SEARCH_CAP` | optional, **not in the template** — the same value as on api |
| agent-worker | `DM_LISTEN_ENABLED` | optional, **not in the template** — the same value as on api; this is the process that asks and answers |
| agent-worker | `DM_LISTEN_DAILY_TOKEN_CAP` | optional, **not in the template**. What one workspace may spend on asking per UTC day. Unset or empty = 100000 tokens, `0` = it never asks; a value it cannot read refuses to boot |
| api | `MESSENGER_MAP_ENABLED` | optional (#8097, ADR-0230), **not in the template**. `true` lets agents look up how oort is used, its settings and its news. Unset, empty or `false` = off; anything else refuses to boot. Same value on api and agent-worker; turn on agent-worker (Cometto) first |
| api | `MOMO_VERSION` | optional, **not in the template**. This release (`0.1.55`): the guide leaves out the news of newer ones. Unset = what the image holds. Same value on agent-worker |
| agent-worker | `MESSENGER_MAP_ENABLED`, `MOMO_VERSION` | optional, **not in the template** — the same values as on api |
| agent-worker | `MOMO_PROJECTS_ENABLED`, `MOMO_SCHEDULER_ENABLED` | needed once `MESSENGER_MAP_ENABLED` is `true` — the same values as on api. The worker opens nothing by them: what is off here is left out of the guide |
| agent-worker | `MESSENGER_MAP_AGENT_INVITES` | `true` when `MOMO_AGENT_INVITES_ENABLED` is on at api, which alone is given that switch. It opens nothing; Cometto then knows of bringing an assistant in |
| agent-worker | `MOMO_AGENT_MEMORY_DEFAULT` | optional, **not in the template** — the same value as on api; this is the process that serves team memory |
| agent-worker | `OORT_COHOSTED_AGENT_TOOLS_LOCKED` | `1` — the same declaration as on api (ADR-0201 증보 v4 G4: the worker reads it; the team AI's Hermes delegation opens only while it is true). Never different from api |
| agent-worker | `OORT_COHOSTED_AGENT_CONNECTORS_LOCKED` | _(empty)_ — exactly what api has (team default mode: empty). A non-empty value here, even `0`, shuts the team AI's Hermes delegation; connection mode sets it on api and here together |
| agent-worker | `OORT_COHOSTED_AGENT_CONNECTOR_APPS` | _(empty)_ — exactly what api has (team default mode: empty); a non-empty value shuts the team AI's Hermes delegation |
| agent-worker | `OORT_COHOSTED_AGENT_IMAGE_TOOL` | optional (#5369, ADR-0201 증보 v4 G4), **not in the template**. Your own declaration (`1`/`true`/`yes`/`on`) that the Hermes behind this worker can draw a picture — the only way the helper is offered the `image` kind. oort cannot verify it; nothing declared = not offered. It also needs the attachment write path that a later release ships (ADR-0201 증보 v4 P6) |
| agent-worker | `OORT_COHOSTED_AGENT_SEARCH_TOOL` | optional (#5369, ADR-0201 증보 v4 G4), **not in the template**. Your own declaration (`1`/`true`/`yes`/`on`) that the Hermes behind this worker can search the web — the only way the helper is offered the `web_search` kind, and then only on a wire that cannot search itself or on a day its own search allowance is spent (never when the administrator or the operator turned web search off) |
| agent-worker | `TEAM_AI_HERMES_DAILY_CAP` | optional (#5369, ADR-0201 증보 v4 P7), **not in the template**. The operator's per-workspace ceiling on the team AI's delegations to Hermes per UTC day. **Like the two ceilings above, empty/unset = no ceiling** (ADR-0201 증보 2026-11-12, #5685): the workspace's own day cap (Settings › AI, default 30) is the cap; `0` turns the delegation off; a positive whole number is a ceiling no workspace value gets past (use it, or `0`, when several workspaces share one Hermes subscription); anything else (including a value that is not UTF-8) stops the worker at boot. Same value on api and agent-worker. **Upgrading:** up to v0.1.45 empty meant closed; from this release empty means open — an instance that already declares a kind (`OORT_COHOSTED_AGENT_SEARCH_TOOL` / `OORT_COHOSTED_AGENT_IMAGE_TOOL`) opens the delegation the moment it is deployed. To keep it closed, set `TEAM_AI_HERMES_DAILY_CAP=0` before you upgrade |
| agent-worker | `WORKER_TURN_SEATS` | `1` — how many agent turns run side by side (ADR-0245 CQ1, #8097). `1` = one after another, as ever. Before raising it, measure what all services hold of PostgreSQL's connections and add what overlaps during a deploy: the sum has to stay under `max_connections` (100 by default, 97 usable). Zero, a negative number or a word stops the worker at boot. While `OORT_LIVE_KEY_FAILOVER_ENABLED=true` it is read as `1` |
| agent-worker | `WORKER_DB_MAX_CONNECTIONS` | _(empty)_ — the pool is worked out from the seats: 4, and 2 more for every further one (4 seats = 10). A number here wins, also over a later `WORKER_TURN_SEATS`; one that is too small is a warning at boot |
| agent-worker | `HERMES_CALLS_MAX` | `1` — how many of those turns may be with the same-server Hermes at once (ADR-0245 CQ6-7). It is one small machine; raise it only after two pictures drawn at once have been measured |
| agent-worker | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `15` — how long Railway waits between asking the old worker to stop and killing it (0 by default). With several seats it needs up to 12: what runs has 8 seconds, the rest goes back in line for the new worker to take at once. Killed earlier, nothing is lost, but those answers wait out the job lease (5 minutes). compose says the same as `stop_grace_period: 20s` |
| agent-worker | `HERMES_BASE_URL` | `http://hermes.railway.internal:8642/v1` |
| agent-worker | `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK` | `1` |
| agent-worker | `AGENT_PROVIDER_LOCAL_HOSTS` | `hermes.railway.internal` |
| hermes | `API_SERVER_ENABLED` | `true` |
| hermes | `API_SERVER_HOST` | `0.0.0.0` (environments created after 2025-10-16; a legacy IPv6-only environment would need `::`, which is runtime-unverified) |
| hermes | `API_SERVER_PORT` | `8642` |
| hermes | `API_SERVER_KEY` | `${{shared.HERMES_API_KEY}}` — the shared variable you create by hand, see Hermes |
| hermes | `HERMES_CONFIG_B64` | `base64 < infra/hermes/config.yaml \| tr -d '\n'` (one line). A team Hermes that pins its model (default mode, picture and search tools, no connectors) takes the default config with the Codex primary / Claude fallback fragment instead: `python3 infra/hermes/render_model_config.py --auth codex-oauth --fallback claude-oauth --base infra/hermes/config.yaml \| base64 \| tr -d '\n'` (#5323). A connector-mode Hermes (Gmail, calendar, drive read-only) takes the connector-mode config instead: `python3 infra/hermes/render_model_config.py --auth <method> [--fallback <method>] --connector-base infra/hermes/google-connectors.config.yaml \| base64 \| tr -d '\n'`. The start command accepts exactly the six configs of `render_model_config.py --catalog` (#4935, #5323); compare with `--sha256`, never print a value |
| hermes | `HERMES_LOCKGATE_B64` | line 1 of `base64 < infra/hermes/lockgate.py \| tr -d '\n' \| fold -w 32000`. Railway refuses a value over 32,768 characters, so the gate takes several variables; the start command joins them and checks the sha256 of the result |
| hermes | `HERMES_LOCKGATE_B64_2` | line 2 of the same output (leave unset when there is no such line) |
| hermes | `HERMES_LOCKGATE_B64_3` | line 3 of the same output (leave unset when there is no such line) |
| hermes | `HERMES_LOCKGATE_B64_4` | line 4 of the same output (leave unset when there is no such line) |
| hermes | `HERMES_LOCKGATE_B64_5` | line 5 of the same output (leave unset when there is no such line) |
| hermes | `HERMES_IMAGE_GUARD_B64` | `base64 < infra/hermes/plugins/oort-image-guard/__init__.py \| tr -d '\n'` (one line) — the oort guard that refuses every `image_generate` address, path and non-inline value before the tool runs (#4820, ADR-0203 I2) |
| hermes | `HERMES_IMAGE_GUARD_MANIFEST_B64` | `base64 < infra/hermes/plugins/oort-image-guard/plugin.yaml \| tr -d '\n'` (one line) |
| hermes | `HERMES_LOGIN_RELAY_KEY` | `${{shared.HERMES_LOGIN_RELAY_KEY}}` — the login relay sidecar's own shared secret (`openssl rand -hex 32`, never the chat key); leave the shared variable out and the sidecar does not start (oort answers `login_relay_off`) |
| hermes | `HERMES_LOGIN_RELAY_B64` | line 1 of `base64 < infra/hermes/login_relay.py \| tr -d '\n' \| fold -w 32000` (needed only with the relay key) |
| hermes | `HERMES_LOGIN_RELAY_B64_2` | line 2 of the same output (needed only with the relay key; leave unset when there is no such line) |
| hermes | `HERMES_LOGIN_RELAY_B64_3` | line 3 of the same output (needed only with the relay key; leave unset when there is no such line) |
| hermes | `HERMES_LOGIN_PROBE_B64` | `base64 < infra/hermes/mcp_login_probe.py \| tr -d '\n'` (one line; needed only with the relay key) |
| centrifugo | `CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY` | `${{shared.CENT_TOKEN_HMAC}}` |
| centrifugo | `CENTRIFUGO_HTTP_API_KEY` | `${{shared.CENT_API_KEY}}` |
| centrifugo | `CENTRIFUGO_CLIENT_ALLOWED_ORIGINS` | `${{shared.CENTRIFUGO_ALLOWED_ORIGINS}}` (space separated: tauri origins + the public https/wss) |
| centrifugo | `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS` | `{"X-Centrifugo-Proxy-Secret":"${{shared.CENT_PROXY_SECRET}}"}` |
| caddy | `PORT` | `8080` — point the public domain at 8080 |

`MOMO_SELF_HOST_PLATFORM=railway` stays a shared variable; `scripts/oort
doctor --tier t2` reads it from the env file.

### Centrifugo (env, no file mount)

`infra/centrifugo.json` is not mounted. `services.centrifugo.variables` carries
the same settings as `CENTRIFUGO_*` env (namespaces, subscribe proxy to
`http://api.railway.internal:8080/v1/centrifugo/subscribe`, subscription
tokens). The generator writes the **compose variable names** (`CENT_TOKEN_HMAC`,
`CENT_API_KEY`, `CENTRIFUGO_ALLOWED_ORIGINS`, `CENT_PROXY_SECRET`); Centrifugo v6
reads only its own names, so the four rows above map them. Without the mapping
Centrifugo boots silently, a relay publish gets 401 ("API key is empty"), and
every WebSocket upgrade that carries an `Origin` — every browser, the desktop
app — gets 403 ("empty allowed_origins"). `CENTRIFUGO_PORT` is not a v6 key;
the default port is 8000. `scripts/tests/check_railway_catalog.py` holds the
literals to `infra/centrifugo.json` (namespaces, subscribe endpoint path on the
api private host, connection meta, subscription tokens, proxy header name).

## Hermes: the same-server agent (#4072, ADR-0203)

The template carries a **hermes** service so the install ends with 설정 › AI 연결
showing 「같은 서버의 Hermes」 without hand-editing env. It is private (no
domain, `hermes.railway.internal:8642`), the image is the official
`nousresearch/hermes-agent` pinned by index digest (the same value as compose
`hermes`; `check_railway_catalog.py` compares them), and it holds **no oort
variable**: not `DATABASE_URL`, not `PROVIDER_LINK_MASTER_KEY`, not a JWT key.

1. **One shared variable by hand.** The generator does not print it:
   `HERMES_API_KEY=$(openssl rand -hex 32)` as a project shared variable. hermes
   reads it as `API_SERVER_KEY`; api and agent-worker as `HERMES_API_KEY`
   (the gate refuses a key under 32 characters).
2. **Four base64 variables on hermes** (hand-mapped table): `HERMES_CONFIG_B64`
   from `infra/hermes/config.yaml` (24 toolsets off, `memory` and `session_search` among them and Hermes' memory switches off, Codex subscription search and
   image generation on, the image guard enabled, approvals manual/deny, no model, no connector),
   `HERMES_LOCKGATE_B64` (and its parts `_2`…`_5`, the file is too long for one variable) from `infra/hermes/lockgate.py`, and the two files of the oort image guard
   plugin, `HERMES_IMAGE_GUARD_B64` (`plugins/oort-image-guard/__init__.py`) and
   `HERMES_IMAGE_GUARD_MANIFEST_B64` (`plugins/oort-image-guard/plugin.yaml`).
3. **Start order.** The start command writes the config, the gate and the guard plugin
   (into `/opt/data/plugins/oort-image-guard`), checks the gate and the plugin files against the sha256 of the repo files and
   the config against a LIST of sha256 values (an empty, stale or swapped variable stops the service; the six accepted
   configs are the default config, the default config with the team model fragment and a connector-mode config for each model fragment, `render_model_config.py --catalog`;
   `check_railway_catalog.py` recomputes the hashes, so changing `config.yaml`, `google-connectors.config.yaml`, a model fragment,
   `lockgate.py` or a plugin file means updating the command in the same change), runs `lockgate.py gate` and only then `exec`s the Hermes
   dispatcher. A non-zero gate (`set -e`) means the service never listens. When image generation is
   exposed the gate also hashes the installed plugin again, requires it as the only entry of
   `plugins.enabled`, refuses the switches that turn Hermes' private-address filter or the plugin off
   (private-URL settings, proxies, safe mode, project plugins) and runs a canary through the real
   dispatch path: refused examples must be blocked before the tool runs, an allowed one must reach it.
   **Login relay (#4078, ADR-0203 증보 2026-10-19):** with `HERMES_LOGIN_RELAY_KEY` set, the start
   command also decodes `login_relay.py` and `mcp_login_probe.py` (pinned by sha256 the same way) and,
   after the gate, starts the sidecar in the background on `:8643` (private, no domain). The sidecar
   moves the key into a `0400` file of its own uid, runs the fixed `hermes` login commands as the
   `hermes` uid in a new process group, and the key variables are unset before the dispatcher, so the
   gateway and the agent hold no copy. Whether Railway lets the start command do that uid separation
   is `runtime-unverified`; if it cannot, the sidecar logs `relay off` and Hermes starts unchanged. The deploy log shows one
   `LOCKGATE {"ok": true, …}` line and, after start, one `LOCKREPORT` line with
   six checks. Read them before you trust the card.

   **The volume's `.env` has an allow-list (#4950, ADR-0203 증보 2026-11-01).** Hermes loads
   `/opt/data/.env` after the gate and applies every name in it, so the gate lets the file hold only
   the names its comments list (`VOLUME_ENV_SECRETS`: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, any value;
   the Google connector client pair stays a service variable) and the eleven template lines
   Hermes' own first boot copies into a fresh volume (`VOLUME_ENV_SEEDED`, those values only). Hermes reads
   the file with two readers and the gate judges it as both do: a line break inside an allowed value, or a
   name only the line-by-line reader reads, is refused too. Any other name stops the start by name (never
   by value), and so does a `.op.env` beside it or any entry under `/opt/data/profiles/`; `report` judges
   the same file with the same function after start. **Before replacing `HERMES_LOCKGATE_B64` and its parts on a project
   that already runs Hermes, read the NAMES in its `.env`** (never the values) and remove what is not on
   the list, or the next start is refused: the check is in `docs/RELEASING.md`, "Hermes step".
4. api and agent-worker get the wiring from the hand-mapped table (host,
   loopback opt-in with the exact host, and on api the lock declaration).
   `OORT_COHOSTED_AGENT_TOOLS_LOCKED=1` is **your own declaration**; here it is
   backed by the gate above. If you edit the config, the gate, or the start
   command, you are taking that backing back on yourself.
5. As the instance operator (`PLATFORM_ADMIN_EMAILS`) open 설정 › AI 연결: the
   card appears, one click connects. Model authentication (API key or OAuth
   login) is a separate step: until it is done the card still appears and a
   chat turn answers that Hermes is not connected to a provider.

Bind address (ADR-0203 D9): `API_SERVER_HOST=0.0.0.0`. The Railway environment
creation date decides whether that is enough; the production environment of the
team instance was created 2026-09-23 (after 2025-10-16), and the `hermes-kwak`
service (#3952) ran this way. `::` is not used and stays runtime-unverified.

Local opt-in, read this once: `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1` is the
switch the exact-host list hangs on, and it also admits physical loopback
(`localhost`, `127.0.0.1`, `::1`) for provider URLs the instance operator sets.
That is the existing ADR-0004 증보 behavior of the manual §3.4.1 path, not new
here; narrowing it to the listed host alone needs a server change (follow-up).

Data: Hermes keeps sessions, memories and `state.db` on its own volume
(`/opt/data`), outside oort's database and `oort backup`. Enable volume backups
on **hermes** yourself; removing the agent in oort does not delete the volume.

## Public edge: `X-Forwarded-Proto` and client IP

Railway terminates TLS and hands Caddy plain HTTP (`Caddyfile.railway`:
`{ http_port {$PORT} }` and `http://{$OORT_SITE_ADDRESS}`). Caddy without
`trusted_proxies` overwrites the incoming `X-Forwarded-Proto` with the scheme it
received (`http`), and the api derives `realtimeWebSocketUrl` and the QR
device-link origin from that header (ADR-0167). So the four
`reverse_proxy api.railway.internal:8080` blocks set `header_up
X-Forwarded-Proto https` — deterministic, because a Railway public domain is
always TLS. Do not "fix" realtime with an absolute
`MOMO_CENTRIFUGO_WS_URL=wss://…`: it leaves the QR origin on `http://` and turns
off the device-link SAS requirement (`is_public_origin_mode()` is true only for
`same-origin`). Same handle order as the public Caddyfile (`/v1/centrifugo/*`
403 before `/v1/*`).

### Client IP: the per-IP limits and what feeds them

The same four blocks set `header_up X-Forwarded-For {http.request.header.X-Real-IP}`.
The api keys its per-IP limits on `rate_limit::client_ip`: the first
`X-Forwarded-For` value, or else the socket peer.

| Surface | Default limit (per 60 s) | Keyed on |
|---|---|---|
| `POST /v1/claim` | 30 | client IP |
| `POST /v1/auth/device-link/redeem` | 30 (claim budget) | client IP |
| `POST /v1/join` | 1200 | client IP |
| `POST /v1/auth/login` | 5 per account (min 60 s window), 30 failures per IP | account always; IP (courtesy axis) on client IP — if every request lands on one address, 30 failures lock out password login for everyone during that window |
| password change | 10 per member, 30 per IP | member always; IP only when `X-Forwarded-For` has a value — it calls `client_ip(headers, None)`, so an empty value turns the IP axis off |

Caddy has no `trusted_proxies`, so it replaces the edge's `X-Forwarded-For`
with its own peer, Railway's edge. Without the `header_up` line every request
would carry that one address: a single bucket that one anonymous caller can
exhaust, locking everyone out of claim, device linking, and password login. With it, the api
gets whatever Railway's edge puts in `X-Real-IP`, and a client-sent
`X-Forwarded-For` never reaches it. If `X-Real-IP` is missing the value is
empty and `client_ip` falls back to its socket peer — the caddy container's
address, which is again one bucket for everybody (including password login's
30-failure address axis). Whether to restrict login's address axis to a
trusted proxy's forwarded address only (instead of falling back to the socket
peer) is a separate decision (#6210).

**Unproven until measured.** Whether `X-Real-IP` is the real client is
Railway's behaviour, not this repo's, and the only sources are staff answers on
Railway's forum, not documentation:

- 2026-03: on the CDN path `X-Real-IP` is currently the CDN edge's address, a
  bug they are tracking; they advised the first `X-Forwarded-For` value.
- 2026-06: the edge strips `X-Forwarded-For`, and its first value is the
  connecting IP.
- Routing paths were reported to change every week or two.
- Since 2024-08 a client cannot forge `X-Real-IP` through the edge.

A forged-header test alone would pass on the CDN path while every client
behind one CDN address still shares a bucket, so the gate below measures the
property itself: distinct clients get distinct buckets.

### Client-IP gate

Run it after the deploy and before anyone but the owner uses the instance.
**Until it passes, do not share the claim link and do not invite the team.**
It needs two networks with different public IPs, A and B (for example office
Wi-Fi and a phone hotspot); bogus claims only ever get 400 or 429.

1. On network A, note the public IP: `curl -s https://checkip.amazonaws.com`.
2. From A, send 31 bogus claims:
   ```sh
   for i in $(seq 31); do
     curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' \
       --data '{"token":"not-a-claim-token","password":"bogus-claim-password"}' "https://$RAILWAY_PUBLIC_DOMAIN/v1/claim"
   done | sort | uniq -c        # expect 30 × 400 and 1 × 429
   ```
3. In the api logs (`railway logs --service api`, or the api service's Deploy
   Logs in the dashboard) the throttle line `rate limit exceeded (per-ip)`
   must name A's IP: `ip=<address> … surface="/v1/claim"`. **FAIL** if the address is not A's
   public IP — a `100.x.y.z` address (Railway's internal range) or a Fastly
   address means the edge, not the client, is being counted.
4. Within 60 s, from network B, send one bogus claim: it must get **400**, not
   429.
5. Wait 60 s and repeat 2–4 with forged headers on every request
   (`-H 'X-Real-IP: 192.0.2.1' -H 'X-Forwarded-For: 192.0.2.1'`): the logged
   `ip=` must still be A's IP and B must still get 400.
6. Repeat the whole gate about two weeks later; the edge's routing path changes.

PASS is steps 2–5 all as stated. On FAIL, keep the claim link and invites
closed and switch the edge configuration as below.

### If the gate fails: trust the edge instead

1. Find the edge's peer addresses. Temporarily add to the site block of
   `Caddyfile.railway`
   ```
   	log {
   		output stdout
   		format filter {
   			wrap json
   			fields {
   				request>uri delete
   			}
   		}
   	}
   ```
   The filter drops the request URI: upload capability URLs
   (`/__momo_stub/drive/uploads/<capability>`) and `/hooks/<token>` are
   secrets, and this step needs only `remote_ip` (#2609 — measured: a plain
   `format json` access log wrote the capability on every request; with the
   filter the access log has no `uri` field and still has `remote_ip`).
   Redeploy caddy, send a few requests, and read `"remote_ip"` (the
   `{remote_host}` of each request) in the caddy logs, e.g.
   `railway logs --service caddy | grep -o '"remote_ip":"[^"]*"' | sort | uniq -c`.
   Community reports say `100.0.0.0/8` (unofficial). Remove the `log` block
   afterwards.
2. If the forged `X-Forwarded-For` in step 5 never won (the edge strips it and
   its first value is the client — Railway's own advice), trust the edge and
   drop the four `header_up X-Forwarded-For` lines:
   ```
   {
   	http_port {$PORT}
   	servers {
   		trusted_proxies static 100.0.0.0/8
   	}
   }
   ```
   Caddy then keeps the edge's `X-Forwarded-For` and appends the peer, and the
   api reads the first value. Verified locally: the api receives
   `203.0.113.7, <peer>` for an edge-set `203.0.113.7`. Do not use this form if
   the edge appends: then a forged first value is what the api reads.
3. If the edge appends to a client-sent `X-Forwarded-For`, parse it right to
   left and hand the api only the address the edge saw:
   ```
   {
   	http_port {$PORT}
   	servers {
   		trusted_proxies static 100.0.0.0/8
   		trusted_proxies_strict
   	}
   }
   ```
   and in each of the four api blocks
   `header_up X-Forwarded-For {client_ip}`. Verified locally: for both
   `203.0.113.7` and a forged `198.51.100.9, 203.0.113.7` the api receives
   exactly `203.0.113.7`.
4. If step 3 of the gate logged a Fastly address (the CDN path), add Fastly's
   published ranges (`https://api.fastly.com/public-ip-list`) to the same
   `trusted_proxies static` list and use form 3.

Re-run the gate after any of these; the peer range is only as good as the
measurement behind it.

## api: pre-deploy, drive volume, privileges

Pre-deploy (`api.preDeployCommand`) is one `/bin/sh -c '…'` string, because
`VAR=… cmd && …` needs a shell. It runs `momo-migrate` twice against
`MIGRATE_DATABASE_URL` — `MOMO_RUNTIME_ROLE_PROVISION=1` (roles, then exit),
then `MOMO_BOOTSTRAP_RUNTIME_ROLES=0` (verify roles, apply `001..NNN`) — measured
in `server-rust/bins/momo-migrate/src/main.rs`: one process is roles **or**
migrations. Pre-deploy has the private network and the service variables but no
volumes. That is why api carries `MIGRATE_DATABASE_URL` and the role passwords;
the api start command removes them with `env -u` before the server starts, so
the running api holds only `DATABASE_URL` = `momo_app` (`POSTGRES_PASSWORD` is
dropped too, in case every shared variable was shared with api).

`RAILWAY_RUN_UID=0` is a service variable, so pre-deploy runs as root as well.
`momo-migrate` needs no root (it reads the baked SQL and talks to Postgres), so
the pre-deploy string defines `run()`: as root it runs each `momo-migrate`
through `setpriv --reuid=momo --regid=momo --init-groups`, as any other user it
runs it as is.

Drive (attachments): the generator sets `MOMO_DRIVE_ARCHIVE_BACKEND=local` and
`MOMO_DRIVE_LOCAL_DIR=/var/lib/oort/drive`. Give api a volume at
`/var/lib/oort/drive`; without it attachments disappear on every redeploy.
The client uploads with a same-origin `PUT` to
`https://<domain>/__momo_stub/drive/uploads/<capability>` (ADR-0169), so
`Caddyfile.railway` proxies `/__momo_stub/*` to the api; without that handle
the SPA handle takes the `PUT` and answers 405, and the upload never completes
(measured on Railway: upload 405 → complete 404 → message send 409).
Railway volumes mount root-owned and the image runs as uid 10001, which fails
the drive check at boot (`MOMO_DRIVE_LOCAL_DIR could not be created or is not
writable`). Pre-deploy cannot fix it (no volumes there). So api runs with
`RAILWAY_RUN_UID=0`, and its start command creates and chowns the directory,
then `exec setpriv --reuid=momo --regid=momo --init-groups … momo-rust-entrypoint
api` — the server itself runs as uid 10001. The chown is recursive (`chown -R`),
so files a root one-off left behind (a restore, say) are handed back to momo;
it walks the whole volume on every start, which is cheap at team scale. Without `RAILWAY_RUN_UID=0` the start
command refuses with exit 78 and says so. The long-term fix is the same
init-and-drop step in the image entrypoint (#2574).

Attachment cleanup (#4443, ADR-0151 amendment 2): an upload that no message,
scheduled message, huddle transcription or avatar holds is deleted 30 days after
the later of its upload and the last release of a hold. Only the api process can
open this volume, so **on the local backend the api runs the cleanup** (the
notifier does it for a Google Drive). **It ships off.** Until `MOMO_ATTACHMENT_RECLAIM`
is exactly `1` on the api service it deletes nothing; switched off it still writes one
line per tick (every `MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS`, default 600000):
`attachment reclaim dry-run: delete_enabled=false scope=touched looked_at=N workspaces=W
candidates=C bytes=B …`. Before turning it on, run
`psql "$DATABASE_URL" -X -f infra/rust/sql/attachment_reclaim_check.sql` as a superuser (read
only; its header says how to compare with the log line: the log may be smaller than the
SQL's `candidates`, never larger, and a `UNKNOWN` foreign key in section 4 means stop). The
api looks only at workspaces **whose uploads it has served since it started** (it has no
cross-tenant read, and no new `SECURITY DEFINER` was made for it), so an old draft in a
workspace nobody has uploaded to since the last restart stays until somebody does.

relay, webhook-sender, agent-worker, notifier and push-relay write no volume and
run as the image user.

## Push: push-relay + notifier (ADR-0120, ADR-0187 D4)

Both run in this project. push-relay has no public domain; notifier reaches it
at `http://push-relay.railway.internal:28195/v1/push`. push-relay is the only
service that holds the APNs key; notifier holds only this server's Ed25519
signing key.

Railway has no file secrets or bind mounts, and both binaries read their key
from a file. Each start command decodes one **sealed** base64 variable into
`/dev/shm` (tmpfs) under `umask 077`, unsets the variable, and passes the path
(`MOMO_APNS_KEY_PATH`, `MOMO_PUSH_RELAY_PRIVATE_KEY_PATH`). Unless `/dev/shm`
is a writable tmpfs (`stat -f -c %T /dev/shm` = `tmpfs`) the start command
refuses (exit 78) rather than write a key to disk. Holding the `.p8` as a sealed
variable departs from the PushRelay runbook ("a file on the host"); the owner
approved it on 2026-09-23 (ADR-0187 §5, 2차 결재: 「Railway 배포 + APNs 키 변수」).

```sh
# APNs key (the .p8 in ~/.momo-secrets) → sealed variable on push-relay only
base64 < ~/.momo-secrets/<apns-key>.p8 | tr -d '\n'
# this server's relay identity; the private half never leaves this machine + notifier
umask 077; scripts/push_relay_keygen.sh ~/.momo-secrets/railway-relay-key
base64 < ~/.momo-secrets/railway-relay-key/server-ed25519-private.pem | tr -d '\n'
```

| Service | Variable | Value |
|---|---|---|
| push-relay | `APNS_KEY_P8_B64` | sealed: base64 of the APNs AuthKey `.p8` |
| push-relay | `MOMO_APNS_KEY_ID` | the APNs key ID (not in this repo) |
| push-relay | `MOMO_APNS_TEAM_ID` | the Apple Developer team ID (not in this repo) |
| push-relay | `MOMO_RELAY_SERVERS` | `{"oort-team":"<raw Ed25519 public key base64, last line of push_relay_keygen.sh>"}` |
| push-relay | `MOMO_APNS_ENV` | `production` — TestFlight/App Store builds register production tokens; only Xcode/cable (Debug) builds use sandbox, which needs a second relay |
| push-relay | `MOMO_APNS_SENDER` | `live` |
| push-relay | `MOMO_PUSH_RELAY_HOST` | `0.0.0.0` (the compiled default `127.0.0.1` is green to itself and unreachable to notifier) |
| push-relay | `MOMO_PUSH_RELAY_PORT` | `28195` |
| notifier | `RELAY_SIGNING_KEY_B64` | sealed: base64 of `server-ed25519-private.pem` |
| notifier | `PUSH_RELAY_URL` | `http://push-relay.railway.internal:28195/v1/push` |
| notifier | `PUSH_RELAY_SERVER_ID` | `oort-team` — must be the key in `MOMO_RELAY_SERVERS`, or every dispatch is 401 |
| notifier | `MOMO_PUSH_NOTIFIER_ENABLED` | `1` |
| notifier | `MOMO_HUDDLE_SWEEP_DATABASE_URL` | `${{shared.MOMO_APP_DATABASE_URL}}` — the huddle ghost sweep (#2758, ADR-0122 증보 D-H4) writes only through this RLS-bound `momo_app` connection; its own `NOTIFIER_DATABASE_URL` (BYPASSRLS) only reads. The sweep refuses a BYPASSRLS URL here |
| notifier | `MOMO_LIVEKIT_API_KEY` | the api's value (#2759). All three `MOMO_LIVEKIT_*` or none: without them the sweep does not run (and huddles are not configured on the api either) |
| notifier | `MOMO_LIVEKIT_API_SECRET` | sealed: the api's value (#2759) |
| notifier | `MOMO_LIVEKIT_URL` | the api's value (#2759). The sweep calls LiveKit RoomService there (server → LiveKit HTTPS only) |
| notifier | `MOMO_AVATAR_RECLAIM_DATABASE_URL` | (선택) 아바타 Drive 회수 잡(#3284, ADR-0161 증보 2)의 쓰기 연결 — 기본은 위 `MOMO_HUDDLE_SWEEP_DATABASE_URL`(같은 RLS-bound `momo_app`). BYPASSRLS URL 은 거절한다 |
| notifier | `MOMO_ATTACHMENT_RECLAIM_DATABASE_URL` | (선택) 첨부 Drive 회수 잡(#4443, ADR-0151 증보 2)의 쓰기 연결 — 기본은 `MOMO_AVATAR_RECLAIM_DATABASE_URL`, 그다음 위 `MOMO_HUDDLE_SWEEP_DATABASE_URL`(같은 RLS-bound `momo_app`). 후보 목록·건수 집계·삭제가 모두 이 연결의 워크스페이스별 트랜잭션이고(notifier 자신의 연결은 워크스페이스 id만 읽는다), BYPASSRLS URL 은 거절한다. 어떤 메시지·예약·huddle 전사·아바타 객체도 쥐지 않고 업로드(또는 마지막 점유 해제)로부터 30일이 지난 완료 첨부의 Drive 객체와 행을 지운다. **기본 꺼짐**: `MOMO_ATTACHMENT_RECLAIM`이 정확히 `1`일 때만 지우고, 꺼진 채로는 틱마다 dry-run 한 줄만 남긴다(켜기 전 대조는 `infra/rust/sql/attachment_reclaim_check.sql`). 위 Drive 두 값과 같은 조건(Google 백엔드)에서만 돈다 — 기본 `local` 백엔드는 api 프로세스가 같은 일을 한다(api 의 `MOMO_ATTACHMENT_RECLAIM`). 주기 `MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS`(기본 600000), 틱당 `MOMO_ATTACHMENT_RECLAIM_BATCH`(기본 50). 30일은 환경변수가 아니라 상수다. 켠 뒤 끄려면 변수를 `1`이 아닌 값으로 돌린다(아바타 잡과 Drive 값을 공유하므로 Drive 값은 지우지 않는다) |
| notifier | `MOMO_WORK_PERMISSION_SWEEP_DATABASE_URL` | (선택) 작업 권한 요청 만료 잡(#5594, #5614)의 쓰기 연결 — 기본은 `MOMO_SHARE_RETENTION_DATABASE_URL`, 그다음 위 `MOMO_HUDDLE_SWEEP_DATABASE_URL`(같은 RLS-bound `momo_app`). 마감이 지난 요청을 `expired`로 닫고 세션 스레드에 「10분이 지나 이 요청은 닫혔어요」를 쓰는 일은 모두 이 연결의 워크스페이스별 트랜잭션이고, notifier 자신의 연결은 워크스페이스 id만 읽는다(열 세 개). 없으면 잡을 켜지 않는다(결정 라우트가 마감 지난 요청을 스스로 거절한다). BYPASSRLS URL 은 거절한다 |
| notifier | `MOMO_SHARE_RETENTION_DATABASE_URL` | (선택) 공유 세션 보존 잡(#2862, #3377)의 삭제 연결 — 기본은 위 `MOMO_HUDDLE_SWEEP_DATABASE_URL`(같은 RLS-bound `momo_app`). notifier 역할(`NOTIFIER_DATABASE_URL`)에는 DELETE 가 없어 후보 읽기만 하고, 둘 다 없으면 잡을 켜지 않는다. BYPASSRLS URL 은 거절한다. `MOMO_SHARE_RETENTION_INTERVAL_MS`(기본 600000) 로 주기를 바꾼다 |
| notifier | `MOMO_DRIVE_SA_KEY_PATH` / `MOMO_DRIVE_SHARED_DRIVE_ID` | (선택) **Google Drive 백엔드에서만** 회수 잡(아바타, 첨부)이 돈다(api 와 같은 값). 기본 `local` 백엔드(위 Drive 절)는 api 볼륨을 notifier 가 마운트할 수 없어 notifier 는 회수하지 않는다 — 첨부는 api 프로세스가 청소하고(위 Drive 절), 아바타 미디어는 아직 후속 이슈다. 주기 `MOMO_AVATAR_RECLAIM_INTERVAL_MS`(기본 600000), 틱당 `MOMO_AVATAR_RECLAIM_BATCH`(기본 50) |

Check in the Apple Developer portal that the APNs key's environment scope
includes Production.

## Deploy order

The generator needs the public host, and every other service needs the
generator's output, so the domain comes first:

1. Create the project and only the **caddy** service (Dockerfile build). In its
   settings generate the public domain (custom or `*.up.railway.app`) on port
   8080. It does not have to deploy yet.
2. Pick the Postgres password, compose `DATABASE_URL`, run the generator with
   that host as `RAILWAY_PUBLIC_DOMAIN`, paste the output as shared variables
   (Shared variables above), then give caddy its `variables`.
3. Create the other services from `railway.json` (image, start command,
   pre-deploy, volume, `variables`) and deploy them in this order:
4. **postgres** → wait until it accepts connections.
5. **centrifugo**.
6. **api** — pre-deploy runs roles then migrations; the deploy fails if either
   does. Wait for api `/healthz`.
7. **relay**, **webhook-sender**, **agent-worker**, and **hermes** (create the
   `HERMES_API_KEY` shared variable first; read `LOCKGATE ok` in its deploy log).
   - **Upgrading an install that already ran** (#2066): `export
     JWT_HMAC='<the value in use>'` before generating. The generator then emits
     `WEBHOOK_INGRESS_MASTER_KEY` / `OUTBOUND_WEBHOOK_MASTER_KEY` as an explicit
     copy of it (ADR-0004 증보 4 D2(a) — re-issues nothing) and says so on
     stderr. Without it they are fresh randoms and every issued native ingress /
     event-subscription / doorbell secret dies.
   - `GITHUB_APP_MASTER_KEY` (ADR-0205, #3947) reaches **api and agent-worker
     only** (one shared reference, optional: empty ⇒ only the GitHub 알림 surface is
     503; the worker's single GitHub gate opens the App key, #6853). Do not add it
     to relay or any Hermes service. The owner sets the value;
     the generator emits a fresh random for a new project. `MOMO_PUBLIC_BASE_URL`
     (#4221) is api only as well. An install that predates #3947 adds both by
     hand: see "GitHub App on this instance".
   - `OUTBOUND_WEBHOOK_MASTER_KEY` must reach **webhook-sender as well as api**,
     with the same value (the same shared reference). #2066 deleted the
     binary's `JWT_HMAC` fallback: a sender without it refuses to boot, and one
     with a *different* value signs deliveries no subscriber can verify.
8. **push-relay**, then **notifier**. Boot logs name the mode and the registry
   size, never a key: push-relay `starting PushRelay … sender_mode="live"`.
9. **caddy** (re)deploy last; then `https://<domain>/healthz` is the api's JSON.
10. **Client-IP gate** (Public edge → Client-IP gate). Until it passes, do not
    share the claim link and do not invite the team.

## First owner claim

With `--claim`, pre-deploy's second `momo-migrate` issues a one-time owner claim
and prints `MOMO_CLAIM_PATH=/claim/<token>` in the **api pre-deploy log** of
that deployment. The owner opens `https://<domain>/claim/<token>` and sets
their password. The token is a credential: never paste it into chat, issues or
this tree. It lives 24 hours. Later deploys print `bootstrap claim skipped — a
live claim already exists (not reprinted)` while it is live; after it expires,
the next deploy's pre-deploy issues a fresh one. The owner may claim before the
client-IP gate passes; nobody else gets the link until it does.

## Verify

1. Health and doctor:
   ```sh
   curl -fsS "https://$RAILWAY_PUBLIC_DOMAIN/healthz"
   scripts/oort doctor --tier t2 --env ~/.momo-secrets/railway-oort.env --json
   ```
   `public.websocket` sends `Origin: https://<domain>` over HTTP/1.1, so an
   empty or wrong Centrifugo `allowed_origins` fails it (403). From a machine
   outside the project, `public.*`, `stack.healthz` and `stack.agent_port` are
   the meaningful rows: `stack.outbox`, `stack.migrate_idempotency` and
   `roles.momo_notifier` read Postgres at `postgres.railway.internal` and fail
   on the connection there. Run the full doctor as the image one-off inside the
   project (`docs/SELF_HOST_AGENT.md` §3.4 Day-2). An image's own
   `scripts/oort` is that image's version: the Origin-sending
   `public.websocket` is in images built after #2205.
2. After the owner claim, by hand — the doctor cannot see these, because every
   response that carries them needs a signed-in session:
   - the sign-in response's `realtimeWebSocketUrl` is
     `wss://<domain>/connection/websocket` (not `ws://`);
   - a new device-link QR (`deepLink` `server=`) is `https://<domain>`.
3. A WebSocket upgrade with `Origin: https://<domain>` returns 101, a message
   typed in one browser tab arrives in a second tab in real time, and an
   attachment uploaded before a redeploy still opens after it.
4. **Client-IP gate** (Public edge → Client-IP gate). It must PASS before the
   claim link is shared or the team is invited; repeat it about two weeks
   later.

## GitHub App on this instance (ADR-0205, #4221)

The GitHub surface (`/v1/integrations/github/*`) reads two **api** variables.
`MOMO_PUBLIC_BASE_URL` is api only; `GITHUB_APP_MASTER_KEY` is also on
**agent-worker**, whose single GitHub gate is the one code that opens the App's
private key (ADR-0205 증보 2026-12-10 §2-3, #6853). No other service holds either:
`check_railway_catalog.py` walks every service of the catalog, by name and by
`${{shared.GITHUB_APP_MASTER_KEY}}` reference.

- `GITHUB_APP_MASTER_KEY` = `${{shared.GITHUB_APP_MASTER_KEY}}`: the key that
  seals the App's private key and webhook secret in the database. Absent, the
  GitHub routes answer 503 (an unsigned webhook is refused with 401 first) and
  every other route is untouched. It must differ from `JWT_HMAC`, both webhook
  master keys and the worker-only model master. agent-worker gets the same reference (its GitHub gate; the read
  door there stays shut until `OORT_GITHUB_REPO_READ=1`). It never reaches relay,
  webhook-sender, notifier or the Hermes service (ADR-0203 D6-2).
- `MOMO_PUBLIC_BASE_URL` = `https://${{shared.OORT_SITE_ADDRESS}}`: what the
  App manifest tells GitHub to call (webhook, redirect, setup URL), and the
  origin of the invite links an approval decision answers with (ADR-0186). The
  api reads it only as an absolute `https://` origin with a host; anything else
  is ignored with one startup warning and the App registration answers 409
  `public_address_required`. A wrong host behind a correct prefix is not
  detected by the api at all, which is why the catalog pins the exact
  reference. `OORT_SITE_ADDRESS` is the host the generator derived from
  `RAILWAY_PUBLIC_DOMAIN` (scheme stripped), the one host Caddy serves, so the
  two cannot drift. `MOMO_T3_ENABLED` is not part of this catalog, so the address
  is not handed to a workd (`ready_t3` answers 503 before it reads the URL);
  setting that flag by hand changes this.

**An install that predates #3947** has no `GITHUB_APP_MASTER_KEY` among its
shared variables. Add that one variable by hand. Do not re-render the generator
over live variables: every secret key that is not exported is minted fresh
(`JWT_HMAC`, the Centrifugo secrets, the two
webhook master keys, the database role passwords), which rotates them under a
running instance once pasted. The generator is for a new project.

1. **Key**, in the generator's own shape (`gen()` in
   `scripts/self_host_env.sh`). Nothing can re-derive it and a lost key means
   registering the App again, so keep the file:
   ```sh
   umask 077; mkdir -p ~/.momo-secrets
   openssl rand -hex 24 > ~/.momo-secrets/railway-github-app-master-key
   ```
2. **Shared variable**: Project Settings → Shared Variables → new variable
   `GITHUB_APP_MASTER_KEY` with the file's content. `railway variable set` is
   service-scoped (CLI 4.27 has no shared flag), so this step is the dashboard.
   `pbcopy < ~/.momo-secrets/railway-github-app-master-key` fills the clipboard
   without printing the value; `pbcopy < /dev/null` clears it afterwards.
3. **api references**, single-quoted so the shell leaves `${{ }}` alone, with
   `--skip-deploys` so setting them does not redeploy the running image. Run it
   from a directory linked to the team project; `railway status` names the
   project and environment it will change (`-s api` assumes the service is
   named `api`):
   ```sh
   railway variable set 'GITHUB_APP_MASTER_KEY=${{shared.GITHUB_APP_MASTER_KEY}}' \
     'MOMO_PUBLIC_BASE_URL=https://${{shared.OORT_SITE_ADDRESS}}' -s api --skip-deploys
   ```
   They take effect with the next api deployment, the one that carries the
   image with the GitHub routes. That the CLI stores `${{shared.…}}` as a live
   reference is not verifiable from the repo; the api service's Variables tab
   takes the same two values. If `OORT_SITE_ADDRESS` is not the bare host,
   type `https://<domain>` for `MOMO_PUBLIC_BASE_URL` instead.
   An install made before #6853 also gives agent-worker the key (its GitHub
   gate; nothing there reads a repository until `OORT_GITHUB_REPO_READ=1`):
   ```sh
   railway variable set 'GITHUB_APP_MASTER_KEY=${{shared.GITHUB_APP_MASTER_KEY}}' -s agent-worker --skip-deploys
   ```
4. **After that deployment** (`<domain>` is the caddy public host):
   - As the instance operator, `GET /v1/integrations/github/app` answers 200
     with `masterKeyConfigured` and `publicAddressConfigured` both `true`. The
     second only proves an `https://` prefix and a host.
   - The value itself, with no bearer and nothing written:
     ```sh
     curl -si "https://<domain>/v1/integrations/github/setup" | grep -i '^location:'
     ```
     is `location: https://<domain>/?githubInstall=invalid_request` (status 303).
     503 means no key, 409 means no usable address.
   - An unsigned request is refused before the key is consulted:
     ```sh
     curl -s -o /dev/null -w '%{http_code}\n' -X POST "https://<domain>/v1/integrations/github/webhook"
     ```
     prints `401`.
5. Registering the App itself (GitHub's manifest screen) is the owner's step in
   oort, not part of this catalog.

## Backups and upgrades

- Volumes: enable Railway volume backups on **postgres**, **api** and **hermes**
  (plan permitting). Hermes' volume is not in `oort backup`.
- Logical dump: `scripts/oort backup --tier t2 --env <env>` as a one-off from
  the image (dump uses `MIGRATE_DATABASE_URL` only); restore one into an
  isolated local PG and compare row counts.
- Upgrade: move the digest in `releases/latest.json`, then every oort-image
  service and `Dockerfile.caddy`, and redeploy **relay first**:
  1. Deploy **relay** on the new digest.
  2. Check that the old relay is off: the service has one running deployment and
     it is the new one. A new relay that is up is not enough.
  3. Deploy **api** (pre-deploy migrates), then the rest, and re-run Verify.

  An old relay drops the rows with which a new api ends the realtime
  subscriptions of people who left a room or were removed (#5393): they would
  keep receiving it until they reconnect. If the two did overlap, or the new
  relay needs a migration that api's pre-deploy has not run yet, follow
  `docs/RELEASING.md` §8.
- Roll back by redeploying the previous digest, **api first, relay last**;
  migrations are forward-only, so restore the dump if a migration must be undone.

## Not verifiable from the repo

- How Railway splits a start command into argv (the commands assume shell-word
  splitting with single quotes kept).
- Whether the Raw Editor strips dotenv quotes (see Shared variables).
- The hermes start command on a fresh Railway service (the `hermes-kwak`
  service of #3952 ran the same shape; this template's `hermes` was checked only
  against the catalog rules and the local compose twin), and `::` binding.
- That `/dev/shm` is present and writable on Railway (the start commands refuse
  without it).
- What Railway's edge puts in `X-Real-IP` (on the CDN path it is reported to
  be the CDN edge's address) and the edge's peer ranges. The client-IP gate
  measures the first; the temporary access log under "If the gate fails" shows
  the second.

Do not paste platform secrets into chat, issues, or the tree. Fixture host in
tests is `example.test`.


### Model master isolation (ADR-0228 D4)

Set `PROVIDER_LINK_MASTER_KEY` as a sealed variable on **agent-worker** alone.
For an existing deployment, copy the exact value from the old shared variable
to that service before removing the API binding and the shared variable.
Keep the installation ID and generation unchanged. Redeploy both services.
The generator never prints this secret. An absent or rejected master closes
model calls and connection tests. Messaging stays available.

This separates service credentials. Someone with project-wide read access,
including a project token, can still obtain both masters and a database copy.
Limit that access and keep recovery material apart from database backups.
