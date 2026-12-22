# ADR-0234: 설치 상태 — 상태 주소 · 지표 · 시스템 경보

- Status: **Accepted** (2026-12-11 채택, 이슈 `#6821`. 2026-12-10 기안, 이슈 `#6709` · 묶음 `v0.1.48`). owner의 2026-12-10 결정을 반영했고, 독립 설계(보안) 검수가 Blocker 0 · High 0으로 끝났어요. 공개 API · 보안 경계 · DB 계약이 걸린 결정이에요. 채택됨 — 구현 PR의 머지 조건이 충족됐어요([ADR-0100](0100-decision-governance.md)). 채택하며 구현(`#6713`)과 맞춘 조항은 D1 · D2 · 수용 기준 H4 · 남는 위험에 고쳐 적었고, 근거는 끝의 「채택 때 구현과 맞춘 것 (2026-12-11)」 절에 있어요.
- 포인터(2026-12-22, `#8174`, **Accepted**): [ADR-0238](0238-app-run-and-crash-counts.md)에 따라 D1의 운영자 상태 토큰이 여는 길에 읽기 하나(`GET /v1/status/app-runs`, 앱을 쓴 횟수와 꺼진 수를 끝난 주마다 합한 것)가 더해져요. 구현(CR-1) 전에는 그 길이 없어요. 본문은 고치지 않았어요.
- Date: 2026-12-10
- 뿌리: 요청 `A-1210-15 · A-1210-17 · A-1210-27` (결정 `12-10 ② S1~S6`)
- 번호 확인: 착수 시 로컬 ref 확인 — `origin/main` (`36eb367f3`, 0225까지) · `origin/track/uxui` (`6c8e6d4a1`, 0227까지) · `origin/track/engine` (`486d6394f`, 0232까지) 및 전체 로컬 git 이력에 `0233` · `0234` · `0235`가 없어요(`0212`는 `#4239` 예약). 네트워크가 없어 열린 PR 대조는 PR 올리기 직전에 planner가 다시 확인해요.
- 관계:
  - [ADR-0233](0233-outbound-events-contract.md)(나가는 이벤트 — 워크스페이스 구독과 어댑터 `oort` · `slack` · `discord` · 받는 주소 검사 · 봉인 저장을 공유해요. 이 문서는 주인이 「설치」인 상태 · 지표 · 경보를 따로 정해요)
  - [ADR-0235](0235-signals-inbound-triage-auto-pr.md)(신호 — `system.signal.paused`는 워크스페이스 단위 사건이라 설치 경보가 아니라 그 워크스페이스의 구독과 담당 사람에게 가요)
  - [ADR-0229](0229-who-can-do-what.md)(권한 표 — `R86`에 설치 상태 자세히 보기 · 지표 · 경보 주소 설정을 설치 운영자 전용으로 더하고, D1-1 「설치 운영자에게 공간 관리권 없음」을 유지해요)
  - [ADR-0170](0170-link-unfurl-server-surface.md) · [ADR-0171](0171-hosted-agent-doorbell-webhook.md)(`momo-webhook-sender`의 기존 바깥 주소 검사 · 봉인 저장 · `momo_relay` 역할 경계)
  - [ADR-0214](0214-security-claims-need-tests.md)(보안 주장은 시험과 함께만 공개)
- 표기: `[V]` 직접 확인(엔진 `track/engine` `486d6394f`, 화면 `origin/track/uxui` `6c8e6d4a1`) · `[미확인]` 확인하지 못함 · `runtime-unverified` 실행해 보지 않음. 표 · 열 · 환경변수 · 지표 이름은 처음 값이며 구현 칸이 계약을 지키는 범위에서 확정해요.

---

## 맥락

### 풀려는 문제

지금 oort에서 서버 밖에서 긁을 수 있는 상태 길은 DB 핑(`GET /healthz`) 하나뿐이에요. relay · webhook-sender · notifier · agent-worker가 살아 있는지, outbox나 예약 글이 밀리고 있는지를 바깥 감시 도구나 운영자가 알 수 없고, 깊은 진단은 서버 안에 들어가 `scripts/oort doctor`를 직접 돌려야만 볼 수 있어요.

상태 · 지표 · 시스템 경보는 주인이 **워크스페이스**가 아니라 **설치(인스턴스)** 예요. 워크스페이스별 RLS 안에 있는 나가는 이벤트 구독([ADR-0233](0233-outbound-events-contract.md))과 경계 · 권한 · 저장 표가 다르므로 이 문서에서 따로 정해요.

### 지금 코드 사실 `[V]`

| 사실 | 읽은 커밋과 파일 · 줄 |
|---|---|
| `GET /healthz` · `/health`는 인증 없이 DB 핑과 마이그레이션 수 · 머리 이름을 돌려주고 DB 불통 시 503이에요. 공개 엣지에도 열려 있어요 | `track/engine` `486d6394f`: `server-rust/bins/momo-server/src/routes/health.rs:21-58`, `server-rust/bins/momo-server/src/lib.rs:2699`, `infra/rust/Caddyfile:80-82` |
| compose `healthcheck`는 postgres · centrifugo · livekit · api · hermes에만 있고, 워커(relay · webhook-sender · agent-worker · notifier) 상태 주소는 없어요 | `track/engine` `486d6394f`: `infra/rust/docker-compose.rust.yml:63,103,146,512,754` |
| 프로메테우스 지표 · OpenTelemetry 계측이 없고 compose 머리말도 prometheus를 일부러 뺐다고 적어요 | `track/engine` `486d6394f`: `infra/rust/docker-compose.rust.yml:25-26` |
| 로그는 사람이 읽는 글줄 꼴이고 JSON 출력 선택지가 없어요. 수준은 `RUST_LOG` → `LOG_LEVEL` → info예요 | `track/engine` `486d6394f`: `server-rust/bins/momo-server/src/main.rs:18-23`, `server-rust/bins/momo-server/src/config.rs:3818-3823` |
| `webhook-sender`는 `momo_relay`(BYPASSRLS)로, `huddle-notifier`는 `momo_notifier`(BYPASSRLS 읽기)로 붙어요 | `track/engine` `486d6394f`: `infra/rust/docker-compose.rust.yml:574-578,770`, `server-rust/bins/momo-webhook-sender/src/lib.rs:106` |
| `scripts/lib/oort_doctor.sh`는 서버 안에서 outbox 종류 × 상태 집계와 예약 글 밀림을 조회해요 | `track/engine` `486d6394f`: `scripts/lib/oort_doctor.sh:956-970,1156-1178` |
| 설치 전체를 보는 관리자용 「서버 상태」 화면은 웹 · 폰 · 공유 코어에 없어요 | `origin/track/uxui` `6c8e6d4a1`: `packages/momo-core/src/features/connection/restProbe.ts` (연결 확인만 존재) |

