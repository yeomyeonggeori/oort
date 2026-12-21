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
pub use momo_auth::WorkspaceRole;
use momo_db::DbError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::github_ingress::{
    find_installation, find_repository, InstallationRecord, RepositoryRecord,
};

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

impl BranchRulesSummary {
    /// Minimum default-branch protection before signal allowlist registration (ADR-0205 A6).
    pub fn check_default_branch_protection(&self) -> Result<(), SignalRepoRegistrationRefusal> {
        use SignalRepoRegistrationRefusal as R;
        let (n, p, c) = (
            self.no_rules,
            self.pull_request_required,
            self.required_approving_review_count,
        );
        match (n, p, c) {
            (true, _, _) => Err(R::NoBranchRules),
            (_, false, _) => Err(R::PullRequestNotRequired),
            (_, _, 0) => Err(R::ApprovingReviewRequired),
            _ => Ok(()),
        }
    }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalChannelKind {
    Public,
    Private,
    Direct,
    GroupDm,
    Confidential,
}
#[derive(Debug, Clone, Copy)]
pub struct SignalRepoRegistrationCheck<'a> {
    pub workspace_id: Uuid,
    pub actor_workspace_id: Uuid,
    pub actor_role: WorkspaceRole,
    pub actor_is_human: bool,
    pub actor_active: bool,
    pub actor_in_channel: bool,
    pub channel_workspace_id: Uuid,
    pub channel_kind: SignalChannelKind,
    pub channel_archived: bool,
    pub address_revoked: bool,
    pub installation: &'a InstallationRecord,
    pub repo_installation_id: i64,
    pub repository: &'a RepositoryRecord,
    pub default_branch: &'a str,
    pub branch_rules_job: &'a GithubGateJobRow,
    pub pr_workflow_secrets_confirmed: bool,
}
/// Closed pre-registration verdict (summary facts only; never raw payloads or secrets).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SignalRepoProtectionVerdict {
    pub installation_id: i64,
    pub repo_id: i64,
    pub pull_request_required: bool,
    pub required_approving_review_count: u32,
    pub secrets_protection_confirmed: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalRepoRegistrationRefusal {
    WorkspaceMismatch,
    ActorNotPermitted,
    ActorNotInPrivateChannel,
    ChannelArchived,
    ChannelUnsupported,
    AddressRevoked,
    InstallationRevoked,
    InstallationInactive,
    InvalidTarget,
    CheckNotCompleted,
    TargetMismatch,
    NoBranchRules,
    PullRequestNotRequired,
    ApprovingReviewRequired,
    SecretsProtectionNotConfirmed,
}

#[derive(Clone, Copy)]
struct SignalActorEligibility {
    actor_active: bool,
    actor_is_human: bool,
    actor_role: WorkspaceRole,
}

fn check_signal_repo_actor(i: SignalActorEligibility) -> Result<(), SignalRepoRegistrationRefusal> {
    if !i.actor_active || !i.actor_is_human || !i.actor_role.is_admin() {
        return Err(SignalRepoRegistrationRefusal::ActorNotPermitted);
    }
    Ok(())
}

fn check_signal_repo_channel(
    channel_kind: SignalChannelKind,
    actor_in_channel: bool,
    channel_archived: bool,
    address_revoked: bool,
) -> Result<(), SignalRepoRegistrationRefusal> {
    use SignalChannelKind as K;
    use SignalRepoRegistrationRefusal as R;
    if channel_kind == K::Private && !actor_in_channel {
        return Err(R::ActorNotInPrivateChannel);
    } else if !matches!(channel_kind, K::Public | K::Private) {
        return Err(R::ChannelUnsupported);
    } else if channel_archived {
        return Err(R::ChannelArchived);
    } else if address_revoked {
        return Err(R::AddressRevoked);
    }
    Ok(())
}

