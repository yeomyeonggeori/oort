//! `usage_ledger` — the immutable system of record for LLM spend, and the
//! aggregation that reads it.
//!
//! **This module owns every `usage_ledger` statement in the workspace.**
//!
//! ## The writers: what an agent reports, and what our worker spent
//!
//! | writer | who calls it | rows |
//! |---|---|---|
//! | [`record_run_usage_in_tx`] | the gateway completion of an agent that runs **outside** (Swift `AgentGatewayRoutes.swift:1352`) | one per run, however often the callback is replayed |
//! | [`record_attempt_usage_in_tx`] | our own worker | one per **attempt** that reached a model |
//! | [`record_question_usage_in_tx`] | our own worker | one per question that no run was made for |
//!
//! The first two run in the transaction that also writes the message and the run's status:
//! either all of it commits or none does. The worker's writer has one more caller, a
//! transaction of its own, for an attempt whose result was undone — the tokens were
//! spent whether or not anybody read the answer (ADR-0245 CQ2-9). The third writes beside the
//! audit row that says what came of the question.
//!
//! So a run may have several rows. Everything here that counts *runs* counts them
//! once (`count(DISTINCT run_id)`); everything that sums tokens or money sums the rows.
//!
//! ## Immutable by construction
//!
//! `usage_ledger` has no `UPDATE` path — the count of web searches rides the row it
//! belongs to instead of being stamped on afterwards — and no unique index on
//! `run_id` (only the `usage_ledger_run_idx` lookup index, `001_init.sql:471`).
//!
//! For the **callback**, Swift's `WHERE NOT EXISTS (… workspace_id = ws AND run_id =
//! run)` is the *only* thing standing between a replay and a double charge — which is
//! why that insert runs inside the completion's row-locked transaction
//! (`lock_gateway_run_in_tx` takes `FOR UPDATE` on the run first), so two concurrent
//! completions serialize instead of both passing the `NOT EXISTS`. For the **worker**
//! the same job is done by the job — a transaction that writes a result ends the job as
//! its last statement, and a second one finds nothing to end and is undone whole
//! (`momo_outbox::agent_job`) — and, where a transaction leaves the job open or its reply
//! is lost, by the row's own id: one spend has one, however often it is written.
//!
//! ## The summary reads it and writes nothing
//!
//! [`usage_summary_in_tx`] ports `UsageSummaryRoutes.swift` (MOMO-615): the same
//! five aggregations over the same predicate, with the inclusive-both-ends window
//! and UTC bucket boundaries that route fixed. It needs no migration — the
//! `usage_ledger_ws_time_idx (workspace_id, created_at DESC)` index already
//! covers `workspace_id + created_at`.

use chrono::{DateTime, Duration, NaiveDate, TimeZone, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// One accrual, as the gateway reports it (Swift `AgentGatewayUsage`).
///
/// Every field is optional because an adapter that cannot measure a dimension
/// must still be able to close a run: the missing values become `0`, and
/// `was_estimated` becomes `true` — see [`RunUsageReport::resolve`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunUsageReport {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub prompt_tokens: Option<i32>,
    pub completion_tokens: Option<i32>,
    pub cached_tokens: Option<i32>,
    pub reasoning_tokens: Option<i32>,
    pub cost_micro_usd: Option<i64>,
    pub was_estimated: Option<bool>,
}

/// The row that will be written, after defaults and the effort precedence are
/// applied. Split out from the INSERT so the accrual *rules* are unit-testable
/// without a database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUsage {
    /// Set by the trusted writer, never accepted from a callback payload.
    pub source: UsageSource,
    pub model: String,
    pub effort: Option<&'static str>,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub cached_tokens: i32,
    pub reasoning_tokens: i32,
    pub cost_micro_usd: i64,
    pub was_estimated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageSource {
    Measured,
    SelfReported,
}

impl UsageSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Measured => "measured",
            Self::SelfReported => "self_reported",
        }
    }
}

impl RunUsageReport {
    /// Apply Swift `reconcileUsage`'s defaults (:1336-1348).
    ///
    /// `report == None` and `report.was_estimated == None` both resolve to
    /// **`was_estimated = true`**, which is the honest reading: a gateway that
    /// reported nothing has not measured anything, so the zero row it produces
    /// must not be presented to an operator as a measured zero. The summary
    /// surfaces that distinction as `totals.estimatedMicroUsd`.
    pub fn resolve(
        report: Option<&RunUsageReport>,
        fallback_model: &str,
        requested_effort: Option<&str>,
        profile_effort_pref: Option<&str>,
    ) -> ResolvedUsage {
        let model = report
            .and_then(|usage| usage.model.as_deref())
            .map(str::to_string)
            .unwrap_or_else(|| fallback_model.to_string());
        let effort = crate::effort::ledger_effort(
            report.and_then(|usage| usage.effort.as_deref()),
            requested_effort,
            profile_effort_pref,
            &model,
        );
        ResolvedUsage {
            source: UsageSource::SelfReported,
            effort,
            prompt_tokens: report.and_then(|usage| usage.prompt_tokens).unwrap_or(0),
            completion_tokens: report
                .and_then(|usage| usage.completion_tokens)
                .unwrap_or(0),
            cached_tokens: report.and_then(|usage| usage.cached_tokens).unwrap_or(0),
            reasoning_tokens: report.and_then(|usage| usage.reasoning_tokens).unwrap_or(0),
            cost_micro_usd: report.and_then(|usage| usage.cost_micro_usd).unwrap_or(0),
            was_estimated: match report {
                None => true,
                Some(usage) => usage.was_estimated.unwrap_or(true),
            },
            model,
        }
    }
}

