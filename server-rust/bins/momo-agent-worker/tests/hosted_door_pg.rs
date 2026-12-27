//! #4820 C2b 2부 — the hosted expression door (ADR-0218 증보 G3.7 (b), G3.8, G4, G6), end to end.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated PG18 with the child programs
//! built next to the test binary (`cargo build -p momo-expressions --bins`):
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:26824/postgres \
//!   cargo test -p momo-agent-worker --test hosted_door_pg -- --ignored --test-threads=1
//! ```
//!
//! This test does not build the children (they are bins of another package; a `--workspace` or a
//! `-p momo-expressions` test build does). Without them the door sees "invalid media" or an
//! operator outage and seven of these tests go red with answers that say nothing of it (`[]`, "no
//! card for this run", #4947): `require_children_4947` fails first and names the command.
//!
//! Real worker iterations (the `momo_worker` role) against a scripted provider that answers the way
//! Hermes' API server does — a `data:image/…;base64,…` picture and one fenced request block in one
//! non-streamed answer — and every result read back as the non-bypass `momo_app` under each of two
//! tenants.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `a_still_photo_turn_becomes_one_generated_candidate_card_and_commits_no_picture` | stream the door turn / commit the raw answer / drop the cleaning / lose the pointer or the ledger row |
//! | `a_motion_photo_turn_keeps_assembler_outputs_in_order_and_a_hole_on_the_card` | re-encode or reorder the outputs / lose the hole's code |
//! | `every_failure_is_one_closed_card_with_the_golden_line` | any code mapped to another / a body that is not the golden line / a card that stays pending |
//! | `an_assembler_that_cannot_run_is_a_retry_and_never_a_card` | map an outage to a card code |
//! | `no_valid_request_block_is_an_ordinary_answer_without_picture_marker_or_block` | commit the raw answer / open the door on a malformed or doubled block |
//! | `a_turn_without_a_photo_never_opens_the_door_and_the_requesters_own_photo_rule_holds` | apply the door to a turn without a photo, or to a photo the rule refuses |
//! | `the_cheap_refusals_come_before_the_model` | judge the ceiling after the model call |
//! | `without_the_operators_strict_attestation_the_door_is_shut_and_the_turn_is_an_ordinary_one` | open the door without the attestation (or raise a card / look for the photo while shut) |
//! | `the_source_pointer_is_recorded_only_when_the_model_was_given_the_photo` | record the pointer for a turn that handed no address |
//! | `the_directive_is_exactly_one_more_message_on_a_photo_turn` | a second block / a block on a turn without a photo |
//! | `a_third_card_that_lands_while_the_model_works_is_refused_by_the_proposal` | drop the proposal transaction's own re-proof of the ceiling of three waiting cards |
//! | `a_run_that_is_not_live_is_refused_before_the_model_is_called` | judge the run's state after the model call (or not at all) |
//! | `a_resume_turn_never_opens_the_door` | drop the `!payload.is_resume()` guard: an approved card's resume turn would open the door again on the same photo |
//! | `an_assembler_that_cannot_run_gets_two_attempts_and_ends_as_one_closed_card` | let the door retry past two attempts / lose the first attempt's tokens / raise a card twice |
//! | `a_provider_deadline_gets_two_attempts_but_an_outage_keeps_its_budget` | cap every retryable failure instead of the deadline / never cap the deadline |
//! | `an_answer_over_the_size_limit_is_one_closed_card_on_a_door_turn_and_the_ordinary_failure_elsewhere` | retry an over-long answer / answer a door turn with the generic failure / change an ordinary turn |
//! | `an_ordinary_answer_with_a_picture_address_commits_a_sentence_in_its_place_and_no_base64` | #4908: commit the raw answer / drop the cut / one sentence for all instead of one for each / break one rule of the cut the door shares |
//! | `an_ordinary_answer_without_a_picture_address_is_committed_byte_for_byte` | #4908: tidy, trim or re-line an answer that has no address / cut a `MEDIA:` line, a request block or a `data:` address that is not an image |
//! | `a_picture_address_inside_a_completion_report_does_not_ride_the_card` | #4908: cut after the report is read (the address rides `props`) |
//! | `a_persons_words_only_make_request_opens_the_door_without_a_photo` | #8136: ask for the photo only / hand the photo's instruction to a words turn / judge the ceiling after the model |
//! | `a_motion_over_the_cap_is_made_smaller_from_the_one_picture_the_model_drew` | ADR-0218 §22 R9–R11: assemble with the plain entry (no ladder, no cut-out) / park the run without the mark |
//! | `two_unanswered_pictures_stop_the_person_who_asked_and_nobody_else` | ADR-0218 §22 R11: count the agent's cards only / count every person's cards for one / skip the count in the gate or in the proposal |
//! | `a_card_past_its_deadline_is_closed_whole_by_the_worker_and_never_over_a_decision` | #8197: leave the deadline to a notifier that is not there / sweep without the grace / settle without the row lock / close without taking the pictures and words back |
//! | `the_drawing_signal_is_what_happened_to_the_last_request` | #8158 (ADR-0240 D1): date the row by when the run ended / write it for a photo that was only talked about / leave a shut door's `drew` standing / let the api's role write |
//! | `an_icon_request_to_hermes_is_one_call_and_one_card_of_four` | #8158 (ADR-0240 D2 ~ D4): post what Hermes wrote / take the asker from anywhere but the run / drop the mark of its own |
//! | `an_icon_request_with_a_shut_door_calls_nothing` | #8158: drop the strict attestation, the write origin, the guest or the 1:1 from `icon_gate_in_tx` / ask while the switch is off |
//! | `an_icon_request_hands_on_only_words_of_the_helpers_shape` | #8158 (ADR-0240 증보 1): drop `clean_request` from `icon_gate_in_tx` / judge it after the call is counted / send the words as written |
//! | `an_icon_request_that_fails_is_one_sentence_and_no_card` | #8158: retry a failure / take two pictures / card fewer than four |
//! | `a_persons_icon_calls_are_counted_over_both_roads_and_never_given_back` | #8158 (D6): count messages / count without the lock / count one road / skip the pictures left |
//! | `what_changed_while_an_icon_turn_was_judged_is_seen_before_hermes_is_called` | #8158 (ADR-0229 R18 · #7790): drop `icon_call_forbidden`, or either half of it |
//! | `what_hermes_drew_is_not_drawn_again_when_the_database_refuses_the_card` | ADR-0245 CQ2-8 (#8097), CQ-A 22, CQ10 24: hand the turn back without `finish_only` / do not look at it before the door |
//! | `an_app_icon_the_database_refuses_is_one_sentence_and_no_second_call` | the same for `hosted_door_say` |
//! | `no_card_is_put_up_where_the_agent_may_no_longer_speak` | ADR-0229 R22 (#6666) · R18 (#7658), ADR-0245 CQ2-8: drop `close_silenced_run_in_tx` from `hosted_door_fail`, or from the proposal |
//! | `the_card_of_the_next_claim_names_the_model_that_drew` | ADR-0245 CQ2-8 · 9: leave the model out of `finish_only` |
//! | `a_picture_whose_workers_die_is_asked_for_twice_at_most` | ADR-0245 CQ2-8 (F31), CQ10 25: drop the check of `DOOR_MAX_ATTEMPTS` where the door opens / count an outage as a drawing |
//! | `a_picture_cut_off_by_two_deployments_is_asked_for_twice_at_most` | ADR-0245 CQ5-5: put the job of every turn that was cut off back in line, whatever it had asked for |
//! | `the_make_marker_opens_nothing_outside_a_persons_live_one_to_one_request` | #8136: drop one condition of `trigger_make_request_in_tx` (the boolean, the live trigger, the human author, the 1:1 DM, the root run) or ask it while the operator's switch is off |

#[path = "../../momo-server/tests/common/expression_children.rs"]
mod expression_children;
#[path = "common/fake_api.rs"]
mod fake_api;
#[path = "common/refusal.rs"]
mod refusal;
use fake_api::{AfterStore, ApiBehavior, FakeApi};
use refusal::{Refusal, Write};

use std::collections::VecDeque;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use momo_agent::drawing::{record_drawing_in_tx, DrawingOutcome, DrawingPurpose};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{
    ChatCompletion, ChatMessage, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint,
    ProviderError,
};
use momo_agent_worker::{AgentWorker, DrainStats, WorkerConfig};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{upsert_agent_pin, PinKind, ProviderConfig, ProviderMode};
use momo_test_support::{
    database_url, ensure_schema_and_roles, role_password, role_pool, superuser_pool,
};
use serde_json::{json, Value};
use sqlx::Row;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;
use uuid::Uuid;

const ENV_URL: &str = "http://hermes.railway.internal:8642/v1";
const ENV_BEARER: &str = "hermes-env-4820-c2b2-j1k2l3";
const ORIGIN: &str = "https://oort.example.com";

/// The six neutral sentences, written out here on purpose: the card's `body` is the server's reading of
/// the client's golden file, and this is an independent copy to hold it against.
const GOLDEN: [(&str, &str); 6] = [
    ("generation_failed", "그림을 만들지 못했어요"),
    (
        "assembly_source_invalid",
        "이 그림에는 움직임을 입힐 수 없어요",
    ),
    (
        "assembly_source_too_large",
        "그림이 너무 커서 움직임을 입힐 수 없어요",
    ),
    ("assembly_output_too_large", "움직이는 그림이 너무 커요"),
    ("assembly_timeout", "움직임을 입히다가 시간이 다 됐어요"),
    (
        "assembly_busy",
        "지금 다른 그림을 처리하고 있어요. 잠시 뒤에 다시 해 주세요",
    ),
];

fn golden_line(code: &str) -> &'static str {
    GOLDEN
        .iter()
        .find(|(c, _)| *c == code)
        .expect("a golden code")
        .1
}

/// #4908 — the sentence that stands where an ordinary turn's picture address was cut out. Written out
/// here on purpose, like the golden lines above: an independent copy to hold the worker's constant
/// against (a change of the sentence has to change this line too).
const PICTURE_REMOVED: &str = "그림은 이 메시지에 실을 수 없어서 뺐어요.";

// --- harness -----------------------------------------------------------------

async fn pool_as(role: &str, password_env: &str, fallback: &str) -> PgPool {
    role_pool(role, &role_password(password_env, fallback)).await
}

fn env_link() -> ProviderConfig {
    ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: ENV_URL.to_string(),
        bearer: ENV_BEARER.to_string(),
        allow_local_loopback: false,
    }
}

/// The claim is global and the link/rows are instance-global: start from empty.
async fn reset_instance(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep residual agent_jobs");
    for table in [
        "agent_provider_pin",
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

#[derive(Clone)]
struct Tenant {
    workspace_id: Uuid,
    human_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
}

async fn seed(su: &PgPool) -> Tenant {
    let t = Tenant {
        workspace_id: Uuid::new_v4(),
        human_id: Uuid::new_v4(),
        agent_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
    };
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(t.workspace_id)
        .bind(t.workspace_id.to_string())
        .execute(su)
        .await
        .expect("workspace");
    for (id, kind, display) in [
        (t.human_id, "human", "멤버 A"),
        (t.agent_id, "agent", "hermes"),
    ] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
        )
        .bind(id)
        .bind(t.workspace_id)
        .bind(kind)
        .bind(display)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, 'member')",
        )
        .bind(t.workspace_id)
        .bind(id)
        .execute(su)
        .await
        .expect("workspace_membership");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, 4, 50)",
    )
    .bind(t.agent_id)
    .bind(t.workspace_id)
    .bind(t.human_id)
    .execute(su)
    .await
    .expect("agent");
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(t.channel_id)
        .bind(t.workspace_id)
        .bind(format!(
            "c4820b-{}",
            &t.channel_id.simple().to_string()[..8]
        ))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(t.channel_id)
        .bind(t.workspace_id)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in [t.human_id, t.agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(t.workspace_id)
        .bind(t.channel_id)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    t
}

/// Pin `agent` to the operator's env link — the co-hosted Hermes.
async fn pin_env(su: &PgPool, t: &Tenant) {
    let (ws, by, agent) = (t.workspace_id, t.human_id, t.agent_id);
    with_provider_link_admin_tx(su, ws, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(conn, ws, agent, PinKind::OperatorEnv, None, None, by).await?;
            Ok(())
        })
    })
    .await
    .expect("pin env");
}

/// What the test stages as the trigger's picture.
#[derive(Clone, Copy)]
struct Photo {
    size_bytes: i64,
}

const PHOTO: Photo = Photo { size_bytes: 4096 };

/// A mention turn exactly as the send route freezes it, written by the human requester with `body`.
/// With `photo` a complete PNG row is bound to that very message. Returns `(run id, trigger message id,
/// attachment id)`.
async fn enqueue_mention(
    su: &PgPool,
    pool: &PgPool,
    t: &Tenant,
    body: &str,
    photo: Option<Photo>,
) -> (Uuid, Uuid, Option<Uuid>) {
    let (workspace_id, channel_id, human, agent) =
        (t.workspace_id, t.channel_id, t.human_id, t.agent_id);
    let body = body.to_string();
    let (run, message) = with_tenant_tx(pool, workspace_id, move |conn| {
        let body = body.clone();
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, human, body.clone()),
            )
            .await?;
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention",
                                  "prompt": body, "depth": 0}),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": created.id,
                    "workspace_id": workspace_id,
                    "channel_id": channel_id,
                    "agent_member_id": agent,
                    "author_member_id": human,
                    "trigger_message_id": sent.message.id,
                    "trigger_message_seq": sent.message.seq,
                    "model": "hermes-agent",
                    "model_source": "agent",
                    "prompt": body,
                    "recent_messages": [{
                        "message_id": sent.message.id, "channel_id": channel_id,
                        "seq": sent.message.seq, "author_member_id": human,
                        "author_kind": "human", "author_display": "멤버 A",
                        "type": "text", "body": body,
                    }],
                    "max_output_tokens": 256,
                    "depth": 0,
                    "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok((created.id, sent.message.id))
        })
    })
    .await
    .expect("enqueue mention");
    let attachment = if let Some(photo) = photo {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO attachment (id, workspace_id, channel_id, uploader_member_id, message_id, \
             drive_file_id, name, mime, size_bytes, status) \
             VALUES ($1, $2, $3, $4, $5, $6, 'photo', 'image/png', $7, 'complete')",
        )
        .bind(id)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(human)
        .bind(message)
        .bind(format!("drive-file-{id}"))
        .bind(photo.size_bytes)
        .execute(su)
        .await
        .expect("photo attachment");
        Some(id)
    } else {
        None
    };
    (run, message, attachment)
}

/// Answers every call with the staged text, and remembers how it was called: `plain` is the
/// non-streaming `complete`, `streaming` the `complete_streaming` an ordinary turn uses.
struct Scripted {
    answer: Mutex<String>,
    plain: AtomicUsize,
    streaming: AtomicUsize,
    seen: Mutex<Vec<Vec<ChatMessage>>>,
    /// Errors the next calls return (one per call, in order) before the staged answer comes back.
    failures: Mutex<VecDeque<ProviderError>>,
    /// A one-shot stop inside the next non-streaming call: the model is "working" until released.
    hold: Mutex<Option<Arc<Hold>>>,
}

/// The two ends of a stop inside a model call: the call says it is in, the test lets it go.
#[derive(Default)]
struct Hold {
    entered: Notify,
    release: Notify,
}

impl Scripted {
    fn new() -> Arc<Scripted> {
        Arc::new(Scripted {
            answer: Mutex::new("알겠어요".to_string()),
            plain: AtomicUsize::new(0),
            streaming: AtomicUsize::new(0),
            seen: Mutex::new(Vec::new()),
            failures: Mutex::new(VecDeque::new()),
            hold: Mutex::new(None),
        })
    }

    fn say(&self, answer: impl Into<String>) {
        *self.answer.lock().unwrap() = answer.into();
    }

    /// The next `errors.len()` calls fail with these, in order; the call after them answers as staged.
    fn fail_next(&self, errors: Vec<ProviderError>) {
        *self.failures.lock().unwrap() = errors.into();
    }

    /// The next non-streaming call stops inside the model until `hold.release` is notified.
    fn hold_next_call(&self, hold: &Arc<Hold>) {
        *self.hold.lock().unwrap() = Some(hold.clone());
    }

    async fn hold_if_asked(&self) {
        let hold = self.hold.lock().unwrap().take();
        if let Some(hold) = hold {
            hold.entered.notify_one();
            hold.release.notified().await;
        }
    }

    fn reply(&self, request: &ChatRequest) -> Result<ChatCompletion, ProviderError> {
        self.seen.lock().unwrap().push(request.messages.clone());
        if let Some(error) = self.failures.lock().unwrap().pop_front() {
            return Err(error);
        }
        Ok(ChatCompletion {
            text: self.answer.lock().unwrap().clone(),
            usage: Some(ChatUsage {
                prompt_tokens: 120,
                completion_tokens: 40,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            tool_calls: Vec::new(),
            web_search_requests: 0,
        })
    }

    fn calls(&self) -> (usize, usize) {
        (
            self.plain.load(Ordering::SeqCst),
            self.streaming.load(Ordering::SeqCst),
        )
    }

    fn requests(&self) -> Vec<Vec<ChatMessage>> {
        self.seen.lock().unwrap().clone()
    }
}

#[async_trait]
impl ChatProvider for Scripted {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.plain.fetch_add(1, Ordering::SeqCst);
        self.hold_if_asked().await;
        self.reply(request)
    }

    async fn complete_streaming(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        _sink: &dyn momo_agent_worker::provider::DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.streaming.fetch_add(1, Ordering::SeqCst);
        self.reply(request)
    }
}

#[derive(Clone, Default)]
struct Opts {
    /// The photo address origin (`None`: no address is ever minted).
    origin: Option<&'static str>,
    /// The operator's strict-media attestation.
    strict: bool,
    /// The api's private origin, whose live table is authoritative (#6117).
    api_origin: Option<String>,
    /// An assembler program standing in for the real one.
    assembler: Option<PathBuf>,
    /// App icon candidates are made here (ADR-0240 D3).
    icons: bool,
    /// How many turns run side by side; what is not set is one.
    seats: usize,
}

/// The child programs the door runs must sit beside this test's target directory, found the way
/// `momo_expressions` finds them: the `OORT_EXPRESSION_DECODER` / `OORT_EXPRESSION_ASSEMBLER`
/// override, else next to the test executable (one level above a `deps` directory).
/// `momo-expression-decoder` re-encodes every picture the door takes and
/// `momo-expression-assembler` builds the motion turns; both belong to `momo-expressions`, so
/// building this test builds neither (header above, #4947). Fail here, first, and name the
/// command: left to the door a missing child is "invalid media" or an operator outage, which
/// these tests report as `[]` or "no card for this run". The assembler is not needed (and not
/// asked for) when the test stands a program of its own in for it. An explicit override is
/// trusted.
fn require_children_4947(real_assembler: bool) {
    let mut wanted = Vec::new();
    if std::env::var_os("OORT_EXPRESSION_DECODER").is_none() {
        wanted.push("momo-expression-decoder");
    }
    if real_assembler && std::env::var_os("OORT_EXPRESSION_ASSEMBLER").is_none() {
        wanted.push("momo-expression-assembler");
    }
    let missing: Vec<_> = wanted
        .into_iter()
        .filter_map(|name| expression_children::ready(name).err())
        .collect();
    assert!(
        missing.is_empty(),
        "build the child programs first: cargo build -p momo-expressions --bins (missing {missing:?}); \
         without them the door sees invalid media or an outage and the turn fails without saying so"
    );
}

async fn worker(provider: &Arc<Scripted>, opts: &Opts) -> AgentWorker {
    require_children_4947(opts.assembler.is_none());
    let mut config = WorkerConfig::for_target(database_url());
    config.claim_batch_size = 10;
    config.turn_seats = opts.seats.max(1);
    config.provider_link_master_key = Some("conformance-4820-b2-master".to_string());
    config.provider = env_link();
    config = config
        .with_hosted_media_strict(opts.strict)
        .with_app_icons(opts.icons);
    if let Some(origin) = opts.origin {
        config = config.with_self_media_origin(origin);
    }
    if let Some(origin) = opts.api_origin.as_deref() {
        config = config.with_api_internal_origin(origin);
    }
    if let Some(program) = &opts.assembler {
        config = config.with_assembler_program(program.clone());
    }
    AgentWorker::new(
        pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await,
        provider.clone() as Arc<dyn ChatProvider>,
        config,
    )
}

/// A private-api stand-in that speaks the exact shared status contract and counts reads. The server
/// crate separately pins its real route to the same type; this suite owns the worker-to-storage half.
async fn rendition_table_api(
    table: momo_expressions::media::RenditionTable,
) -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    let body = serde_json::to_vec(&momo_expressions::media::RenditionTableStatus {
        expression_rendition_table: table,
    })
    .unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut request = [0u8; 2048];
            let read = socket.read(&mut request).await.unwrap_or(0);
            if request[..read].starts_with(
                format!(
                    "GET {} HTTP/1.1\r\n",
                    momo_expressions::media::RENDITION_TABLE_STATUS_PATH
                )
                .as_bytes(),
            ) {
                counter.fetch_add(1, Ordering::SeqCst);
            }
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\ncache-control: no-store\r\nconnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
            socket.shutdown().await.unwrap();
        }
    });
    (origin, hits)
}

