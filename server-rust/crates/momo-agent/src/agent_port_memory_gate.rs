//! Agent Port memory entry gate ① — run · connection · caller · grant · switch verdict (#7382).
//!
//! Grounded in:
//! * `docs/adr/0196-team-memory-v2.md` 증보 2026-12-02 불변식 1 · 3 · 4 (Accepted)
//! * `docs/adr/0229-who-can-do-what.md` D2 · D3 (R55 · R56 · R57)
//! * `docs/adr/0162-external-agent-reception-agent-port.md` 증보 13 PX5 ② (teammate-call closed tool list)
//!
//! ## Scope boundary (① only — zero memory reads)
//!
//! The API role (`momo_app`) does not hold `momo_memory` and cannot call worker-only `mem_*`
//! functions. Instead, `public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean, boolean)` is an
//! API-only `SECURITY DEFINER` function owned by `mem_definer` that derives run, connection,
//! agent, human requester, and answer channel from the leased job handle and bearer token — never
//! from caller-supplied member or channel arguments — and returns only `(allowed, code)`.
//!
//! This slice never touches memory tables (`mem_digest`, `mem_item`, `mem_topic`, `mem_evidence`,
//! `mem_serving`) and returns zero memory titles, bodies, or counts. Actual memory reads, approved
//! channel narrowing, and read-scope recording belong to slice ②.

use momo_db::DbError;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::memory_switches::MemoryOperatorSwitches;

/// Exact PostgreSQL signature of the API-only Agent Port memory entry gate (L-9 allow-list).
pub const MEM_AGENT_PORT_GATE_SIGNATURE: &str =
    "mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)";

/// Exact `APP_EXECUTABLE_DEFINERS` (`tenant_catalog_pg`) signature.
pub const MEM_AGENT_PORT_GATE_CATALOG_SIGNATURE: &str =
    "public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean, boolean)";

/// Closed verdict codes returned by `public.mem_agent_port_gate`.
///
/// Every refusal produces one of these closed tokens and zero memory content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPortMemoryGateCode {
    /// Every entry condition passed (still returns zero memory content in slice ①).
    Allowed,
    /// Missing, malformed, unknown, or non-UUID-run lease handle.
    HandleMissing,
    /// Connection is not active/proved, bearer is revoked/expired/mismatched, agent is paused/inactive,
    /// or the personal external connection's owner is no longer an active non-guest human.
    ConnectionInactive,
    /// The calling connection does not hold the active lease for this run/job.
    RunNotOwnedByConnection,
    /// The run is terminal, approval-held, paused, finished, or the outbox job is not pending.
    RunNotActive,
    /// Delegated sub-run (`parent_run_id IS NOT NULL` or `depth > 0`) — memory tools stay closed.
    SubrunNotAllowed,
    /// Run has no direct active human trigger author (e.g. welcome, scheduled, or agent-triggered run).
    NoHumanRequester,
    /// Human requester no longer has active read access to the run's answer channel (#7788).
    RequesterCannotReadChannel,
    /// Personal agent (confirmed `personal` or unconfirmed with an owner) invoked by a non-owner /
    /// teammate (ADR-0196 증보 D26 · D32 · ADR-0162 증보 13 PX5 ② — execution 0, audit row 1).
    TeammateJobClosed,
    /// Agent classification is not yet confirmed (`classification_status <> 'classified'`).
    /// Off-server delivery stays closed regardless of caller (even the owner) until confirmed.
    ClassificationPending,
    /// Connection or bearer lacks `agent:port:connect`.
    ConnectScopeMissing,
    /// Connection or bearer lacks `messages:read`.
    ReadScopeMissing,
    /// Agent is not an active member of the run's channel or the channel is not approved on the connection.
    ChannelNotApproved,
    /// Per-agent team memory grant is missing, revoked, or opted out by the owner (`mem_run_team_memory_ok`).
    TeamMemoryNotGranted,
    /// Operator switch `MEMORY_READ_TOOLS_ENABLED` is off.
    ReadToolsDisabled,
    /// Operator switch `MEMORY_OFF_SERVER_DELIVERY_ENABLED` is off.
    OffServerDeliveryDisabled,
    /// Fail-closed fallback if the database ever returns an unrecognized code.
    UnknownRefusal,
}

