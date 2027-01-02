//! The installation's team AI keys as one list (#8099, ADR-0135 증보 2027-01-02 KR8 · KR9).
//!
//! ```text
//! GET  /v1/provider/keys          POST /v1/provider/keys
//! PUT  /v1/provider/keys/{key}    DELETE /v1/provider/keys/{key}
//! PUT  /v1/provider/keys/order    POST /v1/provider/keys/check
//! ```
//!
//! The rows are the ones `/v1/provider/link` and `…/link/chain` keep (`provider_link`, `provider_link_chain`), and those
//! routes stay as they are. Here a key is known by its id, one is written at a time, and the order is kept beside the rows
//! (`provider_key_state`, migration 363), so nobody types a key again to move it.
//!
//! * **The key is write-only**, as it is there: it goes to the worker's seal door and is in no answer, log or audit row.
//! * **A position never changes.** An agent's pin and the row of 「기본 AI」 name a key by it.
//! * **This process opens no envelope and asks no company.** To look at a key it asks the worker's probe door, which writes
//!   down what it heard; then the tables are read.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, with_provider_link_admin_tx};
use momo_settings::key_expiry::{read_expiries, TeamKey};
use momo_settings::key_relay::{
    answers_in_words, claim_models, company_key, in_order, is_the_list, lock_list, model_label,
    read_key_states, read_list, read_models_seen, write_order, KeyListChange, KeyState, KeyStatus,
    MODELS_WHEN_LOOKED_AT_SECS,
};
use momo_settings::{
    answering_row, preset_at, read_chain_masks, read_chain_metadata, read_default_ai,
    read_link_mask, read_link_metadata, redacted_endpoint_label, url_host, validated_base_url,
    DefaultAiRole, ModelCredentialPurpose, ModelVaultProbeRequest, ModelVaultRevokeRequest,
    ModelVaultSealRequest, ProviderFormat, ProviderMode, RevokeTarget, SealAuditContext,
    SealPayload, SealPlaintext, StoredChainEntry, StoredDefaultAi, StoredKeyMask,
    StoredProviderLink, TeamFallbackSealEntry, MAX_CHAIN_ENTRIES, PROVIDER_PRESETS,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::provider_link::{
    map_seal_client_error, require_model_vault_sealer, require_seal_installation_id,
    OPERATOR_PROBES_PER_WINDOW, OPERATOR_PROBE_WINDOW,
};
use crate::error::ApiError;
use crate::rate_limit::too_many_requests;
use crate::routes::shared::{audit_via_token_id, require_instance_operator};
use crate::AppState;

const SCHEMA: &str = "momo.provider.keys.v0";
/// The key of the server's own environment has no row and no id.
const ENVIRONMENT: &str = "environment";

// --- what is said -------------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeysResponse {
    schema: &'static str,
    /// `false`: nobody takes over, and the apps must not promise it. Which key is used then is the older rule's (`in_use`).
    relay_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    changed_key_id: Option<String>,
    keys: Vec<ProviderKeyDto>,
    models: Vec<ProviderModelDto>,
    attention: Vec<ProviderKeyAttentionDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderKeyDto {
    id: String,
    link_position: i32,
    company: String,
    label: String,
    endpoint_label: String,
    format: &'static str,
    last4: Option<String>,
    enabled: bool,
    editable: bool,
    status: &'static str,
    reason: Option<String>,
    status_at_ms: Option<i64>,
    retry_at_ms: Option<i64>,
    in_use: bool,
    key_expires_at_ms: Option<i64>,
    models_read_at_ms: Option<i64>,
    models_partial: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderModelDto {
    id: String,
    label: String,
    company: String,
    key_ids: Vec<String>,
    is_new: bool,
    first_seen_at_ms: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum ProviderKeyAttentionDto {
    KeyRejected {
        key_id: String,
        since_ms: Option<i64>,
    },
    KeyNoCredit {
        key_id: String,
        since_ms: Option<i64>,
    },
    ModelGone {
        model_id: String,
        label: String,
        roles: Vec<&'static str>,
        agent_member_ids: Vec<String>,
    },
}

// --- what is asked ------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddProviderKeyRequest {
    /// A company the server knows the address of, or `other`.
    company: String,
    key: String,
    /// Only for `other`.
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    format: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplaceProviderKeyRequest {
    key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrderProviderKeysRequest {
    key_ids: Vec<Uuid>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckProviderKeysRequest {
    /// Every key now, and not only those that were not looked at for an hour.
    #[serde(default)]
    again: bool,
}

fn given_key(raw: &str) -> Result<&str, ApiError> {
    let key = raw.trim();
    if key.is_empty() {
        return Err(ApiError::bad_request("key must not be empty"));
    }
    Ok(key)
}

/// Where a new key belongs: the address, and the shape its company speaks.
fn address_of(
    state: &AppState,
    request: &AddProviderKeyRequest,
) -> Result<(String, ProviderFormat), ApiError> {
    let company = request.company.trim();
    if let Some(known) = PROVIDER_PRESETS.iter().find(|known| known.id == company) {
        if request.base_url.is_some() || request.format.is_some() {
            return Err(ApiError::bad_request(
                "baseUrl and format go with company \"other\" only",
            ));
        }
        return Ok((known.base_url.to_string(), known.format));
    }
    if company != "other" {
        return Err(ApiError::bad_request(
            "company must be one of anthropic, openai, openrouter, xai, other",
        ));
    }
    let base_url = validated_base_url(
        request.base_url.as_deref().unwrap_or_default(),
        &state.settings.environment,
        state.settings.env_provider.allow_local_loopback,
    )
    .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let format = ProviderFormat::from_label(request.format.as_deref())
        .ok_or_else(|| ApiError::bad_request("format must be one of openai, anthropic"))?;
    Ok((base_url, format))
}

fn not_found() -> ApiError {
    ApiError::coded(
        StatusCode::NOT_FOUND,
        "provider_key_not_found",
        "그 키가 없어요. 목록을 다시 읽어 주세요.",
    )
}

/// The id in the path, or why there is nothing to do with it.
fn key_id(raw: &str) -> Result<Uuid, ApiError> {
    if raw == ENVIRONMENT {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            "provider_key_not_editable",
            "서버 설정에서 온 키는 여기서 바꿀 수 없어요.",
        ));
    }
    Uuid::parse_str(raw).map_err(|_| not_found())
}

// --- what is there ------------------------------------------------------------------------------

/// One stored key, whichever of the two tables it is in.
struct Key {
    id: Uuid,
    position: i32,
    base_url: String,
    format: Option<String>,
    enabled: bool,
    mask: Option<StoredKeyMask>,
    expires_at_ms: Option<i64>,
    state: Option<KeyState>,
}

impl Key {
    fn state(&self) -> &KeyState {
        static NOTHING: std::sync::LazyLock<KeyState> = std::sync::LazyLock::new(KeyState::default);
        self.state.as_ref().unwrap_or(&NOTHING)
    }

    /// Did its company name every model it has for this key?
    fn lists_everything(&self) -> bool {
        let state = self.state();
        state.models_read_at.is_some() && !state.models_partial && !state.models.is_empty()
    }
}

struct Snapshot {
    link: Option<StoredProviderLink>,
    chain: Vec<StoredChainEntry>,
    /// In the order they are asked.
    keys: Vec<Key>,
    seen: HashMap<(String, String), (DateTime<Utc>, bool)>,
    rows: Vec<StoredDefaultAi>,
    /// The agents of the operator's own workspace that have a model of their own, and which.
    agents: Vec<(Uuid, String)>,
    now: DateTime<Utc>,
}

async fn read(state: &AppState, workspace_id: Uuid) -> Result<Snapshot, ApiError> {
    with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let link = read_link_metadata(conn).await?;
            let link_mask = read_link_mask(conn).await?;
            let chain = read_chain_metadata(conn).await?;
            let mut masks = read_chain_masks(conn).await?;
            let expiries = read_expiries(conn, true).await?;
            let mut states = read_key_states(conn).await?;
            let head = link.as_ref().map(|row| Key {
                id: row.credential_id,
                position: 0,
                base_url: row.base_url.clone(),
                format: row.provider_format.clone(),
                enabled: true,
                mask: link_mask,
                expires_at_ms: expiries.get(&TeamKey::Primary(row.credential_id)).copied(),
                state: states.remove(&row.credential_id),
            });
            let backups = chain.iter().map(|row| Key {
                id: row.id,
                position: row.position,
                base_url: row.base_url.clone(),
                format: row.provider_format.clone(),
                enabled: row.enabled,
                mask: masks.remove(&row.id),
                expires_at_ms: expiries.get(&TeamKey::Backup(row.id)).copied(),
                state: states.remove(&row.id),
            });
            let keys = in_order(head.into_iter().chain(backups).collect(), |key: &Key| {
                (key.state().sort_order, key.position)
            });
            let agents = sqlx::query_as(
                "SELECT a.member_id, COALESCE(NULLIF(btrim(p.model_pref), ''), a.model) \
                   FROM agent a \
                   JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
                   LEFT JOIN agent_profile p \
                     ON p.workspace_id = a.workspace_id AND p.agent_member_id = a.member_id \
                  WHERE a.workspace_id = $1 AND a.model_source = 'agent' \
                    AND m.status = 'active' AND m.deleted_at IS NULL \
                  ORDER BY a.member_id",
            )
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?;
            Ok(Snapshot {
                keys,
                seen: read_models_seen(conn).await?,
                rows: read_default_ai(conn).await?,
                agents,
                now: sqlx::query_scalar("SELECT now()").fetch_one(conn).await?,
                link,
                chain,
            })
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_keys.read", error))
}

fn ms(at: Option<DateTime<Utc>>) -> Option<i64> {
    at.map(|at| at.timestamp_millis())
}

/// The name of whoever stands at `base_url`, and what the apps know it by.
fn company_at(base_url: &str) -> (String, String) {
    match preset_at(base_url) {
        Some(known) => (known.id.to_string(), known.label.to_string()),
        None => (
            "other".to_string(),
            url_host(base_url).unwrap_or_else(|| redacted_endpoint_label(base_url)),
        ),
    }
}

/// The models that were there once and that nobody lists any more, where everybody who could has been read to the end.
fn models_gone(snapshot: &Snapshot) -> HashSet<&str> {
    let mut gone = HashSet::new();
    for (company, model) in snapshot.seen.keys() {
        let mut there = (snapshot.keys.iter())
            .filter(|key| key.enabled && company_key(&key.base_url) == *company)
            .peekable();
        let gone_here = there.peek().is_some()
            && there.all(|key| {
                key.lists_everything() && !key.state().models.iter().any(|name| name == model)
            });
        if gone_here {
            gone.insert(model.as_str());
        }
    }
    // Another company may have a model of the same name.
    for key in snapshot.keys.iter().filter(|key| key.enabled) {
        for model in &key.state().models {
            gone.remove(model.as_str());
        }
    }
    gone
}

fn response(state: &AppState, snapshot: &Snapshot, changed: Option<Uuid>) -> ProviderKeysResponse {
    let relay = state.key_relay_enabled;
    let rests = |key: &Key| {
        let known = key.state();
        known.status.is_refused() && known.retry_at.is_some_and(|at| at > snapshot.now)
    };
    let usable = || snapshot.keys.iter().filter(|key| key.enabled);
    let first = match relay {
        true => usable().find(|key| !rests(key)).or_else(|| usable().next()),
        // The older rule: the key that the row of 「기본 AI」 points at, and the first position while there is no row.
        false => {
            let row = answering_row(&snapshot.rows, DefaultAiRole::TeamAgent);
            let position = row.map_or(0, |row| row.link_position);
            usable().find(|key| key.position == position)
        }
    }
    .map(|key| key.id);

    let mut keys = Vec::new();
    let env = &state.settings.env_provider;
    // The environment answers while no first key is stored, and where the keys are one list, while there is none at all.
    if snapshot.link.is_none() && env.key_configured() && !(relay && usable().next().is_some()) {
        let (company, label) = company_at(&env.base_url);
        keys.push(ProviderKeyDto {
            id: ENVIRONMENT.to_string(),
            link_position: 0,
            company,
            label,
            endpoint_label: env.endpoint_label(),
            format: ProviderFormat::Openai.as_str(),
            last4: None,
            enabled: true,
            editable: false,
            status: KeyStatus::Unknown.as_str(),
            reason: Some("not_checked".to_string()),
            status_at_ms: None,
            retry_at_ms: None,
            in_use: first.is_none(),
            key_expires_at_ms: None,
            models_read_at_ms: None,
            models_partial: true,
        });
    }
    let mut attention = Vec::new();
    let mut models: Vec<ProviderModelDto> = Vec::new();
    for key in &snapshot.keys {
        let known = key.state();
        let (company, label) = company_at(&key.base_url);
        let id = key.id.to_string();
        let since_ms = ms(known.since);
        match known.status {
            _ if !key.enabled => {}
            KeyStatus::Rejected => attention.push(ProviderKeyAttentionDto::KeyRejected {
                key_id: id.clone(),
                since_ms,
            }),
            KeyStatus::NoCredit => attention.push(ProviderKeyAttentionDto::KeyNoCredit {
                key_id: id.clone(),
                since_ms,
            }),
            KeyStatus::Ok | KeyStatus::Unknown => {}
        }
        for model in known.models.iter().filter(|_| key.enabled) {
            if !answers_in_words(model) {
                continue;
            }
            if let Some(there) = models
                .iter_mut()
                .find(|there| there.id == *model && there.company == company)
            {
                there.key_ids.push(id.clone());
                continue;
            }
            let seen = (snapshot.seen).get(&(company_key(&key.base_url), model.clone()));
            models.push(ProviderModelDto {
                id: model.clone(),
                label: model_label(model),
                company: company.clone(),
                key_ids: vec![id.clone()],
                is_new: seen.is_some_and(|(_, new)| *new),
                first_seen_at_ms: seen.map(|(at, _)| at.timestamp_millis()),
            });
        }
        let reason = match known.status {
            KeyStatus::Unknown => {
                Some((known.reason.clone()).unwrap_or_else(|| "not_checked".to_string()))
            }
            _ => None,
        };
        keys.push(ProviderKeyDto {
            company,
            label,
            endpoint_label: redacted_endpoint_label(&key.base_url),
            format: ProviderFormat::from_label(key.format.as_deref())
                .filter(|_| key.format.is_some())
                .unwrap_or(match key.mask.as_ref().map(|mask| mask.kind.as_str()) {
                    Some("anthropic-key") => ProviderFormat::Anthropic,
                    _ => ProviderFormat::Openai,
                })
                .as_str(),
            last4: key.mask.as_ref().and_then(|mask| mask.last4.clone()),
            enabled: key.enabled,
            editable: true,
            status: known.status.as_str(),
            reason,
            status_at_ms: since_ms,
            retry_at_ms: ms(known.retry_at),
            in_use: first == Some(key.id),
            key_expires_at_ms: key.expires_at_ms,
            models_read_at_ms: ms(known.models_read_at),
            models_partial: known.models_partial,
            link_position: key.position,
            id,
        });
    }
    let gone = models_gone(snapshot);
    let mut lost: Vec<&str> = (snapshot.rows.iter())
        .filter_map(|row| row.model_id.as_deref())
        .chain(snapshot.agents.iter().map(|(_, model)| model.as_str()))
        .filter(|model| gone.contains(model))
        .collect();
    lost.sort_unstable();
    lost.dedup();
    for model in lost {
        let roles = snapshot.rows.iter();
        let roles = roles.filter(|row| row.model_id.as_deref() == Some(model));
        let agents = snapshot.agents.iter().filter(|(_, own)| own == model);
        attention.push(ProviderKeyAttentionDto::ModelGone {
            model_id: model.to_string(),
            label: model_label(model),
            roles: roles.map(|row| row.role.as_str()).collect(),
            agent_member_ids: agents.map(|(id, _)| id.to_string()).collect(),
        });
    }
    ProviderKeysResponse {
        schema: SCHEMA,
        relay_enabled: relay,
        changed_key_id: changed.map(|id| id.to_string()),
        keys,
        models,
        attention,
    }
}

// --- the worker's two doors ---------------------------------------------------------------------

fn audit_context(principal: &Principal) -> SealAuditContext {
    SealAuditContext {
        audit_workspace_id: principal.workspace_id,
        actor_member_id: principal.member_id,
        via_token_id: audit_via_token_id(principal),
    }
}

async fn seal(
    state: &AppState,
    principal: &Principal,
    purpose: ModelCredentialPurpose,
    payload: SealPayload,
    list: KeyListChange,
) -> Result<(), ApiError> {
    let sealer = require_model_vault_sealer(state)?;
    let request = ModelVaultSealRequest {
        installation_id: require_seal_installation_id(state)?.to_string(),
        list: Some(list),
        purpose,
        workspace_id: None,
        owner_member_id: None,
        audit: audit_context(principal),
        payload,
    };
    let sealed = sealer.seal(&request).await;
    sealed.map_err(|error| map_seal_client_error("provider_keys.seal", error))?;
    Ok(())
}

/// Write the first key.
async fn seal_first(
    state: &AppState,
    principal: &Principal,
    (id, base_url, format, key): (Uuid, String, ProviderFormat, &str),
    replaces: Option<&StoredProviderLink>,
    list: KeyListChange,
) -> Result<(), ApiError> {
    let payload = SealPayload::TeamPrimary {
        credential_row_id: id,
        provider: format.as_str().to_string(),
        allowed_destination: base_url,
        mode: ProviderMode::ExternalHermes.as_str().to_string(),
        plaintext: SealPlaintext::new(key),
        expected_updated_at_ms: replaces.map(|row| row.updated_at_ms),
    };
    seal(
        state,
        principal,
        ModelCredentialPurpose::InstanceTeamPrimary,
        payload,
        list,
    )
    .await
}

/// A backup as it is stored: the door keeps its key, its id and everything else.
fn as_it_is(row: &StoredChainEntry) -> TeamFallbackSealEntry {
    TeamFallbackSealEntry {
        position: row.position,
        credential_row_id: row.id,
        provider: row
            .provider_format
            .clone()
            .unwrap_or_else(|| ProviderFormat::Openai.as_str().to_string()),
        allowed_destination: row.base_url.clone(),
        mode: row.mode.clone(),
        enabled: row.enabled,
        plaintext: None,
    }
}

/// Write the backups, if they are still what `snapshot` saw.
async fn seal_backups(
    state: &AppState,
    principal: &Principal,
    snapshot: &Snapshot,
    entries: Vec<TeamFallbackSealEntry>,
    list: KeyListChange,
) -> Result<(), ApiError> {
    let revision = (snapshot.chain.iter().map(|row| row.updated_at_ms)).max();
    let payload = SealPayload::TeamFallbackChain {
        entries,
        expected_updated_at_ms: revision,
    };
    seal(
        state,
        principal,
        ModelCredentialPurpose::InstanceTeamFallback,
        payload,
        list,
    )
    .await
}

impl Snapshot {
    /// What this request saw, and the order it wants. The door looks at the first under its lock, and a list that somebody
    /// else changed meanwhile is a 409 with nothing written.
    fn to(&self, order: impl Iterator<Item = Uuid>) -> KeyListChange {
        KeyListChange {
            expected: self.keys.iter().map(|key| key.id).collect(),
            order: order.collect(),
        }
    }
}

fn stale_order() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "provider_key_order_stale",
        "그사이 키 목록이 바뀌었어요. 다시 읽어 주세요.",
    )
}

/// Have the worker look at the keys whose turn it is. What comes of it is in the tables; that it could not be done changes
/// nothing of what was written before.
async fn look(
    state: &AppState,
    workspace_id: Uuid,
    keys: Vec<(Uuid, i32)>,
    every: f64,
) -> Result<(), ApiError> {
    let (Some(door), Ok(installation_id)) = (
        state.model_vault_sealer.as_ref(),
        require_seal_installation_id(state),
    ) else {
        return Ok(());
    };
    let positions = with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let mut due = Vec::new();
            for (key, position) in keys {
                if claim_models(conn, key, every).await? {
                    due.push(position);
                }
            }
            Ok(due)
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_keys.claim", error))?;
    if positions.is_empty() {
        return Ok(());
    }
    let asked = door
        .probe(&ModelVaultProbeRequest {
            installation_id: installation_id.to_string(),
            workspace_id: None,
            positions,
            list: true,
        })
        .await;
    if let Err(error) = asked {
        tracing::warn!(%error, "the team keys could not be looked at");
    }
    Ok(())
}

/// Look at what was just written, and say how the list stands.
async fn changed(
    state: &AppState,
    principal: &Principal,
    id: Uuid,
    position: i32,
) -> Result<ProviderKeysResponse, ApiError> {
    look(state, principal.workspace_id, vec![(id, position)], 0.0).await?;
    let snapshot = read(state, principal.workspace_id).await?;
    Ok(response(state, &snapshot, Some(id)))
}

// --- the routes ---------------------------------------------------------------------------------

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderKeysResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let snapshot = read(&state, principal.workspace_id).await?;
    Ok(Json(response(&state, &snapshot, None)))
}

