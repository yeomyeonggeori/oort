//! Bearer-token authentication middleware.
//!
//! Semantic parity with Swift `Auth/AuthMiddleware.swift:64-137` for the App JWT
//! path, including the exact 401 messages:
//!
//! | condition                       | status | message                    |
//! |---------------------------------|--------|----------------------------|
//! | no / non-`Bearer` Authorization | 401    | `missing bearer token`     |
//! | bad signature or expired        | 401    | `invalid or expired token` |
//! | `typ != "access"`               | 401    | `not an access token`      |
//! | `sub`/`ws` not a UUID           | 401    | `malformed token claims`   |
//! | `token` row missing             | 401    | `unknown token`            |
//! | `token.revoked_at` set          | 401    | `token has been revoked`   |
//! | `token.expires_at` past         | 401    | `token has expired`        |
//!
//! The last three are the MOMO-300 revocation check (Swift `AuthMiddleware`
//! :122-127 → `TokenStore.requireActive`): **the signature only proves issuance;
//! the row proves the session is still alive.** Without it a logout or rotation
//! cannot kill an outstanding token. It is deliberately ordered *after* the
//! signature/typ checks, like Swift, so an unverifiable token never reaches the
//! database.
//!
//! The lookup runs inside `momo_db::with_tenant_tx` scoped by the JWT's `ws`
//! claim — measured parity with Swift, whose `TokenStore` uses
//! `withTenantConnection`, itself literally `withTenantTransaction`
//! (`DB/Database.swift:157-162`) on the same NOBYPASSRLS api role. So a token
//! row is only visible inside its own workspace, and the tenant GUC still has
//! exactly one wiring point (invariant #6).
//!
//! On success the resolved [`Principal`] — now carrying `token_id` — is inserted
//! as a request extension, so handlers read the tenant scope without re-parsing
//! the token, and `principal.workspace_id` is the only value allowed to drive
//! `with_tenant_tx` (never a client-supplied path parameter).
//!
//! ## B2.6: the second and third credentials
//!
//! [`require_principal`] now dispatches the way Swift's middleware does
//! (`AuthMiddleware.swift:43-105`), in this order:
//!
//! 0. **`MomoHost` authorization** → the work-host request signature (#1114).
//!    First, because it is the one credential that is *not* a bearer: reading it
//!    later would mean answering "missing bearer token" to a daemon that
//!    presented exactly what it was told to. Only the allow-listed paths in
//!    [`crate::work_host_auth::is_allowed_signed_path`] authenticate; everything
//!    else answers the same 401 as a bad signature.
//! 1. **no `Bearer` header** → the deprecated gateway shared secret
//!    (`X-Momo-Agent-Gateway-Secret`), accepted only when
//!    [`crate::config::AgentGatewaySettings::legacy_secret_enabled`] and only on
//!    a gateway callback route. It identifies a *process*, not a member, so it
//!    installs **no** [`Principal`] — exactly like Swift, whose
//!    `usedLegacyAgentGatewaySecret` flag makes `gatewayPrincipal` return nil.
//! 2. **`momo_agent_v1.…` envelope** → the agent bearer. The route must be on the
//!    allow-list (`momo_auth::required_agent_scope`) *before* the database is
//!    touched, and the row must carry that scope.
//! 3. **`momo_dev_v1.…` / `momo_devr_v1.…` envelope** → the human developer token
//!    (ADR-0216, #4660), in [`crate::dev_access`]. The closed table
//!    (`momo_auth::dev_token::required_dev_scope`, keyed on the router's
//!    `MatchedPath` template, never the raw path) is judged *before* the database;
//!    a refresh envelope or a malformed one is the same 401 as an unknown string;
//!    nothing on this arm ever falls through to the App JWT path.
//! 4. **anything else** → the App JWT path above.
//!
//! The work-host branch above is the credential B2.6 left out. It stays thin on
//! purpose: this module decides *which* credential a request presented, and
//! `work_host_auth` decides whether that credential is good — the same split the
//! bearer path keeps with `momo_auth`.

