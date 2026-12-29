//! The host-control ledger (ADR-0114 D4/D5 + ADR-0125 D6-A) — every statement
//! against `work_control`, `work_auto_approve`, and the host-candidate read the
//! approval card is drawn from.
//!
//! Ported from Swift `Routes/WorkControlRoutes.swift` (1,305 lines). The route
//! layer composes; this module owns the SQL, the same split
//! [`crate::lifecycle`] keeps for `work_session`.
//!
//! ## What a control is, and what it is never allowed to be
//!
//! A `work_control` row is an **instruction addressed to a host**, recorded
//! before anyone acts on it. Migration `020_work_control.sql` closes the payload
//! shape with a `CHECK` per kind, so the boundary the ADR states in prose — the
//! server records and delivers controls, and never stores host-local paths,
//! environment, process state, or credentials — is a database invariant rather
//! than a code convention. [`validated_payload`] re-states exactly that closed
//! shape at the edge so a caller gets a 400 with a sentence instead of a
//! constraint violation with a 500.
//!
//! ## The status ladder, and the one place a spawn can jump it
//!
//! ```text
//! spawn:      pending_approval ──(human says yes)──► approved ──► dispatched ──► acked | failed
//!                    └──────────(human says no)────► denied
//! spawn(auto):                                       approved ──► dispatched ──► acked | failed
//! input/read/kill:                                   approved ──► dispatched ──► acked | failed
//! ```
//!
//! Every transition below is a **guarded** `UPDATE` (`AND status = '<from>'`)
//! whose `RETURNING` row is the verdict. A read-then-write would let two
//! concurrent decisions both believe they moved the row; the guard makes the
//! loser see zero rows and answer 409. [`apply_spawn_approval_decision_in_tx`]
//! adds a second predicate — the control's `approval_message_id` must be the
//! locked approval's `request_message_id` — so a pending control cannot be
//! dispatched by deciding some *other* approval.
//!
//! ## ADR-0125 D6-A — the host candidates
//!
//! [`spawn_host_candidates_in_tx`] is the server half of the approval card's
//! host picker. Its **selectable** predicate is the same rule the client core
//! already applies in `workSessionResumeTargets`
//! (`packages/momo-core/src/features/work/workSessionModel.ts:679`) — unrevoked,
//! online, and either workspace-scoped or owned by the person who will run the
//! session. Restating it here rather than inventing a second rule is the point:
//! two surfaces that answer "which hosts may this run on" differently is how a
//! picker comes to offer a host the executor then refuses.
//!
//! Candidates that fail the predicate are **listed and marked**, not dropped: a
//! greyed "내 맥 (오프라인)" row is the honest answer to "why can't I pick my
//! laptop", and an empty list is not. [`spawn_host_is_eligible_in_tx`] is the
//! single-host form the executor calls, so the picker and the gate cannot drift.

use std::collections::HashMap;

use momo_db::{sqlx, DbError, PgConnection};
use momo_wire::human_control::MAX_CLOCK_SKEW_MS;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::error::T3Error;

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

/// `work_control.kind` — the closed set `work_control_kind_ck` enforces.
pub const KIND_SPAWN: &str = "spawn";
pub const KIND_INPUT: &str = "input";
pub const KIND_READ: &str = "read";
pub const KIND_KILL: &str = "kill";
/// ADR-0188 D5 (#3000, migration 092): the owner's decision on a permission
/// request, addressed to the host. Only the server's decision transaction
/// creates one (`routes::work_permissions`); `POST …/work-controls` never
/// accepts it.
pub const KIND_PERMISSION: &str = "permission";

pub const STATUS_PENDING_APPROVAL: &str = "pending_approval";
pub const STATUS_APPROVED: &str = "approved";
pub const STATUS_DENIED: &str = "denied";
pub const STATUS_DISPATCHED: &str = "dispatched";
pub const STATUS_ACKED: &str = "acked";
pub const STATUS_FAILED: &str = "failed";

/// `approval.action_type` for a spawn control (Swift `createSpawnApproval`
/// :692). Deliberately **not** `tool_call`: the decision route branches on it to
/// tell a work-control approval apart from the generic agent tool approval, and
/// collapsing the two would send one down the other's resume path.
pub const ACTION_TYPE_WORK_SPAWN: &str = "work.spawn";

/// The `approval.payload.source` marker that says "this approval owns a
/// `work_control` row" (Swift `workControlID(from:)` :536).
pub const APPROVAL_SOURCE_WORK_CONTROL: &str = "work_control";

/// ADR-0136 — momo Cloud (T3) is **off by default** and the spawn picker keeps
/// its slot without offering it.
///
/// This is the whole "T3 자리 예약" of the first stage, written as one constant
/// so the T3 track has exactly one line to flip: a `cloud` host is still listed
/// as a candidate (the picker shows three tiers, not two), but it is never
/// selectable and [`spawn_host_is_eligible_in_tx`] refuses it. Leaving it out of
/// the list entirely would have made "momo Cloud" a feature nobody can see is
/// coming; making it selectable would have promised a host this build cannot
/// settle a ledger for.
pub const T3_SPAWN_ENABLED: bool = false;

/// The reason string a cloud candidate carries while [`T3_SPAWN_ENABLED`] is
/// false.
pub const UNAVAILABLE_T3_DISABLED: &str = "t3_disabled";
/// The host is registered but nothing has heartbeated inside the 90s window.
pub const UNAVAILABLE_OFFLINE: &str = "offline";
/// A member-scoped host belonging to someone other than the session owner.
pub const UNAVAILABLE_OTHER_MEMBER: &str = "other_member_host";
/// The registration was revoked (ADR-0125 D8: revoke stops control consumption
/// immediately).
pub const UNAVAILABLE_REVOKED: &str = "revoked";

/// `work_host.type` → the tier vocabulary the picker speaks (ADR-0125 D6-A:
/// 내 맥 / 팀 VPS / momo Cloud).
pub fn host_tier(host_type: &str) -> &'static str {
    match host_type {
        "app" => "local",
        "workd" => "remote",
        "cloud" => "cloud",
        // A type the registry does not know is not evidence of anything, and
        // guessing "local" would put an unknown machine behind the default.
        _ => "unknown",
    }
}

// ---------------------------------------------------------------------------
// rows
// ---------------------------------------------------------------------------

/// One `work_control` row, in the shape the wire DTO and the events need.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkControlRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub requester_member_id: Uuid,
    pub target_host_id: Uuid,
    pub session_id: Option<Uuid>,
    pub kind: String,
    pub payload: Value,
    pub status: String,
    pub approval_message_id: Option<Uuid>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// ADR-0146 개정 D-10 (095, #3023): the person's signature on this control,
    /// when it was signed. `None` for every unsigned row.
    pub human: Option<HumanSignatureColumns>,
}

/// The `work_control` signature columns (095). All set or all NULL — the
/// `work_control_human_signature_ck` CHECK — and written only from a statement
/// `momo_auth::human_control::verify_human_control_in_tx` accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HumanSignatureColumns {
    pub device_key_id: Uuid,
    pub instance_id: String,
    pub nonce: Uuid,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// `input` only.
    pub mode: Option<String>,
    /// `permission` only.
    pub scope: Option<String>,
    /// `spawn` only.
    pub spawn_agent_member_id: Option<Uuid>,
    /// `spawn` only.
    pub spawn_folder_id: Option<String>,
    /// New-work `spawn` only (#3570, migration 122): the thread the owner
    /// called from.
    pub spawn_thread_root_id: Option<Uuid>,
    /// New-work `spawn` only: the message the owner called from.
    pub spawn_origin_message_id: Option<Uuid>,
    /// Canonical low-s raw `r‖s`, base64.
    pub signature: String,
}

impl WorkControlRow {
    /// The `payload.tool` of a spawn control, or `None` for every other kind.
    pub fn tool(&self) -> Option<&str> {
        self.payload.get("tool").and_then(Value::as_str)
    }

    /// The `payload.label` of a spawn control.
    pub fn label(&self) -> Option<&str> {
        self.payload.get("label").and_then(Value::as_str)
    }
}

/// What a caller must state to record a control.
#[derive(Debug, Clone)]
pub struct NewWorkControl {
    pub channel_id: Uuid,
    pub requester_member_id: Uuid,
    pub target_host_id: Uuid,
    pub session_id: Option<Uuid>,
    pub kind: String,
    pub payload: Value,
    pub status: String,
    /// The person's verified signature (095). `None` for every path that does
    /// not carry one.
    pub human: Option<HumanSignatureColumns>,
}

const CONTROL_COLUMNS: &str = "id, \
     workspace_id, \
     channel_id, \
     requester_member_id, \
     target_host_id, \
     session_id, \
     kind, \
     payload, \
     status, \
     approval_message_id, \
     floor(extract(epoch from created_at) * 1000)::bigint AS created_at_ms, \
     floor(extract(epoch from updated_at) * 1000)::bigint AS updated_at_ms, \
     device_key_id, \
     human_instance_id, \
     human_nonce, \
     human_issued_at_ms, \
     human_expires_at_ms, \
     human_mode, \
     human_scope, \
     human_spawn_agent_member_id, \
     human_spawn_folder_id, \
     human_spawn_thread_root_id, \
     human_spawn_origin_message_id, \
     human_signature";

fn decode_control(row: &sqlx::postgres::PgRow) -> Result<WorkControlRow, sqlx::Error> {
    use sqlx::Row as _;
    Ok(WorkControlRow {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        channel_id: row.try_get("channel_id")?,
        requester_member_id: row.try_get("requester_member_id")?,
        target_host_id: row.try_get("target_host_id")?,
        session_id: row.try_get("session_id")?,
        kind: row.try_get("kind")?,
        payload: row.try_get("payload")?,
        status: row.try_get("status")?,
        approval_message_id: row.try_get("approval_message_id")?,
        created_at_ms: row.try_get("created_at_ms")?,
        updated_at_ms: row.try_get("updated_at_ms")?,
        human: decode_human(row)?,
    })
}

fn decode_human(row: &sqlx::postgres::PgRow) -> Result<Option<HumanSignatureColumns>, sqlx::Error> {
    use sqlx::Row as _;
    let Some(signature) = row.try_get::<Option<String>, _>("human_signature")? else {
        return Ok(None);
    };
    Ok(Some(HumanSignatureColumns {
        device_key_id: row.try_get("device_key_id")?,
        instance_id: row.try_get("human_instance_id")?,
        nonce: row.try_get("human_nonce")?,
        issued_at_ms: row.try_get("human_issued_at_ms")?,
        expires_at_ms: row.try_get("human_expires_at_ms")?,
        mode: row.try_get("human_mode")?,
        scope: row.try_get("human_scope")?,
        spawn_agent_member_id: row.try_get("human_spawn_agent_member_id")?,
        spawn_folder_id: row.try_get("human_spawn_folder_id")?,
        spawn_thread_root_id: row.try_get("human_spawn_thread_root_id")?,
        spawn_origin_message_id: row.try_get("human_spawn_origin_message_id")?,
        signature,
    }))
}

// ---------------------------------------------------------------------------
// payload validation (Swift `validatedPayload` :558-613)
// ---------------------------------------------------------------------------

/// Why a payload was refused, with the sentence Swift answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PayloadRejection(pub &'static str);

/// Normalize and close the payload for one kind, exactly as
/// `work_control_payload_ck` will.
///
/// The validator exists **in front of** the constraint rather than instead of
/// it: the constraint is the invariant, and this is the sentence. A payload that
/// reached the database malformed would answer 500 with a Postgres error string,
/// which tells a client nothing it can act on.
///
/// Normalization matters as much as rejection: the returned object is rebuilt
/// from the fields that survived, so an accepted control stores exactly the keys
/// the constraint names and nothing a caller smuggled alongside them.
pub fn validated_payload(raw: &Value, kind: &str) -> Result<Value, PayloadRejection> {
    let Some(object) = raw.as_object() else {
        return Err(PayloadRejection("payload must be an object"));
    };
    let keys: Vec<&str> = object.keys().map(String::as_str).collect();
    let mut normalized = Map::new();

    match kind {
        KIND_SPAWN => {
            if keys.len() != 2 || !object.contains_key("tool") || !object.contains_key("label") {
                return Err(PayloadRejection("payload contains unsupported fields"));
            }
            let (Some(tool), Some(label)) = (
                object.get("tool").and_then(Value::as_str),
                object.get("label").and_then(Value::as_str),
            ) else {
                return Err(PayloadRejection(
                    "spawn payload requires tool and label strings",
                ));
            };
            let tool = validated_tool_key(tool)?;
            let label = validated_label(label)?;
            normalized.insert("tool".into(), json!(tool));
            normalized.insert("label".into(), json!(label));
        }
        KIND_INPUT => {
            if keys != ["text"] {
                return Err(PayloadRejection("payload contains unsupported fields"));
            }
            let Some(text) = object.get("text").and_then(Value::as_str) else {
                return Err(PayloadRejection(
                    "input text must contain 1...32768 characters",
                ));
            };
            if text.is_empty() || text.chars().count() > 32_768 {
                return Err(PayloadRejection(
                    "input text must contain 1...32768 characters",
                ));
            }
            normalized.insert("text".into(), json!(text));
        }
        KIND_READ => {
            if !keys.iter().all(|key| *key == "tail_lines") {
                return Err(PayloadRejection("read payload only accepts tail_lines"));
            }
            if let Some(value) = object.get("tail_lines") {
                let Some(lines) = value.as_i64() else {
                    return Err(PayloadRejection(
                        "tail_lines must be an integer from 1 through 9999",
                    ));
                };
                if !(1..=9_999).contains(&lines) || !value.is_i64() {
                    return Err(PayloadRejection(
                        "tail_lines must be an integer from 1 through 9999",
                    ));
                }
                normalized.insert("tail_lines".into(), json!(lines));
            }
        }
        KIND_KILL => {
            if !keys.is_empty() {
                return Err(PayloadRejection("payload contains unsupported fields"));
            }
        }
        _ => return Err(PayloadRejection("kind must be spawn, input, read, or kill")),
    }
    Ok(Value::Object(normalized))
}