pub async fn add(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<AddProviderKeyRequest>,
) -> Result<Response, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = given_key(&request.key)?;
    let (base_url, format) = address_of(&state, &request)?;
    let snapshot = read(&state, principal.workspace_id).await?;
    let id = Uuid::new_v4();
    let position = if snapshot.link.is_none() {
        let list = snapshot.to(snapshot.keys.iter().map(|key| key.id).chain([id]));
        seal_first(&state, &principal, (id, base_url, format, key), None, list).await?;
        0
    } else {
        let free = (1..=MAX_CHAIN_ENTRIES as i32)
            .find(|at| snapshot.chain.iter().all(|row| row.position != *at));
        let Some(position) = free else {
            return Err(ApiError::coded(
                StatusCode::CONFLICT,
                "provider_keys_full",
                "키는 아홉 개까지 둘 수 있어요.",
            ));
        };
        let mut entries: Vec<_> = snapshot.chain.iter().map(as_it_is).collect();
        entries.push(TeamFallbackSealEntry {
            position,
            credential_row_id: id,
            provider: format.as_str().to_string(),
            allowed_destination: base_url,
            mode: ProviderMode::ExternalHermes.as_str().to_string(),
            enabled: true,
            plaintext: Some(SealPlaintext::new(key)),
        });
        let list = snapshot.to(snapshot.keys.iter().map(|key| key.id).chain([id]));
        seal_backups(&state, &principal, &snapshot, entries, list).await?;
        position
    };
    let said = changed(&state, &principal, id, position).await?;
    Ok((StatusCode::CREATED, Json(said)).into_response())
}

