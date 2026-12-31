//! Team memory v2 — the SQL half of the summary worker (#3162, ADR-0196 D4/D6/D10).
//!
//! `momo-agent-worker` orchestrates (when to summarise, what to ask the model);
//! everything that touches the database lives here, so the worker binary keeps its
//! "owns no SQL" rule.
//!
//! ## Two kinds of transaction, on purpose
//!
//! * **memory tx** — [`with_memory_tx`]: `BEGIN; SET LOCAL app.workspace_id = …;
//!   SET LOCAL ROLE momo_memory;`. `momo_memory` is `NOLOGIN NOBYPASSRLS` with no table
//!   grants; it may only run the `mem_*` worker functions (100/102 migrations), which
//!   write as `mem_definer`. Every `mem_*` read and write below goes through this. The
//!   connection is `momo_worker` (BYPASSRLS, kept for cross-tenant polling), but inside
//!   this tx it has taken the BYPASSRLS bit off. **No `mem_*` table is ever read by the
//!   plain `momo_worker` session** — after `SET LOCAL ROLE` even `SELECT * FROM message`
//!   fails with 42501, so this tx cannot leak content it does not need.
//! * **read tx** — a plain [`momo_db::with_tenant_tx`] as `momo_worker`: `message`
//!   / `member` / `channel_seq` reads. `momo_worker` bypasses RLS, so tenant scoping here
//!   is *explicit* (`workspace_id = $1 AND channel_id = $2` in every statement) on top of
//!   the GUC. This is the split the #3185 contract prescribes ("원문 메시지는
//!   momo_worker 본래 권한으로 읽되").
//!
//! The two are never one tx: content read, then (outside any tx) the model call, then a
//! memory tx that re-validates the evidence snapshot inside `mem_apply_digest`.

use std::future::Future;
use std::pin::Pin;

use chrono::{DateTime, Duration, NaiveDate, Utc};
use momo_db::{with_tenant_tx_prelude, DbError, PgConnection, PgPool};
use sqlx::Row;
use uuid::Uuid;

/// Bumped whenever the prompt or the digest shape changes; stored on every digest. `digest-v2`
/// (#3168): a window prompt that also returns item candidates (`{summary, items[]}`).
pub const PROMPT_VERSION: &str = "digest-v2";

/// `mem_digest.model_source` for a digest made with the team 「기본 AI」 summary row —
/// ADR-0147's vocabulary (`agent` | `instance_default`), not a new string.
pub const MODEL_SOURCE_INSTANCE_DEFAULT: &str = "instance_default";

/// The audit actions the summary worker writes (`audit_log.action`).
pub const AUDIT_SUMMARY_UNCONFIGURED: &str = "mem.summary.unconfigured";
pub const AUDIT_SUMMARY_TOKEN_CAP: &str = "mem.summary.token_cap_reached";

type Fut<'c, T> = Pin<Box<dyn Future<Output = Result<T, DbError>> + Send + 'c>>;

/// Run `body` in a memory tx (see the module header).
pub async fn with_memory_tx<T, F>(pool: &PgPool, workspace_id: Uuid, body: F) -> Result<T, DbError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> Fut<'c, T> + Send,
{
    with_memory_tx_bounded(pool, workspace_id, 5_000, 60_000, body).await
}

/// [`with_memory_tx`] with explicit `lock_timeout` / `statement_timeout` (milliseconds).
///
/// A stuck apply must not hold `FOR KEY SHARE` locks on message rows (which block a member's
/// edit) for long: bounded waits, bounded statements. A lock timeout is 55P03 and is handled
/// like "held by another worker": skip, next sweep. The serving path (#3163) uses a much
/// tighter bound because a reply waits on it.
pub async fn with_memory_tx_bounded<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    lock_timeout_ms: u32,
    statement_timeout_ms: u32,
    body: F,
) -> Result<T, DbError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> Fut<'c, T> + Send,
{
    with_tenant_tx_prelude::<T, DbError, _, _, F>(
        pool,
        workspace_id,
        |_conn| Box::pin(async { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                sqlx::query("SET LOCAL ROLE momo_memory")
                    .execute(&mut *conn)
                    .await?;
                // `SET LOCAL` takes no bind parameters; the values are integers.
                sqlx::query(&format!("SET LOCAL lock_timeout = '{lock_timeout_ms}ms'"))
                    .execute(&mut *conn)
                    .await?;
                sqlx::query(&format!(
                    "SET LOCAL statement_timeout = '{statement_timeout_ms}ms'"
                ))
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        },
        body,
    )
    .await
}

/// The SQLSTATE of a database error, if it is one.
pub fn sqlstate(error: &DbError) -> Option<String> {
    match error {
        DbError::Sqlx(sqlx::Error::Database(db)) => db.code().map(|c| c.to_string()),
        _ => None,
    }
}

/// Why `mem_apply_digest` / `mem_advance_cursor` said no, in the worker's terms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyFailure {
    /// 40001 — a piece of evidence was edited after the worker read it.
    EditedAfterRead,
    /// 23503 — a piece of evidence was deleted after the worker read it (or left the range).
    EvidenceGone,
    /// 55000 — workspace off/paused, channel excluded/paused/archived, human↔human DM.
    Switched,
    /// 55P03 — another worker holds this channel's lease.
    LeaseHeld,
    /// 55R01 — the evidence predates a memory reset (#3212). Re-reading cannot help: skip, never retry.
    Reset,
    Other,
}

impl ApplyFailure {
    pub fn classify(error: &DbError) -> ApplyFailure {
        match sqlstate(error).as_deref() {
            Some("40001") => ApplyFailure::EditedAfterRead,
            Some("23503") => ApplyFailure::EvidenceGone,
            Some("55000") => ApplyFailure::Switched,
            Some("55P03") => ApplyFailure::LeaseHeld,
            Some("55R01") => ApplyFailure::Reset,
            _ => ApplyFailure::Other,
        }
    }

    /// Worth re-reading the range and trying again (bounded by the caller).
    pub fn retryable(self) -> bool {
        matches!(
            self,
            ApplyFailure::EditedAfterRead | ApplyFailure::EvidenceGone
        )
    }
}

// ---------------------------------------------------------------------------
// memory-tx calls (each is one worker-only SQL function)
// ---------------------------------------------------------------------------

pub async fn channel_eligible(conn: &mut PgConnection, channel_id: Uuid) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar("SELECT mem_channel_eligible($1)")
        .bind(channel_id)
        .fetch_one(&mut *conn)
        .await?)
}

/// Is team memory switched on for `channel_id`? `mem_channel_switch`: the workspace row is
/// `enabled` and not `paused` (no row = on, ADR-0196 D9) **and** the channel is neither excluded nor
/// paused. The team AI's persona reads it (#6794) so its correction line never rides a turn whose
/// team memory is off. Memory tx only — `momo_worker` itself may not read `mem_settings`.
pub async fn channel_switch(conn: &mut PgConnection, channel_id: Uuid) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar("SELECT mem_channel_switch($1)")
        .bind(channel_id)
        .fetch_one(&mut *conn)
        .await?)
}

#[derive(Debug, Clone)]
pub struct CursorState {
    pub last_seq: i64,
    pub lease_token: Option<Uuid>,
    pub leased_until: Option<DateTime<Utc>>,
    pub head_seq: i64,
    /// #3212: the channel head at the last memory reset (0 = never). Nothing at or below it may be read into a
    /// summary — the reset erased it.
    pub reset_floor_seq: i64,
}

