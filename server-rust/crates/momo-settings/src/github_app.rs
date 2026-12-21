//! GitHub App credentials at rest, the registration manifest and the one-time
//! state that guards it (#3947 E-GH1 / ADR-0205 D1·D2·D6).
//!
//! ## What this module holds on to
//!
//! 1. **The instance's own integration credential, sealed.** The App's private
//!    key (`pem`) and webhook secrets are stored as AES-GCM sealed boxes under
//!    a key derived from the dedicated `GITHUB_APP_MASTER_KEY` with its own
//!    domain (`momo.github_app.key.v1\n`) — a leak of any other master key
//!    cannot open them, and this one cannot open any other. The wire layout is
//!    the same `version(0x01) || nonce(12) || ct || tag(16)` the provider link
//!    uses ([`crate::crypto`]).
//! 2. **One place opens the PEM: the worker's GitHub gate.** [`open_github_pem`]
//!    has exactly **one** call site in the whole Rust tree, in
//!    `bins/momo-agent-worker/src/github_gate.rs` — the single GitHub gate
//!    module of ADR-0205 as amended 2026-12-10 §2-3 (invariant 2, acceptance
//!    A2). The api binary names it zero times. `tests::
//!    the_pem_open_function_has_exactly_one_call_site_in_the_worker_gate` walks
//!    the whole Rust tree and fails the moment a handler, another worker module,
//!    another binary or a test names it.
//! 3. **The manifest asks for exactly five permissions: three reads, two writes.**
//!    [`GITHUB_DEFAULT_PERMISSIONS`] is the whole `default_permissions` object
//!    (ADR-0205 D6 as amended 2026-12-10 §1, acceptance A1): `metadata` ·
//!    `issues` · `checks` read, `contents` · `pull_requests` write. Adding any
//!    other permission (`workflows`, `administration`, `secrets`, `actions`,
//!    `deployments`, an issue write …), changing a level, or dropping a line
//!    fails a test by name.
//! 4. **The state is one-time and stored as a hash.** The manifest flow's CSRF
//!    state is `<workspace uuid>.<32 random bytes>`; only SHA-256 of the whole
//!    string is stored, and [`consume_manifest_claim`] spends it atomically.
//!
//! Every function takes a caller-supplied `&mut PgConnection`: the GUC that
//! unlocks `github_app` (`app.github_app_admin`) is bound only by
//! `momo_db::with_github_app_admin_tx`, after the route's instance-operator gate.

use momo_db::DbError;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};

use crate::crypto::{CryptoError, SEALED_BOX_VERSION};

/// Sealing domain for every GitHub App secret (ADR-0205 D1).
pub const GITHUB_KEY_DOMAIN: &[u8] = b"momo.github_app.key.v1\n";

const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

/// The webhook secret rotation overlap (ADR-0205 D7: 「초안 24시간」).
pub const WEBHOOK_SECRET_OVERLAP_HOURS: i64 = 24;

/// GitHub allows an hour between the manifest POST and the code conversion;
/// the one-time state lives exactly as long.
pub const MANIFEST_STATE_TTL_SECONDS: i64 = 3600;

/// `default_permissions` of the registration manifest — ADR-0205 D6 as amended
/// 2026-12-10 §1 (acceptance A1). **Exactly five lines: three reads, two writes.**
/// `contents: write` (make a branch, commit files — it also covers the `push` and
/// `release` events) and `pull_requests: write` (open a PR) are for the signal
/// flow's pull requests (ADR-0235 D8). Everything else — `workflows`,
/// `administration`, `secrets`, `actions`, `deployments`, issue writes — is
/// never asked for. The write grant only reaches an installation once its
/// account owner accepts it (`installation.new_permissions_accepted`); until
/// then GitHub keeps the old read grant and notifications keep flowing.
pub const GITHUB_DEFAULT_PERMISSIONS: [(&str, &str); 5] = [
    ("metadata", "read"),
    ("issues", "read"),
    ("checks", "read"),
    ("contents", "write"),
    ("pull_requests", "write"),
];

/// `default_events` of the manifest (ADR-0205 D6). `installation` and
/// `installation_repositories` are delivered to every App and are not listed.
pub const GITHUB_DEFAULT_EVENTS: [&str; 7] = [
    "pull_request",
    "pull_request_review",
    "issues",
    "issue_comment",
    "check_suite",
    "push",
    "release",
];

// ---------------------------------------------------------------------------
// sealing
// ---------------------------------------------------------------------------

/// Which GitHub App secret a box holds. The slot is bound into the AES-GCM **associated data**,
/// so a box sealed as the PEM does not authenticate when opened as a webhook secret, and the
/// other way round. That makes the grep guard on the PEM opener a real boundary instead of a
/// naming convention: no other opener in this file can read the PEM column.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GithubSecretSlot {
    Pem,
    WebhookSecret,
}

