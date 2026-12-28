//! Several turns side by side (ADR-0245 CQ1 · CQ4 · CQ5, #8097).
//!
//! `WORKER_TURN_SEATS` says how many turns this worker runs at once. With one it is the worker it always was
//! (`AgentWorker::run_jobs`) and nothing of this module runs. From two on, this loop takes the place of that one:
//!
//! * **A free seat takes one job and begins it at once.** No job is held that nobody works on. That an agent has one turn
//!   at a time is the claim's business (`momo_outbox::agent_job`) and stays there. Two rules are added here: a person
//!   has at most every seat but one, and a job whose last owner was lost runs with nobody beside it, because it may be
//!   the one that took its worker down (CQ3-5).
//! * **A turn is a task of its own and its seat watches it from outside.** It panics alone, and it can be cut off
//!   whatever it is waiting for. Every result ends its job as the last statement of its transaction (CQ2), so a turn that
//!   is cut off has either left everything or nothing, and its seat can ask the job which.
//! * **A job is held for as long as somebody works on it.** The leases of all of them are lengthened together, every third
//!   of a lease and always before anything is claimed: a machine that was asleep would otherwise take its own job again.
//! * **Asked to stop, the worker takes nothing more.** What runs has eight seconds; the rest is cut off and its jobs stand
//!   in line again, for the next worker to take at once.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use async_trait::async_trait;
use momo_db::sqlx::{self, pool::PoolConnection, Postgres};
use momo_outbox::{
    claim_agent_job_sparing, closed_by_this_claim, renew_claimed_jobs, AskedJob, ClaimedAgentJob,
};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{Id, JoinError, JoinHandle, JoinSet};
use tracing::Instrument as _;
use uuid::Uuid;

use crate::finish_only::{End, FinishOnly};
use crate::hosted_door::DOOR_MAX_ATTEMPTS;
use crate::payload::AgentJobPayload;
use crate::provider::{
    ChatCompletion, ChatProvider, ChatRequest, DeltaSink, ModelImage, ProviderEndpoint,
    ProviderError,
};
use crate::spend::Spent;
use crate::thinking::output_ceiling;
use crate::{listen_loop, AgentWorker};

/// How long what runs may still take once the worker is asked to stop (CQ5-2).
const GRACE: Duration = Duration::from_secs(8);
/// How long a cut waits for a login that is being refreshed (CQ4-4): a new grant nobody has put away is a lost login.
const FOR_THE_LOGIN: Duration = Duration::from_secs(3);
/// How long a turn has to let go once it is cut off. One that never gives its thread back is not waited for.
const TO_LET_GO: Duration = Duration::from_secs(1);
/// How long a seat tries to put the job of a turn it cut off back in line. A job that is not back by then comes back by
/// itself once its lease has run out, and the seat is free for somebody else.
const TO_PUT_BACK: Duration = Duration::from_secs(30);
/// How long the loop waits for a database connection (CQ1-7). There are leases to lengthen and a stop to hear. A turn waits
/// for its own as long as it does with one seat: much of what it asks the database it asks once, and what it could not put
/// away then — a new login, a drawn picture — would be gone.
const FOR_A_CONNECTION: Duration = Duration::from_secs(2);
/// How often the tasks of runs that ended elsewhere are swept away (CQ1-4).
const SWEEP_EVERY: Duration = Duration::from_secs(60);

// --- what a seat knows of its turn --------------------------------------------------------------

tokio::task_local! {
    /// The notes of the turn this task is. Nobody has any in a worker with one seat.
    static NOTES: Arc<Notes>;
}

/// What is known of a turn from outside, and still is when the turn is gone.
struct Notes {
    outbox_id: i64,
    run_id: Option<Uuid>,
    /// Hermes has been asked directly for a picture, and may have drawn it.
    may_have_drawn: AtomicBool,
    /// The call that is out: sent, and not answered yet.
    call: Mutex<Option<OpenCall>>,
    /// The turn is being cut off: what is out stays noted.
    cut: AtomicBool,
}

struct OpenCall {
    model: String,
    prompt_chars: usize,
    max_output: Option<i32>,
}

impl Notes {
    fn of(outbox_id: i64, run_id: Option<Uuid>) -> Arc<Notes> {
        Arc::new(Notes {
            outbox_id,
            run_id,
            may_have_drawn: AtomicBool::new(false),
            call: Mutex::new(None),
            cut: AtomicBool::new(false),
        })
    }

