//! 「기본 AI」 운영자 행 (#3009, ADR-0147 증보 2026-09-28 · ADR-0190 증보
//! 2026-09-28).
//!
//! ```text
//! GET /v1/provider/default-ai     PUT /v1/provider/default-ai
//! ```
//!
//! The team rows of the 「기본 AI」 table: which **team link** (cascade
//! position) and which **model id** a team agent's answer and the channel
//! summary / welcome opener default to. The guardrail row is reported as `off`
//! and cannot be changed until the decision-model ADR is Accepted (AI 계정 Q6).
//!
//! ## Rules this module holds
//!
//! 1. **Operator only, both verbs.** The same MOMO-583 gate as
//!    `/v1/provider/link` (`require_instance_operator`), because the web table's
//!    "운영자 설정" verdict is exactly that route's 200/403: a member who is
//!    shown no values is also served none.
//! 2. **No secret on the wire or in the row.** A row is a position, the
//!    redacted endpoint label that position had, and a sanitized model id. The
//!    bearer is never read here, so this surface does not need the master key.
//! 3. **A team row never names a personal credential.** `source` must be
//!    `team_link`; anything else is a 400 here and a CHECK violation in the
//!    table (brief §4.5 invariant 2).
//! 4. **Rows are patches.** `PUT` changes only the rows its body names, so two
//!    operators editing different rows do not overwrite each other (the race
//!    #3012 removes from notification rules is not reintroduced here).
//! 5. **What is not picked is still answered** (#8097). A role without a row
//!    carries what the worker runs it on instead, marked `isDefault`: `summary`
//!    the `team_agent` row, and either of them the head link while no row is
//!    stored. `null` is left for "nothing": no team key that can be used.
//! 6. **Such a row names the model that goes out**, where a company we know
//!    answers at the link: the worker's own order, by its own function
//!    ([`momo_workspace_actions::model_name`]). A `modelId` of `null` is left for
//!    a gateway, which goes by its key. A picked row says what was picked.
//!
//! The agent-worker reads these rows on every turn (#3041). The precedence it
//! applies is the agent's own model > `team_agent.modelId` > `AGENT_MODEL`,
//! or a known company's default where that is only a placeholder
//! (brief §4.2: the team row is a default, never an override of an agent's own
//! model); `summary` is the row of the channel summaries and the welcome opener,
//! and the `team_agent` row stands in for it until it is picked
//! (`momo_settings::answering_row`). A row whose position no longer shows the
//! label it was chosen on refuses the turn instead of answering on another
//! provider — the same `linkResolved: false` this surface reports.

use std::collections::HashMap;

use axum::extract::State;
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::is_placeholder_model_name;
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{with_provider_link_admin_tx, DbError, PgConnection};
use momo_settings::key_relay::{first_asked, read_key_states, KeyState};
use momo_settings::{
    answering_row, delete_default_ai, read_chain_metadata, read_default_ai, read_link_mask,
    read_link_metadata, redacted_endpoint_label, sanitized_model_id, team_key_opens_from_mask,
    upsert_default_ai, DefaultAiRole, ProviderConfig, StoredChainEntry, StoredDefaultAi,
    StoredKeyMask, StoredProviderLink, GUARDRAIL_OFF, MAX_MODEL_ID_BYTES, TEAM_LINK_SOURCE,
};

use momo_workspace_actions::model_name::{is_unknown_there, model_to_send};
use uuid::Uuid;

use crate::dto::{
    OptionalPatch, ProviderDefaultAiGuardrailDto, ProviderDefaultAiResponse,
    ProviderDefaultAiRowDto, ProviderDefaultAiRowInput, PutProviderDefaultAiRequest,
};
use crate::error::ApiError;
use crate::routes::shared::{audit_via_token_id, require_instance_operator};
use crate::AppState;

const SCHEMA: &str = "momo.provider.default_ai.v0";
const AUDIT_SCHEMA: &str = "momo.provider_default_ai.audit.v0";

