//! The worker's single GitHub gate (ADR-0205 증보 2026-12-10 §2-3, ADR-0235 D8 · D9).
//!
//! **The only place in the Rust tree that opens the GitHub App's private key.** The api binary
//! never does (`momo_settings::github_app`'s walk fails the PR that adds a second opener), and
//! no other worker module does. What the gate does is a closed list ([`GateJob`]); this slice
//! opens three of ADR-0205's four:
//!
//! | job | GitHub calls | credential |
//! |---|---|---|
//! | [`GateJob::InstallationPermissions`] (작업 ④) | `GET /app/installations/{id}` | the App JWT only — no installation token is minted |
//! | [`GateJob::RepoRead`] (작업 ①) | mint → `GET /repos/{owner}/{repo}/contents/{path}` → revoke | an installation token narrowed to **one repository · `contents: read`**, revoked right after the read on every path |
//! | [`GateJob::BranchRules`] (작업 ③) | mint → `GET /repos/{owner}/{repo}/rules/branches/{branch}` → revoke | an installation token narrowed to **one repository · `metadata: read`**, revoked right after the read on every path |
//!
//! ## What holds
//!
//! 1. **One host, through the egress guard, no redirects.** Every request is built from the fixed
//!    [`GITHUB_API_BASE`] by one function ([`Endpoint`] is the closed list of four endpoints) on a
//!    client [`momo_egress::EgressGuard::client`] built: guarded resolver, no redirect, no proxy.
//!    [`GithubGate::for_mock_github`] exists for the loopback mock in tests; production code names
//!    only [`GithubGate::production`] (a walk in this file's tests).
//! 2. **Secrets stay inside.** The PEM, the App JWT and the installation token live in private types
//!    whose `Debug` is `<redacted>`. No error, log line, audit row or answer carries one, and no
//!    error carries GitHub's response text. Token handling assumes no fixed length (GitHub's
//!    installation tokens are variable-length since 2026-04).
//! 3. **The read door has a switch, off by default.** [`REPO_READ_SWITCH_ENV`] opens it only on an
//!    exact `1` (ADR-0235 D9 ③). Shut, a read is refused before any database read or GitHub call
//!    (its audit line is still written).
//! 4. **Workspace before key.** The installation (or the repository's installation) must be linked to
//!    the caller's workspace, not suspended, not removed — one closed code for every miss, so an
//!    unknown, unlinked, foreign or removed installation look the same. A job that needs the write
//!    grant also needs the installation's stored 「승인됨」 (none in this slice does).
//! 5. **One audit line per call through the gate** (`github.gate.<job>`, schema
//!    `momo.github_gate.audit.v1`): the run, the installation, the repository (id and name), the
//!    outcome code and the byte count. Never a path, never file content, never a credential. If
//!    the line cannot be written the call is refused.
//! 6. **No write to the stored grant.** The permission check returns what GitHub answered; it does
//!    not touch `github_app_installation` (reconciling the stored value is a later slice).
//!
//! Nothing in the turn loop calls this module yet: wiring the read into a signal run's tools is the
//! signal-run slice.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_egress::{EgressGuard, HostLookup, SystemLookup};
use momo_settings::github_app::{permissions_grant_both_writes, read_sealed_app_key};
use momo_settings::github_gate_job::{
    claim_github_gate_job, complete_github_gate_job_failure, complete_github_gate_job_success,
    expire_stale_github_gate_jobs, purge_completed_github_gate_jobs, ref_is_plain,
    repository_name_is_plain, GithubGateJobAnswer, GithubGateJobInput, GithubGateOutcomeCode,
};
pub use momo_settings::github_gate_job::{
    BranchRulesSummary, InstallationGrantSummary as InstallationGrant,
    DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS, GITHUB_GATE_JOB_RETENTION_DAYS,
};
use momo_settings::github_ingress::{
    find_installation, find_repository, list_workspace_installations, InstallationRecord,
    RepositoryRecord,
};
use momo_settings::EgressPolicy;
use serde::Serialize;
use serde_json::{json, Value};
use uuid::Uuid;

/// The one origin the gate talks to.
pub const GITHUB_API_BASE: &str = "https://api.github.com";

/// The repository-read door's switch (ADR-0235 D9 ③, 처음 값 꺼짐). Open only on an exact `1`.
pub const REPO_READ_SWITCH_ENV: &str = "OORT_GITHUB_REPO_READ";

/// The largest file the read door hands back (1 MiB). Larger is [`GateRefusal::TooLarge`].
pub const MAX_REPO_FILE_BYTES: usize = 1024 * 1024;

/// A JSON answer from the App endpoints (installation, access token) is a few hundred bytes.
const MAX_API_JSON_BYTES: usize = 64 * 1024;
/// An installation token longer than this is not one.
const MAX_TOKEN_BYTES: usize = 8 * 1024;
const MAX_PATH_BYTES: usize = 1024;
/// The App JWT: issued a minute in the past (clock drift), valid nine minutes (GitHub's ceiling is ten).
const APP_JWT_BACKDATE_SECS: i64 = 60;
const APP_JWT_LIFETIME_SECS: i64 = 9 * 60;
const GITHUB_API_VERSION: &str = "2022-11-28";
const USER_AGENT: &str = "oort-github-gate";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
const AUDIT_SCHEMA: &str = "momo.github_gate.audit.v1";

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

/// The gate's two operator inputs: the App sealing key and the read door's switch.
pub struct GithubGateConfig {
    master_key: Option<String>,
    repo_read_enabled: bool,
}

impl GithubGateConfig {
    pub fn new(master_key: Option<String>, repo_read_enabled: bool) -> GithubGateConfig {
        GithubGateConfig {
            master_key: master_key.filter(|key| !key.trim().is_empty()),
            repo_read_enabled,
        }
    }

    /// `GITHUB_APP_MASTER_KEY` and [`REPO_READ_SWITCH_ENV`].
    pub fn from_env() -> GithubGateConfig {
        GithubGateConfig::new(
            std::env::var("GITHUB_APP_MASTER_KEY").ok(),
            repo_read_switch_on(std::env::var(REPO_READ_SWITCH_ENV).ok().as_deref()),
        )
    }

    pub fn repo_read_enabled(&self) -> bool {
        self.repo_read_enabled
    }
}

impl fmt::Debug for GithubGateConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GithubGateConfig")
            .field("master_key_configured", &self.master_key.is_some())
            .field("repo_read_enabled", &self.repo_read_enabled)
            .finish()
    }
}

/// Only an exact `1` opens the read door — not `true`, not ` 1`, not `01`.
fn repo_read_switch_on(raw: Option<&str>) -> bool {
    raw == Some("1")
}

// ---------------------------------------------------------------------------
// the closed job list
// ---------------------------------------------------------------------------