    fn open_call(&self) -> MutexGuard<'_, Option<OpenCall>> {
        self.call.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// From here on Hermes may have drawn what this turn asked it for directly, whatever becomes of the turn (CQ5-5).
pub(crate) fn may_have_drawn() {
    let _ = NOTES.try_with(|notes| notes.may_have_drawn.store(true, Ordering::SeqCst));
}

/// A model company whose calls are noted while they are out: one that is cut off is paid for like any other, and nobody
/// is there to hear what it cost (CQ2-9). Every method of the trait is handed on; a default left standing here would
/// answer in the company's place.
pub(crate) struct NotedProvider(pub(crate) Arc<dyn ChatProvider>);

/// A call that is out. Dropped without an answer by a turn that goes on — its own time limit — it is that turn's to
/// count; dropped with the turn, it is the seat's.
struct Noted(Option<Arc<Notes>>);

impl Noted {
    fn sent(endpoint: &ProviderEndpoint, request: &ChatRequest) -> Noted {
        Noted(
            NOTES
                .try_with(|notes| {
                    *notes.open_call() = Some(OpenCall {
                        model: request.model.clone(),
                        prompt_chars: request
                            .messages
                            .iter()
                            .map(|message| message.content.chars().count())
                            .sum(),
                        max_output: request
                            .max_tokens
                            .map(|words| output_ceiling(endpoint, request, words)),
                    });
                    Arc::clone(notes)
                })
                .ok(),
        )
    }

    fn answered(mut self) {
        if let Some(notes) = self.0.take() {
            *notes.open_call() = None;
        }
    }
}

impl Drop for Noted {
    fn drop(&mut self) {
        if let Some(notes) = self.0.take() {
            if !notes.cut.load(Ordering::SeqCst) && !std::thread::panicking() {
                *notes.open_call() = None;
            }
        }
    }
}

#[async_trait]
impl ChatProvider for NotedProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let call = Noted::sent(endpoint, request);
        let answer = self.0.complete(endpoint, request).await;
        call.answered();
        answer
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        let call = Noted::sent(endpoint, request);
        let answer = self.0.complete_streaming(endpoint, request, sink).await;
        call.answered();
        answer
    }

    async fn complete_with_images(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        images: &[ModelImage],
    ) -> Result<ChatCompletion, ProviderError> {
        let call = Noted::sent(endpoint, request);
        let answer = self.0.complete_with_images(endpoint, request, images).await;
        call.answered();
        answer
    }
}

/// From here on a panic is told by the place it happened and the run it ended (CQ4-3). The usual line repeats what the
/// panic says, and what is said of a text that was cut in the wrong place is the text.
pub fn tell_panics_by_their_place() {
    std::panic::set_hook(Box::new(|panic| {
        let place = panic.location().map(ToString::to_string);
        let turn = NOTES.try_with(|notes| (notes.outbox_id, notes.run_id)).ok();
        tracing::error!(
            place,
            outbox_id = turn.map(|turn| turn.0),
            run_id = ?turn.and_then(|turn| turn.1),
            "panicked"
        );
    }));
}

// --- the seats ----------------------------------------------------------------------------------

/// Why a turn did not come to its own end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cut {
    /// Somebody else holds its job now.
    Lost,
    /// This worker goes away.
    Stopping,
    /// It took longer than any turn does.
    TooLong,
    Panicked,
}

impl Cut {
    /// What the job's row, and the run between two attempts, say of it.
    fn reason(self) -> &'static str {
        match self {
            Cut::Lost => "the job was taken over by another worker",
            Cut::Stopping => "the worker was stopped",
            Cut::TooLong => "the turn took longer than a turn may",
            Cut::Panicked => "the turn panicked",
        }
    }
}

/// A turn in a task of its own, which does not outlive its seat.
struct Turn(JoinHandle<()>);

impl Drop for Turn {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A job somebody works on here.
struct Held {
    id: i64,
    lease: Uuid,
    asked_by: Option<String>,
    /// Tells its seat to cut the turn off; gone once that is said, and the job is nobody's to hold any more.
    cut: Option<oneshot::Sender<Cut>>,
}

struct Table {
    seats: usize,
    turns: JoinSet<()>,
    held: HashMap<Id, Held>,
    /// The turn that runs must have nobody beside it.
    alone: bool,
    /// The next such job. It waits for the others to leave, and nothing else is claimed until it has run.
    next_alone: Option<AskedJob>,
    /// When the leases were last lengthened, by both clocks: the first stands still while the machine sleeps, and the
    /// second may be set.
    kept: (Instant, SystemTime),
}

impl Table {
    fn of(seats: usize) -> Table {
        Table {
            seats,
            turns: JoinSet::new(),
            held: HashMap::new(),
            alone: false,
            next_alone: None,
            kept: (Instant::now(), SystemTime::now()),
        }
    }