/// Append the run's ledger row, unless this run already has one: the writer of an agent
/// that runs outside and reports its own usage. Our worker writes
/// [`record_attempt_usage_in_tx`] instead.
///
/// Returns `true` when this call wrote the row — the caller uses that to tell a
/// first completion from a replay. Must be called on a connection whose
/// transaction already holds the run's `FOR UPDATE` lock (see the module docs);
/// without it the `NOT EXISTS` is a TOCTOU window wide enough to double-charge.
pub async fn record_run_usage_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    usage: &ResolvedUsage,
) -> Result<bool, DbError> {
    let inserted = sqlx::query(
        "INSERT INTO usage_ledger \
           (workspace_id, run_id, agent_member_id, channel_id, model, \
            prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens, \
            cost_micro_usd, was_estimated, effort, source) \
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13 \
          WHERE NOT EXISTS ( \
            SELECT 1 FROM usage_ledger WHERE workspace_id = $1 AND run_id = $2 \
          )",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(&usage.model)
    .bind(usage.prompt_tokens)
    .bind(usage.completion_tokens)
    .bind(usage.cached_tokens)
    .bind(usage.reasoning_tokens)
    .bind(usage.cost_micro_usd)
    .bind(usage.was_estimated)
    .bind(usage.effort)
    .bind(usage.source.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(inserted.rows_affected() > 0)
}

/// What one attempt of our worker spent, and whose it was.
#[derive(Debug, Clone, Copy)]
pub struct AttemptUsage<'a> {
    /// The ledger row's own id. The writer gives it to the spend the moment it is known and keeps it for as long as
    /// it is not sure that the row is there.
    pub row: Uuid,
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub usage: &'a ResolvedUsage,
    /// How often the company says it searched the web **in this attempt**.
    pub web_search_requests: i32,
}

/// Append one row for one attempt our worker made — whatever rows the run already has, and once.
///
/// A job can be run more than once (a failure that is worth another try, a worker that died, an owner that
/// was too slow), and the company bills every time. But the same spend can also be **written** more than once: the
/// reply to a COMMIT is lost, and nobody can tell from outside whether the row is there. [`AttemptUsage::row`] can:
/// a second write of one spend finds its own row and changes nothing.
pub async fn record_attempt_usage_in_tx(
    conn: &mut PgConnection,
    spent: AttemptUsage<'_>,
) -> Result<(), DbError> {
    let usage = spent.usage;
    sqlx::query(
        "INSERT INTO usage_ledger \
           (id, workspace_id, run_id, agent_member_id, channel_id, model, \
            prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens, \
            cost_micro_usd, was_estimated, effort, source, web_search_requests) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) \
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(spent.row)
    .bind(spent.workspace_id)
    .bind(spent.run_id)
    .bind(spent.agent_member_id)
    .bind(spent.channel_id)
    .bind(&usage.model)
    .bind(usage.prompt_tokens)
    .bind(usage.completion_tokens)
    .bind(usage.cached_tokens)
    .bind(usage.reasoning_tokens)
    .bind(usage.cost_micro_usd)
    .bind(usage.was_estimated)
    .bind(usage.effort)
    .bind(usage.source.as_str())
    .bind(spent.web_search_requests.max(0))
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Append the row of a call no run was made for: the question whether the team AI should speak to what nobody called it with
/// ([`crate::dm_listen`]). It is that agent's spend like any other: its limits of a day and a month count it, and whoever reads
/// what was used sees it as one of its own. No run stands behind it, so a chain's usage does not have it.
pub async fn record_question_usage_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    usage: &ResolvedUsage,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO usage_ledger \
           (workspace_id, agent_member_id, channel_id, model, prompt_tokens, completion_tokens, cached_tokens, \
            reasoning_tokens, cost_micro_usd, was_estimated, effort, source) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(&usage.model)
    .bind(usage.prompt_tokens)
    .bind(usage.completion_tokens)
    .bind(usage.cached_tokens)
    .bind(usage.reasoning_tokens)
    .bind(usage.cost_micro_usd)
    .bind(usage.was_estimated)
    .bind(usage.effort)
    .bind(usage.source.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// summary (Swift UsageSummaryRoutes.swift)
// ---------------------------------------------------------------------------

/// `?bucket=` (Swift `UsageSummaryRoutes.Bucket`). The value is bound as a
/// parameter to `date_trunc`, never interpolated, and the enum is what makes
/// that safe — an arbitrary string can never reach the function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageBucket {
    Day,
    Week,
    Month,
}

impl UsageBucket {
    pub fn as_str(self) -> &'static str {
        match self {
            UsageBucket::Day => "day",
            UsageBucket::Week => "week",
            UsageBucket::Month => "month",
        }
    }

    pub fn parse(raw: &str) -> Option<UsageBucket> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "day" => Some(UsageBucket::Day),
            "week" => Some(UsageBucket::Week),
            "month" => Some(UsageBucket::Month),
            _ => None,
        }
    }
}

/// The validated request window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsageWindow {
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub bucket: UsageBucket,
}

/// Default lookback when `from` is omitted (Swift :106).
pub const DEFAULT_LOOKBACK_DAYS: i64 = 30;
/// Hard ceiling on the requested span (Swift :108) — a wider one is a 400.
pub const MAX_RANGE_DAYS: i64 = 93;

/// Why a window was rejected, with the Swift 400 messages verbatim.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum UsageWindowError {
    #[error("bucket must be day, week, or month")]
    UnknownBucket,
    #[error("{0} must be an ISO8601 timestamp")]
    UnparsableTimestamp(&'static str),
    #[error("from must not be later than to")]
    Inverted,
    #[error("range must not exceed 93 days")]
    TooWide,
}

/// Parse one `from`/`to` value. Accepts the three shapes Swift's
/// `ISO8601DateFormatter` option list does (:152-156): internet date-time with
/// fractional seconds, internet date-time, and a bare `yyyy-MM-dd` (midnight UTC).
fn parse_timestamp(
    raw: Option<&str>,
    label: &'static str,
) -> Result<Option<DateTime<Utc>>, UsageWindowError> {
    let Some(raw) = raw else { return Ok(None) };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if let Ok(parsed) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(Some(parsed.with_timezone(&Utc)));
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let midnight = date
            .and_hms_opt(0, 0, 0)
            .expect("00:00:00 is a valid time of day");
        return Ok(Some(Utc.from_utc_datetime(&midnight)));
    }
    Err(UsageWindowError::UnparsableTimestamp(label))
}

