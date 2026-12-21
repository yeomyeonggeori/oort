# ADR-0115: Signed Webhook Ingress — 서명 수신 + Slack-호환 모드

- Status: **Accepted** (2026-07-17, 성재 — 권고안 D1-A/D2-A/D3/D4 승인. 파생 SE-04B=MOMO-412, §9 부하 규칙 아래 발급)
- 관계: 2026-10-16 GitHub App 수신은 [ADR-0205](0205-github-app-integration.md) D4의 별도 경로다(인스턴스 전역 `POST /v1/integrations/github/webhook`, 앱 하나의 webhook secret, 서명에 시각이 없어 replay 시간 창 대신 `X-GitHub-Delivery` 멱등 — 이 ADR D1의 replay 창에서의 이탈은 거기 적었다). 이 ADR의 수신 모드(native HMAC, Slack 호환)는 그대로다. 본문 결정은 바꾸지 않았다.
- 증보 1 (2026-12-10, `#6709`, **Accepted** 2026-12-11, `#6833` — owner 2026-12-10 결정 반영 · 독립 설계(보안) 검수 Blocker 0 · High 0(같은 기안의 검수, [ADR-0235](0235-signals-inbound-triage-auto-pr.md) Status), 채택됨 — 구현 칸의 머지 조건이 충족됨): 셋째 받는 꼴 `있는 그대로(JSON)` · 주소 `멈춤` 상태 · 받기 기록(거절 포함, 본문 0) · 시험 신호를 더하고, D1의 「서명 비밀은 만들 때 한 번만 보여 줌」 원칙은 유지한다([ADR-0235](0235-signals-inbound-triage-auto-pr.md) D2 · D3 · D10). 파일 끝 「증보 1」 절. 본문은 고치지 않았다.
- 관련: `docs/planning/proposals/2026-07-14-superapp-engine-roadmap.md` §ADR-0115·SE-04B, ADR-0113(Accepted — D4 Slack-호환 채택, D6 manifest), `research/16-plugin-platform/04`(Slack/MM 와이어 호환 실검증), MOMO-410(plugin registry — webhook은 첫 reference plugin), 제1불변식(단일 쓰기 경로)
- 발단: 채널 설정의 웹훅 탭은 placeholder(발급·서명·수신 경로 없음). 성재 발제 "Slack/Mattermost에서 쓰던 것 계속 사용"이 ADR-0113 D4로 채택되어, 이 ADR이 그 실행 계약을 정본화한다.

## Context

1. 외부 시스템(CI/모니터링/서드파티)이 oort 채널로 이벤트를 밀어 넣는 공식 경로가 없다. 수신 경로는 반드시 단일 쓰기 경로(REST→PG 트랜잭션→outbox→relay)를 지나야 하며, provider가 Centrifugo에 직접 publish하는 일은 없어야 한다.
2. 기존 예약(2026-07-14 proposal)이 골격을 이미 권고: per-install HMAC-SHA256, canonical signature base, replay window, `(workspace_id, installation_id, delivery_id)` 멱등 receipt, 같은 tenant 트랜잭션 원자 기록.
3. ADR-0113 D4가 채택한 Slack-호환의 실체(16-04 검증): **Slack incoming webhook은 URL 자체가 시크릿**(별도 서명 없음)이고, Mattermost가 12년째 이 와이어 포맷을 수용해 "URL만 바꾸면 기존 도구가 동작"을 실증했다. 화이트리스트는 MM 검증 부분집합 차용이 안전.
4. MOMO-410으로 plugin registry가 랜딩 — webhook은 `external_webhook` **첫 reference plugin**으로 SE-04B에서 구현된다(기존 예약 그대로).

## Options & Decision (Proposed)

### D1. 서명 방식 (native 모드)
- **A (권고) — per-install HMAC-SHA256**: signature base = `version + HTTP method + canonical endpoint/install ID + timestamp + delivery ID + raw-body SHA-256`, constant-time 비교, key ID 포함(회전 대비). 발급 시 one-time reveal(재조회 불가 — secret ref만 저장), overlap rotation(신구 키 동시 유효 창) + revoke.
- B — asymmetric publisher key(ed25519 등): 발신자 다수·공개 검증 시나리오용 — v0 과설계. **후속 예약**(publisher enrollment는 커뮤니티 플러그인 시점).

