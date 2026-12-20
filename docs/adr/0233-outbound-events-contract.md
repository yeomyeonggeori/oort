# ADR-0233: 나가는 이벤트 — 목록 · 봉투 · 구독 범위 · 전달 계약

- Status: **Accepted** (2026-12-11 채택, 이슈 `#6821`. 2026-12-10 기안, 이슈 `#6709` · 묶음 `v0.1.48`). owner의 2026-12-10 결정을 반영했고, 독립 설계(보안) 검수가 Blocker 0 · High 0으로 끝났어요. 공개 API · 보안 경계 · DB 계약이 걸린 결정이에요. 채택됨 — 구현 PR의 머지 조건이 충족됐어요([ADR-0100](0100-decision-governance.md)).
- Date: 2026-12-10
- 뿌리: 요청 `A-1210-15 · A-1210-17 · A-1210-27` (결정 `12-10 ② W1~W6`)
- 번호 확인: 착수 시 로컬 ref 확인 — `origin/main` (`36eb367f3`, 0225까지) · `origin/track/uxui` (`6c8e6d4a1`, 0227까지) · `origin/track/engine` (`486d6394f`, 0232까지) 및 전체 로컬 git 이력에 `0233` · `0234` · `0235`가 없어요(`0212`는 `#4239` 예약). 네트워크가 없어 열린 PR 대조는 PR 올리기 직전에 planner가 다시 확인해요.
- 관계:
  - [ADR-0234](0234-installation-health-metrics-alerts.md)(설치 상태 — 설치 단위 시스템 경보는 워크스페이스 구독과 따로 운영자 경보 주소로 가며, 이 문서 D9의 `oort` · `slack` · `discord` 어댑터와 주소 검사 · 봉인 저장을 공유해요)
  - [ADR-0235](0235-signals-inbound-triage-auto-pr.md)(신호 — `signal.*` · `system.signal.paused`가 이 문서의 이벤트 목록으로 나가며, 나가는 봉투의 `origin` · 설치 표식으로 재유입 고리를 끊어요)
  - [ADR-0229](0229-who-can-do-what.md)(권한 표 — 같은 PR에서 `R82` · `R83`에 워크스페이스 · 채널 구독 권한을 더하고, `R19` 비공개 채널 존재 숨김과 `R22` 보관 채널 전달 차단을 지켜요)
  - [ADR-0211](0211-personal-app-token-vault.md)(개인 앱 토큰 금고 — D7 연결 도구 표지가 붙은 글은 어느 구독으로도 나가지 않아요)
  - [ADR-0231](0231-file-collections-and-confidential-channels.md)(기밀 채널 — 기밀 채널은 어느 구독으로도 걸 수 없어요)
  - [ADR-0150](0150-conversation-egress-boundary.md)(대화 유출 경계 — 증보 2가 채널 구독 · 본문 포함 · 어댑터 전달의 본문 0 감사 줄을 더해요)
  - [ADR-0115](0115-signed-webhook-ingress.md)(들어오는 웹훅 — 서명 비밀 1회 공개 원칙 D1과 24시간 겹침 회전 틀을 나가는 구독에도 맞춰요)
  - [ADR-0171](0171-hosted-agent-doorbell-webhook.md)(초인종 — 초인종은 연결 단위 · 내용 0 신호이고 이 문서의 워크스페이스/채널 이벤트 구독과 서로 다른 물건으로 유지해요)
  - [ADR-0214](0214-security-claims-need-tests.md)(보안 주장은 시험과 함께만 공개)
- 표기: `[V]` 직접 확인(엔진 `track/engine` `486d6394f`, 화면 `origin/track/uxui` `6c8e6d4a1`) · `[공식 원문 2026-12-10]` 공식 문서 원문 직접 확인 · `[부분 확인]` · `[미확인]` · `runtime-unverified`. 표 · 열 · 헤더 · 설정 이름은 처음 값이며 구현 칸이 계약을 지키는 범위에서 확정해요.

---

## 맥락

### 풀려는 문제

oort에는 「밖으로 보내는 알림」(이벤트 구독)이 이미 구현돼 서명 · 재시도 · 자동 끄기 · 받는 주소 검사 · 감사까지 돌고 있지만, 이를 정본으로 규정한 결정 문서가 없어요. 현재 이벤트 종류는 셋(`mention` · `approval_request` · `work.status_changed`)뿐이고 워크스페이스 전체에만 걸리며, 전달 기록 · 시험 보내기 · 다시 보내기 · 비밀 회전 · Slack/Discord 고유 어댑터가 없어요. 또한 5xx 5연속만 세는 자동 끄기와 작업 상태 이벤트 id 재사용 같은 빈틈을 메우고, 비공개 · DM · 기밀 채널과 연결 도구 표지 글이 밖으로 새는 범위를 분명한 계약으로 잠가야 해요.

### 지금 코드 사실 `[V]`

