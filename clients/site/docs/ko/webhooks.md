---
title: 웹훅
description: 외부 서비스가 채널에 메시지를 보내는 「채널로 들어오는 주소」와, 워크스페이스에서 일어난 일을 외부 주소로 보내는 「밖으로 보내는 알림」을 정리했어요.
status: done
checked: 2026-12-19
sources:
- docs/api/openapi.yaml
- server-rust/crates/momo-webhook/src/lib.rs
- server-rust/bins/momo-server/src/routes/webhook_ingress.rs
- server-rust/bins/momo-server/src/routes/event_subscriptions.rs
- server-rust/crates/momo-webhook/src/crypto.rs
- server-rust/crates/momo-webhook/src/payload.rs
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

세 가지 방식으로 받아요. 들어온 메시지는 사람이 보낸 메시지와 같은 방식으로 채널에 저장돼요.

| 방식 | 주소 | 확인하는 것 |
|---|---|---|
| oort 서명 | `POST /v1/webhooks/<워크스페이스 id>/<설치 id>` | HMAC-SHA256 서명, 보낸 시각, 전달 id |
| Slack 호환 | `POST /hooks/<토큰>` | 주소 안의 비밀 토큰 |
| GitHub | `POST /v1/integrations/github/webhook` | `X-Hub-Signature-256` 서명 |

### oort 서명

요청에 헤더 다섯 개를 붙여요.

| 헤더 | 값 |
|---|---|
| `X-Momo-Signature-Version` | `v1` |
| `X-Momo-Key-Id` | 웹훅을 만들 때 받은 키 id |
| `X-Momo-Timestamp` | 보내는 시각(유닉스 초). 서버 시각과 5분 넘게 다르면 거절해요 |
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

본문은 JSON이고 `text`가 꼭 있어야 해요. `event_type`과 `metadata`(문자열 값 32개까지)는 넣어도 되고, 그 밖의 필드는 거절해요. 본문은 256KiB까지, 글은 40,000자까지예요.

```json
{
  "text": "배포가 끝났어요",
  "event_type": "deploy.finished",
  "metadata": {"env": "prod"}
}
```

### Slack 호환

Slack의 수신 웹훅(Incoming Webhooks)을 쓰던 도구는 주소만 바꾸면 그대로 쓸 수 있어요. `text`와 예전 방식의 `attachments`(20개까지)를 받고, `blocks`는 아직 받지 않아요. 같은 본문이 같은 5분 구간 안에 다시 오면 한 번만 저장해요. 토큰은 서버에 해시로만 저장돼요.

### GitHub

서버 운영자가 GitHub 앱을 등록해 두면, 워크스페이스 소유자나 관리자가 저장소를 채널에 연결해요. 기본으로 PR과 이슈 소식이 오고, 리뷰, 댓글, 체크, 커밋, 릴리스는 골라서 켜요. 메시지는 워크스페이스의 「GitHub」 멤버 이름으로 올라와서, 사람이 쓴 것처럼 보이지 않아요.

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
