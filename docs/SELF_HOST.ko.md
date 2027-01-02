# oort 셀프호스트 — clone에서 로그인까지 (SELF_HOST.ko.md)

> **정본은 영문 [`SELF_HOST.md`](SELF_HOST.md) 이다.** 이 파일은 같은 절 번호의 번역이다.
>
> **이 문서 하나로 끝난다.** 끝까지 따르면 당신의 머신에서 돌아가는 oort에
> **브라우저로 로그인해 메시지를 주고받는다.**
> 처음에 이미지 공급 방식만 하나 고른다: 현재 checkout을 짓는
> **로컬 빌드**, 또는 공개된 이미지를 불변 digest로 받는 **digest pull**. 둘은
> 같은 Rust 스택을 띄우며 스크립트가 두 경로를 섞지 못하게 막는다.
> 이 quickstart의 PostgreSQL named volume은 **production backup이 아니다**.
> 공개 운영·업그레이드는 별도 pgBackRest/WAL/PITR 절차와 fresh signed evidence를
> 요구한다([운영 런북](runbooks/pgbackrest-pitr.md)).
> 그록봇 VM이나 개인 인스턴스에서 **데이터를 파일로 가져가려면**
> [`runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md)
> (`scripts/self_host_pg_dump.sh`) — PITR의 대체재가 아니다.
> 첨부 바이트는 Postgres 밖에 있다. 덤프와 **보관소 볼륨**(`DRIVE_VOLUME_NAME`,
> 기본 `oort-drive`)을 같이 가져가라(아래 [첨부 보관소](#첨부-보관소)).
>
> 시간은 약속하지 않는다. 로컬 모드는 이미지를 처음부터 굽고,
> digest 모드는 레지스트리에서 받는다. 약속하는 것은 **결과**다: 1~4를
> 마치면 화면이 있고, [5](#5-에이전트가-대답하게-하기-ai-연결)를 마치면
> 에이전트가 대답한다. Claude Code·CI 같은 외부 도구는 사람 로그인 토큰이
> 아니라 [6](#6-외부-도구-연동-claude-code--ci)의 에이전트 자격을 쓴다.
>
> 근거: 2026-08-10 재실측(#1229). 깨끗한 클론에서 이 문서를 그대로 밟아
> 브라우저 왕복까지 갔고, **문서에 없는 임기응변은 0회**였다. 그 전 측정(같은 날,
> `docs/planning/research/2026-08-10-buzz-audit-C.md`)은 6회였다.
>
> 로그인 다음 — 워크스페이스 만들기, 웹 GUI 초대, 둘째 사용자 합류(웹 +
> `oort://join`), AI 연결 GUI, 첫 멘션 — 은
> [`SELF_HOST_FIRST_DAY.md`](SELF_HOST_FIRST_DAY.md) (#1608). 이 문서는
> clone→로그인(+키 둘) 정본이다. 그록봇이 사용자 본인 VM에 설치하는
> 경로(본인 계정 전용)는 [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md)다.

---

## 전제

| 필요한 것 | 확인 |
|---|---|
| Docker Engine + Compose v2 | `docker compose version` |
| git | `git --version` |

**그 외에는 없다.** Rust도, Node도, `psql`도 설치하지 않는다 — 서버·릴레이·워커·
마이그레이션 러너·웹 화면이 전부 한 이미지 안에 있고, PostgreSQL과 Centrifugo는
compose가 가져온다. 도메인·TLS 인증서·외부 API 키도 이 경로에는 필요 없다
(도메인을 붙이는 것은 [§공개 오리진으로 열기](#공개-오리진으로-열기)이고, 별도 절차다).

---

## 1. 클론

```sh
git clone https://github.com/yeomyeonggeori/oort.git oort
cd oort
```

> 저장소는 현재 public이라 GitHub 로그인이나 개인 access token 없이 clone된다.
> 공개 컨테이너의 첫 발행은 별도 owner 승인 게이트 뒤에 진행한다.

## 2. 이미지 모드 고르고 env 만들기

다음 둘 중 **하나만** 실행한다.

### A. 로컬 빌드

```sh
scripts/self_host_env.sh --local-build
```

현재 checkout의 `server-rust/Dockerfile`로 `oort:local`을 만든다. Rust·Node는
호스트에 설치할 필요가 없고 Docker 빌드 스테이지 안에서만 쓴다.

### B. 공개 digest pull

최신 불변 digest는 커밋된
[`releases/latest.json`](../releases/latest.json)이 정본이고, GitHub
[Releases](https://github.com/yeomyeonggeori/oort/releases)가 그 출처다.
`latest`나 `sha-<commit>` 태그는 받지 않는다. **반드시 불변 digest로 pin된
`ghcr.io/yeomyeonggeori/oort`만** 받으며(`sha256:` 접두 + 64 hex), 형식이
틀리면 env를 만들기 전에 실패한다. 매니페스트가 없으면 A를 쓴다.

앱 list digest는 매니페스트에서 읽는다 — 산문에 hex를 다시 적지 않는다.

```sh
IMAGE_REF="$(jq -r '"\(.images.app.ref)@\(.images.app.digest_list)"' releases/latest.json)"
scripts/self_host_env.sh --published-image "$IMAGE_REF"
```

checkout이 없으면 raw URL:

```sh
IMAGE_REF="$(curl -fsSL https://raw.githubusercontent.com/yeomyeonggeori/oort/main/releases/latest.json | jq -r '"\(.images.app.ref)@\(.images.app.digest_list)"')"
```

같은 발행의 postgres list digest는 매니페스트 `images.postgres`다.
`--published-image`에는 앱 행만 넣는다. postgres 행은 Release 표와
운영/PITR 경로용이며, 이 문서 compose의 postgres 서비스가 소비하는 값이
아니다.

```sh
jq -r '
  "앱\t\(.images.app.ref)@\(.images.app.digest_list)",
  "PostgreSQL 18 + pgBackRest\t\(.images.postgres.ref)@\(.images.postgres.digest_list)"
' releases/latest.json
```

공개 발행은 `linux/amd64`+`linux/arm64` **manifest list**다. 매니페스트
`digest_list`가 그 list digest이며, 한 pin으로 두 아키텍처를 받는다. Apple
Silicon과 ARM 서버는 이 pin을 native pull한다. 첫 공개 발행
v0.1.0(`main=45a154d2`)은 amd64 단일였고, 그 digest의 Apple Silicon
native pull은 불가했다(실측 2026-08-21). 운영자 pin은 list digest다.

발행 workflow는 `main` ref의 수동 실행만 허용하고, GitHub `release` Environment의
owner 승인 뒤 **아키별 digest와 manifest list digest**에 SLSA v1 provenance를 OCI
referrer로 붙인다. 2026-08-12
attended 설정/readback에서 required reviewer는 `kwakseongjae`(user id `87296259`),
`prevent_self_review=false`, deployment branch policy는 custom `main` branch 하나임을
확인했다. `sha-*`
태그는 커밋을 찾기 위한 이동 가능한 표식일 뿐 불변 신원이 아니다. 운영자
pin은 list digest다. digest 자체는
다음처럼 검증한다(`gh`가 설치된 운영자용 선택 단계):

```sh
gh attestation verify "oci://$IMAGE_REF" \
  --repo yeomyeonggeori/oort \
  --predicate-type https://slsa.dev/provenance/v1
```

첫 multi-arch 발행과 공개 GHCR 왕복(발행 · 익명 inspect · attestation
2본)은 **v0.1.1 list digest**에 대해 실측 완료다. 좌표: Release
[v0.1.1](https://github.com/yeomyeonggeori/oort/releases/tag/v0.1.1),
빌드 커밋 `main=1b79bc65`, 익명 inspect PASS, amd64+arm64 포함,
attestation 2본 PASS(오케스트레이터 2026-08-23). (구 `SELF_HOST.md:88`
`runtime-unverified` 문면.) 절차 정본은 [`RELEASING.md`](RELEASING.md).
이 문서가 릴리스 권한을 주지는 않는다.

`infra/rust/local.secrets.env` 를 만든다 — **채워 넣을 자리가 하나도 없는** 파일이다.
시크릿 아홉 개를 `openssl` 로 만들고, 서로 같아야 하는 값들(런타임 롤 비밀번호와
접속 URL 안의 비밀번호)을 같게 쓰고, 포트가 이미 쓰이고 있으면 비어 있는 다음
포트를 골라 알려 준다. 그리고 **첫 로그인 계정**과 선택한
`MOMO_SELF_HOST_MODE`를 함께 기록한다. stdout 이 기존 볼륨(`oort-pgdata`)을
**채택**했다고 하면, 그게 이 클론이 이어받을 데이터인지 확인하라(다른
체크아웃의 데이터일 수 있다). 분리하려면
[두 체크아웃을 같이 쓸 때](#두-체크아웃을-같이-쓸-때)를 본다.

환경변수에서 파일로 들어가는 모든 값은 한 줄 scalar인지 먼저 검사한다. LF/CR을
포함한 값, 중복 env 키, 1..65535 밖이거나 ASCII 10진수가 아닌 포트는 파일을 쓰거나
셸 산술을 하기 전에 실패한다. 이메일과 비밀번호는 Compose dotenv가 보간·인용·주석으로
재해석하지 않는 literal 형식만 받으며 비밀번호는 12..128자다. 기존 env도 같은 검사를
다시 통과해야 한다. POSIX argv/env 자체가 NUL을 표현할 수 없다는 경계도 스크립트 주석과
계약 테스트에 고정돼 있다. 오류와 stdout에는 비밀번호를 출력하지 않는다.

끝에 이런 것이 찍힌다 — 다음 두 단계가 전부 여기 있다:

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

비밀번호는 stdout에 나오지 않고 파일에만 있다(`infra/rust/local.secrets.env`, 권한 600,
커밋 대상 아님). 이 스크립트는 **파일이 이미 있으면 절대 덮어쓰지 않는다** — 이미 마이그레이션한
DB가 있는데 시크릿을 다시 만들면 그 DB와 어긋나기 때문이다. 다시 실행하면 현재
이메일과 비밀번호가 든 파일 위치만 다시 보여 준다. 기존 파일에 중복 키가 있거나,
기존 env와 다른 모드·digest를 주면 조용히 바꾸지 않고 실패한다.

## 3. 기동

2단계가 찍어 준 명령을 그대로 붙여 넣는다. **env에
`MOMO_INITIAL_OWNER_PASSWORD` 가 있을 때.** 그 비밀번호 경로에서
`--compose` 경유는 필수다. claim env는 아래 소절 — `--compose` 는 그것을
거절한다(ADR-0166). generated
env의 모든 실제 키, canonical Compose 파일의 모든 interpolation 키와 `COMPOSE_FILE`·
`COMPOSE_PROFILES` 같은 제어 키를 process env에서 제거한 뒤 정본 env/file set을
호출한다. caller의 config-source 대체 인자와 Compose global control 인자도
fail-closed로 거절한다. `DOCKER_HOST`·`DOCKER_CONTEXT`는 운영자가 고른 daemon 권위라
보존한다. 이 launcher의 정본 파일은 `infra/rust/docker-compose.rust.yml`,
`infra/rust/docker-compose.rust.build.yml`, `infra/rust/local.override.yml`이다.
로컬 모드는 다음과 같다.

```sh
scripts/self_host_env.sh --compose up -d --build --wait
```

digest 모드는 빌드 오버레이와 `--build`가 없다. 스크립트가 이 명령을
출력한다:

```sh
scripts/self_host_env.sh --compose up -d --pull missing --wait
```

`--wait` 가 붙어 있으므로 **이 명령이 끝났다는 것이 준비가 끝났다는 뜻이다.**
그 사이에 순서대로 일어나는 일: 이미지 빌드 또는 pull → PostgreSQL 기동 → 최소권한 런타임
롤 생성 → 마이그레이션 전량 적용(+2패스 멱등 검사) → 첫 로그인 계정 생성 →
api·relay·agent-worker·웹 엣지 기동.

로컬 빌드는 이 checkout의 커밋 SHA(git이 없으면 `unknown`)를 SPA
`<meta name="momo-build">` 로 `index.html`에 박는다.
`curl -s http://localhost:<port>/ | grep momo-build` 로 확인한다. `/healthz` 에는
스탬프가 없다.

이 경로는 생성 env에 `MOMO_MIGRATE_ENV=development`와 evidence gate 비활성 상태를
**명시적으로** 기록하고, migrate가 같은 사실을 warning으로 남긴다. API의
`MOMO_ENV=staging` 보안 자세는 그대로다. 운영에서 이 로컬 예외를 복사하지 말 것:
staging/production migrate는 서명된 15분 이내 PITR evidence 또는 실제 빈 DB의
단발 bootstrap probe 중 정확히 하나가 없으면 실패한다.

### claim 모드 기동

`--claim` 을 넘기면 생성기는 `MOMO_BOOTSTRAP_CLAIM=1` 을 쓰고
`MOMO_INITIAL_OWNER_PASSWORD` 는 **쓰지 않는다**. ADR-0166: 두 키는
상호 배타다. `--compose` 는 이 env를 기동한다. **두 키가 함께 있을
때만** 거절한다. 비밀번호 env에 `--claim` 을 다시 돌리면 거절한다
(조용히 바꾸지 않는다). 첫 `up` 뒤 launcher가 migrate 로그를 가리키는
한 줄을 찍는다 (`scripts/self_host_env.sh --compose logs migrate | grep
MOMO_CLAIM_PATH`) — 토큰 원문은 찍지 않는다(ADR-0004).

```sh
scripts/self_host_env.sh --local-build --claim
scripts/self_host_env.sh --compose up -d --build --wait
```

digest 모드 claim은 `--published-image … --claim` 그다음
`--compose up -d --pull missing --wait`(빌드 오버레이 없음). claim 뒤
첫 하루 GUI는 [`SELF_HOST_FIRST_DAY.md`](SELF_HOST_FIRST_DAY.md).

**처음부터 앉는 팀 AI (`MOMO_DEFAULT_IDENTITY_SEAT`).** 첫 주인이 계정을
받을 때 — 그리고 운영자가 워크스페이스를 더 만들 때 — api가 그 워크스페이스의
기본 채널에 팀 AI 멤버 하나(코메토, 핸들 `cometto`)를 앉힌다. 비밀번호 길
(`MOMO_INITIAL_OWNER_PASSWORD`)로 **새로 설치한** 서버는 api가 처음 시작할 때
첫 워크스페이스에 앉힌다(api가 이미 떠 있을 때
두 값을 채웠으면 다음 api 재시작 때). 비우거나 빈 값, 정확히 `true`면 켬이고, 그 밖의
값(예: `MOMO_DEFAULT_IDENTITY_SEAT=false`)은 끔이다. api가 시작할 때 한 번
읽는다. 이미 쓰던 워크스페이스는 어느 쪽이든 저절로 바뀌지 않는다. 그
워크스페이스의 주인이나 관리자가 직접 앉힐 수 있고
(`POST /v1/workspaces/{ws}/default-identity`), 이 값은 그 길을 닫지 않는다.
환경 제공자를 쓰면 api와 agent-worker에 같은 `HERMES_API_KEY`를 둔다.

**모델 마스터 보관(ADR-0228 D4).** 새 설치는 설치기가 독립 난수 32바이트를 한 번 만들어
`<공용 env 경로>.model.secrets.env`에 `PROVIDER_LINK_MASTER_KEY` 한 줄로 쓴다.
설치 계정 소유, 권한 0600이다. `scripts/oort upgrade`는 기존 공용 env의 값을 그대로
옮긴다. 값과 세대가 같아 다시 봉인하지 않는다. 두 파일의 값이 다르면 원본을 모두 보존하고 멈춘다.
`scripts/self_host_env.sh --compose`는 전용 파일을 agent-worker에만 연결한다.
원본은 DB 사본과 분리해 보관한다. Compose 설정 출력이나 컨테이너 검사 결과를 공유하지 않는다.
파일이 없거나 값이 비었거나 32바이트보다 짧거나 자리표시·중복 값이면 모델 기능만 닫힌다.
복원할 때는 같은 설치의 전용 파일을 되살리고 담당을 다시 띄운다. 새 키로 덮어쓰지 않는다.

## 4. 로그인

브라우저에서 2단계가 인쇄한 주소 — 기본 **`http://localhost:8088`** — 를 연다.
로그인 화면에 보이는 칸은 셋이고, 그중 둘만 채운다.

| 화면의 칸 | 넣을 것 |
|---|---|
| **서버 주소**(선택) | **비운다.** 이 페이지를 내준 주소가 곧 이 서버다 — 칸 아래에 그렇게 적혀 있다: 「비워 두면 이 페이지를 제공한 주소로 연결합니다」 |
| **이메일**(필수) | 2단계가 알려 준 주소 (기본 `owner@oort.local`) |
| **비밀번호**(필수) | `infra/rust/local.secrets.env` 의 `MOMO_INITIAL_OWNER_PASSWORD` — 스크립트는 이 값만은 화면에 찍지 않으므로 파일에서 직접 읽는다 |

**워크스페이스 칸은 찾지 않아도 된다.** 화면에 열려 있지 않다 — `다른
워크스페이스로 로그인` 이라는 접힌 줄 뒤에 있고, 셀프호스트 첫 실행에서 그것을
펼칠 이유는 없다(펼쳐서 비워 두는 것과 결과가 같다). 펼쳤을 때의 라벨은
`워크스페이스 ID`이고, 받는 값은 **UUID 하나뿐**이다. 한 서버에 워크스페이스를
여럿 두게 된 다음에나 쓰는 칸이며, 그때 넣을 UUID는 로그인한 뒤 **설정 › 워크스페이스**에
적혀 있다.

`로그인`을 누르면 채널 목록(`agent-lab` · `general` — 목록에는 `#` 없이 이름만
선다)이 있는 화면이 뜬다. 아무 채널이나 골라 메시지를 보내면 그 자리에
나타난다. **You're in.**

## 5. 에이전트가 대답하게 하기 (AI 연결)

4단계까지는 **사람들끼리의 메신저**다. 에이전트를 만들어 멘션해도 대답이 없다면
그건 고장이 아니라 **아직 키를 주지 않아서**다. 이 절이 그 한 걸음이다.

### 당신이 이 인스턴스의 운영자다

2단계가 만든 env에는 이 줄이 들어 있다:

```
PLATFORM_ADMIN_EMAILS=owner@oort.local     # = MOMO_INITIAL_OWNER_EMAIL
```

「이 인스턴스의 첫 owner는 이 인스턴스의 운영자다」라는 선언이고, **설정 › AI 연결**과
워크스페이스 생성이 열리는 근거다. 인가 규칙 자체는 그대로다(MOMO-583: 인스턴스-전역
표면은 `platform:read` 토큰 **또는** 여기 등재된 검증 이메일의 owner/admin에게만).
셀프호스트 스택은 `platform:read` 토큰을 발급할 방법이 없으므로, 이 줄이 없으면 그
표면은 **아무에게도** 열리지 않는다 — 설치한 본인에게도. 그때 화면에 보이는 것은
403 하나뿐이고, 에이전트는 조용히 대답하지 않는다.

운영자를 더 두려면 쉼표로 잇는다(`a@example.com,b@example.com`). 그 주소는 이 인스턴스에
실재하는 owner/admin이어야 하고 이메일이 **검증**돼 있어야 한다.

### 키 넣기

브라우저에서 **설정 › AI 연결**을 열고 OpenAI 호환 엔드포인트 주소와 키를 넣는다.
같은 일을 REST로도 할 수 있다(`<port>`는 2단계가 알려 준 값):

```sh
TOKEN=$(curl -sS -X POST http://localhost:8088/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"owner@oort.local","password":"<MOMO_INITIAL_OWNER_PASSWORD>"}' \
  | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')

curl -sS -X PUT http://localhost:8088/v1/provider/link \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"baseUrl":"https://api.example.com/v1","bearer":"<키>"}'
```

키는 이 서버의 DB에 **암호화되어** 저장되고(`PROVIDER_LINK_MASTER_KEY`), 응답과 화면에는
끝 네 자리만 돌아온다. 엔드포인트는 보통 **외부 `https://`** 주소다. 서버가 같은 컴퓨터의 주소
(`http://127.0.0.1:...`, localhost)를 거절하면 **설정 › AI 연결**이 무슨 일이
일어났는지와 다음에 할 일을 자리에 보여 준다. 로컬 provider 허용은 운영자의
셀프호스트 설정(다음 절)이지 클라 스위치가 아니다.

### 로컬 provider (같은 머신)

이 노트북에서 이미 도는 provider(hermes, Ollama, LM Studio)는 컨테이너에서
`http://host.docker.internal:<port>/v1` 로 닿는다. `127.0.0.1` 은 컨테이너
자신이다. env를 만들 때 opt-in을 켠 뒤 **설정 › AI 연결**에 그 주소를 넣는다.

실측 hermes 절차(이 머신의 OpenAI 호환 `/v1/chat/completions`, 스트리밍 아님:
`agent-worker`가 `"stream": false`로 보내고 JSON 답 하나를 읽는다 → 웰컴 킥오프
답장). 이미 본인 hermes가 돌고 있으면 그 프로세스를 쓰고 mock은 건너뛴다. 이
체크아웃에는 hermes 바이너리가 없다. 대체는 `scripts/mock_hermes.py` 다.

1. Docker가 닿을 호스트 포트에 provider를 띄운다. 아래 `<provider-port>` 는
   빈 포트를 고른다. `0.0.0.0` 에 바인드한다 — `host.docker.internal` 은
   host-gateway 주소다(컨테이너 안의 `127.0.0.1` 도, VM에서 본 호스트
   루프백도 아니다). 그 터미널에서 프로세스를 켜 둔다.

   ```sh
   MOCK_HERMES_TOOL_CALLS=0 python3 scripts/mock_hermes.py --host 0.0.0.0 --port <provider-port>
   ```

2. 로컬 provider opt-in으로 env를 만든다(이 체크아웃에 이미 스택이 있으면
   프로젝트 이름을 격리한다):

   ```sh
   COMPOSE_PROJECT_NAME=<project> scripts/self_host_env.sh --local-build --allow-local-provider
   ```

   `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1` 과
   `AGENT_PROVIDER_LOCAL_HOSTS=host.docker.internal` 이 기록된다. 끄려면 그 두
   줄을 지우고 api·agent-worker를 재시작한다. Railway/공개 설치는 이 플래그를
   쓰지 않는다(`infra/railway/railway.json` 무변화).

3. 2단계가 인쇄한 `--compose` 한 줄로 스택을 띄운다([§3](#3-기동)).
   claim env(`MOMO_BOOTSTRAP_CLAIM=1`, 비밀번호 키 없음)도 같은
   launcher다. 브라우저 포트는
   [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.4 와 같이 파생한다:

   ```sh
   ENV_FILE=infra/rust/local.secrets.env
   WEB_PORT=$(awk -F= '$1=="MOMO_WEB_PORT"{print substr($0, index($0,"=")+1); exit}' "$ENV_FILE")
   ```

4. 로그인(4단계; claim 모드: `/claim/<token>` 에서 설정한 비밀번호, env
   키 아님) 뒤 **설정 › AI 연결**에
   `http://host.docker.internal:<provider-port>/v1` 과 hermes 쪽 bearer를
   넣는다. 그 호스트는 루프백이 **아니다** — 에이전트 만들기 GUI
   (`createModel.agentBaseUrlIssue`)는 `plaintextRemote` 로 거절한다.
   **설정 › AI 연결** / `PUT /v1/provider/link` 는
   `--allow-local-provider` 가 켜져 있으면 받는다. REST 동치(`<port>` 는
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

5. 에이전트를 만들어 `#general` 에 넣는다. 에이전트 만들기 GUI는
   `https://…` 와 루프백 `http://localhost` / `127.0.0.1` / `[::1]` 만
   받고, 비-루프백 `http://`(`http://host.docker.internal:<port>/v1`
   포함)는 `plaintextRemote` 다. 실제로 답하는 로컬 mock 경로는 4단계의
   `PUT /v1/provider/link` 같은 주소와 REST
   `POST /v1/workspaces/{ws}/agents` 에 그 `baseUrl`(E2E-B). 그다음 웰컴
   킥오프가 돌게 한다(새 **사람** 멤버가 합류할 때(초대/claim) —
   에이전트를 초대하는 것은 트리거가 아니다, ADR-0181 D2; 또는 첫
   `@핸들` 멘션). 답장은 `message.seq` 가 있는 내구성 채널 메시지다. 그
   seq가 오면 이 문서가 약속한 전부다.

격리 프로젝트를 썼으면
`scripts/self_host_env.sh --compose down -v` 로 회수해 그
`COMPOSE_PROJECT_NAME` 의 잔여 컨테이너가 0이 되게 한다.

플러그인 경로(Hermes가 oort를 메시징 플랫폼으로 다룬다. copy 모드는
대소문자 구분 볼륨에 대문자 `PLUGIN.yaml` 을 쓴다):

```sh
MOMO_HERMES_PLUGIN_INSTALL_MODE=copy scripts/momo hermes-gateway-install-plugin
```

copy 모드는 `plugin.yaml` 옆에 대문자 `PLUGIN.yaml` 도 쓴다(대소문자 구분
볼륨에서 Hermes가 대문자 이름을 찾는다). 살아 있는 검사는 설치기다.
gateway REST 문 자체는 Rust PG 시험
(`server-rust/bins/momo-server/tests/sec07_gateway_pg.rs`, 실행은
`scripts/verify_sec07_ported_claims.sh`)이 증명한다. Swift 호스트 검증기는
SEC-07 [#4245](https://github.com/yeomyeonggeori/oort/issues/4245)에서 은퇴했다.

[`external-agent-provider/hermes-gateway-native-platform.md`](external-agent-provider/hermes-gateway-native-platform.md)
를 본다.

### 같은 서버의 Hermes (`--with-agents`)

스택과 함께 Hermes가 뜨고 설정 › AI 연결에 「같은 서버의 Hermes」 카드가 env 손질
없이 나타나게 하려면, env를 만들 때(또는 나중에 덧붙일 때) 플래그 하나를 더해요:

```sh
scripts/self_host_env.sh --local-build --with-agents      # 또는 --published-image "$IMAGE_REF" --with-agents
scripts/self_host_env.sh --compose up -d --wait
```

이 플래그는 `COMPOSE_PROFILES=agents`, 생성된 `HERMES_API_KEY`,
`HERMES_BASE_URL=http://hermes:8642/v1`, `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1`,
정확한 호스트 `hermes`의 `AGENT_PROVIDER_LOCAL_HOSTS`(두 플래그를 같이 쓰면
`host.docker.internal`과 합쳐요), `OORT_COHOSTED_AGENT_TOOLS_LOCKED=1`을 써요
(`oort_cohosted_agent_env_keys`). 플래그가 없으면 이 중 아무것도 없고 Hermes도 뜨지
않아요.

- `hermes` 서비스는 digest로 고정한 공식 이미지이고, 사설 네트워크에만 있으며 공개
  포트가 없어요. Hermes 엔트리포인트 앞에서 `infra/hermes/lockgate.py gate`(할 일 목록·Codex
  구독 검색·Codex 구독 그림 생성만 허용하는 허용목록, `web_extract`는 제외하고 한 워크스페이스의 런이 다른
  워크스페이스의 런이 남긴 것을 읽지 못하게 `memory`·`session_search`도 제외, 커넥터를
  켜면 `web`·`image_gen` 전부 끔)를 돌리고, 도구 실행 전에 그림 주소·파일 경로를 거절하는
  oort 그림 가드 플러그인도 점검해요. 게이트가 실패하면 컨테이너는 재시작만
  반복하고 listen하지 않아서, 프로브는 잠기지 않은 Hermes 대신 `unreachable`(연결 불가)을
  보고해요.
- `OORT_COHOSTED_AGENT_TOOLS_LOCKED=1`은 운영자 본인의 선언이고 여기서는 게이트가
  뒷받침해요. 게이트는 자기 표에 있는 설정 파일만 받아요(기본 설정, 기본 설정에 팀 모델 조각을 붙인 설정, 모델 조각마다 하나씩인
  연결 모드 설정이에요. `infra/hermes/render_model_config.py --catalog`가 목록을 보여줘요, #4935, #5323).
  바이트가 하나라도 다른 설정은 시작하지 않아요. `infra/hermes/config.yaml`이나 시작 명령을 고치면
  그 뒷받침과 게이트의 표는 운영자가 직접 책임져요.
- Hermes의 데이터(`hermesdata` 볼륨 → `/opt/data`)는 oort DB와 `oort backup` 밖에
  있어요. 백업은 직접 하세요. `down -v`는 이 볼륨도 지워요.
- 모델 인증은 별도 단계예요(#4073). 없어도 카드는 보이고, 대화 한 번은 「Hermes가
  아직 모델 provider에 연결되지 않았다」고 답해요.
- 기존 env에서 생성된 키는 다시 만들지 않고, 나머지 키는 번들 값으로 맞춰요(직접 비워 둔
  값도 바뀌어요). 이미 다른 `HERMES_BASE_URL`을 선언한 env는 거절해요. 적용 뒤 api·agent-worker를 다시
  만드세요(`--compose up -d`).

수동 절차와 Railway 모양은 `SELF_HOST_AGENT.md` §3.4.1,
`infra/railway/README.md`(Hermes)를 보세요.

### 무엇이 즉시 반영되고 무엇이 재시작을 요구하나

한 줄로 갈린다. **키는 행이고 허용목록은 프로세스 env다.**

| 바꾼 것 | 반영 | 왜 |
|---|---|---|
| provider 키(위 PUT / GUI) | **즉시** — 다음 작업부터, 늦어도 2초 | DB 행이고 worker가 2초 캐시로 다시 읽는다. **재시작하면 안 되는 게 아니라 필요가 없다** |
| `PLATFORM_ADMIN_EMAILS` | **api 재시작**(`oort up -d`) | 부팅 때 프로세스 env에서 읽는다 |

2단계 이전에 만든 env에는 그 줄이 없다. 그런 파일에는 `scripts/self_host_env.sh`가
다음 실행 때 **그 줄만 덧붙인다** — 시크릿은 하나도 다시 만들지 않는다(다시 만들면
이미 마이그레이션된 DB와 어긋난다). 덧붙인 뒤 `oort up -d`로 api를 재시작한다.

### 이름으로 부르기 (선택)

채널과 사람이 셋 이상인 DM에서도 에이전트를 이름으로 부르려면 환경 파일에
`AGENT_NAME_CALLS_ENABLED=true`를 추가하고 `oort up -d api`로 적용해요. 기본은 꺼져 있어요.
참여 중인 에이전트에게 「코메토야, 정리해 줘」처럼 말을 걸어 보세요. 태그와 같은 권한·승인·비용 한도를 적용해요.
이름이 겹치면 태그로 골라 주세요. 자동 듣기를 켤 필요는 없어요.
값을 지우고 같은 명령을 실행하면 새 글부터 이전 방식으로 돌아가요. 사람이 둘 이하인 DM은 그대로예요.

## 6. 외부 도구 연동 (Claude Code · CI)

사람 로그인 토큰을 Claude Code나 CI에 넣지 마라. 그 토큰은 **15분** 만에
죽고, 리프레시는 한 번 쓰면 버려진다 — 브라우저 세션용이다. 외부 도구는
**에이전트 멤버**로 넣고, 장수명 자격을 한 번 발급해 도구가 보관하게 한다
(ADR-0101). 추천은 이 절의 generic 자격이고, hosted pairing(Grok Bot)이
아니다. hosted pairing 자격은 **설정 › 연결 › 에이전트 자격**에서도 발급한다.

전제: [4](#4-로그인)까지 끝나 워크스페이스 owner로 들어가 있다. 에이전트를
아직 안 만들었으면 명부에서 하나 만든다(표시 이름·핸들·모델·게이트웨이
주소). 폼에 API 키 칸은 없다 — 그건 맞다(ADR-0004). 채널에 그 에이전트를
초대해 두라. 멘션 없이 **도구가 글을 쓰게만** 하려면 초대한 것으로 충분하다.

아래 `<port>` 는 2단계가 알려 준 값(기본 웹 `8088`). 비밀번호·토큰은 화면에
붙이지 말고 셸 변수에만 둔다.

```sh
OORT=http://localhost:<port>
WS='<설정 › 워크스페이스에 있는 워크스페이스 UUID>'
AGENT='<에이전트 멤버 UUID>'
CHANNEL='<글을 올릴 채널 UUID>'

HUMAN=$(curl -sS -X POST "$OORT/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"owner@oort.local\",\"password\":\"<MOMO_INITIAL_OWNER_PASSWORD>\",\"workspace\":\"$WS\"}" \
  | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')

# 원문은 이 응답에만 있다. 목록 API는 메타만 돌려준다.
curl -sS -X POST "$OORT/v1/workspaces/$WS/agents/$AGENT/credentials" \
  -H "Authorization: Bearer $HUMAN" -H 'Content-Type: application/json' \
  -d '{"label":"claude-code","scopes":["messages:write","messages:read"]}'
```

응답의 `token` 한 줄을 도구 env에 넣고, 사람 `HUMAN` 변수는 버린다. 그 자격으로
메시지를 쓰는 예:

```sh
curl -sS -X POST "$OORT/v1/workspaces/$WS/channels/$CHANNEL/messages" \
  -H "Authorization: Bearer $AGENT_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"clientMsgId\":\"$(uuidgen | tr '[:upper:]' '[:lower:]')\",\"type\":\"text\",\"body\":\"hello from an external tool\"}"
```

201이 오면 그 채널에 에이전트 이름으로 글이 남는다. `messages:read`를 같이
넣었으면 그 에이전트가 멤버인 채널의 히스토리 `GET`과 스레드 replies `GET`이
200이다. 이 스코프는 비-default라 발급 때 빼면 읽기는 403이다(ADR-0173).
자격은 만료를 적지 않으면 장수명이고, 다시 발급하면 이전 값은 하루(기본)
유예 뒤 죽는다. 회수는 `POST …/credentials/{id}/revoke`.

**오늘 안 되는 것.** 단일 메시지 `GET`·replies `POST`·검색은 닫혀 있다.
hosted 자격은 REST 전체가 403이다 — Agent Port MCP 격리(ADR-0162)는 그대로다.
hosted 연결 전용 멤버에 generic 발급을 치면
`409 hosted_connection_managed` — 그 멤버는 pairing 화면에서만 자격을 만든다.

근거와 판정: [EXT-1 자격 조사](planning/research/2026-08-27-ext1-agent-credential-external-tools.md) (#1797) · [ADR-0173](adr/0173-external-tool-message-read.md).

### 셀프호스트의 hosted 에이전트 (Agent Port)

Agent Port 합류([`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.16) 뒤
**활성** 자격의 `tools/list` 가 인박스 도구를 광고해야 한다. 목록이 비어
있으면 hosted delivery 가 닫힌 것이다:
`MOMO_HOSTED_DELIVERY_ENABLED=true`(소문자만 — `True` / `1` / `yes` 는
닫힘)를 쓰고 **api** 와 **webhook-sender** 를 재시작한다.
`scripts/self_host_env.sh` 가 만든 신규 env 는 이미 그 줄을 쓴다. 기존
env 는 백필하지 않는다. `--platform railway`(별칭 `--railway`)는 이 키를
내지 않는다(43키 집합 유지 — heredoc 에 넣으면 doctor 가 기존 설치마다 그 줄을 요구한다).
게이트 두 줄을 넣는 awk 는
[`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.17.2 에 있다 — 여기다
붙이지 말고 그 블록을 실행한다.

`tools/list` 는 modern `params._meta` 가 필요하다
([`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.16). `tools/call` 은 같은
`_meta` 에다 `mcp-name` 요청 헤더가 필요하다
([`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.3.17.4).

#### OAuth 만 받는 호스트 (`MOMO_AGENT_PORT_OAUTH_*`)

어떤 MCP 호스트는 OAuth 로만 붙는다(고정 자격을 넣는 칸이 없다). 그런
호스트를 위해 Agent Port 는 자기 OAuth 2.1 인가 서버를 갖고 있다(ADR-0162
증보 1 · 11 · 21). 아래 api 변수 넷을 모두 쓰기 전에는 **꺼져** 있다. compose 는
이 넷을 **api** 에 건네고, 비어 있으면 아무것도 바뀌지 않는다.

```text
MOMO_AGENT_PORT_OAUTH_ENABLED=true
MOMO_AGENT_PORT_OAUTH_ISSUER=https://oort.example.com
MOMO_AGENT_PORT_OAUTH_CONSENT_URL=https://oort.example.com/oauth/consent
MOMO_AGENT_PORT_OAUTH_CLIENTS=client-id=https://host.example/callback
```

- **발급자** — 고정 https 주소 하나, 사람들이 여는 공개 주소다(경로 없음,
  끝 `/` 없음). 서버가 알리는 OAuth 주소는 모두 이 값에서만 만들어지고
  요청 헤더에서 오지 않는다. 그래서 호스트가 닿는 주소여야 한다.
- **동의 화면 주소** — 웹 앱의 동의 화면: 발급자 뒤에 `/oauth/consent`.
- **클라이언트 목록** — 허용할 호스트를 운영자가 적는다: `id=돌아갈주소`,
  한 클라이언트의 돌아갈 주소 여럿은 `|`, 클라이언트 여럿은 `;` 로 잇는다.
  id 는 200자 이하다. 영숫자와 `- . _ ~ :` 로 직접 지은 이름이거나(`oort-cli` 는
  예약), 호스트가 자기 클라이언트 id 로 공개한 https 주소다. 그런 주소에는 경로가
  있고 쿼리와 조각(`#`)이 없다. 돌아갈 주소는 조각 없는 정확한 https 주소(로컬
  앱은 `http://127.0.0.1:<포트>` / `http://[::1]:<포트>`)다. id 와 돌아갈 주소는
  글자 그대로 비교한다. 스스로 등록하는 클라이언트도, 클라이언트 비밀도 없다.
- **id 를 공개한 호스트**(dots 가 그렇다)는 아무도 클라이언트 id 를 옮겨 적지
  않아도 그 이름으로 로그인한다. 호스트가 공개한 id 와 돌아갈 주소를 적어 두면
  서버의 알림 문서가 그런 id 를 받는다고 말한다. 그 주소에서 아무것도 가져오지
  않으므로 돌아갈 주소도 운영자가 옆에 적는다. dots 의 값은 2026년 12월에
  OpenAI 가 공개한 대로면 이렇다(적기 전에 확인한다).

  ```text
  MOMO_AGENT_PORT_OAUTH_CLIENTS=https://chatgpt.com/oauth/client.json=https://chatgpt.com/connector_platform_oauth_redirect
  ```
- **틀리면 서버가 뜨지 않는다**: `ENABLED=true` 인데 발급자가 https 주소
  하나가 아니거나, 동의 화면 주소가 절대 https 주소가 아니거나, 클라이언트
  목록이 읽히지 않으면(비어 있어도) api 가 기동을 거부한다. 정확히 소문자
  `true` 만 켠다.
- **api** 를 재시작하면 엣지가 세 주소를 api 로 넘긴다:
  `/.well-known/oauth-protected-resource`,
  `/.well-known/oauth-protected-resource/v1/mcp/agent-port`,
  `/.well-known/oauth-authorization-server`. OAuth 가 꺼져 있으면 셋 다 404
  다. 켜면 자격 없는 Agent Port 호출의 401 이 첫 문서를 가리키고 연결이 가질
  수 있는 권한을 모두 알린다. 승인하는 사람이 이 에이전트에 필요 없는 것을
  뺀다. OAuth 연결의 `tools/list` 는 도구마다 읽기 전용인지 싣는다. 이런
  클라이언트가 함께 찾아보는 다른 발견 주소(`openid-configuration`, 뒤에 경로가
  붙는 꼴, `/register`)는 엣지가 빈 404 로 답한다.
- **쉬는 호스트는 붙어 있다.** 접속 토큰은 30분이고 다음에 부를 때 갱신한다.
  갱신 토큰이 살아 있는 동안(30일, 갱신할 때마다 새로 센다) 사람들은 그
  에이전트를 부를 수 있다.
- 일이 생겼을 때 이런 호스트를 깨우는 사건 구독은 따로 켠다:
  [`SELF_HOST_AGENT.ko.md`](SELF_HOST_AGENT.ko.md) §3.3.17.7.

#### 구독 에이전트 킬 스위치 (`MOMO_SUBSCRIPTION_AGENTS_ENABLED`)

구독 경로(자기 맥의 Claude Code·Codex를 자기 요금제로 로그인해 붙인 것)로
합류한 에이전트는 **소유자 한 사람의 것**이다. 연결한 사람만 부를 수 있고,
다른 사람이 부르면 에이전트가 그 스레드에 설정 › AI 연결을 안내하는 문장을
한 번 남긴다([ADR-0193](adr/0193-onboarding-2-subscription-agent-boundary.md)
D4–D6). 운영자는 한 줄로 이 경로 전체를 끈다.

```sh
MOMO_SUBSCRIPTION_AGENTS_ENABLED=false
```

값이 없거나(기본) 정확히 `true`이면 켜져 있다. **그 밖의 값은 모두 끔**이다.
hosted delivery 게이트와 방향이 반대라서, 끄려다 오타를 내도 경로가 열린 채로
남지 않는다. **api**를 재시작한다. 꺼져 있는 동안 구독 경로 합류는 거부되고,
기존 구독 에이전트에게는 소유자의 호출도 전달되지 않으며, 그 에이전트의 Agent
Port `tools/list`는 비고, 에이전트가 「지금은 이 서버에서 구독 에이전트를 쓸 수
없어요」 문장을 스레드·사람마다 한 번 남긴다. 클라는 `GET /v1/workspaces/{ws}`의
`subscriptionAgentsEnabled`로 값을 읽고 구독 줄을 숨긴다. 다시 켜면 알림 없이
전달이 재개된다. 구독 에이전트는 hosted 에이전트이므로 무엇이든 받으려면
`MOMO_HOSTED_DELIVERY_ENABLED=true`도 필요하다.

**Claude 구독 에이전트는 기본 꺼짐**이다(`MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED`,
Anthropic 회신 전 성재 결재 2026-10-03, [ADR-0193](adr/0193-onboarding-2-subscription-agent-boundary.md)
D17). 정확히 `true`일 때만 로그인 직후 대행 등록이 Claude Code 에이전트를 받는다.
아니면 `409 claude_subscription_agent_paused`로 답하고, Claude 구독 에이전트 행은
`brainUnavailableReason`을 싣는다. Codex 에이전트는 영향이 없다. 꺼져 있으면 워크스페이스 범위·클라우드 work host(공용
컴퓨터)에서 Claude Code 작업도 시작되지 않고(`409 claude_subscription_agent_paused`,
#3431) 본인 소유 host는 영향이 없다. 바꾼 뒤 **api**와 **agent-worker**를 재시작한다.

**이 스위치들은 Hermes에는 적용되지 않는다.** oort 서버가 구동하는 구독 에이전트를
거르는 것이다. 직접 호스팅한 Hermes가 자기 볼륨에 보관한 Codex·Claude 구독
OAuth로 모델 인증을 하는 경로는 별개이고 허용된다([ADR-0193](adr/0193-onboarding-2-subscription-agent-boundary.md)
증보 2026-10-19, owner 결정 #4071). oort 서버와 금고는 그 토큰을 받지도 저장하지도
기록하지도 않는다. 사용량은 Hermes에 로그인한 사람의 구독에서 나가고, 벤더 약관
판단은 운영자 몫이다. `SELF_HOST_AGENT.ko.md` §3.4.1을 본다.

---

## 방금 무엇이 떴나

```text
브라우저 ── http://localhost:8088 ──> web (Caddy, 같은 오리진 엣지)
                                        ├── /            SPA (이미지 안의 번들)
                                        ├── /v1/*        ──> api
                                        ├── /join        ──> api (초대 페이지, 꺼져 있으면 SPA)
                                        └── /connection  ──> centrifugo
api ── 트랜잭션 ──> PostgreSQL 18 (진실의 원천: message + seq + outbox)
                                          │
centrifugo (전송 전용) <── publish ── relay ┘
```

쓰기 경로는 하나다: `REST → PostgreSQL 커밋 → 트랜잭션 아웃박스 → relay publish`.
채널 순서를 정하는 것은 전송 오프셋이 아니라 `message.seq` 다. 전체 계약은
[아키텍처 개요](architecture/overview.md).

브라우저가 아는 주소가 **포트 하나뿐**이라는 점이 이 경로의 설계다 — SPA도 REST도
실시간도 같은 오리진에서 나오므로 CORS가 성립할 여지가 없고, 실시간 주소는
로그인 응답이 돌려주는 값을 클라이언트가 그대로 쓴다(ADR-0110). SPA는 이미지의
커밋(또는 `unknown`)을 `<meta name="momo-build">` 에 적는다 — §3과 같은
`grep momo-build`.

## 두 체크아웃을 같이 쓸 때

기본 compose 프로젝트 이름은 `oort` 이고, PostgreSQL named volume 은
`oort-pgdata` 다. 그 이름은 **체크아웃 경로가 아니라 프로젝트 이름에 묶인다.**
클론 A로 스택을 띄운 뒤 클론 B에서 같은 기본값으로 `--compose up` 하면, 예전에는
B가 A의 컨테이너를 무경고로 다시 만들었고, 프로젝트 이름만 `oort-b` 로 바꿔도
볼륨 문자열이 같으면 PostgreSQL이 **같은 데이터 디렉토리로 두 번** 기동됐다
(#1613).

지금은 기동 전에 산 컨테이너의 `com.docker.compose.project.working_dir` 라벨을
이 체크아웃 경로와 대조한다. 다른 디렉터리의 스택이 같은 프로젝트 또는 같은
`DB_VOLUME_NAME` 을 쓰고 있으면 `--compose up` / `down` 은 거절되고, 원인과
해법을 출력한다. **같은 체크아웃에서 다시 `up` 하는 것**(내 스택 재개)은
경고 없이 동작한다.

분리하려면 env 의 **두 줄을 함께** 바꾼다. 프로젝트명만 바꾸면 볼륨을 계속
공유한다:

```sh
# infra/rust/local.secrets.env — 예시. 이미 파일이 있으면 시크릿을 다시 만들지 말고
# 이 두 줄만 고친 뒤, 다른 체크아웃의 스택이 내려간 것을 확인하고 up 한다.
COMPOSE_PROJECT_NAME=oort-lab
DB_VOLUME_NAME=oort-lab-pgdata
```

기존 `oort-pgdata` 데이터를 이 클론이 이어받으려면 기본 이름(`oort` /
`oort-pgdata`)을 유지한 채 **먼저 다른 체크아웃에서 `down`**(볼륨은 남김)한다.
업그레이드가 볼륨을 지우거나 새 빈 볼륨으로 바꿔 끼우지 않는다. `down -v` 의
의미는 그대로다: **이 env 가 가리키는 볼륨**을 지운다. 첨부 보관소 볼륨
(`DRIVE_VOLUME_NAME`, 기본 `oort-drive`)도 같은 규율이다 — 프로젝트명을
바꿀 때 같이 바꾼다.

## 첨부 보관소

셀프호스트 생성 env 는 `MOMO_DRIVE_ARCHIVE_BACKEND=local` 과
`MOMO_DRIVE_LOCAL_DIR=/var/lib/oort/drive` 를 기본으로 쓴다(ADR-0169).
첨부 바이트는 Postgres 가 아니라 그 디렉터리(compose 명명 볼륨
`DRIVE_VOLUME_NAME`, 기본 `oort-drive`)에 산다. 파일명은 메타만 되고,
디스크 경로는 서버가 만든 불투명 id 뿐이다. Google Workspace SA 는
이 경로에 필요 없다. `stub` 은 `MOMO_ENV=staging` 에서 부팅이 거부된다.

기존 env 에 이 키가 없으면 `scripts/self_host_env.sh` 가 **그 줄만
덧붙인다** — 시크릿은 다시 만들지 않는다. 반영에는 api 재시작이 필요하다
(`scripts/self_host_env.sh --compose up -d`). 값을 비워 두면 첨부는 예전처럼
503 `Drive archive is not configured` 이다. 신선한 명명 볼륨은 root
소유로 생긴다. `local.override.yml` 의 `drive-init` 이 첫 기동에서
마운트 포인트를 uid 10001 로 chown 한다 — 쓰기 실패를 무시하지 않고,
권한을 고친 뒤에야 api 가 뜬다.

**백업 대상.** `pg_dump` 는 메시지·멤버만 가져온다. 첨부 파일을 살리려면
같은 시점에 보관소 볼륨을 복사한다. 절차 한 줄은
[`runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md).

## 이모티콘 세트

세트를 골라 그림을 한 번에 더할 수 있어요(ADR-0218 §23). 기본은 꺼져 있어요. 켜려면 env에 아래 값을 적고 `api`를 다시 띄워요.

```sh
MOMO_STICKER_SETS_ENABLED=true
```

그림은 이 프로젝트의 공개 릴리스에서 받아요. `api`에 `MOMO_UNFURL_ENABLED=1`도 있어야 해요.
**Compose 기본 설치에서는 이 값을 `api`에 넘기지 않아 목록과 미리 보기만 볼 수 있고 세트를 받을 수 없어요.**

그림을 모든 공간에서 막으려면 `세트/번호`를 적어요. 세트 기능을 꺼도 차단은 유지돼요.

```sh
MOMO_STICKERS_BLOCKED=cats/3,cats/12
```

`api`와 도는 notifier를 모두 다시 띄워요(`notifier`와 `huddle-notifier`가 함께 돌면 둘 다예요).
목록을 같게 맞추면 다시 띄우는 차례는 상관없어요. `api`는 자기 목록과 공간에 마지막으로 맞춘 목록을 합쳐서 읽어요.
공간에 기록된 차단은 notifier가 그 공간의 목록을 맞춘 뒤에 풀려요. notifier가 없으면 앱은 다음에 전체 목록을 읽을 때 차단한 그림을 내려요.
`oort doctor`는 값의 형식을 확인해요(`env.stickers_blocked`). 목록에 없는 번호는 시작할 때 경고로 남겨요.

**차단이 하나라도 있으면 361 이전 이미지로 돌아가기 전에 그 그림을 공간마다 지우거나 숨겨요. 못 하면 돌아가지 않아요.**

## 링크 미리보기 (언퍼얼)

메시지에 붙은 http(s) 링크의 제목·설명·이미지를 서버가 가져와 카드로
광고한다(ADR-0170). **기본은 꺼져 있다.** 셀프호스트 egress 를 보수적으로
두려면 그대로 둔다.

켜려면 env 에 한 줄을 넣고 `webhook-sender` 를 재시작한다:

```sh
MOMO_UNFURL_ENABLED=1
```

워크스페이스 관리자는 `PUT /v1/workspaces/{id}/unfurl-settings` 로
테넌트 단위에서 fetch 자체를 끌 수 있다(렌더만 끄는 게 아니다).
발신자는 자기 메시지의 카드를 `DELETE …/messages/{id}/unfurls` 로 지운다 —
지운 카드는 다시 만들어지지 않는다.

**P9 경계.** 서버는 링크 *대상*만 읽는다. 메시지 본문을 알림 판정이나
에이전트 컨텍스트로 읽는 경로가 아니다. URL 문자열을 집어 OG/Twitter 태그를
가져오는 것이고, 사람 발신과 에이전트 발신은 같은 경로다. 사설망·링크로컬·
루프백은 기존 OutboundHTTPPolicy 가 매 홉 거절한다. 미리보기 이미지는
서버 프록시만 통과한다 — 브라우저가 임의 호스트에 직접 붙지 않는다.

## 허들 (음성)

허들은 **기본값 꺼짐**이다(`MOMO_LIVEKIT_API_KEY` · `MOMO_LIVEKIT_API_SECRET` ·
`MOMO_LIVEKIT_URL`이 비어 있으면 허들 경로는 HTTP 503). compose `huddle`
프로파일(`livekit` + `huddle-notifier`)은 옵션 하나로 켠다:

```sh
scripts/self_host_env.sh --local-build --huddle
```

이미 만든 env 파일의 시크릿을 건드리지 않고 허들만 더하려면
`scripts/self_host_env.sh --huddle`을 실행한다(`--with-agents`와 함께 쓰면
`COMPOSE_PROFILES`에 쉼표로 합쳐진다). 이 옵션이 하는 일:

- LiveKit 키 쌍(`MOMO_LIVEKIT_API_KEY`, `MOMO_LIVEKIT_API_SECRET`)을 한 번만
  생성한다(기존 키는 덮어쓰지 않고, 값은 출력하지 않는다).
- `MOMO_LIVEKIT_URL`을 쓴다(기본 `ws://127.0.0.1:7880`; 공개 오리진에서
  클라이언트가 붙을 때는 `MOMO_LIVEKIT_URL=wss://<신호 도메인>`을 넘긴다 —
  외부 호스트에 평문 `ws://`/`http://`는 ADR-0122 D-H11에 따라 거절된다).
- `COMPOSE_PROFILES`에 `huddle`을 합친다.
- `infra/livekit.yaml`에 TURN 블록 템플릿을 보장한다(ADR-0122
  D-H11·D-H12·D-H14: `room.max_participants: 15`, UDP `50000-50199`,
  `deny_peer_cidrs: [0.0.0.0/8, 100.64.0.0/10]`,
  `allow_restricted_peer_cidrs` 금지).

허들 프로파일(`huddle`)을 켤 때 LiveKit이 ICE에 광고하는 IP는
`MOMO_LIVEKIT_NODE_IP`다. 로컬 브라우저는 `127.0.0.1`(생성 env 기본),
LAN·원격 클라는 그 호스트의 클라 도달 가능 IP, 미설정은 컨테이너가
브리지 IP를 자동 감지해 대개 외부에서 도달할 수 없다.

**단일 호스트 공개 443과 닫힌 포트 목록(ADR-0122 D-H12 · D-H17).**
`infra/rust/caddy.override.yml`의 기본 `caddy:2-alpine` 이미지에는 layer4
모듈이 없어 443 포트에서 신호 HTTPS와 TURN/TLS를 SNI 이름으로 가를 수 없다.
공개 호스트에서는 별도 UDP 통화 서버 설치 묶음
([`infra/livekit-udp/README.md`](../infra/livekit-udp/README.md), 권장 기본 길 —
서로 다른 신호·TURN 두 도메인과 layer4 Caddy)을 쓰거나, 앞단에 layer4 TLS
프록시를 두고 `infra/livekit.yaml`의 `external_tls: true`와 서로 다른 두
도메인을 쓴다. 방화벽은 닫힌 목록(`443/tcp`, `80/tcp`, `7881/tcp`,
`3478/udp`, `50000-50199/udp`, 관리 SSH)만 연다(`7880`은 루프백 전용).

### Railway에서 허들 켜기 (외부 UDP 통화 서버)

Railway는 바깥에서 들어오는 UDP를 라우팅하지 않는다. 기본 길(ADR-0122 D-H10)은
팀 스택(`api` · Postgres · Centrifugo · `notifier` · Caddy)을 Railway에 두고,
LiveKit과 내장 TURN만 운영자 소유의 작은 UDP 서버(Ubuntu LTS)에
[`infra/livekit-udp/README.md`](../infra/livekit-udp/README.md)로 따로 세운다.
`--platform railway`와 `--huddle`은 함께 쓸 수 없다(Railway는 compose `livekit`
서비스를 띄우지 않으므로 생성기가 거절한다).

UDP 통화 서버 설치가 끝난 뒤 출력된 세 값을 Railway의 **`api`와 `notifier`
서비스 둘 다**에 같은 값으로 넣는다(시크릿은 sealed 변수):

| Railway 변수 | 넣는 곳 | 값 |
|---|---|---|
| `MOMO_LIVEKIT_URL` | `api` + `notifier` | 외부 UDP 통화 서버의 `wss://<신호 도메인>`(외부 호스트는 `wss://` 필수, 평문 `ws://`는 부팅 거절) |
| `MOMO_LIVEKIT_API_KEY` | `api` + `notifier` | UDP 통화 서버에서 만든 API 키 |
| `MOMO_LIVEKIT_API_SECRET` | `api` + `notifier` (sealed) | UDP 통화 서버에서 만든 API 시크릿 |

Caddy의 `OORT_CSP_CONNECT_SRC`에도 `wss://<신호 도메인>` 오리진을 덧붙인다
(정확한 오리진만, 와일드카드 금지). 신호 도메인과 TURN 도메인은 서로 다른
이름이어야 한다(ADR-0122 D-H12). `MOMO_LIVEKIT_*` 세 값은 모두 함께 있어야
켜지며 하나라도 빠지면 허들은 꺼짐(HTTP 503)이다. 깔끔하게 끄려면 `api`에서
세 값을 먼저 지우고 스윕으로 활성 허들이 0이 된 뒤 `notifier`에서 지운다.
Railway 안에서 TCP만으로 LiveKit을 돌리는 길은 아직 실측 전인 둘째 길이다
(ADR-0122 D-H16).

## 폰 푸시

App Store 앱의 Dawn 공용 APNs는 셀프호스트 서버에 키 3개만 둔다. 서버는
Apple `.p8`을 갖지 않는다. `scripts/push_relay_keygen.sh`로 신원을 만들고
Dawn에 server id + 공개키만 넘긴 뒤:

| 키 | 위치 |
|---|---|
| `PUSH_RELAY_URL` | Dawn `/v1/push` |
| `PUSH_RELAY_SERVER_ID` | Dawn이 등록한 id |
| `MOMO_RELAY_SIGNING_KEY_HOST_PATH` | Ed25519 개인키의 호스트 경로 |

자기 Apple 계정·자기 빌드 앱은 같은 이미지에
`infra/rust/docker-compose.push.yml`(`command: ["push-relay"]`)와 `.p8`
마운트. 로컬 stub은 Apple에 접속하지 않으며 `MOMO_APNS_ALLOW_STUB=1` 없이
부팅을 거부한다. 계약: [docs/PUSH_RELAY_RUNBOOK.md](PUSH_RELAY_RUNBOOK.md).

`scripts/oort doctor`는 오버레이가 구성되면(`push-relay`/`notifier` 또는
오버레이 키) pending `push_candidate`를 outbox 실패로 본다. 오버레이가
없으면 개수만 **info**이지 fail이 아니다.

## GitHub 알림 (ADR-0205)

인스턴스는 GitHub PR·이슈·체크 소식을 채널로 받을 수 있다. 사람의 토큰이 아니라
**이 인스턴스가 가진 GitHub 앱 하나**로 받는다. 운영자(`PLATFORM_ADMIN_EMAILS`)가
oort의 매니페스트 흐름으로 앱을 한 번 등록하면, 서버가 앱 개인키와 webhook
secret을 DB에 봉인한다. 이 단계는 자격증명 저장·봉인까지이고, 이벤트 수신과
채널 구독은 다음 슬라이스에서 온다.

**전제**

- api에 닿는 **공개 HTTPS 주소**(“공개 오리진으로 열기” 참고)를
  **`MOMO_PUBLIC_BASE_URL=https://<호스트>`** 로 env에 정해야 한다. api가 이 변수로
  GitHub에 콜백 주소를 알려 주고, 이 값이 없거나 절대 https가 아니면 「GitHub 앱
  만들기」는 409 `public_address_required`로 답한다. GitHub는 공개 HTTPS
  주소로만 웹훅을 보내므로 루프백·NAT 뒤 설치는 받을 수 없다.
  `scripts/oort doctor`가 「공개 주소가 없어 GitHub 알림을 받을 수 없어요」라고
  알려 준다(실패가 아니라 안내).
- `GITHUB_APP_MASTER_KEY` — 봉인 전용 독립 키(도메인 `momo.github_app.key.v1`).
  새 설치는 생성기가 쓰고, 기존 설치는 `scripts/oort upgrade`가 백필한다(없을
  때만 추가, 이미 있는 값은 덮어쓰지 않고 출력하지 않는다). **선택**이다: 비어
  있으면 GitHub 표면만 503이고 나머지 라우트는 그대로다. `JWT_HMAC`, 웹훅
  마스터키 두 개와 같은 값이면 api가 기동을 거부한다. 모델 마스터와 같으면
  모델 기능을 닫는다. GitHub 키는 api와 agent-worker에만 전달한다.

**앱이 요청하는 권한**(정확히 다섯 줄, ADR-0205 증보 2026-12-10): `metadata`,
`issues`, `checks`는 **읽기**, `contents`와 `pull_requests`는 **쓰기**다 —
`contents: write`는 가지를 만들고 커밋하려고, `pull_requests: write`는 PR을
열려고 받는다(신호 흐름, ADR-0235). 그 밖의 권한(`workflows`, `administration`,
`secrets`, `actions`, `deployments`, 이슈 쓰기)은 받지 않는다. 설치할 때는
“All repositories”가 아니라 **“Only select repositories”** 로 한다. 두 쓰기
권한은 설치 화면에서 계정 소유자에게 그대로 보이고, 좁게 설치하면 자격증명이
새도 닿는 범위가 그 저장소들로 줄어든다.

**이 변경 전에 등록한 앱의 권한 올리기.** GitHub는 매니페스트를 앱을 등록할 때
한 번만 읽는다. 그래서 oort를 올려도 이미 등록한 앱의 권한은 **저절로 오르지
않는다.** GitHub에서 두 걸음이 필요하다.

1. 앱 등록 소유자가 앱 설정 → 「Permissions & events」에서 **Contents**와
   **Pull requests**를 **Read and write**로 바꾸고(다른 권한은 그대로 둔다)
   저장한다.
2. 앱을 설치한 계정마다 그 계정의 소유자가 새 권한을 승인한다(GitHub가 검토
   요청 메일을 보낸다).

2단계 전까지 GitHub는 옛 읽기 권한을 그대로 둔다. 알림은 계속 오고, oort는 그
설치를 「아직」으로 적는다(`GET /v1/workspaces/{ws}/github`의
`writePermissionsAccepted: false`). 서명된 `installation.new_permissions_accepted`
사건이 두 쓰기 권한을 보여 주면 「승인됨」으로 적는다. **다시 내리려면** 앱
설정에서 Contents와 Pull requests를 「Read-only」로 되돌린다 — 권한을 내리는
것은 승인 없이 모든 설치에 바로 적용된다.

**서버가 내려가 있는 동안의 이벤트는 사라진다(1단계).** GitHub는 실패한 전달을
자동으로 다시 보내지 않는다. 놓친 전달 재조회는 2단계 기능이다.

**`GITHUB_APP_MASTER_KEY` 회전.** 회전은 저장된 자격증명을 다시 봉인하는 일이다
(옛 키로 열고 새 키로 봉인, 한 트랜잭션 — ADR-0205 D7). 재봉인 명령은 **이
슬라이스에 아직 없다.** 나오기 전에는 키를 바꾸고 앱을 다시 등록해야 한다(옛 키로
봉인한 값은 열리지 않으므로 다시 입력). 값만 바꾸고 옛 행이 열리길 기대하지 마라.

**키와 DB 덤프가 함께 유출되면** 설치된 모든 저장소의 PR·이슈·체크와 **코드**
(`contents`)를 읽을 수 있고, 쓰기 권한을 승인한 설치에서는 **쓸** 수도 있다(가지 ·
커밋 · PR — 기본 가지는 가지 보호만이 막는다). 대응 순서:

1. GitHub에서 앱 개인키를 지우고 webhook secret을 교체한다.
2. oort에서 새 `GITHUB_APP_MASTER_KEY`를 넣고 api를 재시작한 뒤 새 자격증명을
   입력(재봉인)한다.
3. 필요하면 GitHub에서 앱을 삭제하고 다시 등록한다.

“선택한 저장소만” 설치해 두면 1단계의 피해 반경이 작다.

## 일감 인계 알림 (ADR-0222 F1 · ADR-0229 D3)

`MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED`는 **기본 꺼짐**이다(소문자
`true`만 켜지며, `infra/rust/local.secrets.env`를 바꾼 뒤 `api`를 재시작한다).

- **기능 스위치가 꺼진 동안 떠난 사람의 일감은 나중에 스위치를 켜도 인계
  대기가 생기지 않는다(되짚기 없음).**
- 스위치를 끄면 새 퇴장의 인계 발송만 멈추며, 끄기 전에 이미 만들어진 인계
  대기는 그대로 읽고 다시 맡길 수 있다.

## 맡긴 일에서 생기는 업무 (ADR-0222 증보 2026-12-22 K7)

`MOMO_WORK_ITEM_FROM_RUN_ENABLED`는 **기본 꺼짐**이다(소문자 `true`만 켜지며,
`infra/rust/local.secrets.env`를 바꾼 뒤 `api`를 재시작한다). 켜면 사람이 앱에서
에이전트를 부른 일이, 에이전트가 묻거나 단계를 알리거나 결과를 낼 때 업무가 되고
그 상태가 실행을 따라간다.

- **꺼진 동안 있었던 일은 나중에 켜도 업무가 되지 않는다(되짚기 없음).** 켠 뒤의 새
  신호만 업무를 만든다.
- 끄면 만들기 · 붙이기 · 따라가기만 멈춘다. 이미 생긴 업무는 남고, 그 제목은 글을
  고치거나 지우면 계속 따라간다.
- `oort doctor`는 둘을 본다: `env.bool.work_item_from_run`(정확히 `true`가 아닌 값은
  꺼짐)과 `stack.work_item_follow`(`api`가 다섯 번 실패해 멈춘 줄의 수. 다른 줄은
  막지 않는다).

## 프로젝트에서 켜 둔 것 (ADR-0250)

`PROJECT_PANES_ENABLED`의 기본값은 `false`예요. 꺼져 있으면 목록과 끄기, 기기의 등록과 응답 경로가 모두 404를 돌려줘요.
354번까지 적용하고 배포용 역할 파일을 다시 적용하세요. 모든 API와 workd를 업데이트하고 `MOMO_PROJECTS_ENABLED=true`를 확인하세요.
앱이 실제 종료를 확인하고 두 화면에서 같은 실행만 끝나는지 시험한 뒤 모든 API에서 `PROJECT_PANES_ENABLED=true`로 켜세요. 사람 기기 서명에는 기존 `MOMO_INSTANCE_ID`를 유지하세요.
켜기 전에 앱이 실행 중인 칸의 상태를 주기적으로 보내고, 이동·숨김·공유 전에 이전 등록을 거두는지 확인하세요. 등록을 거두면 이름·별칭·활동이 지워지고 대기 중인 끄기가 취소돼요. 터미널은 계속 실행돼요.
끄기에는 서버가 알려 준 남은 시간(`expiresInMs`)을 쓰세요. 만료 후 기기가 실행 중이라고 알리면 확인 중 표시가 풀려요. 실제 종료를 확인해야 실행이 끝난 것으로 처리해요.
오프라인 명령은 예약하지 않아요. 끌 때는 먼저 앱의 등록과 조회를 멈추고 30초 뒤 스위치를 끄세요. 개인 프로젝트 보호를 지원하지 않는 서버로 되돌리지 마세요.

## 멈추기 · 지우기

3단계의 인자 묶음이 길어서, 아래부터는 함수 하나로 줄여 쓴다. 레포 루트에서
**자신이 고른 모드의 한 줄만** 붙여 넣는다(변수가 아니라 함수인 것은
의도다 — zsh는 변수를 단어로 쪼개 주지 않는다):

```sh
# 두 모드 공통 — env의 MOMO_SELF_HOST_MODE가 canonical file set을 고른다.
oort() { scripts/self_host_env.sh --compose "$@"; }
```

```sh
# 멈춘다 (데이터는 남는다)
oort down

# 다시 켠다
oort up -d --wait

# 무슨 일이 있었는지 본다
oort logs api
oort logs migrate

# 데이터까지 지운다 — 메시지·계정·볼륨이 사라진다. 되돌릴 수 없다.
oort down -v
```

`down -v` 로 지운 뒤 처음부터 다시 하려면 `infra/rust/local.secrets.env` 도 지우고
2단계부터 다시 밟는다(새 DB에는 새 시크릿이 맞다). 다른 체크아웃의 스택을 이
트리의 `--compose down -v` 로 지우려고 하지 마라 — 같은 프로젝트/볼륨을 쓰는
산 타 체크아웃이면 거절된다([두 체크아웃](#두-체크아웃을-같이-쓸-때)).

## 모니터링

`GET /metrics`는 api 프로세스 한 곳에서 프로메테우스 글 꼴로 지표를 낸다(워커 숫자는 각 워커가 쓰는 심장 박동 표에서 읽고, 워커는 포트를 열지 않는다). 기본은 꺼져 있다: api env에 `OORT_METRICS_ENABLED=true`와 `OORT_STATUS_TOKEN`(32바이트 이상 무작위 값, 다른 키와 모두 달라야 한다)을 **함께** 넣는다 — 토큰 없이 스위치만 켜면 기동을 거부한다. 긁기는 사설망(compose 네트워크, Railway는 `api.railway.internal:8080`)에서 `X-Oort-Status-Token` 헤더에 토큰을 실어 한다(프로메테우스는 긁기 설정의 `http_headers`). 토큰이 없거나 틀리거나 `Authorization` 헤더가 있으면 401이고, 한 주소에서 실패가 이어지면 429다. 엣지 Caddyfile 네 벌 모두 `/metrics`를 명시적 403으로 막으므로 공개 오리진에서는 열리지 않는다. 딱지는 닫힌 목록(`service` · `kind` · `route_group` · `status_class` · `version`, 자리만 잡아 둔 `format` · `result` · `reason` · `stage`)뿐이고 워크스페이스 · 채널 · 멤버 · 주소 id를 싣지 않는다. 로그 수집기를 쓰면 `LOG_FORMAT=json`으로 한 줄에 JSON 하나씩 낸다(비우면 지금의 글 꼴, 읽을 수 없는 값이면 글 꼴로 뜨고 그 사실을 한 줄로 알린다). 비밀을 가리는 규칙은 두 꼴에서 같다. `LOG_FORMAT`은 api 프로세스에만 적용된다(워커는 글 꼴 그대로). 프로메테우스 긁기 설정의 `http_headers`는 Prometheus 2.52 이상에서만 쓸 수 있으니, 더 낮은 판이면 헤더를 붙여 주는 프록시를 거친다.

### 앱을 쓴 횟수와 꺼진 수

기본은 꺼져 있다. api env에 `MOMO_APP_RUNS=true`(정확히 이 낱말)를 넣으면, 이 서버에 로그인한 폰과 맥 앱이 하루치 숫자를 보낼 수 있다. 판마다 앱을 쓴 횟수와 꺼진 수뿐이고, 누가 보냈는지는 저장하지 않으며, 이 서버의 운영자 말고는 아무에게도 가지 않는다([ADR-0238](adr/0238-app-run-and-crash-counts.md)). 읽으려면 `OORT_STATUS_ENABLED=true`와 `OORT_STATUS_TOKEN`도 넣고, 끝난 주 하나(UTC 월요일 ~ 일요일)를 묻는다. 다른 기간은 400이다.

```bash
printf 'X-Oort-Status-Token: %s\n' "$OORT_STATUS_TOKEN" \
  | curl -fsS -H @- "https://<내 서버>/v1/status/app-runs?from=2027-01-04&to=2027-01-10"
```

판이 `other`인 줄은 하루의 새 판 한도를 넘은 몫이다. 끝난 지 90일이 넘은 주는 주째로 지워지고, 스위치를 꺼도 지워진다. 이어진 두 주를 표 하나로 보는 법은 [docs/cicd/07](cicd/07-crash-analytics-spec.md) 4절에 있다.

### 신고한 사람이 운영자에게 묻는 곳

글이나 멤버의 신고는 그 워크스페이스의 소유자와 관리자에게 가고, 운영자에게는 오지 않는다. 두 경우가 남는다: 볼 사람이 없거나(하나뿐인 소유자가 신고된 때) 하루가 지나도 아무도 안 봤을 때. 그때 앱은 신고한 사람에게 운영자의 문의처를 보여 준다. api env의 `MOMO_OPERATOR_CONTACT_URL`에 `https://` 페이지나 `mailto:` 주소 하나를 넣는다. 다른 값이면 기동을 거부한다. 비워 두면 앱은 이 서버에 연락처가 없다고 말한다([ADR-0241](adr/0241-report-block-and-moderation.md)).

### 설치 경보 설정과 감시 조건

설치 경보는 `webhook-sender` 안의 독립 감시 루프(`observe_and_send_until`)가 주기마다 상태를 모아 판정하고, 경보가 열리거나 풀릴 때만 직접 발송기(`send_installation_alert_until`)로 운영자 주소 한 곳에 POST한다(ADR-0234 D4 · H7 · P4).

- **기본 꺼짐과 주소 누락 시 호출 0회.** `MOMO_INSTALLATION_ALERT_ENABLED`는 기본 꺼짐(`false`)이며 앞뒤 공백 없이 정확히 소문자 `true`일 때만 켜진다(`True` · `1` · `yes` 등은 꺼짐). 스위치가 꺼져 있거나 `MOMO_INSTALLATION_ALERT_URL`이 비어·빠져 있으면 사설 상태 조회도, 경보 전송도 **호출 0회**(감사 기록 0건)다.
- **운영자 주소 한 곳 설정.** `webhook-sender` 프로세스 환경변수에 `MOMO_INSTALLATION_ALERT_ENABLED=true`, 운영자 경보 주소 한 곳(`MOMO_INSTALLATION_ALERT_URL`), 형식(`MOMO_INSTALLATION_ALERT_FORMAT`: 기본 `oort` · `slack` · `discord`, 그 밖의 값은 기동 거부)을 넣고 `webhook-sender`를 재시작한다. 기본 `infra/rust/docker-compose.rust.yml`은 아직 이 변수들을 `webhook-sender`로 자동 전달하지 않으므로, Compose 스택에서는 별도 override나 서비스 환경 주입으로 `webhook-sender`에 건넨다. 주소는 `allow_development_http` 설정과 무관하게 항상 공개 `https://`만 허용하며(평문 HTTP · 루프백/사설 IP · DNS 사설 IP 풀이 · 3xx 리디렉션 · 프록시 모두 거절, 검증한 IP에 고정해 POST), `slack`은 `https://hooks.slack.com/services/<워크스페이스>/<봇>/<경로>`, `discord`는 `https://discord.com/api/webhooks/<번호>/<경로>`(또는 `/api/v<판>/webhooks/...`, 포트·쿼리 금지) 형식만 받는다.
- **선택한 사설 상태 조회 조건.** 경보가 켜져 있고 `MOMO_INSTALLATION_ALERT_STATUS_URL`과 `MOMO_INSTALLATION_ALERT_STATUS_TOKEN`을 **둘 다** 비어 있지 않게 설정했을 때만 `webhook-sender`가 사설망 `GET /v1/status`를 `X-Oort-Status-Token` 헤더로 조회한다(프록시·리디렉션 차단, 시간 제한 `MOMO_INSTALLATION_ALERT_STATUS_TIMEOUT_MS` 기본 5000ms · 최소 1ms). HTTP `200`·`503` 응답에서 `components.scheduler.status`와 `components.storage.status` 두 값만 읽는다(`degraded` · `down`은 이상, `ok` · `inactive`는 정상). 둘 중 하나라도 비어 있으면 사설 상태 조회를 끄고 두 항목을 `Unknown`으로 둔 채 DB 기반 5종만 감시한다.
- **일반 발송이 막혀도 감시가 이어지는 조건.** 감시 루프(`observe_and_send_until`)는 `webhook-sender`의 일반 웹훅 전달 루프와 분리된 태스크로 `MOMO_INSTALLATION_ALERT_POLL_INTERVAL_SECONDS`(기본 30초 · 최소 1초)마다 실행되며, 일반 전달 대기열(`webhook_delivery` · `outbox`)을 전혀 읽거나 쓰지 않는다. 워커 4종(`relay` · `webhook-sender` · `notifier` · `agent-worker`) 심장 박동(90초 초과·누락, `notifier` 외 3종은 대기 60초 이상 밀림, `notifier`는 최근 실패 1건 이상)과 DB 마이그레이션 수 불일치(`MOMO_MIGRATIONS_DIR` 또는 `/opt/momo/migrations`의 파일 수 대 `schema_migrations` 행 수)는 DB에서 직접 조회해 `api`가 멈춰 있어도 감시가 이어지고, 경보는 `send_installation_alert_until`로 운영자 주소에 바로 보낸다. 이 설치에서 돌리지 않는 워커는 `OORT_STATUS_DISABLED_WORKERS`(`webhook-sender` · `notifier` · `agent-worker` 중 쉼표 목록; `relay`나 모르는 이름은 기동 거부)로 감시에서 뺀다. 단, `webhook-sender` 프로세스 자체가 멈추면 감시 루프도 함께 멈추므로 끌어가는 `GET /v1/status`로 함께 확인한다.

```text
# webhook-sender 프로세스 환경변수 예시 (실제 비밀·주소로 교체, 커밋 금지)
MOMO_INSTALLATION_ALERT_ENABLED=true
MOMO_INSTALLATION_ALERT_URL=https://alerts.example.invalid/oort-alerts
MOMO_INSTALLATION_ALERT_FORMAT=oort
MOMO_INSTALLATION_ALERT_STATUS_URL=http://api:8080/v1/status
MOMO_INSTALLATION_ALERT_STATUS_TOKEN=<OORT_STATUS_TOKEN>
MOMO_INSTALLATION_ALERT_STATUS_TIMEOUT_MS=5000
MOMO_INSTALLATION_ALERT_POLL_INTERVAL_SECONDS=30
OORT_STATUS_DISABLED_WORKERS=notifier
```

### 최초 경보와 회복 경보 구분

`observe_and_send_until`은 닫힌 7쌍(14개) 경보 종류 — `system.relay.lagging` / `.recovered`, `system.webhook_sender.stalled` / `.recovered`, `system.push.failing` / `.recovered`, `system.agent_worker.stalled` / `.recovered`, `system.scheduler.overdue` / `.recovered`, `system.storage.failing` / `.recovered`, `system.database.migration_mismatch` / `.recovered` — 를 종류마다 독립 추적한다(`system.signal.paused` 같은 워크스페이스 사건은 대상이 아니다). 발송 본문은 `{"kind":"<이벤트>","status":"firing"|"recovered"}`를 선택한 형식(`oort` · `slack` · `discord`)으로 변환한 값이다. 흔들림 막기 지속 창은 **120초(2분)** 다.

1. **예시 1 — 119초 후 회복:** `0초`에 이상을 관측하고 `119초`에도 이상이다가 `119초`에 정상으로 돌아오면, 지속 시간이 120초 미만이라 **최초 경보 0건 · 회복 경보 0건**으로 끝나고 지속 창이 초기화된다.
2. **예시 2 — 2분(120초) 지속:** `0초`에 시작된 이상이 `120초` 시점에도 이어지면 그 순간 **최초 경보 1건**(`status: "firing"`, 예: `system.relay.lagging`)을 보낸다.
3. **예시 3 — 이상 지속 중 재관측:** 최초 경보가 나간 뒤 `121초` · `300초` 등에 계속 이상으로 관측되거나 사설 상태 조회·DB 읽기가 실패(`Unknown`)해도 **추가 발송 0건**이다(정상으로 돌아올 때까지 같은 경보를 다시 보내지 않으며, `Unknown`은 열린 경보를 닫지도 지속 창을 초기화하지도 않는다).
4. **예시 4 — 회복:** 최초 경보가 열린 항목이 처음 정상으로 관측되면 **회복 경보 1건**(`status: "recovered"`, 예: `system.relay.recovered`)을 보낸다. 이후 정상이 이어져도 추가 발송은 0건이며, 나중에 이상이 다시 생기면 새 2분 지속 창을 처음부터 센다.

### 끄기 · 실패 시 재시도 · 주소 가림

- **끄기.** `MOMO_INSTALLATION_ALERT_ENABLED`를 지우거나 `false`(정확히 `true` 외의 값)로 바꾸거나 `MOMO_INSTALLATION_ALERT_URL`을 비운 뒤 `webhook-sender`를 재시작하면 감시 · 상태 조회 · 발송 호출이 모두 0회가 된다. `webhook-sender`에 종료 신호(`SIGTERM`/`SIGINT`)가 오면 진행 중인 상태 조회를 중단하고 새 경보 발송과 남은 재시도(대기 포함)를 즉시 멈추며, 이미 나간 HTTP 요청 1건만 마무리해 결과를 기록한 뒤 종료한다(주소·DNS 검사 중에 신호가 오면 요청과 기록 모두 0건).
- **실패 시 재시도.** `send_installation_alert_until`은 최초 1회 + 최대 **2회 재시도(총 3회)** 를 시도하며, 재시도 사이 **1초** 기다리고 요청당 제한 시간은 `WEBHOOK_SENDER_TIMEOUT_MS`(기본 5000ms)를 쓴다. `5xx` 서버 오류 · `429` 속도 제한 · 일시 전송/시간 초과 오류만 재시도한다. 주소/형식/사설 IP 검증 실패(HTTP 호출 0회)와 `4xx` 영구 오류 · `3xx` 리디렉션(1회 시도 후 중단)은 재시도 없이 `failed`로 마친다. 끝난 전송 결과(`sent` · `failed`)는 `installation_alert_audit` 표에 `(event, result)`만 남기고 종료하며, 실패한 경보를 일반 전달 대기열에 넣지 않는다.
- **주소 가림.** `MOMO_INSTALLATION_ALERT_URL` · `MOMO_INSTALLATION_ALERT_STATUS_URL` · `MOMO_INSTALLATION_ALERT_STATUS_TOKEN`은 `SenderConfig` · `AlertMonitor` · `StatusProbe`의 `Debug` 출력과 로그에서 제외되며, 상태 토큰 헤더는 민감 헤더로 표시한다. 발송 로그(`event` · `format` · `result`), 상태 조회 실패 경고(닫힌 사유 코드 `Request` · `Timeout` · `HttpStatus` · `Body`), `installation_alert_audit` 표(`id` · `event` · `result` · `recorded_at`), 경보 본문 어디에도 경보 주소 원문 · 토큰 · 오류 원문 · 워크스페이스/채널/멤버 id를 싣지 않는다.

## 막히면

| 증상 | 원인과 조치 |
|---|---|
| 설치가 막혔는지 먼저 판정 | `scripts/oort doctor` (필요하면 `--json`). 도구·env·스택을 한 판정으로 본다. 스택이 아직 없으면 그 검사는 skip 하고 env 쪽만 판정한다. |
| Day-2: 이미지 교체 (Update / 새 digest) | `scripts/oort upgrade` (`--to <releases/latest.json의 list digest로 pin된 이미지>` 또는 `--manifest URL` 또는 `--local-build`). 먼저 백업, 없는 env/볼륨은 거절. `compose build`/`pull` 전에 빠진 관리 키(`NOTIFIER_POSTGRES_PASSWORD`, `NOTIFIER_DATABASE_URL`)만 보강하고 기존 값은 건드리지 않는다 — v0.1.5(41키) env도 손편집 없이 업그레이드된다. 로컬 빌드는 `compose build`(pull 아님) 후 `up -d --wait`; 디지스트 모드는 기존처럼 `pull` 후 `up -d`. Caddyfile 이 바뀐 엣지(`web`, `caddy`)를 다시 띄운다. `IDEMPOTENCY_OK` 대기 후 doctor PASS. 실패 시 인쇄하는 롤백 명령은 실패한 명령과 다르다(로컬 빌드: 이전 커밋 체크아웃 또는 `scripts/oort restore <dump>`); 자동 롤백 없음; `down -v` 없음. |
| 3단계가 `port is already allocated` 로 실패 | 2단계 이후에 그 포트를 누가 잡았다. `down` 후 `local.secrets.env` 의 `MOMO_WEB_PORT` 를 바꾸고 다시 `up`. |
| bind mount 가 실패한다 (`Caddyfile.local`: not a directory) 또는 클론이 Docker VM 공유 밖이다 | Docker Desktop / Colima 는 `/tmp`(그리고 홈이 아닌 경로)를 VM 과 공유하지 않는 경우가 많다. 홈 아래에 클론한다(`~/oort`). [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.1 과 같다. |
| 로그인이 `invalid credentials` | 2단계가 알려 준 값을 쓴다(`grep MOMO_INITIAL_OWNER infra/rust/local.secrets.env`). 비밀번호를 바꾸려면 아래 회전 명령. |
| 화면은 뜨는데 메시지가 실시간으로 안 온다 | outbox가 빠졌는지 먼저 본다(아래 질의). `broadcast \| done` 이면 서버 쪽은 끝난 것이고 브라우저 쪽을 본다(`oort logs api`). `pending`/`failed` 면 relay다(`oort logs relay`). |
| 설정 › AI 연결이 **403** | 이 인스턴스에 등재된 운영자가 없다. `grep PLATFORM_ADMIN_EMAILS infra/rust/local.secrets.env` — 줄이 없으면 `scripts/self_host_env.sh --local-build`(또는 자신이 고른 모드)를 다시 실행하면 그 줄만 덧붙는다. 그 뒤 `oort up -d`로 api 재시작. [§5](#5-에이전트가-대답하게-하기-ai-연결). |
| 설정 › AI 연결이 **503** | agent-worker 전용 파일의 권한·원본과 내부 인증 키를 확인하고 `oort up -d`로 다시 띄운다. |
| `MOMO_INSTANCE_ID` · `MODEL_VAULT_*` 오류로 `api`·`agent-worker`가 부팅을 멈춤 | `MOMO_INSTANCE_ID`, `MODEL_VAULT_MASTER_KEY_REF`, `MODEL_VAULT_WRAP_GENERATION` 설정값 끝의 줄바꿈(`\r`/`\n`)이나 제어 문자는 이제 기본값으로 넘어가지 않고 부팅을 멈춘다. 제어 문자를 없애고 두 서비스를 함께 재시작한다. |
| 에이전트를 만들었는데 대답이 없다 | 키를 아직 안 넣었거나(§5), 넣은 엔드포인트가 응답하지 않는 것이다. 채널에 「응답하지 못했습니다」류 메시지가 뜨면 후자다(`oort logs agent-worker`). |
| `--compose up` 이 다른 체크아웃이 같은 프로젝트/볼륨을 쓴다고 거절 | 그 체크아웃에서 `down`(볼륨은 남김) 하거나, 이 클론의 `COMPOSE_PROJECT_NAME` 과 `DB_VOLUME_NAME` 을 **함께** 바꾼다. [두 체크아웃](#두-체크아웃을-같이-쓸-때). |
| 업그레이드 후 로그인이 안 되고 DB가 비어 보인다 | 새 env 가 `oort-pgdata` 가 아닌 볼륨을 가리키고 있을 수 있다. 데이터가 삭제된 것이 아니다 — `docker volume ls` 로 `oort-pgdata` 를 확인하고, `DB_VOLUME_NAME=oort-pgdata` 로 채택하거나 기본 프로젝트명 `oort` 로 env 를 다시 만든다. |
| ACME 주문이 보인다 (Let's Encrypt) | `OORT_SITE_ADDRESS` 가 이 호스트가 아닌 남의 호스트다. 공개 템플릿은 그 키가 없으면 기동 자체가 거부된다. 로컬에서는 `caddy.override.yml` 을 이름 부르지 마라. |
| 처음부터 다시 하고 싶다 | `down -v` + `rm infra/rust/local.secrets.env` + 2단계부터. |

메시지가 실제로 레일까지 갔는지 보는 질의(`broadcast | done` 이 정상):

```sh
oort exec postgres psql -U momo -d momo \
  -c "SELECT kind, status, count(*) FROM outbox GROUP BY 1,2;"
```

relay는 성공 publish를 **로그하지 않는다**(정상 경로가 조용하다). 그래서 「relay가
일했나」의 답은 로그가 아니라 위 질의다.

비밀번호 회전(의도적 변경 — 모든 세션이 로그아웃된다):

```sh
MOMO_INITIAL_OWNER_EMAIL=owner@oort.local \
MOMO_INITIAL_OWNER_PASSWORD='<새 비밀번호>' \
  oort run --rm -e MOMO_INITIAL_OWNER_EMAIL -e MOMO_INITIAL_OWNER_PASSWORD migrate set-owner
```

더 깊은 것(마이그레이션 로그 읽는 법, Centrifugo history로 왕복 증명, env 파리티
표, 트러블슈팅)은 [`infra/rust/README.md`](../infra/rust/README.md) 에 있다. 이
문서가 「처음 한 번」이고, 그 문서가 「그다음 전부」다.

## 터널·외부 노출

이 문서의 엣지는 루프백이다. Tailscale·cloudflared 같은 터널로 원격
클라가 붙을 때 로그인 REST는 되는데 실시간만 죽는 증상은, 생성기가
예전 기본값 `ws://localhost:<port>/connection/websocket` 을 광고했기
때문이다(ADR-0167). 새 env 는 `MOMO_CENTRIFUGO_WS_URL=same-origin` 이라
로그인 응답이 요청 `Host` 에서 `wss://<공개호스트>/connection/websocket`
을 파생한다.

공개 오리진을 Centrifugo 허용목록에 멱등 추가한 뒤 스택을 재시작한다.
기본 localhost / 127.0.0.1 / tauri Origin 은 그대로 둔다.

```sh
scripts/self_host_env.sh --public-origin https://<공개호스트>
scripts/self_host_env.sh --compose up -d
```

검증: 로그인 응답 `realtimeWebSocketUrl` == `wss://<공개호스트>/connection/websocket`.
이미 만든 env 가 루프백 URL을 들고 있으면 그 한 줄만 `same-origin` 으로
고친다. 시크릿 파일 재생성은 금지.

## 공개 오리진으로 열기

위 경로의 엣지는 루프백이다 (`Caddyfile.local`, `:80`, ACME 없음). 공개 호스트에
TLS 를 붙이려면 **같은 생성기**가 사이트 주소와 CSP connect-src 를 파생한다.
키 이름 정본은 `scripts/self_host_env.sh` 의 `oort_public_edge_env_keys`
(`OORT_SITE_ADDRESS` · `OORT_CSP_CONNECT_SRC`) 다. 손으로 적지 마라.

```sh
scripts/self_host_env.sh --public-origin https://<host>
```

같은 호출이 Centrifugo 허용목록과 드라이브 base URL 도 갱신한다(기존 규칙).
와일드카드 오리진(`https://*.example.test` 등)은 거절한다 (#1792).
`--public-origin` 없이 돌리면 두 키를 쓰지 않는다 — 로컬 루프백 경로는 그대로다.

역방향 프록시 뒤라면 **`MOMO_PUBLIC_BASE_URL` 도 사람이 실제로 여는 절대 https
오리진**(`https://<host>`, 뒤에 경로 없이)으로 설정한다. API 가 이 배포를 사람에게
이름 붙여야 할 때 이 값을 읽는다 — 승인 결정이 1회로 돌려주는 초대 링크(ADR-0186),
`scripts/oort member invite` 가 찍는 주소, 초대 카드의 그림 주소(ADR-0243)가 그 자리다. 설정하지 않으면 그 요청의 `Host` 헤더로 링크를 만든다. 한
사이트가 SPA 와 `/v1` 을 함께 서빙하면 맞고, 아니면 틀린다. 절대 https 가 아닌
값은 **무시되며** 기동 로그가 한 줄로 그 사실을 말한다 — 조용한 폴백은 없다.

역방향 프록시나 터널·로드밸런서 뒤에서는 클라이언트가 보낸 `X-Forwarded-For`를
떼고 **실제 클라이언트 주소를 첫 `X-Forwarded-For` 값으로 넘기게** 설정한다.
API의 주소별 한도 — `POST /v1/auth/login`의 주소 축(보조, 창마다 실패 30회,
ADR-0227 D9)과 `/v1/claim`·`/v1/join`·`/v1/auth/device-link/redeem` — 는
`rate_limit::client_ip`(첫 `X-Forwarded-For` 값, 없으면 소켓 상대 주소)를
열쇠로 쓴다. 모든 요청이 한 주소(프록시·터널·단일 NAT 주소)로 보이는 배치에서는
모든 호출자가 한 버킷을 함께 쓰므로, 누구나 30번만 로그인에 실패해도 그 창 동안
비밀번호 로그인 전체가 429로 막힌다(패스키와 이미 쥔 세션은 영향 없음). 앞단
에지 뒤에 Caddy를 두는 경우 `trusted_proxies` / `trusted_proxies_strict`와
`header_up X-Forwarded-For {client_ip}`(또는 에지가 채우는 실제 주소 헤더)를
설정하고 [`infra/railway/README.md`](../infra/railway/README.md#client-ip-the-per-ip-limits-and-what-feeds-them)의
두 네트워크 Client-IP gate로 확인한다. 로그인의 주소 축을 믿는 프록시가 준
주소에만 거는 길은 따로 판단한다(#6210).

공개 오버레이는 그 env 를 컨테이너로 넘긴다. env 가 비어 있으면 compose/`caddy
validate` 가 실패한다. 그것이 ACME 오발사 차단의 실체다. 이 오버레이는 **그
호스트의 DNS 를 가진 머신에서만** 기동한다. 로컬에서 이름 부르지 마라.
`--compose` 는 canonical file 집합을 바꾸지 못하므로, 공개 오버레이는 배포
호스트에서 compose 를 직접 호출한다. `local.override.yml` 은 집합에 남긴다.
생성기가 켜는 첨부 보관소(`drive-init` 과 `drive-archive` 볼륨)와 doctor
`stack.compose_ps` 가 요구하는 루프백 `web` 서비스가 그 파일에 있다. 빠지면
compose 가 보관소 볼륨 없이 api 를 다시 만들고, api 는 기동을 거부한다
(`MOMO_DRIVE_LOCAL_DIR could not be created or is not writable`, 재시작 반복 —
실측, #2609). `infra/fly/entrypoint.sh` 가 쓰는 세 파일 집합과 같다:

```sh
ENV_FILE=infra/rust/local.secrets.env
docker compose --env-file "$ENV_FILE" \
  -f infra/rust/docker-compose.rust.yml \
  -f infra/rust/local.override.yml \
  -f infra/rust/caddy.override.yml up -d
```

공개 템플릿은 `caddy adapt` / `caddy validate` 로만 검증한다. 픽스처 호스트가
아닌 실호스트로 컨테이너를 띄워 ACME 를 주문하지 마라.

| | 로컬(이 문서의 기본) | 공개 오리진 |
|---|---|---|
| 엣지 | `local.override.yml` + `Caddyfile.local` (`:80`) | `caddy.override.yml` + `Caddyfile` (`{$OORT_SITE_ADDRESS}`), `local.override.yml`(보관소 볼륨) 위에 |
| 주소 | `http://localhost:<port>` | 운영자가 선언한 `https://<host>` |
| CSP connect-src | 루프백 `ws://localhost:*` / `ws://127.0.0.1:*` | `--public-origin` 이 파생한 `OORT_CSP_CONNECT_SRC` |

## 초대 페이지 (`/join`)

초대 링크는 `https://<host>/join?code=<코드>` 다. 페이지를 켜면 이 주소가 어느
워크스페이스의 초대인지와 앱 · 웹으로 들어가는 길을 보여 주고, 메신저에 붙이면 초대
카드가 나온다([ADR-0243](adr/0243-invite-page-card-and-qr.md)). 누가 언제까지 부르는지는
초대를 만든 앱이 언어와 시간대를 함께 보냈을 때만 보인다. `scripts/oort member invite`로
만든 초대에는 워크스페이스 이름만 나온다. **기본은 꺼짐**이다. 꺼져 있으면 같은 링크가 웹 앱을 열고 앱이 같은 주소에서 코드를 읽는다.
그래서 이미 보낸 링크는 켜든 끄든 열린다.

켜는 차례:

1. `scripts/oort upgrade`. 새 길은 엣지의 Caddyfile 에 있어서, 옛 파일로 돌고 있는
   엣지는 계속 웹 앱을 보여 준다. `upgrade` 는 이 프로젝트의 루프백 엣지(`web`)와 공개
   엣지(`caddy`)를 파일이 바뀌었을 때 다시 띄운다. 이 명령이 다루지 않는 엣지는 직접
   다시 띄운다:

   | 엣지 | 명령 |
   |---|---|
   | 손으로 띄운 것(`docker compose … -f infra/rust/caddy.override.yml`, 호스트 네트워크) | 체크아웃을 새로 받은 뒤 `docker compose -p <프로젝트> restart caddy`(또는 `web`) |
   | Railway | **caddy** 서비스를 다시 배포한다. Caddyfile 이 그 이미지 안에 있다 |
   | 이 엣지들 대신 쓰는 프록시 | `/join` 과 `/join/*` 를 api 로 넘기고, `Host` 를 그대로 두고, `X-Forwarded-Proto: https` 를 붙이고, 저장하지 않는다. api 가 404 · 5xx 이거나 답이 없으면 웹 앱을 준다 |

2. `scripts/oort doctor`. `stack.join_page` 와 `public.join_page` 가 엣지가 `/join` 을
   api 로 넘기는지 말한다. 페이지가 아직 답하지 않으면 스위치가 켜져 있든 꺼져 있든
   실패가 아니라 `info` 줄이다.
3. env 파일에 `MOMO_JOIN_PAGE_ENABLED=true` 를 적고 **api** 를 다시 띄운다
   (`scripts/self_host_env.sh --compose up -d`). 정확히 소문자 `true` 만 켠다.
4. 다시 `scripts/oort doctor`: 「이 서버의 /join이 초대 페이지로 답해요」.

끄려면 그 줄을 지우고 **api** 를 다시 띄운다.

**코드가 남을 수 있는 곳.** 주소를 가진 사람은 만료되거나 자리가 다 찰 때까지 들어올
수 있다. api 와 이 저장소의 네 엣지는 `/join` 뒤를 기록에 적지 않는다. 그 둘레의 두
곳은 적을 수 있다:

- **엣지 앞에 선 것**(CDN, 로드밸런서, 다른 프록시)은 `?code=…` 까지 주소를 통째로
  기록할 수 있다. `/join` 의 `?` 뒤를 기록하지 않게 하거나 잘라 낸다.
- **PostgreSQL 의 문장 기록**(`log_statement`, `log_min_duration_statement`)은 질의의
  값을 적는다. 초대 코드도 함께 남는다. 둘 다 기본은 꺼짐이다. 켜면 그 기록을
  DB 처럼 지킨다.

## 설치 식별자 (`MOMO_INSTANCE_ID`)

`MOMO_INSTANCE_ID`는 이 설치의 이름이다. `api`와 `agent-worker`가 같은 값을
읽고, 모델 금고는 새 형식으로 봉인하는 키마다 이 값을 묶는다(ADR-0228 D4).
**한 번 정하면 바꾸지 않는다.** 값이 바뀌면 옛 값으로 봉인한 키가 더는 열리지
않는다. 워커는 그 호출을 서버 환경 키로 넘기지 않고 닫는다. 저장된 키는 고쳐 쓰이지 않으므로
옛 값을 `api`와 `agent-worker` 두 서비스에 되돌려 넣고 재시작하면 키가 다시 열린다.
키를 다시 넣기 **전에** 먼저 되돌린다: 바뀐 값이 살아 있는 동안 저장한 키는 그 값에
묶이므로 되돌린 뒤 한 번 더 넣어야 한다. 옛 값을 잃었을 때만 모델 키를 다시 넣어야 한다.

- **env 파일 설치.** `scripts/self_host_env.sh`가 처음 한 번 쓴다. 기존 env 파일
  (`scripts/oort upgrade`가 부르는 `--ensure-managed-keys` 포함)에서는 줄이 없을
  때만 더하고, 이미 있는 값은 고쳐 쓰지 않는다. 빠진 줄은 export된
  `MOMO_INSTANCE_ID`가 있으면 그 값으로, 없으면 새 난수로 채운다.
- **env 파일은 덤프와 따로 백업한다.** `scripts/oort backup`은 DB 덤프만 만든다.
  env 파일(`infra/rust/local.secrets.env`, 권한 0600) 사본은 덤프와 **별도 보관처**
  (비밀 관리자나 암호화된 다른 경로)에 둔다. 덤프와 같은 아카이브·폴더·버킷에 두지
  않는다: env 파일에 마스터 키가 있어 덤프가 한 번 새면 암호문과 키가 함께 새기
  때문이다(ADR-0228 D4). 복원한 모델 키가 열리려면 같은 `MOMO_INSTANCE_ID`(와 같은
  마스터 키)가 필요하다.
- **플랫폼(Railway 등 T2)에는 env 파일이 없다.** 플랫폼 출력(`--platform railway`)은
  export되지 않은 생성 비밀마다 새 난수를 낸다 — `MOMO_INSTANCE_ID`와 마스터 키도 마찬가지다.
  기존 프로젝트에 새 출력을 통째로 붙여 넣지 않고, 기존 로컬 비밀 사본 위에 출력을
  덮어쓰지도 않는다(셸은 `>` 대상 파일을 스크립트가 돌기 전에 먼저 비운다). 생성기를 다시 돌리기 전에 지금
  쓰는 값을 전부 플랫폼 변수 화면에서 복사해 export하고(출력하지 않는다) 출력에 그 값이
  그대로 있는지 확인하거나, 새로 더하는 줄만 옮긴다:

  ```bash
  export MOMO_INSTANCE_ID='<지금 쓰이는 값>'   # 지금 쓰는 다른 값들도 모두(RAILWAY_PUBLIC_DOMAIN · DATABASE_URL 포함)
  umask 077; scripts/self_host_env.sh --platform railway --claim > ~/.momo-secrets/railway-oort.new.env
  ```

  위처럼 **새** 파일 이름으로 쓰고, 옛 사본과 비교한 뒤에 바꾼다. 키가 셸 기록에
  남지 않게, 값은 직접 치지 말고 `0600` 파일에서 불러온다(예: `set -a; .
  ~/.momo-secrets/railway-oort.env; set +a`).

- **이 변수가 생기기 전의 기존 Railway 배포**는 공유 변수 `MOMO_INSTANCE_ID`를 먼저
  만든 뒤 `api`와 `agent-worker` 서비스를 갱신해 두 서비스 모두
  `${{shared.MOMO_INSTANCE_ID}}`를 가리키게 한다
  ([`infra/railway/README.md`](../infra/railway/README.md)).

### 새 봉투 쓰기 (`MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED`) 켜기와 되돌리기

`MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED`는 기본 꺼짐(`false`)이며 격리 검증 설치에서만 켠다(ADR-0228 D4 금1-3, #7759). **옛 실행 파일이나 DB 사본만으로 되감지 않는다**: 옛 실행 파일은 `bearer_ciphertext`가 비어 있는 형식 2 행을 읽지 못하고, 과거 DB 사본만 복원하면 그 뒤의 회수·중지가 되살아날 수 있다.

- **켜기 전 확인.** `api`와 `agent-worker`의 `MOMO_INSTANCE_ID` 일치, `PROVIDER_LINK_MASTER_KEY`의 워커 전용 격리, `MODEL_VAULT_INTERNAL_AUTH_KEY`의 분리, 그리고 `momo_worker` 기준 미이전 원장·회수 상태(격리 행 0건)를 먼저 확인한다.
- **끄는 순서와 두 되돌리기 절차(자동 확인 범위: 격리 PG 안 동일 프로세스 호환성 시험 · 합성 키 · 모의 제공자 기준).**
  1. **첫 새 쓰기 전:** 미이전 원장(기본·예비·개인)과 회수 상태를 대조해 형식 2 행이 0건임을 확인한 뒤에만 이전 읽기판으로 돌아갈 수 있다. 자동 시험(`model_vault_seal_pg::envelope_write_enable_lock_revocation_and_two_rollbacks_7759`, `model_vault_envelope_pg::switch_off_two_restarts_preserve_legacy_three_kinds_and_rollback_reads_all_three`)에서는 격리 PG에서 원장·회수 0건을 대조하고, 같은 시험 프로세스 안에서 현행 `open_bearer`와 `AgentWorker`·`ModelVaultConfig` 재구성으로 옛 키 세 종류가 같은 마스터로 열리는 호환성까지 확인했다.
  2. **새 등록·교체·회수 뒤:** `agent-worker`에서 `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED`를 `false`로 바꾸거나 지운 뒤 재시작하되, 두 형식과 최신 회수·중지를 아는 호환판까지만 돌아간다. 자동 시험에서는 같은 프로세스 안에서 스위치를 끈 `AgentWorker`·봉인 문을 다시 구성해 전환 이력(`model_vault_cutover_state`) 기반 새 등록·갱신 보류(`503 model_vault_write_held`, 팀 키 전체 삭제 뒤 포함 봉인 0회·동시 강등 0건), 활성 옛·새 키 읽기, 회수한 키 전송 0건의 호환성을 확인했다. **실제 이전·호환 바이너리 판 전환, OS 프로세스 2회 재시작, Docker/운영 호스트 전환 실측은 이 자동 시험에 포함되지 않으며(`runtime-unverified`) 별도 운영 점검 대상이다.**

## Platforms

같은 스택을 호스팅 플랫폼에 올린다. tier는 ADR-0184 D1이다. **T1**은 소유한
VM에서 compose 정본을 돌린다(위 절차 전부 + [공개 오리진으로
열기](#공개-오리진으로-열기)); **T2**는 관리형 컨테이너 + PG 플러그인(이미지·
엣지·env는 정본에서 파생, `oort backup/restore/upgrade`와 doctor `stack.*`는
day-2 v2를 기다린다); **T3**은 엣지 전용, 컴퓨트가 아니다. 행별 에이전트
주도 레시피는 [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §1 — 어느 단계가
사람 승인 지점(가입·결제·DNS 위임·OAuth 동의)인지 포함.

모든 플랫폼의 env 파생은 **생성기 플래그 하나가 표 하나를 읽는다** —
`scripts/self_host_env.sh`의 `platform_profiles`. 정본 키 집합(생성기
heredoc + `oort_public_edge_env_keys`, 43키)은 늘지 않는다: T1 행은 heredoc
밖에 `MOMO_SELF_HOST_PLATFORM=<name>`을 더하고, T2 행은 정본 집합에 같은
스탬프를 heredoc 밖에 더한다(stdout 44; doctor `env.required_keys`는 43).

| `--platform` | Tier | 공개 오리진 소스 | Postgres | 손으로 넣는 키 | 출력 |
|---|---|---|---|---|---|
| `railway` (별칭 `--railway`) | T2 | `RAILWAY_PUBLIC_DOMAIN` | PG18 + pgvector 이미지 서비스의 `DATABASE_URL`, 손으로 조립(`infra/railway/README.md`) | README의 수기 매핑 표(9개 이상. 생성기 stderr는 `CENT_API_URL` · `WORKER_DATABASE_URL` · `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS`만 댄다) | stdout KEY=value, 파일 없음, `MOMO_HOSTED_DELIVERY_ENABLED` 없음, 스탬프 `MOMO_SELF_HOST_PLATFORM=railway`는 heredoc 밖 |
| `fly` | T1 | `--public-origin https://<host>` (필수) | compose `postgres` | 없음 | 로컬 경로와 같은 `infra/rust/local.secrets.env` + `MOMO_SELF_HOST_PLATFORM=fly` |
| `aws-lightsail` | T1 | 같음 | compose `postgres` | 없음 | 같음, `MOMO_SELF_HOST_PLATFORM=aws-lightsail` |
| `gcp-vm` | T1 | 같음 | compose `postgres` | 없음 | 같음, `MOMO_SELF_HOST_PLATFORM=gcp-vm` |

모르는 이름은 거절한다. T2 행은 이미지 모드·`--compose`·`--public-origin`·
`--allow-local-provider`를 거절한다. T1 행은 이미지 모드와 함께 생성하거나
`--public-origin`만으로 기존 env를 유지보수한다; 파일에 이미 다른 스탬프가
있으면 거절한다(바꾸려면 볼륨과 env를 지운다). 로컬·VPS·Grok Bot VM은 행이
없다 — compose 정본 그 자체다. Cloudflare도 `--platform` 행이 없다: T3
엣지이며 컴퓨트가 아니다(ADR-0184 D1). api·Postgres·Centrifugo를
Workers/Pages/Containers에 올리지 않는다. doctor PASS인 T1/T2 설치 앞에
DNS 또는 named tunnel을 붙인다 — 레시피
[`infra/cloudflare/README.md`](../infra/cloudflare/README.md) (SH-11d,
에이전트 경로 [`SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) §3.8). 사용자가
「Cloudflare로」라고 하면 먼저 컴퓨트 tier를 고른다.

### AWS Lightsail / EC2

T1 VM 레시피: [`infra/aws/README.md`](../infra/aws/README.md). Lightsail
인스턴스 1대에서 compose 정본(EC2는 같은 모듈의 `compute = "ec2"`). 추가
디스크는 `/data`, Docker `data-root=/data/docker`, 방화벽은 22/80/443만
(Postgres 5432는 비공개). env:

```sh
scripts/self_host_env.sh --platform aws-lightsail --public-origin https://<host>
```

사람 승인 지점(본인 계정·본인 비용): AWS 로그인/SSO, `terraform apply`,
Budgets 이메일, DNS A, `terraform destroy`. 게이트:
`scripts/oort doctor --json`.

### Railway

같은 스택의 클라우드 설치: [`infra/railway/README.md`](../infra/railway/README.md).
공개 서비스는 Caddy(Railway TLS), api는 내부 — `/v1/centrifugo/*` 전용 403
(`infra/railway/Caddyfile.railway`). Postgres는 compose와 같은 PG18 + pgvector
이미지를 볼륨 달린 서비스로 둔다 — Railway Postgres 템플릿에는 pgvector가 없다.
Railway 스택에는 LiveKit이 포함되지 않는다. Railway에서 음성 허들을 켜려면
[Railway에서 허들 켜기](#railway에서-허들-켜기-외부-udp-통화-서버) 절차대로
`api`와 `notifier`가 외부 UDP 통화 서버를 가리키게 설정한다.

그 서비스의 `DATABASE_URL`을 조립하고(README) caddy 공개 호스트명이 생긴 뒤,
같은 생성기가 Railway 변수를 출력한다(파일 없음, compose 스택 발명 없음):

```sh
scripts/self_host_env.sh --platform railway --claim
```

`RAILWAY_PUBLIC_DOMAIN`과 `DATABASE_URL`은 필수다. `--claim`은
`railway.json`과 짝이다. 그 api 변수에는 owner 비밀번호가 아니라
`MOMO_BOOTSTRAP_CLAIM`이 있고, `--claim` 없이 만들면 pre-deploy에 owner
이메일만 있어 기동을 거부한다(exit 2). 비밀번호 방식을 쓰려면 `--claim`
없이 만들고 api에서 `MOMO_BOOTSTRAP_CLAIM`을 `MOMO_INITIAL_OWNER_PASSWORD` =
`${{shared.MOMO_INITIAL_OWNER_PASSWORD}}`로 바꾼다. 출력 키 집합은 생성기
heredoc + `oort_public_edge_env_keys` — `OORT_SITE_ADDRESS` /
`OORT_CSP_CONNECT_SRC`를 손으로 적지 마라. 로컬 provider opt-in
(`--allow-local-provider`)은 로컬 설치 전용이며 이 템플릿은 그 키를 싣지
않는다. 게이트:
`scripts/oort doctor --json` (`public.healthz` · `public.websocket`)과 README의
손 점검 — 로그인 응답 `realtimeWebSocketUrl`이 `wss://`, QR 기기 연결이
`https://`. README의 클라이언트 IP 관문이 PASS하기 전에는 claim 링크를
공유하거나 누구도 초대하지 않는다.

### Fly.io

T1. Machine 1대 + 볼륨 1개에서 compose 정본을 돌린다:
[`infra/fly/README.md`](../infra/fly/README.md). 443 TLS 패스스루로 VM 안
Caddy가 `caddy.override.yml` + `Caddyfile`을 쓴다(새 Caddyfile 없음).
env는 `scripts/self_host_env.sh --platform fly --public-origin https://<host>`
를 볼륨에만 기록. 실제 `flyctl` 배포는 소유자 로그인(사람 승인:
`fly auth login`, 결제, 선택 DNS, `fly apps destroy`).

| 레포 경로 | 서버 위 이름 | 역할 |
|---|---|---|
| `scripts/verify_public_edge_centrifugo_boundary.sh` | `/opt/momo/scripts/` | 공개 403 · private API 인증 단계 · `CENT_PROXY_SECRET` SHA-256 동일성의 **읽기 전용** 배포 증거 |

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

보안 강화·백업·업그레이드·다중 워크스페이스 운영은
[`docs/runbooks/pgbackrest-pitr.md`](runbooks/pgbackrest-pitr.md)와
[`docs/runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md).