/// Swift `validatedWindow` (:110-137).
///
/// `now` is a parameter rather than `Utc::now()` so the defaulting and the span
/// ceiling are testable without a clock.
pub fn validated_window(
    from: Option<&str>,
    to: Option<&str>,
    bucket: Option<&str>,
    now: DateTime<Utc>,
) -> Result<UsageWindow, UsageWindowError> {
    let bucket = match bucket.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => UsageBucket::parse(raw).ok_or(UsageWindowError::UnknownBucket)?,
        None => UsageBucket::Day,
    };
    let upper = parse_timestamp(to, "to")?.unwrap_or(now);
    let lower = parse_timestamp(from, "from")?
        .unwrap_or_else(|| upper - Duration::days(DEFAULT_LOOKBACK_DAYS));
    if lower > upper {
        return Err(UsageWindowError::Inverted);
    }
    if upper - lower > Duration::days(MAX_RANGE_DAYS) {
        return Err(UsageWindowError::TooWide);
    }
    Ok(UsageWindow {
        from: lower,
        to: upper,
        bucket,
    })
}

/// Totals over the window (Swift `UsageSummaryTotalsDTO`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UsageTotals {
    pub cost_micro_usd: i64,
    /// The share of `cost_micro_usd` that came from rows the adapter did **not**
    /// measure. Surfacing it is the point: an operator must be able to tell a
    /// bill from a guess.
    pub estimated_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageBucketRow {
    pub start: DateTime<Utc>,
    pub cost_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageModelRow {
    pub model: String,
    pub cost_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageAgentRow {
    pub agent_member_id: Uuid,
    pub display_name: String,
    pub cost_micro_usd: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

/// The workspace-grain budget projection (Swift `fetchWorkspaceBudget` :308-353).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageBudget {
    pub grain: String,
    pub limit_micro_usd: i64,
    pub soft_limit_micro_usd: Option<i64>,
    pub spent_micro_usd: i64,
    pub reserved_micro_usd: i64,
    pub period_start: DateTime<Utc>,
}

/// Everything `GET …/usage/summary` answers with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageSummary {
    pub window: UsageWindow,
    pub totals: UsageTotals,
    pub buckets: Vec<UsageBucketRow>,
    pub by_model: Vec<UsageModelRow>,
    pub by_agent: Vec<UsageAgentRow>,
    pub budget: Option<UsageBudget>,
}

/// Aggregate the ledger for one workspace and window. Reads only.
///
/// The window is **inclusive on both ends** (`>= from AND <= to`) and bucket
/// boundaries are computed in UTC regardless of the database session timezone —
/// both are choices `UsageSummaryRoutes` fixed (:20-25) and both are load-bearing
/// for "does the sum of the buckets equal the total".
pub async fn usage_summary_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    window: UsageWindow,
) -> Result<UsageSummary, DbError> {
    usage_summary_visible_in_tx(conn, workspace_id, window, None).await
}

