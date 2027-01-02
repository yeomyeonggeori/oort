//! The `agent_job` payload the server enqueues, as this worker reads it.
//!
//! Producer of truth: Swift `MessageRoutes.mentionJobPayload` (:2276-2346) —
//! the object written into `outbox.payload` for `method='publish'`. Consumer of
//! truth: Swift `AgentWorker/AgentJobPayload.swift`. This struct is the Rust
//! port of the consumer, narrowed to the fields a B5.1 turn actually uses.
//!
//! ## Why unknown fields are ignored rather than rejected
//!
//! Serde's default (`deny_unknown_fields` **off**) is deliberate here. The
//! payload is additive by contract — `context_packet`, `tool_grants`,
//! `memory_refs`, `step_count`, `depth`, `consecutive_auto`, `delivery` all ride
//! along for consumers this batch does not implement — and a strict decode would
//! turn every future server-side addition into a fleet of permanently poisoned
//! jobs. Swift makes the same call (every field is `decodeIfPresent`).
//!
//! What that costs: a payload missing `agent_member_id` or `channel_id` cannot
//! be run at all, so those two stay **required** and a decode failure is
//! terminal (the claim marks the row `failed` rather than retrying poison).

use serde::Deserialize;
use uuid::Uuid;

/// The decoded shape of an `agent_job` outbox row's `payload` (L4 §3.5).
#[derive(Debug, Clone, Deserialize)]
pub struct AgentJobPayload {
    /// `agent_run.id`. Absent on legacy/fixture jobs, which then have no run to
    /// transition and no ledger row to write.
    #[serde(default)]
    pub run_id: Option<Uuid>,
    /// The agent (`member.id`) — also the outbox `partition_key`.
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    #[serde(default)]
    pub author_member_id: Option<Uuid>,
    #[serde(default)]
    pub trigger_message_id: Option<Uuid>,
    #[serde(default)]
    pub trigger_message_seq: Option<i64>,
    /// ADR-0245 CQ8 (#8097): the messages the same person added while this turn waited — the team AI's
    /// jobs only, and absent when there are none. Its turn answers the trigger **and these**
    /// (`momo_workspace_actions::team_ai_request`), and nothing else of the conversation.
    #[serde(default)]
    pub folded_message_ids: Vec<Uuid>,
    /// The resolved model (ADR-0134 D4: always on the payload). Empty means
    /// "fall back to `AGENT_MODEL`", matching Swift's `?? ""` decode.
    #[serde(default)]
    pub model: String,
    /// #3147: where `model` came from — `"agent"` (a choice) or
    /// `"instance_default"` (the agent follows the instance default). Absent
    /// (a job enqueued before this key existed) reads as `agent`: the team's
    /// 「기본 AI」 row is applied only on the explicit fact, never guessed.
    #[serde(default)]
    pub model_source: Option<String>,
    /// The name `model` goes out as, once the turn knows where it goes (#8097,
    /// `momo_workspace_actions::model_name`). The turn's own, never the job's: a step it leaves behind asks for what
    /// the job asked for, wherever the link points by then.
    #[serde(skip)]
    pub sent_model: Option<String>,
    /// Another model than the one that was picked is answering (#8099): what its answer says of it. Never on the wire.
    #[serde(skip)]
    pub model_swap: Option<serde_json::Value>,
    /// ADR-0134 D2 reasoning effort, recorded on `usage_ledger.effort`.
    #[serde(default)]
    pub effort: Option<String>,
    /// The trigger text. Used only when `recent_messages` is absent (the
    /// amnesiac legacy path).
    #[serde(default)]
    pub prompt: String,
    /// `agent.system_prompt` → the first `system` chat message (MOMO-302).
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// Same-channel history window, ASC by seq (MOMO-302).
    #[serde(default)]
    pub recent_messages: Vec<RecentMessage>,
    /// Reserve/limit basis (§8.5). `None` → the config default.
    #[serde(default)]
    pub max_output_tokens: Option<i32>,
    /// Echoed onto the reply's `props` so a client can attribute the answer.
    #[serde(default)]
    pub source_attribution: Option<serde_json::Value>,

