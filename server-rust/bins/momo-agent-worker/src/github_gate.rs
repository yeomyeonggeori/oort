//! The worker's single GitHub gate (ADR-0205 증보 2026-12-10 §2-3, ADR-0235 D8 · D9).
//!
//! **The only place in the Rust tree that opens the GitHub App's private key.** The api binary
//! never does (`momo_settings::github_app`'s walk fails the PR that adds a second opener), and
//! no other worker module does. What the gate does is a closed list ([`GateJob`]) covering all
//! four jobs of ADR-0205 증보 §2:
//!
//! | job | GitHub calls | credential |
//! |---|---|---|
//! | [`GateJob::InstallationPermissions`] (작업 ④) | `GET /app/installations/{id}` | the App JWT only — no installation token is minted |
//! | [`GateJob::RepoRead`] (작업 ①) | mint → `GET /repos/{owner}/{repo}/contents/{path}` → revoke | an installation token narrowed to **one repository · `contents: read`**, revoked right after the read on every path |
//! | [`GateJob::BranchRules`] (작업 ③) | mint → `GET /repos/{owner}/{repo}/rules/branches/{branch}` → revoke | an installation token narrowed to **one repository · `metadata: read`**, revoked right after the read on every path |
//! | [`GateJob::OpenBranchPr`] (작업 ②) | mint → default branch & head → branch absence check → base tree & existing blob verification → tree → commit → create ref (`oort/signal/…`) → create PR → revoke | an installation token narrowed to **one repository · `contents: write` + `pull_requests: write`**, revoked right after on every path |
//! | [`GateJob::AppendBranchCommit`] (작업 ②-b) | mint → recorded branch head check → base tree & existing blob verification → tree → commit → update ref (`oort/signal/…`, `force: false`) → revoke | an installation token narrowed to **one repository · `contents: write` + `pull_requests: write`**, revoked right after on every path |
//!
//! ## What holds
//!
//! 1. **One host, through the egress guard, no redirects.** Every request is built from the fixed
//!    [`GITHUB_API_BASE`] by one function ([`Endpoint`] is the closed list of fifteen endpoints) on a
//!    client [`momo_egress::EgressGuard::client`] built: guarded resolver, no redirect, no proxy.
//!    [`GithubGate::for_mock_github`] exists for the loopback mock in tests; production code names
//!    only [`GithubGate::production`] (a walk in this file's tests).
//! 2. **Secrets stay inside.** The PEM, the App JWT and the installation token live in private types
//!    whose `Debug` is `<redacted>`. No error, log line, audit row or answer carries one, and no
//!    error carries GitHub's response text. Token handling assumes no fixed length (GitHub's
//!    installation tokens are variable-length since 2026-04).
//! 3. **Door switches, off by default.** [`REPO_READ_SWITCH_ENV`] and [`BRANCH_PR_SWITCH_ENV`] open
//!    their doors only on an exact `1` (ADR-0235 D9 ③). Shut, the call is refused before any
//!    database read or GitHub call (its audit line is still written).
//! 4. **Workspace before key.** The installation (or the repository's installation) must be linked to
//!    the caller's workspace, not suspended, not removed — one closed code for every miss, so an
//!    unknown, unlinked, foreign or removed installation look the same. A job that needs the write
//!    grant ([`GateJob::OpenBranchPr`]) also needs the installation's stored 「승인됨」.
//! 5. **One audit line per call through the gate** (`github.gate.<job>`, schema
//!    `momo.github_gate.audit.v1`): the run, the installation, the repository (id and name), the
//!    outcome code, and for PR calls the branch, PR number and file count. Never a path, never file
//!    content, never a credential. If the line cannot be written the call is refused.
//! 6. **No write to the stored grant.** The permission check returns what GitHub answered; it does
//!    not touch `github_app_installation` (reconciling the stored value is a later slice).
//!
//! Nothing in the turn loop calls `RepoRead` or `OpenBranchPr` yet: wiring them into signal runs
//! belongs to the later signal-run slices.

#[path = "github_gate_branch_pr.rs"]
mod branch_pr;

pub use branch_pr::{
    AppendBranchCommitInput, AppendedBranchCommit, FileChange, OpenBranchPrInput, OpenedBranchPr,
    MAX_BRANCH_PR_BYTES, MAX_BRANCH_PR_FILES, PR_CHECKLIST_HEADING, PR_ORIGIN_MARKER,
    SIGNAL_BRANCH_PREFIX,
};

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{with_tenant_tx, with_worker_github_signal_pr_tx, DbError, PgPool};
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
use momo_settings::github_signal_pr::{
    claim_follow_up_commit_in_tx, commit_follow_up_in_tx, finalize_signal_branch_pr_in_tx,
    mark_follow_up_dispatching_in_tx, mark_open_dispatching_in_tx, read_signal_branch_pr_in_tx,
    read_signal_branch_pr_request_in_tx, release_follow_up_claim_in_tx,
    release_signal_branch_pr_reservation_in_tx, release_uncertain_follow_up_lease_in_tx,
    release_uncertain_open_lease_in_tx, reserve_signal_branch_pr_in_tx, ClaimFollowUpOutcome,
    OpenPhase, ReserveOpenOutcome, ReserveOpenRequest, SignalBranchPrRequestReceipt,
    SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS, SIGNAL_PR_OP_OPEN,
};
use momo_settings::EgressPolicy;
use momo_webhook::signal_limits::{signal_pr_limit, SignalPrCounts, SignalPrLimitDecision};
use serde::Serialize;
use serde_json::{json, Value};
use uuid::Uuid;

/// The one origin the gate talks to.
pub const GITHUB_API_BASE: &str = "https://api.github.com";

/// The repository-read door's switch (ADR-0235 D9 ③, 처음 값 꺼짐). Open only on an exact `1`.
pub const REPO_READ_SWITCH_ENV: &str = "OORT_GITHUB_REPO_READ";

/// The branch · PR door's switch (ADR-0235 D9 ③, 처음 값 꺼짐). Open only on an exact `1`.
pub const BRANCH_PR_SWITCH_ENV: &str = "OORT_GITHUB_BRANCH_PR";

/// The largest file the read door hands back (1 MiB). Larger is [`GateRefusal::TooLarge`].
pub const MAX_REPO_FILE_BYTES: usize = 1024 * 1024;

/// A JSON answer from the App endpoints (installation, access token) is a few hundred bytes.
const MAX_API_JSON_BYTES: usize = 64 * 1024;
/// A single-level (non-recursive) Git tree JSON listing ceiling (2 MiB).
const MAX_TREE_JSON_BYTES: usize = 2 * 1024 * 1024;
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

/// The gate's operator inputs: the App sealing key and the read / branch · PR door switches.
pub struct GithubGateConfig {
    master_key: Option<String>,
    repo_read_enabled: bool,
    branch_pr_enabled: bool,
}

impl GithubGateConfig {
    pub fn new(master_key: Option<String>, repo_read_enabled: bool) -> GithubGateConfig {
        GithubGateConfig {
            master_key: master_key.filter(|key| !key.trim().is_empty()),
            repo_read_enabled,
            branch_pr_enabled: false,
        }
    }

    pub fn with_branch_pr_enabled(mut self, enabled: bool) -> GithubGateConfig {
        self.branch_pr_enabled = enabled;
        self
    }

    /// `GITHUB_APP_MASTER_KEY`, [`REPO_READ_SWITCH_ENV`] and [`BRANCH_PR_SWITCH_ENV`].
    pub fn from_env() -> GithubGateConfig {
        GithubGateConfig::new(
            std::env::var("GITHUB_APP_MASTER_KEY").ok(),
            repo_read_switch_on(std::env::var(REPO_READ_SWITCH_ENV).ok().as_deref()),
        )
        .with_branch_pr_enabled(repo_read_switch_on(
            std::env::var(BRANCH_PR_SWITCH_ENV).ok().as_deref(),
        ))
    }

    pub fn repo_read_enabled(&self) -> bool {
        self.repo_read_enabled
    }

    pub fn branch_pr_enabled(&self) -> bool {
        self.branch_pr_enabled
    }
}

impl fmt::Debug for GithubGateConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GithubGateConfig")
            .field("master_key_configured", &self.master_key.is_some())
            .field("repo_read_enabled", &self.repo_read_enabled)
            .field("branch_pr_enabled", &self.branch_pr_enabled)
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
    /// 작업 ②: create one server-named `oort/signal/…` branch and open one PR (`contents: write`
    /// + `pull_requests: write`, narrowed to one repository and revoked immediately after).
    OpenBranchPr(OpenBranchPrInput),
    /// 작업 ②-b: append one fast-forward (`force: false`) commit to a recorded open `oort/signal/…`
    /// branch owned by the same `(workspace_id, signal_id, repo_id)` within cumulative PR ceilings.
    AppendBranchCommit(AppendBranchCommitInput),
}