async fn drain(worker: &AgentWorker) -> DrainStats {
    let mut total = DrainStats::default();
    for _ in 0..8 {
        let stats = worker.drain_once().await.expect("drain");
        total.claimed += stats.claimed;
        total.answered += stats.answered;
        total.requeued += stats.requeued;
        total.skipped += stats.skipped;
        total.failed += stats.failed;
        if stats.claimed == 0 {
            break;
        }
    }
    total
}

// --- pictures and answers ------------------------------------------------------

fn picture(width: u32, height: u32) -> Vec<u8> {
    let image = image::RgbaImage::from_fn(width, height, |x, y| {
        if x < width / 2 {
            image::Rgba([220, 30, 30, 255])
        } else if y < height / 2 {
            image::Rgba([30, 30, 220, 255])
        } else {
            image::Rgba([30, 180, 60, 255])
        }
    });
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

/// 256 px of 16-level noise: at 240 `pulse` and `bounce` fit under their caps, `sparkle` is built under
/// 1 MiB but breaks the 256 KiB cap of the small rendition → `assembly_output_too_large`.
fn noise() -> Vec<u8> {
    let mut state = 0x9E37_79B9u32 ^ 1;
    let image = image::RgbaImage::from_fn(256, 256, |_, _| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let b = state.to_le_bytes();
        let level = |v: u8| ((u32::from(v) % 16) * 15) as u8;
        image::Rgba([level(b[0]), level(b[1]), level(b[2]), 255])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

fn markdown_of(png: &[u8]) -> String {
    format!(
        "![그림](data:image/png;base64,{})",
        base64::engine::general_purpose::STANDARD.encode(png)
    )
}

fn fenced(json: &str) -> String {
    format!("```oort-expression\n{json}\n```")
}

fn request_json(motion: Value, size: u32, candidates: &[(&str, &str)]) -> String {
    json!({
        "v": 1,
        "motion": motion,
        "size": size,
        "prompt": "웃는 얼굴로 그렸어요",
        "subjectMemberId": null,
        "candidates": candidates.iter().map(|(name, display)| json!({
            "name": name, "displayName": display, "tags": ["웃음"],
        })).collect::<Vec<_>>(),
    })
    .to_string()
}

fn still_request() -> String {
    request_json(json!({"kind": "still"}), 360, &[("smile-me", "웃는 나")])
}

fn preset_request(presets: &[&str], size: u32, names: &[(&str, &str)]) -> String {
    request_json(json!({"kind": "preset", "presets": presets}), size, names)
}

/// What Hermes' API server hands back for a turn that made a picture: the person-facing words, the
/// picture as a markdown image, and the model's own request block.
fn answer(words: &str, png: Option<&[u8]>, block: Option<&str>) -> String {
    let mut text = words.to_string();
    if let Some(png) = png {
        text.push_str("\n\n");
        text.push_str(&markdown_of(png));
    }
    if let Some(block) = block {
        text.push_str("\n\n");
        text.push_str(&fenced(block));
    }
    text
}

fn script(name: &str, body: &str) -> PathBuf {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("assembler-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

// --- reading the result back (as the non-bypass role, under a tenant) -------------

#[derive(Debug, Clone)]
struct Msg {
    kind: String,
    body: Option<String>,
    props: Value,
}

async fn agent_messages(app: &PgPool, t: &Tenant) -> Vec<Msg> {
    let (ws, channel, agent) = (t.workspace_id, t.channel_id, t.agent_id);
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT type::text AS kind, body, props FROM message \
                  WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 \
                  ORDER BY seq",
            )
            .bind(ws)
            .bind(channel)
            .bind(agent)
            .fetch_all(&mut *conn)
            .await?;
            Ok(rows
                .iter()
                .map(|row| Msg {
                    kind: row.get("kind"),
                    body: row.get("body"),
                    props: row.get("props"),
                })
                .collect::<Vec<_>>())
        })
    })
    .await
    .expect("read messages")
}

#[derive(Debug)]
struct Approval {
    status: String,
    decided_by: Option<Uuid>,
    reason: Option<String>,
    payload: Value,
}

async fn approvals_of(app: &PgPool, t: &Tenant, run: Uuid) -> Vec<Approval> {
    let ws = t.workspace_id;
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT status::text AS status, decided_by, decision_reason, payload \
                   FROM approval WHERE workspace_id = $1 AND run_id = $2 ORDER BY created_at",
            )
            .bind(ws)
            .bind(run)
            .fetch_all(&mut *conn)
            .await?;
            Ok(rows
                .iter()
                .map(|row| Approval {
                    status: row.get("status"),
                    decided_by: row.get("decided_by"),
                    reason: row.get("decision_reason"),
                    payload: row.get("payload"),
                })
                .collect::<Vec<_>>())
        })
    })
    .await
    .expect("read approvals")
}

#[derive(Debug)]
struct Draft {
    index: i32,
    state: String,
    code: Option<String>,
    name: String,
    pointer: Option<Uuid>,
}

async fn drafts_of(app: &PgPool, t: &Tenant) -> Vec<Draft> {
    let ws = t.workspace_id;
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT candidate_index, state, code, name, origin_source_attachment_id \
                   FROM expression_draft WHERE workspace_id = $1 \
                  ORDER BY approval_id, candidate_index",
            )
            .bind(ws)
            .fetch_all(&mut *conn)
            .await?;
            Ok(rows
                .iter()
                .map(|row| Draft {
                    index: row.get("candidate_index"),
                    state: row.get("state"),
                    code: row.get("code"),
                    name: row.get("name"),
                    pointer: row.get("origin_source_attachment_id"),
                })
                .collect::<Vec<_>>())
        })
    })
    .await
    .expect("read drafts")
}

async fn run_status(su: &PgPool, run: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run)
        .fetch_one(su)
        .await
        .unwrap()
}

async fn ledger_rows(su: &PgPool, run: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE run_id = $1")
        .bind(run)
        .fetch_one(su)
        .await
        .unwrap()
}

/// #5084 — a card raised by the door parks the run, and the progress rail is told in the same
/// transaction: the `(thinking, awaiting_approval)` frames of one run's rail, oldest first, as
/// `(phase, idempotency key)`. The run id rides the payload upper-cased, hence the `upper`.
async fn waiting_frames(su: &PgPool, workspace_id: Uuid, run: Uuid) -> Vec<(String, String)> {
    sqlx::query(
        "SELECT payload->'data'->'payload'->>'phase' AS phase, \
                payload->>'idempotency_key' AS key \
           FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'agent.status' \
            AND payload->'data'->'payload'->>'run_status' = 'awaiting_approval' \
            AND upper(payload->'data'->'payload'->>'run_id') = upper($2::text) \
          ORDER BY id",
    )
    .bind(workspace_id)
    .bind(run.to_string())
    .fetch_all(su)
    .await
    .expect("read the run's waiting frames")
    .into_iter()
    .map(|row| (row.get("phase"), row.get("key")))
    .collect()
}

/// One park, one frame, named by the approval the door raised.
async fn assert_parked_once_on_the_rail(su: &PgPool, workspace_id: Uuid, run: Uuid) {
    let approval: Uuid = sqlx::query_scalar("SELECT id FROM approval WHERE run_id = $1")
        .bind(run)
        .fetch_one(su)
        .await
        .expect("the door raised one approval");
    let waiting = waiting_frames(su, workspace_id, run).await;
    assert_eq!(
        waiting.len(),
        1,
        "a park is exactly one rail frame: {waiting:?}"
    );
    assert_eq!(waiting[0].0, "thinking", "{waiting:?}");
    assert!(
        waiting[0]
            .1
            .ends_with(&format!("awaiting_approval:{approval}")),
        "the hold is named by its approval: {waiting:?}"
    );
}

/// Nothing a person's channel, the outbox or the broadcast rail carries may hold a picture, a
/// `MEDIA:` mark or the request block (MiB of base64 must never ride them).
async fn assert_no_picture_anywhere(su: &PgPool, t: &Tenant) {
    let ws = t.workspace_id;
    for needle in ["data:image", "base64,", "MEDIA:", "oort-expression"] {
        let like = format!("%{needle}%");
        let in_messages: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 \
               AND (body LIKE $2 OR props::text LIKE $2)",
        )
        .bind(ws)
        .bind(&like)
        .fetch_one(su)
        .await
        .unwrap();
        let in_outbox: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND payload::text LIKE $2",
        )
        .bind(ws)
        .bind(&like)
        .fetch_one(su)
        .await
        .unwrap();
        assert_eq!(in_messages, 0, "{needle} in a message");
        assert_eq!(in_outbox, 0, "{needle} in an outbox payload");
    }
}

/// #4908 — no picture address, no `base64,` and none of the payload's own characters (`payload_heads`:
/// the first characters of the base64 itself, the needle that cannot be a coincidence) anywhere a
/// person's channel (`message.body`, `message.props`) or the broadcast rail carries them. The rail is the
/// outbox row: the relay hands its `data` to Centrifugo verbatim (`momo-relay`
/// `CentrifugoClient::publish`), so a row without the picture is a Centrifugo payload without it — and
/// the closing slice of a streamed turn is an outbox row too.
async fn assert_no_data_picture_anywhere(su: &PgPool, t: &Tenant, payload_heads: &[&str]) {
    let ws = t.workspace_id;
    let mut needles = vec!["data:image", "base64,"];
    needles.extend_from_slice(payload_heads);
    for needle in needles {
        let like = format!("%{needle}%");
        let in_messages: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 \
               AND (body LIKE $2 OR props::text LIKE $2)",
        )
        .bind(ws)
        .bind(&like)
        .fetch_one(su)
        .await
        .unwrap();
        let in_outbox: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND payload::text LIKE $2",
        )
        .bind(ws)
        .bind(&like)
        .fetch_one(su)
        .await
        .unwrap();
        assert_eq!(in_messages, 0, "{needle:.40} in a message");
        assert_eq!(in_outbox, 0, "{needle:.40} in an outbox payload");
    }
}

/// The last request the provider saw for a turn whose trigger text contains `body`.
fn request_for<'a>(requests: &'a [Vec<ChatMessage>], body: &str) -> &'a Vec<ChatMessage> {
    requests
        .iter()
        .find(|messages| messages.iter().any(|m| m.content.contains(body)))
        .unwrap_or_else(|| panic!("no request carried {body:?}"))
}

fn is_card(msg: &Msg) -> bool {
    msg.kind == "approval_request"
}

/// One more `expression.create` card of the agent that waits for a decision: the requester's message,
/// a finished earlier run of the agent and its pending approval (what the agent's ceiling of three
/// counts).
/// Another proposal of the agent, not a picture: it takes one of the agent's three places only.
async fn add_waiting_card(worker_pool: &PgPool, t: &Tenant, words: &str) {
    add_waiting_card_of(worker_pool, t, words, "channel.create").await;
}

async fn add_waiting_card_of(worker_pool: &PgPool, t: &Tenant, words: &str, action: &'static str) {
    let (workspace_id, channel_id, human, agent) =
        (t.workspace_id, t.channel_id, t.human_id, t.agent_id);
    let words = words.to_string();
    with_tenant_tx(worker_pool, workspace_id, move |conn| {
        let words = words.clone();
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, human, words.clone()),
            )
            .await?;
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention",
                                  "prompt": words, "depth": 0}),
                },
            )
            .await?;
            sqlx::query(
                "UPDATE agent_run SET status = 'succeeded', finished_at = now() WHERE id = $1",
            )
            .bind(created.id)
            .execute(&mut *conn)
            .await?;
            momo_agent::create_pending_approval_in_tx(
                conn,
                workspace_id,
                momo_agent::NewApproval {
                    run_id: created.id,
                    channel_id,
                    requested_by: agent,
                    action_type: "workspace_action".to_string(),
                    payload: json!({"action": {"id": action}}),
                    expires_at: chrono::Utc::now() + chrono::Duration::hours(1),
                },
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("a waiting card");
}

/// How many cards of the agent wait for a decision.
async fn waiting_cards(su: &PgPool, t: &Tenant) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM approval \
          WHERE workspace_id = $1 AND requested_by = $2 AND status = 'pending'",
    )
    .bind(t.workspace_id)
    .bind(t.agent_id)
    .fetch_one(su)
    .await
    .unwrap()
}

/// The outbox row of a run's agent job, with its settled state and the reason it was settled for.
async fn job_of(su: &PgPool, run: Uuid) -> (i64, String, Option<String>) {
    let row = sqlx::query(
        "SELECT id, status::text AS status, last_error FROM outbox \
          WHERE kind = 'agent_job' AND (payload->>'run_id')::uuid = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(run)
    .fetch_one(su)
    .await
    .expect("the run's job");
    (row.get("id"), row.get("status"), row.get("last_error"))
}

/// Let a requeued job's backoff end now, so the next `drain_once` claims it.
async fn let_the_backoff_end(su: &PgPool, job_id: i64) {
    sqlx::query("UPDATE outbox SET available_at = now() WHERE id = $1")
        .bind(job_id)
        .execute(su)
        .await
        .expect("let the backoff end");
}

/// `(prompt tokens, completion tokens, was_estimated)` of the run's ledger rows.
async fn ledger_of(su: &PgPool, run: Uuid) -> Vec<(i32, i32, bool)> {
    sqlx::query(
        "SELECT prompt_tokens, completion_tokens, was_estimated FROM usage_ledger WHERE run_id = $1",
    )
    .bind(run)
    .fetch_all(su)
    .await
    .unwrap()
    .iter()
    .map(|row| {
        (
            row.get("prompt_tokens"),
            row.get("completion_tokens"),
            row.get("was_estimated"),
        )
    })
    .collect()
}

// --- behaviour ---------------------------------------------------------------

/// The whole happy loop for a still picture, across two tenants: the door is opened by the photo, the
/// model is called **without streaming**, the picture becomes one `generated` candidate carrying the
/// requester's photo as its source, the run is parked on the card, the ledger row is written, and no
/// picture, `MEDIA:` mark or request block is committed anywhere.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_still_photo_turn_becomes_one_generated_candidate_card_and_commits_no_picture() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let a = seed(&su).await;
    let b = seed(&su).await;
    pin_env(&su, &a).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;

    let png = picture(300, 200);
    provider.say(answer(
        "웃는 얼굴로 만들었어요!\nMEDIA:/opt/data/cache/images/abc.png",
        Some(&png),
        Some(&still_request()),
    ));
    let (run, _, attachment) = enqueue_mention(
        &su,
        &worker_pool,
        &a,
        "@hermes 이 사진으로 새 이모티콘 만들어 줘 (still-4820)",
        Some(PHOTO),
    )
    .await;
    let stats = drain(&w).await;
    assert_eq!(stats.claimed, 1, "{stats:?}");

    // Not streamed: one plain call, no streaming call.
    assert_eq!(provider.calls(), (1, 0));
    // One card, an approval request, and nothing else from the agent.
    let messages = agent_messages(&app, &a).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    let card = &messages[0];
    assert!(is_card(card));
    assert_eq!(card.body.as_deref(), Some("팀 표현을 추가해도 될까요?"));
    // ADR-0204 증보 6 D6-2: the picture is the card, so the app decides it.
    assert_eq!(card.props["decision_mode"], "open");
    assert_eq!(card.props["status"], "pending");
    let candidates = card.props["action"]["expression"]["candidates"]
        .as_array()
        .expect("candidates on the card");
    assert_eq!(candidates.len(), 1);
    let candidate = &candidates[0];
    assert_eq!(candidate["state"], "ready");
    assert_eq!(candidate["origin"]["kind"], "generated");
    assert_eq!(candidate["origin"]["prompt"], "웃는 얼굴로 그렸어요");
    assert_eq!(
        candidate["origin"]["sourceAttachmentId"],
        json!(attachment.unwrap().to_string())
    );
    assert!(candidate["media"].is_object(), "a ready picture");
    // The approval, its draft and the run.
    let approvals = approvals_of(&app, &a, run).await;
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, "pending");
    assert_eq!(approvals[0].payload["action"]["id"], "expression.create");
    let drafts = drafts_of(&app, &a).await;
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].state, "ready");
    assert_eq!(drafts[0].pointer, attachment);
    assert_eq!(run_status(&su, run).await, "awaiting_approval");
    // #5084 — and the rail says so, once, on this tenant's rail only.
    assert_parked_once_on_the_rail(&su, a.workspace_id, run).await;
    assert!(
        waiting_frames(&su, b.workspace_id, run).await.is_empty(),
        "the other tenant's rail carries none of it"
    );
    assert_eq!(ledger_rows(&su, run).await, 1, "the tokens were spent");
    let reason: Option<String> = sqlx::query_scalar(
        "SELECT last_error FROM outbox WHERE kind = 'agent_job' AND (payload->>'run_id')::uuid = $1",
    )
    .bind(run)
    .fetch_one(&su)
    .await
    .unwrap();
    let _ = reason;
    assert_no_picture_anywhere(&su, &a).await;
    // The other tenant sees none of it.
    assert!(agent_messages(&app, &b).await.is_empty());
    assert!(drafts_of(&app, &b).await.is_empty());
    assert!(approvals_of(&app, &b, run).await.is_empty());
}

