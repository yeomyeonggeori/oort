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
use crate::signal_limits::AddressSignalLimits;

/// Server-only `message.props.kind` for channel notices on webhook agent/stage changes (ADR-0235 D2).
pub const WEBHOOK_SETTINGS_NOTICE_KIND: &str = "webhook_settings_changed";

/// Personal broadcast event emitted to active workspace admins inside a signal channel when
/// assignee loss, decline, or withdrawal pauses automation (ADR-0235 D2 · D9, #7760).
pub const WEBHOOK_AUTOMATION_PAUSED_EVENT: &str = "webhook.automation_paused";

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
    pub created_by: Uuid,
    pub assignee_member_id: Option<Uuid>,
    pub assignee_accepted_at: Option<DateTime<Utc>>,
    pub pending_assignee_member_id: Option<Uuid>,
    pub pending_assignee_nominated_at: Option<DateTime<Utc>>,
    pub pending_assignee_nominated_by: Option<Uuid>,
    pub pr_deny_paths: Vec<String>,
    pub max_runs_per_hour: i32,
    pub max_runs_per_day: i32,
    pub max_prs_per_day: i32,
    pub execution_site_confirmed_agent_id: Option<Uuid>,
    pub external_payload_confirmed_at: Option<DateTime<Utc>>,
    pub external_payload_confirmed_by: Option<Uuid>,
    pub unrestricted_tools_confirmed_at: Option<DateTime<Utc>>,
    pub unrestricted_tools_confirmed_by: Option<Uuid>,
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

    pub fn signal_limits(&self) -> AddressSignalLimits {
        AddressSignalLimits {
            max_runs_per_hour: self.max_runs_per_hour,
            max_runs_per_day: self.max_runs_per_day,
            max_prs_per_day: self.max_prs_per_day,
        }
    }

    pub fn external_payload_confirmed(&self) -> bool {
        self.assigned_agent_id.is_some()
            && self.assigned_agent_id == self.execution_site_confirmed_agent_id
            && self.external_payload_confirmed_at.is_some()
            && self.external_payload_confirmed_by.is_some()
    }

    pub fn unrestricted_tools_confirmed(&self) -> bool {
        self.assigned_agent_id.is_some()
            && self.assigned_agent_id == self.execution_site_confirmed_agent_id
            && self.unrestricted_tools_confirmed_at.is_some()
            && self.unrestricted_tools_confirmed_by.is_some()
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
    group_key_path, automation_stage, created_by, assignee_member_id, assignee_accepted_at, \
    pending_assignee_member_id, pending_assignee_nominated_at, pending_assignee_nominated_by, \
    pr_deny_paths, max_runs_per_hour, max_runs_per_day, max_prs_per_day, \
    execution_site_confirmed_agent_id, external_payload_confirmed_at, \
    external_payload_confirmed_by, unrestricted_tools_confirmed_at, \
    unrestricted_tools_confirmed_by, created_at, updated_at";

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
        created_by: row.try_get("created_by")?,
        assignee_member_id: row.try_get("assignee_member_id")?,
        assignee_accepted_at: row.try_get("assignee_accepted_at")?,
        pending_assignee_member_id: row.try_get("pending_assignee_member_id")?,
        pending_assignee_nominated_at: row.try_get("pending_assignee_nominated_at")?,
        pending_assignee_nominated_by: row.try_get("pending_assignee_nominated_by")?,
        pr_deny_paths: row.try_get("pr_deny_paths")?,
        max_runs_per_hour: row.try_get("max_runs_per_hour")?,
        max_runs_per_day: row.try_get("max_runs_per_day")?,
        max_prs_per_day: row.try_get("max_prs_per_day")?,
        execution_site_confirmed_agent_id: row.try_get("execution_site_confirmed_agent_id")?,
        external_payload_confirmed_at: row.try_get("external_payload_confirmed_at")?,
        external_payload_confirmed_by: row.try_get("external_payload_confirmed_by")?,
        unrestricted_tools_confirmed_at: row.try_get("unrestricted_tools_confirmed_at")?,
        unrestricted_tools_confirmed_by: row.try_get("unrestricted_tools_confirmed_by")?,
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

/// Load the stored per-address run and PR limits for one non-revoked installation in this workspace
/// (tenant-scoped via FORCE RLS + `workspace_id`, #7786 · shared with `wh-GH2 ②`).
pub async fn load_installation_signal_limits(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
) -> Result<Option<AddressSignalLimits>, DbError> {
    let row = sqlx::query(
        "SELECT max_runs_per_hour, max_runs_per_day, max_prs_per_day \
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
    Ok(Some(AddressSignalLimits {
        max_runs_per_hour: row.try_get("max_runs_per_hour")?,
        max_runs_per_day: row.try_get("max_runs_per_day")?,
        max_prs_per_day: row.try_get("max_prs_per_day")?,
    }))
}

/// Everyone who could have written through the webhook identity `author_member_id`: who made the connection, and who made
/// each of its keys, revoked ones too (ADR-0241 D2, #8175). `None` when no webhook writes under this member.
pub async fn people_behind_author_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    author_member_id: Uuid,
) -> Result<Option<Vec<Uuid>>, DbError> {
    let people: Vec<Uuid> = sqlx::query_scalar(
        "SELECT w.created_by FROM webhook_installation w \
          WHERE w.workspace_id = $1 AND w.author_member_id = $2 \
         UNION \
         SELECT k.created_by FROM webhook_installation w \
           JOIN webhook_secret_key k ON k.workspace_id = w.workspace_id AND k.installation_id = w.id \
          WHERE w.workspace_id = $1 AND w.author_member_id = $2",
    )
    .bind(workspace_id)
    .bind(author_member_id)
    .fetch_all(&mut *conn)
    .await?;
    // `created_by` is NOT NULL, so an installation always names somebody.
    Ok((!people.is_empty()).then_some(people))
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
/// narrowing (ADR-0231 D5/D6, #7826) is enforced by this one predicate.
///
/// The same predicate guards every later door (#7102): the list
/// ([`list_installations_visible_to`]), rotate and revoke ask it with the
/// caller as actor and answer an unknown-installation 404 on `false`; the
/// public ingress asks it with the installation's dedicated author as actor
/// (seated in the bound channel at create), so an address bound to a DM, a
/// group DM, an archived channel, or a confidential channel — including one
/// made before this check — receives nothing.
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
            AND NOT EXISTS ( \
                  SELECT 1 FROM channel_file_policy cfp \
                   WHERE cfp.workspace_id = c.workspace_id \
                     AND cfp.channel_id = c.id \
                     AND cfp.is_confidential) \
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

/// [`channel_accepts_installation_by`] for write doors (#7134, #7826):
/// take the channel and `channel_file_policy` rows `FOR SHARE` first, then ask
/// the one predicate in a new statement. An archive or confidential transition
/// already holding either row is waited for, and the predicate reads its
/// committed result — the same 404 as a missing channel. A transition arriving
/// later waits until this transaction ends. `FOR SHARE`, not `FOR KEY SHARE`:
/// archiving and flipping `is_confidential` are non-key `UPDATE`s (a bare one
/// takes only `FOR NO KEY UPDATE`), which only `FOR SHARE` conflicts with.
/// Taken before [`create_installation`]'s install lock, and by ingress/test.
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
    sqlx::query(
        "SELECT 1 FROM channel_file_policy \
          WHERE workspace_id = $1 AND channel_id = $2 FOR SHARE",
    )
    .bind(workspace_id)
    .bind(channel_id)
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

    let creator_eligible =
        human_eligible_for_webhook_channel(conn, workspace_id, new.channel_id, new.actor_member_id)
            .await?;
    let initial_assignee = creator_eligible.then_some(new.actor_member_id);

    let row = sqlx::query(&format!(
        "INSERT INTO webhook_installation \
           (id, workspace_id, channel_id, plugin_install_id, author_member_id, \
            mode, label, created_by, created_audit_id, \
            assignee_member_id, assignee_accepted_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, \
                 CASE WHEN $10::uuid IS NOT NULL THEN now() ELSE NULL END) \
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
    .bind(initial_assignee)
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

/// The SQL half of 「this outside agent (`m`) works in this channel」: attached
/// ([`momo_wire::hosted_attached_sql`]), approved for `$channel`, and neither paused nor archived. A
/// connection stays attached while its agent rests, so the last two are asked here. Assigning an address
/// and every signal that arrives at one ask this same text.
macro_rules! hosted_works_in_channel_sql {
    ($channel:literal) => {
        concat!(
            "EXISTS ( \
               SELECT 1 FROM hosted_agent_connection hc \
                 JOIN token t ON t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
                WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                  AND ",
            momo_wire::hosted_attached_sql!(),
            " AND ",
            $channel,
            " = ANY(hc.approved_channel_ids) \
                  AND NOT EXISTS (SELECT 1 FROM agent_profile ap \
                                   WHERE ap.workspace_id = hc.workspace_id \
                                     AND ap.agent_member_id = hc.agent_member_id AND ap.paused) \
                  AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal \
                                   WHERE tal.workspace_id = hc.workspace_id \
                                     AND tal.agent_member_id = hc.agent_member_id \
                                     AND tal.archived_at IS NOT NULL))"
        )
    };
}
pub(crate) use hosted_works_in_channel_sql;

/// May `agent_member_id` be assigned to an inbound address on `channel_id` (ADR-0235 D2, #7729)?
/// Must be an active agent of this workspace, a current member of `channel_id`, and — when
/// externally connected (`hosted_dial_in`) — attached, approved for `channel_id` and awake.
pub async fn agent_eligible_for_webhook_channel(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let ok: Option<i32> = sqlx::query_scalar(concat!(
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
                 OR ",
        hosted_works_in_channel_sql!("$2"),
        ")",
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(ok.is_some())
}

/// Self-action a nominated or assigned human takes on an inbound webhook address (ADR-0235 D2, R81).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssigneeDecision {
    Accept,
    Decline,
    Withdraw,
}

impl AssigneeDecision {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "accept" => Some(Self::Accept),
            "decline" => Some(Self::Decline),
            "withdraw" => Some(Self::Withdraw),
            _ => None,
        }
    }

    pub const fn as_db_label(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::Decline => "decline",
            Self::Withdraw => "withdraw",
        }
    }
}

/// Closed refusal reasons for an assignee decision (ADR-0235 D2, ADR-0229 R81).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssigneeDecisionError {
    NotTargetMember,
    Revoked,
    NotEligible,
}

/// Closed reasons why assignee loss/refusal paused automation (ADR-0235 D2 · D9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssigneePauseReason {
    ChannelLeft,
    WorkspaceLeft,
    Suspended,
    ConvertedToGuest,
    Declined,
    Withdrawn,
}

