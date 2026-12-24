//! The **human developer token** (ADR-0216) — a person's own, named, narrow
//! credential for the terminal and AI tools (`oort` CLI, Claude Code, Codex).
//!
//! It is a `token` row with `kind = 'dev'` (migration 152), so it lives here for
//! the reason [`crate::agent_bearer`] does: this crate is the only owner of
//! `token` SQL. Like that module it holds no `momo-db` dependency — callers open
//! the tenant transaction (`momo_db::with_tenant_tx`) and write the audit rows
//! in it, so every function here takes a `&mut PgConnection`.
//!
//! ## Forms and envelopes (D2)
//!
//! One kind, three forms (`token.dev_form`):
//!
//! | form | envelope | lifetime |
//! |---|---|---|
//! | `card` | `momo_dev_v1.<ws>.<secret>` | 1..=90 days (default 30), shown once |
//! | `access` | `momo_dev_v1.<ws>.<secret>` | 15 minutes, capped by the lineage |
//! | `refresh` | `momo_devr_v1.<ws>.<secret>` | 30 idle days, capped by the lineage (approval + 90 days) |
//!
//! Only `digest(<whole envelope>, 'sha256')` is stored, so the same secret bytes
//! relabelled with another prefix match no row. Every lookup ALSO filters on
//! `kind = 'dev'` and `dev_form` (the door takes `card`/`access`, rotation takes
//! `refresh`): the hash and the form filter are two separate walls (R2). The
//! lookups deliberately do not pre-check the envelope prefix in Rust — the
//! server's dispatch does that — so the SQL form filter stays an independently
//! testable wall.
//!
//! ## Policy and scope cap (D3 · 증보 D16)
//!
//! Who may hold a developer token (`policy`) and which scopes are allowed
//! (`allowed_scopes`) are stored per workspace in `workspace_dev_access_policy`
//! and evaluated on every **issuance and use**: a demoted member or a narrowed
//! switch stops live tokens on the next request, and narrowing/turning off the
//! switch revokes affected tokens (and pending browser-login codes) in the same
//! transaction. An absent row means [`FIXED_POLICY`] (`admins`) and no scope
//! cap (all [`DEV_SCOPES`] allowed).
//!
//! ## Lock order (#3109)
//!
//! Every multi-row lineage or member-wide operation here takes
//! [`crate::lock_member_wide_sweep_in_tx`] first and then its `token` rows in one
//! `ORDER BY id FOR UPDATE` ([`LOCK_DEV_ROWS_SQL`] /
//! [`LOCK_MEMBER_LIVE_DEV_ROWS_SQL`], the `kind = 'dev'` siblings of the session
//! locks in [`crate::token_store`]). Single-row operations (finalizing one use,
//! revoking one card) cannot close a cycle and take no sweep lock. Issuance
//! inserts only and serializes per member on its own advisory key so the
//! live-count limits cannot be raced.
//!
//! ## Secrets
//!
//! A raw envelope exists only in the return value of an issuing function
//! ([`IssuedDevCard::secret`], [`IssuedDevLogin::access`]/[`IssuedDevLogin::refresh`]),
//! and both structs redact it from `Debug`. No lookup returns it.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::project_seat::sees_project_in_tx;
use crate::token_store::lock_member_wide_sweep_in_tx;
use crate::workspace_authorization::WorkspaceRole;

/// Envelope prefix of a card token and of a login session's access half.
pub const DEV_TOKEN_PREFIX: &str = "momo_dev_v1";
/// Envelope prefix of a login session's refresh half.
pub const DEV_REFRESH_PREFIX: &str = "momo_devr_v1";

/// Always granted: `whoami` (L1), self-revoke (L2), and the human MCP (L8).
pub const SCOPE_DEV_IDENTITY: &str = "dev:identity";
/// `GET …/channels` (L3).
pub const SCOPE_DEV_CHANNELS_READ: &str = "dev:channels:read";
/// `GET …/channels/{ch}/messages` and `…/{root}/replies` (L4, L5).
pub const SCOPE_DEV_MESSAGES_READ: &str = "dev:messages:read";
/// `POST …/channels/{ch}/messages` (L6).
pub const SCOPE_DEV_MESSAGES_WRITE: &str = "dev:messages:write";
/// `GET …/inbox` (L7).
pub const SCOPE_DEV_INBOX_READ: &str = "dev:inbox:read";
/// `GET …/search/messages` (ADR-0216 증보 D15 「검색」 · D17 L9).
pub const SCOPE_DEV_SEARCH: &str = "dev:search";
/// Adding and removing one's own reactions (증보 D15 「반응」).
pub const SCOPE_DEV_REACTIONS_WRITE: &str = "dev:reactions:write";
/// Opening a 1:1 direct message (증보 D15 「새 DM 열기」).
pub const SCOPE_DEV_DMS_OPEN: &str = "dev:dms:open";
/// Marking one channel / one inbox item read (증보 D15 「읽음 처리」).
pub const SCOPE_DEV_READ_STATE_WRITE: &str = "dev:read-state:write";
/// The narrowed member roster (증보 D15 「멤버 보기」).
pub const SCOPE_DEV_MEMBERS_READ: &str = "dev:members:read";
pub const SCOPE_DEV_WORK_READ: &str = "dev:work:read";
pub const SCOPE_DEV_WORK_WRITE: &str = "dev:work:write";
/// Leaving progress on one's own work items (ADR-0222 증보 2026-12-22 K5, L20), and taking a project's and handing
/// them on (ADR-0236 D8, L21 · L22).
/// Not part of `dev:work:write`: a connection issued before it existed does not gain it.
pub const SCOPE_DEV_WORK_REPORT: &str = "dev:work:report";

/// Every scope a developer token can carry — exactly the set the `token_dev_scopes_ck`
/// CHECK admits (migration 152, widened by the 증보 D15 migration). The `dev:` namespace
/// keeps every existing scope check (`messages:*`, `realtime:*`, …) from waving a
/// developer token through by accident (D4).
pub const DEV_SCOPES: [&str; 13] = [
    SCOPE_DEV_IDENTITY,
    SCOPE_DEV_CHANNELS_READ,
    SCOPE_DEV_MESSAGES_READ,
    SCOPE_DEV_MESSAGES_WRITE,
    SCOPE_DEV_INBOX_READ,
    SCOPE_DEV_SEARCH,
    SCOPE_DEV_REACTIONS_WRITE,
    SCOPE_DEV_DMS_OPEN,
    SCOPE_DEV_READ_STATE_WRITE,
    SCOPE_DEV_MEMBERS_READ,
    SCOPE_DEV_WORK_READ,
    SCOPE_DEV_WORK_WRITE,
    SCOPE_DEV_WORK_REPORT,
];

/// The work scopes whose 「함께 있어야 하는 범위」 is `dev:work:read` (증보 D15 · ADR-0222 K5).
pub const DEV_WORK_READ_DEPENDENT_SCOPES: [&str; 2] = [SCOPE_DEV_WORK_WRITE, SCOPE_DEV_WORK_REPORT];

/// 「읽기」 — the three read scopes every read-dependent scope needs, all three
/// (증보 D15: search results and reaction targets are messages).
pub const DEV_READ_SCOPES: [&str; 3] = [
    SCOPE_DEV_CHANNELS_READ,
    SCOPE_DEV_MESSAGES_READ,
    SCOPE_DEV_INBOX_READ,
];

/// The scopes whose 「함께 있어야 하는 범위」 is 「읽기」 (증보 D15): a set holding one of
/// these without every [`DEV_READ_SCOPES`] entry is refused (400).
pub const DEV_READ_DEPENDENT_SCOPES: [&str; 5] = [
    SCOPE_DEV_MESSAGES_WRITE,
    SCOPE_DEV_SEARCH,
    SCOPE_DEV_REACTIONS_WRITE,
    SCOPE_DEV_DMS_OPEN,
    SCOPE_DEV_READ_STATE_WRITE,
];

/// Scopes a channel-restricted connection can never carry (증보 D22 · D28): a new DM is
/// a room outside every restriction list, and the roster shows people outside it.
pub const DEV_UNRESTRICTED_ONLY_SCOPES: [&str; 2] = [SCOPE_DEV_DMS_OPEN, SCOPE_DEV_MEMBERS_READ];

/// The only scopes a connection narrowed to one project carries (ADR-0236 D9): nothing of messages, search
/// or the inbox beside a project's work. `token_dev_project_ck` is the database's half.
pub const DEV_PROJECT_SCOPES: [&str; 4] = [
    SCOPE_DEV_IDENTITY,
    SCOPE_DEV_WORK_READ,
    SCOPE_DEV_WORK_WRITE,
    SCOPE_DEV_WORK_REPORT,
];

/// The 「읽기만」 preset — the default selection (D4, D8).
pub const DEV_READ_ONLY_SCOPES: [&str; 4] = [
    SCOPE_DEV_IDENTITY,
    SCOPE_DEV_CHANNELS_READ,
    SCOPE_DEV_MESSAGES_READ,
    SCOPE_DEV_INBOX_READ,
];

/// The role ceiling of a guest's connection (증보 D29 · I-12): 「읽기」 only. Judged at
/// issuance, at every OAuth step and on **every use** against the role read in that
/// request, so a member who became a guest by any path loses everything else at once.
pub const DEV_GUEST_SCOPES: [&str; 4] = DEV_READ_ONLY_SCOPES;

/// `workspace_membership.role` of a guest.
const GUEST_ROLE: &str = "guest";

pub const DEFAULT_CARD_DAYS: i64 = 30;
pub const MAX_LIFETIME_DAYS: i64 = 90;
pub const ACCESS_TTL_SECONDS: i64 = 15 * 60;
pub const REFRESH_IDLE_DAYS: i64 = 30;
pub const MAX_LIVE_CARDS: i64 = 20;
pub const MAX_LIVE_LINEAGES: i64 = 10;
pub const MAX_CHANNEL_IDS: usize = 50;
/// Name and device-name limit, in characters (D6).
pub const MAX_LABEL_CHARS: usize = 80;
/// Client-name limit of a login lineage, in characters.
pub const MAX_CLIENT_CHARS: usize = 200;

/// `DEV_CREDENTIAL_KIND_*` — the two row kinds of [`DevCredentialRecord`].
pub const DEV_CREDENTIAL_KIND_CARD: &str = "card";
pub const DEV_CREDENTIAL_KIND_SESSION: &str = "session";

const SECONDS_PER_DAY: i64 = 24 * 60 * 60;
/// 32 bytes of OS entropy, unpadded base64url = 43 characters.
const SECRET_BYTES: usize = 32;
const MINIMUM_SECRET_CHARS: usize = 43;

// ---------------------------------------------------------------------------
// envelope
// ---------------------------------------------------------------------------

/// The workspace a presented card/access envelope claims, or `None` when the
/// string is not `momo_dev_v1.<lowercase uuid>.<≥43 base64url chars>`.
///
/// Like [`crate::agent_bearer_workspace_id`], nothing but the workspace is read
/// from the envelope: the identity always comes from the tenant-scoped row.
pub fn dev_token_workspace_id(raw: &str) -> Option<Uuid> {
    envelope_workspace_id(raw, DEV_TOKEN_PREFIX)
}

/// The workspace a presented refresh envelope (`momo_devr_v1.…`) claims.
pub fn dev_refresh_workspace_id(raw: &str) -> Option<Uuid> {
    envelope_workspace_id(raw, DEV_REFRESH_PREFIX)
}

/// Shared with [`crate::dev_login`], whose authorization-code envelope has the
/// same `<prefix>.<lowercase uuid>.<≥43 base64url>` shape under its own prefix.
pub(crate) fn envelope_workspace_id(raw: &str, prefix: &str) -> Option<Uuid> {
    let mut parts = raw.split('.');
    let presented_prefix = parts.next()?;
    let workspace = parts.next()?;
    let secret = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if presented_prefix != prefix {
        return None;
    }
    if !secret
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    if secret.len() < MINIMUM_SECRET_CHARS {
        return None;
    }
    let workspace_id = Uuid::parse_str(workspace).ok()?;
    // Only the form a mint writes: lowercase, hyphenated (no braces, no simple
    // or URN form). Anything else is not this envelope.
    if workspace_id.hyphenated().to_string() != workspace {
        return None;
    }
    Some(workspace_id)
}

/// Mint `<prefix>.<workspace>.<secret>` from 32 OS-CSPRNG bytes (the
/// `mint_agent_bearer` shape). `prefix` is [`DEV_TOKEN_PREFIX`] or
/// [`DEV_REFRESH_PREFIX`]. Entropy failure surfaces as an `sqlx::Error` the
/// way `hosted_oauth`'s envelope mint does, because every caller is a DB
/// function that already returns one.
pub fn mint_dev_envelope(prefix: &str, workspace_id: Uuid) -> Result<String, sqlx::Error> {
    let mut secret = [0_u8; SECRET_BYTES];
    getrandom::getrandom(&mut secret)
        .map_err(|_| sqlx::Error::Protocol("credential entropy unavailable".to_string()))?;
    Ok(format!(
        "{prefix}.{}.{}",
        workspace_id.hyphenated(),
        URL_SAFE_NO_PAD.encode(secret)
    ))
}

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

/// `token.dev_form`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevForm {
    Card,
    Access,
    Refresh,
}

impl DevForm {
    pub fn as_db_label(self) -> &'static str {
        match self {
            DevForm::Card => "card",
            DevForm::Access => "access",
            DevForm::Refresh => "refresh",
        }
    }

    pub fn from_db_label(label: &str) -> Option<Self> {
        Some(match label {
            "card" => DevForm::Card,
            "access" => DevForm::Access,
            "refresh" => DevForm::Refresh,
            _ => return None,
        })
    }
}

/// `token.dev_tool` — what the maker said the token is for. Never a verified
/// fact, so it is never shown as one (D6, D8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevTool {
    ClaudeCode,
    Codex,
    Cli,
    Other,
    /// 증보 D15 · F-37: display only, never judged.
    GrokBuild,
    /// 증보 D15 · F-37: display only, never judged.
    Antigravity,
}

impl DevTool {
    pub fn as_db_label(self) -> &'static str {
        match self {
            DevTool::ClaudeCode => "claude_code",
            DevTool::Codex => "codex",
            DevTool::Cli => "cli",
            DevTool::Other => "other",
            DevTool::GrokBuild => "grok_build",
            DevTool::Antigravity => "antigravity",
        }
    }

    /// Exact match on the six stored values.
    pub fn from_db_label(label: &str) -> Option<Self> {
        Some(match label {
            "claude_code" => DevTool::ClaudeCode,
            "codex" => DevTool::Codex,
            "cli" => DevTool::Cli,
            "other" => DevTool::Other,
            "grok_build" => DevTool::GrokBuild,
            "antigravity" => DevTool::Antigravity,
            _ => return None,
        })
    }
}

/// The workspace switch 「명령줄·AI 도구 접근」 (D3). A guest is admitted under
/// `members` alone, and only while the workspace's 「게스트의 연결 허용」 is on
/// ([`WorkspaceDevAccessPolicy::admits_role`], 증보 D13 · D29); an agent member never
/// holds a developer token at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevAccessPolicy {
    Admins,
    Members,
    Off,
}

/// The switch a workspace with no stored value reads (증보 D13 · O6: every member).
/// The name is the one #4660 gave the constant when it was the only value; the switch
/// is now stored and changed through `PATCH …/dev-access` (#6695).
pub const FIXED_POLICY: DevAccessPolicy = DevAccessPolicy::Members;

impl DevAccessPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            DevAccessPolicy::Admins => "admins",
            DevAccessPolicy::Members => "members",
            DevAccessPolicy::Off => "off",
        }
    }

    /// Exact match on the three wire/DB labels (`admins`, `members`, `off`).
    pub fn from_db_label(label: &str) -> Option<Self> {
        Some(match label {
            "admins" => DevAccessPolicy::Admins,
            "members" => DevAccessPolicy::Members,
            "off" => DevAccessPolicy::Off,
            _ => return None,
        })
    }

    /// Whether switching from `previous` to `self` strictly narrows who may use
    /// developer tokens (D3): `members -> admins`, `members -> off`, or
    /// `admins -> off`. Narrowing revokes every now-disallowed member's tokens
    /// in the same transaction.
    pub fn is_narrower_than(self, previous: Self) -> bool {
        matches!(
            (previous, self),
            (
                DevAccessPolicy::Members,
                DevAccessPolicy::Admins | DevAccessPolicy::Off
            ) | (DevAccessPolicy::Admins, DevAccessPolicy::Off)
        )
    }

    /// The `workspace_membership.role` labels this value admits, before the
    /// workspace's 「게스트의 연결 허용」 is applied ([`WorkspaceDevAccessPolicy::admits_role`]
    /// is the only admission judgement callers use). `members` names `guest` so a
    /// narrowing to `admins` / `off` sweeps guests' connections too (증보 D13).
    pub fn allowed_roles(self) -> &'static [&'static str] {
        match self {
            DevAccessPolicy::Admins => &["owner", "admin"],
            DevAccessPolicy::Members => &["owner", "admin", "member", GUEST_ROLE],
            DevAccessPolicy::Off => &[],
        }
    }

    pub(crate) fn allows_role(self, role_label: &str) -> bool {
        self.allowed_roles().contains(&role_label)
    }

    fn allowed_role_vec(self) -> Vec<String> {
        self.allowed_roles()
            .iter()
            .map(|role| role.to_string())
            .collect()
    }
}

/// The workspace's stored developer-access switch (ADR-0216 D3) and scope
/// ceiling (ADR-0216 증보 D16), loaded from `workspace_dev_access_policy`.
///
/// An absent row means `policy = FIXED_POLICY` (`members`), `allowed_scopes = None`
/// (uncapped: every scope in [`DEV_SCOPES`] is allowed) and `guests_allowed = true`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceDevAccessPolicy {
    pub policy: DevAccessPolicy,
    /// `None` when the workspace has never configured a scope cap (all
    /// [`DEV_SCOPES`] allowed, including scopes added later); `Some(list)` when
    /// an explicit allow-list has been saved (even if it currently names every
    /// scope in [`DEV_SCOPES`]), canonicalized in [`DEV_SCOPES`] order and
    /// always containing [`SCOPE_DEV_IDENTITY`].
    pub allowed_scopes: Option<Vec<String>>,
    /// 「게스트의 연결 허용」 (증보 D16 · D29): when `false`, a guest's connection is refused
    /// on its next request (not revoked); `true` when nothing was ever stored.
    pub guests_allowed: bool,
}

impl WorkspaceDevAccessPolicy {
    /// What a workspace with no row in `workspace_dev_access_policy` gets:
    /// `members`, all scopes allowed and guests' connections allowed.
    pub fn default_unconfigured() -> Self {
        Self::uncapped(FIXED_POLICY)
    }

    /// One switch value with no scope cap (all [`DEV_SCOPES`] allowed) and guests'
    /// connections allowed.
    pub fn uncapped(policy: DevAccessPolicy) -> Self {
        Self {
            policy,
            allowed_scopes: None,
            guests_allowed: true,
        }
    }

    /// Whether a member holding `role_label` may hold and use a developer token in this
    /// workspace today: the switch admits the role, and a guest additionally needs
    /// 「게스트의 연결 허용」 on (증보 D13 · D16 · D29). The one admission judgement every
    /// issuance, OAuth step, rotation and door use calls.
    pub fn admits_role(&self, role_label: &str) -> bool {
        if !self.policy.allows_role(role_label) {
            return false;
        }
        self.guests_allowed || role_label != GUEST_ROLE
    }

    pub fn admits(&self, role: WorkspaceRole) -> bool {
        self.admits_role(role.as_db_label())
    }

    /// The roles [`Self::admits_role`] admits, for the SQL re-checks.
    fn admitted_role_vec(&self) -> Vec<String> {
        self.policy
            .allowed_roles()
            .iter()
            .filter(|role| self.admits_role(role))
            .map(|role| role.to_string())
            .collect()
    }

    /// Project the allowed scopes against a given vocabulary, keeping canonical
    /// `vocabulary` order and always preserving [`SCOPE_DEV_IDENTITY`].
    fn effective_allowed_scopes_in(&self, vocabulary: &[&str]) -> Vec<String> {
        match &self.allowed_scopes {
            None => vocabulary.iter().map(|s| (*s).to_string()).collect(),
            Some(allowed) => vocabulary
                .iter()
                .filter(|scope| {
                    **scope == SCOPE_DEV_IDENTITY || allowed.iter().any(|a| a == *scope)
                })
                .map(|scope| (*scope).to_string())
                .collect(),
        }
    }

    /// The effective list of scopes this workspace currently allows, in
    /// canonical [`DEV_SCOPES`] order and always containing
    /// [`SCOPE_DEV_IDENTITY`].
    pub fn effective_allowed_scopes(&self) -> Vec<String> {
        self.effective_allowed_scopes_in(&DEV_SCOPES)
    }

    /// Check whether `scope` is permitted against `vocabulary`: `None` admits
    /// every scope in `vocabulary` (including scopes added later), while an
    /// explicit `Some(allow_list)` stays closed to any scope not listed.
    fn allows_scope_in(&self, scope: &str, vocabulary: &[&str]) -> bool {
        if scope == SCOPE_DEV_IDENTITY {
            return true;
        }
        if !vocabulary.contains(&scope) {
            return false;
        }
        match &self.allowed_scopes {
            None => true,
            Some(allowed) => allowed.iter().any(|s| s == scope),
        }
    }

    /// Whether `scope` is currently permitted by this workspace's scope ceiling.
    /// [`SCOPE_DEV_IDENTITY`] is never capped (D16: self-check and self-revoke
    /// stay reachable).
    pub fn allows_scope(&self, scope: &str) -> bool {
        self.allows_scope_in(scope, &DEV_SCOPES)
    }

    /// The subset of `token_scopes` currently allowed by the workspace cap, deduplicated in order.
    pub fn effective_scopes_for(&self, token_scopes: &[String]) -> Vec<String> {
        dedup_scopes(token_scopes.iter().filter(|scope| self.allows_scope(scope)))
    }

    /// The subset of `token_scopes` currently blocked by the workspace cap, deduplicated in order.
    pub fn capped_scopes_for(&self, token_scopes: &[String]) -> Vec<String> {
        dedup_scopes(
            token_scopes
                .iter()
                .filter(|scope| !self.allows_scope(scope)),
        )
    }

