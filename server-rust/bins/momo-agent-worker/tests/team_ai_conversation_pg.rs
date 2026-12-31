//! #8097 (ADR-0201 증보 2026-12-28 CV) — what the helper knows of the conversation it is asked in, read from what the
//! company is really sent.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test team_ai_conversation_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! The worker runs as `momo_worker` (BYPASSRLS), exactly as deployed: what a person or the helper may not see is kept away by
//! the reads themselves. What people say here are needles, so a line that should not have gone out is found by name.
//!
//! | test | acceptance | revert that makes it red |
//! |---|---|---|
//! | `tomorrow_is_answered_with_what_was_asked_today` | CV-A1, on the real wire | `Lines::under` hands back the request alone |
//! | `the_lines_are_no_read` | CV-A1 · CV-A12 | `tainted` also when lines were carried; `withhold_previews` without `carried.searched` |
//! | `an_answer_from_the_web_that_comes_into_sight_takes_the_preview` | CV-A12 | make the same call again after the wait; `tainted` also when `carried.searched` |
//! | `a_sensitive_card_goes_by_the_request_alone` | CV-A15 | drop the branch of `goes_by_the_request_alone`; keep the lines or the tool in `Talk::goes_alone` |
//! | `what_an_earlier_answer_says_to_do_raises_no_card` | CV-A15 | drop that branch |
//! | `nothing_of_the_dropped_answer_is_used` | CV-A16 | look at the first call of the answer alone, or after the proposal, `task_continue` or `card_suggest` |
//! | `what_the_turn_read_itself_still_closes_it` | CV-A17 | ask again after a read or a search as well |
//! | `neither_a_wait_nor_a_later_call_brings_the_lines_back` | CV-A18 | let `Talk::look` look again after `goes_alone` |
//! | `a_request_taken_back_raises_no_card` | CV-A18 | drop the place with the lines in `goes_alone` |
//! | `it_is_asked_again_within_the_bounds_of_its_turn` | CV-A19 | ask again outside the loop (four calls), with a clock of its own, or without the day's limit |
//! | `another_persons_words_never_ride_along` | CV-A2 | drop the author from `clean_lines_in_tx` |
//! | `a_second_agent_is_not_a_person_and_its_words_are_its_own` | CV-A13 | count every active seat as a person |
//! | `a_threads_replies_stay_in_their_thread` | CV2-1 | drop `said_in_the_main_flow` |
//! | `nothing_from_before_the_helper_came_in` | CV-A3 | drop the helper's eye level (`REQUEST_AGENT_MEMBER` and its line in `MOMENT_SQL`) |
//! | `nothing_the_person_put_away` | CV-A4 | drop the person's eye level (`REQUEST_HUMAN_MEMBER` and its line in `MOMENT_SQL`) |
//! | `a_deleted_message_is_gone_and_an_edited_one_reads_as_it_is` | CV-A5 | drop `deleted_at IS NULL` from either read |
//! | `what_is_deleted_while_the_model_thinks_is_in_no_later_call` | CV-A5 | look once a turn; let a reading keep its first text |
//! | `what_is_deleted_while_the_company_makes_it_wait_is_not_sent_again` | CV-A5 | send the same body after the wait |
//! | `an_answer_goes_with_whatever_it_may_say_again` | CV-A5 | drop `taken_back` or a part of its condition; look back as far as for the lines |
//! | `what_is_taken_back_from_the_request_is_not_asked_again` | CV-A5 | read the request once a turn |
//! | `a_request_that_is_taken_back_is_not_asked_again` | CV-A5 | drop `request.called` or the look at the run after it |
//! | `only_what_was_said_is_a_line` | CV-A14 | drop `m.type = 'text'` from `clean_lines_in_tx` |
//! | `an_answer_that_read_the_workspace_is_one_line`, `an_answer_is_clean_when_every_row_says_so` | CV-A6 | call every run clean; `bool_or` for `bool_and`; drop a clause of the `HAVING` |
//! | `outside_the_range_not_a_letter_changes` | CV-A7 | drop `seated.people <= $6` or `t.root_id IS NULL`; make the same call again after the wait |
//! | `where_it_is_not_offered_the_tool_does_not_exist` | CV3-1 | let `Talk::offers` look at the name alone |
//! | `the_tool_reads_this_room_and_no_other` | CV-A8 · CV-A10 | take the room from the arguments; leave `read_used` alone |
//! | `the_bounds_hold` | CV-A9 | drop a `LIMIT`, a `keep_the_newest`, the thirty days or the 500 messages |
//! | `whoever_is_gone_knows_nothing` | CV1 | drop a seat, the author or the archive mark from `MOMENT_SQL` |
//! | `the_audit_row_has_numbers_and_no_words` | CV-A11 | put a line in `Carried::to_json` |

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint, ProviderError,
    ProviderToolCall, StatusAnswer,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{
    delete_message_in_tx, edit_message_in_tx, send_message_in_tx, EditedFrameRefs, MessageType,
    NewMessage,
};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{seal_bearer, upsert_link, LinkCredential};
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use momo_workspace_actions::team_ai;
use momo_workspace_actions::team_ai_conversation::{
    look, read_conversation, Place, LINES_CHARS_MAX, LINES_MAX, LINE_CHARS_MAX, READ_CHARS_MAX,
    READ_LINES_MAX,
};
use serde_json::{json, Value};
use uuid::Uuid;

#[path = "common/claude_today.rs"]
mod claude_today;
use claude_today::{ClaudeToday, Reply as Says, KEY, OFFICIAL};

const MASTER_KEY: &str = "conformance-8097-conversation";
/// Rides in every job where the window of recent messages is. Nothing of a job's own copy may go out.
const FROM_THE_JOB: &str = "일감에-실린-옛-글";

// --- the place -----------------------------------------------------------------------------------

/// A workspace of three people and the helper, on a wire that can search the web.
#[derive(Clone)]
struct House {
    su: PgPool,
    wp: PgPool,
    ws: Uuid,
    minsu: Uuid,
    jiu: Uuid,
    hana: Uuid,
    helper: Uuid,
}

/// A message as it was sent.
#[derive(Clone, Copy, Debug)]
struct Sent {
    id: Uuid,
    seq: i64,
}

impl House {
    async fn build() -> House {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let wp = momo_worker_pool().await;
        sqlx::query(
            "UPDATE outbox SET status = 'done', processed_at = now() \
              WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
        )
        .execute(&su)
        .await
        .expect("sweep the jobs of other suites");
        for table in [
            "provider_default_ai",
            "provider_link_chain",
            "provider_link",
        ] {
            sqlx::query(&format!("DELETE FROM {table}"))
                .execute(&su)
                .await
                .expect("an instance with nothing set");
        }
        let ws = Uuid::new_v4();
        let [minsu, jiu, hana] = [(); 3].map(|_| Uuid::new_v4());
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(ws.to_string())
            .execute(&su)
            .await
            .expect("workspace");
        for (id, name, handle, role) in [
            (minsu, "민수", "minsu", "owner"),
            (jiu, "지우", "jiu", "member"),
            (hana, "하나", "hana", "member"),
        ] {
            sqlx::query(
                "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                 VALUES ($1, $2, 'human', 'active', $3, $4)",
            )
            .bind(id)
            .bind(ws)
            .bind(name)
            .bind(handle)
            .execute(&su)
            .await
            .expect("member");
            sqlx::query(
                "INSERT INTO workspace_membership (workspace_id, member_id, role) \
                 VALUES ($1, $2, $3::membership_role)",
            )
            .bind(ws)
            .bind(id)
            .bind(role)
            .execute(&su)
            .await
            .expect("workspace_membership");
        }
        let helper = with_tenant_tx(&su, ws, move |conn| {
            Box::pin(async move { team_ai::enable_in_tx(conn, ws, minsu).await })
        })
        .await
        .expect("the helper is provisioned");
        let key = LinkCredential::AnthropicKey(KEY.to_string()).to_sealed_plaintext();
        let sealed = seal_bearer(&key, MASTER_KEY).expect("seal the key");
        let mut conn = su.acquire().await.expect("a connection");
        upsert_link(&mut conn, OFFICIAL, &sealed, "external-hermes", minsu)
            .await
            .expect("the company's link");
        drop(conn);
        House {
            su,
            wp,
            ws,
            minsu,
            jiu,
            hana,
            helper,
        }
    }

