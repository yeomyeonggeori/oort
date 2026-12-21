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

워크스페이스에서 일어난 일을 외부 HTTPS 주소로 보내요. 구독은 워크스페이스 전체에 걸려요. 채널 하나만 골라 보낼 수는 없어요.

| 이벤트 | 보내는 때 |
|---|---|
| `mention` | 멘션이 생겼을 때 |
| `approval_request` | 승인 요청이 올라왔을 때 |
| `work.status_changed` | 작업 상태가 바뀌었을 때 |
| `message.created` | 공개 채널에 글이 올라왔을 때(v1 oort 구독 · 기본 id만, 구독의 `includeBody`를 켠 경우에만 본문 포함) |
| `approval.resolved` | 공개 채널의 승인 요청이 끝났을 때(v1 oort 구독 · 결과 `approved`/`rejected`/`expired`/`cancelled`만, 요청 본문 없음) |
| `subscription.disabled` | 같은 워크스페이스의 다른 구독이 자동으로 꺼졌을 때(v1 oort 워크스페이스 구독 · 꺼진 구독 id와 까닭만, 자신에게는 보내지 않으며 주소·비밀 없음) |

공개 채널에서 나온 이벤트만 보내요. 「한 번 이상, 순서 약속 없음」이 원칙이에요.
기존 구독은 `momo.event.v0`과 위 이름을 유지해요. 새 oort 구독은 `oort.event.v1`을 받고 위 순서대로 `mention.created`, `approval.requested`, `work.session.status_changed`를 써요.
봉투에는 `schema`, `id`, `type`, `workspace_id`, `occurred_at`, `channel`, `actor`, `origin`, `seq`, `data`가 있어요. `actor.kind`는 `human`, `agent`, `service` 중 하나예요. 외부 출처가 없으면 `origin`, 채널 글이 아니면 `seq`가 `null`이에요.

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
- 다시 보내기(`POST /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>/deliveries/<전달 id>/redeliver`): 7일 보관 기간 안의 실패한 전달을 다시 줄에 넣어요. 새 전달 id(`X-Momo-Delivery`)와 같은 이벤트 id로 나가며, `oort` 꼴에는 `X-Momo-Redelivery: true` 헤더가 붙어요. 시험(`ping`) 전달이나 꺼진 구독은 다시 보낼 수 없고, 발송 직전 주소 · 권한 확인을 다시 거쳐요. 구독마다 동시에 진행 중인 다시 보내기 5건, 분당 10건까지 허용하며 초과하면 429와 `Retry-After: 60`을 돌려줘요.

### 재시도와 자동 꺼짐

- 받는 주소는 HTTPS여야 하고, 사설 주소나 루프백으로는 보내지 않아요. 이 확인은 저장할 때와 보낼 때 두 번 해요.
- 2xx로 답하면 끝나요(`slack`은 200, `discord`는 200 · 204). 5xx, 408, 429, 연결 실패 · 시간 초과는 간격을 늘려 가며 다시 보내요. 처음 보내기를 포함해 기본 8번까지 시도해요. 그 밖의 4xx와 리디렉션은 다시 보내지 않아요.
- 즉시 꺼짐: 받는 곳이 사라졌다는 답이 오면 기다리지 않고 구독을 꺼요(`oort` 410, `slack` 404 · 410 또는 본문 `no_service` · `no_active_hooks` · `no_service_id` · `no_team` · `team_disabled`, `discord` 404).
- 이어진 실패로 꺼짐: 기본으로 실패가 10번 이어지면 구독이 자동으로 꺼져요(5xx · 408 · 시간 초과 · 연결 실패 · 주소 거절 · `oort` 3xx 및 기타 4xx를 세어요). 한 번이라도 성공하면 실패 횟수가 0으로 돌아가요. HTTP 429(`Retry-After`로 재시도), 시험 보내기, `slack` 400 · 403과 `discord` 401 · 403은 실패 횟수에 세지 않아요.
- 다시 켜기: 워크스페이스 소유자나 관리자가 AI › 외부 연결에서 구독을 다시 켜면(`PUT /v1/workspaces/<워크스페이스 id>/event-subscriptions/<구독 id>`, `enabled: true`) 쌓인 실패 횟수가 0으로 초기화돼요. 다시 켜도 서명 비밀은 바뀌지 않아요.
