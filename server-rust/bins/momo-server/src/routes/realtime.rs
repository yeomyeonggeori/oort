//! The two halves of the realtime rail's authorization (B4).
//!
//!   `POST /v1/auth/realtime-token`   — protected; mints the connection token.
//!   `POST /v1/centrifugo/subscribe`  — public path, proxy-secret authenticated;
//!                                      allows or denies ONE subscription.
//!
//! Together they are what makes `clients/web/src/lib/realtime.ts` work at all:
//! `createRealtime` hands `fetchRealtimeToken` to centrifuge-js as its
//! `getToken`, and every `ch:`/`agent:` subscribe then goes through the proxy
//! because `infra/centrifugo.json` sets `subscribe_proxy_enabled` on those
//! namespaces. Before this batch the Rust server served neither, so a client
//! could log in and read history but the live rail never opened
//! (`infra/rust/docker-compose.rust.yml:71-75` says as much: "the subscribe
//! proxy is inert until the Rust api serves /v1/centrifugo/subscribe").
//!
//! ## Why the authorization lives in the proxy and not in the token
//!
//! The connection token could have carried a channel list — Centrifugo supports
//! that. It deliberately does not (Swift `JWT.swift:157-160`). A token is a
//! bearer valid for its whole TTL, so channels baked into one would keep an
//! evicted member subscribed until it expired. Asking per subscribe means
//! **eviction takes effect immediately** (L4 §C4), which is the only version of
//! "removed from the channel" that is true. A subscription that is already open is
//! not asked about again; the transaction that ends the membership queues its
//! release and `momo-relay` closes it (`momo_outbox::release`, #5393).
//!
//! ## The three checks a subscribe passes, in order
//!
//! 1. **Proxy authentication.** `X-Centrifugo-Proxy-Secret`, compared in
//!    constant time, before the body is parsed at all. Network position is not
//!    an authenticator: anything that can reach the api container could
//!    otherwise forge a subscribe decision for any member.
//! 2. **Credential liveness.** `meta.token_id` names the credential the
//!    connection token was minted from; `has_active_realtime_credential`
//!    re-reads that row. This is what makes a logout cut the rail.
//! 3. **The channel's own rule.** `ch:`/`dm:`/`typing:` = live channel
//!    membership. `agent:` = observer and agent are BOTH live members of that
//!    exact channel. `agentwork:` = only that agent, and only while it is
//!    active. `online:` (#4692) = an **active human on that workspace's roster**.
//!    On the rails of a channel (the first two groups) a subscriber with a read floor there is allowed
//!    without recovery (ADR-0177 증보 D17·D22, ADR-0219 D2).
//!
//! `typing:` (ADR-0149) joins the first group rather than getting a rule of its
//! own, and that is the point: 「작성 중」 carries no text, but *who is typing in
//! which channel* is exactly as sensitive as the channel's membership list, so
//! it is authorized by the same predicate and cannot drift away from it.
//!
//! `online:ws<WS>` (ADR-0160 ②, #4692) is the one rail with **no conversation in
//! its name**: it is the workspace roll-call. A client subscribes to it for the
//! sole purpose of being counted — Centrifugo's presence table then records
//! 「this person is connected」, which the roster reads (never the client; the
//! namespace grants no presence, history, publish or join/leave to anyone). The
//! rule is therefore about *who may be counted*, not about who may read: only
//! someone the roster itself could list (an active human of that workspace) can
//! appear in it, so availability can never be reported for a person the roster
//! would not show. Another tenant's credential dies at the credential gate, like
//! every other rail.
//!
//! Everything unrecognised fails closed with a deny, never an allow.

use axum::extract::State;
use axum::http::HeaderMap;
use axum::{Extension, Json};
use momo_auth::{
    bound_connection_ttl, credential_remaining_seconds, has_active_realtime_credential,
    sign_centrifugo_connection, Principal, PrincipalKind, SCOPE_REALTIME_SUBSCRIBE,
};
use momo_db::{with_tenant_tx, DbError};
use momo_messaging::{
    active_workspace_role, can_observe_agent, get_member, is_active_agent, is_active_human_member,
    is_channel_member,
};
use uuid::Uuid;

