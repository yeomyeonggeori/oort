//! #6853 — the worker's single GitHub gate (ADR-0205 증보 2026-12-10 §2-3 · invariants 2-4 · A2-A4,
//! ADR-0235 D8 · D9) against a loopback mock GitHub and an isolated PostgreSQL.
//!
//! DB-backed and `#[ignore]`d like its siblings:
//!
//! ```text
//! DATABASE_URL=postgres://…/momo cargo test -p momo-agent-worker --test github_gate_pg -- --ignored --test-threads=1
//! ```
//!
//! The App key is a throwaway RSA key made by `openssl` when the binary starts (no key is committed);
//! without `openssl` the suite fails and says so. The mock verifies every App JWT (RS256, issuer,
//! lifetime) with the matching public key.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `a_read_mints_one_narrowed_token_reads_and_revokes_it` | widen the mint body (a second repository, another permission, no `repository_ids`) / drop the revoke / log, audit or answer a token, the key or the path |
//! | `the_read_door_is_shut_by_default_and_calls_nothing` | read without the switch, or read GitHub before the switch |
//! | `another_workspaces_unlinked_suspended_or_unknown_repository_is_one_code_and_no_call` | skip the workspace / link / suspend check, or tell the misses apart |
//! | `a_path_or_ref_that_leaves_the_repository_is_refused_before_any_call` | drop the normalisation or the ref check |
//! | `every_failed_read_after_a_mint_still_revokes_and_no_redirect_is_followed` | revoke only on success / follow a redirect / hand back an oversized file or a directory listing |
//! | `a_grant_wider_than_asked_is_revoked_and_refused` | trust the minted grant |
//! | `the_permission_check_uses_the_app_jwt_only_and_writes_no_grant` | mint a token for the check / write the answer into the stored grant / read another workspace's installation |
//! | `without_the_key_or_with_a_wrong_key_nothing_is_called` | call GitHub before the key opens |
//! | `the_default_egress_policy_refuses_a_loopback_github` | build the client outside the egress guard |
//! | `a_call_whose_audit_line_cannot_be_written_is_refused` | answer although the audit line failed |

use std::collections::HashMap;
use std::io::Write as _;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use momo_agent_worker::egress::SystemLookup;
use momo_agent_worker::github_gate::{
    AppendBranchCommitInput, AppendedBranchCommit, BranchRulesInput, BranchRulesSummary,
    FileChange, GateAnswer, GateCaller, GateJob, GateRefusal, GithubGate, GithubGateConfig,
    OpenBranchPrInput, OpenedBranchPr, RepoReadInput, DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS,
    GITHUB_GATE_JOB_RETENTION_DAYS, MAX_BRANCH_PR_BYTES, MAX_REPO_FILE_BYTES, PR_CHECKLIST_HEADING,
    PR_ORIGIN_MARKER,
};
use momo_db::{
    with_github_tx, with_tenant_tx, with_worker_github_signal_pr_tx, GithubGuc, GithubScope, PgPool,
};
use momo_settings::github_app::{seal_github_secret, GithubSecretSlot};
use momo_settings::github_gate_job::{
    claim_github_gate_job, complete_github_gate_job_failure, complete_github_gate_job_success,
    enqueue_github_gate_job, evaluate_signal_repo_registration,
    purge_completed_github_gate_jobs_before, read_github_gate_job,
    reverify_signal_repo_registration_in_tx, GithubGateJobAnswer, GithubGateJobInput,
    GithubGateJobRow, GithubGateJobState, GithubGateOutcomeCode, SignalChannelKind,
    SignalRepoProtectionVerdict, SignalRepoRegistrationCheck, SignalRepoRegistrationDbCheck,
    SignalRepoRegistrationRefusal, WorkspaceRole,
};
use momo_settings::github_ingress::{
    find_installation, find_repository, mark_installation, InstallationMark, InstallationRecord,
    RepositoryRecord,
};
use momo_settings::github_signal_pr::{
    claim_follow_up_commit_in_tx, commit_follow_up_in_tx, finalize_signal_branch_pr_in_tx,
    mark_follow_up_dispatching_in_tx, mark_open_dispatching_in_tx, read_signal_branch_pr_in_tx,
    release_follow_up_claim_in_tx, release_signal_branch_pr_reservation_in_tx,
    release_uncertain_follow_up_lease_in_tx, release_uncertain_open_lease_in_tx,
    reserve_signal_branch_pr_in_tx, ClaimFollowUpOutcome, OpenPhase, ReserveOpenOutcome,
    ReserveOpenRequest,
};
use momo_settings::EgressPolicy;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, momo_worker_pool_with_max,
    superuser_pool, test_lock,
};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

const MASTER: &str = "github-gate-6853-master-key-MARKER";
const APP_ID: i64 = 4242;
const FILE_BODY: &[u8] = b"# widgets\nFILE-BODY-MARKER-6853\n";
const BASE_COMMIT_SHA: &str = "1111111111111111111111111111111111111111";
const BASE_TREE_SHA: &str = "2222222222222222222222222222222222222222";
const SRC_TREE_SHA: &str = "2222222222222222222222222222222222222223";
const OLD_TREE_SHA: &str = "2222222222222222222222222222222222222224";
const EXISTING_FIX_BLOB_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const EXISTING_DEAD_BLOB_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
const EXISTING_FIX_BODY: &[u8] = b"// existing fix.rs\n";
const EXISTING_DEAD_BODY: &[u8] = b"old unused text\n";
const NEW_TREE_SHA: &str = "3333333333333333333333333333333333333333";
const NEW_COMMIT_SHA: &str = "4444444444444444444444444444444444444444";
const FOLLOW_UP_COMMIT_SHA: &str = "5555555555555555555555555555555555555555";
const DRIFT_HEAD_SHA: &str = "6666666666666666666666666666666666666666";
const RAW_GITHUB_ERROR_MARKER: &str = "GITHUB-RAW-ERROR-MARKER-7753";
/// GitHub's classic shape: `ghs_` + 36 characters, built at run time (a literal of that shape is what
/// a secret scanner looks for).
fn fixed_token() -> String {
    let token = format!("{}{}", "ghs_", "FIXEDLENGTHTOKENMARKER6853abcdefghij");
    assert_eq!(token.len(), 40, "the classic shape is 40 characters");
    token
}
/// The variable-length shape (since 2026-04): no length is assumed anywhere.
fn variable_token() -> String {
    format!(
        "ghs_{APP_ID}_eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.VARIABLETOKENMARKER6853{}.sig_{}",
        "x".repeat(300),
        "y".repeat(77)
    )
}

// --- the throwaway App key ------------------------------------------------------

fn rsa_pair() -> &'static (String, String) {
    static PAIR: OnceLock<(String, String)> = OnceLock::new();
    PAIR.get_or_init(|| {
        let private = Command::new("openssl")
            .args(["genrsa", "2048"])
            .stderr(Stdio::null())
            .output()
            .expect("this suite makes a throwaway RSA key with `openssl genrsa` (no key is committed): install openssl");
        assert!(private.status.success(), "openssl genrsa failed");
        let pem = String::from_utf8(private.stdout).expect("utf-8 pem");
        let mut child = Command::new("openssl")
            .args(["rsa", "-pubout"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("openssl rsa -pubout");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(pem.as_bytes())
            .expect("write pem");
        let public = child.wait_with_output().expect("public key");
        assert!(public.status.success(), "openssl rsa -pubout failed");
        (pem, String::from_utf8(public.stdout).expect("utf-8 public"))
    })
}

/// A 40-character run from the middle of the private key: if any of it shows up, the key leaked.
fn pem_marker() -> String {
    let body: String = rsa_pair()
        .0
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    body[100..140].to_string()
}

// --- the mock GitHub ----------------------------------------------------------------

#[derive(Clone)]
enum ContentsReply {
    File,
    Huge,
    Redirect,
    Directory,
    Missing,
}

#[derive(Clone)]
enum BranchRulesReply {
    Json(Value),
    Missing,
    Redirect,
}

#[derive(Clone)]
struct BranchPrMock {
    default_branch: String,
    branch_exists: bool,
    ref_conflict: bool,
    patch_ref_conflict: bool,
    fail_pull_status: Option<u16>,
    corrupt_pull_once: bool,
    pr_number: u64,
    open_delay_ms: u64,
    initial_branch_heads: HashMap<String, String>,
    initial_pulls: HashMap<String, (u64, String, bool)>,
    trees: HashMap<String, Value>,
    blobs: HashMap<String, (String, Vec<u8>)>,
}

impl Default for BranchPrMock {
    fn default() -> BranchPrMock {
        BranchPrMock {
            default_branch: "main".into(),
            branch_exists: false,
            ref_conflict: false,
            patch_ref_conflict: false,
            fail_pull_status: None,
            corrupt_pull_once: false,
            pr_number: 345,
            open_delay_ms: 0,
            initial_branch_heads: HashMap::new(),
            initial_pulls: HashMap::new(),
            trees: HashMap::from([
                (
                    BASE_TREE_SHA.to_string(),
                    json!({
                        "sha": BASE_TREE_SHA,
                        "truncated": false,
                        "tree": [
                            {"path": "src", "mode": "040000", "type": "tree", "sha": SRC_TREE_SHA},
                            {"path": "old", "mode": "040000", "type": "tree", "sha": OLD_TREE_SHA},
                        ]
                    }),
                ),
                (
                    SRC_TREE_SHA.to_string(),
                    json!({
                        "sha": SRC_TREE_SHA,
                        "truncated": false,
                        "tree": [
                            {
                                "path": "fix.rs",
                                "mode": "100644",
                                "type": "blob",
                                "sha": EXISTING_FIX_BLOB_SHA,
                                "size": EXISTING_FIX_BODY.len()
                            }
                        ]
                    }),
                ),
                (
                    OLD_TREE_SHA.to_string(),
                    json!({
                        "sha": OLD_TREE_SHA,
                        "truncated": false,
                        "tree": [
                            {
                                "path": "dead.txt",
                                "mode": "100644",
                                "type": "blob",
                                "sha": EXISTING_DEAD_BLOB_SHA,
                                "size": EXISTING_DEAD_BODY.len()
                            }
                        ]
                    }),
                ),
            ]),
            blobs: HashMap::from([
                (
                    EXISTING_FIX_BLOB_SHA.to_string(),
                    (
                        "application/vnd.github.raw; charset=utf-8".into(),
                        EXISTING_FIX_BODY.to_vec(),
                    ),
                ),
                (
                    EXISTING_DEAD_BLOB_SHA.to_string(),
                    (
                        "application/vnd.github.raw".into(),
                        EXISTING_DEAD_BODY.to_vec(),
                    ),
                ),
            ]),
        }
    }
}

struct MockState {
    base: Mutex<String>,
    token: String,
    granted: Value,
    installation_permissions: Value,
    contents: ContentsReply,
    branch_rules: BranchRulesReply,
    branch_pr: BranchPrMock,
    branch_heads: Mutex<HashMap<String, String>>,
    open_pulls: Mutex<HashMap<String, (u64, String, bool)>>,
    corrupt_pull_remaining: Mutex<bool>,
    next_pr_number: Mutex<u64>,
    commit_counter: Mutex<u64>,
    requests: Mutex<Vec<(String, String)>>,
    mint_bodies: Mutex<Vec<Value>>,
    write_bodies: Mutex<Vec<(String, Value)>>,
    jwt_seen: Mutex<usize>,
    jwt_problems: Mutex<Vec<String>>,
    contents_bearers: Mutex<Vec<String>>,
    revoked_with: Mutex<Vec<String>>,
    followed: Mutex<usize>,
}

struct Mock {
    state: Arc<MockState>,
    base: String,
}

impl Mock {
    fn requests(&self) -> Vec<(String, String)> {
        self.state.requests.lock().unwrap().clone()
    }
    fn mint_bodies(&self) -> Vec<Value> {
        self.state.mint_bodies.lock().unwrap().clone()
    }
    fn write_bodies(&self) -> Vec<(String, Value)> {
        self.state.write_bodies.lock().unwrap().clone()
    }
    fn revoked_with(&self) -> Vec<String> {
        self.state.revoked_with.lock().unwrap().clone()
    }
}

fn verify_jwt(state: &MockState, headers: &HeaderMap) {
    *state.jwt_seen.lock().unwrap() += 1;
    let Some(jwt) = bearer(headers) else {
        state.jwt_problems.lock().unwrap().push("no bearer".into());
        return;
    };
    let key = jsonwebtoken::DecodingKey::from_rsa_pem(rsa_pair().1.as_bytes()).expect("public key");
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::RS256);
    validation.set_issuer(&[APP_ID.to_string()]);
    validation.set_required_spec_claims(&["exp", "iat", "iss"]);
    match jsonwebtoken::decode::<Value>(&jwt, &key, &validation) {
        Ok(data) => {
            let iat = data.claims["iat"].as_i64().unwrap_or(i64::MAX);
            let exp = data.claims["exp"].as_i64().unwrap_or(i64::MAX);
            let now = chrono::Utc::now().timestamp();
            if exp - iat > 600 || iat > now || exp <= now {
                state
                    .jwt_problems
                    .lock()
                    .unwrap()
                    .push(format!("lifetime iat={iat} exp={exp} now={now}"));
            }
        }
        Err(error) => state.jwt_problems.lock().unwrap().push(format!("{error}")),
    }
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .map(str::to_string)
}

async fn handle(
    State(state): State<Arc<MockState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = uri.path().to_string();
    let shown = match uri.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.clone(),
    };
    state
        .requests
        .lock()
        .unwrap()
        .push((method.to_string(), shown));
    if path == "/followed" {
        *state.followed.lock().unwrap() += 1;
        return (StatusCode::OK, "FOLLOWED").into_response();
    }
    if method == Method::DELETE && path == "/installation/token" {
        state
            .revoked_with
            .lock()
            .unwrap()
            .push(bearer(&headers).unwrap_or_default());
        return StatusCode::NO_CONTENT.into_response();
    }
    if method == Method::POST
        && path.starts_with("/app/installations/")
        && path.ends_with("/access_tokens")
    {
        verify_jwt(&state, &headers);
        state
            .mint_bodies
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&body).unwrap_or(Value::Null));
        return (
            StatusCode::CREATED,
            axum::Json(json!({
                "token": state.token,
                "expires_at": "2099-01-01T00:00:00Z",
                "permissions": state.granted,
                "repository_selection": "selected",
            })),
        )
            .into_response();
    }
    if method == Method::GET && path.starts_with("/app/installations/") {
        verify_jwt(&state, &headers);
        let id: i64 = path
            .rsplit('/')
            .next()
            .and_then(|id| id.parse().ok())
            .unwrap_or(0);
        return axum::Json(json!({
            "id": id,
            "account": {"login": "acme"},
            "permissions": state.installation_permissions,
        }))
        .into_response();
    }
    if method == Method::GET && path.starts_with("/repos/") {
        let presented = bearer(&headers).unwrap_or_default();
        state
            .contents_bearers
            .lock()
            .unwrap()
            .push(presented.clone());
        if presented != state.token {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        if path.contains("/rules/branches/") {
            return match &state.branch_rules {
                BranchRulesReply::Json(body) => axum::Json(body.clone()).into_response(),
                BranchRulesReply::Missing => StatusCode::NOT_FOUND.into_response(),
                BranchRulesReply::Redirect => {
                    let location = format!("{}/followed", state.base.lock().unwrap());
                    (
                        StatusCode::FOUND,
                        [(axum::http::header::LOCATION, location)],
                    )
                        .into_response()
                }
            };
        }
        if let Some((_, encoded_branch)) = path.split_once("/branches/") {
            let branch = encoded_branch.replace("%2F", "/").replace("%2f", "/");
            if branch == state.branch_pr.default_branch {
                return axum::Json(json!({
                    "name": state.branch_pr.default_branch,
                    "commit": {
                        "sha": BASE_COMMIT_SHA,
                        "commit": { "tree": { "sha": BASE_TREE_SHA } }
                    }
                }))
                .into_response();
            }
            if let Some(head_sha) = state.branch_heads.lock().unwrap().get(&branch).cloned() {
                return axum::Json(json!({
                    "name": branch,
                    "commit": {
                        "sha": head_sha,
                        "commit": { "tree": { "sha": BASE_TREE_SHA } }
                    }
                }))
                .into_response();
            }
            if state.branch_pr.branch_exists {
                return axum::Json(json!({
                    "name": branch,
                    "commit": {
                        "sha": BASE_COMMIT_SHA,
                        "commit": { "tree": { "sha": BASE_TREE_SHA } }
                    }
                }))
                .into_response();
            }
            return (
                StatusCode::NOT_FOUND,
                axum::Json(
                    json!({"message": format!("Branch not found {RAW_GITHUB_ERROR_MARKER}")}),
                ),
            )
                .into_response();
        }
        if let Some((_, tree_sha)) = path.split_once("/git/trees/") {
            if let Some(tree) = state.branch_pr.trees.get(tree_sha) {
                return axum::Json(tree.clone()).into_response();
            }
            return (
                StatusCode::NOT_FOUND,
                axum::Json(json!({"message": format!("Tree not found {RAW_GITHUB_ERROR_MARKER}")})),
            )
                .into_response();
        }
        if let Some((_, blob_sha)) = path.split_once("/git/blobs/") {
            if let Some((content_type, bytes)) = state.branch_pr.blobs.get(blob_sha) {
                return (
                    [(axum::http::header::CONTENT_TYPE, content_type.clone())],
                    bytes.clone(),
                )
                    .into_response();
            }
            return (
                StatusCode::NOT_FOUND,
                axum::Json(json!({"message": format!("Blob not found {RAW_GITHUB_ERROR_MARKER}")})),
            )
                .into_response();
        }
        if path.ends_with("/pulls") {
            let head_filter = uri.query().and_then(|q| {
                reqwest::Url::parse(&format!("http://localhost{path}?{q}"))
                    .ok()?
                    .query_pairs()
                    .find(|(k, _)| k == "head")
                    .map(|(_, v)| v.into_owned())
            });
            let branch_filter = head_filter
                .as_deref()
                .and_then(|h| h.split_once(':').map(|(_, b)| b));
            let pulls = state.open_pulls.lock().unwrap();
            let items: Vec<Value> = pulls
                .iter()
                .filter(|(branch, _)| branch_filter.is_none_or(|b| b == branch.as_str()))
                .map(|(branch, (number, sha, is_open))| {
                    json!({
                        "number": number,
                        "state": if *is_open { "open" } else { "closed" },
                        "head": { "ref": branch, "sha": sha },
                    })
                })
                .collect();
            return axum::Json(Value::Array(items)).into_response();
        }
        if !path.contains("/contents/") && path.split('/').count() == 4 {
            return axum::Json(json!({
                "default_branch": state.branch_pr.default_branch
            }))
            .into_response();
        }
        return match state.contents {
            ContentsReply::File => (
                [(
                    axum::http::header::CONTENT_TYPE,
                    "application/vnd.github.raw",
                )],
                FILE_BODY.to_vec(),
            )
                .into_response(),
            ContentsReply::Huge => (
                [(
                    axum::http::header::CONTENT_TYPE,
                    "application/vnd.github.raw",
                )],
                vec![b'a'; MAX_REPO_FILE_BYTES + 1],
            )
                .into_response(),
            ContentsReply::Redirect => {
                let location = format!("{}/followed", state.base.lock().unwrap());
                (
                    StatusCode::FOUND,
                    [(axum::http::header::LOCATION, location)],
                )
                    .into_response()
            }
            ContentsReply::Directory => {
                axum::Json(json!([{"type": "file", "name": "a.md"}])).into_response()
            }
            ContentsReply::Missing => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if method == Method::POST && path.starts_with("/repos/") {
        let presented = bearer(&headers).unwrap_or_default();
        if presented != state.token {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        state
            .write_bodies
            .lock()
            .unwrap()
            .push((path.clone(), parsed.clone()));
        if path.ends_with("/git/trees") {
            return (
                StatusCode::CREATED,
                axum::Json(json!({"sha": NEW_TREE_SHA})),
            )
                .into_response();
        }
        if path.ends_with("/git/commits") {
            let mut count = state.commit_counter.lock().unwrap();
            *count += 1;
            let sha = if *count == 1 {
                NEW_COMMIT_SHA.to_string()
            } else if *count == 2 {
                FOLLOW_UP_COMMIT_SHA.to_string()
            } else {
                format!("{:040x}", *count + 0x4000)
            };
            return (StatusCode::CREATED, axum::Json(json!({"sha": sha}))).into_response();
        }
        if path.ends_with("/git/refs") {
            if state.branch_pr.ref_conflict {
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    axum::Json(json!({"message": format!("Reference already exists {RAW_GITHUB_ERROR_MARKER}")})),
                )
                    .into_response();
            }
            let sha = parsed["sha"].as_str().unwrap_or(NEW_COMMIT_SHA).to_string();
            if let Some(branch) = parsed["ref"]
                .as_str()
                .and_then(|r| r.strip_prefix("refs/heads/"))
            {
                state
                    .branch_heads
                    .lock()
                    .unwrap()
                    .insert(branch.to_string(), sha.clone());
            }
            return (
                StatusCode::CREATED,
                axum::Json(json!({"ref": parsed["ref"], "object": {"sha": sha}})),
            )
                .into_response();
        }
        if path.ends_with("/pulls") {
            if state.branch_pr.open_delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(
                    state.branch_pr.open_delay_ms,
                ))
                .await;
            }
            if let Some(status) = state.branch_pr.fail_pull_status {
                return (
                    StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                    axum::Json(
                        json!({"message": format!("upstream failed {RAW_GITHUB_ERROR_MARKER}")}),
                    ),
                )
                    .into_response();
            }
            let mut next = state.next_pr_number.lock().unwrap();
            let pr_number = *next;
            *next += 1;
            if let Some(head_branch) = parsed["head"].as_str() {
                let sha = state
                    .branch_heads
                    .lock()
                    .unwrap()
                    .get(head_branch)
                    .cloned()
                    .unwrap_or_else(|| NEW_COMMIT_SHA.to_string());
                state
                    .open_pulls
                    .lock()
                    .unwrap()
                    .insert(head_branch.to_string(), (pr_number, sha, true));
            }
            let mut corrupt = state.corrupt_pull_remaining.lock().unwrap();
            if *corrupt {
                *corrupt = false;
                return (StatusCode::CREATED, "{\"number\":truncated").into_response();
            }
            return (
                StatusCode::CREATED,
                axum::Json(json!({"number": pr_number})),
            )
                .into_response();
        }
    }
    if method == Method::PATCH && path.contains("/git/refs/heads/") {
        let presented = bearer(&headers).unwrap_or_default();
        if presented != state.token {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        state
            .write_bodies
            .lock()
            .unwrap()
            .push((path.clone(), parsed.clone()));
        if state.branch_pr.patch_ref_conflict {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                axum::Json(
                    json!({"message": format!("Update is not a fast forward {RAW_GITHUB_ERROR_MARKER}")}),
                ),
            )
                .into_response();
        }
        if let Some((_, branch)) = path.split_once("/git/refs/heads/") {
            if let Some(sha) = parsed["sha"].as_str() {
                state
                    .branch_heads
                    .lock()
                    .unwrap()
                    .insert(branch.to_string(), sha.to_string());
            }
            return (
                StatusCode::OK,
                axum::Json(json!({"ref": format!("refs/heads/{branch}"), "object": {"sha": parsed["sha"]}})),
            )
                .into_response();
        }
    }
    StatusCode::NOT_FOUND.into_response()
}

