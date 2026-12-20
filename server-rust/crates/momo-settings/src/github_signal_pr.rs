//! Tenant record store (`github_signal_branch_pr` + `github_signal_branch_pr_request`) for
//! branches and PRs created by the worker's GitHub gate (#7772, ADR-0235 D8 · D9).
//!
//! One row per `(workspace_id, signal_id, repo_id)` in `github_signal_branch_pr`, plus one
//! append-only receipt per successful `(workspace_id, signal_id, repo_id, idempotency_key)` in
//! `github_signal_branch_pr_request`. Stores only branch name, PR number, head SHA, cumulative
//! file/byte counts, open flag, lease fencing state and idempotency key + SHA-256 request digest
//! (never tokens, file contents or raw GitHub response text).
//!
//! Every statement takes a caller-supplied `&mut PgConnection` so
//! `momo_db::with_worker_github_signal_pr_tx` (dropping to the `NOBYPASSRLS`
//! `momo_github_signal_pr_worker` role and binding `SET LOCAL app.workspace_id`) stays the single
//! RLS seam.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Reservation lease window while a single GitHub open/append step is in flight.
pub const SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS: i32 = 60;
/// Cumulative file ceiling per PR (ADR-0235 D8 · P4).
pub const SIGNAL_BRANCH_PR_MAX_FILES: usize = 50;
/// Cumulative byte ceiling per PR (512 KiB, ADR-0235 D8 · P4).
pub const SIGNAL_BRANCH_PR_MAX_BYTES: usize = 512 * 1024;
/// Operation label recorded in `github_signal_branch_pr_request` for an open-PR receipt.
pub const SIGNAL_PR_OP_OPEN: &str = "open_pr";
/// Operation label recorded in `github_signal_branch_pr_request` for a follow-up commit receipt.
pub const SIGNAL_PR_OP_FOLLOW_UP: &str = "follow_up";

/// Length-prefixed SHA-256 hex digest (64 lowercase hex chars) of a normalised request payload.
pub fn compute_request_digest(domain: &str, parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    hasher.update((domain.len() as u64).to_be_bytes());
    hasher.update(domain.as_bytes());
    hasher.update((parts.len() as u64).to_be_bytes());
    for part in parts {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part);
    }
    let bytes = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenPhase {
    Reserved,
    Uncertain,
    Finalized,
}

