//! ADR-0251 3·6절에 따라 내 답과 공간의 적용일을 따로 다뤄요.
mod recipients;
mod sending;
use recipients::Audience;
pub(crate) use sending::{Config, RosterTargets};

use std::collections::{BTreeMap, HashSet};

use axum::extract::{rejection::JsonRejection, Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, SecondsFormat, Utc};
use momo_auth::{active_workspace_role, active_workspace_role_for_update, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, DbError, PgConnection};
use momo_settings::AiRecipient;
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

use self::recipients::{Agent, Targets};
use super::shared::{agent_tenant_tx, require_human, settle_db, workspace_scope};
use crate::{auth::FullPersonSession, error::ApiError, AppState};

type Time = DateTime<Utc>;
const PERSON: &str = "이 공간에 참여한 사람의 앱에서만 할 수 있어요.";
const BODY: &str = "받는 곳과 답을 확인해 주세요.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Answers {
    surface: String,
    locale: String,
    choices: Vec<Choice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choice {
    key: String,
    notice_version: i32,
    allowed: bool,
    // 처음 답할 때에도 null을 꼭 보내요.
    #[serde(deserialize_with = "expected_at")]
    expected_at: Option<Time>,
}

fn expected_at<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Time>, D::Error> {
    Option::<String>::deserialize(d)?
        .map(|s| s.parse().map_err(serde::de::Error::custom))
        .transpose()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Schedule {
    on_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    mode: String,
    on_at: Option<String>,
    recipients: Vec<Recipient>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    disconnected: Vec<Recipient>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unavailable: Vec<Unavailable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    answered_count: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Unavailable {
    slot: Option<i32>,
    label: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recipient {
    key: String,
    company_unknown: bool,
    label: String,
    agents: Vec<Agent>,
    notice_version: Option<i32>,
    allowed: Option<bool>,
    decided_at: Option<String>,
}

fn stamp(time: Time) -> String {
    time.to_rfc3339_opts(SecondsFormat::Micros, true)
}

struct Decision {
    version: i32,
    allowed: bool,
    at: Time,
}

type Decisions = BTreeMap<String, Decision>;

type Notice = fn(&AiRecipient) -> Option<i32>;

fn item(
    recipient: AiRecipient,
    agents: Vec<Agent>,
    decision: Option<&Decision>,
    version: Notice,
) -> Recipient {
    let notice_version = version(&recipient);
    Recipient {
        company_unknown: recipient.key.starts_with("host:")
            || recipient.key.starts_with("connection:"),
        key: recipient.key,
        label: recipient.label,
        agents,
        notice_version,
        allowed: decision
            .filter(|d| Some(d.version) == notice_version)
            .map(|d| d.allowed),
        decided_at: decision.map(|d| stamp(d.at)),
    }
}

fn stale() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "ai_consent_stale",
        "받는 곳이나 답이 바뀌었어요. 다시 확인해 주세요.",
    )
}

impl Answers {
    fn validate(&self, targets: &Targets, old: &Decisions, notice: Notice) -> Result<(), ApiError> {
        let mut keys = HashSet::new();
        if !matches!(self.surface.as_str(), "settings" | "inbox" | "composer")
            || self.locale.trim().is_empty()
            || self.locale.chars().count() > 35
            || self.locale.contains('\0')
            || self.choices.is_empty()
            || self.choices.iter().any(|c| {
                c.key.is_empty()
                    || c.key.chars().count() > 323
                    || c.notice_version < 1
                    || !keys.insert(&c.key)
            })
        {
            return Err(ApiError::bad_request(BODY));
        }
        for c in &self.choices {
            let previous = old.get(&c.key);
            let version = match targets.get(&c.key) {
                Some((target, _)) => notice(target),
                None if !c.allowed && previous.is_some() => {
                    AiRecipient::from_key(&c.key).and_then(|r| notice(&r))
                }
                None => None,
            };
            if version != Some(c.notice_version) {
                return Err(stale());
            }
            let retry =
                previous.is_some_and(|d| d.version == c.notice_version && d.allowed == c.allowed);
            if !retry && c.expected_at != previous.map(|d| d.at) {
                return Err(stale());
            }
        }
        Ok(())
    }
}

async fn decisions(conn: &mut PgConnection, ws: Uuid, me: Uuid) -> Result<Decisions, DbError> {
    let rows: Vec<(String, i32, bool, Time)> = sqlx::query_as(
        "SELECT recipient_key, notice_version, allowed, decided_at FROM ai_consent
          WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(ws)
    .bind(me)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(k, version, allowed, at)| {
            (
                k,
                Decision {
                    version,
                    allowed,
                    at,
                },
            )
        })
        .collect())
}