use axum::extract::{FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::middleware::Next;
use axum::response::Response;
use momo_auth::{
    agent_bearer_workspace_id, classify_agent_bearer_in_tx, finalize_agent_bearer_use_in_tx,
    is_gateway_callback_route, push_action_route, push_action_session_live,
    push_fetch_route_allowed, push_fetch_session_live, required_agent_scope,
    resolve_agent_bearer_in_tx, token_state, verify_app_access, verify_app_push_action,
    verify_app_push_fetch, AgentBearerClass, AgentBearerIdentity, AgentBearerResolution, AuthError,
    Principal, PrincipalKind, PushActionRoute, TokenState, AUDIT_DETAIL_SCHEMA,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{with_tenant_tx, DbError};
use serde_json::json;
use std::sync::{Arc, Mutex};

use crate::config::constant_time_eq;
use crate::error::ApiError;
use crate::AppState;

/// The deprecated shared-secret header (Swift
/// `AgentGatewayRoutes.gatewaySecretHeader` :33).
pub const GATEWAY_SECRET_HEADER: &str = "x-momo-agent-gateway-secret";

/// Marker inserted when a request authenticated with the **legacy gateway shared
/// secret** rather than a credential naming a member.
///
/// Its presence is what lets a gateway handler distinguish "no principal because
/// the process secret was used" from "no principal at all", which would be a bug.
/// Swift carries the same bit as `AppRequestContext.usedLegacyAgentGatewaySecret`.
#[derive(Debug, Clone, Copy)]
pub struct LegacyGatewaySecret;

/// Marker inserted when a request authenticated with a `push_action` token — the
/// lock-screen credential (#3927, ADR-0204 D6) — rather than an ordinary access
/// token.
///
/// The `Principal` it travels beside is deliberately indistinguishable from an
/// access token's: a person, in a workspace, with a `token_id`. The marker adds
/// no authority, and no handler may read it as a reason to ALLOW anything the
/// person could not already do — it may only narrow. It exists so the decision
/// route can say, in the audit log, which door the decision came through
/// (`detail.via = "push_action"`) and can refuse the approvals that must be
/// opened in the app (`opens_in_app`); so the lock-screen reply route
/// (ADR-0204 증보 7) can refuse every OTHER credential — a person's session has
/// the ordinary send, and nothing else has a use for the reply; and so the two
/// token-minting routes can refuse a narrow bearer a second time (the route list
/// already does, before the database). Only this middleware
/// inserts it, on the one arm that verified that `typ`, so a request cannot carry
/// it in.
#[derive(Debug, Clone, Copy)]
pub struct PushActionCredential;

/// Marker inserted when a request authenticated with a `push_fetch` token — the
/// notification extension's narrow credential (#3121). Its only reader is the pair
/// of token-minting routes, which refuse a narrow bearer (no self-renewal, and no
/// narrow token mints the other kind) as a second line behind the route list.
#[derive(Debug, Clone, Copy)]
pub struct PushFetchCredential;

/// Marker inserted when a request authenticated with a person's **full app
/// session** — an ordinary access token, no narrow `typ` (#5814).
///
/// The positive half of an allow list: only the arm of `require_principal` that
/// verified a plain access token inserts it. The developer door, an agent bearer,
/// a work host's signature, the legacy gateway secret, both [`NarrowToken`]s, and
/// any door added later leave it out, so a handler that widens a read on its
/// presence fails closed for a credential nobody thought about. Like the other
/// markers it is inserted only here, so a request cannot carry it in. Its reader
/// is the roster's opt-in for suspended people.
#[derive(Debug, Clone, Copy)]
pub struct FullPersonSession;

/// The narrow, lineage-bound tokens `require_principal` is taught to accept
/// besides an access token. Each has its own `typ`, its own closed route list
/// (judged before the database) and the same derived life: valid only while its
/// session lineage holds a live refresh row. Public so a conformance test can
/// enumerate it exhaustively (a new kind fails that test's build until it is
/// measured, #5814).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NarrowToken {
    /// The notification extension's two reads (#3121, ADR-0188 §8.7).
    PushFetch,
    /// The lock screen's decision (#3927, ADR-0204 D6) and its reply to the
    /// notification it was woken by (#6072, ADR-0204 증보 7).
    PushAction,
}

/// The credential behind a gateway callback: a member-naming agent bearer, or
/// the process-level legacy secret.
///
/// A dedicated extractor rather than `Option<Extension<Principal>>` because a
/// **missing** principal must be a 401, not the 500 a failed `Extension`
/// extraction produces — and because `None` here is only reachable when the
/// middleware deliberately allowed it.
#[derive(Debug, Clone)]
pub struct GatewayCaller(pub Option<Principal>);

/// Authentication outcome for the dedicated Agent Port adapter.
///
/// It deliberately does not reuse [`ApiError`]: the MCP transport needs
/// standards-shaped `WWW-Authenticate` challenges and must never fall through
/// to App JWT authentication. Database/internal failures are already logged by
/// the shared resolver and become an opaque 500 at the adapter boundary.
#[derive(Debug, Clone)]
pub(crate) enum AgentPortAuthError {
    MissingCredential,
    InvalidToken,
    InsufficientScope,
    /// An invited agent's first connection met a workspace membership change in flight (ADR-0162
    /// 증보 18 IV3 2). Nothing changed and the credential is still good: 503, come back.
    Busy,
    Internal,
}

/// Successful identity admission or a process-local abuse-control denial.
///
/// The rate-limited variant is reachable only after a SELECT-only credential
/// resolution. It therefore carries no raw bearer and exposes only the bounded
/// Retry-After value the HTTP adapter needs.
#[derive(Debug, Clone)]
pub(crate) enum AgentPortAdmission {
    Allowed(Principal),
    RateLimited { retry_after_seconds: u64 },
}

#[derive(Debug)]
enum AgentPortTransactionOutcome {
    Admission(AgentPortAdmission),
    Rejected(AgentPortAuthError),
}

impl<S> FromRequestParts<S> for GatewayCaller
where
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        if let Some(principal) = parts.extensions.get::<Principal>() {
            return Ok(GatewayCaller(Some(principal.clone())));
        }
        if parts.extensions.get::<LegacyGatewaySecret>().is_some() {
            return Ok(GatewayCaller(None));
        }
        Err(ApiError::unauthorized("authentication required"))
    }
}

impl GatewayCaller {
    /// Swift `gatewayPrincipal` (:1421-1436): the legacy secret yields no
    /// principal; anything else must be an **agent** credential scoped to this
    /// workspace.
    ///
    /// The workspace check is not redundant with the middleware: the middleware
    /// proved the credential's own workspace, and this proves the *path* names
    /// that same one, so a valid agent of workspace A cannot address workspace B.
    pub fn require_gateway_principal(
        &self,
        workspace_id: uuid::Uuid,
    ) -> Result<Option<&Principal>, ApiError> {
        let Some(principal) = self.0.as_ref() else {
            return Ok(None);
        };
        if principal.kind != PrincipalKind::Agent {
            return Err(ApiError::forbidden("agent bearer required"));
        }
        if principal.workspace_id != workspace_id {
            return Err(ApiError::forbidden("workspace scope mismatch"));
        }
        Ok(Some(principal))
    }
}