impl AssigneePauseReason {
    pub const fn as_db_label(self) -> &'static str {
        match self {
            Self::ChannelLeft => "assignee_channel_left",
            Self::WorkspaceLeft => "assignee_workspace_left",
            Self::Suspended => "assignee_suspended",
            Self::ConvertedToGuest => "assignee_converted_to_guest",
            Self::Declined => "assignee_declined",
            Self::Withdrawn => "assignee_withdrawn",
        }
    }
}

/// Pure self-decision guard (ADR-0235 D2 · ADR-0229 R81, #7760): only the nominated member may
/// accept or decline, and only the current assignee (accepted or interim creator) may withdraw.
/// No workspace admin proxy decision is permitted.
pub fn check_assignee_decision_actor(
    decision: AssigneeDecision,
    caller_member_id: Uuid,
    current_assignee: Option<Uuid>,
    pending_assignee: Option<Uuid>,
) -> Result<(), AssigneeDecisionError> {
    match decision {
        AssigneeDecision::Accept | AssigneeDecision::Decline => {
            if pending_assignee != Some(caller_member_id) {
                return Err(AssigneeDecisionError::NotTargetMember);
            }
        }
        AssigneeDecision::Withdraw => {
            if current_assignee != Some(caller_member_id) {
                return Err(AssigneeDecisionError::NotTargetMember);
            }
        }
    }
    Ok(())
}