| 사실 | 읽은 커밋과 파일 · 줄 |
|---|---|
| 구독 표(`event_subscription`)는 `workspace_id` + RLS FORCE 대상이고, `url`이 평문 저장되며 `event_kinds`는 3종(`mention` · `approval_request` · `work.status_changed`)으로 DB CHECK 고정돼 있어요 | `track/engine` `486d6394f`: `server/Migrations/033_event_subscription.sql:13-36,57-61`, `server-rust/crates/momo-webhook/src/subscriptions.rs:27-30` |
| 현재 봉투는 `momo.event.v0`이며, SQL 트리거가 원본 변경과 같은 트랜잭션에서 `outbox`에 `webhook_delivery` 줄을 넣어요. 작업 상태 이벤트 id는 세션 id를 되풀이해 써요 | `track/engine` `486d6394f`: `server/Migrations/033_event_subscription.sql:66-96,116,136,165-166` |
| 관리 API는 사람 소유자 · 관리자만 허용하고, 목록 응답에 구독 `url`이 그대로 실려요. 서명 비밀은 파생값으로 만들 때 한 번만 보여 줘요 | `track/engine` `486d6394f`: `server-rust/bins/momo-server/src/routes/event_subscriptions.rs:23-25,82-91`, `server-rust/bins/momo-server/src/dto.rs:7067-7081` |
| 발송 프로세스는 `momo-webhook-sender` 하나예요. 서명 헤더 4종(`X-Momo-Delivery` · `-Event` · `-Timestamp` · `-Signature`), 최대 8회 시도 · 응답 5초 · 리디렉션 차단 · 주소 고정, 자동 끄기는 5xx 5연속만 세요 | `track/engine` `486d6394f`: `server-rust/bins/momo-webhook-sender/src/config.rs:124-133`, `server-rust/bins/momo-webhook-sender/src/delivery.rs:135-160,239-256`, `server-rust/crates/momo-webhook/src/subscriptions.rs:327-375` |
| 전달 감사(`063`)는 본문 없이 전달마다 1줄 남겨요 | `track/engine` `486d6394f`: `server/Migrations/063_event_subscription_delivery_audit.sql:46-80` |
| 웹 · 데스크탑 화면에는 구독 만들기 · 멈춤/재개 · 삭제가 있고 시험 보내기 · 전달 기록 · 비밀 회전이 없으며, 폰에는 화면이 없어요 | `origin/track/uxui` `6c8e6d4a1`: `clients/web/src/features/settings/EventSubscriptionSection.tsx`, `packages/momo-core/src/features/settings/eventSubscriptions.ts` |

---

## 결정

### D1. 봉투 `oort.event.v1`과 구독별 판 번호

```json
{
  "schema": "oort.event.v1",
  "id": "이벤트마다 하나뿐인 id",
  "type": "message.created",
  "workspace_id": "…",
  "occurred_at": "2026-12-10T04:00:00Z",
  "channel": { "id": "…", "kind": "public" },
  "actor": { "member_id": "…", "kind": "human | agent | service" },
  "origin": { "kind": "webhook | github | connector", "address_id": "…" },
  "seq": 1234,
  "data": { }
}
```

- **`id` 유일성**: 이벤트 발생마다 고유한 id 1개를 발급해요. 같은 이벤트가 여러 구독으로 가도 `id`는 같고, 작업 상태 이벤트가 세션 id를 되풀이해 쓰던 문제를 고쳐요.
- **`actor`와 `origin`**: `actor.kind`에 `service`(웹훅 · GitHub 글쓴이)를 밝혀요. `origin`은 바깥에서 들어온 글에서 생긴 이벤트일 때만 싣고, `seq`는 채널 글 이벤트일 때만 `message.seq`를 실어요(그 밖은 `null`). 받는 쪽과 oort 스스로가 재유입 고리를 끊는 재료로 써요([ADR-0235](0235-signals-inbound-triage-auto-pr.md) D4).
- **구독별 판 번호**: 판 번호는 구독마다 저장해요. 기존 구독은 `momo.event.v0`과 옛 종류 이름 셋을 그대로 받고, 새 구독은 `oort.event.v1`이에요. 한 구독 안에서 v0과 v1이 섞이지 않아요.
- **헤더**: 기존 헤더 4종(`X-Momo-Delivery` · `X-Momo-Event` · `X-Momo-Timestamp` · `X-Momo-Signature`)을 유지하고, `X-Momo-Event-Id` · `X-Momo-Attempt` · (수동 다시 보내기일 때) `X-Momo-Redelivery: true`를 더해요.

### D2. 이벤트 목록과 단계

종류를 더할 때는 이 문서를 증보해요. 새 종류는 SQL 트리거가 아니라 Rust의 outbox 넣는 한 곳에서 원본 변경과 같은 트랜잭션으로 넣어요(채널 종류 · 표지 판정을 읽고 시험하기 쉽게). 옛 세 종류 트리거는 `#6690`(형제 브랜치, `W2` · `W3` 착수 전 선행 머지 대상)이 고친 단일 판정 함수를 그대로 써요.

| 이벤트 | 보내는 때 | 기본 `data` / 본문 | 단계 |
|---|---|---|---|
| `ping` | 관리자가 「시험 보내기」를 눌렀을 때(그 구독으로만) | 구독 id, 본문 없음 | 1 |
| `mention.created` | 멘션이 생겼을 때(v0 `mention`) | **본문 포함**(owner 결정) | 있음 → v1 이름 |
| `approval.requested` · `approval.resolved` | 승인 요청이 올라오고 끝났을 때 | **요청은 본문 포함**(owner 결정), 끝남은 결과만 | 요청 있음, 끝남 1 |
| `work.session.status_changed` | 작업 상태가 바뀌었을 때(v0 `work.status_changed`) | 세션 id, 앞 · 뒤 상태 | 있음 → v1 이름 |
| `message.created` | 채널에 글이 올라왔을 때 | **id만**(owner 결정 — 본문은 구독마다 켬) | 1 |
| `signal.received` · `signal.claimed` · `signal.resolved` | 신호 받음 · 집음 · 끝남([ADR-0235](0235-signals-inbound-triage-auto-pr.md)) | id · 종류 · 상태 · 이어진 업무와 PR 주소, 원문 없음 | 1 |
| `system.signal.paused` | 신호 주소가 반복 실패 · 상한으로 자동 실행 멈춤([ADR-0235](0235-signals-inbound-triage-auto-pr.md) D9) | 주소 id · 닫힌 까닭 | 1 |
| `work_item.created` · `work_item.assigned` · `work_item.closed` | 업무([ADR-0222](0222-work-ledger-and-orchestrator-view.md)) | 작업 번호 · 상태 | 1(업무 화면 승격과 함께) |
| `subscription.disabled` | 다른 구독이 자동으로 꺼졌을 때 | 구독 id · 닫힌 까닭 | 1 |
| `agent.run.started` · `.completed` · `.failed` | 에이전트 실행 | 실행 · 에이전트 id, 닫힌 코드 | 2 |
| `agent.connection.status_changed` | 바깥 에이전트 생존 판정 변경([ADR-0200](0200-honest-agent-run-state-and-liveness.md)) | 에이전트 id, 앞 · 뒤 판정 | 2 |
| `message.updated` · `message.deleted` · `reaction.*` | 고침 · 지움 · 반응 | id만 | 2 |
| `channel.*` · `member.*` | 채널 · 멤버 드나듦 | id만 | 2 |