/// ADR-0218 §20 Z2-7 / ZA9 (#6117): the api's live table is the hosted door's one source of truth.
/// The api left old yields no row past 512/128; the api set wide yields 768/256. The worker has no
/// independent rendition-table setting that can create a mismatched row.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_apis_table_is_the_hosted_doors_table() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();

    let (legacy_origin, legacy_reads) =
        rendition_table_api(momo_expressions::media::RenditionTable::Legacy).await;
    let legacy_worker = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            api_origin: Some(legacy_origin),
            ..Opts::default()
        },
    )
    .await;
    let legacy = seed(&su).await;
    pin_env(&su, &legacy).await;
    provider.say(answer(
        "옛 표로 만들었어요",
        Some(&picture(1024, 1024)),
        Some(&still_request()),
    ));
    enqueue_mention(
        &su,
        &worker_pool,
        &legacy,
        "@hermes 이 사진으로 옛 표 (table-off-6117)",
        Some(PHOTO),
    )
    .await;
    let stats = drain(&legacy_worker).await;
    assert_eq!(stats.claimed, 1, "{stats:?}");
    let legacy_rows: Vec<(String, i32, i32)> = sqlx::query_as(
        "SELECT variant, width, height FROM expression_draft_image WHERE workspace_id = $1 ORDER BY variant",
    )
    .bind(legacy.workspace_id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        legacy_rows,
        vec![
            ("large".to_string(), 512, 512),
            ("small".to_string(), 128, 128),
            ("thumb".to_string(), 128, 128),
        ],
        "api off: no new-size row"
    );
    assert_eq!(legacy_reads.load(Ordering::SeqCst), 1);

    let (wide_origin, wide_reads) =
        rendition_table_api(momo_expressions::media::RenditionTable::Wide).await;
    let wide_worker = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            api_origin: Some(wide_origin),
            ..Opts::default()
        },
    )
    .await;
    let wide = seed(&su).await;
    pin_env(&su, &wide).await;
    provider.say(answer(
        "새 표로 만들었어요",
        Some(&picture(1024, 1024)),
        Some(&still_request()),
    ));
    enqueue_mention(
        &su,
        &worker_pool,
        &wide,
        "@hermes 이 사진으로 새 표 (table-on-6117)",
        Some(PHOTO),
    )
    .await;
    let stats = drain(&wide_worker).await;
    assert_eq!(stats.claimed, 1, "{stats:?}");
    let wide_rows: Vec<(String, i32, i32)> = sqlx::query_as(
        "SELECT variant, width, height FROM expression_draft_image WHERE workspace_id = $1 ORDER BY variant",
    )
    .bind(wide.workspace_id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        wide_rows,
        vec![
            ("large".to_string(), 768, 768),
            ("small".to_string(), 128, 128),
            ("thumb".to_string(), 256, 256),
        ],
        "api on: the generated candidate uses the wide table"
    );
    assert_eq!(wide_reads.load(Ordering::SeqCst), 1);
}

/// A job re-claimed after a transient failure finds its run `failed` (the between-attempts mark): the
/// door still opens, and the card parks the run again — the retry is not silently skipped.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_retried_attempt_whose_run_reads_failed_still_raises_the_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    provider.say(answer(
        "다시 만들었어요",
        Some(&picture(48, 48)),
        Some(&still_request()),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 이 사진으로 (retry-4820)",
        Some(PHOTO),
    )
    .await;
    sqlx::query(
        "UPDATE agent_run SET status = 'failed', finished_at = now(), \
                error = '{\"code\":\"provider_failed\"}'::jsonb WHERE id = $1",
    )
    .bind(run)
    .execute(&su)
    .await
    .unwrap();
    // A real retry is a job claimed a second time. Since #7790 only a re-claim (`attempts > 1`)
    // takes the run `failed → running`; a first claim of a `failed` run is refused before the model.
    // The job here was never claimed, so say it already had one attempt: this claim is the second.
    sqlx::query(
        "UPDATE outbox SET attempts = 1 \
          WHERE kind = 'agent_job' AND (payload->>'run_id')::uuid = $1",
    )
    .bind(run)
    .execute(&su)
    .await
    .unwrap();
    let stats = drain(&w).await;
    assert_eq!(stats.claimed, 1, "{stats:?}");
    assert_eq!(provider.calls(), (1, 0), "the model was called");
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(is_card(&messages[0]));
    assert_eq!(messages[0].props["status"], "pending");
    assert_eq!(run_status(&su, run).await, "awaiting_approval");
    // #5084 — parked again after the retry: still exactly one frame.
    assert_parked_once_on_the_rail(&su, t.workspace_id, run).await;
    let error: Option<Value> = sqlx::query_scalar("SELECT error FROM agent_run WHERE id = $1")
        .bind(run)
        .fetch_one(&su)
        .await
        .unwrap();
    assert!(
        error.is_none(),
        "the failed attempt's error went with its mark: {error:?}"
    );
}

/// A motion turn: the assembler's outputs are the candidates, in order, each one a `generated` draft of
/// the card; one built too large stays a hole in its own place with its code.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_motion_photo_turn_keeps_assembler_outputs_in_order_and_a_hole_stays_on_the_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;

    // Two presets that both fit.
    provider.say(answer(
        "움직이게 했어요",
        Some(&picture(512, 512)),
        Some(&preset_request(
            &["bounce", "pulse"],
            240,
            &[("jump-me", "통통"), ("beat-me", "두근")],
        )),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 움직이는 걸로 (motion-4820)",
        Some(PHOTO),
    )
    .await;
    drain(&w).await;
    let drafts = drafts_of(&app, &t).await;
    let mine: Vec<&Draft> = drafts.iter().filter(|d| d.name.ends_with("-me")).collect();
    assert_eq!(mine.len(), 2, "{drafts:?}");
    assert_eq!(
        (mine[0].index, mine[0].name.as_str(), mine[0].state.as_str()),
        (0, "jump-me", "ready")
    );
    assert_eq!(
        (mine[1].index, mine[1].name.as_str(), mine[1].state.as_str()),
        (1, "beat-me", "ready")
    );
    let card = &agent_messages(&app, &t).await[0];
    let candidates = card.props["action"]["expression"]["candidates"]
        .as_array()
        .unwrap();
    assert_eq!(candidates.len(), 2);
    for candidate in candidates {
        assert_eq!(
            candidate["media"]["large"]["mime"], "image/gif",
            "{candidate}"
        );
    }
    assert_eq!(candidates[0]["media"]["large"]["frameCount"], 16);
    assert_eq!(candidates[1]["media"]["large"]["frameCount"], 12);
    assert_eq!(approvals_of(&app, &t, run).await.len(), 1);
    assert_eq!(run_status(&su, run).await, "awaiting_approval");

    // A hole: `sparkle` on noise breaks the small rendition's cap while the other two fit.
    let t2 = seed(&su).await;
    pin_env(&su, &t2).await;
    provider.say(answer(
        "세 가지 해 봤어요",
        Some(&noise()),
        Some(&preset_request(
            &["pulse", "bounce", "sparkle"],
            240,
            &[("a-pulse", "하나"), ("a-bounce", "둘"), ("a-sparkle", "셋")],
        )),
    ));
    let (run2, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t2,
        "@hermes 세 가지 (hole-4820)",
        Some(PHOTO),
    )
    .await;
    drain(&w).await;
    let drafts = drafts_of(&app, &t2).await;
    assert_eq!(drafts.len(), 3, "{drafts:?}");
    assert_eq!(
        drafts
            .iter()
            .map(|d| (d.state.as_str(), d.code.as_deref()))
            .collect::<Vec<_>>(),
        vec![
            ("ready", None),
            ("ready", None),
            ("manual_upload_required", Some("assembly_output_too_large")),
        ]
    );
    let card = &agent_messages(&app, &t2).await[0];
    let candidates = card.props["action"]["expression"]["candidates"]
        .as_array()
        .unwrap();
    assert_eq!(candidates[2]["code"], "assembly_output_too_large");
    assert!(candidates[2]["media"].is_null());
    assert_eq!(run_status(&su, run2).await, "awaiting_approval");
}

/// Every way the picture or the motion can fail, as a table: exactly one **closed** card — an
/// approval-shaped message with the closed status, `props.code` and the golden sentence as its body —
/// no draft, the approval ended `cancelled` with no decider, the run delivered, the tokens recorded.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn every_failure_is_one_closed_card_with_the_golden_line() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();

    // A real file Hermes could not have turned into a picture: a `MEDIA:` line and a `file://` image
    // that name it must be ignored, never opened.
    let on_disk = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("local-{}.png", Uuid::new_v4()));
    std::fs::write(&on_disk, picture(64, 64)).unwrap();
    let local_path = on_disk.display().to_string();

    let svg = "![](data:image/svg+xml;base64,PHN2Zy8+)";
    let not_an_image = "![](data:image/png;base64,AAAAAAAA)";
    let too_big = format!(
        "![](data:image/png;base64,{})",
        "A".repeat(momo_workspace_actions::hosted_expression::PICTURE_B64_MAX_CHARS + 1)
    );
    let two = format!(
        "{}\n{}",
        markdown_of(&picture(32, 32)),
        markdown_of(&picture(32, 32))
    );
    let sparkle_only = preset_request(&["sparkle"], 240, &[("big-star", "별")]);
    let one_preset = preset_request(&["bounce"], 240, &[("jump-me", "통통")]);

    struct Case {
        what: &'static str,
        text: String,
        code: &'static str,
        opts: Opts,
        busy: bool,
    }
    let strict = Opts {
        origin: Some(ORIGIN),
        strict: true,
        ..Opts::default()
    };
    let cases = vec![
        Case {
            what: "no picture at all",
            text: format!("만들지 못했어요\n\n{}", fenced(&still_request())),
            code: "generation_failed",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "a MEDIA line and a file address naming a REAL local file are never opened",
            text: format!(
                "MEDIA:{local_path}\n![x](file://{local_path})\n![y]({local_path})\n\n{}",
                fenced(&still_request())
            ),
            code: "generation_failed",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "two pictures",
            text: format!("{two}\n\n{}", fenced(&still_request())),
            code: "assembly_source_invalid",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "another format",
            text: format!("{svg}\n\n{}", fenced(&still_request())),
            code: "assembly_source_invalid",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "base64 that is not a picture",
            text: format!("{not_an_image}\n\n{}", fenced(&one_preset)),
            code: "assembly_source_invalid",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "longer than five MiB",
            text: format!("{too_big}\n\n{}", fenced(&still_request())),
            code: "assembly_source_too_large",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "every candidate built too large",
            text: format!("{}\n\n{}", markdown_of(&noise()), fenced(&sparkle_only)),
            code: "assembly_output_too_large",
            opts: strict.clone(),
            busy: false,
        },
        Case {
            what: "the assembler is killed by a limit",
            text: format!(
                "{}\n\n{}",
                markdown_of(&picture(64, 64)),
                fenced(&one_preset)
            ),
            code: "assembly_timeout",
            opts: Opts {
                assembler: Some(script("signalled", "kill -9 $$")),
                ..strict.clone()
            },
            busy: false,
        },
        Case {
            what: "both decoder slots taken",
            text: format!(
                "{}\n\n{}",
                markdown_of(&picture(64, 64)),
                fenced(&one_preset)
            ),
            code: "assembly_busy",
            opts: strict.clone(),
            busy: true,
        },
    ];
    let mut seen_codes = std::collections::BTreeSet::new();
    for case in cases {
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        let w = worker(&provider, &case.opts).await;
        provider.say(case.text.clone());
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            &format!("@hermes 만들어 줘 ({})", case.code),
            Some(PHOTO),
        )
        .await;
        // Holding both slots of the process-wide semaphore is what a busy server looks like.
        let held = if case.busy {
            Some(
                momo_expressions::media::decoder_slots()
                    .acquire_many_owned(2)
                    .await
                    .unwrap(),
            )
        } else {
            None
        };
        let stats = drain(&w).await;
        drop(held);
        assert_eq!(stats.answered, 1, "{}: {stats:?}", case.what);

        let messages = agent_messages(&app, &t).await;
        assert_eq!(messages.len(), 1, "{}: {messages:?}", case.what);
        let card = &messages[0];
        assert!(is_card(card), "{}", case.what);
        assert_eq!(
            card.body.as_deref(),
            Some(golden_line(case.code)),
            "{}",
            case.what
        );
        assert_eq!(card.props["code"], case.code, "{}", case.what);
        assert_eq!(card.props["status"], "cancelled", "{}", case.what);
        assert_eq!(card.props["approval_status"], "cancelled", "{}", case.what);
        assert_eq!(card.props["decision_reason"], case.code, "{}", case.what);
        assert_eq!(
            card.props["summary"],
            golden_line(case.code),
            "{}",
            case.what
        );
        assert!(card.props["decided_by"].is_null(), "{}", case.what);
        if case.code == "assembly_output_too_large" {
            assert!(
                card.props["bytes"].as_u64().is_some_and(|bytes| bytes > 0),
                "the measured size rides the card: {}",
                card.props
            );
        }
        let approvals = approvals_of(&app, &t, run).await;
        assert_eq!(approvals.len(), 1, "{}", case.what);
        assert_eq!(approvals[0].status, "cancelled", "{}", case.what);
        assert_eq!(approvals[0].decided_by, None, "{}", case.what);
        assert_eq!(
            approvals[0].reason.as_deref(),
            Some(case.code),
            "{}",
            case.what
        );
        assert!(drafts_of(&app, &t).await.is_empty(), "{}", case.what);
        assert_eq!(run_status(&su, run).await, "succeeded", "{}", case.what);
        assert_eq!(ledger_rows(&su, run).await, 1, "{}", case.what);
        assert_no_picture_anywhere(&su, &t).await;
        seen_codes.insert(case.code);
    }
    // All six card codes were produced by something real.
    let all: std::collections::BTreeSet<&str> = GOLDEN.iter().map(|(code, _)| *code).collect();
    assert_eq!(seen_codes, all);
}

/// An assembler that cannot run (no limit killed it, it simply failed) is the operator's fault: no
/// card, no code dressed up as the picture's — the turn is retried.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_assembler_that_cannot_run_is_a_retry_and_never_a_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            api_origin: None,
            assembler: Some(script("broken", "exit 3")),
            icons: false,
            seats: 1,
        },
    )
    .await;
    provider.say(answer(
        "움직이게 했어요",
        Some(&picture(64, 64)),
        Some(&preset_request(&["bounce"], 240, &[("jump-me", "통통")])),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 움직이게 (outage-4820)",
        Some(PHOTO),
    )
    .await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.requeued), (1, 1), "{stats:?}");
    assert!(
        agent_messages(&app, &t).await.iter().all(|m| !is_card(m)),
        "no card for an operator fault"
    );
    assert!(approvals_of(&app, &t, run).await.is_empty());
    assert!(drafts_of(&app, &t).await.is_empty());
}

/// No block, two blocks, a malformed block, a block that names the photo itself: the door stays shut
/// and the turn ends as an ordinary answer — whose text has no picture, no `MEDIA:` line and no block.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn no_valid_request_block_is_an_ordinary_answer_without_picture_marker_or_block() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let png = picture(80, 80);
    let valid = still_request();
    let two = format!("{}\n\n{}", fenced(&valid), fenced(&valid));
    let pointer = valid.replacen(
        "\"v\":1",
        "\"v\":1,\"sourceAttachmentId\":\"00000000-0000-4000-8000-000000000009\"",
        1,
    );
    let cases: Vec<(&str, String)> = vec![
        ("no block", answer("그림만 만들었어요", Some(&png), None)),
        (
            "two blocks",
            format!("두 번 썼어요\n\n{}\n\n{}", markdown_of(&png), two),
        ),
        (
            "malformed block",
            answer("깨졌어요", Some(&png), Some("{not json")),
        ),
        (
            "a block that names the photo",
            answer("원본을 적었어요", Some(&png), Some(&pointer)),
        ),
    ];
    for (what, text) in cases {
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        provider.say(format!("{text}\nMEDIA:/opt/data/cache/images/x.png"));
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            &format!("@hermes 만들어 ({what})"),
            Some(PHOTO),
        )
        .await;
        drain(&w).await;
        let messages = agent_messages(&app, &t).await;
        assert_eq!(messages.len(), 1, "{what}: {messages:?}");
        assert_eq!(messages[0].kind, "text", "{what}");
        let body = messages[0].body.clone().unwrap_or_default();
        assert!(
            !body.is_empty() && body.len() < 200,
            "{what}: {} bytes",
            body.len()
        );
        assert!(approvals_of(&app, &t, run).await.is_empty(), "{what}");
        assert!(drafts_of(&app, &t).await.is_empty(), "{what}");
        assert_eq!(run_status(&su, run).await, "succeeded", "{what}");
        assert_no_picture_anywhere(&su, &t).await;
    }
}

/// A turn without a photo is what it was — even when its answer happens to carry a request block, which
/// is then plain text (a picture address in it is cut and a sentence stands in its place, #4908) — and
/// so is a photo turn of an agent that is not the co-hosted one, and a photo the requester's rule
/// refuses (here: over the 5 MiB ceiling).
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turn_without_a_photo_never_opens_the_door_and_the_requesters_own_photo_rule_holds() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let verbatim = answer(
        "그냥 답이에요",
        Some(&picture(16, 16)),
        Some(&still_request()),
    );

    // 1. Pinned to the co-hosted Hermes, no photo.
    let plain = seed(&su).await;
    pin_env(&su, &plain).await;
    provider.say(verbatim.clone());
    enqueue_mention(
        &su,
        &worker_pool,
        &plain,
        "@hermes 사진 없이 (nophoto-4820)",
        None,
    )
    .await;
    drain(&w).await;
    assert_eq!(provider.calls(), (0, 1), "an ordinary turn streams");
    let messages = agent_messages(&app, &plain).await;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].kind, "text");
    // Verbatim but for the picture (#4908): its address is cut and the sentence stands there; the request
    // block is plain text on a turn that is not a door turn, and stays exactly as written.
    let cut = verbatim.replace(&markdown_of(&picture(16, 16)), PICTURE_REMOVED);
    assert!(
        cut.contains(PICTURE_REMOVED) && cut.contains("```oort-expression"),
        "the expectation is built from the answer: {cut:.200}"
    );
    assert_eq!(messages[0].body.as_deref(), Some(cut.as_str()));
    let request = request_for(&provider.requests(), "nophoto-4820").clone();
    assert!(
        request
            .iter()
            .all(|m| !m.content.contains("oort-expression")),
        "no directive on a turn without a photo"
    );

    // 2. A photo, but the agent is not pinned to the co-hosted Hermes.
    let unpinned = seed(&su).await;
    provider.say(verbatim.clone());
    let before = provider.calls();
    enqueue_mention(
        &su,
        &worker_pool,
        &unpinned,
        "@hermes 핀 없이 (nopin-4820)",
        Some(PHOTO),
    )
    .await;
    drain(&w).await;
    let after = provider.calls();
    let messages = agent_messages(&app, &unpinned).await;
    assert!(
        messages.iter().all(|m| !is_card(m)),
        "an unpinned agent never opens the door: {messages:?}"
    );
    // Whatever the unpinned turn did, it did not take the door's non-streaming call.
    assert_eq!(after.0, before.0, "no plain call: {before:?} -> {after:?}");

    // 3. The co-hosted agent and a photo the requester's rule refuses: six MiB is over the ceiling.
    let big = seed(&su).await;
    pin_env(&su, &big).await;
    provider.say(verbatim.clone());
    let before = provider.calls();
    enqueue_mention(
        &su,
        &worker_pool,
        &big,
        "@hermes 큰 사진 (bigphoto-4820)",
        Some(Photo {
            size_bytes: 6 * 1024 * 1024,
        }),
    )
    .await;
    drain(&w).await;
    let after = provider.calls();
    assert_eq!(
        after.0, before.0,
        "the door did not open for a photo the rule refuses"
    );
    let messages = agent_messages(&app, &big).await;
    assert!(messages.iter().all(|m| !is_card(m)), "{messages:?}");

    // 4. The requester asked and then left the conversation before the turn ran: the rule that the
    //    person who asked is **in** the conversation is the door's, not a courtesy.
    let left = seed(&su).await;
    pin_env(&su, &left).await;
    provider.say(verbatim.clone());
    enqueue_mention(
        &su,
        &worker_pool,
        &left,
        "@hermes 떠난 사람 (left-4820)",
        Some(PHOTO),
    )
    .await;
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(left.workspace_id)
    .bind(left.channel_id)
    .bind(left.human_id)
    .execute(&su)
    .await
    .expect("the requester leaves");
    let before = provider.calls();
    drain(&w).await;
    let after = provider.calls();
    assert_eq!(
        after.0, before.0,
        "the door did not open for a requester who left"
    );
    let messages = agent_messages(&app, &left).await;
    assert!(messages.iter().all(|m| !is_card(m)), "{messages:?}");
}

