//! Team agent lifecycle — rest, wake, archive, and restore (#7658 · 보1).
//!
//! Grounded in:
//! * ADR-0229 D1-8 · R17 · R18 · D3 (「처음 값은 꺼짐」) · 위협 표 「회수 · 보관 뒤에도 읽기 · 전달 · 게시가 이어짐」 · 수용 기준 「팀 에이전트 보관」
//! * ADR-0228 D1 (「쉬게 하기」 · 「보관」)
//!
//! ## Core invariants
//!
//! 1. **Classified team agents only.** Personal agents and pending-classification rows
//!    are refused with zero writes (`RefusedNotTeam` / `RefusedClassificationPending`).
//! 2. **Strict caller boundary (R17 · R18).** Only an active, non-deleted human
//!    workspace admin (`owner` | `admin`) OR the agent's currently active, non-deleted,
//!    non-guest human co-managing owner (resolved via
//!    [`crate::classification::active_co_managing_owner_in_tx`]) may change state.
//!    Ordinary members, channel admins, guests, agents, and former owners after transfer
//!    (no active co-managing owner) are refused with zero writes.
//! 3. **Higher-level stop blocks co-managing owner wake (R17).** While a member suspension
//!    (`member.status = 'suspended'`) or an administrator stop (`agent_profile.paused_by_admin`)
//!    is active, a non-admin co-managing owner's wake is refused (`RefusedHigherStopActive`).
//! 4. **Archive preserves identity and bindings (D1-8).** Archiving records
//!    `team_agent_lifecycle.state = 'archived'` + `archived_at` and retires pending runs/jobs,
//!    leaving `member`, `membership` (channel seats), past `message` rows, subscriptions,
//!    keys, and app connection rows intact. Restoring returns the same member ID and seats
//!    without reactivating any connection revoked during archive.
//! 5. **Idempotent transitions.** Repeating the same target state returns `NoOp` with zero
//!    writes, zero extra audit rows, and zero extra notifications.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::{
    active_co_managing_owner_in_tx, co_managing_owner_authorizes, parse_stored_classification,
    AgentClassification, AgentClassificationStatus, MemberQualificationFacts,
};

/// Closed 409 error code when a non-team (personal) agent is passed to a team lifecycle route.
pub const CODE_TEAM_AGENT_REQUIRED: &str = "team_agent_required";

/// Closed 409 error code when a higher-level stop (`paused_by_admin` or `member.status = 'suspended'`)
/// prevents waking the team agent.
pub const CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE: &str = "team_agent_higher_stop_active";

/// Closed 409 error code when an action cannot run on an archived team agent (e.g. rest/wake/pause/run).
pub const CODE_TEAM_AGENT_ARCHIVED: &str = "team_agent_archived";

/// Closed run cancellation code and outbox error label when a queued run/job is closed
/// because its team agent was archived.
pub const TEAM_AGENT_ARCHIVED_RUN_CODE: &str = "team_agent_archived";

/// Closed lifecycle status vocabulary exposed on the wire and stored in `team_agent_lifecycle.state`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamAgentLifecycleStatus {
    /// Working — visible on roster & mention candidates, callable normally.
    Active,
    /// Resting — visible on roster, calling replies with the resting notice and starts 0 runs.
    Resting,
    /// Archived — excluded from roster & mention candidates; all delivery/model/app/read/inbox doors closed.
    Archived,
}

impl TeamAgentLifecycleStatus {
    pub const ALL: [Self; 3] = [Self::Active, Self::Resting, Self::Archived];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Resting => "resting",
            Self::Archived => "archived",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(Self::Active),
            "resting" => Some(Self::Resting),
            "archived" => Some(Self::Archived),
            _ => None,
        }
    }
}

/// The four team-agent lifecycle transitions (ADR-0229 R17 · R18).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamAgentLifecycleAction {
    /// 쉬게 하기 (R17)
    Rest,
    /// 깨우기 (R17)
    Wake,
    /// 보관 (R18)
    Archive,
    /// 되살리기 (R18)
    Restore,
}

