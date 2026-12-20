//! Tenant record store (`github_signal_branch_pr`) for branches and PRs created by the worker's
//! GitHub gate (#7772, ADR-0235 D8 · D9).
//!
//! One row per `(workspace_id, signal_id, repo_id)`. Stores only branch name, PR number, expected
//! head SHA, cumulative file/byte counts, open flag and idempotency key + SHA-256 request digest
//! (never tokens, file contents or raw GitHub response text).
//!
//! Every statement takes a caller-supplied `&mut PgConnection` so `momo_db::with_tenant_tx` stays
//! the single GUC seam.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Reservation lease window while a single GitHub open/append call is in flight.
pub const SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS: i32 = 60;
/// Cumulative file ceiling per PR (ADR-0235 D8 · P4).
pub const SIGNAL_BRANCH_PR_MAX_FILES: usize = 50;
/// Cumulative byte ceiling per PR (512 KiB, ADR-0235 D8 · P4).
pub const SIGNAL_BRANCH_PR_MAX_BYTES: usize = 512 * 1024;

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
    pub in_flight_until: Option<DateTime<Utc>>,
    pub in_flight_active: bool,
}

const RECORD_PROJECTION: &str = "\
    workspace_id, signal_id, repo_id, address_id, branch_name, pr_number, \
    expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
    idempotency_key, request_digest, in_flight_until, \
    (in_flight_until IS NOT NULL AND in_flight_until > now()) AS in_flight_active";

fn decode_record(row: &sqlx::postgres::PgRow) -> Result<SignalBranchPrRecord, sqlx::Error> {
    let pr_number: Option<i64> = row.try_get("pr_number")?;
    let cumulative_files: i32 = row.try_get("cumulative_files")?;
    let cumulative_bytes: i32 = row.try_get("cumulative_bytes")?;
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
        in_flight_until: row.try_get("in_flight_until")?,
        in_flight_active: row.try_get("in_flight_active")?,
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

// ---------------------------------------------------------------------------
// Slice A: open-PR reservation, idempotency deduplication, and PR ceilings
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
    Reserved,
    AlreadyOpened(SignalBranchPrRecord),
    InFlight,
    IdempotencyConflict,
    BranchExists,
    PrLimitReached,
}

/// Atomically check idempotency, enforce address-daily and repo-open PR ceilings under canonical
/// advisory locks, and reserve the single `(workspace_id, signal_id, repo_id)` row before any
/// GitHub call.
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
        if row.pr_number.is_none() && !row.in_flight_active {
            sqlx::query(
                "DELETE FROM github_signal_branch_pr \
                  WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
                    AND pr_number IS NULL",
            )
            .bind(req.workspace_id)
            .bind(req.signal_id)
            .bind(req.repo_id)
            .execute(&mut *conn)
            .await?;
        } else if row.idempotency_key == req.idempotency_key {
            if row.request_digest != req.request_digest {
                return Ok(ReserveOpenOutcome::IdempotencyConflict);
            }
            if row.pr_number.is_some() {
                return Ok(ReserveOpenOutcome::AlreadyOpened(row));
            }
            return Ok(ReserveOpenOutcome::InFlight);
        } else {
            return Ok(ReserveOpenOutcome::BranchExists);
        }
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

    sqlx::query(
        "INSERT INTO github_signal_branch_pr ( \
            workspace_id, signal_id, repo_id, address_id, branch_name, \
            pr_number, expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
            idempotency_key, request_digest, in_flight_until \
         ) VALUES ( \
            $1, $2, $3, $4, $5, \
            NULL, NULL, 0, 0, true, \
            $6, $7, now() + make_interval(secs => $8::double precision) \
         )",
    )
    .bind(req.workspace_id)
    .bind(req.signal_id)
    .bind(req.repo_id)
    .bind(req.address_id)
    .bind(req.branch_name)
    .bind(req.idempotency_key)
    .bind(req.request_digest)
    .bind(req.in_flight_seconds)
    .execute(&mut *conn)
    .await?;

    Ok(ReserveOpenOutcome::Reserved)
}

