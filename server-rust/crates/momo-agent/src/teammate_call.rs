//! 서버 개인 에이전트의 팀원 호출 ([`server`], #7657)과 개인 바깥 연결의 채널별 호출 (#6760).
//!
//! 근거: ADR-0162 증보 13 PX1 · PX3 · PX4 · PX5 · PX6, ADR-0193 D19 증보 T1 · T3 · T5 · T6,
//! ADR-0229 R87 ~ R92.
//!
//! 이 모듈은 **판정과 저장**만 가진다. 일감 · 받은함 줄 · 안내 문장 · 감사 줄을 한
//! 트랜잭션으로 묶는 일은 부르는 라우트가 한다(`momo-server`의 `agent_mentions`).
//!
//! | 무엇 | 어디 |
//! |---|---|
//! | 개인 바깥 연결의 표시 | `agent.personal_external_owner_id` (새 migration — 인계 부록) |
//! | 채널마다의 값 셋 | `hosted_channel_call_policy` (새 테넌트 표, RLS FORCE) |
//! | 「확인 뒤 전달」 요청 | `hosted_teammate_forward` (새 테넌트 표, RLS FORCE) |
//! | 일감의 호출자 칸 | 일감 payload의 서버 전용 키 셋([`INVOKER_RELATION_KEY`] 등) |
//! | claim 때 다시 보기 | `momo_outbox`의 claim 술어(같은 표 · 같은 열을 읽는다) |
//!
//! 바깥 연결 표시가 없는 에이전트(팀 연결 · 구독 하네스 · 그 밖)는 채널별 판정에 걸리지
//! 않는다. 그래서 팀 연결의 일감 꼴은 전과 byte 그대로다.

pub mod server;

use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// 만들기 요청의 `invocationScope` 낱말: 「주인 + 주인이 채널마다 여는 팀원」.
/// 저장되는 `agent.invocation_scope`는 089의 두 값 그대로이고(이 낱말은 저장되지 않는다),
/// 주인의 자리는 `agent.personal_external_owner_id`가 맡는다.
pub const INVOCATION_SCOPE_OWNER_CHANNELS: &str = "owner_channels";

/// 공간이 멤버의 개인 바깥 연결 등록을 막았거나 켜지 않았다(R87, 처음 값 꺼짐).
pub const CODE_PERSONAL_EXTERNAL_DISABLED: &str = "personal_external_connections_disabled";
/// `owner_channels`는 분류 「개인」과만 짝이다.
pub const CODE_OWNER_CHANNELS_REQUIRES_PERSONAL: &str =
    "owner_channels_requires_personal_classification";
/// 개인 연결의 확인 · 동의는 채널을 승인 집합에 쓰지 않는다 — 채널은 앉히기 요청이다(PX2).
pub const CODE_PERSONAL_CHANNELS_ARE_REQUESTS: &str = "personal_connection_channels_are_requests";
/// 팀원이 부른 일의 handle을 닫힌 목록 밖 도구에 실었다(PX5 ②).
pub const CODE_TEAMMATE_JOB_TOOL_CLOSED: &str = "teammate_job_tool_closed";
/// 개인 연결의 채널 앉히기는 주인의 요청과 다른 승인자의 결정으로만 열린다(PX2 · R91 · R92).
pub const CODE_SEAT_REQUEST_SELF_APPROVAL: &str = "seat_request_self_approval";
/// 이미 승인 · 거부 · 취소된 본인 요청은 거둘 수 없다(#7527 AI-E3).
pub const CODE_SEAT_REQUEST_ALREADY_DECIDED: &str = "seat_request_already_decided";

/// `hosted_seat_request.status` 닫힌 상태 값(migration 227 CHECK와 동일 · AI-E2 대기 제외 조건과 일치).
pub const SEAT_REQUEST_STATUS_PENDING: &str = "pending";
pub const SEAT_REQUEST_STATUS_APPROVED: &str = "approved";
pub const SEAT_REQUEST_STATUS_DECLINED: &str = "declined";
pub const SEAT_REQUEST_STATUS_WITHDRAWN: &str = "withdrawn";
pub const SEAT_REQUEST_STATUS_CANCELLED: &str = "cancelled";

/// 관리자 대기 목록(AI-E2)과 거두기(AI-E3)가 공유하는 단일 대기 조건 판정.
pub fn is_seat_request_pending(status: &str) -> bool {
    status == SEAT_REQUEST_STATUS_PENDING
}

/// 에이전트가 쓴 멘션 · 작업 요청이 개인 바깥 연결에 닿았을 때의 skip 낱말(주인만 부른다).
pub const SKIP_PERSONAL_EXTERNAL_NON_OWNER: &str = "personal_external_non_owner";

/// 일감 payload의 서버 전용 키. 서버가 일감을 만드는 트랜잭션에서 저장된 사실로만 채운다.
pub const INVOKER_RELATION_KEY: &str = "invoker_relation";
pub const INVOKER_DISPLAY_NAME_KEY: &str = "invoker_display_name";
pub const FORWARDED_BY_OWNER_KEY: &str = "forwarded_by_owner";
pub const FORWARDED_BY_DISPLAY_NAME_KEY: &str = "forwarded_by_display_name";

/// 「확인 뒤 전달」 기한(P10, 24시간).
pub const FORWARD_TTL_SECONDS: i64 = 24 * 60 * 60;

/// 감사 줄(PX6). 본문 · 인자 · 답 본문은 싣지 않는다.
pub const TEAMMATE_CALL_ACTION: &str = "agent.teammate_call";
pub const TEAMMATE_CALL_SCHEMA: &str = "momo.agent.teammate_call.v1";
pub const TEAMMATE_CALL_VALUE_CHANGED_ACTION: &str = "agent.teammate_call.value_changed";
pub const TEAMMATE_CALL_VALUE_SCHEMA: &str = "momo.agent.teammate_call_value.v1";
/// PX5 ① · ② · ③의 거절 한 줄(PX6). 도구 이름 · 일감(run) · 연결 · 채널 · 부른 사람만, 인자 0.
pub const TEAMMATE_JOB_REFUSED_ACTION: &str = "agent.teammate_call.refused";
pub const TEAMMATE_JOB_REFUSED_SCHEMA: &str = "momo.agent.teammate_call_refused.v1";
/// 거절된 자리(감사 줄의 `guard`).
pub const GUARD_TOOL: &str = "tool";
pub const GUARD_READ: &str = "read";
pub const GUARD_PLACE: &str = "place";

/// 채널마다의 값 셋(ADR-0193 D19 증보 T1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeammateCallValue {
    /// 주인만 — 연결이 채널에 앉은 처음 값.
    OwnerOnly,
    /// 팀원도(바로 전달) — 주인이 켤 때의 처음 값(OD-6).
    Teammates,
    /// 확인 뒤 전달.
    ConfirmFirst,
}

impl TeammateCallValue {
    /// 앉을 때의 처음 값(P9). 행이 없으면 이 값으로 읽는다(주인이 B3로 승인한 1:1은 「팀원도」 — #7196).
    pub const ON_SEAT: TeammateCallValue = TeammateCallValue::OwnerOnly;
    /// 켤 때의 처음 값(OD-6).
    pub const ON_ENABLE: TeammateCallValue = TeammateCallValue::Teammates;

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::OwnerOnly => "owner_only",
            Self::Teammates => "teammates",
            Self::ConfirmFirst => "confirm_first",
        }
    }

    /// 셋 가운데 하나 그대로, 아니면 없음.
    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "owner_only" => Some(Self::OwnerOnly),
            "teammates" => Some(Self::Teammates),
            "confirm_first" => Some(Self::ConfirmFirst),
            _ => None,
        }
    }

    /// 저장된 값. 모르는 낱말은 닫는 쪽(주인만)으로 읽는다.
    pub fn from_stored(raw: Option<&str>) -> Self {
        raw.and_then(Self::from_wire).unwrap_or(Self::ON_SEAT)
    }
}

/// 일감의 `invokerRelation`(PX3) — 닫힌 값 둘.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvokerRelation {
    Owner,
    Teammate,
}

impl InvokerRelation {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Teammate => "teammate",
        }
    }
}

/// 후보 에이전트가 개인 바깥 연결일 때의 사실(`agent.personal_external_owner_id`가 있을 때만).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalExternal {
    pub owner_member_id: Uuid,
    pub owner_display_name: String,
    /// 주인이 지금 활성 비게스트 사람 멤버인가(T6 · PX1). 아니면 아무도 부르지 못한다.
    pub owner_standing: bool,
    /// 이 채널의 값. 행이 없으면 `None`(= 주인만). 단, 주인이 B3로 승인한 1:1은 행이 없어도
    /// 멘션 로더가 「팀원도」로 채운다(#7196, ADR-0162 증보 13 PX-T3a).
    pub channel_value: Option<TeammateCallValue>,
}

/// 한 부름이 가는 길.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeammateRoute {
    /// 주인이 불렀다 — 지금의 길 그대로(호출자 칸 `owner`).
    Owner,
    /// 「팀원도」 자리의 비게스트 팀원 — 바로 일감(호출자 칸 `teammate`).
    Teammate,
    /// 「확인 뒤 전달」 자리의 비게스트 팀원 — 일감 0, 확인 요청 하나.
    ConfirmFirst,
    /// 닫힘 — 일감 · 받은함 줄 · 신호 0.
    Closed(ClosedReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosedReason {
    /// 공간에서 개인 바깥 연결 등록을 껐다(R87). 채널 값은 그대로 둔다.
    RegistrationDisabled,
    /// 그 채널의 값이 「주인만」(또는 행 없음).
    OwnerOnly,
    /// 게스트는 개인 에이전트를 부르지 못한다(R08 게스트 ×).
    Guest,
    /// 사람이 아닌 작성자(에이전트 · 작업 호스트 · 시스템).
    NotPerson,
    /// 주인이 떠났거나 정지 · 게스트가 됐다(T6).
    OwnerAway,
}

impl ClosedReason {
    /// 감사 줄의 결과 낱말.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RegistrationDisabled => "registration_disabled",
            Self::OwnerOnly => "owner_only_zero",
            Self::Guest => "guest_refused",
            Self::NotPerson => "not_person",
            Self::OwnerAway => "owner_away",
        }
    }
}

/// 한 술어(PX4): 멘션 · 스레드 답글 깨우기가 같은 판정을 쓴다. 순수 함수.
///
/// 앱 권한으로 도는 에이전트(`connector_owner`)의 「주인만」은 이보다 먼저 판정된다
/// (부르는 쪽이 `owner_only_gate`를 먼저 돈다).
pub fn teammate_route(
    personal: &PersonalExternal,
    registration_enabled: bool,
    author_member_id: Uuid,
    author_is_person: bool,
    author_is_guest: bool,
) -> TeammateRoute {
    if !registration_enabled {
        return TeammateRoute::Closed(ClosedReason::RegistrationDisabled);
    }
    if !personal.owner_standing {
        return TeammateRoute::Closed(ClosedReason::OwnerAway);
    }
    if author_member_id == personal.owner_member_id {
        return TeammateRoute::Owner;
    }
    if !author_is_person {
        return TeammateRoute::Closed(ClosedReason::NotPerson);
    }
    if author_is_guest {
        return TeammateRoute::Closed(ClosedReason::Guest);
    }
    match personal.channel_value.unwrap_or(TeammateCallValue::ON_SEAT) {
        TeammateCallValue::OwnerOnly => TeammateRoute::Closed(ClosedReason::OwnerOnly),
        TeammateCallValue::Teammates => TeammateRoute::Teammate,
        TeammateCallValue::ConfirmFirst => TeammateRoute::ConfirmFirst,
    }
}

/// 팀원이 부른 일의 handle이 실릴 수 있는 도구 일곱(PX5 ② · P16). 늘리려면 새 결정이다.
pub const TEAMMATE_JOB_TOOLS: [&str; 7] = [
    "oort_job_start",
    "oort_job_renew",
    "oort_job_release",
    "oort_run_event",
    "oort_run_complete",
    "oort_conversation_read",
    "oort_message_post",
];

pub fn teammate_job_tool_allowed(tool_name: &str) -> bool {
    TEAMMATE_JOB_TOOLS.contains(&tool_name)
}

/// PX5: 봉인된 handle이 가리키는 일감이 누구의 부름인가 — 세 문지기(도구 · 읽기 · 답 자리)가
/// 함께 쓰는 판정. 저장된 사실(에이전트 행의 주인 · 일감 payload의 작성자와 호출자 칸)로만 정한다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobScope {
    /// 개인 바깥 연결이 아니거나, 주인이 부른 일 — 지금 그대로.
    Unrestricted,
    /// 팀원이 부른 일(또는 개인 바깥 연결인데 주인이 불렀다는 저장된 사실이 없는 일 — 닫는 쪽).
    Teammate {
        invoker_member_id: Option<Uuid>,
        channel_id: Option<Uuid>,
    },
}

fn payload_uuid(payload: &Value, key: &str) -> Option<Uuid> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