/// `WorkToolProfileRoutes.validatedToolKey` (:247-253) —
/// `^[a-z0-9][a-z0-9._-]{1,63}$`, lowercased and trimmed.
///
/// Shared with [`crate::lifecycle`]'s work-session surface through the route
/// layer so a tool key that names a session and a tool key that names a spawn
/// are the same string.
pub fn validated_tool_key(raw: &str) -> Result<String, PayloadRejection> {
    let value = raw.trim().to_lowercase();
    let mut characters = value.chars();
    let first_ok = characters
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let rest: Vec<char> = characters.collect();
    let rest_ok = (1..=63).contains(&rest.len())
        && rest
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(*c));
    if first_ok && rest_ok {
        Ok(value)
    } else {
        Err(PayloadRejection("invalid work tool key"))
    }
}

/// `validatedLabel` (:2099-2105) — 1…120 characters after trimming.
pub fn validated_label(raw: &str) -> Result<String, PayloadRejection> {
    let value = raw.trim().to_string();
    let length = value.chars().count();
    if (1..=120).contains(&length) {
        Ok(value)
    } else {
        Err(PayloadRejection(
            "spawn label must contain 1...120 characters",
        ))
    }
}

/// Swift `validateSessionShape` (:1214-1221): a spawn opens without a session
/// and every other kind addresses one.
pub fn validated_session_shape(kind: &str, session_id: Option<Uuid>) -> Result<(), &'static str> {
    if kind == KIND_SPAWN && session_id.is_some() {
        return Err("spawn must not provide sessionId");
    }
    if kind != KIND_SPAWN && session_id.is_none() {
        return Err("non-spawn controls require sessionId");
    }
    Ok(())
}

/// Swift `validatedErrorLabel` (:1223-1230).
pub fn validated_error_label(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else { return Ok(None) };
    let label = raw.trim().to_string();
    let length = label.chars().count();
    if (1..=120).contains(&length) {
        Ok(Some(label))
    } else {
        Err("errorLabel must contain 1...120 characters")
    }
}

// ---------------------------------------------------------------------------
// ledger writes
// ---------------------------------------------------------------------------

/// Record one control. The caller has already validated kind, payload, session
/// shape, run lineage and target host.
pub async fn insert_work_control_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    new: NewWorkControl,
) -> Result<WorkControlRow, T3Error> {
    let sql = format!(
        "INSERT INTO work_control \
           (workspace_id, channel_id, requester_member_id, target_host_id, \
            session_id, kind, payload, status, \
            device_key_id, human_instance_id, human_nonce, human_issued_at_ms, \
            human_expires_at_ms, human_mode, human_scope, \
            human_spawn_agent_member_id, human_spawn_folder_id, \
            human_spawn_thread_root_id, human_spawn_origin_message_id, \
            human_signature) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, \
                 $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) \
         RETURNING {CONTROL_COLUMNS}"
    );
    let human = new.human.as_ref();
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(new.channel_id)
        .bind(new.requester_member_id)
        .bind(new.target_host_id)
        .bind(new.session_id)
        .bind(&new.kind)
        .bind(&new.payload)
        .bind(&new.status)
        .bind(human.map(|h| h.device_key_id))
        .bind(human.map(|h| h.instance_id.as_str()))
        .bind(human.map(|h| h.nonce))
        .bind(human.map(|h| h.issued_at_ms))
        .bind(human.map(|h| h.expires_at_ms))
        .bind(human.and_then(|h| h.mode.as_deref()))
        .bind(human.and_then(|h| h.scope.as_deref()))
        .bind(human.and_then(|h| h.spawn_agent_member_id))
        .bind(human.and_then(|h| h.spawn_folder_id.as_deref()))
        .bind(human.and_then(|h| h.spawn_thread_root_id))
        .bind(human.and_then(|h| h.spawn_origin_message_id))
        .bind(human.map(|h| h.signature.as_str()))
        .fetch_one(&mut *conn)
        .await?;
    Ok(decode_control(&row)?)
}

/// Read one control without locking it.
pub async fn fetch_work_control_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql =
        format!("SELECT {CONTROL_COLUMNS} FROM work_control WHERE id = $1 AND workspace_id = $2");
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

