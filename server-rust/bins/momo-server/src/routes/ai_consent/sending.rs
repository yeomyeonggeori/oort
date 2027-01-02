//! 부탁한 사람이 허락한 곳에만 보내요(ADR-0251 5절). 명부 · 보내기 · 기기 인계가 같은 주소 목록을 써요.
use std::collections::BTreeMap;

use momo_db::{sqlx, DbError, PgConnection};
use momo_settings::{
    ai_consent::ai_consent_is_on_in_tx, resolve_ai_recipient, AiDestination, AiRecipient,
};
use uuid::Uuid;

use super::{recipients, Audience, Targets};
use crate::{config::AiConsentSettings, dto::AiConsentTarget, error::ApiError, AppState};

pub(crate) type RosterTargets = BTreeMap<Uuid, Vec<AiConsentTarget>>;

/// 받는 곳을 정하는 설치 설정이에요. 요청 하나에 한 번 읽어 거래 안으로 옮겨요.
#[derive(Clone, Debug)]
pub(crate) struct Config {
    pub(super) ai_consent: AiConsentSettings,
    pub(super) env_address: Option<String>,
    pub(super) hosted: bool,
    /// 설치의 키를 한 목록으로 이어 써요(#8099).
    pub(super) key_relay: bool,
}

impl Config {
    pub(crate) fn from_state(state: &AppState) -> Self {
        let provider = &state.settings.env_provider;
        Self {
            ai_consent: state.ai_consent.clone(),
            env_address: provider.key_configured().then(|| provider.base_url.clone()),
            hosted: state.agent_port.config.hosted_delivery_enabled,
            key_relay: state.key_relay_enabled,
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.ai_consent.enabled
    }

    /// 이 공간에서 허락 없이 보낼 수 없나요. `off`와 `asking`은 종전대로 보내요.
    pub(crate) async fn is_on_in_tx(
        &self,
        conn: &mut PgConnection,
        ws: Uuid,
    ) -> Result<bool, DbError> {
        Ok(self.enabled() && ai_consent_is_on_in_tx(conn, ws).await?)
    }

    /// 명부에 실을 받는 곳이에요. `off`면 `None`이라 칸을 싣지 않아요. `local`은 물을 곳이 아니라 빼요.
    pub(crate) async fn roster_in_tx(
        &self,
        conn: &mut PgConnection,
        ws: Uuid,
        me: Uuid,
        agents: &[Uuid],
    ) -> Result<Option<RosterTargets>, DbError> {
        if !self.enabled() || super::phase(conn, ws).await?.0 == "off" {
            return Ok(None);
        }
        let loaded = recipients::load(conn, self, ws, me, Audience::Calls(agents)).await?;
        let mut roster = RosterTargets::new();
        for (key, (recipient, agents)) in loaded.targets {
            if (self.ai_consent.notice_version)(&recipient).is_some() {
                for agent in agents {
                    let targets = roster.entry(agent.member_id).or_default();
                    targets.push(AiConsentTarget { key: key.clone() });
                }
            }
        }
        Ok(Some(roster))
    }

    /// `me`의 부탁을 받을 에이전트가 글을 보낼 수 있는 곳을 모두 허락했나요. 아무도 받지 않는 글은 공간 단계조차
    /// 읽지 않아요. 보낼 곳이 없는 에이전트는 종전대로 두고, 있는데 읽지 못하면 보내지 않아요.
    pub(crate) async fn check_in_tx(
        &self,
        conn: &mut PgConnection,
        ws: Uuid,
        me: Uuid,
        agents: &[Uuid],
    ) -> Result<Result<(), ApiError>, DbError> {
        if agents.is_empty() || !self.is_on_in_tx(conn, ws).await? {
            return Ok(Ok(()));
        }
        let loaded = recipients::load(conn, self, ws, me, Audience::Calls(agents)).await?;
        let unknown = !loaded.unreadable.is_empty()
            || agents.iter().any(|agent| !loaded.seen.contains(agent));
        if unknown {
            return Ok(Err(unreadable()));
        }
        self.judge(conn, ws, me, called(loaded.targets)).await
    }

    /// 기기에 맡기거나 이어서 쓰는 일이에요. 에이전트의 받는 곳을 알면 그곳을, 어느 에이전트의 일인지 모르거나
    /// 보낼 곳이 없으면 기기 연결을 확인해요. 주소가 있는데 읽지 못하면 기기로 바꿔 묻지 않고 보내지 않아요.
    pub(crate) async fn device_in_tx(
        &self,
        conn: &mut PgConnection,
        ws: Uuid,
        me: Uuid,
        host: Uuid,
        agent: Option<Uuid>,
    ) -> Result<Result<(), ApiError>, DbError> {
        if !self.is_on_in_tx(conn, ws).await? {
            return Ok(Ok(()));
        }
        let mut targets = Vec::new();
        if let Some(agent) = agent {
            let loaded = recipients::load(conn, self, ws, me, Audience::Calls(&[agent])).await?;
            if !loaded.unreadable.is_empty() {
                return Ok(Err(unreadable()));
            }
            targets = called(loaded.targets);
        }
        if targets.is_empty() {
            targets.push(device(ws, host));
        }
        self.judge(conn, ws, me, targets).await
    }

    async fn judge(
        &self,
        conn: &mut PgConnection,
        ws: Uuid,
        me: Uuid,
        recipients: Vec<AiRecipient>,
    ) -> Result<Result<(), ApiError>, DbError> {
        let (keys, versions): (Vec<_>, Vec<_>) = recipients
            .into_iter()
            .filter_map(|r| (self.ai_consent.notice_version)(&r).map(|version| (r.key, version)))
            .unzip();
        if keys.is_empty() {
            return Ok(Ok(()));
        }
        let missing: Vec<String> = sqlx::query_scalar(
            "SELECT k FROM unnest($3::text[], $4::int[]) AS r(k,v)
              WHERE NOT public.ai_consent_allows($1, $2, k, v) ORDER BY k",
        )
        .bind(ws)
        .bind(me)
        .bind(keys)
        .bind(versions)
        .fetch_all(conn)
        .await?;
        if missing.is_empty() {
            return Ok(Ok(()));
        }
        let targets = missing.into_iter().map(|key| AiConsentTarget { key });
        Ok(Err(ApiError::consent_required(targets.collect())))
    }
}

fn called(targets: Targets) -> Vec<AiRecipient> {
    let targets = targets.into_values();
    targets.map(|(recipient, _)| recipient).collect()
}

/// 주소를 읽지 못했어요. 답해서 풀 수 있는 곳이 아니라 받는 곳을 싣지 않아요.
fn unreadable() -> ApiError {
    ApiError::consent_required(vec![])
}

/// 어느 에이전트의 일인지 모르면 받는 회사도 알 수 없어요. 기기마다 따로 물어요.
fn device(ws: Uuid, host: Uuid) -> AiRecipient {
    let connection = Uuid::new_v5(&ws, host.as_bytes());
    resolve_ai_recipient(AiDestination::Connection(connection))
        .expect("기기마다 연결 번호가 있어요")
}

/// [`Config::device_in_tx`]가 물을 수 있는 기기를 내 목록에 더해요. 여기 없는 곳을 물으면 답할 수 없어요.
/// 살아 있는 내 기기와 공간의 기기예요. 남이 시작한 일도 공간의 기기에서 처음으로 이어 갈 수 있어요.
pub(super) async fn add_hosts(
    conn: &mut PgConnection,
    ws: Uuid,
    me: Uuid,
    targets: &mut Targets,
) -> Result<(), DbError> {
    let hosts: Vec<Uuid> = sqlx::query_scalar(
        "SELECT h.id FROM work_host h
          WHERE h.workspace_id = $1 AND h.revoked_at IS NULL
            AND (h.scope <> 'member' OR h.owner_member_id = $2)
          ORDER BY h.id",
    )
    .bind(ws)
    .bind(me)
    .fetch_all(conn)
    .await?;
    for host in hosts {
        let target = device(ws, host);
        targets.insert(target.key.clone(), (target, vec![]));
    }
    Ok(())
}
