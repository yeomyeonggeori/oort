//! Workspace shared-settings bag (#1800).
//!
//! ```text
//! GET|PATCH  /v1/workspaces/{ws}/settings          owner/admin
//! ```
//!
//! The bag is operator-only. Members who need one key get a derived projection
//! (`allowed-models`, and `WorkspaceDto.roleLabels` / `WorkspaceDto.defaultAppearance`
//! on `GET /v1/workspaces/{ws}`).
//! That identity GET still must not grow a `settings` field.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::is_active_agent_in_tx;
use momo_agent::team_ai_roles::TeamAiRoles;
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_settings::{
    merge_workspace_settings, read_workspace_settings, read_workspace_settings_for_update,
    write_workspace_settings, WorkspaceSettingsInvalid, TEAM_AI_LIMITS_SETTING,
    TEAM_AI_LIMIT_MONTHLY_USD, TEAM_AI_ROLES_SETTING,
};
use momo_workspace_actions::team_ai::TeamAiWorkspace;
use momo_workspace_actions::team_ai_hermes::operator_env_pin_resolves;
use momo_workspace_actions::team_ai_limits::{
    limits_status_in_tx, monthly_usd_availability_in_tx, DelegationProcessFacts, OperatorCaps,
    UsdAvailability,
};
use momo_workspace_actions::team_ai_roles::{
    changed_keys, memory_prerequisite_in_tx, record_notice_in_tx, roles_changed_audit,
    take_screen_notice,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, require_human, require_workspace_admin_read,
    require_workspace_admin_write, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

fn rejection(error: WorkspaceSettingsInvalid) -> ApiError {
    if error.is_payload_too_large() {
        ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, error.to_string())
    } else {
        let refusal = match error.code() {
            Some(code) => ApiError::coded(StatusCode::BAD_REQUEST, code, error.to_string()),
            None => ApiError::bad_request(error.to_string()),
        };
        // ADR-0241 D8 (#8175): 안 들어간 금칙어를 넣으려던 사람에게 돌려줘서, 칸에 남기고 까닭을 말할 수 있어요.
        match error.words() {
            Some(words) => refusal.with_words(words.clone()),
            None => refusal,
        }
    }
}

/// ADR-0241 D8 (#8175): 금칙어는 그 공간의 소유자와 관리자만 봐요. 설정의 나머지를 열 수 있는 설치 운영자의 세션에는 열쇠가
/// 없는 것과 같아요. 금칙어가 없으면 더 묻지 않아요.
async fn without_word_filter_for_outsiders(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    mut bag: Value,
) -> Result<Value, momo_db::DbError> {
    if bag
        .get(momo_settings::MESSAGE_WORD_FILTER_SETTING)
        .is_some()
        && !is_workspace_admin_in_tx(conn, workspace_id, member_id).await?
    {
        if let Value::Object(map) = &mut bag {
            map.remove(momo_settings::MESSAGE_WORD_FILTER_SETTING);
        }
    }
    Ok(bag)
}

async fn is_workspace_admin_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, momo_db::DbError> {
    let role = momo_auth::active_workspace_role(conn, workspace_id, member_id).await?;
    Ok(role.is_some_and(|role| role.is_admin()))
}

fn as_object(settings: Option<Value>) -> Value {
    match settings {
        Some(Value::Object(map)) => Value::Object(map),
        _ => json!({}),
    }
}

/// `?include=` on the settings GET and PATCH. The bag stays exactly what is stored unless the
/// caller asks for a computed addition by name — a workspace that never wrote a key still reads
/// `{}`, and no client that round-trips the bag meets a field it did not ask for.
#[derive(Debug, Default, serde::Deserialize)]
pub struct SettingsQuery {
    include: Option<String>,
}

/// The one computed addition: the team AI's limits as the settings screen reads them
/// (ADR-0201 증보 v3 B9-4, #4944).
const INCLUDE_LIMITS_STATUS: &str = "team_ai_limits_status";

fn wants_limits_status(query: &SettingsQuery) -> Result<bool, ApiError> {
    match query.include.as_deref() {
        None => Ok(false),
        Some(INCLUDE_LIMITS_STATUS) => Ok(true),
        Some(other) => Err(ApiError::bad_request(format!(
            "unknown include: {other} (the only one is {INCLUDE_LIMITS_STATUS})"
        ))),
    }
}