/// Every `dispatched` control this host still has to act on, oldest first
/// (Swift `WorkHostRoutes.pendingControls` :281-322).
///
/// This is the **only** way a daemon learns what to run: the dispatch broadcast
/// is a courtesy for the room, not a delivery guarantee, and a host that was
/// asleep when the outbox drained would otherwise never hear about the spawn a
/// person approved. The ledger, not the relay, is what the host reconciles
/// against — the same reason `work.control.acked` exists as a fact in the table
/// before it exists as an envelope.
///
/// The `JOIN work_host … revoked_at IS NULL` is Swift's and it is not redundant
/// with the authenticator: authentication proves the *caller* is unrevoked at
/// the moment it asks, and this join proves the **target** of each control still
/// is. They are the same host here, and keeping the join means a revoked host
/// polling with a signature minted before the revoke reads an empty list rather
/// than its old backlog (ADR-0125 D8 — revoke stops consumption immediately).
///
/// `LIMIT 100` is Swift's bound. A host with more than 100 pending controls has
/// a bigger problem than pagination, and an unbounded read here would let one
/// stuck daemon pull an arbitrary slice of the ledger into memory per poll.
///
/// ## The control-window clause (LIVE-3 / ADR-0004 증보 3 D3)
///
/// `work_controls::create` refuses an agent that *asks* to touch a session while
/// a person holds control of its screen. This clause is the other half of that
/// gate, and it is here rather than there because refusing new requests cannot
/// reach a control the agent asked for one second **before** the window opened:
/// that row is already `dispatched` and this poll is what would hand it to the
/// daemon, mid-login.
///
/// So a dispatched control addressing a session under human control is
/// **withheld** — not failed. The distinction matters in both directions: 증보
/// 3 D3 wants the agent to observe nothing while a person types, and 증보 3's
/// resume story (D4) wants the work to carry on afterwards. A withheld row is
/// still `dispatched`, so it is delivered by the next poll after the window
/// closes, and no state had to be mutated to pause it. That is the 보류 half of
/// 「보류/거부」.
///
/// `session_id` is NULL for a spawn, so a spawn is never withheld: it names no
/// session yet, and the one it will create is not the one anybody is typing
/// into.
///
/// One exception (#3628, ADR-0198 N4): a `kill` asked for by the **session's owner
/// who is also the member host's owner** (requester = session owner = host owner)
/// is never withheld. The window is the owner's own keyboard on the owner's own
/// screen, and 「즉시 멈추기」 must not wait for the lease to lapse; an agent's
/// `kill` (a different requester) stays withheld as before (증보 3 D3).
///
/// ## ADR-0188 R0.1 (#2582) — what a remote host may be handed at all
///
/// R0 refuses, at creation and at decision time, everything an agent or a
/// colleague could once send to somebody's own machine: an agent's `input` and
/// `read`, a standing auto-approval, a colleague's approval, a shell. None of
/// that reaches a row already **dispatched** before R0 existed — and this poll is
/// exactly what would hand such a row to the first daemon that asks
/// (`momo-workd`, #2571). So on a **remote host** (`scope = 'member'`) the
/// delivery itself states the rule, whatever path wrote the row:
///
/// * `kill` is always delivered — the one control that only takes work away;
/// * every other kind is delivered only when its requester is **the host's
///   owner** (ADR-0188 D3: 「결정자·지시자 = host 소유자」). An agent can never
///   be that owner — a host is registered by a human bearer — so every
///   agent-originated `input`/`read`/`spawn` is withheld, auto-approved or
///   card-approved alike; so is a colleague's, e.g. a takeover written before
///   #1139 made resume ask whose host the target was;
/// * a **shell** spawn is never delivered, the owner's included — the same test
///   [`remote_host_refuses_tool_in_tx`] applies before a decision (one SQL
///   text for both, `shell_tool_sql`).
///
/// Since R0.1 (A′) no entry point *makes* such a row any more — the decision
/// route will not approve an agent's spawn onto a remote host, and the spawn
/// tool refuses a call that names one — so this clause is the defence in depth
/// for the rows made before that: pre-R0 dispatches, and approvals granted in
/// between.
///
/// A withheld row is **left `dispatched`**, not failed, for the reasons the
/// control-window clause above gives and one more: this is a `GET`, and a poll
/// that settled ledger rows would make their outcome depend on when a host
/// happened to ask. Expiring abandoned rows is ADR-0188 D7's TTL, an R1 entry
/// condition. The host never learns a withheld row's id, so only its owner can
/// still settle one (`acknowledge`'s human arm) — their own authority.
///
/// Workspace-scoped hosts are outside goal A and are handed exactly what they
/// were before — except, while the Claude opt-in is off (#3431, ADR-0193 D18),
/// a Claude `spawn` and an `input` to a Claude session: the Claude login on a
/// shared host may be somebody else's, so those rows are withheld (left
/// `dispatched`) from every non-member host. #7238: a Grok Build or Antigravity
/// `spawn`/`input` is withheld from every non-member host, opt-in or not (a
/// member host's rows from anyone but its owner are the R0.1 clause above).
pub async fn pending_controls_for_host_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    claude_subscription_agents_enabled: bool,
) -> Result<Vec<WorkControlRow>, T3Error> {
    // Swift writes the host predicate as a JOIN; here it is an `EXISTS` for a
    // mechanical reason — `work_control` and `work_host` share `id`,
    // `workspace_id`, `created_at` and `updated_at`, so a join would make every
    // name in `CONTROL_COLUMNS` ambiguous and force a second, alias-qualified
    // copy of that list. One column list is worth more than one join keyword;
    // the host row is reached by primary key either way, so the rows are the
    // same rows.
    let shell_commands: Vec<String> = SHELL_LAUNCH_COMMANDS
        .iter()
        .map(|command| (*command).to_string())
        .collect();
    let sql = format!(
        "SELECT {CONTROL_COLUMNS} \
           FROM work_control \
          WHERE workspace_id = $1 \
            AND target_host_id = $2 \
            AND status = '{STATUS_DISPATCHED}' \
            AND EXISTS ( \
              SELECT 1 FROM work_host h \
               WHERE h.id = work_control.target_host_id \
                 AND h.workspace_id = work_control.workspace_id \
                 AND h.revoked_at IS NULL \
                 AND (work_control.kind = '{KIND_KILL}' OR {scope_allows}) \
            ) \
            AND ( \
              (work_control.kind = '{KIND_KILL}' AND EXISTS ( \
                 SELECT 1 FROM work_host h \
                  WHERE h.id = work_control.target_host_id \
                    AND h.workspace_id = work_control.workspace_id \
                    AND h.scope = '{HOST_SCOPE_MEMBER}' \
                    AND h.owner_member_id = work_control.requester_member_id \
              ) AND EXISTS ( \
                 SELECT 1 FROM work_session s \
                  WHERE s.id = work_control.session_id \
                    AND s.workspace_id = work_control.workspace_id \
                    AND s.member_id = work_control.requester_member_id \
              )) \
              OR NOT EXISTS ( \
                SELECT 1 FROM display_control_window w \
                 WHERE w.workspace_id = work_control.workspace_id \
                   AND w.work_session_id = work_control.session_id \
                   AND w.ended_at IS NULL \
                   AND w.lease_expires_at > clock_timestamp() \
              ) \
            ) \
            AND NOT EXISTS ( \
              SELECT 1 FROM work_host h \
               WHERE h.id = work_control.target_host_id \
                 AND h.workspace_id = work_control.workspace_id \
                 AND h.scope = '{HOST_SCOPE_MEMBER}' \
                 AND work_control.kind = '{KIND_SPAWN}' AND {shell} \
            ) \
            AND ($4 OR NOT EXISTS ( \
              SELECT 1 FROM work_host h \
               WHERE h.id = work_control.target_host_id \
                 AND h.workspace_id = work_control.workspace_id \
                 AND h.scope <> '{HOST_SCOPE_MEMBER}' \
                 AND ( \
                   (work_control.kind = '{KIND_SPAWN}' AND {claude_spawn}) \
                   OR (work_control.kind = '{KIND_INPUT}' AND EXISTS ( \
                     SELECT 1 FROM work_session s \
                      WHERE s.id = work_control.session_id \
                        AND s.workspace_id = work_control.workspace_id \
                        AND {claude_session} \
                   )) \
                 ) \
            )) \
            AND NOT EXISTS ( \
              SELECT 1 FROM work_host h \
               WHERE h.id = work_control.target_host_id \
                 AND h.workspace_id = work_control.workspace_id \
                 AND h.scope <> '{HOST_SCOPE_MEMBER}' \
                 AND ( \
                   (work_control.kind = '{KIND_SPAWN}' AND {personal_spawn}) \
                   OR (work_control.kind = '{KIND_INPUT}' AND EXISTS ( \
                     SELECT 1 FROM work_session s \
                      WHERE s.id = work_control.session_id \
                        AND s.workspace_id = work_control.workspace_id \
                        AND {personal_session} \
                   )) \
                 ) \
            ) \
          ORDER BY created_at, id \
          LIMIT 100",
        scope_allows = target_host_scope_allows_sql("work_control.requester_member_id"),
        shell = shell_tool_sql(
            "work_control.workspace_id",
            "(work_control.payload->>'tool')",
            "$3"
        ),
        claude_spawn = claude_tool_sql(
            "work_control.workspace_id",
            "(work_control.payload->>'tool')",
            "$5",
            "$6"
        ),
        claude_session = claude_tool_sql("work_control.workspace_id", "s.tool", "$5", "$6"),
        personal_spawn = personal_host_only_tool_sql(
            "work_control.workspace_id",
            "(work_control.payload->>'tool')",
            "$7",
            "$6"
        ),
        personal_session =
            personal_host_only_tool_sql("work_control.workspace_id", "s.tool", "$7", "$6"),
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(host_id)
        .bind(&shell_commands)
        .bind(claude_subscription_agents_enabled)
        .bind(claude_launch_commands())
        .bind(claude_launchers())
        .bind(personal_host_only_tool_keys())
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(decode_control)
        .collect::<Result<Vec<_>, _>>()
        .map_err(Into::into)
}

/// Lock one control for a state transition (Swift `lockControl` :1173-1190).
pub async fn lock_work_control_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql = format!(
        "SELECT {CONTROL_COLUMNS} FROM work_control \
          WHERE id = $1 AND workspace_id = $2 FOR UPDATE"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

/// Bind the approval card that gates a pending spawn (Swift :746-753).
pub async fn bind_control_approval_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    message_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql = format!(
        "UPDATE work_control \
            SET approval_message_id = $3, updated_at = clock_timestamp() \
          WHERE id = $1 AND workspace_id = $2 \
        RETURNING {CONTROL_COLUMNS}"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

/// The human's verdict, applied to the control the decided approval owns
/// (Swift `applySpawnApprovalDecision` :489-533).
///
/// The `approval` join is the security property, not a convenience: a control
/// only moves when the approval being decided is **the** approval bound to it,
/// so deciding an unrelated approval cannot dispatch a spawn nobody looked at.
/// A `None` return is the caller's 409.
pub async fn apply_spawn_approval_decision_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
    control_id: Uuid,
    approved: bool,
) -> Result<Option<WorkControlRow>, T3Error> {
    // A scalar subquery rather than a `FROM approval` join, for one reason: the
    // join form makes every returned column need a `wc.` prefix, and a
    // prefixed copy of `CONTROL_COLUMNS` is a second column list that can drift
    // from the first. The predicate is identical — and it still fails closed,
    // because an approval with no `request_message_id` yields NULL and
    // `approval_message_id = NULL` is never true.
    let sql = format!(
        "UPDATE work_control \
            SET status = $4, updated_at = clock_timestamp() \
          WHERE id = $1 \
            AND workspace_id = $2 \
            AND status = '{STATUS_PENDING_APPROVAL}' \
            AND approval_message_id = ( \
                  SELECT request_message_id FROM approval \
                   WHERE id = $3 AND workspace_id = $2 \
                ) \
        RETURNING {CONTROL_COLUMNS}"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(approval_id)
        .bind(if approved {
            STATUS_APPROVED
        } else {
            STATUS_DENIED
        })
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

/// `approved` → `dispatched` (Swift `enqueueDispatch` :841-856). The caller puts
/// the `work.control.dispatched` envelope on the outbox in the same transaction.
pub async fn mark_control_dispatched_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    transition_control(
        conn,
        workspace_id,
        control_id,
        STATUS_APPROVED,
        STATUS_DISPATCHED,
    )
    .await
}

/// `approved` → `failed` for a host that was revoked between approval and
/// dispatch (Swift `failDispatchForRevokedHost` :871-910).
pub async fn fail_approved_control_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    transition_control(
        conn,
        workspace_id,
        control_id,
        STATUS_APPROVED,
        STATUS_FAILED,
    )
    .await
}

async fn transition_control(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    from: &str,
    to: &str,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql = format!(
        "UPDATE work_control \
            SET status = $4, updated_at = clock_timestamp() \
          WHERE id = $1 AND workspace_id = $2 AND status = $3 \
        RETURNING {CONTROL_COLUMNS}"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(from)
        .bind(to)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

/// `dispatched` → `acked`/`failed`, binding the session a successful spawn
/// produced (Swift `acknowledge` :318-335).
///
/// The host is done with the words of the control. If the message they came from was deleted in the
/// meantime they go now, so neither the row nor what is told about it has them
/// ([`forget_words_of_message_in_tx`]).
pub async fn settle_control_ack_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    ok: bool,
    session_id: Option<Uuid>,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql = format!(
        "UPDATE work_control \
            SET status = $3, \
                session_id = COALESCE($4, session_id), \
                updated_at = clock_timestamp() \
          WHERE id = $1 AND workspace_id = $2 AND status = '{STATUS_DISPATCHED}' \
        RETURNING {CONTROL_COLUMNS}"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(if ok { STATUS_ACKED } else { STATUS_FAILED })
        .bind(session_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(mut settled) = row.as_ref().map(decode_control).transpose()? else {
        return Ok(None);
    };
    // A statement of its own: the row is held by now, so whoever deleted the message meanwhile is seen.
    let without_words: Option<Value> = sqlx::query_scalar(&format!(
        "UPDATE work_control c SET payload = {PAYLOAD_WITHOUT_WORDS} \
           FROM message m \
          WHERE c.id = $1 AND c.workspace_id = $2 AND m.workspace_id = $2 \
            AND m.deleted_at IS NOT NULL AND {CAME_OUT_OF_M} \
        RETURNING c.payload"
    ))
    .bind(control_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(payload) = without_words {
        settled.payload = payload;
    } else if let (KIND_SPAWN, Some(session)) = (settled.kind.as_str(), settled.session_id) {
        // What took a session up again came out of no message itself, and it has the name of the work. The session is held,
        // as whoever deletes the call holds it: either they are seen here, or the room is told about this one first.
        sqlx::query("SELECT 1 FROM work_session WHERE workspace_id = $1 AND id = $2 FOR SHARE")
            .bind(workspace_id)
            .bind(session)
            .execute(&mut *conn)
            .await?;
        if crate::session_name::call_is_deleted_in_tx(conn, workspace_id, session).await? {
            settled.payload = sqlx::query_scalar(&format!(
                "UPDATE work_control c SET payload = {PAYLOAD_WITHOUT_WORDS} \
                  WHERE c.id = $1 AND c.workspace_id = $2 RETURNING c.payload"
            ))
            .bind(control_id)
            .bind(workspace_id)
            .fetch_one(&mut *conn)
            .await?;
        }
    }
    Ok(Some(settled))
}

/// Send an already-approved control to a different host — ADR-0125 D6-A's write
/// half.
///
/// The approval card offers a picker, so the human's answer can be "yes, but on
/// my laptop". Retargeting is confined to a control that is **still
/// `approved`**: a dispatched control has already been broadcast to its host,
/// and moving its target afterwards would leave one daemon acting on an
/// instruction the ledger says belongs to another.
pub async fn retarget_control_host_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    host_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql = format!(
        "UPDATE work_control \
            SET target_host_id = $3, updated_at = clock_timestamp() \
          WHERE id = $1 AND workspace_id = $2 AND status = '{STATUS_APPROVED}' \
        RETURNING {CONTROL_COLUMNS}"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(host_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

/// Bind a control to the session it produced, for the in-process spawn path.
///
/// The REST ledger binds the session at **ack** time, because the daemon is what
/// learns the session id. The `work.session.spawn` tool has no daemon in the
/// loop for this step: it creates the session itself (same domain calls the REST
/// route makes), so the binding happens at creation — which is also what Swift's
/// `resume` does when it pre-allocates the session before writing the spawn
/// control (`WorkSessionRoutes.swift:1940-1959`).
pub async fn bind_control_session_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    session_id: Uuid,
) -> Result<Option<WorkControlRow>, T3Error> {
    let sql = format!(
        "UPDATE work_control \
            SET session_id = $3, updated_at = clock_timestamp() \
          WHERE id = $1 AND workspace_id = $2 \
        RETURNING {CONTROL_COLUMNS}"
    );
    let row = sqlx::query(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(session_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_control)
        .transpose()
        .map_err(Into::into)
}

// ---------------------------------------------------------------------------
// the words of a message that was deleted (ADR-0241 D7 ④, #8175)
// ---------------------------------------------------------------------------

/// `c.payload` with a fixed word in place of the words it has. Its keys stay: `work_control_payload_ck` wants them filled,
/// and that there is a `prompt` is what tells a new task from a resume.
pub(crate) const PAYLOAD_WITHOUT_WORDS: &str = "c.payload || ( \
    SELECT COALESCE(jsonb_object_agg(k, '(deleted)'), '{}'::jsonb) FROM jsonb_object_keys(c.payload) AS k \
     WHERE k IN ('label', 'prompt', 'text'))";

/// `m` is the message that the control `c` came out of: the card that asked for it, the message its owner called from, or
/// the line an instruction was sent as (`routes::work_instructions` writes the two under one number).
const CAME_OUT_OF_M: &str = "(c.approval_message_id = m.id \
    OR c.human_spawn_origin_message_id = m.id \
    OR (c.kind = 'input' AND c.human_nonce = m.client_msg_id \
        AND c.requester_member_id = m.author_member_id AND c.channel_id = m.channel_id))";

/// Nobody acts on the words of the control `c` any more: it is settled, its card was closed without a yes, or what the owner
/// signed is out of time and the host refuses it (`check_control_window`).
pub(crate) fn words_are_spent_sql() -> String {
    format!(
        "(c.status IN ('{STATUS_DENIED}', '{STATUS_ACKED}', '{STATUS_FAILED}') \
          OR (c.status = '{STATUS_PENDING_APPROVAL}' AND NOT EXISTS ( \
                SELECT 1 FROM approval a \
                 WHERE a.workspace_id = c.workspace_id AND a.status = 'pending' \
                   AND a.request_message_id = c.approval_message_id)) \
          OR c.human_expires_at_ms + {MAX_CLOCK_SKEW_MS} \
             < floor(extract(epoch FROM clock_timestamp()) * 1000))"
    )
}

/// Take the words of a message that is being deleted out of every control that came out of it. The row stays, with its
/// status and its numbers: it says what was done, and nobody runs it twice.
///
/// Only where nobody acts on the words any more ([`words_are_spent_sql`]). **One that is still under way keeps them**,
/// because the host checks the signature over exactly these words. [`settle_control_ack_in_tx`] takes them out of that one.
/// It is locked here nevertheless, so that the two cannot pass each other by: whoever comes second sees what the first did.
pub async fn forget_words_of_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    let controls: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT c.id FROM work_control c JOIN message m ON {CAME_OUT_OF_M} \
          WHERE c.workspace_id = $1 AND m.workspace_id = $1 AND m.id = $2 \
          ORDER BY c.id \
            FOR UPDATE OF c"
    ))
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    if controls.is_empty() {
        return Ok(());
    }
    sqlx::query(&format!(
        "UPDATE work_control c SET payload = {PAYLOAD_WITHOUT_WORDS} \
          WHERE c.workspace_id = $1 AND c.id = ANY($2) AND {spent}",
        spent = words_are_spent_sql()
    ))
    .bind(workspace_id)
    .bind(&controls)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Of these messages, the ones [`forget_words_of_message_in_tx`] would take words of. Reads only.
pub async fn messages_with_words_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_ids: &[Uuid],
) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT DISTINCT m.id FROM work_control c JOIN message m ON {CAME_OUT_OF_M} \
          WHERE c.workspace_id = $1 AND m.workspace_id = $1 AND m.id = ANY($2) \
            AND c.payload <> {PAYLOAD_WITHOUT_WORDS} AND {spent}",
        spent = words_are_spent_sql()
    ))
    .bind(workspace_id)
    .bind(message_ids)
    .fetch_all(&mut *conn)
    .await?)
}

// ---------------------------------------------------------------------------
// lineage + host reads
// ---------------------------------------------------------------------------

/// The run a control claims to belong to, reduced to the fact the ledger needs:
/// **who the session will belong to**.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ControlRunBinding {
    /// `agent.owner_human_id` — the human the agent acts for, and therefore the
    /// member a spawned session is owned by and the member whose auto-approve
    /// setting applies.
    pub owner_human_id: Uuid,
}

/// Swift `requireRunBinding` (:912-957): the run must be this agent's, in this
/// channel, still open, and the agent must still be a member of the room.
pub async fn control_run_binding_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<ControlRunBinding>, T3Error> {
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT a.owner_human_id \
           FROM agent_run r \
           JOIN member m \
             ON m.id = r.agent_member_id \
            AND m.workspace_id = r.workspace_id \
            AND m.kind = 'agent' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
           JOIN agent a \
             ON a.member_id = m.id \
            AND a.workspace_id = m.workspace_id \
           JOIN membership ms \
             ON ms.workspace_id = r.workspace_id \
            AND ms.channel_id = r.channel_id \
            AND ms.member_id = r.agent_member_id \
            AND ms.left_at IS NULL \
           JOIN member owner \
             ON owner.id = a.owner_human_id \
            AND owner.workspace_id = r.workspace_id \
            AND owner.kind = 'human' \
            AND owner.status = 'active' \
            AND owner.deleted_at IS NULL \
          WHERE r.id = $3 \
            AND r.workspace_id = $1 \
            AND r.channel_id = $2 \
            AND r.agent_member_id = $4 \
            AND r.status IN ('queued','running') \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(run_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(owner.map(|owner_human_id| ControlRunBinding { owner_human_id }))
}

/// The human an agent acts for, without a run in hand.
///
/// The worker's tool path knows the agent member but not a `work_control` run
/// binding, and the session a spawn creates must still belong to the owner human
/// rather than to the agent — invariant #5 says an agent is a member, not that
/// it owns work sessions.
pub async fn agent_owner_human_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Uuid>, T3Error> {
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT a.owner_human_id \
           FROM agent a \
           JOIN member owner \
             ON owner.id = a.owner_human_id \
            AND owner.workspace_id = a.workspace_id \
            AND owner.kind = 'human' \
            AND owner.status = 'active' \
            AND owner.deleted_at IS NULL \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(owner)
}

/// Registration facts about a control's target host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetWorkHost {
    pub scope: String,
    pub owner_member_id: Uuid,
    pub host_type: String,
    pub display_name: String,
    pub online: bool,
}

