//! #6740 — 모의 ① 고정 값 호스트: 바깥 호스트가 oort에 붙어 일을 끝내기까지를 HTTP로만 걸어요.
//!
//! **서버 동작을 고치지 않고 「지금 이렇게 답한다」를 적는 시험이에요.** 걸음마다 서버의 답을
//! 기록하고, 기록 전체를 맨 끝에서 「지금의 답」 표와 한 번에 대조해요(`common/external_host.rs`의
//! [`Walk`]). 표의 셋째 칸은 그 자리를 고칠 칸이에요. 고치는 칸은 자기 줄의 답을 뒤집고, 그
//! 밖의 줄은 그대로 남아 「전후 같음」을 재요.
//!
//! | 시험 | 무엇을 적나 |
//! |---|---|
//! | `the_static_host_walks_end_to_end_on_the_modern_wire` | 연결 값 → 감지 → 사람 승인 → 정식 자격 → 받은함 → 일 가져가기 → 진행 보고 → 완료(요청마다 판을 싣는 꼴) |
//! | `the_static_host_walks_end_to_end_on_the_legacy_wire` | 같은 길을 `initialize`로 시작하는 옛 꼴로 |
//! | `a_legacy_host_offering_another_version_is_answered_by_stage` | 옛 꼴 호스트가 내미는 판 문자열마다의 답(연결 값 · 승인 뒤 증명 전 · 활성) |
//! | `the_window_between_the_pairing_value_and_the_real_credential` | 연결 값의 시한이 감지 전 · 감지 뒤에 지난 경우 |
//! | `an_origin_header_is_answered_by_the_operator_setting` | Origin 헤더가 있을 때와 없을 때(설정 비움 · 설정 있음) |
//! | `a_team_connection_serves_a_non_admin_member_in_an_approved_channel_only` | 관리자가 만든 연결을 관리자 아닌 멤버가 부르는 기준선 · 승인되지 않은 채널 |
//!
//! 「감지 전 만료」 · 「감지 뒤 만료」는 시계를 돌리는 대신 연결 행의 시한을 지난 시각으로 고쳐 써요
//! (시험 준비뿐이고 서버를 부르는 길은 HTTP 그대로예요). 그 밖에 서버 안쪽을 건드리는 곳은 시작 상태를
//! 심는 일(워크스페이스 · 사람 · 채널)뿐이에요.
//!
//! 격리 DB에서만:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test external_host_static_mock_pg -- --ignored --test-threads=1
//! ```
//!
//! 이름 · 글은 모두 지어낸 것이에요.

#[path = "common/apps_pg.rs"]
mod apps_pg;
#[path = "common/external_host.rs"]
mod external_host;

use apps_pg::{
    ensure_schema_and_roles, join_channel, momo_app_pool, seed_human, seed_workspace,
    superuser_pool,
};
use external_host::*;
use momo_db::sqlx;
use momo_db::PgPool;
use uuid::Uuid;

struct World {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    workspace: Uuid,
    admin_jwt: String,
    member_jwt: String,
    /// 연결을 승인할 때 고르는 채널(관리자 · 멤버가 들어 있어요).
    team: Uuid,
    /// 승인하지 않는 채널(관리자 · 멤버가 들어 있어요).
    side: Uuid,
}

/// 받은함 전달을 켠 서버, 관리자 한 명(`admin` — 공간 소유자가 아니라서 환영 인사 일이 생기지
/// 않아요), 관리자 아닌 멤버 한 명, 사람에게 열린 채널 둘.
async fn world(options: MockServerOptions) -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_mock_server(momo_app_pool().await, options).await;
    let workspace = seed_workspace(&su).await;
    let (admin, admin_jwt) = seed_human(&su, workspace, "admin", "한서윤").await;
    let (member, member_jwt) = seed_human(&su, workspace, "member", "오지훈").await;
    let team = seed_open_channel(&su, workspace, &[admin, member]).await;
    let side = seed_open_channel(&su, workspace, &[admin, member]).await;
    World {
        su,
        base,
        http: http_client(),
        workspace,
        admin_jwt,
        member_jwt,
        team,
        side,
    }
}

