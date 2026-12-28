//! What is left to write of a turn that is over (ADR-0245 CQ2-8, #8097).
//!
//! A turn's result is one transaction, and [`crate::job_tx`] runs it four times before it gives up. What becomes
//! of the turn then depends on what it has done outside the database. One that has only asked a model may begin
//! again. One whose end is decided may not: Hermes has drawn, a refusal or a failure was to be told, the time was
//! up. Its job goes back in line with a mark of that end, and whoever takes the job next writes the end and asks
//! nobody anything (`AgentWorker::end_what_was_left`).
//!
//! The mark is a **code**, the numbers of what was spent and the name of the model that was asked. A job's payload is
//! kept, so no word of an answer, of the conversation or of what a company said ever stands in it.

use momo_db::{sqlx, with_tenant_tx};
use momo_messaging::find_client_message_in_tx;
use momo_outbox::{closed_by_this_claim, finish_only_is_left, ClaimedAgentJob};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::hosted_door;
use crate::job_tx::{AfterFailure, JobTxError, Left, Marked};
use crate::payload::AgentJobPayload;
use crate::read_floor::ReadFloorSnapshot;
use crate::spend::Spent;
use crate::tool_exec::result_message_id;
use crate::{AgentWorker, Settlement, CLAIMS_PAST_THE_CAP, END_AGAIN_SECONDS};

/// What stands on the job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FinishOnly {
    pub end: End,
    /// What the attempt that came this far spent, when no ledger row says so: it is written with the end, and by
    /// nobody else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spent: Option<Count>,
}

impl FinishOnly {
    pub(crate) fn mark(&self) -> Value {
        serde_json::json!(self)
    }

    /// The mark another claim left. One that this build cannot read says as much as any other — the turn is
    /// over — so the person is told that it failed; it is not run again.
    pub(crate) fn read(mark: &Value) -> FinishOnly {
        serde_json::from_value(mark.clone()).unwrap_or_else(|error| {
            tracing::error!(error = %error, "what a claim left of its turn cannot be read");
            FinishOnly {
                end: End::Sentence(crate::PROVIDER_FAILED.to_string()),
                spent: None,
            }
        })
    }
}

/// How the turn ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum End {
    /// With one of [`SENTENCES`], by its code.
    Sentence(String),
    /// With the hosted door's failure card, by its code.
    Card(String),
    /// Without a word: the run is `failed`, for this label.
    Failed(String),
    /// …or `timed_out`.
    TimedOut(String),
}

impl End {
    /// With the fixed sentence `text`; with the one of a failed turn when nobody has given `text` a code.
    pub(crate) fn saying(text: &str) -> End {
        let known = SENTENCES.iter().find(|sentence| sentence.text == text);
        End::Sentence(
            known
                .map_or(crate::PROVIDER_FAILED, |sentence| sentence.code)
                .to_string(),
        )
    }

    /// With the card of a picture that is not there.
    pub(crate) fn no_picture() -> End {
        End::Card(hosted_door::GENERATION_FAILED.to_string())
    }

    /// The end of a door turn whose answer was `text`, if there was any: a sentence of the door is said again;
    /// Hermes' own words are not kept, and it is not asked for them a second time.
    pub(crate) fn of_door_answer(text: Option<&str>) -> End {
        let ours = text.filter(|text| SENTENCES.iter().any(|sentence| sentence.text == *text));
        ours.map_or_else(End::no_picture, End::saying)
    }
}

/// A sentence that a turn of the common lane ends on and no model wrote.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Sentence {
    /// What stands for it on the job.
    pub code: &'static str,
    pub text: &'static str,
    /// The turn has failed, and this is its error code. `None`: the sentence is the answer the run delivers.
    pub failure: Option<&'static str>,
}

impl Sentence {
    const fn failure(code: &'static str, text: &'static str) -> Sentence {
        Sentence {
            code,
            text,
            failure: Some(code),
        }
    }

    const fn answer(code: &'static str, text: &'static str) -> Sentence {
        Sentence {
            code,
            text,
            failure: None,
        }
    }

    /// The sentence behind a code. A code of another build is told as a failure of the turn.
    pub(crate) fn of(code: &str) -> &'static Sentence {
        SENTENCES
            .iter()
            .find(|sentence| sentence.code == code)
            .unwrap_or(&SENTENCES[0])
    }
}

