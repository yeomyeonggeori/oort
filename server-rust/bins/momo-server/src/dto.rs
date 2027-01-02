//! Wire DTOs — request/response bodies, field-for-field with the Swift server.
//!
//! Parity sources: `server/Sources/MomoServer/Routes/DTOs.swift` and
//! `docs/api/openapi.yaml`. Two rules keep the clients unchanged:
//!   * keys are camelCase (`clientMsgId`, `createdAtMs`, `realtimeWebSocketUrl`);
//!   * `null` optionals are **omitted**, because Swift's synthesized `Encodable`
//!     uses `encodeIfPresent` — an emitted `null` would be a contract change.

use std::collections::BTreeMap;

use momo_messaging::{ReadIntent, SidebarPrefs};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use uuid::Uuid;

/// Wire patch for an optional JSON field: omitted vs explicit `null` vs value.
///
/// `default` + this deserializer is what lets a `{status}`-only PUT leave the
/// ADR-0176 columns alone, while `{statusEmoji: null}` clears them.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum OptionalPatch<T> {
    #[default]
    Absent,
    Set(Option<T>),
}

fn deserialize_optional_patch<'de, D, T>(deserializer: D) -> Result<OptionalPatch<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(OptionalPatch::Set(Option::deserialize(deserializer)?))
}

/// ADR-0151 — re-exported rather than restated. The `attachments` array on a
/// message is built in SQL (`momo_messaging::attachment::PAGED_ATTACHMENT_JOIN`)
/// and its keys are that statement's; a second struct here would be a second
/// place for `sizeBytes` to be spelled.
pub use momo_messaging::MessageAttachment;

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct HealthSchema {
    /// Rows in `schema_migrations` (filename PK; momo-migrate / momo-db::migrate).
    pub applied: i64,
    /// Lexicographic max `schema_migrations.version`, or empty when none.
    pub head: String,
}

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub service: &'static str,
    /// `"ok"` once the DB round-trip succeeds — the packet's DB ping.
    pub database: &'static str,
    pub schema: HealthSchema,
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

/// `POST /v1/claim` request (ADR-0166 / #1767). Public; the token is the only credential.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRequest {
    pub token: String,
    pub password: String,
}

/// `POST /v1/workspaces/{ws}/members/{memberId}/password-reset` body (ADR-0215 D6).
///
/// The handler reads the body **by hand** (`Bytes`, then this) instead of letting axum's
/// `Json` do it: a missing body, a body that is not JSON, a missing field and a field of the
/// wrong type are all one answer — 400 `current_password_required` — where the extractor's
/// own refusals would be 415 and 422 (acceptance 4b). So nothing here is required; the
/// handler judges.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuePasswordResetRequest {
    /// The **issuing operator's own** current password — not the target's.
    #[serde(default)]
    pub current_password: Option<String>,
}

/// `PATCH /v1/workspaces/{ws}/members/me/password` (#1767).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

/// `PATCH /v1/workspaces/{ws}/members/me` (#1873 + ADR-0185 E2). CamelCase
/// only. At least one of `displayName` / `handle` is required. Unknown keys
/// (role, avatar, snake_case aliases) are refused so this surface cannot become
/// a second write for identity fields it does not own.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameSelfMemberRequest {
    pub display_name: Option<String>,
    pub handle: Option<String>,
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/product` (ADR-0162 증보 28 PR1, #8092): what the agent is now. `null`: nobody says.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProductResponse {
    pub product: Option<&'static str>,
}

/// `PATCH /v1/workspaces/{ws}/agents/{agent}` (ADR-0186 증보 V4). The display
/// name only: handle, profile, scopes and role are not accepted here, so this
/// surface cannot become a second write for them.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameAgentRequest {
    pub display_name: String,
}

/// Envelope for the updated member summary — login/join `Member` shape.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfMemberResponse {
    pub member: MemberDto,
}

/// `POST /v1/workspaces/{ws}/members/{memberId}/password-reset` (#1767).
/// The raw token leaves the server exactly once, like an invite code.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordResetClaimResponse {
    pub token: String,
    pub kind: &'static str,
    pub expires_at_ms: i64,
    pub claim_path: String,
    /// `claimPath` made absolute against the origin the **recipient** can reach
    /// (ADR-0215 D6): the configured public address when there is one, else the one
    /// the request came in on.
    pub claim_url: String,
    /// `false` when that origin was derived from the request and is plain `http`, or
    /// loopback / a private address — a link only this machine's network can open.
    pub claim_url_secure: bool,
}

/// `POST /v1/auth/login` request (Swift `LoginRequest`). `platformAdminSecret`
/// keeps its snake_case alias so both spellings decode.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    #[serde(default, alias = "platform_admin_secret")]
    pub platform_admin_secret: Option<String>,
    #[serde(default)]
    pub workspace: Option<String>,
}

/// `POST /v1/auth/login` response (Swift `LoginResponse`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub access_token: String,
    pub refresh_token: String,
    pub member: MemberDto,
    /// ADR-0110: the only authority for the realtime WebSocket address.
    pub realtime_web_socket_url: String,
}

/// `POST /v1/claim` 200: the session pair, and which kind of link was spent
/// (ADR-0215 D6). A type of its own so `LoginResponse`, which login, refresh and join
/// share, does not grow a field that only this route knows.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimResponse {
    #[serde(flatten)]
    pub login: LoginResponse,
    /// `owner_bootstrap` or `password_reset`.
    pub claim_kind: String,
}

/// `POST /v1/auth/refresh` request (Swift `RefreshRequest`, `DTOs.swift:49-51`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshRequest {
    pub refresh_token: String,
    /// #3079 (ADR-0146 D-7 증보): a native client's
    /// `momo.human.refresh_proof.v1`, signed by its lineage's refresh key.
    /// Browsers send none.
    #[serde(default)]
    pub device_proof: Option<RefreshDeviceProof>,
}

/// `RefreshRequest.deviceProof` — see momo-wire `RefreshProof` for the bytes.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshDeviceProof {
    /// base64 STANDARD of the refresh key's 33-byte compressed SEC1 point.
    pub public_key: String,
    pub nonce: Uuid,
    pub signed_at_ms: i64,
    /// base64 STANDARD of the raw 64-byte `r‖s` (either `s`).
    pub signature: String,
}

/// `POST /v1/auth/refresh` response (Swift `RefreshResponse`, `DTOs.swift:55-58`)
/// — the presented refresh token is revoked (rotation) and a fresh pair issued.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshResponse {
    pub access_token: String,
    pub refresh_token: String,
}

/// `POST /v1/auth/logout` optional request body (Swift `LogoutRequest`,
/// `DTOs.swift:63-65`). The access token comes from `Authorization`; the client
/// may also hand in its refresh token so the whole session dies at once.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogoutRequest {
    #[serde(default)]
    pub refresh_token: Option<String>,
}

/// `POST /v1/auth/logout` response (Swift `LogoutResponse`, `DTOs.swift:69-74`).
/// Idempotent: a repeat call is 200 with `alreadyRevoked=true` and revokes
/// nothing new.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogoutResponse {
    pub status: &'static str,
    pub revoked_access: bool,
    pub revoked_refresh: bool,
    pub already_revoked: bool,
}

/// Swift `MemberDTO`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberDto {
    pub id: String,
    pub workspace_id: String,
    pub kind: String,
    pub display_name: String,
    pub handle: String,
}

/// `POST /v1/auth/device-link` 201 (ADR-0180). `token` is the raw voucher and
/// appears only on this response.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLinkIssueResponse {
    pub id: String,
    pub token: String,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sas: Option<String>,
    pub deep_link: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceLinkRedeemRequest {
    pub token: String,
    pub device: DeviceLinkDevice,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLinkDevice {
    pub name: String,
    pub platform: String,
}

/// LoginResponse plus the D4 SAS hold flag.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLinkRedeemResponse {
    pub access_token: String,
    pub refresh_token: String,
    pub member: MemberDto,
    pub realtime_web_socket_url: String,
    pub pending_sas: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLinkStatusResponse {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceLinkDevice>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLinkConfirmResponse {
    pub status: &'static str,
}

/// `GET /v1/auth/devices` item (ADR-0180 D5 / #2029). Distinct from the push
/// `DeviceDto` under `/v1/workspaces/{ws}/devices`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedDeviceDto {
    pub id: String,
    pub label: String,
    pub platform: String,
    pub linked_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<i64>,
    pub current: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedDeviceListResponse {
    pub devices: Vec<LinkedDeviceDto>,
}

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------

/// `POST …/messages` request (Swift `SendMessageRequest`).
///
/// Closed-world like the Swift decoder (ADR-0134 D1): an unknown key is a 400,
/// never a silently dropped field.
///
/// **There is no longer a list of decoded-but-unserved keys.** `rootId` left it
/// in B4.1, `routing` in B5.3a, `attachmentIds` in ADR-0151, and `runId` — the
/// last one standing — in ADR-0158 D5. Each departure was a batch that started
/// serving the field, and this one empties the list.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SendMessageRequest {
    pub client_msg_id: Uuid,
    #[serde(default)]
    pub root_id: Option<Uuid>,
    /// ADR-0148 — the message this send **points at**.
    ///
    /// Independent of `rootId`, and the independence is the feature: sending
    /// both quotes one particular reply from inside its own thread, and sending
    /// only this one puts a quoting message in the channel's main flow without
    /// folding the conversation away. Nothing below treats the pair as
    /// exclusive.
    #[serde(default)]
    pub reply_to_id: Option<Uuid>,
    /// ADR-0148 증보 2026-10-31 (#4887) — 「대화에도 보내기」: this thread reply is also part of the
    /// channel's main flow.
    ///
    /// Optional and additive: absent and `false` are the same request, and a request shaped like
    /// yesterday's still means what it meant. **Only a reply may turn it on**: `true` without
    /// `rootId` is a 400, answered before any connection is taken (a shape error, so a retry of the
    /// same request is the same 400), and the table's CHECK holds the rule for any path that skips
    /// the route. The value is written once, at send; an idempotent retry answers the stored
    /// message whatever this field says now. A developer token may not send it (R12's allow-list
    /// names five keys and this is not one).
    #[serde(default)]
    pub also_in_channel: Option<bool>,
    #[serde(default, rename = "type")]
    pub message_type: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    /// Flat string→string map in v0 (Swift `[String: String]?`).
    ///
    /// Flat, and therefore **unable to carry a structured server-owned block** —
    /// which is why ADR-0158's refinement announcement arrives in
    /// [`SendMessageRequest::harness_refine`] rather than as a props key. Widening
    /// this map to arbitrary JSON would have been the shorter diff and the wrong
    /// one: it would let any client author `momo.`-namespaced objects the server
    /// is supposed to vouch for.
    #[serde(default)]
    pub props: Option<BTreeMap<String, String>>,
    /// ADR-0158 D5 — the agent run this write belongs to.
    ///
    /// Served since ADR-0158 and refused before it. Three things are checked
    /// inside the send transaction and the send is refused if any fails
    /// ([`momo_agent::authorize_run_binding_in_tx`]): the run exists, it is in
    /// this workspace, and the caller **is** its agent. Only then is the value
    /// written to `message.run_id`, which is what lets a server-side close find
    /// the message an out-of-process producer left open (ADR-0155).
    #[serde(default)]
    pub run_id: Option<Uuid>,
    /// ADR-0151 — the completed attachments this message binds, in the order the
    /// composer holds them. Bound inside the send transaction, so a refusal
    /// takes the message with it.
    #[serde(default)]
    pub attachment_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    pub routing: Option<Value>,
    /// ADR-0146 provenance: base64 Ed25519 signature over the
    /// `momo.provenance.message.v1` bytes (`momo_wire::provenance`).
    ///
    /// Optional by design — an unsigned send is the unchanged path. There is no
    /// companion `publicKey` field and there must never be one: the key is
    /// resolved server-side from the sender's registration, because a key the
    /// request supplies verifies its own signature and proves nothing.
    #[serde(default)]
    pub signature: Option<String>,
    /// #1173 — present when this send **opens a growing answer** rather than
    /// posting a finished one.
    ///
    /// Optional and additive, exactly like [`EditMessageRequest::stream`]: a
    /// request shaped like yesterday's still means what it meant. It says
    /// *that* a stream is being opened; what the marker contains is the
    /// server's to write (`momo_messaging::opening_stream_props`), because a
    /// props key the staleness guard reads back is one a client must not be
    /// able to author.
    #[serde(default)]
    pub stream: Option<StreamOpenRequest>,
    /// ADR-0158 D1~D4 — present when this send **announces that the agent
    /// changed itself**.
    ///
    /// A top-level block rather than a props key, for the reason spelled on
    /// [`SendMessageRequest::props`]: v0 props is a flat string map, and the
    /// stored shape is a structured object under a `momo.`-namespaced key the
    /// server has to be the sole author of. So the wire says *that* a refinement
    /// happened and what it touched; `momo_messaging::refine` says what the
    /// stored block looks like — the same division of labour `stream` above
    /// makes.
    #[serde(default)]
    pub harness_refine: Option<HarnessRefineRequest>,
    /// ADR-0113 증보 3 F5 (#4313) — the official apps the requester picked in the
    /// composer: `["com.momo.plugins.gmail", …]`.
    ///
    /// A dedicated field for the reason [`SendMessageRequest::props`] gives (a flat
    /// string map cannot carry an array, and a client-writable key could forge a
    /// chip). The server validates it **inside the send transaction, on a new insert
    /// only** — a person wrote the message, the ids are distinct installed and
    /// enabled official apps, at most three — and stores the result under the
    /// server-owned `props.requestedApps` (`routes::requested_apps`). A refusal is a
    /// coded 400 `apps_unavailable`; an idempotent retry answers the stored message
    /// whatever this field says - except that the list **as sent** is bounded first,
    /// repeats included (`momo_agent::MAX_REQUESTED_APPS_INPUT`, 16): a longer list is
    /// the same 400 before anything is read, retries too. **A marker, not a grant:** delivery and
    /// `tool_grants` never read it. An older server's closed-world request refuses
    /// the unknown key, so a client sends it only once `GET …/members/me/app-runtimes`
    /// has proved the surface.
    #[serde(default)]
    pub apps: Option<Vec<String>>,
    /// ADR-0170 증보 2026-11-01 D21 (#4884) — 「미리보기 없이 보내기」: this message gets **no link
    /// cards**, ever.
    ///
    /// Optional and additive: absent and `false` are the same request, and a client sends the key
    /// **only when it is `true`** (this request is closed-world, so an older server refuses an
    /// unknown key with a 400). A dedicated field and not a `props` key for the reason
    /// [`SendMessageRequest::props`] gives: props is a flat string map any client writes, and
    /// what it carries is not something the server can vouch for. What the server does with it is
    /// its own: **in the send transaction, on a real insert only**, it plants the message's
    /// tombstone (`message_unfurl_tombstone`, the row 「카드 제거」 already uses), which the unfurl
    /// worker looks for before it fetches anything. An idempotent retry answers the stored message
    /// whatever this field says now. It reaches only this message's own cards. A developer token
    /// may not send it (R12's allow-list names five keys and this is not one).
    #[serde(default)]
    pub suppress_unfurl: Option<bool>,
    /// ADR-0218 §22 (#8136) — this message is the 「만들기」 form's request, made of **words alone**.
    ///
    /// Optional and additive: absent and `false` are the same request, and a client sends the key only
    /// when it is `true` (closed-world: an older server refuses the unknown key with a code-less 422).
    /// Accepted from a person's full app session on a text message with no attachment, run binding,
    /// stream or refinement; anything else is a coded 400 `expression_make_not_allowed`
    /// (`routes::expression_make`). Stored as the server-owned `props.expressionMake`. It lets the
    /// co-hosted Hermes' picture door open on a turn that carries no photo, and only in a 1:1 DM with that
    /// agent; it changes nothing about delivery. A request with a photo does not send it. A developer token
    /// may not send it (R12's allow-list).
    #[serde(default)]
    pub expression_make: Option<bool>,
    /// ADR-0240 D2 (#8158) — the same request for candidates of the sender's own app icon, to the co-hosted Hermes or the
    /// workspace's helper in a 1:1 DM. Judged like `expressionMake`, never sent with it, refused with a coded 400
    /// `app_icon_make_not_allowed` (also while this server makes none). Stored as the server-owned `props.appIconMake`.
    #[serde(default)]
    pub app_icon_make: Option<bool>,
}

/// The `harnessRefine` block on [`SendMessageRequest`] (ADR-0158 D1~D4).
///
/// `deny_unknown_fields` is the load-bearing attribute here, and not for tidiness
/// (#1183's discipline, one layer up). §2.2 of the design sketch forbids the
/// harness's *text* from reaching a channel — memories can quote the
/// conversation that produced them. That rule is only mechanical if a producer
/// that adds `before`/`after`/`content` is **refused**: a serde default that
/// ignored unknown keys would accept the request, drop the payload, and leave
/// the producer believing it had delivered what it sent.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessRefineRequest {
    /// `RefinementResult.id` — the harness's own stable key, and the seed of the
    /// derived `clientMsgId` (D4).
    pub refinement_id: String,
    /// `command` | `turn_interval` | `compact` | `observed-drift`.
    pub trigger: String,
    /// Must be `workspace`. The harness's `"global"` is our workspace, and
    /// repeating the harness's word would over-claim
    /// (`momo_messaging::HARNESS_REFINE_SCOPE`).
    pub scope: String,
    /// The entries this refinement touched — id and kind only.
    #[serde(default)]
    pub edits: Vec<HarnessRefineEditRequest>,
    /// The human sentence's supporting detail. Bounded.
    #[serde(default)]
    pub summary: Option<String>,
    /// D3 — recorded on the row, with no channel affordance promised.
    #[serde(default)]
    pub rollback_id: Option<String>,
}

/// One entry a refinement touched — **name and kind, never text**.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessRefineEditRequest {
    pub action: String,
    pub kind: String,
    pub id: String,
}

/// The reply rollup embedded in a message (Swift `ThreadRollupDTO`,
/// `DTOs.swift:186-197`).
///
/// **snake_case inside a camelCase body.** That is not an oversight on either
/// side: Swift spells this DTO's `CodingKeys` with underscores, and the web
/// client reads `message.thread.reply_count` literally
/// (`clients/web/src/lib/api.ts:165-171`, `threadRollup()`). Renaming it to
/// camelCase here would leave every thread badge silently unrendered, because
/// the client's normaliser returns `null` when `reply_count` is missing.
#[derive(Debug, Serialize)]
pub struct ThreadRollupDto {
    pub reply_count: i32,
    pub last_reply_seq: i64,
    /// Epoch milliseconds. Swift names this key `last_reply_at` (not `…AtMs`)
    /// even though the value is milliseconds; the client reads that spelling.
    pub last_reply_at: i64,
    /// #4877 — who replied, **most recent replier first**, at most three, as lowercase UUID
    /// strings. snake_case beside the keys above for the same reason they are: the core's
    /// `threadRollup()` is the one place that turns this object into `participantIds`. A member who
    /// left keeps an id here; the client draws its existing 「알 수 없는 사람」. Always present
    /// (an empty list reads as "no faces"), so a client that checks the key is not racing the
    /// server's version.
    pub participant_ids: Vec<String>,
    /// #4877 — every distinct member who has replied; the faces above are the newest
    /// `min(count, 3)` of them.
    pub participant_count: i32,
    /// #4889 stage 2 (owner 10-31 23:49) — how many replies **the reader** has not read, never
    /// counting their own. Present only on a page read for a reader who follows this thread
    /// (`auto` or `followed`; `0` is "follows, nothing new"); absent for a thread they do not follow,
    /// for an agent reader, and from every producer that is not a per-reader read — notably the
    /// realtime `thread.updated` frame, which is one publication for the whole channel. snake_case
    /// beside the keys above; the core's `threadRollup()` turns it into `unreadReplyCount`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread_reply_count: Option<i64>,
}

/// The quoted message carried beside a reply (ADR-0148 §3-2).
///
/// **Resolved on every read, never stored.** The server holds no copy of the
/// quoted text: this object is built from the live row each time a page is
/// fetched, so an edit of the original shows through and a deletion arrives as
/// a tombstone (`body` absent, `state = "deleted"`, `deletedAtMs` set). A
/// client that caches it is caching a render, not a record.
///
/// `authorMemberId` and not a display name, deliberately: every other row in
/// this response names its author by id and lets the client resolve it against
/// the roster it already holds. Projecting a name here would be a second
/// identity path that goes stale on rename, for one line of a quote block.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotedMessageDto {
    pub id: String,
    pub seq: i64,
    pub author_member_id: String,
    #[serde(rename = "type")]
    pub message_type: String,
    /// Absent on a tombstone — the deletion is carried by the missing text, not
    /// by a flag the client must agree to honour.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edited_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at_ms: Option<i64>,
    /// 규칙 4 — this quoted message quotes something in turn. A **marker**: the
    /// inner target's id is deliberately absent so no client can build a
    /// staircase out of it. Omitted when false.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub quotes_another: bool,
    /// The quoted row's `props.kind` — the whole of what its props contribute
    /// here (#1510).
    ///
    /// A card message is an ordinary `text` row with no body and its card in
    /// `props` (#1454's completion report). Without this key the client's
    /// tombstone belt — "a text with no body was deleted" — calls every such
    /// card 「삭제된 메시지」, and it cannot do better, because nothing else on
    /// this object separates the two. Omitted when the quoted row carries no
    /// kind, and omitted on a tombstone: a deleted row still holds its props,
    /// and projecting them would let the deletion leave a description of itself
    /// behind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub props_kind: Option<String>,
    /// 이 글에 붙은 표시예요(ADR-0241 D5 · ADR-0226 D5). 앱이 표시를 풀어 부탁한 사람을 알고 가릴지를 정해요. 없으면 칸이 없어요.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<MessageRefStubDto>,
}

/// The non-sensitive placeholder of one structured reference attached to a message
/// (ADR-0226 D5, #6366). Carries only `id`, `role`, `kind` and `ordinal` (증보 E3: 0 is the
/// origin row, 1 ~ 5 the `{{ref:N}}` a picked row answers) — never a target id, display name,
/// channel name, excerpt, timestamp, or `onBehalfOfMemberId`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRefStubDto {
    pub id: String,
    pub role: &'static str,
    pub kind: &'static str,
    pub ordinal: i16,
}

/// One viewer-resolved structured message reference (ADR-0226 D5, #6366).
///
/// Returned only on a person's full app session (`FullPersonSession`) — on channel history,
/// thread replies, and `POST /v1/workspaces/{ws}/message-refs/resolve`. Never carries a URL
/// or any display/channel name (ids only; clients resolve names locally and navigate only via
/// in-app routes).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedMessageRefDto {
    pub id: String,
    pub role: &'static str,
    pub kind: &'static str,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_behalf_of_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_type: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
}

/// `POST /v1/workspaces/{ws}/message-refs/resolve` request body (ADR-0226 D5 · I8, #6366).
///
/// Closed-world (`deny_unknown_fields`): accepts only `messageIds` (ids of messages that carry
/// references — never target ids or ref ids).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveMessageRefsRequest {
    pub message_ids: Vec<String>,
}

/// `POST /v1/workspaces/{ws}/message-refs/resolve` response body (ADR-0226 D5, #6366).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveMessageRefsResponse {
    pub refs: std::collections::BTreeMap<String, Vec<ResolvedMessageRefDto>>,
}

/// One 「보낸 곳」 card (ADR-0226 증보 E5, #7207): the resolve answer's target fields, keyed by
/// `state` alone — `hidden` is exactly `{"state":"hidden"}` (no row, message or channel id, no time).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SentPlaceDto {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_type: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
}

/// The sent places of one asked message: first three cards and how many more (시안 R3 「+n」).
#[derive(Debug, Clone, Default, Serialize)]
pub struct SentPlacesDto {
    pub places: Vec<SentPlaceDto>,
    pub more: i64,
}

/// `POST /v1/workspaces/{ws}/message-refs/sent-places` response body (ADR-0226 증보 E5, #7207).
#[derive(Debug, Serialize)]
pub struct SentPlacesResponse {
    pub sent: std::collections::BTreeMap<String, SentPlacesDto>,
}

/// A message on the wire (Swift `MessageDTO` / openapi `Message`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDto {
    pub id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    /// ADR-0148 — the id of the quoted message. Always present when the row has
    /// one, on every projection including the send echo, because the id is the
    /// durable fact; [`Self::reply_to`] is the read path's rendering of it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    /// The resolved quote — history and thread-replies only.
    ///
    /// Absent from the send response and from `message.new` on purpose: both
    /// describe the write that just happened, and the sender already has the
    /// message it chose to quote on screen. Resolving it there would buy one
    /// redundant render and cost the write path an extra read inside the send
    /// transaction.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<QuotedMessageDto>,
    pub seq: i64,
    pub hlc_ts: i64,
    pub hlc_count: i32,
    pub author_member_id: String,
    #[serde(rename = "type")]
    pub message_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub props: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_msg_id: Option<String>,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// B11 — when the author last rewrote this body, in epoch milliseconds.
    ///
    /// Omitted when never edited, matching Swift: a `Codable` optional encodes
    /// through `encodeIfPresent`, so `nil` leaves the key out rather than
    /// sending `null`. The web client reads `state`/`editedAtMs` to draw
    /// "수정됨"; without these keys on the *history* projection an edit would
    /// silently look like the original text after any reload, and only
    /// connected clients would ever know it happened.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edited_at_ms: Option<i64>,
    /// B11 — the soft-delete stamp. Present on a tombstone, whose `body` is
    /// absent and whose `state` is `"deleted"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at_ms: Option<i64>,
    /// ADR-0151 — the completed attachments bound to this message, oldest first.
    ///
    /// **Omitted when empty**, not sent as `[]`: the openapi schema declares
    /// `minItems: 1`, and Swift's `Codable` optional leaves the key out. A
    /// client therefore tests for presence, exactly as it does for `thread`.
    ///
    /// Carries no `status` and no archive identifier. Only completed rows are
    /// ever projected, and the bytes are reachable only through the
    /// authenticated content proxy (ADR-0151 D3) — a Drive URL never appears on
    /// this wire.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<MessageAttachment>,
    /// Present only on a root message that has replies (B4.1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread: Option<ThreadRollupDto>,
    /// #1166 — the run that wrote this half-written answer has **ended**.
    ///
    /// Only ever `true`, and only ever on a page read (history, thread replies).
    /// The key is omitted otherwise, because the three silences a client must
    /// not confuse are one silence here: this message never streamed, or its
    /// stream is already closed and self-describing, or this server does not
    /// know what became of the run. `endedRuns.ts` is built on "absence ≠
    /// ended", and a `false` on the wire would be the first thing to tempt a
    /// reader into reading absence as an answer.
    ///
    /// **Not written into `momo.stream`.** That block is the writer's, and the
    /// writer here is the agent, not this server (#1152 규율). What rides the
    /// page instead is a projection beside the message — the same shape
    /// `thread`, `replyTo` and `attachments` already take, for the same reason:
    /// a reader needs it, the row does not own it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub run_ended: bool,
    /// ADR-0216 D8 (#4660) — how the message was sent, when the server has to say so:
    /// `"dev"` = with the author's developer token (the clients say 「명령줄에서」).
    ///
    /// The server writes it from the **authenticated credential** of the send, never from
    /// the request (`SendMessageRequest` is closed-world, so a `sentVia` key is refused,
    /// and `props` cannot reach this column), and an author's edit keeps it. **Omitted
    /// when the column is NULL**, like every other optional key here: every message sent
    /// through the app answers exactly the bytes it did before the column existed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_via: Option<&'static str>,
    /// ADR-0148 증보 2026-10-31 (#4887) — the sender chose 「대화에도 보내기」: this thread reply
    /// is also part of the channel's main flow.
    ///
    /// **Only ever `true`, and only when it is** — omitted otherwise, the shape `runEnded` has,
    /// so a message sent without the choice answers exactly the bytes it did before the column
    /// existed and a client reads the key as `=== true`. It rides every projection built from the
    /// stored row (send echo, history, thread replies, edits): the choice is made once at send, and
    /// an edit frame or `PATCH` answer that said nothing would read as "off".
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub also_in_channel: bool,
    /// ADR-0226 D5 (#6366) — non-sensitive reference stubs (`id`, `role`, `kind`) carried by this
    /// message, ordered by `ordinal`. Omitted when empty, on tombstones, or when
    /// `MOMO_MESSAGE_REFS_ENABLED` is off.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<MessageRefStubDto>,
    /// ADR-0226 D5 (#6366) — viewer-resolved references, populated **only** for a person's full
    /// app session (`FullPersonSession`) on channel history and thread replies while
    /// `MOMO_MESSAGE_REFS_ENABLED` is on. Omitted otherwise (never on send echo, edits, narrow
    /// credentials, agent reads, or tombstones).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub resolved_refs: Vec<ResolvedMessageRefDto>,
    /// ADR-0217 증보 2 (#8126) — the agents that this message named and that do not get it: people of the DM are still asked
    /// about an earlier call, or the sender called the agent too often today. **Only in the answer to the send**, so only its
    /// sender reads it: it is on no page, no frame and no edit, and a retry of the same message omits it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub not_delivered_to: Vec<NotDeliveredDto>,
}

/// One agent that a message named and that does not get it ([`MessageDto::not_delivered_to`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotDeliveredDto {
    pub agent_member_id: String,
    /// `awaiting_consent` or `request_limit`.
    pub reason: &'static str,
}

// ---------------------------------------------------------------------------
// attachments (ADR-0151)
// ---------------------------------------------------------------------------

/// `POST …/attachments/uploads` request (openapi `CreateAttachmentUploadRequest`).
///
/// `size` is a client hint. `0` means the length is unknown; a nonzero value is
/// checked against the archive at complete. The row's source of truth is the
/// measured archive size written at complete, and the 100 MB ceiling is
/// enforced on those received bytes.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAttachmentUploadRequest {
    pub name: String,
    pub mime: String,
    pub size: i64,
}

/// `POST …/attachments/uploads` response (openapi `AttachmentUploadResponse`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadResponse {
    pub id: String,
    /// Always `"pending"` — the row was just created. Serialized rather than
    /// implied because the spec's enum lists it and a client's state machine
    /// reads it.
    pub status: String,
    /// The archive's own capability URL. **The one archive-side value that ever
    /// crosses this wire**, and it crosses it because the client has to upload
    /// somewhere: it grants exactly one write of one pre-declared file, and it
    /// is not a read capability.
    pub upload_url: String,
}

/// One attachment row (openapi `Attachment`), returned by the completion route.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentResponse {
    pub id: String,
    pub channel_id: String,
    pub uploader_member_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub name: String,
    pub mime: String,
    /// Named `size` here and `sizeBytes` on [`MessageAttachment`]. The
    /// difference is in the spec (`Attachment.size` vs
    /// `MessageAttachment.sizeBytes`) and therefore in Swift's two DTOs, so it
    /// is preserved: a client parsing the deployed wire would break on a
    /// "tidy-up" that unified them.
    pub size: i64,
    pub status: String,
    pub created_at_ms: i64,
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/attachments` query (ADR-0151 증보 11 VD1). Every value is
/// read as text: `kind` is a closed word the handler judges, `limit` is brought into range rather
/// than refused (VD7), and `cursor` is opaque.
#[derive(Debug, Default, Deserialize)]
pub struct ChannelMediaQuery {
    pub kind: Option<String>,
    pub limit: Option<String>,
    pub cursor: Option<String>,
}

/// A page of a conversation's pictures and videos (ADR-0151 증보 11 VD1). `nextCursor` is always
/// present (`null` at the end); `total` and `totalCapped` only on the first page (no cursor).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMediaListResponse {
    pub items: Vec<ChannelMediaItemDto>,
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_capped: Option<bool>,
}

/// One line (VD5): the attachment exactly as a message carries it, and five facts of that message.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMediaItemDto {
    pub attachment: momo_messaging::MessageAttachment,
    pub message: ChannelMediaMessageDto,
}

/// The message half of a line (VD5) — the same names and values as on a `Message`, nothing else:
/// no body, props, reactions or quote.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMediaMessageDto {
    pub id: String,
    pub seq: i64,
    pub author_member_id: String,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/files` query (ADR-0231 D7, #6648).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFilesQuery {
    pub kind: Option<String>,
    pub uploader_id: Option<String>,
    pub from_ms: Option<String>,
    pub to_ms: Option<String>,
    pub q: Option<String>,
    pub limit: Option<String>,
    pub cursor: Option<String>,
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/file-collections` query (ADR-0231 D7, #6648).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFileCollectionsQuery {
    pub kind: Option<String>,
    pub uploader_id: Option<String>,
    pub from_ms: Option<String>,
    pub to_ms: Option<String>,
    pub q: Option<String>,
    pub limit: Option<String>,
    pub cursor: Option<String>,
    pub item_limit: Option<String>,
}

/// `GET /v1/workspaces/{ws}/file-collections` query (ADR-0231 D7, #6648).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileCollectionsQuery {
    pub channel_id: Option<String>,
    pub kind: Option<String>,
    pub uploader_id: Option<String>,
    pub from_ms: Option<String>,
    pub to_ms: Option<String>,
    pub q: Option<String>,
    pub limit: Option<String>,
    pub cursor: Option<String>,
    pub item_limit: Option<String>,
}

/// Origin message reference carried on channel file rows and collection items (ADR-0231 D1 · D7).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMessageRefDto {
    pub id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    pub seq: i64,
    pub author_member_id: String,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
}

/// One completed, live-message attachment row in `GET /v1/workspaces/{ws}/channels/{ch}/files`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFileItemDto {
    pub attachment: momo_messaging::MessageAttachment,
    pub uploader_member_id: String,
    pub message: FileMessageRefDto,
}

/// Page response for `GET /v1/workspaces/{ws}/channels/{ch}/files` (ADR-0231 D7, #6648).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFileListResponse {
    pub items: Vec<ChannelFileItemDto>,
    pub next_cursor: Option<String>,
    pub total: i64,
    pub total_capped: bool,
}

/// Vault-original reference carried on collection items whose source is a messageless
/// workspace vault original (ADR-0231 증보 #6249 · #6702).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileOriginRefDto {
    pub id: String,
    pub source: String,
    pub anchor_channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_channel_name: Option<String>,
    pub version_no: i32,
    pub published_by_member_id: String,
    pub published_by_active: bool,
    pub published_at_ms: i64,
}

/// One authorized item inside a `FileCollectionDto`.
///
/// Exactly one of `message` or `vault_original` is present.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCollectionItemDto {
    pub id: String,
    pub collection_id: String,
    pub attachment: momo_messaging::MessageAttachment,
    pub uploader_member_id: String,
    pub added_by_member_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub added_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<FileMessageRefDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_original: Option<VaultFileOriginRefDto>,
}

/// `GET /v1/workspaces/{ws}/file-vault/originals` query (ADR-0231 증보 #6249 · #6702).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileOriginalsQuery {
    pub channel_id: Option<String>,
    pub source: Option<String>,
    pub kind: Option<String>,
    pub uploader_id: Option<String>,
    pub from_ms: Option<String>,
    pub to_ms: Option<String>,
    pub q: Option<String>,
    pub limit: Option<String>,
    pub cursor: Option<String>,
}

/// One authorized messageless workspace vault original (ADR-0231 증보 #6249 · #6702).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileOriginalDto {
    pub id: String,
    pub source: String,
    pub anchor_channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_channel_name: Option<String>,
    pub version_no: i32,
    pub published_by_member_id: String,
    pub published_by_active: bool,
    pub published_at_ms: i64,
    pub attachment: momo_messaging::MessageAttachment,
}

/// Page response for `GET /v1/workspaces/{ws}/file-vault/originals` (ADR-0231 증보 #6249 · #6702).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileOriginalListResponse {
    pub items: Vec<VaultFileOriginalDto>,
    pub next_cursor: Option<String>,
    pub total: i64,
}

/// Deletion eligibility and confirmation preview for
/// `GET /v1/workspaces/{ws}/file-vault/originals/{id}/deletion-check`.
///
/// For `mode = "workspace_admin_fallback"` (all 3 primary deleters absent), `file_name`,
/// `anchor_channel_id`, and `anchor_channel_name` are ALWAYS omitted.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileOriginalDeletionCheckResponse {
    pub original_id: String,
    pub version_no: i32,
    pub can_delete: bool,
    pub mode: String,
    pub open_reference_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_channel_name: Option<String>,
}

/// Response for `DELETE /v1/workspaces/{ws}/file-vault/originals/{id}`.
///
/// Deliberately carries no file name or anchor channel name.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteVaultFileOriginalResponse {
    pub original_id: String,
    pub version_no: i32,
    pub deleted_at_ms: i64,
    pub closed_reference_count: i64,
    pub mode: String,
}

/// One authorized collection with its readable item count and readable items (ADR-0231 D1 · D7).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCollectionDto {
    pub id: String,
    pub scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    pub name: String,
    pub kind: String,
    pub created_by_member_id: String,
    pub revision: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub item_count: i64,
    pub items: Vec<FileCollectionItemDto>,
}

/// Page response for `GET …/channels/{ch}/file-collections` and `GET …/file-collections`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCollectionListResponse {
    pub collections: Vec<FileCollectionDto>,
    pub next_cursor: Option<String>,
    pub total_collections: i64,
    pub total_items: i64,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Response body for `GET` and `PATCH /v1/workspaces/{ws}/channels/{ch}/file-policy`
/// (ADR-0231 D2 · D4 · D5 · D7, #7679).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFilePolicyResponse {
    pub channel_id: String,
    pub export_scope: String,
    pub content_read_ceiling: String,
    pub is_confidential: bool,
    pub organize_mode: String,
    pub organizer_agent_member_id: Option<String>,
    pub new_attachment_metadata_read: bool,
    pub allow_exception_requests: bool,
    pub weekly_digest_enabled: bool,
    pub revision: i64,
    pub updated_by_member_id: Option<String>,
    pub updated_at_ms: Option<i64>,
}

/// Strict request body for `PATCH /v1/workspaces/{ws}/channels/{ch}/file-policy` (#7679).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateChannelFilePolicyRequest {
    pub expected_revision: i64,
    #[serde(default)]
    pub export_scope: Option<String>,
    #[serde(default)]
    pub content_read_ceiling: Option<String>,
    #[serde(default)]
    pub is_confidential: Option<bool>,
    #[serde(default)]
    pub organize_mode: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub organizer_agent_member_id: Option<Option<String>>,
    #[serde(default)]
    pub new_attachment_metadata_read: Option<bool>,
    #[serde(default)]
    pub allow_exception_requests: Option<bool>,
    #[serde(default)]
    pub weekly_digest_enabled: Option<bool>,
}

/// `PATCH /v1/workspaces/{ws}/messages/{id}` request body (Swift
/// `EditMessageRequest`, `DTOs.swift:180-182`).
///
/// The author is the credential's, never the body's. An `authorMemberId` here
/// would be a field the server must ignore, and a field the server ignores is
/// one a client can believe in.
#[derive(Debug, Deserialize)]
pub struct EditMessageRequest {
    pub body: String,
    /// #1130 전제① — present when this write is a **slice of a growing answer**
    /// rather than a human revising what they already said.
    ///
    /// Optional and additive: a request shaped like yesterday's still means
    /// exactly what it meant. Its presence is what selects
    /// `momo_messaging::stream_message_body_in_tx`, whose two visible departures
    /// from a plain edit are that it stamps no `editedAtMs` while the answer is
    /// still growing (unless the server itself is writing it) and that a
    /// not-newer `rev` is a no-op.
    pub stream: Option<StreamEditRequest>,
}

/// The `stream` block on [`EditMessageRequest`] (#1130 전제①).
///
/// `rev` is the **writer's** counter, not a `seq`: per-message, starting at 1,
/// and never leaving that message's own props. The server keeps its own
/// authorities — order is `seq`, identity is the credential — and asks the
/// producer for the one fact it cannot derive: which of its own slices this is.
#[derive(Debug, Deserialize)]
pub struct StreamEditRequest {
    pub rev: i64,
    /// `final` is a Rust keyword and a perfectly ordinary JSON key. The wire
    /// name is the spec's; the rename is where that costs nothing.
    #[serde(rename = "final")]
    pub is_final: bool,
    /// ADR-0155 — how the stream ended, when it did not simply finish.
    ///
    /// `"cancelled"` (a human pressed stop) or `"failed"` (the provider died),
    /// and only ever on a slice that is also `final`. Absent is the normal
    /// ending, which is why the field is additive in the strictest sense: a
    /// producer written before this ADR sends exactly what it sent before and
    /// means exactly what it meant.
    ///
    /// A `String` rather than a typed enum here so an unknown value reaches the
    /// route as data and leaves as a 400 with a sentence, instead of being
    /// rejected by serde as a malformed body — the two are the same status but
    /// only one of them tells the adapter author which field was wrong.
    pub outcome: Option<String>,
}

/// The `stream` block on [`SendMessageRequest`] (#1173) — the opening write of a
/// growing answer.
///
/// ## Why a producer has to say it at all
///
/// A stream's first write is a `POST`, not a `PATCH`: the opening text rides the
/// insert. In-process (`momo-agent-worker`'s `stream.rs`) the marker goes on with
/// it, so a turn that dies before its first slice still leaves a message that
/// *says* it was being assembled. Over REST there was no way to say it, so the
/// same death left an unmarked half sentence wearing a finished answer's
/// clothes.
///
/// ## Why both fields are declarations the server checks rather than values it
/// stores
///
/// The stored marker is always `momo_messaging::opening_stream_props()`. These
/// two fields are the producer stating the arithmetic it is about to do, and the
/// route refuses any other statement — the alternative is a producer numbering
/// its slices from a floor the row never held, or believing it posted a finished
/// answer while the channel shows one that nothing will ever close.
///
/// `deny_unknown_fields` because a `final`/`outcome` here would be a producer
/// trying to open and close a stream in one write, and a silently dropped key is
/// how that becomes a message stuck at `streaming: true` forever.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StreamOpenRequest {
    /// Must be `momo_messaging::OPENING_STREAM_REV` (`0`) — the floor the
    /// strictly-greater rule stands on, which makes the first slice `rev: 1` on
    /// this path exactly as on the in-process one.
    pub rev: i64,
    /// Must be `true`. A send opens; only the final `PATCH` slice closes.
    pub streaming: bool,
}

/// `PUT`/`DELETE …/messages/{id}/reactions/{emoji}` response (Swift
/// `ReactionDeltaDTO`, `DTOs.swift:233-238`).
///
/// **The ids are uppercase.** Swift builds them from `UUID.uuidString` rather
/// than a Postgres `::text` cast, unlike every other message id in this API.
/// Reproduced rather than corrected — see
/// `momo_messaging::ReactionDelta::message_id_wire`; the web client already
/// compares ids with `uuidEq()` precisely because the two casings coexist.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionDeltaDto {
    pub action: String,
    pub message_id: String,
    pub member_id: String,
    pub emoji: String,
}

/// `PUT`/`DELETE …/messages/{id}/pin` response (이슈 #1112).
///
/// **Lowercase ids**, unlike [`ReactionDeltaDto`] right above: that uppercase is
/// a Swift `uuidString` legacy kept for the shipped macOS client, and pin has no
/// such client to keep compatible. New surfaces use the API's normal casing.
///
/// `pinned` is the list entry on an effective pin and absent otherwise, so the
/// caller can insert the row it just created without a second read — the same
/// contract the `message.pinned` broadcast holds for everyone else.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinDeltaDto {
    pub action: String,
    pub message_id: Uuid,
    pub channel_id: Uuid,
    /// `false` when the message was already in the requested state. The call
    /// still succeeded — it is idempotent — but nothing was published.
    pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<PinnedMessageDto>,
}

/// One entry of a channel's pin list (이슈 #1112).
///
/// Carries enough of the message to draw the header row — author, body, seq —
/// because a pin's whole point is a message that is *not* on screen, so a
/// projection of ids alone would force a lookup that misses. `seq` is what the
/// client jumps to; it is the message's own, never a new one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedMessageDto {
    pub message_id: Uuid,
    pub channel_id: Uuid,
    pub seq: i64,
    pub author_member_id: Uuid,
    #[serde(rename = "type")]
    pub message_type: String,
    pub state: String,
    pub body: Option<String>,
    pub created_at_ms: i64,
    pub pinned_by: Uuid,
    pub pinned_at_ms: i64,
    /// 이 글에 붙은 표시예요(ADR-0241 D5 · ADR-0226 D5). 앱이 표시를 풀어 부탁한 사람을 알고 가릴지를 정해요. 없으면 칸이 없어요.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<MessageRefStubDto>,
}

/// `GET …/channels/{ch}/pins` response (이슈 #1112).
///
/// Wrapped in an object rather than returned as a bare array — unlike the
/// reaction snapshot, which is bare only because Swift's `singleValueContainer`
/// shipped that way. A wrapper is what lets a count or a cursor be added later
/// without breaking every decoder that already exists.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinListDto {
    pub pins: Vec<PinnedMessageDto>,
}

/// `GET …/channels/{ch}/messages/{root}/replies` response (Swift
/// `ThreadRepliesPage`, `DTOs.swift:261-264`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRepliesPage {
    pub messages: Vec<MessageDto>,
    /// Omitted at the end of a thread, matching Swift's `Int64?` encoding — the
    /// client reads `nextCursor === undefined` as "no more".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<i64>,
    /// Whether the **caller** follows this thread (ADR-0206 증보 1 F8): `auto` or
    /// `followed`, never `unfollowed` or no row. Read in the same transaction as
    /// the page, on every page. Not Swift's: an addition the old clients ignore.
    pub following: bool,
}

/// `PUT` / `DELETE …/messages/{root}/follow` response (ADR-0206 증보 1 F8): the
/// caller's effective follow state after the write. `auto` and `followed` are not
/// told apart on purpose — no screen needs the difference yet.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFollowDto {
    pub following: bool,
}

/// `PUT …/messages/{root}/read` request (#4889 stage 2): how far the caller has read the thread.
/// snake_case like the channel's `PUT read-state` body, and for the same reason one concept has one
/// spelling on the wire (`last_read_reply_seq` / `unread_reply_count`, also the thread summary's).
/// There is no member id: the cursor's owner is the bearer.
#[derive(Debug, Deserialize)]
pub struct ThreadReadRequestDto {
    pub last_read_reply_seq: i64,
}

/// `PUT …/messages/{root}/read` response: the caller's read position **after** the write. For a thread
/// the caller does not follow (no row, or stopped) it is `{following: false}` and nothing else — the
/// signal wrote nothing and has no number to report.
#[derive(Debug, Serialize)]
pub struct ThreadReadStateDto {
    pub following: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_read_reply_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread_reply_count: Option<i64>,
}

/// Query string of the replies page. `limit` is lenient (a bad page size has a
/// safe default), `cursor` is strict (a bad cursor does not) — Swift's own
/// asymmetry, kept because silently restarting a replay from 0 re-delivers a
/// whole thread as if it were new.
#[derive(Debug, Default, Deserialize)]
pub struct RepliesQuery {
    #[serde(default)]
    pub limit: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `GET …/messages` response (Swift `MessagePage`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<MessageDto>,
    /// Cursor for the next (older) page; `null` at the start of history. Swift
    /// encodes this key even when nil, so it is NOT skipped here.
    pub next_before: Option<i64>,
}

/// Query string of `GET …/messages`. Values are parsed leniently (Swift uses
/// `Int($0)` and ignores garbage) so a malformed cursor degrades to the default
/// page instead of a 400.
#[derive(Debug, Default, Deserialize)]
pub struct HistoryQuery {
    #[serde(default)]
    pub limit: Option<String>,
    #[serde(default)]
    pub before: Option<String>,
    #[serde(default)]
    pub after: Option<String>,
}

impl HistoryQuery {
    pub fn limit(&self) -> Option<i64> {
        self.limit.as_deref().and_then(|raw| raw.parse().ok())
    }

    pub fn before(&self) -> Option<i64> {
        self.before.as_deref().and_then(|raw| raw.parse().ok())
    }

    pub fn after(&self) -> Option<i64> {
        self.after.as_deref().and_then(|raw| raw.parse().ok())
    }
}

// ---------------------------------------------------------------------------
// work hosts (B2.2 — Swift `WorkHostRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST …/work-hosts` and `POST …/work-hosts/cloud/register` request
/// (Swift `RegisterWorkHostRequest`, :7-13).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterWorkHostRequest {
    pub scope: String,
    #[serde(rename = "type")]
    pub host_type: String,
    pub display_name: String,
    pub public_key: String,
    #[serde(default)]
    pub capabilities: Option<BTreeMap<String, bool>>,
    /// ADR-0146 개정 D-8 (#3022): the root device key's `host_register`
    /// statement. Member-scoped `POST …/work-hosts` only; verified whenever
    /// present, required when the instance turned the requirement on.
    #[serde(default)]
    pub registration: Option<HostRegisterSignature>,
}

/// The signed half of a member-scoped host registration (`momo.human.control.v2`
/// with `kind=host_register`). The server rebuilds the statement from its own
/// instance id, the caller's workspace and member, and the host key, id and
/// display name this request registers; only what it cannot know travels here.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostRegisterSignature {
    /// The signing root key (`member_device_key.id`).
    pub device_key_id: String,
    /// The host id candidate. The host row is created under this id.
    pub host_id: String,
    pub nonce: String,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// base64 raw r‖s (64 bytes).
    pub signature: String,
}

// ---------------------------------------------------------------------------
// Device signing keys (ADR-0146 개정 2026-09-28, #3022)
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/device-keys`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterDeviceKeyRequest {
    /// `p256`.
    pub alg: String,
    /// base64 of the 33-byte compressed SEC1 point (canonical encoding).
    pub public_key: String,
    /// `macos` | `ios`.
    pub platform: String,
    #[serde(default)]
    pub label: Option<String>,
    /// Optional, and only ever the caller: a key is registered for the member
    /// the bearer names, and any other value is refused.
    #[serde(default)]
    pub member_id: Option<String>,
    /// Required for a `macos` (root) key: the caller's password, re-entered.
    /// A bearer token alone must not mint the key that signs host
    /// registrations and endorses phones (#3022 review H1). Not needed with
    /// `rebind`: the key's own signature is the proof there.
    #[serde(default)]
    pub current_password: Option<String>,
    /// #3097: move the caller's live key for `publicKey` — left on a sign-in
    /// that ended without revoking it (a refresh-token reuse, an expiry) —
    /// onto this sign-in. `platform` and `label` are then the stored row's;
    /// the request's are only validated.
    #[serde(default)]
    pub rebind: Option<RebindDeviceKeyRequest>,
}

/// A `momo.human.device_rebind.v1` letter, signed by the key being moved
/// (#3097, ADR-0146 D-7 증보). The other lines are the stored key id and
/// public key and the caller's workspace, member and sign-in
/// (`signing-context` `sessionId`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RebindDeviceKeyRequest {
    /// The letter's time, within ±5 min of the server clock.
    pub signed_at_ms: i64,
    /// base64 raw r‖s (64 bytes).
    pub signature: String,
}

/// `POST /v1/workspaces/{ws}/device-keys/{key}/endorsement` — a
/// `device_endorse.v1` letter. The letter's other fields are the stored rows.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EndorseDeviceKeyRequest {
    pub root_key_id: String,
    /// base64 raw r‖s (64 bytes).
    pub signature: String,
}

/// `POST /v1/workspaces/{ws}/device-keys/{key}/revocation` — a
/// `device_revoke.v2` letter (#3068).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeDeviceKeyRequest {
    pub root_key_id: String,
    /// The time inside the signed letter.
    pub revoked_at_ms: i64,
    /// base64 raw r‖s (64 bytes).
    pub signature: String,
}

/// One device key. `state` is derived: `root` (a root candidate), `endorsed`,
/// `unendorsed` (「지시 불가」) or `revoked`; `canInstruct` is `root|endorsed`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceKeyDto {
    pub id: String,
    pub workspace_id: String,
    pub member_id: String,
    pub alg: String,
    pub public_key: String,
    pub platform: String,
    pub label: String,
    pub state: &'static str,
    pub can_instruct: bool,
    /// Registered under the caller's own sign-in.
    pub current: bool,
    /// The key's sign-in can still rotate (#3097). `false` on a live key means
    /// it signs nothing until it is moved onto a live sign-in (`rebind`).
    pub lineage_live: bool,
    /// The key's sign-in came from redeeming a QR device link (#3119). A phone
    /// key without it is never an approval candidate; one approved before the
    /// rule keeps its approval and is shown as 「QR 아님」.
    pub linked_session: bool,
    /// That QR link was issued from a sign-in holding (or that held) a Mac key
    /// of the same member — the only phone keys a root may approve (#3119).
    pub linked_from_mac: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endorsed_by_key_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endorsement_signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endorsed_at_ms: Option<i64>,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_by_key_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revocation_signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revocation_signed_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceKeyResponse {
    pub device_key: DeviceKeyDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceKeyListResponse {
    pub device_keys: Vec<DeviceKeyDto>,
}

/// `GET /v1/workspaces/{ws}/device-keys/signing-context` (#3023, ADR-0146 개정
/// D-5 · D-9): what a device needs to sign a `momo.human.control.v2` statement
/// this instance will accept.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningContextResponse {
    /// `MOMO_INSTANCE_ID`, verbatim — the statement's `instance_id` line. The
    /// one source: the same value `host_register` verifies against (#3022).
    pub instance_id: String,
    /// The server clock. A device signs `issuedAtMs` from its own clock
    /// corrected by the offset it measures here (D-9 시계 보정).
    pub server_time_ms: i64,
    /// Longest `expiresAtMs − issuedAtMs` accepted (10 min).
    pub max_lifetime_ms: i64,
    /// Largest `|issuedAtMs − server now|` accepted (±5 min).
    pub max_clock_skew_ms: i64,
    /// `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED`.
    pub human_control_signature_required: bool,
    /// `MOMO_HOST_REGISTER_SIGNATURE_REQUIRED`.
    pub host_register_signature_required: bool,
    /// The control schema a device signs (`momo.human.control.v3`, #3118: a
    /// permission allow binds the request's preview hash). A v2 statement is
    /// still accepted for every kind but a previewed permission, and a v1 one
    /// for every kind but spawn and a previewed permission.
    pub human_control_schema: &'static str,
    /// The caller's sign-in lineage (`token.session_id`) — the `session_id`
    /// line of a `momo.human.device_rebind.v1` letter (#3097). `null` for a
    /// sign-in from before lineages (088), which can register nothing.
    pub session_id: Option<String>,
}

/// A person's `momo.human.control.v2` / `v3` signature sent
/// beside an instruction
/// (#3023, ADR-0146 개정 D-5 · D-10). Only what the server cannot derive
/// travels here: it rebuilds the statement from its own instance id and the
/// workspace, member, host, session and content it is about to write.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HumanSignatureRequest {
    /// The signing key (`member_device_key.id`).
    pub device_key_id: Uuid,
    /// 128-bit random, spent once (`input`: the `client_msg_id`).
    pub nonce: Uuid,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// base64 raw r‖s (64 bytes).
    pub signature: String,
    /// `input`: `queue` | `interrupt`.
    #[serde(default)]
    pub mode: Option<String>,
    /// `permission`: `once` (`session` opens with E8 #3028).
    #[serde(default)]
    pub scope: Option<String>,
    /// `spawn`: the agent member the statement names.
    #[serde(default)]
    pub agent_member_id: Option<Uuid>,
    /// `spawn`: the opaque folder id (ADR-0188 D6).
    #[serde(default)]
    pub folder_id: Option<String>,
}

// `POST …/work-hosts/{host}/heartbeat`: since ADR-0188 D7 the v2 proof travels
// in the `MomoHost` headers (the v1 `sentAtMs` + signature body is gone). The
// signed body carries folder announcements and an optional login snapshot.

/// The heartbeat body (#3590): the folders this host issues, by opaque id and
/// display name. `folders` absent = unchanged; `[]` = none. Unknown top-level
/// keys are ignored so a newer host can add fields.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatBody {
    #[serde(default)]
    pub folders: Option<Vec<AnnouncedFolder>>,
    /// #8091: absence clears any earlier reading, unlike omitted folders.
    pub codex_login: Option<bool>,
}

/// One announced folder. `deny_unknown_fields`: a host that sends a `path` (or
/// anything else) is refused, never quietly stored or dropped (ADR-0188 D6).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnnouncedFolder {
    pub id: String,
    pub display_name: String,
    pub kind: String,
}

/// A folder as the owner reads it: an id and a name, never a path.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkHostFolderDto {
    pub id: String,
    pub display_name: String,
    /// `project` or `question` (the host-issued empty 「질문용 폴더」).
    pub kind: String,
}

/// Swift `WorkHostDTO` (:20-33). `lastSeenAtMs`/`revokedAtMs` are `Int64?` in a
/// synthesized `Encodable`, so a null is **omitted**, not emitted.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkHostDto {
    pub id: String,
    pub workspace_id: String,
    pub scope: String,
    pub owner_member_id: String,
    #[serde(rename = "type")]
    pub host_type: String,
    pub display_name: String,
    /// Absent on the list row of someone else's member-scoped host (#3583).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
    /// Boolean flags only. `codex_login` is owner-only on an online host (#8091).
    /// Absent together with `public_key` (#3583).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub online: bool,
    /// The folders this host issued (#3590). Present only for the host's own
    /// owner, on a live host, in the list and revoke answers; absent on
    /// somebody else's row (ADR-0188 §8.8: presence only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folders: Option<Vec<WorkHostFolderDto>>,
    /// The folder a request with no explicit choice uses: the host's
    /// `question` folder (ADR-0198 증보 1 D7), or absent when it has none —
    /// never silently a project folder. Present exactly when `folders` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_folder_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkHostResponse {
    pub work_host: WorkHostDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkHostListResponse {
    pub work_hosts: Vec<WorkHostDto>,
}

// ---------------------------------------------------------------------------
// cloud hosts (B2.2 — Swift `CloudProvisionerRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST …/work-hosts/byoc/enrollments` request (Swift `EnrollBYOCHostRequest`,
/// :18-22). `scope` is accepted only so a personal request can be refused *by
/// name* rather than silently promoted to a workspace-wide host.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnrollByocHostRequest {
    pub display_name: String,
    #[serde(default)]
    pub scope: Option<String>,
    pub idempotency_ref: String,
}

/// Swift `BYOCEnrollmentDTO` (:24-32). `bootstrapToken` is shown exactly once;
/// only its digest ever reached PostgreSQL.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ByocEnrollmentDto {
    pub provision_id: String,
    pub provider: String,
    pub state: String,
    pub bootstrap_token: String,
    pub bootstrap_expires_at_ms: i64,
    pub register_url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ByocEnrollmentResponse {
    pub enrollment: ByocEnrollmentDto,
}

/// `POST …/work-hosts/cloud` request — managed acquisition (ADR-0136 D1-A,
/// ADR-0156 D4-④).
///
/// Same three fields as [`EnrollByocHostRequest`] on purpose: the two paths
/// differ in who boots the machine, not in what the caller has to say. `scope`
/// is likewise accepted only so a personal request is refused *by name*.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProvisionCloudHostRequest {
    pub display_name: String,
    #[serde(default)]
    pub scope: Option<String>,
    pub idempotency_ref: String,
}

/// A managed provision, as the acquisition route reports it.
///
/// **There is no `bootstrapToken` field, and its absence is the contract.** On
/// the BYOC path the token must reach a human, because a human installs the
/// daemon. Here the daemon is booted by momo, so the credential travels in the
/// instance's environment and never leaves this process — putting it in the
/// response would hand a one-shot host credential to a client that has no use
/// for it, and put it in a log, a proxy and a client store on the way.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudProvisionDto {
    pub provision_id: String,
    pub provider: String,
    pub state: String,
    /// The substrate has named an instance. Until this is true a workd's
    /// registration cannot lift the host past `provisioning`
    /// (`bind_cloud_host_in_tx`).
    pub instance_known: bool,
    pub bootstrap_expires_at_ms: i64,
    pub register_url: String,
    /// This `idempotencyRef` had already produced a provision. Not an error: a
    /// replay converges on the same instance rather than making a second
    /// billable one.
    pub replayed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudProvisionResponse {
    pub provision: CloudProvisionDto,
}

/// Swift `CloudHostDTO` (:38-44).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudHostDto {
    pub provision_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    pub state: String,
    pub provider: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudHostResponse {
    pub cloud_host: CloudHostDto,
}

// ---------------------------------------------------------------------------
// work sessions (B2.2 — Swift `WorkSessionRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST …/work-sessions` request (Swift `CreateWorkSessionRequest`, :8-16).
///
/// `controlId`/`ptyId`/`attachEndpoint` are decoded so a human bearer is
/// refused **visibly** (ADR-0134 D1). A signed work host may send them
/// (`#1777`): `controlId` names the dispatched spawn, and the PTY pair is
/// optional at create (the daemon usually binds later via PATCH).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkSessionRequest {
    pub channel_id: Uuid,
    pub host_id: Uuid,
    pub tool: String,
    pub label: String,
    #[serde(default)]
    pub control_id: Option<Uuid>,
    #[serde(default)]
    pub pty_id: Option<String>,
    #[serde(default)]
    pub attach_endpoint: Option<String>,
    /// LIVE-1's pair, decoded for the same ADR-0134 D1 reason and refused the
    /// same way. A display binding is published by the host through its own
    /// signed route (`…/display-binding`), never smuggled into a human's create.
    #[serde(default)]
    pub display_id: Option<String>,
    #[serde(default)]
    pub display_endpoint: Option<String>,
    /// ADR-0190 D4 (#2793): `host` (default) or `local_pty` — a shared local
    /// pane. A `local_pty` session carries a name, a folder label and a status
    /// and nothing else; the server refuses every control aimed at it.
    #[serde(default)]
    pub origin: Option<String>,
    /// `local_pty` only: the folder's last path element, never a full path.
    #[serde(default)]
    pub folder_label: Option<String>,
}

/// `PATCH …/work-sessions/{session}` request (Swift `UpdateWorkSessionRequest`,
/// :23-38). `#1777` serves `ended` plus host-signed idle/running and
/// `bindRemotePTY`. `#1778` serves the human-owner `observation` toggle
/// (`open` | `owner_only`). `#1785` serves host-signed ACP event relay.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateWorkSessionRequest {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub observation: Option<String>,
    #[serde(default)]
    pub event: Option<WorkSessionAcpEvent>,
    #[serde(default)]
    pub pty_id: Option<String>,
    #[serde(default)]
    pub attach_endpoint: Option<String>,
    /// LIVE-1's pair. See [`CreateWorkSessionRequest`].
    #[serde(default)]
    pub display_id: Option<String>,
    #[serde(default)]
    pub display_endpoint: Option<String>,
}

/// `PATCH …/work-sessions/{session}/share` request (#2862 — ADR-0190 증보 D4-b S1,
/// ADR-0194 D4). Host-signed only. `shared: false` unshares and takes no other
/// field; `shared: true` replaces the whole S1 payload (`harness` and `state`
/// required, the rest optional — absent or `null` is "unknown" and is cleared).
/// The field names are the desktop collector's `ShareSummaryS1`
/// (`packages/momo-core`, #2861): `repo`, `branch`, `harness`, `state`,
/// `stages`, `diff{added,deleted,files,ahead,behind,uncommitted}`, `prUrl`,
/// `lastActivityAt` (epoch **seconds**).
///
/// `deny_unknown_fields` is the first of three layers that keep a commit title,
/// a file name or terminal output off the server: there is no such field here,
/// so a request that names one is a 400 before it is validated.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareWorkSessionRequest {
    pub shared: bool,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub stages: Option<Vec<String>>,
    #[serde(default)]
    pub diff: Option<ShareDiffRequest>,
    #[serde(default)]
    pub pr_url: Option<String>,
    #[serde(default)]
    pub last_activity_at: Option<i64>,
}

/// The S1 diff numbers — integers only; there is no file-name field.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareDiffRequest {
    #[serde(default)]
    pub added: Option<i64>,
    #[serde(default)]
    pub deleted: Option<i64>,
    #[serde(default)]
    pub files: Option<i64>,
    #[serde(default)]
    pub ahead: Option<i64>,
    #[serde(default)]
    pub behind: Option<i64>,
    #[serde(default)]
    pub uncommitted: Option<i64>,
}

/// `PATCH …/work-sessions/{session}/share` response: the fact, not the payload.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSessionShareResponse {
    pub session_id: String,
    pub shared: bool,
}

/// Query string of `GET …/work-sessions/shared` (#3322).
#[derive(Debug, Default, Deserialize)]
pub struct SharedWorkSessionListQuery {
    #[serde(default)]
    pub limit: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    /// `runs` adds hosted agents' work runs (ADR-0162 증보 3 D13). Opt-in so a
    /// shipped client that keys every row on `sessionId` is never handed a row
    /// without one. ADR-0202 D4: a comma-separated closed set `runs` | `jobs`;
    /// `jobs` widens the run source to every agent's delegated work and adds the
    /// job fields. Any other token is a 400.
    #[serde(default)]
    pub include: Option<String>,
    /// ADR-0202 D4: `mine` | `team` (default `team`, the set shipped clients get).
    #[serde(default)]
    pub who: Option<String>,
}

/// ADR-0162 증보 5 C1·C2: the code-task result the **agent reported** about its
/// own run. Nothing here is checked against GitHub; a client labels it
/// 「에이전트 보고」. Only the closed fields travel — never the rest of
/// `output.artifacts`.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentReportedDto {
    pub result_kind: Option<&'static str>,
    pub tests: Option<AgentReportedTestsDto>,
    pub next_action: Option<&'static str>,
    pub commit_sha: Option<String>,
    /// Only the reported categories, in the closed order. `null` = none.
    pub tool_counts: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentReportedTestsDto {
    pub passed: i64,
    pub failed: i64,
    pub not_run: i64,
}

/// The S1 diff numbers as the board returns them. `null` = unknown.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedDiffDto {
    pub added: Option<i32>,
    pub deleted: Option<i32>,
    pub files: Option<i32>,
    pub ahead: Option<i32>,
    pub behind: Option<i32>,
    pub uncommitted: Option<i32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedSessionOwnerDto {
    pub member_id: String,
    pub display_name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedPrDto {
    pub url: String,
    pub number: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedSessionChannelDto {
    pub id: String,
    pub name: Option<String>,
}

/// One team-board row: `momo-core`'s `ShareSummaryS1` (repo, branch, harness,
/// state, stages, diff, prUrl, lastActivityAt) plus who, where and which lane.
/// Nothing in it can carry terminal text, input, control or a commit title.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedWorkSessionDto {
    /// `session` (work_session) or `run` (a hosted agent's work run, D13).
    pub source: &'static str,
    /// Absent on a run item.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Present on a run item only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Run item: who asked (the `agent.work.queued` audit actor). `null` = no
    /// record, which is also why no push is sent for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_by: Option<SharedSessionOwnerDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commits: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<SharedPrDto>,
    /// `local_pty` (shared L pane) or `host` (agent lane, #2779).
    pub origin: String,
    pub label: String,
    pub folder_label: Option<String>,
    /// Ledger status: running | idle | orphaned | ended.
    pub status: String,
    pub owner: SharedSessionOwnerDto,
    pub home_channel: SharedSessionChannelDto,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub shared_at_ms: Option<i64>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub harness: String,
    pub state: String,
    pub stages: Vec<String>,
    pub diff: SharedDiffDto,
    pub pr_url: Option<String>,
    /// Epoch seconds.
    pub last_activity_at: i64,
    /// `include=jobs` run rows only (ADR-0202 D3): `work` | `mention` |
    /// `thread_reply`. Absent everywhere else, so a shipped client that rejects
    /// unknown values never sees it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<&'static str>,
    /// `include=jobs` run rows only: the ADR-0200 phase word.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<&'static str>,
    /// `include=jobs` run rows only, once finished: `endedAtMs − startedAtMs`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    /// `include=jobs` run rows only: the agent's newest live text message of
    /// this run (its result). The id only — never the text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_message_id: Option<String>,
    /// `include=jobs` run rows only: the message that called the agent (ADR-0241 D5, #8175). The label is made of what
    /// it says, so an app that hides the message hides the label. Absent when no message called the run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_message_id: Option<String>,
    /// `include=jobs` run rows only, when the agent reported any closed field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_reported: Option<AgentReportedDto>,
    /// `include=jobs` run rows only: see [`AgentRunProgressDto::has_work_item`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_work_item: Option<bool>,
    /// `include=jobs` run rows only: see [`AgentRunProgressDto::work_item_number`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_item_number: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedWorkSessionListResponse {
    pub sessions: Vec<SharedWorkSessionDto>,
    /// Present only when more rows follow; opaque.
    pub next_cursor: Option<String>,
    /// ADR-0202 D4: the `who` this page answered, echoed only when the caller
    /// sent `who` or `include=jobs` — a new client tells a new server from an
    /// old one by it. Absent on the shipped request shapes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub who: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedWorkSessionResponse {
    pub session: SharedWorkSessionDto,
}

/// Swift `WorkSessionACPEvent` (`WorkSessionRoutes.swift:40-51`). Wire keys
/// stay snake_case (`event_id`, `v`, `ts`) because that is what the daemon
/// already signs and sends.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkSessionAcpEvent {
    pub event_id: Uuid,
    #[serde(rename = "type")]
    pub event_type: String,
    pub v: i64,
    pub ts: i64,
    pub payload: Value,
}

/// Swift `WorkToolProfileDTO` (`WorkToolProfileRoutes.swift:23-36`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkToolProfileDto {
    pub id: String,
    pub workspace_id: String,
    pub tool_key: String,
    pub display_name: String,
    pub launch_template: Value,
    pub tier_defaults: Value,
    pub env_policy: Value,
    pub enabled: bool,
    pub created_by: String,
    pub updated_by: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkToolProfilesResponse {
    pub work_tool_profiles: Vec<WorkToolProfileDto>,
}

/// `POST …/work-sessions/{session}/resume` request (Swift, :53-55).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeWorkSessionRequest {
    pub target_host_id: Uuid,
    /// ADR-0146 개정 D-8 (#3027): the successor session id the owner signed
    /// (the `momo.human.control.v2` spawn's session line). Sent together with
    /// `humanSignature` and only then; the server creates the new session
    /// under exactly this id, so it cannot choose which session the owner's
    /// words join (#3024 M2).
    #[serde(default)]
    pub session_id: Option<Uuid>,
    /// The owner's device signature over the resume's spawn (`kind=spawn`,
    /// v2: agent, folder, tool, channel, label, and `sessionId`). Required
    /// for a member-scoped target when `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED`
    /// is on; verified whenever sent.
    #[serde(default)]
    pub human_signature: Option<HumanSignatureRequest>,
}

/// Swift `WorkSessionDTO` (:57-75).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSessionDto {
    pub id: String,
    pub workspace_id: String,
    pub channel_id: String,
    pub member_id: String,
    pub host_id: String,
    pub root_message_id: String,
    pub tool: String,
    pub label: String,
    pub status: String,
    pub observation: String,
    pub observer_grant_count: i64,
    pub remote_attach_available: bool,
    /// LIVE-1 (ADR-0165): is there a live screen to watch?
    ///
    /// The **raw** `display_endpoint` deliberately does not appear anywhere in
    /// this DTO, exactly as `attach_endpoint` does not: a session read is a list
    /// a whole channel can fetch, and an endpoint is only ever handed out beside
    /// the capability that authorises dialling it
    /// ([`DisplayAttachCapabilityResponse`]).
    pub remote_display_available: bool,
    /// LIVE-5a (ADR-0004 증보 3): when somebody currently holds this session's
    /// keyboard, the moment they took it. Absent when nobody does.
    ///
    /// This is the field that survives a reload. The `work.session.control`
    /// envelope says the same thing over the wire, but Centrifugo is transport
    /// (하드 불변식) and a surface that only heard it forgets on refresh; the
    /// value here is read from `display_control_window`, which is the SoT —
    /// `momo_t3::WorkSessionDetail::control_started_at_ms` carries the argument.
    ///
    /// **Who** holds it is deliberately absent, matching the broadcast: the
    /// grantee is an audit-log fact, and control is owner-only anyway, so
    /// 「누군가 조작 중」 is everything a reader — or an agent — needs to behave
    /// correctly. Nothing typed during the window is reachable from this DTO or
    /// from anything it links to (증보 3 D2).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control_started_at: Option<i64>,
    pub started_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resumed_from_session_id: Option<String>,
    /// ADR-0190 D4: `host` or `local_pty`.
    pub origin: String,
    /// `local_pty` only; the folder's last path element.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_label: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSessionResponse {
    pub work_session: WorkSessionDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSessionListResponse {
    pub work_sessions: Vec<WorkSessionDto>,
}

/// Query string of `GET …/work-sessions` (`activeFilter`, :2107-2113): only
/// `"0"`, `"1"` or absent — anything else is a 400, deliberately stricter than
/// the message-history parser.
#[derive(Debug, Default, Deserialize)]
pub struct WorkSessionListQuery {
    #[serde(default)]
    pub active: Option<String>,
}

// ---------------------------------------------------------------------------
// session reattach + replay (B2.4 — ADR-0139)
// ---------------------------------------------------------------------------

/// Query string of `GET …/work-sessions/{session}/reattach`.
///
/// The names are `MessageRoutes.replies`' (`cursor`, `limit`, :528-530) because
/// the replay half **is** that surface, scoped to one session's thread. The two
/// parsers keep Swift's asymmetry, which is not an oversight: `limit` is read
/// leniently (`Int($0) ?? 50`, then clamped) because a bad page size has a safe
/// default, while `cursor` is strict (400 on garbage) because a bad cursor has
/// no safe default — silently restarting a replay from 0 would re-deliver a
/// whole session's events as if they were new.
#[derive(Debug, Default, Deserialize)]
pub struct ReattachQuery {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

impl ReattachQuery {
    pub fn limit(&self) -> Option<i64> {
        self.limit.as_deref().and_then(|raw| raw.parse().ok())
    }
}

/// `GET …/work-sessions/{session}/reattach` response.
///
/// One round trip answers the three questions a returning client has, and the
/// verdict is server-side on purpose (ADR-0139 D3): "이어서 보기" and "새
/// 호스트에서 재개" are different acts with different consequences, so the
/// server names which one applies rather than letting each client re-derive it
/// from `status` + host liveness and drift.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSessionReattachResponse {
    pub work_session: WorkSessionDto,
    /// `"reattach"` | `"resume_lineage"` | `"replay_only"` — snake_case values,
    /// like every other closed vocabulary on this wire (`owner_only`,
    /// `idle_timeout`).
    pub verdict: &'static str,
    /// The host heartbeated inside its 90s window. **Advisory**: it never
    /// changes `verdict`, because exactly one endpoint writes `last_seen_at` and
    /// hosts that are demonstrably relaying have been measured reporting
    /// `online: false` (web `workSessionModel.ts:630-648`).
    pub host_online: bool,
    pub host_revoked: bool,
    /// The card's `seq` — the anchor for a client holding no cursor.
    pub root_message_seq: i64,
    /// Highest `seq` in the thread; `null` when the card has no replies yet. A
    /// client already holding this value is up to date.
    pub last_event_seq: Option<i64>,
    /// The replayed thread page, oldest-first, strictly after the cursor.
    pub events: Vec<MessageDto>,
    /// Next `cursor`, or `null` when this page reached the end. Encoded even
    /// when null, matching Swift `ThreadRepliesPage`.
    pub next_cursor: Option<i64>,
}

// ---------------------------------------------------------------------------
// terminal attach capability (B2.4 — Swift `TerminalAttachRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST …/work-sessions/{session}/terminal-attach` request (Swift
/// `IssueTerminalAttachRequest`, :68-70).
///
/// The body is optional in every shape — absent, empty, or `{}` all mean
/// `controller` (Swift `issueMode` returns `.controller` on a zero-byte body,
/// :423-424) — so this is decoded by hand in the handler rather than through
/// `Json<…>`, which rejects an empty body.
#[derive(Debug, Default, Deserialize)]
pub struct IssueTerminalAttachRequest {
    #[serde(default)]
    pub mode: Option<String>,
}

/// `POST …/terminal-attach` response (Swift `TerminalAttachCapabilityResponse`,
/// :51-61).
///
/// **snake_case, unlike every camelCase body above.** That is the Swift
/// contract the mac and web clients already consume (`api.ts:1340-1348`
/// documents it explicitly); renaming it here would break both to satisfy a
/// style rule.
#[derive(Debug, Serialize)]
pub struct TerminalAttachCapabilityResponse {
    /// The HOST's own endpoint. momo never proxies it.
    pub attach_endpoint: String,
    /// The opaque 60-second bearer. Returned once; only its SHA-256 is stored.
    pub capability_token: String,
    pub pty_id: String,
}

/// `POST …/work-hosts/{host}/terminal-attach/validate` request (Swift
/// `ValidateTerminalAttachRequest`, :72-97).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ValidateTerminalAttachRequest {
    pub capability_token: String,
    /// `true` = the host is re-checking a socket it already serves. Relaxes the
    /// expiry clause and **only** the expiry clause (MOMO-674).
    #[serde(default)]
    pub stream: Option<bool>,
}

/// `POST …/terminal-attach/validate` response (Swift
/// `TerminalAttachValidationResponse`, :99-111). snake_case, same reason.
#[derive(Debug, Serialize)]
pub struct TerminalAttachValidationResponse {
    pub work_session_id: String,
    pub pty_id: String,
    /// ISO-8601 with fractional seconds, rendered by PostgreSQL.
    pub expires_at: String,
    /// `"controller"` | `"observer"`.
    pub mode: &'static str,
}

// ---------------------------------------------------------------------------
// display attach capability (LIVE-1 — ADR-0165)
// ---------------------------------------------------------------------------

/// `POST …/work-sessions/{session}/display-attach` request.
///
/// `mode` selects the grade. Absent/`{}` still means `observer` — LIVE-3 opened
/// `controller` but did not make it the default, because the default is what a
/// client gets when it did not think about the question, and the answer to "did
/// you mean to stop the agent and take the keyboard" is never "probably".
#[derive(Debug, Default, Deserialize)]
pub struct IssueDisplayAttachRequest {
    #[serde(default)]
    pub mode: Option<String>,
}

/// `POST …/display-attach` response.
///
/// snake_case for [`TerminalAttachCapabilityResponse`]'s reason: it is the
/// sibling of a body two clients already parse that way, and one attach response
/// in each case would be a trap for whoever writes the third.
///
/// `display_endpoint` is the HOST's WebRTC **signalling** WS URL (ADR-0165 D2).
/// momo does not proxy it and never sees a frame that follows (D5).
///
/// Since LIVE-5a it also carries `ice_servers`, and that is the one place momo
/// touches the ICE negotiation at all: it hands out a **short-lived credential**
/// for the oort-operated relay (ADR-0165 D3 — never a third party's). It still
/// carries no media, sees no candidate, and terminates nothing. Handing out the
/// credential is what lets it be per-session and expiring instead of one shared
/// password baked into every client, which is what the install runbook shipped
/// and called temporary in writing.
#[derive(Debug, Serialize)]
pub struct DisplayAttachCapabilityResponse {
    /// The HOST's own signalling endpoint. momo never proxies it.
    pub display_endpoint: String,
    /// The opaque 60-second bearer. Returned once; only its SHA-256 is stored.
    pub capability_token: String,
    pub display_id: String,
    /// `"observer"`, or `"controller"` since LIVE-3.
    ///
    /// A view-only stream that *looks* identical to a controllable one is how a
    /// person ends up typing into a window that will never deliver a keystroke.
    /// The producer enforces the view-only case by not opening an input
    /// datachannel at all (ADR-0165 D4); this field is what lets the UI say so
    /// before the socket is even dialled. ADR-0004 증보 3 was always going to
    /// change this field rather than add one beside it.
    pub mode: &'static str,
    /// When this grant opened a control window, the moment it opened (epoch ms).
    /// Absent on an observer grant.
    ///
    /// The client's copy of the boundary event: the same 정지 시각 that the
    /// `work.session.control` envelope carries, handed straight back to the
    /// person who caused it so the surface can say when control began without
    /// waiting for the relay to come round.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control_started_at: Option<i64>,
    /// The relay this grant may allocate through, with a credential minted for
    /// this session and expiring on its own (LIVE-5a).
    ///
    /// Handed straight to `new RTCPeerConnection({ iceServers })`, which is why
    /// the field names are the W3C ones. **Empty** on an instance that was given
    /// no relay policy, and a client must treat empty as "use what you were
    /// configured with" rather than as an error: during the retirement window
    /// that is the static credential the producer template still carries, and
    /// the whole point of the overlap is that the old path keeps working while
    /// the new one is proved.
    ///
    /// Always serialised, even when empty, so a client can tell an instance that
    /// has no relay policy from one too old to have the field.
    pub ice_servers: Vec<IceServerDto>,
}

/// One entry of `RTCConfiguration.iceServers`, in the browser's own spelling.
///
/// snake_case like the response that carries it (`TerminalAttachCapabilityResponse`'s
/// reason), but the *field names* are W3C's `urls`/`username`/`credential`
/// because the client passes this array through unchanged. A momo-flavoured name
/// here would buy nothing and cost a mapping step in every client.
///
/// `credential` is a secret with a lifetime measured in the hour, scoped to one
/// work session. It is not stored anywhere in momo — it is derived on the way
/// out ([`momo_t3::TurnCredentialPolicy`]) — so there is no row to leak and
/// nothing to rotate but the relay's own `static-auth-secret`.
#[derive(Debug, Serialize)]
pub struct IceServerDto {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
}

impl From<momo_t3::IceServer> for IceServerDto {
    fn from(server: momo_t3::IceServer) -> Self {
        IceServerDto {
            urls: server.urls,
            username: server.username,
            credential: server.credential,
        }
    }
}

/// `DELETE …/work-sessions/{session}/display-control` response — the return.
///
/// Answers a body rather than 204 because the two closes a caller can cause are
/// worth telling apart: `closed: true` means this call ended a standing window,
/// `false` means there was nothing open. A retry of a return is the second,
/// which is success — the route is idempotent — but a UI that has just been
/// told the agent is resuming should not say so twice.
#[derive(Debug, Serialize)]
pub struct DisplayControlReturnResponse {
    pub closed: bool,
    /// Epoch ms, present only when this call closed a window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control_started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control_ended_at: Option<i64>,
}

/// `POST …/work-hosts/{host}/display-attach/validate` request.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ValidateDisplayAttachRequest {
    pub capability_token: String,
    /// `true` = the producer is re-checking a peer connection it already serves.
    /// Relaxes the expiry clause and **only** the expiry clause (MOMO-674's rule,
    /// which a media stream needs even more than a terminal: a WebRTC session
    /// outlives its 60-second dial window by design).
    #[serde(default)]
    pub stream: Option<bool>,
}

/// `POST …/display-attach/validate` response.
#[derive(Debug, Serialize)]
pub struct DisplayAttachValidationResponse {
    pub work_session_id: String,
    pub display_id: String,
    /// ISO-8601 with fractional seconds, rendered by PostgreSQL.
    pub expires_at: String,
    /// The grade of the bearer the producer presented.
    pub mode: &'static str,
    /// Whether this producer may open an input datachannel **right now**.
    ///
    /// A negative instruction on purpose: the view-only guarantee lives in a
    /// channel that was never opened, not in a client flag anyone could flip
    /// (ADR-0165 D4), and this field is how the server states that intent to
    /// the only process that can honour it.
    ///
    /// It is the conjunction of three things and not just the grade — the
    /// bearer must be `controller`, and the control window it opened must still
    /// be standing. A controller grant whose window was returned, lapsed or
    /// ended with the session answers `false` here at the next re-validation,
    /// which is how a returned window actually takes the keyboard away rather
    /// than merely recording that somebody asked for it back.
    pub input_enabled: bool,
    /// The producer's own copy of the relay credential (LIVE-5a).
    ///
    /// The same policy the browser is served by [`DisplayAttachCapabilityResponse`],
    /// and the same session subject, so the two ends of one media path allocate
    /// on the relay under one username and a coturn log line can be joined back
    /// to a work session.
    ///
    /// **A fresh one is minted on every validate, and the shipped producer only
    /// installs the first.** Re-minting is a pure function of the request, so it
    /// costs nothing and keeps the field correct for any client that *can* use
    /// it; what it does not do is renew a live stream. `webrtcbin` offers no way
    /// to swap a TURN server underneath a running ICE agent, so the credential a
    /// peer connection was built with is the one it dies with, and the TTL is
    /// that connection's **ceiling** rather than a sliding window
    /// (`momo_t3::turn`'s header carries the argument; closing it —
    /// renegotiation, or accepting the ceiling — is a LIVE-5c acceptance
    /// criterion). A *new* viewer is unaffected: new connection, new pipeline,
    /// credential minted at the moment they attached.
    ///
    /// Empty when the instance has no relay policy, which is the retirement
    /// overlap: the producer then keeps `MOMO_DISPLAY_TURN_URI`, the static
    /// credential delivered at create time. A producer that receives a non-empty
    /// array must prefer it — that preference is what makes the static one
    /// removable later without a second deploy.
    pub ice_servers: Vec<IceServerDto>,
}

/// `POST …/work-sessions/{session}/display-binding` request — work-host-signed.
///
/// The daemon's own two values. camelCase like every other work-host body, and
/// `deny_unknown_fields` so a daemon that thinks it is sending something this
/// server acts on gets told otherwise.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishDisplayBindingRequest {
    pub display_id: String,
    pub display_endpoint: String,
}

// ---------------------------------------------------------------------------
// cloud credit (B2.2 — Swift `CloudCreditRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST /v1/admin/workspaces/{ws}/credits/topups` request (Swift, :5-8).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudCreditTopupRequest {
    pub amount_micro_usd: i64,
    pub idempotency_ref: String,
}

/// Swift `CloudCreditTopupResponse` (:10-15).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudCreditTopupResponse {
    pub workspace_id: String,
    pub amount_micro_usd: i64,
    pub idempotency_ref: String,
    pub balance_micro_usd: i64,
}

// ---------------------------------------------------------------------------
// agent runs + agent gateway (B2.6)
//
// NOTE the asymmetry, which is measured and not a mistake: the gateway
// *request* bodies are snake_case (`job_id`, `lease_id`, `text_delta` —
// `AgentGatewayRoutes.swift:1865-1874`, :2237-2245) because a Python/Node
// adapter writes them, while every *response* stays camelCase like the rest of
// the API. Spelling both out beats one `rename_all` that would silently break
// one side.
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/channels/{ch}/agent-runs` (Swift
/// `CreateAgentRunRequest` :1072-1091).
///
/// `deny_unknown_fields` is the port of Swift's explicit `allowedKeys` check: a
/// typo'd field must be a 400, not a silently ignored instruction.
///
/// A person's app writes this body, not a gateway adapter, so its names are the API's camelCase
/// (`createAgentWorkRun` in `packages/momo-core`). The snake_case names are read too.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateAgentRunRequest {
    #[serde(rename = "agentMemberId", alias = "agent_member_id")]
    pub agent_member_id: Uuid,
    #[serde(rename = "clientRunId", alias = "client_run_id")]
    pub client_run_id: Uuid,
    pub input: Value,
    #[serde(default)]
    pub routing: Option<Value>,
}

/// Swift `AgentRunDTO` (:1245-1264).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunResponse {
    pub id: String,
    pub workspace_id: String,
    pub agent_member_id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_summary: Option<String>,
    /// 이 일을 시킨 사람의 번호예요(ADR-0241 D5). 사람이 시킨 것이 아니거나 서버가 모르면 없고, 게스트와 에이전트에게는 안 실어요.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<String>,
    pub status: String,
    pub step_count: i32,
    pub max_steps: i32,
    pub depth: i32,
    pub input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
    /// ADR-0162 증보 5 C1 — the agent's own code-task report
    /// (`{resultKind, tests, nextAction, commitSha, toolCounts}`, only what was
    /// reported), gathered in one object so a client draws it under one
    /// 「에이전트 보고」 label and never mixes it with what oort measured. Absent
    /// when the run reported none of it. Deployed clients build their run from
    /// named fields (`packages/momo-core` `agentRunDetailFromWire`), so an extra
    /// top-level key is ignored rather than refused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_reported: Option<Value>,
    /// ADR-0113 증보 2 E8 (#3946) — 「쓴 앱」: `[{pluginId, tool, calls}]`, the
    /// execution site's **own report** of the connector apps it used (never
    /// verified by the server; a vendor path may report nothing). Absent when
    /// the run reported none, so a run without it serializes exactly as before.
    /// A deployed client builds its run from named fields, so the extra key is
    /// ignored rather than refused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apps_used: Option<Value>,
    /// ADR-0201 증보 v3 B12 (#4968) — what **this one run** has spent, read from the usage
    /// ledger. Present only on the detail read of a team-AI task run; absent for every other
    /// run (and on every other read of this DTO), so a run serializes exactly as before. A
    /// deployed client builds its run from named fields, so the extra key is ignored.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spent: Option<AgentRunSpentDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// openapi `AgentRunSpent` — the sums of one run's usage-ledger rows (ADR-0201 증보 v3 B12).
///
/// **One run, never a person**: four numbers and a flag, no member, no requester, no
/// grouping key. The ledger has no requester column, and ADR-0147 증보 2026-10-30 D6 says
/// 「누가 팀 AI를 많이 불렀나」는 계산하지도 표시하지도 않는다. Money is not here: the dollar
/// figure is read-time arithmetic over `model_pricing` (`usage/agents`), and a client that
/// wants 「약 $x 이상」 has the tokens to do it with.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunSpentDto {
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    /// The provider's own web searches.
    pub web_searches: i64,
    /// Some of the tokens are oort's estimate (the provider reported none). ADR-0147 D3: a
    /// figure that may be an estimate says so.
    pub estimated: bool,
    /// ADR-0201 증보 v4 P7 (#5370): how many times the helper handed work to Hermes in this run (0 or
    /// 1). The three sums above are the helper's own rows — the team's credits; Hermes's row is a
    /// subscription and sits under Hermes in `usage/agents`.
    pub delegations: i64,
}

impl From<&momo_agent::team_ai_task::RunSpent> for AgentRunSpentDto {
    fn from(spent: &momo_agent::team_ai_task::RunSpent) -> Self {
        Self {
            prompt_tokens: spent.prompt_tokens,
            completion_tokens: spent.completion_tokens,
            web_searches: spent.web_searches,
            estimated: spent.estimated,
            delegations: spent.delegations,
        }
    }
}

/// Swift `AgentRunPageDTO` (:1266) — the channel work-run list's envelope.
///
/// An object with one array rather than a bare array, because a bare array has
/// nowhere to grow a cursor: this list is `limit`-bounded and unpaged today, and
/// the day it needs a `nextCursor` the wire must not change shape under clients
/// that already parse it.
#[derive(Debug, Serialize)]
pub struct AgentRunPageResponse {
    pub runs: Vec<AgentRunResponse>,
}

/// `?type=&limit=` on the channel run list (Swift `list`, :259-263).
#[derive(Debug, Deserialize)]
pub struct AgentRunListQuery {
    /// Present and not `work` is a 400. Absent means `work`, because the channel
    /// list has only ever meant the work surface's history.
    #[serde(default, rename = "type")]
    pub run_type: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// `?cursor=&limit=` on one agent's workspace-global history (MOMO-653).
#[derive(Debug, Deserialize)]
pub struct AgentRunHistoryQuery {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// openapi `AgentRunSummary` — the bounded projection an agent hub reads.
///
/// **Every absent field is a deliberate omission**, not an oversight: no
/// `input`, no `output`, no `error`, no `workspaceId`, no step counters. The
/// spec pins the object with `additionalProperties: false`, so adding a field
/// here without adding it there is a contract break the openapi gate reports
/// rather than a harmless extra.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunSummaryDto {
    pub id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_summary: Option<String>,
    /// 이 일을 시킨 사람의 번호예요(ADR-0241 D5). 사람이 시킨 것이 아니거나 서버가 모르면 없고, 게스트와 에이전트에게는 안 실어요.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_by_member_id: Option<String>,
    pub status: String,
    /// The closed code of a finished run, as `AgentRunProgressDto` has it. A turn of the team AI that had nothing to say is
    /// `cancelled` with `stayed_quiet`, and nobody cancelled it (ADR-0217 증보 2026-12-29).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// `?state=&limit=&include=` on the channel run progress read (ADR-0200 D1/D2).
#[derive(Debug, Deserialize)]
pub struct AgentRunProgressQuery {
    /// `active` (not finished) or `all`; absent means `all`. Anything else is a 400.
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
    /// `waiting` (ADR-0245 CQ7) or absent. Anything else is a 400.
    #[serde(default)]
    pub include: Option<String>,
}

/// `?include=` on the run event ledger read (ADR-0200 증보 2026-10-14). Only `doorbell`.
#[derive(Debug, Deserialize)]
pub struct AgentRunEventsQuery {
    #[serde(default)]
    pub include: Option<String>,
}

/// A run ahead of this one that the viewer can see (a channel they are in).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AheadRunDto {
    pub run_id: String,
    pub channel_id: String,
}

/// openapi `AgentRunProgress` — the server's own answer to "what is this run
/// doing", in place of what a client used to infer (ADR-0200 D1).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunProgressDto {
    pub id: String,
    pub channel_id: String,
    pub agent_member_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_summary: Option<String>,
    /// 이 일을 시킨 사람의 번호예요(ADR-0241 D5). 사람이 시킨 것이 아니거나 서버가 모르면 없고, 게스트와 에이전트에게는 안 실어요.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_by_member_id: Option<String>,
    /// The raw `agent_run.status`.
    pub status: String,
    /// Derived: queued, claimed, running, awaiting_approval, paused, succeeded,
    /// failed, timed_out, cancelled.
    pub phase: String,
    /// live, stale (expired and not re-claimed — "lease not renewed", not
    /// "disconnected") or none.
    pub lease_state: String,
    pub step_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claimed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_event_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_expires_at_ms: Option<i64>,
    /// ADR-0186 v6 R-f: the request's bundle, as the viewer reads it. Absent when the
    /// run never asked for an approval, or asked in a channel the viewer cannot see.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<AgentRunBundleDto>,
    /// ADR-0201 증보 v3 B12 (#4968): what this run has spent. Present only for a team-AI task
    /// run (the run read's field the task card and its end line refresh from); absent otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spent: Option<AgentRunSpentDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<String>,
    /// #6760 (ADR-0162 증보 13 PX3): for a run of a member's own external connection, whether
    /// its caller is the owner or a teammate (`owner` | `teammate`), from the stored trigger
    /// author. Absent for every other agent's run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoker_relation: Option<String>,
    /// The caller's display name, beside `invokerRelation`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoker_display_name: Option<String>,
    /// `true` when the owner forwarded a teammate's 「확인 뒤 전달」 call into this run; absent
    /// otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forwarded_by_owner: Option<bool>,
    /// 1 = next to be claimed. Absent unless the run is unclaimed and claimable, and for a guest
    /// (ADR-0219 P-7), who gets none of the four numbers below.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_position: Option<i64>,
    /// Unclaimed runs ahead of this one in the agent's queue, in any channel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ahead_total: Option<i64>,
    /// The subset of those in channels the caller is a member of.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ahead: Vec<AheadRunDto>,
    /// ADR-0245 CQ7, only with `include=waiting` and only for the person who asked: how many jobs of
    /// the agent must end before this run's turn. 0 = next. Absent for everybody else, once the run
    /// has begun, and while it is not in line.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turns_ahead: Option<i64>,
    /// ADR-0162 증보 22 WK9 (#8092): why a call nobody has taken may still wait. Only for whoever manages the agent's
    /// connection: `resting` | `earlier_work` | `asking`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_reason: Option<&'static str>,
    /// ADR-0162 증보 27 (#8092): the caller may have the agent called again for this run now. `true` or absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_recall: Option<bool>,
    /// The caller may from this moment on, if nobody has taken it by then. Never beside `canRecall`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recall_at_ms: Option<i64>,
    /// ADR-0162 증보 30 (#8092): nobody has taken the call, nothing wakes the agent, and it has not looked lately. Only for
    /// whoever may be told `canRecall`. `true` or absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asleep: Option<bool>,
    /// It will be said from this moment on, if nothing changes by then. Never beside `asleep`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asleep_at_ms: Option<i64>,
    /// ADR-0222 증보 2026-12-22 K6: the completed steps and all steps of the newest plan, as
    /// numbers. Both or neither: absent without a plan and after the agent cleared it. The
    /// plan's text is never here (ADR-0200 증보 7 7-7).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_done: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_total: Option<i32>,
    /// K6: present exactly when the run has ended; `{}` when it left nothing behind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<AgentRunResultDto>,
    /// K6: whether the run belongs to a work item. Always sent, also to a viewer who cannot
    /// see that item: they see the run already, and there is nothing else about the item here.
    pub has_work_item: bool,
    /// K6: the item's number, only for a viewer the work item reads would show it to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_item_number: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// openapi `AgentRunRecallResponse` (ADR-0162 증보 27, #8092) — the call is announced again. Whether the agent comes is not
/// known here: the run says so when it is taken.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunRecallResponse {
    pub requested_at_ms: i64,
    /// When the same agent may be called again.
    pub next_allowed_at_ms: i64,
}

/// openapi `AgentRunRecallRefused` — the 409 and the 429 of the same door: the error every refusal has, and what is so now.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallRefusedDto {
    pub error: RecallRefusedError,
    /// 409: the run's phase, in the words of `AgentRunProgress.phase`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<&'static str>,
    /// 429: the seconds of `Retry-After`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct RecallRefusedError {
    pub message: &'static str,
    pub code: &'static str,
}

impl RecallRefusedDto {
    pub fn not_waiting(phase: &'static str) -> Self {
        RecallRefusedDto {
            error: RecallRefusedError {
                message: "the call does not wait for its agent any more",
                code: "run_not_waiting",
            },
            phase: Some(phase),
            retry_after_seconds: None,
        }
    }

    pub fn not_reachable(phase: &'static str) -> Self {
        RecallRefusedDto {
            error: RecallRefusedError {
                message: "nothing wakes this agent now",
                code: "agent_not_reachable",
            },
            phase: Some(phase),
            retry_after_seconds: None,
        }
    }

    pub fn too_soon(retry_after_seconds: i64) -> Self {
        RecallRefusedDto {
            error: RecallRefusedError {
                message: "this agent was called again a moment ago or too often",
                code: "recall_too_soon",
            },
            phase: None,
            retry_after_seconds: Some(retry_after_seconds),
        }
    }
}

/// openapi `AgentRunProgress.result` (ADR-0222 증보 2026-12-22 K6) — what an ended run left
/// behind. Everything but `messageId` is the agent's own report, never checked: a client
/// labels it 「에이전트 보고」. The values are the team board's for the same run.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunResultDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_reported: Option<AgentReportedDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The agent's newest live text message of the run. The id only, never the text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

/// openapi `AgentRunProgress.bundle` (ADR-0186 v6 R-f) — one approval of the run, read
/// for **the viewer**: the one the run is parked on, else the latest it asked.
///
/// The keys are the ones `packages/momo-core` `parseRequestBundleSnapshot` reads off a
/// run's bundle (#4760), so the shipped chip and summary line can read it as it is.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunBundleDto {
    pub approval_id: String,
    /// `pending`, `approved`, `rejected`, `expired` or `cancelled`, as of now: a
    /// `pending` approval past its deadline reads `expired` before the sweep writes it
    /// down (ADR-0186 증보 v5 U-f).
    pub status: String,
    /// `inline` or `open`: see [`ApprovalDto::decision_mode`].
    pub decision_mode: &'static str,
    /// Whether **this viewer** may decide it right now: pending, in time, and a person
    /// the decision route would let through. Never true for anyone else.
    pub can_decide: bool,
    /// The card's one sentence: the question while pending, the outcome once settled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
    /// While pending, the same sentence as `line`: the key the shipped summary line and
    /// chip label read (`parseRequestBundleSnapshot`'s `intent`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    /// `tool_call`, `workspace_action`, …: the chip tells an approved tool call that is
    /// still running from an approved action that is done by it.
    pub action_type: String,
}

#[derive(Debug, Serialize)]
pub struct AgentRunProgressPageResponse {
    pub runs: Vec<AgentRunProgressDto>,
}

/// `?state=&scope=&cursor=&limit=&include=` on the workspace "running now" read
/// (ADR-0200 증보 2026-10-15 R1). `state` is `active` or absent; `scope` is
/// `team` (default) or `mine`; `include` is `waiting` (ADR-0245 CQ7) or absent. Anything
/// else is a 400.
#[derive(Debug, Deserialize)]
pub struct AgentRunActiveQuery {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
    #[serde(default)]
    pub include: Option<String>,
}

/// openapi `AgentRunActiveCounts.visible` — counts by derived phase over the
/// whole visible set (not the page).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunVisibleCountsDto {
    pub queued: i64,
    pub claimed: i64,
    pub running: i64,
    pub awaiting_approval: i64,
    pub paused: i64,
}

/// openapi `AgentRunActiveCounts` — one agent's concurrency as the viewer may
/// see it: per-phase counts of visible runs, plus `activeTotal`, the agent's
/// non-terminal runs in the whole workspace as a bare number — which a guest of
/// the workspace is not given (ADR-0219 P-7).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunActiveCountsDto {
    pub agent_member_id: String,
    pub visible: AgentRunVisibleCountsDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_total: Option<i64>,
}

/// openapi `AgentRunActivePage`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunActivePageResponse {
    pub runs: Vec<AgentRunProgressDto>,
    pub agents: Vec<AgentRunActiveCountsDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// openapi `AgentRunEvent` — one ledger row. No raw sequence, no free text beyond
/// the agent-reported `stage` marker.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunEventDto {
    pub ordinal: i64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_member_id: Option<String>,
    /// `tool_call` only (served behind `include=tools`): the oort tool name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// `tool_call` only: the server-measured duration of the call.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i32>,
    /// `activity` only (served behind `include=activity`, ADR-0200 증보 7 7-7): the newest
    /// state of one activity id. Agent-reported plain text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<AgentRunActivityDto>,
    /// `plan` only (served behind `include=activity`): the newest whole plan; `[]` means the
    /// agent cleared it. Agent-reported plain text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<Vec<AgentRunPlanStepDto>>,
    /// On an `activity` row, the time of its last update.
    pub created_at_ms: i64,
}

/// openapi `AgentRunActivity` — one activity as its newest report left it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunActivityDto {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: String,
    pub n: i32,
    /// The id's first report.
    pub started_at_ms: i64,
}

/// openapi `AgentRunPlanStep` — one step of the newest plan.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunPlanStepDto {
    pub text: String,
    pub status: String,
}

/// openapi `AgentRunActivityTally` — the units of ENDED activities of one kind: the agent's
/// own report, not a count oort made.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunActivityTallyDto {
    pub kind: String,
    pub completed: i64,
    pub failed: i64,
}

/// openapi `AgentRunToolTally` — one tool's totals on one run (ADR-0200 증보 T3).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunToolTallyDto {
    pub tool: String,
    pub ok: i64,
    pub error: i64,
    pub duration_ms_sum: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunEventsResponse {
    pub run_id: String,
    pub events: Vec<AgentRunEventDto>,
    /// Present only with `include=tools` (ADR-0200 증보 2026-10-15 T4).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_tally: Option<Vec<AgentRunToolTallyDto>>,
    /// Present only with `include=tools`: calls were counted past the 100-row cap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_rows_capped: Option<bool>,
    /// Present only with `include=activity` (ADR-0200 증보 7 7-7): the ended units per kind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_tally: Option<Vec<AgentRunActivityTallyDto>>,
    /// Present only with `include=activity`: part of the total survives only as a total.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_rows_trimmed: Option<bool>,
}

/// openapi `AgentRunSummaryPage` (Swift `AgentRunSummaryPageDTO`).
///
/// `nextCursor` is omitted rather than serialized as `null` when the page is the
/// last one: the client reads its presence as "there is more", and `null` would
/// make "no more" and "the server forgot to say" the same wire value.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunSummaryPageResponse {
    pub runs: Vec<AgentRunSummaryDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Swift `AgentRunCancelResponse` (`AgentRunRoutes.swift:1316-1321`).
///
/// Four fields and every one of them load-bearing, which is why none is
/// optional: `status` is always the literal `cancelled` (a refusal never
/// reaches this shape — it is an `ErrorResponse`), and the pair
/// `linkedWorkSessionIds` + `workSessionsTerminated: false` is the response
/// telling the truth about what it did **not** do. A cancel stops the run and
/// retires its queued jobs; it does not kill the work sessions that run touched.
/// Reporting the ids while admitting `false` is what lets a client say "이 세션은
/// 계속 돕니다" instead of implying everything stopped.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunCancelResponse {
    pub run_id: String,
    pub status: String,
    pub linked_work_session_ids: Vec<String>,
    pub work_sessions_terminated: bool,
}

/// `?limit=` on the pending-jobs claim.
#[derive(Debug, Deserialize)]
pub struct PendingJobsQuery {
    #[serde(default)]
    pub limit: Option<String>,
}

impl PendingJobsQuery {
    /// Swift parses with `Int($0)` and clamps; an unparsable value falls back to
    /// the default rather than 400ing, matching the `flatMap` there (:64).
    pub fn limit(&self) -> Option<i64> {
        self.limit
            .as_deref()
            .and_then(|raw| raw.trim().parse().ok())
    }
}

/// Swift `AgentGatewayPendingJobDTO` (:2362-2369).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentGatewayPendingJob {
    pub id: i64,
    pub run_id: String,
    pub payload: Value,
    pub created_at_ms: i64,
    pub lease_id: String,
    pub lease_expires_at_ms: i64,
}

/// Swift `AgentGatewayPendingJobsResponse` (:2371-2373).
#[derive(Debug, Serialize)]
pub struct AgentGatewayPendingJobsResponse {
    pub jobs: Vec<AgentGatewayPendingJob>,
}

/// Swift `AgentGatewayLeaseRequest` (:2380-2398).
#[derive(Debug, Default, Deserialize)]
pub struct AgentGatewayLeaseRequest {
    #[serde(default, rename = "job_id")]
    pub job_id: Option<i64>,
    #[serde(default, rename = "lease_id")]
    pub lease_id: Option<Uuid>,
}

/// Swift `AgentGatewayLeaseResponse` (:2400-2405).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentGatewayLeaseResponse {
    pub status: &'static str,
    pub job_id: i64,
    pub lease_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lease_expires_at_ms: Option<i64>,
}

/// Swift `AgentGatewayEventRequest` (:1852-1874), minus the `tool_call` and
/// `approval_request` branches this batch does not port.
#[derive(Debug, Default, Deserialize)]
pub struct AgentGatewayEventRequest {
    #[serde(default, rename = "event_id")]
    pub event_id: Option<Uuid>,
    #[serde(default, rename = "job_id")]
    pub job_id: Option<i64>,
    #[serde(default, rename = "lease_id")]
    pub lease_id: Option<Uuid>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default, rename = "text_delta")]
    pub text_delta: Option<String>,
}

/// Swift `AgentGatewayEventResponse` (:2349-2353). `workControl` is omitted
/// rather than null — Swift's synthesized `Encodable` uses `encodeIfPresent`, and
/// this batch never produces one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentGatewayEventResponse {
    pub status: &'static str,
    pub run_id: String,
}

/// Swift `AgentGatewayCompleteRequest` (:2228-2258), minus `memory_delivery`.
#[derive(Debug, Default, Deserialize)]
pub struct AgentGatewayCompleteRequest {
    #[serde(default, rename = "job_id")]
    pub job_id: Option<i64>,
    #[serde(default, rename = "lease_id")]
    pub lease_id: Option<Uuid>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub usage: Option<AgentGatewayUsageDto>,
    /// ADR-0113 증보 2 E8 (#3946) — `[{pluginId, tool, calls}]`, the execution
    /// site's own report of the connector apps it used. Validated by
    /// `routes::apps_used`; absent for a path that reports nothing.
    #[serde(default, rename = "appsUsed", alias = "apps_used")]
    pub apps_used: Option<serde_json::Value>,
    /// #4054 — `{kind, pluginId?, host?}`, the execution site's own report of why
    /// an app blocked the run. Validated by `routes::app_notice`; a malformed one
    /// is dropped here (the Agent Port refuses it instead). `site` is not a key.
    #[serde(default, rename = "appNotice")]
    pub app_notice: Option<serde_json::Value>,
}

/// Swift `AgentGatewayUsage` (:2287-2347).
///
/// Every token field accepts **both** spellings because Swift's hand-written
/// `init(from:)` tries the camelCase key and then the snake_case one; an adapter
/// that sends `prompt_tokens` and one that sends `promptTokens` must produce the
/// same ledger row, not one row and one zero.
///
/// #4375 — the Rust port declared `alias = "<snake_case>"` on fields that are
/// already snake_case, so the camelCase spelling fell through serde's unknown-key
/// skip and billed as 0 (`usage_ledger`, and so the team-AI key limit of #4117).
/// The field name is the snake_case key; the alias is the camelCase one. A body
/// carrying both spellings of one field is rejected by serde as a duplicate.
#[derive(Debug, Default, Deserialize)]
pub struct AgentGatewayUsageDto {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default, alias = "promptTokens")]
    pub prompt_tokens: Option<i32>,
    #[serde(default, alias = "completionTokens")]
    pub completion_tokens: Option<i32>,
    #[serde(default, alias = "cachedTokens")]
    pub cached_tokens: Option<i32>,
    #[serde(default, alias = "reasoningTokens")]
    pub reasoning_tokens: Option<i32>,
    #[serde(default, alias = "costMicroUsd")]
    pub cost_micro_usd: Option<i64>,
    #[serde(default, alias = "wasEstimated")]
    pub was_estimated: Option<bool>,
    /// Keys this contract does not know. Still ignored (the public API stays
    /// tolerant; no `deny_unknown_fields`), but kept by *name only* so the route
    /// can say that a sender's usage was not read instead of billing 0 in silence.
    #[serde(flatten)]
    unknown_keys: std::collections::BTreeMap<String, serde::de::IgnoredAny>,
}

impl AgentGatewayUsageDto {
    /// Unknown usage key names, at most `limit`, each cut to 40 chars. Names
    /// come from the sender, so the log line stays bounded.
    pub fn unknown_key_names(&self, limit: usize) -> Vec<String> {
        self.unknown_keys
            .keys()
            .take(limit)
            .map(|key| key.chars().take(40).collect())
            .collect()
    }
}

/// Swift `AgentGatewayCompleteResponse` (:2355-2360).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentGatewayCompleteResponse {
    pub status: &'static str,
    pub run_id: String,
    /// #4017 — `null` when the run succeeded with no text (no message written).
    pub message_id: Option<String>,
    pub seq: Option<i64>,
}

// ---------------------------------------------------------------------------
// usage summary (Swift UsageSummaryRoutes.swift:356-426)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct UsageSummaryQuery {
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub bucket: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct UsageSummaryRange {
    pub from: String,
    pub to: String,
    pub bucket: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryTotals {
    pub cost_micro_usd: i64,
    pub estimated_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryBucket {
    pub start: String,
    pub cost_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryModel {
    pub model: String,
    pub cost_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryAgent {
    pub agent_member_id: String,
    pub display_name: String,
    pub cost_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryBudget {
    pub grain: String,
    pub limit_micro_usd: i64,
    pub spent_micro_usd: i64,
    pub reserved_micro_usd: i64,
    pub state: &'static str,
    pub period_start: String,
}

/// The `budget` key is **never** omitted: Swift hand-writes `encode(to:)`
/// precisely so `"budget": null` survives (`UsageSummaryRoutes.swift:414-425`),
/// and a client that reads `budget === undefined` as "no budget configured"
/// would break if the key vanished.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResponse {
    pub range: UsageSummaryRange,
    pub totals: UsageSummaryTotals,
    pub buckets: Vec<UsageSummaryBucket>,
    pub by_model: Vec<UsageSummaryModel>,
    pub by_agent: Vec<UsageSummaryAgent>,
    pub budget: Option<UsageSummaryBudget>,
}

// ---------------------------------------------------------------------------
// direct messages (B1.2 — Swift `DMRoutes.swift` + `DTOs.swift:456-503`)
// ---------------------------------------------------------------------------

/// Swift `ChannelDTO` (:456-469). Optionals are omitted when null, matching the
/// synthesized `encodeIfPresent`; `muted` is always present because it is a
/// `Bool`, not an optional, on the Swift side too.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelDto {
    pub id: String,
    pub workspace_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dm_key: Option<String>,
    /// Whether this channel is a group DM (`dm_is_group(c)`, ADR-0221 D1).
    /// Additive boolean carried on `GET …/dms`, group DM create/rename, and
    /// channel list/detail responses; omitted on `POST …/dms` (1:1 open) so
    /// 1:1 open responses stay byte-for-byte identical.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_group: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    /// Always `None` on the DM surface: `list` filters archived channels out and
    /// `open` un-archives before returning (Swift hardcodes `NULL` for the same
    /// reason). **Set** on the B4 channel list when `include_archived=true`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    /// `channel.browse_listed` — listed in channel browse (ADR-0224 D2). Always present;
    /// `false` for every private channel and DM (the table allows `true` only on a public one).
    pub browse_listed: bool,
    /// `channel.is_default` — a person joining by invite lands here (ADR-0224 D6·D7). Always
    /// present; `false` for every private channel and DM.
    pub is_default: bool,
    pub muted: bool,
    /// End of the caller's timed mute, epoch ms — present **only while a timed mute is in
    /// progress** (ADR-0206 D12, #4343). An open-ended mute and an expired one omit the key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_until_ms: Option<i64>,
    /// ADR-0122 증보 D-H6 (#2763) — the channel's live huddle for the sidebar. The wire key and
    /// its fields are snake_case as the ADR spells them. On the channel list and the channel
    /// answers (create · PATCH · join) the key is always present: `null` when there is no live
    /// huddle the caller may see. The DM surface (`…/dms`) does not project it and omits the
    /// key (`None`), so an absent key means "not read here", never "no huddle".
    #[serde(rename = "active_huddle", skip_serializing_if = "Option::is_none")]
    pub active_huddle: Option<Option<ActiveHuddleDto>>,
    /// ADR-0225 증보 2026-11-30 I1·I3 (#6548) — closed channel icon visible to
    /// every member. Omitted when unset or when its referenced team expression
    /// is no longer active.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<ChannelIconDto>,
}

/// ADR-0225 증보 2026-11-30 I1 (#6548) — wire shape of a channel icon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ChannelIconDto {
    Emoji { value: String },
    Icon { name: String, tone: String },
    Expression { id: String },
}

/// ADR-0122 증보 D-H6 — `active_huddle` of a channel row.
#[derive(Debug, Serialize)]
pub struct ActiveHuddleDto {
    pub huddle_id: String,
    /// RFC 3339, millisecond precision, `Z` — the same spelling as the huddle record message.
    pub started_at: String,
    /// Live participants who still sit in the channel.
    pub participant_count: i64,
    /// At most three of them, in join order.
    pub member_ids: Vec<String>,
}

/// Swift `WorkspaceChannelsResponse` (:471-473) — the body of `GET …/dms` and
/// (B4) `GET …/channels`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChannelsResponse {
    pub channels: Vec<ChannelDto>,
}

/// ADR-0224 D3 — `GET …/channels/browse?q=&cursor=&limit=`. Lenient like the channel
/// list: a garbage `limit` falls back to the default; `cursor` is strict (400) because a
/// bad cursor cannot be read as "the first page".
#[derive(Debug, Deserialize)]
pub struct BrowseChannelsQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// One row of the browse list (ADR-0224 D3). `topic` is omitted when the channel has none.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseChannelDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    pub member_count: i64,
    pub is_member: bool,
    pub is_default: bool,
    /// ADR-0225 증보 2026-11-30 I1·I3 (#6548) — omitted when unset or when its
    /// referenced team expression is hidden/deleted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<ChannelIconDto>,
}

/// ADR-0224 D3 — the browse page. `nextCursor` is omitted on the last page.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseChannelsResponse {
    pub channels: Vec<BrowseChannelDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// ADR-0224 D4 — `POST …/channels/{ch}/members/me`. `channel` is the same `Channel` row
/// the channel list carries, so a client can put it in the sidebar as it is.
/// `newlyJoined` is false when the caller was already a member (nothing was written).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelJoinResponse {
    pub channel: ChannelDto,
    pub newly_joined: bool,
}

/// ADR-0224 D5 — `GET …/channels/{ch}/preview`. One shape for a member and a non-member
/// alike; `channel.isMember` is the only difference.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPreviewResponse {
    pub channel: PreviewChannelDto,
    /// Newest first, at most one screen.
    pub messages: Vec<PreviewMessageDto>,
}

/// The channel of a preview. `topic` is omitted when the channel has none.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewChannelDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    pub member_count: i64,
    pub is_member: bool,
}

/// One message of a preview — an allow-list: nothing else of the message travels.
/// `body` is omitted on a deleted message.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewMessageDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub author: PreviewAuthorDto,
    pub created_at_ms: i64,
    pub edited: bool,
    pub deleted: bool,
    pub reply_count: i64,
    pub attachment_names: Vec<String>,
    /// 내가 차단한 사람 쪽의 글이에요: 그 사람, 그 사람의 개인 에이전트, 그 사람이 부탁한 글. 참일 때만 있고, 이때 `body`와 이름은 없고
    /// `attachmentNames`는 비어요(ADR-0241 D5).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

/// Who wrote a preview message: the name to show (an active member's only) and whether it
/// is a person or an agent.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewAuthorDto {
    /// Omitted when the author is no longer an active member (the roster names active
    /// members only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub kind: String,
}

// ---------------------------------------------------------------------------
// channel writes (B4.1 — Swift `ChannelRoutes.create` + `updateNotificationPref`)
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/channels` request (Swift `CreateChannelRequest`,
/// `DTOs.swift:506-516`; client `CreateChannelInput`, `lib/api.ts:736-742`).
///
/// Closed-world: Swift's synthesized decoder has exactly these three keys, and a
/// client that sent a fourth (a member list, an archive flag) would otherwise
/// have it silently dropped.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateChannelRequest {
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub topic: Option<String>,
}

/// Swift `ChannelMembershipDTO` (`DTOs.swift:543-556`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMembershipDto {
    pub id: String,
    pub workspace_id: String,
    pub channel_id: String,
    pub member_id: String,
    pub role: String,
    pub joined_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_at_ms: Option<i64>,
}

/// Swift `CreateChannelResponse` (`DTOs.swift:518-521`).
///
/// The creator's membership travels with the channel so the client knows it is
/// already inside — `CreatedChannel` in `lib/api.ts:723-731` reads exactly this
/// pair, and a client that had to re-list to discover its own membership would
/// briefly render a channel it appears not to belong to.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChannelResponse {
    pub channel: ChannelDto,
    pub creator_membership: ChannelMembershipDto,
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}` response (ADR-0225 D10, ADR-0224
/// D2): the channel as the edit left it, in the same `Channel` shape as the
/// channel list, create and join answers (`browseListed`, `isDefault` and the
/// caller's own `muted` included).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateChannelResponse {
    pub channel: ChannelDto,
}

/// `PUT …/channels/{ch}/notification-pref` request (Swift
/// `UpdateNotificationPrefRequest`, `DTOs.swift:476-478`).
///
/// `mutedUntilMs` (ADR-0206 D12, #4343) gives a mute an end: epoch ms, only with `muted: true`,
/// validated against the database clock by the route. Absent and `null` both mean open-ended, which
/// is what the old `{muted: true}` body always meant. `level` is not part of this body yet — it is
/// the channel-level slice's — so it is still refused as an unknown field.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateNotificationPrefRequest {
    pub muted: bool,
    #[serde(default)]
    pub muted_until_ms: Option<i64>,
}

/// Swift `NotificationPrefResponse` (`DTOs.swift:480-482`) — the server's
/// answer, not an echo: the caller re-reads its own state from this.
///
/// Both fields are **effective now** (ADR-0206 D12): `muted` is false once a timed mute has
/// ended, and `mutedUntilMs` is present only while a timed mute is in progress.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPrefResponse {
    pub muted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_until_ms: Option<i64>,
}

/// `PUT …/notification-rules` request (ADR-0124 증보 1). The member-global rule
/// is replaced as a whole — both booleans are required so a body can never leave
/// one switch's meaning implicit, and `deny_unknown_fields` keeps a future
/// switch (keyword, DND schedule) from being silently accepted before it exists.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateNotificationRulesRequest {
    /// Do not disturb: suppress every push for this member in this workspace.
    pub dnd: bool,
    /// Let a mention through a channel this member muted (ADR-0124 D3).
    pub mention_overrides_mute: bool,
    /// ADR-0124 증보 2: pause expiry, epoch ms. Omitted = keep a still-running
    /// expiry, `null` = no expiry, value = until then (must be in the future).
    /// Ignored (cleared) when `dnd` is false.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub dnd_until_ms: OptionalPatch<i64>,
}

/// `PATCH …/notification-rules` request (#3012). Every field is optional and an
/// omitted one keeps what is stored when the write lands, so the web panel and
/// the phone can each change one switch without erasing the other's. At least
/// one field is required; unknown fields are refused, as on PUT.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchNotificationRulesRequest {
    #[serde(default)]
    pub dnd: Option<bool>,
    #[serde(default)]
    pub mention_overrides_mute: Option<bool>,
    /// Omitted = keep a still-running expiry, `null` = no expiry, value = until
    /// then (must be in the future). Ignored when the resulting `dnd` is false.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub dnd_until_ms: OptionalPatch<i64>,
}

/// `GET/PUT …/notification-rules` response (ADR-0124 증보 1) — the effective rule,
/// re-read by the caller, not an echo. Absence of a stored row answers as both
/// `false`, the pre-증보 behaviour.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRulesResponse {
    /// Effective: `false` once a timed pause has expired.
    pub dnd: bool,
    /// ADR-0124 증보 2: epoch ms while a timed pause is running, else `null`.
    pub dnd_until_ms: Option<i64>,
    pub mention_overrides_mute: bool,
}

// ---------------------------------------------------------------------------
// notification-prefs (ADR-0206 D5·D13, #4494 N3)
// ---------------------------------------------------------------------------

/// A closed confirmation token (D5). Today only `approval_push_off`; an unknown token is a 422 from
/// the JSON extractor like any unknown field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationConfirmToken {
    ApprovalPushOff,
}

/// One kind's cells in a `PATCH …/notification-prefs`. Per cell: omitted keeps what is stored,
/// `null` resets to the kind's default, a boolean sets it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchNotificationSurfacesRequest {
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub phone: OptionalPatch<bool>,
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub desktop: OptionalPatch<bool>,
}

/// `kinds` of a `PATCH …/notification-prefs`: the eleven kinds of the closed table. An unknown kind is
/// a 422 (`deny_unknown_fields`), which is also what keeps `workDone` and the rest the engine's list.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchNotificationKindsRequest {
    #[serde(default)]
    pub dm: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub mention_human: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub mention_agent: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub agent_answer: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub approval: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub work_done: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub keyword: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub channel_all: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub thread_reply: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub scheduled_failed: Option<PatchNotificationSurfacesRequest>,
    #[serde(default)]
    pub huddle_start: Option<PatchNotificationSurfacesRequest>,
}

/// `presentation` of a `PATCH …/notification-prefs`: sound slots per kind (a bundled id or `none`),
/// `null` resets that kind to its default sound. The keys are kinds; an unknown key is a 400.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchNotificationPresentationRequest {
    pub sounds: BTreeMap<String, Option<String>>,
}

/// 근무 시간 (D13) on the wire, request and response alike. Replaced whole, never merged.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationScheduleDto {
    pub enabled: bool,
    pub tz: String,
    pub days: Vec<u8>,
    pub start: String,
    pub end: String,
    pub pass_through: Vec<momo_messaging::NotificationKind>,
}

/// `PATCH …/notification-prefs` request. Every field optional; an omitted one keeps what is stored
/// when the write lands (merged under the row lock). An empty body is a 400 and an unknown field a
/// 422.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchNotificationPrefsRequest {
    #[serde(default)]
    pub kinds: Option<PatchNotificationKindsRequest>,
    #[serde(default)]
    pub presentation: Option<PatchNotificationPresentationRequest>,
    /// Omitted = keep, `null` = remove the schedule, an object = replace it whole.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub schedule: OptionalPatch<NotificationScheduleDto>,
    /// 0, 60 or 300 (400 `invalid_phone_delay` otherwise).
    #[serde(default)]
    pub phone_delay_secs: Option<i64>,
    #[serde(default)]
    pub keyword_overrides_mute: Option<bool>,
    #[serde(default)]
    pub approval_time_sensitive: Option<bool>,
    #[serde(default)]
    pub confirm: Option<Vec<NotificationConfirmToken>>,
}

/// One kind in the response: its switch on each surface that applies to it (`desktop` is absent
/// where the surface does not apply to the kind).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSurfaceSwitchesDto {
    pub phone: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPresentationDto {
    /// Stored slots only; a kind that is absent plays its default sound.
    pub sounds: BTreeMap<&'static str, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationQuietDto {
    pub active: bool,
    pub resumes_at_ms: Option<i64>,
}

/// The server's own evaluation (D13): a client reads it and never redoes the time-zone math.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationEffectiveDto {
    pub paused: bool,
    pub paused_until_ms: Option<i64>,
    pub quiet: NotificationQuietDto,
}

/// `GET|PATCH …/notification-prefs` response (ADR-0206 D13). Every kind is present with its stored
/// value or its default, so no stored row answers today's behavior.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPrefsResponse {
    pub kinds: BTreeMap<&'static str, NotificationSurfaceSwitchesDto>,
    pub presentation: NotificationPresentationDto,
    pub schedule: Option<NotificationScheduleDto>,
    pub phone_delay_secs: i16,
    pub keyword_overrides_mute: bool,
    pub approval_time_sensitive: bool,
    pub effective: NotificationEffectiveDto,
    /// A patch response only: `["approval_push_off"]` when this write turned approval push off.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<&'static str>,
}

/// `GET …/notification-diagnostics` query (ADR-0206 D11, #4341). Both fields optional and read as
/// text so the route can answer its own 400 sentences: a `channelId` that is not a UUID, a `kind`
/// that is not one of the closed kinds.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDiagnosticsQuery {
    /// Also evaluate `channel_muted` for this channel (404 when the caller cannot see it).
    #[serde(default)]
    pub channel_id: Option<String>,
    /// A notification kind from the closed table (400 otherwise). `kind_off` reads it (N3); the
    /// work-hours pass-through reads it when that slice lands (N7).
    #[serde(default)]
    pub kind: Option<String>,
}

/// One blocker of `GET …/notification-diagnostics`: a closed `code` and only the values that go
/// with it (ADR-0206 D11). `apnsReason` is a **code** (`BadDeviceToken`, `relay_vocabulary_refused`,
/// …), never a relay's own words.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationBlockerDto {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apns_status: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apns_reason: Option<String>,
    /// `kind_off`: the kind whose phone switch is off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
}

/// `devices` of the diagnostics response: how many of the caller's push tokens are live and dead.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDevicesDto {
    pub active: i64,
    pub invalidated: i64,
}

/// `lastTest` of the diagnostics response: the latest test push the caller sent and what became of
/// it (`queued`, `stalled`, `sent`, `relay_outdated`, `failed`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationLastTestDto {
    pub id: Uuid,
    pub status: &'static str,
    pub at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apns_status: Option<i32>,
}

/// `GET …/notification-diagnostics` response (ADR-0206 D11). `ok` means "the server holds nothing
/// back", **not** "the device shows it": the OS permission, the per-device switch and Focus are
/// known only to the client.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDiagnosticsResponse {
    pub checked_at_ms: i64,
    pub ok: bool,
    pub blockers: Vec<NotificationBlockerDto>,
    pub devices: NotificationDevicesDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_test: Option<NotificationLastTestDto>,
}

/// `POST …/notification-diagnostics/test` response: the id of the test (its result is read from
/// `lastTest`) and how many live tokens it goes to — capped at `momo_push::SYSTEM_PUSH_MAX_TARGETS`
/// (5), so it is not the caller's real device count (that is the diagnostics' `devices.active`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTestNotificationResponse {
    pub test_id: Uuid,
    pub device_count: i64,
}

/// `PATCH …/notification-rules/push-kinds` request (ADR-0120 부록 A, #3341).
/// Every field optional; at least one is required; unknown fields are refused.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchPushKindsRequest {
    /// 「작업 끝남」 push (`work_session_idle`) for sessions this member started.
    #[serde(default)]
    pub work_complete: Option<bool>,
}

/// `GET/PATCH …/notification-rules/push-kinds` response — the stored switches.
/// No row answers as every kind on.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushKindsResponse {
    pub work_complete: bool,
}

// ---------------------------------------------------------------------------
// sidebar prefs (ADR-0177 / #1932)
// ---------------------------------------------------------------------------

/// `PUT …/members/me/sidebar-prefs` request (ADR-0177 D3).
///
/// The payload travels under a `prefs` key on the way in *and* on the way out,
/// so the client can read a response and hand it straight back on the next save.
/// A flat body would have made `updatedAtMs` an unknown field on the echo, and
/// `deny_unknown_fields` would then have refused the one round-trip the client
/// most obviously wants to make.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateSidebarPrefsRequest {
    pub prefs: SidebarPrefs,
}

/// `GET …/conversations/latest` (ADR-0239 D1, #8126). Newest first; a conversation with no line to show is not here.
#[derive(Debug, Serialize)]
pub struct ConversationsLatestResponse {
    pub conversations: Vec<ConversationLatestDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationLatestDto {
    pub channel_id: String,
    pub last_message: ConversationLineDto,
}

/// `GET …/agents/makers` (ADR-0240 D1, #8158).
#[derive(Debug, Serialize)]
pub struct PictureMakersResponse {
    pub agents: Vec<PictureMakerDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PictureMakerDto {
    pub agent_member_id: String,
    pub makes: Makes,
    /// `for=app_icon`: whom the helper hands it on to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via_agent_member_id: Option<String>,
}

/// What this server can honestly say about an agent and a kind of picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Makes {
    Yes,
    No,
    Unknown,
}

/// The newest line of the main flow, as this viewer reads it (ADR-0239 D3). The client words what is not words: files,
/// cards, a message that is only a picture.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationLineDto {
    pub id: String,
    pub seq: i64,
    pub author_member_id: String,
    #[serde(rename = "type")]
    pub message_type: String,
    /// `props.kind` of a card, and nothing else of the card.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_kind: Option<String>,
    /// The first words of a `text` message. Absent for every other type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub edited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<ConversationLineAttachmentsDto>,
    pub created_at_ms: i64,
    /// 이 글에 붙은 표시예요(ADR-0241 D5 · ADR-0226 D5). 앱이 표시를 풀어 부탁한 사람을 알고 가릴지를 정해요. 없으면 칸이 없어요.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<MessageRefStubDto>,
}

/// How many completed files, by kind. Never a name (ADR-0231 D5).
#[derive(Debug, Serialize)]
pub struct ConversationLineAttachmentsDto {
    pub images: i64,
    pub videos: i64,
    pub files: i64,
}

/// `GET/PUT …/members/me/main-agent` (ADR-0239 D7, #8125). `null`: the workspace's default.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainAgentResponse {
    pub agent_member_id: Option<String>,
}

/// The key is required: an empty object is a 400, not a reset.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetMainAgentRequest {
    #[serde(deserialize_with = "Option::deserialize")]
    pub agent_member_id: Option<String>,
}

/// What a report names (ADR-0241 D1, #8175). A team expression has its own route.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModerationTarget {
    pub kind: ModerationTargetKind,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModerationTargetKind {
    Message,
    Member,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModerationReason {
    Harassment,
    Sexual,
    Spam,
    Violence,
    Privacy,
    Other,
}

impl ModerationReason {
    /// The word `file_report` takes, which is the word on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            ModerationReason::Harassment => "harassment",
            ModerationReason::Sexual => "sexual",
            ModerationReason::Spam => "spam",
            ModerationReason::Violence => "violence",
            ModerationReason::Privacy => "privacy",
            ModerationReason::Other => "other",
        }
    }
}

/// `POST …/moderation/reports/check`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModerationCheckRequest {
    pub target: ModerationTarget,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationCheckResponse {
    pub name_hidden: bool,
}

/// `POST …/moderation/reports`. No `Debug`: nothing may print who said what about whom.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModerationReportRequest {
    pub target: ModerationTarget,
    pub reason: ModerationReason,
    pub note: Option<String>,
}

/// `operatorContactUrl` comes with `sent: false` when the server has one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportResponse {
    pub sent: bool,
    pub name_hidden: bool,
    pub note_dropped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operator_contact_url: Option<String>,
}

#[derive(Serialize)]
pub struct MyModerationTarget {
    pub kind: &'static str,
    pub id: String,
}

/// One line of 「내가 한 신고」, without the reason and the note.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyModerationReport {
    pub target: MyModerationTarget,
    pub reported_at_ms: i64,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operator_contact_url: Option<String>,
}

/// `GET …/moderation/reports/mine`.
#[derive(Serialize)]
pub struct MyModerationReportsResponse {
    pub reports: Vec<MyModerationReport>,
}

/// One person on the caller's own list of people they blocked (ADR-0241 D6, #8175). No name: the caller's app has the names of
/// the people who are here, and somebody who left has none any more.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberBlockDto {
    pub member_id: String,
    pub blocked_at_ms: i64,
}

/// `GET …/members/me/blocks`.
#[derive(Debug, Serialize)]
pub struct MemberBlocksResponse {
    pub blocks: Vec<MemberBlockDto>,
}

/// `GET …/moderation/cases?list=&cursor=`.
#[derive(Debug, Deserialize)]
pub struct ModerationCaseListQuery {
    /// `open` (when it is left out) or `ended`.
    pub list: Option<String>,
    pub cursor: Option<String>,
}

/// One case in the list. There is no word, name or picture in it: those are in the case itself, and asking for one is what
/// the audit trail calls opening it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationCaseLine {
    pub id: String,
    /// `message` · `member` · `expression`.
    pub kind: &'static str,
    pub opened_at_ms: i64,
    /// What was done. `null` while the case is open.
    pub outcome: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationCaseListResponse {
    /// Every open case the caller sees, on this page or not.
    pub open_count: i64,
    pub cases: Vec<ModerationCaseLine>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationPerson {
    pub member_id: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationWhose {
    pub member_id: String,
    /// The name they had when it was reported. Of an expression, who uploaded it, by the name they have now.
    pub name: String,
    pub kind: &'static str,
}

/// Where a reported message was written. `channel_id` and `name` only of a public channel, or for somebody who sits in it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationPlace {
    /// `public` · `private` · `direct` · `group`.
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationFile {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size_bytes: i64,
}

/// What was there when it was reported.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationCopy {
    /// The name of the author, of the member or of the expression.
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// What its card said, line by line. The sender wrote these.
    pub card_words: Vec<String>,
    /// It had been edited before it was reported.
    pub edited: bool,
    /// None of a confidential channel.
    pub files: Vec<ModerationFile>,
    /// The picture of a member or an expression, to be asked for like a file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportedBy {
    pub id: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub reported_at_ms: i64,
    /// Left out when the case hides names, and when it is not known any more who it was.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<ModerationPerson>,
    pub copy: ModerationCopy,
    /// The message says something else by now. What it says is not told.
    pub changed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationHandled {
    /// `keep` · `delete_message` · `remove_member` · `restore_expression` · `delete_expression` · `note`.
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<ModerationPerson>,
    pub at_ms: i64,
    /// A removal that took the message down as well.
    pub message_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// `GET …/moderation/cases/{case}`. No `Debug` on any of these: what they hold is for whoever may see the case.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationCaseResponse {
    pub id: String,
    pub target: MyModerationTarget,
    pub opened_at_ms: i64,
    pub outcome: Option<String>,
    pub name_hidden: bool,
    /// The message or the expression was deleted, or the member is not in the workspace any more.
    pub gone: bool,
    pub whose: ModerationWhose,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<ModerationPlace>,
    pub reports: Vec<ModerationReportedBy>,
    /// Who can take it down: `you`, `another` viewer or `nobody` here. Left out for a member, who is nothing to take down.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub take_down: Option<&'static str>,
    /// Can the caller remove the person behind it: `allowed`, or why not (`owner` · `rank` · `left`). Left out when there is
    /// no person to remove.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removal: Option<&'static str>,
    pub history: Vec<ModerationHandled>,
}

/// What the app showed when a button on the desk was pressed (ADR-0241 D7, #8175).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModerationSeen {
    Open,
    /// Ended with 「그대로 두기」, which is the one end that can still be changed.
    Kept,
}

/// `POST …/moderation/cases/{case}/actions`. No `Debug`: a note is for whoever may see the case.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModerationActionRequest {
    Keep {
        seen: ModerationSeen,
    },
    DeleteMessage {
        seen: ModerationSeen,
    },
    RemoveMember {
        seen: ModerationSeen,
        /// 「이 글도 지우기」. Always sent, so that nobody's message goes by default.
        #[serde(rename = "deleteMessage")]
        delete_message: bool,
    },
    RestoreExpression {
        seen: ModerationSeen,
    },
    DeleteExpression {
        seen: ModerationSeen,
    },
    Note {
        note: String,
    },
}

/// `outcome` is what was done, which is not always what was pressed: whoever left by themselves is not removed. `null`
/// after a note on a case that is still open.
#[derive(Debug, Serialize)]
pub struct ModerationActionResponse {
    pub outcome: Option<String>,
}

/// `GET/PUT …/members/me/sidebar-prefs` response (ADR-0177 D3).
///
/// `updatedAtMs` is omitted for a member who has never saved — the same
/// `encodeIfPresent` rule the rest of this file follows. It is observability,
/// not a concurrency token: v1 is last-write-wins because the only writer is the
/// member's own devices (ADR-0177 D1).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarPrefsResponse {
    pub prefs: SidebarPrefs,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

// ---------------------------------------------------------------------------
// member appearance sync (ADR-0174 S1-S4 / #6667)
// ---------------------------------------------------------------------------

/// `GET/PUT …/members/me/appearance` response (ADR-0174 S4).
///
/// When the member has never saved (or has deleted their synced document), `rev`
/// is `0` and both `doc` and `updatedAtMs` are omitted. When stored, `rev >= 1`,
/// `doc` is the closed appearance JSON object, and `updatedAtMs` is the write time.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberAppearanceResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<Value>,
    pub rev: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

/// Error object carried inside [`MemberAppearanceConflictResponse`].
#[derive(Debug, Serialize)]
pub struct MemberAppearanceConflictError {
    pub message: &'static str,
    pub code: &'static str,
}

/// `409 Conflict` body for `PUT …/members/me/appearance` when `baseRev` does not
/// match the server's current `rev` (ADR-0174 S4).
///
/// Carries the standard `error.{message,code}` envelope alongside the server's
/// current `{doc?, rev, updatedAtMs?}` so the client can merge its changed field
/// onto the latest server document and retry without a second GET.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberAppearanceConflictResponse {
    pub error: MemberAppearanceConflictError,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<Value>,
    pub rev: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

// ---------------------------------------------------------------------------
// reminders (ADR-0175 / #1888)
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/reminders`. Closed-world camelCase.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateReminderRequest {
    pub channel_id: String,
    pub message_id: String,
    pub due_at_ms: i64,
    #[serde(default)]
    pub note: Option<String>,
}

/// `PATCH /v1/workspaces/{ws}/reminders/{id}` — snooze (`dueAtMs`) or complete
/// (`completed: true`). The route refuses both, neither, and `completed: false`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateReminderRequest {
    #[serde(default)]
    pub due_at_ms: Option<i64>,
    #[serde(default)]
    pub completed: Option<bool>,
}

/// `GET /v1/workspaces/{ws}/reminders?state=&cursor=&limit=`
#[derive(Debug, Deserialize)]
pub struct ListRemindersQuery {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// One reminder on the wire. `note` and `completedAtMs` are omitted when absent.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderDto {
    pub id: String,
    pub workspace_id: String,
    pub member_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub due_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderResponse {
    pub reminder: ReminderDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderListResponse {
    pub reminders: Vec<ReminderDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// `POST …/channels/{ch}/members` request (Swift `AddChannelMemberRequest`,
/// `DTOs.swift:523-538`).
///
/// Swift's hand-written decoder accepts **both** `memberId` and `member_id`
/// (`decodeIfPresent(.memberId) ?? decode(.memberIdSnake)`), so the alias here is
/// parity rather than generosity: a script that spells it the snake way must not
/// get "unknown field" for a body the Swift server accepts.
///
/// `role` is optional and defaults to `member`. Closed-world otherwise: a caller
/// that invented `notify: false` learns it was ignored instead of assuming the
/// person it just added will not be pinged.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddChannelMemberRequest {
    #[serde(alias = "member_id")]
    pub member_id: Uuid,
    #[serde(default)]
    pub role: Option<String>,
    /// Optional initial channel read tier when adding a team agent directly
    /// (ADR-0229 R30, #6646): `mention_thread` | `since_approved` | `history`.
    /// Omitted keeps legacy membership-only add behavior (0 grant rows).
    #[serde(default, alias = "read_tier")]
    pub read_tier: Option<String>,
}

/// Persisted channel read-grant row (`agent_channel_read_grant`, ADR-0229 D3 ·
/// R24 · R30 · R31, #6646).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelReadGrantDto {
    pub id: String,
    pub workspace_id: String,
    pub channel_id: String,
    pub agent_member_id: String,
    pub tier: String,
    pub grant_source: String,
    pub approved_by_member_id: Option<String>,
    pub approved_at_ms: i64,
    pub revoked_by_member_id: Option<String>,
    pub revoked_at_ms: Option<i64>,
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant` response (#6646).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelReadGrantResponse {
    pub channel_id: String,
    pub agent_member_id: String,
    pub effective_tier: String,
    pub grant: Option<ChannelReadGrantDto>,
    pub last_revoked_at_ms: Option<i64>,
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant` request
/// (downgrade only, ADR-0229 R24, #6646).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DowngradeChannelReadGrantRequest {
    pub tier: String,
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant` response (#6646).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DowngradeChannelReadGrantResponse {
    pub channel_id: String,
    pub agent_member_id: String,
    pub previous_tier: String,
    pub effective_tier: String,
    pub changed: bool,
    pub grant: Option<ChannelReadGrantDto>,
}

/// `DELETE /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant`
/// response (ADR-0229 D2 R28 · D3, #7758).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeChannelReadGrantResponse {
    pub channel_id: String,
    pub agent_member_id: String,
    pub previous_tier: String,
    pub effective_tier: String,
    pub changed: bool,
    pub revoked_grant: Option<ChannelReadGrantDto>,
    pub last_revoked_at_ms: Option<i64>,
}

/// Swift `ChannelMembershipResponse` (`DTOs.swift:553-555`) — the body of both
/// membership writes. The removal answers with the row it just closed (carrying
/// `leftAtMs`) rather than an empty 204, so a client can render "removed at …"
/// without a re-read.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMembershipResponse {
    pub membership: ChannelMembershipDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_grant: Option<ChannelReadGrantDto>,
    /// Only on an add that seated a team's outside agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hosted_approval: Option<HostedSeatApprovalDto>,
}

/// What seating a team's outside agent did about its approval for the channel (ADR-0162 증보 20 SY2, #8092). The
/// agent is seated either way.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedSeatApprovalDto {
    /// The agent's connection is approved for this channel, so a call here waits for no card. A paused agent stays
    /// paused. `false` = it is seated and no more, and its first call here still asks.
    pub approved: bool,
    /// How far back it reads here (`none` · `mention_thread` · `since_approved` · `history`), when approved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_read_tier: Option<&'static str>,
    /// Why the seat approved nothing, when it did not (`routes::hosted_seat_approval::SeatNotApproved`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

// ---------------------------------------------------------------------------
// roster (B4.1 — Swift `RosterRoutes.swift` + `DTOs.swift:332-406`)
// ---------------------------------------------------------------------------

/// Swift `RosterMemberDTO` (`DTOs.swift:332-352`).
///
/// The web client validates a subset of these keys before accepting a row
/// (`isRosterMember`, `lib/api.ts:91-108`) and **drops** any row that fails —
/// so `channelIds`, `capabilities`, `channelCount`, `createdAtMs` and
/// `updatedAtMs` are emitted unconditionally rather than skipped when empty. A
/// skipped `capabilities: []` would silently delete that member from the
/// timeline's name table.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterMemberDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_consent_targets: Option<Vec<AiConsentTarget>>,
    pub id: String,
    pub workspace_id: String,
    pub kind: String,
    pub status: String,
    pub display_name: String,
    pub handle: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub channel_count: i32,
    pub channel_ids: Vec<String>,
    pub capabilities: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_model: Option<String>,
    /// ADR-0186 증보 v3 V3-2 — an agent's one-line 소개 (plain text, never
    /// auto-linked or mention-parsed by a client). Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tagline: Option<String>,
    /// ADR-0186 증보 v3 V3-2 — an agent's own role label (plain text). Distinct
    /// from the workspace role labels. Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_label: Option<String>,
    /// ADR-0186 증보 v3 V3-2a — the id of a server avatar preset (a tile the
    /// client draws), when the agent wears one instead of an image. Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_preset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_human_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_concurrent_runs: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_run_steps: Option<i32>,
    /// #3392 AIH-2 (ADR-0193 증보 2026-10-03) — where this agent's thinking comes
    /// from: `subscription` | `team_key` | `external` | `instance_default`.
    /// Agents only; derived from existing columns, never stored.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brain: Option<String>,
    /// `owner_only` | `everyone` — who the server will deliver a call from.
    /// Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callable_by: Option<String>,
    /// The person whose subscription this is. **Subscription agents only**.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<AgentOwnerDto>,
    /// Heuristic, not presence: the agent's active credential reached the Agent
    /// Port within the last 10 minutes. Present only for agents that dial in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_online: Option<bool>,
    /// #3397 결재 (ADR-0193 증보 2026-10-03). Present only when this agent's brain
    /// cannot be used on this server: `claude_subscription_agent_paused` = a
    /// Claude subscription agent on an instance that has not opted in. Reports
    /// status; it blocks nothing by itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brain_unavailable_reason: Option<String>,
    /// #3591 (ADR-0198 증보 1 D7, 결재 2): present only on a personal agent. The
    /// label teammates read (「<소유자 이름>의 개인 에이전트」), the owner, the
    /// harness, whether it is switched on, and — computed for **this viewer** —
    /// whether `@` autocomplete may offer it (the owner only, and only while on).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personal_agent: Option<PersonalAgentDto>,
    /// #3567 (ADR-0198 증보 1 D2): `true` only on a 「이전 구독 에이전트」 — an
    /// entry the retirement tool switched off. The member is suspended and keeps
    /// every past message; a client draws the marker instead of hiding the
    /// author. Absent otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_retired: Option<bool>,
    /// #6470 (ADR-0229 D1-2 · ADR-0198 증보 3 D8): ownership classification
    /// (`personal` | `team`), stored from registration/migration evidence and
    /// read independently of invocation scope and subscription login. Absent
    /// while classification is pending or on human rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification: Option<String>,
    /// #6470 (ADR-0198 증보 3 D8): `classified` | `pending`. Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification_status: Option<String>,
    /// #6470 (ADR-0228 D1): where the agent runs (`local_machine` | `same_server`
    /// | `shared_runner` | `dedicated_runner` | `external_connection`). Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_place: Option<String>,
    /// #6470 (ADR-0228 D1): where model authentication lives (`local_device` |
    /// `hermes` | `server_vault` | `external_provider`). Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_location: Option<String>,
    /// `agent_profile.paused` — goal SRV-R2, the one key here Swift's DTO does
    /// not have.
    ///
    /// Skipped for a human like every other agent-only field, so a human row's
    /// shape is unchanged and no client has to learn that `paused: false` on a
    /// person means nothing. For an agent it is always present, including
    /// `false`, because "not paused" and "this server is too old to say" must
    /// not look identical to a list that draws a sleep badge.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    /// #6772: `true` on exactly one row — the workspace's default identity (코메토), the team AI
    /// member the server seated when the workspace was born. Read from the two server-written
    /// settings keys, never from a name or handle. Absent on every other row, including other
    /// agents and a team AI turned on through the switch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_identity: Option<bool>,
    /// #6772: on the default-identity row only — `true` while the team AI key does not open
    /// (the same verdict that sends the worker's welcome to its static line), `false` once it does.
    /// **Absent when the server could not decide** (the key read failed): a client then says
    /// nothing about sleep. Never on another row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asleep: Option<bool>,
    /// `member.presence_status` — ADR-0160 ③, human only (`auto`/`away`/`dnd`).
    ///
    /// Skipped for an agent (프레즌스 사람 전용, D4) like every other kind-specific
    /// field, and skipped by a server too old to carry it, so the two are
    /// indistinguishable on the wire and both read as "no declared status". The
    /// client computes the effective dot as `f(this, availability)` at the render
    /// edge; the wire never carries the effective value, only this durable intent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence_status: Option<String>,
    /// ADR-0124 증보 2: running DND expiry (epoch ms), omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dnd_until_ms: Option<i64>,
    /// ADR-0160 ② **availability**, human only (#4692): does this person have a
    /// live connection to the workspace right now? The second input of
    /// `f(presence_status, online)`; the wire never carries the effective dot.
    ///
    /// **Absent is a real answer, and it is not `false`.** The key is omitted for
    /// an agent (D4: an agent's liveness is its `agent_run`), and for every row of a
    /// response whose availability could not be established — the instance has no
    /// `CENT_API_*`, or Centrifugo did not answer in time. A client reads absence
    /// as 「unknown」 and draws no dot; collapsing it to `false` would paint
    /// everyone offline whenever the broker hiccups.
    ///
    /// Derived from the transport at read time and never stored. It is only ever
    /// set on a row the roster query already returned, so what the viewer may
    /// learn about availability is exactly the roster they may already read
    /// (guard 5: the guest narrowing is the query's, and nothing here widens it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub online: Option<bool>,
    /// ADR-0176 custom status, human only, omitted when unset/expired/agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_emoji: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_expires_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// One of the five roster agent sections (ADR-0229 「아8·아9 · 명부」, #7424):
/// `local_machine` (내 컴퓨터) · `our_space` (우리 공간) · `teammate_agents` (팀원의 에이전트) ·
/// `team_agents` (팀 에이전트) · `external` (다른 곳).
///
/// `status` separates an empty list (`"ok"`, `count: 0`) from a permission refusal (`"forbidden"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterAgentSectionDto {
    pub section: &'static str,
    pub status: &'static str,
    pub count: usize,
    pub agent_member_ids: Vec<String>,
}

/// One card slot in the roster overview (ADR-0228 · ADR-0229 「아8·아9 · 명부」, #7424),
/// ordered `mine` (내 것) → `team` (팀 것) → `teammates` (팀원의 것), capped at 3 unique agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterAgentOverviewItemDto {
    pub agent_member_id: String,
    pub group: &'static str,
}

/// One non-empty ownership group in the roster overview, ordered `mine` → `team` → `teammates`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterAgentOverviewGroupDto {
    pub group: &'static str,
    pub count: usize,
    pub agent_member_ids: Vec<String>,
}

/// Additive overview projection computed over the viewer's unique visible active agents (#7424).
/// Never emitted for guest viewers so guest response fields do not grow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterAgentOverviewDto {
    pub total_count: usize,
    pub max_cards: usize,
    pub items: Vec<RosterAgentOverviewItemDto>,
    pub groups: Vec<RosterAgentOverviewGroupDto>,
}

/// Swift `WorkspaceRosterResponse` (`DTOs.swift:402-406`). The two counts are
/// computed over the returned page, exactly as Swift computes them — they
/// describe what was sent, not what exists.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRosterResponse {
    pub members: Vec<RosterMemberDto>,
    pub human_count: usize,
    pub agent_count: usize,
    /// Additive five-section breakdown for non-guest roster views (#7424). Omitted for guests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_sections: Option<Vec<RosterAgentSectionDto>>,
    /// Additive overview projection (`mine` → `team` → `teammates`, max 3 cards, #7424).
    /// Omitted for guests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_overview: Option<RosterAgentOverviewDto>,
}

/// ADR-0216 증보 D28 · I-13: one row of the roster a **developer token** reads — an
/// allow-list, not a redaction of [`RosterMemberDto`]. A person: id, kind, display name,
/// mention handle, workspace role. An agent adds its one-line 소개, role label and `paused`.
/// No e-mail, channels or their count, time zone, presence, avatar, owner, model or run facts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevRosterMemberDto {
    pub id: String,
    pub kind: String,
    pub display_name: String,
    pub handle: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tagline: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
}

/// `GET …/roster` for a developer token (증보 D28): the narrowed rows and their two counts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevRosterResponse {
    pub members: Vec<DevRosterMemberDto>,
    pub human_count: usize,
    pub agent_count: usize,
}

/// `GET …/roster` query string. Swift reads `kind` and falls back to
/// `member_kind` (`RosterRoutes.swift:27-28`), and parses `limit` leniently.
#[derive(Debug, Default, Deserialize)]
pub struct RosterQuery {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub member_kind: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
    /// #5814: a comma-separated opt-in list. `suspended` asks for the workspace's
    /// suspended humans, honoured only for an owner or admin person on a full app
    /// session; every other value is ignored.
    #[serde(default)]
    pub include: Option<String>,
    /// #7424 (ADR-0229 「아8·아9 · 명부」): optional closed agent-section filter
    /// (`local_machine` | `our_space` | `teammate_agents` | `team_agents` | `external`).
    #[serde(default)]
    pub section: Option<String>,
}

// ---------------------------------------------------------------------------
// workspace identity (B4.1 — Swift `WorkspaceRoutes.get` + `DTOs.swift:770-779`)
// ---------------------------------------------------------------------------

/// Swift `WorkspaceDTO` (`DTOs.swift:770-775`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDto {
    pub id: String,
    pub slug: String,
    pub name: String,
    /// The rename endpoint's optimistic-concurrency token, so the read hands out
    /// the exact value a later write compares against.
    pub updated_at_ms: i64,
    /// The avatar content path with an immutable version token
    /// (`/v1/workspaces/{ws}/avatar/content?v={media}`), or absent when the
    /// workspace has no avatar (ADR-0161 D5). The rail renders it and falls back
    /// to the name initial otherwise; the `?v=` changes on replacement, which is
    /// what lets the client cache the bytes immutably.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    /// Member-readable projection of `workspace.settings.role_labels`. Empty
    /// object when the key is absent. Display-only; the settings bag itself
    /// is never included on this DTO (#1770).
    pub role_labels: serde_json::Value,
    /// Member-readable `workspace.settings.welcome_agent_member_id`. `null`
    /// when unset; the first native agent is resolved at kickoff time, not here.
    pub welcome_agent_member_id: Option<String>,
    /// Effective welcome prompt. The canonical default when the settings key
    /// is absent (ADR-0181 D8).
    pub welcome_prompt: String,
    /// ADR-0193 D6 (#2815) — the operator's `MOMO_SUBSCRIPTION_AGENTS_ENABLED`.
    /// `false` = the subscription path is off on this server: clients hide the
    /// 「이 맥의 Claude Code · Codex」 rows and put the API-key row first.
    /// An instance setting, served on every workspace read so a member can see
    /// it without an operator-only surface.
    pub subscription_agents_enabled: bool,
    /// ADR-0162 증보 18 (#8079) — agent invites can be made on this server: both
    /// `MOMO_AGENT_INVITES_ENABLED` and `MOMO_HOSTED_DELIVERY_ENABLED` are `true`.
    pub agent_invites_enabled: bool,
    /// The values `classification` of an agent invite takes here (#8092). Omitted while no invite can be made; a server that
    /// does not know the choice omits it too, and there an app offers none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_invite_classifications: Option<[&'static str; 2]>,
    /// The values `product` takes when a person invites or connects an outside agent (#8092, ADR-0193 D28). A server that
    /// does not know the field leaves the key out, and there an app does not send it.
    pub hosted_agent_products: [&'static str; 5],
    /// ADR-0162 증보 28 (#8092) — whoever may rename an agent may say which of those it is after it has come in, and give it a
    /// picture. A server that leaves the keys out has neither path, and there an app shows no place for them.
    pub agent_product_editable: bool,
    pub agent_avatar_editable: bool,
    /// ADR-0171 (#8092) — a doorbell can be registered on this server (`MOMO_DOORBELL_ENABLED`). An app that is told so opens
    /// its form; one that is not told (an older server) does not know.
    pub doorbell_enabled: bool,
    /// ADR-0238 증보 1 (#8174) — this server takes how often the app was used and went down
    /// (`MOMO_APP_RUNS`). An app tells the person and sends only when it is `true`; a server
    /// that leaves the key out does not take them.
    pub app_runs_enabled: bool,
    /// ADR-0221 (#5394) — a person can start a conversation with several people here and name it
    /// (`MOMO_GROUP_DM_ENABLED`). An app opens the screens for it only when it is `true`; a server
    /// that leaves the key out does not have them. Never guessed from a 404.
    pub group_dm_enabled: bool,
    /// ADR-0241 D2 (#8175): where people reach whoever runs this server (`MOMO_OPERATOR_CONTACT_URL`, an `https` or
    /// `mailto` link), for the settings and for what nobody in the workspace can settle. Omitted when there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operator_contact_url: Option<String>,
    /// Member-readable projection of `workspace.settings.default_appearance`
    /// (ADR-0174 증보 2026-11-30 W2, #6647). Omitted when unset or empty; the
    /// rest of the settings bag is never carried on this DTO.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_appearance: Option<serde_json::Value>,
}

/// Swift `WorkspaceResponse` (`DTOs.swift:777-779`). The client unwraps
/// `res.workspace` and errors if it is absent (`settings/api.ts:399-408`), so
/// the envelope is part of the contract, not decoration.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceResponse {
    pub workspace: WorkspaceDto,
}

// ---------------------------------------------------------------------------
// workspace self-leave (ADR-0161 D4 — Swift `MemberLifecycleRoutes`)
// ---------------------------------------------------------------------------

/// The result of `DELETE /v1/workspaces/{ws}/members/me`. Mirrors Swift
/// `MembershipLifecycleResponse` (`memberId`, `status`), so the client learns the
/// member row is now `deleted` and can drop the local session.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipLifecycleResponse {
    pub member_id: String,
    pub status: String,
}

/// `PATCH …/members/{id}/role` and the channel sibling (#1768).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeMembershipRoleRequest {
    pub role: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipRoleResponse {
    pub member_id: String,
    pub scope: String,
    pub role: String,
}

/// `DELETE …/members/{id}` — body is optional (Swift `try? decode`).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveWorkspaceMemberRequest {
    #[serde(default)]
    pub ban: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkspaceBanRequest {
    pub email: Option<String>,
    pub handle: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBanDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    pub created_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBanResponse {
    pub ban: WorkspaceBanDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBanListResponse {
    pub bans: Vec<WorkspaceBanDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelLeaveResponse {
    pub channel_id: String,
    pub member_id: String,
    pub archived: bool,
}

// ---------------------------------------------------------------------------
// workspace avatar media (ADR-0161 D5). The attachment DTOs re-aimed at a
// workspace: same upload/complete shape, no channel/message binding.
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/avatar/uploads` request. Same three fields as
/// `CreateAttachmentUploadRequest`; `mime` must be an image type.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAvatarUploadRequest {
    pub name: String,
    pub mime: String,
    pub size: i64,
}

/// `AttachmentUploadResponse`'s twin: the media id, its `pending` status, and the
/// opaque Drive capability URL the client PUTs to (never logged).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarUploadResponse {
    pub id: String,
    pub status: String,
    pub upload_url: String,
}

/// The completed avatar media row (`POST …/avatar/{id}/complete`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarResponse {
    pub id: String,
    pub workspace_id: String,
    pub uploader_member_id: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub status: String,
    pub created_at_ms: i64,
}

/// The completed member-avatar media row (`POST …/members/me/avatar/{id}/complete`),
/// ADR-0161 증보 (#3277). `avatarUrl` is the versioned content path the member's
/// roster row will carry from now on, so the caller can show the new picture
/// without waiting for a roster refetch.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberAvatarResponse {
    pub id: String,
    pub workspace_id: String,
    pub member_id: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub status: String,
    pub avatar_url: String,
    pub created_at_ms: i64,
}

// ---------------------------------------------------------------------------
// realtime (B4 — Swift `AuthRoutes.realtimeToken` + `CentrifugoRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST /v1/auth/realtime-token` response (Swift `RealtimeTokenResponse`,
/// `DTOs.swift:76-84`).
///
/// `token` is a Centrifugo **connection** token and nothing else: it names the
/// connecting member and carries no channel grant, so it is useless without the
/// per-subscribe proxy decision. The web client reads only `token`
/// (`clients/web/src/lib/api.ts:698-703`); the other five fields are what let a
/// client reason about renewal without decoding a JWT it does not own.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeTokenResponse {
    pub token: String,
    pub token_type: &'static str,
    pub expires_at_ms: i64,
    pub ttl_seconds: i64,
    pub workspace_id: String,
    pub member_id: String,
}

/// `POST /v1/auth/push-fetch-token` response (#3121). `token` is the notification
/// extension's credential: two read routes, no refresh half
/// (`momo_auth::push_fetch_token`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushFetchTokenResponse {
    pub token: String,
    pub expires_at_ms: i64,
    pub ttl_seconds: i64,
    pub workspace_id: String,
}

/// `POST /v1/auth/push-action-token` response (#3927, ADR-0204 D6). `token` is the
/// lock screen's credential: one request (`POST …/approvals/{approval}/decision`),
/// no refresh half (`momo_auth::push_action_token`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushActionTokenResponse {
    pub token: String,
    pub expires_at_ms: i64,
    pub ttl_seconds: i64,
    pub workspace_id: String,
}

/// Centrifugo subscribe-proxy callback body (Swift `SubscribeProxyRequest`,
/// `DTOs.swift:906-911`).
///
/// `meta` arrives only because `include_connection_meta` is on in
/// `infra/centrifugo.json`; it is the connection token's `meta` claim, which is
/// how a subscribe is bound back to the credential that opened the connection.
#[derive(Debug, Default, Deserialize)]
pub struct SubscribeProxyRequest {
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    pub channel: String,
    #[serde(default)]
    pub meta: Option<SubscribeProxyMeta>,
}

/// The `meta` object forwarded from the connection token (Swift
/// `RealtimeTokenMeta`). Only `token_id` is read; `schema` is accepted so a
/// future version can be told apart from a missing field.
#[derive(Debug, Clone, Deserialize)]
pub struct SubscribeProxyMeta {
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default, rename = "token_id")]
    pub token_id: Option<String>,
}

/// Centrifugo proxy allow/deny envelope (Swift `SubscribeProxyResponse`,
/// `DTOs.swift:913-928`).
///
/// **A deny is a 200 with an `error` object, not an HTTP error status.** That is
/// the Centrifugo proxy protocol: a non-2xx is read as *the proxy is broken*
/// (which Centrifugo may retry or fail open on, depending on config), while
/// `{"error":{...}}` is read as *this subscription is refused*. Answering 403
/// here would turn every ordinary permission decision into a transport fault.
#[derive(Debug, Serialize)]
pub struct SubscribeProxyResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<SubscribeProxyResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SubscribeProxyError>,
}

#[derive(Debug, Serialize)]
pub struct SubscribeProxyResult {
    /// Per-subscription channel options (the Centrifugo v6 proxy protocol's `override`). Absent
    /// for every subscription but one whose subscriber has a history floor in that channel.
    #[serde(rename = "override", skip_serializing_if = "Option::is_none")]
    pub override_options: Option<SubscribeProxyOverride>,
}

/// The one option this server overrides: `force_recovery`, as a protocol `BoolValue`.
#[derive(Debug, Serialize)]
pub struct SubscribeProxyOverride {
    pub force_recovery: SubscribeProxyBool,
}

#[derive(Debug, Serialize)]
pub struct SubscribeProxyBool {
    pub value: bool,
}

#[derive(Debug, Serialize)]
pub struct SubscribeProxyError {
    pub code: u32,
    pub message: String,
}

impl SubscribeProxyResponse {
    pub fn allow() -> Self {
        SubscribeProxyResponse {
            result: Some(SubscribeProxyResult {
                override_options: None,
            }),
            error: None,
        }
    }

    /// Allow, with the stream's recovery switched off for this one subscription (ADR-0177 증보
    /// D17·D22): the publications the channel keeps are not replayed to it, whatever position the
    /// client asks to recover from.
    pub fn allow_without_recovery() -> Self {
        SubscribeProxyResponse {
            result: Some(SubscribeProxyResult {
                override_options: Some(SubscribeProxyOverride {
                    force_recovery: SubscribeProxyBool { value: false },
                }),
            }),
            error: None,
        }
    }

    pub fn deny(message: impl Into<String>) -> Self {
        SubscribeProxyResponse {
            result: None,
            error: Some(SubscribeProxyError {
                code: 403,
                message: message.into(),
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// 휘발 신호 (ADR-0149, goal SRV-T2)
//
// The **client contract**, stated here because no client implements it yet and
// the packet asks for it in writing (`clients/**` is untouched by this batch):
//
//   1. subscribe to `channel` (the `typing:ws….<CH>` name the grant returns) —
//      the subscribe proxy authorizes it with the same membership rule as `ch:`;
//   2. when the composer goes from empty to non-empty, `POST …/typing/grant`
//      once, then `POST …/typing` with the grant;
//   3. while still typing, repeat the publish every `republishIntervalMs`;
//      re-mint the grant when `expiresAtMs` approaches;
//   4. on each received `ephemeral.typing`, show that member as typing **until
//      `payload.expires_at`** and then forget them — no "stopped typing"
//      message is ever sent, and none is needed;
//   5. when `aggregateThreshold` or more members are live at once, render the
//      count ("3명이 작성 중") instead of names;
//   6. on send, on blur, on an emptied composer: simply stop republishing. The
//      indicator drains on its own within `signalTtlMs`.
// ---------------------------------------------------------------------------

/// `POST …/channels/{ch}/typing` request.
///
/// The body carries the grant and **nothing else** — no member id, no channel
/// id, no text, no "started/stopped" flag. Every one of those absences is
/// deliberate: the member comes from the credential, the channel from the path,
/// and a body that could name either would be one review slip away from letting
/// a member signal into someone else's conversation.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingSignalRequest {
    pub grant: String,
}

/// `POST …/channels/{ch}/typing/grant` response.
///
/// It answers "may I" and "how should I behave" in one call, so the cadence is
/// a server decision a client reads rather than a constant every client
/// re-guesses (the failure mode where iOS and web disagree about when someone
/// stopped typing).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingGrantResponse {
    /// The capability to present to `POST …/typing`. Opaque to the client.
    pub grant: String,
    /// The Centrifugo channel the signals appear on — subscribe here, and note
    /// it is a *different* channel from the message rail (guard 1).
    pub channel: String,
    pub expires_at_ms: i64,
    pub ttl_seconds: i64,
    /// How long a received signal stays live before the client forgets it.
    pub signal_ttl_ms: i64,
    /// How often a still-typing client re-posts.
    pub republish_interval_ms: i64,
    /// From how many simultaneous typists to collapse names into a count. The
    /// server never aggregates (it holds no state); this is the number the
    /// clients agree on.
    pub aggregate_threshold: u32,
}

/// `POST …/channels/{ch}/typing` response (202).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingSignalResponse {
    pub channel: String,
    /// When subscribers will drop this signal. The publisher is told so it can
    /// render its own state from the same clock everyone else uses.
    pub expires_at_ms: i64,
    pub republish_after_ms: i64,
}

// ---------------------------------------------------------------------------
// Presence — ADR-0160 (사용자 프레즌스 6b)
// ---------------------------------------------------------------------------

/// `PUT /v1/workspaces/{ws}/presence` request body — the declared status ③
/// plus optional ADR-0176 custom-status fields.
///
/// The member is the credential's, never the body's: there is no `memberId`
/// field, the same discipline read-state keeps, so one person cannot set
/// another's status. `deny_unknown_fields` refuses a smuggled owner id outright
/// rather than ignoring it.
///
/// `status` stays required (ADR-0160 contract). Custom fields are a per-key
/// patch: omitted = leave stored value, JSON `null` = clear, value = set.
/// A `{status}`-only body is therefore bit-identical to the pre-0176 PUT.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetPresenceRequest {
    /// One of `auto` / `away` / `dnd`. A value the enum does not name is a 400
    /// with a sentence, not a serde reject, so the client learns which field was
    /// wrong.
    pub status: String,
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub status_emoji: OptionalPatch<String>,
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub status_text: OptionalPatch<String>,
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub status_expires_at_ms: OptionalPatch<i64>,
    /// ADR-0124 증보 2: DND expiry, epoch ms, only with `status: "dnd"`.
    /// Omitted = keep a still-running expiry, `null` = no expiry, value = until
    /// then (must be in the future). The server also pauses notifications until
    /// the same moment and restores the previous pause when DND ends.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub dnd_until_ms: OptionalPatch<i64>,
}

/// `GET`/`PUT /v1/workspaces/{ws}/presence` response — the caller's own durable
/// declared status. Availability(②) and the effective dot are **not** here: the
/// server does not know if the caller is connected, and the effective value is
/// computed at the render edge and never stored (ADR-0160 D3).
///
/// Custom-status keys are omitted when unset, expired, or empty (encodeIfPresent).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceStatusResponse {
    /// Effective: an expired DND answers `auto`.
    pub status: String,
    /// ADR-0124 증보 2: present only while a timed DND is running.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dnd_until_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_emoji: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_expires_at_ms: Option<i64>,
}

/// `POST /v1/workspaces/{ws}/channels/{ch}/availability` request body — the
/// 가용성(②) heartbeat. Reuses the same channel-scoped grant the typing route
/// mints (`EphemeralGrantScope` is `{member, workspace, channel}`, not
/// signal-specific), so one grant authorizes both ephemeral signals on a channel
/// and there is no second capability surface to keep in step.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailabilitySignalRequest {
    pub grant: String,
}

/// `POST …/channels/{ch}/availability` response (202).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailabilitySignalResponse {
    pub channel: String,
    /// When subscribers will drop this member to offline unless a fresher
    /// heartbeat arrives. Same clock everyone renders from.
    pub expires_at_ms: i64,
    pub republish_after_ms: i64,
}

/// `POST …/dms` request (Swift `OpenDirectMessageRequest`, :485-498), which
/// hand-rolls a decoder accepting either spelling of the key. `alias` is the
/// same contract.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDirectMessageRequest {
    #[serde(alias = "member_id")]
    pub member_id: Uuid,
    /// Every other top-level key, kept only so a developer token's request can be refused
    /// for carrying one (ADR-0216 증보 D18 5). A person's session ignores it, as before.
    #[serde(flatten)]
    pub other_keys: serde_json::Map<String, serde_json::Value>,
}

/// `POST …/dms` response (Swift `OpenDirectMessageResponse`, :500-503).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDirectMessageResponse {
    pub channel: ChannelDto,
    /// `true` only when this call created the channel — the 201/200 split.
    pub created: bool,
}

/// `POST /v1/workspaces/{ws}/dms/groups` request (ADR-0221 D2 · D3, #6454).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateGroupDirectMessageRequest {
    #[serde(alias = "member_ids")]
    pub member_ids: Vec<Uuid>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(alias = "client_request_id")]
    pub client_request_id: String,
}

/// One pre-admission agent consent request raised when creating a group DM (ADR-0221 D6, #5391).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GroupDmAgentRequestDto {
    pub admission_id: String,
    pub agent_member_id: String,
    pub approval_ids: Vec<String>,
    pub expires_at_ms: i64,
}

/// `POST /v1/workspaces/{ws}/dms/groups` response (ADR-0221 D2 · D6, #6454 · #5391).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateGroupDirectMessageResponse {
    pub channel: ChannelDto,
    /// `true` when this call created a new group DM (`201`), `false` on an
    /// identical retry of the same `clientRequestId` (`200`).
    pub created: bool,
    /// Pre-admission agent requests raised at creation (ADR-0221 D6).
    pub agent_requests: Vec<GroupDmAgentRequestDto>,
}

/// `PATCH /v1/workspaces/{ws}/dms/{ch}` response (ADR-0221 D3, #6454).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateGroupDirectMessageResponse {
    pub channel: ChannelDto,
}

// ---------------------------------------------------------------------------
// read state (B1.2 — Swift `ReadStateRoutes.swift` + `DTOs.swift:291-322`)
// ---------------------------------------------------------------------------

/// `PUT …/channels/{ch}/read-state` request (Swift `UpdateReadStateRequestDTO`).
///
/// **snake_case, not camelCase** — this DTO is one of the few places the Swift
/// server spells its keys with underscores, and the clients already send that.
/// There is deliberately no actor field: the cursor's owner is the
/// authenticated principal and nothing else.
#[derive(Debug, Deserialize)]
pub struct UpdateReadStateRequestDto {
    pub last_read_seq: i64,
    /// ADR-0178 D5 — set the mark-unread signal to this seq. Absent on the
    /// overwhelming majority of requests (every ordinary cursor advance).
    #[serde(default)]
    pub mark_unread_before_seq: Option<i64>,
    /// ADR-0178 D4 — why this advertisement was sent.
    ///
    /// Absent means [`ReadIntentDto::Background`], and that default is the
    /// safety property, not a convenience: every client that predates this
    /// field, plus the retiring Swift server, sends nothing, and none of them
    /// may silently erase a mark someone left on purpose.
    #[serde(default)]
    pub read_intent: Option<ReadIntentDto>,
}

/// Wire spelling of [`momo_messaging::ReadIntent`].
///
/// `deny_unknown_variants` is what `serde` does by default for enums, and here
/// that strictness is wanted: a typo'd intent must be a loud 400, not a silent
/// downgrade to whichever behaviour the typo happened to resemble.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadIntentDto {
    ExplicitOpen,
    Background,
}

impl From<ReadIntentDto> for ReadIntent {
    fn from(dto: ReadIntentDto) -> Self {
        match dto {
            ReadIntentDto::ExplicitOpen => ReadIntent::ExplicitOpen,
            ReadIntentDto::Background => ReadIntent::Background,
        }
    }
}

/// Swift `ReadStateDTO` (:301-315) — snake_case for the same reason.
#[derive(Debug, Serialize)]
pub struct ReadStateDto {
    pub channel_id: String,
    pub last_read_seq: i64,
    pub latest_seq: i64,
    pub unread_count: i64,
    pub mention_count: i32,
    /// ADR-0178 D2. Always present (`null` when unmarked) rather than skipped:
    /// a client distinguishing "no mark" from "this server is too old to have
    /// the concept" needs the key to be there.
    pub marked_unread_before_seq: Option<i64>,
}

/// One row of `GET read-state` (ADR-0177 증보 D8, #4227): everything [`ReadStateDto`] says plus
/// the two fields the client needs to decide whether a DM shows.
///
/// Both keys are **always present**, like `marked_unread_before_seq`: `latest_readable_seq` is a
/// `NOT NULL` column (`0` = nothing readable yet) and `closed_at_seq` is `null` when the caller has
/// not closed the channel (and for every non-DM). A client that sees neither key is talking to a
/// server older than this. They are not on [`ReadStateDto`] itself because that type is also the
/// `PUT read-state` response, which does not carry them (see `ReadStateProjection`).
#[derive(Debug, Serialize)]
pub struct ReadStateRowDto {
    #[serde(flatten)]
    pub state: ReadStateDto,
    pub latest_readable_seq: i64,
    /// The **caller's own** closure watermark, never another member's.
    pub closed_at_seq: Option<i64>,
    /// ADR-0124 증보 4 (#5667): unread replies in the threads the caller follows in this channel (the
    /// sum of the thread summaries' `unread_reply_count`). Always present, `0` when there are none.
    pub followed_unread_reply_count: i64,
    /// ADR-0177 증보 D18 (#5822): the **caller's own** read floor after leaving a 1:1 (`membership.
    /// history_from_seq`), `null` = full history. Always present like `closed_at_seq`: a client tells
    /// a server that carries 「대화 나가기」 from an older one by the key being there (D21).
    pub history_from_seq: Option<i64>,
}

/// Swift `ReadStateListResponseDTO` (:317-322).
#[derive(Debug, Serialize)]
pub struct ReadStateListResponseDto {
    pub read_states: Vec<ReadStateRowDto>,
}

/// `POST …/threads/read-all` request (ADR-0124 증보 5, #5689). snake_case like the read-state family.
/// `channel_ids` absent or `null` = every channel the caller is a member of; `[]` = none (a no-op). No
/// member id: the positions moved are always the bearer's. **Closed** (security review r1 M2): an
/// unknown key is refused, so a misspelt `channelIds` is never read as "every channel". The route
/// also refuses a body that is not an object before it gets here (serde would read a bare `[]` as
/// this struct with no ids).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadReadAllRequestDto {
    #[serde(default)]
    pub channel_ids: Option<Vec<Uuid>>,
}

/// `POST …/threads/read-all` response: the `GET read-state` lines of the channels whose followed-thread
/// positions moved (the same [`ReadStateRowDto`], read after the write), how many threads moved, and
/// whether more were left than one request moves. Nothing moved → `read_states: []`.
#[derive(Debug, Serialize)]
pub struct ThreadReadAllResponseDto {
    pub read_states: Vec<ReadStateRowDto>,
    pub marked_thread_count: i64,
    pub has_more: bool,
}

/// `PUT …/channels/{ch}/closure` request (ADR-0177 증보 D7, #4227).
///
/// **camelCase `seenSeq`**, the one spelling D7 names — unlike the snake_case read-state island next
/// to it. It is the last seq the client *saw* for this DM (the projection's `latest_seq`), not a
/// server timestamp: the server stores `GREATEST(existing, LEAST(seenSeq, last_seq))`. A missing
/// field, a negative or non-integer value, or an unknown key is a 400 (the route maps every
/// rejection of this body to 400, never Axum's 422).
#[derive(Debug)]
pub struct PutDmClosureRequestDto {
    pub seen_seq: i64,
}

impl<'de> Deserialize<'de> for PutDmClosureRequestDto {
    /// A JSON **object** with exactly one key, `seenSeq`, written once. Three things a derived struct
    /// would let through are refused here: a positional array (`[1]` - serde reads a struct from a
    /// sequence), a repeated key (`{"seenSeq":1,"seenSeq":2}` - a map read first keeps the last), and
    /// a second key. Each is a visitor decision, so `deserialize_map` is the entry point: serde_json
    /// refuses an array before the visitor runs (independent review r1: Low, then its follow-up).
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ClosureVisitor;

        impl<'de> serde::de::Visitor<'de> for ClosureVisitor {
            type Value = PutDmClosureRequestDto;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("an object with exactly one key, seenSeq")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                const FIELD: &str = "seenSeq";
                let mut seen_seq: Option<i64> = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key != FIELD {
                        return Err(serde::de::Error::unknown_field(&key, &[FIELD]));
                    }
                    if seen_seq.is_some() {
                        return Err(serde::de::Error::duplicate_field(FIELD));
                    }
                    seen_seq = Some(map.next_value::<i64>()?);
                }
                seen_seq
                    .map(|seen_seq| PutDmClosureRequestDto { seen_seq })
                    .ok_or_else(|| serde::de::Error::missing_field(FIELD))
            }
        }

        deserializer.deserialize_map(ClosureVisitor)
    }
}

// ---------------------------------------------------------------------------
// message search (B1.2 — Swift `SearchRoutes.swift` + `DTOs.swift:266-281`)
// ---------------------------------------------------------------------------

mod search;
pub use search::{
    SearchQuery, SearchRequestInvalidChannel, SearchRequestInvalidFilter,
    WorkspaceMessageSearchHitDto, WorkspaceMessageSearchResponse,
};

// ---------------------------------------------------------------------------
// settings — 설정 표면 (B4.2)
//
// Contract sources: `clients/web/src/features/settings/api.ts` (the interfaces
// the panel decodes) checked against the Swift routes each one transcribes.
//
// One rule runs through every DTO below and is worth stating once: **no field
// here can hold a provider credential.** The provider bearer is write-only —
// accepted in a PUT body, never echoed — and the only thing that comes back is a
// masked 4-character tail plus a boolean (ADR-0004 Rules #1-#2).
// ---------------------------------------------------------------------------

/// `GET|PUT|DELETE /v1/provider/link` response (Swift `ProviderLinkResponse`,
/// `ProviderLinkRoutes.swift:427-441`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLinkResponse {
    pub schema: &'static str,
    /// A usable row exists in this instance's database (as opposed to the env
    /// fallback being in force).
    pub configured: bool,
    /// `database` | `environment` — which tier won the ADR-0004 증보 1
    /// precedence.
    pub source: String,
    pub mode: String,
    pub base_url: String,
    pub endpoint_label: String,
    pub bearer_configured: bool,
    /// Last 4 characters of the stored bearer. Absent unless `source=database`,
    /// and absent for any secret shorter than 8 characters.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    /// Last confirmed expiry, omitted for unknown dates and environment keys.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_expires_at_ms: Option<i64>,
    pub availability: String,
    pub key_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
    pub diagnostics: Vec<String>,
    /// `bearer` | `oauth-openai` | `anthropic-key` — what the vault holds
    /// (ADR-0147 결정 1, #2872). Absent when the env fallback is in force,
    /// because env has no vault.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_kind: Option<String>,
    /// #2872: the wire a key link speaks — `openai` (chat/completions) or
    /// `anthropic` (Messages). Absent for the env fallback and for an OAuth
    /// link, whose wire is fixed by ADR-0147.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<&'static str>,
    /// #2872: BYOK presets (OpenAI, Anthropic, xAI, OpenRouter) the form can
    /// offer. Starting points only — a preset is saved as an ordinary link.
    pub presets: &'static [momo_settings::ProviderPreset],
    /// ADR-0147 제약: the non-secret metadata that says whose subscription this
    /// link spends, and that the path is internal-only. Absent for a bearer link.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_meta: Option<ProviderLinkCredentialMeta>,
}

/// The "개인 계정 귀속·내부용" label ADR-0147 requires on every surface that shows
/// a subscription OAuth link. Carried as data — none of it is secret, and none of
/// it is a token.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLinkCredentialMeta {
    /// `personal-subscription`.
    pub attribution: String,
    /// `internal-only`.
    pub usage_scope: String,
    /// The operator's own words for whose account this is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    /// The sentence to render next to the link, so every surface says the same
    /// thing without re-typing it.
    pub notice: &'static str,
    /// Whether a live access token is currently held. `false` is normal for a
    /// freshly registered link — the worker mints one on the next turn.
    pub access_token_present: bool,
    /// Deadline of the held access token, when the provider reported one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_token_expires_at_ms: Option<i64>,
}

/// Closed-world `PUT /v1/provider/link` body (Swift `PutProviderLinkRequest`
/// :494-520). `deny_unknown_fields` is the ADR-0004 Rules #1-#2 enforcement
/// point: no raw-provider-key field can be introduced through this API by a
/// client that simply sends one.
///
/// **ADR-0147 (Accepted) adds exactly one field to that closed world**:
/// [`oauth`](PutProviderLinkRequest::oauth). It is not a loophole in Rule #1 —
/// that rule forbids OAuth *columns*, and this body still lands in the same
/// AES-GCM sealed `bytea` the bearer already used, with no schema change. What it
/// buys is that an operator registers a grant through a typed field instead of
/// pasting a JSON document into a text box labelled "bearer".
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutProviderLinkRequest {
    pub base_url: String,
    /// Write-only. Never read back by any surface. Required unless `oauth` is
    /// supplied — a link carries exactly one credential.
    #[serde(default)]
    pub bearer: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    /// ADR-0147: a ChatGPT subscription OAuth grant, produced by the operator's
    /// own local login (결정 3 — momo relays no browser flow).
    #[serde(default)]
    pub oauth: Option<PutProviderOAuthRequest>,
    /// #2872: `openai` (default — every client that predates the field) or
    /// `anthropic`. Only meaningful with `bearer`: an Anthropic console key is
    /// sealed as the `anthropic-key` kind, which selects the Messages wire.
    #[serde(default)]
    pub format: Option<String>,
    /// #7759 (ADR-0228 D4): optional optimistic-concurrency revision guard
    /// (`updatedAtMs` of the row being replaced). Checked under `FOR UPDATE`
    /// inside the worker seal door so a stale update or late replacement after
    /// revocation fails with `409 Conflict`.
    #[serde(default)]
    pub expected_updated_at_ms: Option<i64>,
}

/// The OAuth half of a `PUT /v1/provider/link`.
///
/// Field names mirror the Codex CLI's `auth.json` `tokens` object so an operator
/// copies across without translating: `refreshToken`, `accessToken`,
/// `accountId`. `id_token` is deliberately **not** accepted — it is a login-flow
/// identity assertion, not a call credential, and storing it would widen the
/// secret surface for nothing.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutProviderOAuthRequest {
    /// The grant. Write-only, and the only required field.
    pub refresh_token: String,
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub expires_at_ms: Option<i64>,
    #[serde(default)]
    pub account_id: Option<String>,
    /// Whose subscription this is, for the ADR-0147 attribution label.
    #[serde(default)]
    pub account_label: Option<String>,
    /// The OAuth client the operator's local login used.
    #[serde(default)]
    pub client_id: Option<String>,
    /// Token endpoint override; OpenAI's is the default.
    #[serde(default)]
    pub token_endpoint: Option<String>,
}

/// One hop of the cascade as projected to the operator (Swift
/// `ProviderChainEntryDTO`, `ProviderLinkChainRoutes.swift:353-367`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderChainEntryDto {
    /// 0 is the `provider_link` singleton; fallback hops start at 1.
    pub position: i32,
    /// `provider_link` | `environment` | `chain`.
    pub source: String,
    pub mode: String,
    pub base_url: String,
    pub endpoint_label: String,
    pub enabled: bool,
    pub bearer_configured: bool,
    /// The row exists but its ciphertext will not open with the configured
    /// master key. It stays visible so a replace-all PUT cannot erase it.
    pub bearer_unavailable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    /// Last confirmed expiry, omitted for unknown dates and environment keys.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_expires_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
}

/// `GET|PUT|DELETE /v1/provider/link/chain` response (Swift
/// `ProviderChainResponse` :341-349).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderChainResponse {
    pub schema: &'static str,
    /// The whole cascade in attempt order, position 0 first.
    pub entries: Vec<ProviderChainEntryDto>,
    /// Configured fallback hops — everything beyond position 0.
    pub fallback_count: usize,
    /// Hops a real turn would attempt (enabled AND usable), **position 0
    /// included**. Two live fallbacks behind a live head answer 3, not 2.
    pub attemptable_count: usize,
}

/// Closed-world `PUT /v1/provider/link/chain` body (Swift
/// `PutProviderChainRequest` :385-454).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutProviderChainRequest {
    pub entries: Vec<PutProviderChainEntry>,
    /// #7759 (ADR-0228 D4): optional optimistic-concurrency revision guard
    /// (max `updatedAtMs` across existing chain hops). Checked under
    /// `FOR UPDATE` inside the worker seal door so a stale update or late
    /// replacement after revocation fails with `409 Conflict`.
    #[serde(default)]
    pub expected_updated_at_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutProviderChainEntry {
    pub position: i32,
    pub base_url: String,
    /// Write-only, and **optional**: absent means "keep the bearer already
    /// stored at this position", so an operator can reorder or park a hop
    /// without re-typing a secret the API can never show them again.
    #[serde(default)]
    pub bearer: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// `POST /v1/provider/link/test` per-hop probe result (Swift
/// `ProviderChainProbeDTO`, `ProviderLinkRoutes.swift:480-489`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderChainProbeDto {
    pub position: i32,
    pub source: String,
    pub mode: String,
    pub endpoint_label: String,
    pub enabled: bool,
    pub ok: bool,
    /// Machine label, not user copy — the client maps it
    /// (`features/settings/chainModel.ts:probeReasonCopy`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// `ok` | `fall_over` | `propagate` | `skipped`.
    pub disposition: String,
    /// #2960: present exactly when this hop was dialled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProviderProbeDetailDto>,
}

// ---------------------------------------------------------------------------
// provider default AI (#3009)
// ---------------------------------------------------------------------------

/// `GET|PUT /v1/provider/default-ai` response — the AI each team role runs on.
/// A role nobody picked one for (or whose pick was cleared) says what answers for
/// it instead, marked `isDefault` (#8097). `null` = nothing does: no team key.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefaultAiResponse {
    pub schema: &'static str,
    pub team_agent: Option<ProviderDefaultAiRowDto>,
    pub summary: Option<ProviderDefaultAiRowDto>,
    pub guardrail: ProviderDefaultAiGuardrailDto,
}

/// One team row: a link reference and a model id, nothing else.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefaultAiRowDto {
    /// Always `team_link`.
    pub source: &'static str,
    /// Cascade position: 0 = the provider link, >= 1 = a chain hop.
    pub link_position: i32,
    /// The redacted endpoint label the position had when it was chosen; the one
    /// it has now when it is the team key nobody had to choose.
    pub endpoint_label: String,
    /// False when the position no longer exists or now has a different
    /// endpoint (the chain was edited after this row was saved).
    pub link_resolved: bool,
    /// `null` = the link's own default model.
    pub model_id: Option<String>,
    /// Nobody picked this: it is what the role runs on until somebody does
    /// (#8097). Left out of a picked row.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_default: bool,
    /// Who picked the row and when; both `null` on a default.
    pub updated_by: Option<String>,
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefaultAiGuardrailDto {
    /// `off` until the decision-model ADR is Accepted (AI 계정 Q6).
    pub mode: &'static str,
    /// False: the guardrail row cannot be turned on on this server yet.
    pub available: bool,
}

/// `PUT /v1/provider/default-ai` body. Each row is a patch: omitted = keep,
/// `null` = clear, object = replace that row. Unknown fields are refused so a
/// path, token or profile field cannot ride along.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutProviderDefaultAiRequest {
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub team_agent: OptionalPatch<ProviderDefaultAiRowInput>,
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub summary: OptionalPatch<ProviderDefaultAiRowInput>,
    #[serde(default)]
    pub guardrail: Option<ProviderDefaultAiGuardrailInput>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderDefaultAiRowInput {
    /// Must be `team_link`; anything else (a personal subscription, a profile)
    /// is a 400.
    pub source: String,
    pub link_position: i32,
    #[serde(default)]
    pub model_id: Option<String>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderDefaultAiGuardrailInput {
    pub mode: String,
}

/// What one live probe saw (#2960). Every number is one the provider stated —
/// a list length, a rate-limit header, OpenRouter's key record — and nothing
/// here is text the provider sent.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbeDetailDto {
    /// `ok` | `rejected` | `unreachable` | `rate_limited` | `no_credit` | `unknown`.
    pub outcome: &'static str,
    /// `models` (`GET {base}/models`) | `key` (OpenRouter `GET {base}/key`).
    pub method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub latency_ms: u64,
    /// Omitted when the list was paginated (a first page is not a count).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_count: Option<u64>,
    /// #3009 — the model ids the list body named (`data[].id`), each passed
    /// through `momo_settings::sanitized_model_id`, deduplicated, at most
    /// `MAX_PROBE_MODEL_IDS`. Omitted when the method has no model list
    /// (OpenRouter `/key`) or the body was not read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_ids: Option<Vec<String>>,
    /// True when the provider named more ids than `modelIds` carries: the list
    /// said it is paginated, or it passed the cap. Ids the sanitizer dropped do
    /// not count as truncation.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub model_ids_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit: Option<ProviderRateLimitDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credit: Option<ProviderKeyCreditDto>,
    /// #3886 — OpenRouter `GET /credits` (account-wide), present only when the
    /// key is a management key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_credit: Option<ProviderAccountCreditDto>,
    /// #3886 — true when `/credits` refused the key (an ordinary key): the
    /// account balance is not readable with it, and none is shown.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub account_credit_needs_management_key: bool,
    pub probed_at_ms: i64,
    /// True when this is the link's last report reused inside the throttle
    /// window rather than a new call.
    pub cached: bool,
}

/// Rate-limit headers, as numbers, with the header family they came from.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRateLimitDto {
    /// `x-ratelimit` | `anthropic-ratelimit`.
    pub source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requests_limit: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requests_remaining: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_limit: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_remaining: Option<u64>,
}

/// OpenRouter `GET /key` → `data.limit` / `limit_remaining` / `usage` (credits).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyCreditDto {
    pub limit: Option<f64>,
    pub limit_remaining: Option<f64>,
    pub usage: Option<f64>,
    /// #3886 — `data.usage_monthly`: this key's spend this UTC month.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_monthly: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_free_tier: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_reset: Option<momo_settings::model_vault_probe::KeyLimitReset>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

/// OpenRouter `GET /credits` → `data.total_credits` / `data.total_usage` (USD).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAccountCreditDto {
    pub total_credits: f64,
    pub total_usage: f64,
}

/// `POST /v1/provider/link/test` response (Swift `ProviderLinkTestResponse`
/// :447-459). The first seven fields describe **position 0** and keep their
/// exact MOMO-572 meaning; `cascadeOk`/`entries` are the ADR-0135 D1 extension.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLinkTestResponse {
    pub schema: &'static str,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub source: String,
    pub mode: String,
    pub endpoint_label: String,
    pub checked_at_ms: i64,
    pub cascade_ok: bool,
    pub entries: Vec<ProviderChainProbeDto>,
}

/// `GET /v1/provider/effort-table` (Swift `ProviderEffortTableResponse`,
/// `ProviderEffortTableRoutes.swift:192-197`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEffortTableResponse {
    pub schema: &'static str,
    /// The canonical superset, ascending.
    pub levels: Vec<&'static str>,
    pub fallback: ProviderEffortFallbackDto,
    pub providers: Vec<ProviderEffortProviderDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEffortFallbackDto {
    pub efforts: Vec<&'static str>,
    pub default_effort: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEffortProviderDto {
    pub provider: &'static str,
    pub models: Vec<ProviderEffortModelDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEffortModelDto {
    pub model: &'static str,
    pub efforts: Vec<&'static str>,
    pub default_effort: &'static str,
}

/// One provider quota gauge (Swift `ProviderQuotaSnapshotDTO`,
/// `ProviderQuotaSnapshotRoutes.swift:487-513`).
///
/// `resetsAt` is contractually `string | null`, so unlike every other optional in
/// this file it is **emitted as null** rather than omitted — Swift hand-writes
/// `encode` for exactly that reason.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuotaSnapshotDto {
    pub provider_ref: String,
    /// ADR-0135's wire name; the column is `quota_window` (reserved keyword).
    pub window: String,
    /// 0..1 **remaining**, never consumed.
    pub remaining_ratio: f64,
    pub resets_at: Option<String>,
    pub probed_at: String,
    pub ingested_at: String,
    /// Computed on the server clock, never derivable by the client from
    /// `probedAt` (the two clocks are the adapter's and a browser's).
    pub age_seconds: i64,
}

/// `GET /v1/provider/quota-snapshots` (Swift
/// `ProviderQuotaSnapshotListResponse` :522-526).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuotaSnapshotListResponse {
    pub schema: &'static str,
    pub observed_at: String,
    pub snapshots: Vec<ProviderQuotaSnapshotDto>,
}

/// Swift `WorkTierPolicyDTO` (`WorkTierPolicyRoutes.swift:11-18`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkTierPolicyDto {
    pub workspace_id: String,
    /// Absent on the workspace default row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_id: Option<String>,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_target: Option<String>,
    /// No member row exists and the workspace default is what is in force — so
    /// the panel says that instead of implying a saved override.
    pub inherited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

/// Swift `WorkTierPolicyResponse` (:20-22). The client unwraps
/// `res.workTierPolicy` and rejects a body without it
/// (`settings/api.ts:316-322`), so the envelope is contract.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkTierPolicyResponse {
    pub work_tier_policy: WorkTierPolicyDto,
}

/// Swift `PutWorkTierPolicyRequest` (:6-9).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutWorkTierPolicyRequest {
    pub mode: String,
    #[serde(default)]
    pub auto_target: Option<String>,
}

/// Swift `InviteCodeDTO`, as the settings panel decodes it
/// (`features/settings/api.ts:413-428`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteCodeDto {
    pub id: String,
    pub workspace_id: String,
    /// Last 6 characters of the code. The code itself is returned exactly once,
    /// by the create call, and never stored in plaintext.
    pub code_preview: String,
    pub role: String,
    pub max_uses: i32,
    pub used_count: i32,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revocation_reason: Option<String>,
    pub created_by: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// `GET /v1/workspaces/{ws}/invites` (Swift `InviteListResponse`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteListResponse {
    pub invites: Vec<InviteCodeDto>,
}

/// `POST /v1/workspaces/{ws}/invites` (Swift `CreateInviteResponse`) — the only
/// response in the API that ever carries a raw invite code.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInviteResponse {
    pub invite: InviteCodeDto,
    pub code: String,
    /// ADR-0243 D11 (#4253): `true` while `https://<server>/join?code=<code>` opens the invite page here. Absent
    /// otherwise, and the app sends the text it always sent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub join_page: Option<bool>,
    /// ADR-0243 D1 (#4253): the public address the operator set, which goes in front of the link. Absent when none is
    /// set; the app then uses the address it reaches this server at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_base_url: Option<String>,
}

/// Swift `CreateInviteRequest`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInviteRequest {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub max_uses: Option<i32>,
    #[serde(default)]
    pub expires_at_ms: Option<i64>,
    /// ADR-0243: the language and time zone the invite's card is written in. Both optional; nothing
    /// else a client sends is kept.
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub time_zone: Option<String>,
}

/// The optional body of `POST …/invites/{invite}/regenerate` (ADR-0243). Absent/empty is a card
/// that says neither: the old invite's is not carried over.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegenerateInviteRequest {
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub time_zone: Option<String>,
}

/// Swift `RevokeInviteRequest`. Absent/empty body is a revoke with no reason.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeInviteRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

/// Swift `RedeemInviteRequest`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemInviteRequest {
    pub code: String,
    #[serde(default)]
    pub email: Option<String>,
}

/// Swift `RedeemInviteResponse`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemInviteResponse {
    pub invite: InviteCodeDto,
    pub redemption_id: String,
}

/// One `invite_code_redemption` row. No raw code, no hash.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteRedemptionDto {
    pub id: String,
    pub member_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub redeemed_at_ms: i64,
}

/// `GET /v1/workspaces/{ws}/invites/{invite}` — redeem status for operators.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteStatusResponse {
    pub invite: InviteCodeDto,
    pub redemptions: Vec<InviteRedemptionDto>,
}

// ---------------------------------------------------------------------------
// public join (B4.3 — Swift `JoinRoutes` + `DTOs.swift:781-836`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct AiConsentTarget {
    pub key: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JoinConsents {
    pub locale: String,
    pub choices: Vec<JoinChoice>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JoinChoice {
    pub key: String,
    pub notice_version: i32,
    pub allowed: bool,
}

/// `POST /v1/join` request (Swift `JoinRequest`, `DTOs.swift:785-818`).
///
/// Swift hand-writes this decoder to accept two spellings of `displayName` and
/// three of `timeZone`, so the aliases below are contract, not convenience — an
/// onboarding form that posts `display_name` must not silently create a member
/// with an empty name.
///
/// Unlike the message DTOs this one is **not** `deny_unknown_fields`: Swift's
/// keyed container ignores unknown keys, and a public onboarding form is exactly
/// where a stray extra field is likeliest to appear. Rejecting one would break a
/// client the Swift server accepts.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinRequest {
    pub ai_consents: Option<JoinConsents>,
    pub code: String,
    pub email: String,
    /// Absent decodes to `""`, which the validator answers 400 for — the same
    /// path Swift takes (`?? ""` then `normalizedDisplayName`).
    #[serde(default, alias = "display_name")]
    pub display_name: String,
    #[serde(default)]
    pub handle: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default, alias = "time_zone", alias = "tz")]
    pub time_zone: Option<String>,
}

/// One channel the join put the new member into (Swift `JoinMembershipDTO`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinMembershipDto {
    pub id: String,
    pub channel_id: String,
    pub role: String,
}

/// `POST /v1/join` response (Swift `JoinResponse`, `DTOs.swift:826-836`).
///
/// It is a login response plus the redemption record: the client is signed in
/// when this returns, which is the point of the endpoint — an onboarding flow
/// that had to follow the join with a separate login would be two chances to
/// fail instead of one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinResponse {
    pub access_token: String,
    pub refresh_token: String,
    pub workspace_id: String,
    pub member: MemberDto,
    /// ADR-0110: the only authority for the realtime WebSocket address.
    pub realtime_web_socket_url: String,
    pub memberships: Vec<JoinMembershipDto>,
    pub invite: InviteCodeDto,
    pub redemption_id: String,
    /// `true` when this join created the account (201), `false` when an existing
    /// human rejoined (200).
    pub created_member: bool,
}

/// `PATCH /v1/workspaces/{ws}` body (ADR-0185 E1). `updatedAtMs` is the
/// optimistic-concurrency token `GET` already returns. Slug is not accepted.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameWorkspaceRequest {
    pub name: String,
    pub updated_at_ms: i64,
}

/// Swift `CreateWorkspaceRequest` (`WorkspaceRoutes.swift`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkspaceRequest {
    pub slug: String,
    pub name: String,
}

/// `POST /v1/workspaces` 201 body (Swift `CreateWorkspaceResponse` :246-251).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkspaceResponse {
    pub schema: &'static str,
    pub workspace_id: String,
    pub slug: String,
    pub name: String,
}

// ---------------------------------------------------------------------------
// agent creation + profile (B5.2)
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/agents` (Swift `CreateAgentRequest` :277-320).
///
/// `deny_unknown_fields` is the port of Swift's hand-written closed-world
/// decoder ("unknown create-agent field"), and it is a security property rather
/// than tidiness here: a caller trying to smuggle a credential in under an
/// invented key gets a 400 instead of having it ignored — and the keys that ARE
/// accepted are then walked by `reject_credential_shaped_fields`.
///
/// The wire spelling is **camelCase** with a snake_case alias on every
/// multi-word key: Swift's `CreateAgentRequest` decodes `displayName`/`baseUrl`,
/// and the alias keeps a curl/script caller that spells them the other way
/// working rather than answering "unknown field" for a body that is obviously
/// right. `deny_unknown_fields` still applies to everything else.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAgentRequest {
    #[serde(alias = "display_name")]
    pub display_name: String,
    pub handle: String,
    pub model: String,
    /// #3147: `"agent"` (default) or `"instance_default"` — follow the team's
    /// 기본 AI; `model` is then only the fallback.
    #[serde(default, alias = "model_source")]
    pub model_source: Option<String>,
    #[serde(alias = "base_url")]
    pub base_url: String,
    #[serde(default, alias = "system_prompt")]
    pub system_prompt: Option<String>,
    #[serde(default)]
    pub config: Option<Value>,
    #[serde(default, alias = "owner_human_id")]
    pub owner_human_id: Option<Uuid>,
    /// #6470: `"team"` (workspace admin only; default when omitted). `"personal"`
    /// is refused with 400 `personal_classification_requires_owner_only` because
    /// server agents created here are workspace-scoped.
    #[serde(default)]
    pub classification: Option<String>,
    #[serde(default)]
    pub profile: Option<AgentProfileInput>,
}

/// The optional initial profile on create (Swift `AgentProfileInput` :424-455).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentProfileInput {
    pub instructions: String,
    #[serde(default, alias = "model_pref")]
    pub model_pref: Option<String>,
    #[serde(default, alias = "effort_pref")]
    pub effort_pref: Option<String>,
    /// `None` when the body omits the key. On create that means
    /// `momo_agent::DEFAULT_ENABLED_TOOLS`; on a profile PUT it means `[]`
    /// (GC-8, #2949). An explicit list — `[]` included — is always taken as is.
    #[serde(default, alias = "enabled_tools")]
    pub enabled_tools: Option<Vec<String>>,
    #[serde(default)]
    pub triggers: Option<Value>,
    /// #3147: on a profile PUT, `"agent"` / `"instance_default"` sets where the
    /// agent's model comes from; absent leaves it unchanged. Ignored on create
    /// (the create body's own `modelSource` decides).
    #[serde(default, alias = "model_source")]
    pub model_source: Option<String>,
    /// ADR-0162 증보 5 W3 (#3851): on a profile PUT, sets
    /// `agent.thread_reply_wake`; absent leaves it unchanged. Ignored on create
    /// (a new agent starts with the column's default, on).
    #[serde(default, alias = "thread_reply_wake")]
    pub thread_reply_wake: Option<bool>,
    /// ADR-0200 증보 8 L10 (#6067): on a profile PUT, the agent's own reaction switch — one of
    /// `off` · `status` · `free`, or `null` to follow the workspace again; absent leaves it
    /// unchanged. Stored as sent (a value wider than the workspace's is kept and read narrowed).
    /// Ignored on create. Taken only from a person's full app session.
    #[serde(
        default,
        alias = "agent_reactions",
        deserialize_with = "present_or_null"
    )]
    pub agent_reactions: Option<Option<String>>,
    /// #8099 (ADR-0135 증보 2027-01-02 KR6): on a profile PUT, whether the agent answers on its chosen model only; absent
    /// leaves it unchanged. Ignored on create (a new agent starts with the column's default, off).
    #[serde(default, alias = "model_only")]
    pub model_only: Option<bool>,
}

/// A field that tells "absent" (`None`, via `#[serde(default)]`) from "explicitly null"
/// (`Some(None)`).
fn present_or_null<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

/// `POST /v1/workspaces/{ws}/subscription-agents/register` (#3392 AIH-2,
/// ADR-0193 증보 2026-10-03). Called by the desktop app right after a successful
/// 「Claude Code로 로그인」 / 「Codex로 로그인」.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterSubscriptionAgentRequest {
    /// `"claude_code"` or `"codex"`.
    pub harness: String,
    /// An opaque install id the app made (8-64 of `[A-Za-z0-9._-]`). Not a
    /// hardware id and not a secret. With the caller and `harness` it is the
    /// idempotency key.
    pub device_id: String,
    /// What the person calls this Mac; used only to build a default name when the
    /// caller already has an agent for this harness on another Mac.
    #[serde(default)]
    pub device_label: Option<String>,
    /// Optional edits made before creating (owner decision 2026-10-03). A given
    /// `handle` is taken as is and refused with 409 when it exists; defaults get
    /// `-2`, `-3`, ... on collision.
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub handle: Option<String>,
}

// No `Debug`: this carries the one-time connection value, and a stray `{:?}` in a
// log line must not be able to print it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterSubscriptionAgentResponse {
    pub agent: AgentMemberDto,
    pub connection: HostedAgentConnectionDto,
    /// `true` when this (caller, harness, device) already had an agent.
    pub reused: bool,
    /// The one-time connection value the app passes to the official CLI. Present
    /// when a fresh value was minted; absent when the existing connection is
    /// already active. Returned once; PostgreSQL stores only its sha256.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_credential: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_expires_at_ms: Option<i64>,
}

/// The roster's read value for a personal agent (#3591, ADR-0198 증보 1 D7).
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAgentDto {
    /// 「<소유자 이름>의 개인 에이전트」 — ready to draw next to the member.
    pub label: String,
    pub owner_id: String,
    pub owner_display_name: String,
    /// `claude_code` | `codex`.
    pub harness: String,
    /// Switched on (`member.status = active`). Off keeps the member and every
    /// past message; it cannot be called.
    pub enabled: bool,
    /// Whether `@` autocomplete offers it to the viewer: the owner, while on.
    /// A teammate sees `false` and never gets it as a candidate (결재 2).
    pub mentionable: bool,
}

/// `POST /v1/workspaces/{ws}/personal-agents` (#3591): turn the caller's
/// connected harness on as a personal agent.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnablePersonalAgentRequest {
    /// `"claude_code"` or `"codex"`.
    pub harness: String,
    /// The alias (= the member handle), unique in the workspace. Optional only
    /// when `agentMemberId` converts an existing agent (it keeps its handle) or
    /// when turning an agent the caller switched off back on.
    #[serde(default)]
    pub alias: Option<String>,
    /// Optional display name; defaults to the alias.
    #[serde(default)]
    pub display_name: Option<String>,
    /// #3567: convert the caller's own existing `owner_only` subscription agent
    /// of the same harness in place (same member id, handle and history).
    #[serde(default)]
    pub agent_member_id: Option<Uuid>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAgentSummaryDto {
    pub id: String,
    pub handle: String,
    pub display_name: String,
    pub harness: String,
    pub enabled: bool,
    pub label: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnablePersonalAgentResponse {
    pub agent: PersonalAgentSummaryDto,
    /// `true` when the call changed nothing (already on) or switched an existing
    /// agent back on; `false` when a member was created or converted.
    pub reused: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisablePersonalAgentResponse {
    pub agent: PersonalAgentSummaryDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAgentListResponse {
    pub agents: Vec<PersonalAgentSummaryDto>,
}

/// The owner of a subscription agent (#3392). Name and id only.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnerDto {
    pub id: String,
    pub display_name: String,
}

impl RosterMemberDto {
    /// #3591: the personal-agent read value for `viewer`. Only the owner gets
    /// `mentionable`, and only while the agent is on (결재 2: a teammate sees the
    /// agent and its label, but autocomplete never offers it to them).
    pub fn apply_personal_facts(&mut self, facts: &momo_agent::AgentReadFacts, viewer: Uuid) {
        let (Some(personal), Some((owner_id, owner_name))) = (&facts.personal, &facts.owner) else {
            return;
        };
        self.personal_agent = Some(PersonalAgentDto {
            label: momo_agent::personal_agent_label(owner_name),
            owner_id: owner_id.to_string(),
            owner_display_name: owner_name.clone(),
            harness: personal.harness.as_str().to_string(),
            enabled: personal.enabled,
            mentionable: personal.enabled && *owner_id == viewer,
        });
    }

    /// Stamp the AIH-2 read contract onto an agent row.
    pub fn apply_read_facts(
        &mut self,
        facts: &momo_agent::AgentReadFacts,
        claude_subscription_agents_enabled: bool,
    ) {
        self.brain_unavailable_reason = facts
            .unavailable_reason(claude_subscription_agents_enabled)
            .map(str::to_string);
        self.brain = Some(facts.brain.as_str().to_string());
        self.callable_by = Some(facts.callable_by.to_string());
        self.owner = facts.owner.as_ref().map(|(id, name)| AgentOwnerDto {
            id: id.to_string(),
            display_name: name.clone(),
        });
        self.host_online = facts.host_online;
        self.subscription_retired = facts.subscription_retired.then_some(true);
        self.classification = facts.axes.classification.map(|c| c.as_str().to_string());
        self.classification_status = Some(facts.axes.classification_status.as_str().to_string());
        self.execution_place = Some(facts.axes.execution_place.as_str().to_string());
        self.auth_location = Some(facts.axes.auth_location.as_str().to_string());
    }
}

impl HostedAgentConnectionDto {
    /// Same contract on the hosted-connection list the hub's agent table reads.
    pub fn apply_read_facts(
        &mut self,
        facts: &momo_agent::AgentReadFacts,
        claude_subscription_agents_enabled: bool,
    ) {
        self.brain_unavailable_reason = facts
            .unavailable_reason(claude_subscription_agents_enabled)
            .map(str::to_string);
        self.brain = Some(facts.brain.as_str().to_string());
        self.callable_by = Some(facts.callable_by.to_string());
        self.owner = facts.owner.as_ref().map(|(id, name)| AgentOwnerDto {
            id: id.to_string(),
            display_name: name.clone(),
        });
        self.host_online = facts.host_online;
        self.subscription_retired = facts.subscription_retired.then_some(true);
        self.classification = facts.axes.classification.map(|c| c.as_str().to_string());
        self.classification_status = Some(facts.axes.classification_status.as_str().to_string());
        self.execution_place = Some(facts.axes.execution_place.as_str().to_string());
        self.auth_location = Some(facts.axes.auth_location.as_str().to_string());
    }
}

/// Swift `AgentMemberDTO` (:339-343).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemberDto {
    pub id: String,
    pub handle: String,
    pub display_name: String,
}

/// `POST /v1/workspaces/{ws}/personal-keys` (#3396, ADR-0147 증보 2026-10-03).
/// `apiKey` is write-only: no response, audit row or log ever carries it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IssuePersonalKeyRequest {
    pub owner_member_id: Uuid,
    pub api_key: String,
    #[serde(default)]
    pub format: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub label: Option<String>,
    /// #7759 (ADR-0228 D4): optional active personal key id to atomically
    /// replace in one transaction. Checked under `FOR UPDATE` inside the worker
    /// seal door so a late replacement after revocation fails with `409
    /// personal_key_revoked` and writes 0 rows.
    #[serde(default)]
    pub replace_link_id: Option<Uuid>,
}

// The key must not survive a `{:?}` in a log line.
impl std::fmt::Debug for IssuePersonalKeyRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IssuePersonalKeyRequest")
            .field("owner_member_id", &self.owner_member_id)
            .field("api_key", &"<redacted>")
            .finish_non_exhaustive()
    }
}

/// `POST /v1/workspaces/{ws}/personal-keys/{key}/agent`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreatePersonalKeyAgentRequest {
    pub display_name: String,
    pub handle: String,
    pub model: String,
    #[serde(default)]
    pub system_prompt: Option<String>,
}

/// One issued key. Nothing here can reproduce or identify the key itself.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalKeyDto {
    pub id: String,
    pub owner_member_id: String,
    pub format: String,
    pub endpoint_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// `active` | `revoked`.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issued_by: Option<String>,
    pub issued_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct PersonalKeyListResponse {
    pub keys: Vec<PersonalKeyDto>,
}

/// Swift `CreateAgentResponse` (:345-347).
#[derive(Debug, Serialize)]
pub struct CreateAgentResponse {
    pub agent: AgentMemberDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateHostedAgentConnectionRequest {
    /// Only an explicit Dots selection on the OAuth path.
    pub product: Option<String>,
    pub display_name: String,
    pub handle: String,
    #[serde(default = "default_static_bearer")]
    pub auth_mode: String,
    /// ADR-0193 D4 (#2815). `"owner_only"` joins through the subscription path:
    /// the agent is the caller's own and only the caller may invoke it. Absent
    /// or `"workspace"` is the existing team agent. Refused (409) while the
    /// operator's `MOMO_SUBSCRIPTION_AGENTS_ENABLED` switch is off.
    #[serde(default)]
    pub invocation_scope: Option<String>,
    /// Required with `invocationScope: "owner_only"`, refused without it:
    /// `"claude_code"` or `"codex"` — which official CLI the owner runs.
    #[serde(default)]
    pub subscription_harness: Option<String>,
    /// #6470: `"personal"` (only with `invocationScope: "owner_only"`) or
    /// `"team"` (only with workspace scope; default when omitted). Mismatched
    /// combinations are refused with 400 closed codes.
    #[serde(default)]
    pub classification: Option<String>,
}

fn default_static_bearer() -> String {
    "static_bearer".to_string()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedAgentConnectionDto {
    pub id: String,
    pub agent_member_id: String,
    pub status: String,
    pub auth_mode: String,
    pub audience: String,
    pub approved_channel_ids: Vec<String>,
    pub approved_scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_credential_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// ADR-0162 증보 11 OA1 — the consent deadline of a waiting `oauth`
    /// connection (`authMode: "oauth"` + `status: "pairing_pending"`). Omitted on
    /// every other row, so a static connection reads byte-identical to before.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_expires_at_ms: Option<i64>,
    /// ADR-0162 증보 18 — the newest agent invite of a connection an invite made. List and get;
    /// omitted on every other connection.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_id: Option<String>,
    /// ADR-0171. Omitted when no doorbell is registered so a flag-off GET is
    /// byte-identical to the pre-doorbell response.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doorbell_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doorbell_secret_masked: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doorbell_last_fired_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doorbell_last_status: Option<String>,
    /// ADR-0193 D4 (#2815) — `"workspace"` or `"owner_only"`. Reported by
    /// create, list and get; omitted by the lifecycle transitions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invocation_scope: Option<String>,
    /// `"claude_code"` / `"codex"` on an `owner_only` agent; omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_harness: Option<String>,

    /// #3392 AIH-2 (ADR-0193 증보 2026-10-03) — where this agent's thinking comes
    /// from: `subscription` | `team_key` | `external` | `instance_default`.
    /// Agents only; derived from existing columns, never stored.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brain: Option<String>,
    /// `owner_only` | `everyone` — who the server will deliver a call from.
    /// Agents only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callable_by: Option<String>,
    /// The person whose subscription this is. **Subscription agents only**.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<AgentOwnerDto>,
    /// Heuristic, not presence: the agent's active credential reached the Agent
    /// Port within the last 10 minutes. Present only for agents that dial in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_online: Option<bool>,
    /// #3397 결재 (ADR-0193 증보 2026-10-03). Present only when this agent's brain
    /// cannot be used on this server: `claude_subscription_agent_paused` = a
    /// Claude subscription agent on an instance that has not opted in. Reports
    /// status; it blocks nothing by itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brain_unavailable_reason: Option<String>,
    /// #3567 (ADR-0198 증보 1 D2): `true` only on a 「이전 구독 에이전트」 — an
    /// entry the retirement tool switched off. The member is suspended and keeps
    /// every past message; a client draws the marker instead of hiding the
    /// author. Absent otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_retired: Option<bool>,
    /// #6470 (ADR-0229 D1-2 · ADR-0198 증보 3 D8): `personal` | `team` (absent while pending).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification: Option<String>,
    /// #6470 (ADR-0198 증보 3 D8): `classified` | `pending`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification_status: Option<String>,
    /// #6470 (ADR-0228 D1): `local_machine` | `same_server` | `shared_runner` | `dedicated_runner` | `external_connection`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_place: Option<String>,
    /// #6470 (ADR-0228 D1): `local_device` | `hermes` | `server_vault` | `external_provider`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_location: Option<String>,
    /// ADR-0200 D4 (#3742) — is the agent alive right now, from server facts. List and
    /// get only. Unlike `status` (a token was proved once), this ages.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub liveness: Option<HostedLivenessDto>,
}

/// openapi `HostedAgentLiveness` — the admin's full view of one connection.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedLivenessDto {
    /// inactive, error, woken_not_collected, work_waiting, responsive, alive_idle, quiet,
    /// unresponsive.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_signal_at_ms: Option<i64>,
    /// The newest inbox read, claim or run event: the agent took (or looked for) work.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_work_signal_at_ms: Option<i64>,
    /// The newest `oort_ping`: a runtime is up. Says nothing about taking work.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ping_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ping_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tool_error_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tool_error_code: Option<String>,
    /// At least one queued run the agent could claim right now.
    pub work_waiting: bool,
    /// When the oldest such run was queued.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_waiting_at_ms: Option<i64>,
    /// ADR-0200 증보 6 (#4621): how often this agent comes to the Agent Port.
    pub cadence: AgentCadenceDto,
    /// ADR-0162 증보 22 WK9 (#8092): only for a connection that something wakes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake: Option<HostedAgentWakeDto>,
}

/// openapi `AgentLiveness` — what any member who shares a channel with the agent may
/// see: the label and when it last spoke. No error codes, no doorbell, no ping detail.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLivenessDto {
    pub agent_member_id: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_signal_at_ms: Option<i64>,
    /// ADR-0200 증보 6 (#4621): how often this agent comes to the Agent Port, so a screen
    /// can say "다음 확인 때 가져가요" instead of "연결이 꺼져 있을 수 있어요".
    pub cadence: AgentCadenceDto,
    /// ADR-0162 증보 22 WK9 (#8092): only for a connection that something wakes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake: Option<AgentWakeDto>,
}

/// openapi `AgentWake` (ADR-0162 증보 22 WK9, #8092) — what is said of an agent that comes when it is called.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentWakeDto {
    /// `ready` | `quiet` | `ended`.
    pub state: &'static str,
    /// `look` (its own script looks at an address) | `signal` (oort sends it one).
    pub by: &'static str,
    /// The signals stopped by themselves. `true` or absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
}

/// openapi `HostedAgentWake` — the same, and what only whoever manages the connection is told.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostedAgentWakeDto {
    #[serde(flatten)]
    pub wake: AgentWakeDto,
    /// When its script last looked. Absent for `signal`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_look_at_ms: Option<i64>,
    /// The script went on looking after the agent answered the first check. Absent for `signal`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<bool>,
}

/// openapi `AgentCadence` (ADR-0200 증보 6, #4621) — derived by the server from the agent's
/// admitted Agent Port calls; a client draws it and estimates nothing.
///
/// `routine` carries all three of `typicalMinutes`, `expectedCheckAtMs` and `late`; `realtime`
/// and `unknown` carry none of them. No row, no call time and no count leaves the server.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCadenceDto {
    /// `realtime` | `routine` | `unknown`.
    pub kind: String,
    /// The usual gap between the agent's wakes, in whole minutes (at least 1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_minutes: Option<i64>,
    /// When a request that is still waiting stops being explained by the beat: the newest
    /// wake's start plus two usual gaps. A deadline, not a forecast; it may already be past.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_check_at_ms: Option<i64>,
    /// No call for more than three usual gaps: the beat is broken.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub late: Option<bool>,
}

impl From<&momo_agent::Cadence> for AgentCadenceDto {
    fn from(cadence: &momo_agent::Cadence) -> Self {
        let routine = cadence.kind == momo_agent::CadenceKind::Routine;
        AgentCadenceDto {
            kind: cadence.kind.as_wire().to_string(),
            typical_minutes: cadence.typical_minutes,
            expected_check_at_ms: cadence.expected_check_at.map(|at| at.timestamp_millis()),
            late: routine.then_some(cadence.late),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterHostedDoorbellRequest {
    pub url: String,
    pub secret: String,
}

/// openapi `HostedDoorbellRingResponse` — the ring was requested, not delivered: the
/// sender fires it on its next drain.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedDoorbellRingResponse {
    pub requested_at_ms: i64,
    pub next_allowed_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedDoorbellResponse {
    pub connection_id: String,
    pub url: String,
    pub secret_masked: String,
    pub registered_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_fired_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
    /// Only in the answer of a registration (ADR-0171 증보, #8092): how the ring that tries it went.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ring: Option<HostedDoorbellFirstRingDto>,
}

/// openapi `HostedDoorbellFirstRing` — the doorbell was registered, and was rung once. Whatever this says, it is registered.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostedDoorbellFirstRingDto {
    /// `delivered` | `failed` | `pending` (not known yet; the connection's `doorbellLastStatus` will say) | `limited` (not rung:
    /// this connection was rung too lately).
    pub result: &'static str,
    /// With `delivered` and `failed`: `ok_200`, `http_401`, `timeout`, … as `doorbellLastStatus` has it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// With `limited`: when the next ring may be asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_allowed_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateHostedAgentConnectionResponse {
    pub connection: HostedAgentConnectionDto,
    /// Returned once. PostgreSQL stores only sha256(pairingCredential).
    pub pairing_credential: String,
    pub pairing_expires_at_ms: i64,
}

/// ADR-0162 증보 11 OA1 — a waiting `oauth` connection. No credential of any
/// kind: the connection is completed by the resource owner's consent and the
/// client's code exchange, never by a value carried in this response.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateHostedOauthAgentConnectionResponse {
    pub connection: HostedAgentConnectionDto,
    /// The consent deadline; past it the connection is `expired`.
    pub authorization_expires_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedAgentConnectionResponse {
    pub connection: HostedAgentConnectionDto,
    /// HAP-E6 cleanup manifest. Empty until a disconnect starts, so an
    /// unstarted connection answers with the same shape rather than a
    /// different one.
    pub cleanup_artifacts: Vec<HostedCleanupArtifactDto>,
}

#[derive(Debug, Serialize)]
pub struct HostedAgentConnectionListResponse {
    pub connections: Vec<HostedAgentConnectionDto>,
    /// ADR-0162 증보 11 OA1 · P2 — `true` when this server's OAuth arm is open
    /// (switch on, issuer and consent surface set, at least one registered
    /// client). Omitted while it is closed, and always omitted for a caller who
    /// is not a workspace owner/admin (#6651: a member's list carries only their
    /// own personal connections).
    #[serde(rename = "oauthAvailable", skip_serializing_if = "Option::is_none")]
    pub oauth_available: Option<bool>,
}

/// One provider artifact a disconnect must account for (ADR-0162 HAP-E6).
///
/// There is deliberately no provider credential, chat content or file path in
/// this projection: `externalRef` is a bounded operator-chosen label and
/// `evidence` is the operator's own sentence about what they did.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedCleanupArtifactDto {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_ref: Option<String>,
    pub expected_action: String,
    pub current_status: String,
    pub disposition: String,
    pub resolved: bool,
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acknowledged_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acknowledged_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostedCleanupArtifactSeedDto {
    pub kind: String,
    pub external_ref: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisconnectHostedAgentConnectionRequest {
    /// Extra named provider items to track beside the seeded per-kind rows.
    #[serde(default)]
    pub artifacts: Vec<HostedCleanupArtifactSeedDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectHostedAgentConnectionResponse {
    pub connection: HostedAgentConnectionDto,
    pub cleanup_artifacts: Vec<HostedCleanupArtifactDto>,
    pub remaining_required: i64,
    /// False when the disconnect had already started: the same answer, and
    /// nothing written a second time.
    pub started_now: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcknowledgeHostedCleanupArtifactRequest {
    /// `unknown` | `present` | `inactive` | `absent`. An `inactive` routine is
    /// an observation and never a cleanup.
    pub current_status: String,
    /// `delete` | `preserve` | `revoke`. Omitted records only the observation.
    #[serde(default)]
    pub disposition: Option<String>,
    #[serde(default)]
    pub evidence: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcknowledgeHostedCleanupArtifactResponse {
    pub artifact: HostedCleanupArtifactDto,
    pub remaining_required: i64,
    pub changed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteHostedAgentDisconnectResponse {
    pub connection: HostedAgentConnectionDto,
    pub cleanup_artifacts: Vec<HostedCleanupArtifactDto>,
    /// False for an idempotent replay of a transition that already happened.
    pub disconnected_now: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmHostedAgentConnectionRequest {
    pub agent_member_id: Uuid,
    pub audience: String,
    pub approved_channel_ids: Vec<Uuid>,
    pub approved_scopes: Vec<String>,
    pub auth_mode: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmHostedAgentConnectionResponse {
    pub connection: HostedAgentConnectionDto,
    pub credential_id: String,
    /// Returned once. PostgreSQL stores only sha256(credential).
    pub credential: String,
    pub token_type: &'static str,
}

/// ADR-0162 증보 1 / HAP-E7 — what the resource owner is asked to approve.
///
/// Every field is either server-derived or already validated against the
/// registered client. `clientId` and `redirectUri` are shown because the human
/// is being asked to trust them; neither is client-declared metadata, both come
/// from the operator's allowlist.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedOauthConsentPreviewResponse {
    pub client_id: String,
    pub redirect_uri: String,
    /// The canonical Agent Port resource this delegation is bound to.
    pub resource: String,
    pub issuer: String,
    pub requested_scopes: Vec<String>,
    pub expires_at_ms: i64,
    /// ADR-0162 증보 23 AS1: once this is approved, the workspace's signals are on. The switch is the
    /// whole workspace's, not this client's: calling any agent whose host signed in and subscribed tells
    /// that host. Also `true` where an admin had turned it on before; `false` where the workspace switch
    /// or the server's own stays off whatever is decided here.
    pub turns_on_signals: bool,
    /// ADR-0162 증보 23 AS1: how many other sign-in connections those signals reach, the ones attached
    /// already. `0` where `turnsOnSignals` is `false`, and for a caller who is no workspace admin.
    pub signals_reach_others: i64,
    /// ADR-0162 증보 29 (#8092): the signals stay off, and the caller is no workspace admin, who alone can turn them on.
    /// `false` where this server sends none.
    pub signals_need_admin: bool,
    /// The `pairing_pending` OAuth connections this request may be bound to.
    pub candidates: Vec<HostedOauthCandidateDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedOauthCandidateDto {
    pub connection_id: String,
    pub agent_member_id: String,
    pub agent_display_name: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedOauthDecisionRequest {
    /// The signed, server-minted authorization request envelope.
    pub request: String,
    pub connection_id: Uuid,
    #[serde(default)]
    pub approved_scopes: Vec<String>,
    #[serde(default)]
    pub approved_channel_ids: Vec<Uuid>,
}

/// The only thing a decision hands back is where the browser goes next.
///
/// It carries `code`/`state`/`iss` (approve) or `error`/`state`/`iss` (deny) and
/// nothing else — no access token, no refresh token, no PKCE verifier, no
/// connection secret.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedOauthDecisionResponse {
    pub redirect_to: String,
    pub connection_id: String,
    /// As the preview's `signalsNeedAdmin`, now that it is approved. `false` for a denial.
    pub signals_need_admin: bool,
}

/// Generic agent bearer metadata. There is deliberately no raw token, digest,
/// or envelope prefix in this reusable projection.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCredentialDto {
    pub id: String,
    pub agent_member_id: String,
    pub status: &'static str,
    pub scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAgentCredentialRequest {
    #[serde(default)]
    pub scopes: Option<Vec<String>>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub expires_at_ms: Option<i64>,
    #[serde(default)]
    pub rotation_grace_seconds: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAgentCredentialResponse {
    pub credential: AgentCredentialDto,
    /// Returned once; PostgreSQL stores only `sha256(token)`.
    pub token: String,
    pub token_type: &'static str,
    pub rotated_credential_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotation_grace_ends_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct AgentCredentialListResponse {
    pub credentials: Vec<AgentCredentialDto>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevokeAgentCredentialRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeAgentCredentialResponse {
    pub credential: AgentCredentialDto,
    pub revoked_now: bool,
    pub already_revoked: bool,
}

/// Swift `AgentProfileDTO` (:562-575).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProfileDto {
    pub agent_member_id: String,
    pub workspace_id: String,
    pub instructions: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_pref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort_pref: Option<String>,
    pub enabled_tools: Vec<String>,
    pub triggers: Value,
    pub paused: bool,
    /// #6651 (ADR-0229 D1-3 · R06): `true` when the active pause was imposed by
    /// a workspace administrator on a personal agent.
    pub paused_by_admin: bool,
    pub version: i32,
    pub updated_by: String,
    pub updated_at_ms: i64,
    /// #3147: `"agent"` or `"instance_default"`.
    pub model_source: &'static str,
    /// ADR-0162 증보 5 W3 (#3851): `agent.thread_reply_wake`.
    pub thread_reply_wake: bool,
    /// ADR-0200 증보 8 L10 (#6067): the agent's own reaction switch as stored — `"off"` ·
    /// `"status"` · `"free"`, or `null` = follows the workspace. Always present.
    pub agent_reactions: Option<String>,
    /// #8099: `true` = no other model answers in place of the chosen one.
    pub model_only: bool,
}

/// Swift `AgentProfileResponse` (:577-579).
#[derive(Debug, Serialize)]
pub struct AgentProfileResponse {
    pub profile: AgentProfileDto,
}

/// #6651 (ADR-0229 D1-3 · R04): narrow pause projection returned by
/// `PUT /v1/workspaces/{ws}/agents/{agent}/pause` when the caller does not
/// satisfy profile-edit authorization (a non-owner workspace administrator
/// stopping, lifting, or retrying a personal agent). Carries only identity and
/// pause state so owner-only fields (`instructions`, `modelPref`,
/// `effortPref`, `enabledTools`, `triggers`, `modelSource`, `threadReplyWake`,
/// `agentReactions`, `modelOnly`) are absent from the serialized JSON.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedAgentPauseProfileDto {
    pub agent_member_id: String,
    pub workspace_id: String,
    pub paused: bool,
    pub paused_by_admin: bool,
    pub version: i32,
}

/// Payload under `profile` for `PUT /v1/workspaces/{ws}/agents/{agent}/pause`.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum AgentPauseProfileDto {
    Full(Box<AgentProfileDto>),
    Redacted(RedactedAgentPauseProfileDto),
}

/// Response envelope for `PUT /v1/workspaces/{ws}/agents/{agent}/pause`.
#[derive(Debug, Serialize)]
pub struct AgentPauseResponse {
    pub profile: AgentPauseProfileDto,
}

/// `PUT …/agents/{agent}/pause` request (Swift `AgentPauseInput` :457-476).
///
/// One key, and closed-world for a reason that is not symmetry: pause is the
/// switch that stops an agent from acting, so a body that also carried
/// `instructions` must not half-apply. A caller that wants both sends both
/// requests and learns which one failed.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentPauseInput {
    pub paused: bool,
}

/// Swift `AllowedAgentModelsResponse` (:583-585) — the credential-free, agent-
/// specific projection of the effective model policy.
///
/// It deliberately does **not** carry `workspace.settings`: that JSON is an
/// extensible bag which may later hold keys not every member may read, while the
/// model list is exactly what a picker needs. The array is sorted so the wire
/// result is deterministic without changing the set semantics the gates enforce.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AllowedAgentModelsResponse {
    pub allowed_agent_models: Vec<String>,
}

// ---- APNs devices (ADR-0120 D4, batch P2) ----
//
// Parity: `server/Sources/MomoServer/Routes/DTOs.swift:930-1026`.

/// `POST /v1/workspaces/{ws}/devices` body.
///
/// **Deliberately lenient about unknown keys**, unlike most request DTOs in this
/// file. Swift's hand-written `init(from:)` (`DTOs.swift:960-985`) reads only the
/// keys it knows and ignores the rest, so a client that sends an extra field
/// succeeds today; adding `deny_unknown_fields` here would turn that into a 400.
/// The three dual-spelled fields keep their snake_case aliases for the same
/// reason — Swift accepted both spellings.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDeviceRequest {
    /// Client-generated stable device identity. Re-sending the same id is the
    /// idempotent re-registration / token-rotation path.
    #[serde(alias = "device_id")]
    pub device_id: String,
    pub platform: String,
    #[serde(default, alias = "app_build")]
    pub app_build: Option<String>,
    /// Hex APNs device token. Stored, never echoed back.
    #[serde(alias = "apns_token")]
    pub apns_token: String,
    pub env: String,
    pub topic: String,
}

/// A push token as returned to its owner.
///
/// The raw `apns_token` is intentionally absent — `apnsTokenSuffix` (trailing 8
/// hex characters) is the entire registration receipt. There is no field here
/// that could carry the token, and the domain record feeding it has none either.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushTokenDto {
    pub id: String,
    pub device_id: String,
    pub env: String,
    pub topic: String,
    pub apns_token_suffix: String,
    /// `null` (not omitted) while the token is live — Swift declares this
    /// `Int64?` and encodes it with `encodeIfPresent`, but the client reads the
    /// key's presence as "revoked or not", so it is always emitted.
    pub invalidated_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    pub id: String,
    pub workspace_id: String,
    pub member_id: String,
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_build: Option<String>,
    pub last_seen_at_ms: i64,
    pub created_at_ms: i64,
    pub push_tokens: Vec<PushTokenDto>,
}

impl From<momo_push::DeviceRecord> for DeviceDto {
    fn from(record: momo_push::DeviceRecord) -> Self {
        DeviceDto {
            id: record.id.to_string(),
            workspace_id: record.workspace_id.to_string(),
            member_id: record.member_id.to_string(),
            platform: record.platform,
            app_build: record.app_build,
            last_seen_at_ms: record.last_seen_at.timestamp_millis(),
            created_at_ms: record.created_at.timestamp_millis(),
            push_tokens: record
                .push_tokens
                .into_iter()
                .map(PushTokenDto::from)
                .collect(),
        }
    }
}

impl From<momo_push::PushTokenRecord> for PushTokenDto {
    fn from(record: momo_push::PushTokenRecord) -> Self {
        PushTokenDto {
            id: record.id.to_string(),
            device_id: record.device_id.to_string(),
            env: record.env,
            topic: record.topic,
            apns_token_suffix: record.apns_token_suffix,
            invalidated_at_ms: record.invalidated_at.map(|at| at.timestamp_millis()),
            created_at_ms: record.created_at.timestamp_millis(),
            updated_at_ms: record.updated_at.timestamp_millis(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDeviceResponse {
    pub device: DeviceDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceListResponse {
    pub devices: Vec<DeviceDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeDeviceResponse {
    pub device: DeviceDto,
    /// Tokens flipped to invalidated by **this** call — `0` on an idempotent
    /// repeat. Rows are never deleted.
    pub invalidated_count: i64,
}

// ---------------------------------------------------------------------------
// approvals (goal SRV-T1) — Swift `ApprovalDecisionRoutes.swift`
// ---------------------------------------------------------------------------

/// Swift `ApprovalProjectionDTO`, as `GET …/approvals` and the inbox's `approvalsPending`
/// return it.
///
/// `estimatedMicroUsd` is lifted out of `payload` by Swift's projection SQL (:526-559) so a
/// client can rank an inbox without parsing the payload. No producer writes it, so it is
/// omitted rather than guessed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDto {
    pub id: String,
    pub workspace_id: String,
    pub run_id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_message_id: Option<String>,
    pub requested_by: String,
    pub action_type: String,
    pub payload: serde_json::Value,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    pub created_at_ms: i64,
    /// ADR-0186 v6 R-f: `inline` (decidable where it is shown) or `open` (must be
    /// opened in the app). The answer of `momo_agent::actions::opens_in_app`, the one
    /// list; the client never recomputes it.
    pub decision_mode: &'static str,
    /// Whether **this viewer** may decide it right now: pending, in time, and a person the
    /// decision route would let through (`routes::can_decide`, #8126). The same word and the same
    /// answer as [`AgentRunBundleDto::can_decide`].
    pub can_decide: bool,
    /// Whether what approving it does can be undone in the app
    /// (`momo_agent::actions::is_reversible`). Absent is "not known", never "no".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_reversible: Option<bool>,
    /// Only an invitation without a message to answer (ADR-0217 supplement 2).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admission_only: Option<bool>,
    /// ADR-0186 v6 R-f, where it lives: the approval's channel is a DM.
    pub is_direct: bool,
    /// ADR-0186 v6 R-f, where it lives: the thread the approval card sits in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    /// ADR-0186 v6 R-f: the card's outcome, once the approval is settled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<ApprovalResultDto>,
}

/// `ApprovalProjection.result` — the card's `result` object, narrowed to the one
/// sentence the inbox row needs.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResultDto {
    pub line: String,
}

/// Swift `ApprovalProjectionPageDTO` (:52).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalListResponse {
    pub approvals: Vec<ApprovalDto>,
    /// ADR-0186 v6 R-f: present only when a further page exists, and only for a
    /// read that is not `status=pending`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

// ---------------------------------------------------------------------------
// work controls (#1114 — Swift `WorkControlRoutes.swift`)
// ---------------------------------------------------------------------------

/// `POST …/work-controls` request (Swift `CreateWorkControlRequest`, :6-13).
///
/// `payload` stays a free `Value` here and is closed one layer down
/// (`momo_t3::work_control::validated_payload`), because its legal shape depends
/// on `kind` — a struct per kind would either duplicate that table or accept the
/// union of all four.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkControlRequest {
    pub channel_id: Uuid,
    pub run_id: Uuid,
    pub target_host_id: Uuid,
    #[serde(default)]
    pub session_id: Option<Uuid>,
    pub kind: String,
    pub payload: Value,
}

/// `POST …/work-controls/{control}/ack` request (Swift `WorkControlAckRequest`,
/// :15-19).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkControlAckRequest {
    pub ok: bool,
    #[serde(default)]
    pub session_id: Option<Uuid>,
    #[serde(default)]
    pub error_label: Option<String>,
}

/// `POST …/work-sessions/{session}/permission-decisions` request (#3000,
/// ADR-0188 D5 §8.6). The web port's `PermissionDecision` minus `sessionId`,
/// which is the path.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkPermissionDecisionRequest {
    /// The `approval.requested` event id the decision answers.
    pub request_event_id: Uuid,
    pub option_id: String,
    /// `allow_once` | `reject_once`. Anything else is refused.
    pub kind: String,
    /// 「거부하고 지시」's text. Refused while it is non-empty: turning it into
    /// the next turn is an owner `input`, which is R2 (ADR-0188 D3).
    #[serde(default)]
    pub instruction: Option<String>,
    /// ADR-0146 개정 D-8 · D-10 (#3023): the owner's device signature over this
    /// decision (`kind=permission`). Required for an allow when the instance
    /// set `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED`; verified whenever sent.
    #[serde(default)]
    pub human_signature: Option<HumanSignatureRequest>,
}

/// `POST …/work-sessions/{session}/instructions` request (#3027, ADR-0146
/// 개정 D-5b · D-8): the owner's signed instruction to the session's agent.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkInstructionRequest {
    /// The instruction, NFC, 1...32768 characters. It becomes the next turn's
    /// prompt and the session-thread message, verbatim.
    pub text: String,
    /// `queue` (after the running turn) | `interrupt` (cancel it, go next).
    /// Must equal `humanSignature.mode` — the mode is signed.
    pub mode: String,
    /// The idempotency key of the thread message; must equal
    /// `humanSignature.nonce` (ADR-0146 D-5: `client_msg_id` = nonce).
    pub client_msg_id: Uuid,
    /// The owner's `momo.human.control` statement, `kind=input`. Required.
    pub human_signature: HumanSignatureRequest,
}

/// The thread message an instruction left (#3027).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkInstructionMessageDto {
    pub id: String,
    pub channel_id: String,
    pub root_id: String,
    pub seq: i64,
    pub client_msg_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkInstructionResponse {
    pub work_control: WorkControlDto,
    pub message: WorkInstructionMessageDto,
    /// `true` when this answered a retry of an instruction already accepted.
    pub replayed: bool,
}

/// `POST /v1/workspaces/{ws}/work-spawns` (#3570, T5, ADR-0198 D4 · 증보 1 D7):
/// the owner's signed instruction to start a **new** task on their own Mac.
/// Not a chat message and not an agent run: the server turns it into one
/// `work_control` row addressed to the host it derives from the signed folder
/// id, and writes nothing to the message path.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkSpawnRequest {
    /// The harness to launch (`payload.tool`): signed.
    pub tool: String,
    /// The short card title of the session (display text; not signed).
    pub label: String,
    /// The whole first prompt, NFC, 1...32768 characters: signed.
    pub prompt: String,
    /// The room the session belongs to (a "home channel", ADR-0198 N5): signed.
    pub channel_id: Uuid,
    /// The thread the owner called from, when it was said in one: signed.
    #[serde(default)]
    pub thread_root_id: Option<Uuid>,
    /// The message the owner called from (a mention or DM), when there is
    /// one: signed.
    #[serde(default)]
    pub origin_message_id: Option<Uuid>,
    /// A hint for which of the owner's own Macs. The server derives the host
    /// from the signed folder id; this can only narrow, never redirect.
    #[serde(default)]
    pub target_host_id: Option<Uuid>,
    /// `momo.human.control.v4`. `folderId` is required; `agentMemberId` only
    /// when the owner named a personal agent (a harness spawn has none).
    pub human_signature: HumanSignatureRequest,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSpawnResponse {
    pub work_control: WorkControlDto,
    /// `true` when this answered a retry of a spawn already accepted.
    pub replayed: bool,
}

/// `POST …/work-sessions/{id}/kill` (#3628, ADR-0198 N4).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkKillResponse {
    /// The `kill` control this answer is about: the one just made, the one
    /// still waiting for the Mac (`replayed`), or — for a session that already
    /// ended — the last one asked for, `null` when none ever was.
    pub work_control: Option<WorkControlDto>,
    /// The session's status as the server holds it (`running`/`idle` while the
    /// Mac has not yet stopped it, `ended` once it has).
    pub session_status: String,
    /// Whether the session's Mac was heartbeating when this was answered (false
    /// for an already ended session, which is not looked up). A kill for an
    /// offline Mac is kept and runs when the Mac returns.
    pub host_online: bool,
    /// `true` when nothing new was written (a retry, or an already ended session).
    pub replayed: bool,
}

/// One decided (or still pending) permission request.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkPermissionRequestDto {
    pub id: String,
    pub session_id: String,
    pub request_event_id: String,
    pub status: String,
    pub decided_option_id: Option<String>,
    pub decided_kind: Option<String>,
    pub decided_by: Option<String>,
    pub decided_at_ms: Option<i64>,
    pub control_id: Option<String>,
    pub expires_at_ms: i64,
    /// #3118: SHA-256 (lowercase hex) of the host's preview — the line a
    /// `momo.human.control.v3` allow signs. Absent for a request relayed
    /// without a preview.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_sha256: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkPermissionDecisionResponse {
    pub permission_request: WorkPermissionRequestDto,
}

/// One option the owner may choose, as the host offered it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkPermissionOptionDto {
    pub option_id: String,
    pub kind: String,
}

/// `GET …/work-sessions/{session}/permission-requests/{requestEventId}`
/// (#3118, owner only): the request with the host's preview, relayed as the
/// host sent it. The app re-hashes the preview it renders and signs only
/// when that equals `previewSha256` (and the host compares with its own).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkPermissionPreviewResponse {
    pub permission_request: WorkPermissionRequestDto,
    pub options: Vec<WorkPermissionOptionDto>,
    /// The closed `momo.work_permission.preview.v1` object, or null.
    pub preview: Option<serde_json::Value>,
}

/// Swift `WorkControlDTO` (:21-34).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkControlDto {
    pub id: String,
    pub workspace_id: String,
    pub channel_id: String,
    pub requester_member_id: String,
    pub target_host_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub kind: String,
    pub payload: Value,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_message_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// ADR-0146 개정 D-10 (#3023): the person's signature envelope, in the
    /// shape the host verifies (`momo-workd` `human_trust`, E4 #3063). Sent on
    /// the host's `pending-controls` read only; absent for an unsigned control.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_signature: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkControlResponse {
    pub work_control: WorkControlDto,
}

/// Swift `PendingWorkControlsResponse` (`WorkHostRoutes.swift:43-45`).
///
/// The daemon's poll answer. It carries the whole `WorkControlDto`, not a
/// narrowed shape, because the host has to act on `payload` — and a second,
/// smaller control shape on the wire is how a daemon comes to parse two
/// different objects for the same row.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingWorkControlsResponse {
    pub work_controls: Vec<WorkControlDto>,
    /// ADR-0146 개정 D-7 (#3022, workd E4 #3024): the host owner's root-signed
    /// `device_revoke.v2` letter (#3068)., relayed for workd to verify against its
    /// pinned root. Omitted when empty, so every host that has none gets
    /// today's bytes.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub device_revocations: Vec<DeviceRevocationDto>,
    /// `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED` (#3117, ADR-0146 증보
    /// 2026-09-29): the same word `signing-context` gives a device. workd
    /// latches it on (with its root pinned) and never lowers it on a later
    /// `false`. Omitted when `false`, so a host gets today's bytes until the
    /// flag is switched on.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub human_control_signature_required: bool,
}

/// One relayed revocation letter (`pendingControls.deviceRevocations[]`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRevocationDto {
    pub workspace_id: String,
    pub member_id: String,
    pub root_key_id: String,
    pub target_key_id: String,
    pub revoked_at_ms: i64,
    pub signature: String,
    pub target_public_key: String,
}

/// Swift `WorkAutoApproveResponse` (:40-43).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkAutoApproveResponse {
    pub tool: String,
    pub enabled: bool,
}

/// Swift `WorkAutoApprovalsResponse` (:45-47).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkAutoApprovalsResponse {
    pub tools: Vec<String>,
}

/// Swift `ApprovalDecisionRequestDTO`.
///
/// `client_decision_id` is **required**, and that is the contract, not an
/// oversight: it is the key `approval_decision` is unique on, so a request
/// without one could not be replayed safely. A phone that retries a tap on a
/// flaky network is the normal case, not the exceptional one.
#[derive(Debug, Deserialize)]
pub struct ApprovalDecisionRequest {
    #[serde(rename = "approval_id", alias = "approvalId")]
    pub approval_id: Uuid,
    pub approve: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(rename = "client_decision_id", alias = "clientDecisionId")]
    pub client_decision_id: Uuid,
    /// ADR-0125 D6-A (#1114) — the host the approver chose from the card's
    /// picker.
    ///
    /// Optional, and absent is the normal case: only a spawn approval offers a
    /// choice, and even then omitting it means "the one you pre-selected". It is
    /// **not** part of the idempotency key — a replayed decision answers the
    /// original receipt, so a retry that names a different host cannot silently
    /// move a session that already started.
    #[serde(default, rename = "host_id", alias = "hostId")]
    pub host_id: Option<Uuid>,
    /// ADR-0186 v8 X8-2 / ADR-0218 `Decision`: the one picture chosen on an
    /// `expression.create` card, `{draftId, revision, sha256}`. Accepted on approving that
    /// action only (anything else is a 400) and parsed strictly by the route.
    #[serde(default, rename = "expressionChoice", alias = "expression_choice")]
    pub expression_choice: Option<serde_json::Value>,
    /// ADR-0218 증보 6 §12 L5.4 (`SetDecision`, #5461): the pictures kept on an
    /// `expression.set.create` card, `[{draftId, revision, sha256, kind?}]`, 1 to 40 of them.
    /// Required on approving that card and a 400 anywhere else; exclusive with `expressionChoice`.
    /// Parsed strictly by the route before anything is read (`momo_expressions::set_decision`).
    #[serde(default, rename = "expressionChoices", alias = "expression_choices")]
    pub expression_choices: Option<serde_json::Value>,
    /// ADR-0186 증보 v3 V3-3a — 「에이전트에게 연결 코드 넘기기」. Default off.
    ///
    /// Judged against the **action's** `secret_delivery` (`OptIn` only), never
    /// against the proposal: an agent cannot ask for it. `true` on anything else
    /// — another action, a rejection, a non-workspace approval — is refused 400
    /// and consumes nothing. Like `host_id` it is not part of the idempotency
    /// key (a replay answers the original receipt).
    #[serde(
        default,
        rename = "deliver_secret_to_agent",
        alias = "deliverSecretToAgent"
    )]
    pub deliver_secret_to_agent: Option<bool>,
    /// ADR-0218 증보 13 §19 Y2.1 ② · ADR-0186 v9 X9-3 (#6137) — 「승인하고 계속 허용」. Only an explicit
    /// `true` asks for it: approving that agent's `expression.create` card then also gives the agent
    /// the standing grant to register its own expressions without a card, in the same transaction. A
    /// decision without it is 「이번만」 (one picture, no grant) — so an older client's approval is never a
    /// standing one. Refused (and nothing spent) on anything but approving an agent's `expression.create`
    /// card by an active administrator. Not part of the idempotency key, like `host_id`.
    #[serde(default, rename = "keepAllowing", alias = "keep_allowing")]
    pub keep_allowing: Option<bool>,
}

/// Swift `ApprovalDecisionReceiptDTO` — the body every decision outcome returns,
/// including the refusals (which carry a non-2xx status alongside it).
///
/// `Deserialize` as well as `Serialize`, because this receipt genuinely
/// round-trips: it is stored verbatim in `approval_decision.receipt` (jsonb) and
/// **replayed** to a client that retries the same `client_decision_id`, so the
/// stored copy must decode back into exactly the shape the first call returned.
/// Deriving both is what makes that a compile-time guarantee instead of a
/// convention two code paths could drift on.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionReceipt {
    pub approval_id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_by: Option<String>,
    pub decided_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_reason: Option<String>,
    /// ADR-0186 부록 C — present only when this decision **executed** a
    /// workspace action.
    ///
    /// Absent on every other outcome, including a tool-call approval, every
    /// refusal, and an idempotent replay of an execution: the ledger stores the
    /// receipt with `result.ref` and **without** `result.secretOnce`
    /// ([`ApprovalDecisionResult::secret_once` is `skip_serializing_if`]), so a
    /// retry answers "this made invite X" and never re-shows the link. That
    /// asymmetry is the whole of D4's server half, and it is enforced by this
    /// struct's shape rather than by a caller remembering to strip a field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<ApprovalDecisionResult>,
    /// ADR-0204 증보 6 D6-4 — the one line this decision says, written by the server so a
    /// device can show it as it is (the lock screen's notification changes into it): 「✓ 소개를
    /// 바꿨어요」, 「소개 바꾸기를 거부했어요」, 「이미 승인된 요청이에요 · 소개 바꾸기」.
    ///
    /// **Additive.** Absent from every refusal (the words of a failure are the device's), from
    /// the receipts stored before it existed (a replay answers what the first call answered) and
    /// from a decision no sentence is written for (a DM admission's vote). A client that does not
    /// know the key keeps the sentence it always had.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
}

/// The `result` object of ADR-0186 부록 C.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionResult {
    pub action_id: String,
    /// What was made. The same object the persistent card carries
    /// (`momo_agent::action_ref`), so one id matches across both.
    pub r#ref: ActionRefDto,
    /// The one-time value, **response body only**.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_once: Option<SecretOnceDto>,
    /// ADR-0218 증보 6 §12 L5.5 (`SetResult`, #5461): what an executed `expression.set.create`
    /// registered and skipped — `{setId, registered:[{id,name,token}], skipped:[{draftId,name,
    /// reason}]}`. Ids, names and counts only. Stored in the receipt with the rest, so a retry of the
    /// same `client_decision_id` answers the same sets of ids. Absent for every other action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression_set: Option<serde_json::Value>,
}

/// `{type, id}` — the durable thing an executed action produced.
#[derive(Debug, Serialize, Deserialize)]
pub struct ActionRefDto {
    pub r#type: String,
    pub id: String,
}

/// ADR-0186 부록 C `secretOnce`, answered under `Cache-Control: no-store`.
///
/// There is no route that can read this value back: the durable record of an
/// invite is a sha256 written inside the minting statement
/// (`momo_settings::create_invite`), and the decider's own response is the only
/// place the plaintext ever exists.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretOnceDto {
    /// `invite_link` today (`momo_agent::SECRET_ONCE_INVITE_LINK`).
    pub kind: String,
    pub value: String,
    pub expires_at_ms: i64,
}

/// `GET …/approvals?status=&scope=&limit=&cursor=`.
#[derive(Debug, Default, Deserialize)]
pub struct ApprovalListQuery {
    #[serde(default)]
    pub status: Option<String>,
    /// `team` (default) or `mine` (ADR-0186 v6 R-f).
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
    /// The `nextCursor` of the previous page (ADR-0186 v6 R-f).
    #[serde(default)]
    pub cursor: Option<String>,
}

// ---------------------------------------------------------------------------
// webhooks — incoming installations (#1222, openapi `webhooks`)
//
// Two of these responses can carry a credential and they are the only two on
// this server that ever will: create and rotate. Both are answered `no-store`
// by the handler, and neither the list row nor the revoke row has a field a
// secret could be put in — the shape is the guard, exactly as it is on the
// client side (`packages/momo-core/src/features/webhooks/model.ts`).
// ---------------------------------------------------------------------------

/// One installation as `listWebhookInstallations` returns it. No `secret`, no
/// `url`: the list response carries neither by contract.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookInstallationDto {
    pub id: String,
    pub channel_id: String,
    pub author_member_id: String,
    pub mode: String,
    pub label: String,
    /// `active` | `revoked`.
    pub status: String,
    /// `active` | `paused` | `revoked` (ADR-0115 증보 1 · ADR-0235 D2).
    pub ingress_status: String,
    /// `false` | `true` (ADR-0235 D2 · D9).
    pub automation_paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assigned_agent_id: Option<String>,
    pub signal_type: String,
    pub signal_severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_key_path: Option<Vec<String>>,
    pub automation_stage: String,
    pub created_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_accepted_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_assignee_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_assignee_nominated_at_ms: Option<i64>,
    pub pr_deny_paths: Vec<String>,
    pub effective_pr_deny_paths: Vec<String>,
    pub max_runs_per_hour: i32,
    pub max_runs_per_day: i32,
    pub max_prs_per_day: i32,
    pub external_payload_confirmed: bool,
    pub unrestricted_tools_confirmed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_payload_confirmed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unrestricted_tools_confirmed_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookInstallationListResponse {
    pub installations: Vec<WebhookInstallationDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWebhookRequest {
    pub channel_id: String,
    pub mode: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotateWebhookRequest {
    #[serde(default)]
    pub overlap_seconds: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateWebhookRequest {
    #[serde(default)]
    pub ingress_status: Option<String>,
    #[serde(default)]
    pub automation_paused: Option<bool>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub assigned_agent_id: Option<Option<String>>,
    #[serde(default)]
    pub signal_type: Option<String>,
    #[serde(default)]
    pub signal_severity: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub group_key_path: Option<Option<Vec<String>>>,
    #[serde(default)]
    pub automation_stage: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub assignee_member_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub pr_deny_paths: Option<Option<Vec<String>>>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub max_runs_per_hour: Option<Option<i32>>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub max_runs_per_day: Option<Option<i32>>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub max_prs_per_day: Option<Option<i32>>,
    #[serde(default)]
    pub confirm_external_payload: Option<bool>,
    #[serde(default)]
    pub confirm_unrestricted_tools: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookUpdateResponse {
    pub installation: WebhookInstallationDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebhookAssigneeDecisionRequest {
    pub decision: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookAssigneeDecisionResponse {
    pub installation_id: String,
    pub channel_id: String,
    pub decision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_accepted_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_assignee_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_assignee_nominated_at_ms: Option<i64>,
    pub automation_paused: bool,
}

/// The one-time reveal, from create (201) and rotate (200).
///
/// `secret` is native-mode only; in Slack-compatible mode the credential is
/// *inside* `url`, which is why the client treats the two identically. Every
/// optional field is omitted rather than null, matching Swift's
/// `encodeIfPresent`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSecretResponse {
    pub installation: WebhookInstallationDto,
    pub key_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    /// Relative ingress path — `/v1/webhooks/{ws}/{id}` or `/hooks/{token}`.
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub algorithm: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlap_seconds: Option<i64>,
}

impl std::fmt::Debug for WebhookSecretResponse {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WebhookSecretResponse")
            .field("installation", &self.installation)
            .field("key_id", &self.key_id)
            .field("secret", &self.secret.as_ref().map(|_| "<redacted>"))
            .field("url", &"<redacted>")
            .field("signature_version", &self.signature_version)
            .field("algorithm", &self.algorithm)
            .field("overlap_seconds", &self.overlap_seconds)
            .finish()
    }
}

/// `revoked: false` with a 200 would be a server saying it did not do the
/// irreversible thing, so the handler only ever sends `true` — the client
/// checks it (`parseRevokedInstallation`) and this field exists to be checked.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRevokeResponse {
    pub installation: WebhookInstallationDto,
    pub revoked: bool,
}

/// Redacted raw JSON payload stored for a `raw_json` webhook message (#6711).
/// Returned only to a current member of the message's channel with `no-store`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRawPayloadResponse {
    pub id: String,
    pub message_id: String,
    pub channel_id: String,
    pub installation_id: String,
    pub receipt_id: String,
    pub payload: serde_json::Value,
    pub payload_bytes: i32,
    pub redacted_count: i32,
    pub truncated_string_count: i32,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}

/// One inbound webhook receive-log entry (#7740, ADR-0115 증보 1 · ADR-0235 D10).
/// Strictly five fields: timestamp, outcome, body bytes, redacted count, optional signal id.
/// No request body, headers, URL token, or signing secret field exists on this type.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookReceiptDto {
    pub received_at_ms: i64,
    pub outcome: String,
    pub body_bytes: i32,
    pub redacted_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookReceiptListResponse {
    pub receipts: Vec<WebhookReceiptDto>,
}

/// Dialect-specific sample HTTP request returned with a test signal (#7754).
/// Never holds a signing secret or raw URL token.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRequestExampleDto {
    pub method: &'static str,
    pub path: String,
    pub headers: std::collections::BTreeMap<String, String>,
    pub body: serde_json::Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTestResponse {
    pub installation_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub seq: i64,
    pub test: bool,
    pub request_example: WebhookRequestExampleDto,
}

// ---------------------------------------------------------------------------
// event subscriptions — outbound (#1222, openapi `event-subscriptions`)
// ---------------------------------------------------------------------------

/// One subscription. `secret`, `secretRef`, and `urlSealed` are absent from
/// this shape on purpose: the `oort` signing secret is answered once, by create,
/// on a different type, and `slack`/`discord` URLs are AEAD-sealed at rest and
/// returned only as `host/••••XXXX`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionDto {
    pub id: String,
    pub workspace_id: String,
    pub format: &'static str,
    pub scope: &'static str,
    pub channel_ids: Vec<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_masked: Option<String>,
    pub event_kinds: Vec<String>,
    pub include_body: bool,
    pub enabled: bool,
    pub delivery_failure_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled_reason: Option<String>,
    pub created_by: String,
    pub updated_by: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionsResponse {
    pub event_subscriptions: Vec<EventSubscriptionDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionResponse {
    pub event_subscription: EventSubscriptionDto,
}

/// The create response — the only place the outbound `oort` signing secret
/// exists on this server's wire. Never selected from PG, never logged, never
/// repeated. Omitted for unsigned `slack`/`discord` subscriptions.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedEventSubscriptionResponse {
    pub event_subscription: EventSubscriptionDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_version: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub algorithm: Option<&'static str>,
}

/// Debug is hand-written below: `url` is the plaintext destination (for
/// `slack`/`discord` the URL path is the credential), so it never prints.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateEventSubscriptionRequest {
    pub url: String,
    pub event_kinds: Vec<String>,
    #[serde(default)]
    pub include_body: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub channel_ids: Option<Vec<String>>,
    #[serde(default, deserialize_with = "work_request_key")]
    pub client_request_id: Option<String>,
}

/// Every field optional — `null` means "leave alone", and an entirely empty body
/// is a 400 rather than a no-op that answers 200.
///
/// `deny_unknown_fields` is Swift's hand-written dynamic-key check
/// (`EventSubscriptionRoutes.swift:24-30`) in one attribute: a typo'd
/// `eventkinds` must be a rejection, not a silently ignored field that leaves
/// the subscription sending something the admin thought they had changed.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateEventSubscriptionRequest {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub event_kinds: Option<Vec<String>>,
    #[serde(default)]
    pub include_body: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub channel_ids: Option<Vec<String>>,
    #[serde(default, deserialize_with = "work_request_key")]
    pub client_request_id: Option<String>,
}

impl UpdateEventSubscriptionRequest {
    pub fn is_empty(&self) -> bool {
        self.url.is_none()
            && self.event_kinds.is_none()
            && self.include_body.is_none()
            && self.enabled.is_none()
            && self.scope.is_none()
            && self.channel_ids.is_none()
    }
}

/// #6746 — one line of a subscription's delivery log. **No body, no URL, no
/// secret**: every field is metadata about the attempt.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionDeliveryDto {
    /// The delivery id (`X-Momo-Delivery`), as a string like every other id.
    pub id: String,
    pub subscription_id: String,
    pub event_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    /// Set when an admin re-queued a failed delivery: the original delivery id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redelivery_of: Option<String>,
    pub test: bool,
    /// `pending` | `delivered` | `retrying` | `failed` | `skipped`.
    pub outcome: String,
    pub attempts: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i32>,
    /// `gone` | `client_error` | `timeout` | `connect` | `server_error` |
    /// `refused` | `rate_limited`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_class: Option<String>,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_attempt_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionDeliveriesResponse {
    pub deliveries: Vec<EventSubscriptionDeliveryDto>,
}

/// The test send's answer. `completed` is false when the sender had not
/// finished the attempt within the route's wait; the line then appears in the
/// log once it does.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionTestResponse {
    pub delivery: EventSubscriptionDeliveryDto,
    pub completed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionDeliveryResponse {
    pub delivery: EventSubscriptionDeliveryDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RotateEventSubscriptionRequest {
    #[serde(default)]
    pub overlap_seconds: Option<i64>,
}

/// The rotate response — with create, the only place a signing secret is on
/// this server's wire. Never stored, never repeated.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotatedEventSubscriptionResponse {
    pub id: String,
    pub secret: String,
    pub signature_version: &'static str,
    pub algorithm: &'static str,
    /// Until when the previous secret still signs alongside the new one.
    /// Omitted when the rotation asked for no overlap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_secret_expires_at_ms: Option<i64>,
}

/// Stand-in printed for a request's plaintext destination. The raw string is
/// unvalidated, so not even the host is shown.
const REDACTED_SUBSCRIPTION_URL: &str = "<redacted>";

impl std::fmt::Debug for CreateEventSubscriptionRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreateEventSubscriptionRequest")
            .field("url", &REDACTED_SUBSCRIPTION_URL)
            .field("event_kinds", &self.event_kinds)
            .field("include_body", &self.include_body)
            .field("enabled", &self.enabled)
            .field("format", &self.format)
            .field("scope", &self.scope)
            .field("channel_ids", &self.channel_ids)
            .field("client_request_id", &self.client_request_id)
            .finish()
    }
}

impl std::fmt::Debug for UpdateEventSubscriptionRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpdateEventSubscriptionRequest")
            .field("url", &self.url.as_ref().map(|_| REDACTED_SUBSCRIPTION_URL))
            .field("event_kinds", &self.event_kinds)
            .field("include_body", &self.include_body)
            .field("enabled", &self.enabled)
            .field("scope", &self.scope)
            .field("channel_ids", &self.channel_ids)
            .field("client_request_id", &self.client_request_id)
            .finish()
    }
}

// ---------------------------------------------------------------------------
// ADR-0170 link unfurl (server half)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnfurlSettingsResponse {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutUnfurlSettingsRequest {
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUnfurlDto {
    pub id: String,
    pub message_id: String,
    pub url: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    /// Proxy path on this origin (`…/unfurls/{id}/image`), never a remote address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    // ADR-0170 amendment 2026-10-31 D6: every key below is optional and absent when unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
    /// Proxy path on this origin (`…/unfurls/{id}/icon`), never a remote address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_width: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_height: Option<i32>,
    /// Only ever `true`; absent otherwise.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_video: bool,
}

/// `POST …/channels/{ch}/unfurl-previews` request (ADR-0170 증보 2026-11-01 D14, #4884).
///
/// Closed-world, and **one address only**: the draft's text never reaches the server (D2), and
/// the address is in a body and not in a path or query because a link's query is often a token.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnfurlPreviewRequest {
    pub url: String,
}

/// The card of a link that is still in the composer (ADR-0170 증보 2026-11-01 D15).
///
/// The keys of [`MessageUnfurlDto`] without `messageId` (there is no message yet), under the same
/// rules: every optional key is absent when unknown, and `imageUrl`/`iconUrl` are proxy paths on
/// this origin, never a remote address. `status` is `ok` or `failed` and nothing else: a preview
/// does not say *why* there is none. `id` exists only for `ok`, as the handle of the two paths.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnfurlPreviewDto {
    pub url: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_width: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_height: Option<i32>,
    /// Only ever `true`; absent otherwise.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_video: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUnfurlListResponse {
    pub unfurls: Vec<MessageUnfurlDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveUnfurlsResponse {
    pub removed: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_messaging::SearchScope;

    /// The names the apps send, and the ones this route read first. It once read only the second, so
    /// 「작업 맡기기」 was refused with a 422 on every phone (#8126). A misspelt name is still refused.
    #[test]
    fn a_work_request_is_read_in_the_names_the_apps_send() {
        let (agent, run) = (Uuid::new_v4(), Uuid::new_v4());
        let read = |agent_key: &str, run_key: &str| {
            serde_json::from_value::<CreateAgentRunRequest>(serde_json::json!({
                agent_key: agent, run_key: run,
                "input": {"type": "work", "title": "배포 점검", "brief": "스테이징을 확인해 줘"},
            }))
        };
        for (agent_key, run_key) in [
            ("agentMemberId", "clientRunId"),
            ("agent_member_id", "client_run_id"),
        ] {
            let request = read(agent_key, run_key).expect(agent_key);
            assert_eq!(
                (request.agent_member_id, request.client_run_id),
                (agent, run)
            );
        }
        assert!(read("agentMemberID", "clientRunId").is_err());
    }

    /// #4375 — both spellings of every usage key reach the same field. Each value
    /// is distinct and non-zero so a key that falls through (→ `None` → billed 0)
    /// cannot equal its expectation by accident.
    fn assert_usage_values(usage: &AgentGatewayUsageDto) {
        assert_eq!(usage.prompt_tokens, Some(11));
        assert_eq!(usage.completion_tokens, Some(5));
        assert_eq!(usage.cached_tokens, Some(3));
        assert_eq!(usage.reasoning_tokens, Some(2));
        assert_eq!(usage.cost_micro_usd, Some(1234));
        assert_eq!(usage.was_estimated, Some(true));
    }

    #[test]
    fn gateway_usage_accepts_snake_case_keys() {
        let usage: AgentGatewayUsageDto = serde_json::from_value(serde_json::json!({
            "model": "m", "prompt_tokens": 11, "completion_tokens": 5,
            "cached_tokens": 3, "reasoning_tokens": 2,
            "cost_micro_usd": 1234, "was_estimated": true,
        }))
        .expect("snake_case usage");
        assert_usage_values(&usage);
    }

    #[test]
    fn gateway_usage_accepts_camel_case_keys() {
        let usage: AgentGatewayUsageDto = serde_json::from_value(serde_json::json!({
            "model": "m", "promptTokens": 11, "completionTokens": 5,
            "cachedTokens": 3, "reasoningTokens": 2,
            "costMicroUsd": 1234, "wasEstimated": true,
        }))
        .expect("camelCase usage");
        assert_usage_values(&usage);
    }

    #[test]
    fn gateway_usage_mixed_spellings_for_different_fields_work() {
        let usage: AgentGatewayUsageDto = serde_json::from_value(serde_json::json!({
            "promptTokens": 11, "completion_tokens": 5,
            "cachedTokens": 3, "reasoning_tokens": 2,
            "costMicroUsd": 1234, "was_estimated": true,
        }))
        .expect("mixed usage");
        assert_usage_values(&usage);
    }

    /// Both spellings of one field is ambiguous, so it is refused rather than
    /// resolved by a silent precedence (Swift preferred camelCase).
    #[test]
    fn gateway_usage_both_spellings_of_one_field_is_an_error() {
        let error = serde_json::from_value::<AgentGatewayUsageDto>(serde_json::json!({
            "promptTokens": 1, "prompt_tokens": 2,
        }))
        .expect_err("duplicate spelling");
        assert!(error.to_string().contains("duplicate field"), "{error}");
    }

    /// A reported value that is not a number is an error, never a silent zero.
    #[test]
    fn gateway_usage_wrong_type_is_an_error_in_either_spelling() {
        for key in ["promptTokens", "prompt_tokens"] {
            serde_json::from_value::<AgentGatewayUsageDto>(serde_json::json!({ key: "11" }))
                .expect_err(key);
        }
    }

    /// #4375 — an unrecognised usage key stays accepted (public contract) but is
    /// reported by name, never by value.
    #[test]
    fn gateway_usage_unknown_keys_are_ignored_but_named() {
        let usage: AgentGatewayUsageDto = serde_json::from_value(serde_json::json!({
            "promptTokens": 11, "inputTokens": 99, "output_tokens": "secret-value",
        }))
        .expect("unknown keys do not reject");
        assert_eq!(usage.prompt_tokens, Some(11));
        assert_eq!(usage.completion_tokens, None);
        assert_eq!(usage.unknown_key_names(8), ["inputTokens", "output_tokens"]);
        assert_eq!(usage.unknown_key_names(1), ["inputTokens"]);
        let known: AgentGatewayUsageDto =
            serde_json::from_value(serde_json::json!({"promptTokens": 1})).expect("known");
        assert!(known.unknown_key_names(8).is_empty());
    }

    /// The complete request carries the usage block through the same two spellings.
    #[test]
    fn gateway_complete_request_camel_usage_reaches_the_dto() {
        let request: AgentGatewayCompleteRequest = serde_json::from_value(serde_json::json!({
            "status": "succeeded",
            "usage": {"promptTokens": 11, "completionTokens": 5, "cachedTokens": 3,
                      "reasoningTokens": 2, "costMicroUsd": 1234, "wasEstimated": true},
        }))
        .expect("complete request");
        assert_usage_values(&request.usage.expect("usage"));
    }

    /// The text of `docs/api/openapi.yaml`.
    fn openapi_spec() -> String {
        std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read openapi.yaml")
    }

    /// The line after the key that ends `path` — each step a key and the indent it sits
    /// at, searched forward from the step before. There is no YAML crate here: the spec
    /// is indented by two, and the blocks these tests read are plain block mappings.
    fn spec_key_line(lines: &[&str], path: &[(&str, usize)]) -> usize {
        let mut at = 0;
        for (key, indent) in path {
            let header = format!("{}{key}:", " ".repeat(*indent));
            at += lines[at..]
                .iter()
                .position(|line| line.trim_end() == header)
                .unwrap_or_else(|| panic!("openapi.yaml has no `{header}` after line {at}"))
                + 1;
        }
        at
    }

    /// The names under the `properties:` header at `path`'s end, sorted.
    fn spec_properties(spec: &str, path: &[(&str, usize)]) -> Vec<String> {
        let lines: Vec<&str> = spec.lines().collect();
        let start = spec_key_line(&lines, path);
        let header_indent = path.last().expect("a path").1;
        let mut names = Vec::new();
        for line in &lines[start..] {
            if line.trim().is_empty() {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            if indent <= header_indent {
                break;
            }
            if indent == header_indent + 2 {
                if let Some((name, _)) = line.trim().split_once(':') {
                    names.push(name.to_string());
                }
            }
        }
        names.sort();
        names
    }

    /// The `required` list of the schema at `path`'s end — flow style (`required: [a, b]`)
    /// or a block list — sorted.
    fn spec_required(spec: &str, path: &[(&str, usize)]) -> Vec<String> {
        let lines: Vec<&str> = spec.lines().collect();
        let start = spec_key_line(&lines, path);
        let indent = path.last().expect("a path").1 + 2;
        let header = format!("{}required:", " ".repeat(indent));
        let at = lines[start..]
            .iter()
            .position(|line| line.starts_with(&header))
            .unwrap_or_else(|| panic!("no `required` under {path:?}"))
            + start;
        let mut names: Vec<String> = match lines[at][header.len()..].trim() {
            "" => lines[at + 1..]
                .iter()
                .take_while(|line| line.trim_start().starts_with("- "))
                .map(|line| line.trim_start()[2..].trim().to_string())
                .collect(),
            flow => flow
                .trim_start_matches('[')
                .trim_end_matches(']')
                .split(',')
                .map(|name| name.trim().to_string())
                .collect(),
        };
        names.sort();
        names
    }

    fn keys_of(value: &serde_json::Value) -> Vec<String> {
        let mut keys: Vec<String> = value.as_object().expect("object").keys().cloned().collect();
        keys.sort();
        keys
    }

    /// **ADR-0186 v6 R-f, held to the spec in both directions.** The gate that samples
    /// the live server (`verify_openapi_contract_rust.sh`) sees only the rows its
    /// fixtures happen to make; this builds every optional key and holds the whole key
    /// set of an approval row, of its `result`, and of a run's `bundle` to the spec's
    /// properties (a key emitted but undeclared is drift, a key declared but never
    /// emitted is a promise nothing keeps), and the always-present ones to `required`.
    #[test]
    fn the_request_loop_read_keys_are_the_specs_keys() {
        let spec = openapi_spec();

        let approval_full = serde_json::to_value(ApprovalDto {
            id: "a".into(),
            workspace_id: "w".into(),
            run_id: "r".into(),
            channel_id: "c".into(),
            request_message_id: Some("m".into()),
            requested_by: "b".into(),
            action_type: "tool_call".into(),
            payload: serde_json::json!({}),
            status: "approved".into(),
            decided_by: Some("h".into()),
            decided_at_ms: Some(1),
            decision_reason: Some("r".into()),
            expires_at_ms: Some(2),
            created_at_ms: 3,
            decision_mode: "open",
            can_decide: false,
            is_reversible: Some(true),
            admission_only: Some(true),
            is_direct: true,
            root_id: Some("t".into()),
            result: Some(ApprovalResultDto { line: "l".into() }),
        })
        .expect("serialize");
        // The two keys this server never writes (the spec says so on each).
        let never_emitted = ["estimatedMicroUsd", "onBehalfOf"];
        let mut declared = spec_properties(&spec, &[("ApprovalProjection", 4), ("properties", 6)]);
        declared.retain(|name| !never_emitted.contains(&name.as_str()));
        assert_eq!(keys_of(&approval_full), declared);
        assert_eq!(
            keys_of(&approval_full["result"]),
            spec_properties(
                &spec,
                &[
                    ("ApprovalProjection", 4),
                    ("properties", 6),
                    ("result", 8),
                    ("properties", 10)
                ]
            )
        );

        let approval_least = serde_json::to_value(ApprovalDto {
            id: "a".into(),
            workspace_id: "w".into(),
            run_id: "r".into(),
            channel_id: "c".into(),
            request_message_id: None,
            requested_by: "b".into(),
            action_type: "tool_call".into(),
            payload: serde_json::json!({}),
            status: "pending".into(),
            decided_by: None,
            decided_at_ms: None,
            decision_reason: None,
            expires_at_ms: None,
            created_at_ms: 3,
            decision_mode: "inline",
            can_decide: true,
            is_reversible: None,
            admission_only: None,
            is_direct: false,
            root_id: None,
            result: None,
        })
        .expect("serialize");
        assert_eq!(
            keys_of(&approval_least),
            spec_required(&spec, &[("ApprovalProjection", 4)]),
            "a row with nothing optional says exactly what the spec requires"
        );

        let bundle_path = [("AgentRunProgress", 4), ("bundle", 8)];
        let bundle_full = serde_json::to_value(AgentRunBundleDto {
            approval_id: "a".into(),
            status: "pending".into(),
            decision_mode: "inline",
            can_decide: true,
            line: Some("l".into()),
            intent: Some("l".into()),
            action_type: "tool_call".into(),
        })
        .expect("serialize");
        assert_eq!(
            keys_of(&bundle_full),
            spec_properties(&spec, &[bundle_path[0], bundle_path[1], ("properties", 10)])
        );
        let bundle_least = serde_json::to_value(AgentRunBundleDto {
            approval_id: "a".into(),
            status: "approved".into(),
            decision_mode: "open",
            can_decide: false,
            line: None,
            intent: None,
            action_type: "tool_call".into(),
        })
        .expect("serialize");
        assert_eq!(keys_of(&bundle_least), spec_required(&spec, &bundle_path));

        let result_full = serde_json::to_value(AgentRunResultDto {
            agent_reported: Some(AgentReportedDto {
                result_kind: None,
                tests: None,
                next_action: None,
                commit_sha: None,
                tool_counts: None,
            }),
            pr_url: Some("https://example.test/pull/1".into()),
            branch: Some("b".into()),
            message_id: Some("m".into()),
        })
        .expect("serialize");
        assert_eq!(
            keys_of(&result_full),
            spec_properties(
                &spec,
                &[("AgentRunProgress", 4), ("result", 8), ("properties", 10)]
            )
        );

        // The page: `nextCursor` is the one key beside `approvals`, and absent when none.
        let page = |next_cursor: Option<String>| {
            serde_json::to_value(ApprovalListResponse {
                approvals: Vec::new(),
                next_cursor,
            })
            .expect("serialize")
        };
        assert_eq!(
            keys_of(&page(Some("c".into()))),
            spec_properties(&spec, &[("ApprovalProjectionPage", 4), ("properties", 6)])
        );
        assert_eq!(keys_of(&page(None)), vec!["approvals".to_string()]);
    }

    /// **The approval wire's exact key set, pinned** (goal SRV-B5c).
    ///
    /// `docs/api/openapi.yaml` described these two schemas in snake_case for a
    /// year and was *correct* — for the Swift server, which maps them through
    /// explicit `CodingKeys`. This server renames to camelCase, so the spec
    /// described a shape production had stopped emitting.
    ///
    /// The gate that should have caught it (`verify_openapi_contract.sh`) does
    /// check response bodies strictly, including undeclared keys — but it boots
    /// the **Swift** e2e stack, so it validates the notation this schema no
    /// longer describes. Until that gate is repointed at `server-rust`, THIS
    /// test is what keeps the spec honest: it runs in every `cargo test` and
    /// fails the moment the wire and the spec disagree again.
    ///
    /// Asserting the whole key SET rather than a few keys is deliberate — the
    /// gate's rule is closed-object, so a key this server adds without adding it
    /// to the spec is drift just as much as a renamed one. `createdAtMs` is
    /// exactly that: emitted here, absent from both Swift and the old spec.
    #[test]
    fn the_approval_wire_is_camel_case_and_the_spec_says_so() {
        let projection = serde_json::to_value(ApprovalDto {
            id: "a".into(),
            workspace_id: "w".into(),
            run_id: "r".into(),
            channel_id: "c".into(),
            request_message_id: Some("m".into()),
            requested_by: "b".into(),
            action_type: "tool_call".into(),
            payload: serde_json::json!({}),
            status: "pending".into(),
            decided_by: None,
            decided_at_ms: None,
            decision_reason: None,
            expires_at_ms: None,
            created_at_ms: 7,
            decision_mode: "inline",
            can_decide: true,
            is_reversible: Some(true),
            admission_only: Some(true),
            is_direct: false,
            root_id: Some("t".into()),
            result: Some(ApprovalResultDto { line: "l".into() }),
        })
        .expect("serialize");
        let mut keys: Vec<&str> = projection
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "actionType",
                "admissionOnly",
                "canDecide",
                "channelId",
                "createdAtMs",
                "decisionMode",
                "id",
                "isDirect",
                "isReversible",
                "payload",
                "requestMessageId",
                "requestedBy",
                "result",
                "rootId",
                "runId",
                "status",
                "workspaceId",
            ],
            "every key must appear in ApprovalProjection's properties, spelled \
             the same way — the gate's object check is CLOSED"
        );
        assert!(
            !keys.iter().any(|key| key.contains('_')),
            "snake_case here is the Swift shape, and this is not Swift: {keys:?}"
        );

        let receipt = serde_json::to_value(ApprovalDecisionReceipt {
            approval_id: "a".into(),
            status: "approved".into(),
            decided_by: Some("h".into()),
            decided_at_ms: 9,
            decision_reason: None,
            result: None,
            line: None,
        })
        .expect("serialize");
        let mut receipt_keys: Vec<&str> = receipt
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        receipt_keys.sort_unstable();
        assert_eq!(
            receipt_keys,
            vec!["approvalId", "decidedAtMs", "decidedBy", "status"],
            "…and the receipt is the same story. It is also stored verbatim in \
             `approval_decision.receipt` and replayed on an idempotent retry, so \
             its notation is a persistence contract, not only a wire one"
        );
        // `decidedAtMs` is NOT optional on this struct, so the spec listing it as
        // optional was a second, quieter lie.
        assert!(receipt_keys.contains(&"decidedAtMs"));
    }

    /// **ADR-0186 D4, as a shape rather than a rule.**
    ///
    /// The ledger stores the receipt verbatim and replays it on a retry, so the
    /// stored copy is what a second tap answers with. This test drives that
    /// round trip: what is persisted carries `result.ref` and no `secretOnce`,
    /// decodes back into the same struct, and re-serializes identically — so
    /// the link cannot reappear on a replay even if a future caller forgot the
    /// rule, because there is nothing in the stored bytes to reappear from.
    #[test]
    fn the_stored_receipt_carries_the_ref_and_never_the_one_time_value() {
        let executed = ApprovalDecisionReceipt {
            approval_id: "ap".into(),
            status: "approved".into(),
            decided_by: Some("h".into()),
            decided_at_ms: 9,
            decision_reason: None,
            result: Some(ApprovalDecisionResult {
                action_id: "invite.create".into(),
                r#ref: ActionRefDto {
                    r#type: "invite".into(),
                    id: "iv".into(),
                },
                secret_once: None,
                expression_set: None,
            }),
            line: None,
        };
        let stored = serde_json::to_value(&executed).expect("serialize");
        assert_eq!(stored["result"]["actionId"], "invite.create");
        assert_eq!(stored["result"]["ref"]["type"], "invite");
        assert_eq!(stored["result"]["ref"]["id"], "iv");
        assert!(
            stored["result"].get("secretOnce").is_none(),
            "the persisted receipt has no one-time value: {stored}"
        );
        assert!(!stored.to_string().contains("secretOnce"), "{stored}");

        let replayed: ApprovalDecisionReceipt =
            serde_json::from_value(stored.clone()).expect("the stored receipt decodes back");
        assert_eq!(
            serde_json::to_value(&replayed).expect("re-serialize"),
            stored,
            "a replay answers byte-identically to the first call"
        );

        // …and when the link IS answered, it is answered beside the same ref.
        let mut live = executed;
        live.result.as_mut().expect("result").secret_once = Some(SecretOnceDto {
            kind: "invite_link".into(),
            value: "https://oort.example/join?code=Ab3-_x".into(),
            expires_at_ms: 11,
        });
        let answered = serde_json::to_value(&live).expect("serialize");
        assert_eq!(answered["result"]["secretOnce"]["kind"], "invite_link");
        assert_eq!(answered["result"]["secretOnce"]["expiresAtMs"], 11);
        assert_eq!(answered["result"]["ref"], stored["result"]["ref"]);
    }

    #[test]
    fn work_host_dto_omits_null_timestamps_like_swift() {
        let dto = WorkHostDto {
            id: "h".into(),
            workspace_id: "w".into(),
            scope: "workspace".into(),
            owner_member_id: "m".into(),
            host_type: "cloud".into(),
            display_name: "box".into(),
            public_key: Some("k".into()),
            capabilities: Some(serde_json::json!({"terminal_attach": true})),
            last_seen_at_ms: None,
            revoked_at_ms: None,
            created_at_ms: 7,
            online: false,
            folders: None,
            default_folder_id: None,
        };
        let json = serde_json::to_value(&dto).expect("serialize");
        assert!(json.get("folders").is_none());
        assert!(json.get("defaultFolderId").is_none());
        assert_eq!(json["ownerMemberId"], "m");
        assert_eq!(json["type"], "cloud", "`type` is not renamed to hostType");
        assert_eq!(json["capabilities"]["terminal_attach"], true);
        assert_eq!(json["createdAtMs"], 7);
        assert!(json.get("lastSeenAtMs").is_none());
        assert!(json.get("revokedAtMs").is_none());
    }

    #[test]
    fn work_session_dto_uses_swift_keys() {
        let dto = WorkSessionDto {
            id: "s".into(),
            workspace_id: "w".into(),
            channel_id: "c".into(),
            member_id: "m".into(),
            host_id: "h".into(),
            root_message_id: "r".into(),
            tool: "claude".into(),
            label: "run".into(),
            status: "running".into(),
            observation: "open".into(),
            observer_grant_count: 0,
            remote_attach_available: false,
            remote_display_available: true,
            control_started_at: None,
            started_at_ms: 5,
            ended_at_ms: None,
            exit_code: None,
            end_reason: None,
            resumed_from_session_id: None,
            origin: "host".into(),
            folder_label: None,
        };
        let json = serde_json::to_value(&dto).expect("serialize");
        assert_eq!(json["rootMessageId"], "r");
        assert_eq!(json["observerGrantCount"], 0);
        assert_eq!(json["remoteAttachAvailable"], false);
        // LIVE-1: a session can offer a screen and no terminal. The two booleans
        // are set opposite here on purpose — a DTO that folded them would make
        // this assertion pass while telling every client the wrong thing.
        assert_eq!(json["remoteDisplayAvailable"], true);
        assert_eq!(json["startedAtMs"], 5);
        assert!(json.get("endedAtMs").is_none());
        assert!(json.get("exitCode").is_none());
    }

    #[test]
    fn work_session_requests_are_closed_world() {
        let ok: CreateWorkSessionRequest = serde_json::from_value(serde_json::json!({
            "channelId": Uuid::nil(),
            "hostId": Uuid::nil(),
            "tool": "claude",
            "label": "run",
        }))
        .expect("known keys decode");
        assert_eq!(ok.tool, "claude");
        assert!(ok.control_id.is_none());

        let rejected: Result<CreateWorkSessionRequest, _> =
            serde_json::from_value(serde_json::json!({
                "channelId": Uuid::nil(),
                "hostId": Uuid::nil(),
                "tool": "claude",
                "label": "run",
                "labell": "typo",
            }));
        assert!(rejected.is_err(), "a typo must fail loudly");
    }

    #[test]
    fn enrollment_dto_uses_swift_keys() {
        let json = serde_json::to_value(ByocEnrollmentResponse {
            enrollment: ByocEnrollmentDto {
                provision_id: "p".into(),
                provider: "byoc".into(),
                state: "provisioning".into(),
                bootstrap_token: "t".into(),
                bootstrap_expires_at_ms: 9,
                register_url: "https://x/register".into(),
            },
        })
        .expect("serialize");
        assert_eq!(json["enrollment"]["provisionId"], "p");
        assert_eq!(json["enrollment"]["bootstrapToken"], "t");
        assert_eq!(json["enrollment"]["bootstrapExpiresAtMs"], 9);
        assert_eq!(json["enrollment"]["registerUrl"], "https://x/register");
    }

    /// The managed provision DTO, and the field that is deliberately not on it.
    #[test]
    fn a_managed_provision_never_carries_the_bootstrap_token() {
        let json = serde_json::to_value(CloudProvisionResponse {
            provision: CloudProvisionDto {
                provision_id: "p".into(),
                provider: "managed-substrate".into(),
                state: "provisioning".into(),
                instance_known: true,
                bootstrap_expires_at_ms: 9,
                register_url: "https://x/register".into(),
                replayed: false,
            },
        })
        .expect("serialize");
        assert_eq!(json["provision"]["provisionId"], "p");
        assert_eq!(json["provision"]["instanceKnown"], true);
        assert_eq!(json["provision"]["bootstrapExpiresAtMs"], 9);
        assert!(
            json["provision"].get("bootstrapToken").is_none(),
            "named regression: on the managed path momo boots the daemon itself, so the one-shot \
             credential travels in the instance's environment. Returning it here would put a host \
             credential through every proxy and client store between us and a caller that has no \
             use for it"
        );
    }

    #[test]
    fn message_dto_omits_null_optionals_like_swift() {
        let dto = MessageDto {
            id: "m".into(),
            channel_id: "c".into(),
            root_id: None,
            reply_to_id: None,
            reply_to: None,
            seq: 3,
            hlc_ts: 12,
            hlc_count: 0,
            author_member_id: "a".into(),
            message_type: "text".into(),
            body: Some("hi".into()),
            props: None,
            client_msg_id: None,
            created_at_ms: 99,
            state: None,
            edited_at_ms: None,
            deleted_at_ms: None,
            attachments: Vec::new(),
            thread: None,
            run_ended: false,
            sent_via: None,
            also_in_channel: false,
            refs: Vec::new(),
            resolved_refs: Vec::new(),
            not_delivered_to: Vec::new(),
        };
        let json = serde_json::to_value(&dto).expect("serialize");
        assert_eq!(json["seq"], 3);
        assert_eq!(json["hlcTs"], 12);
        assert_eq!(json["hlcCount"], 0);
        assert_eq!(json["authorMemberId"], "a");
        assert_eq!(json["type"], "text");
        assert_eq!(json["createdAtMs"], 99);
        assert!(json.get("rootId").is_none(), "nil optionals are omitted");
        assert!(json.get("props").is_none());
        assert!(json.get("state").is_none());
        assert!(json.get("thread").is_none());
        // B11 — a message nobody edited carries no `editedAtMs` at all. An
        // explicit `null` would be indistinguishable from "edited at an unknown
        // time" to a client that only checks for the key's presence.
        assert!(json.get("editedAtMs").is_none());
        assert!(json.get("deletedAtMs").is_none());
        // #1166 — `false` never crosses the wire. `endedRuns.ts` is built on
        // "absence is not an ending", and a `runEnded: false` would be the
        // first thing to tempt a reader into treating a silence as an answer.
        assert!(json.get("runEnded").is_none(), "{json}");
        // ADR-0216 D8 — a message sent through the app carries no marker key at all.
        assert!(json.get("sentVia").is_none(), "{json}");
        // ADR-0148 증보 — a message that was not also sent to the channel carries no
        // `alsoInChannel` key: `false` never crosses the wire, and a client reads `=== true`.
        assert!(json.get("alsoInChannel").is_none(), "{json}");
        // ADR-0226 D5 — messages without references omit both `refs` and `resolvedRefs`.
        assert!(json.get("refs").is_none(), "{json}");
        assert!(json.get("resolvedRefs").is_none(), "{json}");
        // ADR-0217 증보 2 — nor does one that every agent it names gets.
        assert!(json.get("notDeliveredTo").is_none(), "{json}");
    }

    /// The two B11 keys, once they exist, are camelCase millisecond integers —
    /// the spelling `clients/web`'s `Message` type already declares
    /// (`api.ts:144-198`, `editedAtMs?: number`).
    #[test]
    fn an_edited_message_reports_its_stamp_in_camel_case_milliseconds() {
        let json = serde_json::to_value(MessageDto {
            id: "m".into(),
            channel_id: "c".into(),
            root_id: None,
            reply_to_id: None,
            reply_to: None,
            seq: 3,
            hlc_ts: 12,
            hlc_count: 0,
            author_member_id: "a".into(),
            message_type: "text".into(),
            body: Some("hi".into()),
            props: None,
            client_msg_id: None,
            created_at_ms: 99,
            state: Some("edited".into()),
            edited_at_ms: Some(1_700_000_000_123),
            deleted_at_ms: None,
            attachments: Vec::new(),
            thread: None,
            run_ended: false,
            sent_via: Some("dev"),
            also_in_channel: true,
            refs: Vec::new(),
            resolved_refs: Vec::new(),
            not_delivered_to: Vec::new(),
        })
        .expect("serialize");
        assert_eq!(json["state"], "edited");
        assert_eq!(json["editedAtMs"], 1_700_000_000_123_i64);
        assert!(json.get("deletedAtMs").is_none());
        // ADR-0216 D8 — an edit keeps the marker, under its camelCase key.
        assert_eq!(json["sentVia"], "dev");
        // ADR-0148 증보 — and keeps 「대화에도 보내기」, which is only ever `true` when present.
        assert_eq!(json["alsoInChannel"], true);
    }

    #[test]
    fn login_response_uses_swift_camel_case_keys() {
        let json = serde_json::to_value(LoginResponse {
            access_token: "a".into(),
            refresh_token: "r".into(),
            member: MemberDto {
                id: "m".into(),
                workspace_id: "w".into(),
                kind: "human".into(),
                display_name: "Name".into(),
                handle: "name".into(),
            },
            realtime_web_socket_url: "ws://host/connection/websocket".into(),
        })
        .expect("serialize");
        assert_eq!(json["accessToken"], "a");
        assert_eq!(json["refreshToken"], "r");
        assert_eq!(
            json["realtimeWebSocketUrl"],
            "ws://host/connection/websocket"
        );
        assert_eq!(json["member"]["workspaceId"], "w");
        assert_eq!(json["member"]["displayName"], "Name");
    }

    #[test]
    fn send_request_is_closed_world() {
        let ok: Result<SendMessageRequest, _> = serde_json::from_value(serde_json::json!({
            "clientMsgId": Uuid::nil(),
            "type": "text",
            "body": "hello",
            "props": {"k": "v"},
        }));
        let ok = ok.expect("known keys decode");
        assert_eq!(ok.body.as_deref(), Some("hello"));
        assert_eq!(ok.props.unwrap().get("k").map(String::as_str), Some("v"));

        let rejected: Result<SendMessageRequest, _> = serde_json::from_value(serde_json::json!({
            "clientMsgId": Uuid::nil(),
            // ADR-0134 D1: a typo must fail loudly, not be silently dropped.
            "routting": {"model": "x"},
        }));
        assert!(rejected.is_err(), "unknown key must be rejected");
    }

    #[test]
    fn login_request_accepts_both_admin_secret_spellings() {
        let camel: LoginRequest = serde_json::from_value(serde_json::json!({
            "email": "a@b.c", "password": "p", "platformAdminSecret": "s",
        }))
        .expect("camelCase");
        assert_eq!(camel.platform_admin_secret.as_deref(), Some("s"));
        let snake: LoginRequest = serde_json::from_value(serde_json::json!({
            "email": "a@b.c", "password": "p", "platform_admin_secret": "s",
        }))
        .expect("snake_case");
        assert_eq!(snake.platform_admin_secret.as_deref(), Some("s"));
    }

    #[test]
    fn refresh_dtos_use_swift_keys() {
        let request: RefreshRequest =
            serde_json::from_value(serde_json::json!({"refreshToken": "r"})).expect("decode");
        assert_eq!(request.refresh_token, "r");
        assert!(request.device_proof.is_none(), "a browser sends no proof");
        let proven: RefreshRequest = serde_json::from_value(serde_json::json!({
            "refreshToken": "r",
            "deviceProof": {
                "publicKey": "k",
                "nonce": "00000000-0000-0000-0000-000000000001",
                "signedAtMs": 1,
                "signature": "s"
            }
        }))
        .expect("decode a proof");
        let proof = proven.device_proof.expect("proof");
        assert_eq!(proof.public_key, "k");
        assert_eq!(proof.signed_at_ms, 1);
        assert_eq!(proof.signature, "s");

        let json = serde_json::to_value(RefreshResponse {
            access_token: "a".into(),
            refresh_token: "r2".into(),
        })
        .expect("serialize");
        assert_eq!(json["accessToken"], "a");
        assert_eq!(json["refreshToken"], "r2");
    }

    #[test]
    fn logout_body_is_optional_in_every_shape() {
        // Swift decodes the body with `try?`: an empty object, a null, or an
        // absent refreshToken all mean "revoke the access token only".
        let empty: LogoutRequest =
            serde_json::from_value(serde_json::json!({})).expect("empty object");
        assert_eq!(empty.refresh_token, None);
        let null: LogoutRequest =
            serde_json::from_value(serde_json::json!({"refreshToken": null})).expect("null");
        assert_eq!(null.refresh_token, None);
        let given: LogoutRequest =
            serde_json::from_value(serde_json::json!({"refreshToken": "r"})).expect("given");
        assert_eq!(given.refresh_token.as_deref(), Some("r"));
    }

    #[test]
    fn logout_response_uses_swift_keys() {
        let json = serde_json::to_value(LogoutResponse {
            status: "ok",
            revoked_access: true,
            revoked_refresh: false,
            already_revoked: false,
        })
        .expect("serialize");
        assert_eq!(json["status"], "ok");
        assert_eq!(json["revokedAccess"], true);
        assert_eq!(json["revokedRefresh"], false);
        assert_eq!(json["alreadyRevoked"], false);
    }

    #[test]
    fn history_query_parses_leniently() {
        let query = HistoryQuery {
            limit: Some("25".into()),
            before: Some("nonsense".into()),
            after: None,
        };
        assert_eq!(query.limit(), Some(25));
        assert_eq!(query.before(), None, "garbage cursor is ignored, not a 400");
        assert_eq!(query.after(), None);
    }

    /// The B1.2 read-state DTOs are the API's snake_case island. Renaming them
    /// to the camelCase every neighbouring DTO uses would break every shipped
    /// client silently — the keys simply would not be found.
    #[test]
    fn read_state_dtos_stay_snake_case() {
        let json = serde_json::to_value(ReadStateListResponseDto {
            read_states: vec![ReadStateRowDto {
                state: ReadStateDto {
                    channel_id: "c".into(),
                    last_read_seq: 1,
                    latest_seq: 2,
                    unread_count: 1,
                    mention_count: 0,
                    marked_unread_before_seq: None,
                },
                latest_readable_seq: 2,
                closed_at_seq: None,
                followed_unread_reply_count: 3,
                history_from_seq: None,
            }],
        })
        .expect("serialize");
        assert!(json.get("read_states").is_some(), "{json}");
        assert!(json.get("readStates").is_none(), "{json}");
        assert_eq!(json["read_states"][0]["channel_id"], "c");
        assert_eq!(json["read_states"][0]["last_read_seq"], 1);
        assert!(
            json["read_states"][0]
                .get("marked_unread_before_seq")
                .is_some(),
            "the mark key is always present: {json}"
        );
        assert!(json["read_states"][0]["marked_unread_before_seq"].is_null());
        // ADR-0177 증보 D8 (#4227): the two additions keep the island's snake_case and are always
        // present — `closed_at_seq` is an explicit null, not an omitted key.
        assert_eq!(json["read_states"][0]["latest_readable_seq"], 2);
        assert!(
            json["read_states"][0].get("closed_at_seq").is_some(),
            "closed_at_seq is a key even when the caller has not closed the DM: {json}"
        );
        assert!(json["read_states"][0]["closed_at_seq"].is_null());
        assert!(
            json["read_states"][0].get("closedAtSeq").is_none(),
            "{json}"
        );
        // `flatten` keeps the row flat: the cursor fields are siblings, not nested under `state`.
        assert!(json["read_states"][0].get("state").is_none(), "{json}");
        // ADR-0124 증보 4 (#5667): exactly one key more, snake_case like its siblings; every other key
        // and value of the row is what it was.
        assert_eq!(
            json["read_states"][0],
            serde_json::json!({
                "channel_id": "c",
                "last_read_seq": 1,
                "latest_seq": 2,
                "unread_count": 1,
                "mention_count": 0,
                "marked_unread_before_seq": null,
                "latest_readable_seq": 2,
                "closed_at_seq": null,
                "followed_unread_reply_count": 3,
                // ADR-0177 증보 D18 (#5822): an explicit null, never an omitted key (D21).
                "history_from_seq": null,
            }),
        );
    }

    /// ADR-0177 증보 D7 (#4227): the closure body is exactly `{ "seenSeq": <integer> }`.
    #[test]
    fn dm_closure_request_takes_only_a_camel_case_integer_seen_seq() {
        let ok: PutDmClosureRequestDto =
            serde_json::from_value(serde_json::json!({"seenSeq": 7})).expect("decode");
        assert_eq!(ok.seen_seq, 7);
        let zero: PutDmClosureRequestDto =
            serde_json::from_value(serde_json::json!({"seenSeq": 0})).expect("decode");
        assert_eq!(zero.seen_seq, 0);
        for bad in [
            serde_json::json!({}),
            serde_json::json!({"seen_seq": 7}),
            serde_json::json!({"seenSeq": "7"}),
            serde_json::json!({"seenSeq": 1.5}),
            serde_json::json!({"seenSeq": null}),
            serde_json::json!({"seenSeq": 7, "channelId": "x"}),
            // A struct derived from serde reads a sequence positionally: `[1]` must not become 1.
            serde_json::json!([1]),
            serde_json::json!([]),
            serde_json::json!([1, 2]),
            serde_json::json!(7),
        ] {
            assert!(
                serde_json::from_value::<PutDmClosureRequestDto>(bad.clone()).is_err(),
                "{bad} must not decode"
            );
        }
        // A `Value` cannot hold two equal keys, so the repeated key is a text case.
        for bad in [
            r#"{"seenSeq":1,"seenSeq":2}"#,
            r#"{"seenSeq":1,"seenSeq":1}"#,
            r#"[1]"#,
            r#"{"seenSeq":5.0}"#,
            r#"{"seenSeq":1e2}"#,
        ] {
            assert!(
                serde_json::from_str::<PutDmClosureRequestDto>(bad).is_err(),
                "{bad} must not decode"
            );
        }
        assert_eq!(
            serde_json::from_str::<PutDmClosureRequestDto>(r#"{"seenSeq":9223372036854775807}"#)
                .expect("i64::MAX decodes")
                .seen_seq,
            i64::MAX
        );
    }

    #[test]
    fn unknown_read_intent_is_rejected_and_absent_is_background() {
        let unknown: Result<UpdateReadStateRequestDto, _> = serde_json::from_value(
            serde_json::json!({"last_read_seq": 1, "read_intent": "stale_flush"}),
        );
        assert!(
            unknown.is_err(),
            "a typo'd intent must not silently become background"
        );

        let absent: UpdateReadStateRequestDto =
            serde_json::from_value(serde_json::json!({"last_read_seq": 1})).expect("decode");
        assert_eq!(absent.read_intent, None);
        assert_eq!(
            absent.read_intent.map(ReadIntent::from).unwrap_or_default(),
            ReadIntent::Background
        );

        let open: UpdateReadStateRequestDto = serde_json::from_value(serde_json::json!({
            "last_read_seq": 1,
            "read_intent": "explicit_open",
            "mark_unread_before_seq": 3,
        }))
        .expect("decode");
        assert_eq!(open.read_intent, Some(ReadIntentDto::ExplicitOpen));
        assert_eq!(open.mark_unread_before_seq, Some(3));
    }

    #[test]
    fn search_query_parses_leniently_like_history() {
        let query = SearchQuery {
            q: Some("needle".into()),
            limit: Some("nonsense".into()),
            ..Default::default()
        };
        assert_eq!(
            query.limit(),
            None,
            "garbage limit falls back to the default"
        );
        let sized = SearchQuery {
            limit: Some("7".into()),
            ..Default::default()
        };
        assert_eq!(sized.limit(), Some(7));
    }

    /// `channel=` is the one query parameter here that is *not* parsed leniently
    /// past a malformed value: an unusable channel changes which rows come back,
    /// so it is a 400 rather than a silent widening to the workspace.
    #[test]
    fn a_malformed_channel_scope_is_refused_while_a_blank_one_widens() {
        let query = |channel: Option<&str>| SearchQuery {
            q: Some("needle".into()),
            channel: channel.map(str::to_string),
            ..Default::default()
        };
        let channel = Uuid::from_u128(0xc0ffee);
        assert_eq!(query(None).scope(), Ok(SearchScope::Workspace));
        assert_eq!(query(Some("  ")).scope(), Ok(SearchScope::Workspace));
        assert_eq!(
            query(Some(&format!(" {channel} "))).scope(),
            Ok(SearchScope::Channel(channel)),
            "a query string is whitespace-prone; the id inside it is the scope"
        );
        assert!(query(Some("42")).scope().is_err());
        assert!(query(Some(&format!("{channel}x"))).scope().is_err());
    }

    /// Swift's hand-written join decoder accepts two spellings of `displayName`
    /// and three of `timeZone`. A form that posts the snake_case one must not
    /// create a member with an empty display name.
    #[test]
    fn the_join_request_accepts_every_spelling_swift_accepts() {
        let camel: JoinRequest = serde_json::from_value(serde_json::json!({
            "code": "abc",
            "email": "ada@example.com",
            "displayName": "Ada",
            "timeZone": "Asia/Seoul",
            "password": "hunter2-hunter2",
        }))
        .expect("camelCase decodes");
        assert_eq!(camel.display_name, "Ada");
        assert_eq!(camel.time_zone.as_deref(), Some("Asia/Seoul"));

        let snake: JoinRequest = serde_json::from_value(serde_json::json!({
            "code": "abc",
            "email": "ada@example.com",
            "display_name": "Ada",
            "time_zone": "Asia/Seoul",
        }))
        .expect("snake_case decodes");
        assert_eq!(snake.display_name, "Ada");
        assert_eq!(snake.time_zone.as_deref(), Some("Asia/Seoul"));

        let tz: JoinRequest = serde_json::from_value(serde_json::json!({
            "code": "abc",
            "email": "ada@example.com",
            "displayName": "Ada",
            "tz": "Asia/Seoul",
        }))
        .expect("the third timeZone spelling decodes");
        assert_eq!(tz.time_zone.as_deref(), Some("Asia/Seoul"));

        // Absent display name decodes to "" so the validator answers 400 with
        // Swift's wording, rather than serde answering with its own.
        let bare: JoinRequest = serde_json::from_value(serde_json::json!({
            "code": "abc",
            "email": "ada@example.com",
        }))
        .expect("an absent display name is a validation problem, not a decode one");
        assert_eq!(bare.display_name, "");
        assert!(bare.password.is_none());
        assert!(bare.handle.is_none());

        // A public onboarding form may carry extra keys; Swift ignores them.
        assert!(
            serde_json::from_value::<JoinRequest>(serde_json::json!({
                "code": "abc",
                "email": "ada@example.com",
                "displayName": "Ada",
                "utmSource": "newsletter",
            }))
            .is_ok(),
            "an unknown key must not 400 a request the Swift server accepts"
        );
    }

    /// The response carries the redemption record and never the code that
    /// produced it.
    #[test]
    fn the_join_response_omits_nothing_the_client_needs_and_carries_no_code() {
        let json = serde_json::to_value(JoinResponse {
            access_token: "access".into(),
            refresh_token: "refresh".into(),
            workspace_id: "ws".into(),
            member: MemberDto {
                id: "m".into(),
                workspace_id: "ws".into(),
                kind: "human".into(),
                display_name: "Ada".into(),
                handle: "ada".into(),
            },
            realtime_web_socket_url: "ws://localhost:8000/connection/websocket".into(),
            memberships: vec![JoinMembershipDto {
                id: "ms".into(),
                channel_id: "c".into(),
                role: "member".into(),
            }],
            invite: InviteCodeDto {
                id: "i".into(),
                workspace_id: "ws".into(),
                code_preview: "aB3-x9".into(),
                role: "member".into(),
                max_uses: 5,
                used_count: 1,
                expires_at_ms: 1_700_000_000_000,
                revoked_at_ms: None,
                revoked_by: None,
                revocation_reason: None,
                created_by: "o".into(),
                created_at_ms: 1_600_000_000_000,
                updated_at_ms: 1_600_000_000_000,
            },
            redemption_id: "r".into(),
            created_member: true,
        })
        .expect("serialize");
        assert_eq!(json["accessToken"], "access");
        assert_eq!(json["createdMember"], serde_json::json!(true));
        assert_eq!(json["memberships"][0]["channelId"], "c");
        assert_eq!(json["redemptionId"], "r");
        assert_eq!(json["invite"]["codePreview"], "aB3-x9");
        assert!(
            json["invite"].get("code").is_none(),
            "the raw code leaves the server exactly once, from the create call: {json}"
        );
    }

    /// ADR-0185 E1 — camelCase body, closed world. Slug is not writable here.
    #[test]
    fn workspace_rename_request_is_camel_case_and_closed() {
        let body: RenameWorkspaceRequest = serde_json::from_value(serde_json::json!({
            "name": "  내 팀  ",
            "updatedAtMs": 1_700_000_000_123_i64,
        }))
        .expect("camelCase decodes");
        assert_eq!(body.name, "  내 팀  ");
        assert_eq!(body.updated_at_ms, 1_700_000_000_123);

        assert!(
            serde_json::from_value::<RenameWorkspaceRequest>(serde_json::json!({
                "name": "내 팀",
                "updated_at_ms": 1
            }))
            .is_err(),
            "snake_case is not an alias on this surface"
        );
        for smuggled in [
            serde_json::json!({"name": "내 팀", "updatedAtMs": 1, "slug": "stolen"}),
            serde_json::json!({"name": "내 팀", "updatedAtMs": 1, "id": "x"}),
        ] {
            assert!(
                serde_json::from_value::<RenameWorkspaceRequest>(smuggled.clone()).is_err(),
                "unknown key must not decode: {smuggled}"
            );
        }
    }

    /// #1873 — camelCase body, closed world. A snake_case alias or a smuggled
    /// handle/role/avatar key must not decode: those fields are out of scope.
    #[test]
    fn self_rename_request_is_camel_case_and_closed() {
        let body: RenameSelfMemberRequest =
            serde_json::from_value(serde_json::json!({"displayName": "  멤버 A  "}))
                .expect("camelCase decodes");
        assert_eq!(body.display_name.as_deref(), Some("  멤버 A  "));
        assert_eq!(body.handle, None);

        let handle_only: RenameSelfMemberRequest =
            serde_json::from_value(serde_json::json!({"handle": "member-a"}))
                .expect("handle-only decodes");
        assert_eq!(handle_only.handle.as_deref(), Some("member-a"));
        assert_eq!(handle_only.display_name, None);

        assert!(
            serde_json::from_value::<RenameSelfMemberRequest>(serde_json::json!({
                "display_name": "멤버 A"
            }))
            .is_err(),
            "snake_case is not an alias on this surface"
        );
        for smuggled in [
            serde_json::json!({"displayName": "멤버 A", "role": "owner"}),
            serde_json::json!({"displayName": "멤버 A", "avatarUrl": "https://example.invalid/a.png"}),
        ] {
            assert!(
                serde_json::from_value::<RenameSelfMemberRequest>(smuggled.clone()).is_err(),
                "unknown key must not decode: {smuggled}"
            );
        }
    }

    #[test]
    fn self_rename_response_is_the_member_envelope() {
        let json = serde_json::to_value(SelfMemberResponse {
            member: MemberDto {
                id: "m".into(),
                workspace_id: "w".into(),
                kind: "human".into(),
                display_name: "멤버 A".into(),
                handle: "member-a".into(),
            },
        })
        .expect("serialize");
        assert_eq!(json["member"]["displayName"], "멤버 A");
        assert_eq!(json["member"]["handle"], "member-a");
        assert_eq!(json["member"]["kind"], "human");
        assert!(json.get("handle").is_none(), "{json}");
    }

    #[test]
    fn reminder_create_is_closed_world_camel_case() {
        let parsed: CreateReminderRequest = serde_json::from_value(serde_json::json!({
            "channelId": "c",
            "messageId": "m",
            "dueAtMs": 1,
            "note": "later"
        }))
        .expect("parse");
        assert_eq!(parsed.channel_id, "c");
        assert_eq!(parsed.due_at_ms, 1);
        assert_eq!(parsed.note.as_deref(), Some("later"));
        assert!(
            serde_json::from_value::<CreateReminderRequest>(serde_json::json!({
                "channelId": "c",
                "messageId": "m",
                "dueAtMs": 1,
                "memberId": "stolen"
            }))
            .is_err()
        );
    }

    #[test]
    fn reminder_patch_refuses_unknown_keys() {
        let snooze: UpdateReminderRequest =
            serde_json::from_value(serde_json::json!({"dueAtMs": 9})).expect("snooze");
        assert_eq!(snooze.due_at_ms, Some(9));
        assert_eq!(snooze.completed, None);
        let done: UpdateReminderRequest =
            serde_json::from_value(serde_json::json!({"completed": true})).expect("done");
        assert_eq!(done.completed, Some(true));
        assert!(serde_json::from_value::<UpdateReminderRequest>(
            serde_json::json!({"dueAtMs": 9, "note": "no"})
        )
        .is_err());
    }

    #[test]
    fn reminder_list_omits_next_cursor_when_absent() {
        let json = serde_json::to_value(ReminderListResponse {
            reminders: Vec::new(),
            next_cursor: None,
        })
        .expect("serialize");
        assert!(json.get("nextCursor").is_none(), "{json}");
        assert_eq!(json["reminders"], serde_json::json!([]));
    }

    #[test]
    fn presence_put_is_closed_world_and_has_no_owner_field() {
        let legacy: SetPresenceRequest =
            serde_json::from_value(serde_json::json!({"status": "dnd"})).expect("legacy");
        assert_eq!(legacy.status, "dnd");
        assert!(matches!(legacy.status_emoji, OptionalPatch::Absent));
        assert!(matches!(legacy.status_text, OptionalPatch::Absent));
        assert!(matches!(legacy.status_expires_at_ms, OptionalPatch::Absent));

        let patched: SetPresenceRequest = serde_json::from_value(serde_json::json!({
            "status": "away",
            "statusEmoji": "📅",
            "statusText": "회의 중",
            "statusExpiresAtMs": 1
        }))
        .expect("patch");
        assert_eq!(patched.status, "away");
        assert!(matches!(
            patched.status_emoji,
            OptionalPatch::Set(Some(ref value)) if value == "📅"
        ));
        assert!(matches!(
            patched.status_text,
            OptionalPatch::Set(Some(ref value)) if value == "회의 중"
        ));
        assert!(matches!(
            patched.status_expires_at_ms,
            OptionalPatch::Set(Some(1))
        ));

        assert!(
            serde_json::from_value::<SetPresenceRequest>(serde_json::json!({
                "status": "auto",
                "memberId": "stolen"
            }))
            .is_err(),
            "a memberId in the body is a smuggled owner"
        );
    }
}

// ---------------------------------------------------------------------------
// #3500 (ADR-0197 M1) — personal cloud box
// ---------------------------------------------------------------------------

/// `POST /cloud-boxes/{box}/keep-awake`. `enabled: false` clears the deadline;
/// `hours` defaults to the box's own maximum (12 by default).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudBoxKeepAwakeRequest {
    pub enabled: bool,
    #[serde(default)]
    pub hours: Option<i32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxLimitsDto {
    pub cpu_millis: i32,
    pub memory_mb: i32,
    pub disk_gb: i32,
    pub pids: i32,
    pub idle_minutes: i32,
    pub stopped_delete_days: i32,
    pub keep_awake_max_hours: i32,
}

/// One box. State, limits and times only: the server holds nothing else about a
/// box (no credential, host key, login state or terminal content exists to show).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxDto {
    pub id: String,
    pub member_id: String,
    /// `creating` | `running` | `idle` | `stopped` | `deleting` | `delete_failed` | `deleted`.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_reason: Option<String>,
    pub limits: CloudBoxLimitsDto,
    pub created_at_ms: i64,
    pub state_changed_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_since_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_awake_until_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_attached_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct CloudBoxListResponse {
    pub boxes: Vec<CloudBoxDto>,
}

/// `GET /cloud-boxes/mine`: the caller's live box, or `null`.
#[derive(Debug, Serialize)]
pub struct CloudBoxMineResponse {
    #[serde(rename = "box")]
    pub cloud_box: Option<CloudBoxDto>,
}

// ---------------------------------------------------------------------------
// #3505 (ADR-0197 M2) — the box runner
// ---------------------------------------------------------------------------

/// `POST /cloud-box-runners`: register the workspace's runner. A name and nothing
/// else (D2: what the runner runs is fixed in the runner's own configuration).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudBoxRunnerRegisterRequest {
    pub name: String,
}

/// One runner. Identity and times only: the credential's hash is not selected and
/// its plaintext exists only in [`CloudBoxRunnerCredentialResponse`].
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxRunnerDto {
    pub id: String,
    pub name: String,
    /// First 8 bytes of the credential hash, hex: lets the operator tell which
    /// credential a runner holds without revealing it.
    pub credential_fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registered_by: Option<String>,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotated_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

/// Registration and rotation answer: the runner and its credential, **once**.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxRunnerCredentialResponse {
    pub runner: CloudBoxRunnerDto,
    pub credential: String,
}

#[derive(Debug, Serialize)]
pub struct CloudBoxRunnerListResponse {
    pub runners: Vec<CloudBoxRunnerDto>,
}

/// `POST /cloud-box-runner/claim`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudBoxRunnerClaimRequest {
    #[serde(default)]
    pub limit: Option<i64>,
}

/// The four limits of a `create` (the only payload a control has).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxControlLimitsDto {
    pub cpu_millis: i32,
    pub memory_mb: i32,
    pub disk_gb: i32,
    pub pids: i32,
}

/// One control as the runner receives it: verb, box, the lease to send back, and
/// for `create` the limits. No image, command, mount, network profile or env field
/// exists to be sent.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxControlDto {
    pub id: String,
    pub lease_id: String,
    pub attempts: i32,
    pub seq: i64,
    pub box_id: String,
    pub verb: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limits: Option<CloudBoxControlLimitsDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxRunnerClaimResponse {
    pub controls: Vec<CloudBoxControlDto>,
    /// Controls this poll gave up on (attempts exhausted) instead of re-issuing.
    pub poisoned: Vec<String>,
}

/// The runner's own check after a `delete` (D10).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudBoxDeletionReportRequest {
    pub container_absent: bool,
    pub volume_absent: bool,
}

/// `POST /cloud-box-runner/controls/{control}/complete`. Closed: the lease and
/// attempt it was handed, whether it worked, and — by verb — one observed word or
/// the deletion report. Any other field is a 422.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudBoxRunnerCompleteRequest {
    pub lease_id: uuid::Uuid,
    pub attempts: i32,
    pub ok: bool,
    /// `running` | `stopped` | `absent` — `status` controls only.
    #[serde(default)]
    pub observed: Option<String>,
    #[serde(default)]
    pub deletion: Option<CloudBoxDeletionReportRequest>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxRunnerCompleteResponse {
    /// The box's state after the report, when the verb moves state.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub box_state: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBoxReconcileEntryDto {
    pub box_id: String,
    pub state: &'static str,
}

/// `GET /cloud-box-runner/boxes`: the list the runner's local volumes are checked
/// against. Ids and states.
#[derive(Debug, Serialize)]
pub struct CloudBoxReconcileResponse {
    pub boxes: Vec<CloudBoxReconcileEntryDto>,
}

// ---------------------------------------------------------------------------
// developer tokens — `/v1/workspaces/{ws}/dev-access…` (ADR-0216 D2·D3·D6-가·D7, #4660)
//
// The secret leaves the server once, in `CreateDevCredentialResponse.token`, answered
// `no-store`. No other struct here has a field for it, for its hash, or for the channel ids
// a token is limited to — only whether there is a limit. The two structs that hold a secret
// (the request's current password, the response's token) write their `Debug` by hand and
// redact it, so a `{:?}` in a log line cannot print one.
// ---------------------------------------------------------------------------

/// `GET …/dev-access`: the workspace switch (D3), scope ceiling (증보 D16), and what
/// they mean for the caller.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevAccessPolicyResponse {
    /// `admins` | `members` | `off` (absent in DB = `members`, 증보 D13).
    pub policy: &'static str,
    /// Scopes currently allowed by the workspace ceiling (absent in DB = all `dev:` scopes).
    /// Always includes `dev:identity`.
    pub allowed_scopes: Vec<String>,
    /// 「게스트의 연결 허용」 (증보 D16 · D29; absent in DB = `true`).
    pub guests_allowed: bool,
    /// The caller's role is one the switch (and, for a guest, 「게스트의 연결 허용」) admits,
    /// so the create button is live.
    pub can_create: bool,
    /// Owner or admin: may update policy/cap, list every member's credentials and revoke down the ladder.
    pub can_manage_all: bool,
}

/// `PATCH …/dev-access` (ADR-0216 D3 · 증보 D16, #6695). Closed: any unknown key is a 400.
///
/// Both fields are optional, at least one must be provided, and an explicit `null` is a 400
/// (never quietly treated as omitted or reset).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateDevAccessPolicyRequest {
    /// `admins` | `members` | `off`. Omitted = unchanged; explicit `null` = 400.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub policy: OptionalPatch<String>,
    /// Allowed scope ceiling. Omitted = unchanged; explicit `null`, `[]`, missing
    /// `dev:identity`, or unknown/reserved scope = 400.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub allowed_scopes: OptionalPatch<Vec<String>>,
    /// 「게스트의 연결 허용」 (증보 D16 · D29). Omitted = unchanged; explicit `null` = 400.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub guests_allowed: OptionalPatch<bool>,
}

/// `PATCH …/dev-access` 200 response: the updated policy/cap/guest toggle and how many
/// live developer token rows were revoked in the same transaction on narrowing.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDevAccessPolicyResponse {
    pub policy: &'static str,
    pub allowed_scopes: Vec<String>,
    pub guests_allowed: bool,
    pub revoked_tokens: u64,
}

/// Policy snapshot (`policy` + effective `allowedScopes` + `guestsAllowed`) carried by
/// `POST …/dev-access/preview` for both the current and proposed states.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevAccessPolicySnapshotDto {
    pub policy: &'static str,
    pub allowed_scopes: Vec<String>,
    pub guests_allowed: bool,
}

/// `POST …/dev-access/preview` 200 response: read-only impact preview comparing the
/// workspace's current policy against a proposed `PATCH …/dev-access` update
/// (ADR-0216 D13 · D16 · D29). Carries only policy snapshots and aggregate counts —
/// never secrets, credential ids, member ids, or channel ids.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevAccessPolicyPreviewResponse {
    pub current: DevAccessPolicySnapshotDto,
    pub proposed: DevAccessPolicySnapshotDto,
    /// Total live developer connections (`card` + `session` lineages) evaluated across
    /// the whole workspace.
    pub total_connections: u64,
    /// Live connections with no access loss under the proposed policy.
    pub unchanged_connections: u64,
    /// Live connections that stay admitted but lose one or more currently-effective scopes.
    /// A connection losing multiple scopes is counted once.
    pub partially_blocked_connections: u64,
    /// Live connections that become denied on next request without being revoked
    /// (e.g., guests when `guestsAllowed` turns off).
    pub suspended_connections: u64,
    /// Live connections that would be permanently revoked on switch narrowing.
    pub revoked_connections: u64,
    /// Exact count of developer `token` rows (`card`, `access`, `refresh`) that
    /// `PATCH …/dev-access` would revoke in the same transaction (matches `revokedTokens`).
    pub revoked_tokens: u64,
    /// Exact count of approved, unconsumed `dev_login_authorization` codes that
    /// `PATCH …/dev-access` would burn in the same transaction.
    pub revoked_pending_logins: u64,
}

/// `POST …/dev-access/credentials` (D6-가). Closed: any other key is a 400.
///
/// The optional fields tell "omitted" (the default) from an explicit `null` (a 400):
/// `expiresInDays: null` must not quietly become 30 days, `channelIds: null` must not
/// quietly become "every channel", `projectId: null` must not quietly become a connection that
/// is not narrowed, and `scopes: null` is refused for the same reason.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateDevCredentialRequest {
    /// 1..=80 characters after trimming, no control characters.
    pub name: String,
    /// `claude_code` | `codex` | `cli` | `other` | `grok_build` | `antigravity` — what the
    /// maker says it is for, never a verified fact.
    pub tool: String,
    /// Omitted = the 「읽기만」 preset. `dev:identity` is always added.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub scopes: OptionalPatch<Vec<String>>,
    /// Omitted = no channel restriction; otherwise 1..=50 channels the caller is in.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub channel_ids: OptionalPatch<Vec<Uuid>>,
    /// Omitted = it reaches no project; otherwise the one project it reaches, which the caller is in
    /// (ADR-0236 D9). Only work scopes, and no `channelIds` beside it.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub project_id: OptionalPatch<String>,
    /// Omitted = 30; otherwise a whole number of days, 1..=90.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub expires_in_days: OptionalPatch<i64>,
    /// Re-entered on every issuance (D6-가 2). Never logged, never stored, never echoed.
    pub current_password: String,
}

impl std::fmt::Debug for CreateDevCredentialRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CreateDevCredentialRequest")
            .field("name", &self.name)
            .field("tool", &self.tool)
            .field("scopes", &self.scopes)
            .field("channel_ids", &self.channel_ids)
            .field("project_id", &self.project_id)
            .field("expires_in_days", &self.expires_in_days)
            .field("current_password", &"<redacted>")
            .finish()
    }
}

/// The 201 of `POST …/dev-access/credentials`. `token` is the only copy of the secret that
/// ever leaves the server; there is no route that shows it again.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDevCredentialResponse {
    pub id: String,
    /// Always `card` here (a login session is opened by the browser approval, #4700).
    pub kind: &'static str,
    pub name: String,
    pub tool: &'static str,
    pub scopes: Vec<String>,
    /// Echoes the caller's own choice back once; the list never shows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_ids: Option<Vec<String>>,
    /// The caller's own choice, like `channelIds`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    /// `momo_dev_v1.<workspace>.<secret>` — shown once.
    pub token: String,
}

impl std::fmt::Debug for CreateDevCredentialResponse {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CreateDevCredentialResponse")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("name", &self.name)
            .field("tool", &self.tool)
            .field("scopes", &self.scopes)
            .field("channel_ids", &self.channel_ids)
            .field("project_id", &self.project_id)
            .field("created_at_ms", &self.created_at_ms)
            .field("expires_at_ms", &self.expires_at_ms)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// `GET …/dev-access/credentials[?scope=all]`.
#[derive(Debug, Default, Deserialize)]
pub struct DevCredentialListQuery {
    /// Absent = the caller's own; `all` = the workspace's (owner/admin). Anything else is a 400.
    #[serde(default)]
    pub scope: Option<String>,
}

/// One credential in the list: a card, or a login lineage (`id` is then the lineage id).
/// No secret, no hash, no channel ids or channel names.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCredentialDto {
    pub id: String,
    pub member_id: String,
    /// `card` | `session`.
    pub kind: &'static str,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// Scopes granted to this credential (unchanged when the workspace cap narrows).
    pub scopes: Vec<String>,
    /// Subset of `scopes` currently blocked by the workspace's `allowedScopes` ceiling or the
    /// owner's role ceiling (ADR-0216 D15~D16 · D26). Matches `GET …/dev-access/self`'s
    /// `cappedScopes`; empty when none of the credential's scopes are blocked.
    pub capped_scopes: Vec<String>,
    pub channel_restricted: bool,
    /// Present and true when it reaches one project (ADR-0236 D9). Everyone who may list it sees this much.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub project_restricted: bool,
    /// Which one: on the caller's own connections only. An admin who is not in a project learns neither
    /// its name nor its id here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    pub created_at_ms: i64,
    /// Never on someone else's connection to a project: its work leaves no times for others (ADR-0236 D8).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at_ms: Option<i64>,
    /// Only there, instead of the time: whether nobody used it for more than 30 days.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unused_over_30_days: Option<bool>,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lineage_expires_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct DevCredentialListResponse {
    pub credentials: Vec<DevCredentialDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCredentialCall {
    pub name: String,
    pub result: String,
    /// Absent on someone else's connection to a project: when it was used is its owner's alone to read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub called_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct DevCredentialCallsResponse {
    pub calls: Vec<DevCredentialCall>,
}

/// `DELETE …/dev-access/credentials/{id}` and `DELETE …/dev-access/self` (both idempotent).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeDevCredentialResponse {
    pub id: String,
    /// `card` | `session`.
    pub kind: &'static str,
    /// `false` when it had already ended (a repeated call, or a sweep got there first).
    pub revoked_now: bool,
}

/// `POST …/dev-access/credentials/revoke-member` (증보 D25). Closed: an unknown key is a 400.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeMemberDevCredentialsRequest {
    pub member_id: String,
}

/// The counts one member-wide revoke ended now (0 and 0 on a repeat).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeMemberDevCredentialsResponse {
    pub member_id: String,
    /// Developer `token` rows (a card is one, a login lineage two).
    pub revoked_tokens: u64,
    /// Browser-login codes approved and not yet exchanged.
    pub revoked_pending_logins: u64,
}

/// `GET …/dev-access/self` (L1, `oort whoami`): the calling developer token itself.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevAccessSelfResponse {
    /// The list's id for this credential: the card, or the login lineage.
    pub id: String,
    /// `card` | `session`.
    pub kind: &'static str,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub workspace_id: String,
    pub member_id: String,
    /// Scopes granted to this credential (`dev:*`, always including `dev:identity`).
    pub scopes: Vec<String>,
    /// Subset of `scopes` currently blocked by the workspace's scope ceiling (ADR-0216 증보 D16).
    /// Empty when none of this credential's scopes are capped.
    pub capped_scopes: Vec<String>,
    pub channel_restricted: bool,
    /// The one project this connection reaches (ADR-0236 D9); absent = none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    pub created_at_ms: i64,
    /// This token's own expiry (a login session's access half: minutes).
    pub expires_at_ms: i64,
    /// The use before this one; absent on a first use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at_ms: Option<i64>,
    /// A login session's absolute cap (approval + 90 days).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lineage_expires_at_ms: Option<i64>,
}

// ---------------------------------------------------------------------------
// developer login — `/v1/workspaces/{ws}/dev-access/authorization-requests/*`
// (ADR-0216 D6 나, #4700): the human's half of `oort login`
//
// What the person sees and what they send. Nothing here carries a code, a token or a
// digest except `DevLoginDecisionResponse.redirect_to` (an approval's one-time code,
// inside the URL the browser is sent to next), and the one struct that carries a secret
// the person typed (the approval's current password) writes its `Debug` by hand and
// redacts it.
// ---------------------------------------------------------------------------

/// `GET …/authorization-requests/preview`: what the person is asked to approve.
///
/// Every field is server-derived or was validated by `GET /v1/oauth/authorize`.
/// `deviceName` is the one value the connecting side chose, shown as such and never
/// verified; `serverHost` comes from the operator's configured issuer, never from a
/// request header, so a proxy cannot make the screen name a host the CLI is not
/// talking to.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevLoginPreviewResponse {
    pub client_name: &'static str,
    pub client_id: &'static str,
    pub issuer: String,
    pub server_host: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub member_display_name: String,
    /// `owner` | `admin` | `member` | `guest` — the caller's own role.
    pub role: &'static str,
    /// Always present: a string, or `null` when the connecting side named none.
    pub device_name: Option<String>,
    pub requested_scopes: Vec<String>,
    /// Subset of `requestedScopes` allowed right now by both the workspace admin scope ceiling
    /// and the caller's role ceiling (ADR-0216 D15~D16 · D29). Always includes `dev:identity`.
    pub approvable_scopes: Vec<String>,
    /// Subset of `requestedScopes` blocked right now by the workspace admin scope ceiling.
    /// Scopes the request did not ask for are never listed here.
    pub capped_scopes: Vec<String>,
    /// Subset of `requestedScopes` blocked right now by the caller's role ceiling (for a guest,
    /// every requested scope outside `DEV_GUEST_SCOPES`). Scopes the request did not ask for are
    /// never listed here.
    pub role_denied_scopes: Vec<String>,
    /// `true` only when `dev:messages:write` is in `approvableScopes` (requested, within the
    /// workspace admin cap, and within the caller's role ceiling).
    pub can_send: bool,
    pub expires_at_ms: i64,
    pub access_minutes: i64,
    pub idle_days: i64,
    pub max_days: i64,
}

/// `POST …/authorization-requests/approve`. Closed: any other key is a 400, so a
/// misspelt `approvedScopes` is loud instead of quietly becoming 「읽기만」.
///
/// `approvedScopes` tells "omitted" (the 「읽기만」 preset ∩ the request) from an explicit
/// `null` (a 400), exactly as the card route does for `scopes`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevLoginApproveRequest {
    /// The signed, server-minted request envelope the consent screen was opened with.
    pub request: String,
    /// Re-entered on every approval (D6-가 2). Never logged, stored or echoed.
    pub current_password: String,
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub approved_scopes: OptionalPatch<Vec<String>>,
    /// The project the person narrows this connection to (ADR-0236 D9). The connecting side cannot name
    /// one: the signed request has no such field. An explicit `null` is a 400.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub project_id: OptionalPatch<String>,
    /// What the person says the connection is for; omitted = `cli`. An explicit `null` is a 400.
    #[serde(default, deserialize_with = "deserialize_optional_patch")]
    pub tool: OptionalPatch<String>,
}

impl std::fmt::Debug for DevLoginApproveRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DevLoginApproveRequest")
            .field("request", &"<envelope>")
            .field("current_password", &"<redacted>")
            .field("approved_scopes", &self.approved_scopes)
            .field("project_id", &self.project_id)
            .field("tool", &self.tool)
            .finish()
    }
}

/// `POST …/authorization-requests/deny`. Closed.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevLoginDenyRequest {
    pub request: String,
}

impl std::fmt::Debug for DevLoginDenyRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DevLoginDenyRequest")
            .field("request", &"<envelope>")
            .finish()
    }
}

/// The only thing a decision hands back is where the browser goes next:
/// `…?code=…&state=…&iss=…` (approve) or `…?error=access_denied&state=…&iss=…`
/// (deny), on the fixed loopback redirect the request was signed with.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevLoginDecisionResponse {
    pub redirect_to: String,
}

impl std::fmt::Debug for DevLoginDecisionResponse {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The URL of an approval holds the one-time code.
        formatter
            .debug_struct("DevLoginDecisionResponse")
            .field("redirect_to", &"<redacted>")
            .finish()
    }
}

// ---- #6066 작업 원장 1 (ADR-0222 D2) -------------------------------------------------------------

/// `POST …/work-items`. Closed: a body that names a requester, an on-behalf-of, an assignee or an
/// actor is a 400 — the server sets all of them to the caller (ADR-0222 데이터 계약).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkItemRequest {
    #[serde(default, deserialize_with = "work_request_key")]
    pub client_request_id: Option<String>,
    pub title: String,
    /// The app's own limit: 1...4000 characters, line breaks allowed.
    #[serde(default, deserialize_with = "present")]
    pub description: Option<String>,
    /// The owner: exactly one of these two (ADR-0236 D1). An explicit null is a 400.
    #[serde(default, deserialize_with = "work_request_key")]
    pub home_channel_id: Option<String>,
    #[serde(default, deserialize_with = "work_request_key")]
    pub project_id: Option<String>,
    /// A project's item only: the agent stages it leaves out (ADR-0236 D5).
    #[serde(default, deserialize_with = "present")]
    pub skip_stage_ids: Option<Vec<String>>,
    /// A project's item only.
    #[serde(default, deserialize_with = "work_request_key")]
    pub milestone_id: Option<String>,
    /// A proposal only: the numbers of the project's items it waits for (ADR-0236 D8). The app adds them to an
    /// item that is there.
    #[serde(default, deserialize_with = "present")]
    pub needs: Option<Vec<i64>>,
}

/// A field that may be left out but not `null`.
fn present<'de, D: Deserializer<'de>, T: serde::Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

// Only omission preserves legacy creation. An explicit null cannot silently disable replay.
fn work_request_key<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

/// `POST …/work-items/{number}/close` — `done` (완료) or `cancelled` (취소).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloseWorkItemRequest {
    pub state: String,
}

/// `PUT …/work-items/{number}/assignee`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetWorkItemAssigneeRequest {
    pub member_id: String,
    /// A project's item only: the `flow.textVersion` the caller read. Naming yourself with it is taking
    /// the item too; without it the item is yours but not taken yet (ADR-0236 D8).
    #[serde(default, deserialize_with = "work_request_key")]
    pub text_version: Option<String>,
}

/// `PATCH …/work-items/{number}` (#7264, ADR-0222 증보 H5 · H7): title, description, the open
/// status (`planned` | `in_progress`) and the due date only. Closed: an assignee, requester,
/// on-behalf-of, doer, `createdVia` or `state` field is a 400 before any connection — closing
/// stays on `…/close` and reassigning on `…/assignee`. `null` clears description and due date.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateWorkItemRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub open_status: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub due_date: Option<Option<String>>,
    /// `urgent` | `high` | `normal` | `low`; `null` is 없음. A project's item only (ADR-0236 D6).
    #[serde(default, deserialize_with = "present_or_null")]
    pub priority: Option<Option<String>>,
    /// `null` takes it out of its milestone. A project's item only.
    #[serde(default, deserialize_with = "present_or_null")]
    pub milestone_id: Option<Option<String>>,
}

/// `GET …/work-items` (#7266, ADR-0222 증보 2026-12-14 H9). Closed: an unknown key is a 400, and so is
/// an unknown value (checked in `routes::work_item_list::parse_list_query`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkItemListQuery {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
    /// `mine` (내 작업) | `mine_or_confirm` (폰의 「내 업무」, #8202) | `team` (팀 작업, default).
    #[serde(default)]
    pub view: Option<String>,
    /// A member id; the team view only.
    #[serde(default)]
    pub assignee: Option<String>,
    /// A home channel id.
    #[serde(default)]
    pub channel: Option<String>,
    /// A project id (ADR-0236 D1). One the caller cannot see reads like one that does not exist: no row.
    #[serde(default)]
    pub project: Option<String>,
    /// 하는 쪽: `person` | `agent`.
    #[serde(default)]
    pub doer: Option<String>,
    /// 점: `none` | `working` | `approval`.
    #[serde(default)]
    pub dot: Option<String>,
    /// `open` (default) | `done` (완료 · 취소, read when the folded group is opened).
    #[serde(default)]
    pub group: Option<String>,
}

/// Pending departure handoff summary embedded on [`WorkItemDto`] (#6499, ADR-0222 F1).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemPendingHandoffDto {
    pub id: String,
    pub departed_member_id: String,
    /// `workspace_left` | `workspace_removed`.
    pub departure_kind: String,
    pub held_question_count: i64,
    pub created_at_ms: i64,
}

/// One work item. Member ids only; names come from the roster the client already holds.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemDto {
    pub created_via: Option<String>,
    pub closed_via: Option<String>,
    /// Where the title came from (#8071, ADR-0222 증보 K2): `message` (the first line of the message that
    /// called the agent) | `request` (「맡기기」) | `blank` (nothing was left of it) | `removed` (the
    /// message is gone). For `blank` and `removed` the client draws its own word. `withheld` is only
    /// ever told to a developer connection that may not read messages. Absent = a person set the title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_source: Option<String>,
    pub id: String,
    pub number: i64,
    pub title: String,
    /// Absent when a project owns the item; `project_id` is then there (ADR-0236 D1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home_channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// A project's item only: `urgent` | `high` | `normal` | `low`; absent = 없음 (ADR-0236 D6).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    /// `true` while no person has accepted a project's item (ADR-0236 D8); absent otherwise.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub proposal: bool,
    /// `open` | `done` | `cancelled`.
    pub state: String,
    /// 담당자 — always a person.
    pub assignee_member_id: String,
    /// 진행 — a person or an agent; absent means 「대기 중」.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doer_member_id: Option<String>,
    /// 요청한 사람 — set by the server when the item is created, never changed.
    pub requested_by_member_id: String,
    /// 대신한 사람 — always a person, set by the server.
    pub on_behalf_of_member_id: String,
    pub created_by_member_id: String,
    /// Absent on a project's item a connection made, unless the reader is that connection's owner: when
    /// a person's tool worked is theirs alone (ADR-0236 D8 「시각」).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_by_member_id: Option<String>,
    /// Open items only: `planned` (예정) | `in_progress` (진행 중); an old open row reads `planned`
    /// (#7264, ADR-0222 증보 H5). Absent on a closed item.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_status: Option<String>,
    /// `YYYY-MM-DD`, no time (ADR-0222 증보 H7).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Present only while an open work item is awaiting manual reassignment after its
    /// assignee left or was removed from the workspace (#6499, ADR-0222 F1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_handoff: Option<WorkItemPendingHandoffDto>,
    /// A project's item only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub milestone_id: Option<String>,
    /// A project's item only: where it stands in the flow (ADR-0236 D5 ~ D8).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flow: Option<WorkItemFlowDto>,
    /// The latest line the current assignee's coding tool left (#8080, ADR-0222 증보 K5) — the list,
    /// one item and the report's own answer only. An agent's report, never a person's word.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_report: Option<WorkItemToolReportDto>,
}

/// 「지금」 한 줄. `reportedAtMs` is for the person who wrote it alone: a time per line would be a
/// timeline of when someone works (ADR-0222 증보 H12-6 · K5).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemToolReportDto {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reported_at_ms: Option<i64>,
}

/// `POST …/work-items/{number}/report` (#8080, ADR-0222 증보 K5). Closed: an origin, an actor, a state or
/// a title is a 400 before any connection. At least one of the last three.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportWorkItemRequest {
    pub client_request_id: String,
    /// `planned` | `in_progress`.
    #[serde(default)]
    pub open_status: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub link_url: Option<String>,
}

/// One line the reader's own coding tool left (`toolReports` of the events' first page).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemToolReportRowDto {
    /// Names a `note` to take it back in the app.
    pub id: String,
    /// `status` | `note` | `link`.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_id: Option<String>,
    pub created_at_ms: i64,
}

/// One item another waits for.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemNeedRefDto {
    pub number: i64,
    /// `open` | `done` | `cancelled`. Only `done` lets the item start.
    pub state: String,
}

/// Where a project's item stands. No time is in it, and nothing of who holds the stage but that someone does.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemFlowDto {
    /// Which title and description this answer carries; accepting names it.
    pub text_version: String,
    /// The stage it stands on, or stopped after. Absent on a proposal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage_id: Option<String>,
    /// The open step; `…/confirm` names it. Absent while the item is stopped, a proposal or closed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    /// The one person who confirms the open step; absent on an agent stage.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer_member_id: Option<String>,
    /// `false`: that person left the project, is suspended or a guest — a lead names another.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer_available: Option<bool>,
    /// Someone's tool, or an agent, holds the open step.
    pub held: bool,
    /// Why it stands without an open step: `ask` (the assignee's 「다음으로」) | `flow` (a lead says where it
    /// stands, after a change of the flow) | `returns` (the assignee says).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub halt: Option<String>,
    /// An item it waits for is not done.
    pub blocked: bool,
    /// Every item it waits for, by number. The titles are in `…/steps`.
    pub needs: Vec<WorkItemNeedRefDto>,
    /// The assignee took what someone else gave them or rewrote.
    pub assignee_accepted: bool,
    /// `false`: the assignee left the project, is suspended or a guest. Nobody's tool may take the item until it
    /// has another assignee.
    pub assignee_available: bool,
    /// The assignee moved the item to this agent stage in the app, and no tool has held the stage: they are doing
    /// it themselves. A tool that took it and was let go of ends that, and another may take it on.
    pub by_hand: bool,
}

/// Query for `GET /v1/workspaces/{ws}/work-item-handoffs` (#6499, ADR-0222 F1).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkItemHandoffListQuery {
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// One visible work-item handoff entry, projected only after verifying current home-channel
/// membership at read time (#6499, ADR-0222 F1.3 · ADR-0229 R62/R71).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemHandoffDto {
    pub id: String,
    pub work_item_id: String,
    pub work_item_number: i64,
    pub home_channel_id: String,
    pub title: String,
    pub work_item_state: String,
    pub departed_member_id: String,
    /// `workspace_left` | `workspace_removed`.
    pub departure_kind: String,
    /// `pending` | `reassigned` | `closed`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reassigned_to_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at_ms: Option<i64>,
    pub held_question_count: i64,
    /// Whether the viewer currently holds R61/R71 authority to reassign this item.
    pub can_reassign: bool,
    pub created_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemHandoffListResponse {
    pub handoffs: Vec<WorkItemHandoffDto>,
}

/// Query for `GET /v1/workspaces/{ws}/work-item-handoffs/notifications` (#6499).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkItemHandoffNotificationQuery {
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// One individual manager notification for a departed assignee's open work item (#6499,
/// ADR-0222 F1.4 · ADR-0229 R62). Returned only when the recipient still holds active
/// membership in `homeChannelId` at read time.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemHandoffNotificationDto {
    pub id: String,
    pub handoff_id: String,
    pub work_item_id: String,
    pub work_item_number: i64,
    pub home_channel_id: String,
    pub title: String,
    pub departed_member_id: String,
    /// `workspace_left` | `workspace_removed`.
    pub departure_kind: String,
    /// `pending` | `reassigned` | `closed`.
    pub handoff_status: String,
    pub held_question_count: i64,
    /// Whether the recipient currently holds R61/R71 authority to reassign this item (R62:
    /// receiving a notification alone never grants reassignment authority).
    pub can_reassign: bool,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemHandoffNotificationListResponse {
    pub notifications: Vec<WorkItemHandoffNotificationDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemResponse {
    pub work_item: WorkItemDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemListResponse {
    pub work_items: Vec<WorkItemListRowDto>,
    pub counts: WorkItemCountsDto,
    /// Present only when more rows follow; bound to the query that produced it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// One list row: the work item and its dot (#7266, ADR-0222 증보 H6), decided by the server per viewer.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemListRowDto {
    #[serde(flatten)]
    pub item: WorkItemDto,
    /// `none` | `working` | `approval`.
    pub activity: String,
    /// Every row of `view=mine_or_confirm`, and of no other view.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub now: Option<WorkItemNowDto>,
}

/// What one row of 「내 업무」 is drawn from, beside the item (#8202, ADR-0236 D6 · D7 · D10): the reader's own
/// view only, so it is no board of who does what. No time is in it. All empty on a channel's item.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemNowDto {
    /// What the stage `flow.stageId` is called now. Absent on a proposal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage_name: Option<String>,
    /// Who holds the open step: an agent, or the person whose tool does. Absent when nobody does, and on a
    /// person's stage (`flow.reviewerMemberId`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder_member_id: Option<String>,
    /// Which of the reader's own connections holds it, as `GET …/dev-access/self` numbers it (a login: its lineage), so
    /// that two of one tool are told apart. Absent when the holder is anyone else (ADR-0216 증보 D37).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder_connection_id: Option<String>,
    /// The items it waits for that are not done, by number: those the reader can see.
    pub waits_for: Vec<crate::routes::work_item_steps::WorkItemNeedDto>,
    /// It also waits for one the reader cannot see. Not which, and not how many.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub waits_for_hidden: bool,
    /// It goes on when the reader answers: the open step is theirs to confirm, or they are the assignee and it
    /// waits for their 「다음으로」 (`halt: ask`). An approval card is not in this; `activity` tells of one.
    pub your_turn: bool,
}

/// Counts by state in the list's own scope — never by person (ADR-0222 증보 H9).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemCountsDto {
    pub open: i64,
    /// Absent when the team view is filtered to someone else's assignee (H8).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<i64>,
}

// ---- #6070 작업 원장 2 (ADR-0222 D3 · R1) --------------------------------------------------------

/// Linear-aligned closed activity vocabulary (ADR-0222 D3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkItemEventKind {
    Prompt,
    Thought,
    Action,
    Elicitation,
    Response,
    Error,
}

impl WorkItemEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            WorkItemEventKind::Prompt => "prompt",
            WorkItemEventKind::Thought => "thought",
            WorkItemEventKind::Action => "action",
            WorkItemEventKind::Elicitation => "elicitation",
            WorkItemEventKind::Response => "response",
            WorkItemEventKind::Error => "error",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "prompt" => WorkItemEventKind::Prompt,
            "thought" => WorkItemEventKind::Thought,
            "action" => WorkItemEventKind::Action,
            "elicitation" => WorkItemEventKind::Elicitation,
            "response" => WorkItemEventKind::Response,
            "error" => WorkItemEventKind::Error,
            _ => return None,
        })
    }
}

/// Closed provenance of every work-item timeline value (ADR-0222 D3). Never optional and never
/// empty on the wire; rows whose origin is absent or unknown are refused before serialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventOrigin {
    Server,
    Agent,
    Human,
    External,
}

impl EventOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            EventOrigin::Server => "server",
            EventOrigin::Agent => "agent",
            EventOrigin::Human => "human",
            EventOrigin::External => "external",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "server" => EventOrigin::Server,
            "agent" => EventOrigin::Agent,
            "human" => EventOrigin::Human,
            "external" => EventOrigin::External,
            _ => return None,
        })
    }
}

/// `POST …/work-items/{number}/events`. Closed: a body that names `origin`, `actorMemberId`,
/// `code`, `retry` or `refLinkId` is a 400 — the server derives origin and actor from the
/// authenticated route path alone (ADR-0222 D3 · 위협과 방어).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkItemEventRequest {
    pub kind: String,
    #[serde(default)]
    pub is_intermediate: Option<bool>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub ref_message_id: Option<String>,
    #[serde(default)]
    pub supersedes_seq: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkItemEventListQuery {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// Agent-reported activity details carried on a mapped `agent_run_event` (`kind = 'activity'`) row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemEventActivityDto {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: String,
    pub n: i32,
    pub started_at_ms: i64,
}

/// An agent-reported model name attached to an R1 retry row, kept separate from server-verified
/// fields with its own `origin: "agent"` (ADR-0222 R1 · D3 「출처가 다른 두 값을 섞지 않는다」).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemReportedModelDto {
    pub value: String,
    pub origin: EventOrigin,
}

/// Structured R1 retry metadata on a server-written `subwork_retried` action row (ADR-0222 R1).
/// `changed` holds only server-verified changes (`agent`, `harness`) — never a model name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemRetryDto {
    /// Omitted on read when the viewer is not an active member of the previous run's channel (#6406).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_run_id: Option<String>,
    /// `auto` | `orchestrator` | `human`.
    pub trigger: String,
    /// Server-verified changes: subset of `["agent", "harness"]`. Omitted on read when either the
    /// previous or new run belongs to a channel unseen by the viewer (#6433).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed: Option<Vec<String>>,
    /// False when the previous run ended with a waitable transient error (rate limit, disconnect).
    /// Omitted on read when the previous run belongs to a channel unseen by the viewer (#6433).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counted: Option<bool>,
    /// Running counted retries since the last human reset. Omitted on read when the previous run
    /// belongs to a channel unseen by the viewer so `counted` cannot be inferred from a single row
    /// (#6446).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cap: Option<i32>,
    /// True when the v1 display retry cap was exceeded. Omitted on read when the previous run
    /// belongs to a channel unseen by the viewer so `counted` cannot be inferred across the cap
    /// boundary (#6446).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_exceeded: Option<bool>,
    pub count_reset: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transient_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reported_model: Option<WorkItemReportedModelDto>,
}

/// One merged timeline entry of a work item — either a native `work_item_event` row or an
/// `agent_run_event` row projected on read through the ADR-0222 D3 table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemEventDto {
    /// `work_item` | `agent_run`.
    pub source: String,
    /// Per-work-item sequence on native rows only; omitted on `agent_run` rows so the global
    /// cross-tenant `agent_run_event_seq` never leaves the database.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub kind: WorkItemEventKind,
    /// Required provenance (`server` | `agent` | `human` | `external`); never empty.
    pub origin: EventOrigin,
    pub is_intermediate: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Original `agent_run_event.kind` on run-sourced rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_event_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<WorkItemEventActivityDto>,
    /// On mapped `succeeded` rows: the completion is `origin: server`, while the result content
    /// itself is `resultOrigin: agent` (ADR-0222 D3, ADR-0202 D1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_origin: Option<EventOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_link_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supersedes_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<WorkItemRetryDto>,
    pub created_at_ms: i64,
}

/// Latest plan reported by one linked sub-work run (`agent_run_event.kind = 'plan'`).
/// ADR-0222 D3: `plan` is a sub-work plan slot (`origin: agent`), never a timeline event row.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemSubworkPlanDto {
    pub run_id: String,
    pub origin: EventOrigin,
    pub steps: Vec<AgentRunPlanStepDto>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemEventResponse {
    pub event: WorkItemEventDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemEventListResponse {
    pub events: Vec<WorkItemEventDto>,
    pub subwork_plans: Vec<WorkItemSubworkPlanDto>,
    /// First page only, the reader's own lines only, absent when there is none (#8080, ADR-0222 증보 K6).
    /// Never mixed into `events`, the cursor or `seq`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_reports: Option<Vec<WorkItemToolReportRowDto>>,
    /// Opaque server-sealed cursor; present only when more rows follow.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

// ---------------------------------------------------------------------------
// Personal-agent owner notifications (#6651 · ADR-0229 D1-3 · R06)
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnerNotificationQuery {
    #[serde(default)]
    pub agent_member_id: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// `invite` also lists the two invite actions (ADR-0162 증보 18 IV7). An app that does not
    /// know them drops the whole list, so they are listed only when asked for.
    #[serde(default)]
    pub include: Option<String>,
}

/// openapi `AgentInvite` (ADR-0162 증보 18, #8079). No code, credential or digest has a field.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInviteDto {
    pub id: String,
    pub connection_id: String,
    pub agent_member_id: String,
    pub channel_id: String,
    pub approved_scopes: Vec<String>,
    /// The person who made it said 「내 비서예요」 (증보 22). Chosen once; a renewed invite carries it.
    pub is_my_assistant: bool,
    /// `team` or `personal`: the team's agent, or its maker's own, called by them alone (#8092).
    pub classification: &'static str,
    pub entry: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_reason: Option<String>,
    pub invited_by_member_id: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redeemed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entered_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reused_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct AgentInviteResponse {
    pub invite: AgentInviteDto,
}

#[derive(Debug, Serialize)]
pub struct AgentInviteListResponse {
    pub invites: Vec<AgentInviteDto>,
}

/// The create and renew answer: the only place an invite code is ever serialized.
#[derive(Serialize)]
pub struct AgentInviteWithCodeResponse {
    pub invite: AgentInviteDto,
    pub code: String,
}

/// The redeem answer: the only place the bought credential is ever serialized.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemAgentInviteResponse {
    pub credential: String,
    pub token_type: &'static str,
    pub agent_port_path: &'static str,
    pub channel_id: String,
    pub connect_before_ms: i64,
    /// ADR-0162 증보 22 WK5 (#8092): the wake address, given only here. Absent while the switch is off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake_path: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnerNotificationDto {
    pub id: String,
    pub workspace_id: String,
    pub agent_member_id: String,
    pub actor_member_id: String,
    pub action: String,
    pub audit_log_id: String,
    pub summary_line: String,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_at_ms: Option<i64>,
    /// The invite this notice is about and the channel it opened. On the two invite actions only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnerNotificationListResponse {
    pub notifications: Vec<AgentOwnerNotificationDto>,
}

/// A lead may disconnect a channel even when its identity is no longer visible.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewsChannelDto {
    pub linked: bool,
    pub stopped: bool,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub channel: Option<NewsChannelIdentity>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewsChannelIdentity {
    pub channel_id: Uuid,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewsChannelResponse {
    pub news_channel: NewsChannelDto,
}