- 설치 상태 경보(`system.relay.*` · `system.webhook_sender.*` 등)는 워크스페이스 구독이 아니라 설치의 운영자 경보 주소 몫이에요([ADR-0234](0234-installation-health-metrics-alerts.md) D4).
- **대화(채널) 유래 이벤트의 공통 적격 판정**: `message.created`뿐 아니라 **대화(채널)에서 발생한 `mention.created` · `approval.requested` · `approval.resolved` · `work.session.status_changed` · `work_item.*`** 도 이벤트가 나온 대화(채널)의 종류를 기준으로 `#6690`과 같은 적격 판정(워크스페이스 단위 구독은 공개 채널만)을 써요. 비공개 채널 · DM · 그룹 DM · 기밀 채널에서 난 멘션 · 승인 요청 · 업무 이벤트는 워크스페이스 단위 구독으로 나가지 않아요(비공개 채널은 그 채널을 골라 건 채널 구독으로만, DM · 그룹 DM · 기밀 채널은 어느 구독으로도 0건).
- **비공개 채널 신호 격리**: 비공개 채널에 묶인 신호 주소에서 발생한 `signal.*`과 `system.signal.paused`는 워크스페이스 전체 구독으로 나가지 않고, 그 비공개 채널을 골라 건 채널 구독과 채널 안 관리자 · 담당 사람에게만 가요.

### D3. 본문 기본값

- **멘션(`mention.created`)과 승인 요청(`approval.requested`)은 본문 포함을 유지해요**(옛 v0 구독과 새 v1 구독 모두, owner 결정; 나가는 구독 범위는 D2 · D4의 대화 종류별 적격 판정을 그대로 써요).
- **새로 추가되는 이벤트 종류(`message.created` 등)는 기본값이 id만 싣기**이고, 본문 포함은 **구독마다 명시적으로 켜는 선택**이에요(owner 결정). 켤 때 화면에서 「이 채널의 글이 밖으로 나가요」를 안내하고 감사 줄을 남겨요([ADR-0150](0150-conversation-egress-boundary.md) 증보 2).
- `signal.*`는 어느 설정에서도 신호 원문 칸을 싣지 않아요([ADR-0235](0235-signals-inbound-triage-auto-pr.md) D3).

### D4. 구독 범위 — 워크스페이스 구독과 채널 구독

| 범위 | 나가는 이벤트 | 만들 수 있는 사람 | 채널에 남는 것 |
|---|---|---|---|
| 워크스페이스 | **공개 채널**의 이벤트와 워크스페이스 단위 이벤트(`#6690`과 같은 단일 적격 판정 — 대화에서 나온 `mention.created` · `approval.*` · `work.session.status_changed` · `work_item.*`도 원본 대화 종류가 공개 채널일 때만 포함) | 사람 소유자 · 관리자 | 없음 |
| 채널(공개 채널 여럿, 또는 비공개 채널 1개) | 고른 채널의 이벤트. 공개 채널은 소유자 · 관리자 누구나 여럿 묶을 수 있고, **비공개 채널은 그 채널 안에 있는 소유자 · 관리자만 그 비공개 채널 하나짜리 단일 구독으로** 걸 수 있어요 | 사람 소유자 · 관리자 | 비공개 채널에는 **서버가 안내 한 줄**을 써요: 걸 때 「이 채널의 이벤트가 밖으로 나가요 · (받는 호스트)」, 풀 때 「이제 나가지 않아요」 |
| DM · 그룹 DM · 기밀 채널 | **걸 수 없어요.** 고르개에 나오지 않고 API도 거절해요 | — | — |

- **비공개 채널 존재 보호와 관리 범위**: 비공개 채널은 채널 밖 관리자에게도 존재를 숨겨요([ADR-0229](0229-who-can-do-what.md) `R19`). 비공개 채널이 걸린 구독은 단일 채널로 한정하고, 생성뿐 아니라 **목록 조회 · 수정 · 삭제 · 전달 기록(최근 50건) · 다시 보내기 · 시험 보내기** 모두 그 비공개 채널의 활성 멤버인 공간 관리자만 통과시켜요(채널 밖 공간 관리자에게는 목록에서 가리고 직접 조회 · 조작은 `404`로 존재를 숨겨요).
- **이중 확인과 사후 전환**:
  - 전달 적격 판정은 ① 전달 줄을 만들 때와 ② sender가 보내기 직전 두 번 해요(`#6690`과 같은 단일 판정 틀). **이 판정은 `message.created`뿐 아니라 이벤트가 나온 대화(채널)의 종류를 기준으로 `mention.created` · `approval.*` · `work.session.status_changed` · `work_item.*`에도 그대로 적용해요.** 비공개 채널 · DM · 그룹 DM · 기밀 채널에서 난 멘션 · 승인 요청 · 업무 이벤트는 워크스페이스 단위 구독으로 나가지 않아요(비공개 채널은 그 채널을 골라 건 채널 구독으로만, DM · 그룹 DM · 기밀 채널은 어느 구독으로도 0건).
  - 채널이 뒤에 비공개(워크스페이스 구독 기준) · DM · 기밀 · 보관([ADR-0229](0229-who-can-do-what.md) `R22`)으로 바뀌면 그 채널 몫의 새 이벤트 생성과 이미 대기 중인 전달 줄 발송을 모두 멈춰요.
  - **주인 없는 구독 처리**: 구독을 건 관리자가 채널을 나가거나 공간 관리자 역할이 내려가면:
    - 공개 채널 구독은 구독을 즉시 끄지 않고 공간 관리자들에게 **「주인 없는 구독」** 알림을 보내요.
    - 비공개 채널 구독은 ① 그 채널 안에 다른 활성 공간 관리자가 남아 있으면 **그 채널 안의 공간 관리자에게만** 「주인 없는 구독」 알림을 보내고(채널 밖 공간 관리자에게는 채널 이름 · id를 노출하지 않으며 `R83` 권한이 없는 채널 관리자에게는 보내지 않아요), ② **그 비공개 채널 안에 활성 공간 관리자가 0명이 되면 구독을 즉시 자동 멈춤**하고 공간 관리자에게는 채널 이름 · id를 가린 안내(「비공개 채널의 나가는 구독 1건이 채널 안 관리자 부재로 멈췄어요」)를 남겨요([ADR-0229](0229-who-can-do-what.md) `R19` · `R24` · `R33` 정합).