/// Extract the raw bearer token from an `Authorization` header, case-insensitive
/// on the scheme (Swift lowercases before comparing).
///
/// `pub(crate)` because `POST /v1/auth/logout` sits *outside* this middleware
/// (Swift `AuthRoutes.add(to:)` :36-44) yet must read the header by the exact
/// same rule — two parsers would be two contracts.
pub(crate) fn bearer_token(header: &str) -> Option<&str> {
    let (scheme, token) = header.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// Authenticate and rate-admit the Agent Port's one allowed credential class.
///
/// Only an active `momo_agent_v1` envelope carrying
/// `agent:port:connect` succeeds. A human App JWT, a work-host signature, a
/// legacy gateway secret, or a malformed bearer is never tried as a second
/// credential class. Resolution is SELECT-only; the limiter keys solely on the
/// resolved token/member UUIDs. An admitted request then conditionally touches
/// `last_used_at` and writes its used audit in this same tenant transaction. A
/// 429 performs neither effect, and only the first denial for each stable-id
/// bucket in the current window receives one bounded rate audit.
pub(crate) async fn authenticate_and_admit_agent_port_credential(
    state: &AppState,
    authorization: Option<&str>,
    protocol_valid: bool,
    detected_client_name: Option<&str>,
    detected_client_version: Option<&str>,
    detected_capabilities: &serde_json::Value,
) -> Result<AgentPortAdmission, AgentPortAuthError> {
    let Some(authorization) = authorization else {
        return Err(AgentPortAuthError::MissingCredential);
    };
    let Some(raw_token) = bearer_token(authorization) else {
        return Err(AgentPortAuthError::InvalidToken);
    };
    let pairing = momo_auth::pairing_workspace_id(raw_token);
    // ADR-0162 증보 1 / HAP-E7. The third envelope, and the reason it IS a third
    // envelope rather than a reused one: the stored digest covers the whole
    // string, so the same secret bytes re-labelled as `momo_agent_v1` hash to
    // something no row carries. A static bearer cannot be presented as an OAuth
    // credential, an OAuth credential cannot be presented as a static bearer,
    // and a refresh credential or an authorization code is neither.
    //
    // While the authorization server is disabled this branch is not taken at
    // all, so an OAuth envelope is refused by exactly the `invalid_token`
    // challenge every other unrecognised string gets. The flag is therefore not
    // probeable from here, and — this is the part that matters — the static
    // path below is byte-identical whether the flag is on or off.
    let oauth_enabled = state.agent_port.config.oauth.is_enabled();
    let oauth = oauth_enabled
        .then(|| momo_auth::hosted_oauth_access_workspace_id(raw_token))
        .flatten();
    let Some(claimed_workspace) = agent_bearer_workspace_id(raw_token).or(pairing).or(oauth) else {
        return Err(AgentPortAuthError::InvalidToken);
    };
    if pairing.is_some() && !protocol_valid {
        return Err(AgentPortAuthError::InvalidToken);
    }

    let raw_token = raw_token.to_string();
    let detected_client_name = detected_client_name.map(str::to_string);
    let detected_client_version = detected_client_version.map(str::to_string);
    let detected_capabilities = detected_capabilities.clone();
    let agent_port = state.agent_port.clone();
    let limiter_after_tx = agent_port.clone();
    let reserved_rate_logs = Arc::new(Mutex::new(Vec::<(String, u64)>::new()));
    let reserved_rate_logs_in_tx = reserved_rate_logs.clone();
    let gateway_enabled = state.agent_gateway.enabled();
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let agent_invites_open = state.agent_invites_open();
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    let outcome = with_tenant_tx(&state.pool, claimed_workspace, move |conn| {
        Box::pin(async move {
            let (identity, scope_granted, pairing_detection) = if pairing.is_some() {
                match momo_auth::resolve_pairing_in_tx(conn, claimed_workspace, &raw_token)
                    .await
                    .map_err(DbError::from)?
                {
                    momo_auth::HostedMutation::Applied(identity) => (identity, true, true),
                    _ => {
                        return Ok(AgentPortTransactionOutcome::Rejected(
                            AgentPortAuthError::InvalidToken,
                        ))
                    }
                }
            } else {
                // One resolution shape for both credential classes, so the
                // admission, reconciliation, proof and audit below are written
                // once. What differs is only WHICH row may be found: the OAuth
                // lookup matches `hosted_oauth_access` and nothing else.
                let resolution = if oauth.is_some() {
                    momo_auth::resolve_hosted_oauth_access_in_tx(
                        conn,
                        claimed_workspace,
                        &raw_token,
                        momo_auth::SCOPE_AGENT_PORT_CONNECT,
                    )
                    .await
                    .map_err(DbError::from)?
                } else {
                    resolve_agent_bearer_in_tx(
                        conn,
                        claimed_workspace,
                        &raw_token,
                        momo_auth::SCOPE_AGENT_PORT_CONNECT,
                    )
                    .await
                    .map_err(DbError::from)?
                };
                match resolution {
                    AgentBearerResolution::Active {
                        identity,
                        scope_granted,
                    } => (identity, scope_granted, false),
                    // HAP-E6 — a dead credential is refused here, before the
                    // proof step ever runs, so this rejection path is the FIRST
                    // domain guard that can observe an expiry or an operator
                    // emergency revoke. If the dead credential is still the one
                    // its connection names, the connection is `active` with
                    // nothing behind it and an unpaused agent: reconcile it into
                    // `cleanup_pending`, suppress its open work and record the
                    // reason, all in this transaction. `Unknown` is deliberately
                    // outside the branch — an unrecognised bearer names no
                    // connection and must not be able to point at one.
                    AgentBearerResolution::Revoked | AgentBearerResolution::Expired => {
                        if let Some((connection_id, agent_member_id)) =
                            momo_auth::reconcile_dead_hosted_credential_in_tx(
                                conn,
                                claimed_workspace,
                                &raw_token,
                            )
                            .await
                            .map_err(DbError::from)?
                        {
                            let suppression = momo_outbox::suppress_hosted_agent_jobs_in_tx(
                                conn,
                                claimed_workspace,
                                agent_member_id,
                            )
                            .await
                            .map_err(DbError::from)?;
                            // ADR-0200 증보 8 L3 (#6067): a lease handed back (or a job closed) — the eye of a run no
                            // longer taken comes off, in this tx.
                            momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
                                conn,
                                claimed_workspace,
                                agent_member_id,
                            )
                            .await?;
                            write_audit(
                                conn,
                                &AuditEntry::new(
                                    claimed_workspace,
                                    "hosted_agent.connection.disconnect_started",
                                )
                                .about(agent_member_id)
                                .target("hosted_agent_connection", connection_id)
                                .with_schema(
                                    "momo.hosted_agent.connection.disconnect_started.v1",
                                    json!({
                                        "status": "cleanup_pending",
                                        "suppressed_job_count": suppression.suppressed_jobs,
                                        "released_lease_count": suppression.released_leases,
                                        "trigger": "credential_invalidated"
                                    }),
                                ),
                            )
                            .await?;
                        }
                        return Ok(AgentPortTransactionOutcome::Rejected(
                            AgentPortAuthError::InvalidToken,
                        ));
                    }
                    AgentBearerResolution::Unknown => {
                        return Ok(AgentPortTransactionOutcome::Rejected(
                            AgentPortAuthError::InvalidToken,
                        ));
                    }
                }
            };

            let window = std::time::Duration::from_secs(agent_port.config.window_seconds);
            let token_key = format!("agent-port:token:{}", identity.token_id);
            let agent_key = format!("agent-port:agent:{}", identity.member_id);
            let checks = [
                (
                    token_key.as_str(),
                    agent_port.config.per_token_limit,
                    "token",
                ),
                (
                    agent_key.as_str(),
                    agent_port.config.per_agent_limit,
                    "agent",
                ),
            ];
            let verdicts = agent_port.limiter.check_many(
                &checks
                    .iter()
                    .map(|(key, limit, _)| (*key, *limit))
                    .collect::<Vec<_>>(),
                window,
            );
            let mut retry_after_seconds = 0;
            let mut denial_audits = Vec::new();
            for ((key, limit, axis), verdict) in checks.iter().zip(&verdicts) {
                if verdict.allowed {
                    continue;
                }
                retry_after_seconds = retry_after_seconds.max(verdict.retry_after_seconds);
                if verdict.should_log {
                    if let Some(reservation) = verdict.log_reservation {
                        match reserved_rate_logs_in_tx.lock() {
                            Ok(mut reservations) => {
                                reservations.push((key.to_string(), reservation));
                            }
                            Err(poisoned) => {
                                poisoned.into_inner().push((key.to_string(), reservation));
                            }
                        }
                    }
                    denial_audits.push((*axis, *limit));
                }
            }

            // Record every reservation before the first fallible audit write.
            // If either INSERT or the final COMMIT fails, the outer error path
            // can therefore release every axis rather than permanently
            // suppressing an audit whose sibling failed first.
            for (axis, limit) in denial_audits {
                tracing::warn!(
                    axis,
                    limit,
                    window_seconds = agent_port.config.window_seconds,
                    "Agent Port rate limit exceeded"
                );
                let mut entry =
                    AuditEntry::new(identity.workspace_id, "agent_port.rate_limit.denied")
                        .by(identity.member_id)
                        .via_token((!pairing_detection).then_some(identity.token_id))
                        .with_schema(
                            "oort.agent_port.rate_limit.v1",
                            json!({
                                "axis": axis,
                                "limit": limit,
                                "window_seconds": agent_port.config.window_seconds,
                            }),
                        );
                entry.target_type = Some("route".to_string());
                write_audit(conn, &entry).await?;
            }
            if retry_after_seconds > 0 {
                return Ok(AgentPortTransactionOutcome::Admission(
                    AgentPortAdmission::RateLimited {
                        retry_after_seconds,
                    },
                ));
            }

            // A live bearer without the connect scope is still a resolved,
            // stable identity. Apply the same token/agent admission before its
            // denial audit so repeated 403 traffic cannot bypass abuse control
            // and amplify one INSERT per request.
            if !scope_granted {
                write_agent_bearer_audit(
                    conn,
                    &identity,
                    momo_auth::AUDIT_ACTION_SCOPE_DENIED,
                    momo_auth::SCOPE_AGENT_PORT_CONNECT,
                    "POST",
                    "/v1/mcp/agent-port",
                    false,
                )
                .await?;
                return Ok(AgentPortTransactionOutcome::Rejected(
                    AgentPortAuthError::InsufficientScope,
                ));
            }

            if pairing_detection {
                if !matches!(
                    momo_auth::detect_pairing_in_tx(
                        conn,
                        claimed_workspace,
                        &raw_token,
                        detected_client_name.as_deref(),
                        detected_client_version.as_deref(),
                        &detected_capabilities,
                    )
                    .await
                    .map_err(DbError::from)?,
                    momo_auth::HostedMutation::Applied(_)
                ) {
                    return Ok(AgentPortTransactionOutcome::Rejected(
                        AgentPortAuthError::InvalidToken,
                    ));
                }
                write_audit(
                    conn,
                    &AuditEntry::new(identity.workspace_id, "hosted_agent.connection.detected")
                        .by(identity.member_id)
                        .about(identity.member_id)
                        .target("hosted_agent_connection", identity.token_id)
                        .with_schema(
                            "momo.hosted_agent.connection.detected.v1",
                            json!({
                                "audience": "/v1/mcp/agent-port",
                                "client_name_present": detected_client_name.is_some(),
                                "client_version_present": detected_client_version.is_some()
                            }),
                        ),
                )
                .await?;
            } else {
                // ADR-0162 증보 18 IV5: an invited agent's first connection locks and judges its
                // invite before the proof locks anything, and is seated in this transaction.
                use crate::routes::agent_invites::FirstConnection;
                let first = crate::routes::agent_invites::first_connection_in_tx(
                    conn,
                    &identity,
                    protocol_valid,
                    agent_invites_open,
                )
                .await?;
                let proof = match first {
                    FirstConnection::Refused => {
                        return Ok(AgentPortTransactionOutcome::Rejected(
                            AgentPortAuthError::InvalidToken,
                        ))
                    }
                    FirstConnection::Busy => {
                        return Ok(AgentPortTransactionOutcome::Rejected(
                            AgentPortAuthError::Busy,
                        ))
                    }
                    // Its `activated` audit is already written, and no welcome kickoff follows: that
                    // would seat the agent in the default channel nobody approved (IV5).
                    FirstConnection::Entered => momo_auth::HostedProof::Allowed,
                    FirstConnection::Ordinary => {
                        momo_auth::prove_hosted_binding_in_tx(conn, &identity, protocol_valid)
                            .await
                            .map_err(DbError::from)?
                    }
                };
                // HAP-E6 — the first domain guard found an `active` connection
                // whose own credential is dead and reconciled it into
                // `cleanup_pending`. Two things still have to happen in THIS
                // transaction, or the reconciliation would be half a state:
                // the agent's open gateway work is suppressed, and the reason
                // is recorded once. Admission is refused either way, and the
                // transaction commits so the fail-closed state is durable.
                if proof == momo_auth::HostedProof::Reconciled {
                    let connection_id = identity
                        .hosted_connection_id
                        .expect("a reconciled proof has a connection");
                    let suppression = momo_outbox::suppress_hosted_agent_jobs_in_tx(
                        conn,
                        identity.workspace_id,
                        identity.member_id,
                    )
                    .await
                    .map_err(DbError::from)?;
                    // ADR-0200 증보 8 L3 (#6067): a lease handed back (or a job closed) — the eye of a run no
                    // longer taken comes off, in this tx.
                    momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
                        conn,
                        identity.workspace_id,
                        identity.member_id,
                    )
                    .await?;
                    write_audit(
                        conn,
                        &AuditEntry::new(
                            identity.workspace_id,
                            "hosted_agent.connection.disconnect_started",
                        )
                        .about(identity.member_id)
                        .target("hosted_agent_connection", connection_id)
                        .with_schema(
                            "momo.hosted_agent.connection.disconnect_started.v1",
                            json!({
                                "status": "cleanup_pending",
                                "suppressed_job_count": suppression.suppressed_jobs,
                                "released_lease_count": suppression.released_leases,
                                "trigger": "credential_invalidated"
                            }),
                        ),
                    )
                    .await?;
                    return Ok(AgentPortTransactionOutcome::Rejected(
                        AgentPortAuthError::InvalidToken,
                    ));
                }
                if proof == momo_auth::HostedProof::Rejected
                    || (identity.hosted_connection_id.is_none()
                        && !finalize_agent_bearer_use_in_tx(
                            conn,
                            &identity,
                            momo_auth::SCOPE_AGENT_PORT_CONNECT,
                        )
                        .await
                        .map_err(DbError::from)?)
                {
                    return Ok(AgentPortTransactionOutcome::Rejected(
                        AgentPortAuthError::InvalidToken,
                    ));
                }
                if proof == momo_auth::HostedProof::Activated {
                    write_audit(
                        conn,
                        &AuditEntry::new(
                            identity.workspace_id,
                            "hosted_agent.connection.activated",
                        )
                        .by(identity.member_id)
                        .about(identity.member_id)
                        .target(
                            "hosted_agent_connection",
                            identity
                                .hosted_connection_id
                                .expect("hosted proof has connection"),
                        )
                        .via_token(Some(identity.token_id))
                        .with_schema(
                            "momo.hosted_agent.connection.activated.v1",
                            json!({"audience":"/v1/mcp/agent-port"}),
                        ),
                    )
                    .await?;
                    // ADR-0185 D-C (c2): pairing→detected→active is the first
                    // moment resolve_welcome_target_in_tx can return Some for
                    // a hosted agent. Confirm is still paused/`detected`.
                    crate::routes::welcome::enqueue_owner_welcome_kickoff_in_tx(
                        conn,
                        identity.workspace_id,
                        Some(identity.member_id),
                        gateway_enabled,
                        hosted_delivery_enabled,
                        subscription_agents_enabled,
                        claude_subscription_agents_enabled,
                    )
                    .await?;
                }
                write_agent_bearer_audit(
                    conn,
                    &identity,
                    momo_auth::AUDIT_ACTION_USED,
                    momo_auth::SCOPE_AGENT_PORT_CONNECT,
                    "POST",
                    "/v1/mcp/agent-port",
                    true,
                )
                .await?;
            }
            Ok(AgentPortTransactionOutcome::Admission(
                AgentPortAdmission::Allowed(principal_from_agent_identity(identity)),
            ))
        })
    })
    .await;

    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) => {
            // A first-denial marker is only durable when its matching audit
            // transaction commits. Release exact reservations after rollback
            // so a later denial can retry the bounded audit; exact reservation
            // matching prevents a late failure from clearing a newer marker.
            let reservations = match reserved_rate_logs.lock() {
                Ok(mut reservations) => std::mem::take(&mut *reservations),
                Err(poisoned) => std::mem::take(&mut *poisoned.into_inner()),
            };
            for (key, reservation) in reservations {
                limiter_after_tx
                    .limiter
                    .release_log_reservation(&key, reservation);
            }

            // Never include the raw bearer or SQL bind values. This fixed
            // route context plus the typed DB error distinguishes transaction
            // and audit failures while the HTTP boundary remains opaque.
            tracing::error!(
                error = %error,
                route = "/v1/mcp/agent-port",
                "Agent Port authentication transaction failed"
            );
            return Err(AgentPortAuthError::Internal);
        }
    };

    match outcome {
        AgentPortTransactionOutcome::Admission(admission) => Ok(admission),
        AgentPortTransactionOutcome::Rejected(error) => Err(error),
    }
}