    /// The subset of `token_scopes` a member holding `role_label` may use right now: inside
    /// the workspace cap **and** inside the role ceiling (증보 D14 2 · 3, D29). This is what
    /// a request's `Principal`, its `DevCredential` and the human MCP's tool view carry.
    pub fn effective_scopes_for_role(
        &self,
        token_scopes: &[String],
        role_label: &str,
    ) -> Vec<String> {
        dedup_scopes(
            token_scopes.iter().filter(|scope| {
                self.allows_scope(scope) && dev_role_allows_scope(role_label, scope)
            }),
        )
    }

    /// The subset of `token_scopes` blocked right now for a member holding `role_label` —
    /// by the workspace cap or by the role ceiling, deduplicated in order. Both
    /// `GET …/dev-access/self` (`oort_me_whoami`) and `GET …/dev-access/credentials[?scope=all]`
    /// report this exact subset as `cappedScopes`.
    pub fn blocked_scopes_for_role(
        &self,
        token_scopes: &[String],
        role_label: &str,
    ) -> Vec<String> {
        dedup_scopes(token_scopes.iter().filter(|scope| {
            !(self.allows_scope(scope) && dev_role_allows_scope(role_label, scope))
        }))
    }

    /// Compare a browser-login request's `requested_scopes` against this workspace's
    /// admin scope ceiling and the caller's role ceiling (ADR-0216 D15~D16 · D29).
    ///
    /// Scopes outside `requested_scopes` never appear in any output list; any unknown
    /// scope (outside [`DEV_SCOPES`]) is excluded from `approvable_scopes` (fail closed).
    pub fn preview_scopes_for_role(
        &self,
        requested_scopes: &[String],
        role_label: &str,
    ) -> DevLoginPreviewScopes {
        let approvable_scopes = self.effective_scopes_for_role(requested_scopes, role_label);
        let capped_scopes = self.capped_scopes_for(requested_scopes);
        let role_denied_scopes = requested_scopes
            .iter()
            .filter(|scope| !dev_role_allows_scope(role_label, scope))
            .cloned()
            .collect();
        DevLoginPreviewScopes {
            requested_scopes: requested_scopes.to_vec(),
            approvable_scopes,
            capped_scopes,
            role_denied_scopes,
        }
    }
}

fn dedup_scopes<'a>(scopes: impl IntoIterator<Item = &'a String>) -> Vec<String> {
    let mut out = Vec::new();
    for scope in scopes {
        if !out.iter().any(|existing| existing == scope) {
            out.push(scope.clone());
        }
    }
    out
}

/// How a single `DEV_SCOPES` entry stands in a browser-login preview
/// (ADR-0216 D15~D16 · D29).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevLoginScopeState {
    /// The OAuth request did not ask for this scope.
    NotRequested,
    /// Requested, and allowed by both the workspace scope ceiling and the caller's role ceiling.
    Allowed,
    /// Requested, but blocked by the workspace admin scope ceiling.
    Capped,
    /// Requested, permitted by the workspace scope ceiling, but blocked by the caller's role ceiling.
    RoleDenied,
}

/// The result of comparing a login request's `requested_scopes` against one workspace's
/// developer-access policy and the caller's role ceiling (ADR-0216 D15~D16 · D29).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevLoginPreviewScopes {
    /// Requested scopes in canonical [`DEV_SCOPES`] order.
    pub requested_scopes: Vec<String>,
    /// Subset of `requested_scopes` allowed right now by both workspace cap and role ceiling.
    pub approvable_scopes: Vec<String>,
    /// Subset of `requested_scopes` blocked right now by the workspace admin scope ceiling.
    pub capped_scopes: Vec<String>,
    /// Subset of `requested_scopes` blocked right now by the caller's role ceiling.
    pub role_denied_scopes: Vec<String>,
}

impl DevLoginPreviewScopes {
    /// Classify `scope` into the four preview states: not requested, capped by workspace
    /// admin ceiling, denied by role ceiling, or allowed.
    ///
    /// When a requested scope is blocked by both ceilings, [`DevLoginScopeState::Capped`] is
    /// returned while both `capped_scopes` and `role_denied_scopes` still list it.
    pub fn state_of(&self, scope: &str) -> DevLoginScopeState {
        if !self.requested_scopes.iter().any(|s| s == scope) {
            return DevLoginScopeState::NotRequested;
        }
        if self.capped_scopes.iter().any(|s| s == scope) {
            return DevLoginScopeState::Capped;
        }
        if self.role_denied_scopes.iter().any(|s| s == scope) {
            return DevLoginScopeState::RoleDenied;
        }
        if self.approvable_scopes.iter().any(|s| s == scope) {
            return DevLoginScopeState::Allowed;
        }
        DevLoginScopeState::Capped
    }

    /// Whether `dev:messages:write` is both requested and currently approvable.
    pub fn can_send(&self) -> bool {
        self.approvable_scopes
            .iter()
            .any(|scope| scope == SCOPE_DEV_MESSAGES_WRITE)
    }
}

/// Effect of changing a workspace's developer-access policy from `before` to `after`
/// on one live developer connection (ADR-0216 D13 · D16 · D29).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevConnectionImpact {
    /// No new loss of access (same effective scopes, already denied, or widened).
    Unchanged,
    /// Still admitted on the next request, but one or more currently-effective scopes
    /// become blocked by the proposed scope cap (a connection losing multiple scopes
    /// is classified once).
    PartiallyBlocked,
    /// Not revoked, but newly denied on the next request (e.g., a guest connection when
    /// `guests_allowed` turns off while the switch stays `members`).
    Suspended,
    /// Permanently revoked in the same transaction because the switch narrows
    /// (`members -> admins`, `members -> off`, `admins -> off`) and excludes this owner's role.
    Revoked,
}

/// Minimal snapshot of one live developer connection (`card` or `session` lineage)
/// used to evaluate policy impact without carrying any secret or identifier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevConnectionSnapshot {
    /// Current `workspace_membership.role` label (`None` if no active membership row exists).
    pub role: Option<String>,
    /// Scopes granted to this connection (`dev:*`).
    pub scopes: Vec<String>,
}

/// Read-only impact summary comparing a workspace's current policy against a proposed
/// `PATCH …/dev-access` update (ADR-0216 D13 · D16 · D29).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevAccessPolicyImpactSummary {
    pub current: WorkspaceDevAccessPolicy,
    pub proposed: WorkspaceDevAccessPolicy,
    pub total_connections: u64,
    pub unchanged_connections: u64,
    pub partially_blocked_connections: u64,
    pub suspended_connections: u64,
    pub revoked_connections: u64,
    pub revoked_tokens: u64,
    pub revoked_pending_logins: u64,
}

/// Compare one live developer connection under `before` and `after` using the exact
/// switch-narrowing, admission, and scope-cap judgements enforced at runtime and on
/// `PATCH …/dev-access` (ADR-0216 D13 · D16 · D29).
pub fn classify_dev_connection_impact(
    before: &WorkspaceDevAccessPolicy,
    after: &WorkspaceDevAccessPolicy,
    role: Option<&str>,
    scopes: &[String],
) -> DevConnectionImpact {
    // (1) Switch narrowing permanently revokes every connection whose owner role is
    //     excluded by `after.policy` (including orphaned rows with no role).
    if after.policy.is_narrower_than(before.policy)
        && !role.is_some_and(|r| after.policy.allows_role(r))
    {
        return DevConnectionImpact::Revoked;
    }
    let Some(role_label) = role else {
        return DevConnectionImpact::Unchanged;
    };
    let admitted_before = before.admits_role(role_label);
    let admitted_after = after.admits_role(role_label);
    // (2) Newly denied without switch narrowing (e.g. `guests_allowed: true -> false`).
    if admitted_before && !admitted_after {
        return DevConnectionImpact::Suspended;
    }
    // (3) Still admitted, and at least one currently-effective scope is newly blocked
    //     by the proposed cap. Multiple blocked scopes on the same connection count once.
    if admitted_before && admitted_after {
        let before_effective = before.effective_scopes_for_role(scopes, role_label);
        let after_effective = after.effective_scopes_for_role(scopes, role_label);
        let loses_scope = before_effective
            .iter()
            .any(|scope| !after_effective.iter().any(|kept| kept == scope));
        if loses_scope {
            return DevConnectionImpact::PartiallyBlocked;
        }
    }
    DevConnectionImpact::Unchanged
}

/// Aggregate [`classify_dev_connection_impact`] over every live connection in the workspace.
pub fn summarize_dev_policy_impact(
    current: WorkspaceDevAccessPolicy,
    proposed: WorkspaceDevAccessPolicy,
    connections: &[DevConnectionSnapshot],
    revoked_tokens: u64,
    revoked_pending_logins: u64,
) -> DevAccessPolicyImpactSummary {
    let mut unchanged_connections = 0u64;
    let mut partially_blocked_connections = 0u64;
    let mut suspended_connections = 0u64;
    let mut revoked_connections = 0u64;
    for conn in connections {
        match classify_dev_connection_impact(
            &current,
            &proposed,
            conn.role.as_deref(),
            &conn.scopes,
        ) {
            DevConnectionImpact::Unchanged => unchanged_connections += 1,
            DevConnectionImpact::PartiallyBlocked => partially_blocked_connections += 1,
            DevConnectionImpact::Suspended => suspended_connections += 1,
            DevConnectionImpact::Revoked => revoked_connections += 1,
        }
    }
    DevAccessPolicyImpactSummary {
        current,
        proposed,
        total_connections: connections.len() as u64,
        unchanged_connections,
        partially_blocked_connections,
        suspended_connections,
        revoked_connections,
        revoked_tokens,
        revoked_pending_logins,
    }
}

/// The role ceiling (증보 D14 2 · D29 · I-12): a guest's connection passes the
/// [`DEV_GUEST_SCOPES`] only; `owner`, `admin` and `member` have no ceiling of their own
/// here (the switch, the cap and the handlers' own judgements still apply); any
/// unrecognized role label fails closed (`false`). Pure, so the door, the issuance,
/// the OAuth steps and the rotation all call this one function.
pub fn dev_role_allows_scope(role_label: &str, scope: &str) -> bool {
    match role_label {
        "owner" | "admin" | "member" => true,
        GUEST_ROLE => DEV_GUEST_SCOPES.contains(&scope),
        _ => false,
    }
}

/// [`dev_role_allows_scope`] over a whole set.
pub fn dev_role_allows_scopes(role_label: &str, scopes: &[String]) -> bool {
    scopes
        .iter()
        .all(|scope| dev_role_allows_scope(role_label, scope))
}

/// Why a scope set breaks the 증보 D15 combination rules (400 `dev_scope_combination`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DevScopeCombinationError {
    /// A [`DEV_READ_DEPENDENT_SCOPES`] entry without every [`DEV_READ_SCOPES`] entry.
    #[error("this scope needs every read scope")]
    ReadRequired,
    #[error("writing or reporting on work items requires reading work items")]
    WorkReadRequired,
    /// A [`DEV_UNRESTRICTED_ONLY_SCOPES`] entry on a channel-restricted connection.
    #[error("this scope cannot be given to a connection limited to chosen channels")]
    ChannelRestricted,
}

fn holds_scope(scopes: &[String], scope: &str) -> bool {
    scopes.iter().any(|held| held == scope)
}

fn holds_any_scope(scopes: &[String], wanted: &[&str]) -> bool {
    wanted.iter().any(|scope| holds_scope(scopes, scope))
}

fn holds_every_scope(scopes: &[String], wanted: &[&str]) -> bool {
    wanted.iter().all(|scope| holds_scope(scopes, scope))
}

/// The 증보 D15 combination rules for one connection's scope set: a scope that needs
/// 「읽기」 needs all three read scopes, and a channel-restricted connection carries neither
/// 「새 DM 열기」 nor 「멤버 보기」. `None` when the set is coherent. Judged on card issuance
/// and on OAuth approval and redemption.
pub fn dev_scope_combination_error(
    scopes: &[String],
    channel_restricted: bool,
) -> Option<DevScopeCombinationError> {
    if holds_any_scope(scopes, &DEV_READ_DEPENDENT_SCOPES)
        && !holds_every_scope(scopes, &DEV_READ_SCOPES)
    {
        return Some(DevScopeCombinationError::ReadRequired);
    }
    if dev_work_read_missing(scopes) {
        return Some(DevScopeCombinationError::WorkReadRequired);
    }
    if channel_restricted && holds_any_scope(scopes, &DEV_UNRESTRICTED_ONLY_SCOPES) {
        return Some(DevScopeCombinationError::ChannelRestricted);
    }
    None
}

/// Whether `scopes` fit a connection narrowed to a project ([`DEV_PROJECT_SCOPES`]).
pub fn dev_scopes_fit_project(scopes: &[String]) -> bool {
    scopes
        .iter()
        .all(|scope| DEV_PROJECT_SCOPES.contains(&scope.as_str()))
}

/// A set holding one of [`DEV_WORK_READ_DEPENDENT_SCOPES`] without `dev:work:read`. Also the
/// workspace cap's rule (증보 D16): an admin cannot leave a dependent scope standing on nothing.
pub fn dev_work_read_missing(scopes: &[String]) -> bool {
    holds_any_scope(scopes, &DEV_WORK_READ_DEPENDENT_SCOPES)
        && !holds_scope(scopes, SCOPE_DEV_WORK_READ)
}

/// Why an admin-supplied `allowedScopes` cap was refused (400).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DevScopeCapError {
    /// An entry is unknown, empty, reserved (`dev:search`), or outside `dev:`.
    #[error("invalid allowedScopes")]
    InvalidScope,
    /// `dev:identity` (whoami / self-logout) cannot be turned off by the cap (D16).
    #[error("allowedScopes must include dev:identity")]
    IdentityRequired,
}

/// Validate and canonicalize an admin-supplied scope cap (`allowedScopes`).
///
/// Every entry must belong to [`DEV_SCOPES`] (trimmed, ASCII-lowercased), and
/// [`SCOPE_DEV_IDENTITY`] must be explicitly present — omitting it is a 400
/// (`IdentityRequired`), never silently re-added (ADR-0216 증보 D16). The
/// output is de-duplicated and in [`DEV_SCOPES`] order.
pub fn normalized_dev_scope_cap(raw: &[String]) -> Result<Vec<String>, DevScopeCapError> {
    let requested: Vec<String> = raw
        .iter()
        .map(|value| value.trim().to_ascii_lowercase())
        .collect();
    for scope in &requested {
        if !DEV_SCOPES.contains(&scope.as_str()) {
            return Err(DevScopeCapError::InvalidScope);
        }
    }
    if !requested.iter().any(|scope| scope == SCOPE_DEV_IDENTITY) {
        return Err(DevScopeCapError::IdentityRequired);
    }
    Ok(DEV_SCOPES
        .iter()
        .filter(|scope| requested.iter().any(|r| r == *scope))
        .map(|scope| (*scope).to_string())
        .collect())
}

/// Keep an admin-supplied canonical scope cap as an explicit stored allow-list
/// (`Some(canonical)`), even when it currently names every scope in [`DEV_SCOPES`].
///
/// `None` (`NULL` in `workspace_dev_access_policy.allowed_scopes`) is reserved
/// for workspaces that have never configured a scope cap, so a workspace that
/// narrowed and later widened back to all current scopes stays closed to new
/// scopes added later (ADR-0216 amendment D16).
pub fn stored_dev_scope_cap(canonical: Vec<String>) -> Option<Vec<String>> {
    Some(canonical)
}

// ---------------------------------------------------------------------------
// the closed route table (D4)
// ---------------------------------------------------------------------------

/// One row of the closed developer-door table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DevRoute {
    pub method: &'static str,
    /// The router's matched template (`MatchedPath`), character for character.
    pub template: &'static str,
    pub scope: &'static str,
}

/// L1–L8 (ADR-0216 D4), L9–L19 (증보 D17), L20 (ADR-0222 증보 2026-12-22 K5), L21 and L22 (ADR-0236 D8).
/// The ONLY REST a developer token reaches; a pair not in this table is refused before any DB work. Keys are the route
/// template the router resolved, never the raw request path.
pub const DEV_ROUTE_TABLE: [DevRoute; 22] = [
    // L1 whoami
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/dev-access/self",
        scope: SCOPE_DEV_IDENTITY,
    },
    // L2 logout (this token / lineage only)
    DevRoute {
        method: "DELETE",
        template: "/v1/workspaces/{ws}/dev-access/self",
        scope: SCOPE_DEV_IDENTITY,
    },
    // L3 channels
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/channels",
        scope: SCOPE_DEV_CHANNELS_READ,
    },
    // L4 read
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/channels/{ch}/messages",
        scope: SCOPE_DEV_MESSAGES_READ,
    },
    // L5 read --thread
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies",
        scope: SCOPE_DEV_MESSAGES_READ,
    },
    // L6 post
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/channels/{ch}/messages",
        scope: SCOPE_DEV_MESSAGES_WRITE,
    },
    // L7 inbox (never marks read)
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/inbox",
        scope: SCOPE_DEV_INBOX_READ,
    },
    // L8 human MCP (#4661 mounts the route)
    DevRoute {
        method: "POST",
        template: "/v1/mcp/me",
        scope: SCOPE_DEV_IDENTITY,
    },
    // L9 search (증보 D20: the restriction narrows the searched range itself)
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/search/messages",
        scope: SCOPE_DEV_SEARCH,
    },
    // L10 · L11 react / unreact (증보 D21: a message outside the restriction is a missing one)
    DevRoute {
        method: "PUT",
        template: "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}",
        scope: SCOPE_DEV_REACTIONS_WRITE,
    },
    DevRoute {
        method: "DELETE",
        template: "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}",
        scope: SCOPE_DEV_REACTIONS_WRITE,
    },
    // L12 open (or find) a 1:1 DM (증보 D22). Never on a restricted token (D15).
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/dms",
        scope: SCOPE_DEV_DMS_OPEN,
    },
    // L13 one channel's read position, L14 one inbox item (증보 D23; never the read-alls)
    DevRoute {
        method: "PUT",
        template: "/v1/workspaces/{ws}/channels/{ch}/read-state",
        scope: SCOPE_DEV_READ_STATE_WRITE,
    },
    DevRoute {
        method: "PUT",
        template: "/v1/workspaces/{ws}/inbox/{item}/read",
        scope: SCOPE_DEV_READ_STATE_WRITE,
    },
    // L15–L18 (ADR-0216 D19). Editing, assignment and progress stay closed.
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/work-items",
        scope: SCOPE_DEV_WORK_READ,
    },
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/work-items/{number}",
        scope: SCOPE_DEV_WORK_READ,
    },
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/work-items",
        scope: SCOPE_DEV_WORK_WRITE,
    },
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/work-items/{number}/close",
        scope: SCOPE_DEV_WORK_WRITE,
    },
    // L19 the narrowed roster (증보 D28). The `…/members` alias stays off the table.
    DevRoute {
        method: "GET",
        template: "/v1/workspaces/{ws}/roster",
        scope: SCOPE_DEV_MEMBERS_READ,
    },
    // L20 progress on one's own work item (ADR-0222 증보 K5). The app's edit, progress and link
    // routes stay off the table.
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/work-items/{number}/report",
        scope: SCOPE_DEV_WORK_REPORT,
    },
    // L21 · L22 taking a project's work item and handing it on (ADR-0236 D8). The app's confirm, move,
    // release and stage routes stay off the table.
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/work-items/take",
        scope: SCOPE_DEV_WORK_REPORT,
    },
    DevRoute {
        method: "POST",
        template: "/v1/workspaces/{ws}/work-items/{number}/hand-off",
        scope: SCOPE_DEV_WORK_REPORT,
    },
];

/// The scope a developer token must carry for `method route_template`, or
/// `None` — refuse — for every pair not in [`DEV_ROUTE_TABLE`]. Exact match on
/// both: the method is the uppercase HTTP token (`HEAD`, `OPTIONS`, `PUT`,
/// `PATCH` and lowercase spellings are not in the table), and the template is
/// what the router matched, so a trailing slash, a case variant or a static
/// sibling of `{ch}` never resolves to a row.
pub fn required_dev_scope(method: &str, route_template: &str) -> Option<&'static str> {
    DEV_ROUTE_TABLE
        .iter()
        .find(|route| route.method == method && route.template == route_template)
        .map(|route| route.scope)
}

// ---------------------------------------------------------------------------
// input validation (the route uses the same functions for its 400s)
// ---------------------------------------------------------------------------

/// Why an issuance refused. `InvalidInput` names the field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DevIssueError {
    /// The member is not a human (an agent member, D2 / R21 d).
    #[error("developer tokens are for human members only")]
    NotHuman,
    /// The member's role is not admitted by the policy (or the member is not an
    /// active member at all).
    #[error("developer access is not allowed for this member")]
    PolicyDenied,
    /// One or more requested scopes are disabled by the workspace scope cap
    /// (400 `dev_scope_capped`, ADR-0216 증보 D16).
    #[error("requested scope is disabled by workspace policy")]
    ScopeCapped,
    /// The scope set breaks the 증보 D15 combination rules (400 `dev_scope_combination`).
    #[error("invalid scope combination")]
    ScopeCombination,
    /// A scope outside the member's role ceiling — a guest asking for more than 「읽기」
    /// (400 `dev_scope_denied`, 증보 D29).
    #[error("requested scope is not available to this member's role")]
    RoleScopeDenied,
    /// The project does not exist, or the member is not in it now: one answer (ADR-0236 D9).
    #[error("project not found")]
    ProjectNotFound,
    /// 20 live cards / 10 live login lineages already (409 `dev_credential_limit`).
    #[error("developer credential limit reached")]
    LimitReached,
    #[error("invalid {0}")]
    InvalidInput(&'static str),
}

fn has_control_character(value: &str) -> bool {
    value.chars().any(char::is_control)
}

fn contains_dev_envelope_material(value: &str) -> bool {
    let lowered = value.to_ascii_lowercase();
    lowered.contains(&format!("{DEV_TOKEN_PREFIX}."))
        || lowered.contains(&format!("{DEV_REFRESH_PREFIX}."))
}

fn bounded_text(raw: &str, max_chars: usize, field: &'static str) -> Result<String, DevIssueError> {
    let value = raw.trim();
    let length = value.chars().count();
    if length == 0 || length > max_chars {
        return Err(DevIssueError::InvalidInput(field));
    }
    if has_control_character(value) {
        return Err(DevIssueError::InvalidInput(field));
    }
    // A pasted secret must not become a second, listable copy of itself.
    if contains_dev_envelope_material(value) {
        return Err(DevIssueError::InvalidInput(field));
    }
    Ok(value.to_string())
}

