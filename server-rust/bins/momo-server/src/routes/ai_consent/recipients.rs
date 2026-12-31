//! 이 공간에서 쓸 수 있는 주소만 모아요. 이름은 요청자가 볼 수 있는 명부에서만 붙여요.

use std::collections::{BTreeMap, BTreeSet};

use momo_db::{sqlx, DbError, PgConnection};
use momo_messaging::members_visible_to_viewer_in_tx;
use momo_settings::{resolve_ai_recipient, same_origin, AiDestination, AiRecipient};
use serde::Serialize;
use sqlx::Row;
use uuid::Uuid;

use crate::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Agent {
    member_id: Uuid,
    name: String,
}

pub(super) type Targets = BTreeMap<String, (AiRecipient, Vec<Agent>)>;

fn add(targets: &mut Targets, recipient: Option<AiRecipient>, agent: Option<(Uuid, &str)>) {
    let Some(recipient) = recipient else { return };
    let (_, agents) = targets
        .entry(recipient.key.clone())
        .or_insert_with(|| (recipient, vec![]));
    if let Some((member_id, name)) = agent {
        if agents.last().is_none_or(|a| a.member_id != member_id) {
            agents.push(Agent {
                member_id,
                name: name.to_owned(),
            });
        }
    }
}

fn address(state: &AppState, url: &str) -> Option<AiRecipient> {
    let target = resolve_ai_recipient(AiDestination::Address(url))?;
    if target.key.ends_with(".invalid") {
        return None;
    }
    if target.key.starts_with("host:")
        && state
            .ai_consent
            .local_origins
            .iter()
            .any(|origin| same_origin(origin, url))
    {
        return resolve_ai_recipient(AiDestination::Local);
    }
    Some(target)
}

const AGENTS: &str = r#"
    SELECT a.member_id, m.display_name, pin.model_provider,
           a.uses_owner_key, l.base_url AS personal_url, a.subscription_harness,
           a.subscription_device_id, a.config->>'execution_mode' AS execution_mode,
           h.id AS connection_id, pin.kind AS pin, pin.link_position, pin.link_endpoint_label,
           (d.member_id IS NOT NULL OR w.settings->>'team_ai_agent_member_id' = a.member_id::text) IS TRUE AS cometto
      FROM agent a
      JOIN member m ON m.workspace_id=a.workspace_id AND m.id=a.member_id
      JOIN workspace w ON w.id=a.workspace_id
      JOIN workspace_membership wm ON wm.workspace_id=a.workspace_id AND wm.member_id=a.member_id
      LEFT JOIN agent_profile p ON p.workspace_id=a.workspace_id AND p.agent_member_id=a.member_id
      LEFT JOIN dedicated_cometto d ON d.workspace_id=a.workspace_id AND d.member_id=a.member_id
      LEFT JOIN hosted_agent_connection h ON h.workspace_id=a.workspace_id AND h.agent_member_id=a.member_id
           AND h.status='active' AND h.proved_at IS NOT NULL
      LEFT JOIN agent_provider_pin pin ON pin.workspace_id=a.workspace_id AND pin.agent_member_id=a.member_id
      LEFT JOIN member o ON o.workspace_id=a.workspace_id AND o.id=a.owner_human_id
           AND o.kind='human' AND o.status='active' AND o.deleted_at IS NULL
      LEFT JOIN personal_provider_link l ON l.workspace_id=a.workspace_id AND l.owner_member_id=o.id
           AND a.uses_owner_key AND l.revoked_at IS NULL
     WHERE a.workspace_id=$1 AND m.kind='agent' AND m.status='active' AND m.deleted_at IS NULL
       AND a.personal_disabled_at IS NULL AND a.subscription_retired_at IS NULL AND d.retired_at IS NULL
       AND NOT coalesce(p.paused,false) AND NOT coalesce(p.paused_by_admin,false)
       AND NOT EXISTS (SELECT FROM team_agent_lifecycle t
                        WHERE t.workspace_id=a.workspace_id AND t.agent_member_id=a.member_id AND t.archived_at IS NOT NULL)
     ORDER BY a.member_id, h.id
"#;

