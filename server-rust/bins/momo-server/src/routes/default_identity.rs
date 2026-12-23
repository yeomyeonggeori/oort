//! #8164 — the default identity (코메토) in a workspace that already exists.
//!
//! ```text
//! POST /v1/workspaces/{ws}/default-identity   {"confirm": true}?
//! ```
//!
//! A new workspace seats it by itself (`claim.rs`, `workspaces.rs`). Here a workspace **owner or
//! admin** asks for it, on their own app session: an agent, a developer token and an installation
//! operator who is not an admin of the workspace cannot. What it does is
//! `momo_workspace_actions::team_ai::summon_default_identity_in_tx`: one member however often it is
//! asked, the team AI already there is the one that stays, and a team AI that was stopped or removed
//! comes back only when the request says the person was asked (`confirm`).
//!
//! `MOMO_DEFAULT_IDENTITY_SEAT` is about seating **by itself**, so it does not close this route: an
//! admin could already turn a team AI on through the settings switch on such an instance.
//!
//! [`seat_password_installed_workspace`] is the third way in: a server first installed with a
//! password has no claim request to seat in, so the api does it once at boot, where the owner
//! bootstrap SQL left a marker. A server installed before carries no marker and is left alone.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_db::{with_tenant_tx, DbError};
use momo_settings::lock_membership_mutation;
use momo_workspace_actions::team_ai::{
    seat_default_identity_guarded_in_tx, summon_default_identity_in_tx,
    take_first_seat_pending_in_tx, SeatOutcome, SummonAsk, SummonBlock, SummonOutcome,
    SummonRequest, DEFAULT_IDENTITY_HANDLE, SETTINGS_FIRST_SEAT_PENDING_KEY,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

const HUMAN_ONLY: &str = "seating the default identity requires a person's app session";
const ADMIN_ONLY: &str = "workspace owner or admin required";

/// The team AI was stopped here; send `confirm: true` after asking the person.
pub const CODE_STOPPED: &str = "default_identity_stopped";
/// The team AI was removed here; send `confirm: true` after asking the person.
pub const CODE_REMOVED: &str = "default_identity_removed";
pub const CODE_SUSPENDED: &str = "default_identity_suspended";
pub const CODE_BANNED: &str = "default_identity_banned";
pub const CODE_HANDLE_TAKEN: &str = "default_identity_handle_taken";

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatDefaultIdentityRequest {
    /// The person was told it had been stopped or removed here, and asked again.
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SeatDefaultIdentityResponse {
    /// `seated` · `adopted` · `returned` · `already_seated`.
    pub outcome: &'static str,
    pub agent_member_id: String,
    pub display_name: String,
    pub handle: String,
    /// `ready` · `missing` · `unknown` — whether the team AI key opens. `missing`: it answers
    /// with its fixed lines until a key is added.
    pub team_key: &'static str,
}

fn team_key_word(opens: Option<bool>) -> &'static str {
    match opens {
        Some(true) => "ready",
        Some(false) => "missing",
        None => "unknown",
    }
}

struct Settled {
    outcome: &'static str,
    member_id: Uuid,
    display_name: String,
    handle: String,
}

/// `POST /v1/workspaces/{ws}/default-identity`
pub async fn seat(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Option<Json<SeatDefaultIdentityRequest>>,
) -> Result<Json<SeatDefaultIdentityResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(HUMAN_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let confirmed = body.is_some_and(|Json(request)| request.confirm);
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let gateway_enabled = state.agent_gateway.enabled();
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;

    let outcome: DbRejectable<Settled> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            // Refused before the lock by a read that takes none, and judged again under it: every
            // role change, suspension and removal takes the same lock, so the second answer holds
            // until this transaction ends.
            if !is_workspace_admin(conn, workspace_id, actor_member_id).await? {
                return Ok(Err(ApiError::forbidden(ADMIN_ONLY)));
            }
            lock_membership_mutation(conn, workspace_id).await?;
            if !is_workspace_admin(conn, workspace_id, actor_member_id).await? {
                return Ok(Err(ApiError::forbidden(ADMIN_ONLY)));
            }
            let owner_member_id = momo_agent::resolve_welcome_owner_in_tx(conn, workspace_id)
                .await?
                .unwrap_or(actor_member_id);
            let summoned = summon_default_identity_in_tx(
                conn,
                workspace_id,
                SummonRequest {
                    owner_member_id,
                    actor_member_id,
                    via_token_id,
                    confirmed,
                },
            )
            .await?;
            let (outcome, member_id) = match summoned {
                SummonOutcome::Seated { member_id } => ("seated", member_id),
                SummonOutcome::Adopted { member_id } => ("adopted", member_id),
                SummonOutcome::Returned { member_id } => ("returned", member_id),
                SummonOutcome::AlreadySeated { member_id } => ("already_seated", member_id),
                refused => return Ok(Err(refusal(refused))),
            };
            if matches!(summoned, SummonOutcome::Seated { .. }) {
                // A member the workspace never had: the first owner's first welcome, once
                // (ADR-0181 D2 · D4 — nothing when they were already greeted).
                crate::routes::welcome::enqueue_owner_welcome_kickoff_in_tx(
                    conn,
                    workspace_id,
                    Some(member_id),
                    gateway_enabled,
                    hosted_delivery_enabled,
                    subscription_agents_enabled,
                    claude_subscription_agents_enabled,
                )
                .await?;
            }
            let (display_name, handle): (String, String) = momo_db::sqlx::query_as(
                "SELECT display_name, handle FROM member WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(member_id)
            .fetch_one(&mut *conn)
            .await?;
            Ok(Ok(Settled {
                outcome,
                member_id,
                display_name,
                handle,
            }))
        })
    })
    .await;
    let settled = settle_db("default_identity.seat", outcome)?;
    // Judged now, after the commit, on every answer — also `already_seated`: a key added since the
    // seat must not still read as missing. The same call keeps the record the roster's `asleep`
    // reads; it opens no envelope and writes only when the verdict changed.
    let opens = crate::routes::roster::record_seat_time_key_verdict(&state, workspace_id).await;
    Ok(Json(SeatDefaultIdentityResponse {
        outcome: settled.outcome,
        agent_member_id: settled.member_id.to_string(),
        display_name: settled.display_name,
        handle: settled.handle,
        team_key: team_key_word(opens),
    }))
}