/// Swift `requireTargetWorkHost` (:959-988) — the row must exist, be unrevoked,
/// and be in this workspace. Missing, revoked and cross-workspace deliberately
/// collapse to the same `None` so the answer discloses nothing.
pub async fn target_work_host_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
) -> Result<Option<TargetWorkHost>, T3Error> {
    Ok(load_target_in_tx(conn, workspace_id, host_id, None)
        .await?
        .map(|(host, _)| host))
}

/// ADR-0188 D3 (#7319). Use the same test on the locked target before any
/// write and on every queued request before the poll's LIMIT. Only internal
/// SQL expressions are interpolated. A new scope must opt in explicitly.
fn target_host_scope_allows_sql(requester: &str) -> String {
    format!(
        "(h.scope = 'workspace' OR \
          (h.scope = '{HOST_SCOPE_MEMBER}' AND h.owner_member_id = {requester}))"
    )
}

/// Returns the live host and whether it accepts work from this member.
/// Keep a missing host distinct so callers can preserve non-disclosing errors.
pub async fn work_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    member_id: Uuid,
) -> Result<Option<(TargetWorkHost, bool)>, T3Error> {
    load_target_in_tx(conn, workspace_id, host_id, Some(member_id)).await
}

async fn load_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    member_id: Option<Uuid>,
) -> Result<Option<(TargetWorkHost, bool)>, T3Error> {
    use sqlx::Row as _;
    let sql = format!(
        "SELECT scope, owner_member_id, type AS host_type, display_name, \
                {online} AS online, {scope_allows} AS scope_allows \
           FROM work_host h \
          WHERE id = $2 AND workspace_id = $1 AND revoked_at IS NULL \
          FOR SHARE",
        online = momo_wire::work_host_online_sql("h"),
        scope_allows = target_host_scope_allows_sql("$3"),
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(host_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Ok(None) };
    let host = TargetWorkHost {
        scope: row.try_get("scope")?,
        owner_member_id: row.try_get("owner_member_id")?,
        host_type: row.try_get("host_type")?,
        display_name: row.try_get("display_name")?,
        online: row.try_get("online")?,
    };
    let allowed = row
        .try_get::<Option<bool>, _>("scope_allows")?
        .unwrap_or(false);
    Ok(Some((host, allowed)))
}

/// Swift `validateTargetHostScope` (:990-1005): a workspace-scoped host serves
/// everyone; a member-scoped host serves only its owner.
pub fn target_host_scope_allows(host: &TargetWorkHost, session_owner_member_id: Uuid) -> bool {
    match host.scope.as_str() {
        "workspace" => true,
        "member" => host.owner_member_id == session_owner_member_id,
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// ADR-0188 R0 — the remote host, defended before remote work opens
// ---------------------------------------------------------------------------
//
// ADR-0188 §1 defines the word: 「원격 host = `scope='member'`인 모든 host」.
// A member-scoped host is somebody's own machine, and once a phone can reach
// it, every path below is a path onto that person's laptop. R0 closes the three
// holes §1.3 measured in today's code before any remote surface opens:
//
// * an **agent bearer** may address a remote host with `kill` only
//   ([`agent_control_allowed`]) — ADR-0114 D4·D5 no longer apply there;
// * a standing **auto-approval** never covers a remote host
//   ([`spawn_is_auto_approved_in_tx`] joins the host and refuses the scope);
// * a remote host never spawns a **shell** ([`remote_host_refuses_tool_in_tx`]).
//
// The fourth R0 rule — only the host's owner decides work headed to it — is a
// property of the decision route, which reads [`remote_host_owner_in_tx`].
//
// R0.1 (#2582) closes the two ways round those rules the R0 security review
// found: a row **dispatched before R0** is not delivered to a remote host
// unless R0 would have let it through ([`pending_controls_for_host_in_tx`]), and
// the scope itself is no longer the registrant's free choice
// ([`REFUSAL_WORKSPACE_HOST_ADMIN_REQUIRED`],
// [`REFUSAL_APP_HOST_MEMBER_SCOPE_REQUIRED`], enforced by the register route).
//
// R0.1 (A′) then enforces 「에이전트 컨트롤은 kill만」 where such a row would be
// **made**, so the ledger never holds a dispatched agent spawn the poll would
// only withhold: the decision route refuses to approve an agent's spawn onto a
// remote host ([`REFUSAL_MEMBER_HOST_AGENT_CONTROL`]), the spawn tool refuses a
// call that names one ([`REFUSAL_REMOTE_HOST_KILL_ONLY`]), and the executor
// re-checks both. The poll's clause stays, as the defence for rows made before.
//
// Workspace-scoped hosts are outside goal A (ADR-0188 D3) and keep every rule
// they had.

/// `work_host.scope` of a **remote host** in ADR-0188's sense.
pub const HOST_SCOPE_MEMBER: &str = "member";

/// The profile key migration 029 seeds for a bare shell (`sh`).
pub const TOOL_SHELL: &str = "shell";

/// Launch commands that make a profile a shell whatever its key says.
///
/// ADR-0188 §1.3 names the hole as the *profile* — 029 seeds `shell` →
/// `{"command":"sh"}` — so the refusal reads the profile's command as well as
/// its key: renaming the key must not be a way round it. The command is a bare
/// name by construction (`work_tool_profile_launch_template_ck` allows
/// `^[a-z0-9][a-z0-9._-]{0,63}$`, no path), so an exact match is the whole
/// comparison.
pub const SHELL_LAUNCH_COMMANDS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "dash",
    "ksh",
    "mksh",
    "ash",
    "fish",
    "csh",
    "tcsh",
    "nu",
    "pwsh",
    "powershell",
    "cmd",
];

/// The R0 refusals' wire codes (`error.code`, or a decision receipt's
/// `status`). One vocabulary for every surface that answers them — the REST
/// ledger, the decision route, resume, the spawn tool — so a client writes one
/// branch per refusal rather than one per route.
///
/// An agent bearer addressed `input`/`read`/`spawn` to a remote host.
pub const REFUSAL_REMOTE_HOST_KILL_ONLY: &str = "remote_host_kill_only";

/// ADR-0190 D4 (#2793): the machine code for a control aimed at a shared local
/// session (`work_session.origin = 'local_pty'`). 403 on every route; the
/// `work_control_refuse_local_session` trigger (113) is the same refusal for
/// callers that never reach a route.
pub const REFUSAL_LOCAL_SESSION_NO_CONTROL: &str = "local_session_no_control";

/// Is this session a shared local pane? `false` for a missing session (the
/// caller's own not-found answer stays what it was).
pub async fn session_is_local_pty_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<bool, T3Error> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM work_session \
          WHERE id = $2 AND workspace_id = $1 AND origin = 'local_pty'",
    )
    .bind(workspace_id)
    .bind(session_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}
/// A shell was asked of a remote host.
pub const REFUSAL_REMOTE_HOST_SHELL: &str = "remote_host_shell_refused";
/// Somebody other than the remote host's owner requested or decided work there.
pub const REFUSAL_REMOTE_HOST_OWNER_REQUIRED: &str = "remote_host_owner_required";
/// ADR-0188 R0.1 (#2582) — a member who is not a workspace admin asked to
/// register a workspace-scoped host. Every refusal above keys on
/// `scope = 'member'`, so letting anybody call their own laptop a team box would
/// be a registration option that switches R0 off.
pub const REFUSAL_WORKSPACE_HOST_ADMIN_REQUIRED: &str = "workspace_host_admin_required";
/// ADR-0188 R0.1 (#2582) — an `app` host (the desktop app on somebody's own
/// machine, tier `local`) asked to be registered workspace-scoped. It is a
/// remote host whatever scope it names, so it registers `member` or not at all.
pub const REFUSAL_APP_HOST_MEMBER_SCOPE_REQUIRED: &str = "app_host_member_scope_required";
/// ADR-0188 R0.1 (A′, #2582) — an **approval** would send an agent's non-`kill`
/// control to a remote host: a person approving an agent's spawn card onto a
/// member-scoped host, or the executor about to run such an approved spawn.
///
/// The request-side twin is [`REFUSAL_REMOTE_HOST_KILL_ONLY`] — the agent
/// *asked* for it (the REST ledger, or `work.session.spawn` naming the host).
/// Two words because two different acts are refused, and the reader of each is
/// different: this one is answered to whoever decided, that one to the agent.
pub const REFUSAL_MEMBER_HOST_AGENT_CONTROL: &str = "member_host_agent_control_refused";

/// ADR-0188 D3 — 「에이전트 컨트롤은 kill만(불변식)」: may an **agent bearer**
/// address a control of this kind to a host of this scope?
///
/// `kill` is the one kind that can only ever take work *away* from a machine.
/// `input` and `read` were unapproved by ADR-0114 D4 because a human had once
/// approved the lineage; on a remote host that is no longer enough — a
/// keyboard and a screen on somebody's laptop are the owner's to open, not a
/// standing grant to whatever the agent is told next. `spawn` is refused too:
/// on a remote host new work comes from the owner (R2's DM → spawn), not from
/// an agent's own request.
pub fn agent_control_allowed(host_scope: &str, kind: &str) -> bool {
    host_scope != HOST_SCOPE_MEMBER || kind == KIND_KILL
}

/// Is this member an agent (`member.kind = 'agent'`)?
///
/// ADR-0188 R0.1 (A′) asks it of whoever **originated** a control before an
/// approval may send it to a remote host — an approval's `requested_by`, which
/// is the requesting agent on both spawn producers (the REST ledger's card and
/// the `work.session.spawn` tool's). Soft-deleted members keep their kind, so a
/// departed agent's request is still an agent's.
pub async fn member_is_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, T3Error> {
    let agent: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
                  SELECT 1 FROM member \
                   WHERE id = $2 AND workspace_id = $1 AND kind = 'agent' \
                )",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(agent)
}

/// The owner a decision about work headed to this host must come from — or
/// `None` when the host is not a remote host (or does not exist here), in
/// which case ADR-0188 D3 has nothing to say about who decides.
///
/// Revocation is deliberately not a filter: a revoked member host is still
/// that member's, and the eligibility checks that refuse to *dispatch* to it
/// are the decision route's own.
pub async fn remote_host_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
) -> Result<Option<Uuid>, T3Error> {
    Ok(remote_host_owners_in_tx(conn, workspace_id, &[host_id])
        .await?
        .remove(&host_id))
}

/// [`remote_host_owner_in_tx`] of every host a read is about, in one statement. A host the
/// single form answers `None` for has no entry.
pub async fn remote_host_owners_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_ids: &[Uuid],
) -> Result<HashMap<Uuid, Uuid>, T3Error> {
    if host_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let owners: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, owner_member_id FROM work_host \
          WHERE id = ANY($2) AND workspace_id = $1 AND scope = $3",
    )
    .bind(workspace_id)
    .bind(host_ids)
    .bind(HOST_SCOPE_MEMBER)
    .fetch_all(&mut *conn)
    .await?;
    Ok(owners.into_iter().collect())
}

/// ADR-0188 D6 (R0) — 「원격 `shell`은 거부한다」: does this host refuse to
/// spawn this tool?
///
/// `true` only for a **remote** host and a **shell** — the seeded `shell`
/// key, or any profile whose launch command is one of
/// [`SHELL_LAUNCH_COMMANDS`]. A workspace-scoped host answers `false` and keeps
/// whatever its profiles say (goal A leaves it alone). R1's `momo-workd` stops
/// reading the server's `launch_template` at all (D6: the host's own allowlist
/// decides); until it lands, this is the server's half.
pub async fn remote_host_refuses_tool_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    tool: &str,
) -> Result<bool, T3Error> {
    let shell_commands: Vec<String> = SHELL_LAUNCH_COMMANDS
        .iter()
        .map(|command| (*command).to_string())
        .collect();
    let sql = format!(
        "SELECT EXISTS ( \
                  SELECT 1 FROM work_host \
                   WHERE id = $2 AND workspace_id = $1 AND scope = $4 \
                ) \
            AND {shell}",
        shell = shell_tool_sql("$1", "$3", "$5"),
    );
    let refused: bool = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(host_id)
        .bind(tool)
        .bind(HOST_SCOPE_MEMBER)
        .bind(&shell_commands)
        .fetch_one(&mut *conn)
        .await?;
    Ok(refused)
}

/// #3431 (ADR-0193 D18, owner 결재 2026-10-03): the profile key migration 029
/// seeds for Claude Code.
pub const TOOL_CLAUDE: &str = "claude";

/// Launch commands that make a profile Claude Code whatever its key says —
/// the same reasoning as [`SHELL_LAUNCH_COMMANDS`]: renaming the key must not
/// be a way round the pause. `claude` is the CLI and `claude-agent-acp` is the
/// ACP adapter `momo-workd` launches.
pub const CLAUDE_LAUNCH_COMMANDS: &[&str] = &[
    "claude",
    "claude-agent-acp",
    "claude-code-acp",
    "claude-code",
];

/// Launchers that run another program named in `arguments` (`npx
/// @agentclientprotocol/claude-agent-acp`, `env claude`, `node
/// .../claude.js`, `sh -c "claude ..."`). A profile whose command is one of
/// these **and** whose arguments mention `claude` anywhere (case-insensitive;
/// a path basename is a substring, so it is covered) is Claude Code. Fail
/// closed: a false positive costs a refusal with a clear message, a false
/// negative drives somebody's subscription.
pub const CLAUDE_LAUNCHERS: &[&str] = &[
    "npx", "bunx", "pnpm", "pnpx", "npm", "yarn", "node", "bun", "deno", "env", "uvx", "pipx",
    "python", "python3", "sh", "bash", "zsh", "dash", "ksh", "fish", "nohup", "exec", "xargs",
    "sudo", "time",
];

/// The wire code a shared (workspace-scoped or cloud) work host answers when
/// its Claude tool is asked for while `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED`
/// is off. **Deliberately the same word** as the agent-run, mention, DM and
/// `brainUnavailableReason` surfaces (ADR-0193 D17·D18): a client writes one
/// branch for 「Claude 구독 대행은 쉬는 중」.
pub const REFUSAL_CLAUDE_SUBSCRIPTION_PAUSED: &str = "claude_subscription_agent_paused";