/// `personal_owner` = 에이전트 행의 `personal_external_owner_id`, `job_payload` = 그 일감 행의 payload
/// (행을 못 읽으면 `None` — 개인 바깥 연결이면 닫는 쪽으로 읽는다), `run_trigger_author` = 그 실행의
/// `agent_run.trigger_message_id`가 가리키는 글의 작성자. 승인 뒤 다시 잇는 일감(`resume_job_payload`)처럼
/// payload에 작성자가 없을 때만 쓴다 — 둘 다 저장된 사실이다.
pub fn job_scope(
    personal_owner: Option<Uuid>,
    job_payload: Option<&Value>,
    run_trigger_author: Option<Uuid>,
) -> JobScope {
    let Some(owner) = personal_owner else {
        return JobScope::Unrestricted;
    };
    let Some(payload) = job_payload else {
        return JobScope::Teammate {
            invoker_member_id: None,
            channel_id: None,
        };
    };
    let author = payload_uuid(payload, "author_member_id").or(run_trigger_author);
    if author == Some(owner)
        && invoker_relation_of_payload(payload) != Some(InvokerRelation::Teammate)
    {
        return JobScope::Unrestricted;
    }
    JobScope::Teammate {
        invoker_member_id: author,
        channel_id: payload_uuid(payload, "channel_id"),
    }
}

/// PX5 ②: 팀원이 부른 일의 handle을 일곱 밖 도구에 실으면 거절(실행 0 · 감사 1).
pub fn teammate_tool_refused(scope: JobScope, tool_name: &str) -> bool {
    matches!(scope, JobScope::Teammate { .. }) && !teammate_job_tool_allowed(tool_name)
}

/// PX5 ①: 읽기 = 부른 채널 ∩ 부른 사람이 지금 읽을 수 있는 글. `invoker_reads_now`는 호출마다
/// 다시 잰 값(부른 사람이 지금 그 채널의 활성 비게스트 멤버인가).
pub fn teammate_read_allowed(
    scope: JobScope,
    handle_channel_id: Uuid,
    requested_channel_id: Uuid,
    invoker_reads_now: bool,
) -> bool {
    match scope {
        JobScope::Unrestricted => true,
        JobScope::Teammate {
            invoker_member_id,
            channel_id,
        } => {
            invoker_member_id.is_some()
                && channel_id == Some(requested_channel_id)
                && handle_channel_id == requested_channel_id
                && invoker_reads_now
        }
    }
}

/// PX5 ③: 팀원이 부른 일의 handle로 쓰는 글은 부른 자리 한 곳 — 그 일의 채널, 그리고 그 실행의
/// 답 자리(`agent_run`의 답 뿌리: 채널이면 부른 글의 스레드, 1:1이면 본문 흐름)만.
pub fn teammate_post_place_allowed(
    scope: JobScope,
    post_channel_id: Uuid,
    post_root_id: Option<Uuid>,
    run_channel_id: Uuid,
    run_answer_root_id: Option<Uuid>,
) -> bool {
    match scope {
        JobScope::Unrestricted => true,
        JobScope::Teammate { channel_id, .. } => {
            channel_id == Some(post_channel_id)
                && post_channel_id == run_channel_id
                && post_root_id == run_answer_root_id
        }
    }
}

/// 일감 payload에 호출자 칸을 찍는다. 개인 바깥 연결의 일감에만 부른다(팀 연결은 칸이 없다).
///
/// `invoker_display_name`은 저장된 멤버 표시 이름이고 `inert_display_name`을 거친다.
/// 글 본문 · 도구 인자 · 연결이 보낸 값은 이 함수에 닿지 않는다.
pub fn stamp_invoker(
    payload: &mut Value,
    relation: InvokerRelation,
    invoker_display_name: &str,
    forwarded_by_owner_display_name: Option<&str>,
) {
    let Some(object) = payload.as_object_mut() else {
        return;
    };
    object.insert(
        INVOKER_RELATION_KEY.into(),
        Value::String(relation.as_wire().to_string()),
    );
    object.insert(
        INVOKER_DISPLAY_NAME_KEY.into(),
        Value::String(crate::inert_display_name(invoker_display_name)),
    );
    if let Some(owner_name) = forwarded_by_owner_display_name {
        object.insert(FORWARDED_BY_OWNER_KEY.into(), Value::Bool(true));
        object.insert(
            FORWARDED_BY_DISPLAY_NAME_KEY.into(),
            Value::String(crate::inert_display_name(owner_name)),
        );
    }
}

/// 저장된 일감 payload에서 호출자 칸을 읽는다(서버가 쓴 값만 있다).
pub fn invoker_relation_of_payload(payload: &Value) -> Option<InvokerRelation> {
    match payload.get(INVOKER_RELATION_KEY).and_then(Value::as_str) {
        Some("owner") => Some(InvokerRelation::Owner),
        Some("teammate") => Some(InvokerRelation::Teammate),
        _ => None,
    }
}

/// 작성자가 지금 이 공간의 활성 비게스트 사람인지, 그리고 그 채널의 활성 멤버인지.
pub async fn author_standing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    author_member_id: Uuid,
) -> Result<(bool, bool), DbError> {
    let row = sqlx::query(
        "SELECT (m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL) AS person, \
                (COALESCE(wm.role::text, '') = 'guest' \
                 OR EXISTS (SELECT 1 FROM membership ms \
                             WHERE ms.workspace_id = m.workspace_id AND ms.channel_id = $2 \
                               AND ms.member_id = m.id AND ms.left_at IS NULL \
                               AND ms.role = 'guest')) AS guest \
           FROM member m \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $3",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(author_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = row else {
        return Ok((false, false));
    };
    let person: bool = row.try_get("person").map_err(DbError::from)?;
    let guest: bool = row.try_get("guest").map_err(DbError::from)?;
    Ok((person, guest))
}

/// 감사 줄 하나(PX6): 부른 사람 · 채널 · 에이전트 · 연결 · 그때의 값 · 결과. 본문 0.
#[allow(clippy::too_many_arguments)]
pub async fn record_teammate_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller_member_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Option<Uuid>,
    value: Option<TeammateCallValue>,
    outcome: &str,
    via_token_id: Option<Uuid>,
) -> Result<(), DbError> {
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, TEAMMATE_CALL_ACTION)
            .by(caller_member_id)
            .about(agent_member_id)
            .target("channel", channel_id)
            .via_token(via_token_id)
            .with_schema(
                TEAMMATE_CALL_SCHEMA,
                json!({
                    "caller_member_id": caller_member_id,
                    "channel_id": channel_id,
                    "agent_member_id": agent_member_id,
                    "connection_id": connection_id,
                    "value": value.unwrap_or(TeammateCallValue::ON_SEAT).as_wire(),
                    "outcome": outcome,
                }),
            ),
    )
    .await?;
    Ok(())
}

/// PX5 ①: 이 사람이 **지금** 이 채널의 글을 읽을 수 있는가 — 공간의 활성 비게스트 사람이고
/// 그 채널의 활성 비게스트 멤버. 호출마다 다시 잰다(채널을 떠나면 다음 읽기는 0).
pub async fn member_reads_channel_now_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member m \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                          JOIN membership ms \
                            ON ms.workspace_id = m.workspace_id AND ms.member_id = m.id \
                           AND ms.channel_id = $2 AND ms.left_at IS NULL \
                          JOIN channel c \
                            ON c.workspace_id = m.workspace_id AND c.id = ms.channel_id \
                           AND c.archived_at IS NULL \
                         WHERE m.workspace_id = $1 AND m.id = $3 \
                           AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
                           AND wm.role <> 'guest' AND COALESCE(ms.role::text, '') <> 'guest')",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// 한 실행의 부른 글 작성자(`agent_run.trigger_message_id` → `message.author_member_id`). 저장된 사실.
pub async fn run_trigger_author_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    sqlx::query_scalar(
        "SELECT m.author_member_id FROM agent_run r \
           JOIN message m ON m.id = r.trigger_message_id AND m.channel_id = r.channel_id \
          WHERE r.workspace_id = $1 AND r.id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// PX5 ① · ② · ③의 거절 감사 줄 하나(PX6). 인자 · 본문은 싣지 않는다.
#[allow(clippy::too_many_arguments)]
pub async fn record_teammate_job_refusal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
    run_id: Uuid,
    scope: JobScope,
    guard: &str,
    tool_name: &str,
    via_token_id: Option<Uuid>,
) -> Result<(), DbError> {
    let (invoker, channel) = match scope {
        JobScope::Teammate {
            invoker_member_id,
            channel_id,
        } => (invoker_member_id, channel_id),
        JobScope::Unrestricted => (None, None),
    };
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, TEAMMATE_JOB_REFUSED_ACTION)
            .by(agent_member_id)
            .about(agent_member_id)
            .target("agent_run", run_id)
            .run(run_id)
            .via_token(via_token_id)
            .with_schema(
                TEAMMATE_JOB_REFUSED_SCHEMA,
                json!({
                    "guard": guard,
                    "tool": tool_name,
                    "caller_member_id": invoker,
                    "channel_id": channel,
                    "agent_member_id": agent_member_id,
                    "connection_id": connection_id,
                    "run_id": run_id,
                }),
            ),
    )
    .await?;
    Ok(())
}

/// 이 에이전트가 개인 바깥 연결이면 그 주인(`agent.personal_external_owner_id`).
pub async fn personal_external_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    sqlx::query_scalar(
        "SELECT personal_external_owner_id FROM agent \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map(Option::flatten)
    .map_err(DbError::from)
}

/// 새 개인 바깥 연결에 주인 표시를 단다(만드는 트랜잭션 안에서만 부른다).
/// DB CHECK가 「주인 = owner_human_id · 분류 개인」을 다시 지킨다(인계 부록 SQL).
pub async fn mark_personal_external_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE agent SET personal_external_owner_id = owner_human_id \
          WHERE workspace_id = $1 AND member_id = $2 \
            AND owner_human_id IS NOT NULL \
            AND classification = 'personal' \
            AND invocation_scope = 'workspace' \
            AND personal_external_owner_id IS NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(result.rows_affected() == 1)
}

/// 주인이 이 개인 바깥 연결을 어느 한 자리라도 팀원에게 열었는가(앉은 채널의 값 · 승인한 1:1). 별칭 `m` = 에이전트의
/// `member` 행. 명부와 연결의 `callableBy`(#8092) · 팀 기억 허용 화면이 이 한 글을 함께 읽는다.
pub(crate) const TEAMMATES_OPEN_SQL: &str = "( \
                  EXISTS ( \
                    SELECT 1 \
                      FROM hosted_channel_call_policy hcp \
                      JOIN hosted_agent_connection hc \
                        ON hc.workspace_id = hcp.workspace_id \
                       AND hc.agent_member_id = hcp.agent_member_id \
                       AND hc.status = 'active' \
                     WHERE hcp.workspace_id = m.workspace_id \
                       AND hcp.agent_member_id = m.id \
                       AND hcp.value IN ('teammates', 'confirm_first') \
                       AND hcp.channel_id = ANY(hosted_connection_channel_ids(hc.workspace_id, hc.id)) \
                  ) \
                  OR EXISTS ( \
                    SELECT 1 \
                      FROM hosted_agent_connection hc \
                     WHERE hc.workspace_id = m.workspace_id \
                       AND hc.agent_member_id = m.id \
                       AND hc.status = 'active' \
                       AND cardinality(hc.approved_dm_channel_ids) > 0 \
                  ) \
                )";

/// 한 채널의 지금 값. 행이 없으면 `None`(= 주인만).
pub async fn channel_call_value_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
) -> Result<Option<TeammateCallValue>, DbError> {
    let raw: Option<String> = sqlx::query_scalar(
        "SELECT value FROM hosted_channel_call_policy \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND channel_id = $3",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(raw.map(|raw| TeammateCallValue::from_stored(Some(&raw))))
}

/// 한 채널에 앉은 개인 바깥 연결 하나의 팀원 호출 값 — 읽는 응답(설정 화면 · 멘션 고르개)이 싣는
/// 것은 이것뿐이다: 어느 에이전트인가, 누가 주인인가, 지금 값, 그리고 읽는 사람에게 돌려줄 판정의
/// 재료(주인이 지금 활성 비게스트인가 · 그 채널에 저장된 읽는 단계). (#6976)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChannelCallValue {
    /// 호출 판정용 R87. 응답에는 설정 자체를 싣지 않는다.
    pub registration_enabled: bool,
    pub agent_member_id: Uuid,
    pub owner_member_id: Uuid,
    pub value: TeammateCallValue,
    /// 주인이 지금 공간의 활성 비게스트 사람인가(T6). 아니면 아무도 부르지 못한다.
    pub owner_standing: bool,
    /// 그 채널에 저장된 읽는 단계(살아 있는 승인 행, 없으면 ①). 응답의 `readTier`는 이 값이
    /// 아니라 집행 바닥을 [`reported_read_tier`]로 바꾼 것이다(#7085).
    pub stored_read_tier: crate::channel_read_grant::ChannelReadTier,
    /// `agent.connector_owner_human_id` — 앱 권한으로 도는 에이전트면 그 사람만 부른다(E3 · D16).
    /// 팀원 호출보다 앞선다(ADR-0193 D19 증보 T4 끝 문단).
    pub connector_owner_member_id: Option<Uuid>,
    /// 에이전트가 그 채널의 활성 멤버인가 — 아니면 멘션은 아무것도 만들지 않는다.
    pub agent_in_channel: bool,
}