pub async fn replace(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(key): Path<String>,
    Json(request): Json<ReplaceProviderKeyRequest>,
) -> Result<Json<ProviderKeysResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let old = key_id(&key)?;
    let fresh = given_key(&request.key)?;
    let snapshot = read(&state, principal.workspace_id).await?;
    let id = Uuid::new_v4();
    let order = snapshot.keys.iter().map(|key| match key.id == old {
        true => id,
        false => key.id,
    });
    let list = snapshot.to(order);
    let position = if let Some(row) = snapshot
        .link
        .as_ref()
        .filter(|row| row.credential_id == old)
    {
        let key = snapshot.keys.iter().find(|key| key.id == old);
        let claude = key
            .and_then(|key| key.mask.as_ref())
            .is_some_and(|mask| mask.kind == "anthropic-key");
        let format = match row.provider_format.as_deref() {
            Some(label) => ProviderFormat::from_label(Some(label)),
            None if claude => Some(ProviderFormat::Anthropic),
            None => preset_at(&row.base_url).map(|known| known.format),
        };
        let format = format.unwrap_or(ProviderFormat::Openai);
        let sealed = (id, row.base_url.clone(), format, fresh);
        seal_first(&state, &principal, sealed, Some(row), list).await?;
        0
    } else {
        let row = snapshot.chain.iter().find(|row| row.id == old);
        let position = row.ok_or_else(not_found)?.position;
        let entries = snapshot.chain.iter().map(as_it_is).map(|mut entry| {
            if entry.position == position {
                entry.credential_row_id = id;
                entry.plaintext = Some(SealPlaintext::new(fresh));
            }
            entry
        });
        seal_backups(&state, &principal, &snapshot, entries.collect(), list).await?;
        position
    };
    Ok(Json(changed(&state, &principal, id, position).await?))
}

