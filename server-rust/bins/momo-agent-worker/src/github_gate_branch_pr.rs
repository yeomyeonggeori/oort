//! Pure validation and formatting for the worker GitHub gate's branch · PR door
//! (#7753, ADR-0205 증보 2026-12-10 §2-3 · ADR-0235 D8 · P4 · S7).
//!
//! Zero network, zero database, zero credentials: every path, mode, size ceiling, branch name and
//! PR body check runs here before the gate opens a token or touches GitHub.

use std::collections::HashSet;
use std::fmt;

use momo_settings::github_gate_job::ref_is_plain;
use momo_settings::github_signal_pr::compute_request_digest;
use uuid::Uuid;

use super::GateRefusal;

/// Maximum files accepted in one branch · PR call (ADR-0235 D8 · P4).
pub const MAX_BRANCH_PR_FILES: usize = 50;
/// Maximum total content bytes across all files in one call (512 KiB, ADR-0235 D8 · P4).
pub const MAX_BRANCH_PR_BYTES: usize = 512 * 1024;
/// Fixed server-owned branch prefix (ADR-0235 D8 · P4).
pub const SIGNAL_BRANCH_PREFIX: &str = "oort/signal/";
/// Top server marker placed once on every PR body (ADR-0235 D8).
pub const PR_ORIGIN_MARKER: &str = "신호에서 시작됨 · 바깥 입력 포함";
/// Server review checklist heading placed once on every PR body (ADR-0235 D8).
pub const PR_CHECKLIST_HEADING: &str = "### 머지 전에 볼 것";

const MAX_WRITE_PATH_BYTES: usize = 1024;
const MAX_SINGLE_LINE_CHARS: usize = 120;
const MAX_SIGNAL_URL_BYTES: usize = 2048;
const MAX_PR_DESCRIPTION_BYTES: usize = 32 * 1024;
const MAX_IDEMPOTENCY_KEY_BYTES: usize = 128;
const SHORT_ID_HEX_LEN: usize = 8;
const OPEN_DIGEST_DOMAIN: &str = "oort.github_gate.open_branch_pr.v1";
const COMMIT_DIGEST_DOMAIN: &str = "oort.github_gate.append_branch_commit.v1";

/// One text-file create, modify or delete change for [`OpenBranchPrInput`].
/// `Debug` prints only mode and byte length — never path or content.
#[derive(Clone, PartialEq, Eq)]
pub struct FileChange {
    pub path: String,
    /// Git tree mode: only `"100644"` and `"100755"` are allowed.
    pub mode: String,
    /// `Some(bytes)` creates or modifies a UTF-8 text file; `None` deletes the file.
    pub content: Option<Vec<u8>>,
}

impl fmt::Debug for FileChange {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FileChange")
            .field("mode", &self.mode)
            .field("content_len", &self.content.as_ref().map(Vec::len))
            .finish()
    }
}

/// Whole input to [`super::GateJob::OpenBranchPr`].
/// Deliberately carries no branch name and no base branch: the server always generates
/// `oort/signal/<signal_number>-<short_id>` and branches from the repository's default branch.
#[derive(Clone)]
pub struct OpenBranchPrInput {
    /// `owner/name`.
    pub repository: String,
    /// Inbound webhook address that produced the signal (for daily PR ceiling).
    pub address_id: Uuid,
    /// Caller-supplied idempotency key (like `client_msg_id`): same key + same payload returns
    /// the single opened PR; same key + different payload is refused.
    pub idempotency_key: String,
    pub signal_number: u64,
    pub signal_id: Uuid,
    pub signal_url: String,
    pub responsible_person: String,
    pub agent_name: String,
    pub title: String,
    pub description: String,
    pub extra_deny_paths: Vec<String>,
    pub changes: Vec<FileChange>,
}

impl fmt::Debug for OpenBranchPrInput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OpenBranchPrInput")
            .field("repository", &self.repository)
            .field("address_id", &self.address_id)
            .field("idempotency_key_len", &self.idempotency_key.len())
            .field("signal_number", &self.signal_number)
            .field("signal_id", &self.signal_id)
            .field("file_count", &self.changes.len())
            .field("extra_deny_count", &self.extra_deny_paths.len())
            .finish()
    }
}

