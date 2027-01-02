# Rust 스택 배포 경로 (이미지 + compose)

> **처음 한 번이라면 여기가 아니라 [`docs/SELF_HOST.md`](../../docs/SELF_HOST.md) 다** (#1229).
> 그 문서는 clone에서 브라우저 로그인까지를 명령 셋·분기 0으로 끝낸다. 이 문서는
> **그다음 전부**다 — 마이그레이션 로그 읽는 법, 오너 부트스트랩 계약, Centrifugo
> history로 왕복 증명하기, env 파리티 표, 오버레이 전량, 트러블슈팅.

> ADR-0145 B안 / 배치 **B1.7**. `momo-server`(Rust/Axum) + `momo-relay`를 이미지로 굽고
> prod-형 compose로 띄우는 경로. NCP 런북 `docs/planning/2026-07-30-ncp-rust-smoke-prep.md`
> §1 트리거 3번("Rust 서버 이미지 빌드 → prod compose를 Rust 이미지로 스왑")이 이 디렉터리다.
>
> **범위 = 메신저-부분 smoke.** T3·workd·worker·notifier·web은 아직 Rust로 서지 않았으므로
> 이 스택에 없다(B2+). 여기서 증명하는 것은 `login → send → list` HTTP 왕복과
> `outbox → relay → 실 Centrifugo publish` 왕복까지다.

## 1. 구성 파일

| 파일 | 역할 |
|---|---|
| `server-rust/Dockerfile` | 멀티스테이지 이미지 — 하나의 이미지, 7개 커맨드(`api`/`relay`/`agent-worker`/`webhook-sender`/`notifier`/`migrate`/`web-assets`) |
| `server-rust/docker-entrypoint.sh` | 역할 선택만. prod Swift 이미지와 동일 계약(`command: ["api"]`) |
| `docker-compose.rust.yml` | prod compose 미러: postgres · centrifugo · runtime-roles · migrate · api · relay + 선택 `huddle` LiveKit profile |
| `docker-compose.rust.build.yml` | 로컬 빌드 전용 오버라이드(`build:` 주입). 발행 digest 경로는 이 파일과 `--build`를 둘 다 빼고 이미지를 pull(#1266) |
| `docker-compose.backup.yml` | **운영 전용** PostgreSQL 18+pgBackRest digest, encrypted repo, continuous WAL, signed fresh-evidence migrate gate. 로컬 quickstart는 자동으로 붙이지 않는다(#1330) |
| `postgres-pgbackrest/Dockerfile` | pinned PG18/pgvector 기반 pgBackRest 이미지. 앱 이미지와 별도 digest·SBOM·provenance subject |
| `pgbackrest.conf` / `pgbackrest.s3.override.yml` | 비시크릿 POSIX 기본 repo 계약과 S3-compatible 설정 seam. credential은 고정 secret file만 사용 |
| `backup-preproof.env.example` | 첫 live proof 전에 PostgreSQL service만 pgBackRest image/archive로 바꿀 때 쓰는 일회성 shape. migrate runner 입력은 아님 |
| `backup.env.example` / `pitr-bindings.env.example` | attended runner의 exact two-key backup shape / verifier가 생성하는 exact 19-key signed bindings shape. 세 env 파일의 overlap은 Docker 전 RED |
| `pgbackrest-s3.env.example` | 선택 S3-compatible topology와 owner-only credential-file path shape. secret 값 없음 |
| `rust-smoke.env.example` | env 템플릿. 복사본은 반드시 `*.secrets.env`(레포 전역 gitignore). 셀프호스트 경로는 이 템플릿 대신 `scripts/self_host_env.sh` 가 `local.secrets.env` 를 **생성**한다(#1229) |
| `local.override.yml` + `Caddyfile.local` | **로컬 셀프호스트 엣지**(#1229) — `web-init` + `web`(Caddy `:80`, 루프백 바인딩, ACME 없음). SPA·`/v1`·`/connection` 을 같은 오리진에서 낸다. 정본 절차는 `docs/SELF_HOST.md` |
| `Caddyfile` + `caddy.override.yml` | **공개 엣지 템플릿**(#1926) — 사이트 `{$OORT_SITE_ADDRESS}`, CSP `{$OORT_CSP_CONNECT_SRC}`. env 없으면 기동 거부. 로컬에서는 쓰지 마라. 절차: `docs/SELF_HOST.md` 공개 오리진으로 열기 |
| `docker-compose.lane-phone.yml` | **기본 비활성** MAESTRO 폰 레인 오버레이(#1022) — `mock-hermes` + `agent-worker`의 프로바이더 배선. `clients/mobile/scripts/lane-phone.sh` 전용 |
| `docker-compose.push.yml` | **기본 비활성** ADR-0120 푸시 경로 오버레이 — `push-relay` + `notifier`. `-f`로 명시할 때만 존재한다. 이미지는 #1255 Rust `momo-push-relay`(Swift 빌드는 LS-1에서 삭제; 원본 `f399e417:relay/PushRelay/Dockerfile`) |
| `push-relay.env.example` | 푸시 경로 env 템플릿. `rust-smoke.secrets.env` **위에** 겹쳐 쓴다 |

공개 digest 형상은 현재 `linux/amd64` 하나뿐이고 native `linux/arm64`/Apple
Silicon pull은 지원하지 않는다. 수동 발행은 `main` ref와 GitHub `release`
Environment owner 승인 경계 뒤에만 진행하며, tag가 아니라 pushed digest에 SLSA v1
provenance를 결속한다. `release`는 attended readback에서 required reviewer
`kwakseongjae`(id `87296259`)와 custom `main` branch policy 하나를 확인했다. 첫
workflow dispatch와 공개 GHCR 왕복(발행 · 익명 pull · attestation)은 실측
완료다. 좌표: 원장 #1332 코멘트 2026-08-21, 빌드 커밋 `main=45a154d2`,
attestation 검증 PASS, Apple Silicon native pull 불가(amd64 단일, 실측
2026-08-21).

로컬 quickstart의 named PostgreSQL volume은 production backup이 아니다. 실제 운영
migrate는 `docker-compose.backup.yml`의 continuous WAL + encrypted pgBackRest repo와
[`docs/runbooks/pgbackrest-pitr.md`](../../docs/runbooks/pgbackrest-pitr.md)가 생성한
서명된 fresh evidence를 요구한다. 이 오버레이 없이 staging/production migrate를
실행하면 fail-closed하는 것이 정상이다.

푸시 오버레이는 `docker-compose.rust.yml`을 **한 줄도 바꾸지 않는다** — 평소의
`momorust up -d`는 relay를 띄우지도, 새 변수에서 깨지지도 않는다. 절차는
`docs/cicd/12-push-relay-deploy-runbook.md`.

폰 레인 오버레이도 같은 규율이다. 베이스가 **배포 compose의 미러**라는 사실이 그
스택으로 검수하는 유일한 이유이므로, 목 프로바이더(python 픽스처)는 베이스에 들어가지
않고 오버레이에만 산다. 레인이 이 디렉터리를 쓰는 이유와 함정은
`clients/mobile/scripts/lane-phone.sh` 머리말에 있다.

이미지 안에 들어가는 것: 바이너리 3종, `server/Migrations/*.sql`(그대로 복사),
`infra/rust/sql/bootstrap_roles.sql`, `infra/rust/sql/bootstrap_runtime_roles.sql`,
`infra/rust/sql/set_initial_owner.sql`, `infra/rust/sql/bootstrap_owner_if_absent.sql`(#1227),
LICENSE/NOTICE. 런타임 베이스는
`debian:bookworm-slim` + PGDG **`postgresql-client-18`** (핀 `18.6-1.pgdg12+2`) +
**`python3`**(json) — 마이그레이션 러너가 psql로 shell-out 하기 때문이고(002/006/012가
psql 메타커맨드 `\if`/`\getenv`를 쓴다. B0 교훈), T2 이미지 안 `oort backup` /
`oort doctor --json` 이 PG18 서버에 대해 돌아야 하기 때문이다(#2346). bookworm
기본 `postgresql-client` 는 15.x 라 `pg_dump` 가 PG18 을 거부한다.

## 2. 준비

```sh
cp infra/rust/rust-smoke.env.example infra/rust/rust-smoke.secrets.env
# change-me-* 전부 교체:      openssl rand -hex 24
# 첫 로그인 2줄도 채운다:      MOMO_INITIAL_OWNER_EMAIL / MOMO_INITIAL_OWNER_PASSWORD
```

**첫 로그인 2줄은 선택이 아니다**(#1227). 마이그레이션 012가 시드 오너의 공개
비밀번호를 잠그므로(fail-closed이고, 옳다) 그 둘을 비운 채 마이그레이션한 DB에는
**쓸 수 있는 자격증명이 하나도 없다** — API는 healthy한데 모든 로그인이
`invalid credentials`이고, 재마이그레이션으로는 복구되지 않는다(`applied=0 skipped=N`,
2026-08-10 실측). 채워 두면 `up -d`의 `migrate` 서비스가 첫 부팅에 로그인을 만든다.
계약은 §4-2.

LiveKit 세 줄(`MOMO_LIVEKIT_API_KEY` · `MOMO_LIVEKIT_API_SECRET` · `MOMO_LIVEKIT_URL`)은
템플릿에 빈 값으로 있고, 그대로 둔다. `--profile huddle`을 고르기 전까지 compose
보간이 이 값을 요구하지 않는다(#1781). 허들을 켤 때는 §4-6.

주의: `MOMO_APP_POSTGRES_PASSWORD` / `RELAY_POSTGRES_PASSWORD` 값은
`MOMO_APP_DATABASE_URL` / `RELAY_DATABASE_URL` 안의 비밀번호와 **같아야** 한다
(runtime-roles가 전자로 롤 비번을 세팅하고, api/relay가 후자로 접속한다).

편의상 아래 절차는 이 별칭을 쓴다:

```sh
alias momorust='docker compose --env-file infra/rust/rust-smoke.secrets.env \
  -f infra/rust/docker-compose.rust.yml'
alias momorustbuild='docker compose --env-file infra/rust/rust-smoke.secrets.env \
  -f infra/rust/docker-compose.rust.yml -f infra/rust/docker-compose.rust.build.yml'
```

## 3. 로컬 기동

아래는 **로컬 smoke**다. 복사한 env에서 `MOMO_MIGRATE_ENV=development`를
명시해야 하며, 이는 named volume을 production backup이라고 간주하지 않는 warning
posture다. `staging`/`production` 값을 유지하면 raw base compose의 migrate가 PITR
mode 부재를 이름 대고 거절한다. 공개 설치·업그레이드는 이 절차를 쓰지 않고
`docker-compose.backup.yml` + [PITR 런북](../../docs/runbooks/pgbackrest-pitr.md)을 쓴다.

```sh
# (0) 정적 검증 — 데몬 없이 렌더만
momorust config >/dev/null && echo "compose OK"

# (1) 빌드 (컨텍스트 = 레포 루트)
momorustbuild build            # 또는: docker build -f server-rust/Dockerfile -t momo-rust:dev .

# (2) 기동 — depends_on이 순서를 강제한다:
#     postgres(healthy) → runtime-roles(완료) → migrate(완료) → api/relay
#     huddle profile 없음: LiveKit 키를 채우지 않아도 뜬다(#1781).
momorustbuild up -d

# (3) 마이그레이션 증거
momorust logs migrate
#   + APPLY 001_init.sql … 059_…
#   [migrate] (apply) applied=59 skipped=0 total=59
#   [migrate] IDEMPOTENCY_OK second-pass applied=0 skipped=59
#   NOTICE:  MOMO_BOOTSTRAP_OWNER=created bootstrap owner password set from the environment
#   [migrate] bootstrap owner reconciled (see MOMO_BOOTSTRAP_OWNER notice above)
```

마지막 두 줄이 §2에서 채운 첫 로그인이다. 2회차부터는 `MOMO_BOOTSTRAP_OWNER=skipped`로
바뀌고, 둘을 비워 뒀다면 `[migrate] no bootstrap owner requested …`가 대신 나온다 —
그 경우 스택은 healthy하지만 아무도 로그인할 수 없다(§4-2).

`migrate` 서비스는 `MOMO_BOOTSTRAP_RUNTIME_ROLES=0`으로 돌기 때문에 네 런타임 롤이
정확한 least-privilege 자세로 존재하지 않으면 **마이그레이션을 거부한다**(prod와 동일).
즉 `infra/rust/sql/bootstrap_roles.sql`의 공개 dev 비밀번호는 이 스택에 절대 적용되지 않는다.

## 4. Smoke 곡선

### 4-1. health

```sh
curl -fsS http://127.0.0.1:8080/healthz
# {"status":"ok","service":"momo-server","database":"ok"}
```

### 4-2. 로그인 자격 (#1227)

기본 시드 모드는 `none`이고, 마이그레이션 012가 시드 오너의 공개 비밀번호를 잠근다
(fail-closed). **정본 경로는 §2에서 env 2줄을 채우는 것이고, 그러면 `up -d`가 끝나는
순간 로그인이 존재한다** — 별도 명령이 없다.

| env 상태 | `migrate`가 하는 일 | 로그 |
|---|---|---|
| 둘 다 채움, DB에 쓸 수 있는 비번 없음 | 오너 비번을 **1회** 기록 | `MOMO_BOOTSTRAP_OWNER=created` |
| 둘 다 채움, 이미 비번 있음 | **아무것도 안 함**(멱등) | `MOMO_BOOTSTRAP_OWNER=skipped` |
| 둘 다 빔 | 아무것도 안 함 — 012의 잠금 유지 | `no bootstrap owner requested …` |
| 하나만 채움 | **exit 2**, 스택 기동 중단 | `must be set together` |
| 대문자·공백 섞인 이메일 | **exit 2**, 스택 기동 중단 | `must already be trimmed and lowercase` |

마지막 행은 2026-08-10 실측으로 추가됐다: 자격증명은 `lower(btrim(...))`로 저장되는데
로그인 조회는 `WHERE h.email = $2`로 **그대로 비교**한다(`momo-messaging::identity`).
그래서 `Owner@Example.com`을 넣으면 오너 행은 생기는데 그 주소로는 영영 로그인되지
않는다 — #1227이 없애려는 바로 그 실패다. 조용히 소문자로 바꿔 쓰는 대신 부팅에서
거부하고, 통하는 철자를 에러 메시지에 보여준다. (로그인 조회 쪽 비대칭 자체는 이
티켓 범위 밖 — 적립 보고.)

두 번째 행이 계약의 핵심이다. `migrate`는 `up -d`마다 다시 돌기 때문에, 재부팅이
**바꿔 놓은 비밀번호를 되돌리거나 세션을 로그아웃시키면 안 된다.** 그래서 boot 경로는
쓸 수 있는 비번이 없을 때만 쓰는 전용 파일(`infra/rust/sql/bootstrap_owner_if_absent.sql`)을
쓰고, 네 번째 행은 조용한 "off"가 아니라 exit 2다 — 반만 채운 env를 off로 읽으면
초록색 부팅 로그 뒤에서 잠기게 된다.

**의도적 회전(rotation)은 별개 명령이다.** 이쪽은 항상 덮어쓰고 **활성 세션을 전부
무효화**한다(prod와 같은 경로, MOMO-561):

```sh
MOMO_INITIAL_OWNER_EMAIL=owner@example.com \
MOMO_INITIAL_OWNER_PASSWORD='<generated>' \
  momorust run --rm -e MOMO_INITIAL_OWNER_EMAIL -e MOMO_INITIAL_OWNER_PASSWORD \
  migrate set-owner
# [migrate] bootstrap owner credentials updated (no value printed)
```

어느 경로든 값은 `\getenv`로만 psql에 들어가므로 argv·stdout·SQL 소스 어디에도
비밀번호가 남지 않는다(ADR-0004).

(로컬 전용 대안: `MOMO_AGENT_SEED_MODE=e2e`로 fresh 볼륨에서 기동하면 시드 오너
`demo@momo.local` / `dev-password`가 살아 있다. **공개 비밀번호이므로 NCP 금지.**)

재현 검증기: `scripts/verify_owner_bootstrap_rust.sh`(깨끗한 DB → 문서 경로 부팅 →
실제 로그인 → 재실행 멱등 → env 없이 기동 시 fail-closed까지 한 번에 증명한다).

### 4-3. login → send → list

```sh
API=http://127.0.0.1:8080
WS=00000000-0000-7000-8000-000000000001      # 시드 워크스페이스
CH=00000000-0000-7000-8000-000000000201      # 시드 #general

# login
TOKEN=$(curl -fsS -X POST "$API/v1/auth/login" \
  -H 'content-type: application/json' \
  -d '{"email":"owner@example.com","password":"<generated>"}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["accessToken"])')

# send  → 응답의 seq 가 갭리스 발급 결과(불변식 #4)
curl -fsS -X POST "$API/v1/workspaces/$WS/channels/$CH/messages" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"clientMsgId\":\"$(uuidgen | tr 'A-Z' 'a-z')\",\"type\":\"text\",\"body\":\"b1.7 smoke\"}"

# list  → 방금 보낸 메시지가 messages[]에 있어야 한다
curl -fsS "$API/v1/workspaces/$WS/channels/$CH/messages?limit=10" \
  -H "authorization: Bearer $TOKEN"
```

### 4-4. relay → 실 Centrifugo publish

relay는 워크스페이스에서 유일한 Centrifugo writer다(불변식 #2). 구독 클라이언트 없이
**Centrifugo 자신의 history**로 왕복을 증명한다 — `ch` 네임스페이스는 history_size=300:

```sh
curl -fsS -X POST http://127.0.0.1:8000/api/history \
  -H "X-API-Key: $CENT_API_KEY" -H 'content-type: application/json' \
  -d "{\"channel\":\"ch:ws$WS.$CH\",\"limit\":10}"
```

`result.publications[]`에 방금 보낸 메시지가 있고 `version`이 4-3의 `seq`와 같아야 한다
(relay가 `version=seq`, `idempotency_key="<channel>:<seq>"`로 publish한다).
채널 문자열 형식은 `ch:ws<workspace-uuid>.<channel-uuid>`이며 Centrifugo `ch` 네임스페이스
정규식과 일치해야 한다.

`momorust logs relay`에는 `published` 로그가 남고, DB에서는 해당 outbox 행이 `done`이다:

```sh
momorust exec postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "SELECT kind, status, count(*) FROM outbox GROUP BY 1,2;"
```

### 4-5. 로그 시크릿 0

```sh
momorust logs | grep -Ei 'jwt_hmac|cent_api_key|password|postgres://' && echo "LEAK" || echo "clean"
```

`api`/`relay`는 부팅 시 **모양만** 로깅한다(호스트·포트·DB 이름·Centrifugo API URL).
`migrate`는 롤 비번과 오너 비번을 `\getenv`로만 넘기므로 argv·stdout 어디에도 값이 없다.

### 4-6. 선택 허들 / LiveKit profile (ADR-0122)

허들은 self-host 선택 기능이다. 기본 스택에서 LiveKit은 뜨지 않으며, API의
`MOMO_LIVEKIT_API_KEY` · `MOMO_LIVEKIT_API_SECRET` · `MOMO_LIVEKIT_URL` 중 하나라도
비었거나 URL이 유효하지 않으면 네 허들 REST가 모두 503 `허들 미구성`으로 닫힌다.
나머지 API는 계속 동작한다.

`rust-smoke.secrets.env`의 세 값을 채우고 다음처럼 profile을 명시한다. 키와 secret은
LiveKit service와 API token issuer가 같은 값을 받으며, real secret은 커밋하지 않는다.
profile을 켠 뒤에도 compose 보간은 `${VAR:-}`라 빈 값으로 `config`는 통과한다. 컨테이너
entrypoint의 셸 `:?`가 키 없이 livekit을 띄우는 것을 막는다(#1781).

```sh
momorust --profile huddle up -d livekit api
momorust ps livekit api
```

호스트 노출은 signalling `LIVEKIT_PORT`(기본 7880), RTC TCP
`LIVEKIT_RTC_TCP_PORT`(7881), UDP `LIVEKIT_RTC_UDP_START`~`LIVEKIT_RTC_UDP_END`
(50000~50199)로 제한된다. 공용 배포의 `MOMO_LIVEKIT_URL`은 브라우저/앱이 닿는
`wss://` 주소여야 한다. 실제 JWT 수용 검증은 `scripts/verify_huddle_livekit.sh`,
PG/RLS lifecycle 검증은 `scripts/verify_huddle_lifecycle.sh`가 담당한다.

## 5. 정지 / 청소

```sh
momorust down            # 컨테이너만
momorust down -v         # 볼륨(momo-rust-pgdata)까지 — fresh 마이그레이션 재현용
```

volume 기본 이름은 **프로젝트 스코프**다: `${COMPOSE_PROJECT_NAME:-momo-rust}-pgdata`.
이 런북의 기본 프로젝트명이 `momo-rust`이므로 기본 이름은 `momo-rust-pgdata`이고
prod(`momo-pgdata`)와 분리돼 있다. 다른 프로젝트명으로 띄우면 볼륨도 함께 갈라지므로
(#1238) 워크트리·게이트의 `down -v`가 남의 DB를 지우지 않는다 — 격리하려면 `-p` 또는
`COMPOSE_PROJECT_NAME`을 주면 되고, 명시 이름이 필요하면 `DB_VOLUME_NAME`이 이긴다.
모든 서비스에 janitor 라벨이 붙어 있어 프로젝트 라벨로 회수된다.

## 6. NCP 런북과의 연결

`docs/planning/2026-07-30-ncp-rust-smoke-prep.md` §3 절차 대응:

| 런북 단계 | 이 디렉터리에서 |
|---|---|
| 3-1 이미지 퍼블리시 확인 | 수동 `publish-images.yml`이 `main`+`release` 승인 경계에서 `server-rust/Dockerfile`를 native `linux/amd64`로 빌드하고 pushed digest에 SLSA v1 provenance를 발급하는 경로는 #1266에서 정본화. arm64는 미지원. 실 dispatch·digest 핀·익명 pull·attestation 검증은 실측 완료(원장 #1332 코멘트 2026-08-21 · 패키지 public · digest 2본 attestation PASS · amd64 단일) |
| 3-3 Docker 설치 | 그대로 |
| 3-4 스택 기동 | 셀프호스트는 `scripts/self_host_env.sh --compose …`가 generated env·canonical file set을 ambient override 없이 실행한다. 발행 모드는 build 오버레이 없이 exact digest pull |
| 3-5 마이그레이션 001~059 | `migrate` 서비스(psql 러너). seed 모드는 NCP에서 `none` |
| 3-6 BYOC/T3 smoke | **아직 불가** — T3(B2)·workd(B5)가 Rust로 서야 한다. 이 배치는 메신저 부분까지 |

api·centrifugo 포트는 compose가 loopback에만 바인딩한다. NCP에서는 SSH 터널로 접근하고,
공개 노출은 `docs/SELF_HOST.md` 공개 오리진으로 열기(`caddy.override.yml` + env 2키)다.

## 7. env 파리티 (정본 = 삭제된 Swift prod compose `f399e417:infra/prod/docker-compose.prod.yml`의 env 이름)

Rust 바이너리는 prod compose가 쓰는 **이름 그대로** 읽는다.

| prod api env | Rust momo-server | 비고 |
|---|---|---|
| `MOMO_ENV` | ✅ `environment` | 로그 컨텍스트 |
| `HOST` / `PORT` | ✅ | 기본 `0.0.0.0:8080` |
| `DATABASE_URL` | ✅ (momo_app 풀) | `POSTGRES_*` 조각은 폴백 |
| `JWT_HMAC` | ✅ **정본 이름** | `MOMO_JWT_SECRET`은 하위호환 폴백(둘 다 있으면 `JWT_HMAC` 승) |
| `MOMO_CENTRIFUGO_WS_URL` | ✅ `realtime_ws_url` | ADR-0110 유일 권위 |
| `LOG_LEVEL` | ✅ (`RUST_LOG` 우선) | B1.7 전에는 무시되던 값 |
| `CENT_TOKEN_HMAC` / `CENT_PROXY_SECRET` | ✅ `realtime` (B4) | 브로커의 **인가** 절반: 연결 토큰 서명 + subscribe 프록시 인증. 둘 다 publish 권한은 없다 |
| `CENT_API_URL` / `CENT_API_KEY` | ✅ `ephemeral` (SRV-T2 / ADR-0149) | 브로커의 **발행** 절반. 이 줄은 "momo-server에는 HTTP 클라이언트가 없다(불변식 #2)"라서 오래 미소비였고, **ADR-0149가 그 문장을 바꾼 결정**이다 — 「작성 중」은 outbox를 못 탄다(타이퍼 1명 5분이면 절대 안 읽힐 100행). 대신 이미지 안에서 Centrifugo에 닿을 수 있는 코드는 `momo-ephemeral` 하나뿐이고 그 crate의 전 API는 봉인된 `EphemeralSignal`만 받는다. **미설정이 지원되는 기본값**: 휘발 라우트 2개만 503, 나머지는 무변경 |
| `MOMO_EPHEMERAL_PER_CHANNEL`·`MOMO_EPHEMERAL_PER_MEMBER`·`MOMO_EPHEMERAL_GRANT_LIMIT`·`MOMO_EPHEMERAL_WINDOW_SECONDS` | ✅ `ephemeral` (선택) | ADR-0149 가드 5. 기본 30·120·10 / 60s. 0=해당 축 비활성 |
| `WEBHOOK_INGRESS_MASTER_KEY` | ✅ `webhook` (ADR-0004 증보 4 / #2066) | 인바운드(ADR-0115 native) ingress secret 파생 루트. **필수**(`${VAR:?}`) — `JWT_HMAC` 폴백은 삭제됐다. 이 키를 바꾸면 발급된 native secret 전원이 무효가 되므로, 기존 설치는 `scripts/oort upgrade` 가 **현재 유효값의 복사**로 백필한다(재발급 0) |
| `OUTBOUND_WEBHOOK_MASTER_KEY` | ✅ `webhook` (#1222, ADR-0004 증보 4) | 이벤트구독·doorbell **발신** secret 파생 루트. 위와 같은 규칙으로 **필수**다. #2066 이전에는 api 가 이 변수를 아예 받지 못해 `JWT_HMAC` 으로 파생했고, 운영자가 값을 설정하면 api 가 노출한 secret 과 `webhook-sender` 가 서명한 secret 이 어긋났다 |
| `MOMO_EVENT_SUBSCRIPTION_ALLOW_HTTP` | ✅ `webhook` (#1222, 선택) | `MOMO_ENV=local` **이면서** 이 값이 `1` 일 때만 `http://` 목적지를 받는다. 두 조건을 다 요구하므로 staging/prod 에서는 이 플래그가 효력을 가질 수 없다 |
| `GITHUB_APP_MASTER_KEY` | ✅ `api` · `agent-worker` 만 (ADR-0205 D1 / #3947, 증보 2026-12-10 §2-3 / #6853) | GitHub 앱 개인키·webhook secret 을 DB 에 봉인하는 독립 키. **선택**(`${VAR:-}`) — 비어 있으면 GitHub 알림 표면만 503 이고 나머지 라우트는 그대로다. JWT·웹훅 두 키와 같은 값이면 API 기동 거부. `agent-worker` 에는 같은 식으로 넘긴다 — 앱 개인키를 여는 코드는 worker 의 GitHub 문 한 곳뿐이다(그 문의 저장소 읽기는 `OORT_GITHUB_REPO_READ=1` 일 때만 열리고 처음 값은 꺼짐). Hermes 에는 넘기지 않는다(ADR-0203 D6-2) |
| `OORT_STATUS_ENABLED`·`OORT_STATUS_TOKEN` | ✅ `api` 만 (ADR-0234 D1 / #6713) | 설치 상태 주소(`GET /v1/status`) 스위치와 읽기 전용 운영자 상태 토큰. 기본 **off**(`${VAR:-}`): 정확히 `true`일 때만 `/v1/status`를 마운트하고 끄면 없는 경로와 같은 404다. 토큰을 설정하면 기동 시 최소 32바이트·약한 문자열·기존 마스터 키/루트 비밀 재사용을 거부한다. 서버 비밀 값(`JWT_HMAC`·웹훅 두 키·`GITHUB_APP_MASTER_KEY`·`MODEL_VAULT_INTERNAL_AUTH_KEY`·`OORT_STATUS_TOKEN`)은 서로 모두 달라야 한다 — 한 목록에서 짝마다 견주고, 같은 짝이 있으면 두 이름만 알리고 기동을 거부한다(값은 싣지 않음, #6942). 예외는 웹훅 두 키가 `JWT_HMAC` 복사본인 이행 창(ADR-0004 증보 4 D2(a)) 하나로, 지금처럼 경고만 한다. `relay`·`webhook-sender`·`agent-worker`·`notifier`·Hermes에는 넘기지 않는다 |
| `OORT_METRICS_ENABLED` | ✅ `api` 만 (ADR-0234 D3 / #6857) | 지표 주소(`GET /metrics`, 프로메테우스 글 꼴) 스위치. 기본 **off**(`${VAR:-}`): 정확히 `true`이고 `OORT_STATUS_TOKEN`이 있을 때만 마운트하고, 그 밖에는 없는 경로와 같은 404다. 토큰 없이 `true`면 기동을 거부한다. `X-Oort-Status-Token`으로만 열리고(없음·틀림·`Authorization` 헤더는 401 + IP별 제한), 엣지 Caddyfile 네 벌은 `/metrics*`를 403으로 막는다. 사설망에서만 긁는다 |
| `LOG_FORMAT` | ✅ `api` 만 (ADR-0234 D3 / #6857) | api 로그 꼴. 비우거나 `text` = 지금의 사람 읽기 꼴, `json` = 한 줄에 JSON 하나. 그 밖의 값이면 글 꼴로 뜨고 경고 한 줄을 남긴다. 비밀 가리기는 두 꼴이 같다(필드를 같은 `Debug`/`Display`로 읽음) |
| `OORT_STATUS_DISABLED_WORKERS` | ✅ `api` 만 (ADR-0234 D1 / #6713) | 이 설치가 띄우지 않는 워커(쉼표 목록: `webhook-sender`·`notifier`·`agent-worker`). 목록의 워커는 상태 판정에서 빠져, 옛 박동 줄이 남아 있어도 `inactive`(꺼 둠)로 보이고 장애로 세지 않는다(예: 푸시 오버레이를 내렸으면 `notifier`). `relay`나 모르는 이름이 있으면 기동을 거부한다. 기본 빈값(`${VAR:-}`) |
| `MOMO_INSTANCE_ID`·`MODEL_VAULT_MASTER_KEY_REF`·`MODEL_VAULT_WRAP_GENERATION` | ✅ `api`·`agent-worker` (ADR-0228 D4 / #6476·#6552) | 모델 금고 새 봉투의 설치 식별자·키 참조·포장 세대 설정. `MOMO_INSTANCE_ID`는 `self_host_env.sh`가 생성하며 `api`와 `agent-worker`가 같은 출처에서 받는다. 값 끝의 줄바꿈(`\r`/`\n`)이나 제어 문자가 들어 있으면 기본값으로 넘어가지 않고 부팅을 멈춘다 |
| `MODEL_VAULT_INTERNAL_AUTH_KEY`·`MODEL_VAULT_SEAL_ORIGIN`·`MODEL_VAULT_SEAL_HOST`·`MODEL_VAULT_SEAL_PORT` | ✅ `api`·`agent-worker` (ADR-0228 D4 금1 ②-1 / #6665) | `api`가 모델 키를 직접 봉인하지 않고 사설망(`http://agent-worker:8091`, host-network는 `127.0.0.1:8091`)을 거쳐 `agent-worker`에 봉인을 위임할 때 쓰는 내부 인증 키와 주소. `agent-worker`는 공개 포트를 열지 않으며, 모델 마스터와 내부 인증 키가 같으면 모델 기능을 닫아요. 이 문으로 모델 키 평문이 `api`에서 `agent-worker`로 지나가요. 서명은 진본성 · 신선도만 지키고 기밀성은 망이 지켜요: 둘은 같은 호스트나 암호화된 비공개 망에서만 두고, 다른 호스트로 나누려면 `https` 주소를 써요. `agent-worker`는 이 포트를 열지 못하면 기동하지 않아요: 8091을 다른 프로그램이 쓰고 있으면 `agent-worker`의 `MODEL_VAULT_SEAL_PORT`와 `api`의 `MODEL_VAULT_SEAL_ORIGIN` 포트를 같은 빈 포트로 함께 바꿔요. |
| `OORT_EXPRESSION_IMAGE_MODEL_OPENAI`·`OORT_EXPRESSION_IMAGE_MODEL_GEMINI`·`RATE_LIMIT_PHOTO_MODEL_PER_MEMBER` | ✅ `agent-worker`(모델 이름 둘) · `api`(한도) (ADR-0228 D4 금1 ②-2b / #7223) | 사진 이모티콘은 이제 `api`가 아니라 `agent-worker`의 안쪽 문이 팀 키를 열고 이미지 모델을 불러요. 그래서 모델 이름을 바꾸는 두 선택 변수는 **`agent-worker`**에 넣어요(`api`에만 넣은 값은 더는 쓰이지 않아요). **업그레이드 영향**: 안쪽 문(위 줄의 값들과 `MOMO_INSTANCE_ID`)이 설정되지 않은 설치는 `GET …/expressions/photo-model`과 사진 보내기가 `503 model_vault_sealer_unavailable`이에요(예전엔 `available:false`이거나 성공했어요). 이 사설 구간으로 사진 · 그림이 지나가고, 키는 지나가지 않아요. `RATE_LIMIT_PHOTO_MODEL_PER_MEMBER`(기본 60초에 30, `0`이면 끔)는 `api`가 회사 확인 읽기마다 쓰는 멤버별 한도예요. |
| `PROVIDER_LINK_MASTER_KEY` | ✅ `agent-worker`만 | 설치기가 만든 전용 파일의 독립 난수. 없으면 모델 기능만 닫는다. |
| `MEMORY_SUMMARY_ENABLED`·`MEMORY_DAILY_TOKEN_CAP` | ✅ `agent-worker`만 (ADR-0196 증보 2026-12-28, #8097) | 고르지 않아도 도는 요약을 운영자가 끄는 스위치(`0`이면 끔, 기본 켬), 공간마다의 하루 토큰 상한(기본 300000). `${VAR:-}` — 비우면 정하지 않은 것과 같다 |
| 이 표에 따로 적지 않은 `AGENT_*`·`HERMES_*`·`MEMORY_*`, 그리고 `MOMO_ARCHIVE_BACKEND`·`MOMO_S3_*`·`MOMO_METRICS_*` | ❌ 미소비 | 해당 기능 배치에서 복귀. **부팅을 막지 않는다** |
| `MOMO_CORS_ALLOWED_ORIGINS` | ✅ `cors` (DESK-1) | MOMO-605 계약 그대로 포팅. 빈값·미설정=미들웨어 미장착=완전 무변경. 이 줄이 "미소비"였던 동안 패키징된 데스크톱은 로그인이 아예 안 됐다 |
| `AGENT_MODEL` | ✅ `agent-worker`와 `api` (ADR-0147 · ADR-0196 증보 2026-12-28, #8097) | 아무도 모델을 고르지 않았을 때 쓰는 이름. OpenAI · Anthropic · xAI · OpenRouter의 주소에는, 이 값이 진짜 이름이면 그 이름이, 비었거나 `hermes-agent` 같은 자리 이름이면 그 회사의 기본 모델이 나간다. 그 밖의 주소(Hermes · 게이트웨이)에서는 요약만 이 값을 보내고(비우면 `hermes-agent`), 에이전트와 코메토는 자기에게 적힌 이름을 앞처럼 그대로 보낸다. `api`는 모델을 부르지 않고 「기본 AI」 답(`GET /v1/provider/default-ai`)에서 같은 이름을 말하므로 둘에 같은 값을 준다. `${VAR:-}` — 비우면 정하지 않은 것과 같다 |
| `OORT_KEY_RELAY_ENABLED` | ✅ `agent-worker`와 `api` (ADR-0135 증보 2027-01-02, #8099) | 기본 **off**. 앞뒤 공백을 뺀 값이 정확히 소문자 `true`일 때만 켬. 켜면 팀 AI 키를 한 목록으로 읽어, 앞의 키가 거절되거나 크레딧이 떨어지거나 답하지 않으면 다음 키로 같은 부탁을 보내고, 고른 모델이 잠깐 안 되면 같은 회사의 값이 같거나 싼 모델이 답한다. 회사가 시작한 답은 다시 보내지 않는다. 끄면 요청의 수와 차례가 앞과 같다. 바뀐 모델이나 회사를 답에 보여 주는 앱이 모두 나가고 이레가 지난 뒤에 켠다. `OORT_LIVE_KEY_FAILOVER_ENABLED=true`이면 꺼진 것으로 읽는다. api와 agent-worker 둘 다 같은 값을 받는다. `${VAR:-}` |
| `MOMO_HOSTED_DELIVERY_ENABLED` | ✅ `agent_port` (HAP-E6) | 기본 off. 소문자 `true` 만 멘션→hosted inbox. 도어벨 선행 게이트. `${VAR:-}` — 미사용 스택에 필수 아님 |
| `MOMO_AI_CONSENT_ENABLED` | 허락 API (ADR-0251) | ADR-0251에 따라 앱 서버를 처음 열 때 소문자 `true`를 써요. DB에 처음 켠 시각을 남겨 생략해도 유지해요. 한 번도 켜지 않으면 세 요청은 404예요. 그전에 만든 공간은 적용일을 정해야 묻고 이후에 만든 공간은 바로 적용해요. |
| `MOMO_AI_CONSENT_LOCAL_ORIGINS` | 직접 처리하는 주소 (ADR-0251) | 외부 회사에 넘기지 않는 서버의 출처만 쉼표로 나눠 적어요. 예를 들어 `https://ai.example:8443`처럼 경로 없이 써요. 생략하면 직접 처리로 보는 곳이 없어요. 알려진 AI 회사의 주소에는 적용하지 않아요. 함께 도는 Hermes의 고정 연결에는 적용하지 않아요. |
| `MOMO_AGENT_INVITES_ENABLED` | ✅ `agent_invites` (ADR-0162 증보 18, #8079) | 기본 off. 소문자 `true` 만 켬이고 `MOMO_HOSTED_DELIVERY_ENABLED=true` 도 있어야 열린다. 끄면 초대 만들기 · 코드 바꾸기 · 첫 접속이 닫히고, 이미 들어온 에이전트는 그대로다. 켜기 전에 푸시 중계를 새 판으로 먼저 올린다. `${VAR:-}` |
| `MOMO_AGENT_WAKE_ENABLED`·`MOMO_AGENT_WAKE_PREVIOUS_SECRET` | ✅ `agent_wake` (ADR-0162 증보 22, #8092) | 기본 **off**. 앞뒤 공백을 뺀 값이 정확히 소문자 `true`일 때만 켬. 켜면 초대 코드를 바꿔 준 답에 신호 주소(`wakePath`)가 실리고, 도구 `oort_wake_setup`이 생기고, `GET /v1/agent-wake`가 열린다. 바깥 에이전트 쪽의 작은 스크립트가 「기다리는 일이 있나」만 보는 읽기 전용 주소다. 끄면 그 주소는 없는 경로와 같은 404이고 답과 도구 목록에서도 빠진다. 사람이 주소를 끝내는 길은 꺼져 있어도 된다. 켠 api는 DB 연결을 셋 더 쓴다(ADR-0245의 연결 셈). 둘째 값은 `JWT_HMAC`을 바꾸는 동안에만 적는 **앞 열쇠**다. 적혀 있으면 앞 열쇠로 만든 주소도 열리고, 지우면 그 에이전트는 주소를 다시 받아야 한다. 둘 다 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_HOSTED_QUICK_ADD_ENABLED` | ✅ `hosted_team_quick_add` (ADR-0162 증보 17, #7505) | 기본 off. 소문자 `true` 만 켬이고 `MOMO_HOSTED_DELIVERY_ENABLED=true` 도 있어야 열린다. 소유자 · 관리자가 자기가 들어 있는 채널에 이미 연결된 팀 에이전트를 바로 넣는다. 끄면 고르기와 넣기가 바로 닫히고(`409 hosted_delivery_disabled`), 이미 넣은 채널은 그대로다. `${VAR:-}` |
| `MOMO_DOORBELL_ENABLED` | ✅ `hosted_agent_doorbell` (ADR-0171) | 기본 off. 소문자 `true` 만 등록 REST. `${VAR:-}` |
| `MOMO_AGENT_PORT_EVENTS_ENABLED`·`MOMO_AGENT_PORT_EVENTS_ALLOWED_HOSTS` | ✅ `agent_port_events` (ADR-0162 증보 12, #6767) | 설치 스위치 기본 off. 소문자 `true` 만 켬 — 꺼지면 에이전트 문에 사건 능력이 없고 사건 메서드는 모르는 메서드와 같은 답이다. 공간 스위치(`PUT /v1/workspaces/{ws}/agent-port-events`, 처음 꺼짐)도 켜져야 열린다. 허용 목록은 받을 호스트 **이름**만(쉼표·공백 구분, 정확히 일치, IP·포트·와일드카드 줄은 버림). 비어 있으면 구독 0. `webhook-sender` 에도 같은 두 값을 준다. `${VAR:-}` |
| `MOMO_SUBSCRIPTION_AGENTS_ENABLED` | ✅ `agent_port` (ADR-0193 D6, #2815) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔(오타가 킬을 무르지 않게). 끄면 구독(`owner_only`) 에이전트 전달·합류 차단, 클라는 `subscriptionAgentsEnabled`로 읽는다. `${VAR:-}` |
| `MOMO_LOGIN_BY_WORKSPACE_NAME` | ✅ `auth_routes` (ADR-0227 D9, #6175) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 끄면 로그인의 `workspace` 칸이 다시 id · 빈칸만 받고 이름(슬러그)은 400이다. 로그인 시도 제한(계정 축, 창 60초 하한)은 이 스위치와 상관없이 늘 켜져 있다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_STICKER_SETS_ENABLED` | ✅ `sticker_sets` (ADR-0218 §23, #8090) | 기본 **off**. 소문자 `true`만 켬. 끄면 세트 길은 모두 404이고, 이미 더한 그림 · 신고 · 아래 차단은 그대로다. 그림을 받으려면 api의 `MOMO_UNFURL_ENABLED=1`도 있어야 한다. `${VAR:-}` |
| `MOMO_STICKERS_BLOCKED` | ✅ `sticker_sets` · notifier (ADR-0218 §23.4, #8090) | 기본 빈값. 모든 공간에서 막을 세트 그림을 `세트/번호`로 쉼표에 이어 적는다(`cats/3,cats/12`). 그 번호의 모든 판을 막는다. 스위치와 상관없이 늘 지킨다. 읽을 수 없는 항목은 로그에 오류로 남고 나머지는 막는다. api와 도는 notifier를 모두 같은 값으로 다시 띄워요. 차례는 상관없어요. 공간에 기록된 차단은 notifier가 맞춘 뒤 풀려요. `${VAR:-}` |
| `MOMO_ATTACHMENT_LIST` | ✅ `attachments` (ADR-0151 증보 11 VD11, #6185) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 끄면 대화의 사진 · 동영상 모아 보기 길(`GET …/channels/{ch}/attachments`)을 얹지 않아 없는 경로와 같은 404이고, 앱은 그 문을 숨긴다. 내용 · 포스터 · 올리기 길은 그대로. 프로세스 시작 때 한 번 읽는다. `${VAR:-}`. 이 길의 멤버별 읽기 예산 `RATE_LIMIT_ATTACHMENT_LIST_PER_MEMBER`(기본 120, `0`이면 끔)도 같은 파일의 `api` 환경으로 전달된다 |
| `MOMO_MESSAGE_REFS_ENABLED` | ✅ `messages`·`agent_port_tools` (ADR-0226 D10, #6366) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 끄면 글 투영·실시간 프레임의 자리표(`refs`)와 히스토리의 푼 답(`resolvedRefs`)을 싣지 않고 풀기 읽기(`POST …/message-refs/resolve`)는 모든 글에 빈 목록을 답한다. 출처 줄·감사 줄 기록은 계속된다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}`. 멤버별 읽기 예산 `RATE_LIMIT_MESSAGE_REF_RESOLVE_PER_MEMBER`(기본 60, `0`이면 끔, 프로세스 안 제한기)도 같은 파일의 `api` 환경으로 전달된다 |
| `MOMO_MESSAGE_REF_PICKS_ENABLED` | ✅ `agent_port_tools` (ADR-0226 증보 E2, #7206) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 끄면 `oort_message_post`의 `refs`를 넣은 글은 닫힌 입력으로 거절하고, 본문의 `{{ref:N}}` 글자는 예전처럼 받는다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_PUSH_REPLY_ENABLED` | ✅ `push_reply` (ADR-0204 증보 7, #6072) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 끄면 잠금 화면 답장 길(`POST …/messages/{id}/push-reply`)이 조회 전 403이 되고, 폰은 답장을 남겨 두었다가 앱이 열릴 때 기존 보내기로 보낸다. 승인 결정은 그대로. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED` | ✅ `agent_port`·`agent-worker` (ADR-0193 증보 2026-10-03 D17·D18, #3397·#3431 결재) | 기본 **off**. 정확히 `true`만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 끄면 `harness: claude_code` 대행 등록이 409 `claude_subscription_agent_paused`이고 Claude 구독 에이전트 행에 `brainUnavailableReason`이 실린다. Codex는 영향 없음. 기존 에이전트의 런타임 차단은 #3397. `${VAR:-}` 끄면 워크스페이스 범위·클라우드 work host(공용 컴퓨터)에는 Claude 작업 시작·입력도 막고 409 `claude_subscription_agent_paused`(#3431). 본인 소유 host는 영향 없음. api와 agent-worker 둘 다 같은 값을 받는다 |
| `AGENT_NAME_CALLS_ENABLED` | api (#8097, ADR-0239 증보 4) | 기본은 꺼져 있어요. 채널과 사람이 셋 이상인 DM에서 이미 참여한 에이전트를 이름으로 부르려면 환경 파일에 `AGENT_NAME_CALLS_ENABLED=true`를 넣고 api 컨테이너를 다시 만들어요. 앞뒤 공백을 뺀 소문자 `true`만 켜져요. 먼저 시험 채널에서 이름과 태그가 같은 답글 위치와 승인 절차를 쓰는지 확인해요. 이름 판정은 토큰을 쓰지 않고 답변은 태그와 같은 한도와 비용을 적용해요. 자동 듣기 설정과 무관해요. 값을 지우고 api를 다시 만들면 새 호출부터 멈춰요. 이미 시작한 일과 사람이 둘 이하인 DM은 그대로예요. |
| `DM_LISTEN_ENABLED`·`DM_LISTEN_DAILY_TOKEN_CAP` | ✅ `agent_mentions`·`dm_speaker`·`agent-worker` (ADR-0217 증보 3, #8097) | 기본 **off**. 앞뒤 공백을 뺀 값이 정확히 소문자 `true`일 때만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 켜면 두 사람이 팀 AI와 함께 쓰는 DM에서, 그 대화의 사람이 고른 대화만, 조용해진 뒤 마지막 12줄을 「기본 AI」 요약 줄의 회사로 보내 답할 말인지 묻고 그렇다면 글 하나로 답한다. 끄면 표시 · 물음 · 답이 모두 멈추고 줄 서 있던 차례도 글 없이 끝난다. api와 agent-worker 둘 다 같은 값을 받는다. 상한(`DM_LISTEN_DAILY_TOKEN_CAP`, agent-worker만)은 워크스페이스마다 하루(UTC) 토큰이고 기본 100000, `0`이면 묻지 않으며 숫자가 아니면 워커가 기동을 거절한다. 일감을 바깥 게이트웨이로 보내면(`AGENT_GATEWAY_MODE=gateway`) 켜도 듣지 않는다. 프로세스 시작 때 한 번 읽는다. 켜는 차례와 세는 법: [team-ai-listen](../../docs/runbooks/team-ai-listen.md). `${VAR:-}` |
| `MOMO_HOSTED_INPLACE_GRANT_ENABLED` | ✅ `agent_mentions`·`approvals`·`hosted_seat_approval` (ADR-0162 증보 5 G5 · 증보 20 SY2, #3857 · #8092) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 켜져 있으면 승인 안 된 채널에서 사람이 호스팅 에이전트를 멘션할 때 안내 줄 대신 그 자리에 「이 채널에서 쓰기」 승인 카드(멈춘 run, job 없음)를 띄우고, 그 채널 멤버인 워크스페이스 관리자가 승인하면 그 채널 하나를 승인하고 job을 한 번 넣는다. 그 관리자가 에이전트를 채널에 직접 앉히면 카드 없이 그 자리에서 승인된다. 끄면 예전 안내 줄이고, 앉히기는 앉히기만 한다. `${VAR:-}` |
| `MOMO_CLOUD_BOX_ENABLED` | ✅ `cloud_boxes` (ADR-0197 M1, #3500) | 기본 **off**. 정확히 `true`만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 끄면 `/v1/workspaces/{ws}/cloud-boxes*` 전부가 DB를 읽기 전에 404다. 워크스페이스별 동의 설정(M5)과는 별개의 서버 스위치이고 런너(M2)는 아직 없다. `${VAR:-}` |
| `MOMO_CHANNEL_ARCHIVE_ENABLED` | ✅ `channels` (ADR-0229 D1-8 · R19 · D3, #6457 · #6489 · #6550) | 기본 **off**. 앞뒤 공백을 제거(`trim`)한 값이 정확히 `true`일 때만 켬(예: `" true\n"` 허용; 미설정·빈값·`True`·`1`·오타는 모두 끔, 프로세스 시작 때 한 번 읽음). 끄면 `POST /v1/workspaces/{ws}/channels/{ch}/archive` · `/unarchive`가 DB를 읽기 전에 404이며 이미 보관된 채널과 마지막 멤버 퇴장 자동 보관은 그대로 유지된다. **켜는 조건:** 보관된 채널에 글 쓰기 · 반응 · 에이전트 호출 · 예약 전송이 모두 닫혔는지 확인한 뒤에만 운영에서 켠다(ADR-0229 R22 · 쓰기를 닫는 칸은 #6666 · #6971로, 읽기 전용 처리는 #7680으로 들어와서 compose가 이 값을 `api`에 넘긴다). `${VAR:-}` |
| `MESSENGER_MAP_ENABLED`·`MOMO_VERSION` | ✅ `agent_port`·`agent-worker` (ADR-0230 증보 2026-12-30, #8097) | 기본 **off**. 앞뒤 공백을 뺀 값이 `true`면 켬, 미설정·빈값·`false`면 끔, 그 밖의 값은 두 프로세스가 기동을 거절한다. 켜면 코메토와 서버가 돌리는 에이전트, 바깥 에이전트(Agent Port)가 `oort_map_search`·`oort_map_read`로 oort 사용법 · 설정 · 새 소식을 찾아 읽는다. 워크스페이스의 글은 읽지 않고, 한 번의 일에 두 도구를 합쳐 3회 · 6,000자까지다(`audit_log`의 `messenger_map.call`). 끄면 도구 · 지시문 · 직접 호출이 함께 닫힌다. `MOMO_VERSION`(예: `0.1.55`)을 적으면 그보다 새 판의 소식은 나오지 않는다. 꺼진 기능을 안내에서 빼려고 agent-worker도 `MOMO_PROJECTS_ENABLED`·`MOMO_SCHEDULER_ENABLED`를 api와 같은 값으로 받는다. 에이전트 초대의 스위치는 api만 받으므로, 초대를 켰으면 agent-worker에 `MESSENGER_MAP_AGENT_INVITES=true`를 준다(아무것도 열지 않고 코메토의 안내에만 넣는다). `${VAR:-}` |
| `MEMORY_TOPIC_READ_ENABLED` | ✅ `memory` (ADR-0196 증보 2026-12-02, #6504) | 기본 **off**. 앞뒤 공백을 뺀 값이 정확히 `true`일 때만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 끄면 팀 기억을 주제로 읽는 길 넷이 없는 길과 같은 404다. 프로세스 시작 때 한 번 읽는다. compose는 `api`에만 넘긴다(`agent-worker`의 주제 도구는 꺼진 채다). `${VAR:-}` |
| `MOMO_DEFAULT_IDENTITY_SEAT` | ✅ `claim` · `workspaces` (#6772) · `default_identity` (#8164) | 기본 **on**. 미설정·빈값·`true`만 켬, 그 밖의 값은 모두 끔. 켜면 첫 주인이 계정을 받을 때와 운영자가 워크스페이스를 더 만들 때 그 워크스페이스에 팀 AI 멤버(코메토 · `cometto`)를 한 번 만들어 기본 채널에 앉힌다. 비밀번호로 새로 설치한 서버의 첫 워크스페이스에는 api가 처음 시작할 때 앉힌다(#8164). 끄면 새 워크스페이스가 이전과 같이 만들어진다. 이미 쓰던 워크스페이스는 어느 쪽이든 저절로 바뀌지 않고, 주인 · 관리자가 `POST …/default-identity`로 앉힌다(이 값은 그 길을 닫지 않는다). 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED` | ✅ `work_item_handoffs` (ADR-0222 F1 · ADR-0229 D3, #6499 · #6564) | 기본 **off**. 정확히 소문자 `true`만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 켜면 공간 퇴장·내보내기 시 열린 일감 인계 대기·홈 채널 관리자 알림·무관리자 안내 줄과 유일 관리자의 채널 이탈·강등 시 무관리자 안내 줄이 동작한다. 꺼진 동안 떠난 담당자의 일감은 나중에 켜도 되짚지 않으며, 끄기 전 만든 인계 대기는 그대로 조회·재배정된다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_WORK_ITEM_FROM_RUN_ENABLED` | ✅ `work_item_follow` (ADR-0222 증보 2026-12-22 K7, #8071) | 기본 **off**. 정확히 소문자 `true`만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 켜면 사람이 앱에서 에이전트를 부른 일이 업무가 되고 상태가 실행을 따라간다. 꺼진 동안의 일은 나중에 켜도 되짚지 않고, 이미 생긴 업무는 끈 뒤에도 남는다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_PROJECTS_ENABLED` | ✅ `projects` · `work_items` (ADR-0236, #8123 · #8191) | 기본 **off**. 앞뒤 공백을 뺀 값이 정확히 소문자 `true`일 때만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 끄면 프로젝트의 모든 길이 404이고 프로젝트 업무는 어디에도 나오지 않는다. 켠 뒤 앞 판으로 되돌릴 때는 프로젝트로 좁힌 연결을 먼저 모두 끊는다(D9). 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_JOIN_PAGE_ENABLED` | ✅ `join_page` · `invites` (ADR-0243, #4253) | 기본 **off**. 앞뒤 공백을 뺀 값이 정확히 소문자 `true`일 때만 켬(미설정·빈값·`True`·`1`·오타는 모두 끔). 켜면 `GET /join`이 초대 페이지와 메신저 카드를 주고, 초대를 만든 응답에 `joinPage: true`가 붙는다. 끄면 `/join`과 그림이 404이고 엣지가 앱 화면을 준다 — 보낸 링크는 꺼도 열린다. 켜기 전에 `scripts/oort doctor`의 `stack.join_page`로 엣지가 준비됐는지 본다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_APP_RUNS` | ✅ `app_runs` · `workspaces` (ADR-0238 D4, #8174) | 기본 **off**. 공백도 없이 정확히 소문자 `true`만 켬(미설정·빈값·`True`·`1`·` true `는 모두 끔). 켜면 앱이 쓴 횟수와 꺼진 수를 하루치 숫자로만 보내고(`POST /v1/app-runs`), 앱은 `WorkspaceDto.appRunsEnabled`로 켜짐을 먼저 안다. 운영자는 `OORT_STATUS_ENABLED=true`와 `OORT_STATUS_TOKEN`까지 있어야 끝난 주를 읽는다(`GET /v1/status/app-runs`). 끄면 두 길 모두 404이고, 쌓인 숫자의 지우기는 꺼져 있어도 하루에 한 번 돈다. 읽는 법: [docs/cicd/07](../../docs/cicd/07-crash-analytics-spec.md) 4절 |
| `MOMO_OPERATOR_CONTACT_URL` | ✅ `moderation` (ADR-0241 D2 · D7, #8175) | 선택. 신고를 볼 사람이 없거나 하루가 지나도 안 봤을 때 신고한 사람에게 보이는 이 서버 운영자의 문의처. `https://…`나 `mailto:…` 하나만 받고(500자까지, 공백 없이), 다른 값이면 **기동을 거부**한다. 미설정·빈값이면 답에 문의처가 없고 앱이 없다고 말한다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_MESSAGE_DELETE_BACKFILL_WORKSPACES` | ✅ `message_delete_backfill` (ADR-0241 D7, #8175) | 선택. 기본 **off**. 적은 워크스페이스(id, 여럿이면 쉼표)의 먼저 지운 글에 지금의 지우기가 하는 일을 한 번 마저 한다. 시작한 뒤 뒤에서 글 하나씩 돌고, 다 하면 로그가 `messages deleted earlier are finished`라고 말한다. 못 한 것이 있으면 한 시간 뒤 다시 한다. 두 번 돌려도 같다. id가 아닌 것이 섞이면 아무것도 하지 않고 로그에 남긴다. 다 한 뒤에는 값을 뺀다. 프로세스 시작 때 한 번 읽는다. `${VAR:-}` |
| `MOMO_SCHEDULER_ENABLED`·`MOMO_SCHEDULER_TICK_MS`·`MOMO_SCHEDULER_BATCH`·`MOMO_SCHEDULER_GRACE_SECONDS` | ✅ `scheduler` (ADR-0208 D15, #4214) | 선택. 기본 **on** · 5000ms(바닥 1000) · 100(1..=200) · 3600초(300..=86400). api 프로세스가 자기 2연결 풀(`momo_app`)로 예약 틱을 돌린다. `MOMO_SCHEDULER_ENABLED`는 `1`/`true`/`on`/`yes` 또는 미설정·빈값만 켠다(그 밖의 값은 끔). 끄면 틱이 서지 않고 예약 생성·수정·지금 보내기가 503 `scheduler_disabled`이다(목록·삭제는 된다). `${VAR:-}` — 필수 아님. doctor `stack.scheduler`가 마감이 5분 넘게 지난 `pending`을 잡는다 |
| `MOMO_ATTACHMENT_RECLAIM`·`MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS`·`MOMO_ATTACHMENT_RECLAIM_BATCH` | ✅ `attachment_reclaim` (ADR-0151 증보 2, #4443) | 선택. 기본 **off** · 600000ms(바닥 10000) · 50(1..=500). **정확히 `1`일 때만 지운다**(미설정·빈값·`true`·`yes`·` 1`·`01`은 모두 꺼짐). 꺼진 채로도 틱마다 지울 수 있는 파일 수·바이트를 `attachment reclaim dry-run: …` 로그 한 줄로 남긴다. `local` 백엔드(셀프호스트 기본)에서는 api 프로세스가 자기 2연결 풀(`momo_app`)로 돌리고, **재시작 뒤 업로드를 받은 워크스페이스만** 본다. Google Drive 백엔드는 notifier가 한다. 켜기 전 점검은 `docs/SELF_HOST.md` 「Attachment archive」. `${VAR:-}` |
| `MOMO_AGENT_PORT_EXTERNAL_ORIGIN` | ✅ `agent_port` (#1363) | 선택 exact HTTPS origin. no-Origin native/server MCP 호출은 허용하고, Origin이 present하면 이 값과 exact match만 허용한다. Host/Forwarded 계열은 권위가 아니다 |
| `MOMO_AGENT_PORT_RATE_LIMIT_WINDOW_SECONDS`·`_PER_TOKEN`·`_PER_AGENT`·`_PER_IP` | ✅ `agent_port` (#1363) | join limiter와 분리된 process-local sliding window. 기본 60s / 240 / 480 / 1200, 0=해당 축 비활성. token+agent 두 축은 한 프로세스 안에서 묶음으로 원자 admission하지만 quota-grade 공유 원장은 아니다. 프로세스 재시작은 counter를 초기화하고 replica끼리 상태를 공유하지 않아 N replicas의 실효 상한은 약 N배다. 첫 denial audit도 denied axis별 replica/window당 최대 1행이며 재시작 뒤 다시 기록될 수 있다. IP 축은 위조 가능한 전달 헤더를 신뢰하지 않고 socket peer만 쓰므로 현 Caddy 단일 프록시 배치에서는 방어용 proxy-global bucket이며 사용자별 quota가 아니다. limiter map은 window 내 서로 다른 key 수에 대한 global cap이 없으므로 API 직접 노출·source-IP rotation 환경의 메모리 DoS 방벽이 아니며, 그런 배치는 Caddy/edge의 connection·source cardinality 제한 또는 공유 limiter를 추가해야 한다 |

| prod relay env | Rust momo-relay |
|---|---|
| `RELAY_DATABASE_URL` | ✅ (없으면 `DATABASE_URL` 폴백) |
| `CENT_API_URL` / `CENT_API_KEY` | ✅ |
| `RELAY_POLL_INTERVAL_MS` / `RELAY_CLAIM_BATCH` / `RELAY_MAX_ATTEMPTS` | ✅ (300/64/8) |
| `LOG_LEVEL` | ✅ |
| `MOMO_ENV`·`OUTBOUND_WEBHOOK_MASTER_KEY`·`WEBHOOK_INGRESS_MASTER_KEY`·`MOMO_METRICS_*` | ❌ 미소비, 비차단 — **발신은 relay 가 아니라 `webhook-sender` 몫이다**(#1222, 아래) |

| `webhook-sender` env | Rust momo-webhook-sender (#1222) |
|---|---|
| `WEBHOOK_SENDER_DATABASE_URL` | ✅ (없으면 `RELAY_DATABASE_URL` → `DATABASE_URL` 폴백). BYPASSRLS 역할 — drain 은 전 테넌트를 가로지른다. 전달 기록 표(`event_subscription_delivery`)는 `momo_relay` 만 쓰고 지울 수 있다(`event-subscription-delivery-lockdown`, #6746) — 따로 만든 역할을 주면 그 역할에도 이 표의 SELECT · INSERT · UPDATE · DELETE 를 줘야 한다 |
| `OUTBOUND_WEBHOOK_MASTER_KEY` | ✅ **필수**(#2066: 폴백 삭제). api 와 같은 값이어야 한다 — 다르면 api 가 한 번 노출한 secret 으로는 이 프로세스의 서명이 검증되지 않는다. **Centrifugo 키는 쥐지 않는다** — 발신자는 durable rail 에 발행할 수 없고 relay 는 구독자에게 POST 할 수 없다 |
| `WEBHOOK_SENDER_POLL_INTERVAL_MS` / `_CLAIM_BATCH` / `_MAX_ATTEMPTS` / `_TIMEOUT_MS` | ✅ (300 / 16 / 8 / 5000) |
| `WEBHOOK_SENDER_STUCK_AFTER_SECONDS` | ✅ (기본 120). 처리 중 줄의 리스(멈춘 줄 기준). **늘 `WEBHOOK_SENDER_TIMEOUT_MS` + 15초(DNS 5초 + 여유 10초)보다 길게 보정되고**, 보정되면 기동 기록에 `webhook sender lease corrected` 한 줄이 남는다 — 아직 보내는 중인 줄이 되찾겨 두 번 나가지 않게(#6746) |
| `WEBHOOK_DISABLE_RULE` | ✅ (기본 `consecutive_failures`). 410 · Slack/Discord 끝점 사라짐은 바로 끄고, 그 밖의 실패(4xx · 시간 초과 · 연결 실패 · 5xx; 429 와 Slack/Discord 가 답한 그 밖의 4xx 는 제외 — 후자는 다시 보내지 않고 마감, #6751)는 이어서 `WEBHOOK_DISABLE_AFTER_FAILURES` 번(기본 10, 최소 1)이면 끈다. 한 번 성공하면 0. `legacy_5xx` 로 옛 규칙(5xx 만 · `WEBHOOK_DISABLE_AFTER_5XX`)으로 되돌린다(#6746) |
| `WEBHOOK_DISABLE_AFTER_5XX` | ✅ (기본 5, 최소 1). `WEBHOOK_DISABLE_RULE=legacy_5xx` 일 때만 읽는다. 연속 목적지 5xx 가 이 수에 닿으면 구독을 자동 비활성하고 `event_subscription.auto_disabled` 감사행을 남긴다 |
| `WEBHOOK_DELIVERY_RETENTION_SECONDS` | ✅ (기본 604800 = 7일, 최소 3600). 끝난 전달 줄(`done`·`failed`)과 전달 기록은 이 기간 뒤 지운다. 기다리는 줄 · 처리 중인 줄은 지우지 않는다. 다시 보내기는 api 쪽 7일 창 안의 실패한 전달만(#6746) |
| `MOMO_ENV` / `MOMO_EVENT_SUBSCRIPTION_ALLOW_HTTP` / `LOG_LEVEL` | ✅ (api 와 같은 규칙) |
| `MOMO_UNFURL_ENABLED` | ✅ (기본 0 — 옵트인). `1` 일 때만 링크 언퍼얼 drain 이 OG/Twitter fetch 를 한다 (ADR-0170). 워크스페이스 설정 off 는 fetch 자체를 생략한다 |
| `MOMO_HOSTED_DELIVERY_ENABLED` | ✅ (기본 off — 옵트인). 소문자 `true` 일 때만 멘션이 hosted inbox 로 라우팅된다. 도어벨의 선행 게이트. `True`/`1`/`yes` 는 닫힘. compose 는 `${VAR:-}` 이라 이 기능을 안 쓰는 스택에는 필수가 아니다 |
| `MOMO_DOORBELL_ENABLED` | ✅ (기본 off — 옵트인). 소문자 `true` 일 때만 hosted 커넥션 도어벨 등록 REST와 sender drain 이 열린다 (ADR-0171 D6). `True`/`1`/`yes` 는 닫힘 |
| `MOMO_DOORBELL_WORK_ONLY` | ✅ (기본 **on** — ADR-0171 증보, #6712). 미설정·빈값·`true`만 켬, 그 밖의 값은 끔. 켜져 있으면 맡긴 일(`agent_job`)과 실행 알림(`agent_run`)에만 울리고 일반 글은 받은함에만 쌓인다. 끄면 예전처럼 승인 채널의 모든 새 글에 울린다 |
| `MOMO_DOORBELL_HOURLY_CAP` | ✅ (기본 `30`, 최소 `1` — ADR-0171 증보, #6712). 연결마다 슬라이딩 1시간 창에서 자동 초인종이 울릴 수 있는 최대 횟수. 넘친 시간에는 울리지 않고 받은함에만 쌓인다. 사람의 「다시 깨우기」 제한(60초 · 시간당 5회)은 별도로 유지된다 |
| `MOMO_AGENT_PORT_EVENTS_ENABLED`·`MOMO_AGENT_PORT_EVENTS_ALLOWED_HOSTS` | ✅ (기본 off — 옵트인, api 와 같은 값). 소문자 `true` 일 때만 사건 구독의 처음 확인과 「일이 왔다」 신호 drain 이 돈다(ADR-0162 증보 12). 요청마다 허용 목록 · 이름 풀이 · 공개 주소를 다시 검사하고 검사한 주소로만 연결한다 |
| `MOMO_INSTALLATION_ALERT_ENABLED`·`_URL`·`_FORMAT`·`_STATUS_URL`·`_STATUS_TOKEN`·`_STATUS_TIMEOUT_MS`·`_POLL_INTERVAL_SECONDS`·`OORT_STATUS_DISABLED_WORKERS` | ✅ (기본 off — ADR-0234 D4 · #7778 · #7789). 정확히 `true`이고 `_URL`이 있을 때만 일반 발송 대기열(`webhook_delivery`)과 독립된 감시 루프가 돈다(끄면 요청 0건). `_FORMAT`은 `oort`(기본)·`slack`·`discord`, `_POLL_INTERVAL_SECONDS`는 기본 30초(최소 1초), 사설 `GET /v1/status` 조회 시간 제한 `_STATUS_TIMEOUT_MS`는 기본 **5000ms(5초, 최소 1ms)** 이다. `OORT_STATUS_DISABLED_WORKERS`는 api와 같은 규칙으로 꺼 둔 작업자를 뺀다(`relay`·모르는 이름은 기동 거부). 주소와 상태 토큰은 로그와 `Debug`에 남기지 않는다 |

migrate/runtime-roles는 prod의 스위치를 그대로 읽는다: `DATABASE_URL`,
`MOMO_RUNTIME_ROLE_PROVISION`(0|1), `MOMO_BOOTSTRAP_RUNTIME_ROLES`(0|1),
`MOMO_AGENT_SEED_MODE`(none|demo|e2e), `MOMO_APP/RELAY/WORKER_POSTGRES_PASSWORD`,
`MOMO_INITIAL_OWNER_EMAIL`/`_PASSWORD`, `MIGRATE_IDEMPOTENCY_CHECK`. 소스 체크아웃의
focused fixture만 `MOMO_MIGRATIONS_DIR`, `MOMO_BOOTSTRAP_ROLES_SQL`,
`MOMO_RUNTIME_ROLES_SQL`, `MOMO_SET_OWNER_SQL`, `MOMO_BOOTSTRAP_OWNER_SQL`을 바꿀 수
있다. Production image는 `MOMO_IN_CONTAINER=1`과 baked `/opt/momo` 경로를 권위로
삼고 이 override가 존재하면 SQL 전에 거절한다.

`MOMO_INITIAL_OWNER_*`는 **두 커맨드가 공유하되 뜻이 다르다**(#1227): `migrate`는
「없으면 만든다」(멱등, 세션 무손상), `migrate set-owner`는 「무조건 회전한다」(세션 무효화.
그 세션들이 등록한 폰 푸시도 함께 끝난다, #2677).
compose는 두 서비스 모두에 이미 이 이름을 넘기고 있었으므로 compose 변경은 없다.

ADR-0228 D4에 따라 `scripts/self_host_env.sh --compose`가 설치 계정 소유의 전용 파일
(`<공용 env 경로>.model.secrets.env`, 0600)을 `agent-worker`의 `env_file`로만 지정한다.
직접 Compose를 쓰면 `OORT_MODEL_VAULT_ENV_FILE`에 검증한 파일의 절대 경로를 지정한다.
파일은 `PROVIDER_LINK_MASTER_KEY` 한 줄만 두고 다른 키와 겹치지 않게 한다.
실제 값이 보일 수 있는 Compose 설정 출력과 컨테이너 검사 결과는 공유하지 않는다.

## 8. 트러블슈팅

* 먼저 `scripts/oort doctor` — 셀프호스트 설치 판정(env 조용한 실패·스택 헬스). `--json` 가능.
* `pg_dump: aborting because of server version mismatch` — 런타임 이미지가 PGDG
  `postgresql-client-18` 을 실어야 한다(#2346). bookworm 기본 클라이언트(15)로
  PG18 서버를 dump 하면 거부된다. 이미지 안 `pg_dump --version` 이 18.x 인지 확인.
* `required externally provisioned runtime roles are absent or unsafe` — `runtime-roles`가
  실패했거나 건너뛰어졌다. `momorust logs runtime-roles` 확인.
* `set JWT_HMAC ...` 로 api가 즉시 종료 — 의도된 fail-fast다. env 파일 경로(`--env-file`)를 확인.
* 마이그레이션이 `psql client not found`로 실패 — 이미지가 아닌 곳(호스트)에서 러너를 돌린 경우다.
  로컬 실행에는 PostgreSQL 클라이언트가 필요하다.