impl GithubSecretSlot {
    fn aad(self) -> &'static [u8] {
        match self {
            GithubSecretSlot::Pem => b"momo.github_app.slot.v1:pem",
            GithubSecretSlot::WebhookSecret => b"momo.github_app.slot.v1:webhook_secret",
        }
    }
}

/// `SHA256("momo.github_app.key.v1\n" || masterKey)`.
fn symmetric_key(master_key: &str) -> Key<Aes256Gcm> {
    let mut hasher = Sha256::new();
    hasher.update(GITHUB_KEY_DOMAIN);
    hasher.update(master_key.as_bytes());
    let digest = hasher.finalize();
    *Key::<Aes256Gcm>::from_slice(&digest)
}

/// Seal a GitHub App secret (the PEM or a webhook secret). Trimmed first, so a
/// value pasted with a trailing newline seals to the secret the operator meant.
pub fn seal_github_secret(
    plaintext: &str,
    master_key: &str,
    slot: GithubSecretSlot,
) -> Result<Vec<u8>, CryptoError> {
    let trimmed = plaintext.trim();
    if trimmed.is_empty() {
        return Err(CryptoError::EmptyPlaintext);
    }
    let cipher = Aes256Gcm::new(&symmetric_key(master_key));
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: trimmed.as_bytes(),
                aad: slot.aad(),
            },
        )
        .map_err(|_| CryptoError::MalformedCiphertext)?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + ciphertext.len());
    out.push(SEALED_BOX_VERSION);
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

fn open_github_secret(
    sealed: &[u8],
    master_key: &str,
    slot: GithubSecretSlot,
) -> Result<String, CryptoError> {
    let (version, body) = sealed
        .split_first()
        .ok_or(CryptoError::MalformedCiphertext)?;
    if *version != SEALED_BOX_VERSION {
        return Err(CryptoError::BadVersion);
    }
    if body.len() <= NONCE_LEN + TAG_LEN {
        return Err(CryptoError::MalformedCiphertext);
    }
    let (nonce_bytes, ciphertext) = body.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new(&symmetric_key(master_key));
    let opened = cipher
        .decrypt(
            Nonce::from_slice(nonce_bytes),
            Payload {
                msg: ciphertext,
                aad: slot.aad(),
            },
        )
        .map_err(|_| CryptoError::MalformedCiphertext)?;
    String::from_utf8(opened).map_err(|_| CryptoError::InvalidUtf8)
}

/// Open a sealed webhook secret (signature verification — E-GH2).
pub fn open_github_webhook_secret(sealed: &[u8], master_key: &str) -> Result<String, CryptoError> {
    open_github_secret(sealed, master_key, GithubSecretSlot::WebhookSecret)
}

/// Open the sealed App private key.
///
/// **One caller: the worker's GitHub gate** (`momo-agent-worker`'s
/// `github_gate.rs`, ADR-0205 증보 2026-12-10 §2-3). Do not add another: the
/// walk in this file's tests fails the PR that does.
pub fn open_github_pem(sealed: &[u8], master_key: &str) -> Result<String, CryptoError> {
    open_github_secret(sealed, master_key, GithubSecretSlot::Pem)
}

/// Does `value` look like a PEM private key block? A paste-form sanity check,
/// not a validation of the key.
pub fn looks_like_pem_private_key(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.starts_with("-----BEGIN ")
        && trimmed.contains("PRIVATE KEY-----")
        && trimmed.contains("-----END ")
}

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

/// Who will own the App on GitHub: a personal account or an organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestOwner {
    User,
    Organization(String),
}

/// A GitHub organization login: 1-39 of `[A-Za-z0-9-]`, no edge hyphen.
pub fn is_valid_org_login(value: &str) -> bool {
    let len = value.len();
    (1..=39).contains(&len)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && !value.starts_with('-')
        && !value.ends_with('-')
}