- **연결 도구 표지 제외**: 연결 도구를 쓴 실행의 답 · 쓰기 제안 카드처럼 연결 도구 표지가 붙은 글은 워크스페이스 · 채널 어느 구독으로도 나가지 않아요([ADR-0211](0211-personal-app-token-vault.md) D7).
- **기밀 채널 범위 좁힘**: 기밀 채널이 스키마에 들어오는 칸([ADR-0231](0231-file-collections-and-confidential-channels.md))이 같은 판정 함수에 조건을 더하고 「기밀 채널의 구독 · 전달 0」을 수용 기준에 넣어요.

### D5. 만드는 사람

- 워크스페이스 구독과 채널 구독 모두 **사람 소유자 · 관리자만** 만들고 고치고 지울 수 있어요([ADR-0229](0229-who-can-do-what.md) `R82` · `R83`).
- 채널 관리자 · 일반 멤버 · 게스트 · 에이전트 · 설치 운영자는 만들 수 없어요.

### D6. 전달 계약 — 서명 · 비밀 1회 공개 · 회전 · 재시도 · 순서 · 주소 검사

- **보장과 순서**: **한 번 이상(at-least-once), 순서 약속 없음**을 계약으로 정해요. 받는 쪽이 순서를 세울 재료로 채널 글에는 `seq`, 상태 이벤트에는 앞 · 뒤 상태를 싣고, 중복 제거를 위해 `X-Momo-Delivery`(같은 전달 재시도)와 `X-Momo-Event-Id`(같은 이벤트)를 함께 실어요.
- **서명과 재전송 창**: `oort` 꼴은 `v1=HMAC-SHA256("<시각>.<본문>")`과 헤더를 유지하고, 받는 쪽 규칙으로 「시각이 5분 넘게 다르면 거절 · 전달 id 하루 기억」을 문서에 적어요.
- **서명 비밀 1회 공개와 회전**: **서명 비밀은 만들 때(및 회전할 때) 한 번만 보여 줘요**(owner 결정 — [ADR-0115](0115-signed-webhook-ingress.md) D1과 같은 원칙). 비밀을 다시 조회하는 길 대신 **「서명 비밀 다시 만들기」(24시간 겹침 동안 신·구 서명 둘을 함께 실음)** 와 **「시험 보내기」** 를 쉽게 제공해요.
- **재시도와 응답 시한**: 처음 포함 최대 **8번**, 지수 간격 2ⁿ초(최대 60초), 응답 대기 **5초**. 2xx면 성공, `429`는 `Retry-After`를 따라요.
- **받는 주소 검사**: HTTPS만 허용, 사설 · 루프백 · 링크로컬 · 메타데이터 주소 거절, **저장할 때와 보낼 때 두 번 검사**, 검사한 IP에 연결 고정, 리디렉션 안 따라감(`#4873` · `#5360` 보강 포함).
- **outbox 관계**: 1단계는 기존 꼴(원본 트랜잭션에서 활성 구독 수만큼 `webhook_delivery` 넣기)을 넓혀요. `message.created`처럼 잦은 종류는 구독이 없으면 줄을 만들지 않아요(구독 0 · 1 · 20개일 때 보내기 지연을 `W4` 수용 기준 숫자로 재요).

### D7. 자동 끄기 규칙

- **`oort` 꼴(v0 · v1 공통)**:
  - **`410`**: 즉시 구독을 꺼요.
  - **`429`**: 이어진 실패 횟수로 세지 않고 `Retry-After`를 따라 재시도해요(세 꼴 공통). 재시도 한도(8회)를 다 쓰고도 최종 실패한 전달의 처리와 시간 창 병행 조건은 `W5`에서 숫자로 확정해요.
  - 그 밖의 `4xx` · `5xx` · 시간 초과 · 연결 실패: **이어서 10번** 실패하면 구독을 꺼요(세는 단위는 시도 1회, 한 번이라도 성공하면 0으로 복귀; 이벤트당 8회 재시도 기준 시도 10회는 약 1.25건 · 수 분 장애에 해당하므로 짧은 장애에 꺼지지 않게 「첫 실패부터 N분 경과」 최소 시간 창 병행 조건을 `W5`에서 숫자로 확정해요).
  - 이 규칙은 옛 v0 구독에도 적용돼요(v0 구독에서 바뀌는 유일한 동작이며, 설정값으로 기존 5xx 5회 규칙으로 되돌릴 수 있어요).
- **`slack` · `discord` 꼴**: D9의 서비스별 오류 규칙을 따라요(`429`는 이어진 실패로 세지 않고 `Retry-After`만큼 기다려 재시도).
- **꺼질 때 알림**: 감사 줄(기존) + 만든 사람과 공간 관리자에게 앱 안 알림(비공개 채널 구독은 채널 안 공간 관리자에게만 상세 알림, 채널 밖에는 채널 이름 · id 가림) + 다른 구독으로 `subscription.disabled` 이벤트 1건(비공개 채널 구독의 `subscription.disabled`는 채널 이름 · id를 싣지 않아요).
- 멈춘 `processing` 줄 되찾기와 `oort doctor`의 실패 줄 판정은 `#6691`(형제 브랜치, 선행 머지 대상)을 따라요.

