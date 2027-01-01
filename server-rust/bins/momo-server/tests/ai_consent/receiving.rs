//! 누가 그 글을 받고, 받는 곳에 답할 수 있는지 확인해요(ADR-0251 5절).
//!
//! 409가 말한 열쇠는 어느 길에서든 본인의 목록에 있고 바로 답할 수 있어야 해요. 받지 않는 에이전트는 묻지 않아요.
use super::sending::{serve, state_with, Scene, Statements};
use super::*;
use crate::ai_consent_pg::consent_common::{answer, answer_all, refusal};

impl Scene {
    async fn sql(&self, statement: &str) {
        sqlx::raw_sql(statement)
            .execute(&self.w.db)
            .await
            .unwrap_or_else(|e| panic!("{statement}: {e}"));
    }

    async fn number(&self, query: &str) -> i64 {
        sqlx::query_scalar(query)
            .fetch_one(&self.w.db)
            .await
            .unwrap()
    }

    /// 다시 부르기 전까지 남은 것 전부예요. 승인 요청과 카드, 한도를 센 줄도 함께 세요.
    async fn left(&self) -> (sending::Written, i64, i64, i64, i64) {
        let ws = self.w.ws;
        let count = |table: &str| format!("SELECT count(*) FROM {table} WHERE workspace_id='{ws}'");
        (
            self.written().await,
            self.number(&count("dm_agent_admission")).await,
            self.number(&count("approval")).await,
            self.number(&count("team_subscription_turn")).await,
            self.number(&count("work_session")).await,
        )
    }

    async fn post(&self, token: &str, path: &str, body: Value) -> (u16, Value) {
        self.call(Method::POST, path, token, body).await
    }

    async fn say_as(&self, token: &str, room: Uuid, body: Value) -> (u16, Value) {
        let mut body = body;
        body["clientMsgId"] = json!(Uuid::new_v4());
        self.post(token, &format!("channels/{room}/messages"), body)
            .await
    }

    async fn plan(&self, token: &str, room: Uuid, body: Value) -> (u16, Value) {
        let mut body = body;
        body["clientRequestId"] = json!(Uuid::new_v4());
        body["sendAtMs"] = json!(Utc::now().timestamp_millis() + 600_000);
        self.post(token, &format!("channels/{room}/scheduled-messages"), body)
            .await
    }

    /// 받은 409의 열쇠에 앱처럼 답해요. 목록에 없거나 받지 않으면 시험이 멈춰요.
    async fn answer_refusal(&self, door: &str, token: &str, refused: &(u16, Value)) {
        let url = format!("{}/v1/workspaces/{}/{OWN}", self.w.base, self.w.ws);
        answer_all(door, &url, token, refused).await;
    }

    /// 팀 구독으로 답하는 에이전트예요. 한 사람이 한 시간에 부를 수 있는 수를 정해요.
    async fn subscribed(&self, hourly: i32) -> SeededAgent {
        let (ws, owner) = (self.w.ws, self.w.owner);
        let agent = seed_managed_agent(&self.w.db, ws, owner, "team").await;
        let id = agent.id;
        self.sql(&format!(
            "UPDATE agent SET classification='team', classification_status='classified', classification_pending_reason=NULL,
                    classification_source='team_registration', classified_at=now(), registered_by_member_id='{owner}'
              WHERE member_id='{id}';
             INSERT INTO agent_provider_pin (agent_member_id,workspace_id,kind,pinned_by,model_provider,model_id)
             VALUES ('{id}','{ws}','operator_env','{owner}','openai-codex','sub-model');
             INSERT INTO team_subscription_turn_policy (workspace_id,max_concurrent_per_requester,max_hourly_per_requester)
             VALUES ('{ws}',9,{hourly})"
        ))
        .await;
        agent
    }

    /// 운영자가 OpenAI 주소를 둔 서버로 바꿔요.
    async fn with_operator_address(&mut self) {
        let mut settings = SettingsConfig::default();
        settings.env_provider.base_url = "https://api.openai.com/v1".into();
        settings.env_provider.bearer = Uuid::new_v4().to_string();
        let consent = AiConsentSettings::at_start(&momo_app_pool().await, true).await;
        let state = state_with(consent.unwrap()).await.with_settings(settings);
        self.w.base = serve(state).await;
    }