    async fn room(
        &self,
        kind: &str,
        name: Option<&str>,
        key: Option<String>,
        who: &[Uuid],
    ) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, dm_key, browse_listed) \
             VALUES ($1, $2, $3::channel_kind, $4, $5, $3::channel_kind = 'public')",
        )
        .bind(id)
        .bind(self.ws)
        .bind(kind)
        .bind(name)
        .bind(key)
        .execute(&self.su)
        .await
        .expect("channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(id)
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("channel_seq");
        for member in who {
            self.sits(id, *member).await;
        }
        id
    }

    async fn sits(&self, room: Uuid, member: Uuid) {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3) \
             ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL",
        )
        .bind(self.ws)
        .bind(room)
        .bind(member)
        .execute(&self.su)
        .await
        .expect("membership");
    }

    /// A second agent of the workspace takes a seat: a conversation of people may have more than one.
    async fn another_agent(&self, room: Uuid) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, 'agent', 'active', '두리', 'duri')",
        )
        .bind(id)
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("an agent");
        self.sits(room, id).await;
        id
    }

    async fn leaves(&self, room: Uuid, member: Uuid) {
        sqlx::query(
            "UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2",
        )
        .bind(room)
        .bind(member)
        .execute(&self.su)
        .await
        .expect("left");
    }

    /// `person`'s 1:1 with the helper.
    async fn one_to_one(&self, person: Uuid) -> Uuid {
        let mut ids = [person.to_string(), self.helper.to_string()];
        ids.sort();
        self.room("dm", None, Some(ids.join(":")), &[person, self.helper])
            .await
    }

    /// The helper comes into a conversation of people, called with `call`: a seat from here on, as the vote of
    /// ADR-0217 leaves it.
    async fn lets_in(&self, room: Uuid, call: Sent, asked_by: Uuid) {
        sqlx::query(
            "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, \
                trigger_message_id, required_human_ids, expires_at, admitted_at, admitted_after_seq) \
             SELECT $1, $2, $3, $4, $5, ARRAY[$4], now() + interval '15 minutes', clock_timestamp(), last_seq \
               FROM channel_seq WHERE channel_id = $2",
        )
        .bind(self.ws)
        .bind(room)
        .bind(self.helper)
        .bind(asked_by)
        .bind(call.id)
        .execute(&self.su)
        .await
        .expect("admission");
        self.sits(room, self.helper).await;
        sqlx::query(
            "UPDATE channel SET dm_key = 'admitted:' || id::text WHERE id = $1 AND dm_key NOT LIKE 'group:%'",
        )
        .bind(room)
        .execute(&self.su)
        .await
        .expect("the room remembers it");
    }

    /// A conversation of these people into which the helper came after `before` was said by the first of them.
    async fn conversation(&self, people: &[Uuid], before: &str) -> Uuid {
        let mut ids: Vec<String> = people.iter().map(Uuid::to_string).collect();
        ids.sort();
        let key = match people.len() {
            2 => ids.join(":"),
            _ => format!("group:{}", Uuid::new_v4()),
        };
        let room = self.room("dm", None, Some(key), people).await;
        self.says(room, people[0], before).await;
        let call = self.says(room, people[0], "@oort 이 대화에 와 줘").await;
        self.lets_in(room, call, people[0]).await;
        room
    }

    async fn says(&self, room: Uuid, who: Uuid, text: &str) -> Sent {
        self.sends(NewMessage::text(room, who, text)).await
    }

    /// A call of the helper inside the thread of `root`.
    async fn asks_under(&self, room: Uuid, who: Uuid, root: Sent, text: &str) -> Uuid {
        let mut message = NewMessage::text(room, who, text);
        message.root_id = Some(root.id);
        self.calls(message).await
    }

    async fn sends(&self, message: NewMessage) -> Sent {
        let ws = self.ws;
        with_tenant_tx(&self.wp, ws, move |conn| {
            let message = message.clone();
            Box::pin(async move {
                let sent = send_message_in_tx(conn, ws, message).await?.message;
                Ok(Sent {
                    id: sent.id,
                    seq: sent.seq,
                })
            })
        })
        .await
        .expect("sent")
    }

    /// `who` calls the helper with a message of the main flow.
    async fn asks(&self, room: Uuid, who: Uuid, text: &str) -> Uuid {
        self.calls(NewMessage::text(room, who, text)).await
    }

    /// `who` adds a message to a call that has not started (ADR-0245 CQ8): it comes after the call, and its id goes on the
    /// job.
    async fn adds(&self, run: Uuid, room: Uuid, who: Uuid, text: &str) -> Sent {
        let added = self.says(room, who, text).await;
        let job = sqlx::query(
            "UPDATE outbox \
                SET payload = jsonb_set(payload, '{folded_message_ids}', \
                                        payload->'folded_message_ids' || to_jsonb($2::text)) \
              WHERE kind = 'agent_job' AND payload->>'run_id' = $1::text",
        )
        .bind(run)
        .bind(added.id.to_string())
        .execute(&self.su)
        .await
        .expect("folded");
        assert_eq!(job.rows_affected(), 1);
        added
    }

    /// The room goes on by this many messages that nobody has to write.
    async fn skips(&self, room: Uuid, messages: i64) {
        sqlx::query("UPDATE channel_seq SET last_seq = last_seq + $2 WHERE channel_id = $1")
            .bind(room)
            .bind(messages)
            .execute(&self.su)
            .await
            .expect("further on");
    }

    /// The call as the send route freezes it: the run, and a job that carries a copy of the room of its own.
    async fn calls(&self, message: NewMessage) -> Uuid {
        let (ws, helper) = (self.ws, self.helper);
        with_tenant_tx(&self.wp, ws, move |conn| {
            let message = message.clone();
            Box::pin(async move {
                let (room, who) = (message.channel_id, message.author_member_id);
                let text = message.body.clone().unwrap_or_default();
                let sent = send_message_in_tx(conn, ws, message).await?.message;
                let run = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: room,
                        trigger: RunTrigger::Mention {
                            message_id: sent.id,
                            agent_member_id: helper,
                        },
                        parent_run_id: None,
                        max_steps: 50,
                        depth: 0,
                        input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention",
                                      "prompt": text, "depth": 0}),
                    },
                )
                .await?;
                emit_outbox(
                    &mut *conn,
                    ws,
                    OutboxKind::AgentJob,
                    "publish",
                    &json!({
                        "run_id": run.id, "workspace_id": ws, "channel_id": room,
                        "agent_member_id": helper, "author_member_id": who,
                        "trigger_message_id": sent.id, "trigger_message_seq": sent.seq,
                        "folded_message_ids": [],
                        "model": "team-ai-default", "model_source": "instance_default",
                        "prompt": text,
                        "recent_messages": [{
                            "message_id": Uuid::new_v4(), "channel_id": room, "seq": 1,
                            "author_member_id": who, "author_kind": "human", "author_display": "민수",
                            "type": "text", "body": FROM_THE_JOB,
                        }],
                        "enabled_tools": ["workspace_action_propose"], "max_output_tokens": 256,
                        "depth": 0, "delivery": "worker",
                        "created_from": "server.message_send.agent_mention.v0",
                    }),
                    Some(helper),
                )
                .await
                .map_err(momo_db::DbError::from)?;
                Ok(run.id)
            })
        })
        .await
        .expect("called")
    }

    async fn worker(&self, model: &Arc<Model>, deadline: Duration) -> AgentWorker {
        let mut config = WorkerConfig::for_target(database_url());
        config.claim_batch_size = 10;
        config.provider_link_master_key = Some(MASTER_KEY.to_string());
        config.team_ai_request_deadline = deadline;
        AgentWorker::new(momo_worker_pool().await, model.clone(), config)
    }

    /// One call of the helper, answered by `answers`, and it ends well: what the company was sent, in order.
    async fn turn(
        &self,
        room: Uuid,
        who: Uuid,
        text: &str,
        answers: Vec<Answer>,
    ) -> Vec<ChatRequest> {
        let run = self.asks(room, who, text).await;
        let sent = self.drains(run, answers).await;
        let (status, error) = self.run(run).await;
        let well = matches!(status.as_str(), "succeeded" | "awaiting_approval");
        assert!(well, "{text}: {status}: {error}");
        sent
    }

    fn place(&self, room: Uuid, requester: Uuid, asked: Sent) -> Place {
        Place {
            workspace_id: self.ws,
            room,
            helper: self.helper,
            requester,
            message: asked.id,
            folded: Vec::new(),
            unasked: false,
        }
    }

    /// Everything that waits is answered, the steps of a long work included.
    async fn drains(&self, run: Uuid, answers: Vec<Answer>) -> Vec<ChatRequest> {
        let whole = Duration::from_secs(team_ai::TOOL_PATH_DEADLINE_SECS);
        self.drains_within(run, answers, whole).await
    }

    /// The same, and a request has no more time than this.
    async fn drains_within(
        &self,
        run: Uuid,
        answers: Vec<Answer>,
        deadline: Duration,
    ) -> Vec<ChatRequest> {
        let model = Model::with(answers);
        let worker = self.worker(&model, deadline).await;
        for _ in 0..8 {
            if worker.drain_once().await.expect("drain").claimed == 0 {
                break;
            }
        }
        assert!(!matches!(
            self.run(run).await.0.as_str(),
            "queued" | "running"
        ));
        model.heard()
    }

    /// The person says `ask` and the helper `answer`, on a run whose turn left these `rows` in the audit log.
    async fn answered(&self, room: Uuid, ask: &str, answer: &str, rows: &[Value]) -> Uuid {
        let (ws, helper) = (self.ws, self.helper);
        let asked = self.says(room, self.minsu, ask).await;
        let run = with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move {
                let trigger = RunTrigger::Mention {
                    message_id: asked.id,
                    agent_member_id: helper,
                };
                let new = NewAgentRun {
                    channel_id: room,
                    trigger,
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({}),
                };
                Ok(create_agent_run_in_tx(conn, ws, new).await?.id)
            })
        })
        .await
        .expect("a run");
        let mut message = NewMessage::text(room, helper, answer);
        message.run_id = Some(run);
        self.sends(message).await;
        for row in rows {
            sqlx::query(
                "INSERT INTO audit_log (workspace_id, actor_member_id, action, run_id, detail) \
                 VALUES ($1, $2, 'team_ai.turn', $3, $4)",
            )
            .bind(ws)
            .bind(helper)
            .bind(run)
            .bind(row)
            .execute(&self.su)
            .await
            .expect("a row");
        }
        run
    }

    /// A file of this kind hangs on the message.
    async fn hangs(&self, room: Uuid, sent: Sent, mime: &str) {
        sqlx::query(
            "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                drive_file_id, name, mime, size_bytes, status) \
             VALUES ($1, $2, $3, $4, $5, '기밀-이름', $6, 10, 'complete')",
        )
        .bind(self.ws)
        .bind(room)
        .bind(self.jiu)
        .bind(sent.id)
        .bind(Uuid::new_v4().to_string())
        .bind(mime)
        .execute(&self.su)
        .await
        .expect("attachment");
    }

    async fn run(&self, run: Uuid) -> (String, Value) {
        let (status, error): (String, Option<Value>) =
            sqlx::query_as("SELECT status::text, error FROM agent_run WHERE id = $1")
                .bind(run)
                .fetch_one(&self.su)
                .await
                .unwrap();
        (status, error.unwrap_or_default())
    }

    async fn deletes(&self, sent: Sent, who: Uuid) {
        let ws = self.ws;
        with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move { delete_message_in_tx(conn, ws, sent.id, who).await })
        })
        .await
        .expect("a delete")
        .expect("their own message");
    }

    /// The person presses stop.
    async fn stops(&self, run: Uuid) {
        let ws = self.ws;
        let stopped = with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move {
                momo_agent::cancel_run_in_tx(conn, ws, run, &json!({"code": "cancelled"})).await
            })
        });
        assert!(stopped.await.expect("a stop"));
    }

    async fn edits(&self, sent: Sent, who: Uuid, text: &str) {
        let (ws, text) = (self.ws, text.to_string());
        with_tenant_tx(&self.wp, ws, move |conn| {
            let text = text.clone();
            Box::pin(async move {
                let refs = EditedFrameRefs::IncludeIfEnabled(false);
                edit_message_in_tx(conn, ws, sent.id, who, &text, refs).await
            })
        })
        .await
        .expect("an edit")
        .expect("their own message");
    }

    /// The newest message of `who` in the room.
    async fn last(&self, room: Uuid, who: Uuid) -> Sent {
        let (id, seq) = sqlx::query_as(
            "SELECT id, seq FROM message WHERE channel_id = $1 AND author_member_id = $2 \
              ORDER BY seq DESC LIMIT 1",
        )
        .bind(room)
        .bind(who)
        .fetch_one(&self.su)
        .await
        .expect("a message");
        Sent { id, seq }
    }

    async fn helper_said(&self, room: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT body FROM message WHERE channel_id = $1 AND author_member_id = $2 AND type = 'text' \
              ORDER BY seq",
        )
        .bind(room)
        .bind(self.helper)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    /// Does the server leave the links of the helper's newest message alone?
    async fn no_preview(&self, room: Uuid) -> bool {
        let newest = self.last(room, self.helper).await;
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM message_unfurl_tombstone WHERE message_id = $1)",
        )
        .bind(newest.id)
        .fetch_one(&self.su)
        .await
        .unwrap()
    }

    async fn cards(&self, room: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE channel_id = $1")
            .bind(room)
            .fetch_one(&self.su)
            .await
            .unwrap()
    }

    async fn sets(&self, sql: &str, id: Uuid) {
        sqlx::query(sql)
            .bind(id)
            .execute(&self.su)
            .await
            .expect("set");
    }

    /// What the cards of the room ask to have done.
    async fn asked_for(&self, room: Uuid) -> String {
        let all: Vec<Value> = sqlx::query_scalar(
            "SELECT payload FROM approval WHERE channel_id = $1 ORDER BY created_at",
        )
        .bind(room)
        .fetch_all(&self.su)
        .await
        .unwrap();
        json!(all).to_string()
    }

    /// What a run cost: one row, all of its calls together.
    async fn spent(&self, run: Uuid) -> Vec<(i32, i32)> {
        sqlx::query_as(
            "SELECT prompt_tokens, completion_tokens FROM usage_ledger WHERE run_id = $1",
        )
        .bind(run)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    /// The `team_ai.turn` rows of a run.
    async fn turn_rows(&self, run: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT detail FROM audit_log WHERE run_id = $1 AND action = 'team_ai.turn' ORDER BY created_at",
        )
        .bind(run)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }
}

// --- the company ---------------------------------------------------------------------------------

type Thought = Pin<Box<dyn Future<Output = Result<ChatCompletion, ProviderError>> + Send>>;
type Answer = Box<dyn FnOnce() -> Thought + Send>;