/// The token name: trimmed, 1..=80 characters, no control characters, no
/// developer-envelope material.
pub fn normalized_dev_label(raw: &str) -> Result<String, DevIssueError> {
    bounded_text(raw, MAX_LABEL_CHARS, "name")
}

/// Characters that change how a line of text *looks* without being visible
/// themselves: the zero-width and direction marks (U+200B..U+200F), the embedding
/// and override controls (U+202A..U+202E), the word joiner and invisible operators
/// (U+2060..U+2064), the isolates (U+2066..U+2069) and the byte-order mark
/// (U+FEFF). They are category Cf, so [`char::is_control`] does not see them.
fn is_display_spoofing_character(c: char) -> bool {
    matches!(
        c,
        '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

/// A login lineage's device name (chosen by the connecting side): absent or
/// blank is `None`; otherwise as [`normalized_dev_label`], and additionally free of
/// [`is_display_spoofing_character`]s. This name is what the consent screen shows
/// next to the server host so a person can tell their own terminal from a relayed
/// one (ADR-0216 D6 나, RFC 8628 §5.4): a name that can reorder or hide the text
/// around it defeats that comparison.
pub fn normalized_dev_device_name(raw: Option<&str>) -> Result<Option<String>, DevIssueError> {
    match raw {
        None => Ok(None),
        Some(value) if value.trim().is_empty() => Ok(None),
        Some(value) => {
            if value.chars().any(is_display_spoofing_character) {
                return Err(DevIssueError::InvalidInput("device_name"));
            }
            bounded_text(value, MAX_LABEL_CHARS, "device_name").map(Some)
        }
    }
}

/// A login lineage's client name: trimmed, 1..=200 characters.
pub fn normalized_dev_client(raw: &str) -> Result<String, DevIssueError> {
    bounded_text(raw, MAX_CLIENT_CHARS, "client")
}

/// The scope set to store. `None` (omitted) is the 「읽기만」 preset. Otherwise
/// every entry must be one of [`DEV_SCOPES`] (trimmed, ASCII-lowercased);
/// [`DEV_SCOPE_SEARCH_RESERVED`] and unknown names are refused.
/// [`SCOPE_DEV_IDENTITY`] is always added. The result is de-duplicated and in
/// [`DEV_SCOPES`] order, so equal grants store equal arrays.
pub fn normalized_dev_scopes(raw: Option<&[String]>) -> Result<Vec<String>, DevIssueError> {
    let requested: Vec<String> = match raw {
        None => DEV_READ_ONLY_SCOPES.iter().map(|s| s.to_string()).collect(),
        Some(values) => values
            .iter()
            .map(|value| value.trim().to_ascii_lowercase())
            .collect(),
    };
    for scope in &requested {
        if !DEV_SCOPES.contains(&scope.as_str()) {
            return Err(DevIssueError::InvalidInput("scopes"));
        }
    }
    Ok(DEV_SCOPES
        .iter()
        .filter(|scope| **scope == SCOPE_DEV_IDENTITY || requested.iter().any(|r| r == *scope))
        .map(|scope| scope.to_string())
        .collect())
}

/// The channel restriction: `None` = unrestricted; otherwise 1..=50 distinct
/// ids (duplicates collapse, first occurrence kept). Membership is the route's
/// check, against the maker's current channels.
pub fn normalized_dev_channel_ids(
    raw: Option<&[Uuid]>,
) -> Result<Option<Vec<Uuid>>, DevIssueError> {
    let Some(values) = raw else {
        return Ok(None);
    };
    let mut ids: Vec<Uuid> = Vec::with_capacity(values.len());
    for id in values {
        if !ids.contains(id) {
            ids.push(*id);
        }
    }
    if ids.is_empty() || ids.len() > MAX_CHANNEL_IDS {
        return Err(DevIssueError::InvalidInput("channel_ids"));
    }
    Ok(Some(ids))
}

/// A card's lifetime in days: omitted is [`DEFAULT_CARD_DAYS`]; otherwise
/// 1..=[`MAX_LIFETIME_DAYS`].
pub fn validated_dev_card_days(raw: Option<i64>) -> Result<i64, DevIssueError> {
    let days = raw.unwrap_or(DEFAULT_CARD_DAYS);
    if !(1..=MAX_LIFETIME_DAYS).contains(&days) {
        return Err(DevIssueError::InvalidInput("expires_in_days"));
    }
    Ok(days)
}

// ---------------------------------------------------------------------------
// identity, resolution, use (the door)
// ---------------------------------------------------------------------------

/// A resolved developer token. Carries no secret and no hash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevIdentity {
    pub token_id: Uuid,
    pub member_id: Uuid,
    pub workspace_id: Uuid,
    /// `Card` or `Access` — the door never resolves a refresh.
    pub form: DevForm,
    pub scopes: Vec<String>,
    /// The restriction as issued. The route re-intersects it with the member's
    /// CURRENT channels on every request (D4) — never trust it alone.
    pub channel_ids: Option<Vec<Uuid>>,
    /// The one project this connection reaches (ADR-0236 D9), as issued: whether its owner is still in it
    /// is asked by every read of a work item. `None` reaches no project, never every project.
    pub project_id: Option<Uuid>,
    /// `workspace_membership.role` as of resolution.
    pub role: String,
    /// The login lineage of an access token; `None` for a card.
    pub session_id: Option<Uuid>,
    pub label: String,
    pub tool: Option<String>,
    pub client: Option<String>,
    pub device_name: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub last_used_at_ms: Option<i64>,
    pub lineage_expires_at_ms: Option<i64>,
}

impl DevIdentity {
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|granted| granted == scope)
    }
}

/// Outcome of the door lookup. Every failure to identify — no row, wrong
/// workspace, wrong form, revoked, expired, suspended or removed member, not a
/// human — is the one `Unknown`, so the route answers all of them with the
/// same 401 bytes. Only a live credential whose role the policy refuses is told
/// apart (`PolicyDenied` → 403), because its holder already proved the secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevResolution {
    Active(DevIdentity),
    PolicyDenied(DevIdentity),
    Unknown,
}

const RESOLVE_DEV_TOKEN_SQL: &str = "SELECT t.id, t.actor_member_id, t.scopes, t.dev_form, \
            t.dev_channel_ids, t.dev_project_id, t.session_id, t.label, t.dev_tool, t.dev_client, \
            t.dev_device_name, \
            (EXTRACT(EPOCH FROM t.created_at) * 1000)::bigint AS created_at_ms, \
            (EXTRACT(EPOCH FROM t.expires_at) * 1000)::bigint AS expires_at_ms, \
            (EXTRACT(EPOCH FROM t.last_used_at) * 1000)::bigint AS last_used_at_ms, \
            (EXTRACT(EPOCH FROM t.dev_lineage_expires_at) * 1000)::bigint \
              AS lineage_expires_at_ms, \
            wm.role::text AS role \
       FROM token t \
       JOIN member m \
         ON m.id = t.actor_member_id \
        AND m.workspace_id = t.workspace_id \
       JOIN workspace_membership wm \
         ON wm.workspace_id = m.workspace_id \
        AND wm.member_id = m.id \
      WHERE t.workspace_id = $1 \
        AND t.kind = 'dev' \
        AND t.dev_form IN ('card', 'access') \
        AND t.token_hash = digest($2::text, 'sha256') \
        AND t.revoked_at IS NULL \
        AND t.expires_at > now() \
        AND m.kind = 'human' \
        AND m.status = 'active' \
        AND m.deleted_at IS NULL \
      LIMIT 1";

/// The door's lookup. SELECT only — the caller rate-limits between this and
/// [`finalize_dev_use_in_tx`] so a 429 flood cannot amplify DB writes (the
/// Agent Port order).
///
/// `conn` must carry the GUC of the workspace the envelope claims
/// ([`dev_token_workspace_id`]); a token of workspace A is `Unknown` under B.
pub async fn resolve_dev_token_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    raw: &str,
    policy: DevAccessPolicy,
) -> Result<DevResolution, sqlx::Error> {
    resolve_dev_token_with_policy_in_tx(
        conn,
        workspace_id,
        raw,
        &WorkspaceDevAccessPolicy::uncapped(policy),
    )
    .await
}

/// [`resolve_dev_token_in_tx`] against the workspace's stored policy: the switch and
/// 「게스트의 연결 허용」 together ([`WorkspaceDevAccessPolicy::admits_role`]).
pub async fn resolve_dev_token_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    raw: &str,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<DevResolution, sqlx::Error> {
    let row = sqlx::query(RESOLVE_DEV_TOKEN_SQL)
        .bind(workspace_id)
        .bind(raw)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(DevResolution::Unknown);
    };
    let form_label: String = row.try_get("dev_form")?;
    let Some(form) = DevForm::from_db_label(&form_label) else {
        return Ok(DevResolution::Unknown);
    };
    let identity = DevIdentity {
        token_id: row.try_get("id")?,
        member_id: row.try_get("actor_member_id")?,
        workspace_id,
        form,
        scopes: row.try_get("scopes")?,
        channel_ids: row.try_get("dev_channel_ids")?,
        project_id: row.try_get("dev_project_id")?,
        role: row.try_get("role")?,
        session_id: row.try_get("session_id")?,
        label: row.try_get("label")?,
        tool: row.try_get("dev_tool")?,
        client: row.try_get("dev_client")?,
        device_name: row.try_get("dev_device_name")?,
        created_at_ms: row.try_get("created_at_ms")?,
        expires_at_ms: row.try_get("expires_at_ms")?,
        last_used_at_ms: row.try_get("last_used_at_ms")?,
        lineage_expires_at_ms: row.try_get("lineage_expires_at_ms")?,
    };
    // D3 · 증보 D29: judged on every use, not only at issuance.
    if !ws_policy.admits_role(&identity.role) {
        return Ok(DevResolution::PolicyDenied(identity));
    }
    Ok(DevResolution::Active(identity))
}

/// `last_used_at` at most once a minute, re-checking every predicate of
/// [`RESOLVE_DEV_TOKEN_SQL`] plus the policy's role (READ COMMITTED gives this
/// statement a fresh snapshot, so a revoke/expiry/suspension/demotion that
/// committed after the SELECT fails it).
const FINALIZE_DEV_USE_SQL: &str = "UPDATE token t \
        SET last_used_at = now() \
       FROM member m, workspace_membership wm \
      WHERE t.id = $1 \
        AND t.workspace_id = $2 \
        AND t.actor_member_id = $3 \
        AND t.kind = 'dev' \
        AND t.dev_form IN ('card', 'access') \
        AND t.revoked_at IS NULL \
        AND t.expires_at > now() \
        AND (t.last_used_at IS NULL OR t.last_used_at <= now() - interval '60 seconds') \
        AND m.id = t.actor_member_id \
        AND m.workspace_id = t.workspace_id \
        AND m.kind = 'human' \
        AND m.status = 'active' \
        AND m.deleted_at IS NULL \
        AND wm.workspace_id = m.workspace_id \
        AND wm.member_id = m.id \
        AND wm.role::text = ANY($4::text[]) \
        AND wm.role::text = $5";

/// The same predicates without the throttle, share-locking the row: tells "used
/// within the minute" (alive → `true`) from "ended since the SELECT" (`false`).
const CONFIRM_DEV_USE_SQL: &str = "SELECT t.id \
       FROM token t \
       JOIN member m \
         ON m.id = t.actor_member_id \
        AND m.workspace_id = t.workspace_id \
       JOIN workspace_membership wm \
         ON wm.workspace_id = m.workspace_id \
        AND wm.member_id = m.id \
      WHERE t.id = $1 \
        AND t.workspace_id = $2 \
        AND t.actor_member_id = $3 \
        AND t.kind = 'dev' \
        AND t.dev_form IN ('card', 'access') \
        AND t.revoked_at IS NULL \
        AND t.expires_at > now() \
        AND m.kind = 'human' \
        AND m.status = 'active' \
        AND m.deleted_at IS NULL \
        AND wm.role::text = ANY($4::text[]) \
        AND wm.role::text = $5 \
        FOR SHARE OF t";

/// Commit one admitted use: the conditional `last_used_at` touch (≤ once a
/// minute) and a re-check of every door predicate. `false` when the token was
/// revoked or expired, or its member suspended, removed or demoted out of the
/// policy, after [`resolve_dev_token_in_tx`] — the caller then answers the same
/// 401 as an unknown token. One row: it takes no sweep lock (#3109).
pub async fn finalize_dev_use_in_tx(
    conn: &mut PgConnection,
    identity: &DevIdentity,
    policy: DevAccessPolicy,
) -> Result<bool, sqlx::Error> {
    finalize_dev_use_with_policy_in_tx(conn, identity, &WorkspaceDevAccessPolicy::uncapped(policy))
        .await
}

/// [`finalize_dev_use_in_tx`] against the workspace's stored policy. The role must also
/// still be **the role the door judged** (`identity.role`): the scopes this request carries
/// were cut to that role's ceiling, so a role change that committed after the lookup (a
/// member turned guest, by any path) fails this and the request is not admitted (증보 D29).
pub async fn finalize_dev_use_with_policy_in_tx(
    conn: &mut PgConnection,
    identity: &DevIdentity,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<bool, sqlx::Error> {
    let roles = ws_policy.admitted_role_vec();
    let touched = sqlx::query(FINALIZE_DEV_USE_SQL)
        .bind(identity.token_id)
        .bind(identity.workspace_id)
        .bind(identity.member_id)
        .bind(&roles)
        .bind(&identity.role)
        .execute(&mut *conn)
        .await?;
    if touched.rows_affected() == 1 {
        return Ok(true);
    }
    let alive = sqlx::query(CONFIRM_DEV_USE_SQL)
        .bind(identity.token_id)
        .bind(identity.workspace_id)
        .bind(identity.member_id)
        .bind(&roles)
        .bind(&identity.role)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(alive.is_some())
}

// ---------------------------------------------------------------------------
// current-password re-check (D6 가-2)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasswordCheck {
    Ok,
    Mismatch,
    /// No `human` row, or no password set (SSO-only).
    NoPassword,
}

/// `FOR SHARE` is the point, not decoration: a password change takes `FOR
/// UPDATE` on this row before it rewrites the hash and sweeps every token
/// (`change_own_password_in_tx`). Sharing it here makes an issuance and a
/// change serialize — the issuance either commits its card before the change's
/// sweep (which then revokes it) or reads the new hash and is refused. Without
/// it, a card verified against the old password could commit after the sweep
/// and outlive the change (T14).
const VERIFY_CURRENT_PASSWORD_SQL: &str = "SELECT \
            (h.password_hash IS NOT NULL AND h.password_hash <> '') AS has_password, \
            momo_password_verify($3, h.password_hash) AS password_ok \
       FROM human h \
      WHERE h.member_id = $1 \
        AND h.workspace_id = $2 \
        FOR SHARE";

/// Re-check the caller's current password with the verifier the password
/// change uses (`momo_password_verify`).
pub async fn verify_current_password_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    current_password: &str,
) -> Result<PasswordCheck, sqlx::Error> {
    let row = sqlx::query(VERIFY_CURRENT_PASSWORD_SQL)
        .bind(member_id)
        .bind(workspace_id)
        .bind(current_password)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(PasswordCheck::NoPassword);
    };
    if !row.try_get::<bool, _>("has_password")? {
        return Ok(PasswordCheck::NoPassword);
    }
    if row.try_get::<Option<bool>, _>("password_ok")? != Some(true) {
        return Ok(PasswordCheck::Mismatch);
    }
    Ok(PasswordCheck::Ok)
}

// ---------------------------------------------------------------------------
// issuance
// ---------------------------------------------------------------------------

/// A card to issue (D6 가). The route has already re-checked the password,
/// share-locked membership state and checked channel membership.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDevCard {
    pub label: String,
    pub tool: DevTool,
    pub scopes: Vec<String>,
    pub channel_ids: Option<Vec<Uuid>>,
    /// 1..=90.
    pub expires_in_days: i64,
}

/// The one-time output of a card issuance. `secret` is the envelope — it goes
/// into the 201 response and nowhere else.
#[derive(Clone, PartialEq, Eq)]
pub struct IssuedDevCard {
    pub id: Uuid,
    pub secret: String,
    pub label: String,
    pub tool: DevTool,
    pub scopes: Vec<String>,
    pub channel_ids: Option<Vec<Uuid>>,
    pub project_id: Option<Uuid>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}

impl std::fmt::Debug for IssuedDevCard {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("IssuedDevCard")
            .field("id", &self.id)
            .field("secret", &"<redacted>")
            .field("label", &self.label)
            .field("tool", &self.tool)
            .field("scopes", &self.scopes)
            .field("channel_ids", &self.channel_ids)
            .field("project_id", &self.project_id)
            .field("created_at_ms", &self.created_at_ms)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

/// A login session to open (D6 나). HTTP exposure is #4700.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDevLogin {
    pub label: String,
    pub tool: DevTool,
    pub client: String,
    pub device_name: Option<String>,
    pub scopes: Vec<String>,
    pub channel_ids: Option<Vec<Uuid>>,
}

/// A fresh access/refresh pair of one lineage. The two envelopes are redacted
/// from `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct IssuedDevLogin {
    pub session_id: Uuid,
    pub member_id: Uuid,
    pub access_token_id: Uuid,
    pub refresh_token_id: Uuid,
    pub access: String,
    pub refresh: String,
    pub scopes: Vec<String>,
    pub access_expires_at_ms: i64,
    pub refresh_expires_at_ms: i64,
    pub lineage_expires_at_ms: i64,
}

impl std::fmt::Debug for IssuedDevLogin {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("IssuedDevLogin")
            .field("session_id", &self.session_id)
            .field("member_id", &self.member_id)
            .field("access_token_id", &self.access_token_id)
            .field("refresh_token_id", &self.refresh_token_id)
            .field("access", &"<redacted>")
            .field("refresh", &"<redacted>")
            .field("scopes", &self.scopes)
            .field("access_expires_at_ms", &self.access_expires_at_ms)
            .field("refresh_expires_at_ms", &self.refresh_expires_at_ms)
            .field("lineage_expires_at_ms", &self.lineage_expires_at_ms)
            .finish()
    }
}

/// Per-member issuance queue: the live-count check and the INSERT of two
/// concurrent issuances cannot interleave. Its own key, so it never waits on
/// (or holds up) the #3109 sweep queue.
const DEV_ISSUE_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock( \
       hashtextextended('dev-issue:' || $1::text || ':' || $2::text, 0))";

const ISSUER_SQL: &str = "SELECT m.kind::text AS kind, \
            (m.status = 'active' AND m.deleted_at IS NULL) AS active, \
            wm.role::text AS role \
       FROM member m \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = m.workspace_id \
        AND wm.member_id = m.id \
      WHERE m.workspace_id = $1 \
        AND m.id = $2";

const COUNT_LIVE_CARDS_SQL: &str = "SELECT COUNT(*)::bigint \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'dev' \
        AND dev_form = 'card' \
        AND revoked_at IS NULL \
        AND expires_at > now()";

/// A lineage is live while its refresh half is (it can still rotate).
const COUNT_LIVE_LINEAGES_SQL: &str = "SELECT COUNT(DISTINCT session_id)::bigint \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'dev' \
        AND dev_form = 'refresh' \
        AND revoked_at IS NULL \
        AND expires_at > now()";

/// How many login lineages the member holds right now (a lineage is live while
/// its refresh half is), by the same predicate [`issue_dev_login_in_tx`] enforces
/// [`MAX_LIVE_LINEAGES`] with.
///
/// This is a **courtesy look**, not the limit: it takes no lock, so the browser
/// approval (#4700) uses it only to refuse early — before it spends a current-password
/// attempt on a login that the exchange would be unable to open. The limit itself is
/// still judged again, under the per-member issuance lock, when the code is
/// redeemed.
pub async fn count_live_dev_lineages_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(COUNT_LIVE_LINEAGES_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_one(&mut *conn)
        .await
}

/// `expires_at` is `now()` plus whole seconds: the same transaction timestamp
/// `created_at` defaults to, and no calendar arithmetic (migration 152 measures
/// the 90-day cap in hours so a DST boundary cannot move it).
const INSERT_DEV_CARD_SQL: &str = "INSERT INTO token \
       (workspace_id, kind, actor_member_id, token_hash, scopes, label, expires_at, \
        created_by, dev_form, dev_tool, dev_channel_ids, dev_project_id) \
     VALUES ($1, 'dev', $2, digest($3::text, 'sha256'), $4, $5, \
             now() + ($6::bigint * interval '1 second'), \
             $2, 'card', $7, $8, $9) \
     RETURNING id, \
               (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at_ms, \
               (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms";

/// One half of a NEW lineage. Both halves are inserted in the same transaction,
/// so `now()` — and therefore the lineage cap — is identical on both.
const INSERT_DEV_LOGIN_HALF_SQL: &str = "INSERT INTO token \
       (workspace_id, kind, actor_member_id, token_hash, scopes, label, expires_at, \
        created_by, session_id, dev_form, dev_tool, dev_channel_ids, dev_client, \
        dev_device_name, dev_project_id, dev_lineage_expires_at) \
     VALUES ($1, 'dev', $2, digest($3::text, 'sha256'), $4, $5, \
             LEAST(now() + ($6::bigint * interval '1 second'), \
                   now() + ($7::bigint * interval '1 second')), \
             $2, $8, $9, $10, $11, $12, $13, $14, \
             now() + ($7::bigint * interval '1 second')) \
     RETURNING id, \
               (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               (EXTRACT(EPOCH FROM dev_lineage_expires_at) * 1000)::bigint \
                 AS lineage_expires_at_ms";

/// Who is asking, judged inside the issuing transaction: a human (R21 d, first
/// wall — the 152 trigger is the second), active, with a role the policy admits
/// (switch + 「게스트의 연결 허용」), asking for nothing above that role's ceiling (증보 D29).
async fn issuer_refusal(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    ws_policy: &WorkspaceDevAccessPolicy,
    scopes: &[String],
) -> Result<Option<DevIssueError>, sqlx::Error> {
    let row = sqlx::query(ISSUER_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(Some(DevIssueError::PolicyDenied));
    };
    let kind: String = row.try_get("kind")?;
    if kind != "human" {
        return Ok(Some(DevIssueError::NotHuman));
    }
    if !row.try_get::<bool, _>("active")? {
        return Ok(Some(DevIssueError::PolicyDenied));
    }
    let Some(role) = row.try_get::<Option<String>, _>("role")? else {
        return Ok(Some(DevIssueError::PolicyDenied));
    };
    if !ws_policy.admits_role(&role) {
        return Ok(Some(DevIssueError::PolicyDenied));
    }
    if !dev_role_allows_scopes(&role, scopes) {
        return Ok(Some(DevIssueError::RoleScopeDenied));
    }
    Ok(None)
}

