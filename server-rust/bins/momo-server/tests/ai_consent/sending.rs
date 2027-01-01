//! 보내기 · 예약 · 명부 · 참여에서 허락을 확인해요(ADR-0251 E2).
use super::*;
use crate::ai_consent_pg::consent_common::{answer, refusal};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, SchedulerSettings,
};
use momo_server::scheduler::{run_tick, TickMemory};
use momo_server::{build_app, AppState};
use std::sync::{Arc, Mutex};

/// 두 회사로 보낼 수 있는 에이전트와 그 에이전트가 있는 방 셋이에요.
pub(super) struct Scene {
    pub(super) w: World,
    state: AppState,
    pub(super) handle: String,
    /// 나 · 주인 · 에이전트가 함께 있는 채널이에요.
    pub(super) room: Uuid,
    /// 나와 에이전트만 있어요.
    pub(super) dm: Uuid,
    /// 나와 주인이 에이전트를 데려온 대화예요.
    shared: Uuid,
}

/// 글을 올리면 늘어나는 것 전부예요. 순번 · 글 · outbox · 일감 · 붙은 파일 · 예약이에요.
pub(super) type Written = (i64, i64, i64, i64, i64, i64);

pub(super) async fn serve(state: AppState) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = build_app(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, app).await });
    format!("http://{address}")
}

pub(super) async fn state_with(consent: AiConsentSettings) -> AppState {
    AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_ai_consent(consent)
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: Uuid::new_v4().to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_scheduler(SchedulerSettings::default())
    .with_agent_name_calls(true)
}

impl Scene {
    pub(super) async fn new() -> Self {
        Self::on(World::new().await).await
    }

    pub(super) async fn on(mut w: World) -> Self {
        let pool = momo_app_pool().await;
        let state = state_with(AiConsentSettings::at_start(&pool, true).await.unwrap()).await;
        w.base = serve(state.clone()).await;
        let handle = sqlx::query_scalar("SELECT handle FROM member WHERE id=$1")
            .bind(w.agent)
            .fetch_one(&w.db)
            .await
            .unwrap();
        let everyone = [w.me, w.owner, w.agent];
        let room = seed_channel(&w.db, w.ws, "public", &everyone).await;
        let dm = seed_channel(&w.db, w.ws, "dm", &[w.me, w.agent]).await;
        let shared = seed_channel(&w.db, w.ws, "dm", &everyone).await;
        Self {
            w,
            state,
            handle,
            room,
            dm,
            shared,
        }
    }

    pub(super) async fn call(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Value,
    ) -> (u16, Value) {
        let url = format!("{}/v1/workspaces/{}/{path}", self.w.base, self.w.ws);
        let request = reqwest::Client::new()
            .request(method, url)
            .bearer_auth(token);
        let response = request.json(&body).send().await.unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn send(&self, room: Uuid, body: Value) -> (u16, Value) {
        let path = format!("channels/{room}/messages");
        self.call(Method::POST, &path, &self.w.jwt, body).await
    }

    /// 새 글 하나예요. 올라가면 201이에요.
    pub(super) async fn say(&self, room: Uuid, text: &str) -> (u16, Value) {
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": text});
        self.send(room, body).await
    }

    pub(super) async fn written(&self) -> Written {
        sqlx::query_as(
            "SELECT (SELECT coalesce(sum(last_seq),0)::bigint FROM channel_seq WHERE workspace_id=$1),
                    (SELECT count(*) FROM message WHERE workspace_id=$1),
                    (SELECT count(*) FROM outbox WHERE workspace_id=$1),
                    (SELECT count(*) FROM agent_run WHERE workspace_id=$1),
                    (SELECT count(*) FROM attachment WHERE workspace_id=$1 AND message_id IS NOT NULL),
                    (SELECT count(*) FROM scheduled_message WHERE workspace_id=$1)",
        )
        .bind(self.w.ws)
        .fetch_one(&self.w.db)
        .await
        .unwrap()
    }

    async fn with_key(&self, key: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id=$1 AND client_msg_id=$2",
        )
        .bind(self.w.ws)
        .bind(key)
        .fetch_one(&self.w.db)
        .await
        .unwrap()
    }

