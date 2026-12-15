# ADR-0109: Unread/read-state — 서버 단일 진실과 경량 점등 계약

- Status: **Accepted** (2026-07-13, 성재 — UI Wave 2(unread 배지·순회) 해금. 구현 티켓은 Wave 1 랜딩 후 발급)
- 관련: UX 바이블 P6(부팅 최소 페이로드)·P7(unread가 곧 제품)·P8(알림 예산)·P11(키보드 순회), ADR-0110(roster/realtime 세션 발견), `schema_v0.sql` `read_state`
- 소비처: UI 고도화 Wave 2 (unread 배지·순회 UI). Wave 1(셸/스위처/타임라인)은 이 ADR에 의존하지 않는다.
- 포인터(2026-12-15, #7507, **Accepted**): 읽음 여부를 드러내지 않는 멘션 재알림 기준(D3 read receipt 비목표 유지)의 단일 정본은 [ADR-0199 증보 3](0199-inbox-projection.md#mention-renotify)이다.
- 포인터(2026-12-15, `#7519`, `LA-E0`, **Accepted** 2026-12-15 owner 승인): 내 작업 1개 실시간 표시(iOS Live Activity)는 [ADR-0204 증보 8](0204-phone-notifications-v2.md#live-activity-my-work)이 별도 `apns-push-type: liveactivity` 경로로 정한다. `read_state` · `unread_badge` · D6 배지 동기화 푸시(`badge_sync`)를 읽거나 건드리지 않으며 `aps.badge`를 싣지 않는다. 본문 D1~D6은 바꾸지 않았다.

## Context

- `read_state` 테이블은 schema_v0부터 존재한다(`(workspace_id, member_id, channel_id) → last_read_seq, last_read_at`, RLS FORCE). 그러나 서버 API·클라이언트 UI가 없어 "안 읽음"이라는 제품의 1급 상태(P7)가 비어 있다.
- 10인 내부 팀 테스트에서 채널이 2개 이상이 되는 순간, unread 없는 메신저는 사용 불가에 가깝다. Wave 2 UI 착수 전에 서버 계약을 먼저 고정해야 한다.
- 불변식 준수: Postgres=SoT, 모든 user-visible write는 REST→PG→outbox→relay, 순서 권위는 `message.seq`, 에이전트=`member`(에이전트 read cursor도 동일 모델).

## Decision (Proposed)

### D1. 읽음 커서는 서버 `read_state.last_read_seq`가 단일 진실이다
클라이언트 로컬 추정(마지막 뷰포트 등)은 표시 최적화일 뿐, 진실은 항상 서버 커서다. 디바이스가 늘어도(맥/모바일/재설치) 읽음 상태는 따라온다.

### D2. 부팅 점등은 경량 벌크 API 하나로 한다 (P6)
`GET /v1/workspaces/:ws/read-state`
→ 멤버 자신의 전 채널 `{channel_id, last_read_seq, latest_seq, unread_count, mention_count}` 배열 1회 응답.
- `latest_seq`는 채널 head, `unread_count = max(0, latest_seq - last_read_seq)` 서버 계산(클라 재계산 금지).
- `mention_count`는 `last_read_seq` 이후 메시지 중 자신을 멘션한 것의 수. v0 판정은 서버 저장 시점의 mention 파싱 결과를 사용한다(별도 mention 인덱스는 구현 티켓에서 채택 여부 결정 — 스키마 신설 시 신규 numbered migration, `schema_v0.sql` 불변).
- 메시지 본문은 싣지 않는다. 부팅 페이로드 예산의 1순위 원칙 유지.

### D3. mark-read는 REST 단일 쓰기 경로 + 단조 증가 가드
`PUT /v1/workspaces/:ws/channels/:ch/read-state` body `{last_read_seq}`
- 서버는 `GREATEST(현재값, 요청값)`으로만 갱신(후퇴 금지, idempotent·재시도 안전).
- actor binding: bearer 주체 자신의 커서만 갱신 가능(요청 body에 member 지정 없음). 에이전트 bearer도 동일 규칙.
- 갱신 성공 시 outbox `read_state` 이벤트 → relay → 같은 멤버의 다른 디바이스 개인 채널로 전파(cross-device 배지 동기화). 타 멤버에게는 브로드캐스트하지 않는다(읽음 여부는 v0에서 프라이버시 — read receipt는 명시적 non-goal).

### D4. mark-read 트리거는 클라이언트 뷰포트 기준, 서버는 정책 없음
클라는 "채널 뷰포트에 메시지가 실제 렌더된 시점"의 최고 seq를 debounce(≈1s)해 PUT한다. 서버는 트리거 정책을 강제하지 않는다(P9의 단순 멘탈모델 — 판정 로직은 한 곳, 여기서는 클라 렌더 사실).

### D5. unread 의미론 v0 범위
- 채널 단위 unread/mention 배지만. 스레드 단위 unread(P12), muted 채널 배지 억제, keyword 알림은 명시적 후속(v1+).
- Slack 문법 승계: 배지 = unread 있음(굵게) + mention 수(숫자). 순회(`⌥⇧↑↓`, 2026-07-13 스펙 변경 — 시스템 텍스트 선택 단축키 불가침)는 Wave 2 UI 티켓 소관.
- 에이전트 멤버의 커서도 동일 테이블·API를 쓴다. 에이전트 컨텍스트 주입("어디까지 읽었나")이 같은 진실을 공유하게 되는 것이 agent-native 이득이다.

## Consequences

- (+) 디바이스/재설치 무관 일관 배지, 부팅 1-call 점등, 에이전트·사람 동일 모델.
- (+) outbox 경로 재사용으로 새 전송 채널 불필요(Centrifugo 전송전용 불변).
- (−) 채널·멤버 곱 만큼 read_state 행 증가 — v0 규모(10인×수십 채널)에서 무시 가능, 인덱스는 기존 `read_state_member_idx`로 충분.
- (−) `mention_count` 서버 계산은 저장 시 mention 파싱 품질에 의존 — 구현 티켓에서 정확도 검증 필요.
- 보류 결정: read receipt(타인에게 읽음 노출), 스레드 unread, muted/notification 정책 연동(P8·P9는 알림 ADR에서).

## 검증 계약(구현 티켓 수용기준 뼈대)

1. 벌크 read-state 응답이 채널 head와 일치하고, 메시지 append 후 unread_count가 서버 재계산으로 증가.
2. mark-read 후퇴 시도(낮은 seq PUT)가 no-op이고 200 idempotent.
3. actor mismatch(타인 커서 갱신 시도)가 403.
4. outbox `read_state` 이벤트가 같은 멤버 개인 채널로만 발행.
5. RLS: 워크스페이스 밖 read_state 접근 불가.

---

# 증보 — 숫자만 바꾸는 조용한 배지 동기화 푸시 (Accepted, #7494)

- Status: **Accepted** (2026-12-15 owner 승인 — 본문 D1~D5의 Accepted 결정은 바꾸지 않는다.)
- 관련: 본문 D3(cross-device 배지 동기화), ADR-0120 D2-A(id-only 내용 비유입)·A-6(relay 우선 순차 배포), ADR-0206 D15(`push_system` 피드)

## 배경

- 데스크탑이나 웹에서 메시지를 읽으면 `read_state` 실시간 이벤트가 개인 채널(`user:read-state#<member_id>`)로 발행되지만, 백그라운드에 있는 iOS 앱은 실시간 연결이 끊겨 이를 받지 못한다.
- 결과적으로 홈 화면 앱 아이콘 배지가 마지막 알림 푸시의 숫자에 그대로 머물고, 앱을 다시 열어 `GET /read-state`를 받기 전까지 내려가지 않는다.

## 계약 (D6. 숫자만 바꾸는 배지 전용 푸시 — 배지 전용 푸시(alert 종류, 글 없음))

### 1. 실리는 것 — 안 읽은 수 하나뿐
- APNs 요청 헤더: `apns-push-type: alert`, `apns-priority: 5`, `apns-collapse-id: b:<device_id>`(같은 기기의 이전 숫자 푸시를 덮는다).
  - 배지 전용 푸시(alert 종류, 글 없음)다. `apns-push-type: background`(`content-available`) 푸시는 Apple 문서상 아이콘 숫자를 바꾸는 데 쓰이지 않아 실기기에서 숫자가 안 바뀔 수 있으므로 쓰지 않는다.
  - 최선(best-effort) 수렴이다: 프로세스 메모리 캐시에 좁은 빈틈이 있고(재시작 · 동시 처리 사이), notifier 복제 수만큼 상한(멤버당 5초 창 · 서버 분당 예산)이 늘어난다.
- APNs JSON 본문: `{"aps":{"badge":<unread_badge>}}` 만 싣는다.
  - `alert` · `sound` · `content-available` · `category` · `thread-id` · `mutable-content` · `momo` 객체는 **모두 생략**한다.
  - 글 내용 · 채널 이름 · 채널 ID · 메시지 ID · 보낸 사람 이름/핸들은 0개다.
  - `mutable-content`가 없으므로 iOS Notification Service Extension(NSE)이 깨어나지 않고, 글 · 소리가 없어 자리표시자 배너나 알림 센터의 빈 항목이 남지 않는다(`alert` 객체 자체가 없다).
- 서버(`momo-notifier`) → 릴레이(`momo-push-relay`) 와이어는 기존 닫힌 봉투 `momo.push.dispatch.v2`를 그대로 쓰며, 10번째 reason `badge_sync`와 기존 카테고리 `momo.system`을 짝짓는다.
  - `channel_id` · `message_id` · `thread_id`는 nil-UUID 센티널(`00000000-0000-0000-0000-000000000000`)로 고정하며, 릴레이 검증기(`validate`)가 `reason == "badge_sync"`일 때 `device_platform == "ios"`, `category == "momo.system"`, 세 ID의 nil-UUID, `approval_id` 부재를 강제한다(fail-closed).
  - 아이콘 숫자의 정의는 서버 `unread_badge`(`momo_push::unread_badge`) 그대로이며 바꾸지 않는다.

### 2. 보내는 때 — 읽음으로 커서가 전진해 숫자가 바뀐 때
- 생산자(`momo-messaging::update_read_cursor_with_intent_in_tx`): `last_read_seq`가 실제로 전진(`advanced == true`)했고 해당 멤버에게 활성 human iOS `push_token`이 존재할 때, 같은 트랜잭션 안에서 `outbox`의 기존 `push_system` 피드(`reason = "badge_sync"`, `channel_id` 생략)에 행을 1건 넣는다.
  - 커서가 움직이지 않은 중복/후퇴 요청이나 ADR-0178 마크(`marked_unread_before_seq`)만 바뀐 요청에는 발행하지 않는다.
- 소비자(`momo-notifier`): `with_tenant_tx` 안에서 현재 `unread_badge`를 계산해, 각 iOS 토큰에 **바로 앞에 성공(APNs 200) 보낸 배지 숫자와 같으면 보내지 않는다.**
  - 일반 메시지 푸시(`push_candidate`), 시험 알림(`test_notification`), 배지 동기화(`badge_sync`) 모두 APNs 200 응답 시 해당 `(workspace_id, member_id, token_id)`의 마지막 발송 배지를 갱신한다.
  - 노티파이어 재시작 직후 캐시가 비어 있으면(모름) 1회 발송해 기기와 맞춘 뒤 숫자를 기억한다.

### 3. 모으기와 상한 — 멤버당 5초 창, 서버 예산 공유
- **배치 내 합치기**: 한 번의 `push_system` 배치에 같은 `(workspace_id, member_id)`의 `badge_sync` 행이 여러 개 들어오면 가장 최신 1건만 처리하고 나머지는 즉시 완료 처리한다.
- **멤버당 시간 창(5초)**: 같은 `(workspace_id, member_id)`에 대해 직전 발송 시각으로부터 `BADGE_SYNC_COALESCE_WINDOW_SECS = 5`초 안에는 추가 발송하지 않는다.
  - 창 안에 들어온 첫 후속 행은 `available_at`을 창 끝(`now() + 남은 초`)으로 1건만 미루어(`defer_push_system`, 재시도 횟수 미차감) 연달아 읽은 뒤 최종 `unread_badge`로 수렴시킨다.
  - 같은 창 안에 이미 미뤄 둔 행이 있으면 그 뒤 행들은 즉시 완료 처리로 접는다.
- **토큰 · 서버 상한**: 멤버당 최근 갱신 순 최대 `SYSTEM_PUSH_MAX_TARGETS`(5)개 활성 iOS 토큰까지만 보내고, 서버 전체 best-effort 분당 예산(`NOTIFIER_BULK_PUSH_PER_MINUTE`, 기본 30)을 `thread_reply` · `test_notification`과 공유한다. 생성 후 `300`초가 지난 묵은 행은 폐기한다.
- **best-effort**: `push_dispatch_log`에 기록하지 않으며(로그 비대화 및 구 릴레이 400의 진단 오탐 방지), 릴레이 429·5xx·전송 실패 시 재시도하지 않는다. APNs 410/`BadDeviceToken`/`DeviceTokenNotForTopic`은 기존과 동일하게 `push_token.invalidated_at`을 기록해 죽은 토큰을 무효화한다.

### 4. 받는 곳 — 그 멤버의 활성 iOS 디바이스만
- 대상 조회(`momo_push::ios_badge_sync_targets`)는 `workspace_id` + `member_id` + `member.kind = 'human'` + `member.status = 'active'` + `member.deleted_at IS NULL` + `push_token.invalidated_at IS NULL` + `device.platform = 'ios'`를 모두 만족하는 토큰만 고른다(RLS + 명시 `workspace_id` 이중 방어).
- macOS · 안드로이드 · 다른 멤버 · 다른 워크스페이스 · 에이전트 · 무효화된 토큰은 0건이다.
- 읽은 디바이스 자체를 제외하는 최적화는 허용되며, v1에서는 별도 디바이스 세션을 `PUT read-state`에 싣지 않고 활성 iOS 토큰 전체에 보낸다. 폰 앱이 포그라운드에 있을 때 배지 전용 푸시(alert 종류)가 `willPresent`로 전달되더라도 본문이 비고 badge만 있으면 배너 · 알림 센터 목록 · 소리를 모두 숨긴다(`foregroundPresentation.ts`).

### 5. 배포 순서
- ADR-0120 A-6과 동일하게 **릴레이(`momo-push-relay`) 먼저 → 노티파이어(`momo-notifier`) → API(`momo-server`) → 폰 앱(`clients/mobile`)** 순서로 배포한다. 구 릴레이가 `badge_sync`를 400으로 거절해도 노티파이어는 재시도·토큰 무효화·진단 오염 없이 건너뛴다.

### 6. 검증 계약
1. 읽음으로 `unread_badge`가 바뀌면 그 멤버의 활성 iOS 토큰에 `badge_sync` 1건(수 = 새 `unread_badge`).
2. 바로 앞에 보낸 숫자와 같으면 0건.
3. 5초 안에 연달아 읽으면 창 안 발송은 1건이고, 창 끝에서 최종 `unread_badge`로 수렴.
4. APNs 본문에는 `aps.badge`만 있고(헤더 `apns-push-type: alert`, `apns-priority: 5`) 글 내용 · 채널 이름 · 사람 이름 · `alert` · `sound` · `content-available` · `momo`는 0개.
5. 다른 워크스페이스 · 다른 멤버 · macOS 토큰에는 0건(테넌트 경계 · RLS).
6. 폰 포그라운드/알림 센터에서 배지 전용 푸시가 빈 알림을 남기지 않음(실기기는 `runtime-unverified`, owner 기기 확인).

---

# 증보 — 멘션 재알림과 D3 읽음 비공개 경계 (Accepted, #7507)

- Status: **Accepted** (2026-12-15 밤 검수 장 Q-1 다 — 이번 승격에 재알림 · QA 진척 알림 둘 다 포함 및 원칙 승인: 보낸 사람이 자기 글에 한 번 · 작성 24시간 뒤 ~ 7일 · 안 읽은 사람 받은편지함에만 · 보낸 사람에게 읽음 여부를 알리지 않음. API · 저장 세부 계약은 [ADR-0199 증보 3](0199-inbox-projection.md#mention-renotify)의 구현 규칙이다. 본문 D1~D5와 D6의 Accepted 결정은 바꾸지 않는다.)
- 단일 정본: [ADR-0199 증보 3](0199-inbox-projection.md#mention-renotify) (대상 자격 R1 · 횟수 상한 및 추론 방어 비교 표 R2 · 수신자 본인 조회 R3 · API R4 · 최소 저장/7일 보존/RLS FORCE R5 · 구버전 호환 및 비변경 축 R6 · 구현 검증 계약 R7 · ADR-0100 거버넌스 및 독립 검수 조건).

## D3 경계 유지 (read receipt 비목표)

- 본문 D3의 **타 멤버에게 읽음 여부 비공개(read receipt는 명시적 non-goal)** 원칙은 멘션 재알림에서도 예외 없이 유지한다.
- 재알림 요청 쓰기(`POST /v1/workspaces/{ws}/messages/{messageId}/mention-renotify`)는 `read_state`를 읽지도 쓰지도 않으며, 수신자가 이미 읽었는지와 무관하게 객관적 원문 자격·한도만 확인해 저장하고 동일한 `202 Accepted`를 돌려준다.
- `read_state.last_read_seq` 비교(`COALESCE(rs.last_read_seq, 0) < m.seq`)는 오직 **수신자 본인**의 받은함 조회(`GET /v1/workspaces/{ws}/inbox`)에서만 수행하며, 발신자·관리자·공개 타임라인에 결과를 노출하지 않는다.
- `read_state.last_read_seq` · `mention_count` · 채널 배지 · D6 `badge_sync` 푸시는 멘션 재알림으로 변경하지 않는다.