/// Who is asking: the workspace the call runs for and, when it is an agent run, which run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateCaller {
    pub workspace_id: Uuid,
    pub run_id: Option<Uuid>,
}

/// What the gate does. Closed: a new job is a new variant here, its own narrowed grant and its own
/// tests.
#[derive(Debug, Clone)]
pub enum GateJob {
    /// 작업 ④: what GitHub says this installation holds. App JWT only.
    InstallationPermissions { installation_id: i64 },
    /// 작업 ①: one file of one repository the caller's workspace can see.
    RepoRead(RepoReadInput),
    /// 작업 ③: active rules on one branch of one repository (`metadata: read` only).
    BranchRules(BranchRulesInput),
}

impl GateJob {
    fn kind(&self) -> &'static str {
        match self {
            GateJob::InstallationPermissions { .. } => "installation_permissions",
            GateJob::RepoRead(_) => "repo_read",
            GateJob::BranchRules(_) => "branch_rules",
        }
    }

    /// Does the job need the installation's write grant? None of these three jobs does; the
    /// branch · PR door will, and [`admit`] already refuses a write job on a 「아직」 installation.
    fn needs_write(&self) -> bool {
        match self {
            GateJob::InstallationPermissions { .. }
            | GateJob::RepoRead(_)
            | GateJob::BranchRules(_) => false,
        }
    }
}

/// A branch rules check's whole input: the repository and one branch name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchRulesInput {
    /// `owner/name`.
    pub repository: String,
    pub branch: String,
}

/// A read's whole input: the repository, the path and (optional) a branch, tag or commit.
#[derive(Clone)]
pub struct RepoReadInput {
    /// `owner/name`.
    pub repository: String,
    pub path: String,
    pub git_ref: Option<String>,
}

impl fmt::Debug for RepoReadInput {
    // The path is the caller's text; it is not printed.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RepoReadInput")
            .field("repository", &self.repository)
            .field("path_len", &self.path.len())
            .field("git_ref_set", &self.git_ref.is_some())
            .finish()
    }
}

#[derive(Debug)]
pub enum GateAnswer {
    Permissions(InstallationGrant),
    File(RepoFile),
    BranchRules(BranchRulesSummary),
}

/// One file's bytes. `Debug` prints the repository and the length, never the content.
pub struct RepoFile {
    pub repository: String,
    pub bytes: Vec<u8>,
}

impl fmt::Debug for RepoFile {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RepoFile")
            .field("repository", &self.repository)
            .field("len", &self.bytes.len())
            .finish()
    }
}

/// Why the gate said no. Closed codes only — never GitHub's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateRefusal {
    /// The read door's switch is off.
    Off,
    /// No sealing key, no registered App, or the key does not open it.
    NotConfigured,
    /// Not this workspace's installation or repository (unknown, unlinked, foreign, suspended,
    /// removed), or a write job on an installation whose write grant is 「아직」.
    NotPermitted,
    /// A repository name, path or ref the gate does not take.
    InvalidInput,
    /// No file at that path (a directory is not a file).
    NotFound,
    /// Over [`MAX_REPO_FILE_BYTES`].
    TooLarge,
    /// GitHub answered something the gate does not take (a redirect included).
    Upstream,
    /// The egress guard refused, GitHub did not answer, or the database / audit line failed.
    Unavailable,
}

impl GateRefusal {
    pub fn code(self) -> &'static str {
        self.to_outcome_code().as_str()
    }

    pub fn to_outcome_code(self) -> GithubGateOutcomeCode {
        match self {
            GateRefusal::Off => GithubGateOutcomeCode::GateOff,
            GateRefusal::NotConfigured => GithubGateOutcomeCode::NotConfigured,
            GateRefusal::NotPermitted => GithubGateOutcomeCode::NotPermitted,
            GateRefusal::InvalidInput => GithubGateOutcomeCode::InvalidInput,
            GateRefusal::NotFound => GithubGateOutcomeCode::NotFound,
            GateRefusal::TooLarge => GithubGateOutcomeCode::TooLarge,
            GateRefusal::Upstream => GithubGateOutcomeCode::Upstream,
            GateRefusal::Unavailable => GithubGateOutcomeCode::Unavailable,
        }
    }
}

// ---------------------------------------------------------------------------
// secrets in transit (private: nothing outside this file can hold one)
// ---------------------------------------------------------------------------

struct AppKey {
    app_id: i64,
    pem: String,
}

impl fmt::Debug for AppKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "AppKey {{ app_id: {}, pem: <redacted> }}",
            self.app_id
        )
    }
}

struct AppJwt(String);

impl fmt::Debug for AppJwt {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("AppJwt(<redacted>)")
    }
}

struct InstallationToken(String);

impl fmt::Debug for InstallationToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("InstallationToken(<redacted>)")
    }
}

#[derive(Serialize)]
struct AppJwtClaims {
    iat: i64,
    exp: i64,
    iss: String,
}

impl AppKey {
    fn sign_jwt(&self, now: i64) -> Result<AppJwt, GateRefusal> {
        let key = jsonwebtoken::EncodingKey::from_rsa_pem(self.pem.as_bytes())
            .map_err(|_| GateRefusal::NotConfigured)?;
        let claims = AppJwtClaims {
            iat: now - APP_JWT_BACKDATE_SECS,
            exp: now + APP_JWT_LIFETIME_SECS,
            iss: self.app_id.to_string(),
        };
        jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256),
            &claims,
            &key,
        )
        .map(AppJwt)
        .map_err(|_| GateRefusal::NotConfigured)
    }
}

// ---------------------------------------------------------------------------
// the closed endpoint list
// ---------------------------------------------------------------------------

/// Every GitHub endpoint the gate calls. Requests are built only from these, by [`GithubGate::send`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Endpoint {
    Installation,
    AccessTokens,
    Contents,
    BranchRules,
    RevokeToken,
}

impl Endpoint {
    #[cfg(test)]
    const ALL: [Endpoint; 5] = [
        Endpoint::Installation,
        Endpoint::AccessTokens,
        Endpoint::Contents,
        Endpoint::BranchRules,
        Endpoint::RevokeToken,
    ];

    fn method(self) -> reqwest::Method {
        match self {
            Endpoint::Installation | Endpoint::Contents | Endpoint::BranchRules => {
                reqwest::Method::GET
            }
            Endpoint::AccessTokens => reqwest::Method::POST,
            Endpoint::RevokeToken => reqwest::Method::DELETE,
        }
    }

    #[cfg(test)]
    fn template(self) -> &'static str {
        match self {
            Endpoint::Installation => "/app/installations/{installation_id}",
            Endpoint::AccessTokens => "/app/installations/{installation_id}/access_tokens",
            Endpoint::Contents => "/repos/{owner}/{repo}/contents/{path}",
            Endpoint::BranchRules => "/repos/{owner}/{repo}/rules/branches/{branch}",
            Endpoint::RevokeToken => "/installation/token",
        }
    }
}