---

## 결정

### D1. 상태 주소 `GET /v1/status`

- 기존 `GET /healthz` · `/health`는 그대로 둬요.
- 새 `GET /v1/status`는 인증 여부에 따라 답이 정확히 두 갈래로 갈려요.

| 구분 | 인증 없이 | 운영자 상태 토큰으로 |
|---|---|---|
| 돌려주는 답 | `{"status":"ok \| degraded \| down","checked_at":"<RFC3339>"}` **한 줄뿐** | 전체 `status` · `version`(서버 판 번호) · `checked_at` · 구성 요소별 `status` · 대기 줄 수(`pending`) · 가장 오래 기다린 시간(`oldest_pending_seconds` / `oldest_job_seconds`) · 최근 실패 수(`recent_failures`, 뜻은 아래) · 마지막 박동 경과(`last_seen_seconds`) · 닫힌 까닭 값(`last_error_code`) |
| 반드시 숨기는 것 | 판 번호, 구성 요소 이름, 숫자 전부 | 워크스페이스 이름 · 수, 멤버 수, 채널 이름, 웹훅 · 경보 주소, 키 · 토큰, 오류 글 원문(닫힌 코드로만), 워크스페이스별 숫자 |

- **HTTP 상태 코드**(채택 뒤 구현에 맞춤): 전체 `status`가 `down`이면 `503`, `ok` · `degraded`이면 `200`이에요. 인증 없는 한 줄 답과 운영자 상태 토큰의 자세한 답이 같은 규칙을 따르고, 본문의 `status` 낱말은 두 코드 모두에서 그대로 실려요.
- 세 낱말의 뜻:
  - `ok`: 모든 활성 구성 요소가 정상이에요.
  - `degraded`: 사람이 글을 보내고 받는 데는 되지만 어딘가 밀리거나 보조 워커가 멈춰 있어요(예: `webhook-sender` 멈춤, `relay` 밀림, 푸시 실패 누적).
    - 실시간 전달 서버(Centrifugo)가 죽었을 때 `relay`는 **밀림**이고 「중단」이 아니에요. 드레인 한 바퀴는 끝나고(보내지 못한 줄은 다시 대기로 돌아가요) 진척 표지도 계속 찍히므로, `relay`는 `degraded`로 보여요. 까닭은 다시 시도를 기다리는 줄이 생긴 동안 `publish_failed`이고, 가장 오래 기다린 줄이 밀림 기준을 넘으면 `queue_lagging`이에요. 「가장 오래 기다린 줄이 5분을 넘으면 `down`」 같은 규칙은 다시 시도를 오래 기다리는 줄 한 건이 설치 전체를 `down`으로 만들 수 있어 두지 않아요(밀림은 D4의 `system.relay.lagging` 경보 문턱으로 다뤄요).
  - `down`: 글을 보내고 받는 핵심 길이 안 돼요. 핵심 길은 DB와 `relay` 둘이고, 둘 가운데 하나가 `down`이면 전체가 `down`이에요. `relay`의 `down`은 다음 셋 가운데 하나예요.
    - 박동이 90초 넘게 끊김(D2 죽음 판정, 까닭 `heartbeat_stale`) 또는 박동 행이 없음(`heartbeat_missing`).
    - **드레인 정체**: 박동은 이어지지만 드레인 한 바퀴를 마지막으로 끝낸 지 **300초**가 넘었거나 드레인 진척 표지가 아예 없음(까닭 `drain_stalled`). 경계 300초는 정상이에요. 드레인 판정은 `relay`에만 해요.
    - `relay`가 스스로 `down`을 써 넣음.
- **구성 요소별 답(운영자 상태 토큰)**:
  - 구성 요소 `status`는 `ok` · `degraded` · `down`에 `inactive`(꺼 둠 · 쓰이지 않음)를 더한 넷이에요. `inactive`는 장애로 세지 않아요.
  - 닫힌 까닭 값(`last_error_code`)에 `drain_stalled`가 있어요(위 `down` 참고). 까닭 값은 닫힌 낱말뿐이고 오류 글 원문은 싣지 않아요.
  - **최근 실패 수(`recent_failures`)의 뜻**: 그 워커의 **기다리는 줄**(`status = 'pending'`) 가운데 한 번 이상 실패해 다시 시도를 기다리는 줄의 수예요(`attempts > 0`). 끝내 포기한 줄(`failed`)과 끝난 줄은 세지 않아요. 통계 질의는 기다리는 줄의 부분 인덱스 조건 안에서만 읽고, 질의마다 문장 시간 제한(2초)을 걸어 넘으면 그 워커를 `degraded`(까닭 `db_error`)로 써요.
- **운영자 상태 토큰**:
  - **읽기 전용**이고 설치 환경값으로 설정해요. 사람 로그인 세션 · 워크스페이스 권한과 무관하며, `S12` 경보 주소 쓰기(D4)도 이 토큰으로는 열리지 않아요.
  - 이 토큰으로는 `GET /v1/status`(자세한 답)와 `GET /metrics`(D3) 외의 어떤 라우트도 열리지 않아요.
  - **전달 헤더 분리**: 일반 사용자 JWT 세션(`Authorization: Bearer <jwt>`)과 섞이지 않도록 전용 헤더(예: `X-Oort-Status-Token`)로 받아요(`GET /metrics`에서 Prometheus 스크레이퍼 호환을 위해 `Authorization: Bearer`를 함께 지원할 때도 사용자 JWT 검증과 분리해 사용자 JWT를 거절해요).
  - **기동 시 품질 · 재사용 거부**: 상태 주소나 지표를 켤 때 기동 검사에서 최소 **32바이트(256비트)** 엔트로피, `is_unsafe_secret`(예시 · 약한 기본 문자열) 거부, 그리고 기존 마스터 키 · 루트 비밀(`GITHUB_APP_MASTER_KEY` · `OUTBOUND_WEBHOOK_MASTER_KEY` · `WEBHOOK_INGRESS_MASTER_KEY` · `PROVIDER_LINK_MASTER_KEY` · `JWT_HMAC`(예비 `MOMO_JWT_SECRET`) · `CENT_TOKEN_HMAC` · `CENT_PROXY_SECRET` 등)과의 **키 재사용 거부**([ADR-0205](0205-github-app-integration.md) D1 · [ADR-0211](0211-personal-app-token-vault.md) D3 규율)를 강제해요.
  - 인증 비교는 상수 시간 비교를 쓰고, 잘못된 토큰이 오면 인증 없는 답으로 조용히 내려가지 않고 `401`로 거절해요(운영자가 잘못된 토큰을 정상 공개 응답으로 착각하지 않게 해요). 또한 `GET /v1/status`가 `/v1/*`를 통해 공개 엣지에 노출되므로(`infra/rust/Caddyfile:60`), 잘못된 토큰 시도에 **IP별 호출 제한(rate limit)** 을 걸어요.