/// Pure inputs for resolving next active and pending assignee on `PATCH /webhooks/{id}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AssigneePlanInput {
    pub created_by: Uuid,
    pub actor_member_id: Uuid,
    pub current_assignee: Option<Uuid>,
    pub current_pending: Option<Uuid>,
    pub requested_assignee: Option<Option<Uuid>>,
    pub assigned_agent_changed: bool,
    pub next_agent_present: bool,
    pub eligible_agent_owner: Option<Uuid>,
    pub creator_eligible: bool,
}

/// Next assignee state produced by [`resolve_assignee_update`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AssigneePlan {
    pub assignee_member_id: Option<Uuid>,
    pub pending_assignee_member_id: Option<Uuid>,
    pub accepted_now: bool,
    pub nominated_now: bool,
}

/// Pure assignee/nomination state resolver (ADR-0235 D2, #7760):
/// - Self-designation (`target == actor`) accepts immediately.
/// - Nominating another eligible person keeps `current_assignee` (interim creator or previous
///   assignee) untouched until the nominee accepts themselves.
/// - Explicit clear (`Some(None)`) never proxy-accepts another person: only `actor_member_id`
///   (self-acceptance) or an already-accepted `current_assignee` may occupy `assignee_member_id`.
///   Otherwise an eligible agent owner or eligible creator is placed in `pending_assignee_member_id`
///   only and `assignee_member_id` stays `None` until self-accepted.
pub fn resolve_assignee_update(input: AssigneePlanInput) -> AssigneePlan {
    match input.requested_assignee {
        Some(Some(target)) => {
            if target == input.actor_member_id {
                AssigneePlan {
                    assignee_member_id: Some(target),
                    pending_assignee_member_id: None,
                    accepted_now: input.current_assignee != Some(target),
                    nominated_now: false,
                }
            } else if input.current_assignee == Some(target) {
                AssigneePlan {
                    assignee_member_id: Some(target),
                    pending_assignee_member_id: None,
                    accepted_now: false,
                    nominated_now: false,
                }
            } else {
                AssigneePlan {
                    assignee_member_id: input.current_assignee,
                    pending_assignee_member_id: Some(target),
                    accepted_now: false,
                    nominated_now: input.current_pending != Some(target),
                }
            }
        }
        Some(None) => {
            let creator_can_be_active = input.creator_eligible
                && (input.created_by == input.actor_member_id
                    || input.current_assignee == Some(input.created_by));
            let active_fallback = creator_can_be_active.then_some(input.created_by);
            if let Some(owner) = input.eligible_agent_owner {
                if owner == input.actor_member_id {
                    AssigneePlan {
                        assignee_member_id: Some(owner),
                        pending_assignee_member_id: None,
                        accepted_now: input.current_assignee != Some(owner),
                        nominated_now: false,
                    }
                } else if input.current_assignee == Some(owner) {
                    AssigneePlan {
                        assignee_member_id: Some(owner),
                        pending_assignee_member_id: None,
                        accepted_now: false,
                        nominated_now: false,
                    }
                } else {
                    AssigneePlan {
                        assignee_member_id: active_fallback,
                        pending_assignee_member_id: Some(owner),
                        accepted_now: active_fallback == Some(input.actor_member_id)
                            && input.current_assignee != active_fallback,
                        nominated_now: input.current_pending != Some(owner),
                    }
                }
            } else if let Some(active) = active_fallback {
                AssigneePlan {
                    assignee_member_id: Some(active),
                    pending_assignee_member_id: None,
                    accepted_now: active == input.actor_member_id
                        && input.current_assignee != Some(active),
                    nominated_now: false,
                }
            } else if input.creator_eligible {
                AssigneePlan {
                    assignee_member_id: None,
                    pending_assignee_member_id: Some(input.created_by),
                    accepted_now: false,
                    nominated_now: input.current_pending != Some(input.created_by),
                }
            } else {
                AssigneePlan {
                    assignee_member_id: None,
                    pending_assignee_member_id: None,
                    accepted_now: false,
                    nominated_now: false,
                }
            }
        }
        None => {
            let auto_eligible = input.assigned_agent_changed
                && input.next_agent_present
                && input.current_pending.is_none()
                && (input.current_assignee == Some(input.created_by)
                    || input.current_assignee.is_none());
            if auto_eligible {
                if let Some(owner) = input.eligible_agent_owner {
                    if input.current_assignee == Some(owner) {
                        return AssigneePlan {
                            assignee_member_id: input.current_assignee,
                            pending_assignee_member_id: None,
                            accepted_now: false,
                            nominated_now: false,
                        };
                    }
                    if owner == input.actor_member_id {
                        return AssigneePlan {
                            assignee_member_id: Some(owner),
                            pending_assignee_member_id: None,
                            accepted_now: true,
                            nominated_now: false,
                        };
                    }
                    return AssigneePlan {
                        assignee_member_id: input.current_assignee,
                        pending_assignee_member_id: Some(owner),
                        accepted_now: false,
                        nominated_now: true,
                    };
                }
            }
            AssigneePlan {
                assignee_member_id: input.current_assignee,
                pending_assignee_member_id: input.current_pending,
                accepted_now: false,
                nominated_now: false,
            }
        }
    }
}