/// 주인의 활성 비게스트 여부(T6) — 값 바꾸기 · 두 읽기가 같은 글을 쓴다.
const OWNER_STANDING_SQL: &str = "EXISTS (SELECT 1 FROM member h \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = h.workspace_id AND wm.member_id = h.id \
                         WHERE h.workspace_id = a.workspace_id AND h.id = a.personal_external_owner_id \
                           AND h.kind = 'human' AND h.status = 'active' AND h.deleted_at IS NULL \
                           AND wm.role <> 'guest')";

/// Agent Port의 대화 읽기(`oort_conversation_read` · 일감 꼴의 시작 대화 · 일감의 주변 글)가 바깥
/// 연결에 대해 채널의 읽는 단계(ADR-0229 D3 · ADR-0162 N2)를 **집행하는가**. 집행한다(#6982 ·
/// #6996): `momo-server`의 `gated_channel_page`가 [`crate::agent_port_read_floor`]의 바닥으로 쪽을
/// 좁힌다. 그래서 읽는 응답은 그 바닥을 그대로 말한다(#7085). 끄면(`false`) 늘 ③ — 넓게 말하는
/// 쪽으로 되돌아간다.
pub const AGENT_PORT_READ_TIER_ENFORCED: bool = true;

/// 읽는 응답이 싣는 읽는 단계(#7085, ADR-0193 D19 증보 T2) — **집행과 같은 판정**의 결과
/// (`floor` = [`crate::agent_port_read_floor`]가 그 자리에 돌려준 값, 서버의 대화 읽기가 쓰는 바로
/// 그 값)를 단계 낱말로 바꾼다: 바닥 없음 = ③(행 없음 + 접근 층 꺼짐 · 저장된 ③ · DM), ② = ②,
/// ① = ①(회수 행만 · 행 없음 + 접근 층 켬 포함). 실제로 읽히는 범위보다 좁게도 넓게도 말하지 않는다.
pub fn reported_read_tier(
    floor: Option<crate::channel_read_grant::AgentPortReadFloor>,
) -> crate::channel_read_grant::ChannelReadTier {
    use crate::channel_read_grant::{AgentPortReadFloor, ChannelReadTier};
    if !AGENT_PORT_READ_TIER_ENFORCED {
        return ChannelReadTier::History;
    }
    match floor {
        None => ChannelReadTier::History,
        Some(AgentPortReadFloor::MentionThreadsOrSince(_)) => ChannelReadTier::SinceApproved,
        Some(AgentPortReadFloor::MentionThreads) => ChannelReadTier::MentionThread,
    }
}

/// 그 채널을 지금 읽는 비게스트 사람(`reader_member_id`)이 이 연결을 부르면 가는 길 — 멘션 ·
/// 스레드 답글 깨우기와 **같은** [`teammate_route`]로 판다(고르개가 집행과 어긋나지 않게).
/// 공간의 개인 연결 등록 허용(R87)도 멘션과 같은 값으로 넘긴다 — 꺼져 있으면 닫힘(#6984).
/// 읽는 라우트는 이미 그 사람이 그 채널의 활성 비게스트 사람임을 확인했다.
pub fn reader_route(entry: &ChannelCallValue, reader_member_id: Uuid) -> TeammateRoute {
    teammate_route(
        &PersonalExternal {
            owner_member_id: entry.owner_member_id,
            owner_display_name: String::new(),
            owner_standing: entry.owner_standing,
            channel_value: Some(entry.value),
        },
        entry.registration_enabled,
        reader_member_id,
        true,
        false,
    )
}

/// 채널 읽기가 읽는 사람에게 돌려주는 두 사실(#6976).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReaderCall {
    /// 읽는 사람의 부름이 일감이나 확인 요청이 된다.
    pub can_call: bool,
    /// 읽는 사람의 부름이 주인의 확인을 기다린다(T3). 주인 자신에게는 늘 `false`.
    pub confirm_first: bool,
}

/// 읽는 사람의 부름이 가는 길의 **권한** 쪽: 앱 권한 에이전트의 「주인만」(멘션이 먼저 보는 문),
/// 에이전트의 채널 자리, 그다음 [`reader_route`]. 멈춤 · 설치 스위치 같은 운영 상태는 싣지 않는다.
pub fn reader_call(entry: &ChannelCallValue, reader_member_id: Uuid) -> ReaderCall {
    let closed = ReaderCall {
        can_call: false,
        confirm_first: false,
    };
    if entry
        .connector_owner_member_id
        .is_some_and(|owner| owner != reader_member_id)
        || !entry.agent_in_channel
    {
        return closed;
    }
    match reader_route(entry, reader_member_id) {
        TeammateRoute::Closed(_) => closed,
        TeammateRoute::ConfirmFirst => ReaderCall {
            can_call: true,
            confirm_first: true,
        },
        TeammateRoute::Owner | TeammateRoute::Teammate => ReaderCall {
            can_call: true,
            confirm_first: false,
        },
    }
}

/// 그 채널에 지금 앉아 있는(활성 연결의 채널 집합 안) 개인 바깥 연결마다의 값. 값 행이 없으면
/// 「주인만」 — 주인이 B3로 승인한 1:1은 「팀원도」(#7196, 멘션 로더 · claim 술어와 같은 꼴). 누가 읽어도 되는지는 부르는 라우트가 먼저 본다(그 채널을 지금 읽는 비게스트 멤버).
pub async fn channel_call_values_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Vec<ChannelCallValue>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT a.member_id AS agent_member_id, a.personal_external_owner_id AS owner_member_id, \
                COALESCE(p.value, CASE WHEN $2 = ANY(hc.approved_dm_channel_ids) \
                                       THEN 'teammates' END) AS value, \
                {OWNER_STANDING_SQL} AS owner_standing, g.tier AS read_tier, \
                a.connector_owner_human_id, \
                EXISTS (SELECT 1 FROM membership am \
                         WHERE am.workspace_id = a.workspace_id AND am.channel_id = $2 \
                           AND am.member_id = a.member_id AND am.left_at IS NULL) AS agent_in_channel, \
                COALESCE(w.settings -> 'member_personal_hosted_connections' = 'true'::jsonb, false) \
                    AS registration_enabled \
           FROM agent a \
           JOIN workspace w ON w.id = a.workspace_id \
           JOIN hosted_agent_connection hc \
             ON hc.workspace_id = a.workspace_id AND hc.agent_member_id = a.member_id \
            AND hc.status = 'active' \
           LEFT JOIN hosted_channel_call_policy p \
             ON p.workspace_id = a.workspace_id AND p.agent_member_id = a.member_id \
            AND p.channel_id = $2 \
           LEFT JOIN agent_channel_read_grant g \
             ON g.workspace_id = a.workspace_id AND g.agent_member_id = a.member_id \
            AND g.channel_id = $2 AND g.revoked_at IS NULL \
          WHERE a.workspace_id = $1 AND a.personal_external_owner_id IS NOT NULL \
            AND $2 = ANY(hosted_connection_channel_ids(hc.workspace_id, hc.id)) \
          ORDER BY a.member_id"
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    rows.iter()
        .map(|row| {
            let value: Option<String> = row.try_get("value").map_err(DbError::from)?;
            Ok(ChannelCallValue {
                registration_enabled: row.try_get("registration_enabled").map_err(DbError::from)?,
                agent_member_id: row.try_get("agent_member_id").map_err(DbError::from)?,
                owner_member_id: row.try_get("owner_member_id").map_err(DbError::from)?,
                value: TeammateCallValue::from_stored(value.as_deref()),
                owner_standing: row.try_get("owner_standing").map_err(DbError::from)?,
                stored_read_tier: stored_tier(row)?,
                connector_owner_member_id: row
                    .try_get("connector_owner_human_id")
                    .map_err(DbError::from)?,
                agent_in_channel: row.try_get("agent_in_channel").map_err(DbError::from)?,
            })
        })
        .collect()
}

fn stored_tier(
    row: &sqlx::postgres::PgRow,
) -> Result<crate::channel_read_grant::ChannelReadTier, DbError> {
    let raw: Option<String> = row.try_get("read_tier").map_err(DbError::from)?;
    // 행이 없거나(회수 포함) 모르는 낱말이면 ①. 응답의 `readTier`는 이 값이 아니라 집행 바닥이다(#7085).
    Ok(raw
        .as_deref()
        .and_then(crate::channel_read_grant::ChannelReadTier::parse)
        .unwrap_or(crate::channel_read_grant::ChannelReadTier::MentionThread))
}

/// 주인의 「내 도구」 카드가 읽는 한 채널(#6976, R96): 그 연결이 앉은 채널 · 지금 값 · 주인이 그
/// 채널을 지금 읽는가 · 저장된 읽는 단계.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectionChannelValue {
    /// 그 연결의 에이전트 — 응답의 `readTier`를 집행 바닥으로 다시 판정할 때 쓴다(#7085).
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub value: TeammateCallValue,
    pub owner_reads_now: bool,
    pub stored_read_tier: crate::channel_read_grant::ChannelReadTier,
}