impl TeamAgentLifecycleAction {
    pub const ALL: [Self; 4] = [Self::Rest, Self::Wake, Self::Archive, Self::Restore];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Rest => "rest",
            Self::Wake => "wake",
            Self::Archive => "archive",
            Self::Restore => "restore",
        }
    }

    pub const fn audit_action(self) -> &'static str {
        match self {
            Self::Rest => "team_agent.rested",
            Self::Wake => "team_agent.woken",
            Self::Archive => "team_agent.archived",
            Self::Restore => "team_agent.restored",
        }
    }
}

/// Snapshot of a team agent's classification, pause, suspension, and archive state
/// used by the pure lifecycle decision function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamAgentLifecycleSnapshot {
    pub classification: Option<AgentClassification>,
    pub classification_status: AgentClassificationStatus,
    pub active_co_managing_owner: Option<Uuid>,
    pub member_suspended: bool,
    pub paused: bool,
    pub paused_by_admin: bool,
    pub archived: bool,
}

impl TeamAgentLifecycleSnapshot {
    pub const fn status(&self) -> TeamAgentLifecycleStatus {
        if self.archived {
            TeamAgentLifecycleStatus::Archived
        } else if self.paused {
            TeamAgentLifecycleStatus::Resting
        } else {
            TeamAgentLifecycleStatus::Active
        }
    }
}

/// Outcome of judging one of the four lifecycle actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamAgentLifecycleDecision {
    /// Put the team agent to rest (`paused = true`, `paused_by_admin = set_admin_stop`).
    ApplyRest {
        set_admin_stop: bool,
        notify_co_owner: bool,
    },
    /// Wake the team agent (`paused = false`, `paused_by_admin = false`).
    ApplyWake { notify_co_owner: bool },
    /// Archive the team agent (`archived_at = now()`, retire queued runs/jobs).
    ApplyArchive { notify_co_owner: bool },
    /// Restore the archived team agent (`archived_at = NULL`, clear non-admin pause so it is working).
    ApplyRestore {
        clear_pause: bool,
        notify_co_owner: bool,
    },
    /// Requested state already holds (0 writes, 0 audits, 0 notifications).
    NoOp,
    /// Caller lacks authority (regular member, channel admin, guest, agent, transferred former owner).
    RefusedForbidden,
    /// Target is `Classified + Personal`.
    RefusedNotTeam,
    /// Target is `Pending` classification.
    RefusedClassificationPending,
    /// Higher-level stop (`member.status = 'suspended'` or `paused_by_admin`) blocks wake.
    RefusedHigherStopActive,
    /// Target is archived; rest/wake cannot run until restored.
    RefusedArchived,
}