/// Add the computed `team_ai_limits_status` to a bag that is about to be returned. Computed in the
/// request's own transaction, from the ledger and the operator's ceilings; never stored, and not a
/// PATCH-able key.
async fn with_limits_status(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    caps: &OperatorCaps,
    process: &DelegationProcessFacts,
    mut bag: Value,
) -> Result<Value, momo_db::DbError> {
    let status = limits_status_in_tx(conn, workspace_id, caps, process).await?;
    if let Value::Object(map) = &mut bag {
        map.insert(INCLUDE_LIMITS_STATUS.to_string(), status);
    }
    Ok(bag)
}

/// ADR-0201 증보 v4 P8 (#5374): this process's half of the delegation door's facts for the status read —
/// G4's declarations as the api reads them and whether an `operator_env` pin resolves here (G5).
fn delegation_process_facts(state: &AppState) -> DelegationProcessFacts {
    DelegationProcessFacts {
        declarations: state.team_ai_hermes.clone(),
        env_pin_resolves: operator_env_pin_resolves(&state.settings.env_provider),
    }
}

/// ADR-0201 증보 v3 B9-2: a monthly dollar limit is a promise the server can only keep if it can
/// price what the helper spends. Refused (400, nothing written) while the helper's last request ran
/// on a model with no public price on file, or before it has answered anything — a token limit is
/// always available. The messages are for a developer; the screen words its own.
fn usd_limit_unavailable(availability: UsdAvailability) -> Option<ApiError> {
    let message = match availability {
        UsdAvailability::Available => return None,
        UsdAvailability::ModelUnpriced => {
            "the team AI's model has no public price on file, so a monthly dollar limit cannot be \
             measured; set a token limit instead"
        }
        UsdAvailability::NoUsageYet => {
            "the team AI has not answered anything yet, so the price of its model is not known; \
             set the monthly dollar limit after its first answer, or set a token limit now"
        }
    };
    Some(ApiError::coded(
        StatusCode::BAD_REQUEST,
        "team_ai_usd_limit_unavailable",
        message,
    ))
}

/// `GET /v1/workspaces/{ws}/settings`
pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<SettingsQuery>,
) -> Result<Json<Value>, ApiError> {
    require_human(&principal, "workspace settings require a human bearer")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    require_workspace_admin_read(&state, &principal, workspace_id).await?;
    let include_status = wants_limits_status(&query)?;
    let caps = state.team_ai_caps;
    let process = delegation_process_facts(&state);
    let member_id = principal.member_id;
    let outcome: DbRejectable<Value> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            match read_workspace_settings(conn, workspace_id).await? {
                Some(settings) => {
                    let bag = as_object(Some(settings));
                    let bag = without_word_filter_for_outsiders(conn, workspace_id, member_id, bag)
                        .await?;
                    if include_status {
                        Ok(Ok(with_limits_status(
                            conn,
                            workspace_id,
                            &caps,
                            &process,
                            bag,
                        )
                        .await?))
                    } else {
                        Ok(Ok(bag))
                    }
                }
                None => Ok(Err(ApiError::not_found("workspace not found"))),
            }
        })
    })
    .await;
    Ok(Json(settle_db("workspace.settings.get", outcome)?))
}