use crate::config::constant_time_eq;
use crate::dto::{RealtimeTokenResponse, SubscribeProxyRequest, SubscribeProxyResponse};
use crate::error::ApiError;
use crate::AppState;

/// The header Centrifugo attaches to every proxy callback
/// (`infra/centrifugo.json` → `channel.proxy.subscribe.http.static_headers`,
/// overridden per deployment by `CENT_PROXY_SECRET`).
pub const PROXY_SECRET_HEADER: &str = "x-centrifugo-proxy-secret";

/// The `tokenType` this server advertises (Swift `AuthRoutes.realtimeToken` :334).
const CONNECTION_TOKEN_TYPE: &str = "centrifugo.connection.jwt";

// ---------------------------------------------------------------------------
// POST /v1/auth/realtime-token
// ---------------------------------------------------------------------------

/// The scope a principal must hold to open a realtime connection (Swift
/// :311-313): an agent needs `realtime:subscribe`, a human needs the read scope
/// it already got at login.
fn required_scope(kind: PrincipalKind) -> &'static str {
    match kind {
        PrincipalKind::Agent => SCOPE_REALTIME_SUBSCRIBE,
        PrincipalKind::Human | PrincipalKind::WorkHost => "messages:read",
    }
}

pub async fn issue_token(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<RealtimeTokenResponse>, ApiError> {
    // Fail closed on an instance that never configured the broker: no baked-in
    // secret, so there is nothing to sign with and nothing to guess.
    let Some(cent_token_hmac) = state.realtime.cent_token_hmac.clone() else {
        return Err(ApiError::new(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "realtime is not configured on this server",
        ));
    };

    let scope = required_scope(principal.kind);
    if !principal.scopes.iter().any(|held| held == scope) {
        return Err(ApiError::forbidden(format!("{scope} scope required")));
    }

    // A credential can outlive the member it names (a suspension does not
    // revoke tokens). Swift re-checks the member here for exactly that reason.
    let workspace_id = principal.workspace_id;
    let member_id = principal.member_id;
    let active = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            Ok::<bool, DbError>(
                get_member(conn, member_id)
                    .await?
                    .is_some_and(|member| member.status == "active"),
            )
        })
    })
    .await
    .map_err(|error| ApiError::internal("realtime.member_state", error))?;
    if !active {
        return Err(ApiError::forbidden(
            "member is not active in this workspace",
        ));
    }

    // The binding that lets the subscribe proxy re-check this session. A
    // principal with no `token_id` never authenticated against a `token` row, so
    // there would be nothing to revoke — refuse rather than mint an unbindable
    // connection.
    let credential_token_id = principal
        .token_id
        .ok_or_else(|| ApiError::forbidden("credential cannot be bound to a realtime session"))?;

    // #4311: a connection token must not outlive the access-token row the
    // subscribe proxy re-checks, or the last minutes of every session leave a
    // connected client whose every new subscribe is a 403. Humans only: an agent
    // bearer keeps the configured TTL.
    let mut ttl_seconds = state.realtime.connection_token_ttl_seconds;
    if principal.kind == PrincipalKind::Human {
        let remaining = with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                credential_remaining_seconds(conn, credential_token_id, member_id, workspace_id)
                    .await
                    .map_err(DbError::from)
            })
        })
        .await
        .map_err(|error| ApiError::internal("realtime.credential_expiry", error))?;
        ttl_seconds = bound_connection_ttl(ttl_seconds, remaining).map_err(|_| {
            ApiError::unauthorized("access token is about to expire; refresh the session")
        })?;
    }

    let issued = sign_centrifugo_connection(
        member_id,
        workspace_id,
        credential_token_id,
        ttl_seconds,
        &cent_token_hmac,
    )
    .map_err(|error| ApiError::internal("realtime.sign", error))?;

    Ok(Json(RealtimeTokenResponse {
        token: issued.token,
        token_type: CONNECTION_TOKEN_TYPE,
        expires_at_ms: issued.expires_at.saturating_mul(1000),
        ttl_seconds: issued.ttl_seconds,
        // Swift renders both through `uuidString` (UPPERCASE); clients compare
        // ids case-insensitively, but the casing is still the contract.
        workspace_id: workspace_id.to_string().to_uppercase(),
        member_id: member_id.to_string().to_uppercase(),
    }))
}