// 멤버십 한 줄을 잠근 뒤 모든 답을 먼저 확인해요. 같은 답을 다시 보내도 마지막 시각은 유지해요.
async fn save(conn: &mut PgConnection, ws: Uuid, me: Uuid, input: &Answers) -> Result<(), DbError> {
    for choice in &input.choices {
        sqlx::query(
            "INSERT INTO ai_consent (workspace_id,member_id,recipient_key,allowed,notice_version,locale,surface)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (workspace_id,member_id,recipient_key) DO UPDATE SET
               allowed=excluded.allowed, notice_version=excluded.notice_version, locale=excluded.locale,
               surface=excluded.surface, decided_at=greatest(clock_timestamp(),ai_consent.decided_at + interval '1 microsecond')
             WHERE (ai_consent.allowed,ai_consent.notice_version) <> (excluded.allowed,excluded.notice_version)"
        ).bind(ws).bind(me).bind(&choice.key).bind(choice.allowed).bind(choice.notice_version)
         .bind(&input.locale).bind(&input.surface).execute(&mut *conn).await?;
    }
    Ok(())
}

/// 참여하기 전에 보여 줄 회사예요. 에이전트 이름과 주소는 없어요.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Company {
    key: String,
    label: String,
    notice_version: i32,
}

/// 회사 이름을 아는 곳만 골라요. 주소만 아는 곳은 참여한 뒤에 물어요.
pub(super) async fn companies_in_tx(
    conn: &mut PgConnection,
    config: &Config,
    ws: Uuid,
    reader: Uuid,
) -> Result<Vec<Company>, DbError> {
    if !config.enabled() || phase(conn, ws).await?.0 == "off" {
        return Ok(vec![]);
    }
    let loaded = recipients::load(conn, config, ws, reader, Audience::Preview).await?;
    Ok(loaded
        .targets
        .into_values()
        .filter(|(r, _)| r.key.starts_with("company:"))
        .filter_map(|(r, _)| {
            (config.ai_consent.notice_version)(&r).map(|notice_version| Company {
                key: r.key,
                label: r.label,
                notice_version,
            })
        })
        .collect())
}

/// 참여하며 고른 답을 **이 거래에서 새로 만든 멤버**에게만 저장해요(ADR-0251 3절). 그사이 받는 곳이나 판이
/// 달라진 선택은 빼고 나머지를 저장해요. 참여는 이 선택 때문에 실패하지 않아요.
pub(super) async fn save_join_in_tx(
    conn: &mut PgConnection,
    config: &Config,
    ws: Uuid,
    me: Uuid,
    input: crate::dto::JoinConsents,
) -> Result<(), DbError> {
    if input.locale.trim().is_empty()
        || input.locale.chars().count() > 35
        || input.locale.contains('\0')
    {
        return Ok(());
    }
    let companies = companies_in_tx(conn, config, ws, me).await?;
    let mut choices = Vec::new();
    for company in companies {
        let mut selected = input.choices.iter().filter(|c| c.key == company.key);
        let Some(choice) = selected.next() else {
            continue;
        };
        if choice.notice_version != company.notice_version || selected.next().is_some() {
            continue;
        }
        choices.push(Choice {
            key: company.key,
            notice_version: company.notice_version,
            allowed: choice.allowed,
            expected_at: None,
        });
    }
    if choices.is_empty() {
        return Ok(());
    }
    // 참여 전에는 요청자 번호가 없어요. 답을 쓰는 동안만 방금 만든 멤버를 본인으로 묶어요.
    bind_requester(conn, &me.to_string()).await?;
    let answers = Answers {
        surface: "join".into(),
        locale: input.locale,
        choices,
    };
    save(conn, ws, me, &answers).await?;
    bind_requester(conn, "").await
}

async fn bind_requester(conn: &mut PgConnection, member: &str) -> Result<(), DbError> {
    sqlx::query("SELECT set_config('app.requester_member_id', $1, true)")
        .bind(member)
        .execute(conn)
        .await?;
    Ok(())
}