impl GateJob {
    fn kind(&self) -> &'static str {
        match self {
            GateJob::InstallationPermissions { .. } => "installation_permissions",
            GateJob::RepoRead(_) => "repo_read",
            GateJob::BranchRules(_) => "branch_rules",
            GateJob::OpenBranchPr(_) => "open_branch_pr",
            GateJob::AppendBranchCommit(_) => "append_branch_commit",
        }
    }

    /// Does the job need the installation's write grant? Only [`GateJob::OpenBranchPr`] and
    /// [`GateJob::AppendBranchCommit`] do; [`admit`] refuses write jobs on an installation whose
    /// stored grant is 「아직」.
    fn needs_write(&self) -> bool {
        match self {
            GateJob::InstallationPermissions { .. }
            | GateJob::RepoRead(_)
            | GateJob::BranchRules(_) => false,
            GateJob::OpenBranchPr(_) | GateJob::AppendBranchCommit(_) => true,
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
    BranchPr(OpenedBranchPr),
    BranchCommit(AppendedBranchCommit),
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
    /// The door's installation switch is off.
    Off,
    /// No sealing key, no registered App, or the key does not open it.
    NotConfigured,
    /// Not this workspace's installation or repository (unknown, unlinked, foreign, suspended,
    /// removed), or a write job on an installation whose write grant is 「아직」.
    NotPermitted,
    /// A repository name, path, mode, payload or metadata the gate does not take.
    InvalidInput,
    /// At least one file matched a server-fixed (`.github/**`, `.gitmodules`) or caller deny path.
    DeniedPath,
    /// The server-generated `oort/signal/…` branch already exists on GitHub.
    BranchExists,
    /// Same idempotency key sent with a different request payload.
    IdempotencyConflict,
    /// Address daily (5) or repository open (10) signal PR ceiling reached.
    PrLimitReached,
    /// The recorded signal PR is no longer open.
    PrClosed,
    /// The branch's current head SHA differs from the recorded expected SHA (or concurrent update).
    HeadMismatch,
    /// No file or branch rules at that target (a directory is not a file).
    NotFound,
    /// Over [`MAX_REPO_FILE_BYTES`], [`MAX_BRANCH_PR_FILES`] or [`MAX_BRANCH_PR_BYTES`].
    TooLarge,
    /// GitHub answered something the gate does not take (a redirect included).
    Upstream,
    /// The egress guard refused, GitHub did not answer, or the database / audit line failed.
    Unavailable,
}

impl GateRefusal {
    pub fn code(self) -> &'static str {
        match self {
            GateRefusal::DeniedPath => "github_denied_path",
            GateRefusal::BranchExists => "github_branch_exists",
            GateRefusal::IdempotencyConflict => "github_idempotency_conflict",
            GateRefusal::PrLimitReached => "github_pr_limit_reached",
            GateRefusal::PrClosed => "github_pr_closed",
            GateRefusal::HeadMismatch => "github_head_mismatch",
            other => other.to_outcome_code().as_str(),
        }
    }

    pub fn to_outcome_code(self) -> GithubGateOutcomeCode {
        match self {
            GateRefusal::Off => GithubGateOutcomeCode::GateOff,
            GateRefusal::NotConfigured => GithubGateOutcomeCode::NotConfigured,
            GateRefusal::NotPermitted => GithubGateOutcomeCode::NotPermitted,
            GateRefusal::InvalidInput
            | GateRefusal::DeniedPath
            | GateRefusal::IdempotencyConflict => GithubGateOutcomeCode::InvalidInput,
            GateRefusal::NotFound => GithubGateOutcomeCode::NotFound,
            GateRefusal::TooLarge => GithubGateOutcomeCode::TooLarge,
            GateRefusal::Upstream => GithubGateOutcomeCode::Upstream,
            GateRefusal::BranchExists
            | GateRefusal::PrLimitReached
            | GateRefusal::PrClosed
            | GateRefusal::HeadMismatch
            | GateRefusal::Unavailable => GithubGateOutcomeCode::Unavailable,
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
    Repository,
    Branch,
    GitTree,
    GitBlob,
    CreateTree,
    CreateCommit,
    CreateRef,
    UpdateRef,
    ListPulls,
    CreatePull,
    RevokeToken,
}

impl Endpoint {
    #[cfg(test)]
    const ALL: [Endpoint; 15] = [
        Endpoint::Installation,
        Endpoint::AccessTokens,
        Endpoint::Contents,
        Endpoint::BranchRules,
        Endpoint::Repository,
        Endpoint::Branch,
        Endpoint::GitTree,
        Endpoint::GitBlob,
        Endpoint::CreateTree,
        Endpoint::CreateCommit,
        Endpoint::CreateRef,
        Endpoint::UpdateRef,
        Endpoint::ListPulls,
        Endpoint::CreatePull,
        Endpoint::RevokeToken,
    ];

    fn method(self) -> reqwest::Method {
        match self {
            Endpoint::Installation
            | Endpoint::Contents
            | Endpoint::BranchRules
            | Endpoint::Repository
            | Endpoint::Branch
            | Endpoint::GitTree
            | Endpoint::GitBlob
            | Endpoint::ListPulls => reqwest::Method::GET,
            Endpoint::AccessTokens
            | Endpoint::CreateTree
            | Endpoint::CreateCommit
            | Endpoint::CreateRef
            | Endpoint::CreatePull => reqwest::Method::POST,
            Endpoint::UpdateRef => reqwest::Method::PATCH,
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
            Endpoint::Repository => "/repos/{owner}/{repo}",
            Endpoint::Branch => "/repos/{owner}/{repo}/branches/{branch}",
            Endpoint::GitTree => "/repos/{owner}/{repo}/git/trees/{tree_sha}",
            Endpoint::GitBlob => "/repos/{owner}/{repo}/git/blobs/{blob_sha}",
            Endpoint::CreateTree => "/repos/{owner}/{repo}/git/trees",
            Endpoint::CreateCommit => "/repos/{owner}/{repo}/git/commits",
            Endpoint::CreateRef => "/repos/{owner}/{repo}/git/refs",
            Endpoint::UpdateRef => "/repos/{owner}/{repo}/git/refs/heads/oort/signal/{branch}",
            Endpoint::ListPulls => "/repos/{owner}/{repo}/pulls",
            Endpoint::CreatePull => "/repos/{owner}/{repo}/pulls",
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
    git_sha: Option<&'a str>,
}

impl<'a> Target<'a> {
    fn installation(installation_id: i64) -> Target<'a> {
        Target {
            installation_id,
            repository: None,
            path: &[],
            branch: None,
            git_ref: None,
            git_sha: None,
        }
    }

    fn repo(
        installation_id: i64,
        repository: (&'a str, &'a str),
        branch: Option<&'a str>,
    ) -> Target<'a> {
        Target {
            installation_id,
            repository: Some(repository),
            path: &[],
            branch,
            git_ref: None,
            git_sha: None,
        }
    }

    fn repo_sha(
        installation_id: i64,
        repository: (&'a str, &'a str),
        git_sha: &'a str,
    ) -> Target<'a> {
        Target {
            installation_id,
            repository: Some(repository),
            path: &[],
            branch: None,
            git_ref: None,
            git_sha: Some(git_sha),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenScope {
    ContentsRead,
    MetadataRead,
    BranchPrWrite,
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
    branch: Option<String>,
    pr_number: Option<u64>,
    file_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecoverOpenState {
    pending_head_sha: Option<String>,
    pending_files: Option<usize>,
    pending_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecoverFollowUpState {
    pending_head_sha: String,
    pending_files: usize,
    pending_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OpenBranchDone {
    pr_number: u64,
    head_sha: String,
    file_count: usize,
    effective_bytes: usize,
    is_open: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpenBranchFailure {
    /// Definite failure where GitHub did not open a PR; safe to delete the reservation under the
    /// matching `lease_token`.
    Definite(GateRefusal),
    /// Uncertain outcome (lost response, 5xx, 422, broken 201 body, or recovery probe error):
    /// keep the row in `open_phase = 'uncertain'` and release only the active lease so PR limits
    /// continue to count it and the next retry recovers the same row.
    Uncertain(GateRefusal),
    /// Another worker took over the fencing `lease_token`; stop without mutating DB.
    LostLease,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FollowUpFailure {
    Definite(GateRefusal),
    Uncertain(GateRefusal),
    LostLease,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExistingPullMatch {
    pr_number: u64,
    head_sha: Option<String>,
    is_open: bool,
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
            GateJob::OpenBranchPr(input) => self
                .open_branch_pr(caller, &input, needs_write, &mut trail)
                .await
                .map(GateAnswer::BranchPr),
            GateJob::AppendBranchCommit(input) => self
                .append_branch_commit(caller, &input, needs_write, &mut trail)
                .await
                .map(GateAnswer::BranchCommit),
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
            .mint_token(
                installation.installation_id,
                repository.repo_id,
                TokenScope::ContentsRead,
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
                    git_sha: None,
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
            .mint_token(
                installation.installation_id,
                repository.repo_id,
                TokenScope::MetadataRead,
                &jwt,
            )
            .await?;
        drop(jwt);
        let checked = self
            .read_branch_rules(
                &token,
                &Target::repo(
                    installation.installation_id,
                    (owner, name),
                    Some(&input.branch),
                ),
            )
            .await;
        // Every path after a mint revokes — a failed or malformed answer included.
        self.revoke(&token).await;
        drop(token);
        checked
    }

    async fn open_branch_pr(
        &self,
        caller: &GateCaller,
        input: &OpenBranchPrInput,
        needs_write: bool,
        trail: &mut Trail,
    ) -> Result<OpenedBranchPr, GateRefusal> {
        if !self.config.branch_pr_enabled {
            return Err(GateRefusal::Off);
        }
        if !repository_name_is_plain(&input.repository) {
            return Err(GateRefusal::InvalidInput);
        }
        // Validate every path, deny rule, mode, size ceiling and PR framing before DB or GitHub.
        let prepared = branch_pr::prepare_branch_pr(input)?;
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

        // Reserve the single (workspace, signal, repo) record, deduplicate idempotent requests
        // and enforce address-daily / repo-open PR ceilings under the NOBYPASSRLS worker role
        // before minting any GitHub token.
        let ws = caller.workspace_id;
        let signal_id = input.signal_id;
        let repo_id = repository.repo_id;
        let address_id = input.address_id;
        let branch_for_tx = prepared.branch.clone();
        let key_for_tx = input.idempotency_key.clone();
        let digest_for_tx = prepared.request_digest.clone();
        let reserved = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                let req = ReserveOpenRequest {
                    workspace_id: ws,
                    signal_id,
                    repo_id,
                    address_id,
                    branch_name: &branch_for_tx,
                    idempotency_key: &key_for_tx,
                    request_digest: &digest_for_tx,
                    in_flight_seconds: SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS,
                };
                reserve_signal_branch_pr_in_tx(conn, &req, |address_last_day, repo_open| {
                    matches!(
                        signal_pr_limit(SignalPrCounts {
                            address_last_day,
                            repo_open,
                        }),
                        SignalPrLimitDecision::WithinLimits
                    )
                })
                .await
            })
        })
        .await
        .map_err(|_| unavailable("db"))?;

        let (lease_token, recover_state) = match reserved {
            ReserveOpenOutcome::AlreadyOpened(receipt) => {
                trail.branch = Some(receipt.branch_name.clone());
                trail.pr_number = Some(receipt.pr_number);
                trail.file_count = Some(receipt.file_count);
                trail.bytes = Some(receipt.cumulative_bytes);
                return Ok(OpenedBranchPr {
                    repository: repository.full_name,
                    branch: receipt.branch_name,
                    pr_number: receipt.pr_number,
                    file_count: receipt.file_count,
                });
            }
            ReserveOpenOutcome::InFlight => {
                let receipt = self
                    .wait_for_in_flight_open(
                        ws,
                        signal_id,
                        repo_id,
                        &input.idempotency_key,
                        &prepared.request_digest,
                    )
                    .await?;
                trail.branch = Some(receipt.branch_name.clone());
                trail.pr_number = Some(receipt.pr_number);
                trail.file_count = Some(receipt.file_count);
                trail.bytes = Some(receipt.cumulative_bytes);
                return Ok(OpenedBranchPr {
                    repository: repository.full_name,
                    branch: receipt.branch_name,
                    pr_number: receipt.pr_number,
                    file_count: receipt.file_count,
                });
            }
            ReserveOpenOutcome::IdempotencyConflict => {
                return Err(GateRefusal::IdempotencyConflict);
            }
            ReserveOpenOutcome::BranchExists => return Err(GateRefusal::BranchExists),
            ReserveOpenOutcome::PrLimitReached => return Err(GateRefusal::PrLimitReached),
            ReserveOpenOutcome::Reserved { lease_token } => (lease_token, None),
            ReserveOpenOutcome::Recover {
                lease_token,
                open_phase,
                pending_head_sha,
                pending_files,
                pending_bytes,
            } => {
                let recover = (open_phase == OpenPhase::Uncertain).then_some(RecoverOpenState {
                    pending_head_sha,
                    pending_files,
                    pending_bytes,
                });
                (lease_token, recover)
            }
        };

        let opened = self
            .execute_open_branch_pr(
                ws,
                signal_id,
                installation.installation_id,
                repo_id,
                (owner, name),
                &prepared,
                lease_token,
                recover_state.as_ref(),
            )
            .await;

        let done = match opened {
            Ok(done) => done,
            Err(OpenBranchFailure::Definite(refusal)) => {
                let _ = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
                    Box::pin(async move {
                        release_signal_branch_pr_reservation_in_tx(
                            conn,
                            ws,
                            signal_id,
                            repo_id,
                            lease_token,
                        )
                        .await
                    })
                })
                .await;
                return Err(refusal);
            }
            Err(OpenBranchFailure::Uncertain(refusal)) => {
                let _ = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
                    Box::pin(async move {
                        release_uncertain_open_lease_in_tx(
                            conn,
                            ws,
                            signal_id,
                            repo_id,
                            lease_token,
                        )
                        .await
                    })
                })
                .await;
                return Err(refusal);
            }
            Err(OpenBranchFailure::LostLease) => {
                return Err(unavailable("lease"));
            }
        };

        let key = input.idempotency_key.clone();
        let digest = prepared.request_digest.clone();
        let sha_for_tx = done.head_sha.clone();
        let file_count = done.file_count;
        let effective_bytes = done.effective_bytes;
        let pr_number = done.pr_number;
        let is_open = done.is_open;
        let finalized = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                finalize_signal_branch_pr_in_tx(
                    conn,
                    ws,
                    signal_id,
                    repo_id,
                    lease_token,
                    &key,
                    &digest,
                    pr_number,
                    &sha_for_tx,
                    file_count,
                    effective_bytes,
                    is_open,
                )
                .await
            })
        })
        .await
        .map_err(|_| unavailable("db"))?;
        if !finalized {
            return Err(unavailable("lease"));
        }

        trail.branch = Some(prepared.branch.clone());
        trail.pr_number = Some(pr_number);
        trail.file_count = Some(file_count);
        trail.bytes = Some(effective_bytes);
        Ok(OpenedBranchPr {
            repository: repository.full_name,
            branch: prepared.branch,
            pr_number,
            file_count,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_open_branch_pr(
        &self,
        workspace_id: Uuid,
        signal_id: Uuid,
        installation_id: i64,
        repo_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchPr,
        lease_token: Uuid,
        recover: Option<&RecoverOpenState>,
    ) -> Result<OpenBranchDone, OpenBranchFailure> {
        let wrap_pre_error = |refusal: GateRefusal| {
            if recover.is_some() {
                OpenBranchFailure::Uncertain(refusal)
            } else {
                OpenBranchFailure::Definite(refusal)
            }
        };
        let key = self.app_key().await.map_err(wrap_pre_error)?;
        let jwt = key
            .sign_jwt(chrono::Utc::now().timestamp())
            .map_err(wrap_pre_error)?;
        drop(key);
        let token = self
            .mint_token(installation_id, repo_id, TokenScope::BranchPrWrite, &jwt)
            .await
            .map_err(wrap_pre_error)?;
        drop(jwt);
        let pool = self.pool.clone();
        let opened = match recover {
            Some(state) => {
                self.recover_open_branch_pr_with_fence(
                    &token,
                    installation_id,
                    repo,
                    prepared,
                    state,
                    |sha, files, bytes| {
                        let pool = pool.clone();
                        let sha = sha.to_string();
                        async move {
                            with_worker_github_signal_pr_tx(&pool, workspace_id, move |conn| {
                                Box::pin(async move {
                                    mark_open_dispatching_in_tx(
                                        conn,
                                        workspace_id,
                                        signal_id,
                                        repo_id,
                                        lease_token,
                                        &sha,
                                        files,
                                        bytes,
                                        SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS,
                                    )
                                    .await
                                })
                            })
                            .await
                            .map_err(|_| unavailable("db"))
                        }
                    },
                )
                .await
            }
            None => {
                self.create_branch_and_pr_with_fence(
                    &token,
                    installation_id,
                    repo,
                    prepared,
                    |sha, files, bytes| {
                        let pool = pool.clone();
                        let sha = sha.to_string();
                        async move {
                            with_worker_github_signal_pr_tx(&pool, workspace_id, move |conn| {
                                Box::pin(async move {
                                    mark_open_dispatching_in_tx(
                                        conn,
                                        workspace_id,
                                        signal_id,
                                        repo_id,
                                        lease_token,
                                        &sha,
                                        files,
                                        bytes,
                                        SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS,
                                    )
                                    .await
                                })
                            })
                            .await
                            .map_err(|_| unavailable("db"))
                        }
                    },
                )
                .await
            }
        };
        // Every path after a mint revokes — a conflict, upstream error or partial step included.
        self.revoke(&token).await;
        drop(token);
        opened
    }

    async fn wait_for_in_flight_open(
        &self,
        workspace_id: Uuid,
        signal_id: Uuid,
        repo_id: i64,
        idempotency_key: &str,
        request_digest: &str,
    ) -> Result<SignalBranchPrRequestReceipt, GateRefusal> {
        let deadline = tokio::time::Instant::now() + self.timeout;
        loop {
            tokio::time::sleep(Duration::from_millis(25)).await;
            let key_for_tx = idempotency_key.to_string();
            let (receipt, row) =
                with_worker_github_signal_pr_tx(&self.pool, workspace_id, move |conn| {
                    Box::pin(async move {
                        let receipt = read_signal_branch_pr_request_in_tx(
                            conn,
                            workspace_id,
                            signal_id,
                            repo_id,
                            &key_for_tx,
                        )
                        .await?;
                        if receipt.is_some() {
                            return Ok((receipt, None));
                        }
                        let row =
                            read_signal_branch_pr_in_tx(conn, workspace_id, signal_id, repo_id)
                                .await?;
                        Ok((None, row))
                    })
                })
                .await
                .map_err(|_| unavailable("db"))?;
            if let Some(receipt) = receipt {
                if receipt.operation != SIGNAL_PR_OP_OPEN
                    || receipt.request_digest != request_digest
                {
                    return Err(GateRefusal::IdempotencyConflict);
                }
                return Ok(receipt);
            }
            let Some(rec) = row else {
                return Err(GateRefusal::Unavailable);
            };
            if rec.idempotency_key != idempotency_key {
                return Err(GateRefusal::BranchExists);
            }
            if rec.request_digest != request_digest {
                return Err(GateRefusal::IdempotencyConflict);
            }
            if !rec.in_flight_active || tokio::time::Instant::now() >= deadline {
                return Err(GateRefusal::Unavailable);
            }
        }
    }

    async fn append_branch_commit(
        &self,
        caller: &GateCaller,
        input: &AppendBranchCommitInput,
        needs_write: bool,
        trail: &mut Trail,
    ) -> Result<AppendedBranchCommit, GateRefusal> {
        if !self.config.branch_pr_enabled {
            return Err(GateRefusal::Off);
        }
        if !repository_name_is_plain(&input.repository) {
            return Err(GateRefusal::InvalidInput);
        }
        let prepared = branch_pr::prepare_branch_commit(input)?;
        let (installation, repository) = self
            .locate_repository(caller.workspace_id, &input.repository)
            .await?;
        admit(Some(&installation), caller.workspace_id, needs_write)?;
        trail.installation_id = Some(installation.installation_id);
        trail.repo_id = Some(repository.repo_id);
        trail.repository = Some(repository.full_name.clone());
        trail.branch = Some(prepared.branch.clone());
        let Some((owner, name)) = repository.full_name.split_once('/') else {
            return Err(GateRefusal::InvalidInput);
        };

        let ws = caller.workspace_id;
        let signal_id = input.signal_id;
        let repo_id = repository.repo_id;
        let branch_for_tx = prepared.branch.clone();
        let key_for_tx = input.idempotency_key.clone();
        let digest_for_tx = prepared.request_digest.clone();
        let added_files = prepared.changes.len();
        let min_added_bytes = prepared.total_bytes;

        let claimed = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                claim_follow_up_commit_in_tx(
                    conn,
                    ws,
                    signal_id,
                    repo_id,
                    &branch_for_tx,
                    &key_for_tx,
                    &digest_for_tx,
                    added_files,
                    min_added_bytes,
                    SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS,
                )
                .await
            })
        })
        .await
        .map_err(|_| unavailable("db"))?;

        let (record, lease_token, recover_follow_up) = match claimed {
            ClaimFollowUpOutcome::NotOwned => return Err(GateRefusal::NotPermitted),
            ClaimFollowUpOutcome::PrClosed => return Err(GateRefusal::PrClosed),
            ClaimFollowUpOutcome::IdempotencyConflict => {
                return Err(GateRefusal::IdempotencyConflict);
            }
            ClaimFollowUpOutcome::TooLarge => return Err(GateRefusal::TooLarge),
            ClaimFollowUpOutcome::InFlightConflict => return Err(GateRefusal::HeadMismatch),
            ClaimFollowUpOutcome::AlreadyApplied(receipt) => {
                trail.pr_number = Some(receipt.pr_number);
                trail.file_count = Some(receipt.file_count);
                trail.bytes = Some(receipt.cumulative_bytes);
                return Ok(AppendedBranchCommit {
                    repository: repository.full_name,
                    branch: receipt.branch_name,
                    pr_number: receipt.pr_number,
                    commit_sha: receipt.commit_sha,
                    file_count: receipt.file_count,
                    cumulative_files: receipt.cumulative_files,
                    cumulative_bytes: receipt.cumulative_bytes,
                });
            }
            ClaimFollowUpOutcome::Claimed {
                record,
                lease_token,
            } => (record, lease_token, None),
            ClaimFollowUpOutcome::Recover {
                record,
                lease_token,
                pending_head_sha,
                pending_files,
                pending_bytes,
            } => (
                record,
                lease_token,
                Some(RecoverFollowUpState {
                    pending_head_sha,
                    pending_files,
                    pending_bytes,
                }),
            ),
        };

        let expected_old_sha = record
            .expected_head_sha
            .clone()
            .ok_or_else(|| unavailable("db"))?;
        let pr_number = record.pr_number.ok_or_else(|| unavailable("db"))?;
        let outcome = self
            .execute_follow_up_commit(
                ws,
                signal_id,
                installation.installation_id,
                repo_id,
                (owner, name),
                &prepared,
                &expected_old_sha,
                record.cumulative_files,
                record.cumulative_bytes,
                lease_token,
                recover_follow_up.as_ref(),
            )
            .await;

        let (new_commit_sha, applied_files, effective_bytes) = match outcome {
            Ok(done) => done,
            Err(FollowUpFailure::Definite(refusal)) => {
                let old_sha = expected_old_sha.clone();
                let _ = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
                    Box::pin(async move {
                        release_follow_up_claim_in_tx(
                            conn,
                            ws,
                            signal_id,
                            repo_id,
                            lease_token,
                            &old_sha,
                        )
                        .await
                    })
                })
                .await;
                return Err(refusal);
            }
            Err(FollowUpFailure::Uncertain(refusal)) => {
                let old_sha = expected_old_sha.clone();
                let _ = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
                    Box::pin(async move {
                        release_uncertain_follow_up_lease_in_tx(
                            conn,
                            ws,
                            signal_id,
                            repo_id,
                            lease_token,
                            &old_sha,
                        )
                        .await
                    })
                })
                .await;
                return Err(refusal);
            }
            Err(FollowUpFailure::LostLease) => {
                return Err(unavailable("lease"));
            }
        };

        let new_cumulative_files = record
            .cumulative_files
            .checked_add(applied_files)
            .ok_or(GateRefusal::TooLarge)?;
        let new_cumulative_bytes = record
            .cumulative_bytes
            .checked_add(effective_bytes)
            .ok_or(GateRefusal::TooLarge)?;

        let old_sha = expected_old_sha.clone();
        let new_sha = new_commit_sha.clone();
        let key = input.idempotency_key.clone();
        let digest = prepared.request_digest.clone();
        let committed = with_worker_github_signal_pr_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                commit_follow_up_in_tx(
                    conn,
                    ws,
                    signal_id,
                    repo_id,
                    lease_token,
                    &old_sha,
                    &new_sha,
                    applied_files,
                    new_cumulative_files,
                    new_cumulative_bytes,
                    pr_number,
                    &key,
                    &digest,
                )
                .await
            })
        })
        .await
        .map_err(|_| unavailable("db"))?;
        if !committed {
            return Err(unavailable("lease"));
        }

        trail.pr_number = Some(pr_number);
        trail.file_count = Some(applied_files);
        trail.bytes = Some(effective_bytes);
        Ok(AppendedBranchCommit {
            repository: repository.full_name,
            branch: prepared.branch,
            pr_number,
            commit_sha: new_commit_sha,
            file_count: applied_files,
            cumulative_files: new_cumulative_files,
            cumulative_bytes: new_cumulative_bytes,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_follow_up_commit(
        &self,
        workspace_id: Uuid,
        signal_id: Uuid,
        installation_id: i64,
        repo_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchCommit,
        expected_head_sha: &str,
        prior_files: usize,
        prior_bytes: usize,
        lease_token: Uuid,
        recover: Option<&RecoverFollowUpState>,
    ) -> Result<(String, usize, usize), FollowUpFailure> {
        let wrap_pre_error = |refusal: GateRefusal| {
            if recover.is_some() {
                FollowUpFailure::Uncertain(refusal)
            } else {
                FollowUpFailure::Definite(refusal)
            }
        };
        let key = self.app_key().await.map_err(wrap_pre_error)?;
        let jwt = key
            .sign_jwt(chrono::Utc::now().timestamp())
            .map_err(wrap_pre_error)?;
        drop(key);
        let token = self
            .mint_token(installation_id, repo_id, TokenScope::BranchPrWrite, &jwt)
            .await
            .map_err(wrap_pre_error)?;
        drop(jwt);
        let pool = self.pool.clone();
        let old_sha = expected_head_sha.to_string();
        let appended = self
            .append_commit_to_branch_with_fence(
                &token,
                installation_id,
                repo,
                prepared,
                expected_head_sha,
                prior_files,
                prior_bytes,
                recover,
                |pending_sha, files, bytes| {
                    let pool = pool.clone();
                    let old_sha = old_sha.clone();
                    let pending_sha = pending_sha.to_string();
                    async move {
                        with_worker_github_signal_pr_tx(&pool, workspace_id, move |conn| {
                            Box::pin(async move {
                                mark_follow_up_dispatching_in_tx(
                                    conn,
                                    workspace_id,
                                    signal_id,
                                    repo_id,
                                    lease_token,
                                    &old_sha,
                                    &pending_sha,
                                    files,
                                    bytes,
                                    SIGNAL_BRANCH_PR_IN_FLIGHT_SECONDS,
                                )
                                .await
                            })
                        })
                        .await
                        .map_err(|_| unavailable("db"))
                    }
                },
            )
            .await;
        self.revoke(&token).await;
        drop(token);
        appended
    }

    #[allow(clippy::too_many_arguments)]
    async fn append_commit_to_branch_with_fence<F, Fut>(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchCommit,
        expected_head_sha: &str,
        prior_files: usize,
        prior_bytes: usize,
        recover: Option<&RecoverFollowUpState>,
        before_ref_update: F,
    ) -> Result<(String, usize, usize), FollowUpFailure>
    where
        F: FnOnce(&str, usize, usize) -> Fut,
        Fut: std::future::Future<Output = Result<bool, GateRefusal>>,
    {
        if !prepared.branch.starts_with(SIGNAL_BRANCH_PREFIX) || !ref_is_plain(&prepared.branch) {
            return Err(FollowUpFailure::Definite(GateRefusal::InvalidInput));
        }
        let wrap_probe_err = |refusal: GateRefusal| {
            if recover.is_some() {
                FollowUpFailure::Uncertain(refusal)
            } else {
                FollowUpFailure::Definite(refusal)
            }
        };
        // 1. Read the recorded signal branch's current head and tree. When recovering an
        //    uncertain PATCH, if GitHub already moved to `pending_head_sha`, confirm without
        //    writing again; otherwise refuse with 0 writes on drift.
        let branch_resp = self
            .send(
                Endpoint::Branch,
                &Target::repo(installation_id, repo, Some(&prepared.branch)),
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
            .map_err(wrap_probe_err)?;
        let branch_json = match branch_resp.status().as_u16() {
            200 => read_json(branch_resp).await.map_err(wrap_probe_err)?,
            403 => return Err(wrap_probe_err(GateRefusal::NotPermitted)),
            404 => return Err(wrap_probe_err(GateRefusal::NotFound)),
            _ => return Err(wrap_probe_err(GateRefusal::Upstream)),
        };
        let current_head_sha = branch_json
            .pointer("/commit/sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or_else(|| wrap_probe_err(GateRefusal::Upstream))?
            .to_ascii_lowercase();
        if let Some(state) = recover {
            if current_head_sha == state.pending_head_sha {
                return Ok((
                    state.pending_head_sha.clone(),
                    state.pending_files,
                    state.pending_bytes,
                ));
            }
        }
        if current_head_sha != expected_head_sha {
            return Err(FollowUpFailure::Definite(GateRefusal::HeadMismatch));
        }
        let base_tree_sha = branch_json
            .pointer("/commit/commit/tree/sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(FollowUpFailure::Definite(GateRefusal::Upstream))?
            .to_string();

        // 2. Verify target paths against the branch's current tree and enforce cumulative PR
        //    file/byte ceilings before any GitHub write.
        let effective_bytes = self
            .verify_base_tree_changes(
                token,
                installation_id,
                repo,
                &base_tree_sha,
                &prepared.changes,
                prepared.total_bytes,
            )
            .await
            .map_err(FollowUpFailure::Definite)?;
        let added_files = prepared.changes.len();
        let total_files = prior_files
            .checked_add(added_files)
            .ok_or(FollowUpFailure::Definite(GateRefusal::TooLarge))?;
        let total_bytes = prior_bytes
            .checked_add(effective_bytes)
            .ok_or(FollowUpFailure::Definite(GateRefusal::TooLarge))?;
        if total_files > MAX_BRANCH_PR_FILES || total_bytes > MAX_BRANCH_PR_BYTES {
            return Err(FollowUpFailure::Definite(GateRefusal::TooLarge));
        }

        // 3. Create tree and commit parented on the verified head SHA.
        let repo_target = Target::repo(installation_id, repo, None);
        let tree_entries: Vec<Value> = prepared
            .changes
            .iter()
            .map(|change| match &change.content {
                Some(text) => json!({
                    "path": change.path,
                    "mode": change.mode,
                    "type": "blob",
                    "content": text,
                }),
                None => json!({
                    "path": change.path,
                    "mode": change.mode,
                    "type": "blob",
                    "sha": Value::Null,
                }),
            })
            .collect();
        let tree_body = json!({
            "base_tree": base_tree_sha,
            "tree": tree_entries,
        });
        let tree_resp = self
            .send(
                Endpoint::CreateTree,
                &repo_target,
                Credential::Installation(token),
                Some(&tree_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(FollowUpFailure::Definite)?;
        let tree_json = match tree_resp.status().as_u16() {
            201 => read_json(tree_resp)
                .await
                .map_err(FollowUpFailure::Definite)?,
            403 => return Err(FollowUpFailure::Definite(GateRefusal::NotPermitted)),
            _ => return Err(FollowUpFailure::Definite(GateRefusal::Upstream)),
        };
        let new_tree_sha = tree_json
            .get("sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(FollowUpFailure::Definite(GateRefusal::Upstream))?
            .to_string();

        let commit_body = json!({
            "message": prepared.commit_message,
            "tree": new_tree_sha,
            "parents": [current_head_sha],
        });
        let commit_resp = self
            .send(
                Endpoint::CreateCommit,
                &repo_target,
                Credential::Installation(token),
                Some(&commit_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(FollowUpFailure::Definite)?;
        let commit_json = match commit_resp.status().as_u16() {
            201 => read_json(commit_resp)
                .await
                .map_err(FollowUpFailure::Definite)?,
            403 => return Err(FollowUpFailure::Definite(GateRefusal::NotPermitted)),
            _ => return Err(FollowUpFailure::Definite(GateRefusal::Upstream)),
        };
        let new_commit_sha = commit_json
            .get("sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(FollowUpFailure::Definite(GateRefusal::Upstream))?
            .to_ascii_lowercase();

        // Fence and renew the lease right before advancing the ref on GitHub.
        let still_owner = before_ref_update(&new_commit_sha, added_files, effective_bytes)
            .await
            .map_err(FollowUpFailure::Definite)?;
        if !still_owner {
            return Err(FollowUpFailure::LostLease);
        }

        // 4. Advance the recorded `oort/signal/…` ref — the ONLY ref-update call site in the
        //    worker binary, always fast-forward (`force: false`).
        let update_body = json!({
            "sha": new_commit_sha,
            "force": false,
        });
        let update_resp = self
            .send(
                Endpoint::UpdateRef,
                &Target::repo(installation_id, repo, Some(&prepared.branch_suffix)),
                Credential::Installation(token),
                Some(&update_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(FollowUpFailure::Uncertain)?;
        match update_resp.status().as_u16() {
            200 => Ok((new_commit_sha, added_files, effective_bytes)),
            422 => Err(FollowUpFailure::Definite(GateRefusal::HeadMismatch)),
            403 => Err(FollowUpFailure::Definite(GateRefusal::NotPermitted)),
            404 => Err(FollowUpFailure::Definite(GateRefusal::NotFound)),
            _ => Err(FollowUpFailure::Uncertain(GateRefusal::Upstream)),
        }
    }

    #[cfg(test)]
    async fn create_branch_and_pr(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchPr,
    ) -> Result<(u64, String, usize), GateRefusal> {
        let done = self
            .create_branch_and_pr_with_fence(
                token,
                installation_id,
                repo,
                prepared,
                |_, _, _| async { Ok(true) },
            )
            .await
            .map_err(|failure| match failure {
                OpenBranchFailure::Definite(r) | OpenBranchFailure::Uncertain(r) => r,
                OpenBranchFailure::LostLease => GateRefusal::Unavailable,
            })?;
        Ok((done.pr_number, done.head_sha, done.effective_bytes))
    }

    async fn lookup_existing_pull(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        branch: &str,
    ) -> Result<Option<ExistingPullMatch>, GateRefusal> {
        let resp = self
            .send(
                Endpoint::ListPulls,
                &Target::repo(installation_id, repo, Some(branch)),
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await?;
        let json = match resp.status().as_u16() {
            200 => read_json(resp).await?,
            403 => return Err(GateRefusal::NotPermitted),
            404 => return Err(GateRefusal::NotFound),
            _ => return Err(GateRefusal::Upstream),
        };
        parse_existing_pull_for_branch(&json, branch)
    }

    #[allow(clippy::too_many_arguments)]
    async fn submit_pull_request(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchPr,
        default_branch: &str,
        head_sha: String,
        file_count: usize,
        effective_bytes: usize,
        allow_definite_release: bool,
    ) -> Result<OpenBranchDone, OpenBranchFailure> {
        let repo_target = Target::repo(installation_id, repo, None);
        let pr_body = json!({
            "title": prepared.pr_title,
            "head": prepared.branch,
            "base": default_branch,
            "body": prepared.pr_body,
        });
        let pr_resp = self
            .send(
                Endpoint::CreatePull,
                &repo_target,
                Credential::Installation(token),
                Some(&pr_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Uncertain)?;
        let pr_json = match pr_resp.status().as_u16() {
            201 => read_json(pr_resp)
                .await
                .map_err(OpenBranchFailure::Uncertain)?,
            400 | 401 | 403 => {
                let refusal = if pr_resp.status().as_u16() == 403 {
                    GateRefusal::NotPermitted
                } else {
                    GateRefusal::Upstream
                };
                if allow_definite_release {
                    return Err(OpenBranchFailure::Definite(refusal));
                }
                return Err(OpenBranchFailure::Uncertain(refusal));
            }
            404 => {
                if allow_definite_release {
                    return Err(OpenBranchFailure::Definite(GateRefusal::NotFound));
                }
                return Err(OpenBranchFailure::Uncertain(GateRefusal::NotFound));
            }
            _ => return Err(OpenBranchFailure::Uncertain(GateRefusal::Upstream)),
        };
        let pr_number = pr_json
            .get("number")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)
            .ok_or(OpenBranchFailure::Uncertain(GateRefusal::Upstream))?;
        Ok(OpenBranchDone {
            pr_number,
            head_sha,
            file_count,
            effective_bytes,
            is_open: true,
        })
    }

    async fn recover_open_branch_pr_with_fence<F, Fut>(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchPr,
        state: &RecoverOpenState,
        before_ref_write: F,
    ) -> Result<OpenBranchDone, OpenBranchFailure>
    where
        F: FnOnce(&str, usize, usize) -> Fut,
        Fut: std::future::Future<Output = Result<bool, GateRefusal>>,
    {
        if !prepared.branch.starts_with(SIGNAL_BRANCH_PREFIX) || !ref_is_plain(&prepared.branch) {
            return Err(OpenBranchFailure::Uncertain(GateRefusal::InvalidInput));
        }
        // 1. Check whether GitHub already opened the PR for `prepared.branch` (0 writes).
        if let Some(existing) = self
            .lookup_existing_pull(token, installation_id, repo, &prepared.branch)
            .await
            .map_err(OpenBranchFailure::Uncertain)?
        {
            let head_sha = existing
                .head_sha
                .or_else(|| state.pending_head_sha.clone())
                .ok_or(OpenBranchFailure::Uncertain(GateRefusal::Upstream))?;
            let file_count = state.pending_files.unwrap_or(prepared.changes.len());
            let effective_bytes = state.pending_bytes.unwrap_or(prepared.total_bytes);
            return Ok(OpenBranchDone {
                pr_number: existing.pr_number,
                head_sha,
                file_count,
                effective_bytes,
                is_open: existing.is_open,
            });
        }

        // 2. GitHub confirmed 0 PRs exist for `prepared.branch`. Check whether our prior attempt
        //    already created the branch ref (matching `pending_head_sha`) or whether neither
        //    branch nor PR exists yet.
        let repo_target = Target::repo(installation_id, repo, None);
        let repo_resp = self
            .send(
                Endpoint::Repository,
                &repo_target,
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Uncertain)?;
        let repo_json = match repo_resp.status().as_u16() {
            200 => read_json(repo_resp)
                .await
                .map_err(OpenBranchFailure::Uncertain)?,
            403 => return Err(OpenBranchFailure::Uncertain(GateRefusal::NotPermitted)),
            404 => return Err(OpenBranchFailure::Uncertain(GateRefusal::NotFound)),
            _ => return Err(OpenBranchFailure::Uncertain(GateRefusal::Upstream)),
        };
        let default_branch = repo_json
            .get("default_branch")
            .and_then(Value::as_str)
            .filter(|branch| ref_is_plain(branch))
            .ok_or(OpenBranchFailure::Uncertain(GateRefusal::Upstream))?
            .to_string();
        if default_branch == prepared.branch {
            return Err(OpenBranchFailure::Definite(GateRefusal::BranchExists));
        }

        let exists_resp = self
            .send(
                Endpoint::Branch,
                &Target::repo(installation_id, repo, Some(&prepared.branch)),
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Uncertain)?;
        match exists_resp.status().as_u16() {
            200 => {
                let branch_json = read_json(exists_resp)
                    .await
                    .map_err(OpenBranchFailure::Uncertain)?;
                let branch_sha = branch_json
                    .pointer("/commit/sha")
                    .and_then(Value::as_str)
                    .filter(|sha| branch_pr::is_git_sha_hex(sha))
                    .ok_or(OpenBranchFailure::Uncertain(GateRefusal::Upstream))?
                    .to_ascii_lowercase();
                if state.pending_head_sha.as_deref() == Some(branch_sha.as_str()) {
                    let file_count = state.pending_files.unwrap_or(prepared.changes.len());
                    let effective_bytes = state.pending_bytes.unwrap_or(prepared.total_bytes);
                    let still_owner = before_ref_write(&branch_sha, file_count, effective_bytes)
                        .await
                        .map_err(OpenBranchFailure::Uncertain)?;
                    if !still_owner {
                        return Err(OpenBranchFailure::LostLease);
                    }
                    return self
                        .submit_pull_request(
                            token,
                            installation_id,
                            repo,
                            prepared,
                            &default_branch,
                            branch_sha,
                            file_count,
                            effective_bytes,
                            true,
                        )
                        .await;
                }
                // Confirmed 0 PRs exist and the branch head does not match our pending commit.
                Err(OpenBranchFailure::Definite(GateRefusal::BranchExists))
            }
            404 => {
                // Confirmed neither PR nor branch exists on GitHub: run the full create path.
                self.create_branch_and_pr_with_fence(
                    token,
                    installation_id,
                    repo,
                    prepared,
                    before_ref_write,
                )
                .await
            }
            403 => Err(OpenBranchFailure::Uncertain(GateRefusal::NotPermitted)),
            _ => Err(OpenBranchFailure::Uncertain(GateRefusal::Upstream)),
        }
    }

    async fn create_branch_and_pr_with_fence<F, Fut>(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        prepared: &branch_pr::PreparedBranchPr,
        before_ref_write: F,
    ) -> Result<OpenBranchDone, OpenBranchFailure>
    where
        F: FnOnce(&str, usize, usize) -> Fut,
        Fut: std::future::Future<Output = Result<bool, GateRefusal>>,
    {
        if !prepared.branch.starts_with(SIGNAL_BRANCH_PREFIX) || !ref_is_plain(&prepared.branch) {
            return Err(OpenBranchFailure::Definite(GateRefusal::InvalidInput));
        }
        let repo_target = Target::repo(installation_id, repo, None);
        // 1. Read the repository's default branch directly from GitHub (never caller-supplied).
        let repo_resp = self
            .send(
                Endpoint::Repository,
                &repo_target,
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Definite)?;
        let repo_json = match repo_resp.status().as_u16() {
            200 => read_json(repo_resp)
                .await
                .map_err(OpenBranchFailure::Definite)?,
            403 => return Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted)),
            404 => return Err(OpenBranchFailure::Definite(GateRefusal::NotFound)),
            _ => return Err(OpenBranchFailure::Definite(GateRefusal::Upstream)),
        };
        let default_branch = repo_json
            .get("default_branch")
            .and_then(Value::as_str)
            .filter(|branch| ref_is_plain(branch))
            .ok_or(OpenBranchFailure::Definite(GateRefusal::Upstream))?
            .to_string();
        if default_branch == prepared.branch {
            return Err(OpenBranchFailure::Definite(GateRefusal::BranchExists));
        }

        // 2. Read the default branch's current head commit SHA and base tree SHA.
        let base_resp = self
            .send(
                Endpoint::Branch,
                &Target::repo(installation_id, repo, Some(&default_branch)),
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Definite)?;
        let base_json = match base_resp.status().as_u16() {
            200 => read_json(base_resp)
                .await
                .map_err(OpenBranchFailure::Definite)?,
            403 => return Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted)),
            404 => return Err(OpenBranchFailure::Definite(GateRefusal::NotFound)),
            _ => return Err(OpenBranchFailure::Definite(GateRefusal::Upstream)),
        };
        let base_commit_sha = base_json
            .pointer("/commit/sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(OpenBranchFailure::Definite(GateRefusal::Upstream))?
            .to_string();
        let base_tree_sha = base_json
            .pointer("/commit/commit/tree/sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(OpenBranchFailure::Definite(GateRefusal::Upstream))?
            .to_string();

        // 3. Refuse before any GitHub write if the server-named branch already exists.
        let exists_resp = self
            .send(
                Endpoint::Branch,
                &Target::repo(installation_id, repo, Some(&prepared.branch)),
                Credential::Installation(token),
                None,
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Definite)?;
        match exists_resp.status().as_u16() {
            200 => return Err(OpenBranchFailure::Definite(GateRefusal::BranchExists)),
            404 => {}
            403 => return Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted)),
            _ => return Err(OpenBranchFailure::Definite(GateRefusal::Upstream)),
        }

        // 4. Verify every target path and ancestor against the default branch's base tree before
        //    any GitHub write: reject directory replace/delete, non-directory ancestors, special
        //    modes (120000/160000), existing binaries, missing delete targets, and unverifiable
        //    tree/blob responses all-or-nothing.
        let effective_bytes = self
            .verify_base_tree_changes(
                token,
                installation_id,
                repo,
                &base_tree_sha,
                &prepared.changes,
                prepared.total_bytes,
            )
            .await
            .map_err(OpenBranchFailure::Definite)?;

        // 5. Create the new tree (text files 100644/100755 create/modify, or sha=null delete).
        let tree_entries: Vec<Value> = prepared
            .changes
            .iter()
            .map(|change| match &change.content {
                Some(text) => json!({
                    "path": change.path,
                    "mode": change.mode,
                    "type": "blob",
                    "content": text,
                }),
                None => json!({
                    "path": change.path,
                    "mode": change.mode,
                    "type": "blob",
                    "sha": Value::Null,
                }),
            })
            .collect();
        let tree_body = json!({
            "base_tree": base_tree_sha,
            "tree": tree_entries,
        });
        let tree_resp = self
            .send(
                Endpoint::CreateTree,
                &repo_target,
                Credential::Installation(token),
                Some(&tree_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Definite)?;
        let tree_json = match tree_resp.status().as_u16() {
            201 => read_json(tree_resp)
                .await
                .map_err(OpenBranchFailure::Definite)?,
            403 => return Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted)),
            _ => return Err(OpenBranchFailure::Definite(GateRefusal::Upstream)),
        };
        let new_tree_sha = tree_json
            .get("sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(OpenBranchFailure::Definite(GateRefusal::Upstream))?
            .to_string();

        // 6. Create the commit parented on the default branch's current head.
        let commit_body = json!({
            "message": prepared.commit_message,
            "tree": new_tree_sha,
            "parents": [base_commit_sha],
        });
        let commit_resp = self
            .send(
                Endpoint::CreateCommit,
                &repo_target,
                Credential::Installation(token),
                Some(&commit_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Definite)?;
        let commit_json = match commit_resp.status().as_u16() {
            201 => read_json(commit_resp)
                .await
                .map_err(OpenBranchFailure::Definite)?,
            403 => return Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted)),
            _ => return Err(OpenBranchFailure::Definite(GateRefusal::Upstream)),
        };
        let new_commit_sha = commit_json
            .get("sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .ok_or(OpenBranchFailure::Definite(GateRefusal::Upstream))?
            .to_ascii_lowercase();

        // Fence and persist pending commit metadata + renew the lease right before CreateRef /
        // CreatePull so a slow worker whose lease was handed off stops before any ref or PR write.
        let file_count = prepared.changes.len();
        let still_owner = before_ref_write(&new_commit_sha, file_count, effective_bytes)
            .await
            .map_err(OpenBranchFailure::Definite)?;
        if !still_owner {
            return Err(OpenBranchFailure::LostLease);
        }

        // 7. Create the new branch ref — the ONLY ref-write call site in the worker binary.
        let ref_body = json!({
            "ref": format!("refs/heads/{}", prepared.branch),
            "sha": new_commit_sha,
        });
        let ref_resp = self
            .send(
                Endpoint::CreateRef,
                &repo_target,
                Credential::Installation(token),
                Some(&ref_body),
                "application/vnd.github+json",
            )
            .await
            .map_err(OpenBranchFailure::Uncertain)?;
        match ref_resp.status().as_u16() {
            201 => {}
            422 => return Err(OpenBranchFailure::Definite(GateRefusal::BranchExists)),
            403 => return Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted)),
            404 => return Err(OpenBranchFailure::Definite(GateRefusal::NotFound)),
            _ => return Err(OpenBranchFailure::Uncertain(GateRefusal::Upstream)),
        }

        // 8. Open the PR against the default branch with the server-framed title and body.
        self.submit_pull_request(
            token,
            installation_id,
            repo,
            prepared,
            &default_branch,
            new_commit_sha,
            file_count,
            effective_bytes,
            true,
        )
        .await
    }

    async fn verify_base_tree_changes(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        base_tree_sha: &str,
        changes: &[branch_pr::PreparedFileChange],
        initial_bytes: usize,
    ) -> Result<usize, GateRefusal> {
        let mut tree_cache: HashMap<String, Vec<GitTreeEntry>> = HashMap::new();
        let mut verified_blobs: HashMap<String, usize> = HashMap::new();
        let mut effective_total_bytes = initial_bytes;

        for change in changes {
            let mut current_tree_sha = base_tree_sha.to_string();
            for (idx, segment) in change.segments.iter().enumerate() {
                let is_leaf = idx + 1 == change.segments.len();
                let seg_lower = segment.to_lowercase();
                let entries = self
                    .fetch_git_tree(
                        token,
                        installation_id,
                        repo,
                        &current_tree_sha,
                        &mut tree_cache,
                    )
                    .await?;
                // Reject case-colliding siblings in the same directory so a write cannot shadow
                // an existing entry on case-insensitive checkouts.
                if entries
                    .iter()
                    .any(|entry| entry.path != *segment && entry.path.to_lowercase() == seg_lower)
                {
                    return Err(GateRefusal::InvalidInput);
                }
                let matched = entries.iter().find(|entry| entry.path == *segment).cloned();
                let Some(entry) = matched else {
                    if change.content.is_none() {
                        return Err(GateRefusal::NotFound);
                    }
                    break;
                };
                if !is_leaf {
                    if entry.mode == "040000" && entry.entry_type == "tree" {
                        let next_sha = entry
                            .sha
                            .as_deref()
                            .filter(|sha| branch_pr::is_git_sha_hex(sha))
                            .ok_or(GateRefusal::Upstream)?;
                        current_tree_sha = next_sha.to_string();
                        continue;
                    }
                    if matches!(
                        entry.mode.as_str(),
                        "100644" | "100755" | "120000" | "160000"
                    ) {
                        return Err(GateRefusal::InvalidInput);
                    }
                    return Err(GateRefusal::Upstream);
                }
                if entry.mode == "040000"
                    || entry.entry_type == "tree"
                    || entry.mode == "120000"
                    || entry.mode == "160000"
                    || entry.entry_type == "commit"
                {
                    return Err(GateRefusal::InvalidInput);
                }
                if !matches!(entry.mode.as_str(), "100644" | "100755") || entry.entry_type != "blob"
                {
                    return Err(GateRefusal::Upstream);
                }
                let blob_sha = entry
                    .sha
                    .as_deref()
                    .filter(|sha| branch_pr::is_git_sha_hex(sha))
                    .ok_or(GateRefusal::Upstream)?;
                let existing_len = self
                    .verify_existing_text_blob(
                        token,
                        installation_id,
                        repo,
                        blob_sha,
                        entry.size,
                        &mut verified_blobs,
                    )
                    .await?;
                if change.content.is_none() {
                    effective_total_bytes = effective_total_bytes
                        .checked_add(existing_len)
                        .ok_or(GateRefusal::TooLarge)?;
                    if effective_total_bytes > MAX_BRANCH_PR_BYTES {
                        return Err(GateRefusal::TooLarge);
                    }
                }
            }
        }
        Ok(effective_total_bytes)
    }

    async fn fetch_git_tree<'a>(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        tree_sha: &str,
        cache: &'a mut HashMap<String, Vec<GitTreeEntry>>,
    ) -> Result<&'a [GitTreeEntry], GateRefusal> {
        if !branch_pr::is_git_sha_hex(tree_sha) {
            return Err(GateRefusal::Upstream);
        }
        if !cache.contains_key(tree_sha) {
            let response = self
                .send(
                    Endpoint::GitTree,
                    &Target::repo_sha(installation_id, repo, tree_sha),
                    Credential::Installation(token),
                    None,
                    "application/vnd.github+json",
                )
                .await?;
            let body = match response.status().as_u16() {
                200 => read_json_with_limit(response, MAX_TREE_JSON_BYTES).await?,
                403 => return Err(GateRefusal::NotPermitted),
                _ => return Err(GateRefusal::Upstream),
            };
            let parsed = parse_git_tree(tree_sha, &body)?;
            cache.insert(tree_sha.to_string(), parsed);
        }
        Ok(cache.get(tree_sha).map(Vec::as_slice).unwrap_or_default())
    }

    async fn verify_existing_text_blob(
        &self,
        token: &InstallationToken,
        installation_id: i64,
        repo: (&str, &str),
        blob_sha: &str,
        expected_size: Option<u64>,
        verified_blobs: &mut HashMap<String, usize>,
    ) -> Result<usize, GateRefusal> {
        if !branch_pr::is_git_sha_hex(blob_sha) {
            return Err(GateRefusal::Upstream);
        }
        if let Some(&len) = verified_blobs.get(blob_sha) {
            return Ok(len);
        }
        if expected_size.is_some_and(|size| size > MAX_REPO_FILE_BYTES as u64) {
            return Err(GateRefusal::TooLarge);
        }
        let mut response = self
            .send(
                Endpoint::GitBlob,
                &Target::repo_sha(installation_id, repo, blob_sha),
                Credential::Installation(token),
                None,
                "application/vnd.github.raw+json",
            )
            .await?;
        match response.status().as_u16() {
            200 => {}
            403 => return Err(GateRefusal::NotPermitted),
            _ => return Err(GateRefusal::Upstream),
        }
        // Require the raw GitHub media type so a JSON base64 wrapper cannot masquerade as UTF-8
        // text for an underlying binary blob.
        let is_raw = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .map(|media| media.trim().to_ascii_lowercase())
            .is_some_and(|media| {
                media == "application/vnd.github.raw" || media == "application/vnd.github.v3.raw"
            });
        if !is_raw {
            return Err(GateRefusal::Upstream);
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
                Ok(None) => break,
                Err(_) => return Err(unavailable("read")),
            }
        }
        if expected_size.is_some_and(|expected| bytes.len() as u64 != expected) {
            return Err(GateRefusal::Upstream);
        }
        branch_pr::validate_text_bytes(&bytes)?;
        let len = bytes.len();
        verified_blobs.insert(blob_sha.to_string(), len);
        Ok(len)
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
            Ok(GateAnswer::File(_) | GateAnswer::BranchPr(_) | GateAnswer::BranchCommit(_)) => {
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
    /// minimum permission scope. A grant wider than asked (or missing required writes) is revoked
    /// and refused.
    async fn mint_token(
        &self,
        installation_id: i64,
        repo_id: i64,
        scope: TokenScope,
        jwt: &AppJwt,
    ) -> Result<InstallationToken, GateRefusal> {
        let body = narrowed_grant(repo_id, scope);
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
        if !grant_matches_scope(answer.get("permissions"), scope) {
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
                Endpoint::Repository => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    segments.extend(["repos", owner, name]);
                }
                Endpoint::Branch => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    let branch = target.branch.unwrap_or("");
                    segments.extend(["repos", owner, name, "branches", branch]);
                }
                Endpoint::GitTree => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    let sha = target.git_sha.unwrap_or("");
                    segments.extend(["repos", owner, name, "git", "trees", sha]);
                }
                Endpoint::GitBlob => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    let sha = target.git_sha.unwrap_or("");
                    segments.extend(["repos", owner, name, "git", "blobs", sha]);
                }
                Endpoint::CreateTree => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    segments.extend(["repos", owner, name, "git", "trees"]);
                }
                Endpoint::CreateCommit => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    segments.extend(["repos", owner, name, "git", "commits"]);
                }
                Endpoint::CreateRef => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    segments.extend(["repos", owner, name, "git", "refs"]);
                }
                Endpoint::UpdateRef => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    let suffix = target.branch.unwrap_or("");
                    segments.extend([
                        "repos", owner, name, "git", "refs", "heads", "oort", "signal", suffix,
                    ]);
                }
                Endpoint::ListPulls | Endpoint::CreatePull => {
                    let (owner, name) = target.repository.unwrap_or(("", ""));
                    segments.extend(["repos", owner, name, "pulls"]);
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
        } else if endpoint == Endpoint::ListPulls {
            let (owner, _) = target.repository.unwrap_or(("", ""));
            let branch = target.branch.unwrap_or("");
            let head = format!("{owner}:{branch}");
            url.query_pairs_mut()
                .append_pair("head", &head)
                .append_pair("state", "all")
                .append_pair("per_page", "2");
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
        if let Some(branch) = &trail.branch {
            detail["branch"] = json!(branch);
        }
        if let Some(pr_number) = trail.pr_number {
            detail["pr_number"] = json!(pr_number);
        }
        if let Some(file_count) = trail.file_count {
            detail["file_count"] = json!(file_count);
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

/// The mint body: one repository and the job's minimum permission set, nothing wider.
fn narrowed_grant(repo_id: i64, scope: TokenScope) -> Value {
    match scope {
        TokenScope::ContentsRead => json!({
            "repository_ids": [repo_id],
            "permissions": { "contents": "read" },
        }),
        TokenScope::MetadataRead => json!({
            "repository_ids": [repo_id],
            "permissions": { "metadata": "read" },
        }),
        TokenScope::BranchPrWrite => json!({
            "repository_ids": [repo_id],
            "permissions": { "contents": "write", "pull_requests": "write" },
        }),
    }
}

fn grant_matches_scope(permissions: Option<&Value>, scope: TokenScope) -> bool {
    let Some(map) = permissions.and_then(Value::as_object) else {
        return false;
    };
    if map.is_empty() {
        return false;
    }
    match scope {
        TokenScope::ContentsRead => map.iter().all(|(name, level)| {
            level.as_str() == Some("read") && matches!(name.as_str(), "contents" | "metadata")
        }),
        TokenScope::MetadataRead => map
            .iter()
            .all(|(name, level)| level.as_str() == Some("read") && name == "metadata"),
        TokenScope::BranchPrWrite => {
            map.get("contents").and_then(Value::as_str) == Some("write")
                && map.get("pull_requests").and_then(Value::as_str) == Some("write")
                && map.iter().all(|(name, level)| {
                    matches!(
                        (name.as_str(), level.as_str()),
                        ("contents", Some("write"))
                            | ("pull_requests", Some("write"))
                            | ("metadata", Some("read"))
                    )
                })
        }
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct GitTreeEntry {
    path: String,
    mode: String,
    entry_type: String,
    sha: Option<String>,
    size: Option<u64>,
}

/// Parse one non-recursive `GET /repos/{owner}/{repo}/git/trees/{tree_sha}` response.
/// Fails closed on truncation, mismatched tree SHA, malformed/nested/duplicate entries.
fn parse_git_tree(expected_sha: &str, body: &Value) -> Result<Vec<GitTreeEntry>, GateRefusal> {
    let obj = body.as_object().ok_or(GateRefusal::Upstream)?;
    if obj.get("sha").and_then(Value::as_str) != Some(expected_sha) {
        return Err(GateRefusal::Upstream);
    }
    if obj.get("truncated").and_then(Value::as_bool) != Some(false) {
        return Err(GateRefusal::Upstream);
    }
    let items = obj
        .get("tree")
        .and_then(Value::as_array)
        .ok_or(GateRefusal::Upstream)?;
    let mut seen = HashSet::with_capacity(items.len());
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let map = item.as_object().ok_or(GateRefusal::Upstream)?;
        let path = map
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty() && !p.contains('/') && !p.chars().any(char::is_control))
            .ok_or(GateRefusal::Upstream)?
            .to_string();
        if !seen.insert(path.clone()) {
            return Err(GateRefusal::Upstream);
        }
        let mode = map
            .get("mode")
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
            .ok_or(GateRefusal::Upstream)?
            .to_string();
        let entry_type = map
            .get("type")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .ok_or(GateRefusal::Upstream)?
            .to_string();
        let sha = match map.get("sha") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => return Err(GateRefusal::Upstream),
        };
        let size = match map.get("size") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_u64().ok_or(GateRefusal::Upstream)?),
        };
        entries.push(GitTreeEntry {
            path,
            mode,
            entry_type,
            sha,
            size,
        });
    }
    Ok(entries)
}