/// Finalise an in-flight open-PR reservation once GitHub created the branch and PR.
#[allow(clippy::too_many_arguments)]
pub async fn finalize_signal_branch_pr_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    idempotency_key: &str,
    pr_number: u64,
    head_sha: &str,
    cumulative_files: usize,
    cumulative_bytes: usize,
) -> Result<bool, DbError> {
    let pr_number = i64::try_from(pr_number)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let cumulative_files = i32::try_from(cumulative_files)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let cumulative_bytes = i32::try_from(cumulative_bytes)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET pr_number = $5, expected_head_sha = $6, \
                cumulative_files = $7, cumulative_bytes = $8, \
                in_flight_until = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND idempotency_key = $4 AND pr_number IS NULL",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(idempotency_key)
    .bind(pr_number)
    .bind(head_sha)
    .bind(cumulative_files)
    .bind(cumulative_bytes)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Remove an unfinalised open-PR reservation when GitHub did not open the PR.
pub async fn release_signal_branch_pr_reservation_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    idempotency_key: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "DELETE FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND idempotency_key = $4 AND pr_number IS NULL",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(idempotency_key)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

// ---------------------------------------------------------------------------
// Slice B: follow-up commit ownership, cumulative ceiling, and head-SHA update
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimFollowUpOutcome {
    Claimed(SignalBranchPrRecord),
    AlreadyApplied(SignalBranchPrRecord),
    NotOwned,
    PrClosed,
    IdempotencyConflict,
    TooLarge,
    InFlightConflict,
}

/// Verify `(workspace_id, signal_id, repo_id)` owns `branch_name`, the PR is open, idempotency
/// matches, and cumulative counts stay within bounds; then mark the row in flight without mutating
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
    if row.idempotency_key == idempotency_key {
        if row.request_digest != request_digest {
            return Ok(ClaimFollowUpOutcome::IdempotencyConflict);
        }
        if row.pr_number.is_some() && row.expected_head_sha.is_some() {
            return Ok(ClaimFollowUpOutcome::AlreadyApplied(row));
        }
        return Ok(ClaimFollowUpOutcome::InFlightConflict);
    }
    if !row.is_open {
        return Ok(ClaimFollowUpOutcome::PrClosed);
    }
    if row.pr_number.is_none() || row.expected_head_sha.is_none() || row.in_flight_active {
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

    sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET in_flight_until = now() + make_interval(secs => $4::double precision), \
                updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(in_flight_seconds)
    .execute(&mut *conn)
    .await?;

    Ok(ClaimFollowUpOutcome::Claimed(row))
}

/// Persist the new head SHA and cumulative totals after `PATCH /git/refs` (`force: false`) succeeds.
#[allow(clippy::too_many_arguments)]
pub async fn commit_follow_up_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    expected_old_sha: &str,
    new_head_sha: &str,
    new_cumulative_files: usize,
    new_cumulative_bytes: usize,
    idempotency_key: &str,
    request_digest: &str,
) -> Result<bool, DbError> {
    let files = i32::try_from(new_cumulative_files)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let bytes = i32::try_from(new_cumulative_bytes)
        .map_err(|err| DbError::from(sqlx::Error::Decode(Box::new(err))))?;
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET expected_head_sha = $5, cumulative_files = $6, cumulative_bytes = $7, \
                idempotency_key = $8, request_digest = $9, \
                in_flight_until = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND expected_head_sha = $4 AND is_open = true",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
    .bind(expected_old_sha)
    .bind(new_head_sha)
    .bind(files)
    .bind(bytes)
    .bind(idempotency_key)
    .bind(request_digest)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Clear the in-flight marker on a rejected or failed follow-up commit without altering cumulative
/// counts or `expected_head_sha`.
pub async fn release_follow_up_claim_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    repo_id: i64,
    expected_old_sha: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE github_signal_branch_pr \
            SET in_flight_until = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND signal_id = $2 AND repo_id = $3 \
            AND expected_head_sha = $4",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(repo_id)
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
}