/// The ceiling of waiting cards is judged **before** the model is called: with all three waiting, the
/// provider is never asked, the person is told in one sentence, and nothing new is written.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_cheap_refusals_come_before_the_model() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    // Three cards of this agent already wait.
    for n in 0..3 {
        add_waiting_card(&worker_pool, &t, &format!("앞선 요청 {n}")).await;
    }
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 또 만들어 (capped-4820)",
        Some(PHOTO),
    )
    .await;
    drain(&w).await;
    assert_eq!(provider.calls(), (0, 0), "the model was never called");
    assert!(provider.requests().is_empty());
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(messages[0].kind, "text");
    assert_eq!(
        messages[0].body.as_deref(),
        Some("승인을 기다리는 카드가 이미 많아요. 먼저 처리해 주세요.")
    );
    assert!(
        approvals_of(&app, &t, run).await.is_empty(),
        "no new approval"
    );
    assert!(drafts_of(&app, &t).await.is_empty());
    assert_eq!(
        ledger_rows(&su, run).await,
        1,
        "one ledger row, from the ordinary commit"
    );
}

/// Without the operator's attestation the door is **shut and the turn is an ordinary one** (planner
/// 10-31): the model is called the way it always was — streaming, once, without the door's instruction —
/// nothing in the answer is read as a picture or a request (no card, no approval, no draft), the answer
/// is committed as the model wrote it — but for the picture address, which no turn commits (#4908: cut,
/// a sentence in its place; the request block stays plain text) — and the run succeeds. A shut door does
/// not even look for the photo: with the
/// attachment table out of the way (and no origin, so no address is minted either) the shut door answers
/// while the attested one cannot — the attested door is the positive control that the missing table
/// really would have stopped a probe.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn without_the_operators_strict_attestation_the_door_is_shut_and_the_turn_is_an_ordinary_one()
{
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: false,
            ..Opts::default()
        },
    )
    .await;
    // Exactly what an open door would take apart into a card: a picture and one request block.
    let door_style = answer("만들었어요", Some(&picture(32, 32)), Some(&still_request()));
    provider.say(door_style.clone());
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 이 사진으로 (shut-4820)",
        Some(PHOTO),
    )
    .await;
    let stats = drain(&w).await;
    assert_eq!(
        (stats.claimed, stats.answered, stats.failed),
        (1, 1, 0),
        "{stats:?}"
    );
    assert_eq!(
        provider.calls(),
        (0, 1),
        "the model is called the ordinary way: streaming, once"
    );
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(!is_card(&messages[0]), "no failure card: {:?}", messages[0]);
    let cut = door_style.replace(&markdown_of(&picture(32, 32)), PICTURE_REMOVED);
    assert!(
        cut.contains(PICTURE_REMOVED) && cut.contains("```oort-expression"),
        "the expectation is built from the answer: {cut:.200}"
    );
    assert_eq!(
        messages[0].body.as_deref(),
        Some(cut.as_str()),
        "committed as written but for the picture: a shut door reads nothing in the answer"
    );
    assert!(approvals_of(&app, &t, run).await.is_empty(), "no approval");
    assert!(drafts_of(&app, &t).await.is_empty(), "no draft");
    assert_eq!(run_status(&su, run).await, "succeeded");
    assert_eq!(
        ledger_rows(&su, run).await,
        1,
        "one ledger row, the ordinary commit's"
    );
    let requests = provider.requests();
    let request = request_for(&requests, "shut-4820");
    assert!(
        !request
            .iter()
            .any(|m| m.content.contains("oort-expression")),
        "the door's instruction is not in a shut door's request"
    );
    // C2a's photo address is the self-media variable's, not the door's: with the origin set it still
    // rides the turn (the door is the only thing that is off).
    assert!(
        request
            .iter()
            .any(|m| m.content.contains("/v1/self-media/")),
        "the address line is C2a's and unchanged"
    );

    // A turn without a photo is the same ordinary turn as before.
    provider.say("그냥 답이에요");
    enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 사진 없이 (shut-text-4820)",
        None,
    )
    .await;
    drain(&w).await;
    assert_eq!(provider.calls(), (0, 2), "an ordinary turn streams");
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1].body.as_deref(), Some("그냥 답이에요"));

    // The shut door does not look for the photo. A second tenant, no origin (nothing else reads the
    // attachment table for this turn), the table renamed away while the worker runs.
    let t2 = seed(&su).await;
    pin_env(&su, &t2).await;
    let (run2, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t2,
        "@hermes 사진을 안 찾아요 (shut-probe-4820)",
        Some(PHOTO),
    )
    .await;
    async fn without_attachments<T>(su: &PgPool, work: impl std::future::Future<Output = T>) -> T {
        sqlx::query("ALTER TABLE attachment RENAME TO attachment_away")
            .execute(su)
            .await
            .unwrap();
        let out = work.await;
        sqlx::query("ALTER TABLE attachment_away RENAME TO attachment")
            .execute(su)
            .await
            .unwrap();
        out
    }
    let shut_provider = Scripted::new();
    shut_provider.say("사진을 찾지 않고 평소처럼 답했어요");
    let shut_worker = worker(&shut_provider, &Opts::default()).await;
    let shut = without_attachments(&su, shut_worker.drain_once())
        .await
        .expect("drain");
    assert_eq!(
        (shut.claimed, shut.answered, shut.requeued),
        (1, 1, 0),
        "a shut door answers without the attachment table: {shut:?}"
    );
    assert_eq!(shut_provider.calls(), (0, 1));
    assert_eq!(run_status(&su, run2).await, "succeeded");

    // Positive control: the same missing table does stop the attested door's probe (the turn is retried
    // and the model is not called), so the shut door above really did not read it.
    let (run3, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t2,
        "@hermes 사진을 찾아요 (open-probe-4820)",
        Some(PHOTO),
    )
    .await;
    let open_provider = Scripted::new();
    let open_worker = worker(
        &open_provider,
        &Opts {
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let open = without_attachments(&su, open_worker.drain_once())
        .await
        .expect("drain");
    assert_eq!(
        (open.claimed, open.requeued, open.answered),
        (1, 1, 0),
        "the attested door probes the photo and cannot: {open:?}"
    );
    assert_eq!(open_provider.calls(), (0, 0), "no model call");
    assert_ne!(run_status(&su, run3).await, "succeeded");
}

/// The photo is recorded as the picture's source **only** when the model was handed the address of
/// it this turn: with no origin configured no address is minted, the model never saw the photo, and a
/// pointer would claim a lineage that is not true.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_source_pointer_is_recorded_only_when_the_model_was_given_the_photo() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    for (origin, expects_pointer) in [(Some(ORIGIN), true), (None, false)] {
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        let w = worker(
            &provider,
            &Opts {
                origin,
                strict: true,
                ..Opts::default()
            },
        )
        .await;
        provider.say(answer(
            "만들었어요",
            Some(&picture(48, 48)),
            Some(&still_request()),
        ));
        let (_, _, attachment) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            &format!("@hermes 이 사진으로 (pointer-{expects_pointer}-4820)"),
            Some(PHOTO),
        )
        .await;
        drain(&w).await;
        let drafts = drafts_of(&app, &t).await;
        assert_eq!(drafts.len(), 1, "{drafts:?}");
        assert_eq!(
            drafts[0].pointer,
            expects_pointer.then(|| attachment.unwrap())
        );
        let card = &agent_messages(&app, &t).await[0];
        let shown = &card.props["action"]["expression"]["candidates"][0]["origin"];
        assert!(
            shown.get("sourceAttachmentId").is_some(),
            "the key is always there: {shown}"
        );
        assert_eq!(
            shown["sourceAttachmentId"],
            match expects_pointer {
                true => json!(attachment.unwrap().to_string()),
                false => Value::Null,
            }
        );
    }
}

/// A photo turn's request has exactly one message more than an otherwise identical turn without a
/// photo once the C2a address line is set aside — the directive — and the directive is the only
/// difference.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_directive_is_exactly_one_more_message_on_a_photo_turn() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let with = seed(&su).await;
    let without = seed(&su).await;
    pin_env(&su, &with).await;
    pin_env(&su, &without).await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    enqueue_mention(
        &su,
        &worker_pool,
        &with,
        "@hermes 같은 말 (same-with-4820)",
        Some(PHOTO),
    )
    .await;
    provider.say("답이에요");
    enqueue_mention(
        &su,
        &worker_pool,
        &without,
        "@hermes 같은 말 (same-without-4820)",
        None,
    )
    .await;
    drain(&w).await;
    let requests = provider.requests();
    let photo_turn = request_for(&requests, "same-with-4820").clone();
    let text_turn = request_for(&requests, "same-without-4820").clone();
    let mut photo_turn: Vec<ChatMessage> = photo_turn
        .into_iter()
        .filter(|m| !m.content.contains("/v1/self-media/"))
        .collect();
    let directive: Vec<&ChatMessage> = photo_turn
        .iter()
        .filter(|m| m.content.contains("oort-expression"))
        .collect();
    assert_eq!(directive.len(), 1, "exactly one directive message");
    assert_eq!(
        photo_turn.len(),
        text_turn.len() + 1,
        "exactly one more message"
    );
    photo_turn.retain(|m| !m.content.contains("oort-expression"));
    let text_bodies = |messages: &[ChatMessage]| -> Vec<String> {
        messages
            .iter()
            // The first line says the time to the minute, and the two turns may stand on both sides of one.
            .map(|m| match m.content.split_once('\n') {
                Some((first, rest)) if first.starts_with("현재 시각:") => rest.to_string(),
                _ => m.content.clone(),
            })
            .map(|body| {
                body.replace("same-with-4820", "same")
                    .replace("same-without-4820", "same")
            })
            .collect()
    };
    assert_eq!(
        text_bodies(&photo_turn),
        text_bodies(&text_turn),
        "the directive is the only difference"
    );
}

// --- #4820 C2b review: guards that had no test, retries that cost, an answer too long to hold -------

/// The ceiling of waiting cards is judged before the model **and again inside the proposal**. With two
/// waiting the gate before the model sees room and the model is called; while it works, a third card of
/// the agent lands (the model call is held open here, so the order is not a race). The proposal's own
/// proof of the ceiling refuses: no card, no draft, never a fourth waiting — and the person is told in
/// one sentence.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_third_card_that_lands_while_the_model_works_is_refused_by_the_proposal() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    for n in 0..2 {
        add_waiting_card(&worker_pool, &t, &format!("앞선 요청 {n}")).await;
    }
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 하나 더 (landing-4820)",
        Some(PHOTO),
    )
    .await;
    assert_eq!(waiting_cards(&su, &t).await, 2, "room for exactly one more");

    let hold = Arc::new(Hold::default());
    provider.hold_next_call(&hold);
    let landing = async {
        // The worker is inside the model call now: the third card lands behind its back.
        hold.entered.notified().await;
        add_waiting_card(&worker_pool, &t, "끼어든 요청").await;
        hold.release.notify_one();
    };
    let (stats, ()) = tokio::join!(drain(&w), landing);
    assert_eq!(stats.claimed, 1, "{stats:?}");

    assert_eq!(
        provider.calls(),
        (1, 0),
        "the gate before the model saw room, so the model was called"
    );
    assert!(
        approvals_of(&app, &t, run).await.is_empty(),
        "the proposal's own proof refused: no card for this run"
    );
    assert!(drafts_of(&app, &t).await.is_empty());
    assert_eq!(
        waiting_cards(&su, &t).await,
        3,
        "the ceiling of three held: no fourth card"
    );
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(!is_card(&messages[0]));
    assert_eq!(
        messages[0].body.as_deref(),
        Some("승인을 기다리는 카드가 이미 많아요. 먼저 처리해 주세요."),
        "told in one sentence"
    );
    assert_eq!(run_status(&su, run).await, "succeeded");
    assert_eq!(ledger_rows(&su, run).await, 1, "the tokens were spent");
    assert_no_picture_anywhere(&su, &t).await;
}

/// A run that is not a live, running one is refused **before** the model is called. The table is every
/// state a job can find its run in once the run is over or parked: the model call is the one thing that
/// costs, and the proposal (or the commit) would refuse such a run afterwards in any case — so the
/// *only* thing that tells the gate from its absence is whether the model was asked.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_run_that_is_not_live_is_refused_before_the_model_is_called() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    for status in ["cancelled", "succeeded", "awaiting_approval"] {
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            &format!("@hermes 이 사진으로 ({status}-gate-4820)"),
            Some(PHOTO),
        )
        .await;
        // Written directly, not through the cancel route: the job stays claimable, as the race of a
        // person cancelling while the job is claimed leaves it.
        sqlx::query(
            "UPDATE agent_run \
                SET status = $2::text::run_status, \
                    finished_at = CASE WHEN $2::text IN ('succeeded', 'cancelled') THEN now() END, \
                    deadline_at = CASE WHEN $2::text = 'awaiting_approval' \
                                       THEN now() + interval '1 hour' END \
              WHERE id = $1",
        )
        .bind(run)
        .bind(status)
        .execute(&su)
        .await
        .unwrap();
        let before = provider.calls();
        let stats = drain(&w).await;
        assert_eq!(stats.claimed, 1, "{status}: {stats:?}");
        assert_eq!(
            provider.calls(),
            before,
            "{status}: the model was not called for a run that is not live"
        );
        let messages = agent_messages(&app, &t).await;
        assert!(
            messages.is_empty(),
            "{status}: nothing was said, nothing raised: {messages:?}"
        );
        assert!(approvals_of(&app, &t, run).await.is_empty(), "{status}");
        assert!(drafts_of(&app, &t).await.is_empty(), "{status}");
        assert_eq!(
            run_status(&su, run).await,
            status,
            "{status}: the run was left as it was"
        );
        let (_, job_status, reason) = job_of(&su, run).await;
        assert_eq!(job_status, "done", "{status}");
        // Closed before the door is even considered, so the reason is the worker's own: a run already
        // cancelled by its liveness check (#7388, `check_run_liveness`), one that is over or parked by the
        // transaction that would have started the turn (ADR-0245 CQ3-2). The door's own refusal stands
        // behind both, for a run that ends in between.
        let expected_reason = if status == "cancelled" {
            "run cancelled"
        } else {
            "run already ended"
        };
        assert_eq!(
            reason.as_deref(),
            Some(expected_reason),
            "{status}: settled by the refusal that comes first"
        );
        assert_eq!(ledger_rows(&su, run).await, 0, "{status}: no tokens spent");
    }
}

/// The turn that continues a run after a person approved a card is a **resume** turn; its run's trigger
/// is still the photo message. The door must not open for it: it would harvest and propose again — a
/// card about a card — for every approval. A resume is an ordinary streamed turn (the directive is not
/// even in its context), and nothing is raised.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_resume_turn_never_opens_the_door() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    // What the model would say if the door were open: a picture and a valid request.
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 이 사진으로 (resume-4820)",
        Some(PHOTO),
    )
    .await;
    // The job an approval's 승인 enqueues for this run: `resume_approval`, carrying the approval it
    // resumes from. (The run itself is `queued` again, which is what the approval route leaves.)
    let resumed = sqlx::query(
        "UPDATE outbox SET method = 'resume_approval', \
                payload = payload || jsonb_build_object('resume_from_approval_id', gen_random_uuid()::text) \
          WHERE kind = 'agent_job' AND (payload->>'run_id')::uuid = $1",
    )
    .bind(run)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(resumed.rows_affected(), 1);

    let stats = drain(&w).await;
    assert_eq!(stats.claimed, 1, "{stats:?}");
    assert_eq!(
        provider.calls(),
        (0, 1),
        "a resume is an ordinary streamed turn: the door's non-streaming call was not made"
    );
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    assert!(
        requests[0]
            .iter()
            .all(|m| !m.content.contains("oort-expression")),
        "no directive in a resume turn's context"
    );
    assert!(
        approvals_of(&app, &t, run).await.is_empty(),
        "no card, no failure card"
    );
    assert!(drafts_of(&app, &t).await.is_empty());
    let messages = agent_messages(&app, &t).await;
    assert!(messages.iter().all(|m| !is_card(m)), "{messages:?}");
    assert_eq!(run_status(&su, run).await, "succeeded");
}