async fn lock_dev_issuance(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(DEV_ISSUE_LOCK_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Issue one card (D2, D6 가). Judges, in this transaction: the member is a
/// human, active, and admitted by `policy`; fewer than [`MAX_LIVE_CARDS`] live
/// cards (serialized per member). The inputs are re-validated here as well.
pub async fn issue_dev_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    card: &NewDevCard,
    policy: DevAccessPolicy,
) -> Result<Result<IssuedDevCard, DevIssueError>, sqlx::Error> {
    issue_dev_card_with_policy_in_tx(
        conn,
        workspace_id,
        member_id,
        card,
        &WorkspaceDevAccessPolicy::uncapped(policy),
    )
    .await
}

/// Issue one card against a workspace's full policy (switch + scope ceiling), reaching no project.
/// Refuses with [`DevIssueError::ScopeCapped`] when any requested scope is
/// outside `ws_policy`'s allowed scope cap (ADR-0216 증보 D16).
pub async fn issue_dev_card_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    card: &NewDevCard,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<Result<IssuedDevCard, DevIssueError>, sqlx::Error> {
    issue_dev_card_scoped_in_tx(conn, workspace_id, member_id, card, None, ws_policy).await
}

/// What a connection narrowed to `project` must be, whoever asks for it: no channel restriction beside it,
/// only [`DEV_PROJECT_SCOPES`], and an owner who is in the project now (ADR-0236 D9).
pub(crate) async fn project_refusal(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    project: Option<Uuid>,
    scopes: &[String],
    channel_restricted: bool,
) -> Result<Option<DevIssueError>, sqlx::Error> {
    let Some(project) = project else {
        return Ok(None);
    };
    if channel_restricted || !dev_scopes_fit_project(scopes) {
        return Ok(Some(DevIssueError::ScopeCombination));
    }
    let seated = sees_project_in_tx(conn, workspace_id, project, member_id).await?;
    Ok((!seated).then_some(DevIssueError::ProjectNotFound))
}

/// [`issue_dev_card_with_policy_in_tx`] narrowed to `project` when there is one (ADR-0236 D9).
pub async fn issue_dev_card_scoped_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    card: &NewDevCard,
    project: Option<Uuid>,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<Result<IssuedDevCard, DevIssueError>, sqlx::Error> {
    let label = match normalized_dev_label(&card.label) {
        Ok(label) => label,
        Err(error) => return Ok(Err(error)),
    };
    let scopes = match normalized_dev_scopes(Some(&card.scopes)) {
        Ok(scopes) => scopes,
        Err(error) => return Ok(Err(error)),
    };
    let channel_ids = match normalized_dev_channel_ids(card.channel_ids.as_deref()) {
        Ok(ids) => ids,
        Err(error) => return Ok(Err(error)),
    };
    if !(1..=MAX_LIFETIME_DAYS).contains(&card.expires_in_days) {
        return Ok(Err(DevIssueError::InvalidInput("expires_in_days")));
    }
    if dev_scope_combination_error(&scopes, channel_ids.is_some()).is_some() {
        return Ok(Err(DevIssueError::ScopeCombination));
    }

    lock_dev_issuance(conn, workspace_id, member_id).await?;
    if let Some(refusal) = issuer_refusal(conn, workspace_id, member_id, ws_policy, &scopes).await?
    {
        return Ok(Err(refusal));
    }
    if !ws_policy.capped_scopes_for(&scopes).is_empty() {
        return Ok(Err(DevIssueError::ScopeCapped));
    }
    let restricted = channel_ids.is_some();
    if let Some(refusal) =
        project_refusal(conn, workspace_id, member_id, project, &scopes, restricted).await?
    {
        return Ok(Err(refusal));
    }
    let live_cards: i64 = sqlx::query_scalar(COUNT_LIVE_CARDS_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_one(&mut *conn)
        .await?;
    if live_cards >= MAX_LIVE_CARDS {
        return Ok(Err(DevIssueError::LimitReached));
    }

    let secret = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace_id)?;
    let row = sqlx::query(INSERT_DEV_CARD_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(&secret)
        .bind(&scopes)
        .bind(&label)
        .bind(card.expires_in_days * SECONDS_PER_DAY)
        .bind(card.tool.as_db_label())
        .bind(channel_ids.as_deref())
        .bind(project)
        .fetch_one(&mut *conn)
        .await?;
    Ok(Ok(IssuedDevCard {
        id: row.try_get("id")?,
        secret,
        label,
        tool: card.tool,
        scopes,
        channel_ids,
        project_id: project,
        created_at_ms: row.try_get("created_at_ms")?,
        expires_at_ms: row.try_get("expires_at_ms")?,
    }))
}

/// Open one login lineage (D2 「로그인 세션」): access (15 min) + refresh (30
/// idle days) sharing a fresh `session_id`, both capped at approval + 90 days.
/// Same judgements as [`issue_dev_card_in_tx`], with [`MAX_LIVE_LINEAGES`].
pub async fn issue_dev_login_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    login: &NewDevLogin,
    policy: DevAccessPolicy,
) -> Result<Result<IssuedDevLogin, DevIssueError>, sqlx::Error> {
    issue_dev_login_with_policy_in_tx(
        conn,
        workspace_id,
        member_id,
        login,
        &WorkspaceDevAccessPolicy::uncapped(policy),
    )
    .await
}

/// Open one login lineage against a workspace's full policy (switch + scope
/// ceiling), reaching no project. Refuses with [`DevIssueError::ScopeCapped`] when any approved
/// scope is outside `ws_policy`'s allowed scope cap (ADR-0216 증보 D16).
pub async fn issue_dev_login_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    login: &NewDevLogin,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<Result<IssuedDevLogin, DevIssueError>, sqlx::Error> {
    issue_dev_login_scoped_in_tx(conn, workspace_id, member_id, login, None, ws_policy).await
}

/// [`issue_dev_login_with_policy_in_tx`] narrowed to `project` when there is one. Both halves carry it, and
/// the database refuses a lineage whose tokens differ in it (migration 325).
pub async fn issue_dev_login_scoped_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    login: &NewDevLogin,
    project: Option<Uuid>,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<Result<IssuedDevLogin, DevIssueError>, sqlx::Error> {
    let label = match normalized_dev_label(&login.label) {
        Ok(label) => label,
        Err(error) => return Ok(Err(error)),
    };
    let client = match normalized_dev_client(&login.client) {
        Ok(client) => client,
        Err(error) => return Ok(Err(error)),
    };
    let device_name = match normalized_dev_device_name(login.device_name.as_deref()) {
        Ok(name) => name,
        Err(error) => return Ok(Err(error)),
    };
    let scopes = match normalized_dev_scopes(Some(&login.scopes)) {
        Ok(scopes) => scopes,
        Err(error) => return Ok(Err(error)),
    };
    let channel_ids = match normalized_dev_channel_ids(login.channel_ids.as_deref()) {
        Ok(ids) => ids,
        Err(error) => return Ok(Err(error)),
    };
    if dev_scope_combination_error(&scopes, channel_ids.is_some()).is_some() {
        return Ok(Err(DevIssueError::ScopeCombination));
    }

    lock_dev_issuance(conn, workspace_id, member_id).await?;
    if let Some(refusal) = issuer_refusal(conn, workspace_id, member_id, ws_policy, &scopes).await?
    {
        return Ok(Err(refusal));
    }
    if !ws_policy.capped_scopes_for(&scopes).is_empty() {
        return Ok(Err(DevIssueError::ScopeCapped));
    }
    let restricted = channel_ids.is_some();
    if let Some(refusal) =
        project_refusal(conn, workspace_id, member_id, project, &scopes, restricted).await?
    {
        return Ok(Err(refusal));
    }
    let live_lineages: i64 = sqlx::query_scalar(COUNT_LIVE_LINEAGES_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_one(&mut *conn)
        .await?;
    if live_lineages >= MAX_LIVE_LINEAGES {
        return Ok(Err(DevIssueError::LimitReached));
    }

    let session_id = Uuid::new_v4();
    let lineage_seconds = MAX_LIFETIME_DAYS * SECONDS_PER_DAY;
    let access = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace_id)?;
    let refresh = mint_dev_envelope(DEV_REFRESH_PREFIX, workspace_id)?;
    let mut inserted = Vec::with_capacity(2);
    for (raw, form, ttl_seconds) in [
        (&access, DevForm::Access, ACCESS_TTL_SECONDS),
        (
            &refresh,
            DevForm::Refresh,
            REFRESH_IDLE_DAYS * SECONDS_PER_DAY,
        ),
    ] {
        let row = sqlx::query(INSERT_DEV_LOGIN_HALF_SQL)
            .bind(workspace_id)
            .bind(member_id)
            .bind(raw.as_str())
            .bind(&scopes)
            .bind(&label)
            .bind(ttl_seconds)
            .bind(lineage_seconds)
            .bind(session_id)
            .bind(form.as_db_label())
            .bind(login.tool.as_db_label())
            .bind(channel_ids.as_deref())
            .bind(&client)
            .bind(device_name.as_deref())
            .bind(project)
            .fetch_one(&mut *conn)
            .await?;
        inserted.push((
            row.try_get::<Uuid, _>("id")?,
            row.try_get::<i64, _>("expires_at_ms")?,
            row.try_get::<i64, _>("lineage_expires_at_ms")?,
        ));
    }
    let (access_token_id, access_expires_at_ms, lineage_expires_at_ms) = inserted[0];
    let (refresh_token_id, refresh_expires_at_ms, _) = inserted[1];
    Ok(Ok(IssuedDevLogin {
        session_id,
        member_id,
        access_token_id,
        refresh_token_id,
        access,
        refresh,
        scopes,
        access_expires_at_ms,
        refresh_expires_at_ms,
        lineage_expires_at_ms,
    }))
}

// ---------------------------------------------------------------------------
// rotation (refresh) and reuse detection
// ---------------------------------------------------------------------------

/// What a presented refresh envelope resolved to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevRotation {
    /// The old pair is revoked and this is its successor (same lineage).
    Rotated(IssuedDevLogin),
    /// Unknown, not a refresh (an access or card envelope included), idle past
    /// 30 days, past the lineage cap, or the member is no longer an active
    /// human the policy admits. The route answers one 401.
    Invalid,
    /// The refresh was already revoked — rotated away (or ended): two parties
    /// hold the lineage. Every still-live row of it was revoked in this
    /// transaction (`revoked` rows; 0 when the lineage had already ended). The
    /// caller writes one audit row and **commits** — return this as `Ok` from
    /// the tenant closure and answer 401 afterwards; turning it into an error
    /// inside the closure rolls the revocation back (D2, R10).
    ReuseDetected {
        session_id: Uuid,
        member_id: Uuid,
        revoked: u64,
    },
}

/// Read-only first look: whose lineage is this? No lock yet — the sweep lock
/// must come before the first `token` row lock (#3109), and it is keyed by the
/// member this read finds. Everything is judged again under the locks.
const FIND_DEV_REFRESH_SQL: &str = "SELECT id, actor_member_id, session_id \
       FROM token \
      WHERE workspace_id = $1 \
        AND kind = 'dev' \
        AND dev_form = 'refresh' \
        AND token_hash = digest($2::text, 'sha256') \
      LIMIT 1";

/// THE developer-row lock: the named ids (revoked or not) plus every still-live
/// row of `lineage`, in ONE id-ordered acquisition — the `kind = 'dev'` sibling
/// of `token_store::LOCK_SESSION_ROWS_SQL`. Callers hold the member-wide sweep
/// lock first.
const LOCK_DEV_ROWS_SQL: &str = "SELECT id \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'dev' \
        AND ( \
              id = ANY($3::uuid[]) \
           OR ($4::uuid IS NOT NULL AND session_id = $4 AND revoked_at IS NULL) \
            ) \
      ORDER BY id \
        FOR UPDATE";

/// The presented refresh, judged again under the locks.
const JUDGE_LOCKED_REFRESH_SQL: &str = "SELECT \
            scopes, dev_project_id, \
            revoked_at IS NOT NULL AS revoked, \
            expires_at <= now() AS expired, \
            dev_lineage_expires_at <= now() AS lineage_over \
       FROM token \
      WHERE workspace_id = $1 \
        AND id = $2 \
        AND actor_member_id = $3 \
        AND kind = 'dev' \
        AND dev_form = 'refresh'";

/// Is the lineage owner still an active human, and with which role?
const ACTIVE_HUMAN_ROLE_SQL: &str = "SELECT wm.role::text \
       FROM member m \
       JOIN workspace_membership wm \
         ON wm.workspace_id = m.workspace_id \
        AND wm.member_id = m.id \
      WHERE m.workspace_id = $1 \
        AND m.id = $2 \
        AND m.kind = 'human' \
        AND m.status = 'active' \
        AND m.deleted_at IS NULL";

/// Every still-live row of one lineage — access and refresh together.
const REVOKE_DEV_LINEAGE_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'dev' \
        AND session_id = $3 \
        AND revoked_at IS NULL \
    RETURNING id";

/// One successor half, copied from the (locked) predecessor refresh in SQL so
/// the lineage cap, scopes, restriction, project, label, tool, client and device name
/// carry over exactly — no timestamp round-trips through Rust. The expiry is
/// `LEAST(now() + ttl, lineage cap)`: a rotation never mints past the cap (R5 c).
/// The new refresh records the rotation as the lineage's latest use.
const INSERT_DEV_SUCCESSOR_SQL: &str = "INSERT INTO token \
       (workspace_id, kind, actor_member_id, token_hash, scopes, label, expires_at, \
        created_by, session_id, last_used_at, dev_form, dev_tool, dev_channel_ids, dev_project_id, \
        dev_client, dev_device_name, dev_lineage_expires_at) \
     SELECT p.workspace_id, 'dev', p.actor_member_id, digest($3::text, 'sha256'), \
            p.scopes, p.label, \
            LEAST(now() + ($4::bigint * interval '1 second'), p.dev_lineage_expires_at), \
            p.actor_member_id, p.session_id, \
            CASE WHEN $5 = 'refresh' THEN now() END, \
            $5, p.dev_tool, p.dev_channel_ids, p.dev_project_id, p.dev_client, p.dev_device_name, \
            p.dev_lineage_expires_at \
       FROM token p \
      WHERE p.workspace_id = $1 \
        AND p.id = $2 \
        AND p.kind = 'dev' \
        AND p.dev_form = 'refresh' \
     RETURNING id, scopes, \
               (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               (EXTRACT(EPOCH FROM dev_lineage_expires_at) * 1000)::bigint \
                 AS lineage_expires_at_ms";

/// Take the member-wide sweep lock, then `ids` plus the live rows of `lineage`
/// in one id-ordered `FOR UPDATE`.
async fn lock_dev_rows_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    lineage: Option<Uuid>,
    ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    lock_member_wide_sweep_in_tx(conn, workspace_id, member_id).await?;
    let mut ordered = ids.to_vec();
    ordered.sort_unstable();
    ordered.dedup();
    sqlx::query(LOCK_DEV_ROWS_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(&ordered)
        .bind(lineage)
        .fetch_all(&mut *conn)
        .await?;
    Ok(())
}

async fn revoke_locked_dev_lineage(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
) -> Result<u64, sqlx::Error> {
    let rows = sqlx::query(REVOKE_DEV_LINEAGE_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(session_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.len() as u64)
}

/// Rotate one refresh envelope into a fresh pair of the same lineage.
///
/// Lock order: read the row (no lock) → member-wide sweep lock → the presented
/// row plus the lineage's live rows, id-ordered `FOR UPDATE` → judge again.
/// Two rotations of the same refresh therefore serialize: the second finds it
/// revoked, which is reuse — the whole lineage ends (the CLI serializes its own
/// refreshes for exactly this reason, D10). The partial unique indexes of 152
/// make "one live pair per lineage" a database fact as well.
pub async fn rotate_dev_refresh_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    raw_refresh: &str,
    policy: DevAccessPolicy,
) -> Result<DevRotation, sqlx::Error> {
    rotate_dev_refresh_with_policy_in_tx(
        conn,
        workspace_id,
        raw_refresh,
        &WorkspaceDevAccessPolicy::uncapped(policy),
    )
    .await
}

/// [`rotate_dev_refresh_in_tx`] against the workspace's stored policy: the switch and
/// 「게스트의 연결 허용」 admit the owner's role, and the lineage's scopes fit that role's
/// ceiling (a lineage opened by a member who is a guest now does not rotate, 증보 D29).
pub async fn rotate_dev_refresh_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    raw_refresh: &str,
    ws_policy: &WorkspaceDevAccessPolicy,
) -> Result<DevRotation, sqlx::Error> {
    let found = sqlx::query(FIND_DEV_REFRESH_SQL)
        .bind(workspace_id)
        .bind(raw_refresh)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(found) = found else {
        return Ok(DevRotation::Invalid);
    };
    let refresh_id: Uuid = found.try_get("id")?;
    let member_id: Uuid = found.try_get("actor_member_id")?;
    let Some(session_id) = found.try_get::<Option<Uuid>, _>("session_id")? else {
        return Ok(DevRotation::Invalid);
    };

    lock_dev_rows_in_tx(
        conn,
        workspace_id,
        member_id,
        Some(session_id),
        &[refresh_id],
    )
    .await?;

    let judged = sqlx::query(JUDGE_LOCKED_REFRESH_SQL)
        .bind(workspace_id)
        .bind(refresh_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(judged) = judged else {
        return Ok(DevRotation::Invalid);
    };
    // Reuse first: a spent refresh is evidence of a second holder even when it
    // has since expired.
    if judged.try_get::<bool, _>("revoked")? {
        let revoked = revoke_locked_dev_lineage(conn, workspace_id, member_id, session_id).await?;
        return Ok(DevRotation::ReuseDetected {
            session_id,
            member_id,
            revoked,
        });
    }
    if judged.try_get::<bool, _>("expired")? {
        return Ok(DevRotation::Invalid);
    }
    if judged.try_get::<bool, _>("lineage_over")? {
        return Ok(DevRotation::Invalid);
    }
    let role: Option<String> = sqlx::query_scalar(ACTIVE_HUMAN_ROLE_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(role) = role else {
        return Ok(DevRotation::Invalid);
    };
    if !ws_policy.admits_role(&role) {
        return Ok(DevRotation::Invalid);
    }
    let lineage_scopes: Vec<String> = judged.try_get("scopes")?;
    if !dev_role_allows_scopes(&role, &lineage_scopes) {
        return Ok(DevRotation::Invalid);
    }
    // ADR-0236 D9: an owner who left the project does not refresh its connection. Nothing is spent, so the
    // same refresh works again once they are back in it, until it expires.
    if let Some(project) = judged.try_get::<Option<Uuid>, _>("dev_project_id")? {
        if !sees_project_in_tx(conn, workspace_id, project, member_id).await? {
            return Ok(DevRotation::Invalid);
        }
    }

    // The old pair first: the unique indexes refuse a second live pair.
    revoke_locked_dev_lineage(conn, workspace_id, member_id, session_id).await?;

    let access = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace_id)?;
    let refresh = mint_dev_envelope(DEV_REFRESH_PREFIX, workspace_id)?;
    let mut inserted = Vec::with_capacity(2);
    for (raw, form, ttl_seconds) in [
        (&access, DevForm::Access, ACCESS_TTL_SECONDS),
        (
            &refresh,
            DevForm::Refresh,
            REFRESH_IDLE_DAYS * SECONDS_PER_DAY,
        ),
    ] {
        let row = sqlx::query(INSERT_DEV_SUCCESSOR_SQL)
            .bind(workspace_id)
            .bind(refresh_id)
            .bind(raw.as_str())
            .bind(ttl_seconds)
            .bind(form.as_db_label())
            .fetch_one(&mut *conn)
            .await?;
        inserted.push((
            row.try_get::<Uuid, _>("id")?,
            row.try_get::<Vec<String>, _>("scopes")?,
            row.try_get::<i64, _>("expires_at_ms")?,
            row.try_get::<i64, _>("lineage_expires_at_ms")?,
        ));
    }
    let (refresh_token_id, _, refresh_expires_at_ms, _) = inserted.pop().expect("refresh row");
    let (access_token_id, scopes, access_expires_at_ms, lineage_expires_at_ms) =
        inserted.pop().expect("access row");
    Ok(DevRotation::Rotated(IssuedDevLogin {
        session_id,
        member_id,
        access_token_id,
        refresh_token_id,
        access,
        refresh,
        scopes,
        access_expires_at_ms,
        refresh_expires_at_ms,
        lineage_expires_at_ms,
    }))
}

// ---------------------------------------------------------------------------
// list (D6 가-4)
// ---------------------------------------------------------------------------

/// One row of the credential list: a card, or a login lineage (`id` is its
/// `session_id`). No secret, no hash, no channel ids — only whether a
/// restriction exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevCredentialRecord {
    pub id: Uuid,
    pub member_id: Uuid,
    /// [`DEV_CREDENTIAL_KIND_CARD`] or [`DEV_CREDENTIAL_KIND_SESSION`].
    pub kind: &'static str,
    pub label: String,
    pub tool: Option<String>,
    pub scopes: Vec<String>,
    /// Subset of `scopes` currently blocked by the workspace cap or the owner's role ceiling,
    /// computed with [`WorkspaceDevAccessPolicy::blocked_scopes_for_role`] so it matches
    /// `GET …/dev-access/self` (`cappedScopes`).
    pub capped_scopes: Vec<String>,
    pub channel_restricted: bool,
    /// Which project, for the owner alone: a route shows anyone else only that there is one (ADR-0236 D9).
    pub project_id: Option<Uuid>,
    pub device_name: Option<String>,
    /// Card: issuance. Lineage: approval (its cap minus 90 days).
    pub created_at_ms: i64,
    /// Lineage: the later of its last rotation and its live access's last use.
    pub last_used_at_ms: Option<i64>,
    /// Card: its expiry. Lineage: its live refresh's (idle or cap).
    pub expires_at_ms: i64,
    pub lineage_expires_at_ms: Option<i64>,
}

/// Which credentials to list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevListScope {
    /// One member's (the route uses it for "mine").
    Member(Uuid),
    /// The whole workspace (`?scope=all`, owner/admin — the route's check).
    All,
}