/// `None` when the channel has no `channel_seq` row in this workspace.
pub async fn cursor_state(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<Option<CursorState>, DbError> {
    let row = sqlx::query(
        "SELECT last_seq, lease_token, leased_until, head_seq, reset_floor_seq FROM mem_cursor_state($1)",
    )
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|row| CursorState {
        last_seq: row.get("last_seq"),
        lease_token: row.get("lease_token"),
        leased_until: row.get("leased_until"),
        head_seq: row.get("head_seq"),
        reset_floor_seq: row.get("reset_floor_seq"),
    }))
}

/// Move the watermark to `last_seq` (or leave it where it is) and take/renew the lease
/// for `lease_secs`. `lease_secs = 0` releases it. Raises 55P03 when another token holds
/// a live lease.
pub async fn advance_cursor(
    conn: &mut PgConnection,
    channel_id: Uuid,
    last_seq: i64,
    lease_token: Uuid,
    lease_secs: f64,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT mem_advance_cursor($1, $2, $3, now() + make_interval(secs => $4))",
    )
    .bind(channel_id)
    .bind(last_seq)
    .bind(lease_token)
    .bind(lease_secs)
    .fetch_one(&mut *conn)
    .await?)
}

#[derive(Debug, Clone)]
pub struct DigestIndexRow {
    pub id: Uuid,
    pub thread_root_id: Option<Uuid>,
    pub from_seq: i64,
    pub to_seq: i64,
    pub stale: bool,
}

pub async fn digest_index(
    conn: &mut PgConnection,
    channel_id: Uuid,
    level: &str,
    from_seq: i64,
) -> Result<Vec<DigestIndexRow>, DbError> {
    let rows = sqlx::query(
        "SELECT id, thread_root_id, from_seq, to_seq, stale FROM mem_digest_index($1, $2, $3)",
    )
    .bind(channel_id)
    .bind(level)
    .bind(from_seq)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| DigestIndexRow {
            id: row.get("id"),
            thread_root_id: row.get("thread_root_id"),
            from_seq: row.get("from_seq"),
            to_seq: row.get("to_seq"),
            stale: row.get("stale"),
        })
        .collect())
}

#[derive(Debug, Clone)]
pub struct StaleDigest {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub thread_root_id: Option<Uuid>,
    pub level: String,
    pub from_seq: i64,
    pub to_seq: i64,
}

/// Stale digests that are at least `min_age_seconds` old (M-1: a member editing over and over
/// cannot make the worker regenerate the same digest — and spend tokens — more than once per
/// interval; a regeneration resets the digest's `created_at`).
pub async fn stale_digests(
    conn: &mut PgConnection,
    limit: i32,
    min_age_seconds: i32,
) -> Result<Vec<StaleDigest>, DbError> {
    let rows = sqlx::query(
        "SELECT id, channel_id, thread_root_id, level, from_seq, to_seq FROM mem_stale_digests($1, $2)",
    )
    .bind(limit)
    .bind(min_age_seconds)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| StaleDigest {
            id: row.get("id"),
            channel_id: row.get("channel_id"),
            thread_root_id: row.get("thread_root_id"),
            level: row.get("level"),
            from_seq: row.get("from_seq"),
            to_seq: row.get("to_seq"),
        })
        .collect())
}

/// Delete a *stale* digest (the SQL refuses a live one).
pub async fn drop_digest(conn: &mut PgConnection, digest_id: Uuid) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar("SELECT mem_drop_digest($1)")
        .bind(digest_id)
        .fetch_one(&mut *conn)
        .await?)
}

#[derive(Debug, Clone)]
pub struct RollupInput {
    pub id: Uuid,
    pub level: String,
    pub from_seq: i64,
    pub to_seq: i64,
    pub body: String,
}

/// Lower-level digests to roll up into `target_level` ('day' ← window, 'week' ← day) inside
/// `[from_seq, to_seq]`. Stale, edited, deleted or partly-lost sources are not returned.
pub async fn rollup_inputs(
    conn: &mut PgConnection,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    target_level: &str,
    from_seq: i64,
    to_seq: i64,
) -> Result<Vec<RollupInput>, DbError> {
    let rows = sqlx::query(
        "SELECT id, level, from_seq, to_seq, body FROM mem_digest_rollup_inputs($1, $2, $3, $4, $5)",
    )
    .bind(channel_id)
    .bind(thread_root_id)
    .bind(target_level)
    .bind(from_seq)
    .bind(to_seq)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| RollupInput {
            id: row.get("id"),
            level: row.get("level"),
            from_seq: row.get("from_seq"),
            to_seq: row.get("to_seq"),
            body: row.get("body"),
        })
        .collect())
}

/// `(cap, used_today)` in tokens; `default_cap` applies when the workspace set none.
pub async fn token_budget(
    conn: &mut PgConnection,
    default_cap: i64,
) -> Result<(i64, i64), DbError> {
    let row = sqlx::query("SELECT cap, used FROM mem_token_budget($1)")
        .bind(default_cap)
        .fetch_one(&mut *conn)
        .await?;
    Ok((row.get("cap"), row.get("used")))
}

/// Reserve `tokens` against today's cap. `false` = the cap would be exceeded (nothing added).
pub async fn reserve_tokens(
    conn: &mut PgConnection,
    tokens: i64,
    default_cap: i64,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar("SELECT mem_reserve_tokens($1, $2)")
        .bind(tokens)
        .bind(default_cap)
        .fetch_one(&mut *conn)
        .await?)
}

/// Settle a reservation against the real usage (negative refunds).
pub async fn adjust_tokens(conn: &mut PgConnection, delta: i64) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar("SELECT mem_adjust_tokens($1)")
        .bind(delta)
        .fetch_one(&mut *conn)
        .await?)
}

// ---------------------------------------------------------------------------
// serving (#3163): summaries into an agent turn's context, and the receipt
// ---------------------------------------------------------------------------

/// One summary `mem_serve_candidates` says may ride this answer.
#[derive(Debug, Clone)]
pub struct ServeDigest {
    pub id: Uuid,
    /// The channel the summary is stored in (may differ from the answer's channel only in the
    /// 1:1 agent DM, where the requester's own permission union applies).
    pub channel_id: Uuid,
    pub thread_root_id: Option<Uuid>,
    pub level: String,
    pub from_seq: i64,
    pub to_seq: i64,
    /// Oldest / newest source message time — the span the summary covers.
    pub covered_from: Option<DateTime<Utc>>,
    pub covered_to: Option<DateTime<Utc>>,
    /// Clipped in SQL to the `body_max` the caller asked for.
    pub body: String,
}

/// The database's answer to "what may this run's answer carry, for whom".
#[derive(Debug, Clone)]
pub struct ServeCandidates {
    /// The channel the answer goes to — read from the run row by the database, never taken from
    /// the job payload (#3163 F6).
    pub answer_channel: Uuid,
    /// Who asked — derived in SQL from the run row (never from the job payload).
    pub requester: Uuid,
    /// In serving order (thread first, then this channel, then most recent).
    pub digests: Vec<ServeDigest>,
    /// Readable by the requester but not servable to this answer's audience — a count only.
    pub withheld: i32,
}

