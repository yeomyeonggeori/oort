//! ADR-0241 D8 (#8175) — 금칙어. 사람의 글은 어느 길로 와도 저장하지 않고 걸린 조각만 쓴 사람에게 돌려주고, 에이전트의 글은
//! 가려서 저장하고, 서버가 쓰는 줄은 보지 않아요. 견주기 표는 momo-settings word_filter의 단위 시험이 하나씩 봐요.
//!
//! | 시험 | 빨개지는 때 |
//! |---|---|
//! | every_way_a_person_writes_is_refused | 사람이 쓰는 길 하나가 금칙어를 묻지 않거나, 거절하고도 순번 · 글 · 보낼 편지함을 늘리거나, 예약이 나갈 때 걸린 까닭이 not_allowed가 아님 |
//! | nothing_of_a_refused_message_is_left | 걸린 글이나 낱말이 표나 로그에 남거나, 답에 목록이나 개수가 실리거나, 이미 간 글의 재시도가 거절됨 |
//! | what_was_there_stays | 금칙어를 더한 뒤 있던 글이 바뀌거나, 쓰던 답을 닫을 때 있던 본문을 다시 가림 |
//! | who_reads_and_changes_the_list | 멤버 · 게스트 · 에이전트가 목록을 보거나, 앱이 아닌 연결이 고치거나, 어긋난 낱말이 들어감 |
//! | an_agents_message_is_masked_and_not_refused | 에이전트의 글을 거절하거나 안 가리거나, 실행 기록에 가리기 전의 답이 남음 |
//! | an_answer_that_grows_is_masked_at_every_slice | 쓰고 있는 답의 조각을 안 가리거나, 사람이 그 길로 금칙어를 적음 |
//! | a_sentence_with_a_decision_is_refused | 카드에 함께 적는 한마디를 안 봄 |
//! | the_servers_own_lines_are_not_read | 시간 초과 줄이 금칙어 때문에 안 들어가거나 가려짐 (그 역할이 설정을 못 읽는 것은 momo-notifier의 dm_expiry_and_stall_lines_run_as_the_production_notifier_without_membership_writes) |
//! | an_empty_list_changes_nothing_and_asks_once | 목록이 빌 때 답이나 줄이 달라지거나, 보낼 때 더 묻는 조회가 하나가 아님 |
//!
//! `#[ignore]` — 격리된 PostgreSQL 18이 필요해요.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use std::sync::{Arc, Mutex};

use dm_rooms::{id_at, Pair, Rig};
use moderation_world::{exec, mentions, one, without_ids_and_times, Reply};
use momo_db::sqlx;
use momo_test_support::{momo_notifier_pool, test_lock};
use reqwest::Method;
use serde_json::{json, Value};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use uuid::Uuid;

const BLOCKED: &str = "message_word_blocked";

/// 다른 데에는 없는 낱말이에요. 20자 안이에요.
fn word() -> String {
    format!("zq{}", &Uuid::new_v4().simple().to_string()[..10])
}

/// 가린 꼴이에요.
fn circles(of: &str) -> String {
    "○".repeat(of.chars().count())
}

impl Rig {
    async fn set_words(&self, token: &str, words: Value) -> Reply {
        let body = json!({"message_word_filter": words});
        self.call(token, Method::PATCH, "/settings", Some(body))
            .await
    }

    /// 금칙어는 이 낱말들이에요.
    async fn filter(&self, words: &[&str]) {
        let set = self.set_words(&self.w.owner.jwt, json!(words)).await;
        assert_eq!(set.status, 200, "{}", set.text);
        let stored = (!words.is_empty()).then(|| json!(words));
        assert_eq!(set.body.get("message_word_filter"), stored.as_ref());
    }

    async fn post(&self, token: &str, room: Uuid, body: Value) -> Reply {
        let mut request = json!({"clientMsgId": Uuid::new_v4()});
        for (key, value) in body.as_object().expect("an object") {
            request[key] = value.clone();
        }
        let path = format!("/channels/{room}/messages");
        self.call(token, Method::POST, &path, Some(request)).await
    }

