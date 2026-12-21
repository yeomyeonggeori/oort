---
title: Webhooks
description: Incoming webhooks that let other services post into a channel, and event subscriptions that send what happens in a workspace out to an address.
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

Webhooks go both ways. An incoming webhook is an address other services use to post into a channel; an event subscription sends what happens in the workspace out to an address of yours. A workspace owner or admin creates both under AI › 외부 연결 (external connections), where they are listed as 「채널로 들어오는 주소」 (incoming) and 「밖으로 보내는 알림」 (outgoing).

## Incoming webhooks

Three kinds are accepted. Whatever comes in is stored in the channel the same way as a message from a person.

| Kind | Address | What is checked |
|---|---|---|
| oort-signed | `POST /v1/webhooks/<workspace>/<installation>` | HMAC-SHA256 signature, send time, delivery id |
| Slack-compatible | `POST /hooks/<token>` | The secret token in the address |
| GitHub | `POST /v1/integrations/github/webhook` | `X-Hub-Signature-256` signature |

### oort-signed

Send five headers with each request.

| Header | Value |
|---|---|
| `X-Momo-Signature-Version` | `v1` |
| `X-Momo-Key-Id` | The key id you got when the webhook was created |
| `X-Momo-Timestamp` | The send time in Unix seconds. More than 5 minutes off the server clock is rejected |
| `X-Momo-Delivery-Id` | A new value for each delivery. Resending the same value returns the first result |
| `X-Momo-Signature` | `v1=` followed by the signature in hex |

The signature is the HMAC-SHA256, keyed with the secret you got when the webhook was created, of these seven lines joined with newlines.

```text
v1
POST
/v1/webhooks/<workspace>/<installation>
<installation>
<X-Momo-Timestamp value>
<X-Momo-Delivery-Id value>
<SHA-256 of the body, in hex>
```

The body is JSON and must include `text`. `event_type` and `metadata` (up to 32 string values) are optional, and any other field is rejected. Bodies can be up to 256 KiB, and text up to 40,000 characters.

```json
{
  "text": "The deploy is done",
  "event_type": "deploy.finished",
  "metadata": {"env": "prod"}
}
```

### Slack-compatible

Tools that already post to Slack incoming webhooks can switch over by changing the address. `text` and legacy `attachments` (up to 20) are accepted; `blocks` are not yet. The same body arriving again within the same 5-minute window is posted only once. The server stores the token only as a hash.

### GitHub

Once the server operator has registered a GitHub App, a workspace owner or admin links repositories to channels. Pull request and issue updates come by default; reviews, comments, checks, commits and releases are opt-in. Posts appear under the workspace's "GitHub" member, so they never look like a person wrote them.

## Event subscriptions

Send what happens in the workspace to an HTTPS address of yours. A subscription covers the whole workspace; you cannot pick a single channel.

| Event | Sent when |
|---|---|
| `mention` | Someone is mentioned |
| `approval_request` | An approval request is raised |
| `work.status_changed` | A run changes state |
| `message.created` | A message is posted in a public channel (v1 oort subscriptions; id-only by default, body included only when `includeBody` is enabled) |
| `approval.resolved` | An approval request in a public channel resolves (v1 oort subscriptions; closed result `approved`/`rejected`/`expired`/`cancelled` only, no request body) |
| `subscription.disabled` | Another subscription in the workspace is automatically disabled (v1 oort workspace subscriptions; disabled subscription id and reason only, never sent to itself, no URL or secret) |

Only live public channels qualify. Delivery is at least once, with no ordering guarantee.
Existing subscriptions keep `momo.event.v0` and the names above. New oort subscriptions use `oort.event.v1` and, respectively, `mention.created`, `approval.requested` and `work.session.status_changed`.
The fields are `schema`, `id`, `type`, `workspace_id`, `occurred_at`, `channel`, `actor`, `origin`, `seq` and `data`. The `actor.kind` is `human`, `agent` or `service`. Without an external source, `origin` is `null`. Only channel posts have a non-null `seq`.

### Delivery formats

Choose one of three delivery formats (`format`) when creating a subscription.

| Format | Allowed destination | Signing and URL storage |
|---|---|---|
| `oort` (default) | Public HTTPS address | HMAC-SHA256 signing secret (shown once on create), URL shown as plaintext |
| `slack` | `https://hooks.slack.com/services/...` (`slack-gov.com` not supported) | No signing secret; URL sealed at rest (only host and last four characters shown) |
| `discord` | `https://discord.com/api/webhooks/...` (`discordapp.com`, `ptb.`, `canary.` not supported) | No signing secret; URL sealed at rest (only host and last four characters shown) |

`slack` and `discord` subscriptions have no signing secret because the webhook URL itself is the secret. The server seals the URL at rest and exposes only the host and the last four characters (such as `hooks.slack.com/••••1234` or `discord.com/••••9876`) in responses, the UI, and audit logs. `discord` also accepts `/api/v<n>/webhooks/<id>/<token>`.