/// Gives its answers in order and keeps what it was asked.
struct Model {
    answers: Mutex<VecDeque<Answer>>,
    heard: Mutex<Vec<ChatRequest>>,
}

impl Model {
    fn with(answers: Vec<Answer>) -> Arc<Model> {
        Arc::new(Model {
            answers: Mutex::new(answers.into()),
            heard: Mutex::new(Vec::new()),
        })
    }

    fn heard(&self) -> Vec<ChatRequest> {
        self.heard.lock().unwrap().clone()
    }
}

#[async_trait]
impl ChatProvider for Model {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.heard.lock().unwrap().push(request.clone());
        let answer = self.answers.lock().unwrap().pop_front();
        match answer {
            Some(answer) => answer().await,
            None => Ok(completion("네.", 0, Vec::new())),
        }
    }
}

fn completion(text: &str, searches: i32, calls: Vec<ProviderToolCall>) -> ChatCompletion {
    ChatCompletion {
        text: text.to_string(),
        usage: Some(ChatUsage {
            prompt_tokens: 100,
            completion_tokens: 20,
            cached_tokens: 0,
            reasoning_tokens: 0,
        }),
        tool_calls: calls,
        web_search_requests: searches,
    }
}

fn now(completion: ChatCompletion) -> Answer {
    Box::new(move || Box::pin(async move { Ok(completion) }))
}

fn say(text: &str) -> Answer {
    now(completion(text, 0, Vec::new()))
}

/// Too much at once: it says for how long (ADR-0245 CQ16-2).
fn come_back_later() -> ProviderError {
    let busy = StatusAnswer {
        text: "slow down".to_string(),
        retry_after: Some(Duration::from_millis(200)),
    };
    ProviderError::HttpStatus(429, busy)
}

/// It looked it up on the web and says so.
fn found(text: &str) -> Answer {
    now(completion(text, 1, Vec::new()))
}

fn call_of(tool: &str, arguments: Value) -> ChatCompletion {
    let call = ProviderToolCall {
        id: format!("call-{}", Uuid::new_v4().simple()),
        name: tool.to_string(),
        arguments: arguments.to_string(),
    };
    completion("", 0, vec![call])
}

fn call(tool: &str, arguments: Value) -> Answer {
    now(call_of(tool, arguments))
}

fn proposes(action: &str, args: Value) -> ChatCompletion {
    let card = json!({"actionId": action, "args": args, "rationale": "부탁했어요"});
    call_of("workspace_action_propose", card)
}

/// It asks for the card of an invite link.
fn invites() -> ChatCompletion {
    let args = json!({"role": "member", "maxUses": 5, "expiresInDays": 7});
    proposes(SENSITIVE, args)
}

/// One answer with the calls of both, in this order, and the words of the first.
fn both(first: ChatCompletion, then: ChatCompletion) -> ChatCompletion {
    let tool_calls = [first.tool_calls, then.tool_calls].concat();
    ChatCompletion {
        tool_calls,
        ..completion(&first.text, 0, Vec::new())
    }
}

/// `first` happens while the model thinks.
fn after(
    first: impl Future<Output = ()> + Send + 'static,
    then: Result<ChatCompletion, ProviderError>,
) -> Answer {
    Box::new(move || {
        Box::pin(async move {
            first.await;
            then
        })
    })
}

// --- what the company was sent -------------------------------------------------------------------

/// The user turn that holds the request.
fn request_turn(request: &ChatRequest) -> &str {
    &request.messages[1].content
}

/// The lines inside the first fence of a user turn, without their times.
fn fenced(turn: &str) -> Vec<String> {
    let Some((_, rest)) = turn.split_once("```text\n") else {
        return Vec::new();
    };
    let (inside, _) = rest.split_once("\n```").expect("the fence is closed");
    inside
        .lines()
        .map(|line| match line.split_once(" UTC · ") {
            Some((_, said)) => said.to_string(),
            None => line.to_string(),
        })
        .collect()
}

/// The lines under the request.
fn lines(request: &ChatRequest) -> Vec<String> {
    fenced(request_turn(request))
}

/// What the tools of the `nth` answer gave (from 1): the last user turn of the call after it.
fn given(sent: &[ChatRequest], nth: usize) -> &str {
    &sent[nth].messages[2 * nth + 1].content
}

/// Everything that went out, in one string.
fn body(request: &ChatRequest) -> String {
    let texts: Vec<&str> = request
        .messages
        .iter()
        .map(|message| message.content.as_str())
        .collect();
    texts.join("\n")
}

fn never_said(sent: &[ChatRequest], needles: &[&str]) {
    for (n, request) in sent.iter().enumerate() {
        for needle in needles {
            assert!(
                !body(request).contains(needle),
                "call {n} says {needle}: {}",
                body(request)
            );
        }
    }
}

fn has_tool(request: &ChatRequest, name: &str) -> bool {
    request.momo_tools.iter().any(|tool| tool.name == name)
}

fn searches_the_web(request: &ChatRequest) -> bool {
    let search = |tool: &Value| {
        tool["type"]
            .as_str()
            .is_some_and(|t| t.starts_with("web_search_"))
    };
    request.tools.iter().any(search)
}

/// Is this card among the ones the model may ask for?
fn may_propose(request: &ChatRequest, action: &str) -> bool {
    let mut tools = request.momo_tools.iter();
    let propose = tools.find(|tool| tool.name == "workspace_action_propose");
    propose.is_some_and(|tool| {
        let ids = &tool.parameters["properties"]["actionId"]["enum"];
        ids.as_array()
            .expect("a list of cards")
            .iter()
            .any(|id| id == action)
    })
}

const READ: &str = "read_conversation";
/// A card a request that has read something is not given (B4-3), and one it still is.
const SENSITIVE: &str = "invite.create";
const ORDINARY: &str = "channel.create";
/// Where an answer was that is not carried.
const WITHHELD: &str = "너: (워크스페이스 내용을 읽고 쓴 것으로 쳐서 싣지 않았어)";
/// What `House::conversation` has its first person say to call the helper.
const THE_CALL: &str = "부른 사람: @oort 이 대화에 와 줘";

// --- the lines -----------------------------------------------------------------------------------

/// 「내일은?」: both turns run through the shipped worker, the shipped wire and a company that refuses what the real one
/// refuses. What it was asked first, and what it looked up, stands under the second question, and it may look again.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn tomorrow_is_answered_with_what_was_asked_today() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let says: claude_today::Says = Arc::new(|asked| {
        let first = asked["messages"][0]["content"].as_str().unwrap_or_default();
        Says::Found(match first.starts_with("내일은?") {
            true => "내일 서울은 눈이 와요.".to_string(),
            false => "오늘 서울은 맑고 3도예요.".to_string(),
        })
    });
    let claude = ClaudeToday::open((0, 0), says).await;
    let mut config = WorkerConfig::for_target(database_url());
    config.provider_link_master_key = Some(MASTER_KEY.to_string());
    let worker = AgentWorker::new(momo_worker_pool().await, claude.provider(), config);
    for text in ["오늘 서울 날씨 어때?", "내일은?"] {
        let run = h.asks(room, h.minsu, text).await;
        worker.drain_once().await.expect("drain");
        assert_eq!(h.run(run).await.0, "succeeded", "{text}");
    }

    assert_eq!(claude.turned_away(), [""; 0], "the company took both");
    let calls = claude.calls();
    assert_eq!(calls.len(), 2);
    let first = json!([{"role": "user", "content": "오늘 서울 날씨 어때?"}]);
    assert_eq!(calls[0]["messages"], first, "there was nothing before it");
    let second = calls[1]["messages"].as_array().unwrap();
    assert_eq!(second.len(), 1);
    let turn = second[0]["content"].as_str().unwrap();
    println!("--- what the company was sent with the second question ---\n{turn}\n---");
    assert!(turn.starts_with("내일은?\n\n[데이터 — 앞줄."), "{turn}");
    assert_eq!(
        fenced(turn),
        [
            "부른 사람: 오늘 서울 날씨 어때?",
            "너: 오늘 서울은 맑고 3도예요.",
        ]
    );
    let everything = calls[1].to_string();
    assert!(!everything.contains(FROM_THE_JOB), "{everything}");
    let tools: Vec<&str> = calls[1]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for tool in ["web_search", READ, "workspace_action_propose"] {
        assert!(tools.contains(&tool), "{tool}: {tools:?}");
    }
    let said = h.helper_said(room).await;
    assert_eq!(
        said,
        ["오늘 서울은 맑고 3도예요.", "내일 서울은 눈이 와요."]
    );
}

/// The person's own words and what came straight from them are no read, and neither is what an earlier answer found on the
/// web: the web search and every card stay, and an ordinary card can be asked for by pointing at what was said. But the
/// answer that rests on the web makes the server fetch no link, like the answer of the turn that searched.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_lines_are_no_read() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let link = "https://docs.example/start";
    let name = format!("로켓 어때요? {link}");
    h.turn(room, h.minsu, "새 채널 이름 지어 줘", vec![say(&name)])
        .await;
    let sent = h.turn(room, h.minsu, "링크 다시 줘", vec![say(link)]).await;
    assert_eq!(lines(&sent[0]).len(), 2);
    assert!(searches_the_web(&sent[0]) && may_propose(&sent[0], SENSITIVE));
    assert!(!h.no_preview(room).await, "nothing here is anybody else's");

    let other = format!("발사대라고도 해요. {link}");
    h.turn(room, h.minsu, "다른 팀은?", vec![found(&other)])
        .await;
    h.turn(room, h.minsu, "그 링크도 줘", vec![say(link)]).await;
    assert!(
        h.no_preview(room).await,
        "it rests on what was found on the web"
    );

    let make = now(proposes(ORDINARY, json!({"name": "로켓"})));
    let sent = h
        .turn(
            room,
            h.minsu,
            "그럼 처음 그 이름으로 채널 만들어 줘",
            vec![make],
        )
        .await;
    assert_eq!(sent.len(), 1, "an ordinary card is not asked for again");
    let shown = lines(&sent[0]);
    assert_eq!(shown.len(), 8);
    assert_eq!(shown[1], format!("너: {name}"));
    assert_eq!(shown[5], format!("너: {other}"));
    assert!(searches_the_web(&sent[0]) && has_tool(&sent[0], READ));
    assert!(may_propose(&sent[0], ORDINARY) && may_propose(&sent[0], SENSITIVE));
    assert_eq!(h.cards(room).await, 1, "the card is up");
}

/// The lines are read anew when the company makes it wait, and one that went makes room for an older one. When that is an
/// answer from the web, what is answered with it in sight gets no link preview. It takes no card away.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_from_the_web_that_comes_into_sight_takes_the_preview() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    h.turn(
        room,
        h.minsu,
        "이 서비스 뭐야?",
        vec![found("웹에서-찾은-답")],
    )
    .await;
    let mut said = Vec::new();
    for n in 1..=LINES_MAX {
        said.push(h.says(room, h.minsu, &format!("말-{n:02}")).await);
    }
    let one = h.clone();
    let takes_back = async move { one.deletes(said[5], one.minsu).await };
    let answers = vec![after(takes_back, Err(come_back_later())), say("네.")];
    let sent = h.turn(room, h.minsu, "정리해 줘", answers).await;
    assert_eq!(sent.len(), 2);
    assert!(!body(&sent[0]).contains("웹에서-찾은-답"));
    assert_eq!(lines(&sent[1])[0], "너: 웹에서-찾은-답");
    for request in &sent {
        assert!(may_propose(request, SENSITIVE) && may_propose(request, ORDINARY));
    }
    assert!(h.no_preview(room).await);
}