/// What a request's path is built from. Every piece is pushed as its own percent-encoded segment,
/// so no value can add a segment, a query or a fragment.
struct Target<'a> {
    installation_id: i64,
    repository: Option<(&'a str, &'a str)>,
    path: &'a [String],
    branch: Option<&'a str>,
    git_ref: Option<&'a str>,
}

impl<'a> Target<'a> {
    fn installation(installation_id: i64) -> Target<'a> {
        Target {
            installation_id,
            repository: None,
            path: &[],
            branch: None,
            git_ref: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadScope {
    Contents,
    Metadata,
}

enum Credential<'a> {
    App(&'a AppJwt),
    Installation(&'a InstallationToken),
}

impl Credential<'_> {
    fn bearer(&self) -> String {
        match self {
            Credential::App(jwt) => format!("Bearer {}", jwt.0),
            Credential::Installation(token) => format!("Bearer {}", token.0),
        }
    }
}

// ---------------------------------------------------------------------------
// the gate
// ---------------------------------------------------------------------------

/// What one call's audit line says (filled as the call learns it).
#[derive(Default)]
struct Trail {
    installation_id: Option<i64>,
    repo_id: Option<i64>,
    repository: Option<String>,
    bytes: Option<usize>,
}

pub struct GithubGate {
    pool: PgPool,
    config: GithubGateConfig,
    base: reqwest::Url,
    client: Option<reqwest::Client>,
    guard: EgressGuard,
    timeout: Duration,
}

impl fmt::Debug for GithubGate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GithubGate")
            .field("config", &self.config)
            .field("base", &self.base.as_str())
            .finish_non_exhaustive()
    }
}

impl GithubGate {
    /// `https://api.github.com` under the default (public-addresses-only) egress policy.
    pub fn production(pool: PgPool, config: GithubGateConfig) -> GithubGate {
        GithubGate::build(
            pool,
            config,
            GITHUB_API_BASE,
            EgressPolicy::default(),
            Arc::new(SystemLookup),
        )
    }

    /// **Tests only**: a loopback mock GitHub. Production code names only [`GithubGate::production`].
    pub fn for_mock_github(
        pool: PgPool,
        config: GithubGateConfig,
        base: &str,
        policy: EgressPolicy,
        lookup: Arc<dyn HostLookup>,
    ) -> GithubGate {
        GithubGate::build(pool, config, base, policy, lookup)
    }

    fn build(
        pool: PgPool,
        config: GithubGateConfig,
        base: &str,
        policy: EgressPolicy,
        lookup: Arc<dyn HostLookup>,
    ) -> GithubGate {
        let timeout = DEFAULT_TIMEOUT;
        let guard = EgressGuard::new(policy, lookup, timeout);
        let client = guard
            .client(
                reqwest::Client::builder()
                    .timeout(timeout)
                    .connect_timeout(timeout.min(Duration::from_secs(5))),
            )
            .map_err(|_| tracing::warn!("github gate: client build failed"))
            .ok();
        let base = reqwest::Url::parse(base.trim_end_matches('/'))
            .unwrap_or_else(|_| reqwest::Url::parse(GITHUB_API_BASE).expect("fixed origin"));
        GithubGate {
            pool,
            config,
            base,
            client,
            guard,
            timeout,
        }
    }

    /// The one entry point. Every call — answered or refused — leaves exactly one audit line; a call
    /// whose line cannot be written is refused.
    pub async fn run(&self, caller: &GateCaller, job: GateJob) -> Result<GateAnswer, GateRefusal> {
        let kind = job.kind();
        let needs_write = job.needs_write();
        let mut trail = Trail::default();
        let outcome = match job {
            GateJob::InstallationPermissions { installation_id } => self
                .installation_permissions(caller, installation_id, needs_write, &mut trail)
                .await
                .map(GateAnswer::Permissions),
            GateJob::RepoRead(input) => self
                .repo_read(caller, &input, needs_write, &mut trail)
                .await
                .map(GateAnswer::File),
            GateJob::BranchRules(input) => self
                .branch_rules(caller, &input, needs_write, &mut trail)
                .await
                .map(GateAnswer::BranchRules),
        };
        let code = match &outcome {
            Ok(_) => "ok",
            Err(refusal) => refusal.code(),
        };
        if self.audit(caller, kind, code, &trail).await.is_err() {
            return Err(GateRefusal::Unavailable);
        }
        outcome
    }

    async fn installation_permissions(
        &self,
        caller: &GateCaller,
        installation_id: i64,
        needs_write: bool,
        trail: &mut Trail,
    ) -> Result<InstallationGrant, GateRefusal> {
        trail.installation_id = Some(installation_id);
        let record = {
            let mut conn = self.pool.acquire().await.map_err(|_| unavailable("db"))?;
            find_installation(&mut conn, installation_id)
                .await
                .map_err(|_| unavailable("db"))?
        };
        admit(record.as_ref(), caller.workspace_id, needs_write)?;
        let key = self.app_key().await?;
        let jwt = key.sign_jwt(chrono::Utc::now().timestamp())?;
        drop(key);
        let response = self
            .send(
                Endpoint::Installation,
                &Target::installation(installation_id),
                Credential::App(&jwt),
                None,
                "application/vnd.github+json",
            )
            .await?;
        let body = match response.status().as_u16() {
            200 => read_json(response).await?,
            404 => return Err(GateRefusal::NotPermitted),
            _ => return Err(GateRefusal::Upstream),
        };
        if body.get("id").and_then(Value::as_i64) != Some(installation_id) {
            return Err(GateRefusal::Upstream);
        }
        let permissions = body.get("permissions");
        let level = |name: &str| {
            permissions
                .and_then(|permissions| permissions.get(name))
                .and_then(Value::as_str)
                .filter(|level| matches!(*level, "read" | "write" | "admin"))
                .map(str::to_string)
        };
        Ok(InstallationGrant {
            installation_id,
            contents: level("contents"),
            pull_requests: level("pull_requests"),
            writes_accepted: permissions_grant_both_writes(permissions),
        })
    }

