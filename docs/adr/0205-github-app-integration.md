# ADR-0205: GitHub App 연동 — 인스턴스가 가진 통합 자격증명과 서명 수신으로 저장소 → 채널 알림

- Status: **Accepted** (2026-10-16. 결재 원문은 「owner 결정」에 인용. D6 권한 묶음은 같은 날 저녁 결재로 고정됐다)
- Date: 2026-10-16
- Deciders: 성재
- 기안: Opus 5.5 planner (플러그인 v2 조사 묶음)
- 반영: D-0 (#3935) — 초안 번호 0204를 0205로 올리고, D6 권한 묶음 결재(2026-10-16 저녁)를 반영했다. 코드·인프라 변경 없음.
- 번호 확인 [V, 2026-10-16]: 초안은 0204로 썼으나 0204는 폰 알림 v2([ADR-0204](0204-phone-notifications-v2.md), #3922·PR #3934, `origin/track/engine` `987630c6f`)가 먼저 가져갔다. 그래서 **0205로 올렸다**. `origin/main`·`origin/track/engine`·`origin/track/uxui`의 `docs/adr/`에 0205는 없고, 열린 PR 중 `docs/adr/0205`를 만드는 것도 없다(D-0 #3935 착수 때와 PR 올리기 직전에 확인). 같은 묶음의 다른 문서는 기존 ADR 증보(0113 증보 2·0188 §8.9·0203 증보)라 번호를 쓰지 않는다.
- 관계: ADR-0113(D1-B 기각 **불변**, 증보 2), ADR-0115(signed ingress — 수신 모드 이탈 기록), ADR-0004 증보 1·4(운영자 자격증명 암호화 보관·마스터키 규율), ADR-0147(api 봉인·worker 복호화 나눔), ADR-0171(봉인·write-only 모양), ADR-0192 D7 Q9(A5 — 역방향 줄), ADR-0203 D6-2(Hermes에 oort 비밀값 금지), ADR-0201(도우미 경계), ADR-0100, [ADR-0235](0235-signals-inbound-triage-auto-pr.md)(신호 자동 PR — 토큰이 서버에 남는 길), ADR-0212(`#4239`, 번호 예약 — 요청자 승인으로 토큰을 빌려주는 길 B2와 이 증보의 권한을 함께 씀)
- 증보 2026-12-10 (`#6709`, **Accepted** 2026-12-11, `#6833` — owner 2026-12-10 결정 반영 · 독립 설계(보안) 검수 Blocker 0 · High 0(같은 기안의 검수, [ADR-0235](0235-signals-inbound-triage-auto-pr.md) Status), 채택됨 — 구현 칸의 머지 조건이 충족됨): 신호 흐름의 자동 PR을 위해 매니페스트에 `contents: write` · `pull_requests: write`를 더하고 `momo-agent-worker`의 단일 GitHub 게이트 모듈(닫힌 4종 작업)에서만 개인 키를 연다. 본문 D1 · D6 · D8 · D9 · 기각한 대안 · 귀결 · 수용 기준 7·12의 변경 표는 파일 끝 「증보 2026-12-10 (#6709)」 절. 본문은 고치지 않았다.
- 역방향: 2026-10-24 — 앱 카탈로그에서 GitHub는 타일 하나로 보이고, 상세의 「채널 알림 · 팀 전체 · oort 서버가 받아요」 구획이 이 ADR의 표면이에요([ADR-0113](0113-connector-credential-plugin-boundary.md) 증보 3 F4). 표시만 합쳐요. 인스턴스 App 자격증명·권한 다섯 줄·수신 경로는 바뀌지 않아요.
- 역방향: 2026-11-09 [ADR-0222](0222-work-ledger-and-orchestrator-view.md) D11(#5592)은 「배포됨」을 v1에서 에이전트 보고로만 보인다. 이 ADR D6의 권한 다섯 줄이 배포 사건을 받지 않기 때문이고, D6은 바꾸지 않는다. GitHub에서 배포를 확인하는 길은 v1 뒤에 따로 정한다. 본문 결정은 바꾸지 않았다.
- 표기: [V] 직접 확인(저장소 코드·문서, 또는 2026-10-16 받은 docs.github.com 원문) · [추정] · [확인 필요](닫는 슬라이스를 함께 적는다) · `runtime-unverified`. 이 문서는 설계이고 코드·인프라를 바꾸지 않았다.

## 맥락

### 풀려는 문제
팀이 GitHub 저장소의 PR·이슈·체크 소식을 채널에서 받고 싶다. Slack의 「GitHub 앱」처럼 설치 한 번, 채널마다 구독 한 줄로. 지금 oort에는 이 길이 없다.

- ADR-0115 수신(`POST /v1/webhooks/{ws}/{installation}` native HMAC, `POST /hooks/{token}` Slack 호환)은 있지만, `X-Hub-Signature-256`을 처리하는 코드는 0이다 [V, `webhook_ingress.rs:1-24`]. GitHub 저장소 웹훅은 Slack 형식을 보내지 않으므로 #2783의 「URL 교체」 레시피로는 받을 수 없다 [추정 — 형식 차이는 GitHub 문서로 확인, 실제 시도는 안 함].
- ADR-0192 D7 Q9는 「oort 서버가 토큰을 쥐는 MCP 카탈로그는 A5(커넥터 커스터디 재정합) 뒤, A5는 목표 A 뒤」라고 적었고, #2869는 수용기준에 「서버가 GitHub 토큰을 쥐지 않음」을 적었다. 이번 결재는 그 순서를 **알림에 한해** 앞당긴다.

### GitHub 쪽 사실 [V, docs.github.com 2026-10-16]
- **매니페스트 흐름**(`/apps/sharing-github-apps/registering-a-github-app-from-a-manifest`): 매니페스트를 `https://github.com/settings/apps/new`(개인) 또는 `…/organizations/ORG/settings/apps/new`로 POST → `redirect_url`로 `code` → `POST /app-manifests/{code}/conversions`. 원문 「You must complete all three steps … within one hour」. 응답에 `id`·`slug`·`client_id`·`client_secret`·`webhook_secret`·`pem`.
- **개인키**(`/…/managing-private-keys-for-github-apps`): 원문 「GitHub only stores the public portion of the key」 — 변환 때 봉인하지 않으면 잃는다(새 키는 다시 만들 수 있다). 앱당 최대 25개, 「use multiple keys in order to rotate keys without downtime」. 환경 변수 보관을 권하지 않는다: 「If an attacker gains access to the environment, they can read the private key and gain persistent authentication」.
- **JWT**: RS256, `exp` 10분 이내, `iat` 60초 전, `iss`에 client ID 권장. **설치 토큰**: 1시간 만료, 저장소(최대 500)·권한을 좁혀 받을 수 있다.
- **웹훅 검증**: `X-Hub-Signature-256: sha256=<HMAC-SHA256 hex(secret, body)>`, 상수 시간 비교. 서명에 시각이 없다. 재전송은 같은 `X-GitHub-Delivery`(「If you request a redelivery, the X-GitHub-Delivery header will be the same」). 10초 안에 2xx. 원문 「GitHub does not automatically redeliver failed deliveries」. 페이로드 상한 25MB.
- **이벤트 권한**: issues·issue_comment → Issues read, pull_request·pull_request_review → Pull requests read, check_run·check_suite → Checks read, push·release → **Contents read**, workflow_run → Actions read. `installation`·`installation_repositories`는 모든 앱이 받는다(`created`·`deleted`·`suspend`·`unsuspend`·`new_permissions_accepted`).
- **권한 확대**: 원문 「the owner of each account where the app was installed will be prompted to approve the new permissions」.
- **setup URL 위조**(`/…/about-the-setup-url`): 원문 「Bad actors can hit this URL with a spoofed installation_id. Therefore, you should not rely on the validity of the installation_id parameter」. GitHub 권장 해법은 사용자 토큰으로 확인 — 이 ADR은 채택하지 않는다(D3).
- setup URL에 `state`가 되돌아오는지는 GitHub 원문에서 찾지 못했다(제3자 문서에만 있음) [확인 필요: E-GH2에서 실측. 안 오면 D3 대체 경로만 쓴다].
- 벤치마크 [V, github.com/integrations/slack]: 워크스페이스에 설치, 채널별 `/github subscribe owner/repo [feature]`. 기본 issues·pulls·commits·releases·deployments, 선택 workflows·reviews·comments·branches, 라벨·브랜치 필터.

### 레포에 이미 있는 것 [V, track/engine `cfe8ec888`]
- 봉인: `momo-settings/src/crypto.rs:1-80` — `version(0x01) || nonce(12) || ct || tag(16)`, 키 `SHA256("momo.provider_link.key.v1\n" || PROVIDER_LINK_MASTER_KEY)`. doorbell은 같은 틀에 도메인만 바꿔 `OUTBOUND_WEBHOOK_MASTER_KEY` 아래 봉인(`momo-webhook/src/crypto.rs:236-300`).
- 운영자 전용 전역 테이블: `039_provider_link.sql` — RLS FORCE, `provider_link_operator` 정책 `current_setting('app.provider_link_admin', true) = 'on'`(:63-67).
- 마스터키 재사용 거부: `config.rs:1751-1762` — `PROVIDER_LINK_MASTER_KEY`가 JWT·OUTBOUND·INGRESS 키와 같으면 기동 거부.
- 수신 순서: 「signature/token → body-size → rate limit → replay → parse」, 메시지는 `send_message_in_tx`로만, 본문 상한 262144바이트(`webhook_ingress.rs:56`), 설치 단위 rate 예산과 `webhook.rate_limited` 감사.
- egress 가드 `momo-egress`(사설 주소 거부·redirect 없음·프록시 무시).

## 결정

### D1. 자격증명의 급과 보관 — 인스턴스가 가진 통합 자격증명, DB에 봉인
- GitHub App 자격증명(개인키·webhook secret)은 **인스턴스 자신의 통합 자격증명**이다. 사람의 OAuth 토큰이 아니다. 그래서 ADR-0113 D1-B(사람 토큰 서버 보관)는 **다시 열리지 않는다**. 이것은 ADR-0004 증보 1(운영자 provider bearer를 암호화해 DB에 보관)과 같은 급의 확장이다.
- 보관: 싱글턴 테이블 `github_app`(신규 migration) — `app_id`, `slug`, `client_id`, 소유 계정(login·type), **봉인한 `pem`**, **봉인한 `webhook_secret`(현재 값 + 이전 값 + `previous_valid_until`)**, 만든 사람·시각. RLS ENABLE + FORCE, 정책은 `039` 모양으로 운영자 GUC `app.github_app_admin`과 수신 GUC(D5) 두 갈래.
- **`client_secret`은 저장하지 않는다.** 사람 토큰 흐름을 쓰지 않으니 필요가 없다(변환 응답에서 받는 즉시 버린다).
- 마스터키: **독립 키 `GITHUB_APP_MASTER_KEY`**, 봉인 도메인 `momo.github_app.key.v1\n`.
  - 없으면 GitHub 표면만 503이다(provider link와 같은 규칙). 나머지 서버는 뜬다.
  - `config.rs` 재사용 거부를 넓힌다: JWT·OUTBOUND·INGRESS·PROVIDER_LINK 키와 같으면 기동 거부.
  - `scripts/self_host_env.sh` 키 수 계약 +1, 같은 커밋에서 `test_self_host_env_modes.sh`·`test_railway_template.sh`·`test_self_host_build_sha.sh`를 갱신한다(ADR-0004 증보 4 D1 규율).
  - 독립 키를 고른 이유: INGRESS 키를 회전하면 이미 모든 native secret을 다시 발급해야 한다. 거기에 GitHub 재봉인까지 묶지 않는다. 2단계 worker는 이 키만 받으면 된다.
- **1단계는 PEM을 한 번도 열지 않는다.** api는 봉인만 하고, 복호화 함수의 호출 지점이 바이너리에 0이다(grep 가드, 수용 기준 7). 알림에 필요한 것은 webhook secret 검증뿐이다. D6이 코드 읽기(`contents: read`)까지 받기로 했으므로 이 키가 새면 피해 반경이 커진다 — 이 가드가 그 위험을 묶는다(귀결).
- Hermes 서비스 env에 `GITHUB_APP_MASTER_KEY`를 걸지 않는다(ADR-0203 D6-2). 도우미는 이 자격증명을 읽지도 쓰지도 않는다(ADR-0201 H9-I5).

### D2. 인스턴스마다 앱 하나, 매니페스트 흐름으로 등록
- 누가: 인스턴스 운영자(`PLATFORM_ADMIN_EMAILS`). 설정 › 연결에서 「GitHub 앱 만들기」(개인 계정 또는 조직 이름 입력)를 누르면 서버가 매니페스트를 만들어 GitHub로 보낸다.
  - `hook_attributes.url` = `https://<공개 주소>/v1/integrations/github/webhook`
  - `redirect_url` = `https://<공개 주소>/v1/integrations/github/app/callback`, `setup_url` = `…/github/setup`
  - `public: false`(그 계정에만 설치) [추정: 조직 안 여러 저장소 설치에는 충분 — E-GH1에서 확인], `request_oauth_on_install: false`
  - `default_permissions`·`default_events` = D6 묶음
- 콜백은 1시간 안에 code를 변환하고, 응답을 받은 그 함수 안에서 봉인해 저장한다. 평문 PEM은 그 함수 밖으로 나가지 않는다(로그·감사·응답 0). 운영자 콜백은 매니페스트 POST 때 만든 일회용 state를 확인한다(CSRF).
- 손으로 만든 앱을 위한 「앱 id + PEM + webhook secret 붙여 넣기」 운영자 폼(write-only, ADR-0171 모양)을 같은 봉인으로 둔다(선택).
- **셀프호스트는 인스턴스마다 자기 앱을 등록한다.** GitHub App은 웹훅 URL이 앱당 하나라 「oort 공식 앱 하나로 모든 인스턴스」는 중계가 필요하다 — oort Cloud 단계 범위 밖이다.
- **공개 HTTPS가 필요하다.** 로컬·NAT 셀프호스트는 알림을 받을 수 없다. `oort doctor`가 공개 주소와 `GITHUB_APP_MASTER_KEY` 유무를 알려 준다.
- 팀 Railway 인스턴스는 성재가 조직 `yeomyeonggeori` 아래에 한 번 등록한다(owner 손 작업 — 등록 화면 링크로 전달).

### D3. 설치를 워크스페이스에 연결 — 사용자 토큰 없이, 두 신호가 만나야 확정
1. 워크스페이스 owner/admin이 「GitHub 연결」을 누른다. 서버가 일회용 `state`를 만든다(`(workspace, member)`에 묶임, 10분 만료, 해시만 저장).
2. `https://github.com/apps/<slug>/installations/new?state=…`로 보낸다.
3. setup URL로 돌아오면 `installation_id`와 state를 **대기 claim으로만** 기록한다(이 시점의 `installation_id`는 위조될 수 있다).
4. **서명된 `installation.created`**(D4 검증 통과)가 같은 `installation_id`로 오면 그때 처음 연결을 확정한다. 순서는 어느 쪽이 먼저 와도 된다 — 서명 이벤트는 「연결 안 된 설치」로, setup 콜백은 「대기 claim」으로 남고, 둘이 만나는 순간 확정한다.
- state가 돌아오지 않거나(맥락 「GitHub 쪽 사실」의 [확인 필요]), 조직 소유자가 아닌 사람이 설치를 **요청**만 한 경우(`setup_action=request`): 「연결 안 된 설치」 목록(서명 이벤트로만 알게 된 계정 login·저장소 수)을 **인스턴스 운영자**가 보고 워크스페이스에 붙인다. 워크스페이스 관리자에게는 남의 설치 목록을 보이지 않는다(인스턴스 안 다른 워크스페이스의 GitHub 계정 이름이 새지 않게).
- 한 GitHub 계정에는 한 앱이 한 번만 설치된다. 그래서 **한 인스턴스에서 한 GitHub 계정은 한 워크스페이스에만** 연결된다(`installation_id` UNIQUE). 이미 다른 워크스페이스에 연결된 설치를 claim하면 409.
- 위조 방어: state 없음·남의 state → 연결 0. 서명 이벤트 없음 → claim 만료. 사용자 토큰은 받지도 쥐지도 않는다(`request_oauth_on_install: false`).

### D4. 수신 — 인스턴스 전역 경로 하나, ADR-0115와 다른 모드
- `POST /v1/integrations/github/webhook`. 순서는 ADR-0115와 같은 뼈대다:
  1. `X-Hub-Signature-256`을 현재 secret으로, 회전 겹침 창이면 이전 secret으로도 상수 시간 비교. 실패 → 401, 아무것도 쓰지 않는다. SHA1 `X-Hub-Signature`는 보지 않는다. 헤더가 없거나 `sha256=`+64자리 hex 모양이 아니면 비밀이 필요 없으므로 `GITHUB_APP_MASTER_KEY` 확인보다 먼저 401(#4160). 모양이 맞는 서명을 키 없이 검증할 수 없을 때만 503이다.
  2. 본문 크기: GitHub 모드 상한은 별도 값(초안 5 MiB) [추정 — 실제 이벤트 크기 분포는 E-GH2에서 기록]. 넘으면 413.
  3. 설치 단위 rate 예산(기존 리미터, `webhook.rate_limited` 감사 재사용).
  4. replay: `X-GitHub-Delivery` 멱등. 같은 GUID는 `duplicate: true`, 메시지 0.
  5. 파싱.
- **ADR-0115 D1과의 이탈**: 서명에 시각이 없어서 replay **시간 창**이 없고 delivery id 멱등만 있다. 재전송 요청도 같은 GUID라 중복으로 처리된다. ADR-0115에 관계 줄을 단다.
- 10초 안에 응답한다. 무거운 일이 없도록 수신 tx는 receipt·메시지 쓰기만 한다.
- `ping` → 200. 모르는 이벤트 → 200, 아무것도 하지 않음.
- `installation.deleted`·`suspend`, `installation_repositories.removed` → 구독 비활성. `unsuspend`·`added` → 다시 활성(구독 자체는 사람이 만든 것만).
- 쓰기: 설치 → 워크스페이스 조회(D5) 뒤 **한 tenant tx**에서 receipt + 그 이벤트를 받는 구독 채널마다 `send_message_in_tx`(결정적 `client_msg_id` = delivery + channel). REST send 단일 쓰기 경로·outbox 불변식은 그대로다.
- 작성자: 워크스페이스의 「GitHub」 전용 비로그인 author 멤버. 본문은 「@login이 PR을 열었어요」처럼 쓰되 사람인 척하지 않는다(ADR-0115 D3).

### D5. 테넌트 모델 — BYPASSRLS 없이 설치 → 워크스페이스
- `github_app`(D1, 인스턴스 싱글턴).
- `github_app_installation`(전역): `installation_id` PK, 계정 login·type, `repository_selection`, `workspace_id`(연결 전 NULL, UNIQUE 대상은 `installation_id`), `linked_at`·`suspended_at`·`removed_at`. 비밀 없음. RLS ENABLE + FORCE, 정책 세 갈래 — (a) 수신 GUC `app.github_ingress = 'on'`: SELECT·INSERT·UPDATE(서명 검증을 통과한 수신 함수 안에서만 켠다), (b) 운영자 GUC `app.github_app_admin = 'on'`: 연결 안 된 설치 목록·연결, (c) tenant: `workspace_id = current_setting('app.workspace_id')`인 행 SELECT. 정확한 정책 모양은 E-GH1에서 정하고 **독립 보안 검수**를 받는다 [확인 필요]. `039` provider_link GUC가 선례다.
- `github_link_claim`(tenant, `ws_isolation`): state 해시, member, `installation_id`(setup 콜백 값), 만료.
- `github_channel_subscription`(tenant, FORCE): channel, `installation_id`, `repo_id`·`full_name`, 기능 목록, 필터(라벨·브랜치는 v1 밖), 만든 사람, 감사 FK.
- `github_receipt`(tenant): `(workspace_id, delivery_id)` UNIQUE. 기존 `webhook_receipt` 재사용 여부는 E-GH2에서 정한다. `webhook_installation`의 mode CHECK는 넓히지 않는다(비밀 모델이 다르다: 설치마다 vs 앱마다).
- 저장소 목록: 설치 이벤트 페이로드의 `repositories`와 `installation_repositories` 이벤트로 유지한다(1단계는 API 호출 없음). 「모든 저장소」 설치에서 페이로드가 전체 목록을 주는지 [확인 필요: E-GH2]. 없으면 구독 화면은 `owner/repo` 입력을 받고 첫 이벤트에서 `repo_id`를 채운다.
- 구독 권한: v1은 owner/admin(ADR-0115 D4와 같다). **비공개 저장소를 공개 채널에 연결**하면 경고 문장을 보이고 한 번 더 확인받는다.

### D6. v1 권한·이벤트 묶음 — 결재로 고정
- **권한(읽기 다섯 줄, 성재 결재 2026-10-16 저녁)**: `metadata: read`(필수), `issues: read`, `pull_requests: read`, `checks: read`, `contents: read`. **쓰기 권한은 하나도 없다.** 매니페스트의 `default_permissions`는 이 다섯 줄이 전부다(수용 기준 12).
- 이벤트: `pull_request`, `pull_request_review`, `issues`, `issue_comment`, `check_suite`(completed), `push`, `release`. `installation`·`installation_repositories`는 모든 앱이 받는다. `push`·`release`는 Contents read가 있어야 받는 이벤트다(맥락).
- 기본으로 켜지는 알림(Slack 앱을 본뜬다): PR 열림·닫힘·병합·Ready for review, 이슈 열림·닫힘. 선택(기본 꺼짐): 리뷰, 댓글, 체크 실패, 커밋(기본 브랜치 push), 릴리스. 메시지는 채널 구독이 켜 둔 기능에만 간다(수용 기준 13). 결재 대상은 **권한 묶음**이고, 이벤트 목록과 「선택·기본 꺼짐」은 그 귀결로 정한 기본값이라 구독 화면(U-GH1)에서 바꾼다.
- 코드 읽기까지 받는 근거(결재 선택지의 사실): 나중에 권한을 넓히면 앱이 설치된 모든 계정의 소유자가 다시 승인해야 하고(맥락), 커밋·릴리스 알림도 `contents: read`가 있어야 받는다. 그래서 처음에 읽기 다섯 줄을 받아 둔다.
- **코드 읽기 권한이 따라온다는 점을 숨기지 않는다.** 설치 화면에서 계정 소유자에게 그대로 보인다. 1단계(알림)는 코드를 읽지 않는다 — PEM을 열지 않으니 설치 토큰을 만들 수 없고, 운영자가 시작하는 매니페스트 code 변환 한 번 외에 GitHub API 호출이 없다(D1·D8). 설치는 「선택한 저장소만」으로 하도록 권한다(운영 권고. doctor와 U-GH1 안내문에 쓴다). 코드를 읽는 기능(설치 토큰으로 파일·diff 읽기)은 이 결정에 들어 있지 않고, D8·D9의 별도 증보로 연다.
- **v1에서 못 하는 것**: 워크플로(Actions)·배포·status 알림 — 각각 다른 권한이 필요하고, 넓히면 설치한 모든 계정이 다시 승인해야 한다. 쓰기(이슈·PR·댓글 만들기)도 같다(D9).
- #2869의 PR 체크 카드는 이 `check_suite` 이벤트를 쓴다.

### D7. 회전
- **webhook secret**: oort가 새 secret을 만들어 운영자에게 한 번만 보여 준다(write-only 화면). 겹침 창(초안 24시간) 동안 이전·현재 둘 다 받는다. 운영자가 GitHub 앱 설정에 붙여 넣는다. 창이 끝나면 이전 값은 401. 2단계에서는 JWT로 `PATCH /app/hook/config`를 불러 자동화할 수 있다.
- **개인키**: GitHub에서 새 키를 만들어 붙여 넣고(봉인), 옛 키를 GitHub에서 지운다. 25개 한도라 중단이 없다. 1단계는 PEM을 쓰지 않으니 실제 의미는 2단계부터다.
- **마스터키 회전**: 일회성 재봉인 명령(옛 키로 열고 새 키로 봉인, 한 tx)과 `oort doctor` 확인을 둔다. provider_link 쪽에 같은 절차가 있는지 [확인 필요] — 없으면 이 ADR의 절차를 공용으로 쓰고 SELF_HOST 회전 절에 함께 적는다.
- 유출 대응: DB 덤프와 마스터키가 함께 새면 설치된 모든 저장소의 PR·이슈·체크와 **코드(contents)** 를 읽을 수 있다(D6의 결재 범위). 대응 순서(SELF_HOST에 적는다): GitHub에서 키 삭제·webhook secret 교체 → oort에서 재봉인 → 필요하면 앱 삭제·재등록. 설치를 「선택한 저장소만」으로 두면 피해 반경이 그 저장소들로 줄어든다.

### D8. 바깥 연결(egress)
- 1단계: 매니페스트 code 변환 한 번(`api.github.com`, 운영자가 시작) 외에 0이다. ADR-0113 D5 「oort 서버 자신의 egress는 현행 유지」를 사실상 그대로 지킨다.
- 2단계(증보로 연다): `api.github.com` 고정 호스트만, `momo-egress` 경유, worker에서만. 용도는 놓친 전달 재조회(`GET /app/hook/deliveries`, GitHub가 자동 재전송하지 않는다)와 webhook secret 자동 회전.
- GHES base URL은 범위 밖이다.

### D9. 범위 밖과 예약
- 사람 토큰: `request_oauth_on_install`, `GET /user/installations`, 앱을 GitHub MCP의 사용자 OAuth client로 쓰기 — 모두 D1-B 방향이라 계속 기각이다. 채팅에서 GitHub 도구를 쓰는 것은 ADR-0113 증보 2의 「각자 에이전트」 경로다.
- 설치 토큰으로 하는 「행동」(봇 명의 이슈·댓글): `oort[bot]` 명의라 누가 시켰는지가 흐려지고 「각자 에이전트」 결정과 겹친다. 예약만 하고, 명의 문제는 증보에서 정한다.
- oort Cloud 공용 앱, GHES, 라벨·브랜치 필터, 저장소 단위 웹훅(앱 없는 인스턴스용 — 후속 선택지).

### D10. 기존 조각과 맞추기 (같은 문서 PR)
- ADR-0192 D7 Q9에 역방향 줄(D-0 #3935에서 달았다): 「GitHub App 알림 자격증명은 ADR-0205가 A5 중 좁은 선행 예외로 정한다. 사람 토큰을 서버가 쥐는 MCP 카탈로그(A5 본체)는 그대로 목표 A 뒤다.」
- ADR-0115에 관계 줄(D-0 #3935에서 달았다): 「GitHub App 수신은 ADR-0205 D4의 별도 경로다. 시각 창 없는 delivery 멱등은 D1의 이탈로 거기 적었다.」
- #2869 수용기준 개정(D-0 #3935에서 고쳤다): 「서버가 **사람** GitHub 토큰을 쥐지 않음. App 자격증명은 ADR-0205 봉인 규율」, 의존을 E-GH2(#3954)로.
- 설계 계획의 E-6(저장소 웹훅 + Secret, ADR-0115 증보)은 이 경로로 흡수한다. U-5는 「채널 ⋮ › GitHub 알림」 구독 화면으로 다시 정의한다.
- 「앱」 화면의 GitHub 카드에 얼굴 둘: 「알림 · 팀 전체 · oort 서버가 받아요」와 「도구 · 각자 에이전트」(Drive 두 칩과 같은 문법). 레지스트리 매니페스트는 바꾸지 않는다.

## 기각한 대안
- **Railway env에 PEM 보관**: 원클릭 등록과 맞지 않고(변환 응답을 env로 옮길 길이 없다) GitHub가 권하지 않는다.
- **PEM을 받는 즉시 버림(1단계 키 0)**: 보관 위험은 가장 작지만, 2단계(놓친 전달 재조회)에 운영자가 키를 다시 만들어 붙여야 한다. 성재 결재가 「서버가 앱 자격증명을 가진다」를 전제로 했고, 1단계 복호 경로 0(grep 가드)으로 위험을 묶는 쪽을 택했다.
- **저장소마다 웹훅 + Secret(ADR-0115 증보)**: 저장소마다 손으로 설정한다. 앱 없는 인스턴스용 후속 선택지로 남긴다.
- **사람 토큰으로 설치 확인**(GitHub 권장): D1-B다.
- **공식 앱 하나로 모든 인스턴스**: 중계가 필요하다. Cloud 단계.
- **`contents: read` 없이 시작(권한 최소)**: 위험은 가장 작지만 커밋·릴리스 알림이 없고, 나중에 넓히면 설치한 모든 계정이 다시 승인해야 한다. 결재가 코드 읽기까지 받는 쪽을 골랐다(D6).
- **쓰기 권한 포함(이슈·PR·댓글 쓰기)**: 봇 명의 「행동」이라 누가 시켰는지가 흐려진다. D9가 예약만 한다.
- **전역 라우팅 표를 GUC 없이 모두에게 SELECT**: 인스턴스 안 다른 워크스페이스의 설치·계정 이름이 tenant 세션에 보인다.

## 귀결
- (+) 원클릭 등록, 사람 토큰 0, 1단계 바깥 연결 0, PEM 복호 0.
- (+) Slack GitHub 앱과 같은 「설치 한 번 + 채널 구독」 모양.
- (−) 서버에 고가치 키가 하나 늘어난다. D6에서 코드 읽기까지 받으므로 DB와 마스터키가 함께 새면 설치된 모든 저장소의 PR·이슈·체크와 코드를 읽을 수 있다 — 코드 읽기가 없던 초안보다 피해 반경이 크다. 1단계가 PEM을 한 번도 열지 않는 grep 가드(수용 기준 7)와 「선택한 저장소만」 설치 권고가 이 위험을 묶는다.
- (−) 공개 HTTPS가 필요하다. 「프롬프트 하나로 셀프호스팅」 기대와 어긋날 수 있어 doctor가 정직하게 말한다.
- (−) 한 GitHub 계정은 인스턴스당 한 워크스페이스에만.
- (−) 1단계에서는 서버가 내려간 동안의 이벤트를 잃는다(GitHub는 자동 재전송하지 않는다). 재조회는 2단계.
- (−) 읽기 다섯 줄은 처음에 받아 두지만, 쓰기나 Actions·Deployments 같은 다른 권한을 더할 때는 설치한 모든 계정이 다시 승인해야 한다.

## 불변식 대조
- REST send → outbox → relay 단일 쓰기 경로 — 유지(`send_message_in_tx`).
- 모든 테넌트 경로 RLS FORCE + `SET LOCAL app.workspace_id`, 쓰기 경로 BYPASSRLS 0 — 유지. 전역 두 테이블은 GUC 정책(039 선례).
- `schema_v0.sql` 수정 없음 — 신규 migration만.
- 사람 사칭 없음(ADR-0115 D3) — 유지.
- 평문 PEM·secret·`client_secret`이 로그·감사·응답·Context Packet·outbox에 0.
- ADR-0113 D1-B 기각 — 유지(사람 토큰 없음).

## 구현 슬라이스 (Accepted 후, 한 슬라이스 = 한 이슈·브랜치·PR)
- **E-GH1 (engine, #3947)**: migration(`github_app`·`github_app_installation`·`github_link_claim`·`github_channel_subscription`·`github_receipt`), `GITHUB_APP_MASTER_KEY`와 재사용 가드·키 수 계약, 봉인, 운영자 매니페스트 흐름·콜백, 붙여 넣기 폼. RLS 정책 독립 보안 검수. D6 권한 묶음 결재가 닫혔으므로 이 ADR이 머지되면 바로 시작한다.
- **E-GH2 (engine, #3954)**: 수신 경로(D4), 설치 연결(D3 두 신호), 구독 REST, receipt, 설치 상태 이벤트, `push`·`release` 선택 알림(D6). state 되돌아옴·저장소 목록 실측 기록.
- **U-GH1 (uxui, #3955)**: 운영자 등록 화면, 워크스페이스 「GitHub 연결」, 채널 ⋮ 「GitHub 알림」 구독(선택 알림 포함), 비공개 저장소 경고, 앱 카드 두 얼굴, 알림 메시지 렌더(웹·데스크탑·폰). 캡처(라이트·다크)·design-review Blocker 0·High 0.
- **E-GH3 (engine+web, #2869)**: PR 체크 카드.
- **docs**: SELF_HOST(공개 주소 요건·키 회전·유출 대응·「선택한 저장소만」 설치 권고), Railway 가이드, doctor.
- **2단계 증보**: JWT·egress·놓친 전달 재조회·secret 자동 회전. 행동은 별도.

## 수용 기준 (red proof — 해당 분기를 지우면 실패해야 한다)
1. 서명이 틀리거나 없으면 401, 메시지 0, receipt 0. 비교를 지우면 실패.
2. 같은 delivery를 다시 보내면 `duplicate: true`, 메시지는 1개.
3. state가 없거나 남의 것이면 연결 0. 서명된 `installation.created` 없이 setup URL만 오면 연결 0. 순서가 바뀌어도(이벤트 먼저) 두 신호가 만나면 정확히 1회 연결.
4. 이미 다른 워크스페이스에 연결된 설치를 claim하면 409. 다른 워크스페이스의 구독에 이벤트가 섞이지 않음(RLS, `momo_app` 역할로 직접 확인). tenant 세션은 연결 안 된 설치·남의 설치를 SELECT하지 못함.
5. `installation.deleted`·`suspend` 뒤 이벤트는 메시지 0. `unsuspend` 뒤 다시 1.
6. 어떤 응답·감사 행·로그에도 PEM·webhook secret·`client_secret` 바이트가 없다(마커 시험). `client_secret`은 테이블에도 없다.
7. 1단계 바이너리에 PEM 복호 함수 호출 지점이 0이다(grep 가드 — 호출을 하나 넣으면 실패).
8. `GITHUB_APP_MASTER_KEY`가 없으면 GitHub 표면 503(다른 라우트 정상), 다른 마스터키와 같으면 기동 거부.
9. 본문이 상한을 넘으면 413, `ping`은 200, 모르는 이벤트는 200·메시지 0.
10. secret 회전 겹침 창에서 이전·현재 둘 다 통과, 창이 끝나면 이전 값 401.
11. 비공개 저장소를 공개 채널에 구독할 때 확인 없이는 구독 행 0.
12. 매니페스트 생성 함수의 `default_permissions`가 정확히 `metadata`·`issues`·`pull_requests`·`checks`·`contents` 읽기 다섯 줄이다. 쓰기 권한을 하나 넣거나 `contents`를 빼면 시험이 실패한다.
13. 구독의 기능 목록에 커밋·릴리스를 켜지 않은 채널에는 `push`·`release` 이벤트가 메시지 0이고, 켠 채널에는 1이다(기능 목록 판정을 지우면 실패).

## owner 결정 (2026-10-16, 원문 인용)
- AskUserQuestion 결재(GitHub 저장소 → 채널 알림): 「GitHub App으로 자동」. 결재 맥락(planner 요약, 원문 아님): 저장소에 설치한 GitHub App이 이벤트를 채널로 보내고, oort 서버가 App 개인키를 보관한다 — ADR-0113 D1-B와 비슷한 보관 변경이라 새 ADR로 정한다.
- 같은 날 실행 장소 결재 「각자 + 1인 워크스페이스에서 Hermes 시험 (추천)」은 채팅의 GitHub **도구** 경로를 정한다(ADR-0113 증보 2). 이 ADR은 **알림**만 다룬다.
- AskUserQuestion 결재(2026-10-16 저녁, D6 권한 묶음): 질문 「GitHub App의 첫 권한을 어디까지 받을까요?」 → 답 「이슈·PR·체크+코드 읽기 (Recommended)」. 반영: D6을 metadata·issues·pull_requests·checks·contents **읽기**로 고정했다(수용 기준 12). 1단계가 PEM을 열지 않고 알림만 받는다는 D1의 문장은 그대로다.

### 남은 owner 확인
없음. D6 권한 묶음 확인은 위 결재로 닫혔고, E-GH1(#3947)은 이 ADR이 머지되면 바로 시작할 수 있다.

---

## 증보 2026-12-10 (#6709): 신호 자동 PR을 위한 쓰기 권한 둘과 worker 전용 「가지 · PR 문」

- Status: **Accepted** (2026-12-11 채택, 이슈 `#6833`. 2026-12-10 기안, 이슈 `#6709` · 묶음 `v0.1.48`). owner의 2026-12-10 결정을 반영했고, 독립 설계(보안) 검수가 Blocker 0 · High 0으로 끝났다(같은 기안의 [ADR-0233](0233-outbound-events-contract.md) · [ADR-0235](0235-signals-inbound-triage-auto-pr.md)와 함께 받은 검수 — 그 두 문서의 Status). 채택됨 — 구현 칸(`GH1` · `GH2`)의 머지 조건이 충족됐다([ADR-0100](0100-decision-governance.md)).
- 관계: [ADR-0235](0235-signals-inbound-triage-auto-pr.md)(신호 — 토큰이 서버를 떠나지 않는 「가지 · PR 문」 D8 · 남는 위험 · 수용 기준), **ADR-0212(`#4239`, 번호 예약)**(요청한 사람이 카드에서 승인해 1시간 저장소 한정 토큰을 바깥 에이전트에게 빌려주는 길 B2 — 그 길은 ADR-0212에 남고, 이 증보의 같은 쓰기 권한을 함께 쓴다).
- 코드 기준 `[V]`: `track/engine` `486d6394f` (`server-rust/crates/momo-settings/src/github_app.rs:59-65` — 읽기 5줄 고정).

### 맥락

owner는 2026-12-10 결정에서 신호 흐름의 PR을 **oort GitHub 앱에 쓰기 권한을 더해** 올리고, 바깥 호스트가 담당일 때도 코드는 서버의 문으로만 다루기로 정했다([ADR-0235](0235-signals-inbound-triage-auto-pr.md)). 본문 D1 · D6 · D8 · D9 · 기각한 대안 · 귀결 · 수용 기준 7·12가 「쓰기 0 · 개인 키 복호 0 · 바깥 연결 0 · 행동은 예약만」으로 고정되어 있으므로, 뒤집는 문장과 지키는 장치를 이 증보로 정확히 남긴다.

### 결정

#### 1. 더하는 쓰기 권한과 받지 않는 권한

- **최종 매니페스트 권한(정확히 5줄 — 읽기 셋 + 쓰기 둘)**:
  - 읽기(유지): `metadata: read`, `issues: read`, `checks: read`
  - 쓰기(상향 — 기존 읽기에서 쓰기로 올림):
    - `contents: write` — 새 가지 만들기 · 파일 커밋. `[공식 원문 2026-12-10]` 머지(`PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge`, `POST /repos/{owner}/{repo}/merges`), ref 쓰기/삭제(`POST`/`PATCH`/`DELETE /git/refs`), `POST /repos/{owner}/{repo}/dispatches`(`repository_dispatch`), 릴리스, HTTP Git push도 같은 권한 안에 든다(`docs.github.com/en/rest/authentication/permissions-required-for-github-apps`).
    - `pull_requests: write` — PR 만들기. `[공식 원문 2026-12-10]` PR 글 고치기 · 닫기 외에 리뷰 제출(승인 포함) · 기각(`POST /pulls/{pull_number}/reviews`, `PUT …/dismissals`), 리뷰어 변경, PR 가지 갱신도 같은 권한 안에 든다(PR 작성자는 자기 PR을 승인할 수 없다 — `…/approving-a-pull-request-with-required-reviews`).
- **받지 않는 권한(금지 목록)**: `workflows`, `administration`, `secrets`, `actions`, `issues: write`, `deployments`, `statuses`, `environments` 등 위 5줄 밖의 모든 권한.

#### 2. 본문에서 뒤집는 문장 (정확한 줄 대조)

| 본문 자리 | 기존 문장 | 증보 뒤 계약 |
|---|---|---|
| D6 (`:100`) | 「쓰기 권한은 하나도 없다」 · 매니페스트는 읽기 다섯 줄이 전부 | 매니페스트 `default_permissions`는 정확히 **읽기 셋(`metadata` · `issues` · `checks`) + 쓰기 둘(`contents` · `pull_requests`)** 다섯 줄이다 |
| 수용 기준 12 (`:178`) | 「쓰기 권한을 하나 넣으면 시험이 실패한다」 | `default_permissions`가 정확히 위 다섯 줄(읽기 셋 + 쓰기 둘)인지 검사하고, 그 밖의 쓰기 권한이나 `workflows` · `administration` · `secrets` · `actions` · `issues: write` · `deployments`가 들어가면 시험이 실패한다 |
| D1 (`:52`) · 수용 기준 7 (`:173`) | 「1단계는 PEM을 한 번도 열지 않는다 · 복호 호출 지점 0」 | **api 바이너리에서는 여전히 0**이다(Hermes 역시 `GITHUB_APP_MASTER_KEY` 0 불변). **`momo-agent-worker` 단일 바이너리 안의 단일 좁은 GitHub 게이트 모듈**에서만 닫힌 4종 작업(① 저장소 읽기 `contents: read`, ② 가지 · PR 문 `contents: write` + `pull_requests: write`, ③ 규칙 묶음 조회 `metadata: read`, ④ 설치 권한 확인 App JWT)을 위해 PEM을 연다. 그 밖의 호출 지점 0을 정적 가드로 지킨다. 현행 `infra/rust/README.md:322`의 `api` 전용 env 규칙은 `GH1`에서 `momo-agent-worker`(compose · Railway 포함)까지 넓히고 Hermes 0은 유지한다 |
| D8 (`:115-116`) | 1단계 바깥 연결은 등록 때 한 번뿐 | **`momo-agent-worker`** 에서 `api.github.com` 고정 호스트로 `momo-egress`를 거쳐 위 닫힌 4종 작업과 설치 토큰 발급 · 폐기(`DELETE /installation/token`)를 수행한다. **`api`의 PEM 복호 0과 바깥 GitHub HTTP 0은 그대로 유지**하며, Agent Port(`api`)의 저장소 읽기 · 가지/PR 문 호출과 관리자 허용 목록 등록 시 규칙 묶음 확인(A6) · 설치 권한 확인은 DB 실행 행 + 리스 경유로 `momo-agent-worker`에 위임한다([ADR-0211](0211-personal-app-token-vault.md) D4 · D6 선례) |
| D9 (`:121`) · 기각한 대안 (`:138`) | 설치 토큰으로 하는 「행동」은 예약만 · 쓰기 권한 포함은 기각(누가 시켰는지 흐려짐) | **신호 흐름의 PR 열기에 한해** 연다([ADR-0235](0235-signals-inbound-triage-auto-pr.md) D8). 「누가 시켰나」는 신호 id 하나로 이어지는 감사 줄(받음 → 실행 → PR)과 PR 본문 맨 위의 서버 표식 · 신호 원문 링크 · 담당 사람으로 답한다. 이슈 · 댓글 · 리뷰 · 머지 쓰기는 여전히 닫힌다 |
| 귀결 (`:144`) | DB와 마스터 키가 함께 새면 코드를 **읽을** 수 있다 | 함께 새면 설치된 저장소에 **쓸** 수도 있다(기본 가지 쓰기 · 머지 · 다른 가지 · 태그 · 릴리스 · `repository_dispatch` · 타인 PR 리뷰 승인 호출 포함). 기본 가지에는 가지 보호가 마지막 막이며, 그 밖의 쓰기 표면은 [ADR-0235](0235-signals-inbound-triage-auto-pr.md) 「남는 위험」에 적는다 |

#### 3. 「PR까지만」을 지키는 장치

앱 권한(`contents: write` · `pull_requests: write`)만으로는 머지 · 기본 가지 쓰기 · 타인 PR 승인을 막을 수 없으므로 아래 세 층으로 묶는다.

1. **단일 게이트 모듈 · 토큰 서버 체류 · 정적 가드**: `momo-agent-worker` 안의 단일 GitHub 게이트 모듈에서만 닫힌 4종 작업에 PEM을 연다. 설치 토큰이 필요한 작업 ①~③은 호출마다 **저장소 1개 · 그 작업에 필요한 최소 권한**(`{contents: read}` · `{contents: write, pull_requests: write}` · `{metadata: read}`)으로 좁혀 발급(`POST /app/installations/{id}/access_tokens`)해 쓰고, 호출 직후 `DELETE /installation/token`으로 즉시 폐기(best-effort)한다(`[공식 원문 2026-12-10]`). 작업 ④(설치 권한 확인 `GET /app/installations/{installation_id}`)는 App JWT만 쓰고 설치 토큰을 발급하지 않는다. 2026-04-27부터 적용 중인 가변 길이 설치 토큰(`ghs_APPID_JWT`)을 고려해 토큰 가리기 · 검사에서 40자 고정 길이를 가정하지 않는다(`[공식 원문 2026-12-10]`). 토큰은 저장하지 않고 응답 · 로그 · 감사 · 에이전트 답 어디에도 0이다. worker 바이너리에 머지(`pulls/.../merge`, `merges`) · 기본 가지 ref 갱신 · 자기가 만들지 않은 가지의 갱신과 삭제(`DELETE /git/refs`) · 태그 쓰기/삭제 · PR 리뷰 제출/승인/기각(`reviews`, `dismissals`) · 가지 보호/설정 · 비밀 · 워크플로 · `POST /dispatches` · 릴리스 호출 지점이 **0**임을 정적 가드로 지킨다.
2. **저장소 쪽 가지 보호 · 규칙 묶음**: 허용 목록에 넣는 저장소는 기본 가지에 「PR 필수 + 필수 승인 1 이상 + 앱을 우회 목록에 넣지 않기」를 조건으로 한다(`[공식 원문 2026-12-10]` 규칙 묶음에서 승인 수가 0이면 PR 열기만으로 통과하므로 승인 수 1 이상이 필수다). 규칙 묶음(`GET /repos/{owner}/{repo}/rules/branches/{branch}`)은 `momo-agent-worker` 게이트 모듈(작업 ③, `metadata: read`)로 확인한다(관리자 허용 목록 등록 시 `api`가 DB 작업으로 위임). 단 `bypass_actors`는 규칙 묶음 쓰기 권한이 필요하므로 앱 우회 제외 여부와 옛 가지 보호 규칙(우회 허용 목록은 조직 소유 저장소 전용, `administration: read` 미요청)은 관리자 확인란 다짐과 설정 안내로 보완한다. 또한 「필수 승인 1 이상」이 앱 권한과 독립된 2층 장치로 성립하는지 등 바깥 사실(`M3` · `M4` · `M5`, 아래 「미확인」 절)은 아직 실측 전이므로, **이 실측이 닫히기 전에는 자동 `PR까지` 단계를 비밀 값이 없는 시험 저장소 1개 밖으로 켜지 못한다.** `M3` 실측에서 앱의 승인이 필수 승인 수에 세어지는 것으로 확인되면, 허용 목록 등록 조건에 「코드 소유자(사람) 필수 검토」를 올려 적용한다.
3. **경로 차단**: 서버의 거절 경로가 `.github/**` 전체(및 관리자가 더한 경로)를 전량 거절한다. `workflows` 권한을 받지 않으므로 `.github/workflows` 보호를 덧붙이되, 앱 설치 토큰에 대한 GitHub의 거절 동작은 GH1 실측 전까지 독립 방어 겹으로 과신하지 않는다(`[부분 확인 2026-12-10]`).

#### 4. 설치한 계정의 다시 승인과 매니페스트 1회성 (`[공식 원문 2026-12-10]`)

- 권한을 더하면 앱이 설치된 계정 소유자가 새 권한을 승인해야 적용되며, 승인 전에는 옛 읽기 권한으로 유지된다(GitHub이 조직 소유자/개인에게 메일 발송; `installation` 웹훅 `new_permissions_accepted`와 `GET /app/installations/{installation_id}`의 `permissions` 칸으로 확인).
- 따라서 **알림(읽기) 길은 재승인과 무관하게 그대로 돌고**, PR 문은 쓰기 권한이 승인된 설치에서만 열린다. 미승인 설치의 화면에는 「쓰기 권한을 아직 승인하지 않았어요」와 승인 안내를 보여 준다.
- 매니페스트는 앱 등록 때 1회만 쓰이므로(`…/registering-a-github-app-from-a-manifest`), 이미 등록된 셀프호스트 인스턴스의 앱은 코드의 매니페스트를 바꿔도 권한이 자동으로 올라가지 않는다. 기존 설치는 ① 앱 등록 소유자가 GitHub 앱 설정(「Permissions & events」)에서 `contents` · `pull_requests`를 쓰기로 올리고 ② 설치 계정 소유자가 승인하는 2단계 절차를 화면에서 안내한다.

### 하지 않는 것

- `workflows` · `administration` · `secrets` · `actions` · `issues: write` · `deployments` 권한 요청.
- 이슈 · 댓글 · 머지 · 기본 가지 ref 갱신 · 자기가 만들지 않은 가지 갱신/삭제 · 태그 쓰기/삭제 · PR 리뷰 제출/승인/기각 · 가지 보호/설정 · 비밀 · 워크플로 · `repository_dispatch` · 릴리스 호출 구현.
- 사람 OAuth 토큰 보관(ADR-0113 D1-B 기각 불변).
- 설치 토큰을 바깥 에이전트나 실행 자리에 빌려주기(요청자 승인 토큰 대여는 ADR-0212 `#4239` 몫).
- api 바이너리에서의 PEM 복호화 및 Hermes 서비스로의 `GITHUB_APP_MASTER_KEY` 전달.

### 불변식

1. 매니페스트 `default_permissions`는 정확히 읽기 셋(`metadata` · `issues` · `checks`) + 쓰기 둘(`contents` · `pull_requests`) 다섯 줄뿐이다.
2. api 바이너리의 PEM 복호 호출 지점은 0이고(Hermes 역시 `GITHUB_APP_MASTER_KEY` 0), `momo-agent-worker`에서도 단일 GitHub 게이트 모듈(닫힌 4종 작업: 저장소 읽기 · 가지/PR 문 · 규칙 묶음 조회 · 설치 권한 확인) 밖의 복호 호출 지점은 0이다.
3. 머지(`pulls/.../merge`, `merges`) · 기본 가지 ref 갱신 · 자기가 만들지 않은 가지 갱신/삭제(`DELETE /git/refs`) · 태그 쓰기/삭제 · PR 리뷰 제출/승인/기각(`reviews`, `dismissals`) · 가지 보호/설정 · 비밀 · 워크플로 · `POST /dispatches`(`repository_dispatch`) · 릴리스 호출 지점은 0이다.
4. 설치 토큰은 호출마다 단일 저장소 · 최소 권한으로 좁혀 발급되고 호출 직후 폐기되며, DB · 응답 · 로그 · 감사 · 에이전트 답 어디에도 0이다(가변 길이 `ghs_APPID_JWT` 포함).
5. 쓰기 권한을 승인하지 않은 설치에서는 PR 문 호출이 거절되고, 기존 읽기 알림 경로는 영향 없이 계속 동작한다.

### 되돌리기

- 코드의 매니페스트를 읽기 5줄로 되돌리면 새로 등록하는 앱부터 쓰기 권한이 빠진다.
- 이미 등록된 앱은 **앱 등록 소유자가 GitHub 앱 설정에서 `contents` · `pull_requests`를 읽기로 내리면, 기존 설치에서도 즉시 효력이 발생해** 쓰기 권한이 회수된다(`[공식 원문 2026-12-10]` `…/modifying-a-github-app-registration`).
- worker의 저장소 읽기 문 · 가지/PR 문은 [ADR-0235](0235-signals-inbound-triage-auto-pr.md)의 설치 스위치로 즉시 닫을 수 있다.

### 수용 기준 (되돌리면 빨개지는 것)

| # | 항목 | 되돌리면 빨개지는 것 |
|---|---|---|
| A1 | 매니페스트 권한 정확 대조 | `GITHUB_DEFAULT_PERMISSIONS`가 정확히 읽기 셋(`metadata` · `issues` · `checks`) + 쓰기 둘(`contents` · `pull_requests`) 5줄이다. 권한을 하나 더 넣거나(`workflows` · `administration` · `secrets` · `actions` · `issues: write` · `deployments`) 빼면 시험 빨강. |
| A2 | PEM 복호 지점 · 위임 정적 가드 | `api` 바이너리 복호 호출 지점 0(Agent Port · 허용 목록 검증 모두 DB 작업 위임), Hermes env에 `GITHUB_APP_MASTER_KEY` 0, `momo-agent-worker`에서 단일 GitHub 게이트 모듈(닫힌 4종 작업) 밖의 복호 호출 지점 0. 허용 밖 위치에 복호 호출을 하나 넣으면 빨강. |
| A3 | 금지 GitHub 끝점 호출 지점 0 | 머지(`pulls/.../merge`, `merges`) · 기본 가지 ref 갱신 · 자기가 만들지 않은 가지 갱신/삭제(`DELETE /git/refs`) · 태그 쓰기/삭제 · PR 리뷰 제출/승인/기각(`reviews`, `dismissals`) · 가지 보호/설정 · 비밀 · 워크플로 · `POST /dispatches` · 릴리스 호출 지점 0 정적 가드. 하나라도 넣으면 빨강. |
| A4 | 단일 저장소 · 최소 권한 토큰과 즉시 폐기 | ① 저장소 읽기는 `repositories: [1개]` · `permissions: {contents: read}`, ② PR 문은 `repositories: [1개]` · `permissions: {contents: write, pull_requests: write}`, ③ 규칙 묶음 조회는 `repositories: [1개]` · `permissions: {metadata: read}`만 보내고 직후 `DELETE /installation/token`을 부른다. ④ 설치 권한 확인은 App JWT만 쓰고 설치 토큰 발급 0. 좁히기나 폐기를 빼면 빨강. 응답 · 로그 · 감사에 고정·가변 길이(`ghs_APPID_JWT`) 토큰 바이트 마커 0. |
| A5 | 미승인 설치 분리 | 쓰기 권한 미승인 설치에서 PR 문 호출은 닫힌 코드로 거절(GitHub 쓰기 호출 0)되고, 같은 설치의 서명된 웹훅 알림 수신은 그대로 성공한다. 승인 판정을 빼면 빨강. |
| A6 | 규칙 묶음 보호 확인 | `momo-agent-worker` 게이트 모듈(작업 ③)의 규칙 묶음 조회(`GET …/rules/branches/{branch}`)에서 PR 필수 또는 필수 승인 1 이상이 없으면 허용 목록 등록/실행을 거절한다(옛 가지 보호만 있는 저장소는 명시적 관리자 확인 플래그 없이 거절). 허용 목록 등록 시 「PR 워크플로에 저장소 비밀 값 없음 또는 환경 비밀 필수 승인자 뒤」 명시 확인이 없으면 등록을 거절하고 확인 사실을 저장 · 감사한다(`M5` 실측 결과에 따라 `GH2`에서 `contents: read`로 `.github/workflows/**`를 읽어 환경 보호 없는 비밀 참조 시 `PR까지` 단계를 열지 않는 점검을 검토 · 적용). `GH1` · `GH2`의 실측(`M3` · `M4` · `M5`)이 닫히기 전에는 자동 `PR까지` 단계를 비밀 값이 없는 시험 저장소 1개 밖으로 열지 않는다(`M3`에서 앱 승인이 필수 승인 수에 세어지면 「코드 소유자(사람) 필수 검토」를 허용 목록 등록 조건에 추가). 조건을 빼면 빨강. |

### owner 결정 (2026-12-10)

| # | 주제 | owner 결정 |
|---|---|---|
| O1 | PR 자격 | 신호 흐름의 PR은 oort GitHub 앱에 쓰기 권한을 더해 올린다. |
| O2 | 바깥 호스트의 코드 접근 | 바깥 호스트가 담당일 때도 코드는 서버의 문으로만 다룬다(토큰 대여 안 함). |

### planner가 정한 것 (세부 규칙)

| # | 항목 | 세부 규칙 |
|---|---|---|
| P1 | 최소 권한 집합 | `contents: write` · `pull_requests: write` 둘만 추가, `workflows` · `administration` · `secrets` · `actions` · `issues: write` · `deployments` 제외. |
| P2 | 복호 · 위임 · 호출 경계 | `api` 복호 · egress 0 및 Hermes `GITHUB_APP_MASTER_KEY` 0 유지, `momo-agent-worker` 단일 GitHub 게이트 모듈(닫힌 4종 작업) 전용 복호 + DB 작업 위임(`infra/rust/README.md` · compose · Railway 갱신 포함), 호출마다 단일 저장소 좁힌 토큰 + 즉시 `DELETE /installation/token`, 금지 끝점 호출 지점 0 정적 가드. |
| P3 | 가지 보호 검증 | 규칙 묶음은 `metadata: read`로 서버가 PR 필수 · 승인 1 이상 확인, 우회 목록 · 옛 가지 보호 · PR 워크플로 비밀 없음(또는 환경 비밀 필수 승인자 뒤)은 관리자 명시 확인 저장 · 감사. `M3` · `M4` · `M5` 실측이 닫히기 전에는 `PR까지` 단계를 비밀 없는 시험 저장소 1개 밖으로 열지 않음(`M3` 결과에 따라 코드 소유자 필수 검토 조건 상향). |
| P4 | 재승인 · 기존 앱 안내 | 미승인 설치 알림 유지 + PR 문 거절, 기존 등록 앱의 2단계 권한 상향 및 즉시 하향 절차 안내. |

### 미확인

- 앱 설치 토큰이 `workflows` 권한 없이 `.github/workflows` 파일을 수정하려 할 때 API · ref · Git push 세 길의 실제 거절 동작(GH1 실측 `M1`).
- `GET …/rulesets/{id}`의 `bypass_actors` · `current_user_can_bypass`와 `GET …/branches/{branch}`의 `protection` 칸이 관리 권한 없는 설치 토큰에 어떻게 내려오는지(GH1 실측 `M2`).
- `pull_requests: write`를 가진 앱 토큰이 타인 PR 승인 시 필수 승인 수에 세어지는지와 자기 PR 승인 거절 적용 여부(GH1 실측 `M3`).
- 관리 권한 없는 앱 토큰으로 보호된 기본 가지에 직접 쓰기 · 승인 없는 PR 머지를 호출할 때의 실제 거절 동작 및 앱 토큰 PR의 워크플로 자동 실행(GH2 실측 `M4` · `M5`).
- 비공개 저장소에서 규칙 묶음(ruleset) 사용을 위한 GitHub 요금제 조건(`F20`).
- 모든 GitHub 호출은 공식 문서 원문 확인 기준이며 실제 호출은 `runtime-unverified`다.