/// May `member_id` be designated or accept as the responsible person for `channel_id`
/// (ADR-0235 D2, #7760)? Must be an active non-guest human member of this workspace AND an active
/// non-guest member of the unarchived signal channel.
pub async fn human_eligible_for_webhook_channel(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let ok: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id AND ms.channel_id = $2 AND ms.member_id = m.id \
           JOIN channel c \
             ON c.workspace_id = m.workspace_id AND c.id = ms.channel_id \
          WHERE m.workspace_id = $1 AND m.id = $3 \
            AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
            AND wm.role <> 'guest'::membership_role \
            AND ms.left_at IS NULL \
            AND ms.role <> 'guest'::membership_role \
            AND c.archived_at IS NULL",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(ok.is_some())
}

/// Look up an agent's `owner_human_id` within `workspace_id` (ADR-0235 D2 auto-nomination).
pub async fn load_agent_owner_human_id(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let row: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT owner_human_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.flatten())
}

/// Active human workspace owners/admins who are current members of `channel_id` (ADR-0235 D2 · D9).
/// Never includes workspace admins outside `channel_id`, channel-only admins, guests, or agents.
pub async fn channel_workspace_admin_member_ids(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT m.id FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id AND ms.channel_id = $2 AND ms.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
            AND wm.role IN ('owner'::membership_role, 'admin'::membership_role) \
            AND ms.left_at IS NULL \
          ORDER BY m.id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ids)
}

/// One automation pause event whose channel workspace admins must be notified in the same tx.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PausedWebhookNotice {
    pub installation_id: Uuid,
    pub channel_id: Uuid,
    pub reason: AssigneePauseReason,
    pub affected_member_id: Uuid,
    pub admin_member_ids: Vec<Uuid>,
}

/// Outcome of [`apply_assignee_decision_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppliedAssigneeDecision {
    pub installation: InstallationRow,
    pub pause_notice: Option<PausedWebhookNotice>,
}