pub async fn remove(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(key): Path<String>,
) -> Result<Json<ProviderKeysResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let old = key_id(&key)?;
    let snapshot = read(&state, principal.workspace_id).await?;
    let rest = (snapshot.keys.iter().map(|key| key.id)).filter(|id| *id != old);
    let list = snapshot.to(rest);
    if snapshot
        .link
        .as_ref()
        .is_some_and(|row| row.credential_id == old)
    {
        let sealer = require_model_vault_sealer(&state)?;
        let revoked = sealer
            .revoke(&ModelVaultRevokeRequest {
                installation_id: require_seal_installation_id(&state)?.to_string(),
                list: Some(list),
                audit: audit_context(&principal),
                target: RevokeTarget::TeamPrimary,
            })
            .await;
        revoked.map_err(|error| map_seal_client_error("provider_keys.remove", error))?;
    } else {
        if !snapshot.chain.iter().any(|row| row.id == old) {
            return Err(not_found());
        }
        let rest = snapshot.chain.iter().filter(|row| row.id != old);
        let rest = rest.map(as_it_is).collect();
        seal_backups(&state, &principal, &snapshot, rest, list).await?;
    }
    let snapshot = read(&state, principal.workspace_id).await?;
    Ok(Json(response(&state, &snapshot, None)))
}

