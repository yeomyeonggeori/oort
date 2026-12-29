//! The question whether the team AI should speak, as it really goes out, for 96 invented conversations (ADR-0217 증보 3, #8097).
//!
//! The sentence that decides it is measured with a real model before the switch is turned on for anybody
//! (`docs/runbooks/team-ai-listen.md`). What such a model is given has to be what the server sends. So this builds each request
//! with the functions of the loop, sends it over both wires to a server of its own, and keeps the bodies. That the loop itself
//! sends the same is asserted beside it (`momo-server`, `dm_listen_pg`). How well a model decides is nothing this can say.
//!
//! ```text
//! LISTEN_BODIES_OUT=/some/bodies.jsonl LISTEN_MODEL=claude-haiku-5-5 \
//!   cargo test -p momo-agent-worker --test momo_agent_worker_integration listen_bodies::
//! ```
//!
//! writes one line for each conversation: `id`, `kind`, `want` (whether it should speak), and the body of each wire
//! (`chat_completions`, `anthropic_messages`). The people and what they say are invented (`fixtures/listen_conversations.json`).

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::{routing::post, Json, Router};
use chrono::{DateTime, Datelike, Duration as Span, NaiveDate, NaiveTime, Utc};
use momo_agent_worker::gate_request;
use momo_agent_worker::provider::{http_provider, ProviderEndpoint, ProviderWire};
use momo_settings::EgressPolicy;
use momo_workspace_actions::team_ai_conversation::heard::HeardLine;
use momo_workspace_actions::team_ai_listen::{question, verdict};
use serde::Deserialize;
use serde_json::{json, Value};

/// Nine hours ahead, as the workspaces are whose people talk like this.
const UTC_OFFSET_MINUTES: i32 = 540;

#[derive(Deserialize)]
struct Conversation {
    id: String,
    kind: String,
    /// Should it speak to the last line?
    answer: bool,
    lines: Vec<Said>,
}

#[derive(Deserialize)]
struct Said {
    who: String,
    /// 「목 19:02」, or 「10:31」 for the day before it.
    at: String,
    text: String,
}

type Seen = Arc<Mutex<Vec<Value>>>;

/// When each line was said, in a week of its own: later than the one before it, on the day it names.
fn moments(lines: &[Said]) -> Vec<DateTime<Utc>> {
    let days = ["월", "화", "수", "목", "금", "토", "일"];
    let monday = NaiveDate::from_ymd_opt(2026, 12, 21).expect("a Monday");
    let mut last = monday.and_time(NaiveTime::MIN);
    let mut moments = Vec::new();
    for line in lines {
        let (day, time) = match line.at.split_once(' ') {
            Some((day, time)) => (days.iter().position(|name| *name == day), time),
            None => (None, line.at.as_str()),
        };
        let time = NaiveTime::parse_from_str(time, "%H:%M").expect("a time");
        let mut at = last.date().and_time(time);
        while at < last || day.is_some_and(|day| at.weekday().num_days_from_monday() != day as u32)
        {
            at += Span::days(1);
        }
        last = at;
        moments.push(at.and_utc() - Span::minutes(i64::from(UTC_OFFSET_MINUTES)));
    }
    moments
}

async fn chat(State(seen): State<Seen>, Json(body): Json<Value>) -> Json<Value> {
    seen.lock().unwrap().push(body);
    let no = json!({"role": "assistant", "content": "{\"answer\": false}"});
    Json(
        json!({"choices": [{"message": no}], "usage": {"prompt_tokens": 10, "completion_tokens": 5}}),
    )
}

async fn messages(State(seen): State<Seen>, Json(body): Json<Value>) -> Json<Value> {
    seen.lock().unwrap().push(body);
    Json(json!({
        "type": "message", "role": "assistant", "stop_reason": "end_turn",
        "content": [{"type": "text", "text": "{\"answer\": false}"}],
        "usage": {"input_tokens": 10, "output_tokens": 5},
    }))
}