/// An assembler that cannot run is retried **once**, not seven times: every attempt asks Hermes for a
/// new picture. The first attempt is requeued (its tokens already on the ledger, no card); the second is
/// the last and ends as one closed `generation_failed` card with the run delivered; a third attempt
/// never happens — and the run has one card and one approval throughout, and one ledger row for each
/// attempt (ADR-0245 CQ2-9: both pictures were paid for).
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_assembler_that_cannot_run_gets_two_attempts_and_ends_as_one_closed_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            api_origin: None,
            assembler: Some(script("broken-twice", "exit 3")),
            icons: false,
            seats: 1,
        },
    )
    .await;
    provider.say(answer(
        "움직이게 했어요",
        Some(&picture(64, 64)),
        Some(&preset_request(&["bounce"], 240, &[("jump-me", "통통")])),
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 움직이게 (twice-4820)",
        Some(PHOTO),
    )
    .await;
    let (job_id, _, _) = job_of(&su, run).await;

    // Attempt 1: no card for an operator fault; requeued; the tokens that paid for the picture are
    // on the ledger already.
    let stats = w.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.requeued), (1, 1), "{stats:?}");
    assert!(agent_messages(&app, &t).await.iter().all(|m| !is_card(m)));
    assert!(approvals_of(&app, &t, run).await.is_empty());
    assert_eq!(
        ledger_of(&su, run).await,
        vec![(120, 40, false)],
        "the first attempt's measured tokens"
    );
    assert_eq!(
        run_status(&su, run).await,
        "failed",
        "the between-attempts mark"
    );

    // Attempt 2: the last. One closed card, the run delivered, a ledger row of its own.
    let_the_backoff_end(&su, job_id).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.answered), (1, 1), "{stats:?}");
    assert_eq!(
        provider.calls(),
        (2, 0),
        "exactly two attempts asked the model"
    );
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    let card = &messages[0];
    assert!(is_card(card));
    assert_eq!(card.props["code"], "generation_failed");
    assert_eq!(card.body.as_deref(), Some(golden_line("generation_failed")));
    assert_eq!(card.props["status"], "cancelled");
    assert!(card.props["decided_by"].is_null());
    let approvals = approvals_of(&app, &t, run).await;
    assert_eq!(approvals.len(), 1, "one approval, one card");
    assert_eq!(approvals[0].status, "cancelled");
    assert_eq!(approvals[0].decided_by, None);
    assert!(drafts_of(&app, &t).await.is_empty());
    assert_eq!(run_status(&su, run).await, "succeeded");
    assert_eq!(
        ledger_of(&su, run).await,
        vec![(120, 40, false), (120, 40, false)],
        "two attempts, once each"
    );
    let (_, job_status, reason) = job_of(&su, run).await;
    assert_eq!(job_status, "done");
    assert_eq!(reason.as_deref(), Some("generation_failed"));

    // Attempt 3 does not exist: even with every backoff ended there is nothing to claim.
    let_the_backoff_end(&su, job_id).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!(stats.claimed, 0, "{stats:?}");
    assert_eq!(provider.calls(), (2, 0));
    assert_eq!(agent_messages(&app, &t).await.len(), 1);
    assert_no_picture_anywhere(&su, &t).await;
}

/// The provider's deadline is the other failure that costs a picture per attempt: two attempts, then
/// one closed card. An **outage** (the provider refusing connections) is not that: it never produced a
/// picture, so it keeps the ordinary budget — three failures in a row still end in a card of the answer.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_provider_deadline_gets_two_attempts_but_an_outage_keeps_its_budget() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;

    // 1. A deadline, twice.
    let slow = seed(&su).await;
    pin_env(&su, &slow).await;
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    provider.fail_next(vec![
        ProviderError::TimedOut("operation timed out".into()),
        ProviderError::TimedOut("operation timed out".into()),
    ]);
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &slow,
        "@hermes 이 사진으로 (slow-4820)",
        Some(PHOTO),
    )
    .await;
    let (job_id, _, _) = job_of(&su, run).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.requeued), (1, 1), "{stats:?}");
    assert!(agent_messages(&app, &slow).await.is_empty(), "no card yet");
    assert!(
        ledger_of(&su, run).await.is_empty(),
        "nothing came back, so there is nothing to record"
    );
    let_the_backoff_end(&su, job_id).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.answered), (1, 1), "{stats:?}");
    assert_eq!(provider.calls(), (2, 0), "two attempts, no third");
    let messages = agent_messages(&app, &slow).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(is_card(&messages[0]));
    assert_eq!(messages[0].props["code"], "generation_failed");
    assert_eq!(messages[0].props["status"], "cancelled");
    assert_eq!(approvals_of(&app, &slow, run).await.len(), 1);
    assert_eq!(run_status(&su, run).await, "succeeded");
    assert_eq!(
        ledger_of(&su, run).await,
        vec![(0, 0, true)],
        "one estimated row: the model was asked and reported nothing"
    );
    let_the_backoff_end(&su, job_id).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!(stats.claimed, 0, "{stats:?}");
    assert_eq!(provider.calls(), (2, 0));

    // 2. An outage, twice, and then the provider is back: the third attempt raises the card.
    let down = seed(&su).await;
    pin_env(&su, &down).await;
    provider.fail_next(vec![
        ProviderError::Unreachable("connection refused".into()),
        ProviderError::Unreachable("connection refused".into()),
    ]);
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &down,
        "@hermes 이 사진으로 (down-4820)",
        Some(PHOTO),
    )
    .await;
    let (job_id, _, _) = job_of(&su, run).await;
    let before = provider.calls().0;
    for attempt in 1..=2 {
        let stats = w.drain_once().await.expect("drain");
        assert_eq!(
            (stats.claimed, stats.requeued),
            (1, 1),
            "attempt {attempt} of an outage is requeued: {stats:?}"
        );
        assert!(agent_messages(&app, &down).await.is_empty());
        let_the_backoff_end(&su, job_id).await;
    }
    w.drain_once().await.expect("drain");
    assert_eq!(provider.calls().0 - before, 3, "the outage kept its budget");
    let messages = agent_messages(&app, &down).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(is_card(&messages[0]));
    assert_eq!(
        messages[0].props["status"], "pending",
        "the third attempt raised the card of the answer"
    );
    assert_eq!(run_status(&su, run).await, "awaiting_approval");
}

/// An answer over the size limit is not read (the provider layer says so); for a door turn that is one
/// closed `generation_failed` card — no retry, the run delivered, one estimated ledger row, nothing of
/// the answer anywhere. Anywhere else it is the ordinary, non-retried provider failure, exactly as it
/// is for any other non-retryable error.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_over_the_size_limit_is_one_closed_card_on_a_door_turn_and_the_ordinary_failure_elsewhere(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let too_large = || ProviderError::BodyTooLarge {
        limit: momo_agent_worker::provider::RESPONSE_BODY_MAX_BYTES,
    };

    // A door turn.
    let door = seed(&su).await;
    pin_env(&su, &door).await;
    provider.fail_next(vec![too_large()]);
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &door,
        "@hermes 이 사진으로 (huge-door-4820)",
        Some(PHOTO),
    )
    .await;
    let stats = drain(&w).await;
    assert_eq!((stats.claimed, stats.answered), (1, 1), "{stats:?}");
    assert_eq!(
        provider.calls(),
        (1, 0),
        "not retried: the same answer would come back"
    );
    let messages = agent_messages(&app, &door).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    let card = &messages[0];
    assert!(is_card(card));
    assert_eq!(card.props["code"], "generation_failed");
    assert_eq!(card.body.as_deref(), Some(golden_line("generation_failed")));
    assert_eq!(card.props["status"], "cancelled");
    assert_eq!(card.props["decision_reason"], "generation_failed");
    let approvals = approvals_of(&app, &door, run).await;
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, "cancelled");
    assert!(drafts_of(&app, &door).await.is_empty());
    assert_eq!(run_status(&su, run).await, "succeeded");
    assert_eq!(ledger_of(&su, run).await, vec![(0, 0, true)]);
    let (_, job_status, reason) = job_of(&su, run).await;
    assert_eq!(
        (job_status.as_str(), reason.as_deref()),
        ("done", Some("generation_failed"))
    );
    assert_no_picture_anywhere(&su, &door).await;

    // An ordinary turn (no photo): the same error is the generic provider failure, not a card.
    let plain = seed(&su).await;
    pin_env(&su, &plain).await;
    provider.fail_next(vec![too_large()]);
    let before = provider.calls();
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &plain,
        "@hermes 사진 없이 (huge-plain-4820)",
        None,
    )
    .await;
    let stats = drain(&w).await;
    assert_eq!((stats.claimed, stats.failed), (1, 1), "{stats:?}");
    let after = provider.calls();
    assert_eq!(
        (after.0 - before.0, after.1 - before.1),
        (0, 1),
        "one streamed attempt, no retry"
    );
    let messages = agent_messages(&app, &plain).await;
    assert!(messages.iter().all(|m| !is_card(m)), "{messages:?}");
    assert_eq!(run_status(&su, run).await, "failed");
    let (_, job_status, _) = job_of(&su, run).await;
    assert_eq!(job_status, "failed");
}

// --- #4908: an ordinary turn's picture addresses ---------------------------------------------

/// #4908 — an ordinary turn (the co-hosted Hermes with no photo: the door never opens) whose answer
/// carries `data:image/…` addresses, the way Hermes' API server writes a `MEDIA:` line it could turn into a
/// picture. Message, outbox (the relay hands its `data` to Centrifugo verbatim) and `props` hold none of
/// the base64, and a sentence stands in each place an address was: the model's words around it, its blank
/// lines and the rest of its markup are exactly as written. Every shape the door cuts is cut (a markdown
/// image with a title, a capital scheme, a bare token), a picture just under the provider layer's 12 MiB
/// read limit included — the limit is on the wire, before this cut, and the message write has none. An
/// agent that is not pinned to the co-hosted Hermes gets the same cut. The turn is still one streamed
/// call, one commit, one ledger row, and the run succeeds.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_ordinary_answer_with_a_picture_address_commits_a_sentence_in_its_place_and_no_base64() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let png = picture(48, 48);
    let md = markdown_of(&png);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
    let head: String = b64.chars().take(48).collect();
    let huge = "A".repeat(11 * 1024 * 1024);
    let huge_head = "A".repeat(48);
    // (what, pinned to the co-hosted Hermes, the answer, what is committed, sentences, payload head)
    let cases: Vec<(&str, bool, String, String, usize, &str)> = vec![
        (
            "a picture between words",
            true,
            format!("앞 이야기\n\n{md}\n\n뒤 이야기"),
            format!("앞 이야기\n\n{PICTURE_REMOVED}\n\n뒤 이야기"),
            1,
            &head,
        ),
        (
            "nothing but a picture",
            true,
            md.clone(),
            PICTURE_REMOVED.to_string(),
            1,
            &head,
        ),
        (
            "several, in the shapes the door cuts",
            true,
            format!(
                "{md}\n\n그리고 ![b](Data:Image/GIF;Base64,{b64} \"제목\") 또 data:image/webp;base64,{b64} 끝"
            ),
            format!(
                "{PICTURE_REMOVED}\n\n그리고 {PICTURE_REMOVED} 또 {PICTURE_REMOVED} 끝"
            ),
            3,
            &head,
        ),
        (
            "one just under the read limit",
            true,
            format!("앞\n\n![큰 그림](data:image/png;base64,{huge})\n\n뒤"),
            format!("앞\n\n{PICTURE_REMOVED}\n\n뒤"),
            1,
            &huge_head,
        ),
        (
            "an agent that is not the co-hosted one",
            false,
            format!("앞 이야기\n\n{md}\n\n뒤 이야기"),
            format!("앞 이야기\n\n{PICTURE_REMOVED}\n\n뒤 이야기"),
            1,
            &head,
        ),
    ];
    for (what, cohosted, said, want, sentences, payload_head) in cases {
        let t = seed(&su).await;
        if cohosted {
            pin_env(&su, &t).await;
        }
        provider.say(said);
        let before = provider.calls();
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            &format!("@hermes 그려 줘 ({what}, 4908)"),
            None,
        )
        .await;
        let stats = drain(&w).await;
        assert_eq!(
            (stats.claimed, stats.answered, stats.failed),
            (1, 1, 0),
            "{what}: {stats:?}"
        );
        let after = provider.calls();
        assert_eq!(
            (after.0 - before.0, after.1 - before.1),
            (0, 1),
            "{what}: an ordinary turn streams, once"
        );
        let messages = agent_messages(&app, &t).await;
        assert_eq!(messages.len(), 1, "{what}: {messages:?}");
        assert_eq!(messages[0].kind, "text", "{what}");
        let body = messages[0].body.clone().unwrap_or_default();
        assert_eq!(body, want, "{what}");
        assert_eq!(body.matches(PICTURE_REMOVED).count(), sentences, "{what}");
        assert!(body.len() < 400, "{what}: {} bytes", body.len());
        assert_eq!(run_status(&su, run).await, "succeeded", "{what}");
        assert_eq!(ledger_rows(&su, run).await, 1, "{what}");
        assert!(approvals_of(&app, &t, run).await.is_empty(), "{what}");
        assert_no_data_picture_anywhere(&su, &t, &[payload_head]).await;
    }
}

/// #4908 — what the cut must not do: an answer with no `data:image/` address is committed **byte for
/// byte** as the model wrote it. The texts are the ones a tidy-up, a trim or a re-line would have
/// touched, and the ones that look like a picture or a door and are not one — a `MEDIA:` line, an
/// `http(s)` image, a `file://` address, a `data:` address that is not an image, a request block —
/// all of which are the model's own text on a turn that is not a door turn.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_ordinary_answer_without_a_picture_address_is_committed_byte_for_byte() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let cases: Vec<(&str, String)> = vec![
        ("plain", "그냥 답이에요".to_string()),
        (
            "blank runs and trailing spaces",
            "앞에 공백이 있어요  \n\n\n\n세 번 비운 줄이에요   \n\n끝".to_string(),
        ),
        ("CRLF", "첫 줄\r\n둘째 줄\r\n끝".to_string()),
        (
            "a MEDIA line, an http image and a file address",
            "만들었어요\nMEDIA:/opt/data/cache/images/x.png\n![x](https://example.com/a.png)\nfile:///etc/hosts\n끝"
                .to_string(),
        ),
        (
            "data addresses that are not images, and near misses",
            "data:text/plain;base64,QUJD 와 data:application/pdf;base64,QUJD 와 image/png 와 data:image 와 base64,QUJD"
                .to_string(),
        ),
        (
            "fences that are not a report",
            format!("```json\n{{\"a\":1}}\n```\n{}\n끝", fenced(&still_request())),
        ),
    ];
    for (what, said) in cases {
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        provider.say(said.clone());
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            &format!("@hermes 그냥 답해 ({what}, 4908)"),
            None,
        )
        .await;
        drain(&w).await;
        let messages = agent_messages(&app, &t).await;
        assert_eq!(messages.len(), 1, "{what}: {messages:?}");
        assert_eq!(messages[0].kind, "text", "{what}");
        let body = messages[0].body.clone().unwrap_or_default();
        // `String` equality is byte equality (both are valid UTF-8): the committed bytes are the model's.
        assert_eq!(body, said, "{what}");
        assert!(!body.contains(PICTURE_REMOVED), "{what}");
        assert_eq!(run_status(&su, run).await, "succeeded", "{what}");
        assert!(approvals_of(&app, &t, run).await.is_empty(), "{what}");
    }
}

/// #4908 — the cut comes before the completion report is read: an address inside the fence (here the
/// report's own `summary`) would otherwise ride the card's `props` into the outbox. The prose above the
/// fence is cut the same way, the report is still a report.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_picture_address_inside_a_completion_report_does_not_ride_the_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    let png = picture(40, 40);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
    let head: String = b64.chars().take(48).collect();
    let report = json!({
        "summary": format!("그림 data:image/png;base64,{b64} 도 만들었어요"),
        "actions": [{"text": "그림을 만들었어요"}],
    })
    .to_string();
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    provider.say(format!(
        "작업을 끝냈어요.\n\n{}\n\n```oort:report\n{report}\n```",
        markdown_of(&png)
    ));
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 리포트로 알려 줘 (report-4908)",
        None,
    )
    .await;
    drain(&w).await;
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(
        messages[0].body.as_deref(),
        Some(format!("작업을 끝냈어요.\n\n{PICTURE_REMOVED}").as_str())
    );
    assert_eq!(messages[0].props["kind"], "completion_report");
    assert_eq!(
        messages[0].props["summary"],
        format!("그림 {PICTURE_REMOVED} 도 만들었어요")
    );
    assert_eq!(run_status(&su, run).await, "succeeded");
    assert_no_data_picture_anywhere(&su, &t, &[&head]).await;
}

// --- #8136 (ADR-0218 §22): a words-only 「만들기」 request ------------------------------

/// The body the 「만들기」 form writes, with a tag of the test's own.
fn make_body(tag: &str) -> String {
    format!("움직이는 팀 이모티콘을 만들어 주세요.\n- 움직임: 없음(정지)\n- 크기: 360\n- 요청: 배고파 ({tag})")
}

/// Turn the seeded channel into the 1:1 DM the form opens.
async fn make_it_a_dm(su: &PgPool, t: &Tenant) {
    sqlx::query("UPDATE channel SET kind = 'dm', name = NULL, dm_key = $2 WHERE id = $1")
        .bind(t.channel_id)
        .bind(format!("dm-{}", t.channel_id.simple()))
        .execute(su)
        .await
        .expect("a DM");
}

/// What the send route stamps on the trigger (or a forgery of it).
async fn mark(su: &PgPool, message: Uuid, value: Value) {
    sqlx::query("UPDATE message SET props = COALESCE(props, '{}'::jsonb) || $2 WHERE id = $1")
        .bind(message)
        .bind(json!({ "expressionMake": value }))
        .execute(su)
        .await
        .expect("mark the trigger");
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_persons_words_only_make_request_opens_the_door_without_a_photo() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    make_it_a_dm(&su, &t).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    // The same words without the marker are an ordinary, streamed turn: the text opens nothing.
    enqueue_mention(&su, &worker_pool, &t, &make_body("unmarked-8136"), None).await;
    drain(&w).await;
    assert_eq!(provider.calls(), (0, 1));
    assert!(drafts_of(&app, &t).await.is_empty());

    provider.say(answer(
        "그렸어요!\nMEDIA:/opt/data/cache/images/abc.png",
        Some(&picture(300, 200)),
        Some(&still_request()),
    ));
    // Marked: one plain call, one pending card, one candidate made of words (no source photo).
    let (run, message, _) =
        enqueue_mention(&su, &worker_pool, &t, &make_body("marked-8136"), None).await;
    mark(&su, message, json!(true)).await;
    drain(&w).await;
    assert_eq!(provider.calls(), (1, 1));
    let approvals = approvals_of(&app, &t, run).await;
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, "pending");
    let drafts = drafts_of(&app, &t).await;
    assert_eq!(drafts.len(), 1, "one request, one picture: {drafts:?}");
    assert_eq!(drafts[0].state, "ready");
    assert_eq!(drafts[0].pointer, None, "no photo was given");
    let messages = agent_messages(&app, &t).await;
    let card = messages.last().expect("the card");
    assert!(is_card(card), "{messages:?}");
    assert_eq!(
        card.props["action"]["expression"]["candidates"][0]["origin"]["kind"],
        "generated"
    );
    assert_eq!(run_status(&su, run).await, "awaiting_approval");
    assert_no_picture_anywhere(&su, &t).await;
    // The words instruction rode the turn, and nothing about a photo did.
    let requests = provider.requests();
    let request = requests.last().expect("the door call");
    let directive = momo_workspace_actions::hosted_expression::DIRECTIVE_WORDS;
    assert_eq!(
        request.iter().filter(|m| m.content == directive).count(),
        1,
        "exactly one instruction block"
    );
    assert!(request
        .iter()
        .all(|m| !m.content.contains("/v1/self-media/")
            && m.content != momo_workspace_actions::hosted_expression::DIRECTIVE));

    // The ceiling of waiting cards holds here too, before the model.
    for n in 0..2 {
        add_waiting_card(&worker_pool, &t, &format!("앞선 요청 {n}")).await;
    }
    let before = provider.calls();
    let (capped, message, _) =
        enqueue_mention(&su, &worker_pool, &t, &make_body("capped-8136"), None).await;
    mark(&su, message, json!(true)).await;
    drain(&w).await;
    assert_eq!(provider.calls(), before, "the model was never called");
    assert!(approvals_of(&app, &t, capped).await.is_empty());
    assert_eq!(
        agent_messages(&app, &t)
            .await
            .last()
            .and_then(|m| m.body.clone()),
        Some("승인을 기다리는 카드가 이미 많아요. 먼저 처리해 주세요.".to_string())
    );
}

