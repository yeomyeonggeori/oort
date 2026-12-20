//! `webhook_installation` + `webhook_secret_key` — every statement, in one place.
//!
//! Ports the management half of Swift `Routes/WebhookRoutes.swift` (:43-445).
//! The public ingress half (`POST /v1/webhooks/{ws}/{id}`, `POST /hooks/{token}`)
//! is ported by #1265 (`routes/webhook_ingress`).
//!
//! ## Why a create is this large
//!
//! Because ADR-0115 makes an installation four rows that only mean something
//! together, and all four must commit or none:
//!
//! ```text
//! workspace_plugin_install   the `external_webhook` reference plugin, upserted
//! member (kind='agent')      a dedicated non-login author — see below
//! membership                 that author, in the target channel
//! webhook_installation       + webhook_secret_key, the credential's metadata
//! ```
//!
//! The dedicated author is the part worth stating out loud: an ingress message
//! could have been attributed to the admin who installed the hook, and that
//! would make every CI notification look like something a person said. A
//! service member with `kind='agent'` avoids the impersonation while carrying no
//! `agent` row, no credential, no provider config and no ability to run — it is
//! a name and a face, and nothing that can act.
//!
//! ## What is never stored
//!
//! * a native HMAC secret — only the random `secret_ref` it is derived from;
//! * a Slack URL token — only `sha256:<hex>` of it.
//!
//! Both are answered exactly once, by create and by rotate, and this module has
//! no read that could return either.

use chrono::{DateTime, Utc};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::crypto;
use crate::ingress::{AutomationStage, IngressStatus, SignalSeverity, SignalType};

/// Server-only `message.props.kind` for channel notices on webhook agent/stage changes (ADR-0235 D2).
pub const WEBHOOK_SETTINGS_NOTICE_KIND: &str = "webhook_settings_changed";

/// The server-owned reference plugin migration 014 seeds. An installation is
/// always an install of *this* plugin; there is no other id a caller may name.
pub const PLUGIN_ID: &str = "external_webhook";

/// `0..=604800` — openapi `RotateWebhookRequest.overlapSeconds`, Swift
/// `WebhookRoutes.maximumRotationOverlapSeconds`.
pub const MAX_ROTATION_OVERLAP_SECONDS: i64 = 7 * 24 * 60 * 60;
/// What the panel offers and the spec defaults to: one day for a sender to be
/// updated before the previous credential stops working.
pub const DEFAULT_ROTATION_OVERLAP_SECONDS: i64 = 24 * 60 * 60;
/// `webhook_installation_label_ck` — `length(label) BETWEEN 1 AND 80`.
pub const LABEL_MAX_CHARS: usize = 80;
/// Server-fixed paths that PR automation can never modify or remove (ADR-0235 D2 · D8 · S7, #7762).
/// Mirrors `momo-agent-worker/src/github_gate_branch_pr.rs::is_server_denied`.
pub const SERVER_FIXED_PR_DENY_PATHS: &[&str] = &[".github/**", ".gitmodules", ".git/**"];
/// Maximum admin-added PR deny path rules per installation (`webhook_installation_pr_deny_paths_ck`).
pub const MAX_PR_DENY_PATHS: usize = 64;
/// Maximum byte length of a single PR deny path rule (matches `github_gate_branch_pr::MAX_WRITE_PATH_BYTES`).
pub const MAX_PR_DENY_PATH_BYTES: usize = 1024;

/// The three ingress dialects:
/// * `native` — per-install HMAC-SHA256 with a strict `{ text, event_type?, metadata? }` schema.
/// * `slack_compatible` — URL-secret model matching Slack/Mattermost legacy payloads.
/// * `raw_json` (#6711) — URL-secret model accepting arbitrary bounded JSON objects, redacting
///   secrets before storage in `webhook_raw_payload`, and posting a server-rendered plain-text
///   summary to the bound channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookMode {
    Native,
    SlackCompatible,
    RawJson,
}

impl WebhookMode {
    pub fn as_db_label(self) -> &'static str {
        match self {
            WebhookMode::Native => "native",
            WebhookMode::SlackCompatible => "slack_compatible",
            WebhookMode::RawJson => "raw_json",
        }
    }

    /// Whether this dialect authenticates with a one-time URL token at
    /// `POST /hooks/{token}` (stored only as `token_hash`, revealed once).
    pub fn is_url_token_mode(self) -> bool {
        matches!(self, WebhookMode::SlackCompatible | WebhookMode::RawJson)
    }

    /// Trim + lowercase, then the closed set. Swift `normalizedMode` plus `#6711` `raw_json`.
    pub fn parse(raw: &str) -> Option<WebhookMode> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "native" => Some(WebhookMode::Native),
            "slack_compatible" => Some(WebhookMode::SlackCompatible),
            "raw_json" => Some(WebhookMode::RawJson),
            _ => None,
        }
    }
}

