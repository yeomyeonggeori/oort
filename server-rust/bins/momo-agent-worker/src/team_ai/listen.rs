//! Asking whether the team AI should speak to what nobody called it with (ADR-0217 증보 3, #8097).
//!
//! A loop beside the turns, as the summaries' is: it takes none of their seats, and nothing that a person asked for waits for
//! it. Where the server does not do this it does not run. One question, from the mark to the turn it may lead to:
//!
//! 1. the mark is taken away, in a transaction of its own. So a line is asked about at most once, by one worker, and one that
//!    dies here has asked for nothing;
//! 2. may the agent speak to that line now ([`team_ai_listen::may_speak_in_tx`]), and is there anything left to spend?
//! 3. is there a model to ask? The one that writes the summaries, whichever company an administrator chose for them today;
//! 4. the last lines are read, and the question goes out;
//! 5. what it cost and what came of it is written down. Without that nothing follows;
//! 6. after a yes: may it still, now that nobody can write in between? Then the turn is made ([`super::listen_turn`]).
//!
//! **Every way out is silence**, with one closed word in the audit, and none of them is tried again. No line, no name and
//! nothing a model wrote is in a log or an audit row.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use momo_agent::dm_listen::{
    self, Due, Heard, Line, WhyNot, ANSWER_WITHIN_SECONDS, ASK_WITHIN_SECONDS, LISTEN_ADDRESSING,
};
use momo_agent::{
    mention_job_payload, mention_run_input, MentionCandidate, MentionTrigger, NewAgentRun,
    RunTrigger, UsageSource,
};
use momo_messaging::{called, DmWriter};
use momo_settings::preset_at;
use momo_workspace_actions::team_ai_conversation::heard::{last_lines, HeardLine};
use momo_workspace_actions::team_ai_listen::{
    self, may_speak_in_tx, Question, GATE_WITHIN_SECS, GATE_WORDS,
};

use super::*;
use crate::summary::SummaryModel;

/// How often the loop looks for conversations whose time has come.
const LOOK_EVERY: Duration = Duration::from_secs(1);
/// How many of them one look finds. Four are asked about at once.
const FOUND_AT_ONCE: i64 = 32;

impl AgentJobPayload {
    /// Nobody called for this turn.
    pub(crate) fn is_listen(&self) -> bool {
        self.wake_reason.as_deref() == Some(LISTEN_ADDRESSING)
    }
}

/// A line that may be asked about, and what the agent is called.
struct Ready {
    line: Line,
    name: String,
}

/// What came of one question.
struct Asked {
    /// `None`: neither a yes nor a no came back, and that is a no.
    said: Option<bool>,
    outcome: &'static str,
    /// `None`: the company turned the question away, and that costs nothing.
    spend: Option<Spend>,
    latency_ms: i64,
    lines: usize,
}

/// The question as it goes out. Whatever sends it, the loop or the tool that measures the sentence
/// (`tests/listen_bodies.rs`), sends this.
pub fn gate_request(model: &str, question: Question) -> ChatRequest {
    ChatRequest {
        provider: None,
        model: model.to_string(),
        messages: vec![
            ChatMessage::system(question.system),
            ChatMessage::user(question.user),
        ],
        max_tokens: Some(GATE_WORDS),
        room: None,
        background: true,
        tools: Vec::new(),
        momo_tools: Vec::new(),
    }
}