- **부하 보호**: 인증 없는 답은 짧은 메모리 캐시(처음 값 **5초**)를 거쳐 돌려줘서, 바깥 업타임 도구가 자주 긁어도 DB 부하가 되지 않게 해요.
- **권한 분리**: 설치 상태 자세히 보기 · 지표 · 경보 주소 설정은 설치 운영자만 할 수 있어요([ADR-0229](0229-who-can-do-what.md) `R86`). 워크스페이스 관리자에게는 설치 전체 숫자를 보이지 않아요(자기 워크스페이스의 구독 실패 · 에이전트 연결 상태 · 내 알림 진단만 기존 길로 봐요).

### D2. 워커 심장 박동 표

- `relay` · `webhook-sender` · `notifier` · `agent-worker`가 주기마다 자기 상태(구성 요소 이름 · 마지막 박동 시각 · 대기/실패/지연 숫자 · 닫힌 상태 코드)를 **워크스페이스 정보가 없는 설치 표**에 자기 줄만 고쳐 써요. 예약 글 틱(`scheduler`, `api` 내부 `momo_app` 실행 — `oort_doctor.sh:1156`)과 파일 저장소(`storage`) 상태는 `api`가 `momo_app`으로 직접 확인해 `GET /v1/status` · `GET /metrics` 응답에 합쳐요(따라서 `momo_app`에 심장 박동 표 쓰기를 열지 않아요).
- api는 `GET /v1/status`와 `GET /metrics`를 처리할 때 테넌트 표를 가로질러 집계하지 않고 이 심장 박동 표(와 자신의 DB 핑 · 예약 글 틱 상태 · 저장소 상태 · 마이그레이션 판)만 읽어요.
- **죽음 판정**: 마지막 박동이 **90초** 넘게 갱신되지 않은 활성 구성 요소는 `down`으로 판정해요. `relay`는 여기에 드레인 정체(아래)를 더해 판정해요.
- **드레인 진척 시각 열**: 심장 박동 표에 `last_drain_progress_at`(시각, 비어 있을 수 있음) 열이 있어요. `relay`는 드레인 한 바퀴가 끝날 때마다(그리고 시작할 때 한 번) 프로세스 안 표지를 찍고, 박동마다 「마지막 드레인 한 바퀴 뒤 지난 초」를 실어 DB 시계 기준(`now() - 나이`)으로 저장해요. api도 DB 시계로 나이를 구해요. 이 열은 상태 판정에만 쓰고 워크스페이스 정보는 없어요.
- **꺼 둔 워커를 적는 설정**: 설치 운영자는 api 환경값 `OORT_STATUS_DISABLED_WORKERS`(쉼표 목록, 받는 값 `webhook-sender` · `notifier` · `agent-worker`)로 이 설치에서 돌리지 않는 워커를 적어요. 목록의 워커는 판정에서 빠져 옛 박동 행이 남아 있어도, 행이 없어도 `inactive`(까닭 없음, 마지막 박동 경과만 보임)로 답하고 장애로 세지 않아요. `relay`는 핵심 길이라 이 목록에 넣을 수 없고, `relay`나 모르는 이름(대소문자가 다른 것 포함)이 있으면 api가 기동을 거부해요(오타로 장애가 숨지 않게). api는 푸시 · 허들 오버레이를 켰는지 스스로 알지 못하므로, 이 값을 적지 않은 설치에서 쓰지 않는 워커의 옛 행은 지금처럼 `degraded`로 보여요.
- **DB 역할 경계**:
  - 이 표는 테넌트 표가 아니므로 `workspace_id`가 없어요(`momo-db`의 `tenant_catalog_pg` 비테넌트 표 분류 목록에 근거와 함께 등록해요).
  - 역할별 최소 권한을 잠금 블록으로 고정하고, **신규 migration · `infra/rust/sql/bootstrap_roles.sql` · `infra/rust/sql/bootstrap_runtime_roles.sql` 세 곳에 똑같이 반영**해요:
    - `momo_relay` · `momo_worker` · `momo_notifier`: **`SELECT, INSERT, UPDATE`** 만 허용(`DELETE` · `TRUNCATE` 0; PostgreSQL `UPSERT` `ON CONFLICT DO UPDATE`와 감시 루프의 타 워커 박동 조회에 `SELECT`가 필요해요).
    - `momo_app`: **`SELECT`만** 허용(`INSERT` · `UPDATE` · `DELETE` · `TRUNCATE` 0).
    - 그 밖의 런타임 역할과 `PUBLIC`: 권한 0.
  - `relay`와 `webhook-sender`는 같은 `momo_relay` DB 역할을 공유하므로 두 프로세스의 `service` 행 구분(`relay` vs `webhook-sender`)은 앱 규약으로 지켜요. 행은 `service`마다 하나라서, `relay`를 둘 이상 띄우면 그 인스턴스들이 **한 행을 나눠 써요**(남는 위험 4). 심장 박동 표 도입 때문에 어떤 역할의 테넌트 표 쓰기 권한이나 `scheduled-message-lockdown`(`bootstrap_runtime_roles.sql:255-330`)도 넓어지지 않아요. 정확한 잠금 블록과 역할 시험은 구현 칸(S1)에서 독립 보안 검수를 받아요.

### D3. 지표 `GET /metrics`와 로그 JSON 선택지

- `GET /metrics`는 프로메테우스 텍스트 꼴로 내고, **운영자 상태 토큰**이 있어야 열려요. 공개/로컬 엣지 Caddyfile 4종(`infra/rust/Caddyfile` · `infra/rust/Caddyfile.local` · `infra/rust/Caddyfile.host-network` · `infra/railway/Caddyfile.railway`) 모두에서 SPA 폴백(`200 index.html`)에 기대지 않고 명시적 `handle /metrics* { respond 403 }`으로 차단하고 사설망 · 운영자 경로로만 긁어요.
- 워커마다 포트를 열지 않고 **api 한 곳**에서 내며, 워커 쪽 숫자는 심장 박동 표(D2)에서 읽어요.
- **딱지(라벨) 규칙**: 워크스페이스 id · 채널 id · 멤버 id · 주소 id · 사용자 입력 문자열을 딱지에 넣지 않아요. 허용되는 딱지는 닫힌 열거(`service`, `kind`, `format`, `result`, `reason`, `stage`, `route_group`, `status_class`, `version`)뿐이에요.
- 처음 지표 목록(처음 값):
  - `oort_service_up{service}`
  - `oort_outbox_pending{kind}`
  - `oort_outbox_oldest_pending_seconds{kind}`
  - `oort_webhook_deliveries_total{format,result}`
  - `oort_webhook_subscriptions_disabled_total{reason}`
  - `oort_signal_received_total{result}`
  - `oort_signal_runs_total{stage,result}`
  - `oort_signal_paused`
  - `oort_doorbell_rings_total{result}`
  - `oort_push_sent_total{result}`
  - `oort_agent_jobs_oldest_seconds`
  - `oort_http_requests_total{route_group,status_class}`
  - `oort_db_pool_in_use`
  - `oort_build_info{version}`
