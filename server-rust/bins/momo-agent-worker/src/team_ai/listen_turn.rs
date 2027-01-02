//! The turn after a yes: nobody called for it, so it writes words or it leaves (ADR-0217 증보 3, #8097).
//!
//! It is an ordinary job of the team AI's with its own loop, for what it may do is not a shorter list of what a called turn may:
//! it proposes nothing, starts no long work, hands nothing over and opens no file. It may read this conversation, search the web
//! as long as it has not, and take `stay_quiet`. **What is not on offer is not refused, it ends the turn.**
//!
//! * **May it still speak?** is asked before it begins (so a turn that may not is never seen to work), before every call of its
//!   model, and in the transaction that writes, under the conversation's counter: by then nobody can write in between.
//! * **Whatever goes wrong, nothing is said.** A called turn owes its person a sentence. This one owes nobody anything, so a
//!   refusal, a failure, a timeout and a limit all end it the way silence does ([`super::quiet`]), once and for good.

use momo_agent::dm_listen::{Heard, Line, WhyNot, ANSWER_WITHIN_SECONDS};
use momo_messaging::DmWriter;
use momo_workspace_actions::team_ai_listen::{self, may_speak_in_tx};

use super::quiet::Quietly;
use super::*;

/// The line a job was made for, when nobody called for it. A job without one is judged as a line that is gone.
pub(super) fn heard_by(job: &ClaimedAgentJob, payload: &AgentJobPayload) -> Option<Heard> {
    payload.is_listen().then(|| Heard {
        workspace_id: job.workspace_id,
        channel_id: payload.channel_id,
        agent_member_id: payload.agent_member_id,
        message_id: payload.trigger_message_id.unwrap_or_default(),
    })
}

/// The last look, in the transaction that writes. `Some`: nothing is written, and this is how the turn ends.
///
/// The run is locked already; the conversation's counter comes next and the job last, the order everything keeps that writes
/// a line of a run (ADR-0245 CQ2-7).
pub(super) async fn too_late_to_speak_in_tx(
    conn: &mut PgConnection,
    heard: Heard,
    run_id: Uuid,
    turn: Option<Value>,
    digest: Option<&str>,
) -> Result<Option<Quietly>, DbError> {
    momo_messaging::lock_channel_counter_in_tx(conn, heard.channel_id).await?;
    let may = may_speak_in_tx(conn, &heard, ANSWER_WITHIN_SECONDS).await?;
    let may = may.and_then(|(line, _)| unchanged(line, digest));
    Ok(may.err().map(|why| quietly(heard, run_id, turn, why)))
}

fn unchanged(line: Line, digest: Option<&str>) -> Result<Line, WhyNot> {
    if digest.is_some_and(|original| original == line.body_digest()) {
        Ok(line)
    } else {
        Err(WhyNot::LineEdited)
    }
}

fn quietly(heard: Heard, run_id: Uuid, turn: Option<Value>, why: WhyNot) -> Quietly {
    Quietly {
        channel_id: heard.channel_id,
        agent: heard.agent_member_id,
        run_id,
        turn,
        unasked: Some((heard, why)),
    }
}

