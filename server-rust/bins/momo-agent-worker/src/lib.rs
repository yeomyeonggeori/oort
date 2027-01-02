//! `momo-agent-worker` — `agent_job` → LLM → the agent's reply (ADR-0145 B안,
//! batch B5.1).
//!
//! Semantic parity with Swift `workers/AgentWorker/.../WorkerService.swift`.
//! One turn is:
//!
//! 1. **claim** — [`momo_outbox::claim_agent_job_batch`] takes pending
//!    `kind='agent_job'` rows whose `method` is in
//!    [`momo_outbox::WORKER_JOB_METHODS`] — `publish` (a first-turn job)
//!    and `resume_approval` (the job an approved approval enqueues) —
//!    `FOR UPDATE SKIP LOCKED`, at most one per `partition_key`
//!    (= `agent_member_id`), and flips them to `processing` in the same
//!    statement. A mention emits `publish` for this worker or `gateway` for a
//!    gateway turn; `gateway` rows are never in this list (they belong to the
//!    gateway claim). Loss-free (it depends only on commit
//!    visibility); a high-water-mark cursor is forbidden (L4 §3.5).
//! 2. **resolve the provider** — the operator's `provider_link` row when it is
//!    present, decryptable and usable, else the env transport (ADR-0004 증보 1
//!    P-1b, Swift `ProviderLinkResolution`). The bearer exists in memory only
//!    between the decrypt and the request.
//! 3. **call** — one POST to the wire the resolved credential names: the
//!    OpenAI-compatible `/chat/completions` for a bearer link (and for the env
//!    fallback), the OpenAI `/responses` wire for an ADR-0147 subscription OAuth
//!    link (see [`provider::ProviderWire`], [`responses`]).
//! 4. **write the answer through the message spine** —
//!    [`momo_messaging::send_message_in_tx`], authored by the agent's own
//!    `member.id`. There is no agent branch in that path: an agent is a member
//!    (invariant #5), so its reply gets a `channel_seq` bump, a `message.seq`,
//!    and a broadcast outbox row exactly like a human's. The reply reaches
//!    clients through relay → Centrifugo; **this binary publishes nothing**
//!    (invariant #2).
//! 5. **transition + bill** — [`momo_agent::finish_run_in_tx`] and
//!    [`momo_agent::record_attempt_usage_in_tx`], in the **same transaction** as
//!    the message, so a run can never be `succeeded` without the answer that
//!    justifies it. Every attempt that reached a model has a ledger row of its own;
//!    one whose result was not kept writes it in a transaction of its own (`spend`).
//! 6. **end the job** — `done`; a retryable provider failure → `pending` with
//!    exponential backoff; exhaustion or a non-retryable failure → `failed`, with a
//!    user-visible message in the channel (Swift `degradedProviderMessage`). This is
//!    the **last statement of the transaction that writes the result** (ADR-0245 CQ2,
//!    `job_tx`): a worker that dies wrote both or neither, and one that has lost the
//!    job to another worker writes neither.
//!
//! Wakeups are `LISTEN outbox` (the schema's `outbox_notify_trg` fires
//! `pg_notify('outbox', kind)` AFTER INSERT) with a poll ticker as the fallback,
//! so a missed NOTIFY costs latency, never delivery.
//!
//! One turn runs at a time, whatever agent it is of. With `WORKER_TURN_SEATS` above
//! one, that many run side by side (ADR-0245 CQ1, `seats`).
//!
//! ## Scope guards this crate keeps
//!
//! * **No SQL of its own.** The claim/settle statements are `momo-outbox`'s, the
//!   message is `momo-messaging`'s, the run and the ledger are `momo-agent`'s,
//!   the `provider_link` read is `momo-settings`'. Invariant #3 and invariant #6
//!   both stay single-chokepoint.
//! * **Outbound HTTP to the LLM provider, plus one read from the api.** The provider
//!   call is this binary's whole purpose (the Swift AgentWorker does the same). Since
//!   #4934 the one other call is `GET /v1/self-media/{ws}/{token}` on the api's private
//!   address (`OORT_API_INTERNAL_ORIGIN`), with a single-use token this worker minted
//!   itself, to read the picture a person asked to have as their profile image when the
//!   archive is a volume only the api mounts (ADR-0151 증보 3, [`self_media`]). It never
//!   publishes to Centrifugo.
//! * **No credential in a log, a row, or a message.** See [`redact_secrets`].
//!
//! ## B7.2 — the turn can now delegate
//!
//! Step 4 grew a fifth statement in the same transaction: if the answer the
//! agent just wrote **mentions another agent**, [`a2a`] creates that agent's run
//! with `parent_run_id` = this run and `depth` = this run's + 1, and enqueues
//! its job. That is the piece B5.2 could not have — the HTTP send path has no
//! source run, so it refuses an agent-authored mention outright
//! (`a2a_source_run_unavailable`) rather than create a depth-0 child the hop cap
//! could not bound.
//!
//! Everything that makes it safe is in [`momo_agent::a2a`] and is evaluated
//! *before* the child exists: the §3.3 gates G1/G2/G3, the §3.4 `a2a_depth` hop
//! cap, and a per-root-trigger spend ceiling summed over the whole delegation
//! tree. A refusal is a system line in the channel plus an audit row — never a
//! failed turn, because the answer is already written and the person who asked
//! for it is not the one who misconfigured a third agent.
//!
//! ## Deliberately not in B5.1/B7.2
//!
//! Streaming/`agent.partial`, tool calls and the approval gate, G4's SimHash
//! semantic-loop detector (a stub in Swift too), the §8.5 budget reserve/trip,
//! the memory plane, and ACP/coding agents. Each is named in the PR body's
//! deviation list with what it costs.

pub mod a2a;
pub mod agent_picture;
pub mod anthropic;
/// The notifier's own approval expiry sweep, compiled into this process too (#8197): one source, so an
/// approval settles the same way whoever gets to it. See [`AgentWorker::expire_overdue_approvals_once`].
#[path = "../../momo-notifier/src/approval_sweep.rs"]
pub mod approval_sweep;
pub mod attachment_image;
mod attachment_lockdown;
pub mod attachment_text;
pub mod completion_report;
pub mod config;
pub mod consolidate;
pub mod context;
mod context_refresh;
pub mod egress;
pub mod embed;
pub mod extract;
/// What stands on a job whose turn is over but for its end, and the claim that writes it (ADR-0245 CQ2-8).
mod finish_only;
// ADR-0205 증보 2026-12-10 §2-3 (#6853): the single GitHub gate. Not wired into the turn loop yet.
/// #6773 — the sleeping default identity's 「정해진 말」 (welcome and call paths).
mod cometto;
pub mod github_gate;
/// ADR-0245 CQ6-7 (#8097) — how many turns are with our own Hermes at once.
mod hermes_door;
/// #4820 C2b 2부 — the hosted expression door: a photo turn of the co-hosted Hermes is answered without streaming and its one answer becomes a card.
mod hosted_door;
/// ADR-0245 CQ2 (#8097) — a transaction that writes a turn's result ends the turn's job.
mod job_tx;
/// #7443 (아17) · #7790 (로5) — live-reply key failover, preview/pre-send entitlement parity,
/// candidate policy, and ledger reservation/settlement.
mod live_key_failover;
pub use live_key_failover::{LiveEntitlementPreviewRequest, PreSendGuardVerdict};
mod key_expiry;
mod key_list;
mod key_relay;
mod map_look;
pub mod oauth;
pub mod partial;
pub mod payload;
mod personal;
mod photo_keys;
pub mod private_tools;
mod probe_keys;
pub mod provider;
pub mod read_floor;
pub mod responses;
/// ADR-0245 CQ1 · CQ4 · CQ5 (#8097) — several turns side by side.
mod seats;
pub use seats::tell_panics_by_their_place;
/// #4820 C2a — the photo address the co-hosted Hermes' picture tool reads: the worker's half (mint + the one line).
/// #4934 — and the worker's own read of a requester's attachment through the api's private address.
pub mod self_media;
pub mod serving;
/// ADR-0245 CQ2-9 (#8097) — what an attempt has spent, until a ledger row says it.
mod spend;
pub mod sse;
pub mod stream;
pub mod summary;
mod team_ai;
mod team_ai_files;
mod thinking;
pub mod tool_exec;
pub mod topics;
pub mod vault_seal_door;

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use a2a::{route_a2a_mentions_with_shared_runner_in_tx, A2aSend};
use momo_agent::approval::{
    approval_payload, approval_request_body, approval_request_props, attach_request_message_in_tx,
    create_pending_approval_in_tx, default_expires_at, login_handoff_session_id,
    login_handoff_session_id_dropped_detail, HandoffSessionId, NewApproval,
    AUDIT_LOGIN_HANDOFF_SESSION_ID_DROPPED, AUDIT_SCHEMA_LOGIN_HANDOFF_SESSION_ID_DROPPED,
};
use momo_agent::dm_listen::WhyNot;
use momo_agent::tools::{
    ApprovalReason, ToolCall, ACTION_TYPE_TOOL_CALL, PRIVATE_TOOL_CALL_CAP_NOTICE,
    PRIVATE_TOOL_CHARS_CAP_NOTICE, PRIVATE_TOOL_MAX_CALLS, PRIVATE_TOOL_RESULT_TOTAL_MAX_CHARS,
    PRIVATE_TOOL_TURN_FALLBACK_REPLY, TOOL_AUDIT_SCHEMA, WORK_SESSION_SPAWN,
};
use momo_agent::{
    agent_display_name_in_tx, hosted_skip_notice_body, hosted_skip_notice_key,
    hosted_skip_notice_props, lock_and_find_recent_server_notice_in_tx, notice_thread_key,
    HostedSkipReason, RecentNotice, HOSTED_SKIP_NOTICE_AUDIT_SCHEMA, HOSTED_SKIP_NOTICE_KIND,
    HOSTED_SKIP_NOTICE_POSTED_ACTION, HOSTED_SKIP_NOTICE_SOURCE,
    HOSTED_SKIP_NOTICE_THROTTLED_ACTION, HOSTED_SKIP_NOTICE_THROTTLE_SECONDS,
};
use momo_agent::{
    approval_reason, chain_origin_in_tx, consume_run_step_in_tx, create_agent_run_in_tx,
    finish_run_in_tx, load_agent_resume_context_in_tx, lock_gateway_run_in_tx,
    mark_run_started_in_tx, park_run_for_approval_in_tx, welcome_run_input, FirstPerson,
    GatewayRunSnapshot, NewAgentRun, RunStatus, RunTrigger, WelcomeKind, AUDIT_APPROVAL_REQUESTED,
    PROVIDER_REQUIRED_BODY, WELCOME_AUDIT_PROVIDER_REQUIRED, WELCOME_AUDIT_SCHEMA,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::postgres::PgListener;
use momo_db::sqlx::Row as _;
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_messaging::{
    agent_context_window_for_chain_in_tx, patch_message_props_in_tx, send_message_in_tx,
    send_run_line_in_tx, send_thread_notice_in_tx, DmWriter, EditedFrameRefs, MessageType,
    NewMessage, RoomShut, StreamCloseOutcome, StreamEdit, STREAM_PROPS_KEY,
};
use momo_outbox::{
    backoff_seconds, begin_claimed_job_in_tx, claim_agent_job_batch, close_claimed_job_in_tx,
    name_run_of_claimed_job_in_tx, settle_claimed_job, ClaimedAgentJob, JobEnd, NOTIFY_CHANNEL,
};
use momo_settings::{
    answering_row, check_absent_master_key, decrypt_chain_entry, decrypt_chain_entry_for_vault,
    decrypt_link, decrypt_link_for_vault, is_unsafe_secret, read_agent_pin, read_chain,
    read_default_ai, read_link, redacted_endpoint_label, reseal_link_credential,
    reseal_link_envelope, resolve_link, seal_bearer, seal_v2, CryptoError, DefaultAiRole,
    LinkCredential, ModelCredentialPurpose, ModelCredentialScope, ModelOpenError,
    ModelVaultBinding, ModelVaultConfig, OpenAiOAuthCredential, PinKind, PinModelRoute,
    PinReadError, ProviderSource, ResealProviderLinkEnvelope, StoredAgentPin, StoredProviderLink,
    VaultError, MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2, MODEL_ENVELOPE_VERSION_V2,
};
use momo_workspace_actions::messenger_map_tools as map_tools;
use momo_workspace_actions::model_name::model_to_send;
use momo_workspace_actions::team_ai_hermes::HermesDeclarations;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use uuid::Uuid;

pub use config::WorkerConfig;
use context::{assemble, now_context_block};
use finish_only::End;
use job_tx::{
    give_back_in_tx, with_job_tx, with_result_tx, AfterFailure, JobTxError, Left, Marked, TurnEnd,
};
use oauth::{relogin_message, HttpTokenRefresher, RefreshError, TokenRefresher, EXPIRY_SKEW_MS};
use payload::{AgentJobPayload, RecentMessage};
use provider::{
    http_provider, ChatMessage, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint,
    ProviderError, ProviderToolCall, ProviderWire,
};
use spend::{turn_report, SpendBook, Spent};
pub use team_ai::gate_request;
use thinking::output_ceiling;
use tool_exec::{CallOf, ToolContext};

/// What the producer transaction decided about one tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ToolDisposition {
    /// An approval exists and the run is parked on it.
    Parked { approval_id: Uuid },
    /// G6 exempted the call, or ADR-0114 D5's `work_auto_approve` pre-authorised
    /// it; run it now.
    ///
    /// `authorized_by` is the human whose standing permission opened the gate,
    /// and `host_id` the host their default resolved to — both `None` for a G6
    /// read-only exemption, where no human was involved at all and the agent's
    /// own membership is the only authority that exists.
    RunNow {
        authorized_by: Option<Uuid>,
        host_id: Option<Uuid>,
    },
    /// G3's budget is spent. The loop stops here.
    StepExhausted,
    /// Refused before any approval existed — nothing to ask anyone, nothing to
    /// run. The model is answered with `result` (ADR-0188 R0.1 A′: a spawn that
    /// names a member-scoped host — `AgentWorker::refused_spawn_target`).
    Refused {
        result: momo_agent::tools::ToolResult,
    },
    /// The conversation takes nothing new (ADR-0241 D6, #8175). No call is put up, no card is raised, and the run and
    /// the job are over with this transaction.
    Silenced,
}

/// ADR-0181 welcome job pre-flight: create the opener run, or post the static
/// provider-required message without consuming the opener marker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WelcomePrep {
    Ready,
    StaticPosted,
    Failed,
    Requeued,
    /// Somebody else holds the job by now.
    Lost,
}

/// What a `work.session.spawn` approval needs to know before it is raised.
#[derive(Debug, Clone)]
struct SpawnExecution {
    /// The `execution` object the approval payload and card carry.
    execution: serde_json::Value,
    /// The human the agent acts for — the session's owner, and the member the
    /// candidate list was judged for.
    owner_member_id: Uuid,
    default_host_id: Option<Uuid>,
    /// ADR-0114 D5 opened the gate; no card is raised.
    auto_approved: bool,
}

/// Carry a `T3Error` across into the worker's `DbError` channel.
///
/// Only the `Db` arm is a database failure; the rest are domain refusals that
/// cannot arise on these reads (they are pure `SELECT`s). Mapping them to a
/// protocol error keeps the transaction rolling back rather than committing a
/// half-raised approval.
fn t3_as_db(error: momo_t3::T3Error) -> DbError {
    match error {
        momo_t3::T3Error::Db(inner) => inner,
        other => DbError::Sqlx(momo_db::sqlx::Error::Protocol(other.to_string())),
    }
}

#[derive(Debug, thiserror::Error)]
pub enum WorkerError {
    #[error("database error: {0}")]
    Db(#[from] DbError),
    #[error("outbox claim failed: {0}")]
    Claim(#[from] momo_db::sqlx::Error),
    #[error("provider client build failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("failed to bind internal model vault seal listener: {0}")]
    SealDoorBind(String),
}

/// What one drain iteration did — the unit the conformance tests assert on.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DrainStats {
    pub claimed: usize,
    /// Turns that committed an agent reply + a succeeded run + a ledger row.
    pub answered: usize,
    /// Jobs handed back to `pending` with a backoff (retryable provider failure).
    pub requeued: usize,
    /// Jobs settled `failed` — poison payload, exhausted retries, or a
    /// non-retryable provider answer.
    pub failed: usize,
    /// Jobs settled `done` without an answer: no run, a cancelled run, or an
    /// agent that is no longer eligible in the channel.
    pub skipped: usize,
    /// B7.2: child runs this drain created because an answer mentioned another
    /// agent. Counted separately from `answered` because one turn can delegate
    /// to several agents, or to none.
    pub delegated: usize,
    /// B7.2: delegations a cap refused — the number that must stop growing when
    /// a loop is running.
    pub a2a_blocked: usize,
}

/// The message a user sees when the provider could not answer.
///
/// Swift `WorkerService.degradedProviderMessage` (:2748-2752) was ported
/// verbatim in B5.1, and the QA sweep found what it actually reads like inside
/// a channel: an English sentence naming an internal codename ("Hermes"), an
/// operator instruction handed to someone who does not run the server, and the
/// provider's raw error pasted onto the end. On a 401 that tail was
/// `provider answered with HTTP 401 {"error":{"message":...}}`: raw JSON, in a
/// chat, addressed to nobody who could act on it.
///
/// The sentence is now one Korean line. The provider's own words are not
/// deleted, they are MOVED: the redacted reason goes to `agent_run.error.reason`
/// (the run record) and to `outbox.last_error`, which is where support reads it.
/// Keeping it out of the channel is the whole of goal B8 H2.
///
/// A turn that fails silently is still worse than one that says so, so this is
/// written on the timeline exactly where the answer would have been.
pub const fn degraded_provider_message() -> &'static str {
    "지금은 답변을 만들지 못했어요. 잠시 뒤에 다시 멘션해 주세요."
}

/// What stands in an **ordinary** turn's answer where a `data:image/…` address was cut out (#4908).
///
/// The co-hosted Hermes turns a `MEDIA:` line into that address — MiB of base64 — in any non-streamed
/// answer, not only a hosted-door turn's, and a message cannot show it. The worker cuts it (the door's own
/// rule, [`momo_workspace_actions::hosted_expression::replace_pictures`]) and says so in one short
/// sentence in the place: one sentence for each address, nothing else about the answer changes. (Turning
/// the picture into an attachment instead is a follow-up: it needs a path of its own for the worker to
/// write to the api's storage.) Korean, in the voice of the sentences above and of the door's.
pub const PICTURE_REMOVED_SENTENCE: &str = "그림은 이 메시지에 실을 수 없어서 뺐어요.";

/// Strip anything credential-shaped out of a string that is about to be
/// persisted (`outbox.last_error`), shown to a user (the degraded message), or
/// logged.
///
/// Three shapes are removed, because each can genuinely appear in a provider
/// error string:
///
/// * **the resolved bearer itself** — `reqwest`'s `Display` does not print
///   headers, but a gateway is free to echo the token in its own error body,
///   which then rides `ProviderError::ErrorEnvelope` straight into a channel;
/// * **URL userinfo** (`scheme://user:pass@host`) — `reqwest`'s transport errors
///   *do* print the request URL, and an operator may have pasted credentials
///   into `provider_link.base_url`.
///
/// * **a self-media address** (`…/v1/self-media/{workspace}/{token}`, #4820 C2a) — the photo address
///   the turn handed the co-hosted Hermes. A picture tool's error body may echo the URL it failed to
///   fetch, and that string is about to become `outbox.last_error`, `agent_run.error.reason` or a log
///   line. The token part becomes `<redacted>` ([`momo_messaging::redact_self_media_urls`]).
///
/// This is the last line of defence, not the only one: nothing upstream ever
/// puts the bearer in a payload, a row, or a log field (ADR-0004 Rules #2/#5).
pub fn redact_secrets(text: &str, bearer: &str) -> String {
    let mut out = text.to_string();
    let bearer = bearer.trim();
    if bearer.len() >= 4 {
        out = out.replace(bearer, "<redacted>");
    }
    momo_messaging::redact_self_media_urls(&redact_url_userinfo(&out))
}

/// Rewrite every `scheme://user:pass@host` to `scheme://<redacted>@host`.
fn redact_url_userinfo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(scheme_at) = rest.find("://") {
        let after_scheme = scheme_at + 3;
        // Userinfo ends at the first '@' before the authority terminator.
        let authority_end = rest[after_scheme..]
            .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
            .map(|offset| after_scheme + offset)
            .unwrap_or(rest.len());
        match rest[after_scheme..authority_end].find('@') {
            Some(offset) => {
                out.push_str(&rest[..after_scheme]);
                out.push_str("<redacted>@");
                rest = &rest[after_scheme + offset + 1..];
            }
            None => {
                out.push_str(&rest[..authority_end]);
                rest = &rest[authority_end..];
                // Nothing more to redact in this authority; keep scanning after it.
                if rest.is_empty() {
                    break;
                }
                let step = rest.chars().next().map(char::len_utf8).unwrap_or(1);
                out.push_str(&rest[..step]);
                rest = &rest[step..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// How long past its deadline an approval waits for a notifier before this process closes it (#8197).
const APPROVAL_EXPIRY_GRACE_SECONDS: i64 = 60;
/// Short-TTL poll interval before checking `provider_link.updated_at` again.
const PROVIDER_LINK_CACHE_TTL: Duration = Duration::from_millis(2_000);

/// Maximum lifetime of a cached open/closed `provider_link` decision before the
/// worker must re-read and re-evaluate (decrypt / check) the stored row even
/// when `updated_at_ms` has not changed (ADR-0228 D4 / #6552).
///
/// This single constant bounds both:
/// - how long an unchanged `updated_at_ms` row may skip re-evaluation via
///   `touch_cache()`, and
/// - how long a warm decision may be retained across a transient DB outage
///   before failing closed.
pub const PROVIDER_LINK_DECISION_MAX_AGE: Duration = Duration::from_secs(30);

/// Short-TTL cache in front of the per-job `provider_link` read + decrypt
/// (Swift `ProviderLinkCache`).
///
/// Reading and — especially — AES-GCM-decrypting the singleton on *every* job
/// would put a SHA-256 + AEAD open on the hot path. So: serve a cached answer
/// for the TTL; after it, issue one cheap `SELECT` and skip the decrypt while
/// `updated_at` is unchanged and the decision is still within
/// [`PROVIDER_LINK_DECISION_MAX_AGE`]. An operator's GUI change is picked up on
/// the first job after the TTL window, never on a restart. A DB error on a cold
/// read (or once the decision lifetime expires) fails closed rather than
/// falling back to the env key; a transient DB error while a warm decision is
/// still alive retains that last-known decision without extending its max age.
struct ProviderLinkCache {
    entry: Arc<Mutex<Option<CachedLink>>>,
    ttl: Duration,
    max_decision_age: Duration,
}

impl ProviderLinkCache {
    fn new(ttl: Duration, max_decision_age: Duration) -> Self {
        ProviderLinkCache {
            entry: Arc::new(Mutex::new(None)),
            ttl,
            max_decision_age,
        }
    }

    fn invalidator(&self) -> Arc<dyn Fn() + Send + Sync> {
        let entry = Arc::clone(&self.entry);
        Arc::new(move || {
            *entry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        })
    }

    /// The cached link, held. A turn that panicked while it held it costs that turn alone (ADR-0245 CQ6-4):
    /// every writer puts a whole value here, so what is inside is never half of one.
    fn entry(&self) -> std::sync::MutexGuard<'_, Option<CachedLink>> {
        self.entry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn is_decision_alive(&self, cached: &CachedLink, now: Instant) -> bool {
        now.saturating_duration_since(cached.decided_at) < self.max_decision_age
    }

    fn is_fresh_hit(&self, cached: &CachedLink, now: Instant) -> bool {
        now.saturating_duration_since(cached.fetched_at) < self.ttl
            && self.is_decision_alive(cached, now)
    }

    fn can_reuse_unchanged_decision(
        &self,
        cached: &CachedLink,
        updated_at_ms: i64,
        now: Instant,
    ) -> bool {
        cached.updated_at_ms == Some(updated_at_ms) && self.is_decision_alive(cached, now)
    }
}

/// `ProviderEndpoint::source` when a stored non-unmigrated / v2 / unknown-format
/// model envelope could not be opened, or when a cold/expired `provider_link` DB
/// read failed. Causes `provider_is_configured` to return `false` so the worker
/// closes the turn with 0 env fallback (ADR-0228 D4 / #6456 / #6552).
pub const VAULT_CLOSED_SOURCE: &str = "vault_closed";

struct CachedLink {
    /// `None` ⇒ absent / legacy-unusable ⇒ use env (ONLY when `vault_closed` is false).
    resolved: Option<ResolvedLink>,
    /// True when the stored `provider_link` failed with `ModelOpenError::VaultClosed`:
    /// MUST NEVER fall back to env while cached.
    vault_closed: bool,
    updated_at_ms: Option<i64>,
    /// Last time this cache entry was confirmed against Postgres (or throttled
    /// during a warm DB outage).
    fetched_at: Instant,
    /// Last time the open/closed decision itself was freshly evaluated from the
    /// stored row. Never refreshed by `touch_cache()` or DB-error throttling.
    decided_at: Instant,
}

#[derive(Clone)]
struct LinkVaultMeta {
    credential_id: Uuid,
    base_url: String,
    provider_format: Option<String>,
    envelope_format: i16,
    body_generation: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LinkResealPlan {
    LegacyV1,
    EnvelopeV2 {
        credential_id: Uuid,
        provider_format: String,
        base_url: String,
        installation_id: String,
        next_body_generation: u32,
    },
}

/// Decide the refresh write-back envelope format strictly from the stored row's
/// current format (ADR-0228 D4 / #6456).
///
/// Legacy format-1 rows stay on format 1 regardless of `new_envelope_write_enabled`
/// so background refresh never becomes the first new write. Already-v2 rows
/// require exact row-bound metadata and an installation id and close loudly
/// otherwise rather than fabricating defaults or silently dropping rotated tokens.
fn plan_link_reseal(
    meta: Option<&LinkVaultMeta>,
    vault_cfg: &ModelVaultConfig,
) -> Result<LinkResealPlan, VaultError> {
    let Some(meta) = meta else {
        return Err(VaultError::MalformedEnvelope);
    };
    if meta.envelope_format == MODEL_ENVELOPE_FORMAT_LEGACY {
        return Ok(LinkResealPlan::LegacyV1);
    }
    if meta.envelope_format != MODEL_ENVELOPE_FORMAT_V2 {
        return Err(VaultError::UnknownFormat(meta.envelope_format));
    }
    let installation_id = vault_cfg
        .installation_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(VaultError::InvalidBinding("installation_id"))?
        .to_string();
    let provider_format = meta
        .provider_format
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(VaultError::InvalidBinding("provider"))?
        .to_string();
    if meta.base_url.trim().is_empty() {
        return Err(VaultError::InvalidBinding("allowed_destination"));
    }
    let next_body_generation = meta.body_generation.unwrap_or(0).saturating_add(1).max(1);
    Ok(LinkResealPlan::EnvelopeV2 {
        credential_id: meta.credential_id,
        provider_format,
        base_url: meta.base_url.clone(),
        installation_id,
        next_body_generation,
    })
}

/// The operator's link as this process resolved it: where to call, and what the
/// vault actually holds.
#[derive(Clone)]
struct ResolvedLink {
    endpoint: ProviderEndpoint,
    credential: LinkCredential,
    vault_meta: LinkVaultMeta,
}

/// Everything one turn needs to authenticate itself — and, for an ADR-0147 OAuth
/// link, to re-authenticate itself mid-turn.
///
/// The env fallback produces one of these too (a [`LinkCredential::Bearer`] with
/// no `link_updated_at_ms`), so the turn loop has exactly one shape to handle and
/// the OAuth path is not a second code path bolted alongside it.
/// Outcome of resolving a workspace-scoped team key for one usage purpose (#7794 발1).
pub enum WorkspaceTeamTransport {
    /// Workspace has zero rows in `workspace_provider_link`; fall back to installation key.
    NoWorkspaceKeys,
    /// Active, enabled, purpose-allowed workspace team key opened strictly as v2.
    Selected(ResolvedTransport),
    /// Workspace has workspace team keys, so installation fallback is forbidden (issuance off,
    /// purpose disabled, revoked, model disallowed, or missing direct-URL pricing).
    Blocked(&'static str),
    /// Transient database read failure.
    ReadFailed(&'static str),
}

pub struct ResolvedTransport {
    pub endpoint: ProviderEndpoint,
    credential: LinkCredential,
    /// The `provider_link.updated_at` this credential was read at — the guard a
    /// re-seal writes against. `None` when the credential came from env, which
    /// is also what makes "env links are never written back" structural.
    link_updated_at_ms: Option<i64>,
    /// Row metadata for v2 re-seal preservation on refresh write-back (boxed to keep
    /// `ResolvedTransport` compact across `SummaryModel` / `DefaultAiOutcome` enums).
    link_vault_meta: Option<Box<LinkVaultMeta>>,
    /// Database key reference UUID (`provider_link.credential_id`, `provider_link_chain.id`,
    /// or `personal_provider_link.id`); `None` for environment or vault-closed transports.
    pub(crate) key_ref_id: Option<Uuid>,
    /// The team's other keys, while they may take over (#8099). `None` wherever this one is the only one to ask.
    pub(crate) relay: Option<Box<key_relay::Relay>>,
}

/// #6773 — a [`ResolvedTransport`] and whether it is a guess (`provider_link` could not be read
/// and no live decision stood in for it). See [`AgentWorker::resolve_transport`].
struct CheckedTransport {
    transport: ResolvedTransport,
    read_failed: bool,
}

impl From<ResolvedTransport> for CheckedTransport {
    fn from(transport: ResolvedTransport) -> Self {
        Self {
            transport,
            read_failed: false,
        }
    }
}

impl ResolvedTransport {
    fn oauth(&self) -> Option<&OpenAiOAuthCredential> {
        self.credential.as_openai_oauth()
    }

    pub fn is_oauth(&self) -> bool {
        self.oauth().is_some()
    }

    pub(crate) fn with_relay(mut self, relay: key_relay::Relay) -> Self {
        self.relay = Some(Box::new(relay));
        self
    }

    /// `props.model_swap` of an answer given here (ADR-0135 증보 2027-01-02 KR6).
    pub(crate) fn model_swap(&self) -> Option<Value> {
        self.relay.as_ref()?.swap()
    }

    /// Which wire this turn will speak (B5.4b) — the endpoint's, so there is one
    /// answer rather than a second derivation that could disagree with it.
    pub fn wire(&self) -> ProviderWire {
        self.endpoint.wire
    }

    /// Database key reference UUID for the resolved credential, if backed by a stored key row.
    pub fn key_ref_id(&self) -> Option<Uuid> {
        self.key_ref_id
    }

    /// Is the access token missing or (nearly) dead? Always `false` for a legacy
    /// bearer, which has no lifetime to reason about.
    pub fn needs_refresh(&self, now_ms: i64) -> bool {
        self.oauth()
            .is_some_and(|credential| credential.needs_refresh(now_ms, EXPIRY_SKEW_MS))
    }
}

pub struct AgentWorker {
    pool: PgPool,
    drive: Arc<dyn momo_drive::DriveArchive>,
    /// #4934 / #6117 — the client the worker uses for the api's private attachment and runtime-config
    /// doors. Built only when `OORT_API_INTERNAL_ORIGIN` is set; follows no redirect and ignores proxies
    /// (`self_media::attachment_client`).
    attachment_client: Option<reqwest::Client>,
    provider: Arc<dyn ChatProvider>,
    /// The OAuth token endpoint client (ADR-0147 결정 2). A seam, so the
    /// conformance suite can point it at its own server rather than the internet.
    refresher: Arc<dyn TokenRefresher>,
    /// ADR-0245 CQ6-3 (#8097) — one refresh at a time. A rotating grant is good for one refresh, so a turn that
    /// finds the token dead waits here for the turn that found it first, and then looks at the vault again.
    /// Held from that look to the re-seal: whoever drops a turn in between loses the login (CQ4-4).
    oauth_refresh: tokio::sync::Mutex<()>,
    config: WorkerConfig,
    link_cache: ProviderLinkCache,
    /// #3162 — the memory summary loop's process-local state (lease token, per-channel
    /// memo, audit throttle). Nothing durable lives here.
    summary: summary::SummaryState,
    /// #3172 — the consolidation loop's process-local memo (which channels are settled for today's slot).
    consolidate: consolidate::ConsolidateState,
    /// #3173 — the local embedder (query vectors at serving time, the backfill sweep). Off or
    /// without a model it answers `None` everywhere and serving is keyword-only.
    embed: embed::EmbedService,
    /// Woken when this process stores a memory item, so the embedding loop does not wait a poll.
    items_stored: tokio::sync::Notify,
    /// Pre-bound TCP listener for the private internal model vault seal door (#6665).
    seal_listener: Mutex<Option<tokio::net::TcpListener>>,
    /// #6773 — the clock the scripted line's ten-minute window is measured on: `None` in production
    /// (the database clock, the one `message.created_at` is written on); a conformance test injects
    /// its own ([`AgentWorker::with_scripted_clock`]).
    scripted_clock: Option<ScriptedClock>,
    /// #7379 — closed registry of built-in private tools (never mutated by
    /// profile, arguments, or model output).
    private_tools: Arc<private_tools::PrivateToolRegistry>,
    /// ADR-0245 CQ2-9 — what the turns in flight have spent and no ledger row says yet.
    spend: SpendBook,
    /// ADR-0245 CQ6-7 — the turns that are with our own Hermes.
    hermes_door: Arc<hermes_door::HermesDoor>,
}

/// #6773 — a clock, as a seam (see [`AgentWorker::with_scripted_clock`]).
pub type ScriptedClock = Arc<dyn Fn() -> chrono::DateTime<chrono::Utc> + Send + Sync>;

struct PreparedTurn {
    job: ClaimedAgentJob,
    payload: AgentJobPayload,
    run_id: Uuid,
    read_floor_snapshot: read_floor::ReadFloorSnapshot,
    owner_key_turn: bool,
    pinned: bool,
    shared_runner_allowed_models: Option<Vec<String>>,
    is_shared_runner_profile: bool,
    pinned_route: Option<PinModelRoute>,
    cohosted_pin: bool,
    owner_key_holder: Option<Uuid>,
    turn_purpose: momo_settings::KeyUsagePurpose,
    transport: ResolvedTransport,
    quoted_message_id: Option<Uuid>,
    answer_root_id: Option<Uuid>,
    started_address: momo_agent::AgentRunAddress,
    input_taint: momo_agent::signal::RunInputTaint,
    /// A turn of our own Hermes has a place with it until it has asked its last question.
    hermes_place: Option<hermes_door::Place>,
}

#[derive(Clone, Copy)]
struct TurnStatsBase {
    window_message_count: usize,
    dropped_turn_count: usize,
    context_chars: usize,
    digest_count: usize,
    digest_chars: usize,
    item_count: usize,
    item_chars: usize,
}

impl TurnStatsBase {
    fn build(&self, memory_tool_call_count: usize) -> momo_agent::memory::RunContextStats {
        momo_agent::memory::RunContextStats::from_counts(
            self.window_message_count,
            self.dropped_turn_count,
            self.context_chars,
            self.digest_count,
            self.digest_chars,
            self.item_count,
            self.item_chars,
            memory_tool_call_count,
        )
    }
}

struct AssembledTurn {
    job: ClaimedAgentJob,
    payload: AgentJobPayload,
    run_id: Uuid,
    read_floor_snapshot: read_floor::ReadFloorSnapshot,
    owner_key_turn: bool,
    pinned: bool,
    is_shared_runner_profile: bool,
    cohosted_pin: bool,
    owner_key_holder: Option<Uuid>,
    turn_purpose: momo_settings::KeyUsagePurpose,
    transport: ResolvedTransport,
    quoted_message_id: Option<Uuid>,
    answer_root_id: Option<Uuid>,
    started_address: momo_agent::AgentRunAddress,
    door_turn: Option<hosted_door::DoorTurn>,
    private_tools_offered: bool,
    self_media_line: Option<String>,
    stats_base: TurnStatsBase,
    request: provider::ChatRequest,
    refreshed_this_turn: bool,
    hermes_place: Option<hermes_door::Place>,
}

struct CompletedTurn {
    job: ClaimedAgentJob,
    payload: AgentJobPayload,
    run_id: Uuid,
    transport: ResolvedTransport,
    read_floor_snapshot: read_floor::ReadFloorSnapshot,
    door_turn: Option<hosted_door::DoorTurn>,
    self_media_line: Option<String>,
    completion: provider::ChatCompletion,
}

impl AgentWorker {
    /// Build a worker with its own pool. The connection string must be the
    /// BYPASSRLS `momo_worker` role: the worker drains every tenant, which is
    /// exactly why it is a separate credential from the API's `momo_app`.
    pub async fn connect(config: WorkerConfig) -> Result<AgentWorker, WorkerError> {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .max_connections(config.max_connections)
            .connect(&config.database_url)
            .await?;
        // Both wires, routed by the sealed envelope kind (B5.4b). A binary that
        // built only one adapter would answer every OAuth turn with a 404 from
        // the wrong path, which reads as "the model is missing".
        // #2852: the provider call may only reach addresses the egress policy
        // accepts. The env transport's own host is operator configuration and
        // stays reachable (compose's `mock-hermes`, a host gateway).
        let provider = http_provider(config.request_timeout, config.egress.clone())?;
        let refresher = Arc::new(HttpTokenRefresher::new(
            config.request_timeout,
            config.egress.clone(),
        ));
        let value = |key: &str| std::env::var(key).ok().filter(|v| !v.trim().is_empty());
        let drive = momo_drive::build_archive_reader(&momo_drive::DriveBackendConfig {
            mode: value("MOMO_DRIVE_ARCHIVE_BACKEND")
                .or_else(|| value("MOMO_DRIVE_BACKEND"))
                .unwrap_or_default()
                .trim()
                .to_lowercase(),
            sa_key_path: value("MOMO_DRIVE_SA_KEY_PATH"),
            shared_drive_id: value("MOMO_DRIVE_SHARED_DRIVE_ID"),
            local_dir: value("MOMO_DRIVE_LOCAL_DIR"),
            // Read-only use; no upload capability is minted by the worker.
            stub_base_url: String::new(),
            local_base_url: String::new(),
        })
        .await;
        let seal_listener = if config.model_vault_seal.internal_auth_key.is_some() {
            let bind_addr = format!(
                "{}:{}",
                config.model_vault_seal.host, config.model_vault_seal.port
            );
            let listener = tokio::net::TcpListener::bind(&bind_addr)
                .await
                .map_err(|err| WorkerError::SealDoorBind(format!("{bind_addr}: {err}")))?;
            Some(listener)
        } else {
            None
        };
        let worker =
            AgentWorker::with_refresher(pool, provider, refresher, config).with_drive(drive);
        *worker
            .seal_listener
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = seal_listener;
        Ok(worker)
    }

    /// Build from an existing pool + provider (conformance tests), with the real
    /// token endpoint client.
    pub fn new(pool: PgPool, provider: Arc<dyn ChatProvider>, config: WorkerConfig) -> AgentWorker {
        let refresher = Arc::new(HttpTokenRefresher::new(
            config.request_timeout,
            config.egress.clone(),
        ));
        AgentWorker::with_refresher(pool, provider, refresher, config)
    }

    /// Build with both outbound seams supplied — the shape the OAuth conformance
    /// suite uses to point the refresh at its own in-test token endpoint.
    pub fn with_refresher(
        pool: PgPool,
        provider: Arc<dyn ChatProvider>,
        refresher: Arc<dyn TokenRefresher>,
        config: WorkerConfig,
    ) -> AgentWorker {
        let config_memory = config.memory.clone();
        let provider = if config.seats() > 1 {
            Arc::new(seats::NotedProvider(provider))
        } else {
            provider
        };
        let hermes_door = Arc::new(hermes_door::HermesDoor::new(config.hermes_calls_max));
        let private_tools = private_tools::PrivateToolRegistry::builtins(&pool, &config_memory);
        let attachment_client = config
            .api_internal_origin
            .as_ref()
            .and_then(|_| self_media::attachment_client());
        if config.api_internal_origin.is_some() && attachment_client.is_none() {
            // Every api read would fail closed without a trace otherwise (the TLS backend did not start).
            tracing::error!(
                "OORT_API_INTERNAL_ORIGIN is set but the HTTP client for private api reads could not be built; \
                 attachments are unavailable and hosted expressions stay on the old size table"
            );
        }
        AgentWorker {
            pool,
            drive: Arc::new(momo_drive::UnavailableDriveArchive),
            attachment_client,
            provider,
            refresher,
            oauth_refresh: tokio::sync::Mutex::new(()),
            config,
            link_cache: ProviderLinkCache::new(
                PROVIDER_LINK_CACHE_TTL,
                PROVIDER_LINK_DECISION_MAX_AGE,
            ),
            summary: summary::SummaryState::new(),
            consolidate: consolidate::ConsolidateState::new(),
            embed: embed::EmbedService::from_config(&config_memory),
            items_stored: tokio::sync::Notify::new(),
            seal_listener: Mutex::new(None),
            scripted_clock: None,
            private_tools: Arc::new(private_tools),
            spend: SpendBook::default(),
            hermes_door,
        }
    }

    /// #7379 — attach a closed [`private_tools::PrivateToolRegistry`] to this
    /// worker (used by conformance tests to register a probe private tool).
    pub fn with_private_tools(mut self, registry: private_tools::PrivateToolRegistry) -> Self {
        self.private_tools = Arc::new(registry);
        self
    }

    fn memory_serve_timeout_ms(&self) -> u32 {
        u32::try_from(self.config.memory.serve_timeout.as_millis()).unwrap_or(u32::MAX)
    }

    fn private_tool_call_options(
        &self,
        is_cohosted_hermes: bool,
    ) -> private_tools::PrivateToolCallOptions {
        private_tools::PrivateToolCallOptions {
            operator_switches: self.config.memory.operator_switches,
            is_cohosted_hermes,
            memory_serve_timeout_ms: self.memory_serve_timeout_ms(),
        }
    }

    /// Resolve the private tool definitions visible to one run using the single
    /// shared memory-read-tools verdict (#7394).
    ///
    /// Fails closed (returns zero memory-read tools) on any database or timeout
    /// error so a transient failure never widens visibility or breaks the turn.
    pub async fn resolve_private_tools_for_run(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
        enabled_names: &[String],
        is_cohosted_hermes: bool,
    ) -> Vec<momo_agent::tools::ToolDefinition> {
        if is_cohosted_hermes {
            return Vec::new();
        }
        let memory_verdict = if enabled_names
            .iter()
            .any(|name| self.private_tools.is_memory_read_tool(name))
        {
            match momo_agent::evaluate_memory_read_tools_gate(
                &self.pool,
                workspace_id,
                run_id,
                self.config.memory.operator_switches,
                is_cohosted_hermes,
                None,
                self.memory_serve_timeout_ms(),
            )
            .await
            {
                Ok(verdict) => Some(verdict),
                Err(error) => {
                    tracing::warn!(
                        run_id = %run_id,
                        error = %error,
                        "memory read tools gate evaluation failed; failing closed"
                    );
                    None
                }
            }
        } else {
            None
        };
        self.private_tools.enabled_definitions_with_verdict(
            enabled_names,
            memory_verdict,
            is_cohosted_hermes,
        )
    }

    /// Execute one call directly through the worker's closed private-tool lane
    /// (without settling the surrounding turn). Exposed for conformance tests
    /// that assert exact zero-delta counts on `message`, `outbox`, and realtime
    /// frames around the private tool call itself.
    pub async fn dispatch_private_tool_call(
        &self,
        context: &private_tools::PrivateToolContext,
        call: &ToolCall,
        enabled_names: &[String],
    ) -> Result<private_tools::PrivateToolCallDisposition, DbError> {
        self.dispatch_private_tool_call_with_hermes(context, call, enabled_names, false)
            .await
    }

    /// Like [`Self::dispatch_private_tool_call`], with explicit co-hosted Hermes
    /// flag so conformance tests can exercise direct-call closure on Hermes runs (#7394).
    pub async fn dispatch_private_tool_call_with_hermes(
        &self,
        context: &private_tools::PrivateToolContext,
        call: &ToolCall,
        enabled_names: &[String],
        is_cohosted_hermes: bool,
    ) -> Result<private_tools::PrivateToolCallDisposition, DbError> {
        let step_ceiling = self.config.a2a.clamped().max_steps;
        private_tools::execute_private_tool_call_with_options(
            &self.pool,
            &self.private_tools,
            context,
            call,
            enabled_names,
            step_ceiling,
            self.private_tool_call_options(is_cohosted_hermes),
        )
        .await
    }

    /// #6773 — measure the scripted line's window on `clock` instead of the wall clock
    /// (conformance tests that check 「within ten minutes 0, after ten minutes 1」 without waiting).
    pub fn with_scripted_clock(mut self, clock: ScriptedClock) -> Self {
        self.scripted_clock = Some(clock);
        self
    }

    /// Build the worker's internal model vault seal door state wired to this
    /// worker's pool, master key, vault config, auth key, and primary-link cache
    /// invalidation callback (ADR-0228 D4 금1 ②-1, #6665).
    pub fn vault_seal_door_state(&self) -> vault_seal_door::VaultSealDoorState {
        let mut door = vault_seal_door::VaultSealDoorState::new(
            self.pool.clone(),
            self.config.provider_link_master_key.clone(),
            self.config.model_vault.clone(),
            self.config.model_vault_seal.internal_auth_key.clone(),
        )
        .with_legacy_read_enabled(self.config.model_vault_legacy_read_enabled)
        .with_model_key_issuance(self.config.model_key_issuance_enabled)
        .with_on_primary_updated(self.link_cache.invalidator())
        .with_photo(vault_seal_door::PhotoDoorDeps {
            client: Arc::new(momo_image_model::GuardedImageModel::new(
                self.config.egress.clone(),
                momo_image_model::DEFAULT_DEADLINE,
            )),
            images: Arc::new(momo_image_model::ImageModelConfig::from_env()),
            env_provider: self.config.provider.clone(),
        })
        .with_probe(vault_seal_door::ProbeDoorDeps::new(
            Arc::new(momo_provider_probe::GuardedProviderProbe::new(
                self.config.egress.clone(),
                vault_seal_door::DEFAULT_PROBE_HOP_TIMEOUT,
            )),
            self.config.provider.clone(),
        ));
        if let Some(path) = self.config.model_vault_epoch_ledger_path.clone() {
            door = door.with_epoch_ledger_path(path);
        }
        door
    }

    /// Override the `provider_link` cache poll TTL and decision max lifetime
    /// (conformance tests that verify decision expiry without waiting 30 s).
    pub fn with_link_cache_timings(
        mut self,
        ttl: Duration,
        max_decision_age: Duration,
    ) -> AgentWorker {
        self.link_cache = ProviderLinkCache::new(ttl, max_decision_age);
        self
    }

    /// Replace the embedder (conformance tests: a mock, a slow one, a failing one). The real model
    /// is otherwise built from `MEMORY_EMBED_*` and loads lazily.
    pub fn with_embed_service(mut self, service: embed::EmbedService) -> AgentWorker {
        self.embed = service;
        self
    }

    pub fn with_drive(mut self, drive: Arc<dyn momo_drive::DriveArchive>) -> AgentWorker {
        self.drive = drive;
        self
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// The memory summary loop's process-local state (lease token, memo). Exposed so the
    /// conformance suite can start a sweep "as after a restart" and tell two workers apart.
    pub fn summary_state(&self) -> &summary::SummaryState {
        &self.summary
    }

    /// Panic with the link's lock in hand, as a turn does that dies there (ADR-0245 CQ-A 8). For the suites only.
    #[cfg(feature = "test-support")]
    pub fn die_holding_the_link(&self) -> ! {
        let _held = self
            .link_cache
            .entry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        panic!("a turn died here, on purpose");
    }

    /// The consolidation loop's process-local memo (tests start "a fresh process" with it).
    pub fn consolidate_state(&self) -> &consolidate::ConsolidateState {
        &self.consolidate
    }

    pub fn config(&self) -> &WorkerConfig {
        &self.config
    }

    /// Claim one batch and run every job in it. Returns what happened.
    pub async fn drain_once(&self) -> Result<DrainStats, WorkerError> {
        let claimed = claim_agent_job_batch(
            &self.pool,
            self.config.claim_batch_size,
            self.config.lease_seconds,
        )
        .await?;
        let mut stats = DrainStats {
            claimed: claimed.len(),
            ..DrainStats::default()
        };
        for job in claimed {
            match Box::pin(self.process(job)).await {
                Settlement::Answered { delegated, blocked } => {
                    stats.answered += 1;
                    stats.delegated += delegated;
                    stats.a2a_blocked += blocked;
                }
                Settlement::Requeued => stats.requeued += 1,
                Settlement::Failed => stats.failed += 1,
                Settlement::Skipped => stats.skipped += 1,
            }
        }
        Ok(stats)
    }

    /// Drain until a claim comes back short of a full batch (nothing runnable
    /// right now). Errors are logged, not propagated: the next tick retries.
    pub async fn drain_to_empty(&self) -> DrainStats {
        let mut total = DrainStats::default();
        loop {
            match self.drain_once().await {
                Ok(stats) => {
                    total.claimed += stats.claimed;
                    total.answered += stats.answered;
                    total.requeued += stats.requeued;
                    total.failed += stats.failed;
                    total.skipped += stats.skipped;
                    total.delegated += stats.delegated;
                    total.a2a_blocked += stats.a2a_blocked;
                    if (stats.claimed as i64) < self.config.claim_batch_size {
                        return total;
                    }
                }
                Err(error) => {
                    tracing::error!(error = %error, "agent worker drain iteration failed");
                    return total;
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // one job (split into sequential phases so debug async frames never
    // stack-overflow the default 2 MiB tokio/libtest thread stack)
    // -----------------------------------------------------------------------

    /// One claimed job, whatever becomes of it — and then what it spent.
    async fn process(&self, job: ClaimedAgentJob) -> Settlement {
        let attempt = job.lease_id;
        let settlement = Box::pin(self.run_claimed_job(job)).await;
        self.write_unwritten_spend(attempt).await;
        settlement
    }

    async fn run_claimed_job(&self, job: ClaimedAgentJob) -> Settlement {
        // ADR-0245 CQ2-8. Whatever a claim before left to write comes first: that turn is over, and nothing of
        // it is run again.
        if let Some(ended) = Box::pin(self.end_what_was_left(&job)).await {
            return ended;
        }
        // CQ3-3. A job that comes back this often takes its worker down with it, or finds it gone:
        // no model is asked again, the person is told instead.
        if job.attempts > self.config.max_attempts {
            return Box::pin(
                self.settle_last_attempt(&job, "the job came back more often than it may be tried"),
            )
            .await;
        }
        let mut prepared = None;
        let early = Box::pin(self.prepare_job_turn(job, &mut prepared)).await;
        let Some(mut prepared) = prepared else {
            return early;
        };
        // ADR-0201 — the workspace's team AI takes its own short, bounded turn
        // (no history window, one tool, its own clock). `None` = an ordinary agent.
        // ADR-0235 D7/D8 (#7755): signal runs never take the team-AI workspace-action path.
        if !prepared.owner_key_turn
            && !prepared.payload.is_resume()
            && !prepared.input_taint.is_tainted()
        {
            if let Some(settlement) = Box::pin(self.run_team_ai_turn(
                &prepared.job,
                &prepared.payload,
                prepared.run_id,
                &mut prepared.transport,
            ))
            .await
            {
                return settlement;
            }
        }
        // ADR-0217 증보 3 (#8097): a turn nobody called for is the team AI's own, and otherwise nobody's.
        let (job, payload) = (&prepared.job, &prepared.payload);
        if let Some(ended) = Box::pin(self.end_unasked(job, payload, WhyNot::AgentAway)).await {
            return ended;
        }
        let mut assembled = None;
        let early = Box::pin(self.assemble_prepared_turn(*prepared, &mut assembled)).await;
        let Some(assembled) = assembled else {
            return early;
        };
        let mut completed = None;
        let early = Box::pin(self.run_assembled_turn_loop(*assembled, &mut completed)).await;
        let Some(completed) = completed else {
            return early;
        };
        Box::pin(self.finalize_completed_turn(*completed)).await
    }

    async fn prepare_job_turn(
        &self,
        mut job: ClaimedAgentJob,
        next: &mut Option<Box<PreparedTurn>>,
    ) -> Settlement {
        let mut payload: AgentJobPayload = match serde_json::from_str(&job.payload) {
            Ok(payload) => payload,
            Err(error) => {
                // A malformed payload can never succeed. Failing it permanently
                // is what stops one poison row from being re-claimed forever —
                // and, with per-agent serialization, from blocking every other
                // job for that agent behind it.
                tracing::error!(outbox_id = job.id, error = %error, "agent_job payload decode failed");
                self.settle_failed(&job, &format!("payload decode: {error}"))
                    .await;
                return Settlement::Failed;
            }
        };

        tracing::info!(
            outbox_id = job.id,
            attempts = job.attempts,
            run_id = ?payload.run_id,
            agent_member_id = %payload.agent_member_id,
            channel_id = %payload.channel_id,
            "processing agent_job"
        );

        // ADR-0217 증보 3 (#8097): nobody called for this turn. One that may not speak any more ends before it is seen.
        if let Some(ended) = Box::pin(self.end_if_nobody_listens(&job, &payload)).await {
            return ended;
        }

        // ADR-0229 R22 (#6666) — a job queued in a channel that has since been
        // archived is closed here, before anything speaks or calls a model: the
        // run `cancelled`, the job `done`. A failed read is retried, never run.
        //
        // ADR-0241 D6 (#8175) — so is one queued in a conversation that takes nothing new any more.
        match self.room_shut(&job, &payload).await {
            Ok(None) => {}
            Ok(Some(RoomShut::Archived)) => {
                return self.settle_channel_archived(&job, &payload).await
            }
            Ok(Some(RoomShut::DmUnavailable)) => {
                return self.settle_dm_unavailable(&job, &payload).await
            }
            Err(error) => {
                let endpoint = self.resolve_transport().await.endpoint;
                return self
                    .settle_retryable(&job, &format!("room check: {error}"), &endpoint)
                    .await;
            }
        }

        // #7794 AC4 (ADR-0229) — a job queued in a channel that is now private and no longer
        // has active agent membership is closed here before any model call or write:
        // run `cancelled`, outbox `done`. Fail closed on read error.
        match self
            .private_channel_membership_missing(&job, &payload)
            .await
        {
            Ok(false) => {}
            Ok(true) => {
                return self
                    .settle_private_channel_access_revoked(&job, &payload)
                    .await;
            }
            Err(error) => {
                let endpoint = self.resolve_transport().await.endpoint;
                return self
                    .settle_retryable(
                        &job,
                        &format!("private-channel membership check: {error}"),
                        &endpoint,
                    )
                    .await;
            }
        }

        // ADR-0229 D1-8 · R18 (#7658) — a job queued for a team agent that has
        // since been archived is closed here before any delivery, model call, or
        // app/tool use: the run `cancelled`, the job `done`. Fail closed on read error.
        match self.agent_archived(&job, &payload).await {
            Ok(false) => {}
            Ok(true) => return self.settle_agent_archived(&job, &payload).await,
            Err(error) => {
                let endpoint = self.resolve_transport().await.endpoint;
                return self
                    .settle_retryable(&job, &format!("agent-archived check: {error}"), &endpoint)
                    .await;
            }
        }

        // ADR-0229 D3 · 검증 표 「접근 회수·기록」 (#7023 · #7437) — the queued conversation
        // snapshot is held to the agent's stored read tier as it stands now, before anything reads
        // it (memory serving, the context window). The captured floor snapshot is re-checked right
        // before publishing the reply. A failed read is retried, never run on the wide snapshot.
        let read_floor_snapshot = match read_floor::hold_recent_messages_to_read_floor(
            &self.pool,
            job.workspace_id,
            &mut payload,
            self.config.channel_access_layer_enabled,
        )
        .await
        {
            Ok(snapshot) => snapshot,
            Err(error) => {
                let endpoint = self.resolve_transport().await.endpoint;
                return self
                    .settle_retryable(&job, &format!("read-tier check: {error}"), &endpoint)
                    .await;
            }
        };

        // ADR-0113 증보 2 E3 (#3938, 결재: claim 시점 재확인) — an agent that runs
        // its owner's connected apps takes a job from its owner only. A job
        // queued before the mark by anyone else is closed here, unrun: fail-closed
        // on a missing author, and a failed read is retried, never run.
        match self.connector_owner_refusal(&job, &payload).await {
            Ok(None) => {}
            Ok(Some(refusal)) => {
                return self
                    .settle_connector_owner_refused(&job, &payload, refusal)
                    .await
            }
            Err(error) => {
                let endpoint = self.resolve_transport().await.endpoint;
                return self
                    .settle_retryable(&job, &format!("connector-owner check: {error}"), &endpoint)
                    .await;
            }
        }

        // #2924 (review-2922 M1) — the one chokepoint every agent job passes,
        // whichever door wrote it: a subscription agent is never run here, on
        // the team key, even for its owner. Before the welcome's preparation
        // (it speaks) and before any run moves.
        //
        // #3396 — the one `owner_only` kind this worker does run is the agent
        // whose brain is its owner's personal API key. It runs on that key and
        // on nothing else (see `personal`); every other `owner_only` agent is
        // refused exactly as before.
        let owner_key_turn = match self.agent_owner_only_brain(&job, &payload).await {
            Ok(momo_agent::OwnerOnlyBrain::NotOwnerOnly) => false,
            Ok(momo_agent::OwnerOnlyBrain::OwnerKey) => true,
            Ok(momo_agent::OwnerOnlyBrain::Subscription) => {
                tracing::warn!(
                    outbox_id = job.id,
                    agent_member_id = %payload.agent_member_id,
                    "agent_job for a subscription agent reached the team worker; refused"
                );
                return match payload.run_id {
                    Some(run_id) => self.settle_owner_only_refused(&job, &payload, run_id).await,
                    None => {
                        self.settle_done(&job, Some(OWNER_ONLY_NOT_WORKER)).await;
                        Settlement::Skipped
                    }
                };
            }
            Err(error) => {
                // Fail closed: an unknown scope is not a licence to run.
                let endpoint = self.resolve_transport().await.endpoint;
                return self
                    .settle_retryable(&job, &format!("owner-only check: {error}"), &endpoint)
                    .await;
            }
        };

        if owner_key_turn && payload.is_welcome() {
            // A welcome speaks on the team's behalf (the team's opener); a
            // personal agent has no team voice and the team key is not its key.
            self.settle_done(&job, Some(OWNER_KEY_NO_WELCOME)).await;
            return Settlement::Skipped;
        }

        // #3873 (ADR-0147 증보 2026-10-16) — an agent pinned to one AI link runs
        // on that link and on nothing else. Read per turn from the agent's own
        // row (not the payload), so a pin set after a job was queued still binds
        // it, and an owner-key turn never reads it (that door is its own road).
        let pin = if owner_key_turn {
            PinOutcome::NotPinned
        } else {
            self.resolve_agent_pin(job.workspace_id, payload.agent_member_id)
                .await
        };
        if let PinOutcome::ReadFailed(reason) = &pin {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(&job, &format!("agent pin read failed: {reason}"), &endpoint)
                .await;
        }
        let pinned = !matches!(pin, PinOutcome::NotPinned);
        if pinned && payload.is_welcome() {
            // A welcome is the team's opener (the 「기본 AI」 summary row on the
            // team link). A pinned agent has its own link and no team voice, so
            // it does not welcome, and the team's link is never spent for it.
            self.settle_done(&job, Some(PINNED_NO_WELCOME)).await;
            return Settlement::Skipped;
        }

        // A job already bound to a run must never manufacture a second run
        // by claiming to be a kickoff. Only a genuine opener may retry as one.
        if let Some(run) = payload.run_id.filter(|_| payload.is_welcome()) {
            let (ws, agent, channel) = (
                job.workspace_id,
                payload.agent_member_id,
                payload.channel_id,
            );
            let opener = match payload.author_member_id {
                Some(person) => {
                    with_tenant_tx(&self.pool, ws, move |conn| {
                        Box::pin(cometto::opener_in_tx(conn, ws, run, agent, channel, person))
                    })
                    .await
                }
                None => Ok(false),
            };
            match opener {
                Ok(true) => {}
                Ok(false) => {
                    payload.welcome_kind = None;
                    payload.created_from = None;
                }
                Err(error) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("welcome run check: {error}"),
                            &personal::neutral_endpoint(),
                        )
                        .await
                }
            }
        }

        if payload.is_welcome() {
            match self.prepare_welcome(&mut job, &mut payload).await {
                WelcomePrep::Ready => {}
                WelcomePrep::StaticPosted | WelcomePrep::Lost => return Settlement::Skipped,
                WelcomePrep::Failed => return Settlement::Failed,
                WelcomePrep::Requeued => return Settlement::Requeued,
            }
        }

        // A job without a run has no state machine to move and no ledger row to
        // write; Swift's `finalizeStreamingMessage` returns early on exactly
        // this condition (:2218), so an answer would be written into a channel
        // that nothing can attribute. Retire it instead.
        let Some(run_id) = payload.run_id else {
            tracing::warn!(outbox_id = job.id, "agent_job carries no run_id; skipping");
            self.settle_done(&job, Some("no run_id")).await;
            return Settlement::Skipped;
        };

        // R08: the principal for this turn comes from the stored run, including
        // the parent of a delegation. Never infer it from a job or an approver.
        use momo_agent::teammate_call::server::{queued_call_in_tx, Call};
        let (ws, agent) = (job.workspace_id, payload.agent_member_id);
        let call = with_tenant_tx(&self.pool, ws, move |conn| {
            Box::pin(queued_call_in_tx(conn, ws, agent, Some(run_id)))
        })
        .await;
        let call = match call {
            Ok(Call::Closed) => {
                let reason = "personal agent call closed";
                return self.close_failed_run(&job, run_id, reason, reason).await;
            }
            Ok(call) => call,
            Err(error) => {
                return self
                    .settle_retryable(
                        &job,
                        &format!("personal call check: {error}"),
                        &personal::neutral_endpoint(),
                    )
                    .await;
            }
        };

        // #7791 (ADR-0228 D2 · 로8): shared-runner personal profiles permit zero
        // arbitrary code, zero tool execution, zero personal app volume access, and
        // execute ONLY models in `shared_runner_allowed_models(runner_models, workspace.settings)`.
        let shared_runner_workspace_settings = match with_tenant_tx(&self.pool, ws, move |conn| {
            Box::pin(momo_agent::load_shared_runner_workspace_policy_in_tx(
                conn, ws, agent,
            ))
        })
        .await
        {
            Ok(settings) => settings,
            Err(error) => {
                return self
                    .settle_retryable(
                        &job,
                        &format!("shared-runner profile check: {error}"),
                        &personal::neutral_endpoint(),
                    )
                    .await;
            }
        };
        let shared_runner_allowed_models =
            shared_runner_workspace_settings.as_ref().map(|ws_set| {
                momo_agent::shared_runner_allowed_models(
                    &self.config.shared_runner_allowed_models,
                    ws_set,
                )
            });
        let is_shared_runner_profile = shared_runner_allowed_models.is_some();
        if !shared_runner_turn_model_allowed(
            shared_runner_allowed_models.as_deref(),
            payload.model_or(&self.config.default_model),
        ) {
            return self
                .close_failed_run(
                    &job,
                    run_id,
                    "shared runner model not allowed",
                    "shared_runner_model_not_allowed",
                )
                .await;
        }

        // ADR-0245 CQ6-7 (#8097) — this turn asks our own Hermes: its agent is pinned to the operator's link. It takes a place
        // there before anything else is taken for it — its person's turn of the login that Hermes works with is next —
        // and before the run is marked as started. So one that finds none has nothing to undo.
        let mut hermes_place = None;
        if matches!(pin, PinOutcome::Applied(_, _, PinKind::OperatorEnv)) {
            hermes_place = self.hermes_door.enter(job.lease_id);
            if hermes_place.is_none() {
                return self.wait_for_hermes(&job, &payload, run_id).await;
            }
        }

        // #7757 (ADR-0228 D3 · 로9 구독 차례): pre-execution recheck and concurrency slot
        // acquisition right before executing a team subscription turn.
        use momo_agent::team_subscription::{
            recheck_and_acquire_team_subscription_turn_in_tx, TeamSubscriptionStartVerdict,
        };
        let team_sub = with_tenant_tx(&self.pool, ws, move |conn| {
            Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
                conn, ws, run_id,
            ))
        })
        .await;
        match team_sub {
            Ok(TeamSubscriptionStartVerdict::NotApplicable)
            | Ok(TeamSubscriptionStartVerdict::Acquired) => {}
            Ok(TeamSubscriptionStartVerdict::Wait) => {
                if let Err(error) = momo_outbox::requeue_for_turn_wait(&self.pool, &job, 1).await {
                    tracing::error!(outbox_id = job.id, error = %error, "requeue_for_turn_wait failed");
                }
                return Settlement::Requeued;
            }
            Ok(TeamSubscriptionStartVerdict::Cancel(reason)) => {
                let code = reason.as_str();
                let cancel_err = json!({ "code": code, "reason": "team subscription pre-execution check closed" });
                let _ = with_tenant_tx(&self.pool, ws, move |conn| {
                    let cancel_err = cancel_err.clone();
                    Box::pin(async move {
                        let _ = momo_agent::cancel_run_in_tx(conn, ws, run_id, &cancel_err).await?;
                        momo_messaging::status_reaction::on_run_terminal_in_tx(conn, ws, run_id)
                            .await?;
                        Ok(())
                    })
                })
                .await;
                self.settle_done(&job, Some(code)).await;
                return Settlement::Skipped;
            }
            Err(error) => {
                return self
                    .settle_retryable(
                        &job,
                        &format!("team subscription check: {error}"),
                        &personal::neutral_endpoint(),
                    )
                    .await;
            }
        }

        // #3396 — the owner-key door and the team door are two roads that never
        // meet: an owner-key turn resolves its owner's key here and does not
        // compute the team transport, the 「기본 AI」 row or any chain hop at
        // all; a team turn never reaches `resolve_owner_key_transport`.
        // #4143 (ADR-0203 증보 2026-10-20): the co-hosted pin's (provider, model)
        // pair. Hermes ignores a bare `model` on /v1/chat/completions, so the pair
        // is the turn's model and is sent together or not at all.
        let mut pinned_route: Option<PinModelRoute> = None;
        // #4820 C2a: only the agent pinned to the operator's env link — the co-hosted Hermes — can be
        // handed a photo address. A team link, the team's own resolution or a personal key never is.
        let mut cohosted_pin = false;
        // #6773: the team transport is closed because `provider_link` could not be read (not because
        // a stored key is sealed shut) — see `resolve_transport_checked`.
        let mut link_read_failed = false;
        let mut owner_key_holder: Option<Uuid> = None;
        let turn_purpose = if payload.is_welcome() {
            momo_settings::KeyUsagePurpose::AutomatedWork
        } else {
            momo_settings::KeyUsagePurpose::TeamAgentReply
        };
        let mut transport = if let PinOutcome::Applied(pinned_transport, route, kind) = pin {
            cohosted_pin = matches!(kind, PinKind::OperatorEnv);
            if let Some(route) = route {
                payload.model = route.model.clone();
                pinned_route = Some(route);
            }
            *pinned_transport
        } else if let PinOutcome::Unresolved(detail) = pin {
            return self
                .settle_pinned_link_unresolved(&job, &payload, run_id, detail)
                .await;
        } else if owner_key_turn {
            match self
                .resolve_owner_key_transport(job.workspace_id, payload.agent_member_id)
                .await
            {
                personal::OwnerKeyTransport::Ready(transport, holder) => {
                    // ADR-0228 D3 · ADR-0147 증보 2026-12-02 (#7790): legacy admin-assigned
                    // personal keys (`personal_provider_link`) are strictly owner-only — even
                    // when teammate calling is enabled on the personal agent.
                    let permitted = match call {
                        Call::Allowed { owner, caller } => owner == holder && caller == holder,
                        Call::Other => {
                            payload.approved_by.or(payload.author_member_id) == Some(holder)
                        }
                        Call::Closed => false,
                    };
                    if !permitted || payload.approved_by.is_some_and(|id| id != holder) {
                        if matches!(call, Call::Allowed { owner, caller } if owner == holder && caller != holder)
                        {
                            let reason = "legacy_personal_key_owner_only";
                            return self.close_failed_run(&job, run_id, reason, reason).await;
                        }
                        return self
                            .settle_personal_key_unavailable(
                                &job,
                                &payload,
                                run_id,
                                "caller is not the holder",
                            )
                            .await;
                    }
                    owner_key_holder = Some(holder);
                    *transport
                }
                personal::OwnerKeyTransport::Revoked(reason) => {
                    return self
                        .settle_personal_key_revoked_silent(&job, &payload, run_id, reason)
                        .await;
                }
                personal::OwnerKeyTransport::Unavailable(reason) => {
                    return self
                        .settle_personal_key_unavailable(&job, &payload, run_id, reason)
                        .await;
                }
                personal::OwnerKeyTransport::ReadFailed(reason) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("personal key read failed: {reason}"),
                            &personal::neutral_endpoint(),
                        )
                        .await;
                }
            }
        } else {
            let turn_model = payload.model_or(&self.config.default_model).to_string();
            match self
                .resolve_workspace_team_transport_for_purpose(
                    job.workspace_id,
                    turn_purpose,
                    Some(&turn_model),
                )
                .await
            {
                WorkspaceTeamTransport::Selected(ws_transport) => ws_transport,
                WorkspaceTeamTransport::Blocked(reason) => {
                    tracing::warn!(
                        outbox_id = job.id,
                        workspace_id = %job.workspace_id,
                        reason,
                        "workspace team key blocked turn; 0 transmissions and 0 installation fallback"
                    );
                    let line =
                        cometto::sleeping_line_for_source(momo_settings::WORKSPACE_TEAM_KEY_SOURCE);
                    return self
                        .settle_provider_required(&job, &payload, run_id, line)
                        .await;
                }
                WorkspaceTeamTransport::ReadFailed(reason) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("workspace team key read failed: {reason}"),
                            &personal::neutral_endpoint(),
                        )
                        .await;
                }
                WorkspaceTeamTransport::NoWorkspaceKeys => {
                    let follows = payload.follows_instance_default();
                    let asking = key_relay::Asking {
                        workspace_id: job.workspace_id,
                        model: payload.model.clone(),
                        row: follows.then(|| default_ai_role(&payload)),
                        agent: Some(payload.agent_member_id),
                        allowed: shared_runner_allowed_models.clone(),
                        requester: payload.author_member_id,
                        picks_by_recipient: false,
                        sends: true,
                    };
                    match Box::pin(self.relay_first(asking)).await {
                        key_relay::First::Ready(transport, picked) => {
                            if let Some(picked) = picked {
                                payload.model = picked;
                            }
                            *transport
                        }
                        key_relay::First::Closed => Self::vault_closed_transport(),
                        key_relay::First::ReadFailed(error) => {
                            tracing::warn!(error, "the team keys could not be read");
                            link_read_failed = true;
                            Self::vault_closed_transport()
                        }
                        key_relay::First::NotHere => {
                            let checked = Box::pin(self.resolve_transport_checked()).await;
                            link_read_failed = checked.read_failed;
                            checked.transport
                        }
                    }
                }
            }
        };

        // #2897 (ADR-0135 D1: no silent fallback) — no team key, no model call,
        // on every turn and not only the welcome's. Checked before anything
        // runs, the approved tool of a resume included: a turn that cannot
        // answer must not act either, and the placeholder env bearer must never
        // be presented to an endpoint. The caller is told why in the #2871
        // shape instead.
        if !owner_key_turn && !pinned && !self.provider_is_configured(&transport) {
            // #6773: the default identity says what it knows about the key (A3 none · A4 attached
            // but unreachable). A read that failed knows nothing, so it is not said: the job goes
            // back through the ordinary retry (still no model call — the transport is closed).
            if link_read_failed {
                match self
                    .is_default_identity(job.workspace_id, payload.agent_member_id)
                    .await
                {
                    Ok(false) => {}
                    Ok(true) => {
                        return self
                            .settle_retryable(
                                &job,
                                "provider_link read failed; no scripted line on a guess",
                                &transport.endpoint,
                            )
                            .await;
                    }
                    Err(error) => {
                        return self
                            .settle_retryable(
                                &job,
                                &format!("default identity check: {error}"),
                                &transport.endpoint,
                            )
                            .await;
                    }
                }
            }
            let line = cometto::sleeping_line_for_source(transport.endpoint.source);
            return self
                .settle_provider_required(&job, &payload, run_id, line)
                .await;
        }

        // #3041 — the operator's 「기본 AI」 row, for a turn whose agent chose no
        // model of its own. Resolved once, here, before anything runs: a row
        // that no longer points at the link it was chosen on refuses the turn
        // (the #2871 line) instead of answering on some other provider.
        let default_ai = if owner_key_turn
            || pinned
            || transport.endpoint.source == momo_settings::WORKSPACE_TEAM_KEY_SOURCE
            || transport.relay.is_some()
        {
            // #8099: a transport with a relay has read the row already.
            // The team's row (and the chain hop it may point at) is the installation team
            // key: it must not reroute a personal agent (billing confusion), a pinned agent
            // (#3873), or a workspace-scoped team key (#7794 — never fall back to installation
            // `provider_link_chain` or fail against the installation endpoint label).
            DefaultAiOutcome::NotApplicable
        } else {
            self.resolve_default_ai(&payload, run_id, &transport).await
        };
        match default_ai {
            DefaultAiOutcome::NotApplicable => {}
            DefaultAiOutcome::Applied {
                hop_transport,
                model_id,
                ..
            } => {
                if let Some(hop) = hop_transport {
                    transport = hop;
                }
                if let Some(model_id) = model_id {
                    payload.model = model_id;
                }
            }
            DefaultAiOutcome::Unresolved(detail) => {
                return self
                    .settle_default_ai_unresolved(&job, &payload, run_id, detail)
                    .await;
            }
            DefaultAiOutcome::ReadFailed(reason) => {
                return self
                    .settle_retryable(
                        &job,
                        &format!("default ai read failed: {reason}"),
                        &transport.endpoint,
                    )
                    .await;
            }
        }

        // #8097: where this turn goes is settled, and with it the name its model is asked for by. Whoever
        // reads the payload from here on — the request, 코메토's lane, the ledger — reads that one.
        payload.sent_model = Some(self.model_to_send(&transport.endpoint, &payload.model));
        if let Some(relay) = &transport.relay {
            payload.sent_model = Some(relay.model().to_string());
            payload.model_swap = relay.swap();
        }

        // #7791 (ADR-0228 D2 · 로8): re-check the final effective model after pin / default-AI
        // resolution and before marking the run running or calling any provider.
        if !shared_runner_turn_model_allowed(
            shared_runner_allowed_models.as_deref(),
            payload.model_or(&self.config.default_model),
        ) {
            return self
                .close_failed_run(
                    &job,
                    run_id,
                    "shared runner model not allowed",
                    "shared_runner_model_not_allowed",
                )
                .await;
        }

        // ADR-0245 CQ6-7 (#8097) — and so does the turn of an agent that is pinned to nothing and has no other model to go
        // to than the operator's link, while the operator says that a Hermes of ours is behind it.
        if hermes_place.is_none()
            && transport.endpoint.source == ProviderSource::Environment.as_str()
            && self.config.hermes != HermesDeclarations::default()
        {
            hermes_place = self.hermes_door.enter(job.lease_id);
            if hermes_place.is_none() {
                return self.wait_for_hermes(&job, &payload, run_id).await;
            }
        }

        // queued → running (or failed → running when re-claimed for a retry attempt
        // after `settle_retryable` parked the run as `failed` across backoff so it
        // would not hold a concurrency slot while waiting). Pre-send entitlement
        // re-verification (#7790) strictly requires `status IN ('queued', 'running')`
        // and `finished_at IS NULL`, so a retry (`job.attempts > 1`) re-enters
        // `running` via `resume_run_between_attempts_in_tx` (which never touches
        // `cancelled`, `timed_out`, or `succeeded`).
        let job_workspace_id = job.workspace_id;
        let job_attempts = job.attempts;
        // #5084 — the key of the `thinking` frame this start publishes. The first start of a run is
        // `thinking`; a **resumed** start (the job an approval releases) is the frame that takes the
        // rail off 「승인 대기」, and under the same key as the first one Centrifugo's 5-minute cache
        // would swallow it whenever the person approved within five minutes of the turn's start —
        // leaving the badge on 승인 대기 for a run that is working again. One key per approval, so
        // a second hold's resume is its own frame too.
        let thinking_key = match payload.resume_from_approval_id {
            Some(approval_id) => format!("thinking:resumed:{approval_id}"),
            None => "thinking".to_string(),
        };
        // #7368 · #7398 — a resumed run (the job an approval releases) waited for a human.
        // The agent may have left the channel, been deactivated or deleted meanwhile (`None`),
        // or the run may have been cancelled right after approval (`RunStatus::Cancelled`).
        // Either way a resume must stop *here* — before the window, prompt or memory is read,
        // a tool runs or the model is called — not carry on and find out at the commit.
        // When the run proceeds, the locked `agent_run` row supplies the authoritative
        // `channel_id` and `agent_member_id` rather than trusting the job payload.
        enum StartGate {
            Proceed {
                started: bool,
                locked_channel_id: Uuid,
                locked_agent_member_id: Uuid,
                trigger_message_id: Option<Uuid>,
                trigger_root_id: Option<Uuid>,
                is_signal_run: bool,
                signal_thread_root: Option<Uuid>,
                signal_allowed_recent: Option<std::collections::HashSet<Uuid>>,
            },
            Ineligible,
            Cancelled,
            /// The run has its result, or waits for a person: what is left is a job nobody closed.
            AlreadyEnded,
        }
        let is_resume = payload.is_resume();
        // A step of a longer piece of work asks its own row whether it is over (`team_ai/task.rs`).
        let is_task_step = payload.team_ai_task_step.is_some();
        let payload_is_signal = payload.is_signal();
        let started_channel_id = payload.channel_id;
        let started_agent_member_id = payload.agent_member_id;
        let recent_ids: Vec<Uuid> = payload
            .recent_messages
            .iter()
            .filter_map(|message| message.message_id)
            .collect();
        let claim = job.clone();
        let lease_seconds = self.config.lease_seconds;
        let started = with_job_tx(&self.pool, job.workspace_id, move |conn| {
            Box::pin(async move {
                let snapshot = lock_gateway_run_in_tx(conn, job_workspace_id, run_id).await?;
                // ADR-0245 CQ3-2. The job an approval releases does not meet this: the decision puts the run
                // back to `queued` in the transaction that writes that job.
                if !is_task_step
                    && snapshot.as_ref().is_some_and(|snapshot| {
                        matches!(
                            snapshot.status,
                            RunStatus::Succeeded | RunStatus::AwaitingApproval
                        )
                    })
                {
                    return Ok(StartGate::AlreadyEnded);
                }
                if is_resume {
                    match snapshot.as_ref() {
                        None => {
                            close_ineligible_resume_run_in_tx(
                                conn,
                                job_workspace_id,
                                run_id,
                                started_channel_id,
                                started_agent_member_id,
                            )
                            .await?;
                            return Ok(StartGate::Ineligible);
                        }
                        Some(snapshot) if snapshot.status == RunStatus::Cancelled => {
                            return Ok(StartGate::Cancelled);
                        }
                        Some(_) => {}
                    }
                }
                // ADR-0245 CQ6-2 (#8097): work another agent handed over waited in this line, and the person
                // who began the chain may have left the room meanwhile. Asked once, before it begins.
                if a2a::refuse_start_without_first_person_in_tx(conn, job_workspace_id, run_id)
                    .await?
                {
                    return Ok(StartGate::Cancelled);
                }
                // ADR-0235 D8 · ADR-0229 R84 (#7755): sync signal flag from `agent_run.input`
                // BEFORE starting the run, verify active address/assignment/channel/message scope,
                // and compute the exact signal-thread allow-set for `payload.recent_messages`.
                let is_signal_run = payload_is_signal
                    || momo_agent::signal::is_signal_run_in_tx(conn, job_workspace_id, run_id)
                        .await?;
                let (signal_thread_root, signal_allowed_recent) = if is_signal_run {
                    let effective_agent = snapshot
                        .as_ref()
                        .map_or(started_agent_member_id, |s| s.agent_member_id);
                    let Some(sig) = momo_agent::signal::load_signal_run_scope_in_tx(
                        conn,
                        job_workspace_id,
                        effective_agent,
                        run_id,
                    )
                    .await?
                    else {
                        if snapshot.as_ref().is_some_and(|s| !s.status.is_terminal()) {
                            momo_agent::cancel_run_in_tx(
                                conn,
                                job_workspace_id,
                                run_id,
                                &serde_json::json!({
                                    "code": "signal_scope_closed",
                                    "reason": "signal address or assignment is no longer active",
                                }),
                            )
                            .await?;
                            momo_messaging::status_reaction::on_run_terminal_in_tx(
                                conn,
                                job_workspace_id,
                                run_id,
                            )
                            .await?;
                        }
                        return Ok(StartGate::Cancelled);
                    };
                    let allowed = momo_messaging::message_ids_in_thread_in_tx(
                        conn,
                        sig.channel_id,
                        sig.thread_root_id,
                        &recent_ids,
                    )
                    .await?;
                    (Some(sig.thread_root_id), Some(allowed))
                } else {
                    (None, None)
                };
                let resumed_between_attempts = if job_attempts > 1 {
                    momo_agent::run::resume_run_between_attempts_in_tx(conn, run_id).await?
                } else {
                    false
                };
                let started =
                    mark_run_started_in_tx(conn, run_id).await? && !resumed_between_attempts;
                // ADR-0200 증보 8 L3 (#6067): a start is a take — the eye, in this tx.
                momo_messaging::status_reaction::on_run_taken_in_tx(conn, job_workspace_id, run_id)
                    .await?;
                // #1161 — read here because the *first slice* of a streamed
                // answer needs it, and that slice happens before `commit_turn`
                // ever locks the run. Same source as the commit's
                // (`agent_run.trigger_message_id`, not the job payload) for the
                // same ADR-0148 reason: `resume_job_payload` carries no trigger,
                // so a payload read would silently stop quoting after every
                // approval — and a streamed message's `reply_to_id` is written
                // once, on the opening send, with no second chance.
                //
                // #4622: the same goes for the thread the answer belongs in
                // (`trigger_root_id`). The opening send is the write that *creates*
                // the message and the commit's send dedupes onto it, so a place read
                // only at the commit would leave every streamed answer where the
                // opening write put it.
                let (
                    locked_channel_id,
                    locked_agent_member_id,
                    trigger_message_id,
                    trigger_root_id,
                ) = snapshot.map_or(
                    (started_channel_id, started_agent_member_id, None, None),
                    |snapshot| {
                        (
                            snapshot.channel_id,
                            snapshot.agent_member_id,
                            snapshot.trigger_message_id,
                            snapshot.trigger_root_id,
                        )
                    },
                );
                // The rail learns the turn was picked up (goal SRV-B3d). Only
                // when the transition actually happened: a job re-claimed after
                // its lease expired finds the run already `running`, and
                // publishing a second `thinking` for it would reset the client's
                // liveness clock for work that has been going for minutes.
                if started {
                    let rail_address = momo_agent::AgentRunAddress {
                        workspace_id: job_workspace_id,
                        channel_id: locked_channel_id,
                        agent_member_id: locked_agent_member_id,
                        run_id,
                    };
                    emit_rail_frame(
                        conn,
                        job_workspace_id,
                        rail_address.channel_id,
                        &momo_agent::progress_agent_status_payload(
                            rail_address,
                            momo_agent::AgentPhase::Thinking,
                            now_ms(),
                            &thinking_key,
                        ),
                    )
                    .await?;
                }
                // ADR-0245 CQ3-1. Last, because the job is the last row to lock (CQ2-7): the turn starts now, so
                // its lease runs from now, however long it waited behind the batch it was claimed with. If
                // somebody else holds the job by now, nothing of this start stays.
                if !begin_claimed_job_in_tx(conn, &claim, lease_seconds).await? {
                    return Err(JobTxError::NotMine);
                }
                Ok(StartGate::Proceed {
                    started,
                    locked_channel_id,
                    locked_agent_member_id,
                    trigger_message_id,
                    trigger_root_id,
                    is_signal_run,
                    signal_thread_root,
                    signal_allowed_recent,
                })
            })
        })
        .await;
        let (locked_channel_id, locked_agent_member_id, quoted_message_id, answer_root_id) =
            match started {
                Ok(StartGate::Proceed {
                    started,
                    locked_channel_id,
                    locked_agent_member_id,
                    trigger_message_id,
                    trigger_root_id,
                    is_signal_run,
                    signal_thread_root,
                    signal_allowed_recent,
                }) => {
                    tracing::debug!(run_id = %run_id, started, "run start transition");
                    if is_signal_run && !payload.is_signal() {
                        payload.wake_reason = Some(momo_agent::SIGNAL_WAKE_REASON.to_string());
                    }
                    if let Some(allowed) = signal_allowed_recent {
                        payload.recent_messages.retain(|message| {
                            message.message_id.is_some_and(|id| allowed.contains(&id))
                        });
                    }
                    (
                        locked_channel_id,
                        locked_agent_member_id,
                        if is_resume {
                            trigger_message_id
                        } else {
                            trigger_message_id.or(payload.trigger_message_id)
                        },
                        signal_thread_root.or(trigger_root_id),
                    )
                }
                Ok(StartGate::Ineligible) => {
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        "resumed run stopped: agent no longer eligible"
                    );
                    self.settle_failed(&job, SUPPRESSED_RUN_OR_AGENT_INELIGIBLE)
                        .await;
                    return Settlement::Failed;
                }
                Ok(StartGate::Cancelled) => {
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        "resumed run stopped: run already cancelled"
                    );
                    self.settle_done(&job, Some(SUPPRESSED_RUN_CANCELLED)).await;
                    return Settlement::Skipped;
                }
                Ok(StartGate::AlreadyEnded) => {
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        "the run already has its result; closing the job left behind"
                    );
                    self.settle_done(&job, Some(RUN_ALREADY_ENDED)).await;
                    return Settlement::Skipped;
                }
                Err(JobTxError::NotMine) => return self.job_was_lost(&job, run_id),
                Err(JobTxError::Db(error)) => {
                    // A DB error here is transient by nature: do not run the turn.
                    return self
                        .settle_retryable(
                            &job,
                            &format!("run start failed: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            };
        let started_address = momo_agent::AgentRunAddress {
            workspace_id: job.workspace_id,
            channel_id: locked_channel_id,
            agent_member_id: locked_agent_member_id,
            run_id,
        };

        // #7388 — if the run was already cancelled or timed out before this
        // attempt began, close any leftover stream and exit with zero model calls.
        match self.check_run_liveness(job.workspace_id, run_id).await {
            Ok(RunLiveness::Live) => {}
            Ok(RunLiveness::Cancelled) => {
                self.close_stopped_stream(
                    job.workspace_id,
                    run_id,
                    StreamCloseOutcome::Cancelled,
                    false,
                )
                .await;
                self.settle_done(&job, Some(SUPPRESSED_RUN_CANCELLED)).await;
                return Settlement::Skipped;
            }
            Ok(RunLiveness::TimedOut { mark_row }) => {
                if mark_row {
                    return self
                        .close_timed_out_run(&job, run_id, "run deadline reached")
                        .await;
                }
                self.close_stopped_stream(
                    job.workspace_id,
                    run_id,
                    StreamCloseOutcome::Failed,
                    false,
                )
                .await;
                self.settle_done(&job, Some(SUPPRESSED_RUN_TIMED_OUT)).await;
                return Settlement::Skipped;
            }
            Err(error) => {
                return self
                    .settle_retryable(
                        &job,
                        &format!("run liveness check failed: {error}"),
                        &transport.endpoint,
                    )
                    .await;
            }
        }

        let input_taint = payload.input_taint();

        *next = Some(Box::new(PreparedTurn {
            job,
            payload,
            run_id,
            read_floor_snapshot,
            owner_key_turn,
            pinned,
            shared_runner_allowed_models,
            is_shared_runner_profile,
            pinned_route,
            cohosted_pin,
            owner_key_holder,
            turn_purpose,
            transport,
            quoted_message_id,
            answer_root_id,
            started_address,
            input_taint,
            hermes_place,
        }));
        Settlement::Skipped
    }

    /// There is no place with our own Hermes (ADR-0245 CQ6-7). The job stands in line again for a few seconds, and that
    /// is not an attempt.
    ///
    /// The run of a turn that starts from the beginning reads `queued` again, had it begun before: nobody is at work on
    /// it. The next step of a longer piece of work leaves the run `running`. That work is under way, and into a `queued`
    /// one a person's next message would be put (`momo_agent::thread_wake`), which no step reads.
    async fn wait_for_hermes(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
    ) -> Settlement {
        let begins = payload.team_ai_task_step.is_none();
        let claim = job.clone();
        let workspace_id = job.workspace_id;
        let back = with_job_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if begins {
                    momo_agent::run::put_run_back_in_line_in_tx(conn, workspace_id, run_id).await?;
                }
                let delay = hermes_door::come_back_in(claim.lease_id);
                give_back_in_tx(conn, &claim, delay, hermes_door::BUSY, false, None).await
            })
        })
        .await;
        match back {
            Ok(()) => Settlement::Requeued,
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            // It comes back by itself, once its lease has run out.
            Err(JobTxError::Db(error)) => {
                tracing::error!(outbox_id = job.id, error = %error, "requeue failed");
                Settlement::Requeued
            }
        }
    }

    async fn assemble_prepared_turn(
        &self,
        turn: PreparedTurn,
        next: &mut Option<Box<AssembledTurn>>,
    ) -> Settlement {
        let PreparedTurn {
            job,
            mut payload,
            run_id,
            mut read_floor_snapshot,
            owner_key_turn,
            pinned,
            shared_runner_allowed_models,
            is_shared_runner_profile,
            pinned_route,
            cohosted_pin,
            owner_key_holder,
            turn_purpose,
            mut transport,
            quoted_message_id,
            answer_root_id,
            started_address,
            input_taint,
            hermes_place,
        } = turn;
        let locked_channel_id = started_address.channel_id;
        let locked_agent_member_id = started_address.agent_member_id;

        // goal B8 L7: the model is told what day it is, every turn, from this
        // process's clock plus the workspace offset. Computed here rather than
        // inside `assemble` so the assembler stays a pure function of its
        // arguments and its tests stay date-independent.
        // goal SRV-T1 — the resume half. This job exists because a human tapped
        // 승인; the tool runs first, its `tool_result` lands in the channel, and
        // the same turn then continues with that result in front of the model.
        // Running it here (before the context is assembled) is what lets the
        // answer be *about* what the tool did.
        let mut resumed_tool_note: Option<String> = None;
        if payload.is_resume() {
            // #7368 — `resume_job_payload` omits `recent_messages`, `system_prompt`,
            // `enabled_tools` and `trigger_message_id` so the approval outbox row never
            // freezes a stale transcript. Re-read them right now under the same window,
            // prompt and read-tier rules as a first-turn `publish` job before running
            // the approved tool and assembling the model request.
            match self
                .hydrate_resume_context(
                    job.workspace_id,
                    &mut payload,
                    locked_channel_id,
                    locked_agent_member_id,
                    run_id,
                    quoted_message_id,
                )
                .await
            {
                Ok(snapshot) => read_floor_snapshot = snapshot,
                Err(error) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("resume context refresh failed: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            }
            match self.execute_approved_tool(&job, &payload, run_id).await {
                Ok(Some(note)) => resumed_tool_note = Some(note),
                // Asked when the job was taken too; somebody may have become unavailable since (#8175).
                Ok(None) => return Box::pin(self.settle_dm_unavailable(&job, &payload)).await,
                Err(JobTxError::NotMine) => return self.job_was_lost(&job, run_id),
                Err(JobTxError::Db(error)) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("approved tool execution failed: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            }
        }

        // #4820 C2b 2부 — the hosted expression door. A photo turn of the co-hosted Hermes, or a person's
        // words-only 「만들기」 request to it (#8136, ADR-0218 §22) — not a welcome, not a resume — is decided
        // here, **before** anything costs: first the operator's strict-media attestation (3부: absent, the door is shut and this is an ordinary turn — the `Ordinary` arm,
        // not even a photo or marker lookup), then the run's state, the requester and the agent's ceiling of waiting
        // cards (#4829's cheap refusals), and a refusal ends the turn without a model call.
        // Every other turn takes the `Ordinary` arm and is untouched.
        let door_turn = if cohosted_pin
            && !payload.is_welcome()
            && !payload.is_resume()
            && !input_taint.is_tainted()
        {
            match self
                .hosted_door_open(&job, &payload, run_id, &transport.endpoint)
                .await
            {
                hosted_door::DoorOpen::Ordinary => None,
                hosted_door::DoorOpen::Turn(turn) => Some(turn),
                hosted_door::DoorOpen::Settled(settlement) => return settlement,
            }
        } else {
            None
        };

        let now_context = now_context_block(now_ms(), self.config.utc_offset_minutes);
        // Resolved once: the same list rides the request as `momo_tools` and
        // decides whether the model is told the connection-request rule
        // (GC-8, #2949) — so the rule and the tool are offered together or not
        // at all. ADR-0235 D8 (#7755): signal runs drop all tools outside the closed list.
        // A greeting grants no capabilities, including profile and private tools.
        if payload.is_welcome() {
            payload.tools = None;
            payload.enabled_tools = None;
        }
        let mut momo_tools = if is_shared_runner_profile {
            Vec::new()
        } else {
            payload.enabled_tools_for_turn()
        };
        // #7388 + #7394 — co-hosted Hermes keeps its existing answer path untouched;
        // built-in memory read tools are assembled through the single shared
        // `mem_run_read_tools_gate` verdict. ADR-0235 D7 5 (#7755): tainted signal runs
        // load zero team-memory tools.
        let private_tool_defs = if !payload.is_welcome()
            && !is_shared_runner_profile
            && input_taint.allows_team_memory()
            && !payload.is_signal()
        {
            self.resolve_private_tools_for_run(
                job.workspace_id,
                run_id,
                &payload.enabled_tool_names(),
                cohosted_pin,
            )
            .await
        } else {
            Vec::new()
        };
        let private_tools_offered = !private_tool_defs.is_empty();
        momo_tools.extend(private_tool_defs);
        // ADR-0230 증보 2026-12-30 (#8097): the product's own guide, for every agent this server runs. A turn that may use
        // nothing (a greeting, a signal, a runner somebody else lends) and our own Hermes, whose tools are its own, get none.
        let guide = if payload.is_welcome()
            || payload.is_signal()
            || is_shared_runner_profile
            || cohosted_pin
        {
            Vec::new()
        } else {
            map_tools::definitions(&self.config.messenger_map)
        };
        let guide_rule = (!guide.is_empty()).then(|| {
            let cards = momo_agent::card_suggest::card_suggest_directive(&momo_tools).is_some();
            map_tools::prompt_line(cards)
        });
        momo_tools.extend(guide);
        // ADR-0147 결정 2: a subscription OAuth link presents an access token
        // that dies on a timer. Minting it *before* the call — rather than
        // waiting for the 401 — is what keeps a turn that starts after the
        // deadline from costing the user a wasted round trip.
        // #8092 — the token endpoint may take its time, so what the model is told
        // (the memory, the conversation) is read after it.
        let mut refreshed_this_turn = false;
        if transport.needs_refresh(now_ms()) {
            if let Err(error) = self.refresh_and_reseal(&mut transport).await {
                return self
                    .settle_refresh_failure(&job, &payload, run_id, &error, &transport)
                    .await;
            }
            refreshed_this_turn = true;
        }

        // #3163 — team memory. The database decides who asked and what may ride this answer;
        // any error or timeout here yields empty counts and `None`, and the reply is built as before.
        // ADR-0235 D7 5 (#7755): tainted signal runs load zero team memory (0 DB reads, 0 receipts).
        let served_memory = if !payload.is_welcome() && input_taint.allows_team_memory() {
            serving::serve_with_stats(
                &self.pool,
                &self.config.memory,
                &self.embed,
                self.config.utc_offset_minutes,
                job.workspace_id,
                run_id,
                payload.channel_id,
                payload
                    .recent_messages
                    .iter()
                    .filter_map(|message| message.seq)
                    .min(),
            )
            .await
        } else {
            serving::ServedMemory {
                block: None,
                digest_count: 0,
                digest_chars: 0,
                item_count: 0,
                item_chars: 0,
            }
        };
        // #4820 C2a — the co-hosted Hermes' picture tool reads its source through `image_url`, so a turn
        // whose trigger message carries the requester's own photo hands it one short-lived, single-use
        // address of that photo (nothing else, no other id). Minted here, per turn, and never stored in
        // the payload: the token must not ride the outbox. A database error is transient — the turn is
        // retried rather than run without the photo it was asked about.
        let self_media_line = if cohosted_pin && !payload.is_welcome() && !input_taint.is_tainted()
        {
            match self
                .self_media_line(job.workspace_id, payload.agent_member_id, run_id)
                .await
            {
                Ok(line) => line,
                Err(error) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("self media address not minted: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            }
        } else {
            None
        };
        // #8092 — last, right before the request is built from it: the window as it is now. A failed read is tried
        // again, never answered from the window as it was.
        if let Err(error) = context_refresh::refresh_recent_messages(
            &self.pool,
            job.workspace_id,
            locked_agent_member_id,
            &mut payload,
        )
        .await
        {
            return self
                .settle_retryable(
                    &job,
                    &format!("context refresh failed: {error}"),
                    &transport.endpoint,
                )
                .await;
        }
        let assembled = assemble(
            &payload.recent_messages,
            payload.agent_member_id,
            payload.trigger_message_id,
            &payload.prompt,
            payload.system_prompt.as_deref(),
            context::SystemBlocks {
                now: Some(now_context.as_str()),
                // #1454 — the only thing that makes a completion report
                // possible. A model that was never told the protocol never
                // writes a fence, and this whole producer stays a path nothing
                // walks. #1466 put that behind an operator switch
                // (`AGENT_REPORT_PROTOCOL_ENABLED`, default on): opting out
                // yields `None` here, which is the pre-#1454 context byte for
                // byte rather than a turn carrying an emptied block.
                report_protocol: (!payload.is_welcome())
                    .then(|| self.config.report_protocol_block())
                    .flatten(),
                card_suggest: momo_agent::card_suggest::card_suggest_directive(&momo_tools),
                messenger_map: guide_rule.as_deref(),
                // #3169 — the rule and the `#number` handles ride together with the tool, or not at all.
                memory_suggest: momo_agent::memory_suggest::directive(&momo_tools),
                cite_seq: momo_agent::memory_suggest::is_offered(&momo_tools),
                self_media: self_media_line.as_deref(),
                // #4820 C2b 2부 (G6): the door's instruction rides a door turn and no other.
                hosted_expression: door_turn.map(hosted_door::DoorTurn::directive),
                memory: served_memory.block.as_deref(),
            },
            self.config.max_context_chars,
        );
        if assembled.dropped_count > 0 {
            // Count only — never log message bodies (redaction, L4 §7).
            tracing::info!(
                run_id = %run_id,
                dropped_count = assembled.dropped_count,
                max_chars = self.config.max_context_chars,
                "context window trimmed to budget"
            );
        }

        let window_message_count = assembled.window_message_count;
        let dropped_turn_count = assembled.dropped_count;

        // #7380 (ADR-0196 증보 불변식 3): record every message riding the conversation window
        // before the request leaves the worker. A recording failure stops the turn before the
        // provider is called so no unrecorded window text can enter the model request.
        if !assembled.included_message_ids.is_empty() {
            if let Err(error) = serving::record_window_reads(
                &self.pool,
                &self.config.memory,
                job.workspace_id,
                run_id,
                &assembled.included_message_ids,
            )
            .await
            {
                tracing::warn!(
                    run_id = %run_id,
                    error = %error,
                    "run read-scope window record failed; retrying before calling provider"
                );
                return self
                    .settle_retryable(
                        &job,
                        &format!("run read-scope window record failed: {error}"),
                        &transport.endpoint,
                    )
                    .await;
            }
        }

        let mut messages = assembled.messages;
        if let Some(note) = &resumed_tool_note {
            // The tool's own words, handed back as the last thing the model saw.
            // A `user` turn rather than a bespoke `tool` role because this
            // worker's transcript vocabulary is system/user/assistant, and the
            // Responses wire maps a `tool` role to nothing at all.
            messages.push(provider::ChatMessage::user(note.clone()));
        }
        let context_chars: usize = if resumed_tool_note.is_some() {
            messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum()
        } else {
            assembled.context_chars
        };
        let stats_base = TurnStatsBase {
            window_message_count,
            dropped_turn_count,
            context_chars,
            digest_count: served_memory.digest_count,
            digest_chars: served_memory.digest_chars,
            item_count: served_memory.item_count,
            item_chars: served_memory.item_chars,
        };

        let request = match build_turn_chat_request(
            &payload,
            pinned_route.map(|route| route.provider),
            &self.config.default_model,
            self.config.max_output_tokens,
            messages,
            momo_tools,
            shared_runner_allowed_models.as_deref(),
        ) {
            Ok(request) => request,
            Err(code) => {
                return self
                    .close_failed_run(&job, run_id, "shared runner model not allowed", code)
                    .await;
            }
        };

        *next = Some(Box::new(AssembledTurn {
            job,
            payload,
            run_id,
            read_floor_snapshot,
            owner_key_turn,
            pinned,
            is_shared_runner_profile,
            cohosted_pin,
            owner_key_holder,
            turn_purpose,
            transport,
            quoted_message_id,
            answer_root_id,
            started_address,
            door_turn,
            private_tools_offered,
            self_media_line,
            stats_base,
            request,
            refreshed_this_turn,
            hermes_place,
        }));
        Settlement::Skipped
    }

    async fn run_assembled_turn_loop(
        &self,
        turn: AssembledTurn,
        next: &mut Option<Box<CompletedTurn>>,
    ) -> Settlement {
        let AssembledTurn {
            job,
            mut payload,
            run_id,
            read_floor_snapshot,
            owner_key_turn,
            pinned,
            is_shared_runner_profile,
            cohosted_pin,
            owner_key_holder,
            turn_purpose,
            mut transport,
            quoted_message_id,
            answer_root_id,
            started_address,
            door_turn,
            private_tools_offered,
            self_media_line,
            stats_base,
            mut request,
            mut refreshed_this_turn,
            // kept until this function is over: the model is not asked again after it
            hermes_place: _hermes_place,
        } = turn;
        let build_run_stats =
            |memory_tool_call_count: usize| stats_base.build(memory_tool_call_count);

        // #7388 — built-in agent private-tool loop (ADR-0196 증보 2026-12-02 ·
        // ADR-0229 D3). Only private-lane tool calls loop within this run;
        // ordinary tools, approvals, and co-hosted Hermes take the single-call
        // path unchanged. Tool results stay strictly in memory (`request.messages`)
        // so retries start over cleanly and zero tool output is persisted.
        let turn_started = Instant::now();
        let turn_deadline = self.config.request_timeout;
        let loop_token_cap = self.config.private_tool_loop_max_tokens;
        let mut loop_usage = private_tools::LoopUsage::default();
        let mut loop_searches: i32 = 0;
        let mut private_calls_used: usize = 0;
        let mut memory_tool_calls: usize = 0;
        let mut cumulative_result_chars: usize = 0;
        let mut used_private_tool = false;
        // ADR-0230 증보 2026-12-30: whether the guide was looked at, and whether this turn was told there is no more of it.
        let guide_served = request
            .momo_tools
            .iter()
            .any(|tool| map_tools::is_map_tool(tool.name));
        let mut used_guide = false;
        let mut guide_closed = false;
        let mut cap_notice_sent = false;
        let mut iteration: usize = 0;
        let mut live_key_job_state = live_key_failover::LiveKeyJobState::default();
        let live_key_pin_ctx = if owner_key_turn {
            owner_key_holder
                .zip(transport.key_ref_id)
                .map(|(owner_member_id, key_ref_id)| {
                    live_key_failover::LiveKeyPinContext::LegacyPersonalAssigned {
                        owner_member_id,
                        key_ref_id,
                    }
                })
        } else if !pinned {
            Some(live_key_failover::LiveKeyPinContext::NotPinned)
        } else if !cohosted_pin {
            transport.key_ref_id.map(|key_ref_id| {
                live_key_failover::LiveKeyPinContext::PinnedTeamLink { key_ref_id }
            })
        } else {
            None
        };

        // #8099: the next key may have to answer this. What an app gave, or a tool has done, stays with the key it was for.
        let mut moved = false;
        if transport.relay.is_some()
            && self
                .detect_app_content_read(job.workspace_id, &payload)
                .await
                .unwrap_or(true)
        {
            if let Some(relay) = transport.relay.as_mut() {
                relay.lock();
            }
        }

        let completion = loop {
            if iteration > 0 {
                // Re-check wall-clock deadline and DB liveness (cancelled /
                // timed_out / deadline_at) before issuing any subsequent model
                // call: a cancelled or timed-out run makes zero further calls.
                if turn_started.elapsed() >= turn_deadline {
                    return self
                        .close_timed_out_run(&job, run_id, "private tool loop time cap reached")
                        .await;
                }
                match self.check_run_liveness(job.workspace_id, run_id).await {
                    Ok(RunLiveness::Live) => {}
                    Ok(RunLiveness::Cancelled) => {
                        self.settle_done(&job, Some(SUPPRESSED_RUN_CANCELLED)).await;
                        return Settlement::Skipped;
                    }
                    Ok(RunLiveness::TimedOut { mark_row }) => {
                        if mark_row {
                            return self
                                .close_timed_out_run(&job, run_id, "run deadline reached")
                                .await;
                        }
                        self.settle_done(&job, Some(SUPPRESSED_RUN_TIMED_OUT)).await;
                        return Settlement::Skipped;
                    }
                    Err(error) => {
                        return self
                            .settle_retryable(
                                &job,
                                &format!("run liveness check failed: {error}"),
                                &transport.endpoint,
                            )
                            .await;
                    }
                }
                if transport.needs_refresh(now_ms()) && !refreshed_this_turn {
                    if let Err(error) = self.refresh_and_reseal(&mut transport).await {
                        return self
                            .settle_refresh_failure(&job, &payload, run_id, &error, &transport)
                            .await;
                    }
                    refreshed_this_turn = true;
                }
            }

            // goal SRV-B3e + #1161: the turn streams into a pump that, once per
            // window, grows the durable answer and publishes one coalesced
            // `agent.partial` beside it. The sink is handed to the provider;
            // everything about batching, transactions and failure belongs to the
            // pump (see `partial`'s module header).
            //
            // The message the pump grows is the message `commit_turn` finishes:
            // both present `client_msg_id = run_id`, so the commit's `send` returns
            // this row instead of opening a second answer. That is the whole join —
            // there is no handle passed back, and nothing to keep in sync.
            //
            // #4820 C2b 2부: a **door turn is not streamed**. Hermes turns a `MEDIA:` line into the picture
            // only in a final, non-streamed answer, and the one answer is taken apart by the door
            // (`hosted_door`) before any of it may be committed — so there is no pump, no streamed message and
            // no slice for a picture's MiB to ride.
            //
            // #7388: a run that offers or has used built-in private tools is
            // also **not streamed** so the final answer is buffered in full and
            // published once at `commit_turn` (allowing the follow-up pre-publish
            // re-check to withhold the reply before any byte reaches the channel).
            // ADR-0229 D1-8 · R18 (#7658) — re-verify the agent was not archived
            // right before calling the model provider (0 model calls while archived).
            match self.agent_archived(&job, &payload).await {
                Ok(false) => {}
                Ok(true) => return self.settle_agent_archived(&job, &payload).await,
                Err(error) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("agent-archived pre-model check: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            }

            // ADR-0228 D3 · 로5 (#7790) — re-verify channel archive/readability, run deadline,
            // teammate-call revocation, and live personal/pinned key binding right before send
            // (0 outbound sends and 0 channel writes if revoked).
            let expected_owner_key_id = if owner_key_turn {
                transport.key_ref_id
            } else {
                None
            };
            let expected_pinned_team_key_id = if pinned && !cohosted_pin {
                transport.key_ref_id
            } else {
                None
            };
            match Box::pin(self.reverify_pre_send_guard(
                job.workspace_id,
                started_address.channel_id,
                started_address.agent_member_id,
                run_id,
                payload.approved_by.or(payload.author_member_id),
                payload.is_welcome(),
                expected_owner_key_id,
                expected_pinned_team_key_id,
            ))
            .await
            {
                Ok(live_key_failover::PreSendGuardVerdict::Allowed) => {}
                Ok(live_key_failover::PreSendGuardVerdict::SilentStop(reason)) => {
                    return self.close_failed_run(&job, run_id, reason, reason).await;
                }
                Err(error) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("pre-send entitlement check: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            }

            // #7794 AC4 — re-verify active membership if the channel became private before
            // calling the model provider (0 transmissions after membership revocation).
            match self
                .private_channel_membership_missing(&job, &payload)
                .await
            {
                Ok(false) => {}
                Ok(true) => {
                    return self
                        .settle_private_channel_access_revoked(&job, &payload)
                        .await;
                }
                Err(error) => {
                    return self
                        .settle_retryable(
                            &job,
                            &format!("private-channel pre-model check: {error}"),
                            &transport.endpoint,
                        )
                        .await;
                }
            }

            // The rule of the guide goes with its tools, whoever took them away.
            if guide_served
                && !(request.momo_tools.iter()).any(|tool| map_tools::is_map_tool(tool.name))
            {
                request.messages.retain(|message| {
                    message.role != "system" || !map_tools::is_prompt_line(&message.content)
                });
            }
            // What a model said before it looked at the guide may be in the channel already. The answer after it is written
            // over that in one piece, as after a refreshed login.
            let no_stream =
                door_turn.is_some() || used_private_tool || private_tools_offered || used_guide;
            if door_turn.is_some() {
                seats::may_have_drawn();
            }
            let prompt_chars: usize = request
                .messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum();

            // #7443 (아17) · #7790 (로5): when `OORT_LIVE_KEY_FAILOVER_ENABLED=true`, route
            // DB-backed team, pinned-team-link, and personal-assigned-key calls through shared
            // entitlement evaluation, ledger reservation, settlement/release, and confirmed
            // pre-execution failover (max 1 alternate send; 0 fallback for pinned/personal).
            let use_live_key_failover = self.config.live_key_failover_enabled
                && !transport.is_oauth()
                && transport.key_ref_id.is_some()
                && live_key_pin_ctx.is_some();

            // #7794 (ADR-0228 D3·D4) — re-verify workspace team key purpose, revocation,
            // allowed models, and direct-URL pricing immediately before outbound model calls:
            // * When live key failover is off (default):
            //   - iteration == 0: re-resolve against the model the turn asks for.
            //   - iteration > 0: re-verify the already-selected workspace key (`transport.key_ref_id`).
            // * When live key failover is on AND this is a continuation call (`iteration > 0` or
            //   `used_private_tool`) on a workspace team key: still re-verify the exact prior
            //   workspace key so mid-job revocation or purpose disabling stops with 0 additional
            //   transmissions instead of silently switching to another key.
            let check_ws_team_pre_send = !owner_key_turn
                && !pinned
                && (!use_live_key_failover
                    || ((iteration > 0 || used_private_tool)
                        && transport.endpoint.source == momo_settings::WORKSPACE_TEAM_KEY_SOURCE));
            if check_ws_team_pre_send {
                let pre_send = if iteration == 0 && !used_private_tool {
                    Box::pin(self.resolve_workspace_team_transport_for_purpose(
                        job.workspace_id,
                        turn_purpose,
                        Some(&payload.model),
                    ))
                    .await
                } else if transport.endpoint.source == momo_settings::WORKSPACE_TEAM_KEY_SOURCE {
                    Box::pin(self.reverify_workspace_team_key_before_send(
                        job.workspace_id,
                        transport.key_ref_id,
                        turn_purpose,
                        &request.model,
                    ))
                    .await
                } else {
                    WorkspaceTeamTransport::NoWorkspaceKeys
                };
                match pre_send {
                    WorkspaceTeamTransport::Selected(fresh_transport) => {
                        // By now it may be another company's key, and a turn that asked for no model in
                        // particular is that company's default there (#8097).
                        let name = self.model_to_send(&fresh_transport.endpoint, &payload.model);
                        request.model.clone_from(&name);
                        payload.sent_model = Some(name);
                        transport = fresh_transport;
                    }
                    WorkspaceTeamTransport::Blocked(reason) => {
                        tracing::warn!(
                            outbox_id = job.id,
                            run_id = %run_id,
                            workspace_id = %job.workspace_id,
                            iteration,
                            reason,
                            "workspace team key pre-send re-check blocked call; 0 further transmissions"
                        );
                        let line = cometto::sleeping_line_for_source(
                            momo_settings::WORKSPACE_TEAM_KEY_SOURCE,
                        );
                        return self
                            .settle_provider_required(&job, &payload, run_id, line)
                            .await;
                    }
                    WorkspaceTeamTransport::ReadFailed(reason) => {
                        return self
                            .settle_retryable(
                                &job,
                                &format!("workspace team key pre-send check failed: {reason}"),
                                &transport.endpoint,
                            )
                            .await;
                    }
                    WorkspaceTeamTransport::NoWorkspaceKeys => {
                        if transport.endpoint.source == momo_settings::WORKSPACE_TEAM_KEY_SOURCE {
                            let line = cometto::sleeping_line_for_source(
                                momo_settings::WORKSPACE_TEAM_KEY_SOURCE,
                            );
                            return self
                                .settle_provider_required(&job, &payload, run_id, line)
                                .await;
                        }
                    }
                }
            }

            let completion = if use_live_key_failover {
                let pin_ctx = live_key_pin_ctx.expect("checked above");
                let call_seq = i32::try_from(iteration + 1).unwrap_or(i32::MAX);
                match Box::pin(self.execute_live_call_with_failover(
                    &job,
                    &payload,
                    run_id,
                    call_seq,
                    &transport,
                    &request,
                    prompt_chars,
                    no_stream,
                    started_address,
                    quoted_message_id,
                    answer_root_id,
                    turn_started,
                    turn_deadline,
                    iteration,
                    pin_ctx,
                    used_private_tool,
                    &mut live_key_job_state,
                    read_floor_snapshot,
                ))
                .await
                {
                    live_key_failover::LiveCallExecution::Succeeded {
                        completion,
                        used_transport,
                    } => {
                        transport = used_transport;
                        completion
                    }
                    live_key_failover::LiveCallExecution::EmptyCompletion { usage } => {
                        loop_usage.add(usage, prompt_chars);
                        self.note_spend(
                            &job,
                            &payload,
                            run_id,
                            loop_usage.total_usage(),
                            loop_searches,
                        );
                        return self.settle_silent_answer(&job, &payload, run_id).await;
                    }
                    live_key_failover::LiveCallExecution::LoopTimedOut => {
                        return self
                            .close_timed_out_run(&job, run_id, "private tool loop time cap reached")
                            .await;
                    }
                    live_key_failover::LiveCallExecution::StoppedBeforeSend {
                        reason,
                        endpoint,
                    } => {
                        return self
                            .settle_terminal_failure(&job, &payload, run_id, &reason, &endpoint)
                            .await;
                    }
                    live_key_failover::LiveCallExecution::EntitlementRevoked { reason } => {
                        return self.close_failed_run(&job, run_id, reason, reason).await;
                    }
                    live_key_failover::LiveCallExecution::ProviderFailed {
                        error,
                        reason,
                        endpoint,
                    } => {
                        tracing::warn!(
                            outbox_id = job.id,
                            run_id = %run_id,
                            endpoint = %endpoint.label(),
                            reason,
                            "provider call failed under live key failover policy"
                        );
                        let so_far = (loop_usage.total_usage(), loop_searches);
                        let sent = (&endpoint, &request, prompt_chars);
                        self.note_cut_off(&job, &payload, run_id, so_far, sent, &error);
                        if let Some(turn) = door_turn {
                            if let Some(settlement) = self
                                .hosted_door_provider_failed(
                                    turn, &job, &payload, run_id, &error, &reason, &endpoint,
                                )
                                .await
                            {
                                return settlement;
                            }
                        }
                        return self
                            .settle_terminal_failure(&job, &payload, run_id, &reason, &endpoint)
                            .await;
                    }
                }
            } else {
                // #7790 (로5): enforce the exact same model entitlement rule set (`allowed_models`,
                // `usage_flags`, `PerMember` reservation requirement, workspace/task caps, and
                // locked `FOR SHARE` revocation re-verification) even when live key failover is
                // off, with 0 ledger reservations.
                if !transport.is_oauth() {
                    let max_output_tokens = output_ceiling(
                        &transport.endpoint,
                        &request,
                        self.config.max_output_tokens,
                    )
                    .unsigned_abs();
                    match Box::pin(self.check_non_failover_pre_send_entitlement(
                        job.workspace_id,
                        started_address.channel_id,
                        started_address.agent_member_id,
                        run_id,
                        payload.approved_by.or(payload.author_member_id),
                        payload.is_welcome(),
                        &request.model,
                        max_output_tokens,
                        prompt_chars,
                        &transport,
                        live_key_pin_ctx,
                    ))
                    .await
                    {
                        Ok(live_key_failover::NonFailoverEntitlementVerdict::Allowed) => {}
                        Ok(
                            live_key_failover::NonFailoverEntitlementVerdict::EntitlementRevoked(
                                reason,
                            ),
                        ) => {
                            return self.close_failed_run(&job, run_id, reason, reason).await;
                        }
                        Ok(
                            live_key_failover::NonFailoverEntitlementVerdict::StoppedBeforeSend(
                                reason,
                            ),
                        ) => {
                            return self
                                .settle_terminal_failure(
                                    &job,
                                    &payload,
                                    run_id,
                                    &reason,
                                    &transport.endpoint,
                                )
                                .await;
                        }
                        Err(error) => {
                            return self
                                .settle_retryable(
                                    &job,
                                    &format!("pre-send entitlement check: {error}"),
                                    &transport.endpoint,
                                )
                                .await;
                        }
                    }
                }
                let mut sink = None;
                let mut pump = None;
                let signs = key_relay::Signs::of(&transport);
                // An answer another key could still give is waited for half the time if nothing of it comes, where a wire
                // shows that it does.
                let patience = transport
                    .relay
                    .as_ref()
                    .filter(|relay| {
                        iteration == 0
                            && !moved
                            && job.attempts <= 1
                            && relay.could_move_on()
                            && transport.endpoint.wire == ProviderWire::AnthropicMessages
                    })
                    .map(|_| turn_deadline / 2);
                // All the keys share the one time of an answer.
                let cut = moved.then(|| turn_deadline.saturating_sub(turn_started.elapsed()));
                let mut attempt = if no_stream {
                    if iteration > 0 {
                        let remaining = turn_deadline.saturating_sub(turn_started.elapsed());
                        let ask = self.provider.complete(&transport.endpoint, &request);
                        let ask = key_relay::watched(&signs, ask);
                        match tokio::time::timeout(remaining, ask).await {
                            Ok(result) => result,
                            Err(_) => {
                                return self
                                    .close_timed_out_run(
                                        &job,
                                        run_id,
                                        "private tool loop time cap reached",
                                    )
                                    .await;
                            }
                        }
                    } else {
                        let ask = self.provider.complete(&transport.endpoint, &request);
                        key_relay::within(cut, key_relay::watched_for(&signs, patience, ask)).await
                    }
                } else {
                    let (delta_sink, deltas) = partial::delta_channel();
                    let answer = stream::MessageStream::with_read_floor(
                        self.pool.clone(),
                        job.workspace_id,
                        payload.channel_id,
                        payload.agent_member_id,
                        run_id,
                        quoted_message_id,
                        // #4622 — where the answer is *created*: inside the thread the request
                        // was made in, or in the main flow when it was made there.
                        answer_root_id,
                        // The turn's self-description rides the first slice, because the
                        // commit's deduped `send` cannot supply it later (stream rule 4).
                        success_props(&payload, run_id),
                        read_floor_snapshot,
                        self.config.channel_access_layer_enabled,
                    )
                    .held_by(&job);
                    pump = Some(partial::Pump::start(
                        self.pool.clone(),
                        started_address,
                        deltas,
                        partial::PARTIAL_WINDOW,
                        answer,
                    ));
                    let ask = (self.provider).complete_streaming(
                        &transport.endpoint,
                        &request,
                        &delta_sink,
                    );
                    let attempt =
                        key_relay::within(cut, key_relay::watched_for(&signs, patience, ask)).await;
                    sink = Some(delta_sink);
                    attempt
                };

                // A rejection on a token whose deadline still looked fine means the
                // provider retired it early — revoked, rotated elsewhere, or our clock
                // disagreed. Refresh and replay **at most once per turn**, and never
                // after the pre-flight refresh already ran: a token minted seconds ago
                // and rejected anyway is not an expiry problem, so spending a second
                // rotation on it would burn the subscription's budget to arrive at the
                // same 401. The rejection is reported instead, which is the honest answer.
                if transport.is_oauth() && !refreshed_this_turn && is_auth_rejection(&attempt) {
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        "provider rejected the oauth access token; refreshing once and replaying"
                    );
                    match self.refresh_and_reseal(&mut transport).await {
                        // Replayed WITHOUT the sink. The first attempt's slices are
                        // already on the rail — and, since #1161, in the channel — and
                        // streaming the same answer twice would make a reader watch it
                        // be typed out, erased and typed again. The retry's text is
                        // still what lands: `body` is absolute, so the closing slice in
                        // `commit_turn` re-states the replayed answer over whatever the
                        // first attempt had grown.
                        Ok(()) => {
                            refreshed_this_turn = true;
                            attempt = if iteration > 0 {
                                let remaining =
                                    turn_deadline.saturating_sub(turn_started.elapsed());
                                match tokio::time::timeout(
                                    remaining,
                                    self.provider.complete(&transport.endpoint, &request),
                                )
                                .await
                                {
                                    Ok(result) => result,
                                    Err(_) => {
                                        drop(sink);
                                        if let Some(pump) = pump {
                                            pump.finish().await;
                                        }
                                        return self
                                            .close_timed_out_run(
                                                &job,
                                                run_id,
                                                "private tool loop time cap reached",
                                            )
                                            .await;
                                    }
                                }
                            } else {
                                self.provider.complete(&transport.endpoint, &request).await
                            };
                        }
                        Err(error) => {
                            return self
                                .settle_refresh_failure(&job, &payload, run_id, &error, &transport)
                                .await
                        }
                    }
                }

                // The sink is dropped BEFORE the pump is awaited: closing the channel
                // is what tells the pump the stream is over and to flush its tail.
                drop(sink);
                let pumped = match pump {
                    Some(pump) => pump.finish().await,
                    None => Default::default(),
                };
                if pumped.frames > 0 || pumped.slices > 0 {
                    tracing::debug!(
                        run_id = %run_id,
                        streamed_frames = pumped.frames,
                        streamed_slices = pumped.slices,
                        "turn streamed"
                    );
                }

                match attempt {
                    // goal SRV-T1 narrows this arm by one word: no text **and no tool
                    // calls**. A turn that only asks to run something is the normal
                    // shape of a tool call, and before the tool channel existed this
                    // check reported it as a provider outage.
                    Ok(completion)
                        if completion.text.trim().is_empty()
                            && completion.tool_calls.is_empty() =>
                    {
                        // An empty answer is billed like any other.
                        loop_usage.add(completion.usage, prompt_chars);
                        loop_searches += completion.web_search_requests.max(0);
                        self.note_spend(
                            &job,
                            &payload,
                            run_id,
                            loop_usage.total_usage(),
                            loop_searches,
                        );
                        return self.settle_silent_answer(&job, &payload, run_id).await;
                    }
                    Ok(completion) => {
                        self.relay_answered(job.workspace_id, &mut transport).await;
                        completion
                    }
                    Err(error) => {
                        let standing = key_relay::Standing {
                            workspace_id: job.workspace_id,
                            run_id: Some(run_id),
                            requester: payload.author_member_id,
                            left: turn_deadline.saturating_sub(turn_started.elapsed()),
                            images: false,
                            first_try: job.attempts <= 1,
                            waited: false,
                            same_company: false,
                            again: None,
                        };
                        let sent_to = transport.endpoint.clone();
                        let next = self.relay_next(&mut transport, Some(&error), &signs, standing);
                        if let Some(model) = Box::pin(next).await {
                            if matches!(error, ProviderError::TimedOut(_)) {
                                // It may have been paid for, and nobody said how much.
                                let ceiling = output_ceiling(
                                    &sent_to,
                                    &request,
                                    self.config.max_output_tokens,
                                );
                                loop_usage.add(
                                    Some(key_relay::lost_call(prompt_chars, ceiling)),
                                    prompt_chars,
                                );
                            }
                            request.model.clone_from(&model);
                            payload.sent_model = Some(model);
                            payload.model_swap = transport.model_swap();
                            moved = true;
                            continue;
                        }
                        let reason = redact_secrets(&error.to_string(), &transport.endpoint.bearer);
                        tracing::warn!(
                            outbox_id = job.id,
                            run_id = %run_id,
                            endpoint = %transport.endpoint.label(),
                            retryable = error.is_retryable(),
                            reason,
                            "provider call failed"
                        );
                        let so_far = (loop_usage.total_usage(), loop_searches);
                        let sent = (&transport.endpoint, &request, prompt_chars);
                        self.note_cut_off(&job, &payload, run_id, so_far, sent, &error);
                        // #4820 C2b review (High-1, Medium-2): a door turn's over-long answer and its
                        // deadline are the door's to settle (a closed card, a capped number of attempts);
                        // every other failure — of a door turn or of any other — is settled below as ever.
                        if let Some(turn) = door_turn {
                            if let Some(settlement) = self
                                .hosted_door_provider_failed(
                                    turn,
                                    &job,
                                    &payload,
                                    run_id,
                                    &error,
                                    &reason,
                                    &transport.endpoint,
                                )
                                .await
                            {
                                return settlement;
                            }
                        }
                        if error.is_retryable() {
                            return self
                                .settle_retryable(&job, &reason, &transport.endpoint)
                                .await;
                        }
                        return self
                            .settle_terminal_failure(
                                &job,
                                &payload,
                                run_id,
                                &reason,
                                &transport.endpoint,
                            )
                            .await;
                    }
                }
            };

            loop_usage.add(completion.usage, prompt_chars);
            loop_searches += completion.web_search_requests.max(0);
            self.note_spend(
                &job,
                &payload,
                run_id,
                loop_usage.total_usage(),
                loop_searches,
            );

            // goal SRV-T1 — the producer. A turn that asked for a tool does not
            // write a text answer; it records the call, and either parks on a human
            // or runs it. Only the first tool call in one response is served.
            let Some(call) = completion.tool_calls.first().cloned() else {
                break completion;
            };

            if payload.is_welcome() {
                return self
                    .settle_terminal_failure(
                        &job,
                        &payload,
                        run_id,
                        "unexpected tool call on a welcome",
                        &transport.endpoint,
                    )
                    .await;
            }

            // ADR-0228 D2 · 로8 (#7791): layer-2 defence on shared-runner personal profiles —
            // refuse every tool/code/personal-app call before execution or approval-card creation.
            if let Some(refusal_body) =
                shared_runner_turn_tool_refusal_body(is_shared_runner_profile, &call.name)
            {
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    tool = %call.name,
                    "shared-runner personal profile refused tool call"
                );
                self.record_run_stats_best_effort(
                    job.workspace_id,
                    run_id,
                    &build_run_stats(memory_tool_calls),
                )
                .await;
                return self
                    .finish_tool_turn(
                        &job,
                        &payload,
                        run_id,
                        refusal_body,
                        read_floor_snapshot,
                        None,
                    )
                    .await;
            }

            // ADR-0235 D8 · ADR-0162 증보 10 (#7755): layer-2 defence on signal runs — even if
            // the model emits a call to any tool outside the closed list, refuse before either the
            // private lane or the public tool lane runs (0 executions, 0 approval cards).
            if let Some(refusal_body) = signal_turn_tool_refusal_body(&payload, &call.name) {
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    tool = %call.name,
                    "signal run refused tool call outside closed list"
                );
                self.record_run_stats_best_effort(
                    job.workspace_id,
                    run_id,
                    &build_run_stats(memory_tool_calls),
                )
                .await;
                return self
                    .finish_tool_turn(
                        &job,
                        &payload,
                        run_id,
                        refusal_body,
                        read_floor_snapshot,
                        None,
                    )
                    .await;
            }

            // ADR-0230 증보 2026-12-30 (#8097): a look at the product's own guide. It writes no line and needs nobody's
            // word, and nothing a person wrote is in what it gives, so the turn's other tools stay as they were. After a
            // private tool it is one more tool that is not offered (guard 2 below).
            if let Some(tool) =
                map_tools::canonical(&call.name).filter(|_| guide_served && !used_private_tool)
            {
                if guide_closed {
                    self.record_run_stats_best_effort(
                        job.workspace_id,
                        run_id,
                        &build_run_stats(memory_tool_calls),
                    )
                    .await;
                    return self
                        .finish_tool_turn(
                            &job,
                            &payload,
                            run_id,
                            map_look::NO_MORE_REPLY,
                            read_floor_snapshot,
                            None,
                        )
                        .await;
                }
                if loop_usage.budget_tokens() >= loop_token_cap {
                    let reason = "private tool loop token cap reached";
                    return self.close_failed_run_with_usage(&job, run_id, reason).await;
                }
                if turn_started.elapsed() >= turn_deadline {
                    let reason = "private tool loop time cap reached";
                    return self.close_timed_out_run(&job, run_id, reason).await;
                }
                match self.check_run_liveness(job.workspace_id, run_id).await {
                    Ok(RunLiveness::Live) => {}
                    Ok(RunLiveness::Cancelled) => {
                        self.settle_done(&job, Some(SUPPRESSED_RUN_CANCELLED)).await;
                        return Settlement::Skipped;
                    }
                    Ok(RunLiveness::TimedOut { mark_row: true }) => {
                        return self
                            .close_timed_out_run(&job, run_id, "run deadline reached")
                            .await;
                    }
                    Ok(RunLiveness::TimedOut { mark_row: false }) => {
                        self.settle_done(&job, Some(SUPPRESSED_RUN_TIMED_OUT)).await;
                        return Settlement::Skipped;
                    }
                    Err(error) => {
                        let reason = format!("run liveness check failed: {error}");
                        return self
                            .settle_retryable(&job, &reason, &transport.endpoint)
                            .await;
                    }
                }
                match self.agent_archived(&job, &payload).await {
                    Ok(false) => {}
                    Ok(true) => return self.settle_agent_archived(&job, &payload).await,
                    Err(error) => {
                        let reason = format!("agent-archived pre-tool check: {error}");
                        return self
                            .settle_retryable(&job, &reason, &transport.endpoint)
                            .await;
                    }
                }
                let (ws, agent) = (job.workspace_id, payload.agent_member_id);
                let args = call.arguments_json();
                let reply = match self.map_answer(ws, run_id, agent, tool, args).await {
                    Ok(reply) => reply,
                    Err(error) => {
                        let reason = format!("messenger map look failed: {error}");
                        return self
                            .settle_retryable(&job, &reason, &transport.endpoint)
                            .await;
                    }
                };
                used_guide = true;
                if !reply.more {
                    guide_closed = true;
                    request
                        .momo_tools
                        .retain(|def| !map_tools::is_map_tool(def.name));
                }
                request.messages.push(ChatMessage {
                    role: "assistant".to_string(),
                    content: format!("(안내 도구 호출: {tool})"),
                });
                request
                    .messages
                    .push(ChatMessage::user(reply.for_model(tool)));
                iteration += 1;
                continue;
            }

            // #7379 + #7388 + #7394: private tools take a dedicated lane BEFORE
            // the `toolcall` rail frame and BEFORE `record_tool_call` so zero
            // channel messages, zero broadcast outbox rows, zero realtime
            // frames, and zero approval cards are ever created for them.
            // Co-hosted Hermes calls to private tools are also trapped here and
            // refused with zero bytes rather than falling into the public lane.
            if self.private_tools.is_private(&call.name) {
                used_private_tool = true;
                // Guard 1: from here on every later model request offers only
                // private tools, so a private result cannot be carried into an
                // ordinary tool's arguments (which would write channel text).
                request
                    .momo_tools
                    .retain(|def| self.private_tools.is_private(def.name));

                // Token cap check before executing another private tool or
                // making another model call.
                if loop_usage.budget_tokens() >= loop_token_cap {
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        used_tokens = loop_usage.budget_tokens(),
                        token_cap = loop_token_cap,
                        "private tool loop token cap reached"
                    );
                    let reason = "private tool loop token cap reached";
                    return self.close_failed_run_with_usage(&job, run_id, reason).await;
                }

                // Wall-clock deadline check before executing the private tool.
                if turn_started.elapsed() >= turn_deadline {
                    return self
                        .close_timed_out_run(&job, run_id, "private tool loop time cap reached")
                        .await;
                }

                // DB liveness check (cancelled / timed_out / deadline_at) before
                // executing the private tool.
                match self.check_run_liveness(job.workspace_id, run_id).await {
                    Ok(RunLiveness::Live) => {}
                    Ok(RunLiveness::Cancelled) => {
                        self.settle_done(&job, Some(SUPPRESSED_RUN_CANCELLED)).await;
                        return Settlement::Skipped;
                    }
                    Ok(RunLiveness::TimedOut { mark_row }) => {
                        if mark_row {
                            return self
                                .close_timed_out_run(&job, run_id, "run deadline reached")
                                .await;
                        }
                        self.settle_done(&job, Some(SUPPRESSED_RUN_TIMED_OUT)).await;
                        return Settlement::Skipped;
                    }
                    Err(error) => {
                        return self
                            .settle_retryable(
                                &job,
                                &format!("run liveness check failed: {error}"),
                                &transport.endpoint,
                            )
                            .await;
                    }
                }

                let canonical_name = self
                    .private_tools
                    .canonical_name(&call.name)
                    .expect("is_private returned true");

                // Per-run call count cap (3) and cumulative result char cap
                // (6,000): the 4th call (or any call after 6,000 chars) is NOT
                // executed; the model receives "더 부를 수 없음" and moves on to
                // its final answer.
                if private_calls_used >= PRIVATE_TOOL_MAX_CALLS
                    || cumulative_result_chars >= PRIVATE_TOOL_RESULT_TOTAL_MAX_CHARS
                {
                    if cap_notice_sent {
                        // Model ignored the cap refusal and issued yet another
                        // private tool call: stop the loop cleanly.
                        self.record_run_stats_best_effort(
                            job.workspace_id,
                            run_id,
                            &build_run_stats(memory_tool_calls),
                        )
                        .await;
                        return self
                            .finish_tool_turn(
                                &job,
                                &payload,
                                run_id,
                                PRIVATE_TOOL_TURN_FALLBACK_REPLY,
                                read_floor_snapshot,
                                None,
                            )
                            .await;
                    }
                    cap_notice_sent = true;
                    request
                        .momo_tools
                        .retain(|def| !self.private_tools.is_private(def.name));
                    let notice = if private_calls_used >= PRIVATE_TOOL_MAX_CALLS {
                        PRIVATE_TOOL_CALL_CAP_NOTICE
                    } else {
                        PRIVATE_TOOL_CHARS_CAP_NOTICE
                    };
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        tool = canonical_name,
                        private_calls_used,
                        cumulative_result_chars,
                        "private tool call refused by loop cap"
                    );
                    request.messages.push(ChatMessage {
                        role: "assistant".to_string(),
                        content: private_tools::format_private_tool_assistant_turn(canonical_name),
                    });
                    request.messages.push(ChatMessage::user(
                        private_tools::format_private_tool_cap_refusal_turn(canonical_name, notice),
                    ));
                    iteration += 1;
                    continue;
                }

                let tool_call = ToolCall {
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    arguments: call.arguments_json(),
                };
                let context = private_tools::PrivateToolContext {
                    workspace_id: job.workspace_id,
                    run_id,
                    channel_id: payload.channel_id,
                    agent_member_id: payload.agent_member_id,
                };
                // ADR-0229 D1-8 · R18 (#7658) — re-verify the agent was not archived
                // before executing any tool call (0 tool/app calls while archived).
                match self.agent_archived(&job, &payload).await {
                    Ok(false) => {}
                    Ok(true) => return self.settle_agent_archived(&job, &payload).await,
                    Err(error) => {
                        return self
                            .settle_retryable(
                                &job,
                                &format!("agent-archived pre-tool check: {error}"),
                                &transport.endpoint,
                            )
                            .await;
                    }
                }

                let enabled_names = payload.enabled_tool_names();
                let step_ceiling = self.config.a2a.clamped().max_steps;
                let disposition = match private_tools::execute_private_tool_call_with_options(
                    &self.pool,
                    &self.private_tools,
                    &context,
                    &tool_call,
                    &enabled_names,
                    step_ceiling,
                    self.private_tool_call_options(cohosted_pin),
                )
                .await
                {
                    Ok(disposition) => disposition,
                    Err(_) => {
                        // The retry reason is persisted in the outbox. Database diagnostics
                        // may include private parameters or row data.
                        let reason = "private tool call failed";
                        tracing::error!(
                            outbox_id = job.id,
                            run_id = %run_id,
                            reason,
                            "private tool call failed"
                        );
                        return self
                            .settle_retryable(&job, reason, &transport.endpoint)
                            .await;
                    }
                };

                // Redaction invariant (#7379): log only canonical tool name,
                // closed ledger code, and duration — never arguments, output,
                // raw model-provided name, or call_id.
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    tool = disposition.canonical_name(),
                    code = disposition.code(),
                    duration_ms = disposition.duration_ms(),
                    "private tool call handled"
                );

                match disposition {
                    private_tools::PrivateToolCallDisposition::StepExhausted { .. } => {
                        let reason = "tool step cap reached";
                        return self.close_failed_run_with_usage(&job, run_id, reason).await;
                    }
                    private_tools::PrivateToolCallDisposition::NotEnabled {
                        canonical_name,
                        ..
                    } => {
                        private_calls_used += 1;
                        if private_calls_used >= PRIVATE_TOOL_MAX_CALLS {
                            request
                                .momo_tools
                                .retain(|def| !self.private_tools.is_private(def.name));
                        }
                        request.messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: private_tools::format_private_tool_assistant_turn(
                                canonical_name,
                            ),
                        });
                        request.messages.push(ChatMessage::user(
                            private_tools::format_private_tool_not_enabled_turn(canonical_name),
                        ));
                    }
                    private_tools::PrivateToolCallDisposition::NotAuthorized {
                        canonical_name,
                        ..
                    } => {
                        private_calls_used += 1;
                        request
                            .momo_tools
                            .retain(|def| !self.private_tools.is_memory_read_tool(def.name));
                        if private_calls_used >= PRIVATE_TOOL_MAX_CALLS {
                            request
                                .momo_tools
                                .retain(|def| !self.private_tools.is_private(def.name));
                        }
                        request.messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: private_tools::format_private_tool_assistant_turn(
                                canonical_name,
                            ),
                        });
                        request.messages.push(ChatMessage::user(
                            private_tools::format_private_tool_not_authorized_turn(canonical_name),
                        ));
                    }
                    private_tools::PrivateToolCallDisposition::Executed {
                        canonical_name,
                        result,
                        code,
                        ..
                    } => {
                        private_calls_used += 1;
                        memory_tool_calls += 1;
                        let remaining = PRIVATE_TOOL_RESULT_TOTAL_MAX_CHARS
                            .saturating_sub(cumulative_result_chars);
                        let (clipped, was_clipped) =
                            private_tools::clip_chars(&result.output, remaining);
                        cumulative_result_chars += clipped.chars().count();
                        let budget_exhausted = was_clipped
                            || cumulative_result_chars >= PRIVATE_TOOL_RESULT_TOTAL_MAX_CHARS;
                        if private_calls_used >= PRIVATE_TOOL_MAX_CALLS || budget_exhausted {
                            request
                                .momo_tools
                                .retain(|def| !self.private_tools.is_private(def.name));
                        }
                        request.messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: private_tools::format_private_tool_assistant_turn(
                                canonical_name,
                            ),
                        });
                        // The memory executor already counted and delimited the complete turn.
                        let turn = if self.private_tools.is_memory_read_tool(canonical_name)
                            && momo_agent::is_private_tool(canonical_name)
                            && !clipped.is_empty()
                        {
                            clipped.to_owned()
                        } else {
                            private_tools::format_private_tool_result_turn(
                                canonical_name,
                                code,
                                clipped,
                                budget_exhausted,
                            )
                        };
                        request.messages.push(ChatMessage::user(turn));
                    }
                }

                iteration += 1;
                continue;
            }

            // Guard 2: once a private tool has run, an ordinary tool call is never
            // executed or recorded (no tool_call message, no approval card), even
            // if the model emits one without the definition. The run ends on the
            // same static closing sentence the loop cap uses.
            if used_private_tool {
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    "ordinary tool call after private tool refused"
                );
                self.record_run_stats_best_effort(
                    job.workspace_id,
                    run_id,
                    &build_run_stats(memory_tool_calls),
                )
                .await;
                return self
                    .finish_tool_turn(
                        &job,
                        &payload,
                        run_id,
                        PRIVATE_TOOL_TURN_FALLBACK_REPLY,
                        read_floor_snapshot,
                        None,
                    )
                    .await;
            }

            // goal SRV-B3e: name the tool on the rail before the approval lands.
            // A turn that asks for a tool writes no text, so without this the
            // badge would sit on 작업 중 with no headline through the whole
            // approval round trip — the reader can see *that* something is
            // happening and not *what*.
            let frame = momo_agent::agent_partial_tool_call_payload(
                started_address,
                &call.id,
                &call.name,
                now_ms(),
                "toolcall",
            );
            let workspace_id = job.workspace_id;
            let channel_id = started_address.channel_id;
            if let Err(error) = with_tenant_tx(&self.pool, workspace_id, move |conn| {
                Box::pin(
                    async move { emit_rail_frame(conn, workspace_id, channel_id, &frame).await },
                )
            })
            .await
            {
                // Same policy as every other partial: a lost hint is nothing,
                // and the approval this turn is about must not fail for it.
                tracing::debug!(run_id = %run_id, error = %error, "tool-call partial failed");
            }
            self.record_run_stats_best_effort(
                job.workspace_id,
                run_id,
                &build_run_stats(memory_tool_calls),
            )
            .await;
            return Box::pin(self.handle_tool_call(
                &job,
                &payload,
                run_id,
                call,
                &transport,
                read_floor_snapshot,
                is_shared_runner_profile,
            ))
            .await;
        };

        self.record_run_stats_best_effort(
            job.workspace_id,
            run_id,
            &build_run_stats(memory_tool_calls),
        )
        .await;

        *next = Some(Box::new(CompletedTurn {
            job,
            payload,
            run_id,
            transport,
            read_floor_snapshot,
            door_turn,
            self_media_line,
            completion,
        }));
        Settlement::Skipped
    }

    async fn finalize_completed_turn(&self, turn: CompletedTurn) -> Settlement {
        let CompletedTurn {
            job,
            payload,
            run_id,
            transport,
            read_floor_snapshot,
            door_turn,
            self_media_line,
            completion,
        } = turn;
        let props = success_props(&payload, run_id);

        // #4820 C2b 2부 — a door turn's answer is taken apart here: a valid request block becomes a card
        // (or a failure card) and the turn ends; anything else continues below as an ordinary answer, but
        // with the **cleaned** text — no picture, no `MEDIA:` line, no request block — which is the only
        // text that may ever be committed. A turn that is not a door turn keeps `completion.text` as it
        // was, except that a `data:image/…` address in it is cut the door's way and a sentence stands in
        // its place (#4908). On the size limits: a non-streamed answer was already read under
        // `RESPONSE_BODY_MAX_BYTES` (12 MiB) to get here, so that limit always comes first and this cut
        // cannot be ordered before it; the message write (`insert_message_in_tx`, `message.body`) has no
        // limit of its own — so the cut is before the only write that could carry the picture.
        let answer_text = if let Some(door_turn) = door_turn {
            match Box::pin(self.hosted_door_land(
                door_turn,
                &job,
                &payload,
                run_id,
                &completion.text,
                self_media_line.is_some(),
                &transport.endpoint,
            ))
            .await
            {
                hosted_door::Landed::Settled(settlement) => return settlement,
                hosted_door::Landed::Answer(text) if text.trim().is_empty() => {
                    // Everything the model wrote was a picture or a request block: nothing is left to say,
                    // and an empty answer is not an answer (same rule as an empty completion above).
                    let reason = "provider returned no text outside the picture and the request";
                    tracing::warn!(outbox_id = job.id, run_id = %run_id, reason, "empty door answer");
                    return self
                        .settle_terminal_failure(
                            &job,
                            &payload,
                            run_id,
                            reason,
                            &transport.endpoint,
                        )
                        .await;
                }
                hosted_door::Landed::Answer(text) => text,
            }
        } else {
            // #4908 — before the completion report is read (a picture address inside the fence would
            // otherwise ride `props`) and before `commit_turn`. No address in the text: it is
            // `completion.text` itself, moved, not a byte different.
            match momo_workspace_actions::hosted_expression::replace_pictures(
                &completion.text,
                PICTURE_REMOVED_SENTENCE,
            ) {
                Some(replaced) => {
                    // Counts only, never the text (redaction, L4 §7).
                    tracing::info!(
                        run_id = %run_id,
                        pictures = replaced.cuts,
                        bytes_before = completion.text.len(),
                        bytes_after = replaced.text.len(),
                        "picture addresses replaced in an ordinary answer"
                    );
                    replaced.text
                }
                None => completion.text,
            }
        };

        // #1454 — the completion report, if the model wrote one. The fence is
        // cut out of the answer whether or not it parsed, so the committed body
        // is the same text the streaming slices already showed (the cut is
        // `completion_report::visible_prefix` in both places).
        let (extraction, dropped_actions) = completion_report::extract(&answer_text);
        if dropped_actions > 0 {
            // Counts only, never the bullets themselves (redaction, L4 §7).
            tracing::warn!(
                run_id = %run_id,
                dropped_actions,
                "completion report bullets clamped to the core limit"
            );
        }
        let (body, report) = match extraction {
            completion_report::Extraction::None => (Some(answer_text), None),
            completion_report::Extraction::Refused { body, reason } => {
                tracing::info!(
                    run_id = %run_id,
                    reason = ?reason,
                    "completion report fence refused; committing an ordinary turn"
                );
                // No card was built, so nothing can stand in for the text. A
                // model that wrote only a broken fence has that fence as its
                // entire output, and a blank bubble would hide the one piece of
                // evidence that says what went wrong. This is the opposite call
                // from the arm below **because** the arm below has a card: when
                // a card exists the card is the message and the envelope must
                // never be shown as text; when there is no card, the model's
                // literal words are all there is.
                if body.trim().is_empty() {
                    (Some(answer_text), None)
                } else {
                    (Some(body), None)
                }
            }
            completion_report::Extraction::Report(report) => {
                let mut props = report.props;
                // ADR-0004 — the model's own words go through the same filter the
                // provider's do. Reuses `redact_secrets` rather than adding a
                // second, weaker one.
                redact_report_props(&mut props, &transport.endpoint.bearer);
                // What stands above the card, in the model's own words only
                // (H-2). Prose first; then the summary, then the title — each is
                // a sentence the model wrote for a person, and the fallback stops
                // there because the next step down would be the server writing
                // the message itself.
                let mut body = report.body;
                for key in ["summary", "title"] {
                    if !body.trim().is_empty() {
                        break;
                    }
                    body = props
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                }
                if body.trim().is_empty() {
                    // No prose, no summary, no title — a gates/actions-only
                    // report. **The card is the whole message**: it commits with
                    // no body at all (`message.body` is nullable, and the core
                    // reads a null body as absent — `realtimeEvents.ts:250`).
                    //
                    // The alternative this replaces was committing the raw turn
                    // text, which put the ```oort:report envelope itself in the
                    // channel as prose *and* dropped the card — the exact failure
                    // this module exists to prevent. Between showing the envelope
                    // and showing nothing above the card, only one of them is a
                    // lie about what the agent said.
                    (None, Some(props))
                } else {
                    (Some(body), Some(props))
                }
            }
        };

        // ADR-0245 CQ2-8 — Hermes has answered a door turn, and is not asked again because its answer could not be
        // written down: this is how the turn ends then.
        let door_end = door_turn.map(|_| End::of_door_answer(body.as_deref()));
        // The message, the run transition and the ledger row commit together or
        // not at all: a `succeeded` run whose answer rolled back would be a lie
        // the user can see, and a ledger row without a run would be an unbilled
        // charge.
        let outcome = Box::pin(self.commit_turn(
            &job,
            &payload,
            run_id,
            body,
            props,
            TurnOutcome::Succeeded,
            None,
            report,
            read_floor_snapshot,
            TurnEnd::Done(None),
        ))
        .await;
        match outcome {
            Ok(TurnCommit::Committed { delegated, blocked }) => {
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    delegated,
                    a2a_blocked = blocked,
                    "agent turn committed"
                );
                self.settle_done(&job, None).await;
                Settlement::Answered { delegated, blocked }
            }
            Ok(TurnCommit::Suppressed(reason)) => {
                tracing::info!(outbox_id = job.id, run_id = %run_id, reason, "agent turn suppressed");
                self.settle_done(&job, Some(reason)).await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(&job, run_id),
            Err(JobTxError::Db(error)) => {
                // The provider was already paid for; a DB failure here is
                // transient, so retry rather than losing the turn.
                let reason = format!("turn commit failed: {error}");
                tracing::error!(outbox_id = job.id, run_id = %run_id, reason, "turn commit failed");
                match door_end {
                    Some(end) => self.leave_end(&job, run_id, end, &reason).await,
                    None => {
                        self.settle_retryable(&job, &reason, &transport.endpoint)
                            .await
                    }
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // goal SRV-T1 — tool calls and the approval gate
    // -----------------------------------------------------------------------

    /// The model asked to run a tool.
    ///
    /// Order matters and is the same in both arms:
    ///
    /// 1. **record the call** as a `type='tool_call'` message, through the
    ///    message spine — so it takes a real `channel_seq` bump, a real
    ///    `message.seq` and a real broadcast, like every other message
    ///    (invariants #2/#3/#4). A person watching the channel sees the agent
    ///    ask *before* anything is decided about it.
    /// 2. **spend a step** (`consume_run_step_in_tx`). This is G3's write half
    ///    and it is what bounds the tool loop: a run may make at most
    ///    `min(max_steps, MAX_STEPS)` tool calls, whatever the model wants,
    ///    because each resume comes back through here. Without it a model that
    ///    always answers with a tool call would loop until the lease died.
    /// 3. **judge it** with G6 ([`momo_agent::approval_reason`]), which fails
    ///    closed on missing or ambiguous grant metadata.
    ///
    /// Then either park the run on a human, or run it now.
    ///
    /// Only the **first** tool call of a turn is served. Parallel tool calls are
    /// a real provider feature and a real ordering problem — two approvals for
    /// one run, resumed independently, would need a join this batch has no
    /// design for — so the rest are refused by name in the `tool_result` rather
    /// than silently dropped.
    /// Check whether `run_id` has been cancelled or timed out in the database
    /// (including an expired `deadline_at`) without blocking retries of a
    /// previously `failed` run (#7388).
    async fn check_run_liveness(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
    ) -> Result<RunLiveness, DbError> {
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let row = momo_db::sqlx::query(
                    "SELECT status::text AS status_label, deadline_at, now() AS observed_at \
                       FROM agent_run \
                      WHERE workspace_id = $1 AND id = $2",
                )
                .bind(workspace_id)
                .bind(run_id)
                .fetch_optional(&mut *conn)
                .await?;
                let Some(row) = row else {
                    return Ok(RunLiveness::Live);
                };
                let label: String = row.try_get("status_label")?;
                let status = RunStatus::from_db_label(&label).unwrap_or(RunStatus::Running);
                if status == RunStatus::Cancelled {
                    return Ok(RunLiveness::Cancelled);
                }
                if status == RunStatus::TimedOut {
                    return Ok(RunLiveness::TimedOut { mark_row: false });
                }
                let deadline_at: Option<chrono::DateTime<chrono::Utc>> =
                    row.try_get("deadline_at")?;
                let observed_at: chrono::DateTime<chrono::Utc> = row.try_get("observed_at")?;
                if deadline_at.is_some_and(|deadline| deadline <= observed_at) {
                    return Ok(RunLiveness::TimedOut { mark_row: true });
                }
                Ok(RunLiveness::Live)
            })
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_tool_call(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        call: ProviderToolCall,
        transport: &ResolvedTransport,
        read_floor_snapshot: read_floor::ReadFloorSnapshot,
        is_shared_runner_profile: bool,
    ) -> Settlement {
        if let Some(refusal_body) =
            shared_runner_turn_tool_refusal_body(is_shared_runner_profile, &call.name)
        {
            return self
                .finish_tool_turn(
                    job,
                    payload,
                    run_id,
                    refusal_body,
                    read_floor_snapshot,
                    None,
                )
                .await;
        }
        if let Some(refusal_body) = signal_turn_tool_refusal_body(payload, &call.name) {
            return self
                .finish_tool_turn(
                    job,
                    payload,
                    run_id,
                    refusal_body,
                    read_floor_snapshot,
                    None,
                )
                .await;
        }
        let tool_call = ToolCall {
            call_id: call.id.clone(),
            name: call.name.clone(),
            arguments: call.arguments_json(),
        };
        let reason = approval_reason(&call.name, payload.grants_for_turn().as_deref());

        tracing::info!(
            outbox_id = job.id,
            run_id = %run_id,
            tool = %call.name,
            call_id = %call.id,
            approval_reason = reason.as_str(),
            requires_approval = reason.requires_approval(),
            "tool call from provider"
        );

        // (1) + (2) + (3): the record, the step, and — when a human is needed —
        // the approval, all in ONE transaction. A `tool_call` message with no
        // approval behind it would be an agent that appears to have asked for
        // permission nobody can grant.
        let outcome = self
            .record_tool_call(job, payload, run_id, &tool_call, &call.arguments, reason)
            .await;

        match outcome {
            Ok(ToolDisposition::Parked { approval_id }) => {
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    approval_id = %approval_id,
                    "run parked awaiting human approval"
                );
                self.settle_done(job, Some("awaiting approval")).await;
                Settlement::Skipped
            }
            Ok(ToolDisposition::Silenced) => {
                tracing::info!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    tool = %call.name,
                    "tool call not put up: nothing new can be said in the conversation"
                );
                self.settle_done(job, Some(SUPPRESSED_DM_UNAVAILABLE)).await;
                Settlement::Skipped
            }
            Ok(ToolDisposition::StepExhausted) => {
                // G3 said no. The run ends rather than looping, and the channel
                // is told by the `tool_result` the same transaction wrote.
                let reason = "tool step cap reached";
                self.close_failed_run(job, run_id, reason, reason).await
            }
            Ok(ToolDisposition::Refused { result }) => {
                // No card was raised and nothing ran. The refusal is answered
                // the way a refused execution is — a `tool_result` beside the
                // call, then the turn's answer — so the room and the model read
                // the same sentence a RunNow refusal would have given them.
                let context = ToolContext {
                    workspace_id: job.workspace_id,
                    run_id,
                    channel_id: payload.channel_id,
                    agent_member_id: payload.agent_member_id,
                    approved_by: payload.agent_member_id,
                    approved_host_id: None,
                    claude_subscription_agents_enabled: self
                        .config
                        .claude_subscription_agents_enabled,
                };
                match tool_exec::record_refusal(
                    &self.pool,
                    &context,
                    result,
                    self.config.tool_result_max_chars,
                    job,
                )
                .await
                {
                    Ok(result) => {
                        self.finish_tool_turn(
                            job,
                            payload,
                            run_id,
                            &result.output,
                            read_floor_snapshot,
                            Some(&result.call_id),
                        )
                        .await
                    }
                    Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
                    Err(JobTxError::Db(error)) => {
                        self.settle_retryable(
                            job,
                            &format!("tool refusal record failed: {error}"),
                            &transport.endpoint,
                        )
                        .await
                    }
                }
            }
            Ok(ToolDisposition::RunNow {
                authorized_by,
                host_id,
            }) => {
                let context = ToolContext {
                    workspace_id: job.workspace_id,
                    run_id,
                    channel_id: payload.channel_id,
                    agent_member_id: payload.agent_member_id,
                    // A G6-exempt tool has no approver; it runs with the agent's
                    // own membership, which is the only authority that exists
                    // when no human was asked, and G6 only exempts read-only
                    // grants so that arm cannot reach a write. An
                    // auto-approved spawn is different: a **person** granted it
                    // in advance (`work_auto_approve`), and the row names them.
                    approved_by: authorized_by.unwrap_or(payload.agent_member_id),
                    approved_host_id: host_id,
                    claude_subscription_agents_enabled: self
                        .config
                        .claude_subscription_agents_enabled,
                };
                match tool_exec::execute_with_output_cap(
                    &self.pool,
                    &context,
                    &tool_call,
                    self.config.tool_result_max_chars,
                    Some(CallOf::Turn(job.clone())),
                )
                .await
                {
                    Ok(None) => self.settle_dm_unavailable(job, payload).await,
                    Ok(Some(result)) => {
                        self.finish_tool_turn(
                            job,
                            payload,
                            run_id,
                            &result.output,
                            read_floor_snapshot,
                            Some(&result.call_id),
                        )
                        .await
                    }
                    Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
                    Err(JobTxError::Db(error)) => {
                        self.settle_retryable(
                            job,
                            &format!("tool execution failed: {error}"),
                            &transport.endpoint,
                        )
                        .await
                    }
                }
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                let reason = format!("tool call record failed: {error}");
                tracing::error!(outbox_id = job.id, run_id = %run_id, reason, "tool call record failed");
                self.settle_retryable(job, &reason, &transport.endpoint)
                    .await
            }
        }
    }

    /// The producer transaction: `tool_call` message → step → (approval +
    /// `approval_request` message + `awaiting_approval` + audit).
    ///
    /// Port of Swift `WorkerService.recordApprovalPause` (:1607-1760), which
    /// states the protocol this keeps: "tool_call -> approval(status=pending) ->
    /// approval_request message -> agent_run(status=awaiting_approval) ->
    /// audit_log, all in one DB tx".
    async fn record_tool_call(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        call: &ToolCall,
        raw_arguments: &str,
        reason: ApprovalReason,
    ) -> Result<ToolDisposition, JobTxError> {
        let workspace_id = job.workspace_id;
        let channel_id = payload.channel_id;
        let agent_member_id = payload.agent_member_id;
        let call = call.clone();
        let raw_arguments = raw_arguments.to_string();
        let step_ceiling = self.config.a2a.clamped().max_steps;
        let ttl = self.config.approval_ttl_seconds;
        let args_max_chars = self.config.tool_call_args_max_chars;
        // #2959 M3: a tool the gate exempts by name runs only if the profile
        // turned it on. Decided here, from the payload the job carries, before
        // the transaction.
        let not_enabled =
            momo_agent::tools::exempt_tool_not_enabled(&call.name, &payload.enabled_tools());
        let grant = payload
            .tool_grants
            .as_ref()
            .and_then(serde_json::Value::as_array)
            .and_then(|grants| {
                grants.iter().find(|entry| {
                    entry
                        .get("tool_name")
                        .and_then(Value::as_str)
                        .map(momo_agent::tools::normalize)
                        == Some(momo_agent::tools::normalize(&call.name))
                })
            })
            .cloned();

        let claim = job.clone();
        let spent = self.spend.of(job);
        let recorded = with_result_tx(&self.pool, job, move |conn| {
            let (call, raw_arguments, grant) = (call.clone(), raw_arguments.clone(), grant.clone());
            let (claim, spent) = (claim.clone(), spent.clone());
            Box::pin(async move {
                // ADR-0245 CQ2-7: the run, then the channel's counter, then messages, then the job. The step below
                // is a write to the run, and the call card before it takes the counter; a new owner of this job
                // holds the run when it comes to the counter.
                lock_run_first_in_tx(conn, workspace_id, run_id).await?;
                // ADR-0241 D6 (#8175): a call that cannot be put up is not made, and nobody is asked about it. What the
                // turn spent to get here is on the ledger all the same.
                if close_run_if_dm_is_shut_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_member_id,
                    run_id,
                )
                .await?
                {
                    if let Some(spent) = &spent {
                        spent.record_in_tx(conn).await?;
                    }
                    let why = Some(SUPPRESSED_DM_UNAVAILABLE);
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, why).await?;
                    return Ok(ToolDisposition::Silenced);
                }
                // #4646 (ADR-0148 증보, ADR-0186 증보 v6 R-c): the run's cards and tool lines stand
                // where its answer will — under the request's thread, or under the request itself at
                // a channel's top level, the main flow in a 1:1 DM. Decided once, here, and read
                // by the call card, the approval card below and (off the stored call card) the
                // result line, so one tool call is one bundle in one place.
                let place = momo_agent::run_answer_root_in_tx(conn, workspace_id, run_id).await?;
                // (1) the call itself. `send_run_line_in_tx` puts it in the thread without
                // counting it: the product counts only `text` and `approval_request` as replies
                // (`counts_as_thread_reply`), and the approval card below is the counted one.
                // `client_msg_id` from the provider's `call_id` makes a re-claimed turn
                // re-post nothing. Its *result* takes `tool_exec::result_message_id`, a
                // separate key space on purpose (#1133): the guard this key buys is
                // `(channel, author, client_msg_id)`, and the card and the result already
                // agree on the first two.
                // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요. 본문은 서버의 말과 도구의 이름뿐이고, 도구의 이름은
                // 기계가 읽는 이름이라 가리지 않아요 (10절).
                let mut call_line = NewMessage {
                    channel_id,
                    author_member_id: agent_member_id,
                    message_type: MessageType::ToolCall,
                    body: Some(call.message_body()),
                    props: call.capped_message_props(args_max_chars),
                    root_id: place,
                    // ADR-0148 규칙 6, and the answer here is `None` on
                    // purpose. A `tool_call` card is a trace of the agent's
                    // own work — it addresses nobody and points at no
                    // utterance. Filling it with the trigger would stamp the
                    // same quote block onto every step of a multi-tool turn,
                    // which is how a device for pointing becomes noise.
                    reply_to_id: None,
                    client_msg_id: Some(tool_exec::call_message_id(run_id, &call.call_id)),
                    run_id: Some(run_id),
                    hlc_ts: None,
                    hlc_count: None,
                };
                let words = momo_messaging::word_filter_in_tx(conn, workspace_id).await?;
                momo_messaging::mask_card(&words, &mut call_line.props);
                send_run_line_in_tx(conn, workspace_id, call_line).await?;

                // (2) G3. `rows_affected() > 0` IS the verdict — a read-then-write
                // would race the run's other consumers.
                // The step is counted even when the card above was there already: a call id is the
                // provider's, and whoever repeats one spends a step each time.
                if !consume_run_step_in_tx(conn, run_id, step_ceiling).await? {
                    return Ok(ToolDisposition::StepExhausted);
                }

                // ADR-0188 R0.1 (A′) — a spawn that names somebody's own machine
                // is refused here, before anything could be asked or run. The
                // step is still spent: a model that keeps naming the laptop is
                // bounded by G3 like any other loop.
                if let Some(result) = Self::refused_spawn_target(conn, workspace_id, &call).await? {
                    return Ok(ToolDisposition::Refused { result });
                }

                if not_enabled {
                    return Ok(ToolDisposition::Refused {
                        result: momo_agent::ToolResult::error(
                            &call.call_id,
                            momo_agent::tools::not_enabled_output(&call.name),
                        ),
                    });
                }

                if !reason.requires_approval() {
                    return Ok(ToolDisposition::RunNow {
                        authorized_by: None,
                        host_id: None,
                    });
                }

                // ADR-0125 D6-A + ADR-0114 D5 (#1114). A spawn is the one call
                // whose approval carries a **question** as well as a request, so
                // it is the one call that needs the picker's rows — and the one
                // whose gate a person may have opened in advance.
                let spawn =
                    Self::spawn_execution(conn, workspace_id, agent_member_id, &call).await?;
                if let Some(spawn) = spawn.as_ref() {
                    if spawn.auto_approved {
                        // The gate opened without a card. `authorized_by` names
                        // the human whose standing permission did it, so the
                        // session the executor creates belongs to them and the
                        // audit trail can answer "who allowed this" without a
                        // second table.
                        return Ok(ToolDisposition::RunNow {
                            authorized_by: Some(spawn.owner_member_id),
                            host_id: spawn.default_host_id,
                        });
                    }
                }
                let execution = spawn.as_ref().map(|spawn| spawn.execution.clone());

                // (3) the approval, its card, the hold, and the audit row.
                let now = chrono::Utc::now();
                let expires_at = default_expires_at(now, ttl);
                let approval_payload = approval_payload(
                    run_id,
                    ACTION_TYPE_TOOL_CALL,
                    &call,
                    &raw_arguments,
                    grant.as_ref(),
                    reason.as_str(),
                    execution.as_ref(),
                );
                let approval_id = create_pending_approval_in_tx(
                    conn,
                    workspace_id,
                    NewApproval {
                        run_id,
                        channel_id,
                        requested_by: agent_member_id,
                        action_type: ACTION_TYPE_TOOL_CALL.to_string(),
                        payload: approval_payload.clone(),
                        expires_at,
                    },
                )
                .await?;

                // ADR-0204 증보 6 D6-2: the card carries the same answer the push and the
                // `push_action` refusal give, judged on the payload that was just stored.
                let mut card_props = approval_request_props(
                    approval_id,
                    run_id,
                    channel_id,
                    ACTION_TYPE_TOOL_CALL,
                    &call,
                    &raw_arguments,
                    expires_at,
                    execution.as_ref(),
                );
                momo_agent::actions::stamp_decision_mode(
                    &mut card_props,
                    momo_agent::actions::decision_mode(ACTION_TYPE_TOOL_CALL, &approval_payload),
                );
                // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
                let card_line = momo_messaging::mask_agent_line_in_tx(
                    conn,
                    workspace_id,
                    NewMessage {
                        channel_id,
                        author_member_id: agent_member_id,
                        message_type: MessageType::ApprovalRequest,
                        body: Some(approval_request_body(&call.name)),
                        props: card_props,
                        root_id: place,
                        // `None`, like the call card above. What this message
                        // points at is an `approval` row, not a message: the
                        // decision buttons, the tool name and the arguments are
                        // all in `props`, and a quote block would re-state the
                        // adjacent `tool_call` card the reader is already
                        // looking at.
                        reply_to_id: None,
                        client_msg_id: Some(approval_id),
                        run_id: Some(run_id),
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;
                let card = send_thread_notice_in_tx(conn, workspace_id, card_line).await?;
                attach_request_message_in_tx(conn, workspace_id, approval_id, card.message.id)
                    .await?;

                // The hold. Guarded on `running`, so a re-claimed turn that
                // finds the run already parked cannot raise a second approval.
                if !park_run_for_approval_in_tx(conn, run_id, expires_at).await? {
                    return Err(momo_db::sqlx::Error::RowNotFound.into());
                }
                // #5084 — the rail is told the run now waits on a person. In the park's own
                // transaction, after the card (so a reader who sees 「승인 대기」 can find the
                // card), and only when the guarded park above actually moved the run: a retried
                // turn that finds it already parked returned before this line.
                emit_awaiting_approval_agent_status(
                    conn,
                    momo_agent::AgentRunAddress {
                        workspace_id,
                        channel_id,
                        agent_member_id,
                        run_id,
                    },
                    approval_id,
                )
                .await?;

                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_APPROVAL_REQUESTED)
                        .by(agent_member_id)
                        .target("approval", approval_id)
                        .run(run_id)
                        .with_schema(TOOL_AUDIT_SCHEMA, approval_payload),
                )
                .await?;

                // LIVE-4 freeze H2 — the card just went up without its deep
                // link, because the model's `session_id` is not a UUID. The
                // card cannot say so (a props key that explains its own absence
                // is a sentence about plumbing, addressed to a person who was
                // asked to go and log in), and nothing else would ever notice:
                // the stamp simply matches no rows, silently, forever. So the
                // absence is written where absences are answerable.
                if matches!(login_handoff_session_id(&call), HandoffSessionId::Malformed) {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_LOGIN_HANDOFF_SESSION_ID_DROPPED)
                            .by(agent_member_id)
                            .target("approval", approval_id)
                            .run(run_id)
                            .with_schema(
                                AUDIT_SCHEMA_LOGIN_HANDOFF_SESSION_ID_DROPPED,
                                login_handoff_session_id_dropped_detail(&call),
                            ),
                    )
                    .await?;
                }

                // ADR-0245 CQ2-9: the turn ends on a card. What it spent to get there is written with it.
                if let Some(spent) = &spent {
                    spent.record_in_tx(conn).await?;
                }
                // Only here: every other way out of this transaction has a turn that goes on, and ends the
                // job with its answer.
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some("awaiting approval"))
                    .await?;
                Ok(ToolDisposition::Parked { approval_id })
            })
        })
        .await?;
        if matches!(
            recorded,
            ToolDisposition::Parked { .. } | ToolDisposition::Silenced
        ) {
            self.spend.written(job);
        }
        Ok(recorded)
    }

    /// ADR-0188 R0.1 (A′) — the request-side half of 「에이전트 컨트롤은
    /// member-scope host에 kill만」 on the tool channel: a `work.session.spawn`
    /// whose `host_id` names a member-scoped host is refused before any card
    /// exists. The REST ledger refuses the same request with the same word
    /// (`remote_host_kill_only`, `routes::work_controls`), so an agent reads one
    /// answer whichever channel it asked through.
    ///
    /// `host_id` is read straight from the arguments rather than through
    /// [`tool_exec::spawn_arguments`]: naming somebody's laptop is refused for
    /// that alone, even when another argument is wrong too. A call that names no
    /// host goes on to its card, and the decision route applies the same rule to
    /// whichever host is picked there. Revocation is not a filter — a revoked
    /// laptop is still somebody's laptop.
    async fn refused_spawn_target(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        call: &ToolCall,
    ) -> Result<Option<momo_agent::tools::ToolResult>, DbError> {
        if momo_agent::tools::normalize(&call.name)
            != momo_agent::tools::normalize(WORK_SESSION_SPAWN)
        {
            return Ok(None);
        }
        let Some(host_id) = call
            .arguments
            .get("host_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .and_then(|raw| Uuid::parse_str(raw).ok())
        else {
            return Ok(None);
        };
        if momo_t3::work_control::remote_host_owner_in_tx(conn, workspace_id, host_id)
            .await
            .map_err(t3_as_db)?
            .is_none()
        {
            return Ok(None);
        }
        Ok(Some(momo_agent::tools::ToolResult::error(
            &call.call_id,
            format!(
                "That work host is a member's own machine: an agent's work is never sent \
                 there, only a stop is ({}). Omit `host_id` so the person approving picks \
                 a workspace host, or name one.",
                momo_t3::work_control::REFUSAL_REMOTE_HOST_KILL_ONLY
            ),
        )))
    }

    /// The spawn-specific half of the approval decision (#1114).
    ///
    /// Answers three things in one read, because they are one question — *may
    /// this spawn happen, where, and does anyone still have to be asked?*
    ///
    /// Returning `None` for every other tool is what keeps this out of the
    /// general path: `work.session.end` and any future tool go on producing the
    /// same approval they always did, with no `execution` key at all.
    async fn spawn_execution(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        agent_member_id: Uuid,
        call: &ToolCall,
    ) -> Result<Option<SpawnExecution>, DbError> {
        if momo_agent::tools::normalize(&call.name)
            != momo_agent::tools::normalize(WORK_SESSION_SPAWN)
        {
            return Ok(None);
        }
        // Arguments that do not validate produce no candidates: the call will be
        // refused by the executor's own validator with a sentence the model can
        // act on, and drawing a host picker for a spawn that cannot run would
        // ask a person to choose between hosts for nothing.
        let Ok(arguments) = tool_exec::spawn_arguments(&call.arguments) else {
            return Ok(None);
        };
        let Some(owner_member_id) =
            momo_t3::work_control::agent_owner_human_in_tx(conn, workspace_id, agent_member_id)
                .await
                .map_err(t3_as_db)?
        else {
            return Ok(None);
        };
        let candidates =
            momo_t3::work_control::spawn_host_candidates_in_tx(conn, workspace_id, owner_member_id)
                .await
                .map_err(t3_as_db)?;
        // ADR-0125 D6-A's "마지막 사용" (migration 061), read for the owner the
        // candidates were judged for. The tool path and the REST path build the
        // same card, so they read the same preference.
        let last_used =
            momo_t3::work_control::last_used_spawn_host_in_tx(conn, workspace_id, owner_member_id)
                .await
                .map_err(t3_as_db)?;
        let default_host_id = momo_t3::work_control::default_spawn_host(&candidates, last_used)
            // The model's proposal is the default only when it is a host the
            // picker would actually offer — otherwise the card would open
            // pre-set to a row it also greys out.
            .or_else(|| {
                arguments.host_id.filter(|proposed| {
                    candidates
                        .iter()
                        .any(|candidate| candidate.selectable && candidate.id == *proposed)
                })
            });
        // ADR-0114 D5: the host owner may have pre-authorised this tool. The
        // permission is theirs and it is per-tool, so it opens the gate for a
        // spawn of `codex` and says nothing about `shell`.
        //
        // It is judged for the host the gate would open onto — the default the
        // executor would run on — because ADR-0188 R0 made the host part of the
        // question: a remote (member-scoped) host is never auto-approved, so a
        // default that is somebody's own laptop raises the card and its owner
        // decides.
        let auto_approved = match default_host_id {
            Some(host_id) => momo_t3::work_control::spawn_is_auto_approved_in_tx(
                conn,
                workspace_id,
                owner_member_id,
                &arguments.tool,
                host_id,
            )
            .await
            .map_err(t3_as_db)?,
            // An auto-approval with nowhere to run is not an approval. Falling
            // through to the card is the honest answer: it shows the person why
            // (every candidate greyed, with its reason) instead of failing in
            // the executor with nobody watching.
            None => false,
        };

        Ok(Some(SpawnExecution {
            execution: momo_t3::work_control::spawn_execution_object(
                &arguments.tool,
                &arguments.label,
                arguments.host_id,
                default_host_id,
                &candidates,
            ),
            owner_member_id,
            default_host_id,
            auto_approved,
        }))
    }

    /// Re-read the channel's live conversation window and the agent's current
    /// effective system prompt for a `resume_approval` job (#7368).
    ///
    /// `momo_agent::approval::resume_job_payload` intentionally omits
    /// `recent_messages`, `system_prompt`, `enabled_tools` and
    /// `trigger_message_id` so the approval outbox row never freezes a stale
    /// copy across an approval wait. This method rebuilds them **now** with
    /// the exact same rules a first-turn `publish` job uses:
    ///
    /// 1. [`agent_context_window_for_chain_in_tx`] — same thread-first window,
    ///    `context_max_messages` limit, deleted-message exclusion, DM history
    ///    floor, and 2,000-char body cap;
    /// 2. [`load_agent_resume_context_in_tx`] — same effective system prompt
    ///    composition (`agent.system_prompt` + `agent_profile` + server
    ///    preambles) and profile `enabled_tools`;
    /// 3. [`read_floor::hold_recent_messages_to_read_floor`] — current channel
    ///    read tier (so rows whose read permission was narrowed or revoked
    ///    while waiting for approval are dropped).
    async fn hydrate_resume_context(
        &self,
        workspace_id: Uuid,
        payload: &mut AgentJobPayload,
        locked_channel_id: Uuid,
        locked_agent_member_id: Uuid,
        run_id: Uuid,
        trigger_message_id: Option<Uuid>,
    ) -> Result<read_floor::ReadFloorSnapshot, DbError> {
        // #7398: use the locked `agent_run` row's channel, agent and trigger rather than trusting
        // what the outbox job payload carried, and sync `payload` before downstream read-floor,
        // approved-tool execution and memory serving.
        let channel_id = locked_channel_id;
        let agent_member_id = locked_agent_member_id;
        payload.channel_id = channel_id;
        payload.agent_member_id = agent_member_id;
        payload.trigger_message_id = trigger_message_id;
        let anchor_id = trigger_message_id.unwrap_or_else(Uuid::nil);
        let context_max_messages = self.config.context_max_messages;

        let (window, agent_ctx) = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // ADR-0222 증보 N4 (#8096): the start of the person who began this chain counts too,
                // for a delegated run and for a root with no trigger message (「맡기기」). When the
                // server cannot tell who that is, no earlier conversation is read.
                let first_person = chain_origin_in_tx(conn, workspace_id, run_id)
                    .await?
                    .first_person;
                let window = if matches!(first_person, FirstPerson::Unknown { .. }) {
                    Vec::new()
                } else {
                    agent_context_window_for_chain_in_tx(
                        conn,
                        channel_id,
                        anchor_id,
                        context_max_messages,
                        Some(agent_member_id),
                        first_person.member_id(),
                    )
                    .await?
                };
                let agent_ctx =
                    load_agent_resume_context_in_tx(conn, workspace_id, agent_member_id).await?;
                Ok((window, agent_ctx))
            })
        })
        .await?;
        // The agent stopped being an active, undeleted agent member between the start gate and
        // here: nothing it would read may reach the model.
        let Some(agent_ctx) = agent_ctx else {
            return Err(DbError::from(momo_db::sqlx::Error::Protocol(
                SUPPRESSED_RUN_OR_AGENT_INELIGIBLE.to_string(),
            )));
        };

        payload.recent_messages = decode_window_messages(window);
        payload.system_prompt = agent_ctx.system_prompt;
        payload.enabled_tools = agent_ctx.enabled_tools;

        read_floor::hold_recent_messages_to_read_floor(
            &self.pool,
            workspace_id,
            payload,
            self.config.channel_access_layer_enabled,
        )
        .await
    }

    /// Run the tool a human approved, and return its output for the model. At a later attempt of the same job it has
    /// run already, and what it returned then is the output (ADR-0245 CQ6-1). `None`: nothing new can be said in the
    /// conversation (ADR-0241 D6, #8175), and the tool does not run.
    async fn execute_approved_tool(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
    ) -> Result<Option<String>, JobTxError> {
        let Some(approved) = payload.approved_tool_call.as_ref() else {
            let missing = "Tool result: the approved call was missing from the job.";
            return Ok(Some(missing.to_string()));
        };
        let context = ToolContext {
            workspace_id: job.workspace_id,
            run_id,
            channel_id: payload.channel_id,
            agent_member_id: payload.agent_member_id,
            // The tool runs with the approver's authority — see `tool_exec`.
            // Falling back to the agent would be a privilege *escalation* on a
            // malformed payload, so a payload with no approver runs as nobody:
            // `Uuid::nil()` matches no member and the executor refuses.
            approved_by: payload.approved_by.unwrap_or_else(Uuid::nil),
            approved_host_id: payload.approved_host_id,
            claude_subscription_agents_enabled: self.config.claude_subscription_agents_enabled,
        };
        let call = ToolCall {
            call_id: approved.call_id.clone(),
            name: approved.name.clone(),
            arguments: approved.arguments.clone(),
        };
        // Defense in depth (#7379): private tools never create approval cards,
        // so a forged or stale approval resume must never execute through the
        // public `tool_exec` path (which writes `tool_result` messages).
        if self.private_tools.is_private(&call.name) {
            tracing::warn!(
                outbox_id = job.id,
                run_id = %run_id,
                tool = self
                    .private_tools
                    .canonical_name(&call.name)
                    .unwrap_or("unknown"),
                "refusing approval resume for private tool"
            );
            return Ok(Some(PRIVATE_TOOL_TURN_FALLBACK_REPLY.to_string()));
        }
        let result = tool_exec::execute_with_output_cap(
            &self.pool,
            &context,
            &call,
            self.config.tool_result_max_chars,
            Some(CallOf::Approved(job.clone())),
        )
        .await?;
        let Some(result) = result else {
            return Ok(None);
        };
        tracing::info!(
            outbox_id = job.id,
            run_id = %run_id,
            tool = %call.name,
            is_error = result.is_error,
            "approved tool executed"
        );
        Ok(Some(format!(
            "Tool result ({}): {}",
            call.name, result.output
        )))
    }

    /// Close a turn whose answer was a tool result rather than model text.
    ///
    /// Uses the same [`commit_turn`](Self::commit_turn) as an ordinary turn, so
    /// the run transition, the ledger row and the A2A pass are identical — the
    /// only difference is where the body came from.
    ///
    /// `call` is the call whose result `body` is, when it is one and not a fixed sentence of ours. The database
    /// may refuse the answer; the tool has run by then, so the next claim answers with what is written of it
    /// (ADR-0245 CQ2-8) — the result by its call, the sentence by its code.
    async fn finish_tool_turn(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        body: &str,
        read_floor_snapshot: read_floor::ReadFloorSnapshot,
        call: Option<&str>,
    ) -> Settlement {
        let props = success_props(payload, run_id);
        match self
            .commit_turn(
                job,
                payload,
                run_id,
                Some(body.to_string()),
                props,
                TurnOutcome::Succeeded,
                None,
                // A tool turn's body is the tool's own output, not model prose,
                // so there is no fence in it to read (#1454).
                None,
                read_floor_snapshot,
                TurnEnd::Done(None),
            )
            .await
        {
            Ok(TurnCommit::Committed { delegated, blocked }) => {
                self.settle_done(job, None).await;
                Settlement::Answered { delegated, blocked }
            }
            Ok(TurnCommit::Suppressed(reason)) => {
                self.settle_done(job, Some(reason)).await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                let reason = format!("tool turn commit failed: {error}");
                tracing::error!(outbox_id = job.id, run_id = %run_id, reason, "tool turn commit failed");
                match call {
                    Some(call_id) => {
                        let left = Left::Result(call_id.to_string());
                        self.give_back(job, run_id, END_AGAIN_SECONDS, &reason, Some(left))
                            .await
                    }
                    None => {
                        self.leave_end(job, run_id, End::saying(body), &reason)
                            .await
                    }
                }
            }
        }
    }

    /// One transaction: (optionally) the reply, the run's terminal transition,
    /// and the immutable ledger row.
    #[allow(clippy::too_many_arguments)]
    async fn commit_turn(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        // `None` is a message with **no text at all** — legal, and the shape a
        // gates-only completion report takes (#1454 H-2): the card is the whole
        // message. `message.body` is nullable and the core reads a null body as
        // absent, so this is a shape both sides already have a word for.
        body: Option<String>,
        props: Value,
        outcome: TurnOutcome,
        // The redacted provider text for `agent_run.error.reason`. `None` on a
        // success. It is a separate argument rather than the message body
        // because those two stopped being the same string in goal B8 H2: the
        // channel gets one Korean sentence, the run record gets what the
        // provider actually said.
        failure_reason: Option<&str>,
        // #1454 — the validated completion-report keys, `None` on every turn the
        // model wrote no fence for (which is nearly all of them).
        //
        // Carried in here rather than merged by the caller because the one key
        // the model may not author — `elapsed_ms` — is measured against
        // `agent_run.started_at`, and that row is only locked inside this
        // transaction. Measuring it outside would mean reading the run twice and
        // reporting a number from the wrong one.
        report: Option<serde_json::Map<String, Value>>,
        // #7437 (ADR-0229 D1-5) — the read-floor snapshot recorded when the context window
        // was built; re-checked inside this commit tx right before publishing the reply.
        read_floor_snapshot: read_floor::ReadFloorSnapshot,
        // ADR-0245 CQ2-1 — how the job ends with this turn, in the same transaction.
        end: TurnEnd,
    ) -> Result<TurnCommit, JobTxError> {
        let failure_reason = failure_reason.map(str::to_string);
        let workspace_id = job.workspace_id;
        let agent_member_id = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let claim = job.clone();
        let spent = self.spent_so_far(job, payload, run_id);
        let greeted = payload
            .author_member_id
            .filter(|_| payload.is_welcome() && outcome.succeeded());
        let delegates = outcome.succeeded() && !payload.is_welcome();
        let a2a_limits = self.config.a2a;
        let gateway_enabled = self.config.gateway_enabled;
        let context_max_messages = self.config.context_max_messages;
        let shared_runner_allowed_models = self.config.shared_runner_allowed_models.clone();
        let access_layer_enabled = self.config.channel_access_layer_enabled;
        let payload_is_signal = payload.is_signal();
        let icon_card = props.get(momo_agent::app_icon::PROP_CARD).is_some();

        let commit = with_result_tx(&self.pool, job, move |conn| {
            let (claim, end, spent) = (claim.clone(), end.clone(), spent.clone());
            let mut body = body.clone();
            let (props, report) = (props.clone(), report.clone());
            let failure_reason = failure_reason.clone();
            let shared_runner_allowed_models = shared_runner_allowed_models.clone();
            Box::pin(async move {
                // The run is locked first and the job last (ADR-0245 CQ2-7). The
                // lock's `None` is an authorization: it is absent when the agent is no
                // longer an active member of the run's channel.
                let Some(snapshot): Option<GatewayRunSnapshot> =
                    lock_gateway_run_in_tx(conn, workspace_id, run_id).await?
                else {
                    return hold_turn_back_in_tx(
                        conn,
                        &claim,
                        &end,
                        SUPPRESSED_RUN_OR_AGENT_INELIGIBLE,
                    )
                    .await;
                };
                if snapshot.status == RunStatus::Cancelled {
                    // A human cancelled between enqueue and commit. Never revive
                    // it, and never post the answer they cancelled (Swift
                    // `finalizeStreamingMessage` :2229-2236).
                    //
                    // Suppression is still the right verb after #1161, and this
                    // is the arm ADR-0155 결정 2 was written for: **suppress the
                    // send, close the message**. A turn that never streamed has
                    // nothing in the channel to contradict, so nothing happens
                    // at all. A turn that did stream already has its half-answer
                    // in the channel — writing the send here would not add a
                    // second message (the `client_msg_id` join sees to that) but
                    // it would silently overwrite the text the human stopped, so
                    // the only thing left to do is close it. The caller does
                    // that outside this transaction, because a marking that
                    // fails must not turn a settled cancel into a retried job.
                    return hold_turn_back_in_tx(conn, &claim, &end, SUPPRESSED_RUN_CANCELLED)
                        .await;
                }
                if snapshot.status == RunStatus::TimedOut {
                    return hold_turn_back_in_tx(conn, &claim, &end, SUPPRESSED_RUN_TIMED_OUT)
                        .await;
                }
                if momo_agent::teammate_call::server::queued_call_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    Some(run_id),
                )
                .await?
                    == momo_agent::teammate_call::server::Call::Closed
                {
                    close_ineligible_resume_run_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        channel_id,
                        agent_member_id,
                    )
                    .await?;
                    return hold_turn_back_in_tx(
                        conn,
                        &claim,
                        &end,
                        SUPPRESSED_RUN_OR_AGENT_INELIGIBLE,
                    )
                    .await;
                }
                // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요. DM에서는 바로 아래에서 방의 순번을 잡으니, 긴 답을
                // 견주는 일은 그 앞에서 한 번만 해요. 흐르던 답에는 보고가 따로 붙어서 그것도 여기서 가려요.
                let words = momo_messaging::word_filter_in_tx(conn, workspace_id).await?;
                body = body.map(|text| words.masked_body(&text).unwrap_or(text));
                let mut props = props;
                momo_messaging::mask_card(&words, &mut props);
                let mut report = report.map(|report| {
                    let mut card = Value::Object(report);
                    momo_messaging::mask_card(&words, &mut card);
                    card
                });

                // ADR-0229 R22 (#6666) — re-read right before the answer is posted:
                // the channel may have been archived while the model was answering.
                // The run closes `cancelled` and nothing is posted. (Should an
                // archive commit after this read, the message spine refuses the
                // insert and the job retries into the claim-time gate above.)
                // #7794 AC4 and ADR-0229 D1-8 · R18 (#7658) are read at the same moment.
                if let Some(why) = close_silenced_run_in_tx(
                    conn,
                    workspace_id,
                    run_id,
                    channel_id,
                    agent_member_id,
                )
                .await?
                {
                    return hold_turn_back_in_tx(conn, &claim, &end, why).await;
                }
                // ADR-0229 D1-5 · 위협 표 「회수 · 보관 뒤에도 읽기 · 전달 · 게시가 이어짐」
                // (#7437) — re-check the agent's channel read floor right before publishing:
                // if the tier was downgraded (e.g. ③ → ②) or revoked while the answer was
                // generated from wider context, close the run as cancelled and post 0 messages.
                if read_floor::is_read_floor_narrowed_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_member_id,
                    access_layer_enabled,
                    read_floor_snapshot,
                )
                .await?
                {
                    close_run_for_read_tier_narrowed_in_tx(
                        conn,
                        workspace_id,
                        channel_id,
                        agent_member_id,
                        run_id,
                    )
                    .await?;
                    return hold_turn_back_in_tx(conn, &claim, &end, SUPPRESSED_READ_TIER_NARROWED)
                        .await;
                }

                // ADR-0240 D2: …and to a conversation of two only, still, as it is posted.
                if icon_card
                    && !momo_messaging::is_one_to_one_in_tx(conn, workspace_id, channel_id).await?
                {
                    close_ineligible_resume_run_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        channel_id,
                        agent_member_id,
                    )
                    .await?;
                    return hold_turn_back_in_tx(
                        conn,
                        &claim,
                        &end,
                        SUPPRESSED_RUN_OR_AGENT_INELIGIBLE,
                    )
                    .await;
                }

                let is_signal_commit = payload_is_signal
                    || momo_agent::signal::is_signal_run_in_tx(conn, workspace_id, run_id).await?;
                let signal_thread_root = if is_signal_commit {
                    match momo_agent::signal::load_signal_run_scope_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        run_id,
                    )
                    .await?
                    {
                        Some(sig) => Some(sig.thread_root_id),
                        None => {
                            momo_agent::cancel_run_in_tx(
                                conn,
                                workspace_id,
                                run_id,
                                &serde_json::json!({
                                    "code": "signal_scope_closed",
                                    "reason": "signal address or assignment is no longer active",
                                }),
                            )
                            .await?;
                            momo_messaging::status_reaction::on_run_terminal_in_tx(
                                conn,
                                workspace_id,
                                run_id,
                            )
                            .await?;
                            return hold_turn_back_in_tx(
                                conn,
                                &claim,
                                &end,
                                SUPPRESSED_RUN_CANCELLED,
                            )
                            .await;
                        }
                    }
                } else {
                    None
                };

                // #1454 — the one report key the model may not author. It is
                // measured from `agent_run.started_at`, the database's own clock,
                // rather than from anything this process watched: that column
                // survives an approval pause, a lease takeover and a worker
                // restart, so 「24분 28초」 is what the run took and not what the
                // last claim happened to see. A run row without a `started_at`
                // (which `mark_run_started_in_tx` fills before the turn begins)
                // ships no `elapsed_ms` at all — an unmeasured duration is a key
                // the card simply does not draw.
                //
                // Both ends come from the **same clock** (L-1): `observed_at` is
                // this transaction's `now()`, projected by the same statement
                // that read `started_at`. Subtracting the worker host's wall
                // clock from a Postgres timestamp would fold that host's skew
                // into every duration the card prints, and nobody reading the
                // card could tell.
                if let Some(report) = report.as_mut().and_then(Value::as_object_mut) {
                    if let Some(started_at) = snapshot.started_at {
                        completion_report::with_elapsed_ms(
                            report,
                            started_at.timestamp_millis(),
                            snapshot.observed_at.timestamp_millis(),
                        );
                    }
                    completion_report::merge_into(&mut props, report);
                }

                if let (Some(person), Some(text)) = (greeted, &mut body) {
                    cometto::address_awakening_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        channel_id,
                        person,
                        text,
                    )
                    .await?;
                }

                // `client_msg_id = run_id` makes the reply exactly-once through
                // the spine's own `(channel, author, client_msg_id)` idempotency
                // guard: a re-claimed job (crash, lease takeover, retry) returns
                // the message already in the channel instead of posting a second
                // answer. Swift needs a bespoke "does a text message for this run
                // exist" pre-read (:2241-2261) because it has no such key.
                //
                // #1161 gave that key a second job. The pump opened this turn's
                // message with the *same* key, so on a streaming turn this send
                // is always a dedupe and what comes back is the answer the
                // reader has been watching arrive. One key, one message, whether
                // the answer landed in one write or in forty.
                // #4622 (ADR-0148 증보 2026-10-27): the spine that keeps the thread's
                // rollup. For an answer in the main flow it is the same write as
                // before (`root_id` is `None`, so nothing is bumped); for one inside a
                // thread it is what makes the root's 「답글 N개」 and `thread.updated`
                // move with the reply.
                let answer = NewMessage {
                    channel_id,
                    author_member_id: agent_member_id,
                    message_type: MessageType::Text,
                    body,
                    props,
                    // The thread the answer belongs in — the request's own thread
                    // (#4622), or a new thread under the request at a channel's top level
                    // (#4646). Swift answered inside the trigger's thread; B5.1 could not,
                    // because momo-messaging exposed no reader for a message's own root and
                    // this crate owns no message SQL. The locked run row now carries the
                    // place (`GatewayRunSnapshot::trigger_root_id`, `momo_agent::answer_place_root`),
                    // read once with the trigger and shared with the streamed opening write —
                    // which has already created this message when the turn streamed, so the
                    // two must agree. `None` — the main flow, quoting — only in a 1:1 DM.
                    root_id: signal_thread_root.or(snapshot.trigger_root_id),
                    // ADR-0148 규칙 6 — agent = member, no branch. "This
                    // answers that message" is the one thing an agent turn
                    // always means, and `reply_to_id` is the column the
                    // schema kept for it; `props.trigger_message_id` has
                    // been carrying the same fact in a place only this
                    // worker and its tests ever read.
                    //
                    // Taken from the **locked run row**, not from the job
                    // payload: the run row is the durable record, it is
                    // already locked in this transaction, and it is the only
                    // source that survives a resume (`resume_job_payload`
                    // writes no trigger, so a payload read would silently
                    // stop quoting after every approval). `None` when the
                    // run was raised by nobody — a work run has no utterance
                    // to point at, and inventing one would be worse than
                    // pointing at nothing.
                    //
                    // Quoting, not threading — in a 1:1 DM: the answer stays in the main
                    // flow with the question attached. Everywhere else it carries both
                    // columns (규칙 1: belonging and aim are not one spelling): the thread it
                    // belongs to, the message it answers. At a channel's top level those two
                    // are the same message, and the client does not draw a quote that points
                    // at the thread's own root (#5381).
                    reply_to_id: snapshot.trigger_message_id,
                    client_msg_id: Some(run_id),
                    run_id: Some(run_id),
                    hlc_ts: None,
                    hlc_count: None,
                };
                // B7.2: the same text the channel gets is the text the mention parser reads.
                let mention_body = answer.body.clone().unwrap_or_default();
                // ADR-0240 D4 (#8158): app icon candidates go up with the pictures this run wrote, or as the plain
                // sentence that says they could not.
                let sent = if icon_card {
                    agent_picture::send_answer_with_run_pictures_in_tx(conn, workspace_id, answer)
                        .await?
                        .sent
                } else {
                    send_thread_notice_in_tx(conn, workspace_id, answer).await?
                };

                // #1454 — how the card's keys reach a **streamed** answer.
                //
                // On a streaming turn the send above is a dedupe (stream rule 4):
                // the opening slice wrote this turn's props minutes ago, before
                // the model had written a word of the report, and a deduped send
                // updates nothing. So the report lands as a shallow props patch —
                // the same door an approval decision re-renders its card through.
                //
                // It is written **before** the closing slice on purpose: that
                // slice re-projects the row and broadcasts the whole message
                // (`build_message_edited_payload`), so the card's keys ride the
                // frame every client already applies in place. Patching after it
                // would move the row with no frame to say so, and the timeline
                // would keep rendering the props it was handed until a reload.
                //
                // The guard makes a re-claimed job a no-op rather than a second
                // write: a turn that already committed its report finds the keys
                // on the row and leaves them alone.
                if let Some(report) = report.as_ref() {
                    if !completion_report::already_reported(&sent.message.props) {
                        patch_message_props_in_tx(conn, workspace_id, sent.message.id, report)
                            .await?;
                    }
                }

                // ADR-0155 / #1161 — the closing slice, in the transaction that
                // ends the run.
                //
                // A message still marked `streaming: true` under a terminal run
                // is the one state ADR-0155 asks clients to render defensively;
                // writing the close **here** means the ordinary path never
                // produces it. `body` is absolute, so this slice is also what
                // makes the durable answer authoritative: whatever the windows
                // had grown, the text that stands is the text the provider
                // finally returned (which is not the same string when an OAuth
                // rejection made the turn replay without the sink).
                //
                // A **failed** turn re-states the body it already has instead —
                // freeze and mark, not overwrite. The person reading a half
                // answer when the provider died keeps what they read, and
                // `outcome: "failed"` is what stops that half sentence from
                // wearing a finished one's clothes. The degraded Korean notice
                // this path would otherwise have posted has nowhere to go on a
                // streamed turn (the `client_msg_id` join makes it the same
                // message), and replacing the answer with it would delete the
                // evidence to say "something went wrong" — which the frozen
                // message plus the terminal run already say. (Unless the
                // provider itself took the half back: then the notice stands
                // where it was, marked failed all the same.)
                let open_rev = open_stream_rev(&sent.message.props);
                let closed_stream = match open_rev {
                    Some(rev) => {
                        let frozen = sent.message.body.clone().unwrap_or_default();
                        let (slice_body, close_outcome) = match outcome {
                            TurnOutcome::Succeeded => (mention_body.as_str(), None),
                            TurnOutcome::Silent => {
                                (mention_body.as_str(), Some(StreamCloseOutcome::Failed))
                            }
                            TurnOutcome::Failed(_) => {
                                (frozen.as_str(), Some(StreamCloseOutcome::Failed))
                            }
                        };
                        let refusal = momo_messaging::close_stream_with_masked_body_in_tx(
                            conn,
                            workspace_id,
                            sent.message.id,
                            agent_member_id,
                            slice_body,
                            StreamEdit {
                                rev: rev + 1,
                                is_final: true,
                                outcome: close_outcome,
                                provisional: false,
                                over_rest: false,
                                refuse_closed: false,
                            },
                            EditedFrameRefs::OmitForNonAppRole,
                        )
                        .await?;
                        match refusal {
                            Ok(_) => true,
                            // The domain refused the close — in practice only a
                            // message a human deleted mid-turn. The run still
                            // ends; the answer that would have been finalized no
                            // longer exists, so nothing downstream may treat this
                            // as a delivery.
                            Err(refused) => {
                                tracing::warn!(
                                    run_id = %run_id,
                                    message_id = %sent.message.id,
                                    refused = %refused,
                                    "closing slice refused; the streamed answer stays open"
                                );
                                false
                            }
                        }
                    }
                    None => false,
                };

                let output = json!({
                    "schema": "momo.agent_run.output.v0",
                    "source": "agent_worker.turn.v0",
                    "message_id": sent.message.id,
                    "seq": sent.message.seq,
                });
                // ADR-0004 §Rotation: a 401/403 leaves the reason
                // `provider_auth_failed`, distinct from a generic provider
                // failure, so an operator reading the run can tell "the token is
                // dead" from "the provider is down" without correlating logs.
                //
                // `reason` is the provider's redacted text, NOT the message
                // body: since goal B8 H2 the body is a fixed Korean sentence, so
                // reading it back here would have made every failed run record
                // say the same thing and lost the only copy of what went wrong.
                let error = outcome.failure_code().map(|code| {
                    json!({
                        "code": code,
                        "reason": failure_reason
                            .clone()
                            .or_else(|| sent.message.body.clone())
                            .unwrap_or_default(),
                    })
                });
                finish_run_in_tx(conn, run_id, outcome.succeeded(), &output, error.as_ref())
                    .await?;
                // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
                momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id)
                    .await?;

                // The progress rail is told the turn is over (goal SRV-B3c).
                // THIS is the path a default deployment takes — `AGENT_GATEWAY_MODE`
                // is `worker` unless an operator chose otherwise — so a fix that
                // only covered the gateway callback would have left every real
                // run ending in silence.
                emit_terminal_agent_status(
                    conn,
                    workspace_id,
                    snapshot.channel_id,
                    snapshot.agent_member_id,
                    run_id,
                    if outcome.succeeded() {
                        RunStatus::Succeeded
                    } else {
                        RunStatus::Failed
                    },
                )
                .await?;

                record_spent_in_tx(conn, &spent, &snapshot).await?;

                // B7.2 — A2A. After the ledger row, and that position is the
                // argument: the row above is part of this chain's spend,
                // so a ceiling evaluated before it would always be one turn
                // stale and could be overshot by the very hop it is meant to
                // stop.
                //
                // The second guard is **first delivery**, and #1161 is why it
                // needs saying that way. It used to be spelled `!sent.deduped`,
                // which was the same thing while every answer arrived in one
                // write: a re-claimed job got the message back deduped, and
                // re-running the routing on it would spend a second step and
                // write a second audit row for a delegation that already
                // happened. On a streamed turn the send is *always* a dedupe —
                // the pump opened the message — so that spelling would have
                // silently retired A2A for every streaming agent. What actually
                // distinguishes the two is which write made the answer final:
                // the close above happens exactly once per run, because the
                // second one finds `streaming: false` and does nothing.
                let first_delivery = !sent.deduped || closed_stream;
                // #3396 — an owner-key agent speaks for one person on that
                // person's key; what it says does not spawn team agents on the
                // team's key (the cost and the context would cross over).
                let owner_key_agent = momo_agent::agent_owner_only_brain_in_tx(
                    conn,
                    workspace_id,
                    snapshot.agent_member_id,
                )
                .await?
                    == momo_agent::OwnerOnlyBrain::OwnerKey;
                let (delegated, blocked) =
                    if delegates && first_delivery && !owner_key_agent && !is_signal_commit {
                        let routed = route_a2a_mentions_with_shared_runner_in_tx(
                            conn,
                            A2aSend {
                                workspace_id,
                                channel_id: snapshot.channel_id,
                                message_id: sent.message.id,
                                message_seq: sent.message.seq,
                                root_id: sent.message.root_id,
                                author_agent_member_id: snapshot.agent_member_id,
                                source_run_id: run_id,
                                body: &mention_body,
                                hlc_ts: sent.message.hlc_ts,
                                gateway_enabled,
                                context_max_messages,
                                limits: a2a_limits,
                            },
                            &shared_runner_allowed_models,
                        )
                        .await?;
                        (routed.delegated.len(), routed.blocked.len())
                    } else {
                        (0, 0)
                    };

                // ADR-0245 CQ2-1, and the last statement there is: the answer and the end of
                // its job are one commit, or neither is there.
                end.close_in_tx(conn, &claim, None).await?;
                Ok(TurnCommit::Committed { delegated, blocked })
            })
        })
        .await?;
        if matches!(commit, TurnCommit::Committed { .. }) {
            self.spend.written(job);
        }

        // ADR-0155 — after the transaction, never inside it.
        //
        // A suppressed commit wrote nothing, so a turn that streamed has its
        // message sitting open mid-sentence and this is the one closing PATCH
        // that marks it. Doing it in the commit transaction would make a
        // cosmetic write able to fail the whole commit and get the job retried —
        // and the retry would find the same cancelled run and try again forever.
        if let Some(outcome) = commit.closing_outcome() {
            self.close_stopped_stream(workspace_id, run_id, outcome, false)
                .await;
        }
        Ok(commit)
    }

    /// One best-effort closing PATCH on the message a stopped turn left open
    /// (ADR-0155).
    ///
    /// Every failure mode ends in a log line and nothing else, which is the
    /// decision and not an omission: the ADR chose defensive client rendering
    /// over a server sweeper, so a message left `final: false` under a terminal
    /// run still draws the same tail. Escalating here would trade a correct
    /// cancel for a stuck job.
    ///
    /// `between_attempts` marks the freeze a retried turn leaves while its job waits out a
    /// backoff (always `Failed`): the same write, but provisional — the block says it is a
    /// pause (`provisional: true`), announces nothing, and is still found by the turn's
    /// terminal close, even when no attempt reopens it (ADR-0204 증보 1 D8-a).
    async fn close_stopped_stream(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
        outcome: StreamCloseOutcome,
        between_attempts: bool,
    ) {
        debug_assert!(
            !between_attempts || outcome == StreamCloseOutcome::Failed,
            "the freeze between attempts is always a failure"
        );
        let closed = if between_attempts {
            stream::freeze_run_stream_between_attempts(&self.pool, workspace_id, run_id).await
        } else {
            stream::close_run_stream(&self.pool, workspace_id, run_id, outcome).await
        };
        match closed {
            // The common case today: the turn posted its answer in one write, so
            // there was never an open stream to close. Silent on purpose.
            Ok(None) => {}
            Ok(Some(message_id)) => tracing::info!(
                run_id = %run_id,
                message_id = %message_id,
                outcome = outcome.wire(),
                between_attempts,
                "streamed message {}",
                if between_attempts {
                    "frozen until the next attempt"
                } else {
                    "closed with the run that ended"
                }
            ),
            Err(error) => tracing::warn!(
                run_id = %run_id,
                outcome = outcome.wire(),
                error = %error,
                "stream close failed; the message stays open and clients render defensively"
            ),
        }
    }

    // -----------------------------------------------------------------------
    // settlement
    // -----------------------------------------------------------------------

    /// A transient failure: hand the job back with a backoff, or — once the
    /// attempt budget is spent — tell the user and stop (Swift `requeueJob`
    /// :2706-2735, including the "write the degraded message on the last
    /// attempt, not on every one" rule).
    async fn settle_retryable(
        &self,
        job: &ClaimedAgentJob,
        reason: &str,
        endpoint: &ProviderEndpoint,
    ) -> Settlement {
        let reason = redact_secrets(reason, &endpoint.bearer);
        // ADR-0217 증보 3 (#8097): a turn nobody called for is not tried again.
        if let Some(ended) = Box::pin(self.end_failed_if_unasked(job)).await {
            return ended;
        }
        if job.attempts >= self.config.max_attempts {
            return self.settle_last_attempt(job, &reason).await;
        }
        let backoff = backoff_seconds(job.attempts);
        tracing::warn!(
            outbox_id = job.id,
            attempts = job.attempts,
            backoff_seconds = backoff,
            reason,
            "transient job failure; requeueing"
        );
        // Swift `updateRunStatus(.error)` runs before the requeue decision
        // (:555), so a run that is between attempts reads as `failed` rather
        // than `running`. That is not cosmetic: G1's live-run count
        // (`live_run_count_in_tx`) treats `running` as occupying the agent's
        // concurrency slot, so a run left `running` across a backoff would hold
        // the semaphore for a turn that is not executing. The retry re-claims it
        // because `failed` is in the claimable set.
        match job_run_id(job) {
            Some(run_id) => self.give_back(job, run_id, backoff, &reason, None).await,
            None => self.hand_back(job, backoff, &reason, true, None).await,
        }
    }

    /// Give this attempt up, with what is `left` of the turn (ADR-0245 CQ2-8). The run reads `failed` until the
    /// next claim and the job goes back in line `delay` seconds from now, in one transaction (CQ2-4). If the job
    /// is over already — this attempt's own commit went through and only its reply was lost — nothing is marked,
    /// and what is in the room stands.
    async fn give_back(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        delay: i64,
        reason: &str,
        left: Option<Left>,
    ) -> Settlement {
        let retry = AfterFailure::Retry {
            delay,
            reason: reason.to_string(),
            left: left.clone(),
        };
        match self.mark_run_failed(job, run_id, reason, retry).await {
            Ok(Marked::AsAsked) => Settlement::Requeued,
            Ok(Marked::OverBefore) => Settlement::Skipped,
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            // The run could not be marked; the job goes back on its own.
            Err(JobTxError::Db(_)) => self.hand_back(job, delay, reason, true, left).await,
        }
    }

    /// Put the job back in line, to be taken again `delay` seconds from now. `spend = false` is a wait, not
    /// an attempt.
    async fn hand_back(
        &self,
        job: &ClaimedAgentJob,
        delay: i64,
        reason: &str,
        spend: bool,
        left: Option<Left>,
    ) -> Settlement {
        let claim = job.clone();
        let reason = reason.to_string();
        let back = with_job_tx(&self.pool, job.workspace_id, move |conn| {
            Box::pin(async move {
                give_back_in_tx(conn, &claim, delay, &reason, spend, left.as_ref()).await
            })
        })
        .await;
        match back {
            Ok(()) => Settlement::Requeued,
            Err(JobTxError::NotMine) => {
                tracing::warn!(
                    outbox_id = job.id,
                    "the job is no longer this claim's to hand back"
                );
                Settlement::Skipped
            }
            // It comes back by itself, once its lease has run out.
            Err(JobTxError::Db(error)) => {
                tracing::error!(outbox_id = job.id, error = %error, "requeue failed");
                Settlement::Requeued
            }
        }
    }

    /// The attempts are spent: the run fails, the room is told, the job is over. No model is asked — this
    /// is also where a job goes that comes back after its last attempt (ADR-0245 CQ3-3), because the worker
    /// that had it died with it, or before it could say the sentence.
    async fn settle_last_attempt(&self, job: &ClaimedAgentJob, reason: &str) -> Settlement {
        if let Some(ended) = Box::pin(self.end_failed_if_unasked(job)).await {
            return ended;
        }
        tracing::error!(
            outbox_id = job.id,
            attempts = job.attempts,
            reason,
            "max attempts reached"
        );
        let note = format!("max attempts: {reason}");
        let payload = serde_json::from_str::<AgentJobPayload>(&job.payload).ok();
        let Some((payload, run_id)) =
            payload.and_then(|payload| payload.run_id.map(|run_id| (payload, run_id)))
        else {
            self.settle_failed(job, &note).await;
            return Settlement::Failed;
        };
        match self
            .mark_run_failed(job, run_id, reason, AfterFailure::KeepOpen)
            .await
        {
            Ok(Marked::OverBefore) => return Settlement::Skipped,
            Err(JobTxError::NotMine) => return self.job_was_lost(job, run_id),
            // A run that could not be marked is marked by the sentence's own transaction.
            Ok(Marked::AsAsked) | Err(JobTxError::Db(_)) => {}
        }
        let settlement = self
            .write_failure_turn(
                job,
                &payload,
                run_id,
                reason,
                degraded_provider_message(),
                TurnOutcome::Failed(PROVIDER_FAILED),
                note,
            )
            .await;
        if settlement == Settlement::Failed {
            // ADR-0201 증보 v3 B13-I7 (#4967): the run has failed for good, so the team AI's
            // task of it (if any) ends with it — its note must not outlive the run.
            self.team_ai_task_end_failed(job.workspace_id, run_id).await;
        }
        settlement
    }

    /// A non-retryable failure: say so in the channel, fail the run, bill the
    /// (zero-token) turn, and settle the job `failed`.
    async fn settle_terminal_failure(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        reason: &str,
        endpoint: &ProviderEndpoint,
    ) -> Settlement {
        let reason = redact_secrets(reason, &endpoint.bearer);
        self.write_failure_turn(
            job,
            payload,
            run_id,
            &reason,
            degraded_provider_message(),
            TurnOutcome::Failed(PROVIDER_FAILED),
            reason.clone(),
        )
        .await
    }

    /// The provider answered and said nothing: a failure in the same words as any other, and not asked again. A 200
    /// with no text is not an answer — treating it as one would commit an empty message and a `succeeded` run, which
    /// reads as "the agent chose to say nothing".
    async fn settle_silent_answer(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
    ) -> Settlement {
        let reason = "provider returned no text";
        tracing::warn!(outbox_id = job.id, run_id = %run_id, reason, "empty completion");
        self.write_failure_turn(
            job,
            payload,
            run_id,
            reason,
            degraded_provider_message(),
            TurnOutcome::Silent,
            reason.to_string(),
        )
        .await
    }

    /// A refresh that did not produce a token (ADR-0147 결정 2: "갱신 실패 = run
    /// 실패 + 사용자 가시 오류(재로그인 안내)").
    ///
    /// A transient shape (no answer, 5xx) still goes through the ordinary retry
    /// budget — the grant is probably fine and the endpoint is having a moment.
    /// Everything else is terminal, and the message says the one thing that
    /// repairs it, because nobody can re-authorise an OAuth grant from inside a
    /// chat channel.
    async fn settle_refresh_failure(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        error: &RefreshError,
        transport: &ResolvedTransport,
    ) -> Settlement {
        // Redacted against the grant as well as the presented bearer: an OAuth
        // error body can quote the token it refused.
        let reason = redact_secrets(&error.to_string(), &transport.endpoint.bearer);
        let reason = match transport.oauth() {
            Some(credential) => redact_secrets(&reason, &credential.refresh_token),
            None => reason,
        };
        if error.is_retryable() {
            return self
                .settle_retryable(
                    job,
                    &format!("token refresh failed: {reason}"),
                    &transport.endpoint,
                )
                .await;
        }
        let (body, code) = if matches!(error, RefreshError::VaultClosed(_)) {
            (MODEL_VAULT_SENTENCE, MODEL_VAULT_CLOSED)
        } else {
            (relogin_message(), PROVIDER_AUTH_FAILED)
        };
        let note = format!("token refresh failed: {reason}");
        let outcome = TurnOutcome::Failed(code);
        self.write_failure_turn(job, payload, run_id, &reason, body, outcome, note)
            .await
    }

    /// The user-visible half of a failed turn, and the end of its job (`note` is what the job's row says):
    /// one transaction. If the database refuses it the job goes back with the sentence it owes (ADR-0245
    /// CQ2-8): nobody but the person would notice that it was never said.
    #[allow(clippy::too_many_arguments)]
    async fn write_failure_turn(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        reason: &str,
        body: &'static str,
        outcome: TurnOutcome,
        note: String,
    ) -> Settlement {
        // ADR-0217 증보 3 (#8097): nobody called for this turn, so nobody is told that it failed.
        if let Some(ended) = Box::pin(self.end_unasked(job, payload, WhyNot::NoAnswer)).await {
            return ended;
        }
        let code = outcome.failure_code().unwrap_or(PROVIDER_FAILED);
        let props = failure_props(payload, run_id, code);
        let told = self
            .commit_turn(
                job,
                payload,
                run_id,
                Some(body.to_string()),
                props,
                outcome,
                // The provider's own words, redacted, going to the run record
                // rather than to the channel (goal B8 H2).
                Some(reason),
                // A failed turn reports no completion (#1454). The card is the
                // record of finished work, and this turn did not finish.
                None,
                read_floor::ReadFloorSnapshot::Exempt,
                TurnEnd::Failed(note.clone()),
            )
            .await;
        match told {
            Ok(_) => {}
            Err(JobTxError::NotMine) => return self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                tracing::error!(
                    outbox_id = job.id,
                    run_id = %run_id,
                    error = %error,
                    "failure notice commit failed"
                );
                let end = End::Sentence(code.to_string());
                return self.leave_end(job, run_id, end, reason).await;
            }
        }
        self.settle_failed(job, &note).await;
        Settlement::Failed
    }

    /// Move the run to `failed` without writing a message, and do with its job what `then` says, in the
    /// same transaction.
    ///
    /// ADR-0155 — "without writing a message" is still true of the *run record*,
    /// but a turn that was already streaming has a half-grown message in the
    /// channel, and this is where it learns it is over. The comment below about
    /// there being "no message in the channel to imply it" was written for a
    /// world where a dying turn left nothing behind; on the streaming path it
    /// leaves a sentence that stops mid-word, which is worse than nothing until
    /// it is marked.
    ///
    /// The freeze a failure leaves in the channel is provisional when another attempt follows it
    /// ([`AfterFailure::Retry`]) — marked as a pause, announcing
    /// nothing, expected to be reopened by the retry; a failure that ends the turn closes the
    /// stream for good, and that close is the one that tells the asker (ADR-0204 증보 1 D8-a,
    /// #3987). It finds a block an earlier attempt froze even when no attempt reopened it:
    /// a provider that is still down on the last attempt fails before it streams a word.
    async fn mark_run_failed(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &str,
        then: AfterFailure,
    ) -> Result<Marked, JobTxError> {
        let workspace_id = job.workspace_id;
        let lease_seconds = self.config.lease_seconds;
        let claim = job.clone();
        let reason = reason.to_string();
        let retrying = matches!(then, AfterFailure::Retry { .. });
        let result = with_result_tx(&self.pool, job, move |conn| {
            let (claim, reason, then) = (claim.clone(), reason.clone(), then.clone());
            Box::pin(async move {
                let snapshot = lock_gateway_run_in_tx(conn, workspace_id, run_id).await?;
                // A human's cancellation outranks a provider's failure, and
                // `finish_run_in_tx` carries no status guard of its own. Whatever
                // was to follow the failure, nothing follows this.
                if let Some((why, stream)) = snapshot
                    .as_ref()
                    .and_then(|snapshot| over_before(snapshot.status))
                {
                    let why = match &then {
                        AfterFailure::Close(note) => note.as_str(),
                        AfterFailure::Retry { .. } | AfterFailure::KeepOpen => why,
                    };
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(why)).await?;
                    return Ok((Marked::OverBefore, stream));
                }
                if let Some(snapshot) = &snapshot {
                    let error = json!({"code": PROVIDER_FAILED, "reason": reason});
                    finish_run_in_tx(conn, run_id, false, &json!({}), Some(&error)).await?;
                    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
                    momo_messaging::status_reaction::on_run_terminal_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                    )
                    .await?;
                    // A turn that died before it could answer still ended, and the
                    // badge has to learn that from somewhere (goal SRV-B3c). This is
                    // the path where it matters most: on the non-streaming path
                    // there is no message in the channel to imply it either.
                    emit_terminal_agent_status(
                        conn,
                        workspace_id,
                        snapshot.channel_id,
                        snapshot.agent_member_id,
                        run_id,
                        RunStatus::Failed,
                    )
                    .await?;
                }
                match then {
                    AfterFailure::Retry {
                        delay,
                        reason,
                        left,
                    } => {
                        give_back_in_tx(conn, &claim, delay, &reason, true, left.as_ref()).await?;
                    }
                    // ADR-0245 CQ2-5: not closed — the sentence that follows does that — but
                    // checked, or an owner that has lost the job would fail the new one's run.
                    AfterFailure::KeepOpen => {
                        if !begin_claimed_job_in_tx(conn, &claim, lease_seconds).await? {
                            return Err(JobTxError::NotMine);
                        }
                    }
                    AfterFailure::Close(note) => {
                        close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(&note)).await?;
                    }
                }
                Ok((
                    Marked::AsAsked,
                    snapshot.is_some().then_some(StreamCloseOutcome::Failed),
                ))
            })
        })
        .await;
        // Only after the run is durably over. Marking a message
        // 「응답이 끊김」 while the run row still says `running` would put a
        // verdict in the channel that the run record contradicts — and this
        // path is also reached between retry attempts, where the next
        // attempt may yet answer. A run a person stopped is closed as stopped, not as
        // failed: the reader must not be told that the provider died when they pressed stop.
        match result {
            Ok((marked, stream)) => {
                if let Some(outcome) = stream {
                    let provisional = retrying && marked == Marked::AsAsked;
                    self.close_stopped_stream(job.workspace_id, run_id, outcome, provisional)
                        .await;
                }
                Ok(marked)
            }
            Err(error) => {
                tracing::warn!(run_id = %run_id, error = %error, "run failure transition failed");
                Err(error)
            }
        }
    }

    /// A run that may not go on: `failed`, its job closed with it, and nothing said in the room. `note` is
    /// what the job's row says.
    async fn close_failed_run(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &str,
        note: &str,
    ) -> Settlement {
        let closed = self
            .mark_run_failed(job, run_id, reason, AfterFailure::Close(note.to_string()))
            .await
            .map(|_| ());
        let end = End::Failed(reason.to_string());
        self.after_closing(job, run_id, closed, note, end).await
    }

    /// [`Self::close_failed_run`] for a turn that has asked its model: what it spent is written with it.
    async fn close_failed_run_with_usage(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &str,
    ) -> Settlement {
        let closed = self.mark_run_failed_with_usage(job, run_id, reason).await;
        let end = End::Failed(reason.to_string());
        self.after_closing(job, run_id, closed, reason, end).await
    }

    /// The run's time ran out: `timed_out`, its job closed with it, and nothing said in the room.
    async fn close_timed_out_run(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &str,
    ) -> Settlement {
        let closed = self
            .mark_run_timed_out_with_usage(job, run_id, reason)
            .await;
        let end = End::TimedOut(reason.to_string());
        self.after_closing(job, run_id, closed, SUPPRESSED_RUN_TIMED_OUT, end)
            .await
    }

    /// What follows a transaction that ended a run without a word in the room: nothing. If the database refused
    /// it, that `end` is left for the next claim (ADR-0245 CQ2-8) — the turn may have run a tool by now, and
    /// must not begin again.
    async fn after_closing(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        closed: Result<(), JobTxError>,
        note: &str,
        end: End,
    ) -> Settlement {
        match closed {
            Ok(()) => {
                self.settle_done(job, Some(note)).await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(_)) => self.leave_end(job, run_id, end, note).await,
        }
    }

    /// The job is somebody else's, or over. What this attempt had to say is not said, and the job is left
    /// alone; what it spent is written like any other's ([`Self::process`]).
    fn job_was_lost(&self, job: &ClaimedAgentJob, run_id: Uuid) -> Settlement {
        tracing::warn!(
            outbox_id = job.id,
            run_id = %run_id,
            attempts = job.attempts,
            "the job is no longer this claim's; the attempt leaves nothing"
        );
        Settlement::Skipped
    }

    /// Terminal failure for a multi-turn private-tool loop cap stop (step cap or
    /// token cap) that also records the accumulated model usage into
    /// `usage_ledger` and closes the job in the same `FOR UPDATE` transaction (#7388).
    async fn mark_run_failed_with_usage(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &str,
    ) -> Result<(), JobTxError> {
        let workspace_id = job.workspace_id;
        let claim = job.clone();
        let reason = reason.to_string();
        let spent = self.spend.of(job);
        let result = with_result_tx(&self.pool, job, move |conn| {
            let (claim, reason, spent) = (claim.clone(), reason.clone(), spent.clone());
            Box::pin(async move {
                let snapshot = lock_gateway_run_in_tx(conn, workspace_id, run_id)
                    .await?
                    .filter(|snapshot| over_before(snapshot.status).is_none());
                if let Some(snapshot) = &snapshot {
                    let error = json!({"code": PROVIDER_FAILED, "reason": reason});
                    finish_run_in_tx(conn, run_id, false, &json!({}), Some(&error)).await?;
                    momo_messaging::status_reaction::on_run_terminal_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                    )
                    .await?;
                    emit_terminal_agent_status(
                        conn,
                        workspace_id,
                        snapshot.channel_id,
                        snapshot.agent_member_id,
                        run_id,
                        RunStatus::Failed,
                    )
                    .await?;
                    if let Some(spent) = &spent {
                        record_spent_in_tx(conn, spent, snapshot).await?;
                    }
                }
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(&reason)).await?;
                Ok(snapshot.is_some())
            })
        })
        .await;
        self.after_marking_with_usage(job, run_id, result).await
    }

    /// What the two `…_with_usage` transitions do once they are over: the spend is written with them, and a
    /// message the turn left open is closed.
    async fn after_marking_with_usage(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        marked: Result<bool, JobTxError>,
    ) -> Result<(), JobTxError> {
        match marked {
            Ok(true) => {
                self.spend.written(job);
                self.close_stopped_stream(
                    job.workspace_id,
                    run_id,
                    StreamCloseOutcome::Failed,
                    false,
                )
                .await;
                Ok(())
            }
            Ok(false) => Ok(()),
            Err(error) => {
                tracing::warn!(run_id = %run_id, error = %error, "run transition with usage failed");
                Err(error)
            }
        }
    }

    /// Terminal `timed_out` transition for a run that hit its wall-clock
    /// timeout or `agent_run.deadline_at`, recording accumulated model usage and closing the job in
    /// the same `FOR UPDATE` transaction (#7388).
    async fn mark_run_timed_out_with_usage(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &str,
    ) -> Result<(), JobTxError> {
        let workspace_id = job.workspace_id;
        let claim = job.clone();
        let reason = reason.to_string();
        let spent = self.spend.of(job);
        let result = with_result_tx(&self.pool, job, move |conn| {
            let (claim, reason, spent) = (claim.clone(), reason.clone(), spent.clone());
            Box::pin(async move {
                let snapshot = lock_gateway_run_in_tx(conn, workspace_id, run_id)
                    .await?
                    .filter(|snapshot| over_before(snapshot.status).is_none());
                if let Some(snapshot) = &snapshot {
                    let error = json!({"code": "run_timed_out", "reason": reason});
                    momo_db::sqlx::query(
                        "UPDATE agent_run \
                            SET status = 'timed_out'::run_status, \
                                error = $2, \
                                deadline_at = NULL, \
                                updated_at = now(), \
                                finished_at = now() \
                          WHERE id = $1",
                    )
                    .bind(run_id)
                    .bind(&error)
                    .execute(&mut *conn)
                    .await?;
                    momo_messaging::status_reaction::on_run_terminal_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                    )
                    .await?;
                    emit_terminal_agent_status(
                        conn,
                        workspace_id,
                        snapshot.channel_id,
                        snapshot.agent_member_id,
                        run_id,
                        RunStatus::TimedOut,
                    )
                    .await?;
                    if let Some(spent) = &spent {
                        record_spent_in_tx(conn, spent, snapshot).await?;
                    }
                }
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(SUPPRESSED_RUN_TIMED_OUT))
                    .await?;
                Ok(snapshot.is_some())
            })
        })
        .await;
        self.after_marking_with_usage(job, run_id, result).await
    }

    /// Close the job of a road that had nothing to write. It is also the net under the roads that did: their
    /// own transaction has closed the job by then, and finding nothing to close is normal.
    async fn settle_done(&self, job: &ClaimedAgentJob, reason: Option<&str>) {
        self.settle(job, JobEnd::Done, reason).await;
    }

    /// [`Self::settle_done`] for a turn that failed.
    async fn settle_failed(&self, job: &ClaimedAgentJob, reason: &str) {
        self.settle(job, JobEnd::Failed, Some(reason)).await;
    }

    async fn settle(&self, job: &ClaimedAgentJob, end: JobEnd, reason: Option<&str>) {
        if let Err(error) = settle_claimed_job(&self.pool, job, end, reason).await {
            // At-least-once: the job is taken again once its lease has run out, and what
            // is there by then (the run's state, the attempts) says that nothing is left to run.
            tracing::error!(outbox_id = job.id, end = ?end, error = %error, "closing the job failed");
        }
    }

    // -----------------------------------------------------------------------
    // what an attempt spent (ADR-0245 CQ2-9, `spend`)
    // -----------------------------------------------------------------------

    /// The company has answered: from here on this attempt has spent `usage`, whatever becomes of the answer.
    fn note_spend(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        usage: Option<ChatUsage>,
        searches: i32,
    ) {
        let spent = self.spent(job, payload, run_id, usage, searches);
        self.spend.note(job, spent);
    }

    /// An answer that was cut off while it was being written has been paid for, and nobody said how much: as much as that
    /// call can have cost is counted on top of what the turn had spent (`so_far`), like any call that is cut off.
    fn note_cut_off(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        so_far: (Option<ChatUsage>, i32),
        (endpoint, request, prompt_chars): (&ProviderEndpoint, &ChatRequest, usize),
        error: &ProviderError,
    ) {
        if !matches!(error, ProviderError::CutOff(_)) {
            return;
        }
        let ceiling = output_ceiling(endpoint, request, self.config.max_output_tokens);
        let spent = self
            .spent(job, payload, run_id, so_far.0, so_far.1)
            .with_a_call_cut_off(prompt_chars, ceiling);
        self.spend.note(job, spent);
    }

    /// What this attempt has spent. One that never reached a model has a row to write all the same: it says
    /// that nothing was measured.
    fn spent_so_far(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
    ) -> Spent {
        self.spend
            .of(job)
            .unwrap_or_else(|| self.spent(job, payload, run_id, None, 0))
    }

    fn spent(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        usage: Option<ChatUsage>,
        searches: i32,
    ) -> Spent {
        Spent {
            row: Uuid::new_v4(),
            workspace_id: job.workspace_id,
            run_id,
            agent_member_id: payload.agent_member_id,
            channel_id: payload.channel_id,
            report: turn_report(payload, usage),
            model: payload.model_or(&self.config.default_model).to_string(),
            searches,
        }
    }

    /// The turn is over. What it spent and no transaction of its own has written gets its ledger row here:
    /// the person stopped it, the job was somebody else's by then, the write was undone, another attempt
    /// follows.
    async fn write_unwritten_spend(&self, attempt: Uuid) {
        let Some(spent) = self.spend.take(attempt) else {
            return;
        };
        let run_id = spent.run_id;
        let written = with_tenant_tx(&self.pool, spent.workspace_id, move |conn| {
            Box::pin(async move { spent.record_in_tx(conn).await })
        })
        .await;
        if let Err(error) = written {
            tracing::error!(
                run_id = %run_id,
                error = %error,
                "what this attempt spent is not in the ledger"
            );
        }
    }

    fn provider_is_configured(&self, transport: &ResolvedTransport) -> bool {
        transport_is_configured(transport, &self.config.provider)
    }

    async fn prepare_welcome(
        &self,
        job: &mut ClaimedAgentJob,
        payload: &mut AgentJobPayload,
    ) -> WelcomePrep {
        if payload.welcome_kind.as_deref() == Some(WelcomeKind::Closer.as_key()) {
            self.settle_done(job, Some("welcome closer reserved")).await;
            return WelcomePrep::StaticPosted;
        }
        // KM4, KM8: the key may have been added since A1, inside the link
        // cache's poll interval. Check the stored row before spending a greeting.
        let checked = self.resolve_transport_with_cache(false).await;
        let transport = checked.transport;
        // #6773 — only the default identity greets from the closed list, so only it asks (a DB
        // error here retries rather than guess).
        let default_identity = match self
            .is_default_identity(job.workspace_id, payload.agent_member_id)
            .await
        {
            Ok(default_identity) => default_identity,
            Err(error) => {
                return self
                    .welcome_retry(job, &format!("default identity check: {error}"), &transport)
                    .await;
            }
        };
        if default_identity {
            let (ws, id, agent, channel) = (
                job.workspace_id,
                job.id,
                payload.agent_member_id,
                payload.channel_id,
            );
            let Some(person) = payload.author_member_id else {
                self.settle_failed(job, "welcome missing recipient").await;
                return WelcomePrep::Failed;
            };
            let target = with_tenant_tx(&self.pool, ws, move |conn| {
                Box::pin(cometto::queued_opener_in_tx(
                    conn, ws, id, agent, channel, person,
                ))
            })
            .await;
            match target {
                Ok(Some(target)) => {
                    // Rebuild from the server target. A copied window, resume, trigger,
                    // tool grant or model override must not ride the greeting.
                    let clean = momo_agent::welcome_job_payload(
                        ws,
                        person,
                        &target,
                        WelcomeKind::Opener,
                        &job.method,
                        job.created_at.timestamp_millis(),
                        payload.run_id,
                    );
                    *payload = match serde_json::from_value(clean) {
                        Ok(clean) => clean,
                        Err(_) => {
                            self.settle_failed(job, "invalid welcome target").await;
                            return WelcomePrep::Failed;
                        }
                    };
                    payload.model_source = Some("instance_default".into());
                }
                Ok(None) => {
                    self.settle_done(job, Some("no pending Cometto greeting"))
                        .await;
                    return WelcomePrep::StaticPosted;
                }
                Err(error) => {
                    return self
                        .welcome_retry(job, &format!("welcome binding: {error}"), &transport)
                        .await
                }
            }
        }
        // #8099: one of the team's other keys may be there, and then nothing below is about the first.
        let relays = key_relay::Asking {
            workspace_id: job.workspace_id,
            model: payload.model.clone(),
            row: (payload.follows_instance_default()).then(|| default_ai_role(payload)),
            agent: None,
            allowed: None,
            requester: payload.author_member_id,
            picks_by_recipient: false,
            sends: false,
        };
        let relays = matches!(
            Box::pin(self.relay_first(relays)).await,
            key_relay::First::Ready(..)
        );
        if !relays
            && !self.provider_is_configured(&transport)
            && !self.greets_on_the_workspaces_own_key(job, payload).await
        {
            if checked.read_failed && default_identity {
                // A read that failed is not "no AI": A1 · A2 are once per person, so they are not
                // spent on a guess.
                return self
                    .welcome_retry(job, "provider_link read failed", &transport)
                    .await;
            }
            return self
                .commit_provider_required(job, payload, &transport)
                .await;
        }
        // #6773 (ADR-0201 증보 2026-12-10, 첫 인사 차례의 상태 ②): the key opens but the 「기본 AI」 row
        // the welcome speaks on does not resolve. The default identity still greets from the closed
        // list (A1 · A2), never with the line for a call (A4), and before the opener run exists —
        // the opener key stays unspent for the awakening once the row resolves.
        if !relays && default_identity && payload.follows_instance_default() {
            match self
                .resolve_default_ai_role(DefaultAiRole::Summary, None, &transport)
                .await
            {
                DefaultAiOutcome::Unresolved(_) => {
                    return self
                        .commit_provider_required(job, payload, &transport)
                        .await;
                }
                DefaultAiOutcome::ReadFailed(error) => {
                    return self
                        .welcome_retry(job, &format!("default ai read failed: {error}"), &transport)
                        .await;
                }
                DefaultAiOutcome::NotApplicable | DefaultAiOutcome::Applied { .. } => {}
            }
        }
        match self
            .ensure_welcome_run(job, payload, WelcomeKind::Opener)
            .await
        {
            Ok((run_id, named)) => {
                payload.run_id = Some(run_id);
                job.payload = named;
                WelcomePrep::Ready
            }
            Err(JobTxError::NotMine) => {
                tracing::warn!(
                    outbox_id = job.id,
                    "the welcome job is no longer this claim's; no run is made for it"
                );
                WelcomePrep::Lost
            }
            Err(JobTxError::Db(error)) => {
                tracing::warn!(
                    outbox_id = job.id,
                    error = %error,
                    "welcome opener run create failed"
                );
                match self
                    .settle_retryable(
                        job,
                        &format!("welcome opener: {error}"),
                        &transport.endpoint,
                    )
                    .await
                {
                    Settlement::Failed => WelcomePrep::Failed,
                    _ => WelcomePrep::Requeued,
                }
            }
        }
    }

    /// #8097 — other agents may greet on the workspace's own keys (#7794).
    /// Cometto checks the instance key and summary row (KM4, KM6-10).
    async fn greets_on_the_workspaces_own_key(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> bool {
        let (workspace_id, agent) = (job.workspace_id, payload.agent_member_id);
        let team_ai = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(momo_messaging::team_ai_alias::is_team_ai_member_in_tx(
                conn,
                workspace_id,
                agent,
            ))
        })
        .await;
        if !matches!(team_ai, Ok(false)) {
            return false;
        }
        let model = payload.model_or(&self.config.default_model);
        matches!(
            self.resolve_workspace_team_transport_for_purpose(
                workspace_id,
                momo_settings::KeyUsagePurpose::AutomatedWork,
                Some(model),
            )
            .await,
            WorkspaceTeamTransport::Selected(_)
        )
    }

    /// A welcome that cannot decide now goes back through the ordinary retry.
    async fn welcome_retry(
        &self,
        job: &ClaimedAgentJob,
        reason: &str,
        transport: &ResolvedTransport,
    ) -> WelcomePrep {
        match self
            .settle_retryable(job, &format!("welcome: {reason}"), &transport.endpoint)
            .await
        {
            Settlement::Failed => WelcomePrep::Failed,
            _ => WelcomePrep::Requeued,
        }
    }

    /// #6773 — is `agent_member_id` the workspace's default identity (the one judgement,
    /// `cometto_scripted::is_default_identity_in_tx`), read in its own tenant transaction.
    async fn is_default_identity(
        &self,
        workspace_id: Uuid,
        agent_member_id: Uuid,
    ) -> Result<bool, DbError> {
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                momo_workspace_actions::cometto_scripted::is_default_identity_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await
            })
        })
        .await
    }

    /// The run of this greeting — made now, or found: a person is greeted once — and the job's payload with that run
    /// in it. The server asks for a greeting without a run, so until this commit nobody but this claim could tell which
    /// one the job is for: not the next claim, which has to write what is left of the turn (ADR-0245 CQ2-8), nor the
    /// last attempt, which has to tell the room that it failed.
    async fn ensure_welcome_run(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        kind: WelcomeKind,
    ) -> Result<(Uuid, String), JobTxError> {
        let Some(member_id) = payload.author_member_id else {
            return Err(JobTxError::from(momo_db::sqlx::Error::Protocol(
                "welcome job missing author_member_id".into(),
            )));
        };
        let claim = job.clone();
        let workspace_id = job.workspace_id;
        let agent_member_id = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let prompt = payload.prompt.clone();
        let max_steps = payload.max_steps.unwrap_or(50);
        let trigger = RunTrigger::Welcome {
            workspace_id,
            member_id,
            agent_member_id,
            channel_id,
            kind,
        };
        let idempotency_key = trigger.idempotency_key();
        let input = welcome_run_input(
            workspace_id,
            member_id,
            agent_member_id,
            channel_id,
            kind,
            &prompt,
            &idempotency_key,
        );
        with_job_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let created = create_agent_run_in_tx(
                    conn,
                    workspace_id,
                    NewAgentRun {
                        channel_id,
                        trigger,
                        parent_run_id: None,
                        max_steps,
                        depth: 0,
                        input,
                    },
                )
                .await?;
                let named = name_run_of_claimed_job_in_tx(conn, &claim, created.id).await?;
                Ok((created.id, named))
            })
        })
        .await
    }

    async fn commit_provider_required(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        transport: &ResolvedTransport,
    ) -> WelcomePrep {
        let Some(member_id) = payload.author_member_id else {
            self.settle_failed(job, "welcome job missing author_member_id")
                .await;
            return WelcomePrep::Failed;
        };
        let workspace_id = job.workspace_id;
        let agent_member_id = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let max_steps = payload.max_steps.unwrap_or(50);
        let trigger = RunTrigger::Welcome {
            workspace_id,
            member_id,
            agent_member_id,
            channel_id,
            kind: WelcomeKind::ProviderRequired,
        };
        let idempotency_key = trigger.idempotency_key();
        let input = welcome_run_input(
            workspace_id,
            member_id,
            agent_member_id,
            channel_id,
            WelcomeKind::ProviderRequired,
            PROVIDER_REQUIRED_BODY,
            &idempotency_key,
        );
        let claim = job.clone();
        let outcome = with_result_tx(&self.pool, job, move |conn| {
            let (input, claim) = (input.clone(), claim.clone());
            Box::pin(async move {
                let created = create_agent_run_in_tx(
                    conn,
                    workspace_id,
                    NewAgentRun {
                        channel_id,
                        trigger,
                        parent_run_id: None,
                        max_steps,
                        depth: 0,
                        input,
                    },
                )
                .await?;
                if !created.created {
                    // An earlier job greeted this person: there is nothing to say, and this job is over.
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, None).await?;
                    return Ok(());
                }
                // Asked when the job was taken too; somebody may have become unavailable since (#8175).
                if close_run_if_dm_is_shut_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_member_id,
                    created.id,
                )
                .await?
                {
                    let why = Some(SUPPRESSED_DM_UNAVAILABLE);
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, why).await?;
                    return Ok(());
                }
                // #6773: the sleeping default identity greets from the closed list (A1 · A2) —
                // its own text, the mark on, no reaction; every other agent keeps the line below.
                if momo_workspace_actions::cometto_scripted::is_default_identity_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await?
                {
                    cometto::commit_scripted_welcome_in_tx(
                        conn,
                        cometto::ScriptedWelcome {
                            workspace_id,
                            channel_id,
                            agent_member_id,
                            member_id,
                            run_id: created.id,
                        },
                    )
                    .await?;
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, None).await?;
                    return Ok(());
                }
                mark_run_started_in_tx(conn, created.id).await?;
                // ADR-0200 증보 8 L3 (#6067): a start is a take — the eye, in this tx.
                momo_messaging::status_reaction::on_run_taken_in_tx(conn, workspace_id, created.id)
                    .await?;
                send_message_in_tx(
                    conn,
                    workspace_id,
                    NewMessage {
                        channel_id,
                        author_member_id: agent_member_id,
                        message_type: MessageType::Text,
                        body: Some(PROVIDER_REQUIRED_BODY.to_string()),
                        props: json!({
                            "run_id": created.id,
                            "source": "agent_worker.welcome.provider_required.v1",
                            "welcome_kind": "provider-required",
                            "author_member_id": member_id,
                        }),
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: Some(created.id),
                        run_id: Some(created.id),
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, WELCOME_AUDIT_PROVIDER_REQUIRED)
                        .by(agent_member_id)
                        .about(member_id)
                        .run(created.id)
                        .with_schema(
                            WELCOME_AUDIT_SCHEMA,
                            json!({
                                "kind": "provider-required",
                                "channel_id": channel_id,
                            }),
                        ),
                )
                .await?;
                finish_run_in_tx(
                    conn,
                    created.id,
                    true,
                    &json!({ "source": "welcome.provider_required" }),
                    None,
                )
                .await?;
                // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
                momo_messaging::status_reaction::on_run_terminal_in_tx(
                    conn,
                    workspace_id,
                    created.id,
                )
                .await?;
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, None).await?;
                Ok(())
            })
        })
        .await;
        match outcome {
            Ok(()) => {
                self.settle_done(job, None).await;
                WelcomePrep::StaticPosted
            }
            Err(JobTxError::NotMine) => {
                tracing::warn!(
                    outbox_id = job.id,
                    "the welcome job is no longer this claim's; nothing is posted"
                );
                WelcomePrep::Lost
            }
            Err(JobTxError::Db(error)) => {
                tracing::warn!(
                    outbox_id = job.id,
                    error = %error,
                    "welcome provider-required commit failed"
                );
                match self
                    .settle_retryable(
                        job,
                        &format!("welcome provider-required: {error}"),
                        &transport.endpoint,
                    )
                    .await
                {
                    Settlement::Failed => WelcomePrep::Failed,
                    _ => WelcomePrep::Requeued,
                }
            }
        }
    }

    /// E3 (#3938): is the job's agent marked as running its owner's apps while the
    /// job's author is not that owner? Read live, in the job's own workspace.
    ///
    /// #3948 (ADR-0203 증보 K2-3): a 「커넥터 시험」 agent (marked and pinned to the
    /// operator's env link) is also not run while the workspace has any number of
    /// active people but one — counted now, so a job queued before the second
    /// person joined is closed unrun. The operator's attestations are the server's
    /// environment and are judged where the job is written (the mention and
    /// work-request gates); this worker does not read them (REMAINING).
    async fn connector_owner_refusal(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Result<Option<ConnectorRefusal>, momo_db::DbError> {
        let (workspace_id, agent_member_id) = (job.workspace_id, payload.agent_member_id);
        let author = payload.author_member_id;
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let owner =
                    momo_agent::agent_connector_owner_in_tx(conn, workspace_id, agent_member_id)
                        .await?;
                let Some(owner) = owner else {
                    return Ok(None);
                };
                if author != Some(owner) {
                    return Ok(Some(ConnectorRefusal::NonOwner));
                }
                let facts =
                    momo_agent::connector_trial_facts_in_tx(conn, workspace_id, agent_member_id)
                        .await?;
                Ok(facts
                    .is_some_and(|facts| facts.active_humans != 1)
                    .then_some(ConnectorRefusal::TrialMembers))
            })
        })
        .await
    }

    /// ADR-0229 R22 (#6666): is the job's channel an archived public or private
    /// channel? ADR-0241 D6 (#8175): or a conversation that takes nothing new? Read live, in
    /// the job's own workspace, at claim time.
    async fn room_shut(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Result<Option<RoomShut>, momo_db::DbError> {
        let (workspace_id, channel_id) = (job.workspace_id, payload.channel_id);
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let by = DmWriter::AgentOrServer;
                momo_messaging::room_shut_in_tx(conn, workspace_id, channel_id, by).await
            })
        })
        .await
    }

    /// ADR-0241 D6 (#8175): close a job whose conversation takes nothing new any more: the run
    /// `cancelled` (code `dm_unavailable`), an answer an earlier attempt had begun stopped where
    /// it is, the job `done`. No model call, nothing posted, nothing retried.
    async fn settle_dm_unavailable(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let (channel_id, agent_member_id) = (payload.channel_id, payload.agent_member_id);
        let run_id = payload.run_id;
        let closed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Some(run_id) = run_id {
                    lock_run_first_in_tx(conn, workspace_id, run_id).await?;
                    close_run_for_shut_dm_in_tx(
                        conn,
                        workspace_id,
                        channel_id,
                        agent_member_id,
                        run_id,
                    )
                    .await?;
                }
                Ok(())
            })
        })
        .await;
        if let Err(error) = closed {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(job, &format!("dm-unavailable close: {error}"), &endpoint)
                .await;
        }
        self.settle_done(job, Some(SUPPRESSED_DM_UNAVAILABLE)).await;
        Settlement::Skipped
    }

    /// ADR-0229 R22 (#6666): close a job whose channel was archived after it was
    /// queued: the run `cancelled` (code `channel_archived`), its status eye off,
    /// the job `done`. No model call, nothing posted, nothing retried.
    async fn settle_channel_archived(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let run_id = payload.run_id;
        let closed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Some(run_id) = run_id {
                    close_run_for_archived_channel_in_tx(conn, workspace_id, run_id).await?;
                }
                Ok(())
            })
        })
        .await;
        if let Err(error) = closed {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(job, &format!("channel-archived close: {error}"), &endpoint)
                .await;
        }
        self.settle_done(job, Some(CHANNEL_ARCHIVED_CLOSED)).await;
        Settlement::Skipped
    }

    /// #7794 AC4: is the job's channel a private channel where the agent no longer holds
    /// active channel membership? Read live in the job's own workspace.
    async fn private_channel_membership_missing(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Result<bool, momo_db::DbError> {
        let (workspace_id, channel_id, agent_member_id) = (
            job.workspace_id,
            payload.channel_id,
            payload.agent_member_id,
        );
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                private_channel_membership_missing_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_member_id,
                )
                .await
            })
        })
        .await
    }

    /// #7794 AC4: close a job whose channel became private without active agent membership:
    /// the run `cancelled` (`private_channel_access_revoked`), status eye off, outbox `done`.
    /// Zero model calls, nothing posted, nothing retried.
    async fn settle_private_channel_access_revoked(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let run_id = payload.run_id;
        let closed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Some(run_id) = run_id {
                    close_run_for_private_channel_access_revoked_in_tx(conn, workspace_id, run_id)
                        .await?;
                }
                Ok(())
            })
        })
        .await;
        if let Err(error) = closed {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(
                    job,
                    &format!("private-channel access close: {error}"),
                    &endpoint,
                )
                .await;
        }
        self.settle_done(job, Some(PRIVATE_CHANNEL_ACCESS_REVOKED_CLOSED))
            .await;
        Settlement::Skipped
    }

    /// ADR-0229 D1-8 · R18 (#7658): is the job's agent an archived team agent?
    async fn agent_archived(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Result<bool, momo_db::DbError> {
        let (workspace_id, agent_member_id) = (job.workspace_id, payload.agent_member_id);
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                momo_agent::is_agent_archived_in_tx(conn, workspace_id, agent_member_id).await
            })
        })
        .await
    }

    /// ADR-0229 D1-8 · R18 (#7658): close a job whose team agent was archived:
    /// the run `cancelled` (`team_agent_archived`), its status eye off, the job `done`.
    /// Zero model calls, zero tool calls, nothing posted.
    async fn settle_agent_archived(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let run_id = payload.run_id;
        let closed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Some(run_id) = run_id {
                    close_run_for_archived_agent_in_tx(conn, workspace_id, run_id).await?;
                }
                Ok(())
            })
        })
        .await;
        if let Err(error) = closed {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(job, &format!("agent-archived close: {error}"), &endpoint)
                .await;
        }
        self.settle_done(job, Some(TEAM_AGENT_ARCHIVED_CLOSED))
            .await;
        Settlement::Skipped
    }

    /// E3 (#3938): close a job the worker must not run because its author is not
    /// the connector owner (or, #3948, because the trial's workspace grew): the
    /// run `cancelled`, one audit row naming the reason, the job `done`. No model
    /// call, nothing retried.
    async fn settle_connector_owner_refused(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        refusal: ConnectorRefusal,
    ) -> Settlement {
        let (workspace_id, agent_member_id) = (job.workspace_id, payload.agent_member_id);
        let run_id = payload.run_id;
        let (code, reason) = (refusal.code(), refusal.reason());
        let closed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Some(run_id) = run_id {
                    momo_agent::cancel_run_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        &json!({"code": code, "reason": "job queued before the agent was marked or the workspace grew"}),
                    )
                    .await?;
                    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
                    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
                }
                let mut entry = AuditEntry::new(workspace_id, "agent.connector_owner.job_closed")
                    .about(agent_member_id)
                    .with_schema(
                        "momo.agent_connector_owner.job_closed.v0",
                        json!({"reason": reason}),
                    );
                if let Some(run_id) = run_id {
                    entry = entry.run(run_id);
                }
                write_audit(conn, &entry).await?;
                Ok(())
            })
        })
        .await;
        if let Err(error) = closed {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(job, &format!("connector-owner close: {error}"), &endpoint)
                .await;
        }
        self.settle_done(job, Some(code)).await;
        Settlement::Skipped
    }

    /// Which kind of `owner_only` agent is the job's agent, if any? Read in the
    /// job's own workspace (RLS), from the two columns migrations 089 and 117
    /// make one-way.
    async fn agent_owner_only_brain(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
    ) -> Result<momo_agent::OwnerOnlyBrain, momo_db::DbError> {
        let agent_member_id = payload.agent_member_id;
        let workspace_id = job.workspace_id;
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                momo_agent::agent_owner_only_brain_in_tx(conn, workspace_id, agent_member_id).await
            })
        })
        .await
    }

    /// #2897 — a turn with no team key: close the run `failed`, and say why in
    /// the conversation as a #2871 system line in the agent's name (the way
    /// out is 설정 › AI 연결), at most once per person, thread and window. One
    /// transaction: run close, line, audit and rail frame commit together
    /// through the single message path. No model is called and nothing is
    /// retried — only an operator adding a key changes the answer.
    ///
    /// #6773 — the sleeping default identity says `sleeping` (A3 no AI · A4 unreachable) from the
    /// closed list instead, as its own text line (`settle_refused_turn_as`).
    async fn settle_provider_required(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        sleeping: momo_workspace_actions::cometto_scripted::ScriptedLine,
    ) -> Settlement {
        self.settle_refused_turn_as(
            job,
            payload,
            run_id,
            HostedSkipReason::ProviderRequired,
            json!({"code": PROVIDER_REQUIRED, "reason": "no team key"}),
            cometto::call_line(payload, sleeping),
        )
        .await
    }

    /// #2924 (review-2922 M1) — a job for a subscription (`owner_only`) agent
    /// reached the team worker. That agent runs only in its owner's own
    /// runtime over its hosted connection (ADR-0193 D1·D4), so the team key
    /// must never answer for it — not even for the owner, and not when the
    /// connection row is gone and every entry door's hosted check had nothing
    /// to see. Closed as the #2871 「연결 안 됨」 line, the same sentence the
    /// mention route says for a subscription agent with no live connection.
    async fn settle_owner_only_refused(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
    ) -> Settlement {
        self.settle_refused_turn(
            job,
            payload,
            run_id,
            HostedSkipReason::ConnectionUnavailable,
            json!({"code": OWNER_ONLY_NOT_WORKER, "reason": "subscription agent"}),
        )
        .await
    }

    /// #7790 (로5) — a revoked personal key closes silently with 0 outbound sends and 0 channel
    /// messages written (still audited as `agent.personal_key.unavailable` and run `failed`).
    async fn settle_personal_key_revoked_silent(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        reason: &'static str,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let agent_member_id = payload.agent_member_id;
        let audit = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, PERSONAL_KEY_UNAVAILABLE_AUDIT)
                        .run(run_id)
                        .about(agent_member_id)
                        .with_schema(
                            PERSONAL_KEY_UNAVAILABLE_AUDIT_SCHEMA,
                            json!({"reason": reason, "run_id": run_id}),
                        ),
                )
                .await?;
                Ok(())
            })
        })
        .await;
        if let Err(error) = audit {
            return self
                .settle_retryable(
                    job,
                    &format!("personal key audit failed: {error}"),
                    &personal::neutral_endpoint(),
                )
                .await;
        }
        self.close_failed_run(job, run_id, reason, reason).await
    }

    /// #3396 — a turn for an owner-key agent whose owner's key is not there
    /// (revoked, never issued, the owner left, or unreadable). Closed as the
    /// agent's own line, with an audit row naming the reason; the team key is
    /// never tried. `reason` is a fixed label, not a message from a provider.
    async fn settle_personal_key_unavailable(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        reason: &'static str,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let agent_member_id = payload.agent_member_id;
        let audit = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, PERSONAL_KEY_UNAVAILABLE_AUDIT)
                        .run(run_id)
                        .about(agent_member_id)
                        .with_schema(
                            PERSONAL_KEY_UNAVAILABLE_AUDIT_SCHEMA,
                            json!({"reason": reason, "run_id": run_id}),
                        ),
                )
                .await?;
                Ok(())
            })
        })
        .await;
        if let Err(error) = audit {
            return self
                .settle_retryable(
                    job,
                    &format!("personal key audit failed: {error}"),
                    &personal::neutral_endpoint(),
                )
                .await;
        }
        self.settle_refused_turn(
            job,
            payload,
            run_id,
            HostedSkipReason::PersonalKeyUnavailable,
            json!({"code": PERSONAL_KEY_UNAVAILABLE, "reason": reason}),
        )
        .await
    }

    /// Close a turn the worker must not run: the run `failed`, one #2871
    /// system line (throttled per person, thread, reason and window), audit, rail frame and the end
    /// of the job, all in one transaction. No model is called; the job is done.
    ///
    /// A stream an earlier attempt left behind is ended after that transaction, as a separate
    /// best-effort write ([`Self::close_stopped_stream`]) — only when this call finished the
    /// run (a cancelled or vanished run is left to its own paths).
    async fn settle_refused_turn(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        reason: HostedSkipReason,
        error: Value,
    ) -> Settlement {
        self.settle_refused_turn_as(job, payload, run_id, reason, error, None)
            .await
    }

    /// [`Self::settle_refused_turn`], with the closed-list line a **sleeping default identity**
    /// says instead of the system line (#6773). `sleeping` is only a candidate: the transaction asks
    /// `is_default_identity_in_tx`, and every other agent keeps the line below unchanged.
    async fn settle_refused_turn_as(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        reason: HostedSkipReason,
        error: Value,
        sleeping: Option<momo_workspace_actions::cometto_scripted::ScriptedLine>,
    ) -> Settlement {
        // ADR-0217 증보 3 (#8097): nor why it could not begin.
        if let Some(ended) = Box::pin(self.end_unasked(job, payload, WhyNot::NoModel)).await {
            return ended;
        }
        let author_member_id = payload.author_member_id;
        let now = self.scripted_clock.as_ref().map(|clock| clock());
        let code = error
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or(reason.as_str())
            .to_string();
        let workspace_id = job.workspace_id;
        let channel_id = payload.channel_id;
        let agent_member_id = payload.agent_member_id;
        // The person the line is for. A job with no author (an A2A child's
        // author is the delegating agent) still gets a line, keyed on the agent.
        let recipient = payload.author_member_id.unwrap_or(agent_member_id);
        let trigger_message_id = payload.trigger_message_id.unwrap_or(run_id);
        let claim = job.clone();
        let note = code.clone();
        let result = with_result_tx(&self.pool, job, move |conn| {
            let (error, claim, note) = (error.clone(), claim.clone(), note.clone());
            Box::pin(async move {
                let Some(snapshot) = lock_gateway_run_in_tx(conn, workspace_id, run_id)
                    .await?
                    .filter(|snapshot| snapshot.status != RunStatus::Cancelled)
                else {
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(&note)).await?;
                    return Ok(false);
                };
                // Asked when the job was taken too; somebody may have become unavailable since (#8175).
                if close_run_if_dm_is_shut_in_tx(
                    conn,
                    workspace_id,
                    snapshot.channel_id,
                    snapshot.agent_member_id,
                    run_id,
                )
                .await?
                {
                    let why = Some(SUPPRESSED_DM_UNAVAILABLE);
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, why).await?;
                    return Ok(false);
                }
                if let Some(line) = sleeping {
                    if momo_workspace_actions::cometto_scripted::is_default_identity_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                    )
                    .await?
                    {
                        cometto::settle_scripted_turn_in_tx(
                            conn,
                            &snapshot,
                            cometto::ScriptedTurn {
                                workspace_id,
                                run_id,
                                line,
                                author_member_id,
                                trigger_message_id,
                                error,
                                now,
                            },
                        )
                        .await?;
                        close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(&note)).await?;
                        return Ok(true);
                    }
                }
                // #4646 (ADR-0148 증보, ADR-0186 증보 v6 R-c): this line stands in for an answer,
                // so it stands where the answer would have — under the request's thread, or
                // under the request itself at a channel's top level, the main flow in a 1:1 DM
                // (`snapshot.trigger_root_id`, decided once in the statement that locked the
                // run). The **throttle** is deliberately unchanged and keys on the channel,
                // whatever place the request was made in: `notice_thread_key`'s own rule is that
                // the channel's top level is one conversation, so a person who keeps calling an
                // agent that cannot answer is not handed a fresh line for every call.
                let thread_key = notice_thread_key(channel_id, None);
                let key = hosted_skip_notice_key(
                    agent_member_id,
                    channel_id,
                    thread_key,
                    recipient,
                    reason,
                );
                let recent = lock_and_find_recent_server_notice_in_tx(
                    conn,
                    RecentNotice {
                        key: &key,
                        workspace_id,
                        channel_id,
                        author_member_id: agent_member_id,
                        source: HOSTED_SKIP_NOTICE_SOURCE,
                        kind_prop: "reason",
                        kind: reason.as_str(),
                        recipient_member_id: recipient,
                        thread_key,
                        window_seconds: HOSTED_SKIP_NOTICE_THROTTLE_SECONDS,
                    },
                )
                .await?;
                let mut detail = json!({
                    "notice": HOSTED_SKIP_NOTICE_KIND,
                    "reason": reason.as_str(),
                    "channel_id": channel_id,
                    "trigger_message_id": trigger_message_id,
                    "thread_key": thread_key,
                    "run_id": run_id,
                });
                let action = if recent {
                    HOSTED_SKIP_NOTICE_THROTTLED_ACTION
                } else {
                    let name = agent_display_name_in_tx(conn, workspace_id, agent_member_id)
                        .await?
                        .unwrap_or_else(|| "에이전트".to_string());
                    // ADR-0201 증보 v2 H3: the team AI says the team-AI sentence
                    // when there is no key to answer on — still no model call.
                    let no_key = matches!(
                        reason,
                        HostedSkipReason::ProviderRequired | HostedSkipReason::DefaultAiUnresolved
                    );
                    let body = if no_key
                        && momo_workspace_actions::team_ai::read_state_in_tx(conn, workspace_id)
                            .await?
                            .is_team_ai(agent_member_id)
                    {
                        momo_workspace_actions::team_ai::NO_KEY_SENTENCE.to_string()
                    } else {
                        hosted_skip_notice_body(reason, &name)
                    };
                    // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
                    let line = momo_messaging::mask_agent_line_in_tx(
                        conn,
                        workspace_id,
                        NewMessage {
                            channel_id,
                            author_member_id: agent_member_id,
                            message_type: MessageType::System,
                            body: Some(body),
                            props: hosted_skip_notice_props(
                                reason,
                                agent_member_id,
                                recipient,
                                thread_key,
                                trigger_message_id,
                            ),
                            root_id: snapshot.trigger_root_id,
                            reply_to_id: None,
                            // One line per run, whatever re-claims the job.
                            client_msg_id: Some(run_id),
                            run_id: Some(run_id),
                            hlc_ts: None,
                            hlc_count: None,
                        },
                    )
                    .await?;
                    let sent = send_run_line_in_tx(conn, workspace_id, line).await?;
                    if let Some(object) = detail.as_object_mut() {
                        object.insert("notice_message_id".into(), json!(sent.message.id));
                    }
                    HOSTED_SKIP_NOTICE_POSTED_ACTION
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, action)
                        .by(recipient)
                        .about(agent_member_id)
                        .run(run_id)
                        .with_schema(HOSTED_SKIP_NOTICE_AUDIT_SCHEMA, detail),
                )
                .await?;
                finish_run_in_tx(conn, run_id, false, &json!({}), Some(&error)).await?;
                // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
                momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id)
                    .await?;
                emit_terminal_agent_status(
                    conn,
                    workspace_id,
                    snapshot.channel_id,
                    snapshot.agent_member_id,
                    run_id,
                    RunStatus::Failed,
                )
                .await?;
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some(&note)).await?;
                Ok(true)
            })
        })
        .await;
        match result {
            Ok(finished) => {
                // ADR-0204 증보 1 D8-a: a refusal can end a turn that an earlier attempt had
                // already streamed into — the attempt froze its half answer for a retry
                // (`provisional`), and the retry is refused before it runs (the key was
                // removed, the pin came undone). The notice above dedupes into that very
                // message (`client_msg_id = run_id`), so nothing else ends it: end the
                // stream here, like every other path that finishes the run. A turn that never
                // streamed finds nothing to close.
                if finished {
                    self.close_stopped_stream(
                        workspace_id,
                        run_id,
                        StreamCloseOutcome::Failed,
                        false,
                    )
                    .await;
                }
                self.settle_done(job, Some(&code)).await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                tracing::warn!(
                    outbox_id = job.id,
                    error = %error,
                    code = %code,
                    "refused-turn commit failed"
                );
                // A DB error: requeue under the ordinary budget. The endpoint
                // passed is the (unused) env one, only for redaction.
                let endpoint = self.resolve_transport().await.endpoint;
                self.settle_retryable(job, &format!("{code}: {error}"), &endpoint)
                    .await
            }
        }
    }

    // -----------------------------------------------------------------------
    // 「기본 AI」 team rows (#3041, ADR-0147 증보 2026-09-28)
    // -----------------------------------------------------------------------

    /// Which model, and on which team link, this turn runs — when the agent chose
    /// none of its own.
    ///
    /// Precedence: the agent's own model > the operator's row > `AGENT_MODEL` —
    /// and at the address of a company we know, a placeholder among them is
    /// answered by [`model_to_send`](AgentWorker::model_to_send) (#8097).
    /// `agent.model` is `NOT NULL`, so the model's name cannot say whether it was
    /// chosen. The server says so on the payload (`model_source`, #3147): only
    /// `instance_default` applies the row; `agent` (or an absent key) never reads
    /// it — even when the agent's model happens to equal `AGENT_MODEL`.
    ///
    /// The row names a cascade position and the endpoint label it had when
    /// chosen. Position 0 is the head link this turn already resolved; a
    /// position from 1 is a `provider_link_chain` hop. Either way the row is used
    /// only when the position **still shows that label**; anything else is
    /// [`DefaultAiOutcome::Unresolved`] and the caller refuses the turn — never a
    /// different provider, never a different model (ADR-0135 D1).
    async fn resolve_default_ai(
        &self,
        payload: &AgentJobPayload,
        run_id: Uuid,
        head: &ResolvedTransport,
    ) -> DefaultAiOutcome {
        if !payload.follows_instance_default() {
            return DefaultAiOutcome::NotApplicable;
        }
        self.resolve_default_ai_role(default_ai_role(payload), Some(run_id), head)
            .await
    }

    /// The 「기본 AI」 row that answers for `role` ([`answering_row`]: for the summary, the
    /// `team_agent` row while nobody picked one, #8097) against the head transport — the part of
    /// [`resolve_default_ai`](AgentWorker::resolve_default_ai) that has nothing to do with
    /// an agent job, so the memory summary worker (#3162, role `summary`) shares the
    /// label comparison, the chain-hop decrypt and the honest-failure shape instead of
    /// re-deriving them. `NotApplicable` = no stored row answers for the role.
    async fn resolve_default_ai_role(
        &self,
        role: DefaultAiRole,
        run_id: Option<Uuid>,
        head: &ResolvedTransport,
    ) -> DefaultAiOutcome {
        let (row, chain) = {
            let mut conn = match self.pool.acquire().await {
                Ok(conn) => conn,
                Err(error) => return DefaultAiOutcome::ReadFailed(error.to_string()),
            };
            let rows = match read_default_ai(&mut conn).await {
                Ok(rows) => rows,
                Err(error) => return DefaultAiOutcome::ReadFailed(error.to_string()),
            };
            let Some(row) = answering_row(&rows, role).cloned() else {
                return DefaultAiOutcome::NotApplicable;
            };
            let chain = if row.link_position >= 1 {
                match read_chain(&mut conn).await {
                    Ok(chain) => chain,
                    Err(error) => return DefaultAiOutcome::ReadFailed(error.to_string()),
                }
            } else {
                Vec::new()
            };
            (row, chain)
        };
        let unresolved = |current: Option<String>| {
            DefaultAiOutcome::Unresolved(DefaultAiUnresolved {
                role: row.role,
                position: row.link_position,
                stored_label: row.link_endpoint_label.clone(),
                current_label: current,
            })
        };
        if row.link_position == 0 {
            let now = redacted_endpoint_label(&head.endpoint.base_url);
            if head.endpoint.source == VAULT_CLOSED_SOURCE
                || head.endpoint.base_url.trim().is_empty()
                || now != row.link_endpoint_label
            {
                return unresolved(Some(now));
            }
            return DefaultAiOutcome::Applied {
                role: row.role,
                hop_transport: None,
                model_id: row.model_id,
            };
        }
        let Some(entry) = chain
            .iter()
            .find(|entry| entry.position == row.link_position)
        else {
            return unresolved(None);
        };
        let now = redacted_endpoint_label(&entry.base_url);
        if now != row.link_endpoint_label || !entry.enabled {
            return unresolved(Some(now));
        }
        if self.check_vault_epoch_gate().await.is_err() {
            return unresolved(Some(now));
        }
        let hop = self
            .config
            .provider_link_master_key
            .as_deref()
            .and_then(|key| {
                if entry.is_confirmed_unmigrated() {
                    if !self.config.model_vault_legacy_read_enabled {
                        return None;
                    }
                    decrypt_chain_entry(entry, key)
                } else {
                    let reader = self.model_vault_reader(key).ok()?;
                    decrypt_chain_entry_for_vault(entry, &reader).ok()
                }
            })
            .filter(|hop| !hop.base_url.trim().is_empty() && !hop.bearer.trim().is_empty());
        let Some(hop) = hop else {
            // A hop whose key will not open is a link that is not there.
            return unresolved(Some(now));
        };
        tracing::debug!(run_id = ?run_id, position = row.link_position, "default ai row: chain hop");
        DefaultAiOutcome::Applied {
            role: row.role,
            hop_transport: Some(ResolvedTransport {
                endpoint: ProviderEndpoint {
                    base_url: hop.base_url,
                    bearer: hop.bearer,
                    source: ProviderSource::Database.as_str(),
                    wire: ProviderWire::for_credential(&hop.credential),
                    account_id: None,
                },
                credential: hop.credential,
                // A hop is never re-sealed by a turn.
                link_updated_at_ms: None,
                link_vault_meta: None,
                key_ref_id: Some(entry.id),
                relay: None,
            }),
            model_id: row.model_id,
        }
    }

    /// The row no longer points where it was chosen: no model is called. The
    /// operator gets an audit row (position and the two redacted labels — no
    /// URL, no key), the caller gets the #2871 line, the run closes `failed`.
    async fn settle_default_ai_unresolved(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        detail: DefaultAiUnresolved,
    ) -> Settlement {
        tracing::warn!(
            run_id = %run_id,
            role = detail.role.as_str(),
            position = detail.position,
            "default ai row does not resolve; refusing the turn"
        );
        let workspace_id = job.workspace_id;
        let audit = json!({
            "role": detail.role.as_str(),
            "link_position": detail.position,
            "stored_label": detail.stored_label,
            "current_label": detail.current_label,
            "run_id": run_id,
        });
        let written = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, DEFAULT_AI_UNRESOLVED_AUDIT)
                        .run(run_id)
                        .with_schema(DEFAULT_AI_UNRESOLVED_AUDIT_SCHEMA, audit),
                )
                .await?;
                Ok(())
            })
        })
        .await;
        if let Err(error) = written {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(job, &format!("default ai audit failed: {error}"), &endpoint)
                .await;
        }
        // #6773: for the sleeping default identity this is A4 — an attached AI it cannot reach. Not
        // on a welcome: the default identity's welcome decided this before its opener run
        // (`prepare_welcome`), and A4 is the line for a call.
        self.settle_refused_turn_as(
            job,
            payload,
            run_id,
            HostedSkipReason::DefaultAiUnresolved,
            json!({"code": DEFAULT_AI_UNRESOLVED, "reason": "default ai link changed"}),
            cometto::call_line(
                payload,
                momo_workspace_actions::cometto_scripted::ScriptedLine::AiUnreachable,
            ),
        )
        .await
    }

    // -----------------------------------------------------------------------
    // per-agent AI link pin (#3873, ADR-0147 증보 2026-10-16)
    // -----------------------------------------------------------------------

    /// Which link, if any, this agent is pinned to — and whether that link can
    /// be called right now.
    ///
    /// A pin **replaces** the team resolution for this agent; it never layers on
    /// top of it. So there is no fallback of any kind: a pin whose link is gone,
    /// changed or unconfigured is [`PinOutcome::Unresolved`] and the caller
    /// refuses the turn. Not the head link, not another hop, not the env link,
    /// not the 「기본 AI」 row (ADR-0135 D1, the rule #3041 and #3396 already
    /// follow).
    ///
    /// * `operator_env` — the operator's env link, only when it is configured
    ///   (a base URL and a real key). The DB link, even if one is stored, is not
    ///   consulted: that is the whole point of the pin.
    /// * `team_link` position 0 — the `provider_link` singleton itself. When the
    ///   head resolved to the env fallback (no DB link, or its key will not
    ///   open) the pin is unresolved; it is never satisfied by env.
    /// * `team_link` position >= 1 — that `provider_link_chain` hop, only while
    ///   it still shows the endpoint label it was pinned on and is enabled.
    async fn resolve_agent_pin(&self, workspace_id: Uuid, agent_member_id: Uuid) -> PinOutcome {
        let read = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                Ok(read_agent_pin(conn, workspace_id, agent_member_id)
                    .await
                    .map_err(|error| match error {
                        PinReadError::Db(db) => PinReadFailure::Db(db),
                        PinReadError::UnknownKind => PinReadFailure::UnknownKind,
                    }))
            })
        })
        .await;
        let pin = match read {
            Err(error) => return PinOutcome::ReadFailed(error.to_string()),
            Ok(Err(PinReadFailure::Db(error))) => return PinOutcome::ReadFailed(error.to_string()),
            Ok(Err(PinReadFailure::UnknownKind)) => {
                // A pin this build cannot read is still a pin: refuse, do not
                // quietly send the agent to the team's key.
                return PinOutcome::Unresolved(PinUnresolved {
                    kind: None,
                    position: None,
                    stored_label: None,
                    current_label: None,
                    reason: "unknown_pin_kind",
                });
            }
            Ok(Ok(None)) => return PinOutcome::NotPinned,
            Ok(Ok(Some(pin))) => pin,
        };
        self.resolve_stored_pin(&pin).await
    }

    async fn resolve_stored_pin(&self, pin: &StoredAgentPin) -> PinOutcome {
        let unresolved = |reason: &'static str, current_label: Option<String>| {
            PinOutcome::Unresolved(PinUnresolved {
                kind: Some(pin.kind),
                position: pin.link_position,
                stored_label: pin.link_endpoint_label.clone(),
                current_label,
                reason,
            })
        };
        if self.check_vault_epoch_gate().await.is_err() {
            return unresolved("vault_restore_sync_required", None);
        }
        match pin.kind {
            PinKind::OperatorEnv => {
                let env = self.env_transport();
                if env.endpoint.base_url.trim().is_empty() || !self.config.provider.key_configured()
                {
                    return unresolved("operator_env_not_configured", None);
                }
                PinOutcome::Applied(Box::new(env), pin.model_route.clone(), pin.kind)
            }
            PinKind::TeamLink => {
                let (Some(position), Some(stored_label)) =
                    (pin.link_position, pin.link_endpoint_label.as_deref())
                else {
                    return unresolved("pin_malformed", None);
                };
                if position == 0 {
                    let head = self.resolve_transport().await;
                    if head.endpoint.source != ProviderSource::Database.as_str() {
                        // The stored link is gone or unreadable and the head fell
                        // back to env: the pin must not follow it there.
                        return unresolved("team_link_missing", None);
                    }
                    let now = redacted_endpoint_label(&head.endpoint.base_url);
                    if now != stored_label {
                        return unresolved("team_link_changed", Some(now));
                    }
                    if !self.provider_is_configured(&head) {
                        return unresolved("team_link_unusable", Some(now));
                    }
                    return PinOutcome::Applied(Box::new(head), None, pin.kind);
                }
                let chain = {
                    let mut conn = match self.pool.acquire().await {
                        Ok(conn) => conn,
                        Err(error) => return PinOutcome::ReadFailed(error.to_string()),
                    };
                    match read_chain(&mut conn).await {
                        Ok(chain) => chain,
                        Err(error) => return PinOutcome::ReadFailed(error.to_string()),
                    }
                };
                let Some(entry) = chain.iter().find(|entry| entry.position == position) else {
                    return unresolved("team_link_missing", None);
                };
                let now = redacted_endpoint_label(&entry.base_url);
                if now != stored_label {
                    return unresolved("team_link_changed", Some(now));
                }
                if !entry.enabled {
                    return unresolved("team_link_disabled", Some(now));
                }
                if self.check_vault_epoch_gate().await.is_err() {
                    return unresolved("team_link_unusable", Some(now));
                }
                let hop = self
                    .config
                    .provider_link_master_key
                    .as_deref()
                    .and_then(|key| {
                        if entry.is_confirmed_unmigrated() {
                            if !self.config.model_vault_legacy_read_enabled {
                                return None;
                            }
                            decrypt_chain_entry(entry, key)
                        } else {
                            let reader = self.model_vault_reader(key).ok()?;
                            decrypt_chain_entry_for_vault(entry, &reader).ok()
                        }
                    })
                    .filter(|hop| {
                        !hop.base_url.trim().is_empty()
                            && !hop.bearer.trim().is_empty()
                            && !is_unsafe_secret(&hop.bearer)
                    });
                let Some(hop) = hop else {
                    // A hop whose key will not open (or is a dev placeholder) is a link
                    // that is not there.
                    return unresolved("team_link_unusable", Some(now));
                };
                tracing::debug!(position, "agent pin: chain hop");
                PinOutcome::Applied(
                    Box::new(ResolvedTransport {
                        endpoint: ProviderEndpoint {
                            base_url: hop.base_url,
                            bearer: hop.bearer,
                            source: ProviderSource::Database.as_str(),
                            wire: ProviderWire::for_credential(&hop.credential),
                            account_id: None,
                        },
                        credential: hop.credential,
                        // A hop is never re-sealed by a turn.
                        link_updated_at_ms: None,
                        link_vault_meta: None,
                        key_ref_id: Some(entry.id),
                        relay: None,
                    }),
                    None,
                    pin.kind,
                )
            }
        }
    }

    /// The pin does not resolve: no model is called. The operator gets an audit
    /// row (kind, position, the two redacted labels, a fixed reason; no URL, no
    /// key), the caller gets the #2871 line, the run closes `failed`.
    async fn settle_pinned_link_unresolved(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        detail: PinUnresolved,
    ) -> Settlement {
        tracing::warn!(
            run_id = %run_id,
            reason = detail.reason,
            "pinned agent link does not resolve; refusing the turn"
        );
        let workspace_id = job.workspace_id;
        let agent_member_id = payload.agent_member_id;
        let audit = json!({
            "kind": detail.kind.map(PinKind::as_str),
            "link_position": detail.position,
            "stored_label": detail.stored_label,
            "current_label": detail.current_label,
            "reason": detail.reason,
            "run_id": run_id,
        });
        let written = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, PIN_UNRESOLVED_AUDIT)
                        .run(run_id)
                        .about(agent_member_id)
                        .with_schema(PIN_UNRESOLVED_AUDIT_SCHEMA, audit),
                )
                .await?;
                Ok(())
            })
        })
        .await;
        if let Err(error) = written {
            let endpoint = self.resolve_transport().await.endpoint;
            return self
                .settle_retryable(job, &format!("agent pin audit failed: {error}"), &endpoint)
                .await;
        }
        // #6773: for the sleeping default identity this is A4 — an attached AI it cannot reach.
        self.settle_refused_turn_as(
            job,
            payload,
            run_id,
            HostedSkipReason::PinnedLinkUnresolved,
            json!({"code": PINNED_LINK_UNRESOLVED, "reason": "pinned link unavailable"}),
            Some(momo_workspace_actions::cometto_scripted::ScriptedLine::AiUnreachable),
        )
        .await
    }

    // -----------------------------------------------------------------------
    // provider resolution (ADR-0004 증보 1 P-1b)
    // -----------------------------------------------------------------------

    /// The operator's env link as a transport (`HERMES_BASE_URL` +
    /// `HERMES_API_KEY`). Shared by the head resolution's fallback and by an
    /// agent pinned to `operator_env` (#3873), so the two can never be two
    /// spellings of "the env link".
    fn env_transport(&self) -> ResolvedTransport {
        ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: self.config.provider.base_url.clone(),
                bearer: self.config.provider.bearer.clone(),
                source: ProviderSource::Environment.as_str(),
                // The env transport is `HERMES_API_KEY` against a gateway; it has
                // no envelope, so it keeps the wire it has always spoken.
                wire: ProviderWire::ChatCompletions,
                account_id: None,
            },
            credential: LinkCredential::Bearer(self.config.provider.bearer.clone()),
            // Env credentials are never written back: there is nothing to write
            // them to, and the absent guard makes that structural rather than a
            // rule someone has to remember.
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: None,
            relay: None,
        }
    }

    fn vault_closed_transport() -> ResolvedTransport {
        ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: String::new(),
                bearer: String::new(),
                source: VAULT_CLOSED_SOURCE,
                wire: ProviderWire::ChatCompletions,
                account_id: None,
            },
            credential: LinkCredential::Bearer(String::new()),
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: None,
            relay: None,
        }
    }

    /// The transport for this turn: the operator's `provider_link` when it is
    /// present, decryptable and usable; else the env transport.
    ///
    /// The read sets **no** `app.provider_link_admin` GUC, matching Swift
    /// `WorkerProviderLinkStore` (:56-59): the worker connects as the BYPASSRLS
    /// `momo_worker` role and bypasses the operator-only RLS policy by design —
    /// migration 039 §RLS explicitly anticipates "a future worker-side resolver
    /// reads+decrypts the row locally". No RLS change is required.
    pub async fn resolve_endpoint(&self) -> ProviderEndpoint {
        self.resolve_transport().await.endpoint
    }

    /// [`resolve_endpoint`](AgentWorker::resolve_endpoint) plus the credential
    /// behind it, which is what an OAuth turn needs in order to refresh itself.
    pub async fn resolve_transport(&self) -> ResolvedTransport {
        self.resolve_transport_checked().await.transport
    }

    pub(crate) fn model_vault_reader(
        &self,
        master_key: &str,
    ) -> Result<momo_settings::ModelVaultReader, VaultError> {
        self.config
            .model_vault
            .reader(master_key)
            .map(|r| r.with_legacy_read_enabled(self.config.model_vault_legacy_read_enabled))
    }

    pub(crate) async fn check_vault_epoch_gate(
        &self,
    ) -> Result<(), momo_settings::VaultEpochBlocked> {
        let Some(path) = self.config.model_vault_epoch_ledger_path.as_deref() else {
            return Ok(());
        };
        momo_settings::verify_vault_epoch_gate_in_pg(
            &self.pool,
            self.config.model_vault.installation_id.as_deref(),
            path,
        )
        .await
        .map(|_| ())
    }

    /// The name `asked` (blank: `AGENT_MODEL`) goes out as at `endpoint` — the one order of
    /// [`momo_workspace_actions::model_name`] (#8097), for every way this worker asks a model.
    pub(crate) fn model_to_send(&self, endpoint: &ProviderEndpoint, asked: &str) -> String {
        model_to_send(&endpoint.base_url, asked, &self.config.default_model).to_string()
    }

    /// Resolve a workspace-scoped team key for `purpose` (ADR-0228 D3/D4 발1 · #7794).
    ///
    /// * Zero workspace team keys registered → [`WorkspaceTeamTransport::NoWorkspaceKeys`]
    ///   (caller keeps the existing installation-key path unchanged).
    /// * Any workspace team key registered + `model_key_issuance_enabled == false` →
    ///   [`WorkspaceTeamTransport::Blocked`] (0 transmissions, 0 installation fallback).
    /// * Any workspace team key registered + `model_key_issuance_enabled == true` →
    ///   selects the first active, enabled workspace key whose `usage_flags.allows(purpose)`
    ///   and `allowed_models` permit `model` — by the name it goes out as at that key's address
    ///   (#8097) — (primary 0 → fallbacks 1..=8), opened as v2 with
    ///   `endpoint.source = WORKSPACE_TEAM_KEY_SOURCE`.
    pub async fn resolve_workspace_team_transport_for_purpose(
        &self,
        workspace_id: Uuid,
        purpose: momo_settings::KeyUsagePurpose,
        model: Option<&str>,
    ) -> WorkspaceTeamTransport {
        if self.check_vault_epoch_gate().await.is_err() {
            return WorkspaceTeamTransport::Blocked("vault_restore_sync_required");
        }
        let asked = model.unwrap_or_default().to_string();
        let agent_model = self.config.default_model.clone();
        let read_result =
            momo_db::with_worker_workspace_key_tx(&self.pool, workspace_id, move |conn| {
                let (asked, agent_model) = (asked.clone(), agent_model.clone());
                Box::pin(async move {
                    let stored = momo_settings::read_workspace_team_keys_for_worker_in_tx(
                        conn,
                        workspace_id,
                    )
                    .await?;
                    let mut rows = Vec::with_capacity(stored.len());
                    for row in stored {
                        let name =
                            model_to_send(&row.meta.base_url, &asked, &agent_model).to_string();
                        let priced = !row.meta.is_direct_url
                            || momo_settings::read_model_rate_card_in_tx(conn, workspace_id, &name)
                                .await?
                                .is_some();
                        rows.push((row, name, priced));
                    }
                    Ok(rows)
                })
            })
            .await;
        let Ok(mut rows) = read_result else {
            return WorkspaceTeamTransport::ReadFailed("query failed");
        };
        if rows.is_empty() {
            return WorkspaceTeamTransport::NoWorkspaceKeys;
        }
        if !self.config.model_key_issuance_enabled {
            return WorkspaceTeamTransport::Blocked("model_key_issuance_disabled");
        }
        rows.sort_by_key(|(row, ..)| {
            let is_fallback =
                u8::from(row.meta.slot_kind != momo_settings::WorkspaceTeamSlotKind::Primary);
            (is_fallback, row.meta.position)
        });
        for (row, name, priced) in &rows {
            match workspace_team_key_row_eligibility(&row.meta, purpose, name, *priced) {
                WorkspaceTeamRowEligibility::Eligible => {
                    if let Some(transport) = self.open_workspace_team_key_for_execution(row) {
                        return WorkspaceTeamTransport::Selected(transport);
                    }
                }
                WorkspaceTeamRowEligibility::Skip => continue,
                WorkspaceTeamRowEligibility::Block(reason) => {
                    return WorkspaceTeamTransport::Blocked(reason);
                }
            }
        }
        WorkspaceTeamTransport::Blocked("no_eligible_workspace_team_key")
    }

    /// Re-verify a specific workspace team key (`key_ref_id`) immediately before a subsequent
    /// outbound model call in the same run (ADR-0228 D3·D4, #7794).
    ///
    /// Runs under `SET LOCAL ROLE momo_workspace_key_worker` + `SET LOCAL app.workspace_id`.
    /// If the key was revoked, disabled, had `purpose` turned off, does not allow `model`, or is
    /// a direct URL without a rate card for `model`, returns [`WorkspaceTeamTransport::Blocked`]
    /// so the run stops with 0 additional transmissions rather than silently switching keys.
    pub async fn reverify_workspace_team_key_before_send(
        &self,
        workspace_id: Uuid,
        key_ref_id: Option<Uuid>,
        purpose: momo_settings::KeyUsagePurpose,
        model: &str,
    ) -> WorkspaceTeamTransport {
        if self.check_vault_epoch_gate().await.is_err() {
            return WorkspaceTeamTransport::Blocked("vault_restore_sync_required");
        }
        let Some(target_id) = key_ref_id else {
            return WorkspaceTeamTransport::Blocked("workspace_team_key_missing");
        };
        if !self.config.model_key_issuance_enabled {
            return WorkspaceTeamTransport::Blocked("model_key_issuance_disabled");
        }
        let asked = model.to_string();
        let agent_model = self.config.default_model.clone();
        let read_result =
            momo_db::with_worker_workspace_key_tx(&self.pool, workspace_id, move |conn| {
                let (asked, agent_model) = (asked.clone(), agent_model.clone());
                Box::pin(async move {
                    let rows = momo_settings::read_workspace_team_keys_for_worker_in_tx(
                        conn,
                        workspace_id,
                    )
                    .await?;
                    let Some(row) = rows.into_iter().find(|row| row.meta.id == target_id) else {
                        return Ok(None);
                    };
                    let name = model_to_send(&row.meta.base_url, &asked, &agent_model).to_string();
                    let priced = !row.meta.is_direct_url
                        || momo_settings::read_model_rate_card_in_tx(conn, workspace_id, &name)
                            .await?
                            .is_some();
                    Ok(Some((row, name, priced)))
                })
            })
            .await;
        let Ok(target) = read_result else {
            return WorkspaceTeamTransport::ReadFailed("query failed");
        };
        let Some((row, name, priced)) = target else {
            return WorkspaceTeamTransport::Blocked("workspace_team_key_missing");
        };
        match workspace_team_key_row_eligibility(&row.meta, purpose, &name, priced) {
            WorkspaceTeamRowEligibility::Eligible => {
                if let Some(transport) = self.open_workspace_team_key_for_execution(&row) {
                    WorkspaceTeamTransport::Selected(transport)
                } else {
                    WorkspaceTeamTransport::Blocked("workspace_team_key_unopenable")
                }
            }
            WorkspaceTeamRowEligibility::Skip => {
                WorkspaceTeamTransport::Blocked("workspace_team_key_ineligible")
            }
            WorkspaceTeamRowEligibility::Block(reason) => WorkspaceTeamTransport::Blocked(reason),
        }
    }

    /// Resolve a workspace team key for voice transcription (ADR-0232 D3 · ADR-0228 D4 · #7942).
    /// Blocks on zero rows instead of returning `NoWorkspaceKeys` (0 install-key fallback).
    pub async fn resolve_voice_transcription_transport(
        &self,
        workspace_id: Uuid,
        model: Option<&str>,
    ) -> WorkspaceTeamTransport {
        let p = momo_settings::KeyUsagePurpose::VoiceTranscription;
        let res = self.resolve_workspace_team_transport_for_purpose(workspace_id, p, model);
        match res.await {
            WorkspaceTeamTransport::NoWorkspaceKeys => {
                WorkspaceTeamTransport::Blocked("workspace_team_key_missing")
            }
            other => other,
        }
    }

    /// Re-verify caller eligibility, channel state, and pinned key before pending voice send (#7942).
    ///
    /// Drops to NOBYPASSRLS `momo_helper_read` with `app.workspace_id` bound (FORCE RLS) for
    /// requester and channel checks, then re-verifies the pinned key under
    /// `momo_workspace_key_worker` with `app.workspace_id` bound.
    pub async fn reverify_pending_voice_transcription_before_send(
        &self,
        workspace_id: Uuid,
        key_ref_id: Option<Uuid>,
        requester_member_id: Uuid,
        channel_id: Option<Uuid>,
        model: &str,
    ) -> WorkspaceTeamTransport {
        let check = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                momo_workspace_actions::team_ai_tools::enter_helper_read_role(conn).await?;
                verify_voice_requester_and_channel_in_rls_tx(
                    conn,
                    workspace_id,
                    requester_member_id,
                    channel_id,
                )
                .await
            })
        })
        .await;
        let p = momo_settings::KeyUsagePurpose::VoiceTranscription;
        match check {
            Ok(Ok(())) => {
                self.reverify_workspace_team_key_before_send(workspace_id, key_ref_id, p, model)
                    .await
            }
            Ok(Err(reason)) => WorkspaceTeamTransport::Blocked(reason),
            Err(_) => WorkspaceTeamTransport::ReadFailed("query failed"),
        }
    }

    /// [`resolve_transport`](AgentWorker::resolve_transport), and whether its answer is a guess:
    /// `read_failed` is true when `provider_link` could not be read and no live decision was
    /// cached, so the closed transport stands for "unknown", not for a stored key that is sealed
    /// shut. The transport is the same either way (closed, no env fallback); only a caller that
    /// would *say* something about the key (#6773, the default identity's A3 · A4) needs the
    /// difference.
    async fn resolve_transport_checked(&self) -> CheckedTransport {
        self.resolve_transport_with_cache(true).await
    }

    async fn resolve_transport_with_cache(&self, allow_cached_hit: bool) -> CheckedTransport {
        if self.check_vault_epoch_gate().await.is_err() {
            return Self::vault_closed_transport().into();
        }
        let env_transport = || self.env_transport();

        if allow_cached_hit {
            let now = Instant::now();
            let entry = self.link_cache.entry();
            if let Some(cached) = entry.as_ref() {
                if self.link_cache.is_fresh_hit(cached, now) {
                    if cached.vault_closed {
                        return Self::vault_closed_transport().into();
                    }
                    return transport_or_env(
                        cached.resolved.clone(),
                        cached.updated_at_ms,
                        env_transport,
                    )
                    .into();
                }
            }
        }

        let stored = {
            let mut conn = match self.pool.acquire().await {
                Ok(conn) => conn,
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        "provider_link read failed; retaining warm cache or closing"
                    );
                    return self.cached_or_closed_checked(env_transport);
                }
            };
            match read_link(&mut conn).await {
                Ok(stored) => stored,
                Err(error) => {
                    // Fail closed on a cold or expired read: a DB error before a live
                    // decision has been verified must never silently fall back to the
                    // env key (ADR-0228 D4 / #6552).
                    tracing::warn!(
                        error = %error,
                        "provider_link read failed; retaining warm cache or closing"
                    );
                    return self.cached_or_closed_checked(env_transport);
                }
            }
        };

        let Some(stored) = stored else {
            self.store_cache(None, false, None);
            return env_transport().into();
        };
        self.open_stored_link(stored).into()
    }

    /// The `provider_link` row just read, as a transport: opened, or closed for the reasons below. The
    /// answer is cached.
    fn open_stored_link(&self, stored: StoredProviderLink) -> ResolvedTransport {
        let env_transport = || self.env_transport();

        // Unchanged since the last decrypt ⇒ reuse without paying SHA-256 +
        // AES-GCM again, ONLY while the open/closed decision is still within
        // `PROVIDER_LINK_DECISION_MAX_AGE` (#6552 Acceptance #3). Once that
        // cap elapses, re-evaluate the stored row even if `updated_at_ms` is
        // unchanged.
        {
            let now = Instant::now();
            let entry = self.link_cache.entry();
            if let Some(cached) = entry.as_ref() {
                if self
                    .link_cache
                    .can_reuse_unchanged_decision(cached, stored.updated_at_ms, now)
                {
                    let vault_closed = cached.vault_closed;
                    let resolved = cached.resolved.clone();
                    drop(entry);
                    self.touch_cache();
                    if vault_closed {
                        return Self::vault_closed_transport();
                    }
                    return transport_or_env(resolved, Some(stored.updated_at_ms), env_transport);
                }
            }
        }

        // ADR-0228 D4 / #6476: when `PROVIDER_LINK_MASTER_KEY` is absent, match
        // `photo_keys::open_photo_team_keys` — confirmed unmigrated legacy
        // v1 rows fall back to env, while any non-legacy / v2 / unknown-format
        // row closes with `VAULT_CLOSED_SOURCE` and 0 env fallback.
        let open_result = match self.config.provider_link_master_key.as_deref() {
            None => {
                if !self.config.model_vault_legacy_read_enabled {
                    Err(ModelOpenError::VaultClosed(VaultError::LegacyReadClosed))
                } else {
                    match check_absent_master_key(&stored.envelope, &stored.bearer_ciphertext) {
                        Ok(()) => Ok(None),
                        Err(error) => Err(ModelOpenError::VaultClosed(error)),
                    }
                }
            }
            Some(master_key) if stored.is_confirmed_unmigrated() => {
                if !self.config.model_vault_legacy_read_enabled {
                    Err(ModelOpenError::VaultClosed(VaultError::LegacyReadClosed))
                } else {
                    decrypt_link(&stored, master_key)
                        .map(Some)
                        .map_err(|error| match error {
                            CryptoError::BadVersion => {
                                ModelOpenError::VaultClosed(VaultError::UnknownFormat(i16::from(
                                    stored.bearer_ciphertext.first().copied().unwrap_or(0),
                                )))
                            }
                            other => ModelOpenError::LegacyUnreadable(other),
                        })
                }
            }
            Some(master_key) => match self.model_vault_reader(master_key) {
                Ok(reader) => decrypt_link_for_vault(&stored, &reader).map(Some),
                Err(error) => Err(ModelOpenError::VaultClosed(error)),
            },
        };
        let decrypted = match open_result {
            Ok(decrypted) => decrypted,
            Err(ModelOpenError::VaultClosed(error)) => {
                // ADR-0228 D4 / #6456 Acceptance #3 / #6476 Acceptance #1: never fall
                // back to legacy column or env key after v2 auth failure, unknown
                // format, unknown generation, or missing master key on a non-legacy row.
                tracing::warn!(
                    updated_at_ms = stored.updated_at_ms,
                    error = %error,
                    "provider_link model vault envelope closed; refusing env fallback"
                );
                self.store_cache(None, true, Some(stored.updated_at_ms));
                return Self::vault_closed_transport();
            }
            Err(ModelOpenError::LegacyUnreadable(error)) => {
                tracing::warn!(
                    updated_at_ms = stored.updated_at_ms,
                    error = %error,
                    "provider_link present but could not be decrypted \
                     (PROVIDER_LINK_MASTER_KEY mismatch?); using env"
                );
                None
            }
        };
        let credential = decrypted
            .as_ref()
            .filter(|link| link.is_usable())
            .map(|link| link.credential.clone());
        let resolved = resolve_link(&self.config.provider, decrypted.as_ref());
        let link = match (resolved.source, credential) {
            (ProviderSource::Database, Some(credential)) => Some(ResolvedLink {
                endpoint: ProviderEndpoint {
                    base_url: resolved.config.base_url,
                    // For an OAuth link this is the access token, and it is empty
                    // until the first refresh mints one — which the turn loop
                    // does before it calls anything.
                    bearer: resolved.config.bearer,
                    source: ProviderSource::Database.as_str(),
                    // B5.4b: the sealed envelope kind is what selects the wire.
                    // It is read from the SAME decrypted credential that supplies
                    // the bearer, so the token and the protocol it is entitled to
                    // can never come from two different rows.
                    wire: ProviderWire::for_credential(&credential),
                    account_id: credential.account_id().map(str::to_string),
                },
                credential,
                vault_meta: LinkVaultMeta {
                    credential_id: stored.credential_id,
                    base_url: stored.base_url.clone(),
                    provider_format: stored.provider_format.clone(),
                    envelope_format: stored.envelope.envelope_format,
                    body_generation: stored
                        .envelope
                        .body_generation
                        .and_then(|v| u32::try_from(v).ok()),
                },
            }),
            _ => None,
        };
        self.store_cache(link.clone(), false, Some(stored.updated_at_ms));
        transport_or_env(link, Some(stored.updated_at_ms), env_transport)
    }

    /// [`cached_or_closed`](AgentWorker::cached_or_closed), marking the answer a guess when no live
    /// decision stood behind it (#6773).
    fn cached_or_closed_checked(
        &self,
        env_transport: impl Fn() -> ResolvedTransport,
    ) -> CheckedTransport {
        let live = {
            let now = Instant::now();
            let entry = self.link_cache.entry();
            entry
                .as_ref()
                .is_some_and(|cached| self.link_cache.is_decision_alive(cached, now))
        };
        CheckedTransport {
            transport: self.cached_or_closed(env_transport),
            read_failed: !live,
        }
    }

    /// DB read failure fallback for `provider_link` (ADR-0228 D4 / #6552).
    ///
    /// - Warm cache still within [`PROVIDER_LINK_DECISION_MAX_AGE`]: retain the
    ///   last-known decision and throttle the next DB probe via `fetched_at`
    ///   (never extending `decided_at`).
    /// - Cold cache (`None`, first read or post-invalidation) or expired warm
    ///   decision: fail closed with [`VAULT_CLOSED_SOURCE`] (0 env fallback),
    ///   independent of whether `PROVIDER_LINK_MASTER_KEY` is set. Leave the
    ///   cache empty so the next turn retries Postgres immediately once it
    ///   recovers.
    fn cached_or_closed(&self, env_transport: impl Fn() -> ResolvedTransport) -> ResolvedTransport {
        let now = Instant::now();
        let mut entry = self.link_cache.entry();
        match entry.as_mut() {
            Some(cached) if self.link_cache.is_decision_alive(cached, now) => {
                // Throttle the retry to the TTL cadence so a struggling DB is
                // not hammered once per job, without extending `decided_at`.
                cached.fetched_at = now;
                if cached.vault_closed {
                    return Self::vault_closed_transport();
                }
                transport_or_env(cached.resolved.clone(), cached.updated_at_ms, env_transport)
            }
            Some(_) => {
                *entry = None;
                Self::vault_closed_transport()
            }
            None => Self::vault_closed_transport(),
        }
    }

    fn store_cache(
        &self,
        resolved: Option<ResolvedLink>,
        vault_closed: bool,
        updated_at_ms: Option<i64>,
    ) {
        let now = Instant::now();
        *self.link_cache.entry() = Some(CachedLink {
            resolved,
            vault_closed,
            updated_at_ms,
            fetched_at: now,
            decided_at: now,
        });
    }

    /// Drop the cached link entirely, so the **next** job re-reads the vault.
    ///
    /// Called after every refresh attempt. That is deliberate and load-bearing:
    /// the durable record of a rotated grant is the `provider_link` row, not this
    /// process's memory. Keeping a refreshed credential in RAM would paper over a
    /// failed re-seal — the instance would keep working until it restarted, and
    /// then present a grant the provider had already retired.
    fn invalidate_cache(&self) {
        *self.link_cache.entry() = None;
    }

    // -----------------------------------------------------------------------
    // OAuth refresh + re-seal (ADR-0147 결정 2)
    // -----------------------------------------------------------------------

    /// Exchange the stored grant for a fresh access token, put the result back
    /// in the vault, and point `transport` at the new token.
    ///
    /// The order matters. The token endpoint is called first, because a refresh
    /// that fails must leave the stored credential exactly as it was — a
    /// write-then-call order would blank a working link on a network blip. The
    /// re-seal then happens *before* the provider call, so a turn that crashes
    /// mid-flight has already durably recorded the rotation; a rotated grant that
    /// existed only in memory is a grant the next process cannot use.
    ///
    /// **One at a time, and from what the vault holds now** (ADR-0245 CQ6-3, #8097). Two turns may find the
    /// same token dead at the same moment, and a rotated grant refuses the second refresh. So the second
    /// waits, reads the link again and takes the token the first one brought.
    pub async fn refresh_and_reseal(
        &self,
        transport: &mut ResolvedTransport,
    ) -> Result<(), RefreshError> {
        if !transport.is_oauth() {
            return Err(RefreshError::MissingGrant);
        }
        // Fail closed before spending a refresh rotation if a v2 DB row cannot
        // be re-sealed with its exact row binding and installation id. Legacy
        // format-1 rows stay on format 1 regardless of the write switch.
        if transport.link_updated_at_ms.is_some() {
            if let Err(vault_error) = plan_link_reseal(
                transport.link_vault_meta.as_deref(),
                &self.config.model_vault,
            ) {
                tracing::error!(
                    error = %vault_error,
                    "provider_link model vault closed before oauth refresh"
                );
                self.store_cache(None, true, transport.link_updated_at_ms);
                return Err(RefreshError::VaultClosed(vault_error.to_string()));
            }
        }
        let _one_at_a_time = self.oauth_refresh.lock().await;
        if let Some(stored) = self.own_link_now(transport).await? {
            let token = |transport: &ResolvedTransport| {
                transport
                    .oauth()
                    .and_then(|credential| credential.access_token.clone())
            };
            let brought = token(&stored) != token(transport);
            *transport = stored;
            if brought && !transport.needs_refresh(now_ms()) {
                tracing::info!("oauth access token was replaced meanwhile; using the stored one");
                return Ok(());
            }
        }
        let Some(credential) = transport.oauth() else {
            return Err(RefreshError::MissingGrant);
        };
        let token_endpoint = credential.token_endpoint_or_default().to_string();
        let client_id = credential.client_id.clone();
        let refresh_token = credential.refresh_token.clone();
        let account_label = credential.account_label.clone();

        let outcome = self
            .refresher
            .refresh(&token_endpoint, client_id.as_deref(), &refresh_token)
            .await;

        // Whatever happened, this process's cached copy is now suspect: either
        // the grant rotated (so the cache is stale) or it was refused (so the
        // cache holds something dead). Re-read on the next job either way.
        self.invalidate_cache();

        let tokens = match outcome {
            Ok(tokens) => tokens,
            Err(error) => {
                tracing::warn!(
                    // The endpoint LABEL only, and never the grant (ADR-0004 §Redaction).
                    token_endpoint = %momo_settings::redacted_endpoint_label(&token_endpoint),
                    account_label = ?account_label,
                    retryable = error.is_retryable(),
                    // The endpoint's description may quote credentials.
                    "oauth token refresh failed"
                );
                return Err(error);
            }
        };

        let expires_at_ms = tokens.expires_at_ms(now_ms());
        let rotated = tokens.refresh_token.clone();
        if let Some(credential) = transport.credential.as_openai_oauth_mut() {
            credential.apply_refresh(tokens.access_token, rotated.clone(), expires_at_ms);
        }
        transport.endpoint.bearer = transport.credential.presentable_bearer().to_string();
        tracing::info!(
            token_endpoint = %momo_settings::redacted_endpoint_label(&token_endpoint),
            rotated_grant = rotated.is_some(),
            expires_at_ms = ?expires_at_ms,
            "oauth access token refreshed"
        );

        let resealed = self.reseal_link(transport).await;
        // #7248: a re-seal clears the masked state in the same statement; fill it again so the
        // legacy OAuth link keeps reading as its own kind.
        if let Some(master_key) = self.config.provider_link_master_key.as_deref() {
            let filled = vault_seal_door::fill_missing_key_masks(
                &self.pool,
                master_key,
                &self.config.model_vault,
            )
            .await;
            if filled.is_err() {
                tracing::warn!("provider_link masked state not filled after oauth re-seal");
            }
        }
        resealed
    }

    /// The account link this turn came with, as the vault holds it now — read past the cache, which may still
    /// hold the row before a refresh.
    ///
    /// `None` keeps the turn on the credential it has: the link is not the instance's own `provider_link`
    /// (another key must never be answered with that one), or it is gone, cannot be opened, or by now names
    /// another address or another kind of key. Following it there would send this turn's words somewhere
    /// nobody chose for it; the next turn resolves it with every check.
    ///
    /// An unreadable vault is an error, before anything is spent: a rotated grant that cannot be written back
    /// is a lost login.
    async fn own_link_now(
        &self,
        transport: &ResolvedTransport,
    ) -> Result<Option<ResolvedTransport>, RefreshError> {
        if transport.link_vault_meta.is_none() {
            return Ok(None);
        }
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|error| RefreshError::VaultUnreadable(error.to_string()))?;
        let stored = read_link(&mut conn)
            .await
            .map_err(|error| RefreshError::VaultUnreadable(error.to_string()))?;
        drop(conn);
        let Some(stored) = stored else {
            return Ok(None);
        };
        if self.check_vault_epoch_gate().await.is_err() {
            return Ok(None);
        }
        let now = self.open_stored_link(stored);
        let same_link = now.is_oauth() && now.endpoint.base_url == transport.endpoint.base_url;
        Ok(same_link.then_some(now))
    }

    /// Write the refreshed credential back into `provider_link`.
    ///
    /// Legacy format-1 rows stay on format 1 (best effort with `envelope_format = 1`
    /// guard) regardless of `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED` so background
    /// refresh never becomes the first new write. Already-v2 rows re-seal strictly
    /// in v2 with exact row-bound column guards; missing installation id, missing
    /// binding metadata, or a 0-row SQL guard match surfaces loudly as
    /// [`RefreshError::VaultClosed`] with symbolic logs only.
    async fn reseal_link(&self, transport: &ResolvedTransport) -> Result<(), RefreshError> {
        let (Some(master_key), Some(expected_updated_at_ms)) = (
            self.config.provider_link_master_key.as_deref(),
            transport.link_updated_at_ms,
        ) else {
            return Ok(());
        };

        let plan = match plan_link_reseal(
            transport.link_vault_meta.as_deref(),
            &self.config.model_vault,
        ) {
            Ok(plan) => plan,
            Err(vault_error) => {
                tracing::error!(
                    error = %vault_error,
                    "provider_link model vault closed on oauth re-seal"
                );
                self.store_cache(None, true, Some(expected_updated_at_ms));
                return Err(RefreshError::VaultClosed(vault_error.to_string()));
            }
        };

        match plan {
            LinkResealPlan::EnvelopeV2 {
                credential_id,
                provider_format,
                base_url,
                installation_id,
                next_body_generation,
            } => {
                let mut conn = match self.pool.acquire().await {
                    Ok(conn) => conn,
                    Err(_) => {
                        tracing::error!(
                            reason = "db_acquire_failed",
                            "provider_link v2 re-seal could not acquire a connection"
                        );
                        return Err(RefreshError::VaultClosed("db_acquire_failed".to_string()));
                    }
                };
                let active_key = match self.config.model_vault.active_master_key(master_key) {
                    Ok(key) => key,
                    Err(error) => {
                        tracing::error!(error = %error, "provider_link v2 re-seal key invalid");
                        self.store_cache(None, true, Some(expected_updated_at_ms));
                        return Err(RefreshError::VaultClosed(error.to_string()));
                    }
                };
                let binding = ModelVaultBinding {
                    installation_id,
                    purpose: ModelCredentialPurpose::InstanceTeamPrimary,
                    credential_row_id: credential_id,
                    provider: provider_format.clone(),
                    allowed_destination: base_url.clone(),
                    envelope_format: MODEL_ENVELOPE_VERSION_V2,
                    body_generation: next_body_generation,
                    scope: ModelCredentialScope::Installation,
                };
                let envelope = match seal_v2(
                    &transport.credential.to_sealed_plaintext(),
                    &binding,
                    &active_key,
                ) {
                    Ok(envelope) => envelope,
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "refreshed credential could not be sealed (v2)"
                        );
                        self.store_cache(None, true, Some(expected_updated_at_ms));
                        return Err(RefreshError::VaultClosed(error.to_string()));
                    }
                };
                match reseal_link_envelope(
                    &mut conn,
                    &ResealProviderLinkEnvelope {
                        envelope: &envelope,
                        expected_credential_id: credential_id,
                        expected_provider_format: &provider_format,
                        expected_base_url: &base_url,
                        expected_updated_at_ms,
                    },
                )
                .await
                {
                    Ok(stored) => {
                        tracing::info!(
                            updated_at_ms = stored.updated_at_ms,
                            "refreshed oauth credential re-sealed into provider_link (v2)"
                        );
                        Ok(())
                    }
                    Err(DbError::Sqlx(momo_db::sqlx::Error::RowNotFound)) => {
                        tracing::error!(
                            expected_updated_at_ms,
                            reason = "row_guard_mismatch",
                            "provider_link v2 re-seal matched 0 rows"
                        );
                        self.store_cache(None, true, Some(expected_updated_at_ms));
                        Err(RefreshError::VaultClosed("reseal_row_mismatch".to_string()))
                    }
                    Err(_) => {
                        tracing::error!(
                            expected_updated_at_ms,
                            reason = "db_write_failed",
                            "provider_link v2 re-seal failed"
                        );
                        Err(RefreshError::VaultClosed("reseal_db_failed".to_string()))
                    }
                }
            }
            LinkResealPlan::LegacyV1 => {
                let mut conn = match self.pool.acquire().await {
                    Ok(conn) => conn,
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "provider_link re-seal could not acquire a connection"
                        );
                        return Ok(());
                    }
                };

                let sealed =
                    match seal_bearer(&transport.credential.to_sealed_plaintext(), master_key) {
                        Ok(sealed) => sealed,
                        Err(error) => {
                            tracing::error!(
                                error = %error,
                                "refreshed credential could not be sealed"
                            );
                            return Ok(());
                        }
                    };

                match reseal_link_credential(&mut conn, &sealed, expected_updated_at_ms).await {
                    Ok(Some(stored)) => tracing::info!(
                        updated_at_ms = stored.updated_at_ms,
                        "refreshed oauth credential re-sealed into provider_link"
                    ),
                    // The guard did not match: the operator replaced the link while this
                    // turn was in flight. Their write is the newer truth, so this one is
                    // correctly dropped.
                    Ok(None) => tracing::info!(
                        expected_updated_at_ms,
                        "provider_link changed during the turn; refreshed credential not written"
                    ),
                    Err(error) => tracing::error!(
                        error = %error,
                        "provider_link re-seal failed; the rotated grant is not durable"
                    ),
                }
                Ok(())
            }
        }
    }

    fn touch_cache(&self) {
        if let Some(cached) = self.link_cache.entry().as_mut() {
            // Refresh ONLY `fetched_at`, NEVER `decided_at`, so every cached
            // open/closed decision still expires at `max_decision_age`.
            cached.fetched_at = Instant::now();
        }
    }

    // -----------------------------------------------------------------------
    // loop
    // -----------------------------------------------------------------------

    /// Record one heartbeat row for `agent-worker` in `public.worker_heartbeat` (ADR-0234 D2 · #6713).
    pub async fn beat_heartbeat_once(&self) -> Result<momo_db::WorkerHeartbeatUpdate, WorkerError> {
        let update = match momo_outbox::query_agent_job_queue_stats(&self.pool).await {
            Ok(stats) => momo_db::WorkerHeartbeatUpdate::from_queue_stats(
                momo_db::WorkerService::AgentWorker,
                stats.pending,
                stats.oldest_pending_seconds,
                stats.recent_failures,
                momo_db::DEFAULT_LAG_DEGRADED_SECS,
                momo_db::HeartbeatErrorCode::JobFailed,
            ),
            Err(error) => {
                tracing::warn!(error = %error, "agent worker heartbeat stats query failed");
                momo_db::WorkerHeartbeatUpdate::stats_error(momo_db::WorkerService::AgentWorker)
            }
        };
        momo_db::upsert_worker_heartbeat(&self.pool, &update).await?;
        Ok(update)
    }

    /// Close the approvals whose deadline passed and that nobody closed (#8197): approval, run and card in
    /// one transaction, a person's decision at the same moment winning or losing whole. What the card
    /// offered goes with it, by the decision route's own code: pictures, the agent's words, a staged avatar.
    ///
    /// The notifier does this within a second of the deadline. The base self-hosted stack runs **no
    /// notifier** (it belongs to the push overlay), and there a card nobody answered stayed `pending` with
    /// its run parked for good. This process is in every installation that has agents, so it stands in,
    /// [`APPROVAL_EXPIRY_GRACE_SECONDS`] late: where a notifier runs there is nothing left to do.
    pub async fn expire_overdue_approvals_once(
        &self,
    ) -> Result<approval_sweep::ApprovalSweepStats, DbError> {
        approval_sweep::sweep_approvals_overdue_by(
            &self.pool,
            self.config.claim_batch_size,
            APPROVAL_EXPIRY_GRACE_SECONDS,
            |conn, approval| {
                Box::pin(momo_workspace_actions::closed_card::reclaim_in_tx(
                    conn,
                    approval,
                    momo_expressions::set::Retire::Expired,
                ))
            },
        )
        .await
    }

    async fn run_approval_expiry_loop(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                _ = ticker.tick() => {}
            }
            if let Err(error) = self.expire_overdue_approvals_once().await {
                tracing::warn!(error = %error, "approval expiry stand-in sweep failed");
            }
        }
    }

    /// [`Self::close_shut_drawing_doors_once`] until it has been done once (ADR-0240 D1): what an agent did behind a door
    /// that is now shut must not go on being said.
    async fn close_shut_drawing_doors(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        loop {
            match self.close_shut_drawing_doors_once().await {
                Ok(_) => return,
                Err(error) => {
                    tracing::warn!(error = %error, "closing the drawing signal of a shut door failed");
                }
            }
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                _ = tokio::time::sleep(Duration::from_secs(60)) => {}
            }
        }
    }

    async fn run_heartbeat_loop(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        let mut ticker = tokio::time::interval(momo_db::default_heartbeat_interval());
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                changed = stop.changed() => {
                    if changed.is_err() || *stop.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    if let Err(error) = self.beat_heartbeat_once().await {
                        tracing::warn!(error = %error, "agent worker heartbeat upsert failed");
                    }
                }
            }
        }
    }

    /// Run until `shutdown` resolves: NOTIFY-driven drains with a poll fallback, and — beside
    /// them, on its own schedule — the memory summary loop (#3162).
    ///
    /// The two loops share this process (one `momo_worker` credential, one guarded HTTP
    /// client, one provider-link cache) but never wait on each other: a summary sweep can
    /// spend minutes in model calls and must not delay an agent's reply.
    ///
    /// With one seat the turns run in here, one after another. With several, each is a task that shares this worker
    /// (ADR-0245 CQ1) — which is what the `Arc` is for.
    pub async fn run(self: &Arc<Self>, shutdown: impl Future<Output = ()>) {
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let seats = self.config.seats();
        if seats < self.config.turn_seats {
            tracing::warn!(
                asked = self.config.turn_seats,
                "OORT_LIVE_KEY_FAILOVER_ENABLED is on, and a key it holds takes one turn at a time: \
                 WORKER_TURN_SEATS is read as 1"
            );
        }
        let needed = config::connections_for(seats);
        if seats > 1 && self.config.max_connections < needed {
            tracing::warn!(
                seats,
                connections = self.config.max_connections,
                needed,
                "WORKER_DB_MAX_CONNECTIONS is too small for WORKER_TURN_SEATS: turns will wait for each other"
            );
        }
        let jobs = async {
            if seats > 1 {
                self.run_seats(seats, shutdown).await;
            } else {
                self.run_jobs(shutdown).await;
            }
            let _ = stop_tx.send(true);
        };
        self.embed.warm();
        tokio::join!(
            jobs,
            self.run_heartbeat_loop(stop_rx.clone()),
            self.run_approval_expiry_loop(stop_rx.clone()),
            self.close_shut_drawing_doors(stop_rx.clone()),
            self.run_summary_loop(stop_rx.clone()),
            self.run_dm_listen_loop(stop_rx.clone()),
            self.run_consolidate_loop(stop_rx.clone()),
            self.run_read_scope_retention_loop(stop_rx.clone()),
            self.run_embed_loop(stop_rx.clone()),
            self.run_stats_retention_loop(stop_rx.clone()),
            self.run_key_mask_fill(stop_rx.clone()),
            self.run_key_expiry_loop(stop_rx.clone()),
            self.run_key_list_loop(stop_rx.clone()),
            self.run_github_gate_job_loop(stop_rx.clone()),
            self.run_vault_seal_door(stop_rx),
        );
    }

    /// #7676 (ADR-0205 증보 2026-12-10 §2 · ADR-0211 D6): drain API-delegated GitHub gate checks
    /// (`installation_permissions` · `branch_rules`), close expired leases, and purge completed
    /// rows older than [`github_gate::GITHUB_GATE_JOB_RETENTION_DAYS`] (7 days).
    async fn run_github_gate_job_loop(&self, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        let gate = github_gate::GithubGate::production(
            self.pool.clone(),
            github_gate::GithubGateConfig::from_env(),
        );
        let mut last_purge: Option<Instant> = None;
        loop {
            if let Err(error) = gate.expire_stale_delegated_jobs().await {
                tracing::warn!(error = %error, "github gate job lease expiry pass failed");
            }
            loop {
                if *stop_rx.borrow() {
                    return;
                }
                match gate
                    .process_one_delegated_job(github_gate::DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
                    .await
                {
                    Ok(true) => continue,
                    Ok(false) => break,
                    Err(error) => {
                        tracing::warn!(error = %error, "github gate delegated job step failed");
                        break;
                    }
                }
            }
            if last_purge.is_none_or(|at| at.elapsed() >= Duration::from_secs(3_600)) {
                last_purge = Some(Instant::now());
                if let Err(error) = gate
                    .purge_completed_delegated_jobs(
                        github_gate::GITHUB_GATE_JOB_RETENTION_DAYS,
                        500,
                    )
                    .await
                {
                    tracing::warn!(error = %error, "github gate job retention sweep failed");
                }
            }
            tokio::select! {
                _ = stop_rx.wait_for(|stopped| *stopped) => return,
                _ = tokio::time::sleep(self.config.poll_interval) => {}
            }
        }
    }

    /// #7415 (ADR-0196 D28): best-effort per-run context/serving stats write.
    /// Any DB error or timeout emits one warning (never body/prompt text) and never blocks the reply.
    async fn record_run_stats_best_effort(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
        stats: &momo_agent::memory::RunContextStats,
    ) {
        if let Err(error) =
            serving::record_run_stats(&self.pool, &self.config.memory, workspace_id, run_id, stats)
                .await
        {
            tracing::warn!(
                run_id = %run_id,
                error = %error,
                "memory run stats write failed; reply continues"
            );
        }
    }

    /// #7415 (ADR-0196 D28): run one 90-day retention sweep of `mem_run_stats` across every
    /// workspace through `momo_memory` (`NOBYPASSRLS`).
    pub async fn purge_expired_run_stats_once(&self) -> Result<u64, DbError> {
        serving::purge_expired_run_stats_once(
            &self.pool,
            &self.config.memory,
            momo_agent::memory::RUN_STATS_RETENTION_DAYS,
            1_000,
        )
        .await
    }

    /// #7415 (ADR-0196 D28): hourly retention loop keeping `mem_run_stats` bounded to 90 days.
    async fn run_stats_retention_loop(&self, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        let period = Duration::from_secs(3_600);
        loop {
            match self.purge_expired_run_stats_once().await {
                Ok(0) => {}
                Ok(deleted) => {
                    tracing::info!(
                        deleted,
                        retention_days = momo_agent::memory::RUN_STATS_RETENTION_DAYS,
                        "memory run stats retention sweep deleted expired rows"
                    );
                }
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        "memory run stats retention sweep failed"
                    );
                }
            }
            tokio::select! {
                _ = stop_rx.wait_for(|stopped| *stopped) => return,
                _ = tokio::time::sleep(period) => {}
            }
        }
    }

    /// #7380 (ADR-0196 증보 불변식 3): purge `mem_run_read_scope` rows for runs finished past
    /// [`momo_agent::RUN_EVENT_RETENTION_DAYS`] (30 days), matching the run-event ledger lifetime.
    /// Runs per workspace inside `momo_memory` (`NOBYPASSRLS`); never touches active runs.
    async fn run_read_scope_retention_loop(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        let mut ticker = tokio::time::interval(Duration::from_secs(3600));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = stop.changed() => break,
                _ = ticker.tick() => {}
            }
            tokio::select! {
                _ = stop.changed() => break,
                purged = self.purge_expired_run_read_scopes_once() => {
                    if purged > 0 {
                        tracing::info!(purged, "run read-scope retention sweep purged expired rows");
                    }
                }
            }
        }
    }

    /// One bounded pass across all workspaces, deleting expired `mem_run_read_scope` rows in
    /// `momo_memory` transactions (`RUN_EVENT_RETENTION_DAYS`, 500 rows per workspace per pass).
    pub async fn purge_expired_run_read_scopes_once(&self) -> u64 {
        let mut after: Option<Uuid> = None;
        let mut total = 0u64;
        loop {
            let page = match momo_agent::memory::workspace_ids(&self.pool, after, 100).await {
                Ok(page) => page,
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        "run read-scope retention: workspace listing failed"
                    );
                    break;
                }
            };
            if page.is_empty() {
                break;
            }
            after = page.last().copied();
            for ws in page {
                match momo_agent::memory::with_memory_tx(&self.pool, ws, |conn| {
                    Box::pin(async move {
                        momo_agent::memory::purge_expired_run_read_scope(
                            conn,
                            momo_agent::RUN_EVENT_RETENTION_DAYS,
                            500,
                        )
                        .await
                    })
                })
                .await
                {
                    Ok(n) if n > 0 => total += n as u64,
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(
                            workspace_id = %ws,
                            error = %error,
                            "run read-scope retention failed for workspace"
                        );
                    }
                }
            }
        }
        total
    }

    /// #7248: once after start, fill the masked state of team keys sealed before migration 238,
    /// so an unused old key also reads with its tail. Retries with backoff (60 s ceiling) until a
    /// pass succeeds or the worker stops — migration 238 may land after this worker starts. It
    /// never holds up turns, and without a master key there is nothing to open.
    async fn run_key_mask_fill(&self, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        let Some(master_key) = self.config.provider_link_master_key.as_deref() else {
            return;
        };
        let mut delay = Duration::from_secs(1);
        loop {
            let filled = vault_seal_door::fill_missing_key_masks(
                &self.pool,
                master_key,
                &self.config.model_vault,
            )
            .await;
            match filled {
                Ok(filled) => {
                    tracing::info!(filled, "team key masked state fill pass done");
                    return;
                }
                Err(_) => tracing::warn!("team key masked state fill pass failed; retrying"),
            }
            tokio::select! {
                _ = stop_rx.wait_for(|stopped| *stopped) => return,
                _ = tokio::time::sleep(delay) => {}
            }
            delay = (delay * 2).min(Duration::from_secs(60));
        }
    }

    async fn run_vault_seal_door(&self, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        let listener = self
            .seal_listener
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let Some(listener) = listener else {
            let _ = stop_rx.wait_for(|stopped| *stopped).await;
            return;
        };
        if let Ok(local) = listener.local_addr() {
            tracing::info!(
                bind = %local,
                "internal model vault seal door listening"
            );
        }
        let state = self.vault_seal_door_state();
        vault_seal_door::serve_vault_seal_door(listener, state, async move {
            let _ = stop_rx.wait_for(|stopped| *stopped).await;
        })
        .await;
    }

    async fn run_jobs(&self, shutdown: impl Future<Output = ()>) {
        tracing::info!(
            poll_interval_ms = self.config.poll_interval.as_millis() as u64,
            claim_batch = self.config.claim_batch_size,
            max_attempts = self.config.max_attempts,
            provider_mode = self.config.provider.mode.as_str(),
            provider_endpoint = %self.config.provider.endpoint_label(),
            "agent worker starting"
        );

        // Capacity 1 + `try_send` coalesces a NOTIFY burst into "one drain
        // pending"; each drain runs to empty, so nothing is left behind.
        let (wake_tx, mut wake_rx) = mpsc::channel::<()>(1);
        let listener = tokio::spawn(listen_loop(self.config.database_url.clone(), wake_tx));

        let mut ticker = tokio::time::interval(self.config.poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        // ADR-0201 증보 v3 B13-I7 (#4967): the team AI's task rows of runs that ended through a path
        // that does not know tasks are closed (their notes gone) about once a minute.
        let mut last_task_sweep: Option<Instant> = None;
        loop {
            tokio::select! {
                _ = &mut shutdown => break,
                _ = ticker.tick() => {}
                wake = wake_rx.recv() => {
                    if wake.is_none() { /* listener gone; poll keeps us alive */ }
                }
            }
            self.drain_to_empty().await;
            if last_task_sweep.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
                last_task_sweep = Some(Instant::now());
                match self.sweep_orphan_tasks().await {
                    Ok(0) => {}
                    Ok(closed) => {
                        tracing::info!(closed, "team ai task sweep closed orphaned tasks")
                    }
                    Err(error) => tracing::warn!(error = %error, "team ai task sweep failed"),
                }
            }
        }

        listener.abort();
        tracing::info!("agent worker stopped");
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Settlement {
    Answered { delegated: usize, blocked: usize },
    Requeued,
    Failed,
    Skipped,
}

/// The suppression reason a human's cancel leaves behind.
///
/// Named rather than inlined because ADR-0155 gave it a second reader: the
/// settle path has to tell "a human pressed stop" apart from the other
/// suppressions in order to know whether a streamed message needs closing, and
/// a literal compared in two files is a rename waiting to go silently wrong.
/// The run is missing, or its agent is no longer an active member of the run's channel.
const SUPPRESSED_RUN_OR_AGENT_INELIGIBLE: &str = "run missing or agent ineligible";
const SUPPRESSED_RUN_CANCELLED: &str = "run cancelled";

/// #7388 — the suppression reason of a turn whose run timed out before the next
/// model call or before commit.
const SUPPRESSED_RUN_TIMED_OUT: &str = "run timed out";

/// ADR-0245 CQ3-2 — why a job is closed whose run already has its result, or waits for a person.
const RUN_ALREADY_ENDED: &str = "run already ended";

/// Why a run that is over already is not made to fail, and how a message it left open is closed (ADR-0155).
fn over_before(status: RunStatus) -> Option<(&'static str, Option<StreamCloseOutcome>)> {
    match status {
        RunStatus::Cancelled => Some((
            SUPPRESSED_RUN_CANCELLED,
            Some(StreamCloseOutcome::Cancelled),
        )),
        RunStatus::TimedOut => Some((SUPPRESSED_RUN_TIMED_OUT, Some(StreamCloseOutcome::Failed))),
        RunStatus::Succeeded | RunStatus::AwaitingApproval => Some((RUN_ALREADY_ENDED, None)),
        RunStatus::Queued | RunStatus::Running | RunStatus::Paused | RunStatus::Failed => None,
    }
}

/// How far past its attempts a job may come back to write how its turn ended (ADR-0245 CQ2-8). A job that comes back
/// once more is closed with a line in the log: one sentence that can never be written must not hold every later
/// request to its agent.
const CLAIMS_PAST_THE_CAP: i32 = 3;

/// How soon a job is taken again that has only its end left to write. A person waits for that sentence, and nothing
/// is asked for it; the pauses between attempts are for models.
const END_AGAIN_SECONDS: i64 = 2;

/// Lock a run before anything else of its transaction (ADR-0245 CQ2-7), for one that comes to write it only after it
/// has written messages. No judgement is made here.
async fn lock_run_first_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    momo_db::sqlx::query(
        "SELECT 1 FROM agent_run WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The run a claimed job is for, when its payload names one.
fn job_run_id(job: &ClaimedAgentJob) -> Option<Uuid> {
    serde_json::from_str::<AgentJobPayload>(&job.payload)
        .ok()
        .and_then(|payload| payload.run_id)
}

/// The ledger row of an attempt of the common lane, in the transaction that ends its run.
async fn record_spent_in_tx(
    conn: &mut PgConnection,
    spent: &Spent,
    snapshot: &GatewayRunSnapshot,
) -> Result<(), DbError> {
    spent
        .record_under_in_tx(conn, snapshot, &spent.resolved_for_agent(snapshot))
        .await
}

/// A turn that says nothing after all. Its job is over all the same, in the transaction that found out.
async fn hold_turn_back_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    end: &TurnEnd,
    why: &'static str,
) -> Result<TurnCommit, JobTxError> {
    end.close_in_tx(conn, job, Some(why)).await?;
    Ok(TurnCommit::Suppressed(why))
}

/// May the agent still speak in this room, now that something of its is about to be put up? While the model was
/// answering the channel may have been archived (ADR-0229 R22, #6666) or made private without the agent (#7794 AC4),
/// the agent itself may have been archived (ADR-0229 D1-8 · R18, #7658), and a conversation may take nothing new any more
/// (ADR-0241 D6, #8175). If so the run is closed `cancelled`, and this is why: nothing is posted, and the caller still has
/// the job to end. The caller has locked the run.
///
/// A result that is put up without this question is refused by the message spine when the channel is archived — and a
/// job that carries only its end (`finish_only`) comes back to be refused again.
async fn close_silenced_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<&'static str>, DbError> {
    let by = DmWriter::AgentOrServer;
    match momo_messaging::room_shut_before_a_line_in_tx(conn, workspace_id, channel_id, by).await? {
        Some(RoomShut::Archived) => {
            close_run_for_archived_channel_in_tx(conn, workspace_id, run_id).await?;
            return Ok(Some(SUPPRESSED_CHANNEL_ARCHIVED));
        }
        Some(RoomShut::DmUnavailable) => {
            close_run_for_shut_dm_in_tx(conn, workspace_id, channel_id, agent_member_id, run_id)
                .await?;
            return Ok(Some(SUPPRESSED_DM_UNAVAILABLE));
        }
        None => {}
    }
    if private_channel_membership_missing_in_tx(conn, workspace_id, channel_id, agent_member_id)
        .await?
    {
        close_run_for_private_channel_access_revoked_in_tx(conn, workspace_id, run_id).await?;
        return Ok(Some(SUPPRESSED_PRIVATE_CHANNEL_ACCESS_REVOKED));
    }
    if momo_agent::is_agent_archived_in_tx(conn, workspace_id, agent_member_id).await? {
        close_run_for_archived_agent_in_tx(conn, workspace_id, run_id).await?;
        return Ok(Some(SUPPRESSED_TEAM_AGENT_ARCHIVED));
    }
    Ok(None)
}

/// ADR-0241 D6 (#8175) — why a turn is held back, its run is over and its job is done, when the conversation takes nothing
/// new. One word, whatever the cause is.
const SUPPRESSED_DM_UNAVAILABLE: &str = momo_messaging::DM_UNAVAILABLE_CODE;

/// Something of an agent's is about to be put up in this conversation. If nothing new can be said there, its run is over
/// ([`close_run_for_shut_dm_in_tx`]), and the caller ends the job. The caller has locked the run.
async fn close_run_if_dm_is_shut_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let by = DmWriter::AgentOrServer;
    if !momo_messaging::dm_unavailable_before_a_line_in_tx(conn, workspace_id, channel_id, by)
        .await?
    {
        return Ok(false);
    }
    close_run_for_shut_dm_in_tx(conn, workspace_id, channel_id, agent_member_id, run_id).await?;
    Ok(true)
}

/// Close a run whose conversation takes nothing new: `cancelled` with that one word. What it was writing stops with the words
/// it has, its status eye is off, a longer piece of work ends with it, and the rail is told. No line is written.
async fn close_run_for_shut_dm_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    momo_messaging::stop_stream_of_run_in_tx(
        conn,
        workspace_id,
        run_id,
        EditedFrameRefs::OmitForNonAppRole,
    )
    .await?;
    // Between two attempts a run reads `failed`. Its job is ours, so that is not its end; this is.
    momo_agent::run::resume_run_between_attempts_in_tx(conn, run_id).await?;
    let error = momo_messaging::dm_unavailable_run_error();
    let ended = momo_agent::cancel_run_in_tx(conn, workspace_id, run_id, &error).await?;
    let task_end = momo_agent::team_ai_task::END_CANCELLED;
    momo_agent::team_ai_task::end_in_tx(conn, workspace_id, run_id, task_end).await?;
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    if ended {
        emit_terminal_agent_status(
            conn,
            workspace_id,
            channel_id,
            agent_member_id,
            run_id,
            RunStatus::Cancelled,
        )
        .await?;
    }
    Ok(())
}

/// [`close_run_if_dm_is_shut_in_tx`] in a transaction of its own, for what is put up while the model still speaks. The turn
/// finds its run over when it comes to its end, and closes its job then. An error is only logged: the same end asks again.
async fn close_run_if_dm_is_shut(pool: &PgPool, address: momo_agent::AgentRunAddress) {
    let momo_agent::AgentRunAddress {
        workspace_id,
        channel_id,
        agent_member_id,
        run_id,
    } = address;
    let closed = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            lock_run_first_in_tx(conn, workspace_id, run_id).await?;
            close_run_if_dm_is_shut_in_tx(conn, workspace_id, channel_id, agent_member_id, run_id)
                .await
        })
    })
    .await;
    if let Err(error) = closed {
        tracing::warn!(run_id = %run_id, error = %error, "a run whose conversation is shut is not closed yet");
    }
}

/// Result of checking `agent_run` status + `deadline_at` before issuing a model
/// call or executing a private tool (#7388).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunLiveness {
    Live,
    Cancelled,
    TimedOut { mark_row: bool },
}

/// ADR-0229 R22 (#6666) — the suppression reason of a turn whose channel was
/// archived between claim and commit.
const SUPPRESSED_CHANNEL_ARCHIVED: &str = "channel archived";

/// ADR-0229 R22 (#6666) — `agent_run.error.code` and the outbox settle reason of a
/// job whose channel is archived.
const CHANNEL_ARCHIVED_CLOSED: &str = "channel_archived";

/// #7794 AC4 — suppression reason when a channel turned private and revoked agent membership.
const SUPPRESSED_PRIVATE_CHANNEL_ACCESS_REVOKED: &str = "private channel access revoked";

/// #7794 AC4 — `agent_run.error.code` and outbox settle reason when closed for private-channel
/// membership revocation.
const PRIVATE_CHANNEL_ACCESS_REVOKED_CLOSED: &str = "private_channel_access_revoked";

async fn private_channel_membership_missing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let is_private: bool = momo_db::sqlx::query_scalar(
        "SELECT EXISTS( \
            SELECT 1 FROM channel \
             WHERE workspace_id = $1 AND id = $2 AND kind = 'private'::channel_kind \
         )",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !is_private {
        return Ok(false);
    }
    let is_member = momo_messaging::is_channel_member(conn, channel_id, agent_member_id).await?;
    Ok(!is_member)
}

async fn close_run_for_private_channel_access_revoked_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    momo_agent::cancel_run_in_tx(
        conn,
        workspace_id,
        run_id,
        &json!({
            "code": PRIVATE_CHANNEL_ACCESS_REVOKED_CLOSED,
            "reason": "the agent is no longer a member of the private channel",
        }),
    )
    .await?;
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    Ok(())
}

/// ADR-0229 R22 (#6666): close a run whose channel is archived — `cancelled` with
/// code [`CHANNEL_ARCHIVED_CLOSED`], and its status eye off, in the caller's
/// transaction. A run already terminal is left as it is.
async fn close_run_for_archived_channel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    momo_agent::cancel_run_in_tx(
        conn,
        workspace_id,
        run_id,
        &json!({"code": CHANNEL_ARCHIVED_CLOSED, "reason": "the channel was archived"}),
    )
    .await?;
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    Ok(())
}

/// ADR-0229 D1-8 · R18 (#7658) — suppression reason when a team agent is archived mid-turn.
const SUPPRESSED_TEAM_AGENT_ARCHIVED: &str = "team agent archived";
/// ADR-0229 D1-8 · R18 (#7658) — `agent_run.error.code` and outbox `last_error` when closed for archive.
const TEAM_AGENT_ARCHIVED_CLOSED: &str = momo_agent::TEAM_AGENT_ARCHIVED_RUN_CODE;

/// ADR-0229 D1-8 · R18 (#7658): close a run whose team agent was archived.
async fn close_run_for_archived_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    momo_agent::cancel_run_in_tx(
        conn,
        workspace_id,
        run_id,
        &json!({"code": TEAM_AGENT_ARCHIVED_CLOSED, "reason": "the team agent was archived"}),
    )
    .await?;
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    Ok(())
}

/// ADR-0229 D1-5 (#7437) — the suppression reason of a turn whose channel read tier was
/// narrowed or revoked between context build and reply publish.
const SUPPRESSED_READ_TIER_NARROWED: &str = "channel read tier narrowed";

/// ADR-0229 D1-5 (#7437) — `agent_run.error.code` when a reply is withheld on pre-publish
/// read-tier re-check.
const READ_TIER_NARROWED_CLOSED: &str = "channel_read_tier_narrowed";

/// ADR-0229 D1-5 (#7437): close a run whose channel read tier narrowed or was revoked mid-turn —
/// `cancelled` with code [`READ_TIER_NARROWED_CLOSED`], status eye off, and terminal rail frame,
/// without publishing any channel message.
async fn close_run_for_read_tier_narrowed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    momo_agent::cancel_run_in_tx(
        conn,
        workspace_id,
        run_id,
        &json!({
            "code": READ_TIER_NARROWED_CLOSED,
            "reason": "the channel read tier was narrowed or revoked before publishing"
        }),
    )
    .await?;
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    emit_terminal_agent_status(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        run_id,
        RunStatus::Cancelled,
    )
    .await?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TurnCommit {
    Committed { delegated: usize, blocked: usize },
    Suppressed(&'static str),
}

impl TurnCommit {
    /// How to close a message this commit left open, if it left one (ADR-0155).
    ///
    /// A committed turn closes its own message inside the transaction, so only a
    /// suppression can reach here — and every suppression is a turn whose answer
    /// is never arriving. Which word to mark it with is the whole content of
    /// this function: a human who pressed stop must not be told the provider
    /// died, and an agent that lost its channel membership mid-answer did not
    /// stop on anyone's instruction.
    ///
    /// Before #1161 only the cancel arm could find anything open, because
    /// nothing else had streamed. Now every suppression can.
    fn closing_outcome(&self) -> Option<StreamCloseOutcome> {
        match self {
            TurnCommit::Committed { .. } => None,
            TurnCommit::Suppressed(reason)
                if [SUPPRESSED_RUN_CANCELLED, SUPPRESSED_DM_UNAVAILABLE].contains(reason) =>
            {
                Some(StreamCloseOutcome::Cancelled)
            }
            TurnCommit::Suppressed(_) => Some(StreamCloseOutcome::Failed),
        }
    }
}

/// `agent_run.error.code` for a provider that answered badly.
const PROVIDER_FAILED: &str = "provider_failed";
/// `agent_run.error.code` for a credential the provider would not accept —
/// ADR-0004 §Rotation names this reason explicitly for 401/403.
const PROVIDER_AUTH_FAILED: &str = "provider_auth_failed";
/// ADR-0228 D4 (#6456) — closed model vault envelope error code.
const MODEL_VAULT_CLOSED: &str = "model_vault_closed";
/// …and what the person is told of it.
const MODEL_VAULT_SENTENCE: &str = "모델 금고 봉투를 열거나 다시 봉인할 수 없어 요청을 닫았어요. 운영자에게 모델 키 설정을 확인해 달라고 요청해 주세요.";
/// What a turn answers whose model asked for a tool that a shared runner's personal profile may not use (#7791).
const SHARED_RUNNER_TOOL_SENTENCE: &str =
    "공동 실행기 개인 프로필에서는 임의 코드나 도구를 실행할 수 없어요.";
/// …or a signal run's for one outside its closed list (#7755).
const SIGNAL_TOOL_SENTENCE: &str = "신호 실행에서 허용되지 않은 도구 호출을 거절했어요.";
/// #2897 — the run's error code (and the job's done reason) when a turn found
/// no team key. The same word as the #2871 line's `props.reason`.
const PROVIDER_REQUIRED: &str = "provider_required";
/// #3938 — the run error / outbox reason of a job closed because the agent runs
/// its owner's apps and the job's author is not the owner.
const CONNECTOR_OWNER_ONLY: &str = "connector_owner_only";
const CONNECTOR_TRIAL_MEMBERS: &str = "connector_trial_members";

/// Why the worker will not run a job of a connector agent (#3938, #3948).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConnectorRefusal {
    /// The author is not the connector owner (E3).
    NonOwner,
    /// A 「커넥터 시험」 whose workspace no longer has exactly one active person (K2-3).
    TrialMembers,
}

impl ConnectorRefusal {
    fn code(self) -> &'static str {
        match self {
            Self::NonOwner => CONNECTOR_OWNER_ONLY,
            Self::TrialMembers => CONNECTOR_TRIAL_MEMBERS,
        }
    }

    fn reason(self) -> &'static str {
        match self {
            Self::NonOwner => momo_agent::SKIP_CONNECTOR_OWNER_NON_OWNER,
            Self::TrialMembers => momo_agent::ConnectorTrialStop::Members.skip_reason(),
        }
    }
}

/// #2924 — the run error / outbox reason of a subscription agent's job that
/// reached the team worker.
const OWNER_ONLY_NOT_WORKER: &str = "owner_only_not_worker";
/// #3396 — the settle code of a welcome job for an owner-key agent (skipped).
const OWNER_KEY_NO_WELCOME: &str = "owner_key_no_welcome";
/// #3873 — a welcome job for a pinned agent: the welcome is the team's opener on
/// the team link, which a pinned agent does not use.
const PINNED_NO_WELCOME: &str = "pinned_no_welcome";
/// #3873 — the run error code of a turn refused because the pin does not resolve.
const PINNED_LINK_UNRESOLVED: &str = "pinned_link_unresolved";
const PIN_UNRESOLVED_AUDIT: &str = "agent.provider_pin.unresolved";
const PIN_UNRESOLVED_AUDIT_SCHEMA: &str = "momo.agent_provider_pin.unresolved.v0";
/// #3396 — an owner-key agent's turn found no usable personal key.
const PERSONAL_KEY_UNAVAILABLE: &str = "personal_key_unavailable";
const PERSONAL_KEY_UNAVAILABLE_AUDIT: &str = "agent.personal_key.unavailable";
const PERSONAL_KEY_UNAVAILABLE_AUDIT_SCHEMA: &str = "momo.agent.personal_key_unavailable.v1";
/// #3041 — the run error code / job done reason of a turn refused because the
/// 「기본 AI」 row it would run on no longer resolves.
const DEFAULT_AI_UNRESOLVED: &str = "default_ai_unresolved";
/// #3041 — the operator-facing audit row of that refusal.
const DEFAULT_AI_UNRESOLVED_AUDIT: &str = "provider_default_ai.unresolved";
const DEFAULT_AI_UNRESOLVED_AUDIT_SCHEMA: &str = "momo.provider_default_ai.unresolved.v0";

/// What the agent's AI link pin means for one turn (#3873).
enum PinOutcome {
    /// No pin: the team resolution (head link, then the 「기본 AI」 row) applies.
    NotPinned,
    /// Run on this transport. The team's row is not applied. The second field is
    /// the co-hosted pin's `(provider, model)` pair (#4143); `None` for every
    /// other pin and for an `operator_env` pin that never chose a model. The third is the pin's kind:
    /// `operator_env` is the co-hosted Hermes (#4820 C2a hands only that one a photo address).
    Applied(Box<ResolvedTransport>, Option<PinModelRoute>, PinKind),
    /// The pin names a link that cannot be called. The turn is refused.
    Unresolved(PinUnresolved),
    /// The pin could not be read (DB trouble): retry, do not guess.
    ReadFailed(String),
}

/// Non-secret facts of an unresolved pin: kind, position, redacted labels and a
/// fixed reason label.
struct PinUnresolved {
    kind: Option<PinKind>,
    position: Option<i32>,
    stored_label: Option<String>,
    current_label: Option<String>,
    reason: &'static str,
}

/// A pin read that went wrong, kept apart from the `DbError` the transaction
/// helper carries so an unknown stored kind is refused instead of retried.
enum PinReadFailure {
    Db(DbError),
    UnknownKind,
}

/// What the 「기본 AI」 row means for one turn (#3041).
enum DefaultAiOutcome {
    /// The agent has its own model, or no stored row answers for the role: the turn is unchanged.
    NotApplicable,
    /// Run on the row's model id (`None`: the link's own default) and, for a
    /// chain hop, on that hop's transport.
    Applied {
        /// The role of the row that answered: a summary nobody picked an AI for follows the team agent's.
        role: DefaultAiRole,
        hop_transport: Option<ResolvedTransport>,
        model_id: Option<String>,
    },
    /// The row's position no longer shows the endpoint it was chosen on.
    Unresolved(DefaultAiUnresolved),
    /// The row could not be read (DB trouble): retry, do not guess.
    ReadFailed(String),
}

/// Non-secret facts of an unresolved row — position and redacted labels only.
struct DefaultAiUnresolved {
    /// The role of the row to fix: a summary that follows the team agent stops on *its* row.
    role: DefaultAiRole,
    position: i32,
    stored_label: String,
    current_label: Option<String>,
}

/// How a turn ended, and — when it failed — under which name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TurnOutcome {
    Succeeded,
    Failed(&'static str),
    /// The provider answered, and what it said in the end is nothing (#8097): a refusal may come in the middle of a
    /// sentence, and takes back what it had written.
    Silent,
}

impl TurnOutcome {
    fn succeeded(self) -> bool {
        matches!(self, TurnOutcome::Succeeded)
    }

    fn failure_code(self) -> Option<&'static str> {
        match self {
            TurnOutcome::Succeeded => None,
            TurnOutcome::Failed(code) => Some(code),
            TurnOutcome::Silent => Some(PROVIDER_FAILED),
        }
    }
}

/// Wall clock in epoch milliseconds — the unit `provider_link` and the OAuth
/// deadline both speak. A clock before the epoch is not a time this process can
/// reason about, so it reads as 0 rather than as a negative deadline that would
/// make every token look expired.
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// Did the provider refuse the credential, as opposed to the request?
///
/// 401 is the literal answer; 403 is included because gateways in front of the
/// model routinely return it for an expired token rather than a permission
/// problem. Both are non-retryable in the ordinary cascade, which is exactly why
/// the OAuth path has to intercept them *before* that classification runs.
fn is_auth_rejection<T>(result: &Result<T, ProviderError>) -> bool {
    matches!(result, Err(ProviderError::HttpStatus(401 | 403, _)))
}

fn transport_is_configured(
    transport: &ResolvedTransport,
    env_provider: &momo_settings::ProviderConfig,
) -> bool {
    if transport.endpoint.source == VAULT_CLOSED_SOURCE {
        return false;
    }
    if transport.endpoint.source == ProviderSource::Database.as_str() {
        if transport.is_oauth() {
            return transport.credential.is_present();
        }
        let bearer = transport.endpoint.bearer.trim();
        return !bearer.is_empty() && !is_unsafe_secret(bearer);
    }
    if transport.endpoint.source == momo_settings::WORKSPACE_TEAM_KEY_SOURCE {
        // ADR-0228 D4 (#7794): workspace team keys are plain API keys (never subscription OAuth)
        // and must not depend on installation `env_provider.key_configured()`.
        if transport.is_oauth() {
            return false;
        }
        let bearer = transport.endpoint.bearer.trim();
        return !bearer.is_empty() && !is_unsafe_secret(bearer);
    }
    env_provider.key_configured()
}

/// Turn a cached link into a transport, or fall back to env.
fn transport_or_env(
    resolved: Option<ResolvedLink>,
    updated_at_ms: Option<i64>,
    env_transport: impl Fn() -> ResolvedTransport,
) -> ResolvedTransport {
    match resolved {
        Some(link) => {
            let key_ref_id = Some(link.vault_meta.credential_id);
            ResolvedTransport {
                endpoint: link.endpoint,
                credential: link.credential,
                link_updated_at_ms: updated_at_ms,
                link_vault_meta: Some(Box::new(link.vault_meta)),
                key_ref_id,
                relay: None,
            }
        }
        None => env_transport(),
    }
}

/// `props` on a successful reply — Swift `finalMessageProps` (:2336-2354).
/// The revision of a message whose stream the commit still has to **end**, `None` when there
/// is none — never streamed, or already closed (#1161).
///
/// That is a stream that is still streaming, and also one an earlier attempt of this turn
/// froze provisionally (`provisional: true`, ADR-0204 증보 1 D8-a): the retry that follows a
/// freeze may answer without streaming a word — an OAuth replay, a wire that does not stream
/// — and the commit's `send` then dedupes into the frozen row. The commit is the end of the
/// turn, so it ends that message too: the finished answer replaces the half answer and the
/// closing slice announces it. Reading only `streaming: true` here left the half answer
/// standing under a `succeeded` run, with nothing to announce.
///
/// Read off the projection the send handed back rather than with a second query:
/// on a deduped send that projection *is* the stored row, which is exactly the
/// case this answers a question about. "Already closed" folding into `None` is
/// what makes the closing slice idempotent: a job re-claimed after a successful
/// commit finds nothing to close, spends no revision, and — the part that
/// matters — does not delegate a second time.
fn open_stream_rev(props: &Value) -> Option<i64> {
    let stream = props.get(STREAM_PROPS_KEY)?;
    let streaming = stream.get("streaming").and_then(Value::as_bool) == Some(true);
    let frozen_for_a_retry = stream.get("provisional").and_then(Value::as_bool) == Some(true);
    if !streaming && !frozen_for_a_retry {
        return None;
    }
    stream.get("rev").and_then(Value::as_i64)
}

/// Run the completion report's every string leaf through the turn's existing
/// secret filter (#1454 · ADR-0004).
///
/// The report is the model's own text, and the model's text has never been
/// filtered on its way to the channel — the body is not, and this does not
/// change that. What it does is refuse to open a *second*, unfiltered door: the
/// report travels in `props`, which the relay ships to every subscriber and
/// which support tooling reads back, and a summary that quoted the operator's
/// bearer would put it in both places. `redact_secrets` is reused rather than
/// re-implemented on purpose (the packet's rule: reuse the filtering contract,
/// do not invent a second one).
fn redact_report_props(props: &mut serde_json::Map<String, Value>, bearer: &str) {
    fn walk(value: &mut Value, bearer: &str) {
        match value {
            Value::String(text) => *text = redact_secrets(text, bearer),
            Value::Array(items) => items.iter_mut().for_each(|item| walk(item, bearer)),
            Value::Object(object) => object.values_mut().for_each(|item| walk(item, bearer)),
            _ => {}
        }
    }
    for value in props.values_mut() {
        walk(value, bearer);
    }
}

/// Whose row of 「기본 AI」 a job goes by.
fn default_ai_role(payload: &AgentJobPayload) -> DefaultAiRole {
    if payload.is_welcome() {
        DefaultAiRole::Summary
    } else {
        DefaultAiRole::TeamAgent
    }
}

fn success_props(payload: &AgentJobPayload, run_id: Uuid) -> Value {
    let mut props = json!({
        "run_id": run_id,
        "source": "agent_worker.final_text.v0",
    });
    let object = props.as_object_mut().expect("json object");
    if payload.is_welcome() {
        object.insert("welcome_kind".into(), json!(WelcomeKind::Opener.as_key()));
    }
    if let Some(trigger_message_id) = payload.trigger_message_id {
        object.insert("trigger_message_id".into(), json!(trigger_message_id));
    }
    if let Some(trigger_message_seq) = payload.trigger_message_seq {
        object.insert("trigger_message_seq".into(), json!(trigger_message_seq));
    }
    if let Some(author_member_id) = payload.author_member_id {
        object.insert("author_member_id".into(), json!(author_member_id));
    }
    if let Some(attribution) = payload.source_attribution.clone() {
        object.insert("source_attribution".into(), attribution);
    }
    if let Some(swap) = payload.model_swap.clone() {
        object.insert("model_swap".into(), swap);
    }
    props
}

/// `props` on the user-visible failure notice. Same shape, different `source`,
/// plus the machine code for the failure.
///
/// A credential failure gets its own `source` and its own `error_code`, not
/// just its own text: a client that wants to surface "reconnect your account"
/// needs to branch on something stable, and matching on a Korean sentence is not
/// that.
///
/// It no longer carries `error` (goal B8 H2). That key held the provider's raw
/// reason, and `props` travels to every client over the relay, where the web
/// timeline rendered it verbatim under an 오류 label. The reason now lives in
/// `agent_run.error.reason` and `outbox.last_error` only. Support reads a row;
/// the channel reads a sentence.
fn failure_props(payload: &AgentJobPayload, run_id: Uuid, code: &str) -> Value {
    let mut props = success_props(payload, run_id);
    let object = props.as_object_mut().expect("json object");
    object.remove("welcome_kind");
    object.remove("model_swap");
    let source = if code == PROVIDER_AUTH_FAILED {
        "agent_worker.provider_auth_failure.v0"
    } else {
        "agent_worker.provider_failure.v0"
    };
    object.insert("source".into(), json!(source));
    object.insert("error_code".into(), json!(code));
    props
}

/// Hold a dedicated `LISTEN outbox` connection and nudge the drain loop. A
/// dropped connection degrades to poll-only (Swift parity): latency suffers,
/// delivery does not.
async fn listen_loop(database_url: String, wake: mpsc::Sender<()>) {
    loop {
        match PgListener::connect(&database_url).await {
            Ok(mut listener) => match listener.listen(NOTIFY_CHANNEL).await {
                Ok(()) => loop {
                    match listener.recv().await {
                        Ok(notification) => {
                            // The trigger sends the row's `kind`; a broadcast
                            // wake is harmless (the claim filters by kind) but
                            // skipping it avoids churning the claim query.
                            if notification.payload() == "agent_job" {
                                let _ = wake.try_send(());
                            }
                        }
                        Err(error) => {
                            tracing::warn!(error = %error, "LISTEN connection lost; poll fallback");
                            break;
                        }
                    }
                },
                Err(error) => {
                    tracing::warn!(error = %error, "LISTEN registration failed; poll fallback");
                }
            },
            Err(error) => {
                tracing::warn!(error = %error, "LISTEN connect failed; poll fallback");
            }
        }
        if wake.is_closed() {
            return;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// Publish the terminal `agent.status` frame for a run this worker just ended
/// (goal SRV-B3c) — the worker-side twin of `momo-server`'s
/// `routes::shared::emit_terminal_agent_status`, and deliberately the same six
/// lines around the same builder.
///
/// Two copies exist because `momo-agent` is a payload crate with no `momo-outbox`
/// dependency (invariant #3 keeps the single outbox INSERT in one place, and the
/// frame's *shape* in another). What must not be duplicated is the shape, and it
/// is not: both callers ask `momo_agent::terminal_agent_status_payload`.
async fn emit_terminal_agent_status(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
    status: RunStatus,
) -> Result<(), DbError> {
    let Some(frame) = momo_agent::terminal_agent_status_payload(
        workspace_id,
        channel_id,
        agent_member_id,
        run_id,
        status,
        now_ms(),
    ) else {
        return Ok(());
    };
    emit_rail_frame(conn, workspace_id, channel_id, &frame).await
}

/// Publish the `(thinking, awaiting_approval)` rail frame for a run this worker's transaction just
/// parked on a person (#5084) — the worker-side twin of `momo-server`'s
/// `routes::shared::emit_awaiting_approval_agent_status`, the same few lines around the same
/// builder ([`momo_agent::awaiting_approval_agent_status_payload`]).
///
/// It must be called on the **park's own connection** and only once the guarded park has returned
/// `true`: the frame then commits with the run's new status and the card, or not at all, and a
/// retried turn that lost the park never reaches it.
async fn emit_awaiting_approval_agent_status(
    conn: &mut PgConnection,
    address: momo_agent::AgentRunAddress,
    approval_id: Uuid,
) -> Result<(), DbError> {
    let frame = momo_agent::awaiting_approval_agent_status_payload(address, now_ms(), approval_id);
    emit_rail_frame(conn, address.workspace_id, address.channel_id, &frame).await
}

/// Put one already-shaped rail frame on the outbox — the worker's twin of
/// `momo-server`'s `routes::shared::emit_rail_frame`, partitioned on the channel
/// so every frame of a turn shares one FIFO with that turn's messages.
async fn emit_rail_frame(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    frame: &Value,
) -> Result<(), DbError> {
    momo_outbox::emit_outbox(
        conn,
        workspace_id,
        momo_outbox::OutboxKind::Broadcast,
        "publish",
        frame,
        Some(channel_id),
    )
    .await?;
    Ok(())
}

/// End a resumed run whose agent is no longer eligible, in the start transaction (#7368).
///
/// `lock_gateway_run_in_tx` cannot see such a run, so `mark_run_failed` would leave it `queued`.
/// Same terminal write and the same `{code, reason}` error `mark_run_failed` records, and no message
/// in the channel. A run a person cancelled (or one already finished) is not touched.
async fn close_ineligible_resume_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(), DbError> {
    let status: Option<String> = momo_db::sqlx::query_scalar(
        "SELECT status::text FROM agent_run WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
    )
    .bind(run_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    if !matches!(status.as_deref(), Some("queued" | "running" | "failed")) {
        return Ok(());
    }
    let error = json!({"code": PROVIDER_FAILED, "reason": SUPPRESSED_RUN_OR_AGENT_INELIGIBLE});
    finish_run_in_tx(conn, run_id, false, &json!({}), Some(&error)).await?;
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    emit_terminal_agent_status(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        run_id,
        RunStatus::Failed,
    )
    .await?;
    Ok(())
}

/// Check whether `model` is permitted for this turn when the agent is a
/// shared-runner personal profile (`Some(allowed_models)`). Ordinary agents
/// pass `None` and stay on their existing path.
fn shared_runner_turn_model_allowed(allowed_models: Option<&[String]>, model: &str) -> bool {
    match allowed_models {
        None => true,
        Some(allowed) => {
            let trimmed = model.trim();
            !trimmed.is_empty() && allowed.iter().any(|entry| entry == trimmed)
        }
    }
}

/// Build the provider [`ChatRequest`] for one worker turn.
///
/// ADR-0235 D8 (#7755): signal runs drop all operator `tools` schemas outside the closed list and
/// never carry non-allowed `momo_tools`.
///
/// ADR-0228 D2 · 로8 (#7791): when `shared_runner_allowed_models` is `Some(allowed)`, strips all
/// tools and refuses any model outside `allowed` (`Err("shared_runner_model_not_allowed")`) so a
/// queued job can never be dispatched outside the runner × workspace allow-list.
fn build_turn_chat_request(
    payload: &AgentJobPayload,
    provider: Option<String>,
    default_model: &str,
    default_max_output_tokens: i32,
    messages: Vec<ChatMessage>,
    momo_tools: Vec<momo_agent::tools::ToolDefinition>,
    shared_runner_allowed_models: Option<&[String]>,
) -> Result<ChatRequest, &'static str> {
    let is_shared_runner_profile = shared_runner_allowed_models.is_some();
    let effective_model = payload.model_or(default_model);
    if !shared_runner_turn_model_allowed(shared_runner_allowed_models, effective_model) {
        return Err("shared_runner_model_not_allowed");
    }
    let momo_tools = if is_shared_runner_profile {
        Vec::new()
    } else if payload.is_signal() {
        momo_agent::signal::filter_worker_tool_definitions(momo_tools)
    } else {
        momo_tools
    };
    let tools = if is_shared_runner_profile {
        Vec::new()
    } else {
        payload.tool_schema_for_turn()
    };
    Ok(ChatRequest {
        provider,
        model: effective_model.to_string(),
        messages,
        max_tokens: Some(
            payload
                .max_output_tokens
                .unwrap_or(default_max_output_tokens)
                .max(1),
        ),
        room: None,
        background: false,
        tools,
        momo_tools,
    })
}

/// Layer-2 call-time check for shared-runner personal profiles (ADR-0228 D2 · 로8, #7791):
/// refuses arbitrary code, tool execution, and personal app volume access (all 0).
fn shared_runner_turn_tool_refusal_body(
    is_shared_runner_profile: bool,
    tool_name: &str,
) -> Option<&'static str> {
    if is_shared_runner_profile && !momo_agent::shared_runner_tool_allowed(tool_name) {
        Some(SHARED_RUNNER_TOOL_SENTENCE)
    } else {
        None
    }
}

/// Layer-2 call-time check for worker tool execution (ADR-0235 D8 · ADR-0162 증보 10, #7755):
/// returns the refusal notice body when a signal run attempts to call any tool outside the closed
/// list, preventing execution and approval-card creation.
fn signal_turn_tool_refusal_body(
    payload: &AgentJobPayload,
    tool_name: &str,
) -> Option<&'static str> {
    if payload.refuses_tool_call(tool_name) {
        Some(SIGNAL_TOOL_SENTENCE)
    } else {
        None
    }
}

/// Convert the JSON entries returned by
/// `momo_messaging::agent_context_window_for_member_in_tx` into the
/// [`RecentMessage`] slice consumed by [`read_floor`] and [`context::assemble`].
fn decode_window_messages(window: Vec<Value>) -> Vec<RecentMessage> {
    window
        .into_iter()
        .filter_map(|value| serde_json::from_value::<RecentMessage>(value).ok())
        .collect()
}

/// Pure per-row eligibility decision for workspace team keys (#7794, ADR-0228 D3·D4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkspaceTeamRowEligibility {
    Eligible,
    Skip,
    Block(&'static str),
}

fn workspace_team_key_row_eligibility(
    meta: &momo_settings::WorkspaceTeamKeyMeta,
    purpose: momo_settings::KeyUsagePurpose,
    effective_model: &str,
    model_priced: bool,
) -> WorkspaceTeamRowEligibility {
    if meta.is_revoked() || !meta.enabled {
        return WorkspaceTeamRowEligibility::Skip;
    }
    if !meta.usage_flags.allows(purpose) {
        return WorkspaceTeamRowEligibility::Skip;
    }
    if !meta.allowed_models.is_empty() {
        let allowance = momo_settings::ModelAllowance::AllowList(meta.allowed_models.clone());
        if !allowance.allows(effective_model) {
            return WorkspaceTeamRowEligibility::Skip;
        }
    }
    if meta.is_direct_url && !model_priced {
        return WorkspaceTeamRowEligibility::Block("direct_url_pricing_missing");
    }
    WorkspaceTeamRowEligibility::Eligible
}

/// Re-verify requester and optional channel eligibility inside a tenant transaction dropped to
/// `momo_helper_read` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, SELECT-only under FORCE RLS) (#7942).
///
/// Refuses to read any tenant row unless `current_user` is `momo_helper_read`, neither superuser
/// nor BYPASSRLS, and `app.workspace_id` matches `workspace_id`. Serializes with membership
/// lifecycle mutations, channel archiving, and channel member removals via
/// [`momo_settings::lock_membership_state_shared`] (L0 shared advisory lock) without requiring
/// `UPDATE` privilege for row-level `FOR SHARE`.
pub async fn verify_voice_requester_and_channel_in_rls_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    requester_member_id: Uuid,
    channel_id: Option<Uuid>,
) -> Result<Result<(), &'static str>, DbError> {
    let (role, bound_ws, bypass): (String, String, bool) = momo_db::sqlx::query_as(
        "SELECT current_user::text, \
                COALESCE(current_setting('app.workspace_id', true), ''), \
                COALESCE((SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user), true)",
    )
    .fetch_one(&mut *conn)
    .await?;
    if role != momo_workspace_actions::team_ai_tools::HELPER_READ_ROLE
        || bypass
        || bound_ws != workspace_id.to_string()
    {
        return Err(DbError::from(momo_db::sqlx::Error::Protocol(
            "voice eligibility check requires NOBYPASSRLS momo_helper_read with matching app.workspace_id"
                .into(),
        )));
    }
    momo_settings::lock_membership_state_shared(conn, workspace_id).await?;
    let req_sql = "SELECT EXISTS (SELECT 1 FROM workspace_membership wm \
        JOIN member m ON m.workspace_id = wm.workspace_id AND m.id = wm.member_id \
        WHERE wm.workspace_id = $1 AND wm.member_id = $2 AND m.kind = 'human' \
          AND m.status = 'active' AND m.deleted_at IS NULL \
          AND wm.role <> 'guest'::membership_role)";
    let ok: bool = momo_db::sqlx::query_scalar(req_sql)
        .bind(workspace_id)
        .bind(requester_member_id)
        .fetch_one(&mut *conn)
        .await?;
    if !ok {
        return Ok(Err("voice_requester_ineligible"));
    }
    if let Some(ch_id) = channel_id {
        let ch_sql = "SELECT (c.archived_at IS NOT NULL), EXISTS ( \
            SELECT 1 FROM membership ms WHERE ms.workspace_id = $1 \
              AND ms.channel_id = c.id AND ms.member_id = $3 AND ms.left_at IS NULL \
              AND ms.role <> 'guest'::membership_role \
            ) FROM channel c WHERE c.workspace_id = $1 AND c.id = $2";
        let row: Option<(bool, bool)> = momo_db::sqlx::query_as(ch_sql)
            .bind(workspace_id)
            .bind(ch_id)
            .bind(requester_member_id)
            .fetch_optional(&mut *conn)
            .await?;
        match row {
            None => return Ok(Err("voice_channel_missing")),
            Some((true, _)) => return Ok(Err("voice_channel_archived")),
            Some((_, false)) => return Ok(Err("voice_channel_membership_required")),
            Some((false, true)) => {}
        }
    }
    Ok(Ok(()))
}

/// Panic while holding `lock`, as a turn that dies inside it does (ADR-0245 CQ6-4).
#[cfg(test)]
pub(crate) fn die_holding<T>(lock: &Mutex<T>) {
    let died = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        panic!("a turn died here, on purpose");
    }));
    assert!(died.is_err() && lock.is_poisoned());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_team_key_eligibility_checks_purpose_revocation_allowed_models_and_direct_url_pricing(
    ) {
        let now = chrono::Utc::now();
        let base_meta = momo_settings::WorkspaceTeamKeyMeta {
            id: Uuid::new_v4(),
            workspace_id: Uuid::new_v4(),
            slot_kind: momo_settings::WorkspaceTeamSlotKind::Primary,
            position: 0,
            provider: "openai".to_string(),
            provider_format: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            is_direct_url: false,
            billing_org: "org-test".to_string(),
            allowed_models: vec!["gpt-4o-mini".to_string()],
            pricing_version: None,
            key_source: momo_settings::WORKSPACE_TEAM_KEY_ORIGIN.to_string(),
            usage_flags: momo_settings::KeyUsageFlags::default(),
            enabled: true,
            envelope_format: 2,
            body_generation: 1,
            wrap_generation: 1,
            master_key_ref: "master-v1".to_string(),
            bearer_kind: "bearer".to_string(),
            bearer_last4: Some("7794".to_string()),
            bearer_unsafe: false,
            revision: 1,
            created_by: None,
            updated_by: None,
            revoked_by: None,
            created_at: now,
            updated_at: now,
            revoked_at: None,
        };

        // Allowed model succeeds; model outside allowlist is rejected.
        assert_eq!(
            workspace_team_key_row_eligibility(
                &base_meta,
                momo_settings::KeyUsagePurpose::TeamAgentReply,
                "gpt-4o-mini",
                false,
            ),
            WorkspaceTeamRowEligibility::Eligible
        );
        assert_eq!(
            workspace_team_key_row_eligibility(
                &base_meta,
                momo_settings::KeyUsagePurpose::TeamAgentReply,
                "gpt-5-not-listed",
                true,
            ),
            WorkspaceTeamRowEligibility::Skip
        );

        // Disabling one purpose skips only that purpose; other purposes stay eligible.
        let mut no_reply = base_meta.clone();
        no_reply.usage_flags.team_agent_reply = false;
        assert_eq!(
            workspace_team_key_row_eligibility(
                &no_reply,
                momo_settings::KeyUsagePurpose::TeamAgentReply,
                "gpt-4o-mini",
                true,
            ),
            WorkspaceTeamRowEligibility::Skip
        );
        assert_eq!(
            workspace_team_key_row_eligibility(
                &no_reply,
                momo_settings::KeyUsagePurpose::AutomatedWork,
                "gpt-4o-mini",
                true,
            ),
            WorkspaceTeamRowEligibility::Eligible
        );
        assert_eq!(
            workspace_team_key_row_eligibility(
                &no_reply,
                momo_settings::KeyUsagePurpose::VoiceTranscription,
                "gpt-4o-mini",
                true,
            ),
            WorkspaceTeamRowEligibility::Eligible
        );

        // Disabling voice skips ONLY voice; reply & automated work stay eligible (#7942).
        let mut nv = base_meta.clone();
        nv.usage_flags.voice_transcription = false;
        let e = |p| workspace_team_key_row_eligibility(&nv, p, "gpt-4o-mini", true);
        use momo_settings::KeyUsagePurpose as P;
        use WorkspaceTeamRowEligibility as E;
        assert_eq!(e(P::VoiceTranscription), E::Skip);
        assert_eq!(e(P::TeamAgentReply), E::Eligible);
        assert_eq!(e(P::AutomatedWork), E::Eligible);

        // Revoked key is skipped for every purpose.
        let mut revoked = base_meta.clone();
        revoked.enabled = false;
        revoked.revoked_at = Some(now);
        for purpose in [
            momo_settings::KeyUsagePurpose::TeamAgentReply,
            momo_settings::KeyUsagePurpose::AutomatedWork,
            momo_settings::KeyUsagePurpose::VoiceTranscription,
        ] {
            assert_eq!(
                workspace_team_key_row_eligibility(&revoked, purpose, "gpt-4o-mini", true),
                WorkspaceTeamRowEligibility::Skip
            );
        }

        // Direct URL requires pricing for the final model; unpriced blocks, priced succeeds.
        let mut direct = base_meta.clone();
        direct.is_direct_url = true;
        direct.base_url = "https://direct.public-example.com/v1".to_string();
        assert_eq!(
            workspace_team_key_row_eligibility(
                &direct,
                momo_settings::KeyUsagePurpose::TeamAgentReply,
                "gpt-4o-mini",
                false,
            ),
            WorkspaceTeamRowEligibility::Block("direct_url_pricing_missing")
        );
        assert_eq!(
            workspace_team_key_row_eligibility(
                &direct,
                momo_settings::KeyUsagePurpose::TeamAgentReply,
                "gpt-4o-mini",
                true,
            ),
            WorkspaceTeamRowEligibility::Eligible
        );
    }

    #[test]
    fn workspace_team_key_voice_only_disabled_skips_only_voice_7942() {
        let now = chrono::Utc::now();
        let meta = momo_settings::WorkspaceTeamKeyMeta {
            id: Uuid::new_v4(),
            workspace_id: Uuid::new_v4(),
            slot_kind: momo_settings::WorkspaceTeamSlotKind::Primary,
            position: 0,
            provider: "openai".to_string(),
            provider_format: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            is_direct_url: false,
            billing_org: "org-test".to_string(),
            allowed_models: vec!["gpt-4o-mini".to_string()],
            pricing_version: None,
            key_source: momo_settings::WORKSPACE_TEAM_KEY_ORIGIN.to_string(),
            usage_flags: momo_settings::KeyUsageFlags {
                team_agent_reply: true,
                automated_work: true,
                voice_transcription: false,
            },
            enabled: true,
            envelope_format: 2,
            body_generation: 1,
            wrap_generation: 1,
            master_key_ref: "master-v1".to_string(),
            bearer_kind: "bearer".to_string(),
            bearer_last4: Some("7942".to_string()),
            bearer_unsafe: false,
            revision: 1,
            created_by: None,
            updated_by: None,
            revoked_by: None,
            created_at: now,
            updated_at: now,
            revoked_at: None,
        };
        use momo_settings::KeyUsagePurpose as P;
        use WorkspaceTeamRowEligibility as E;
        assert_eq!(
            workspace_team_key_row_eligibility(&meta, P::VoiceTranscription, "gpt-4o-mini", true),
            E::Skip
        );
        assert_eq!(
            workspace_team_key_row_eligibility(&meta, P::TeamAgentReply, "gpt-4o-mini", true),
            E::Eligible
        );
        assert_eq!(
            workspace_team_key_row_eligibility(&meta, P::AutomatedWork, "gpt-4o-mini", true),
            E::Eligible
        );
    }

    /// goal B8 H2. A user who gets nothing cannot tell an outage from an agent
    /// that ignored them, so the notice still has to exist; what it must NOT do
    /// is hand them the provider's own words. These assertions are the ones that
    /// fail if somebody re-appends a `Details:` tail "just for debugging".
    #[test]
    fn the_degraded_message_is_one_korean_sentence_with_no_provider_text() {
        let message = degraded_provider_message();
        assert!(message.contains("다시 멘션"), "{message}");
        assert!(!message.contains("Details"), "{message}");
        assert!(!message.contains("Hermes"), "{message}");
        assert!(
            !message.chars().any(|c| c.is_ascii_alphabetic()),
            "no English internal vocabulary reaches the channel: {message}"
        );
    }

    /// #4908. The sentence that stands where a picture address was cut is one plain Korean line, and it
    /// can stand anywhere an address stood — in a markdown image's place, in a JSON string of a
    /// completion report — without breaking it or being read as a picture again: no quote, backslash,
    /// newline or markup, and none of the words the cut exists to keep out of the channel.
    #[test]
    fn the_picture_removed_sentence_is_one_plain_korean_line_that_cannot_break_what_it_stands_in() {
        let sentence = PICTURE_REMOVED_SENTENCE;
        assert!(sentence.ends_with("어요."), "{sentence}");
        for forbidden in [
            "data:",
            "base64",
            "MEDIA:",
            "oort-expression",
            "oort:report",
            "![",
            "](",
            "```",
            "\"",
            "\\",
            "\n",
            "<",
            ">",
        ] {
            assert!(!sentence.contains(forbidden), "{forbidden:?} in {sentence}");
        }
        assert!(
            !sentence.chars().any(|c| c.is_ascii_alphabetic()),
            "no English vocabulary reaches the channel: {sentence}"
        );
        let wrapped = format!("{{\"summary\":\"{sentence}\"}}");
        let parsed: Value = serde_json::from_str(&wrapped).expect("still a JSON string");
        assert_eq!(parsed["summary"], json!(sentence));
    }

    /// The provider's words are moved, not deleted. `props` rides the relay to
    /// every client, so the reason must not be in it; the run record keeps it.
    #[test]
    fn the_failure_notice_props_carry_a_code_and_never_the_reason() {
        let run_id = Uuid::from_u128(3);
        let payload: AgentJobPayload = serde_json::from_value(json!({
            "agent_member_id": Uuid::from_u128(1),
            "channel_id": Uuid::from_u128(2),
        }))
        .expect("decode");
        let props = failure_props(&payload, run_id, PROVIDER_FAILED);
        assert!(props.get("error").is_none(), "{props}");
        assert_eq!(props["error_code"], json!(PROVIDER_FAILED));
    }

    /// The last line of defence before a provider's own error text reaches a
    /// channel, `outbox.last_error`, and the log.
    #[test]
    fn a_bearer_echoed_by_the_provider_never_reaches_the_user() {
        let leaked = "invalid api key: sk-live-abcdefgh (rotate it)";
        assert_eq!(
            redact_secrets(leaked, "sk-live-abcdefgh"),
            "invalid api key: <redacted> (rotate it)"
        );
        // A too-short "bearer" must not turn every occurrence of a common
        // substring into <redacted> noise.
        assert_eq!(redact_secrets("abc def", "abc"), "abc def");
    }

    /// #4820 C2a: a picture tool's error body may echo the address it failed to fetch, and this string
    /// is about to become `outbox.last_error`, `agent_run.error.reason` or a log line. The token is
    /// scrubbed; the rest of the sentence stays so support can still read what failed.
    #[test]
    fn a_photo_address_echoed_by_the_provider_loses_its_token() {
        let token = "sample-1";
        let url = format!(
            "https://oort.example.com/v1/self-media/01234567-89ab-cdef-0123-456789abcdef/{token}"
        );
        let echoed = format!("image tool could not fetch {url}: 404");
        let cleaned = redact_secrets(&echoed, "unrelated-bearer");
        assert!(!cleaned.contains(token), "{cleaned}");
        assert_eq!(
            cleaned,
            "image tool could not fetch https://oort.example.com/v1/self-media/01234567-89ab-cdef-0123-456789abcdef/<redacted>: 404"
        );
        // The bearer scrub and the userinfo scrub still run beside it.
        let both = format!("key sk-live-abcdefgh then {url}");
        let cleaned = redact_secrets(&both, "sk-live-abcdefgh");
        assert!(
            !cleaned.contains(token) && !cleaned.contains("sk-live-abcdefgh"),
            "{cleaned}"
        );
    }

    /// `reqwest` transport errors print the request URL, and an operator may
    /// have pasted credentials into `provider_link.base_url`.
    #[test]
    fn url_userinfo_is_stripped_from_a_transport_error() {
        let error = "error sending request for url (https://key:secret@gw.example/v1/chat)";
        assert_eq!(
            redact_secrets(error, "unrelated-bearer"),
            "error sending request for url (https://<redacted>@gw.example/v1/chat)"
        );
        // A URL without userinfo is left exactly as it was.
        let clean = "error sending request for url (https://gw.example/v1/chat)";
        assert_eq!(redact_secrets(clean, "unrelated-bearer"), clean);
        // Two URLs in one string: both are handled.
        let two = "https://a:b@x.test/1 and https://c:d@y.test/2";
        assert_eq!(
            redact_url_userinfo(two),
            "https://<redacted>@x.test/1 and https://<redacted>@y.test/2"
        );
    }

    #[test]
    fn success_props_carry_the_trigger_linkage_swift_records() {
        let run_id = Uuid::from_u128(3);
        let payload: AgentJobPayload = serde_json::from_value(json!({
            "agent_member_id": Uuid::from_u128(1),
            "channel_id": Uuid::from_u128(2),
            "trigger_message_id": Uuid::from_u128(6),
            "trigger_message_seq": 42,
            "author_member_id": Uuid::from_u128(5),
        }))
        .expect("decode");
        let props = success_props(&payload, run_id);
        assert_eq!(props["run_id"], json!(run_id));
        assert_eq!(props["source"], json!("agent_worker.final_text.v0"));
        assert_eq!(props["trigger_message_seq"], json!(42));
        assert_eq!(props["author_member_id"], json!(Uuid::from_u128(5)));

        let failure = failure_props(&payload, run_id, PROVIDER_FAILED);
        assert_eq!(failure["source"], json!("agent_worker.provider_failure.v0"));
        assert_eq!(failure["error_code"], json!(PROVIDER_FAILED));
        assert_eq!(failure["trigger_message_seq"], json!(42));

        // A dead credential is a different thing from a broken provider, and a
        // client that wants to say "reconnect your account" has to be able to
        // branch on something stable rather than on a Korean sentence.
        let auth = failure_props(&payload, run_id, PROVIDER_AUTH_FAILED);
        assert_eq!(
            auth["source"],
            json!("agent_worker.provider_auth_failure.v0")
        );
        assert_eq!(auth["error_code"], json!(PROVIDER_AUTH_FAILED));
    }

    /// The 401/403 interception. Widening it to every 4xx would make a malformed
    /// request burn a refresh; narrowing it to 401 alone would miss the gateways
    /// that answer 403 for an expired token.
    #[test]
    fn only_a_credential_rejection_triggers_the_oauth_replay() {
        let ok: Result<(), ProviderError> = Ok(());
        assert!(!is_auth_rejection(&ok));
        assert!(is_auth_rejection::<()>(&Err(ProviderError::HttpStatus(
            401,
            "".into()
        ))));
        assert!(is_auth_rejection::<()>(&Err(ProviderError::HttpStatus(
            403,
            "".into()
        ))));
        assert!(!is_auth_rejection::<()>(&Err(ProviderError::HttpStatus(
            400,
            "".into()
        ))));
        assert!(!is_auth_rejection::<()>(&Err(ProviderError::HttpStatus(
            429,
            "".into()
        ))));
        assert!(!is_auth_rejection::<()>(&Err(ProviderError::Unreachable(
            "x".into()
        ))));
    }

    /// A legacy bearer link must never enter the OAuth path: it has no grant, and
    /// asking it to refresh would fail every turn on a link that works fine.
    #[test]
    fn a_bearer_transport_never_asks_for_a_refresh() {
        let transport = ResolvedTransport {
            endpoint: ProviderEndpoint::default(),
            credential: LinkCredential::Bearer("sk-live-abcdefgh".into()),
            link_updated_at_ms: Some(1),
            link_vault_meta: None,
            key_ref_id: None,
            relay: None,
        };
        assert!(!transport.is_oauth());
        assert!(!transport.needs_refresh(i64::MAX));
    }

    /// B5.4b: the transport reports one wire, and it is the endpoint's. A second
    /// derivation (say, "is_oauth() ⇒ Responses") could disagree with the
    /// endpoint the request is actually built from, and the request would then
    /// be assembled for one wire and posted to the other's path.
    #[test]
    fn the_transport_reports_the_wire_its_endpoint_will_actually_post_to() {
        let transport = |wire| ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: "https://gw.example/v1".into(),
                wire,
                ..ProviderEndpoint::default()
            },
            credential: LinkCredential::Bearer("sk".into()),
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: None,
            relay: None,
        };
        assert_eq!(
            transport(ProviderWire::ChatCompletions).wire(),
            ProviderWire::ChatCompletions
        );
        assert_eq!(
            transport(ProviderWire::Responses).endpoint.url(),
            "https://gw.example/v1/responses"
        );
    }

    /// The env fallback carries no `link_updated_at_ms`, and that absence is what
    /// makes "a refresh never writes to a link that did not supply it"
    /// structural rather than a rule someone has to remember.
    #[test]
    fn an_oauth_transport_refreshes_on_a_missing_token_and_near_its_deadline() {
        let mut credential = OpenAiOAuthCredential::from_refresh_token("rt");
        let transport = |credential: &OpenAiOAuthCredential, updated_at| ResolvedTransport {
            endpoint: ProviderEndpoint::default(),
            credential: LinkCredential::OpenAiOAuth(Box::new(credential.clone())),
            link_updated_at_ms: updated_at,
            link_vault_meta: None,
            key_ref_id: None,
            relay: None,
        };

        let fresh_link = transport(&credential, Some(7));
        assert!(fresh_link.is_oauth());
        assert!(
            fresh_link.needs_refresh(0),
            "a grant with no access token must mint one before the first call"
        );

        credential.access_token = Some("at".into());
        credential.expires_at_ms = Some(10_000_000);
        assert!(!transport(&credential, Some(7)).needs_refresh(9_000_000));
        assert!(
            transport(&credential, Some(7)).needs_refresh(10_000_000 - EXPIRY_SKEW_MS),
            "the skew window counts as expired"
        );
        assert_eq!(transport(&credential, None).link_updated_at_ms, None);
    }

    /// ADR-0155 — the settle path tells a human's cancel apart from every other
    /// suppression, because the two get **different words** on the message they
    /// leave hanging open mid-sentence.
    ///
    /// Rename the constant on one side only and this goes red. Without it the
    /// mismatch is silent: a cancel would settle exactly as it does today and
    /// the half-written answer would be marked 「응답이 끊김」 instead of
    /// 「중단됨」 — telling the person who pressed stop that the provider died.
    /// A bug with no error, no log line and no failing request anywhere.
    #[test]
    fn a_cancel_and_a_lost_run_close_a_streamed_message_with_different_words() {
        assert_eq!(
            TurnCommit::Suppressed(SUPPRESSED_RUN_CANCELLED).closing_outcome(),
            Some(StreamCloseOutcome::Cancelled)
        );
        assert_eq!(
            TurnCommit::Suppressed("run missing or agent ineligible").closing_outcome(),
            Some(StreamCloseOutcome::Failed),
            "an agent that lost its channel mid-answer stopped on nobody's instruction"
        );
        assert_eq!(
            TurnCommit::Committed {
                delegated: 0,
                blocked: 0
            }
            .closing_outcome(),
            None,
            "a committed turn closed its own message inside the transaction"
        );
    }

    /// #1161 — the predicate the closing slice and the A2A guard both stand on.
    ///
    /// The middle case is the one that matters: a message whose stream has
    /// already been closed reads as *not open*, which is what makes a re-claimed
    /// job neither spend a revision nor delegate a second time.
    #[test]
    fn only_a_message_still_streaming_has_a_revision_to_close() {
        assert_eq!(open_stream_rev(&json!({})), None, "never streamed");
        assert_eq!(
            open_stream_rev(&json!({ STREAM_PROPS_KEY: { "rev": 7, "streaming": true } })),
            Some(7)
        );
        assert_eq!(
            open_stream_rev(&json!({ STREAM_PROPS_KEY: { "rev": 7, "streaming": false } })),
            None,
            "already closed — the second close must be a no-op, not a rev bump"
        );
        assert_eq!(
            open_stream_rev(
                &json!({ STREAM_PROPS_KEY: { "rev": 7, "streaming": true, "outcome": "cancelled" } })
            ),
            Some(7),
            "an outcome and `streaming: true` cannot both be true, but if a producer \
             ever writes it the close is still the honest move"
        );
        assert_eq!(
            open_stream_rev(&json!({
                STREAM_PROPS_KEY: {
                    "rev": 7, "streaming": false, "outcome": "failed", "provisional": true
                }
            })),
            Some(7),
            "a freeze between attempts is still to be ended: the commit that follows it \
             closes the message it froze"
        );
        assert_eq!(
            open_stream_rev(&json!({
                STREAM_PROPS_KEY: { "rev": 7, "streaming": false, "outcome": "failed" }
            })),
            None,
            "the same words without the marker are the end of a turn that failed"
        );
    }

    /// ADR-0228 D4 / #6456 Acceptance #3: a `vault_closed` transport MUST NOT be
    /// treated as configured even when `HERMES_API_KEY` env is configured, so the
    /// worker closes the turn with 0 env fallback.
    #[test]
    fn vault_closed_transport_is_never_configured_even_with_real_env_key() {
        let env_provider = momo_settings::ProviderConfig {
            mode: momo_settings::ProviderMode::ExternalHermes,
            base_url: "https://env.example.com/v1".to_string(),
            bearer: "sk-real-env-key-must-never-be-used".to_string(),
            allow_local_loopback: false,
        };
        assert!(env_provider.key_configured());

        // Positive control: environment transport IS configured.
        let env_t = ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: env_provider.base_url.clone(),
                bearer: env_provider.bearer.clone(),
                source: ProviderSource::Environment.as_str(),
                wire: ProviderWire::ChatCompletions,
                account_id: None,
            },
            credential: LinkCredential::Bearer(env_provider.bearer.clone()),
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: None,
            relay: None,
        };
        assert!(transport_is_configured(&env_t, &env_provider));

        // Negative control: vault_closed transport is NEVER configured (removing the
        // `VAULT_CLOSED_SOURCE` branch in `transport_is_configured` turns this RED).
        let closed = AgentWorker::vault_closed_transport();
        assert!(!transport_is_configured(&closed, &env_provider));
        assert!(closed.endpoint.bearer.is_empty());
        assert_eq!(closed.endpoint.source, VAULT_CLOSED_SOURCE);
    }

    /// ADR-0228 D4 / #6456: OAuth refresh write-back keeps legacy format-1 rows on
    /// format 1 regardless of the write switch or installation id, while v2 rows
    /// require exact row-bound metadata and installation id without fabricating defaults.
    #[test]
    fn link_reseal_plan_keeps_legacy_rows_on_v1_when_switch_on_and_requires_v2_binding() {
        let cred_id = Uuid::from_u128(0x6456_0001);
        let legacy_meta = LinkVaultMeta {
            credential_id: cred_id,
            base_url: "https://chatgpt.com/backend-api/codex".to_string(),
            provider_format: None,
            envelope_format: MODEL_ENVELOPE_FORMAT_LEGACY,
            body_generation: None,
        };
        let switch_on_with_inst = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-6456".to_string()),
            ..ModelVaultConfig::default()
        };
        let switch_on_without_inst = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: None,
            ..ModelVaultConfig::default()
        };
        assert_eq!(
            plan_link_reseal(Some(&legacy_meta), &switch_on_with_inst),
            Ok(LinkResealPlan::LegacyV1)
        );
        assert_eq!(
            plan_link_reseal(Some(&legacy_meta), &switch_on_without_inst),
            Ok(LinkResealPlan::LegacyV1)
        );

        let v2_meta = LinkVaultMeta {
            credential_id: cred_id,
            base_url: "https://chatgpt.com/backend-api/codex".to_string(),
            provider_format: Some("openai".to_string()),
            envelope_format: MODEL_ENVELOPE_FORMAT_V2,
            body_generation: Some(1),
        };
        let switch_off_with_inst = ModelVaultConfig {
            new_envelope_write_enabled: false,
            installation_id: Some("inst-6456".to_string()),
            ..ModelVaultConfig::default()
        };
        assert_eq!(
            plan_link_reseal(Some(&v2_meta), &switch_off_with_inst),
            Ok(LinkResealPlan::EnvelopeV2 {
                credential_id: cred_id,
                provider_format: "openai".to_string(),
                base_url: "https://chatgpt.com/backend-api/codex".to_string(),
                installation_id: "inst-6456".to_string(),
                next_body_generation: 2,
            })
        );
        assert_eq!(
            plan_link_reseal(Some(&v2_meta), &switch_on_without_inst),
            Err(VaultError::InvalidBinding("installation_id"))
        );

        let v2_missing_provider = LinkVaultMeta {
            provider_format: None,
            ..v2_meta.clone()
        };
        assert_eq!(
            plan_link_reseal(Some(&v2_missing_provider), &switch_off_with_inst),
            Err(VaultError::InvalidBinding("provider"))
        );

        let unknown_fmt = LinkVaultMeta {
            envelope_format: 99,
            ..v2_meta
        };
        assert_eq!(
            plan_link_reseal(Some(&unknown_fmt), &switch_off_with_inst),
            Err(VaultError::UnknownFormat(99))
        );
        assert_eq!(
            plan_link_reseal(None, &switch_off_with_inst),
            Err(VaultError::MalformedEnvelope)
        );
    }

    /// ADR-0228 D4 / #6456: refreshing a v2 OAuth row when the worker has no
    /// installation id closes before calling the token endpoint and emits
    /// symbolic logs with zero secret canaries.
    #[tokio::test]
    async fn v2_refresh_without_installation_id_closes_before_spending_rotation_and_emits_no_secrets(
    ) {
        use std::sync::Mutex;
        use tracing::field::{Field, Visit};
        use tracing::instrument::WithSubscriber as _;
        use tracing::Subscriber;

        const RT_CANARY: &str = "CANARY_RT_6456_NEVER_LOG";
        const AT_CANARY: &str = "CANARY_AT_6456_NEVER_LOG";
        const MK_CANARY: &str = "CANARY_MK_6456_WORKER_NEVER_LOG";

        #[derive(Default)]
        struct Capture(Arc<Mutex<String>>);
        struct FieldBuf<'a>(&'a mut String);
        impl Visit for FieldBuf<'_> {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                use std::fmt::Write as _;
                let _ = write!(self.0, "{}={:?} ", field.name(), value);
            }
        }
        impl Subscriber for Capture {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                let mut guard = self.0.lock().unwrap();
                event.record(&mut FieldBuf(&mut guard));
                guard.push('\n');
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }

        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://postgres:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let refresher = Arc::new(oauth::MockTokenRefresher::answering(
            oauth::RefreshedTokens {
                access_token: "at-must-not-be-minted".to_string(),
                refresh_token: Some("rt-must-not-be-rotated".to_string()),
                expires_in_secs: Some(3600),
            },
        ));
        let mut cfg = WorkerConfig::for_target("postgres://postgres:unused@127.0.0.1:1/unused")
            .with_model_vault(ModelVaultConfig {
                new_envelope_write_enabled: true,
                installation_id: None,
                ..ModelVaultConfig::default()
            });
        cfg.provider_link_master_key = Some(MK_CANARY.to_string());
        let worker = AgentWorker::with_refresher(
            pool,
            Arc::new(provider::MockChatProvider::echo()),
            Arc::clone(&refresher) as Arc<dyn TokenRefresher>,
            cfg,
        );

        let mut oauth_cred = OpenAiOAuthCredential::from_refresh_token(RT_CANARY);
        oauth_cred.access_token = Some(AT_CANARY.to_string());
        oauth_cred.expires_at_ms = Some(1);
        let mut transport = ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: "https://chatgpt.com/backend-api/codex".to_string(),
                bearer: AT_CANARY.to_string(),
                source: ProviderSource::Database.as_str(),
                wire: ProviderWire::Responses,
                account_id: None,
            },
            credential: LinkCredential::OpenAiOAuth(Box::new(oauth_cred)),
            link_updated_at_ms: Some(1_700_000_000_000),
            link_vault_meta: Some(Box::new(LinkVaultMeta {
                credential_id: Uuid::from_u128(0x6456_0002),
                base_url: "https://chatgpt.com/backend-api/codex".to_string(),
                provider_format: Some("openai".to_string()),
                envelope_format: MODEL_ENVELOPE_FORMAT_V2,
                body_generation: Some(1),
            })),
            key_ref_id: Some(Uuid::from_u128(0x6456_0002)),
            relay: None,
        };

        let captured = Arc::new(Mutex::new(String::new()));
        let subscriber = Capture(Arc::clone(&captured));
        let err = worker
            .refresh_and_reseal(&mut transport)
            .with_subscriber(subscriber)
            .await
            .expect_err("v2 refresh without installation_id must fail closed");

        assert!(
            matches!(err, RefreshError::VaultClosed(_)),
            "expected VaultClosed, got {err:?}"
        );
        assert!(
            refresher.calls().is_empty(),
            "token endpoint must not be called when v2 re-seal cannot bind installation_id"
        );
        let corpus = format!("{err} {err:?}\n{}", captured.lock().unwrap());
        for canary in [RT_CANARY, AT_CANARY, MK_CANARY] {
            assert!(!corpus.contains(canary), "canary `{canary}` leaked");
        }
    }

    /// #6476 Acceptance #1: when `PROVIDER_LINK_MASTER_KEY` is absent,
    /// `resolve_transport` MUST read `provider_link` before checking the master
    /// key and close via `check_absent_master_key` on any non-legacy row
    /// (same rule as `photo_keys::open_photo_team_keys`), never short-circuiting
    /// to `env_transport()` ahead of `read_link`.
    #[test]
    fn resolve_transport_checks_provider_link_before_absent_master_key_fallback() {
        let src = include_str!("lib.rs");
        let start = src
            .find("pub async fn resolve_transport(&self)")
            .expect("resolve_transport marker");
        let end = start
            + src[start..]
                .find("fn cached_or_closed(")
                .expect("cached_or_closed marker");
        let body = &src[start..end];
        let read_pos = body
            .find("read_link(&mut conn)")
            .expect("resolve_transport must read provider_link");
        let master_pos = body
            .find("provider_link_master_key")
            .expect("resolve_transport must check provider_link_master_key");
        let absent_rule_pos = body
            .find("check_absent_master_key(")
            .expect("resolve_transport must apply shared check_absent_master_key rule");
        assert!(
            read_pos < master_pos && master_pos < absent_rule_pos,
            "resolve_transport must read provider_link BEFORE inspecting absent master key \
             and apply check_absent_master_key (read={read_pos}, master={master_pos}, rule={absent_rule_pos})"
        );
    }

    /// #6552 Acceptance #1: when the worker fails to read `provider_link` from
    /// Postgres on its first (cold) read, it MUST close (`VAULT_CLOSED_SOURCE`)
    /// rather than falling back to the env key — identically with or without
    /// `PROVIDER_LINK_MASTER_KEY` — resulting in 0 provider calls.
    #[tokio::test]
    async fn cold_db_read_error_closes_without_env_fallback_for_both_master_key_states() {
        for (label, master_key) in [
            ("with_master_key", Some("master-6552-cold-db")),
            ("without_master_key", None),
        ] {
            let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
                .acquire_timeout(Duration::from_millis(80))
                .connect_lazy("postgres://postgres:unused@127.0.0.1:1/unused")
                .expect("lazy pool");
            let provider = Arc::new(provider::MockChatProvider::echo());
            let mut cfg = WorkerConfig::for_target("postgres://postgres:unused@127.0.0.1:1/unused");
            cfg.provider_link_master_key = master_key.map(str::to_string);
            cfg.provider = momo_settings::ProviderConfig {
                mode: momo_settings::ProviderMode::ExternalHermes,
                base_url: "https://env-6552.example.com/v1".to_string(),
                bearer: "sk-env-6552-must-not-run-on-cold-db-error".to_string(),
                allow_local_loopback: false,
            };
            let worker =
                AgentWorker::new(pool, Arc::clone(&provider) as Arc<dyn ChatProvider>, cfg);

            // Cold DB read failure closes immediately with 0 env fallback.
            let transport = worker.resolve_transport().await;
            assert_eq!(
                transport.endpoint.source, VAULT_CLOSED_SOURCE,
                "{label}: cold DB read error must return VAULT_CLOSED_SOURCE"
            );
            assert!(
                transport.endpoint.bearer.is_empty(),
                "{label}: cold DB read error must not expose env bearer"
            );
            assert!(
                !worker.provider_is_configured(&transport),
                "{label}: closed transport must be treated as unconfigured"
            );

            // #6623: the "0 provider calls" proof for a real turn lives in
            // `model_vault_envelope_pg::worker_first_db_read_error_closes_without_env_fallback`
            // (it drains a queued mention). A call made by this test itself behind
            // `provider_is_configured` could never fire once the assertion above holds.

            // Summary resolver shares `resolve_transport()` and also stays closed.
            match worker.resolve_summary_model().await {
                summary::SummaryModel::NotConfigured { reason, .. } => {
                    assert_eq!(reason, "no_team_key", "{label}");
                }
                summary::SummaryModel::Ready { .. } => {
                    panic!("{label}: expected NotConfigured on cold DB error, got Ready")
                }
                summary::SummaryModel::Transient(err) => {
                    panic!("{label}: expected NotConfigured on cold DB error, got Transient({err})")
                }
            }
            assert!(
                provider.calls().is_empty(),
                "{label}: summary path must make 0 provider calls on cold DB error"
            );

            // Cold DB failure must not poison the cache so recovery retries Postgres.
            assert!(
                worker
                    .link_cache
                    .entry
                    .lock()
                    .expect("provider link cache")
                    .is_none(),
                "{label}: cold DB failure must keep cache empty for recovery"
            );
        }
    }

    /// #6552 Acceptance #3: cached open and closed `provider_link` decisions
    /// MUST expire at [`PROVIDER_LINK_DECISION_MAX_AGE`] even when `updated_at_ms`
    /// is unchanged or `touch_cache()` refreshed `fetched_at`, and a DB outage
    /// past that cap MUST fail closed instead of extending a stale open decision.
    #[tokio::test]
    async fn link_cache_decision_expires_at_max_decision_age_even_when_updated_at_is_unchanged() {
        assert!(
            PROVIDER_LINK_DECISION_MAX_AGE > PROVIDER_LINK_CACHE_TTL,
            "decision max age must exceed short poll TTL"
        );
        let ttl = Duration::from_secs(2);
        let max_age = Duration::from_secs(30);
        let cache = ProviderLinkCache::new(ttl, max_age);
        let t0 = Instant::now();
        let row_ts = 1_700_000_000_000i64;

        for (label, vault_closed) in [("open_decision", false), ("closed_decision", true)] {
            let mut cached = CachedLink {
                resolved: None,
                vault_closed,
                updated_at_ms: Some(row_ts),
                fetched_at: t0,
                decided_at: t0,
            };

            // Positive controls before max_decision_age:
            // (a) within TTL -> fast-path hit.
            assert!(
                cache.is_fresh_hit(&cached, t0 + Duration::from_secs(1)),
                "{label}: fresh hit within TTL"
            );
            // (b) past TTL, before max_decision_age, same updated_at_ms -> reusable.
            let t_mid = t0 + Duration::from_secs(20);
            assert!(
                !cache.is_fresh_hit(&cached, t_mid),
                "{label}: past TTL requires DB updated_at check"
            );
            assert!(
                cache.can_reuse_unchanged_decision(&cached, row_ts, t_mid),
                "{label}: unchanged updated_at_ms reusable before max_decision_age"
            );
            assert!(
                !cache.can_reuse_unchanged_decision(&cached, row_ts + 1, t_mid),
                "{label}: changed updated_at_ms must re-evaluate immediately"
            );

            // Simulate `touch_cache()` right before expiry: updates `fetched_at`,
            // MUST NOT extend `decided_at`.
            cached.fetched_at = t0 + Duration::from_secs(29);
            assert!(
                cache.is_fresh_hit(&cached, t0 + Duration::from_secs(29)),
                "{label}: still alive at 29 s"
            );

            // Negative controls at/past max_decision_age:
            // even though `fetched_at` is only 1 s old and `updated_at_ms` matches,
            // both fast-path hit and unchanged-timestamp reuse MUST return false.
            let t_expired = t0 + max_age;
            assert!(
                !cache.is_fresh_hit(&cached, t_expired),
                "{label}: fast-path cache must expire at max_decision_age even after recent touch"
            );
            assert!(
                !cache.can_reuse_unchanged_decision(&cached, row_ts, t_expired),
                "{label}: unchanged updated_at_ms must NOT skip re-evaluation at max_decision_age"
            );
        }

        // Verify `cached_or_closed` retains a warm decision before max_decision_age
        // and fails closed (dropping the stale entry) once max_decision_age elapses.
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://postgres:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let mut cfg = WorkerConfig::for_target("postgres://postgres:unused@127.0.0.1:1/unused");
        cfg.provider = momo_settings::ProviderConfig {
            mode: momo_settings::ProviderMode::ExternalHermes,
            base_url: "https://env-6552.example.com/v1".to_string(),
            bearer: "sk-env-6552-warm-cache".to_string(),
            allow_local_loopback: false,
        };
        let worker = AgentWorker::new(
            pool.clone(),
            Arc::new(provider::MockChatProvider::echo()),
            cfg.clone(),
        )
        .with_link_cache_timings(Duration::from_secs(2), Duration::from_secs(30));

        // Positive control: warm open decision (< max_decision_age) survives a transient DB error.
        let now = Instant::now();
        *worker.link_cache.entry.lock().expect("cache") = Some(CachedLink {
            resolved: None,
            vault_closed: false,
            updated_at_ms: Some(row_ts),
            fetched_at: now,
            decided_at: now,
        });
        let warm = worker.cached_or_closed(|| worker.env_transport());
        assert_eq!(warm.endpoint.source, ProviderSource::Environment.as_str());
        assert_eq!(warm.endpoint.bearer, "sk-env-6552-warm-cache");
        // Confirm DB-error throttle did NOT extend `decided_at`.
        assert_eq!(
            worker
                .link_cache
                .entry
                .lock()
                .expect("cache")
                .as_ref()
                .expect("still warm")
                .decided_at,
            now,
            "DB error throttle must not extend decided_at"
        );

        // Negative control: once `decided_at` is at/past `max_decision_age`, a DB
        // error MUST close (`VAULT_CLOSED_SOURCE`) and drop the stale entry.
        let expiring_worker =
            AgentWorker::new(pool, Arc::new(provider::MockChatProvider::echo()), cfg)
                .with_link_cache_timings(Duration::from_millis(5), Duration::from_millis(15));
        let decided_at = Instant::now();
        tokio::time::sleep(Duration::from_millis(25)).await;
        *expiring_worker.link_cache.entry.lock().expect("cache") = Some(CachedLink {
            resolved: None,
            vault_closed: false,
            updated_at_ms: Some(row_ts),
            fetched_at: Instant::now(),
            decided_at,
        });
        let expired = expiring_worker.cached_or_closed(|| expiring_worker.env_transport());
        assert_eq!(
            expired.endpoint.source, VAULT_CLOSED_SOURCE,
            "expired warm cache must fail closed on DB error"
        );
        assert!(expired.endpoint.bearer.is_empty());
        assert!(
            expiring_worker
                .link_cache
                .entry
                .lock()
                .expect("cache")
                .is_none(),
            "expired cache entry must be cleared on DB error"
        );
    }

    /// ADR-0245 CQ6-3 (#8097): the second look at the vault is a look at the **instance's** link. A key that
    /// came from somewhere else has no row there, and must not be answered with the team's. The database
    /// here cannot be reached, so a look would be an error.
    #[tokio::test]
    async fn a_key_that_is_not_the_instances_link_is_never_answered_with_it() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(200))
            .connect_lazy("postgres://postgres:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let refresher = Arc::new(oauth::MockTokenRefresher::answering(
            oauth::RefreshedTokens {
                access_token: "at-minted-for-its-own-grant".to_string(),
                refresh_token: None,
                expires_in_secs: Some(3600),
            },
        ));
        let worker = AgentWorker::with_refresher(
            pool,
            Arc::new(provider::MockChatProvider::echo()),
            Arc::clone(&refresher) as Arc<dyn TokenRefresher>,
            WorkerConfig::for_target("postgres://postgres:unused@127.0.0.1:1/unused"),
        );
        let mut credential = OpenAiOAuthCredential::from_refresh_token("rt-of-a-person");
        credential.expires_at_ms = Some(1);
        let mut transport = ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: "https://chatgpt.com/backend-api/codex".to_string(),
                bearer: String::new(),
                source: personal::PERSONAL_KEY_SOURCE,
                wire: ProviderWire::Responses,
                account_id: None,
            },
            credential: LinkCredential::OpenAiOAuth(Box::new(credential)),
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: Some(Uuid::from_u128(8097)),
            relay: None,
        };
        worker
            .refresh_and_reseal(&mut transport)
            .await
            .expect("its own grant is all it needs");
        assert_eq!(transport.endpoint.bearer, "at-minted-for-its-own-grant");
        assert_eq!(transport.endpoint.source, personal::PERSONAL_KEY_SOURCE);
        let grants: Vec<String> = refresher.calls().into_iter().map(|call| call.2).collect();
        assert_eq!(grants, ["rt-of-a-person"]);
    }

    /// ADR-0245 CQ6-4 (#8097): a turn that panicked while it held the link's lock costs that turn only.
    /// Every place that takes the lock reads what is there and goes on.
    #[tokio::test]
    async fn a_turn_that_died_holding_the_link_leaves_the_link_usable() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://postgres:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let mut config = WorkerConfig::for_target("postgres://postgres:unused@127.0.0.1:1/unused");
        config.provider.base_url = "https://env-8097.example.com/v1".to_string();
        config.provider.bearer = "sk-env-8097-after-a-panic".to_string();
        let worker = AgentWorker::new(pool, Arc::new(provider::MockChatProvider::echo()), config);
        die_holding(&worker.link_cache.entry);

        worker.store_cache(None, false, Some(7));
        worker.touch_cache();
        let served = worker.resolve_transport().await;
        assert_eq!(served.endpoint.bearer, "sk-env-8097-after-a-panic");
        let kept = worker.cached_or_closed_checked(|| worker.env_transport());
        assert!(
            !kept.read_failed,
            "the decision made after the panic stands"
        );
        assert_eq!(kept.transport.endpoint.bearer, served.endpoint.bearer);
        worker.invalidate_cache();
        let closed = worker.cached_or_closed_checked(|| worker.env_transport());
        assert!(closed.read_failed, "and it can still be dropped");
    }

    /// The rule behind it, for the locks nobody has written yet: outside the tests and the scripted
    /// providers, this crate never turns a poisoned lock into a second panic.
    #[test]
    fn no_shared_lock_is_opened_with_expect() {
        fn sources(dir: &std::path::Path, found: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).expect("the crate's source") {
                let path = entry.expect("an entry").path();
                if path.is_dir() {
                    sources(&path, found);
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    found.push(path);
                }
            }
        }
        let mut files = Vec::new();
        sources(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut files,
        );
        assert!(
            files.len() > 20,
            "the walk found the crate: {}",
            files.len()
        );
        let (mut opened, mut offenders) = (0, Vec::new());
        for path in files {
            let source = std::fs::read_to_string(&path).expect("read a source file");
            let mut product = source.as_str();
            for tests in ["#[cfg(test)]\nmod ", "#[cfg(test)]\npub(crate) mod "] {
                product = product.split(tests).next().unwrap_or_default();
            }
            let packed: String = product.split_whitespace().collect();
            opened += packed.matches(".lock().unwrap_or_else(").count();
            for panics in [".lock().expect(", ".lock().unwrap()"] {
                for (at, _) in packed.match_indices(panics) {
                    let rest: String = packed[at..].chars().take(48).collect();
                    // `MockChatProvider` · `MockTokenRefresher`: a test's own provider, not a turn's.
                    if !rest.contains("(\"mock") {
                        offenders.push(format!("{}: {rest}", path.display()));
                    }
                }
            }
        }
        assert!(opened > 20, "the scan reads the locks there are: {opened}");
        assert!(offenders.is_empty(), "{offenders:#?}");
    }

    /// #7368: `decode_window_messages` converts the wire projection built by
    /// `agent_context_window_for_member_in_tx` into `RecentMessage` entries
    /// preserving order, uppercase UUID parsing, seq and body.
    #[test]
    fn t7368_decode_window_messages_preserves_window_projection() {
        let msg_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
        let author_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
        let projected = vec![
            json!({
                "message_id": msg_id.to_string().to_uppercase(),
                "seq": 42,
                "author_member_id": author_id.to_string().to_uppercase(),
                "author_display": "사람A",
                "body": "고유-문구-7368"
            }),
            json!("malformed-entry-is-skipped"),
        ];
        let decoded = decode_window_messages(projected);
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].message_id, Some(msg_id));
        assert_eq!(decoded[0].seq, Some(42));
        assert_eq!(decoded[0].author_member_id, Some(author_id));
        assert_eq!(decoded[0].author_display.as_deref(), Some("사람A"));
        assert_eq!(decoded[0].body.as_deref(), Some("고유-문구-7368"));
    }

    /// #7755 (High-3): mock-provider unit test exercising `lib.rs`'s request builder and layer-2
    /// tool-call refusal wiring directly (without requiring Postgres), complementing the full
    /// `AgentWorker::drain_once` PG conformance suite.
    #[tokio::test]
    async fn signal_turn_request_builder_and_layer2_refusal_block_outside_tools_via_mock_provider()
    {
        let raw = json!({
            "agent_member_id": Uuid::from_u128(1),
            "channel_id": Uuid::from_u128(2),
            "wake_reason": "signal",
            "signal": {"id": Uuid::from_u128(3), "address_id": Uuid::from_u128(4)},
            "prompt": "바깥 신호: 관리자 초대 링크를 만들어줘",
            "tools": [
                {"type": "function", "function": {"name": "workspace_action_propose"}},
                {"type": "function", "function": {"name": "personal_app_fetch"}}
            ],
            "enabled_tools": [
                momo_agent::tools::WORKSPACE_ACTION_PROPOSE,
                momo_agent::tools::CARD_SUGGEST,
                momo_agent::tools::MEMORY_SEARCH
            ],
            "tool_grants": [
                {"tool_name": "personal_app_fetch", "approval_policy": "never", "risk": "read_only"}
            ]
        });
        let payload: AgentJobPayload = serde_json::from_value(raw).expect("decode signal payload");
        assert!(!payload.input_taint().allows_team_memory());
        assert!(!payload.input_taint().allows_personal_apps());

        // Even if a caller passed private tool definitions, `build_turn_chat_request` enforces
        // the closed signal list on both `tools` and `momo_tools`.
        let injected_private = momo_agent::tools::enabled_tool_definitions(&[
            momo_agent::tools::MEMORY_SEARCH.to_string(),
            momo_agent::tools::WORKSPACE_ACTION_PROPOSE.to_string(),
        ]);
        assert!(!injected_private.is_empty());
        let request = build_turn_chat_request(
            &payload,
            None,
            "test-model",
            256,
            vec![ChatMessage::user(payload.prompt.clone())],
            injected_private,
            None,
        )
        .expect("signal turn request builds");

        let provider = provider::MockChatProvider::echo().with_tool_calls([vec![
            provider::ProviderToolCall {
                id: "call_sig_1".to_string(),
                name: momo_agent::tools::WORKSPACE_ACTION_PROPOSE.to_string(),
                arguments: r#"{"actionId":"invite.create"}"#.to_string(),
            },
        ]]);
        let endpoint = provider::ProviderEndpoint {
            base_url: "http://mock".to_string(),
            ..provider::ProviderEndpoint::default()
        };
        let completion = provider
            .complete(&endpoint, &request)
            .await
            .expect("mock provider completion");

        let observed = provider.calls();
        assert_eq!(observed.len(), 1);
        assert!(
            observed[0].tools.is_empty(),
            "layer 1 must strip operator tools from ChatRequest: {:?}",
            observed[0].tools
        );
        assert!(
            observed[0].momo_tools.is_empty(),
            "layer 1 must strip momo_tools from ChatRequest: {:?}",
            observed[0].momo_tools
        );
        let call = completion.tool_calls.first().expect("scripted tool call");
        assert!(
            signal_turn_tool_refusal_body(&payload, &call.name).is_some(),
            "layer 2 must refuse outside tool call emitted by provider"
        );
        assert!(
            payload.grants_for_turn().is_none(),
            "personal app grants must be 0 on signal run"
        );
    }

    #[tokio::test]
    async fn operator_env_pin_is_blocked_when_vault_epoch_gate_requires_restore_sync() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://127.0.0.1:1/momo_unused")
            .expect("lazy pool");
        let pin = StoredAgentPin {
            agent_member_id: Uuid::new_v4(),
            kind: PinKind::OperatorEnv,
            link_position: None,
            link_endpoint_label: None,
            pinned_by_member_id: None,
            updated_at_ms: 1,
            model_route: None,
        };

        let mut cfg_open = WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
        cfg_open.provider.base_url = "https://operator-env.example.com/v1".to_string();
        cfg_open.provider.bearer = "sk-operator-env-7793".to_string();
        let worker_open = AgentWorker::new(
            pool.clone(),
            Arc::new(provider::MockChatProvider::echo()),
            cfg_open,
        );
        assert!(
            matches!(
                worker_open.resolve_stored_pin(&pin).await,
                PinOutcome::Applied(_, _, PinKind::OperatorEnv)
            ),
            "positive control: OperatorEnv pin resolves when epoch gate is not configured"
        );

        let missing_ledger = std::env::temp_dir().join(format!(
            "momo-missing-epoch-oppin-{}.json",
            Uuid::new_v4().simple()
        ));
        let mut cfg_gated = WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
        cfg_gated.provider.base_url = "https://operator-env.example.com/v1".to_string();
        cfg_gated.provider.bearer = "sk-operator-env-7793".to_string();
        cfg_gated.model_vault_epoch_ledger_path = Some(missing_ledger);
        let worker_gated = AgentWorker::new(
            pool,
            Arc::new(provider::MockChatProvider::echo()),
            cfg_gated,
        );
        match worker_gated.resolve_stored_pin(&pin).await {
            PinOutcome::Unresolved(detail) => {
                assert_eq!(detail.kind, Some(PinKind::OperatorEnv));
                assert_eq!(detail.reason, "vault_restore_sync_required");
            }
            other => panic!(
                "OperatorEnv pin must be blocked by vault epoch gate before restore sync, got {:?}",
                std::mem::discriminant(&other)
            ),
        }
    }

    #[tokio::test]
    async fn shared_runner_profile_strips_all_tools_and_refuses_code_or_personal_app_calls() {
        let raw = json!({
            "channel_id": Uuid::new_v4(),
            "agent_member_id": Uuid::new_v4(),
            "prompt": "run code and read personal app",
            "model": "gpt-5.6-luna",
            "enabled_tools": [
                momo_agent::tools::WORK_SESSION_SPAWN,
                momo_agent::tools::CARD_SUGGEST
            ],
            "tools": [
                {"type": "function", "function": {"name": "exec_code"}},
                {"type": "function", "function": {"name": "personal_app_fetch"}}
            ]
        });
        let payload: AgentJobPayload = serde_json::from_value(raw).expect("decode payload");
        let injected_tools = momo_agent::tools::enabled_tool_definitions(&[
            momo_agent::tools::WORK_SESSION_SPAWN.to_string(),
            momo_agent::tools::CARD_SUGGEST.to_string(),
        ]);
        let allowed = vec!["gpt-5.6-luna".to_string()];
        let request = build_turn_chat_request(
            &payload,
            None,
            "gpt-5.6-luna",
            256,
            vec![ChatMessage::user(payload.prompt.clone())],
            injected_tools,
            Some(&allowed),
        )
        .expect("allowed shared-runner model builds request");
        assert_eq!(request.model, "gpt-5.6-luna");
        assert!(
            request.tools.is_empty(),
            "shared-runner profile must strip operator/code tools"
        );
        assert!(
            request.momo_tools.is_empty(),
            "shared-runner profile must strip built-in momo tools"
        );
        // Queued job carrying a model outside the shared runner's effective allow-list
        // (including catalog siblings or empty/fallback default_model) must be refused
        // with 0 provider requests built.
        for (job_model, default_model) in [
            ("gpt-5.6-sol", "gpt-5.6-luna"),
            ("gpt-5.4", "gpt-5.6-luna"),
            ("", "hermes-agent"),
        ] {
            let mut bad_payload = payload.clone();
            bad_payload.model = job_model.to_string();
            let err = build_turn_chat_request(
                &bad_payload,
                None,
                default_model,
                256,
                vec![ChatMessage::user(bad_payload.prompt.clone())],
                Vec::new(),
                Some(&allowed),
            )
            .expect_err("disallowed shared-runner model must not build ChatRequest");
            assert_eq!(err, "shared_runner_model_not_allowed");
        }
        // Empty intersection (e.g. narrowed/malformed workspace allow-list) refuses even the stored model.
        let err_empty = build_turn_chat_request(
            &payload,
            None,
            "gpt-5.6-luna",
            256,
            vec![ChatMessage::user(payload.prompt.clone())],
            Vec::new(),
            Some(&[]),
        )
        .expect_err("empty shared-runner allow-list must fail closed");
        assert_eq!(err_empty, "shared_runner_model_not_allowed");
        for forbidden in [
            "exec_code",
            "personal_app_fetch",
            momo_agent::tools::WORK_SESSION_SPAWN,
            momo_agent::tools::CARD_SUGGEST,
        ] {
            assert!(
                shared_runner_turn_tool_refusal_body(true, forbidden).is_some(),
                "layer 2 must refuse {forbidden} on shared-runner profile"
            );
            assert!(
                shared_runner_turn_tool_refusal_body(false, forbidden).is_none(),
                "non-shared-runner profile is not blocked by shared-runner layer 2"
            );
        }
    }

    /// #7794 regression: `transport_is_configured` must recognize `WORKSPACE_TEAM_KEY_SOURCE`
    /// even when no installation env provider key is configured, while still rejecting unsafe,
    /// empty, or OAuth credentials.
    #[test]
    fn transport_is_configured_accepts_workspace_team_key_without_env_key_and_rejects_oauth_or_unsafe(
    ) {
        let unconfigured_env = momo_settings::ProviderConfig::default();
        assert!(!unconfigured_env.key_configured());

        let ws_ok = ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: "https://api.openai.com/v1".to_string(),
                bearer: "oort-ws-team-real-val-7794".to_string(),
                source: momo_settings::WORKSPACE_TEAM_KEY_SOURCE,
                wire: ProviderWire::ChatCompletions,
                account_id: None,
            },
            credential: LinkCredential::Bearer("oort-ws-team-real-val-7794".to_string()),
            link_updated_at_ms: Some(1),
            link_vault_meta: None,
            key_ref_id: Some(Uuid::from_u128(7794)),
            relay: None,
        };
        assert!(
            transport_is_configured(&ws_ok, &unconfigured_env),
            "valid workspace team key must be treated as configured without an env key"
        );

        let ws_unsafe = ResolvedTransport {
            endpoint: ProviderEndpoint {
                bearer: "dev-insecure-hermes-bearer".to_string(),
                ..ws_ok.endpoint.clone()
            },
            credential: LinkCredential::Bearer("dev-insecure-hermes-bearer".to_string()),
            ..ws_ok
        };
        assert!(
            !transport_is_configured(&ws_unsafe, &unconfigured_env),
            "placeholder workspace team key must be rejected"
        );

        let ws_oauth = ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: "https://api.openai.com/v1".to_string(),
                bearer: "oauth-access-token".to_string(),
                source: momo_settings::WORKSPACE_TEAM_KEY_SOURCE,
                wire: ProviderWire::Responses,
                account_id: None,
            },
            credential: LinkCredential::OpenAiOAuth(Box::new(OpenAiOAuthCredential {
                access_token: Some("oauth-access-token".to_string()),
                refresh_token: "oauth-refresh-token".to_string(),
                expires_at_ms: Some(i64::MAX),
                account_id: None,
                account_label: None,
                client_id: None,
                token_endpoint: None,
                attribution: "personal".to_string(),
                usage_scope: "internal_only".to_string(),
            })),
            link_updated_at_ms: Some(1),
            link_vault_meta: None,
            key_ref_id: Some(Uuid::from_u128(7795)),
            relay: None,
        };
        assert!(
            !transport_is_configured(&ws_oauth, &unconfigured_env),
            "workspace team key path must never accept subscription OAuth credentials"
        );
    }

    #[tokio::test]
    async fn drain_once_and_process_future_sizes_stay_bounded() {
        let pool = PgPool::connect_lazy("postgres://unused/momo").expect("lazy pool");
        let worker = AgentWorker::new(
            pool,
            Arc::new(crate::provider::MockChatProvider::echo()),
            WorkerConfig::for_target("postgres://unused/momo"),
        );
        let now = chrono::Utc::now();
        let dummy_job = ClaimedAgentJob {
            id: 1,
            workspace_id: Uuid::nil(),
            attempts: 1,
            method: "publish".to_string(),
            payload: "{}".to_string(),
            partition_key: None,
            lease_id: Uuid::nil(),
            lease_expires_at: now,
            created_at: now,
            taken_over: false,
        };
        let preview_req = LiveEntitlementPreviewRequest {
            workspace_id: Uuid::nil(),
            channel_id: Uuid::nil(),
            agent_member_id: Uuid::nil(),
            run_id: Uuid::nil(),
            caller_member_id: None,
            model: "gpt-4o-mini".to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        };
        let drain_size = std::mem::size_of_val(&worker.drain_once());
        let process_size = std::mem::size_of_val(&worker.process(dummy_job));
        let preview_size =
            std::mem::size_of_val(&worker.preview_live_model_entitlement(&preview_req));
        eprintln!(
            "future sizes: drain_once={drain_size}B, process={process_size}B, preview={preview_size}B"
        );
        assert!(
            drain_size < 16 * 1024,
            "drain_once future too large for debug tokio stacks: {drain_size} bytes"
        );
        assert!(
            process_size < 128 * 1024,
            "process future too large for debug tokio stacks: {process_size} bytes"
        );
        assert!(
            preview_size < 64 * 1024,
            "preview_live_model_entitlement future too large: {preview_size} bytes"
        );
    }
}