/// Live cards ∪ live lineages (one row per lineage: its live refresh, with the
/// live access joined for the last use and the owner's current workspace role
/// joined for `capped_scopes`). `$2` NULL = the whole workspace.
const LIST_DEV_CREDENTIALS_SQL: &str = "SELECT t.id, t.actor_member_id, 'card' AS kind, \
            t.label, t.dev_tool, t.scopes, \
            wm.role::text AS owner_role, \
            (t.dev_channel_ids IS NOT NULL) AS channel_restricted, t.dev_project_id, \
            t.dev_device_name, \
            (EXTRACT(EPOCH FROM t.created_at) * 1000)::bigint AS created_at_ms, \
            (EXTRACT(EPOCH FROM t.last_used_at) * 1000)::bigint AS last_used_at_ms, \
            (EXTRACT(EPOCH FROM t.expires_at) * 1000)::bigint AS expires_at_ms, \
            NULL::bigint AS lineage_expires_at_ms \
       FROM token t \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = t.workspace_id \
        AND wm.member_id = t.actor_member_id \
      WHERE t.workspace_id = $1 \
        AND ($2::uuid IS NULL OR t.actor_member_id = $2) \
        AND t.kind = 'dev' \
        AND t.dev_form = 'card' \
        AND t.revoked_at IS NULL \
        AND t.expires_at > now() \
     UNION ALL \
     SELECT r.session_id AS id, r.actor_member_id, 'session' AS kind, \
            r.label, r.dev_tool, r.scopes, \
            wm.role::text AS owner_role, \
            (r.dev_channel_ids IS NOT NULL) AS channel_restricted, r.dev_project_id, \
            r.dev_device_name, \
            (EXTRACT(EPOCH FROM (r.dev_lineage_expires_at - interval '2160 hours')) * 1000)::bigint \
              AS created_at_ms, \
            (EXTRACT(EPOCH FROM GREATEST(r.last_used_at, a.last_used_at)) * 1000)::bigint \
              AS last_used_at_ms, \
            (EXTRACT(EPOCH FROM r.expires_at) * 1000)::bigint AS expires_at_ms, \
            (EXTRACT(EPOCH FROM r.dev_lineage_expires_at) * 1000)::bigint \
              AS lineage_expires_at_ms \
       FROM token r \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = r.workspace_id \
        AND wm.member_id = r.actor_member_id \
       LEFT JOIN token a \
         ON a.workspace_id = r.workspace_id \
        AND a.session_id = r.session_id \
        AND a.kind = 'dev' \
        AND a.dev_form = 'access' \
        AND a.revoked_at IS NULL \
      WHERE r.workspace_id = $1 \
        AND ($2::uuid IS NULL OR r.actor_member_id = $2) \
        AND r.kind = 'dev' \
        AND r.dev_form = 'refresh' \
        AND r.revoked_at IS NULL \
        AND r.expires_at > now() \
      ORDER BY created_at_ms DESC, id DESC";