fn delivery_on() -> MockServerOptions {
    MockServerOptions {
        hosted_delivery_enabled: true,
        ..MockServerOptions::default()
    }
}

fn fresh_handle() -> String {
    format!("mockhost{}", &Uuid::new_v4().simple().to_string()[..8])
}

/// 관리자가 만든 연결 하나(아직 감지 전).
struct Pending {
    connection: String,
    agent: String,
    handle: String,
    pairing: String,
}

impl World {
    async fn create(&self) -> (Answer, Option<Pending>) {
        let handle = fresh_handle();
        let created = create_connection(
            &self.http,
            &self.base,
            self.workspace,
            &self.admin_jwt,
            &handle,
            None,
        )
        .await;
        let pending = (|| {
            Some(Pending {
                connection: created.body["connection"]["id"].as_str()?.to_string(),
                agent: created.body["connection"]["agentMemberId"]
                    .as_str()?
                    .to_string(),
                handle: handle.clone(),
                pairing: created.body["pairingCredential"].as_str()?.to_string(),
            })
        })();
        (created, pending)
    }

    async fn status(&self, connection: &str) -> String {
        connection_status(
            &self.http,
            &self.base,
            self.workspace,
            &self.admin_jwt,
            connection,
        )
        .await
    }

    async fn confirm(&self, pending: &Pending, channels: &[Uuid]) -> Answer {
        confirm_connection(
            &self.http,
            &self.base,
            self.workspace,
            &self.admin_jwt,
            &pending.connection,
            &pending.agent,
            channels,
        )
        .await
    }

    async fn jobs(&self, agent: &str) -> i64 {
        jobs_of(
            &self.su,
            self.workspace,
            Uuid::parse_str(agent).expect("agent id"),
        )
        .await
    }