### D8. 전달 기록 · 다시 보내기 · 시험 보내기

- **전달 기록**: 구독마다 최근 **50건** — 시각 · 이벤트 종류 · 이벤트 id · 시도 수 · HTTP 상태 · 걸린 시간. **본문은 저장 · 표시하지 않아요.** 끝난 전달 줄은 **7일** 보관 뒤 지워요.
- **다시 보내기**: 7일 보관 기간 안의 실패한 전달을 관리자가 다시 줄에 넣어요. 새 전달 id(`X-Momo-Delivery`) · 같은 이벤트 id(`X-Momo-Event-Id`) · `X-Momo-Redelivery: true` 헤더로 보내며, **다시 보내기도 D4의 발송 직전 적격 판정을 그대로 타 원본 대화(채널)가 이후 비공개(워크스페이스 구독 기준) · 기밀 · 보관으로 바뀌었으면 발송하지 않아요.**
- **시험 보내기**: `ping`을 그 구독으로만 보내고 결과(HTTP 상태 · 걸린 시간)를 그 자리에서 돌려줘요.
  - 증보(`#6951`): **`oort` 꼴 구독만 시험해요.** `slack` · `discord` 꼴의 받는 곳은 사람이 읽는 채널이라, 시험이 실제 채널에 글을 올려요. 그래서 시험 보내기를 `400`(`event_subscription_test_unsupported_format`)으로 거절하고, 대기 줄 · 전달 기록 · 감사 줄을 남기지 않아요.

### D9. 보내는 꼴 셋 — `oort` · `slack` · `discord`

구독(과 [ADR-0234](0234-installation-health-metrics-alerts.md) 운영자 경보 주소)에 「보내는 꼴」 칸을 둬요: `oort`(기본) · `slack` · `discord`(둘 다 고유 꼴, owner 결정). 꼴 변환은 **`momo-webhook-sender` 안의 순수 함수**예요.

| 주제 | `slack` 고유 꼴 (`[공식 원문 2026-12-10]`) | `discord` 고유 꼴 (`[공식 원문 2026-12-10]`) |
|---|---|---|
| 허용 주소 | `https://hooks.slack.com/services/…`만 허용(`slack-gov.com` 미지원) | `https://discord.com/api/webhooks/{id}/{token}`(또는 `/api/v{n}/webhooks/{id}/{token}`)만 허용. 옛 `discordapp.com`은 2023-10-17부터 전역 호출 제한이 걸려 거부하거나 저장 시 `discord.com`으로 안내 · 정규화. `ptb.` · `canary.` 미지원 |
| 보내는 본문 · 한도 | `text`(필수, 없으면 `no_text`) + `blocks`(50개까지, `section.text` 3,000자 · `section.fields` 10개×2,000자 · `header` 150자; `text` 4,000자 권장 · 40,000자 절단 `[부분 확인]`). 채널 · 이름 · 아이콘 덮어쓰기 불가 | `content`(2,000자) · `embeds`(10개까지) 중 하나 이상. 카드 한도: `title` 256 · `description` 4,096 · `fields` 25 · `field.name` 256 · `field.value` 1,024 · `footer.text` 2,048 · `author.name` 256 · 글의 모든 카드 합계 **6,000자**(초과 시 400) |
| 성공 답 | HTTP `200` + 평문 `ok` | 기본(`wait=false`)은 `204`이나 **미저장 메시지도 오류 없이 204**예요. 전달 기록 신뢰를 위해 `wait=true`로 보내고 응답 본문을 버릴지는 `A1`에서 확정해요 |
| 호출 제한 · 429 | 채널당 초당 1건(짧은 몰림 허용), 429 + `Retry-After`(초) | 웹훅 전용 숫자는 공식 문서에 없고 헤더를 읽으라고 명시. 429의 `Retry-After` / 본문 `retry_after`와 평소 응답의 `X-RateLimit-Remaining` · `X-RateLimit-Reset-After`를 읽어 늦춰 보내요 |
| 다시 보내지 않을 답 · 즉시 끄기 | `400`(`invalid_payload` · `user_not_found`) · `403`(`action_prohibited`, 관리자 제한이라 끄지 않고 실패 마감) · **`404`(`channel_not_found`) · `410`(`channel_is_archived`)** 및 **본문이 `no_service` · `no_active_hooks` · `no_service_id` · `no_team` · `team_disabled`** 인 경우 즉시 구독 끔(본문 문자열로 판정 — 상태 코드 미문서화) | **`404`** 면 즉시 구독 끔(반복 요청 시 임시 제한 경고). **`401` · `403`** 도 재시도하지 않고 마감(10분당 401/403/429 10,000건 시 **보내는 IP 전체 제한** 방지). 410은 상태 코드 표에 없음 |
| 멘션 울림 막기 | 본문의 `&` · `<` · `>`를 HTML 엔티티로 치환(`<!channel>` 등 특수 표기 방지) | `"allowed_mentions": {"parse": []}` 전송(웹훅 기본은 사용자 멘션만 풀리므로 사용자 멘션까지 전면 억제) |
| 주소 비밀 보관 | 서명 없음, 주소가 곧 비밀(Slack은 유출 주소 자동 폐기) | 서명 없음, 주소가 곧 비밀(인증 없이 `PATCH`/`DELETE`로 웹훅 수정 · 삭제 가능) |