impl AgentWorker {
    /// The loop, until `stop` flips. What it is asking at that moment it asks to the end.
    pub(crate) async fn run_dm_listen_loop(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        if !self.config.listens() {
            return;
        }
        tracing::info!(
            daily_token_cap = self.config.dm_listen_daily_token_cap,
            "dm listen loop starting"
        );
        let mut ticker = tokio::time::interval(LOOK_EVERY);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => break,
                _ = ticker.tick() => {}
            }
            self.dm_listen_sweep().await;
        }
        tracing::info!("dm listen loop stopped");
    }

    /// One look, and everything it found asked about. How many marks it found, for a test that makes one at a time.
    pub async fn dm_listen_sweep(&self) -> usize {
        if !self.config.listens() {
            return 0;
        }
        let due = async {
            let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
            dm_listen::due_now(&mut conn, FOUND_AT_ONCE).await
        };
        let due = match due.await {
            Ok(due) => due,
            Err(error) => {
                tracing::warn!(error = %error, "dm listen: looking for conversations failed");
                return 0;
            }
        };
        let next = AtomicUsize::new(0);
        let one_after_another = || async {
            while let Some(due) = due.get(next.fetch_add(1, Ordering::Relaxed)) {
                if let Err(error) = self.ask_about(*due).await {
                    tracing::warn!(
                        workspace_id = %due.workspace_id,
                        channel_id = %due.channel_id,
                        error = %error,
                        "dm listen: a question failed; nothing is said"
                    );
                }
            }
        };
        tokio::join!(
            one_after_another(),
            one_after_another(),
            one_after_another(),
            one_after_another(),
        );
        due.len()
    }

    /// `sends`: as in [`Self::summary_model_for`].
    pub(super) async fn listen_model(
        &self,
        ws: Uuid,
        sends: bool,
    ) -> Result<(ResolvedTransport, String), WhyNot> {
        if !self.config.listens() {
            return Err(WhyNot::Off);
        }
        match self.summary_model_for(ws, sends, false).await {
            SummaryModel::Ready { transport, model } => Ok((transport, model)),
            _ => Err(WhyNot::NoModel),
        }
    }

    async fn ask_about(&self, due: Due) -> Result<(), DbError> {
        let taken = with_tenant_tx(&self.pool, due.workspace_id, move |conn| {
            Box::pin(async move { dm_listen::take_due_in_tx(conn, &due).await })
        });
        let Some(heard) = taken.await? else {
            return Ok(());
        };
        let Ready { line, name } = match self.may_be_asked_about(heard).await? {
            Ok(ready) => ready,
            Err(why) => return self.say_nothing_to(heard, why).await,
        };
        let (mut transport, mut model) = match self.listen_model(heard.workspace_id, true).await {
            Ok(pair) => pair,
            Err(why) => return self.say_nothing_to(heard, why).await,
        };
        if transport.needs_refresh(crate::now_ms())
            && self.refresh_and_reseal(&mut transport).await.is_err()
        {
            return self.say_nothing_to(heard, WhyNot::NoModel).await;
        }
        let place = Place {
            workspace_id: heard.workspace_id,
            room: heard.channel_id,
            helper: heard.agent_member_id,
            requester: line.author_member_id,
            message: heard.message_id,
            folded: Vec::new(),
            unasked: true,
        };
        let lines = last_lines(&self.pool, &place, self.config.utc_offset_minutes).await?;
        let Some(lines) = lines else {
            return self.say_nothing_to(heard, WhyNot::LineGone).await;
        };
        let asked = self
            .ask_the_gate(
                heard,
                &mut transport,
                &mut model,
                (line.author_member_id, &name, &lines),
            )
            .await;
        let yes = asked.said == Some(true);
        // An address nobody here knows is an operator's own, and stands in no row a workspace can read.
        let company = preset_at(&transport.endpoint.base_url).map(|company| company.label);
        self.write_the_question_down(heard, asked, company, model)
            .await?;
        if !yes {
            return Ok(());
        }
        match self.give_it_a_turn(heard).await? {
            Ok(run_id) => {
                tracing::debug!(run_id = %run_id, "dm listen: a line gets an answer");
                Ok(())
            }
            Err(why) => self.say_nothing_to(heard, why).await,
        }
    }

    /// Everything that can be said without a model, in one read.
    async fn may_be_asked_about(&self, heard: Heard) -> Result<Result<Ready, WhyNot>, DbError> {
        let (day_cap, caps) = (
            self.config.dm_listen_daily_token_cap,
            self.config.team_ai_caps(),
        );
        with_tenant_tx(&self.pool, heard.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, room) = (heard.workspace_id, heard.channel_id);
                let (line, agent) = match may_speak_in_tx(conn, &heard, ASK_WITHIN_SECONDS).await? {
                    Ok(may) => may,
                    Err(why) => return Ok(Err(why)),
                };
                let shut = momo_messaging::room_shut_in_tx(conn, ws, room, DmWriter::AgentOrServer);
                if shut.await?.is_some() {
                    return Ok(Err(WhyNot::RoomShut));
                }
                let here = called::names_in_the_room_in_tx(conn, ws, room).await?;
                if calls_somebody_else(&line, agent.member_id, here) {
                    return Ok(Err(WhyNot::CallsAnother));
                }
                if dm_listen::answered_enough_in_tx(conn, ws, room, agent.member_id).await? {
                    return Ok(Err(WhyNot::RoomLimit));
                }
                if dm_listen::tokens_asked_today_in_tx(conn, ws).await? >= day_cap {
                    return Ok(Err(WhyNot::DailyTokenCap));
                }
                if has_had_enough_in_tx(conn, ws, &agent, &caps, line.author_member_id).await? {
                    return Ok(Err(WhyNot::TeamAiLimit));
                }
                let name = agent.display_name;
                Ok(Ok(Ready { line, name }))
            })
        })
        .await
    }

    async fn ask_the_gate(
        &self,
        heard: Heard,
        transport: &mut ResolvedTransport,
        model: &mut String,
        (asked_by, name, lines): (Uuid, &str, &[HeardLine]),
    ) -> Asked {
        let mut request = gate_request(model, team_ai_listen::question(name, lines));
        let prompt_chars = request
            .messages
            .iter()
            .map(|message| message.content.chars().count())
            .sum();
        let ceiling = output_ceiling(&transport.endpoint, &request, GATE_WORDS);
        let started = Instant::now();
        // #8099: one question and one time for it, whoever answers.
        let answer = loop {
            let left = Duration::from_secs(GATE_WITHIN_SECS).saturating_sub(started.elapsed());
            let signs = Signs::of(transport);
            let asking = self.provider.complete(&transport.endpoint, &request);
            let answer = tokio::time::timeout(left, key_relay::watched(&signs, asking)).await;
            let standing = Standing {
                workspace_id: heard.workspace_id,
                run_id: None,
                requester: Some(asked_by),
                left: Duration::from_secs(GATE_WITHIN_SECS).saturating_sub(started.elapsed()),
                images: false,
                first_try: true,
                waited: false,
                same_company: true,
                again: None,
            };
            let next = self.relay_goes_on(transport, &answer, &signs, standing);
            let Some((next, _)) = next.await else {
                break answer;
            };
            request.model.clone_from(&next);
            *model = next;
        };
        let spend = |usage| Some(Spend::of(usage, prompt_chars, ceiling));
        let (said, outcome, spend) = match answer {
            // A tool was not on offer: whoever calls one has not answered.
            Ok(Ok(answer)) => {
                let said =
                    team_ai_listen::verdict(&answer.text).filter(|_| answer.tool_calls.is_empty());
                let outcome = match said {
                    Some(true) => "yes",
                    Some(false) => "no",
                    None => "unclear",
                };
                (said, outcome, spend(answer.usage))
            }
            Ok(Err(ProviderError::HttpStatus(..) | ProviderError::EgressDenied(_))) => {
                (None, "refused", None)
            }
            Ok(Err(_)) => (None, "failed", spend(None)),
            Err(_) => (None, "timed_out", spend(None)),
        };
        Asked {
            said,
            outcome,
            spend,
            latency_ms: millis(started),
            lines: lines.len(),
        }
    }

    /// The question's own two rows: the agent's spend, which its limits of a day and a month count, and what came of it.
    async fn write_the_question_down(
        &self,
        heard: Heard,
        asked: Asked,
        company: Option<&'static str>,
        model: String,
    ) -> Result<(), DbError> {
        let usage = asked.spend.map(|spend| spend.usage).unwrap_or_default();
        let tokens = i64::from(usage.prompt_tokens) + i64::from(usage.completion_tokens);
        let detail = json!({
            "channel_id": heard.channel_id,
            "message_id": heard.message_id,
            "answer": asked.said == Some(true),
            "outcome": asked.outcome,
            "company": company,
            "model": model,
            "lines": asked.lines,
            "tokens": tokens,
            "prompt_tokens": usage.prompt_tokens,
            "completion_tokens": usage.completion_tokens,
            "estimated": asked.spend.is_some_and(|spend| spend.estimated),
            "latency_ms": asked.latency_ms,
        });
        let row = asked.spend.map(|spend| {
            let report = question_report(spend, &model);
            let mut row = RunUsageReport::resolve(Some(&report), &model, None, None);
            row.source = UsageSource::Measured;
            row
        });
        with_tenant_tx(&self.pool, heard.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, agent) = (heard.workspace_id, heard.agent_member_id);
                if let Some(row) = &row {
                    let room = heard.channel_id;
                    momo_agent::record_question_usage_in_tx(conn, ws, agent, room, row).await?;
                }
                audit::write_audit(
                    conn,
                    &AuditEntry::new(ws, dm_listen::JUDGED_ACTION)
                        .by(agent)
                        .target("channel", heard.channel_id)
                        .with_schema(dm_listen::AUDIT_SCHEMA, detail),
                )
                .await?;
                Ok(())
            })
        })
        .await
    }

    /// The run and its job, if it may still have them. The conversation's counter comes first, as in a send: a line that was on
    /// its way is there now, or comes after this.
    ///
    /// The person who wrote the line is the one it is answered for, and nobody is said to have called: no eye, no 「일하는 중」
    /// until it begins, and nothing a call may do.
    async fn give_it_a_turn(&self, heard: Heard) -> Result<Result<Uuid, WhyNot>, DbError> {
        if let Err(why) = self.listen_model(heard.workspace_id, false).await {
            return Ok(Err(why));
        }
        let shared_runner_models = self.config.shared_runner_allowed_models.clone();
        with_tenant_tx(&self.pool, heard.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, room) = (heard.workspace_id, heard.channel_id);
                let by = DmWriter::AgentOrServer;
                let shut = momo_messaging::room_shut_before_a_line_in_tx(conn, ws, room, by);
                if shut.await?.is_some() {
                    return Ok(Err(WhyNot::RoomShut));
                }
                let may = may_speak_in_tx(conn, &heard, ANSWER_WITHIN_SECONDS).await?;
                let (line, agent) = match may {
                    Ok(may) => may,
                    Err(why) => return Ok(Err(why)),
                };
                if dm_listen::answered_enough_in_tx(conn, ws, room, agent.member_id).await? {
                    return Ok(Err(WhyNot::RoomLimit));
                }
                let routing = momo_agent::resolve_mention_routing_with_shared_runner(
                    &agent,
                    None,
                    &shared_runner_models,
                );
                let Ok(routing) = routing else {
                    return Ok(Err(WhyNot::NoModel));
                };
                // Where the line stands, and not what it says: the turn reads that when it needs it, and nobody handed it over.
                let trigger = MentionTrigger {
                    workspace_id: ws,
                    channel_id: room,
                    message_id: heard.message_id,
                    message_seq: line.seq,
                    author_member_id: line.author_member_id,
                    body: "",
                    hlc_ts: line.hlc_ts,
                };
                let started_by = RunTrigger::Mention {
                    message_id: heard.message_id,
                    agent_member_id: agent.member_id,
                };
                let key = started_by.idempotency_key();
                let mut input = mention_run_input(&trigger, agent.member_id, &key, None, 0, None);
                input["addressing"] = json!(LISTEN_ADDRESSING);
                // Not 「mention」: that is work somebody handed over, and stands on the board of it.
                input["surface"] = json!(LISTEN_ADDRESSING);
                let run = momo_agent::create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: room,
                        trigger: started_by,
                        parent_run_id: None,
                        max_steps: agent.max_run_steps,
                        depth: 0,
                        input,
                    },
                )
                .await?;
                if !run.created {
                    return Ok(Err(WhyNot::SpokeSince));
                }
                // Nothing of the conversation rides along: the turn reads what it may know when it is asked for it.
                let mut job =
                    mention_job_payload(&trigger, &agent, &routing, run.id, &[], 0, "worker");
                job["wake_reason"] = json!(LISTEN_ADDRESSING);
                job["listen_body_digest"] = json!(line.body_digest());
                momo_outbox::emit_outbox(
                    conn,
                    ws,
                    momo_outbox::OutboxKind::AgentJob,
                    momo_agent::MENTION_JOB_METHOD_WORKER,
                    &job,
                    Some(agent.member_id),
                )
                .await?;
                Ok(Ok(run.id))
            })
        })
        .await
    }

    async fn say_nothing_to(&self, heard: Heard, why: WhyNot) -> Result<(), DbError> {
        with_tenant_tx(&self.pool, heard.workspace_id, move |conn| {
            Box::pin(async move { skipped_in_tx(conn, &heard, None, why).await })
        })
        .await
    }
}

