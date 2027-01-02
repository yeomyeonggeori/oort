//! The growing answer — one message per turn instead of one per flush
//! (#1130 전제①).
//!
//! ## What this is, and what it is not
//!
//! This is the **producer side** of the streaming edit contract: the exact
//! sequence a streaming provider performs, expressed once so every provider does
//! it the same way. [`MessageStream`] runs in-process against
//! `momo-messaging`; an out-of-process adapter (prime, hermes) performs the
//! identical two calls over REST — `POST …/messages` then
//! `PATCH …/messages/{id}` with a `stream` block — and inherits the same rules.
//!
//! Since #1161 it is also what `AgentWorker::run_turn` does with its own turns.
//! The flip was waiting on ADR-0155 결정 5, which is now decided and shipped: a
//! run cancelled between enqueue and commit still posts nothing when nothing was
//! streamed, but a run that had already started streaming has a message in the
//! channel, and [`close_run_stream`] is what happens to it. ADR-0155 chose
//! **freeze and mark** over tombstone — the person who pressed stop pressed it
//! because of the text they had already read, and deleting that text deletes
//! their reason along with it. A failed attempt that has retries left freezes its
//! half answer the same way but *provisionally*
//! ([`freeze_run_stream_between_attempts`]): it is a pause, marked as one, and the
//! turn's terminal close ends it if no attempt reopens it (ADR-0204 증보 1 D8-a).
//!
//! The in-process producer is [`crate::partial::run_partial_pump`], which owns
//! the window; the **closing** slice is not written here at all but inside the
//! commit transaction (`commit_turn`), so a run can no more be `succeeded` with
//! an answer still marked `streaming: true` than it can be `succeeded` without
//! the answer.
//!
//! ## The rules a producer must not get wrong
//!
//! 1. **The accumulator is the writer's.** `body` on the wire is absolute — the
//!    whole text so far, every time — so a retry re-states rather than
//!    re-appends. [`MessageStream`] owns that buffer; a caller only ever hands
//!    it deltas.
//! 2. **`rev` only ever goes up, and it survives a re-claim.** [`open`] resumes
//!    from the revision already stored on a deduped message rather than
//!    restarting at 1, because a worker that restarted its counter would find
//!    every one of its own slices refused as stale for the rest of the turn.
//! 3. **The opening write is idempotent on `client_msg_id`.** It is the run id,
//!    the same key `commit_turn` uses, so a crashed-and-re-claimed turn resumes
//!    the message it already opened instead of opening a second one — and so
//!    the commit at the end of the turn *joins* the message this stream has been
//!    growing rather than posting a second answer beside it. That join is what
//!    makes "one turn, one message" survive the flip (#1161).
//! 4. **The opening write carries the turn's whole `props`.** A reader who
//!    arrives mid-answer must see the same self-description as one who arrives
//!    after it finished — `source`, the trigger linkage, the attribution — since
//!    the commit's `send` will dedupe and can no longer supply them. `run_id` is
//!    merged in here rather than trusted to the caller: ADR-0155's defensive
//!    render ("run ended, stream still open") has no other way to find the run
//!    behind a half-written message.
//! 5. **The opening write fixes the answer's place.** `root_id` is the thread the
//!    request was made in (`GatewayRunSnapshot::trigger_root_id`, #4622), `None` for
//!    the main flow. The commit joins this row rather than writing its own, so a
//!    stream opened in the main flow for a request made inside a thread would leave
//!    the answer outside it for good; the constructor takes the root for that reason
//!    and has no default.
//! 6. **A slice belongs to the job.** A worker that was slow for too long has lost its job
//!    to another one without knowing it, and both are giving the same answer in the same
//!    message. So the job is the last thing a slice's transaction looks at
//!    ([`MessageStream::held_by`], ADR-0245 CQ-A 23): the slice of an owner that is none any
//!    more is undone. And no slice opens an answer again that has ended.

use std::sync::Arc;

use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_messaging::{
    open_stream_message_for_run_in_tx, opening_stream_props, send_thread_notice_or_skip_in_tx,
    stream_message_body_in_tx, EditedFrameRefs, InteractionRefused, MessageType, NewMessage,
    StreamCloseOutcome, StreamEdit, StreamOutcome, STREAM_PROPS_KEY,
};
use momo_outbox::{hold_claimed_job_in_tx, ClaimedAgentJob};
use serde_json::Value;
use uuid::Uuid;