/// `None` when nothing is to be served *and* nothing is to be recorded: the run has no human
/// requester, or a switch is off (workspace / channel / the requester's own pause).
///
/// `agent_default_ok` (#8222, ADR-0196 MG9): may the workspace default for agent team memory count?
/// The operator's switch ([`crate::MemoryOperatorSwitches::agent_default_enabled`]) goes here; the SQL
/// verdict keeps step 5 closed when it is false.
pub async fn serve_candidates(
    conn: &mut PgConnection,
    run_id: Uuid,
    before_seq: Option<i64>,
    limit: i32,
    body_max: i32,
    agent_default_ok: bool,
) -> Result<Option<ServeCandidates>, DbError> {
    let rows = sqlx::query(
        "SELECT requester_member_id, answer_channel_id, digest_id, digest_channel_id, thread_root_id, level, \
                from_seq, to_seq, covered_from, covered_to, body, withheld_count \
           FROM mem_serve_candidates($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(before_seq)
    .bind(limit)
    .bind(body_max)
    .bind(agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let requester: Uuid = first.get("requester_member_id");
    let answer_channel: Uuid = first.get("answer_channel_id");
    let withheld: i32 = first.get("withheld_count");
    let digests = rows
        .iter()
        .filter_map(|row| {
            let id: Option<Uuid> = row.get("digest_id");
            id.map(|id| ServeDigest {
                id,
                channel_id: row.get("digest_channel_id"),
                thread_root_id: row.get("thread_root_id"),
                level: row.get("level"),
                from_seq: row.get("from_seq"),
                to_seq: row.get("to_seq"),
                covered_from: row.get("covered_from"),
                covered_to: row.get("covered_to"),
                body: row.get("body"),
            })
        })
        .collect();
    Ok(Some(ServeCandidates {
        answer_channel,
        requester,
        digests,
        withheld,
    }))
}

/// One item `mem_serve_items` says may ride this answer (#3169).
#[derive(Debug, Clone)]
pub struct ServeItem {
    pub id: Uuid,
    /// The channel the item is stored in (the answer's own channel, except in the 1:1 agent DM,
    /// where the requester's permission union applies).
    pub channel_id: Uuid,
    /// `channel` | `personal`.
    pub space_kind: String,
    /// `decision` | `fact` | `commitment` | `preference` | `procedure`.
    pub kind: String,
    /// `extracted` | `confirmed` | `curated` | `synthesized`.
    pub origin: String,
    pub body: String,
    /// The fact's own time (the newest evidence message), not the time it was recorded.
    pub valid_from: DateTime<Utc>,
    pub source_count: i32,
}

/// What the database lets ride this run's answer from the item layer, in relevance order.
#[derive(Debug, Clone)]
pub struct ServeItems {
    pub requester: Uuid,
    pub answer_channel: Uuid,
    pub items: Vec<ServeItem>,
}

fn serve_items_from_rows(rows: &[sqlx::postgres::PgRow]) -> Option<ServeItems> {
    let first = rows.first()?;
    Some(ServeItems {
        requester: first.get("requester_member_id"),
        answer_channel: first.get("answer_channel_id"),
        items: rows
            .iter()
            .map(|row| ServeItem {
                id: row.get("item_id"),
                channel_id: row.get("item_channel_id"),
                space_kind: row.get("space_kind"),
                kind: row.get("kind"),
                origin: row.get("origin"),
                body: row.get("body"),
                valid_from: row.get("valid_from"),
                source_count: row.get("source_count"),
            })
            .collect(),
    })
}

const SERVE_ITEM_COLS: &str = "requester_member_id, answer_channel_id, item_id, item_channel_id, \
     space_kind, kind, origin, body, valid_from, source_count";

/// Items for `run_id`'s answer, or `None` (no rows: a switch is off, no human requester, no
/// usable query, or nothing matched). The requester, the answer channel and the query all come
/// from the run row inside the function; nothing here is an input a caller could choose.
/// Keyword ranking only — the fallback when no query vector is available.
pub async fn serve_items(
    conn: &mut PgConnection,
    run_id: Uuid,
    limit: i32,
    body_max: i32,
    agent_default_ok: bool,
) -> Result<Option<ServeItems>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {SERVE_ITEM_COLS} FROM mem_serve_items($1, $2, $3, $4)"
    ))
    .bind(run_id)
    .bind(limit)
    .bind(body_max)
    .bind(agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;
    Ok(serve_items_from_rows(&rows))
}

/// The text the database searches with for `run_id`'s answer (the trigger message minus
/// @mentions, first 400 characters), or `None` when the serving gate is closed (a switch is off,
/// no human requester, no usable query). The worker embeds exactly this text, so the keyword and
/// the vector side of a search are asked the same question (#3173).
pub async fn serve_query(
    conn: &mut PgConnection,
    run_id: Uuid,
    agent_default_ok: bool,
) -> Result<Option<String>, DbError> {
    let query: Option<String> = sqlx::query_scalar("SELECT mem_serve_query($1, $2)")
        .bind(run_id)
        .bind(agent_default_ok)
        .fetch_one(&mut *conn)
        .await?;
    Ok(query)
}

/// The vector half of a fused item search (see [`serve_items_fused`]).
#[derive(Debug, Clone, Copy)]
pub struct FusedQuery<'a> {
    /// pgvector text (`[0.1,…]`, 384 numbers) of the embedded question.
    pub vector: &'a str,
    /// The embedding space `vector` lives in; only stored vectors of this model are compared.
    pub model: &'a str,
    /// Cosine floor below which a vector neighbour is not a candidate.
    pub min_similarity: f32,
    /// A neighbour farther than this from the nearest *permitted* one is cut.
    pub margin: f32,
}

/// [`serve_items`] with a query vector: keyword and vector rankings are fused in SQL (weighted
/// RRF, keyword x2 : vector x1, k = 60) after the same membership narrowing, `readable_by` and
/// audience rule have filtered each list. Permissions are decided in SQL exactly as in
/// [`serve_items`]; the vector only changes the order and adds neighbours.
pub async fn serve_items_fused(
    conn: &mut PgConnection,
    run_id: Uuid,
    limit: i32,
    body_max: i32,
    query: &FusedQuery<'_>,
    agent_default_ok: bool,
) -> Result<Option<ServeItems>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {SERVE_ITEM_COLS} FROM mem_serve_items_fused($1, $2, $3, $4, $5, $6, $7, $8)"
    ))
    .bind(run_id)
    .bind(limit)
    .bind(body_max)
    .bind(query.vector)
    .bind(query.model)
    .bind(query.min_similarity)
    .bind(query.margin)
    .bind(agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;
    Ok(serve_items_from_rows(&rows))
}

/// One live evidence reference returned inside a served topic (#6504 / ADR-0196 증보 기1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeTopicEvidenceRef {
    pub item_id: Uuid,
    pub message_id: Uuid,
    pub channel_id: Uuid,
    pub seq: i64,
}

/// One topic `mem_serve_topics` says may ride an agent reply. All four fields (name/path, count,
/// summary, evidence) are judged inside `mem_read_topics_core`, the exact same DB core used by
/// human topic reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeTopic {
    pub topic_id: Uuid,
    pub channel_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub depth: i16,
    pub label: String,
    pub path: Vec<String>,
    pub item_count: i32,
    pub summary: Option<String>,
    pub summary_created_at: Option<DateTime<Utc>>,
    pub latest_item_at: DateTime<Utc>,
    pub evidence: Vec<ServeTopicEvidenceRef>,
}

/// What the database lets ride this run's answer from the topic layer, newest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeTopics {
    pub requester: Uuid,
    pub answer_channel: Uuid,
    pub topics: Vec<ServeTopic>,
}

fn parse_serve_topic_evidence(
    value: &serde_json::Value,
) -> Result<Vec<ServeTopicEvidenceRef>, DbError> {
    let arr = value.as_array().ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            "mem_serve_topics evidence must be a JSON array".into(),
        ))
    })?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let item_id = entry
            .get("itemId")
            .and_then(|v| v.as_str())
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(|| {
                DbError::from(sqlx::Error::Decode(
                    "mem_serve_topics evidence missing itemId".into(),
                ))
            })?;
        let message_id = entry
            .get("messageId")
            .and_then(|v| v.as_str())
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(|| {
                DbError::from(sqlx::Error::Decode(
                    "mem_serve_topics evidence missing messageId".into(),
                ))
            })?;
        let channel_id = entry
            .get("channelId")
            .and_then(|v| v.as_str())
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(|| {
                DbError::from(sqlx::Error::Decode(
                    "mem_serve_topics evidence missing channelId".into(),
                ))
            })?;
        let seq = entry.get("seq").and_then(|v| v.as_i64()).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                "mem_serve_topics evidence missing seq".into(),
            ))
        })?;
        out.push(ServeTopicEvidenceRef {
            item_id,
            message_id,
            channel_id,
            seq,
        });
    }
    Ok(out)
}