    async fn rewrite(&self, token: &str, message: Uuid, body: Value) -> Reply {
        let path = format!("/messages/{message}");
        self.call(token, Method::PATCH, &path, Some(body)).await
    }

    async fn body_of(&self, message: Uuid) -> String {
        one(
            &self.w.su,
            &format!("SELECT coalesce(body, '') FROM message WHERE id = '{message}'"),
        )
        .await
    }

    /// 이 낱말이 적힌 표예요. 금칙어 목록 자신(workspace 한 줄)은 빼요.
    async fn left_of(&self, word: &str) -> Vec<(String, i64)> {
        let mut found = mentions(&self.w.su, word).await;
        found.retain(|(table, n)| (table.as_str(), *n) != ("workspace", 1));
        found
    }
}

/// 거절의 답은 까닭과 걸린 조각뿐이에요.
fn assert_blocked(reply: &Reply, fragments: &[&str], what: &str) {
    assert_eq!(
        (reply.status, &reply.body["error"]["code"]),
        (422, &json!(BLOCKED)),
        "{what}: {}",
        reply.text
    );
    let error = reply.body["error"].as_object().expect("an error");
    let keys: Vec<&str> = error.keys().map(String::as_str).collect();
    assert_eq!(keys, ["code", "message", "words"], "{what}");
    assert_eq!(error["words"], json!(fragments), "{what}");
    let sentence = error["message"].as_str().expect("a sentence");
    for fragment in fragments {
        assert!(!sentence.contains(fragment), "{what}: {sentence}");
    }
}

// ---- 사람의 글 ---------------------------------------------------------------------------------------------------

/// 목록 파일에서 이 시험이 지키는 길이에요. 파일에 새로 적은 길을 누를 줄 모르면 빨개져요.
fn ways() -> Vec<String> {
    let list: Value = serde_json::from_str(include_str!(
        "../../../crates/momo-messaging/dm-unavailable-write-entries.json"
    ))
    .expect("the list");
    let held = json!("momo-server/message_word_filter_pg#every_way_a_person_writes_is_refused");
    let entries = list["entries"].as_array().expect("entries").iter();
    entries
        .filter(|entry| entry["wordTest"] == held)
        .map(|entry| {
            assert_eq!(entry["wordFilter"], "refused", "{entry}");
            entry["id"].as_str().expect("an id").to_string()
        })
        .collect()
}

/// 길마다 그 길의 글이에요 (`Rig::press`가 적는 말).
fn said_by(way: &str) -> &'static str {
    match way {
        "message.edit" => "other words",
        way if way.starts_with("schedule.") => "later",
        _ => "new line",
    }
}

async fn press(rig: &Rig, way: &str, p: &Pair, thing: Uuid) -> Reply {
    if way != "schedule.state" {
        return rig.press(way, p, thing).await;
    }
    // 기다리는 줄의 글을 고쳐요.
    let path = format!("/scheduled-messages/{thing}");
    let body = json!({"body": "sent later"});
    rig.call(&p.me.jwt, Method::PATCH, &path, Some(body)).await
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_way_a_person_writes_is_refused() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let ways = ways();
    assert!(ways.len() >= 11, "목록을 읽었어요: {ways:?}");
    for way in ways.iter().map(String::as_str) {
        let prepared_as = if way == "schedule.state" {
            "schedule.send_now"
        } else {
            way
        };
        // 금칙어가 없으면 돼요.
        rig.filter(&[]).await;
        let free = rig.pair().await;
        let thing = rig.prepare(prepared_as, &free).await;
        let done = press(&rig, way, &free, thing).await;
        assert!((200..300).contains(&done.status), "{way}: {}", done.text);

        let p = rig.pair().await;
        let thing = rig.prepare(prepared_as, &p).await;
        rig.filter(&[said_by(way), "never said"]).await;
        let (seen, waiting) = (rig.seen_in(p.room).await, rig.waiting_in(p.room).await);
        let refused = press(&rig, way, &p, thing).await;
        // 걸어 둔 글이 나갈 때는 앱이 이미 아는 까닭이에요.
        match way {
            "schedule.fire" | "schedule.send_now" => {
                let code = refused.body["error"]["code"].as_str().unwrap_or_default();
                assert_eq!(refused.status, 409, "{way}: {}", refused.text);
                assert!(code.ends_with("not_allowed"), "{way}: {}", refused.text);
                assert!(!refused.text.contains("later"), "{way}: {}", refused.text);
            }
            _ => {
                assert_blocked(&refused, &[said_by(way)], way);
                assert_eq!(rig.waiting_in(p.room).await, waiting, "{way}");
            }
        }
        // 순번 · 글 · 반응 · 보낼 편지함까지 그대로예요.
        assert_eq!(rig.seen_in(p.room).await, seen, "{way}: 늘어난 것이 없어요");
    }
}