/// Where the operator's browser POSTs the manifest.
pub fn manifest_registration_url(owner: &ManifestOwner, state: &str) -> String {
    let state = percent_encode(state);
    match owner {
        ManifestOwner::User => format!("https://github.com/settings/apps/new?state={state}"),
        ManifestOwner::Organization(org) => {
            format!("https://github.com/organizations/{org}/settings/apps/new?state={state}")
        }
    }
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The manifest GitHub receives (ADR-0205 D2). `public_base_url` is the
/// instance's public https origin (no trailing slash).
///
/// `public: false` — the App installs only on the account that owns it — and
/// `request_oauth_on_install: false`: oort never asks for, receives or keeps a
/// person's GitHub token (ADR-0113 D1-B stays rejected).
pub fn build_manifest(public_base_url: &str, app_name: &str) -> serde_json::Value {
    let base = public_base_url.trim_end_matches('/');
    let permissions: serde_json::Map<String, serde_json::Value> = GITHUB_DEFAULT_PERMISSIONS
        .iter()
        .map(|(name, level)| ((*name).to_string(), serde_json::Value::from(*level)))
        .collect();
    serde_json::json!({
        "name": app_name,
        "url": base,
        "hook_attributes": {
            "url": format!("{base}/v1/integrations/github/webhook"),
            "active": true,
        },
        "redirect_url": format!("{base}/v1/integrations/github/app/callback"),
        "setup_url": format!("{base}/v1/integrations/github/setup"),
        "description": "oort가 저장소의 PR·이슈·체크·push·release 소식을 채널로 받아 오고, 신호에서 시작한 일을 새 가지에 커밋하고 PR을 열어요. 코드 쓰기 권한(contents: write)은 새 가지를 만들고 커밋하려고, PR 쓰기 권한(pull_requests: write)은 PR을 열려고 요청해요. 이슈 · 체크 · 메타데이터는 읽기만 해요.",
        "public": false,
        "request_oauth_on_install": false,
        "default_events": GITHUB_DEFAULT_EVENTS,
        "default_permissions": permissions,
    })
}

/// A GitHub App name (≤ 34 chars, `[A-Za-z0-9 -]`) a person can read, derived from
/// the instance host's **first label**: `https://oort-team.up.railway.app` ->
/// `oort-team`, `https://chat.example.com` -> `oort-chat`. (The old rule joined the
/// whole host, `oort-oort-team-up-railway-app`; #4333.) A label already starting
/// with `oort` is not prefixed again.
///
/// GitHub App names are globally unique and capped at 34 characters. Two rules
/// keep a long or crowded host from colliding with another instance's name:
/// a name longer than 34 characters keeps its first 29 and ends in `-` plus four
/// hex digits of the **whole host** (so two long hosts that share a prefix differ),
/// and an instance whose name is taken anyway can rename it on GitHub's own form
/// (the manifest only pre-fills it).
pub fn default_app_name(public_base_url: &str) -> String {
    let host = public_base_url
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split(['/', ':'])
        .next()
        .unwrap_or("");
    let label = host.split('.').next().unwrap_or("");
    let slug: String = label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let slug = slug.trim_matches('-');
    // A bare IPv4 host (`10.0.0.5`) has no readable label.
    let readable = !slug.is_empty() && !slug.bytes().all(|b| b.is_ascii_digit());
    let name = if !readable {
        "oort".to_string()
    } else if slug.starts_with("oort") {
        slug.to_string()
    } else {
        format!("oort-{slug}")
    };
    if name.len() <= 34 {
        return name;
    }
    let digest = Sha256::digest(host.as_bytes());
    let tag = format!("{:02x}{:02x}", digest[0], digest[1]);
    let head = name[..29].trim_end_matches('-');
    format!("{head}-{tag}")
}

// ---------------------------------------------------------------------------
// one-time state
// ---------------------------------------------------------------------------

/// A fresh state token, `<workspace uuid>.<64 hex chars of CSPRNG>`. The uuid is
/// a **lookup hint** for the unauthenticated callback (it must know which tenant
/// to open); it grants nothing — the hash match does.
pub fn new_state_token(workspace_id: Uuid) -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)?;
    let mut random = String::with_capacity(64);
    for byte in bytes {
        random.push_str(&format!("{byte:02x}"));
    }
    Ok(format!("{workspace_id}.{random}"))
}

/// SHA-256 of the whole token — the only form that is stored.
pub fn state_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// The workspace hint in a token, if the token has the right shape.
pub fn state_workspace_hint(token: &str) -> Option<Uuid> {
    let (workspace, random) = token.split_once('.')?;
    if random.len() != 64 || !random.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Uuid::parse_str(workspace).ok()
}

/// What the operator said the App would belong to. The callback holds GitHub's answer to it:
/// a state that leaked cannot be paired with a `code` for an App made under another account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestIntent {
    /// `User` or `Organization`, as GitHub names account types.
    pub owner_type: String,
    /// The organization login, when `owner_type` is `Organization`.
    pub owner_login: Option<String>,
}

impl ManifestIntent {
    pub fn from_owner(owner: &ManifestOwner) -> ManifestIntent {
        match owner {
            ManifestOwner::User => ManifestIntent {
                owner_type: "User".to_string(),
                owner_login: None,
            },
            ManifestOwner::Organization(org) => ManifestIntent {
                owner_type: "Organization".to_string(),
                owner_login: Some(org.clone()),
            },
        }
    }

    /// Does the account that GitHub says owns the new App match what the operator asked for?
    /// Logins are case-insensitive on GitHub. A personal-account flow cannot name the login in
    /// advance (it is whoever approves in their browser), so it pins the account *type* only.
    pub fn matches(&self, owner_type: &str, owner_login: &str) -> bool {
        self.owner_type == owner_type
            && self
                .owner_login
                .as_deref()
                .is_none_or(|expected| expected.eq_ignore_ascii_case(owner_login))
    }
}

/// A spent manifest state: who minted it and what they asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsumedManifestClaim {
    pub member_id: Uuid,
    pub intent: ManifestIntent,
}

