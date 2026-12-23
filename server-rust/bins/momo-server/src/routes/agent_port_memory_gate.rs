//! Agent Port memory entry gate ① — API-side wrapper over `public.mem_agent_port_gate` (#7382).
//!
//! Grounded in:
//! * `docs/adr/0196-team-memory-v2.md` 증보 2026-12-02 불변식 1 · 3 · 4 (Accepted)
//! * `docs/adr/0229-who-can-do-what.md` D2 · D3 (R55 · R56 · R57)
//! * `docs/adr/0162-external-agent-reception-agent-port.md` 증보 13 PX5 ②
//!
//! Decodes the sealed `leaseHandle`, calls the API-only DB gate
//! (`momo_agent::call_mem_agent_port_gate_in_tx`), cross-checks the sealed handle's connection and
//! channel against the live DB rows, and records the PX5 ② refusal audit row (tool name · run ·
//! connection · channel · caller, zero tool arguments) when a teammate-invoked personal external
//! job handle is presented.
//!
//! Slice ① reads zero memory rows and exposes no MCP tools yet (slice ② wires memory reads,
//! approved-channel narrowing, and read-scope recording).

use momo_agent::{
    call_mem_agent_port_gate_in_tx, AgentPortMemoryGateCode, AgentPortMemoryGateVerdict,
    MemoryOperatorSwitches,
};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_mcp::{decode_lease_handle, LeaseHandle};
use uuid::Uuid;

const MAX_LEASE_HANDLE_BYTES: usize = 512;

/// Decode a sealed `leaseHandle` and verify its sealed workspace and agent match the caller.
pub fn decode_and_bind_memory_handle(
    workspace_id: Uuid,
    agent_member_id: Uuid,
    raw_handle: Option<&str>,
    envelope_secret: &str,
) -> Result<LeaseHandle, AgentPortMemoryGateCode> {
    let raw = raw_handle
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_LEASE_HANDLE_BYTES)
        .ok_or(AgentPortMemoryGateCode::HandleMissing)?;
    let handle = decode_lease_handle(raw, envelope_secret)
        .map_err(|_| AgentPortMemoryGateCode::HandleMissing)?;
    if handle.workspace_id != workspace_id || handle.agent_member_id != agent_member_id {
        return Err(AgentPortMemoryGateCode::RunNotOwnedByConnection);
    }
    Ok(handle)
}

/// Confirm the sealed handle's connection and channel agree with the live DB rows.
///
/// Catches a handle sealed under an earlier disconnected connection of the same agent or a
/// mismatched channel before returning `allowed = true`.
pub fn check_sealed_handle_matches_live(
    handle: &LeaseHandle,
    live_connection_id: Option<Uuid>,
    live_channel_id: Option<Uuid>,
) -> Result<(), AgentPortMemoryGateCode> {
    if live_connection_id != Some(handle.connection_id)
        || live_channel_id != Some(handle.channel_id)
    {
        return Err(AgentPortMemoryGateCode::RunNotOwnedByConnection);
    }
    Ok(())
}

/// Resolve the refusal audit scope after the DB gate already returned `TeammateJobClosed`.
///
/// Uses `momo_agent::teammate_call::job_scope` when `personal_external_owner_id` is set, and falls
/// back to the stored job payload author / trigger author and handle channel for unmarked personal
/// agents (`personal_external_owner_id IS NULL`) so the refusal audit row still carries caller and
/// channel with zero tool arguments.
fn teammate_refusal_scope(
    personal_owner: Option<Uuid>,
    job_payload: Option<&serde_json::Value>,
    run_trigger_author: Option<Uuid>,
    handle_channel_id: Uuid,
) -> momo_agent::teammate_call::JobScope {
    let scope =
        momo_agent::teammate_call::job_scope(personal_owner, job_payload, run_trigger_author);
    match scope {
        momo_agent::teammate_call::JobScope::Teammate { .. } => scope,
        momo_agent::teammate_call::JobScope::Unrestricted => {
            let payload_author = job_payload
                .and_then(|p| p.get("author_member_id"))
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| Uuid::parse_str(raw).ok());
            let payload_channel = job_payload
                .and_then(|p| p.get("channel_id"))
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| Uuid::parse_str(raw).ok());
            momo_agent::teammate_call::JobScope::Teammate {
                invoker_member_id: payload_author.or(run_trigger_author),
                channel_id: payload_channel.or(Some(handle_channel_id)),
            }
        }
    }
}