    /// 살아 있는 기기예요.
    async fn host(&self, scope: &str, owner: Uuid) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO work_host (workspace_id,scope,owner_member_id,type,display_name,public_key,capabilities,last_seen_at)
             VALUES ($1,$2,$3,'workd','기기',encode(gen_random_bytes(32),'base64'),'{}',clock_timestamp()) RETURNING id",
        )
        .bind(self.w.ws)
        .bind(scope)
        .bind(owner)
        .fetch_one(&self.w.db)
        .await
        .unwrap()
    }

    /// 주인이 맡겼다가 기기가 사라져 멈춘 일이에요.
    async fn stopped_work(&self) -> Uuid {
        let (ws, owner) = (self.w.ws, self.w.owner);
        self.sql(&format!(
            "INSERT INTO work_tool_profile (workspace_id,tool_key,display_name,launch_template,enabled,created_by,updated_by)
             VALUES ('{ws}','codex','codex','{{\"command\":\"never-run\",\"arguments\":[]}}',true,'{owner}','{owner}')
             ON CONFLICT (workspace_id,tool_key) DO UPDATE SET enabled=true"
        ))
        .await;
        let gone = self.host("workspace", owner).await;
        let body = json!({"channelId": self.room, "hostId": gone, "tool": "codex", "label": "이어서 할 일"});
        let (status, made) = self.post(&self.w.admin, "work-sessions", body).await;
        assert_eq!(status, 201, "{made}");
        let id = made["workSession"]["id"].as_str().unwrap();
        self.sql(&format!(
            "UPDATE work_session SET status='orphaned', host_lost_at=clock_timestamp() WHERE id='{id}'"
        ))
        .await;
        id.parse().unwrap()
    }

    /// 기기가 이 일에서 어느 에이전트가 일하는지 알려요.
    async fn reported(&self, work: Uuid, agent: Uuid) {
        let (ws, room, owner) = (self.w.ws, self.room, self.w.owner);
        self.sql(&format!(
            "WITH s AS (UPDATE channel_seq SET last_seq=last_seq+1 WHERE channel_id='{room}' RETURNING last_seq)
             INSERT INTO message (workspace_id,channel_id,seq,hlc_ts,hlc_count,author_member_id,type,body,props,root_id)
             SELECT '{ws}','{room}',last_seq,1,0,'{owner}','system','agent status',
                    jsonb_build_object('kind','work_session_event','event',jsonb_build_object('agent_member_id','{agent}')),
                    (SELECT root_message_id FROM work_session WHERE id='{work}') FROM s"
        ))
        .await;
    }

    async fn member(&self, handle: &str) -> (Uuid, String) {
        let person = seed_human(&self.w.db, self.w.ws, "member", handle).await;
        join_channel(&self.w.db, self.w.ws, self.room, person.0).await;
        person
    }

    /// 에이전트가 없는 두 사람의 대화예요.
    async fn people(&self) -> Uuid {
        seed_channel(&self.w.db, self.w.ws, "dm", &[self.w.me, self.w.owner]).await
    }

    /// 하루가 지나 아무도 답하지 않은 요청이에요. 가장 최근 것의 번호예요.
    async fn ran_out(&self, room: Uuid) -> Uuid {
        let request: Uuid = sqlx::query_scalar(
            "SELECT id FROM dm_agent_admission WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 1",
        )
        .bind(room)
        .fetch_one(&self.w.db)
        .await
        .unwrap();
        self.sql(&format!(
            "UPDATE dm_agent_admission SET expires_at=expires_at-interval '25 hours' WHERE id='{request}';
             UPDATE approval SET expires_at=expires_at-interval '25 hours' WHERE payload->>'dm_admission_id'='{request}';
             UPDATE agent_run SET deadline_at=deadline_at-interval '25 hours' WHERE input->>'dm_admission_id'='{request}'"
        ))
        .await;
        request
    }

    async fn cometto(&self) {
        let (ws, agent) = (self.w.ws, self.w.agent);
        self.sql(&format!(
            "UPDATE workspace SET settings = settings || jsonb_build_object('team_ai_agent_member_id','{agent}') WHERE id='{ws}'"
        ))
        .await;
    }

    async fn connection(&self, agent: Uuid) -> String {
        let id: Uuid =
            sqlx::query_scalar("SELECT id FROM hosted_agent_connection WHERE agent_member_id=$1")
                .bind(agent)
                .fetch_one(&self.w.db)
                .await
                .unwrap();
        format!("connection:{id}")
    }
}

fn task(agent: Uuid) -> Value {
    json!({"agent_member_id": agent, "client_run_id": Uuid::new_v4(),
           "input": {"type": "work", "title": "정리", "brief": "열린 일을 정리해 주세요"}})
}

fn made_id(made: &Value) -> String {
    let id = made["scheduledMessage"]["id"].as_str();
    id.unwrap_or_else(|| panic!("예약이 있어야 해요. {made}"))
        .to_owned()
}