// ---------------------------------------------------------------------------
// POST /v1/centrifugo/subscribe
// ---------------------------------------------------------------------------

/// A parsed Centrifugo channel name (Swift `CentrifugoRoutes.ParsedChannel`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParsedChannel {
    /// `ch:ws<WS>.<CHANNEL>` / `dm:ws<WS>.<CHANNEL>` — the message rail — plus
    /// the two 휘발 신호 rails beside it: `typing:ws<WS>.<CHANNEL>` (ADR-0149) and
    /// `presence:ws<WS>.<CHANNEL>`, the 가용성(②) rail (ADR-0160 D5).
    ///
    /// The four share one variant because they share one **rule**: you may watch
    /// a channel's 「작성 중」 — or who is online in it — exactly when you may
    /// watch its messages. A separate variant would be a second place for that
    /// rule to live, and the two would eventually disagree: someone would see who
    /// is typing, or who is online, in a channel they were removed from. ADR-0160
    /// D5 makes this reuse explicit: 가용성 구독은 채널 멤버십 검사를 재사용한다.
    Channel {
        workspace: Uuid,
        channel: Uuid,
    },
    /// `agent:ws<WS>.<CHANNEL>.<AGENT>` — observable progress, per channel.
    Agent {
        workspace: Uuid,
        channel: Uuid,
        agent_member: Uuid,
    },
    /// `agentwork:ws<WS>.<AGENT>` — the agent's PRIVATE job stream.
    AgentWork {
        workspace: Uuid,
        agent_member: Uuid,
    },
    /// `online:ws<WS>` — the workspace roll-call (ADR-0160 ②, #4692). One segment:
    /// it names the workspace, not a conversation inside it. See the module docs.
    WorkspaceOnline {
        workspace: Uuid,
    },
    WorkspaceExpressions {
        workspace: Uuid,
    },
}

impl ParsedChannel {
    pub fn workspace_id(self) -> Uuid {
        match self {
            ParsedChannel::Channel { workspace, .. }
            | ParsedChannel::Agent { workspace, .. }
            | ParsedChannel::AgentWork { workspace, .. }
            | ParsedChannel::WorkspaceOnline { workspace }
            | ParsedChannel::WorkspaceExpressions { workspace } => workspace,
        }
    }

    /// The message a denial carries. Deliberately about the *relationship*, not
    /// about whether the channel exists.
    pub fn deny_reason(self) -> &'static str {
        match self {
            ParsedChannel::Channel { .. } => "not a member of this channel",
            ParsedChannel::Agent { .. } => "not allowed to observe this agent",
            ParsedChannel::AgentWork { .. } => "not allowed to consume this agent work stream",
            ParsedChannel::WorkspaceOnline { .. } => "not an active member of this workspace",
            ParsedChannel::WorkspaceExpressions { .. } => "not an active member of this workspace",
        }
    }
}