/// The same projection with every aggregate restricted to the authorized ids.
/// `None` preserves the administrator/legacy workspace response. Empty means
/// no visible agents, never "all".
pub async fn usage_summary_visible_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    window: UsageWindow,
    visible_agents: Option<&[Uuid]>,
) -> Result<UsageSummary, DbError> {
    let totals_row = sqlx::query(
        "SELECT COALESCE(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd, \
                COALESCE(sum(cost_micro_usd) FILTER (WHERE was_estimated), 0)::bigint \
                  AS estimated_micro_usd, \
                COALESCE(sum(prompt_tokens), 0)::bigint AS prompt_tokens, \
                COALESCE(sum(completion_tokens), 0)::bigint AS completion_tokens \
           FROM usage_ledger \
          WHERE workspace_id = $1 AND created_at >= $2 AND created_at <= $3 \
            AND ($4::uuid[] IS NULL OR agent_member_id = ANY($4))",
    )
    .bind(workspace_id)
    .bind(window.from)
    .bind(window.to)
    .bind(visible_agents)
    .fetch_one(&mut *conn)
    .await?;
    let totals = UsageTotals {
        cost_micro_usd: totals_row.try_get("cost_micro_usd")?,
        estimated_micro_usd: totals_row.try_get("estimated_micro_usd")?,
        prompt_tokens: totals_row.try_get("prompt_tokens")?,
        completion_tokens: totals_row.try_get("completion_tokens")?,
    };

    let bucket_rows = sqlx::query(
        "SELECT (date_trunc($4::text, created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') \
                  AS bucket_start, \
                COALESCE(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd, \
                COALESCE(sum(prompt_tokens), 0)::bigint AS prompt_tokens, \
                COALESCE(sum(completion_tokens), 0)::bigint AS completion_tokens \
           FROM usage_ledger \
          WHERE workspace_id = $1 AND created_at >= $2 AND created_at <= $3 \
            AND ($5::uuid[] IS NULL OR agent_member_id = ANY($5)) \
          GROUP BY 1 ORDER BY 1",
    )
    .bind(workspace_id)
    .bind(window.from)
    .bind(window.to)
    .bind(window.bucket.as_str())
    .bind(visible_agents)
    .fetch_all(&mut *conn)
    .await?;
    let buckets = bucket_rows
        .iter()
        .map(|row| {
            Ok(UsageBucketRow {
                start: row.try_get("bucket_start")?,
                cost_micro_usd: row.try_get("cost_micro_usd")?,
                prompt_tokens: row.try_get("prompt_tokens")?,
                completion_tokens: row.try_get("completion_tokens")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;

    let model_rows = sqlx::query(
        "SELECT model, \
                COALESCE(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd, \
                COALESCE(sum(prompt_tokens), 0)::bigint AS prompt_tokens, \
                COALESCE(sum(completion_tokens), 0)::bigint AS completion_tokens \
           FROM usage_ledger \
          WHERE workspace_id = $1 AND created_at >= $2 AND created_at <= $3 \
            AND ($4::uuid[] IS NULL OR agent_member_id = ANY($4)) \
          GROUP BY model ORDER BY cost_micro_usd DESC, model ASC",
    )
    .bind(workspace_id)
    .bind(window.from)
    .bind(window.to)
    .bind(visible_agents)
    .fetch_all(&mut *conn)
    .await?;
    let by_model = model_rows
        .iter()
        .map(|row| {
            Ok(UsageModelRow {
                model: row.try_get("model")?,
                cost_micro_usd: row.try_get("cost_micro_usd")?,
                prompt_tokens: row.try_get("prompt_tokens")?,
                completion_tokens: row.try_get("completion_tokens")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;

    let agent_rows = sqlx::query(
        "SELECT u.agent_member_id, \
                COALESCE(m.display_name, '') AS display_name, \
                COALESCE(sum(u.cost_micro_usd), 0)::bigint AS cost_micro_usd, \
                COALESCE(sum(u.prompt_tokens), 0)::bigint AS prompt_tokens, \
                COALESCE(sum(u.completion_tokens), 0)::bigint AS completion_tokens \
           FROM usage_ledger u \
           LEFT JOIN member m \
             ON m.id = u.agent_member_id AND m.workspace_id = u.workspace_id \
          WHERE u.workspace_id = $1 AND u.created_at >= $2 AND u.created_at <= $3 \
            AND ($4::uuid[] IS NULL OR u.agent_member_id = ANY($4)) \
          GROUP BY u.agent_member_id, m.display_name \
          ORDER BY cost_micro_usd DESC, u.agent_member_id ASC",
    )
    .bind(workspace_id)
    .bind(window.from)
    .bind(window.to)
    .bind(visible_agents)
    .fetch_all(&mut *conn)
    .await?;
    let by_agent = agent_rows
        .iter()
        .map(|row| {
            Ok(UsageAgentRow {
                agent_member_id: row.try_get("agent_member_id")?,
                display_name: row.try_get("display_name")?,
                cost_micro_usd: row.try_get("cost_micro_usd")?,
                prompt_tokens: row.try_get("prompt_tokens")?,
                completion_tokens: row.try_get("completion_tokens")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;

    // The tightest workspace-grain budget wins, and its OWN rolling window row
    // supplies spent/reserved — so grain, period and counters always come from
    // one budget row rather than being mixed across two.
    let budget_row = sqlx::query(
        "SELECT b.grain::text AS grain, \
                b.limit_micro_usd::bigint AS limit_micro_usd, \
                b.soft_limit_micro_usd::bigint AS soft_limit_micro_usd, \
                COALESCE(w.spent_micro_usd, 0)::bigint AS spent_micro_usd, \
                COALESCE(w.reserved_micro_usd, 0)::bigint AS reserved_micro_usd, \
                p.period_start \
           FROM budget b \
           CROSS JOIN LATERAL ( \
             SELECT to_timestamp( \
                      floor(extract(epoch from now()) / b.period_seconds) * b.period_seconds \
                    ) AS period_start \
           ) p \
           LEFT JOIN budget_window w \
             ON w.budget_id = b.id AND w.period_start = p.period_start \
          WHERE b.workspace_id = $1 AND b.grain::text = 'workspace' \
          ORDER BY b.limit_micro_usd ASC, b.id ASC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    let budget = budget_row
        .as_ref()
        .map(|row| {
            Ok::<_, sqlx::Error>(UsageBudget {
                grain: row.try_get("grain")?,
                limit_micro_usd: row.try_get("limit_micro_usd")?,
                soft_limit_micro_usd: row.try_get("soft_limit_micro_usd")?,
                spent_micro_usd: row.try_get("spent_micro_usd")?,
                reserved_micro_usd: row.try_get("reserved_micro_usd")?,
                period_start: row.try_get("period_start")?,
            })
        })
        .transpose()?;

    Ok(UsageSummary {
        window,
        totals,
        buckets,
        by_model,
        by_agent,
        budget,
    })
}

/// The budget state label (Swift `CostProjectionRoutes.limitState` :64-72,
/// reached from `UsageSummaryRoutes:346-350`).
///
/// The caller passes `observed = spent + reserved`, because a reservation is
/// money already committed even though it has not settled — a projection that
/// ignored it would report "normal" right up until the charge lands.
pub fn budget_state(
    observed_micro_usd: i64,
    soft_limit_micro_usd: Option<i64>,
    hard_limit_micro_usd: i64,
) -> &'static str {
    if observed_micro_usd >= hard_limit_micro_usd {
        return "hard_limit";
    }
    match soft_limit_micro_usd {
        Some(soft) if observed_micro_usd >= soft => "soft_limit",
        _ => "normal",
    }
}

// ---------------------------------------------------------------------------
// the A2A delegation chain's spend (B7.2)
// ---------------------------------------------------------------------------

/// What one delegation tree has cost so far.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ChainUsage {
    /// `prompt + completion + reasoning` summed over every run in the tree.
    ///
    /// `cached_tokens` is deliberately **not** added: every provider this server
    /// speaks to reports it as a *subset* of `prompt_tokens` (the part served
    /// from cache), so adding it would bill the same tokens twice and trip the
    /// ceiling early on exactly the workloads caching was supposed to make
    /// cheaper.
    pub total_tokens: i64,
    pub cost_micro_usd: i64,
    /// How many runs the tree holds, including the one asked about.
    pub run_count: i64,
}

/// How far up and down `parent_run_id` the chain walk will go.
///
/// `agent_run_depth_a2a_cap_ck` bounds a legitimate chain at depth 4, so 32 is
/// slack rather than a limit. It exists because a recursive CTE over a
/// self-referencing FK has no other structural guarantee of termination, and a
/// hung query inside the turn transaction would hold the run's row lock.
const CHAIN_WALK_LIMIT: i32 = 32;

/// The top of the chain of runs `run_id` belongs to: itself, unless another run handed it over. The way up is
/// [`chain_usage_in_tx`]'s own, so what is counted per piece of work is counted at the same place.
pub async fn chain_root_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Uuid, DbError> {
    let root = sqlx::query_scalar(
        "WITH RECURSIVE up AS ( \
             SELECT r.id, r.parent_run_id, 0 AS lvl \
               FROM agent_run r \
              WHERE r.id = $2 AND r.workspace_id = $1 \
             UNION ALL \
             SELECT r.id, r.parent_run_id, up.lvl + 1 \
               FROM agent_run r \
               JOIN up ON r.id = up.parent_run_id \
              WHERE r.workspace_id = $1 AND up.lvl < $3 \
         ) \
         SELECT id FROM up ORDER BY (parent_run_id IS NULL) DESC, lvl DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(CHAIN_WALK_LIMIT)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(root.unwrap_or(run_id))
}

/// Sum the ledger over the **whole delegation tree** `run_id` belongs to — its
/// root, and every run descended from that root.
///
/// Not "this run plus its children": the ceiling B7.2 enforces is per *root
/// trigger*, so a chain that has already fanned out sideways must be visible
/// from any run in it. The walk is therefore up to the root first
/// (`parent_run_id IS NULL`) and then down again. When the walk hits
/// [`CHAIN_WALK_LIMIT`] before finding a parentless run, the deepest ancestor it
/// did reach stands in for the root — an under-count, never an over-count, so a
/// bounded walk can only let a chain run longer, never stop one on a number it
/// did not measure.
///
/// Runs with no ledger row (queued, running, or a turn whose provider reported
/// no usage) contribute 0 through the `LEFT JOIN` rather than dropping out of
/// `run_count` — "how big is this chain" and "what has it spent" are different
/// questions and the caller may want both.
pub async fn chain_usage_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<ChainUsage, DbError> {
    let row = sqlx::query(
        "WITH RECURSIVE up AS ( \
             SELECT r.id, r.parent_run_id, 0 AS lvl \
               FROM agent_run r \
              WHERE r.id = $2 AND r.workspace_id = $1 \
             UNION ALL \
             SELECT r.id, r.parent_run_id, up.lvl + 1 \
               FROM agent_run r \
               JOIN up ON r.id = up.parent_run_id \
              WHERE r.workspace_id = $1 AND up.lvl < $3 \
         ), \
         root AS ( \
             SELECT id FROM up \
              ORDER BY (parent_run_id IS NULL) DESC, lvl DESC \
              LIMIT 1 \
         ), \
         down AS ( \
             SELECT id, 0 AS lvl FROM root \
             UNION ALL \
             SELECT r.id, down.lvl + 1 \
               FROM agent_run r \
               JOIN down ON r.parent_run_id = down.id \
              WHERE r.workspace_id = $1 AND down.lvl < $3 \
         ) \
         SELECT COALESCE(sum(u.prompt_tokens + u.completion_tokens \
                             + u.reasoning_tokens), 0)::bigint AS total_tokens, \
                COALESCE(sum(u.cost_micro_usd), 0)::bigint AS cost_micro_usd, \
                count(DISTINCT d.id)::bigint AS run_count \
           FROM down d \
           LEFT JOIN usage_ledger u ON u.run_id = d.id AND u.workspace_id = $1",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(CHAIN_WALK_LIMIT)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(ChainUsage::default());
    };
    Ok(ChainUsage {
        total_tokens: row.try_get("total_tokens").map_err(DbError::from)?,
        cost_micro_usd: row.try_get("cost_micro_usd").map_err(DbError::from)?,
        run_count: row.try_get("run_count").map_err(DbError::from)?,
    })
}

// ---------------------------------------------------------------------------
// per-company month-to-date spend ESTIMATE (#3886, ADR-0147 증보 2026-10-16)
// ---------------------------------------------------------------------------

/// One `(company, model)` bucket of this workspace's month-to-date usage.
///
/// `cost_micro_usd` is **oort's estimate**, never a provider balance: the team
/// AI worker writes `cost_micro_usd = 0` (`was_estimated = true`), so the
/// dollars are computed here, at read time, from the ledger's token columns and
/// the newest `model_pricing` row at or before each request. A ledger row that
/// does carry a measured cost wins over the computation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderModelSpend {
    /// `anthropic` | `openai` | `xai` | `openrouter` | `other` — derived from the
    /// model id shape (the ledger has no provider column): a `vendor/model` id is
    /// OpenRouter's, `claude-*` Anthropic's, `gpt-*`/`o<digit>*` OpenAI's,
    /// `grok*` xAI's.
    pub company: String,
    pub model: String,
    pub runs: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub cost_micro_usd: i64,
    /// False when no `model_pricing` row matched and no measured cost exists.
    pub priced: bool,
}

/// Month-to-date spend per `(company, model, priced)` since `since` (UTC month start).
///
/// Price match: the ledger model is lower-cased, a leading `vendor/` dropped and
/// dots turned into dashes (`anthropic/claude-sonnet-4.5` → `claude-sonnet-4-5`),
/// then the longest `model_pricing.model` that is a prefix of it wins (a dated
/// snapshot id matches its family row); a workspace row beats a global one.
/// Uncached prompt tokens are billed at the input rate, cache reads at the
/// cache-read rate (`prompt_tokens` already includes them), completion tokens at
/// the output rate. Cache *writes* are not separated in the ledger, so they are
/// billed as plain input — a slight under-estimate, labelled as an estimate.
pub async fn provider_spend_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    since: DateTime<Utc>,
) -> Result<Vec<ProviderModelSpend>, DbError> {
    let rows = sqlx::query(
        "WITH l AS ( \
           SELECT u.model, u.prompt_tokens, u.completion_tokens, u.cached_tokens, \
                  u.cost_micro_usd, u.created_at, COALESCE(u.run_id, u.id) AS run_key, \
                  CASE WHEN position('/' in u.model) > 0 THEN 'openrouter' \
                       WHEN lower(u.model) ~ '^claude' THEN 'anthropic' \
                       WHEN lower(u.model) ~ '^(gpt|o[0-9]|chatgpt|codex)' THEN 'openai' \
                       WHEN lower(u.model) ~ '^grok' THEN 'xai' \
                       ELSE 'other' END AS company, \
                  replace(regexp_replace(lower(u.model), '^[^/]+/', ''), '.', '-') AS pm \
             FROM usage_ledger u \
            WHERE u.workspace_id = $1 AND u.created_at >= $2), \
         priced AS ( \
           SELECT l.company, l.model, l.prompt_tokens, l.completion_tokens, l.run_key, \
                  CASE WHEN l.cost_micro_usd > 0 THEN l.cost_micro_usd::numeric \
                       WHEN p.id IS NOT NULL THEN \
                         GREATEST(l.prompt_tokens - l.cached_tokens, 0) * p.input_micro_usd_per_token \
                         + l.cached_tokens * p.cache_read_micro_usd_per_token \
                         + l.completion_tokens * p.output_micro_usd_per_token \
                       ELSE 0 END AS cost, \
                  (l.cost_micro_usd > 0 OR p.id IS NOT NULL) AS priced \
             FROM l LEFT JOIN LATERAL ( \
               SELECT mp.* FROM model_pricing mp \
                WHERE (mp.workspace_id IS NULL OR mp.workspace_id = $1) \
                  AND mp.currency = 'USD' AND mp.effective_from <= l.created_at \
                  AND starts_with(l.pm, mp.model) \
                ORDER BY (mp.workspace_id IS NULL) ASC, length(mp.model) DESC, \
                         mp.effective_from DESC \
                LIMIT 1) p ON true) \
         SELECT company, model, count(DISTINCT run_key)::bigint AS runs, \
                COALESCE(sum(prompt_tokens), 0)::bigint AS prompt_tokens, \
                COALESCE(sum(completion_tokens), 0)::bigint AS completion_tokens, \
                round(COALESCE(sum(cost), 0))::bigint AS cost_micro_usd, \
                priced \
           FROM priced GROUP BY company, model, priced \
          ORDER BY company ASC, cost_micro_usd DESC, model ASC",
    )
    .bind(workspace_id)
    .bind(since)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(ProviderModelSpend {
                company: row.try_get("company")?,
                model: row.try_get("model")?,
                runs: row.try_get("runs")?,
                prompt_tokens: row.try_get("prompt_tokens")?,
                completion_tokens: row.try_get("completion_tokens")?,
                cost_micro_usd: row.try_get("cost_micro_usd")?,
                priced: row.try_get("priced")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)
}

/// One price/provenance bucket. No names, owners, channels or run ids leave the
/// ledger reader. The route folds these into one row per authorized agent.
#[derive(Debug, Clone)]
pub struct AgentUsageRow {
    pub agent_member_id: Uuid,
    pub model: String,
    pub source: Option<String>,
    pub runs: i64,
    pub reported_runs: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub cached_tokens: i64,
    pub cost_micro_usd: i64,
    pub unpriced_runs: i64,
    pub estimated_runs: i64,
}

/// Read-time token × USD list price. Callback-supplied dollars never determine
/// this projection. Missing prices stay distinguishable from a priced zero.
pub async fn agent_usage_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    window: UsageWindow,
    visible_agents: &[Uuid],
) -> Result<Vec<AgentUsageRow>, DbError> {
    let rows = sqlx::query(
        "WITH priced AS ( \
           SELECT u.*, p.id AS price_id, \
                  (GREATEST(u.prompt_tokens::bigint - GREATEST(u.cached_tokens::bigint, 0), 0) * p.input_micro_usd_per_token \
                   + GREATEST(u.completion_tokens, 0)::numeric * p.output_micro_usd_per_token \
                   + LEAST(GREATEST(u.cached_tokens, 0), GREATEST(u.prompt_tokens, 0))::numeric * p.cache_read_micro_usd_per_token) AS list_cost, \
                  ((p.source_url = 'https://docs.x.ai/developers/pricing' AND u.prompt_tokens >= 200000) \
                    OR (p.source_url = 'https://x.ai/news/grok-4-fast' AND u.prompt_tokens >= 128000)) AS tier_uncertain \
             FROM usage_ledger u \
             LEFT JOIN LATERAL ( \
               SELECT mp.* FROM model_pricing mp \
                WHERE (mp.workspace_id IS NULL OR mp.workspace_id = $1) \
                  AND mp.currency = 'USD' AND mp.effective_from <= u.created_at \
                  AND starts_with(replace(regexp_replace(lower(u.model), '^[^/]+/', ''), '.', '-'), mp.model) \
                ORDER BY (mp.workspace_id IS NULL), length(mp.model) DESC, mp.effective_from DESC, mp.id \
                LIMIT 1) p ON true \
            WHERE u.workspace_id = $1 AND u.created_at >= $2 AND u.created_at <= $3 \
              AND u.agent_member_id = ANY($4)) \
         SELECT agent_member_id, model, source, count(DISTINCT COALESCE(run_id, id))::bigint AS runs, \
                count(DISTINCT COALESCE(run_id, id)) FILTER (WHERE prompt_tokens > 0 OR completion_tokens > 0 \
                    OR cached_tokens > 0 OR reasoning_tokens > 0 \
                    OR (source = 'measured' AND NOT was_estimated))::bigint AS reported_runs, \
                COALESCE(sum(GREATEST(prompt_tokens, 0)), 0)::bigint AS prompt_tokens, \
                COALESCE(sum(GREATEST(completion_tokens, 0)), 0)::bigint AS completion_tokens, \
                COALESCE(sum(LEAST(GREATEST(cached_tokens, 0), GREATEST(prompt_tokens, 0))), 0)::bigint AS cached_tokens, \
                round(COALESCE(sum(list_cost), 0))::bigint AS cost_micro_usd, \
                count(DISTINCT COALESCE(run_id, id)) FILTER (WHERE price_id IS NULL)::bigint AS unpriced_runs, \
                count(DISTINCT COALESCE(run_id, id)) FILTER (WHERE was_estimated OR tier_uncertain OR prompt_tokens < 0 OR completion_tokens < 0 \
                    OR cached_tokens < 0 OR cached_tokens > prompt_tokens)::bigint AS estimated_runs \
           FROM priced GROUP BY agent_member_id, model, source \
          ORDER BY agent_member_id, model, source",
    )
    .bind(workspace_id)
    .bind(window.from)
    .bind(window.to)
    .bind(visible_agents)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(AgentUsageRow {
                agent_member_id: row.try_get("agent_member_id")?,
                model: row.try_get("model")?,
                source: row.try_get("source")?,
                runs: row.try_get("runs")?,
                reported_runs: row.try_get("reported_runs")?,
                prompt_tokens: row.try_get("prompt_tokens")?,
                completion_tokens: row.try_get("completion_tokens")?,
                cached_tokens: row.try_get("cached_tokens")?,
                cost_micro_usd: row.try_get("cost_micro_usd")?,
                unpriced_runs: row.try_get("unpriced_runs")?,
                estimated_runs: row.try_get("estimated_runs")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)
}

// ---------------------------------------------------------------------------
// the team AI's limits (ADR-0201 증보 v3 B9, #4944)
// ---------------------------------------------------------------------------

/// What ONE agent has spent since the UTC calendar month began, as the **read-time list-price
/// estimate** of ADR-0147 증보 2026-10-30 D4 — the very figure `GET …/usage/agents` shows, because
/// it is computed by the same statement ([`agent_usage_in_tx`]). A monthly dollar limit and the
/// screen that explains it therefore cannot disagree, and the pricing rules (workspace row over
/// global, vendor prefix and dots normalised, longest prefix wins, a run on a model with no price
/// counted in `unpriced_runs` and **not** in the dollars — B9-2) live in one place.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AgentMonthSpend {
    /// Σ list-price cost of the priced runs, in micro-dollars.
    pub cost_micro_usd: i64,
    /// Runs of the month: a task of many steps writes one ledger row per step and is **one** run
    /// (`count(DISTINCT run_id)`, security review r1 L4c); a row with no run counts as its own.
    pub runs: i64,
    /// Runs whose model had no `model_pricing` row: in `runs`, not in `cost_micro_usd`.
    pub unpriced_runs: i64,
    /// Runs whose tokens or price are estimates (the figure is a lower bound, ADR-0147 D3).
    pub estimated_runs: i64,
}

/// [`AgentMonthSpend`] of `agent_member_id` in `workspace_id`, from 00:00 UTC on the first of this
/// month to now (both read from the database's clock, the one the ledger rows are stamped with).
pub async fn agent_month_spend_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<AgentMonthSpend, DbError> {
    let row = sqlx::query(
        "SELECT date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month_start, \
                now() AS now",
    )
    .fetch_one(&mut *conn)
    .await?;
    let from: DateTime<Utc> = row.try_get("month_start").map_err(DbError::from)?;
    let to: DateTime<Utc> = row.try_get("now").map_err(DbError::from)?;
    let rows = agent_usage_in_tx(
        conn,
        workspace_id,
        UsageWindow {
            from,
            to,
            bucket: UsageBucket::Month,
        },
        &[agent_member_id],
    )
    .await?;
    Ok(rows
        .iter()
        .fold(AgentMonthSpend::default(), |sum, row| AgentMonthSpend {
            cost_micro_usd: sum.cost_micro_usd.saturating_add(row.cost_micro_usd),
            runs: sum.runs + row.runs,
            unpriced_runs: sum.unpriced_runs + row.unpriced_runs,
            estimated_runs: sum.estimated_runs + row.estimated_runs,
        }))
}

/// The model of this agent's most recent ledger row — what it **actually** ran on last, which is
/// the only tenant-readable record of the model a 「기본 AI」-following agent resolved to (the row
/// that names the team's default model is instance-global and readable only after the
/// instance-operator check). Its runs say it first: a question whether it should speak at all ([`record_question_usage_in_tx`])
/// may go to another model. `None` = the agent has never been charged for a request.
pub async fn latest_ledger_model_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<String>, DbError> {
    let model: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE( \
           (SELECT model FROM usage_ledger \
             WHERE workspace_id = $1 AND agent_member_id = $2 AND run_id IS NOT NULL \
             ORDER BY created_at DESC, id DESC LIMIT 1), \
           (SELECT model FROM usage_ledger \
             WHERE workspace_id = $1 AND agent_member_id = $2 \
             ORDER BY created_at DESC, id DESC LIMIT 1))",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(model)
}

/// Does `model` have a `model_pricing` row **now**? The same match [`agent_usage_in_tx`] makes
/// (global or this workspace's row, USD, in effect, the model id lower-cased with a leading
/// `vendor/` dropped and dots turned into dashes, the row's `model` a prefix of that) — a test
/// holds the two together. A priced zero is priced; "no row" is not.
pub async fn pricing_available_for_model_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    model: &str,
) -> Result<bool, DbError> {
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM model_pricing mp \
            WHERE (mp.workspace_id IS NULL OR mp.workspace_id = $1) \
              AND mp.currency = 'USD' AND mp.effective_from <= now() \
              AND starts_with(replace(regexp_replace(lower($2), '^[^/]+/', ''), '.', '-'), mp.model))",
    )
    .bind(workspace_id)
    .bind(model)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(iso: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(iso)
            .expect("fixture timestamp parses")
            .with_timezone(&Utc)
    }

    /// A gateway that reports nothing still closes the run — with a row that says
    /// so.
    #[test]
    fn an_absent_report_resolves_to_an_estimated_zero_row() {
        let resolved = RunUsageReport::resolve(None, "hermes-agent", None, None);
        assert_eq!(
            resolved,
            ResolvedUsage {
                source: UsageSource::SelfReported,
                model: "hermes-agent".to_string(),
                effort: None,
                prompt_tokens: 0,
                completion_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                cost_micro_usd: 0,
                was_estimated: true,
            }
        );
    }

    /// `was_estimated` defaults to `true` even when a report exists but omits it:
    /// silence is not a measurement claim.
    #[test]
    fn an_unspecified_was_estimated_is_true_not_false() {
        let report = RunUsageReport {
            prompt_tokens: Some(10),
            ..RunUsageReport::default()
        };
        let resolved = RunUsageReport::resolve(Some(&report), "hermes-agent", None, None);
        assert!(resolved.was_estimated);
        assert_eq!(resolved.prompt_tokens, 10);

        let measured = RunUsageReport {
            was_estimated: Some(false),
            ..report
        };
        assert!(
            !RunUsageReport::resolve(Some(&measured), "hermes-agent", None, None).was_estimated
        );
    }

    /// The reported model wins over the agent's configured one — the ledger must
    /// record what ran, not what was configured.
    #[test]
    fn the_reported_model_overrides_the_agent_model_and_drives_the_effort_table() {
        let report = RunUsageReport {
            model: Some("hermes-fast".to_string()),
            ..RunUsageReport::default()
        };
        let resolved = RunUsageReport::resolve(Some(&report), "hermes-agent", Some("xhigh"), None);
        assert_eq!(resolved.model, "hermes-fast");
        assert_eq!(
            resolved.effort, None,
            "the requested xhigh is not supported by the model that actually ran"
        );
    }

    #[test]
    fn the_window_defaults_to_the_last_30_days_bucketed_by_day() {
        let now = at("2026-08-01T12:00:00Z");
        let window = validated_window(None, None, None, now).expect("defaults are valid");
        assert_eq!(window.to, now);
        assert_eq!(window.from, now - Duration::days(30));
        assert_eq!(window.bucket, UsageBucket::Day);
    }

    #[test]
    fn the_window_accepts_the_three_swift_timestamp_shapes() {
        let now = at("2026-08-01T12:00:00Z");
        for (raw, expected) in [
            ("2026-07-01T00:00:00Z", at("2026-07-01T00:00:00Z")),
            // Fractional seconds are preserved, not truncated: the ledger's
            // `created_at` has sub-second precision, so a boundary that rounded
            // would silently include or exclude a row.
            ("2026-07-01T00:00:00.123Z", at("2026-07-01T00:00:00.123Z")),
            // A bare date is midnight UTC.
            ("2026-07-01", at("2026-07-01T00:00:00Z")),
            // An offset is honoured, then normalized to UTC.
            ("2026-07-01T09:00:00+09:00", at("2026-07-01T00:00:00Z")),
        ] {
            let window =
                validated_window(Some(raw), None, None, now).expect("a supported ISO8601 shape");
            assert_eq!(window.from, expected, "{raw} parsed to the wrong instant");
        }
        assert_eq!(
            validated_window(Some("last tuesday"), None, None, now),
            Err(UsageWindowError::UnparsableTimestamp("from"))
        );
        assert_eq!(
            validated_window(None, Some("nope"), None, now),
            Err(UsageWindowError::UnparsableTimestamp("to"))
        );
    }

    #[test]
    fn the_window_rejects_an_inverted_or_too_wide_range() {
        let now = at("2026-08-01T12:00:00Z");
        assert_eq!(
            validated_window(Some("2026-08-02"), Some("2026-08-01"), None, now),
            Err(UsageWindowError::Inverted)
        );
        assert_eq!(
            validated_window(Some("2026-01-01"), Some("2026-08-01"), None, now),
            Err(UsageWindowError::TooWide)
        );
        // Exactly 93 days is accepted; the ceiling is inclusive.
        let to = at("2026-08-01T00:00:00Z");
        let from = to - Duration::days(MAX_RANGE_DAYS);
        assert!(
            validated_window(Some(&from.to_rfc3339()), Some(&to.to_rfc3339()), None, now).is_ok()
        );
    }

    #[test]
    fn the_bucket_is_a_closed_set() {
        let now = at("2026-08-01T12:00:00Z");
        for (raw, expected) in [
            ("day", UsageBucket::Day),
            ("WEEK", UsageBucket::Week),
            (" month ", UsageBucket::Month),
        ] {
            assert_eq!(
                validated_window(None, None, Some(raw), now)
                    .expect("a known bucket")
                    .bucket,
                expected
            );
        }
        assert_eq!(
            validated_window(None, None, Some("hour"), now),
            Err(UsageWindowError::UnknownBucket)
        );
        // An empty bucket parameter is "not supplied", not an error.
        assert_eq!(
            validated_window(None, None, Some("  "), now)
                .expect("empty means default")
                .bucket,
            UsageBucket::Day
        );
    }

    #[test]
    fn window_error_messages_match_swift() {
        assert_eq!(
            UsageWindowError::UnknownBucket.to_string(),
            "bucket must be day, week, or month"
        );
        assert_eq!(
            UsageWindowError::UnparsableTimestamp("from").to_string(),
            "from must be an ISO8601 timestamp"
        );
        assert_eq!(
            UsageWindowError::Inverted.to_string(),
            "from must not be later than to"
        );
        assert_eq!(
            UsageWindowError::TooWide.to_string(),
            "range must not exceed 93 days"
        );
    }

    /// The three labels are a wire contract (`CostProjectionRoutes.limitState`),
    /// so they are asserted by name, and each boundary is inclusive.
    #[test]
    fn budget_state_labels_and_boundaries_match_swift() {
        assert_eq!(budget_state(0, Some(80), 100), "normal");
        assert_eq!(budget_state(79, Some(80), 100), "normal");
        assert_eq!(budget_state(80, Some(80), 100), "soft_limit");
        assert_eq!(budget_state(100, Some(80), 100), "hard_limit");
        assert_eq!(budget_state(150, None, 100), "hard_limit");
        assert_eq!(budget_state(99, None, 100), "normal");
    }
}
