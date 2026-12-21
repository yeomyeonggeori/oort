//! Per-channel file policy storage, read defaults, and authority checks
//! (ADR-0231 D2 · D4 · D5 · D7, #7679).

use chrono::{DateTime, Utc};
use momo_db::{DbError, PgConnection};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::file_collection::load_channel_file_access_in_tx;
use crate::identity::WorkspaceRole;

/// Closed export scope values stored in `channel_file_policy.export_scope`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileExportScope {
    Workspace,
    ChannelOnly,
}

impl FileExportScope {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Workspace => "workspace",
            Self::ChannelOnly => "channel_only",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "workspace" => Some(Self::Workspace),
            "channel_only" => Some(Self::ChannelOnly),
            _ => None,
        }
    }
}

/// Closed content read ceiling values stored in `channel_file_policy.content_read_ceiling`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileContentReadCeiling {
    None,
    GrantedCollections,
    AllAttachments,
}

impl FileContentReadCeiling {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::GrantedCollections => "granted_collections",
            Self::AllAttachments => "all_attachments",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "none" => Some(Self::None),
            "granted_collections" => Some(Self::GrantedCollections),
            "all_attachments" => Some(Self::AllAttachments),
            _ => None,
        }
    }
}

/// Closed organize mode values stored in `channel_file_policy.organize_mode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileOrganizeMode {
    Off,
    OnAsk,
    SuggestConfirm,
    AutoCollect,
    SuggestByName,
}

impl FileOrganizeMode {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::OnAsk => "on_ask",
            Self::SuggestConfirm => "suggest_confirm",
            Self::AutoCollect => "auto_collect",
            Self::SuggestByName => "suggest_by_name",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "off" => Some(Self::Off),
            "on_ask" => Some(Self::OnAsk),
            "suggest_confirm" => Some(Self::SuggestConfirm),
            "auto_collect" => Some(Self::AutoCollect),
            "suggest_by_name" => Some(Self::SuggestByName),
            _ => None,
        }
    }
}

/// Effective file policy for one regular channel (`revision == 0` means no row stored yet).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelFilePolicy {
    pub channel_id: Uuid,
    pub export_scope: FileExportScope,
    pub content_read_ceiling: FileContentReadCeiling,
    pub is_confidential: bool,
    pub organize_mode: FileOrganizeMode,
    pub organizer_agent_member_id: Option<Uuid>,
    pub new_attachment_metadata_read: bool,
    pub allow_exception_requests: bool,
    pub weekly_digest_enabled: bool,
    pub revision: i64,
    pub updated_by_member_id: Option<Uuid>,
    pub updated_at: Option<DateTime<Utc>>,
}

impl ChannelFilePolicy {
    /// Virtual default policy for a regular channel with no `channel_file_policy` row.
    pub fn default_for_channel(channel_id: Uuid) -> Self {
        Self {
            channel_id,
            export_scope: FileExportScope::Workspace,
            content_read_ceiling: FileContentReadCeiling::GrantedCollections,
            is_confidential: false,
            organize_mode: FileOrganizeMode::SuggestConfirm,
            organizer_agent_member_id: None,
            new_attachment_metadata_read: false,
            allow_exception_requests: false,
            weekly_digest_enabled: false,
            revision: 0,
            updated_by_member_id: None,
            updated_at: None,
        }
    }
}

/// Partial update requested via `PATCH /v1/workspaces/{ws}/channels/{ch}/file-policy`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelFilePolicyPatch {
    pub expected_revision: i64,
    pub export_scope: Option<FileExportScope>,
    pub content_read_ceiling: Option<FileContentReadCeiling>,
    pub is_confidential: Option<bool>,
    pub organize_mode: Option<FileOrganizeMode>,
    pub organizer_agent_member_id: Option<Option<Uuid>>,
    pub new_attachment_metadata_read: Option<bool>,
    pub allow_exception_requests: Option<bool>,
    pub weekly_digest_enabled: Option<bool>,
}