struct MockSpec {
    token: String,
    granted: Value,
    installation_permissions: Value,
    contents: ContentsReply,
    branch_rules: BranchRulesReply,
    branch_pr: BranchPrMock,
}

impl Default for MockSpec {
    fn default() -> MockSpec {
        MockSpec {
            token: fixed_token(),
            granted: json!({"contents": "read", "metadata": "read"}),
            installation_permissions: json!({"metadata": "read", "contents": "read"}),
            contents: ContentsReply::File,
            branch_rules: BranchRulesReply::Json(json!([])),
            branch_pr: BranchPrMock::default(),
        }
    }
}

async fn mock(spec: MockSpec) -> Mock {
    let initial_heads = spec.branch_pr.initial_branch_heads.clone();
    let initial_pulls = spec.branch_pr.initial_pulls.clone();
    let corrupt_once = spec.branch_pr.corrupt_pull_once;
    let initial_pr = spec.branch_pr.pr_number;
    let state = Arc::new(MockState {
        base: Mutex::new(String::new()),
        token: spec.token,
        granted: spec.granted,
        installation_permissions: spec.installation_permissions,
        contents: spec.contents,
        branch_rules: spec.branch_rules,
        branch_pr: spec.branch_pr,
        branch_heads: Mutex::new(initial_heads),
        open_pulls: Mutex::new(initial_pulls),
        corrupt_pull_remaining: Mutex::new(corrupt_once),
        next_pr_number: Mutex::new(initial_pr),
        commit_counter: Mutex::new(0),
        requests: Mutex::new(Vec::new()),
        mint_bodies: Mutex::new(Vec::new()),
        write_bodies: Mutex::new(Vec::new()),
        jwt_seen: Mutex::new(0),
        jwt_problems: Mutex::new(Vec::new()),
        contents_bearers: Mutex::new(Vec::new()),
        revoked_with: Mutex::new(Vec::new()),
        followed: Mutex::new(0),
    });
    let app = axum::Router::new()
        .fallback(handle)
        .with_state(Arc::clone(&state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    *state.base.lock().unwrap() = base.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Mock { state, base }
}

// --- logs -------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Logs {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logs {
    type Writer = Logs;
    fn make_writer(&'a self) -> Logs {
        self.clone()
    }
}

impl Logs {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).to_string()
    }
}

fn capture_logs() -> (Logs, tracing::subscriber::DefaultGuard) {
    let logs = Logs::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(logs.clone())
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .finish();
    let guard = tracing::subscriber::set_default(subscriber);
    (logs, guard)
}

// --- the world ----------------------------------------------------------------------

struct World {
    a: Uuid,
    b: Uuid,
    run_a: Uuid,
}

async fn exec(su: &PgPool, sql: &str) {
    sqlx::query(sql)
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

async fn seed(su: &PgPool) -> World {
    for table in [
        "github_signal_branch_pr_request",
        "github_signal_branch_pr",
        "github_gate_job",
        "github_installation_repository",
        "github_channel_subscription",
        "github_app_installation",
        "github_app",
    ] {
        exec(su, &format!("DELETE FROM {table}")).await;
    }
    let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
    for (workspace, hint) in [(a, "gate-a"), (b, "gate-b")] {
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(workspace)
            .bind(format!("{hint}-{workspace}"))
            .execute(su)
            .await
            .expect("workspace");
    }
    let pem_box =
        seal_github_secret(&rsa_pair().0, MASTER, GithubSecretSlot::Pem).expect("seal pem");
    let hook_box = seal_github_secret("hook-secret-6853", MASTER, GithubSecretSlot::WebhookSecret)
        .expect("seal hook");
    sqlx::query(
        "INSERT INTO github_app (app_id, slug, client_id, owner_login, owner_type, pem_ciphertext, \
           webhook_secret_ciphertext, source) VALUES ($1, 'oort-gate', 'Iv1.gate', 'acme', 'Organization', $2, $3, 'paste')",
    )
    .bind(APP_ID)
    .bind(pem_box)
    .bind(hook_box)
    .execute(su)
    .await
    .expect("github_app");
    // 501 → A · 502 → B · 503 unlinked · 504 → A but suspended · 505 → A but removed.
    for (id, workspace, suspended, removed) in [
        (501_i64, Some(a), false, false),
        (502, Some(b), false, false),
        (503, None, false, false),
        (504, Some(a), true, false),
        (505, Some(a), false, true),
    ] {
        sqlx::query(
            "INSERT INTO github_app_installation (installation_id, account_login, account_type, \
               repository_selection, workspace_id, linked_at, suspended_at, removed_at) \
             VALUES ($1, $2, 'Organization', 'selected', $3, \
                     CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END, \
                     CASE WHEN $4 THEN now() ELSE NULL END, \
                     CASE WHEN $5 THEN now() ELSE NULL END)",
        )
        .bind(id)
        .bind(format!("acct-{id}"))
        .bind(workspace)
        .bind(suspended)
        .bind(removed)
        .execute(su)
        .await
        .expect("installation");
    }
    for (installation, repo_id, name) in [
        (501_i64, 9001_i64, "acme/widgets"),
        (502, 9002, "other/secret"),
        (503, 9003, "loose/repo"),
        (504, 9004, "acme/paused"),
        (505, 9005, "acme/gone"),
    ] {
        sqlx::query(
            "INSERT INTO github_installation_repository (installation_id, repo_id, full_name, private) \
             VALUES ($1, $2, $3, true)",
        )
        .bind(installation)
        .bind(repo_id)
        .bind(name)
        .execute(su)
        .await
        .expect("repository");
    }
    // One agent run in A, so an audit line can name it.
    let (agent, channel, run) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(a)
    .bind(format!("gate-agent-{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel)
        .bind(a)
        .bind(format!("gate-{}", &channel.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(run)
    .bind(a)
    .bind(agent)
    .bind(channel)
    .execute(su)
    .await
    .expect("agent run");
    World { a, b, run_a: run }
}

fn loopback() -> EgressPolicy {
    EgressPolicy {
        allow_local: true,
        local_hosts: Vec::new(),
        operator_hosts: Vec::new(),
    }
}

async fn gate(mock: &Mock, master: Option<&str>, read_on: bool) -> GithubGate {
    GithubGate::for_mock_github(
        momo_worker_pool().await,
        GithubGateConfig::new(master.map(str::to_string), read_on),
        &mock.base,
        loopback(),
        Arc::new(SystemLookup),
    )
}

fn read(repository: &str, path: &str, git_ref: Option<&str>) -> GateJob {
    GateJob::RepoRead(RepoReadInput {
        repository: repository.to_string(),
        path: path.to_string(),
        git_ref: git_ref.map(str::to_string),
    })
}

async fn audit_rows(su: &PgPool, workspace: Uuid) -> Vec<(String, Option<Uuid>, Value)> {
    sqlx::query(
        "SELECT action, run_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'github.gate.%' ORDER BY created_at, id",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("audit rows")
    .iter()
    .map(|row| (row.get("action"), row.get("run_id"), row.get("detail")))
    .collect()
}

/// Every stored text that could carry a secret: the audit log, the GitHub tables (rendered).
async fn stored_text(su: &PgPool) -> String {
    let mut all = String::new();
    for sql in [
        "SELECT coalesce(string_agg(action || ' ' || detail::text, E'\n'), '') FROM audit_log",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_app_installation t",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_installation_repository t",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_gate_job t",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_signal_branch_pr t",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_signal_branch_pr_request t",
    ] {
        let text: String = sqlx::query_scalar(sql).fetch_one(su).await.expect(sql);
        all.push_str(&text);
        all.push('\n');
    }
    all
}

fn assert_no_secret(place: &str, text: &str, token: &str) {
    for (what, marker) in [
        ("token", token.to_string()),
        ("token tail", token[token.len() - 24..].to_string()),
        ("pem", pem_marker()),
        ("master key", MASTER.to_string()),
    ] {
        assert!(!text.contains(&marker), "{place} carries the {what}");
    }
}

// --- the tests ----------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_read_mints_one_narrowed_token_reads_and_revokes_it() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for token in [fixed_token(), variable_token()] {
        let world = seed(&su).await;
        let mock = mock(MockSpec {
            token: token.clone(),
            ..MockSpec::default()
        })
        .await;
        let gate = gate(&mock, Some(MASTER), true).await;
        let (logs, _guard) = capture_logs();
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: Some(world.run_a),
        };
        let answer = gate
            .run(
                &caller,
                read("acme/widgets", "docs/../README.md", Some("main")),
            )
            .await
            .expect("the read");
        let GateAnswer::File(file) = &answer else {
            panic!("a file answer: {answer:?}");
        };
        assert_eq!(file.bytes, FILE_BODY);
        assert_eq!(file.repository, "acme/widgets");

        // Exactly mint → read → revoke, on the fixed endpoints.
        assert_eq!(
            mock.requests(),
            vec![
                (
                    "POST".to_string(),
                    "/app/installations/501/access_tokens".to_string()
                ),
                (
                    "GET".to_string(),
                    "/repos/acme/widgets/contents/README.md?ref=main".to_string()
                ),
                ("DELETE".to_string(), "/installation/token".to_string()),
            ]
        );
        // One repository, contents: read — nothing wider.
        assert_eq!(
            mock.mint_bodies(),
            vec![json!({"repository_ids": [9001], "permissions": {"contents": "read"}})]
        );
        assert_eq!(*mock.state.jwt_seen.lock().unwrap(), 1);
        assert!(
            mock.state.jwt_problems.lock().unwrap().is_empty(),
            "{:?}",
            mock.state.jwt_problems.lock().unwrap()
        );
        assert_eq!(
            *mock.state.contents_bearers.lock().unwrap(),
            vec![token.clone()]
        );
        // The very token that read is revoked, once.
        assert_eq!(mock.revoked_with(), vec![token.clone()]);

        // One audit line: the run, the repository, the job, the outcome — no path, no content.
        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        let (action, run_id, detail) = &rows[0];
        assert_eq!(action, "github.gate.repo_read");
        assert_eq!(*run_id, Some(world.run_a));
        assert_eq!(detail["outcome"], "ok");
        assert_eq!(detail["repo_id"], 9001);
        assert_eq!(detail["repository"], "acme/widgets");
        assert_eq!(detail["installation_id"], 501);
        assert_eq!(detail["bytes"], FILE_BODY.len());
        let rendered = detail.to_string();
        assert!(
            !rendered.contains("README"),
            "the audit line names the path: {rendered}"
        );
        assert!(
            !rendered.contains("FILE-BODY-MARKER"),
            "the audit line carries content"
        );

        assert_no_secret("the stored rows", &stored_text(&su).await, &token);
        assert_no_secret("the logs", &logs.text(), &token);
        assert_no_secret("the answer", &format!("{answer:?}"), &token);
        assert!(!logs.text().contains("README"), "a log line names the path");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn the_read_door_is_shut_by_default_and_calls_nothing() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    // The switch's own default: an unset variable is off.
    assert!(!GithubGateConfig::new(Some(MASTER.into()), false).repo_read_enabled());
    let shut = gate(&mock, Some(MASTER), false).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    assert_eq!(
        shut.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Off)
    );
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
    let rows = audit_rows(&su, world.a).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].2["outcome"], "github_gate_off");
    // Positive control: the same read with the switch on reaches GitHub.
    let open = gate(&mock, Some(MASTER), true).await;
    assert!(open
        .run(&caller, read("acme/widgets", "README.md", None))
        .await
        .is_ok());
    assert_eq!(mock.requests().len(), 3);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn another_workspaces_unlinked_suspended_or_unknown_repository_is_one_code_and_no_call() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for repository in ["other/secret", "loose/repo", "acme/paused", "nobody/there"] {
        assert_eq!(
            gate.run(&caller, read(repository, "README.md", None))
                .await
                .err(),
            Some(GateRefusal::NotPermitted),
            "{repository}"
        );
    }
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
    // B reads its own; A's repository is B's miss.
    let caller_b = GateCaller {
        workspace_id: world.b,
        run_id: None,
    };
    assert_eq!(
        gate.run(&caller_b, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::NotPermitted)
    );
    assert!(mock.requests().is_empty());
    assert!(gate
        .run(&caller_b, read("other/secret", "README.md", None))
        .await
        .is_ok());
    assert_eq!(
        mock.mint_bodies(),
        vec![json!({"repository_ids": [9002], "permissions": {"contents": "read"}})]
    );
    assert_eq!(audit_rows(&su, world.a).await.len(), 4);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_path_or_ref_that_leaves_the_repository_is_refused_before_any_call() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for path in [
        "../x",
        "/etc/passwd",
        "a/../../x",
        "a\\b",
        "",
        ".",
        "a\u{0}b",
    ] {
        assert_eq!(
            gate.run(&caller, read("acme/widgets", path, None))
                .await
                .err(),
            Some(GateRefusal::InvalidInput),
            "{path:?}"
        );
    }
    for git_ref in ["a..b", "-x", "a b", "x?y"] {
        assert_eq!(
            gate.run(&caller, read("acme/widgets", "README.md", Some(git_ref)))
                .await
                .err(),
            Some(GateRefusal::InvalidInput),
            "{git_ref:?}"
        );
    }
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn every_failed_read_after_a_mint_still_revokes_and_no_redirect_is_followed() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for (reply, expected) in [
        (ContentsReply::Huge, GateRefusal::TooLarge),
        (ContentsReply::Redirect, GateRefusal::Upstream),
        (ContentsReply::Directory, GateRefusal::NotFound),
        (ContentsReply::Missing, GateRefusal::NotFound),
    ] {
        let world = seed(&su).await;
        let mock = mock(MockSpec {
            contents: reply,
            ..MockSpec::default()
        })
        .await;
        let gate = gate(&mock, Some(MASTER), true).await;
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: None,
        };
        assert_eq!(
            gate.run(&caller, read("acme/widgets", "README.md", None))
                .await
                .err(),
            Some(expected)
        );
        assert_eq!(mock.mint_bodies().len(), 1);
        assert_eq!(mock.revoked_with(), vec![fixed_token()], "{expected:?}");
        assert_eq!(
            *mock.state.followed.lock().unwrap(),
            0,
            "a redirect was followed"
        );
        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].2["outcome"], expected.code());
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_grant_wider_than_asked_is_revoked_and_refused() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec {
        granted: json!({"contents": "write", "metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let gate = gate(&mock, Some(MASTER), true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    assert_eq!(
        gate.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Upstream)
    );
    assert!(
        mock.state.contents_bearers.lock().unwrap().is_empty(),
        "read with a wider token"
    );
    assert_eq!(mock.revoked_with(), vec![fixed_token()]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn the_permission_check_uses_the_app_jwt_only_and_writes_no_grant() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for (permissions, writes) in [
        (
            json!({"metadata": "read", "issues": "read", "checks": "read", "contents": "write", "pull_requests": "write"}),
            true,
        ),
        (
            json!({"metadata": "read", "contents": "read", "pull_requests": "read"}),
            false,
        ),
    ] {
        let world = seed(&su).await;
        let before: (bool, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT write_permissions_accepted, updated_at FROM github_app_installation WHERE installation_id = 501",
        )
        .fetch_one(&su)
        .await
        .unwrap();
        let mock = mock(MockSpec {
            installation_permissions: permissions.clone(),
            ..MockSpec::default()
        })
        .await;
        // The read switch does not gate the check.
        let gate = gate(&mock, Some(MASTER), false).await;
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: None,
        };
        let answer = gate
            .run(
                &caller,
                GateJob::InstallationPermissions {
                    installation_id: 501,
                },
            )
            .await
            .expect("the check");
        let GateAnswer::Permissions(grant) = answer else {
            panic!("a permissions answer");
        };
        assert_eq!(grant.installation_id, 501);
        assert_eq!(grant.writes_accepted, writes, "{permissions}");
        assert_eq!(grant.contents.as_deref(), permissions["contents"].as_str());
        // App JWT only: one GET, no token minted, none revoked.
        assert_eq!(
            mock.requests(),
            vec![("GET".to_string(), "/app/installations/501".to_string())]
        );
        assert!(mock.mint_bodies().is_empty());
        assert!(mock.revoked_with().is_empty());
        assert!(mock.state.jwt_problems.lock().unwrap().is_empty());
        // Nothing written to the stored grant.
        let after: (bool, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT write_permissions_accepted, updated_at FROM github_app_installation WHERE installation_id = 501",
        )
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(before, after);
        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "github.gate.installation_permissions");
        assert_eq!(rows[0].2["outcome"], "ok");

        // Another workspace's, an unlinked, a suspended and an unknown installation: one code, no call.
        for id in [502_i64, 503, 504, 999] {
            assert_eq!(
                gate.run(
                    &caller,
                    GateJob::InstallationPermissions {
                        installation_id: id
                    }
                )
                .await
                .err(),
                Some(GateRefusal::NotPermitted),
                "{id}"
            );
        }
        assert_eq!(mock.requests().len(), 1);
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn without_the_key_or_with_a_wrong_key_nothing_is_called() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for master in [None, Some("another-master-key")] {
        let gate = gate(&mock, master, true).await;
        assert_eq!(
            gate.run(&caller, read("acme/widgets", "README.md", None))
                .await
                .err(),
            Some(GateRefusal::NotConfigured)
        );
        assert_eq!(
            gate.run(
                &caller,
                GateJob::InstallationPermissions {
                    installation_id: 501
                }
            )
            .await
            .err(),
            Some(GateRefusal::NotConfigured)
        );
    }
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn the_default_egress_policy_refuses_a_loopback_github() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = GithubGate::for_mock_github(
        momo_worker_pool().await,
        GithubGateConfig::new(Some(MASTER.into()), true),
        &mock.base,
        EgressPolicy::default(),
        Arc::new(SystemLookup),
    );
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    assert_eq!(
        gate.run(
            &caller,
            GateJob::InstallationPermissions {
                installation_id: 501
            }
        )
        .await
        .err(),
        Some(GateRefusal::Unavailable)
    );
    assert_eq!(
        gate.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Unavailable)
    );
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_call_whose_audit_line_cannot_be_written_is_refused() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let _world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), false).await;
    // A workspace that does not exist: the audit row's foreign key refuses it.
    let ghost = GateCaller {
        workspace_id: Uuid::new_v4(),
        run_id: None,
    };
    assert_eq!(
        gate.run(&ghost, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Unavailable)
    );
}