/// All of them. The first is the one of a turn that has failed for no reason of its own.
static SENTENCES: [Sentence; 15] = [
    Sentence::failure(crate::PROVIDER_FAILED, crate::degraded_provider_message()),
    Sentence::failure(crate::PROVIDER_AUTH_FAILED, crate::oauth::relogin_message()),
    Sentence::failure(crate::MODEL_VAULT_CLOSED, crate::MODEL_VAULT_SENTENCE),
    Sentence::answer(
        "private_tool_closed",
        momo_agent::tools::PRIVATE_TOOL_TURN_FALLBACK_REPLY,
    ),
    Sentence::answer("shared_runner_tool", crate::SHARED_RUNNER_TOOL_SENTENCE),
    Sentence::answer("signal_tool", crate::SIGNAL_TOOL_SENTENCE),
    Sentence::answer("cards_waiting", hosted_door::CAPPED_SENTENCE),
    Sentence::answer(
        "own_pictures_waiting",
        hosted_door::REQUESTER_CAPPED_SENTENCE,
    ),
    Sentence::answer("target_busy", hosted_door::TARGET_BUSY_SENTENCE),
    Sentence::answer("card_not_raised", hosted_door::NOT_RAISED_SENTENCE),
    Sentence::answer(
        "card_not_raised_words",
        hosted_door::NOT_RAISED_WORDS_SENTENCE,
    ),
    Sentence::answer("app_icon_closed", hosted_door::ICON_CLOSED_SENTENCE),
    Sentence::answer("app_icon_limit", hosted_door::ICON_LIMIT_SENTENCE),
    Sentence::answer("app_icon_failed", hosted_door::ICON_FAILED_SENTENCE),
    Sentence::answer(
        "picture_not_posted",
        hosted_door::PICTURE_UPLOAD_FAILED_SENTENCE,
    ),
];

/// The numbers of the ledger row that is still to be written, and the model they are billed under.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Count {
    prompt: Option<i32>,
    completion: Option<i32>,
    cached: Option<i32>,
    reasoning: Option<i32>,
    estimated: bool,
    searches: i32,
    /// The model the turn asked. The job itself names the one it was asked **for**; a pinned agent, or one that follows
    /// the team's default, asks another.
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    /// The model the report names, when it names one: that goes before every other (the helper's always does).
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_model: Option<String>,
}

impl From<&Spent> for Count {
    fn from(spent: &Spent) -> Count {
        Count {
            prompt: spent.report.prompt_tokens,
            completion: spent.report.completion_tokens,
            cached: spent.report.cached_tokens,
            reasoning: spent.report.reasoning_tokens,
            estimated: spent.report.was_estimated.unwrap_or(false),
            searches: spent.searches,
            model: Some(spent.model.clone()),
            reported_model: spent.report.model.clone(),
        }
    }
}

impl Count {
    /// The whole row again: `blank` is what a turn of this job says that has asked nobody.
    pub(crate) fn onto(self, mut blank: Spent) -> Spent {
        blank.report.prompt_tokens = self.prompt;
        blank.report.completion_tokens = self.completion;
        blank.report.cached_tokens = self.cached;
        blank.report.reasoning_tokens = self.reasoning;
        blank.report.was_estimated = Some(self.estimated);
        blank.report.model = self.reported_model;
        blank.searches = self.searches;
        // a job of an older build names none
        if let Some(model) = self.model {
            blank.model = model;
        }
        blank
    }
}

impl AgentWorker {
    /// The end of this turn is decided and the database would not take it. The job goes back with that `end` and
    /// with what the attempt spent; `reason` is what the run and the job's row say in the meantime.
    pub(crate) async fn leave_end(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        end: End,
        reason: &str,
    ) -> Settlement {
        let spent = self.spend.of(job).as_ref().map(Count::from);
        let counted = spent.is_some();
        let mark = FinishOnly { end, spent }.mark();
        let left = Some(Left::End(mark.clone()));
        let settlement = self
            .give_back(job, run_id, END_AGAIN_SECONDS, reason, left)
            .await;
        // The count is on the job now, for whoever writes the end. The job is asked, because the reply to that
        // commit may be the one that was lost.
        if counted
            && finish_only_is_left(&self.pool, job, &mark)
                .await
                .unwrap_or(false)
        {
            self.spend.written(job);
        }
        settlement
    }

