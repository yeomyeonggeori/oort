//! Private tool execution lane for built-in agents (#7379, ADR-0196 증보
//! 2026-12-02 불변식 5).
//!
//! Ordinary built-in tools write `tool_call` and `tool_result` messages into
//! the channel (plus `outbox` broadcasts and a `toolcall` realtime rail frame)
//! and pass their output directly into `finish_tool_turn`. Memory-read tools
//! carry search queries in arguments and retrieved memories in results, so
//! routing them through the public lane would leak private context to the
//! channel.
//!
//! This module implements the **private tool lane**:
//! - Lane membership is determined strictly by the code-registered closed name
//!   list ([`momo_agent::PRIVATE_TOOL_NAMES`] — the one list; the registry only
//!   holds executors for names on it and refuses any other), never
//!   by profile flags, tool arguments, or model output.
//! - Approval-requiring tools are rejected at registration time
//!   ([`PrivateToolRegistry::register`]), and the lane never creates `approval`
//!   rows or `approval_request` cards.
//! - Private tool calls write **zero** channel messages, **zero** `outbox`
//!   rows, and **zero** realtime frames across all four outcomes (success,
//!   tool error, not enabled, step exhausted).
//! - Each call writes exactly one `agent_run_event` (`kind = 'tool_call'`) row
//!   carrying only `(tool, duration_ms, code)` via
//!   [`momo_agent::record_tool_call_in_tx`] (`framed = false`, no outbox row),
//!   in its own short tenant transaction holding no other locks (migration 133
//!   lock discipline).
//! - Neither arguments nor result output are logged or forwarded to direct
//!   channel replies.

use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use momo_agent::tools::{
    normalize, validate_private_tool_registration, PrivateToolApprovalMode, PrivateToolErrorCode,
    PrivateToolRegistrationError, ToolCall, ToolDefinition, ToolResult,
    PRIVATE_TOOL_LEDGER_CODE_NOT_ENABLED, PRIVATE_TOOL_LEDGER_CODE_OK,
    PRIVATE_TOOL_LEDGER_CODE_STEP_EXHAUSTED, PRIVATE_TOOL_NAMES,
};
use momo_agent::{consume_run_step_in_tx, record_tool_call_in_tx, TOOL_CALL_DURATION_MS_MAX};
use momo_db::{with_tenant_tx, DbError, PgPool};
use serde_json::Value;
use uuid::Uuid;

/// Static registration descriptor for one private tool.
#[derive(Debug, Clone)]
pub struct PrivateToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub parameters: Value,
    pub approval_mode: PrivateToolApprovalMode,
}

/// Execution context handed to a [`PrivateToolExecutor`].
#[derive(Debug, Clone, Copy)]
pub struct PrivateToolContext {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
}

/// Logical outcome of executing a private tool.
///
/// Tool-level failures return [`PrivateToolOutcome::Error`] with a closed
/// migration-133 ledger code; [`DbError`] is reserved for transient database
/// failures that trigger job retries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrivateToolOutcome {
    Ok(String),
    Error {
        code: PrivateToolErrorCode,
        output: String,
    },
}

/// Executor implementation for one registered private tool.
#[async_trait]
pub trait PrivateToolExecutor: Send + Sync {
    async fn execute(
        &self,
        context: &PrivateToolContext,
        call: &ToolCall,
    ) -> Result<PrivateToolOutcome, DbError>;
}

struct PrivateToolEntry {
    definition: ToolDefinition,
    executor: Arc<dyn PrivateToolExecutor>,
}

/// Closed registry of private tools attached to an [`crate::AgentWorker`].
///
/// Constructed at startup (or in tests) and held behind an immutable `Arc`
/// while the worker runs — nothing in a profile, job payload, tool argument,
/// or model output can mutate this list.
pub struct PrivateToolRegistry {
    /// The closed name list this registry accepts. Always
    /// [`PRIVATE_TOOL_NAMES`] in a product build; only the test-only
    /// constructor can point it elsewhere.
    allowed: &'static [&'static str],
    entries: Vec<PrivateToolEntry>,
}

impl Default for PrivateToolRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl PrivateToolRegistry {
    /// Create an empty private tool registry.
    pub fn new() -> Self {
        Self {
            allowed: PRIVATE_TOOL_NAMES,
            entries: Vec::new(),
        }
    }

