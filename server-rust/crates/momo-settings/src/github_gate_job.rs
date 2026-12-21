//! Tenant delegation queue (`github_gate_job`) from the API process to the worker's single
//! GitHub gate (#7676, ADR-0205 증보 2026-12-10 §2 · 불변식 2 · 4 · ADR-0211 D6).
//!
//! Only two closed jobs may be delegated here:
//! - [`GithubGateJobInput::InstallationPermissions`] (작업 ④)
//! - [`GithubGateJobInput::BranchRules`] (작업 ③)
//!
//! Rows carry only closed inputs, closed outcome codes and closed answers — never tokens, App keys
//! or raw GitHub response text. `momo_app` holds `SELECT, INSERT` under RLS FORCE (`ws_isolation`);
//! `momo_worker` holds `SELECT, UPDATE, DELETE` to lease, complete, expire and purge completed rows
//! after [`GITHUB_GATE_JOB_RETENTION_DAYS`] (7 days).

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Default lease duration for a claimed delegation row.
pub const DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS: i32 = 30;
/// Completed rows are retained for 7 days before the worker purges them.
pub const GITHUB_GATE_JOB_RETENTION_DAYS: i32 = 7;

const MAX_REPO_PART_BYTES: usize = 100;
const MAX_REF_BYTES: usize = 255;

/// `owner/name` in GitHub's plain alphabet.
pub fn repository_name_is_plain(name: &str) -> bool {
    let part_ok = |part: &str| {
        !part.is_empty()
            && part.len() <= MAX_REPO_PART_BYTES
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    };
    match name.split_once('/') {
        Some((owner, repo)) => part_ok(owner) && part_ok(repo),
        None => false,
    }
}

/// A branch, tag or commit in a conservative alphabet (git's own rules, narrowed).
pub fn ref_is_plain(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_REF_BYTES
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'/'))
        && !raw.starts_with(['-', '/', '.'])
        && !raw.ends_with('/')
        && !raw.ends_with(".lock")
        && !raw.contains("..")
        && !raw.contains("//")
        && !raw.contains("/.")
}

/// Closed input vocabulary for API-to-worker GitHub gate delegation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GithubGateJobInput {
    InstallationPermissions { installation_id: i64 },
    BranchRules { repository: String, branch: String },
}

impl GithubGateJobInput {
    pub fn kind(&self) -> &'static str {
        match self {
            GithubGateJobInput::InstallationPermissions { .. } => "installation_permissions",
            GithubGateJobInput::BranchRules { .. } => "branch_rules",
        }
    }

    pub fn is_valid(&self) -> bool {
        match self {
            GithubGateJobInput::InstallationPermissions { installation_id } => *installation_id > 0,
            GithubGateJobInput::BranchRules { repository, branch } => {
                repository_name_is_plain(repository) && ref_is_plain(branch)
            }
        }
    }
}

/// Closed answer for `installation_permissions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstallationGrantSummary {
    pub installation_id: i64,
    pub contents: Option<String>,
    pub pull_requests: Option<String>,
    pub writes_accepted: bool,
}

/// Closed answer for `branch_rules` (ADR-0205 증보 2026-12-10 §3-2 · A6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BranchRulesSummary {
    pub pull_request_required: bool,
    pub required_approving_review_count: u32,
    pub no_rules: bool,
}

/// Closed answer written into `github_gate_job.answer` on success.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GithubGateJobAnswer {
    InstallationPermissions(InstallationGrantSummary),
    BranchRules(BranchRulesSummary),
}

impl GithubGateJobAnswer {
    pub fn to_json_value(&self) -> Value {
        match self {
            GithubGateJobAnswer::InstallationPermissions(grant) => json!({
                "installation_id": grant.installation_id,
                "contents": grant.contents,
                "pull_requests": grant.pull_requests,
                "writes_accepted": grant.writes_accepted,
            }),
            GithubGateJobAnswer::BranchRules(rules) => json!({
                "pull_request_required": rules.pull_request_required,
                "required_approving_review_count": rules.required_approving_review_count,
                "no_rules": rules.no_rules,
            }),
        }
    }