use crate::job_tx::{with_job_tx, JobTxError};
use crate::read_floor::{is_read_floor_narrowed_in_tx, ReadFloorSnapshot};

/// Why a slice could not be written.
#[derive(Debug, thiserror::Error)]
pub enum StreamError {
    /// The domain refused the write (not the author, a tombstone, an empty body,
    /// a revision below 1, an answer that has ended). Each variant carries its own sentence.
    #[error("{0}")]
    Refused(InteractionRefused),
    /// The agent's channel read grant was narrowed or revoked after the context
    /// was built, so no slice of the answer may be published (ADR-0229 D1-5, #7437).
    #[error("channel read tier narrowed or revoked before publish")]
    ReadFloorNarrowed,
    /// The run ended before this slice was written: somebody stopped it, or the message behind it was deleted. What the
    /// model still says is not published, and no message is opened for it. Its props would quote the call, and a call that
    /// was taken down must not come back that way (ADR-0241 D7 ④, #8175).
    #[error("the run ended before this slice was published")]
    RunOver,
    /// The conversation takes nothing new any more (ADR-0241 D6, #8175). What is already there stays; no message is opened,
    /// and none grows.
    #[error("nothing new can be said in this conversation right now")]
    DmUnavailable,
    /// Another worker has the job by now, and the answer is its to give (rule 6).
    #[error("the job was taken over before this slice was published")]
    JobLost,
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<JobTxError> for StreamError {
    fn from(error: JobTxError) -> StreamError {
        match error {
            JobTxError::NotMine => StreamError::JobLost,
            JobTxError::Db(error) => StreamError::Db(error),
        }
    }
}

/// The last statement of a slice's transaction (rule 6).
async fn hold_in_tx(
    conn: &mut PgConnection,
    job: Option<&ClaimedAgentJob>,
) -> Result<(), JobTxError> {
    if let Some(job) = job {
        hold_claimed_job_in_tx(conn, job, None).await?;
    }
    Ok(())
}

/// The revision already recorded on a message, `0` when it has never streamed.
///
/// Read from the projection the send handed back rather than with a second
/// query: on a deduped open that projection *is* the stored row.
fn stored_rev(props: &Value) -> i64 {
    props
        .get(STREAM_PROPS_KEY)
        .and_then(|stream| stream.get("rev"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

/// The turn's props with the two things a half-written message cannot be without
/// merged in, whatever the caller passed.
///
/// * **`run_id`** (rule 4): the only way a client can ask "is the run behind this
///   still going?" — the defensive half of ADR-0155's render rule. The `run_id`
///   **column** is set on the same insert but is not serialized on the wire, so
///   props is the only place a reader can find it.
/// * **[`STREAM_PROPS_KEY`]**: the message says it is being assembled from its
///   very first byte. A turn that dies between the opening `send` and its first
///   slice is a real and frequent shape (a provider hanging up mid-answer), and
///   without this the half sentence it leaves is unmarked, unfindable by
///   [`close_run_stream`], and indistinguishable from an answer the agent chose
///   to end there.
fn opening_props(props: Value, run_id: Uuid) -> Value {
    let mut object = match props {
        Value::Object(object) => object,
        // A non-object props is not a shape this crate produces; refusing to
        // lose the run id is worth more than preserving it.
        _ => serde_json::Map::new(),
    };
    object.insert("run_id".into(), serde_json::json!(run_id));
    object.insert(STREAM_PROPS_KEY.into(), opening_stream_props());
    Value::Object(object)
}

/// One turn's growing message.
///
/// Hold it for the length of a provider stream: [`open`](Self::open) once with
/// the first slice that has any text in it, [`grow`](Self::grow) for each
/// window after that, and [`finish`](Self::finish) when the provider is done.
#[derive(Debug)]
pub struct MessageStream {
    pool: PgPool,
    workspace_id: Uuid,
    channel_id: Uuid,
    author_member_id: Uuid,
    /// Doubles as the opening write's `client_msg_id` — see rule 3.
    run_id: Uuid,
    reply_to_id: Option<Uuid>,
    /// The thread the answer belongs in, `None` for the main flow (#4622) — see rule 5.
    root_id: Option<Uuid>,
    /// What the message says about itself, from its first slice — see rule 4.
    props: Value,
    /// Channel read floor captured at context build (#7437); re-checked before opening or growing
    /// the durable answer.
    read_floor: ReadFloorSnapshot,
    access_layer_enabled: bool,
    /// Whose slices these are (rule 6); `None` for a producer that has no job.
    job: Option<Arc<ClaimedAgentJob>>,
    message_id: Option<Uuid>,
    rev: i64,
    body: String,
}

impl MessageStream {
    /// `root_id` is a required argument on purpose (rule 5): a stream that could be built without
    /// deciding its thread would open every answer in the main flow, and the commit — a dedupe onto
    /// this row — could never move it. The extra argument is the price of that.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        pool: PgPool,
        workspace_id: Uuid,
        channel_id: Uuid,
        author_member_id: Uuid,
        run_id: Uuid,
        reply_to_id: Option<Uuid>,
        root_id: Option<Uuid>,
        props: Value,
    ) -> Self {
        Self::with_read_floor(
            pool,
            workspace_id,
            channel_id,
            author_member_id,
            run_id,
            reply_to_id,
            root_id,
            props,
            ReadFloorSnapshot::Exempt,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_read_floor(
        pool: PgPool,
        workspace_id: Uuid,
        channel_id: Uuid,
        author_member_id: Uuid,
        run_id: Uuid,
        reply_to_id: Option<Uuid>,
        root_id: Option<Uuid>,
        props: Value,
        read_floor: ReadFloorSnapshot,
        access_layer_enabled: bool,
    ) -> Self {
        MessageStream {
            pool,
            workspace_id,
            channel_id,
            author_member_id,
            run_id,
            reply_to_id,
            root_id,
            props: opening_props(props, run_id),
            read_floor,
            access_layer_enabled,
            job: None,
            message_id: None,
            rev: 0,
            body: String::new(),
        }
    }

    /// The same stream, for the turn of `job` (rule 6).
    pub fn held_by(mut self, job: &ClaimedAgentJob) -> Self {
        self.job = Some(Arc::new(job.clone()));
        self
    }

    /// The message this stream is growing, once it has been opened.
    pub fn message_id(&self) -> Option<Uuid> {
        self.message_id
    }

    /// The revision the last accepted write carried.
    pub fn rev(&self) -> i64 {
        self.rev
    }

    /// Everything written so far.
    pub fn body(&self) -> &str {
        &self.body
    }

    /// The part of the accumulator that is **for a reader** — everything before
    /// the completion-report fence (#1454).
    ///
    /// The report is structured props, not prose, and a channel that typed out
    /// its raw JSON for two seconds before the card replaced it would be showing
    /// the reader the envelope instead of the letter. Cutting here rather than
    /// only at commit time is what keeps the two agreeing: the commit writes
    /// `completion_report::visible_prefix` of the same text, so nothing that
    /// appeared on screen is ever taken back.
    ///
    /// The cut does not care whether the fence parses. A cut conditional on
    /// valid JSON would hide a truncated block mid-stream and then resurrect it
    /// in the final body — text appearing, vanishing and reappearing, which is
    /// worse than either outcome alone.
    fn visible(&self) -> &str {
        crate::completion_report::streaming_prefix(&self.body)
    }

    /// Take one delta and publish the answer so far.
    ///
    /// The first call with non-blank text opens the message; every call after it
    /// grows the same row. An empty accumulation is a no-op rather than a
    /// refusal: a provider that emits a keep-alive before its first token has
    /// not said anything, and opening a blank message to hold its place would
    /// put an empty bubble in the channel.
    pub async fn push(&mut self, delta: &str, is_final: bool) -> Result<(), StreamError> {
        self.body.push_str(delta);
        // The emptiness test is on the **visible** text: a turn whose first
        // tokens are the report fence has said nothing to a reader yet, and
        // opening a blank message to hold its place would put an empty bubble in
        // the channel (#1454 rides the rule this line already had).
        if self.visible().trim().is_empty() {
            return Ok(());
        }
        match self.message_id {
            None => self.open(is_final).await,
            Some(message_id) => self.grow(message_id, is_final).await,
        }
    }

    /// Mark the answer complete, publishing whatever is buffered as the last
    /// slice. Returns the message id, or `None` when the provider said nothing.
    ///
    /// A turn that produced no text opens no message: an empty bubble in the
    /// channel is worse than the silence it would be standing in for, and the
    /// run's own terminal frame already reports that the turn ended.
    pub async fn finish(&mut self) -> Result<Option<Uuid>, StreamError> {
        if self.visible().trim().is_empty() {
            return Ok(None);
        }
        self.push("", true).await?;
        Ok(self.message_id)
    }

    /// The opening `send`, idempotent on the run id (rule 3).
    async fn open(&mut self, is_final: bool) -> Result<(), StreamError> {
        let workspace_id = self.workspace_id;
        let channel_id = self.channel_id;
        let author_member_id = self.author_member_id;
        let run_id = self.run_id;
        let reply_to_id = self.reply_to_id;
        let root_id = self.root_id;
        let body = self.visible().to_string();
        let props = self.props.clone();
        let read_floor = self.read_floor;
        let access_layer_enabled = self.access_layer_enabled;
        let job = self.job.clone();

        let sent = with_job_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if is_read_floor_narrowed_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    author_member_id,
                    access_layer_enabled,
                    read_floor,
                )
                .await?
                {
                    return Ok(Err(StreamError::ReadFloorNarrowed));
                }
                if momo_agent::run_is_over_in_tx(conn, workspace_id, run_id).await? {
                    return Ok(Err(StreamError::RunOver));
                }
                // The spine that keeps the thread's rollup (#4622): when `root_id` is
                // set this is the write that creates the answer *inside* the thread,
                // so it is also the one that must move the root's 「답글 N개」. With
                // `root_id` `None` it is the write it always was.
                //
                // ADR-0241 D8 (#8175): 여는 조각부터 금칙어를 가려요. 뒤의 조각들은 고치는 길목에서 같은 함수를 지나요.
                let line = momo_messaging::mask_agent_line_in_tx(
                    conn,
                    workspace_id,
                    NewMessage {
                        channel_id,
                        author_member_id,
                        message_type: MessageType::Text,
                        body: Some(body),
                        // Rule 4 — the turn's whole self-description, `run_id`
                        // included, from the first slice. Since #1161 this is
                        // the *only* write that can supply it: the commit at the
                        // end of the turn presents the same `client_msg_id` and
                        // so dedupes, and a deduped send updates nothing.
                        props,
                        // Rule 5 — the place is fixed by the *opening* write too. The commit
                        // dedupes onto this row and a deduped send updates nothing, so a
                        // root left out here is a root the answer never gets.
                        root_id,
                        // ADR-0148 규칙 6 — the answer quotes the utterance that
                        // raised it, exactly as `commit_turn` does. Streaming
                        // changes when the message appears, not what it points at.
                        reply_to_id,
                        client_msg_id: Some(run_id),
                        run_id: Some(run_id),
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;
                let sent = send_thread_notice_or_skip_in_tx(conn, workspace_id, line).await?;
                let Some(sent) = sent else {
                    return Ok(Err(StreamError::DmUnavailable));
                };
                hold_in_tx(conn, job.as_deref()).await?;
                Ok(Ok(sent))
            })
        })
        .await??;

        self.message_id = Some(sent.message.id);
        // Rule 2: a re-claimed turn resumes the counter it left behind. Starting
        // over at 1 would have every remaining slice refused as stale, and the
        // answer would stop growing without a single error anywhere.
        self.rev = if sent.deduped {
            stored_rev(&sent.message.props)
        } else {
            0
        };
        if sent.deduped || is_final {
            // A deduped open wrote no body (the guard returned the existing row),
            // so the text this call carries still has to land — and a first slice
            // that is also the last has to be marked final.
            let message_id = sent.message.id;
            self.grow(message_id, is_final).await?;
        }
        Ok(())
    }

    /// One `PATCH`-shaped slice: the whole body so far at the next revision.
    async fn grow(&mut self, message_id: Uuid, is_final: bool) -> Result<(), StreamError> {
        let workspace_id = self.workspace_id;
        let channel_id = self.channel_id;
        let author_member_id = self.author_member_id;
        let run_id = self.run_id;
        let body = self.visible().to_string();
        let read_floor = self.read_floor;
        let access_layer_enabled = self.access_layer_enabled;
        let edit = StreamEdit {
            rev: self.rev + 1,
            is_final,
            // A slice that arrives is never a stopping — the only writer of an
            // outcome is `close_run_stream`, on a turn that has already ended.
            outcome: None,
            provisional: false,
            over_rest: false,
            refuse_closed: !is_final,
        };
        let job = self.job.clone();

        let outcome = with_job_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if is_read_floor_narrowed_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    author_member_id,
                    access_layer_enabled,
                    read_floor,
                )
                .await?
                {
                    return Ok(Err(StreamError::ReadFloorNarrowed));
                }
                if momo_agent::run_is_over_in_tx(conn, workspace_id, run_id).await? {
                    return Ok(Err(StreamError::RunOver));
                }
                let written = stream_message_body_in_tx(
                    conn,
                    workspace_id,
                    message_id,
                    author_member_id,
                    &body,
                    edit,
                    EditedFrameRefs::OmitForNonAppRole,
                )
                .await?;
                if written.is_ok() {
                    hold_in_tx(conn, job.as_deref()).await?;
                }
                Ok(written.map_err(|refused| match refused {
                    InteractionRefused::DmUnavailable => StreamError::DmUnavailable,
                    refused => StreamError::Refused(refused),
                }))
            })
        })
        .await??;

        // Advance only on an accepted write. A `Stale` outcome means something
        // else already spoke for this message at that revision; re-using the
        // number would keep this stream permanently one behind.
        self.rev = stored_rev(&outcome.message().message.props).max(match outcome {
            StreamOutcome::Applied(_) => edit.rev,
            StreamOutcome::Stale(_) => self.rev,
        });
        Ok(())
    }
}