    /// Test-only: an empty registry over a fake closed list, so a conformance
    /// suite can use a probe tool name before a real tool joins
    /// [`PRIVATE_TOOL_NAMES`]. Not compiled into a product build.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_allowed_names_for_tests(allowed: &'static [&'static str]) -> Self {
        Self {
            allowed,
            entries: Vec::new(),
        }
    }

    fn canonical_allowed(&self, tool_name: &str) -> Option<&'static str> {
        let normalized = normalize(tool_name);
        self.allowed
            .iter()
            .copied()
            .find(|known| normalize(known) == normalized)
    }

    /// Register a private tool. Fails closed at registration time if the name is
    /// not on the closed [`PRIVATE_TOOL_NAMES`] list, the tool requires approval, collides with the public catalog, violates the
    /// migration-133 `^oort_[a-z_]{1,40}$` ledger name rule, or duplicates an
    /// existing entry.
    pub fn register(
        &mut self,
        spec: PrivateToolSpec,
        executor: Arc<dyn PrivateToolExecutor>,
    ) -> Result<(), PrivateToolRegistrationError> {
        validate_private_tool_registration(spec.name, spec.approval_mode)?;
        if self.canonical_allowed(spec.name) != Some(spec.name) {
            return Err(PrivateToolRegistrationError::NotInClosedList(
                spec.name.to_string(),
            ));
        }
        let key = normalize(spec.name);
        if self
            .entries
            .iter()
            .any(|entry| normalize(entry.definition.name) == key)
        {
            return Err(PrivateToolRegistrationError::DuplicateName(
                spec.name.to_string(),
            ));
        }
        self.entries.push(PrivateToolEntry {
            definition: ToolDefinition {
                name: spec.name,
                description: spec.description,
                parameters: spec.parameters,
            },
            executor,
        });
        Ok(())
    }

    /// True when `tool_name` is on the closed private tool list (the same list
    /// `momo_agent::is_private_tool` reads; registration cannot add to it).
    pub fn is_private(&self, tool_name: &str) -> bool {
        self.canonical_allowed(tool_name).is_some()
    }

    /// Canonical registered name for `tool_name`, if it belongs to the private
    /// lane. Always returns the static code-defined name, never raw model text.
    pub fn canonical_name(&self, tool_name: &str) -> Option<&'static str> {
        self.canonical_allowed(tool_name)
    }

    /// Tool definitions from this registry that are enabled on the agent
    /// profile (`enabled_names ∩ registry`, in registration order).
    pub fn enabled_definitions(&self, enabled_names: &[String]) -> Vec<ToolDefinition> {
        let wanted: Vec<String> = enabled_names.iter().map(|name| normalize(name)).collect();
        self.entries
            .iter()
            .filter(|entry| wanted.contains(&normalize(entry.definition.name)))
            .map(|entry| entry.definition.clone())
            .collect()
    }

    /// Whether `canonical_name` is turned on in `enabled_names`.
    pub fn is_enabled(&self, canonical_name: &str, enabled_names: &[String]) -> bool {
        let target = normalize(canonical_name);
        enabled_names.iter().any(|name| normalize(name) == target)
    }

    fn lookup(&self, tool_name: &str) -> Option<&PrivateToolEntry> {
        let target = normalize(tool_name);
        self.entries
            .iter()
            .find(|entry| normalize(entry.definition.name) == target)
    }
}

/// Result of running one call through the private tool lane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrivateToolCallDisposition {
    /// Tool ran (either succeeded or returned a tool-level error).
    Executed {
        canonical_name: &'static str,
        result: ToolResult,
        code: &'static str,
        duration_ms: i32,
    },
    /// Tool is in the private lane but not enabled on this agent's profile.
    NotEnabled {
        canonical_name: &'static str,
        duration_ms: i32,
    },
    /// Run's tool step cap was already reached; tool did not execute.
    StepExhausted {
        canonical_name: &'static str,
        duration_ms: i32,
    },
}

impl PrivateToolCallDisposition {
    pub fn canonical_name(&self) -> &'static str {
        match self {
            PrivateToolCallDisposition::Executed { canonical_name, .. }
            | PrivateToolCallDisposition::NotEnabled { canonical_name, .. }
            | PrivateToolCallDisposition::StepExhausted { canonical_name, .. } => canonical_name,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            PrivateToolCallDisposition::Executed { code, .. } => code,
            PrivateToolCallDisposition::NotEnabled { .. } => PRIVATE_TOOL_LEDGER_CODE_NOT_ENABLED,
            PrivateToolCallDisposition::StepExhausted { .. } => {
                PRIVATE_TOOL_LEDGER_CODE_STEP_EXHAUSTED
            }
        }
    }

    pub fn duration_ms(&self) -> i32 {
        match self {
            PrivateToolCallDisposition::Executed { duration_ms, .. }
            | PrivateToolCallDisposition::NotEnabled { duration_ms, .. }
            | PrivateToolCallDisposition::StepExhausted { duration_ms, .. } => *duration_ms,
        }
    }
}

fn elapsed_ms_clamped(started: Instant) -> i32 {
    i32::try_from(started.elapsed().as_millis())
        .unwrap_or(i32::MAX)
        .min(TOOL_CALL_DURATION_MS_MAX)
}