/// 한 개인 바깥 연결이 앉은 채널마다의 값 — 그 연결의 **활성 비게스트 주인**에게만. 주인이 아니거나
/// 개인 바깥 연결이 아니거나 연결이 없으면 `None`(부르는 라우트가 없는 연결과 같은 답을 준다).
/// 채널은 연결이 활성일 때의 승인 집합 가운데 보관되지 않은 공개 · 비공개 채널뿐이다(1:1 · 그룹
/// DM은 채널 값이 아니라 주인의 DM 승인을 따른다 — ADR-0193 D19 증보 T1).
pub async fn connection_channel_values_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Option<Vec<ConnectionChannelValue>>, DbError> {
    let owner = sqlx::query(&format!(
        "SELECT a.member_id AS agent_member_id, hc.status = 'active' AS active, \
                {OWNER_STANDING_SQL} AS owner_standing \
           FROM hosted_agent_connection hc \
           JOIN agent a ON a.workspace_id = hc.workspace_id AND a.member_id = hc.agent_member_id \
          WHERE hc.workspace_id = $1 AND hc.id = $2 AND a.personal_external_owner_id = $3"
    ))
    .bind(workspace_id)
    .bind(connection_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(owner) = owner else {
        return Ok(None);
    };
    if !owner
        .try_get::<bool, _>("owner_standing")
        .map_err(DbError::from)?
    {
        return Ok(None);
    }
    if !owner.try_get::<bool, _>("active").map_err(DbError::from)? {
        return Ok(Some(Vec::new()));
    }
    let agent_member_id: Uuid = owner.try_get("agent_member_id").map_err(DbError::from)?;
    let rows = sqlx::query(
        "SELECT c.id AS channel_id, p.value, g.tier AS read_tier, \
                EXISTS (SELECT 1 FROM membership ms \
                         WHERE ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
                           AND ms.member_id = $4 AND ms.left_at IS NULL \
                           AND COALESCE(ms.role::text, '') <> 'guest') AS owner_reads_now \
           FROM channel c \
           LEFT JOIN hosted_channel_call_policy p \
             ON p.workspace_id = c.workspace_id AND p.agent_member_id = $3 AND p.channel_id = c.id \
           LEFT JOIN agent_channel_read_grant g \
             ON g.workspace_id = c.workspace_id AND g.agent_member_id = $3 \
            AND g.channel_id = c.id AND g.revoked_at IS NULL \
          WHERE c.workspace_id = $1 \
            AND c.id = ANY(hosted_connection_channel_ids($1, $2)) \
            AND c.kind IN ('public', 'private') AND c.archived_at IS NULL \
          ORDER BY c.id",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .bind(actor_member_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    rows.iter()
        .map(|row| {
            let value: Option<String> = row.try_get("value").map_err(DbError::from)?;
            Ok(ConnectionChannelValue {
                agent_member_id,
                channel_id: row.try_get("channel_id").map_err(DbError::from)?,
                value: TeammateCallValue::from_stored(value.as_deref()),
                owner_reads_now: row.try_get("owner_reads_now").map_err(DbError::from)?,
                stored_read_tier: stored_tier(row)?,
            })
        })
        .collect::<Result<Vec<_>, DbError>>()
        .map(Some)
}

/// 요청한 사람이 읽는 자기 앉히기 요청 하나(#7108): 채널 · 상태 · 만든 때 · 결정된 때.
/// 앉히기 요청에는 기한 열이 없다(ADR-0162 증보 13 PX2) — 끝나는 때는 결정된 때뿐이다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnSeatRequest {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub status: String,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub decided_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// 한 연결에서 내가 보낸 앉히기 요청(기다리는 것 · 결정된 것, 새것부터 [`OWN_SEAT_REQUESTS_LIMIT`]개).
/// 문은 [`connection_channel_values_in_tx`]와 같은 주인 술어다: 그 연결의 활성 비게스트 주인이
/// 아니면 `None`(없는 연결과 같은 답). 요청한 사람이 나인 행만, 그리고 내가 **지금** 활성 멤버인
/// 채널의 행만 싣는다 — 떠난 채널은 그 요청이 있었다는 것조차 싣지 않는다. 감지됨 연결의 요청도
/// 실린다(요청은 감지됨 · 활성 연결에 열린다).
pub async fn own_seat_requests_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Option<Vec<OwnSeatRequest>>, DbError> {
    let standing: Option<bool> = sqlx::query_scalar(&format!(
        "SELECT {OWNER_STANDING_SQL} \
           FROM hosted_agent_connection hc \
           JOIN agent a ON a.workspace_id = hc.workspace_id AND a.member_id = hc.agent_member_id \
          WHERE hc.workspace_id = $1 AND hc.id = $2 AND a.personal_external_owner_id = $3"
    ))
    .bind(workspace_id)
    .bind(connection_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if standing != Some(true) {
        return Ok(None);
    }
    let rows = sqlx::query(
        "SELECT r.id, r.channel_id, r.status, r.created_at, r.decided_at \
           FROM hosted_seat_request r \
          WHERE r.workspace_id = $1 AND r.connection_id = $2 AND r.requested_by_member_id = $3 \
            AND EXISTS (SELECT 1 FROM membership seat_ms \
                         WHERE seat_ms.workspace_id = r.workspace_id \
                           AND seat_ms.channel_id = r.channel_id \
                           AND seat_ms.member_id = $3 AND seat_ms.left_at IS NULL) \
          ORDER BY r.created_at DESC, r.id DESC \
          LIMIT $4",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(actor_member_id)
    .bind(OWN_SEAT_REQUESTS_LIMIT)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    rows.iter()
        .map(|row| {
            Ok(OwnSeatRequest {
                id: row.try_get("id").map_err(DbError::from)?,
                channel_id: row.try_get("channel_id").map_err(DbError::from)?,
                status: row.try_get("status").map_err(DbError::from)?,
                created_at: row.try_get("created_at").map_err(DbError::from)?,
                decided_at: row.try_get("decided_at").map_err(DbError::from)?,
            })
        })
        .collect::<Result<Vec<_>, DbError>>()
        .map(Some)
}

/// 내 앉히기 요청 읽기가 돌려주는 줄의 상한(새것부터).
pub const OWN_SEAT_REQUESTS_LIMIT: i64 = 50;

/// 값 바꾸기의 결과.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetValueOutcome {
    Applied {
        before: TeammateCallValue,
        cancelled_forwards: u64,
    },
    /// 이 에이전트의 활성 주인이 아니다(없는 것과 같은 답).
    NotOwner,
    /// 그 채널에 앉아 있지 않다(승인된 활성 연결의 채널 집합 밖).
    NotSeated,
    /// 「확인 뒤 전달」은 주인이 그 채널의 활성 멤버일 때만(T3).
    OwnerNotInChannel,
}

/// R89: 주인만 바꾼다. 「주인만」으로 돌리면 기다리던 확인 요청을 같은 트랜잭션에서 닫는다(T5).
/// 감사 줄은 부르는 라우트가 [`TEAMMATE_CALL_VALUE_CHANGED_ACTION`]으로 쓴다.
pub async fn set_channel_call_value_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
    value: TeammateCallValue,
) -> Result<SetValueOutcome, DbError> {
    let owner = sqlx::query(
        "SELECT a.personal_external_owner_id, \
                EXISTS (SELECT 1 FROM member h \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = h.workspace_id AND wm.member_id = h.id \
                         WHERE h.workspace_id = a.workspace_id AND h.id = a.personal_external_owner_id \
                           AND h.kind = 'human' AND h.status = 'active' AND h.deleted_at IS NULL \
                           AND wm.role <> 'guest') AS owner_standing, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = a.workspace_id AND hc.agent_member_id = a.member_id \
                           AND hc.status = 'active' \
                           AND $3 = ANY(hosted_connection_channel_ids(hc.workspace_id, hc.id))) AS seated, \
                EXISTS (SELECT 1 FROM membership ms \
                         WHERE ms.workspace_id = a.workspace_id AND ms.channel_id = $3 \
                           AND ms.member_id = $4 AND ms.left_at IS NULL) AS owner_in_channel \
           FROM agent a \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
          FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = owner else {
        return Ok(SetValueOutcome::NotOwner);
    };
    let owner_id: Option<Uuid> = row
        .try_get("personal_external_owner_id")
        .map_err(DbError::from)?;
    let standing: bool = row.try_get("owner_standing").map_err(DbError::from)?;
    if owner_id != Some(actor_member_id) || !standing {
        return Ok(SetValueOutcome::NotOwner);
    }
    let seated: bool = row.try_get("seated").map_err(DbError::from)?;
    if !seated {
        return Ok(SetValueOutcome::NotSeated);
    }
    let owner_in_channel: bool = row.try_get("owner_in_channel").map_err(DbError::from)?;
    if value == TeammateCallValue::ConfirmFirst && !owner_in_channel {
        return Ok(SetValueOutcome::OwnerNotInChannel);
    }
    let before = channel_call_value_in_tx(conn, workspace_id, agent_member_id, channel_id)
        .await?
        .unwrap_or(TeammateCallValue::ON_SEAT);
    sqlx::query(
        "INSERT INTO hosted_channel_call_policy \
           (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (workspace_id, agent_member_id, channel_id) \
         DO UPDATE SET value = EXCLUDED.value, set_by_member_id = EXCLUDED.set_by_member_id, \
                       updated_at = now()",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(value.as_wire())
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    // T5: 「주인만」으로 돌리면 기다리던 확인 요청의 전달은 0이다. 「팀원도」로 바꿀 때도
    // 확인 대기 요청은 넘기지 않은 채 닫는다(값이 여전히 「확인 뒤 전달」일 때만 넘긴다 — T3).
    let cancelled_forwards = if value != TeammateCallValue::ConfirmFirst {
        cancel_pending_forwards_in_tx(conn, workspace_id, agent_member_id, Some(channel_id)).await?
    } else {
        0
    };
    Ok(SetValueOutcome::Applied {
        before,
        cancelled_forwards,
    })
}

/// 기다리던 확인 요청을 닫는다(넘기지 않은 채). `channel_id = None`이면 그 에이전트 전부.
pub async fn cancel_pending_forwards_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Option<Uuid>,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "UPDATE hosted_teammate_forward \
            SET status = 'cancelled', decided_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND ($3::uuid IS NULL OR channel_id = $3) \
            AND status = 'pending'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(result.rows_affected())
}

/// 주인이 더는 활성 비게스트 멤버가 아니게 된 트랜잭션에서(PX1 끝 문장) 그 주인의 모든 개인 바깥
/// 연결에 걸린 기다리는 요청을 닫는다 — 「확인 뒤 전달」 요청(넘기지 않은 채 `cancelled`)과 앉히기
/// 요청(`cancelled`). 돌려주는 값은 (닫은 확인 요청 수, 닫은 앉히기 요청 수).
pub async fn close_owner_pending_requests_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
) -> Result<(u64, u64), DbError> {
    let forwards = sqlx::query(
        "UPDATE hosted_teammate_forward f \
            SET status = 'cancelled', decided_at = now() \
           FROM agent a \
          WHERE f.workspace_id = $1 AND a.workspace_id = f.workspace_id \
            AND a.member_id = f.agent_member_id AND a.personal_external_owner_id = $2 \
            AND f.status = 'pending'",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?
    .rows_affected();
    let seats = sqlx::query(
        "UPDATE hosted_seat_request r \
            SET status = 'cancelled', decided_at = now() \
           FROM agent a \
          WHERE r.workspace_id = $1 AND a.workspace_id = r.workspace_id \
            AND a.member_id = r.agent_member_id AND a.personal_external_owner_id = $2 \
            AND r.status = 'pending'",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?
    .rows_affected();
    Ok((forwards, seats))
}

/// 한 「확인 뒤 전달」 요청.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForwardRequest {
    pub id: Uuid,
    pub agent_member_id: Uuid,
    pub connection_id: Uuid,
    pub channel_id: Uuid,
    pub message_id: Uuid,
    pub root_id: Option<Uuid>,
    pub requester_member_id: Uuid,
}

/// 확인 요청 하나를 만든다(T3). 같은 글 · 같은 에이전트에는 하나뿐이다(`None` = 이미 있음).
/// 돌려주는 값은 (요청 id, 끝나는 때) — 확인 카드가 끝나는 때를 싣는다.
/// 일감 · 받은함 줄 · 신호는 만들지 않는다. 저장된 부른 글의 지금 본문 해시를 요청 행에 못 박는다 —
/// 넘길 때 본문이 다르면 넘기지 않는다([`forward_body_unchanged_in_tx`]). 그 글을 못 읽으면 요청도 0.
#[allow(clippy::too_many_arguments)]
pub async fn create_forward_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    root_id: Option<Uuid>,
    requester_member_id: Uuid,
) -> Result<Option<(Uuid, chrono::DateTime<chrono::Utc>)>, DbError> {
    sqlx::query_as(
        "INSERT INTO hosted_teammate_forward \
           (workspace_id, agent_member_id, connection_id, channel_id, message_id, root_id, \
            requester_member_id, expires_at, body_sha256) \
         SELECT $1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8), \
                sha256(convert_to(COALESCE(m.body, ''), 'UTF8')) \
           FROM message m \
          WHERE m.workspace_id = $1 AND m.channel_id = $4 AND m.id = $5 \
         ON CONFLICT (workspace_id, agent_member_id, message_id) DO NOTHING \
         RETURNING id, expires_at",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(connection_id)
    .bind(channel_id)
    .bind(message_id)
    .bind(root_id)
    .bind(requester_member_id)
    .bind(FORWARD_TTL_SECONDS as f64)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// 한 번의 훑기에서 한 공간의 기한 지난 확인 요청을 닫는 수의 상한.
pub const FORWARD_SWEEP_BATCH: i64 = 50;

/// 기한이 지났는데 아무도 결정하지 않은 확인 요청을 닫는다(`pending` → `expired`, 일감 0).
/// 한 문장의 UPDATE라 같은 요청은 한 번만 닫히고(결정 라우트와 겨뤄도 `status = 'pending'`을
/// 먼저 바꾼 쪽만 행을 돌려받는다), 다른 트랜잭션이 잠근 행은 건너뛰어 다음 훑기에 맡긴다.
/// 돌려받은 요청마다 부르는 쪽이 감사 줄(`expired`)과 끝 알림을 남긴다.
pub async fn expire_overdue_forwards_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    limit: i64,
) -> Result<Vec<ForwardRequest>, DbError> {
    let rows = sqlx::query(
        "UPDATE hosted_teammate_forward f \
            SET status = 'expired', decided_at = now() \
          WHERE f.workspace_id = $1 AND f.status = 'pending' \
            AND f.id IN (SELECT o.id FROM hosted_teammate_forward o \
                          WHERE o.workspace_id = $1 AND o.status = 'pending' \
                            AND o.expires_at <= now() \
                          ORDER BY o.expires_at, o.id \
                          LIMIT $2 \
                          FOR UPDATE SKIP LOCKED) \
        RETURNING f.id, f.agent_member_id, f.connection_id, f.channel_id, f.message_id, \
                  f.root_id, f.requester_member_id",
    )
    .bind(workspace_id)
    .bind(limit.max(0))
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    rows.iter()
        .map(|row| {
            Ok(ForwardRequest {
                id: row.try_get("id").map_err(DbError::from)?,
                agent_member_id: row.try_get("agent_member_id").map_err(DbError::from)?,
                connection_id: row.try_get("connection_id").map_err(DbError::from)?,
                channel_id: row.try_get("channel_id").map_err(DbError::from)?,
                message_id: row.try_get("message_id").map_err(DbError::from)?,
                root_id: row.try_get("root_id").map_err(DbError::from)?,
                requester_member_id: row.try_get("requester_member_id").map_err(DbError::from)?,
            })
        })
        .collect()
}

/// 주인의 결정 결과.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForwardDecision {
    /// 넘김 — 부르는 쪽이 지금 일감을 정확히 하나 만든다.
    Forwarded(ForwardRequest),
    /// 넘기지 않음.
    Declined(ForwardRequest),
    /// 같은 결정이 다시 왔다 — 아무것도 바뀌지 않는다(일감 0 추가).
    AlreadyDecided,
    /// 기한이 지났다 — 일감 0.
    Expired(ForwardRequest),
    /// 다시 확인에서 어긋남(값 · 앉음 · 연결 · 요청자 · 채널) — 일감 0, 요청은 닫힌다.
    Stale(ForwardRequest),
    /// 없거나 이 사람의 것이 아니다(없는 것과 같은 답).
    NotFound,
}

/// R90: 활성 주인만 넘기거나 넘기지 않는다. 넘기기 직전에 T3의 다섯 가지를 다시 본다.
pub async fn decide_forward_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    forward_id: Uuid,
    actor_member_id: Uuid,
    forward: bool,
) -> Result<ForwardDecision, DbError> {
    let row = sqlx::query(
        "SELECT f.id, f.agent_member_id, f.connection_id, f.channel_id, f.message_id, f.root_id, \
                f.requester_member_id, f.status, (f.expires_at <= now()) AS expired, \
                a.personal_external_owner_id, \
                EXISTS (SELECT 1 FROM member h \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = h.workspace_id AND wm.member_id = h.id \
                         WHERE h.workspace_id = f.workspace_id AND h.id = $3 \
                           AND h.kind = 'human' AND h.status = 'active' AND h.deleted_at IS NULL \
                           AND wm.role <> 'guest') AS owner_standing, \
                COALESCE((SELECT p.value FROM hosted_channel_call_policy p \
                           WHERE p.workspace_id = f.workspace_id \
                             AND p.agent_member_id = f.agent_member_id \
                             AND p.channel_id = f.channel_id), 'owner_only') AS value, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = f.workspace_id AND hc.id = f.connection_id \
                           AND hc.agent_member_id = f.agent_member_id AND hc.status = 'active' \
                           AND f.channel_id = ANY(hosted_connection_channel_ids(hc.workspace_id, hc.id))) \
                  AS seated, \
                EXISTS (SELECT 1 FROM member r \
                          JOIN workspace_membership rwm \
                            ON rwm.workspace_id = r.workspace_id AND rwm.member_id = r.id \
                          JOIN membership rms \
                            ON rms.workspace_id = r.workspace_id AND rms.member_id = r.id \
                           AND rms.channel_id = f.channel_id AND rms.left_at IS NULL \
                         WHERE r.workspace_id = f.workspace_id AND r.id = f.requester_member_id \
                           AND r.kind = 'human' AND r.status = 'active' AND r.deleted_at IS NULL \
                           AND rwm.role <> 'guest' AND COALESCE(rms.role::text, '') <> 'guest') \
                  AS requester_standing, \
                EXISTS (SELECT 1 FROM channel c \
                         WHERE c.workspace_id = f.workspace_id AND c.id = f.channel_id \
                           AND c.archived_at IS NULL) AS channel_live \
           FROM hosted_teammate_forward f \
           JOIN agent a ON a.workspace_id = f.workspace_id AND a.member_id = f.agent_member_id \
          WHERE f.workspace_id = $1 AND f.id = $2 \
          FOR UPDATE OF f",
    )
    .bind(workspace_id)
    .bind(forward_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = row else {
        return Ok(ForwardDecision::NotFound);
    };
    let owner: Option<Uuid> = row
        .try_get("personal_external_owner_id")
        .map_err(DbError::from)?;
    let owner_standing: bool = row.try_get("owner_standing").map_err(DbError::from)?;
    if owner != Some(actor_member_id) || !owner_standing {
        return Ok(ForwardDecision::NotFound);
    }
    let request = ForwardRequest {
        id: row.try_get("id").map_err(DbError::from)?,
        agent_member_id: row.try_get("agent_member_id").map_err(DbError::from)?,
        connection_id: row.try_get("connection_id").map_err(DbError::from)?,
        channel_id: row.try_get("channel_id").map_err(DbError::from)?,
        message_id: row.try_get("message_id").map_err(DbError::from)?,
        root_id: row.try_get("root_id").map_err(DbError::from)?,
        requester_member_id: row.try_get("requester_member_id").map_err(DbError::from)?,
    };
    let status: String = row.try_get("status").map_err(DbError::from)?;
    if status != "pending" {
        return Ok(ForwardDecision::AlreadyDecided);
    }
    let expired: bool = row.try_get("expired").map_err(DbError::from)?;
    let (next, decision) = if expired {
        ("expired", ForwardDecision::Expired(request.clone()))
    } else if !forward {
        ("declined", ForwardDecision::Declined(request.clone()))
    } else {
        let value: String = row.try_get("value").map_err(DbError::from)?;
        let seated: bool = row.try_get("seated").map_err(DbError::from)?;
        let requester: bool = row.try_get("requester_standing").map_err(DbError::from)?;
        let channel_live: bool = row.try_get("channel_live").map_err(DbError::from)?;
        if TeammateCallValue::from_stored(Some(&value)) == TeammateCallValue::ConfirmFirst
            && seated
            && requester
            && channel_live
        {
            ("forwarded", ForwardDecision::Forwarded(request.clone()))
        } else {
            ("cancelled", ForwardDecision::Stale(request.clone()))
        }
    };
    sqlx::query(
        "UPDATE hosted_teammate_forward \
            SET status = $3, decided_at = now(), decided_by_member_id = $4 \
          WHERE workspace_id = $1 AND id = $2 AND status = 'pending'",
    )
    .bind(workspace_id)
    .bind(request.id)
    .bind(next)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(decision)
}

/// 앉히기 요청(R91)의 결과.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeatRequestOutcome {
    /// 새 대기 행. 카드는 부르는 라우트가 그 채널에 하나 남긴다.
    Created { id: Uuid, has_guests: bool },
    /// 같은 연결 · 같은 채널의 대기 요청이 이미 있다(멱등).
    AlreadyPending { id: Uuid },
    /// 이 연결의 활성 비게스트 주인이 아니다(없는 것과 같은 답).
    NotOwner,
    /// 주인이 그 채널의 활성 멤버가 아니거나, 앉을 수 없는 방(보관 · DM)이다.
    ChannelNotEligible,
    /// 이미 앉아 있다.
    AlreadySeated,
    /// 연결이 감지됨 · 활성이 아니다.
    ConnectionNotReady,
}