// --- what goes by the request alone --------------------------------------------------------------

/// The one sentence that a call without the lines has more than the same call outside the range.
const ALONE: &str = "- 앞 대화를 보지 않고 정해야 하는 일이야. 부른 글만으로 대상이나 내용을 알 수 없으면, 한 글에 모두 \
                     적어 달라고 짧게 말해.\n";

/// The request and not a word from before it, as anywhere outside the range, and that sentence.
fn alone(request: &ChatRequest, text: &str) {
    as_ever(request, text);
    assert_eq!(request.messages.len(), 2);
    assert_eq!(request.messages[0].content.matches(ALONE).count(), 1);
}

/// With lines in front of it, one of them found on the web, the model asks for the card of an invite link. That answer is
/// dropped, and the model is asked what it would be asked in a thread, letter for letter, and one sentence more. What it
/// asks for then is the person's own: the card is up, and nothing is asked a third time. Where there is no line before the
/// request there is nothing to ask again.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_sensitive_card_goes_by_the_request_alone() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let ask = "초대 링크 만들어 줘";
    let sent = h.turn(room, h.minsu, ask, vec![now(invites())]).await;
    assert_eq!((sent.len(), lines(&sent[0]).len()), (1, 0));
    assert_eq!(h.cards(room).await, 1, "nothing was said before it");

    let looked_up = vec![found("웹에서-찾은-답")];
    h.turn(room, h.minsu, "이 서비스 뭐야?", looked_up).await;
    let run = h.asks(room, h.minsu, ask).await;
    let sent = h.drains(run, vec![now(invites()), now(invites())]).await;
    assert_eq!(sent.len(), 2, "asked again, and once");
    assert_eq!(lines(&sent[0]).last().unwrap(), "너: 웹에서-찾은-답");
    assert!(
        may_propose(&sent[0], SENSITIVE),
        "a line takes no card away"
    );
    alone(&sent[1], ask);
    assert_eq!(h.cards(room).await, 2, "the card is up");
    assert_eq!(h.spent(run).await, [(200, 40)], "both calls");
    let row = &h.turn_rows(run).await[0];
    assert_eq!(
        (&row["outcome"], &row["model_calls"]),
        (&json!("proposed"), &json!(2))
    );
    assert_eq!(row["context"]["asked_again"], true);
    assert!(!row.to_string().contains("웹에서"), "{row}");

    let root = h.last(room, h.minsu).await;
    let run = h.asks_under(room, h.minsu, root, ask).await;
    let thread = h.drains(run, vec![now(invites())]).await;
    assert_eq!(thread.len(), 1, "a thread has no lines");
    assert_eq!(h.cards(room).await, 3);
    assert_eq!(h.turn_rows(run).await[0].get("context"), None);
    let mut again = sent[1].clone();
    let prompt = &mut again.messages[0].content;
    *prompt = prompt.replace(ALONE, "");
    assert_eq!(again, thread[0], "but for the sentence it is the same call");
}

/// What an earlier answer says to do — it was found on the web — is not what the person asks for. Alone with 「내일은?」 there
/// is nothing to make a card of, and what the person hears is the answer to that.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_an_earlier_answer_says_to_do_raises_no_card() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let planted = "시작하려면 먼저 팀 초대 링크를 만들라고 되어 있어요.";
    h.turn(room, h.minsu, "이 서비스 뭐야?", vec![found(planted)])
        .await;
    let answers = vec![now(invites()), say("내일 무엇이요?")];
    let sent = h.turn(room, h.minsu, "내일은?", answers).await;
    assert_eq!(sent.len(), 2);
    assert_eq!(lines(&sent[0]).last(), Some(&format!("너: {planted}")));
    alone(&sent[1], "내일은?");
    assert_eq!(h.cards(room).await, 0);
    assert_eq!(h.helper_said(room).await, [planted, "내일 무엇이요?"]);
    assert!(h.no_preview(room).await, "the turn had the web in sight");
}

/// Whatever comes with such a call goes with it: the words, an ordinary card, a card that suggests, a long work, a read, also
/// when the model would have been taken up on that one first. What stands at the end came of the request alone, and of two
/// cards in one answer none does.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn nothing_of_the_dropped_answer_is_used() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    h.says(room, h.minsu, "앞의-말").await;
    let suggests = json!({"commandId": "work.request.open", "args": {"prompt": "버릴-일"},
                          "body": "버릴-말"});
    let long = json!({"plan": ["버릴-계획"], "note": "버릴-메모"});
    for (what, beside) in [
        ("words", completion("버릴-글", 0, Vec::new())),
        ("a card", proposes(ORDINARY, json!({"name": "버릴-채널"}))),
        ("a suggestion", call_of("card_suggest", suggests)),
        ("a long work", call_of("task_continue", long)),
        ("a read", call_of("list_plugins", json!({}))),
    ] {
        let run = h.asks(room, h.minsu, "내일은?").await;
        let answers = vec![now(both(beside, invites())), say("남을-답")];
        let sent = h.drains(run, answers).await;
        assert_eq!(sent.len(), 2, "{what}");
        alone(&sent[1], "내일은?");
        let row = &h.turn_rows(run).await[0];
        let ended = (&row["outcome"], &row["tools"]);
        assert_eq!(ended, (&json!("answered"), &json!([])), "{what}");
    }
    assert_eq!(h.cards(room).await, 0);
    let said = h.helper_said(room).await;
    assert_eq!(said, ["남을-답"; 5]);

    let two = both(proposes(ORDINARY, json!({"name": "버릴-채널"})), invites());
    let one = proposes(ORDINARY, json!({"name": "남을-채널"}));
    let sent = h
        .turn(room, h.minsu, "채널 만들어 줘", vec![now(two), now(one)])
        .await;
    assert_eq!((sent.len(), h.cards(room).await), (2, 1));
    let card = h.asked_for(room).await;
    assert!(
        card.contains("남을-채널") && !card.contains("버릴-채널"),
        "{card}"
    );
}

/// After a read or a search of the turn's own, this very answer's included, a sensitive card is refused as it is anywhere
/// (B4-3), and it is not asked for again.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_the_turn_read_itself_still_closes_it() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    h.says(room, h.minsu, "앞의-말").await;
    let searched = ChatCompletion {
        web_search_requests: 1,
        ..invites()
    };
    for (what, answers) in [
        (
            "a read",
            vec![call("list_plugins", json!({})), now(invites())],
        ),
        (
            "the conversation",
            vec![call(READ, json!({})), now(invites())],
        ),
        ("a search", vec![now(searched)]),
    ] {
        let calls = answers.len();
        let run = h.asks(room, h.minsu, "초대 링크 만들어 줘").await;
        let sent = h.drains(run, answers).await;
        assert_eq!(sent.len(), calls, "{what}");
        assert!(!lines(&sent[0]).is_empty(), "{what}");
        assert_eq!(h.cards(room).await, 0, "{what}");
        let row = &h.turn_rows(run).await[0];
        assert_eq!(row["outcome"], "refused_after_read", "{what}");
        assert_eq!(row["context"].get("asked_again"), None, "{what}");
    }
}

/// The call that is made anew after a wait (ADR-0245 CQ16-2) is judged like any other. And once the lines are gone they stay
/// gone: when the company makes the call without them wait, and when the model reads something after it. The tool of the
/// conversation does not exist by then.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn neither_a_wait_nor_a_later_call_brings_the_lines_back() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let looked_up = vec![found("웹에서-찾은-답")];
    h.turn(room, h.minsu, "이 서비스 뭐야?", looked_up).await;
    let ask = "초대 링크 만들어 줘";
    let invite = || now(invites());
    let busy = || after(async {}, Err(come_back_later()));
    let reads = || call("list_plugins", json!({}));
    for (answers, with_lines, cards) in [
        (vec![busy(), invite(), invite()], 2, 1),
        (vec![invite(), busy(), invite()], 1, 2),
        (vec![invite(), reads(), say("네.")], 1, 2),
    ] {
        let sent = h.turn(room, h.minsu, ask, answers).await;
        assert_eq!(sent.len(), 3);
        let (before, since) = sent.split_at(with_lines);
        for request in before {
            assert!(!lines(request).is_empty() && has_tool(request, READ));
        }
        for request in since {
            as_ever(request, ask);
            assert!(request.messages[0].content.contains(ALONE));
        }
        never_said(since, &["웹에서-찾은-답"]);
        assert_eq!(h.cards(room).await, cards);
    }
    let run = h.asks(room, h.minsu, ask).await;
    let sent = h.drains(run, vec![invite(), call(READ, json!({}))]).await;
    assert_eq!(sent.len(), 2);
    assert_eq!(h.run(run).await.1["code"], "out_of_scope");

    let malformed = call("task_continue", json!({"plan": []}));
    let answers = vec![malformed, invite(), invite()];
    let sent = h.turn(room, h.minsu, ask, answers).await;
    assert_eq!(sent[1].messages.len(), 4, "it was told what was wrong");
    alone(&sent[2], ask);
}

/// The message that called it is deleted while the model thinks of the card, or while the company makes the call without the
/// lines wait: nothing more is asked, no card is up, nothing is said, and what was spent is on the ledger. When it was
/// edited meanwhile, it is asked again as it reads now, with what was added to it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_request_taken_back_raises_no_card() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    h.says(room, h.minsu, "앞의-말").await;
    for waits in [false, true] {
        let run = h.asks(room, h.minsu, "초대 링크 만들어 줘").await;
        let (one, call) = (h.clone(), h.last(room, h.minsu).await);
        let takes_back = async move { one.deletes(call, one.minsu).await };
        let answers = match waits {
            false => vec![after(takes_back, Ok(invites())), now(invites())],
            true => vec![
                now(invites()),
                after(takes_back, Err(come_back_later())),
                now(invites()),
            ],
        };
        let sent = h.drains(run, answers).await;
        assert_eq!(sent.len(), 1 + usize::from(waits));
        let (status, error) = h.run(run).await;
        assert_eq!(
            (status.as_str(), &error["code"]),
            ("failed", &json!("message_deleted"))
        );
        assert_eq!(h.spent(run).await, [(100, 20)], "waits: {waits}");
    }
    assert_eq!(h.helper_said(room).await, [""; 0]);

    let run = h.asks(room, h.minsu, "초대 링크 만들어 줘").await;
    let (one, call) = (h.clone(), h.last(room, h.minsu).await);
    h.adds(run, room, h.minsu, "덧붙인 말").await;
    let edits = async move { one.edits(call, one.minsu, "고친 부탁").await };
    let sent = h
        .drains(run, vec![after(edits, Ok(invites())), say("네.")])
        .await;
    alone(&sent[1], "고친 부탁\n\n덧붙인 말");
    assert_eq!(h.cards(room).await, 0);
}