    async fn repo_read(
        &self,
        caller: &GateCaller,
        input: &RepoReadInput,
        needs_write: bool,
        trail: &mut Trail,
    ) -> Result<RepoFile, GateRefusal> {
        if !self.config.repo_read_enabled {
            return Err(GateRefusal::Off);
        }
        if !repository_name_is_plain(&input.repository) {
            return Err(GateRefusal::InvalidInput);
        }
        let path = normalize_repo_path(&input.path)?;
        let git_ref = match input.git_ref.as_deref() {
            None => None,
            Some(raw) if ref_is_plain(raw) => Some(raw),
            Some(_) => return Err(GateRefusal::InvalidInput),
        };
        let (installation, repository) = self
            .locate_repository(caller.workspace_id, &input.repository)
            .await?;
        admit(Some(&installation), caller.workspace_id, needs_write)?;
        trail.installation_id = Some(installation.installation_id);
        trail.repo_id = Some(repository.repo_id);
        trail.repository = Some(repository.full_name.clone());
        let Some((owner, name)) = repository.full_name.split_once('/') else {
            return Err(GateRefusal::InvalidInput);
        };

        let key = self.app_key().await?;
        let jwt = key.sign_jwt(chrono::Utc::now().timestamp())?;
        drop(key);
        let token = self
            .mint_read_token(
                installation.installation_id,
                repository.repo_id,
                ReadScope::Contents,
                &jwt,
            )
            .await?;
        drop(jwt);
        let read = self
            .read_file(
                &token,
                &Target {
                    installation_id: installation.installation_id,
                    repository: Some((owner, name)),
                    path: &path,
                    branch: None,
                    git_ref,
                },
            )
            .await;
        // Every path after a mint revokes — a failed or oversized read included.
        self.revoke(&token).await;
        drop(token);
        let bytes = read?;
        trail.bytes = Some(bytes.len());
        Ok(RepoFile {
            repository: repository.full_name,
            bytes,
        })
    }

    async fn branch_rules(
        &self,
        caller: &GateCaller,
        input: &BranchRulesInput,
        needs_write: bool,
        trail: &mut Trail,
    ) -> Result<BranchRulesSummary, GateRefusal> {
        if !repository_name_is_plain(&input.repository) || !ref_is_plain(&input.branch) {
            return Err(GateRefusal::InvalidInput);
        }
        let (installation, repository) = self
            .locate_repository(caller.workspace_id, &input.repository)
            .await?;
        admit(Some(&installation), caller.workspace_id, needs_write)?;
        trail.installation_id = Some(installation.installation_id);
        trail.repo_id = Some(repository.repo_id);
        trail.repository = Some(repository.full_name.clone());
        let Some((owner, name)) = repository.full_name.split_once('/') else {
            return Err(GateRefusal::InvalidInput);
        };

        let key = self.app_key().await?;
        let jwt = key.sign_jwt(chrono::Utc::now().timestamp())?;
        drop(key);
        let token = self
            .mint_read_token(
                installation.installation_id,
                repository.repo_id,
                ReadScope::Metadata,
                &jwt,
            )
            .await?;
        drop(jwt);
        let checked = self
            .read_branch_rules(
                &token,
                &Target {
                    installation_id: installation.installation_id,
                    repository: Some((owner, name)),
                    path: &[],
                    branch: Some(&input.branch),
                    git_ref: None,
                },
            )
            .await;
        // Every path after a mint revokes — a failed or malformed answer included.
        self.revoke(&token).await;
        drop(token);
        checked
    }

    /// Close any `running` delegated jobs whose lease expired without a result.
    pub async fn expire_stale_delegated_jobs(&self) -> Result<u64, DbError> {
        let mut conn = self.pool.acquire().await?;
        expire_stale_github_gate_jobs(&mut conn).await
    }

    /// Purge completed delegated rows older than `retention_days`.
    pub async fn purge_completed_delegated_jobs(
        &self,
        retention_days: i32,
        limit: i64,
    ) -> Result<u64, DbError> {
        let mut conn = self.pool.acquire().await?;
        purge_completed_github_gate_jobs(&mut conn, retention_days, limit).await
    }

    /// Claim one queued delegated job, run it through the gate, and write the closed outcome only
    /// if this worker still holds the matching live lease (ADR-0211 D6).
    pub async fn process_one_delegated_job(&self, lease_seconds: i32) -> Result<bool, DbError> {
        let claimed = {
            let mut conn = self.pool.acquire().await?;
            claim_github_gate_job(&mut conn, lease_seconds).await?
        };
        let Some(leased) = claimed else {
            return Ok(false);
        };
        let caller = GateCaller {
            workspace_id: leased.workspace_id,
            run_id: None,
        };
        let job = match leased.input {
            GithubGateJobInput::InstallationPermissions { installation_id } => {
                GateJob::InstallationPermissions { installation_id }
            }
            GithubGateJobInput::BranchRules { repository, branch } => {
                GateJob::BranchRules(BranchRulesInput { repository, branch })
            }
        };
        let outcome = self.run(&caller, job).await;
        let mut conn = self.pool.acquire().await?;
        match outcome {
            Ok(GateAnswer::Permissions(grant)) => {
                let _ = complete_github_gate_job_success(
                    &mut conn,
                    leased.workspace_id,
                    leased.id,
                    leased.lease_token,
                    &GithubGateJobAnswer::InstallationPermissions(grant),
                )
                .await?;
            }
            Ok(GateAnswer::BranchRules(summary)) => {
                let _ = complete_github_gate_job_success(
                    &mut conn,
                    leased.workspace_id,
                    leased.id,
                    leased.lease_token,
                    &GithubGateJobAnswer::BranchRules(summary),
                )
                .await?;
            }
            Ok(GateAnswer::File(_)) => {
                let _ = complete_github_gate_job_failure(
                    &mut conn,
                    leased.workspace_id,
                    leased.id,
                    leased.lease_token,
                    GithubGateOutcomeCode::Unavailable,
                )
                .await?;
            }
            Err(refusal) => {
                let _ = complete_github_gate_job_failure(
                    &mut conn,
                    leased.workspace_id,
                    leased.id,
                    leased.lease_token,
                    refusal.to_outcome_code(),
                )
                .await?;
            }
        }
        Ok(true)
    }

    /// The caller's workspace's installation that sees `repository`. Every miss is one code.
    async fn locate_repository(
        &self,
        workspace_id: Uuid,
        repository: &str,
    ) -> Result<(InstallationRecord, RepositoryRecord), GateRefusal> {
        let mut conn = self.pool.acquire().await.map_err(|_| unavailable("db"))?;
        let installations = list_workspace_installations(&mut conn, workspace_id)
            .await
            .map_err(|_| unavailable("db"))?;
        for installation in installations {
            if installation.workspace_id != Some(workspace_id)
                || installation.suspended
                || installation.removed
            {
                continue;
            }
            if let Some(found) =
                find_repository(&mut conn, installation.installation_id, repository)
                    .await
                    .map_err(|_| unavailable("db"))?
            {
                return Ok((installation, found));
            }
        }
        Err(GateRefusal::NotPermitted)
    }