fn decode_open_phase(raw: &str) -> Result<OpenPhase, sqlx::Error> {
    match raw {
        "reserved" => Ok(OpenPhase::Reserved),
        "uncertain" => Ok(OpenPhase::Uncertain),
        "finalized" => Ok(OpenPhase::Finalized),
        other => Err(sqlx::Error::Decode(
            format!("unexpected github_signal_branch_pr.open_phase: {other}").into(),
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignalBranchPrRecord {
    pub workspace_id: Uuid,
    pub signal_id: Uuid,
    pub repo_id: i64,
    pub address_id: Uuid,
    pub branch_name: String,
    pub pr_number: Option<u64>,
    pub expected_head_sha: Option<String>,
    pub cumulative_files: usize,
    pub cumulative_bytes: usize,
    pub is_open: bool,
    pub idempotency_key: String,
    pub request_digest: String,
    pub open_phase: OpenPhase,
    pub lease_token: Option<Uuid>,
    pub in_flight_until: Option<DateTime<Utc>>,
    pub in_flight_active: bool,
    pub in_flight_idempotency_key: Option<String>,
    pub in_flight_request_digest: Option<String>,
    pub pending_head_sha: Option<String>,
    pub pending_files: Option<usize>,
    pub pending_bytes: Option<usize>,
}

/// Immutable per-request idempotency receipt persisted in `github_signal_branch_pr_request`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignalBranchPrRequestReceipt {
    pub workspace_id: Uuid,
    pub signal_id: Uuid,
    pub repo_id: i64,
    pub branch_name: String,
    pub idempotency_key: String,
    pub operation: String,
    pub request_digest: String,
    pub pr_number: u64,
    pub commit_sha: String,
    pub file_count: usize,
    pub cumulative_files: usize,
    pub cumulative_bytes: usize,
}

const RECORD_PROJECTION: &str = "\
    workspace_id, signal_id, repo_id, address_id, branch_name, pr_number, \
    expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
    idempotency_key, request_digest, open_phase, lease_token, in_flight_until, \
    (in_flight_until IS NOT NULL AND in_flight_until > now()) AS in_flight_active, \
    in_flight_idempotency_key, in_flight_request_digest, \
    pending_head_sha, pending_files, pending_bytes";

fn decode_record(row: &sqlx::postgres::PgRow) -> Result<SignalBranchPrRecord, sqlx::Error> {
    let pr_number: Option<i64> = row.try_get("pr_number")?;
    let cumulative_files: i32 = row.try_get("cumulative_files")?;
    let cumulative_bytes: i32 = row.try_get("cumulative_bytes")?;
    let open_phase_raw: String = row.try_get("open_phase")?;
    let pending_files: Option<i32> = row.try_get("pending_files")?;
    let pending_bytes: Option<i32> = row.try_get("pending_bytes")?;
    Ok(SignalBranchPrRecord {
        workspace_id: row.try_get("workspace_id")?,
        signal_id: row.try_get("signal_id")?,
        repo_id: row.try_get("repo_id")?,
        address_id: row.try_get("address_id")?,
        branch_name: row.try_get("branch_name")?,
        pr_number: pr_number.and_then(|n| u64::try_from(n).ok()),
        expected_head_sha: row.try_get("expected_head_sha")?,
        cumulative_files: usize::try_from(cumulative_files).unwrap_or(0),
        cumulative_bytes: usize::try_from(cumulative_bytes).unwrap_or(0),
        is_open: row.try_get("is_open")?,
        idempotency_key: row.try_get("idempotency_key")?,
        request_digest: row.try_get("request_digest")?,
        open_phase: decode_open_phase(&open_phase_raw)?,
        lease_token: row.try_get("lease_token")?,
        in_flight_until: row.try_get("in_flight_until")?,
        in_flight_active: row.try_get("in_flight_active")?,
        in_flight_idempotency_key: row.try_get("in_flight_idempotency_key")?,
        in_flight_request_digest: row.try_get("in_flight_request_digest")?,
        pending_head_sha: row.try_get("pending_head_sha")?,
        pending_files: pending_files.and_then(|n| usize::try_from(n).ok()),
        pending_bytes: pending_bytes.and_then(|n| usize::try_from(n).ok()),
    })
}

fn decode_receipt(
    row: &sqlx::postgres::PgRow,
) -> Result<SignalBranchPrRequestReceipt, sqlx::Error> {
    let pr_number: i64 = row.try_get("pr_number")?;
    let pr_number = u64::try_from(pr_number).map_err(|err| sqlx::Error::Decode(Box::new(err)))?;
    let file_count: i32 = row.try_get("file_count")?;
    let cumulative_files: i32 = row.try_get("cumulative_files")?;
    let cumulative_bytes: i32 = row.try_get("cumulative_bytes")?;
    Ok(SignalBranchPrRequestReceipt {
        workspace_id: row.try_get("workspace_id")?,
        signal_id: row.try_get("signal_id")?,
        repo_id: row.try_get("repo_id")?,
        branch_name: row.try_get("branch_name")?,
        idempotency_key: row.try_get("idempotency_key")?,
        operation: row.try_get("operation")?,
        request_digest: row.try_get("request_digest")?,
        pr_number,
        commit_sha: row.try_get("commit_sha")?,
        file_count: usize::try_from(file_count).unwrap_or(0),
        cumulative_files: usize::try_from(cumulative_files).unwrap_or(0),
        cumulative_bytes: usize::try_from(cumulative_bytes).unwrap_or(0),
    })
}

/// Read the recorded branch · PR row for `(workspace_id, signal_id, repo_id)`.
pub async fn read_signal_branch_pr_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
) -> Result<Option<SignalBranchPrRecord>, DbError> {
    let sql = format!(
        "SELECT {RECORD_PROJECTION} FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(signal_id)
        .bind(repo_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_record)
        .transpose()
        .map_err(DbError::from)
}

/// Read the recorded per-request idempotency receipt for
/// `(workspace_id, signal_id, repo_id, idempotency_key)`.
pub async fn read_signal_branch_pr_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    idempotency_key: &str,
) -> Result<Option<SignalBranchPrRequestReceipt>, DbError> {
    let row = sqlx::query(
        "SELECT r.workspace_id, r.signal_id, r.repo_id, p.branch_name, \
                r.idempotency_key, r.operation, r.request_digest, \
                r.pr_number, r.commit_sha, r.file_count, \
                r.cumulative_files, r.cumulative_bytes \
           FROM github_signal_branch_pr_request r \
           JOIN github_signal_branch_pr p \
             ON p.workspace_id = r.workspace_id \
            AND p.signal_id = r.signal_id \
            AND p.repo_id = r.repo_id \
          WHERE r.workspace_id = $1 AND r.signal_id = $2 AND r.repo_id = $3 \
            AND r.idempotency_key = $4",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(idempotency_key)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref()
        .map(decode_receipt)
        .transpose()
        .map_err(DbError::from)
}

// ---------------------------------------------------------------------------
// Slice A: open-PR reservation, lease fencing, recovery, and PR ceilings
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct ReserveOpenRequest<'a> {
    pub workspace_id: Uuid,
    pub signal_id: Uuid,
    pub repo_id: i64,
    pub address_id: Uuid,
    pub branch_name: &'a str,
    pub idempotency_key: &'a str,
    pub request_digest: &'a str,
    pub in_flight_seconds: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReserveOpenOutcome {
    /// Fresh reservation inserted; caller owns `lease_token`.
    Reserved { lease_token: Uuid },
    /// Existing unfinalised/uncertain reservation reclaimed in-place with a new fencing
    /// `lease_token`. The row stays counted in PR limits throughout recovery.
    Recover {
        lease_token: Uuid,
        open_phase: OpenPhase,
        pending_head_sha: Option<String>,
        pending_files: Option<usize>,
        pending_bytes: Option<usize>,
    },
    /// Matching `open_pr` receipt already committed (even after later follow-up commits).
    AlreadyOpened(SignalBranchPrRequestReceipt),
    /// Another worker holds an active lease for the same key and digest.
    InFlight,
    /// Same idempotency key presented with a different payload or cross-operation reuse.
    IdempotencyConflict,
    /// A PR (or another key's active/uncertain reservation) already owns `(ws, signal, repo)`.
    BranchExists,
    /// Address daily (5) or repository open (10) signal PR ceiling reached.
    PrLimitReached,
}

/// Atomically check per-request receipts, enforce address-daily and repo-open PR ceilings under
/// canonical advisory locks, and reserve (or reclaim for recovery) the single
/// `(workspace_id, signal_id, repo_id)` row with a fresh fencing `lease_token`.
pub async fn reserve_signal_branch_pr_in_tx<F>(
    conn: &mut PgConnection,
    req: &ReserveOpenRequest<'_>,
    within_limits: F,
) -> Result<ReserveOpenOutcome, DbError>
where
    F: FnOnce(i64, i64) -> bool,
{
    let addr_lock = format!(
        "oort.gh_signal_pr.addr:{}:{}",
        req.workspace_id, req.address_id
    );
    let repo_lock = format!(
        "oort.gh_signal_pr.repo:{}:{}",
        req.workspace_id, req.repo_id
    );
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&addr_lock)
        .execute(&mut *conn)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&repo_lock)
        .execute(&mut *conn)
        .await?;

    if let Some(receipt) = read_signal_branch_pr_request_in_tx(
        conn,
        req.workspace_id,
        req.signal_id,
        req.repo_id,
        req.idempotency_key,
    )
    .await?
    {
        if receipt.operation == SIGNAL_PR_OP_OPEN && receipt.request_digest == req.request_digest {
            return Ok(ReserveOpenOutcome::AlreadyOpened(receipt));
        }
        return Ok(ReserveOpenOutcome::IdempotencyConflict);
    }

    let select_sql = format!(
        "SELECT {RECORD_PROJECTION} FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 FOR UPDATE"
    );
    let existing = sqlx::query(&select_sql)
        .bind(req.workspace_id)
        .bind(req.signal_id)
        .bind(req.repo_id)
        .fetch_optional(&mut *conn)
        .await?
        .as_ref()
        .map(decode_record)
        .transpose()?;

    if let Some(row) = existing {
        if row.pr_number.is_some() {
            if row.idempotency_key == req.idempotency_key
                && row.request_digest != req.request_digest
            {
                return Ok(ReserveOpenOutcome::IdempotencyConflict);
            }
            return Ok(ReserveOpenOutcome::BranchExists);
        }
        if row.in_flight_active {
            if row.idempotency_key == req.idempotency_key {
                if row.request_digest != req.request_digest {
                    return Ok(ReserveOpenOutcome::IdempotencyConflict);
                }
                return Ok(ReserveOpenOutcome::InFlight);
            }
            return Ok(ReserveOpenOutcome::BranchExists);
        }
        // Unfinalised row whose lease expired or was parked uncertain.
        if row.idempotency_key == req.idempotency_key {
            if row.request_digest != req.request_digest {
                return Ok(ReserveOpenOutcome::IdempotencyConflict);
            }
            let new_lease = Uuid::new_v4();
            sqlx::query(
                "UPDATE github_signal_branch_pr \
                    SET lease_token = $4, \
                        in_flight_until = now() + make_interval(secs => $5::double precision), \
                        in_flight_idempotency_key = $6, \
                        in_flight_request_digest = $7, \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
                    AND pr_number IS NULL",
            )
            .bind(req.workspace_id)
            .bind(req.signal_id)
            .bind(req.repo_id)
            .bind(new_lease)
            .bind(req.in_flight_seconds)
            .bind(req.idempotency_key)
            .bind(req.request_digest)
            .execute(&mut *conn)
            .await?;
            return Ok(ReserveOpenOutcome::Recover {
                lease_token: new_lease,
                open_phase: row.open_phase,
                pending_head_sha: row.pending_head_sha,
                pending_files: row.pending_files,
                pending_bytes: row.pending_bytes,
            });
        }
        // A different key arrived for the same (workspace, signal, repo):
        // never delete an uncertain row (GitHub may already have opened a PR).
        if row.open_phase == OpenPhase::Uncertain {
            return Ok(ReserveOpenOutcome::BranchExists);
        }
        // Expired `reserved` row never dispatched `CreateRef`/`CreatePull`, so it can safely be
        // replaced by the new key; the old worker's stale lease_token will fence before any ref
        // or PR write.
        sqlx::query(
            "DELETE FROM github_signal_branch_pr \
              WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
                AND pr_number IS NULL AND open_phase = 'reserved'",
        )
        .bind(req.workspace_id)
        .bind(req.signal_id)
        .bind(req.repo_id)
        .execute(&mut *conn)
        .await?;
    }

    let address_last_day: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND address_id = $2 \
            AND created_at >= now() - interval '24 hours'",
    )
    .bind(req.workspace_id)
    .bind(req.address_id)
    .fetch_one(&mut *conn)
    .await?;

    let repo_open: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND repo_id = $2 AND is_open = true",
    )
    .bind(req.workspace_id)
    .bind(req.repo_id)
    .fetch_one(&mut *conn)
    .await?;

    if !within_limits(address_last_day, repo_open) {
        return Ok(ReserveOpenOutcome::PrLimitReached);
    }

    let lease_token = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO github_signal_branch_pr ( \
            workspace_id, signal_id, repo_id, address_id, branch_name, \
            pr_number, expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
            idempotency_key, request_digest, open_phase, lease_token, in_flight_until, \
            in_flight_idempotency_key, in_flight_request_digest \
         ) VALUES ( \
            $1, $2, $3, $4, $5, \
            NULL, NULL, 0, 0, true, \
            $6, $7, 'reserved', $8, now() + make_interval(secs => $9::double precision), \
            $6, $7 \
         )",
    )
    .bind(req.workspace_id)
    .bind(req.signal_id)
    .bind(req.repo_id)
    .bind(req.address_id)
    .bind(req.branch_name)
    .bind(req.idempotency_key)
    .bind(req.request_digest)
    .bind(lease_token)
    .bind(req.in_flight_seconds)
    .execute(&mut *conn)
    .await?;

    Ok(ReserveOpenOutcome::Reserved { lease_token })
}