fn rules_job(repository: &str, branch: &str) -> GateJob {
    GateJob::BranchRules(BranchRulesInput {
        repository: repository.to_string(),
        branch: branch.to_string(),
    })
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn branch_rules_mints_metadata_read_token_returns_closed_summary_and_revokes() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    const BYPASS_MARKER: &str = "BYPASS-MARKER-7676";
    const RAW_MARKER: &str = "RAW-RULE-MARKER-7676";
    for token in [fixed_token(), variable_token()] {
        let world = seed(&su).await;
        let mock = mock(MockSpec {
            token: token.clone(),
            granted: json!({"metadata": "read"}),
            branch_rules: BranchRulesReply::Json(json!([
                {
                    "type": "pull_request",
                    "bypass_actors": [{"actor_id": 11, "note": BYPASS_MARKER}],
                    "parameters": {
                        "required_approving_review_count": 2,
                        "raw_note": RAW_MARKER
                    }
                }
            ])),
            ..MockSpec::default()
        })
        .await;
        // Branch rules check works even with the repo-read switch off.
        let gate = gate(&mock, Some(MASTER), false).await;
        let (logs, _guard) = capture_logs();
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: Some(world.run_a),
        };
        let answer = gate
            .run(&caller, rules_job("acme/widgets", "main"))
            .await
            .expect("branch rules");
        let GateAnswer::BranchRules(summary) = &answer else {
            panic!("branch rules answer: {answer:?}");
        };
        assert_eq!(
            *summary,
            BranchRulesSummary {
                pull_request_required: true,
                required_approving_review_count: 2,
                no_rules: false,
            }
        );
        assert_eq!(
            mock.requests(),
            vec![
                (
                    "POST".to_string(),
                    "/app/installations/501/access_tokens".to_string()
                ),
                (
                    "GET".to_string(),
                    "/repos/acme/widgets/rules/branches/main".to_string()
                ),
                ("DELETE".to_string(), "/installation/token".to_string()),
            ]
        );
        assert_eq!(
            mock.mint_bodies(),
            vec![json!({"repository_ids": [9001], "permissions": {"metadata": "read"}})]
        );
        assert_eq!(mock.revoked_with(), vec![token.clone()]);
        assert!(mock.state.jwt_problems.lock().unwrap().is_empty());

        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "github.gate.branch_rules");
        assert_eq!(rows[0].2["outcome"], "ok");
        assert_eq!(rows[0].2["repo_id"], 9001);

        let stored = stored_text(&su).await;
        let log_text = logs.text();
        let answer_text = format!("{answer:?}");
        for (place, text) in [
            ("stored", stored.as_str()),
            ("logs", log_text.as_str()),
            ("answer", answer_text.as_str()),
        ] {
            assert_no_secret(place, text, &token);
            assert!(!text.contains(BYPASS_MARKER), "{place} carries bypass list");
            assert!(!text.contains(RAW_MARKER), "{place} carries raw rule text");
        }
    }

    // Empty rules array -> no_rules = true, pull_request_required = false, count = 0.
    let world = seed(&su).await;
    let empty_mock = mock(MockSpec {
        granted: json!({"metadata": "read"}),
        branch_rules: BranchRulesReply::Json(json!([])),
        ..MockSpec::default()
    })
    .await;
    let empty_gate = gate(&empty_mock, Some(MASTER), false).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    let GateAnswer::BranchRules(empty_summary) = empty_gate
        .run(&caller, rules_job("acme/widgets", "main"))
        .await
        .expect("empty rules")
    else {
        panic!("branch rules answer");
    };
    assert_eq!(
        empty_summary,
        BranchRulesSummary {
            pull_request_required: false,
            required_approving_review_count: 0,
            no_rules: true,
        }
    );

    // Negative controls: wider grant, 404, redirect all revoke and refuse cleanly.
    for (spec, expected, expected_calls) in [
        (
            MockSpec {
                granted: json!({"contents": "read", "metadata": "read"}),
                ..MockSpec::default()
            },
            GateRefusal::Upstream,
            0usize,
        ),
        (
            MockSpec {
                granted: json!({"metadata": "read"}),
                branch_rules: BranchRulesReply::Missing,
                ..MockSpec::default()
            },
            GateRefusal::NotFound,
            1usize,
        ),
        (
            MockSpec {
                granted: json!({"metadata": "read"}),
                branch_rules: BranchRulesReply::Redirect,
                ..MockSpec::default()
            },
            GateRefusal::Upstream,
            1usize,
        ),
    ] {
        let world = seed(&su).await;
        let m = mock(spec).await;
        let g = gate(&m, Some(MASTER), false).await;
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: None,
        };
        assert_eq!(
            g.run(&caller, rules_job("acme/widgets", "main"))
                .await
                .err(),
            Some(expected)
        );
        assert_eq!(m.revoked_with(), vec![fixed_token()]);
        assert_eq!(*m.state.followed.lock().unwrap(), 0);
        assert_eq!(
            m.state.contents_bearers.lock().unwrap().len(),
            expected_calls
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn branch_rules_refuses_foreign_unlinked_suspended_removed_and_audit_failure() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec {
        granted: json!({"metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let gate = gate(&mock, Some(MASTER), false).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for repo in [
        "other/secret",
        "loose/repo",
        "acme/paused",
        "acme/gone",
        "nobody/there",
    ] {
        assert_eq!(
            gate.run(&caller, rules_job(repo, "main")).await.err(),
            Some(GateRefusal::NotPermitted),
            "{repo}"
        );
    }
    assert_eq!(
        gate.run(&caller, rules_job("acme/widgets", "main?x=1"))
            .await
            .err(),
        Some(GateRefusal::InvalidInput)
    );
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());

    let ghost = GateCaller {
        workspace_id: Uuid::new_v4(),
        run_id: None,
    };
    assert_eq!(
        gate.run(&ghost, rules_job("acme/widgets", "main"))
            .await
            .err(),
        Some(GateRefusal::Unavailable)
    );
    assert!(mock.requests().is_empty());
}

fn signal_registration_check<'a>(
    ws: Uuid,
    inst: &'a InstallationRecord,
    repo: &'a RepositoryRecord,
    job: &'a GithubGateJobRow,
) -> SignalRepoRegistrationCheck<'a> {
    SignalRepoRegistrationCheck {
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
        installation: inst,
        repo_installation_id: inst.installation_id,
        repository: repo,
        default_branch: "main",
        branch_rules_job: job,
        pr_workflow_secrets_confirmed: true,
    }
}

async fn load_inst_repo(
    app_pool: &PgPool,
    ws: Uuid,
    id: i64,
    repo: &str,
) -> (InstallationRecord, RepositoryRecord) {
    let name = repo.to_string();
    with_tenant_tx(app_pool, ws, move |conn| {
        Box::pin(async move {
            let inst = find_installation(conn, id).await?.expect("installation");
            let repo = find_repository(conn, id, &name).await?.expect("repository");
            Ok((inst, repo))
        })
    })
    .await
    .expect("load installation and repository under RLS")
}

async fn enqueue_rules_job(app_pool: &PgPool, ws: Uuid, repo: &str, branch: &str) -> Uuid {
    let input = GithubGateJobInput::BranchRules {
        repository: repo.into(),
        branch: branch.into(),
    };
    with_tenant_tx(app_pool, ws, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(conn, ws, &input)
                .await
                .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .expect("enqueue branch_rules job")
}

async fn read_gate_job(
    app_pool: &PgPool,
    tx_ws: Uuid,
    filter_ws: Uuid,
    job_id: Uuid,
) -> Option<GithubGateJobRow> {
    with_tenant_tx(app_pool, tx_ws, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, filter_ws, job_id).await })
    })
    .await
    .expect("read github_gate_job under RLS")
}