impl ChannelFilePolicyPatch {
    pub fn has_any_field(&self) -> bool {
        self.export_scope.is_some()
            || self.content_read_ceiling.is_some()
            || self.is_confidential.is_some()
            || self.organize_mode.is_some()
            || self.organizer_agent_member_id.is_some()
            || self.new_attachment_metadata_read.is_some()
            || self.allow_exception_requests.is_some()
            || self.weekly_digest_enabled.is_some()
    }
}

/// Pure authorization verdict for editing a channel's file policy (ADR-0231 D2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelPolicyEditAuth {
    Allowed,
    Forbidden,
    NotFound,
}

/// Judge whether an active human member may edit `{channel}`'s file policy.
///
/// Only a non-guest channel admin/owner or a workspace admin/owner who is currently a live
/// non-guest member of `{channel}` is allowed. Outsiders (including non-member guests) receive
/// `NotFound`; in-channel guests and ordinary members (including admins of neighboring channels)
/// receive `Forbidden`.
pub fn can_edit_channel_file_policy(
    workspace_role: WorkspaceRole,
    channel_role: Option<WorkspaceRole>,
) -> ChannelPolicyEditAuth {
    let Some(ch_role) = channel_role else {
        return ChannelPolicyEditAuth::NotFound;
    };
    if workspace_role == WorkspaceRole::Guest || ch_role == WorkspaceRole::Guest {
        return ChannelPolicyEditAuth::Forbidden;
    }
    if ch_role.is_admin() || workspace_role.is_admin() {
        ChannelPolicyEditAuth::Allowed
    } else {
        ChannelPolicyEditAuth::Forbidden
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ChannelFilePolicyError {
    #[error("channel not found")]
    ChannelNotFound,
    #[error("caller is not permitted to edit this channel's file policy")]
    Forbidden,
    #[error("channel is archived")]
    ChannelArchived,
    #[error("confidential channel transitions are not enabled in this slice")]
    ConfidentialTransitionNotAvailable,
    #[error("channel file policy revision conflict")]
    RevisionConflict,
    #[error("organizer agent must be an active agent seated in this channel")]
    InvalidOrganizerAgent,
    #[error("at least one policy field must be provided")]
    EmptyPatch,
    #[error(transparent)]
    Db(#[from] DbError),
}

/// Validate and apply a patch under slice-1 rules: confidential flag, `channel_only`, and
/// `suggest_by_name` remain refused until the confidential-transition slice lands.
pub fn apply_policy_patch_slice1(
    current: &ChannelFilePolicy,
    patch: &ChannelFilePolicyPatch,
) -> Result<ChannelFilePolicy, ChannelFilePolicyError> {
    if !patch.has_any_field() {
        return Err(ChannelFilePolicyError::EmptyPatch);
    }
    if patch.export_scope == Some(FileExportScope::ChannelOnly)
        || patch.organize_mode == Some(FileOrganizeMode::SuggestByName)
        || patch.is_confidential == Some(true)
    {
        return Err(ChannelFilePolicyError::ConfidentialTransitionNotAvailable);
    }
    if current.is_confidential
        && (patch.is_confidential == Some(false)
            || patch.export_scope == Some(FileExportScope::Workspace)
            || matches!(
                patch.content_read_ceiling,
                Some(
                    FileContentReadCeiling::GrantedCollections
                        | FileContentReadCeiling::AllAttachments
                )
            )
            || matches!(
                patch.organize_mode,
                Some(FileOrganizeMode::SuggestConfirm | FileOrganizeMode::AutoCollect)
            ))
    {
        return Err(ChannelFilePolicyError::ConfidentialTransitionNotAvailable);
    }
    Ok(ChannelFilePolicy {
        channel_id: current.channel_id,
        export_scope: patch.export_scope.unwrap_or(current.export_scope),
        content_read_ceiling: patch
            .content_read_ceiling
            .unwrap_or(current.content_read_ceiling),
        is_confidential: patch.is_confidential.unwrap_or(current.is_confidential),
        organize_mode: patch.organize_mode.unwrap_or(current.organize_mode),
        organizer_agent_member_id: match patch.organizer_agent_member_id {
            Some(v) => v,
            None => current.organizer_agent_member_id,
        },
        new_attachment_metadata_read: patch
            .new_attachment_metadata_read
            .unwrap_or(current.new_attachment_metadata_read),
        allow_exception_requests: patch
            .allow_exception_requests
            .unwrap_or(current.allow_exception_requests),
        weekly_digest_enabled: patch
            .weekly_digest_enabled
            .unwrap_or(current.weekly_digest_enabled),
        revision: current.revision + 1,
        updated_by_member_id: current.updated_by_member_id,
        updated_at: current.updated_at,
    })
}

/// ADR-0228 D1 execution places evaluated under ADR-0231 D5 confidential-channel rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileMetadataExecutionPlace {
    SameServer,
    SharedRunner,
    LocalMachine,
    DedicatedRunner,
    ExternalConnection,
}

impl FileMetadataExecutionPlace {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "same_server" => Some(Self::SameServer),
            "shared_runner" => Some(Self::SharedRunner),
            "local_machine" => Some(Self::LocalMachine),
            "dedicated_runner" => Some(Self::DedicatedRunner),
            "external_connection" => Some(Self::ExternalConnection),
            _ => None,
        }
    }

    /// ADR-0231 D5: only `same_server` and `shared_runner` count as same-server.
    pub const fn is_same_server_for_confidential(self) -> bool {
        matches!(self, Self::SameServer | Self::SharedRunner)
    }
}