impl AgentPortMemoryGateCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::HandleMissing => "handle_missing",
            Self::ConnectionInactive => "connection_inactive",
            Self::RunNotOwnedByConnection => "run_not_owned_by_connection",
            Self::RunNotActive => "run_not_active",
            Self::SubrunNotAllowed => "subrun_not_allowed",
            Self::NoHumanRequester => "no_human_requester",
            Self::RequesterCannotReadChannel => "requester_cannot_read_channel",
            Self::TeammateJobClosed => "teammate_job_closed",
            Self::ClassificationPending => "classification_pending",
            Self::ConnectScopeMissing => "connect_scope_missing",
            Self::ReadScopeMissing => "read_scope_missing",
            Self::ChannelNotApproved => "channel_not_approved",
            Self::TeamMemoryNotGranted => "team_memory_not_granted",
            Self::ReadToolsDisabled => "read_tools_disabled",
            Self::OffServerDeliveryDisabled => "off_server_delivery_disabled",
            Self::UnknownRefusal => "unknown_refusal",
        }
    }

    pub fn from_db(raw: &str) -> Self {
        match raw {
            "allowed" => Self::Allowed,
            "handle_missing" => Self::HandleMissing,
            "connection_inactive" => Self::ConnectionInactive,
            "run_not_owned_by_connection" => Self::RunNotOwnedByConnection,
            "run_not_active" => Self::RunNotActive,
            "subrun_not_allowed" => Self::SubrunNotAllowed,
            "no_human_requester" => Self::NoHumanRequester,
            "requester_cannot_read_channel" => Self::RequesterCannotReadChannel,
            "teammate_job_closed" => Self::TeammateJobClosed,
            "classification_pending" => Self::ClassificationPending,
            "connect_scope_missing" => Self::ConnectScopeMissing,
            "read_scope_missing" => Self::ReadScopeMissing,
            "channel_not_approved" => Self::ChannelNotApproved,
            "team_memory_not_granted" => Self::TeamMemoryNotGranted,
            "read_tools_disabled" => Self::ReadToolsDisabled,
            "off_server_delivery_disabled" => Self::OffServerDeliveryDisabled,
            _ => Self::UnknownRefusal,
        }
    }
}

/// Closed response shape of the slice-① entry gate.
///
/// Contains **only** `allowed` and `code` — zero memory titles, bodies, or counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentPortMemoryGateVerdict {
    pub allowed: bool,
    pub code: AgentPortMemoryGateCode,
}

impl AgentPortMemoryGateVerdict {
    /// Closed JSON projection of the slice-① verdict: **only** `allowed` and `code`.
    pub fn to_json(self) -> Value {
        json!({
            "allowed": self.allowed,
            "code": self.code.as_str(),
        })
    }
    /// Construct a closed refusal verdict (`allowed = false`).
    pub const fn refused(code: AgentPortMemoryGateCode) -> Self {
        match code {
            AgentPortMemoryGateCode::Allowed => Self {
                allowed: false,
                code: AgentPortMemoryGateCode::UnknownRefusal,
            },
            other => Self {
                allowed: false,
                code: other,
            },
        }
    }

    /// Construct a verdict from the DB row, failing closed on any inconsistency.
    pub fn from_db(allowed: bool, raw_code: &str) -> Self {
        let code = AgentPortMemoryGateCode::from_db(raw_code);
        if allowed && code == AgentPortMemoryGateCode::Allowed {
            Self {
                allowed: true,
                code: AgentPortMemoryGateCode::Allowed,
            }
        } else {
            Self::refused(code)
        }
    }
}