    /// 앱이 하는 대로 409에서 받은 열쇠를 읽고 그 판으로 답해요.
    pub(super) async fn choose(&self, keys: &[&str], allowed: bool) {
        let now = self.w.get().await;
        let choices = keys.iter().map(|key| {
            let mut all = now["recipients"].as_array().unwrap().iter();
            let target = all.find(|r| r["key"] == *key);
            let target = target.unwrap_or_else(|| panic!("{key}에 답할 수 있어야 해요. {now}"));
            json!({"key": key, "noticeVersion": target["noticeVersion"], "allowed": allowed,
                   "expectedAt": target["decidedAt"]})
        });
        self.w.put(answers(choices.collect()), 200).await;
    }

    pub(super) async fn forget(&self) {
        sqlx::query("DELETE FROM ai_consent WHERE workspace_id=$1")
            .bind(self.w.ws)
            .execute(&self.w.db)
            .await
            .unwrap();
    }

    /// 다른 사람이나 에이전트가 이미 올린 글이에요.
    pub(super) async fn wrote(&self, room: Uuid, author: Uuid, to: Option<Uuid>) -> Uuid {
        sqlx::query_scalar(
            "WITH s AS (UPDATE channel_seq SET last_seq=last_seq+1 WHERE channel_id=$2 RETURNING last_seq)
             INSERT INTO message (workspace_id,channel_id,seq,hlc_ts,hlc_count,author_member_id,type,body,reply_to_id)
             SELECT $1,$2,last_seq,0,0,$3,'text','먼저 쓴 글',$4 FROM s RETURNING id",
        )
        .bind(self.w.ws)
        .bind(room)
        .bind(author)
        .bind(to)
        .fetch_one(&self.w.db)
        .await
        .unwrap()
    }