/// Record a manifest-flow state for `member` (the operator who pressed 「GitHub
/// 앱 만들기」). Runs inside the operator's tenant transaction.
pub async fn insert_manifest_claim(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    hash: &[u8],
    intent: &ManifestIntent,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO github_link_claim \
           (workspace_id, member_id, purpose, state_hash, owner_type, owner_login, expires_at) \
         VALUES ($1, $2, 'app_manifest', $3, $4, $5, now() + make_interval(secs => $6))",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(hash)
    .bind(&intent.owner_type)
    .bind(intent.owner_login.as_deref())
    .bind(MANIFEST_STATE_TTL_SECONDS as f64)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Spend a manifest-flow state: exactly one caller can win, and only before the
/// state expires. Returns the member who minted it and what they asked for.
pub async fn consume_manifest_claim(
    conn: &mut PgConnection,
    hash: &[u8],
) -> Result<Option<ConsumedManifestClaim>, DbError> {
    let row: Option<(Uuid, String, Option<String>)> = sqlx::query_as(
        "UPDATE github_link_claim \
            SET consumed_at = now() \
          WHERE state_hash = $1 \
            AND purpose = 'app_manifest' \
            AND consumed_at IS NULL \
            AND expires_at > now() \
          RETURNING member_id, owner_type, owner_login",
    )
    .bind(hash)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(
        |(member_id, owner_type, owner_login)| ConsumedManifestClaim {
            member_id,
            intent: ManifestIntent {
                owner_type,
                owner_login,
            },
        },
    ))
}

// ---------------------------------------------------------------------------
// storage
// ---------------------------------------------------------------------------

/// Everything a registration stores. The two ciphertexts are already sealed by
/// the caller — this module's SQL never sees a plaintext secret.
pub struct NewGithubApp<'a> {
    pub app_id: i64,
    pub slug: &'a str,
    pub client_id: &'a str,
    pub owner_login: &'a str,
    pub owner_type: &'a str,
    pub pem_sealed: &'a [u8],
    pub webhook_secret_sealed: &'a [u8],
    /// `manifest` or `paste`.
    pub source: &'a str,
    pub created_by: Option<Uuid>,
}

/// Insert the singleton. Returns `false` (and writes nothing) when an App is
/// already registered — the manifest callback never overwrites a live App.
pub async fn insert_github_app(
    conn: &mut PgConnection,
    app: &NewGithubApp<'_>,
) -> Result<bool, DbError> {
    let inserted = sqlx::query(
        "INSERT INTO github_app \
           (app_id, slug, client_id, owner_login, owner_type, pem_ciphertext, \
            webhook_secret_ciphertext, source, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(app.app_id)
    .bind(app.slug)
    .bind(app.client_id)
    .bind(app.owner_login)
    .bind(app.owner_type)
    .bind(app.pem_sealed)
    .bind(app.webhook_secret_sealed)
    .bind(app.source)
    .bind(app.created_by)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    Ok(inserted == 1)
}

/// Paste-form write: insert, or replace the singleton. When the App id is
/// unchanged the previous webhook secret keeps verifying for the overlap window
/// (ADR-0205 D7); a different App id starts clean.
pub async fn upsert_github_app(
    conn: &mut PgConnection,
    app: &NewGithubApp<'_>,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO github_app \
           (app_id, slug, client_id, owner_login, owner_type, pem_ciphertext, \
            webhook_secret_ciphertext, source, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         ON CONFLICT (id) DO UPDATE SET \
           webhook_secret_previous_ciphertext = \
             CASE WHEN github_app.app_id = EXCLUDED.app_id \
                  THEN github_app.webhook_secret_ciphertext END, \
           previous_valid_until = \
             CASE WHEN github_app.app_id = EXCLUDED.app_id \
                  THEN now() + make_interval(hours => $10) END, \
           app_id = EXCLUDED.app_id, \
           slug = EXCLUDED.slug, \
           client_id = EXCLUDED.client_id, \
           owner_login = EXCLUDED.owner_login, \
           owner_type = EXCLUDED.owner_type, \
           pem_ciphertext = EXCLUDED.pem_ciphertext, \
           webhook_secret_ciphertext = EXCLUDED.webhook_secret_ciphertext, \
           source = EXCLUDED.source, \
           created_by = EXCLUDED.created_by, \
           updated_at = now()",
    )
    .bind(app.app_id)
    .bind(app.slug)
    .bind(app.client_id)
    .bind(app.owner_login)
    .bind(app.owner_type)
    .bind(app.pem_sealed)
    .bind(app.webhook_secret_sealed)
    .bind(app.source)
    .bind(app.created_by)
    .bind(WEBHOOK_SECRET_OVERLAP_HOURS as i32)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// What the operator surface may show about the registered App. No ciphertext
/// column is selected, so none can reach a response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubAppStatus {
    pub app_id: i64,
    pub slug: String,
    pub client_id: String,
    pub owner_login: String,
    pub owner_type: String,
    pub source: String,
    pub created_by: Option<Uuid>,
    pub created_at_ms: i64,
    /// A previous webhook secret still verifies (rotation overlap window open).
    pub rotation_window_open: bool,
}