/// `PATCH /v1/workspaces/{ws}/settings`
pub async fn patch(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<crate::auth::FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<SettingsQuery>,
    Json(mut request): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_human(&principal, "workspace settings require a human bearer")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    require_workspace_admin_write(&state, &principal, workspace_id).await?;
    // ADR-0200 증보 8 L10 (#6067): the agent reaction switch moves only on a person's full app
    // session — never on a developer token, a narrow push token, or anything an agent holds.
    if request
        .get(momo_settings::AGENT_REACTIONS_SETTING)
        .is_some()
        && full_person_session.is_none()
    {
        return Err(ApiError::forbidden(
            "agent_reactions can only be changed from a person's app session",
        ));
    }
    // ADR-0218 증보 13 §19 Y3 (#6069): the same rule for the switch over every agent's own expressions.
    if request
        .get(momo_settings::AGENT_SELF_EXPRESSIONS_SETTING)
        .is_some()
        && full_person_session.is_none()
    {
        return Err(ApiError::forbidden(
            "agent_self_expressions can only be changed from a person's app session",
        ));
    }
    // ADR-0231 D4 · D7, ADR-0229 D3 (#6648): the workspace-level "파일 묶음" switch moves only
    // from a workspace owner/admin's full person app session.
    if request
        .get(momo_settings::FILE_COLLECTIONS_SETTING)
        .is_some()
        && full_person_session.is_none()
    {
        return Err(ApiError::forbidden(
            "file_collections can only be changed from a person's app session",
        ));
    }
    // ADR-0229 R87 (#6760): the member-registration switch for external connections moves only
    // from a workspace owner/admin's full person app session, like the switches above.
    if request
        .get(momo_settings::MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING)
        .is_some()
        && full_person_session.is_none()
    {
        return Err(ApiError::forbidden(
            "member_personal_hosted_connections can only be changed from a person's app session",
        ));
    }
    // ADR-0241 D8 · D9 (#8175): 금칙어도 앱의 온전한 사람 세션에서만 고쳐요.
    if request
        .get(momo_settings::MESSAGE_WORD_FILTER_SETTING)
        .is_some()
        && full_person_session.is_none()
    {
        return Err(ApiError::forbidden(
            "message_word_filter can only be changed from a person's app session",
        ));
    }
    let include_status = wants_limits_status(&query)?;
    // ADR-0201 증보 v3 B3 (#5040): a screen may carry the consent record of the 「공급자로 가는
    // 내용」 line on the PATCH it already sends. It is a record, not a setting — so it is taken out
    // of the body HERE, before the bag logic below sees the body: it never reaches the allowlist,
    // is never stored or echoed, and is not a "key patched" in the settings audit row. Judged
    // before the transaction opens: a claim the server cannot make sense of is a 400 with nothing
    // touched. A body without it (an older client) is exactly what it always was.
    let notice = take_screen_notice(&mut request)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let caps = state.team_ai_caps;
    let process = delegation_process_facts(&state);
    let member_id = principal.member_id;
    let via = audit_via_token_id(&principal);
    let patch_keys: Vec<String> = request
        .as_object()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    let outcome: DbRejectable<Value> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            // ADR-0229 R87 (#7092): the member-registration switch is a workspace owner's or
            // admin's alone. An installation operator's `platform:read` session, which opens the
            // rest of this bag, does not move it (R87's operator cell is ×).
            if request
                .get(momo_settings::MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING)
                .is_some()
                && !momo_auth::active_workspace_role(conn, workspace_id, member_id)
                    .await?
                    .is_some_and(|role| role.is_admin())
            {
                return Ok(Err(ApiError::forbidden(
                    "member_personal_hosted_connections is changed by a workspace owner or admin",
                )));
            }
            // ADR-0229 R134 (#8175): 금칙어도 같아요. 설치 운영자의 자격만으로는 못 정해요.
            if request
                .get(momo_settings::MESSAGE_WORD_FILTER_SETTING)
                .is_some()
                && !is_workspace_admin_in_tx(conn, workspace_id, member_id).await?
            {
                return Ok(Err(ApiError::forbidden(
                    "message_word_filter is changed by a workspace owner or admin",
                )));
            }
            let existing = match read_workspace_settings_for_update(conn, workspace_id).await? {
                Some(settings) => as_object(Some(settings)),
                None => return Ok(Err(ApiError::not_found("workspace not found"))),
            };
            let merged = match merge_workspace_settings(&existing, &request) {
                Ok(merged) => merged,
                Err(error) => return Ok(Err(rejection(error))),
            };
            // ADR-0201 증보 v3 B9-2 (#4944): a monthly dollar limit named by this patch needs a
            // price the server can measure by. Judged before anything is written.
            let names_usd_limit = request
                .get(TEAM_AI_LIMITS_SETTING)
                .and_then(Value::as_object)
                .and_then(|limits| limits.get(TEAM_AI_LIMIT_MONTHLY_USD))
                .is_some_and(|usd| !usd.is_null());
            if names_usd_limit {
                let helper = TeamAiWorkspace::from_settings(&existing).member_id;
                let availability =
                    monthly_usd_availability_in_tx(conn, workspace_id, helper).await?;
                if let Some(refusal) = usd_limit_unavailable(availability) {
                    return Ok(Err(refusal));
                }
            }
            // ADR-0201 증보 v3 B3: the helper's role switches. Turning `memory` on while team
            // memory is switched off is a 409 — judged on the *effective* change, so a screen
            // that sends all six fields on every save is not stopped by one it did not change.
            let roles_before = TeamAiRoles::from_settings(&existing);
            let roles_after = TeamAiRoles::from_settings(&merged);
            let roles_touched = request.get(TEAM_AI_ROLES_SETTING).is_some();
            if roles_touched
                && !memory_prerequisite_in_tx(conn, member_id, &roles_before, &roles_after).await?
            {
                return Ok(Err(ApiError::coded(
                    StatusCode::CONFLICT,
                    "team_memory_off",
                    "team memory is switched off; turn it on before turning the memory role on",
                )));
            }
            if let Some(Value::String(raw_id)) = request.get("welcome_agent_member_id") {
                let parsed = match Uuid::parse_str(raw_id) {
                    Ok(id) => id,
                    Err(_) => {
                        return Ok(Err(ApiError::bad_request(
                            "welcome_agent_member_id must be a uuid",
                        )))
                    }
                };
                if !is_active_agent_in_tx(conn, workspace_id, parsed).await? {
                    return Ok(Err(ApiError::bad_request(
                        "welcome_agent_member_id is not an active agent",
                    )));
                }
            }
            let Some(mut stored) = write_workspace_settings(conn, workspace_id, &merged).await?
            else {
                return Ok(Err(ApiError::not_found("workspace not found")));
            };
            // What was just written is audited NOW, before anything below can answer with a
            // refusal: a handled refusal COMMITS (the provisioning block says so), so an audit
            // that waited for the success path would be missing from exactly the commits that
            // need one. Every commit this handler can make carries these rows.
            //
            // The switches that actually moved, by name (never a value): one row per write.
            if roles_touched {
                let moved = changed_keys(&roles_before, &roles_after);
                if !moved.is_empty() {
                    write_audit(
                        conn,
                        &roles_changed_audit(workspace_id, member_id, via, &moved, None),
                    )
                    .await?;
                }
            }
            // The consent record rides in the same transaction and is written HERE for the same
            // reason as the rows above: a refusal below COMMITS, and the admin did read the line.
            // It sits after the write, so a PATCH that was refused before writing (400, 409
            // `team_memory_off`, 404) leaves no record of a switch that did not move. Nothing
            // gates on it: an older client sends none, and every bundle is on from the start.
            if let Some(claim) = &notice {
                record_notice_in_tx(conn, workspace_id, member_id, via, claim).await?;
            }
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "workspace_setting.updated")
                    .by(member_id)
                    .via_token(via)
                    .with_schema(
                        "momo.workspace_setting.updated.v1",
                        json!({ "keys": patch_keys }),
                    ),
            )
            .await?;
            // ADR-0201 D8: the switch also provisions (or pauses) the team AI member.
            // Same transaction: a switch that says "on" with no member behind it
            // cannot commit.
            if let Some(switch) = request.get("team_ai_fast_path") {
                // `null` deletes the key, which means off; only `true` provisions.
                if switch.as_bool() == Some(true) {
                    match momo_workspace_actions::team_ai::enable_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                    )
                    .await
                    {
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(error = %error, "team ai could not be enabled");
                            // A handled refusal COMMITS; take the switch back out so
                            // "on" never stands without a member behind it.
                            momo_workspace_actions::team_ai::disable_in_tx(
                                conn,
                                workspace_id,
                                member_id,
                            )
                            .await?;
                            return Ok(Err(ApiError::coded(
                                axum::http::StatusCode::CONFLICT,
                                "team_ai_unavailable",
                                "the 'oort-helper' handle is taken; rename that agent first",
                            )));
                        }
                    }
                } else {
                    momo_workspace_actions::team_ai::disable_in_tx(conn, workspace_id, member_id)
                        .await?;
                }
                stored = read_workspace_settings(conn, workspace_id)
                    .await?
                    .unwrap_or(stored);
            }
            let bag = as_object(Some(stored));
            let bag = without_word_filter_for_outsiders(conn, workspace_id, member_id, bag).await?;
            if include_status {
                Ok(Ok(with_limits_status(
                    conn,
                    workspace_id,
                    &caps,
                    &process,
                    bag,
                )
                .await?))
            } else {
                Ok(Ok(bag))
            }
        })
    })
    .await;
    Ok(Json(settle_db("workspace.settings.patch", outcome)?))
}