/// The sentence every shared-host refusal carries (해요체, place names in
/// 「」). One text for the REST ledger, the decision route, resume and the
/// spawn tool, so a person hears the same thing wherever they were refused.
pub const CLAUDE_SHARED_HOST_PAUSED_MESSAGE: &str = "작업 공간 공용 컴퓨터에서는 Claude 구독으로 \
    작업을 시작할 수 없어요. 그 컴퓨터에 로그인된 Claude 계정이 다른 사람 것일 수 있어서, \
    Anthropic 확인이 끝날 때까지 쉬고 있어요. 내 컴퓨터에서 직접 쓰거나 「AI 화면」에서 \
    다른 방법을 확인해 주세요.";

/// The SQL test for 「`tool` is Claude Code in `workspace`」: the seeded
/// [`TOOL_CLAUDE`] key, or a profile whose launch command is one of
/// [`CLAUDE_LAUNCH_COMMANDS`] (bound by the caller as a `text[]`). Same shape
/// as [`shell_tool_sql`]; every profile counts, enabled or not.
fn claude_tool_sql(workspace: &str, tool: &str, commands: &str, launchers: &str) -> String {
    format!(
        "({tool} = ANY({commands}) \
          OR EXISTS ( \
               SELECT 1 FROM work_tool_profile p \
                WHERE p.workspace_id = {workspace} \
                  AND p.tool_key = {tool} \
                  AND ( \
                    p.launch_template->>'command' = ANY({commands}) \
                    OR ( \
                      p.launch_template->>'command' = ANY({launchers}) \
                      AND EXISTS ( \
                        SELECT 1 FROM jsonb_array_elements_text(p.launch_template->'arguments') a(value) \
                         WHERE a.value ~* 'claude' \
                      ) \
                    ) \
                  ) \
             ))"
    )
}

fn claude_launchers() -> Vec<String> {
    CLAUDE_LAUNCHERS
        .iter()
        .map(|command| (*command).to_string())
        .collect()
}

fn claude_launch_commands() -> Vec<String> {
    CLAUDE_LAUNCH_COMMANDS
        .iter()
        .map(|command| (*command).to_string())
        .collect()
}

/// #3570 (T5): is `tool` Claude Code in this workspace — the seeded key or a
/// profile whose launch command is one (the same test the shared-host pause
/// uses, so a renamed key cannot dodge a personal agent's harness check).
pub async fn tool_is_claude_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    tool: &str,
) -> Result<bool, T3Error> {
    let sql = format!(
        "SELECT {claude}",
        claude = claude_tool_sql("$1", "$2", "$3", "$4"),
    );
    let claude: bool = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(tool)
        .bind(claude_launch_commands())
        .bind(claude_launchers())
        .fetch_one(&mut *conn)
        .await?;
    Ok(claude)
}

/// #3431 — is `tool` Claude Code **and** `host_id` a shared host (any scope but
/// `member`: the admin-registered workspace host and every cloud host)?
///
/// The caller applies it only while the Claude opt-in is off. The server cannot
/// see whose Claude login is on a shared machine — a workspace host has an
/// admin registrant, not a login owner, and a cloud host is provisioned for the
/// workspace — and any channel member may approve work headed there (the
/// ADR-0188 owner-only rule is `scope = 'member'`). So there is no requester
/// that is *provably* the login's owner, and the answer is refusal outright.
/// A member-scoped host (somebody's own machine, owner-signed, owner-approved)
/// is never matched: that is the 「본인 사용이라 허용」 path.
pub async fn shared_host_refuses_claude_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    tool: &str,
) -> Result<bool, T3Error> {
    let sql = format!(
        "SELECT EXISTS ( \
                  SELECT 1 FROM work_host \
                   WHERE id = $2 AND workspace_id = $1 AND scope <> $4 \
                ) \
            AND {claude}",
        claude = claude_tool_sql("$1", "$3", "$5", "$6"),
    );
    let refused: bool = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(host_id)
        .bind(tool)
        .bind(HOST_SCOPE_MEMBER)
        .bind(claude_launch_commands())
        .bind(claude_launchers())
        .fetch_one(&mut *conn)
        .await?;
    Ok(refused)
}

/// #3460 — the same shared-host Claude test as [`shared_host_refuses_claude_in_tx`],
/// asked about a **session that is already open** (display / PTY attach as
/// `controller`): the session's own `tool` is read from `work_session` and the
/// host is the one the session runs on. `false` for a missing session, a
/// member-scoped host and any non-Claude tool.
pub async fn shared_host_refuses_claude_session_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
    host_id: Uuid,
) -> Result<bool, T3Error> {
    let Some(tool) = work_session_tool_in_tx(&mut *conn, workspace_id, session_id).await? else {
        return Ok(false);
    };
    shared_host_refuses_claude_in_tx(conn, workspace_id, host_id, &tool).await
}

/// #7238 (ADR-0188 §8.14 X4) — the wire code a shared (workspace-scoped or
/// cloud) work host — or somebody else's member host — answers when Grok Build
/// or Antigravity is asked for. Those two tools run only on their owner's own
/// member host, so this refusal does not read
/// `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED` — it always holds.
pub const REFUSAL_PERSONAL_HOST_ONLY_TOOL: &str = "personal_host_only_tool";

/// The sentence every [`REFUSAL_PERSONAL_HOST_ONLY_TOOL`] carries (해요체).
pub const PERSONAL_HOST_ONLY_TOOL_MESSAGE: &str =
    "Grok Build와 Antigravity는 이 컴퓨터에서 열 수 없어요. 그 컴퓨터에 로그인된 계정이 \
    누구 것인지 확인할 수 없어서, 주인 본인의 맥에서만 열 수 있어요.";

/// Profile keys migration 241 seeds for the two tools.
pub const PERSONAL_HOST_ONLY_TOOL_KEYS: &[&str] = &["grok", "antigravity"];

/// The SQL test for 「`tool` is Grok Build or Antigravity in `workspace`」: a
/// seeded key ([`PERSONAL_HOST_ONLY_TOOL_KEYS`], bound as `keys`), a profile
/// whose launch command (or its path's last part) is `grok` · `agy` ·
/// `antigravity`, or a launcher ([`CLAUDE_LAUNCHERS`], bound as `launchers`)
/// whose arguments mention one. Fail closed, every profile counts, enabled or
/// not — the same reasoning as [`claude_tool_sql`].
fn personal_host_only_tool_sql(workspace: &str, tool: &str, keys: &str, launchers: &str) -> String {
    format!(
        "({tool} = ANY({keys}) \
          OR EXISTS ( \
               SELECT 1 FROM work_tool_profile p \
                WHERE p.workspace_id = {workspace} \
                  AND p.tool_key = {tool} \
                  AND ( \
                    p.launch_template->>'command' ~* '(^|/)(grok|agy|antigravity)$' \
                    OR ( \
                      p.launch_template->>'command' = ANY({launchers}) \
                      AND EXISTS ( \
                        SELECT 1 FROM jsonb_array_elements_text(p.launch_template->'arguments') a(value) \
                         WHERE a.value ~* '(grok|agy|antigravity)' \
                      ) \
                    ) \
                  ) \
             ))"
    )
}

fn personal_host_only_tool_keys() -> Vec<String> {
    PERSONAL_HOST_ONLY_TOOL_KEYS
        .iter()
        .map(|key| (*key).to_string())
        .collect()
}

/// #7238 (ADR-0188 §8.14 X4) — is `tool` Grok Build or Antigravity **and**
/// `host_id` not `requester`'s own machine: a shared host (any scope but
/// `member`), or a member host somebody else owns. Unlike
/// [`shared_host_refuses_claude_in_tx`] every caller applies it whatever the
/// Claude opt-in says.
pub async fn host_refuses_personal_tool_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    requester_member_id: Uuid,
    tool: &str,
) -> Result<bool, T3Error> {
    let sql = format!(
        "SELECT EXISTS ( \
                  SELECT 1 FROM work_host \
                   WHERE id = $2 AND workspace_id = $1 \
                     AND (scope <> $4 OR owner_member_id IS DISTINCT FROM $7) \
                ) \
            AND {personal}",
        personal = personal_host_only_tool_sql("$1", "$3", "$5", "$6"),
    );
    let refused: bool = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(host_id)
        .bind(tool)
        .bind(HOST_SCOPE_MEMBER)
        .bind(personal_host_only_tool_keys())
        .bind(claude_launchers())
        .bind(requester_member_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(refused)
}

/// The tool a work session runs, for a control that names the session rather
/// than the tool (`input`).
pub async fn work_session_tool_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<Option<String>, T3Error> {
    let tool: Option<String> =
        sqlx::query_scalar("SELECT tool FROM work_session WHERE id = $1 AND workspace_id = $2")
            .bind(session_id)
            .bind(workspace_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(tool)
}

/// The SQL test for 「`tool` is a shell in `workspace`」: the seeded
/// [`TOOL_SHELL`] key, or a profile whose launch command is one of
/// [`SHELL_LAUNCH_COMMANDS`] (bound by the caller as the `text[]` parameter
/// `commands`). Each argument is an SQL expression spliced in as written.
///
/// One text for both readers — [`remote_host_refuses_tool_in_tx`], which
/// refuses a shell before anyone can approve it onto a remote host, and
/// [`pending_controls_for_host_in_tx`], which withholds one dispatched before
/// that refusal existed — so the decision and the delivery cannot come to
/// disagree about what a shell is. Every profile counts, enabled or not: a
/// disabled shell is still a shell.
fn shell_tool_sql(workspace: &str, tool: &str, commands: &str) -> String {
    format!(
        "({tool} = '{TOOL_SHELL}' \
          OR EXISTS ( \
               SELECT 1 FROM work_tool_profile p \
                WHERE p.workspace_id = {workspace} \
                  AND p.tool_key = {tool} \
                  AND p.launch_template->>'command' = ANY({commands}) \
             ))"
    )
}

// ---------------------------------------------------------------------------
// resume target (#1139) — Swift `WorkSessionRoutes.requireResumeTarget`
// ---------------------------------------------------------------------------

/// Why an orphaned lineage may not be taken over onto this host.
///
/// Every variant is a **refusal of the target**, which is why they live together
/// rather than as four booleans a caller could forget to read. The status each
/// one answers with belongs to the route (see `routes::work_sessions::resume`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeTargetRejection {
    /// No such host in this workspace, or its registration was revoked. Missing,
    /// revoked and cross-workspace collapse into one non-disclosing answer, the
    /// same way [`target_work_host_in_tx`] collapses them.
    HostUnavailable,
    /// A member-scoped host belonging to somebody else.
    OtherMemberHost,
    /// `work_tier_policy.mode = 'auto'` with `auto_target = 'cloud'`, and this
    /// host is not a cloud host.
    AutoPolicyRequiresCloud,
    /// `mode = 'auto'` naming one specific host, and this is not that host.
    OutsideAutoPolicy,
    /// The target is the host the source session died on.
    SameAsSourceHost,
}

/// Swift `requireResumeTarget` (:2518-2555) plus the `target != source`
/// comparison Swift never made — the four checks that were missing from the Rust
/// port entirely (#1139), which is why the client core's `takeoverTargets`
/// filter was until now the only place the question was asked at all.
///
/// It is asked **inside the resume transaction**, after the source session is
/// locked and before the first write, because every input can change underneath
/// a card that was drawn minutes ago: a host is revoked, a policy is narrowed,
/// an owner leaves. A client-side filter cannot fail closed here; this can.
///
/// ## Why `target != source` is here even though Swift has no such line
///
/// The core has excluded the dead source host from the offered targets since it
/// was written (`workSessionResumeTargets`, `workSessionModel.ts:679`), so the
/// only caller that can reach this case is one that bypassed the picker. Letting
/// it through would settle the source's ledger as `orphaned` and immediately
/// re-open a successor on the same host that just lost the session — a
/// transition that reads as a handoff in the audit trail and is not one. The
/// server refusing it is what makes the client's filter a convenience rather
/// than the load-bearing check.
pub async fn resume_target_rejection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    target_host_id: Uuid,
    source_host_id: Uuid,
    policy_mode: &str,
    policy_auto_target: Option<&str>,
) -> Result<Option<ResumeTargetRejection>, T3Error> {
    let Some((host, allowed)) =
        work_target_in_tx(conn, workspace_id, target_host_id, member_id).await?
    else {
        return Ok(Some(ResumeTargetRejection::HostUnavailable));
    };
    if !allowed {
        return Ok(Some(ResumeTargetRejection::OtherMemberHost));
    }
    if policy_mode == "auto" {
        if let Some(auto_target) = policy_auto_target {
            if auto_target == "cloud" {
                if host_tier(&host.host_type) != "cloud" {
                    return Ok(Some(ResumeTargetRejection::AutoPolicyRequiresCloud));
                }
            } else if Uuid::parse_str(auto_target) != Ok(target_host_id) {
                return Ok(Some(ResumeTargetRejection::OutsideAutoPolicy));
            }
        }
    }
    if target_host_id == source_host_id {
        return Ok(Some(ResumeTargetRejection::SameAsSourceHost));
    }
    Ok(None)
}