/// Closed call purpose for confidential file-metadata evaluation (ADR-0231 D4 · D5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileMetadataCallPurpose {
    OrganizeOnAsk,
    OrganizeSuggestByName,
    Other,
}

/// Closed refusal reasons for [`judge_confidential_file_metadata`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfidentialMetadataDenyReason {
    BaseReadRevokedOrDenied,
    ChannelMismatch,
    PolicyClosed,
    DisallowedCallPurpose,
    DisallowedActor,
    UnknownExecutionPlace,
    OutsideServerExecutionPlace,
}

/// Closed confidential-channel disclosure verdict (ADR-0231 D5 · D6, ADR-0228 D1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfidentialFileMetadataVerdict {
    GeneralChannelUseExistingPolicy,
    AllowConfidentialNameAndKind,
    Deny(ConfidentialMetadataDenyReason),
}

impl ConfidentialFileMetadataVerdict {
    pub const fn allows_confidential_name_and_kind(self) -> bool {
        matches!(self, Self::AllowConfidentialNameAndKind)
    }

    /// ADR-0231 D5: confidential calls never open content, summaries, or team memory.
    pub const fn allows_confidential_content_summary_or_team_memory(self) -> bool {
        let _ = self;
        false
    }
}

/// Fresh inputs for [`judge_confidential_file_metadata`]; callers must re-read live state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfidentialFileMetadataInput<'a> {
    pub policy: &'a ChannelFilePolicy,
    pub call_channel_id: Uuid,
    pub base_read_allowed: bool,
    pub actor_agent_member_id: Uuid,
    pub is_team_helper: bool,
    pub execution_place: Option<FileMetadataExecutionPlace>,
    pub call_purpose: FileMetadataCallPurpose,
}