### D2. Slack-호환 모드 (ADR-0113 D4 이행)
- **A (권고) — 같은 ingress의 별도 모드**: `POST /hooks/{token}` — Slack 동형 **URL-시크릿 모델**(서명 없음 — 원본 Slack과 등가 보안, 고엔트로피 토큰+HTTPS). 페이로드 변환기: `text` + legacy `attachments`(MM 지원 필드 화이트리스트) + `<url|text>`/멘션/`<!channel>` 번역 → oort 메시지. **`blocks`는 v0 거부(400 + 명시 오류)** — 표시 부분집합은 후속 ADR. 미지원 목록(mrkdwn/parse/link_names 등)은 MM과 동일하게 문서화.
- B — Slack 페이로드도 HMAC 서명 요구: 기존 도구가 서명을 못 붙이므로 "URL만 바꾸면 동작"이라는 채택 이유가 죽는다. **기각.**
- 두 모드의 공통 강제: rate limit, max body, replay/멱등(delivery ID 없는 Slack 모드는 `(install, body hash, 시간창)` 근사 멱등), **channel binding**(발급 시 채널 고정 — Slack 모던 webhook과 동일), 오류 응답의 정보 비노출.

### D3. 기록 계약
- verified 이벤트는 **한 tenant 트랜잭션**에서 receipt + deterministic `client_msg_id` + channel seq/message/outbox 원자 기록(기존 예약 그대로). 발신 주체는 워크스페이스의 webhook 전용 표기(메시지 author 처리)로 — 구체 author 모델(전용 member kind vs 설치자 위임 표기)은 SE-04B 구현 재량 + 근거 기록, 단 **사람/에이전트 사칭 불가**가 하드 계약.
- webhook install은 MOMO-410 registry의 `external_webhook` plugin install로 기록(grant 불요 — inbound 전용), audit_log 같은 트랜잭션.

### D4. 발급·관리 표면
- v0: owner/admin이 채널 단위 발급/회전/revoke(REST). 채널 설정 placeholder 탭의 실배선은 UX 트랙 티켓(발급 UI)과 분담 — 서버 계약이 이 ADR, 화면은 Codex UI handoff 대조 후.

## Consequences

- (+) GitHub/Jenkins/Grafana/Alertmanager류 기존 Slack 연동이 URL 교체만으로 oort에 알림 — "쓰던 것 계속 사용"의 첫 실물. native HMAC 모드는 업계(token 대조) 대비 상향 보안.
- (+) 단일 쓰기 경로·멱등·감사 불변식 안에서 외부 이벤트가 원장에 합류.
- (−) 변환기 유지비(단 Slack legacy 포맷은 사실상 동결 — MM 12년 유지가 근거). blocks 미지원 구간의 사용자 혼동은 명시 오류+문서로 완화.
- 보류: blocks 표시 부분집합(후속 ADR — "MM보다 나은 호환" 기회), outgoing/slash 호환(2순위), asymmetric key, 발급 UI(UX 트랙).

## 파생 (Accepted 후)

SE-04B 단일 goal(기존 예약 수용기준 승계 + D2 Slack-호환 모드 추가): 발급/회전/revoke REST + native HMAC 수신 + Slack-호환 수신·변환기 + receipt 멱등 + verifier(위조/재전송/stale/cross-workspace/회전 경합/시크릿 redaction + **Slack 페이로드 픽스처 왕복**). 발급은 부하 안정 + 성재 승인 후 codex-fleet.

---

## 증보 1 (2026-12-10, #6709) — `있는 그대로(JSON)` · 멈춤 상태 · 받기 기록 · 시험 신호