    async fn app_key(&self) -> Result<AppKey, GateRefusal> {
        let Some(master_key) = self.config.master_key.as_deref() else {
            return Err(GateRefusal::NotConfigured);
        };
        let sealed = {
            let mut conn = self.pool.acquire().await.map_err(|_| unavailable("db"))?;
            read_sealed_app_key(&mut conn)
                .await
                .map_err(|_| unavailable("db"))?
                .ok_or(GateRefusal::NotConfigured)?
        };
        // The one place in the Rust tree that opens the PEM (ADR-0205 증보 2026-12-10 invariant 2).
        let pem = momo_settings::github_app::open_github_pem(sealed.sealed_pem(), master_key)
            .map_err(|_| {
                tracing::warn!(
                    "github gate: the App key could not be opened with GITHUB_APP_MASTER_KEY"
                );
                GateRefusal::NotConfigured
            })?;
        Ok(AppKey {
            app_id: sealed.app_id,
            pem,
        })
    }

    /// `POST /app/installations/{id}/access_tokens` with exactly one repository and the job's
    /// single read permission (`contents: read` or `metadata: read`). A grant wider than asked is
    /// revoked and refused.
    async fn mint_read_token(
        &self,
        installation_id: i64,
        repo_id: i64,
        scope: ReadScope,
        jwt: &AppJwt,
    ) -> Result<InstallationToken, GateRefusal> {
        let body = narrowed_read_grant(repo_id, scope);
        let response = self
            .send(
                Endpoint::AccessTokens,
                &Target::installation(installation_id),
                Credential::App(jwt),
                Some(&body),
                "application/vnd.github+json",
            )
            .await?;
        let answer = match response.status().as_u16() {
            201 => read_json(response).await?,
            404 | 422 => return Err(GateRefusal::NotPermitted),
            _ => return Err(GateRefusal::Upstream),
        };
        let token = answer
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| {
                !token.is_empty()
                    && token.len() <= MAX_TOKEN_BYTES
                    && token.bytes().all(|byte| byte.is_ascii_graphic())
            })
            .map(|token| InstallationToken(token.to_string()))
            .ok_or(GateRefusal::Upstream)?;
        // Belt and braces: GitHub grants at most what was asked; a wider grant means the narrowing
        // did not take, and the token goes back unused.
        let grant_narrowed = answer
            .get("permissions")
            .and_then(Value::as_object)
            .is_some_and(|permissions| {
                !permissions.is_empty()
                    && permissions.iter().all(|(name, level)| {
                        level.as_str() == Some("read")
                            && match scope {
                                ReadScope::Contents => {
                                    matches!(name.as_str(), "contents" | "metadata")
                                }
                                ReadScope::Metadata => name == "metadata",
                            }
                    })
            });
        if !grant_narrowed {
            self.revoke(&token).await;
            return Err(GateRefusal::Upstream);
        }
        Ok(token)
    }

    async fn read_branch_rules(
        &self,
        token: &InstallationToken,
        target: &Target<'_>,
    ) -> Result<BranchRulesSummary, GateRefusal> {
        let response = self
            .send(
                Endpoint::BranchRules,
                target,
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await?;
        let body = match response.status().as_u16() {
            200 => read_json(response).await?,
            404 => return Err(GateRefusal::NotFound),
            _ => return Err(GateRefusal::Upstream),
        };
        parse_branch_rules(&body)
    }

    async fn read_file(
        &self,
        token: &InstallationToken,
        target: &Target<'_>,
    ) -> Result<Vec<u8>, GateRefusal> {
        let mut response = self
            .send(
                Endpoint::Contents,
                target,
                Credential::Installation(token),
                None,
                "application/vnd.github.raw+json",
            )
            .await?;
        match response.status().as_u16() {
            200 => {}
            404 => return Err(GateRefusal::NotFound),
            _ => return Err(GateRefusal::Upstream),
        }
        // A directory (or a link, a submodule) answers its JSON description, not a file's bytes.
        let is_json = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.trim_start().starts_with("application/json"));
        if is_json {
            return Err(GateRefusal::NotFound);
        }
        if response
            .content_length()
            .is_some_and(|length| length > MAX_REPO_FILE_BYTES as u64)
        {
            return Err(GateRefusal::TooLarge);
        }
        let mut bytes = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if bytes.len() + chunk.len() > MAX_REPO_FILE_BYTES {
                        return Err(GateRefusal::TooLarge);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => return Ok(bytes),
                Err(_) => return Err(unavailable("read")),
            }
        }
    }

    /// `DELETE /installation/token`, best-effort: a failure is one warning line (no token).
    async fn revoke(&self, token: &InstallationToken) {
        match self
            .send(
                Endpoint::RevokeToken,
                &Target::installation(0),
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
        {
            Ok(response) if response.status().as_u16() == 204 => {}
            Ok(response) => tracing::warn!(
                status = response.status().as_u16(),
                "github gate: the installation token revoke was not confirmed"
            ),
            Err(refusal) => tracing::warn!(
                code = refusal.code(),
                "github gate: the installation token revoke did not reach GitHub"
            ),
        }
    }

    fn url_for(&self, endpoint: Endpoint, target: &Target<'_>) -> reqwest::Url {
        let mut url = self.base.clone();
        let installation = target.installation_id.to_string();
        {
            let Ok(mut segments) = url.path_segments_mut() else {
                return url;
            };
            segments.pop_if_empty();
            match endpoint {
                Endpoint::Installation => {
                    segments.extend(["app", "installations", installation.as_str()]);
                }
                Endpoint::AccessTokens => {
                    segments.extend([
                        "app",
                        "installations",
                        installation.as_str(),
                        "access_tokens",
                    ]);
                }
                Endpoint::Contents => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    segments.extend(["repos", owner, name, "contents"]);
                    segments.extend(target.path.iter().map(String::as_str));
                }
                Endpoint::BranchRules => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    let branch = target.branch.unwrap_or("");
                    segments.extend(["repos", owner, name, "rules", "branches", branch]);
                }
                Endpoint::RevokeToken => {
                    segments.extend(["installation", "token"]);
                }
            }
        }
        if endpoint == Endpoint::Contents {
            if let Some(git_ref) = target.git_ref {
                url.query_pairs_mut().append_pair("ref", git_ref);
            }
        }
        url
    }

    /// The only function that sends a request. The URL comes from [`Endpoint`] and the fixed base.
    async fn send(
        &self,
        endpoint: Endpoint,
        target: &Target<'_>,
        credential: Credential<'_>,
        body: Option<&Value>,
        accept: &str,
    ) -> Result<reqwest::Response, GateRefusal> {
        let url = self.url_for(endpoint, target);
        let host = url
            .host_str()
            .map(str::to_ascii_lowercase)
            .ok_or_else(|| unavailable("egress"))?;
        match tokio::time::timeout(self.timeout, self.guard.precheck_host(&host)).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) | Err(_) => return Err(unavailable("egress")),
        }
        let client = self.client.as_ref().ok_or_else(|| unavailable("client"))?;
        let mut request = client
            .request(endpoint.method(), url)
            .header(reqwest::header::ACCEPT, accept)
            .header("x-github-api-version", GITHUB_API_VERSION)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::AUTHORIZATION, credential.bearer());
        if let Some(body) = body {
            request = request.json(body);
        }
        // The transport error's Display would carry the URL (and so the path): never printed.
        request.send().await.map_err(|_| unavailable("send"))
    }

    async fn audit(
        &self,
        caller: &GateCaller,
        kind: &'static str,
        code: &'static str,
        trail: &Trail,
    ) -> Result<(), ()> {
        let mut detail = json!({ "job": kind, "outcome": code });
        if let Some(id) = trail.installation_id {
            detail["installation_id"] = json!(id);
        }
        if let Some(id) = trail.repo_id {
            detail["repo_id"] = json!(id);
        }
        if let Some(name) = &trail.repository {
            detail["repository"] = json!(name);
        }
        if let Some(bytes) = trail.bytes {
            detail["bytes"] = json!(bytes);
        }
        let mut entry = AuditEntry::new(caller.workspace_id, format!("github.gate.{kind}"))
            .with_schema(AUDIT_SCHEMA, detail);
        if let Some(run_id) = caller.run_id {
            entry = entry.run(run_id);
        }
        with_tenant_tx(&self.pool, caller.workspace_id, move |conn| {
            Box::pin(async move { write_audit(conn, &entry).await.map(|_| ()) })
        })
        .await
        .map_err(|_| {
            tracing::warn!(
                job = kind,
                "github gate: the audit line could not be written"
            )
        })
    }
}