    /// Those who have as many turns here as one of them may have: every seat but one (CQ1-6).
    fn full(&self) -> Vec<String> {
        let mut turns: HashMap<&String, usize> = HashMap::new();
        for asked_by in self.held.values().filter_map(|held| held.asked_by.as_ref()) {
            *turns.entry(asked_by).or_default() += 1;
        }
        turns
            .into_iter()
            .filter(|(_, turns)| turns + 1 >= self.seats)
            .map(|(asked_by, _)| asked_by.clone())
            .collect()
    }

    /// The job is no longer this worker's under the lease it is worked on with: cut that turn off.
    fn lost(&mut self, job: i64) {
        for held in self.held.values_mut().filter(|held| held.id == job) {
            if let Some(seat) = held.cut.take() {
                let _ = seat.send(Cut::Lost);
            }
        }
    }

    /// Somebody has got up.
    fn left(&mut self, seat: Result<(Id, ()), JoinError>) {
        let id = match &seat {
            Ok((id, ())) => *id,
            Err(broken) => broken.id(),
        };
        let held = self.held.remove(&id);
        if seat.is_err() {
            tracing::error!(
                outbox_id = held.map(|held| held.id),
                "a seat broke down; its job comes back once its lease has run out"
            );
        }
        if self.turns.is_empty() {
            self.alone = false;
        }
    }
}

impl AgentWorker {
    /// [`Self::run_jobs`] with several seats.
    pub(crate) async fn run_seats(
        self: &Arc<Self>,
        seats: usize,
        shutdown: impl Future<Output = ()>,
    ) {
        tracing::info!(
            seats,
            connections = self.config.max_connections,
            longest_turn_seconds = self.longest_turn().as_secs(),
            poll_interval_ms = self.config.poll_interval.as_millis() as u64,
            max_attempts = self.config.max_attempts,
            provider_mode = self.config.provider.mode.as_str(),
            provider_endpoint = %self.config.provider.endpoint_label(),
            "agent worker starting"
        );
        let (wake_tx, mut wake_rx) = mpsc::channel::<()>(1);
        let listener = tokio::spawn(listen_loop(self.config.database_url.clone(), wake_tx));
        let mut poll = tokio::time::interval(self.config.poll_interval);
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut sweep = tokio::time::interval(SWEEP_EVERY);
        sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut sweeping: Option<JoinHandle<()>> = None;
        let mut table = Table::of(seats);
        tokio::pin!(shutdown);
        loop {
            // One job at a time, and between two of them whatever has happened meanwhile. A claim is never given up
            // half way: a job that is taken and then forgotten waits for five minutes.
            let seated = self.keep_leases(&mut table).await && self.fill_a_seat(&mut table).await;
            tokio::select! {
                biased;
                _ = &mut shutdown => break,
                Some(seat) = table.turns.join_next_with_id() => table.left(seat),
                _ = sweep.tick() => {
                    if sweeping.as_ref().is_none_or(JoinHandle::is_finished) {
                        let worker = Arc::clone(self);
                        sweeping = Some(tokio::spawn(async move { worker.sweep_tasks().await }));
                    }
                }
                _ = std::future::ready(()), if seated => {}
                // `None` is a listener that is gone; polling goes on
                Some(()) = wake_rx.recv() => {}
                _ = poll.tick() => {}
            }
        }
        listener.abort();
        self.give_seats_back(table).await;
        if let Some(sweeping) = sweeping {
            sweeping.abort();
        }
        tracing::info!("agent worker stopped");
    }

    /// The longest a turn may take (CQ4-2): three model calls that each take all the time they have, and what a dead
    /// worker's job waits for. The longest honest turn — a picture of Hermes — is not half as long.
    fn longest_turn(&self) -> Duration {
        self.config.request_timeout * 3
            + Duration::from_secs(u64::try_from(self.config.lease_seconds).unwrap_or(0))
    }