- Status: **Accepted** (2026-12-11 채택, 이슈 `#6833`. 2026-12-10 기안, 이슈 `#6709` · 묶음 `v0.1.48`). owner의 2026-12-10 결정을 반영했고, 독립 설계(보안) 검수가 Blocker 0 · High 0으로 끝났다(같은 기안의 [ADR-0233](0233-outbound-events-contract.md) · [ADR-0235](0235-signals-inbound-triage-auto-pr.md)와 함께 받은 검수 — 그 두 문서의 Status). 채택됨 — 구현 칸(`IN1` · `IN2` · `IN3`)의 머지 조건이 충족됐다([ADR-0100](0100-decision-governance.md)).
- 관계: [ADR-0235](0235-signals-inbound-triage-auto-pr.md)(신호 — D2 주소 설정 · D3 `있는 그대로(JSON)` 상한/가리기/원문 칸/요약 · D10 화면 경험), [ADR-0229](0229-who-can-do-what.md) `R79` · `R80`.
- 코드 기준 `[V]`: `track/engine` `486d6394f` (`server-rust/crates/momo-webhook/src/payload.rs:12-15,38-45,99-105`, `server-rust/crates/momo-webhook/src/installations.rs:199-201`, `server-rust/bins/momo-server/src/routes/webhook_ingress.rs:160-196,380-396`, `server-rust/bins/momo-server/src/routes/webhooks.rs:68-81,189`).

### 맥락

기존 두 받는 꼴(native HMAC · Slack 호환)은 `text` · `event_type` · `metadata` 외 키나 `blocks`를 거절해 외부 폼 · 상담 도구의 자체 JSON을 받지 못한다. 또한 현행 `active_channel_exists`(`installations.rs:199-201`)는 대상 채널 종류와 비공개 채널 멤버십을 검사하지 않으며, 주소 상태가 `active` · `revoked`뿐이라 일시 중지가 없고, 거절된 수신 기록과 시험 신호가 없어 사람이 설정을 진단하기 어렵다.

### 결정

1. **셋째 받는 꼴 `있는 그대로(JSON)`**: URL-비밀 모델(토큰 해시만 저장, D2 Slack 호환과 동형)과 근사 멱등 `(설치 · 본문 해시 · 시간 창)`을 쓴다. 크기(256KiB 초과 413) · JSON 객체 전용 · 깊이 12 · 키 2,000 · 배열 500(초과 거절) · 문자열 16KiB 절단 표시 · 저장 전 비밀 무늬 가리기 · 원문 30일 보관 · 채널 평문 요약 규칙은 [ADR-0235](0235-signals-inbound-triage-auto-pr.md) D3을 정본으로 따른다.
2. **대상 채널 경계와 비공개 채널 존재 숨김 (`R19` · `R79`)**: 들어오는 주소는 담당 에이전트 유무와 무관하게 **보관되지 않은 공개 · 비공개 채널**에만 만들 수 있다. **DM · 그룹 DM · 기밀 채널**은 누구도 만들 수 없다. 비공개 채널 주소의 생성 · 목록 조회 · 멈춤 · 다시 만들기 · 폐기 · 받기 기록은 모두 그 비공개 채널의 활성 멤버인 공간 관리자만 가능하고, 채널 밖 공간 관리자에게는 목록에서 가리고 직접 호출은 `404`로 존재를 숨긴다.
3. **수신 상태 `ingress_status`(`active | paused | revoked`)와 자동 실행 멈춤 분리**: 수신 상태는 `active` ↔ `paused` 전환과 `revoked`(되돌릴 수 없음)로 관리하며, [ADR-0235](0235-signals-inbound-triage-auto-pr.md) D9의 자동 실행 멈춤(`automation_paused: bool`, 받기와 채널 글은 계속하고 일감만 0)과 독립된 별개 상태로 둔다. **`ingress_status = paused` 검사는 서명/토큰 확인 뒤에 수행**해 비인증 요청에 주소 상태를 노출(상태 오라클)하지 않으며, 통과 후 `paused`면 정해진 거절 코드로 거절하고 채널 글 0건 · 신호 0건 · 일감 0건을 유지한다. 주소 다시 만들기(새 주소 · 새 비밀, 24시간 겹침 또는 즉시 끊기 선택)를 둔다.
4. **받기 기록과 시험 신호**: 주소마다 최근 50건의 받기 기록(시각 · 결과(받음 / 거절 코드) · 크기 · 가린 수 · 이어진 신호 id — **인증 통과 후 거절 건 포함, 본문 0**)을 남긴다. HMAC 경로의 무인증 · 서명 실패 폭주에는 별도 속도 제한을 적용하고, 최근 50건 기록에서 인증 통과 후 거절(크기 초과 · JSON 오류 · 멈춤) 기록을 밀어내지 않도록 분리(무인증 실패 미적재 또는 별도 버킷)한다. 「시험 신호 보내기」는 서버가 시험 표식이 붙은 신호 1건을 넣어 채널에 시험 글만 세우고 **일감 · PR은 만들지 않는다**.
5. **D1 서명 비밀 1회 공개 원칙 유지 (owner 2026-12-10 확정)**: 서명 비밀은 만들 때(및 다시 만들 때) 한 번만 보여 주고 서버에 평문 · 복호 가능 형태로 두지 않는다. 대신 24시간 겹침 다시 만들기와 시험 신호를 쉽게 제공한다.