enum Action {
    Read,
    Write(Answers),
    Schedule(Time),
}

async fn run(
    state: AppState,
    ws: Uuid,
    me: Uuid,
    action: Action,
) -> Result<Json<Response>, ApiError> {
    let pool = state.pool.clone();
    let result = agent_tenant_tx(&pool, ws, move |conn| {
        Box::pin(async move { handle_in_tx(conn, &state, ws, me, action).await })
    })
    .await;
    settle_db("ai_consent", result)
}

async fn phase(conn: &mut PgConnection, ws: Uuid) -> Result<(String, Option<Time>, bool), DbError> {
    Ok(sqlx::query_as(
        "SELECT public.ai_consent_phase(id), ai_consent_on_at, ai_consent_mode='asking'
                         FROM workspace WHERE id=$1",
    )
    .bind(ws)
    .fetch_one(conn)
    .await?)
}

async fn schedule_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    me: Uuid,
    at: Time,
    previous: Option<Time>,
) -> Result<Result<(), ApiError>, DbError> {
    let valid: bool = sqlx::query_scalar(
        "SELECT $1::timestamptz >= date_trunc('day', statement_timestamp(), 'UTC') + interval '24 hours'
            AND $1 <= statement_timestamp() + interval '2160 hours'"
    ).bind(at).fetch_one(&mut *conn).await?;
    if !valid {
        return Ok(Err(ApiError::bad_request(
            "내일부터 90일 이내로 적용일을 정해 주세요.",
        )));
    }
    if previous.is_some_and(|old| at > old) {
        return Ok(Err(stale()));
    }
    sqlx::query("UPDATE workspace SET ai_consent_mode='asking', ai_consent_on_at=$2 WHERE id=$1")
        .bind(ws)
        .bind(at)
        .execute(&mut *conn)
        .await?;
    let audit = AuditEntry::new(ws, "ai_consent.scheduled")
        .by(me)
        .about_optional(None)
        .target("workspace", ws)
        .with_schema(
            "momo.ai_consent.scheduled.v1",
            serde_json::json!({"onAt": stamp(at)}),
        );
    write_audit(conn, &audit).await?;
    Ok(Ok(()))
}