async fn is_workspace_admin(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(active_workspace_role(conn, workspace_id, member_id)
        .await?
        .is_some_and(|role| role.is_admin()))
}

fn refusal(outcome: SummonOutcome) -> ApiError {
    let (code, message) = match outcome {
        SummonOutcome::Ask(SummonAsk::Stopped) => (
            CODE_STOPPED,
            "the team AI was turned off here; confirm to bring it back",
        ),
        SummonOutcome::Ask(SummonAsk::Removed) => (
            CODE_REMOVED,
            "the team AI was removed here; confirm to bring it back",
        ),
        SummonOutcome::Blocked(SummonBlock::Suspended) => (
            CODE_SUSPENDED,
            "the team AI member is suspended; reinstate it first",
        ),
        SummonOutcome::Blocked(SummonBlock::Archived) => (
            momo_agent::CODE_TEAM_AGENT_ARCHIVED,
            "the team AI is archived; restore it first",
        ),
        SummonOutcome::Blocked(SummonBlock::Banned) => (
            CODE_BANNED,
            "the team AI's handle is banned here; lift the ban first",
        ),
        SummonOutcome::HandleTaken => (
            CODE_HANDLE_TAKEN,
            "the 'cometto' handle belongs to another member",
        ),
        SummonOutcome::OwnerNotEligible => {
            return ApiError::forbidden("the workspace has no active owner to attribute it to")
        }
        SummonOutcome::Seated { .. }
        | SummonOutcome::Adopted { .. }
        | SummonOutcome::Returned { .. }
        | SummonOutcome::AlreadySeated { .. } => {
            return ApiError::internal("default_identity.refusal", "a success mapped as an error")
        }
    };
    ApiError::coded(StatusCode::CONFLICT, code, message)
}