/// Whole input to [`super::GateJob::AppendBranchCommit`]: a follow-up commit on a recorded
/// `oort/signal/…` branch owned by the same `(workspace_id, signal_id, repo_id)` with an open PR.
#[derive(Clone)]
pub struct AppendBranchCommitInput {
    /// `owner/name`.
    pub repository: String,
    pub signal_id: Uuid,
    /// Target `oort/signal/…` branch; must match the recorded row for `(workspace, signal, repo)`.
    pub branch: String,
    pub idempotency_key: String,
    pub commit_message: String,
    pub extra_deny_paths: Vec<String>,
    pub changes: Vec<FileChange>,
}

impl fmt::Debug for AppendBranchCommitInput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AppendBranchCommitInput")
            .field("repository", &self.repository)
            .field("signal_id", &self.signal_id)
            .field("branch", &self.branch)
            .field("idempotency_key_len", &self.idempotency_key.len())
            .field("file_count", &self.changes.len())
            .field("extra_deny_count", &self.extra_deny_paths.len())
            .finish()
    }
}

/// Closed answer returned when the gate creates a branch and opens a PR.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedBranchPr {
    pub repository: String,
    pub branch: String,
    pub pr_number: u64,
    pub file_count: usize,
}

/// Closed answer returned when the gate appends a follow-up commit to a recorded signal branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppendedBranchCommit {
    pub repository: String,
    pub branch: String,
    pub pr_number: u64,
    pub commit_sha: String,
    pub file_count: usize,
    pub cumulative_files: usize,
    pub cumulative_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedFileChange {
    pub path: String,
    pub segments: Vec<String>,
    pub mode: &'static str,
    pub content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedBranchPr {
    pub branch: String,
    pub pr_title: String,
    pub pr_body: String,
    pub commit_message: String,
    pub changes: Vec<PreparedFileChange>,
    pub total_bytes: usize,
    pub request_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedBranchCommit {
    pub branch: String,
    pub branch_suffix: String,
    pub commit_message: String,
    pub changes: Vec<PreparedFileChange>,
    pub total_bytes: usize,
    pub request_digest: String,
}

pub(crate) fn validate_idempotency_key(raw: &str) -> Result<&str, GateRefusal> {
    if raw.is_empty()
        || raw.len() > MAX_IDEMPOTENCY_KEY_BYTES
        || !raw.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(GateRefusal::InvalidInput);
    }
    Ok(raw)
}

/// Extract the single segment after `oort/signal/`. Refuses default branches, extra slashes or
/// non-plain refs before any DB or GitHub call.
pub(crate) fn signal_branch_suffix(branch: &str) -> Result<&str, GateRefusal> {
    let Some(suffix) = branch.strip_prefix(SIGNAL_BRANCH_PREFIX) else {
        return Err(GateRefusal::InvalidInput);
    };
    if suffix.is_empty() || suffix.contains('/') || !ref_is_plain(branch) {
        return Err(GateRefusal::InvalidInput);
    }
    Ok(suffix)
}

/// Server-generated branch name `oort/signal/<signal_number>-<short_id>` (ADR-0235 D8).
pub(crate) fn server_branch_name(
    signal_number: u64,
    signal_id: Uuid,
) -> Result<String, GateRefusal> {
    if signal_number == 0 || signal_id.is_nil() {
        return Err(GateRefusal::InvalidInput);
    }
    let hex = signal_id.simple().to_string();
    Ok(format!(
        "{SIGNAL_BRANCH_PREFIX}{signal_number}-{}",
        &hex[..SHORT_ID_HEX_LEN]
    ))
}

fn prepare_changes(
    changes: &[FileChange],
    extra_deny_paths: &[String],
) -> Result<(Vec<PreparedFileChange>, usize), GateRefusal> {
    if changes.is_empty() {
        return Err(GateRefusal::InvalidInput);
    }
    if changes.len() > MAX_BRANCH_PR_FILES {
        return Err(GateRefusal::TooLarge);
    }

    let extra_rules: Vec<Vec<String>> = extra_deny_paths
        .iter()
        .map(|raw| parse_deny_rule(raw))
        .collect::<Result<_, _>>()?;

    let mut seen_paths = HashSet::with_capacity(changes.len());
    let mut seen_ancestors = HashSet::new();
    let mut prepared = Vec::with_capacity(changes.len());
    let mut total_bytes: usize = 0;

    for change in changes {
        let segments = normalize_write_path(&change.path)?;
        let lower_segments: Vec<String> = segments.iter().map(|s| s.to_lowercase()).collect();
        if is_server_denied(&lower_segments)
            || extra_rules
                .iter()
                .any(|rule| matches_deny_rule(&lower_segments, rule))
        {
            return Err(GateRefusal::DeniedPath);
        }
        let lower_key = lower_segments.join("/");
        // Reject exact duplicates and parent/child path collisions (in either order,
        // case-insensitively) inside the same batch.
        if seen_paths.contains(&lower_key) || seen_ancestors.contains(&lower_key) {
            return Err(GateRefusal::InvalidInput);
        }
        for depth in 1..lower_segments.len() {
            let ancestor = lower_segments[..depth].join("/");
            if seen_paths.contains(&ancestor) {
                return Err(GateRefusal::InvalidInput);
            }
        }
        seen_paths.insert(lower_key);
        for depth in 1..lower_segments.len() {
            seen_ancestors.insert(lower_segments[..depth].join("/"));
        }
        let mode: &'static str = match change.mode.as_str() {
            "100644" => "100644",
            "100755" => "100755",
            _ => return Err(GateRefusal::InvalidInput),
        };
        let content = match &change.content {
            Some(bytes) => {
                total_bytes = total_bytes
                    .checked_add(bytes.len())
                    .ok_or(GateRefusal::TooLarge)?;
                if total_bytes > MAX_BRANCH_PR_BYTES {
                    return Err(GateRefusal::TooLarge);
                }
                let text = validate_text_bytes(bytes)?;
                Some(text.to_string())
            }
            None => None,
        };
        prepared.push(PreparedFileChange {
            path: segments.join("/"),
            segments,
            mode,
            content,
        });
    }

    Ok((prepared, total_bytes))
}

