//! Shared verdict gate for built-in memory read tools (search · read · topics) (#7394).
//!
//! Grounded in:
//! * `docs/adr/0196-team-memory-v2.md` 증보 2026-12-02 (Accepted) — 불변식 1 · 2 · 3 · 4,
//!   「도구가 열리는 에이전트」, 수용 기준 「기억 찾기 도구」 · 「실행별 도구 목록」
//! * `docs/adr/0229-who-can-do-what.md` D2 · D3 (R55 · R56 · R57)
//!
//! ## One shared verdict for all three memory read tools
//!
//! All three memory read tools (search, read, topics — plus test-only private probes in this
//! slice) evaluate the **exact same verdict** backed by one worker-only SQL function,
//! `public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid)`. None of the tools re-state
//! the eligibility rules on their own:
//!
//! 1. **Three visibility prerequisites**: operator switch (`MEMORY_READ_TOOLS_ENABLED`), per-agent
//!    team memory grant (reusing `public.mem_run_team_memory_ok(p_run_id)` — the exact verdict D7
//!    serving calls), and profile enablement (`enabled_tools`).
//! 2. **Closed runs**:
//!    - runs not directly invoked by an active human trigger message,
//!    - the team AI helper (`workspace.settings.team_ai_agent_member_id`),
//!    - delegated sub-runs (`parent_run_id IS NOT NULL` or `depth > 0`),
//!    - co-hosted Hermes runs (`PinKind::OperatorEnv`, closed because #7370 confirmed Hermes does
//!      not forward worker-supplied tools; automatic D7 serving stays unchanged),
//!    - teammate calls to another member's personal agent (closed in this slice; owner calls open),
//!    - outside-answer-channel scope on guest runs or guest-audience rooms (1:1 DM stays restricted
//!      to the answer channel, `allow_outside_answer_channel = false`).
//! 3. **Per-call re-evaluation**: every direct tool call runs this verdict again in a `momo_memory`
//!    transaction, so admin revocation, owner opt-out, or revoking the requester's channel access
//!    takes effect on the very next call of the same run (zero bytes returned).

use momo_db::{DbError, PgConnection, PgPool};
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::memory::with_memory_tx_bounded;
use crate::memory_switches::MemoryOperatorSwitches;

/// Exact PostgreSQL signature of the worker-only memory read tools gate (L-9 allow-list).
pub const MEM_RUN_READ_TOOLS_GATE_SIGNATURE: &str =
    "mem_run_read_tools_gate(uuid,boolean,boolean,uuid)";

/// Exact signature listed in `bootstrap_roles.sql` / `bootstrap_runtime_roles.sql` `worker_only`.
pub const MEM_RUN_READ_TOOLS_GATE_BOOTSTRAP_SIGNATURE: &str =
    "mem_run_read_tools_gate(uuid, boolean, boolean, uuid)";

/// Closed verdict codes returned by `public.mem_run_read_tools_gate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryReadToolVerdictCode {
    /// Run may see and invoke enabled memory read tools within the returned scope.
    Allowed,
    /// Operator switch `MEMORY_READ_TOOLS_ENABLED` is off.
    ReadToolsDisabled,
    /// Co-hosted Hermes run (#7370 confirmed non-passthrough — closed to memory read tools).
    CohostedHermesClosed,
    /// Run does not exist in workspace or is no longer active (`queued`/`running`, `finished_at IS NULL`).
    RunNotActive,
    /// Agent is the workspace's team AI helper (`workspace.settings.team_ai_agent_member_id`).
    TeamAiClosed,
    /// Delegated sub-run (`parent_run_id IS NOT NULL` or `depth > 0`).
    SubrunNotAllowed,
    /// Run has no direct active human trigger author in the answer channel.
    NoHumanRequester,
    /// Per-agent team memory grant is missing, revoked, or opted out by the owner
    /// (`public.mem_run_team_memory_ok(p_run_id)` returned false).
    TeamMemoryNotGranted,
    /// No `agent` row exists for the run's agent member.
    AgentNotFound,
    /// Agent profile is paused (`agent_profile.paused = true`).
    AgentPaused,
    /// A teammate (non-owner) invoked another member's personal agent (closed in this slice).
    TeammatePersonalAgentClosed,
    /// Requester no longer has active read membership in the answer channel.
    RequesterCannotReadChannel,
    /// Workspace memory switch is off/paused or the answer channel is excluded.
    ChannelMemoryDisabled,
    /// Requester paused personal memory serving (`mem_settings.scope = 'member'`).
    RequesterMemoryPaused,
    /// Answer channel is a group DM, shrunk group DM, human-to-human DM, or non-1:1 DM.
    DmNotEligible,
    /// Guest requester or guest in answer-channel audience tried to read outside the answer channel.
    GuestOutsideAnswerChannelClosed,
    /// Non-1:1 or restricted run tried to read outside the answer channel.
    OutsideAnswerChannelClosed,
    /// Requester cannot currently read the requested target channel outside the answer channel.
    RequesterCannotReadTargetChannel,
    /// Tool arguments carried a malformed `channel_id` / `channelId`.
    InvalidTargetChannel,
    /// Fail-closed fallback for any unexpected database response or missing row.
    UnknownRefusal,
}

impl MemoryReadToolVerdictCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::ReadToolsDisabled => "read_tools_disabled",
            Self::CohostedHermesClosed => "cohosted_hermes_closed",
            Self::RunNotActive => "run_not_active",
            Self::TeamAiClosed => "team_ai_closed",
            Self::SubrunNotAllowed => "subrun_not_allowed",
            Self::NoHumanRequester => "no_human_requester",
            Self::TeamMemoryNotGranted => "team_memory_not_granted",
            Self::AgentNotFound => "agent_not_found",
            Self::AgentPaused => "agent_paused",
            Self::TeammatePersonalAgentClosed => "teammate_personal_agent_closed",
            Self::RequesterCannotReadChannel => "requester_cannot_read_channel",
            Self::ChannelMemoryDisabled => "channel_memory_disabled",
            Self::RequesterMemoryPaused => "requester_memory_paused",
            Self::DmNotEligible => "dm_not_eligible",
            Self::GuestOutsideAnswerChannelClosed => "guest_outside_answer_channel_closed",
            Self::OutsideAnswerChannelClosed => "outside_answer_channel_closed",
            Self::RequesterCannotReadTargetChannel => "requester_cannot_read_target_channel",
            Self::InvalidTargetChannel => "invalid_target_channel",
            Self::UnknownRefusal => "unknown_refusal",
        }
    }

    pub fn from_db(raw: &str) -> Self {
        match raw {
            "allowed" => Self::Allowed,
            "read_tools_disabled" => Self::ReadToolsDisabled,
            "cohosted_hermes_closed" => Self::CohostedHermesClosed,
            "run_not_active" => Self::RunNotActive,
            "team_ai_closed" => Self::TeamAiClosed,
            "subrun_not_allowed" => Self::SubrunNotAllowed,
            "no_human_requester" => Self::NoHumanRequester,
            "team_memory_not_granted" => Self::TeamMemoryNotGranted,
            "agent_not_found" => Self::AgentNotFound,
            "agent_paused" => Self::AgentPaused,
            "teammate_personal_agent_closed" => Self::TeammatePersonalAgentClosed,
            "requester_cannot_read_channel" => Self::RequesterCannotReadChannel,
            "channel_memory_disabled" => Self::ChannelMemoryDisabled,
            "requester_memory_paused" => Self::RequesterMemoryPaused,
            "dm_not_eligible" => Self::DmNotEligible,
            "guest_outside_answer_channel_closed" => Self::GuestOutsideAnswerChannelClosed,
            "outside_answer_channel_closed" => Self::OutsideAnswerChannelClosed,
            "requester_cannot_read_target_channel" => Self::RequesterCannotReadTargetChannel,
            _ => Self::UnknownRefusal,
        }
    }
}

/// Result of evaluating the single shared memory-read-tools verdict for one run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryReadToolVerdict {
    pub allowed: bool,
    /// True only for an unrestricted 1:1 DM between a non-guest human requester and this agent
    /// with zero active human guests in the answer-channel audience.
    pub allow_outside_answer_channel: bool,
    pub requester_member_id: Option<Uuid>,
    pub answer_channel_id: Option<Uuid>,
    pub code: MemoryReadToolVerdictCode,
}