/// #3121 / #3927 — Judge a narrow push JWT (`push_fetch` / `push_action`)
/// against its closed route list BEFORE the database, returning the door's
/// distinct 403 reason on refusal.
pub(crate) fn verify_narrow_push_token_at_door(
    raw_token: &str,
    method: &str,
    path: &str,
    jwt_secret: &str,
    push_reply_enabled: bool,
) -> Result<(Principal, NarrowToken), ApiError> {
    match verify_app_push_fetch(raw_token, jwt_secret) {
        Ok(principal) => {
            if !push_fetch_route_allowed(method, path, principal.workspace_id) {
                return Err(ApiError::forbidden(
                    "push-fetch token is not allowed for this route",
                ));
            }
            Ok((principal, NarrowToken::PushFetch))
        }
        // Not the extension's token (a different `typ`): the one other
        // `typ` this spot knows is the lock screen's.
        Err(AuthError::NotAccessToken) => {
            let principal = verify_app_push_action(raw_token, jwt_secret)
                .map_err(|_| ApiError::unauthorized("not an access token"))?;
            // ADR-0204 증보 7 A7-4 — the reply sits behind the operator's switch,
            // judged here with the route list so that "off" is the same 403 as
            // "not on the list", before any query. The decision is never held.
            let allowed = match push_action_route(method, path, principal.workspace_id) {
                Some(PushActionRoute::Decision) => true,
                Some(PushActionRoute::Reply) => push_reply_enabled,
                None => false,
            };
            if !allowed {
                return Err(ApiError::forbidden(
                    "push-action token is not allowed for this route",
                ));
            }
            Ok((principal, NarrowToken::PushAction))
        }
        Err(_) => Err(ApiError::unauthorized("not an access token")),
    }
}