/// Is the host still registered and unrevoked? (Swift `enqueueDispatch`'s
/// `FOR SHARE` liveness probe, :821-839.)
pub async fn work_host_is_active_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
) -> Result<bool, T3Error> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM work_host \
          WHERE id = $2 AND workspace_id = $1 AND revoked_at IS NULL \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(host_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// The registered owner of an unrevoked host (Swift `activeHostOwner`
/// :1007-1025) — who may acknowledge its controls.
///
/// The permission decision route uses this as its decider rule (ADR-0188 D3).
/// `work_board`'s waiting flag (#5639) repeats this predicate inline in its SQL
/// (`h.workspace_id`, `h.id`, `h.revoked_at IS NULL`, `h.owner_member_id`):
/// change both together. `work_board_conformance_pg` b23 fails if they drift.
pub async fn active_host_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
) -> Result<Option<Uuid>, T3Error> {
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT owner_member_id FROM work_host \
          WHERE id = $2 AND workspace_id = $1 AND revoked_at IS NULL \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(host_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(owner)
}

/// Swift `requireSessionControlLineage` (:1027-1064): an `input`/`read`/`kill`
/// may only address a session whose **own** spawn control this requester got
/// acked on this host. Returns the session status so the caller can demand
/// `running` for input/kill.
pub async fn session_control_lineage_status_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    session_id: Uuid,
    target_host_id: Uuid,
    requester_member_id: Uuid,
) -> Result<Option<String>, T3Error> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT ws.status \
           FROM work_session ws \
           JOIN work_control root \
             ON root.workspace_id = ws.workspace_id \
            AND root.channel_id = ws.channel_id \
            AND root.session_id = ws.id \
            AND root.kind = 'spawn' \
            AND root.status = 'acked' \
          WHERE ws.id = $3 \
            AND ws.workspace_id = $1 \
            AND ws.channel_id = $2 \
            AND ws.host_id = $4 \
            AND root.target_host_id = $4 \
            AND root.requester_member_id = $5 \
          ORDER BY root.created_at ASC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(session_id)
    .bind(target_host_id)
    .bind(requester_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(status)
}

/// Swift `requireSpawnAckSession` (:1066-1107): a successful spawn ack must bind
/// a **running** session on the same channel and host, owned by the requesting
/// agent's human owner (or, for a human-requested resume or a signed new-work
/// spawn, by the requester).
pub async fn spawn_ack_session_matches_in_tx(
    conn: &mut PgConnection,
    control: &WorkControlRow,
    session_id: Uuid,
) -> Result<bool, T3Error> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 \
           FROM work_session ws \
           JOIN member requester \
             ON requester.id = $5 \
            AND requester.workspace_id = ws.workspace_id \
            AND requester.kind IN ('agent', 'human') \
            AND requester.status = 'active' \
            AND requester.deleted_at IS NULL \
           LEFT JOIN agent a \
             ON a.member_id = requester.id \
            AND a.workspace_id = requester.workspace_id \
          WHERE ws.id = $3 \
            AND ws.workspace_id = $1 \
            AND ws.channel_id = $2 \
            AND ws.host_id = $4 \
            AND ws.status = 'running' \
            AND ($6::uuid IS NULL OR ws.id = $6::uuid) \
            AND ( \
              (requester.kind = 'agent' AND ws.member_id = a.owner_human_id) \
              OR ( \
                requester.kind = 'human' \
                AND ws.member_id = requester.id \
                AND (ws.resumed_from_session_id IS NOT NULL OR $7::boolean) \
              ) \
            ) \
          LIMIT 1",
    )
    .bind(control.workspace_id)
    .bind(control.channel_id)
    .bind(session_id)
    .bind(control.target_host_id)
    .bind(control.requester_member_id)
    .bind(control.session_id)
    // #3570: the owner's signed new-work spawn creates its session fresh (not
    // a resume); the marker is the control's own prompt and signature.
    .bind(control.human.is_some() && control.payload.get("prompt").is_some())
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// Swift `requireDispatchedSpawnControl` (`WorkSessionRoutes.swift:2557-2605`).
///
/// A signed work host may create only the session a dispatched spawn control
/// already describes: same channel, same host, same tool/label, still unbound
/// (`session_id IS NULL`). The session owner is the requesting agent's human
/// owner — never a host-supplied identity. `None` is Swift's 409
/// (`spawn control is not dispatchable by this host`).
///
/// **`None` as well once the message behind the control is deleted**: what was asked for and has not started does not start
/// any more (ADR-0241 D7 ④, #8175). The host answers that it did not run, and the ledger loses the words.
pub async fn dispatched_spawn_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    channel_id: Uuid,
    host_id: Uuid,
    tool: &str,
    label: &str,
) -> Result<Option<Uuid>, T3Error> {
    let owner = spawn_owner_in_tx(
        conn,
        workspace_id,
        control_id,
        channel_id,
        host_id,
        tool,
        label,
    )
    .await?;
    // A statement of its own: the row is held by now, so whoever deleted the message meanwhile is seen.
    if owner.is_some()
        && message_of_control_is_deleted_in_tx(conn, workspace_id, control_id).await?
    {
        return Ok(None);
    }
    Ok(owner)
}

/// Is the message that this control came out of deleted? The caller holds the row of the control.
pub async fn message_of_control_is_deleted_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 FROM work_control c JOIN message m ON {CAME_OUT_OF_M} \
          WHERE c.id = $1 AND c.workspace_id = $2 AND m.workspace_id = $2 AND m.deleted_at IS NOT NULL)"
    ))
    .bind(control_id)
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?)
}

async fn spawn_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    channel_id: Uuid,
    host_id: Uuid,
    tool: &str,
    label: &str,
) -> Result<Option<Uuid>, T3Error> {
    // An old agent dispatch can name the host owner's own agent. Check the
    // actual requester, as the poll does, before resolving its human owner.
    let sql = format!(
        "SELECT a.owner_human_id \
           FROM work_control wc \
           JOIN work_host h \
             ON h.workspace_id = wc.workspace_id AND h.id = wc.target_host_id \
            AND {scope_allows} \
           JOIN member requester \
             ON requester.id = wc.requester_member_id \
            AND requester.workspace_id = wc.workspace_id \
            AND requester.kind = 'agent' \
            AND requester.status = 'active' \
            AND requester.deleted_at IS NULL \
           JOIN agent a \
             ON a.member_id = requester.id \
            AND a.workspace_id = requester.workspace_id \
           JOIN member owner \
             ON owner.id = a.owner_human_id \
            AND owner.workspace_id = wc.workspace_id \
            AND owner.kind = 'human' \
            AND owner.status = 'active' \
            AND owner.deleted_at IS NULL \
          WHERE wc.id = $1 \
            AND wc.workspace_id = $2 \
            AND wc.channel_id = $3 \
            AND wc.target_host_id = $4 \
            AND wc.kind = 'spawn' \
            AND wc.status = 'dispatched' \
            AND wc.session_id IS NULL \
            AND wc.payload->>'tool' = $5 \
            AND wc.payload->>'label' = $6 \
          FOR SHARE OF wc",
        scope_allows = target_host_scope_allows_sql("wc.requester_member_id"),
    );
    let owner: Option<Uuid> = sqlx::query_scalar(&sql)
        .bind(control_id)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(host_id)
        .bind(tool)
        .bind(label)
        .fetch_optional(&mut *conn)
        .await?;
    if owner.is_some() {
        return Ok(owner);
    }
    // #3570 (T5): the owner's own signed new-work spawn. The requester is a
    // human, not an agent, so the arm above cannot see it. The session's
    // owner is that human — and only when everything that makes the control
    // theirs holds on the rows this transaction reads: it carries their
    // device signature and a prompt (the v4 marker, migration 122), and the
    // host it is addressed to is their own live member host. Nothing a host
    // sends picks the owner.
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT requester.id \
           FROM work_control wc \
           JOIN member requester \
             ON requester.id = wc.requester_member_id \
            AND requester.workspace_id = wc.workspace_id \
            AND requester.kind = 'human' \
            AND requester.status = 'active' \
            AND requester.deleted_at IS NULL \
           JOIN work_host h \
             ON h.id = wc.target_host_id \
            AND h.workspace_id = wc.workspace_id \
            AND h.scope = 'member' \
            AND h.owner_member_id = wc.requester_member_id \
            AND h.revoked_at IS NULL \
          WHERE wc.id = $1 \
            AND wc.workspace_id = $2 \
            AND wc.channel_id = $3 \
            AND wc.target_host_id = $4 \
            AND wc.kind = 'spawn' \
            AND wc.status = 'dispatched' \
            AND wc.session_id IS NULL \
            AND wc.human_signature IS NOT NULL \
            AND wc.payload ? 'prompt' \
            AND wc.payload->>'tool' = $5 \
            AND wc.payload->>'label' = $6 \
          FOR SHARE OF wc",
    )
    .bind(control_id)
    .bind(workspace_id)
    .bind(channel_id)
    .bind(host_id)
    .bind(tool)
    .bind(label)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(owner)
}

/// Where the owner called a new task from, and as whom its session speaks
/// (ADR-0198 증보 1 「T5 확정」 6, #3592 P1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpawnCall {
    /// The personal agent (alias member) the signed statement named, **only**
    /// when that member is the session owner's own live-or-switched-off
    /// personal agent. The session's card, progress and answer are authored as
    /// it. `None`: a harness spawn (「내 도구」) or an agent that is not a
    /// personal agent, which keep speaking as the owner.
    pub persona_member_id: Option<Uuid>,
    /// The thread the owner called from (signed).
    pub thread_root_id: Option<Uuid>,
    /// The owner's own message the call came from (signed).
    pub origin_message_id: Option<Uuid>,
}

/// The signed place and persona of the **owner's own new-work spawn** that
/// `control_id` is. Everything is read from the control row the owner signed;
/// nothing a host sent picks the author, so a host cannot speak as someone's
/// alias (T5 확정 6). `None` when the control is not a signed new-work spawn of
/// `owner_member_id` (an agent-requested spawn, a resume).
///
/// The alias need not be a member of the channel (소유자는 어느 채널에서나 개인 에이전트를
/// 호출할 수 있음), so no membership is read. A switched-off alias still speaks for
/// a session the owner started before switching it off.
pub async fn spawn_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    control_id: Uuid,
    owner_member_id: Uuid,
) -> Result<Option<SpawnCall>, T3Error> {
    /// agent, thread root, origin message, and whether the agent is a personal agent.
    type CallRow = (Option<Uuid>, Option<Uuid>, Option<Uuid>, bool);
    let row: Option<CallRow> = sqlx::query_as(
        "SELECT wc.human_spawn_agent_member_id, wc.human_spawn_thread_root_id, \
                wc.human_spawn_origin_message_id, \
                EXISTS (SELECT 1 FROM agent a \
                          JOIN member m ON m.id = a.member_id AND m.workspace_id = a.workspace_id \
                         WHERE a.workspace_id = wc.workspace_id \
                           AND a.member_id = wc.human_spawn_agent_member_id \
                           AND a.owner_human_id = wc.requester_member_id \
                           AND a.invocation_scope = 'owner_only' AND a.personal_agent \
                           AND m.kind = 'agent' AND m.deleted_at IS NULL \
                           AND m.status::text <> 'deleted') AS is_personal \
           FROM work_control wc \
          WHERE wc.workspace_id = $1 AND wc.id = $2 AND wc.kind = 'spawn' \
            AND wc.requester_member_id = $3 \
            AND wc.human_signature IS NOT NULL AND wc.payload ? 'prompt'",
    )
    .bind(workspace_id)
    .bind(control_id)
    .bind(owner_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(agent, thread, origin, is_personal)| SpawnCall {
        persona_member_id: agent.filter(|_| is_personal),
        thread_root_id: thread,
        origin_message_id: origin,
    }))
}

// ---------------------------------------------------------------------------
// auto-approve (ADR-0114 D5)
// ---------------------------------------------------------------------------

/// Swift `isAutoApproved` (:1109-1133), narrowed by ADR-0188 R0.
///
/// The `work_tool_profile` join is the half that is easy to drop and expensive
/// to lose: a tool an operator has since **disabled** must not stay
/// auto-approved because a member ticked it last month. Turning the tool off has
/// to turn its automation off with it, or "disabled" means nothing.
///
/// The `work_host` join is ADR-0188 D3's 「원격 host에는 `work_auto_approve`를
/// 적용하지 않는다」: `target_host_id` is where the spawn would actually run,
/// and a **remote** (member-scoped) host answers `false` whatever the owner
/// ticked — work on somebody's own machine is decided per spawn, by them. The
/// scope is judged in SQL, on the row this transaction reads, so no caller can
/// hand in a stale answer; an unknown host is not auto-approved either.
pub async fn spawn_is_auto_approved_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_human_id: Uuid,
    tool: &str,
    target_host_id: Uuid,
) -> Result<bool, T3Error> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 \
           FROM work_auto_approve waa \
           JOIN work_tool_profile wtp \
             ON wtp.workspace_id = waa.workspace_id \
            AND wtp.tool_key = waa.tool \
            AND wtp.enabled \
           JOIN work_host h \
             ON h.id = $4 \
            AND h.workspace_id = waa.workspace_id \
            AND h.scope <> $5 \
          WHERE waa.workspace_id = $1 \
            AND waa.host_owner_member_id = $2 \
            AND waa.tool = $3 \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(owner_human_id)
    .bind(tool)
    .bind(target_host_id)
    .bind(HOST_SCOPE_MEMBER)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// Swift `listAutoApprovals` (:369-405) — the caller's own enabled tools, sorted.