/// Pure pre-registration check against a completed `branch_rules` job (ADR-0205 A6, ADR-0235 D2·S1,
/// ADR-0229 R80·R85). Zero registration, external calls, or permission grants.
pub fn evaluate_signal_repo_registration(
    i: &SignalRepoRegistrationCheck<'_>,
) -> Result<SignalRepoProtectionVerdict, SignalRepoRegistrationRefusal> {
    use SignalRepoRegistrationRefusal as R;
    let ws = i.workspace_id;
    let (inst, repo, job) = (i.installation, i.repository, i.branch_rules_job);
    if i.actor_workspace_id != ws || i.channel_workspace_id != ws {
        return Err(R::WorkspaceMismatch);
    }
    check_signal_repo_actor(SignalActorEligibility {
        actor_active: i.actor_active,
        actor_is_human: i.actor_is_human,
        actor_role: i.actor_role,
    })?;
    check_signal_repo_channel(
        i.channel_kind,
        i.actor_in_channel,
        i.channel_archived,
        i.address_revoked,
    )?;
    if inst.workspace_id.is_some_and(|w| w != ws) {
        return Err(R::WorkspaceMismatch);
    } else if inst.removed {
        return Err(R::InstallationRevoked);
    } else if inst.workspace_id.is_none()
        || inst.suspended
        || i.repo_installation_id != inst.installation_id
    {
        return Err(R::InstallationInactive);
    } else if inst.installation_id <= 0
        || repo.repo_id <= 0
        || !repository_name_is_plain(&repo.full_name)
        || !ref_is_plain(i.default_branch)
    {
        return Err(R::InvalidTarget);
    } else if job.workspace_id != ws {
        return Err(R::WorkspaceMismatch);
    } else if job.state != GithubGateJobState::Succeeded
        || job.outcome_code != Some(GithubGateOutcomeCode::Ok)
        || job.completed_at.is_none()
    {
        return Err(R::CheckNotCompleted);
    }
    match &job.input {
        GithubGateJobInput::BranchRules { repository, branch }
            if repository_name_is_plain(repository)
                && repository.eq_ignore_ascii_case(&repo.full_name)
                && ref_is_plain(branch)
                && branch == i.default_branch => {}
        _ => return Err(R::TargetMismatch),
    }
    let Some(GithubGateJobAnswer::BranchRules(summary)) = &job.answer else {
        return Err(R::CheckNotCompleted);
    };
    summary.check_default_branch_protection()?;
    if !i.pr_workflow_secrets_confirmed {
        return Err(R::SecretsProtectionNotConfirmed);
    }
    Ok(SignalRepoProtectionVerdict {
        installation_id: inst.installation_id,
        repo_id: repo.repo_id,
        pull_request_required: summary.pull_request_required,
        required_approving_review_count: summary.required_approving_review_count,
        secrets_protection_confirmed: true,
    })
}

/// Fail-closed guard for optional DB rows: any invisible row (`None`) is refused (#7951).
pub type LoadedRows<'a> = (
    &'a InstallationRecord,
    &'a RepositoryRecord,
    &'a GithubGateJobRow,
);
pub fn require_loaded_signal_repo_rows<'a>(
    inst: Option<&'a InstallationRecord>,
    repo: Option<&'a RepositoryRecord>,
    job: Option<&'a GithubGateJobRow>,
) -> Result<LoadedRows<'a>, SignalRepoRegistrationRefusal> {
    use SignalRepoRegistrationRefusal as R;
    let i = inst.ok_or(R::InstallationInactive)?;
    if i.removed {
        return Err(R::InstallationRevoked);
    }
    Ok((
        i,
        repo.ok_or(R::InstallationInactive)?,
        job.ok_or(R::CheckNotCompleted)?,
    ))
}

/// Live-DB re-verification input for [`reverify_signal_repo_registration_in_tx`] (#7951).
#[derive(Debug, Clone, Copy)]
pub struct SignalRepoRegistrationDbCheck<'a> {
    pub workspace_id: Uuid,
    pub actor_member_id: Uuid,
    pub channel_id: Uuid,
    pub address_revoked: bool,
    pub installation_id: i64,
    pub repository_full_name: &'a str,
    pub default_branch: &'a str,
    pub branch_rules_job_id: Uuid,
    pub pr_workflow_secrets_confirmed: bool,
}

