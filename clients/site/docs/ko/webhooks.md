---
title: 웹훅
description: 외부 서비스가 채널에 메시지를 보내는 「채널로 들어오는 주소」와, 워크스페이스에서 일어난 일을 외부 주소로 보내는 「밖으로 보내는 알림」을 정리했어요.
status: done
checked: 2026-12-21
sources:
- docs/api/openapi.yaml
- server-rust/crates/momo-webhook/src/lib.rs
- server-rust/bins/momo-server/src/routes/webhooks.rs
- server-rust/bins/momo-server/src/routes/webhook_ingress.rs
- server-rust/bins/momo-server/src/routes/event_subscriptions.rs
- server-rust/bins/momo-server/src/config.rs
- server-rust/crates/momo-webhook/src/crypto.rs
- server-rust/crates/momo-webhook/src/payload.rs
- server-rust/crates/momo-webhook/src/raw_json.rs
- server-rust/crates/momo-webhook/src/raw_payload.rs
- server-rust/crates/momo-webhook/src/ingress.rs
- server-rust/crates/momo-webhook/src/installations.rs
- server-rust/bins/momo-server/src/routes/github_ingress.rs
- server-rust/crates/momo-webhook/src/github.rs
- server-rust/crates/momo-webhook/src/subscriptions.rs
- server-rust/crates/momo-webhook/src/outbound.rs
- server-rust/bins/momo-webhook-sender/src/delivery.rs
- server-rust/bins/momo-webhook-sender/src/lib.rs
- server-rust/bins/momo-webhook-sender/src/config.rs
- server-rust/crates/momo-outbox/src/relay.rs
- server-rust/crates/momo-outbox/src/webhook.rs
- server/Migrations/289_event_subscription_private_channel.sql
- clients/web/src/features/settings/WebhookSection.tsx
- clients/web/src/features/settings/EventSubscriptionSection.tsx
---

웹훅은 방향이 둘이에요. 「채널로 들어오는 주소」(웹훅)는 외부 서비스가 채널에 메시지를 보낼 때 쓰고, 「밖으로 보내는 알림」(이벤트 구독)은 워크스페이스에서 일어난 일을 외부 주소로 보내요. 둘 다 워크스페이스 소유자나 관리자가 AI › 외부 연결에서 만들어요.

## 채널로 들어오는 주소

들어오는 주소(`POST /v1/workspaces/<워크스페이스 id>/webhooks`)는 세 가지 받는 꼴(`native`, `slack_compatible`, `raw_json`)을 지원해요. 들어온 메시지는 전용 작성자 이름으로 사람이 보낸 메시지와 같은 방식으로 채널에 저장돼요.

| 방식 | 주소 | 확인하는 것 |
|---|---|---|
| oort 서명 | `POST /v1/webhooks/<워크스페이스 id>/<설치 id>` | HMAC-SHA256 서명, 보낸 시각, 전달 id |
| Slack 호환 | `POST /hooks/<토큰>` | 주소 안의 비밀 토큰 |
| 있는 그대로(JSON) | `POST /hooks/<토큰>` | 주소 안의 비밀 토큰 |