공통 규칙:
1. **`slack` · `discord` 꼴은 위 허용 호스트일 때만** 고를 수 있어요(기존 사설 주소 거절 · 연결 고정 · 리디렉션 차단 위에 덧붙임).
2. **주소 봉인 저장**: `slack` · `discord` 꼴의 주소는 초인종 비밀과 같은 방식으로 봉인 저장하고, 화면 · 목록 응답 · 감사에는 호스트와 끝 네 글자만 보여요.
3. **고정 틀 · 언어**: 이벤트마다 서버가 가진 틀로 본문을 조립하고 한도에 맞춰 자른 뒤 워크스페이스 링크를 붙여요. 본문 포함 여부는 D3을 따르고, 언어는 구독의 언어 칸(기본 워크스페이스 언어)을 써요. 사용자가 틀을 직접 짜는 기능은 넣지 않아요.
4. **User-Agent**: Discord는 유효한 `User-Agent`가 없으면 Cloudflare 차단이 가능하므로 `A1`에서 현재 `momo-outbound-webhook/1` 통과 여부를 실측해 필요 시 Discord 권장 형식으로 맞춰요.

### D10. 상한

- 워크스페이스마다 구독 최대 **20개**(처음 값).
- 구독마다 전달 속도 늦추기(기본 **초당 1건**, Discord는 `X-RateLimit-*` 헤더 반영 — 버리지 않고 늦춰 보내요).
- 본문 크기 상한 **256KiB**(들어오는 쪽과 동일), 구독마다 대기 줄 상한(초과 시 구독 끄기 + 알림).

---

## 하지 않는 것

- 사람 단위 구독(내 멘션 · 내 받은함을 내 주소로 보내기).
- 사용자가 직접 본문 틀 · 스크립트를 짜기.
- 사설 주소로 나가는 구독 열기(운영자 허용 목록은 별도 결정).
- 화면 실시간 프레임(relay)이나 모바일 푸시(notifier)를 이 길로 옮기기.
- 에이전트가 스스로 구독을 만들거나 고치기.
- 플러그인 선언의 이벤트 칸, MCP로 이벤트를 끌어 읽는 도구.
- GovSlack(`slack-gov.com`), Discord `ptb.` · `canary.` 호스트 지원.

---

## 불변식

1. 웹훅 주소로 HTTP 요청을 보내는 프로세스는 `momo-webhook-sender` 하나뿐이에요(api는 나가는 웹훅 HTTP 0).
2. 모든 나가는 이벤트는 원본 변경과 같은 트랜잭션에서 `outbox`에 들어가요.
3. 비공개 채널 이벤트는 그 채널을 골라 건 구독 밖으로 나가지 않아요. DM · 그룹 DM · 기밀 채널 · 보관 채널 · 연결 도구 표지 글의 이벤트는 어떤 구독으로도 나가지 않아요.
4. 감사 줄 · 전달 기록 · 로그 · 지표에 글 본문이 0이에요.
5. 서명 비밀과 `slack` · `discord` 봉인 주소 원문은 목록 응답 · 로그 · 감사에 0이에요.
6. 적격 판정(채널 종류 · 기밀 · 보관 · 표지)과 받는 주소 검사(HTTPS · 사설 주소 · 연결 고정)는 저장/생성 시점과 발송 직전 두 번 해요.
7. `slack` · `discord` 꼴은 각 서비스의 허용 웹훅 호스트 밖으로 요청을 보내지 않아요.
8. v0 구독의 봉투 · 헤더 · 서명은 기존과 바이트 단위로 호환돼요(D7 끄기 규칙만 설정값으로 제어).

---

## 남는 위험

무엇이 남는지까지만 적어요.

1. **비공개 채널 안내 한 줄 누락**: 비공개 채널에 구독을 걸 때 서버가 안내 한 줄을 쓰지만, 뒤늦게 합류하거나 줄을 지나친 멤버가 멘션 · 승인 본문이 밖으로 나간다는 사실을 놓칠 수 있어요.
2. **Slack · Discord 주소의 무서명 모델**: 두 꼴은 서명 없이 URL 토큰이 곧 비밀이에요. 주소가 외부에서 유출되면 Slack이 자동 폐기하거나 Discord 웹훅이 수정/삭제될 수 있어요(서버 봉인 저장과 마스킹으로 oort 쪽 유출을 줄여요).
3. **Discord IP 단위 오류 한도**: sender가 공용 송신 IP를 쓰므로, 비정상 응답(401/403/429) 처리가 느슨하면 같은 설치의 다른 구독까지 임시 제한에 걸릴 수 있어요(401/403 즉시 비재시도 + `X-RateLimit-*` 준수로 완화해요).
4. **잦은 이벤트(`message.created`)의 쓰기 지연**: 1단계 outbox 팬아웃이 구독 수만큼 줄을 넣으므로, 구독 상한(20개) 안에서도 실제 보내기 지연을 `W4`에서 측정해 확인해야 해요.

---

## 되돌리기

- 새 이벤트 종류 · 채널 구독 · `slack`/`discord` 어댑터는 각각 스위치로 꺼요(기본 꺼짐). 끄면 새 전달 줄이 0이고, 이미 만든 구독은 남되 발송하지 않아요.
- v0 구독의 봉투 · 헤더 · 서명은 변경이 없어 되돌릴 것이 없으며, v0 구독에 적용된 D7 끄기 규칙은 설정값으로 기존 규칙(5xx 5연속)으로 즉시 되돌려요.

---

## 수용 기준 (되돌리면 빨개지는 것)

구현 칸(`W2` · `W3` · `W4` · `W5` · `A1` · `U3` · `U4`)이 낼 시험이에요. 각 줄의 분기 · 가드를 되돌리면 해당 시험이 빨개져야 해요.