/// Call `public.mem_agent_port_gate` inside a tenant-scoped `momo_app` transaction.
///
/// Passes **only** the leased job handle `(job_id, lease_owner)`, the calling bearer `token_id`,
/// and the three process operator switches — never a member ID or channel ID.
pub async fn call_mem_agent_port_gate_in_tx(
    conn: &mut PgConnection,
    job_id: Option<i64>,
    lease_owner: Option<Uuid>,
    token_id: Uuid,
    switches: MemoryOperatorSwitches,
) -> Result<AgentPortMemoryGateVerdict, DbError> {
    let row = sqlx::query(
        "SELECT allowed, code \
           FROM public.mem_agent_port_gate($1, $2, $3, $4, $5, $6)",
    )
    .bind(job_id)
    .bind(lease_owner)
    .bind(token_id)
    .bind(switches.read_tools_enabled)
    .bind(switches.off_server_delivery_enabled)
    .bind(switches.agent_default_enabled)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let Some(row) = row else {
        return Ok(AgentPortMemoryGateVerdict::refused(
            AgentPortMemoryGateCode::UnknownRefusal,
        ));
    };
    let allowed: bool = row.try_get("allowed").map_err(DbError::from)?;
    let code: String = row.try_get("code").map_err(DbError::from)?;
    Ok(AgentPortMemoryGateVerdict::from_db(allowed, &code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::teammate_call::TEAMMATE_JOB_TOOLS;

    #[test]
    fn every_closed_code_round_trips_and_inconsistent_rows_fail_closed() {
        let all_codes = [
            AgentPortMemoryGateCode::Allowed,
            AgentPortMemoryGateCode::HandleMissing,
            AgentPortMemoryGateCode::ConnectionInactive,
            AgentPortMemoryGateCode::RunNotOwnedByConnection,
            AgentPortMemoryGateCode::RunNotActive,
            AgentPortMemoryGateCode::SubrunNotAllowed,
            AgentPortMemoryGateCode::NoHumanRequester,
            AgentPortMemoryGateCode::RequesterCannotReadChannel,
            AgentPortMemoryGateCode::TeammateJobClosed,
            AgentPortMemoryGateCode::ClassificationPending,
            AgentPortMemoryGateCode::ConnectScopeMissing,
            AgentPortMemoryGateCode::ReadScopeMissing,
            AgentPortMemoryGateCode::ChannelNotApproved,
            AgentPortMemoryGateCode::TeamMemoryNotGranted,
            AgentPortMemoryGateCode::ReadToolsDisabled,
            AgentPortMemoryGateCode::OffServerDeliveryDisabled,
            AgentPortMemoryGateCode::UnknownRefusal,
        ];
        for code in all_codes {
            assert_eq!(AgentPortMemoryGateCode::from_db(code.as_str()), code);
        }
        assert_eq!(
            AgentPortMemoryGateVerdict::from_db(true, "allowed"),
            AgentPortMemoryGateVerdict {
                allowed: true,
                code: AgentPortMemoryGateCode::Allowed,
            }
        );
        // Fail-closed: `allowed = true` paired with a refusal or unknown code must never pass.
        assert_eq!(
            AgentPortMemoryGateVerdict::from_db(true, "team_memory_not_granted"),
            AgentPortMemoryGateVerdict {
                allowed: false,
                code: AgentPortMemoryGateCode::TeamMemoryNotGranted,
            }
        );
        assert_eq!(
            AgentPortMemoryGateVerdict::from_db(true, "classification_pending"),
            AgentPortMemoryGateVerdict {
                allowed: false,
                code: AgentPortMemoryGateCode::ClassificationPending,
            }
        );
        assert_eq!(
            AgentPortMemoryGateVerdict::from_db(true, "something_unexpected"),
            AgentPortMemoryGateVerdict {
                allowed: false,
                code: AgentPortMemoryGateCode::UnknownRefusal,
            }
        );
        assert_eq!(
            AgentPortMemoryGateVerdict::from_db(false, "allowed"),
            AgentPortMemoryGateVerdict {
                allowed: false,
                code: AgentPortMemoryGateCode::UnknownRefusal,
            }
        );
    }

    #[test]
    fn verdict_response_shape_has_only_allowed_and_code_and_zero_memory_fields() {
        for verdict in [
            AgentPortMemoryGateVerdict::from_db(true, "allowed"),
            AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed),
            AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending),
        ] {
            let value = verdict.to_json();
            let obj = value.as_object().expect("verdict must be a JSON object");
            let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(
                keys,
                vec!["allowed", "code"],
                "slice ① gate verdict must return only allowed and code (no memory title/body/count)"
            );
            for forbidden in [
                "title", "body", "count", "items", "digests", "topics", "evidence", "summary",
            ] {
                assert!(
                    !obj.contains_key(forbidden),
                    "verdict must not expose memory key {forbidden}"
                );
            }
        }
    }

    #[test]
    fn teammate_job_closed_tool_list_remains_exact_seven_tools() {
        // ADR-0162 증보 13 PX5 ② · #7382 Acceptance 5: the 7-tool constant must not expand.
        assert_eq!(
            TEAMMATE_JOB_TOOLS,
            [
                "oort_job_start",
                "oort_job_renew",
                "oort_job_release",
                "oort_run_event",
                "oort_run_complete",
                "oort_conversation_read",
                "oort_message_post",
            ]
        );
        for candidate in [
            "oort_memory_search",
            "oort_memory_read",
            "oort_memory_topics",
            "mem_agent_port_gate",
        ] {
            assert!(
                !crate::teammate_call::teammate_job_tool_allowed(candidate),
                "teammate-call tool list must refuse {candidate}"
            );
        }
    }
}