/// `(outcome, dated by this run)` of the tenant's agent, read as the api reads it.
async fn drawing_of(app: &PgPool, t: &Tenant, run: Uuid) -> Option<(String, bool)> {
    drawing_for(app, t, run, "expression").await
}

async fn drawing_for(
    app: &PgPool,
    t: &Tenant,
    run: Uuid,
    purpose: &'static str,
) -> Option<(String, bool)> {
    let (ws, agent) = (t.workspace_id, t.agent_id);
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            Ok(sqlx::query_as(
                "SELECT d.outcome, d.asked_at = r.started_at FROM agent_drawing d, agent_run r \
                  WHERE d.workspace_id = $1 AND d.agent_member_id = $2 AND d.purpose = $4 AND r.id = $3",
            )
            .bind(ws)
            .bind(agent)
            .bind(run)
            .bind(purpose)
            .fetch_optional(&mut *conn)
            .await?)
        })
    })
    .await
    .expect("read the signal")
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_drawing_signal_is_what_happened_to_the_last_request() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    let other = seed(&su).await;
    make_it_a_dm(&su, &t).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let open = Opts {
        origin: Some(ORIGIN),
        strict: true,
        ..Opts::default()
    };
    let w = worker(&provider, &open).await;
    let drew = |ours: bool| Some(("drew".to_string(), ours));
    let none = |ours: bool| Some(("no_picture".to_string(), ours));
    let ask = async |words: &str| -> Uuid {
        let (run, message, _) =
            enqueue_mention(&su, &worker_pool, &t, &make_body(words), None).await;
        mark(&su, message, json!(true)).await;
        drain(&w).await;
        run
    };

    // An ordinary answer is no request for a picture.
    let (talk, _, _) = enqueue_mention(&su, &worker_pool, &t, "안녕", None).await;
    drain(&w).await;
    assert_eq!(drawing_of(&app, &t, talk).await, None);
    // A picture came.
    provider.say(answer(
        "그렸어요!",
        Some(&picture(300, 200)),
        Some(&still_request()),
    ));
    let first = ask("signal-1").await;
    assert_eq!(drawing_of(&app, &t, first).await, drew(true));
    // Talking about a photo changes nothing.
    provider.say(answer("예쁜 사진이네요.", None, None));
    enqueue_mention(&su, &worker_pool, &t, "이 사진 어때", Some(PHOTO)).await;
    drain(&w).await;
    assert_eq!(drawing_of(&app, &t, first).await, drew(true));
    // A picture that came and could not be given a motion says nothing against the agent.
    provider.say(answer(
        "그렸어요!",
        Some(b"not a picture at all"),
        Some(&preset_request(
            &["bounce"],
            360,
            &[("happy-cat", "기쁜 고양이")],
        )),
    ));
    ask("signal-2").await;
    let messages = agent_messages(&app, &t).await;
    assert_eq!(
        messages.last().and_then(|last| last.body.as_deref()),
        Some(golden_line("assembly_source_invalid")),
        "the failure card stands"
    );
    assert_eq!(drawing_of(&app, &t, first).await, drew(true));
    // …nor does one this side could not put together (the assembler is gone, on both attempts), whatever the card's
    // code says (Low 3).
    provider.say(answer(
        "그렸어요!",
        Some(&picture(300, 200)),
        Some(&preset_request(
            &["bounce"],
            360,
            &[("happy-cat", "기쁜 고양이")],
        )),
    ));
    let broken = worker(
        &provider,
        &Opts {
            assembler: Some(PathBuf::from("/nonexistent-assembler")),
            ..open.clone()
        },
    )
    .await;
    let (lost, message, _) =
        enqueue_mention(&su, &worker_pool, &t, &make_body("signal-lost"), None).await;
    mark(&su, message, json!(true)).await;
    drain(&broken).await;
    let (job, _, _) = job_of(&su, lost).await;
    let_the_backoff_end(&su, job).await;
    drain(&broken).await;
    assert_eq!(
        agent_messages(&app, &t)
            .await
            .last()
            .and_then(|last| last.body.clone()),
        Some(golden_line("generation_failed").to_string()),
        "the failure card stands"
    );
    assert_eq!(drawing_of(&app, &t, first).await, drew(true));
    // …nor a provider that failed while the person talked about a photo: nothing says they asked for one.
    provider.say(answer("예쁜 사진이네요.", None, None));
    provider.fail_next(vec![ProviderError::TimedOut("operation timed out".into())]);
    let (talk, _, _) = enqueue_mention(&su, &worker_pool, &t, "이 사진 어때", Some(PHOTO)).await;
    drain(&w).await;
    assert_eq!(drawing_of(&app, &t, first).await, drew(true));
    let (job, _, _) = job_of(&su, talk).await;
    let_the_backoff_end(&su, job).await;
    drain(&w).await;
    // Words instead of a picture.
    provider.say(answer("지금은 그릴 수 없어요.", None, None));
    let words = ask("signal-3").await;
    assert_eq!(drawing_of(&app, &t, words).await, none(true));
    // A request block with no picture in the answer.
    sqlx::query(
        "UPDATE agent_drawing SET outcome = 'drew', asked_at = asked_at - interval '1 hour'",
    )
    .execute(&su)
    .await
    .unwrap();
    provider.say(answer("그렸어요!", None, Some(&still_request())));
    let empty = ask("signal-4").await;
    assert_eq!(drawing_of(&app, &t, empty).await, none(true));

    // Of two requests the later one stands, whichever ends last.
    let write = async |run: Uuid, outcome: DrawingOutcome| {
        let ws = t.workspace_id;
        with_tenant_tx(&worker_pool, ws, move |conn| {
            Box::pin(record_drawing_in_tx(
                conn,
                ws,
                run,
                DrawingPurpose::Expression,
                outcome,
            ))
        })
        .await
        .expect("write the signal")
    };
    write(first, DrawingOutcome::Drew).await;
    assert_eq!(drawing_of(&app, &t, empty).await, none(true));
    write(empty, DrawingOutcome::Drew).await;
    assert_eq!(drawing_of(&app, &t, empty).await, drew(true));

    // The api's role reads and never writes; another workspace sees nothing.
    let ws = t.workspace_id;
    let refused = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(record_drawing_in_tx(
            conn,
            ws,
            empty,
            DrawingPurpose::Expression,
            DrawingOutcome::Drew,
        ))
    })
    .await;
    assert!(refused.is_err());
    // (No condition on the workspace in the statement: the policy alone answers, security review of #8158, Low 2.)
    for (ws, rows) in [(t.workspace_id, 1i64), (other.workspace_id, 0)] {
        let seen: i64 = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar(
                    "SELECT count(*) FROM agent_drawing WHERE agent_member_id = $1",
                )
                .bind(t.agent_id)
                .fetch_one(&mut *conn)
                .await?)
            })
        })
        .await
        .unwrap();
        assert_eq!(seen, rows);
    }

    // A worker whose door is open leaves it; one that starts with the door shut closes it, once.
    // (It makes no app icons, so other tests' icon rows may close here: this row is what is looked at.)
    w.close_shut_drawing_doors_once().await.unwrap();
    assert_eq!(drawing_of(&app, &t, empty).await, drew(true));
    let shut = worker(&provider, &Opts::default()).await;
    assert!(shut.close_shut_drawing_doors_once().await.unwrap() >= 1);
    assert_eq!(
        drawing_of(&app, &t, empty).await,
        Some(("closed".to_string(), true))
    );
    assert_eq!(shut.close_shut_drawing_doors_once().await.unwrap(), 0);

    // It goes with the agent, and a request that ends after it left writes nothing.
    sqlx::query("DELETE FROM workspace_membership WHERE member_id = $1")
        .bind(t.agent_id)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(drawing_of(&app, &t, empty).await, None);
    write(empty, DrawingOutcome::Drew).await;
    assert_eq!(drawing_of(&app, &t, empty).await, None);
}

/// Colour noise in the middle of a flat 640 px picture: too heavy for 1 MiB at 360, not at 240.
fn heavy_on_a_flat_background() -> Vec<u8> {
    let mut state = 0x9E37_79B9u32;
    let image = image::RgbaImage::from_fn(640, 640, |x, y| {
        if !(80..560).contains(&x) || !(80..560).contains(&y) {
            return image::Rgba([250, 250, 250, 255]);
        }
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let b = state.to_le_bytes();
        image::Rgba([b[1] % 200, b[2] % 200, b[3] % 200, 255])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

/// §22 R9 · R10 · R11: the motion is too large at the size the model named, so the **same** picture is
/// made again smaller (one model call, one card, no failure card), the card says the size it really is,
/// the flat background is gone, and the run is marked as finished behind its card.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_motion_over_the_cap_is_made_smaller_from_the_one_picture_the_model_drew() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    make_it_a_dm(&su, &t).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    provider.say(answer(
        "움직이게 했어요",
        Some(&heavy_on_a_flat_background()),
        Some(&preset_request(&["bounce"], 360, &[("jump-me", "통통")])),
    ));
    let (run, message, _) =
        enqueue_mention(&su, &worker_pool, &t, &make_body("heavy-8136"), None).await;
    mark(&su, message, json!(true)).await;
    drain(&w).await;
    assert_eq!(
        provider.calls(),
        (1, 0),
        "the picture is never asked for twice"
    );
    let approvals = approvals_of(&app, &t, run).await;
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, "pending");
    let cards: Vec<Msg> = agent_messages(&app, &t)
        .await
        .into_iter()
        .filter(is_card)
        .collect();
    assert_eq!(cards.len(), 1, "{cards:?}");
    let large = &cards[0].props["action"]["expression"]["candidates"][0]["media"]["large"];
    assert_eq!(
        (large["width"].as_u64(), large["height"].as_u64()),
        (Some(240), Some(240))
    );
    assert_eq!(
        (large["frameCount"].as_u64(), large["durationMs"].as_u64()),
        (Some(16), Some(640))
    );
    assert!(
        large["bytes"]
            .as_u64()
            .is_some_and(|bytes| bytes <= 1024 * 1024),
        "{large}"
    );
    let stored: Vec<u8> = sqlx::query_scalar(
        "SELECT i.bytes FROM expression_draft_image i WHERE i.workspace_id = $1 AND i.variant = 'large'",
    )
    .bind(t.workspace_id)
    .fetch_one(&su)
    .await
    .expect("the stored picture");
    assert_eq!(large["bytes"].as_u64(), Some(stored.len() as u64));
    let first = image::load_from_memory(&stored).expect("a GIF").to_rgba8();
    assert_eq!(first.get_pixel(120, 4).0[3], 0, "no background is left");
    assert_eq!(first.get_pixel(120, 120).0[3], 255);
    assert_eq!(run_status(&su, run).await, "awaiting_approval");
    let hold: Option<String> =
        sqlx::query_scalar("SELECT input->>'hold' FROM agent_run WHERE id = $1")
            .bind(run)
            .fetch_one(&su)
            .await
            .expect("the run");
    assert_eq!(hold.as_deref(), Some("expression_card"));
}

/// §22 R11: two unanswered pictures of one person are that person's limit, found before the model and
/// again by the proposal; a teammate of the same agent is not held up by them.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn two_unanswered_pictures_stop_the_person_who_asked_and_nobody_else() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    const FIRST: &str = "먼저 온 그림부터 골라 주세요. 그러면 새로 만들게요.";
    let last_words = |messages: Vec<Msg>| messages.last().and_then(|m| m.body.clone());

    let t = seed(&su).await;
    pin_env(&su, &t).await;
    for n in 0..2 {
        add_waiting_card_of(
            &worker_pool,
            &t,
            &format!("앞 그림 {n}"),
            "expression.create",
        )
        .await;
    }
    let (held, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 하나 더 (own-8136)",
        Some(PHOTO),
    )
    .await;
    drain(&w).await;
    assert_eq!(provider.calls(), (0, 0), "the model was never called");
    assert!(approvals_of(&app, &t, held).await.is_empty());
    assert_eq!(
        last_words(agent_messages(&app, &t).await).as_deref(),
        Some(FIRST)
    );

    // The same agent, the same moment, another person.
    let teammate = Tenant {
        human_id: Uuid::new_v4(),
        ..t
    };
    sqlx::query(
        "WITH m AS (INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                    VALUES ($1, $2, 'human', 'active', '멤버 B', $1::text) RETURNING id, workspace_id), \
              w AS (INSERT INTO workspace_membership (workspace_id, member_id, role) \
                    SELECT workspace_id, id, 'member' FROM m) \
         INSERT INTO membership (workspace_id, channel_id, member_id) \
         SELECT workspace_id, $3, id FROM m",
    )
    .bind(teammate.human_id)
    .bind(t.workspace_id)
    .bind(t.channel_id)
    .execute(&su)
    .await
    .expect("a teammate");
    let (theirs, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &teammate,
        "@hermes 나도 (teammate-8136)",
        Some(PHOTO),
    )
    .await;
    drain(&w).await;
    assert_eq!(provider.calls(), (1, 0));
    assert_eq!(
        approvals_of(&app, &t, theirs).await.len(),
        1,
        "the third place"
    );

    // The second picture lands while the model works on a request the gate let through.
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    add_waiting_card_of(&worker_pool, &t, "앞 그림", "expression.create").await;
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 또 (landing-8136)",
        Some(PHOTO),
    )
    .await;
    let hold = Arc::new(Hold::default());
    provider.hold_next_call(&hold);
    let landing = async {
        hold.entered.notified().await;
        add_waiting_card_of(&worker_pool, &t, "끼어든 그림", "expression.create").await;
        hold.release.notify_one();
    };
    tokio::join!(drain(&w), landing);
    assert_eq!(provider.calls(), (2, 0));
    assert!(
        approvals_of(&app, &t, run).await.is_empty(),
        "refused by the proposal"
    );
    assert_eq!(
        last_words(agent_messages(&app, &t).await).as_deref(),
        Some(FIRST)
    );
}

/// #8197: an installation without a notifier. The worker closes a card nobody answered — approval, run and
/// card together, as its own role — a minute after the deadline, and a decision at the same moment wins
/// or loses whole.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_card_past_its_deadline_is_closed_whole_by_the_worker_and_never_over_a_decision() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    let w = worker(
        &provider,
        &Opts {
            origin: Some(ORIGIN),
            strict: true,
            ..Opts::default()
        },
    )
    .await;
    provider.say(answer(
        "만들었어요",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    let mut cards = Vec::new();
    for _ in 0..2 {
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            "@hermes 하나 (late-8197)",
            Some(PHOTO),
        )
        .await;
        drain(&w).await;
        assert_eq!(run_status(&su, run).await, "awaiting_approval");
        cards.push((t, run));
    }
    let lapse = |run: Uuid, ago: &'static str| {
        let su = su.clone();
        async move {
            sqlx::query(
                "WITH a AS (UPDATE approval SET expires_at = now() - $2::text::interval WHERE run_id = $1) \
                 UPDATE agent_run SET deadline_at = now() - $2::text::interval WHERE id = $1",
            )
            .bind(run)
            .bind(ago)
            .execute(&su)
            .await
            .expect("lapse");
        }
    };
    let expired = || async {
        w.expire_overdue_approvals_once()
            .await
            .expect("sweep")
            .expired
    };

    // Just past the deadline is a notifier's, where one runs.
    let (t, run) = &cards[0];
    lapse(*run, "5 seconds").await;
    assert_eq!(expired().await, 0);
    lapse(*run, "2 minutes").await;
    assert_eq!(expired().await, 1);
    let approvals = approvals_of(&app, t, *run).await;
    assert_eq!(
        (approvals[0].status.as_str(), approvals[0].decided_by),
        ("expired", None)
    );
    assert_eq!(run_status(&su, *run).await, "timed_out");
    let card = agent_messages(&app, t)
        .await
        .into_iter()
        .find(is_card)
        .expect("the card");
    assert_eq!(card.props["status"], "expired");
    assert_eq!(card.props["code"], "approval_expired");
    // The offer went with it: no picture bytes and no words of the agent stay behind.
    let left = |t: &Tenant| {
        let (su, workspace) = (su.clone(), t.workspace_id);
        async move {
            sqlx::query_as::<_, (i64, i64, i64)>(
                "SELECT (SELECT count(*) FROM expression_draft_image WHERE workspace_id = $1), \
                        count(*) FILTER (WHERE origin->>'prompt' IS NOT NULL), \
                        count(*) FILTER (WHERE state = 'expired') \
                   FROM expression_draft WHERE workspace_id = $1",
            )
            .bind(workspace)
            .fetch_one(&su)
            .await
            .expect("drafts")
        }
    };
    assert_eq!(left(t).await, (0, 0, 1));
    assert_eq!(expired().await, 0, "once");

    // A person's decision holds the row: the sweep passes it by, and finds nothing after.
    let (t, run) = &cards[1];
    lapse(*run, "2 minutes").await;
    let mut decision = su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM approval WHERE run_id = $1 FOR UPDATE")
        .bind(run)
        .execute(&mut *decision)
        .await
        .expect("lock");
    assert_eq!(expired().await, 0);
    assert_eq!(
        left(t).await,
        (3, 1, 0),
        "a passed-over card keeps its offer"
    );
    sqlx::query(
        "UPDATE approval SET status = 'rejected', decided_by = $2, decided_at = now() WHERE run_id = $1",
    )
    .bind(run)
    .bind(t.human_id)
    .execute(&mut *decision)
    .await
    .expect("decide");
    decision.commit().await.expect("commit");
    assert_eq!(expired().await, 0);
    assert_eq!(approvals_of(&app, t, *run).await[0].status, "rejected");
}