/// Has the team AI reached a limit of its day or month, or does this person already ask it as often as anybody may?
async fn has_had_enough_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent: &MentionCandidate,
    caps: &team_ai_limits::OperatorCaps,
    author: Uuid,
) -> Result<bool, DbError> {
    let (ws, helper) = (workspace_id, agent.member_id);
    let limits = TeamAiWorkspace::from_settings(&agent.workspace_settings).limits;
    let month = team_ai_limits::month_spend_if_limited_in_tx(conn, ws, helper, &limits);
    let month_micro_usd = month.await?.cost_micro_usd;
    let usage = Usage {
        tokens_today: team_ai::tokens_used_today_in_tx(conn, ws, helper).await?,
        month_micro_usd,
    };
    let often = team_ai::recent_requests_by_in_tx(conn, ws, helper, author).await?;
    Ok(team_ai_limits::judge(&limits, caps, &usage).is_some()
        || often >= team_ai::MAX_REQUESTS_PER_10_MIN)
}

/// Does the line call somebody who sits there and is not the agent (「민수야, …」)? Who wrote it calls nobody by their own name.
fn calls_somebody_else(line: &Line, agent: Uuid, here: Vec<called::Named>) -> bool {
    let (agents, others): (Vec<_>, Vec<_>) = here
        .into_iter()
        .filter(|member| member.member_id != line.author_member_id)
        .partition(|member| member.member_id == agent);
    agents
        .first()
        .is_none_or(|listener| called::calls_another(&line.body, listener, &others))
}