const SERVE_TOPIC_COLS: &str = "requester_member_id, answer_channel_id, topic_id, channel_id, \
     parent_id, depth, label, path, item_count, summary, summary_created_at, latest_item_at, \
     evidence";

/// Topics permitted for `run_id`'s answer, or `None` when the run has no human requester, a
/// memory switch is off, or no topic passes all four field rules. Calls `mem_serve_topics`, which
/// derives requester, answer channel, and restricted-run status from the `agent_run` row in DB
/// (#6544) and delegates directly to `mem_read_topics_core` — zero post-filtering in Rust.
///
/// **First page only (#6597, intentional).** The worker path never follows the continuation
/// watermark: `mem_serve_topics` does not return it and `SERVE_TOPIC_COLS` does not select it.
/// A page is bounded by the per-request judgment cap, so `None` / a short list means "nothing
/// shown on the first page", NOT "no topic exists for this answer" — a caller must never turn an
/// empty result into a claim that the team has no memory on a subject. Before this feeds the answer
/// assembly as an exhaustive source, add a `next_before_*` pair to `mem_serve_topics` and loop
/// here (limits: ADR-0196 증보 「주제 읽기 상한」).
pub async fn serve_topics(
    conn: &mut PgConnection,
    run_id: Uuid,
    limit: i32,
    agent_default_ok: bool,
) -> Result<Option<ServeTopics>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {SERVE_TOPIC_COLS} FROM mem_serve_topics($1, $2, false, $3)"
    ))
    .bind(run_id)
    .bind(limit)
    .bind(agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let requester: Uuid = first.try_get("requester_member_id")?;
    let answer_channel: Uuid = first.try_get("answer_channel_id")?;
    let mut topics = Vec::with_capacity(rows.len());
    for row in &rows {
        let ev_val: serde_json::Value = row.try_get("evidence")?;
        topics.push(ServeTopic {
            topic_id: row.try_get("topic_id")?,
            channel_id: row.try_get("channel_id")?,
            parent_id: row.try_get("parent_id")?,
            depth: row.try_get("depth")?,
            label: row.try_get("label")?,
            path: row.try_get("path")?,
            item_count: row.try_get("item_count")?,
            summary: row.try_get("summary")?,
            summary_created_at: row.try_get("summary_created_at")?,
            latest_item_at: row.try_get("latest_item_at")?,
            evidence: parse_serve_topic_evidence(&ev_val)?,
        });
    }
    Ok(Some(ServeTopics {
        requester,
        answer_channel,
        topics,
    }))
}

/// Re-check topic evidence references for `run_id` (`mem_serve_topic_evidence` ->
/// `mem_read_topic_evidence_core`). Restricted-run status is derived by the DB from `agent_run`
/// (#6544), never supplied by the caller.
pub async fn serve_topic_evidence(
    conn: &mut PgConnection,
    run_id: Uuid,
    topic_id: Uuid,
    item_id: Option<Uuid>,
    message_id: Option<Uuid>,
    agent_default_ok: bool,
) -> Result<Vec<ServeTopicEvidenceRef>, DbError> {
    let rows = sqlx::query(
        "SELECT item_id, message_id, channel_id, seq \
           FROM mem_serve_topic_evidence($1, $2, $3, $4, false, $5)",
    )
    .bind(run_id)
    .bind(topic_id)
    .bind(item_id)
    .bind(message_id)
    .bind(agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(ServeTopicEvidenceRef {
                item_id: row.try_get("item_id")?,
                message_id: row.try_get("message_id")?,
                channel_id: row.try_get("channel_id")?,
                seq: row.try_get("seq")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}

/// Live items with no embedding for `model` yet, newest first (`mem_items_to_embed`). One path
/// for new items, edited copies, accepted proposals and the backfill.
pub async fn items_to_embed(
    conn: &mut PgConnection,
    model: &str,
    limit: i32,
) -> Result<Vec<(Uuid, String)>, DbError> {
    let rows = sqlx::query("SELECT item_id, body FROM mem_items_to_embed($1, $2)")
        .bind(model)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .iter()
        .map(|row| (row.get("item_id"), row.get("body")))
        .collect())
}

/// Store one item's embedding. `Ok(false)`: nothing written (the item was retired or replaced
/// meanwhile, or the vector already exists).
pub async fn set_item_embedding(
    conn: &mut PgConnection,
    item_id: Uuid,
    model: &str,
    vector_text: &str,
) -> Result<bool, DbError> {
    let written: bool = sqlx::query_scalar("SELECT mem_set_item_embedding($1, $2, $3)")
        .bind(item_id)
        .bind(model)
        .bind(vector_text)
        .fetch_one(&mut *conn)
        .await?;
    Ok(written)
}

/// `(live items, items embedded with model)` in the workspace.
pub async fn embedding_stats(conn: &mut PgConnection, model: &str) -> Result<(i64, i64), DbError> {
    let row = sqlx::query("SELECT live_items, embedded_items FROM mem_embedding_stats($1)")
        .bind(model)
        .fetch_one(&mut *conn)
        .await?;
    Ok((row.get("live_items"), row.get("embedded_items")))
}

/// One page of workspace ids after `after` (keyset paging by id; `workspace` is not a `mem_*`
/// table, so the worker's own role reads it). An empty page ends the walk.
pub async fn workspace_ids(
    pool: &PgPool,
    after: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Uuid>, DbError> {
    let rows = sqlx::query(
        "SELECT id FROM workspace WHERE ($1::uuid IS NULL OR id > $1) ORDER BY id LIMIT $2",
    )
    .bind(after)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(|row| row.get("id")).collect())
}

/// The digest **and item** ids already recorded on `run_id`'s receipt, `None` when there is no
/// receipt. A retried job compares both with the block it just built (#3163 F2 covers items too).
pub async fn serving_record_of(
    conn: &mut PgConnection,
    run_id: Uuid,
) -> Result<Option<(Vec<Uuid>, Vec<Uuid>)>, DbError> {
    let row =
        sqlx::query("SELECT served_digest_ids, served_item_ids FROM mem_serving_record_of($1)")
            .bind(run_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(row.map(|row| (row.get("served_digest_ids"), row.get("served_item_ids"))))
}

/// Write the run's receipt (`mem_serving`). Re-checks the audience rule for every digest and item,
/// and that `requester` is the run's own, so a digest or item that went stale or unreadable
/// between the read and now fails with 23514 and nothing is recorded. A second call for the same
/// run is 23505.
#[allow(clippy::too_many_arguments)]
pub async fn record_serving(
    conn: &mut PgConnection,
    run_id: Uuid,
    requester: Uuid,
    digest_ids: &[Uuid],
    item_ids: &[Uuid],
    withheld: i32,
    budget_chars: i32,
    used_chars: i32,
    agent_default_ok: bool,
) -> Result<Uuid, DbError> {
    Ok(
        sqlx::query_scalar("SELECT mem_record_serving($1, $2, $3, $4, $5, $6, $7, $8)")
            .bind(run_id)
            .bind(requester)
            .bind(digest_ids)
            .bind(item_ids)
            .bind(withheld)
            .bind(budget_chars)
            .bind(used_chars)
            .bind(agent_default_ok)
            .fetch_one(&mut *conn)
            .await?,
    )
}

/// Retention window for per-run context and memory serving statistics (#7415, ADR-0196 D28).
pub const RUN_STATS_RETENTION_DAYS: i32 = 90;

/// Numeric-only context and memory serving counts for one agent run (#7415, ADR-0196 D28).
///
/// Carries zero message bodies, search queries, channel names, withheld counts, or token counts
/// (token usage lives in `usage_ledger` and joins by `run_id`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunContextStats {
    pub window_message_count: i32,
    pub dropped_turn_count: i32,
    pub context_chars: i32,
    pub served_digest_count: i32,
    pub served_digest_chars: i32,
    pub served_item_count: i32,
    pub served_item_chars: i32,
    pub memory_tool_call_count: i32,
}

impl RunContextStats {
    /// Convert non-negative `usize` counters into `i32` without wrapping negative on overflow.
    #[allow(clippy::too_many_arguments)]
    pub fn from_counts(
        window_message_count: usize,
        dropped_turn_count: usize,
        context_chars: usize,
        served_digest_count: usize,
        served_digest_chars: usize,
        served_item_count: usize,
        served_item_chars: usize,
        memory_tool_call_count: usize,
    ) -> Self {
        let clamp = |v: usize| i32::try_from(v).unwrap_or(i32::MAX);
        Self {
            window_message_count: clamp(window_message_count),
            dropped_turn_count: clamp(dropped_turn_count),
            context_chars: clamp(context_chars),
            served_digest_count: clamp(served_digest_count),
            served_digest_chars: clamp(served_digest_chars),
            served_item_count: clamp(served_item_count),
            served_item_chars: clamp(served_item_chars),
            memory_tool_call_count: clamp(memory_tool_call_count),
        }
    }
}

/// Closed kind vocabulary for `mem_run_read_scope` (#7380, ADR-0196 증보 불변식 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunReadKind {
    Message,
    Digest,
    Item,
    Topic,
}

impl RunReadKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            RunReadKind::Message => "message",
            RunReadKind::Digest => "digest",
            RunReadKind::Item => "item",
            RunReadKind::Topic => "topic",
        }
    }
}