/// Every row here carries a marker and differs from the request that opens the door in one fact.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_make_marker_opens_nothing_outside_a_persons_live_one_to_one_request() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let provider = Scripted::new();
    provider.say(answer(
        "그렸어요!",
        Some(&picture(32, 32)),
        Some(&still_request()),
    ));
    let opts = |strict| Opts {
        origin: Some(ORIGIN),
        strict,
        ..Opts::default()
    };
    let open = worker(&provider, &opts(true)).await;
    let shut = worker(&provider, &opts(false)).await;

    for case in [
        "control",
        "switch off",
        "a string marker",
        "a public channel",
        "an admitted DM",
        "a third member",
        "an agent wrote it",
        "the request was deleted",
        "a child run",
    ] {
        let t = seed(&su).await;
        if case != "a public channel" {
            make_it_a_dm(&su, &t).await;
        }
        pin_env(&su, &t).await;
        let (run, message, _) =
            enqueue_mention(&su, &worker_pool, &t, &make_body(case), None).await;
        let marker = if case == "a string marker" {
            json!("true")
        } else {
            json!(true)
        };
        mark(&su, message, marker).await;
        let twist = match case {
            "an admitted DM" => Some(format!(
                "UPDATE channel SET dm_key = 'admitted:' || id::text WHERE id = '{}'",
                t.channel_id
            )),
            "a third member" => {
                let third = Uuid::new_v4();
                sqlx::query(
                    "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                     VALUES ($1, $2, 'human', 'active', '멤버 B', $3)",
                )
                .bind(third)
                .bind(t.workspace_id)
                .bind(third.to_string())
                .execute(&su)
                .await
                .expect("third member");
                Some(format!(
                    "INSERT INTO membership (workspace_id, channel_id, member_id) \
                     VALUES ('{}', '{}', '{third}')",
                    t.workspace_id, t.channel_id
                ))
            }
            "an agent wrote it" => Some(format!(
                "UPDATE message SET author_member_id = '{}' WHERE id = '{message}'",
                t.agent_id
            )),
            "the request was deleted" => Some(format!(
                "UPDATE message SET state = 'deleted', deleted_at = now() WHERE id = '{message}'"
            )),
            "a child run" => {
                let (parent, _, _) =
                    enqueue_mention(&su, &worker_pool, &t, &make_body("parent-8136"), None).await;
                Some(format!(
                    "UPDATE agent_run SET parent_run_id = '{parent}' WHERE id = '{run}'"
                ))
            }
            _ => None,
        };
        if let Some(sql) = twist {
            sqlx::query(&sql).execute(&su).await.expect(case);
        }
        let before = provider.calls();
        drain(if case == "switch off" { &shut } else { &open }).await;
        let after = provider.calls();
        let doors = after.0 - before.0;
        let cards = agent_messages(&app, &t)
            .await
            .iter()
            .filter(|m| is_card(m))
            .count();
        if case == "control" {
            assert_eq!((doors, cards), (1, 1), "the control opens the door");
        } else {
            assert_eq!((doors, cards), (0, 0), "{case}: the door stays shut");
            assert!(drafts_of(&app, &t).await.is_empty(), "{case}");
            // Not a vacuous zero: the turn ran, as an ordinary streamed one.
            assert!(after.1 > before.1, "{case}: an ordinary turn answered");
        }
    }
}

// --- #8158 (ADR-0240): candidates for a person's own app icon, asked of Hermes directly ------------------

const ICON_CLOSED: &str = "지금은 앱 아이콘 후보를 그릴 수 없어요.";
const ICON_LIMIT: &str = "지금은 앱 아이콘을 더 그릴 수 없어요. 조금 뒤에 다시 부탁해 주세요.";
const ICON_WORDS: &str =
    "이 글은 그대로 맡길 수 없어요. 메일 주소나 이름을 빼고 짧게 다시 부탁해 주세요.";
const ICON_FAILED: &str = "앱 아이콘 후보를 그리지 못했어요. 다시 부탁해 주세요.";
const ICON_CARD: &str = "앱 아이콘 후보를 그려 왔어요. 맥 앱에서 골라 바꿀 수 있어요.";
const NOT_POSTED: &str = "그림은 만들어졌지만 올리지 못했어요.";

struct Icons {
    su: PgPool,
    app: PgPool,
    pool: PgPool,
    t: Tenant,
    provider: Arc<Scripted>,
    api: FakeApi,
    opts: Opts,
}

async fn icons(behavior: ApiBehavior) -> Icons {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    make_it_a_dm(&su, &t).await;
    pin_env(&su, &t).await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let api = FakeApi::start(su.clone(), app.clone(), t.workspace_id, behavior).await;
    Icons {
        pool: pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await,
        provider: Scripted::new(),
        opts: Opts {
            strict: true,
            icons: true,
            api_origin: Some(api.origin()),
            ..Opts::default()
        },
        su,
        app,
        t,
        api,
    }
}

fn stored() -> ApiBehavior {
    ApiBehavior::Store {
        after: AfterStore::Nothing,
    }
}

impl Icons {
    /// A marked request, run to its end.
    async fn ask(&self, words: &str, opts: &Opts) -> Uuid {
        let (run, message, _) = enqueue_mention(&self.su, &self.pool, &self.t, words, None).await;
        sqlx::query("UPDATE message SET props = props || '{\"appIconMake\": true}' WHERE id = $1")
            .bind(message)
            .execute(&self.su)
            .await
            .expect("mark the trigger");
        drain(&worker(&self.provider, opts).await).await;
        run
    }

    async fn last(&self) -> (Option<String>, Value) {
        let messages = agent_messages(&self.app, &self.t).await;
        let last = messages.last().expect("an answer");
        (last.body.clone(), last.props.clone())
    }

    async fn sql(&self, statement: &str, id: Uuid) {
        sqlx::query(statement)
            .bind(id)
            .execute(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{statement}: {error}"));
    }

    async fn signal(&self, run: Uuid) -> Option<String> {
        drawing_for(&self.app, &self.t, run, "app_icon")
            .await
            .map(|(outcome, _)| outcome)
    }

    /// The pictures bound to the last answer, in order.
    async fn bound(&self) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT a.name FROM attachment a \
              WHERE a.workspace_id = $1 AND a.message_id = \
                    (SELECT id FROM message WHERE workspace_id = $1 AND author_member_id = $2 \
                      ORDER BY seq DESC LIMIT 1) ORDER BY a.name",
        )
        .bind(self.t.workspace_id)
        .bind(self.t.agent_id)
        .fetch_all(&self.su)
        .await
        .expect("bound pictures")
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_icon_request_to_hermes_is_one_call_and_one_card_of_four() {
    let w = icons(stored()).await;
    w.provider.say(format!(
        "그렸어요! @everyone\nMEDIA:/opt/data/cache/images/abc.png\n{}",
        markdown_of(&picture(300, 300))
    ));
    let run = w.ask("눈 오는 밤의 여우", &w.opts).await;
    assert_eq!(w.provider.calls(), (1, 0), "one plain call");
    let first = w.provider.requests()[0].clone();
    assert_eq!(first.len(), 2, "no history, no memory: {first:?}");
    assert!(first[0]
        .content
        .contains(momo_workspace_actions::team_ai_hermes_exec::APP_ICON_INSTRUCTION));
    assert_eq!(first[1].content, "요청:\n눈 오는 밤의 여우");

    let (body, props) = w.last().await;
    assert_eq!(
        body.as_deref(),
        Some(ICON_CARD),
        "nothing Hermes wrote is posted"
    );
    assert_eq!(props["kind"], "app_icon");
    assert_eq!(
        props["appIcon"],
        json!({"v": 1, "forMemberId": w.t.human_id})
    );
    assert_eq!(
        w.bound().await,
        [
            "app-icon-1.png",
            "app-icon-2.png",
            "app-icon-3.png",
            "app-icon-4.png"
        ]
    );
    assert_eq!(w.api.seen().len(), 1, "one upload");
    assert_eq!(w.api.seen()[0].body, picture(300, 300));
    assert_eq!(run_status(&w.su, run).await, "succeeded");
    assert_eq!(ledger_of(&w.su, run).await, [(120, 40, false)]);
    assert!(
        approvals_of(&w.app, &w.t, run).await.is_empty(),
        "no approval"
    );
    assert_eq!(w.signal(run).await.as_deref(), Some("drew"));
    assert_eq!(
        drawing_of(&w.app, &w.t, run).await,
        None,
        "an icon is no expression"
    );

    // The same words again are another conversation for Hermes.
    w.ask("눈 오는 밤의 여우", &w.opts).await;
    let again = w.provider.requests()[1].clone();
    assert_eq!(again[1].content, first[1].content);
    assert_ne!(again[0].content, first[0].content, "a mark of its own");
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_icon_request_with_a_shut_door_calls_nothing() {
    let w = icons(stored()).await;
    w.provider.say(markdown_of(&picture(300, 300)));
    for (label, opts) in [
        (
            "strict",
            Opts {
                strict: false,
                ..w.opts.clone()
            },
        ),
        (
            "origin",
            Opts {
                api_origin: None,
                ..w.opts.clone()
            },
        ),
    ] {
        let run = w.ask("여우", &opts).await;
        assert_eq!(w.provider.calls(), (0, 0), "{label}");
        let (body, props) = w.last().await;
        assert_eq!(body.as_deref(), Some(ICON_CLOSED), "{label}");
        assert!(props.get("kind").is_none() && props.get("appIcon").is_none());
        assert_eq!(w.signal(run).await.as_deref(), Some("closed"), "{label}");
        assert_eq!(run_status(&w.su, run).await, "succeeded");
    }
    // A guest is told the same, and the door is not said to be shut for the others.
    w.sql(
        "DELETE FROM agent_drawing WHERE workspace_id = $1",
        w.t.workspace_id,
    )
    .await;
    let guest = "UPDATE workspace_membership SET role = 'guest' WHERE member_id = $1";
    w.sql(guest, w.t.human_id).await;
    let run = w.ask("여우", &w.opts).await;
    assert_eq!(w.provider.calls(), (0, 0));
    assert_eq!(w.last().await.0.as_deref(), Some(ICON_CLOSED));
    assert_eq!(w.signal(run).await, None);
    let member = "UPDATE workspace_membership SET role = 'member' WHERE member_id = $1";
    w.sql(member, w.t.human_id).await;

    // A process that makes none, and a conversation that is not of two: ordinary, streamed turns.
    w.provider.say("알겠어요");
    let off = Opts {
        icons: false,
        ..w.opts.clone()
    };
    w.ask("여우", &off).await;
    assert_eq!(w.provider.calls(), (0, 1));
    w.sql(
        "UPDATE channel SET dm_key = 'group:' || id::text WHERE id = $1",
        w.t.channel_id,
    )
    .await;
    w.ask("여우", &w.opts).await;
    assert_eq!(w.provider.calls(), (0, 2));
    assert_eq!(w.last().await.0.as_deref(), Some("알겠어요"));
    assert!(w.api.seen().is_empty());

    // A worker that starts with the door shut takes the word back, for icons alone.
    let runs = [
        ("app_icon", DrawingPurpose::AppIcon),
        ("expression", DrawingPurpose::Expression),
    ];
    for (_, purpose) in runs {
        let ws = w.t.workspace_id;
        with_tenant_tx(&w.pool, ws, move |conn| {
            Box::pin(record_drawing_in_tx(
                conn,
                ws,
                run,
                purpose,
                DrawingOutcome::Drew,
            ))
        })
        .await
        .unwrap();
    }
    let no_origin = Opts {
        api_origin: None,
        ..w.opts.clone()
    };
    worker(&w.provider, &w.opts)
        .await
        .close_shut_drawing_doors_once()
        .await
        .unwrap();
    assert_eq!(w.signal(run).await.as_deref(), Some("drew"));
    worker(&w.provider, &no_origin)
        .await
        .close_shut_drawing_doors_once()
        .await
        .unwrap();
    assert_eq!(w.signal(run).await.as_deref(), Some("closed"));
    let expression = drawing_of(&w.app, &w.t, run).await;
    assert_eq!(
        expression.map(|(outcome, _)| outcome).as_deref(),
        Some("drew")
    );
}

/// The helper's hand-over and the words a person writes to Hermes themselves pass the same rules of shape. What does not
/// is answered before the call is counted, and what does is sent as those rules left it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_icon_request_hands_on_only_words_of_the_helpers_shape() {
    let w = icons(stored()).await;
    w.provider.say(markdown_of(&picture(300, 300)));
    let counted = async |run: Uuid| -> bool {
        sqlx::query_scalar(
            "SELECT COALESCE(input ? 'app_icon_calls', false) FROM agent_run WHERE id = $1",
        )
        .bind(run)
        .fetch_one(&w.su)
        .await
        .expect("the run")
    };
    let long = "가".repeat(1_201);
    for (label, words) in [
        ("a file mark", "여우\nMEDIA:/opt/data/cache/images/abc.png"),
        ("a wide file mark", "ＭＥＤＩＡ：/etc/passwd 여우"),
        (
            "a file mark with a gap in it",
            "ME\u{200b}DIA:/etc/passwd 여우",
        ),
        ("a file mark a fence hides", "MED```IA:/etc/passwd 여우"),
        ("one letter", "\u{200b} 여 \u{feff}"),
        ("too long", long.as_str()),
    ] {
        let run = w.ask(words, &w.opts).await;
        assert_eq!(w.provider.calls(), (0, 0), "{label}: Hermes hears nothing");
        let (body, props) = w.last().await;
        assert_eq!(body.as_deref(), Some(ICON_WORDS), "{label}");
        assert!(props.get("kind").is_none(), "{label}");
        assert!(!counted(run).await, "{label}: it cost a call");
        assert_eq!(w.signal(run).await, None, "{label}: says nothing of Hermes");
        assert_eq!(run_status(&w.su, run).await, "succeeded", "{label}");
    }
    let run = w.ask("눈\u{200b} 오는\n\n밤의 ```여우```", &w.opts).await;
    assert_eq!(w.provider.calls(), (1, 0));
    assert_eq!(
        w.provider.requests()[0][1].content,
        "요청:\n눈 오는 밤의 여우"
    );
    assert!(counted(run).await);
    assert_eq!(w.last().await.0.as_deref(), Some(ICON_CARD));
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_icon_request_that_fails_is_one_sentence_and_no_card() {
    let w = icons(stored()).await;
    let one = markdown_of(&picture(300, 300));
    let drew = "UPDATE agent_drawing SET outcome = 'drew', asked_at = now() - interval '1 hour' WHERE workspace_id = $1";
    w.provider.say(one.clone());
    w.ask("여우", &w.opts).await;
    let cases: Vec<(&str, String, Option<ProviderError>, &str)> = vec![
        ("words", "못 그려요.".into(), None, "no_picture"),
        ("two pictures", format!("{one}\n{one}"), None, "drew"),
        (
            "an outage",
            one.clone(),
            Some(ProviderError::TimedOut("operation timed out".into())),
            "no_picture",
        ),
        (
            "an answer too large",
            one.clone(),
            Some(ProviderError::BodyTooLarge { limit: 1 }),
            "drew",
        ),
    ];
    for (label, said, failure, signal) in cases {
        // (each on a fresh budget: the person's ten minutes are another test's)
        w.sql(
            "UPDATE agent_run SET input = input - 'app_icon_calls' WHERE workspace_id = $1",
            w.t.workspace_id,
        )
        .await;
        w.sql(drew, w.t.workspace_id).await;
        let (calls, uploads) = (w.provider.calls().0, w.api.seen().len());
        w.provider.say(said);
        w.provider.fail_next(failure.into_iter().collect());
        let run = w.ask("여우", &w.opts).await;
        assert_eq!(
            w.provider.calls(),
            (calls + 1, 0),
            "{label}: once, never again"
        );
        let (body, props) = w.last().await;
        assert_eq!(body.as_deref(), Some(ICON_FAILED), "{label}");
        assert!(props.get("kind").is_none(), "{label}");
        assert_eq!(w.signal(run).await.as_deref(), Some(signal), "{label}");
        assert_eq!(w.api.seen().len(), uploads, "{label}: nothing is uploaded");
        assert_eq!(run_status(&w.su, run).await, "succeeded", "{label}");
    }

    // The conversation stops being of two while Hermes draws.
    let hold = Arc::new(Hold::default());
    w.provider.say(one.clone());
    w.provider.hold_next_call(&hold);
    let grows = async {
        hold.entered.notified().await;
        w.sql(
            "UPDATE channel SET dm_key = 'group:' || id::text WHERE id = $1",
            w.t.channel_id,
        )
        .await;
        hold.release.notify_one();
    };
    w.sql(
        "UPDATE agent_run SET input = input - 'app_icon_calls' WHERE workspace_id = $1",
        w.t.workspace_id,
    )
    .await;
    tokio::join!(w.ask("여우", &w.opts), grows);
    let (body, props) = w.last().await;
    assert_eq!(body.as_deref(), Some(NOT_POSTED));
    assert!(props.get("kind").is_none() && w.bound().await.is_empty());

    // The picture came and the api would not take it: said so, without a card.
    let shut = icons(ApiBehavior::Status(422)).await;
    shut.provider.say(one);
    let run = shut.ask("여우", &shut.opts).await;
    let (body, props) = shut.last().await;
    assert_eq!(body.as_deref(), Some(NOT_POSTED));
    assert!(
        props.get("kind").is_none() && props.get("appIcon").is_none(),
        "{props}"
    );
    assert_eq!(shut.signal(run).await, None, "neither for nor against");
    assert_eq!(shut.api.seen().len(), 1, "one upload, no retry");
}

/// `run` has called `calls` times, `ago`.
async fn called(w: &Icons, run: Uuid, calls: i64, ago: &str) {
    sqlx::query(
        "UPDATE agent_run SET input = COALESCE(input, '{}'::jsonb) || jsonb_build_object('app_icon_calls', \
            (SELECT jsonb_agg((clock_timestamp() - $3::interval)::text) FROM generate_series(1, $2))) \
          WHERE id = $1",
    )
    .bind(run)
    .bind(calls)
    .bind(ago)
    .execute(&w.su)
    .await
    .expect("stamp the calls");
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_persons_icon_calls_are_counted_over_both_roads_and_never_given_back() {
    use momo_agent::app_icon::{take_call_in_tx, IconRefused};
    let w = icons(stored()).await;
    w.provider.say("알겠어요");
    let other = seed(&w.su).await;
    let ws = w.t.workspace_id;
    let run_of = async |words: &str| enqueue_mention(&w.su, &w.pool, &w.t, words, None).await;
    let take = async |run: Uuid, person: Uuid, left: i64| {
        with_tenant_tx(&w.pool, ws, move |conn| {
            Box::pin(take_call_in_tx(conn, ws, run, person, 4, left))
        })
        .await
        .expect("judge a call")
    };
    let me = w.t.human_id;
    // The earlier calls were another agent's run (the helper's road), of a message that is gone now.
    let (earlier, message, _) = run_of("앞의 부탁").await;
    for statement in [
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         SELECT gen_random_uuid(), workspace_id, 'agent', 'active', 'helper', 'helper-8158' FROM agent_run WHERE id = $1",
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id) \
         SELECT m.id, m.workspace_id, 'x', 'https://x.invalid/v1', NULL FROM member m \
           JOIN agent_run r ON r.workspace_id = m.workspace_id AND r.id = $1 WHERE m.handle = 'helper-8158'",
        "UPDATE agent_run r SET agent_member_id = m.id FROM member m \
          WHERE r.id = $1 AND m.workspace_id = r.workspace_id AND m.handle = 'helper-8158'",
    ] {
        w.sql(statement, earlier).await;
    }
    w.sql(
        "UPDATE message SET deleted_at = now(), state = 'deleted', body = NULL WHERE id = $1",
        message,
    )
    .await;
    called(&w, earlier, 5, "1 minute").await;
    // Two at once for the one place that is left.
    let (one, _, _) = run_of("하나").await;
    let (two, _, _) = run_of("둘").await;
    // (the first has judged and not committed when the second comes: it waits, and then counts the first)
    let slow = with_tenant_tx(&w.pool, ws, move |conn| {
        Box::pin(async move {
            let taken = take_call_in_tx(conn, ws, one, me, 4, 200).await?;
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
            Ok(taken)
        })
    });
    let second = async {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        take(two, me, 200).await
    };
    let (first, second) = tokio::join!(slow, second);
    assert_eq!(first.unwrap(), Ok(()));
    assert_eq!(second, Err(IconRefused::Window));
    // Somebody else's day is their own.
    let (stranger, _, _) = enqueue_mention(&w.su, &w.pool, &other, "남", None).await;
    let elsewhere = other.workspace_id;
    let person = other.human_id;
    let taken = with_tenant_tx(&w.pool, elsewhere, move |conn| {
        Box::pin(take_call_in_tx(conn, elsewhere, stranger, person, 4, 200))
    })
    .await
    .unwrap();
    assert_eq!(taken, Ok(()));

    // The turn itself: refused with the sentence, before Hermes.
    called(&w, earlier, 6, "1 minute").await;
    for run in [one, two] {
        w.sql(
            "UPDATE agent_run SET input = input - 'app_icon_calls' WHERE id = $1",
            run,
        )
        .await;
    }
    drain(&worker(&w.provider, &w.opts).await).await;
    let before = w.provider.calls();
    let run = w.ask("여우", &w.opts).await;
    assert_eq!(w.provider.calls(), before);
    assert_eq!(w.last().await.0.as_deref(), Some(ICON_LIMIT));
    assert_eq!(
        w.signal(run).await,
        None,
        "a limit says nothing about the agent"
    );

    // The day, the pictures left, and what one request may cost.
    called(&w, earlier, 10, "5 hours").await;
    assert_eq!(take(one, me, 200).await, Err(IconRefused::Day));
    called(&w, earlier, 9, "5 hours").await;
    assert_eq!(take(one, me, 3).await, Err(IconRefused::Pictures));
    assert_eq!(take(one, me, 200).await, Ok(()));
    called(&w, earlier, 5, "25 hours").await;
    assert_eq!(take(one, me, 200).await, Ok(()));
    assert_eq!(take(one, me, 200).await, Err(IconRefused::Spent));
}

/// This turn never reaches the checks an ordinary turn makes right before its model is called, so it makes them itself.
/// A trigger of the test's own changes the world at the one moment between the gate and the call: when the call is
/// counted.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_changed_while_an_icon_turn_was_judged_is_seen_before_hermes_is_called() {
    let changes = [
        (
            "the agent is archived",
            "UPDATE agent SET classification_status = 'classified', classification = 'team', \
                    classification_source = 'team_registration', classified_at = now() \
              WHERE member_id = NEW.agent_member_id; \
             INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, archived_at, archived_by) \
             SELECT NEW.workspace_id, NEW.agent_member_id, 'archived', now(), owner_human_id FROM agent \
              WHERE member_id = NEW.agent_member_id;",
            "cancelled",
        ),
        (
            "the run's time is up",
            "UPDATE agent_run SET deadline_at = now() - interval '1 second' WHERE id = NEW.id;",
            "failed",
        ),
        (
            "the person has left",
            "UPDATE membership SET left_at = now() WHERE channel_id = NEW.channel_id \
                AND member_id <> NEW.agent_member_id;",
            "failed",
        ),
    ];
    for (label, change, status) in changes {
        let w = icons(stored()).await;
        w.provider.say(markdown_of(&picture(300, 300)));
        let drop = "DROP TRIGGER IF EXISTS t8158 ON agent_run; DROP FUNCTION IF EXISTS t8158()";
        let make = format!(
            "{drop}; CREATE FUNCTION t8158() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ \
             BEGIN {change} RETURN NULL; END $$; \
             CREATE TRIGGER t8158 AFTER UPDATE ON agent_run FOR EACH ROW \
             WHEN (NEW.workspace_id = '{}' AND NEW.input ? 'app_icon_calls' AND NOT OLD.input ? 'app_icon_calls') \
             EXECUTE FUNCTION t8158()",
            w.t.workspace_id
        );
        sqlx::raw_sql(&make)
            .execute(&w.su)
            .await
            .expect("the trigger");
        let run = w.ask("여우", &w.opts).await;
        sqlx::raw_sql(drop).execute(&w.su).await.expect("drop");
        let counted: bool =
            sqlx::query_scalar("SELECT input ? 'app_icon_calls' FROM agent_run WHERE id = $1")
                .bind(run)
                .fetch_one(&w.su)
                .await
                .unwrap();
        assert!(counted, "{label}: control, the gate let it through");
        assert_eq!(w.provider.calls(), (0, 0), "{label}");
        assert!(
            agent_messages(&w.app, &w.t).await.is_empty(),
            "{label}: nothing is posted"
        );
        assert_eq!(
            run_status(&w.su, run).await,
            status,
            "{label}: the run is closed"
        );
    }
}

// --- ADR-0245 CQ2-8 (#8097): a result the database refuses, and Hermes is not asked again ------------------

/// One try and three more.
const EVERY_TRY: i64 = 4;

/// What a turn left on its job, if anything.
async fn left_on(su: &PgPool, run: Uuid) -> Option<Value> {
    sqlx::query_scalar(
        "SELECT payload->'finish_only' FROM outbox \
          WHERE kind = 'agent_job' AND (payload->>'run_id')::uuid = $1",
    )
    .bind(run)
    .fetch_one(su)
    .await
    .expect("the run's job")
}

/// CQ-A 22, CQ10 24. Hermes has answered; what the room was to be shown of it is refused four times. The turn
/// used to begin again and ask Hermes for another picture. Now the next claim puts the failure card up, and
/// what Hermes was paid for is on the ledger once.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_hermes_drew_is_not_drawn_again_when_the_database_refuses_the_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let drawn = picture(48, 48);
    for (case, said, refused) in [
        (
            "the card of a picture that came",
            answer("만들었어요", Some(&drawn), Some(&still_request())),
            "card",
        ),
        (
            "the card of one that did not",
            answer("만들었어요", None, Some(&still_request())),
            "card",
        ),
        (
            "words about the photo",
            "사진이 참 좋네요.".to_string(),
            "words",
        ),
    ] {
        reset_instance(&su).await;
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        let provider = Scripted::new();
        let w = worker(
            &provider,
            &Opts {
                origin: Some(ORIGIN),
                strict: true,
                ..Opts::default()
            },
        )
        .await;
        provider.say(said);
        let write = match refused {
            "card" => Write::cards_of(t.agent_id),
            _ => Write::words_of(t.agent_id),
        };
        let refusal = Refusal::of(&su, write, EVERY_TRY).await;
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            "@hermes 이 사진으로 (8097)",
            Some(PHOTO),
        )
        .await;
        let (job_id, _, _) = job_of(&su, run).await;
        let stats = w.drain_once().await.expect("drain");
        assert_eq!((stats.claimed, stats.requeued), (1, 1), "{case}: {stats:?}");
        assert!(agent_messages(&app, &t).await.is_empty(), "{case}");
        let left = left_on(&su, run).await;
        let paid = ledger_of(&su, run).await;