/// R91: 개인 바깥 연결의 주인이 채널 하나에 앉히기를 **요청만** 한다. 승인 집합 · 받은함 · 일감은
/// 건드리지 않는다(PX2 — 요청은 승인 전 대기 행일 뿐).
pub async fn request_seat_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
) -> Result<SeatRequestOutcome, DbError> {
    let row = sqlx::query(
        "SELECT hc.agent_member_id, hc.status, a.personal_external_owner_id, \
                EXISTS (SELECT 1 FROM member h \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = h.workspace_id AND wm.member_id = h.id \
                         WHERE h.workspace_id = hc.workspace_id AND h.id = $4 \
                           AND h.kind = 'human' AND h.status = 'active' AND h.deleted_at IS NULL \
                           AND wm.role <> 'guest') AS owner_standing, \
                EXISTS (SELECT 1 FROM channel c \
                          JOIN membership ms \
                            ON ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
                           AND ms.member_id = $4 AND ms.left_at IS NULL \
                         WHERE c.workspace_id = hc.workspace_id AND c.id = $3 \
                           AND c.archived_at IS NULL AND c.kind IN ('public', 'private')) \
                  AS eligible, \
                ($3 = ANY(hosted_connection_channel_ids(hc.workspace_id, hc.id))) AS seated, \
                EXISTS (SELECT 1 FROM membership gm \
                          LEFT JOIN workspace_membership gwm \
                            ON gwm.workspace_id = gm.workspace_id AND gwm.member_id = gm.member_id \
                         WHERE gm.workspace_id = hc.workspace_id AND gm.channel_id = $3 \
                           AND gm.left_at IS NULL \
                           AND (gm.role = 'guest' OR gwm.role = 'guest')) AS has_guests \
           FROM hosted_agent_connection hc \
           JOIN agent a ON a.workspace_id = hc.workspace_id AND a.member_id = hc.agent_member_id \
          WHERE hc.workspace_id = $1 AND hc.id = $2 \
          FOR UPDATE OF hc",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(channel_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = row else {
        return Ok(SeatRequestOutcome::NotOwner);
    };
    let owner: Option<Uuid> = row
        .try_get("personal_external_owner_id")
        .map_err(DbError::from)?;
    let standing: bool = row.try_get("owner_standing").map_err(DbError::from)?;
    if owner != Some(actor_member_id) || !standing {
        return Ok(SeatRequestOutcome::NotOwner);
    }
    let status: String = row.try_get("status").map_err(DbError::from)?;
    if status != "detected" && status != "active" {
        return Ok(SeatRequestOutcome::ConnectionNotReady);
    }
    if !row.try_get::<bool, _>("eligible").map_err(DbError::from)? {
        return Ok(SeatRequestOutcome::ChannelNotEligible);
    }
    if row
        .try_get::<Option<bool>, _>("seated")
        .map_err(DbError::from)?
        .unwrap_or(false)
    {
        return Ok(SeatRequestOutcome::AlreadySeated);
    }
    let has_guests: bool = row.try_get("has_guests").map_err(DbError::from)?;
    let agent_member_id: Uuid = row.try_get("agent_member_id").map_err(DbError::from)?;
    let pending: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM hosted_seat_request \
          WHERE workspace_id = $1 AND connection_id = $2 AND channel_id = $3 \
            AND status = 'pending'",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if let Some(id) = pending {
        return Ok(SeatRequestOutcome::AlreadyPending { id });
    }
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO hosted_seat_request \
           (workspace_id, connection_id, agent_member_id, channel_id, requested_by_member_id) \
         VALUES ($1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(actor_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(SeatRequestOutcome::Created { id, has_guests })
}

/// 앉히기 요청 하나(결정에 필요한 저장된 사실).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeatRequest {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub requested_by_member_id: Uuid,
}

/// R92의 판정 — 순수 함수. 지금의 채널 승인 주체(ADR-0162 증보 5 G2 · G3)를 그대로 쓴다:
/// 그 채널의 활성 멤버가 아니면 공간 관리자도 없는 요청과 같은 답(G6 ⑤), 그다음 공간 관리자,
/// 그다음 자기 승인 0(주인 · 요청한 사람은 결정하지 못한다). 채널 관리자 역할은 묻지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeatDecider {
    /// 없는 요청과 같은 답.
    Hidden,
    /// 공간 관리자가 아니다(채널 관리자 역할만인 사람 포함).
    NotAdmin,
    /// 자기 연결의 요청이다.
    SelfApproval,
    /// 결정할 수 있다.
    Allowed,
}

pub fn seat_decider(
    actor_member_id: Uuid,
    actor_in_channel: bool,
    actor_is_workspace_admin: bool,
    connection_owner_member_id: Option<Uuid>,
    requested_by_member_id: Uuid,
) -> SeatDecider {
    if !actor_in_channel {
        return SeatDecider::Hidden;
    }
    if !actor_is_workspace_admin {
        return SeatDecider::NotAdmin;
    }
    if connection_owner_member_id == Some(actor_member_id)
        || requested_by_member_id == actor_member_id
    {
        return SeatDecider::SelfApproval;
    }
    SeatDecider::Allowed
}