/// The mint body: one repository and one read permission, nothing wider.
fn narrowed_read_grant(repo_id: i64, scope: ReadScope) -> Value {
    match scope {
        ReadScope::Contents => json!({
            "repository_ids": [repo_id],
            "permissions": { "contents": "read" },
        }),
        ReadScope::Metadata => json!({
            "repository_ids": [repo_id],
            "permissions": { "metadata": "read" },
        }),
    }
}

/// Extract only the closed summary from `GET /repos/{owner}/{repo}/rules/branches/{branch}`.
/// All other fields (raw rule text, bypass lists, etc.) are dropped.
fn parse_branch_rules(body: &Value) -> Result<BranchRulesSummary, GateRefusal> {
    let rules = body.as_array().ok_or(GateRefusal::Upstream)?;
    let mut pull_request_required = false;
    let mut required_approving_review_count: u32 = 0;
    for rule in rules {
        let obj = rule.as_object().ok_or(GateRefusal::Upstream)?;
        let Some(kind) = obj.get("type").and_then(Value::as_str) else {
            return Err(GateRefusal::Upstream);
        };
        if kind == "pull_request" {
            pull_request_required = true;
            if let Some(raw_count) = obj
                .get("parameters")
                .and_then(Value::as_object)
                .and_then(|params| params.get("required_approving_review_count"))
                .filter(|value| !value.is_null())
            {
                let count = raw_count
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or(GateRefusal::Upstream)?;
                required_approving_review_count = required_approving_review_count.max(count);
            }
        }
    }
    Ok(BranchRulesSummary {
        pull_request_required,
        required_approving_review_count,
        no_rules: rules.is_empty(),
    })
}

fn unavailable(stage: &'static str) -> GateRefusal {
    tracing::warn!(stage, "github gate: unavailable");
    GateRefusal::Unavailable
}

async fn read_json(mut response: reqwest::Response) -> Result<Value, GateRefusal> {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > MAX_API_JSON_BYTES {
                    return Err(GateRefusal::Upstream);
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err(unavailable("read")),
        }
    }
    serde_json::from_slice(&body).map_err(|_| GateRefusal::Upstream)
}

/// Is this installation one the caller's workspace may use for this job? Every miss is the same
/// code: unknown, unlinked, another workspace's, suspended, removed — and, for a job that needs the
/// write grant, an installation whose stored grant is 「아직」.
fn admit(
    record: Option<&InstallationRecord>,
    workspace_id: Uuid,
    needs_write: bool,
) -> Result<(), GateRefusal> {
    let Some(record) = record else {
        return Err(GateRefusal::NotPermitted);
    };
    if record.workspace_id != Some(workspace_id) || record.suspended || record.removed {
        return Err(GateRefusal::NotPermitted);
    }
    if needs_write && !record.write_permissions_accepted {
        return Err(GateRefusal::NotPermitted);
    }
    Ok(())
}