/// 글 없이 맡기는 일도 부탁이에요. 거절하면 실행 · 한도 셈 · outbox · 일감이 모두 0이에요.
/// Falsified by: agent_runs::create에서 check_in_tx나 되돌리기를 빼요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_task_request_waits_for_consent() {
    let mut s = Scene::new().await;
    s.with_operator_address().await;
    let team = s.subscribed(20).await;
    join_channel(&s.w.db, s.w.ws, s.room, team.id).await;
    let path = format!("channels/{}/agent-runs", s.room);
    let audits = format!(
        "SELECT count(*) FROM audit_log WHERE workspace_id='{}' AND action='agent.work.queued'",
        s.w.ws
    );
    for (agent, keys, counted) in [(s.w.agent, &[KEY, OTHER][..], 0), (team.id, &[KEY][..], 1)] {
        s.forget().await;
        let body = task(agent);
        let before = s.left().await;
        let noted = s.number(&audits).await;
        let refused = s.post(&s.w.jwt, &path, body.clone()).await;
        assert_eq!(refused, (409, refusal(keys)));
        assert_eq!(s.left().await, before, "아무것도 남지 않아요");
        assert_eq!(s.number(&audits).await, noted);

        s.answer_refusal("작업 요청", &s.w.jwt, &refused).await;
        let (status, made) = s.post(&s.w.jwt, &path, body.clone()).await;
        assert_eq!(status, 201, "{made}");
        let after = s.left().await;
        assert_eq!(after.0 .3, before.0 .3 + 1, "실행은 하나예요");
        assert_eq!(after.3, before.3 + counted, "한도 셈");
        // 같은 요청을 다시 보내면 만든 실행을 그대로 돌려줘요. 새 일이 아니라 다시 묻지 않아요.
        s.forget().await;
        let (status, again) = s.post(&s.w.jwt, &path, body).await;
        assert_eq!((status, &again["id"]), (200, &made["id"]));
        assert_eq!(s.left().await, after);
    }
}

/// 409가 말한 모든 열쇠는 본인 목록에 있고 바로 답할 수 있어요. 새 길은 이 표에 한 줄을 더해요.
/// 서명이 필요한 두 길(내 기기에 맡기기 · 이어 쓰기)은 제 묶음에서 같은 도우미로 확인해요.
/// Falsified by: add_hosts에서 공간의 기기나 처음 이어 가는 사람을 빼요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn every_refused_key_is_on_my_list_and_can_be_answered() {
    let s = Scene::new().await;
    let ws = s.w.ws;
    s.sql(&format!(
        "UPDATE agent SET max_concurrent_runs=20 WHERE workspace_id='{ws}'"
    ))
    .await;
    let (me, owner) = (&s.w.jwt, &s.w.admin);
    let tag = format!("@{} 요약해 줘", s.handle);
    let send = |room: Uuid| format!("channels/{room}/messages");
    let plan = format!("channels/{}/scheduled-messages", s.room);
    let later = Utc::now().timestamp_millis() + 600_000;
    let message = |text: &str| json!({"clientMsgId": Uuid::new_v4(), "body": text});
    let schedule =
        |text: &str| json!({"clientRequestId": Uuid::new_v4(), "body": text, "sendAtMs": later});

    // 주인이 부르면 기기와 바깥 연결까지 한 번에 물어요.
    let computer = seed_subscription_agent(&s.w.db, s.w.ws, s.w.owner, "computer", true).await;
    let outside = seed_hosted_agent(&s.w.db, s.w.ws, s.w.owner, "outside", &[], true, false).await;
    for agent in [&computer, &outside] {
        join_channel(&s.w.db, s.w.ws, s.room, agent.id).await;
    }
    let everyone = format!(
        "@{} @{} @{} 요약해 줘",
        computer.handle, outside.handle, s.handle
    );
    // 남이 시작한 일을 처음 이어 가는 사람이에요. 공간의 기기와 자기 기기로 이어 가요.
    let (newcomer, newcomer_jwt) = s.member("newcomer").await;
    let shared = s.host("workspace", s.w.owner).await;
    let own = s.host("member", newcomer).await;
    let resume = |work: Uuid| format!("work-sessions/{work}/resume");
    let (first, second) = (s.stopped_work().await, s.stopped_work().await);

    // 고칠 예약과 멈춘 예약, 다시 물을 요청을 미리 만들어요.
    let (_, plain) = s.post(me, &plan, schedule("내일 봐요")).await;
    let edit = format!("scheduled-messages/{}", made_id(&plain));
    s.choose(&[KEY, OTHER], true).await;
    let (_, kept) = s.post(me, &plan, schedule(&tag)).await;
    let send_now = format!("scheduled-messages/{}/send-now", made_id(&kept));
    let people = s.people().await;
    assert_eq!(s.say(people, &tag).await.0, 201);
    let again = format!(
        "channels/{people}/dm-agent-requests/{}/again",
        s.ran_out(people).await
    );

    let post = Method::POST;
    let doors = [
        ("1:1", me, post.clone(), send(s.dm), message("안녕")),
        ("태그", me, post.clone(), send(s.room), message(&tag)),
        (
            "여럿",
            owner,
            post.clone(),
            send(s.room),
            message(&everyone),
        ),
        ("예약", me, post.clone(), plan.clone(), schedule(&tag)),
        ("예약 고치기", me, Method::PATCH, edit, json!({"body": tag})),
        ("지금 보내기", me, post.clone(), send_now, json!({})),
        (
            "작업 요청",
            me,
            post.clone(),
            format!("channels/{}/agent-runs", s.room),
            task(s.w.agent),
        ),
        ("다시 묻기", me, post.clone(), again, json!({})),
        (
            "공간의 기기로 이어 가기",
            &newcomer_jwt,
            post.clone(),
            resume(first),
            json!({"targetHostId": shared}),
        ),
        (
            "내 기기로 이어 가기",
            &newcomer_jwt,
            post,
            resume(second),
            json!({"targetHostId": own}),
        ),
    ];
    for (door, token, method, path, body) in doors {
        s.forget().await;
        let before = s.left().await;
        let refused = s.call(method.clone(), &path, token, body.clone()).await;
        let mut after = s.left().await;
        if door == "지금 보내기" {
            // 예약이 멈췄다고 본인에게 알리는 신호 하나는 남아요.
            assert_eq!(after.0 .2, before.0 .2 + 1, "{door}");
            after.0 .2 = before.0 .2;
        }
        assert_eq!(after, before, "{door}: 아무것도 남지 않아요");
        s.answer_refusal(door, token, &refused).await;
        let (status, done) = s.call(method, &path, token, body).await;
        assert!(status < 300, "{door}: 답하면 보낼 수 있어요. {done}");
    }
}