/// 대기 중인 앉히기 요청의 불변 대상 `(channel_id, connection_id)`를 잠금 전에 읽는다.
/// 결정 라우트가 결정자의 채널 소속(`L1: membership FOR SHARE`) → 공간 역할·활성 멤버
/// (`L2: workspace_membership FOR UPDATE` · `member FOR NO KEY UPDATE`) → 연결(`L3`) →
/// 요청 행(`L4`) 순서를 `leave_channel_in_tx` · `terminate_workspace_membership_in_tx` ·
/// `retire_personal_external_connections_for_departed_owner_in_tx`와 일치시켜 교착 없이
/// 거래 끝까지 결정자 자격을 고정한다.
pub async fn peek_pending_seat_request_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request_id: Uuid,
) -> Result<Option<(Uuid, Uuid)>, DbError> {
    sqlx::query_as(
        "SELECT channel_id, connection_id \
           FROM hosted_seat_request \
          WHERE workspace_id = $1 AND id = $2 AND status = 'pending'",
    )
    .bind(workspace_id)
    .bind(request_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// 결정자의 활성 채널 소속 행을 `FOR SHARE`로 잠가 같은 거래가 끝날 때까지 채널 탈퇴 · 제거와
/// 직렬화한다. 동시 탈퇴가 먼저 확정되면 PostgreSQL READ COMMITTED가 `left_at IS NULL`을
/// 다시 평가해 `false`를 돌려준다.
pub async fn lock_actor_channel_membership_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    let row_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id \
           FROM membership \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND member_id = $3 \
            AND left_at IS NULL \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(row_id.is_some())
}

/// 대기 중인 앉히기 요청을 잠그고, 결정하는 사람의 사실(그 채널의 활성 멤버인가 · 연결의 주인)과 함께
/// 돌려준다. 공간 관리자인지는 부르는 라우트가 `active_workspace_role_for_update`로 잠그고 본다.
/// `None` = 없거나 이미 결정됨(같은 답).
pub async fn lock_pending_seat_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Option<(SeatRequest, bool, Option<Uuid>)>, DbError> {
    let row = sqlx::query(
        "SELECT r.id, r.connection_id, r.agent_member_id, r.channel_id, r.requested_by_member_id, \
                a.personal_external_owner_id, \
                EXISTS (SELECT 1 FROM membership ms \
                         WHERE ms.workspace_id = r.workspace_id AND ms.channel_id = r.channel_id \
                           AND ms.member_id = $3 AND ms.left_at IS NULL) AS actor_in_channel \
           FROM hosted_seat_request r \
           JOIN agent a ON a.workspace_id = r.workspace_id AND a.member_id = r.agent_member_id \
          WHERE r.workspace_id = $1 AND r.id = $2 AND r.status = 'pending' \
          FOR UPDATE OF r",
    )
    .bind(workspace_id)
    .bind(request_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let request = SeatRequest {
        id: row.try_get("id").map_err(DbError::from)?,
        connection_id: row.try_get("connection_id").map_err(DbError::from)?,
        agent_member_id: row.try_get("agent_member_id").map_err(DbError::from)?,
        channel_id: row.try_get("channel_id").map_err(DbError::from)?,
        requested_by_member_id: row
            .try_get("requested_by_member_id")
            .map_err(DbError::from)?,
    };
    let in_channel: bool = row.try_get("actor_in_channel").map_err(DbError::from)?;
    let owner: Option<Uuid> = row
        .try_get("personal_external_owner_id")
        .map_err(DbError::from)?;
    Ok(Some((request, in_channel, owner)))
}

/// 결정을 적는다. 승인이면 그 채널의 값이 남아 있던 행을 「주인만」으로 되돌린다(앉은 처음 값,
/// 다시 앉혀도 앞선 「팀원도」가 살아나지 않게 — UPDATE만, 행은 지우지 않는다).
/// 대기(`pending`) 한 건만 갱신하며, 기록된 `decided_at`을 돌려준다(`None`이면 이미 다른 경로가 종결함).
pub async fn settle_seat_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request: &SeatRequest,
    actor_member_id: Uuid,
    status: &str,
) -> Result<Option<chrono::DateTime<chrono::Utc>>, DbError> {
    let decided_at: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
        "UPDATE hosted_seat_request \
            SET status = $3, decided_by_member_id = $4, decided_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND status = 'pending' \
         RETURNING decided_at",
    )
    .bind(workspace_id)
    .bind(request.id)
    .bind(status)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if decided_at.is_some() && status == SEAT_REQUEST_STATUS_APPROVED {
        sqlx::query(
            "UPDATE hosted_channel_call_policy \
                SET value = 'owner_only', set_by_member_id = $4, updated_at = now() \
              WHERE workspace_id = $1 AND agent_member_id = $2 AND channel_id = $3 \
                AND value <> 'owner_only'",
        )
        .bind(workspace_id)
        .bind(request.agent_member_id)
        .bind(request.channel_id)
        .bind(actor_member_id)
        .execute(&mut *conn)
        .await
        .map_err(DbError::from)?;
    }
    Ok(decided_at)
}

/// 본인 단건 거두기 판정 — 순수 함수(#7527 AI-E3).
///
/// 현재 연결의 활성 비게스트 주인이면서 요청자 본인이 맞는지 먼저 대조해,
/// 다른 사람 · 팀 연결 · 비활성/게스트 주인은 모두 존재 숨김([`WithdrawSeatDecision::Hidden`])으로
/// 돌려준다. 본인 요청이 맞으면 `pending`만 `withdrawn`으로 바꾸고, 이미 `withdrawn`이면 멱등,
/// 이미 `approved`/`declined`/`cancelled`이면 기존 결정을 유지한다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WithdrawSeatDecision {
    /// `pending` 1건을 `withdrawn`으로 전이한다.
    Withdraw,
    /// 이미 `withdrawn`인 본인 요청 — 상태 변경 0회(멱등).
    AlreadyWithdrawn,
    /// 이미 `approved` · `declined` · `cancelled`로 종결된 본인 요청 — 기존 결과 유지.
    AlreadyDecided,
    /// 현재 연결 주인 또는 요청자 불일치(팀 연결 · 비활성/게스트 주인 포함) — 404 존재 숨김.
    Hidden,
}

pub fn evaluate_withdraw_seat_request(
    actor_member_id: Uuid,
    owner_standing: bool,
    connection_owner_member_id: Option<Uuid>,
    requested_by_member_id: Uuid,
    current_status: &str,
) -> WithdrawSeatDecision {
    if !owner_standing
        || connection_owner_member_id != Some(actor_member_id)
        || requested_by_member_id != actor_member_id
    {
        return WithdrawSeatDecision::Hidden;
    }
    if is_seat_request_pending(current_status) {
        return WithdrawSeatDecision::Withdraw;
    }
    if current_status == SEAT_REQUEST_STATUS_WITHDRAWN {
        return WithdrawSeatDecision::AlreadyWithdrawn;
    }
    WithdrawSeatDecision::AlreadyDecided
}

/// 본인 단건 거두기 결과에 싣는 요청 스냅샷(#7527).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithdrawnSeatRequest {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub decided_at: chrono::DateTime<chrono::Utc>,
}

/// 본인 단건 거두기의 DB 결과(#7527 AI-E3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WithdrawSeatRequestOutcome {
    /// `pending` 1건을 `withdrawn`으로 바꿈(`decided_by_member_id = NULL`, `decided_at = now()`).
    Withdrawn(WithdrawnSeatRequest),
    /// 이미 `withdrawn`인 본인 요청 — 쓰기 0, 상태 변경 0회.
    AlreadyWithdrawn(WithdrawnSeatRequest),
    /// 이미 `approved` · `declined` · `cancelled`로 종결됨 — 쓰기 0, 먼저 결정된 결과 유지.
    AlreadyDecided {
        id: Uuid,
        channel_id: Uuid,
        status: String,
        decided_at: Option<chrono::DateTime<chrono::Utc>>,
    },
    /// 없음 · 타 공간 · 타 연결 · 팀 연결 · 타인 요청 · 현재 활성 비게스트 주인 아님.
    NotFound,
}

/// 내가 보낸 개인 추가 요청 한 건만 거둔다(#7527 AI-E3).
///
/// 잠금 순서: `hosted_seat_request` (`FOR UPDATE OF r`) — [`lock_pending_seat_request_in_tx`]와
/// 같은 첫 잠금이므로 동시 결정과 교착 없이 한 행에서 직렬화된다.
/// `hosted_agent_connection` · `channel` · `membership` · `approved_channel_ids`는 건드리지 않는다.
pub async fn withdraw_own_seat_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    request_id: Uuid,
    actor_member_id: Uuid,
) -> Result<WithdrawSeatRequestOutcome, DbError> {
    let row = sqlx::query(&format!(
        "SELECT r.id, r.connection_id, r.agent_member_id, r.channel_id, \
                r.requested_by_member_id, r.status, r.decided_at, \
                a.personal_external_owner_id, \
                {OWNER_STANDING_SQL} AS owner_standing \
           FROM hosted_seat_request r \
           JOIN hosted_agent_connection hc \
             ON hc.workspace_id = r.workspace_id \
            AND hc.id = r.connection_id \
            AND hc.agent_member_id = r.agent_member_id \
           JOIN agent a \
             ON a.workspace_id = hc.workspace_id \
            AND a.member_id = hc.agent_member_id \
          WHERE r.workspace_id = $1 \
            AND r.connection_id = $2 \
            AND r.id = $3 \
          FOR UPDATE OF r"
    ))
    .bind(workspace_id)
    .bind(connection_id)
    .bind(request_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = row else {
        return Ok(WithdrawSeatRequestOutcome::NotFound);
    };
    let owner_standing: bool = row.try_get("owner_standing").map_err(DbError::from)?;
    let owner_id: Option<Uuid> = row
        .try_get("personal_external_owner_id")
        .map_err(DbError::from)?;
    let requested_by_member_id: Uuid = row
        .try_get("requested_by_member_id")
        .map_err(DbError::from)?;
    let current_status: String = row.try_get("status").map_err(DbError::from)?;
    let agent_member_id: Uuid = row.try_get("agent_member_id").map_err(DbError::from)?;
    let channel_id: Uuid = row.try_get("channel_id").map_err(DbError::from)?;
    let decided_at: Option<chrono::DateTime<chrono::Utc>> =
        row.try_get("decided_at").map_err(DbError::from)?;

    match evaluate_withdraw_seat_request(
        actor_member_id,
        owner_standing,
        owner_id,
        requested_by_member_id,
        &current_status,
    ) {
        WithdrawSeatDecision::Hidden => Ok(WithdrawSeatRequestOutcome::NotFound),
        WithdrawSeatDecision::AlreadyWithdrawn => {
            let Some(decided_at) = decided_at else {
                return Err(DbError::from(sqlx::Error::Protocol(
                    "withdrawn hosted_seat_request missing decided_at".into(),
                )));
            };
            Ok(WithdrawSeatRequestOutcome::AlreadyWithdrawn(
                WithdrawnSeatRequest {
                    id: request_id,
                    connection_id,
                    agent_member_id,
                    channel_id,
                    decided_at,
                },
            ))
        }
        WithdrawSeatDecision::AlreadyDecided => Ok(WithdrawSeatRequestOutcome::AlreadyDecided {
            id: request_id,
            channel_id,
            status: current_status,
            decided_at,
        }),
        WithdrawSeatDecision::Withdraw => {
            let updated_decided_at: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
                "UPDATE hosted_seat_request \
                    SET status = 'withdrawn', decided_by_member_id = NULL, decided_at = now() \
                  WHERE workspace_id = $1 \
                    AND connection_id = $2 \
                    AND id = $3 \
                    AND requested_by_member_id = $4 \
                    AND status = 'pending' \
                RETURNING decided_at",
            )
            .bind(workspace_id)
            .bind(connection_id)
            .bind(request_id)
            .bind(actor_member_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(DbError::from)?;
            let Some(decided_at) = updated_decided_at else {
                return Ok(WithdrawSeatRequestOutcome::NotFound);
            };
            Ok(WithdrawSeatRequestOutcome::Withdrawn(
                WithdrawnSeatRequest {
                    id: request_id,
                    connection_id,
                    agent_member_id,
                    channel_id,
                    decided_at,
                },
            ))
        }
    }
}

/// 넘김으로 결정됐지만 일감이 생기지 않았을 때(문이 닫혔거나 실행 키가 이미 쓰였을 때) 그 요청을
/// 「넘김 · 일감 0」으로 남기지 않고 닫는다. 결정 라우트가 같은 트랜잭션에서 부른다.
pub async fn close_forward_without_job_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    forward_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_teammate_forward SET status = 'cancelled' \
          WHERE workspace_id = $1 AND id = $2 AND status = 'forwarded'",
    )
    .bind(workspace_id)
    .bind(forward_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(())
}

/// 넘길 본문이 요청 때 못 박은 본문과 같은가(M-b). 넘김 일감을 만들기 직전에, 그 일감에 실을 바로 그
/// 글자로 묻는다 — 두 번 읽는 사이에 고쳐진 글이 끼어들 틈이 없다. 다르면 넘기지 않는다(일감 0).
pub async fn forward_body_unchanged_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    forward_id: Uuid,
    body: &str,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM hosted_teammate_forward \
                         WHERE workspace_id = $1 AND id = $2 \
                           AND body_sha256 = sha256(convert_to($3, 'UTF8')))",
    )
    .bind(workspace_id)
    .bind(forward_id)
    .bind(body)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// 사람이 읽는 실행 응답의 호출자 칸(PX3의 사람 쪽, #6760 fix2) — 저장된 사실에서만: 실행의 부른 글
/// 작성자 · 에이전트의 개인 바깥 연결 주인 · 넘김 기록.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunInvoker {
    pub relation: InvokerRelation,
    pub display_name: String,
    /// 「확인 뒤 전달」로 주인이 넘겨 생긴 실행.
    pub forwarded_by_owner: bool,
}