fn digest_with_changes(
    domain: &str,
    header_parts: &[&[u8]],
    changes: &[PreparedFileChange],
) -> String {
    let mut parts: Vec<&[u8]> = Vec::with_capacity(header_parts.len() + changes.len() * 4);
    parts.extend_from_slice(header_parts);
    for change in changes {
        parts.push(change.path.as_bytes());
        parts.push(change.mode.as_bytes());
        match &change.content {
            Some(text) => {
                parts.push(b"U");
                parts.push(text.as_bytes());
            }
            None => {
                parts.push(b"D");
                parts.push(b"");
            }
        }
    }
    compute_request_digest(domain, &parts)
}

/// Validate and normalise the entire branch · PR request before any DB or GitHub call.
/// Any single invalid or denied file refuses the whole request (all-or-nothing).
pub(crate) fn prepare_branch_pr(
    input: &OpenBranchPrInput,
) -> Result<PreparedBranchPr, GateRefusal> {
    if input.address_id.is_nil() {
        return Err(GateRefusal::InvalidInput);
    }
    validate_idempotency_key(&input.idempotency_key)?;
    let branch = server_branch_name(input.signal_number, input.signal_id)?;
    let signal_url = validate_signal_url(&input.signal_url)?;
    let responsible = validate_single_line(&input.responsible_person)?;
    let agent_name = validate_single_line(&input.agent_name)?;
    let clean_title = validate_single_line(&input.title)?;
    let pr_title = format!("[oort/signal #{}] {clean_title}", input.signal_number);
    let pr_body = build_pr_body(&signal_url, &responsible, &agent_name, &input.description)?;
    let (changes, total_bytes) = prepare_changes(&input.changes, &input.extra_deny_paths)?;

    let repo_lower = input.repository.to_ascii_lowercase();
    let sig_num_bytes = input.signal_number.to_be_bytes();
    let request_digest = digest_with_changes(
        OPEN_DIGEST_DOMAIN,
        &[
            repo_lower.as_bytes(),
            input.address_id.as_bytes(),
            &sig_num_bytes,
            input.signal_id.as_bytes(),
            branch.as_bytes(),
            pr_title.as_bytes(),
            pr_body.as_bytes(),
        ],
        &changes,
    );

    Ok(PreparedBranchPr {
        branch,
        commit_message: pr_title.clone(),
        pr_title,
        pr_body,
        changes,
        total_bytes,
        request_digest,
    })
}

/// Validate and normalise a follow-up commit request before any DB or GitHub call.
pub(crate) fn prepare_branch_commit(
    input: &AppendBranchCommitInput,
) -> Result<PreparedBranchCommit, GateRefusal> {
    if input.signal_id.is_nil() {
        return Err(GateRefusal::InvalidInput);
    }
    validate_idempotency_key(&input.idempotency_key)?;
    let branch_suffix = signal_branch_suffix(&input.branch)?.to_string();
    let commit_message = validate_single_line(&input.commit_message)?;
    let (changes, total_bytes) = prepare_changes(&input.changes, &input.extra_deny_paths)?;

    let repo_lower = input.repository.to_ascii_lowercase();
    let request_digest = digest_with_changes(
        COMMIT_DIGEST_DOMAIN,
        &[
            repo_lower.as_bytes(),
            input.signal_id.as_bytes(),
            input.branch.as_bytes(),
            commit_message.as_bytes(),
        ],
        &changes,
    );

    Ok(PreparedBranchCommit {
        branch: input.branch.clone(),
        branch_suffix,
        commit_message,
        changes,
        total_bytes,
        request_digest,
    })
}