GitHub 저장소 알림은 이 세 가지 채널별 들어오는 주소와 별도 경로인 아래 [GitHub](#github) 연결로 받아요.

### oort 서명

`native` 방식은 요청에 헤더 다섯 개를 붙여요. 서명 비밀은 만들 때나 교체할 때 한 번만 보여 주고 서버에 평문으로 저장하지 않아요.

| 헤더 | 값 |
|---|---|
| `X-Momo-Signature-Version` | `v1` |
| `X-Momo-Key-Id` | 웹훅을 만들 때 받은 키 id |
| `X-Momo-Timestamp` | 보내는 시각(유닉스 초). 서버 시각과 5분 넘게 다르면 `401`로 거절해요 |
| `X-Momo-Delivery-Id` | 전달마다 새 값. 같은 값으로 다시 보내면 처음 결과를 돌려줘요 |
| `X-Momo-Signature` | `v1=` 뒤에 서명(16진수) |

서명은 주소를 만들 때 받은 비밀값을 키로, 아래 일곱 줄을 줄바꿈으로 이은 문자열의 HMAC-SHA256을 구한 값이에요.

```text
v1
POST
/v1/webhooks/<워크스페이스 id>/<설치 id>
<설치 id>
<X-Momo-Timestamp 값>
<X-Momo-Delivery-Id 값>
<본문의 SHA-256, 16진수>
```

본문은 JSON 객체이고 `text`가 꼭 있어야 해요. `event_type`(1자에서 120자)과 `metadata`(문자열 값 32개까지, 값당 1,000자까지)는 넣어도 되고, 그 밖의 필드는 `400`으로 거절해요. 본문은 256KiB(262,144바이트)까지(초과 시 `413`), 글은 40,000자까지예요.

```json
{
  "text": "배포가 끝났어요",
  "event_type": "deploy.finished",
  "metadata": {"env": "prod"}
}
```

### Slack 호환

`slack_compatible` 방식은 Slack의 수신 웹훅(Incoming Webhooks)을 쓰던 도구가 주소만 바꿔 그대로 쓸 수 있어요. 주소 자체가 비밀이라 만들 때 한 번만 보여 주고, 서버는 토큰의 SHA-256 해시만 저장해요.

`text`와 예전 방식의 `attachments`(20개까지, 첨부당 `fields` 20개까지)를 받고 본문은 256KiB(262,144바이트)까지예요. `blocks`가 있으면 `400`으로 거절해요.

```json
{
  "text": "배포가 끝났어요",
  "attachments": [
    {
      "title": "릴리스 v1.2",
      "text": "모든 검사가 통과했어요"
    }
  ]
}
```

### 있는 그대로(JSON)

`raw_json` 방식은 외부 도구의 자체 JSON을 그대로 받아요. Slack 호환과 같은 `POST /hooks/<토큰>` URL 비밀 방식을 쓰며 토큰은 해시로만 저장해요.

- 객체 형식과 한도: 최상위는 JSON 객체여야 해요(배열 · 원시값 · 빈 본문은 `400`). 본문 크기는 65,536바이트(64KiB)까지이고 넘으면 `413`으로 거절해요. 중첩 깊이 8(최상위 객체가 깊이 1), 전체 키 128개(중복 키 포함), 배열당 원소 50개, 키 이름 128자를 넘으면 구조를 잘라 받지 않고 `400`으로 거절해요. 개별 문자열 값이 1,000자를 넘으면 잘라내고 끝에 `… [truncated]` 표시를 붙여요.
- 저장 전 비밀 가림: 서버가 문자열을 자르고 요약을 만들기 전에 키 이름(비밀번호 · 토큰 · 비밀키 · 인증 · 연결 문자열 계열)과 값 무늬(개인 키 PEM, URL 인증 정보, Bearer · Basic 인증, 알려진 토큰 접두사, JWT, 인라인 비밀 등)를 찾아 `[REDACTED]`로 가려요. 문자열 안에 담긴 JSON 객체나 배열도 최대 2겹까지 같은 규칙으로 풀어서 가리고, 2겹이나 상한을 넘으면 문자열 전체를 `[REDACTED]`로 바꿔요. 가리지 않은 원문은 DB나 로그에 남기지 않아요.
- 채널 요약과 원문 접근 제한: 채널에는 가린 JSON으로 만든 평문 요약(최대 1,000자, 상위 필드 8개까지, 값당 120자)만 올라가며 멘션 · 명령 · 마크다운 · 링크 미리보기는 비활성화돼요. 가린 원문 JSON은 메시지 본문과 분리된 저장소에 30일 동안 보관한 뒤 지워요(요약 글은 남아요). 원문 조회(`GET /v1/workspaces/<워크스페이스 id>/messages/<메시지 id>/webhook-payload`)는 로그인한 사람의 전체 앱 세션이면서 활성 워크스페이스 멤버이고 해당 채널의 현재 멤버인 경우에만 열려요(에이전트 · 개발자 토큰 · 푸시 경로 불가, 응답은 `Cache-Control: no-store` · `Pragma: no-cache`). 채널을 나갔거나 메시지가 삭제됐거나 30일이 지나 만료되면 모두 `404`를 돌려줘요.

```json
{
  "event": "deploy.finished",
  "title": "프로덕션 배포 완료",
  "service": "api",
  "status": "ok"
}
```

### 시험 신호와 받기 기록

- 시험 신호(`POST /v1/workspaces/<워크스페이스 id>/webhooks/<설치 id>/test`, 응답 `201`): 활성 주소의 채널에 서버가 시험 표식(`props.webhook_test = true`)을 붙인 시험 글 1건(`[이름] Test signal`)을 올리고, 받기 기록에 `outcome`을 `test`로 남겨요. 에이전트 실행 · 업무 · PR은 만들지 않고, 응답에 해당 방식의 자리 표시자 요청 예시(`requestExample`)를 함께 돌려줘요. 받기가 멈춰 있거나 폐기된 주소에서는 `409`로 거절해요.
- 최근 50건 받기 기록(`GET /v1/workspaces/<워크스페이스 id>/webhooks/<설치 id>/receipts`): 주소마다 최근 50건을 최신순으로 돌려줘요. 인증을 통과한 요청의 성공과 거절(`accepted`, `paused`, `body_too_large`, `rate_limited`, `duplicate`, `invalid_payload`, `test`)을 모두 남기고, 인증에 실패한 요청은 기록하지 않아 무인증 폭주가 기록을 밀어내지 못해요. 응답에는 시각(`receivedAtMs`), 결과(`outcome`), 본문 크기(`bodyBytes`), 가린 수(`redactedCount`), 선택적 `signalId` 다섯 개 메타데이터만 담고, 요청 본문 · 헤더 · URL 토큰 · 서명 비밀은 저장하거나 돌려주지 않아요.

### 멈춤, 다시 켜기와 주소 교체

- 받기 멈춤과 자동 실행 멈춤의 차이: `PATCH /v1/workspaces/<워크스페이스 id>/webhooks/<설치 id>`로 두 상태를 따로 조절해요. 받기 멈춤(`ingressStatus: "paused"`)은 외부 요청 자체를 막아 인증을 통과한 요청에 `404`(`webhook address is not receiving`)로 거절하고 채널 글 · 신호 · 실행을 만들지 않아요(서명이 틀린 요청은 `active`와 같은 `401`을 돌려줘 상태를 숨겨요). 자동 실행 멈춤(`automationPaused: true`)은 받기와 채널 글은 그대로 두고 에이전트 자동 실행(일감 생성)만 멈춰요.
- 다시 켜기와 폐기: 받기 멈춤은 `ingressStatus: "active"`로, 자동 실행 멈춤은 `automationPaused: false`로 다시 켤 수 있어요. 폐기(`DELETE /v1/workspaces/<워크스페이스 id>/webhooks/<설치 id>`)는 되돌릴 수 없고, 폐기된 주소에 설정 변경 · 교체 · 시험을 요청하면 `409`를 돌려줘요.
- 주소 교체 두 방식(`POST /v1/workspaces/<워크스페이스 id>/webhooks/<설치 id>/rotate`): 새 서명 비밀(`native`)이나 새 URL 토큰(`slack_compatible`, `raw_json`)을 발급해 한 번만 보여 줘요(`Cache-Control: no-store`, `Pragma: no-cache`). 24시간 겹침(기본 `overlapSeconds: 86400`, API는 `0`초부터 `604800`초까지 지정 가능)을 고르면 겹치는 동안 새 값과 옛 값이 함께 동작하고, 즉시 끊기(`overlapSeconds: 0`)를 고르면 옛 값을 바로 막아요. 겹침 시간이 지나거나 즉시 끊기로 만료된 옛 키 · 옛 주소로 보내면 없는 주소 · 폐기된 주소와 똑같이 `404`로 거절해요.

### 반복 요청과 채널 권한 제한

- 반복 요청(중복과 속도 제한): 처음 접수되면 `201`(`duplicate: false`)을 돌려줘요. `native`에서 같은 `X-Momo-Delivery-Id`가 다시 오거나, `slack_compatible` · `raw_json`에서 같은 본문이 같은 5분 구간 안에 다시 오면 메시지를 새로 만들지 않고 처음 접수 결과와 함께 `200`(`duplicate: true`)을 돌려줘요. 설치당 요청 한도(기본 창당 60회)를 넘으면 `429`와 `Retry-After` 헤더를 돌려줘요.
- 보관 채널과 비공개 채널 권한 제한: 들어오는 주소는 워크스페이스의 사람 소유자나 관리자만 만들고 관리해요(사람 관리자가 아니면 `403`). 대상 채널은 보관되지 않은 공개 채널이거나 요청한 관리자가 활성 멤버인 보관되지 않은 비공개 채널만 가능해요. DM · 그룹 DM · 보관된 채널 · 참여하지 않은 비공개 채널에 생성하면 모두 `404`로 거절해요. 비공개 채널 주소는 그 채널의 활성 멤버가 아닌 관리자에게 목록에서 숨기고, 수정 · 교체 · 폐기 · 받기 기록 · 시험을 직접 호출해도 `404`로 존재를 숨겨요. 이미 주소가 있는 채널이 나중에 보관되면 목록에서 빠지고 외부 요청도 `404`로 거절해요.

### GitHub

GitHub 연결은 위의 채널별 들어오는 주소(`native`, `slack_compatible`, `raw_json`)와 별도 경로인 `POST /v1/integrations/github/webhook`으로 받고 `X-Hub-Signature-256` 서명을 확인해요. 서버 운영자가 GitHub 앱을 등록해 두면, 워크스페이스 소유자나 관리자가 저장소를 채널에 연결해요. 기본으로 PR과 이슈 소식이 오고, 리뷰, 댓글, 체크, 커밋, 릴리스는 골라서 켜요. 메시지는 워크스페이스의 「GitHub」 멤버 이름으로 올라와서, 사람이 쓴 것처럼 보이지 않아요.

## 밖으로 보내는 알림

워크스페이스에서 일어난 일을 외부 HTTPS 주소로 보내요. 워크스페이스마다 구독을 20개까지 만들 수 있고, 범위(`scope`)는 공간 전체(`workspace`)와 채널 선택(`channels`) 가운데 골라요. 채널 범위 스위치가 꺼져 있으면 채널 선택 요청은 409로 거절돼요.

| 이벤트 | 보내는 때 |
|---|---|
| `mention` | 멘션이 생겼을 때 |
| `approval_request` | 승인 요청이 올라왔을 때 |
| `work.status_changed` | 작업 상태가 바뀌었을 때 |
| `message.created` | 범위 안 채널에 글이 올라왔을 때(v1 `oort` 구독 전용 · 기본 id만) |
| `approval.resolved` | 범위 안 채널의 승인 요청이 끝났을 때(v1 `oort` 구독 전용 · 결과만) |
| `subscription.disabled` | 같은 워크스페이스의 다른 구독이 자동으로 꺼졌을 때(v1 `oort` 공간 전체 구독 전용) |

「한 번 이상, 순서 약속 없음」이 원칙이에요. 기존 구독은 `momo.event.v0`과 옛 이름 셋(`mention` · `approval_request` · `work.status_changed`)을 유지해요. 새 `oort` 구독은 `oort.event.v1`을 받고 위 셋을 각각 `mention.created`, `approval.requested`, `work.session.status_changed`로 보내요. 봉투에는 `schema`, `id`, `type`, `workspace_id`, `occurred_at`, `channel`, `actor`, `origin`, `seq`, `data`가 있어요. `actor.kind`는 `human`, `agent`, `service` 중 하나이고, 외부 출처가 없으면 `origin`, 채널 글이 아니면 `seq`가 `null`이에요.

### 구독 범위와 권한

구독은 공간 전체, 공개 채널 여럿, 비공개 채널 한 곳의 세 가지로 나뉘어요.

| 범위 | 전달 대상과 조건 | 권한과 표시 |
|---|---|---|
| 공간 전체 (`workspace`) | 보관되지 않은 모든 공개 채널의 이벤트와 구독 자동 꺼짐 알림 (`channelIds` 빈 배열) | 사람 소유자 · 관리자만 관리, 채널 안내 없음 |
| 공개 채널 (`channels`) | 고른 활성 공개 채널 1곳부터 20곳까지의 이벤트(중복 제거) | 사람 소유자 · 관리자 누구나 관리(채널 미참여도 가능), 채널 안내 없음 |
| 비공개 채널 한 곳 (`channels`) | 고른 활성 비공개 채널 1곳만의 이벤트(다른 공개 · 비공개 채널과 혼합 시 400) | 그 채널 안의 활성 사람 소유자 · 관리자만 관리, 연결 · 해제 · 호스트 변경 시 서버 안내 1줄 |

- 비공개 채널 안팎의 관리자와 비관리자: 사람 소유자 · 관리자만 구독을 만들고 다룰 수 있어요. 일반 멤버 · 게스트 · 채널 관리자 · 에이전트는 모든 관리 경로에서 403으로 거절돼요. 비공개 채널 안의 활성 공간 관리자는 단일 비공개 채널 구독을 만들고 관리할 수 있지만, 채널 밖 공간 관리자에게는 목록에서 숨기고 직접 조회 · 수정 · 삭제 · 전달 기록 · 시험 · 다시 보내기 · 비밀 회전과 비공개 채널 선택을 모두 404로 막아 채널 존재를 감춰요.
- 제외 대상과 보관 · 사후 전환: DM · 그룹 DM · 보관된 채널, 그리고 비공개 채널을 다른 채널과 묶은 선택은 400(`event_subscription_ineligible_channel`)으로 거절돼요. 삭제된 글, 시스템 메시지, 비공개 채널의 구독 안내 줄(`event_subscription_channel_notice`, 받는 호스트만 표시), 연결 도구 표지(`appsUsed` · `apps_used`)가 붙은 글은 어느 구독으로도 나가지 않아요. 만든 뒤 채널이 보관되거나 공개 채널이 비공개로 바뀌면 비공개 승인이 풀리고 새 이벤트 적재와 대기 중인 전달 · 수동 다시 보내기가 모두 중단돼요. 비공개 채널이 공개로 바뀌었다가 다시 비공개가 되어도 자동 복구되지 않아요.
- 담당 관리자 이탈 때의 중단과 재확인 조건: 공간 전체 · 공개 채널 구독을 만든 관리자가 강등 · 정지 · 탈퇴 · 제거로 공간 관리자 자격을 잃으면 구독은 유지하고 모든 활성 공간 관리자의 받은함에 주인 없는 구독 알림(`orphaned`, 구독 id 포함)을 남겨요. 비공개 채널 구독은 채널 안에 다른 활성 공간 관리자가 남아 있으면 그 채널 안 공간 관리자에게만 같은 알림을 보내고, 채널 안 활성 사람 공간 관리자가 0명이 되면 즉시 자동 멈춤(`disabledReason: "no_channel_admin"`)하고 모든 공간 관리자에게 채널 이름 · 채널 id · 구독 id를 가린 알림(`auto_paused_no_channel_admin`)을 남겨요. 멈춘 비공개 채널 구독을 다시 켜려면(`PUT .../event-subscriptions/<구독 id>`, `enabled: true`) 사람 공간 소유자 · 관리자가 먼저 그 비공개 채널의 활성 멤버로 들어가 직접 켜야 하며(채널 밖 관리자는 404), 발송과 수동 다시 보내기 직전마다 채널 종류 · 보관 여부 · 범위 · 비공개 승인 · 삭제 · 연결 도구 표지를 다시 확인해요.

### 새 이벤트와 봉투 예시

세 새 이벤트는 v1 `oort` 구독에서만 고를 수 있어요(`slack` · `discord` · v0 구독은 400, 운영자 스위치가 꺼져 있으면 409).

- `message.created`: 구독 범위에 맞는 활성 공개 채널 또는 단일 승인된 활성 비공개 채널에 올라온 일반 글에서 나가요. 시스템 메시지 · 비공개 구독 안내 줄 · 삭제된 글 · 연결 도구 표지 글은 제외돼요. 기본은 `message_id` · `channel_id` · `seq`만 싣고, 구독의 `includeBody: true`를 켠 경우에만 발송 시점에 `data.body`를 실어요(대기열에는 본문을 저장하지 않아요).
- `approval.resolved`: 구독 범위에 맞는 활성 공개 채널 또는 단일 승인된 활성 비공개 채널의 승인 요청이 끝났을 때 나가요(연결 도구 표지 요청 글 제외). 닫힌 결과 네 가지(`approved` · `rejected` · `expired` · `cancelled`)와 `approval_id` · `channel_id`만 싣고 요청 본문이나 자유 사유는 싣지 않아요. 승인당 한 번만 적재되며 `seq`는 `null`이에요.
- `subscription.disabled`: 같은 워크스페이스의 구독이 받는 곳 사라짐이나 연속 실패(`destination_gone` · `consecutive_failures` · `server_5xx_threshold`)로 자동 꺼졌을 때, 다른 활성 v1 `oort` 공간 전체(`workspace`) 구독으로만 보내요. 채널 범위 구독과 관리자 수동 끄기(`disabled_by_admin`)에는 보내지 않고, 자동 중단된 구독 자신에게는 절대 보내지 않아요. 꺼진 구독의 `subscription_id`와 `reason`만 싣고 `channel` · `origin` · `seq`는 `null`이며, 받는 주소와 서명 비밀은 싣지 않아요.

`message.created` 기본(본문 제외) `oort.event.v1` 예시예요.

```json
{
  "schema": "oort.event.v1",
  "id": "00000000-0000-4000-8000-000000000101",
  "type": "message.created",
  "workspace_id": "00000000-0000-4000-8000-000000000001",
  "occurred_at": "2026-12-21T00:00:00Z",
  "channel": {"id": "00000000-0000-4000-8000-000000000010", "kind": "public"},
  "actor": {"member_id": "00000000-0000-4000-8000-000000000020", "kind": "human"},
  "origin": null,
  "seq": 42,
  "data": {
    "message_id": "00000000-0000-4000-8000-000000000030",
    "channel_id": "00000000-0000-4000-8000-000000000010",
    "seq": 42
  }
}
```

`approval.resolved` `oort.event.v1` 예시예요.

```json
{
  "schema": "oort.event.v1",
  "id": "00000000-0000-4000-8000-000000000102",
  "type": "approval.resolved",
  "workspace_id": "00000000-0000-4000-8000-000000000001",
  "occurred_at": "2026-12-21T00:01:00Z",
  "channel": {"id": "00000000-0000-4000-8000-000000000010", "kind": "public"},
  "actor": {"member_id": "00000000-0000-4000-8000-000000000020", "kind": "human"},
  "origin": null,
  "seq": null,
  "data": {
    "approval_id": "00000000-0000-4000-8000-000000000040",
    "channel_id": "00000000-0000-4000-8000-000000000010",
    "result": "approved"
  }
}
```

다른 공간 전체 구독이 받는 `subscription.disabled` 예시예요(`data.subscription_id`는 자동 중단된 다른 구독의 id예요).

```json
{
  "schema": "oort.event.v1",
  "id": "00000000-0000-4000-8000-000000000103",
  "type": "subscription.disabled",
  "workspace_id": "00000000-0000-4000-8000-000000000001",
  "occurred_at": "2026-12-21T00:02:00Z",
  "channel": null,
  "actor": {"member_id": null, "kind": "service"},
  "origin": null,
  "seq": null,
  "data": {
    "subscription_id": "00000000-0000-4000-8000-000000000099",
    "reason": "destination_gone"
  }
}
```

### 보내는 꼴

구독을 만들 때 보내는 꼴(`format`)을 셋 가운데 하나 고를 수 있어요.

| 꼴 | 허용 주소 | 서명과 주소 보관 |
|---|---|---|
| `oort` (기본) | 공개 HTTPS 주소 | HMAC-SHA256 서명 비밀(생성 시 1회 표시), 주소 원문 표시 |
| `slack` | `https://hooks.slack.com/services/...` (`slack-gov.com` 미지원) | 서명 비밀 없음, 주소 암호화 저장(호스트와 끝 네 글자만 표시) |
| `discord` | `https://discord.com/api/webhooks/...` (`discordapp.com` · `ptb.` · `canary.` 미지원) | 서명 비밀 없음, 주소 암호화 저장(호스트와 끝 네 글자만 표시) |

`slack`과 `discord` 꼴은 서명 비밀이 없고 주소 자체가 비밀이에요. 그래서 서버가 주소를 암호화해 저장하고, 목록 응답 · 화면 · 감사 기록에는 `hooks.slack.com/••••1234` · `discord.com/••••9876`처럼 호스트와 끝 네 글자만 보여요. `discord`는 `/api/v<숫자>/webhooks/<id>/<token>` 형식도 받아요.

- Slack 주소 만들기: Slack 앱에서 Incoming Webhooks를 켜고 받을 채널을 연결해 `https://hooks.slack.com/services/<workspace>/<bot>/<token>` 주소를 발급받아요([Slack 공식 문서](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks), 2026-12-10 확인).
- Discord 주소 만들기: Discord 채널 웹훅을 만들어 `https://discord.com/api/webhooks/<id>/<token>` 주소를 발급받아요([Discord 공식 문서](https://docs.discord.com/developers/resources/webhook), 2026-12-10 확인).

### oort 서명과 비밀 다시 만들기

`oort` 꼴로 보낼 때 붙이는 헤더예요. oort 구독의 서명 시각이 5분 넘게 차이 나면 거절하고, 전달 id를 하루 동안 기억해 중복을 걸러요.

| 헤더 | 값 |
|---|---|
| `X-Momo-Event` | 이벤트 이름 |
| `X-Momo-Delivery` | 전달 id |
| `X-Momo-Event-Id` | 같은 이벤트는 구독이 다르거나 다시 보내도 같은 UUID를 써요. v1의 `id`와 같아요 |
| `X-Momo-Attempt` | 전달마다 1부터 시작하는 시도 번호 |
| `X-Momo-Redelivery` | 수동으로 다시 보낼 때만 `true`. 전달 id는 새로 발급해요 |
| `X-Momo-Timestamp` | 보낸 시각(유닉스 초) |
| `X-Momo-Signature` | `v1=` 뒤에 HMAC-SHA256 서명(16진수). 겹침 기간에는 새 서명, 옛 서명 순으로 쉼표로 이어요 |

받는 쪽은 구독을 만들 때 받은 비밀값을 키로 `<X-Momo-Timestamp 값>.<본문>`의 HMAC-SHA256을 구해 서명과 비교해요. 시각이 서명 안에 들어 있어서, 시각만 바꿔 다시 보내면 서명이 맞지 않아요.

```python
import hashlib
import hmac


def verify(secret: str, timestamp: str, body: bytes, header: str) -> bool:
    signed = timestamp.encode() + b"." + body
    expected = "v1=" + hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(expected, part) for part in header.split(","))
```

서명 비밀은 `POST /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>/rotate`로 다시 만들 수 있어요. 새 비밀은 응답에서 한 번만 보여 주고 서버에 저장하지 않아요.

- 겹치는 시간: 기본 24시간(86,400초)이에요. `overlapSeconds`로 0초(옛 비밀 즉시 차단)부터 최대 7일(604,800초)까지 정할 수 있어요.
- 겹치는 동안 받는 쪽이 할 일: `X-Momo-Signature`에 새 서명과 옛 서명이 쉼표로 함께 와요(`v1=<새 서명>,v1=<옛 서명>`). 쉼표로 나눠 하나라도 맞으면 통과하게 두고, 겹치는 시간이 끝나기 전에 새 비밀로 바꿔 넣어요. 시간이 지나면 새 서명만 보내요.
- `slack`과 `discord` 꼴에는 서명 비밀이 없어서 이 길이 없어요(호출하면 HTTP 400으로 거절돼요).

### 전달 기록

워크스페이스 소유자나 관리자가 `GET /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>/deliveries`로 구독마다 최근 50건의 전달 기록을 볼 수 있어요. 끝난 기록은 7일 동안 보관해요.

- 볼 수 있는 칸: 시각, 이벤트 종류, 시도 수, HTTP 상태, 걸린 시간(전달 id · 이벤트 id · 결과 상태 포함).
- 본문은 남기지 않아요. 메시지 본문, 받는 주소, 서명 비밀은 전달 기록에 저장하거나 돌려주지 않아요.

### 시험 보내기와 다시 보내기

- 시험 보내기(`POST /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>/test`): 대화 내용이 없는 `ping` 이벤트(`kind: "ping"`, 빈 `data`)를 그 구독 하나로만 보내고 최대 12초 동안 결과를 기다려요(끝나면 200, 아직 대기 중이면 202). 꺼져 있는 구독에도 보낼 수 있고 자동 꺼짐 횟수에 세지 않아요. 구독마다 분당 5번까지 보낼 수 있어요(초과 시 429). `oort` 꼴만 시험할 수 있고, `slack` · `discord` 꼴은 사람이 읽는 채널에 시험 글이 올라가지 않도록 400으로 거절해요.
- 다시 보내기(`POST /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>/deliveries/<전달 id>/redeliver`): 7일 보관 기간 안의 실패한 전달을 다시 줄에 넣어요. 자동 재시도는 같은 `X-Momo-Delivery`로 `X-Momo-Attempt`만 늘려 보내지만, 수동 다시 보내기는 같은 사건(`X-Momo-Event-Id` · 봉투 `id` 유지)에 새 전달 번호(`X-Momo-Delivery` 새로 발급, `X-Momo-Attempt: 1`부터 시작, 전달 기록 `redeliveryOf`에 원래 전달 id 기록)와 `X-Momo-Redelivery: true`(`oort` 꼴)를 붙여 보내요. 시험(`ping`) 전달이나 꺼진 구독은 다시 보낼 수 없고, 발송 직전 주소 · 권한 · 채널 적격 확인을 다시 거쳐요. 구독마다 동시에 진행 중인 다시 보내기 5건, 분당 10건까지 허용하며 초과하면 429와 `Retry-After: 60`을 돌려줘요.

### 재시도와 자동 꺼짐

- 받는 주소는 HTTPS여야 하고, 사설 주소나 루프백으로는 보내지 않아요. 이 확인은 저장할 때와 보낼 때 두 번 해요.
- 2xx로 답하면 끝나요(`slack`은 200, `discord`는 200 · 204). 5xx, 408, 429, 연결 실패 · 시간 초과는 간격을 늘려 가며 다시 보내요. 처음 보내기를 포함해 기본 8번까지 시도해요. 그 밖의 4xx와 리디렉션은 다시 보내지 않아요.
- 즉시 꺼짐: 받는 곳이 사라졌다는 답이 오면 기다리지 않고 구독을 꺼요(`oort` 410, `slack` 404 · 410 또는 본문 `no_service` · `no_active_hooks` · `no_service_id` · `no_team` · `team_disabled`, `discord` 404).
- 이어진 실패로 꺼짐: 기본으로 실패가 10번 이어지면 구독이 자동으로 꺼져요(5xx · 408 · 시간 초과 · 연결 실패 · 주소 거절 · `oort` 3xx 및 기타 4xx를 세어요). 한 번이라도 성공하면 실패 횟수가 0으로 돌아가요. HTTP 429(`Retry-After`로 재시도), 시험 보내기, `slack` 400 · 403과 `discord` 401 · 403은 실패 횟수에 세지 않아요.
- 다시 켜기: 워크스페이스 소유자나 관리자가 AI › 외부 연결에서 구독을 다시 켜면(`PUT /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>`, `enabled: true`) 쌓인 실패 횟수가 0으로 초기화돼요. 다시 켜도 서명 비밀은 바뀌지 않아요.