/// Parse `<namespace>:ws<UUID>.<UUID>[.<UUID>]`. Ports Swift
/// `CentrifugoRoutes.parseChannel` (:224-253) including its legacy `ch:.<uuid>`
/// fallback, and its refusal of every other shape.
///
/// `agentwork` is a *separate* namespace from `agent` on purpose: one is the
/// observable progress rail any co-member may watch, the other is the private
/// job stream only the agent itself may read. Collapsing them would hand an
/// observer the agent's work queue.
pub fn parse_channel(name: &str) -> Option<ParsedChannel> {
    let (namespace, body) = name.split_once(':')?;
    let after_ws = body.strip_prefix("ws")?;
    let segments: Vec<&str> = after_ws.split('.').collect();

    // `online:ws<WS>` — the workspace roll-call is the only rail with a single
    // segment. `online:ws<WS>.<anything>` is deliberately not it: the `>= 2` arm
    // below has no `online` branch, so a conversation-shaped name fails closed.
    if namespace == momo_ephemeral::ONLINE_NAMESPACE && segments.len() == 1 {
        let workspace = Uuid::parse_str(segments[0]).ok()?;
        return Some(ParsedChannel::WorkspaceOnline { workspace });
    }
    if namespace == "expressions" && segments.len() == 1 {
        let workspace = Uuid::parse_str(segments[0]).ok()?;
        if segments[0] != workspace.to_string().to_uppercase() {
            return None;
        }
        return Some(ParsedChannel::WorkspaceExpressions { workspace });
    }

    if segments.len() >= 2 {
        if let Ok(workspace) = Uuid::parse_str(segments[0]) {
            return match namespace {
                // `typing` (ADR-0149) and `presence` (ADR-0160 ②) ride this arm
                // on purpose: both ephemeral rails' subscribe rule IS the message
                // rail's. See `ParsedChannel::Channel`.
                "ch"
                | "dm"
                | momo_ephemeral::EPHEMERAL_NAMESPACE
                | momo_ephemeral::PRESENCE_NAMESPACE
                    if segments.len() == 2 =>
                {
                    let channel = Uuid::parse_str(segments[1]).ok()?;
                    Some(ParsedChannel::Channel { workspace, channel })
                }
                "agent" if segments.len() == 3 => {
                    let channel = Uuid::parse_str(segments[1]).ok()?;
                    let agent_member = Uuid::parse_str(segments[2]).ok()?;
                    Some(ParsedChannel::Agent {
                        workspace,
                        channel,
                        agent_member,
                    })
                }
                "agentwork" if segments.len() == 2 => {
                    let agent_member = Uuid::parse_str(segments[1]).ok()?;
                    Some(ParsedChannel::AgentWork {
                        workspace,
                        agent_member,
                    })
                }
                _ => None,
            };
        }
    }

    // Legacy `ch:ws.<channel>` from pre-bootstrap demo clients. Kept because
    // Swift keeps it; runtime e2e uses the workspace-qualified form.
    if matches!(namespace, "ch" | "dm") && segments.len() == 2 && segments[0].is_empty() {
        let channel = Uuid::parse_str(segments[1]).ok()?;
        return Some(ParsedChannel::Channel {
            workspace: crate::routes::auth_routes::DEMO_WORKSPACE_ID,
            channel,
        });
    }
    None
}