| # | 항목 | 되돌리면 빨개지는 것 |
|---|---|---|
| E1 | 봉투 v1 · 유일 이벤트 id · v0 호환 | 작업 상태가 두 번 바뀔 때 v1 이벤트 `id`가 서로 다르고, 같은 이벤트가 구독 둘로 갈 때 `id`가 같아요. v0 구독은 `momo.event.v0` 그대로 받아요(버전 분기 · 유일 id 생성을 빼면 빨강). |
| E2 | 본문 기본값 분리 | 새 v1 구독에서 `mention.created` · `approval.requested`는 본문 포함, `message.created`는 본문 포함을 켜기 전까지 본문 마커 0, 켠 뒤에만 본문 포함. `signal.*`는 본문 포함을 켜도 원문 마커 0(기본값 분기를 빼면 빨강). |
| E3 | 채널 구독 범위 · 비공개 채널 존재 보호 · 안내 한 줄 | 워크스페이스 구독에 비공개 · DM · 그룹 DM · 기밀 · 보관 · 연결 도구 표지 글 0건(**음성 대조: 비공개 채널 · DM · 그룹 DM · 기밀 채널에서 난 `mention.created` · `approval.requested` · `approval.resolved` · `work.session.status_changed` · `work_item.*` 이벤트도 워크스페이스 구독으로 0건**, 비공개 채널 주소의 `signal.*` · `system.signal.paused`도 0건, DM · 그룹 DM · 기밀 채널 이벤트는 어느 구독으로도 0건). 채널 구독에서 비공개 채널 + 다른 채널 혼합 생성 거절, 비공개 채널 밖 공간 관리자의 생성 · 목록 · 수정 · 삭제 · 전달 기록 · 다시 보내기 · 시험 보내기 거절(`404`/가림), 채널 관리자 · 멤버 · 게스트 · 에이전트 · 운영자 생성 거절, DM · 그룹 DM(기밀 도입 후 기밀) 거절. 비공개 채널 멤버인 공간 관리자가 걸고 풀 때 채널에 서버 안내 줄 각 1건. 비공개 채널 안 공간 관리자가 0명이 되면 자동 멈춤 + 채널 이름/id 가린 알림. 채널이 뒤에 비공개(워크스페이스 구독 기준)/기밀/보관으로 바뀌면 대기 줄과 수동 다시 보내기 포함 발송 0(생산 · 발송 이중 판정을 빼면 빨강). |
| E4 | 서명 비밀 1회 공개와 24시간 겹침 회전 | 생성 · 회전 응답 외 조회 · 로그 · 감사에 서명 비밀 마커 0. 회전 후 24시간 겹침 창 동안 신·구 서명 둘 모두 `X-Momo-Signature`에 실리고 창 종료 뒤 구 서명 제거(겹침 로직을 빼면 빨강). |
| E5 | 자동 끄기 · 전달 기록 · 다시 보내기 · 시험 보내기 | `410` 1회에 즉시 꺼짐, `404`/`5xx`/시간 초과 10연속에 꺼지고 9회 뒤 1회 성공하면 0 복귀, 꺼질 때 감사 · 알림 · `subscription.disabled` 각 1건. 전달 기록 최근 50건에 본문 마커 0, 7일 경과 정리 확인. 다시 보내기 시 새 `X-Momo-Delivery` · 같은 `X-Momo-Event-Id` · `X-Momo-Redelivery: true`. 시험 보내기 시 `ping` 1건만 발송(각 분기를 빼면 빨강). |
| E6 | `slack` · `discord` 호스트 제한 · 봉인 · 울림 막기 · 오류 규칙 | 허용 호스트 밖 주소에 `slack`/`discord` 지정 거절. DB 저장값에 평문 주소 마커 0, 목록 응답 · 감사에 호스트와 끝 4글자만 노출. Slack 본문 `<`/`>`/`&` 이스케이프, Discord 본문에 `"allowed_mentions":{"parse":[]}` 및 6,000자 한도 준수. Slack `410` · `404` · 본문 `no_service` 즉시 끄기(`403 action_prohibited`는 미끄기), Discord `404` 즉시 끄기 · `401`/`403` 비재시도(각 가드를 빼면 빨강). |
| E7 | 구독 상한과 `message.created` 지연 측정 | 21번째 구독 생성 거절(상한 검사를 빼면 빨강). `W4`에서 구독 0 · 1 · 20개일 때 메시지 보내기 지연 측정치 기록. |

---

## owner 결정 (2026-12-10)

owner가 2026-12-10에 정한 값만 적어요. planner 제안과 섞지 않아요.

| # | 주제 | owner 결정 |
|---|---|---|
| O1 | 범위 | 상태 진단 고리와 범용 이벤트 구독 두 줄기를 함께 진행해요. |
| O2 | 본문 기본값 | 멘션 · 승인 요청은 본문 포함을 유지하고, **새 이벤트 종류는 id만 싣고 본문은 구독마다 켬**으로 해요. |
| O3 | 비공개 · DM · 기밀 채널 | 비공개 채널은 그 채널을 골라 건 구독에서만 허용(채널에 안내 한 줄)하고, DM · 그룹 DM · 기밀 채널은 걸 수 없어요. |
| O4 | 채널 구독 권한 | 채널 구독은 사람 소유자 · 관리자만 만들 수 있어요. |
| O5 | Slack · Discord 꼴 | Slack과 Discord 둘 다 고유 꼴을 지원해요. |
| O6 | 서명 비밀 보기 | 서명 비밀은 만들 때 한 번만 보여 주고, 다시 만들기 · 시험 보내기를 쉽게 해요. |

---

## planner가 정한 것 (처음 값 · 세부 규칙)

owner 결정 밖에서 planner가 제안 · 정리한 처음 값과 세부 규칙이에요.