    /// Lengthen the leases of all jobs held here, when it is time (CQ4-1). A turn whose job somebody else has is cut off.
    /// `false` when it was time and the database did not take it: nothing is claimed then, or a job of our own whose
    /// lease has run out might be taken a second time.
    async fn keep_leases(&self, table: &mut Table) -> bool {
        let every = Duration::from_secs(u64::try_from(self.config.lease_seconds).unwrap_or(1)) / 3;
        let (steady, wall) = table.kept;
        let due = steady.elapsed() >= every || wall.elapsed().map_or(true, |past| past >= every);
        if !due {
            return true;
        }
        let running = table.held.values().filter(|held| held.cut.is_some());
        let held: Vec<(i64, Uuid)> = running
            .map(|held| (held.id, held.lease))
            .chain(
                table
                    .next_alone
                    .iter()
                    .map(|next| (next.job.id, next.job.lease_id)),
            )
            .collect();
        match self.lengthen(&held, self.config.lease_seconds).await {
            Ok(lost) => {
                table.kept = (Instant::now(), SystemTime::now());
                for job in lost {
                    tracing::warn!(outbox_id = job, "a job is another worker's now");
                    table.next_alone.take_if(|next| next.job.id == job);
                    table.lost(job);
                }
                true
            }
            Err(error) => {
                tracing::warn!(error = %error, "the leases could not be lengthened; trying again");
                false
            }
        }
    }

    /// A connection for the loop itself. Only the wait for one is cut short, never a statement: a claim that was made and
    /// then forgotten waits for five minutes.
    async fn connection(&self) -> Result<PoolConnection<Postgres>, sqlx::Error> {
        tokio::time::timeout(FOR_A_CONNECTION, self.pool.acquire())
            .await
            .unwrap_or(Err(sqlx::Error::PoolTimedOut))
    }

    async fn lengthen(&self, held: &[(i64, Uuid)], seconds: i64) -> Result<Vec<i64>, sqlx::Error> {
        if held.is_empty() {
            return Ok(Vec::new());
        }
        renew_claimed_jobs(&mut *self.connection().await?, held, seconds).await
    }

    async fn claim(&self, full: &[String]) -> Result<Option<AskedJob>, sqlx::Error> {
        claim_agent_job_sparing(
            &mut *self.connection().await?,
            self.config.lease_seconds,
            full,
        )
        .await
    }

    /// Give a free seat the next job it may have. `true`: it has one, and there may be another.
    async fn fill_a_seat(self: &Arc<Self>, table: &mut Table) -> bool {
        if let Some(next) = table.next_alone.take() {
            if table.turns.is_empty() {
                table.alone = true;
                self.seat(table, next);
            } else {
                table.next_alone = Some(next);
            }
            return false;
        }
        if table.alone || table.turns.len() >= table.seats {
            return false;
        }
        let claimed = match self.claim(&table.full()).await {
            Ok(Some(claimed)) => claimed,
            Ok(None) => return false,
            Err(error) => {
                tracing::error!(error = %error, "agent worker claim failed");
                return false;
            }
        };
        // its lease ran out under a turn of our own: that one is not the owner any more
        table.lost(claimed.job.id);
        if claimed.job.taken_over {
            tracing::warn!(
                outbox_id = claimed.job.id,
                attempts = claimed.job.attempts,
                "a job whose owner was lost; it runs with nothing beside it"
            );
            if !table.turns.is_empty() {
                table.next_alone = Some(claimed);
                return false;
            }
            table.alone = true;
        }
        self.seat(table, claimed);
        true
    }

    fn seat(self: &Arc<Self>, table: &mut Table, claimed: AskedJob) {
        let AskedJob { job, asked_by } = claimed;
        let (id, lease) = (job.id, job.lease_id);
        let (cut, told) = oneshot::channel();
        let seat = table.turns.spawn(Arc::clone(self).sit(job, told));
        let held = Held {
            id,
            lease,
            asked_by,
            cut: Some(cut),
        };
        table.held.insert(seat.id(), held);
    }