/// Reject the request unless it carries a credential this server accepts.
pub async fn require_principal(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let method = request.method().as_str().to_string();
    let path = request.uri().path().to_string();

    // #1114: the work-host branch runs FIRST, exactly where Swift's middleware
    // puts it (`AuthMiddleware.swift:43-62`) — a `MomoHost` authorization is
    // never a bearer, so falling through to `bearer_token` would answer
    // "missing bearer token" to a request that presented a perfectly good
    // credential of a different kind.
    if request
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(crate::work_host_auth::host_id_from_authorization)
        .is_some()
    {
        return authenticate_signed_host(state, request, next).await;
    }

    let presented = request
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(bearer_token);

    let Some(header) = presented else {
        // Swift `AuthMiddleware.swift:64-80`: only a request with NO bearer at
        // all may fall through to the deprecated shared secret.
        if accept_legacy_gateway_secret(&state, &request, &method, &path) {
            tracing::warn!(
                %path,
                "deprecated agent gateway shared secret accepted; rotate to agent_bearer"
            );
            request.extensions_mut().insert(LegacyGatewaySecret);
            return Ok(next.run(request).await);
        }
        return Err(ApiError::unauthorized("missing bearer token"));
    };

    let raw_token = header.to_string();

    if let Some(claimed_workspace) = agent_bearer_workspace_id(&raw_token) {
        let principal =
            authenticate_agent(&state, &raw_token, claimed_workspace, &method, &path).await?;
        // #6067 (ADR-0200 증보 8 L7 5): the credential's own workspace, after authentication.
        state.status_reaction_touched.touch(principal.workspace_id);
        let agent = principal.member_id;
        request.extensions_mut().insert(principal);
        return Ok(momo_db::tenant::REQUEST_AGENT_MEMBER
            .scope(agent, next.run(request))
            .await);
    }
    // ADR-0216 (#4660): a developer envelope — `momo_dev_v1…` (card, access) or
    // `momo_devr_v1…` (refresh), well-formed or not — is the developer door's alone.
    // Whatever it decides is final: such a bearer never falls through to the App JWT
    // verifier below. The closed table, the lookup, the budgets and the audit live in
    // `crate::dev_access`.
    if crate::dev_access::is_dev_envelope(&raw_token) {
        return crate::dev_access::require_dev_principal(&state, &raw_token, request, next).await;
    }
    let mut narrow: Option<NarrowToken> = None;
    let mut principal = match verify_app_access(&raw_token, &state.jwt_secret) {
        Ok(principal) => principal,
        // #3121 / #3927 — the two narrow tokens have their own `typ`s, so the
        // access verifier refuses them above; they are taught to exactly this
        // spot, one `typ` per verifier. A route list is judged BEFORE the
        // database, like the agent bearer's: anything off the list is a 403 that
        // never becomes a query.
        Err(AuthError::NotAccessToken) => {
            let (principal, kind) = verify_narrow_push_token_at_door(
                &raw_token,
                &method,
                &path,
                &state.jwt_secret,
                state.push_reply_enabled,
            )?;
            narrow = Some(kind);
            principal
        }
        Err(error) => {
            return Err(match error {
                AuthError::InvalidToken(_) => ApiError::unauthorized("invalid or expired token"),
                AuthError::NotAccessToken => ApiError::unauthorized("not an access token"),
                // Unreachable on this path (`verify_app_access` never returns it),
                // but named rather than caught by a wildcard so a future variant
                // fails the build instead of silently reusing another message.
                AuthError::NotRefreshToken => ApiError::unauthorized("not a refresh token"),
                AuthError::MalformedClaims => ApiError::unauthorized("malformed token claims"),
            });
        }
    };

    // MOMO-300 revocation check, fail-closed: an unknown/revoked/expired row is
    // a 401, and so is a token that was never recorded.
    let workspace_id = principal.workspace_id;
    let state_of_token = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let state = token_state(conn, &raw_token).await.map_err(DbError::from)?;
            // #3121 / #3927 — a narrow token is valid only while the session it
            // was minted under can still rotate (derived, not swept). Each kind
            // is judged on its OWN label, so a row of the other kind is not live
            // for this one.
            if let (Some(kind), TokenState::Active { id }) = (narrow, state) {
                let live = match kind {
                    NarrowToken::PushFetch => push_fetch_session_live(conn, id).await,
                    NarrowToken::PushAction => push_action_session_live(conn, id).await,
                }
                .map_err(DbError::from)?;
                if !live {
                    return Ok(TokenState::Revoked { id });
                }
            }
            Ok(state)
        })
    })
    .await
    .map_err(|error| ApiError::internal("auth.token_state", error))?;

    principal.token_id = Some(
        state_of_token
            .require_active()
            .map_err(|rejection| ApiError::unauthorized(rejection.message()))?,
    );

    match narrow {
        Some(NarrowToken::PushAction) => {
            request.extensions_mut().insert(PushActionCredential);
        }
        Some(NarrowToken::PushFetch) => {
            request.extensions_mut().insert(PushFetchCredential);
        }
        // A plain access token: a person's full app session (#5814).
        None => {
            request.extensions_mut().insert(FullPersonSession);
        }
    }
    // #6067 (ADR-0200 증보 8 L7 5): the credential's own workspace, after the token was found live.
    state.status_reaction_touched.touch(principal.workspace_id);
    let kind = principal.kind;
    let member_id = principal.member_id;
    request.extensions_mut().insert(principal);
    Ok(match kind {
        PrincipalKind::Agent => {
            momo_db::tenant::REQUEST_AGENT_MEMBER
                .scope(member_id, next.run(request))
                .await
        }
        // ADR-0177 증보 D17: every human credential that reaches this point — a session access
        // token, the push-fetch token and the push-action token alike — binds the requester value
        // for every tenant transaction the request opens.
        PrincipalKind::Human => {
            momo_db::tenant::REQUEST_HUMAN_MEMBER
                .scope(member_id, next.run(request))
                .await
        }
        // A work host is not a person and holds no conversation of its own (it never reaches this
        // branch today — `authenticate_signed_host` answers first). Named, not a wildcard, so a new
        // principal kind must decide here.
        PrincipalKind::WorkHost => next.run(request).await,
    })
}