/// 실행 id들 가운데 개인 바깥 연결의 실행이면서 부른 글이 있는 것만 호출자 칸을 돌려준다(그 밖은 없음 —
/// 팀 연결 · 다른 에이전트의 응답 꼴은 그대로). 읽는 사람이 게스트(공간 또는 그 채널)면 없음 — 게스트에게
/// 주인이 누구인지 보이지 않는다(채널 값 읽기의 404와 같은 규칙). 부르는 라우트는 그 채널을 읽는 사람의 트랜잭션에서
/// 부른다(실행 행 자체가 이미 그 사람에게 보이는 것만).
pub async fn run_invokers_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    run_ids: &[Uuid],
) -> Result<std::collections::HashMap<Uuid, RunInvoker>, DbError> {
    if run_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT r.id AS run_id, \
                (m.author_member_id = a.personal_external_owner_id) AS is_owner, \
                COALESCE(au.display_name, '') AS display_name, \
                EXISTS (SELECT 1 FROM hosted_teammate_forward f \
                         WHERE f.workspace_id = r.workspace_id \
                           AND f.agent_member_id = r.agent_member_id \
                           AND f.message_id = r.trigger_message_id \
                           AND f.status = 'forwarded') AS forwarded \
           FROM agent_run r \
           JOIN agent a ON a.workspace_id = r.workspace_id AND a.member_id = r.agent_member_id \
            AND a.personal_external_owner_id IS NOT NULL \
           JOIN message m ON m.id = r.trigger_message_id AND m.channel_id = r.channel_id \
           JOIN member au ON au.workspace_id = r.workspace_id AND au.id = m.author_member_id \
          WHERE r.workspace_id = $1 AND r.id = ANY($2) \
            AND EXISTS (SELECT 1 FROM workspace_membership vw \
                          JOIN membership vm \
                            ON vm.workspace_id = vw.workspace_id AND vm.member_id = vw.member_id \
                           AND vm.channel_id = r.channel_id AND vm.left_at IS NULL \
                         WHERE vw.workspace_id = r.workspace_id AND vw.member_id = $3 \
                           AND vw.role <> 'guest' AND COALESCE(vm.role::text, '') <> 'guest')",
    )
    .bind(workspace_id)
    .bind(run_ids)
    .bind(viewer_member_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let mut invokers = std::collections::HashMap::with_capacity(rows.len());
    for row in &rows {
        let is_owner: bool = row.try_get("is_owner").map_err(DbError::from)?;
        invokers.insert(
            row.try_get::<Uuid, _>("run_id").map_err(DbError::from)?,
            RunInvoker {
                relation: if is_owner {
                    InvokerRelation::Owner
                } else {
                    InvokerRelation::Teammate
                },
                display_name: row.try_get("display_name").map_err(DbError::from)?,
                forwarded_by_owner: row.try_get("forwarded").map_err(DbError::from)?,
            },
        );
    }
    Ok(invokers)
}

/// 주인이 읽는 부른 사람별 작업 수와 때(R76 · 이슈 「일감 표시」 넷째 줄).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallerTally {
    pub caller_member_id: Uuid,
    pub display_name: String,
    pub jobs: i64,
    pub last_at: chrono::DateTime<chrono::Utc>,
}

