---
title: Webhooks
description: Incoming webhooks that let other services post into a channel, and event subscriptions that send what happens in a workspace out to an address.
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

Webhooks go both ways. An incoming webhook is an address other services use to post into a channel; an event subscription sends what happens in the workspace out to an address of yours. A workspace owner or admin creates both under AI › 외부 연결 (external connections), where they are listed as 「들어오는 웹훅」 (incoming webhooks) and 「나가는 웹훅」 (outgoing webhooks).

## Incoming webhooks

An incoming address (`POST /v1/workspaces/<workspace>/webhooks`) accepts three receive formats (`native`, `slack_compatible`, and `raw_json`). Whatever comes in is stored in the channel under a dedicated webhook author in the same way as a message from a person.

| Kind | Address | What is checked |
|---|---|---|
| oort-signed | `POST /v1/webhooks/<workspace>/<installation>` | HMAC-SHA256 signature, send time, delivery id |
| Slack-compatible | `POST /hooks/<token>` | The secret token in the address |
| Raw JSON | `POST /hooks/<token>` | The secret token in the address |

GitHub repository notifications use the separate [GitHub](#github) integration path below rather than these three per-channel incoming address formats.

### oort-signed

The `native` format requires five headers on each request. The signing secret is shown once on create or rotate and is never stored in plaintext on the server.

| Header | Value |
|---|---|
| `X-Momo-Signature-Version` | `v1` |
| `X-Momo-Key-Id` | The key id you got when the webhook was created |
| `X-Momo-Timestamp` | The send time in Unix seconds. More than 5 minutes off the server clock is rejected with `401` |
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

The body is a JSON object and must include `text`. `event_type` (1 to 120 characters) and `metadata` (up to 32 string values, up to 1,000 characters each) are optional, and any other field is rejected with `400`. Bodies can be up to 256 KiB (262,144 bytes; `413` above that), and text up to 40,000 characters.

```json
{
  "text": "The deploy is done",
  "event_type": "deploy.finished",
  "metadata": {"env": "prod"}
}
```

### Slack-compatible

With `slack_compatible`, tools that already post to Slack incoming webhooks can switch over by changing the address. The URL itself is the secret, shown once on create, and the server stores only the token's SHA-256 hash.

`text` and legacy `attachments` (up to 20, with up to 20 `fields` per attachment) are accepted up to 256 KiB (262,144 bytes). Payloads containing `blocks` are rejected with `400`.

```json
{
  "text": "The deploy is done",
  "attachments": [
    {
      "title": "Release v1.2",
      "text": "All checks passed"
    }
  ]
}
```

### Raw JSON

The `raw_json` format accepts arbitrary JSON from external tools. It uses the same `POST /hooks/<token>` URL-secret model as Slack-compatible webhooks, and the server stores only a hash of the token.

- Object shape and limits: The top level must be a JSON object (arrays, primitives, and empty bodies return `400`). The body limit is 65,536 bytes (64 KiB; larger bodies return `413`). Payloads exceeding nesting depth 8 (root object is depth 1), 128 total keys (including duplicate keys), 50 items in an array, or 128 characters in a key name are rejected with `400` without truncating structure. Any single string value over 1,000 characters is truncated with `… [truncated]` appended.
- Secret redaction before storage: Before truncating strings or rendering a summary, the server scans key names (passwords, tokens, secret keys, authorization headers, connection strings) and value patterns (private-key PEM blocks, URL credentials, Bearer or Basic auth, known token prefixes, JWTs, inline secrets) and replaces them with `[REDACTED]`. JSON objects or arrays carried inside string values are unwrapped and redacted with the same rules up to 2 layers deep; past 2 layers or past structural limits, the whole string becomes `[REDACTED]`. Unredacted payloads are never written to the database or logs.
- Channel summary and raw payload access: The channel receives only a plain-text summary built from the redacted object (up to 1,000 characters, up to 8 top-level fields, 120 characters per value) with mentions, commands, Markdown, and link previews neutralized. The redacted raw JSON is kept in separate storage for 30 days and then deleted (the summary message remains). Deleting the message sooner deletes its raw JSON too. Reading it via `GET /v1/workspaces/<workspace>/messages/<message>/webhook-payload` requires a signed-in person's full app session, active workspace membership, and current membership in that channel (closed to agents, developer tokens, and push routes; answered with `Cache-Control: no-store` and `Pragma: no-cache`). Non-members, departed members, deleted messages, and expired payloads all receive `404`.

```json
{
  "event": "deploy.finished",
  "title": "Production deploy finished",
  "service": "api",
  "status": "ok"
}
```

### Test signals and receive log

- Test signal (`POST /v1/workspaces/<workspace>/webhooks/<installation>/test`, returns `201`): Posts one server-marked test message (`props.webhook_test = true`, formatted as `[label] Test signal`) to an active address's channel and records `outcome: "test"` in the receive log. It creates 0 agent runs, 0 work items, and 0 PRs, and returns a placeholder-only `requestExample` for that format. Calling it on a paused or revoked address returns `409`.
- Newest 50 receive-log entries (`GET /v1/workspaces/<workspace>/webhooks/<installation>/receipts`): Returns up to 50 newest entries per address. Accepted deliveries and post-authentication rejections are all recorded (`accepted`, `paused`, `body_too_large`, `rate_limited`, `duplicate`, `invalid_payload`, `test`), while unauthenticated failures are not logged so unauthenticated floods cannot evict entries. Each row exposes only five metadata fields (`receivedAtMs`, `outcome`, `bodyBytes`, `redactedCount`, and optional `signalId`) and never stores or returns request bodies, headers, URL tokens, or signing secrets.

### Pausing, resuming and rotating addresses

- Pausing receiving vs. pausing automation: Control the two switches separately with `PATCH /v1/workspaces/<workspace>/webhooks/<installation>`. Pausing receiving (`ingressStatus: "paused"`) blocks incoming requests after authentication with `404` (`webhook address is not receiving`), creating 0 messages, 0 signals, and 0 runs (wrong signatures still receive the same `401` as an active address so status is not disclosed). Pausing automation (`automationPaused: true`) keeps receiving and posting to the channel while stopping agent runs (0 jobs).
- Resuming and revoking: Turn receiving back on with `ingressStatus: "active"` and automation back on with `automationPaused: false`. Revoking (`DELETE /v1/workspaces/<workspace>/webhooks/<installation>`) is permanent; updating, rotating, or testing a revoked address returns `409`.
- Two ways to rotate (`POST /v1/workspaces/<workspace>/webhooks/<installation>/rotate`): Issues a new signing secret (`native`) or URL token (`slack_compatible`, `raw_json`), revealed once with `Cache-Control: no-store` and `Pragma: no-cache`. Choose 24-hour overlap (default `overlapSeconds: 86400`; the API accepts `0` to `604800` seconds) so both old and new credentials work during the window, or immediate cut-off (`overlapSeconds: 0`) to stop the old credential right away. Once an old key or URL token expires or is cut off, requests using it receive `404`, the same as an unknown or revoked address.

### Repeated requests and channel limits

- Repeated requests (duplicates and rate limits): A first accepted delivery returns `201` (`duplicate: false`). Resending the same `X-Momo-Delivery-Id` on `native`, or the same body within the same 5-minute window on `slack_compatible` or `raw_json`, returns `200` (`duplicate: true`) with the original receipt instead of posting again. Exceeding the per-installation budget (60 requests per window by default) returns `429` with a `Retry-After` header.
- Archived and private channel access limits: Only a human workspace owner or admin can create or manage incoming addresses (others receive `403`). Addresses can target only unarchived public channels or unarchived private channels where the admin is a current active member; targeting a DM, group DM, archived channel, or private channel the admin is not in returns `404`. Private-channel addresses are hidden from the list for admins outside that channel, and direct update, rotate, revoke, receipt-log, or test calls return `404` to hide existence. If a channel is archived later, its addresses drop from the list and external deliveries are rejected with `404`.

### GitHub

GitHub notifications arrive on `POST /v1/integrations/github/webhook` verified with `X-Hub-Signature-256`, separate from the three per-channel incoming address formats (`native`, `slack_compatible`, and `raw_json`). Once the server operator has registered a GitHub App, a workspace owner or admin links repositories to channels. Pull request and issue updates come by default; reviews, comments, checks, commits and releases are opt-in. Posts appear under the workspace's "GitHub" member, so they never look like a person wrote them.

## Event subscriptions

Send what happens in the workspace to an HTTPS address of yours. Each workspace can hold up to 20 subscriptions, scoped either to the whole workspace (`workspace`) or to chosen channels (`channels`). If the channel-scope switch is off, `channels` requests are refused with HTTP 409.

| Event | Sent when |
|---|---|
| `mention` | Someone is mentioned |
| `approval_request` | An approval request is raised |
| `work.status_changed` | A run changes state |
| `message.created` | A message is posted in an in-scope channel (v1 `oort` subscriptions only; id-only by default) |
| `approval.resolved` | An approval request in an in-scope channel resolves (v1 `oort` subscriptions only; outcome only) |
| `subscription.disabled` | Another subscription in the workspace is automatically disabled (v1 `oort` workspace subscriptions only) |

Delivery is at least once, with no ordering guarantee. Existing subscriptions keep `momo.event.v0` and the legacy names (`mention`, `approval_request`, `work.status_changed`). New `oort` subscriptions use `oort.event.v1` and, respectively, `mention.created`, `approval.requested`, and `work.session.status_changed`. The fields are `schema`, `id`, `type`, `workspace_id`, `occurred_at`, `channel`, `actor`, `origin`, `seq`, and `data`. The `actor.kind` is `human`, `agent`, or `service`. Without an external source, `origin` is `null`; only channel posts have a non-null `seq`.

### Subscription scope and permissions

Subscriptions fall into three scopes: whole workspace, public channels, or a single private channel.

| Scope | Eligible events and limits | Access and channel notice |
|---|---|---|
| Whole workspace (`workspace`) | All live public channels plus subscription auto-disable events (`channelIds` empty) | Human workspace owner or admin only; no channel notice |
| Public channels (`channels`) | 1 to 20 chosen live public channels (deduplicated) | Any human workspace owner or admin (membership not required); no channel notice |
| Single private channel (`channels`) | Exactly 1 chosen live private channel (mixing with any other public or private channel returns 400) | Active human workspace owner or admin in that channel only; server posts 1 notice line on attach, detach, or host change |

- Admins inside and outside a private channel, and non-admins: Only human workspace owners and admins can manage subscriptions. Ordinary members, guests, channel admins, and agents are refused with HTTP 403 on every management route. An active workspace admin inside a private channel can create and manage a single private-channel subscription, while workspace admins outside that channel do not see it in the list and receive HTTP 404 on direct read, update, delete, delivery log, test, redeliver, rotate, and private-channel selection so channel existence stays hidden.
- Exclusions, archiving, and later changes: DMs, group DMs, archived channels, and mixing a private channel with any other channel are refused with HTTP 400 (`event_subscription_ineligible_channel`). Deleted messages, system messages, private-channel subscription notices (`event_subscription_channel_notice`, which show only the destination host), and connector-marked messages (`appsUsed` or `apps_used`) never leave any subscription. If a subscribed channel is later archived or a public channel turns private, private approval is cleared and new enqueues, queued deliveries, and manual redeliveries all stop. A private channel that turns public and later turns private again is not re-approved automatically.
- Departure of responsible admins and re-check rules: When the admin who created a workspace or public-channel subscription loses workspace admin standing (demotion, suspension, leave, or removal), the subscription stays enabled and all active workspace admins receive an inbox notice (`orphaned`, with the subscription id). For a private-channel subscription, if another active workspace admin remains in the channel, only in-channel workspace admins receive that notice; if active human workspace admins in the private channel drop to zero, the subscription is automatically paused immediately (`disabledReason: "no_channel_admin"`) and all workspace admins receive an inbox notice (`auto_paused_no_channel_admin`) that hides the channel name, channel id, and subscription id. To re-enable a paused private-channel subscription (`PUT .../event-subscriptions/<subscription>` with `enabled: true`), a human workspace owner or admin must first be an active member of that private channel (outside admins get 404), and every send and manual redelivery re-checks channel kind, archive state, scope, private approval, deletion, and connector markers right before HTTP egress.

### New events and envelope examples

The three new event kinds are available only on v1 `oort` subscriptions (`slack`, `discord`, and v0 subscriptions return 400; if the operator switch is off, selection returns 409).

- `message.created`: Sent for regular posts in an active public channel or single approved active private channel within scope. System messages, private-channel subscription notices, deleted messages, and connector-marked messages are excluded. By default it carries only `message_id`, `channel_id`, and `seq`; `data.body` is added at send time only when `includeBody: true` is enabled on the subscription (no message body is stored in the outbox).
- `approval.resolved`: Sent when an approval request in an active public channel or single approved active private channel within scope closes (excluding connector-marked request posts). It carries only the closed outcome (`approved`, `rejected`, `expired`, or `cancelled`) with `approval_id` and `channel_id`, and omits the request body and free-text reason. It is enqueued at most once per approval, with `seq: null`.
- `subscription.disabled`: Sent only to other enabled v1 `oort` whole-workspace (`workspace`) subscriptions in the same workspace when a subscription is automatically disabled due to a gone destination or consecutive failures (`destination_gone`, `consecutive_failures`, `server_5xx_threshold`). Channel-scoped subscriptions and manual disables (`disabled_by_admin`) are excluded, and a disabled subscription is never sent a `subscription.disabled` event for itself. It carries only the disabled `subscription_id` and `reason` with `channel`, `origin`, and `seq` set to `null`, and never includes URLs or signing secrets.

Example `oort.event.v1` envelope for `message.created` (default id-only):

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

Example `oort.event.v1` envelope for `approval.resolved`:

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

Example `oort.event.v1` envelope for `subscription.disabled` delivered to another whole-workspace subscription (`data.subscription_id` names the other subscription that was automatically disabled):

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
- Redelivery (`POST /v1/workspaces/<workspace>/event-subscriptions/<subscription>/deliveries/<delivery>/redeliver`): Re-queues a failed delivery within the 7-day retention window. Automatic retries keep the same `X-Momo-Delivery` and increment `X-Momo-Attempt`, whereas a manual redelivery keeps the same event (`X-Momo-Event-Id` and v1 `id`) with a new delivery id (`X-Momo-Delivery`, `X-Momo-Attempt` starting at 1, `redeliveryOf` set to the original delivery id in the log) and `X-Momo-Redelivery: true` (for `oort` deliveries). Test (`ping`) deliveries and disabled subscriptions cannot be redelivered, and send-time destination, permission, and channel eligibility checks run again. Limited per subscription to 5 redeliveries queued or retrying at once and 10 per minute (HTTP 429 with `Retry-After: 60`).

### Retries and automatic disabling

- The address must be HTTPS, and nothing is sent to private or loopback addresses. This is checked twice: when the address is saved and again when sending.
- A 2xx answer ends it (200 for `slack`, 200 or 204 for `discord`). A 5xx, 408, 429, or connection or timeout failure is retried with growing gaps, up to 8 attempts by default (including the first try). Other 4xx answers and redirects are not retried.
- Immediate disable: A subscription is switched off right away when the destination reports it is gone (`oort` 410; `slack` 404, 410, or body `no_service`, `no_active_hooks`, `no_service_id`, `no_team`, `team_disabled`; `discord` 404).
- Consecutive failures: By default, 10 consecutive counted failures (5xx, 408, timeout, connection failure, refused address, or `oort` 3xx and other 4xx) automatically switch the subscription off. Any single successful delivery resets the failure count to 0. HTTP 429 (retried using `Retry-After`), test deliveries, `slack` 400 or 403, and `discord` 401 or 403 do not count toward disabling.
- Re-enabling: A workspace owner or admin turns the subscription back on under AI › 외부 연결 (or `PUT /v1/workspaces/<workspace>/event-subscriptions/<subscription>` with `enabled: true`). Re-enabling resets accumulated delivery failures to 0 and does not rotate the signing secret.