/// The subscribe-proxy callback.
///
/// Returns `Result<Json<…>, ApiError>` where the **error** arm is reserved for
/// "this caller is not Centrifugo" (401) and a genuine server fault (500).
/// Every authorization outcome — including every refusal — is a 200 carrying
/// the protocol's allow/deny envelope.
pub async fn subscribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<SubscribeProxyResponse>, ApiError> {
    // (1) Authenticate the caller BEFORE the body is trusted or parsed.
    let Some(expected) = state.realtime.cent_proxy_secret.as_deref() else {
        tracing::warn!("centrifugo subscribe proxy called but CENT_PROXY_SECRET is unset; denying");
        return Err(ApiError::unauthorized("invalid or missing proxy secret"));
    };
    let presented = headers
        .get(PROXY_SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !constant_time_eq(presented, expected) {
        tracing::warn!("centrifugo subscribe proxy: missing/invalid proxy secret");
        return Err(ApiError::unauthorized("invalid or missing proxy secret"));
    }

    let request: SubscribeProxyRequest = serde_json::from_slice(&body)
        .map_err(|_| ApiError::bad_request("malformed subscribe proxy request"))?;

    // (2) Shape. An unknown channel name is denied, never allowed by default.
    let Some(parsed) = parse_channel(&request.channel) else {
        return Ok(Json(SubscribeProxyResponse::deny("unrecognized channel")));
    };
    let Some(user_member_id) = request
        .user
        .as_deref()
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        return Ok(Json(SubscribeProxyResponse::deny(
            "missing or invalid user",
        )));
    };
    let Some(token_id) = request
        .meta
        .as_ref()
        .and_then(|meta| meta.token_id.as_deref())
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        // A connection token minted before the binding existed, or a client
        // connecting without one. Fail closed: without the binding a revoked
        // credential would be indistinguishable from a live one.
        return Ok(Json(SubscribeProxyResponse::deny(
            "missing or invalid realtime credential binding",
        )));
    };

    let workspace_id = parsed.workspace_id();
    // (3) Liveness + the channel's own rule, in ONE tenant transaction so a
    // revocation cannot land between the two reads and leave a subscribe
    // authorized by a credential that is already dead.
    let decision = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if !has_active_realtime_credential(conn, token_id, user_member_id, workspace_id)
                .await
                .map_err(DbError::from)?
            {
                return Ok::<Option<Admission>, DbError>(None);
            }
            let allowed = match parsed {
                ParsedChannel::Channel { channel, .. } => {
                    is_channel_member(conn, channel, user_member_id).await?
                }
                ParsedChannel::Agent {
                    channel,
                    agent_member,
                    ..
                } => {
                    can_observe_agent(conn, user_member_id, agent_member, channel, workspace_id)
                        .await?
                }
                ParsedChannel::AgentWork { agent_member, .. } => {
                    // The private job stream: the subscriber must BE the agent.
                    user_member_id == agent_member
                        && is_active_agent(conn, agent_member, workspace_id).await?
                }
                // The roll-call (#4692): you may be counted iff the roster could
                // list you — an active human of THIS workspace. An agent, an
                // invited/suspended/deleted member and every other tenant's
                // member are refused, so none of them can ever be reported.
                ParsedChannel::WorkspaceOnline { .. } => {
                    is_active_human_member(conn, workspace_id, user_member_id).await?
                }
                ParsedChannel::WorkspaceExpressions { .. } => {
                    active_workspace_role(conn, workspace_id, user_member_id)
                        .await?
                        .is_some()
                }
            };
            if !allowed {
                return Ok(Some(Admission::Refused));
            }
            // ADR-0177 증보 D17·D22: a subscriber with a history floor in this channel gets no
            // recovery, so the publications kept from before the floor are never replayed to them.
            // Live delivery is unchanged. What an agent reports in a room is the room's too (#8175).
            if let ParsedChannel::Channel { channel, .. } | ParsedChannel::Agent { channel, .. } =
                parsed
            {
                if has_history_floor_in_tx(conn, channel, user_member_id).await? {
                    return Ok(Some(Admission::WithoutRecovery));
                }
            }
            Ok(Some(Admission::Allowed))
        })
    })
    .await
    .map_err(|error| ApiError::internal("centrifugo.subscribe", error))?;

    Ok(Json(match decision {
        None => SubscribeProxyResponse::deny("realtime credential is no longer active"),
        Some(Admission::Allowed) => SubscribeProxyResponse::allow(),
        Some(Admission::WithoutRecovery) => SubscribeProxyResponse::allow_without_recovery(),
        Some(Admission::Refused) => SubscribeProxyResponse::deny(parsed.deny_reason()),
    }))
}

/// What the subscribe proxy answers for a live credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Admission {
    Allowed,
    /// Allowed, with the stream's recovery off for this subscription (ADR-0177 증보 D17·D22).
    WithoutRecovery,
    Refused,
}