#[tokio::test]
async fn every_conversation_goes_out_whole_and_the_rules_never_change() {
    let conversations: Vec<Conversation> =
        serde_json::from_str(include_str!("fixtures/listen_conversations.json")).expect("the file");
    assert_eq!(conversations.len(), 96);
    let model = std::env::var("LISTEN_MODEL").unwrap_or_else(|_| "claude-haiku-5-5".to_string());

    let seen = Seen::default();
    let app = Router::new()
        .route("/v1/chat/completions", post(chat))
        .route("/v1/messages", post(messages))
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base_url = format!("http://{}/v1", listener.local_addr().expect("address"));
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let policy = EgressPolicy::default().with_operator_base_url(&base_url);
    let provider = http_provider(Duration::from_secs(20), policy).expect("the guarded provider");

    let mut rules = HashSet::new();
    let mut kept = String::new();
    for conversation in &conversations {
        let id = &conversation.id;
        let lines: Vec<HeardLine> = conversation
            .lines
            .iter()
            .zip(moments(&conversation.lines))
            .map(|(line, at)| {
                let at = (at, UTC_OFFSET_MINUTES);
                HeardLine::new(at, &line.who, &line.text, (0, 0)).expect("a line")
            })
            .collect();
        let request = gate_request(&model, question("코메토", &lines));
        for wire in [
            ProviderWire::ChatCompletions,
            ProviderWire::AnthropicMessages,
        ] {
            let endpoint = ProviderEndpoint {
                base_url: base_url.clone(),
                bearer: "nobody reads this one".to_string(),
                source: "database",
                wire,
                account_id: None,
            };
            let answer = provider
                .complete(&endpoint, &request)
                .await
                .expect("an answer");
            assert_eq!(
                verdict(&answer.text),
                Some(false),
                "{id}: it comes back as it was said"
            );
        }
        let bodies: Vec<Value> = std::mem::take(&mut *seen.lock().unwrap());
        let [by_chat, by_messages] = &bodies[..] else {
            panic!("{id}: {} bodies", bodies.len());
        };

        // Every line is there, in order, inside the fence, the one it is about at the end, and nothing of them outside it.
        let turn = by_chat["messages"][1]["content"].as_str().expect("a turn");
        let parts: Vec<&str> = turn.split("```").collect();
        assert_eq!(parts.len(), 3, "{id}: {turn}");
        let fenced: Vec<&str> = parts[1].trim_start_matches("text").trim().lines().collect();
        assert_eq!(fenced.len(), conversation.lines.len(), "{id}: {turn}");
        for (sent, line) in fenced.iter().zip(&conversation.lines) {
            if line.who == "코메토" {
                assert_eq!(line.text, "(답함)", "{id}");
            }
            let said = format!(" {}: {}", line.who, line.text);
            assert!(sent.ends_with(&said), "{id}: {sent}");
            let clock = line.at.rsplit(' ').next().expect("a time");
            assert!(sent.contains(&format!(" {clock} ")), "{id}: {sent}");
        }
        assert!(
            parts[2].contains("{\"answer\": true}") && parts[2].contains("{\"answer\": false}")
        );
        rules.insert(
            by_chat["messages"][0]["content"]
                .as_str()
                .expect("rules")
                .to_string(),
        );
        // Both wires say the same.
        assert_eq!(by_messages["messages"][0]["role"], json!("user"), "{id}");
        assert!(
            by_messages["messages"][0]
                .to_string()
                .contains("맨 마지막 글을 보고 정해"),
            "{id}"
        );
        assert!(
            by_messages["system"].to_string().contains("문지기야"),
            "{id}"
        );
        for body in [by_chat, by_messages] {
            assert!(body.get("tools").is_none(), "{id}: {body}");
        }

        let line = json!({
            "id": id, "kind": conversation.kind, "want": conversation.answer,
            "chat_completions": by_chat, "anthropic_messages": by_messages,
        });
        kept.push_str(&format!("{line}\n"));
    }
    server.abort();
    assert_eq!(
        rules.len(),
        1,
        "whatever is said, the model is told the same"
    );
    if let Some(path) = std::env::var_os("LISTEN_BODIES_OUT") {
        std::fs::write(&path, kept).expect("write the bodies");
    }
}