pub async fn list_auto_approvals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
) -> Result<Vec<String>, T3Error> {
    let tools: Vec<String> = sqlx::query_scalar(
        "SELECT waa.tool \
           FROM work_auto_approve waa \
           JOIN work_tool_profile wtp \
             ON wtp.workspace_id = waa.workspace_id \
            AND wtp.tool_key = waa.tool \
            AND wtp.enabled \
          WHERE waa.workspace_id = $1 \
            AND waa.host_owner_member_id = $2 \
          ORDER BY waa.tool ASC",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(tools)
}

/// Turn one tool's spawn auto-approval on. `false` = the row already existed, so
/// nothing changed and the caller writes no audit row (Swift :437-459).
pub async fn enable_auto_approve_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    tool: &str,
) -> Result<bool, T3Error> {
    let changed: Option<String> = sqlx::query_scalar(
        "INSERT INTO work_auto_approve (workspace_id, host_owner_member_id, tool) \
         VALUES ($1, $2, $3) \
         ON CONFLICT DO NOTHING \
         RETURNING tool",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .bind(tool)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(changed.is_some())
}

/// Turn it off. `false` = there was nothing to remove.
pub async fn disable_auto_approve_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    tool: &str,
) -> Result<bool, T3Error> {
    let changed: Option<String> = sqlx::query_scalar(
        "DELETE FROM work_auto_approve \
          WHERE workspace_id = $1 AND host_owner_member_id = $2 AND tool = $3 \
        RETURNING tool",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .bind(tool)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(changed.is_some())
}

// ---------------------------------------------------------------------------
// ADR-0125 D6-A — the host picker's raw material
// ---------------------------------------------------------------------------

/// One row of the approval card's host picker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnHostCandidate {
    pub id: Uuid,
    pub display_name: String,
    pub host_type: String,
    pub scope: String,
    pub owner_member_id: Uuid,
    pub online: bool,
    /// `local` | `remote` | `cloud` — [`host_tier`].
    pub tier: &'static str,
    /// May a human actually choose this one right now?
    pub selectable: bool,
    /// Why not, when `selectable` is false. `None` on a selectable candidate.
    pub unavailable_reason: Option<&'static str>,
}

impl SpawnHostCandidate {
    /// The candidate as the approval payload and card props carry it.
    ///
    /// snake_case inside, like every other key in `approval.payload` and
    /// `message.props`. The DTO layer's camelCase rule governs response bodies;
    /// these two columns are jsonb whose neighbours (`tool_call`, `call_id`,
    /// `approval_reason`) are all snake_case, and mixing the two conventions in
    /// one object is how a client ends up reading `hostId` on one card and
    /// `host_id` on the next.
    pub fn to_json(&self) -> Value {
        json!({
            "host_id": self.id.to_string(),
            "display_name": self.display_name,
            "host_type": self.host_type,
            "tier": self.tier,
            "scope": self.scope,
            "online": self.online,
            "selectable": self.selectable,
            "unavailable_reason": self.unavailable_reason,
        })
    }
}

/// Every host in the workspace this session owner could be shown, judged.
///
/// The **selectable** predicate is `workSessionResumeTargets`' filter minus its
/// source-host exclusion (a spawn has no source): unrevoked, online, and
/// workspace-scoped or owned by `session_owner_member_id` — plus the ADR-0136
/// T3 reservation ([`T3_SPAWN_ENABLED`]).
///
/// Ordering is display name then id — deterministic, so the same workspace
/// always produces the same card. The **presentation** order is the client's:
/// `workSessionResumeTargets` sorts under the Korean collation
/// (`localeCompare(…, "ko")`), and asking Postgres for `COLLATE "ko-KR-x-icu"`
/// would make the card depend on whether the instance's Postgres was built with
/// ICU. What differs from the core is that unselectable hosts are **kept** and
/// labelled; see the module docs.
pub async fn spawn_host_candidates_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_owner_member_id: Uuid,
) -> Result<Vec<SpawnHostCandidate>, T3Error> {
    use sqlx::Row as _;
    let sql = format!(
        "SELECT id, display_name, type AS host_type, scope, owner_member_id, \
                revoked_at IS NOT NULL AS revoked, \
                {online} AS online \
           FROM work_host \
          WHERE workspace_id = $1 \
            AND revoked_at IS NULL \
            AND (scope = 'workspace' OR owner_member_id = $2) \
          ORDER BY display_name, id",
        online = momo_wire::work_host_online_sql("")
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(session_owner_member_id)
        .fetch_all(&mut *conn)
        .await?;

    let mut candidates = Vec::with_capacity(rows.len());
    for row in &rows {
        let host_type: String = row.try_get("host_type")?;
        let online: bool = row.try_get("online")?;
        let revoked: bool = row.try_get("revoked")?;
        let tier = host_tier(&host_type);
        let unavailable_reason = if revoked {
            Some(UNAVAILABLE_REVOKED)
        } else if tier == "cloud" && !T3_SPAWN_ENABLED {
            Some(UNAVAILABLE_T3_DISABLED)
        } else if !online {
            Some(UNAVAILABLE_OFFLINE)
        } else {
            None
        };
        candidates.push(SpawnHostCandidate {
            id: row.try_get("id")?,
            display_name: row.try_get("display_name")?,
            host_type,
            scope: row.try_get("scope")?,
            owner_member_id: row.try_get("owner_member_id")?,
            online,
            tier,
            selectable: unavailable_reason.is_none(),
            unavailable_reason,
        });
    }
    Ok(candidates)
}

/// ADR-0125 D6-A's default, both halves: **마지막 사용** when that host is still
/// offerable, otherwise **로컬 온라인 우선**, then remote, and never cloud while
/// [`T3_SPAWN_ENABLED`] is false.
///
/// The order is the ADR's and it is the whole point of migration 061: a person
/// who moved to the team VPS last week should not be handed their laptop again
/// every morning because the laptop happens to sort first by tier. The tier rule
/// stays underneath as the answer for someone who has never chosen — a new
/// member's first card cannot read a preference nobody expressed.
///
/// `last_used` is filtered through the **same candidate list the card shows**,
/// never trusted on its own: a host that was revoked, went offline, or changed
/// hands since is not a default, it is a greyed row. That filter is why this is
/// a pure function taking the already-judged candidates rather than a second
/// query — the default and the picker cannot disagree about what is offerable.
pub fn default_spawn_host(
    candidates: &[SpawnHostCandidate],
    last_used: Option<Uuid>,
) -> Option<Uuid> {
    if let Some(last_used) = last_used {
        if candidates
            .iter()
            .any(|candidate| candidate.selectable && candidate.id == last_used)
        {
            return Some(last_used);
        }
    }
    candidates
        .iter()
        .filter(|candidate| candidate.selectable)
        .min_by_key(|candidate| match candidate.tier {
            "local" => 0,
            "remote" => 1,
            _ => 2,
        })
        .map(|candidate| candidate.id)
}

/// The host this member last actually sent work to, or `None` for someone who
/// has never chosen (migration 061).
///
/// Deliberately **not** derived from `work_session`: see the migration's header.
/// The answer is one row by primary key, so the picker pays one index lookup for
/// the half of D6-A that makes the card feel like it remembers.
pub async fn last_used_spawn_host_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<Uuid>, T3Error> {
    let host_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT host_id FROM work_host_last_used \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(host_id)
}

/// Record that this member's work went to this host (migration 061).
///
/// Called from the three places a human's host choice actually takes effect —
/// the auto-approved dispatch, the approval decision's dispatch, and a resume's
/// target — and from nowhere else. In particular it is **not** called when a
/// control is merely *requested*: a spawn that sits in `pending_approval` and is
/// then denied expressed the model's preference, not the person's, and letting
/// it move the default would let an agent steer tomorrow's card by asking for a
/// host it is never allowed to use.
///
/// The write is an upsert in the caller's transaction, so a dispatch that rolls
/// back never leaves a preference behind. `used_at` moves on every call because
/// "last" is the only question this table answers.
pub async fn record_host_last_used_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    host_id: Uuid,
) -> Result<(), T3Error> {
    sqlx::query(
        "INSERT INTO work_host_last_used (workspace_id, member_id, host_id) \
              VALUES ($1, $2, $3) \
         ON CONFLICT (workspace_id, member_id) \
         DO UPDATE SET host_id = EXCLUDED.host_id, used_at = clock_timestamp()",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(host_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The `execution` object a spawn approval carries — ADR-0125 D6-A's card in
/// data form (#1114).
///
/// Built here rather than in either caller because there are **two** producers
/// of a spawn approval — the REST control ledger and the `work.session.spawn`
/// tool — and a picker whose rows are shaped differently depending on which one
/// asked is a picker the client has to special-case.
pub fn spawn_execution_object(
    tool: &str,
    label: &str,
    requested_host_id: Option<Uuid>,
    default_host_id: Option<Uuid>,
    candidates: &[SpawnHostCandidate],
) -> Value {
    json!({
        "kind": "work_session_spawn",
        "tool": tool,
        "label": label,
        "requested_host_id": requested_host_id.map(|id| id.to_string()),
        "default_host_id": default_host_id.map(|id| id.to_string()),
        "host_candidates": candidates
            .iter()
            .map(SpawnHostCandidate::to_json)
            .collect::<Vec<_>>(),
    })
}

/// Agent spawns that can run with the default unchanged, in input order.
/// A member host never accepts an agent's spawn (ADR-0188 R0.1).
pub async fn eligible_spawn_defaults_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    choices: &[(Uuid, Uuid, &str)],
    claude_enabled: bool,
) -> Result<Vec<bool>, T3Error> {
    if choices.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM work_host h \
            JOIN agent a ON a.workspace_id = h.workspace_id AND a.member_id = x.agent \
            JOIN member o ON o.workspace_id = a.workspace_id AND o.id = a.owner_human_id \
                         AND o.kind = 'human' AND o.status = 'active' AND o.deleted_at IS NULL \
           WHERE h.workspace_id = $1 AND h.id = x.host AND h.revoked_at IS NULL \
             AND h.scope = 'workspace' AND (h.type <> 'cloud' OR $5) AND {online} \
             AND NOT {personal} AND ($6 OR NOT {claude})) \
         FROM unnest($2::uuid[], $3::uuid[], $4::text[]) WITH ORDINALITY x(agent,host,tool,n) ORDER BY x.n",
        online = momo_wire::work_host_online_sql("h"),
        personal = personal_host_only_tool_sql("$1","x.tool","$7","$8"),
        claude = claude_tool_sql("$1","x.tool","$9","$8")
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(choices.iter().map(|c| c.0).collect::<Vec<_>>())
        .bind(choices.iter().map(|c| c.1).collect::<Vec<_>>())
        .bind(choices.iter().map(|c| c.2).collect::<Vec<_>>())
        .bind(T3_SPAWN_ENABLED)
        .bind(claude_enabled)
        .bind(personal_host_only_tool_keys())
        .bind(claude_launchers())
        .bind(claude_launch_commands())
        .fetch_all(conn)
        .await?)
}

/// Why one host cannot run this spawn, or `None` when it can.
/// The single-host form of [`spawn_host_candidates_in_tx`]'s predicate, and the
/// one the executor calls **inside its own transaction** — the picker's answer
/// was computed when the card was drawn and a host can be revoked, go offline,
/// or change hands in between.
pub async fn spawn_host_ineligible_reason_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    host_id: Uuid,
    session_owner_member_id: Uuid,
) -> Result<Option<&'static str>, T3Error> {
    let Some(host) = target_work_host_in_tx(conn, workspace_id, host_id).await? else {
        return Ok(Some(UNAVAILABLE_REVOKED));
    };
    if !target_host_scope_allows(&host, session_owner_member_id) {
        return Ok(Some(UNAVAILABLE_OTHER_MEMBER));
    }
    if host_tier(&host.host_type) == "cloud" && !T3_SPAWN_ENABLED {
        return Ok(Some(UNAVAILABLE_T3_DISABLED));
    }
    if !host.online {
        return Ok(Some(UNAVAILABLE_OFFLINE));
    }
    Ok(None)
}

/// The `work_control` an approval owns, or `None` when the approval is an
/// ordinary agent tool call (Swift `workControlID(from:)` :535-545).
///
/// A payload that claims `source: "work_control"` but carries no parseable id is
/// **not** treated as "no control": that shape means the binding was written
/// wrong, and answering `None` would send a spawn approval down the generic
/// resume path where nothing would ever dispatch it. The caller gets the error.
pub fn work_control_id(payload: &Value) -> Result<Option<Uuid>, &'static str> {
    if payload.get("source").and_then(Value::as_str) != Some(APPROVAL_SOURCE_WORK_CONTROL) {
        return Ok(None);
    }
    payload
        .get("work_control_id")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
        .map(Some)
        .ok_or("work control approval binding is malformed")
}

// ---------------------------------------------------------------------------
// realtime envelopes
// ---------------------------------------------------------------------------