/// A validated row change.
#[derive(Debug, Clone, PartialEq, Eq)]
enum RowChange {
    Keep,
    Clear,
    Set {
        position: i32,
        model_id: Option<String>,
    },
}

/// Validate one row of the body. Pure, so the refusals are unit-tested.
fn validated_row(
    field: &str,
    patch: &OptionalPatch<ProviderDefaultAiRowInput>,
) -> Result<RowChange, ApiError> {
    let input = match patch {
        OptionalPatch::Absent => return Ok(RowChange::Keep),
        OptionalPatch::Set(None) => return Ok(RowChange::Clear),
        OptionalPatch::Set(Some(input)) => input,
    };
    if input.source != TEAM_LINK_SOURCE {
        return Err(ApiError::bad_request(format!(
            "{field}.source must be {TEAM_LINK_SOURCE}: a team row runs on the team's API key \
             and never on a personal subscription (ADR-0190 증보 2026-09-28)"
        )));
    }
    if input.link_position < 0 {
        return Err(ApiError::bad_request(format!(
            "{field}.linkPosition must be >= 0"
        )));
    }
    let model_id = match input.model_id.as_deref() {
        None => None,
        Some(raw) => Some(sanitized_model_id(raw).ok_or_else(|| {
            ApiError::bad_request(format!(
                "{field}.modelId must be 1-{MAX_MODEL_ID_BYTES} characters of \
                 [A-Za-z0-9._:/@+-] starting with a letter or digit"
            ))
        })?),
    };
    Ok(RowChange::Set {
        position: input.link_position,
        model_id,
    })
}

/// The guardrail patch: only `off`, and only as a no-op, until the decision
/// model ADR is Accepted.
fn validated_guardrail(request: &PutProviderDefaultAiRequest) -> Result<(), ApiError> {
    match request.guardrail.as_ref() {
        None => Ok(()),
        Some(input) if input.mode == GUARDRAIL_OFF => Ok(()),
        Some(_) => Err(ApiError::bad_request(
            "guardrail.mode can only be off until the decision-model ADR is Accepted \
             (AI 계정 Q6)",
        )),
    }
}

/// Where each configured position points *now*. Position 0 is the stored link, or
/// the env tier when no link is stored. Never answered as it is: a URL is a place
/// people paste keys into.
fn current_address<'a>(
    env_base_url: &'a str,
    position: i32,
    link: Option<&'a StoredProviderLink>,
    chain: &'a [StoredChainEntry],
) -> Option<&'a str> {
    if position == 0 {
        let base_url = link.map_or(env_base_url, |row| row.base_url.as_str());
        return (!base_url.trim().is_empty()).then_some(base_url);
    }
    chain
        .iter()
        .find(|entry| entry.position == position)
        .map(|entry| entry.base_url.as_str())
}

/// The redacted endpoint label of [`current_address`].
fn current_label(
    env_base_url: &str,
    position: i32,
    link: Option<&StoredProviderLink>,
    chain: &[StoredChainEntry],
) -> Option<String> {
    current_address(env_base_url, position, link, chain).map(redacted_endpoint_label)
}

/// The model a role nobody picked for runs on at `base_url`: `stored`, the one of the row it follows — or the name
/// the worker sends in its place, where that is none the company there knows (#8097).
fn model_in_use(base_url: &str, stored: Option<&str>, agent_model: &str) -> Option<String> {
    let asked = stored.unwrap_or_default();
    if is_unknown_there(base_url, asked) {
        return sanitized_model_id(model_to_send(base_url, asked, agent_model));
    }
    stored.map(str::to_string)
}

/// What the answer is made from, read in one transaction.
struct Snapshot {
    rows: Vec<StoredDefaultAi>,
    link: Option<StoredProviderLink>,
    mask: Option<StoredKeyMask>,
    chain: Vec<StoredChainEntry>,
    /// Where the team's keys are one list (#8099): what is known of each, and the time. `None`: they are not.
    relay: Option<(HashMap<Uuid, KeyState>, DateTime<Utc>)>,
}