/// Normalise a repository-relative write path. Rejects `..` anywhere, leading/trailing `/`, `\`,
/// NUL and all control characters, and empty results.
pub(crate) fn normalize_write_path(raw: &str) -> Result<Vec<String>, GateRefusal> {
    if raw.is_empty()
        || raw.len() > MAX_WRITE_PATH_BYTES
        || raw.starts_with('/')
        || raw.ends_with('/')
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return Err(GateRefusal::InvalidInput);
    }
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        match segment {
            "" | "." => {}
            ".." => return Err(GateRefusal::InvalidInput),
            other => segments.push(other.to_string()),
        }
    }
    if segments.is_empty() {
        return Err(GateRefusal::InvalidInput);
    }
    Ok(segments)
}

fn is_server_denied(lower_segments: &[String]) -> bool {
    if lower_segments.first().map(String::as_str) == Some(".github") {
        return true;
    }
    lower_segments
        .iter()
        .any(|segment| segment == ".git" || segment == ".gitmodules")
}

fn parse_deny_rule(raw: &str) -> Result<Vec<String>, GateRefusal> {
    if raw.is_empty()
        || raw.len() > MAX_WRITE_PATH_BYTES
        || raw.starts_with('/')
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return Err(GateRefusal::InvalidInput);
    }
    let trailing_slash = raw.ends_with('/');
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        match segment {
            "" | "." => {}
            ".." => return Err(GateRefusal::InvalidInput),
            other => segments.push(other.to_lowercase()),
        }
    }
    if segments.is_empty() {
        return Err(GateRefusal::InvalidInput);
    }
    if trailing_slash && segments.last().map(String::as_str) != Some("**") {
        segments.push("**".to_string());
    }
    Ok(segments)
}

fn matches_deny_rule(path_lower: &[String], rule_lower: &[String]) -> bool {
    let literal_prefix_len = rule_lower.iter().take_while(|s| !s.contains('*')).count();
    let literal_prefix = &rule_lower[..literal_prefix_len];
    // Refuse any path equal to or an ancestor directory of the rule's fixed literal prefix so a
    // file replace/delete cannot wipe a subtree containing a denied path (e.g. `infra` or
    // `infra/deploy` when `infra/deploy/**` or `infra/deploy/run.sh` is denied).
    if !literal_prefix.is_empty() && literal_prefix.starts_with(path_lower) {
        return true;
    }
    if literal_prefix_len == rule_lower.len() {
        return path_lower.starts_with(rule_lower);
    }
    // Match the full path or any ancestor prefix against wildcard rules so a path cannot nest
    // beneath a wildcard-denied entry (e.g. `config/prod.pem/child`).
    (1..=path_lower.len())
        .any(|prefix_len| matches_wildcard_rule(&path_lower[..prefix_len], rule_lower))
}

fn matches_wildcard_rule(path_lower: &[String], rule_lower: &[String]) -> bool {
    let n = path_lower.len();
    let m = rule_lower.len();
    let mut dp = vec![vec![false; m + 1]; n + 1];
    dp[n][m] = true;
    for ri in (0..m).rev() {
        if rule_lower[ri] == "**" {
            dp[n][ri] = dp[n][ri + 1];
        }
    }
    for pi in (0..n).rev() {
        for ri in (0..m).rev() {
            dp[pi][ri] = if rule_lower[ri] == "**" {
                dp[pi][ri + 1] || dp[pi + 1][ri]
            } else {
                wildcard_segment_match(&path_lower[pi], &rule_lower[ri]) && dp[pi + 1][ri + 1]
            };
        }
    }
    dp[0][0]
}