    /// Write what an earlier claim left of this turn — `None` when there is a turn to run. No model, no tool and no
    /// Hermes is asked here.
    pub(crate) async fn end_what_was_left(&self, job: &ClaimedAgentJob) -> Option<Settlement> {
        let payload: AgentJobPayload = serde_json::from_str(&job.payload).ok()?;
        let run_id = payload.run_id?;
        let left = payload.finish_only.as_ref().map(FinishOnly::read);
        let brought = left.as_ref().and_then(|left| left.spent.clone());
        let counted = brought.is_some();
        if let Some(count) = brought {
            let blank = self.spent(job, &payload, run_id, None, 0);
            self.spend.note(job, count.onto(blank));
        }
        let ran_now = payload.ran_now.as_ref().and_then(Value::as_str);
        let settlement = if job.attempts > self.config.max_attempts + CLAIMS_PAST_THE_CAP {
            self.give_up(job, run_id).await
        } else if let Some(left) = left {
            self.write_end(job, &payload, run_id, left.end).await
        } else if let Some(call_id) = ran_now {
            self.answer_with_result(job, &payload, run_id, call_id)
                .await
        } else {
            return None;
        };
        // A count that came with the job stays with it, for the claim that ends the turn. If that was this one and
        // it wrote no row — the person has stopped the run — the row is still to be written, by `process`.
        if counted && !closed_by_this_claim(&self.pool, job).await.unwrap_or(false) {
            self.spend.written(job);
        }
        Some(settlement)
    }

    async fn write_end(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        end: End,
    ) -> Settlement {
        match end {
            End::Sentence(code) => self.say(job, payload, run_id, Sentence::of(&code)).await,
            End::Card(code) => self.hosted_door_end(job, payload, run_id, &code).await,
            End::Failed(why) => self.close_failed_run_with_usage(job, run_id, &why).await,
            End::TimedOut(why) => self.close_timed_out_run(job, run_id, &why).await,
        }
    }

    /// End the turn with a sentence of the list.
    async fn say(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        sentence: &'static Sentence,
    ) -> Settlement {
        let Some(code) = sentence.failure else {
            let floor = ReadFloorSnapshot::Exempt;
            return self
                .finish_tool_turn(job, payload, run_id, sentence.text, floor, None)
                .await;
        };
        // What went wrong stands on the run since the attempt that found out. The sentence's transaction writes the
        // run's error again, and must not lose the only copy of it.
        let why = self
            .why_the_run_failed(job.workspace_id, run_id)
            .await
            .unwrap_or_else(|| code.to_string());
        let note = why.clone();
        let outcome = crate::TurnOutcome::Failed(code);
        let settlement = self
            .write_failure_turn(job, payload, run_id, &why, sentence.text, outcome, note)
            .await;
        if settlement == Settlement::Failed {
            // the run has failed for good: the helper's task of it, if there is one, ends with it (#4967)
            self.team_ai_task_end_failed(job.workspace_id, run_id).await;
        }
        settlement
    }