/// The `work.control.dispatched` / `work.control.acked` envelope (Swift
/// `dispatchPayload` :615-630, `ackPayload` :632-656).
///
/// The `idempotency_key` is per **event and control**, not per control: a
/// dispatch and its ack are two facts about one row, and collapsing them onto
/// one key would make the relay stale-skip whichever arrived second — the
/// daemon would be told to start a tool and the room would never be told it did.
pub fn control_event_payload(
    cent_channel: &str,
    event_type: &str,
    control: &WorkControlRow,
    ok: Option<bool>,
    error_label: Option<&str>,
) -> Value {
    let mut body = Map::new();
    body.insert("control_id".into(), json!(control.id.to_string()));
    body.insert("channel_id".into(), json!(control.channel_id.to_string()));
    body.insert(
        "requester_member_id".into(),
        json!(control.requester_member_id.to_string()),
    );
    body.insert(
        "target_host_id".into(),
        json!(control.target_host_id.to_string()),
    );
    body.insert(
        "session_id".into(),
        match control.session_id {
            Some(id) => json!(id.to_string()),
            None => Value::Null,
        },
    );
    body.insert("kind".into(), json!(control.kind));
    // The room hears that a task started, never the owner's whole prompt
    // (#3570): the prompt is for the host that runs it. The title (`label`) and
    // the harness stay.
    let mut room_payload = control.payload.clone();
    if let Some(object) = room_payload.as_object_mut() {
        object.remove("prompt");
    }
    body.insert("payload".into(), room_payload);
    if let Some(ok) = ok {
        body.insert("ok".into(), json!(ok));
        body.insert("status".into(), json!(control.status));
    }
    if let Some(error_label) = error_label {
        body.insert("error_label".into(), json!(error_label));
    }

    json!({
        "channel": cent_channel,
        "data": {
            "type": event_type,
            "v": 1,
            "ts": control.updated_at_ms,
            "payload": Value::Object(body),
        },
        "idempotency_key": format!("{cent_channel}:{event_type}:{}", control.id),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control() -> WorkControlRow {
        WorkControlRow {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            channel_id: Uuid::from_u128(3),
            requester_member_id: Uuid::from_u128(4),
            target_host_id: Uuid::from_u128(5),
            session_id: None,
            kind: KIND_SPAWN.into(),
            payload: json!({"tool": "codex", "label": "run"}),
            status: STATUS_DISPATCHED.into(),
            approval_message_id: None,
            created_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_001_000,
            human: None,
        }
    }

    /// Dispatch and ack must not collapse onto one relay key.
    #[test]
    fn the_two_control_events_carry_different_idempotency_keys() {
        let control = control();
        let dispatched =
            control_event_payload("ch:test", "work.control.dispatched", &control, None, None);
        let acked =
            control_event_payload("ch:test", "work.control.acked", &control, Some(true), None);
        assert_ne!(dispatched["idempotency_key"], acked["idempotency_key"]);
        assert_eq!(dispatched["data"]["type"], "work.control.dispatched");
        assert_eq!(dispatched["data"]["ts"], 1_700_000_001_000i64);
        assert!(
            dispatched["data"]["payload"].get("ok").is_none(),
            "a dispatch has no outcome yet"
        );
        assert_eq!(acked["data"]["payload"]["ok"], json!(true));
        assert_eq!(acked["data"]["payload"]["status"], STATUS_DISPATCHED);

        let failed = control_event_payload(
            "ch:test",
            "work.control.acked",
            &control,
            Some(false),
            Some(UNAVAILABLE_REVOKED),
        );
        assert_eq!(
            failed["data"]["payload"]["error_label"],
            UNAVAILABLE_REVOKED
        );
    }

    /// The envelope carries the control, never anything host-local — the
    /// payload it echoes is the one `work_control_payload_ck` already closed.
    #[test]
    fn the_control_envelope_echoes_only_the_closed_payload() {
        let event =
            control_event_payload("ch:test", "work.control.dispatched", &control(), None, None);
        let body = event["data"]["payload"].as_object().expect("object");
        let mut keys: Vec<&str> = body.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "channel_id",
                "control_id",
                "kind",
                "payload",
                "requester_member_id",
                "session_id",
                "target_host_id"
            ]
        );
        assert_eq!(body["payload"], json!({"tool": "codex", "label": "run"}));
    }

    fn candidate(
        id: u128,
        name: &str,
        host_type: &str,
        online: bool,
        selectable: bool,
    ) -> SpawnHostCandidate {
        SpawnHostCandidate {
            id: Uuid::from_u128(id),
            display_name: name.to_string(),
            host_type: host_type.to_string(),
            scope: "member".into(),
            owner_member_id: Uuid::from_u128(99),
            online,
            tier: host_tier(host_type),
            selectable,
            unavailable_reason: if selectable {
                None
            } else {
                Some(UNAVAILABLE_OFFLINE)
            },
        }
    }

    /// The closed payload shape, in both directions. Reverting any arm lets a
    /// caller store a field `work_control_payload_ck` will then reject with a
    /// 500 — or worse, a field the constraint tolerates and nobody reads.
    #[test]
    fn the_payload_is_closed_per_kind() {
        let spawn = validated_payload(&json!({"tool": " Codex ", "label": "  run  "}), KIND_SPAWN)
            .expect("spawn");
        assert_eq!(spawn, json!({"tool": "codex", "label": "run"}));
        assert!(validated_payload(&json!({"tool": "codex"}), KIND_SPAWN).is_err());
        assert!(
            validated_payload(
                &json!({"tool": "codex", "label": "x", "cwd": "/etc"}),
                KIND_SPAWN
            )
            .is_err(),
            "a host-local path is exactly the field this boundary exists to refuse"
        );
        assert!(validated_payload(&json!({"tool": "codex", "label": ""}), KIND_SPAWN).is_err());

        assert_eq!(
            validated_payload(&json!({"text": "hi"}), KIND_INPUT).expect("input"),
            json!({"text": "hi"})
        );
        assert!(validated_payload(&json!({"text": ""}), KIND_INPUT).is_err());
        assert!(validated_payload(&json!({"text": "hi", "env": {}}), KIND_INPUT).is_err());

        assert_eq!(
            validated_payload(&json!({}), KIND_READ).expect("read"),
            json!({})
        );
        assert_eq!(
            validated_payload(&json!({"tail_lines": 40}), KIND_READ).expect("read"),
            json!({"tail_lines": 40})
        );
        assert!(validated_payload(&json!({"tail_lines": 0}), KIND_READ).is_err());
        assert!(validated_payload(&json!({"tail_lines": 10_000}), KIND_READ).is_err());

        assert_eq!(
            validated_payload(&json!({}), KIND_KILL).expect("kill"),
            json!({})
        );
        assert!(validated_payload(&json!({"signal": "TERM"}), KIND_KILL).is_err());
        assert!(validated_payload(&json!({}), "restart").is_err());
        assert!(validated_payload(&json!("nope"), KIND_SPAWN).is_err());
    }

    #[test]
    fn a_spawn_opens_without_a_session_and_nothing_else_does() {
        assert!(validated_session_shape(KIND_SPAWN, None).is_ok());
        assert!(validated_session_shape(KIND_SPAWN, Some(Uuid::nil())).is_err());
        assert!(validated_session_shape(KIND_INPUT, Some(Uuid::nil())).is_ok());
        assert!(validated_session_shape(KIND_KILL, None).is_err());
    }

    #[test]
    fn scope_decides_whose_host_a_control_may_address() {
        let owner = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);
        let mut host = TargetWorkHost {
            scope: "member".into(),
            owner_member_id: owner,
            host_type: "app".into(),
            display_name: "내 맥".into(),
            online: true,
        };
        assert!(target_host_scope_allows(&host, owner));
        assert!(!target_host_scope_allows(&host, other));
        host.scope = "workspace".into();
        assert!(target_host_scope_allows(&host, other));
        host.scope = "everyone".into();
        assert!(
            !target_host_scope_allows(&host, owner),
            "an unknown scope fails closed rather than defaulting to permissive"
        );
    }

    /// ADR-0125 D6-A's default, and the ADR-0136 reservation that shapes it.
    #[test]
    fn the_default_host_is_the_online_local_one_and_never_the_cloud_slot() {
        let hosts = vec![
            candidate(1, "팀 VPS", "workd", true, true),
            candidate(2, "내 맥", "app", true, true),
            candidate(3, "낡은 맥", "app", false, false),
        ];
        assert_eq!(default_spawn_host(&hosts, None), Some(Uuid::from_u128(2)));

        // Local offline → the remote host takes the default rather than a
        // disabled row.
        let hosts = vec![
            candidate(1, "팀 VPS", "workd", true, true),
            candidate(2, "내 맥", "app", false, false),
        ];
        assert_eq!(default_spawn_host(&hosts, None), Some(Uuid::from_u128(1)));

        // The T3 slot is visible and never chosen while the constant is false.
        let mut cloud = candidate(4, "momo Cloud", "cloud", true, false);
        cloud.unavailable_reason = Some(UNAVAILABLE_T3_DISABLED);
        const { assert!(!T3_SPAWN_ENABLED, "ADR-0136: T3 is off by default") };
        assert_eq!(default_spawn_host(&[cloud], None), None);
        assert_eq!(default_spawn_host(&[], None), None);
    }

    /// D6-A's second clause (migration 061): the remembered host wins over the
    /// tier order — but only while it is still a host the card would offer.
    #[test]
    fn the_last_used_host_outranks_the_tier_order_until_it_stops_being_offerable() {
        let laptop = Uuid::from_u128(2);
        let vps = Uuid::from_u128(1);
        let hosts = vec![
            candidate(1, "팀 VPS", "workd", true, true),
            candidate(2, "내 맥", "app", true, true),
        ];
        // No preference yet → tier order (the local host).
        assert_eq!(default_spawn_host(&hosts, None), Some(laptop));
        // Preference recorded → it wins, even though it sorts second by tier.
        assert_eq!(default_spawn_host(&hosts, Some(vps)), Some(vps));
        // …and stating the obvious the other way: a preference for the host the
        // tier rule would have picked anyway changes nothing.
        assert_eq!(default_spawn_host(&hosts, Some(laptop)), Some(laptop));

        // The remembered host went offline: the default falls back to the tier
        // rule rather than pre-selecting a greyed row.
        let hosts = vec![
            candidate(1, "팀 VPS", "workd", true, true),
            candidate(2, "내 맥", "app", false, false),
        ];
        assert_eq!(default_spawn_host(&hosts, Some(laptop)), Some(vps));
        // A remembered host that is not in this workspace's list at all (revoked
        // and filtered out, or someone else's) is likewise not a default.
        assert_eq!(
            default_spawn_host(&hosts, Some(Uuid::from_u128(99))),
            Some(vps)
        );
        // And a preference cannot conjure a default when nothing is selectable.
        assert_eq!(
            default_spawn_host(&[candidate(2, "내 맥", "app", false, false)], Some(laptop)),
            None
        );
    }

    #[test]
    fn the_tier_vocabulary_is_the_pickers_three_slots() {
        assert_eq!(host_tier("app"), "local");
        assert_eq!(host_tier("workd"), "remote");
        assert_eq!(host_tier("cloud"), "cloud");
        assert_eq!(host_tier("laptop"), "unknown");
    }

    /// The card is broadcast to the whole channel, so its rows carry identity
    /// and liveness — never a key, an endpoint, or a path.
    #[test]
    fn a_candidate_row_carries_no_host_local_material() {
        let json = candidate(1, "내 맥", "app", true, true).to_json();
        let mut keys: Vec<&str> = json
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "display_name",
                "host_id",
                "host_type",
                "online",
                "scope",
                "selectable",
                "tier",
                "unavailable_reason"
            ]
        );
    }

    /// The binding is either absent or well formed — never "absent because it
    /// was written wrong".
    #[test]
    fn a_malformed_work_control_binding_is_an_error_not_an_absence() {
        assert_eq!(work_control_id(&json!({})).unwrap(), None);
        assert_eq!(
            work_control_id(&json!({"source": "hermes_gateway"})).unwrap(),
            None
        );
        let id = Uuid::from_u128(9);
        assert_eq!(
            work_control_id(&json!({
                "source": APPROVAL_SOURCE_WORK_CONTROL,
                "work_control_id": id.to_string(),
            }))
            .unwrap(),
            Some(id)
        );
        assert!(work_control_id(&json!({"source": APPROVAL_SOURCE_WORK_CONTROL})).is_err());
        assert!(work_control_id(&json!({
            "source": APPROVAL_SOURCE_WORK_CONTROL,
            "work_control_id": "not-a-uuid",
        }))
        .is_err());
    }

    #[test]
    fn error_labels_are_bounded() {
        assert_eq!(validated_error_label(None).unwrap(), None);
        assert_eq!(
            validated_error_label(Some("  spawn failed ")).unwrap(),
            Some("spawn failed".to_string())
        );
        assert!(validated_error_label(Some("   ")).is_err());
        assert!(validated_error_label(Some(&"x".repeat(121))).is_err());
    }

    /// ADR-0188 D3: on a remote host an agent bearer has an off switch and
    /// nothing else; on a team host every kind keeps ADR-0114's rules.
    #[test]
    fn an_agent_reaches_a_remote_host_with_kill_only() {
        assert!(agent_control_allowed(HOST_SCOPE_MEMBER, KIND_KILL));
        for kind in [KIND_SPAWN, KIND_INPUT, KIND_READ] {
            assert!(
                !agent_control_allowed(HOST_SCOPE_MEMBER, kind),
                "{kind} must not reach a member-scoped host from an agent bearer"
            );
            assert!(
                agent_control_allowed("workspace", kind),
                "{kind} on a workspace host is outside goal A and unchanged"
            );
        }
        assert!(agent_control_allowed("workspace", KIND_KILL));
    }

    /// The shell list can only ever match a value the launch-template CHECK
    /// accepts, and it names what 029 actually seeds.
    #[test]
    fn the_shell_commands_are_bare_names_and_cover_the_seed() {
        assert!(
            SHELL_LAUNCH_COMMANDS.contains(&"sh"),
            "029 seeds shell → sh"
        );
        for command in SHELL_LAUNCH_COMMANDS {
            let mut chars = command.chars();
            let first = chars.next().expect("non-empty");
            assert!(
                (first.is_ascii_lowercase() || first.is_ascii_digit())
                    && chars.all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(c)
                    })
                    && command.len() <= 64,
                "{command} could never be a stored launch command"
            );
        }
        assert_eq!(TOOL_SHELL, "shell");
        assert!(validated_tool_key(TOOL_SHELL).is_ok());
    }

    /// The refusal codes are one vocabulary, distinct from each other and from
    /// the picker's `unavailable_reason`s.
    #[test]
    fn the_remote_host_refusal_codes_are_distinct_wire_words() {
        let codes = [
            REFUSAL_REMOTE_HOST_KILL_ONLY,
            REFUSAL_REMOTE_HOST_SHELL,
            REFUSAL_REMOTE_HOST_OWNER_REQUIRED,
            REFUSAL_WORKSPACE_HOST_ADMIN_REQUIRED,
            REFUSAL_APP_HOST_MEMBER_SCOPE_REQUIRED,
            REFUSAL_MEMBER_HOST_AGENT_CONTROL,
        ];
        for (index, code) in codes.iter().enumerate() {
            assert!(code.chars().all(|c| c.is_ascii_lowercase() || c == '_'));
            assert!(!codes[index + 1..].contains(code), "{code} is used twice");
            for reason in [
                UNAVAILABLE_T3_DISABLED,
                UNAVAILABLE_OFFLINE,
                UNAVAILABLE_OTHER_MEMBER,
                UNAVAILABLE_REVOKED,
            ] {
                assert_ne!(*code, reason);
            }
        }
    }
}
