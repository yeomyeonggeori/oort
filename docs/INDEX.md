# oort — 문서 지도 (INDEX)

> **전 문서 단일 색인.** 처음 들어온 사람·도구·워커 레인(`docs/planning/PIPELINE.md` §1)이 "무엇이 어디에 있고 무엇이 정본인가"를 한 눈에 잡는다.
> 경로는 모두 **리포 루트 기준 상대경로**. GitHub: `yeomyeonggeori/oort`.
> **정본 우선순위(충돌 시):** `AGENTS.md`(운영 계약) > `docs/planning/ROADMAP.md`(마일스톤) > 그 외. 스키마는 `schema_v0.sql`(이동·수정 금지)이 항상 정본.
> 표기: `(검증됨)`=1차 출처 교차확인 · `(추정)`=설계/일정 판단 · **법무 텍스트는 법률 자문 아님.**
> 목록 근거: ADR-0183 D1.

---

## 0. 지금 무엇으로 짓는가 (스택 한 눈)

| 층 | 정본 |
|---|---|
| 서버 | **`server-rust/`** Rust/Axum(ADR-0145) — `bins/{momo-server,momo-relay,momo-agent-worker,momo-notifier,momo-migrate}` + `crates/momo-*` |
| DDL | **`server/Migrations/*.sql`**(정본, Rust 이미지가 싣는다) + `schema_v0.sql`(무접촉) |
| 제품 표면 | **`clients/web`**(React/Vite) · `clients/desktop`(Tauri 2) · `clients/mobile`(RN) |
| 공유 코어 | **`packages/momo-core`**(TS, `@momo/core`) |
| 기동/배포 | [`docs/SELF_HOST.md`](SELF_HOST.md) · [`infra/rust/`](../infra/rust/)(셀프호스트 compose·Caddy·pgBackRest) · [`scripts/oort`](../scripts/oort) |
| 에이전트 접속 | Rust Agent Port/MCP(ADR-0162) · [`adapters/prime`](../adapters/prime/) · [`adapters/hermes`](../adapters/hermes/) |

공용 운영 계약은 [`AGENTS.md`](../AGENTS.md), 현행 빌드·검증 명령은 [개발 검증](runbooks/development-validation.md).

---

## 1. 루트 정본

| 파일 | 역할 |
|---|---|
| [`README.md`](../README.md) | 제품 1줄 + 불변식 + 셀프호스트 진입 |
| [`AGENTS.md`](../AGENTS.md) | 두 하네스의 공용 운영 계약·필수 검증·권한 경계 |
| [`CLAUDE.md`](../CLAUDE.md) | Claude Code의 공용 AGENTS import 진입점 |
| [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`docs/CONTRIBUTING.ko.md`](CONTRIBUTING.ko.md) | 기여 정본(DCO·라이선스 게이트) |
| [`SECURITY.md`](../SECURITY.md) | 취약점 신고. 한국어 [`docs/security/README.ko.md`](security/README.ko.md) |
| [`LICENSE`](../LICENSE) · [`NOTICE`](../NOTICE) | Apache-2.0 · 귀속 |
| [`CHANGELOG.md`](../CHANGELOG.md) | Keep a Changelog |
| [`docs/planning/ROADMAP.md`](planning/ROADMAP.md) | 릴리스 계획 — 상단 **축**이 현행 |
| [`docs/planning/BUILD_TICKETS.md`](planning/BUILD_TICKETS.md) | 수용기준 등급 + 살아 있는 축의 티켓 계약 |
| [`schema_v0.sql`](../schema_v0.sql) | 정본 스키마 — 이동/수정 금지 |
| [`docs/design-system/DESIGN.md`](design-system/DESIGN.md) | 디자인 시스템 미러 |
| [`llms.txt`](../llms.txt) | 그록봇 진입 stub |
| [`Makefile`](../Makefile) | `build`/`test` = 현행 스택, `up`/`down`/`migrate` = compose |

---

## 2. 셀프호스팅