| # | 항목 | 처음 값 · 세부 규칙 |
|---|---|---|
| P1 | 봉투와 헤더 | `oort.event.v1`(유일 `id`, `actor.kind=service`, `origin`, `seq`), 구독별 판 번호(v0 호환), `X-Momo-Event-Id` · `-Attempt` · `-Redelivery`. |
| P2 | 이벤트 1·2단계 목록과 생산 위치 | 1단계(`ping`, `mention.created`, `approval.*`, `work.session.status_changed`, `message.created`, `signal.*`, `system.signal.paused`, `work_item.*`, `subscription.disabled`) · 2단계 분리, 새 종류는 Rust outbox 한 곳에서 적재. |
| P3 | 비공개 채널 멤버십 · 주인 없는 구독 | 비공개 채널 구독은 그 채널 안의 공간 관리자만 단일 채널로 생성 · 조회 · 관리(채널 밖은 `404`/가림, ADR-0229 `R19` 정합). 비공개 채널 · DM 유래 이벤트(`mention.created` · `approval.*` · `work.session.status_changed` · `work_item.*` · `signal.*` · `system.signal.paused`)의 워크스페이스 구독 제외, 채널 안 공간 관리자 0명 시 자동 멈춤 + 채널 이름/id 가린 알림. |
| P4 | 회전 겹침 · 자동 끄기 · 기록 · 보관 · 상한 | 서명 비밀 회전 시 **24시간 신·구 서명 겹침**, `410` 즉시 끄기, `429` 비계산(`Retry-After` 재시도), 그 외 실패 10연속 끄기(v0 공통, 설정으로 기존 5xx 5회 복구 가능 · 최소 시간 창은 `W5` 확정), 전달 기록 최근 50건(본문 0) · 7일 보관, 워크스페이스당 구독 20개 · 구독당 초당 1건 늦추기 · 본문 256KiB. |
| P5 | Slack · Discord 보호 규칙 | 허용 호스트 고정, 주소 봉인 저장(끝 4글자 마스킹), Slack `&`/`<`/`>` 이스케이프 · 본문 오류 문자열 판정, Discord `allowed_mentions.parse=[]` · `X-RateLimit-*` 준수 · 401/403 비재시도. |

---

## 바깥 서비스 사실 (Slack · Discord 공식 문서 원문 확인, 읽은 날 2026-12-10)

공식 문서 원문을 직접 읽어 확인한 값만 적어요(실제 호출은 `runtime-unverified`).

1. **Slack Incoming Webhook** `[공식 원문 2026-12-10]`: 주소 `https://hooks.slack.com/services/…`(공공용 `slack-gov.com` 별도), `text` 필수(`no_text`) + `blocks`(50개, `section.text` 3,000자 · `fields` 10×2,000자 · `header` 150자, `attachments` 100개; `text` 4,000자 권장 · 40,000자 절단은 `chat.postMessage` 기준 `[부분 확인]`), 채널/이름/아이콘 덮어쓰기 불가, 성공 `200` + `ok`, 채널당 초당 1건(짧은 몰림 허용) · `429` + `Retry-After`(초), 오류 코드 변경 기록(2016-05-17): `400`(`invalid_payload` · `user_not_found`) · `403`(`action_prohibited`) · `404`(`channel_not_found`) · `410`(`channel_is_archived`) · `500`(`rollup_error`), `&`/`<`/`>` HTML 엔티티 치환 필수, 유출 시 Slack 자동 폐기. (`docs.slack.dev/messaging/sending-messages-using-incoming-webhooks` · `…/apis/web-api/rate-limits` · `…/changelog/2016-05-17-changes-to-errors-for-incoming-webhooks` · `…/reference/block-kit/blocks` · `…/messaging/formatting-message-text` · `…/govslack`)
2. **Discord Webhook** `[공식 원문 2026-12-10]`: 바탕 `https://discord.com/api` + `POST /webhooks/{id}/{token}`(옛 `discordapp.com`은 2023-10-17부터 전역 호출 제한, `discord.com` 사용 권고), `content`(2,000자) · `embeds`(10개) 등 중 하나 이상 필수, 카드 한도(`title` 256 · `description` 4,096 · `fields` 25 · `field.name` 256 · `field.value` 1,024 · `footer.text` 2,048 · `author.name` 256 · 총합 6,000자, 초과 400), `wait=false`(기본)는 `204`이며 미저장 오류를 반환하지 않음(`wait=true`는 저장 확인 후 본문 반환), 웹훅은 기본 사용자 멘션만 풀며 `"allowed_mentions": {"parse": []}`로 전면 억제, 웹훅 전용 호출 제한 숫자는 미공개(`X-RateLimit-*` · `Retry-After`/`retry_after` 준수), `404` 재사용 금지, `401`/`403`/`429` 10분당 10,000건 시 IP 임시 제한, 유효 `User-Agent` 필수, 주소 보유자는 인증 없이 `PATCH`/`DELETE` 가능. (`docs.discord.com/developers/resources/webhook` · `…/resources/message` · `…/topics/rate-limits` · `…/reference` · `…/change-log`)

---

## 미확인

- **Slack 폐기/삭제 웹훅의 실제 상태 코드 · 본문과 OAuth URL 경로**: `no_service` · `no_active_hooks` · `no_service_id` · `no_team` · `team_disabled`의 HTTP 상태 코드는 공식 문서에 없고, OAuth 흐름으로 발급된 Slack Incoming Webhook URL이 항상 `hooks.slack.com/services/...` 경로를 유지하는지도 실측이 필요하므로 `A1`에서 함께 확인해요(`M6`).
- **Discord `User-Agent`와 `wait=true` 실측**: 현재 sender의 `User-Agent`(`momo-outbound-webhook/1`)가 Cloudflare에서 통과하는지, `wait=true` 전환 시 지연과 응답 크기가 어떤지 `A1`에서 실측해요(`M7`).
- **Discord 시험판 호스트(`ptb.` · `canary.`)**: 공식 문서에 기재가 없어 허용 목록에 넣지 않아요.
- **`message.created` 보내기 지연 실측**: 구독 0 · 1 · 20개일 때 보내기 트랜잭션 지연은 아직 재지 않았어요(`W4` 수용 기준에서 측정).
- **자동 끄기 시간 창 조건**: 연속 10회 실패와 함께 「첫 실패부터 N분」 조건을 병행할지 여부는 `W5`에서 숫자로 확정해요.
- **모든 상한 · 보관 기간 숫자(구독 20개 · 10회 · 50건 · 7일 · 초당 1건)**: 실측 전 처음 값이에요.