/// Where the team's keys are one list, no row names the key: the first that has the row's model is asked (ADR-0135 증보
/// 2027-01-02 KR7), and the place a row was picked at does not matter.
fn on_the_list(
    agent_model: &str,
    snapshot: &Snapshot,
    role: DefaultAiRole,
) -> Option<ProviderDefaultAiRowDto> {
    let (states, now) = snapshot.relay.as_ref()?;
    let row = answering_row(&snapshot.rows, role);
    let picked = row.and_then(|row| row.model_id.as_deref());
    let agent_model = match is_placeholder_model_name(agent_model) {
        true => "",
        false => agent_model,
    };
    let link = snapshot.link.as_ref();
    let first = first_asked(link, &snapshot.chain, states, *now, picked, agent_model);
    let (position, base_url, model) = first?;
    let own = row.filter(|row| row.role == role);
    Some(ProviderDefaultAiRowDto {
        source: TEAM_LINK_SOURCE,
        link_position: position,
        endpoint_label: redacted_endpoint_label(&base_url),
        link_resolved: true,
        model_id: match own {
            Some(row) => row.model_id.clone(),
            None => sanitized_model_id(&model),
        },
        is_default: own.is_none(),
        updated_by: own
            .and_then(|row| row.updated_by_member_id)
            .map(|id| id.to_string()),
        updated_at_ms: own.map(|row| row.updated_at_ms),
    })
}

/// What the tables say of the keys, where they are one list.
async fn read_relay(
    conn: &mut PgConnection,
    relay: bool,
) -> Result<Option<(HashMap<Uuid, KeyState>, DateTime<Utc>)>, DbError> {
    if !relay {
        return Ok(None);
    }
    let states = read_key_states(conn).await?;
    let now = momo_db::sqlx::query_scalar("SELECT now()")
        .fetch_one(conn)
        .await?;
    Ok(Some((states, now)))
}

/// What `role` runs on: the row that answers for it — its own or, for the
/// summary, the team agent's — or the head link while no row is stored. The same
/// order as the worker's (`AgentWorker::resolve_default_ai_role`).
fn answers_for(
    env: &ProviderConfig,
    agent_model: &str,
    snapshot: &Snapshot,
    role: DefaultAiRole,
) -> Option<ProviderDefaultAiRowDto> {
    if let Some(first) = on_the_list(agent_model, snapshot, role) {
        return Some(first);
    }
    let link = snapshot.link.as_ref();
    let Some(row) = answering_row(&snapshot.rows, role) else {
        return head_link(env, agent_model, link, snapshot.mask.as_ref());
    };
    // Where the row was picked, if its position still points there.
    let there = current_address(&env.base_url, row.link_position, link, &snapshot.chain)
        .filter(|address| redacted_endpoint_label(address) == row.link_endpoint_label);
    // The row it follows was picked by somebody, but not for this role.
    let picked = row.role == role;
    Some(ProviderDefaultAiRowDto {
        source: TEAM_LINK_SOURCE,
        link_position: row.link_position,
        endpoint_label: row.link_endpoint_label.clone(),
        link_resolved: there.is_some(),
        model_id: match there.filter(|_| !picked) {
            Some(address) => model_in_use(address, row.model_id.as_deref(), agent_model),
            None => row.model_id.clone(),
        },
        is_default: !picked,
        updated_by: row
            .updated_by_member_id
            .filter(|_| picked)
            .map(|id| id.to_string()),
        updated_at_ms: picked.then_some(row.updated_at_ms),
    })
}

/// The team key nobody had to pick: position 0 as it is now, on the server's own
/// model. `None` when that key cannot be used. One sealed before its state was
/// recorded is not known to be unusable, so it is still named.
fn head_link(
    env: &ProviderConfig,
    agent_model: &str,
    link: Option<&StoredProviderLink>,
    mask: Option<&StoredKeyMask>,
) -> Option<ProviderDefaultAiRowDto> {
    if team_key_opens_from_mask(link, mask, env) == Some(false) {
        return None;
    }
    let base_url = link
        .map(|row| row.base_url.as_str())
        .filter(|base_url| !base_url.trim().is_empty())
        .unwrap_or(&env.base_url);
    Some(ProviderDefaultAiRowDto {
        source: TEAM_LINK_SOURCE,
        link_position: 0,
        endpoint_label: redacted_endpoint_label(base_url),
        link_resolved: true,
        model_id: model_in_use(base_url, None, agent_model),
        is_default: true,
        updated_by: None,
        updated_at_ms: None,
    })
}