    /// One turn, from outside: until it is over, or until it is cut off and its job is put back.
    async fn sit(self: Arc<Self>, job: ClaimedAgentJob, told: oneshot::Receiver<Cut>) {
        let run_id = crate::job_run_id(&job);
        let notes = Notes::of(job.id, run_id);
        let mut turn = {
            let (worker, job) = (Arc::clone(&self), job.clone());
            let turn = async move {
                Box::pin(worker.process(job)).await;
            };
            let span = tracing::info_span!("turn", outbox_id = notes.outbox_id, run_id = ?run_id);
            Turn(tokio::spawn(
                NOTES.scope(Arc::clone(&notes), turn).instrument(span),
            ))
        };
        let mut why = tokio::select! {
            ended = &mut turn.0 => match ended {
                Ok(()) => return,
                Err(_) => Cut::Panicked,
            },
            Ok(why) = told => why,
            _ = tokio::time::sleep(self.longest_turn()) => Cut::TooLong,
        };
        if why != Cut::Panicked {
            // A login is refreshed with this lock held, from the look at the vault to the new grant in it.
            let login = tokio::time::timeout(FOR_THE_LOGIN, self.oauth_refresh.lock()).await;
            notes.cut.store(true, Ordering::SeqCst);
            turn.0.abort();
            match tokio::time::timeout(TO_LET_GO, &mut turn.0).await {
                // it came to its own end meanwhile
                Ok(Ok(())) => return,
                Ok(Err(ended)) if ended.is_panic() => why = Cut::Panicked,
                Ok(Err(_)) | Err(_) => {}
            }
            drop(login);
        }
        tracing::warn!(
            outbox_id = job.id,
            run_id = ?run_id,
            attempts = job.attempts,
            reason = why.reason(),
            "a turn was cut off"
        );
        let put_back = Box::pin(self.clear_the_seat(&job, &notes, why));
        if tokio::time::timeout(TO_PUT_BACK, put_back).await.is_err() {
            tracing::error!(
                outbox_id = job.id,
                "the job of a turn that was cut off is not back in line; it comes back once its lease has run out"
            );
        }
    }

    /// What a turn leaves that did not come to its own end: the step it had claimed, its job, and what it spent.
    async fn clear_the_seat(&self, job: &ClaimedAgentJob, notes: &Notes, why: Cut) {
        let payload = serde_json::from_str::<AgentJobPayload>(&job.payload).ok();
        let turn = payload
            .as_ref()
            .and_then(|payload| Some((payload, payload.run_id?)));
        if let Some((payload, run_id)) = turn {
            if let Some(call) = notes.open_call().take() {
                let max_output = call.max_output.unwrap_or(self.config.max_output_tokens);
                let so_far = self.spend.of(job).unwrap_or_else(|| Spent {
                    model: call.model,
                    ..self.spent(job, payload, run_id, None, 0)
                });
                let spent = so_far.with_a_call_cut_off(call.prompt_chars, max_output);
                self.spend.note(job, spent);
            }
            if payload.team_ai_task_step.is_some() {
                self.team_ai_task_release(job.workspace_id, run_id, job.lease_id)
                    .await;
            }
        }
        if why != Cut::Lost {
            let drawn = notes.may_have_drawn.load(Ordering::SeqCst);
            self.put_back(job, turn, why, drawn).await;
        }
        // A count that came with the job is the job's, until this very claim has ended it (`end_what_was_left`).
        let brought = payload
            .as_ref()
            .and_then(|payload| payload.finish_only.as_ref())
            .is_some_and(|left| FinishOnly::read(left).spent.is_some());
        if brought && !closed_by_this_claim(&self.pool, job).await.unwrap_or(false) {
            self.spend.written(job);
        }
        self.write_unwritten_spend(job.lease_id).await;
    }

    /// Put the job of a turn that was cut off back in line; the attempt is spent. If the turn's own last transaction went
    /// through after all, the job is over and nothing of this is written.
    async fn put_back(
        &self,
        job: &ClaimedAgentJob,
        turn: Option<(&AgentJobPayload, Uuid)>,
        why: Cut,
        drawn: bool,
    ) {
        let reason = why.reason();
        match turn {
            // Like a picture that did not come in time (`hosted_door_retry_or_close`): asked for once more, and that is all.
            Some((_, run_id)) if drawn && job.attempts >= DOOR_MAX_ATTEMPTS => {
                self.leave_end(job, run_id, End::no_picture(), reason).await;
            }
            // The next worker takes it at once. Its last attempt is one too many, and that worker says so (CQ3-3).
            Some((_, run_id)) if why == Cut::Stopping => {
                self.give_back(job, run_id, 0, reason, None).await;
            }
            None if why == Cut::Stopping => {
                self.hand_back(job, 0, reason, true, None).await;
            }
            // Only its end is left to write. That stays on the job, and has its own count of tries.
            Some((payload, run_id)) if payload.has_only_its_end_left() => {
                self.give_back(job, run_id, crate::END_AGAIN_SECONDS, reason, None)
                    .await;
            }
            _ => {
                self.settle_retryable(job, reason, &crate::personal::neutral_endpoint())
                    .await;
            }
        }
    }