/// 어느 에이전트의 일인지 알지만 그 주소를 읽지 못하면 기기 연결만 허락받아 보내지 않아요.
/// Falsified by: device_in_tx에서 읽지 못한 주소를 보는 줄을 빼요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn an_unreadable_address_is_not_asked_about_as_a_device() {
    let s = Scene::on(World::empty(false).await).await;
    team_key(
        &s.w,
        0,
        "https://unreadable.example:65536",
        true,
        false,
        true,
    )
    .await;
    let (person, jwt) = s.member("carrier").await;
    let target = s.host("workspace", s.w.owner).await;
    let work = s.stopped_work().await;
    s.reported(work, s.w.agent).await;
    let device = format!("connection:{}", Uuid::new_v5(&s.w.ws, target.as_bytes()));
    answer(&s.w.db, s.w.ws, person, &device, true).await;
    let (path, body) = (
        format!("work-sessions/{work}/resume"),
        json!({"targetHostId": target}),
    );
    let before = s.left().await;
    let refused = s.post(&jwt, &path, body.clone()).await;
    assert_eq!(refused, (409, refusal(&[])));
    assert_eq!(s.left().await, before);

    // 관리자가 그 키를 끄고 새 키를 두면 기기가 아니라 그 회사를 물어요.
    let ws = s.w.ws;
    s.sql(&format!(
        "UPDATE workspace_provider_link SET enabled=false WHERE workspace_id='{ws}'"
    ))
    .await;
    team_key(&s.w, 1, "https://api.openai.com/v1", true, false, true).await;
    let refused = s.post(&jwt, &path, body.clone()).await;
    assert_eq!(refused, (409, refusal(&[KEY])));
    s.answer_refusal("이어 가기", &jwt, &refused).await;
    let (status, done) = s.post(&jwt, &path, body).await;
    assert_eq!(status, 201, "{done}");
}

/// 아무도 답하지 않은 부름을 다시 물으면 모두 허락한 뒤 일감이 돼요. 그래서 부른 사람의 허락을 앞에서 다시 봐요.
/// Falsified by: again_in_tx에서 확인을 빼거나, 지난 요청을 닫은 뒤로 옮겨요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn asking_again_waits_for_consent() {
    let s = Scene::new().await;
    let room = s.people().await;
    let tag = format!("@{} 요약해 줘", s.handle);
    s.choose(&[KEY, OTHER], true).await;
    let (status, sent) = s.say(room, &tag).await;
    assert_eq!(status, 201, "{sent}");
    let path = |request| format!("channels/{room}/dm-agent-requests/{request}/again");
    let asked = s.ran_out(room).await;
    s.choose(&[OTHER], false).await;
    let states = format!(
        "SELECT count(*) FROM approval WHERE workspace_id='{}' AND status='pending'",
        s.w.ws
    );
    let (before, open) = (s.left().await, s.number(&states).await);
    let refused = s.post(&s.w.jwt, &path(asked), json!({})).await;
    assert_eq!(refused, (409, refusal(&[OTHER])));
    assert_eq!(s.left().await, before);
    assert_eq!(s.number(&states).await, open, "지난 카드도 그대로예요");
    s.choose(&[OTHER], true).await;
    let (status, done) = s.post(&s.w.jwt, &path(asked), json!({})).await;
    assert_eq!(status, 201, "{done}");
    assert_eq!(s.left().await.1, before.1 + 1);

    // 글 없이 부른 것은 자리만 주고 일감이 없어요. 허락이 없어도 다시 물을 수 있어요.
    let other = seed_managed_agent(&s.w.db, s.w.ws, s.w.owner, "wordless").await;
    s.forget().await;
    let call = format!("channels/{room}/dm-agents");
    let (status, called) = s
        .post(&s.w.admin, &call, json!({"agentMemberId": other.id}))
        .await;
    assert_eq!(status, 201, "{called}");
    let asked = s.ran_out(room).await;
    let (status, done) = s.post(&s.w.admin, &path(asked), json!({})).await;
    assert_eq!(status, 201, "{done}");
}