/// 서버가 남긴 모든 기록이에요. 실행한 SQL도 들어 있어요. 시험의 서버는 이 시험과 같은 실에서 돌아요.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<String>>>);

impl Log {
    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Log {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        struct Text(String);
        impl tracing::field::Visit for Text {
            fn record_debug(&mut self, _: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!("{value:?} ");
            }
        }
        let mut text = Text(format!("{} ", event.metadata().target()));
        event.record(&mut text);
        self.0.lock().unwrap().push(text.0);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_of_a_refused_message_is_left() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (w, me, room) = (&rig.w, &rig.w.member.jwt, rig.w.room);
    let (bad, other) = (word(), word());
    // 먼저 간 글은 그 뒤에 생긴 금칙어와 상관없이 다시 보내도 그 글이에요.
    let key = Uuid::new_v4();
    rig.filter(&[&bad]).await;
    let outside = rig.post(me, w.hall, json!({"body": bad})).await;
    assert_eq!(
        outside.status, 403,
        "앉지 않은 방이 먼저예요: {}",
        outside.text
    );
    let spoken = json!({"clientMsgId": key, "body": format!("good {other}")});
    let sent = rig.post(me, room, spoken.clone()).await;
    assert_eq!(sent.status, 201, "{}", sent.text);
    rig.filter(&[&bad, &other]).await;
    let again = rig.post(me, room, spoken).await;
    assert_eq!((again.status, &again.body["id"]), (201, &sent.body["id"]));
    let audits = || async {
        let sql = format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}'",
            w.ws
        );
        one::<i64>(&w.su, &sql).await
    };
    let before = (rig.seen_in(room).await, audits().await);

    let log = Log::default();
    let capture = tracing_subscriber::registry()
        .with(log.clone())
        .set_default();
    let upper = bad.to_uppercase();
    let wide: String = bad
        .chars()
        .map(|c| char::from_u32(c as u32 + 0xFEE0).expect("a wide letter"))
        .collect();
    let hidden = format!("{}\u{200B}{}", &bad[..3], &bad[3..]);
    for (what, body, fragments) in [
        (
            "그대로",
            json!({"body": format!("저 {bad}은요")}),
            vec![bad.as_str()],
        ),
        ("대문자", json!({"body": upper}), vec![upper.as_str()]),
        ("전각", json!({"body": wide}), vec![wide.as_str()]),
        (
            "보이지 않는 글자",
            json!({"body": hidden}),
            vec![hidden.as_str()],
        ),
        (
            "카드의 말",
            json!({"body": "봐 주세요", "props": {"title": bad}}),
            vec![bad.as_str()],
        ),
        (
            "본문과 카드",
            json!({"body": format!("{other} {other}"), "props": {"summary": bad}}),
            vec![other.as_str(), bad.as_str()],
        ),
        (
            "답글",
            json!({"body": bad, "rootId": sent.body["id"]}),
            vec![bad.as_str()],
        ),
    ] {
        assert_blocked(&rig.post(me, room, body).await, &fragments, what);
    }
    let edited = rig
        .rewrite(me, id_at(&sent.body["id"]), json!({"body": bad}))
        .await;
    assert_blocked(&edited, &[&bad], "고치기");
    drop(capture);
    let told = log.take();
    assert!(told.len() > 20, "서버의 기록을 봤어요: {}", told.len());
    for form in [&bad, &upper, &wide, &hidden] {
        assert!(
            !told.iter().any(|line| line.contains(form.as_str())),
            "로그에 없어요"
        );
    }
    // 어느 표에도 없어요. 먼저 간 글의 낱말은 그 글에 남아 있어요.
    assert_eq!(rig.left_of(&bad).await, []);
    assert_eq!(rig.left_of(&wide).await, []);
    let after = (rig.seen_in(room).await, audits().await);
    assert_eq!(after, before, "방에도 감사에도 늘어난 것이 없어요");

    // 조각은 열 개까지이고, 몇 개가 더 있는지도 말하지 않아요.
    let many: Vec<String> = (0..12).map(|_| word()).collect();
    let words: Vec<&str> = many.iter().map(String::as_str).collect();
    rig.filter(&words).await;
    let refused = rig.post(me, room, json!({"body": many.join(" ")})).await;
    assert_blocked(&refused, &words[..10], "열 개");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_was_there_stays() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (w, old) = (&rig.w, word());
    let mine = w
        .say(&w.member.jwt, w.room, None, &format!("내가 {old}"))
        .await;
    let its = w
        .say(&w.script.bearer, w.room, None, &format!("쟤가 {old}"))
        .await;
    exec(&w.su, &format!(
        "UPDATE message SET props = '{{\"momo.stream\": {{\"rev\": 3, \"streaming\": true}}}}' WHERE id = '{its}'"
    ))
    .await;
    rig.filter(&[&old]).await;
    let listed = w
        .get(&w.other_member, &format!("/channels/{}/messages", w.room))
        .await;
    assert_eq!(listed.text.matches(&old).count(), 2, "{}", listed.text);
    // 쓰던 답을 닫으면 있는 본문을 다시 적어요. 본문은 그대로이고, 새 말이 붙으면 모두 새로 가려요.
    let close = json!({"body": format!("쟤가 {old}"), "stream": {"rev": 4, "final": true}});
    let closed = rig.rewrite(&w.script.bearer, its, close).await;
    assert_eq!(closed.status, 200, "{}", closed.text);
    assert_eq!(rig.body_of(its).await, format!("쟤가 {old}"));
    let same = rig
        .rewrite(&w.member.jwt, mine, json!({"body": format!("내가 {old}")}))
        .await;
    assert_eq!(same.status, 200, "새로 적은 말이 없어요: {}", same.text);
    let more = json!({"body": format!("내가 {old} 그랬어")});
    assert_blocked(
        &rig.rewrite(&w.member.jwt, mine, more).await,
        &[&old],
        "고친 글",
    );
    assert_eq!(rig.body_of(mine).await, format!("내가 {old}"));
}

