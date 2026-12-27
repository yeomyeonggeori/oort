//! What the turns in flight have spent and no ledger row says yet (ADR-0245 CQ2-9, #8097).
//!
//! The company bills an attempt when it answers, not when we manage to use the answer. Most turns write what
//! they spent in the transaction that writes their result. The rest used to spend it unseen: the person had
//! pressed stop, the job had gone to another worker, the transaction was undone, the attempt was given up
//! for another one.
//!
//! So the spend is not the turn's to remember. It is noted here the moment the company answers
//! ([`SpendBook::note`]), crossed out when a committed transaction has written it ([`SpendBook::written`]),
//! and whatever is left when the turn is over — however it ended — is written in a small transaction of its
//! own (`AgentWorker::process`). A process that dies takes its book with it; that much stays unseen.
//!
//! Whether a transaction is committed is not always known: its reply may be lost, or come late. What is still in the
//! book may therefore be on the ledger already, and is written all the same — under the id it was given when it was
//! noted ([`Spent::row`]), so that it is there once.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use momo_agent::{
    record_attempt_usage_in_tx, AttemptUsage, GatewayRunSnapshot, ResolvedUsage, RunUsageReport,
    UsageSource,
};
use momo_db::{DbError, PgConnection};
use momo_outbox::ClaimedAgentJob;
use uuid::Uuid;

use crate::payload::AgentJobPayload;
use crate::provider::ChatUsage;

/// What one attempt has spent so far, and what a ledger row says beside it.
#[derive(Debug, Clone)]
pub(crate) struct Spent {
    /// The id of the ledger row this becomes, whoever writes it and however often.
    pub row: Uuid,
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    /// The whole attempt, not its last call.
    pub report: RunUsageReport,
    /// The model to name when the report names none.
    pub model: String,
    /// How often the company says it searched the web in this attempt.
    pub searches: i32,
}

impl Spent {
    /// The ledger row of a writer that does not hold the run.
    pub(crate) fn resolved(&self) -> ResolvedUsage {
        self.resolved_beside(None, None)
    }

    /// The ledger row of a writer that does: an effort the turn did not name is the one its run asked for.
    pub(crate) fn resolved_for(&self, snapshot: &GatewayRunSnapshot) -> ResolvedUsage {
        self.resolved_beside(
            snapshot.requested_effort.as_deref(),
            snapshot.profile_effort_pref.as_deref(),
        )
    }

    /// The ledger row of a turn of the common lane, which goes by the model of its agent.
    pub(crate) fn resolved_for_agent(&self, snapshot: &GatewayRunSnapshot) -> ResolvedUsage {
        Spent {
            model: snapshot.model.clone(),
            ..self.clone()
        }
        .resolved_for(snapshot)
    }

    /// The same attempt, and one more call in it that was cut off before its answer came (ADR-0245 CQ2-9). The company
    /// bills it all the same, so as much is counted as it can have cost — by the measure of a call of the helper whose
    /// answer names no usage (`team_ai::Spend::of`) — and the row says that it was not measured.
    pub(crate) fn with_a_call_cut_off(mut self, prompt_chars: usize, max_output: i32) -> Spent {
        let more =
            |so_far: Option<i32>, tokens: i32| Some(so_far.unwrap_or(0).saturating_add(tokens));
        let prompt = i32::try_from(prompt_chars / 3 + 1).unwrap_or(i32::MAX);
        self.report.prompt_tokens = more(self.report.prompt_tokens, prompt);
        self.report.completion_tokens = more(self.report.completion_tokens, max_output);
        self.report.was_estimated = Some(true);
        self
    }

    /// Write the row, in the transaction of a writer that does not hold the run.
    pub(crate) async fn record_in_tx(&self, conn: &mut PgConnection) -> Result<(), DbError> {
        self.write(
            conn,
            self.agent_member_id,
            self.channel_id,
            &self.resolved(),
        )
        .await
    }

    /// Write the row, in the transaction of a writer that does: it goes by the run's own agent and channel. `usage` is
    /// one of the two above.
    pub(crate) async fn record_under_in_tx(
        &self,
        conn: &mut PgConnection,
        snapshot: &GatewayRunSnapshot,
        usage: &ResolvedUsage,
    ) -> Result<(), DbError> {
        self.write(conn, snapshot.agent_member_id, snapshot.channel_id, usage)
            .await
    }

    async fn write(
        &self,
        conn: &mut PgConnection,
        agent_member_id: Uuid,
        channel_id: Uuid,
        usage: &ResolvedUsage,
    ) -> Result<(), DbError> {
        record_attempt_usage_in_tx(
            conn,
            AttemptUsage {
                row: self.row,
                workspace_id: self.workspace_id,
                run_id: self.run_id,
                agent_member_id,
                channel_id,
                usage,
                web_search_requests: self.searches,
            },
        )
        .await
    }

    fn resolved_beside(&self, requested: Option<&str>, preferred: Option<&str>) -> ResolvedUsage {
        let mut resolved =
            RunUsageReport::resolve(Some(&self.report), &self.model, requested, preferred);
        resolved.source = UsageSource::Measured;
        resolved
    }
}