/// Apply an already-authorized self decision (`accept`, `decline`, `withdraw`) inside the tenant tx.
pub async fn apply_assignee_decision_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation: &InstallationRow,
    decision: AssigneeDecision,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<AppliedAssigneeDecision, DbError> {
    match decision {
        AssigneeDecision::Accept => {
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "webhook.assignee.accepted")
                    .by(actor_member_id)
                    .target("webhook_installation", installation.id)
                    .via_token(via_token_id)
                    .with_schema(
                        "momo.webhook.assignee_decision.v1",
                        serde_json::json!({
                            "channel_id": installation.channel_id.to_string(),
                            "decision": decision.as_db_label(),
                            "from_assignee_member_id": installation.assignee_member_id.map(|id| id.to_string()),
                            "to_assignee_member_id": actor_member_id.to_string(),
                        }),
                    ),
            )
            .await?;
            let row = sqlx::query(&format!(
                "UPDATE webhook_installation \
                    SET assignee_member_id = $3, assignee_accepted_at = now(), \
                        pending_assignee_member_id = NULL, \
                        pending_assignee_nominated_at = NULL, \
                        pending_assignee_nominated_by = NULL, \
                        updated_at = now() \
                  WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL \
                RETURNING {PROJECTION}"
            ))
            .bind(installation.id)
            .bind(workspace_id)
            .bind(actor_member_id)
            .fetch_one(&mut *conn)
            .await?;
            Ok(AppliedAssigneeDecision {
                installation: decode(&row).map_err(DbError::from)?,
                pause_notice: None,
            })
        }
        AssigneeDecision::Decline => {
            let admin_member_ids =
                channel_workspace_admin_member_ids(conn, workspace_id, installation.channel_id)
                    .await?;
            let reason = AssigneePauseReason::Declined;
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "webhook.assignee.declined")
                    .by(actor_member_id)
                    .target("webhook_installation", installation.id)
                    .via_token(via_token_id)
                    .with_schema(
                        "momo.webhook.assignee_decision.v1",
                        serde_json::json!({
                            "channel_id": installation.channel_id.to_string(),
                            "decision": decision.as_db_label(),
                            "reason": reason.as_db_label(),
                            "notified_admin_count": admin_member_ids.len(),
                        }),
                    ),
            )
            .await?;
            let row = sqlx::query(&format!(
                "UPDATE webhook_installation \
                    SET pending_assignee_member_id = NULL, \
                        pending_assignee_nominated_at = NULL, \
                        pending_assignee_nominated_by = NULL, \
                        automation_paused = true, \
                        updated_at = now() \
                  WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL \
                RETURNING {PROJECTION}"
            ))
            .bind(installation.id)
            .bind(workspace_id)
            .fetch_one(&mut *conn)
            .await?;
            Ok(AppliedAssigneeDecision {
                installation: decode(&row).map_err(DbError::from)?,
                pause_notice: Some(PausedWebhookNotice {
                    installation_id: installation.id,
                    channel_id: installation.channel_id,
                    reason,
                    affected_member_id: actor_member_id,
                    admin_member_ids,
                }),
            })
        }
        AssigneeDecision::Withdraw => {
            let admin_member_ids =
                channel_workspace_admin_member_ids(conn, workspace_id, installation.channel_id)
                    .await?;
            let reason = AssigneePauseReason::Withdrawn;
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "webhook.assignee.withdrawn")
                    .by(actor_member_id)
                    .target("webhook_installation", installation.id)
                    .via_token(via_token_id)
                    .with_schema(
                        "momo.webhook.assignee_decision.v1",
                        serde_json::json!({
                            "channel_id": installation.channel_id.to_string(),
                            "decision": decision.as_db_label(),
                            "reason": reason.as_db_label(),
                            "notified_admin_count": admin_member_ids.len(),
                        }),
                    ),
            )
            .await?;
            let row = sqlx::query(&format!(
                "UPDATE webhook_installation \
                    SET assignee_member_id = NULL, \
                        assignee_accepted_at = NULL, \
                        automation_paused = true, \
                        updated_at = now() \
                  WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL \
                RETURNING {PROJECTION}"
            ))
            .bind(installation.id)
            .bind(workspace_id)
            .fetch_one(&mut *conn)
            .await?;
            Ok(AppliedAssigneeDecision {
                installation: decode(&row).map_err(DbError::from)?,
                pause_notice: Some(PausedWebhookNotice {
                    installation_id: installation.id,
                    channel_id: installation.channel_id,
                    reason,
                    affected_member_id: actor_member_id,
                    admin_member_ids,
                }),
            })
        }
    }
}