/// 답하는 주소와 요약하는 주소는 따로예요. 보통 에이전트는 답하는 곳만, 코메토는 둘 다 봐요.
/// Falsified by: 두 표시를 하나로 합치거나 어느 한쪽을 빼요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn reply_and_summary_addresses_are_judged_apart() {
    let broken = "https://unreadable.example:65536";
    let fine = "https://api.openai.com/v1";
    let blocked = (409, refusal(&[]));
    let asked = (409, refusal(&[KEY]));
    for (what, keys, ordinary, cometto) in [
        (
            "요약하는 키 하나만 있고 읽지 못해요",
            &[(broken, false, true)][..],
            None,
            &blocked,
        ),
        (
            "요약하는 키만 읽지 못해요",
            &[(fine, true, false), (broken, false, true)][..],
            Some(&asked),
            &blocked,
        ),
        (
            "예비로 답하는 키를 읽지 못해요",
            &[(fine, true, false), (broken, true, false)][..],
            Some(&blocked),
            &blocked,
        ),
        (
            "모두 읽어요",
            &[(fine, true, false), (fine, false, true)][..],
            Some(&asked),
            &asked,
        ),
    ] {
        let s = Scene::on(World::empty(false).await).await;
        for (at, (url, reply, summary)) in keys.iter().enumerate() {
            team_key(&s.w, at as i32, url, *reply, *summary, true).await;
        }
        let said = s.say(s.dm, "안녕").await;
        match ordinary {
            Some(expected) => assert_eq!(&said, expected, "{what}"),
            None => assert_eq!(said.0, 201, "{what} {}", said.1),
        }
        s.cometto().await;
        assert_eq!(&s.say(s.dm, "안녕").await, cometto, "코메토: {what}");
        // 읽지 못한 자리는 어느 쪽이든 본인의 목록에 보여요.
        let unread = keys.iter().any(|(url, _, _)| *url == broken);
        assert_eq!(
            s.w.get().await.get("unavailable").is_some(),
            unread,
            "{what}"
        );
    }
}

/// 받지 않고 건너뛴 에이전트는 묻지 않아요. 사람끼리는 그 글을 그대로 봐요.
/// Falsified by: 일감을 만들기 전에 받을 에이전트로 적어요. 세 길을 따로 봐요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn an_agent_that_is_skipped_is_not_asked_about() {
    let mut s = Scene::new().await;
    s.with_operator_address().await;
    let team = s.subscribed(0).await;
    let (ws, me, id) = (s.w.ws, s.w.me, team.id);
    join_channel(&s.w.db, ws, s.room, id).await;
    let dm = seed_channel(&s.w.db, ws, "dm", &[me, id]).await;
    let shared = seed_channel(&s.w.db, ws, "dm", &[me, s.w.owner, id]).await;
    let root = s.wrote(s.room, id, None).await;
    let said = s.wrote(shared, id, None).await;
    let tag = format!("@{} 요약해 줘", team.handle);
    let doors = [
        ("태그", s.room, json!({"body": tag})),
        ("1:1", dm, json!({"body": "오늘 할 일을 알려 줘"})),
        (
            "스레드",
            s.room,
            json!({"body": "이것도 봐 줘", "rootId": root}),
        ),
        (
            "인용",
            shared,
            json!({"body": "이것도 고쳐 줘", "replyToId": said}),
        ),
    ];
    let runs = s.written().await.3;
    for (door, room, body) in &doors {
        let (status, sent) = s.say_as(&s.w.jwt, *room, body.clone()).await;
        assert_eq!(
            status, 201,
            "{door}: 한도가 0이라 아무도 받지 않아요. {sent}"
        );
    }
    assert_eq!(s.written().await.3, runs);
    // 받을 수 있게 되면 같은 글을 모두 물어요.
    s.sql(&format!(
        "UPDATE team_subscription_turn_policy SET max_hourly_per_requester=20 WHERE workspace_id='{ws}'"
    ))
    .await;
    for (door, room, body) in &doors {
        let refused = s.say_as(&s.w.jwt, *room, body.clone()).await;
        assert_eq!(refused, (409, refusal(&[KEY])), "{door}");
    }
}