/// What a turn of the common lane reports for its ledger row. `None` is a company that sent no usage, or a
/// turn that never reached one: the row says that it was not measured.
///
/// There is no price table on this server, so the cost is left at 0 rather than invented; the tokens are the
/// measured part.
pub(crate) fn turn_report(payload: &AgentJobPayload, usage: Option<ChatUsage>) -> RunUsageReport {
    RunUsageReport {
        model: None,
        effort: payload.effort.clone(),
        prompt_tokens: usage.map(|usage| usage.prompt_tokens),
        completion_tokens: usage.map(|usage| usage.completion_tokens),
        cached_tokens: usage.map(|usage| usage.cached_tokens),
        reasoning_tokens: usage.map(|usage| usage.reasoning_tokens),
        cost_micro_usd: None,
        was_estimated: Some(usage.is_none()),
    }
}

/// The spend nobody has written yet, by the claim it was made under: two attempts at one job are two.
#[derive(Default)]
pub(crate) struct SpendBook(Mutex<HashMap<Uuid, Spent>>);

impl SpendBook {
    /// This attempt has spent this much so far. Replaces what was noted for it before, and becomes the same row. What
    /// comes after a row that is written is a new one: nothing is lost behind an id that is already taken.
    pub(crate) fn note(&self, attempt: &ClaimedAgentJob, mut spent: Spent) {
        let mut book = self.open();
        if let Some(before) = book.get(&attempt.lease_id) {
            spent.row = before.row;
        }
        book.insert(attempt.lease_id, spent);
    }

    /// What this attempt has spent and nobody has written.
    pub(crate) fn of(&self, attempt: &ClaimedAgentJob) -> Option<Spent> {
        self.open().get(&attempt.lease_id).cloned()
    }

    /// A committed transaction has written what this attempt spent.
    pub(crate) fn written(&self, attempt: &ClaimedAgentJob) {
        self.open().remove(&attempt.lease_id);
    }

    /// What is left of the attempt made under `lease`, taken out of the book.
    pub(crate) fn take(&self, lease: Uuid) -> Option<Spent> {
        self.open().remove(&lease)
    }

    /// A turn that panicked while it held the lock leaves whole entries behind: they are still true.
    fn open(&self) -> MutexGuard<'_, HashMap<Uuid, Spent>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spent(prompt_tokens: i32) -> Spent {
        Spent {
            row: Uuid::new_v4(),
            workspace_id: Uuid::nil(),
            run_id: Uuid::nil(),
            agent_member_id: Uuid::nil(),
            channel_id: Uuid::nil(),
            report: RunUsageReport {
                prompt_tokens: Some(prompt_tokens),
                was_estimated: Some(false),
                ..RunUsageReport::default()
            },
            model: "a-model".to_string(),
            searches: 0,
        }
    }

    fn attempt(id: i64) -> ClaimedAgentJob {
        let now = chrono::Utc::now();
        ClaimedAgentJob {
            id,
            workspace_id: Uuid::nil(),
            attempts: 1,
            method: "publish".to_string(),
            payload: "{}".to_string(),
            partition_key: None,
            lease_id: Uuid::new_v4(),
            lease_expires_at: now,
            created_at: now,
            taken_over: false,
        }
    }

    /// The book holds an attempt's total, whatever number of calls made it, and gives it out once. Two
    /// attempts at one job do not write over each other.
    #[test]
    fn an_attempt_is_noted_whole_and_taken_once() {
        let book = SpendBook::default();
        let (first, second) = (attempt(1), attempt(1));
        book.note(&first, spent(10));
        book.note(&first, spent(25));
        book.note(&second, spent(7));
        assert_eq!(
            book.of(&first).map(|left| left.report.prompt_tokens),
            Some(Some(25))
        );
        assert_eq!(
            book.take(first.lease_id)
                .map(|left| left.resolved().prompt_tokens),
            Some(25)
        );
        assert!(book.take(first.lease_id).is_none());
        book.written(&second);
        assert!(book.take(second.lease_id).is_none());
    }

    /// One spend is one row, however often it grows before it is written; and what is spent after that is another.
    #[test]
    fn a_spend_keeps_its_row_until_it_is_written() {
        let book = SpendBook::default();
        let claim = attempt(1);
        book.note(&claim, spent(10));
        let row = book.of(&claim).expect("noted").row;
        book.note(&claim, spent(25));
        assert_eq!(book.of(&claim).expect("noted").row, row);
        book.written(&claim);
        book.note(&claim, spent(7));
        assert_ne!(book.of(&claim).expect("noted").row, row);
    }

    /// A call nobody heard the end of is counted on top of those that were answered, and makes the sum an estimate.
    #[test]
    fn a_call_that_was_cut_off_is_counted_as_an_estimate() {
        let row = spent(25).with_a_call_cut_off(300, 1024).resolved();
        assert_eq!((row.prompt_tokens, row.completion_tokens), (126, 1024));
        assert!(row.was_estimated);
        assert_eq!(row.source, UsageSource::Measured);
    }

    /// A row that is written without the run's own facts names the model it was asked of, and says that the
    /// numbers are the company's.
    #[test]
    fn what_is_left_over_is_a_whole_row() {
        let row = spent(25).resolved();
        assert_eq!(row.model, "a-model");
        assert_eq!(row.source, UsageSource::Measured);
        assert!(!row.was_estimated);
    }
}