pub async fn set_order(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<OrderProviderKeysRequest>,
) -> Result<Json<ProviderKeysResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let ids = request.key_ids;
    let (workspace_id, member_id) = (principal.workspace_id, principal.member_id);
    let via_token = audit_via_token_id(&principal);
    let kept = with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            lock_list(conn).await?;
            if !is_the_list(&read_list(conn).await?, &ids) {
                return Ok(false);
            }
            write_order(conn, &ids).await?;
            let entry = AuditEntry::new(workspace_id, "provider.keys.order.updated")
                .by(member_id)
                .via_token(via_token)
                .with_schema("momo.provider.keys.order.v1", json!({ "key_ids": ids }));
            write_audit(conn, &entry).await?;
            Ok(true)
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_keys.order", error))?;
    if !kept {
        return Err(stale_order());
    }
    let snapshot = read(&state, principal.workspace_id).await?;
    Ok(Json(response(&state, &snapshot, None)))
}

pub async fn check(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<CheckProviderKeysRequest>,
) -> Result<Response, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let verdict = state.provider_probe.operators.check(
        &format!("provider_keys:operator:{}", principal.member_id),
        OPERATOR_PROBES_PER_WINDOW,
        OPERATOR_PROBE_WINDOW,
    );
    if !verdict.allowed {
        return Ok(too_many_requests(verdict.retry_after_seconds));
    }
    // By itself nothing is read while the switch is off (KR1); a person who asks is answered.
    if request.again || state.key_relay_enabled {
        let snapshot = read(&state, principal.workspace_id).await?;
        let keys = (snapshot.keys.iter().filter(|key| key.enabled))
            .map(|key| (key.id, key.position))
            .collect();
        let every = if request.again {
            0.0
        } else {
            MODELS_WHEN_LOOKED_AT_SECS
        };
        look(&state, principal.workspace_id, keys, every).await?;
    }
    let snapshot = read(&state, principal.workspace_id).await?;
    Ok(Json(response(&state, &snapshot, None)).into_response())
}