    /// The worker is going away (CQ5).
    async fn give_seats_back(&self, mut table: Table) {
        if let Some(next) = table.next_alone.take() {
            // It has not begun. It stays what it is, a job whose owner was lost, and the next worker need not wait five
            // minutes to find that out.
            let job = [(next.job.id, next.job.lease_id)];
            if let Err(error) = self.lengthen(&job, 1).await {
                tracing::warn!(outbox_id = next.job.id, error = %error, "a job that had not begun keeps its lease");
            }
        }
        let until = tokio::time::Instant::now() + GRACE;
        while !table.turns.is_empty() {
            self.keep_leases(&mut table).await;
            tokio::select! {
                Some(seat) = table.turns.join_next_with_id() => table.left(seat),
                _ = tokio::time::sleep_until(until) => break,
                _ = tokio::time::sleep(self.config.poll_interval) => {}
            }
        }
        for held in table.held.values_mut() {
            if let Some(seat) = held.cut.take() {
                let _ = seat.send(Cut::Stopping);
            }
        }
        while let Some(seat) = table.turns.join_next_with_id().await {
            table.left(seat);
        }
    }

    async fn sweep_tasks(&self) {
        match self.sweep_orphan_tasks().await {
            Ok(0) => {}
            Ok(closed) => tracing::info!(closed, "team ai task sweep closed orphaned tasks"),
            Err(error) => tracing::warn!(error = %error, "team ai task sweep failed"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{ChatMessage, MockChatProvider};
    use crate::WorkerConfig;

    /// CQ1-6: with four seats a person has three. Turns nobody can be named for are counted against nobody.
    #[tokio::test]
    async fn whoever_has_every_seat_but_one_is_full() {
        let mut table = Table::of(4);
        let mut sits_down = |asked_by: Option<&str>| {
            let seat = table.turns.spawn(std::future::pending());
            let held = Held {
                id: 7,
                lease: Uuid::nil(),
                asked_by: asked_by.map(str::to_string),
                cut: None,
            };
            table.held.insert(seat.id(), held);
            table.full()
        };
        assert!(sits_down(Some("one")).is_empty());
        assert!(sits_down(None).is_empty());
        assert!(sits_down(Some("one")).is_empty());
        assert!(sits_down(Some("two")).is_empty());
        assert_eq!(sits_down(Some("one")), ["one"]);
    }

    /// CQ1-7: a database that takes connections and never answers. The pool would wait for it as long as a turn does; the
    /// loop goes on after two seconds at each of the three places where it needs a connection.
    #[tokio::test]
    async fn the_loop_does_not_wait_long_for_a_database_that_stands_still() {
        let still = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
        let there = still.local_addr().expect("its address");
        let url = format!("postgres://nobody:unused@{there}/nothing");
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy(&url)
            .expect("a pool that has not connected yet");
        let provider = Arc::new(MockChatProvider::echo());
        let worker = Arc::new(AgentWorker::new(
            pool,
            provider,
            WorkerConfig::for_target(url),
        ));
        let waits = || {
            let job = ClaimedAgentJob {
                id: 7,
                workspace_id: Uuid::nil(),
                attempts: 2,
                method: "publish".to_string(),
                payload: "{}".to_string(),
                partition_key: None,
                lease_id: Uuid::nil(),
                lease_expires_at: chrono::Utc::now(),
                created_at: chrono::Utc::now(),
                taken_over: true,
            };
            let mut table = Table::of(2);
            table.next_alone = Some(AskedJob {
                job,
                asked_by: None,
            });
            table
        };
        let mut due = waits();
        due.kept.1 = SystemTime::UNIX_EPOCH;
        let mut free = Table::of(2);
        let since = Instant::now();
        let (kept, seated, ()) = tokio::join!(
            worker.keep_leases(&mut due),
            worker.fill_a_seat(&mut free),
            worker.give_seats_back(waits()),
        );
        assert!(!kept, "so nothing is claimed either");
        assert!(due.next_alone.is_some(), "and nothing is taken for lost");
        assert!(!seated);
        assert!(
            since.elapsed() >= FOR_A_CONNECTION && since.elapsed() < FOR_A_CONNECTION * 5,
            "{:?}",
            since.elapsed()
        );
    }

    /// CQ2-9: a call that runs into its turn's own limit is the turn's to count; one that goes down with its turn is noted.
    #[tokio::test]
    async fn a_call_stays_noted_only_when_its_turn_is_cut_off() {
        struct Never;
        #[async_trait]
        impl ChatProvider for Never {
            async fn complete(
                &self,
                _: &ProviderEndpoint,
                _: &ChatRequest,
            ) -> Result<ChatCompletion, ProviderError> {
                std::future::pending().await
            }
        }
        let provider = NotedProvider(Arc::new(Never));
        let request = ChatRequest {
            provider: None,
            model: "a-model".to_string(),
            messages: vec![ChatMessage::user("일곱 글자예요")],
            max_tokens: Some(256),
            room: None,
            background: false,
            tools: Vec::new(),
            momo_tools: Vec::new(),
        };
        // a Claude thinks on top of the words it is asked for, and may have done all of it (#8097)
        let of_a_claude = ChatRequest {
            model: "claude-sonnet-5-6".to_string(),
            room: Some(1_500),
            ..request.clone()
        };
        let endpoint = crate::personal::neutral_endpoint();
        let claude = ProviderEndpoint {
            wire: crate::provider::ProviderWire::AnthropicMessages,
            ..endpoint.clone()
        };
        let notes = Notes::of(7, None);
        for (cut, endpoint, request, max_output) in [
            (false, &endpoint, &request, 256),
            (true, &endpoint, &request, 256),
            (true, &claude, &of_a_claude, 1_756),
        ] {
            notes.cut.store(false, Ordering::SeqCst);
            let call = NOTES.scope(Arc::clone(&notes), async {
                let limit = Duration::from_millis(50);
                let call = provider.complete(endpoint, request);
                tokio::pin!(call);
                assert!(tokio::time::timeout(limit, &mut call).await.is_err());
                assert!(notes.open_call().is_some(), "while it is out");
                notes.cut.store(cut, Ordering::SeqCst);
            });
            call.await;
            let left = notes.open_call().take();
            assert_eq!(left.is_some(), cut);
            if let Some(left) = left {
                assert_eq!((left.prompt_chars, left.max_output), (7, Some(max_output)));
            }
        }
        // and nothing is noted where there is no seat
        let call = provider.complete(&endpoint, &request);
        assert!(tokio::time::timeout(Duration::from_millis(10), call)
            .await
            .is_err());
    }

    /// CQ4-3. In a process of its own, because the hook is the whole process's: this test runs itself again.
    #[test]
    fn a_panic_is_told_by_its_place_and_its_run_and_not_by_what_it_says() {
        const CHILD: &str = "OORT_TEST_PANIC_PROBE";
        if std::env::var_os(CHILD).is_some() {
            tracing_subscriber::fmt().with_ansi(false).init();
            tell_panics_by_their_place();
            let notes = Notes::of(7, Some(Uuid::from_u128(8097)));
            let turn = NOTES.scope(notes, async {
                let words = "비밀 이야기".to_string();
                assert_eq!(&words[..1], "비");
            });
            let runtime = tokio::runtime::Builder::new_current_thread().build();
            let died = runtime
                .expect("a runtime")
                .block_on(async { tokio::spawn(turn).await });
            assert!(died.is_err_and(|died| died.is_panic()));
            return;
        }
        let below_the_crate = module_path!().split_once("::").map_or("", |(_, rest)| rest);
        let me = format!(
            "{below_the_crate}::a_panic_is_told_by_its_place_and_its_run_and_not_by_what_it_says"
        );
        let out = std::process::Command::new(std::env::current_exe().expect("this test binary"))
            .args([me.as_str(), "--exact", "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .output()
            .expect("run it again");
        let said = String::from_utf8_lossy(&out.stdout) + String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{said}");
        for wanted in [
            "panicked",
            "seats.rs:",
            "outbox_id=7",
            &Uuid::from_u128(8097).to_string(),
        ] {
            assert!(said.contains(wanted), "{wanted}: {said}");
        }
        assert!(!said.contains("비밀"), "{said}");
    }
}