/// Parse `GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=all` for recovery.
/// Matches only a PR whose `head.ref` equals `expected_branch`, and fails closed on malformed JSON.
fn parse_existing_pull_for_branch(
    body: &Value,
    expected_branch: &str,
) -> Result<Option<ExistingPullMatch>, GateRefusal> {
    let pulls = body.as_array().ok_or(GateRefusal::Upstream)?;
    for item in pulls {
        let obj = item.as_object().ok_or(GateRefusal::Upstream)?;
        let head = obj
            .get("head")
            .and_then(Value::as_object)
            .ok_or(GateRefusal::Upstream)?;
        let head_ref = head
            .get("ref")
            .and_then(Value::as_str)
            .ok_or(GateRefusal::Upstream)?;
        if head_ref != expected_branch {
            continue;
        }
        let pr_number = obj
            .get("number")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)
            .ok_or(GateRefusal::Upstream)?;
        let head_sha = head
            .get("sha")
            .and_then(Value::as_str)
            .filter(|sha| branch_pr::is_git_sha_hex(sha))
            .map(str::to_ascii_lowercase);
        let state = obj
            .get("state")
            .and_then(Value::as_str)
            .ok_or(GateRefusal::Upstream)?;
        let is_open = match state {
            "open" => true,
            "closed" => false,
            _ => return Err(GateRefusal::Upstream),
        };
        return Ok(Some(ExistingPullMatch {
            pr_number,
            head_sha,
            is_open,
        }));
    }
    Ok(None)
}