/// Pure single-source-of-truth state machine for team-agent rest/wake/archive/restore
/// (ADR-0229 R17 · R18 · #7658).
pub fn decide_team_agent_lifecycle(
    snapshot: &TeamAgentLifecycleSnapshot,
    actor_member_id: Uuid,
    actor_qualification: Option<MemberQualificationFacts>,
    action: TeamAgentLifecycleAction,
) -> TeamAgentLifecycleDecision {
    let Some(qual) = actor_qualification else {
        return TeamAgentLifecycleDecision::RefusedForbidden;
    };
    if !qual.is_active_non_guest_human() {
        return TeamAgentLifecycleDecision::RefusedForbidden;
    }
    let Some(actor_role) = qual.role else {
        return TeamAgentLifecycleDecision::RefusedForbidden;
    };

    let is_workspace_admin = actor_role.is_admin();
    let is_co_managing_owner = co_managing_owner_authorizes(
        snapshot.classification_status,
        snapshot.classification,
        snapshot.active_co_managing_owner,
        actor_member_id,
        Some(qual),
    );

    // Non-admin callers who are not the active co-managing owner of a classified
    // team agent receive a uniform 403 regardless of whether the target is
    // personal, pending, or team (no classification oracle).
    if !is_workspace_admin && !is_co_managing_owner {
        return TeamAgentLifecycleDecision::RefusedForbidden;
    }

    // Classification boundary (AC-8): only workspace admins reach this point for
    // personal/pending targets (`is_co_managing_owner` is only true for classified team).
    match (snapshot.classification_status, snapshot.classification) {
        (AgentClassificationStatus::Pending, _) | (_, None) => {
            return TeamAgentLifecycleDecision::RefusedClassificationPending;
        }
        (AgentClassificationStatus::Classified, Some(AgentClassification::Personal)) => {
            return TeamAgentLifecycleDecision::RefusedNotTeam;
        }
        (AgentClassificationStatus::Classified, Some(AgentClassification::Team)) => {}
    }

    // Admin action targeting a team agent whose active co-managing owner is someone else
    // produces 1 owner notification; self-action (`is_co_managing_owner`) produces 0.
    let notify_co_owner = is_workspace_admin && !is_co_managing_owner;

    match action {
        TeamAgentLifecycleAction::Rest => {
            if snapshot.archived {
                return TeamAgentLifecycleDecision::RefusedArchived;
            }
            if is_workspace_admin && !is_co_managing_owner {
                // Non-co-owner workspace admin sets higher-level admin stop (`paused_by_admin = true`).
                if snapshot.paused && snapshot.paused_by_admin {
                    TeamAgentLifecycleDecision::NoOp
                } else {
                    TeamAgentLifecycleDecision::ApplyRest {
                        set_admin_stop: true,
                        notify_co_owner,
                    }
                }
            } else {
                // Co-managing owner (including admin who is also the co-managing owner):
                // if already paused (even by admin), preserve existing stop flag and no-op.
                if snapshot.paused {
                    TeamAgentLifecycleDecision::NoOp
                } else {
                    TeamAgentLifecycleDecision::ApplyRest {
                        set_admin_stop: false,
                        notify_co_owner: false,
                    }
                }
            }
        }
        TeamAgentLifecycleAction::Wake => {
            if snapshot.archived {
                return TeamAgentLifecycleDecision::RefusedArchived;
            }
            // Member-level suspension (`member.status = 'suspended'`) is a higher stop
            // that blocks waking until the suspension itself is lifted.
            if snapshot.member_suspended {
                return TeamAgentLifecycleDecision::RefusedHigherStopActive;
            }
            // Admin-imposed pause (`paused_by_admin = true`) blocks a non-admin co-managing
            // owner from waking the agent; a workspace admin may lift it.
            if snapshot.paused_by_admin && !is_workspace_admin {
                return TeamAgentLifecycleDecision::RefusedHigherStopActive;
            }
            if !snapshot.paused {
                TeamAgentLifecycleDecision::NoOp
            } else {
                TeamAgentLifecycleDecision::ApplyWake { notify_co_owner }
            }
        }
        TeamAgentLifecycleAction::Archive => {
            if snapshot.archived {
                TeamAgentLifecycleDecision::NoOp
            } else {
                TeamAgentLifecycleDecision::ApplyArchive { notify_co_owner }
            }
        }
        TeamAgentLifecycleAction::Restore => {
            if !snapshot.archived {
                TeamAgentLifecycleDecision::NoOp
            } else {
                // Restoring returns the agent to working state (`active`) unless a higher-level
                // stop (`member_suspended` or an admin pause held against a non-admin caller)
                // keeps it paused/resting.
                let clear_pause = snapshot.paused
                    && !snapshot.member_suspended
                    && (!snapshot.paused_by_admin || is_workspace_admin);
                TeamAgentLifecycleDecision::ApplyRestore {
                    clear_pause,
                    notify_co_owner,
                }
            }
        }
    }
}

/// Locked row state returned by [`lock_team_agent_lifecycle_in_tx`].
#[derive(Debug, Clone)]
pub struct LockedTeamAgentLifecycle {
    pub snapshot: TeamAgentLifecycleSnapshot,
    pub archived_at: Option<DateTime<Utc>>,
    pub restored_at: Option<DateTime<Utc>>,
}

/// Row values returned after applying a lifecycle write.
#[derive(Debug, Clone)]
pub struct TeamAgentLifecycleRow {
    pub state: TeamAgentLifecycleStatus,
    pub archived_at: Option<DateTime<Utc>>,
    pub restored_at: Option<DateTime<Utc>>,
}

/// Single-source-of-truth read for whether an agent is currently archived.
///
/// Fails closed if the agent is archived (`true`). Absent row or `archived_at IS NULL`
/// means not archived (`false`).
pub async fn is_agent_archived_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let archived: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM team_agent_lifecycle tal \
            WHERE tal.workspace_id = $1 \
              AND tal.agent_member_id = $2 \
              AND tal.archived_at IS NOT NULL \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(archived)
}