    async fn attachment(&self, room: Uuid) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO attachment (workspace_id,channel_id,uploader_member_id,drive_file_id,name,mime,size_bytes,status)
             VALUES ($1,$2,$3,$4,'notes.txt','text/plain',12,'complete') RETURNING id",
        )
        .bind(self.w.ws)
        .bind(room)
        .bind(self.w.me)
        .bind(Uuid::new_v4().to_string())
        .fetch_one(&self.w.db)
        .await
        .unwrap()
    }

    pub(super) async fn roster(&self, token: &str) -> Vec<Value> {
        let (status, body) = self.call(Method::GET, "roster", token, Value::Null).await;
        assert_eq!(status, 200, "{body}");
        body["members"].as_array().unwrap().clone()
    }

    async fn roster_targets(&self, agent: Uuid) -> Value {
        let roster = self.roster(&self.w.jwt).await;
        let line = roster.iter().find(|m| m["id"] == agent.to_string());
        line.expect("명부에 있어요")["aiConsentTargets"].clone()
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn every_way_of_calling_waits_for_both_companies() {
    let s = Scene::new().await;
    let (me, agent) = (s.w.me, s.w.agent);
    let tag = format!("@{} 요약해 줘", s.handle);
    let name = format!("{}, 요약해 줘", s.handle);
    let root = s.wrote(s.room, agent, None).await;
    for door in [
        "1:1",
        "기다리던 일에 합치기",
        "태그",
        "파일을 붙인 태그",
        "번호로 태그",
        "채널에서 이름 부르기",
        "함께 있는 대화에서 이름 부르기",
        "인용",
        "이어 쓰기",
        "스레드",
        "스레드 안의 태그",
    ] {
        let key = Uuid::new_v4();
        let (room, mut body) = match door {
            "1:1" | "기다리던 일에 합치기" => {
                (s.dm, json!({"body": "오늘 할 일을 알려 줘"}))
            }
            "파일을 붙인 태그" => {
                let file = s.attachment(s.room).await;
                (s.room, json!({"body": tag, "attachmentIds": [file]}))
            }
            "번호로 태그" => (s.room, json!({"body": format!("<@{agent}> 요약해 줘")})),
            "채널에서 이름 부르기" => (s.room, json!({"body": name})),
            "함께 있는 대화에서 이름 부르기" => (s.shared, json!({"body": name})),
            "인용" => {
                let said = s.wrote(s.shared, agent, None).await;
                (
                    s.shared,
                    json!({"body": "이것도 고쳐 줘", "replyToId": said}),
                )
            }
            "이어 쓰기" => {
                let asked = s.wrote(s.shared, me, None).await;
                s.wrote(s.shared, agent, Some(asked)).await;
                (s.shared, json!({"body": "그럼 모레는 어때"}))
            }
            "스레드" => (s.room, json!({"body": "이것도 봐 줘", "rootId": root})),
            "스레드 안의 태그" => (s.room, json!({"body": tag, "rootId": root})),
            _ => (s.room, json!({"body": tag})),
        };
        body["clientMsgId"] = json!(key);

        let before = s.written().await;
        let first = s.send(room, body.clone()).await;
        assert_eq!(first, (409, refusal(&[KEY, OTHER])), "{door}");
        s.choose(&[KEY], true).await;
        let second = s.send(room, body.clone()).await;
        assert_eq!(second, (409, refusal(&[OTHER])), "{door}");
        assert_eq!(s.written().await, before, "{door}: 아무것도 남지 않아요");

        s.choose(&[OTHER], true).await;
        let (status, sent) = s.send(room, body.clone()).await;
        assert_eq!(status, 201, "{door} {sent}");
        let after = s.written().await;
        assert_eq!(after.1, before.1 + 1, "{door}: 글은 하나예요");
        // 이어 쓴 글은 바로 앞에서 부른 일이 아직 기다리고 있으면 거기에 합쳐요.
        let folded = matches!(door, "기다리던 일에 합치기" | "이어 쓰기");
        assert_eq!(after.3, before.3 + i64::from(!folded), "{door}: 일감");
        assert_eq!(
            after.4,
            before.4 + i64::from(door.starts_with("파일")),
            "{door}"
        );
        // 다시 보내도 글은 그대로 하나예요. 이미 올린 글에는 허락을 다시 묻지 않아요.
        s.forget().await;
        let (status, again) = s.send(room, body).await;
        assert!(status < 300, "{door} {again}");
        assert_eq!(s.with_key(key).await, 1, "{door}");
        assert_eq!(s.written().await, after, "{door}");
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn nobody_else_can_allow_for_me() {
    let s = Scene::new().await;
    // 주인의 허락, 다른 공간에서 같은 회사에 한 허락, 지난 판의 허락은 모두 내 허락이 아니에요.
    let other = seed_workspace(&s.w.db).await;
    let (stranger, _) = seed_human(&s.w.db, other, "member", "elsewhere").await;
    for key in [KEY, OTHER] {
        answer(&s.w.db, s.w.ws, s.w.owner, key, true).await;
        answer(&s.w.db, other, stranger, key, true).await;
    }
    let tag = format!("@{} 요약해 줘", s.handle);
    let wants_both = (409, refusal(&[KEY, OTHER]));
    assert_eq!(s.say(s.room, &tag).await, wants_both);
    for key in [KEY, OTHER] {
        answer(&s.w.db, s.w.ws, s.w.me, key, true).await;
    }
    sqlx::query("UPDATE ai_consent SET notice_version=2 WHERE member_id=$1")
        .bind(s.w.me)
        .execute(&s.w.db)
        .await
        .unwrap();
    assert_eq!(s.say(s.room, &tag).await, wants_both);
    // 주인은 자기 부탁을 그대로 보내요.
    let body = json!({"clientMsgId": Uuid::new_v4(), "body": tag});
    let path = format!("channels/{}/messages", s.room);
    let (status, sent) = s.call(Method::POST, &path, &s.w.admin, body).await;
    assert_eq!(status, 201, "{sent}");
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn my_own_computer_and_another_agent_are_asked_together() {
    let s = Scene::new().await;
    let mine = seed_subscription_agent(&s.w.db, s.w.ws, s.w.owner, "mine", true).await;
    join_channel(&s.w.db, s.w.ws, s.room, mine.id).await;
    let both = format!("@{} @{} 요약해 줘", mine.handle, s.handle);
    let path = format!("channels/{}/messages", s.room);
    let body = json!({"clientMsgId": Uuid::new_v4(), "body": both});
    let computer = format!("connection:{}", mine.id);
    let before = s.written().await;
    let refused = s.call(Method::POST, &path, &s.w.admin, body.clone()).await;
    assert_eq!(refused, (409, refusal(&[KEY, &computer, OTHER])));
    // 기기 하나만 남아도 다른 에이전트에게 먼저 보내지 않아요.
    for key in [KEY, OTHER] {
        answer(&s.w.db, s.w.ws, s.w.owner, key, true).await;
    }
    let refused = s.call(Method::POST, &path, &s.w.admin, body.clone()).await;
    assert_eq!(refused, (409, refusal(&[&computer])));
    assert_eq!(s.written().await, before);
    answer(&s.w.db, s.w.ws, s.w.owner, &computer, true).await;
    let (status, sent) = s.call(Method::POST, &path, &s.w.admin, body).await;
    assert_eq!(status, 201, "{sent}");

    // 남의 기기는 내 글을 받지 않아요. 그래서 묻지 않고 종전대로 올려요.
    let (status, sent) = s.say(s.room, &format!("@{} 계신가요", mine.handle)).await;
    assert_eq!(status, 201, "{sent}");
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn an_agent_that_gets_nothing_asks_for_nothing() {
    let s = Scene::new().await;
    let agent = s.w.agent;
    let thread = s.wrote(s.room, agent, None).await;
    let unproved = seed_hosted_agent(&s.w.db, s.w.ws, s.w.owner, "away", &[], false, false).await;
    join_channel(&s.w.db, s.w.ws, s.room, unproved.id).await;
    let (status, body) = s
        .say(s.room, &format!("@{} 계신가요", unproved.handle))
        .await;
    assert_eq!(status, 201, "연결이 없어요 {body}");

    // 밖에 있는 에이전트를 태그해도 넘기지 않아요.
    let elsewhere = seed_managed_agent(&s.w.db, s.w.ws, s.w.owner, "elsewhere").await;
    let (status, body) = s
        .say(s.room, &format!("@{} 계신가요", elsewhere.handle))
        .await;
    assert_eq!(status, 201, "채널에 없어요 {body}");

    sqlx::query(
        "UPDATE agent_profile SET paused=true WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(s.w.ws)
    .bind(agent)
    .execute(&s.w.db)
    .await
    .unwrap();
    let runs = s.written().await.3;
    for (room, body) in [
        (s.dm, json!({"body": "계신가요"})),
        (s.room, json!({"body": format!("@{} 계신가요", s.handle)})),
        (s.room, json!({"body": "저도 봤어요", "rootId": thread})),
    ] {
        let mut body = body;
        body["clientMsgId"] = json!(Uuid::new_v4());
        let (status, sent) = s.send(room, body).await;
        assert_eq!(status, 201, "멈췄어요 {sent}");
    }
    assert_eq!(s.written().await.3, runs);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn an_owner_is_asked_only_while_the_agent_can_take_it() {
    let scene = Scene::new().await;
    let s = &scene;
    let (db, ws, owner) = (&s.w.db, s.w.ws, s.w.owner);
    let computer = seed_subscription_agent(db, ws, owner, "computer", true).await;
    let outside = seed_hosted_agent(db, ws, owner, "outside", &[], true, false).await;
    for agent in [&computer, &outside] {
        join_channel(db, ws, s.room, agent.id).await;
    }
    let connection: Uuid =
        sqlx::query_scalar("SELECT id FROM hosted_agent_connection WHERE agent_member_id=$1")
            .bind(outside.id)
            .fetch_one(db)
            .await
            .unwrap();
    let call = |agent: &SeededAgent| format!("@{} 요약해 줘", agent.handle);
    let send = |text: String| {
        let path = format!("channels/{}/messages", s.room);
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": text});
        async move { s.call(Method::POST, &path, &s.w.admin, body).await }
    };
    let plan = |text: String| {
        let path = format!("channels/{}/scheduled-messages", s.room);
        let when = Utc::now().timestamp_millis() + 600_000;
        let body = json!({"body": text, "sendAtMs": when, "clientRequestId": Uuid::new_v4()});
        async move { s.call(Method::POST, &path, &s.w.admin, body).await }
    };
    // 이 채널에서 쓰기로 승인하기 전이면 카드를 올리기 전에, 내 기기면 넘기기 전에 물어요.
    for (agent, key) in [(&computer, computer.id), (&outside, connection)] {
        let expected = (409, refusal(&[&format!("connection:{key}")]));
        assert_eq!(send(call(agent)).await, expected);
        assert_eq!(plan(call(agent)).await, expected);
    }
    let approvals = "SELECT count(*) FROM approval WHERE workspace_id=$1";
    let cards: i64 = sqlx::query_scalar(approvals)
        .bind(ws)
        .fetch_one(db)
        .await
        .unwrap();
    assert_eq!(cards, 0);

    sqlx::query("UPDATE agent_profile SET paused=true WHERE workspace_id=$1")
        .bind(ws)
        .execute(db)
        .await
        .unwrap();
    for agent in [&computer, &outside] {
        for (status, body) in [send(call(agent)).await, plan(call(agent)).await] {
            assert_eq!(status, 201, "멈췄어요 {body}");
        }
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_reply_to_another_person_is_not_asked_about() {
    let s = Scene::new().await;
    sqlx::query(
        "UPDATE workspace SET settings = settings || jsonb_build_object('team_ai_agent_member_id', $2::text)
          WHERE id=$1",
    )
    .bind(s.w.ws)
    .bind(s.w.agent)
    .execute(&s.w.db)
    .await
    .unwrap();
    let person: String = sqlx::query_scalar("SELECT handle FROM member WHERE id=$1")
        .bind(s.w.owner)
        .fetch_one(&s.w.db)
        .await
        .unwrap();
    let root = s.wrote(s.room, s.w.agent, None).await;
    let reply = |text: String| {
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": text, "rootId": root});
        s.send(s.room, body)
    };
    s.choose(&[KEY, OTHER], true).await;
    let runs = s.written().await.3;
    assert_eq!(reply("이것도 봐 줘".into()).await.0, 201);
    assert_eq!(s.written().await.3, runs + 1, "기다리는 일이 하나 있어요");
    s.forget().await;
    // 코메토의 스레드에서 동료에게 한 말은 코메토가 받지 않아요. 코메토에게 이어 쓴 말은 다시 물어요.
    let (status, body) = reply(format!("@{person} 이거 확인해 주세요")).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(s.written().await.3, runs + 1);
    let refused = reply("하나 더 봐 줘".into()).await;
    assert_eq!(refused, (409, refusal(&[KEY, OTHER])));
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn no_key_sends_as_before_and_an_unreadable_address_does_not() {
    let s = Scene::on(World::empty(false).await).await;
    let address = "https://unreadable.example:65536";
    // 팀 키를 하나 꺼 두면 설치 키도 쓰지 않아요.
    team_key(&s.w, 0, address, true, false, false).await;
    let (status, body) = s.say(s.dm, "안녕").await;
    assert_eq!(status, 201, "보낼 곳이 없어요 {body}");
    sqlx::query("UPDATE workspace_provider_link SET enabled=true WHERE workspace_id=$1")
        .bind(s.w.ws)
        .execute(&s.w.db)
        .await
        .unwrap();
    let before = s.written().await;
    assert_eq!(s.say(s.dm, "안녕").await, (409, refusal(&[])));
    assert_eq!(s.written().await, before);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_schedule_asks_when_made_and_again_when_sent() {
    let s = Scene::new().await;
    let tag = format!("@{} 요약해 줘", s.handle);
    let make = format!("channels/{}/scheduled-messages", s.room);
    let when = Utc::now().timestamp_millis() + 600_000;
    let request =
        |text: &str| json!({"body": text, "sendAtMs": when, "clientRequestId": Uuid::new_v4()});
    let before = s.written().await;
    let made = s.call(Method::POST, &make, &s.w.jwt, request(&tag)).await;
    assert_eq!(made, (409, refusal(&[KEY, OTHER])));
    let to_dm = format!("channels/{}/scheduled-messages", s.dm);
    let made = s
        .call(Method::POST, &to_dm, &s.w.jwt, request("안녕"))
        .await;
    assert_eq!(made, (409, refusal(&[KEY, OTHER])));
    assert_eq!(s.written().await, before);

    // 사람끼리 볼 글은 예약해 둘 수 있고, 고치면서 부르면 그때 물어요.
    let (status, plain) = s
        .call(Method::POST, &make, &s.w.jwt, request("내일 봐요"))
        .await;
    assert_eq!(status, 201, "{plain}");
    let id = plain["scheduledMessage"]["id"].as_str().unwrap().to_owned();
    let one = format!("scheduled-messages/{id}");
    let edit = json!({"body": tag});
    let edited = s.call(Method::PATCH, &one, &s.w.jwt, edit.clone()).await;
    assert_eq!(edited, (409, refusal(&[KEY, OTHER])));
    let kept = || async {
        sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
            "SELECT status, failure_reason, body FROM scheduled_message WHERE id=$1::uuid",
        )
        .bind(&id)
        .fetch_one(&s.w.db)
        .await
        .unwrap()
    };
    assert_eq!(
        kept().await,
        ("pending".into(), None, Some("내일 봐요".into()))
    );
    s.choose(&[KEY, OTHER], true).await;
    let (status, edited) = s.call(Method::PATCH, &one, &s.w.jwt, edit).await;
    assert_eq!(status, 200, "{edited}");

    // 게시하기 전에 거두면 글은 올라가지 않고, 예약은 본문과 함께 멈춰서 본인에게 보여요.
    s.choose(&[OTHER], false).await;
    sqlx::query("UPDATE scheduled_message SET send_at=now()-interval '1 second' WHERE id=$1::uuid")
        .bind(&id)
        .execute(&s.w.db)
        .await
        .unwrap();
    let before = s.written().await;
    let (_stop, stopped) = tokio::sync::watch::channel(false);
    let settings = SchedulerSettings::default();
    let pool = momo_app_pool().await;
    let mut memory = TickMemory::default();
    run_tick(&pool, &s.state, &settings, &mut memory, &stopped)
        .await
        .unwrap();
    let stopped_row = (
        "failed".into(),
        Some("not_allowed".into()),
        Some(tag.clone()),
    );
    assert_eq!(kept().await, stopped_row);
    let after = s.written().await;
    assert_eq!((after.0, after.1, after.3), (before.0, before.1, before.3));

    let now = format!("{one}/send-now");
    let refused = s.call(Method::POST, &now, &s.w.jwt, json!({})).await;
    assert_eq!(refused, (409, refusal(&[OTHER])));
    assert_eq!(kept().await, stopped_row);
    assert_eq!(s.written().await.1, before.1);
    s.choose(&[OTHER], true).await;
    let (status, sent) = s.call(Method::POST, &now, &s.w.jwt, json!({})).await;
    assert_eq!(status, 200, "{sent}");
    let done = s.written().await;
    assert_eq!((done.1, done.3), (before.1 + 1, before.3 + 1));
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn the_roster_names_where_each_agent_sends() {
    let s = Scene::new().await;
    let both = json!([{"key": KEY}, {"key": OTHER}]);
    assert_eq!(s.roster_targets(s.w.agent).await, both);
    // 사람 줄에는 칸이 없어요.
    let roster = s.roster(&s.w.jwt).await;
    let person = roster.iter().find(|m| m["id"] == s.w.owner.to_string());
    assert!(person.unwrap().get("aiConsentTargets").is_none());
    // 에이전트가 보낸 부탁이 아니라 명부에 보이는 에이전트만 알려요.
    let listed: Vec<&Value> = roster.iter().filter(|m| m["kind"] == "agent").collect();
    assert!(listed.iter().all(|m| m["aiConsentTargets"].is_array()));

    let hosted = seed_hosted_agent(&s.w.db, s.w.ws, s.w.owner, "outside", &[], true, false).await;
    join_channel(&s.w.db, s.w.ws, s.room, hosted.id).await;
    let connection: Uuid =
        sqlx::query_scalar("SELECT id FROM hosted_agent_connection WHERE agent_member_id=$1")
            .bind(hosted.id)
            .fetch_one(&s.w.db)
            .await
            .unwrap();
    let outside = json!([{"key": format!("connection:{connection}")}]);
    assert_eq!(s.roster_targets(hosted.id).await, outside);

    // 직접 처리하는 곳은 물을 곳이 아니라 비어 있어요.
    let local = Scene::on(World::empty(false).await).await;
    team_key(&local.w, 0, "https://local.example/v1", true, false, true).await;
    let mut consent = AiConsentSettings::at_start(&momo_app_pool().await, true)
        .await
        .unwrap();
    consent.local_origins = vec!["https://local.example:443".into()];
    let mut local = local;
    local.w.base = serve(state_with(consent).await).await;
    assert_eq!(local.roster_targets(local.w.agent).await, json!([]));
    let (status, body) = local.say(local.dm, "안녕").await;
    assert_eq!(status, 201, "{body}");
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn off_and_asking_send_as_before() {
    // 옛 공간은 적용일을 정하기 전까지 off예요.
    let mut s = Scene::on(World::with_keys(true).await).await;
    let tag = format!("@{} 요약해 줘", s.handle);
    let grew = |a: Written, b: Written| (b.0 - a.0, b.1 - a.1, b.2 - a.2, b.3 - a.3);
    let on = s.w.base.clone();
    let closed = serve(state_with(AiConsentSettings::default()).await).await;

    // 스위치가 꺼진 서버, 켰지만 off인 공간, 묻는 중인 공간이 모두 같은 글과 일감을 남겨요.
    let mut same = None;
    for step in ["closed", "off", "asking"] {
        s.w.base = if step == "closed" { &closed } else { &on }.clone();
        if step == "asking" {
            s.w.ask().await;
        }
        assert_eq!(
            s.roster_targets(s.w.agent).await,
            if step == "asking" {
                json!([{"key": KEY}, {"key": OTHER}])
            } else {
                Value::Null
            },
            "{step}"
        );
        let before = s.written().await;
        let (status, sent) = s.say(s.room, &tag).await;
        assert_eq!(status, 201, "{step} {sent}");
        let mut shape: Vec<String> = sent.as_object().unwrap().keys().cloned().collect();
        shape.sort();
        let left = (grew(before, s.written().await), shape);
        assert_eq!(same.get_or_insert_with(|| left.clone()), &left, "{step}");
    }
    assert_eq!(s.w.count().await, 0);
}

/// sqlx가 이 스레드에서 실행한 문장이에요. 시험 서버도 같은 스레드에서 돌아요.
#[derive(Clone, Default)]
pub(super) struct Statements(Arc<Mutex<Vec<String>>>);

impl Statements {
    pub(super) fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Statements {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        struct Text(String);
        impl tracing::field::Visit for Text {
            fn record_debug(&mut self, _: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!("{value:?} ");
            }
        }
        if event.metadata().target() == "sqlx::query" {
            let mut text = Text(String::new());
            event.record(&mut text);
            self.0.lock().unwrap().push(text.0);
        }
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_line_that_calls_nobody_costs_nothing_more() {
    use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};
    let mut s = Scene::new().await;
    let people = seed_channel(&s.w.db, s.w.ws, "dm", &[s.w.me, s.w.owner]).await;
    let (on, off) = (
        s.w.base.clone(),
        serve(state_with(AiConsentSettings::default()).await).await,
    );
    let seen = Statements::default();
    let _capture = tracing_subscriber::registry()
        .with(seen.clone())
        .set_default();
    for room in [people, s.room] {
        let mut counts = vec![];
        for base in [&off, &on, &off, &on] {
            s.w.base = base.clone();
            seen.0.lock().unwrap().clear();
            let (status, body) = s.say(room, "점심 먹어요").await;
            assert_eq!(status, 201, "{body}");
            let all = std::mem::take(&mut *seen.0.lock().unwrap());
            assert!(
                !all.iter().any(|text| text.contains("ai_consent")),
                "{all:?}"
            );
            counts.push(all.len());
        }
        assert!(counts[2] > 5, "문장을 세고 있어요 {counts:?}");
        assert_eq!(counts[2], counts[3], "{counts:?}");
    }
    // 꺼진 설치의 조회도 허락 표와 공간 단계를 읽지 않아요.
    seen.0.lock().unwrap().clear();
    s.w.base = off;
    assert_eq!(s.w.get().await["mode"], "off");
    let all = std::mem::take(&mut *seen.0.lock().unwrap());
    assert!(
        !all.iter().any(|text| text.contains("ai_consent")),
        "{all:?}"
    );
    // 같은 자로 재면 부른 글에서는 확인하는 문장이 보여요.
    s.w.base = on;
    assert_eq!(s.say(s.dm, "안녕").await.0, 409);
    let all = std::mem::take(&mut *seen.0.lock().unwrap());
    assert!(all.iter().any(|text| text.contains("ai_consent")));
}

impl Scene {
    async fn invite(&self) -> String {
        let body = json!({"role": "member", "maxUses": 5});
        let (status, made) = self
            .call(Method::POST, "invites", &self.w.admin, body)
            .await;
        assert_eq!(status, 201, "{made}");
        made["code"].as_str().unwrap().to_owned()
    }

    async fn public(&self, path: &str, body: Value) -> (u16, Value) {
        let url = format!("{}/v1/{path}", self.w.base);
        let response = reqwest::Client::new().post(url).json(&body).send().await;
        let response = response.unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn saved(&self, member: &Value) -> Vec<(String, bool, String)> {
        sqlx::query_as(
            "SELECT recipient_key, allowed, surface FROM ai_consent WHERE member_id=$1::uuid ORDER BY 1",
        )
        .bind(member.as_str().unwrap())
        .fetch_all(&self.w.db)
        .await
        .unwrap()
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn joining_saves_the_choice_of_a_new_account_only() {
    let mut s = Scene::new().await;
    team_key(&s.w, 2, "https://api.anthropic.com", true, false, true).await;
    let code = s.invite().await;
    let (status, preview) = s.public("join/preview", json!({"code": code})).await;
    assert_eq!(status, 200, "{preview}");
    // 회사 이름만 보여요. 주소만 아는 곳과 에이전트 이름은 없어요.
    let companies = json!({"aiConsentTargets": [
        {"key": "company:anthropic", "label": "Anthropic", "noticeVersion": 1},
        {"key": KEY, "label": "OpenAI", "noticeVersion": 1},
    ]});
    assert_eq!(preview, companies);
    for (_, dead) in [
        ("모르는 초대", Uuid::new_v4().to_string()),
        ("빈 초대", String::new()),
    ] {
        assert_eq!(s.public("join/preview", json!({"code": dead})).await.0, 404);
    }

    let password = Uuid::new_v4().to_string();
    let email = format!("{}@join.test", Uuid::new_v4());
    let pick = |key: &str, version: i32, allowed: bool| json!({"key": key, "noticeVersion": version, "allowed": allowed});
    let join = |code: &str, email: &str, choices: Value| {
        json!({"code": code, "email": email, "displayName": "새 사람", "password": password,
               "aiConsents": {"locale": "ko", "choices": choices}})
    };
    // 보인 뒤 판이 바뀐 곳, 보여 주지 않은 주소, 모르는 회사는 빼고 나머지를 저장해요.
    let choices = json!([
        pick(KEY, 1, true),
        pick("company:anthropic", 2, true),
        pick(OTHER, 1, true),
        pick("company:xai", 1, true),
    ]);
    let (status, joined) = s.public("join", join(&code, &email, choices)).await;
    assert_eq!(status, 201, "{joined}");
    let me = &joined["member"]["id"];
    let only = vec![(KEY.to_owned(), true, "join".to_owned())];
    assert_eq!(s.saved(me).await, only);

    // 이미 있는 계정으로 다시 들어오면 허락은 그대로예요.
    let next = s.invite().await;
    let no = json!([pick(KEY, 1, false), pick("company:anthropic", 1, true)]);
    let (status, again) = s.public("join", join(&next, &email, no.clone())).await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(s.saved(me).await, only);

    // 거절도 저장하고, 고르지 않으면 묻지 않은 채로 남아요.
    let other = format!("{}@join.test", Uuid::new_v4());
    let (status, joined) = s.public("join", join(&next, &other, no)).await;
    assert_eq!(status, 201, "{joined}");
    assert_eq!(
        s.saved(&joined["member"]["id"]).await,
        [
            ("company:anthropic".to_owned(), true, "join".to_owned()),
            (KEY.to_owned(), false, "join".to_owned()),
        ]
    );
    let mut plain = join(&next, &format!("{}@join.test", Uuid::new_v4()), json!([]));
    plain.as_object_mut().unwrap().remove("aiConsents");
    let (status, joined) = s.public("join", plain).await;
    assert_eq!(status, 201, "{joined}");
    assert!(s.saved(&joined["member"]["id"]).await.is_empty());

    sqlx::query("UPDATE invite_code SET revoked_at=now(), revoked_by=$2 WHERE workspace_id=$1")
        .bind(s.w.ws)
        .bind(s.w.owner)
        .execute(&s.w.db)
        .await
        .unwrap();
    assert_eq!(s.public("join/preview", json!({"code": next})).await.0, 404);

    // 꺼진 설치는 물을 곳이 없고 보낸 선택도 저장하지 않아요.
    s.w.base = serve(state_with(AiConsentSettings::default()).await).await;
    let code = s.invite().await;
    let none = (200, json!({"aiConsentTargets": []}));
    assert_eq!(s.public("join/preview", json!({"code": code})).await, none);
    let last = format!("{}@join.test", Uuid::new_v4());
    let yes = json!([pick(KEY, 1, true)]);
    let (status, joined) = s.public("join", join(&code, &last, yes)).await;
    assert_eq!(status, 201, "{joined}");
    assert!(s.saved(&joined["member"]["id"]).await.is_empty());
}
