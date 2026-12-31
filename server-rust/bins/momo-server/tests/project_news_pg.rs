//! ADR-0236 §1. Exercise the real app and tenant roles.

use super::projects_pg::{
    agent_bearer, developer_token, id_of, seed_workspace, serve_router, stage_at, state,
    wait_for_lock_waiters, Person, Stage,
};
use momo_db::sqlx;
use momo_messaging::{agent_context_window_for_member_in_tx, search_messages, SearchScope};
use momo_server::routes::work_item_flow::{hand_on_held_step_in_tx, EndedBy, Via, Words};
use reqwest::Method;
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

const TITLE: &str = "배송표제8080";
const RESULT: &str = "배송결과8080";
const EARLY: &str = "이전결과8080";

struct News {
    s: Stage,
    project: String,
    channel: Uuid,
    stages: Vec<String>,
}

struct Waiting {
    path: String,
    step: Uuid,
    note: Uuid,
}

impl News {
    async fn new() -> Self {
        let s = Stage::with(|state| {
            state
                .with_projects_enabled(true)
                .with_channel_archive_enabled(true)
        })
        .await;
        let project = s.project(&s.lead).await;
        let detail = s.add(&s.lead, &project, s.member.id).await;
        let stages = (1..=5)
            .map(|at| stage_at(&detail, at)["id"].as_str().unwrap().to_owned())
            .collect();
        let channel = s
            .news_room("public", &[s.lead.id, s.member.id, s.other.id, s.agent])
            .await;
        s.link(&project, Some(channel)).await;
        Self {
            s,
            project,
            channel,
            stages,
        }
    }

    fn lookup(&self) -> String {
        format!("/channels/{}/project-news/lookup", self.channel)
    }

    async fn cards(&self, who: &Person, ids: &[Uuid]) -> Value {
        self.s
            .ok(who, Method::POST, &self.lookup(), json!({"messageIds":ids}))
            .await["cards"]
            .take()
    }

    async fn missing(&self, who: &Person, id: Uuid) {
        let s = &self.s;
        let ask = |id: Uuid| json!({"messageIds":[id]});
        let unknown = s
            .raw(&who.jwt, Method::POST, &self.lookup(), ask(Uuid::new_v4()))
            .await;
        assert_eq!(unknown.0, 404);
        assert_eq!(
            serde_json::from_str::<Value>(&unknown.1).unwrap(),
            json!({"error":{"message":"not found"}})
        );
        assert_eq!(
            s.raw(&who.jwt, Method::POST, &self.lookup(), ask(id)).await,
            unknown
        );
    }

    // A real hand-off, including the immutable step checks in 323. The early
    // note must never be chosen even if the last note has no results.
    async fn handoff(&self, id: Uuid, result: Option<&str>) -> Uuid {
        let s = &self.s;
        let mut tx = s.app_tx(s.ws).await;
        let note = sqlx::query_scalar(
            "UPDATE work_item_step SET holder_member_id = $3, holder_via = 'connection', \
                    holder_connection_id = gen_random_uuid(), token_hash = repeat('b',64), taken_at = now() \
              WHERE workspace_id = $1 AND work_item_id = $2 AND ended_at IS NULL RETURNING id"
        ).bind(s.ws).bind(id).bind(s.member.id).fetch_one(&mut *tx).await.unwrap();
        let by = EndedBy {
            member: s.member.id,
            via: Via::Connection,
        };
        let words = Words {
            done: Some("넘겼어요".into()),
            results: result.map(String::from),
            ..Words::default()
        };
        hand_on_held_step_in_tx(&mut tx, s.ws, id, by, words)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        note
    }

    async fn waiting(&self, result: Option<&str>) -> Waiting {
        let s = &self.s;
        let made = s
            .ok(
                &s.member,
                Method::POST,
                "/work-items",
                json!({"projectId":id_of(&self.project),"title":TITLE}),
            )
            .await;
        let item = &made["workItem"];
        let path = format!("/work-items/{}", item["number"]);
        let id = item["id"].as_str().unwrap().parse().unwrap();
        self.handoff(id, None).await;
        self.handoff(id, Some(EARLY)).await;
        let note = self.handoff(id, result).await;
        let step = self.open_step(&path).await;
        Waiting { path, step, note }
    }