/// Pure judgment for confidential file name+kind disclosure (ADR-0231 D5 · D6, ADR-0228 D1).
pub fn judge_confidential_file_metadata(
    input: &ConfidentialFileMetadataInput<'_>,
) -> ConfidentialFileMetadataVerdict {
    use ConfidentialFileMetadataVerdict as V;
    use ConfidentialMetadataDenyReason as R;
    let p = input.policy;
    if !input.base_read_allowed {
        return V::Deny(R::BaseReadRevokedOrDenied);
    }
    if input.call_channel_id.is_nil() || input.call_channel_id != p.channel_id {
        return V::Deny(R::ChannelMismatch);
    }
    if !p.is_confidential {
        return V::GeneralChannelUseExistingPolicy;
    }
    let mode_ok = matches!(
        p.organize_mode,
        FileOrganizeMode::OnAsk | FileOrganizeMode::SuggestByName
    );
    if p.export_scope != FileExportScope::ChannelOnly
        || p.content_read_ceiling != FileContentReadCeiling::None
        || !mode_ok
    {
        return V::Deny(R::PolicyClosed);
    }
    let purpose_ok = match input.call_purpose {
        FileMetadataCallPurpose::OrganizeOnAsk => true,
        FileMetadataCallPurpose::OrganizeSuggestByName => {
            p.organize_mode == FileOrganizeMode::SuggestByName && p.new_attachment_metadata_read
        }
        FileMetadataCallPurpose::Other => false,
    };
    if !purpose_ok {
        return V::Deny(R::DisallowedCallPurpose);
    }
    let actor = input.actor_agent_member_id;
    if actor.is_nil() || (p.organizer_agent_member_id != Some(actor) && !input.is_team_helper) {
        return V::Deny(R::DisallowedActor);
    }
    match input.execution_place {
        None => V::Deny(R::UnknownExecutionPlace),
        Some(pl) if !pl.is_same_server_for_confidential() => {
            V::Deny(R::OutsideServerExecutionPlace)
        }
        Some(_) => V::AllowConfidentialNameAndKind,
    }
}

fn decode_policy_row(
    channel_id: Uuid,
    row: &sqlx::postgres::PgRow,
) -> Result<ChannelFilePolicy, DbError> {
    let export_raw: String = row.try_get("export_scope")?;
    let content_raw: String = row.try_get("content_read_ceiling")?;
    let mode_raw: String = row.try_get("organize_mode")?;
    let export_scope = FileExportScope::parse(&export_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unexpected channel_file_policy.export_scope: {export_raw}").into(),
        ))
    })?;
    let content_read_ceiling = FileContentReadCeiling::parse(&content_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unexpected channel_file_policy.content_read_ceiling: {content_raw}").into(),
        ))
    })?;
    let organize_mode = FileOrganizeMode::parse(&mode_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unexpected channel_file_policy.organize_mode: {mode_raw}").into(),
        ))
    })?;
    Ok(ChannelFilePolicy {
        channel_id,
        export_scope,
        content_read_ceiling,
        is_confidential: row.try_get("is_confidential")?,
        organize_mode,
        organizer_agent_member_id: row.try_get("organizer_agent_member_id")?,
        new_attachment_metadata_read: row.try_get("new_attachment_metadata_read")?,
        allow_exception_requests: row.try_get("allow_exception_requests")?,
        weekly_digest_enabled: row.try_get("weekly_digest_enabled")?,
        revision: row.try_get("revision")?,
        updated_by_member_id: row.try_get("updated_by_member_id")?,
        updated_at: row.try_get("updated_at")?,
    })
}

async fn load_stored_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    for_update: bool,
) -> Result<Option<ChannelFilePolicy>, DbError> {
    let sql = if for_update {
        "SELECT export_scope, content_read_ceiling, is_confidential, organize_mode, \
                organizer_agent_member_id, new_attachment_metadata_read, \
                allow_exception_requests, weekly_digest_enabled, revision, \
                updated_by_member_id, updated_at \
           FROM channel_file_policy \
          WHERE workspace_id = $1 AND channel_id = $2 \
          FOR UPDATE"
    } else {
        "SELECT export_scope, content_read_ceiling, is_confidential, organize_mode, \
                organizer_agent_member_id, new_attachment_metadata_read, \
                allow_exception_requests, weekly_digest_enabled, revision, \
                updated_by_member_id, updated_at \
           FROM channel_file_policy \
          WHERE workspace_id = $1 AND channel_id = $2"
    };
    let row = sqlx::query(sql)
        .bind(workspace_id)
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(|r| decode_policy_row(channel_id, r))
        .transpose()
}