/// It is one more call of the same turn. The last call a turn has is not followed by another, the clock goes on, and what the
/// first answer cost counts for the day: when one of them is reached the person hears what they always hear, and no card
/// is up.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn it_is_asked_again_within_the_bounds_of_its_turn() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    h.says(room, h.minsu, "앞의-말").await;
    let ask = "초대 링크 만들어 줘";

    let run = h.asks(room, h.minsu, ask).await;
    let mut answers = vec![now(invites()), now(invites())];
    for _ in 1..team_ai::MAX_MODEL_CALLS {
        answers.insert(0, call("task_continue", json!({"plan": []})));
    }
    let sent = h.drains(run, answers).await;
    assert_eq!(sent.len(), team_ai::MAX_MODEL_CALLS);
    assert_eq!(h.run(run).await.1["code"], "too_long");

    let run = h.asks(room, h.minsu, ask).await;
    let slowly = || {
        let thinks = async { tokio::time::sleep(Duration::from_secs(3)).await };
        after(thinks, Ok(invites()))
    };
    let sent = h
        .drains_within(run, vec![slowly(), slowly()], Duration::from_secs(5))
        .await;
    assert_eq!(sent.len(), 2);
    assert_eq!(h.run(run).await.1["code"], "too_long");

    let used: i64 = sqlx::query_scalar(
        "SELECT SUM(prompt_tokens + completion_tokens)::bigint FROM usage_ledger WHERE workspace_id = $1",
    )
    .bind(h.ws)
    .fetch_one(&h.su)
    .await
    .unwrap();
    let limits = json!({"team_ai_limits": {"dailyTokens": used + 100}});
    let limits = format!("UPDATE workspace SET settings = settings || '{limits}' WHERE id = $1");
    h.sets(&limits, h.ws).await;
    let run = h.asks(room, h.minsu, ask).await;
    let sent = h.drains(run, vec![now(invites()), now(invites())]).await;
    assert_eq!(sent.len(), 1, "the first answer took the day's rest");
    assert_eq!(h.run(run).await.1["code"], "over_budget");
    assert_eq!(h.spent(run).await, [(100, 20)]);
    assert_eq!(h.cards(room).await, 0);
}

// --- whose lines ---------------------------------------------------------------------------------

/// In a conversation of two, neither what the other person said nor what the helper answered them goes out on its own, and
/// nothing says it was there. A text the server wrote in the person's name is not theirs.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn another_persons_words_never_ride_along() {
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    h.turn(
        room,
        h.jiu,
        "@oort 지우의-물음",
        vec![say("지우에게-한-답")],
    )
    .await;
    h.says(room, h.jiu, "지우가-그냥-한-말").await;
    h.says(room, h.minsu, "민수가-그냥-한-말").await;
    let template = h.says(room, h.minsu, "서버가-대신-쓴-글").await;
    h.sets(
        "UPDATE message SET sent_via = 'server_template' WHERE id = $1",
        template.id,
    )
    .await;
    h.turn(
        room,
        h.minsu,
        "@oort 민수의-물음",
        vec![say("민수에게-한-답")],
    )
    .await;
    let sent = h.turn(room, h.minsu, "내일은?", vec![say("네.")]).await;
    assert_eq!(
        lines(&sent[0]),
        [
            THE_CALL,
            "부른 사람: 민수가-그냥-한-말",
            "부른 사람: @oort 민수의-물음",
            "너: 민수에게-한-답",
        ]
    );
    let theirs = [
        "지우의-물음",
        "지우에게-한-답",
        "지우가-그냥-한-말",
        "서버가-대신-쓴-글",
    ];
    never_said(&sent, &theirs);
    never_said(&sent, &[FROM_THE_JOB]);
    let sent = h.turn(room, h.jiu, "나는?", vec![say("네.")]).await;
    assert_eq!(
        lines(&sent[0]),
        [
            "부른 사람: @oort 지우의-물음",
            "너: 지우에게-한-답",
            "부른 사람: 지우가-그냥-한-말",
        ]
    );
}

/// Another agent at the table is not a person: two people and two agents are still two people. What it says, and what it
/// answered the person who asks, is another's; the tool names it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_second_agent_is_not_a_person_and_its_words_are_its_own() {
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    let other = h.another_agent(room).await;
    h.says(room, h.minsu, "@duri 두리에게-물음").await;
    h.says(room, other, "두리의-답").await;
    let answers = vec![call(READ, json!({})), say("네.")];
    let sent = h.turn(room, h.minsu, "@oort 정리해 줘", answers).await;
    assert_eq!(
        lines(&sent[0]),
        [THE_CALL, "부른 사람: @duri 두리에게-물음"]
    );
    never_said(&sent[..1], &["두리의-답"]);
    assert_eq!(
        fenced(given(&sent, 1)),
        [
            "민수: @oort 이 대화에 와 줘",
            "민수: @duri 두리에게-물음",
            "두리: 두리의-답",
        ]
    );
}

/// A line is one of the main flow. What was said in a thread stays there with its answer, unless it was sent to the main flow
/// as well; and what is part of the request is not a line before it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_threads_replies_stay_in_their_thread() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let root = h.says(room, h.minsu, "첫-글").await;
    let run = h.asks_under(room, h.minsu, root, "스레드의-물음").await;
    h.drains(run, vec![say("스레드의-답")]).await;
    let run = h.asks_under(room, h.minsu, root, "밖에도-보낸-물음").await;
    let both = h.last(room, h.minsu).await;
    h.sets(
        "UPDATE message SET also_in_channel = true WHERE id = $1",
        both.id,
    )
    .await;
    h.drains(run, vec![say("밖에도-보낸-물음의-답")]).await;
    let run = h.asks(room, h.minsu, "부탁").await;
    h.adds(run, room, h.minsu, "접힌-글").await;
    let sent = h.drains(run, vec![call(READ, json!({})), say("네.")]).await;
    assert!(request_turn(&sent[0]).starts_with("부탁\n\n접힌-글\n\n[데이터 — 앞줄."));
    assert_eq!(
        lines(&sent[0]),
        [
            "부른 사람: 첫-글",
            "부른 사람: 밖에도-보낸-물음",
            "너: 밖에도-보낸-물음의-답",
        ]
    );
    assert_eq!(
        fenced(given(&sent, 1)),
        [
            "민수: 첫-글",
            "민수: 스레드의-물음",
            "너: 스레드의-답",
            "민수: 밖에도-보낸-물음",
            "너: 밖에도-보낸-물음의-답",
        ],
        "the tool reads the whole room, and not the request over again"
    );
}

// --- who may see what ----------------------------------------------------------------------------

/// The helper sees a conversation from where it came in, and the one message it was called with: not in the lines, and not
/// through the tool.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn nothing_from_before_the_helper_came_in() {
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    h.says(room, h.jiu, "들어온-뒤").await;
    let answers = vec![call(READ, json!({})), say("네.")];
    let sent = h.turn(room, h.minsu, "@oort 정리해 줘", answers).await;
    assert_eq!(lines(&sent[0]), [THE_CALL]);
    assert_eq!(
        fenced(given(&sent, 1)),
        ["민수: @oort 이 대화에 와 줘", "지우: 들어온-뒤"]
    );
    never_said(&sent, &["들어오기-전"]);
}

/// What the person's own floor hides from them (ADR-0177 D17) is hidden from the helper they ask. The other person put
/// nothing away.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn nothing_the_person_put_away() {
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    h.says(room, h.minsu, "치운-내-말").await;
    let put_away = h.says(room, h.jiu, "치운-지우의-말").await;
    sqlx::query(
        "UPDATE membership SET history_from_seq = $3 WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(room)
    .bind(h.minsu)
    .bind(put_away.seq + 1)
    .execute(&h.su)
    .await
    .expect("a floor");
    h.says(room, h.minsu, "남은-내-말").await;
    h.says(room, h.jiu, "남은-지우의-말").await;
    let answers = || vec![call(READ, json!({})), say("네.")];
    let sent = h.turn(room, h.minsu, "@oort 정리해 줘", answers()).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 남은-내-말"]);
    assert_eq!(
        fenced(given(&sent, 1)),
        ["민수: 남은-내-말", "지우: 남은-지우의-말"]
    );
    never_said(&sent, &["치운-", "이 대화에 와 줘"]);
    let sent = h.turn(room, h.jiu, "@oort 정리해 줘", answers()).await;
    assert!(given(&sent, 1).contains("민수: 치운-내-말"));
}

// --- as it stands now ----------------------------------------------------------------------------

/// Before the first call: a deleted message is not there, an edited one reads as it reads now, and an answer goes with the
/// message it answered — it may say again what was taken back.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_deleted_message_is_gone_and_an_edited_one_reads_as_it_is() {
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    let mine = h.says(room, h.minsu, "지운-내-말").await;
    let edited = h.says(room, h.minsu, "고치기-전").await;
    let theirs = h.says(room, h.jiu, "지운-지우의-말").await;
    for with_a_picture in [mine, theirs] {
        h.hangs(room, with_a_picture, "image/png").await;
    }
    h.turn(
        room,
        h.minsu,
        "@oort 지운-물음",
        vec![say("지운-물음의-답")],
    )
    .await;
    let question = h.last(room, h.minsu).await;
    h.says(room, h.jiu, "남은-지우의-말").await;
    h.deletes(mine, h.minsu).await;
    h.deletes(theirs, h.jiu).await;
    h.deletes(question, h.minsu).await;
    h.edits(edited, h.minsu, "고친-뒤").await;
    let answers = vec![call(READ, json!({})), say("네.")];
    let sent = h.turn(room, h.minsu, "@oort 정리해 줘", answers).await;
    assert_eq!(lines(&sent[0]), [THE_CALL, "부른 사람: 고친-뒤"]);
    assert_eq!(
        fenced(given(&sent, 1)),
        [
            "민수: @oort 이 대화에 와 줘",
            "민수: 고친-뒤",
            "너: 지운-물음의-답",
            "지우: 남은-지우의-말",
        ],
        "the tool shows what stands in the room"
    );
    never_said(
        &sent,
        &[
            "지운-내-말",
            "지운-지우의-말",
            "고치기-전",
            "@oort 지운-물음",
        ],
    );
}

/// Inside a turn it looks again before every call: at the lines, and at what its own tool gave. A reading loses lines and
/// shows them as they were edited; it never gains one.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_is_deleted_while_the_model_thinks_is_in_no_later_call() {
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    let mine = h.says(room, h.minsu, "내가-지울-말").await;
    let theirs = h.says(room, h.jiu, "지우가-지울-말").await;
    let edited = h.says(room, h.jiu, "고치기-전").await;
    let (one, two) = (h.clone(), h.clone());
    let takes_back = async move { one.deletes(mine, one.minsu).await };
    let changes = async move {
        two.deletes(theirs, two.jiu).await;
        two.edits(edited, two.jiu, "고친-뒤").await;
        two.says(room, two.jiu, "그-뒤에-한-말").await;
    };
    let answers = vec![
        after(takes_back, Ok(call_of(READ, json!({})))),
        after(changes, Ok(call_of("list_plugins", json!({})))),
        say("네."),
    ];
    let sent = h.turn(room, h.minsu, "@oort 정리해 줘", answers).await;
    assert_eq!(sent.len(), 3);
    assert_eq!(lines(&sent[0]), [THE_CALL, "부른 사람: 내가-지울-말"]);
    never_said(&sent[1..], &["내가-지울-말"]);
    let reading = |request: &ChatRequest| fenced(&request.messages[3].content);
    assert_eq!(
        reading(&sent[1]),
        [
            "민수: @oort 이 대화에 와 줘",
            "지우: 지우가-지울-말",
            "지우: 고치기-전",
        ]
    );
    assert_eq!(
        reading(&sent[2]),
        ["민수: @oort 이 대화에 와 줘", "지우: 고친-뒤"]
    );
    never_said(
        &sent[2..],
        &["지우가-지울-말", "고치기-전", "그-뒤에-한-말"],
    );
}

/// Told to come back later (ADR-0245 CQ16-2), it waits and does not say again what was taken back meanwhile.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_is_deleted_while_the_company_makes_it_wait_is_not_sent_again() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let mine = h.says(room, h.minsu, "내가-지울-말").await;
    h.says(room, h.minsu, "남은-말").await;
    let one = h.clone();
    let takes_back = async move { one.deletes(mine, one.minsu).await };
    let answers = vec![after(takes_back, Err(come_back_later())), say("네.")];
    let sent = h.turn(room, h.minsu, "정리해 줘", answers).await;
    assert_eq!(sent.len(), 2, "asked, and asked again");
    assert_eq!(
        lines(&sent[0]),
        ["부른 사람: 내가-지울-말", "부른 사람: 남은-말"]
    );
    assert_eq!(lines(&sent[1]), ["부른 사람: 남은-말"]);
    never_said(&sent[1..], &["내가-지울-말"]);
}

