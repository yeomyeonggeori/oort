//! 이 공간에서 쓸 수 있는 주소만 모아요. 이름은 요청자가 볼 수 있는 명부에서만 붙여요.

use std::collections::{BTreeMap, BTreeSet};

use momo_db::{sqlx, DbError, PgConnection};
use momo_messaging::members_visible_to_viewer_in_tx;
use momo_settings::{key_relay, resolve_ai_recipient, same_origin, AiDestination, AiRecipient};
use serde::Serialize;
use sqlx::{postgres::PgRow, Row};
use uuid::Uuid;

use super::Config;

/// 누구를 위해 받는 곳을 모으나요.
pub(super) enum Audience<'a> {
    /// 내 설정이에요. 이름은 내 명부에서 볼 수 있는 에이전트만 붙여요.
    Me,
    /// 이미 고른 에이전트예요. 보내기와 명부에서 써요.
    Calls(&'a [Uuid]),
    /// 참여하기 전이에요. 에이전트 이름을 붙이지 않아요.
    Preview,
}

#[derive(Default)]
pub(super) struct Loaded {
    pub(super) targets: Targets,
    pub(super) unavailable: BTreeSet<Option<i32>>,
    /// 살펴본 에이전트예요. 멈추거나 끊긴 에이전트는 없어요.
    pub(super) seen: BTreeSet<Uuid>,
    /// 글을 보낼 주소 가운데 읽지 못한 곳이 있는 에이전트예요. 어디로 가는지 다 알 수 없어요.
    pub(super) unreadable: BTreeSet<Uuid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Agent {
    pub(super) member_id: Uuid,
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

fn address(state: &Config, url: &str) -> Option<AiRecipient> {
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
       AND ($2::uuid[] IS NULL OR a.member_id = ANY($2))
     ORDER BY a.member_id, h.id
"#;

/// 이 에이전트의 글이 팀이나 설치의 키로 가나요. 바깥 연결 · 기기 · 개인 키 · 고정한 키는 저마다 주소가 있어요.
fn uses_team_keys(row: &PgRow) -> Result<bool, DbError> {
    let own_way = row.try_get::<Option<&str>, _>("execution_mode")? == Some("hosted_dial_in")
        || row.try_get::<Option<Uuid>, _>("connection_id")?.is_some()
        || row
            .try_get::<Option<&str>, _>("subscription_harness")?
            .is_some()
        || row.try_get::<bool, _>("uses_owner_key")?
        || row.try_get::<Option<&str>, _>("pin")?.is_some();
    Ok(!own_way)
}

/// 팀이나 설치의 키로 답하고 요약하는 곳이에요. 답하는 주소와 요약하는 주소를 읽지 못한 것은 따로 세요.
/// 코메토만 요약하는 곳에도 글을 보내요.
#[derive(Default)]
struct Team {
    replies: Vec<AiRecipient>,
    reply_unread: bool,
    summaries: Vec<AiRecipient>,
    summary_unread: bool,
}

/// 설치에 둔 키의 자리와 주소예요. 주소를 읽을 수 없으면 자리만 있어요.
async fn installed(
    conn: &mut PgConnection,
    me: Uuid,
) -> Result<BTreeMap<i32, Option<String>>, DbError> {
    let server = as_requester(
        conn,
        me,
        "SELECT slot, origin FROM momo_vault_private.ai_consent_origins()",
    );
    let server: Vec<(i32, Option<String>)> = server.await?;
    Ok(server.into_iter().collect())
}

/// 이어 쓰는 키 가운데 먼저 묻는 곳이에요(ADR-0135 증보 2027-01-02 KR7). 고른 모델이 그 회사의 것인지도 함께 답해요.
/// 구독 로그인이 첫 자리면 이어 쓰지 않아요.
pub(crate) async fn first_key_in_tx(
    conn: &mut PgConnection,
    me: Uuid,
    picked: Option<&str>,
) -> Result<Option<(String, bool)>, DbError> {
    let keys: Vec<(i32, String, Option<i32>)> = as_requester(
        conn,
        me,
        "SELECT slot, origin, sort_order FROM momo_vault_private.provider_key_order()",
    )
    .await?;
    if keys
        .iter()
        .any(|(slot, origin, _)| *slot == 0 && same_origin("https://chatgpt.com", origin))
    {
        return Ok(None);
    }
    let keys = key_relay::in_order(keys, |(slot, _, order)| (*order, *slot));
    let facts: Vec<_> = keys
        .iter()
        .map(|(_, origin, _)| key_relay::KeyFacts {
            base_url: origin.clone(),
            models: Vec::new(),
            models_partial: true,
        })
        .collect();
    let plan = key_relay::plan(&facts, picked, false, None, "");
    Ok(plan.into_iter().next().map(|(at, model)| {
        let has_it = picked == Some(model.as_str());
        (keys[at].1.clone(), has_it)
    }))
}

async fn as_requester<T>(
    conn: &mut PgConnection,
    me: Uuid,
    read: &'static str,
) -> Result<Vec<T>, DbError>
where
    T: for<'r> sqlx::FromRow<'r, PgRow> + Send + Unpin,
{
    // 예약 게시와 초대 미리 보기에는 로그인 세션이 없어요. 설치 주소를 읽는 동안만
    // 서버가 확인한 글쓴이나 초대 발급자를 묶고, 답을 읽기 전에 원래대로 돌려요.
    let held: String =
        sqlx::query_scalar("SELECT coalesce(current_setting('app.requester_member_id', true), '')")
            .fetch_one(&mut *conn)
            .await?;
    if held.is_empty() {
        super::bind_requester(conn, &me.to_string()).await?;
    }
    let server = sqlx::query_as(read).fetch_all(&mut *conn).await?;
    if held.is_empty() {
        super::bind_requester(conn, "").await?;
    }
    Ok(server)
}

pub(crate) async fn load(
    conn: &mut PgConnection,
    state: &Config,
    ws: Uuid,
    me: Uuid,
    audience: Audience<'_>,
) -> Result<Loaded, DbError> {
    let mut targets = Targets::new();
    let mut unavailable = BTreeSet::new();
    let env = state.env_address.as_deref();
    let selected = match audience {
        Audience::Calls(ids) => Some(ids),
        _ => None,
    };
    let rows = sqlx::query(AGENTS)
        .bind(ws)
        .bind(selected)
        .fetch_all(&mut *conn)
        .await?;
    // 부른 에이전트가 쓰는 곳만 읽어요. 내 설정과 참여 전에는 이 공간에서 보낼 수 있는 곳을 모두 읽어요.
    let everything = selected.is_none();
    let (mut wants_team, mut wants_summary, mut wants_slot) = (everything, everything, false);
    for row in &rows {
        if uses_team_keys(row)? {
            wants_team = true;
            wants_summary |= row.try_get::<bool, _>("cometto")?;
        }
        wants_slot |= row.try_get::<Option<i32>, _>("link_position")?.is_some();
    }
    let keys: Vec<(i32, String, bool, bool, bool)> = if wants_team {
        sqlx::query_as(
            "SELECT position, base_url, enabled AND revoked_at IS NULL, use_team_agent_reply, use_automated_work
               FROM workspace_provider_link WHERE workspace_id=$1 ORDER BY position",
        )
        .bind(ws).fetch_all(&mut *conn).await?
    } else {
        vec![]
    };
    let server = if wants_slot || (wants_team && keys.is_empty()) {
        installed(conn, me).await?
    } else {
        BTreeMap::new()
    };
    // 없는 줄과 주소를 읽을 수 없는 줄은 달라요. 고정한 설치 키는 환경 변수로 바꾸지 않아요.
    let slot_address =
        |unavailable: &mut BTreeSet<Option<i32>>, slot: Option<i32>, url: Option<&str>| {
            let recipient = url.and_then(|url| address(state, url));
            if recipient.is_none() {
                unavailable.insert(slot);
            }
            recipient
        };
    let mut team = wants_team.then(Team::default);
    if let Some(team) = &mut team {
        let mut reply = |recipient: Option<AiRecipient>| {
            team.reply_unread |= recipient.is_none();
            team.replies.extend(recipient);
        };
        let mut summarize = |recipient: Option<AiRecipient>| {
            team.summary_unread |= recipient.is_none();
            team.summaries.extend(recipient);
        };
        if keys.is_empty() {
            // 이어 쓰면 첫 자리가 비어도 남은 키가 답해요. 그동안 환경 변수의 키는 쓰지 않아요(ADR-0135 증보 2027-01-02 KR7).
            let listed = state.key_relay && !server.is_empty();
            let fallback = env.filter(|_| !server.contains_key(&0) && !listed);
            if server.contains_key(&0) || listed || fallback.is_some() {
                for (&slot, origin) in &server {
                    reply(slot_address(
                        &mut unavailable,
                        Some(slot),
                        origin.as_deref(),
                    ));
                }
                if let Some(url) = fallback {
                    reply(slot_address(&mut unavailable, None, Some(url)));
                }
            }
            if state.key_relay && wants_summary {
                // 앞의 키가 안 되면 다음 회사가 요약해요. 갈 수 있는 곳을 모두 말해요.
                for (&slot, origin) in &server {
                    summarize(slot_address(
                        &mut unavailable,
                        Some(slot),
                        origin.as_deref(),
                    ));
                }
            }
            let summary = if wants_summary {
                let links = crate::routes::memory::ServerLinks {
                    env: fallback.map(str::to_owned),
                    relay: state.key_relay,
                };
                crate::routes::memory::unasked_work_address_in_tx(conn, ws, me, links).await?
            } else {
                None
            };
            if let Some(url) = summary {
                let source = server
                    .values()
                    .filter_map(Option::as_deref)
                    .chain(fallback)
                    .find(|s| same_origin(&url, s));
                summarize(source.and_then(|url| address(state, url)));
            }
        } else {
            for (pos, url, enabled, replies, summarizes) in &keys {
                if *enabled && (*replies || *summarizes) {
                    let recipient = slot_address(&mut unavailable, Some(*pos), Some(url));
                    if *replies {
                        reply(recipient.clone());
                    }
                    if *summarizes {
                        summarize(recipient);
                    }
                }
            }
        }
        // 답할 키가 있는데 받는 곳을 하나도 모르면 허락 없이 지나가지 않아요.
        team.reply_unread |= state.key_relay && !server.is_empty() && team.replies.is_empty();
        if everything {
            for summary in &team.summaries {
                add(&mut targets, Some(summary.clone()), None);
            }
        }
    }

    let mut seen = BTreeSet::new();
    let mut unreadable = BTreeSet::new();
    let ids = rows
        .iter()
        .map(|row| row.try_get("member_id"))
        .collect::<Result<Vec<Uuid>, _>>()?;
    // 보내기에서는 이미 부른 대상만, 참여 전에는 회사만 골라요.
    let visible = match audience {
        Audience::Me => members_visible_to_viewer_in_tx(conn, ws, me, &ids).await?,
        Audience::Calls(_) => ids.iter().copied().collect(),
        Audience::Preview => Default::default(),
    };
    for (row, id) in rows.iter().zip(ids) {
        let name: &str = row.try_get("display_name")?;
        let agent = visible.contains(&id).then_some((id, name));
        seen.insert(id);
        let hosted = row.try_get::<Option<&str>, _>("execution_mode")? == Some("hosted_dial_in");
        let connection: Option<Uuid> = row.try_get("connection_id")?;
        if hosted || connection.is_some() {
            if let Some(connection) = connection.filter(|_| state.hosted) {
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
                let target = slot_address(&mut unavailable, None, Some(personal));
                if target.is_none() {
                    unreadable.insert(id);
                }
                add(&mut targets, target, agent);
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
                        unreadable.insert(id);
                    }
                    add(&mut targets, target, agent);
                }
            } else if let Some(pos) = row.try_get::<Option<i32>, _>("link_position")? {
                let label: Option<&str> = row.try_get("link_endpoint_label")?;
                if let Some(origin) = server.get(&pos) {
                    let target = slot_address(&mut unavailable, Some(pos), origin.as_deref());
                    if target.is_none() {
                        unreadable.insert(id);
                    }
                    if origin
                        .as_deref()
                        .zip(label)
                        .is_some_and(|(url, l)| same_origin(l, url))
                    {
                        add(&mut targets, target, agent);
                    }
                }
            }
        } else if let Some(team) = &team {
            let cometto = row.try_get::<bool, _>("cometto")?;
            if team.reply_unread || (cometto && team.summary_unread) {
                unreadable.insert(id);
            }
            for recipient in &team.replies {
                add(&mut targets, Some(recipient.clone()), agent);
            }
            if cometto {
                for recipient in &team.summaries {
                    add(&mut targets, Some(recipient.clone()), agent);
                }
            }
        }
    }
    Ok(Loaded {
        targets,
        unavailable,
        seen,
        unreadable,
    })
}