/// The `MomoHost` branch: verify the v2 request signature and install a
/// [`PrincipalKind::WorkHost`] principal (#1114 — Swift `AuthMiddleware`
/// :43-62).
///
/// Three properties this function must keep, each of which is a way the branch
/// could otherwise become a hole:
///
/// 1. **The workspace comes from the path, and only the path.** A daemon holds
///    no token that names a tenant, so there is nothing else to read it from —
///    and [`crate::work_host_auth::authenticate_signed_host_request`] then opens
///    its tenant transaction with that id, so a signature minted for workspace A
///    cannot verify against a `work_host` row in workspace B. The route's own
///    `workspace_scope` re-compares it against the principal afterwards.
/// 2. **The body is buffered only on this branch.** Every other credential leaves
///    the request stream untouched; here the raw bytes are the signed material,
///    so they must be read before the handler and handed back to it unchanged.
///    The ceiling is the authenticator's own
///    [`crate::work_host_auth::MAX_SIGNED_BODY_BYTES`], so an unauthenticated
///    caller cannot make the server buffer arbitrary volume.
/// 3. **A failure here is a 401, never a fall-through.** A request that presented
///    `MomoHost` and could not prove it does not get a second chance as a bearer.
async fn authenticate_signed_host(
    state: AppState,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    use crate::work_host_auth::{
        authenticate_signed_host_request, signed_request_unauthorized, MAX_SIGNED_BODY_BYTES,
    };

    let (parts, body) = request.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, MAX_SIGNED_BODY_BYTES).await else {
        return Err(signed_request_unauthorized());
    };

    // `/v1/workspaces/{ws}/…` — segment 2. Every signable path has this shape
    // (`is_allowed_signed_path` refuses anything else before the id is read).
    let path = parts.uri.path().to_string();
    let Some(Ok(workspace_id)) = path
        .split('/')
        .filter(|part| !part.is_empty())
        .nth(2)
        .map(uuid::Uuid::parse_str)
    else {
        return Err(signed_request_unauthorized());
    };

    // The whole URI, not `path`: a query string is outside the signature, and
    // the authenticator refuses one only if it can see it (ADR-0188 D7).
    let signed = authenticate_signed_host_request(
        &state,
        &parts.method,
        &parts.uri,
        &parts.headers,
        &bytes,
        workspace_id,
    )
    .await?;

    let mut request = Request::from_parts(parts, axum::body::Body::from(bytes));
    // `token_id` carries the HOST id, matching Swift (`tokenID: identity.hostID`)
    // and the rule `routes::shared::audit_via_token_id` exists to enforce: it is
    // not a `token` row, so it must never reach `audit_log.via_token_id`.
    request.extensions_mut().insert(Principal {
        member_id: signed.owner_member_id,
        workspace_id: signed.workspace_id,
        token_id: Some(signed.host_id),
        scopes: vec![],
        kind: PrincipalKind::WorkHost,
    });
    Ok(next.run(request).await)
}