impl AgentWorker {
    /// Before anything of the job is done: may its turn speak at all, now that it has waited? `Some`: it is over, and nobody
    /// saw that there was one. A server that does this no longer ends what was left in line the same way.
    pub(crate) async fn end_if_nobody_listens(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Option<Settlement> {
        let heard = heard_by(job, payload)?;
        let why = match self.may_still_speak(heard, payload).await {
            Ok(Ok(_)) if job.attempts == 1 => return None,
            // A retry can settle a quiet end, but never asks the model for another answer.
            Ok(Ok(_)) => WhyNot::NoAnswer,
            Ok(Err(why)) => why,
            Err(error) => {
                tracing::warn!(outbox_id = job.id, error = %error, "a listen turn could not be judged");
                WhyNot::NoAnswer
            }
        };
        self.end_unasked(job, payload, why).await
    }

    /// A turn that failed or was refused somewhere on its way. `None`: somebody called for it, and is told.
    pub(crate) async fn end_unasked(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        why: WhyNot,
    ) -> Option<Settlement> {
        let heard = heard_by(job, payload)?;
        let Some(run_id) = payload.run_id else {
            self.settle_done(job, Some(why.as_str())).await;
            return Some(Settlement::Skipped);
        };
        Some(self.leave(job, quietly(heard, run_id, None, why)).await)
    }

    /// [`Self::end_unasked`] for a road that holds nothing but the job.
    pub(crate) async fn end_failed_if_unasked(&self, job: &ClaimedAgentJob) -> Option<Settlement> {
        let payload = serde_json::from_str::<AgentJobPayload>(&job.payload).ok()?;
        self.end_unasked(job, &payload, WhyNot::NoAnswer).await
    }

    /// Release the lease and delay the next attempt, even when only the quiet end remains.
    async fn leave(&self, job: &ClaimedAgentJob, quietly: Quietly) -> Settlement {
        let run_id = quietly.run_id;
        match self.end_quietly(job, quietly).await {
            Ok(settlement) => settlement,
            Err(error) => {
                tracing::warn!(outbox_id = job.id, error = %error, "a listen turn could not be ended");
                if job.attempts >= self.config.max_attempts {
                    return self
                        .close_failed_run_with_usage(job, run_id, "listen_end_failed")
                        .await;
                }
                self.hand_back(
                    job,
                    crate::backoff_seconds(job.attempts),
                    "listen_end_failed",
                    true,
                    None,
                )
                .await
            }
        }
    }

    async fn may_still_speak(
        &self,
        heard: Heard,
        payload: &AgentJobPayload,
    ) -> Result<Result<Line, WhyNot>, DbError> {
        if let Err(why) = self.listen_model(heard.workspace_id, false).await {
            return Ok(Err(why));
        }
        let may = with_tenant_tx(&self.pool, heard.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, room) = (heard.workspace_id, heard.channel_id);
                let shut = momo_messaging::room_shut_in_tx(conn, ws, room, DmWriter::AgentOrServer);
                if shut.await?.is_some() {
                    return Ok(Err(WhyNot::RoomShut));
                }
                let may = may_speak_in_tx(conn, &heard, ANSWER_WITHIN_SECONDS).await?;
                Ok(may.map(|(line, _)| line))
            })
        })
        .await?;
        Ok(may.and_then(|line| unchanged(line, payload.listen_body_digest.as_deref())))
    }

    /// The loop. The bounds are a called turn's: so many calls, so many readings, each call under its cut and all of it under
    /// the deadline of a request.
    pub(super) async fn team_ai_listen_turn(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        transport: &mut ResolvedTransport,
        (heard, gathered): (Heard, Gathered),
    ) -> Settlement {
        let started = Instant::now();
        let mut trace = TurnTrace::default();
        let mut spend: Option<Spend> = None;
        let written = self
            .write_words_or_leave(
                job,
                payload,
                run_id,
                transport,
                (heard, gathered),
                (&mut trace, &mut spend),
            )
            .await;
        trace.latency_ms = millis(started);
        let written = match written {
            Ok(text) => self
                .listen_model(heard.workspace_id, false)
                .await
                .map(|_| text),
            err => err,
        };
        match written {
            Ok(text) => {
                let answered = Ending::Answered;
                let trace = Some(trace);
                self.team_ai_finish(
                    job,
                    payload,
                    run_id,
                    Some(text),
                    json!({}),
                    spend,
                    answered,
                    trace,
                )
                .await
            }
            Err(why) => {
                let asked = trace.model_calls > 0;
                let turn = asked.then(|| trace.audit_detail(spend, team_ai_quiet::STAYED_QUIET));
                self.leave(job, quietly(heard, run_id, turn, why)).await
            }
        }
    }

    async fn write_words_or_leave(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        transport: &mut ResolvedTransport,
        (heard, gathered): (Heard, Gathered),
        (trace, spend): (&mut TurnTrace, &mut Option<Spend>),
    ) -> Result<String, WhyNot> {
        let state = &gathered.state;
        let caps = self.config.team_ai_caps();
        let usage = Usage {
            tokens_today: gathered.used_today,
            month_micro_usd: gathered.month_micro_usd,
        };
        // The line, or whoever wrote it, has gone since the last look.
        let Some(requester) = &gathered.requester else {
            return Err(WhyNot::LineGone);
        };
        if team_ai_limits::judge(&state.limits, &caps, &usage).is_some()
            || gathered.recent_requests > team_ai::MAX_REQUESTS_PER_10_MIN
        {
            return Err(WhyNot::TeamAiLimit);
        }
        if transport.needs_refresh(crate::now_ms())
            && self.refresh_and_reseal(transport).await.is_err()
        {
            return Err(WhyNot::NoModel);
        }
        let mut model = payload.model_or(&self.config.default_model).to_string();
        let wire = transport.endpoint.wire;
        let web = WebSearch::judge(
            state.web_search,
            caps.search_off(),
            wire_searches(wire),
            team_ai_limits::search_cap(&state.limits, &caps)
                .is_some_and(|cap| gathered.searches_today >= cap),
        );
        trace.model = model.clone();
        trace.model_swap = transport.model_swap();
        trace.wire = wire.as_str();
        trace.requester_member_id = Some(requester.member_id);

        let name = &gathered.roster.helper_display_name;
        let failed = |error: DbError| {
            tracing::warn!(run_id = %run_id, error = %error, "a listen turn could not read");
            WhyNot::NoAnswer
        };
        let mut talk = conversation::Talk::at(gathered.place.clone());
        let mut messages = vec![
            ChatMessage::system(String::new()),
            ChatMessage::user(String::new()),
        ];
        let mut read_used = false;
        let started = Instant::now();
        let deadline = self.config.team_ai_request_deadline;
        loop {
            if trace.model_calls as usize >= team_ai::MAX_MODEL_CALLS
                || started.elapsed() >= deadline
            {
                return Err(WhyNot::NoAnswer);
            }
            let line = self
                .may_still_speak(heard, payload)
                .await
                .map_err(failed)??;
            let live = self.check_run_liveness(heard.workspace_id, run_id).await;
            if !matches!(live, Ok(crate::RunLiveness::Live)) {
                return Err(WhyNot::NoAnswer);
            }
            // The live line was read with the choice. An unasked turn has no folded messages or files.
            let words = momo_messaging::invite_link::mask_links(&line.body);
            talk.look(&self.pool, &mut trace.carried)
                .await
                .map_err(failed)?;
            if !matches!(talk.prompt(), ConversationPrompt::On) {
                return Err(WhyNot::LineGone);
            }
            let searches =
                web == WebSearch::Available && !read_used && wire_searches(transport.endpoint.wire);
            let told = team_ai_listen::answer_prompt(name, searches, gathered.persona);
            messages[0] = ChatMessage::system(told);
            talk.write(&mut messages, &words);
            messages[1] = ChatMessage::user(team_ai_listen::told(&messages[1].content));

            let mut momo_tools = vec![team_ai_quiet::stay_quiet_definition()];
            if trace.tools.len() < team_ai::MAX_TOOL_CALLS {
                momo_tools.extend(talk.tool());
            }
            let search = || {
                let uses = team_ai::WEB_SEARCH_MAX_USES;
                crate::anthropic::web_search_tool(&model, &transport.endpoint.base_url, uses)
            };
            let request = ChatRequest {
                provider: None,
                model: model.clone(),
                messages: messages.clone(),
                max_tokens: Some(team_ai::MAX_OUTPUT_TOKENS),
                room: Some(team_ai::THOUGHT_TOKENS),
                background: false,
                tools: searches.then(search).into_iter().collect(),
                momo_tools,
            };
            let prompt_chars = request
                .messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum();
            let ceiling = output_ceiling(&transport.endpoint, &request, team_ai::MAX_OUTPUT_TOKENS);
            let left = deadline.saturating_sub(started.elapsed());
            let cut = self.config.team_ai_model_timeout.min(left);
            let signs = Signs::of(transport);
            let asking = self.provider.complete(&transport.endpoint, &request);
            let attempt = tokio::time::timeout(cut, key_relay::watched(&signs, asking)).await;
            // #8099: the next key, or the next model, from the top.
            let standing = Standing {
                workspace_id: heard.workspace_id,
                run_id: Some(run_id),
                requester: Some(requester.member_id),
                left: deadline.saturating_sub(started.elapsed()),
                images: false,
                first_try: job.attempts <= 1,
                waited: false,
                same_company: false,
                again: None,
            };
            if let Some((next, paid)) = self
                .relay_goes_on(transport, &attempt, &signs, standing)
                .await
            {
                if paid {
                    trace.model_calls += 1;
                    *spend = Spend::add(*spend, Spend::of(None, prompt_chars, ceiling));
                    self.note_request_spend(
                        job,
                        payload,
                        run_id,
                        *spend,
                        &next,
                        trace.web_searches,
                    );
                }
                trace.goes_on(transport, &next);
                model = next;
                continue;
            }
            trace.model_calls += 1;
            let (used, searched) = match &attempt {
                Ok(Ok(answer)) => (answer.usage, answer.web_search_requests.max(0)),
                _ => (None, 0),
            };
            trace.web_searches += searched;
            *spend = Spend::add(*spend, Spend::of(used, prompt_chars, ceiling));
            self.note_request_spend(job, payload, run_id, *spend, &model, trace.web_searches);
            let Ok(Ok(answer)) = attempt else {
                let status = refused_status(&attempt);
                tracing::warn!(run_id = %run_id, status, "a listen turn's model gave no answer");
                return Err(WhyNot::NoAnswer);
            };

            let mut called = answer.tool_calls.iter();
            if called.any(|call| team_ai_quiet::is_stay_quiet(&call.name)) {
                return Err(WhyNot::NothingToSay);
            }
            if answer.tool_calls.is_empty() {
                let text = answer.text.trim().chars().take(team_ai::ANSWER_CHARS_MAX);
                let text: String = text.collect();
                return match text.is_empty() {
                    true => Err(WhyNot::NoAnswer),
                    false => Ok(text),
                };
            }
            if !answer.tool_calls.iter().all(|call| talk.offers(&call.name)) {
                return Err(WhyNot::NoAnswer);
            }
            let mut given = Vec::with_capacity(answer.tool_calls.len());
            for call in &answer.tool_calls {
                if trace.tools.len() >= team_ai::MAX_TOOL_CALLS {
                    break;
                }
                let args = call.arguments_json();
                let (outcome, reading) = talk.read(&self.pool, &args).await.map_err(failed)?;
                let room = heard.channel_id;
                let floor = (room, crate::read_floor::ReadFloorSnapshot::Exempt);
                trace.record_read_tool_result(&outcome, &[room], vec![floor], None);
                trace.tools.push(momo_agent::tools::normalize(&call.name));
                trace.tool_codes.push(outcome.code());
                given.push(conversation::Talk::given(&outcome, reading));
            }
            read_used = true;
            messages.push(ChatMessage {
                role: "assistant".to_string(),
                content: "(읽기 도구 호출)".to_string(),
            });
            talk.answer(&mut messages, given);
        }
    }
}