        let_the_backoff_end(&su, job_id).await;
        let stats = w.drain_once().await.expect("drain");
        assert_eq!((stats.claimed, stats.answered), (1, 1), "{case}: {stats:?}");
        assert_eq!(provider.calls(), (1, 0), "{case}: Hermes was asked once");
        let messages = agent_messages(&app, &t).await;
        assert_eq!(messages.len(), 1, "{case}: {messages:?}");
        assert!(is_card(&messages[0]), "{case}");
        assert_eq!(messages[0].props["code"], "generation_failed", "{case}");
        assert_eq!(messages[0].props["status"], "cancelled", "{case}");
        assert_eq!(run_status(&su, run).await, "succeeded", "{case}");
        assert_eq!(
            ledger_of(&su, run).await,
            [(120, 40, false)],
            "{case}: once"
        );
        assert_eq!(job_of(&su, run).await.1, "done", "{case}");
        assert_eq!(
            left,
            Some(json!({"end": {"card": "generation_failed"},
                        "spent": {"prompt": 120, "completion": 40, "cached": 0, "reasoning": 0,
                                  "estimated": false, "searches": 0, "model": "hermes-agent"}})),
            "{case}"
        );
        assert!(
            paid.is_empty(),
            "{case}: paid for with the card, not before"
        );
        refusal.lift().await;
    }
}

/// The same for the app icon a person asked Hermes for. The turn used to end with the job closed and nobody
/// told.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_app_icon_the_database_refuses_is_one_sentence_and_no_second_call() {
    let w = icons(stored()).await;
    w.provider.say(markdown_of(&picture(300, 300)));
    let refusal = Refusal::of(&w.su, Write::words_of(w.t.agent_id), EVERY_TRY).await;
    let run = w.ask("눈 오는 밤의 여우", &w.opts).await;
    assert!(agent_messages(&w.app, &w.t).await.is_empty());
    let left = left_on(&w.su, run).await;
    let_the_backoff_end(&w.su, job_of(&w.su, run).await.0).await;
    drain(&worker(&w.provider, &w.opts).await).await;
    assert_eq!(w.provider.calls(), (1, 0), "Hermes was asked once");
    assert_eq!(w.api.seen().len(), 1, "and one sheet went up");
    let messages = agent_messages(&w.app, &w.t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(messages[0].body.as_deref(), Some(ICON_FAILED));
    assert_eq!(run_status(&w.su, run).await, "succeeded");
    assert_eq!(ledger_of(&w.su, run).await, [(120, 40, false)]);
    assert_eq!(
        left.map(|left| left["end"].clone()),
        Some(json!({"sentence": "app_icon_failed"}))
    );
    refusal.lift().await;
}

/// While Hermes draws, somebody archives the channel, or the agent, or a conversation takes nothing new any more. Neither the picture nor the card that says there is
/// none may be put up there any more, and no other claim could: the turn is over at the first. It used to be
/// written four times over, claim after claim, twelve times, while every other request of the server waited.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn no_card_is_put_up_where_the_agent_may_no_longer_speak() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let drawn = picture(48, 48);
    let changes = [
        (
            "the channel is archived",
            "UPDATE channel SET archived_at = now() WHERE id = (SELECT channel_id FROM agent_run WHERE id = $1)",
            "channel_archived",
        ),
        (
            "the agent is archived",
            "WITH team AS (UPDATE agent SET classification_status = 'classified', classification = 'team', \
                     classification_source = 'team_registration', classified_at = now() \
                   WHERE member_id = (SELECT agent_member_id FROM agent_run WHERE id = $1) \
               RETURNING workspace_id, member_id, owner_human_id) \
             INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, archived_at, archived_by) \
             SELECT workspace_id, member_id, 'archived', now(), owner_human_id FROM team",
            "team_agent_archived",
        ),
        // ADR-0241 D6 (#8175): somebody they sit with in a conversation is suspended, and it takes nothing new.
        (
            "the conversation is shut",
            "UPDATE member SET status = 'suspended' WHERE display_name = '멤버 B' \
                AND workspace_id = (SELECT workspace_id FROM agent_run WHERE id = $1)",
            "dm_unavailable",
        ),
    ];
    for (change, sql, code) in changes {
        for (case, png) in [("a picture came", Some(&drawn[..])), ("none came", None)] {
            reset_instance(&su).await;
            let t = seed(&su).await;
            if code == "dm_unavailable" {
                make_it_a_dm(&su, &t).await;
                let (workspace, room, other) = (t.workspace_id, t.channel_id, Uuid::new_v4());
                sqlx::raw_sql(&format!(
                    "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{other}', '{workspace}', 'human', '멤버 B', '{other}'); \
                     INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{workspace}', '{other}', 'member'); \
                     INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{workspace}', '{room}', '{other}')"
                ))
                .execute(&su)
                .await
                .expect("somebody else sits there");
            }
            pin_env(&su, &t).await;
            let provider = Scripted::new();
            let w = worker(
                &provider,
                &Opts {
                    origin: Some(ORIGIN),
                    strict: true,
                    ..Opts::default()
                },
            )
            .await;
            provider.say(answer("만들었어요", png, Some(&still_request())));
            let (run, _, _) = enqueue_mention(
                &su,
                &worker_pool,
                &t,
                "@hermes 이 사진으로 (gone-8097)",
                Some(PHOTO),
            )
            .await;
            let hold = Arc::new(Hold::default());
            provider.hold_next_call(&hold);
            let meanwhile = async {
                hold.entered.notified().await;
                sqlx::query(sql)
                    .bind(run)
                    .execute(&su)
                    .await
                    .expect("somebody archives it");
                hold.release.notify_one();
            };
            let (stats, ()) = tokio::join!(w.drain_once(), meanwhile);
            let stats = stats.expect("drain");
            assert_eq!(
                (stats.claimed, stats.skipped),
                (1, 1),
                "{change}, {case}: {stats:?}"
            );
            let (_, status, note) = job_of(&su, run).await;
            assert_eq!(status, "done", "{change}, {case}: over at once, {note:?}");
            let (status, why): (String, Option<String>) =
                sqlx::query_as("SELECT status::text, error->>'code' FROM agent_run WHERE id = $1")
                    .bind(run)
                    .fetch_one(&su)
                    .await
                    .expect("the run");
            assert_eq!(
                (status.as_str(), why.as_deref()),
                ("cancelled", Some(code)),
                "{change}, {case}"
            );
            assert!(
                agent_messages(&app, &t).await.is_empty(),
                "{change}, {case}: nothing is put up"
            );
            assert_eq!(waiting_cards(&su, &t).await, 0, "{change}, {case}");
            assert_eq!(provider.calls(), (1, 0), "{change}, {case}");
            assert_eq!(
                ledger_of(&su, run).await,
                [(120, 40, false)],
                "{change}, {case}: and paid for once"
            );
        }
    }
}

/// CQ2-8 · 9. An agent that is pinned to a model of its own is billed under that name, whichever claim puts the failure
/// card up. The next one knows only what the job says.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_card_of_the_next_claim_names_the_model_that_drew() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    for refused in [0, EVERY_TRY] {
        reset_instance(&su).await;
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        sqlx::query(
            "UPDATE agent_provider_pin SET model_provider = 'openai-codex', model_id = 'gpt-9-picture' \
              WHERE agent_member_id = $1",
        )
        .bind(t.agent_id)
        .execute(&su)
        .await
        .expect("a model of its own");
        let provider = Scripted::new();
        let w = worker(
            &provider,
            &Opts {
                origin: Some(ORIGIN),
                strict: true,
                ..Opts::default()
            },
        )
        .await;
        provider.say(answer("만들었어요", None, Some(&still_request())));
        let refusal = Refusal::of(&su, Write::cards_of(t.agent_id), refused).await;
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            "@hermes 이 사진으로 (model-8097)",
            Some(PHOTO),
        )
        .await;
        w.drain_once().await.expect("drain");
        if refused > 0 {
            assert!(left_on(&su, run).await.is_some(), "control: it was refused");
            let_the_backoff_end(&su, job_of(&su, run).await.0).await;
            w.drain_once().await.expect("drain");
        }
        let named: Vec<(String, i32)> =
            sqlx::query_as("SELECT model, prompt_tokens FROM usage_ledger WHERE run_id = $1")
                .bind(run)
                .fetch_all(&su)
                .await
                .expect("the ledger");
        assert_eq!(
            named,
            [("gpt-9-picture".to_string(), 120)],
            "refused {refused} times"
        );
        refusal.lift().await;
    }
}

/// F31, CQ10 25. A worker that dies while Hermes draws leaves no trace of the picture it asked for, and every
/// new claim used to ask for another one, up to the ordinary eight. One death is made good; after the second
/// the person is told. (An outage draws nothing and keeps its budget:
/// `a_provider_deadline_gets_two_attempts_but_an_outage_keeps_its_budget`.)
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_picture_whose_workers_die_is_asked_for_twice_at_most() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    let drawn = picture(48, 48);
    for (deaths, calls, status) in [(1, 1, "pending"), (2, 0, "cancelled")] {
        reset_instance(&su).await;
        let t = seed(&su).await;
        pin_env(&su, &t).await;
        let provider = Scripted::new();
        provider.say(answer("만들었어요", Some(&drawn), Some(&still_request())));
        let w = worker(
            &provider,
            &Opts {
                origin: Some(ORIGIN),
                strict: true,
                ..Opts::default()
            },
        )
        .await;
        let (run, _, _) = enqueue_mention(
            &su,
            &worker_pool,
            &t,
            "@hermes 이 사진으로 (dead-8097)",
            Some(PHOTO),
        )
        .await;
        sqlx::query(
            "UPDATE outbox SET status = 'processing', attempts = $2, lease_owner = uuidv7(), \
                    lease_acquired_at = now() - interval '10 minutes', \
                    lease_expires_at = now() - interval '5 minutes' WHERE id = $1",
        )
        .bind(job_of(&su, run).await.0)
        .bind(deaths)
        .execute(&su)
        .await
        .expect("so many workers have died with it");
        drain(&w).await;
        assert_eq!(provider.calls(), (calls, 0), "after {deaths} deaths");
        let messages = agent_messages(&app, &t).await;
        assert_eq!(messages.len(), 1, "after {deaths} deaths: {messages:?}");
        assert!(is_card(&messages[0]));
        assert_eq!(messages[0].props["status"], status, "after {deaths} deaths");
        if calls == 0 {
            assert_eq!(messages[0].props["code"], "generation_failed");
        }
    }
}

/// CQ5-5. A worker with several seats is stopped while Hermes draws. Its turn is cut off, and the picture may be there all the
/// same: the next worker asks for it once more, and when that one is stopped too the person is told. Handed back, the job
/// does not look like one whose worker has died, so it is the seat that has to know what its turn had asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_picture_cut_off_by_two_deployments_is_asked_for_twice_at_most() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw").await;
    let worker_pool = pool_as("momo_worker", "MOMO_WORKER_PASSWORD", "momo_worker_dev_pw").await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    pin_env(&su, &t).await;
    let provider = Scripted::new();
    provider.say(answer(
        "만들었어요",
        Some(&picture(48, 48)),
        Some(&still_request()),
    ));
    let opts = Opts {
        origin: Some(ORIGIN),
        strict: true,
        seats: 2,
        ..Opts::default()
    };
    let (run, _, _) = enqueue_mention(
        &su,
        &worker_pool,
        &t,
        "@hermes 이 사진으로 (cut-8097)",
        Some(PHOTO),
    )
    .await;
    for cut in 1..=2 {
        let hold = Arc::new(Hold::default());
        provider.hold_next_call(&hold);
        let w = Arc::new(worker(&provider, &opts).await);
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let running = tokio::spawn(async move {
            w.run(async { drop(stopped.await) }).await;
        });
        hold.entered.notified().await;
        stop.send(()).expect("the worker runs");
        running.await.expect("and leaves");
        assert_eq!(provider.calls(), (cut, 0));
        let job = job_of(&su, run).await;
        assert_eq!(job.1, "pending", "after {cut}: {job:?}");
        assert!(agent_messages(&app, &t).await.is_empty(), "after {cut}");
    }
    let_the_backoff_end(&su, job_of(&su, run).await.0).await;
    drain(&worker(&provider, &opts).await).await;
    assert_eq!(provider.calls(), (2, 0), "nobody asks a third time");
    let messages = agent_messages(&app, &t).await;
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(is_card(&messages[0]));
    assert_eq!(messages[0].props["status"], "cancelled");
    assert_eq!(messages[0].props["code"], "generation_failed");
    let paid = ledger_of(&su, run).await;
    assert!(
        paid.len() == 2
            && paid
                .iter()
                .all(|(prompt, _, estimated)| *prompt > 0 && *estimated),
        "both calls are paid for, as much as can be known of them: {paid:?}"
    );
}