// ---- 목록 --------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn who_reads_and_changes_the_list() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let bag = w.get(&w.owner, "/settings").await;
    assert_eq!(
        (bag.status, bag.body.get("message_word_filter")),
        (200, None)
    );

    // 한글로 다 채운 100개도 한 번에 들어가요.
    let full: Vec<String> = (0..100u32)
        .map(|n| {
            char::from_u32(0xAC00 + n * 28)
                .expect("한글")
                .to_string()
                .repeat(20)
        })
        .collect();
    let set = rig.set_words(&w.admin.jwt, json!(full)).await;
    assert_eq!(
        (set.status, &set.body["message_word_filter"]),
        (200, &json!(full))
    );
    let read = w.get(&w.owner, "/settings").await;
    assert_eq!(read.body["message_word_filter"], json!(full));
    let mut one_more = full.clone();
    one_more.push("하나 더".into());
    let long = "가".repeat(21);
    for (what, words, code, told) in [
        (
            "101개",
            json!(one_more),
            Some("message_word_too_many"),
            None,
        ),
        (
            "한 글자",
            json!(["가"]),
            Some("message_word_too_short"),
            Some("가"),
        ),
        (
            "21자",
            json!([long]),
            Some("message_word_too_long"),
            Some(long.as_str()),
        ),
        (
            "같은 낱말",
            json!(["Spam", "ＳＰＡＭ"]),
            Some("message_word_duplicate"),
            Some("ＳＰＡＭ"),
        ),
        ("꼴", json!("가나"), None, None),
    ] {
        let refused = rig.set_words(&w.owner.jwt, words).await;
        assert_eq!(refused.status, 400, "{what}: {}", refused.text);
        let error = &refused.body["error"];
        assert_eq!(error["code"].as_str(), code, "{what}: {}", refused.text);
        let told = told.map(|word| json!([word]));
        assert_eq!(
            error.get("words"),
            told.as_ref(),
            "{what}: {}",
            refused.text
        );
    }
    let read = w.get(&w.owner, "/settings").await;
    assert_eq!(
        read.body["message_word_filter"],
        json!(full),
        "거절은 아무것도 안 바꿔요"
    );

    // 소유자와 관리자의 앱에서만 고치고, 그 둘만 읽어요.
    let secret = word();
    rig.filter(&[&secret]).await;
    let owners_tool = rig.dev_token(w.owner.id).await;
    for (who, token) in [
        ("멤버", &w.member.jwt),
        ("게스트", &w.guest.jwt),
        ("에이전트", &w.script.bearer),
        ("소유자의 개발자 연결", &owners_tool),
    ] {
        let refused = rig.set_words(token, json!([])).await;
        assert_eq!(refused.status, 403, "{who}: {}", refused.text);
        if who != "소유자의 개발자 연결" {
            let refused = rig.call(token, Method::GET, "/settings", None).await;
            assert_eq!(refused.status, 403, "{who}: {}", refused.text);
        }
        let about = rig.call(token, Method::GET, "", None).await;
        assert!(!about.text.contains(&secret), "{who}: {}", about.text);
    }
    assert_eq!(
        rig.left_of(&secret).await,
        [],
        "감사에는 열쇠의 이름만 있어요"
    );
    for empty in [json!([]), Value::Null] {
        rig.filter(&[&secret]).await;
        let set = rig.set_words(&w.owner.jwt, empty).await;
        assert_eq!(
            (set.status, set.body.get("message_word_filter")),
            (200, None)
        );
    }
}