/// Whether `member` has a history floor (`membership.history_from_seq`) in `channel`. Read in the
/// proxy's own tenant transaction, which carries no requester: this reads the membership row, not
/// a message.
async fn has_history_floor_in_tx(
    conn: &mut momo_db::sqlx::PgConnection,
    channel: Uuid,
    member: Uuid,
) -> Result<bool, DbError> {
    let floor: Option<bool> = momo_db::sqlx::query_scalar(
        "SELECT history_from_seq IS NOT NULL FROM membership \
          WHERE channel_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(channel)
    .bind(member)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(floor.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_messaging::cent_channel;

    /// The connection token's `sub` IS Centrifugo's user id, and the read-state
    /// rail publishes to a **user-limited** channel (`user:read-state#<MEMBER>`,
    /// `allow_user_limited_channels` in `infra/centrifugo.json`). Centrifugo
    /// authorizes those itself by comparing the suffix to `sub` **byte for
    /// byte** — no proxy callback is involved, so nothing in this file could
    /// rescue a casing mismatch. A lowercase `sub` would silently deny every
    /// member their own unread rail.
    #[test]
    fn the_connection_subject_matches_the_user_limited_channel_suffix() {
        let member = Uuid::new_v4();
        let issued = momo_auth::sign_centrifugo_connection(
            member,
            Uuid::new_v4(),
            Uuid::new_v4(),
            60,
            "cent-secret",
        )
        .expect("sign");
        let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
        validation.validate_exp = false;
        let claims = jsonwebtoken::decode::<momo_auth::CentrifugoConnectionClaims>(
            &issued.token,
            &jsonwebtoken::DecodingKey::from_secret(b"cent-secret"),
            &validation,
        )
        .expect("decode")
        .claims;
        let personal = momo_messaging::read_state_channel(member);
        let suffix = personal.split('#').nth(1).expect("user-limited suffix");
        assert_eq!(
            claims.sub, suffix,
            "Centrifugo compares the `#` suffix to `sub` verbatim"
        );
    }

    #[test]
    fn the_scope_gate_splits_humans_from_agents() {
        assert_eq!(required_scope(PrincipalKind::Human), "messages:read");
        assert_eq!(
            required_scope(PrincipalKind::Agent),
            SCOPE_REALTIME_SUBSCRIBE
        );
    }

    /// The name the relay bakes into every broadcast must parse back to the same
    /// ids. If these two drift, the client subscribes to a channel the proxy
    /// cannot recognise and the rail is silent with no error anywhere.
    #[test]
    fn the_relays_channel_name_round_trips_through_the_parser() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let name = cent_channel(workspace, channel);
        assert_eq!(
            parse_channel(&name),
            Some(ParsedChannel::Channel { workspace, channel }),
            "{name}"
        );
    }

    /// The web client builds these two by hand
    /// (`clients/web/src/lib/realtime.ts:73-78,155-161`); uppercase ids and all.
    #[test]
    fn the_web_clients_channel_names_parse() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let agent = Uuid::new_v4();
        let ch = format!(
            "ch:ws{}.{}",
            workspace.to_string().to_uppercase(),
            channel.to_string().to_uppercase()
        );
        assert_eq!(
            parse_channel(&ch),
            Some(ParsedChannel::Channel { workspace, channel })
        );
        let agent_name = format!(
            "agent:ws{}.{}.{}",
            workspace.to_string().to_uppercase(),
            channel.to_string().to_uppercase(),
            agent.to_string().to_uppercase()
        );
        assert_eq!(
            parse_channel(&agent_name),
            Some(ParsedChannel::Agent {
                workspace,
                channel,
                agent_member: agent,
            })
        );
    }

    /// ADR-0149: the 휘발 channel resolves to the SAME authorization decision as
    /// the message channel it shadows. If these two ever diverge, someone can
    /// watch 「작성 중」 in a channel they may not read — the leak the ADR calls
    /// out as "채널의 존재와 그 안에 누가 있는지가 새는 것".
    #[test]
    fn the_typing_channel_is_authorized_exactly_like_the_message_channel() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let durable = cent_channel(workspace, channel);
        let ephemeral = momo_ephemeral::ephemeral_channel(workspace, channel);
        assert_ne!(durable, ephemeral, "guard 1: separate namespaces");
        assert_eq!(
            parse_channel(&ephemeral),
            parse_channel(&durable),
            "one rule, not two"
        );
        assert_eq!(
            parse_channel(&ephemeral),
            Some(ParsedChannel::Channel { workspace, channel })
        );
        assert_eq!(
            parse_channel(&ephemeral).expect("parsed").deny_reason(),
            "not a member of this channel"
        );
        // The shape rules still apply: the ephemeral namespace gets no
        // three-segment form and no legacy `ws.` fallback.
        let agent = Uuid::new_v4();
        assert_eq!(
            parse_channel(&format!("typing:ws{workspace}.{channel}.{agent}")),
            None
        );
        assert_eq!(parse_channel(&format!("typing:ws.{channel}")), None);
    }

    /// ADR-0160 D5: the 가용성 channel resolves to the SAME authorization
    /// decision as the message channel it shadows, exactly like `typing:`. If
    /// these diverge, someone watches who-is-online in a channel they may not
    /// read.
    #[test]
    fn the_presence_channel_is_authorized_exactly_like_the_message_channel() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let durable = cent_channel(workspace, channel);
        let availability = momo_ephemeral::ephemeral_presence_channel(workspace, channel);
        assert_ne!(durable, availability, "D5: separate namespace");
        assert_ne!(
            availability,
            momo_ephemeral::ephemeral_channel(workspace, channel),
            "and separate from the typing rail"
        );
        assert_eq!(
            parse_channel(&availability),
            parse_channel(&durable),
            "one rule, not two"
        );
        assert_eq!(
            parse_channel(&availability),
            Some(ParsedChannel::Channel { workspace, channel })
        );
        // The shape rules still apply: no three-segment form, no legacy fallback.
        let agent = Uuid::new_v4();
        assert_eq!(
            parse_channel(&format!("presence:ws{workspace}.{channel}.{agent}")),
            None
        );
        assert_eq!(parse_channel(&format!("presence:ws.{channel}")), None);
    }

    /// #4692: the roll-call is the one rail whose name is the **workspace and
    /// nothing below it**. It must parse to its own variant (its rule is "may be
    /// counted", not "is in this channel"), and every conversation-shaped spelling
    /// of it must fail closed rather than be read as a channel rail.
    #[test]
    fn the_online_rollcall_is_the_one_single_segment_rail() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let agent = Uuid::new_v4();
        let name = momo_ephemeral::online_channel(workspace);
        assert_eq!(
            parse_channel(&name),
            Some(ParsedChannel::WorkspaceOnline { workspace }),
            "{name}"
        );
        assert_ne!(
            parse_channel(&name),
            parse_channel(&cent_channel(workspace, channel)),
            "the roll-call has its own rule, never the channel rule"
        );
        assert_eq!(
            parse_channel(&name).expect("parsed").workspace_id(),
            workspace
        );
        for conversation_shaped in [
            format!("online:ws{workspace}.{channel}"),
            format!("online:ws{workspace}.{channel}.{agent}"),
            format!("online:ws.{channel}"),
            "online:ws".to_string(),
            "online:wsnot-a-uuid".to_string(),
            format!("online:{workspace}"),
        ] {
            assert_eq!(
                parse_channel(&conversation_shaped),
                None,
                "{conversation_shaped} must not be a rail"
            );
        }
        // A single segment is not a back door into the other namespaces.
        for other in ["ch", "dm", "typing", "presence", "agent", "agentwork"] {
            assert_eq!(
                parse_channel(&format!("{other}:ws{workspace}")),
                None,
                "{other}:ws<WS> has no channel and must stay unparseable"
            );
        }
    }

    #[test]
    fn agentwork_is_a_separate_namespace_from_agent() {
        let workspace = Uuid::new_v4();
        let agent = Uuid::new_v4();
        assert_eq!(
            parse_channel(&format!("agentwork:ws{workspace}.{agent}")),
            Some(ParsedChannel::AgentWork {
                workspace,
                agent_member: agent,
            })
        );
        // The agent namespace needs three segments; two must not be read as a
        // work stream (or vice versa).
        assert_eq!(parse_channel(&format!("agent:ws{workspace}.{agent}")), None);
        let channel = Uuid::new_v4();
        assert_eq!(
            parse_channel(&format!("agentwork:ws{workspace}.{channel}.{agent}")),
            None
        );
    }

    #[test]
    fn every_unrecognised_shape_fails_closed() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        for name in [
            "",
            "ch",
            "ch:",
            "nope:ws00000000-0000-7000-8000-000000000001.x",
            &format!("ch:{workspace}.{channel}"), // missing the `ws` prefix
            &format!("ch:ws{workspace}.not-a-uuid"),
            &format!("ch:wsnot-a-uuid.{channel}"),
            &format!("$:ws{workspace}.{channel}"),
        ] {
            assert_eq!(parse_channel(name), None, "{name} must not parse");
        }
    }

    /// The legacy demo form Swift still accepts, kept so a pre-bootstrap client
    /// is not silently disconnected by the port.
    #[test]
    fn the_legacy_demo_channel_form_still_parses() {
        let channel = Uuid::new_v4();
        assert_eq!(
            parse_channel(&format!("ch:ws.{channel}")),
            Some(ParsedChannel::Channel {
                workspace: crate::routes::auth_routes::DEMO_WORKSPACE_ID,
                channel,
            })
        );
    }

    /// The protocol shape: an allow is `{"result":{}}` and a deny is
    /// `{"error":{...}}` — never a bare `{}`, which Centrifugo would read as an
    /// allow with no result.
    #[test]
    fn the_proxy_envelope_is_the_centrifugo_protocol() {
        let allow = serde_json::to_value(SubscribeProxyResponse::allow()).expect("allow");
        assert!(allow.get("result").is_some(), "{allow}");
        assert!(allow.get("error").is_none(), "{allow}");

        let deny = serde_json::to_value(SubscribeProxyResponse::deny("nope")).expect("deny");
        assert!(deny.get("result").is_none(), "{deny}");
        assert_eq!(deny["error"]["code"], 403);
        assert_eq!(deny["error"]["message"], "nope");
    }

    /// ADR-0177 증보 D17·D22: the two allows, byte for byte. Everyone without a history floor gets
    /// exactly `{"result":{}}` as before; a subscriber with one gets the protocol's per-subscription
    /// `override` with `force_recovery` as a `BoolValue` set to false, and nothing else.
    #[test]
    fn the_allow_without_recovery_is_the_protocol_override_and_nothing_else() {
        assert_eq!(
            serde_json::to_string(&SubscribeProxyResponse::allow()).expect("allow"),
            r#"{"result":{}}"#
        );
        assert_eq!(
            serde_json::to_string(&SubscribeProxyResponse::allow_without_recovery())
                .expect("allow without recovery"),
            r#"{"result":{"override":{"force_recovery":{"value":false}}}}"#
        );
    }

    #[test]
    fn deny_reasons_do_not_reveal_whether_the_target_exists() {
        let workspace = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let agent = Uuid::new_v4();
        assert_eq!(
            ParsedChannel::Channel { workspace, channel }.deny_reason(),
            "not a member of this channel"
        );
        assert_eq!(
            ParsedChannel::Agent {
                workspace,
                channel,
                agent_member: agent
            }
            .deny_reason(),
            "not allowed to observe this agent"
        );
        assert_eq!(
            ParsedChannel::AgentWork {
                workspace,
                agent_member: agent
            }
            .deny_reason(),
            "not allowed to consume this agent work stream"
        );
        assert_eq!(
            ParsedChannel::WorkspaceOnline { workspace }.deny_reason(),
            "not an active member of this workspace"
        );
    }
}