/// Record (or update on retry) one numeric stats row for `run_id` through `mem_record_run_stats`
/// (#7415, ADR-0196 D28). Runs inside a `momo_memory` transaction (`NOBYPASSRLS`).
pub async fn record_run_stats(
    conn: &mut PgConnection,
    run_id: Uuid,
    stats: &RunContextStats,
) -> Result<(), DbError> {
    sqlx::query("SELECT public.mem_record_run_stats($1, $2, $3, $4, $5, $6, $7, $8, $9)")
        .bind(run_id)
        .bind(stats.window_message_count)
        .bind(stats.dropped_turn_count)
        .bind(stats.context_chars)
        .bind(stats.served_digest_count)
        .bind(stats.served_digest_chars)
        .bind(stats.served_item_count)
        .bind(stats.served_item_chars)
        .bind(stats.memory_tool_call_count)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Delete one bounded batch of `mem_run_stats` rows older than `retention_days` in the current
/// workspace through `mem_purge_expired_run_stats` (#7415, ADR-0196 D28).
pub async fn purge_expired_run_stats(
    conn: &mut PgConnection,
    retention_days: i32,
    batch_limit: i32,
) -> Result<i32, DbError> {
    let deleted: i32 = sqlx::query_scalar("SELECT public.mem_purge_expired_run_stats($1, $2)")
        .bind(retention_days)
        .bind(batch_limit)
        .fetch_one(&mut *conn)
        .await?;
    Ok(deleted)
}

/// Record the conversation-window messages handed to a run (`mem_record_run_window_reads`, #7380).
/// Must run inside a `momo_memory` memory transaction (`SET LOCAL ROLE momo_memory`). Idempotent on
/// retry (`ON CONFLICT DO NOTHING`); returns the count of newly inserted rows.
pub async fn record_run_window_reads(
    conn: &mut PgConnection,
    run_id: Uuid,
    message_ids: &[Uuid],
) -> Result<i32, DbError> {
    if message_ids.is_empty() {
        return Ok(0);
    }
    Ok(
        sqlx::query_scalar("SELECT mem_record_run_window_reads($1, $2)")
            .bind(run_id)
            .bind(message_ids)
            .fetch_one(&mut *conn)
            .await?,
    )
}

/// Record references read by a run through a tool (`mem_record_run_tool_reads`, #7380).
/// For `Digest` and `Item`, the database expands and records their evidence messages atomically in
/// the same call. Idempotent on retry; returns the count of newly inserted rows.
pub async fn record_run_tool_reads(
    conn: &mut PgConnection,
    run_id: Uuid,
    kind: RunReadKind,
    ref_ids: &[Uuid],
) -> Result<i32, DbError> {
    if ref_ids.is_empty() {
        return Ok(0);
    }
    Ok(
        sqlx::query_scalar("SELECT mem_record_run_tool_reads($1, $2, $3)")
            .bind(run_id)
            .bind(kind.as_str())
            .bind(ref_ids)
            .fetch_one(&mut *conn)
            .await?,
    )
}

/// Whether any recorded reference is outside the run's own answer channel, including
/// automatic serving. Call in a memory transaction. An unknown run is an error, never a narrow read.
pub async fn run_read_outside_answer(
    conn: &mut PgConnection,
    run_id: Uuid,
) -> Result<bool, DbError> {
    Ok(
        sqlx::query_scalar("SELECT public.mem_run_read_outside_answer($1)")
            .bind(run_id)
            .fetch_one(conn)
            .await?,
    )
}

/// Check the recorded scope against the current audience in a memory transaction.
/// The intended destination must match the run. Only `Ok(true)` permits use of this context.
pub async fn run_read_scope_valid(
    conn: &mut PgConnection,
    run_id: Uuid,
    answer_channel_id: Uuid,
    agent_default_ok: bool,
) -> Result<bool, DbError> {
    Ok(
        sqlx::query_scalar("SELECT public.mem_run_read_scope_valid($1, $2, $3)")
            .bind(run_id)
            .bind(answer_channel_id)
            .bind(agent_default_ok)
            .fetch_one(conn)
            .await?,
    )
}

/// Purge `mem_run_read_scope` rows belonging to runs finished past `retention_days` (same window
/// as [`crate::run_event::RUN_EVENT_RETENTION_DAYS`], #7380). Runs inside a `momo_memory` memory
/// transaction.
pub async fn purge_expired_run_read_scope(
    conn: &mut PgConnection,
    retention_days: i32,
    batch: i32,
) -> Result<i32, DbError> {
    Ok(
        sqlx::query_scalar("SELECT mem_purge_expired_run_read_scope($1, $2)")
            .bind(retention_days)
            .bind(batch)
            .fetch_one(&mut *conn)
            .await?,
    )
}

/// One piece of evidence with the `edited_at` the worker saw when it read the message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EvidenceRef {
    pub message_id: Uuid,
    pub seq: i64,
    pub edited_at: Option<DateTime<Utc>>,
}

pub struct NewDigest<'a> {
    pub channel_id: Uuid,
    pub thread_root_id: Option<Uuid>,
    pub level: &'a str,
    pub from_seq: i64,
    pub to_seq: i64,
    pub body: &'a str,
    pub source_digest_ids: &'a [Uuid],
    pub model: &'a str,
    pub model_source: &'a str,
    pub evidence: &'a [EvidenceRef],
    /// When the worker read the evidence (PG's clock, taken *after* the read statement).
    pub read_at: DateTime<Utc>,
}