// ---- 에이전트의 글 -----------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agents_message_is_masked_and_not_refused() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (w, bad) = (&rig.w, word());
    rig.filter(&[&bad]).await;
    let hidden = circles(&bad);

    // 자기 자격으로 보내기. 카드의 말도 같아요.
    let card =
        json!({"body": format!("저 {bad}은요"), "props": {"title": bad, "source": "a tool"}});
    let posted = rig.post(&w.script.bearer, w.room, card).await;
    assert_eq!(posted.status, 201, "{}", posted.text);
    assert_eq!(posted.body["body"], json!(format!("저 {hidden}은요")));
    assert_eq!(posted.body["props"]["title"], json!(hidden));
    let its = id_at(&posted.body["id"]);
    let edited = rig
        .rewrite(
            &w.script.bearer,
            its,
            json!({"body": format!("다시 {bad}")}),
        )
        .await;
    assert_eq!(
        (edited.status, &edited.body["body"]),
        (200, &json!(format!("다시 {hidden}"))),
        "{}",
        edited.text
    );

    // 바깥에서 도는 에이전트: 글 쓰기 · 진행하며 흘리는 조각 · 마지막 답.
    let line = w.bot_posts(w.room, &format!("밖에서 {bad}"), None).await;
    assert_eq!(rig.body_of(line).await, format!("밖에서 {hidden}"));
    let call = format!("@{} 도와줘", w.bot.handle);
    let asked = w.say(&w.member.jwt, w.room, None, &call).await;
    let lease = w.claim().await;
    w.tool(
        "oort_run_event",
        json!({"leaseHandle": lease, "status": "streaming", "textDelta": format!("답은 {bad}")}),
    )
    .await;
    w.tool(
        "oort_run_complete",
        json!({"leaseHandle": lease, "status": "succeeded", "body": format!("답은 {bad}")}),
    )
    .await;
    let (answer, kept): (String, String) = sqlx::query_as(
        "SELECT m.body, r.output ->> 'body' FROM agent_run r JOIN message m ON m.run_id = r.id \
          WHERE r.trigger_message_id = $1",
    )
    .bind(asked)
    .fetch_one(&w.su)
    .await
    .expect("the answer");
    assert_eq!(
        (answer, kept),
        (format!("답은 {hidden}"), format!("답은 {hidden}"))
    );
    assert_eq!(
        rig.left_of(&bad).await,
        [],
        "어느 표에도 가리기 전의 글이 없어요"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_that_grows_is_masked_at_every_slice() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let (left, right) = (&word()[..9], &word()[..9]);
    rig.filter(&[&format!("{left} {right}")]).await;
    let opening = json!({"body": format!("저 {left}"), "stream": {"rev": 0, "streaming": true}});
    let opened = rig.post(&w.script.bearer, w.room, opening).await;
    assert_eq!(opened.status, 201, "{}", opened.text);
    let its = id_at(&opened.body["id"]);
    // 아직 금칙어가 아니에요. 다음 조각에서 이어지면 앞의 글자까지 가려요.
    assert_eq!(rig.body_of(its).await, format!("저 {left}"));
    let hidden = format!("저 {} {}", circles(left), circles(right));
    for (rev, more, last) in [(1, "", false), (2, "이에요", false), (3, "이에요.", true)] {
        let slice = json!({"body": format!("저 {left} {right}{more}"), "stream": {"rev": rev, "final": last}});
        let grown = rig.rewrite(&w.script.bearer, its, slice).await;
        assert_eq!(grown.status, 200, "{}", grown.text);
        assert_eq!(rig.body_of(its).await, format!("{hidden}{more}"));
    }
    assert_eq!(rig.left_of(right).await, [], "조각마다 나간 것에도 없어요");

    // 사람이 같은 길로 적으면 사람의 글이에요.
    let mine = w.say(&w.member.jwt, w.room, None, "내 글").await;
    let slice = json!({"body": format!("{left} {right}"), "stream": {"rev": 1, "final": true}});
    let refused = rig.rewrite(&w.member.jwt, mine, slice).await;
    assert_blocked(&refused, &[&format!("{left} {right}")], "사람의 조각");
    assert_eq!(rig.body_of(mine).await, "내 글");
}