pub async fn list_dev_credentials_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    scope: DevListScope,
) -> Result<Vec<DevCredentialRecord>, sqlx::Error> {
    let ws_policy = load_workspace_dev_access_policy_in_tx(conn, workspace_id).await?;
    let member = match scope {
        DevListScope::Member(member_id) => Some(member_id),
        DevListScope::All => None,
    };
    let rows = sqlx::query(LIST_DEV_CREDENTIALS_SQL)
        .bind(workspace_id)
        .bind(member)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(|row| {
            let kind: String = row.try_get("kind")?;
            let scopes: Vec<String> = row.try_get("scopes")?;
            let owner_role: Option<String> = row.try_get("owner_role")?;
            let capped_scopes =
                ws_policy.blocked_scopes_for_role(&scopes, owner_role.as_deref().unwrap_or(""));
            Ok(DevCredentialRecord {
                id: row.try_get("id")?,
                member_id: row.try_get("actor_member_id")?,
                kind: if kind == DEV_CREDENTIAL_KIND_CARD {
                    DEV_CREDENTIAL_KIND_CARD
                } else {
                    DEV_CREDENTIAL_KIND_SESSION
                },
                label: row.try_get("label")?,
                tool: row.try_get("dev_tool")?,
                scopes,
                capped_scopes,
                channel_restricted: row.try_get("channel_restricted")?,
                project_id: row.try_get("dev_project_id")?,
                device_name: row.try_get("dev_device_name")?,
                created_at_ms: row.try_get("created_at_ms")?,
                last_used_at_ms: row.try_get("last_used_at_ms")?,
                expires_at_ms: row.try_get("expires_at_ms")?,
                lineage_expires_at_ms: row.try_get("lineage_expires_at_ms")?,
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// revocation (D7)
// ---------------------------------------------------------------------------

const CARD_OWNER_SQL: &str = "SELECT actor_member_id \
       FROM token \
      WHERE workspace_id = $1 \
        AND id = $2 \
        AND kind = 'dev' \
        AND dev_form = 'card'";

const LINEAGE_OWNER_SQL: &str = "SELECT actor_member_id \
       FROM token \
      WHERE workspace_id = $1 \
        AND session_id = $2 \
        AND kind = 'dev' \
        AND dev_form IN ('access', 'refresh') \
      LIMIT 1";

/// Who owns the credential `id` names: a card's token id, or a lineage's
/// `session_id` (the list's ids). Revoked and expired ones are found too, so a
/// repeated DELETE stays 200. A lineage reports [`DevForm::Refresh`] (it is not
/// a card). `None` for anything else — including another workspace's id, which
/// RLS and the `workspace_id` predicate both hide.
pub async fn dev_credential_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    id: Uuid,
) -> Result<Option<(Uuid, DevForm)>, sqlx::Error> {
    let card: Option<Uuid> = sqlx::query_scalar(CARD_OWNER_SQL)
        .bind(workspace_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?;
    if let Some(owner) = card {
        return Ok(Some((owner, DevForm::Card)));
    }
    let lineage: Option<Uuid> = sqlx::query_scalar(LINEAGE_OWNER_SQL)
        .bind(workspace_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(lineage.map(|owner| (owner, DevForm::Refresh)))
}

const DEV_CREDENTIAL_TO_PROJECT_SQL: &str = "SELECT EXISTS (SELECT 1 FROM token \
      WHERE workspace_id = $1 \
        AND kind = 'dev' \
        AND dev_project_id IS NOT NULL \
        AND ((dev_form = 'card' AND id = $2) \
          OR (dev_form IN ('access', 'refresh') AND session_id = $2)))";

/// Whether the credential `id` names (the same ids as [`dev_credential_owner_in_tx`]) is narrowed to one
/// project. That never changes (migration 325), and a revoked or expired one still says so: its call history
/// outlives it, and when it worked stays its owner's alone (ADR-0236 불변식 10).
pub async fn dev_credential_is_to_project_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(DEV_CREDENTIAL_TO_PROJECT_SQL)
        .bind(workspace_id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
}

/// One card. A single row, so no sweep lock (#3109).
const REVOKE_DEV_CARD_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND id = $2 \
        AND actor_member_id = $3 \
        AND kind = 'dev' \
        AND dev_form = 'card' \
        AND revoked_at IS NULL \
    RETURNING id";

async fn revoke_dev_card(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    card_id: Uuid,
) -> Result<u64, sqlx::Error> {
    let rows = sqlx::query(REVOKE_DEV_CARD_SQL)
        .bind(workspace_id)
        .bind(card_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.len() as u64)
}

pub(crate) async fn revoke_dev_lineage(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
) -> Result<u64, sqlx::Error> {
    lock_dev_rows_in_tx(conn, workspace_id, member_id, Some(session_id), &[]).await?;
    revoke_locked_dev_lineage(conn, workspace_id, member_id, session_id).await
}

/// Revoke what `id` names (a card, or a whole lineage). Idempotent: an
/// already-revoked or unknown id is `Ok(0)`. The ladder (who may revoke whose)
/// is the route's, on [`dev_credential_owner_in_tx`]'s answer.
pub async fn revoke_dev_credential_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    id: Uuid,
) -> Result<u64, sqlx::Error> {
    let Some((owner, form)) = dev_credential_owner_in_tx(conn, workspace_id, id).await? else {
        return Ok(0);
    };
    match form {
        DevForm::Card => revoke_dev_card(conn, workspace_id, owner, id).await,
        DevForm::Access | DevForm::Refresh => {
            revoke_dev_lineage(conn, workspace_id, owner, id).await
        }
    }
}

/// L2 `oort logout`: the calling card, or the calling access token's lineage —
/// nothing else of the member (R21 c). There is no id argument by design.
pub async fn revoke_dev_self_in_tx(
    conn: &mut PgConnection,
    identity: &DevIdentity,
) -> Result<u64, sqlx::Error> {
    match identity.form {
        DevForm::Card => {
            revoke_dev_card(
                conn,
                identity.workspace_id,
                identity.member_id,
                identity.token_id,
            )
            .await
        }
        DevForm::Access | DevForm::Refresh => {
            let Some(session_id) = identity.session_id else {
                return Ok(0);
            };
            revoke_dev_lineage(conn, identity.workspace_id, identity.member_id, session_id).await
        }
    }
}

/// The member-wide lock: every live developer row of the member in one
/// `ORDER BY id FOR UPDATE`, under the sweep lock.
const LOCK_MEMBER_LIVE_DEV_ROWS_SQL: &str = "SELECT id \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'dev' \
        AND revoked_at IS NULL \
      ORDER BY id \
        FOR UPDATE";

const REVOKE_MEMBER_DEV_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'dev' \
        AND revoked_at IS NULL \
    RETURNING id";

/// Every developer token of one member — cards and every lineage (access and
/// refresh) — plus the browser-login codes still waiting for their exchange.
/// Called from `token_store::revoke_member_session_tokens`, so a password change
/// or reset ends them in the same transaction (D7, R9).
pub async fn revoke_member_dev_tokens_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<u64, sqlx::Error> {
    let revoked = revoke_member_dev_tokens_and_pending_in_tx(conn, workspace_id, member_id).await?;
    Ok(revoked.tokens)
}

/// Counts of developer credentials ended in one policy-narrowing sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RevokedDevAccess {
    /// Live `token` rows (`card`, `access`, `refresh`) whose `revoked_at` was set.
    pub tokens: u64,
    /// Pending `dev_login_authorization` codes burned (`status = 'revoked'`).
    pub pending_logins: u64,
}

/// Every developer token and pending browser-login code of one member, in this
/// transaction, under the `#3109` sweep lock — the sweep a member → guest role change
/// runs (증보 D13 · D29): the write scopes chosen as a member must not wait, revoked, for
/// the member to become a member again. Callers that already hold
/// `lock_membership_mutation` keep the documented lock order.
pub async fn revoke_member_dev_access_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<RevokedDevAccess, sqlx::Error> {
    revoke_member_dev_tokens_and_pending_in_tx(conn, workspace_id, member_id).await
}

async fn revoke_member_dev_tokens_and_pending_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<RevokedDevAccess, sqlx::Error> {
    lock_member_wide_sweep_in_tx(conn, workspace_id, member_id).await?;
    sqlx::query(LOCK_MEMBER_LIVE_DEV_ROWS_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    let rows = sqlx::query(REVOKE_MEMBER_DEV_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    // A browser approval that has not been exchanged yet would open a brand-new
    // lineage moments after this sweep (D7 / R9, #4700): burn it under the same
    // lock, in the same transaction.
    let pending_logins =
        crate::dev_login::invalidate_pending_dev_logins_in_tx(conn, workspace_id, member_id)
            .await?;
    Ok(RevokedDevAccess {
        tokens: rows.len() as u64,
        pending_logins,
    })
}

// ---------------------------------------------------------------------------
// workspace policy & scope cap storage (ADR-0216 D3 · 증보 D16, #6695)
// ---------------------------------------------------------------------------

const LOAD_WORKSPACE_DEV_ACCESS_POLICY_SQL: &str =
    "SELECT (current_setting('app.workspace_id', true) = $1::text) AS tenant_bound, \
            p.policy, \
            p.allowed_scopes, \
            p.guests_allowed \
       FROM (SELECT 1) AS _probe \
       LEFT JOIN workspace_dev_access_policy p \
         ON p.workspace_id = $1";

const LOAD_WORKSPACE_DEV_ACCESS_POLICY_FOR_UPDATE_SQL: &str =
    "SELECT policy, allowed_scopes, guests_allowed \
       FROM workspace_dev_access_policy \
      WHERE workspace_id = $1 \
        FOR UPDATE";

const UPSERT_WORKSPACE_DEV_ACCESS_POLICY_SQL: &str = "INSERT INTO workspace_dev_access_policy \
        (workspace_id, policy, allowed_scopes, guests_allowed, updated_by, updated_at) \
      VALUES ($1, $2, $3, $4, $5, now()) \
      ON CONFLICT (workspace_id) DO UPDATE \
         SET policy = EXCLUDED.policy, \
             allowed_scopes = EXCLUDED.allowed_scopes, \
             guests_allowed = EXCLUDED.guests_allowed, \
             updated_by = EXCLUDED.updated_by, \
             updated_at = now()";

/// Members holding a live developer token or a pending browser-login code whose
/// current workspace role is not admitted by `$2` (`next_policy.allowed_roles()`).
/// Sorted ascending by `member_id` so multi-member sweeps take per-member locks
/// in one deterministic order (#3109).
const DISALLOWED_DEV_MEMBERS_SQL: &str = "SELECT DISTINCT member_id \
       FROM ( \
         SELECT t.actor_member_id AS member_id \
           FROM token t \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = t.workspace_id \
            AND wm.member_id = t.actor_member_id \
          WHERE t.workspace_id = $1 \
            AND t.kind = 'dev' \
            AND t.revoked_at IS NULL \
            AND (wm.role IS NULL OR NOT (wm.role::text = ANY($2::text[]))) \
         UNION \
         SELECT d.member_id AS member_id \
           FROM dev_login_authorization d \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = d.workspace_id \
            AND wm.member_id = d.member_id \
          WHERE d.workspace_id = $1 \
            AND d.status = 'approved' \
            AND d.code_consumed_at IS NULL \
            AND (wm.role IS NULL OR NOT (wm.role::text = ANY($2::text[]))) \
       ) affected \
      ORDER BY member_id ASC";

fn policy_from_row(row: &sqlx::postgres::PgRow) -> Result<WorkspaceDevAccessPolicy, sqlx::Error> {
    let policy_label: String = row.try_get("policy")?;
    // Fail closed if a stored value ever falls outside the closed vocabulary.
    let policy = DevAccessPolicy::from_db_label(&policy_label).unwrap_or(DevAccessPolicy::Off);
    let allowed_scopes: Option<Vec<String>> = row.try_get("allowed_scopes")?;
    let guests_allowed: bool = row.try_get("guests_allowed")?;
    Ok(WorkspaceDevAccessPolicy {
        policy,
        allowed_scopes,
        guests_allowed,
    })
}

/// Read the workspace's stored developer-access switch and scope ceiling.
///
/// Requires `app.workspace_id` to be bound to `workspace_id` in the active
/// transaction so an unbound or mismatched connection can never mistake an
/// RLS-filtered 0-row result for an uncapped default (fail closed).
/// An absent row under a matching tenant binding returns
/// [`WorkspaceDevAccessPolicy::default_unconfigured`] (`members` + all
/// [`DEV_SCOPES`] allowed + guests' connections allowed).
pub async fn load_workspace_dev_access_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<WorkspaceDevAccessPolicy, sqlx::Error> {
    let row = sqlx::query(LOAD_WORKSPACE_DEV_ACCESS_POLICY_SQL)
        .bind(workspace_id)
        .fetch_one(&mut *conn)
        .await?;
    let tenant_bound: Option<bool> = row.try_get("tenant_bound")?;
    if tenant_bound != Some(true) {
        return Err(sqlx::Error::Protocol(
            "workspace_dev_access_policy read requires matching app.workspace_id binding"
                .to_string(),
        ));
    }
    let policy_label: Option<String> = row.try_get("policy")?;
    match policy_label {
        Some(label) => {
            // Fail closed if a stored value ever falls outside the closed vocabulary.
            let policy = DevAccessPolicy::from_db_label(&label).unwrap_or(DevAccessPolicy::Off);
            let allowed_scopes: Option<Vec<String>> = row.try_get("allowed_scopes")?;
            let guests_allowed: Option<bool> = row.try_get("guests_allowed")?;
            Ok(WorkspaceDevAccessPolicy {
                policy,
                allowed_scopes,
                guests_allowed: guests_allowed.unwrap_or(false),
            })
        }
        None => Ok(WorkspaceDevAccessPolicy::default_unconfigured()),
    }
}

/// Outcome of [`update_workspace_dev_access_policy_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevAccessPolicyUpdateResult {
    pub before: WorkspaceDevAccessPolicy,
    pub after: WorkspaceDevAccessPolicy,
    pub policy_changed: bool,
    pub scope_cap_changed: bool,
    /// 「게스트의 연결 허용」 changed (증보 D16).
    pub guests_allowed_changed: bool,
    pub revoked: RevokedDevAccess,
}

/// Revoke every live developer token and pending browser-login code belonging
/// to a member whose role is not admitted by `next_policy`, in this transaction
/// (D3). Callers hold the workspace's exclusive membership lock first; each
/// affected member is then swept in ascending `member_id` order under the
/// `#3109` per-member sweep lock.
pub async fn revoke_disallowed_dev_tokens_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    next_policy: DevAccessPolicy,
) -> Result<RevokedDevAccess, sqlx::Error> {
    let allowed_roles = next_policy.allowed_role_vec();
    let member_ids: Vec<Uuid> = sqlx::query_scalar(DISALLOWED_DEV_MEMBERS_SQL)
        .bind(workspace_id)
        .bind(&allowed_roles)
        .fetch_all(&mut *conn)
        .await?;
    let mut total = RevokedDevAccess::default();
    for member_id in member_ids {
        let swept =
            revoke_member_dev_tokens_and_pending_in_tx(conn, workspace_id, member_id).await?;
        total.tokens += swept.tokens;
        total.pending_logins += swept.pending_logins;
    }
    Ok(total)
}

/// Compute the next persisted policy and whether the switch or stored scope
/// cap changed.
///
/// `scope_cap_changed` compares the stored representation (`Option<Vec<String>>`)
/// rather than only `effective_allowed_scopes()`, so transitioning an untouched
/// workspace (`None`) to an explicit allow-list containing all current scopes
/// (`Some(all)`) persists the list instead of silently leaving `NULL`.
fn plan_policy_update(
    before: &WorkspaceDevAccessPolicy,
    next_policy: Option<DevAccessPolicy>,
    next_allowed_scopes: Option<Vec<String>>,
    next_guests_allowed: Option<bool>,
) -> (WorkspaceDevAccessPolicy, bool, bool, bool) {
    let after_policy = next_policy.unwrap_or(before.policy);
    let after_allowed_scopes = match next_allowed_scopes {
        Some(canonical) => stored_dev_scope_cap(canonical),
        None => before.allowed_scopes.clone(),
    };
    let after = WorkspaceDevAccessPolicy {
        policy: after_policy,
        allowed_scopes: after_allowed_scopes,
        guests_allowed: next_guests_allowed.unwrap_or(before.guests_allowed),
    };
    let policy_changed = after.policy != before.policy;
    let scope_cap_changed = after.allowed_scopes != before.allowed_scopes;
    let guests_allowed_changed = after.guests_allowed != before.guests_allowed;
    (
        after,
        policy_changed,
        scope_cap_changed,
        guests_allowed_changed,
    )
}

/// All live developer connections in the workspace (cards ∪ login lineages, unbounded —
/// never truncated to a partial page) together with each owner's current workspace role.
const LIST_WORKSPACE_LIVE_DEV_CONNECTIONS_FOR_IMPACT_SQL: &str =
    "SELECT wm.role::text AS role, t.scopes \
       FROM token t \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = t.workspace_id \
        AND wm.member_id = t.actor_member_id \
      WHERE t.workspace_id = $1 \
        AND t.kind = 'dev' \
        AND t.dev_form = 'card' \
        AND t.revoked_at IS NULL \
        AND t.expires_at > now() \
     UNION ALL \
     SELECT wm.role::text AS role, r.scopes \
       FROM token r \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = r.workspace_id \
        AND wm.member_id = r.actor_member_id \
      WHERE r.workspace_id = $1 \
        AND r.kind = 'dev' \
        AND r.dev_form = 'refresh' \
        AND r.revoked_at IS NULL \
        AND r.expires_at > now()";

/// Exact count of `token` rows (`card`, `access`, `refresh`) that
/// [`revoke_disallowed_dev_tokens_in_tx`] would revoke when narrowing to `$2`.
const COUNT_DISALLOWED_DEV_TOKENS_SQL: &str = "SELECT COUNT(*)::bigint \
       FROM token t \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = t.workspace_id \
        AND wm.member_id = t.actor_member_id \
      WHERE t.workspace_id = $1 \
        AND t.kind = 'dev' \
        AND t.revoked_at IS NULL \
        AND (wm.role IS NULL OR NOT (wm.role::text = ANY($2::text[])))";

/// Exact count of approved, unconsumed `dev_login_authorization` codes that
/// [`revoke_disallowed_dev_tokens_in_tx`] would burn when narrowing to `$2`.
const COUNT_DISALLOWED_PENDING_DEV_LOGINS_SQL: &str = "SELECT COUNT(*)::bigint \
       FROM dev_login_authorization d \
       LEFT JOIN workspace_membership wm \
         ON wm.workspace_id = d.workspace_id \
        AND wm.member_id = d.member_id \
      WHERE d.workspace_id = $1 \
        AND d.status = 'approved' \
        AND d.code_consumed_at IS NULL \
        AND (wm.role IS NULL OR NOT (wm.role::text = ANY($2::text[])))";

/// Read-only impact preview for a proposed `PATCH …/dev-access` update
/// (ADR-0216 D13 · D16 · D29).
///
/// Reads the workspace's current policy via [`load_workspace_dev_access_policy_in_tx`]
/// (which enforces matching `app.workspace_id` tenant binding, fail closed), computes the
/// proposed policy via the exact [`plan_policy_update`] helper used by
/// [`update_workspace_dev_access_policy_in_tx`], evaluates every live connection in the
/// workspace without truncation, and — when the switch narrows — counts the exact `token`
/// rows and pending browser-login codes [`revoke_disallowed_dev_tokens_in_tx`] would end.
/// Performs zero writes and takes no mutation lock.
pub async fn preview_workspace_dev_access_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    next_policy: Option<DevAccessPolicy>,
    next_allowed_scopes: Option<Vec<String>>,
    next_guests_allowed: Option<bool>,
) -> Result<DevAccessPolicyImpactSummary, sqlx::Error> {
    let current = load_workspace_dev_access_policy_in_tx(conn, workspace_id).await?;
    let (proposed, _, _, _) = plan_policy_update(
        &current,
        next_policy,
        next_allowed_scopes,
        next_guests_allowed,
    );
    let rows = sqlx::query(LIST_WORKSPACE_LIVE_DEV_CONNECTIONS_FOR_IMPACT_SQL)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
        .await?;
    let mut connections = Vec::with_capacity(rows.len());
    for row in rows {
        connections.push(DevConnectionSnapshot {
            role: row.try_get("role")?,
            scopes: row.try_get("scopes")?,
        });
    }
    let (revoked_tokens, revoked_pending_logins) =
        if proposed.policy.is_narrower_than(current.policy) {
            let allowed_roles = proposed.policy.allowed_role_vec();
            let tokens: i64 = sqlx::query_scalar(COUNT_DISALLOWED_DEV_TOKENS_SQL)
                .bind(workspace_id)
                .bind(&allowed_roles)
                .fetch_one(&mut *conn)
                .await?;
            let pending: i64 = sqlx::query_scalar(COUNT_DISALLOWED_PENDING_DEV_LOGINS_SQL)
                .bind(workspace_id)
                .bind(&allowed_roles)
                .fetch_one(&mut *conn)
                .await?;
            (tokens.max(0) as u64, pending.max(0) as u64)
        } else {
            (0, 0)
        };
    Ok(summarize_dev_policy_impact(
        current,
        proposed,
        &connections,
        revoked_tokens,
        revoked_pending_logins,
    ))
}

/// Persist a workspace's developer-access switch and/or scope cap, and — when
/// the switch narrowed (`members -> admins`, `members -> off`, `admins -> off`)
/// — revoke every now-disallowed member's live developer tokens and pending
/// browser-login codes **in the same transaction** (ADR-0216 D3 · 증보 D16).
///
/// The caller must hold the workspace's exclusive membership lock
/// (`lock_membership_mutation`) before calling this function so concurrent card
/// issuances, browser-login approvals and role changes serialize cleanly around
/// the policy transition and sweep.
///
/// `next_allowed_scopes`, when `Some`, must already have passed
/// [`normalized_dev_scope_cap`]. Turning 「게스트의 연결 허용」 off (`next_guests_allowed`)
/// revokes nothing: guests' connections are refused from their next request and work
/// again when it is turned back on (증보 D16).
pub async fn update_workspace_dev_access_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    updated_by: Uuid,
    next_policy: Option<DevAccessPolicy>,
    next_allowed_scopes: Option<Vec<String>>,
    next_guests_allowed: Option<bool>,
) -> Result<DevAccessPolicyUpdateResult, sqlx::Error> {
    let before = match sqlx::query(LOAD_WORKSPACE_DEV_ACCESS_POLICY_FOR_UPDATE_SQL)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?
    {
        Some(row) => policy_from_row(&row)?,
        None => WorkspaceDevAccessPolicy::default_unconfigured(),
    };

    let (after, policy_changed, scope_cap_changed, guests_allowed_changed) = plan_policy_update(
        &before,
        next_policy,
        next_allowed_scopes,
        next_guests_allowed,
    );

    if policy_changed || scope_cap_changed || guests_allowed_changed {
        sqlx::query(UPSERT_WORKSPACE_DEV_ACCESS_POLICY_SQL)
            .bind(workspace_id)
            .bind(after.policy.as_str())
            .bind(after.allowed_scopes.as_deref())
            .bind(after.guests_allowed)
            .bind(updated_by)
            .execute(&mut *conn)
            .await?;
    }

    let revoked = if after.policy.is_narrower_than(before.policy) {
        revoke_disallowed_dev_tokens_in_tx(conn, workspace_id, after.policy).await?
    } else {
        RevokedDevAccess::default()
    };

    Ok(DevAccessPolicyUpdateResult {
        before,
        after,
        policy_changed,
        scope_cap_changed,
        guests_allowed_changed,
        revoked,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_credential::{
        DEFAULT_AGENT_CREDENTIAL_SCOPES, GRANTABLE_AGENT_CREDENTIAL_SCOPES,
    };
    use crate::agent_scope::{
        SCOPE_AGENT_INBOX_READ, SCOPE_AGENT_JOBS_READ, SCOPE_AGENT_PORT_CONNECT,
        SCOPE_AGENT_RUNS_CALLBACK, SCOPE_MESSAGES_READ, SCOPE_MESSAGES_WRITE,
        SCOPE_WORKSPACE_PROPOSE, SCOPE_WORK_CONTROL,
    };
    use crate::hosted_connection::HOSTED_AGENT_SCOPES;
    use crate::push_action_token::SCOPE_PUSH_ACTION;
    use crate::push_fetch_token::SCOPE_PUSH_FETCH;
    use crate::token_store::{PRIVILEGED_SCOPES, SCOPE_REALTIME_SUBSCRIBE};

    const WS: &str = "0190f2a4-6b1d-7c3e-8f00-00000000a1a1";

    fn workspace() -> Uuid {
        Uuid::parse_str(WS).unwrap()
    }

    fn envelope(prefix: &str, secret_chars: usize) -> String {
        format!("{prefix}.{WS}.{}", "A".repeat(secret_chars))
    }

    // -- envelope ------------------------------------------------------------

    #[test]
    fn a_card_or_access_envelope_names_its_workspace() {
        assert_eq!(
            dev_token_workspace_id(&envelope(DEV_TOKEN_PREFIX, 43)),
            Some(workspace())
        );
        // ≥ 43, like the agent bearer.
        assert_eq!(
            dev_token_workspace_id(&envelope(DEV_TOKEN_PREFIX, 44)),
            Some(workspace())
        );
        assert_eq!(
            dev_refresh_workspace_id(&envelope(DEV_REFRESH_PREFIX, 43)),
            Some(workspace())
        );
    }

    #[test]
    fn a_secret_one_short_of_32_bytes_is_not_an_envelope() {
        assert_eq!(
            dev_token_workspace_id(&envelope(DEV_TOKEN_PREFIX, 42)),
            None
        );
        assert_eq!(
            dev_refresh_workspace_id(&envelope(DEV_REFRESH_PREFIX, 42)),
            None
        );
        assert_eq!(
            dev_token_workspace_id(&format!("{DEV_TOKEN_PREFIX}.{WS}.")),
            None
        );
    }

    #[test]
    fn the_two_prefixes_never_cross() {
        let card = envelope(DEV_TOKEN_PREFIX, 43);
        let refresh = envelope(DEV_REFRESH_PREFIX, 43);
        assert_eq!(dev_refresh_workspace_id(&card), None);
        assert_eq!(dev_token_workspace_id(&refresh), None);
    }

    #[test]
    fn other_credential_shapes_are_not_developer_envelopes() {
        for raw in [
            envelope("momo_agent_v1", 43),
            envelope("momo_pair_v1", 43),
            envelope("momo_oauth_at_v1", 43),
            envelope("momo_oauth_rt_v1", 43),
            envelope("momo_dev_v2", 43),
            envelope("MOMO_DEV_V1", 43),
            envelope("momo_dev_v1 ", 43),
            // An App JWT is three dot-separated parts too; only the prefix
            // separates them.
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLWJ5dGVzLWFyZS1oZXJlLWFuZC1sb25n"
                .to_string(),
            String::new(),
            "momo_dev_v1".to_string(),
            format!("momo_dev_v1.{WS}"),
        ] {
            assert_eq!(dev_token_workspace_id(&raw), None, "{raw}");
            assert_eq!(dev_refresh_workspace_id(&raw), None, "{raw}");
        }
    }

    #[test]
    fn only_the_minted_workspace_spelling_and_secret_alphabet_parse() {
        let secret = "A".repeat(43);
        for raw in [
            // uppercase, simple, braced and URN uuid spellings
            format!("momo_dev_v1.{}.{secret}", WS.to_ascii_uppercase()),
            format!("momo_dev_v1.{}.{secret}", workspace().simple()),
            format!("momo_dev_v1.{{{WS}}}.{secret}"),
            format!("momo_dev_v1.not-a-uuid.{secret}"),
            // padded / standard-alphabet / whitespace secrets
            format!("momo_dev_v1.{WS}.{}=", "A".repeat(43)),
            format!("momo_dev_v1.{WS}.{}+/", "A".repeat(43)),
            format!("momo_dev_v1.{WS}.{} ", "A".repeat(43)),
            // a fourth segment
            format!("momo_dev_v1.{WS}.{secret}.x"),
        ] {
            assert_eq!(dev_token_workspace_id(&raw), None, "{raw}");
        }
        assert_eq!(
            dev_token_workspace_id(&format!("momo_dev_v1.{WS}.{}-_9z", "A".repeat(40))),
            Some(workspace()),
            "the base64url alphabet itself parses"
        );
    }

    #[test]
    fn minted_envelopes_round_trip_and_carry_32_fresh_bytes() {
        let card = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace()).unwrap();
        let refresh = mint_dev_envelope(DEV_REFRESH_PREFIX, workspace()).unwrap();
        assert_eq!(dev_token_workspace_id(&card), Some(workspace()));
        assert_eq!(dev_refresh_workspace_id(&refresh), Some(workspace()));
        for raw in [&card, &refresh] {
            let secret = raw.rsplit('.').next().unwrap();
            assert_eq!(secret.len(), 43);
            assert_eq!(URL_SAFE_NO_PAD.decode(secret).unwrap().len(), SECRET_BYTES);
        }
        assert_ne!(
            mint_dev_envelope(DEV_TOKEN_PREFIX, workspace()).unwrap(),
            card,
            "every mint draws fresh entropy"
        );
    }

    // -- route table (R3 a) -----------------------------------------------------

    #[test]
    fn each_table_row_maps_its_exact_method_and_template() {
        let rows = [
            ("GET", "/v1/workspaces/{ws}/dev-access/self", "dev:identity"),
            (
                "DELETE",
                "/v1/workspaces/{ws}/dev-access/self",
                "dev:identity",
            ),
            ("GET", "/v1/workspaces/{ws}/channels", "dev:channels:read"),
            (
                "GET",
                "/v1/workspaces/{ws}/channels/{ch}/messages",
                "dev:messages:read",
            ),
            (
                "GET",
                "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies",
                "dev:messages:read",
            ),
            (
                "POST",
                "/v1/workspaces/{ws}/channels/{ch}/messages",
                "dev:messages:write",
            ),
            ("GET", "/v1/workspaces/{ws}/inbox", "dev:inbox:read"),
            ("POST", "/v1/mcp/me", "dev:identity"),
            ("GET", "/v1/workspaces/{ws}/search/messages", "dev:search"),
            (
                "PUT",
                "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}",
                "dev:reactions:write",
            ),
            (
                "DELETE",
                "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}",
                "dev:reactions:write",
            ),
            (
                "PUT",
                "/v1/workspaces/{ws}/channels/{ch}/read-state",
                "dev:read-state:write",
            ),
            (
                "PUT",
                "/v1/workspaces/{ws}/inbox/{item}/read",
                "dev:read-state:write",
            ),
            ("POST", "/v1/workspaces/{ws}/dms", "dev:dms:open"),
            ("GET", "/v1/workspaces/{ws}/work-items", "dev:work:read"),
            (
                "GET",
                "/v1/workspaces/{ws}/work-items/{number}",
                "dev:work:read",
            ),
            ("POST", "/v1/workspaces/{ws}/work-items", "dev:work:write"),
            (
                "POST",
                "/v1/workspaces/{ws}/work-items/{number}/close",
                "dev:work:write",
            ),
            ("GET", "/v1/workspaces/{ws}/roster", "dev:members:read"),
            (
                "POST",
                "/v1/workspaces/{ws}/work-items/{number}/report",
                "dev:work:report",
            ),
            (
                "POST",
                "/v1/workspaces/{ws}/work-items/take",
                "dev:work:report",
            ),
            (
                "POST",
                "/v1/workspaces/{ws}/work-items/{number}/hand-off",
                "dev:work:report",
            ),
        ];
        for (method, template, scope) in rows {
            assert_eq!(
                required_dev_scope(method, template),
                Some(scope),
                "{method} {template}"
            );
        }
        assert_eq!(
            DEV_ROUTE_TABLE.len(),
            rows.len(),
            "the table is L1-L22, no more"
        );
        // The roster's alias, the DM list and the group DM rows stay closed (증보 D17).
        for (method, template) in [
            ("GET", "/v1/workspaces/{ws}/members"),
            ("GET", "/v1/workspaces/{ws}/dms"),
            ("POST", "/v1/workspaces/{ws}/dms/groups"),
        ] {
            assert_eq!(required_dev_scope(method, template), None, "{template}");
        }
    }

    #[test]
    fn methods_outside_the_table_are_refused_on_every_template() {
        for route in DEV_ROUTE_TABLE {
            for method in ["HEAD", "OPTIONS", "PUT", "PATCH", "TRACE", "CONNECT"] {
                // Only a pair the table itself names (L10's and L13–L14's PUT) is admitted.
                let tabled = DEV_ROUTE_TABLE
                    .iter()
                    .any(|row| row.method == method && row.template == route.template);
                assert_eq!(
                    required_dev_scope(method, route.template).is_some(),
                    tabled,
                    "{method} {}",
                    route.template
                );
            }
            assert_eq!(
                required_dev_scope(&route.method.to_ascii_lowercase(), route.template),
                None,
                "lowercase {}",
                route.method
            );
        }
        // The other verbs of the tabled templates.
        assert_eq!(
            required_dev_scope("POST", "/v1/workspaces/{ws}/channels"),
            None
        );
        assert_eq!(
            required_dev_scope("DELETE", "/v1/workspaces/{ws}/channels/{ch}/messages"),
            None
        );
        assert_eq!(required_dev_scope("GET", "/v1/mcp/me"), None);
        assert_eq!(required_dev_scope("DELETE", "/v1/mcp/me"), None);
    }

    #[test]
    fn template_variants_never_resolve() {
        for route in DEV_ROUTE_TABLE {
            let trailing = format!("{}/", route.template);
            let upper = route.template.to_ascii_uppercase();
            let doubled = route.template.replacen("/v1/", "//v1/", 1);
            for variant in [trailing, upper, doubled] {
                assert_eq!(
                    required_dev_scope(route.method, &variant),
                    None,
                    "{variant}"
                );
            }
        }
        // A static sibling of `{ch}` is its own template, not a tabled one.
        for raw in [
            "/v1/workspaces/{ws}/channels/archived/messages",
            "/v1/workspaces/{ws}/channels/{ch}/messages/archived/replies",
            "/v1/workspaces/0190f2a4-6b1d-7c3e-8f00-00000000a1a1/channels",
            "/v1/workspaces/{workspace_id}/channels",
            "",
        ] {
            assert_eq!(required_dev_scope("GET", raw), None, "{raw}");
            assert_eq!(required_dev_scope("POST", raw), None, "{raw}");
        }
    }

    #[test]
    fn surfaces_the_adr_closes_stay_closed() {
        for (method, template) in [
            // issuing / listing / revoking / updating developer-access policy (R3 d)
            ("GET", "/v1/workspaces/{ws}/dev-access"),
            ("PATCH", "/v1/workspaces/{ws}/dev-access"),
            ("POST", "/v1/workspaces/{ws}/dev-access/credentials"),
            ("GET", "/v1/workspaces/{ws}/dev-access/credentials"),
            ("DELETE", "/v1/workspaces/{ws}/dev-access/credentials/{id}"),
            (
                "POST",
                "/v1/workspaces/{ws}/dev-access/credentials/revoke-member",
            ),
            // approvals, the Agent Port, edits, reactions, search, read state — and the
            // read-alls and the reaction list the 증보 keeps closed (D17)
            ("POST", "/v1/workspaces/{ws}/inbox/read-all"),
            ("POST", "/v1/workspaces/{ws}/threads/read-all"),
            ("GET", "/v1/workspaces/{ws}/channels/{ch}/reactions"),
            ("POST", "/v1/agent-runs/{run}/approval-decisions"),
            ("POST", "/v1/mcp/agent-port"),
            ("PATCH", "/v1/workspaces/{ws}/messages/{id}"),
            ("DELETE", "/v1/workspaces/{ws}/messages/{id}"),
            ("POST", "/v1/workspaces/{ws}/messages/{id}/reactions"),
            ("GET", "/v1/workspaces/{ws}/search"),
            ("POST", "/v1/workspaces/{ws}/inbox/read"),
            ("POST", "/v1/auth/realtime-token"),
        ] {
            assert_eq!(
                required_dev_scope(method, template),
                None,
                "{method} {template}"
            );
        }
    }

    // -- scopes (R4) ----------------------------------------------------------

    fn every_existing_scope() -> Vec<&'static str> {
        let mut all = vec![
            SCOPE_AGENT_JOBS_READ,
            SCOPE_AGENT_RUNS_CALLBACK,
            SCOPE_MESSAGES_WRITE,
            SCOPE_WORK_CONTROL,
            SCOPE_AGENT_PORT_CONNECT,
            SCOPE_AGENT_INBOX_READ,
            SCOPE_MESSAGES_READ,
            SCOPE_WORKSPACE_PROPOSE,
            SCOPE_REALTIME_SUBSCRIBE,
            SCOPE_PUSH_ACTION,
            SCOPE_PUSH_FETCH,
        ];
        all.extend(PRIVILEGED_SCOPES);
        all.extend(HOSTED_AGENT_SCOPES);
        all.extend(DEFAULT_AGENT_CREDENTIAL_SCOPES);
        all.extend(GRANTABLE_AGENT_CREDENTIAL_SCOPES);
        all
    }

    #[test]
    fn dev_scopes_are_disjoint_from_every_existing_scope() {
        // SABOTAGE(rename): `SCOPE_DEV_MESSAGES_READ = "messages:read"` → red.
        let existing = every_existing_scope();
        for scope in DEV_SCOPES.iter() {
            assert!(
                !existing.contains(scope),
                "{scope} collides with an existing scope"
            );
        }
    }

    #[test]
    fn the_dev_namespace_is_exclusive_both_ways() {
        for scope in DEV_SCOPES.iter() {
            assert!(scope.starts_with("dev:"), "{scope}");
        }
        for scope in every_existing_scope() {
            assert!(
                !scope.starts_with("dev:"),
                "{scope} squats the dev: namespace"
            );
        }
        let mut sorted = DEV_SCOPES.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), DEV_SCOPES.len(), "no duplicate dev scope");
        assert!(!DEV_SCOPES.contains(&FUTURE_SCOPE));
        assert!(!DEV_SCOPES.contains(&"dev:work:reopen"));
    }

    /// A scope the vocabulary does not have yet.
    const FUTURE_SCOPE: &str = "dev:work:assign";

    fn owned(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    /// 증보 D15: every read-dependent scope needs all three read scopes; a channel-restricted
    /// connection carries neither 「새 DM 열기」 nor 「멤버 보기」; the read-only preset and the
    /// full set (unrestricted) are coherent.
    #[test]
    fn scope_combinations_follow_the_dependency_table() {
        assert_eq!(
            dev_scope_combination_error(&normalized_dev_scopes(None).unwrap(), false),
            None
        );
        assert_eq!(
            dev_scope_combination_error(&normalized_dev_scopes(None).unwrap(), true),
            None
        );
        assert_eq!(
            dev_scope_combination_error(&owned(&DEV_SCOPES), false),
            None
        );
        assert_eq!(
            dev_scope_combination_error(&owned(&[SCOPE_DEV_WORK_WRITE]), false),
            Some(DevScopeCombinationError::WorkReadRequired)
        );
        assert_eq!(
            dev_scope_combination_error(&owned(&[SCOPE_DEV_WORK_READ, SCOPE_DEV_WORK_WRITE]), true),
            None
        );
        // ADR-0222 증보 K5: reporting needs reading work items and nothing else — not writing them.
        assert_eq!(
            dev_scope_combination_error(&owned(&[SCOPE_DEV_WORK_REPORT]), false),
            Some(DevScopeCombinationError::WorkReadRequired)
        );
        assert_eq!(
            dev_scope_combination_error(
                &owned(&[SCOPE_DEV_WORK_READ, SCOPE_DEV_WORK_REPORT]),
                true
            ),
            None
        );
        for dependent in DEV_READ_DEPENDENT_SCOPES {
            for missing in DEV_READ_SCOPES {
                let mut scopes = owned(&DEV_READ_ONLY_SCOPES);
                scopes.retain(|scope| scope != missing);
                scopes.push(dependent.to_string());
                assert_eq!(
                    dev_scope_combination_error(&scopes, false),
                    Some(DevScopeCombinationError::ReadRequired),
                    "{dependent} without {missing}"
                );
            }
            let mut with_reads = owned(&DEV_READ_ONLY_SCOPES);
            with_reads.push(dependent.to_string());
            assert_eq!(
                dev_scope_combination_error(&with_reads, false),
                None,
                "{dependent}"
            );
        }
        // 「멤버 보기」 needs nothing else.
        assert_eq!(
            dev_scope_combination_error(
                &owned(&[SCOPE_DEV_IDENTITY, SCOPE_DEV_MEMBERS_READ]),
                false
            ),
            None
        );
        for unrestricted_only in DEV_UNRESTRICTED_ONLY_SCOPES {
            let mut scopes = owned(&DEV_READ_ONLY_SCOPES);
            scopes.push(unrestricted_only.to_string());
            assert_eq!(dev_scope_combination_error(&scopes, false), None);
            assert_eq!(
                dev_scope_combination_error(&scopes, true),
                Some(DevScopeCombinationError::ChannelRestricted),
                "{unrestricted_only}"
            );
        }
        // Everything else a restricted connection may carry.
        let restrictable: Vec<String> = DEV_SCOPES
            .iter()
            .filter(|scope| !DEV_UNRESTRICTED_ONLY_SCOPES.contains(scope))
            .map(|scope| scope.to_string())
            .collect();
        assert_eq!(dev_scope_combination_error(&restrictable, true), None);
    }

    /// 증보 D29 · I-12: a guest passes the read scopes only; every other role has no role
    /// ceiling here; the whole-set check agrees with the one-scope check.
    #[test]
    fn the_role_ceiling_holds_a_guest_to_read_only() {
        for scope in DEV_SCOPES {
            let read = DEV_READ_ONLY_SCOPES.contains(&scope);
            assert_eq!(dev_role_allows_scope("guest", scope), read, "{scope}");
            for role in ["owner", "admin", "member"] {
                assert!(dev_role_allows_scope(role, scope), "{role} {scope}");
            }
        }
        assert!(dev_role_allows_scopes(
            "guest",
            &owned(&DEV_READ_ONLY_SCOPES)
        ));
        assert!(!dev_role_allows_scopes("guest", &owned(&DEV_SCOPES)));
        assert!(dev_role_allows_scopes("member", &owned(&DEV_SCOPES)));
        // The effective view of a guest's full token is the read-only preset; the rest is blocked.
        let policy = WorkspaceDevAccessPolicy::default_unconfigured();
        assert_eq!(
            policy.effective_scopes_for_role(&owned(&DEV_SCOPES), "guest"),
            owned(&DEV_READ_ONLY_SCOPES)
        );
        assert_eq!(
            policy
                .blocked_scopes_for_role(&owned(&DEV_SCOPES), "guest")
                .len(),
            DEV_SCOPES.len() - DEV_READ_ONLY_SCOPES.len()
        );
        assert!(policy
            .blocked_scopes_for_role(&owned(&DEV_SCOPES), "member")
            .is_empty());
        // Unrecognized role labels fail closed for every scope.
        for bad_role in ["", "superuser", "unknown"] {
            for scope in DEV_SCOPES {
                assert!(
                    !dev_role_allows_scope(bad_role, scope),
                    "unrecognized role {bad_role:?} must fail closed for {scope}"
                );
            }
        }
    }

    /// ADR-0216 D15~D16 · D29 (#7448): preview distinguishes the four scope states —
    /// not requested, capped by workspace admin ceiling, denied by role ceiling, and allowed —
    /// keeps guests to allowed read scopes only, and fails closed on empty/unknown inputs.
    #[test]
    fn preview_scopes_distinguish_not_requested_capped_role_denied_and_allowed() {
        let requested = owned(&[
            SCOPE_DEV_IDENTITY,
            SCOPE_DEV_CHANNELS_READ,
            SCOPE_DEV_MESSAGES_READ,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_INBOX_READ,
            SCOPE_DEV_SEARCH,
        ]);
        // Workspace admin allows identity, channels:read, messages:read, search —
        // capping messages:write, inbox:read, and everything unrequested.
        let policy = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(owned(&[
                SCOPE_DEV_IDENTITY,
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ,
                SCOPE_DEV_SEARCH,
            ])),
            guests_allowed: true,
        };

        // Member: unrequested stays outside every list; capped is separated from allowed.
        let member = policy.preview_scopes_for_role(&requested, "member");
        assert_eq!(member.requested_scopes, requested);
        assert_eq!(
            member.approvable_scopes,
            owned(&[
                SCOPE_DEV_IDENTITY,
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ,
                SCOPE_DEV_SEARCH,
            ])
        );
        assert_eq!(
            member.capped_scopes,
            owned(&[SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_INBOX_READ])
        );
        assert!(member.role_denied_scopes.is_empty());
        assert!(!member.can_send());
        assert_eq!(
            member.state_of(SCOPE_DEV_REACTIONS_WRITE),
            DevLoginScopeState::NotRequested
        );
        assert_eq!(
            member.state_of(SCOPE_DEV_MESSAGES_WRITE),
            DevLoginScopeState::Capped
        );
        assert_eq!(
            member.state_of(SCOPE_DEV_INBOX_READ),
            DevLoginScopeState::Capped
        );
        assert_eq!(
            member.state_of(SCOPE_DEV_SEARCH),
            DevLoginScopeState::Allowed
        );

        // Guest: all four states appear simultaneously; only allowed read scopes remain.
        let guest = policy.preview_scopes_for_role(&requested, "guest");
        assert_eq!(guest.requested_scopes, requested);
        assert_eq!(
            guest.approvable_scopes,
            owned(&[
                SCOPE_DEV_IDENTITY,
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ,
            ])
        );
        assert_eq!(
            guest.capped_scopes,
            owned(&[SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_INBOX_READ])
        );
        assert_eq!(
            guest.role_denied_scopes,
            owned(&[SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_SEARCH])
        );
        assert!(!guest.can_send());
        assert_eq!(
            guest.state_of(SCOPE_DEV_REACTIONS_WRITE),
            DevLoginScopeState::NotRequested
        );
        assert_eq!(
            guest.state_of(SCOPE_DEV_INBOX_READ),
            DevLoginScopeState::Capped
        );
        assert_eq!(
            guest.state_of(SCOPE_DEV_SEARCH),
            DevLoginScopeState::RoleDenied
        );
        assert_eq!(
            guest.state_of(SCOPE_DEV_CHANNELS_READ),
            DevLoginScopeState::Allowed
        );

        // Uncapped workspace: positive control for `can_send` on member vs guest.
        let uncapped = WorkspaceDevAccessPolicy::default_unconfigured();
        assert!(uncapped
            .preview_scopes_for_role(&requested, "member")
            .can_send());
        assert!(!uncapped
            .preview_scopes_for_role(&requested, "guest")
            .can_send());

        // Empty explicit cap (`Some([])`) fails closed to `dev:identity` alone.
        let empty_cap = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(Vec::new()),
            guests_allowed: true,
        };
        let empty_preview = empty_cap.preview_scopes_for_role(&requested, "owner");
        assert_eq!(
            empty_preview.approvable_scopes,
            owned(&[SCOPE_DEV_IDENTITY])
        );
        assert!(!empty_preview.can_send());

        // Unrecognized role fails closed with zero approvable scopes (never widens).
        let unknown_role = uncapped.preview_scopes_for_role(&requested, "unknown");
        assert!(unknown_role.approvable_scopes.is_empty());
        assert_eq!(unknown_role.role_denied_scopes, requested);
        assert!(!unknown_role.can_send());
    }

    #[test]
    fn agent_and_hosted_grants_refuse_dev_scopes() {
        for scope in DEV_SCOPES {
            assert!(
                crate::normalized_agent_credential_scopes(Some(&[scope.to_string()])).is_err(),
                "an agent credential must not be grantable {scope}"
            );
            assert!(
                crate::validate_hosted_scopes(&[
                    SCOPE_AGENT_PORT_CONNECT.to_string(),
                    scope.to_string()
                ])
                .is_err(),
                "a hosted credential must not be grantable {scope}"
            );
        }
    }

    #[test]
    fn omitted_scopes_are_the_read_only_preset() {
        assert_eq!(
            normalized_dev_scopes(None).unwrap(),
            vec![
                "dev:identity",
                "dev:channels:read",
                "dev:messages:read",
                "dev:inbox:read"
            ]
        );
        assert!(!normalized_dev_scopes(None)
            .unwrap()
            .iter()
            .any(|scope| scope == SCOPE_DEV_MESSAGES_WRITE));
    }

    #[test]
    fn requested_scopes_are_closed_canonical_and_always_carry_identity() {
        let requested = vec![
            " DEV:MESSAGES:WRITE ".to_string(),
            "dev:messages:write".to_string(),
            "dev:channels:read".to_string(),
        ];
        assert_eq!(
            normalized_dev_scopes(Some(&requested)).unwrap(),
            vec!["dev:identity", "dev:channels:read", "dev:messages:write"]
        );
        assert_eq!(
            normalized_dev_scopes(Some(&[])).unwrap(),
            vec!["dev:identity"]
        );
        for refused in [
            FUTURE_SCOPE,
            "dev:work:reopen",
            "messages:read",
            "dev:admin",
            "",
        ] {
            assert_eq!(
                normalized_dev_scopes(Some(&[refused.to_string()])),
                Err(DevIssueError::InvalidInput("scopes")),
                "{refused}"
            );
        }
    }

    // -- policy (D3) ----------------------------------------------------------

    /// 증보 D13 · O6: a workspace with nothing stored reads `members` — every human role,
    /// a guest included while 「게스트의 연결 허용」 is on (its first value).
    #[test]
    fn the_default_policy_is_members_with_guests_allowed() {
        assert_eq!(FIXED_POLICY, DevAccessPolicy::Members);
        assert_eq!(FIXED_POLICY.as_str(), "members");
        let default_policy = WorkspaceDevAccessPolicy::default_unconfigured();
        assert_eq!(default_policy.policy, DevAccessPolicy::Members);
        assert!(default_policy.guests_allowed);
        use WorkspaceRole::{Admin, Guest, Member, Owner};
        for role in [Owner, Admin, Member, Guest] {
            assert!(default_policy.admits(role), "{role:?}");
        }
    }

    /// 증보 D13 · D16 · D29: a guest is admitted under `members` alone and only while
    /// 「게스트의 연결 허용」 is on; `admins` and `off` never admit one; the toggle touches
    /// no other role; `off` admits no one; labels match exactly.
    #[test]
    fn guests_are_admitted_under_members_only_while_allowed_and_off_admits_no_one() {
        use WorkspaceRole::{Admin, Guest, Member, Owner};
        for policy in [
            DevAccessPolicy::Admins,
            DevAccessPolicy::Members,
            DevAccessPolicy::Off,
        ] {
            for guests_allowed in [true, false] {
                let ws = WorkspaceDevAccessPolicy {
                    policy,
                    allowed_scopes: None,
                    guests_allowed,
                };
                assert_eq!(
                    ws.admits(Guest),
                    policy == DevAccessPolicy::Members && guests_allowed,
                    "{policy:?} {guests_allowed}"
                );
                for role in [Owner, Admin, Member] {
                    assert_eq!(
                        ws.admits(role),
                        policy.allows_role(role.as_db_label()),
                        "{policy:?} {role:?}: the toggle is about guests only"
                    );
                }
                assert!(!ws.admits_role("platform_admin"), "{policy:?}");
                assert!(!ws.admits_role("OWNER"), "{policy:?}: exact labels only");
                // The SQL re-check reads the same set.
                assert_eq!(
                    ws.admitted_role_vec().contains(&"guest".to_string()),
                    ws.admits(Guest)
                );
            }
        }
        assert!(DevAccessPolicy::Admins.allows_role("owner"));
        assert!(DevAccessPolicy::Admins.allows_role("admin"));
        assert!(!DevAccessPolicy::Admins.allows_role("member"));
        assert!(DevAccessPolicy::Off.allowed_roles().is_empty());
    }

    #[test]
    fn policy_labels_round_trip_and_narrowing_order_is_exact() {
        for policy in [
            DevAccessPolicy::Admins,
            DevAccessPolicy::Members,
            DevAccessPolicy::Off,
        ] {
            assert_eq!(
                DevAccessPolicy::from_db_label(policy.as_str()),
                Some(policy)
            );
        }
        for bad in ["", "ADMINS", "all", "everyone", "guests", "on"] {
            assert_eq!(DevAccessPolicy::from_db_label(bad), None, "{bad}");
        }

        // Narrowing transitions (revocation required):
        assert!(DevAccessPolicy::Admins.is_narrower_than(DevAccessPolicy::Members));
        assert!(DevAccessPolicy::Off.is_narrower_than(DevAccessPolicy::Members));
        assert!(DevAccessPolicy::Off.is_narrower_than(DevAccessPolicy::Admins));

        // Same-level or widening transitions (no revocation):
        for (prev, next) in [
            (DevAccessPolicy::Admins, DevAccessPolicy::Admins),
            (DevAccessPolicy::Members, DevAccessPolicy::Members),
            (DevAccessPolicy::Off, DevAccessPolicy::Off),
            (DevAccessPolicy::Admins, DevAccessPolicy::Members),
            (DevAccessPolicy::Off, DevAccessPolicy::Admins),
            (DevAccessPolicy::Off, DevAccessPolicy::Members),
        ] {
            assert!(!next.is_narrower_than(prev), "{prev:?} -> {next:?}");
        }
    }

    #[test]
    fn scope_cap_requires_identity_refuses_unknowns_and_partitions_token_scopes() {
        // Default unconfigured workspace: members + all DEV_SCOPES allowed.
        let default_policy = WorkspaceDevAccessPolicy::default_unconfigured();
        assert_eq!(default_policy.policy, DevAccessPolicy::Members);
        assert_eq!(default_policy.allowed_scopes, None);
        assert_eq!(
            default_policy.effective_allowed_scopes(),
            DEV_SCOPES
                .iter()
                .map(|s| (*s).to_string())
                .collect::<Vec<_>>()
        );
        for scope in DEV_SCOPES {
            assert!(default_policy.allows_scope(scope), "{scope}");
        }
        assert!(!default_policy.allows_scope(FUTURE_SCOPE));
        assert!(!default_policy.allows_scope("messages:read"));

        // Omitting dev:identity or passing [] is 400 (IdentityRequired), never silently added.
        assert_eq!(
            normalized_dev_scope_cap(&[]),
            Err(DevScopeCapError::IdentityRequired)
        );
        assert_eq!(
            normalized_dev_scope_cap(&[
                SCOPE_DEV_CHANNELS_READ.to_string(),
                SCOPE_DEV_MESSAGES_READ.to_string(),
            ]),
            Err(DevScopeCapError::IdentityRequired)
        );
        // Unknown or reserved scopes are refused even when dev:identity is present.
        for bad in [FUTURE_SCOPE, "messages:read", "dev:nope", ""] {
            assert_eq!(
                normalized_dev_scope_cap(&[SCOPE_DEV_IDENTITY.to_string(), bad.to_string()]),
                Err(DevScopeCapError::InvalidScope),
                "{bad}"
            );
        }
        // dev:identity alone is valid; duplicates and mixed case normalize to DEV_SCOPES order.
        assert_eq!(
            normalized_dev_scope_cap(&[SCOPE_DEV_IDENTITY.to_string()]),
            Ok(vec![SCOPE_DEV_IDENTITY.to_string()])
        );
        let narrowed = normalized_dev_scope_cap(&[
            " DEV:INBOX:READ ".to_string(),
            "dev:identity".to_string(),
            "dev:inbox:read".to_string(),
            "dev:channels:read".to_string(),
        ])
        .unwrap();
        assert_eq!(
            narrowed,
            vec!["dev:identity", "dev:channels:read", "dev:inbox:read"]
        );
        assert_eq!(
            stored_dev_scope_cap(narrowed.clone()),
            Some(narrowed.clone())
        );
        let full = normalized_dev_scope_cap(
            &DEV_SCOPES
                .iter()
                .map(|s| (*s).to_string())
                .collect::<Vec<_>>(),
        )
        .unwrap();
        // Explicit full allow-list is stored as Some(full), never collapsed to None.
        let stored_full = stored_dev_scope_cap(full.clone());
        assert_eq!(stored_full, Some(full.clone()));

        let token_scopes: Vec<String> = DEV_SCOPES.iter().map(|s| (*s).to_string()).collect();

        // Read-side parity for current DEV_SCOPES + closed-by-default for scopes added later.
        let full_cap_policy = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Admins,
            allowed_scopes: stored_full,
            guests_allowed: true,
        };
        assert_eq!(full_cap_policy.allowed_scopes.as_ref(), Some(&full));
        assert_eq!(
            full_cap_policy.effective_allowed_scopes(),
            default_policy.effective_allowed_scopes()
        );
        assert_eq!(
            full_cap_policy.effective_scopes_for(&token_scopes),
            default_policy.effective_scopes_for(&token_scopes)
        );
        assert!(full_cap_policy.capped_scopes_for(&token_scopes).is_empty());
        for scope in DEV_SCOPES {
            assert!(full_cap_policy.allows_scope(scope), "{scope}");
        }
        assert!(!full_cap_policy.allows_scope(FUTURE_SCOPE));
        assert!(!full_cap_policy.allows_scope("dev:future"));

        // When a new scope joins the vocabulary later, an untouched workspace (None) admits it
        // while a workspace with an explicit saved allow-list (even all today's scopes) refuses it.
        let mut expanded_vocab = DEV_SCOPES.to_vec();
        expanded_vocab.push(FUTURE_SCOPE);
        assert!(default_policy.allows_scope_in(FUTURE_SCOPE, &expanded_vocab));
        assert!(!full_cap_policy.allows_scope_in(FUTURE_SCOPE, &expanded_vocab));
        assert_eq!(
            default_policy
                .effective_allowed_scopes_in(&expanded_vocab)
                .len(),
            expanded_vocab.len()
        );
        assert_eq!(
            full_cap_policy.effective_allowed_scopes_in(&expanded_vocab),
            full
        );

        // Policy update planning preserves None only when allowed_scopes was never touched,
        // marks None -> Some(full) as changed, keeps Some(full) on narrow -> widen, and treats
        // repeating Some(full) as a no-op.
        let (switch_only, policy_changed, cap_changed, guests_changed) =
            plan_policy_update(&default_policy, Some(DevAccessPolicy::Admins), None, None);
        assert!(!guests_changed);
        assert!(switch_only.guests_allowed);
        assert_eq!(switch_only.allowed_scopes, None);
        assert!(policy_changed);
        assert!(!cap_changed);

        let (direct_full, policy_changed, cap_changed, _) =
            plan_policy_update(&default_policy, None, Some(full.clone()), None);
        assert_eq!(direct_full.allowed_scopes, Some(full.clone()));
        assert!(!policy_changed);
        assert!(cap_changed);

        let (repeat_full, policy_changed, cap_changed, _) =
            plan_policy_update(&direct_full, None, Some(full.clone()), None);
        assert_eq!(repeat_full.allowed_scopes, Some(full.clone()));
        assert!(!policy_changed);
        assert!(!cap_changed);

        // Partitioning token scopes against a narrowed cap: effective ∩ capped = ∅, union = token.
        let capped_policy = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(narrowed),
            guests_allowed: true,
        };
        let (widened_back, policy_changed, cap_changed, _) =
            plan_policy_update(&capped_policy, None, Some(full.clone()), None);
        assert_eq!(widened_back.allowed_scopes, Some(full));
        assert!(!policy_changed);
        assert!(cap_changed);
        assert_eq!(
            capped_policy.effective_scopes_for(&token_scopes),
            vec!["dev:identity", "dev:channels:read", "dev:inbox:read"]
        );
        assert_eq!(
            capped_policy.capped_scopes_for(&token_scopes),
            vec![
                "dev:messages:read",
                "dev:messages:write",
                "dev:search",
                "dev:reactions:write",
                "dev:dms:open",
                "dev:read-state:write",
                "dev:members:read",
                "dev:work:read",
                "dev:work:write",
                "dev:work:report"
            ]
        );
        assert!(capped_policy.allows_scope(SCOPE_DEV_IDENTITY));

        // The guest toggle alone: changed, nothing else.
        let (guests_off, policy_changed, cap_changed, guests_changed) =
            plan_policy_update(&default_policy, None, None, Some(false));
        assert!(!guests_off.guests_allowed);
        assert!(!policy_changed);
        assert!(!cap_changed);
        assert!(guests_changed);
        let (_, _, _, repeat_guests_changed) =
            plan_policy_update(&guests_off, None, None, Some(false));
        assert!(!repeat_guests_changed);
    }

    // -- input ----------------------------------------------------------------

    #[test]
    fn names_are_trimmed_bounded_and_free_of_control_characters() {
        assert_eq!(
            normalized_dev_label("  노트북 CLI  ").unwrap(),
            "노트북 CLI"
        );
        assert_eq!(
            normalized_dev_label(&"가".repeat(80)).unwrap(),
            "가".repeat(80)
        );
        for refused in [
            String::new(),
            "   ".to_string(),
            "가".repeat(81),
            "a\nb".to_string(),
            "a\tb".to_string(),
            "a\u{7f}b".to_string(),
            "a\u{85}b".to_string(),
            "a\u{1b}[31mb".to_string(),
        ] {
            assert_eq!(
                normalized_dev_label(&refused),
                Err(DevIssueError::InvalidInput("name")),
                "{refused:?}"
            );
        }
    }

    #[test]
    fn a_pasted_secret_cannot_become_a_name() {
        let secret = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace()).unwrap();
        let refresh = mint_dev_envelope(DEV_REFRESH_PREFIX, workspace()).unwrap();
        assert!(normalized_dev_label(&format!("mine {}", &secret[..60])).is_err());
        assert!(normalized_dev_label(&refresh[..60].to_ascii_uppercase()).is_err());
        assert!(normalized_dev_device_name(Some(&secret[..60])).is_err());
    }

    #[test]
    fn device_names_and_clients_follow_the_same_rules() {
        assert_eq!(normalized_dev_device_name(None).unwrap(), None);
        assert_eq!(normalized_dev_device_name(Some("  ")).unwrap(), None);
        assert_eq!(
            normalized_dev_device_name(Some(" oort CLI · macOS ")).unwrap(),
            Some("oort CLI · macOS".to_string())
        );
        assert!(normalized_dev_device_name(Some(&"x".repeat(81))).is_err());
        assert!(normalized_dev_device_name(Some("a\rb")).is_err());
        // Direction overrides, isolates, zero-width marks and the BOM can reorder or hide
        // the text next to the server host on the consent screen: refused (Cf, not Cc).
        for spoof in [
            "oort\u{202E}gnp.exe",
            "oort\u{2066}CLI",
            "oort\u{200B}CLI",
            "oort\u{200F}CLI",
            "oort\u{2060}CLI",
            "\u{FEFF}oort CLI",
        ] {
            assert!(
                normalized_dev_device_name(Some(spoof)).is_err(),
                "{spoof:?} must be refused"
            );
        }
        // Ordinary non-ASCII names are fine.
        assert_eq!(
            normalized_dev_device_name(Some("이도현의 맥북")).unwrap(),
            Some("이도현의 맥북".to_string())
        );
        assert_eq!(normalized_dev_client("oort-cli").unwrap(), "oort-cli");
        assert!(normalized_dev_client("").is_err());
        assert!(normalized_dev_client(&"c".repeat(201)).is_err());
    }

    #[test]
    fn channel_restrictions_hold_one_to_fifty_distinct_ids() {
        assert_eq!(normalized_dev_channel_ids(None).unwrap(), None);
        assert_eq!(
            normalized_dev_channel_ids(Some(&[])),
            Err(DevIssueError::InvalidInput("channel_ids"))
        );
        let fifty: Vec<Uuid> = (1..=50).map(Uuid::from_u128).collect();
        assert_eq!(
            normalized_dev_channel_ids(Some(&fifty)).unwrap(),
            Some(fifty.clone())
        );
        let fifty_one: Vec<Uuid> = (1..=51).map(Uuid::from_u128).collect();
        assert!(normalized_dev_channel_ids(Some(&fifty_one)).is_err());
        let repeated = [Uuid::from_u128(7), Uuid::from_u128(7), Uuid::from_u128(3)];
        assert_eq!(
            normalized_dev_channel_ids(Some(&repeated)).unwrap(),
            Some(vec![Uuid::from_u128(7), Uuid::from_u128(3)])
        );
    }

    #[test]
    fn card_lifetimes_default_to_thirty_and_stop_at_ninety_days() {
        assert_eq!(validated_dev_card_days(None), Ok(30));
        assert_eq!(validated_dev_card_days(Some(1)), Ok(1));
        assert_eq!(validated_dev_card_days(Some(90)), Ok(90));
        for refused in [0, -1, 91, i64::MAX, i64::MIN] {
            assert_eq!(
                validated_dev_card_days(Some(refused)),
                Err(DevIssueError::InvalidInput("expires_in_days")),
                "{refused}"
            );
        }
    }

    #[test]
    fn the_sealed_lifetimes_and_limits() {
        assert_eq!(DEFAULT_CARD_DAYS, 30);
        assert_eq!(MAX_LIFETIME_DAYS, 90);
        assert_eq!(ACCESS_TTL_SECONDS, 900);
        assert_eq!(REFRESH_IDLE_DAYS, 30);
        assert_eq!(MAX_LIVE_CARDS, 20);
        assert_eq!(MAX_LIVE_LINEAGES, 10);
        assert_eq!(MAX_CHANNEL_IDS, 50);
    }

    // -- vocabulary -----------------------------------------------------------

    #[test]
    fn forms_and_tools_round_trip_their_stored_labels() {
        for form in [DevForm::Card, DevForm::Access, DevForm::Refresh] {
            assert_eq!(DevForm::from_db_label(form.as_db_label()), Some(form));
        }
        assert_eq!(DevForm::from_db_label("session"), None);
        for tool in [
            DevTool::ClaudeCode,
            DevTool::Codex,
            DevTool::Cli,
            DevTool::Other,
        ] {
            assert_eq!(DevTool::from_db_label(tool.as_db_label()), Some(tool));
        }
        assert_eq!(DevTool::from_db_label("Claude Code"), None);
        assert_eq!(DevTool::from_db_label("CLI"), None);
    }

    // -- secrets stay out of Debug ---------------------------------------------

    #[test]
    fn issued_secrets_never_reach_debug_output() {
        let secret = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace()).unwrap();
        let access = mint_dev_envelope(DEV_TOKEN_PREFIX, workspace()).unwrap();
        let refresh = mint_dev_envelope(DEV_REFRESH_PREFIX, workspace()).unwrap();
        let card = IssuedDevCard {
            id: Uuid::from_u128(1),
            secret: secret.clone(),
            label: "노트북".to_string(),
            tool: DevTool::Cli,
            scopes: normalized_dev_scopes(None).unwrap(),
            channel_ids: None,
            project_id: None,
            created_at_ms: 1,
            expires_at_ms: 2,
        };
        let login = IssuedDevLogin {
            session_id: Uuid::from_u128(2),
            member_id: Uuid::from_u128(3),
            access_token_id: Uuid::from_u128(4),
            refresh_token_id: Uuid::from_u128(5),
            access: access.clone(),
            refresh: refresh.clone(),
            scopes: vec![SCOPE_DEV_IDENTITY.to_string()],
            access_expires_at_ms: 1,
            refresh_expires_at_ms: 2,
            lineage_expires_at_ms: 3,
        };
        let printed = [
            format!("{card:?}"),
            format!("{card:#?}"),
            format!("{login:?}"),
            format!("{:?}", DevRotation::Rotated(login.clone())),
        ];
        for text in printed {
            for raw in [&secret, &access, &refresh] {
                let tail = raw.rsplit('.').next().unwrap();
                assert!(!text.contains(tail), "a secret leaked into {text}");
            }
            assert!(text.contains("<redacted>"));
        }
    }

    /// ADR-0225 D10: a developer token cannot rename a channel — the closed table
    /// has no `PATCH …/channels/{ch}` row.
    #[test]
    fn a_developer_token_cannot_edit_a_channel() {
        assert_eq!(
            required_dev_scope("PATCH", "/v1/workspaces/{ws}/channels/{ch}"),
            None
        );
    }

    /// ADR-0224 D8: a developer token cannot browse or join public channels — the closed
    /// table has neither row.
    #[test]
    fn a_developer_token_cannot_browse_or_join_channels() {
        for (method, path) in [
            ("GET", "/v1/workspaces/{ws}/channels/browse"),
            ("POST", "/v1/workspaces/{ws}/channels/{ch}/members/me"),
            ("DELETE", "/v1/workspaces/{ws}/channels/{ch}/members/me"),
        ] {
            assert_eq!(required_dev_scope(method, path), None, "{method} {path}");
        }
    }

    /// ADR-0236 D9: a connection to a project carries work and nothing of messages, search or people.
    #[test]
    fn only_identity_and_work_scopes_fit_a_project() {
        for scope in DEV_SCOPES {
            let fits = scope == SCOPE_DEV_IDENTITY || scope.starts_with("dev:work:");
            assert_eq!(dev_scopes_fit_project(&owned(&[scope])), fits, "{scope}");
        }
        let mixed = owned(&[SCOPE_DEV_WORK_READ, SCOPE_DEV_CHANNELS_READ]);
        assert!(!dev_scopes_fit_project(&mixed));
    }

    /// ADR-0222 G1–G3 · 증보 K5 · ADR-0236 D8: exactly seven work routes, checked verb by verb.
    #[test]
    fn a_developer_token_reaches_only_seven_work_routes() {
        for path in [
            "/v1/workspaces/{ws}/work-items",
            "/v1/workspaces/{ws}/work-items/{number}",
            "/v1/workspaces/{ws}/work-items/{number}/close",
            "/v1/workspaces/{ws}/work-items/{number}/report",
            "/v1/workspaces/{ws}/work-items/take",
            "/v1/workspaces/{ws}/work-items/{number}/hand-off",
            "/v1/workspaces/{ws}/work-items/{number}/release",
            "/v1/workspaces/{ws}/work-items/{number}/confirm",
            "/v1/workspaces/{ws}/work-items/{number}/next",
            "/v1/workspaces/{ws}/work-items/{number}/move",
            "/v1/workspaces/{ws}/work-items/{number}/tool-reports/{line}",
            "/v1/workspaces/{ws}/work-items/{number}/reopen",
            "/v1/workspaces/{ws}/work-items/{number}/assignee",
            "/v1/workspaces/{ws}/work-items/{number}/events",
            "/v1/workspaces/{ws}/work-items/{number}/links",
            "/v1/workspaces/{ws}/work-items/{number}/links/{link}",
            "/v1/workspaces/{ws}/work-items/{number}/links/{link}/confirm",
            "/v1/workspaces/{ws}/work-item-handoffs",
            "/v1/workspaces/{ws}/work-item-handoffs/notifications",
            // #7263 (ADR-0222 증보 H2): adding and removing participants is a person's app session.
            "/v1/workspaces/{ws}/work-items/{number}/participants",
            "/v1/workspaces/{ws}/work-items/{number}/participants/{member}",
            // #8191 (ADR-0236 D7): stages, confirmations and proposals are a person's app session.
            "/v1/workspaces/{ws}/work-items/accept",
            "/v1/workspaces/{ws}/work-items/{number}/steps",
            "/v1/workspaces/{ws}/work-items/{number}/steps/{step}/redact",
            "/v1/workspaces/{ws}/work-items/{number}/confirm",
            "/v1/workspaces/{ws}/work-items/{number}/next",
            "/v1/workspaces/{ws}/work-items/{number}/move",
            "/v1/workspaces/{ws}/work-items/{number}/stages/{stage}",
            "/v1/workspaces/{ws}/work-items/{number}/needs/{other}",
            "/v1/workspaces/{ws}/work-items/{number}/assignee/accept",
        ] {
            for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
                let expected = match (method, path) {
                    ("GET", "/v1/workspaces/{ws}/work-items") => Some("dev:work:read"),
                    ("GET", "/v1/workspaces/{ws}/work-items/{number}") => Some("dev:work:read"),
                    ("POST", "/v1/workspaces/{ws}/work-items") => Some("dev:work:write"),
                    ("POST", "/v1/workspaces/{ws}/work-items/{number}/close") => {
                        Some("dev:work:write")
                    }
                    ("POST", "/v1/workspaces/{ws}/work-items/{number}/report")
                    | ("POST", "/v1/workspaces/{ws}/work-items/take")
                    | ("POST", "/v1/workspaces/{ws}/work-items/{number}/hand-off") => {
                        Some("dev:work:report")
                    }
                    _ => None,
                };
                assert_eq!(
                    required_dev_scope(method, path),
                    expected,
                    "{method} {path}"
                );
            }
        }
    }

    #[test]
    fn policy_impact_distinguishes_four_states_and_deduplicates_multiple_blocked_scopes() {
        let current = WorkspaceDevAccessPolicy::default_unconfigured();
        let owned = |scopes: &[&str]| -> Vec<String> {
            scopes.iter().map(|scope| (*scope).to_string()).collect()
        };
        let connections = vec![
            // Owner holding read + 2 read-dependent scopes (write + search): 5 scopes lost when
            // read and dependent scopes are turned off, yet counted as 1 connection.
            DevConnectionSnapshot {
                role: Some("owner".to_string()),
                scopes: owned(&[
                    SCOPE_DEV_IDENTITY,
                    SCOPE_DEV_CHANNELS_READ,
                    SCOPE_DEV_MESSAGES_READ,
                    SCOPE_DEV_INBOX_READ,
                    SCOPE_DEV_MESSAGES_WRITE,
                    SCOPE_DEV_SEARCH,
                ]),
            },
            // Admin holding read + reactions + read-state.
            DevConnectionSnapshot {
                role: Some("admin".to_string()),
                scopes: owned(&[
                    SCOPE_DEV_IDENTITY,
                    SCOPE_DEV_CHANNELS_READ,
                    SCOPE_DEV_MESSAGES_READ,
                    SCOPE_DEV_INBOX_READ,
                    SCOPE_DEV_REACTIONS_WRITE,
                    SCOPE_DEV_READ_STATE_WRITE,
                ]),
            },
            // Member holding only identity + members:read (unaffected when read+dependents off).
            DevConnectionSnapshot {
                role: Some("member".to_string()),
                scopes: owned(&[SCOPE_DEV_IDENTITY, SCOPE_DEV_MEMBERS_READ]),
            },
            // Guest holding read-only scopes.
            DevConnectionSnapshot {
                role: Some(GUEST_ROLE.to_string()),
                scopes: owned(&DEV_READ_ONLY_SCOPES),
            },
        ];

        // (1) 읽기 해제와 딸린 범위 (`allowedScopes = [dev:identity, dev:members:read]`):
        //     owner, admin, guest each lose 3..=5 scopes -> 3 partially blocked (1 per connection),
        //     member stays unchanged, 0 suspended, 0 revoked.
        let read_off_cap =
            normalized_dev_scope_cap(&owned(&[SCOPE_DEV_IDENTITY, SCOPE_DEV_MEMBERS_READ]))
                .expect("valid cap");
        let (after_read_off, _, _, _) =
            plan_policy_update(&current, None, Some(read_off_cap), None);
        let read_off =
            summarize_dev_policy_impact(current.clone(), after_read_off, &connections, 0, 0);
        assert_eq!(read_off.total_connections, 4);
        assert_eq!(read_off.unchanged_connections, 1);
        assert_eq!(read_off.partially_blocked_connections, 3);
        assert_eq!(read_off.suspended_connections, 0);
        assert_eq!(read_off.revoked_connections, 0);
        assert_eq!(read_off.revoked_tokens, 0);
        assert_eq!(
            read_off.unchanged_connections
                + read_off.partially_blocked_connections
                + read_off.suspended_connections
                + read_off.revoked_connections,
            read_off.total_connections
        );

        // (2) 게스트 끔 (`guestsAllowed = false`): guest is suspended (not revoked); others unchanged.
        let (after_guests_off, _, _, _) = plan_policy_update(&current, None, None, Some(false));
        let guests_off = summarize_dev_policy_impact(
            current.clone(),
            after_guests_off.clone(),
            &connections,
            0,
            0,
        );
        assert_eq!(guests_off.total_connections, 4);
        assert_eq!(guests_off.unchanged_connections, 3);
        assert_eq!(guests_off.partially_blocked_connections, 0);
        assert_eq!(guests_off.suspended_connections, 1);
        assert_eq!(guests_off.revoked_connections, 0);
        assert_eq!(guests_off.revoked_tokens, 0);

        // (3) 전체 끔 (`policy = off`): all 4 live connections revoked (precedes suspend/cap).
        let (after_all_off, _, _, _) =
            plan_policy_update(&current, Some(DevAccessPolicy::Off), None, Some(false));
        let all_off =
            summarize_dev_policy_impact(current.clone(), after_all_off, &connections, 5, 1);
        assert_eq!(all_off.total_connections, 4);
        assert_eq!(all_off.unchanged_connections, 0);
        assert_eq!(all_off.partially_blocked_connections, 0);
        assert_eq!(all_off.suspended_connections, 0);
        assert_eq!(all_off.revoked_connections, 4);
        assert_eq!(all_off.revoked_tokens, 5);
        assert_eq!(all_off.revoked_pending_logins, 1);

        // (4) Compound narrowing (`members -> admins` + cap to read-only):
        //     member & guest revoked; owner & admin lose 2 scopes each -> 2 partially blocked.
        let read_only_cap = normalized_dev_scope_cap(&owned(&DEV_READ_ONLY_SCOPES)).unwrap();
        let (after_compound, _, _, _) = plan_policy_update(
            &current,
            Some(DevAccessPolicy::Admins),
            Some(read_only_cap.clone()),
            None,
        );
        let compound =
            summarize_dev_policy_impact(current.clone(), after_compound, &connections, 2, 0);
        assert_eq!(compound.unchanged_connections, 0);
        assert_eq!(compound.partially_blocked_connections, 2);
        assert_eq!(compound.suspended_connections, 0);
        assert_eq!(compound.revoked_connections, 2);

        // (5) Already-suspended guest stays `Unchanged` on a cap-only change, and becomes
        //     `Revoked` if the switch later narrows to `admins`.
        let (still_guests_off_with_cap, _, _, _) = plan_policy_update(
            &after_guests_off,
            None,
            Some(normalized_dev_scope_cap(&owned(&[SCOPE_DEV_IDENTITY])).unwrap()),
            None,
        );
        assert_eq!(
            classify_dev_connection_impact(
                &after_guests_off,
                &still_guests_off_with_cap,
                Some(GUEST_ROLE),
                &owned(&DEV_READ_ONLY_SCOPES),
            ),
            DevConnectionImpact::Unchanged
        );
        let (guests_off_to_admins, _, _, _) =
            plan_policy_update(&after_guests_off, Some(DevAccessPolicy::Admins), None, None);
        assert_eq!(
            classify_dev_connection_impact(
                &after_guests_off,
                &guests_off_to_admins,
                Some(GUEST_ROLE),
                &owned(&DEV_READ_ONLY_SCOPES),
            ),
            DevConnectionImpact::Revoked
        );

        // (6) Guest holding a write scope (already blocked by role ceiling) is `Unchanged`
        //     when the workspace cap only removes `dev:messages:write`, and widening never blocks.
        let (after_read_only_cap, _, _, _) =
            plan_policy_update(&current, None, Some(read_only_cap), None);
        assert_eq!(
            classify_dev_connection_impact(
                &current,
                &after_read_only_cap,
                Some(GUEST_ROLE),
                &owned(&[
                    SCOPE_DEV_IDENTITY,
                    SCOPE_DEV_CHANNELS_READ,
                    SCOPE_DEV_MESSAGES_READ,
                    SCOPE_DEV_INBOX_READ,
                    SCOPE_DEV_MESSAGES_WRITE,
                ]),
            ),
            DevConnectionImpact::Unchanged
        );
        assert_eq!(
            classify_dev_connection_impact(
                &after_read_only_cap,
                &current,
                Some("member"),
                &owned(&[
                    SCOPE_DEV_IDENTITY,
                    SCOPE_DEV_CHANNELS_READ,
                    SCOPE_DEV_MESSAGES_READ,
                    SCOPE_DEV_INBOX_READ,
                    SCOPE_DEV_MESSAGES_WRITE,
                ]),
            ),
            DevConnectionImpact::Unchanged
        );
        // Orphaned token (`role: None`) is revoked on narrow and unchanged otherwise.
        assert_eq!(
            classify_dev_connection_impact(
                &current,
                &guests_off_to_admins,
                None,
                &owned(&DEV_READ_ONLY_SCOPES),
            ),
            DevConnectionImpact::Revoked
        );
        assert_eq!(
            classify_dev_connection_impact(
                &current,
                &after_read_only_cap,
                None,
                &owned(&DEV_READ_ONLY_SCOPES),
            ),
            DevConnectionImpact::Unchanged
        );
    }

    /// ADR-0216 D15~D16 · D26 (#7446): blocked scopes across unset (`None`), empty allow-list
    /// (`Some([])` and `Some(["dev:identity"])`), and partial allow-list always keep
    /// `dev:identity` usable for every active role, never repeat a blocked scope even on
    /// overlapping workspace+role ceilings or duplicate inputs, and recover cleanly on widen.
    #[test]
    fn blocked_scopes_cover_unset_empty_and_partial_caps_with_identity_kept_and_zero_duplicates() {
        let granted = owned(&[
            SCOPE_DEV_IDENTITY,
            SCOPE_DEV_CHANNELS_READ,
            SCOPE_DEV_MESSAGES_READ,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_INBOX_READ,
            SCOPE_DEV_SEARCH,
        ]);
        let non_identity: Vec<String> = granted
            .iter()
            .filter(|scope| scope.as_str() != SCOPE_DEV_IDENTITY)
            .cloned()
            .collect();

        // (1) Unset (`None`): member/admin/owner have 0 blocked scopes; guest still keeps
        //     `dev:identity` + read scopes and blocks write/search once each.
        let unset = WorkspaceDevAccessPolicy::default_unconfigured();
        assert_eq!(unset.allowed_scopes, None);
        for role in ["owner", "admin", "member"] {
            assert_eq!(unset.effective_scopes_for_role(&granted, role), granted);
            assert!(unset.blocked_scopes_for_role(&granted, role).is_empty());
        }
        assert_eq!(
            unset.blocked_scopes_for_role(&granted, GUEST_ROLE),
            owned(&[SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_SEARCH])
        );
        assert!(unset
            .effective_scopes_for_role(&granted, GUEST_ROLE)
            .iter()
            .any(|s| s == SCOPE_DEV_IDENTITY));

        // (2) Empty allow-list: both literal `Some([])` and DB-normalized `Some(["dev:identity"])`
        //     block every non-identity scope and ALWAYS keep `dev:identity` usable.
        let empty_raw = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(Vec::new()),
            guests_allowed: true,
        };
        let empty_selectable = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(owned(&[SCOPE_DEV_IDENTITY])),
            guests_allowed: true,
        };
        for (label, policy) in [
            ("literal_empty", &empty_raw),
            ("identity_only", &empty_selectable),
        ] {
            for role in ["owner", "admin", "member", GUEST_ROLE] {
                let effective = policy.effective_scopes_for_role(&granted, role);
                let blocked = policy.blocked_scopes_for_role(&granted, role);
                assert_eq!(
                    effective,
                    owned(&[SCOPE_DEV_IDENTITY]),
                    "{label}/{role} must keep dev:identity alone"
                );
                assert_eq!(
                    blocked, non_identity,
                    "{label}/{role} must block every non-identity scope once"
                );
                assert!(
                    !blocked.iter().any(|s| s == SCOPE_DEV_IDENTITY),
                    "{label}/{role} must never mark dev:identity blocked"
                );
                let unique: std::collections::BTreeSet<&str> =
                    blocked.iter().map(String::as_str).collect();
                assert_eq!(
                    unique.len(),
                    blocked.len(),
                    "{label}/{role} must have 0 duplicate blocked scopes"
                );
            }
        }

        // (3) Partial allow-list: allowed scopes remain usable, disallowed granted scopes are
        //     blocked once, even when workspace cap and guest role ceiling both block the same scope
        //     or when granted scopes contain duplicate entries.
        let partial = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(owned(&[
                SCOPE_DEV_IDENTITY,
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ,
            ])),
            guests_allowed: true,
        };
        let member_blocked = partial.blocked_scopes_for_role(&granted, "member");
        assert_eq!(
            member_blocked,
            owned(&[
                SCOPE_DEV_MESSAGES_WRITE,
                SCOPE_DEV_INBOX_READ,
                SCOPE_DEV_SEARCH
            ])
        );
        // Guest overlaps on `dev:messages:write` and `dev:search` (blocked by BOTH workspace cap
        // and guest role ceiling): still appears once, never duplicated.
        let guest_blocked = partial.blocked_scopes_for_role(&granted, GUEST_ROLE);
        assert_eq!(guest_blocked, member_blocked);
        assert_eq!(
            partial.effective_scopes_for_role(&granted, GUEST_ROLE),
            owned(&[
                SCOPE_DEV_IDENTITY,
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ
            ])
        );

        let duplicated_input = owned(&[
            SCOPE_DEV_IDENTITY,
            SCOPE_DEV_IDENTITY,
            SCOPE_DEV_CHANNELS_READ,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_SEARCH,
            SCOPE_DEV_SEARCH,
        ]);
        let dedup_blocked = partial.blocked_scopes_for_role(&duplicated_input, GUEST_ROLE);
        assert_eq!(
            dedup_blocked,
            owned(&[SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_SEARCH])
        );
        let dedup_effective = partial.effective_scopes_for_role(&duplicated_input, GUEST_ROLE);
        assert_eq!(
            dedup_effective,
            owned(&[SCOPE_DEV_IDENTITY, SCOPE_DEV_CHANNELS_READ])
        );

        // (4) Widening back to every scope recovers to 0 blocked scopes for the same granted set.
        let widened = WorkspaceDevAccessPolicy {
            policy: DevAccessPolicy::Members,
            allowed_scopes: Some(owned(&DEV_SCOPES)),
            guests_allowed: true,
        };
        assert_eq!(
            widened.effective_scopes_for_role(&granted, "member"),
            granted
        );
        assert!(widened
            .blocked_scopes_for_role(&granted, "member")
            .is_empty());
    }
}