/// One installation as the list returns it. **No `secret`, no `url`** — the list
/// response carries neither by contract, and a struct that cannot hold a secret
/// is one fewer place a secret can be rendered from (the same rule the web
/// client's `WebhookInstallation` states in `features/webhooks/model.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationRow {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub mode: String,
    pub label: String,
    /// `active` | `revoked`, derived from `revoked_at`.
    pub status: String,
    /// `active` | `paused` | `revoked` (ADR-0115 증보 1 · ADR-0235 D2).
    pub ingress_status: IngressStatus,
    /// `false` | `true` (ADR-0235 D2 · D9).
    pub automation_paused: bool,
    pub assigned_agent_id: Option<Uuid>,
    pub signal_type: SignalType,
    pub signal_severity: SignalSeverity,
    pub group_key_path: Option<Vec<String>>,
    pub automation_stage: AutomationStage,
    pub pr_deny_paths: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl InstallationRow {
    pub fn is_active(&self) -> bool {
        self.status == "active"
    }

    pub fn effective_pr_deny_paths(&self) -> AddressPrDenyPaths {
        AddressPrDenyPaths::for_installation(self.id, self.pr_deny_paths.clone())
    }
}

/// Resolved PR deny paths for one webhook installation (#7762, ADR-0235 D2 · D8 · S7).
/// `fixed` always holds the immutable server-fixed rules; `extra` holds admin-added rules for
/// this installation only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressPrDenyPaths {
    pub installation_id: Uuid,
    pub fixed: Vec<String>,
    pub extra: Vec<String>,
}

impl AddressPrDenyPaths {
    pub fn for_installation(installation_id: Uuid, extra: Vec<String>) -> Self {
        Self {
            installation_id,
            fixed: SERVER_FIXED_PR_DENY_PATHS
                .iter()
                .map(|path| (*path).to_string())
                .collect(),
            extra,
        }
    }

    /// Server-fixed paths followed by unique admin-added paths (fixed entries cannot be removed).
    pub fn effective_paths(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(self.fixed.len() + self.extra.len());
        out.extend(self.fixed.iter().cloned());
        for path in &self.extra {
            if !out.iter().any(|existing| existing == path) {
                out.push(path.clone());
            }
        }
        out
    }
}

const PROJECTION: &str = "id, channel_id, author_member_id, mode, label, revoked_at, \
    ingress_status, automation_paused, assigned_agent_id, signal_type, signal_severity, \
    group_key_path, automation_stage, pr_deny_paths, created_at, updated_at";