/// 초대로 들어온 에이전트의 승인 카드가 더 받지 못하면 이어 쓴 글은 아무에게도 가지 않아요.
/// Falsified by: 카드가 찬 글도 받을 에이전트로 적어요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_line_that_a_full_card_does_not_take_is_not_asked_about() {
    let s = Scene::new().await;
    let (ws, owner) = (s.w.ws, s.w.owner);
    let guest = seed_hosted_agent(&s.w.db, ws, owner, "invited", &[], true, false).await;
    join_channel(&s.w.db, ws, s.room, guest.id).await;
    // 들어온 길은 만든 뒤 바뀌지 않아요. 시험에서만 그 규칙을 잠깐 풀어 초대로 들어온 연결을 만들어요.
    let mut tx = s.w.db.begin().await.unwrap();
    sqlx::raw_sql(&format!(
        "SET LOCAL session_replication_role = replica;
         UPDATE hosted_agent_connection SET entry_path='invite' WHERE agent_member_id='{}'",
        guest.id
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let key = s.connection(guest.id).await;
    answer(&s.w.db, ws, owner, &key, true).await;
    let call = json!({"body": format!("@{} 요약해 줘", guest.handle)});
    let (status, called) = s.say_as(&s.w.admin, s.room, call).await;
    assert_eq!(status, 201, "{called}");
    let cards =
        format!("SELECT count(*) FROM approval WHERE workspace_id='{ws}' AND status='pending'");
    assert_eq!(s.number(&cards).await, 1, "승인을 기다려요");

    let line = json!({"body": "이것도 봐 줘", "rootId": called["id"]});
    s.forget().await;
    let refused = s.say_as(&s.w.admin, s.room, line.clone()).await;
    assert_eq!(refused, (409, refusal(&[&key])), "카드가 받을 글이에요");
    s.sql(&format!(
        "UPDATE approval SET payload = jsonb_set(payload,'{{waiting_calls}}',
            (SELECT jsonb_agg(jsonb_build_object('message_id',gen_random_uuid(),'calls',true,'from_app',false,'routing',null))
               FROM generate_series(1,50)))
          WHERE workspace_id='{ws}' AND status='pending'"
    ))
    .await;
    let (status, sent) = s.say_as(&s.w.admin, s.room, line).await;
    assert_eq!(status, 201, "카드가 차서 받지 않아요. {sent}");
}

/// 부른 에이전트가 쓰는 곳만 읽어요. 허락을 켰을 때 더해지는 문장 수를 자리마다 고정해요.
/// Falsified by: 설치 키나 요약 주소를 필요하지 않을 때도 읽어요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn only_what_the_called_agents_use_is_read() {
    use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};
    let seen = Statements::default();
    let _capture = tracing_subscriber::registry()
        .with(seen.clone())
        .set_default();
    let off = serve(state_with(AiConsentSettings::default()).await).await;
    let mut found = vec![];
    for (what, spaces_keys, cometto) in [
        ("공간 키도 코메토도 없어요", false, false),
        ("공간 키만 있어요", true, false),
        ("코메토만 있어요", false, true),
    ] {
        let world = if spaces_keys {
            World::new().await
        } else {
            World::empty(false).await
        };
        let mut s = Scene::on(world).await;
        if cometto {
            s.cometto().await;
        }
        if spaces_keys {
            s.choose(&[KEY, OTHER], true).await;
        }
        let outside = seed_hosted_agent(
            &s.w.db,
            s.w.ws,
            s.w.owner,
            "outside",
            &[s.room],
            true,
            false,
        )
        .await;
        join_channel(&s.w.db, s.w.ws, s.room, outside.id).await;
        let key = s.connection(outside.id).await;
        answer(&s.w.db, s.w.ws, s.w.owner, &key, true).await;
        let on = s.w.base.clone();
        let mut added = vec![];
        for door in ["명부", "부르기", "바깥 에이전트 부르기"] {
            let mut counts = vec![];
            for base in [&off, &on, &off, &on] {
                s.w.base = base.clone();
                seen.take();
                match door {
                    "명부" => drop(s.roster(&s.w.jwt).await),
                    _ => {
                        let (token, handle) = if door == "부르기" {
                            (&s.w.jwt, &s.handle)
                        } else {
                            (&s.w.admin, &outside.handle)
                        };
                        let body = json!({"body": format!("@{handle} 요약해 줘")});
                        let (status, sent) = s.say_as(token, s.room, body).await;
                        assert_eq!(status, 201, "{what} {door} {sent}");
                    }
                }
                counts.push(seen.take().len());
            }
            added.push(counts[3] - counts[2]);
        }
        found.push((what, added));
    }
    // 단계 · 에이전트 · 공간 키를 읽고, 공간 키가 없으면 설치 키를 둘에, 코메토의 요약 주소를 다섯에 읽어요.
    // 부를 때는 물을 곳이 있으면 허락을 한 번 더 읽어요.
    assert_eq!(
        found,
        [
            ("공간 키도 코메토도 없어요", vec![5, 5, 3]),
            ("공간 키만 있어요", vec![3, 4, 3]),
            ("코메토만 있어요", vec![10, 10, 3]),
        ]
    );
}