/// Write one digest + its evidence through `mem_apply_digest` (idempotent per
/// `(channel, thread, level, to_seq)`; clears `stale`).
pub async fn apply_digest(
    conn: &mut PgConnection,
    digest: &NewDigest<'_>,
) -> Result<Uuid, DbError> {
    let ids: Vec<Uuid> = digest.evidence.iter().map(|e| e.message_id).collect();
    let edited: Vec<Option<DateTime<Utc>>> = digest.evidence.iter().map(|e| e.edited_at).collect();
    Ok(sqlx::query_scalar(
        "SELECT mem_apply_digest($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz[], $13)",
    )
    .bind(digest.channel_id)
    .bind(digest.thread_root_id)
    .bind(digest.level)
    .bind(digest.from_seq)
    .bind(digest.to_seq)
    .bind(digest.body)
    .bind(digest.source_digest_ids)
    .bind(digest.model)
    .bind(digest.model_source)
    .bind(PROMPT_VERSION)
    .bind(&ids)
    .bind(&edited)
    .bind(digest.read_at)
    .fetch_one(&mut *conn)
    .await?)
}

// ---------------------------------------------------------------------------
// read-tx calls (message / member / channel_seq; explicit tenant predicates)
// ---------------------------------------------------------------------------

/// One message as the summariser sees it. Bodies of deleted messages are never returned.
#[derive(Debug, Clone)]
pub struct SourceMessage {
    pub id: Uuid,
    pub seq: i64,
    pub root_id: Option<Uuid>,
    pub author_name: String,
    pub author_is_agent: bool,
    pub body: String,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
    /// The body is still growing (an agent answer mid-stream) — never summarised yet.
    pub streaming: bool,
}

impl SourceMessage {
    pub fn evidence(&self) -> EvidenceRef {
        EvidenceRef {
            message_id: self.id,
            seq: self.seq,
            edited_at: self.edited_at,
        }
    }
}

const SOURCE_COLS: &str = "m.id, m.seq, m.root_id, a.display_name AS author_name, \
     (a.kind = 'agent') AS author_is_agent, COALESCE(m.body, '') AS body, m.created_at, \
     m.edited_at, COALESCE((m.props -> 'momo.stream' ->> 'streaming') = 'true' \
                           OR (m.props -> 'momo.stream' ->> 'provisional') = 'true', false) \
     AND m.created_at > now() - interval '30 minutes' AS streaming";

/// The same liveness rule everywhere: a text message with a body, not deleted.
///
/// A DM (M-3, ADR-0196 D9) only counts from the moment its latest current member joined: what the two humans
/// said to each other before is never read (`mem_apply_digest` refuses it as evidence too).
/// A `streaming` marker older than 30 minutes is a crashed writer, not a live stream (M-5).
///
/// **The team AI's invite-link message is never a source** (ADR-0201 증보 v3 B13-I2, #4965): its
/// body is a live invite link, a summary or a digest that read it would send the link to the memory
/// provider and could keep it as a memory item. It is found by the marker the server wrote
/// (`props.kind`, `momo_messaging::invite_link::PROPS_KIND` — the unit test below holds the two
/// spellings equal), in the one predicate every source read shares.
///
/// "Streaming" here is "not final yet": a stream that is open, and also one a retried turn froze
/// between two attempts (`momo.stream.provisional`, ADR-0204 증보 1 D8-a) — the retry will
/// rewrite that half answer, and a digest that took it as evidence would cite text the message
/// no longer holds (such a write stamps no `edited_at`, so nothing would invalidate the ref).
const LIVE: &str = "m.type = 'text' AND m.deleted_at IS NULL AND m.state <> 'deleted' \
     AND m.body IS NOT NULL AND btrim(m.body) <> '' \
     AND COALESCE(m.props ->> 'kind', '') <> 'team_ai_invite_link' \
     AND (NOT EXISTS (SELECT 1 FROM channel dc WHERE dc.id = m.channel_id AND dc.kind = 'dm') \
          OR m.created_at >= (SELECT max(dx.joined_at) FROM membership dx \
                               WHERE dx.channel_id = m.channel_id AND dx.workspace_id = m.workspace_id \
                                 AND dx.left_at IS NULL))";

fn source_message(row: &sqlx::postgres::PgRow) -> SourceMessage {
    SourceMessage {
        id: row.get("id"),
        seq: row.get("seq"),
        root_id: row.get("root_id"),
        author_name: row.get("author_name"),
        author_is_agent: row.get("author_is_agent"),
        body: row.get("body"),
        created_at: row.get("created_at"),
        edited_at: row.get("edited_at"),
        streaming: row.get("streaming"),
    }
}

/// PG's wall clock. Taken *after* the statement that read the evidence: every edit that
/// statement could see committed before it, so its `edited_at` is `<=` this value.
pub async fn read_clock(conn: &mut PgConnection) -> Result<DateTime<Utc>, DbError> {
    Ok(sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *conn)
        .await?)
}