/// How long the api waits at boot for [`seat_password_installed_workspace`] before it starts serving
/// without it. The marker is only gone when the transaction commits, so the next boot tries again.
const FIRST_SEAT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Seat the default identity in the first workspace of a server that was **just** installed with a
/// password (`MOMO_INITIAL_OWNER_PASSWORD`). Run once at boot, before the api listens.
///
/// It acts only on the marker [`SETTINGS_FIRST_SEAT_PENDING_KEY`], which the owner bootstrap SQL
/// writes when it creates that password in a workspace nobody has signed in to. No marker (every
/// server installed before, and every later boot) = nothing. An instance that declined
/// (`MOMO_DEFAULT_IDENTITY_SEAT`) loses the marker without a seat, so changing the value months later
/// does not seat a workspace that is no longer new.
///
/// Never fails the boot. A seat that hit a database error keeps the marker for the next one.
pub async fn seat_password_installed_workspace(state: &AppState) {
    let workspace_id = crate::routes::auth_routes::DEMO_WORKSPACE_ID;
    match tokio::time::timeout(
        FIRST_SEAT_TIMEOUT,
        seat_first_workspace(state, workspace_id),
    )
    .await
    {
        Ok(Ok(false)) => {}
        Ok(Ok(true)) => {
            crate::routes::roster::record_seat_time_key_verdict(state, workspace_id).await;
            tracing::info!(
                handle = DEFAULT_IDENTITY_HANDLE,
                "default identity: seated at first boot"
            );
        }
        Ok(Err(error)) => {
            tracing::warn!(error = %error, "default identity: the first boot seat failed; the next boot tries again");
        }
        Err(_) => {
            tracing::warn!(
                "default identity: the first boot seat timed out; the next boot tries again"
            );
        }
    }
}

async fn seat_first_workspace(state: &AppState, workspace_id: Uuid) -> Result<bool, DbError> {
    let seat_enabled = state.default_identity_seat_enabled;
    let gateway_enabled = state.agent_gateway.enabled();
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if !take_first_seat_pending_in_tx(conn, workspace_id).await? {
                return Ok(false);
            }
            if !seat_enabled {
                return Ok(false);
            }
            let Some(owner_member_id) =
                momo_agent::resolve_welcome_owner_in_tx(conn, workspace_id).await?
            else {
                return Ok(false);
            };
            let seated =
                seat_default_identity_guarded_in_tx(conn, workspace_id, owner_member_id).await?;
            if seated == SeatOutcome::Failed {
                // The seat rolled itself back (one audit row); put the marker back for next time.
                momo_db::sqlx::query(
                    "UPDATE workspace \
                        SET settings = settings || jsonb_build_object($2::text, true) \
                      WHERE id = $1",
                )
                .bind(workspace_id)
                .bind(SETTINGS_FIRST_SEAT_PENDING_KEY)
                .execute(&mut *conn)
                .await?;
            }
            if !crate::routes::roster::seat_outcome_is_seated(seated, workspace_id) {
                return Ok(false);
            }
            // The first owner's first welcome, as the claim path queues it.
            crate::routes::welcome::enqueue_welcome_kickoff_in_tx(
                conn,
                workspace_id,
                owner_member_id,
                gateway_enabled,
                hosted_delivery_enabled,
                subscription_agents_enabled,
                claude_subscription_agents_enabled,
                None,
            )
            .await?;
            Ok(true)
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every refusal is a 409 with a word of its own: the screen asks only on two of them.
    #[test]
    fn each_refusal_has_its_own_code() {
        let codes: Vec<(StatusCode, Option<&'static str>)> = [
            SummonOutcome::Ask(SummonAsk::Stopped),
            SummonOutcome::Ask(SummonAsk::Removed),
            SummonOutcome::Blocked(SummonBlock::Suspended),
            SummonOutcome::Blocked(SummonBlock::Archived),
            SummonOutcome::Blocked(SummonBlock::Banned),
            SummonOutcome::HandleTaken,
        ]
        .into_iter()
        .map(|outcome| {
            let error = refusal(outcome);
            (error.status, error.code)
        })
        .collect();
        assert!(codes
            .iter()
            .all(|(status, _)| *status == StatusCode::CONFLICT));
        let words: std::collections::BTreeSet<_> = codes
            .iter()
            .map(|(_, code)| code.expect("a code"))
            .collect();
        assert_eq!(words.len(), codes.len(), "{words:?}");
    }

    #[test]
    fn an_undecided_key_is_never_called_missing() {
        assert_eq!(team_key_word(None), "unknown");
        assert_eq!(team_key_word(Some(false)), "missing");
        assert_eq!(team_key_word(Some(true)), "ready");
    }
}