- **JSON 로그 선택지**: `LOG_FORMAT=json` 환경값 선택지를 더해요(기본값은 지금의 사람 읽기 꼴 유지). 기존의 비밀 가리기 규칙은 JSON 로그에서도 똑같이 적용돼요.
- 새 크레이트 의존성이 생기면 permissive 라이선스를 유지하고 `NOTICE` · 고지 묶음에 반영해요.

### D4. 시스템 경보 — 보내는 길과 흔들림 막기

- **지켜보는 길이 지켜보이는 길 위에 있으면 안 돼요.** 시스템 경보는 outbox 줄(`webhook_delivery`)을 타지 않고, **`momo-webhook-sender` 안의 독립 감시 루프가 바로** 운영자 경보 주소로 보내요.
  - sender를 고른 이유: 바깥 주소 검사 · 연결 고정 · 리디렉션 차단 · 어댑터(`oort` · `slack` · `discord`) · 봉인 복호가 이미 sender에 모여 있어, api에 바깥 HTTP를 늘리거나 새 BYPASSRLS 역할을 만들지 않아요.
  - **관측 경로 분리(권한 확장 0)**:
    - `relay` · `webhook-sender` · `notifier` · `agent-worker` 박동과 DB 마이그레이션 불일치는 감시 루프가 심장 박동 표와 DB에서 직접 읽어 `api`가 죽어 있어도 감지해요.
    - 예약 글(`system.scheduler.overdue`)과 파일 저장소(`system.storage.failing`)는 `scheduled-message-lockdown`(`bootstrap_runtime_roles.sql:255-330`)을 풀지 않고 `webhook-sender`에 저장소(`DriveArchive`) 자격을 주지도 않기 위해, 감시 루프가 **사설망으로 `api`의 `GET /v1/status`를 읽기 전용 운영자 상태 토큰으로 읽어** `api`(`momo_app`)가 집계한 `scheduler` · `storage` 상태를 소비해요.
  - 재시도는 2번까지예요.
- **운영자 경보 주소 · 설치 경보 감사 표와 인증 경계**:
  - 워크스페이스 구독과 따로 둔 설치 설정(환경값 또는 플랫폼 운영자 화면 `S12`)이에요. 보내는 꼴은 `oort` · `slack` · `discord` 가운데 고르고, [ADR-0233](0233-outbound-events-contract.md) D9의 호스트 검사 · 주소 봉인 저장(`OUTBOUND_WEBHOOK_MASTER_KEY` 또는 전용 마스터 키 AEAD 봉인) · 울림 막기 규칙을 그대로 써요.
  - `audit_log`는 `workspace_id NOT NULL`(`server/Migrations/001_init.sql:362`)이므로, `S12`의 DB 기반 경보 주소와 설치 경보 감사 줄(본문 · 주소 원문 0)은 **별도의 비테넌트 설치 표**에 저장하고 `tenant_catalog_pg` 분류 등록 + RLS `FORCE` + 운영자 전용 GUC 잠금(`039_provider_link` · `140_github_app` 규율)을 적용해요.
  - **쓰기 · 읽기 인증 분리**: `S12` 화면/API에서 경보 주소를 등록 · 수정 · 삭제 · 시험 보내기하는 쓰기 경로는 **`PLATFORM_ADMIN_EMAILS` 플랫폼 운영자 로그인 세션**으로만 열어요. 환경값의 **정적 운영자 상태 토큰(D1)은 읽기 전용(`GET /v1/status` · `GET /metrics`)** 이며 `S12` 쓰기 경로를 열지 못해요.
- **경보 목록(설치 경보 주소로 가는 것)**:

| 이벤트 | 올리는 때 |
|---|---|
| `system.relay.lagging` / `.recovered` | 화면으로 가는 줄이 정한 시간 넘게 밀려 2분 이어질 때 / 풀릴 때 |
| `system.webhook_sender.stalled` / `.recovered` | sender 박동이 끊기거나 대기가 기준을 넘어 2분 이어질 때 / 풀릴 때 |
| `system.push.failing` / `.recovered` | 푸시 실패가 기준을 넘어 2분 이어질 때 / 풀릴 때 |
| `system.agent_worker.stalled` / `.recovered` | 에이전트 일감이 정한 시간 넘게 기다려 2분 이어질 때 / 풀릴 때 |
| `system.scheduler.overdue` / `.recovered` | 예약 글이 제때 못 나가는 상태가 2분 이어질 때 / 풀릴 때 |
| `system.storage.failing` / `.recovered` | 파일 저장소에 못 닿는 상태가 2분 이어질 때 / 풀릴 때 |
| `system.database.migration_mismatch` / `.recovered` | 실행 중인 판과 DB 마이그레이션 수가 안 맞는 상태가 2분 이어질 때 / 풀릴 때(아래 증보) |

  - 참고: `system.signal.paused`는 설치 전체가 아니라 특정 워크스페이스의 신호 주소가 멈춘 사건이므로 이 경보 주소가 아니라 **그 워크스페이스의 구독과 담당 사람**에게 가요([ADR-0235](0235-signals-inbound-triage-auto-pr.md) D9).
- **흔들림 막기(anti-flap)**:
  - 이상 상태가 **2분** 동안 이어질 때만 경보를 올려요(순간적인 튐에는 보내지 않아요).
  - 한 번 보낸 경보는 정상으로 돌아올 때까지 다시 보내지 않아요(1회 발송).
  - 이상이 풀리면 `.recovered`를 1회 보내요.