// ---- 카드에 함께 적는 한마디 ---------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_sentence_with_a_decision_is_refused() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (w, bad) = (&rig.w, word());
    let (run, card) = (Uuid::new_v4(), Uuid::new_v4());
    exec(&w.su, &format!(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, idempotency_key, status) \
           VALUES ('{run}', '{ws}', '{bot}', '{group}', 'word:{run}', 'awaiting_approval'); \
         INSERT INTO approval (id, workspace_id, run_id, channel_id, requested_by, action_type, payload, expires_at) \
           VALUES ('{card}', '{ws}', '{run}', '{group}', '{bot}', 'workspace_action', \
                   '{{\"action\": {{\"id\": \"message.pin\"}}}}', now() + interval '1 hour')",
        ws = w.ws, bot = w.bot.id, group = w.group
    ))
    .await;
    rig.filter(&[&bad]).await;
    let decide = |reason: String| {
        let body = json!({"approval_id": card, "approve": false, "client_decision_id": Uuid::new_v4(), "reason": reason});
        let path = format!("/approvals/{card}/decision");
        async move { w.call(&w.admin.jwt, Method::POST, &path, Some(body)).await }
    };
    let status = || async {
        let sql = format!("SELECT status::text FROM approval WHERE id = '{card}'");
        one::<String>(&w.su, &sql).await
    };
    assert_blocked(
        &decide(format!("저 {bad}이라서요")).await,
        &[&bad],
        "한마디",
    );
    assert_eq!(status().await, "pending", "카드는 그대로 있어요");
    assert_eq!(rig.left_of(&bad).await, []);
    let done = decide("다음에요".into()).await;
    assert_eq!(done.status, 200, "{}", done.text);
    assert_eq!(status().await, "rejected");
}