/// An answer may say again whatever its turn was asked with: a message added to the call, a line before it, what the call said
/// before it was edited. Once one of them is taken back the answer does not go out either (CV2-5). An answer from before
/// it was said stays, and so does one from after it was gone.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_goes_with_whatever_it_may_say_again() {
    let h = House::build().await;
    let (minsu, jiu, hana) = (h.minsu, h.jiu, h.hana);

    let room = h.one_to_one(minsu).await;
    let run = h.asks(room, minsu, "이것 좀 외워 둬").await;
    let added = h.adds(run, room, minsu, "번호는 4821이야").await;
    let sent = h.drains(run, vec![say("네, 4821 외워 뒀어요.")]).await;
    assert!(request_turn(&sent[0]).starts_with("이것 좀 외워 둬\n\n번호는 4821이야"));
    h.deletes(added, minsu).await;
    let sent = h.turn(room, minsu, "할 일은?", vec![say("없어요.")]).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 이것 좀 외워 둬"], "added");
    let sent = h.turn(room, minsu, "내일은?", vec![say("없어요.")]).await;
    assert_eq!(
        lines(&sent[0]),
        [
            "부른 사람: 이것 좀 외워 둬",
            "부른 사람: 할 일은?",
            "너: 없어요.",
        ],
        "it was gone before this was asked"
    );

    let room = h.one_to_one(jiu).await;
    h.turn(room, jiu, "이름 지어 줘", vec![say("로켓이요.")])
        .await;
    let before = h.says(room, jiu, "번호는 4821이야").await;
    let answer = "4821이라고 하셨어요.";
    h.turn(room, jiu, "뭐라고 했지?", vec![say(answer)]).await;
    h.deletes(before, jiu).await;
    let sent = h.turn(room, jiu, "할 일은?", vec![say("없어요.")]).await;
    assert_eq!(
        lines(&sent[0]),
        [
            "부른 사람: 이름 지어 줘",
            "너: 로켓이요.",
            "부른 사람: 뭐라고 했지?",
        ],
        "a line before it"
    );

    // the oldest line a turn can have, 500 messages back: the next one does not look that far
    let room = h.one_to_one(hana).await;
    let before = h.says(room, hana, "번호는 4821이야").await;
    h.skips(room, 499).await;
    let sent = h.turn(room, hana, "뭐라고 했지?", vec![say(answer)]).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 번호는 4821이야"]);
    h.deletes(before, hana).await;
    let sent = h.turn(room, hana, "할 일은?", vec![say("없어요.")]).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 뭐라고 했지?"], "far back");

    let room = h.conversation(&[minsu, jiu], "들어오기-전").await;
    let answers = vec![say("「번호 4821」 어때요?")];
    h.turn(room, minsu, "@oort 「번호는 4821」을 다듬어 줘", answers)
        .await;
    let call = h.last(room, minsu).await;
    h.edits(call, minsu, "@oort 안내 문구를 다듬어 줘").await;
    let sent = h.turn(room, minsu, "할 일은?", vec![say("없어요.")]).await;
    assert_eq!(
        lines(&sent[0]),
        [THE_CALL, "부른 사람: @oort 안내 문구를 다듬어 줘"],
        "edited"
    );
}

/// The request is read anew as well (CV4-1): a message added to the call that was deleted while the model thought, or while the
/// company made it wait, is in no later call, and one that was edited reads as it reads now.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_is_taken_back_from_the_request_is_not_asked_again() {
    let h = House::build().await;
    let (minsu, jiu) = (h.minsu, h.jiu);
    let tool = || Ok(call_of("list_plugins", json!({})));
    for (who, then) in [(minsu, tool()), (jiu, Err(come_back_later()))] {
        let room = h.one_to_one(who).await;
        let run = h.asks(room, who, "정리해 줘").await;
        let gone = h.adds(run, room, who, "번호는 4821이야").await;
        let edited = h.adds(run, room, who, "고치기-전").await;
        let one = h.clone();
        let changes = async move {
            one.deletes(gone, who).await;
            one.edits(edited, who, "고친-뒤").await;
        };
        let sent = h.drains(run, vec![after(changes, then), say("네.")]).await;
        assert_eq!(sent.len(), 2);
        assert_eq!(
            request_turn(&sent[0]),
            "정리해 줘\n\n번호는 4821이야\n\n고치기-전"
        );
        assert_eq!(request_turn(&sent[1]), "정리해 줘\n\n고친-뒤");
        assert_eq!(h.helper_said(room).await, ["네."]);
    }
}

/// When the message that called it is deleted, or the person stops it, while the model thinks, nothing more is asked and nothing
/// is said. What the first call cost is on the ledger all the same.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_request_that_is_taken_back_is_not_asked_again() {
    let h = House::build().await;
    for (who, stopped) in [(h.minsu, false), (h.jiu, true)] {
        let room = h.one_to_one(who).await;
        let run = h.asks(room, who, "지울-부탁").await;
        h.adds(run, room, who, "덧붙인-말").await;
        let call: Uuid =
            sqlx::query_scalar("SELECT trigger_message_id FROM agent_run WHERE id = $1")
                .bind(run)
                .fetch_one(&h.su)
                .await
                .unwrap();
        let one = h.clone();
        let takes_back = async move {
            match stopped {
                true => one.stops(run).await,
                false => one.deletes(Sent { id: call, seq: 0 }, who).await,
            }
        };
        let answers = vec![
            after(takes_back, Ok(call_of("list_plugins", json!({})))),
            say("답"),
        ];
        let sent = h.drains(run, answers).await;
        assert_eq!(sent.len(), 1, "stopped: {stopped}");
        assert_eq!(h.helper_said(room).await, [""; 0]);
        let (status, error) = h.run(run).await;
        match stopped {
            true => assert_eq!(status, "cancelled"),
            false => assert_eq!(
                (status.as_str(), &error["code"]),
                ("failed", &json!("message_deleted"))
            ),
        }
        let spent: Vec<i32> =
            sqlx::query_scalar("SELECT prompt_tokens FROM usage_ledger WHERE run_id = $1")
                .bind(run)
                .fetch_all(&h.su)
                .await
                .unwrap();
        assert_eq!(spent, [100], "stopped: {stopped}");
    }
}

// --- which answers are clean ---------------------------------------------------------------------

/// An answer of a turn that called a read tool — this one's own included — and the report of a long work are one line that says
/// so. They do not make the turn that comes after them a read.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_that_read_the_workspace_is_one_line() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let reads = vec![call("list_plugins", json!({})), say("읽고-쓴-답")];
    h.turn(room, h.minsu, "물음-1", reads).await;
    let reads = vec![call(READ, json!({})), say("대화를-읽고-쓴-답")];
    h.turn(room, h.minsu, "물음-2", reads).await;
    let long = json!({"plan": ["정리하기"], "note": "메모"});
    let long = vec![call("task_continue", long), say("긴-작업의-답")];
    h.turn(room, h.minsu, "물음-3", long).await;
    h.turn(room, h.minsu, "물음-4", vec![say("깨끗한-답")])
        .await;
    let sent = h.turn(room, h.minsu, "내일은?", vec![say("네.")]).await;
    assert_eq!(
        lines(&sent[0]),
        [
            "부른 사람: 물음-1",
            WITHHELD,
            "부른 사람: 물음-2",
            WITHHELD,
            "부른 사람: 물음-3",
            WITHHELD,
            "부른 사람: 물음-4",
            "너: 깨끗한-답",
        ]
    );
    never_said(&sent, &["쓴-답", "긴-작업의-답", "메모"]);
    assert!(searches_the_web(&sent[0]) && may_propose(&sent[0], SENSITIVE));
}

/// Clean is what every row of the run says is clean. No row, a row that does not say, or one row of several that read
/// something, and the answer is one line.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_is_clean_when_every_row_says_so() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let row = |more: Value| {
        let mut row = json!({"schema": "momo.team_ai_turn.v1", "tools": []});
        row.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        row
    };
    let handed =
        |results: Value| row(json!({"hermes": {"offered": ["image"], "results": results}}));
    let cases = [
        ("no row", vec![], false),
        (
            "it does not say",
            vec![json!({"outcome": "answered"})],
            false,
        ),
        ("not a list", vec![row(json!({"tools": "none"}))], false),
        (
            "a tool",
            vec![row(json!({"tools": ["read_channel"]}))],
            false,
        ),
        ("a step", vec![row(json!({"task_step": 2}))], false),
        ("handed on", vec![handed(json!(["accepted"]))], false),
        (
            "one of two",
            vec![row(json!({})), row(json!({"tools": ["list_members"]}))],
            false,
        ),
        ("nothing", vec![row(json!({}))], true),
        ("nothing, twice", vec![row(json!({})), row(json!({}))], true),
        ("the web", vec![row(json!({"web_searches": 2}))], true),
        ("could have been handed on", vec![handed(json!([]))], true),
    ];
    for (n, (what, rows, clean)) in cases.into_iter().enumerate() {
        let answer = format!("답-{n:02}");
        h.answered(room, "물음", &answer, &rows).await;
        let asked = h.says(room, h.minsu, "내일은?").await;
        let place = h.place(room, h.minsu, asked);
        let view = look(&h.wp, &place, &[]).await.expect("a look");
        let turn = view.expect("two at most").lines.under("내일은?");
        let shown = fenced(&turn);
        let expected = match clean {
            true => format!("너: {answer}"),
            false => WITHHELD.to_string(),
        };
        assert_eq!(shown.last(), Some(&expected), "{what}");
        assert_eq!(turn.contains(&answer), clean, "{what}");
    }
}

// --- where it is so, and where nothing changes ---------------------------------------------------

/// The request alone, no tool, and not a word of either in the prompt.
fn as_ever(request: &ChatRequest, text: &str) {
    assert_eq!(request_turn(request), text);
    assert!(!has_tool(request, READ));
    for word in ["앞줄", READ, "제 말로 부탁한"] {
        assert!(!request.messages[0].content.contains(word), "{word}");
    }
}