    // -- goal SRV-T1: the tool channel and the approval resume --------------
    /// `agent.tool_schema`, shipped by `mention_job_payload` since B5.2 and
    /// discarded by this worker until now.
    ///
    /// Typed as a bare `Value`, not `Vec<Value>`: the column defaults to `[]`
    /// but an operator may have written an object, and this payload's whole
    /// contract is that a shape it does not expect must not poison the job.
    /// [`AgentJobPayload::tool_schema`] is what normalises it.
    #[serde(default)]
    pub tools: Option<serde_json::Value>,
    /// `agent_profile.enabled_tools` as the mention path froze it (goal
    /// SRV-B3f) — **names**, resolved against this build's catalog by
    /// [`AgentJobPayload::enabled_tools`].
    #[serde(default)]
    pub enabled_tools: Option<serde_json::Value>,
    /// The Context Packet's tool-grant projection — G6's authoritative input.
    ///
    /// `None` (absent) and `Some([])` mean different things and both fail
    /// closed: absent = no projection, empty = a projection naming no grant for
    /// this tool. `momo_agent::tools::approval_reason` treats each as
    /// approval-required.
    #[serde(default)]
    pub tool_grants: Option<serde_json::Value>,
    /// Set only on a `method='resume_approval'` job: the approval a human just
    /// approved. Its presence is what tells the worker this is a resume rather
    /// than a first turn.
    #[serde(default)]
    pub resume_from_approval_id: Option<Uuid>,
    /// The tool call that approval authorised.
    #[serde(default)]
    pub approved_tool_call: Option<ApprovedToolCall>,
    /// The human who approved. The tool executes with **their** authority — see
    /// `crate::tool_exec`.
    #[serde(default)]
    pub approved_by: Option<Uuid>,
    /// ADR-0125 D6-A (#1114) — the work host the approver chose on the card.
    ///
    /// Carried beside the call rather than inside `approved_tool_call.arguments`
    /// because those arguments are the model's own utterance, stored byte for
    /// byte. A host the human picked is a *different* fact, and overwriting the
    /// model's words with it would change what the model is shown it said.
    #[serde(default)]
    pub approved_host_id: Option<Uuid>,
    /// The source run's step budget, carried across the pause so an approved
    /// tool call resumes inside the same G3 cap it paused under.
    #[serde(default)]
    pub step_count: Option<i32>,
    #[serde(default)]
    pub max_steps: Option<i32>,
    /// Producer stamp. Welcome jobs set `server.welcome.kickoff.v1`.
    #[serde(default)]
    pub created_from: Option<String>,
    /// Requested welcome marker (`opener` / `provider-required` / `closer`).
    #[serde(default)]
    pub welcome_kind: Option<String>,
    /// ADR-0201 증보 v3 B5 (#4967): the **new payload kind** `team_ai_task_step`. Set only on the job
    /// that runs one step of the team AI's long task — the step number it intends to run. It is a
    /// hint, not the judgement: task mode is the existence of the run's `team_ai_task` row, and
    /// `momo_agent::team_ai_task::decide_step` compares this number with the row, so a duplicate,
    /// a re-claim or a late job all reach the same verdict. A request's own first-turn job carries
    /// none (read as step 1).
    #[serde(default)]
    pub team_ai_task_step: Option<i32>,
    /// #8022: an earlier step of this task read the workspace's member names. The plan and note the
    /// step goes on from may hold them, so what it publishes is judged by the same recheck.
    #[serde(default)]
    pub team_ai_roster_read: Option<momo_workspace_actions::team_ai_tools::RosterRead>,
    /// Server-owned wake reason (`"signal"` for inbound signal runs, ADR-0235 D4 · #7742).
    #[serde(default)]
    pub wake_reason: Option<String>,
    /// A listening turn may only answer the words it was created for.
    #[serde(default)]
    pub listen_body_digest: Option<String>,
    /// Server-owned signal metadata attached by `enqueue_signal_turn_in_tx` (#7742).
    #[serde(default)]
    pub signal: Option<serde_json::Value>,
    /// ADR-0245 CQ2-8 (#8097) — the claim before left this turn over but for its end ([`crate::finish_only`]).
    /// Undecoded here: a mark this build cannot read must not make the job one that cannot be read.
    #[serde(default)]
    pub finish_only: Option<serde_json::Value>,
    /// ADR-0245 CQ2-8 — the call id of a tool that ran without a card. What it returned stands in the room, and
    /// the turn is answered with it.
    #[serde(default)]
    pub ran_now: Option<serde_json::Value>,
}