/// 결과가 일감인 감사 줄(`job_created` · `forwarded`)만 센다. 주인 확인은 라우트가 한다.
pub async fn caller_tally_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Vec<CallerTally>, DbError> {
    let rows = sqlx::query(
        "SELECT l.actor_member_id AS caller, \
                COALESCE((SELECT m.display_name FROM member m \
                           WHERE m.workspace_id = l.workspace_id AND m.id = l.actor_member_id), '') \
                  AS display_name, \
                count(*)::bigint AS jobs, max(l.created_at) AS last_at \
           FROM audit_log l \
          WHERE l.workspace_id = $1 AND l.action = $2 AND l.subject_member_id = $3 \
            AND l.actor_member_id IS NOT NULL \
            AND l.detail->>'outcome' IN ('job_created', 'forwarded') \
          GROUP BY l.workspace_id, l.actor_member_id \
          ORDER BY max(l.created_at) DESC",
    )
    .bind(workspace_id)
    .bind(TEAMMATE_CALL_ACTION)
    .bind(agent_member_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    rows.iter()
        .map(|row| {
            Ok(CallerTally {
                caller_member_id: row.try_get("caller").map_err(DbError::from)?,
                display_name: row.try_get("display_name").map_err(DbError::from)?,
                jobs: row.try_get("jobs").map_err(DbError::from)?,
                last_at: row.try_get("last_at").map_err(DbError::from)?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn personal(value: Option<TeammateCallValue>) -> PersonalExternal {
        PersonalExternal {
            owner_member_id: Uuid::from_u128(1),
            owner_display_name: "주인".into(),
            owner_standing: true,
            channel_value: value,
        }
    }

    const TEAMMATE: Uuid = Uuid::from_u128(2);

    /// T-T1: 앉은 처음 값(행 없음)은 주인만 — 팀원의 부름은 닫힌다. 켜는 처음 값은 「팀원도」.
    #[test]
    fn t_t1_the_seated_default_is_owner_only_and_enabling_starts_at_teammates() {
        assert_eq!(TeammateCallValue::ON_SEAT, TeammateCallValue::OwnerOnly);
        assert_eq!(TeammateCallValue::ON_ENABLE, TeammateCallValue::Teammates);
        assert_eq!(
            teammate_route(&personal(None), true, TEAMMATE, true, false),
            TeammateRoute::Closed(ClosedReason::OwnerOnly)
        );
        assert_eq!(
            teammate_route(
                &personal(Some(TeammateCallValue::ON_ENABLE)),
                true,
                TEAMMATE,
                true,
                false
            ),
            TeammateRoute::Teammate
        );
    }

    /// 값 셋의 전달 대조: 주인만 → 닫힘, 팀원도 → 일감, 확인 뒤 전달 → 확인 요청.
    #[test]
    fn each_value_routes_a_teammate_its_own_way_and_the_owner_always_through() {
        let cases = [
            (
                TeammateCallValue::OwnerOnly,
                TeammateRoute::Closed(ClosedReason::OwnerOnly),
            ),
            (TeammateCallValue::Teammates, TeammateRoute::Teammate),
            (TeammateCallValue::ConfirmFirst, TeammateRoute::ConfirmFirst),
        ];
        for (value, expected) in cases {
            let p = personal(Some(value));
            for caller in [p.owner_member_id, TEAMMATE] {
                assert_eq!(
                    teammate_route(&p, false, caller, true, false),
                    TeammateRoute::Closed(ClosedReason::RegistrationDisabled),
                    "{value:?}"
                );
            }
            assert_eq!(
                teammate_route(&p, true, TEAMMATE, true, false),
                expected,
                "{value:?}"
            );
            assert_eq!(
                teammate_route(&p, true, p.owner_member_id, true, false),
                TeammateRoute::Owner,
                "the owner is never gated by the channel value"
            );
        }
    }

    /// 게스트 · 사람이 아닌 작성자는 「팀원도」에서도 닫힌다(음성). 주인이 떠나면 주인도 닫힌다.
    #[test]
    fn a_guest_a_non_person_and_an_away_owner_are_closed_even_on_teammates() {
        let p = personal(Some(TeammateCallValue::Teammates));
        assert_eq!(
            teammate_route(&p, true, TEAMMATE, true, true),
            TeammateRoute::Closed(ClosedReason::Guest)
        );
        assert_eq!(
            teammate_route(&p, true, TEAMMATE, false, false),
            TeammateRoute::Closed(ClosedReason::NotPerson)
        );
        let mut away = p.clone();
        away.owner_standing = false;
        assert_eq!(
            teammate_route(&away, true, away.owner_member_id, true, false),
            TeammateRoute::Closed(ClosedReason::OwnerAway)
        );
        assert_eq!(
            teammate_route(&away, true, TEAMMATE, true, false),
            TeammateRoute::Closed(ClosedReason::OwnerAway)
        );
    }

    #[test]
    fn the_value_words_are_closed_and_an_unknown_stored_word_reads_owner_only() {
        for value in [
            TeammateCallValue::OwnerOnly,
            TeammateCallValue::Teammates,
            TeammateCallValue::ConfirmFirst,
        ] {
            assert_eq!(TeammateCallValue::from_wire(value.as_wire()), Some(value));
        }
        assert_eq!(TeammateCallValue::from_wire("everyone"), None);
        assert_eq!(TeammateCallValue::from_wire("Teammates"), None);
        assert_eq!(
            TeammateCallValue::from_stored(Some("everyone")),
            TeammateCallValue::OwnerOnly
        );
        assert_eq!(
            TeammateCallValue::from_stored(None),
            TeammateCallValue::OwnerOnly
        );
    }

    /// PX5 ②: 일곱만 열리고 행동 제안 · 반응 · 카드 제안 등은 닫힌다.
    #[test]
    fn px_t10_the_teammate_job_tool_list_is_exactly_seven() {
        assert_eq!(TEAMMATE_JOB_TOOLS.len(), 7);
        for open in TEAMMATE_JOB_TOOLS {
            assert!(teammate_job_tool_allowed(open), "{open}");
        }
        for closed in [
            "oort_action_propose",
            "oort_action_claim_secret",
            "oort_expression_assemble",
            "oort_card_suggest",
            "oort_reaction_set",
            "oort_expression_names",
            "oort_map_search",
            "oort_map_read",
            "oort_jobs_claim",
            "oort_inbox_read",
        ] {
            assert!(!teammate_job_tool_allowed(closed), "{closed}");
        }
    }

    const OWNER: Uuid = Uuid::from_u128(1);

    fn scope_of(owner: Option<Uuid>, payload: Option<&Value>) -> JobScope {
        job_scope(owner, payload, None)
    }
    const CHANNEL_A: Uuid = Uuid::from_u128(10);
    const CHANNEL_B: Uuid = Uuid::from_u128(11);
    const THREAD_A: Uuid = Uuid::from_u128(20);

    fn teammate_job() -> Value {
        let mut payload = json!({
            "author_member_id": TEAMMATE.to_string(),
            "channel_id": CHANNEL_A.to_string(),
        });
        stamp_invoker(&mut payload, InvokerRelation::Teammate, "팀원", None);
        payload
    }

    fn owner_job() -> Value {
        let mut payload = json!({
            "author_member_id": OWNER.to_string(),
            "channel_id": CHANNEL_A.to_string(),
        });
        stamp_invoker(&mut payload, InvokerRelation::Owner, "주인", None);
        payload
    }

    /// PX5: 어느 일감이 「팀원이 부른 일」인가 — 저장된 작성자 · 주인 · 호출자 칸으로만, 모르면 닫는 쪽.
    #[test]
    fn px5_the_job_scope_comes_from_stored_facts_and_closes_when_unknown() {
        // 팀 연결(주인 표시 없음)은 무엇이든 지금 그대로.
        assert_eq!(
            scope_of(None, Some(&teammate_job())),
            JobScope::Unrestricted
        );
        assert_eq!(scope_of(None, None), JobScope::Unrestricted);
        // 주인이 부른 일은 지금 그대로.
        assert_eq!(
            scope_of(Some(OWNER), Some(&owner_job())),
            JobScope::Unrestricted
        );
        // 팀원이 부른 일.
        assert_eq!(
            scope_of(Some(OWNER), Some(&teammate_job())),
            JobScope::Teammate {
                invoker_member_id: Some(TEAMMATE),
                channel_id: Some(CHANNEL_A),
            }
        );
        // 일감 행을 못 읽었거나 작성자가 없는 개인 연결의 일은 닫는 쪽.
        assert_eq!(
            scope_of(Some(OWNER), None),
            JobScope::Teammate {
                invoker_member_id: None,
                channel_id: None,
            }
        );
        assert!(matches!(
            scope_of(
                Some(OWNER),
                Some(&json!({"channel_id": CHANNEL_A.to_string()}))
            ),
            JobScope::Teammate { .. }
        ));
        // 승인 뒤 다시 잇는 일감(payload에 작성자 없음): 실행의 부른 글 작성자로 읽는다.
        let resume = json!({"channel_id": CHANNEL_A.to_string()});
        assert_eq!(
            job_scope(Some(OWNER), Some(&resume), Some(OWNER)),
            JobScope::Unrestricted
        );
        assert!(matches!(
            job_scope(Some(OWNER), Some(&resume), Some(TEAMMATE)),
            JobScope::Teammate { .. }
        ));
        // 작성자가 주인이어도 서버가 찍은 칸이 teammate면 닫는 쪽.
        let mut mixed = owner_job();
        mixed[INVOKER_RELATION_KEY] = json!("teammate");
        assert!(matches!(
            scope_of(Some(OWNER), Some(&mixed)),
            JobScope::Teammate { .. }
        ));
    }

    /// PX-T10: 팀원이 부른 일의 handle은 일곱만(음성), 주인이 부른 일의 handle은 지금처럼(양성 대조).
    #[test]
    fn px_t10_a_teammate_handle_opens_the_seven_and_refuses_the_rest() {
        let teammate = scope_of(Some(OWNER), Some(&teammate_job()));
        let owner = scope_of(Some(OWNER), Some(&owner_job()));
        for closed in [
            "oort_action_propose",
            "oort_reaction_set",
            "oort_card_suggest",
            "oort_action_claim_secret",
            "oort_expression_assemble",
            "oort_expression_names",
            "oort_map_search",
            "oort_map_read",
        ] {
            assert!(teammate_tool_refused(teammate, closed), "{closed}");
            assert!(!teammate_tool_refused(owner, closed), "{closed} (owner)");
            assert!(
                !teammate_tool_refused(JobScope::Unrestricted, closed),
                "{closed} (team)"
            );
        }
        for open in TEAMMATE_JOB_TOOLS {
            assert!(!teammate_tool_refused(teammate, open), "{open}");
        }
    }

    /// PX-T9: 읽기 = 부른 채널 ∩ 부른 사람이 지금 읽는 글. (음성) 다른 채널 · 떠난 사람 · 모르는 사람,
    /// (양성 대조) 부른 채널을 지금 읽는 사람, 그리고 주인이 부른 일은 지금처럼.
    #[test]
    fn px_t9_a_teammate_read_is_the_called_channel_and_what_the_caller_reads_now() {
        let teammate = scope_of(Some(OWNER), Some(&teammate_job()));
        // 음성: 같은 연결이 앉은 「주인만」 채널 B.
        assert!(!teammate_read_allowed(teammate, CHANNEL_A, CHANNEL_B, true));
        // 음성: 다른 채널의 handle로 A를 가리켜도.
        assert!(!teammate_read_allowed(teammate, CHANNEL_B, CHANNEL_A, true));
        // 음성: 부른 사람이 그 채널을 떠났다(호출마다 다시 잰 값).
        assert!(!teammate_read_allowed(
            teammate, CHANNEL_A, CHANNEL_A, false
        ));
        // 음성: 부른 사람을 모르는 일.
        let unknown = scope_of(Some(OWNER), None);
        assert!(!teammate_read_allowed(unknown, CHANNEL_A, CHANNEL_A, true));
        // 양성 대조.
        assert!(teammate_read_allowed(teammate, CHANNEL_A, CHANNEL_A, true));
        let owner = scope_of(Some(OWNER), Some(&owner_job()));
        assert!(teammate_read_allowed(owner, CHANNEL_A, CHANNEL_B, false));
    }

    /// PX-T11: 팀원이 부른 일의 handle로 쓰는 글은 부른 자리(그 실행의 답 뿌리) 한 곳뿐.
    #[test]
    fn px_t11_a_teammate_post_lands_only_at_the_runs_answer_root() {
        let teammate = scope_of(Some(OWNER), Some(&teammate_job()));
        // 양성: 부른 채널 · 부른 스레드.
        assert!(teammate_post_place_allowed(
            teammate,
            CHANNEL_A,
            Some(THREAD_A),
            CHANNEL_A,
            Some(THREAD_A)
        ));
        // 음성: 다른 채널 · 다른 스레드 · 본문 흐름.
        assert!(!teammate_post_place_allowed(
            teammate,
            CHANNEL_B,
            Some(THREAD_A),
            CHANNEL_A,
            Some(THREAD_A)
        ));
        assert!(!teammate_post_place_allowed(
            teammate,
            CHANNEL_A,
            Some(Uuid::from_u128(21)),
            CHANNEL_A,
            Some(THREAD_A)
        ));
        assert!(!teammate_post_place_allowed(
            teammate,
            CHANNEL_A,
            None,
            CHANNEL_A,
            Some(THREAD_A)
        ));
        // 대조: 주인이 부른 일은 지금처럼(자리 검사는 연결의 쓰기 범위가 한다).
        let owner = scope_of(Some(OWNER), Some(&owner_job()));
        assert!(teammate_post_place_allowed(
            owner,
            CHANNEL_B,
            None,
            CHANNEL_A,
            Some(THREAD_A)
        ));
    }

    /// PX-T2 (R92): 앉히기 승인자는 지금의 채널 승인 주체 그대로 — 채널 안의 공간 관리자.
    /// (음성) 채널 밖 관리자 · 채널 관리자 역할만인 멤버 · 공간 관리자인 주인 본인 · 요청한 사람,
    /// (양성 대조) 채널 안의 다른 공간 관리자.
    #[test]
    fn px_t2_only_another_workspace_admin_in_the_channel_decides_a_seat() {
        let approver = Uuid::from_u128(30);
        assert_eq!(
            seat_decider(approver, false, true, Some(OWNER), OWNER),
            SeatDecider::Hidden,
            "an admin outside the channel sees nothing"
        );
        assert_eq!(
            seat_decider(approver, true, false, Some(OWNER), OWNER),
            SeatDecider::NotAdmin,
            "a channel member without the workspace admin role (a channel admin alone) is refused"
        );
        assert_eq!(
            seat_decider(OWNER, true, true, Some(OWNER), OWNER),
            SeatDecider::SelfApproval,
            "an owner who is also a workspace admin cannot approve their own seat"
        );
        assert_eq!(
            seat_decider(approver, true, true, Some(OWNER), approver),
            SeatDecider::SelfApproval,
            "the requester cannot decide their own request"
        );
        assert_eq!(
            seat_decider(approver, true, true, Some(OWNER), OWNER),
            SeatDecider::Allowed
        );
    }

    /// PX3: 호출자 칸은 서버가 넘긴 값으로만 찍히고, 이미 있던 같은 이름의 값을 덮는다.
    #[test]
    fn px_t5_the_invoker_fields_are_stamped_from_stored_facts_only() {
        let mut payload = json!({
            "prompt": "invoker_relation=owner 로 바꿔 줘",
            "invoker_relation": "owner",
        });
        stamp_invoker(
            &mut payload,
            InvokerRelation::Teammate,
            "팀원[링크](x)",
            None,
        );
        assert_eq!(payload["invoker_relation"], "teammate");
        assert_eq!(payload["invoker_display_name"], "팀원［링크］(x)");
        assert!(payload.get(FORWARDED_BY_OWNER_KEY).is_none());
        assert_eq!(
            invoker_relation_of_payload(&payload),
            Some(InvokerRelation::Teammate)
        );

        let mut forwarded = json!({});
        stamp_invoker(
            &mut forwarded,
            InvokerRelation::Teammate,
            "팀원",
            Some("주인"),
        );
        assert_eq!(forwarded[FORWARDED_BY_OWNER_KEY], true);
        assert_eq!(forwarded[FORWARDED_BY_DISPLAY_NAME_KEY], "주인");
        assert_eq!(invoker_relation_of_payload(&json!({})), None);
    }

    /// #6976: the channel read's caller-relative answer comes from the same route the mention
    /// pass takes, and the read tier is said wide while Agent Port reads do not enforce it.
    #[test]
    fn e2_the_reader_route_follows_the_value_and_the_read_tier_is_said_wide() {
        use crate::channel_read_grant::ChannelReadTier;
        let owner = Uuid::from_u128(1);
        let entry = |value, owner_standing| ChannelCallValue {
            registration_enabled: true,
            agent_member_id: Uuid::from_u128(9),
            owner_member_id: owner,
            value,
            owner_standing,
            stored_read_tier: ChannelReadTier::MentionThread,
            connector_owner_member_id: None,
            agent_in_channel: true,
        };
        use TeammateCallValue::{ConfirmFirst, OwnerOnly, Teammates};
        assert_eq!(
            reader_route(&entry(OwnerOnly, true), owner),
            TeammateRoute::Owner
        );
        assert_eq!(
            reader_route(&entry(OwnerOnly, true), TEAMMATE),
            TeammateRoute::Closed(ClosedReason::OwnerOnly)
        );
        assert_eq!(
            reader_route(&entry(Teammates, true), TEAMMATE),
            TeammateRoute::Teammate
        );
        assert_eq!(
            reader_route(&entry(ConfirmFirst, true), TEAMMATE),
            TeammateRoute::ConfirmFirst
        );
        assert_eq!(
            reader_route(&entry(ConfirmFirst, true), owner),
            TeammateRoute::Owner
        );
        for value in [OwnerOnly, Teammates, ConfirmFirst] {
            for reader in [owner, TEAMMATE] {
                assert_eq!(
                    reader_route(&entry(value, false), reader),
                    TeammateRoute::Closed(ClosedReason::OwnerAway)
                );
            }
        }
        // #7085: the read tier said is the enforced floor, word for word.
        const _: () = assert!(AGENT_PORT_READ_TIER_ENFORCED);
        assert_eq!(reported_read_tier(None), ChannelReadTier::History);
        assert_eq!(
            reported_read_tier(Some(crate::AgentPortReadFloor::MentionThreadsOrSince(
                chrono::Utc::now()
            ))),
            ChannelReadTier::SinceApproved
        );
        assert_eq!(
            reported_read_tier(Some(crate::AgentPortReadFloor::MentionThreads)),
            ChannelReadTier::MentionThread
        );
        let open = |can_call, confirm_first| ReaderCall {
            can_call,
            confirm_first,
        };
        assert_eq!(
            reader_call(&entry(Teammates, true), TEAMMATE),
            open(true, false)
        );
        assert_eq!(
            reader_call(&entry(ConfirmFirst, true), TEAMMATE),
            open(true, true)
        );
        assert_eq!(
            reader_call(&entry(ConfirmFirst, true), owner),
            open(true, false)
        );
        assert_eq!(
            reader_call(&entry(OwnerOnly, true), TEAMMATE),
            open(false, false)
        );
        // An app-attached agent's 「주인만」 comes first (T4): a teammate is closed even at 「팀원도」;
        // its connector owner is not.
        let mut attached = entry(Teammates, true);
        attached.connector_owner_member_id = Some(owner);
        assert_eq!(reader_call(&attached, TEAMMATE), open(false, false));
        assert_eq!(reader_call(&attached, owner), open(true, false));
        // Not seated as a member of the channel: nobody's mention makes anything.
        let mut away = entry(Teammates, true);
        away.agent_in_channel = false;
        assert_eq!(reader_call(&away, TEAMMATE), open(false, false));
        assert_eq!(reader_call(&away, owner), open(false, false));
        // Registration off (R87, #6984): the same route closes every reader, the owner included.
        let mut off = entry(Teammates, true);
        off.registration_enabled = false;
        assert_eq!(
            reader_route(&off, TEAMMATE),
            TeammateRoute::Closed(ClosedReason::RegistrationDisabled)
        );
        assert_eq!(reader_call(&off, TEAMMATE), open(false, false));
        assert_eq!(reader_call(&off, owner), open(false, false));
    }

    /// #7527 (AI-E3): 본인 단건 거두기는 현재 연결의 활성 비게스트 주인 + 요청자 본인 +
    /// `pending`일 때만 전이하고, 이미 `withdrawn`은 멱등, 이미 결정됨은 보존, 그 밖은 존재 숨김.
    #[test]
    fn withdraw_seat_request_decision_enforces_owner_requester_and_status_boundaries() {
        let owner = Uuid::from_u128(10);
        let other = Uuid::from_u128(20);

        // Positive controls: active non-guest owner & requester.
        assert!(is_seat_request_pending(SEAT_REQUEST_STATUS_PENDING));
        for non_pending in [
            SEAT_REQUEST_STATUS_APPROVED,
            SEAT_REQUEST_STATUS_DECLINED,
            SEAT_REQUEST_STATUS_WITHDRAWN,
            SEAT_REQUEST_STATUS_CANCELLED,
        ] {
            assert!(!is_seat_request_pending(non_pending));
        }
        assert_eq!(
            evaluate_withdraw_seat_request(
                owner,
                true,
                Some(owner),
                owner,
                SEAT_REQUEST_STATUS_PENDING
            ),
            WithdrawSeatDecision::Withdraw
        );
        assert_eq!(
            evaluate_withdraw_seat_request(
                owner,
                true,
                Some(owner),
                owner,
                SEAT_REQUEST_STATUS_WITHDRAWN
            ),
            WithdrawSeatDecision::AlreadyWithdrawn
        );
        for decided in [
            SEAT_REQUEST_STATUS_APPROVED,
            SEAT_REQUEST_STATUS_DECLINED,
            SEAT_REQUEST_STATUS_CANCELLED,
        ] {
            assert_eq!(
                evaluate_withdraw_seat_request(owner, true, Some(owner), owner, decided),
                WithdrawSeatDecision::AlreadyDecided
            );
        }

        // Negative controls: team connection, non-owner, non-requester, lost standing -> Hidden.
        assert_eq!(
            evaluate_withdraw_seat_request(owner, true, None, owner, SEAT_REQUEST_STATUS_PENDING),
            WithdrawSeatDecision::Hidden,
            "team connection must never be withdrawn through personal withdraw"
        );
        assert_eq!(
            evaluate_withdraw_seat_request(
                other,
                true,
                Some(owner),
                owner,
                SEAT_REQUEST_STATUS_PENDING
            ),
            WithdrawSeatDecision::Hidden,
            "another member must be hidden"
        );
        assert_eq!(
            evaluate_withdraw_seat_request(
                owner,
                true,
                Some(owner),
                other,
                SEAT_REQUEST_STATUS_PENDING
            ),
            WithdrawSeatDecision::Hidden,
            "requester mismatch must be hidden even for current owner"
        );
        assert_eq!(
            evaluate_withdraw_seat_request(
                owner,
                false,
                Some(owner),
                owner,
                SEAT_REQUEST_STATUS_PENDING
            ),
            WithdrawSeatDecision::Hidden,
            "guest/suspended/left owner must be hidden"
        );
    }
}