/// Evaluate the Agent Port memory entry gate ① inside a tenant-scoped `momo_app` transaction.
///
/// * Never reads memory tables and never returns memory titles, bodies, or counts.
/// * On `TeammateJobClosed` (PX5 ②), records one `agent.teammate_call.refused` audit row with
///   tool name, run, connection, channel, and caller — never any tool argument — and executes 0.
#[allow(clippy::too_many_arguments)]
pub async fn evaluate_agent_port_memory_gate_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    token_id: Uuid,
    raw_handle: Option<&str>,
    envelope_secret: &str,
    tool_name: &str,
    switches: MemoryOperatorSwitches,
) -> Result<AgentPortMemoryGateVerdict, DbError> {
    // Missing or empty handle goes through the DB entry gate with (NULL, NULL) so the DB verdict
    // itself is exercised end-to-end; malformed/unsealed handles fail closed immediately.
    let handle = match raw_handle.map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            let verdict =
                call_mem_agent_port_gate_in_tx(conn, None, None, token_id, switches).await?;
            return Ok(verdict);
        }
        Some(raw) => match decode_and_bind_memory_handle(
            workspace_id,
            agent_member_id,
            Some(raw),
            envelope_secret,
        ) {
            Ok(handle) => handle,
            Err(code) => return Ok(AgentPortMemoryGateVerdict::refused(code)),
        },
    };

    let verdict = call_mem_agent_port_gate_in_tx(
        conn,
        Some(handle.job_id),
        Some(handle.lease_id),
        token_id,
        switches,
    )
    .await?;

    if verdict.code == AgentPortMemoryGateCode::TeammateJobClosed {
        // ADR-0162 증보 13 PX5 ②: execution 0, audit row 1 (tool name · run · connection ·
        // channel · caller, zero arguments).
        debug_assert!(
            !momo_agent::teammate_call::teammate_job_tool_allowed(tool_name),
            "memory entry gate must never be paired with a PX5 teammate-allowed tool"
        );
        let owner = momo_agent::teammate_call::personal_external_owner_in_tx(
            conn,
            workspace_id,
            agent_member_id,
        )
        .await?;
        let payload = momo_outbox::hosted_job_payload_in_tx(
            conn,
            workspace_id,
            agent_member_id,
            handle.job_id,
        )
        .await
        .map_err(DbError::from)?;
        let run_author =
            momo_agent::teammate_call::run_trigger_author_in_tx(conn, workspace_id, handle.run_id)
                .await?;
        let scope = teammate_refusal_scope(owner, payload.as_ref(), run_author, handle.channel_id);
        momo_agent::teammate_call::record_teammate_job_refusal_in_tx(
            conn,
            workspace_id,
            agent_member_id,
            handle.connection_id,
            handle.run_id,
            scope,
            momo_agent::teammate_call::GUARD_TOOL,
            tool_name,
            Some(token_id),
        )
        .await?;
        return Ok(AgentPortMemoryGateVerdict::refused(
            AgentPortMemoryGateCode::TeammateJobClosed,
        ));
    }

    if !verdict.allowed {
        return Ok(verdict);
    }

    // Confirm sealed handle connection + channel match the live DB rows for this token and run.
    let live_row = sqlx::query(
        "SELECT t.hosted_connection_id, r.channel_id \
           FROM token t \
           JOIN agent_run r \
             ON r.workspace_id = t.workspace_id \
            AND r.id = $3 \
          WHERE t.workspace_id = $1 \
            AND t.id = $2",
    )
    .bind(workspace_id)
    .bind(token_id)
    .bind(handle.run_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let (live_conn, live_channel) = match live_row {
        Some(row) => (
            row.try_get::<Option<Uuid>, _>("hosted_connection_id")
                .map_err(DbError::from)?,
            Some(
                row.try_get::<Uuid, _>("channel_id")
                    .map_err(DbError::from)?,
            ),
        ),
        None => (None, None),
    };
    if let Err(code) = check_sealed_handle_matches_live(&handle, live_conn, live_channel) {
        return Ok(AgentPortMemoryGateVerdict::refused(code));
    }

    Ok(verdict)
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_mcp::encode_lease_handle;

    fn sample_handle(ws: Uuid, agent: Uuid, conn: Uuid, ch: Uuid) -> LeaseHandle {
        LeaseHandle {
            workspace_id: ws,
            agent_member_id: agent,
            connection_id: conn,
            channel_id: ch,
            run_id: Uuid::from_u128(40),
            job_id: 77,
            lease_id: Uuid::from_u128(50),
        }
    }

    #[test]
    fn missing_malformed_and_wrong_secret_handles_fail_as_handle_missing() {
        let ws = Uuid::from_u128(1);
        let agent = Uuid::from_u128(2);
        let conn = Uuid::from_u128(3);
        let ch = Uuid::from_u128(4);
        let sealed = encode_lease_handle(sample_handle(ws, agent, conn, ch), "secret-a").unwrap();

        assert_eq!(
            decode_and_bind_memory_handle(ws, agent, None, "secret-a"),
            Err(AgentPortMemoryGateCode::HandleMissing)
        );
        assert_eq!(
            decode_and_bind_memory_handle(ws, agent, Some("   "), "secret-a"),
            Err(AgentPortMemoryGateCode::HandleMissing)
        );
        assert_eq!(
            decode_and_bind_memory_handle(ws, agent, Some("forged-handle"), "secret-a"),
            Err(AgentPortMemoryGateCode::HandleMissing)
        );
        assert_eq!(
            decode_and_bind_memory_handle(ws, agent, Some(&sealed), "secret-b"),
            Err(AgentPortMemoryGateCode::HandleMissing)
        );
    }

    #[test]
    fn foreign_workspace_agent_connection_or_channel_is_refused_as_not_owned() {
        let ws = Uuid::from_u128(1);
        let other_ws = Uuid::from_u128(101);
        let agent = Uuid::from_u128(2);
        let other_agent = Uuid::from_u128(102);
        let conn = Uuid::from_u128(3);
        let other_conn = Uuid::from_u128(103);
        let ch = Uuid::from_u128(4);
        let other_ch = Uuid::from_u128(104);

        let handle = sample_handle(ws, agent, conn, ch);
        let sealed = encode_lease_handle(handle, "secret-a").unwrap();

        assert_eq!(
            decode_and_bind_memory_handle(other_ws, agent, Some(&sealed), "secret-a"),
            Err(AgentPortMemoryGateCode::RunNotOwnedByConnection)
        );
        assert_eq!(
            decode_and_bind_memory_handle(ws, other_agent, Some(&sealed), "secret-a"),
            Err(AgentPortMemoryGateCode::RunNotOwnedByConnection)
        );
        let ok = decode_and_bind_memory_handle(ws, agent, Some(&sealed), "secret-a").unwrap();
        assert_eq!(ok, handle);

        assert_eq!(
            check_sealed_handle_matches_live(&ok, Some(other_conn), Some(ch)),
            Err(AgentPortMemoryGateCode::RunNotOwnedByConnection)
        );
        assert_eq!(
            check_sealed_handle_matches_live(&ok, Some(conn), Some(other_ch)),
            Err(AgentPortMemoryGateCode::RunNotOwnedByConnection)
        );
        assert_eq!(
            check_sealed_handle_matches_live(&ok, None, Some(ch)),
            Err(AgentPortMemoryGateCode::RunNotOwnedByConnection)
        );
        assert_eq!(
            check_sealed_handle_matches_live(&ok, Some(conn), Some(ch)),
            Ok(())
        );
    }

    #[test]
    fn teammate_refusal_scope_preserves_caller_and_channel_when_external_owner_mark_is_absent() {
        let owner = Uuid::from_u128(10);
        let teammate = Uuid::from_u128(20);
        let ch = Uuid::from_u128(30);
        let payload = serde_json::json!({
            "author_member_id": teammate.to_string(),
            "channel_id": ch.to_string(),
        });

        // Marked personal external connection delegates to `job_scope` as before.
        assert_eq!(
            teammate_refusal_scope(Some(owner), Some(&payload), Some(teammate), ch),
            momo_agent::teammate_call::JobScope::Teammate {
                invoker_member_id: Some(teammate),
                channel_id: Some(ch),
            }
        );

        // Unmarked personal agent (personal_external_owner_id IS NULL) still records caller & channel.
        assert_eq!(
            teammate_refusal_scope(None, Some(&payload), Some(teammate), ch),
            momo_agent::teammate_call::JobScope::Teammate {
                invoker_member_id: Some(teammate),
                channel_id: Some(ch),
            }
        );
        // Falls back to trigger author + handle channel if payload omits them.
        assert_eq!(
            teammate_refusal_scope(None, None, Some(teammate), ch),
            momo_agent::teammate_call::JobScope::Teammate {
                invoker_member_id: Some(teammate),
                channel_id: Some(ch),
            }
        );
    }

    #[test]
    fn bootstrap_role_files_share_identical_mem_agent_port_gate_grant_block() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let roles =
            std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql")).unwrap();
        let runtime =
            std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
                .unwrap();
        let extract = |src: &str, name: &str, marker: &str| {
            let start = src
                .find(marker)
                .unwrap_or_else(|| panic!("{name} missing {marker}"));
            let rest = &src[start..];
            let end = rest
                .find("END $$;")
                .unwrap_or_else(|| panic!("{name} missing END $$; after {marker}"))
                + "END $$;".len();
            rest[..end].to_string()
        };
        // The gate a server calls today, and the signature an older server still calls (#8222).
        for (marker, signature) in [
            (
                "-- BEGIN workspace-agent-memory-default-lockdown",
                momo_agent::MEM_AGENT_PORT_GATE_SIGNATURE,
            ),
            (
                "-- #7382 (바깥 연결 기억 진입 함수 ①):",
                "mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)",
            ),
        ] {
            let b1 = extract(&roles, "bootstrap_roles.sql", marker);
            let b2 = extract(&runtime, "bootstrap_runtime_roles.sql", marker);
            assert_eq!(
                b1, b2,
                "bootstrap role files must carry identical gate blocks after {marker}"
            );
            assert!(b1.contains(signature), "{marker}: {signature}");
            assert!(b1.contains("FROM PUBLIC"));
            assert!(b1.contains("TO momo_app"));
            assert!(b1.contains("'momo_memory'"));
        }
    }
}