/// Close the message a stopped run left open, marking **how** it stopped
/// (ADR-0155).
///
/// One `PATCH`-shaped write: the same body at the next revision, `final: true`,
/// and an `outcome`. The body is re-stated unchanged — that is the whole point.
/// Freezing the partial answer keeps the evidence the human acted on; the
/// `outcome` is what stops that frozen half-sentence from passing for a
/// finished one.
///
/// ## Why it takes a `run_id` and not a [`MessageStream`]
///
/// The process that must close a stream is often not the process that opened
/// it. prime and hermes stream over REST from outside this binary; a worker
/// that died mid-answer has its job re-claimed by a different worker; and the
/// cancel arrives on the run, which is the only name all of them share. Looking
/// the message up by run id also makes the close work for a producer this crate
/// has never heard of.
///
/// ## Best effort, deliberately
///
/// Returns `Ok(None)` when there is nothing open — no streamed message, or one
/// already closed. Since #1161 that means either the turn was stopped before it
/// said anything, or it was stopped twice. (A stream an earlier attempt of the turn froze
/// for a retry — [`freeze_run_stream_between_attempts`] — counts as open: it is still to be
/// ended, and this is the call that ends it.) Callers log an `Err` and move on: ADR-0155
/// chose defensive rendering over a server sweeper precisely so that a failed
/// close is a cosmetic loss rather than a stuck message. The run's terminal
/// status is already durable, so a client seeing "run ended, stream still open"
/// draws the same tail from the other half of the rule.
pub async fn close_run_stream(
    pool: &PgPool,
    workspace_id: Uuid,
    run_id: Uuid,
    outcome: StreamCloseOutcome,
) -> Result<Option<Uuid>, StreamError> {
    close_open_stream_of_run(pool, workspace_id, run_id, outcome, false).await
}