async fn gate_side_effect_counts(su: &PgPool) -> (i64, i64, i64, i64, bool) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM github_gate_job), \
                (SELECT count(*) FROM github_channel_subscription), \
                (SELECT count(*) FROM github_signal_branch_pr), \
                (SELECT count(*) FROM audit_log), \
                (SELECT write_permissions_accepted FROM github_app_installation WHERE installation_id = 501)",
    )
    .fetch_one(su)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn delegated_jobs_enforce_rls_single_claim_under_concurrency_and_closed_results() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool_with_max(4).await;
    let token = variable_token();
    const BYPASS_MARKER: &str = "DELEGATED-BYPASS-7676";
    const RAW_RULES_MARKER: &str = "DELEGATED-RAW-RULES-7872";
    let (logs, _guard) = capture_logs();
    let mock = mock(MockSpec {
        token: token.clone(),
        granted: json!({"metadata": "read"}),
        installation_permissions: json!({
            "metadata": "read",
            "issues": "read",
            "checks": "read",
            "contents": "write",
            "pull_requests": "write"
        }),
        branch_rules: BranchRulesReply::Json(json!([
            {
                "type": "pull_request",
                "bypass_actors": [{"actor_id": 5, "note": BYPASS_MARKER}],
                "parameters": {
                    "required_approving_review_count": 1,
                    "raw_note": RAW_RULES_MARKER
                }
            }
        ])),
        ..MockSpec::default()
    })
    .await;

    // 1. API (momo_app under with_tenant_tx) enqueues an installation permissions check.
    let perm_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::InstallationPermissions {
                    installation_id: 501,
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .expect("enqueue permissions job");

    // Cross-tenant RLS checks as momo_app: B sees 0 rows and cannot insert for A.
    let seen_by_b = with_tenant_tx(&app_pool, world.b, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, perm_id).await })
    })
    .await
    .expect("tenant B select");
    assert!(seen_by_b.is_none(), "foreign workspace must read 0 rows");
    let cross_insert = with_tenant_tx(&app_pool, world.b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_gate_job (workspace_id, job_kind, installation_id) \
                 VALUES ($1, 'installation_permissions', 501)",
            )
            .bind(world.a)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(cross_insert.is_err(), "foreign workspace INSERT must fail");

    // momo_app cannot UPDATE or DELETE github_gate_job, nor INSERT a pre-succeeded row.
    let app_update = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            sqlx::query("UPDATE github_gate_job SET state = 'failed' WHERE id = $1")
                .bind(perm_id)
                .execute(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(app_update.is_err(), "momo_app UPDATE must be refused");
    let app_forged = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_gate_job (workspace_id, job_kind, installation_id, state, outcome_code, answer, completed_at) \
                 VALUES ($1, 'installation_permissions', 501, 'succeeded', 'ok', '{\"installation_id\":501,\"writes_accepted\":true}'::jsonb, now())",
            )
            .bind(world.a)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(app_forged.is_err(), "momo_app cannot insert succeeded row");

    // 2. Two concurrent worker connections race to claim the single queued job -> 0 duplicates.
    let mut c1 = worker_pool.acquire().await.unwrap();
    let mut c2 = worker_pool.acquire().await.unwrap();
    let (r1, r2) = tokio::join!(
        claim_github_gate_job(&mut c1, DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS),
        claim_github_gate_job(&mut c2, DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS),
    );
    let claimed = [r1.unwrap(), r2.unwrap()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    assert_eq!(claimed.len(), 1, "exactly one worker claims the row");
    assert_eq!(claimed[0].id, perm_id);
    // Reset to queued so GithubGate::process_one_delegated_job drives the full end-to-end flow.
    sqlx::query("DELETE FROM github_gate_job WHERE id = $1")
        .bind(perm_id)
        .execute(&su)
        .await
        .unwrap();

    // 3. Full API enqueue -> worker lease + gate + complete -> API read for both job kinds + refusal.
    let perm_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::InstallationPermissions {
                    installation_id: 501,
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();
    let rules_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::BranchRules {
                    repository: "acme/widgets".into(),
                    branch: "main".into(),
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();
    let foreign_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::InstallationPermissions {
                    installation_id: 502,
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();

    let gate = gate(&mock, Some(MASTER), false).await;
    assert!(gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    assert!(gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    assert!(gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    assert!(!gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());

    let perm_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, perm_id).await })
    })
    .await
    .unwrap()
    .expect("perm row");
    assert_eq!(perm_row.state, GithubGateJobState::Succeeded);
    assert_eq!(perm_row.outcome_code, Some(GithubGateOutcomeCode::Ok));
    match perm_row.answer {
        Some(GithubGateJobAnswer::InstallationPermissions(grant)) => {
            assert_eq!(grant.installation_id, 501);
            assert!(grant.writes_accepted);
        }
        other => panic!("expected permissions answer, got {other:?}"),
    }

    let rules_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, rules_id).await })
    })
    .await
    .unwrap()
    .expect("rules row");
    assert_eq!(rules_row.state, GithubGateJobState::Succeeded);
    assert_eq!(rules_row.outcome_code, Some(GithubGateOutcomeCode::Ok));
    assert_eq!(
        rules_row.answer,
        Some(GithubGateJobAnswer::BranchRules(BranchRulesSummary {
            pull_request_required: true,
            required_approving_review_count: 1,
            no_rules: false,
        }))
    );

    let foreign_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, foreign_id).await })
    })
    .await
    .unwrap()
    .expect("foreign row");
    assert_eq!(foreign_row.state, GithubGateJobState::Failed);
    assert_eq!(
        foreign_row.outcome_code,
        Some(GithubGateOutcomeCode::NotPermitted)
    );
    assert!(foreign_row.answer.is_none());

    // 4. Feed the stored branch_rules row directly into evaluate_signal_repo_registration (#7872).
    use SignalChannelKind as K;
    use SignalRepoRegistrationRefusal as R;
    use WorkspaceRole as W;
    let (inst, repo) = load_inst_repo(&app_pool, world.a, 501, "acme/widgets").await;
    let eval = |i: &InstallationRecord, j: &GithubGateJobRow| {
        evaluate_signal_repo_registration(&signal_registration_check(world.a, i, &repo, j))
    };
    let verdict = eval(&inst, &rules_row).expect("stored branch_rules row passes");
    assert_eq!(
        verdict,
        SignalRepoProtectionVerdict {
            installation_id: 501,
            repo_id: 9001,
            pull_request_required: true,
            required_approving_review_count: 1,
            secrets_protection_confirmed: true,
        }
    );
    let mut public_owner = signal_registration_check(world.a, &inst, &repo, &rules_row);
    (
        public_owner.actor_role,
        public_owner.channel_kind,
        public_owner.actor_in_channel,
    ) = (W::Owner, K::Public, false);
    assert_eq!(
        evaluate_signal_repo_registration(&public_owner),
        Ok(verdict)
    );

    // Re-reading the same row adds 0 jobs, 0 registrations, 0 grants, 0 external requests.
    let counts_before = gate_side_effect_counts(&su).await;
    let requests_before = mock.requests().len();
    let rules_again = read_gate_job(&app_pool, world.a, world.a, rules_id)
        .await
        .expect("rules row second read");
    assert_eq!(rules_again, rules_row);
    assert_eq!(eval(&inst, &rules_again), Ok(verdict));
    assert_eq!(gate_side_effect_counts(&su).await, counts_before);
    assert_eq!(mock.requests().len(), requests_before);
    assert!(!counts_before.4, "write_permissions_accepted stays false");

    // Another workspace sees 0 rows for the same job id and 0 rows for workspace A's installation.
    assert!(read_gate_job(&app_pool, world.b, world.a, rules_id)
        .await
        .is_none());
    assert!(read_gate_job(&app_pool, world.b, world.b, rules_id)
        .await
        .is_none());
    let foreign_inst = with_tenant_tx(&app_pool, world.b, move |conn| {
        Box::pin(async move { find_installation(conn, 501).await })
    })
    .await
    .expect("tenant B installation select");
    assert!(foreign_inst.is_none());

    // Post-check state changes reflected one at a time must all be refused.
    let mut refusals_text = String::new();
    let mut deny = |res: Result<SignalRepoProtectionVerdict, R>, expected: R| {
        let err = res.expect_err("expected refusal");
        assert_eq!(err, expected);
        refusals_text.push_str(&format!(
            "{err:?} {}\n",
            serde_json::to_string(&err).unwrap()
        ));
    };
    let mut revoked_inst = inst.clone();
    revoked_inst.removed = true;
    deny(eval(&revoked_inst, &rules_row), R::InstallationRevoked);
    type CheckMut = fn(&mut SignalRepoRegistrationCheck<'_>);
    let cases: [(CheckMut, R); 6] = [
        (|c| c.actor_role = W::Guest, R::ActorNotPermitted),
        (|c| c.channel_archived = true, R::ChannelArchived),
        (|c| c.channel_kind = K::Confidential, R::ChannelUnsupported),
        (|c| c.actor_in_channel = false, R::ActorNotInPrivateChannel),
        (|c| c.default_branch = "release", R::TargetMismatch),
        (
            |c| c.pr_workflow_secrets_confirmed = false,
            R::SecretsProtectionNotConfirmed,
        ),
    ];
    for (mutate, expected) in cases {
        let mut check = signal_registration_check(world.a, &inst, &repo, &rules_row);
        mutate(&mut check);
        deny(evaluate_signal_repo_registration(&check), expected);
    }

    // Failed and lease-expired jobs must never be accepted as a completed protection check.
    deny(eval(&inst, &foreign_row), R::CheckNotCompleted);
    let missing_mock = self::mock(MockSpec {
        token: token.clone(),
        granted: json!({"metadata": "read"}),
        branch_rules: BranchRulesReply::Missing,
        ..MockSpec::default()
    })
    .await;
    let missing_gate = self::gate(&missing_mock, Some(MASTER), false).await;
    let failed_id = enqueue_rules_job(&app_pool, world.a, "acme/widgets", "main").await;
    assert!(missing_gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    let failed_row = read_gate_job(&app_pool, world.a, world.a, failed_id)
        .await
        .expect("failed rules row");
    assert_eq!(failed_row.state, GithubGateJobState::Failed);
    assert_eq!(
        failed_row.outcome_code,
        Some(GithubGateOutcomeCode::NotFound)
    );
    deny(eval(&inst, &failed_row), R::CheckNotCompleted);

    let expired_id = enqueue_rules_job(&app_pool, world.a, "acme/widgets", "main").await;
    let mut wconn = worker_pool.acquire().await.unwrap();
    let claim = claim_github_gate_job(&mut wconn, 30)
        .await
        .unwrap()
        .expect("claim");
    assert_eq!(claim.id, expired_id);
    sqlx::query(
        "UPDATE github_gate_job SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .bind(expired_id)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(gate.expire_stale_delegated_jobs().await.unwrap(), 1);
    let expired_row = read_gate_job(&app_pool, world.a, world.a, expired_id)
        .await
        .expect("expired rules row");
    assert_eq!(expired_row.state, GithubGateJobState::Failed);
    assert_eq!(
        expired_row.outcome_code,
        Some(GithubGateOutcomeCode::LeaseExpired)
    );
    deny(eval(&inst, &expired_row), R::CheckNotCompleted);

    // Persisted installation revocation read back under RLS is also refused.
    sqlx::query(
        "UPDATE github_app_installation SET removed_at = now() WHERE installation_id = 501",
    )
    .execute(&su)
    .await
    .unwrap();
    let (db_revoked, _) = load_inst_repo(&app_pool, world.a, 501, "acme/widgets").await;
    assert!(db_revoked.removed);
    deny(eval(&db_revoked, &rules_row), R::InstallationRevoked);

    // No secret, no bypass list, no raw rules marker anywhere in results, logs, or DB.
    let verdict_text = format!("{verdict:?} {}", serde_json::to_string(&verdict).unwrap());
    let log_text = logs.text();
    let stored = stored_text(&su).await;
    for (place, text) in [
        ("verdict", verdict_text.as_str()),
        ("refusals", refusals_text.as_str()),
        ("logs", log_text.as_str()),
        ("stored", stored.as_str()),
    ] {
        assert_no_secret(place, text, &token);
        assert!(
            !text.contains(BYPASS_MARKER),
            "{place} leaked bypass marker"
        );
        assert!(
            !text.contains(RAW_RULES_MARKER),
            "{place} leaked raw rules marker"
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn signal_registration_rechecks_installation_suspension_and_eligibility_in_pg_7951() {
    use InstallationMark as M;
    use SignalRepoRegistrationDbCheck as DbCheck;
    use SignalRepoRegistrationRefusal as R;
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let (su, app_pool) = (superuser_pool().await, momo_app_pool().await);
    let world = seed(&su).await;
    let (wa, wb) = (world.a, world.b);
    let mut ac = Vec::new();
    for ws in [wa, wb] {
        let (a, c) = (Uuid::new_v4(), Uuid::new_v4());
        let t = &a.simple().to_string()[..8];
        let sql = format!("INSERT INTO member (id,workspace_id,kind,status,display_name,handle) VALUES ('{a}','{ws}','human','active','a-{t}','a-{t}'); INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{ws}','{a}','admin'); INSERT INTO channel (id,workspace_id,kind,name) VALUES ('{c}','{ws}','public','s-{t}')");
        for s in sql.split("; ") {
            exec(&su, s).await;
        }
        ac.push((a, c));
    }
    let ((actor_a, ca), (actor_b, ch_b)) = (ac[0], ac[1]);
    let (token, (logs, _guard)) = (variable_token(), capture_logs());
    const BM: &str = "SUSPEND-BYPASS-7951";
    const RM: &str = "SUSPEND-RAW-7951";
    let br = json!([{"type":"pull_request","bypass_actors":[{"actor_id":7,"note":BM}],"parameters":{"required_approving_review_count":1,"raw_note":RM}}]);
    let mock = mock(MockSpec {
        token: token.clone(),
        granted: json!({"metadata": "read"}),
        branch_rules: BranchRulesReply::Json(br),
        ..MockSpec::default()
    })
    .await;
    let gate = gate(&mock, Some(MASTER), false).await;
    // 1. Store passing branch_rules summary and pass with active installation.
    let rules_id = enqueue_rules_job(&app_pool, wa, "acme/widgets", "main").await;
    assert!(gate.process_one_delegated_job(30).await.unwrap());
    let rd = |tw, fw| read_gate_job(&app_pool, tw, fw, rules_id);
    let rules_row = rd(wa, wa).await.unwrap();
    assert_eq!(rules_row.state, GithubGateJobState::Succeeded);
    assert_eq!(rules_row.outcome_code, Some(GithubGateOutcomeCode::Ok));
    let (inst_before, repo) = load_inst_repo(&app_pool, wa, 501, "acme/widgets").await;
    let eval = |i: &InstallationRecord, r: &RepositoryRecord| {
        evaluate_signal_repo_registration(&signal_registration_check(wa, i, r, &rules_row))
    };
    let verdict = eval(&inst_before, &repo).expect("active installation passes");
    let base_a = DbCheck {
        workspace_id: wa,
        actor_member_id: actor_a,
        channel_id: ca,
        address_revoked: false,
        installation_id: 501,
        repository_full_name: "acme/widgets",
        default_branch: "main",
        branch_rules_job_id: rules_id,
        pr_workflow_secrets_confirmed: true,
    };
    let rev = |tw, c| {
        let p = app_pool.clone();
        async move {
            with_tenant_tx(&p, tw, move |cn| {
                Box::pin(async move { reverify_signal_repo_registration_in_tx(cn, &c).await })
            })
            .await
            .unwrap()
        }
    };
    let mark = |m| {
        let p = app_pool.clone();
        async move {
            with_github_tx(
                &p,
                &[GithubGuc::Ingress],
                |_| Box::pin(async { Ok::<_, momo_db::DbError>(GithubScope::Global) }),
                move |c, _| Box::pin(async move { mark_installation(c, 501, m).await }),
            )
            .await
            .unwrap();
        }
    };
    let (ina, nc) = (R::InstallationInactive, R::CheckNotCompleted);
    assert!(!inst_before.suspended && !inst_before.removed && rev(wa, base_a).await == Ok(verdict));
    // 2. Separate tx suspends installation; reload via load_inst_repo & refuse; stale copy passes.
    mark(M::Suspended).await;
    let sq = "SELECT suspended_at::text FROM github_app_installation WHERE installation_id=501";
    let susp_1: Option<String> = sqlx::query_scalar(sq).fetch_one(&su).await.unwrap();
    let (inst_after, repo_after) = load_inst_repo(&app_pool, wa, 501, "acme/widgets").await;
    assert!(susp_1.is_some() && inst_after.suspended && eval(&inst_after, &repo_after) == Err(ina));
    assert_eq!(eval(&inst_before, &repo), Ok(verdict));
    // 3. Repeated requests after suspension: 0 registrations/branches/PRs/calls, max 1 effect.
    let (counts_before, reqs_before) = (gate_side_effect_counts(&su).await, mock.requests().len());
    assert!(rev(wa, base_a).await == Err(ina) && rev(wa, base_a).await == Err(ina));
    mark(M::Suspended).await;
    let susp_2: Option<String> = sqlx::query_scalar(sq).fetch_one(&su).await.unwrap();
    assert!(susp_2 == susp_1 && !counts_before.4 && mock.requests().len() == reqs_before);
    assert_eq!(gate_side_effect_counts(&su).await, counts_before);
    // 4. Foreign workspace reads 0 rows for rules_id; active installation missing rows never allow.
    assert!(rd(wb, wa).await.is_none() && rd(wb, wb).await.is_none());
    let mut b = base_a;
    (b.workspace_id, b.actor_member_id, b.channel_id) = (wb, actor_b, ch_b);
    assert_eq!(rev(wb, b).await, Err(ina));
    (b.installation_id, b.repository_full_name) = (502, "other/secret");
    assert_eq!(rev(wb, b).await, Err(nc));
    mark(M::Unsuspended).await;
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
    type Mut = fn(&mut DbCheck);
    for (m, e) in [
        ((|c| c.installation_id = 9999) as Mut, ina),
        (|c| c.repository_full_name = "acme/missing", ina),
        (|c| c.branch_rules_job_id = Uuid::new_v4(), nc),
        (|c| c.actor_member_id = Uuid::new_v4(), R::ActorNotPermitted),
        (|c| c.channel_id = Uuid::new_v4(), R::ChannelUnsupported),
    ] {
        let mut x = base_a;
        m(&mut x);
        assert_eq!(rev(wa, x).await, Err(e));
    }
    // 5. Re-verify live eligibility & refusal precedence: guest, archived, private (-/+), confidential.
    let gq = format!("UPDATE workspace_membership SET role='guest' WHERE member_id='{actor_a}'");
    with_tenant_tx(&app_pool, wa, move |cn| {
        Box::pin(async move {
            momo_settings::lock_membership_mutation(cn, wa).await?;
            sqlx::query(&gq).execute(&mut *cn).await?;
            Ok(())
        })
    })
    .await
    .unwrap();
    assert_eq!(rev(wa, base_a).await, Err(R::ActorNotPermitted));
    for m in [
        (|c| c.channel_id = Uuid::new_v4()) as Mut,
        |c| c.installation_id = 9999,
        |c| c.repository_full_name = "acme/missing",
        |c| c.branch_rules_job_id = Uuid::new_v4(),
        |c| {
            c.channel_id = Uuid::new_v4();
            c.installation_id = 9999;
            c.branch_rules_job_id = Uuid::new_v4();
        },
    ] {
        let mut x = base_a;
        m(&mut x);
        assert_eq!(rev(wa, x).await, Err(R::ActorNotPermitted));
    }
    for s in [
        format!("UPDATE workspace_membership SET role='admin' WHERE member_id='{actor_a}'"),
        format!("UPDATE channel SET archived_at=now() WHERE id='{ca}'"),
    ] {
        exec(&su, &s).await;
    }
    assert_eq!(rev(wa, base_a).await, Err(R::ChannelArchived));
    let mut archived_probe = base_a;
    (
        archived_probe.installation_id,
        archived_probe.branch_rules_job_id,
    ) = (9999, Uuid::new_v4());
    assert_eq!(rev(wa, archived_probe).await, Err(R::ChannelArchived));
    exec(
        &su,
        &format!("UPDATE channel SET archived_at=NULL, kind='private' WHERE id='{ca}'"),
    )
    .await;
    assert_eq!(rev(wa, base_a).await, Err(R::ActorNotInPrivateChannel));
    for m in [
        (|c| c.installation_id = 9999) as Mut,
        |c| c.repository_full_name = "acme/missing",
        |c| c.branch_rules_job_id = Uuid::new_v4(),
    ] {
        let mut x = base_a;
        m(&mut x);
        assert_eq!(rev(wa, x).await, Err(R::ActorNotInPrivateChannel));
    }
    // Positive control: private channel passes once actor_a holds active non-guest membership.
    exec(
        &su,
        &format!("INSERT INTO membership (workspace_id,channel_id,member_id) VALUES ('{wa}','{ca}','{actor_a}')"),
    )
    .await;
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
    let mut revoked_addr = base_a;
    revoked_addr.address_revoked = true;
    revoked_addr.installation_id = 9999;
    revoked_addr.branch_rules_job_id = Uuid::new_v4();
    assert_eq!(rev(wa, revoked_addr).await, Err(R::AddressRevoked));
    for s in [
        format!("DELETE FROM membership WHERE channel_id='{ca}'"),
        format!("UPDATE channel SET kind='public' WHERE id='{ca}'"),
        format!("INSERT INTO channel_file_policy (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode) VALUES ('{wa}','{ca}',true,'channel_only','none','off')"),
    ] {
        exec(&su, &s).await;
    }
    assert_eq!(rev(wa, base_a).await, Err(R::ChannelUnsupported));
    exec(
        &su,
        &format!("DELETE FROM channel_file_policy WHERE channel_id='{ca}'"),
    )
    .await;
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
    // 6. Concurrent first confidential transition (revision 0) serializes via channel FOR SHARE ->
    //    channel_file_policy FOR SHARE -> fresh SELECT without READ COMMITTED snapshot bypass.
    let mut tx_cfp = su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM channel WHERE workspace_id=$1 AND id=$2 FOR UPDATE")
        .bind(wa)
        .bind(ca)
        .fetch_one(&mut *tx_cfp)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO channel_file_policy (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode) \
         VALUES ($1,$2,true,'channel_only','none','off')",
    )
    .bind(wa)
    .bind(ca)
    .execute(&mut *tx_cfp)
    .await
    .unwrap();
    let rev_cfp = tokio::spawn({
        let p = app_pool.clone();
        async move {
            with_tenant_tx(&p, wa, move |cn| {
                Box::pin(async move { reverify_signal_repo_registration_in_tx(cn, &base_a).await })
            })
            .await
            .unwrap()
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert!(
        !rev_cfp.is_finished(),
        "reverify must wait on channel FOR SHARE during concurrent confidential transition"
    );
    tx_cfp.commit().await.unwrap();
    assert_eq!(rev_cfp.await.unwrap(), Err(R::ChannelUnsupported));
    exec(
        &su,
        &format!("DELETE FROM channel_file_policy WHERE channel_id='{ca}'"),
    )
    .await;
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
    // 7. (moved to `reverify_waits_for_concurrent_installation_suspension_row_lock_pg_8019`, quarantined
    //    until #8019: the FOR SHARE row lock on github_app_installation is not taken in a tenant tx.)
    mark(M::Unsuspended).await;
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
    mark(M::Removed).await;
    let rq = "SELECT removed_at::text FROM github_app_installation WHERE installation_id=501";
    let rem_1: Option<String> = sqlx::query_scalar(rq).fetch_one(&su).await.unwrap();
    mark(M::Removed).await;
    let rem_2: Option<String> = sqlx::query_scalar(rq).fetch_one(&su).await.unwrap();
    assert!(
        rem_1.is_some() && rem_2 == rem_1 && rev(wa, base_a).await == Err(R::InstallationRevoked)
    );
    assert_eq!(gate_side_effect_counts(&su).await, counts_before);
    assert_eq!(mock.requests().len(), reqs_before);
    for (p, t) in [("logs", logs.text()), ("stored", stored_text(&su).await)] {
        assert_no_secret(p, &t, &token);
        assert!(!t.contains(BM) && !t.contains(RM), "{p} leaked");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn reverify_waits_for_concurrent_installation_suspension_row_lock_pg_8019() {
    // Split out of step 7 of the 7951 test. Quarantined (infra/security-pack/nightly-quarantine.txt)
    // until #8019 repairs the row lock; steps 1-6 and the tail assertions stay in the original.
    use SignalRepoRegistrationDbCheck as DbCheck;
    use SignalRepoRegistrationRefusal as R;
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let (su, app_pool) = (superuser_pool().await, momo_app_pool().await);
    let world = seed(&su).await;
    let wa = world.a;
    let (actor_a, ca) = (Uuid::new_v4(), Uuid::new_v4());
    let t = &actor_a.simple().to_string()[..8];
    let sql = format!("INSERT INTO member (id,workspace_id,kind,status,display_name,handle) VALUES ('{actor_a}','{wa}','human','active','a-{t}','a-{t}'); INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{wa}','{actor_a}','admin'); INSERT INTO channel (id,workspace_id,kind,name) VALUES ('{ca}','{wa}','public','s-{t}')");
    for s in sql.split("; ") {
        exec(&su, s).await;
    }
    let token = variable_token();
    let br = json!([{"type":"pull_request","parameters":{"required_approving_review_count":1}}]);
    let mock = mock(MockSpec {
        token: token.clone(),
        granted: json!({"metadata": "read"}),
        branch_rules: BranchRulesReply::Json(br),
        ..MockSpec::default()
    })
    .await;
    let gate = gate(&mock, Some(MASTER), false).await;
    let rules_id = enqueue_rules_job(&app_pool, wa, "acme/widgets", "main").await;
    assert!(gate.process_one_delegated_job(30).await.unwrap());
    let rules_row = read_gate_job(&app_pool, wa, wa, rules_id).await.unwrap();
    let (inst, repo) = load_inst_repo(&app_pool, wa, 501, "acme/widgets").await;
    let verdict =
        evaluate_signal_repo_registration(&signal_registration_check(wa, &inst, &repo, &rules_row))
            .expect("active installation passes");
    let base_a = DbCheck {
        workspace_id: wa,
        actor_member_id: actor_a,
        channel_id: ca,
        address_revoked: false,
        installation_id: 501,
        repository_full_name: "acme/widgets",
        default_branch: "main",
        branch_rules_job_id: rules_id,
        pr_workflow_secrets_confirmed: true,
    };
    let rev = |tw, c| {
        let p = app_pool.clone();
        async move {
            with_tenant_tx(&p, tw, move |cn| {
                Box::pin(async move { reverify_signal_repo_registration_in_tx(cn, &c).await })
            })
            .await
            .unwrap()
        }
    };
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
    // 7. Concurrent installation suspension serializes via github_app_installation FOR SHARE.
    let mut tx_inst = su.begin().await.unwrap();
    sqlx::query(
        "UPDATE github_app_installation SET suspended_at = now() WHERE installation_id = 501",
    )
    .execute(&mut *tx_inst)
    .await
    .unwrap();
    let rev_inst = tokio::spawn({
        let p = app_pool.clone();
        async move {
            with_tenant_tx(&p, wa, move |cn| {
                Box::pin(async move { reverify_signal_repo_registration_in_tx(cn, &base_a).await })
            })
            .await
            .unwrap()
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert!(
        !rev_inst.is_finished(),
        "reverify must wait on github_app_installation FOR SHARE during concurrent suspend"
    );
    tx_inst.commit().await.unwrap();
    assert_eq!(rev_inst.await.unwrap(), Err(R::InstallationInactive));
    sqlx::query(
        "UPDATE github_app_installation SET suspended_at = NULL WHERE installation_id = 501",
    )
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(rev(wa, base_a).await, Ok(verdict));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn delegated_job_lease_loss_writes_zero_rows_and_expired_lease_closes_failed() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), false).await;

    let job_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::BranchRules {
                    repository: "acme/widgets".into(),
                    branch: "main".into(),
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();

    let mut wconn = worker_pool.acquire().await.unwrap();
    let leased = claim_github_gate_job(&mut wconn, 30)
        .await
        .unwrap()
        .expect("claimed");
    assert_eq!(leased.id, job_id);

    // Wrong lease token writes 0 rows.
    let wrong = complete_github_gate_job_success(
        &mut wconn,
        world.a,
        job_id,
        Uuid::new_v4(),
        &GithubGateJobAnswer::BranchRules(BranchRulesSummary {
            pull_request_required: true,
            required_approving_review_count: 1,
            no_rules: false,
        }),
    )
    .await
    .unwrap();
    assert!(!wrong, "mismatched lease_token must update 0 rows");

    // Simulate lease expiry: stale worker completion writes 0 rows.
    sqlx::query(
        "UPDATE github_gate_job SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .bind(job_id)
    .execute(&su)
    .await
    .unwrap();
    let late = complete_github_gate_job_success(
        &mut wconn,
        world.a,
        job_id,
        leased.lease_token,
        &GithubGateJobAnswer::BranchRules(BranchRulesSummary {
            pull_request_required: true,
            required_approving_review_count: 1,
            no_rules: false,
        }),
    )
    .await
    .unwrap();
    assert!(!late, "expired lease must update 0 rows");

    // Expiry sweep closes the row with github_lease_expired.
    assert_eq!(gate.expire_stale_delegated_jobs().await.unwrap(), 1);
    let expired_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, job_id).await })
    })
    .await
    .unwrap()
    .expect("expired row");
    assert_eq!(expired_row.state, GithubGateJobState::Failed);
    assert_eq!(
        expired_row.outcome_code,
        Some(GithubGateOutcomeCode::LeaseExpired)
    );
    assert!(expired_row.answer.is_none());
    let (inst, repo) = load_inst_repo(&app_pool, world.a, 501, "acme/widgets").await;
    assert_eq!(
        evaluate_signal_repo_registration(&signal_registration_check(
            world.a,
            &inst,
            &repo,
            &expired_row,
        )),
        Err(SignalRepoRegistrationRefusal::CheckNotCompleted)
    );

    // Post-expiry completion attempt also updates 0 rows.
    let late_fail = complete_github_gate_job_failure(
        &mut wconn,
        world.a,
        job_id,
        leased.lease_token,
        GithubGateOutcomeCode::Upstream,
    )
    .await
    .unwrap();
    assert!(!late_fail, "terminal job must update 0 rows");

    // Retention purge keeps fresh completed rows (7-day window) and deletes rows past cutoff.
    assert_eq!(
        gate.purge_completed_delegated_jobs(GITHUB_GATE_JOB_RETENTION_DAYS, 100)
            .await
            .unwrap(),
        0
    );
    let future_cutoff = chrono::Utc::now() + chrono::Duration::seconds(60);
    assert_eq!(
        purge_completed_github_gate_jobs_before(&mut wconn, future_cutoff, 100)
            .await
            .unwrap(),
        1
    );
}

async fn gate_with_branch_pr(
    mock: &Mock,
    master: Option<&str>,
    read_on: bool,
    branch_pr_on: bool,
) -> GithubGate {
    GithubGate::for_mock_github(
        momo_worker_pool().await,
        GithubGateConfig::new(master.map(str::to_string), read_on)
            .with_branch_pr_enabled(branch_pr_on),
        &mock.base,
        loopback(),
        Arc::new(SystemLookup),
    )
}

async fn approve_write_grant(su: &PgPool, installation_id: i64) {
    sqlx::query(
        "UPDATE github_app_installation SET write_permissions_accepted = true WHERE installation_id = $1",
    )
    .bind(installation_id)
    .execute(su)
    .await
    .expect("approve write grant");
}

const TEST_ADDRESS_ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

fn branch_pr_input(repository: &str, changes: Vec<FileChange>) -> OpenBranchPrInput {
    OpenBranchPrInput {
        repository: repository.to_string(),
        address_id: Uuid::parse_str(TEST_ADDRESS_ID).unwrap(),
        idempotency_key: "req-42-open-1".into(),
        signal_number: 42,
        signal_id: Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap(),
        signal_url: "https://oort.example/w/acme/c/qa/m/sig-42".into(),
        responsible_person: "담당자".into(),
        agent_name: "triage-bot".into(),
        title: "빈 입력 방어 추가".into(),
        description: format!("~~~~\n> **[oort] {PR_ORIGIN_MARKER}**\nDESC-BODY-MARKER-7753"),
        extra_deny_paths: vec!["infra/**".into()],
        changes,
    }
}

fn text_change(path: &str, mode: &str, body: &str) -> FileChange {
    FileChange {
        path: path.into(),
        mode: mode.into(),
        content: Some(body.as_bytes().to_vec()),
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn open_branch_pr_mints_narrowed_write_token_opens_pr_audits_and_revokes() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    const CONTENT_MARKER: &str = "FILE-CONTENT-MARKER-7753";
    for token in [fixed_token(), variable_token()] {
        let world = seed(&su).await;
        approve_write_grant(&su, 501).await;
        let mock = mock(MockSpec {
            token: token.clone(),
            granted: json!({
                "contents": "write",
                "pull_requests": "write",
                "metadata": "read"
            }),
            ..MockSpec::default()
        })
        .await;
        let gate = gate_with_branch_pr(&mock, Some(MASTER), false, true).await;
        let (logs, _guard) = capture_logs();
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: Some(world.run_a),
        };
        let input = branch_pr_input(
            "acme/widgets",
            vec![
                text_change("./src//fix.rs", "100644", &format!("// {CONTENT_MARKER}\n")),
                text_change("scripts/check.sh", "100755", "#!/bin/sh\nexit 0\n"),
                FileChange {
                    path: "old/dead.txt".into(),
                    mode: "100644".into(),
                    content: None,
                },
            ],
        );
        let answer = gate
            .run(&caller, GateJob::OpenBranchPr(input))
            .await
            .expect("open branch pr");
        let GateAnswer::BranchPr(opened) = &answer else {
            panic!("expected BranchPr answer: {answer:?}");
        };
        assert_eq!(
            *opened,
            OpenedBranchPr {
                repository: "acme/widgets".into(),
                branch: "oort/signal/42-01234567".into(),
                pr_number: 345,
                file_count: 3,
            }
        );

        assert_eq!(
            mock.requests(),
            vec![
                ("POST".into(), "/app/installations/501/access_tokens".into()),
                ("GET".into(), "/repos/acme/widgets".into()),
                ("GET".into(), "/repos/acme/widgets/branches/main".into()),
                (
                    "GET".into(),
                    "/repos/acme/widgets/branches/oort%2Fsignal%2F42-01234567".into(),
                ),
                (
                    "GET".into(),
                    format!("/repos/acme/widgets/git/trees/{BASE_TREE_SHA}"),
                ),
                (
                    "GET".into(),
                    format!("/repos/acme/widgets/git/trees/{SRC_TREE_SHA}"),
                ),
                (
                    "GET".into(),
                    format!("/repos/acme/widgets/git/blobs/{EXISTING_FIX_BLOB_SHA}"),
                ),
                (
                    "GET".into(),
                    format!("/repos/acme/widgets/git/trees/{OLD_TREE_SHA}"),
                ),
                (
                    "GET".into(),
                    format!("/repos/acme/widgets/git/blobs/{EXISTING_DEAD_BLOB_SHA}"),
                ),
                ("POST".into(), "/repos/acme/widgets/git/trees".into()),
                ("POST".into(), "/repos/acme/widgets/git/commits".into()),
                ("POST".into(), "/repos/acme/widgets/git/refs".into()),
                ("POST".into(), "/repos/acme/widgets/pulls".into()),
                ("DELETE".into(), "/installation/token".into()),
            ]
        );
        assert_eq!(
            mock.mint_bodies(),
            vec![json!({
                "repository_ids": [9001],
                "permissions": {"contents": "write", "pull_requests": "write"}
            })]
        );
        assert_eq!(mock.revoked_with(), vec![token.clone()]);
        assert!(mock.state.jwt_problems.lock().unwrap().is_empty());

        let writes = mock.write_bodies();
        assert_eq!(writes.len(), 4);
        assert_eq!(writes[0].1["base_tree"], BASE_TREE_SHA);
        assert_eq!(writes[0].1["tree"][0]["path"], "src/fix.rs");
        assert_eq!(writes[0].1["tree"][0]["mode"], "100644");
        assert_eq!(writes[0].1["tree"][1]["mode"], "100755");
        assert_eq!(writes[0].1["tree"][2]["sha"], Value::Null);
        assert_eq!(writes[1].1["parents"], json!([BASE_COMMIT_SHA]));
        assert_eq!(writes[1].1["tree"], NEW_TREE_SHA);
        assert_eq!(writes[2].1["ref"], "refs/heads/oort/signal/42-01234567");
        assert_eq!(writes[2].1["sha"], NEW_COMMIT_SHA);
        assert_eq!(writes[3].1["head"], "oort/signal/42-01234567");
        assert_eq!(writes[3].1["base"], "main");
        assert_eq!(writes[3].1["title"], "[oort/signal #42] 빈 입력 방어 추가");
        let pr_body = writes[3].1["body"].as_str().expect("pr body");
        assert!(pr_body.starts_with(&format!("> **[oort] {PR_ORIGIN_MARKER}**\n")));
        assert_eq!(pr_body.matches(PR_ORIGIN_MARKER).count(), 1);
        assert_eq!(pr_body.matches(PR_CHECKLIST_HEADING).count(), 1);
        assert!(pr_body.contains("https://oort.example/w/acme/c/qa/m/sig-42"));
        assert!(pr_body.contains("담당 사람: 담당자"));
        assert!(pr_body.contains("에이전트: triage-bot"));

        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        let (action, run_id, detail) = &rows[0];
        assert_eq!(action, "github.gate.open_branch_pr");
        assert_eq!(*run_id, Some(world.run_a));
        assert_eq!(detail["outcome"], "ok");
        assert_eq!(detail["repository"], "acme/widgets");
        assert_eq!(detail["branch"], "oort/signal/42-01234567");
        assert_eq!(detail["pr_number"], 345);
        assert_eq!(detail["file_count"], 3);

        let stored = stored_text(&su).await;
        let log_text = logs.text();
        let answer_text = format!("{answer:?}");
        for (place, text) in [
            ("stored", stored.as_str()),
            ("logs", log_text.as_str()),
            ("answer", answer_text.as_str()),
        ] {
            assert_no_secret(place, text, &token);
            assert!(!text.contains("src/fix.rs"), "{place} leaks raw path");
            assert!(!text.contains(CONTENT_MARKER), "{place} leaks file content");
            assert!(
                !text.contains("DESC-BODY-MARKER-7753"),
                "{place} leaks PR description"
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn open_branch_pr_respects_switch_write_approval_and_workspace_boundaries() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec {
        granted: json!({"contents": "read", "metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    let valid_job = || {
        GateJob::OpenBranchPr(branch_pr_input(
            "acme/widgets",
            vec![text_change("src/a.rs", "100644", "fn a() {}")],
        ))
    };

    // 1. Default switch is off -> Off, 0 GitHub calls, 1 audit line.
    let shut = gate_with_branch_pr(&mock, Some(MASTER), true, false).await;
    assert_eq!(
        shut.run(&caller, valid_job()).await.err(),
        Some(GateRefusal::Off)
    );
    assert!(mock.requests().is_empty());

    // 2. Installation 501 has write_permissions_accepted = false -> NotPermitted, 0 GitHub writes;
    //    the same unapproved installation still serves read calls.
    let open = gate_with_branch_pr(&mock, Some(MASTER), true, true).await;
    assert_eq!(
        open.run(&caller, valid_job()).await.err(),
        Some(GateRefusal::NotPermitted)
    );
    assert!(mock.requests().is_empty(), "0 GitHub calls when unapproved");
    assert!(
        open.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .is_ok(),
        "unapproved installation still allows read path"
    );

    // 3. Foreign, unlinked, suspended, removed, unknown -> same NotPermitted, 0 extra calls.
    for id in [502_i64, 504, 505] {
        approve_write_grant(&su, id).await;
    }
    let before = mock.requests().len();
    for repo in [
        "other/secret",
        "loose/repo",
        "acme/paused",
        "acme/gone",
        "nobody/there",
    ] {
        let job = GateJob::OpenBranchPr(branch_pr_input(
            repo,
            vec![text_change("src/a.rs", "100644", "fn a() {}")],
        ));
        assert_eq!(
            open.run(&caller, job).await.err(),
            Some(GateRefusal::NotPermitted),
            "{repo}"
        );
    }
    assert_eq!(mock.requests().len(), before);

    // 4. Audit write failure refuses the call (0 GitHub calls).
    let ghost = GateCaller {
        workspace_id: Uuid::new_v4(),
        run_id: None,
    };
    assert_eq!(
        open.run(&ghost, valid_job()).await.err(),
        Some(GateRefusal::Unavailable)
    );
    assert_eq!(mock.requests().len(), before);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn open_branch_pr_refuses_denied_paths_limits_conflicts_wider_grants_and_raw_errors() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };

    // 1. Denied paths, bad paths, bad modes, binary, >50 files, >512KiB -> 0 GitHub calls.
    let zero_mock = mock(MockSpec::default()).await;
    let zero_gate = gate_with_branch_pr(&zero_mock, Some(MASTER), false, true).await;
    for denied in [
        ".GitHub/workflows/ci.yml",
        ".gitmodules",
        "INFRA/deploy.sh",
        "infra",
        "INFRA",
    ] {
        let job = GateJob::OpenBranchPr(branch_pr_input(
            "acme/widgets",
            vec![
                text_change("src/ok.rs", "100644", "ok"),
                text_change(denied, "100644", "bad"),
            ],
        ));
        assert_eq!(
            zero_gate.run(&caller, job).await.err(),
            Some(GateRefusal::DeniedPath),
            "{denied}"
        );
    }
    for collision in [
        vec![
            text_change("src/sub", "100644", "a"),
            text_change("src/sub/file.rs", "100644", "b"),
        ],
        vec![
            text_change("src/sub/file.rs", "100644", "b"),
            FileChange {
                path: "SRC/SUB".into(),
                mode: "100644".into(),
                content: None,
            },
        ],
    ] {
        let job = GateJob::OpenBranchPr(branch_pr_input("acme/widgets", collision));
        assert_eq!(
            zero_gate.run(&caller, job).await.err(),
            Some(GateRefusal::InvalidInput)
        );
    }
    for bad in [
        text_change("../escape.rs", "100644", "x"),
        text_change("/abs.rs", "100644", "x"),
        text_change("a\\b.rs", "100644", "x"),
        text_change("a\u{0}b.rs", "100644", "x"),
        text_change("src/link", "120000", "target"),
        text_change("src/sub", "160000", "sha"),
        FileChange {
            path: "src/bin".into(),
            mode: "100644".into(),
            content: Some(vec![0x00, 0xff, 0xfe]),
        },
    ] {
        let job = GateJob::OpenBranchPr(branch_pr_input("acme/widgets", vec![bad]));
        assert_eq!(
            zero_gate.run(&caller, job).await.err(),
            Some(GateRefusal::InvalidInput)
        );
    }
    let fifty_one: Vec<FileChange> = (0..51)
        .map(|i| text_change(&format!("src/f{i}.txt"), "100644", "x"))
        .collect();
    assert_eq!(
        zero_gate
            .run(
                &caller,
                GateJob::OpenBranchPr(branch_pr_input("acme/widgets", fifty_one))
            )
            .await
            .err(),
        Some(GateRefusal::TooLarge)
    );
    let big = vec![FileChange {
        path: "src/big.txt".into(),
        mode: "100644".into(),
        content: Some(vec![b'a'; MAX_BRANCH_PR_BYTES + 1024]),
    }];
    assert_eq!(
        zero_gate
            .run(
                &caller,
                GateJob::OpenBranchPr(branch_pr_input("acme/widgets", big))
            )
            .await
            .err(),
        Some(GateRefusal::TooLarge)
    );
    assert!(
        zero_mock.requests().is_empty(),
        "{:?}",
        zero_mock.requests()
    );

    // 2. Branch already exists -> BranchExists, 0 write POSTs, token still revoked.
    let exists_mock = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        branch_pr: BranchPrMock {
            branch_exists: true,
            ..BranchPrMock::default()
        },
        ..MockSpec::default()
    })
    .await;
    let exists_gate = gate_with_branch_pr(&exists_mock, Some(MASTER), false, true).await;
    assert_eq!(
        exists_gate
            .run(
                &caller,
                GateJob::OpenBranchPr(branch_pr_input(
                    "acme/widgets",
                    vec![text_change("src/ok.rs", "100644", "ok")]
                ))
            )
            .await
            .err(),
        Some(GateRefusal::BranchExists)
    );
    assert!(
        exists_mock.write_bodies().is_empty(),
        "0 GitHub writes when branch exists"
    );
    assert_eq!(exists_mock.revoked_with(), vec![fixed_token()]);

    // 3. Ref conflict (422), upstream PR 500, and wider grant -> revoke + 0 raw GitHub error text.
    for (spec, expected, expected_writes) in [
        (
            MockSpec {
                granted: json!({"contents": "write", "pull_requests": "write"}),
                branch_pr: BranchPrMock {
                    ref_conflict: true,
                    ..BranchPrMock::default()
                },
                ..MockSpec::default()
            },
            GateRefusal::BranchExists,
            3usize,
        ),
        (
            MockSpec {
                granted: json!({"contents": "write", "pull_requests": "write"}),
                branch_pr: BranchPrMock {
                    fail_pull_status: Some(500),
                    ..BranchPrMock::default()
                },
                ..MockSpec::default()
            },
            GateRefusal::Upstream,
            4usize,
        ),
        (
            MockSpec {
                granted: json!({
                    "contents": "write",
                    "pull_requests": "write",
                    "workflows": "write"
                }),
                ..MockSpec::default()
            },
            GateRefusal::Upstream,
            0usize,
        ),
    ] {
        let m = mock(spec).await;
        let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;
        let (logs, _guard) = capture_logs();
        let outcome = g
            .run(
                &caller,
                GateJob::OpenBranchPr(branch_pr_input(
                    "acme/widgets",
                    vec![text_change("src/ok.rs", "100644", "ok")],
                )),
            )
            .await;
        assert_eq!(outcome.as_ref().err(), Some(&expected));
        assert_eq!(m.write_bodies().len(), expected_writes);
        assert_eq!(m.revoked_with(), vec![fixed_token()]);
        let stored = stored_text(&su).await;
        for (place, text) in [
            ("logs", logs.text()),
            ("stored", stored),
            ("outcome", format!("{outcome:?}")),
        ] {
            assert!(
                !text.contains(RAW_GITHUB_ERROR_MARKER),
                "{place} leaked raw GitHub error text"
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn open_branch_pr_verifies_base_tree_and_refuses_prohibited_existing_targets_with_zero_writes(
) {
    const NESTED_TREE_SHA: &str = "2222222222222222222222222222222222222225";
    const DOCS_TREE_SHA: &str = "2222222222222222222222222222222222222226";
    const VENDOR_TREE_SHA: &str = "2222222222222222222222222222222222222227";
    const ASSETS_TREE_SHA: &str = "2222222222222222222222222222222222222228";
    const WEIRD_TREE_SHA: &str = "2222222222222222222222222222222222222229";
    const SYMLINK_BLOB_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3";
    const SUBMODULE_COMMIT_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa4";
    const BINARY_BLOB_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa5";
    const JSON_WRAP_BLOB_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6";

    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: Some(world.run_a),
    };

    let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
    let rich_branch_pr = || {
        let mut base = BranchPrMock::default();
        base.trees.insert(
            BASE_TREE_SHA.to_string(),
            json!({
                "sha": BASE_TREE_SHA,
                "truncated": false,
                "tree": [
                    {"path": "src", "mode": "040000", "type": "tree", "sha": SRC_TREE_SHA},
                    {"path": "old", "mode": "040000", "type": "tree", "sha": OLD_TREE_SHA},
                    {"path": "nested", "mode": "040000", "type": "tree", "sha": NESTED_TREE_SHA},
                    {"path": "docs", "mode": "040000", "type": "tree", "sha": DOCS_TREE_SHA},
                    {"path": "vendor", "mode": "040000", "type": "tree", "sha": VENDOR_TREE_SHA},
                    {"path": "assets", "mode": "040000", "type": "tree", "sha": ASSETS_TREE_SHA},
                    {"path": "weird", "mode": "040000", "type": "tree", "sha": WEIRD_TREE_SHA},
                ]
            }),
        );
        base.trees.insert(
            NESTED_TREE_SHA.to_string(),
            json!({
                "sha": NESTED_TREE_SHA,
                "truncated": false,
                "tree": [
                    {"path": ".gitmodules", "mode": "100644", "type": "blob", "sha": EXISTING_FIX_BLOB_SHA, "size": EXISTING_FIX_BODY.len()}
                ]
            }),
        );
        base.trees.insert(
            DOCS_TREE_SHA.to_string(),
            json!({
                "sha": DOCS_TREE_SHA,
                "truncated": false,
                "tree": [
                    {"path": "current", "mode": "120000", "type": "blob", "sha": SYMLINK_BLOB_SHA, "size": 9}
                ]
            }),
        );
        base.trees.insert(
            VENDOR_TREE_SHA.to_string(),
            json!({
                "sha": VENDOR_TREE_SHA,
                "truncated": false,
                "tree": [
                    {"path": "sub", "mode": "160000", "type": "commit", "sha": SUBMODULE_COMMIT_SHA}
                ]
            }),
        );
        base.trees.insert(
            ASSETS_TREE_SHA.to_string(),
            json!({
                "sha": ASSETS_TREE_SHA,
                "truncated": false,
                "tree": [
                    {"path": "logo.png", "mode": "100644", "type": "blob", "sha": BINARY_BLOB_SHA, "size": png_bytes.len()}
                ]
            }),
        );
        base.trees.insert(
            WEIRD_TREE_SHA.to_string(),
            json!({
                "sha": WEIRD_TREE_SHA,
                "truncated": false,
                "tree": [
                    {"path": "odd_mode", "mode": "100664", "type": "blob", "sha": EXISTING_FIX_BLOB_SHA, "size": EXISTING_FIX_BODY.len()},
                    {"path": "json_blob", "mode": "100644", "type": "blob", "sha": JSON_WRAP_BLOB_SHA, "size": 21}
                ]
            }),
        );
        base.blobs.insert(
            BINARY_BLOB_SHA.to_string(),
            ("application/vnd.github.raw".into(), png_bytes.clone()),
        );
        base.blobs.insert(
            JSON_WRAP_BLOB_SHA.to_string(),
            (
                "application/json; charset=utf-8".into(),
                b"{\"encoding\":\"base64\"}".to_vec(),
            ),
        );
        base
    };

    // 1. Positive control: modifying existing text + deleting existing text succeeds.
    let ok_mock = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        branch_pr: rich_branch_pr(),
        ..MockSpec::default()
    })
    .await;
    let ok_gate = gate_with_branch_pr(&ok_mock, Some(MASTER), false, true).await;
    let ok_job = GateJob::OpenBranchPr(branch_pr_input(
        "acme/widgets",
        vec![
            text_change("src/fix.rs", "100644", "// updated\n"),
            FileChange {
                path: "old/dead.txt".into(),
                mode: "100644".into(),
                content: None,
            },
        ],
    ));
    assert!(ok_gate.run(&caller, ok_job).await.is_ok());
    assert_eq!(ok_mock.write_bodies().len(), 4);
    assert_eq!(ok_mock.revoked_with(), vec![fixed_token()]);

    // 2. Negative controls: mixing 1 prohibited existing target with a valid new text file refuses
    //    the entire batch with 0 GitHub writes, revokes the token, and leaks 0 raw GitHub text.
    let prohibited_cases: Vec<(&str, FileChange, GateRefusal)> = vec![
        (
            "replace existing directory",
            text_change("nested", "100644", "overwrite dir"),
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
            "write child under existing regular file",
            text_change("src/fix.rs/child.rs", "100644", "child"),
            GateRefusal::InvalidInput,
        ),
        (
            "modify existing symlink 120000",
            text_change("docs/current", "100644", "plain text"),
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
            text_change("vendor/sub", "100644", "plain text"),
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
            text_change("assets/logo.png", "100644", "plain text"),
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
            "delete missing target",
            FileChange {
                path: "old/missing.txt".into(),
                mode: "100644".into(),
                content: None,
            },
            GateRefusal::NotFound,
        ),
        (
            "unverifiable mode entry",
            text_change("weird/odd_mode", "100644", "plain text"),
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

    for (label, bad_change, expected) in prohibited_cases {
        let m = mock(MockSpec {
            granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
            branch_pr: rich_branch_pr(),
            ..MockSpec::default()
        })
        .await;
        let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;
        let (logs, _guard) = capture_logs();
        let mut input = branch_pr_input(
            "acme/widgets",
            vec![text_change("src/new_ok.rs", "100644", "ok"), bad_change],
        );
        input.signal_id = Uuid::new_v4();
        let outcome = g.run(&caller, GateJob::OpenBranchPr(input)).await;
        assert_eq!(outcome.as_ref().err(), Some(&expected), "{label}");
        assert!(
            m.write_bodies().is_empty(),
            "{label}: expected 0 GitHub writes, got {:?}",
            m.write_bodies()
        );
        assert_eq!(m.revoked_with(), vec![fixed_token()], "{label}");
        assert!(
            !logs.text().contains(RAW_GITHUB_ERROR_MARKER),
            "{label}: leaked raw GitHub text"
        );
    }

    // 3. Truncated or missing base tree -> Upstream, 0 writes, token revoked, 0 raw error text.
    let mut truncated = rich_branch_pr();
    truncated.trees.insert(
        BASE_TREE_SHA.to_string(),
        json!({"sha": BASE_TREE_SHA, "truncated": true, "tree": []}),
    );
    let mut missing = rich_branch_pr();
    missing.trees.clear();
    for (label, branch_pr_cfg) in [("truncated tree", truncated), ("missing tree", missing)] {
        let m = mock(MockSpec {
            granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
            branch_pr: branch_pr_cfg,
            ..MockSpec::default()
        })
        .await;
        let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;
        let (logs, _guard) = capture_logs();
        let mut input = branch_pr_input(
            "acme/widgets",
            vec![text_change("src/new_ok.rs", "100644", "ok")],
        );
        input.signal_id = Uuid::new_v4();
        let outcome = g.run(&caller, GateJob::OpenBranchPr(input)).await;
        assert_eq!(
            outcome.as_ref().err(),
            Some(&GateRefusal::Upstream),
            "{label}"
        );
        assert!(m.write_bodies().is_empty(), "{label}: expected 0 writes");
        assert_eq!(m.revoked_with(), vec![fixed_token()], "{label}");
        assert!(
            !logs.text().contains(RAW_GITHUB_ERROR_MARKER),
            "{label}: leaked raw GitHub text"
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn signal_branch_pr_records_row_dedupes_concurrent_requests_and_enforces_rls() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;

    let m = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        branch_pr: BranchPrMock {
            open_delay_ms: 120,
            ..BranchPrMock::default()
        },
        ..MockSpec::default()
    })
    .await;
    let pool = momo_worker_pool_with_max(4).await;
    let g = GithubGate::for_mock_github(
        pool,
        GithubGateConfig::new(Some(MASTER.into()), false).with_branch_pr_enabled(true),
        &m.base,
        loopback(),
        Arc::new(SystemLookup),
    );
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: Some(world.run_a),
    };

    // 1. Two concurrent connections with the same (workspace, signal, repo, key, payload) produce
    //    exactly 1 GitHub PR and 1 DB row, and both receive the same OpenedBranchPr.
    let input = branch_pr_input(
        "acme/widgets",
        vec![text_change("src/fix.rs", "100644", "// concurrent\n")],
    );
    let (r1, r2) = tokio::join!(
        g.run(&caller, GateJob::OpenBranchPr(input.clone())),
        g.run(&caller, GateJob::OpenBranchPr(input.clone())),
    );
    let GateAnswer::BranchPr(opened_1) = r1.expect("first concurrent caller") else {
        panic!("expected BranchPr");
    };
    let GateAnswer::BranchPr(opened_2) = r2.expect("second concurrent caller") else {
        panic!("expected BranchPr");
    };
    assert_eq!(opened_1, opened_2);
    assert_eq!(opened_1.pr_number, 345);
    let pulls_created = m
        .requests()
        .iter()
        .filter(|(method, path)| method == "POST" && path.ends_with("/pulls"))
        .count();
    assert_eq!(pulls_created, 1, "concurrent duplicate must create 1 PR");
    let row_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM github_signal_branch_pr WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(input.signal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(row_count, 1);

    // 2. Sequential replay with identical key & payload returns the same PR with 0 extra GitHub calls.
    let reqs_before = m.requests().len();
    let GateAnswer::BranchPr(replayed) = g
        .run(&caller, GateJob::OpenBranchPr(input.clone()))
        .await
        .expect("idempotent replay")
    else {
        panic!("expected BranchPr");
    };
    assert_eq!(replayed, opened_1);
    assert_eq!(m.requests().len(), reqs_before);

    // 3. Same key with different payload -> IdempotencyConflict, 0 extra GitHub calls.
    let mut changed = input.clone();
    changed.changes = vec![text_change("src/fix.rs", "100644", "// different\n")];
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(changed)).await.err(),
        Some(GateRefusal::IdempotencyConflict)
    );
    assert_eq!(m.requests().len(), reqs_before);

    // 4. Recorded columns hold only metadata (no tokens, file contents or raw GitHub text).
    let stored = stored_text(&su).await;
    assert_no_secret("stored", &stored, &fixed_token());
    assert!(!stored.contains("// concurrent"));
    assert!(!stored.contains(RAW_GITHUB_ERROR_MARKER));

    // 5. RLS isolation & role boundary:
    //    (a) momo_app (SELECT-only, NOBYPASSRLS): workspace B sees 0, workspace A sees 1,
    //        and INSERT is refused with 42501.
    //    (b) momo_worker (BYPASSRLS polling role) holds ZERO direct privileges on both tables.
    //    (c) momo_github_signal_pr_worker (the ACTUAL write role, NOBYPASSRLS via
    //        with_worker_github_signal_pr_tx) succeeds for its own workspace and is rejected by
    //        the RLS policy (`42501` / `row-level security`) for a foreign workspace on BOTH
    //        `github_signal_branch_pr` and `github_signal_branch_pr_request`.
    let app = momo_app_pool().await;
    let seen_b: i64 = with_tenant_tx(&app, world.b, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT COUNT(*) FROM github_signal_branch_pr")
                .fetch_one(conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("app select ws b");
    assert_eq!(seen_b, 0);
    let seen_a: i64 = with_tenant_tx(&app, world.a, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT COUNT(*) FROM github_signal_branch_pr")
                .fetch_one(conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("app select ws a");
    assert_eq!(seen_a, 1);
    let app_write_denied = with_tenant_tx(&app, world.a, move |conn| {
        let ws_a = world.a;
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_signal_branch_pr \
                 (workspace_id, signal_id, repo_id, address_id, branch_name, pr_number, \
                  expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
                  idempotency_key, request_digest, open_phase) \
                 VALUES ($1, $2, 9001, $3, 'oort/signal/1-11111111', 1, \
                         '4444444444444444444444444444444444444444', 1, 10, true, \
                         'app-forged', repeat('a', 64), 'finalized')",
            )
            .bind(ws_a)
            .bind(Uuid::new_v4())
            .bind(Uuid::new_v4())
            .execute(conn)
            .await
            .map(|_| ())
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(app_write_denied.is_err(), "momo_app write must be refused");

    // (b) Direct momo_worker (BYPASSRLS) has zero privileges on both tables.
    let worker = momo_worker_pool().await;
    for table in ["github_signal_branch_pr", "github_signal_branch_pr_request"] {
        let direct_err = sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(&worker)
            .await
            .expect_err("BYPASSRLS momo_worker must hold zero direct privileges");
        let db_err = direct_err.as_database_error().expect("postgres error");
        assert_eq!(db_err.code().as_deref(), Some("42501"), "{table}: {db_err}");
    }

    // (c) Actual write role (momo_github_signal_pr_worker): own workspace writes succeed,
    //     foreign workspace reads return 0 rows, foreign workspace UPDATE/DELETE touch 0 rows,
    //     and foreign workspace INSERT fails specifically with RLS policy error (42501).
    let own_sig = Uuid::new_v4();
    let own_addr = Uuid::new_v4();
    with_worker_github_signal_pr_tx(&worker, world.a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_signal_branch_pr \
                 (workspace_id, signal_id, repo_id, address_id, branch_name, pr_number, \
                  expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
                  idempotency_key, request_digest, open_phase) \
                 VALUES ($1, $2, 9001, $3, 'oort/signal/77-11111111', 77, \
                         '4444444444444444444444444444444444444444', 1, 10, true, \
                         'own-key', repeat('a', 64), 'finalized')",
            )
            .bind(world.a)
            .bind(own_sig)
            .bind(own_addr)
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                "INSERT INTO github_signal_branch_pr_request \
                 (workspace_id, signal_id, repo_id, idempotency_key, operation, \
                  request_digest, pr_number, commit_sha, file_count, \
                  cumulative_files, cumulative_bytes) \
                 VALUES ($1, $2, 9001, 'own-key', 'open_pr', \
                         repeat('a', 64), 77, '4444444444444444444444444444444444444444', 1, 1, 10)",
            )
            .bind(world.a)
            .bind(own_sig)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect("write role own-workspace INSERT on both tables must succeed");

    // Foreign workspace read sees 0 rows on both tables and UPDATE/DELETE affect 0 rows.
    let (foreign_pr_count, foreign_req_count, foreign_updated): (i64, i64, u64) =
        with_worker_github_signal_pr_tx(&worker, world.b, move |conn| {
            Box::pin(async move {
                let pr_cnt: i64 =
                    sqlx::query_scalar("SELECT COUNT(*) FROM github_signal_branch_pr")
                        .fetch_one(&mut *conn)
                        .await?;
                let req_cnt: i64 =
                    sqlx::query_scalar("SELECT COUNT(*) FROM github_signal_branch_pr_request")
                        .fetch_one(&mut *conn)
                        .await?;
                let upd = sqlx::query(
                    "UPDATE github_signal_branch_pr SET is_open = false WHERE signal_id = $1",
                )
                .bind(own_sig)
                .execute(&mut *conn)
                .await?
                .rows_affected();
                Ok((pr_cnt, req_cnt, upd))
            })
        })
        .await
        .expect("write role foreign-workspace query");
    assert_eq!(foreign_pr_count, 0);
    assert_eq!(foreign_req_count, 0);
    assert_eq!(foreign_updated, 0);

    // Foreign workspace INSERT on github_signal_branch_pr fails specifically by RLS policy.
    let foreign_pr_err = with_worker_github_signal_pr_tx(&worker, world.b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_signal_branch_pr \
                 (workspace_id, signal_id, repo_id, address_id, branch_name, pr_number, \
                  expected_head_sha, cumulative_files, cumulative_bytes, is_open, \
                  idempotency_key, request_digest, open_phase) \
                 VALUES ($1, $2, 9001, $3, 'oort/signal/78-22222222', 78, \
                         '4444444444444444444444444444444444444444', 1, 10, true, \
                         'foreign-key', repeat('b', 64), 'finalized')",
            )
            .bind(world.a)
            .bind(Uuid::new_v4())
            .bind(Uuid::new_v4())
            .execute(conn)
            .await
            .map(|_| ())
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect_err("write role cross-tenant INSERT on github_signal_branch_pr must fail by RLS");
    let momo_db::DbError::Sqlx(sqlx_err) = foreign_pr_err else {
        panic!("expected sqlx error, got {foreign_pr_err:?}");
    };
    let db_err = sqlx_err.as_database_error().expect("pg database error");
    assert_eq!(db_err.code().as_deref(), Some("42501"), "{db_err}");
    assert!(
        db_err.message().contains("row-level security"),
        "expected RLS policy rejection, got: {}",
        db_err.message()
    );

    // Foreign workspace INSERT on github_signal_branch_pr_request also fails specifically by RLS.
    let foreign_req_err = with_worker_github_signal_pr_tx(&worker, world.b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_signal_branch_pr_request \
                 (workspace_id, signal_id, repo_id, idempotency_key, operation, \
                  request_digest, pr_number, commit_sha, file_count, \
                  cumulative_files, cumulative_bytes) \
                 VALUES ($1, $2, 9001, 'foreign-req', 'follow_up', \
                         repeat('b', 64), 77, '5555555555555555555555555555555555555555', 1, 2, 20)",
            )
            .bind(world.a)
            .bind(own_sig)
            .execute(conn)
            .await
            .map(|_| ())
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect_err("write role cross-tenant INSERT on github_signal_branch_pr_request must fail by RLS");
    let momo_db::DbError::Sqlx(sqlx_err) = foreign_req_err else {
        panic!("expected sqlx error, got {foreign_req_err:?}");
    };
    let db_err = sqlx_err.as_database_error().expect("pg database error");
    assert_eq!(db_err.code().as_deref(), Some("42501"), "{db_err}");
    assert!(
        db_err.message().contains("row-level security"),
        "expected RLS policy rejection, got: {}",
        db_err.message()
    );

    // Cleanup synthetic own_sig row via the same write role under own workspace.
    with_worker_github_signal_pr_tx(&worker, world.a, move |conn| {
        Box::pin(async move {
            let deleted = sqlx::query(
                "DELETE FROM github_signal_branch_pr WHERE workspace_id = $1 AND signal_id = $2",
            )
            .bind(world.a)
            .bind(own_sig)
            .execute(conn)
            .await?
            .rows_affected();
            assert_eq!(deleted, 1);
            Ok(())
        })
    })
    .await
    .expect("own-workspace cleanup");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn signal_branch_pr_enforces_daily_address_and_open_repo_ceilings_with_zero_github_calls() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;

    let m = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: Some(world.run_a),
    };

    let addr_1 = Uuid::new_v4();
    let addr_2 = Uuid::new_v4();
    let addr_3 = Uuid::new_v4();
    let make_open = |addr: Uuid, num: u64| {
        let mut input = branch_pr_input(
            "acme/widgets",
            vec![text_change("src/new.rs", "100644", "pub fn n() {}\n")],
        );
        input.address_id = addr;
        input.signal_number = num;
        input.signal_id = Uuid::new_v4();
        input.idempotency_key = format!("open-{num}");
        input
    };

    // 1. 5 PRs for addr_1 succeed; the 6th is refused with PrLimitReached and 0 GitHub calls.
    for num in 1..=5 {
        g.run(&caller, GateJob::OpenBranchPr(make_open(addr_1, num)))
            .await
            .unwrap_or_else(|e| panic!("PR #{num} for addr_1 should pass: {e:?}"));
    }
    let reqs_at_five = m.requests().len();
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(make_open(addr_1, 6)))
            .await
            .err(),
        Some(GateRefusal::PrLimitReached)
    );
    assert_eq!(
        m.requests().len(),
        reqs_at_five,
        "6th daily PR must make 0 GitHub calls"
    );

    // 2. 5 more PRs from addr_2 bring open signal PRs on repo 9001 to 10; the 11th (even from
    //    fresh addr_3) is refused with PrLimitReached and 0 GitHub calls.
    for num in 7..=11 {
        g.run(&caller, GateJob::OpenBranchPr(make_open(addr_2, num)))
            .await
            .unwrap_or_else(|e| panic!("PR #{num} for addr_2 should pass: {e:?}"));
    }
    let reqs_at_ten = m.requests().len();
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(make_open(addr_3, 12)))
            .await
            .err(),
        Some(GateRefusal::PrLimitReached)
    );
    assert_eq!(
        m.requests().len(),
        reqs_at_ten,
        "11th open repo PR must make 0 GitHub calls"
    );

    // 3. Closing one recorded PR drops open count to 9, allowing addr_3 to open one PR.
    sqlx::query(
        "UPDATE github_signal_branch_pr SET is_open = false \
          WHERE workspace_id = $1 AND pr_number = 345",
    )
    .bind(world.a)
    .execute(&su)
    .await
    .unwrap();
    assert!(g
        .run(&caller, GateJob::OpenBranchPr(make_open(addr_3, 13)))
        .await
        .is_ok());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn follow_up_commit_enforces_ownership_open_head_sha_force_false_and_cumulative_ceilings() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;

    const UNRECORDED_BRANCH: &str = "oort/signal/99-deadbeef";
    let mut initial_heads = HashMap::new();
    initial_heads.insert(UNRECORDED_BRANCH.to_string(), NEW_COMMIT_SHA.to_string());

    let m = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        branch_pr: BranchPrMock {
            initial_branch_heads: initial_heads,
            ..BranchPrMock::default()
        },
        ..MockSpec::default()
    })
    .await;
    let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: Some(world.run_a),
    };

    // 1. Open PR #345 with 30 files (300 KiB total) so cumulative ceilings can be tested directly.
    let sig_1 = Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap();
    let mut first_files: Vec<FileChange> = (0..29)
        .map(|i| text_change(&format!("src/init_{i}.txt"), "100644", "ok\n"))
        .collect();
    first_files.push(FileChange {
        path: "src/bulk_a.txt".into(),
        mode: "100644".into(),
        content: Some(vec![b'a'; 300 * 1024]),
    });
    let mut open_1 = branch_pr_input("acme/widgets", first_files);
    open_1.signal_id = sig_1;
    let GateAnswer::BranchPr(opened) = g
        .run(&caller, GateJob::OpenBranchPr(open_1))
        .await
        .expect("open 30-file PR")
    else {
        panic!("expected BranchPr");
    };
    let branch = opened.branch.clone();
    assert_eq!(branch, "oort/signal/42-01234567");

    // 2. Negative controls — 0 GitHub calls:
    //    (a) another signal targeting sig_1's branch,
    //    (b) unrecorded `oort/signal/…` branch that exists on GitHub,
    //    (c) default branch `main`.
    let reqs_before_neg = m.requests().len();
    for (label, sig, target_branch, expected) in [
        (
            "foreign signal branch",
            Uuid::new_v4(),
            branch.as_str(),
            GateRefusal::NotPermitted,
        ),
        (
            "unrecorded oort/signal branch (no row)",
            Uuid::new_v4(),
            UNRECORDED_BRANCH,
            GateRefusal::NotPermitted,
        ),
        (
            "unrecorded oort/signal branch (mismatched branch name)",
            sig_1,
            UNRECORDED_BRANCH,
            GateRefusal::NotPermitted,
        ),
        (
            "default branch main",
            sig_1,
            "main",
            GateRefusal::InvalidInput,
        ),
    ] {
        let req = AppendBranchCommitInput {
            repository: "acme/widgets".into(),
            signal_id: sig,
            branch: target_branch.into(),
            idempotency_key: format!("neg-{label}").replace(' ', "-"),
            commit_message: "bad".into(),
            extra_deny_paths: vec![],
            changes: vec![text_change("src/x.txt", "100644", "x")],
        };
        assert_eq!(
            g.run(&caller, GateJob::AppendBranchCommit(req)).await.err(),
            Some(expected),
            "{label}"
        );
    }
    assert_eq!(m.requests().len(), reqs_before_neg);

    // 3. Cumulative ceilings: 30 + 21 = 51 files -> TooLarge (0 GitHub calls);
    //    300 KiB + 213 KiB = 513 KiB -> TooLarge (0 GitHub calls). Neither mutates stored counts.
    let twenty_one: Vec<FileChange> = (0..21)
        .map(|i| text_change(&format!("src/extra_{i}.txt"), "100644", "x"))
        .collect();
    assert_eq!(
        g.run(
            &caller,
            GateJob::AppendBranchCommit(AppendBranchCommitInput {
                repository: "acme/widgets".into(),
                signal_id: sig_1,
                branch: branch.clone(),
                idempotency_key: "over-files".into(),
                commit_message: "too many files".into(),
                extra_deny_paths: vec![],
                changes: twenty_one,
            })
        )
        .await
        .err(),
        Some(GateRefusal::TooLarge)
    );
    assert_eq!(
        g.run(
            &caller,
            GateJob::AppendBranchCommit(AppendBranchCommitInput {
                repository: "acme/widgets".into(),
                signal_id: sig_1,
                branch: branch.clone(),
                idempotency_key: "over-bytes".into(),
                commit_message: "too many bytes".into(),
                extra_deny_paths: vec![],
                changes: vec![FileChange {
                    path: "src/bulk_b.txt".into(),
                    mode: "100644".into(),
                    content: Some(vec![b'b'; 213 * 1024]),
                }],
            })
        )
        .await
        .err(),
        Some(GateRefusal::TooLarge)
    );
    assert_eq!(m.requests().len(), reqs_before_neg);
    let (stored_files, stored_bytes): (i32, i32) = sqlx::query_as(
        "SELECT cumulative_files, cumulative_bytes FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(sig_1)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(stored_files, 30);
    assert_eq!(stored_bytes, 300 * 1024 + 29 * 3);

    // 4. Head SHA drift on GitHub -> HeadMismatch, 0 GitHub writes, token revoked, counts unchanged.
    m.state
        .branch_heads
        .lock()
        .unwrap()
        .insert(branch.clone(), DRIFT_HEAD_SHA.to_string());
    let writes_before_drift = m.write_bodies().len();
    assert_eq!(
        g.run(
            &caller,
            GateJob::AppendBranchCommit(AppendBranchCommitInput {
                repository: "acme/widgets".into(),
                signal_id: sig_1,
                branch: branch.clone(),
                idempotency_key: "drift-attempt".into(),
                commit_message: "after drift".into(),
                extra_deny_paths: vec![],
                changes: vec![text_change("src/follow.txt", "100644", "hi\n")],
            })
        )
        .await
        .err(),
        Some(GateRefusal::HeadMismatch)
    );
    assert_eq!(
        m.write_bodies().len(),
        writes_before_drift,
        "head mismatch must do 0 GitHub writes"
    );

    // 5. Restore expected head SHA -> valid follow-up commit succeeds with PATCH force: false,
    //    updates expected_head_sha and cumulative totals; replay is idempotent.
    m.state
        .branch_heads
        .lock()
        .unwrap()
        .insert(branch.clone(), NEW_COMMIT_SHA.to_string());
    let follow_req = AppendBranchCommitInput {
        repository: "acme/widgets".into(),
        signal_id: sig_1,
        branch: branch.clone(),
        idempotency_key: "follow-ok-1".into(),
        commit_message: "후속 수정".into(),
        extra_deny_paths: vec![],
        changes: vec![text_change("src/follow.txt", "100644", "hi\n")],
    };
    let GateAnswer::BranchCommit(appended) = g
        .run(&caller, GateJob::AppendBranchCommit(follow_req.clone()))
        .await
        .expect("valid follow-up commit")
    else {
        panic!("expected BranchCommit");
    };
    assert_eq!(
        appended,
        AppendedBranchCommit {
            repository: "acme/widgets".into(),
            branch: branch.clone(),
            pr_number: 345,
            commit_sha: FOLLOW_UP_COMMIT_SHA.into(),
            file_count: 1,
            cumulative_files: 31,
            cumulative_bytes: 300 * 1024 + 29 * 3 + 3,
        }
    );
    let patch_writes: Vec<(String, Value)> = m
        .write_bodies()
        .into_iter()
        .filter(|(p, _)| p.contains("/git/refs/heads/oort/signal/"))
        .collect();
    assert_eq!(patch_writes.len(), 1);
    assert_eq!(
        patch_writes[0].0,
        "/repos/acme/widgets/git/refs/heads/oort/signal/42-01234567"
    );
    assert_eq!(patch_writes[0].1["sha"], FOLLOW_UP_COMMIT_SHA);
    assert_eq!(patch_writes[0].1["force"], json!(false));

    // Replay same follow-up key/payload -> 0 GitHub calls.
    let reqs_after_ok = m.requests().len();
    let GateAnswer::BranchCommit(replayed) = g
        .run(&caller, GateJob::AppendBranchCommit(follow_req))
        .await
        .expect("idempotent follow-up replay")
    else {
        panic!("expected BranchCommit");
    };
    assert_eq!(replayed, appended);
    assert_eq!(m.requests().len(), reqs_after_ok);

    // 6. Closed PR refuses follow-up commit with PrClosed and 0 GitHub calls.
    sqlx::query(
        "UPDATE github_signal_branch_pr SET is_open = false \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(sig_1)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        g.run(
            &caller,
            GateJob::AppendBranchCommit(AppendBranchCommitInput {
                repository: "acme/widgets".into(),
                signal_id: sig_1,
                branch,
                idempotency_key: "after-close".into(),
                commit_message: "too late".into(),
                extra_deny_paths: vec![],
                changes: vec![text_change("src/late.txt", "100644", "x")],
            })
        )
        .await
        .err(),
        Some(GateRefusal::PrClosed)
    );
    assert_eq!(m.requests().len(), reqs_after_ok);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn follow_up_commits_preserve_prior_open_and_follow_up_idempotency_receipts() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;

    let m = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: Some(world.run_a),
    };

    // 1. Open PR (K_open, 1 file, 7 bytes).
    let open_input = branch_pr_input(
        "acme/widgets",
        vec![text_change("src/init.rs", "100644", "init_1\n")],
    );
    let GateAnswer::BranchPr(opened) = g
        .run(&caller, GateJob::OpenBranchPr(open_input.clone()))
        .await
        .expect("open PR")
    else {
        panic!("expected BranchPr");
    };
    let branch = opened.branch.clone();
    assert_eq!(opened.file_count, 1);

    // 2. Follow-up commit 1 (K_f1, +1 file, +4 bytes -> cumulative 2 files, 11 bytes).
    let f1_input = AppendBranchCommitInput {
        repository: "acme/widgets".into(),
        signal_id: open_input.signal_id,
        branch: branch.clone(),
        idempotency_key: "follow-1".into(),
        commit_message: "first follow-up".into(),
        extra_deny_paths: vec![],
        changes: vec![text_change("src/f1.rs", "100644", "one\n")],
    };
    let GateAnswer::BranchCommit(applied_1) = g
        .run(&caller, GateJob::AppendBranchCommit(f1_input.clone()))
        .await
        .expect("follow-up 1")
    else {
        panic!("expected BranchCommit");
    };
    assert_eq!(applied_1.commit_sha, FOLLOW_UP_COMMIT_SHA);
    assert_eq!(applied_1.cumulative_files, 2);
    assert_eq!(applied_1.cumulative_bytes, 11);

    // 3. Follow-up commit 2 (K_f2, +1 file, +4 bytes -> cumulative 3 files, 15 bytes).
    let f2_input = AppendBranchCommitInput {
        repository: "acme/widgets".into(),
        signal_id: open_input.signal_id,
        branch: branch.clone(),
        idempotency_key: "follow-2".into(),
        commit_message: "second follow-up".into(),
        extra_deny_paths: vec![],
        changes: vec![text_change("src/f2.rs", "100644", "two\n")],
    };
    let GateAnswer::BranchCommit(applied_2) = g
        .run(&caller, GateJob::AppendBranchCommit(f2_input.clone()))
        .await
        .expect("follow-up 2")
    else {
        panic!("expected BranchCommit");
    };
    assert_ne!(applied_2.commit_sha, applied_1.commit_sha);
    assert_eq!(applied_2.cumulative_files, 3);
    assert_eq!(applied_2.cumulative_bytes, 15);

    let reqs_after_f2 = m.requests().len();
    let writes_after_f2 = m.write_bodies().len();

    // 4. Replaying K_open AFTER two follow-up commits still returns the exact original OpenedBranchPr
    //    (file_count = 1) with 0 GitHub calls and no cumulative change.
    let GateAnswer::BranchPr(replayed_open) = g
        .run(&caller, GateJob::OpenBranchPr(open_input.clone()))
        .await
        .expect("replay K_open after follow-ups")
    else {
        panic!("expected BranchPr");
    };
    assert_eq!(replayed_open, opened);

    // 5. Replaying K_open with a different payload is refused with IdempotencyConflict.
    let mut mutated_open = open_input.clone();
    mutated_open.changes = vec![text_change("src/init.rs", "100644", "mutated\n")];
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(mutated_open))
            .await
            .err(),
        Some(GateRefusal::IdempotencyConflict)
    );

    // 6. Replaying K_f1 AFTER K_f2 returns K_f1's exact original AppendedBranchCommit
    //    (commit_sha = FOLLOW_UP_COMMIT_SHA, cumulative_files = 2, cumulative_bytes = 11).
    let GateAnswer::BranchCommit(replayed_f1) = g
        .run(&caller, GateJob::AppendBranchCommit(f1_input.clone()))
        .await
        .expect("replay K_f1 after K_f2")
    else {
        panic!("expected BranchCommit");
    };
    assert_eq!(replayed_f1, applied_1);

    // 7. Replaying K_f1 with a different payload is refused with IdempotencyConflict.
    let mut mutated_f1 = f1_input.clone();
    mutated_f1.changes = vec![text_change("src/f1.rs", "100644", "altered\n")];
    assert_eq!(
        g.run(&caller, GateJob::AppendBranchCommit(mutated_f1))
            .await
            .err(),
        Some(GateRefusal::IdempotencyConflict)
    );

    // 8. Reusing K_open on AppendBranchCommit or K_f1 on OpenBranchPr is refused with
    //    IdempotencyConflict.
    let mut cross_append = f1_input.clone();
    cross_append.idempotency_key = open_input.idempotency_key.clone();
    assert_eq!(
        g.run(&caller, GateJob::AppendBranchCommit(cross_append))
            .await
            .err(),
        Some(GateRefusal::IdempotencyConflict)
    );
    let mut cross_open = open_input.clone();
    cross_open.idempotency_key = f1_input.idempotency_key.clone();
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(cross_open))
            .await
            .err(),
        Some(GateRefusal::IdempotencyConflict)
    );

    // All replays and conflicts did 0 extra GitHub calls/writes, kept 1 PR row, 3 receipts,
    // and preserved cumulative totals (3 files, 15 bytes) and latest expected_head_sha.
    assert_eq!(m.requests().len(), reqs_after_f2);
    assert_eq!(m.write_bodies().len(), writes_after_f2);
    let (pr_rows, req_rows): (i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT COUNT(*) FROM github_signal_branch_pr WHERE workspace_id = $1 AND signal_id = $2), \
            (SELECT COUNT(*) FROM github_signal_branch_pr_request WHERE workspace_id = $1 AND signal_id = $2)",
    )
    .bind(world.a)
    .bind(open_input.signal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(pr_rows, 1, "still exactly 1 PR row");
    assert_eq!(req_rows, 3, "3 immutable receipts (open_pr + 2 follow_ups)");
    let (cum_files, cum_bytes, head_sha): (i32, i32, String) = sqlx::query_as(
        "SELECT cumulative_files, cumulative_bytes, expected_head_sha \
           FROM github_signal_branch_pr WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(open_input.signal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(cum_files, 3);
    assert_eq!(cum_bytes, 15);
    assert_eq!(head_sha, applied_2.commit_sha);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn uncertain_open_response_loss_db_finalize_failure_and_late_lease_fencing_preserve_ledger_and_limits(
) {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    approve_write_grant(&su, 501).await;

    let caller = GateCaller {
        workspace_id: world.a,
        run_id: Some(world.run_a),
    };
    let addr = Uuid::new_v4();

    // --- 1. Lost CreatePull response: PR created on GitHub, body truncated -> row stays in DB
    //        as `uncertain`, counts toward PR limits, and same-key retry recovers the SAME row
    //        without opening a second PR.
    let m = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        branch_pr: BranchPrMock {
            corrupt_pull_once: true,
            ..BranchPrMock::default()
        },
        ..MockSpec::default()
    })
    .await;
    let g = gate_with_branch_pr(&m, Some(MASTER), false, true).await;

    let mut lost_req = branch_pr_input(
        "acme/widgets",
        vec![text_change("src/lost.rs", "100644", "lost\n")],
    );
    lost_req.address_id = addr;
    lost_req.signal_number = 1;
    lost_req.signal_id = Uuid::new_v4();
    lost_req.idempotency_key = "open-lost-1".into();

    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(lost_req.clone()))
            .await
            .err(),
        Some(GateRefusal::Upstream)
    );
    let (phase, pr_num, is_open): (String, Option<i64>, bool) = sqlx::query_as(
        "SELECT open_phase, pr_number, is_open FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(lost_req.signal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(phase, "uncertain");
    assert_eq!(pr_num, None);
    assert!(is_open);

    // Different key on the same signal must NOT delete the uncertain row.
    let mut other_key = lost_req.clone();
    other_key.idempotency_key = "open-lost-other-key".into();
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(other_key)).await.err(),
        Some(GateRefusal::BranchExists)
    );

    // Uncertain row counts toward the daily address limit (5): 4 more PRs succeed, 6th is refused
    // with PrLimitReached and 0 GitHub calls.
    for num in 2..=5 {
        let mut req = branch_pr_input(
            "acme/widgets",
            vec![text_change("src/fill.rs", "100644", "ok\n")],
        );
        req.address_id = addr;
        req.signal_number = num;
        req.signal_id = Uuid::new_v4();
        req.idempotency_key = format!("fill-{num}");
        g.run(&caller, GateJob::OpenBranchPr(req))
            .await
            .unwrap_or_else(|e| {
                panic!("PR #{num} should fit within 5 including uncertain row: {e:?}")
            });
    }
    let reqs_at_limit = m.requests().len();
    let mut sixth = branch_pr_input(
        "acme/widgets",
        vec![text_change("src/sixth.rs", "100644", "no\n")],
    );
    sixth.address_id = addr;
    sixth.signal_number = 6;
    sixth.signal_id = Uuid::new_v4();
    sixth.idempotency_key = "fill-6".into();
    assert_eq!(
        g.run(&caller, GateJob::OpenBranchPr(sixth)).await.err(),
        Some(GateRefusal::PrLimitReached)
    );
    assert_eq!(m.requests().len(), reqs_at_limit);

    // Retrying lost_req recovers PR #345 into the SAME row with 0 extra POST /pulls calls even
    // while the daily limit is already 5/5!
    let pulls_before_recover = m
        .requests()
        .iter()
        .filter(|(method, path)| method == "POST" && path.ends_with("/pulls"))
        .count();
    let GateAnswer::BranchPr(recovered) = g
        .run(&caller, GateJob::OpenBranchPr(lost_req.clone()))
        .await
        .expect("recover PR after lost response")
    else {
        panic!("expected BranchPr");
    };
    assert_eq!(recovered.pr_number, 345);
    assert_eq!(recovered.file_count, 1);
    let pulls_after_recover = m
        .requests()
        .iter()
        .filter(|(method, path)| method == "POST" && path.ends_with("/pulls"))
        .count();
    assert_eq!(
        pulls_after_recover, pulls_before_recover,
        "recovery must not create a second PR"
    );
    let (phase_after, pr_after): (String, Option<i64>) = sqlx::query_as(
        "SELECT open_phase, pr_number FROM github_signal_branch_pr \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(lost_req.signal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(phase_after, "finalized");
    assert_eq!(pr_after, Some(345));

    // --- 2. DB finalize failure after PR created on GitHub: expired `uncertain` row is NOT
    //        deleted and recovers the existing PR #399 with 0 GitHub writes.
    let db_fail_sig = Uuid::new_v4();
    let db_fail_addr = Uuid::new_v4();
    let mut db_fail_req = branch_pr_input(
        "acme/widgets",
        vec![text_change("src/dbfail.rs", "100644", "dbfail\n")],
    );
    db_fail_req.address_id = db_fail_addr;
    db_fail_req.signal_number = 77;
    db_fail_req.signal_id = db_fail_sig;
    db_fail_req.idempotency_key = "open-dbfail-1".into();
    let db_fail_branch = format!("oort/signal/77-{}", &db_fail_sig.simple().to_string()[..8]);

    let m_dbfail = mock(MockSpec {
        granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
        branch_pr: BranchPrMock {
            initial_branch_heads: HashMap::from([(
                db_fail_branch.clone(),
                NEW_COMMIT_SHA.to_string(),
            )]),
            initial_pulls: HashMap::from([(
                db_fail_branch.clone(),
                (399, NEW_COMMIT_SHA.to_string(), true),
            )]),
            ..BranchPrMock::default()
        },
        ..MockSpec::default()
    })
    .await;
    let g_dbfail = gate_with_branch_pr(&m_dbfail, Some(MASTER), false, true).await;

    // Seed an expired `uncertain` reservation as left behind when DB finalize failed after GitHub
    // created PR #399, then backdate `in_flight_until` so the lease is expired.
    let worker = momo_worker_pool().await;
    {
        let m_seed = mock(MockSpec {
            granted: json!({"contents": "write", "pull_requests": "write", "metadata": "read"}),
            branch_pr: BranchPrMock {
                corrupt_pull_once: true,
                pr_number: 399,
                ..BranchPrMock::default()
            },
            ..MockSpec::default()
        })
        .await;
        let g_seed = gate_with_branch_pr(&m_seed, Some(MASTER), false, true).await;
        assert_eq!(
            g_seed
                .run(&caller, GateJob::OpenBranchPr(db_fail_req.clone()))
                .await
                .err(),
            Some(GateRefusal::Upstream)
        );
        // Simulate an active lease that expired without clearing (as if DB finalize failed or the
        // worker crashed right after GitHub 201 Created).
        sqlx::query(
            "UPDATE github_signal_branch_pr \
                SET lease_token = $3, \
                    in_flight_until = now() - interval '5 minutes' \
              WHERE workspace_id = $1 AND signal_id = $2",
        )
        .bind(world.a)
        .bind(db_fail_sig)
        .bind(Uuid::new_v4())
        .execute(&su)
        .await
        .unwrap();
    }

    let GateAnswer::BranchPr(recovered_dbfail) = g_dbfail
        .run(&caller, GateJob::OpenBranchPr(db_fail_req.clone()))
        .await
        .expect("recover expired uncertain row after DB finalize failure")
    else {
        panic!("expected BranchPr");
    };
    assert_eq!(recovered_dbfail.pr_number, 399);
    assert!(
        m_dbfail.write_bodies().is_empty(),
        "DB-finalize recovery must do 0 GitHub writes, got {:?}",
        m_dbfail.write_bodies()
    );

    // --- 3. Late completion / lease handoff fencing for BOTH open-PR and follow-up commits:
    //        once Worker 2 reclaims an expired lease with a new lease_token, Worker 1's stale
    //        mark/release/finalize/commit calls all return false and never touch Worker 2's row.
    let fence_sig = Uuid::new_v4();
    let fence_addr = Uuid::new_v4();
    let fence_branch = format!("oort/signal/88-{}", &fence_sig.simple().to_string()[..8]);
    let open_digest = "a".repeat(64);
    let follow_digest = "b".repeat(64);

    let l1 = with_worker_github_signal_pr_tx(&worker, world.a, {
        let branch = fence_branch.clone();
        let digest = open_digest.clone();
        move |conn| {
            Box::pin(async move {
                let req = ReserveOpenRequest {
                    workspace_id: world.a,
                    signal_id: fence_sig,
                    repo_id: 9001,
                    address_id: fence_addr,
                    branch_name: &branch,
                    idempotency_key: "fence-open",
                    request_digest: &digest,
                    in_flight_seconds: 60,
                };
                reserve_signal_branch_pr_in_tx(conn, &req, |_, _| true).await
            })
        }
    })
    .await
    .unwrap();
    let ReserveOpenOutcome::Reserved { lease_token: l1 } = l1 else {
        panic!("expected Reserved, got {l1:?}");
    };

    // Expire Worker 1's lease and let Worker 2 reclaim with a new fencing token L2.
    sqlx::query(
        "UPDATE github_signal_branch_pr SET in_flight_until = now() - interval '5 seconds' \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(fence_sig)
    .execute(&su)
    .await
    .unwrap();

    let l2 = with_worker_github_signal_pr_tx(&worker, world.a, {
        let branch = fence_branch.clone();
        let digest = open_digest.clone();
        move |conn| {
            Box::pin(async move {
                let req = ReserveOpenRequest {
                    workspace_id: world.a,
                    signal_id: fence_sig,
                    repo_id: 9001,
                    address_id: fence_addr,
                    branch_name: &branch,
                    idempotency_key: "fence-open",
                    request_digest: &digest,
                    in_flight_seconds: 60,
                };
                reserve_signal_branch_pr_in_tx(conn, &req, |_, _| true).await
            })
        }
    })
    .await
    .unwrap();
    let ReserveOpenOutcome::Recover {
        lease_token: l2,
        open_phase: OpenPhase::Reserved,
        ..
    } = l2
    else {
        panic!("expected Recover(Reserved), got {l2:?}");
    };
    assert_ne!(l1, l2);

    // Every stale L1 mutation must be fenced out (returns false) and leave L2 intact.
    let (stale_mark, stale_release, stale_uncertain, stale_finalize) =
        with_worker_github_signal_pr_tx(&worker, world.a, {
            let digest = open_digest.clone();
            move |conn| {
                Box::pin(async move {
                    let m = mark_open_dispatching_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        l1,
                        NEW_COMMIT_SHA,
                        1,
                        10,
                        60,
                    )
                    .await?;
                    let r = release_signal_branch_pr_reservation_in_tx(
                        conn, world.a, fence_sig, 9001, l1,
                    )
                    .await?;
                    let u = release_uncertain_open_lease_in_tx(conn, world.a, fence_sig, 9001, l1)
                        .await?;
                    let f = finalize_signal_branch_pr_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        l1,
                        "fence-open",
                        &digest,
                        900,
                        NEW_COMMIT_SHA,
                        1,
                        10,
                        true,
                    )
                    .await?;
                    Ok((m, r, u, f))
                })
            }
        })
        .await
        .unwrap();
    assert!(!stale_mark && !stale_release && !stale_uncertain && !stale_finalize);

    // Worker 2's lease L2 is still active and finalizes cleanly.
    let l2_done = with_worker_github_signal_pr_tx(&worker, world.a, {
        let digest = open_digest.clone();
        move |conn| {
            Box::pin(async move {
                let rec = read_signal_branch_pr_in_tx(conn, world.a, fence_sig, 9001)
                    .await?
                    .expect("row still exists");
                assert_eq!(rec.lease_token, Some(l2));
                assert!(
                    mark_open_dispatching_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        l2,
                        NEW_COMMIT_SHA,
                        1,
                        10,
                        60,
                    )
                    .await?
                );
                finalize_signal_branch_pr_in_tx(
                    conn,
                    world.a,
                    fence_sig,
                    9001,
                    l2,
                    "fence-open",
                    &digest,
                    901,
                    NEW_COMMIT_SHA,
                    1,
                    10,
                    true,
                )
                .await
            })
        }
    })
    .await
    .unwrap();
    assert!(l2_done);

    // Same lease-handoff fencing for follow-up commits: F1 expires, F2 claims, stale F1 cannot
    // mark/release/commit, and F2 commits cleanly.
    let f1 = with_worker_github_signal_pr_tx(&worker, world.a, {
        let branch = fence_branch.clone();
        let digest = follow_digest.clone();
        move |conn| {
            Box::pin(async move {
                claim_follow_up_commit_in_tx(
                    conn,
                    world.a,
                    fence_sig,
                    9001,
                    &branch,
                    "fence-follow-1",
                    &digest,
                    1,
                    5,
                    60,
                )
                .await
            })
        }
    })
    .await
    .unwrap();
    let ClaimFollowUpOutcome::Claimed {
        lease_token: f1, ..
    } = f1
    else {
        panic!("expected Claimed, got {f1:?}");
    };
    sqlx::query(
        "UPDATE github_signal_branch_pr SET in_flight_until = now() - interval '5 seconds' \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(world.a)
    .bind(fence_sig)
    .execute(&su)
    .await
    .unwrap();
    let f2 = with_worker_github_signal_pr_tx(&worker, world.a, {
        let branch = fence_branch.clone();
        let digest = follow_digest.clone();
        move |conn| {
            Box::pin(async move {
                claim_follow_up_commit_in_tx(
                    conn,
                    world.a,
                    fence_sig,
                    9001,
                    &branch,
                    "fence-follow-1",
                    &digest,
                    1,
                    5,
                    60,
                )
                .await
            })
        }
    })
    .await
    .unwrap();
    let ClaimFollowUpOutcome::Claimed {
        lease_token: f2, ..
    } = f2
    else {
        panic!("expected Claimed after expiry, got {f2:?}");
    };
    assert_ne!(f1, f2);

    let (stale_f_mark, stale_f_rel, stale_f_unc, stale_f_commit) =
        with_worker_github_signal_pr_tx(&worker, world.a, {
            let digest = follow_digest.clone();
            move |conn| {
                Box::pin(async move {
                    let m = mark_follow_up_dispatching_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        f1,
                        NEW_COMMIT_SHA,
                        FOLLOW_UP_COMMIT_SHA,
                        1,
                        5,
                        60,
                    )
                    .await?;
                    let r = release_follow_up_claim_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        f1,
                        NEW_COMMIT_SHA,
                    )
                    .await?;
                    let u = release_uncertain_follow_up_lease_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        f1,
                        NEW_COMMIT_SHA,
                    )
                    .await?;
                    let c = commit_follow_up_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        f1,
                        NEW_COMMIT_SHA,
                        FOLLOW_UP_COMMIT_SHA,
                        1,
                        2,
                        15,
                        901,
                        "fence-follow-1",
                        &digest,
                    )
                    .await?;
                    Ok((m, r, u, c))
                })
            }
        })
        .await
        .unwrap();
    assert!(!stale_f_mark && !stale_f_rel && !stale_f_unc && !stale_f_commit);

    let f2_committed = with_worker_github_signal_pr_tx(&worker, world.a, {
        let digest = follow_digest.clone();
        move |conn| {
            Box::pin(async move {
                assert!(
                    mark_follow_up_dispatching_in_tx(
                        conn,
                        world.a,
                        fence_sig,
                        9001,
                        f2,
                        NEW_COMMIT_SHA,
                        FOLLOW_UP_COMMIT_SHA,
                        1,
                        5,
                        60,
                    )
                    .await?
                );
                commit_follow_up_in_tx(
                    conn,
                    world.a,
                    fence_sig,
                    9001,
                    f2,
                    NEW_COMMIT_SHA,
                    FOLLOW_UP_COMMIT_SHA,
                    1,
                    2,
                    15,
                    901,
                    "fence-follow-1",
                    &digest,
                )
                .await
            })
        }
    })
    .await
    .unwrap();
    assert!(f2_committed);
}