    /// 연결 행의 시한을 지난 시각으로 고쳐 써요(시계를 돌리는 대신).
    async fn expire_pairing(&self, connection: &str) {
        let changed = sqlx::query(
            "UPDATE hosted_agent_connection \
                SET pairing_expires_at = now() - interval '1 second' \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(self.workspace)
        .bind(Uuid::parse_str(connection).expect("connection id"))
        .execute(&self.su)
        .await
        .expect("move the pairing deadline into the past")
        .rows_affected();
        assert_eq!(changed, 1);
    }

    /// 표를 거치지 않는 준비 단계: 만들고 · 감지하고 · 승인하고 · 증명해 활성 자격을 든 호스트.
    async fn active_host(&self, era: Era, channels: &[Uuid]) -> (MockHost, Pending) {
        let (created, pending) = self.create().await;
        let pending = pending.unwrap_or_else(|| panic!("create: {created:?}"));
        let host = MockHost::new(&self.base, era, Some(&pending.pairing));
        let found = host.foundation().await;
        assert_eq!(found.status, 200, "detect: {found:?}");
        let confirmed = self.confirm(&pending, channels).await;
        let credential = confirmed.body["credential"]
            .as_str()
            .unwrap_or_else(|| panic!("confirm: {confirmed:?}"))
            .to_string();
        let host = host.with_bearer(Some(&credential));
        let proved = host.foundation().await;
        assert_eq!(proved.status, 200, "prove: {proved:?}");
        assert_eq!(self.status(&pending.connection).await, "active");
        (host, pending)
    }
}

// ---------------------------------------------------------------------------
// 모의 ①: 끝에서 끝까지
// ---------------------------------------------------------------------------

/// 한 꼴로 끝에서 끝까지. 끊기면 그 자리까지 적고 돌아와요(표 대조가 어디서 멈췄는지 보여 줘요).
async fn walk_static(w: &World, era: Era) -> Walk {
    let mut walk = Walk::default();
    let (created, pending) = w.create().await;
    walk.record(
        "연결 만들기(관리자)",
        format!(
            "{} {}",
            created.status,
            created.body["connection"]["status"].as_str().unwrap_or("-")
        ),
    );
    let Some(pending) = pending else {
        return walk;
    };

    // 연결 값을 든 호스트.
    let host = MockHost::new(&w.base, era, Some(&pending.pairing));
    walk.record("연결 값 + 도구 호출(감지 전)", host.ping().await.brief());
    walk.record("연결 값 + 첫 호출(감지)", host.foundation().await.brief());
    walk.record("감지 뒤 연결 상태", w.status(&pending.connection).await);
    match era {
        // 옛 꼴은 `initialize` 다음에 알림을 보내요. 연결 값은 한 번 쓰면 끝이에요.
        Era::Legacy => walk.record(
            "연결 값 + initialized 알림",
            host.initialized().await.brief(),
        ),
        Era::Modern => walk.record("연결 값 + 두 번째 첫 호출", host.foundation().await.brief()),
    }

    // 사람이 승인하면 정식 자격이 한 번 돌아와요.
    let confirmed = w.confirm(&pending, &[w.team]).await;
    walk.record(
        "사람 승인",
        format!(
            "{} {}",
            confirmed.status,
            confirmed.body["connection"]["status"]
                .as_str()
                .unwrap_or("-")
        ),
    );
    let Some(credential) = confirmed.body["credential"].as_str() else {
        return walk;
    };

    // 사이 구간: 옛 값, 그리고 새 값으로 처음 부르는 두 가지.
    walk.record(
        "승인 뒤 옛 연결 값 + 첫 호출",
        host.foundation().await.brief(),
    );
    let real = host.with_bearer(Some(credential));
    walk.record("새 자격 + 도구 호출(증명 전)", real.ping().await.brief());
    let proved = real.foundation().await;
    walk.record("새 자격 + 첫 호출(증명)", proved.brief());
    // 첫 호출 답이 알린 능력(이름만, 정렬).
    let mut capabilities: Vec<String> = proved.body["result"]["capabilities"]
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    capabilities.sort();
    walk.record("알린 능력", capabilities.join("+"));
    walk.record("증명 뒤 연결 상태", w.status(&pending.connection).await);
    walk.record(
        "증명 뒤 쌓인 맡긴 일",
        w.jobs(&pending.agent).await.to_string(),
    );
    if era == Era::Legacy {
        walk.record(
            "새 자격 + initialized 알림",
            real.initialized().await.brief(),
        );
    }

    // 한가할 때 한 바퀴.
    walk.record("핑", real.ping().await.brief());
    let list = real.list().await;
    let listed_inbox = list.body["result"]["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "oort_inbox_read"));
    walk.record(
        "도구 목록",
        format!(
            "{} {}",
            list.brief(),
            if listed_inbox {
                "받은함 도구 있음"
            } else {
                "받은함 도구 없음"
            }
        ),
    );
    // 도구마다 붙는 표지(읽기 전용 등) — 지금 에이전트 문은 싣지 않아요.
    let annotated = list.body["result"]["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .filter(|tool| tool.get("annotations").is_some())
                .count()
        })
        .unwrap_or_default();
    walk.record(
        "도구 표지",
        if annotated == 0 {
            "없음".to_string()
        } else {
            format!("{annotated}개")
        },
    );
    // 사건 구독의 메서드 — 지금은 모르는 메서드예요.
    walk.record("사건 목록 메서드", real.method("events/list").await.brief());
    let quiet = real.inbox(None).await;
    walk.record(
        "빈 받은함",
        format!("{} {}", quiet.brief(), kinds_in(&quiet, w.team)),
    );
    let cursor = quiet.structured()["nextCursor"]
        .as_str()
        .map(str::to_string);

    // 관리자 아닌 멤버가 승인된 채널에서 불러요.
    let said = say(
        &w.http,
        &w.base,
        w.workspace,
        &w.member_jwt,
        w.team,
        &format!("@{} 이번 주 회의록을 정리해 줄래요?", pending.handle),
    )
    .await;
    walk.record("멤버가 승인된 채널에서 부름", said.status.to_string());
    walk.record(
        "부른 뒤 쌓인 맡긴 일",
        w.jobs(&pending.agent).await.to_string(),
    );
    work_one_turn(
        &mut walk,
        &real,
        "팀",
        w.team,
        cursor.as_deref(),
        "회의록 정리했어요",
    )
    .await;
    walk
}

/// 두 꼴이 같은 자리에서 같은 답을 받는 줄은 이 표를 같이 써요.
const MODERN_TODAY: &[(&str, &str, &str)] = &[
    ("연결 만들기(관리자)", "201 pairing_pending", ""),
    (
        "연결 값 + 도구 호출(감지 전)",
        "401 invalid_token",
        "설계상 — 연결 값은 첫 호출에만",
    ),
    ("연결 값 + 첫 호출(감지)", "200", ""),
    ("감지 뒤 연결 상태", "detected", ""),
    (
        "연결 값 + 두 번째 첫 호출",
        "401 invalid_token",
        "설계상 — 연결 값은 한 번",
    ),
    ("사람 승인", "201 detected", ""),
    (
        "승인 뒤 옛 연결 값 + 첫 호출",
        "401 invalid_token",
        "설계상",
    ),
    (
        "새 자격 + 도구 호출(증명 전)",
        "401 invalid_token",
        "끊김 후보 — 첫 호출이 도구 호출인 호스트(결정 필요)",
    ),
    ("새 자격 + 첫 호출(증명)", "200", ""),
    ("알린 능력", "tools", "사건 구독 칸(능력 알림)"),
    ("증명 뒤 연결 상태", "active", ""),
    ("증명 뒤 쌓인 맡긴 일", "0", ""),
    ("핑", "200", ""),
    ("도구 목록", "200 받은함 도구 있음", ""),
    ("도구 표지", "없음", "OAuth 전용 호스트 맞춤 칸(도구 표지)"),
    ("사건 목록 메서드", "400 rpc -32601", "사건 구독 칸"),
    ("빈 받은함", "200 없음", ""),
    ("멤버가 승인된 채널에서 부름", "201", ""),
    ("부른 뒤 쌓인 맡긴 일", "1", ""),
    ("팀 받은함 읽기", "200 agent_job+message", ""),
    ("팀 일 가져가기", "200 그 채널의 일", ""),
    ("팀 진행 보고", "200", ""),
    ("팀 완료", "200 답 글 있음", ""),
];

const LEGACY_TODAY: &[(&str, &str, &str)] = &[
    ("연결 만들기(관리자)", "201 pairing_pending", ""),
    (
        "연결 값 + 도구 호출(감지 전)",
        "401 invalid_token",
        "설계상 — 연결 값은 첫 호출에만",
    ),
    ("연결 값 + 첫 호출(감지)", "200", ""),
    ("감지 뒤 연결 상태", "detected", ""),
    (
        "연결 값 + initialized 알림",
        "401 invalid_token",
        "끊김 후보 — 옛 꼴의 둘째 호출이 연결 값으로는 막힘(결정 필요)",
    ),
    ("사람 승인", "201 detected", ""),
    (
        "승인 뒤 옛 연결 값 + 첫 호출",
        "401 invalid_token",
        "설계상",
    ),
    (
        "새 자격 + 도구 호출(증명 전)",
        "401 invalid_token",
        "끊김 후보 — 첫 호출이 도구 호출인 호스트(결정 필요)",
    ),
    ("새 자격 + 첫 호출(증명)", "200", ""),
    ("알린 능력", "tools", "사건 구독 칸(능력 알림)"),
    ("증명 뒤 연결 상태", "active", ""),
    ("증명 뒤 쌓인 맡긴 일", "0", ""),
    ("새 자격 + initialized 알림", "202", ""),
    ("핑", "200", ""),
    ("도구 목록", "200 받은함 도구 있음", ""),
    ("도구 표지", "없음", "OAuth 전용 호스트 맞춤 칸(도구 표지)"),
    ("사건 목록 메서드", "400 rpc -32601", "사건 구독 칸"),
    ("빈 받은함", "200 없음", ""),
    ("멤버가 승인된 채널에서 부름", "201", ""),
    ("부른 뒤 쌓인 맡긴 일", "1", ""),
    ("팀 받은함 읽기", "200 agent_job+message", ""),
    ("팀 일 가져가기", "200 그 채널의 일", ""),
    ("팀 진행 보고", "200", ""),
    ("팀 완료", "200 답 글 있음", ""),
];

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_static_host_walks_end_to_end_on_the_modern_wire() {
    let w = world(delivery_on()).await;
    walk_static(&w, Era::Modern)
        .await
        .assert_matches("모의 ① 새 꼴", MODERN_TODAY);
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_static_host_walks_end_to_end_on_the_legacy_wire() {
    let w = world(delivery_on()).await;
    walk_static(&w, Era::Legacy)
        .await
        .assert_matches("모의 ① 옛 꼴", LEGACY_TODAY);
}

// ---------------------------------------------------------------------------
// 옛 꼴 호스트의 판 문자열
// ---------------------------------------------------------------------------

/// 받지 않는 판을 먼저, 받는 판(`2025-11-25`)을 맨 끝에 — 받는 판은 상태를 한 칸 옮기니까요.
const OFFERED_VERSIONS: [&str; 6] = [
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2026-07-28",
    "1.0",
    "2025-11-25",
];

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_legacy_host_offering_another_version_is_answered_by_stage() {
    let w = world(delivery_on()).await;
    let mut walk = Walk::default();

    // 단계 1: 연결 값(감지 전).
    let (created, pending) = w.create().await;
    let pending = pending.unwrap_or_else(|| panic!("create: {created:?}"));
    let pairing = MockHost::new(&w.base, Era::Legacy, Some(&pending.pairing));
    for version in OFFERED_VERSIONS {
        walk.record(
            &format!("연결 값 · {version}"),
            pairing.initialize(version).await.brief(),
        );
    }

    // 단계 2: 승인 뒤, 새 자격으로 증명하기 전.
    let confirmed = w.confirm(&pending, &[w.team]).await;
    let credential = confirmed.body["credential"]
        .as_str()
        .unwrap_or_else(|| panic!("confirm: {confirmed:?}"))
        .to_string();
    let unproved = pairing.with_bearer(Some(&credential));
    for version in OFFERED_VERSIONS {
        walk.record(
            &format!("증명 전 · {version}"),
            unproved.initialize(version).await.brief(),
        );
    }

    // 단계 3: 활성(위의 마지막 줄이 증명했어요).
    for version in OFFERED_VERSIONS {
        walk.record(
            &format!("활성 · {version}"),
            unproved.initialize(version).await.brief(),
        );
    }
    // 받지 않는 판의 오류 꼴: 서버가 받는 판 목록을 오류에 실어 줘요.
    let refused = unproved.initialize("2025-06-18").await;
    walk.record(
        "활성 · 오류에 실린 받는 판",
        refused.body["error"]["data"]["supported"]
            .as_array()
            .map(|versions| {
                versions
                    .iter()
                    .filter_map(|version| version.as_str())
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_else(|| "없음".to_string()),
    );

    walk.assert_matches(
        "옛 꼴의 판 문자열",
        &[
            (
                "연결 값 · 2025-06-18",
                "401 invalid_token",
                "끊김 — 판이 다르면 감지 전에 인증 거절로 보임",
            ),
            ("연결 값 · 2025-03-26", "401 invalid_token", "끊김 — 같음"),
            ("연결 값 · 2024-11-05", "401 invalid_token", "끊김 — 같음"),
            ("연결 값 · 2026-07-28", "401 invalid_token", "끊김 — 같음"),
            ("연결 값 · 1.0", "401 invalid_token", "끊김 — 같음"),
            ("연결 값 · 2025-11-25", "200", ""),
            ("증명 전 · 2025-06-18", "401 invalid_token", "끊김 — 같음"),
            ("증명 전 · 2025-03-26", "401 invalid_token", "끊김 — 같음"),
            ("증명 전 · 2024-11-05", "401 invalid_token", "끊김 — 같음"),
            ("증명 전 · 2026-07-28", "401 invalid_token", "끊김 — 같음"),
            ("증명 전 · 1.0", "401 invalid_token", "끊김 — 같음"),
            ("증명 전 · 2025-11-25", "200", ""),
            (
                "활성 · 2025-06-18",
                "400 rpc -32022",
                "판 지원 범위(실측 뒤 결정)",
            ),
            (
                "활성 · 2025-03-26",
                "400 rpc -32022",
                "판 지원 범위(실측 뒤 결정)",
            ),
            (
                "활성 · 2024-11-05",
                "400 rpc -32022",
                "판 지원 범위(실측 뒤 결정)",
            ),
            (
                "활성 · 2026-07-28",
                "400 rpc -32020",
                "설계상 — 새 판은 initialize로 쓰지 않음",
            ),
            ("활성 · 1.0", "400 rpc -32022", "설계상"),
            ("활성 · 2025-11-25", "200", ""),
            ("활성 · 오류에 실린 받는 판", "2026-07-28,2025-11-25", ""),
        ],
    );
}

// ---------------------------------------------------------------------------
// 사이 구간: 연결 값의 시한
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_window_between_the_pairing_value_and_the_real_credential() {
    let w = world(delivery_on()).await;
    let mut walk = Walk::default();

    // 감지 전에 시한이 지난 연결 값.
    let (created, early) = w.create().await;
    let early = early.unwrap_or_else(|| panic!("create: {created:?}"));
    w.expire_pairing(&early.connection).await;
    let host = MockHost::new(&w.base, Era::Modern, Some(&early.pairing));
    walk.record(
        "감지 전 시한 지남 · 첫 호출",
        host.foundation().await.brief(),
    );
    walk.record(
        "감지 전 시한 지남 · 연결 상태",
        w.status(&early.connection).await,
    );

    // 감지는 했는데 사람이 시한 안에 승인하지 않은 연결. 시한은 감지가 아니라 만든 때부터 재요.
    let (created, late) = w.create().await;
    let late = late.unwrap_or_else(|| panic!("create: {created:?}"));
    let host = MockHost::new(&w.base, Era::Modern, Some(&late.pairing));
    walk.record("감지", host.foundation().await.brief());
    w.expire_pairing(&late.connection).await;
    walk.record(
        "감지 뒤 시한 지남 · 사람 승인",
        w.confirm(&late, &[w.team]).await.status.to_string(),
    );
    walk.record(
        "감지 뒤 시한 지남 · 연결 상태",
        w.status(&late.connection).await,
    );
    walk.record(
        "감지 뒤 시한 지남 · 옛 연결 값",
        host.foundation().await.brief(),
    );

    walk.assert_matches(
        "연결 값의 시한",
        &[
            (
                "감지 전 시한 지남 · 첫 호출",
                "401 invalid_token",
                "설계상(시한 15분)",
            ),
            ("감지 전 시한 지남 · 연결 상태", "expired", ""),
            ("감지", "200", ""),
            (
                "감지 뒤 시한 지남 · 사람 승인",
                "409",
                "끊김 후보 — 사람 승인도 만든 때부터 15분 안(안내 문장 · MD3)",
            ),
            ("감지 뒤 시한 지남 · 연결 상태", "expired", ""),
            (
                "감지 뒤 시한 지남 · 옛 연결 값",
                "401 invalid_token",
                "설계상",
            ),
        ],
    );
}

// ---------------------------------------------------------------------------
// Origin 헤더
// ---------------------------------------------------------------------------

const HOST_ORIGIN: &str = "https://host.mock.test";
const OORT_ORIGIN: &str = "https://oort.mock.test";

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_origin_header_is_answered_by_the_operator_setting() {
    let w = world(delivery_on()).await;
    let mut walk = Walk::default();
    let (active, _) = w.active_host(Era::Modern, &[w.team]).await;
    let (created, pending) = w.create().await;
    let pending = pending.unwrap_or_else(|| panic!("create: {created:?}"));
    let pairing = MockHost::new(&w.base, Era::Modern, Some(&pending.pairing));
    let anonymous = MockHost::new(&w.base, Era::Modern, None);

    // 설정 비움(처음 값).
    walk.record(
        "설정 비움 · 활성 자격 · Origin 없음",
        active.list().await.brief(),
    );
    walk.record(
        "설정 비움 · 활성 자격 · 바깥 Origin",
        active.with_origin(Some(HOST_ORIGIN)).list().await.brief(),
    );
    walk.record(
        "설정 비움 · 자격 없음 · Origin 없음",
        anonymous.list().await.brief(),
    );
    walk.record(
        "설정 비움 · 자격 없음 · 바깥 Origin",
        anonymous
            .with_origin(Some(HOST_ORIGIN))
            .list()
            .await
            .brief(),
    );
    walk.record(
        "설정 비움 · 연결 값 · 바깥 Origin",
        pairing
            .with_origin(Some(HOST_ORIGIN))
            .foundation()
            .await
            .brief(),
    );
    walk.record(
        "설정 비움 · 연결 값 · 바깥 Origin 뒤 상태",
        w.status(&pending.connection).await,
    );

    // 같은 DB에 Origin 하나를 적은 둘째 서버.
    let configured = start_mock_server(
        momo_app_pool().await,
        MockServerOptions {
            hosted_delivery_enabled: true,
            external_origin: Some(OORT_ORIGIN.to_string()),
            ..MockServerOptions::default()
        },
    )
    .await;
    let mut there = active.with_bearer(active.bearer.as_deref());
    there.base = configured;
    walk.record(
        "설정 있음 · 활성 자격 · Origin 없음",
        there.list().await.brief(),
    );
    walk.record(
        "설정 있음 · 활성 자격 · 적은 Origin",
        there.with_origin(Some(OORT_ORIGIN)).list().await.brief(),
    );
    walk.record(
        "설정 있음 · 활성 자격 · 바깥 Origin",
        there.with_origin(Some(HOST_ORIGIN)).list().await.brief(),
    );

    walk.assert_matches(
        "Origin 헤더",
        &[
            ("설정 비움 · 활성 자격 · Origin 없음", "200", ""),
            (
                "설정 비움 · 활성 자격 · 바깥 Origin",
                "403",
                "실측(M-4 · D-6) 뒤 판단",
            ),
            ("설정 비움 · 자격 없음 · Origin 없음", "401 challenge", ""),
            (
                "설정 비움 · 자격 없음 · 바깥 Origin",
                "403",
                "실측 뒤 판단 — 인가 차례의 401보다 먼저 막힘",
            ),
            ("설정 비움 · 연결 값 · 바깥 Origin", "403", "실측 뒤 판단"),
            (
                "설정 비움 · 연결 값 · 바깥 Origin 뒤 상태",
                "pairing_pending",
                "",
            ),
            ("설정 있음 · 활성 자격 · Origin 없음", "200", ""),
            ("설정 있음 · 활성 자격 · 적은 Origin", "200", ""),
            ("설정 있음 · 활성 자격 · 바깥 Origin", "403", "설계상"),
        ],
    );
}

// ---------------------------------------------------------------------------
// 팀으로 등록된 연결의 기준선
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_team_connection_serves_a_non_admin_member_in_an_approved_channel_only() {
    const ANSWER: &str = "일정 모았어요";
    let w = world(delivery_on()).await;
    let mut walk = Walk::default();
    let (host, pending) = w.active_host(Era::Modern, &[w.team]).await;
    let agent = Uuid::parse_str(&pending.agent).expect("agent id");
    // 에이전트가 승인되지 않은 채널에도 앉아 있게 해요: 막는 것이 자리(멤버십)가 아니라 승인인지 봐요.
    join_channel(&w.su, w.workspace, w.side, agent).await;

    let quiet = host.inbox(None).await;
    let cursor = quiet.structured()["nextCursor"]
        .as_str()
        .map(str::to_string);

    let said = say(
        &w.http,
        &w.base,
        w.workspace,
        &w.member_jwt,
        w.side,
        &format!("@{} 이 문서도 봐 줄래요?", pending.handle),
    )
    .await;
    walk.record("멤버 · 승인 안 된 채널에서 부름", said.status.to_string());
    walk.record(
        "승인 안 된 채널 · 쌓인 맡긴 일",
        w.jobs(&pending.agent).await.to_string(),
    );

    let said = say(
        &w.http,
        &w.base,
        w.workspace,
        &w.member_jwt,
        w.team,
        &format!("@{} 다음 주 일정을 모아 줄래요?", pending.handle),
    )
    .await;
    walk.record("멤버 · 승인된 채널에서 부름", said.status.to_string());
    walk.record(
        "승인된 채널 · 쌓인 맡긴 일",
        w.jobs(&pending.agent).await.to_string(),
    );

    let inbox = host.inbox(cursor.as_deref()).await;
    walk.record("받은함 · 승인된 채널", kinds_in(&inbox, w.team));
    walk.record("받은함 · 승인 안 된 채널", kinds_in(&inbox, w.side));
    let next = inbox.structured()["nextCursor"]
        .as_str()
        .map(str::to_string);
    work_one_turn(&mut walk, &host, "팀", w.team, next.as_deref(), ANSWER).await;

    // 호스트가 보낸 답 글이 어느 채널에 섰나(승인 안 된 채널에는 서버가 「이 채널에서 쓰기」 카드 ·
    // 안내를 에이전트 이름으로 남길 수 있어서, 답 글의 본문으로 셉니다).
    let answers = |channel: Uuid| {
        let su = w.su.clone();
        let workspace = w.workspace;
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM message \
                  WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 \
                    AND body = $4",
            )
            .bind(workspace)
            .bind(channel)
            .bind(agent)
            .bind(ANSWER)
            .fetch_one(&su)
            .await
            .expect("agent answers")
        }
    };
    walk.record("승인된 채널의 답 글", answers(w.team).await.to_string());
    walk.record("승인 안 된 채널의 답 글", answers(w.side).await.to_string());

    walk.assert_matches(
        "팀으로 등록된 연결의 기준선",
        &[
            ("멤버 · 승인 안 된 채널에서 부름", "201", ""),
            (
                "승인 안 된 채널 · 쌓인 맡긴 일",
                "0",
                "기준선 — 전후 같아야 함",
            ),
            ("멤버 · 승인된 채널에서 부름", "201", ""),
            ("승인된 채널 · 쌓인 맡긴 일", "1", "기준선 — 전후 같아야 함"),
            ("받은함 · 승인된 채널", "agent_job+message", "기준선"),
            ("받은함 · 승인 안 된 채널", "없음", "기준선"),
            ("팀 받은함 읽기", "200 없음", ""),
            ("팀 일 가져가기", "200 그 채널의 일", "기준선"),
            ("팀 진행 보고", "200", ""),
            ("팀 완료", "200 답 글 있음", "기준선"),
            ("승인된 채널의 답 글", "1", "기준선"),
            ("승인 안 된 채널의 답 글", "0", "기준선"),
        ],
    );
}

// ---------------------------------------------------------------------------
// #6581 — a pending classification keeps the channel range it held
// ---------------------------------------------------------------------------

/// The confirm door writes the approved channel range, so an agent whose classification is
/// still pending may not take a new one (409 `classification_pending`, nothing written); the same
/// request after classification confirms the connection (positive control).
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_pending_classification_agent_is_not_confirmed_into_a_wider_range() {
    let w = world(delivery_on()).await;
    let (created, pending) = w.create().await;
    let pending = pending.unwrap_or_else(|| panic!("create: {created:?}"));
    let host = MockHost::new(&w.base, Era::Modern, Some(&pending.pairing));
    let found = host.foundation().await;
    assert_eq!(found.status, 200, "detect: {found:?}");
    assert_eq!(w.status(&pending.connection).await, "detected");

    let agent = Uuid::parse_str(&pending.agent).expect("agent id");
    sqlx::query(
        "UPDATE agent SET classification = NULL, classification_status = 'pending', \
                classification_source = NULL, classified_at = NULL, \
                classification_pending_reason = 'missing_evidence', co_managing_owner_id = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.workspace)
    .bind(agent)
    .execute(&w.su)
    .await
    .expect("move the agent to pending");

    // NEGATIVE: refused with the closed code; the row keeps its empty range and state.
    let refused = w.confirm(&pending, &[w.team]).await;
    assert_eq!(refused.status, 409, "{refused:?}");
    assert_eq!(
        refused.body["error"]["code"],
        serde_json::json!("classification_pending"),
        "{refused:?}"
    );
    assert_eq!(w.status(&pending.connection).await, "detected");
    let range: i32 = sqlx::query_scalar(
        "SELECT cardinality(approved_channel_ids) FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.workspace)
    .bind(Uuid::parse_str(&pending.connection).unwrap())
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(range, 0, "no channel was written");

    // POSITIVE: classified again, the same confirm goes through.
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'legacy_team_hosted', classified_at = now(), \
                classification_pending_reason = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.workspace)
    .bind(agent)
    .execute(&w.su)
    .await
    .expect("classify the agent");
    let confirmed = w.confirm(&pending, &[w.team]).await;
    assert_eq!(confirmed.status, 201, "{confirmed:?}");
}