fn unavailable(stage: &'static str) -> GateRefusal {
    tracing::warn!(stage, "github gate: unavailable");
    GateRefusal::Unavailable
}

async fn read_json(response: reqwest::Response) -> Result<Value, GateRefusal> {
    read_json_with_limit(response, MAX_API_JSON_BYTES).await
}

async fn read_json_with_limit(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Value, GateRefusal> {
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        return Err(GateRefusal::Upstream);
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > max_bytes {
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
        assert!(!GithubGateConfig::new(Some("k".into()), true).branch_pr_enabled());
        assert!(GithubGateConfig::new(Some("k".into()), false)
            .with_branch_pr_enabled(true)
            .branch_pr_enabled());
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
        // Read jobs do not need the write grant; OpenBranchPr does.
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
        assert!(GateJob::OpenBranchPr(OpenBranchPrInput {
            repository: "a/b".into(),
            address_id: Uuid::new_v4(),
            idempotency_key: "k-1".into(),
            signal_number: 1,
            signal_id: Uuid::new_v4(),
            signal_url: "https://oort.example/s/1".into(),
            responsible_person: "owner".into(),
            agent_name: "bot".into(),
            title: "fix".into(),
            description: "desc".into(),
            extra_deny_paths: vec![],
            changes: vec![],
        })
        .needs_write());
        assert!(GateJob::AppendBranchCommit(AppendBranchCommitInput {
            repository: "a/b".into(),
            signal_id: Uuid::new_v4(),
            branch: "oort/signal/1-01234567".into(),
            idempotency_key: "k-2".into(),
            commit_message: "follow-up".into(),
            extra_deny_paths: vec![],
            changes: vec![],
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

    /// The mint body is exactly one repository and the job's minimum permission set — nothing wider.
    #[test]
    fn the_grant_is_narrowed_to_one_repository_and_minimum_permissions() {
        assert_eq!(
            narrowed_grant(99, TokenScope::ContentsRead),
            json!({"repository_ids": [99], "permissions": {"contents": "read"}})
        );
        assert_eq!(
            narrowed_grant(99, TokenScope::MetadataRead),
            json!({"repository_ids": [99], "permissions": {"metadata": "read"}})
        );
        assert_eq!(
            narrowed_grant(99, TokenScope::BranchPrWrite),
            json!({
                "repository_ids": [99],
                "permissions": {"contents": "write", "pull_requests": "write"}
            })
        );
        assert!(grant_matches_scope(
            Some(&json!({"contents": "write", "pull_requests": "write", "metadata": "read"})),
            TokenScope::BranchPrWrite
        ));
        assert!(grant_matches_scope(
            Some(&json!({"contents": "write", "pull_requests": "write"})),
            TokenScope::BranchPrWrite
        ));
        for bad in [
            json!({"contents": "read", "pull_requests": "write"}),
            json!({"contents": "write", "pull_requests": "write", "workflows": "write"}),
            json!({"contents": "write", "pull_requests": "write", "administration": "read"}),
            json!({"contents": "write"}),
        ] {
            assert!(
                !grant_matches_scope(Some(&bad), TokenScope::BranchPrWrite),
                "{bad}"
            );
        }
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
    fn parsed_branch_rules_summary_evaluates_protection_without_raw_fields() {
        use momo_settings::github_gate_job::SignalRepoRegistrationRefusal as R;
        const M: &str = "RAW-BYPASS-MARKER-7834";
        let raw = json!([{"type": "pull_request", "bypass_actors": [{"note": M}], "parameters": {"required_approving_review_count": 2, "raw": M}}]);
        let ok = parse_branch_rules(&raw).expect("summary");
        assert!(ok.check_default_branch_protection().is_ok() && !format!("{ok:?}").contains(M));
        let (e, d, z) = (
            json!([]),
            json!([{"type": "deletion"}]),
            json!([{"type": "pull_request", "parameters": {"required_approving_review_count": 0}}]),
        );
        for (v, err) in [
            (e, R::NoBranchRules),
            (d, R::PullRequestNotRequired),
            (z, R::ApprovingReviewRequired),
        ] {
            let s = parse_branch_rules(&v).expect("summary");
            assert_eq!(s.check_default_branch_protection(), Err(err));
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

    /// ADR-0205 증보 A3 / A4: the gate calls exactly these fifteen endpoints with these methods.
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
                ("GET".to_string(), "/repos/{owner}/{repo}"),
                ("GET".to_string(), "/repos/{owner}/{repo}/branches/{branch}"),
                (
                    "GET".to_string(),
                    "/repos/{owner}/{repo}/git/trees/{tree_sha}"
                ),
                (
                    "GET".to_string(),
                    "/repos/{owner}/{repo}/git/blobs/{blob_sha}"
                ),
                ("POST".to_string(), "/repos/{owner}/{repo}/git/trees"),
                ("POST".to_string(), "/repos/{owner}/{repo}/git/commits"),
                ("POST".to_string(), "/repos/{owner}/{repo}/git/refs"),
                (
                    "PATCH".to_string(),
                    "/repos/{owner}/{repo}/git/refs/heads/oort/signal/{branch}"
                ),
                ("GET".to_string(), "/repos/{owner}/{repo}/pulls"),
                ("POST".to_string(), "/repos/{owner}/{repo}/pulls"),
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
                git_sha: None,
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
                git_sha: None,
            },
        );
        assert_eq!(rules_url.host_str(), Some("api.github.com"));
        assert_eq!(
            rules_url.path(),
            "/repos/acme/widgets/rules/branches/release%2F1.2%3Fx%23y"
        );
        assert_eq!(rules_url.query(), None);
        assert_eq!(rules_url.fragment(), None);

        let branch_url = gate.url_for(
            Endpoint::Branch,
            &Target::repo(7, ("acme", "widgets"), Some("oort/signal/42-01234567")),
        );
        assert_eq!(
            branch_url.path(),
            "/repos/acme/widgets/branches/oort%2Fsignal%2F42-01234567"
        );
        assert_eq!(
            gate.url_for(
                Endpoint::GitTree,
                &Target::repo_sha(7, ("acme", "widgets"), "2222222222222222222222222222222222222222")
            )
            .as_str(),
            "https://api.github.com/repos/acme/widgets/git/trees/2222222222222222222222222222222222222222"
        );
        assert_eq!(
            gate.url_for(
                Endpoint::GitBlob,
                &Target::repo_sha(7, ("acme", "widgets"), "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
            )
            .as_str(),
            "https://api.github.com/repos/acme/widgets/git/blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        );
        assert_eq!(
            gate.url_for(
                Endpoint::CreateRef,
                &Target::repo(7, ("acme", "widgets"), None)
            )
            .as_str(),
            "https://api.github.com/repos/acme/widgets/git/refs"
        );
        assert_eq!(
            gate.url_for(
                Endpoint::UpdateRef,
                &Target::repo(7, ("acme", "widgets"), Some("42-01234567"))
            )
            .as_str(),
            "https://api.github.com/repos/acme/widgets/git/refs/heads/oort/signal/42-01234567"
        );
        let list_pulls_url = gate.url_for(
            Endpoint::ListPulls,
            &Target::repo(7, ("acme", "widgets"), Some("oort/signal/42-01234567")),
        );
        assert_eq!(list_pulls_url.path(), "/repos/acme/widgets/pulls");
        assert_eq!(
            list_pulls_url.query(),
            Some("head=acme%3Aoort%2Fsignal%2F42-01234567&state=all&per_page=2")
        );
        assert_eq!(
            gate.url_for(
                Endpoint::CreatePull,
                &Target::repo(7, ("acme", "widgets"), None)
            )
            .as_str(),
            "https://api.github.com/repos/acme/widgets/pulls"
        );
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

    const ALWAYS_FORBIDDEN_FRAGMENTS: &[&str] = &[
        "/merge",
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

    fn scan_forbidden_github_calls(production: &str, is_gate: bool) -> Vec<String> {
        let mut offenders = Vec::new();
        for line in code_lines(production) {
            for fragment in ALWAYS_FORBIDDEN_FRAGMENTS {
                if line.contains(fragment) {
                    offenders.push(format!("{fragment}: {line}"));
                }
            }
            let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
            if compact.contains("\"force\":true") {
                offenders.push(format!("force: true is forbidden: {line}"));
            }
            if !is_gate
                && (line.contains("/git/refs")
                    || line.contains("/git/refs/")
                    || line.contains("\"git\", \"refs\""))
            {
                offenders.push(format!("/git/refs outside gate: {line}"));
            }
        }
        if is_gate {
            let lines = code_lines(production);
            let joined = lines.join("\n");
            // Exactly two `/git/refs` templates: CreateRef and UpdateRef (`heads/oort/signal/...`).
            if joined.matches("/git/refs").count() != 2 {
                offenders.push(format!(
                    "expected exactly 2 /git/refs templates in gate, found {}",
                    joined.matches("/git/refs").count()
                ));
            }
            let ref_update_lines: Vec<&&str> = lines
                .iter()
                .filter(|line| line.contains("/git/refs/"))
                .collect();
            if ref_update_lines.len() != 1
                || !ref_update_lines[0].contains("/git/refs/heads/oort/signal/")
            {
                offenders.push(format!(
                    "expected exactly 1 /git/refs/heads/oort/signal/ template in gate, found {ref_update_lines:?}"
                ));
            }
            // Exactly two ref segment builders: CreateRef and UpdateRef (pinned to heads/oort/signal).
            if joined.matches("\"git\", \"refs\"").count() != 2 {
                offenders.push(format!(
                    "expected exactly 2 ref segment builders in gate, found {}",
                    joined.matches("\"git\", \"refs\"").count()
                ));
            }
            if joined
                .matches("\"git\", \"refs\", \"heads\", \"oort\", \"signal\"")
                .count()
                != 1
            {
                offenders.push(
                    "expected exactly 1 heads/oort/signal ref-update segment builder in gate"
                        .into(),
                );
            }
            // Exactly one `PATCH` method in the gate (UpdateRef only, never default branch).
            if joined.matches("Method::PATCH").count() != 1 {
                offenders.push(format!(
                    "expected exactly 1 Method::PATCH in gate, found {}",
                    joined.matches("Method::PATCH").count()
                ));
            }
            // Exactly one `DELETE` method in the gate (RevokeToken only — never delete a ref).
            if joined.matches("Method::DELETE").count() != 1 {
                offenders.push(format!(
                    "expected exactly 1 Method::DELETE in gate, found {}",
                    joined.matches("Method::DELETE").count()
                ));
            }
            if joined.matches(".request(").count() != 1 {
                offenders.push("every request must go through `send`".into());
            }
            for segment in [
                "\"merge\"",
                "\"merges\"",
                "\"dismissals\"",
                "\"reviews\"",
                "\"requested_reviewers\"",
                "\"protection\"",
                "\"rulesets\"",
                "\"secrets\"",
                "\"workflows\"",
                "\"dispatches\"",
                "\"releases\"",
                "\"tags\"",
                "\"collaborators\"",
                "\"hooks\"",
                "\"keys\"",
                "\"environments\"",
            ] {
                if joined.contains(segment) {
                    offenders.push(format!("forbidden segment in gate: {segment}"));
                }
            }
            for verb in [
                "Method::PUT",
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
                if joined.contains(verb) {
                    offenders.push(format!("forbidden verb/policy in gate: {verb}"));
                }
            }
        }
        offenders
    }

    /// ADR-0205 증보 invariant 3 / A3, ADR-0235 D8: no merge, default-branch or foreign ref write,
    /// branch deletion, tag, review (submit · approve · dismiss), branch protection or settings,
    /// secret, workflow, repository dispatch, release or `force: true` call in the worker — nor in
    /// the api's one GitHub crate. `/git/refs` is allowed solely at `Endpoint::CreateRef` (POST)
    /// and `Endpoint::UpdateRef` (PATCH, pinned to `heads/oort/signal/`, `force: false`) in
    /// `github_gate.rs`.
    #[test]
    fn no_forbidden_github_call_in_the_worker() {
        let root = server_rust_root();
        let mut files = Vec::new();
        rust_sources(&root.join("bins/momo-agent-worker/src"), &mut files);
        rust_sources(&root.join("crates/momo-github/src"), &mut files);
        let gate = root.join("bins/momo-agent-worker/src/github_gate.rs");
        assert!(files.contains(&gate), "the walk must reach the gate");
        assert!(files.len() > 30, "the walk found {} files", files.len());
        let mut offenders = Vec::new();
        for path in &files {
            let Ok(text) = std::fs::read_to_string(path) else {
                continue;
            };
            let is_gate = *path == gate;
            for hit in scan_forbidden_github_calls(production_half(&text), is_gate) {
                offenders.push(format!("{}: {hit}", path.display()));
            }
        }
        assert!(
            offenders.is_empty(),
            "forbidden GitHub endpoint named in the worker: {offenders:#?}"
        );
        // The single `Endpoint::CreateRef` (POST) and `Endpoint::UpdateRef` (PATCH) send sites.
        assert_eq!(Endpoint::CreateRef.method(), reqwest::Method::POST);
        assert_eq!(Endpoint::UpdateRef.method(), reqwest::Method::PATCH);
        let text = std::fs::read_to_string(&gate).expect("read the gate");
        let production = code_lines(production_half(&text)).join("\n");
        assert!(
            production.contains("pub const GITHUB_API_BASE: &str = \"https://api.github.com\";")
        );
        assert!(
            production.contains("\"force\": false"),
            "UpdateRef must explicitly send force: false"
        );
        let create_ref_sends = production
            .lines()
            .filter(|line| line.trim() == "Endpoint::CreateRef,")
            .count();
        assert_eq!(
            create_ref_sends, 2,
            "Endpoint::CreateRef appears only in Endpoint::ALL and the single send() call"
        );
        let update_ref_sends = production
            .lines()
            .filter(|line| line.trim() == "Endpoint::UpdateRef,")
            .count();
        assert_eq!(
            update_ref_sends, 2,
            "Endpoint::UpdateRef appears only in Endpoint::ALL and the single send() call"
        );
    }

    #[test]
    fn static_guard_rejects_every_forbidden_fragment_and_extra_ref_call() {
        for fragment in ALWAYS_FORBIDDEN_FRAGMENTS {
            let sample = format!("let p = \"/repos/a/b{fragment}\";");
            assert!(
                !scan_forbidden_github_calls(&sample, false).is_empty(),
                "must catch {fragment}"
            );
        }
        assert!(
            !scan_forbidden_github_calls("let p = \"/repos/a/b/git/refs\";", false).is_empty(),
            "must catch /git/refs outside gate"
        );
        assert!(
            !scan_forbidden_github_calls("let p = \"/repos/a/b/git/refs/heads/main\";", false)
                .is_empty(),
            "must catch /git/refs/ outside gate"
        );
        let valid_gate = "Endpoint::CreateRef => \"/git/refs\";\n\
                          Endpoint::UpdateRef => \"/git/refs/heads/oort/signal/{branch}\";\n\
                          segments.extend([\"git\", \"refs\"]);\n\
                          segments.extend([\"git\", \"refs\", \"heads\", \"oort\", \"signal\"]);\n\
                          Method::PATCH\nMethod::DELETE\n.request(m, u)\n\"force\": false";
        assert!(
            scan_forbidden_github_calls(valid_gate, true).is_empty(),
            "valid gate baseline must pass: {:?}",
            scan_forbidden_github_calls(valid_gate, true)
        );
        let with_force_true = format!("{valid_gate}\n\"force\": true");
        assert!(
            !scan_forbidden_github_calls(&with_force_true, true).is_empty(),
            "must catch force: true"
        );
        let default_branch_update = valid_gate.replace(
            "/git/refs/heads/oort/signal/{branch}",
            "/git/refs/heads/main",
        );
        assert!(
            !scan_forbidden_github_calls(&default_branch_update, true).is_empty(),
            "must catch default-branch ref update"
        );
        let two_patches = format!("{valid_gate}\nMethod::PATCH");
        assert!(
            !scan_forbidden_github_calls(&two_patches, true).is_empty(),
            "must catch a second Method::PATCH in gate"
        );
        let two_deletes = format!("{valid_gate}\nMethod::DELETE");
        assert!(
            !scan_forbidden_github_calls(&two_deletes, true).is_empty(),
            "must catch branch deletion (second Method::DELETE)"
        );
    }

    /// AC-12 (#7753) / #7772: no production module outside the gate calls `OpenBranchPr` or
    /// `AppendBranchCommit` yet (signal-run wiring belongs to the third slice).
    #[test]
    fn open_branch_pr_has_zero_production_call_sites_outside_the_gate() {
        let root = server_rust_root();
        let mut files = Vec::new();
        rust_sources(&root.join("bins/momo-agent-worker/src"), &mut files);
        rust_sources(&root.join("bins/momo-server/src"), &mut files);
        let gate = root.join("bins/momo-agent-worker/src/github_gate.rs");
        let helper = root.join("bins/momo-agent-worker/src/github_gate_branch_pr.rs");
        let needles = [
            ["OpenBranch", "Pr"].concat(),
            ["AppendBranch", "Commit"].concat(),
        ];
        let mut offenders = Vec::new();
        for path in &files {
            if *path == gate || *path == helper {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(path) else {
                continue;
            };
            for line in code_lines(production_half(&text)) {
                if needles.iter().any(|needle| line.contains(needle)) {
                    offenders.push(format!("{}: {line}", path.display()));
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "OpenBranchPr / AppendBranchCommit must only be called by tests in this slice: {offenders:#?}"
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

    #[test]
    fn git_tree_parser_fails_closed_on_truncation_mismatch_or_malformed_entries() {
        const SHA: &str = "2222222222222222222222222222222222222222";
        const OTHER_SHA: &str = "3333333333333333333333333333333333333333";
        let valid = parse_git_tree(
            SHA,
            &json!({
                "sha": SHA,
                "truncated": false,
                "tree": [
                    {"path": "src", "mode": "040000", "type": "tree", "sha": OTHER_SHA},
                    {"path": "README.md", "mode": "100644", "type": "blob", "sha": OTHER_SHA, "size": 12}
                ]
            }),
        )
        .expect("valid tree");
        assert_eq!(valid.len(), 2);
        for bad in [
            json!({"sha": OTHER_SHA, "truncated": false, "tree": []}),
            json!({"sha": SHA, "truncated": true, "tree": []}),
            json!({"sha": SHA, "tree": []}),
            json!({"sha": SHA, "truncated": false, "tree": [{"path": "a/b", "mode": "100644", "type": "blob", "sha": OTHER_SHA}]}),
            json!({"sha": SHA, "truncated": false, "tree": [
                {"path": "dup.rs", "mode": "100644", "type": "blob", "sha": OTHER_SHA},
                {"path": "dup.rs", "mode": "100644", "type": "blob", "sha": OTHER_SHA}
            ]}),
            json!({"sha": SHA, "truncated": false, "tree": [{"path": "a", "mode": "100644", "type": "blob", "size": -1}]}),
        ] {
            assert_eq!(
                parse_git_tree(SHA, &bad),
                Err(GateRefusal::Upstream),
                "{bad}"
            );
        }
    }

    #[tokio::test]
    async fn base_tree_verification_allows_text_create_modify_delete_and_blocks_prohibited_targets_with_zero_writes(
    ) {
        use axum::extract::State;
        use axum::http::{Method, StatusCode, Uri};
        use axum::response::{IntoResponse, Response};
        use std::sync::Mutex;

        const BASE_COMMIT: &str = "1111111111111111111111111111111111111111";
        const BASE_TREE: &str = "2222222222222222222222222222222222222222";
        const SRC_TREE: &str = "2222222222222222222222222222222222222223";
        const OLD_TREE: &str = "2222222222222222222222222222222222222224";
        const NESTED_TREE: &str = "2222222222222222222222222222222222222225";
        const DOCS_TREE: &str = "2222222222222222222222222222222222222226";
        const VENDOR_TREE: &str = "2222222222222222222222222222222222222227";
        const ASSETS_TREE: &str = "2222222222222222222222222222222222222228";
        const WEIRD_TREE: &str = "2222222222222222222222222222222222222229";
        const FIX_BLOB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
        const DEAD_BLOB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
        const LINK_BLOB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3";
        const SUB_COMMIT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa4";
        const PNG_BLOB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa5";
        const BIG_TEXT_BLOB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6";
        const JSON_WRAP_BLOB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa7";
        const NEW_TREE: &str = "3333333333333333333333333333333333333333";
        const NEW_COMMIT: &str = "4444444444444444444444444444444444444444";

        struct TreeMockState {
            trees: HashMap<String, Value>,
            blobs: HashMap<String, (String, Vec<u8>)>,
            writes: Mutex<Vec<String>>,
        }

        async fn serve_mock(
            State(state): State<Arc<TreeMockState>>,
            method: Method,
            uri: Uri,
        ) -> Response {
            let path = uri.path().to_string();
            if method == Method::GET {
                if path == "/repos/acme/widgets" {
                    return axum::Json(json!({"default_branch": "main"})).into_response();
                }
                if path == "/repos/acme/widgets/branches/main" {
                    return axum::Json(json!({
                        "name": "main",
                        "commit": {
                            "sha": BASE_COMMIT,
                            "commit": { "tree": { "sha": BASE_TREE } }
                        }
                    }))
                    .into_response();
                }
                if path.starts_with("/repos/acme/widgets/branches/") {
                    return StatusCode::NOT_FOUND.into_response();
                }
                if let Some((_, sha)) = path.split_once("/git/trees/") {
                    if let Some(tree) = state.trees.get(sha) {
                        return axum::Json(tree.clone()).into_response();
                    }
                    return StatusCode::NOT_FOUND.into_response();
                }
                if let Some((_, sha)) = path.split_once("/git/blobs/") {
                    if let Some((ct, bytes)) = state.blobs.get(sha) {
                        return (
                            [(axum::http::header::CONTENT_TYPE, ct.clone())],
                            bytes.clone(),
                        )
                            .into_response();
                    }
                    return StatusCode::NOT_FOUND.into_response();
                }
            }
            if method == Method::POST {
                state.writes.lock().unwrap().push(path.clone());
                if path.ends_with("/git/trees") {
                    return (StatusCode::CREATED, axum::Json(json!({"sha": NEW_TREE})))
                        .into_response();
                }
                if path.ends_with("/git/commits") {
                    return (StatusCode::CREATED, axum::Json(json!({"sha": NEW_COMMIT})))
                        .into_response();
                }
                if path.ends_with("/git/refs") {
                    return (
                        StatusCode::CREATED,
                        axum::Json(json!({"ref": "refs/heads/ok"})),
                    )
                        .into_response();
                }
                if path.ends_with("/pulls") {
                    return (StatusCode::CREATED, axum::Json(json!({"number": 77})))
                        .into_response();
                }
            }
            StatusCode::NOT_FOUND.into_response()
        }

        let big_text = vec![b't'; MAX_BRANCH_PR_BYTES + 1];
        let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
        let default_trees = || {
            HashMap::from([
                (
                    BASE_TREE.to_string(),
                    json!({
                        "sha": BASE_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "src", "mode": "040000", "type": "tree", "sha": SRC_TREE},
                            {"path": "old", "mode": "040000", "type": "tree", "sha": OLD_TREE},
                            {"path": "nested", "mode": "040000", "type": "tree", "sha": NESTED_TREE},
                            {"path": "docs", "mode": "040000", "type": "tree", "sha": DOCS_TREE},
                            {"path": "vendor", "mode": "040000", "type": "tree", "sha": VENDOR_TREE},
                            {"path": "assets", "mode": "040000", "type": "tree", "sha": ASSETS_TREE},
                            {"path": "weird", "mode": "040000", "type": "tree", "sha": WEIRD_TREE},
                        ]
                    }),
                ),
                (
                    SRC_TREE.to_string(),
                    json!({
                        "sha": SRC_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "fix.rs", "mode": "100644", "type": "blob", "sha": FIX_BLOB, "size": 15}
                        ]
                    }),
                ),
                (
                    OLD_TREE.to_string(),
                    json!({
                        "sha": OLD_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "dead.txt", "mode": "100644", "type": "blob", "sha": DEAD_BLOB, "size": 10},
                            {"path": "big.txt", "mode": "100644", "type": "blob", "sha": BIG_TEXT_BLOB, "size": big_text.len()}
                        ]
                    }),
                ),
                (
                    NESTED_TREE.to_string(),
                    json!({
                        "sha": NESTED_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": ".gitmodules", "mode": "100644", "type": "blob", "sha": FIX_BLOB, "size": 15}
                        ]
                    }),
                ),
                (
                    DOCS_TREE.to_string(),
                    json!({
                        "sha": DOCS_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "current", "mode": "120000", "type": "blob", "sha": LINK_BLOB, "size": 8}
                        ]
                    }),
                ),
                (
                    VENDOR_TREE.to_string(),
                    json!({
                        "sha": VENDOR_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "sub", "mode": "160000", "type": "commit", "sha": SUB_COMMIT}
                        ]
                    }),
                ),
                (
                    ASSETS_TREE.to_string(),
                    json!({
                        "sha": ASSETS_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "logo.png", "mode": "100644", "type": "blob", "sha": PNG_BLOB, "size": png_bytes.len()}
                        ]
                    }),
                ),
                (
                    WEIRD_TREE.to_string(),
                    json!({
                        "sha": WEIRD_TREE,
                        "truncated": false,
                        "tree": [
                            {"path": "odd_mode", "mode": "100664", "type": "blob", "sha": FIX_BLOB, "size": 15},
                            {"path": "json_blob", "mode": "100644", "type": "blob", "sha": JSON_WRAP_BLOB, "size": 20}
                        ]
                    }),
                ),
            ])
        };
        let default_blobs = || {
            HashMap::from([
                (
                    FIX_BLOB.to_string(),
                    (
                        "application/vnd.github.raw; charset=utf-8".into(),
                        b"pub fn old() {}\n"[..15].to_vec(),
                    ),
                ),
                (
                    DEAD_BLOB.to_string(),
                    ("application/vnd.github.raw".into(), b"obsolete!\n".to_vec()),
                ),
                (
                    PNG_BLOB.to_string(),
                    ("application/vnd.github.raw".into(), png_bytes.clone()),
                ),
                (
                    BIG_TEXT_BLOB.to_string(),
                    ("application/vnd.github.raw".into(), big_text.clone()),
                ),
                (
                    JSON_WRAP_BLOB.to_string(),
                    (
                        "application/json; charset=utf-8".into(),
                        b"{\"encoding\":\"base64\"}".to_vec(),
                    ),
                ),
            ])
        };

        let spawn_gate = |trees: HashMap<String, Value>,
                          blobs: HashMap<String, (String, Vec<u8>)>| async move {
            let state = Arc::new(TreeMockState {
                trees,
                blobs,
                writes: Mutex::new(Vec::new()),
            });
            let app = axum::Router::new()
                .fallback(serve_mock)
                .with_state(Arc::clone(&state));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://nobody@127.0.0.1:1/none")
                .expect("lazy pool");
            let gate = GithubGate::for_mock_github(
                pool,
                GithubGateConfig::new(None, false).with_branch_pr_enabled(true),
                &base,
                EgressPolicy {
                    allow_local: true,
                    local_hosts: Vec::new(),
                    operator_hosts: Vec::new(),
                },
                Arc::new(SystemLookup),
            );
            (gate, state)
        };

        let make_prepared = |changes: Vec<FileChange>| {
            branch_pr::prepare_branch_pr(&OpenBranchPrInput {
                repository: "acme/widgets".into(),
                address_id: Uuid::parse_str("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").unwrap(),
                idempotency_key: "tree-test-1".into(),
                signal_number: 42,
                signal_id: Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap(),
                signal_url: "https://oort.example/w/acme/c/qa/m/sig-42".into(),
                responsible_person: "담당자".into(),
                agent_name: "triage-bot".into(),
                title: "fix".into(),
                description: "desc".into(),
                extra_deny_paths: vec![],
                changes,
            })
            .expect("pure validation passes")
        };
        let token = InstallationToken("test-token".into());

        // Positive control: create new text file + modify existing text + delete existing text.
        let (gate, state) = spawn_gate(default_trees(), default_blobs()).await;
        let ok_prepared = make_prepared(vec![
            FileChange {
                path: "src/fix.rs".into(),
                mode: "100644".into(),
                content: Some(b"pub fn new() {}\n".to_vec()),
            },
            FileChange {
                path: "scripts/new.sh".into(),
                mode: "100755".into(),
                content: Some(b"#!/bin/sh\n".to_vec()),
            },
            FileChange {
                path: "old/dead.txt".into(),
                mode: "100644".into(),
                content: None,
            },
        ]);
        let (pr_num, commit_sha, effective_bytes) = gate
            .create_branch_and_pr(&token, 501, ("acme", "widgets"), &ok_prepared)
            .await
            .expect("valid text create/modify/delete passes");
        assert_eq!(pr_num, 77);
        assert_eq!(commit_sha, NEW_COMMIT);
        assert_eq!(effective_bytes, 16 + 10 + 10);
        assert_eq!(state.writes.lock().unwrap().len(), 4);

        // Negative controls: 1 prohibited target mixed with 1 valid change -> 0 GitHub writes.
        let valid_new = || FileChange {
            path: "src/ok_new.rs".into(),
            mode: "100644".into(),
            content: Some(b"ok\n".to_vec()),
        };
        let cases: Vec<(&str, FileChange, GateRefusal)> = vec![
            (
                "replace existing directory",
                FileChange {
                    path: "nested".into(),
                    mode: "100644".into(),
                    content: Some(b"overwrite dir".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "delete existing directory",
                FileChange {
                    path: "nested".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::InvalidInput,
            ),
            (
                "write under existing file ancestor",
                FileChange {
                    path: "src/fix.rs/child.rs".into(),
                    mode: "100644".into(),
                    content: Some(b"child".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "write under existing symlink ancestor",
                FileChange {
                    path: "docs/current/child.rs".into(),
                    mode: "100644".into(),
                    content: Some(b"child".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "case-colliding directory ancestor",
                FileChange {
                    path: "SRC/new.rs".into(),
                    mode: "100644".into(),
                    content: Some(b"x".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "modify existing symlink 120000",
                FileChange {
                    path: "docs/current".into(),
                    mode: "100644".into(),
                    content: Some(b"text".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "delete existing symlink 120000",
                FileChange {
                    path: "docs/current".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::InvalidInput,
            ),
            (
                "modify existing submodule 160000",
                FileChange {
                    path: "vendor/sub".into(),
                    mode: "100644".into(),
                    content: Some(b"text".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "delete existing submodule 160000",
                FileChange {
                    path: "vendor/sub".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::InvalidInput,
            ),
            (
                "modify existing binary",
                FileChange {
                    path: "assets/logo.png".into(),
                    mode: "100644".into(),
                    content: Some(b"not png".to_vec()),
                },
                GateRefusal::InvalidInput,
            ),
            (
                "delete existing binary",
                FileChange {
                    path: "assets/logo.png".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::InvalidInput,
            ),
            (
                "delete missing file",
                FileChange {
                    path: "old/missing.txt".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::NotFound,
            ),
            (
                "delete oversized text over 512KiB ceiling",
                FileChange {
                    path: "old/big.txt".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::TooLarge,
            ),
            (
                "unverifiable mode",
                FileChange {
                    path: "weird/odd_mode".into(),
                    mode: "100644".into(),
                    content: Some(b"text".to_vec()),
                },
                GateRefusal::Upstream,
            ),
            (
                "non-raw JSON blob response",
                FileChange {
                    path: "weird/json_blob".into(),
                    mode: "100644".into(),
                    content: None,
                },
                GateRefusal::Upstream,
            ),
        ];
        for (label, bad_change, expected) in cases {
            let (gate, state) = spawn_gate(default_trees(), default_blobs()).await;
            let prepared = make_prepared(vec![valid_new(), bad_change]);
            let err = gate
                .create_branch_and_pr(&token, 501, ("acme", "widgets"), &prepared)
                .await
                .expect_err(label);
            assert_eq!(err, expected, "{label}");
            assert!(
                state.writes.lock().unwrap().is_empty(),
                "{label}: expected 0 writes, got {:?}",
                *state.writes.lock().unwrap()
            );
        }

        // Truncated base tree -> Upstream, 0 writes.
        let mut truncated_trees = default_trees();
        truncated_trees.insert(
            BASE_TREE.to_string(),
            json!({"sha": BASE_TREE, "truncated": true, "tree": []}),
        );
        let (gate, state) = spawn_gate(truncated_trees, default_blobs()).await;
        let prepared = make_prepared(vec![valid_new()]);
        assert_eq!(
            gate.create_branch_and_pr(&token, 501, ("acme", "widgets"), &prepared)
                .await,
            Err(GateRefusal::Upstream)
        );
        assert!(state.writes.lock().unwrap().is_empty());
    }

    #[test]
    fn parse_existing_pull_matches_branch_state_and_fails_closed() {
        const SHA: &str = "4444444444444444444444444444444444444444";
        let branch = "oort/signal/42-01234567";
        assert_eq!(parse_existing_pull_for_branch(&json!([]), branch), Ok(None));
        assert_eq!(
            parse_existing_pull_for_branch(
                &json!([
                    {"number": 10, "state": "open", "head": {"ref": "oort/signal/99-deadbeef", "sha": SHA}},
                    {"number": 345, "state": "open", "head": {"ref": branch, "sha": SHA}}
                ]),
                branch,
            ),
            Ok(Some(ExistingPullMatch {
                pr_number: 345,
                head_sha: Some(SHA.into()),
                is_open: true,
            }))
        );
        assert_eq!(
            parse_existing_pull_for_branch(
                &json!([{"number": 346, "state": "closed", "head": {"ref": branch, "sha": SHA}}]),
                branch,
            ),
            Ok(Some(ExistingPullMatch {
                pr_number: 346,
                head_sha: Some(SHA.into()),
                is_open: false,
            }))
        );
        for bad in [
            json!({}),
            json!([{"number": 0, "state": "open", "head": {"ref": branch}}]),
            json!([{"number": 1, "state": "draft", "head": {"ref": branch}}]),
            json!([{"number": 1, "state": "open"}]),
        ] {
            assert_eq!(
                parse_existing_pull_for_branch(&bad, branch),
                Err(GateRefusal::Upstream),
                "{bad}"
            );
        }
    }

    #[tokio::test]
    async fn open_and_follow_up_fencing_and_uncertain_recovery_paths_behave_safely() {
        use axum::extract::State;
        use axum::http::{Method, StatusCode, Uri};
        use axum::response::{IntoResponse, Response};
        use std::sync::Mutex;

        const BASE_COMMIT: &str = "1111111111111111111111111111111111111111";
        const BASE_TREE: &str = "2222222222222222222222222222222222222222";
        const NEW_TREE: &str = "3333333333333333333333333333333333333333";
        const NEW_COMMIT: &str = "4444444444444444444444444444444444444444";
        const FOLLOW_COMMIT: &str = "5555555555555555555555555555555555555555";

        #[derive(Clone, Copy)]
        enum PullReply {
            Created(u64),
            Corrupt201,
            Status(u16),
        }

        struct RecoveryMock {
            pull_reply: PullReply,
            patch_status: u16,
            existing_pulls: Mutex<Vec<Value>>,
            branch_heads: Mutex<HashMap<String, String>>,
            writes: Mutex<Vec<(String, String)>>,
        }

        async fn serve_recovery(
            State(state): State<Arc<RecoveryMock>>,
            method: Method,
            uri: Uri,
        ) -> Response {
            let path = uri.path().to_string();
            if method == Method::GET {
                if path == "/repos/acme/widgets" {
                    return axum::Json(json!({"default_branch": "main"})).into_response();
                }
                if let Some((_, encoded)) = path.split_once("/branches/") {
                    let branch = encoded.replace("%2F", "/").replace("%2f", "/");
                    if branch == "main" {
                        return axum::Json(json!({
                            "name": "main",
                            "commit": {
                                "sha": BASE_COMMIT,
                                "commit": { "tree": { "sha": BASE_TREE } }
                            }
                        }))
                        .into_response();
                    }
                    if let Some(sha) = state.branch_heads.lock().unwrap().get(&branch).cloned() {
                        return axum::Json(json!({
                            "name": branch,
                            "commit": {
                                "sha": sha,
                                "commit": { "tree": { "sha": BASE_TREE } }
                            }
                        }))
                        .into_response();
                    }
                    return StatusCode::NOT_FOUND.into_response();
                }
                if path.contains("/git/trees/") {
                    return axum::Json(json!({
                        "sha": BASE_TREE,
                        "truncated": false,
                        "tree": []
                    }))
                    .into_response();
                }
                if path == "/repos/acme/widgets/pulls" {
                    let pulls = state.existing_pulls.lock().unwrap().clone();
                    return axum::Json(Value::Array(pulls)).into_response();
                }
            }
            if method == Method::POST {
                state
                    .writes
                    .lock()
                    .unwrap()
                    .push(("POST".into(), path.clone()));
                if path.ends_with("/git/trees") {
                    return (StatusCode::CREATED, axum::Json(json!({"sha": NEW_TREE})))
                        .into_response();
                }
                if path.ends_with("/git/commits") {
                    let sha = if state.branch_heads.lock().unwrap().is_empty() {
                        NEW_COMMIT
                    } else {
                        FOLLOW_COMMIT
                    };
                    return (StatusCode::CREATED, axum::Json(json!({"sha": sha}))).into_response();
                }
                if path.ends_with("/git/refs") {
                    return (
                        StatusCode::CREATED,
                        axum::Json(json!({"ref": "refs/heads/oort/signal/42-01234567"})),
                    )
                        .into_response();
                }
                if path.ends_with("/pulls") {
                    return match state.pull_reply {
                        PullReply::Created(num) => {
                            (StatusCode::CREATED, axum::Json(json!({"number": num})))
                                .into_response()
                        }
                        PullReply::Corrupt201 => {
                            (StatusCode::CREATED, "{truncated").into_response()
                        }
                        PullReply::Status(code) => (
                            StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                            axum::Json(json!({"message": "err"})),
                        )
                            .into_response(),
                    };
                }
            }
            if method == Method::PATCH {
                state
                    .writes
                    .lock()
                    .unwrap()
                    .push(("PATCH".into(), path.clone()));
                let status = StatusCode::from_u16(state.patch_status)
                    .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                return (status, axum::Json(json!({"ok": true}))).into_response();
            }
            StatusCode::NOT_FOUND.into_response()
        }

        let spawn = |pull_reply: PullReply,
                     patch_status: u16,
                     existing_pulls: Vec<Value>,
                     branch_heads: HashMap<String, String>| async move {
            let state = Arc::new(RecoveryMock {
                pull_reply,
                patch_status,
                existing_pulls: Mutex::new(existing_pulls),
                branch_heads: Mutex::new(branch_heads),
                writes: Mutex::new(Vec::new()),
            });
            let app = axum::Router::new()
                .fallback(serve_recovery)
                .with_state(Arc::clone(&state));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://nobody@127.0.0.1:1/none")
                .expect("lazy pool");
            let gate = GithubGate::for_mock_github(
                pool,
                GithubGateConfig::new(None, false).with_branch_pr_enabled(true),
                &base,
                EgressPolicy {
                    allow_local: true,
                    local_hosts: Vec::new(),
                    operator_hosts: Vec::new(),
                },
                Arc::new(SystemLookup),
            );
            (gate, state)
        };

        let prepared = branch_pr::prepare_branch_pr(&OpenBranchPrInput {
            repository: "acme/widgets".into(),
            address_id: Uuid::parse_str("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").unwrap(),
            idempotency_key: "fence-1".into(),
            signal_number: 42,
            signal_id: Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap(),
            signal_url: "https://oort.example/w/acme/c/qa/m/sig-42".into(),
            responsible_person: "담당자".into(),
            agent_name: "triage-bot".into(),
            title: "fix".into(),
            description: "desc".into(),
            extra_deny_paths: vec![],
            changes: vec![FileChange {
                path: "src/a.rs".into(),
                mode: "100644".into(),
                content: Some(b"ok\n".to_vec()),
            }],
        })
        .expect("prepared");
        let token = InstallationToken("tok".into());

        // 1. Corrupt 201 / 500 / 422 on CreatePull are classified Uncertain (never Definite).
        for (label, reply) in [
            ("corrupt 201", PullReply::Corrupt201),
            ("500", PullReply::Status(500)),
            ("422", PullReply::Status(422)),
        ] {
            let (gate, _) = spawn(reply, 200, vec![], HashMap::new()).await;
            let err = gate
                .create_branch_and_pr_with_fence(
                    &token,
                    501,
                    ("acme", "widgets"),
                    &prepared,
                    |_, _, _| async { Ok(true) },
                )
                .await
                .expect_err(label);
            assert!(
                matches!(err, OpenBranchFailure::Uncertain(_)),
                "{label}: expected Uncertain, got {err:?}"
            );
        }

        // 2. 403 on fresh CreatePull is Definite (safe to release).
        let (gate, _) = spawn(PullReply::Status(403), 200, vec![], HashMap::new()).await;
        assert_eq!(
            gate.create_branch_and_pr_with_fence(
                &token,
                501,
                ("acme", "widgets"),
                &prepared,
                |_, _, _| async { Ok(true) },
            )
            .await,
            Err(OpenBranchFailure::Definite(GateRefusal::NotPermitted))
        );

        // 3. Lost lease fence aborts BEFORE CreateRef and CreatePull (0 ref/PR writes).
        let (gate, state) = spawn(PullReply::Created(99), 200, vec![], HashMap::new()).await;
        assert_eq!(
            gate.create_branch_and_pr_with_fence(
                &token,
                501,
                ("acme", "widgets"),
                &prepared,
                |_, _, _| async { Ok(false) },
            )
            .await,
            Err(OpenBranchFailure::LostLease)
        );
        let writes = state.writes.lock().unwrap().clone();
        assert!(
            writes
                .iter()
                .all(|(_, path)| !path.ends_with("/git/refs") && !path.ends_with("/pulls")),
            "lost lease must stop before CreateRef/CreatePull: {writes:?}"
        );

        // 4. Recovery finds existing PR via GET /pulls -> 0 write POSTs!
        let (gate, state) = spawn(
            PullReply::Created(999),
            200,
            vec![json!({
                "number": 345,
                "state": "open",
                "head": {"ref": prepared.branch, "sha": NEW_COMMIT}
            })],
            HashMap::new(),
        )
        .await;
        let recover_state = RecoverOpenState {
            pending_head_sha: Some(NEW_COMMIT.into()),
            pending_files: Some(1),
            pending_bytes: Some(3),
        };
        let recovered = gate
            .recover_open_branch_pr_with_fence(
                &token,
                501,
                ("acme", "widgets"),
                &prepared,
                &recover_state,
                |_, _, _| async { Ok(true) },
            )
            .await
            .expect("recover existing PR");
        assert_eq!(recovered.pr_number, 345);
        assert_eq!(recovered.head_sha, NEW_COMMIT);
        assert!(recovered.is_open);
        assert!(
            state.writes.lock().unwrap().is_empty(),
            "existing PR recovery must make 0 writes"
        );

        // 5. Recovery when 0 PRs exist but our branch already exists -> skips CreateRef, calls CreatePull.
        let (gate, state) = spawn(
            PullReply::Created(346),
            200,
            vec![],
            HashMap::from([(prepared.branch.clone(), NEW_COMMIT.into())]),
        )
        .await;
        let recovered_pull = gate
            .recover_open_branch_pr_with_fence(
                &token,
                501,
                ("acme", "widgets"),
                &prepared,
                &recover_state,
                |_, _, _| async { Ok(true) },
            )
            .await
            .expect("create missing PR on recovered branch");
        assert_eq!(recovered_pull.pr_number, 346);
        assert_eq!(
            *state.writes.lock().unwrap(),
            vec![("POST".into(), "/repos/acme/widgets/pulls".into())]
        );

        // 6. Follow-up fence loss aborts before PATCH; follow-up recovery sees pending_head_sha
        //    already on branch and returns with 0 PATCH writes.
        let follow_prepared = branch_pr::prepare_branch_commit(&AppendBranchCommitInput {
            repository: "acme/widgets".into(),
            signal_id: Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap(),
            branch: prepared.branch.clone(),
            idempotency_key: "follow-fence-1".into(),
            commit_message: "follow".into(),
            extra_deny_paths: vec![],
            changes: vec![FileChange {
                path: "src/b.rs".into(),
                mode: "100644".into(),
                content: Some(b"hi\n".to_vec()),
            }],
        })
        .expect("prepared follow-up");
        let (gate, state) = spawn(
            PullReply::Created(346),
            200,
            vec![],
            HashMap::from([(prepared.branch.clone(), NEW_COMMIT.into())]),
        )
        .await;
        assert_eq!(
            gate.append_commit_to_branch_with_fence(
                &token,
                501,
                ("acme", "widgets"),
                &follow_prepared,
                NEW_COMMIT,
                1,
                3,
                None,
                |_, _, _| async { Ok(false) },
            )
            .await,
            Err(FollowUpFailure::LostLease)
        );
        assert!(
            state
                .writes
                .lock()
                .unwrap()
                .iter()
                .all(|(method, _)| method != "PATCH"),
            "lost lease must stop before PATCH /git/refs"
        );

        let (gate, state) = spawn(
            PullReply::Created(346),
            200,
            vec![],
            HashMap::from([(prepared.branch.clone(), FOLLOW_COMMIT.into())]),
        )
        .await;
        let follow_recover = RecoverFollowUpState {
            pending_head_sha: FOLLOW_COMMIT.into(),
            pending_files: 1,
            pending_bytes: 3,
        };
        let (sha, files, bytes) = gate
            .append_commit_to_branch_with_fence(
                &token,
                501,
                ("acme", "widgets"),
                &follow_prepared,
                NEW_COMMIT,
                1,
                3,
                Some(&follow_recover),
                |_, _, _| async { Ok(true) },
            )
            .await
            .expect("recover landed follow-up");
        assert_eq!((sha.as_str(), files, bytes), (FOLLOW_COMMIT, 1, 3));
        assert!(
            state.writes.lock().unwrap().is_empty(),
            "landed follow-up recovery must make 0 writes"
        );
    }
}