/// Immediately pause automation on every non-revoked webhook installation whose active or interim
/// assignee lost eligibility (`affected_member_id`), and clear any pending nomination for them
/// (ADR-0235 D2 · D9, #7760). Must run in the same transaction AFTER the membership/status/role
/// change so `channel_workspace_admin_member_ids` sees the post-change admin set.
pub async fn pause_webhooks_for_ineligible_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Option<Uuid>,
    affected_member_id: Uuid,
    reason: AssigneePauseReason,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<Vec<PausedWebhookNotice>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {PROJECTION} FROM webhook_installation \
          WHERE workspace_id = $1 \
            AND revoked_at IS NULL \
            AND ($2::uuid IS NULL OR channel_id = $2) \
            AND (assignee_member_id = $3 OR pending_assignee_member_id = $3) \
          ORDER BY id FOR UPDATE"
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(affected_member_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut notices = Vec::new();
    for raw in rows {
        let inst = decode(&raw).map_err(DbError::from)?;
        if inst.assignee_member_id == Some(affected_member_id) {
            sqlx::query(
                "UPDATE webhook_installation \
                    SET assignee_member_id = NULL, \
                        assignee_accepted_at = NULL, \
                        pending_assignee_member_id = CASE WHEN pending_assignee_member_id = $3 THEN NULL ELSE pending_assignee_member_id END, \
                        pending_assignee_nominated_at = CASE WHEN pending_assignee_member_id = $3 THEN NULL ELSE pending_assignee_nominated_at END, \
                        pending_assignee_nominated_by = CASE WHEN pending_assignee_member_id = $3 THEN NULL ELSE pending_assignee_nominated_by END, \
                        automation_paused = true, \
                        updated_at = now() \
                  WHERE id = $1 AND workspace_id = $2",
            )
            .bind(inst.id)
            .bind(workspace_id)
            .bind(affected_member_id)
            .execute(&mut *conn)
            .await?;
            let admin_member_ids =
                channel_workspace_admin_member_ids(conn, workspace_id, inst.channel_id).await?;
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "webhook.automation_paused")
                    .by(actor_member_id)
                    .about(affected_member_id)
                    .target("webhook_installation", inst.id)
                    .via_token(via_token_id)
                    .with_schema(
                        "momo.webhook.automation_paused.v1",
                        serde_json::json!({
                            "channel_id": inst.channel_id.to_string(),
                            "reason": reason.as_db_label(),
                            "affected_member_id": affected_member_id.to_string(),
                            "notified_admin_count": admin_member_ids.len(),
                        }),
                    ),
            )
            .await?;
            notices.push(PausedWebhookNotice {
                installation_id: inst.id,
                channel_id: inst.channel_id,
                reason,
                affected_member_id,
                admin_member_ids,
            });
        } else if inst.pending_assignee_member_id == Some(affected_member_id) {
            sqlx::query(
                "UPDATE webhook_installation \
                    SET pending_assignee_member_id = NULL, \
                        pending_assignee_nominated_at = NULL, \
                        pending_assignee_nominated_by = NULL, \
                        updated_at = now() \
                  WHERE id = $1 AND workspace_id = $2",
            )
            .bind(inst.id)
            .bind(workspace_id)
            .execute(&mut *conn)
            .await?;
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "webhook.assignee.nomination_cleared")
                    .by(actor_member_id)
                    .about(affected_member_id)
                    .target("webhook_installation", inst.id)
                    .via_token(via_token_id)
                    .with_schema(
                        "momo.webhook.assignee_nomination_cleared.v1",
                        serde_json::json!({
                            "channel_id": inst.channel_id.to_string(),
                            "reason": reason.as_db_label(),
                            "affected_member_id": affected_member_id.to_string(),
                        }),
                    ),
            )
            .await?;
        }
    }
    Ok(notices)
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
    pub assignee_member_id: Option<Uuid>,
    pub assignee_accepted_at: Option<DateTime<Utc>>,
    pub pending_assignee_member_id: Option<Uuid>,
    pub pending_assignee_nominated_at: Option<DateTime<Utc>>,
    pub pending_assignee_nominated_by: Option<Uuid>,
    pub pr_deny_paths: &'a [String],
    pub max_runs_per_hour: i32,
    pub max_runs_per_day: i32,
    pub max_prs_per_day: i32,
    pub external_payload_confirmed: bool,
    pub unrestricted_tools_confirmed: bool,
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
    let prev_ext = installation.external_payload_confirmed();
    let prev_tools = installation.unrestricted_tools_confirmed();
    let same_agent = next.assigned_agent_id == installation.assigned_agent_id;
    let confirmed_agent_id = if next.external_payload_confirmed || next.unrestricted_tools_confirmed
    {
        next.assigned_agent_id
    } else {
        None
    };
    let preserve_ext = next.external_payload_confirmed && prev_ext && same_agent;
    let preserve_tools = next.unrestricted_tools_confirmed && prev_tools && same_agent;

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
                    "from_assignee_member_id": installation.assignee_member_id.map(|id| id.to_string()),
                    "to_assignee_member_id": next.assignee_member_id.map(|id| id.to_string()),
                    "from_pending_assignee_member_id": installation.pending_assignee_member_id.map(|id| id.to_string()),
                    "to_pending_assignee_member_id": next.pending_assignee_member_id.map(|id| id.to_string()),
                    "from_pr_deny_paths": installation.pr_deny_paths,
                    "to_pr_deny_paths": next.pr_deny_paths,
                    "from_max_runs_per_hour": installation.max_runs_per_hour,
                    "to_max_runs_per_hour": next.max_runs_per_hour,
                    "from_max_runs_per_day": installation.max_runs_per_day,
                    "to_max_runs_per_day": next.max_runs_per_day,
                    "from_max_prs_per_day": installation.max_prs_per_day,
                    "to_max_prs_per_day": next.max_prs_per_day,
                    "from_external_payload_confirmed": prev_ext,
                    "to_external_payload_confirmed": next.external_payload_confirmed,
                    "from_unrestricted_tools_confirmed": prev_tools,
                    "to_unrestricted_tools_confirmed": next.unrestricted_tools_confirmed,
                }),
            ),
    )
    .await?;

    let row = sqlx::query(&format!(
        "UPDATE webhook_installation \
            SET ingress_status = $3, automation_paused = $4, assigned_agent_id = $5, \
                signal_type = $6, signal_severity = $7, group_key_path = $8, \
                automation_stage = $9, assignee_member_id = $10, \
                assignee_accepted_at = $11, pending_assignee_member_id = $12, \
                pending_assignee_nominated_at = $13, pending_assignee_nominated_by = $14, \
                pr_deny_paths = $15, execution_site_confirmed_agent_id = $16, \
                external_payload_confirmed_at = CASE \
                  WHEN NOT $17 THEN NULL \
                  WHEN $18 THEN external_payload_confirmed_at \
                  ELSE now() END, \
                external_payload_confirmed_by = CASE \
                  WHEN NOT $17 THEN NULL \
                  WHEN $18 THEN external_payload_confirmed_by \
                  ELSE $21 END, \
                unrestricted_tools_confirmed_at = CASE \
                  WHEN NOT $19 THEN NULL \
                  WHEN $20 THEN unrestricted_tools_confirmed_at \
                  ELSE now() END, \
                unrestricted_tools_confirmed_by = CASE \
                  WHEN NOT $19 THEN NULL \
                  WHEN $20 THEN unrestricted_tools_confirmed_by \
                  ELSE $21 END, \
                max_runs_per_hour = $22, max_runs_per_day = $23, max_prs_per_day = $24, \
                updated_at = now() \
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
    .bind(next.assignee_member_id)
    .bind(next.assignee_accepted_at)
    .bind(next.pending_assignee_member_id)
    .bind(next.pending_assignee_nominated_at)
    .bind(next.pending_assignee_nominated_by)
    .bind(next.pr_deny_paths)
    .bind(confirmed_agent_id)
    .bind(next.external_payload_confirmed)
    .bind(preserve_ext)
    .bind(next.unrestricted_tools_confirmed)
    .bind(preserve_tools)
    .bind(actor_member_id)
    .bind(next.max_runs_per_hour)
    .bind(next.max_runs_per_day)
    .bind(next.max_prs_per_day)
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
            assignee_member_id: installation.assignee_member_id,
            assignee_accepted_at: installation.assignee_accepted_at,
            pending_assignee_member_id: installation.pending_assignee_member_id,
            pending_assignee_nominated_at: installation.pending_assignee_nominated_at,
            pending_assignee_nominated_by: installation.pending_assignee_nominated_by,
            pr_deny_paths: &installation.pr_deny_paths,
            max_runs_per_hour: installation.max_runs_per_hour,
            max_runs_per_day: installation.max_runs_per_day,
            max_prs_per_day: installation.max_prs_per_day,
            external_payload_confirmed: installation.external_payload_confirmed(),
            unrestricted_tools_confirmed: installation.unrestricted_tools_confirmed(),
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
    fn check_assignee_decision_actor_blocks_admin_proxy_and_allows_self_only() {
        let admin = Uuid::from_u128(10);
        let nominee = Uuid::from_u128(20);
        let bystander = Uuid::from_u128(30);

        // Admin cannot proxy-accept or proxy-decline on behalf of nominee (AC-3).
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Accept,
                admin,
                Some(admin),
                Some(nominee)
            ),
            Err(AssigneeDecisionError::NotTargetMember)
        );
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Decline,
                admin,
                Some(admin),
                Some(nominee)
            ),
            Err(AssigneeDecisionError::NotTargetMember)
        );
        // Nominee alone may accept or decline.
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Accept,
                nominee,
                Some(admin),
                Some(nominee)
            ),
            Ok(())
        );
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Decline,
                nominee,
                Some(admin),
                Some(nominee)
            ),
            Ok(())
        );
        // Only the current assignee (accepted or interim creator) may withdraw.
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Withdraw,
                bystander,
                Some(admin),
                Some(nominee)
            ),
            Err(AssigneeDecisionError::NotTargetMember)
        );
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Withdraw,
                nominee,
                Some(admin),
                Some(nominee)
            ),
            Err(AssigneeDecisionError::NotTargetMember)
        );
        assert_eq!(
            check_assignee_decision_actor(
                AssigneeDecision::Withdraw,
                admin,
                Some(admin),
                Some(nominee)
            ),
            Ok(())
        );
    }

    #[test]
    fn resolve_assignee_update_handles_self_nomination_agent_owner_and_creator_fallback() {
        let creator = Uuid::from_u128(1);
        let admin_b = Uuid::from_u128(2);
        let member_c = Uuid::from_u128(3);
        let owner_d = Uuid::from_u128(4);

        // Nominating someone else keeps interim creator active until nominee accepts (AC-3).
        let nominated = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: creator,
            current_assignee: Some(creator),
            current_pending: None,
            requested_assignee: Some(Some(member_c)),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: None,
            creator_eligible: true,
        });
        assert_eq!(nominated.assignee_member_id, Some(creator));
        assert_eq!(nominated.pending_assignee_member_id, Some(member_c));
        assert!(!nominated.accepted_now);
        assert!(nominated.nominated_now);

        // Self-designation accepts immediately.
        let self_assigned = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: Some(creator),
            current_pending: Some(member_c),
            requested_assignee: Some(Some(admin_b)),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: None,
            creator_eligible: true,
        });
        assert_eq!(self_assigned.assignee_member_id, Some(admin_b));
        assert_eq!(self_assigned.pending_assignee_member_id, None);
        assert!(self_assigned.accepted_now);

        // Assigning an agent whose owner is eligible auto-nominates owner while creator stays interim (AC-2).
        let auto_owner = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: creator,
            current_assignee: Some(creator),
            current_pending: None,
            requested_assignee: None,
            assigned_agent_changed: true,
            next_agent_present: true,
            eligible_agent_owner: Some(owner_d),
            creator_eligible: true,
        });
        assert_eq!(auto_owner.assignee_member_id, Some(creator));
        assert_eq!(auto_owner.pending_assignee_member_id, Some(owner_d));
        assert!(auto_owner.nominated_now);

        // Ineligible/absent agent owner falls back to creating admin when creator calls (AC-2).
        let fallback_creator = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: creator,
            current_assignee: Some(member_c),
            current_pending: None,
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: None,
            creator_eligible: true,
        });
        assert_eq!(fallback_creator.assignee_member_id, Some(creator));
        assert_eq!(fallback_creator.pending_assignee_member_id, None);
        assert!(fallback_creator.accepted_now);
    }

    #[test]
    fn resolve_assignee_update_null_never_proxy_accepts_creator_or_agent_owner() {
        let creator = Uuid::from_u128(1);
        let admin_b = Uuid::from_u128(2);
        let member_c = Uuid::from_u128(3);
        let owner_d = Uuid::from_u128(4);

        // Creator withdrew (current_assignee = None): another admin sending null must NOT
        // proxy-accept creator; creator becomes pending only and assignee stays None.
        let after_withdraw = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: None,
            current_pending: None,
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: None,
            creator_eligible: true,
        });
        assert_eq!(after_withdraw.assignee_member_id, None);
        assert_eq!(after_withdraw.pending_assignee_member_id, Some(creator));
        assert!(!after_withdraw.accepted_now);
        assert!(after_withdraw.nominated_now);

        // Creator was replaced by member_c: another admin sending null must NOT proxy-accept creator.
        let after_replace = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: Some(member_c),
            current_pending: None,
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: None,
            creator_eligible: true,
        });
        assert_eq!(after_replace.assignee_member_id, None);
        assert_eq!(after_replace.pending_assignee_member_id, Some(creator));
        assert!(!after_replace.accepted_now);
        assert!(after_replace.nominated_now);

        // Agent owner IS creator, who is neither actor nor current_assignee: must nominate only.
        let owner_is_creator_withdrawn = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: None,
            current_pending: None,
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: Some(creator),
            creator_eligible: true,
        });
        assert_eq!(owner_is_creator_withdrawn.assignee_member_id, None);
        assert_eq!(
            owner_is_creator_withdrawn.pending_assignee_member_id,
            Some(creator)
        );
        assert!(!owner_is_creator_withdrawn.accepted_now);
        assert!(owner_is_creator_withdrawn.nominated_now);

        // Another admin sending null when agent owner is owner_d and creator is NOT current_assignee:
        // must NOT proxy-accept creator as fallback while nominating owner_d.
        let other_owner_after_withdraw = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: None,
            current_pending: None,
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: Some(owner_d),
            creator_eligible: true,
        });
        assert_eq!(other_owner_after_withdraw.assignee_member_id, None);
        assert_eq!(
            other_owner_after_withdraw.pending_assignee_member_id,
            Some(owner_d)
        );
        assert!(!other_owner_after_withdraw.accepted_now);
        assert!(other_owner_after_withdraw.nominated_now);

        // When creator is ALREADY current_assignee, another admin sending null keeps creator
        // without re-accepting (`accepted_now = false`) and nominates eligible agent owner.
        let keep_existing_creator = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: Some(creator),
            current_pending: None,
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: Some(owner_d),
            creator_eligible: true,
        });
        assert_eq!(keep_existing_creator.assignee_member_id, Some(creator));
        assert_eq!(
            keep_existing_creator.pending_assignee_member_id,
            Some(owner_d)
        );
        assert!(!keep_existing_creator.accepted_now);
        assert!(keep_existing_creator.nominated_now);

        // When agent owner is ALREADY current_assignee, another admin sending null keeps them
        // with `accepted_now = false` and clears pending.
        let keep_existing_owner = resolve_assignee_update(AssigneePlanInput {
            created_by: creator,
            actor_member_id: admin_b,
            current_assignee: Some(owner_d),
            current_pending: Some(member_c),
            requested_assignee: Some(None),
            assigned_agent_changed: false,
            next_agent_present: true,
            eligible_agent_owner: Some(owner_d),
            creator_eligible: true,
        });
        assert_eq!(keep_existing_owner.assignee_member_id, Some(owner_d));
        assert_eq!(keep_existing_owner.pending_assignee_member_id, None);
        assert!(!keep_existing_owner.accepted_now);
        assert!(!keep_existing_owner.nominated_now);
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