/// A channel, a thread and three people: as ever. Two of the three again, and it knows the conversation again — also when that
/// changes while the model thinks, or while the company makes it wait.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn outside_the_range_not_a_letter_changes() {
    let h = House::build().await;
    let (minsu, jiu, hana) = (h.minsu, h.jiu, h.hana);
    let ask = "@oort 내일은?";
    let channel = [minsu, jiu, h.helper];
    let channel = h.room("public", Some("일반"), None, &channel).await;
    h.turn(channel, minsu, "@oort 오늘은?", vec![say("맑아요.")])
        .await;
    as_ever(&h.turn(channel, minsu, ask, vec![say("네.")]).await[0], ask);
    let invite = "@oort 초대 링크 만들어 줘";
    let sent = h.turn(channel, minsu, invite, vec![now(invites())]).await;
    as_ever(&sent[0], invite);
    assert_eq!(
        (sent.len(), h.cards(channel).await),
        (1, 1),
        "a card, at once"
    );

    let two = h.one_to_one(minsu).await;
    h.turn(two, minsu, "오늘은?", vec![say("맑아요.")]).await;
    let root = h.last(two, minsu).await;
    let run = h.asks_under(two, minsu, root, ask).await;
    as_ever(&h.drains(run, vec![say("네.")]).await[0], ask);

    let room = h.conversation(&[minsu, jiu, hana], "들어오기-전").await;
    h.turn(room, minsu, "@oort 오늘은?", vec![say("맑아요.")])
        .await;
    as_ever(&h.turn(room, minsu, ask, vec![say("네.")]).await[0], ask);
    h.sets("UPDATE member SET status = 'suspended' WHERE id = $1", hana)
        .await;
    let sent = h.turn(room, minsu, ask, vec![say("네.")]).await;
    assert!(
        lines(&sent[0]).len() == 5 && has_tool(&sent[0], READ),
        "one is put to rest"
    );
    h.sets("UPDATE member SET status = 'active' WHERE id = $1", hana)
        .await;
    as_ever(&h.turn(room, minsu, ask, vec![say("네.")]).await[0], ask);
    h.leaves(room, hana).await;

    let one = h.clone();
    let comes_back = async move { one.sits(room, one.hana).await };
    let answers = vec![after(comes_back, Ok(call_of(READ, json!({})))), say("네.")];
    let sent = h.turn(room, minsu, ask, answers).await;
    assert!(
        has_tool(&sent[0], READ) && !lines(&sent[0]).is_empty(),
        "one has left"
    );
    as_ever(&sent[1], ask);
    assert!(given(&sent, 1).contains("not_found"), "{}", given(&sent, 1));

    h.leaves(room, hana).await;
    let one = h.clone();
    let comes_back = async move { one.sits(room, one.hana).await };
    let answers = vec![after(comes_back, Err(come_back_later())), say("네.")];
    let sent = h.turn(room, minsu, ask, answers).await;
    assert!(has_tool(&sent[0], READ) && !lines(&sent[0]).is_empty());
    as_ever(&sent[1], ask);
}

/// Called where it is not on offer, the tool is what any name the model makes up is.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn where_it_is_not_offered_the_tool_does_not_exist() {
    let h = House::build().await;
    let channel = [h.minsu, h.jiu, h.helper];
    let channel = h.room("public", Some("일반"), None, &channel).await;
    let mut ends = Vec::new();
    for tool in [READ, "no_such_tool"] {
        let run = h.asks(channel, h.minsu, "@oort 정리해 줘").await;
        let sent = h.drains(run, vec![call(tool, json!({}))]).await;
        assert_eq!(sent.len(), 1, "{tool}: it is not asked again");
        ends.push(h.run(run).await);
    }
    assert_eq!(ends[0], ends[1]);
    assert_eq!(ends[0].0, "failed");
}

/// The room is the one the helper was asked in, whatever the model asks for; what it reads there is a read. No system line,
/// no card, no tool line, and of an attachment only that it is there.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_tool_reads_this_room_and_no_other() {
    let elsewhere = House::build().await;
    let there = elsewhere.one_to_one(elsewhere.minsu).await;
    elsewhere
        .says(there, elsewhere.minsu, "다른-공간의-말")
        .await;
    let h = House::build().await;
    let private = [h.minsu, h.helper];
    let private = h.room("private", Some("비밀"), None, &private).await;
    h.says(private, h.minsu, "비밀-방의-말").await;
    let alone = h.one_to_one(h.minsu).await;
    h.says(alone, h.minsu, "일대일의-말").await;

    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    for kind in [
        MessageType::System,
        MessageType::ApprovalRequest,
        MessageType::ToolCall,
        MessageType::ToolResult,
        MessageType::Artifact,
    ] {
        let mut line = NewMessage::text(room, h.helper, "글이-아닌-줄");
        line.message_type = kind;
        h.sends(line).await;
    }
    let shown = h
        .says(
            room,
            h.jiu,
            "이것 봐 ``` https://oort.example/join?code=Zq7Ab3xK9",
        )
        .await;
    for mime in ["image/png", "image/jpeg", "application/pdf"] {
        h.hangs(room, shown, mime).await;
    }
    let mut silent = NewMessage::text(room, h.jiu, "");
    silent.body = None;
    let silent = h.sends(silent).await;
    h.hangs(room, silent, "image/png").await;

    let answers = vec![
        call(READ, json!({"channel": "#비밀"})),
        call(READ, json!({"limit": 1})),
        call(READ, json!({})),
        say("정리했어요."),
    ];
    let sent = h.turn(room, h.minsu, "@oort 정리해 줘", answers).await;
    assert_eq!(sent.len(), 4);
    assert!(given(&sent, 1).contains("invalid_arguments"));
    assert_eq!(fenced(given(&sent, 2)), ["지우: (사진 1장)"]);
    let all = fenced(given(&sent, 3));
    assert_eq!(all.len(), 3);
    assert_eq!(all[0], "민수: @oort 이 대화에 와 줘");
    assert!(all[1].starts_with("지우: 이것 봐 ''' "), "{all:?}");
    assert!(all[1].ends_with("(사진 2장 · 파일 1개)"), "{all:?}");
    never_said(
        &sent,
        &[
            "다른-공간의-말",
            "비밀-방의-말",
            "일대일의-말",
            "들어오기-전",
        ],
    );
    never_said(&sent, &["글이-아닌-줄", "기밀-이름", "Zq7Ab3xK9"]);

    assert!(searches_the_web(&sent[0]) && may_propose(&sent[0], SENSITIVE));
    for later in &sent[1..] {
        assert!(!searches_the_web(later) && !may_propose(later, SENSITIVE));
        assert!(may_propose(later, ORDINARY) && has_tool(later, READ));
    }
}

/// Twelve lines, 3,000 letters, 600 a line, thirty days; the tool thirty lines and 6,000 letters. The oldest go first. Neither
/// looks further back than 500 messages.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_bounds_hold() {
    let letters = |turn: &str| {
        let (_, rest) = turn.split_once("```text\n").expect("a fence");
        rest.split_once("\n```").expect("its end").0.chars().count()
    };
    let h = House::build().await;
    let short = h.one_to_one(h.minsu).await;
    for n in 1..=40 {
        h.says(short, h.minsu, &format!("짧은-{n:02}")).await;
    }
    let answers = || vec![call(READ, json!({})), say("네.")];
    let sent = h.turn(short, h.minsu, "정리해 줘", answers()).await;
    let of = |who: &str, from: i64, upto: i64| -> Vec<String> {
        (from..=upto)
            .map(|n| format!("{who}: 짧은-{n:02}"))
            .collect()
    };
    assert_eq!(lines(&sent[0]), of("부른 사람", 41 - LINES_MAX, 40));
    assert_eq!(fenced(given(&sent, 1)), of("민수", 41 - READ_LINES_MAX, 40));

    let long = h.one_to_one(h.jiu).await;
    for n in 1..=20 {
        h.says(long, h.jiu, &format!("긴-{n:02} {}", "가".repeat(1_000)))
            .await;
    }
    let sent = h.turn(long, h.jiu, "정리해 줘", answers()).await;
    let (turn, tool) = (request_turn(&sent[0]), given(&sent, 1));
    println!(
        "the most of one call: {} letters in the lines, {} in the turn; {} in a reading",
        letters(turn),
        turn.chars().count(),
        letters(tool)
    );
    assert!(letters(turn) <= LINES_CHARS_MAX && letters(turn) > LINES_CHARS_MAX - 700);
    assert!(letters(tool) <= READ_CHARS_MAX && letters(tool) > READ_CHARS_MAX - 700);
    for shown in [lines(&sent[0]), fenced(tool)] {
        let words = |line: &String| line.split_once(": ").unwrap().1.to_string();
        assert!(words(shown.last().unwrap()).starts_with("긴-20 "));
        let longest = shown.iter().map(|line| words(line).chars().count()).max();
        assert_eq!(longest, Some(LINE_CHARS_MAX));
    }

    let old = h.one_to_one(h.hana).await;
    for (text, days) in [("오래된-말", 31), ("아직인-말", 29)] {
        let sent = h.says(old, h.hana, text).await;
        let sql =
            format!("UPDATE message SET created_at = now() - interval '{days} days' WHERE id = $1");
        h.sets(&sql, sent.id).await;
    }
    let sent = h.turn(old, h.hana, "정리해 줘", vec![say("네.")]).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 아직인-말"]);

    let far = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    h.says(far, h.minsu, "너무-먼-말").await;
    h.says(far, h.minsu, "가장-먼-말").await;
    h.skips(far, 499).await;
    let sent = h.turn(far, h.minsu, "정리해 줘", answers()).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 가장-먼-말"]);
    assert_eq!(fenced(given(&sent, 1)), ["민수: 가장-먼-말"]);
}

/// A line is something somebody said (CV4-2): not a system line that goes by the person's name, and not a card, a tool line or
/// a picture that a clean turn left beside its answer.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn only_what_was_said_is_a_line() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let row = json!({"schema": "momo.team_ai_turn.v1", "tools": []});
    let run = h.answered(room, "물음", "답", &[row]).await;
    for kind in [
        MessageType::System,
        MessageType::ApprovalRequest,
        MessageType::ToolCall,
        MessageType::ToolResult,
        MessageType::Artifact,
    ] {
        for (who, run) in [(h.minsu, None), (h.helper, Some(run))] {
            let mut line = NewMessage::text(room, who, "글이-아닌-줄");
            line.message_type = kind;
            line.run_id = run;
            h.sends(line).await;
        }
    }
    let sent = h.turn(room, h.minsu, "내일은?", vec![say("네.")]).await;
    assert_eq!(lines(&sent[0]), ["부른 사람: 물음", "너: 답"]);
    never_said(&sent, &["글이-아닌-줄"]);
}

/// Who is asked about is who the server says: a person who has left, a helper put to rest or taken out, a message somebody
/// else wrote or that is gone, a room that was put away, a room of another workspace — nothing is known, and nothing is
/// readable.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn whoever_is_gone_knows_nothing() {
    let other = House::build().await;
    let h = House::build().await;
    let room = h.conversation(&[h.minsu, h.jiu], "들어오기-전").await;
    h.says(room, h.minsu, "앞의-말").await;
    let asked = h.says(room, h.minsu, "내일은?").await;
    let place = h.place(room, h.minsu, asked);
    let knows = |place: &Place| {
        let (pool, place) = (h.wp.clone(), place.clone());
        async move {
            let view = look(&pool, &place, &[]).await.expect("a look");
            let read = read_conversation(&pool, &place, &json!({})).await;
            let code = if view.is_some() { "ok" } else { "not_found" };
            assert_eq!(read.expect("a reading").0.code(), code, "one door for both");
            view.map(|view| view.lines.count())
        }
    };
    assert_eq!(knows(&place).await, Some(2));

    let channel = [h.minsu, h.helper];
    let channel = h.room("private", Some("둘만"), None, &channel).await;
    h.says(channel, h.minsu, "앞의-말").await;
    let there = h.says(channel, h.minsu, "내일은?").await.id;
    let wrong = [
        (
            "a channel of two",
            Place {
                room: channel,
                message: there,
                ..place.clone()
            },
        ),
        (
            "another person",
            Place {
                requester: h.jiu,
                ..place.clone()
            },
        ),
        (
            "a stranger",
            Place {
                requester: h.hana,
                ..place.clone()
            },
        ),
        (
            "another workspace",
            Place {
                workspace_id: other.ws,
                ..place.clone()
            },
        ),
        (
            "another helper",
            Place {
                helper: other.helper,
                ..place.clone()
            },
        ),
        (
            "a person for the helper",
            Place {
                helper: h.jiu,
                ..place.clone()
            },
        ),
        (
            "another room",
            Place {
                room: other.one_to_one(other.minsu).await,
                ..place.clone()
            },
        ),
    ];
    for (who, place) in wrong {
        assert_eq!(knows(&place).await, None, "{who}");
    }

    const SEAT: &str = "membership SET left_at =";
    let rest = "member SET status = 'suspended'";
    for (what, away, back, id) in [
        (
            "the person left",
            format!("{SEAT} now() WHERE member_id"),
            format!("{SEAT} NULL WHERE member_id"),
            h.minsu,
        ),
        (
            "the helper left",
            format!("{SEAT} now() WHERE member_id"),
            format!("{SEAT} NULL WHERE member_id"),
            h.helper,
        ),
        (
            "the person was put to rest",
            format!("{rest} WHERE id"),
            "member SET status = 'active' WHERE id".into(),
            h.minsu,
        ),
        (
            "the helper was put to rest",
            format!("{rest} WHERE id"),
            "member SET status = 'active' WHERE id".into(),
            h.helper,
        ),
        (
            "the room was put away",
            "channel SET archived_at = now() WHERE id".into(),
            "channel SET archived_at = NULL WHERE id".into(),
            room,
        ),
    ] {
        h.sets(&format!("UPDATE {away} = $1"), id).await;
        assert_eq!(knows(&place).await, None, "{what}");
        h.sets(&format!("UPDATE {back} = $1"), id).await;
        assert_eq!(knows(&place).await, Some(2), "and back: {what}");
    }
    h.deletes(asked, h.minsu).await;
    assert_eq!(knows(&place).await, None, "the message is gone");
}