async fn record_private_tool_ledger_row(
    pool: &PgPool,
    context: &PrivateToolContext,
    canonical_name: &'static str,
    duration_ms: i32,
    code: &'static str,
) -> Result<(), DbError> {
    let workspace_id = context.workspace_id;
    let run_id = context.run_id;
    let actor = context.agent_member_id;
    // Migration 133 lock discipline: `agent_run_tool_call_record` runs in its
    // own short tenant transaction holding no other locks so its per-run
    // advisory lock cannot close a cycle with run/approval/outbox locks.
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            record_tool_call_in_tx(
                conn,
                workspace_id,
                run_id,
                actor,
                canonical_name,
                duration_ms,
                code,
            )
            .await?;
            Ok(())
        })
    })
    .await
}

/// Execute one built-in private tool call without writing any channel message,
/// broadcast outbox row, realtime frame, or approval card (#7379).
///
/// Writes exactly one `agent_run_event` (`kind = 'tool_call'`, `framed = false`)
/// row with `(canonical_name, duration_ms, code)` in every non-DB-error branch:
/// success, tool error, not enabled, and step exhausted.
pub async fn execute_private_tool_call(
    pool: &PgPool,
    registry: &PrivateToolRegistry,
    context: &PrivateToolContext,
    call: &ToolCall,
    enabled_names: &[String],
    step_ceiling: i32,
) -> Result<PrivateToolCallDisposition, DbError> {
    let started = Instant::now();
    let Some(canonical_name) = registry.canonical_name(&call.name) else {
        return Err(DbError::Sqlx(momo_db::sqlx::Error::Protocol(
            "private tool lane invoked for non-private tool".to_string(),
        )));
    };

    // (1) G3 step budget — checked first, identical to `record_tool_call`,
    //     without inserting any `tool_call` channel message.
    let workspace_id = context.workspace_id;
    let run_id = context.run_id;
    let consumed = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { consume_run_step_in_tx(conn, run_id, step_ceiling).await })
    })
    .await?;
    if !consumed {
        let duration_ms = elapsed_ms_clamped(started);
        record_private_tool_ledger_row(
            pool,
            context,
            canonical_name,
            duration_ms,
            PRIVATE_TOOL_LEDGER_CODE_STEP_EXHAUSTED,
        )
        .await?;
        return Ok(PrivateToolCallDisposition::StepExhausted {
            canonical_name,
            duration_ms,
        });
    }

    // (2) Profile enablement gate — refused privately (0 messages, 0 frames,
    //     1 ledger row with `not_authorized`).
    if !registry.is_enabled(canonical_name, enabled_names) {
        let duration_ms = elapsed_ms_clamped(started);
        record_private_tool_ledger_row(
            pool,
            context,
            canonical_name,
            duration_ms,
            PRIVATE_TOOL_LEDGER_CODE_NOT_ENABLED,
        )
        .await?;
        return Ok(PrivateToolCallDisposition::NotEnabled {
            canonical_name,
            duration_ms,
        });
    }

    // (3) Execute registered private tool handler (approval-free by
    //     registration invariant).
    let (result, code) = match registry.lookup(canonical_name) {
        Some(entry) => match entry.executor.execute(context, call).await? {
            PrivateToolOutcome::Ok(output) => (
                ToolResult::ok(&call.call_id, output),
                PRIVATE_TOOL_LEDGER_CODE_OK,
            ),
            PrivateToolOutcome::Error { code, output } => {
                (ToolResult::error(&call.call_id, output), code.as_str())
            }
        },
        None => (
            ToolResult::error(&call.call_id, "private tool executor unavailable"),
            PrivateToolErrorCode::Unavailable.as_str(),
        ),
    };

    let duration_ms = elapsed_ms_clamped(started);
    record_private_tool_ledger_row(pool, context, canonical_name, duration_ms, code).await?;

    Ok(PrivateToolCallDisposition::Executed {
        canonical_name,
        result,
        code,
        duration_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::tools::{
        CARD_SUGGEST, MEMORY_SUGGEST, WORKSPACE_ACTION_PROPOSE, WORK_SESSION_END,
        WORK_SESSION_LOGIN_HANDOFF, WORK_SESSION_SPAWN,
    };
    use serde_json::json;

    struct DummyPrivateExecutor;

    #[async_trait]
    impl PrivateToolExecutor for DummyPrivateExecutor {
        async fn execute(
            &self,
            _context: &PrivateToolContext,
            _call: &ToolCall,
        ) -> Result<PrivateToolOutcome, DbError> {
            Ok(PrivateToolOutcome::Ok("secret-output".to_string()))
        }
    }

    fn spec(name: &'static str, approval_mode: PrivateToolApprovalMode) -> PrivateToolSpec {
        PrivateToolSpec {
            name,
            description: "Test private tool.",
            parameters: json!({
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
                "additionalProperties": false
            }),
            approval_mode,
        }
    }

    #[test]
    fn t7379_registry_rejects_names_outside_the_closed_list() {
        // A product registry reads PRIVATE_TOOL_NAMES, so a well-formed name that is
        // not on it never registers, and both lane checks read the same list.
        let mut reg = PrivateToolRegistry::new();
        let exec: Arc<dyn PrivateToolExecutor> = Arc::new(DummyPrivateExecutor);
        assert_eq!(
            reg.register(
                spec("oort_private_probe", PrivateToolApprovalMode::NoApproval),
                exec
            ),
            Err(PrivateToolRegistrationError::NotInClosedList(
                "oort_private_probe".to_string()
            ))
        );
        assert!(!reg.is_private("oort_private_probe"));
        for name in PRIVATE_TOOL_NAMES {
            assert!(reg.is_private(name));
            assert!(momo_agent::tools::is_private_tool(name));
        }
    }

    #[test]
    fn t7379_registry_rejects_approval_tools_public_catalog_invalid_names_and_duplicates() {
        let mut reg = PrivateToolRegistry::with_allowed_names_for_tests(&["oort_private_probe"]);
        let exec: Arc<dyn PrivateToolExecutor> = Arc::new(DummyPrivateExecutor);

        // Approval-requiring tools are rejected at registration time.
        assert_eq!(
            reg.register(
                spec(
                    "oort_private_probe",
                    PrivateToolApprovalMode::RequiresApproval
                ),
                exec.clone()
            ),
            Err(PrivateToolRegistrationError::RequiresApproval(
                "oort_private_probe".to_string()
            ))
        );
        for approval_tool in [
            WORK_SESSION_END,
            WORK_SESSION_SPAWN,
            WORK_SESSION_LOGIN_HANDOFF,
        ] {
            assert_eq!(
                reg.register(
                    spec(approval_tool, PrivateToolApprovalMode::NoApproval),
                    exec.clone()
                ),
                Err(PrivateToolRegistrationError::RequiresApproval(
                    approval_tool.to_string()
                ))
            );
        }

        // Public catalog tools are also rejected.
        for public_tool in [CARD_SUGGEST, MEMORY_SUGGEST, WORKSPACE_ACTION_PROPOSE] {
            assert_eq!(
                reg.register(
                    spec(public_tool, PrivateToolApprovalMode::NoApproval),
                    exec.clone()
                ),
                Err(PrivateToolRegistrationError::ConflictsWithPublicCatalog(
                    public_tool.to_string()
                ))
            );
        }

        // Invalid ledger name is rejected.
        assert_eq!(
            reg.register(
                spec("private.probe", PrivateToolApprovalMode::NoApproval),
                exec.clone()
            ),
            Err(PrivateToolRegistrationError::InvalidLedgerName(
                "private.probe".to_string()
            ))
        );

        // A well-formed name that is not on the closed list is refused.
        assert_eq!(
            reg.register(
                spec("oort_not_listed", PrivateToolApprovalMode::NoApproval),
                exec.clone()
            ),
            Err(PrivateToolRegistrationError::NotInClosedList(
                "oort_not_listed".to_string()
            ))
        );

        // Valid NoApproval oort_* tool succeeds, and duplicate registration is rejected.
        assert_eq!(
            reg.register(
                spec("oort_private_probe", PrivateToolApprovalMode::NoApproval),
                exec.clone()
            ),
            Ok(())
        );
        assert_eq!(
            reg.register(
                spec("oort_private_probe", PrivateToolApprovalMode::NoApproval),
                exec
            ),
            Err(PrivateToolRegistrationError::DuplicateName(
                "oort_private_probe".to_string()
            ))
        );

        // Lane lookup is closed to registered names and normalizes spelling to the canonical name.
        assert!(reg.is_private("oort_private_probe"));
        assert!(reg.is_private("  OORT-PRIVATE-PROBE  "));
        assert_eq!(
            reg.canonical_name("  OORT-PRIVATE-PROBE  "),
            Some("oort_private_probe")
        );
        assert!(!reg.is_private("oort_unknown_tool"));
        assert!(!reg.is_private(MEMORY_SUGGEST));
        assert!(!reg.is_private(WORK_SESSION_END));

        // Enabled definitions respect the profile allowlist without changing lane membership.
        assert!(reg.enabled_definitions(&[]).is_empty());
        assert!(reg
            .enabled_definitions(&[MEMORY_SUGGEST.to_string()])
            .is_empty());
        let defs = reg.enabled_definitions(&["OORT-PRIVATE-PROBE".to_string()]);
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].name, "oort_private_probe");
    }
}