- **sender 통째 중단 대비**: sender 자체가 죽으면 감시 루프도 멈춰 경보가 못 나가요. 그래서 **끌어가는 상태 주소(`GET /v1/status`, D1)가 정본**이고, 보조로 sender가 **N분마다 바깥 감시 주소(dead-man's switch)를 부르는 생존 신호**를 선택 설정으로 둬요(호스트는 HTTPS + 사설 주소 차단, 내용 없음).

---

## 하지 않는 것

- 워크스페이스 관리자에게 설치 전체 숫자 · 타 워크스페이스 상태 보이기.
- 워커 프로세스마다 별도 HTTP 포트 열기.
- 인증서 만료 · 디스크 용량 · 백업 신선도 감시(api가 볼 수 없는 호스트 영역이라 서버 안 `scripts/oort doctor` 몫으로 남겨요).
- 사용자가 임의의 경보 규칙 · 식을 직접 짜기.
- 시스템 경보를 워크스페이스 outbox 줄(`webhook_delivery`)에 섞어 넣기.
- 운영자 상태 토큰으로 상태 · 지표 밖의 일반 API나 쓰기 경로 열기.

---

## 불변식

1. 인증 없는 `GET /v1/status` 답에는 세 낱말(`ok` · `degraded` · `down`) 가운데 하나와 `checked_at`만 있어요. 판 번호 · 구성 요소 이름 · 숫자는 0이에요.
2. 운영자 상태 토큰으로 여는 `GET /v1/status`와 `GET /metrics`에도 워크스페이스 이름과 수 · 멤버 수 · 채널 이름 · 주소 원문 · 키/토큰 · 오류 글 원문 · 워크스페이스별 숫자가 0이에요.
3. 운영자 상태 토큰은 **읽기 전용**(`GET /v1/status` · `GET /metrics` 한정)이며 `S12` 경보 주소 쓰기나 일반 API를 열지 못해요. 기동 시 최소 32바이트 엔트로피 · 약한 값 · 기존 마스터 키 재사용을 거절하고, 잘못된 토큰은 `401` + IP별 호출 제한으로 거절해요.
4. 심장 박동 표의 DB 권한은 `momo_relay`/`momo_worker`/`momo_notifier` = `SELECT, INSERT, UPDATE`(DELETE/TRUNCATE 0), `momo_app` = `SELECT`만(쓰기 0)으로 고정하고, 어떤 역할의 테넌트 표 권한이나 `scheduled-message-lockdown`도 넓히지 않아요. `S12` 경보 주소 표와 설치 경보 발송 기록 표(`installation_alert_audit`)는 비테넌트 표(`tenant_catalog_pg` + RLS FORCE + 운영자 GUC)로 분리해요. 경보 주소 표의 쓰기는 `PLATFORM_ADMIN_EMAILS` 세션만 허용해요. 발송 기록 표의 쓰기는 sender가 붙는 DB 역할 `momo_relay`의 열 INSERT(`event` · `result`) 하나뿐이고, `momo_app`은 운영자 GUC(`app.installation_alert_admin`)가 켜졌을 때 SELECT만 해요. 발송 기록 표의 고치기 · 지우기 · 비우기는 어느 실행 역할에도 없어요(아래 「증보 — 설치 경보 발송 기록 표의 쓰는 역할」).
5. `GET /metrics`의 모든 지표 딱지에 워크스페이스 · 채널 · 멤버 · 주소 id가 0이에요. 공개/로컬 엣지 Caddyfile 4종 모두에서 `/metrics*`는 명시적 `403`으로 차단돼요.
6. 시스템 경보를 보내는 길은 지켜보이는 outbox 줄(`webhook_delivery`)에 기대지 않아요.
7. 이상 상태가 2분 미만으로 잠깐 튀었다 돌아오면 경보 발송 0건이고, 지속 이상 중에는 풀릴 때까지 같은 경보가 1건을 넘지 않아요.
8. 운영자 경보 주소는 HTTPS · 사설 주소 거절 · 리디렉션 차단을 통과하고, `slack` · `discord` 꼴은 봉인 저장되며 로그 · 응답 · 감사에 원문이 0이에요.

---

## 남는 위험

무엇이 남는지까지만 적어요.

1. **인증 없는 상태 한 줄의 상태 노출**: `GET /v1/status`가 인증 없이 `ok | degraded | down`을 답하므로, 설치가 지금 아픈지 여부는 외부에서도 알 수 있어요(owner가 고른 값). 판 번호 · 구성 요소 · 숫자를 빼고 응답을 캐시해 노출과 부하를 줄여요.
2. **sender 통째 중단 시 경보 침묵**: 감시 루프가 sender 안에 있어 sender 프로세스가 완전히 죽으면 밀어 주는 경보도 멈춰요. 끌어가는 `GET /v1/status`(90초 박동 만료 → `degraded`)와 선택적 생존 신호(dead-man's switch)로 보완해요.
3. **호스트 자원 감시 공백**: 디스크 · 인증서 만료 · 백업 실패는 api와 워커가 직접 보지 못하므로 서버 안 `oort doctor`와 호스트 감시를 함께 써야 해요.
4. **`relay` 여럿의 한 행 공유**: 박동 행이 `service`마다 하나라서 `relay`를 둘 이상 띄우면 한 행을 나눠 써요. 하나만 멈췄을 때 상태가 `ok`와 `down` 사이를 오갈 수 있어요. 지금 배포는 `relay` 하나예요.
5. **실시간 전달 서버 중단은 「밀림」으로만 보임**: Centrifugo가 죽어도 `relay`는 `down`이 아니라 `degraded`(`publish_failed` → `queue_lagging`)예요(D1). 공개 한 줄은 `degraded`이고, 운영자는 밀림 경보(D4)와 자세한 답의 대기 숫자로 알아봐요.
6. **꺼 둔 워커를 적지 않은 설치**: `OORT_STATUS_DISABLED_WORKERS`를 적지 않은 설치에서 쓰지 않는 워커(예: 푸시를 켜지 않은 설치의 `notifier`)의 옛 박동 행은 계속 `degraded`로 보여요.

---

## 되돌리기

- `GET /v1/status` · `GET /metrics` · 시스템 경보 감시 루프 · 생존 신호는 각각 설치 환경값 스위치로 끌 수 있어요(처음 값 꺼짐).
- 끄면 상태 주소 · 지표는 길이 없던 때처럼 `404`를 돌려주고, 감시 루프와 생존 신호는 바깥 요청을 0건으로 멈춰요.
- 심장 박동 표는 DB에 남아도 읽는 곳이 없어 무해하며, 기존 `/healthz` · `/health`와 모든 메시징 경로는 영향을 받지 않아요.

---

## 수용 기준 (되돌리면 빨개지는 것)

구현 칸(`S1` · `S2` · `S3` · `U5`)이 낼 시험이에요. 각 줄의 분기 · 가드를 되돌리면 해당 시험이 빨개져야 해요.

| # | 항목 | 되돌리면 빨개지는 것 |
|---|---|---|
| H1 | 인증 없는 `GET /v1/status` | 응답 JSON 키가 정확히 `status` · `checked_at` 둘뿐이고 값이 `ok \| degraded \| down` 중 하나예요. 판 번호 · 구성 요소 · 숫자 키를 하나라도 싣는 순간 빨강. |
| H2 | 잘못된 운영자 토큰 · 품질 검사 · 권한 분리 | 틀린 토큰은 `401` + IP별 호출 제한(공개 200으로 내려가면 빨강). 기동 시 32바이트 미만 · 약한 문자열 · 기존 마스터 키와 같은 상태 토큰은 기동 실패(통과하면 빨강). 유효한 운영자 상태 토큰으로 일반 워크스페이스 REST · 쓰기 라우트 · `S12` 경보 주소 쓰기를 부르면 모두 거절(열리면 빨강). 워크스페이스 관리자 세션으로 자세한 `/v1/status` · `/metrics` · `S12`를 부르면 거절(열리면 빨강). |
| H3 | 자세한 답과 지표의 정보 비노출 | 합성 워크스페이스 이름 · 채널 이름 · 멤버 id · 주소 · 시크릿 · 예외 원문을 넣고 `/v1/status`(토큰) · `/metrics` 응답에서 마커 검색 0건(하나라도 나오면 빨강). |
| H4 | 심장 박동 90초 만료 판정 · 드레인 정체 · 꺼 둔 워커 | `relay` 박동을 91초 전으로 두면 `down`, `webhook-sender` 박동을 91초 전으로 두면 `degraded`, 모두 90초 안이고 `relay` 드레인 진척이 300초 안이면 `ok`. 90초 경계 분기를 빼면 빨강. `relay` 박동은 새롭지만 드레인 진척이 300초를 넘거나 없으면 `relay` `down`(`drain_stalled`) · 전체 `down`(드레인 판정을 빼면 빨강). `OORT_STATUS_DISABLED_WORKERS`에 적은 워커는 옛 `down` 행이 있어도 · 행이 없어도 `inactive`이고 전체는 `ok`, 적지 않은 같은 행은 `degraded`(제외 분기를 빼면 빨강). `relay`를 목록에 넣으면 기동 거부. |
| H5 | 심장 박동 표 · 설치 경보 표 DB 권한 잠금 | 실제 PostgreSQL 런타임 역할 시험에서 `momo_app`의 심장 박동 표 INSERT/UPDATE/DELETE 거절, `momo_relay`/`momo_worker`/`momo_notifier`의 DELETE/TRUNCATE 거절과 `scheduled_message` 잠금 유지, 워커 역할의 테넌트 표 추가 쓰기 권한 0, 심장 박동 표 · `S12` 경보 주소 표 · 설치 경보 감사 표의 `tenant_catalog_pg` 비테넌트 분류 및 3개 SQL 파일(migration · `bootstrap_roles.sql` · `bootstrap_runtime_roles.sql`) 잠금 블록 일치 통과. 잠금 블록을 빼면 빨강. |
| H6 | `/metrics` 공개 엣지 차단과 딱지 고정 | 공개/로컬 엣지(`Caddyfile` 4종, `test_public_edge.sh`) 계약 시험에서 `/metrics` 및 `/metrics/…` 외부 접근 명시적 `403` 차단(열리거나 SPA 200으로 떨어지면 빨강). 프로메테우스 출력의 모든 지표에서 허용 목록 밖 딱지(특히 `workspace_id` · `channel_id` · `member_id` · `url`)가 나오면 빨강. |
| H7 | 경보의 outbox 독립과 흔들림 막기 | `webhook_delivery` outbox가 막혀 있거나 행이 쌓여 있어도 감시 루프가 경보를 발송하고 outbox에 새 `webhook_delivery` 행을 0건 추가(outbox를 타면 빨강). 119초 만에 회복한 이상은 경보 0건, 120초 넘긴 이상은 풀릴 때까지 정확히 1건, 회복 시 `.recovered` 정확히 1건(지속 시간 · 중복 억제 분기를 빼면 빨강). |
| H8 | 스위치 끄기 · 경보 주소 보안 | 각 스위치를 끄면 `/v1/status` · `/metrics`가 `404`, 경보 발송 0건(스위치 분기를 빼면 빨강). 사설 주소 · HTTP · 리디렉션 경보 주소는 저장과 발송 모두 거절(가드를 빼면 빨강). |

---

## owner 결정 (2026-12-10)

owner가 2026-12-10에 정한 값만 적어요. planner 제안과 섞지 않아요.

| # | 주제 | owner 결정 |
|---|---|---|
| O1 | 범위 | 상태 진단 고리와 범용 이벤트 구독 두 줄기를 함께 진행해요. |
| O2 | 상태 주소 공개 범위 | 인증 없는 상태 주소는 정상(`ok`) / 일부 장애(`degraded`) / 중단(`down`) 한 줄과 시각만 답하고, 자세한 내용은 운영자 토큰으로만 열어요. |
| O3 | 경보 보내는 꼴 | Slack과 Discord 둘 다 고유 꼴을 지원해요([ADR-0233](0233-outbound-events-contract.md)와 공유). |

---

## planner가 정한 것 (처음 값 · 세부 규칙)

owner 결정 밖에서 planner가 제안 · 정리한 처음 값과 세부 규칙이에요.

| # | 항목 | 처음 값 · 세부 규칙 |
|---|---|---|
| P1 | 상태 주소 경로와 캐시 | `GET /v1/status`, 인증 없는 답 5초 메모리 캐시, 틀린 운영자 토큰은 `401`. |
| P2 | 박동 만료 기준 | 워커 심장 박동 표 도입, 마지막 박동 90초 초과 시 `down`. |
| P3 | 지표 경로와 초기 지표 14종 | `GET /metrics`(운영자 토큰, 공개 엣지 미노출), 고정 라벨만 허용, `LOG_FORMAT=json` 선택지. |
| P4 | 경보 루프 배치와 흔들림 막기 | `momo-webhook-sender` 안 독립 감시 루프(outbox 미경유), 2분 지속 후 1회 발송 + 회복 시 `.recovered` 1회, 재시도 2회, 선택적 생존 신호(dead-man's switch). |
| P5 | 처음 스위치 상태 | 상태 주소 · 지표 · 경보 · 생존 신호 모두 환경값 기본 꺼짐(`false`). |
| P6 | `relay` 드레인 정체 기준(채택 때 구현에 맞춤) | 드레인 한 바퀴 뒤 300초 초과(또는 표지 없음) 시 `relay` `down`(`drain_stalled`), 경계 300초는 정상. Centrifugo 중단은 `down`으로 올리지 않음. |
| P7 | 꺼 둔 워커 설정(채택 때 구현에 맞춤) | api 환경값 `OORT_STATUS_DISABLED_WORKERS`(`webhook-sender` · `notifier` · `agent-worker`), `relay` · 모르는 이름은 기동 거부. |
| P8 | 최근 실패 수의 뜻(채택 때 구현에 맞춤) | 기다리는 줄 가운데 다시 시도 중인 줄 수(`attempts > 0`), 포기한 줄은 세지 않음, 통계 질의마다 2초 시간 제한. |

---

## 미확인

- **심장 박동 표의 DB 역할 권한 꼴**: `momo_relay` · `momo_notifier` · `momo_worker` · `momo_app` 각각의 정확한 `GRANT`와 `tenant_catalog_pg` 분류 등록은 설계만 했고 실제 PostgreSQL에서 검증하지 않았어요(`runtime-unverified`, S1에서 닫아요).
- **`oort doctor`의 호스트 감시 범위**: 인증서 만료 · 디스크 · 백업 점검이 지금 `oort doctor` 어디까지 들어 있는지는 이 문서 작성 때 전체 줄을 읽지 않았어요.
- **모든 숫자(5초 캐시 · 90초 박동 · 300초 드레인 정체 · 2초 통계 질의 제한 · 2분 지속 · 재시도 2회)**: 실측 전 처음 값이에요.
- **서버 실행 및 운영 서버 설정**: 서버를 띄우거나 운영 서버에 붙어 보지 않았어요(`runtime-unverified`).

---

## 채택 때 구현과 맞춘 것 (2026-12-11, `#6821`)

채택하며 구현 칸 `#6713`(PR `#6775`, 검수 후속 커밋 `97416f9ed`)이 정한 뜻을 조항에 옮겨 적었어요. 새 결정은 없어요. 그 PR이 아직 `track/engine`에 없어 근거 줄은 그 커밋 기준이에요(파일 이름 · 줄 번호는 착륙 때 바뀔 수 있어요).

| 조항 | 맞춘 뜻 | 근거(`97416f9ed`) |
|---|---|---|
| D1 `down` | `relay` 드레인 정체 300초(또는 표지 없음) → `relay` `down` · 전체 `down`, 경계 300초는 정상 | `server-rust/crates/momo-db/src/heartbeat.rs:25-29` · `server-rust/bins/momo-server/src/routes/status.rs:358-366,408-411,535-543` |
| D1 `degraded` | 실시간 전달 서버가 죽어도 드레인 한 바퀴는 끝나(보내지 못한 줄은 다시 대기로) `relay`는 밀림(`publish_failed` → `queue_lagging`)으로 보임 | `server-rust/bins/momo-relay/src/lib.rs:119-160`(보내기 실패는 다시 대기로 돌리고 한 바퀴는 `Ok`) · `:187`(`Ok`마다 표지) · `:409-425`(박동의 까닭 값) · `server-rust/crates/momo-db/src/heartbeat.rs:155-177`(밀림이면 `queue_lagging`, 아니고 다시 시도 줄이 있으면 `publish_failed`) |
| D1 까닭 값 | 닫힌 까닭 값에 `drain_stalled` | `server-rust/bins/momo-server/src/routes/status.rs:84-104` · `docs/api/openapi.yaml`의 `StatusErrorCode` |
| D1 최근 실패 수 | 기다리는 줄 가운데 다시 시도 중인 줄 수(`attempts > 0`), 통계 질의 2초 제한 | `server-rust/crates/momo-outbox/src/stats.rs:14-31` |
| D1 구성 요소 `inactive` | 꺼 둔 워커 · 기본으로 돌지 않는 워커는 `inactive`, 장애로 세지 않음 | `server-rust/bins/momo-server/src/routes/status.rs:288-300,345-356` |
| D2 드레인 진척 시각 열 | 박동 표의 `last_drain_progress_at`, DB 시계 기준 저장 · 읽기 | `server-rust/crates/momo-db/src/heartbeat.rs:212-230,276-330` · 그 PR의 박동 표 migration |
| D2 꺼 둔 워커 설정 | `OORT_STATUS_DISABLED_WORKERS`, `relay` · 모르는 이름은 기동 거부 | `server-rust/bins/momo-server/src/config.rs:3218-3250` · `infra/rust/README.md`의 같은 이름 줄 |
| D1 HTTP 상태 코드(`#6833`에서 더함) | 전체 `down` → `503`, `ok` · `degraded` → `200`, 인증 없는 답과 자세한 답이 같은 규칙 | `server-rust/bins/momo-server/src/routes/status.rs:65-70,741,756` |
| 남는 위험 4 | `relay` 여럿이면 한 행을 나눠 씀 | 박동 행이 `service`마다 하나(`heartbeat.rs`의 upsert) |

## 증보 — 경보 관측 범위 (Accepted · owner 승인 2026-12-13 · #7068)

- 상태: Accepted (owner 승인 2026-12-13 09:53 — 경보 증보 물음 Q1 「전부 추천대로 진행해줘」). 새 공개 이벤트(`system.database.recovered` — 표의 다른 줄과 같이 마지막 마디를 `recovered`로 바꾼 이름)가 늘어나서 [ADR-0100](0100-decision-governance.md)에 따라 승인을 받았다.
- 같은 날 owner 결정(경보 증보 물음 Q2): `system.scheduler.overdue` · `system.storage.failing`에도 풀림 1회(`system.scheduler.recovered` · `system.storage.recovered`)를 둬서 모든 경보가 열림/풀림 짝이 되게 한다. 위 표의 두 줄과 보내는 코드는 후속 칸(#7146)에서 함께 고친다.

- 감시 루프는 `relay` · `webhook-sender` · `notifier` · `agent-worker` 넷 모두 박동 행이 없거나 90초 넘게 낡으면 「이상」으로 세요. 단, 설치가 꺼 둔 워커(`OORT_STATUS_DISABLED_WORKERS`, 예: 푸시를 켜지 않아 `notifier`가 없는 설치)는 api 상태 응답과 같이 빼요. `relay`가 통째로 죽어도 `system.relay.lagging`이 나가요.
- `system.database.migration_mismatch`도 2분 이어질 때만 보내고 풀리면 `.recovered`를 1회 보내요(판을 올릴 때 DB가 먼저 앞서는 동안 배포마다 경보가 나가지 않게). 실행판의 migration 수는 실행판 이미지의 migration 폴더(`/opt/momo/migrations`)에서 세요.

## 증보 — 설치 경보 발송 기록 표의 쓰는 역할 (Accepted · owner 승인 2026-12-13 · #7118)

- 상태: Accepted (owner 승인 2026-12-13 09:53 — 보안 경계 물음 Q6 「전부 추천대로 진행해줘」). 불변식 4를 고쳐 적는 보안 경계 · DB 계약 변경이라 [ADR-0100](0100-decision-governance.md)에 따라 승인을 받았어요. 이 Accepted가 구현 PR의 머지 조건이에요.

**무엇을 고쳤나.** 불변식 4의 둘째 문장이에요.

| | 전 | 후 |
|---|---|---|
| 경보 주소 표 쓰기 | `PLATFORM_ADMIN_EMAILS` 세션만 | 그대로 |
| 설치 경보 감사 표(발송 기록 표) 쓰기 | `PLATFORM_ADMIN_EMAILS` 세션만 | sender가 붙는 `momo_relay` 역할의 열 INSERT(`event` · `result`)만. 사람 세션은 쓰지 않아요 |
| 발송 기록 표 읽기 | 정하지 않음 | `momo_app`이 운영자 GUC(`app.installation_alert_admin` = `on`) 아래에서만 SELECT |

**왜.** 발송 기록은 사람이 아니라 sender 안의 감시 루프(D4)가 경보를 보낼 때마다 남겨요. 그 자리에는 운영자 로그인 세션이 없어서, 옛 문장대로면 기록을 남길 수 없어요. 워크스페이스 감사 표(`audit_log`)는 `workspace_id`가 필수라(`server/Migrations/001_init.sql`) 설치 단위 기록을 담지 못해요. D4가 정한 「별도의 비테넌트 설치 표」가 이 표예요.

**표의 꼴.** 칸은 넷이에요 — `id` · `event` · `result` · `recorded_at`.
- `event`는 CHECK에 적힌 닫힌 이름만, `result`는 `sent` · `failed`만 받아요. 그 밖의 글은 거절해요. 경보 이름이 늘면 CHECK도 새 migration으로 함께 넓혀요.
- 이름은 D4 경보 표의 11개에 풀림 셋을 더한 14개예요 — `system.scheduler.recovered` · `system.storage.recovered`(owner 2026-12-13 경보 증보 Q2 「예약 글 · 저장소에도 풀림」), `system.database.recovered`(DB 판 불일치의 풀림, Accepted). 풀림 이름은 표의 꼴(구성 요소 + `.recovered`)을 따라요. 이 셋을 보내는 루프는 경보 칸이 붙여요.
- `id`와 `recorded_at`은 기본값이에요(DB 시계). 쓰는 쪽이 지정하지 못해요.
- 워크스페이스 · 채널 · 멤버 id, 경보 주소, 보낸 내용, 비밀 · 토큰, 오류 원문을 담을 칸이 없어요.

**권한.** 같은 글의 잠금 블록 `installation-alert-audit-lockdown`이 migration(`server/Migrations/*_installation_alert_audit.sql`) · `infra/rust/sql/bootstrap_roles.sql` · `infra/rust/sql/bootstrap_runtime_roles.sql` 세 곳에 있어요.
- `momo_relay`: 열 INSERT(`event`, `result`)뿐이에요. 읽기 · 고치기 · 지우기 · 비우기는 없어요(그래서 `RETURNING`도 쓰지 않아요).
- `momo_app`: SELECT뿐이에요. 표에 FORCE된 읽기 정책이 운영자 GUC가 켜진 거래에서만 줄을 보여 줘요. 쓰기 정책이 없어서 RLS를 받는 역할은 줄을 쓰지 못해요.
- 그 밖의 실행 역할(`momo_worker` · `momo_notifier` · `momo_platform_admin` · `momo_helper_read` · `momo_memory`)과 PUBLIC: 0이에요. 블록이 적용 때 열마다 권한을 다시 재고, 어긋나거나 어느 역할이든 DELETE · TRUNCATE · TRIGGER를 가지면 적용이 실패해요.
- 새 BYPASSRLS 역할 · 새 정의자 함수는 0이고, 이 migration은 다른 표 · 역할 · 기본 권한을 바꾸지 않아요.

**정직한 한계.**
- DB가 가르는 단위는 역할이에요. `momo_relay`는 relay 프로세스와 sender가 함께 붙는 역할이라(`infra/rust/README.md`의 `WEBHOOK_SENDER_DATABASE_URL` 폴백) relay도 이 두 칸을 넣을 수는 있어요. 기록 함수(`momo_db::alert_audit::record_installation_alert`)를 부르는 곳은 sender뿐이고, 넣을 수 있는 값은 닫힌 낱말뿐이에요.
- 읽는 길(API · `S12` 화면)은 아직 없어요. 지금 있는 것은 GUC에 묶인 읽기 정책뿐이에요. 읽는 길을 여는 칸은 `PLATFORM_ADMIN_EMAILS` 세션 판정 뒤에서만 GUC를 켜야 해요(이 증보는 길을 열지 않아요).

**보관 기간 — 정하지 않았어요.** 지우는 길이 없어요. 어느 실행 역할에도 DELETE · TRUNCATE가 없고 잠금 블록이 그것을 확인해요. 줄은 경보를 보낼 때마다 늘어서 시간이 지나면 표가 자라요. 보관 기간을 정하면 지우는 역할과 길을 새로 정하는 증보가 필요해요.

**되돌리면 빨개지는 시험.**

| 시험 | 지키는 것 | 도는 곳 |
|---|---|---|
| `server-rust/bins/momo-webhook-sender/tests/installation_alert_audit_pg.rs` `only_the_sender_records_a_send_and_only_the_operator_reads_it` | `momo_relay`만 두 칸을 넣고, 읽기 · 고치기 · 지우기 · 비우기 · `id`/`recorded_at` 지정은 `42501`. `momo_worker` · `momo_notifier`의 기록은 거절. `momo_app`은 어떤 GUC로도 쓰지 못하고, 운영자 GUC가 켜졌을 때만 줄을 봄 | 격리 PG(`#[ignore]`) |
| 같은 파일 `a_send_is_told_apart_by_event_result_and_time_only` | 칸이 정확히 넷(`id` · `event` · `result` · `recorded_at`). 닫힌 이름 × 결과는 모두 기록되고, 주소 · 토큰 같은 글은 `23514`로 거절, 표 어디에도 그런 글 0 | 격리 PG(`#[ignore]`) |
| 같은 파일 `the_migration_touches_no_other_table_or_role` | migration의 GRANT가 이 표 둘뿐이고 역할 · 정의자 · 기본 권한 낱말이 없음 | PR CI(DB 없음) |
| `server-rust/bins/momo-notifier/tests/prod_role_conformance_pg.rs` `the_other_runtime_roles_reach_every_table_the_migrations_created` | `lockdown_tables.d/installation-alert-audit-lockdown.txt`의 권한 꼴(`momo_app` SELECT, `momo_relay` 열 INSERT)이 실제 DB와 같음 | 격리 PG(`#[ignore]`) |
| 같은 파일 `all_lockdown_blocks_match_between_role_files_and_latest_migration` | 세 곳의 잠금 블록 글자가 같음 | PR CI(DB 없음) |
| `server-rust/crates/momo-db/tests/tenant_catalog_pg.rs` `the_real_database_has_no_unclassified_non_tenant_table` · `the_real_database_non_tenant_policies_are_unchanged_since_review`(목록 `NON_TENANT_TABLES` · 핀 `NON_TENANT_POLICY_PINS`) | 표가 비테넌트로 분류되고 읽기 정책이 핀과 같음 | 격리 PG(`#[ignore]`) |

격리 PG 시험은 PR CI의 기본 묶음에서 돌지 않아요. 착륙 전 통합자의 이 머리 실행 결과를 PR에 적거나, 착륙 뒤 야간 보안 묶음(무시된 PG 시험 전부)의 초록을 승격 전에 확인해요.