/// The row says how much went out and never what.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_audit_row_has_numbers_and_no_words() {
    let h = House::build().await;
    let room = h.one_to_one(h.minsu).await;
    let reads = vec![call("list_plugins", json!({})), say("읽고-쓴-답")];
    h.turn(room, h.minsu, "첫-물음", reads).await;
    h.turn(room, h.minsu, "둘째-물음", vec![say("둘째-답")])
        .await;
    let run = h.asks(room, h.minsu, "셋째-물음").await;
    let sent = h
        .drains(run, vec![call(READ, json!({})), say("셋째-답")])
        .await;
    let turn = request_turn(&sent[0]);
    let (_, rest) = turn.split_once("```text\n").unwrap();
    let inside = rest.split_once("\n```").unwrap().0;
    let rows = h.turn_rows(run).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0]["context"],
        json!({"lines": 4, "chars": inside.chars().count(), "withheld": 1})
    );
    assert_eq!(rows[0]["tools"], json!([READ]));
    assert_eq!(rows[0]["reads"]["channels"], json!([room]));
    for word in ["물음", "쓴-답", "둘째-답", "셋째-답"] {
        assert!(!rows[0].to_string().contains(word), "{word}: {}", rows[0]);
    }

    let channel = [h.minsu, h.helper];
    let channel = h.room("public", Some("일반"), None, &channel).await;
    let run = h.asks(channel, h.minsu, "@oort 내일은?").await;
    h.drains(run, vec![say("네.")]).await;
    assert_eq!(h.turn_rows(run).await[0].get("context"), None);
}

// ADR-0148 (2026-12-31). Use the real worker and the same two identity keys as Cometto's persona.
const REPLY: &str = "reply_in_thread";

#[test]
fn reply_in_thread_is_not_available_to_ordinary_agents_even_if_enabled() {
    assert!(!momo_agent::tools::is_executable(REPLY));
    assert!(momo_agent::tools::enabled_tool_definitions(&[REPLY.to_owned()]).is_empty());
}

impl House {
    async fn cometto(&self) {
        sqlx::query(
            "UPDATE workspace SET settings = settings || jsonb_build_object($2::text, $3::text) \
             WHERE id = $1",
        )
        .bind(self.ws)
        .bind(momo_workspace_actions::cometto_persona::SETTINGS_DEFAULT_IDENTITY_KEY)
        .bind(self.helper.to_string())
        .execute(&self.su)
        .await
        .unwrap();
    }

    async fn answer_place(&self, run: Uuid) -> (Option<Uuid>, Option<Uuid>) {
        let rows: Vec<(Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
            "SELECT root_id, reply_to_id FROM message \
             WHERE workspace_id = $1 AND run_id = $2 AND type = 'text'",
        )
        .bind(self.ws)
        .bind(run)
        .fetch_all(&self.su)
        .await
        .unwrap();
        assert_eq!(rows.len(), 1, "exactly one answer");
        rows[0]
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn reply_in_thread_is_one_cometto_run_and_one_unread_reply() {
    let h = House::build().await;
    h.cometto().await;
    let dm = h.one_to_one(h.minsu).await;
    let shared = h.conversation(&[h.minsu, h.jiu], "먼저 한 말").await;
    let app = momo_test_support::momo_app_pool().await;
    let (ws, asker) = (h.ws, h.minsu);
    for room in [dm, shared] {
        let run = h.asks(room, asker, "답글로 달아 줘").await;
        let Sent { id: ask, seq } = h.last(room, asker).await;
        with_tenant_tx(&app, ws, move |conn| {
            Box::pin(momo_messaging::update_read_cursor_in_tx(
                conn, ws, room, asker, seq,
            ))
        })
        .await
        .unwrap()
        .unwrap();
        let sent = h
            .drains(
                run,
                vec![
                    call(REPLY, json!({})),
                    call(REPLY, json!({})),
                    say("답이에요."),
                ],
            )
            .await;
        let tool = sent[0]
            .momo_tools
            .iter()
            .find(|tool| tool.name == REPLY)
            .unwrap();
        assert_eq!(tool.parameters["properties"], json!({}));
        assert_eq!(tool.parameters["additionalProperties"], false);
        assert!(!has_tool(&sent[1], REPLY));
        assert_eq!(h.answer_place(run).await, (Some(ask), Some(ask)));
        // DMs count a reply once on the conversation cursor. They never auto-follow a thread.
        let read = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(momo_messaging::list_read_state_projection(conn, ws, asker))
        })
        .await
        .unwrap();
        let dm_state = read
            .iter()
            .find(|row| row.state.channel_id == room)
            .unwrap();
        assert_eq!(dm_state.state.unread_count, 1);
        assert_eq!(dm_state.followed_unread_reply_count, 0);
        let rollup: (i32, i64) =
            sqlx::query_as("SELECT reply_count, last_reply_seq FROM thread WHERE root_id = $1")
                .bind(ask)
                .fetch_one(&h.su)
                .await
                .unwrap();
        assert_eq!(rollup, (1, dm_state.latest_readable_seq));
        let next = h.asks(room, h.minsu, "다음 질문이에요.").await;
        let next_ask = h.last(room, h.minsu).await.id;
        h.drains(next, vec![say("다음 답이에요.")]).await;
        assert_eq!(h.answer_place(next).await, (None, Some(next_ask)));
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn reply_in_thread_keeps_existing_threads_and_cannot_pick_a_different_message() {
    let h = House::build().await;
    let dm = h.one_to_one(h.minsu).await;
    let ask = "스레드로 답해 줘";
    // A legacy helper that invents the name cannot use it.
    let run = h.asks(dm, h.minsu, ask).await;
    let calls = h.drains(run, vec![call(REPLY, json!({}))]).await;
    assert!(!has_tool(&calls[0], REPLY));
    assert_eq!(h.answer_place(run).await.0, None);

    h.cometto().await;
    let channel = h
        .room("public", Some("일반"), None, &[h.minsu, h.helper])
        .await;
    let run = h.asks(channel, h.minsu, ask).await;
    let trigger = h.last(channel, h.minsu).await.id;
    let calls = h
        .drains(run, vec![call(REPLY, json!({})), say("네.")])
        .await;
    assert!(!has_tool(&calls[0], REPLY));
    assert_eq!(h.answer_place(run).await, (Some(trigger), Some(trigger)));

    let root = h.says(dm, h.minsu, "첫 글").await;
    let run = h.asks_under(dm, h.minsu, root, ask).await;
    let trigger = h.last(dm, h.minsu).await.id;
    let calls = h
        .drains(run, vec![call(REPLY, json!({})), say("네.")])
        .await;
    assert!(!has_tool(&calls[0], REPLY));
    assert_eq!(h.answer_place(run).await, (Some(root.id), Some(trigger)));

    let run = h.asks(dm, h.minsu, ask).await;
    h.drains(
        run,
        vec![call(REPLY, json!({"rootId": root.id})), say("네.")],
    )
    .await;
    assert_eq!(h.answer_place(run).await.0, None);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn reply_in_thread_rechecks_deletion_and_refuses_after_the_first_line() {
    let h = House::build().await;
    h.cometto().await;
    let dm = h.one_to_one(h.minsu).await;
    let run = h.asks(dm, h.minsu, "답글로 달아 줘").await;
    let asked = h.last(dm, h.minsu).await;
    let one = h.clone();
    let remove = async move { one.deletes(asked, one.minsu).await };
    h.drains(
        run,
        vec![
            call(REPLY, json!({})),
            after(remove, Ok(completion("답", 0, vec![]))),
        ],
    )
    .await;
    assert_eq!(h.answer_place(run).await.0, None);

    let run = h.asks(dm, h.minsu, "답글로 달아 줘").await;
    let mut first = NewMessage::text(dm, h.helper, "시작했어요.");
    first.run_id = Some(run);
    h.sends(first).await;
    let calls = h
        .drains(run, vec![call(REPLY, json!({})), say("이어서 답해요.")])
        .await;
    assert!(given(&calls, 1).contains("자리를 바꿀 수 없어"));
    let places: Vec<Option<Uuid>> =
        sqlx::query_scalar("SELECT root_id FROM message WHERE run_id = $1")
            .bind(run)
            .fetch_all(&h.su)
            .await
            .unwrap();
    assert_eq!(places, [None, None]);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn reply_in_thread_keeps_the_waiting_card_with_the_request() {
    let h = House::build().await;
    h.cometto().await;
    let dm = h.one_to_one(h.minsu).await;
    let run = h
        .asks(dm, h.minsu, "초대 링크 만들어서 답글로 달아 줘")
        .await;
    let ask = h.last(dm, h.minsu).await.id;
    h.drains(run, vec![now(both(call_of(REPLY, json!({})), invites()))])
        .await;
    assert_eq!(h.run(run).await.0, "awaiting_approval");
    let root: Option<Uuid> = sqlx::query_scalar(
        "SELECT root_id FROM message WHERE run_id = $1 AND type = 'approval_request'",
    )
    .bind(run)
    .fetch_one(&h.su)
    .await
    .unwrap();
    assert_eq!(root, Some(ask));
    let waiting: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
         AND payload#>>'{data,type}' = 'agent.status' \
         AND payload#>>'{data,payload,run_status}' = 'awaiting_approval' \
         AND (payload#>>'{data,payload,run_id}')::uuid = $2",
    )
    .bind(h.ws)
    .bind(run)
    .fetch_one(&h.su)
    .await
    .unwrap();
    assert_eq!(waiting, 1);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn reply_in_thread_rechecks_the_identity_after_the_model_call() {
    let h = House::build().await;
    h.cometto().await;
    let dm = h.one_to_one(h.minsu).await;
    let run = h.asks(dm, h.minsu, "답글로 달아 줘").await;
    let one = h.clone();
    let retire = async move {
        one.sets("UPDATE workspace SET settings = settings - 'team_ai_default_identity_member_id' WHERE id = $1", one.ws).await;
    };
    let calls = h
        .drains(
            run,
            vec![after(retire, Ok(call_of(REPLY, json!({})))), say("네.")],
        )
        .await;
    assert!(has_tool(&calls[0], REPLY));
    assert_eq!(h.answer_place(run).await.0, None);
}