impl MemoryReadToolVerdict {
    /// Construct a fail-closed refusal verdict (`allowed = false`, `allow_outside_answer_channel = false`).
    pub const fn refused(code: MemoryReadToolVerdictCode) -> Self {
        let safe_code = match code {
            MemoryReadToolVerdictCode::Allowed => MemoryReadToolVerdictCode::UnknownRefusal,
            other => other,
        };
        Self {
            allowed: false,
            allow_outside_answer_channel: false,
            requester_member_id: None,
            answer_channel_id: None,
            code: safe_code,
        }
    }

    /// Construct a verdict from a database row, failing closed on any inconsistency.
    pub fn from_db(
        allowed: bool,
        allow_outside_answer_channel: bool,
        requester_member_id: Option<Uuid>,
        answer_channel_id: Option<Uuid>,
        raw_code: &str,
    ) -> Self {
        let code = MemoryReadToolVerdictCode::from_db(raw_code);
        if allowed
            && code == MemoryReadToolVerdictCode::Allowed
            && requester_member_id.is_some()
            && answer_channel_id.is_some()
        {
            Self {
                allowed: true,
                allow_outside_answer_channel,
                requester_member_id,
                answer_channel_id,
                code: MemoryReadToolVerdictCode::Allowed,
            }
        } else {
            Self {
                allowed: false,
                allow_outside_answer_channel: false,
                requester_member_id,
                answer_channel_id,
                code: match code {
                    MemoryReadToolVerdictCode::Allowed => MemoryReadToolVerdictCode::UnknownRefusal,
                    other => other,
                },
            }
        }
    }

    /// Whether a memory read tool may be offered or executed under this verdict.
    ///
    /// When `requires_outside_answer_channel` is true, guest runs and non-1:1 runs are refused
    /// (`allow_outside_answer_channel == false`).
    pub const fn allows_tool(self, requires_outside_answer_channel: bool) -> bool {
        self.allowed && (!requires_outside_answer_channel || self.allow_outside_answer_channel)
    }
}

/// Malformed `channel_id` / `channelId` argument supplied to a memory read tool call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidTargetChannel;

/// Extract an optional narrowing `channel_id` (or `channelId`) from tool arguments.
///
/// The argument may only **narrow** an already-authorized scope — requester identity and answer
/// channel are always derived by the database from `agent_run`. Missing or `null` returns
/// `Ok(None)`; a non-UUID string or non-string value fails closed with `Err(InvalidTargetChannel)`.
pub fn extract_target_channel_id(args: &Value) -> Result<Option<Uuid>, InvalidTargetChannel> {
    let Some(obj) = args.as_object() else {
        return Ok(None);
    };
    let raw = match (obj.get("channel_id"), obj.get("channelId")) {
        (Some(snake), Some(camel)) => {
            if snake.is_null() {
                Some(camel)
            } else if camel.is_null() || snake == camel {
                Some(snake)
            } else {
                return Err(InvalidTargetChannel);
            }
        }
        (Some(v), None) | (None, Some(v)) => Some(v),
        (None, None) => None,
    };
    let Some(value) = raw else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(text) = value.as_str() else {
        return Err(InvalidTargetChannel);
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(InvalidTargetChannel);
    }
    Uuid::parse_str(trimmed)
        .map(Some)
        .map_err(|_| InvalidTargetChannel)
}