/// The tool call a human approved (`approval.payload.tool_call`, projected by
/// `momo_agent::approval::resume_job_payload`).
#[derive(Debug, Clone, Deserialize)]
pub struct ApprovedToolCall {
    #[serde(default)]
    pub call_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
}

impl AgentJobPayload {
    /// The model this turn runs on: the payload's resolved value, or the
    /// process default when the server sent none (Swift `Config.agentModel`) —
    /// and, once the turn knows where it goes, the name that goes out for it.
    pub fn model_or<'a>(&'a self, fallback: &'a str) -> &'a str {
        if let Some(name) = &self.sent_model {
            return name;
        }
        let trimmed = self.model.trim();
        if trimmed.is_empty() {
            fallback
        } else {
            trimmed
        }
    }

    /// Whether this turn's model is *not* the agent's own choice, i.e. the agent
    /// follows the instance default and the team 「기본 AI」 row applies (#3147).
    pub fn follows_instance_default(&self) -> bool {
        self.model_source.as_deref() == Some("instance_default")
    }

    /// The declared tools as the provider wants them: an array, or empty.
    ///
    /// Anything that is not an array becomes empty rather than an error. An
    /// operator who wrote an object into `agent.tool_schema` has a
    /// misconfigured agent, and the honest consequence is an agent with no
    /// tools — not a job the worker fails forever.
    pub fn tool_schema(&self) -> Vec<serde_json::Value> {
        self.tools
            .as_ref()
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    /// Raw tool names listed in the profile's `enabled_tools` column.
    ///
    /// A non-array value reads as none — the same fail-closed direction
    /// [`AgentJobPayload::tool_schema`] takes for a misconfigured column.
    pub fn enabled_tool_names(&self) -> Vec<String> {
        self.enabled_tools
            .as_ref()
            .and_then(serde_json::Value::as_array)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|entry| entry.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The tool definitions this build can offer for the names the profile
    /// turned on (goal SRV-B3f).
    ///
    /// Resolved **here**, against the running build's catalog, rather than read
    /// out of the payload: a job frozen by one deployment can be claimed by a
    /// newer one, and the tools a turn advertises must be the ones the process
    /// answering it can actually execute.
    ///
    /// A non-array value reads as none — the same fail-closed direction
    /// [`AgentJobPayload::tool_schema`] takes for a misconfigured column.
    pub fn enabled_tools(&self) -> Vec<momo_agent::tools::ToolDefinition> {
        momo_agent::tools::enabled_tool_definitions(&self.enabled_tool_names())
    }

    /// The G6 grant projection, or `None` when the payload carries none.
    pub fn grants(&self) -> Option<Vec<momo_agent::ToolGrant>> {
        self.tool_grants
            .as_ref()
            .filter(|value| value.is_array())
            .map(momo_agent::ToolGrant::from_json_array)
    }

    /// Is the turn over, but for its end that a claim before could not write (ADR-0245 CQ2-8)?
    pub(crate) fn has_only_its_end_left(&self) -> bool {
        self.finish_only.is_some() || self.ran_now.is_some()
    }

    /// Is this job the resume of an approved tool call?
    pub fn is_resume(&self) -> bool {
        self.resume_from_approval_id.is_some()
    }

    /// The step of the team AI's task this job intends to run (`1` for a first-turn job).
    pub fn task_step(&self) -> i32 {
        self.team_ai_task_step.unwrap_or(1).max(1)
    }

    /// ADR-0181 welcome kickoff job. The worker creates the run so a missing
    /// provider can post `ProviderRequired` without consuming the opener key.
    pub fn is_welcome(&self) -> bool {
        self.created_from.as_deref() == Some(momo_agent::WELCOME_JOB_CREATED_FROM)
            || self.welcome_kind.is_some()
    }

    /// ADR-0235 D7 · D8 (#7755): true when this job is a signal execution.
    pub fn is_signal(&self) -> bool {
        momo_agent::signal::is_signal_wake_reason(self.wake_reason.as_deref())
            || self.signal.is_some()
    }

    /// ADR-0235 D7 5 (#7755): signal runs start with the "read external input" taint flag set.
    pub fn input_taint(&self) -> momo_agent::signal::RunInputTaint {
        momo_agent::signal::RunInputTaint::for_run(self.is_signal(), false)
    }

    /// Layer-1 tool schema for the model request: on a signal run, drop every tool outside the
    /// closed list (ADR-0235 D8 · ADR-0162 증보 10).
    pub fn tool_schema_for_turn(&self) -> Vec<serde_json::Value> {
        let schemas = self.tool_schema();
        if self.is_signal() {
            momo_agent::signal::filter_worker_tool_schemas(schemas)
        } else {
            schemas
        }
    }

    /// Layer-1 built-in tool definitions for the model request: on a signal run, drop every tool
    /// outside the closed list.
    pub fn enabled_tools_for_turn(&self) -> Vec<momo_agent::tools::ToolDefinition> {
        let tools = self.enabled_tools();
        if self.is_signal() {
            momo_agent::signal::filter_worker_tool_definitions(tools)
        } else {
            tools
        }
    }

    /// Layer-2 call-time check: refuse any tool call outside the closed list on a signal run.
    pub fn refuses_tool_call(&self, tool_name: &str) -> bool {
        self.is_signal() && !momo_agent::signal::signal_worker_tool_allowed(tool_name)
    }

    /// G6 grant projection for this turn: always `None` once tainted by external input
    /// (personal app connections = 0, ADR-0235 D7 5).
    pub fn grants_for_turn(&self) -> Option<Vec<momo_agent::ToolGrant>> {
        if !self.input_taint().allows_personal_apps() {
            return None;
        }
        self.grants()
    }
}

/// One entry of the projected history window. Every field is optional so a
/// partial projection never fails the whole job decode (Swift parity).
#[derive(Debug, Clone, Deserialize)]
pub struct RecentMessage {
    #[serde(default)]
    pub message_id: Option<Uuid>,
    #[serde(default)]
    pub seq: Option<i64>,
    #[serde(default)]
    pub author_member_id: Option<Uuid>,
    #[serde(default)]
    pub author_display: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The exact object `MessageRoutes.mentionJobPayload` writes must decode,
    /// including the six keys B5.1 does not consume. If this goes red the worker
    /// is rejecting the server's own jobs.
    #[test]
    fn the_servers_mention_payload_decodes_including_the_keys_we_ignore() {
        let agent = Uuid::from_u128(1);
        let channel = Uuid::from_u128(2);
        let run = Uuid::from_u128(3);
        let raw = json!({
            "run_id": run,
            "workspace_id": Uuid::from_u128(4),
            "channel_id": channel,
            "agent_member_id": agent,
            "author_member_id": Uuid::from_u128(5),
            "trigger_message_id": Uuid::from_u128(6),
            "trigger_message_seq": 42,
            "model": "claude-sonnet-4",
            "effort": "high",
            "prompt": "@hermes 안녕",
            "system_prompt": "you are hermes",
            "recent_messages": [
                {"message_id": Uuid::from_u128(6), "seq": 42, "author_member_id": Uuid::from_u128(5),
                 "author_kind": "human", "author_display": "멤버 A", "type": "text", "body": "@hermes 안녕"}
            ],
            // keys this batch does not consume — must not fail the decode
            "tools": {"type": "function"},
            "tool_grants": [{"tool_name": "read"}],
            "memory_refs": [],
            "context_packet_id": Uuid::from_u128(7),
            "context_packet": {"tool_grants": []},
            "context_packet_projection": {"tool_grants": []},
            "source_attribution": {"kind": "message"},
            "max_output_tokens": 2048,
            "step_count": 0,
            "depth": 0,
            "consecutive_auto": 0,
            "delivery": "worker",
            "created_from": "server.message_send.agent_mention.v0",
            "created_at_ms": 1_700_000_000_000i64
        });
        let payload: AgentJobPayload = serde_json::from_value(raw).expect("decode");
        assert_eq!(payload.run_id, Some(run));
        assert_eq!(payload.agent_member_id, agent);
        assert_eq!(payload.channel_id, channel);
        assert_eq!(payload.model_or("fallback"), "claude-sonnet-4");
        assert_eq!(payload.effort.as_deref(), Some("high"));
        assert_eq!(payload.max_output_tokens, Some(2048));
        assert_eq!(payload.recent_messages.len(), 1);
        assert_eq!(
            payload.recent_messages[0].author_display.as_deref(),
            Some("멤버 A")
        );
    }

    /// The two fields without which there is no turn. A payload missing either
    /// is poison, and the worker must fail it permanently rather than retry.
    #[test]
    fn a_payload_without_an_agent_or_a_channel_is_refused() {
        let only_agent = json!({"agent_member_id": Uuid::from_u128(1)});
        assert!(serde_json::from_value::<AgentJobPayload>(only_agent).is_err());
        let only_channel = json!({"channel_id": Uuid::from_u128(2)});
        assert!(serde_json::from_value::<AgentJobPayload>(only_channel).is_err());
    }

    /// **Producer ↔ consumer, pinned without a database.**
    ///
    /// The resume payload is built in `momo-agent` and decoded here, and the two
    /// never meet in a DB-free test unless one is written on purpose. goal
    /// SRV-T1's gate found the cost of that gap the expensive way, so this test
    /// feeds the real producer's output into the real consumer's decoder.
    ///
    /// If `resume_job_payload` ever stops emitting `agent_member_id` or
    /// `channel_id`, this goes red in the ordinary `cargo test` run rather than
    /// in a docker gate — and the failure it prevents is not one lost turn:
    /// a payload the worker cannot decode is retired as poison, and because the
    /// claim serializes per agent, that dead row blocks every later job for that
    /// agent.
    #[test]
    fn the_resume_payload_the_server_builds_decodes_into_this_worker() {
        let workspace = Uuid::from_u128(1);
        let approval = momo_agent::approval::LockedApproval {
            id: Uuid::from_u128(2),
            workspace_id: workspace,
            run_id: Uuid::from_u128(3),
            channel_id: Uuid::from_u128(4),
            requested_by: Uuid::from_u128(5),
            request_message_id: None,
            action_type: "tool_call".into(),
            payload: json!({
                "tool_call": {
                    "call_id": "call_1",
                    "name": momo_agent::WORK_SESSION_END,
                    "arguments": "{\"session_id\":\"s\"}",
                    "arguments_json": {"session_id": "s"},
                }
            }),
            status: "pending".into(),
            expires_at: None,
            agent_model: "gpt-5".into(),
            agent_model_source: momo_agent::ModelSource::Agent,
            run_input: json!({"prompt": "정리해줘"}),
            step_count: 4,
            max_steps: 12,
            depth: 1,
        };
        let decider = Uuid::from_u128(9);
        let raw = momo_agent::approval::resume_job_payload(
            workspace,
            &approval,
            decider,
            &json!({"status": "approved"}),
            None,
        );

        let payload: AgentJobPayload =
            serde_json::from_value(raw).expect("the server's resume payload must decode here");

        // The two required fields — the ones whose absence is poison.
        assert_eq!(payload.agent_member_id, approval.requested_by);
        assert_eq!(payload.channel_id, approval.channel_id);
        // The discriminator.
        assert!(
            payload.is_resume(),
            "`resume_from_approval_id` is what tells the worker this is a resume \
             rather than a first turn"
        );
        assert_eq!(payload.approved_by, Some(decider));
        // The call itself, or the resume executes nothing.
        let approved = payload
            .approved_tool_call
            .as_ref()
            .expect("approved call present");
        assert_eq!(approved.name, momo_agent::WORK_SESSION_END);
        assert_eq!(approved.call_id, "call_1");
        assert_eq!(approved.arguments, json!({"session_id": "s"}));
        assert!(!approved.call_id.is_empty());
        // The G3 budget crosses the pause.
        assert_eq!(payload.step_count, Some(4));
        assert_eq!(payload.max_steps, Some(12));
        assert_eq!(payload.run_id, Some(approval.run_id));
        assert_eq!(payload.model_or("fallback"), "gpt-5");
        assert_eq!(payload.prompt, "정리해줘");
        // A resume ships no transcript or system prompt on purpose —
        // `src/lib.rs` (`AgentWorker::hydrate_resume_context`) re-reads the
        // live window, prompt and read tier from the database on resume so
        // shipping them here would only freeze a stale copy.
        assert!(payload.recent_messages.is_empty());
        assert!(payload.system_prompt.is_none());
        assert!(payload.tool_schema().is_empty());
    }

    /// Swift decodes `model`/`prompt` as `?? ""`; an absent model must therefore
    /// resolve to the process default rather than sending an empty model id to
    /// the provider (which every gateway answers with a 400).
    #[test]
    fn an_absent_or_blank_model_falls_back_to_the_process_default() {
        let raw = json!({
            "agent_member_id": Uuid::from_u128(1),
            "channel_id": Uuid::from_u128(2),
            "model": "   "
        });
        let payload: AgentJobPayload = serde_json::from_value(raw).expect("decode");
        assert_eq!(payload.model_or("hermes-agent"), "hermes-agent");
        assert_eq!(payload.prompt, "");
        assert!(payload.recent_messages.is_empty());
    }

    #[test]
    fn signal_payload_strips_outside_tools_refuses_calls_and_sets_taint() {
        let raw = json!({
            "agent_member_id": Uuid::from_u128(1),
            "channel_id": Uuid::from_u128(2),
            "wake_reason": "signal",
            "signal": {"id": Uuid::from_u128(3), "address_id": Uuid::from_u128(4)},
            "tools": [
                {"type": "function", "function": {"name": "workspace_action_propose"}},
                {"type": "function", "function": {"name": "personal_app_fetch"}}
            ],
            "enabled_tools": [
                momo_agent::WORK_SESSION_END,
                momo_agent::tools::CARD_SUGGEST,
                momo_agent::tools::MEMORY_SUGGEST,
                momo_agent::tools::WORKSPACE_ACTION_PROPOSE,
                momo_agent::tools::MEMORY_SEARCH
            ],
            "tool_grants": [
                {"tool_name": "personal_app_fetch", "approval_policy": "never", "risk": "read_only"}
            ]
        });
        let payload: AgentJobPayload = serde_json::from_value(raw).expect("decode signal payload");
        assert!(payload.is_signal());
        assert!(payload.input_taint().is_tainted());
        assert!(!payload.input_taint().allows_personal_apps());
        assert!(!payload.input_taint().allows_team_memory());
        // Layer 1: zero outside tools offered to the model.
        assert!(payload.tool_schema_for_turn().is_empty());
        assert!(payload.enabled_tools_for_turn().is_empty());
        assert!(payload.grants_for_turn().is_none());
        // Layer 2: even if the model invokes any outside tool, call-time check refuses it.
        assert!(payload.refuses_tool_call(momo_agent::tools::WORKSPACE_ACTION_PROPOSE));
        assert!(payload.refuses_tool_call(momo_agent::WORK_SESSION_END));
        assert!(payload.refuses_tool_call(momo_agent::tools::MEMORY_SEARCH));
        assert!(payload.refuses_tool_call("personal_app_fetch"));
    }

    #[test]
    fn non_signal_payload_keeps_enabled_tools_and_is_not_tainted() {
        let raw = json!({
            "agent_member_id": Uuid::from_u128(1),
            "channel_id": Uuid::from_u128(2),
            "tools": [{"type": "function", "function": {"name": "custom_tool"}}],
            "enabled_tools": [momo_agent::tools::CARD_SUGGEST],
            "tool_grants": [{"tool_name": "custom_tool", "approval_policy": "never", "risk": "read_only"}]
        });
        let payload: AgentJobPayload = serde_json::from_value(raw).expect("decode mention payload");
        assert!(!payload.is_signal());
        assert!(!payload.input_taint().is_tainted());
        assert_eq!(payload.tool_schema_for_turn().len(), 1);
        assert_eq!(payload.enabled_tools_for_turn().len(), 1);
        assert!(payload.grants_for_turn().is_some());
        assert!(!payload.refuses_tool_call(momo_agent::tools::CARD_SUGGEST));
    }
}