/// Highest `seq` of a message older than `days` — where a never-summarised channel starts
/// (so turning the feature on does not summarise years of history).
pub async fn backfill_floor_seq(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    days: i32,
) -> Result<i64, DbError> {
    let seq: Option<i64> = sqlx::query_scalar(
        "SELECT max(seq) FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 \
            AND created_at < now() - make_interval(days => $3)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(days)
    .fetch_one(&mut *conn)
    .await?;
    Ok(seq.unwrap_or(0))
}

#[derive(Debug, Clone)]
pub struct PendingStats {
    pub count: i64,
    pub first_created_at: DateTime<Utc>,
    pub newest_created_at: DateTime<Utc>,
}

/// Counts of the top-level text messages in `(after_seq, upto_seq]` — no bodies.
pub async fn pending_stats(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    after_seq: i64,
    upto_seq: i64,
) -> Result<Option<PendingStats>, DbError> {
    let sql = format!(
        "SELECT count(*) AS n, min(m.created_at) AS first_at, max(m.created_at) AS newest_at \
           FROM message m \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.root_id IS NULL \
            AND m.seq > $3 AND m.seq <= $4 AND {LIVE}"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(after_seq)
        .bind(upto_seq)
        .fetch_one(&mut *conn)
        .await?;
    let count: i64 = row.get("n");
    if count == 0 {
        return Ok(None);
    }
    Ok(Some(PendingStats {
        count,
        first_created_at: row.get("first_at"),
        newest_created_at: row.get("newest_at"),
    }))
}

/// Top-level text messages in `(after_seq, upto_seq]` (oldest first), optionally only those
/// created before `before` (a local-midnight cut so a window never spans two days).
pub async fn read_channel_window(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    after_seq: i64,
    upto_seq: i64,
    before: Option<DateTime<Utc>>,
    limit: i64,
) -> Result<Vec<SourceMessage>, DbError> {
    let sql = format!(
        "SELECT {SOURCE_COLS} FROM message m JOIN member a ON a.id = m.author_member_id AND a.workspace_id = m.workspace_id \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.root_id IS NULL \
            AND m.seq > $3 AND m.seq <= $4 AND {LIVE} \
            AND ($5::timestamptz IS NULL OR m.created_at < $5) \
          ORDER BY m.seq LIMIT $6"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(after_seq)
        .bind(upto_seq)
        .bind(before)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.iter().map(source_message).collect())
}

/// The messages of one digest range: for the channel (`thread_root_id = None`) the top-level
/// ones, for a thread the root plus its replies. `seq` in `[from_seq, to_seq]`.
#[allow(clippy::too_many_arguments)]
pub async fn read_range(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    from_seq: i64,
    to_seq: i64,
    limit: i64,
    reset_floor_seq: i64,
) -> Result<Vec<SourceMessage>, DbError> {
    let sql = format!(
        "SELECT {SOURCE_COLS} FROM message m JOIN member a ON a.id = m.author_member_id AND a.workspace_id = m.workspace_id \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 \
            AND m.seq >= $3 AND m.seq <= $4 AND m.seq > $7 AND {LIVE} \
            AND (($5::uuid IS NULL AND m.root_id IS NULL) \
                 OR ($5::uuid IS NOT NULL AND (m.id = $5 OR m.root_id = $5))) \
          ORDER BY m.seq LIMIT $6"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(from_seq)
        .bind(to_seq)
        .bind(thread_root_id)
        .bind(limit)
        .bind(reset_floor_seq)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.iter().map(source_message).collect())
}

/// 요약할 때 읽은 글 중 지금도 같은 공간과 채널에 있고, 이 회사에 보낼 수 있는 글만 골라요.
/// 에이전트의 지난 답은 남겨요. 웹훅과 서버가 대신 쓴 글은 글쓴이 이름만 보고 보내지 않아요.
pub async fn summary_allowed_ids(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    evidence: &[EvidenceRef],
    key: &str,
    version: Option<i32>,
) -> Result<std::collections::HashSet<Uuid>, DbError> {
    let sql = format!(
        r#"SELECT m.id FROM message m
            JOIN member a ON a.workspace_id = m.workspace_id AND a.id = m.author_member_id
            JOIN unnest($3::uuid[], $4::timestamptz[]) AS seen(id, edited)
              ON seen.id = m.id AND seen.edited IS NOT DISTINCT FROM m.edited_at
           WHERE m.workspace_id = $1 AND m.channel_id = $2 AND {LIVE}
             AND m.sent_via IS DISTINCT FROM 'server_template'
             AND COALESCE(m.props->>'source','') NOT IN ('external_webhook','github')
             AND COALESCE(m.props->>'source','') NOT LIKE 'server.%'
             AND NOT EXISTS (SELECT FROM webhook_installation w
                              WHERE w.workspace_id = m.workspace_id AND w.author_member_id = a.id)
             AND NOT EXISTS (SELECT FROM github_workspace_author g
                              WHERE g.workspace_id = m.workspace_id AND g.author_member_id = a.id)
             AND (a.kind = 'agent' OR (a.kind = 'human' AND
                  ($5 = 'local' OR public.ai_consent_allows($1, a.id, $5, $6))))"#
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(evidence.iter().map(|e| e.message_id).collect::<Vec<_>>())
        .bind(evidence.iter().map(|e| e.edited_at).collect::<Vec<_>>())
        .bind(key)
        .bind(version)
        .fetch_all(conn)
        .await?
        .into_iter()
        .collect())
}

/// 허락을 적용하기 전의 일·주 요약은 구간 안의 글을 모두 근거로 남겨요.
pub async fn read_evidence_refs(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    from_seq: i64,
    to_seq: i64,
    reset_floor_seq: i64,
) -> Result<Vec<EvidenceRef>, DbError> {
    let sql = format!(
        "SELECT m.id, m.seq, m.edited_at FROM message m \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.root_id IS NULL \
            AND m.seq >= $3 AND m.seq <= $4 AND m.seq > $5 AND {LIVE} \
          ORDER BY m.seq"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(from_seq)
        .bind(to_seq)
        .bind(reset_floor_seq)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .iter()
        .map(|row| EvidenceRef {
            message_id: row.get("id"),
            seq: row.get("seq"),
            edited_at: row.get("edited_at"),
        })
        .collect())
}

#[derive(Debug, Clone)]
pub struct ThreadStat {
    pub root_id: Uuid,
    pub replies: i64,
    pub newest_created_at: DateTime<Utc>,
    pub max_seq: i64,
}

/// Threads with replies past their frontier (`frontier[i]` = the last `seq` already covered
/// for `roots[i]`; threads not listed start at `floor_seq`). Most recently active first.
#[allow(clippy::too_many_arguments)]
pub async fn thread_candidates(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    floor_seq: i64,
    upto_seq: i64,
    roots: &[Uuid],
    frontier: &[i64],
    limit: i64,
) -> Result<Vec<ThreadStat>, DbError> {
    let sql = format!(
        "SELECT m.root_id, count(*) AS replies, max(m.created_at) AS newest_at, max(m.seq) AS max_seq \
           FROM message m \
           LEFT JOIN unnest($4::uuid[], $5::bigint[]) AS f(root, seq) ON f.root = m.root_id \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.root_id IS NOT NULL \
            AND m.seq > GREATEST($3, COALESCE(f.seq, 0)) AND m.seq <= $6 AND {LIVE} \
          GROUP BY m.root_id ORDER BY max(m.seq) DESC LIMIT $7"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(floor_seq)
        .bind(roots)
        .bind(frontier)
        .bind(upto_seq)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .iter()
        .map(|row| ThreadStat {
            root_id: row.get("root_id"),
            replies: row.get("replies"),
            newest_created_at: row.get("newest_at"),
            max_seq: row.get("max_seq"),
        })
        .collect())
}

/// A thread's root plus its replies in `(after_seq, upto_seq]`, oldest first. The root rides
/// along (when alive) so the digest keeps its context and the root is part of the evidence.
#[allow(clippy::too_many_arguments)]
pub async fn read_thread_window(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    root_id: Uuid,
    after_seq: i64,
    upto_seq: i64,
    limit: i64,
    reset_floor_seq: i64,
) -> Result<Vec<SourceMessage>, DbError> {
    // #3212: a root at or below the reset floor is erased text too — it does not ride along.
    let sql = format!(
        "SELECT {SOURCE_COLS} FROM message m JOIN member a ON a.id = m.author_member_id AND a.workspace_id = m.workspace_id \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 AND {LIVE} \
            AND ((m.id = $3 AND m.seq > $7) \
                 OR (m.root_id = $3 AND m.seq > GREATEST($4, $7) AND m.seq <= $5)) \
          ORDER BY m.seq LIMIT $6"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(root_id)
        .bind(after_seq)
        .bind(upto_seq)
        .bind(limit)
        .bind(reset_floor_seq)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.iter().map(source_message).collect())
}

#[derive(Debug, Clone)]
pub struct DayBounds {
    /// The workspace-local calendar day.
    pub day: NaiveDate,
    pub min_seq: i64,
    pub max_seq: i64,
}

/// Per local day: the `seq` span of the top-level live text messages since `since` — no bodies.
pub async fn day_bounds(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    utc_offset_minutes: i32,
    since: DateTime<Utc>,
    reset_floor_seq: i64,
) -> Result<Vec<DayBounds>, DbError> {
    let sql = format!(
        "SELECT ((m.created_at AT TIME ZONE 'UTC') + make_interval(mins => $3))::date AS day, \
                min(m.seq) AS min_seq, max(m.seq) AS max_seq \
           FROM message m \
          WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.root_id IS NULL \
            AND m.created_at >= $4 AND m.seq > $5 AND {LIVE} \
          GROUP BY 1 ORDER BY 1"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(utc_offset_minutes)
        .bind(since)
        .bind(reset_floor_seq)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .iter()
        .map(|row| DayBounds {
            day: row.get("day"),
            min_seq: row.get("min_seq"),
            max_seq: row.get("max_seq"),
        })
        .collect())
}

/// Was `action` already audited for this workspace in the last `hours`? (Keeps an honest
/// "not configured" row from being written on every sweep and every restart.)
pub async fn audit_recent(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    action: &str,
    hours: i32,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM audit_log WHERE workspace_id = $1 AND action = $2 \
                         AND created_at > now() - make_interval(hours => $3))",
    )
    .bind(workspace_id)
    .bind(action)
    .bind(hours)
    .fetch_one(&mut *conn)
    .await?)
}