- Slack webhook URL: Enable Incoming Webhooks on a Slack app and attach a target channel to get a `https://hooks.slack.com/services/<workspace>/<bot>/<token>` URL ([Slack official docs](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks), verified 2026-12-10).
- Discord webhook URL: Create a Discord channel webhook to get a `https://discord.com/api/webhooks/<id>/<token>` URL ([Discord official docs](https://docs.discord.com/developers/resources/webhook), verified 2026-12-10).

### oort signing and secret rotation

These headers come with each `oort` delivery. For signed oort requests, reject timestamps more than five minutes off and remember delivery ids for a day.

| Header | Value |
|---|---|
| `X-Momo-Event` | The event name |
| `X-Momo-Delivery` | The delivery id |
| `X-Momo-Event-Id` | Occurrence UUID shared across subscriptions and manual re-deliveries, equal to v1 `id` |
| `X-Momo-Attempt` | Attempt number starting at 1 per delivery |
| `X-Momo-Redelivery` | `true` only for manual re-delivery, which gets a new delivery id |
| `X-Momo-Timestamp` | The send time in Unix seconds |
| `X-Momo-Signature` | `v1=` followed by the HMAC-SHA256 signature in hex. During rotation overlap, new then old separated by a comma |

To verify, compute the HMAC-SHA256 of `<X-Momo-Timestamp value>.<body>` with the secret you got when the subscription was created, and compare it with the signature. The time is part of what is signed, so a replay with a changed time will not match.

```python
import hashlib
import hmac


def verify(secret: str, timestamp: str, body: bytes, header: str) -> bool:
    signed = timestamp.encode() + b"." + body
    expected = "v1=" + hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(expected, part) for part in header.split(","))
```

Rotate the signing secret with `POST /v1/workspaces/<workspace>/event-subscriptions/<subscription>/rotate`. The new secret is returned once and never stored or shown again.

- Overlap window: 24 hours (86,400 seconds) by default. Set `overlapSeconds` from 0 (cut off the old secret immediately) up to 7 days (604,800 seconds).
- What the receiver does during overlap: `X-Momo-Signature` carries the new signature first and the old signature second, separated by a comma (`v1=<new>,v1=<old>`). Split on `,`, accept if any signature matches, and switch to the new secret before the overlap expires. After the overlap ends, only the new signature is sent.
- `slack` and `discord` subscriptions have no signing secret, so this rotation endpoint is not available (calling it returns HTTP 400).

### Delivery log

A workspace owner or admin can read the newest 50 delivery log lines per subscription via `GET /v1/workspaces/<workspace>/event-subscriptions/<subscription>/deliveries`. Finished log lines are retained for 7 days.

- Fields shown: time, event kind, attempt count, HTTP status, and duration (along with delivery id, event id, and outcome).
- No message body is kept. Message text, destination URLs, and signing secrets are never stored or returned in the delivery log.

### Test delivery and redelivery

- Test delivery (`POST /v1/workspaces/<workspace>/event-subscriptions/<subscription>/test`): Sends a `ping` event (`kind: "ping"`, empty `data`, no conversation data) to that single subscription and waits up to 12 seconds for the result (200 if finished, 202 if still queued). Disabled subscriptions can be tested, and tests never count toward automatic disabling. Limited to 5 tests per minute per subscription (HTTP 429 when exceeded). Only `oort` subscriptions can be tested; `slack` and `discord` are refused with HTTP 400 so test traffic is not posted into a human-read channel.
- Redelivery (`POST /v1/workspaces/<workspace>/event-subscriptions/<subscription>/deliveries/<delivery>/redeliver`): Re-queues a failed delivery within the 7-day retention window with a new `X-Momo-Delivery` id, the same event id, and `X-Momo-Redelivery: true` (for `oort` deliveries). Test (`ping`) deliveries and disabled subscriptions cannot be redelivered, and send-time destination and eligibility checks run again. Limited per subscription to 5 redeliveries queued or retrying at once and 10 per minute (HTTP 429 with `Retry-After: 60`).

### Retries and automatic disabling

- The address must be HTTPS, and nothing is sent to private or loopback addresses. This is checked twice: when the address is saved and again when sending.
- A 2xx answer ends it (200 for `slack`, 200 or 204 for `discord`). A 5xx, 408, 429, or connection or timeout failure is retried with growing gaps, up to 8 attempts by default (including the first try). Other 4xx answers and redirects are not retried.
- Immediate disable: A subscription is switched off right away when the destination reports it is gone (`oort` 410; `slack` 404, 410, or body `no_service`, `no_active_hooks`, `no_service_id`, `no_team`, `team_disabled`; `discord` 404).
- Consecutive failures: By default, 10 consecutive counted failures (5xx, 408, timeout, connection failure, refused address, or `oort` 3xx and other 4xx) automatically switch the subscription off. Any single successful delivery resets the failure count to 0. HTTP 429 (retried using `Retry-After`), test deliveries, `slack` 400 or 403, and `discord` 401 or 403 do not count toward disabling.
- Re-enabling: A workspace owner or admin turns the subscription back on under AI › 외부 연결 (or `PUT /v1/workspaces/<workspace>/event-subscriptions/<subscription>` with `enabled: true`). Re-enabling resets accumulated delivery failures to 0 and does not rotate the signing secret.