type StatusRow = (
    i64,
    String,
    String,
    String,
    String,
    String,
    Option<Uuid>,
    i64,
    bool,
);

pub async fn read_github_app_status(
    conn: &mut PgConnection,
) -> Result<Option<GithubAppStatus>, DbError> {
    let row: Option<StatusRow> = sqlx::query_as(
        "SELECT app_id, slug, client_id, owner_login, owner_type, source, created_by, \
                floor(extract(epoch from created_at) * 1000)::bigint, \
                (previous_valid_until IS NOT NULL AND previous_valid_until > now()) \
           FROM github_app \
          WHERE id = true \
          LIMIT 1",
    )
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(
        |(
            app_id,
            slug,
            client_id,
            owner_login,
            owner_type,
            source,
            created_by,
            created_at_ms,
            rotation_window_open,
        )| GithubAppStatus {
            app_id,
            slug,
            client_id,
            owner_login,
            owner_type,
            source,
            created_by,
            created_at_ms,
            rotation_window_open,
        },
    ))
}

// ---------------------------------------------------------------------------
// the worker gate's reads (ADR-0205 증보 2026-12-10 §2-3)
// ---------------------------------------------------------------------------

/// Does a GitHub `permissions` object hold both writes the manifest asks for
/// (`contents: write` and `pull_requests: write`)? A missing object, a missing
/// line, a read, an `admin` or a non-string is `false`.
///
/// One truth for both readers: the signed `installation` event (its
/// `installation.permissions`) and the worker gate's live check (the
/// `permissions` of `GET /app/installations/{id}`).
pub fn permissions_grant_both_writes(permissions: Option<&serde_json::Value>) -> bool {
    let level = |name: &str| {
        permissions
            .and_then(|permissions| permissions.get(name))
            .and_then(serde_json::Value::as_str)
    };
    level("contents") == Some("write") && level("pull_requests") == Some("write")
}

/// The registered App's id and its **sealed** private key — what the worker's
/// GitHub gate needs to sign an App JWT. Nothing else of the row.
///
/// `Debug` prints the id and the box length only.
pub struct SealedAppKey {
    pub app_id: i64,
    pem_ciphertext: Vec<u8>,
}

impl SealedAppKey {
    /// The sealed box, for the one opener.
    pub fn sealed_pem(&self) -> &[u8] {
        &self.pem_ciphertext
    }
}

impl std::fmt::Debug for SealedAppKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SealedAppKey")
            .field("app_id", &self.app_id)
            .field("sealed_len", &self.pem_ciphertext.len())
            .finish()
    }
}