pub(super) async fn load(
    conn: &mut PgConnection,
    state: &AppState,
    ws: Uuid,
    me: Uuid,
) -> Result<(Targets, BTreeSet<Option<i32>>), DbError> {
    let mut targets = Targets::new();
    let mut unavailable = BTreeSet::new();
    let provider = &state.settings.env_provider;
    let env = provider
        .key_configured()
        .then_some(provider.base_url.as_str());
    let server: BTreeMap<i32, Option<String>> =
        sqlx::query_as("SELECT slot, origin FROM momo_vault_private.ai_consent_origins()")
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .collect();
    // 없는 줄과 주소를 읽을 수 없는 줄은 달라요. 고정한 설치 키는 환경 변수로 바꾸지 않아요.
    let slot_address =
        |unavailable: &mut BTreeSet<Option<i32>>, slot: Option<i32>, url: Option<&str>| {
            let recipient = url.and_then(|url| address(state, url));
            if recipient.is_none() {
                unavailable.insert(slot);
            }
            recipient
        };
    let keys: Vec<(i32, String, bool, bool, bool)> = sqlx::query_as(
        "SELECT position, base_url, enabled AND revoked_at IS NULL, use_team_agent_reply, use_automated_work
           FROM workspace_provider_link WHERE workspace_id=$1 ORDER BY position",
    )
    .bind(ws).fetch_all(&mut *conn).await?;
    let mut replies = vec![];
    let mut summaries = vec![];
    if keys.is_empty() {
        let fallback = env.filter(|_| !server.contains_key(&0));
        if server.contains_key(&0) || fallback.is_some() {
            for (&slot, origin) in &server {
                replies.extend(slot_address(
                    &mut unavailable,
                    Some(slot),
                    origin.as_deref(),
                ));
            }
            if let Some(url) = fallback {
                replies.extend(slot_address(&mut unavailable, None, Some(url)));
            }
        }
        if let Some(url) = crate::routes::memory::unasked_work_address_in_tx(
            conn,
            ws,
            me,
            fallback.map(str::to_owned),
        )
        .await?
        {
            let source = server
                .values()
                .filter_map(Option::as_deref)
                .chain(fallback)
                .find(|s| same_origin(&url, s));
            summaries.extend(source.and_then(|url| address(state, url)));
        }
    } else {
        for (pos, url, enabled, reply, summary) in &keys {
            if *enabled && (*reply || *summary) {
                let recipient = slot_address(&mut unavailable, Some(*pos), Some(url));
                if *reply {
                    replies.extend(recipient.clone());
                }
                if *summary {
                    summaries.extend(recipient);
                }
            }
        }
    }
    for summary in &summaries {
        add(&mut targets, Some(summary.clone()), None);
    }

    let rows = sqlx::query(AGENTS).bind(ws).fetch_all(&mut *conn).await?;
    let ids = rows
        .iter()
        .map(|row| row.try_get("member_id"))
        .collect::<Result<Vec<Uuid>, _>>()?;
    let visible = members_visible_to_viewer_in_tx(conn, ws, me, &ids).await?;
    for (row, id) in rows.iter().zip(ids) {
        let name: &str = row.try_get("display_name")?;
        let agent = visible.contains(&id).then_some((id, name));
        let hosted = row.try_get::<Option<&str>, _>("execution_mode")? == Some("hosted_dial_in");
        let connection: Option<Uuid> = row.try_get("connection_id")?;
        if hosted || connection.is_some() {
            if let Some(connection) =
                connection.filter(|_| state.agent_port.config.hosted_delivery_enabled)
            {
                add(
                    &mut targets,
                    resolve_ai_recipient(AiDestination::Connection(connection)),
                    agent,
                );
            }
        } else if row
            .try_get::<Option<&str>, _>("subscription_harness")?
            .is_some()
        {
            // 기기에서 실행해도 외부로 갈 수 있어요. 실제 주소가 없으면 별칭과 기기별로 나눠요.
            let device: Option<&str> = row.try_get("subscription_device_id")?;
            let connection = device.map_or(id, |d| Uuid::new_v5(&id, d.as_bytes()));
            add(
                &mut targets,
                resolve_ai_recipient(AiDestination::Connection(connection)),
                agent,
            );
        } else if row.try_get::<bool, _>("uses_owner_key")? {
            if let Some(personal) = row.try_get::<Option<&str>, _>("personal_url")? {
                add(
                    &mut targets,
                    slot_address(&mut unavailable, None, Some(personal)),
                    agent,
                );
            }
        } else if let Some(pin) = row.try_get::<Option<&str>, _>("pin")? {
            if pin == "operator_env" {
                let model_provider = row.try_get("model_provider")?;
                if let Some(address) = env {
                    let target = resolve_ai_recipient(AiDestination::OperatorEnv {
                        address,
                        model_provider,
                    });
                    if target.is_none() {
                        unavailable.insert(None);
                    }
                    add(&mut targets, target, agent);
                }
            } else if let Some(pos) = row.try_get::<Option<i32>, _>("link_position")? {
                let label: Option<&str> = row.try_get("link_endpoint_label")?;
                if let Some(origin) = server.get(&pos) {
                    let target = slot_address(&mut unavailable, Some(pos), origin.as_deref());
                    if origin
                        .as_deref()
                        .zip(label)
                        .is_some_and(|(url, l)| same_origin(l, url))
                    {
                        add(&mut targets, target, agent);
                    }
                }
            }
        } else {
            for recipient in &replies {
                add(&mut targets, Some(recipient.clone()), agent);
            }
            if row.try_get::<bool, _>("cometto")? {
                for recipient in &summaries {
                    add(&mut targets, Some(recipient.clone()), agent);
                }
            }
        }
    }
    Ok((targets, unavailable))
}