/// Transition a leased open-PR reservation to `open_phase = 'uncertain'`, persist the pending
/// commit SHA and file/byte totals, and extend `in_flight_until` immediately before dispatching
/// `CreateRef` / `CreatePull`. Fenced by `lease_token`: returns `Ok(false)` if another worker
/// already took over the reservation.
#[allow(clippy::too_many_arguments)]
pub async fn mark_open_dispatching_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
    pending_head_sha: &str,
    pending_files: usize,
    pending_bytes: usize,
    in_flight_seconds: i32,
) -> Result<bool, DbError> {
    let files = i32::try_from(pending_files)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let bytes = i32::try_from(pending_bytes)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET open_phase = 'uncertain', \
                pending_head_sha = $5, \
                pending_files = $6, \
                pending_bytes = $7, \
                in_flight_until = now() + make_interval(secs => $8::double precision), \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND pr_number IS NULL",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(pending_head_sha)
    .bind(files)
    .bind(bytes)
    .bind(in_flight_seconds)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Finalise an in-flight open-PR reservation once GitHub confirmed (or recovery discovered) the
/// branch and PR, and insert the immutable `open_pr` receipt in the same transaction. Fenced by
/// `lease_token`: a stale worker whose lease was superseded affects 0 rows and writes 0 receipts.
#[allow(clippy::too_many_arguments)]
pub async fn finalize_signal_branch_pr_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
    idempotency_key: &str,
    request_digest: &str,
    pr_number: u64,
    head_sha: &str,
    file_count: usize,
    effective_bytes: usize,
    is_open: bool,
) -> Result<bool, DbError> {
    let pr_number = i64::try_from(pr_number)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let files = i32::try_from(file_count)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let bytes = i32::try_from(effective_bytes)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET pr_number = $5, \
                expected_head_sha = $6, \
                cumulative_files = $7, \
                cumulative_bytes = $8, \
                is_open = $9, \
                open_phase = 'finalized', \
                lease_token = NULL, \
                in_flight_until = NULL, \
                in_flight_idempotency_key = NULL, \
                in_flight_request_digest = NULL, \
                pending_head_sha = NULL, \
                pending_files = NULL, \
                pending_bytes = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND pr_number IS NULL",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(pr_number)
    .bind(head_sha)
    .bind(files)
    .bind(bytes)
    .bind(is_open)
    .execute(&mut *conn)
    .await?;
    if result.rows_affected() != 1 {
        return Ok(false);
    }
    sqlx::query(
        "INSERT INTO github_signal_branch_pr_request ( \
            workspace_id, signal_id, repo_id, idempotency_key, operation, \
            request_digest, pr_number, commit_sha, file_count, \
            cumulative_files, cumulative_bytes \
         ) VALUES ( \
            $1, $2, $3, $4, $5, \
            $6, $7, $8, $9, \
            $9, $10 \
         )",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(idempotency_key)
    .bind(SIGNAL_PR_OP_OPEN)
    .bind(request_digest)
    .bind(pr_number)
    .bind(head_sha)
    .bind(files)
    .bind(bytes)
    .execute(&mut *conn)
    .await?;
    Ok(true)
}

/// Remove an unfinalised open-PR reservation ONLY when PR creation failure is certain (no PR was
/// opened on GitHub). Fenced by `lease_token` so a stale worker cannot delete a reclaimed row.
pub async fn release_signal_branch_pr_reservation_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "DELETE FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND pr_number IS NULL",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Park an unfinalised open-PR reservation in `open_phase = 'uncertain'` and clear only the active
/// lease (`lease_token`, `in_flight_until`) when GitHub's outcome is uncertain. The row stays in
/// `github_signal_branch_pr` (`is_open = true`), so daily and open PR ceilings continue to count
/// it while the next retry can immediately reclaim and recover the same row. Fenced by
/// `lease_token`.
pub async fn release_uncertain_open_lease_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET open_phase = 'uncertain', \
                lease_token = NULL, \
                in_flight_until = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND pr_number IS NULL",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

// ---------------------------------------------------------------------------
// Slice B: follow-up commit ownership, per-request receipts, cumulative ceiling,
//          lease fencing, and head-SHA update
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimFollowUpOutcome {
    Claimed {
        record: SignalBranchPrRecord,
        lease_token: Uuid,
    },
    Recover {
        record: SignalBranchPrRecord,
        lease_token: Uuid,
        pending_head_sha: String,
        pending_files: usize,
        pending_bytes: usize,
    },
    AlreadyApplied(SignalBranchPrRequestReceipt),
    NotOwned,
    PrClosed,
    IdempotencyConflict,
    TooLarge,
    InFlightConflict,
}

/// Verify `(workspace_id, signal_id, repo_id)` owns `branch_name`, check per-request idempotency
/// receipts (preserved across all prior open + follow-up commits), verify the PR is open and
/// cumulative counts stay within bounds, then acquire a fenced `lease_token` without mutating
/// cumulative totals or `expected_head_sha`.
#[allow(clippy::too_many_arguments)]
pub async fn claim_follow_up_commit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    branch_name: &str,
    idempotency_key: &str,
    request_digest: &str,
    added_files: usize,
    min_added_bytes: usize,
    in_flight_seconds: i32,
) -> Result<ClaimFollowUpOutcome, DbError> {
    let select_sql = format!(
        "SELECT {RECORD_PROJECTION} FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 FOR UPDATE"
    );
    let Some(row) = sqlx::query(&select_sql)
        .bind(workspace_id)
        .bind(signal_id)
        .bind(repo_id)
        .fetch_optional(&mut *conn)
        .await?
        .as_ref()
        .map(decode_record)
        .transpose()?
    else {
        return Ok(ClaimFollowUpOutcome::NotOwned);
    };

    if row.branch_name != branch_name {
        return Ok(ClaimFollowUpOutcome::NotOwned);
    }

    if let Some(receipt) =
        read_signal_branch_pr_request_in_tx(conn, workspace_id, signal_id, repo_id, idempotency_key)
            .await?
    {
        if receipt.operation == SIGNAL_PR_OP_FOLLOW_UP && receipt.request_digest == request_digest {
            return Ok(ClaimFollowUpOutcome::AlreadyApplied(receipt));
        }
        return Ok(ClaimFollowUpOutcome::IdempotencyConflict);
    }

    if row.idempotency_key == idempotency_key {
        return Ok(ClaimFollowUpOutcome::IdempotencyConflict);
    }

    if !row.is_open {
        return Ok(ClaimFollowUpOutcome::PrClosed);
    }
    if row.pr_number.is_none() || row.expected_head_sha.is_none() {
        return Ok(ClaimFollowUpOutcome::InFlightConflict);
    }
    if row.in_flight_active {
        if row.in_flight_idempotency_key.as_deref() == Some(idempotency_key)
            && row.in_flight_request_digest.as_deref() != Some(request_digest)
        {
            return Ok(ClaimFollowUpOutcome::IdempotencyConflict);
        }
        return Ok(ClaimFollowUpOutcome::InFlightConflict);
    }

    if let Some(pending_sha) = row.pending_head_sha.clone() {
        if row.in_flight_idempotency_key.as_deref() == Some(idempotency_key) {
            if row.in_flight_request_digest.as_deref() != Some(request_digest) {
                return Ok(ClaimFollowUpOutcome::IdempotencyConflict);
            }
            let pending_files = row.pending_files.unwrap_or(added_files);
            let pending_bytes = row.pending_bytes.unwrap_or(min_added_bytes);
            let new_lease = Uuid::new_v4();
            sqlx::query(
                "UPDATE github_signal_branch_pr \
                    SET lease_token = $4, \
                        in_flight_until = now() + make_interval(secs => $5::double precision), \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3",
            )
            .bind(workspace_id)
            .bind(signal_id)
            .bind(repo_id)
            .bind(new_lease)
            .bind(in_flight_seconds)
            .execute(&mut *conn)
            .await?;
            return Ok(ClaimFollowUpOutcome::Recover {
                record: row,
                lease_token: new_lease,
                pending_head_sha: pending_sha,
                pending_files,
                pending_bytes,
            });
        }
        return Ok(ClaimFollowUpOutcome::InFlightConflict);
    }

    if row
        .cumulative_files
        .checked_add(added_files)
        .is_none_or(|total| total > SIGNAL_BRANCH_PR_MAX_FILES)
        || row
            .cumulative_bytes
            .checked_add(min_added_bytes)
            .is_none_or(|total| total > SIGNAL_BRANCH_PR_MAX_BYTES)
    {
        return Ok(ClaimFollowUpOutcome::TooLarge);
    }

    let lease_token = Uuid::new_v4();
    sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET lease_token = $4, \
                in_flight_until = now() + make_interval(secs => $5::double precision), \
                in_flight_idempotency_key = $6, \
                in_flight_request_digest = $7, \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(in_flight_seconds)
    .bind(idempotency_key)
    .bind(request_digest)
    .execute(&mut *conn)
    .await?;

    Ok(ClaimFollowUpOutcome::Claimed {
        record: row,
        lease_token,
    })
}