    fn from_kind_and_value(kind: &str, value: Value) -> Result<Self, sqlx::Error> {
        let decode_err = |err| sqlx::Error::Decode(Box::new(err));
        match kind {
            "installation_permissions" => serde_json::from_value(value)
                .map(GithubGateJobAnswer::InstallationPermissions)
                .map_err(decode_err),
            "branch_rules" => serde_json::from_value(value)
                .map(GithubGateJobAnswer::BranchRules)
                .map_err(decode_err),
            other => Err(sqlx::Error::Decode(
                format!("unknown github_gate_job kind: {other}").into(),
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GithubGateJobState {
    Queued,
    Running,
    Succeeded,
    Failed,
}

impl GithubGateJobState {
    fn parse(raw: &str) -> Result<Self, sqlx::Error> {
        match raw {
            "queued" => Ok(Self::Queued),
            "running" => Ok(Self::Running),
            "succeeded" => Ok(Self::Succeeded),
            "failed" => Ok(Self::Failed),
            other => Err(sqlx::Error::Decode(
                format!("unknown github_gate_job state: {other}").into(),
            )),
        }
    }
}

/// Closed outcome code stored in `github_gate_job.outcome_code`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GithubGateOutcomeCode {
    Ok,
    GateOff,
    NotConfigured,
    NotPermitted,
    InvalidInput,
    NotFound,
    TooLarge,
    Upstream,
    Unavailable,
    LeaseExpired,
}

impl GithubGateOutcomeCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::GateOff => "github_gate_off",
            Self::NotConfigured => "github_not_configured",
            Self::NotPermitted => "github_not_permitted",
            Self::InvalidInput => "github_invalid_input",
            Self::NotFound => "github_not_found",
            Self::TooLarge => "github_too_large",
            Self::Upstream => "github_upstream",
            Self::Unavailable => "github_unavailable",
            Self::LeaseExpired => "github_lease_expired",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ok" => Some(Self::Ok),
            "github_gate_off" => Some(Self::GateOff),
            "github_not_configured" => Some(Self::NotConfigured),
            "github_not_permitted" => Some(Self::NotPermitted),
            "github_invalid_input" => Some(Self::InvalidInput),
            "github_not_found" => Some(Self::NotFound),
            "github_too_large" => Some(Self::TooLarge),
            "github_upstream" => Some(Self::Upstream),
            "github_unavailable" => Some(Self::Unavailable),
            "github_lease_expired" => Some(Self::LeaseExpired),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubGateJobRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub input: GithubGateJobInput,
    pub state: GithubGateJobState,
    pub outcome_code: Option<GithubGateOutcomeCode>,
    pub answer: Option<GithubGateJobAnswer>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeasedGithubGateJob {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub input: GithubGateJobInput,
    pub lease_token: Uuid,
    pub lease_expires_at: DateTime<Utc>,
}

#[derive(Debug, thiserror::Error)]
pub enum GithubGateJobError {
    #[error("invalid github gate job input")]
    InvalidInput,
    #[error(transparent)]
    Db(#[from] DbError),
}

fn decode_input(row: &sqlx::postgres::PgRow) -> Result<GithubGateJobInput, sqlx::Error> {
    let kind: String = row.try_get("job_kind")?;
    match kind.as_str() {
        "installation_permissions" => {
            let installation_id: Option<i64> = row.try_get("installation_id")?;
            let installation_id = installation_id
                .ok_or_else(|| sqlx::Error::Decode("missing installation_id".into()))?;
            Ok(GithubGateJobInput::InstallationPermissions { installation_id })
        }
        "branch_rules" => {
            let repository: Option<String> = row.try_get("repository_full_name")?;
            let branch: Option<String> = row.try_get("branch")?;
            let (Some(repository), Some(branch)) = (repository, branch) else {
                return Err(sqlx::Error::Decode("missing repository or branch".into()));
            };
            Ok(GithubGateJobInput::BranchRules { repository, branch })
        }
        other => Err(sqlx::Error::Decode(
            format!("unknown github_gate_job kind: {other}").into(),
        )),
    }
}

/// The single server-side enqueue entry point for delegated GitHub gate checks (#7676).
/// Callers must pass a tenant-scoped `with_tenant_tx` connection (`momo_app`).
pub async fn enqueue_github_gate_job(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: &GithubGateJobInput,
) -> Result<Uuid, GithubGateJobError> {
    if !input.is_valid() {
        return Err(GithubGateJobError::InvalidInput);
    }
    let (installation_id, repository, branch) = match input {
        GithubGateJobInput::InstallationPermissions { installation_id } => {
            (Some(*installation_id), None, None)
        }
        GithubGateJobInput::BranchRules { repository, branch } => {
            (None, Some(repository.as_str()), Some(branch.as_str()))
        }
    };
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO github_gate_job \
           (workspace_id, job_kind, installation_id, repository_full_name, branch) \
         VALUES ($1, $2, $3, $4, $5) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(input.kind())
    .bind(installation_id)
    .bind(repository)
    .bind(branch)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(id)
}

/// Read one delegated job's closed status and answer inside a tenant transaction.
pub async fn read_github_gate_job(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    job_id: Uuid,
) -> Result<Option<GithubGateJobRow>, DbError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, job_kind, installation_id, repository_full_name, branch, \
                state, outcome_code, answer, created_at, updated_at, completed_at \
           FROM github_gate_job \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(job_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        let kind: String = row.try_get("job_kind")?;
        let input = decode_input(&row)?;
        let state = GithubGateJobState::parse(row.try_get::<String, _>("state")?.as_str())?;
        let raw_code: Option<String> = row.try_get("outcome_code")?;
        let outcome_code = raw_code
            .as_deref()
            .map(|code| {
                GithubGateOutcomeCode::parse(code).ok_or_else(|| {
                    sqlx::Error::Decode(format!("unknown outcome_code: {code}").into())
                })
            })
            .transpose()?;
        let raw_answer: Option<Value> = row.try_get("answer")?;
        let answer = raw_answer
            .map(|value| GithubGateJobAnswer::from_kind_and_value(&kind, value))
            .transpose()?;
        Ok::<_, sqlx::Error>(GithubGateJobRow {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            input,
            state,
            outcome_code,
            answer,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            completed_at: row.try_get("completed_at")?,
        })
    })
    .transpose()
    .map_err(DbError::from)
}

/// Claim one queued job with `FOR UPDATE SKIP LOCKED` and a fresh lease token (`momo_worker`).
pub async fn claim_github_gate_job(
    conn: &mut PgConnection,
    lease_seconds: i32,
) -> Result<Option<LeasedGithubGateJob>, DbError> {
    let clamped_secs = lease_seconds.clamp(1, 300) as f64;
    let lease_token = Uuid::new_v4();
    let row = sqlx::query(
        "WITH next_job AS ( \
           SELECT id \
             FROM github_gate_job \
            WHERE state = 'queued' \
            ORDER BY created_at, id \
            LIMIT 1 \
              FOR UPDATE SKIP LOCKED \
         ) \
         UPDATE github_gate_job j \
            SET state = 'running', \
                lease_token = $1, \
                lease_expires_at = now() + make_interval(secs => $2), \
                updated_at = now() \
           FROM next_job \
          WHERE j.id = next_job.id \
         RETURNING j.id, j.workspace_id, j.job_kind, j.installation_id, \
                   j.repository_full_name, j.branch, j.lease_token, j.lease_expires_at",
    )
    .bind(lease_token)
    .bind(clamped_secs)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        Ok::<_, sqlx::Error>(LeasedGithubGateJob {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            input: decode_input(&row)?,
            lease_token: row.try_get("lease_token")?,
            lease_expires_at: row.try_get("lease_expires_at")?,
        })
    })
    .transpose()
    .map_err(DbError::from)
}

/// Write a successful closed answer iff the row is still `running` with a matching live lease.
/// Returns `false` (0 rows updated) when the worker has lost its lease.
pub async fn complete_github_gate_job_success(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    job_id: Uuid,
    lease_token: Uuid,
    answer: &GithubGateJobAnswer,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE github_gate_job \
            SET state = 'succeeded', \
                lease_token = NULL, \
                lease_expires_at = NULL, \
                outcome_code = 'ok', \
                answer = $4, \
                completed_at = now(), \
                updated_at = now() \
          WHERE id = $1 \
            AND workspace_id = $2 \
            AND state = 'running' \
            AND lease_token = $3 \
            AND lease_expires_at > now()",
    )
    .bind(job_id)
    .bind(workspace_id)
    .bind(lease_token)
    .bind(answer.to_json_value())
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Write a closed failure code iff the row is still `running` with a matching live lease.
/// Returns `false` (0 rows updated) when the worker has lost its lease.
pub async fn complete_github_gate_job_failure(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    job_id: Uuid,
    lease_token: Uuid,
    code: GithubGateOutcomeCode,
) -> Result<bool, DbError> {
    let code = match code {
        GithubGateOutcomeCode::Ok => GithubGateOutcomeCode::Unavailable,
        other => other,
    };
    let result = sqlx::query(
        "UPDATE github_gate_job \
            SET state = 'failed', \
                lease_token = NULL, \
                lease_expires_at = NULL, \
                outcome_code = $4, \
                answer = NULL, \
                completed_at = now(), \
                updated_at = now() \
          WHERE id = $1 \
            AND workspace_id = $2 \
            AND state = 'running' \
            AND lease_token = $3 \
            AND lease_expires_at > now()",
    )
    .bind(job_id)
    .bind(workspace_id)
    .bind(lease_token)
    .bind(code.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Close any `running` job whose lease expired without a result with `github_lease_expired`.
pub async fn expire_stale_github_gate_jobs(conn: &mut PgConnection) -> Result<u64, DbError> {
    let result = sqlx::query(
        "UPDATE github_gate_job \
            SET state = 'failed', \
                lease_token = NULL, \
                lease_expires_at = NULL, \
                outcome_code = 'github_lease_expired', \
                answer = NULL, \
                completed_at = now(), \
                updated_at = now() \
          WHERE state = 'running' \
            AND lease_expires_at <= now()",
    )
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// Delete completed rows whose `completed_at` is strictly before `cutoff`.
pub async fn purge_completed_github_gate_jobs_before(
    conn: &mut PgConnection,
    cutoff: DateTime<Utc>,
    limit: i64,
) -> Result<u64, DbError> {
    let batch = limit.clamp(1, 1000);
    let result = sqlx::query(
        "WITH doomed AS ( \
           SELECT id \
             FROM github_gate_job \
            WHERE state IN ('succeeded', 'failed') \
              AND completed_at < $1 \
            ORDER BY completed_at, id \
            LIMIT $2 \
         ) \
         DELETE FROM github_gate_job j \
          USING doomed \
          WHERE j.id = doomed.id",
    )
    .bind(cutoff)
    .bind(batch)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// Delete completed rows older than `retention_days` (default [`GITHUB_GATE_JOB_RETENTION_DAYS`]).
pub async fn purge_completed_github_gate_jobs(
    conn: &mut PgConnection,
    retention_days: i32,
    limit: i64,
) -> Result<u64, DbError> {
    let cutoff = Utc::now() - chrono::Duration::days(i64::from(retention_days.max(1)));
    purge_completed_github_gate_jobs_before(conn, cutoff, limit).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    #[test]
    fn job_inputs_accept_plain_values_and_refuse_invalid_ones() {
        assert!(GithubGateJobInput::InstallationPermissions { installation_id: 1 }.is_valid());
        assert!(!GithubGateJobInput::InstallationPermissions { installation_id: 0 }.is_valid());
        assert!(!GithubGateJobInput::InstallationPermissions {
            installation_id: -5
        }
        .is_valid());
        assert!(GithubGateJobInput::BranchRules {
            repository: "acme/widgets".into(),
            branch: "release/1.2".into(),
        }
        .is_valid());
        for (repo, branch) in [
            ("acme", "main"),
            ("../x", "main"),
            ("acme/widgets", ""),
            ("acme/widgets", "a..b"),
            ("acme/widgets", "-main"),
            ("acme/widgets", "main?x=1"),
        ] {
            assert!(
                !GithubGateJobInput::BranchRules {
                    repository: repo.into(),
                    branch: branch.into(),
                }
                .is_valid(),
                "{repo}:{branch}"
            );
        }
    }

    #[test]
    fn closed_answer_rejects_unknown_fields_such_as_bypass_lists() {
        let ok = GithubGateJobAnswer::from_kind_and_value(
            "branch_rules",
            json!({
                "pull_request_required": true,
                "required_approving_review_count": 2,
                "no_rules": false,
            }),
        )
        .expect("closed branch rules");
        assert_eq!(
            ok,
            GithubGateJobAnswer::BranchRules(BranchRulesSummary {
                pull_request_required: true,
                required_approving_review_count: 2,
                no_rules: false,
            })
        );
        assert!(GithubGateJobAnswer::from_kind_and_value(
            "branch_rules",
            json!({
                "pull_request_required": true,
                "required_approving_review_count": 2,
                "no_rules": false,
                "bypass_actors": [{"actor_id": 1}],
            }),
        )
        .is_err());
    }

    fn rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if path.is_dir() {
                if name == "target" || name.starts_with('.') {
                    continue;
                }
                rust_sources(&path, out);
            } else if name.ends_with(".rs") {
                out.push(path);
            }
        }
    }

    fn production_half(text: &str) -> &str {
        text.split("#[cfg(test)]\nmod tests")
            .next()
            .expect("production half")
    }

    /// #7676 AC-8 / AC-9: in this slice, no HTTP route, agent tool or dev endpoint calls
    /// `enqueue_github_gate_job`, and the API binary names no worker GitHub endpoint.
    #[test]
    fn no_request_or_tool_can_enqueue_a_gate_job_and_api_has_zero_gate_calls() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("server-rust root");
        let mut api_files = Vec::new();
        rust_sources(&root.join("bins/momo-server/src"), &mut api_files);
        assert!(api_files.len() > 20, "walk reached api sources");
        let mut worker_files = Vec::new();
        rust_sources(&root.join("bins/momo-agent-worker/src"), &mut worker_files);
        assert!(worker_files.len() > 20, "walk reached worker sources");

        let enqueue_needle = ["enqueue_github", "_gate_job"].concat();
        for path in api_files.iter().chain(worker_files.iter()) {
            let text = std::fs::read_to_string(path).expect("read source");
            for line in production_half(&text)
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
            {
                assert!(
                    !line.contains(&enqueue_needle),
                    "{}: unexpected enqueue call site in this slice: {line}",
                    path.display()
                );
            }
        }
        for path in &api_files {
            let text = std::fs::read_to_string(path).expect("read api source");
            for line in production_half(&text)
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
            {
                for forbidden in [
                    "/rules/branches",
                    "/access_tokens",
                    "/installation/token",
                    "GithubGate",
                ] {
                    assert!(
                        !line.contains(forbidden),
                        "{}: api must not call GitHub gate endpoint ({forbidden}): {line}",
                        path.display()
                    );
                }
            }
        }
    }
}