/// Read the effective file policy for `{channel_id}` inside a read-only tenant transaction.
///
/// Returns `Ok(None)` for nonexistent channels, non-members, former members, and DM/group DMs.
/// Regular channels without a stored row return virtual defaults without creating a row.
pub async fn get_channel_file_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    viewer_member_id: Uuid,
) -> Result<Option<ChannelFilePolicy>, DbError> {
    let Some(access) =
        load_channel_file_access_in_tx(conn, workspace_id, channel_id, viewer_member_id).await?
    else {
        return Ok(None);
    };
    if !access.supports_collections() {
        return Ok(None);
    }
    let stored = load_stored_policy_in_tx(conn, workspace_id, channel_id, false).await?;
    Ok(Some(stored.unwrap_or_else(|| {
        ChannelFilePolicy::default_for_channel(channel_id)
    })))
}

/// Update `{channel_id}`'s file policy inside a writable tenant transaction.
///
/// Re-checks live workspace and channel authority plus `expected_revision` under `FOR UPDATE`
/// locks before writing, validates any assigned organizer agent is actively seated in the
/// channel, and appends a `policy_changed` row to `file_collection_event` in the same tx.
pub async fn update_channel_file_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
    patch: ChannelFilePolicyPatch,
) -> Result<ChannelFilePolicy, ChannelFilePolicyError> {
    if !patch.has_any_field() {
        return Err(ChannelFilePolicyError::EmptyPatch);
    }
    let ws_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.workspace_id = wm.workspace_id \
            AND m.id = wm.member_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          FOR SHARE OF wm, m",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(workspace_role) = ws_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label)
    else {
        return Err(ChannelFilePolicyError::Forbidden);
    };

    let ch_row = sqlx::query(
        "SELECT c.kind::text AS kind, c.archived_at \
           FROM channel c \
          WHERE c.workspace_id = $1 AND c.id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(ch_row) = ch_row else {
        return Err(ChannelFilePolicyError::ChannelNotFound);
    };
    let channel_kind: String = ch_row.try_get("kind").map_err(DbError::from)?;
    if !matches!(channel_kind.as_str(), "public" | "private") {
        return Err(ChannelFilePolicyError::ChannelNotFound);
    }
    let archived_at: Option<DateTime<Utc>> =
        ch_row.try_get("archived_at").map_err(DbError::from)?;

    let ch_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT ms.role::text \
           FROM membership ms \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let channel_role = ch_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label);

    match can_edit_channel_file_policy(workspace_role, channel_role) {
        ChannelPolicyEditAuth::Allowed => {}
        ChannelPolicyEditAuth::NotFound => return Err(ChannelFilePolicyError::ChannelNotFound),
        ChannelPolicyEditAuth::Forbidden => return Err(ChannelFilePolicyError::Forbidden),
    }
    if archived_at.is_some() {
        return Err(ChannelFilePolicyError::ChannelArchived);
    }

    let current = load_stored_policy_in_tx(conn, workspace_id, channel_id, true)
        .await?
        .unwrap_or_else(|| ChannelFilePolicy::default_for_channel(channel_id));
    let mut next = apply_policy_patch_slice1(&current, &patch)?;
    if patch.expected_revision != current.revision {
        return Err(ChannelFilePolicyError::RevisionConflict);
    }

    if let Some(Some(agent_id)) = patch.organizer_agent_member_id {
        let seated: Option<i32> = sqlx::query_scalar(
            "SELECT 1 \
               FROM member m \
               JOIN membership ms \
                 ON ms.workspace_id = m.workspace_id \
                AND ms.member_id = m.id \
                AND ms.channel_id = $2 \
                AND ms.left_at IS NULL \
              WHERE m.workspace_id = $1 \
                AND m.id = $3 \
                AND m.kind = 'agent' \
                AND m.status = 'active' \
                AND m.deleted_at IS NULL \
              FOR SHARE OF m, ms",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(DbError::from)?;
        if seated.is_none() {
            return Err(ChannelFilePolicyError::InvalidOrganizerAgent);
        }
    }

    let write_row = if current.revision == 0 {
        sqlx::query(
            "INSERT INTO channel_file_policy \
               (workspace_id, channel_id, export_scope, content_read_ceiling, is_confidential, \
                organize_mode, organizer_agent_member_id, new_attachment_metadata_read, \
                allow_exception_requests, weekly_digest_enabled, revision, \
                updated_by_member_id, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, now(), now()) \
             ON CONFLICT (workspace_id, channel_id) DO NOTHING \
             RETURNING revision, updated_at",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(next.export_scope.as_wire())
        .bind(next.content_read_ceiling.as_wire())
        .bind(next.is_confidential)
        .bind(next.organize_mode.as_wire())
        .bind(next.organizer_agent_member_id)
        .bind(next.new_attachment_metadata_read)
        .bind(next.allow_exception_requests)
        .bind(next.weekly_digest_enabled)
        .bind(actor_member_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(DbError::from)?
    } else {
        sqlx::query(
            "UPDATE channel_file_policy \
                SET export_scope = $3, \
                    content_read_ceiling = $4, \
                    is_confidential = $5, \
                    organize_mode = $6, \
                    organizer_agent_member_id = $7, \
                    new_attachment_metadata_read = $8, \
                    allow_exception_requests = $9, \
                    weekly_digest_enabled = $10, \
                    revision = revision + 1, \
                    updated_by_member_id = $11, \
                    updated_at = now() \
              WHERE workspace_id = $1 \
                AND channel_id = $2 \
                AND revision = $12 \
             RETURNING revision, updated_at",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(next.export_scope.as_wire())
        .bind(next.content_read_ceiling.as_wire())
        .bind(next.is_confidential)
        .bind(next.organize_mode.as_wire())
        .bind(next.organizer_agent_member_id)
        .bind(next.new_attachment_metadata_read)
        .bind(next.allow_exception_requests)
        .bind(next.weekly_digest_enabled)
        .bind(actor_member_id)
        .bind(current.revision)
        .fetch_optional(&mut *conn)
        .await
        .map_err(DbError::from)?
    };
    let Some(write_row) = write_row else {
        return Err(ChannelFilePolicyError::RevisionConflict);
    };
    let new_revision: i64 = write_row.try_get("revision").map_err(DbError::from)?;
    let updated_at: DateTime<Utc> = write_row.try_get("updated_at").map_err(DbError::from)?;

    sqlx::query(
        "INSERT INTO file_collection_event \
           (workspace_id, event_kind, channel_id, collection_id, attachment_id, \
            vault_original_id, version_no, actor_member_id, closed_collection_ids, detail, \
            created_at) \
         VALUES ($1, 'policy_changed', $2, NULL, NULL, NULL, NULL, $3, '{}'::uuid[], $4, $5)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(actor_member_id)
    .bind(json!({
        "revision": new_revision,
        "export_scope": next.export_scope.as_wire(),
        "content_read_ceiling": next.content_read_ceiling.as_wire(),
        "is_confidential": next.is_confidential,
        "organize_mode": next.organize_mode.as_wire(),
        "organizer_agent_member_id": next.organizer_agent_member_id.map(|id| id.to_string()),
        "new_attachment_metadata_read": next.new_attachment_metadata_read,
        "allow_exception_requests": next.allow_exception_requests,
        "weekly_digest_enabled": next.weekly_digest_enabled,
    }))
    .bind(updated_at)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;

    next.revision = new_revision;
    next.updated_by_member_id = Some(actor_member_id);
    next.updated_at = Some(updated_at);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_patch(expected_revision: i64) -> ChannelFilePolicyPatch {
        ChannelFilePolicyPatch {
            expected_revision,
            export_scope: None,
            content_read_ceiling: None,
            is_confidential: None,
            organize_mode: None,
            organizer_agent_member_id: None,
            new_attachment_metadata_read: None,
            allow_exception_requests: None,
            weekly_digest_enabled: None,
        }
    }

    #[test]
    fn edit_authority_allows_channel_admin_and_in_channel_ws_admin_and_refuses_four_negatives() {
        // Two positive cases: channel admin and in-channel workspace admin/owner.
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Member, Some(WorkspaceRole::Admin)),
            ChannelPolicyEditAuth::Allowed
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Member, Some(WorkspaceRole::Owner)),
            ChannelPolicyEditAuth::Allowed
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Admin, Some(WorkspaceRole::Member)),
            ChannelPolicyEditAuth::Allowed
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Owner, Some(WorkspaceRole::Member)),
            ChannelPolicyEditAuth::Allowed
        );
        // Four negative cases: ordinary member, neighbor-channel admin (not in channel or
        // ordinary member here), outside workspace admin, and guest (workspace or channel).
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Member, Some(WorkspaceRole::Member)),
            ChannelPolicyEditAuth::Forbidden
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Member, None),
            ChannelPolicyEditAuth::NotFound
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Admin, None),
            ChannelPolicyEditAuth::NotFound
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Owner, None),
            ChannelPolicyEditAuth::NotFound
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Guest, None),
            ChannelPolicyEditAuth::NotFound
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Guest, Some(WorkspaceRole::Guest)),
            ChannelPolicyEditAuth::Forbidden
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Guest, Some(WorkspaceRole::Admin)),
            ChannelPolicyEditAuth::Forbidden
        );
        assert_eq!(
            can_edit_channel_file_policy(WorkspaceRole::Member, Some(WorkspaceRole::Guest)),
            ChannelPolicyEditAuth::Forbidden
        );
    }

    #[test]
    fn defaults_and_slice1_locked_transitions_follow_adr_0231() {
        let ch = Uuid::nil();
        let def = ChannelFilePolicy::default_for_channel(ch);
        assert_eq!(def.export_scope, FileExportScope::Workspace);
        assert_eq!(
            def.content_read_ceiling,
            FileContentReadCeiling::GrantedCollections
        );
        assert!(!def.is_confidential);
        assert_eq!(def.organize_mode, FileOrganizeMode::SuggestConfirm);
        assert!(!def.new_attachment_metadata_read);
        assert!(!def.allow_exception_requests);
        assert!(!def.weekly_digest_enabled);
        assert_eq!(def.revision, 0);

        let mut p_ch_only = empty_patch(0);
        p_ch_only.export_scope = Some(FileExportScope::ChannelOnly);
        assert!(matches!(
            apply_policy_patch_slice1(&def, &p_ch_only),
            Err(ChannelFilePolicyError::ConfidentialTransitionNotAvailable)
        ));

        let mut p_by_name = empty_patch(0);
        p_by_name.organize_mode = Some(FileOrganizeMode::SuggestByName);
        assert!(matches!(
            apply_policy_patch_slice1(&def, &p_by_name),
            Err(ChannelFilePolicyError::ConfidentialTransitionNotAvailable)
        ));

        let mut p_conf = empty_patch(0);
        p_conf.is_confidential = Some(true);
        assert!(matches!(
            apply_policy_patch_slice1(&def, &p_conf),
            Err(ChannelFilePolicyError::ConfidentialTransitionNotAvailable)
        ));

        let mut p_ok = empty_patch(0);
        p_ok.content_read_ceiling = Some(FileContentReadCeiling::AllAttachments);
        p_ok.organize_mode = Some(FileOrganizeMode::AutoCollect);
        p_ok.new_attachment_metadata_read = Some(true);
        let applied = apply_policy_patch_slice1(&def, &p_ok).expect("general update allowed");
        assert_eq!(
            applied.content_read_ceiling,
            FileContentReadCeiling::AllAttachments
        );
        assert_eq!(applied.organize_mode, FileOrganizeMode::AutoCollect);
        assert!(applied.new_attachment_metadata_read);
        assert_eq!(applied.revision, 1);
    }

    #[test]
    fn confidential_metadata_judgment_enforces_site_actor_purpose_and_reeval() {
        use ConfidentialFileMetadataVerdict as V;
        use ConfidentialMetadataDenyReason as R;
        use FileMetadataCallPurpose as C;
        use FileMetadataExecutionPlace as P;

        let u = Uuid::from_u128;
        let (ch, ch2, org, hlp, oth) = (u(1), u(2), u(10), u(11), u(12));
        let conf = ChannelFilePolicy {
            is_confidential: true,
            export_scope: FileExportScope::ChannelOnly,
            content_read_ceiling: FileContentReadCeiling::None,
            organize_mode: FileOrganizeMode::OnAsk,
            organizer_agent_member_id: Some(org),
            ..ChannelFilePolicy::default_for_channel(ch)
        };
        let t = |policy: &ChannelFilePolicy, cid, bok, act, h, pl, cp| {
            let i = ConfidentialFileMetadataInput {
                policy,
                call_channel_id: cid,
                base_read_allowed: bok,
                actor_agent_member_id: act,
                is_team_helper: h,
                execution_place: pl,
                call_purpose: cp,
            };
            let v = judge_confidential_file_metadata(&i);
            assert_eq!(v, judge_confidential_file_metadata(&i));
            assert!(!v.allows_confidential_content_summary_or_team_memory());
            v
        };
        let (ok, d) = (V::AllowConfidentialNameAndKind, V::Deny);
        let (ask, sug_c, oth_c) = (C::OrganizeOnAsk, C::OrganizeSuggestByName, C::Other);
        let (same, loc) = (Some(P::SameServer), Some(P::LocalMachine));
        let out = d(R::OutsideServerExecutionPlace);
        for (actor, h) in [(org, false), (hlp, true)] {
            for (pl, exp) in [
                (P::SameServer, ok),
                (P::SharedRunner, ok),
                (P::LocalMachine, out),
                (P::DedicatedRunner, out),
                (P::ExternalConnection, out),
            ] {
                let v = t(&conf, ch, true, actor, h, Some(pl), ask);
                assert_eq!((v, v.allows_confidential_name_and_kind()), (exp, exp == ok));
            }
        }
        assert_eq!(P::parse("unknown_runner"), None);
        for (c, b, a, h, pl, cp, r) in [
            (ch, true, org, false, None, ask, R::UnknownExecutionPlace),
            (ch, true, org, false, same, oth_c, R::DisallowedCallPurpose),
            (ch, true, org, false, same, sug_c, R::DisallowedCallPurpose),
            (ch, true, oth, false, same, ask, R::DisallowedActor),
            (ch, true, Uuid::nil(), true, same, ask, R::DisallowedActor),
            (ch2, true, org, false, same, ask, R::ChannelMismatch),
            (ch, false, org, false, same, ask, R::BaseReadRevokedOrDenied),
        ] {
            assert_eq!(t(&conf, c, b, a, h, pl, cp), d(r));
        }
        let (mut off, mut bad, mut sug) = (conf.clone(), conf.clone(), conf.clone());
        off.organize_mode = FileOrganizeMode::Off;
        bad.content_read_ceiling = FileContentReadCeiling::GrantedCollections;
        sug.organize_mode = FileOrganizeMode::SuggestByName;
        assert_eq!(t(&off, ch, true, org, false, same, ask), d(R::PolicyClosed));
        assert_eq!(t(&bad, ch, true, org, false, same, ask), d(R::PolicyClosed));
        let v_s = t(&sug, ch, true, org, false, same, sug_c);
        assert_eq!(v_s, d(R::DisallowedCallPurpose));
        sug.new_attachment_metadata_read = true;
        assert_eq!(t(&sug, ch, true, org, false, same, sug_c), ok);
        let gp = ChannelFilePolicy::default_for_channel(ch);
        let gv = t(&gp, ch, true, oth, false, loc, oth_c);
        assert_eq!(gv, V::GeneralChannelUseExistingPolicy);
        let rv = t(&gp, ch, false, oth, false, same, ask);
        assert_eq!(rv, d(R::BaseReadRevokedOrDenied));
    }
}