/// Lock the target agent's `member`, `agent`, `team_agent_lifecycle`, and `agent_profile`
/// rows inside a tenant transaction so concurrent lifecycle mutations serialize cleanly.
///
/// Returns `Ok(None)` when no non-deleted agent exists for `(workspace_id, agent_member_id)`.
/// Includes `member.status = 'suspended'` so higher-level suspension is detected and reported
/// as `RefusedHigherStopActive` rather than 404.
pub async fn lock_team_agent_lifecycle_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LockedTeamAgentLifecycle>, DbError> {
    let row = sqlx::query(
        "SELECT m.status::text AS member_status, \
                a.classification, \
                a.classification_status \
           FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.kind = 'agent' \
            AND m.status IN ('active', 'suspended') \
            AND m.deleted_at IS NULL \
          FOR NO KEY UPDATE OF m, a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    let member_status: String = row.try_get("member_status")?;
    let stored_classification: Option<String> = row.try_get("classification")?;
    let stored_status: String = row.try_get("classification_status")?;
    let (classification, classification_status) =
        parse_stored_classification(stored_classification.as_deref(), &stored_status);
    let active_co_managing_owner =
        active_co_managing_owner_in_tx(conn, workspace_id, agent_member_id).await?;

    let profile_row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT paused, paused_by_admin \
           FROM agent_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let (paused, paused_by_admin) = profile_row.unwrap_or((false, false));

    type LifecycleTimestamps = (Option<DateTime<Utc>>, Option<DateTime<Utc>>);
    let lifecycle_row: Option<LifecycleTimestamps> = sqlx::query_as(
        "SELECT archived_at, restored_at \
           FROM team_agent_lifecycle \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let (archived_at, restored_at) = lifecycle_row.unwrap_or((None, None));

    Ok(Some(LockedTeamAgentLifecycle {
        snapshot: TeamAgentLifecycleSnapshot {
            classification,
            classification_status,
            active_co_managing_owner,
            member_suspended: member_status == "suspended",
            paused,
            paused_by_admin,
            archived: archived_at.is_some(),
        },
        archived_at,
        restored_at,
    }))
}

/// Record `resting` or `active` in `team_agent_lifecycle` (while preserving `restored_at`).
pub async fn sync_team_agent_rest_lifecycle_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    resting: bool,
) -> Result<TeamAgentLifecycleRow, DbError> {
    let target_state = if resting {
        TeamAgentLifecycleStatus::Resting
    } else {
        TeamAgentLifecycleStatus::Active
    };
    let row = sqlx::query(
        "INSERT INTO team_agent_lifecycle \
           (workspace_id, agent_member_id, state, archived_at, archived_by, updated_at, updated_by) \
         VALUES ($1, $2, $3, NULL, NULL, now(), $4) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET state = EXCLUDED.state, \
               archived_at = NULL, \
               archived_by = NULL, \
               updated_at = now(), \
               updated_by = EXCLUDED.updated_by \
         RETURNING archived_at, restored_at",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(target_state.as_str())
    .bind(actor_member_id)
    .fetch_one(&mut *conn)
    .await?;

    Ok(TeamAgentLifecycleRow {
        state: target_state,
        archived_at: row.try_get("archived_at")?,
        restored_at: row.try_get("restored_at")?,
    })
}

/// Transition a classified team agent to `archived` and retire any pending
/// `agent_job` outbox rows in the same transaction without touching channel
/// memberships, messages, subscriptions, keys, or app connections.
///
/// Returns `(row, non_terminal_run_ids)` so the caller can cancel each run through
/// `cancel_run_in_tx` and remove its status reaction in the same transaction.
pub async fn apply_team_agent_archive_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<(TeamAgentLifecycleRow, Vec<Uuid>), DbError> {
    let row = sqlx::query(
        "INSERT INTO team_agent_lifecycle \
           (workspace_id, agent_member_id, state, archived_at, archived_by, updated_at, updated_by) \
         VALUES ($1, $2, 'archived', now(), $3, now(), $3) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET state = 'archived', \
               archived_at = now(), \
               archived_by = EXCLUDED.archived_by, \
               updated_at = now(), \
               updated_by = EXCLUDED.updated_by \
         RETURNING archived_at, restored_at",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(actor_member_id)
    .fetch_one(&mut *conn)
    .await?;

    let run_ids =
        retire_pending_runs_for_archived_agent_in_tx(conn, workspace_id, agent_member_id).await?;

    Ok((
        TeamAgentLifecycleRow {
            state: TeamAgentLifecycleStatus::Archived,
            archived_at: row.try_get("archived_at")?,
            restored_at: row.try_get("restored_at")?,
        },
        run_ids,
    ))
}

/// Restore an archived team agent under its same member ID and channel seats.
/// Persists `resting` when a higher-level stop keeps `agent_profile.paused = true`,
/// and `active` otherwise, so `team_agent_lifecycle.state` and `agent_profile.paused`
/// never diverge.
/// Does NOT touch or reactivate any revoked connections, tokens, keys, or grants.
pub async fn apply_team_agent_restore_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    resting: bool,
) -> Result<TeamAgentLifecycleRow, DbError> {
    let target_state = if resting {
        TeamAgentLifecycleStatus::Resting
    } else {
        TeamAgentLifecycleStatus::Active
    };
    let row = sqlx::query(
        "UPDATE team_agent_lifecycle \
            SET state = $4, \
                archived_at = NULL, \
                archived_by = NULL, \
                restored_at = now(), \
                restored_by = $3, \
                updated_at = now(), \
                updated_by = $3 \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          RETURNING archived_at, restored_at",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(actor_member_id)
    .bind(target_state.as_str())
    .fetch_one(&mut *conn)
    .await?;

    Ok(TeamAgentLifecycleRow {
        state: target_state,
        archived_at: row.try_get("archived_at")?,
        restored_at: row.try_get("restored_at")?,
    })
}

/// Retire all pending `agent_job` outbox rows for an archived team agent and
/// return the non-terminal `agent_run` IDs so the caller can cancel each via
/// [`crate::cancel_run_in_tx`] and clear status reactions in the same transaction.
pub async fn retire_pending_runs_for_archived_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    sqlx::query(
        "UPDATE outbox \
            SET status = 'done', processed_at = now(), last_error = $3, \
                lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
          WHERE workspace_id = $1 \
            AND kind = 'agent_job' \
            AND status = 'pending' \
            AND lower(payload->>'agent_member_id') = lower($2::text)",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(TEAM_AGENT_ARCHIVED_RUN_CODE)
    .execute(&mut *conn)
    .await?;

    let run_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id \
           FROM agent_run \
          WHERE workspace_id = $1 \
            AND agent_member_id = $2 \
            AND status IN ('queued', 'running', 'paused', 'awaiting_approval') \
          ORDER BY id ASC",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(run_ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::classification::RegistrationCallerRole;

    const ADMIN: Uuid = Uuid::from_u128(0x7658_0001);
    const CO_OWNER: Uuid = Uuid::from_u128(0x7658_0002);
    const MEMBER: Uuid = Uuid::from_u128(0x7658_0003);
    const GUEST: Uuid = Uuid::from_u128(0x7658_0004);
    const AGENT_SELF: Uuid = Uuid::from_u128(0x7658_0005);
    const FORMER_OWNER: Uuid = Uuid::from_u128(0x7658_0006);

    fn qual(is_human: bool, role: RegistrationCallerRole) -> Option<MemberQualificationFacts> {
        Some(MemberQualificationFacts {
            is_human,
            is_active: true,
            is_not_deleted: true,
            role: Some(role),
        })
    }

    fn team_snapshot(co_owner: Option<Uuid>) -> TeamAgentLifecycleSnapshot {
        TeamAgentLifecycleSnapshot {
            classification: Some(AgentClassification::Team),
            classification_status: AgentClassificationStatus::Classified,
            active_co_managing_owner: co_owner,
            member_suspended: false,
            paused: false,
            paused_by_admin: false,
            archived: false,
        }
    }

    #[test]
    fn workspace_admin_and_active_co_owner_succeed_across_all_four_actions() {
        let mut s = team_snapshot(Some(CO_OWNER));
        // Admin rests -> admin stop + notify co-owner.
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Rest
            ),
            TeamAgentLifecycleDecision::ApplyRest {
                set_admin_stop: true,
                notify_co_owner: true,
            }
        );
        // Admin wakes -> clears stop + notify co-owner.
        s.paused = true;
        s.paused_by_admin = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::ApplyWake {
                notify_co_owner: true,
            }
        );
        // Co-owner rests -> owner pause + 0 self-notification.
        s.paused = false;
        s.paused_by_admin = false;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Rest
            ),
            TeamAgentLifecycleDecision::ApplyRest {
                set_admin_stop: false,
                notify_co_owner: false,
            }
        );
        // Co-owner wakes own rest -> succeeds, 0 self-notification.
        s.paused = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::ApplyWake {
                notify_co_owner: false,
            }
        );
        // Co-owner archives and restores -> succeeds, 0 self-notification.
        s.paused = false;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Archive
            ),
            TeamAgentLifecycleDecision::ApplyArchive {
                notify_co_owner: false,
            }
        );
        s.archived = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Restore
            ),
            TeamAgentLifecycleDecision::ApplyRestore {
                clear_pause: false,
                notify_co_owner: false,
            }
        );
    }

    #[test]
    fn five_unauthorized_roles_are_refused_for_every_action() {
        let active_team = team_snapshot(Some(CO_OWNER));
        let transferred_team = team_snapshot(None); // former owner transferred -> co_managing_owner_id is NULL

        let refused_callers = [
            (
                "member",
                MEMBER,
                qual(true, RegistrationCallerRole::Member),
                &active_team,
            ),
            // Channel admin has workspace role = Member and is not co-managing owner.
            (
                "channel_admin",
                MEMBER,
                qual(true, RegistrationCallerRole::Member),
                &active_team,
            ),
            (
                "guest",
                GUEST,
                qual(true, RegistrationCallerRole::Guest),
                &active_team,
            ),
            (
                "agent_self",
                AGENT_SELF,
                qual(false, RegistrationCallerRole::Member),
                &active_team,
            ),
            (
                "transferred_former_owner",
                FORMER_OWNER,
                qual(true, RegistrationCallerRole::Member),
                &transferred_team,
            ),
            // Even if co_managing_owner_id pointed to a guest, guest is not an active co-owner.
            (
                "guest_co_owner",
                GUEST,
                qual(true, RegistrationCallerRole::Guest),
                &team_snapshot(Some(GUEST)),
            ),
        ];

        for (label, actor, actor_qual, snap) in refused_callers {
            for action in TeamAgentLifecycleAction::ALL {
                assert_eq!(
                    decide_team_agent_lifecycle(snap, actor, actor_qual, action),
                    TeamAgentLifecycleDecision::RefusedForbidden,
                    "{label} must be refused for {action:?}"
                );
            }
        }
    }

    #[test]
    fn higher_stop_blocks_co_owner_wake_until_lifted() {
        // Case 1: admin-imposed pause blocks co-owner wake.
        let mut s = team_snapshot(Some(CO_OWNER));
        s.paused = true;
        s.paused_by_admin = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::RefusedHigherStopActive
        );
        // Admin lifts the stop -> succeeds.
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::ApplyWake {
                notify_co_owner: true,
            }
        );

        // Case 2: member suspension blocks co-owner wake until reinstated.
        let mut suspended = team_snapshot(Some(CO_OWNER));
        suspended.member_suspended = true;
        suspended.paused = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &suspended,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::RefusedHigherStopActive
        );
        suspended.member_suspended = false;
        assert_eq!(
            decide_team_agent_lifecycle(
                &suspended,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::ApplyWake {
                notify_co_owner: false,
            }
        );
    }

    #[test]
    fn personal_and_pending_agents_are_refused() {
        let personal = TeamAgentLifecycleSnapshot {
            classification: Some(AgentClassification::Personal),
            classification_status: AgentClassificationStatus::Classified,
            active_co_managing_owner: None,
            member_suspended: false,
            paused: false,
            paused_by_admin: false,
            archived: false,
        };
        let pending = TeamAgentLifecycleSnapshot {
            classification: None,
            classification_status: AgentClassificationStatus::Pending,
            active_co_managing_owner: None,
            member_suspended: false,
            paused: false,
            paused_by_admin: false,
            archived: false,
        };
        for action in TeamAgentLifecycleAction::ALL {
            assert_eq!(
                decide_team_agent_lifecycle(
                    &personal,
                    ADMIN,
                    qual(true, RegistrationCallerRole::Admin),
                    action
                ),
                TeamAgentLifecycleDecision::RefusedNotTeam
            );
            assert_eq!(
                decide_team_agent_lifecycle(
                    &pending,
                    ADMIN,
                    qual(true, RegistrationCallerRole::Admin),
                    action
                ),
                TeamAgentLifecycleDecision::RefusedClassificationPending
            );
            // Non-admin members and guests must receive uniform RefusedForbidden
            // (never 409) so personal/pending/team classifications are not leaked.
            for (actor, actor_qual) in [
                (MEMBER, qual(true, RegistrationCallerRole::Member)),
                (GUEST, qual(true, RegistrationCallerRole::Guest)),
            ] {
                assert_eq!(
                    decide_team_agent_lifecycle(&personal, actor, actor_qual, action),
                    TeamAgentLifecycleDecision::RefusedForbidden
                );
                assert_eq!(
                    decide_team_agent_lifecycle(&pending, actor, actor_qual, action),
                    TeamAgentLifecycleDecision::RefusedForbidden
                );
            }
        }
    }

    #[test]
    fn restore_preserves_higher_stop_pause_under_admin_pause_and_member_suspension() {
        let mut admin_paused_archived = team_snapshot(Some(CO_OWNER));
        admin_paused_archived.paused = true;
        admin_paused_archived.paused_by_admin = true;
        admin_paused_archived.archived = true;

        // Non-admin co-owner cannot clear an admin-imposed pause via /restore.
        assert_eq!(
            decide_team_agent_lifecycle(
                &admin_paused_archived,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Restore
            ),
            TeamAgentLifecycleDecision::ApplyRestore {
                clear_pause: false,
                notify_co_owner: false,
            }
        );
        // Workspace admin CAN clear an admin-imposed pause when member is active.
        assert_eq!(
            decide_team_agent_lifecycle(
                &admin_paused_archived,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Restore
            ),
            TeamAgentLifecycleDecision::ApplyRestore {
                clear_pause: true,
                notify_co_owner: true,
            }
        );

        // Member suspension is a higher stop that keeps paused=true on restore for
        // BOTH co-owner and workspace admin until suspension is lifted.
        let mut suspended_archived = team_snapshot(Some(CO_OWNER));
        suspended_archived.member_suspended = true;
        suspended_archived.paused = true;
        suspended_archived.archived = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &suspended_archived,
                CO_OWNER,
                qual(true, RegistrationCallerRole::Member),
                TeamAgentLifecycleAction::Restore
            ),
            TeamAgentLifecycleDecision::ApplyRestore {
                clear_pause: false,
                notify_co_owner: false,
            }
        );
        assert_eq!(
            decide_team_agent_lifecycle(
                &suspended_archived,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Restore
            ),
            TeamAgentLifecycleDecision::ApplyRestore {
                clear_pause: false,
                notify_co_owner: true,
            }
        );
    }

    #[test]
    fn idempotent_repeats_produce_noop_and_admin_self_produces_zero_self_notifications() {
        let mut s = team_snapshot(Some(ADMIN)); // Admin IS the co-managing owner.
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Archive
            ),
            TeamAgentLifecycleDecision::ApplyArchive {
                notify_co_owner: false,
            }
        );
        s.archived = true;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Archive
            ),
            TeamAgentLifecycleDecision::NoOp
        );
        // Rest/wake on archived agent is refused until restored.
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Rest
            ),
            TeamAgentLifecycleDecision::RefusedArchived
        );
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Wake
            ),
            TeamAgentLifecycleDecision::RefusedArchived
        );
        // Restore on non-archived is NoOp.
        s.archived = false;
        assert_eq!(
            decide_team_agent_lifecycle(
                &s,
                ADMIN,
                qual(true, RegistrationCallerRole::Admin),
                TeamAgentLifecycleAction::Restore
            ),
            TeamAgentLifecycleDecision::NoOp
        );
    }
}