### 하지 않는 것

- 보내는 쪽이 채널 · 글쓴이 · 서버 소유 칸(`source` · `signal` · `mention_member_ids` 등)을 지정하기.
- DM · 그룹 DM · 기밀 채널 · 보관 채널에 들어오는 주소 만들기.
- 받기 기록 · 감사 · 로그에 요청 본문이나 가리지 않은 원문 남기기.
- 서명 비밀을 만든 뒤 다시 조회하는 길 열기(D1 유지).

### 불변식

1. 세 받는 꼴 모두 확인 차례(**서명/토큰 확인 → `ingress_status` 확인 → 크기 → 호출 제한 → 재전송/근사 멱등 → 파싱/가리기**)와 `send_message_in_tx` 단일 쓰기 길, 사람 · 에이전트 사칭 불가(D3)를 동일하게 지킨다.
2. `ingress_status = paused` 주소는 비인증 요청에 상태를 노출하지 않고(서명 실패 시 동일 401), 유효한 인증 요청에 대해서는 채널 글 0건 · 신호 0건 · 일감 0건이다.
3. 들어오는 주소는 보관되지 않은 공개 · 비공개 채널에만 생성되며, 비공개 채널 주소는 채널 밖 관리자에게 `404`/가림으로 존재를 숨긴다.
4. 시험 신호는 일감 0건 · PR 0건이다.
5. 받기 기록에는 인증 통과 후 거절 건이 남되 본문과 서명 비밀은 0이며, 무인증/서명 실패 폭주가 인증 통과 후 기록을 밀어내지 못한다.

### 되돌리기

- `있는 그대로(JSON)` 꼴은 스위치로 끈다(끄면 해당 꼴 주소는 정해진 거절 코드로 거절). `ingress_status`의 `paused` 값은 남겨도 무해하며, 기존 native HMAC · Slack 호환 수신 계약은 바뀌지 않는다.

### 수용 기준 (되돌리면 빨개지는 것)

- DM · 그룹 DM · 보관 채널(기밀 도입 후 기밀)에 들어오는 주소 생성은 담당 에이전트 유무와 무관하게 거절되고, 비공개 채널 밖 공간 관리자의 목록 · 멈춤 · 다시 만들기 · 폐기 · 받기 기록은 `404`/가림이다(채널 종류 · 멤버십 가드를 빼면 빨강).
- `ingress_status = paused` 주소로 무인증/틀린 서명 요청을 보내면 `active`와 같은 `401`을 답하고, 유효한 서명/토큰 요청을 보내면 거절되고 메시지 0 · 신호 0 · 일감 0이다(순서 · 상태 검사를 빼면 빨강).
- 시험 신호 실행 시 채널에 시험 표식 글 1건이 서고 `agent_job` 0건이다(시험 가드를 빼면 빨강).
- 인증 통과 후 거절(크기 초과 · 잘못된 JSON · 멈춤)이 최근 50건 기록에 거절 코드와 함께 남고 본문 마커는 0이며, 이어서 무인증/서명 실패 60건을 보내도 기존 인증 통과 후 거절 기록이 밀려나지 않는다(거절 기록 · 분리 또는 본문 제외를 빼면 빨강).
- 주소 다시 만들기 뒤 응답 외 조회 경로에서 서명 비밀 마커가 0이다(D1을 깨면 빨강).