/// Read the App id and the sealed PEM. The worker connects as its all-tenant
/// role (the existing exception of 140_github_app.sql); a tenant session sees
/// no row (`github_app` answers only the operator and ingress GUCs).
pub async fn read_sealed_app_key(conn: &mut PgConnection) -> Result<Option<SealedAppKey>, DbError> {
    let row: Option<(i64, Vec<u8>)> =
        sqlx::query_as("SELECT app_id, pem_ciphertext FROM github_app WHERE id = true LIMIT 1")
            .fetch_optional(&mut *conn)
            .await?;
    Ok(row.map(|(app_id, pem_ciphertext)| SealedAppKey {
        app_id,
        pem_ciphertext,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};

    const PEM: &str =
        "-----BEGIN RSA PRIVATE KEY-----\nPEM-MARKER-0001\n-----END RSA PRIVATE KEY-----";

    #[test]
    fn a_sealed_secret_round_trips_under_its_own_master_key() {
        let sealed = seal_github_secret(
            &format!("  {PEM}\n"),
            "github-master",
            GithubSecretSlot::Pem,
        )
        .expect("seal");
        assert_eq!(sealed[0], SEALED_BOX_VERSION);
        assert_eq!(
            open_github_pem(&sealed, "github-master").expect("open"),
            PEM
        );
        assert!(
            !sealed.windows(10).any(|w| w == b"PEM-MARKER"),
            "the plaintext must not appear in the box"
        );
    }

    /// The domain is the point of a dedicated key: the provider-link key (same
    /// string!) must not open a GitHub box, and the reverse.
    #[test]
    fn the_provider_link_domain_cannot_open_a_github_box_even_with_the_same_key_string() {
        let sealed = seal_github_secret(
            "whsec-marker-0001",
            "same-string",
            GithubSecretSlot::WebhookSecret,
        )
        .expect("seal");
        assert_eq!(
            crate::crypto::open_bearer(&sealed, "same-string"),
            Err(CryptoError::MalformedCiphertext)
        );
        let provider = crate::crypto::seal_bearer("sk-live-abcdefgh", "same-string").expect("seal");
        assert_eq!(
            open_github_webhook_secret(&provider, "same-string"),
            Err(CryptoError::MalformedCiphertext)
        );
    }

    #[test]
    fn another_master_key_and_a_flipped_byte_both_fail() {
        let mut sealed =
            seal_github_secret("whsec-marker-0001", "one", GithubSecretSlot::WebhookSecret)
                .expect("seal");
        assert!(open_github_webhook_secret(&sealed, "two").is_err());
        let last = sealed.len() - 1;
        sealed[last] ^= 1;
        assert!(open_github_webhook_secret(&sealed, "one").is_err());
        assert_eq!(
            seal_github_secret("  ", "one", GithubSecretSlot::WebhookSecret),
            Err(CryptoError::EmptyPlaintext)
        );
    }

    /// ADR-0205 D6 as amended 2026-12-10 §1 / acceptance A1. The set is
    /// compared whole: adding any permission, changing a level, or removing a
    /// line makes this fail.
    #[test]
    fn the_manifest_asks_for_exactly_three_reads_and_two_writes() {
        let manifest = build_manifest("https://oort.example.com", "oort-test");
        let permissions: BTreeMap<String, String> = manifest["default_permissions"]
            .as_object()
            .expect("default_permissions is an object")
            .iter()
            .map(|(k, v)| {
                (
                    k.clone(),
                    v.as_str().expect("level is a string").to_string(),
                )
            })
            .collect();
        let expected: BTreeMap<String, String> = [
            ("metadata", "read"),
            ("issues", "read"),
            ("checks", "read"),
            ("contents", "write"),
            ("pull_requests", "write"),
        ]
        .iter()
        .map(|(name, level)| ((*name).to_string(), (*level).to_string()))
        .collect();
        assert_eq!(permissions, expected);
        // Named on purpose: the permissions the amendment refuses (ADR-0205 증보 2026-12-10 §1).
        for refused in [
            "workflows",
            "administration",
            "secrets",
            "actions",
            "deployments",
            "statuses",
            "environments",
        ] {
            assert!(
                !permissions.contains_key(refused),
                "{refused} is never asked for"
            );
        }
        assert_eq!(
            permissions.get("issues").map(String::as_str),
            Some("read"),
            "issues stay read: no issue or comment writes"
        );
        let writes: Vec<&str> = permissions
            .iter()
            .filter(|(_, level)| level.as_str() != "read")
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(writes, ["contents", "pull_requests"], "exactly two writes");
        assert!(
            permissions
                .values()
                .all(|level| level == "read" || level == "write"),
            "no admin level, ever"
        );
        // The constant and the manifest are the same thing.
        assert_eq!(GITHUB_DEFAULT_PERMISSIONS.len(), 5);
        assert_eq!(permissions.len(), GITHUB_DEFAULT_PERMISSIONS.len());
    }

    #[test]
    fn the_manifest_is_private_takes_no_user_token_and_lists_the_d6_events() {
        let manifest = build_manifest("https://oort.example.com/", "oort-test");
        assert_eq!(manifest["public"], false);
        assert_eq!(manifest["request_oauth_on_install"], false);
        assert_eq!(
            manifest["hook_attributes"]["url"],
            "https://oort.example.com/v1/integrations/github/webhook"
        );
        assert_eq!(
            manifest["redirect_url"],
            "https://oort.example.com/v1/integrations/github/app/callback"
        );
        let events: Vec<&str> = manifest["default_events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(events, GITHUB_DEFAULT_EVENTS.to_vec());
        // No client-credential or callback_urls field: no user OAuth is asked for.
        assert!(manifest.get("callback_urls").is_none());
    }

    #[test]
    fn org_logins_and_app_names_are_policed() {
        assert!(is_valid_org_login("yeomyeonggeori"));
        assert!(is_valid_org_login("a-b-1"));
        for bad in ["", "-a", "a-", "a/b", "a b", "a?x=1", &"x".repeat(40)] {
            assert!(!is_valid_org_login(bad), "{bad}");
        }
        // First label only, never the whole host (#4333).
        assert_eq!(default_app_name("https://momo.example.com"), "oort-momo");
        assert_eq!(
            default_app_name("https://oort-team.up.railway.app"),
            "oort-team"
        );
        assert_eq!(default_app_name("https://OORT.example.com/"), "oort");
        assert_eq!(default_app_name("https://10.0.0.5:8443"), "oort");
        assert_eq!(default_app_name("   "), "oort");
        // A long label is cut and tagged by the whole host: no longer than GitHub allows,
        // and two hosts sharing a long prefix do not collapse into one name.
        let long_a = default_app_name("https://a-very-long-instance-name-for-the-team.example.com");
        let long_b = default_app_name("https://a-very-long-instance-name-for-the-team.example.org");
        assert!(
            long_a.len() <= 34 && long_b.len() <= 34,
            "{long_a} {long_b}"
        );
        assert_ne!(long_a, long_b);
        assert!(
            long_a.starts_with("oort-a-very-long-instance-nam"),
            "{long_a}"
        );
        for name in [&long_a, &long_b] {
            assert!(
                name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                "{name}"
            );
        }
        assert_eq!(
            manifest_registration_url(&ManifestOwner::Organization("acme".into()), "a b"),
            "https://github.com/organizations/acme/settings/apps/new?state=a%20b"
        );
    }

    #[test]
    fn a_state_token_carries_a_hint_and_only_its_hash_is_kept() {
        let workspace = Uuid::new_v4();
        let token = new_state_token(workspace).expect("state");
        assert_eq!(state_workspace_hint(&token), Some(workspace));
        assert_ne!(token, new_state_token(workspace).expect("state"));
        assert_eq!(state_hash(&token).len(), 32);
        assert!(!state_hash(&token)
            .windows(8)
            .any(|w| token.as_bytes().windows(8).any(|t| t == w)));
        for bad in ["", "x", "not-a-uuid.abcd", &format!("{workspace}.short")] {
            assert_eq!(state_workspace_hint(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_pem_paste_check_is_a_shape_check() {
        assert!(looks_like_pem_private_key(PEM));
        assert!(looks_like_pem_private_key(
            "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"
        ));
        assert!(!looks_like_pem_private_key("whsec-not-a-pem"));
        assert!(!looks_like_pem_private_key(
            "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----"
        ));
    }

    /// The slot is part of the AEAD, so the webhook opener cannot read the PEM column (and the
    /// PEM opener cannot read a webhook secret) even under the right master key.
    #[test]
    fn a_pem_box_does_not_open_as_a_webhook_secret_and_the_reverse() {
        let pem_box = seal_github_secret(PEM, "k", GithubSecretSlot::Pem).expect("seal");
        let hook_box =
            seal_github_secret("whsec-marker-0001", "k", GithubSecretSlot::WebhookSecret)
                .expect("seal");
        assert_eq!(
            open_github_webhook_secret(&pem_box, "k"),
            Err(CryptoError::MalformedCiphertext),
            "the webhook opener must not be a back door to the PEM"
        );
        assert_eq!(
            open_github_pem(&hook_box, "k"),
            Err(CryptoError::MalformedCiphertext)
        );
        assert_eq!(open_github_pem(&pem_box, "k").expect("own slot"), PEM);
        assert_eq!(
            open_github_webhook_secret(&hook_box, "k").expect("own slot"),
            "whsec-marker-0001"
        );
    }

    #[test]
    fn a_manifest_intent_pins_the_account_the_operator_asked_for() {
        let org = ManifestIntent::from_owner(&ManifestOwner::Organization("Acme".into()));
        assert!(
            org.matches("Organization", "acme"),
            "logins are case-insensitive"
        );
        assert!(!org.matches("Organization", "evil-corp"));
        assert!(
            !org.matches("User", "acme"),
            "an org flow does not accept a personal App"
        );
        let user = ManifestIntent::from_owner(&ManifestOwner::User);
        assert!(user.matches("User", "anyone"));
        assert!(!user.matches("Organization", "acme"));
    }

    /// The consent screen says what the two writes are for (a branch with commits, a PR) and
    /// claims neither less than is asked for nor more: it names every requested write with its
    /// level, never names a write that is not requested, and never denies writing or code access.
    #[test]
    fn the_manifest_description_matches_the_permissions_it_requests() {
        let manifest = build_manifest("https://oort.example.com", "oort-test");
        let description = manifest["description"].as_str().unwrap();
        for (name, level) in GITHUB_DEFAULT_PERMISSIONS {
            if level == "write" {
                assert!(
                    description.contains(&format!("{name}: write")),
                    "the consent screen must name the {name} write it asks for: {description}"
                );
            }
        }
        assert!(
            description.contains("가지") && description.contains("커밋"),
            "it must say a branch is made and committed to: {description}"
        );
        assert!(
            description.contains("PR을 열"),
            "it must say a PR is opened: {description}"
        );
        // Not more than is asked for: no write the manifest does not request, no merge.
        for (name, level) in GITHUB_DEFAULT_PERMISSIONS {
            if level == "read" {
                assert!(
                    !description.contains(&format!("{name}: write")),
                    "{name} is read only: {description}"
                );
            }
        }
        for unrequested in [
            "workflows",
            "administration",
            "secrets",
            "actions",
            "deployments",
            "머지",
            "merge",
        ] {
            assert!(
                !description.contains(unrequested),
                "the consent screen must not claim {unrequested}: {description}"
            );
        }
        // Not less than is asked for: no sentence that denies code access or writing.
        for denial in [
            "코드는 읽지 않아요",
            "코드를 읽지 않아요",
            "쓰기 권한은 없",
            "읽기만 받아요",
            "contents: read",
            "pull_requests: read",
        ] {
            assert!(
                !description.contains(denial),
                "the description must not deny what it asks for ({denial}): {description}"
            );
        }
    }

    // -- acceptance 7 / 증보 A2: the opener walk -----------------------------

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

    /// The production half of a file: everything before its `#[cfg(test)] mod tests`.
    fn production_half(text: &str) -> &str {
        text.split("#[cfg(test)]\nmod tests")
            .next()
            .expect("production half")
    }

    /// Lines that name `needle` outside a `//` comment.
    fn naming_lines<'a>(text: &'a str, needle: &str) -> Vec<&'a str> {
        text.lines()
            .filter(|line| line.contains(needle) && !line.trim_start().starts_with("//"))
            .collect()
    }

    /// ADR-0205 증보 2026-12-10 invariant 2 / acceptance A2: the PEM opener is named in exactly
    /// two files of `server-rust/` — here (its definition, plus tests) and the worker's GitHub gate
    /// (one call, in production code). Every other `.rs` file — the api binary, every other
    /// worker module, every other binary and crate, **and every integration test** — names it
    /// zero times, comments included. Both files are matched by canonical path, so a second
    /// `github_app.rs` or `github_gate.rs` elsewhere inherits no exemption.
    #[test]
    fn the_pem_open_function_has_exactly_one_call_site_in_the_worker_gate() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"))
            .canonicalize()
            .expect("canonical manifest dir");
        let root = manifest
            .join("../..")
            .canonicalize()
            .expect("server-rust root");
        let mut files = Vec::new();
        rust_sources(&root, &mut files);
        assert!(files.len() > 100, "the walk found {} files", files.len());
        let this_file = manifest.join("src/github_app.rs");
        let gate_file = root.join("bins/momo-agent-worker/src/github_gate.rs");
        assert!(
            files.contains(&this_file),
            "the walk must reach this very file"
        );
        assert!(
            files.contains(&gate_file),
            "the walk must reach the worker's GitHub gate"
        );
        let needle = ["open_github", "_pem"].concat();
        let mut offenders = Vec::new();
        let mut api_offenders = Vec::new();
        for path in &files {
            if *path == this_file || *path == gate_file {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(path) else {
                continue;
            };
            if text.contains(&needle) {
                offenders.push(path.display().to_string());
                if path.starts_with(root.join("bins/momo-server")) {
                    api_offenders.push(path.display().to_string());
                }
            }
        }
        assert!(
            api_offenders.is_empty(),
            "the api binary names the PEM opener: {api_offenders:?} (ADR-0205 증보 2026-12-10 \
             invariant 2: zero in the api)"
        );
        assert!(
            offenders.is_empty(),
            "PEM-opening function named outside momo-settings/src/github_app.rs and the worker's \
             github_gate.rs: {offenders:?} (ADR-0205 증보 2026-12-10 invariant 2)"
        );

        // Here: the production half names it once, at the definition.
        let own = std::fs::read_to_string(&this_file).expect("read self");
        let in_prod = naming_lines(production_half(&own), &needle);
        assert_eq!(
            in_prod.len(),
            1,
            "only the definition may name the PEM opener in this file's production code: {in_prod:?}"
        );
        assert!(in_prod[0].contains("pub fn "));

        // The gate: exactly one naming line in the whole file, and it is in production code.
        let gate = std::fs::read_to_string(&gate_file).expect("read the gate");
        let in_gate = naming_lines(&gate, &needle);
        assert_eq!(
            in_gate.len(),
            1,
            "the worker gate opens the PEM at exactly one place: {in_gate:?}"
        );
        assert_eq!(
            naming_lines(production_half(&gate), &needle).len(),
            1,
            "the gate's one opener is production code, not a test"
        );
        assert!(
            !in_gate[0].contains("pub fn "),
            "the gate calls the opener; it does not wrap it in a public function: {in_gate:?}"
        );
    }

    /// Both writes, as strings, are 「승인됨」; anything else is 「아직」. The same truth the signed
    /// receiver and the worker gate's live check read.
    #[test]
    fn both_writes_are_needed_for_the_write_grant() {
        use serde_json::json;
        assert!(permissions_grant_both_writes(Some(&json!({
            "metadata": "read", "issues": "read", "checks": "read",
            "contents": "write", "pull_requests": "write",
        }))));
        for not_yet in [
            json!({"metadata": "read", "contents": "read", "pull_requests": "read"}),
            json!({"contents": "write", "pull_requests": "read"}),
            json!({"contents": "read", "pull_requests": "write"}),
            json!({"contents": "write"}),
            json!({"contents": "admin", "pull_requests": "admin"}),
            json!({"contents": true, "pull_requests": true}),
            json!(null),
            json!({}),
        ] {
            assert!(!permissions_grant_both_writes(Some(&not_yet)), "{not_yet}");
        }
        assert!(!permissions_grant_both_writes(None));
    }

    #[test]
    fn a_sealed_app_key_prints_no_ciphertext() {
        let key = SealedAppKey {
            app_id: 7,
            pem_ciphertext: b"CIPHERTEXT-MARKER-6853".to_vec(),
        };
        let printed = format!("{key:?}");
        assert!(!printed.contains("CIPHERTEXT-MARKER"), "{printed}");
        assert!(printed.contains("app_id: 7"), "{printed}");
    }
}