fn response(
    env: &ProviderConfig,
    agent_model: &str,
    snapshot: &Snapshot,
) -> ProviderDefaultAiResponse {
    ProviderDefaultAiResponse {
        schema: SCHEMA,
        team_agent: answers_for(env, agent_model, snapshot, DefaultAiRole::TeamAgent),
        summary: answers_for(env, agent_model, snapshot, DefaultAiRole::Summary),
        guardrail: ProviderDefaultAiGuardrailDto {
            mode: GUARDRAIL_OFF,
            available: false,
        },
    }
}

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderDefaultAiResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let relay = state.key_relay_enabled;
    let snapshot = with_provider_link_admin_tx(&state.pool, principal.workspace_id, move |conn| {
        Box::pin(async move {
            Ok(Snapshot {
                rows: read_default_ai(conn).await?,
                link: read_link_metadata(conn).await?,
                mask: read_link_mask(conn).await?,
                chain: read_chain_metadata(conn).await?,
                relay: read_relay(conn, relay).await?,
            })
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_default_ai.get", error))?;
    Ok(Json(response(
        &state.settings.env_provider,
        &state.agent_model,
        &snapshot,
    )))
}

pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<PutProviderDefaultAiRequest>,
) -> Result<Json<ProviderDefaultAiResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    validated_guardrail(&request)?;
    let changes = [
        (
            DefaultAiRole::TeamAgent,
            validated_row("teamAgent", &request.team_agent)?,
        ),
        (
            DefaultAiRole::Summary,
            validated_row("summary", &request.summary)?,
        ),
    ];

    let workspace_id = principal.workspace_id;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let env_base_url = state.settings.env_provider.base_url.clone();
    let relay = state.key_relay_enabled;

    // `Err(position)` = the body referenced a position that is not configured;
    // the transaction rolls back nothing because nothing was written yet.
    let outcome: Result<Snapshot, (String, i32)> =
        with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let link = read_link_metadata(conn).await?;
                let mask = read_link_mask(conn).await?;
                let chain = read_chain_metadata(conn).await?;
                // Resolve every referenced position before the first write.
                let mut writes = Vec::new();
                for (role, change) in changes {
                    match change {
                        RowChange::Keep => {}
                        RowChange::Clear => writes.push((role, None)),
                        RowChange::Set { position, model_id } => {
                            let label =
                                current_label(&env_base_url, position, link.as_ref(), &chain);
                            match label {
                                Some(label) => {
                                    writes.push((role, Some((position, label, model_id))))
                                }
                                None => {
                                    return Ok(Err((role.as_str().to_string(), position)));
                                }
                            }
                        }
                    }
                }
                for (role, write) in writes {
                    let audit = match write {
                        Some((position, label, model_id)) => {
                            upsert_default_ai(
                                conn,
                                role,
                                position,
                                &label,
                                model_id.as_deref(),
                                member_id,
                            )
                            .await?;
                            // Position, label and model id only — the same
                            // non-secret facts the row holds (ADR-0004).
                            serde_json::json!({
                                "role": role.as_str(),
                                "source": TEAM_LINK_SOURCE,
                                "link_position": position,
                                "endpoint_label": label,
                                "model_id": model_id,
                            })
                        }
                        None => {
                            if !delete_default_ai(conn, role).await? {
                                continue;
                            }
                            serde_json::json!({"role": role.as_str(), "cleared": true})
                        }
                    };
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "provider_default_ai.updated")
                            .by(member_id)
                            .via_token(via_token)
                            .with_schema(AUDIT_SCHEMA, audit),
                    )
                    .await?;
                }
                let rows = read_default_ai(conn).await?;
                Ok(Ok(Snapshot {
                    rows,
                    link,
                    mask,
                    chain,
                    relay: read_relay(conn, relay).await?,
                }))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_default_ai.put", error))?;

    match outcome {
        Ok(snapshot) => Ok(Json(response(
            &state.settings.env_provider,
            &state.agent_model,
            &snapshot,
        ))),
        Err((role, position)) => Err(ApiError::bad_request(format!(
            "{role}: linkPosition {position} is not a configured team link"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dto::ProviderDefaultAiGuardrailInput;
    use axum::http::StatusCode;

    fn row(source: &str, position: i32, model: Option<&str>) -> ProviderDefaultAiRowInput {
        ProviderDefaultAiRowInput {
            source: source.to_string(),
            link_position: position,
            model_id: model.map(str::to_string),
        }
    }

    /// The server half of the shared golden (#8097); the app half is
    /// `clients/web/src/features/settings/defaultAi.golden.test.ts`, which reads every answer as
    /// 「정해져 있음」. An app that is already installed (0.1.53) reads them with the same function.
    #[test]
    fn a_role_nobody_picked_for_answers_in_the_shape_the_apps_already_read() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../docs/api/provider-default-ai.golden.json"
        ))
        .expect("the golden is JSON");
        for (case, address, rows) in [
            ("nothingPicked", COMPANY, vec![]),
            ("nothingPickedOnAGateway", GATEWAY, vec![]),
            (
                "onlyTheTeamAgentPicked",
                COMPANY,
                vec![team_row(COMPANY, Some("gpt-5.4-codex"))],
            ),
        ] {
            let answer = serde_json::to_value(answered(address, "hermes-agent", rows));
            assert_eq!(answer.expect("serializes"), golden[case], "{case}");
        }
    }

    const COMPANY: &str = "https://api.openai.com/v1";
    const GATEWAY: &str = "https://gateway.example/v1";

    fn team_row(address: &str, model: Option<&str>) -> StoredDefaultAi {
        StoredDefaultAi {
            role: DefaultAiRole::TeamAgent,
            link_position: 0,
            link_endpoint_label: address.to_string(),
            model_id: model.map(str::to_string),
            updated_by_member_id: "0195f0a8-0000-7000-8000-000000008097".parse().ok(),
            updated_at_ms: 1_766_800_000_000,
        }
    }

    /// What is answered on a server whose env link is at `address` and that was told `agent_model`.
    fn answered(
        address: &str,
        agent_model: &str,
        rows: Vec<StoredDefaultAi>,
    ) -> ProviderDefaultAiResponse {
        let env = ProviderConfig {
            base_url: address.to_string(),
            bearer: "sk-fixture-0123456789".to_string(),
            ..ProviderConfig::default()
        };
        let snapshot = Snapshot {
            rows,
            link: None,
            mask: None,
            chain: vec![],
            relay: None,
        };
        response(&env, agent_model, &snapshot)
    }

    /// (teamAgent, summary): what each row says it runs on. A default says the name that goes out; what somebody
    /// picked is said back as it was picked, and a link that moved has nothing running on it to name.
    #[test]
    fn a_default_says_the_name_that_goes_out_and_a_pick_what_was_picked() {
        const MOVED: &str = "https://api.anthropic.com/v1";
        let ours = Some("gpt-6.2-sol");
        for (address, agent_model, rows, says) in [
            (COMPANY, "", vec![], (ours, ours)),
            (COMPANY, "hermes-agent", vec![], (ours, ours)),
            (
                COMPANY,
                "gpt-6-luna",
                vec![],
                (Some("gpt-6-luna"), Some("gpt-6-luna")),
            ),
            // the row the first setup leaves: the link, and no model
            (COMPANY, "", vec![team_row(COMPANY, None)], (None, ours)),
            (
                COMPANY,
                "",
                vec![team_row(COMPANY, Some("team-ai-default"))],
                (Some("team-ai-default"), ours),
            ),
            (COMPANY, "", vec![team_row(MOVED, None)], (None, None)),
            (GATEWAY, "", vec![], (None, None)),
            (GATEWAY, "qwen-next", vec![], (None, None)),
            (GATEWAY, "", vec![team_row(GATEWAY, None)], (None, None)),
        ] {
            let answer = answered(address, agent_model, rows.clone());
            let model = |row: Option<ProviderDefaultAiRowDto>| row.and_then(|row| row.model_id);
            let said = (model(answer.team_agent), model(answer.summary));
            assert_eq!(
                (said.0.as_deref(), said.1.as_deref()),
                says,
                "{address} {agent_model:?} {rows:?}"
            );
        }
    }

    #[test]
    fn absent_keeps_null_clears_object_sets() {
        assert_eq!(
            validated_row("teamAgent", &OptionalPatch::Absent).unwrap(),
            RowChange::Keep
        );
        assert_eq!(
            validated_row("teamAgent", &OptionalPatch::Set(None)).unwrap(),
            RowChange::Clear
        );
        assert_eq!(
            validated_row(
                "teamAgent",
                &OptionalPatch::Set(Some(row("team_link", 1, Some(" gpt-5.4-codex "))))
            )
            .unwrap(),
            RowChange::Set {
                position: 1,
                model_id: Some("gpt-5.4-codex".to_string())
            }
        );
    }

    #[test]
    fn a_team_row_refuses_every_personal_source() {
        for source in [
            "profile",
            "subscription",
            "personal",
            "claude-profile",
            "codex-profile",
            "TEAM_LINK",
            "",
        ] {
            let error = validated_row("teamAgent", &OptionalPatch::Set(Some(row(source, 0, None))))
                .expect_err(source);
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{source}");
            assert!(error.message.contains("team_link"), "{}", error.message);
        }
    }

    #[test]
    fn a_bad_model_id_or_position_is_a_400() {
        for model in ["gpt 5", "<b>", "sk-a\nb", &"m".repeat(65)] {
            let error = validated_row(
                "summary",
                &OptionalPatch::Set(Some(row("team_link", 0, Some(model)))),
            )
            .expect_err(model);
            assert_eq!(error.status, StatusCode::BAD_REQUEST);
        }
        let error = validated_row(
            "summary",
            &OptionalPatch::Set(Some(row("team_link", -1, None))),
        )
        .expect_err("negative");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn the_body_is_closed_so_no_path_or_token_rides_along() {
        for body in [
            serde_json::json!({"teamAgent": {"source": "team_link", "linkPosition": 0,
                                             "profileDir": "/Users/me/.oort/profiles/a"}}),
            serde_json::json!({"teamAgent": {"source": "team_link", "linkPosition": 0,
                                             "bearer": "sk-live"}}),
            serde_json::json!({"appCommand": {"source": "profile", "linkPosition": 0}}),
        ] {
            assert!(
                serde_json::from_value::<PutProviderDefaultAiRequest>(body.clone()).is_err(),
                "{body}"
            );
        }
        let parsed: PutProviderDefaultAiRequest = serde_json::from_value(
            serde_json::json!({"summary": null, "guardrail": {"mode": "off"}}),
        )
        .unwrap();
        assert!(matches!(parsed.team_agent, OptionalPatch::Absent));
        assert!(matches!(parsed.summary, OptionalPatch::Set(None)));
    }

    #[test]
    fn the_guardrail_only_accepts_off() {
        let with = |mode: &str| PutProviderDefaultAiRequest {
            team_agent: OptionalPatch::Absent,
            summary: OptionalPatch::Absent,
            guardrail: Some(ProviderDefaultAiGuardrailInput {
                mode: mode.to_string(),
            }),
        };
        assert!(validated_guardrail(&with("off")).is_ok());
        for mode in ["observe", "on", "OFF"] {
            assert_eq!(
                validated_guardrail(&with(mode)).unwrap_err().status,
                StatusCode::BAD_REQUEST
            );
        }
    }
}