fn question_report(spend: Spend, model: &str) -> RunUsageReport {
    RunUsageReport {
        model: Some(model.to_string()),
        effort: None,
        prompt_tokens: Some(spend.usage.prompt_tokens),
        completion_tokens: Some(spend.usage.completion_tokens),
        cached_tokens: Some(spend.usage.cached_tokens),
        reasoning_tokens: Some(spend.usage.reasoning_tokens),
        cost_micro_usd: None,
        was_estimated: Some(spend.estimated),
    }
}

/// One line that nothing is said to, and why. `run_id`: the turn that found it out, when there was one.
pub(super) async fn skipped_in_tx(
    conn: &mut PgConnection,
    heard: &Heard,
    run_id: Option<Uuid>,
    why: WhyNot,
) -> Result<(), DbError> {
    let entry = AuditEntry::new(heard.workspace_id, dm_listen::SKIPPED_ACTION)
        .by(heard.agent_member_id)
        .target("channel", heard.channel_id)
        .with_schema(
            dm_listen::AUDIT_SCHEMA,
            json!({
                "channel_id": heard.channel_id,
                "message_id": heard.message_id,
                "reason": why.as_str(),
            }),
        );
    let entry = match run_id {
        Some(run_id) => entry.run(run_id),
        None => entry,
    };
    audit::write_audit(conn, &entry).await?;
    Ok(())
}