    async fn why_the_run_failed(&self, workspace_id: Uuid, run_id: Uuid) -> Option<String> {
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let why: Option<Option<String>> = sqlx::query_scalar(
                    "SELECT error->>'reason' FROM agent_run WHERE workspace_id = $1 AND id = $2",
                )
                .bind(workspace_id)
                .bind(run_id)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(why.flatten())
            })
        })
        .await
        .unwrap_or_default()
    }

    /// A tool ran, or was refused, without a card, and the turn's answer is what it returned: that stands in the room.
    async fn answer_with_result(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        call_id: &str,
    ) -> Settlement {
        let (channel_id, agent) = (payload.channel_id, payload.agent_member_id);
        let key = result_message_id(run_id, call_id);
        let found = with_tenant_tx(&self.pool, job.workspace_id, move |conn| {
            Box::pin(find_client_message_in_tx(conn, channel_id, agent, key))
        })
        .await;
        let result = match found {
            Ok(result) => result,
            Err(error) => {
                let reason = format!("the result of a tool could not be read: {error}");
                let left = Some(Left::Result(call_id.to_string()));
                return self
                    .give_back(job, run_id, END_AGAIN_SECONDS, &reason, left)
                    .await;
            }
        };
        // The body and not the props, which outlive it: a line that somebody has deleted is not said again.
        match result.and_then(|result| result.body) {
            Some(output) => {
                // nothing is read for this answer: these very words stand in this room already
                let floor = ReadFloorSnapshot::Exempt;
                self.finish_tool_turn(job, payload, run_id, &output, floor, Some(call_id))
                    .await
            }
            // Gone. The tool is not run again to find out what it said.
            None => {
                tracing::warn!(run_id = %run_id, "the result of a tool is gone; the turn ends as a failed one");
                self.say(job, payload, run_id, Sentence::of(crate::PROVIDER_FAILED))
                    .await
            }
        }
    }

    /// Not even the end of the turn can be written, claim after claim: the job is closed without it.
    async fn give_up(&self, job: &ClaimedAgentJob, run_id: Uuid) -> Settlement {
        const WHY: &str = "the end of a turn could not be written";
        tracing::error!(outbox_id = job.id, run_id = %run_id, attempts = job.attempts, "{WHY}");
        match self
            .mark_run_failed(job, run_id, WHY, AfterFailure::KeepOpen)
            .await
        {
            Ok(Marked::OverBefore) => return Settlement::Skipped,
            Err(JobTxError::NotMine) => return self.job_was_lost(job, run_id),
            Ok(Marked::AsAsked) | Err(JobTxError::Db(_)) => {}
        }
        self.settle_failed(job, WHY).await;
        self.team_ai_task_end_failed(job.workspace_id, run_id).await;
        Settlement::Failed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A code stands for one sentence and a sentence for one code, or a job would say something else than its
    /// turn did.
    #[test]
    fn every_sentence_comes_back_from_its_code() {
        for sentence in &SENTENCES {
            assert_eq!(Sentence::of(sentence.code), sentence);
            assert_eq!(
                End::saying(sentence.text),
                End::Sentence(sentence.code.to_string())
            );
        }
    }

    /// Every sentence the door says is on the list: one that is not would come back as the general failure.
    #[test]
    fn the_door_says_nothing_that_is_not_on_the_list() {
        let door = include_str!("hosted_door.rs");
        let mut said = 0;
        for (at, _) in door.match_indices("_SENTENCE: &str =") {
            let text = door[at..].split('"').nth(1).expect("a string");
            // two are the helper's own words, and the direct road never says them: what it would not hand on, and a
            // picture that came back as words
            if text.starts_with("이 글은 그대로 맡길 수 없어요")
                || text == hosted_door::ICON_ONLY_WORDS_SENTENCE
            {
                continue;
            }
            said += 1;
            assert!(
                SENTENCES.iter().any(|sentence| sentence.text == text),
                "{text}"
            );
        }
        assert_eq!(said, 8, "the door's own sentences");
    }

    /// What stands on the job, letter by letter: another build reads it.
    #[test]
    fn a_mark_is_a_code_and_numbers() {
        let whole = FinishOnly {
            end: End::no_picture(),
            spent: Some(Count {
                prompt: Some(120),
                completion: Some(40),
                cached: None,
                reasoning: Some(0),
                estimated: false,
                searches: 2,
                model: Some("gpt-9-picture".to_string()),
                reported_model: None,
            }),
        };
        let mark = json!({"end": {"card": "generation_failed"},
                          "spent": {"prompt": 120, "completion": 40, "cached": null, "reasoning": 0,
                                    "estimated": false, "searches": 2, "model": "gpt-9-picture"}});
        assert_eq!(whole.mark(), mark);
        assert_eq!(FinishOnly::read(&mark), whole);
        // a build that did not name the model
        let mut unnamed = mark.clone();
        unnamed["spent"]
            .as_object_mut()
            .expect("a count")
            .remove("model");
        let read = FinishOnly::read(&unnamed);
        assert_eq!(read.end, whole.end);
        assert_eq!(read.spent.expect("a count").model, None);
        let silent = FinishOnly {
            end: End::TimedOut("run deadline reached".to_string()),
            spent: None,
        };
        assert_eq!(
            silent.mark(),
            json!({"end": {"timed_out": "run deadline reached"}})
        );
        assert_eq!(FinishOnly::read(&silent.mark()), silent);
    }

    /// Whatever stands there, the turn is over: it is never run again because a mark could not be read.
    #[test]
    fn a_mark_of_another_build_is_a_failed_turn() {
        for mark in [json!(true), json!({"end": {"a_new_way": "code"}})] {
            let read = FinishOnly::read(&mark);
            assert_eq!(read.end, End::Sentence("provider_failed".to_string()));
        }
        assert_eq!(Sentence::of("a_new_code"), &SENTENCES[0]);
    }

    /// Hermes' own words do not go on the job; the door's do, as a code.
    #[test]
    fn a_door_answer_is_kept_only_when_it_is_ours() {
        let ours = End::of_door_answer(Some(hosted_door::CAPPED_SENTENCE));
        assert_eq!(ours, End::Sentence("cards_waiting".to_string()));
        for theirs in [Some("사진이 참 좋네요."), None] {
            assert_eq!(End::of_door_answer(theirs), End::no_picture());
        }
    }
}