fn decode(row: &sqlx::postgres::PgRow) -> Result<InstallationRow, sqlx::Error> {
    let revoked_at: Option<DateTime<Utc>> = row.try_get("revoked_at")?;
    let ingress_status_raw: String = row.try_get("ingress_status")?;
    let signal_type_raw: String = row.try_get("signal_type")?;
    let signal_severity_raw: String = row.try_get("signal_severity")?;
    let automation_stage_raw: String = row.try_get("automation_stage")?;
    let ingress_status = if revoked_at.is_some() {
        IngressStatus::Revoked
    } else {
        IngressStatus::parse(&ingress_status_raw).unwrap_or(IngressStatus::Revoked)
    };
    Ok(InstallationRow {
        id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        author_member_id: row.try_get("author_member_id")?,
        mode: row.try_get("mode")?,
        label: row.try_get("label")?,
        status: if revoked_at.is_none() {
            "active"
        } else {
            "revoked"
        }
        .to_string(),
        ingress_status,
        automation_paused: row.try_get("automation_paused")?,
        assigned_agent_id: row.try_get("assigned_agent_id")?,
        signal_type: SignalType::parse(&signal_type_raw).unwrap_or(SignalType::Other),
        signal_severity: SignalSeverity::parse(&signal_severity_raw)
            .unwrap_or(SignalSeverity::Normal),
        group_key_path: row.try_get("group_key_path")?,
        automation_stage: AutomationStage::parse(&automation_stage_raw)
            .unwrap_or(AutomationStage::NotifyOnly),
        pr_deny_paths: row.try_get("pr_deny_paths")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// Trim, bound to 1..=80 characters, refuse control characters. Swift
/// `normalizedLabel`, including the `"Incoming Webhook"` default for an absent
/// label.
pub fn normalized_label(raw: Option<&str>) -> Option<String> {
    let value = raw.unwrap_or("Incoming Webhook").trim().to_string();
    if value.is_empty()
        || value.chars().count() > LABEL_MAX_CHARS
        || value.chars().any(char::is_control)
    {
        return None;
    }
    Some(value)
}

/// `0..=604800`, defaulting to one day. Swift `validatedOverlapSeconds`.
pub fn validated_overlap_seconds(raw: Option<i64>) -> Option<i64> {
    let value = raw.unwrap_or(DEFAULT_ROTATION_OVERLAP_SECONDS);
    (0..=MAX_ROTATION_OVERLAP_SECONDS)
        .contains(&value)
        .then_some(value)
}

/// Validate and normalise admin-added PR deny path rules using the same bounds and rejection
/// rules as `github_gate_branch_pr::parse_deny_rule` (#7762, ADR-0235 D8 · S7).
pub fn validated_pr_deny_paths(raw: &[String]) -> Option<Vec<String>> {
    if raw.len() > MAX_PR_DENY_PATHS {
        return None;
    }
    let mut out = Vec::with_capacity(raw.len());
    for entry in raw {
        if entry.is_empty()
            || entry.trim().is_empty()
            || entry.len() > MAX_PR_DENY_PATH_BYTES
            || entry.starts_with('/')
            || entry.contains('\\')
            || entry.chars().any(char::is_control)
        {
            return None;
        }
        let trailing_slash = entry.ends_with('/');
        let mut segments = Vec::new();
        for segment in entry.split('/') {
            match segment {
                "" | "." => {}
                ".." => return None,
                other => segments.push(other.to_lowercase()),
            }
        }
        if segments.is_empty() {
            return None;
        }
        if trailing_slash && segments.last().map(String::as_str) != Some("**") {
            segments.push("**".to_string());
        }
        let normalized = segments.join("/");
        if normalized.len() > MAX_PR_DENY_PATH_BYTES {
            return None;
        }
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    Some(out)
}

/// Load the resolved PR deny paths for one non-revoked installation in this workspace
/// (tenant-scoped via RLS + `workspace_id`, #7762).
pub async fn load_installation_pr_deny_paths(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
) -> Result<Option<AddressPrDenyPaths>, DbError> {
    let row = sqlx::query(
        "SELECT id, pr_deny_paths \
           FROM webhook_installation \
          WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL",
    )
    .bind(installation_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(AddressPrDenyPaths::for_installation(
        row.try_get("id")?,
        row.try_get("pr_deny_paths")?,
    )))
}

/// Newest first, at most 200 — the bound openapi states.
pub async fn list_installations(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<InstallationRow>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {PROJECTION} FROM webhook_installation \
          WHERE workspace_id = $1 \
          ORDER BY created_at DESC, id DESC \
          LIMIT 200"
    ))
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(decode)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// [`list_installations`] narrowed to the rows `actor_member_id` may manage:
/// each row's channel is put through [`channel_accepts_installation_by`] — the
/// one predicate create, rotate, revoke and ingress all take (ADR-0229 R79 ·
/// R19) — so an address bound to a private channel the caller is not in, a DM
/// or an archived channel is absent, exactly as if it did not exist. Decided
/// once per distinct channel, not per row.
pub async fn list_installations_visible_to(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Vec<InstallationRow>, DbError> {
    let rows = list_installations(conn, workspace_id).await?;
    let mut verdicts: std::collections::HashMap<Uuid, bool> = std::collections::HashMap::new();
    let mut visible = Vec::with_capacity(rows.len());
    for row in rows {
        let accepted = match verdicts.get(&row.channel_id) {
            Some(known) => *known,
            None => {
                let verdict = channel_accepts_installation_by(
                    conn,
                    workspace_id,
                    row.channel_id,
                    actor_member_id,
                )
                .await?;
                verdicts.insert(row.channel_id, verdict);
                verdict
            }
        };
        if accepted {
            visible.push(row);
        }
    }
    Ok(visible)
}

/// Everything a create needs that the caller decided: which channel, which
/// dialect, what to call it, and the credential material it already generated
/// (so the row and the one-time response are provably built from one value).
#[derive(Debug, Clone)]
pub struct NewInstallation<'a> {
    pub channel_id: Uuid,
    pub mode: WebhookMode,
    pub label: &'a str,
    /// Native only. `None` in Slack-compatible mode.
    pub secret_ref: Option<&'a str>,
    /// Slack-compatible only, already hashed. `None` in native mode.
    pub token_hash: Option<&'a str>,
    pub actor_member_id: Uuid,
    pub via_token_id: Option<Uuid>,
}

/// What a create produced, beyond the row itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedInstallation {
    pub installation: InstallationRow,
    /// The `webhook_secret_key.id` the one-time response reports as `keyId`.
    pub key_id: Uuid,
}

/// May `actor_member_id` bind a new installation to this channel? ADR-0115
/// 증보 1 · ADR-0235 D2 (ADR-0229 R19 · R79): an unarchived **public** channel
/// of this workspace, or an unarchived **private** one the actor is an active
/// member of. A 1:1 or group DM (`kind = 'dm'`), an archived or foreign channel
/// and a private channel the actor is not in all answer `false` — the caller
/// turns every one into the same 404, so a private channel's existence is not
/// disclosed to a workspace admin outside it. Decided inside the caller's tenant
/// transaction, before any of the four writes. The confidential-channel
/// narrowing (ADR-0231) is added to this one predicate when that schema lands.
///
/// The same predicate guards every later door (#7102): the list
/// ([`list_installations_visible_to`]), rotate and revoke ask it with the
/// caller as actor and answer an unknown-installation 404 on `false`; the
/// public ingress asks it with the installation's dedicated author as actor
/// (seated in the bound channel at create), so an address bound to a DM, a
/// group DM or an archived channel — including one made before this check —
/// receives nothing.
pub async fn channel_accepts_installation_by(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM channel c \
          WHERE c.id = $1 AND c.workspace_id = $2 AND c.archived_at IS NULL \
            AND c.kind IN ('public', 'private') \
            AND (c.kind = 'public' OR EXISTS ( \
                  SELECT 1 FROM membership m \
                   WHERE m.workspace_id = c.workspace_id AND m.channel_id = c.id \
                     AND m.member_id = $3 AND m.left_at IS NULL))",
    )
    .bind(channel_id)
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// [`channel_accepts_installation_by`] for the **create** door only (#7134):
/// take the channel row `FOR SHARE` first, then ask the one predicate in a new
/// statement. An archive already holding the row is waited for, and the
/// predicate reads its committed result — the same 404 as a missing channel. An
/// archive arriving later waits until this create's transaction ends. `FOR
/// SHARE`, not `FOR KEY SHARE`: archiving is a non-key `UPDATE` (a bare one
/// takes only `FOR NO KEY UPDATE`), which only `FOR SHARE` conflicts with.
/// Taken before [`create_installation`]'s install lock. List, rotate, revoke and
/// ingress keep the unlocked read.
pub async fn channel_accepts_new_installation_by(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query("SELECT 1 FROM channel WHERE id = $1 AND workspace_id = $2 FOR SHARE")
        .bind(channel_id)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
    channel_accepts_installation_by(conn, workspace_id, channel_id, actor_member_id).await
}

/// The full ADR-0115 create, inside the caller's tenant transaction.
///
/// The advisory lock is Swift's and serializes concurrent installs *per
/// workspace*: `workspace_plugin_install` is `UNIQUE (workspace_id, plugin_id)`,
/// so two admins installing at the same second would otherwise race between the
/// `SELECT … FOR UPDATE` that finds nothing and the `INSERT` that then conflicts.
pub async fn create_installation(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    new: NewInstallation<'_>,
) -> Result<CreatedInstallation, DbError> {
    let installation_id = Uuid::new_v4();
    let author_member_id = Uuid::new_v4();
    let key_id = Uuid::new_v4();

    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("external-webhook-install:{workspace_id}"))
        .execute(&mut *conn)
        .await?;

    let existing: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM workspace_plugin_install \
          WHERE workspace_id = $1 AND plugin_id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(PLUGIN_ID)
    .fetch_optional(&mut *conn)
    .await?;
    let plugin_install_id = existing.unwrap_or_else(Uuid::new_v4);

    let plugin_audit_id = write_audit(
        conn,
        &AuditEntry::new(workspace_id, "plugin.installed")
            .by(new.actor_member_id)
            .target("plugin_install", plugin_install_id)
            .via_token(new.via_token_id)
            .with_schema(
                "momo.external_webhook.plugin_install.v1",
                serde_json::json!({ "plugin_id": PLUGIN_ID }),
            ),
    )
    .await?;

    if existing.is_none() {
        sqlx::query(
            "INSERT INTO workspace_plugin_install \
               (id, workspace_id, plugin_id, enabled, installed_by, installed_audit_id) \
             VALUES ($1, $2, $3, true, $4, $5)",
        )
        .bind(plugin_install_id)
        .bind(workspace_id)
        .bind(PLUGIN_ID)
        .bind(new.actor_member_id)
        .bind(plugin_audit_id)
        .execute(&mut *conn)
        .await?;
    } else {
        sqlx::query(
            "UPDATE workspace_plugin_install \
                SET enabled = true, installed_by = $2, installed_audit_id = $3, \
                    revoked_at = NULL, revoked_by = NULL, revoked_audit_id = NULL, \
                    updated_at = now() \
              WHERE id = $1",
        )
        .bind(plugin_install_id)
        .bind(new.actor_member_id)
        .bind(plugin_audit_id)
        .execute(&mut *conn)
        .await?;
    }

    // The dedicated author. `kind='agent'` because schema_v0 has only two member
    // kinds and this is not a person — but it gets no `agent` row, so nothing in
    // the run machinery can ever pick it up.
    let handle = format!("webhook-{}", installation_id.simple());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(author_member_id)
    .bind(workspace_id)
    .bind(new.label)
    .bind(&handle)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(workspace_id)
    .bind(new.channel_id)
    .bind(author_member_id)
    .execute(&mut *conn)
    .await?;

    let webhook_audit_id = write_audit(
        conn,
        &AuditEntry::new(workspace_id, "webhook.issued")
            .by(new.actor_member_id)
            .target("webhook_installation", installation_id)
            .via_token(new.via_token_id)
            .with_schema(
                "momo.webhook.issued.v1",
                serde_json::json!({
                    "channel_id": new.channel_id.to_string(),
                    "mode": new.mode.as_db_label(),
                    "key_id": key_id.to_string(),
                    "author_model": "dedicated_service_member",
                }),
            ),
    )
    .await?;

    let row = sqlx::query(&format!(
        "INSERT INTO webhook_installation \
           (id, workspace_id, channel_id, plugin_install_id, author_member_id, \
            mode, label, created_by, created_audit_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         RETURNING {PROJECTION}"
    ))
    .bind(installation_id)
    .bind(workspace_id)
    .bind(new.channel_id)
    .bind(plugin_install_id)
    .bind(author_member_id)
    .bind(new.mode.as_db_label())
    .bind(new.label)
    .bind(new.actor_member_id)
    .bind(webhook_audit_id)
    .fetch_one(&mut *conn)
    .await?;

    sqlx::query(
        "INSERT INTO webhook_secret_key \
           (id, workspace_id, installation_id, mode, secret_ref, token_hash, \
            created_by, created_audit_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(key_id)
    .bind(workspace_id)
    .bind(installation_id)
    .bind(new.mode.as_db_label())
    .bind(new.secret_ref)
    .bind(new.token_hash)
    .bind(new.actor_member_id)
    .bind(webhook_audit_id)
    .execute(&mut *conn)
    .await?;

    Ok(CreatedInstallation {
        installation: decode(&row).map_err(DbError::from)?,
        key_id,
    })
}

/// Take the row under `FOR UPDATE` so rotate/revoke decide against a state no
/// concurrent request can move underneath them.
pub async fn load_installation_for_update(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
) -> Result<Option<InstallationRow>, DbError> {
    let row = sqlx::query(&format!(
        "SELECT {PROJECTION} FROM webhook_installation \
          WHERE id = $1 AND workspace_id = $2 FOR UPDATE"
    ))
    .bind(installation_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode).transpose().map_err(DbError::from)
}

/// Read-only channel lookup for one installation (used by receipt log reads without a write lock).
pub async fn load_installation_channel_id(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    sqlx::query_scalar(
        "SELECT channel_id FROM webhook_installation WHERE id = $1 AND workspace_id = $2",
    )
    .bind(installation_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// Issue a replacement credential and put an expiry on every credential that was
/// valid until now.
///
/// The overlap is the whole point of rotation and it is expressed as a *deadline
/// on the old keys*, never as a delete: a sender can be updated at leisure, and
/// the moment the window closes the old material stops verifying with no further
/// action. `CASE WHEN valid_until IS NULL OR valid_until > deadline` means a key
/// that already expires sooner keeps its earlier deadline — a rotation may only
/// shorten a credential's life, never extend one.
#[allow(clippy::too_many_arguments)]
pub async fn rotate_installation_secret(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    mode: WebhookMode,
    secret_ref: Option<&str>,
    token_hash: Option<&str>,
    overlap_seconds: i64,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<Uuid, DbError> {
    let key_id = Uuid::new_v4();
    sqlx::query(
        "UPDATE webhook_secret_key \
            SET valid_until = CASE \
                  WHEN valid_until IS NULL \
                    OR valid_until > now() + make_interval(secs => $3) \
                  THEN now() + make_interval(secs => $3) \
                  ELSE valid_until END \
          WHERE workspace_id = $1 \
            AND installation_id = $2 \
            AND revoked_at IS NULL \
            AND (valid_until IS NULL OR valid_until > now())",
    )
    .bind(workspace_id)
    .bind(installation_id)
    .bind(overlap_seconds as f64)
    .execute(&mut *conn)
    .await?;

    let audit_id = write_audit(
        conn,
        &AuditEntry::new(workspace_id, "webhook.rotated")
            .by(actor_member_id)
            .target("webhook_installation", installation_id)
            .via_token(via_token_id)
            .with_schema(
                "momo.webhook.rotated.v1",
                serde_json::json!({
                    "mode": mode.as_db_label(),
                    "key_id": key_id.to_string(),
                    "overlap_seconds": overlap_seconds,
                }),
            ),
    )
    .await?;

    sqlx::query(
        "INSERT INTO webhook_secret_key \
           (id, workspace_id, installation_id, mode, secret_ref, token_hash, \
            created_by, created_audit_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(key_id)
    .bind(workspace_id)
    .bind(installation_id)
    .bind(mode.as_db_label())
    .bind(secret_ref)
    .bind(token_hash)
    .bind(actor_member_id)
    .bind(audit_id)
    .execute(&mut *conn)
    .await?;

    sqlx::query("UPDATE webhook_installation SET updated_at = now() WHERE id = $1")
        .bind(installation_id)
        .execute(&mut *conn)
        .await?;
    Ok(key_id)
}

/// Revoke the installation and every credential under it, irreversibly.
///
/// Idempotent by construction: the caller only reaches this for an `active` row,
/// and a second revoke of the same installation is answered from the row's
/// existing state rather than by writing a second audit line.
pub async fn revoke_installation(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation: &InstallationRow,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<InstallationRow, DbError> {
    let audit_id = write_audit(
        conn,
        &AuditEntry::new(workspace_id, "webhook.revoked")
            .by(actor_member_id)
            .target("webhook_installation", installation.id)
            .via_token(via_token_id)
            .with_schema(
                "momo.webhook.revoked.v1",
                serde_json::json!({
                    "mode": installation.mode,
                    "channel_id": installation.channel_id.to_string(),
                }),
            ),
    )
    .await?;

    let row = sqlx::query(&format!(
        "UPDATE webhook_installation \
            SET revoked_at = now(), revoked_by = $3, revoked_audit_id = $4, \
                ingress_status = 'revoked', updated_at = now() \
          WHERE id = $1 AND workspace_id = $2 \
        RETURNING {PROJECTION}"
    ))
    .bind(installation.id)
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(audit_id)
    .fetch_one(&mut *conn)
    .await?;

    sqlx::query(
        "UPDATE webhook_secret_key \
            SET revoked_at = COALESCE(revoked_at, now()) \
          WHERE workspace_id = $1 AND installation_id = $2",
    )
    .bind(workspace_id)
    .bind(installation.id)
    .execute(&mut *conn)
    .await?;

    decode(&row).map_err(DbError::from)
}

/// May `agent_member_id` be assigned to an inbound address on `channel_id` (ADR-0235 D2, #7729)?
/// Must be an active agent of this workspace, a current member of `channel_id`, and — when
/// externally connected (`hosted_dial_in`) — hold an active, proved connection approving `channel_id`.
pub async fn agent_eligible_for_webhook_channel(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let ok: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
           JOIN membership ms ON ms.workspace_id = m.workspace_id AND ms.channel_id = $2 \
                             AND ms.member_id = m.id AND ms.left_at IS NULL \
          WHERE m.workspace_id = $1 AND m.id = $3 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
            AND a.invocation_scope <> 'owner_only' \
            AND NOT a.uses_owner_key \
            AND NOT a.personal_agent \
            AND a.connector_owner_human_id IS NULL \
            AND a.personal_external_owner_id IS NULL \
            AND (COALESCE(a.config->>'execution_mode', '') <> 'hosted_dial_in' \
                 OR EXISTS ( \
                      SELECT 1 FROM hosted_agent_connection hc \
                        JOIN token t ON t.workspace_id = hc.workspace_id \
                                    AND t.id = hc.active_token_id \
                       WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                         AND hc.status = 'active' AND hc.proved_at IS NOT NULL \
                         AND t.kind = 'agent_bearer' \
                         AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                         AND t.revoked_at IS NULL \
                         AND (t.expires_at IS NULL OR t.expires_at > now()) \
                         AND t.hosted_connection_id = hc.id \
                         AND t.actor_member_id = hc.agent_member_id \
                         AND t.audience = '/v1/mcp/agent-port' \
                         AND $2 = ANY(hc.approved_channel_ids)))",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(ok.is_some())
}

/// Complete next settings snapshot written by [`update_installation_settings`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationSettingsUpdate<'a> {
    pub ingress_status: IngressStatus,
    pub automation_paused: bool,
    pub assigned_agent_id: Option<Uuid>,
    pub signal_type: SignalType,
    pub signal_severity: SignalSeverity,
    pub group_key_path: Option<&'a [String]>,
    pub automation_stage: AutomationStage,
    pub pr_deny_paths: &'a [String],
}

/// Update controls and signal settings on a non-revoked installation, recording one audit row
/// with zero credential material.
pub async fn update_installation_settings(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation: &InstallationRow,
    next: &InstallationSettingsUpdate<'_>,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<InstallationRow, DbError> {
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "webhook.updated")
            .by(actor_member_id)
            .target("webhook_installation", installation.id)
            .via_token(via_token_id)
            .with_schema(
                "momo.webhook.updated.v1",
                serde_json::json!({
                    "channel_id": installation.channel_id.to_string(),
                    "mode": installation.mode,
                    "from_ingress_status": installation.ingress_status.as_db_label(),
                    "to_ingress_status": next.ingress_status.as_db_label(),
                    "from_automation_paused": installation.automation_paused,
                    "to_automation_paused": next.automation_paused,
                    "from_assigned_agent_id": installation.assigned_agent_id.map(|id| id.to_string()),
                    "to_assigned_agent_id": next.assigned_agent_id.map(|id| id.to_string()),
                    "from_signal_type": installation.signal_type.as_db_label(),
                    "to_signal_type": next.signal_type.as_db_label(),
                    "from_signal_severity": installation.signal_severity.as_db_label(),
                    "to_signal_severity": next.signal_severity.as_db_label(),
                    "from_group_key_path": installation.group_key_path,
                    "to_group_key_path": next.group_key_path,
                    "from_automation_stage": installation.automation_stage.as_db_label(),
                    "to_automation_stage": next.automation_stage.as_db_label(),
                    "from_pr_deny_paths": installation.pr_deny_paths,
                    "to_pr_deny_paths": next.pr_deny_paths,
                }),
            ),
    )
    .await?;

    let row = sqlx::query(&format!(
        "UPDATE webhook_installation \
            SET ingress_status = $3, automation_paused = $4, assigned_agent_id = $5, \
                signal_type = $6, signal_severity = $7, group_key_path = $8, \
                automation_stage = $9, pr_deny_paths = $10, updated_at = now() \
          WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL \
        RETURNING {PROJECTION}"
    ))
    .bind(installation.id)
    .bind(workspace_id)
    .bind(next.ingress_status.as_db_label())
    .bind(next.automation_paused)
    .bind(next.assigned_agent_id)
    .bind(next.signal_type.as_db_label())
    .bind(next.signal_severity.as_db_label())
    .bind(next.group_key_path)
    .bind(next.automation_stage.as_db_label())
    .bind(next.pr_deny_paths)
    .fetch_one(&mut *conn)
    .await?;

    decode(&row).map_err(DbError::from)
}

/// Update `ingress_status` (`active` | `paused`) and/or `automation_paused` on a non-revoked
/// installation, recording one audit row with zero credential material.
pub async fn update_installation_controls(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation: &InstallationRow,
    ingress_status: IngressStatus,
    automation_paused: bool,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<InstallationRow, DbError> {
    update_installation_settings(
        conn,
        workspace_id,
        installation,
        &InstallationSettingsUpdate {
            ingress_status,
            automation_paused,
            assigned_agent_id: installation.assigned_agent_id,
            signal_type: installation.signal_type,
            signal_severity: installation.signal_severity,
            group_key_path: installation.group_key_path.as_deref(),
            automation_stage: installation.automation_stage,
            pr_deny_paths: &installation.pr_deny_paths,
        },
        actor_member_id,
        via_token_id,
    )
    .await
}

/// The relative ingress path the one-time response reports as `url`.
///
/// Relative on purpose: the client resolves it against its own API origin
/// (`resolveReceiveUrl` in `features/webhooks/model.ts` refuses anything else),
/// so a server that guessed its own public hostname wrong cannot send someone's
/// secret-bearing path to another origin.
pub fn receive_url(workspace_id: Uuid, installation_id: Uuid, slack_token: Option<&str>) -> String {
    match slack_token {
        Some(token) => format!("/hooks/{token}"),
        None => format!(
            "/v1/webhooks/{}/{}",
            crypto::hyphenated(workspace_id),
            crypto::hyphenated(installation_id)
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_are_the_closed_db_set_and_nothing_else() {
        assert_eq!(WebhookMode::parse(" Native "), Some(WebhookMode::Native));
        assert_eq!(
            WebhookMode::parse("SLACK_COMPATIBLE"),
            Some(WebhookMode::SlackCompatible)
        );
        assert_eq!(WebhookMode::parse(" raw_json "), Some(WebhookMode::RawJson));
        assert_eq!(WebhookMode::parse("RAW_JSON"), Some(WebhookMode::RawJson));
        assert_eq!(WebhookMode::parse("discord"), None);
        assert_eq!(WebhookMode::Native.as_db_label(), "native");
        assert_eq!(
            WebhookMode::SlackCompatible.as_db_label(),
            "slack_compatible"
        );
        assert_eq!(WebhookMode::RawJson.as_db_label(), "raw_json");
        assert!(!WebhookMode::Native.is_url_token_mode());
        assert!(WebhookMode::SlackCompatible.is_url_token_mode());
        assert!(WebhookMode::RawJson.is_url_token_mode());
    }

    #[test]
    fn labels_are_bounded_and_printable() {
        assert_eq!(normalized_label(None).as_deref(), Some("Incoming Webhook"));
        assert_eq!(normalized_label(Some("  CI  ")).as_deref(), Some("CI"));
        assert_eq!(normalized_label(Some("   ")), None);
        assert_eq!(
            normalized_label(Some("a\nb")),
            None,
            "control chars are refused"
        );
        assert!(normalized_label(Some(&"가".repeat(LABEL_MAX_CHARS))).is_some());
        assert_eq!(
            normalized_label(Some(&"가".repeat(LABEL_MAX_CHARS + 1))),
            None,
            "the bound is CHARACTERS, matching length() in the check constraint"
        );
    }

    #[test]
    fn the_overlap_window_is_the_specs_zero_to_a_week() {
        assert_eq!(validated_overlap_seconds(None), Some(86_400));
        assert_eq!(validated_overlap_seconds(Some(0)), Some(0));
        assert_eq!(validated_overlap_seconds(Some(604_800)), Some(604_800));
        assert_eq!(validated_overlap_seconds(Some(604_801)), None);
        assert_eq!(validated_overlap_seconds(Some(-1)), None);
    }

    #[test]
    fn the_receive_url_is_relative_and_names_the_dialect_it_belongs_to() {
        let workspace = Uuid::from_u128(1);
        let installation = Uuid::from_u128(2);
        assert_eq!(
            receive_url(workspace, installation, None),
            "/v1/webhooks/00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000002"
        );
        assert_eq!(
            receive_url(workspace, installation, Some("momo_hook_v1.x.y")),
            "/hooks/momo_hook_v1.x.y"
        );
        assert!(
            !receive_url(workspace, installation, None).contains("://"),
            "an absolute URL here is how a one-time secret reaches another origin"
        );
    }

    #[test]
    fn the_list_projection_names_no_credential_column() {
        for forbidden in ["secret_ref", "token_hash"] {
            assert!(
                !PROJECTION.contains(forbidden),
                "the list response carries no credential material by contract"
            );
        }
    }

    #[test]
    fn pr_deny_paths_preserve_server_fixed_and_validate_rules() {
        let (addr_a, addr_b) = (Uuid::from_u128(0xA), Uuid::from_u128(0xB));
        let empty_a = AddressPrDenyPaths::for_installation(addr_a, vec![]);
        assert_eq!(empty_a.installation_id, addr_a);
        assert!(empty_a
            .effective_paths()
            .contains(&".github/**".to_string()));
        assert_eq!(empty_a.effective_paths(), SERVER_FIXED_PR_DENY_PATHS);

        let extra_a = validated_pr_deny_paths(&[
            "Infra/".into(),
            "infra/**".into(),
            "./Scripts//deploy.sh".into(),
            "**/*.PEM".into(),
        ])
        .expect("valid rules");
        assert_eq!(extra_a, vec!["infra/**", "scripts/deploy.sh", "**/*.pem"]);
        let resolved_a = AddressPrDenyPaths::for_installation(addr_a, extra_a);
        let resolved_b = AddressPrDenyPaths::for_installation(addr_b, vec![]);
        assert!(resolved_a.effective_paths().contains(&"infra/**".into()));
        assert!(!resolved_b.effective_paths().contains(&"infra/**".into()));
        assert!(resolved_b.effective_paths().contains(&".github/**".into()));

        // Clearing extra paths preserves .github/**.
        let cleared = AddressPrDenyPaths::for_installation(
            addr_a,
            validated_pr_deny_paths(&[]).expect("empty clears"),
        );
        assert!(cleared.extra.is_empty());
        assert!(cleared.effective_paths().contains(&".github/**".into()));

        // Reject traversal, absolute, backslash, control chars, blank, oversized, >64 items.
        for bad in [
            "",
            "   ",
            ".",
            "..",
            "../secret",
            "src/../a",
            "/etc/passwd",
            "infra\\prod",
            "a\0b",
            "a\nb",
        ] {
            assert_eq!(validated_pr_deny_paths(&[bad.into()]), None, "{bad:?}");
        }
        assert_eq!(
            validated_pr_deny_paths(&["a".repeat(MAX_PR_DENY_PATH_BYTES + 1)]),
            None
        );
        let too_many: Vec<String> = (0..=MAX_PR_DENY_PATHS).map(|i| format!("p{i}")).collect();
        assert_eq!(validated_pr_deny_paths(&too_many), None);
    }
}