/// Persist the pending commit SHA and file/byte delta and renew `in_flight_until` immediately
/// before dispatching `PATCH /git/refs/heads/oort/signal/…`. Fenced by `lease_token`.
#[allow(clippy::too_many_arguments)]
pub async fn mark_follow_up_dispatching_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
    expected_old_sha: &str,
    pending_head_sha: &str,
    pending_files: usize,
    pending_bytes: usize,
    in_flight_seconds: i32,
) -> Result<bool, DbError> {
    let files = i32::try_from(pending_files)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let bytes = i32::try_from(pending_bytes)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET pending_head_sha = $6, \
                pending_files = $7, \
                pending_bytes = $8, \
                in_flight_until = now() + make_interval(secs => $9::double precision), \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND expected_head_sha = $5 AND is_open = true",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(expected_old_sha)
    .bind(pending_head_sha)
    .bind(files)
    .bind(bytes)
    .bind(in_flight_seconds)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Persist the new head SHA and cumulative totals after `PATCH /git/refs` (`force: false`)
/// succeeds (or recovery confirms it landed), and insert the immutable `follow_up` receipt in the
/// same transaction without overwriting the parent row's open-PR key/digest. Fenced by
/// `lease_token`.
#[allow(clippy::too_many_arguments)]
pub async fn commit_follow_up_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
    expected_old_sha: &str,
    new_head_sha: &str,
    added_files: usize,
    new_cumulative_files: usize,
    new_cumulative_bytes: usize,
    pr_number: u64,
    idempotency_key: &str,
    request_digest: &str,
) -> Result<bool, DbError> {
    let pr_number = i64::try_from(pr_number)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let added = i32::try_from(added_files)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let files = i32::try_from(new_cumulative_files)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let bytes = i32::try_from(new_cumulative_bytes)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET expected_head_sha = $6, \
                cumulative_files = $7, \
                cumulative_bytes = $8, \
                lease_token = NULL, \
                in_flight_until = NULL, \
                in_flight_idempotency_key = NULL, \
                in_flight_request_digest = NULL, \
                pending_head_sha = NULL, \
                pending_files = NULL, \
                pending_bytes = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND expected_head_sha = $5 AND is_open = true",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(expected_old_sha)
    .bind(new_head_sha)
    .bind(files)
    .bind(bytes)
    .execute(&mut *conn)
    .await?;
    if result.rows_affected() != 1 {
        return Ok(false);
    }
    sqlx::query(
        "INSERT INTO github_signal_branch_pr_request ( \
            workspace_id, signal_id, repo_id, idempotency_key, operation, \
            request_digest, pr_number, commit_sha, file_count, \
            cumulative_files, cumulative_bytes \
         ) VALUES ( \
            $1, $2, $3, $4, $5, \
            $6, $7, $8, $9, \
            $10, $11 \
         )",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(idempotency_key)
    .bind(SIGNAL_PR_OP_FOLLOW_UP)
    .bind(request_digest)
    .bind(pr_number)
    .bind(new_head_sha)
    .bind(added)
    .bind(files)
    .bind(bytes)
    .execute(&mut *conn)
    .await?;
    Ok(true)
}

/// Clear the in-flight marker on a definitely-failed follow-up commit without altering cumulative
/// counts or `expected_head_sha`. Fenced by `lease_token`.
pub async fn release_follow_up_claim_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
    expected_old_sha: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET lease_token = NULL, \
                in_flight_until = NULL, \
                in_flight_idempotency_key = NULL, \
                in_flight_request_digest = NULL, \
                pending_head_sha = NULL, \
                pending_files = NULL, \
                pending_bytes = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND expected_head_sha = $5",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(expected_old_sha)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Clear only the active lease (`lease_token`, `in_flight_until`) when `PATCH /git/refs` outcome
/// is uncertain, keeping `in_flight_idempotency_key`, `in_flight_request_digest` and `pending_*`
/// so the next retry of the same key can inspect the branch head and recover cleanly. Fenced by
/// `lease_token`.
pub async fn release_uncertain_follow_up_lease_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    lease_token: Uuid,
    expected_old_sha: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET lease_token = NULL, \
                in_flight_until = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND lease_token = $4 AND expected_head_sha = $5",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(lease_token)
    .bind(expected_old_sha)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_digest_is_domain_separated_and_length_prefixed() {
        let a = compute_request_digest("open", &[b"ab", b"c"]);
        let b = compute_request_digest("open", &[b"a", b"bc"]);
        let c = compute_request_digest("append", &[b"ab", b"c"]);
        assert_eq!(a.len(), 64);
        assert!(a
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')));
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_eq!(a, compute_request_digest("open", &[b"ab", b"c"]));
    }

    #[test]
    fn open_phase_decoder_accepts_known_states_and_rejects_unknown() {
        assert_eq!(decode_open_phase("reserved").unwrap(), OpenPhase::Reserved);
        assert_eq!(
            decode_open_phase("uncertain").unwrap(),
            OpenPhase::Uncertain
        );
        assert_eq!(
            decode_open_phase("finalized").unwrap(),
            OpenPhase::Finalized
        );
        assert!(decode_open_phase("deleted").is_err());
        assert!(decode_open_phase("").is_err());
    }
}