| 문서 | 역할 |
|---|---|
| [`docs/SELF_HOST.md`](SELF_HOST.md) · [`SELF_HOST.ko.md`](SELF_HOST.ko.md) | **첫 기동 정본**(clone → env → 로그인). 공개 오리진·`CENT_PROXY_SECRET` 회전도 여기 |
| [`docs/SELF_HOST_FIRST_DAY.md`](SELF_HOST_FIRST_DAY.md) · [`SELF_HOST_FIRST_DAY.ko.md`](SELF_HOST_FIRST_DAY.ko.md) | 오퍼레이터 첫 하루(초대·합류·AI 연결·첫 멘션) |
| [`docs/SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) · [`SELF_HOST_AGENT.ko.md`](SELF_HOST_AGENT.ko.md) | 그록봇 3계층 플레이북 |
| [`docs/RELEASING.md`](RELEASING.md) | 서버/이미지 `v0.x` 발행 |
| [`docs/NEXT_CHANNEL.md`](NEXT_CHANNEL.md) | Tauri next 자동 업데이트 채널 |
| [`infra/rust/README.md`](../infra/rust/README.md) | 이미지+compose 심화 |
| [`docs/runbooks/pgbackrest-pitr.md`](runbooks/pgbackrest-pitr.md) | pgBackRest PITR 폐곡선 |
| [`docs/runbooks/selfhost-pg-dump-restore.md`](runbooks/selfhost-pg-dump-restore.md) | 셀프호스터 `pg_dump` 백업·복원 |
| [`docs/runbooks/coding-tool-work-progress.md`](runbooks/coding-tool-work-progress.md) | 코딩 도구가 업무에 진행을 남기게 하기 — 연결 · 저장소마다 한 줄 설치 · 남기는 때 |
| [`docs/runbooks/local-resource-reclaim.md`](runbooks/local-resource-reclaim.md) | 로컬 리소스 회수 |
| [`docs/runbooks/account-removal-device-data.md`](runbooks/account-removal-device-data.md) | 계정 제거 뒤 이 기기에 지워지는 것 · 남는 것(웹 · 데스크탑) |
| [`docs/runbooks/cubesandbox-host-install.md`](runbooks/cubesandbox-host-install.md) | CubeSandbox 호스트 설치 |
| [`docs/runbooks/t3-unsettled-usage-repair.md`](runbooks/t3-unsettled-usage-repair.md) | T3 unsettled usage 수리 |
| [`docs/runbooks/internal-alpha-onboarding.md`](runbooks/internal-alpha-onboarding.md) | 내부 알파 온보딩 런북 |
| [`docs/runbooks/ios-testflight.md`](runbooks/ios-testflight.md) | iOS(RN) TestFlight 내부 배포 — 아카이브·검사·업로드·1인 그룹·APNs production |
| [`docs/runbooks/team-ai-listen.md`](runbooks/team-ai-listen.md) | 부르지 않은 말을 읽고 답할지 정하기 — 켜기 전에 재기 · 켜고 끄기 · 하루에 몇 번 묻고 말했는지 세기 |
| [`docs/runbooks/qa-thread-progress-updates.md`](runbooks/qa-thread-progress-updates.md) | QA 원래 스레드 진척·예상 시안·기기별 반영 안내 운영 절차 및 격리 모의 검증 (`#7510`) |
| [`docs/onboarding-deeplink.md`](onboarding-deeplink.md) | `oort://join` 딥링크 |

---

## 3. 에이전트 연동

| 문서 | 역할 |
|---|---|
| [`docs/SELF_HOST_AGENT.md`](SELF_HOST_AGENT.md) | 그록봇 셀프호스트 플레이북 |
| [ADR-0228 · 실행 자리와 모델 이용권](adr/0228-agent-execution-model-access-and-vault.md) | 에이전트의 실행 자리·비용 주체·서버 안 금고의 권한과 회수 (Accepted, 2026-12-03) |
| [`docs/external-agent-provider/README.md`](external-agent-provider/README.md) | 외부 에이전트 런타임 smoke 계약 |
| [`docs/PUSH_RELAY_RUNBOOK.md`](PUSH_RELAY_RUNBOOK.md) | PushRelay 계약(env·서명·id-only). Rust 이식 중(#1255) |
| [`docs/INBOUND_MCP.md`](INBOUND_MCP.md) | Inbound MCP v0 skeleton |
| [`docs/GWS_INTERNAL_CONSENT_RUNBOOK.md`](GWS_INTERNAL_CONSENT_RUNBOOK.md) | GWS Internal OAuth consent 런북 |
| [ADR-0113 증보 4](adr/0113-connector-credential-plugin-boundary.md#agent-app-permission) · [ADR-0211 증보 1](adr/0211-personal-app-token-vault.md#personal-app-lifecycle) | 에이전트별 앱 허용·끊기와 개인 토큰의 보관·갱신·회수 (Accepted, 2026-12-03) |
| [ADR-0135 증보](adr/0135-provider-cascade-quota-probe.md#model-key-selection) · [ADR-0147 증보](adr/0147-chat-agent-oauth-provider.md#model-key-accounting) | 모델 키를 고르는 차례와 전환 사유, 팀 키의 한도 방식(자유롭게 · 사람별 한도)·키별 예약·팀 비용 장부 (Accepted 2026-12-03) |

---

## 4. 기획

| 문서 | 역할 |
|---|---|
| [`docs/planning/README.md`](planning/README.md) | 기획 레이어 운영 정본 |
| [`docs/planning/PIPELINE.md`](planning/PIPELINE.md) | 레인·모델·도구·병렬 판단·워크트리 경로의 유일 정본 |
| [`docs/TRACKS.md`](TRACKS.md) | UXUI/엔진 트랙 파이프라인 |
| [`docs/adr/`](adr/) | 결정 정본(전량 보존). 색인은 디렉터리 |
| [메신저 지도 (ADR-0230, Accepted(2026-12-03))](adr/0230-messenger-map.md) | 에이전트가 명령·설정·도구 권한·화면 이름을 찾아 읽는 범위 |
| [ADR-0231 파일 묶음](adr/0231-file-collections-and-confidential-channels.md) | 채널 묶음·공간 보관함, 기밀 채널과 에이전트의 정리 (Accepted, 2026-12-03). 증보 #6249 공간 보관함에 팀 자료 가져오기 (Accepted, 2026-12-05) |
| [ADR-0232 받아쓰기와 음성 명령](adr/0232-dictation-and-voice-commands.md) | 팀 음성 연결과 본인 동의, 통화 뒤 내 메모와 도우미 답 다시 듣기 (Accepted, 2026-12-03 · 증보 1 2026-12-28) |
| [ADR-0233 나가는 이벤트 계약](adr/0233-outbound-events-contract.md) | 봉투 v1 · 이벤트 목록 · 워크스페이스/채널 구독 범위 · 전달 · Slack/Discord 고유 어댑터 (Accepted, 2026-12-11, `#6709` · 채택 `#6821`) |
| [ADR-0234 설치 상태와 경보](adr/0234-installation-health-metrics-alerts.md) | 상태 주소(`/v1/status`) · 워커 심장 박동 표 · 지표(`/metrics`) · outbox 독립 시스템 경보 (Accepted, 2026-12-11, `#6709` · 채택 `#6821`) |
| [ADR-0235 신호와 자동 실행](adr/0235-signals-inbound-triage-auto-pr.md) | 들어온 신호 꼴 · 주소 설정 · 모르는 JSON · 에이전트 일감 · 믿지 않는 입력 · 서버 가지/PR 문 (Accepted, 2026-12-11, `#6709` · 채택 `#6821`) |
| [ADR-0237 폰으로 데스크탑 로그인 승인](adr/0237-phone-approves-desktop-login.md) | 남이 보낸 QR을 찍게 하는 속임수 표 · 숫자 치기 · 가까움을 못 재면 거절 · 얼굴과 지문 서명 · 모르는 서버 주소 받기 (Accepted, 2026-12-22, `#8156` — 처음 값은 꺼짐) |
| [ADR-0236 프로젝트와 흐름](adr/0236-projects-and-work-flow.md) | 업무의 주인(프로젝트나 채널 하나) · 단계와 맡는 쪽 · 넘김 쪽지 · 사람의 확인 · 우선순위 · 연결을 프로젝트로 좁히기 (Accepted, 2026-12-22, `#8111` — 독립 보안 검수 뒤 구현 시작). 증보 `#8135` 「표시만」 프로젝트 (Accepted, 2026-12-22) |
| [ADR-0243 눌러서 여는 초대](adr/0243-invite-page-card-and-qr.md) | 주소는 `/join?code=` 하나 · 서버가 그리는 한 장과 모든 초대가 같은 카드 · 못 쓰는 초대는 까닭을 말하지 않는 한 장 · 관리자로 들어오는 초대는 소유자만, 한 명 · 7일 · 글의 사본과 에이전트가 읽는 글에는 코드가 없게 (**Accepted**, 2026-12-25, `#4253`) |
| [ADR-0245 여럿이 한꺼번에 시켜도 기다리게 하지 않기](adr/0245-many-asks-at-once.md) | 에이전트끼리 막지 않는 자리 · 결과와 닫기를 한 tx로 · 「앞에 N건」은 부탁한 본인에게만 · 짧은 답 먼저, 사람마다 공평하게, 거절 대신 줄 · 한가할 때 읽기만 여러 갈래로 (**Accepted**, 2026-12-24, `#8097`) |
| [ADR-0246 폰에서 내 맥의 터미널을 보고 쓰기](adr/0246-phone-terminal-on-my-mac.md) | 맥 앞에서 직접 이은 내 폰 하나만, Tailscale로 두 기기가 바로 · 팀 서버는 화면과 글자를 모름 · 처음엔 꺼짐, 얼굴로 열고 쉬면 닫힘 · 받아들인 위험 다섯과 함께 알아 둘 것 넷 · 물음 알림은 상태만 (**Accepted**, 2026-12-27, `#8091` — 구현 전). 증보 [0146](adr/0146-agent-action-provenance-signing.md#terminal-pair) · [0190](adr/0190-local-terminal-lane.md#paired-phone) · [0227](adr/0227-multi-workspace-account-set.md#paired-phone) |
| [ADR-0248 대화 옆의 브라우저](adr/0248-browser-beside-the-talk.md) | 평소 쓰는 내 크롬의 새 탭 하나를 대화 옆 판에 · 에이전트가 찾고 채우고, 로그인 · 결제 · 예약 확정은 늘 사람이 · 처음 가는 곳은 한 번 물음 · 판은 부른 사람의 맥에만 (**Proposed**, 2026-12-30, `#8093` — 구현 전) |
| [ADR-0241 신고 · 차단 · 처리함](adr/0241-report-block-and-moderation.md) | 신고한 글의 사본은 얽히지 않은 관리자만, 30일(길어도 180일) · 신고한 사람은 드러나지 않게 · 차단하면 1:1이 잠기고 글은 흐리게 · 글을 지우면 베껴 둔 말도 함께 · 금칙어는 보내기 전에 알려 주기 (**Accepted**, 2026-12-24, `#8175`) |
| [ADR-0240 앱 아이콘 만들기와 그림을 그릴 수 있다는 신호](adr/0240-app-icon-making-and-drawing-signal.md) | 실제로 그려 준 뒤에만 「할 수 있어요」 · 넘긴 그림이 같은 대화의 카드로 · 바꾸기는 그 맥 안에서만 (**Accepted**, 2026-12-23, `#8158`) |
| [ADR-0238 앱이 꺼진 수와 쓴 횟수](adr/0238-app-run-and-crash-counts.md) | 로그인한 서버로만 가는 하루치 셈 · 보내는 칸의 닫힌 목록 · 끄기 · 스토어 표시 (**Accepted**, 2026-12-22, `#8174`) |
| [ADR-0239 폰 첫 화면의 마지막 글과 내 에이전트](adr/0239-phone-home-latest-and-main-agent.md) | 대화마다 마지막 글을 주는 새 길 · 싣는 것과 새지 않게 하는 법 · 사람마다 정한 에이전트 하나 (**Accepted**, 2026-12-23, `#8126` · `#8125`). 증보 1 폰 홈의 두 칸 · 하단 줄 · 답할 것을 처리하는 자리 · 고정의 차례 (Accepted, 2026-12-24) |
| [ADR-0251 AI로 내 글을 보내기 전의 허락](adr/0251-consent-before-sending-to-ai-companies.md) | 공간마다 회사별로 허락을 고르고, 동료가 부탁해도 글쓴이의 선택을 지켜요 (**Accepted**, 2026-12-31, `#8177`) |
| [`docs/planning/2026-09-07-first-goal-two-cases.md`](planning/2026-09-07-first-goal-two-cases.md) | 1차 목표 두 케이스 |
| [`docs/planning/CURRENT_STATE.md`](planning/CURRENT_STATE.md) | 활성 planning owner·다음 체크포인트 |
| [`docs/planning/JOURNAL.md`](planning/JOURNAL.md) | 기획 세션 저널 |
| [`docs/planning/DEVIATION_LOG.md`](planning/DEVIATION_LOG.md) | 계획 이탈 로그 |
| [`docs/planning/ENGINE_HANDOFF.md`](planning/ENGINE_HANDOFF.md) | 엔진→UXUI 큐 |
| [`docs/planning/HANDOFF_TEMPLATE.md`](planning/HANDOFF_TEMPLATE.md) | 핸드오프 패킷 템플릿 |
| [`docs/architecture/overview.md`](architecture/overview.md) | 아키텍처 정본 |
| [`docs/architecture/migration-history.md`](architecture/migration-history.md) | migration 이력 · 새 migration 규칙(첫 줄 요약 · 발행된 바닥 · 기준 ref 확인) |
| [`docs/ux-bible/README.md`](ux-bible/README.md) | UX 원칙 P1~P15 |
| [`docs/design-system/README.md`](design-system/README.md) | 디자인 시스템 「오르트 구름」 |

---

## 5. 게이트

| 문서 | 역할 |
|---|---|
| [`docs/LOCAL_PR_GATE.md`](LOCAL_PR_GATE.md) | 로컬 PR 게이트 축약. 프로파일 정본은 `scripts/local_gate.sh --help` |
| [`docs/GITHUB_OPS.md`](GITHUB_OPS.md) | GitHub 운영 구조(마일스톤·라벨·워커 goal) |
| [`docs/MULTI_SESSION_OPS.md`](MULTI_SESSION_OPS.md) | 다중 세션/워크트리 운영 |
| [`docs/cicd/00-apple-cicd-pipeline.md`](cicd/00-apple-cicd-pipeline.md) | Apple CI/CD 파이프라인 설계 |
| [`docs/cicd/01-setup-runbook.md`](cicd/01-setup-runbook.md) | 1회 셋업 런북 |
| [`docs/cicd/02-secrets-inventory.md`](cicd/02-secrets-inventory.md) | 비밀값 인벤토리 |
| [`docs/cicd/03-store-readiness-gate.md`](cicd/03-store-readiness-gate.md) | 게이트 체크리스트 + **PASS 블록 정본 기록처**. G3 수치/베타 문서는 LS-3에서 삭제(G3 진입 때 RN 기준으로 재작성) |
| [`docs/cicd/07-crash-analytics-spec.md`](cicd/07-crash-analytics-spec.md) | 앱이 꺼진 수와 쓴 횟수 재기(폰 · 맥, TestFlight로 오늘부터) |
| [`docs/cicd/08-e2e-accessibility-performance.md`](cicd/08-e2e-accessibility-performance.md) | e2e·접근성·성능 |
| [`docs/cicd/11-ios-push-device-check.md`](cicd/11-ios-push-device-check.md) | iOS 푸시 실기기 확인 |
| [`docs/cicd/12-push-relay-deploy-runbook.md`](cicd/12-push-relay-deploy-runbook.md) | PushRelay 배포·검증(ADR-0120 P-3) |
| [`docs/cicd/13-selfhosted-runner-macos.md`](cicd/13-selfhosted-runner-macos.md) | 셀프호스티드 macOS 러너 |

---

## 6. 내부 테스트

정본 팩: [`docs/LOCAL_3_DAY_ALPHA_TEST_PACK.md`](LOCAL_3_DAY_ALPHA_TEST_PACK.md) (`LAUNCH_READY` / `BLOCKED` / `NEEDS_MORE_INTERNAL`).

인테이크 3줄: 내부 테스터가 막히면 GitHub 이슈로 남긴다(`type:feedback` · `area:alpha` · `status:needs-triage`). 시크릿·초대 원문·자격증명은 붙이지 않는다. `status:ready`는 Goal/Context/Acceptance가 있는 워커 골로 바꾼 뒤에만.

---

## 7. 불변식

1. **Postgres = SoT, Centrifugo = 전송계층.** 클라는 Centrifugo로 직접 publish 금지.
2. **순서 SoT = `message.seq`**. 에이전트 = 사람과 동일 `member`(kind='agent').
3. **멀티테넌시:** `workspace→channel→membership`, 모든 행 `workspace_id`, RLS FORCE.
4. **`schema_v0.sql` 이동·수정 금지.**
5. **🔒 게이트:** 팀 배포는 M7-I, 스토어·공개 공증 배포(M8)·external TestFlight는 M7-S PASS 기록(`docs/cicd/03`) 뒤에만.
6. **런타임 미검증 정직 표기.**
7. **permissive 라이선스 유지.** 법무 텍스트는 **법률 자문 아님**.