/// Re-read live actor, channel, installation, repo, and `branch_rules` job in a tenant tx (#7951).
///
/// Lock order matches `file_policy.rs` / `installations.rs` / `subscriptions.rs`:
/// shared membership advisory lock -> actor check (fail-closed before locking resources) ->
/// `channel FOR SHARE` -> `channel_file_policy FOR SHARE` -> fresh channel/policy/membership read ->
/// channel/address check -> `github_app_installation FOR SHARE` -> fresh installation/repo/job read.
pub async fn reverify_signal_repo_registration_in_tx(
    conn: &mut PgConnection,
    i: &SignalRepoRegistrationDbCheck<'_>,
) -> Result<Result<SignalRepoProtectionVerdict, SignalRepoRegistrationRefusal>, DbError> {
    use SignalChannelKind as K;
    use SignalRepoRegistrationRefusal as R;
    let (ws, a, ch_id) = (i.workspace_id, i.actor_member_id, i.channel_id);
    crate::workspace::lock_membership_state_shared(conn, ws).await?;
    let qa = "SELECT m.kind::text,m.status::text,m.deleted_at IS NULL,wm.role::text \
        FROM member m JOIN workspace_membership wm ON wm.workspace_id=m.workspace_id \
         AND wm.member_id=m.id WHERE m.workspace_id=$1 AND m.id=$2";
    let act: Option<(String, String, bool, String)> = sqlx::query_as(qa)
        .bind(ws)
        .bind(a)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((k, s, alive, Some(actor_role))) =
        act.map(|(k, s, l, r)| (k, s, l, WorkspaceRole::from_db_label(&r)))
    else {
        return Ok(Err(R::ActorNotPermitted));
    };
    let actor = SignalActorEligibility {
        actor_active: s == "active" && alive,
        actor_is_human: k == "human",
        actor_role,
    };
    if let Err(e) = check_signal_repo_actor(actor) {
        return Ok(Err(e));
    }
    let locked_ch = sqlx::query("SELECT 1 FROM channel WHERE workspace_id=$1 AND id=$2 FOR SHARE")
        .bind(ws)
        .bind(ch_id)
        .fetch_optional(&mut *conn)
        .await?;
    if locked_ch.is_none() {
        return Ok(Err(R::ChannelUnsupported));
    }
    let cfp = "SELECT 1 FROM channel_file_policy WHERE workspace_id=$1 AND channel_id=$2 FOR SHARE";
    sqlx::query(cfp)
        .bind(ws)
        .bind(ch_id)
        .fetch_optional(&mut *conn)
        .await?;
    let qc = "SELECT c.kind::text,c.archived_at IS NOT NULL,\
        EXISTS(SELECT 1 FROM channel_file_policy p WHERE p.workspace_id=c.workspace_id AND p.channel_id=c.id AND p.is_confidential),\
        EXISTS(SELECT 1 FROM membership ms WHERE ms.workspace_id=c.workspace_id AND ms.channel_id=c.id AND ms.member_id=$3 AND ms.left_at IS NULL AND ms.role<>'guest') \
        FROM channel c WHERE c.workspace_id=$1 AND c.id=$2";
    let ch: Option<(String, bool, bool, bool)> = sqlx::query_as(qc)
        .bind(ws)
        .bind(ch_id)
        .bind(a)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((ck, channel_archived, conf, actor_in_channel)) = ch else {
        return Ok(Err(R::ChannelUnsupported));
    };
    let channel_kind = match (conf, ck.as_str()) {
        (true, _) => K::Confidential,
        (_, "public") => K::Public,
        (_, "private") => K::Private,
        (_, "dm") => K::Direct,
        (_, "group_dm") => K::GroupDm,
        _ => return Ok(Err(R::ChannelUnsupported)),
    };
    if let Err(e) = check_signal_repo_channel(
        channel_kind,
        actor_in_channel,
        channel_archived,
        i.address_revoked,
    ) {
        return Ok(Err(e));
    }
    sqlx::query("SELECT 1 FROM github_app_installation WHERE installation_id=$1 FOR SHARE")
        .bind(i.installation_id)
        .fetch_optional(&mut *conn)
        .await?;
    let inst = find_installation(conn, i.installation_id).await?;
    let repo = find_repository(conn, i.installation_id, i.repository_full_name).await?;
    let job = read_github_gate_job(conn, ws, i.branch_rules_job_id).await?;
    let (installation, repository, branch_rules_job) =
        match require_loaded_signal_repo_rows(inst.as_ref(), repo.as_ref(), job.as_ref()) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
    Ok(evaluate_signal_repo_registration(
        &SignalRepoRegistrationCheck {
            workspace_id: ws,
            actor_workspace_id: ws,
            actor_role,
            actor_is_human: actor.actor_is_human,
            actor_active: actor.actor_active,
            actor_in_channel,
            channel_workspace_id: ws,
            channel_kind,
            channel_archived,
            address_revoked: i.address_revoked,
            installation,
            repo_installation_id: installation.installation_id,
            repository,
            default_branch: i.default_branch,
            branch_rules_job,
            pr_workflow_secrets_confirmed: i.pr_workflow_secrets_confirmed,
        },
    ))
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

    fn sample_rows() -> (Uuid, InstallationRecord, RepositoryRecord, GithubGateJobRow) {
        let ws = Uuid::from_u128(1);
        let ts = DateTime::from_timestamp(1_760_000_000, 0).expect("t");
        let inst = InstallationRecord {
            installation_id: 42,
            account_login: "acme".into(),
            account_type: "Organization".into(),
            repository_selection: "selected".into(),
            workspace_id: Some(ws),
            suspended: false,
            removed: false,
            write_permissions_accepted: false,
        };
        let repo = RepositoryRecord {
            repo_id: 901,
            full_name: "acme/widgets".into(),
            private: true,
        };
        let job = GithubGateJobRow {
            id: Uuid::from_u128(9),
            workspace_id: ws,
            input: GithubGateJobInput::BranchRules {
                repository: "acme/widgets".into(),
                branch: "main".into(),
            },
            state: GithubGateJobState::Succeeded,
            outcome_code: Some(GithubGateOutcomeCode::Ok),
            answer: Some(GithubGateJobAnswer::BranchRules(BranchRulesSummary {
                pull_request_required: true,
                required_approving_review_count: 1,
                no_rules: false,
            })),
            created_at: ts,
            updated_at: ts,
            completed_at: Some(ts),
        };
        (ws, inst, repo, job)
    }

    fn eval_case(
        er: impl FnOnce(&mut InstallationRecord, &mut GithubGateJobRow),
        ei: impl FnOnce(&mut SignalRepoRegistrationCheck<'_>),
    ) -> Result<SignalRepoProtectionVerdict, SignalRepoRegistrationRefusal> {
        let (ws, mut inst, repo, mut job) = sample_rows();
        er(&mut inst, &mut job);
        let mut input = SignalRepoRegistrationCheck {
            workspace_id: ws,
            actor_workspace_id: ws,
            actor_role: WorkspaceRole::Admin,
            actor_is_human: true,
            actor_active: true,
            actor_in_channel: true,
            channel_workspace_id: ws,
            channel_kind: SignalChannelKind::Private,
            channel_archived: false,
            address_revoked: false,
            installation: &inst,
            repo_installation_id: 42,
            repository: &repo,
            default_branch: "main",
            branch_rules_job: &job,
            pr_workflow_secrets_confirmed: true,
        };
        ei(&mut input);
        evaluate_signal_repo_registration(&input)
    }

    type Refusal = SignalRepoRegistrationRefusal;
    fn ei(f: impl FnOnce(&mut SignalRepoRegistrationCheck<'_>), e: Refusal) {
        assert_eq!(eval_case(|_, _| {}, f), Err(e));
    }
    fn er(f: impl FnOnce(&mut InstallationRecord, &mut GithubGateJobRow), e: Refusal) {
        assert_eq!(eval_case(f, |_| {}), Err(e));
    }

    #[test]
    fn pre_registration_enforces_protection_permissions_revocation_and_target_match() {
        use GithubGateJobState as S;
        use SignalChannelKind as K;
        use SignalRepoRegistrationRefusal as R;
        use WorkspaceRole as W;
        let (o, first) = (Uuid::from_u128(2), eval_case(|_, _| {}, |_| {}));
        assert_eq!(first, eval_case(|_, _| {}, |_| {}));
        let ok = first.expect("protected branch passes");
        assert!(ok.installation_id == 42 && ok.repo_id == 901 && ok.pull_request_required);
        assert!(ok.required_approving_review_count == 1 && ok.secrets_protection_confirmed);
        let pub_fn = |i: &mut SignalRepoRegistrationCheck<'_>| {
            (i.actor_role, i.actor_in_channel, i.channel_kind) = (W::Owner, false, K::Public);
        };
        assert!(eval_case(|_, _| {}, pub_fn).is_ok());
        let no_sec = R::SecretsProtectionNotConfirmed;
        ei(|i| i.pr_workflow_secrets_confirmed = false, no_sec);
        for st in [S::Queued, S::Running, S::Failed] {
            er(|_, j| j.state = st, R::CheckNotCompleted);
        }
        er(|_, j| j.completed_at = None, R::CheckNotCompleted);
        for (p, r, n, e) in [
            (false, 0, true, R::NoBranchRules),
            (false, 2, false, R::PullRequestNotRequired),
            (true, 0, false, R::ApprovingReviewRequired),
        ] {
            let a = Some(GithubGateJobAnswer::BranchRules(BranchRulesSummary {
                pull_request_required: p,
                required_approving_review_count: r,
                no_rules: n,
            }));
            er(|_, j| j.answer = a, e);
        }
        ei(|i| i.actor_in_channel = false, R::ActorNotInPrivateChannel);
        ei(|i| i.actor_role = W::Guest, R::ActorNotPermitted);
        ei(|i| i.actor_role = W::Member, R::ActorNotPermitted);
        ei(|i| i.actor_is_human = false, R::ActorNotPermitted);
        ei(|i| i.actor_active = false, R::ActorNotPermitted);
        ei(|i| i.channel_archived = true, R::ChannelArchived);
        for k in [K::Direct, K::GroupDm, K::Confidential] {
            ei(|i| i.channel_kind = k, R::ChannelUnsupported);
        }
        ei(|i| i.address_revoked = true, R::AddressRevoked);
        ei(|i| i.repo_installation_id = 999, R::InstallationInactive);
        er(|x, _| x.removed = true, R::InstallationRevoked);
        er(|x, _| x.suspended = true, R::InstallationInactive);
        ei(|i| i.actor_workspace_id = o, R::WorkspaceMismatch);
        ei(|i| i.channel_workspace_id = o, R::WorkspaceMismatch);
        er(|x, _| x.workspace_id = Some(o), R::WorkspaceMismatch);
        er(|_, j| j.workspace_id = o, R::WorkspaceMismatch);
        let (br, tm) = (
            |r: &str, b: &str| GithubGateJobInput::BranchRules {
                repository: r.into(),
                branch: b.into(),
            },
            R::TargetMismatch,
        );
        er(|_, j| j.input = br("acme/other", "main"), tm);
        er(|_, j| j.input = br("acme/widgets", "dev"), tm);
        er(|_, j| j.input = br("acme/widgets", "Main"), tm);
        let req = require_loaded_signal_repo_rows;
        let (_, mut i, r, j) = sample_rows();
        assert!(req(Some(&i), Some(&r), Some(&j)).is_ok());
        assert_eq!(req(None, Some(&r), Some(&j)), Err(R::InstallationInactive));
        assert_eq!(req(Some(&i), None, Some(&j)), Err(R::InstallationInactive));
        assert_eq!(req(Some(&i), Some(&r), None), Err(R::CheckNotCompleted));
        i.removed = true;
        assert_eq!(req(Some(&i), None, Some(&j)), Err(R::InstallationRevoked));
    }

    #[test]
    fn reverify_checks_auth_before_resources_and_locks_channel_before_policy_and_installation() {
        use GithubGateJobState as S;
        use SignalChannelKind as K;
        use SignalRepoRegistrationRefusal as R;
        use WorkspaceRole as W;

        // Refusal precedence: actor -> private channel -> channel kind/archive -> address -> installation/job.
        assert_eq!(
            eval_case(
                |inst, job| {
                    inst.removed = true;
                    job.state = S::Failed;
                },
                |i| {
                    i.actor_role = W::Guest;
                    i.channel_kind = K::Confidential;
                    i.channel_archived = true;
                    i.address_revoked = true;
                },
            ),
            Err(R::ActorNotPermitted)
        );
        assert_eq!(
            eval_case(
                |inst, job| {
                    inst.removed = true;
                    job.state = S::Failed;
                },
                |i| {
                    i.actor_in_channel = false;
                    i.channel_archived = true;
                    i.address_revoked = true;
                },
            ),
            Err(R::ActorNotInPrivateChannel)
        );
        assert_eq!(
            eval_case(
                |inst, job| {
                    inst.removed = true;
                    job.state = S::Failed;
                },
                |i| {
                    i.channel_archived = true;
                    i.address_revoked = true;
                },
            ),
            Err(R::ChannelArchived)
        );
        assert_eq!(
            eval_case(
                |inst, job| {
                    inst.removed = true;
                    job.state = S::Failed;
                },
                |i| {
                    i.address_revoked = true;
                },
            ),
            Err(R::AddressRevoked)
        );

        // Lock and guard ordering in `reverify_signal_repo_registration_in_tx` (#7951 H1/H2/M1).
        let src = include_str!("github_gate_job.rs");
        let prod = production_half(src);
        let body = prod
            .split("pub async fn reverify_signal_repo_registration_in_tx(")
            .nth(1)
            .expect("reverify function body");
        let pos = |needle: &str| {
            body.find(needle)
                .unwrap_or_else(|| panic!("missing `{needle}` in reverify"))
        };
        let actor_check = pos("check_signal_repo_actor(");
        let ch_lock = pos("FROM channel WHERE workspace_id=$1 AND id=$2 FOR SHARE");
        let cfp_lock =
            pos("FROM channel_file_policy WHERE workspace_id=$1 AND channel_id=$2 FOR SHARE");
        let fresh_ch_read = pos("FROM channel c WHERE c.workspace_id=$1 AND c.id=$2\"");
        let ch_check = pos("check_signal_repo_channel(");
        let inst_lock = pos("FROM github_app_installation WHERE installation_id=$1 FOR SHARE");
        let inst_read = pos("find_installation(conn, i.installation_id)");
        assert!(
            actor_check < ch_lock,
            "actor check must precede channel lock"
        );
        assert!(
            ch_lock < cfp_lock,
            "channel FOR SHARE must precede cfp FOR SHARE"
        );
        assert!(
            cfp_lock < fresh_ch_read,
            "fresh channel/policy/membership read must follow both FOR SHARE locks"
        );
        assert!(
            fresh_ch_read < ch_check,
            "channel/address refusal check must follow fresh read"
        );
        assert!(
            ch_check < inst_lock,
            "channel/address refusal must precede installation lock and lookups"
        );
        assert!(
            inst_lock < inst_read,
            "github_app_installation FOR SHARE must precede fresh find_installation"
        );
    }
}