/// Call `public.mem_run_read_tools_gate` inside a `momo_memory` transaction.
pub async fn call_mem_run_read_tools_gate_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    switches: MemoryOperatorSwitches,
    is_cohosted_hermes: bool,
    target_channel_id: Option<Uuid>,
) -> Result<MemoryReadToolVerdict, DbError> {
    let row = sqlx::query(
        "SELECT allowed, allow_outside_answer_channel, requester_member_id, answer_channel_id, code \
           FROM public.mem_run_read_tools_gate($1, $2, $3, $4)",
    )
    .bind(run_id)
    .bind(switches.read_tools_enabled)
    .bind(is_cohosted_hermes)
    .bind(target_channel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let Some(row) = row else {
        return Ok(MemoryReadToolVerdict::refused(
            MemoryReadToolVerdictCode::UnknownRefusal,
        ));
    };
    let allowed: bool = row.try_get("allowed").map_err(DbError::from)?;
    let allow_outside_answer_channel: bool = row
        .try_get("allow_outside_answer_channel")
        .map_err(DbError::from)?;
    let requester_member_id: Option<Uuid> =
        row.try_get("requester_member_id").map_err(DbError::from)?;
    let answer_channel_id: Option<Uuid> =
        row.try_get("answer_channel_id").map_err(DbError::from)?;
    let code: String = row.try_get("code").map_err(DbError::from)?;
    Ok(MemoryReadToolVerdict::from_db(
        allowed,
        allow_outside_answer_channel,
        requester_member_id,
        answer_channel_id,
        &code,
    ))
}

/// Evaluate the single shared memory-read-tools verdict for one run in a bounded `momo_memory`
/// transaction (`NOBYPASSRLS`, worker-only definer execution).
pub async fn evaluate_memory_read_tools_gate(
    pool: &PgPool,
    workspace_id: Uuid,
    run_id: Uuid,
    switches: MemoryOperatorSwitches,
    is_cohosted_hermes: bool,
    target_channel_id: Option<Uuid>,
    statement_timeout_ms: u32,
) -> Result<MemoryReadToolVerdict, DbError> {
    let lock_timeout_ms = statement_timeout_ms.clamp(50, 1_000);
    let statement_timeout_ms = statement_timeout_ms.max(100);
    with_memory_tx_bounded(
        pool,
        workspace_id,
        lock_timeout_ms,
        statement_timeout_ms,
        move |conn| {
            Box::pin(async move {
                call_mem_run_read_tools_gate_in_tx(
                    conn,
                    run_id,
                    switches,
                    is_cohosted_hermes,
                    target_channel_id,
                )
                .await
            })
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    #[test]
    fn every_closed_code_round_trips_and_inconsistent_rows_fail_closed() {
        let db_codes = [
            MemoryReadToolVerdictCode::Allowed,
            MemoryReadToolVerdictCode::ReadToolsDisabled,
            MemoryReadToolVerdictCode::CohostedHermesClosed,
            MemoryReadToolVerdictCode::RunNotActive,
            MemoryReadToolVerdictCode::TeamAiClosed,
            MemoryReadToolVerdictCode::SubrunNotAllowed,
            MemoryReadToolVerdictCode::NoHumanRequester,
            MemoryReadToolVerdictCode::TeamMemoryNotGranted,
            MemoryReadToolVerdictCode::AgentNotFound,
            MemoryReadToolVerdictCode::AgentPaused,
            MemoryReadToolVerdictCode::TeammatePersonalAgentClosed,
            MemoryReadToolVerdictCode::RequesterCannotReadChannel,
            MemoryReadToolVerdictCode::ChannelMemoryDisabled,
            MemoryReadToolVerdictCode::RequesterMemoryPaused,
            MemoryReadToolVerdictCode::DmNotEligible,
            MemoryReadToolVerdictCode::GuestOutsideAnswerChannelClosed,
            MemoryReadToolVerdictCode::OutsideAnswerChannelClosed,
            MemoryReadToolVerdictCode::RequesterCannotReadTargetChannel,
            MemoryReadToolVerdictCode::UnknownRefusal,
        ];
        for code in db_codes {
            assert_eq!(MemoryReadToolVerdictCode::from_db(code.as_str()), code);
        }

        let req = Uuid::new_v4();
        let ch = Uuid::new_v4();
        let allowed_wide =
            MemoryReadToolVerdict::from_db(true, true, Some(req), Some(ch), "allowed");
        assert!(allowed_wide.allows_tool(false));
        assert!(allowed_wide.allows_tool(true));

        let allowed_restricted =
            MemoryReadToolVerdict::from_db(true, false, Some(req), Some(ch), "allowed");
        assert!(allowed_restricted.allows_tool(false));
        assert!(!allowed_restricted.allows_tool(true));

        // Fail-closed: `allowed = true` with a refusal code, unknown code, or missing ids must never pass.
        for bad in [
            MemoryReadToolVerdict::from_db(
                true,
                true,
                Some(req),
                Some(ch),
                "team_memory_not_granted",
            ),
            MemoryReadToolVerdict::from_db(true, true, Some(req), Some(ch), "unexpected_code"),
            MemoryReadToolVerdict::from_db(true, true, None, Some(ch), "allowed"),
            MemoryReadToolVerdict::from_db(true, true, Some(req), None, "allowed"),
            MemoryReadToolVerdict::from_db(false, true, Some(req), Some(ch), "allowed"),
        ] {
            assert!(!bad.allowed, "inconsistent row must fail closed: {bad:?}");
            assert!(!bad.allow_outside_answer_channel);
            assert!(!bad.allows_tool(false));
            assert!(!bad.allows_tool(true));
        }
    }

    #[test]
    fn extract_target_channel_id_handles_valid_missing_and_malformed_inputs() {
        let ch = Uuid::new_v4();
        assert_eq!(extract_target_channel_id(&json!({})), Ok(None));
        assert_eq!(
            extract_target_channel_id(&json!({"query": "결정"})),
            Ok(None)
        );
        assert_eq!(
            extract_target_channel_id(&json!({"channel_id": null})),
            Ok(None)
        );
        assert_eq!(
            extract_target_channel_id(&json!({"channel_id": ch.to_string()})),
            Ok(Some(ch))
        );
        assert_eq!(
            extract_target_channel_id(&json!({"channelId": format!(" {ch} ")})),
            Ok(Some(ch))
        );
        assert_eq!(
            extract_target_channel_id(
                &json!({"channel_id": ch.to_string(), "channelId": ch.to_string()})
            ),
            Ok(Some(ch))
        );
        // Conflicting, empty, non-string, or non-UUID values fail closed.
        let other = Uuid::new_v4();
        assert_eq!(
            extract_target_channel_id(
                &json!({"channel_id": ch.to_string(), "channelId": other.to_string()})
            ),
            Err(InvalidTargetChannel)
        );
        assert_eq!(
            extract_target_channel_id(&json!({"channel_id": ""})),
            Err(InvalidTargetChannel)
        );
        assert_eq!(
            extract_target_channel_id(&json!({"channel_id": "not-a-uuid"})),
            Err(InvalidTargetChannel)
        );
        assert_eq!(
            extract_target_channel_id(&json!({"channelId": 42})),
            Err(InvalidTargetChannel)
        );
    }

    #[test]
    fn bootstrap_worker_only_lists_match_and_include_mem_run_read_tools_gate() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let expected_entry = format!("'{MEM_RUN_READ_TOOLS_GATE_BOOTSTRAP_SIGNATURE}'");
        let mut extracted = Vec::new();
        for rel in [
            "infra/rust/sql/bootstrap_roles.sql",
            "infra/rust/sql/bootstrap_runtime_roles.sql",
        ] {
            let text = std::fs::read_to_string(root.join(rel))
                .unwrap_or_else(|err| panic!("read {rel}: {err}"));
            let start = text
                .find("worker_only text[] := ARRAY[")
                .unwrap_or_else(|| panic!("{rel}: missing worker_only list"));
            let end = text[start..]
                .find("];")
                .unwrap_or_else(|| panic!("{rel}: unterminated worker_only list"))
                + start;
            let block = text[start..end].to_string();
            assert!(
                block.contains(&expected_entry),
                "{rel}: worker_only list must include {expected_entry}"
            );
            extracted.push(block);
        }
        assert_eq!(
            extracted[0], extracted[1],
            "bootstrap_roles.sql and bootstrap_runtime_roles.sql worker_only lists must stay byte-identical"
        );
    }

    #[test]
    fn runbook_documents_all_four_prerequisites_before_enabling_memory_read_tools_switch() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let runbook = std::fs::read_to_string(root.join("docs/runbooks/memory-summary-worker.md"))
            .expect("read docs/runbooks/memory-summary-worker.md");
        for required in [
            "MEMORY_READ_TOOLS_ENABLED",
            "공개 전 검사",
            "넓게 읽은 실행의 쓰기 제한",
            "팀원이 부른 실행 — 도구 열기",
            "팀원이 부른 실행 — 주인 쪽 0건",
            "mem_run_read_tools_gate",
            "mem_run_team_memory_ok",
        ] {
            assert!(
                runbook.contains(required),
                "runbook must document `{required}` for #7394 switch gate"
            );
        }
    }
}