/// The freeze a **retried** turn leaves in the channel between two attempts
/// (ADR-0204 증보 1 D8-a, #3987).
///
/// The same write as [`close_run_stream`] with [`StreamCloseOutcome::Failed`] — the
/// half answer stays, marked, while the job waits out its backoff — except that it is
/// *provisional*: the block is marked `provisional: true`, the next attempt is expected to
/// reopen this very message, and this freeze is not where the answer ends, so it enqueues no
/// push candidate. The write that really ends the turn announces it, once: the commit, a
/// stop, or the last attempt's own failure through [`close_run_stream`] — and it finds a
/// block frozen here even if no attempt reopened it (a provider still down on the last
/// attempt fails before it streams a word), because the marker says the block is still to be
/// ended.
///
/// Announcing here instead would push the half answer — the text up to where the provider
/// died — and spend the message's one push slot on it (`collapse_id` is per message), so
/// the finished answer's push would be swallowed as already settled. A block that is
/// already frozen is left alone: a second freeze would only repeat the first.
///
/// A freeze that no path ever ends — the job is never reclaimed, the run is parked on an
/// approval that is rejected, expires or is cancelled (those routes close no stream), or a
/// close the worker attempts after its transaction fails — leaves the message as it is,
/// marked `failed` and never announced: the same "stream nobody closes" the push judgment
/// documents.
pub async fn freeze_run_stream_between_attempts(
    pool: &PgPool,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<Uuid>, StreamError> {
    close_open_stream_of_run(pool, workspace_id, run_id, StreamCloseOutcome::Failed, true).await
}

/// The one write behind [`close_run_stream`] and [`freeze_run_stream_between_attempts`].
async fn close_open_stream_of_run(
    pool: &PgPool,
    workspace_id: Uuid,
    run_id: Uuid,
    outcome: StreamCloseOutcome,
    provisional: bool,
) -> Result<Option<Uuid>, StreamError> {
    let open = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { open_stream_message_for_run_in_tx(conn, run_id).await })
    })
    .await?;
    let Some(open) = open else {
        return Ok(None);
    };
    // A second freeze of a block that is already frozen has nothing to say: the next attempt
    // failed before it reopened the stream. (A terminal close of it does: that ends the turn.)
    if provisional && open.provisional {
        return Ok(None);
    }

    let message_id = open.message_id;
    let author_member_id = open.author_member_id;
    let body = open.body;
    let edit = StreamEdit {
        rev: open.rev + 1,
        is_final: true,
        outcome: Some(outcome),
        provisional,
        over_rest: false,
        refuse_closed: false,
    };
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            stream_message_body_in_tx(
                conn,
                workspace_id,
                message_id,
                author_member_id,
                &body,
                edit,
                EditedFrameRefs::OmitForNonAppRole,
            )
            .await
        })
    })
    .await?
    .map_err(StreamError::Refused)?;
    Ok(Some(message_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A message that never streamed reads as revision 0 — the floor the
    /// strictly-greater rule stands on, and the value a fresh open resumes from.
    #[test]
    fn a_message_with_no_marker_resumes_at_zero() {
        assert_eq!(stored_rev(&json!({})), 0);
        assert_eq!(stored_rev(&json!({ "kind": "resume_offer" })), 0);
        assert_eq!(stored_rev(&json!({ STREAM_PROPS_KEY: { "rev": 9 } })), 9);
    }

    /// #1161 — the opening write says two things a half sentence cannot be
    /// without, and says them without disturbing what the caller sent.
    ///
    /// The revision assertion is the load-bearing one: the marker is written at
    /// the floor, so the first real slice is still revision 1 and no producer's
    /// arithmetic moves. Write `rev: 1` here instead and every stream's first
    /// slice is refused as stale — silently, forever.
    #[test]
    fn the_opening_write_marks_the_message_as_being_assembled() {
        let run_id = Uuid::from_u128(7);
        let props = opening_props(json!({ "source": "agent_worker.final_text.v0" }), run_id);
        assert_eq!(props["source"], json!("agent_worker.final_text.v0"));
        assert_eq!(props["run_id"], json!(run_id));
        assert_eq!(props[STREAM_PROPS_KEY]["streaming"], json!(true));
        assert_eq!(
            stored_rev(&props) + 1,
            1,
            "the first slice is revision 1, exactly as it was before the marker existed"
        );

        // The run id is not the caller's to omit or to override.
        let hijacked = opening_props(json!({ "run_id": Uuid::from_u128(99) }), run_id);
        assert_eq!(hijacked["run_id"], json!(run_id));
        assert_eq!(
            opening_props(json!("not an object"), run_id)["run_id"],
            json!(run_id)
        );
    }

    /// **The re-claim rule.** A worker that crashed mid-answer and had its job
    /// re-claimed must continue the revision it left behind. Restart the counter
    /// and every remaining slice is refused as stale — the answer stops growing
    /// with no error raised anywhere, which is the worst shape a bug can take.
    #[test]
    fn a_resumed_turn_continues_the_revision_it_left_behind() {
        let props = json!({ STREAM_PROPS_KEY: { "rev": 11, "streaming": true } });
        assert_eq!(
            stored_rev(&props) + 1,
            12,
            "the next slice after a re-claim is 12, not 1"
        );
    }
}