    async fn open_step(&self, path: &str) -> Uuid {
        let current = self
            .s
            .ok(&self.s.member, Method::GET, path, Value::Null)
            .await;
        current["workItem"]["flow"]["stepId"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    }

    async fn approve(&self, item: &Waiting) -> Value {
        self.s
            .ok(
                &self.s.member,
                Method::POST,
                &format!("{}/confirm", item.path),
                json!({"stepId":item.step,"decision":"pass","note":{"results":"확인한사람의말"}}),
            )
            .await
    }

    async fn published(&self, item: &Waiting) -> Uuid {
        self.approve(item).await;
        sqlx::query_scalar(
            "SELECT n.message_id FROM project_news n JOIN work_item_step s \
               ON s.workspace_id = n.workspace_id AND s.work_item_id = n.work_item_id AND s.seq = n.confirm_seq \
              WHERE n.workspace_id = $1 AND s.id = $2"
        ).bind(self.s.ws).bind(item.step).fetch_one(&self.s.su).await.expect("one news card")
    }

    async fn edited(&self, msg: Uuid) -> i64 {
        let frames: Vec<(Uuid, Value)> = sqlx::query_as(
            "SELECT partition_key, payload #> '{data,payload}' FROM outbox WHERE workspace_id = $1 \
             AND payload->'data'->>'type' = 'message.edited' AND payload #>> '{data,payload,id}' = $2"
        ).bind(self.s.ws).bind(msg.to_string()).fetch_all(&self.s.su).await.unwrap();
        for (channel, payload) in &frames {
            assert_eq!(*channel, self.channel);
            assert_eq!(payload["body"], "업무 소식이 있어요");
            assert_eq!(
                payload["props"],
                json!({"kind":"project_news","source":"server.project_news.v1","announce":true})
            );
        }
        frames.len() as i64
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn only_pass_posts_once_and_only_done_finishes() {
    let n = News::new().await;
    let s = &n.s;
    for action in ["return", "skip", "move"] {
        let item = n.waiting(Some(RESULT)).await;
        let (path, body) = match action {
            "move" => ("move", json!({"stageId":n.stages[4]})),
            "return" => (
                "confirm",
                json!({"stepId":item.step,"decision":"return","reason":"다시"}),
            ),
            _ => ("confirm", json!({"stepId":item.step,"decision":"skip"})),
        };
        s.ok(
            &s.member,
            Method::POST,
            &format!("{}/{path}", item.path),
            body,
        )
        .await;
        if action == "skip" {
            let id = s.ok(&s.member, Method::GET, &item.path, Value::Null).await["workItem"]["id"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap();
            n.handoff(id, Some(RESULT)).await;
        }
        assert_eq!(s.count("project_news").await, 0);
        assert_eq!(s.count("message").await, 0);
    }
    let item = n.waiting(Some(RESULT)).await;
    let msg = n.published(&item).await;
    s.refused(
        &s.member,
        Method::POST,
        &format!("{}/confirm", item.path),
        json!({"stepId":item.step,"decision":"pass"}),
        409,
    )
    .await;
    assert_eq!(s.count("project_news").await, 1);
    assert_eq!(
        n.cards(&s.other, &[msg]).await,
        json!([{"messageId":msg,"title":TITLE,"result":RESULT,"done":false,"stageName":"확인"}])
    );

    // The last stage can ask first. Only actually reaching Done counts.
    let last = format!("{}/stages/{}", n.project, n.stages[4]);
    for on_done in ["ask", "continue"] {
        s.ok(
            &s.lead,
            Method::PATCH,
            &last,
            json!({"handler":{"kind":"person","memberId":null},"onDone":on_done}),
        )
        .await;
        let mut next = n.waiting(None).await;
        n.approve(&next).await;
        next.step = n.open_step(&next.path).await;
        let last_msg = n.published(&next).await;
        let cards = n.cards(&s.other, &[last_msg]).await;
        let done = on_done == "continue";
        assert_eq!(cards[0]["done"], done);
        assert_eq!(cards[0].get("stageName").is_none(), done);
        assert!(
            cards[0].get("result").is_none(),
            "a person's note is never handed on"
        );
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn only_the_previous_handoff_supplies_80_graphemes() {
    let n = News::new().await;
    let s = &n.s;
    let long = format!("첫째\n  둘째  {}", "🇰🇷".repeat(80));
    let mut item = n.waiting(Some(&long)).await;
    s.ok(
        &s.lead,
        Method::PATCH,
        &format!("{}/stages/{}", n.project, n.stages[3]),
        json!({"handler":{"kind":"person","memberId":s.lead.id}}),
    )
    .await;
    s.ok(
        &s.lead,
        Method::PATCH,
        &format!("{}/stages/{}", n.project, n.stages[3]),
        json!({"handler":{"kind":"person","memberId":null}}),
    )
    .await;
    item.step = n.open_step(&item.path).await;
    let msg = n.published(&item).await;
    assert_eq!(
        n.cards(&s.other, &[msg]).await[0]["result"],
        format!("첫째 둘째 {}…", "🇰🇷".repeat(73))
    );
    let empty = n.waiting(None).await;
    let msg = n.published(&empty).await;
    assert!(n.cards(&s.other, &[msg]).await[0].get("result").is_none());
    let exact = "e\u{301}".repeat(80);
    let msg = n.published(&n.waiting(Some(&exact)).await).await;
    assert_eq!(n.cards(&s.other, &[msg]).await[0]["result"], exact);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn fixed_line_has_no_content_search_wake_or_push() {
    let n = News::new().await;
    let s = &n.s;
    let item = n.waiting(Some(RESULT)).await;
    let device = Uuid::new_v4();
    sqlx::query("INSERT INTO device (id,workspace_id,member_id,platform) VALUES ($1,$2,$3,'ios')")
        .bind(device)
        .bind(s.ws)
        .bind(s.other.id)
        .execute(&s.su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO push_token (workspace_id,device_id,member_id,apns_token,env,topic) \
                 VALUES ($1,$2,$3,$4,'sandbox','app.test')",
    )
    .bind(s.ws)
    .bind(device)
    .bind(s.other.id)
    .bind(device.simple().to_string().repeat(2))
    .execute(&s.su)
    .await
    .unwrap();
    let msg = n.published(&item).await;
    let (kind, body, props, author, client): (String, String, Value, Uuid, Uuid) = sqlx::query_as(
        "SELECT type::text,body,props,author_member_id,client_msg_id FROM message WHERE id = $1",
    )
    .bind(msg)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(kind, "system");
    assert_eq!(body, "업무 소식이 있어요");
    assert_eq!(
        props,
        json!({"kind":"project_news","source":"server.project_news.v1","announce":true})
    );
    assert_eq!(
        author,
        momo_server::routes::work_item_handoffs::handoff_system_author_member_id(s.ws)
    );
    assert_eq!(
        client,
        Uuid::new_v5(
            &s.ws,
            format!("project-news:{}:{}", n.channel, item.step).as_bytes()
        )
    );
    assert_eq!(s.count("agent_run").await, 0);
    let frames: Vec<String> = sqlx::query_scalar(
        "SELECT payload::text FROM outbox WHERE workspace_id = $1 AND partition_key = $2",
    )
    .bind(s.ws)
    .bind(n.channel)
    .fetch_all(&s.su)
    .await
    .unwrap();
    assert!(frames.iter().any(|f| f.contains("업무 소식이 있어요")));
    for id in [id_of(&n.project), item.step, item.note] {
        assert!(!frames.join("").contains(&id.to_string()));
    }
    let mut tx = s.app_tx(s.ws).await;
    for text in [TITLE, RESULT, EARLY, "확인한사람의말"] {
        for table in ["message", "outbox", "audit_log", "project_news"] {
            let leaked: bool = sqlx::query_scalar(&format!(
                "SELECT EXISTS (SELECT 1 FROM {table} t WHERE workspace_id = $1 AND strpos(to_jsonb(t)::text,$2)>0)"
            )).bind(s.ws).bind(text).fetch_one(&s.su).await.unwrap();
            assert!(!leaked, "{table}");
        }
    }
    for query in [TITLE, RESULT, "업무 소식"] {
        let page = search_messages(
            &mut tx,
            s.ws,
            s.other.id,
            SearchScope::Channel(n.channel),
            query,
            None,
            10,
        )
        .await
        .unwrap();
        assert!(page.hits.is_empty());
        assert_eq!(page.total_count, Some(0));
    }
    let window = agent_context_window_for_member_in_tx(&mut tx, n.channel, msg, 10, Some(s.agent))
        .await
        .unwrap();
    assert!(window.is_empty());
    // Positive control on the same channel, person, device and notifier transaction.
    let mut mention = momo_messaging::NewMessage::text(n.channel, s.lead.id, "확인해 주세요");
    mention.props = json!({"mention_member_ids":[s.other.id]});
    // Give an otherwise deliverable mention the news flag, isolating its effect.
    let mut quiet = mention.clone();
    quiet.props["announce"] = props["announce"].clone();
    let quiet = momo_messaging::send_message_in_tx(&mut tx, s.ws, quiet)
        .await
        .unwrap();
    let control = momo_messaging::send_message_in_tx(&mut tx, s.ws, mention)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut notifier = s.su.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE momo_notifier")
        .execute(&mut *notifier)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
        .bind(s.ws.to_string())
        .execute(&mut *notifier)
        .await
        .unwrap();
    let targets = momo_push::judge_targets(&mut notifier, s.ws, control.message.id)
        .await
        .unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].member_id, s.other.id);
    assert_eq!(targets[0].device_id, device);
    assert_eq!(targets[0].reason, momo_push::PushReason::Mention);
    assert!(
        momo_push::judge_targets(&mut notifier, s.ws, quiet.message.id)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(momo_push::judge_targets(&mut notifier, s.ws, msg)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn lookup_obeys_membership_floor_and_50_id_limit() {
    let n = News::new().await;
    let s = &n.s;
    let a = n.published(&n.waiting(Some(RESULT)).await).await;
    let b = n.published(&n.waiting(None).await).await;
    let path = n.lookup();
    let body = |id: Uuid| json!({"messageIds":[id]});
    for bad in [
        json!({}),
        json!({"messageIds":[]}),
        json!({"messageIds":["bad"]}),
        json!({"messageIds":vec![a;51]}),
        json!({"messageIds":[a],"other":0}),
    ] {
        s.refused(&s.other, Method::POST, &path, bad, 400).await;
    }
    let ids = [a; 50];
    assert_eq!(n.cards(&s.other, &ids).await.as_array().unwrap().len(), 1);
    let cards = n.cards(&s.other, &[b, Uuid::new_v4(), a, b]).await;
    assert_eq!(cards[0]["messageId"], json!(b));
    assert_eq!(cards[1]["messageId"], json!(a));
    assert_eq!(cards.as_array().unwrap().len(), 2);
    let response = s
        .http
        .post(format!("{}/v1/workspaces/{}{path}", s.base, s.ws))
        .bearer_auth(&s.other.jwt)
        .json(&body(a))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.headers()["cache-control"]
        .to_str()
        .unwrap()
        .contains("no-store"));
    for token in [agent_bearer(s).await, developer_token(s, s.member.id).await] {
        let unknown = s
            .raw(&token, Method::POST, &path, body(Uuid::new_v4()))
            .await;
        assert_eq!(unknown.0, 403);
        assert_eq!(s.raw(&token, Method::POST, &path, body(a)).await, unknown);
    }
    n.missing(&s.owner, a).await;
    sqlx::query("INSERT INTO membership (workspace_id,channel_id,member_id) VALUES ($1,$2,$3)")
        .bind(s.ws)
        .bind(n.channel)
        .bind(s.owner.id)
        .execute(&s.su)
        .await
        .unwrap();
    assert_eq!(n.cards(&s.owner, &[a]).await[0]["title"], TITLE);
    sqlx::query("UPDATE membership SET history_from_seq=2 WHERE channel_id=$1 AND member_id=$2")
        .bind(n.channel)
        .bind(s.other.id)
        .execute(&s.su)
        .await
        .unwrap();
    n.missing(&s.other, a).await;
    assert_eq!(
        n.cards(&s.other, &[a, b]).await.as_array().unwrap().len(),
        1
    );
    sqlx::query("UPDATE membership SET role='guest' WHERE channel_id=$1 AND member_id=$2")
        .bind(n.channel)
        .bind(s.owner.id)
        .execute(&s.su)
        .await
        .unwrap();
    n.missing(&s.owner, b).await;
    s.workspace_role(s.other.id, "guest").await;
    n.missing(&s.other, b).await;
    s.leave_news_room(n.channel, s.member.id).await;
    n.missing(&s.member, b).await;
    s.make_confidential(n.channel).await;
    n.missing(&s.lead, a).await;
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn only_project_members_get_numbers() {
    let n = News::new().await;
    let s = &n.s;
    let item = n.waiting(Some(RESULT)).await;
    let msg = n.published(&item).await;
    let mut cards = n.cards(&s.other, &[msg]).await;
    assert_eq!(
        cards,
        json!([{"messageId":msg,"title":TITLE,"done":false,"stageName":"확인","result":RESULT}])
    );
    cards[0]["projectId"] = json!(id_of(&n.project));
    cards[0]["number"] = json!(item
        .path
        .trim_start_matches("/work-items/")
        .parse::<i64>()
        .unwrap());
    assert_eq!(n.cards(&s.member, &[msg]).await, cards);
    s.add(&s.lead, &n.project, s.other.id).await;
    assert_eq!(n.cards(&s.other, &[msg]).await, cards);
    sqlx::query("UPDATE message SET state='deleted', deleted_at=now() WHERE id=$1")
        .bind(msg)
        .execute(&s.su)
        .await
        .unwrap();
    n.missing(&s.member, msg).await;
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn linker_leaving_stops_posts_but_keeps_old_cards() {
    let n = News::new().await;
    let s = &n.s;
    let msg = n.published(&n.waiting(Some(RESULT)).await).await;
    s.leave_news_room(n.channel, s.lead.id).await;
    n.approve(&n.waiting(Some(RESULT)).await).await;
    assert_eq!(s.count("project_news").await, 1);
    assert_eq!(s.count("message").await, 1);
    assert_eq!(n.cards(&s.other, &[msg]).await[0]["result"], RESULT);
    assert_eq!(
        s.ok(&s.lead, Method::GET, &n.project, Value::Null).await["newsChannel"],
        json!({"linked":true,"stopped":true})
    );
    // A former lead who remains a channel member cannot publish through the old link either.
    sqlx::query("UPDATE membership SET left_at = NULL WHERE channel_id=$1 AND member_id=$2")
        .bind(n.channel)
        .bind(s.lead.id)
        .execute(&s.su)
        .await
        .unwrap();
    for (who, role) in [(s.member.id, "lead"), (s.lead.id, "member")] {
        s.ok(
            &s.lead,
            Method::PATCH,
            &format!("{}/members/{who}", n.project),
            json!({"role":role}),
        )
        .await;
    }
    n.approve(&n.waiting(Some(RESULT)).await).await;
    assert_eq!(s.count("project_news").await, 1);
    assert_eq!(n.cards(&s.other, &[msg]).await[0]["result"], RESULT);
    let detail = s.ok(&s.member, Method::GET, &n.project, Value::Null).await;
    assert_eq!(detail["newsChannel"]["stopped"], true);
    let saved = s
        .ok(
            &s.member,
            Method::PUT,
            &format!("{}/news-channel", n.project),
            json!({"channelId":n.channel}),
        )
        .await;
    assert_eq!(saved["newsChannel"]["stopped"], false);
    assert_eq!(n.edited(msg).await, 0);
    let new_msg = n.published(&n.waiting(None).await).await;
    let cards = n.cards(&s.other, &[msg, new_msg]).await;
    assert_eq!(cards[0]["messageId"], json!(msg));
    assert_eq!(cards[0]["result"], RESULT);
    assert_eq!(cards[1]["messageId"], json!(new_msg));
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn redaction_hides_result_and_rename_or_relink_hides_card() {
    let n = News::new().await;
    let s = &n.s;
    let item = n.waiting(Some(RESULT)).await;
    let msg = n.published(&item).await;
    assert_eq!(n.edited(msg).await, 0);
    s.ok(
        &s.member,
        Method::POST,
        &format!("{}/steps/{}/redact", item.path, item.note),
        Value::Null,
    )
    .await;
    let cards = n.cards(&s.other, &[msg]).await;
    assert_eq!(
        cards,
        json!([{"messageId":msg,"title":TITLE,"stageName":"확인","done":false}])
    );
    assert_eq!(n.edited(msg).await, 1);
    for title in ["바뀐 제목", TITLE] {
        s.ok(&s.member, Method::PATCH, &item.path, json!({"title":title}))
            .await;
        n.missing(&s.other, msg).await;
    }
    assert_eq!(n.edited(msg).await, 3);
    let second = n.published(&n.waiting(Some(RESULT)).await).await;
    s.link(&n.project, None).await;
    n.missing(&s.other, second).await;
    assert_eq!(n.edited(msg).await, 4);
    assert_eq!(n.edited(second).await, 1);
    s.link(&n.project, Some(n.channel)).await;
    n.missing(&s.other, second).await;
    let third = n.published(&n.waiting(Some(RESULT)).await).await;
    let another = s.news_room("private", &[s.lead.id]).await;
    s.link(&n.project, Some(another)).await;
    assert_eq!(n.edited(third).await, 1);
    n.missing(&s.other, third).await;
    s.link(&n.project, Some(n.channel)).await;
    let another_live = n.published(&n.waiting(None).await).await;
    let fourth = n.published(&n.waiting(Some(RESULT)).await).await;
    s.ok(
        &s.lead,
        Method::PATCH,
        &n.project,
        json!({"state":"archived"}),
    )
    .await;
    assert_eq!(n.edited(another_live).await, 1);
    assert_eq!(n.edited(fourth).await, 1);
    n.missing(&s.other, fourth).await;
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn news_lock_failure_keeps_approval_and_rolls_back_seq() {
    let n = News::new().await;
    let s = &n.s;
    let item = n.waiting(Some(RESULT)).await;
    // Block only the final INSERT, after channel_seq, message and the outbox.
    let mut blocker = s.su.begin().await.unwrap();
    sqlx::query("LOCK TABLE project_news IN SHARE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), n.approve(&item))
        .await
        .expect("approval returned");
    blocker.rollback().await.unwrap();
    let outcome: String = sqlx::query_scalar("SELECT outcome FROM work_item_step WHERE id=$1")
        .bind(item.step)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert_eq!(outcome, "handed_on");
    assert_eq!(s.count("message").await, 0);
    assert_eq!(s.count("project_news").await, 0);
    let frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 \
        AND (partition_key=$2 OR kind='push_candidate' OR payload::text LIKE '%project_news%')",
    )
    .bind(s.ws)
    .bind(n.channel)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(frames, 0);
    let seq: i64 = sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id=$1")
        .bind(n.channel)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert_eq!(seq, 0);
    n.published(&n.waiting(Some(RESULT)).await).await;
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn archive_and_pass_do_not_deadlock() {
    let n = News::new().await;
    let s = &n.s;
    let msg = n.published(&n.waiting(Some(RESULT)).await).await;
    let item = n.waiting(Some(RESULT)).await;
    // Queue the archive route first, then let approval reach the channel FK.
    let mut held = s.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM channel WHERE id = $1 FOR UPDATE")
        .bind(n.channel)
        .execute(&mut *held)
        .await
        .unwrap();
    let path = format!("/channels/{}/archive", n.channel);
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            s.ok(&s.owner, Method::POST, &path, Value::Null),
            async {
                wait_for_lock_waiters(&s.su, 1).await;
                n.approve(&item).await;
            },
            async {
                wait_for_lock_waiters(&s.su, 2).await;
                held.rollback().await.unwrap();
            }
        );
    })
    .await
    .expect("archive and approval both commit");
    assert_eq!(s.count("project_news").await, 1);
    n.missing(&s.member, msg).await;
    let linked: bool =
        sqlx::query_scalar("SELECT unlinked_at IS NULL FROM project_channel WHERE channel_id=$1")
            .bind(n.channel)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert!(linked);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn news_is_isolated_by_workspace_and_role() {
    let n = News::new().await;
    let s = &n.s;
    let msg = n.published(&n.waiting(Some(RESULT)).await).await;
    let forced:(bool,bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='project_news'::regclass"
    ).fetch_one(&s.su).await.unwrap();
    assert_eq!(forced, (true, true));
    let privileges:Vec<(String,String)> = sqlx::query_as(
        "SELECT r.rolname::text, p.priv FROM pg_roles r, \
         unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv) \
         WHERE r.rolname IN ('momo_app','momo_worker','momo_notifier','momo_relay','momo_helper_read', \
             'momo_platform_admin','momo_memory','momo_key_ledger_worker','momo_workspace_key_worker') \
           AND has_table_privilege(r.rolname, 'project_news', p.priv) ORDER BY 2"
    ).fetch_all(&s.su).await.unwrap();
    assert_eq!(
        privileges,
        ["INSERT", "SELECT"].map(|p| ("momo_app".to_string(), p.to_string()))
    );
    let elsewhere = seed_workspace(&s.su).await;
    for (ws, want) in [(s.ws, 1), (elsewhere, 0)] {
        let mut tx = s.app_tx(ws).await;
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM project_news WHERE message_id=$1")
                .bind(msg)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(count, want);
    }
    let mut tx = s.app_tx(elsewhere).await;
    let error = sqlx::query(
        "INSERT INTO project_news (workspace_id,channel_id,message_id,message_seq,project_id,linked_at, \
            work_item_id,title_hash,confirm_seq,done) VALUES ($1,$2,$3,1,$4,now(),gen_random_uuid(),repeat('a',64),1,true)"
    ).bind(s.ws).bind(n.channel).bind(msg).bind(id_of(&n.project)).execute(&mut *tx).await.unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("42501")
    );
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn a_suspended_reader_loses_access() {
    let mut n = News::new().await;
    let s = &n.s;
    let msg = n.published(&n.waiting(None).await).await;
    assert_eq!(n.cards(&s.other, &[msg]).await[0]["title"], TITLE);
    s.suspend(s.other.id).await;
    // Suspension ends the session. The full route rejects both IDs at authentication.
    let ask = |id: Uuid| json!({"messageIds":[id]});
    let unknown = s
        .raw(&s.other.jwt, Method::POST, &n.lookup(), ask(Uuid::new_v4()))
        .await;
    assert_eq!(unknown.0, 401);
    assert_eq!(
        s.raw(&s.other.jwt, Method::POST, &n.lookup(), ask(msg))
            .await,
        unknown
    );

    // A request authenticated just before suspension still has to pass the live SQL check.
    let admitted = axum::Router::new()
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/project-news/lookup",
            axum::routing::post(momo_server::routes::project_news::lookup),
        )
        .layer(axum::Extension(momo_auth::Principal {
            kind: momo_auth::PrincipalKind::Human,
            member_id: s.other.id,
            workspace_id: s.ws,
            token_id: None,
            scopes: Vec::new(),
        }))
        .layer(axum::Extension(momo_server::auth::FullPersonSession))
        .with_state(state(s.app.clone()).with_projects_enabled(true));
    n.s.base = serve_router(admitted).await;
    n.missing(&n.s.other, msg).await;
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn confidential_after_link_stops_posts_and_hides_identity() {
    let n = News::new().await;
    let s = &n.s;
    let item = n.waiting(None).await;
    s.make_confidential(n.channel).await;
    let detail = s.ok(&s.lead, Method::GET, &n.project, Value::Null).await;
    assert_eq!(detail["newsChannel"], json!({"linked":true,"stopped":true}));
    n.approve(&item).await;
    assert_eq!(s.count("message").await, 0);
    assert_eq!(s.count("project_news").await, 0);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn unlink_and_approval_serialize_on_the_project() {
    let n = News::new().await;
    let s = &n.s;
    let old = n.published(&n.waiting(None).await).await;
    let item = n.waiting(Some(RESULT)).await;
    let mut held = s.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM project WHERE id = $1 FOR UPDATE")
        .bind(id_of(&n.project))
        .execute(&mut *held)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(n.approve(&item), s.link(&n.project, None), async {
            wait_for_lock_waiters(&s.su, 2).await;
            held.rollback().await.unwrap();
        });
    })
    .await
    .expect("unlink and approval both commit");
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT message_id FROM project_news WHERE workspace_id=$1")
            .bind(s.ws)
            .fetch_all(&s.su)
            .await
            .unwrap();
    // Unlink first suppresses the post. Approval first invalidates both cards.
    assert!(ids.contains(&old) && (1..=2).contains(&ids.len()));
    assert_eq!(s.count("message").await, ids.len() as i64);
    for id in ids {
        n.missing(&s.other, id).await;
        assert_eq!(n.edited(id).await, 1);
    }
}