async fn handle_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    ws: Uuid,
    me: Uuid,
    action: Action,
) -> Result<Result<Json<Response>, ApiError>, DbError> {
    let role = if matches!(action, Action::Read) {
        active_workspace_role(conn, ws, me).await?
    } else {
        active_workspace_role_for_update(conn, ws, me).await?
    };
    let Some(role) = role else {
        return Ok(Err(ApiError::forbidden(PERSON)));
    };
    if matches!(action, Action::Schedule(_)) && !role.is_admin() {
        return Ok(Err(ApiError::forbidden(
            "공간 관리자만 적용일을 정할 수 있어요.",
        )));
    }
    let (mut mode, mut on_at, mut pending) = phase(conn, ws).await?;
    // 마지막 두 답과 적용일 변경은 차례로 처리해요. 기다린 뒤에는 단계를 다시 읽어요.
    if matches!(action, Action::Schedule(_))
        || (mode == "asking" && matches!(action, Action::Write(_)))
    {
        sqlx::query("SELECT id FROM workspace WHERE id=$1 FOR NO KEY UPDATE")
            .bind(ws)
            .fetch_one(&mut *conn)
            .await?;
        (mode, on_at, pending) = phase(conn, ws).await?;
    }
    if mode == "off" && matches!(action, Action::Write(_)) {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            "ai_consent_not_started",
            "이 공간은 아직 허락을 받기 전이에요.",
        )));
    }
    let config = Config::from_state(state);
    let recipients::Loaded {
        mut targets,
        unavailable,
        ..
    } = recipients::load(conn, &config, ws, me, Audience::Me).await?;
    // 내 기기는 나만 답해요. 팀이 모두 답했는지 셀 때는 넣지 않아요.
    let team_keys = targets.keys().cloned().collect::<HashSet<_>>();
    let spawns = state.device_keys.human_control_signature_required;
    sending::add_hosts(conn, ws, me, spawns, &mut targets).await?;
    let notice = state.ai_consent.notice_version;
    let mut mine = decisions(conn, ws, me).await?;
    match action {
        Action::Read => {}
        Action::Write(input) => {
            if let Err(err) = input.validate(&targets, &mine, notice) {
                return Ok(Err(err));
            }
            save(conn, ws, me, &input).await?;
            mine = decisions(conn, ws, me).await?;
        }
        Action::Schedule(at) if Some(at) != on_at => {
            if mode == "on" {
                return Ok(Err(stale()));
            }
            if let Err(err) = schedule_in_tx(conn, ws, me, at, on_at).await? {
                return Ok(Err(err));
            }
            (mode, on_at, pending) = phase(conn, ws).await?;
        }
        Action::Schedule(_) => {}
    }

    let mut answered_count = None;
    if pending {
        let (keys, versions): (Vec<_>, Vec<_>) = targets
            .values()
            .filter(|(r, _)| team_keys.contains(&r.key))
            .filter_map(|(r, _)| notice(r).map(|v| (r.key.clone(), v)))
            .unzip();
        let (answered, people): (i64,i64) = sqlx::query_as(
                "SELECT public.ai_consent_answered($1,$2,$3), count(*)
                   FROM member m JOIN workspace_membership w ON w.workspace_id=m.workspace_id AND w.member_id=m.id
                  WHERE m.workspace_id=$1 AND m.kind='human' AND m.status='active' AND m.deleted_at IS NULL"
            ).bind(ws).bind(&keys).bind(&versions).fetch_one(&mut *conn).await?;
        if mode == "on" || (people > 0 && people == answered) {
            sqlx::query("UPDATE workspace SET ai_consent_mode='on' WHERE id=$1 AND ai_consent_mode='asking'")
                .bind(ws).execute(&mut *conn).await?;
            (mode, on_at, _) = phase(conn, ws).await?;
        } else if role.is_admin() {
            answered_count = Some(answered);
        }
    }
    let recipients = targets
        .into_iter()
        .map(|(key, (r, agents))| item(r, agents, mine.remove(&key).as_ref(), notice))
        .collect();
    let disconnected = mine
        .into_iter()
        .filter(|(_, d)| d.allowed)
        .filter_map(|(key, d)| {
            AiRecipient::from_key(&key).map(|r| item(r, vec![], Some(&d), notice))
        })
        .collect();
    Ok(Ok(Json(Response {
        mode,
        on_at: on_at.map(stamp),
        recipients,
        disconnected,
        unavailable: unavailable
            .into_iter()
            .map(|slot| Unavailable {
                slot,
                label: "주소를 알 수 없음",
            })
            .collect(),
        answered_count,
    })))
}

fn person(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, PERSON)?;
    if full.is_none() {
        return Err(ApiError::forbidden(PERSON));
    }
    workspace_scope(workspace, principal)
}

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<Response>, ApiError> {
    let ws = person(&principal, full, &workspace)?;
    // 꺼진 설치도 답해요. 새 앱이 옛 서버로 읽고 기기에서 따로 묻지 않게요. DB는 읽지 않아요(ADR-0251 6절).
    if !state.ai_consent.enabled {
        return Ok(Json(Response {
            mode: "off".into(),
            on_at: None,
            recipients: vec![],
            disconnected: vec![],
            unavailable: vec![],
            answered_count: None,
        }));
    }
    run(state, ws, principal.member_id, Action::Read).await
}

pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<Answers>, JsonRejection>,
) -> Result<Json<Response>, ApiError> {
    let ws = person(&principal, full, &workspace)?;
    if !state.ai_consent.enabled {
        return Err(ApiError::not_found("허락 설정을 열지 않았어요."));
    }
    let Json(input) = body.map_err(|_| ApiError::bad_request(BODY))?;
    run(state, ws, principal.member_id, Action::Write(input)).await
}

pub async fn schedule(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<Schedule>, JsonRejection>,
) -> Result<Json<Response>, ApiError> {
    let ws = person(&principal, full, &workspace)?;
    let invalid = || ApiError::bad_request("적용일과 시간대를 확인해 주세요.");
    let Json(input) = body.map_err(|_| invalid())?;
    let at = DateTime::parse_from_rfc3339(&input.on_at).map_err(|_| invalid())?;
    let at = DateTime::from_timestamp_micros(at.timestamp_micros()).ok_or_else(invalid)?;
    run(state, ws, principal.member_id, Action::Schedule(at)).await
}