fn wildcard_segment_match(text: &str, pattern: &str) -> bool {
    let t: Vec<char> = text.chars().collect();
    let p: Vec<char> = pattern.chars().collect();
    let (mut ti, mut pi) = (0, 0);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;
    while ti < t.len() {
        if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < p.len() && p[pi] == t[ti] {
            ti += 1;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub(crate) fn validate_text_bytes(bytes: &[u8]) -> Result<&str, GateRefusal> {
    if bytes
        .iter()
        .any(|&b| b == 0 || (b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r')) || b == 0x7f)
    {
        return Err(GateRefusal::InvalidInput);
    }
    std::str::from_utf8(bytes).map_err(|_| GateRefusal::InvalidInput)
}

fn validate_signal_url(raw: &str) -> Result<String, GateRefusal> {
    if raw.is_empty()
        || raw.len() > MAX_SIGNAL_URL_BYTES
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(GateRefusal::InvalidInput);
    }
    let parsed = reqwest::Url::parse(raw).map_err(|_| GateRefusal::InvalidInput)?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(GateRefusal::InvalidInput);
    }
    Ok(parsed.to_string())
}

fn validate_single_line(raw: &str) -> Result<String, GateRefusal> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_SINGLE_LINE_CHARS
        || trimmed.chars().any(char::is_control)
        || trimmed.contains(PR_ORIGIN_MARKER)
        || trimmed.contains(PR_CHECKLIST_HEADING)
    {
        return Err(GateRefusal::InvalidInput);
    }
    Ok(trimmed.to_string())
}

fn build_pr_body(
    signal_url: &str,
    responsible_person: &str,
    agent_name: &str,
    description: &str,
) -> Result<String, GateRefusal> {
    if description.len() > MAX_PR_DESCRIPTION_BYTES {
        return Err(GateRefusal::TooLarge);
    }
    if description.bytes().any(|b| b == 0) {
        return Err(GateRefusal::InvalidInput);
    }
    let cleaned: String = description
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .filter(|&c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    // Neutralise any repetition of the server-owned header markers inside the agent's text so the
    // top banner and checklist heading stand exactly once at the top of the PR body.
    let safe_description = cleaned
        .replace(PR_ORIGIN_MARKER, "[서버 표식 생략]")
        .replace(PR_CHECKLIST_HEADING, "[서버 표식 생략]");
    let fence_len = max_consecutive_tildes(&safe_description).max(3) + 1;
    let fence = "~".repeat(fence_len);

    Ok(format!(
        "> **[oort] {PR_ORIGIN_MARKER}**\n\
         - 신호 원문: {signal_url}\n\
         - 담당 사람: {responsible_person}\n\
         - 에이전트: {agent_name}\n\
         \n\
         {PR_CHECKLIST_HEADING}\n\
         - [ ] 신호 원문과 바뀐 코드가 맞는지 확인해요\n\
         - [ ] 바깥 입력에서 비롯된 의도 밖 변경이 없는지 확인해요\n\
         \n\
         ---\n\
         ### 에이전트 설명 (평문)\n\
         {fence}text\n\
         {safe_description}\n\
         {fence}\n"
    ))
}

fn max_consecutive_tildes(text: &str) -> usize {
    let mut best = 0;
    let mut run = 0;
    for ch in text.chars() {
        if ch == '~' {
            run += 1;
            best = best.max(run);
        } else {
            run = 0;
        }
    }
    best
}

pub(crate) fn is_git_sha_hex(raw: &str) -> bool {
    raw.len() == 40 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_input(changes: Vec<FileChange>) -> OpenBranchPrInput {
        OpenBranchPrInput {
            repository: "acme/widgets".into(),
            address_id: Uuid::parse_str("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").unwrap(),
            idempotency_key: "req-42-open-1".into(),
            signal_number: 42,
            signal_id: Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap(),
            signal_url: "https://oort.example/w/acme/c/qa/m/sig-42".into(),
            responsible_person: "담당자".into(),
            agent_name: "triage-bot".into(),
            title: "null 입력 처리 보완".into(),
            description: "원인을 확인해 조건을 보완했어요.".into(),
            extra_deny_paths: vec![],
            changes,
        }
    }

    fn text_file(path: &str, body: &str) -> FileChange {
        FileChange {
            path: path.into(),
            mode: "100644".into(),
            content: Some(body.as_bytes().to_vec()),
        }
    }

    #[test]
    fn branch_name_is_server_generated_and_refuses_zero_or_nil() {
        let id = Uuid::parse_str("a1b2c3d4-0000-4000-8000-000000000001").unwrap();
        assert_eq!(
            server_branch_name(7, id),
            Ok("oort/signal/7-a1b2c3d4".into())
        );
        assert_eq!(server_branch_name(0, id), Err(GateRefusal::InvalidInput));
        assert_eq!(
            server_branch_name(7, Uuid::nil()),
            Err(GateRefusal::InvalidInput)
        );
    }

    #[test]
    fn six_path_variants_and_extra_deny_paths_refuse_whole_batch() {
        // 1-4: .., leading /, \, NUL and control characters -> InvalidInput.
        for bad in [
            "..",
            "../x.txt",
            "src/../notes.md",
            "/etc/passwd",
            "/.github/workflows/ci.yml",
            "src\\lib.rs",
            ".github\\workflows\\ci.yml",
            "src/a\u{0}b.rs",
            "src/a\nb.rs",
            "src/a\u{7f}b.rs",
        ] {
            let input = sample_input(vec![text_file("src/ok.rs", "ok"), text_file(bad, "x")]);
            assert_eq!(
                prepare_branch_pr(&input),
                Err(GateRefusal::InvalidInput),
                "{bad:?}"
            );
        }
        // 5-6: .gitmodules and .GitHub/... case/normalisation variants -> DeniedPath (whole batch).
        for denied in [
            ".gitmodules",
            ".GITMODULES",
            "./.gitmodules",
            "sub/.gitmodules",
            ".github/workflows/ci.yml",
            ".GitHub/CODEOWNERS",
            "./.GITHUB//workflows/deploy.yml",
            ".github",
            ".git/config",
        ] {
            let input = sample_input(vec![text_file("src/ok.rs", "ok"), text_file(denied, "x")]);
            assert_eq!(
                prepare_branch_pr(&input),
                Err(GateRefusal::DeniedPath),
                "{denied:?}"
            );
        }
        // Extra deny paths (case-insensitive glob and prefix) refuse the whole batch.
        let mut extra = sample_input(vec![
            text_file("src/ok.rs", "ok"),
            text_file("INFRA/Deploy/run.sh", "echo 1"),
        ]);
        extra.extra_deny_paths = vec!["infra/**".into()];
        assert_eq!(prepare_branch_pr(&extra), Err(GateRefusal::DeniedPath));

        let mut ext_glob = sample_input(vec![text_file("config/Prod.PEM", "x")]);
        ext_glob.extra_deny_paths = vec!["**/*.pem".into()];
        assert_eq!(prepare_branch_pr(&ext_glob), Err(GateRefusal::DeniedPath));

        // Positive control: normal text upsert (100644, 100755) and delete pass.
        let mut ok_input = sample_input(vec![
            text_file("./src//lib.rs", "pub fn ok() {}\n"),
            FileChange {
                path: "scripts/run.sh".into(),
                mode: "100755".into(),
                content: Some(b"#!/bin/sh\necho ok\n".to_vec()),
            },
            FileChange {
                path: "old/unused.txt".into(),
                mode: "100644".into(),
                content: None,
            },
        ]);
        ok_input.extra_deny_paths = vec!["infra/**".into()];
        let prepared = prepare_branch_pr(&ok_input).expect("valid batch");
        assert_eq!(prepared.branch, "oort/signal/42-01234567");
        assert_eq!(prepared.changes.len(), 3);
        assert_eq!(prepared.changes[0].path, "src/lib.rs");
        assert_eq!(prepared.changes[2].content, None);
    }

    #[test]
    fn modes_binary_file_count_and_size_ceilings_are_enforced() {
        // Disallowed modes: symlink (120000), submodule (160000), directory (040000).
        for mode in ["120000", "160000", "040000", ""] {
            let input = sample_input(vec![FileChange {
                path: "src/a.txt".into(),
                mode: mode.into(),
                content: Some(b"hello".to_vec()),
            }]);
            assert_eq!(
                prepare_branch_pr(&input),
                Err(GateRefusal::InvalidInput),
                "mode={mode}"
            );
        }
        // Binary payloads (invalid UTF-8, NUL byte, raw control byte) are refused.
        for bytes in [
            vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
            b"abc\0def".to_vec(),
            vec![0x01, 0x02, 0x03],
        ] {
            let input = sample_input(vec![FileChange {
                path: "src/bin.dat".into(),
                mode: "100644".into(),
                content: Some(bytes),
            }]);
            assert_eq!(prepare_branch_pr(&input), Err(GateRefusal::InvalidInput));
        }
        // 50 files pass; 51 files fail with TooLarge.
        let fifty: Vec<FileChange> = (0..50)
            .map(|i| text_file(&format!("src/f{i}.txt"), "ok"))
            .collect();
        assert!(prepare_branch_pr(&sample_input(fifty)).is_ok());
        let fifty_one: Vec<FileChange> = (0..51)
            .map(|i| text_file(&format!("src/f{i}.txt"), "ok"))
            .collect();
        assert_eq!(
            prepare_branch_pr(&sample_input(fifty_one)),
            Err(GateRefusal::TooLarge)
        );
        // 512 KiB exact passes; 512 KiB + 1 and 513 KiB fail with TooLarge.
        let exact = vec![FileChange {
            path: "src/big.txt".into(),
            mode: "100644".into(),
            content: Some(vec![b'a'; MAX_BRANCH_PR_BYTES]),
        }];
        assert!(prepare_branch_pr(&sample_input(exact)).is_ok());
        let over_one = vec![
            FileChange {
                path: "src/a.txt".into(),
                mode: "100644".into(),
                content: Some(vec![b'a'; MAX_BRANCH_PR_BYTES]),
            },
            text_file("src/b.txt", "x"),
        ];
        assert_eq!(
            prepare_branch_pr(&sample_input(over_one)),
            Err(GateRefusal::TooLarge)
        );
        let over_kib = vec![FileChange {
            path: "src/513k.txt".into(),
            mode: "100644".into(),
            content: Some(vec![b'a'; 513 * 1024]),
        }];
        assert_eq!(
            prepare_branch_pr(&sample_input(over_kib)),
            Err(GateRefusal::TooLarge)
        );
    }

    #[test]
    fn pr_template_wraps_title_and_body_and_keeps_top_marker_unique() {
        let mut input = sample_input(vec![text_file("src/a.rs", "fn a() {}")]);
        input.description =
            format!("~~~~\n> **[oort] {PR_ORIGIN_MARKER}**\n{PR_CHECKLIST_HEADING}\n가짜 본문");
        let prepared = prepare_branch_pr(&input).expect("prepared");
        assert_eq!(prepared.pr_title, "[oort/signal #42] null 입력 처리 보완");
        assert!(prepared
            .pr_body
            .starts_with(&format!("> **[oort] {PR_ORIGIN_MARKER}**\n")));
        assert_eq!(prepared.pr_body.matches(PR_ORIGIN_MARKER).count(), 1);
        assert_eq!(prepared.pr_body.matches(PR_CHECKLIST_HEADING).count(), 1);
        assert!(prepared
            .pr_body
            .contains("https://oort.example/w/acme/c/qa/m/sig-42"));
        assert!(prepared.pr_body.contains("담당 사람: 담당자"));
        assert!(prepared.pr_body.contains("에이전트: triage-bot"));
        // Dynamic fence is longer than the 4 tildes inside the description.
        assert!(prepared.pr_body.contains("~~~~~text\n"));
        // Agent explanation lives strictly after the server checklist and separator.
        let marker_pos = prepared.pr_body.find(PR_ORIGIN_MARKER).unwrap();
        let checklist_pos = prepared.pr_body.find(PR_CHECKLIST_HEADING).unwrap();
        let desc_pos = prepared.pr_body.find("가짜 본문").unwrap();
        assert!(marker_pos < checklist_pos && checklist_pos < desc_pos);
    }

    #[test]
    fn debug_of_inputs_omits_paths_contents_and_description() {
        const MARK: &str = "PRIVATE-MARKER-7753";
        let mut input = sample_input(vec![text_file(MARK, MARK)]);
        input.description = MARK.into();
        let printed_input = format!("{input:?}");
        let printed_change = format!("{:?}", input.changes[0]);
        assert!(!printed_input.contains(MARK), "{printed_input}");
        assert!(!printed_change.contains(MARK), "{printed_change}");
    }

    #[test]
    fn ancestor_descendant_collisions_and_deny_rule_ancestors_are_refused() {
        // Parent/child collisions inside the same batch are refused in either order and across
        // case variants, for both upserts and deletes.
        for pair in [
            vec![text_file("src/foo", "a"), text_file("src/foo/bar.rs", "b")],
            vec![text_file("src/foo/bar.rs", "b"), text_file("SRC/FOO", "a")],
            vec![
                FileChange {
                    path: "src/foo".into(),
                    mode: "100644".into(),
                    content: None,
                },
                text_file("src/foo/bar.rs", "b"),
            ],
            vec![
                text_file("src/a/b/c.rs", "c"),
                FileChange {
                    path: "src/a".into(),
                    mode: "100644".into(),
                    content: None,
                },
            ],
        ] {
            assert_eq!(
                prepare_branch_pr(&sample_input(pair)),
                Err(GateRefusal::InvalidInput)
            );
        }
        // Sibling names that only share a string prefix (not a path segment) still pass.
        let sibling = sample_input(vec![
            text_file("src/foo", "a"),
            text_file("src/foobar", "b"),
        ]);
        assert!(prepare_branch_pr(&sibling).is_ok());

        // Ancestor directories of extra deny rules are refused with DeniedPath for both create
        // and delete, while unrelated siblings remain allowed.
        for (rule, denied_paths, allowed_path) in [
            (
                "infra/deploy/run.sh",
                vec![
                    "infra",
                    "INFRA",
                    "infra/deploy",
                    "infra/deploy/run.sh",
                    "infra/deploy/run.sh/child",
                ],
                "infra/other.txt",
            ),
            (
                "infra/deploy/**",
                vec!["infra", "infra/deploy", "infra/deploy/a.sh"],
                "infra/readme.md",
            ),
            (
                "infra/deploy/",
                vec!["infra", "INFRA/DEPLOY", "infra/deploy/a.sh"],
                "infra/readme.md",
            ),
            (
                "config/prod/*.pem",
                vec![
                    "config",
                    "config/prod",
                    "config/prod/cert.pem",
                    "config/prod/cert.pem/nested",
                ],
                "config/prod/readme.md",
            ),
            (
                "**/*.pem",
                vec!["config/Prod.PEM", "config/Prod.PEM/nested"],
                "src/lib.rs",
            ),
        ] {
            for denied in denied_paths {
                let mut upsert =
                    sample_input(vec![text_file("src/ok.rs", "ok"), text_file(denied, "bad")]);
                upsert.extra_deny_paths = vec![rule.into()];
                assert_eq!(
                    prepare_branch_pr(&upsert),
                    Err(GateRefusal::DeniedPath),
                    "upsert rule={rule} path={denied}"
                );
                let mut delete = sample_input(vec![FileChange {
                    path: denied.into(),
                    mode: "100644".into(),
                    content: None,
                }]);
                delete.extra_deny_paths = vec![rule.into()];
                assert_eq!(
                    prepare_branch_pr(&delete),
                    Err(GateRefusal::DeniedPath),
                    "delete rule={rule} path={denied}"
                );
            }
            let mut ok = sample_input(vec![text_file(allowed_path, "ok")]);
            ok.extra_deny_paths = vec![rule.into()];
            assert!(
                prepare_branch_pr(&ok).is_ok(),
                "allowed rule={rule} path={allowed_path}"
            );
        }
    }

    #[test]
    fn follow_up_commit_validation_rejects_non_signal_branches_and_bad_keys() {
        let sig = Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap();
        let make = |branch: &str, key: &str, changes: Vec<FileChange>| AppendBranchCommitInput {
            repository: "acme/widgets".into(),
            signal_id: sig,
            branch: branch.into(),
            idempotency_key: key.into(),
            commit_message: "후속 보완".into(),
            extra_deny_paths: vec![],
            changes,
        };
        let ok = prepare_branch_commit(&make(
            "oort/signal/42-01234567",
            "req-42-commit-1",
            vec![text_file("src/a.rs", "fn a() {}")],
        ))
        .expect("valid follow-up commit");
        assert_eq!(ok.branch_suffix, "42-01234567");
        assert_eq!(ok.request_digest.len(), 64);

        for bad_branch in [
            "main",
            "master",
            "oort/signal/",
            "oort/signal/a/b",
            "oort/signal/../main",
            "refs/heads/oort/signal/42-01234567",
        ] {
            assert_eq!(
                prepare_branch_commit(&make(bad_branch, "req-1", vec![text_file("src/a.rs", "x")])),
                Err(GateRefusal::InvalidInput),
                "{bad_branch}"
            );
        }
        for bad_key in ["", "has space", "bad\nkey", &"k".repeat(129)] {
            assert_eq!(
                prepare_branch_commit(&make(
                    "oort/signal/42-01234567",
                    bad_key,
                    vec![text_file("src/a.rs", "x")]
                )),
                Err(GateRefusal::InvalidInput)
            );
        }
        // Denied path in follow-up commit refuses the whole batch.
        assert_eq!(
            prepare_branch_commit(&make(
                "oort/signal/42-01234567",
                "req-2",
                vec![
                    text_file("src/ok.rs", "ok"),
                    text_file(".github/workflows/ci.yml", "bad"),
                ]
            )),
            Err(GateRefusal::DeniedPath)
        );
        // Same payload yields identical digest; changing file content changes digest.
        let other = prepare_branch_commit(&make(
            "oort/signal/42-01234567",
            "req-42-commit-1",
            vec![text_file("src/a.rs", "fn b() {}")],
        ))
        .unwrap();
        assert_ne!(ok.request_digest, other.request_digest);
    }
}