/// 들어와도 되는지 이미 묻고 있거나 오늘 더 물을 수 없으면 글을 건네지 않아요. 예약할 때도 그 허락은 묻지 않아요. 이제 아무도
/// 허락할 수 없는 요청은 게시가 먼저 닫으니 기다리는 것으로 치지 않아요.
/// Falsified by: 예약의 사전 확인에서 held_back_in_tx를 빼거나, 끝난 요청도 기다리는 것으로 세요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_schedule_asks_nothing_for_a_call_that_is_held_back() {
    let s = Scene::new().await;
    let (ws, me) = (s.w.ws, s.w.me);
    let call = || json!({"body": format!("@{} 요약해 줘", s.handle)});
    let team = refusal(&[KEY, OTHER]);
    for why in ["awaiting_consent", "request_limit", "nobody can say yes"] {
        let room = s.people().await;
        for key in [KEY, OTHER] {
            answer(&s.w.db, ws, me, key, true).await;
        }
        let times = if why == "request_limit" { 5 } else { 1 };
        for time in 1..=times {
            let (status, sent) = s.say_as(&s.w.jwt, room, call()).await;
            assert_eq!(status, 201, "{why} {time} {sent}");
            if why == "request_limit" {
                s.ran_out(room).await;
            }
        }
        if why.starts_with("nobody") {
            s.sql(&format!(
                "UPDATE dm_agent_admission SET required_human_ids=ARRAY[gen_random_uuid()] WHERE channel_id='{room}'"
            ))
            .await;
        }
        s.forget().await;
        let planned = s.plan(&s.w.jwt, room, call()).await;
        let posted = s.say_as(&s.w.jwt, room, call()).await;
        if why.starts_with("nobody") {
            assert_eq!(posted, (409, team.clone()), "{why}");
            assert_eq!(planned, posted, "{why}");
        } else {
            assert_eq!(posted.0, 201, "{why} {}", posted.1);
            assert_eq!(posted.1["notDeliveredTo"][0]["reason"], why, "{}", posted.1);
            assert_eq!(planned.0, 201, "{why} {}", planned.1);
        }
    }
}

/// 이 채널에서 쓰기 전인 에이전트는 승인 카드가 부름을 받을 때만 글을 건네받아요. 카드를 더 띄울 수 없으면 예약할 때도 묻지 않아요.
/// Falsified by: 예약의 사전 확인에서 card_takes_a_call_in_tx를 빼요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_schedule_asks_nothing_where_no_card_can_be_raised() {
    let s = Scene::new().await;
    let (ws, me, jwt) = (s.w.ws, s.w.owner, &s.w.admin);
    let outside = seed_hosted_agent(&s.w.db, ws, me, "outside", &[], true, false).await;
    join_channel(&s.w.db, ws, s.room, outside.id).await;
    let key = s.connection(outside.id).await;
    let call = || json!({"body": format!("@{} 요약해 줘", outside.handle)});
    // 카드를 새로 띄울 수 있을 때, 이미 기다리는 카드에 얹힐 때, 초대로 온 에이전트의 카드에 기다리는 부름이 찼을 때, 한도에 찼을 때예요.
    for (what, asks) in [
        ("new", true),
        ("waits", true),
        ("crowded", false),
        ("full", false),
    ] {
        if what == "crowded" {
            s.sql(&format!(
                "SET session_replication_role = replica;
                 UPDATE hosted_agent_connection SET entry_path='invite' WHERE agent_member_id='{}';
                 SET session_replication_role = DEFAULT;
                 UPDATE approval SET payload=jsonb_set(payload,'{{waiting_calls}}',
                        (SELECT jsonb_agg(jsonb_build_object('message_id',gen_random_uuid())) FROM generate_series(1,50)))
                  WHERE workspace_id='{ws}' AND status='pending'",
                outside.id
            ))
            .await;
        }
        if what == "full" {
            s.sql(&format!(
                "UPDATE approval SET status='cancelled' WHERE workspace_id='{ws}' AND status='pending';
                 UPDATE hosted_agent_connection SET approved_channel_ids=ARRAY(SELECT gen_random_uuid() FROM generate_series(1,50))
                  WHERE agent_member_id='{}'",
                outside.id
            ))
            .await;
        }
        s.forget().await;
        let planned = s.plan(jwt, s.room, call()).await;
        let posted = s.say_as(jwt, s.room, call()).await;
        if asks {
            assert_eq!(posted, (409, refusal(&[&key])), "{what}");
            assert_eq!(planned, posted, "{what}");
        } else {
            assert_eq!((planned.0, posted.0), (201, 201), "{what} {}", planned.1);
        }
        answer(&s.w.db, ws, me, &key, true).await;
        let (status, sent) = s.say_as(jwt, s.room, call()).await;
        assert_eq!(status, 201, "{what} {sent}");
    }
}