/// Active channels the worker may look at (metadata only — no bodies, no `mem_*`):
/// `(workspace_id, channel_id, head_seq)` across every tenant. This is the one cross-tenant
/// statement, the same polling exception the relay and the agent worker already hold.
pub async fn active_channels(
    pool: &PgPool,
    since: DateTime<Utc>,
    limit: i64,
) -> Result<Vec<(Uuid, Uuid, i64)>, DbError> {
    let rows = sqlx::query(
        "SELECT cs.workspace_id, cs.channel_id, cs.last_seq \
           FROM channel_seq cs JOIN channel c ON c.id = cs.channel_id \
          WHERE cs.last_seq > 0 AND c.archived_at IS NULL \
            AND EXISTS (SELECT 1 FROM message m \
                         WHERE m.channel_id = cs.channel_id AND m.created_at >= $1) \
          ORDER BY cs.workspace_id, cs.channel_id LIMIT $2",
    )
    .bind(since)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|row| {
            (
                row.get("workspace_id"),
                row.get("channel_id"),
                row.get("last_seq"),
            )
        })
        .collect())
}

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

/// The `[start, end)` UTC instants of the workspace-local day containing `at`.
pub fn local_day_bounds(
    at: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> (DateTime<Utc>, DateTime<Utc>) {
    let offset = Duration::minutes(i64::from(utc_offset_minutes));
    let local = at + offset;
    let midnight = local
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .expect("midnight exists")
        .and_utc();
    let start = midnight - offset;
    (start, start + Duration::days(1))
}

pub use crate::memory_sensitive::{detect_sensitive_shape, looks_like_secret, SensitiveKind};

#[cfg(test)]
mod tests {
    use super::*;

    /// B13-I2: the one predicate every memory source read shares names the invite-link marker
    /// exactly as the message writer spells it, so the two cannot drift apart unseen.
    #[test]
    fn the_shared_source_predicate_excludes_the_invite_link_marker() {
        assert!(LIVE.contains(&format!("<> '{}'", momo_messaging::invite_link::PROPS_KIND)));
        assert!(LIVE.contains("m.props ->> 'kind'"));
    }

    #[test]
    fn a_local_day_is_cut_at_local_midnight() {
        let at = "2026-09-29T20:30:00Z".parse::<DateTime<Utc>>().unwrap();
        // KST (+9): 05:30 on the 30th, so the day is [29th 15:00Z, 30th 15:00Z).
        let (start, end) = local_day_bounds(at, 540);
        assert_eq!(start.to_rfc3339(), "2026-09-29T15:00:00+00:00");
        assert_eq!(end.to_rfc3339(), "2026-09-30T15:00:00+00:00");
        let (start, end) = local_day_bounds(at, 0);
        assert_eq!(start.to_rfc3339(), "2026-09-29T00:00:00+00:00");
        assert_eq!(end.to_rfc3339(), "2026-09-30T00:00:00+00:00");
        assert!(start <= at && at < end);
    }

    #[test]
    fn credentials_are_recognised_and_prose_is_not() {
        // Built at run time: a JWT-shaped literal in the source trips the repo's secret scan.
        let jwt = format!(
            "token={}",
            ["eyJ0eXAiOiJKV1QifQ", "eyJzdWIiOiJ0ZXN0In0", "c2lnbmF0dXJl"].join(".")
        );
        for secret in [
            "키는 sk-proj-abcdefghijklmnopqrstuvwx 입니다",
            "export GH=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "AKIAIOSFODNN7EXAMPLE 로 접속",
            "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
            jwt.as_str(),
            "-----BEGIN RSA PRIVATE KEY-----\nMIIE...",
        ] {
            assert!(looks_like_secret(secret), "{secret}");
        }
        for prose in [
            "내일 오전 10시에 배포합니다",
            "the sk- prefix is documented in the runbook",
            "Bearer 토큰은 짧게",
            "https://example.com/a/b/c?x=1",
            "PR #123 머지했어요 https://github.com/o/r/pull/123",
        ] {
            assert!(!looks_like_secret(prose), "{prose}");
        }
    }

    #[test]
    fn the_shared_secret_shape_list_agrees_with_the_rust_check() {
        // The same JSON drives the SQL `mem_looks_like_secret` test (momo-server, PG).
        let shapes: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/memory_secret_shapes.json"))
                .expect("fixture json");
        for parts in shapes["positives"].as_array().unwrap() {
            let text: String = parts
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_str().unwrap())
                .collect();
            assert!(looks_like_secret(&text), "should be a secret shape: {text}");
        }
        for text in shapes["negatives"].as_array().unwrap() {
            let text = text.as_str().unwrap();
            assert!(!looks_like_secret(text), "should be prose: {text}");
        }
        for (kind_key, samples) in shapes["pii_positives"].as_object().unwrap() {
            let expected = SensitiveKind::from_fixture_key(kind_key).expect("known pii kind");
            for parts in samples.as_array().unwrap() {
                let text: String = parts
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|p| p.as_str().unwrap())
                    .collect();
                assert_eq!(
                    detect_sensitive_shape(&text),
                    Some(expected),
                    "should match pii kind {kind_key}"
                );
            }
        }
        for text in shapes["pii_negatives"].as_array().unwrap() {
            let text = text.as_str().unwrap();
            assert!(!looks_like_secret(text), "should not match pii: {text}");
        }
    }

    #[test]
    fn only_lost_or_edited_evidence_is_retryable() {
        assert!(ApplyFailure::EditedAfterRead.retryable());
        assert!(ApplyFailure::EvidenceGone.retryable());
        assert!(!ApplyFailure::Switched.retryable());
        assert!(!ApplyFailure::LeaseHeld.retryable());
        assert!(!ApplyFailure::Other.retryable());
    }

    #[test]
    fn serve_topic_evidence_json_parses_and_rejects_missing_fields() {
        let item_id = Uuid::from_u128(10);
        let message_id = Uuid::from_u128(20);
        let channel_id = Uuid::from_u128(30);
        let ok = serde_json::json!([
            {
                "itemId": item_id.to_string(),
                "messageId": message_id.to_string(),
                "channelId": channel_id.to_string(),
                "seq": 7
            }
        ]);
        let parsed = parse_serve_topic_evidence(&ok).expect("valid array");
        assert_eq!(
            parsed,
            vec![ServeTopicEvidenceRef {
                item_id,
                message_id,
                channel_id,
                seq: 7,
            }]
        );
        assert!(parse_serve_topic_evidence(&serde_json::json!([{"itemId": "bad"}])).is_err());
    }

    #[test]
    fn run_context_stats_clamps_counts_and_keeps_90_day_retention_contract() {
        assert_eq!(RUN_STATS_RETENTION_DAYS, 90);
        let stats = RunContextStats::from_counts(9, 3, 1_234, 1, 442, 2, 510, 2);
        assert_eq!(stats.window_message_count, 9);
        assert_eq!(stats.dropped_turn_count, 3);
        assert_eq!(stats.context_chars, 1_234);
        assert_eq!(stats.served_digest_count, 1);
        assert_eq!(stats.served_digest_chars, 442);
        assert_eq!(stats.served_item_count, 2);
        assert_eq!(stats.served_item_chars, 510);
        assert_eq!(stats.memory_tool_call_count, 2);

        let saturated = RunContextStats::from_counts(usize::MAX, 0, usize::MAX, 0, 0, 0, 0, 0);
        assert_eq!(saturated.window_message_count, i32::MAX);
        assert_eq!(saturated.context_chars, i32::MAX);
    }

    #[test]
    fn run_stats_lockdown_names_stay_in_sync() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let roles = std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql"))
            .expect("read bootstrap_roles.sql");
        let runtime =
            std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
                .expect("read bootstrap_runtime_roles.sql");
        for (label, sql) in [
            ("bootstrap_roles.sql", roles),
            ("bootstrap_runtime_roles.sql", runtime),
        ] {
            for needle in [
                "'mem_run_stats'",
                "'mem_purge_expired_run_stats(integer, integer)'",
                "'mem_record_run_stats(uuid, integer, integer, integer, integer, integer, integer, integer, integer)'",
            ] {
                assert!(
                    sql.contains(needle),
                    "{label} mem-lockdown must include {needle}"
                );
            }
        }
    }
}