// ---- 서버가 쓰는 줄 ------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_servers_own_lines_are_not_read() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    // 시간 초과 줄에 있는 말이에요.
    rig.filter(&["에이전트가 응답"]).await;
    let asked = w
        .say(
            &w.member.jwt,
            w.room,
            None,
            &format!("@{} 도와줘", w.bot.handle),
        )
        .await;
    w.claim().await;
    let run: Uuid = one(
        &w.su,
        &format!("SELECT id FROM agent_run WHERE trigger_message_id = '{asked}'"),
    )
    .await;
    let long_ago = "now() - interval '5 hours'";
    exec(&w.su, &format!(
        "UPDATE outbox SET lease_acquired_at = {long_ago} - interval '1 hour', lease_expires_at = {long_ago} \
           WHERE kind = 'agent_job' AND lower(payload ->> 'run_id') = '{run}'; \
         ALTER TABLE agent_run_event DISABLE TRIGGER USER; \
         UPDATE agent_run_event SET created_at = {long_ago} WHERE run_id = '{run}'; \
         ALTER TABLE agent_run_event ENABLE TRIGGER USER; \
         ALTER TABLE agent_run DISABLE TRIGGER USER; \
         UPDATE agent_run SET created_at = {long_ago}, updated_at = {long_ago}, started_at = {long_ago} WHERE id = '{run}'; \
         ALTER TABLE agent_run ENABLE TRIGGER USER"
    ))
    .await;
    let notifier = momo_notifier_pool().await;
    let policy = momo_outbox::StallPolicy::default();
    momo_notifier::run_stall_sweep::sweep_stalled_runs(&notifier, policy, 50)
        .await
        .expect("a look");
    let told: String = one(&w.su, &format!(
        "SELECT concat_ws(' ', r.status, (SELECT count(*) FROM message m WHERE m.run_id = r.id AND m.body LIKE '%에이전트가 응답%')) \
           FROM agent_run r WHERE r.id = '{run}'"
    ))
    .await;
    assert_eq!(told, "timed_out 1", "줄이 적힌 그대로 들어갔어요");
}

// ---- 빈 목록 -----------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_empty_list_changes_nothing_and_asks_once() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let log = Log::default();
    let capture = tracing_subscriber::registry()
        .with(log.clone())
        .set_default();
    let mut answers = Vec::new();
    for words in [vec![], vec!["never said"]] {
        rig.filter(&words).await;
        let mut said = Vec::new();
        for (who, token) in [("사람", &w.member.jwt), ("에이전트", &w.script.bearer)] {
            log.take();
            let body = json!({"body": "  그가 지금 ＳＰＡＭ\u{200B} ", "props": {"title": "제목"}});
            let sent = rig.post(token, w.room, body).await;
            assert_eq!(sent.status, 201, "{}", sent.text);
            let asked = log.take();
            let of_words =
                |line: &&String| line.contains("SELECT settings -> $2::text FROM workspace");
            assert!(asked.len() > 5, "SQL을 봤어요: {}", asked.len());
            assert_eq!(
                asked.iter().filter(of_words).count(),
                1,
                "{who}: 더 묻는 조회는 하나예요"
            );
            let id = id_at(&sent.body["id"]);
            let row: String = one(&w.su, &format!(
                "SELECT concat_ws('|', m.type, m.state, m.body, m.props, m.edited_at, m.sent_via) FROM message m WHERE m.id = '{id}'"
            ))
            .await;
            assert!(row.contains("  그가 지금 ＳＰＡＭ\u{200B} "), "{row}");
            let mut shown: Value = sent.body.clone();
            shown["seq"] = json!(0);
            said.push((without_ids_and_times(&shown.to_string(), &[]), row));
        }
        answers.push(said);
    }
    drop(capture);
    assert_eq!(answers[0], answers[1], "답과 줄이 글자까지 같아요");
}