/// 예약할 때 묻는 곳은 그 글을 게시할 때 묻는 곳과 같아요. 두 규칙이 갈라지면 빨개져요.
/// Falsified by: scheduled_consent_in_tx의 규칙 하나를 게시와 다르게 바꿔요.
#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn a_schedule_asks_what_posting_it_would_ask() {
    let s = Scene::new().await;
    let (ws, owner, me) = (s.w.ws, s.w.owner, s.w.me);
    let (person, member) = s.member("colleague").await;
    let outside = seed_hosted_agent(&s.w.db, ws, owner, "outside", &[], true, false).await;
    // 주인이 연결한 개인 에이전트예요. 이 채널과 대화에서는 주인이 확인한 뒤에만 넘겨요.
    let two = seed_channel(&s.w.db, ws, "dm", &[person, owner]).await;
    let rooms = [s.room, two];
    let private = seed_hosted_agent(&s.w.db, ws, owner, "private", &rooms, true, false).await;
    let id = private.id;
    for room in rooms {
        join_channel(&s.w.db, ws, room, id).await;
        s.sql(&format!(
            "INSERT INTO hosted_channel_call_policy (workspace_id,agent_member_id,channel_id,value,set_by_member_id)
             VALUES ('{ws}','{id}','{room}','confirm_first','{owner}')"
        ))
        .await;
    }
    s.sql(&format!(
        "UPDATE agent SET classification='personal', classification_status='classified', classification_pending_reason=NULL,
                classification_source='self_registration', classified_at=now(), personal_external_owner_id='{owner}'
          WHERE member_id='{id}';
         UPDATE workspace SET settings = settings || '{{\"member_personal_hosted_connections\":true}}' WHERE id='{ws}'"
    ))
    .await;
    let hidden = seed_managed_agent(&s.w.db, ws, owner, "hidden").await;
    let owners = seed_channel(&s.w.db, ws, "dm", &[owner, s.w.agent]).await;
    let people = s.people().await;
    let private_root = s.wrote(s.room, id, None).await;
    let root = s.wrote(s.room, s.w.agent, None).await;
    let (outside_key, private_key) = (s.connection(outside.id).await, s.connection(id).await);
    let team = &[KEY, OTHER][..];
    let call = |handle: &str| json!({"body": format!("@{handle} 요약해 줘")});
    let line = |text: String, root: Uuid| json!({"body": text, "rootId": root});
    let (guest, boss) = ((me, &s.w.jwt), (owner, &s.w.admin));
    let member = (person, &member);
    let cases = [
        ("1:1", guest, s.dm, json!({"body": "안녕"}), team),
        (
            "1:1에서 밖의 에이전트",
            boss,
            owners,
            call(&outside.handle),
            team,
        ),
        (
            "둘의 대화에서 밖의 에이전트",
            guest,
            people,
            call(&s.handle),
            team,
        ),
        (
            "채널에 없는 에이전트",
            boss,
            s.room,
            call(&outside.handle),
            &[],
        ),
        (
            "확인 뒤 전달",
            member,
            s.room,
            call(&private.handle),
            &[&private_key],
        ),
        (
            "확인 뒤 전달의 스레드",
            member,
            s.room,
            line("이것도 봐 줘".into(), private_root),
            &[],
        ),
        (
            "확인 뒤 전달을 이름으로",
            member,
            two,
            json!({"body": format!("{}, 요약해 줘", private.handle)}),
            &[],
        ),
        (
            "스레드",
            guest,
            s.room,
            line("이것도 봐 줘".into(), root),
            team,
        ),
        (
            "볼 수 없는 에이전트를 적은 스레드",
            guest,
            s.room,
            line(format!("@{} 이것도", hidden.handle), root),
            team,
        ),
    ];
    let everything = [KEY, OTHER, &outside_key, &private_key];
    for (what, (who, token), room, body, want) in cases {
        s.forget().await;
        let planned = s.plan(token, room, body.clone()).await;
        for key in everything {
            answer(&s.w.db, ws, who, key, true).await;
        }
        let (status, kept) = s.plan(token, room, body).await;
        assert_eq!(status, 201, "{what} {kept}");
        s.forget().await;
        let now = format!("scheduled-messages/{}/send-now", made_id(&kept));
        let posted = s.post(token, &now, json!({})).await;
        // 열쇠는 이름 순서로 와요.
        let mut want = want.to_vec();
        want.sort_unstable();
        if want.is_empty() {
            assert_eq!(
                (planned.0, posted.0),
                (201, 200),
                "{what} {} {}",
                planned.1,
                posted.1
            );
        } else {
            assert_eq!(posted, (409, refusal(&want)), "게시: {what}");
            assert_eq!(planned, posted, "예약: {what}");
        }
    }
}