/// Normalise a path inside the repository: `.` and empty segments drop, `..` climbs. A path that
/// would climb out of the repository, an absolute path, a backslash, a control character or an empty
/// result is refused.
fn normalize_repo_path(raw: &str) -> Result<Vec<String>, GateRefusal> {
    if raw.is_empty()
        || raw.len() > MAX_PATH_BYTES
        || raw.starts_with('/')
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return Err(GateRefusal::InvalidInput);
    }
    let mut segments: Vec<String> = Vec::new();
    for segment in raw.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.pop().is_none() {
                    return Err(GateRefusal::InvalidInput);
                }
            }
            other => segments.push(other.to_string()),
        }
    }
    if segments.is_empty() {
        return Err(GateRefusal::InvalidInput);
    }
    Ok(segments)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn record(workspace: Option<Uuid>) -> InstallationRecord {
        InstallationRecord {
            installation_id: 41,
            account_login: "acme".into(),
            account_type: "Organization".into(),
            repository_selection: "selected".into(),
            workspace_id: workspace,
            suspended: false,
            removed: false,
            write_permissions_accepted: false,
        }
    }

    #[test]
    fn the_switch_opens_only_on_an_exact_one() {
        assert!(repo_read_switch_on(Some("1")));
        for off in [
            None,
            Some(""),
            Some("0"),
            Some("true"),
            Some(" 1"),
            Some("1 "),
            Some("01"),
            Some("yes"),
        ] {
            assert!(!repo_read_switch_on(off), "{off:?}");
        }
        assert!(!GithubGateConfig::new(Some("k".into()), false).repo_read_enabled());
    }

    /// Unknown, unlinked, foreign, suspended and removed installations are one code; a job that needs
    /// the write grant also needs the stored 「승인됨」. Positive controls: the own linked installation
    /// passes for a read job, and for a write job once approved.
    #[test]
    fn admission_is_one_closed_code_for_every_miss() {
        let mine = Uuid::new_v4();
        let other = Uuid::new_v4();
        assert_eq!(admit(Some(&record(Some(mine))), mine, false), Ok(()));
        let refused = Err(GateRefusal::NotPermitted);
        assert_eq!(admit(None, mine, false), refused);
        assert_eq!(admit(Some(&record(None)), mine, false), refused);
        assert_eq!(admit(Some(&record(Some(other))), mine, false), refused);
        let mut suspended = record(Some(mine));
        suspended.suspended = true;
        assert_eq!(admit(Some(&suspended), mine, false), refused);
        let mut removed = record(Some(mine));
        removed.removed = true;
        assert_eq!(admit(Some(&removed), mine, false), refused);
        // The write half: 「아직」 refuses a write job with the same code; 「승인됨」 admits it.
        assert_eq!(admit(Some(&record(Some(mine))), mine, true), refused);
        // A struct literal, not an assignment: the stored grant has one writer (the signed receiver),
        // and its walk counts assignments in every file.
        let approved = InstallationRecord {
            write_permissions_accepted: true,
            ..record(Some(mine))
        };
        assert_eq!(admit(Some(&approved), mine, true), Ok(()));
        assert_eq!(
            admit(
                Some(&{
                    let mut foreign = approved.clone();
                    foreign.workspace_id = Some(other);
                    foreign
                }),
                mine,
                true
            ),
            refused
        );
        // None of the three jobs needs the write grant.
        assert!(!GateJob::InstallationPermissions { installation_id: 1 }.needs_write());
        assert!(!GateJob::RepoRead(RepoReadInput {
            repository: "a/b".into(),
            path: "x".into(),
            git_ref: None,
        })
        .needs_write());
        assert!(!GateJob::BranchRules(BranchRulesInput {
            repository: "a/b".into(),
            branch: "main".into(),
        })
        .needs_write());
    }

    #[test]
    fn a_path_is_normalised_inside_the_repository_or_refused() {
        let ok = |raw: &str| normalize_repo_path(raw).expect(raw);
        assert_eq!(ok("README.md"), vec!["README.md"]);
        assert_eq!(ok("src/lib.rs"), vec!["src", "lib.rs"]);
        assert_eq!(ok("./src//./lib.rs"), vec!["src", "lib.rs"]);
        assert_eq!(ok("src/../notes/a.md"), vec!["notes", "a.md"]);
        assert_eq!(ok("notes/"), vec!["notes"]);
        // A segment that only looks like a climb stays a name (it is percent-encoded on the wire).
        assert_eq!(ok("%2e%2e/x"), vec!["%2e%2e", "x"]);
        for bad in [
            "",
            "/etc/passwd",
            "..",
            "../x",
            "a/../../x",
            "a/../..",
            ".",
            "./",
            "a\\b",
            "..\\x",
            "a\u{0}b",
            "a\nb",
            "a\tb",
            "a\u{7f}b",
        ] {
            assert_eq!(
                normalize_repo_path(bad),
                Err(GateRefusal::InvalidInput),
                "{bad:?}"
            );
        }
        assert_eq!(
            normalize_repo_path(&"a/".repeat(600)),
            Err(GateRefusal::InvalidInput)
        );
    }

    #[test]
    fn a_ref_and_a_repository_name_are_plain_or_refused() {
        for good in ["main", "release/1.2", "v1.0.0", "feature/x_y-z", "0123abcd"] {
            assert!(ref_is_plain(good), "{good}");
        }
        for bad in [
            "", "-x", "/x", "x/", "a..b", "a//b", "x.lock", ".x", "a/.b", "a b", "a?b", "a#b",
            "a&b=c", "a%2f",
        ] {
            assert!(!ref_is_plain(bad), "{bad}");
        }
        assert!(!ref_is_plain(&"a".repeat(256)));
        for good in ["acme/widgets", "a/b", "Acme-Inc/my_repo.rs"] {
            assert!(repository_name_is_plain(good), "{good}");
        }
        for bad in [
            "", "acme", "acme/", "/x", "a/b/c", "../x", "a/..", "a b/c", "a/b?x", "a/b#x",
        ] {
            assert!(!repository_name_is_plain(bad), "{bad}");
        }
    }

    /// The mint body is exactly one repository and the job's single read permission — nothing wider.
    #[test]
    fn the_read_grant_is_one_repository_and_contents_read() {
        assert_eq!(
            narrowed_read_grant(99, ReadScope::Contents),
            json!({"repository_ids": [99], "permissions": {"contents": "read"}})
        );
        assert_eq!(
            narrowed_read_grant(99, ReadScope::Metadata),
            json!({"repository_ids": [99], "permissions": {"metadata": "read"}})
        );
    }

    #[test]
    fn branch_rules_parser_returns_closed_summary_and_drops_extra_fields() {
        assert_eq!(
            parse_branch_rules(&json!([])),
            Ok(BranchRulesSummary {
                pull_request_required: false,
                required_approving_review_count: 0,
                no_rules: true,
            })
        );
        assert_eq!(
            parse_branch_rules(&json!([{"type": "deletion"}])),
            Ok(BranchRulesSummary {
                pull_request_required: false,
                required_approving_review_count: 0,
                no_rules: false,
            })
        );
        assert_eq!(
            parse_branch_rules(&json!([
                {
                    "type": "pull_request",
                    "bypass_actors": [{"actor_id": 7, "note": "RAW-BYPASS-MARKER"}],
                    "parameters": {"required_approving_review_count": 1, "raw": "RAW-TEXT-MARKER"}
                },
                {
                    "type": "pull_request",
                    "parameters": {"required_approving_review_count": 2}
                }
            ])),
            Ok(BranchRulesSummary {
                pull_request_required: true,
                required_approving_review_count: 2,
                no_rules: false,
            })
        );
        for malformed in [
            json!({}),
            json!(["not-an-object"]),
            json!([{"parameters": {}}]),
            json!([{"type": "pull_request", "parameters": {"required_approving_review_count": -1}}]),
        ] {
            assert_eq!(parse_branch_rules(&malformed), Err(GateRefusal::Upstream));
        }
    }

    #[test]
    fn secrets_in_transit_print_redacted() {
        const MARK: &str = "SECRET-MARKER-6853";
        let printed = [
            format!(
                "{:?}",
                AppKey {
                    app_id: 3,
                    pem: MARK.into()
                }
            ),
            format!("{:?}", AppJwt(MARK.into())),
            format!("{:?}", InstallationToken(MARK.into())),
            format!("{:?}", GithubGateConfig::new(Some(MARK.into()), true)),
            format!(
                "{:?}",
                RepoFile {
                    repository: "a/b".into(),
                    bytes: MARK.as_bytes().to_vec()
                }
            ),
            format!(
                "{:?}",
                RepoReadInput {
                    repository: "a/b".into(),
                    path: MARK.into(),
                    git_ref: Some(MARK.into())
                }
            ),
        ];
        for line in printed {
            assert!(!line.contains(MARK), "{line}");
        }
    }

    // -- the closed endpoint list and the walks --------------------------------

    /// ADR-0205 증보 A3 / A4: the gate calls exactly these five endpoints with these methods.
    #[test]
    fn the_gate_calls_only_its_closed_endpoint_list() {
        let listed: Vec<(String, &str)> = Endpoint::ALL
            .iter()
            .map(|endpoint| (endpoint.method().to_string(), endpoint.template()))
            .collect();
        assert_eq!(
            listed,
            vec![
                ("GET".to_string(), "/app/installations/{installation_id}"),
                (
                    "POST".to_string(),
                    "/app/installations/{installation_id}/access_tokens"
                ),
                ("GET".to_string(), "/repos/{owner}/{repo}/contents/{path}"),
                (
                    "GET".to_string(),
                    "/repos/{owner}/{repo}/rules/branches/{branch}"
                ),
                ("DELETE".to_string(), "/installation/token"),
            ]
        );
    }

    async fn lazy_gate(base: &str) -> GithubGate {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://nobody@127.0.0.1:1/none")
            .expect("lazy pool");
        GithubGate::for_mock_github(
            pool,
            GithubGateConfig::new(None, false),
            base,
            EgressPolicy::default(),
            Arc::new(SystemLookup),
        )
    }

    /// Every built URL matches its template; no value adds a segment, a query or a fragment.
    #[tokio::test]
    async fn every_url_is_built_from_its_template_and_values_stay_one_segment() {
        let gate = lazy_gate(GITHUB_API_BASE).await;
        assert_eq!(
            gate.url_for(Endpoint::Installation, &Target::installation(7))
                .as_str(),
            "https://api.github.com/app/installations/7"
        );
        assert_eq!(
            gate.url_for(Endpoint::AccessTokens, &Target::installation(7))
                .as_str(),
            "https://api.github.com/app/installations/7/access_tokens"
        );
        assert_eq!(
            gate.url_for(Endpoint::RevokeToken, &Target::installation(7))
                .as_str(),
            "https://api.github.com/installation/token"
        );
        let path = vec!["a?b#c".to_string(), "%2e%2e".to_string(), "d e".to_string()];
        let url = gate.url_for(
            Endpoint::Contents,
            &Target {
                installation_id: 7,
                repository: Some(("acme", "widgets")),
                path: &path,
                branch: None,
                git_ref: Some("release/1.0&x=y"),
            },
        );
        assert_eq!(url.host_str(), Some("api.github.com"));
        assert_eq!(
            url.path(),
            "/repos/acme/widgets/contents/a%3Fb%23c/%252e%252e/d%20e"
        );
        assert_eq!(url.query(), Some("ref=release%2F1.0%26x%3Dy"));
        assert_eq!(url.fragment(), None);

        let rules_url = gate.url_for(
            Endpoint::BranchRules,
            &Target {
                installation_id: 7,
                repository: Some(("acme", "widgets")),
                path: &[],
                branch: Some("release/1.2?x#y"),
                git_ref: None,
            },
        );
        assert_eq!(rules_url.host_str(), Some("api.github.com"));
        assert_eq!(
            rules_url.path(),
            "/repos/acme/widgets/rules/branches/release%2F1.2%3Fx%23y"
        );
        assert_eq!(rules_url.query(), None);
        assert_eq!(rules_url.fragment(), None);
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

    fn code_lines(text: &str) -> Vec<&str> {
        text.lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect()
    }

    fn server_rust_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("server-rust root")
    }

    /// ADR-0205 증보 invariant 3 / A3, ADR-0235 D8: no merge, default-branch or foreign ref write,
    /// branch deletion, tag, review (submit · approve · dismiss), branch protection or settings,
    /// secret, workflow, repository dispatch or release call in the worker — nor in the api's one
    /// GitHub crate. Production code of every `.rs` under the worker's `src/` and
    /// `crates/momo-github/src/` is walked; one forbidden fragment anywhere is red.
    #[test]
    fn no_forbidden_github_call_in_the_worker() {
        let root = server_rust_root();
        let mut files = Vec::new();
        rust_sources(&root.join("bins/momo-agent-worker/src"), &mut files);
        rust_sources(&root.join("crates/momo-github/src"), &mut files);
        let gate = root.join("bins/momo-agent-worker/src/github_gate.rs");
        assert!(files.contains(&gate), "the walk must reach the gate");
        assert!(files.len() > 30, "the walk found {} files", files.len());
        // Fragments of the forbidden endpoints. `/git/refs` is refused whole in this slice (no ref is
        // created yet); the branch · PR door adds its one create-ref endpoint through `Endpoint`.
        let forbidden = [
            "/merge",
            "/git/refs",
            "/git/tags",
            "/tags",
            "/reviews",
            "/dismissals",
            "/requested_reviewers",
            "/protection",
            "/rulesets",
            "/secrets",
            "/actions/",
            "/workflows",
            "/dispatches",
            "/releases",
            "/collaborators",
            "/hooks",
            "/keys",
            "/environments",
        ];
        let mut offenders = Vec::new();
        for path in &files {
            let Ok(text) = std::fs::read_to_string(path) else {
                continue;
            };
            for line in code_lines(production_half(&text)) {
                for fragment in forbidden {
                    if line.contains(fragment) {
                        offenders.push(format!("{}: {fragment}: {line}", path.display()));
                    }
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "forbidden GitHub endpoint named in the worker: {offenders:#?}"
        );

        // In the gate: one request builder, no other verb helper, no PUT and no PATCH.
        let text = std::fs::read_to_string(&gate).expect("read the gate");
        let production = code_lines(production_half(&text)).join("\n");
        assert_eq!(
            production.matches(".request(").count(),
            1,
            "every request goes through `send`"
        );
        for verb in [
            "Method::PUT",
            "Method::PATCH",
            ".put(",
            ".patch(",
            ".post(",
            ".delete(",
            "client.get(",
            ".get(url",
            ".get(&url",
            "redirect::Policy::limited",
            "redirect::Policy::custom",
        ] {
            assert!(
                !production.contains(verb),
                "the gate names {verb} outside its closed endpoint list"
            );
        }
        // The base is the fixed origin; no environment variable or caller supplies another.
        assert!(
            production.contains("pub const GITHUB_API_BASE: &str = \"https://api.github.com\";")
        );
    }

    /// The loopback constructor is named in production code only at its definition; every other
    /// mention is a test (a `tests/` directory or a test module).
    #[test]
    fn the_mock_constructor_is_named_only_by_tests() {
        let root = server_rust_root();
        let mut files = Vec::new();
        rust_sources(&root, &mut files);
        let gate = root.join("bins/momo-agent-worker/src/github_gate.rs");
        let needle = ["for_mock", "_github"].concat();
        let mut offenders = Vec::new();
        for path in &files {
            if path.components().any(|part| part.as_os_str() == "tests") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(path) else {
                continue;
            };
            let named = code_lines(production_half(&text))
                .iter()
                .filter(|line| line.contains(&needle))
                .count();
            let allowed = usize::from(*path == gate);
            if named != allowed {
                offenders.push(format!("{} ({named})", path.display()));
            }
        }
        assert!(
            offenders.is_empty(),
            "the mock constructor is named in production code: {offenders:?}"
        );
    }
}