/// Whether the deprecated shared secret authenticates this request.
///
/// Four conditions, and none of them is optional:
///   1. gateway mode is on, the operator opted in, and the secret is a real value
///      ([`crate::config::AgentGatewaySettings::legacy_secret_enabled`]);
///   2. the route is a **gateway callback** — the secret names a process, so it
///      cannot stand in for a member anywhere else;
///   3. the header is present and decodes as text;
///   4. it matches in **constant time** (`ConstantTime.equals`) — a `==` would
///      leak the secret one byte at a time to anyone who can time the response,
///      and a bare shared secret has no other binding to fall back on.
fn accept_legacy_gateway_secret(
    state: &AppState,
    request: &Request,
    method: &str,
    path: &str,
) -> bool {
    if !state.agent_gateway.legacy_secret_enabled() {
        return false;
    }
    if !is_gateway_callback_route(method, path) {
        return false;
    }
    request
        .headers()
        .get(GATEWAY_SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|presented| constant_time_eq(presented, &state.agent_gateway.secret))
}

/// Resolve an agent bearer to a [`Principal`], auditing the attempt.
///
/// The **allow-list is checked before the database** (Swift :84-89): a route no
/// agent may reach is a 403 that never becomes a query, so an agent credential
/// cannot be used to probe for the existence of rows on surfaces it has no
/// business touching.
///
/// The lookup, the `last_used_at` touch and the audit row share one tenant
/// transaction keyed by the workspace **the envelope claims** — which RLS then
/// makes true or empty. There is no way for this to read a token row belonging to
/// another tenant.
async fn authenticate_agent(
    state: &AppState,
    raw_token: &str,
    claimed_workspace: uuid::Uuid,
    method: &str,
    path: &str,
) -> Result<Principal, ApiError> {
    // Classify the credential before the generic route→scope table is
    // consulted.  This preflight is SELECT-only and its rejection is the same
    // generic 403 used for every agent bearer on a closed route, so it neither
    // touches last_used/audit nor exposes whether a presented secret exists.
    let token = raw_token.to_string();
    let class = with_tenant_tx(&state.pool, claimed_workspace, move |conn| {
        Box::pin(async move {
            classify_agent_bearer_in_tx(conn, claimed_workspace, &token)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .map_err(|error| ApiError::internal("auth.agent_bearer_class", error))?;
    match class {
        AgentBearerClass::HostedAgentPort
            if method != "POST" || path != momo_auth::HOSTED_AGENT_PORT_AUDIENCE =>
        {
            return Err(ApiError::forbidden(
                "agent bearer is not allowed for this route",
            ));
        }
        AgentBearerClass::InvalidHostedBinding => {
            return Err(ApiError::forbidden(
                "agent bearer is not allowed for this route",
            ));
        }
        AgentBearerClass::GenericOrUnknown | AgentBearerClass::HostedAgentPort => {}
    }
    let Some(required_scope) = required_agent_scope(method, path) else {
        return Err(ApiError::forbidden(
            "agent bearer is not allowed for this route",
        ));
    };

    let resolution = resolve_agent_bearer_for_scope(
        state,
        raw_token,
        claimed_workspace,
        required_scope,
        method,
        path,
    )
    .await?;

    let identity = resolution
        .require_scoped(required_scope)
        .map_err(|rejection| {
            if rejection.is_forbidden() {
                ApiError::forbidden(rejection.to_string())
            } else {
                ApiError::unauthorized(rejection.to_string())
            }
        })?;

    Ok(principal_from_agent_identity(identity))
}

fn principal_from_agent_identity(identity: AgentBearerIdentity) -> Principal {
    Principal {
        member_id: identity.member_id,
        workspace_id: identity.workspace_id,
        token_id: Some(identity.token_id),
        scopes: identity.scopes,
        kind: PrincipalKind::Agent,
    }
}

async fn write_agent_bearer_audit(
    conn: &mut momo_db::sqlx::PgConnection,
    identity: &AgentBearerIdentity,
    action: &str,
    required_scope: &str,
    method: &str,
    path: &str,
    granted: bool,
) -> Result<(), DbError> {
    let mut entry = AuditEntry::new(identity.workspace_id, action)
        .by(identity.member_id)
        .via_token(Some(identity.token_id))
        .with_schema(
            AUDIT_DETAIL_SCHEMA,
            json!({
                "method": method,
                "path": path,
                "required_scope": required_scope,
                "granted": granted,
            }),
        );
    entry.target_type = Some("route".to_string());
    write_audit(conn, &entry).await?;
    Ok(())
}

/// Resolve one agent bearer for a caller-supplied closed scope while preserving
/// the existing tenant transaction, conditional last-used touch, and audit
/// semantics.
///
/// The REST middleware chooses the scope through [`required_agent_scope`]. The
/// Agent Port adapter supplies its single compile-time scope and maps the
/// resulting resolution to MCP-specific `WWW-Authenticate` challenges. Keeping
/// the protocol mapping outside this function prevents a second token query or
/// a second revocation contract.
pub(crate) async fn resolve_agent_bearer_for_scope(
    state: &AppState,
    raw_token: &str,
    claimed_workspace: uuid::Uuid,
    required_scope: &'static str,
    method: &str,
    path: &str,
) -> Result<AgentBearerResolution, ApiError> {
    let token = raw_token.to_string();
    let audited_method = method.to_string();
    let audited_path = path.to_string();
    with_tenant_tx(&state.pool, claimed_workspace, {
        move |conn| {
            Box::pin(async move {
                let resolution =
                    resolve_agent_bearer_in_tx(conn, claimed_workspace, &token, required_scope)
                        .await
                        .map_err(DbError::from)?;

                if let AgentBearerResolution::Active { identity, .. } = &resolution {
                    if identity.hosted_connection_id.is_some()
                        && identity.audience.as_deref() != Some(audited_path.as_str())
                    {
                        return Ok(AgentBearerResolution::Unknown);
                    }
                }

                // A granted use is finalized conditionally so a concurrent
                // revoke/membership removal between SELECT and UPDATE fails
                // closed without a false used audit.
                if let AgentBearerResolution::Active {
                    identity,
                    scope_granted: true,
                } = &resolution
                {
                    if !finalize_agent_bearer_use_in_tx(conn, identity, required_scope)
                        .await
                        .map_err(DbError::from)?
                    {
                        return Ok(AgentBearerResolution::Unknown);
                    }
                }

                // Used and scope-denied audit rows remain in this transaction,
                // so neither can survive a rolled-back credential decision.
                if let Some(action) = resolution.audit_action() {
                    if let AgentBearerResolution::Active { identity, .. } = &resolution {
                        write_agent_bearer_audit(
                            conn,
                            identity,
                            action,
                            required_scope,
                            &audited_method,
                            &audited_path,
                            action == momo_auth::AUDIT_ACTION_USED,
                        )
                        .await?;
                    }
                }
                Ok(resolution)
            })
        }
    })
    .await
    .map_err(|error| ApiError::internal("auth.agent_bearer", error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_any_case_of_the_bearer_scheme() {
        assert_eq!(bearer_token("Bearer abc.def.ghi"), Some("abc.def.ghi"));
        assert_eq!(bearer_token("bearer abc.def.ghi"), Some("abc.def.ghi"));
        assert_eq!(bearer_token("BEARER  abc "), Some("abc"));
    }

    #[test]
    fn rejects_other_schemes_and_empty_tokens() {
        assert_eq!(bearer_token("Basic dXNlcjpwYXNz"), None);
        assert_eq!(bearer_token("Bearer "), None);
        assert_eq!(bearer_token("abc.def.ghi"), None);
    }
}
