//! Worker configuration, sourced only from the environment.
//!
//! Keys are the Swift AgentWorker's (`workers/AgentWorker/.../Config.swift`), so
//! one env block drives either implementation:
//!
//! * `WORKER_DATABASE_URL` (preferred, `docs/SELF_HOST.md:393`) → `RELAY_DATABASE_URL`
//!   (what Swift reads first, `Config.swift:97`) → `DATABASE_URL`. The worker
//!   connects as the **BYPASSRLS `momo_worker` role** (`SECURITY.md:67`,
//!   `bootstrap_roles.sql:15-32`): it drains every tenant, which is exactly why
//!   it is a separate credential from the API's `momo_app`.
//! * `AGENT_PROVIDER_MODE` / `HERMES_BASE_URL` / `HERMES_API_KEY` /
//!   `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK` — read through
//!   [`momo_settings::ProviderConfig::from_env`] so the worker and the server's
//!   settings surface resolve the same posture from the same keys.
//! * `PROVIDER_LINK_MASTER_KEY` — worker-only. A missing or rejected key
//!   closes model use, including the environment fallback.
//! * `WORKER_POLL_INTERVAL_MS` (300), `WORKER_CLAIM_BATCH` (8),
//!   `WORKER_MAX_ATTEMPTS` (8), `AGENT_MODEL`, `AGENT_MAX_OUTPUT_TOKENS` (1024),
//!   `AGENT_CONTEXT_MAX_CHARS` (24000), `PROVIDER_REQUEST_TIMEOUT_MS` (120000 —
//!   Swift's `HermesTransport.requestTimeout` floor).
//! * `WORKER_TURN_SEATS` (1) — how many turns this worker runs side by side
//!   (ADR-0245 CQ1). With it goes the pool: `WORKER_DB_MAX_CONNECTIONS` is 4
//!   for one seat and two more for every further one, unless it is set.
//!   Rust-only.
//! * `HERMES_CALLS_MAX` (1) — how many turns of this worker may be with the
//!   operator's own Hermes at once (ADR-0245 CQ6-7). Rust-only.
//! * `AGENT_REPORT_PROTOCOL_ENABLED` (**1**) — the one key here that is
//!   **default-on**, and therefore an opt-*out*: see
//!   [`report_protocol_enabled`]. Rust-only (the Swift worker predates #1454),
//!   so an env block shared with Swift simply ignores it.
//!
//! No `.env` reading and no baked-in credential: a missing DB URL is a boot
//! error, not a silent dev default. The connection string, the bearer, and the
//! master key are never logged (ADR-0004 Rules #2/#5).

use std::time::Duration;

use momo_agent::{context_window_size, dm_listen, A2aLimits};
use momo_outbox::DEFAULT_WORKER_LEASE_SECONDS;
use momo_settings::ProviderConfig;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error(
        "set WORKER_DATABASE_URL (or RELAY_DATABASE_URL / DATABASE_URL) to the \
         momo_worker role connection string"
    )]
    MissingDatabaseUrl,
    #[error("{0} must be a number")]
    NotANumber(&'static str),
    #[error("{0} must be a positive integer")]
    MustBePositive(&'static str),
    #[error("invalid model vault config: {0}")]
    InvalidModelVault(&'static str),
    #[error("invalid memory switch config: {0}")]
    InvalidMemorySwitch(#[from] momo_agent::MemoryOperatorSwitchError),
}

#[derive(Clone)]
pub struct WorkerConfig {
    /// Connection string for the BYPASSRLS worker role. Never logged.
    pub database_url: String,
    /// `WORKER_DB_MAX_CONNECTIONS`; unset, what the seats need ([`connections_for`]).
    pub max_connections: u32,
    /// `WORKER_TURN_SEATS` (default **1**, ADR-0245 CQ1, #8097) — how many turns were asked to run side by side. What
    /// this worker does is [`WorkerConfig::seats`]. Zero or negative values refuse worker boot.
    pub turn_seats: usize,
    /// Fallback poll cadence; NOTIFY provides the sub-second path.
    pub poll_interval: Duration,
    pub claim_batch_size: i64,
    /// How long a claimed job holds its agent's partition before another worker
    /// may take it over (crash recovery — see `momo_outbox::agent_job`).
    pub lease_seconds: i64,
    /// Give up (`status='failed'`) once `attempts` reaches this.
    pub max_attempts: i32,
    /// The env-resolved provider. A usable `provider_link` row beats it per job
    /// (ADR-0004 증보 1 P-1b); this is the fallback, not the answer.
    pub provider: ProviderConfig,
    /// AES-GCM master key for the operator's sealed bearer. Never logged.
    pub provider_link_master_key: Option<String>,
    /// ADR-0228 D4 금1 (#6456): model vault new-envelope write switch (default
    /// OFF), installation id (`MOMO_INSTANCE_ID`), active master key ref, and
    /// wrap generation.
    pub model_vault: momo_settings::ModelVaultConfig,
    /// ADR-0228 D4 금1 ②-1 (#6665): private internal-only HTTP door that seals
    /// model keys on behalf of `momo-server`.
    pub model_vault_seal: ModelVaultSealServerConfig,
    /// ADR-0228 D4 금2 (#7793): `MODEL_VAULT_LEGACY_READ_ENABLED` (default `true`;
    /// `"false"` closes legacy format-1 reads and format-1 downgrade bypasses).
    pub model_vault_legacy_read_enabled: bool,
    /// ADR-0228 D4 금2 (#7793): optional `MODEL_VAULT_EPOCH_LEDGER_PATH` pointing
    /// to the DB-external monotonic change epoch & revocation ledger file.
    pub model_vault_epoch_ledger_path: Option<std::path::PathBuf>,
    pub request_timeout: Duration,
    /// `AGENT_MODEL` — used only when the job payload carries no model.
    pub default_model: String,
    pub max_output_tokens: i32,
    pub max_context_chars: usize,
    /// ADR-0229 D3 (#7023) — `MOMO_CHANNEL_ACCESS_LAYER_ENABLED`, the server's switch, read by the
    /// same rule (only an exact `true`, default off). The conversation a turn hands its model is held
    /// to the agent's stored read tier either way; with the switch on, a seat with no stored tier
    /// starts at ① instead of reading the whole channel.
    pub channel_access_layer_enabled: bool,
    /// How long a pending approval may hold the agent's concurrency slot
    /// (goal SRV-T1, `APPROVAL_TTL_SECONDS`).
    ///
    /// `agent.max_concurrent_runs` defaults to **1**, and
    /// `momo_agent::live_run_count_in_tx` counts `awaiting_approval`, so an
    /// approval nobody answers would otherwise silence the agent permanently.
    /// One hour is short on purpose: re-asking costs a round trip, a held gate
    /// costs every later run.
    pub approval_ttl_seconds: i64,
    /// B7.2 — the A2A ceilings, already [`A2aLimits::clamped`].
    pub a2a: A2aLimits,
    /// `AGENT_GATEWAY_MODE=gateway` — decides the `outbox.method` a delegated
    /// job is written under and whether a realtime wake-up rides beside it.
    /// Read from the **same** env key `momo-server`'s `AgentGatewaySettings`
    /// reads, so a delegated job lands in the same feed as a human-triggered
    /// one; picking the wrong one makes every delegation stall silently.
    pub gateway_enabled: bool,
    /// `AGENT_CONTEXT_MAX_MESSAGES`, clamped by
    /// [`momo_agent::context_window_size`] — the history window a delegated run
    /// is given, resolved from the same key and the same clamp the server uses.
    pub context_max_messages: i64,
    /// `AGENT_CONTEXT_UTC_OFFSET_MINUTES` — the wall clock the agent is told it
    /// is living in (goal B8 L7).
    ///
    /// A workspace asking 오늘 means today where the workspace is, and the
    /// server's own `TZ` is a deployment detail rather than an answer: the QA
    /// stack runs in UTC while its readers are in Seoul. 540 (UTC+09:00) is the
    /// default because every user-facing string in this product is Korean; a
    /// deployment elsewhere sets the key. Clamped to a real offset range so a
    /// fat-fingered value cannot move the agent's calendar by weeks.
    pub utc_offset_minutes: i32,
    /// #2852: the egress policy every outbound provider call (the turn AND the
    /// OAuth token refresh) is judged by: `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK`
    /// and `AGENT_PROVIDER_LOCAL_HOSTS`, plus `HERMES_BASE_URL`'s host **only
    /// when the operator actually set it**. The built-in `localhost` default is
    /// not an operator decision and must not open loopback (review M-1).
    pub egress: momo_settings::EgressPolicy,
    /// `AGENT_REPORT_PROTOCOL_ENABLED` — whether every agent turn is told the
    /// completion-report protocol (#1454, #1466). **Default on.**
    ///
    /// The block is ~6 lines of system context on every turn of every agent, so
    /// an operator running a fleet on a metered provider is entitled to weigh
    /// that cost against a card they may not use. This is the switch; nothing
    /// else about the feature moves. In particular the **reader** stays on: a
    /// model that writes a fence unprompted still has it lifted out of the
    /// visible body ([`crate::completion_report::extract`]), because the
    /// alternative to parsing an unexpected fence is printing raw JSON into a
    /// channel — worse than the card the operator declined.
    pub report_protocol_enabled: bool,
    /// `OORT_SELF_MEDIA_ORIGIN` (#4820 C2a, ADR-0218 증보 G4·G8) — this instance's public origin as the
    /// co-hosted Hermes' image guard accepts it: `https://<lowercase host>[:<port>]` and nothing more
    /// ([`momo_messaging::canonical_origin`]). Set, a turn of an agent pinned to the co-hosted Hermes
    /// whose trigger message carries a picture gets one more `system` line: the requester's photo as a
    /// short-lived, single-use address under this origin. Unset **or not canonical** it is `None` and
    /// no address is ever minted. A separate variable on purpose: `MOMO_PUBLIC_BASE_URL` reaches the api
    /// only (ADR-0205 D1), and the same value goes to the Hermes service as the guard's one allowed origin.
    pub self_media_origin: Option<String>,
    /// `OORT_API_INTERNAL_ORIGIN` (#4934, ADR-0151 증보 3) — where **this worker** reaches the api on the
    /// private network (`http://api.railway.internal:8080`, compose's `http://api:8080`): a lowercase
    /// `http(s)://host[:port]` and nothing after it ([`crate::self_media::internal_origin`]). Set, the team
    /// AI's picture proposal reads a requester's attachment **through the api** (a single-use address the
    /// worker mints and spends itself), which is the only way when the archive is a volume the api alone
    /// mounts. Unset **or not an origin** it is `None` and the worker reads attachments from its own archive
    /// configuration (`MOMO_DRIVE_*`), as before. Never the public origin: that is `self_media_origin`'s,
    /// and it is the one value a model's tool sees an address under.
    pub api_internal_origin: Option<String>,
    /// `OORT_HOSTED_MEDIA_STRICT` (#4820 C2b 2부, ADR-0218 증보 G3.7 (b)·G4) — the operator's attestation
    /// that the co-hosted Hermes behind this worker runs with `HERMES_MEDIA_DELIVERY_STRICT=1`, which is
    /// what keeps a `MEDIA:` mark in a final answer from being turned into the bytes of any file the
    /// model names. This worker cannot see that from here, so the door that harvests a picture from an
    /// answer opens **only** on an exact `1`; unset (or anything else) the door is **shut and a photo turn
    /// is an ordinary turn** (no failure card, no photo lookup, the streaming model call it always was).
    /// Hermes' own enforcement of the flag is `infra/hermes/lockgate.py`, which refuses to start Hermes
    /// with its picture tool unless `HERMES_MEDIA_DELIVERY_STRICT=1`; both must be on for the door to open.
    pub hosted_media_strict: bool,
    /// ADR-0240 D3 (#8158): app icon candidates are made here (`momo_agent::drawing::APP_ICONS_READY`). A test turns it on.
    pub app_icons: bool,
    /// The assembler child the hosted door runs for a motion (`None` = `momo-expression-assembler` next
    /// to this executable, the way every picture path finds it). A hook for tests, like `momo-server`'s.
    pub assembler_program: Option<std::path::PathBuf>,
    /// The program the helper's PDF reader runs as its child (#4970, ADR-0151 증보 4): `None` = **this
    /// very executable** re-run with `--attachment-text-child`, which is what a deployment uses. A hook for
    /// tests (whose own executable is not the worker), like [`assembler_program`](Self::assembler_program).
    pub attachment_text_child: Option<std::path::PathBuf>,
    /// #3162 — the team-memory summary loop (`MEMORY_*` keys).
    pub memory: MemoryConfig,
    /// `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED` (#3431, ADR-0193 D18) — read
    /// from the **same key and by the same rule** as `momo-server`'s
    /// `AgentPortConfig`: only an exact `true` opens it. Off keeps the
    /// `work.session.spawn` tool from starting Claude Code on a shared host.
    pub claude_subscription_agents_enabled: bool,
    /// `TEAM_AI_DAILY_TOKEN_CAP` — the **operator's ceiling** on the prompt + completion tokens
    /// the team AI may spend per UTC day on the team key (ADR-0201 증보 v3 B9-3, #4944). `None`
    /// (unset or empty) = no ceiling: a team that set no limit of its own is never stopped. `Some(n)`
    /// = no workspace value gets past `n`. `Some(0)` = the operator's emergency switch: every
    /// request falls back at once.
    pub team_ai_daily_token_cap: Option<i64>,
    /// `DM_LISTEN_ENABLED` — the operator's switch for asking whether the team AI should answer what nobody called it with
    /// (ADR-0217 증보 3, #8097), read by the one function the api reads it by. Go by [`Self::listens`].
    pub dm_listen: bool,
    /// The Messenger Map as this server has it (ADR-0230 증보 2026-12-30, #8097): `MESSENGER_MAP_ENABLED`, the switches a
    /// guide leans on and `MOMO_VERSION`, by the one function the api reads them by.
    pub messenger_map: momo_workspace_actions::messenger_map_switches::MapSettings,
    /// `DM_LISTEN_DAILY_TOKEN_CAP` — what the questions of one workspace may take in a UTC day. `0` asks nothing.
    pub dm_listen_daily_token_cap: i64,
    /// ADR-0201 D7 hard cut for the team AI's model call (default
    /// [`MODEL_TIMEOUT_SECS`](momo_workspace_actions::team_ai::MODEL_TIMEOUT_SECS)). A field
    /// so a conformance test can prove the cut without waiting that long.
    pub team_ai_model_timeout: Duration,
    /// ADR-0201 증보 v2 H10: the whole tool path's wall clock (default
    /// [`TOOL_PATH_DEADLINE_SECS`](momo_workspace_actions::team_ai::TOOL_PATH_DEADLINE_SECS)).
    pub team_ai_request_deadline: Duration,
    /// `TEAM_AI_DAILY_SEARCH_CAP` — the operator's ceiling on the provider-side web searches the
    /// team AI may make per UTC day (B9-3). Same reading as the token cap, except that `Some(0)`
    /// turns web **search** off, not the helper.
    pub team_ai_daily_search_cap: Option<i64>,
    /// ADR-0201 증보 v3 B5-5 (#4967): the team AI's **task** bounds — steps, wall clock, model and
    /// tool calls over the whole task, tasks running at once. Configuration values, not workspace
    /// settings; the defaults are **[추정]** until measured. `TEAM_AI_TASK_MAX_STEPS`,
    /// `TEAM_AI_TASK_MAX_WALL_SECS`, `TEAM_AI_TASK_MAX_MODEL_CALLS`, `TEAM_AI_TASK_MAX_TOOL_CALLS`,
    /// `TEAM_AI_TASK_MAX_PER_WORKSPACE`, `TEAM_AI_TASK_MAX_PER_REQUESTER` (each at least 1).
    pub team_ai_task: momo_agent::team_ai_task::TaskLimits,
    /// `TEAM_AI_HERMES_DAILY_CAP` (ADR-0201 증보 v4 P7, #5369; 증보 2026-11-12, #5685) — the operator's
    /// per-workspace ceiling on the team AI's delegations to Hermes per UTC day. Unset or blank = **no
    /// ceiling** (the workspace's own cap, default 30, binds), `0` = the delegation is **off**, a positive
    /// number = a ceiling no workspace value gets past, and anything that is not a whole number stops the
    /// worker at boot like the other two do. See [`HermesCeiling`].
    ///
    /// [`HermesCeiling`]: momo_workspace_actions::team_ai_limits::HermesCeiling
    pub team_ai_hermes_daily_cap: momo_workspace_actions::team_ai_limits::HermesCeiling,
    /// What the operator declared about the Hermes behind this worker (ADR-0201 증보 v4 P2 G4, #5369):
    /// `OORT_COHOSTED_AGENT_TOOLS_LOCKED`, the two connection-mode declarations (presence of a non-empty
    /// value) and the two kind declarations. **The worker reads what the api reads** (ADR-0203 K-S2 flipped);
    /// the templates give both services the same three. Nothing here opens by itself: the default is "no
    /// declaration".
    pub hermes: momo_workspace_actions::team_ai_hermes::HermesDeclarations,
    /// `HERMES_CALLS_MAX` (default **1**, ADR-0245 CQ6-7, #8097) — how many turns may be with the operator's own Hermes
    /// at the same time, whoever's workspace they come from. It is one small machine: raise it only once two pictures
    /// drawn at once have been measured (CQ16-7). Zero or negative values refuse worker boot.
    pub hermes_calls_max: usize,
    /// How long the one request to Hermes may take, by kind (ADR-0201 증보 v4 P4 「시간」 [추정]): the search
    /// 60 seconds, the picture 120. Counted **apart** from the helper's own two clocks. The
    /// default is not an environment variable on purpose: the numbers are estimates to be measured and
    /// amended in the ADR, and a deployment that wants other ones is a deployment that has measured.
    pub hermes_deadlines: HermesDeadlines,
    /// `OORT_LIVE_KEY_FAILOVER_ENABLED` (ADR-0135 증보 2026-12-02, 아16 #6469 · 아17 #7443) —
    /// whether live-reply key failover is enabled. **Default off** (`false`); only an exact
    /// `"true"` opens it. While off, the worker's outbound transport path stays identical to
    /// pre-#7443 behaviour with 0 ledger reservations.
    pub live_key_failover_enabled: bool,
    /// `OORT_KEY_RELAY_ENABLED` (ADR-0135 증보 2027-01-02 KR1, #8099) — the team's keys as one list: the next one takes over,
    /// a model that cannot answer now has its company's next one answer, and the lists of models are read by themselves.
    /// **Default off**; only an exact `"true"` opens it, and never beside `live_key_failover_enabled`.
    pub key_relay_enabled: bool,
    /// Team key limit mode (`Free` by default, ADR-0228 D3; `PerMember` blocks human team-credit
    /// sends until a caller-share reservation is confirmed — #7790).
    pub team_limit_mode: momo_settings::TeamLimitMode,
    /// `OORT_MODEL_KEY_ISSUANCE_ENABLED` (ADR-0228 「상한과 끄는 값」 · 발1 #7794) —
    /// whether workspace-scoped team key outbound execution is enabled. **Default off** (`false`);
    /// opens only on exact `"true"`. While off, workspaces with registered workspace team keys
    /// produce 0 transmissions (never falling back to installation keys), while workspaces with
    /// no workspace team keys continue using installation team keys unchanged.
    pub model_key_issuance_enabled: bool,
    /// Non-secret per-key failover metadata keyed by `key_ref_id: Uuid`
    /// (`provider_link.credential_id` or `provider_link_chain.id`).
    ///
    /// Absent entries fail closed (`BillingOrg::Unknown` and `prior_consent_granted = false`)
    /// until workspace team-key metadata persistence lands in 발1/로17 (#7443). Never holds
    /// raw API keys, ciphertexts, or key fingerprints.
    pub live_key_failover_meta: std::collections::HashMap<uuid::Uuid, LiveKeyFailoverMeta>,
    /// `AGENT_TOOL_CALL_ARGS_MAX_CHARS` (default 4,000, #7366) — character cap on serialized
    /// `tool_call` message `props.arguments` stored and broadcast in the channel timeline.
    /// Zero or negative values refuse worker boot.
    pub tool_call_args_max_chars: usize,
    /// `AGENT_TOOL_RESULT_MAX_CHARS` (default 8,000, #7366) — character cap on `tool_result`
    /// message `props.output` and `body` stored and broadcast in the channel timeline.
    /// Zero or negative values refuse worker boot.
    pub tool_result_max_chars: usize,
    /// `AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS` (default 32,000, #7388) — cumulative token cap
    /// across model calls inside one built-in agent's private-tool loop.
    /// Zero or negative values refuse worker boot.
    pub private_tool_loop_max_tokens: usize,
    /// `MOMO_SHARED_RUNNER_ALLOWED_MODELS` (#7791 · ADR-0228 D2 · 로8) — optional
    /// comma-separated model allow-list offered by the shared runner. Empty/unset
    /// defaults to the measured provider catalog, intersected with
    /// `workspace.settings.allowed_agent_models` when configured.
    pub shared_runner_allowed_models: Vec<String>,
}

/// Non-secret per-key policy metadata for live-reply failover (아17 #7443).
///
/// Holds zero raw API keys, ciphertexts, or fingerprints. Defaults fail-closed
/// (`BillingOrg::Unknown`, `prior_consent_granted = false`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveKeyFailoverMeta {
    pub billing_org: momo_settings::BillingOrg,
    pub prior_consent_granted: bool,
    pub allowed_models: momo_settings::ModelAllowance,
    pub usage_flags: momo_settings::KeyUsageFlags,
    pub provider_override: Option<String>,
}

impl Default for LiveKeyFailoverMeta {
    fn default() -> Self {
        Self {
            billing_org: momo_settings::BillingOrg::Unknown,
            prior_consent_granted: false,
            allowed_models: momo_settings::ModelAllowance::AnyModel,
            usage_flags: momo_settings::KeyUsageFlags::default(),
            provider_override: None,
        }
    }
}

impl LiveKeyFailoverMeta {
    /// Confirmed billing organization with prior consent granted for failover.
    pub fn consented(billing_org: impl AsRef<str>) -> Self {
        Self {
            billing_org: momo_settings::BillingOrg::parse(Some(billing_org.as_ref())),
            prior_consent_granted: true,
            ..Self::default()
        }
    }

    /// Confirmed billing organization WITHOUT prior consent for failover (fail-closed).
    pub fn unconsented(billing_org: impl AsRef<str>) -> Self {
        Self {
            billing_org: momo_settings::BillingOrg::parse(Some(billing_org.as_ref())),
            prior_consent_granted: false,
            ..Self::default()
        }
    }
}

/// Private HTTP listener settings for `momo-agent-worker`'s internal model
/// vault seal door (ADR-0228 D4 금1 ②-1, #6665).
#[derive(Clone, PartialEq, Eq)]
pub struct ModelVaultSealServerConfig {
    /// `MODEL_VAULT_SEAL_HOST` (default `127.0.0.1` so local runs never expose
    /// the seal door on non-loopback interfaces; private container networks set
    /// `0.0.0.0` with 0 published ports).
    pub host: String,
    /// `MODEL_VAULT_SEAL_PORT` (default `8091`).
    pub port: u16,
    /// `MODEL_VAULT_INTERNAL_AUTH_KEY` — mutual HMAC secret shared strictly
    /// between `momo-server` and `momo-agent-worker`, distinct from
    /// `PROVIDER_LINK_MASTER_KEY`. Never logged.
    pub internal_auth_key: Option<String>,
}

impl Default for ModelVaultSealServerConfig {
    fn default() -> Self {
        ModelVaultSealServerConfig {
            host: "127.0.0.1".to_string(),
            port: momo_settings::DEFAULT_MODEL_VAULT_SEAL_PORT,
            internal_auth_key: None,
        }
    }
}

impl std::fmt::Debug for ModelVaultSealServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelVaultSealServerConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field(
                "internal_auth_key_configured",
                &self.internal_auth_key.is_some(),
            )
            .finish()
    }
}

/// The deadline of the one request to Hermes, by kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HermesDeadlines {
    pub web_search: Duration,
    pub image: Duration,
}

impl Default for HermesDeadlines {
    fn default() -> Self {
        HermesDeadlines {
            web_search: Duration::from_secs(
                momo_workspace_actions::team_ai_hermes_exec::SEARCH_DEADLINE_SECS,
            ),
            image: Duration::from_secs(
                momo_workspace_actions::team_ai_hermes_exec::IMAGE_DEADLINE_SECS,
            ),
        }
    }
}

impl HermesDeadlines {
    pub fn of(&self, kind: momo_workspace_actions::team_ai_hermes::HermesKind) -> Duration {
        match kind {
            momo_workspace_actions::team_ai_hermes::HermesKind::WebSearch => self.web_search,
            momo_workspace_actions::team_ai_hermes::HermesKind::Image
            | momo_workspace_actions::team_ai_hermes::HermesKind::AppIcon => self.image,
        }
    }
}

impl WorkerConfig {
    /// Is it asked at all whether the team AI should answer what nobody called it with? Not where jobs go to somebody else's
    /// gateway: what the turn after a yes may do is held by this worker and by nobody else.
    pub fn listens(&self) -> bool {
        self.dm_listen && !self.gateway_enabled
    }

    /// The operator ceilings as one value (the shape `momo_workspace_actions::team_ai_limits`
    /// judges with). `daily_delegations` is the third, with its own type (#5685: unset = no ceiling, `0` = off).
    pub fn team_ai_caps(&self) -> momo_workspace_actions::team_ai_limits::OperatorCaps {
        momo_workspace_actions::team_ai_limits::OperatorCaps {
            daily_tokens: self.team_ai_daily_token_cap,
            daily_searches: self.team_ai_daily_search_cap,
            daily_delegations: self.team_ai_hermes_daily_cap,
        }
    }

    /// Has the operator done everything it takes to open the team AI's delegation to Hermes on **this
    /// process** — G4 holds, a kind is declared, the ceiling is not the operator's `0` (an unset ceiling is
    /// no ceiling, #5685)? Without it the door is shut whatever a workspace says, so the worker does not even
    /// read the delegation's inputs from the database (an instance that never opted in pays nothing, and
    /// nothing about it changes).
    pub fn hermes_delegation_opened(&self) -> bool {
        self.hermes.g4().is_ok()
            && (self.hermes.image_tool || self.hermes.search_tool)
            && !self.team_ai_caps().delegation_off()
    }
}

/// The team-memory summary loop's knobs (#3162, ADR-0196 D10, plan §6.1/§6.6). Every default
/// is the plan's number; an operator can only make the loop slower, cheaper or off.
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryConfig {
    /// `MEMORY_SUMMARY_ENABLED` (**on**; `0|false|no|off` turns it off). On means "runs wherever the
    /// team agent can answer" (`summary.rs`, 「Which AI writes the summaries」) — with no team key, or
    /// a 「기본 AI」 row that no longer resolves, it records a visible `mem.summary.unconfigured` audit
    /// row and calls no model.
    pub enabled: bool,
    /// `MEMORY_SUMMARY_POLL_SECONDS` (60) — how often a sweep looks for work.
    pub poll_interval: Duration,
    /// `MEMORY_WINDOW_MIN_MESSAGES` (40) — new top-level messages that trigger a window.
    pub window_min_messages: i64,
    /// `MEMORY_WINDOW_IDLE_MIN_MESSAGES` (5) and `MEMORY_WINDOW_IDLE_SECONDS` (1800) — a smaller
    /// pile that has gone quiet.
    pub window_idle_min_messages: i64,
    pub window_idle_seconds: i64,
    /// `MEMORY_WINDOW_MAX_MESSAGES` (60) and `MEMORY_PROMPT_MAX_CHARS` (16000) bound one call.
    pub window_max_messages: i64,
    pub prompt_max_chars: usize,
    /// Longest slice of one message put in the prompt (chars).
    pub message_max_chars: usize,
    /// `MEMORY_THREAD_MIN_REPLIES` (15) / `MEMORY_THREAD_IDLE_MIN_REPLIES` (3) — a thread's own trigger
    /// (idle uses `window_idle_seconds`).
    pub thread_min_replies: i64,
    pub thread_idle_min_replies: i64,
    /// `MEMORY_SUMMARY_MAX_OUTPUT_TOKENS` (800).
    pub max_output_tokens: i32,
    /// `MEMORY_LEASE_SECONDS` (300) — a channel lease; renewed before every model call.
    pub lease_seconds: f64,
    /// `MEMORY_DAILY_TOKEN_CAP` (300000) — used when the workspace set no `daily_token_cap`.
    pub daily_token_cap: i64,
    /// `MEMORY_BACKFILL_DAYS` (14) — a never-summarised channel starts this far back.
    pub backfill_days: i32,
    /// `MEMORY_ROLLUP_DAYS` (8) / `MEMORY_ROLLUP_WEEKS` (5) / `MEMORY_ROLLUP_HOUR` (4) — how far back a
    /// day/week rollup is looked for, and the local hour after which a finished day is rolled up.
    pub rollup_days: i64,
    pub rollup_weeks: i64,
    pub rollup_hour: i64,
    /// `MEMORY_WINDOWS_PER_CHANNEL` (3) — windows one channel gets per sweep (a backlog drains
    /// over several sweeps instead of monopolising the loop).
    pub windows_per_channel: usize,
    /// `MEMORY_APPLY_RETRIES` (3) — re-reads after 40001/23503 before leaving it to the next sweep.
    pub apply_retries: usize,
    /// `MEMORY_REGEN_MIN_INTERVAL_SECONDS` (900) — a stale digest is regenerated only when it
    /// is at least this old, so repeated edits cannot burn the workspace token cap.
    pub regen_min_interval_seconds: i32,
    /// `MEMORY_REGEN_EVENT_ENABLED` (**on**; `0|false|no|off` turns it off) — #7369 (ADR-0196
    /// D6-5 · D10): wake on message delete/edit `NOTIFY` events to regenerate dependent stale
    /// digests immediately instead of waiting for the next poll sweep. Off restores the
    /// poll-only path exactly.
    pub regen_event_enabled: bool,
    /// Burst-coalescing window for consecutive edit/delete events on the same channel (default
    /// 200 ms). Internal knob (no env key until measured); tests can set it to zero or shorter.
    pub regen_event_debounce: Duration,
    /// Upper bound on how long a burst of edits/deletes on one channel can postpone the event
    /// regeneration pass (default 1 s).
    pub regen_event_max_wait: Duration,
    /// `MEMORY_MAX_CHANNELS` (2000) — channels one sweep looks at.
    pub max_channels: i64,
    /// `MEMORY_EXTRACT_ENABLED` (**on**; `0|false|no|off` turns it off) — #3168: the window call
    /// also returns item candidates (decisions, facts, commitments). Off = digests only, as in M1.
    pub extract_items: bool,
    /// `MEMORY_SERVE_ENABLED` (**on**; `0|false|no|off` turns it off) — put eligible summaries in
    /// an agent turn's context (#3163). Independent of the summary loop: turning the loop off
    /// does not stop already-written summaries from being served (the workspace / channel /
    /// personal switches do that).
    pub serve_enabled: bool,
    /// `MEMORY_SERVE_BUDGET_CHARS` (3000) — the memory block's own budget, apart from the
    /// conversation window's `max_context_chars`. It counts the whole rendered block (frame,
    /// labels, bodies). ADR-0196 D7 sets 3,000 for the summary section; the item and profile
    /// sections (M2) get their own.
    pub serve_budget_chars: usize,
    /// `MEMORY_SERVE_MAX_DIGESTS` (12) — candidates the database returns per turn.
    pub serve_max_digests: i32,
    /// `MEMORY_SERVE_ITEMS_ENABLED` (**on**; `0|false|no|off` turns it off) — #3169: also put the
    /// query-assembled items (decisions, facts, commitments matching the trigger message) in the
    /// turn. Off = summaries only, as in M1. A kill switch for the item section alone.
    pub serve_items: bool,
    /// `MEMORY_SERVE_ITEM_BUDGET_CHARS` (3000) — the item section's own budget (ADR-0196 D7:
    /// summaries 3,000 + items 3,000 = the 6,000-character memory block). Counts the section's
    /// whole rendering (frame, labels, bodies). The receipt's `budget_chars` is the sum of both.
    pub serve_item_budget_chars: usize,
    /// `MEMORY_SERVE_MAX_ITEMS` (8) — item candidates the database returns per turn.
    pub serve_max_items: i32,
    /// `MEMORY_SERVE_TIMEOUT_MS` (3000) — the whole serving step (read + receipt). Past it the
    /// reply goes out without memory; a slow database never delays an answer beyond this.
    pub serve_timeout: Duration,
    /// `MEMORY_CONSOLIDATE_ENABLED` (**on**; `0|false|no|off` turns it off) — #3172: the daily
    /// consolidation job (merge duplicates, close superseded decisions, decay, retention). Off
    /// leaves the data as it is; it does not affect the summary loop or serving.
    pub consolidate_enabled: bool,
    /// `MEMORY_CONSOLIDATE_POLL_SECONDS` (300) — how often the loop looks for a channel that is due.
    pub consolidate_poll_interval: Duration,
    /// `MEMORY_CONSOLIDATE_HOUR` (4) / `MEMORY_CONSOLIDATE_MINUTE` (30) — the workspace-local time of
    /// the daily slot (plan §6.1: 04:30). A channel runs once per slot, after the slot opens.
    pub consolidate_hour: i64,
    pub consolidate_minute: i64,
    /// `MEMORY_CONSOLIDATE_MAX_CHANNELS` (2000) — channels one sweep looks at.
    pub consolidate_max_channels: i64,
    /// `MEMORY_CONSOLIDATE_MAX_CALLS` (30) — model calls one channel may spend per run.
    pub consolidate_max_calls: usize,
    /// `MEMORY_CONSOLIDATE_TOKEN_SHARE_PERCENT` (80) — consolidation stops once the workspace's day usage
    /// reaches this share of the daily cap, so it can never starve the summaries (which stop only at 100 %).
    pub consolidate_token_share_percent: i64,
    /// `MEMORY_CONSOLIDATE_MERGE_SIMILARITY` (0.55) / `MEMORY_CONSOLIDATE_CLOSE_SIMILARITY` (0.5) — trigram
    /// similarity that makes a pair a merge / decision-closing candidate.
    pub consolidate_merge_similarity: f32,
    pub consolidate_close_similarity: f32,
    /// `MEMORY_CONSOLIDATE_MAX_OUTPUT_TOKENS` (40) — a verdict is one word.
    pub consolidate_max_output_tokens: i32,
    /// `MEMORY_CONSOLIDATE_LEASE_SECONDS` (900) — the consolidation lease of a channel; renewed after every model call.
    pub consolidate_lease_seconds: f64,
    /// `MEMORY_CONSOLIDATE_RETRY_SECONDS` (1800) — when a run stopped at the token cap, try again after this.
    pub consolidate_retry_seconds: i32,
    /// `MEMORY_RETIRED_RETENTION_DAYS` (90) / `MEMORY_WINDOW_RETENTION_DAYS` (90) — retention (plan §6.3, §6.5).
    pub retired_retention_days: i32,
    pub window_retention_days: i32,
    /// `MEMORY_TOPICS_ENABLED` (**on**) — #3172 B: assign items to topics, split, summarise (needs the consolidation loop).
    pub topics_enabled: bool,
    /// `MEMORY_TOPIC_CAP` (125) — live items per topic node before it is split (plan §6.2).
    pub topic_cap: i32,
    /// `MEMORY_TOPIC_SPLIT_SAMPLE` (160) — items the model classifies when it splits one.
    pub topic_split_sample: i32,
    /// `MEMORY_TOPIC_MAX_ROOTS` (60) — root topics per channel (more labels are refused).
    pub topic_max_roots: i32,
    /// `MEMORY_TOPIC_BATCH` (20) — items per assignment call.
    pub topic_batch: i32,
    /// `MEMORY_TOPIC_SUMMARIES_PER_RUN` (5) / `MEMORY_TOPIC_SUMMARY_MIN_ITEMS` (3) — summaries rewritten per channel per run, and the fewest
    /// live items a topic needs to have one.
    pub topic_summaries_per_run: i32,
    pub topic_summary_min_items: i32,
    /// `MEMORY_TOPIC_MAX_OUTPUT_TOKENS` (400) — output allowance of an assignment / split / summary call.
    pub topic_max_output_tokens: i32,
    /// `MEMORY_EMBED_ENABLED` (**on**; `0|false|no|off` turns it off) — #3173: embed items locally
    /// (multilingual-e5-small, int8) and fuse vector similarity into item serving. On means "when
    /// the model directory loads": with no model the worker logs once and serves keyword-only, so
    /// on-by-default costs a self-hoster without the model nothing. Off = M2 behaviour exactly.
    pub embed_enabled: bool,
    /// `MEMORY_EMBED_MODEL_DIR` (`/opt/momo/models/e5-small-int8`, where the image puts it) — the
    /// directory holding `model_qint8.onnx` and the tokenizer files.
    pub embed_model_dir: String,
    /// `MEMORY_EMBED_THREADS` (2) — ONNX Runtime intra-op threads; small so embedding never
    /// starves the reply path.
    pub embed_threads: usize,
    /// `MEMORY_EMBED_QUERY_TIMEOUT_MS` (250) — the query embedding's own budget inside
    /// `serve_timeout`. Past it (or on any error) the reply is served keyword-only.
    pub embed_query_timeout: Duration,
    /// `MEMORY_EMBED_MIN_SIMILARITY` (0.80) — cosine floor for a vector neighbour to be a
    /// candidate at all. e5 similarities are compressed (unrelated text still scores ~0.7), so
    /// this, not the top-N cut, is what keeps unrelated items out.
    pub embed_min_similarity: f32,
    /// `MEMORY_EMBED_MARGIN` — a vector neighbour must also be within this cosine distance of the
    /// nearest one the requester may see. The absolute floor cannot separate "about this" from
    /// "same field" (e5 scores both 0.79-0.9); the margin keeps the tail of merely-similar items
    /// out of the reply.
    pub embed_margin: f32,
    /// `MEMORY_EMBED_POLL_SECONDS` (30) — the embedding sweep's tick (it also wakes when this
    /// process stores a new item).
    pub embed_poll_interval: Duration,
    /// `MEMORY_EMBED_BATCH` (16) — items embedded per model call (smaller = lower peak memory
    /// and a shorter wait for a serving query queued behind it).
    pub embed_batch: usize,
    /// `MEMORY_EMBED_MAX_PER_SWEEP` (200) — items one workspace gets embedded per sweep: the
    /// backfill's rate limit (a 5,000-item history drains over ~13 minutes at the default poll).
    pub embed_max_per_sweep: usize,
    /// `MEMORY_EMBED_MAX_WORKSPACES` (1000) — workspaces per page; a sweep pages through all of them.
    pub embed_max_workspaces: i64,
    /// `MEMORY_EMBED_MIN_MEMORY_MB` (1536) — when the container's cgroup memory limit is known and
    /// smaller than this, embedding turns itself off with one warning (the loaded model measured
    /// ~0.9 GiB resident on arm64; an OOM-killed worker would also stop answering). 0 disables the check.
    pub embed_min_memory_mb: u64,
    /// ADR-0196 증보 2026-12-02 · ADR-0229 D3 (#7377) — operator switches for memory read tools
    /// (`MEMORY_READ_TOOLS_ENABLED`) and off-server team memory delivery
    /// (`MEMORY_OFF_SERVER_DELIVERY_ENABLED`), both **off (`false`)** at first, and the switch that
    /// closes the workspace default for agent team memory (`MOMO_AGENT_MEMORY_DEFAULT`, on at first,
    /// #8222). Read through
    /// the single shared reader [`momo_agent::MemoryOperatorSwitches::from_env`].
    pub operator_switches: momo_agent::MemoryOperatorSwitches,
    /// The topic index follows the topic screen switch (ADR-0196).
    pub topic_read_enabled: bool,
}

impl Default for MemoryConfig {
    fn default() -> MemoryConfig {
        MemoryConfig {
            enabled: true,
            poll_interval: Duration::from_secs(60),
            window_min_messages: 40,
            window_idle_min_messages: 5,
            window_idle_seconds: 30 * 60,
            window_max_messages: 60,
            prompt_max_chars: 16_000,
            message_max_chars: 1_000,
            thread_min_replies: 15,
            thread_idle_min_replies: 3,
            max_output_tokens: 800,
            lease_seconds: 300.0,
            daily_token_cap: 300_000,
            backfill_days: 14,
            rollup_days: 8,
            rollup_weeks: 5,
            rollup_hour: 4,
            windows_per_channel: 3,
            apply_retries: 3,
            regen_min_interval_seconds: 900,
            regen_event_enabled: true,
            regen_event_debounce: Duration::from_millis(200),
            regen_event_max_wait: Duration::from_secs(1),
            max_channels: 2_000,
            extract_items: true,
            serve_enabled: true,
            serve_budget_chars: 3_000,
            serve_max_digests: 12,
            serve_items: true,
            serve_item_budget_chars: 3_000,
            serve_max_items: 8,
            serve_timeout: Duration::from_millis(3_000),
            consolidate_enabled: true,
            consolidate_poll_interval: Duration::from_secs(300),
            consolidate_hour: 4,
            consolidate_minute: 30,
            consolidate_max_channels: 2_000,
            consolidate_max_calls: 30,
            consolidate_token_share_percent: 80,
            consolidate_merge_similarity: 0.55,
            consolidate_close_similarity: 0.6,
            consolidate_max_output_tokens: 40,
            consolidate_lease_seconds: 900.0,
            consolidate_retry_seconds: 1_800,
            retired_retention_days: 90,
            window_retention_days: 90,
            topics_enabled: true,
            topic_cap: 125,
            topic_split_sample: 160,
            topic_max_roots: 60,
            topic_batch: 20,
            topic_summaries_per_run: 5,
            topic_summary_min_items: 3,
            topic_max_output_tokens: 400,
            embed_enabled: true,
            embed_model_dir: "/opt/momo/models/e5-small-int8".to_string(),
            embed_threads: 2,
            embed_query_timeout: Duration::from_millis(250),
            embed_min_similarity: 0.80,
            embed_margin: 0.04,
            embed_poll_interval: Duration::from_secs(30),
            embed_batch: 16,
            embed_max_per_sweep: 200,
            embed_max_workspaces: 1_000,
            embed_min_memory_mb: 1_536,
            operator_switches: momo_agent::MemoryOperatorSwitches::default(),
            topic_read_enabled: false,
        }
    }
}

impl MemoryConfig {
    pub fn from_env() -> Result<MemoryConfig, ConfigError> {
        let d = MemoryConfig::default();
        Ok(MemoryConfig {
            enabled: report_protocol_enabled(env("MEMORY_SUMMARY_ENABLED").as_deref()),
            poll_interval: Duration::from_secs(
                env_number("MEMORY_SUMMARY_POLL_SECONDS", d.poll_interval.as_secs())?.max(1),
            ),
            window_min_messages: env_number("MEMORY_WINDOW_MIN_MESSAGES", d.window_min_messages)?
                .max(1),
            window_idle_min_messages: env_number(
                "MEMORY_WINDOW_IDLE_MIN_MESSAGES",
                d.window_idle_min_messages,
            )?
            .max(1),
            window_idle_seconds: env_number("MEMORY_WINDOW_IDLE_SECONDS", d.window_idle_seconds)?
                .max(1),
            window_max_messages: env_number("MEMORY_WINDOW_MAX_MESSAGES", d.window_max_messages)?
                .clamp(2, 200),
            prompt_max_chars: env_number("MEMORY_PROMPT_MAX_CHARS", d.prompt_max_chars)?.max(500),
            message_max_chars: d.message_max_chars,
            thread_min_replies: env_number("MEMORY_THREAD_MIN_REPLIES", d.thread_min_replies)?
                .max(1),
            thread_idle_min_replies: env_number(
                "MEMORY_THREAD_IDLE_MIN_REPLIES",
                d.thread_idle_min_replies,
            )?
            .max(1),
            max_output_tokens: env_number("MEMORY_SUMMARY_MAX_OUTPUT_TOKENS", d.max_output_tokens)?
                .max(1),
            lease_seconds: env_number("MEMORY_LEASE_SECONDS", d.lease_seconds)?.max(5.0),
            daily_token_cap: env_number("MEMORY_DAILY_TOKEN_CAP", d.daily_token_cap)?.max(0),
            backfill_days: env_number("MEMORY_BACKFILL_DAYS", d.backfill_days)?.max(1),
            rollup_days: env_number("MEMORY_ROLLUP_DAYS", d.rollup_days)?.clamp(1, 60),
            rollup_weeks: env_number("MEMORY_ROLLUP_WEEKS", d.rollup_weeks)?.clamp(1, 26),
            rollup_hour: env_number("MEMORY_ROLLUP_HOUR", d.rollup_hour)?.clamp(0, 23),
            windows_per_channel: env_number("MEMORY_WINDOWS_PER_CHANNEL", d.windows_per_channel)?
                .max(1),
            apply_retries: env_number("MEMORY_APPLY_RETRIES", d.apply_retries)?,
            regen_min_interval_seconds: env_number(
                "MEMORY_REGEN_MIN_INTERVAL_SECONDS",
                d.regen_min_interval_seconds,
            )?,
            regen_event_enabled: report_protocol_enabled(
                env("MEMORY_REGEN_EVENT_ENABLED").as_deref(),
            ),
            regen_event_debounce: d.regen_event_debounce,
            regen_event_max_wait: d.regen_event_max_wait,
            max_channels: env_number("MEMORY_MAX_CHANNELS", d.max_channels)?.max(1),
            extract_items: report_protocol_enabled(env("MEMORY_EXTRACT_ENABLED").as_deref()),
            serve_enabled: report_protocol_enabled(env("MEMORY_SERVE_ENABLED").as_deref()),
            serve_budget_chars: env_number("MEMORY_SERVE_BUDGET_CHARS", d.serve_budget_chars)?
                .clamp(200, 20_000),
            serve_max_digests: env_number("MEMORY_SERVE_MAX_DIGESTS", d.serve_max_digests)?
                .clamp(1, 50),
            serve_items: report_protocol_enabled(env("MEMORY_SERVE_ITEMS_ENABLED").as_deref()),
            serve_item_budget_chars: env_number(
                "MEMORY_SERVE_ITEM_BUDGET_CHARS",
                d.serve_item_budget_chars,
            )?
            .clamp(200, 20_000),
            serve_max_items: env_number("MEMORY_SERVE_MAX_ITEMS", d.serve_max_items)?.clamp(1, 20),
            serve_timeout: Duration::from_millis(
                env_number(
                    "MEMORY_SERVE_TIMEOUT_MS",
                    d.serve_timeout.as_millis() as u64,
                )?
                .clamp(200, 30_000),
            ),
            consolidate_enabled: report_protocol_enabled(
                env("MEMORY_CONSOLIDATE_ENABLED").as_deref(),
            ),
            consolidate_poll_interval: Duration::from_secs(
                env_number(
                    "MEMORY_CONSOLIDATE_POLL_SECONDS",
                    d.consolidate_poll_interval.as_secs(),
                )?
                .max(1),
            ),
            consolidate_hour: env_number("MEMORY_CONSOLIDATE_HOUR", d.consolidate_hour)?
                .clamp(0, 23),
            consolidate_minute: env_number("MEMORY_CONSOLIDATE_MINUTE", d.consolidate_minute)?
                .clamp(0, 59),
            consolidate_max_channels: env_number(
                "MEMORY_CONSOLIDATE_MAX_CHANNELS",
                d.consolidate_max_channels,
            )?
            .max(1),
            consolidate_max_calls: env_number(
                "MEMORY_CONSOLIDATE_MAX_CALLS",
                d.consolidate_max_calls,
            )?
            .clamp(1, 500),
            consolidate_token_share_percent: env_number(
                "MEMORY_CONSOLIDATE_TOKEN_SHARE_PERCENT",
                d.consolidate_token_share_percent,
            )?
            .clamp(1, 100),
            consolidate_merge_similarity: env_number(
                "MEMORY_CONSOLIDATE_MERGE_SIMILARITY",
                d.consolidate_merge_similarity,
            )?
            .clamp(0.1, 1.0),
            consolidate_close_similarity: env_number(
                "MEMORY_CONSOLIDATE_CLOSE_SIMILARITY",
                d.consolidate_close_similarity,
            )?
            .clamp(0.05, 1.0),
            consolidate_lease_seconds: env_number(
                "MEMORY_CONSOLIDATE_LEASE_SECONDS",
                d.consolidate_lease_seconds,
            )?
            .clamp(30.0, 3600.0),
            consolidate_max_output_tokens: env_number(
                "MEMORY_CONSOLIDATE_MAX_OUTPUT_TOKENS",
                d.consolidate_max_output_tokens,
            )?
            .clamp(8, 400),
            consolidate_retry_seconds: env_number(
                "MEMORY_CONSOLIDATE_RETRY_SECONDS",
                d.consolidate_retry_seconds,
            )?
            .clamp(60, 86_400),
            retired_retention_days: env_number(
                "MEMORY_RETIRED_RETENTION_DAYS",
                d.retired_retention_days,
            )?
            .clamp(1, 3650),
            window_retention_days: env_number(
                "MEMORY_WINDOW_RETENTION_DAYS",
                d.window_retention_days,
            )?
            .clamp(1, 3650),
            topics_enabled: report_protocol_enabled(env("MEMORY_TOPICS_ENABLED").as_deref()),
            topic_cap: env_number("MEMORY_TOPIC_CAP", d.topic_cap)?.clamp(4, 1000),
            topic_split_sample: env_number("MEMORY_TOPIC_SPLIT_SAMPLE", d.topic_split_sample)?
                .clamp(10, 400),
            topic_max_roots: env_number("MEMORY_TOPIC_MAX_ROOTS", d.topic_max_roots)?.clamp(1, 500),
            topic_batch: env_number("MEMORY_TOPIC_BATCH", d.topic_batch)?.clamp(1, 50),
            topic_summaries_per_run: env_number(
                "MEMORY_TOPIC_SUMMARIES_PER_RUN",
                d.topic_summaries_per_run,
            )?
            .clamp(0, 20),
            topic_summary_min_items: env_number(
                "MEMORY_TOPIC_SUMMARY_MIN_ITEMS",
                d.topic_summary_min_items,
            )?
            .clamp(1, 40),
            topic_max_output_tokens: env_number(
                "MEMORY_TOPIC_MAX_OUTPUT_TOKENS",
                d.topic_max_output_tokens,
            )?
            .clamp(50, 2000),
            embed_enabled: report_protocol_enabled(env("MEMORY_EMBED_ENABLED").as_deref()),
            embed_model_dir: env("MEMORY_EMBED_MODEL_DIR")
                .filter(|v| !v.trim().is_empty())
                .unwrap_or(d.embed_model_dir),
            embed_threads: env_number("MEMORY_EMBED_THREADS", d.embed_threads)?.clamp(1, 16),
            embed_query_timeout: Duration::from_millis(
                env_number(
                    "MEMORY_EMBED_QUERY_TIMEOUT_MS",
                    d.embed_query_timeout.as_millis() as u64,
                )?
                .clamp(20, 2_000),
            ),
            embed_min_similarity: {
                let v: f32 = env_number("MEMORY_EMBED_MIN_SIMILARITY", d.embed_min_similarity)?;
                if v.is_finite() {
                    v.clamp(0.0, 1.0)
                } else {
                    d.embed_min_similarity
                }
            },
            embed_margin: {
                let v: f32 = env_number("MEMORY_EMBED_MARGIN", d.embed_margin)?;
                if v.is_finite() {
                    v.clamp(0.0, 1.0)
                } else {
                    d.embed_margin
                }
            },
            embed_poll_interval: Duration::from_secs(
                env_number("MEMORY_EMBED_POLL_SECONDS", d.embed_poll_interval.as_secs())?.max(1),
            ),
            embed_batch: env_number("MEMORY_EMBED_BATCH", d.embed_batch)?.clamp(1, 64),
            embed_max_per_sweep: env_number("MEMORY_EMBED_MAX_PER_SWEEP", d.embed_max_per_sweep)?
                .clamp(1, 5_000),
            embed_max_workspaces: env_number(
                "MEMORY_EMBED_MAX_WORKSPACES",
                d.embed_max_workspaces,
            )?
            .clamp(1, 100_000),
            embed_min_memory_mb: env_number("MEMORY_EMBED_MIN_MEMORY_MB", d.embed_min_memory_mb)?,
            // ADR-0196 증보 2026-12-02 · ADR-0229 D3 (#7377): read through the same single
            // shared function as `momo-server`. Invalid values refuse worker boot.
            operator_switches: momo_agent::MemoryOperatorSwitches::from_env()?,
            topic_read_enabled: env("MEMORY_TOPIC_READ_ENABLED")
                .is_some_and(|v| v.trim() == "true"),
        })
    }
}

/// Real UTC offsets run from -12:00 to +14:00.
fn clamp_utc_offset(minutes: i32) -> i32 {
    minutes.clamp(-12 * 60, 14 * 60)
}

/// `AGENT_REPORT_PROTOCOL_ENABLED` — the #1454 protocol block's opt-out.
///
/// Parsed the opposite way round from [`gateway_enabled`], and for the same
/// reason that one falls back to `worker`: **an unrecognised value must keep the
/// shipped behaviour.** Here the shipped behaviour is on, so only an explicitly
/// negative word turns it off. An operator who meant `0` and typed `o` would
/// otherwise get a fleet that quietly stopped writing completion reports, and
/// the symptom — cards simply never appear — reads as a model that ignored the
/// protocol rather than as a config typo.
///
/// The negative vocabulary is the mirror of the positive one
/// [`momo_settings::ProviderConfig::from_env`] already accepts for
/// `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK`, so one env block reads the same in
/// both directions.
/// Off unless the value is exactly `true` (after trimming) — the rule
/// `momo-server` applies to the same key.
fn claude_subscription_agents_switch_on(value: Option<&str>) -> bool {
    value.is_some_and(|value| value.trim() == "true")
}

/// The operator's strict-media attestation (#4820 C2b 2부): **only an exact `1`**. Not `true`, not `yes`,
/// not `01`, not a `1` with a space around it — a door that opens a path for the model to name a file
/// does not open on a guess about what the operator meant.
fn hosted_media_strict_attested(raw: Option<&str>) -> bool {
    raw == Some("1")
}

fn report_protocol_enabled(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|value| value.trim().to_ascii_lowercase())
            .as_deref(),
        Some("0") | Some("false") | Some("no") | Some("off")
    )
}

/// The server's channel access layer switch (#6646, ADR-0229 D3), read by the worker too (#7023).
pub const CHANNEL_ACCESS_LAYER_ENV: &str = "MOMO_CHANNEL_ACCESS_LAYER_ENABLED";

/// Character cap for `tool_call` channel message `props.arguments` (#7366).
pub const AGENT_TOOL_CALL_ARGS_MAX_CHARS_ENV: &str = "AGENT_TOOL_CALL_ARGS_MAX_CHARS";

/// Character cap for `tool_result` channel message `props.output` and `body` (#7366).
pub const AGENT_TOOL_RESULT_MAX_CHARS_ENV: &str = "AGENT_TOOL_RESULT_MAX_CHARS";

/// Cumulative token cap across model calls inside one built-in agent's private-tool loop (#7388).
pub const AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS_ENV: &str = "AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS";

/// The server's rule for [`CHANNEL_ACCESS_LAYER_ENV`] (`parse_channel_access_layer_enabled`): only an
/// exact `true` after trimming turns it on, so the worker and the server cannot read one value two
/// ways.
pub fn channel_access_layer_enabled(raw: Option<&str>) -> bool {
    matches!(raw.map(str::trim), Some("true"))
}

fn env(key: &str) -> Option<String> {
    match std::env::var(key) {
        Ok(value) if !value.trim().is_empty() => Some(value),
        _ => None,
    }
}

/// The raw value of an operator variable whose **absence opens something** — the three ceilings and the
/// Hermes declarations (#5685 review H1 and its 마무리). Unlike [`env`], a value that is present but not UTF-8
/// stays a **value** (its bytes decoded lossily, with a warning): a ceiling's number parser refuses it (the
/// worker does not boot), a connection-mode declaration counts as present (G4 shut), and the tool lock and
/// the kind declarations are not `1`/`true`/`yes`/`on` (not declared). It is never read as "unset". Blank is
/// still unset: each reader reads it so.
fn env_raw(key: &str) -> Option<String> {
    let raw = std::env::var_os(key)?;
    if raw.to_str().is_none() {
        tracing::warn!(
            variable = key,
            "operator variable is not UTF-8; it is read as an unreadable value, never as unset"
        );
    }
    Some(raw.to_string_lossy().into_owned())
}

/// One operator ceiling (`TEAM_AI_DAILY_*_CAP`): unset or empty = none, `0` = off, a positive
/// number = the ceiling. The same rule the api reads it by (`parse_operator_cap`).
fn operator_cap(key: &'static str) -> Result<Option<i64>, ConfigError> {
    momo_workspace_actions::team_ai_limits::parse_operator_cap(key, env_raw(key).as_deref())
        .map_err(|invalid| ConfigError::NotANumber(invalid.0))
}

/// `TEAM_AI_HERMES_DAILY_CAP` (ADR-0201 증보 v4 P7; 증보 2026-11-12, #5685): unset or blank = no ceiling,
/// `0` = off, a positive number = the ceiling. A value that is not a whole number (or not UTF-8) is an
/// error here (the worker does not boot), like `TEAM_AI_DAILY_*_CAP`.
fn operator_hermes_cap(
) -> Result<momo_workspace_actions::team_ai_limits::HermesCeiling, ConfigError> {
    operator_hermes_cap_from(
        env_raw(momo_workspace_actions::team_ai_limits::HERMES_CAP_ENV).as_deref(),
    )
}

/// [`operator_hermes_cap`] over a given raw value (the environment-free half its test reads).
fn operator_hermes_cap_from(
    raw: Option<&str>,
) -> Result<momo_workspace_actions::team_ai_limits::HermesCeiling, ConfigError> {
    momo_workspace_actions::team_ai_limits::parse_hermes_cap(raw)
        .map_err(|invalid| ConfigError::NotANumber(invalid.0))
}

/// The task bounds from the environment (ADR-0201 증보 v3 B5-5): every key optional, each value at
/// least 1 — a `0` would end every task before its first step, which is the switch's job
/// (`long_research` off), not a limit's.
fn team_ai_task_limits_from_env() -> Result<momo_agent::team_ai_task::TaskLimits, ConfigError> {
    let defaults = momo_agent::team_ai_task::TaskLimits::default();
    Ok(momo_agent::team_ai_task::TaskLimits {
        max_steps: env_number("TEAM_AI_TASK_MAX_STEPS", defaults.max_steps)?.max(1),
        max_wall_secs: env_number("TEAM_AI_TASK_MAX_WALL_SECS", defaults.max_wall_secs)?.max(1),
        max_model_calls: env_number("TEAM_AI_TASK_MAX_MODEL_CALLS", defaults.max_model_calls)?
            .max(1),
        max_tool_calls: env_number("TEAM_AI_TASK_MAX_TOOL_CALLS", defaults.max_tool_calls)?.max(1),
        max_per_workspace: env_number(
            "TEAM_AI_TASK_MAX_PER_WORKSPACE",
            defaults.max_per_workspace,
        )?
        .max(1),
        max_per_requester: env_number(
            "TEAM_AI_TASK_MAX_PER_REQUESTER",
            defaults.max_per_requester,
        )?
        .max(1),
    })
}

fn env_number<T: std::str::FromStr>(key: &'static str, fallback: T) -> Result<T, ConfigError> {
    match env(key) {
        Some(raw) => raw
            .trim()
            .parse::<T>()
            .map_err(|_| ConfigError::NotANumber(key)),
        None => Ok(fallback),
    }
}

fn env_positive_usize(key: &'static str, fallback: usize) -> Result<usize, ConfigError> {
    parse_positive_usize(key, env_raw(key).as_deref(), fallback)
}

fn parse_positive_usize(
    key: &'static str,
    raw: Option<&str>,
    fallback: usize,
) -> Result<usize, ConfigError> {
    let Some(raw) = raw else {
        return Ok(fallback);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(fallback);
    }
    let parsed: i128 = trimmed.parse().map_err(|_| ConfigError::NotANumber(key))?;
    if parsed <= 0 {
        return Err(ConfigError::MustBePositive(key));
    }
    usize::try_from(parsed).map_err(|_| ConfigError::NotANumber(key))
}

/// Build the worker's egress policy. `hermes_base_url_set` is whether the
/// operator wrote `HERMES_BASE_URL` — the only case its host is trusted.
pub fn egress_policy(
    provider: &ProviderConfig,
    hermes_base_url_set: bool,
    from_env: impl Fn(bool) -> momo_settings::EgressPolicy,
) -> momo_settings::EgressPolicy {
    let policy = from_env(provider.allow_local_loopback);
    if hermes_base_url_set {
        policy.with_operator_base_url(&provider.base_url)
    } else {
        policy
    }
}

fn model_vault_from_env() -> Result<momo_settings::ModelVaultConfig, ConfigError> {
    model_vault_from_lookup_os(|name| std::env::var_os(name))
}

fn model_vault_from_lookup_os(
    lookup: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Result<momo_settings::ModelVaultConfig, ConfigError> {
    momo_settings::ModelVaultConfig::from_lookup_os(lookup)
        .map_err(|err| ConfigError::InvalidModelVault(err.static_message()))
}

impl std::fmt::Debug for WorkerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerConfig")
            .field(
                "provider_link_key_configured",
                &self.provider_link_master_key.is_some(),
            )
            .finish_non_exhaustive()
    }
}

// Never forward an API-only secret to the worker just to compare it. The
// installer checks cross-service reuse. Here check every root present at boot.
const OTHER_KEYS: &[&str] = &[
    "MODEL_VAULT_INTERNAL_AUTH_KEY",
    "GITHUB_APP_MASTER_KEY",
    "HERMES_API_KEY",
    "HERMES_LOGIN_RELAY_KEY",
    "JWT_HMAC",
    "MOMO_JWT_SECRET",
    "WEBHOOK_INGRESS_MASTER_KEY",
    "OUTBOUND_WEBHOOK_MASTER_KEY",
    "OORT_STATUS_TOKEN",
    "MOMO_HOSTED_QUICK_ADD_PREVIEW_SECRET",
    "CENT_API_KEY",
    "CENT_TOKEN_HMAC",
    "CENT_PROXY_SECRET",
    "AGENT_GATEWAY_SECRET",
    "MOMO_LIVEKIT_API_SECRET",
    "MOMO_TURN_STATIC_AUTH_SECRET",
    "WORKER_POSTGRES_PASSWORD",
];

fn model_master(lookup: impl Fn(&str) -> Option<String>) -> Result<String, &'static str> {
    let key = lookup("PROVIDER_LINK_MASTER_KEY").ok_or("missing")?;
    if key.trim().is_empty() {
        return Err("empty");
    }
    if key.len() < 32 {
        return Err("short");
    }
    if momo_settings::is_unsafe_secret(&key) || key.contains("${") || key.starts_with('<') {
        return Err("placeholder");
    }
    if OTHER_KEYS
        .iter()
        .any(|name| lookup(name).as_deref() == Some(key.as_str()))
        || ["WORKER_DATABASE_URL", "RELAY_DATABASE_URL", "DATABASE_URL"]
            .iter()
            .any(|name| {
                lookup(name)
                    .and_then(|dsn| reqwest::Url::parse(&dsn).ok())
                    .is_some_and(|url| url.password() == Some(key.as_str()))
            })
    {
        return Err("reused");
    }
    Ok(key)
}

fn model_vault_seal_from_env(
    provider_link_master_key: Option<&str>,
) -> Result<ModelVaultSealServerConfig, ConfigError> {
    model_vault_seal_from_lookup_os(|name| std::env::var_os(name), provider_link_master_key)
}

fn model_vault_seal_from_lookup_os(
    lookup: impl Fn(&str) -> Option<std::ffi::OsString>,
    provider_link_master_key: Option<&str>,
) -> Result<ModelVaultSealServerConfig, ConfigError> {
    let host = momo_settings::parse_seal_host_os(lookup(momo_settings::MODEL_VAULT_SEAL_HOST_ENV))
        .map_err(|err| ConfigError::InvalidModelVault(err.static_message()))?;
    let port = momo_settings::parse_seal_port_os(lookup(momo_settings::MODEL_VAULT_SEAL_PORT_ENV))
        .map_err(|err| ConfigError::InvalidModelVault(err.static_message()))?;
    let internal_auth_key = momo_settings::parse_internal_auth_key_os(lookup(
        momo_settings::MODEL_VAULT_INTERNAL_AUTH_KEY_ENV,
    ))
    .map_err(|err| ConfigError::InvalidModelVault(err.static_message()))?;
    if let Some(auth_key) = internal_auth_key.as_deref() {
        if let Err(msg) = momo_settings::check_internal_auth_key_separation(
            auth_key,
            provider_link_master_key,
            &[],
        ) {
            return Err(ConfigError::InvalidModelVault(msg));
        }
    }
    Ok(ModelVaultSealServerConfig {
        host,
        port,
        internal_auth_key,
    })
}

/// How many turns run at once when `asked` for so many. Live key failover keeps a key reserved while a turn is on it
/// and stops a second one there, so with it there is one (ADR-0245 CQ1-5).
fn seats(asked: usize, live_key_failover: bool) -> usize {
    if live_key_failover {
        1
    } else {
        asked.max(1)
    }
}

/// The database connections so many turns need (ADR-0245 CQ6-6): what one turn and the loops beside it have always had,
/// and for every further turn one that writes while its answer streams through another.
pub fn connections_for(seats: usize) -> u32 {
    u32::try_from(seats.saturating_sub(1))
        .unwrap_or(u32::MAX)
        .saturating_mul(2)
        .saturating_add(4)
}

impl WorkerConfig {
    /// How many turns this worker runs side by side. With one it is the worker it always was.
    pub fn seats(&self) -> usize {
        seats(self.turn_seats, self.live_key_failover_enabled)
    }

    pub fn from_env() -> Result<WorkerConfig, ConfigError> {
        let database_url = env("WORKER_DATABASE_URL")
            .or_else(|| env("RELAY_DATABASE_URL"))
            .or_else(|| env("DATABASE_URL"))
            .ok_or(ConfigError::MissingDatabaseUrl)?;
        let poll_ms: u64 = env_number("WORKER_POLL_INTERVAL_MS", 300u64)?;
        let timeout_ms: u64 = env_number("PROVIDER_REQUEST_TIMEOUT_MS", 120_000u64)?;
        let mut provider = ProviderConfig::from_env(env);
        let provider_link_master_key = match model_master(|name| std::env::var(name).ok()) {
            Ok(master) => Some(master),
            Err(reason) => {
                // Close both the env fallback and operator_env pins. A valid
                // but mismatched master on an unmigrated row retains ADR-0228 D4.
                provider.bearer.clear();
                tracing::warn!(
                    reason,
                    "PROVIDER_LINK_MASTER_KEY rejected, model calls disabled"
                );
                None
            }
        };
        let egress = egress_policy(
            &provider,
            env("HERMES_BASE_URL").is_some(),
            momo_settings::EgressPolicy::from_env,
        );
        let model_vault = model_vault_from_env()?;
        let model_vault_seal = model_vault_seal_from_env(provider_link_master_key.as_deref())?;
        let model_vault_legacy_read_enabled = momo_settings::parse_legacy_read_enabled(
            env(momo_settings::MODEL_VAULT_LEGACY_READ_ENV).as_deref(),
        );
        let model_vault_epoch_ledger_path = momo_settings::parse_epoch_ledger_path(
            env(momo_settings::MODEL_VAULT_EPOCH_LEDGER_PATH_ENV).as_deref(),
        );
        let turn_seats = env_positive_usize("WORKER_TURN_SEATS", 1)?;
        let live_key_failover_enabled = momo_settings::live_key_failover_switch_on(
            env(momo_settings::LIVE_KEY_FAILOVER_ENV).as_deref(),
        );

        let key_relay = env(momo_settings::key_relay::KEY_RELAY_ENV);
        let key_relay_enabled = momo_settings::key_relay::key_relay_switch_on(
            key_relay.as_deref(),
            live_key_failover_enabled,
        );
        if live_key_failover_enabled
            && momo_settings::key_relay::key_relay_switch_on(key_relay.as_deref(), false)
        {
            tracing::warn!(
                "{} is ignored while {} is on",
                momo_settings::key_relay::KEY_RELAY_ENV,
                momo_settings::LIVE_KEY_FAILOVER_ENV
            );
        }

        Ok(WorkerConfig {
            database_url,
            max_connections: env_number(
                "WORKER_DB_MAX_CONNECTIONS",
                connections_for(seats(turn_seats, live_key_failover_enabled)),
            )?,
            turn_seats,
            poll_interval: Duration::from_millis(poll_ms.max(1)),
            claim_batch_size: env_number("WORKER_CLAIM_BATCH", 8i64)?.max(1),
            lease_seconds: env_number("WORKER_LEASE_SECONDS", DEFAULT_WORKER_LEASE_SECONDS)?.max(1),
            max_attempts: env_number("WORKER_MAX_ATTEMPTS", 8i32)?,
            provider,
            egress,
            // An all-whitespace key is no key: treating it as one would make the
            // decrypt fail in a way that reads as "wrong key" instead of "unset".
            provider_link_master_key,
            model_vault,
            model_vault_seal,
            model_vault_legacy_read_enabled,
            model_vault_epoch_ledger_path,
            request_timeout: Duration::from_millis(timeout_ms.max(1)),
            default_model: env("AGENT_MODEL").unwrap_or_else(|| "hermes-agent".to_string()),
            max_output_tokens: env_number("AGENT_MAX_OUTPUT_TOKENS", 1024i32)?.max(1),
            max_context_chars: env_number("AGENT_CONTEXT_MAX_CHARS", 24_000usize)?.max(1),
            channel_access_layer_enabled: channel_access_layer_enabled(
                env(CHANNEL_ACCESS_LAYER_ENV).as_deref(),
            ),
            approval_ttl_seconds: env_number(
                "APPROVAL_TTL_SECONDS",
                momo_agent::approval::DEFAULT_TTL_SECONDS,
            )?
            .max(1),
            a2a: a2a_limits_from_env()?,
            gateway_enabled: gateway_enabled(env("AGENT_GATEWAY_MODE").as_deref()),
            context_max_messages: context_window_size(env("AGENT_CONTEXT_MAX_MESSAGES").as_deref()),
            utc_offset_minutes: clamp_utc_offset(env_number(
                "AGENT_CONTEXT_UTC_OFFSET_MINUTES",
                540i32,
            )?),
            report_protocol_enabled: report_protocol_enabled(
                env("AGENT_REPORT_PROTOCOL_ENABLED").as_deref(),
            ),
            self_media_origin: env("OORT_SELF_MEDIA_ORIGIN")
                .and_then(|raw| momo_messaging::canonical_origin(&raw).map(str::to_string)),
            api_internal_origin: env("OORT_API_INTERNAL_ORIGIN")
                .and_then(|raw| crate::self_media::internal_origin(&raw).map(str::to_string)),
            hosted_media_strict: hosted_media_strict_attested(
                env(momo_workspace_actions::hosted_expression::STRICT_ENV).as_deref(),
            ),
            app_icons: momo_agent::drawing::APP_ICONS_READY,
            assembler_program: None,
            attachment_text_child: None,
            memory: MemoryConfig::from_env()?,
            claude_subscription_agents_enabled: claude_subscription_agents_switch_on(
                env("MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED").as_deref(),
            ),
            team_ai_daily_token_cap: operator_cap("TEAM_AI_DAILY_TOKEN_CAP")?,
            dm_listen: dm_listen::switched_on(env(dm_listen::SWITCH_ENV).as_deref()),
            messenger_map: momo_workspace_actions::messenger_map_switches::MapSettings::from_env()?,
            dm_listen_daily_token_cap: env_number(
                dm_listen::DAILY_TOKEN_CAP_ENV,
                dm_listen::DAILY_TOKEN_CAP_DEFAULT,
            )?,
            team_ai_model_timeout: Duration::from_secs(
                momo_workspace_actions::team_ai::MODEL_TIMEOUT_SECS,
            ),
            team_ai_request_deadline: Duration::from_secs(
                momo_workspace_actions::team_ai::TOOL_PATH_DEADLINE_SECS,
            ),
            team_ai_daily_search_cap: operator_cap("TEAM_AI_DAILY_SEARCH_CAP")?,
            team_ai_task: team_ai_task_limits_from_env()?,
            team_ai_hermes_daily_cap: operator_hermes_cap()?,
            // `from_lookup` reads a blank value as unset itself; `env_raw` keeps a value that is not UTF-8 as a
            // value, so a connection-mode declaration that cannot be read still shuts G4 (#5685 마무리).
            hermes: momo_workspace_actions::team_ai_hermes::HermesDeclarations::from_lookup(
                env_raw,
            ),
            hermes_calls_max: env_positive_usize("HERMES_CALLS_MAX", 1)?,
            hermes_deadlines: HermesDeadlines::default(),
            live_key_failover_enabled,
            key_relay_enabled,
            team_limit_mode: momo_settings::TeamLimitMode::Free,
            model_key_issuance_enabled: momo_settings::model_key_issuance_switch_on(
                env(momo_settings::MODEL_KEY_ISSUANCE_ENV).as_deref(),
            ),
            live_key_failover_meta: std::collections::HashMap::new(),
            tool_call_args_max_chars: env_positive_usize(
                AGENT_TOOL_CALL_ARGS_MAX_CHARS_ENV,
                momo_agent::DEFAULT_TOOL_CALL_ARGS_MAX_CHARS,
            )?,
            tool_result_max_chars: env_positive_usize(
                AGENT_TOOL_RESULT_MAX_CHARS_ENV,
                momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS,
            )?,
            private_tool_loop_max_tokens: env_positive_usize(
                AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS_ENV,
                momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS,
            )?,
            shared_runner_allowed_models: momo_agent::parse_shared_runner_allowed_models(
                env(momo_agent::SHARED_RUNNER_ALLOWED_MODELS_ENV).as_deref(),
            ),
        })
    }

    /// Config for tests/embedding: everything explicit, nothing from env.
    pub fn for_target(database_url: impl Into<String>) -> WorkerConfig {
        WorkerConfig {
            database_url: database_url.into(),
            max_connections: connections_for(1),
            turn_seats: 1,
            poll_interval: Duration::from_millis(300),
            claim_batch_size: 8,
            lease_seconds: DEFAULT_WORKER_LEASE_SECONDS,
            max_attempts: 8,
            provider: ProviderConfig::default(),
            provider_link_master_key: None,
            model_vault: momo_settings::ModelVaultConfig::default(),
            model_vault_seal: ModelVaultSealServerConfig::default(),
            model_vault_legacy_read_enabled: true,
            model_vault_epoch_ledger_path: None,
            request_timeout: Duration::from_millis(120_000),
            default_model: "hermes-agent".to_string(),
            max_output_tokens: 1024,
            max_context_chars: 24_000,
            channel_access_layer_enabled: false,
            approval_ttl_seconds: momo_agent::approval::DEFAULT_TTL_SECONDS,
            a2a: A2aLimits::default().clamped(),
            gateway_enabled: false,
            context_max_messages: momo_agent::mention::CONTEXT_WINDOW_DEFAULT,
            utc_offset_minutes: 540,
            egress: momo_settings::EgressPolicy::default(),
            report_protocol_enabled: true,
            self_media_origin: None,
            api_internal_origin: None,
            hosted_media_strict: false,
            app_icons: momo_agent::drawing::APP_ICONS_READY,
            assembler_program: None,
            attachment_text_child: None,
            memory: MemoryConfig::default(),
            claude_subscription_agents_enabled: false,
            team_ai_daily_token_cap: None,
            dm_listen: false,
            messenger_map: Default::default(),
            dm_listen_daily_token_cap: dm_listen::DAILY_TOKEN_CAP_DEFAULT,
            team_ai_model_timeout: Duration::from_secs(
                momo_workspace_actions::team_ai::MODEL_TIMEOUT_SECS,
            ),
            team_ai_request_deadline: Duration::from_secs(
                momo_workspace_actions::team_ai::TOOL_PATH_DEADLINE_SECS,
            ),
            team_ai_daily_search_cap: None,
            team_ai_task: momo_agent::team_ai_task::TaskLimits::default(),
            team_ai_hermes_daily_cap:
                momo_workspace_actions::team_ai_limits::HermesCeiling::NoCeiling,
            hermes: momo_workspace_actions::team_ai_hermes::HermesDeclarations::default(),
            hermes_calls_max: 1,
            hermes_deadlines: HermesDeadlines::default(),
            live_key_failover_enabled: false,
            key_relay_enabled: false,
            team_limit_mode: momo_settings::TeamLimitMode::Free,
            model_key_issuance_enabled: false,
            live_key_failover_meta: std::collections::HashMap::new(),
            tool_call_args_max_chars: momo_agent::DEFAULT_TOOL_CALL_ARGS_MAX_CHARS,
            tool_result_max_chars: momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS,
            private_tool_loop_max_tokens: momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS,
            shared_runner_allowed_models: Vec::new(),
        }
    }

    /// Override the model allow-list offered by the shared runner
    /// (`MOMO_SHARED_RUNNER_ALLOWED_MODELS`, #7791) for tests.
    pub fn with_shared_runner_allowed_models(mut self, models: Vec<String>) -> WorkerConfig {
        self.shared_runner_allowed_models = models;
        self
    }

    /// The same config with the operator's declarations about Hermes (ADR-0201 증보 v4 G4), for tests that
    /// must not call `std::env::set_var` — what `OORT_COHOSTED_AGENT_*` is in the environment.
    pub fn with_hermes_declarations(
        mut self,
        hermes: momo_workspace_actions::team_ai_hermes::HermesDeclarations,
    ) -> WorkerConfig {
        self.hermes = hermes;
        self
    }

    /// Attach model vault settings (ADR-0228 D4, #6456) for tests without touching env.
    pub fn with_model_vault(
        mut self,
        model_vault: momo_settings::ModelVaultConfig,
    ) -> WorkerConfig {
        self.model_vault = model_vault;
        self
    }

    /// Attach internal model vault seal door settings (ADR-0228 D4 금1 ②-1, #6665).
    pub fn with_model_vault_seal(
        mut self,
        model_vault_seal: ModelVaultSealServerConfig,
    ) -> WorkerConfig {
        self.model_vault_seal = model_vault_seal;
        self
    }

    /// Close or open legacy format-1 envelope reads (ADR-0228 D4 금2, #7793).
    pub fn with_model_vault_legacy_read_enabled(mut self, enabled: bool) -> WorkerConfig {
        self.model_vault_legacy_read_enabled = enabled;
        self
    }

    /// Attach the DB-external change epoch & revocation ledger path (ADR-0228 D4 금2, #7793).
    pub fn with_model_vault_epoch_ledger_path(mut self, path: std::path::PathBuf) -> WorkerConfig {
        self.model_vault_epoch_ledger_path = Some(path);
        self
    }

    /// The same config with the deadline of the request to Hermes (tests use a few seconds, not a minute).
    pub fn with_hermes_deadlines(mut self, web_search: Duration, image: Duration) -> WorkerConfig {
        self.hermes_deadlines = HermesDeadlines { web_search, image };
        self
    }

    /// The same config with the operator's delegation ceiling (`TEAM_AI_HERMES_DAILY_CAP`): `NoCeiling` is
    /// unset, `Off` is the operator's `0` — the closed door (#5685).
    pub fn with_hermes_daily_cap(
        mut self,
        cap: momo_workspace_actions::team_ai_limits::HermesCeiling,
    ) -> WorkerConfig {
        self.team_ai_hermes_daily_cap = cap;
        self
    }

    /// The same config with the self-media origin set (#4820 C2a) — a value that is not a canonical
    /// origin leaves it off, exactly as the environment does.
    pub fn with_self_media_origin(mut self, origin: &str) -> WorkerConfig {
        self.self_media_origin = momo_messaging::canonical_origin(origin).map(str::to_string);
        self
    }

    /// The same config with the api's private address set (#4934) — a value that is not an origin
    /// ([`crate::self_media::internal_origin`]) leaves it off, exactly as the environment does.
    pub fn with_api_internal_origin(mut self, origin: &str) -> WorkerConfig {
        self.api_internal_origin = crate::self_media::internal_origin(origin).map(str::to_string);
        self
    }

    /// Can a picture Hermes drew be taken safely and posted from this process? What every picture kind needs besides the
    /// operator's declaration of the tool: strict media delivery and a private address to write to.
    pub fn picture_road_open(&self) -> bool {
        self.hosted_media_strict
            && crate::agent_picture::PictureWriter::new(self.api_internal_origin.as_deref())
                .is_some()
    }

    /// The same config with app icon candidates on or off (ADR-0240 D3), for tests.
    pub fn with_app_icons(mut self, on: bool) -> WorkerConfig {
        self.app_icons = on;
        self
    }

    /// The same config with the operator's strict-media attestation (#4820 C2b 2부) — what an exact
    /// `OORT_HOSTED_MEDIA_STRICT=1` is in the environment.
    pub fn with_hosted_media_strict(mut self, strict: bool) -> WorkerConfig {
        self.hosted_media_strict = strict;
        self
    }

    /// The same config with the PDF text child to run (#4970), for tests whose own executable is not
    /// the worker (they pass `env!("CARGO_BIN_EXE_momo-agent-worker")`).
    pub fn with_attachment_text_child(
        mut self,
        program: impl Into<std::path::PathBuf>,
    ) -> WorkerConfig {
        self.attachment_text_child = Some(program.into());
        self
    }

    /// The same config with the assembler child to run (#4820 C2b 2부), for tests that provoke a
    /// refusal or an outage of the assembler.
    pub fn with_assembler_program(
        mut self,
        program: impl Into<std::path::PathBuf>,
    ) -> WorkerConfig {
        self.assembler_program = Some(program.into());
        self
    }

    /// The same config with an operator env key (`HERMES_API_KEY`) set — for
    /// tests and embeddings whose turns are meant to reach a model. Since
    /// #2897 a turn with no team key calls no model at all, and
    /// [`WorkerConfig::for_target`] deliberately configures none.
    pub fn with_env_bearer(mut self, bearer: impl Into<String>) -> WorkerConfig {
        self.provider.bearer = bearer.into();
        self
    }

    /// Override the `tool_call` / `tool_result` channel message character caps (#7366) in tests
    /// without touching process environment variables.
    pub fn with_tool_message_caps(
        mut self,
        args_max_chars: usize,
        result_max_chars: usize,
    ) -> WorkerConfig {
        self.tool_call_args_max_chars = args_max_chars;
        self.tool_result_max_chars = result_max_chars;
        self
    }

    /// The protocol block this configuration puts in front of a turn — `None`
    /// when the operator opted out.
    ///
    /// A method rather than an `if` at the call site because `None` is not
    /// merely "the off case": it is the **pre-#1454 value**, the one
    /// [`crate::context::assemble`] has always treated as absence, and the only
    /// one whose output is byte-identical to the context this worker assembled
    /// before the card existed. Spelling the off path as a value keeps that
    /// property from depending on whoever next edits the call site.
    pub fn report_protocol_block(&self) -> Option<&'static str> {
        self.report_protocol_enabled
            .then_some(crate::completion_report::REPORT_PROTOCOL_BLOCK)
    }
}

/// The B7.2 ceilings, from the environment.
///
/// `A2A_MAX_DEPTH` is the ticket's key; `MAX_DEPTH` / `MAX_CONSECUTIVE_AUTO` /
/// `MAX_STEPS` / `G1_STALE_RUNNING_SECONDS` are the **Swift AgentWorker's**
/// (`Config.swift:137-141`), read as the fallback so one env block still drives
/// either implementation — the stated goal of this module.
///
/// Everything is [`A2aLimits::clamped`] before it leaves: an operator's typo
/// must become a policy refusal, never a `CHECK` violation inside a turn
/// transaction. See [`momo_agent::a2a::SCHEMA_DEPTH_CEILING`].
fn a2a_limits_from_env() -> Result<A2aLimits, ConfigError> {
    let default = A2aLimits::default();
    let max_depth = match env("A2A_MAX_DEPTH") {
        Some(raw) => raw
            .trim()
            .parse::<i32>()
            .map_err(|_| ConfigError::NotANumber("A2A_MAX_DEPTH"))?,
        None => env_number("MAX_DEPTH", default.max_depth)?,
    };
    Ok(A2aLimits {
        max_depth,
        max_consecutive_auto: env_number("MAX_CONSECUTIVE_AUTO", default.max_consecutive_auto)?,
        max_steps: env_number("MAX_STEPS", default.max_steps)?,
        g1_stale_running_seconds: env_number(
            "G1_STALE_RUNNING_SECONDS",
            default.g1_stale_running_seconds,
        )?,
        max_chain_tokens: env_number("A2A_MAX_CHAIN_TOKENS", default.max_chain_tokens)?,
        max_chain_cost_micro_usd: env_number(
            "A2A_MAX_CHAIN_COST_MICRO_USD",
            default.max_chain_cost_micro_usd,
        )?,
    }
    .clamped())
}

/// `AGENT_GATEWAY_MODE` — momo-server's `AgentGatewayMode::parse` (Swift
/// `:150-155`), including the rule that matters: **anything unrecognised falls
/// back to `worker`**, so a typo cannot silently route every delegated job into
/// a feed no consumer is claiming.
fn gateway_enabled(raw: Option<&str>) -> bool {
    matches!(
        raw.map(|value| value.trim().to_ascii_lowercase())
            .as_deref(),
        Some("gateway")
    )
}

/// The tracing filter directive: `RUST_LOG` wins, else the prod compose's
/// `LOG_LEVEL`, else `info`. Same rule as `momo-relay`/`momo-notifier`, kept
/// per-binary because each process owns its own environment contract.
pub fn log_filter() -> String {
    choose_log_filter(env("RUST_LOG").as_deref(), env("LOG_LEVEL").as_deref())
}

fn choose_log_filter(rust_log: Option<&str>, log_level: Option<&str>) -> String {
    rust_log
        .or(log_level)
        .map(|value| value.trim().to_string())
        .unwrap_or_else(|| "info".to_string())
}

#[cfg(test)]
mod tests {

    /// #7023: the worker reads the access layer switch exactly as the server does — off unless the
    /// value is `true` after trimming.
    #[test]
    fn the_channel_access_layer_switch_reads_like_the_servers() {
        assert!(!channel_access_layer_enabled(None));
        assert!(channel_access_layer_enabled(Some("true")));
        assert!(channel_access_layer_enabled(Some(" true ")));
        for off in ["", "1", "TRUE", "yes", "on", "false"] {
            assert!(!channel_access_layer_enabled(Some(off)), "{off:?}");
        }
    }

    /// #4820 C2b 2부: the strict-media attestation is an exact `1` and nothing else.
    #[test]
    fn the_strict_media_attestation_is_an_exact_one() {
        assert!(hosted_media_strict_attested(Some("1")));
        for wrong in [
            None,
            Some(""),
            Some(" 1"),
            Some("1 "),
            Some("01"),
            Some("11"),
            Some("0"),
            Some("true"),
            Some("TRUE"),
            Some("yes"),
            Some("on"),
        ] {
            assert!(!hosted_media_strict_attested(wrong), "{wrong:?}");
        }
    }

    /// The name the operator types. Pinned as a literal on purpose: the Railway template, the compose
    /// file and the docs all write it, so renaming the worker's constant must break a test here and
    /// not every deployment.
    const STRICT_VAR: &str = "OORT_HOSTED_MEDIA_STRICT";
    /// Set only by the parent below; without it [`strict_wiring_probe_child`] returns at once.
    const PROBE_MARKER: &str = "OORT_TEST_STRICT_WIRING_PROBE";
    /// The one line the probe prints, followed by `true` or `false`.
    const PROBE_LINE: &str = "OORT_STRICT_WIRING_PROBE hosted_media_strict=";
    /// #5685 review M3: the probe's line about the three operator ceilings — `hermes=<HermesCeiling> tokens=…
    /// searches=…` as the real `from_env()` read them, or `refused <ConfigError>` when it refused to boot.
    const CAPS_PROBE_LINE: &str = "OORT_CAPS_WIRING_PROBE ";
    /// #5685 마무리: the probe's line about the Hermes declarations — `g4=<Result> image=<bool> search=<bool>`.
    const DECL_PROBE_LINE: &str = "OORT_DECL_WIRING_PROBE ";
    /// ADR-0245 (#8097): the probe's line about the seats — `seats=<n> connections=<n> hermes=<n>`.
    const SEATS_PROBE_LINE: &str = "OORT_SEATS_WIRING_PROBE ";

    /// The child half of [`the_strict_media_value_opens_the_door_switch_only_as_an_exact_one`]: it
    /// prints what the REAL `WorkerConfig::from_env()` made of the environment it was started with.
    /// A plain `cargo test` finds no marker and passes without doing anything — the parent is the
    /// assertion, and it fails unless this printed its line.
    #[test]
    fn strict_wiring_probe_child() {
        if std::env::var_os(PROBE_MARKER).is_none() {
            return; // the parent test drives this one
        }
        // Capture real startup warnings in the isolated process as well as Debug.
        tracing_subscriber::fmt()
            .without_time()
            .with_ansi(false)
            .with_writer(std::io::stderr)
            .init();
        // `--nocapture` appends a test's output to the harness's `test … ... ` line: start a new one.
        match WorkerConfig::from_env() {
            Ok(config) => {
                println!(
                    "\nmodel_master={} provider={} {config:?}",
                    config.provider_link_master_key.is_some(),
                    config.provider.key_configured()
                );
                println!("\n{PROBE_LINE}{}", config.hosted_media_strict);
                println!(
                    "\n{CAPS_PROBE_LINE}hermes={:?} tokens={:?} searches={:?}",
                    config.team_ai_hermes_daily_cap,
                    config.team_ai_daily_token_cap,
                    config.team_ai_daily_search_cap
                );
                println!(
                    "\n{DECL_PROBE_LINE}g4={:?} image={} search={}",
                    config.hermes.g4(),
                    config.hermes.image_tool,
                    config.hermes.search_tool
                );
                println!(
                    "\n{SEATS_PROBE_LINE}seats={} connections={} hermes={}",
                    config.seats(),
                    config.max_connections,
                    config.hermes_calls_max
                );
            }
            // no strict-media line: the strict test reads a refusal as "no answer" and fails, as before
            Err(error) => println!("\n{CAPS_PROBE_LINE}refused {error:?}"),
        }
    }

    /// What the real `from_env()` makes of `OORT_HOSTED_MEDIA_STRICT=<value>` (`None`: not in the
    /// environment at all), asked of a child process — this test binary re-executed — so that the
    /// environment is the child's alone and no test here ever calls `set_var`, which would race every
    /// other test of the binary.
    fn the_door_switch_from_env_in_a_child(value: Option<&str>) -> bool {
        let vars: Vec<(&str, &std::ffi::OsStr)> = value
            .map(|value| (STRICT_VAR, std::ffi::OsStr::new(value)))
            .into_iter()
            .collect();
        let (stdout, stderr) = probe_in_a_child(&vars);
        let answers: Vec<&str> = stdout
            .lines()
            .filter_map(|line| line.split_once(PROBE_LINE).map(|(_, answer)| answer.trim()))
            .collect();
        match answers.as_slice() {
            ["true"] => true,
            ["false"] => false,
            other => panic!(
                "the probe must print exactly one `true`/`false` answer, got {other:?}:\n{stdout}\n{stderr}"
            ),
        }
    }

    /// What the real `from_env()` makes of the operator ceilings when `vars` (raw, possibly not UTF-8) are the
    /// only operator variables in a child's environment: the probe's one ceilings line, without its marker.
    fn the_caps_from_env_in_a_child(vars: &[(&str, &std::ffi::OsStr)]) -> String {
        the_probe_line(vars, CAPS_PROBE_LINE)
    }

    /// The probe's one line that starts with `marker`, without the marker.
    fn the_probe_line(vars: &[(&str, &std::ffi::OsStr)], marker: &str) -> String {
        let (stdout, stderr) = probe_in_a_child(vars);
        let answers: Vec<&str> = stdout
            .lines()
            .filter_map(|line| line.split_once(marker).map(|(_, answer)| answer.trim()))
            .collect();
        match answers.as_slice() {
            [answer] => answer.to_string(),
            other => panic!(
                "the probe must print exactly one `{marker}` line, got {other:?}:\n{stdout}\n{stderr}"
            ),
        }
    }

    /// Runs [`strict_wiring_probe_child`] in a child process with an empty environment plus `vars`, and
    /// returns its stdout and stderr once it ran its one test.
    fn probe_in_a_child(vars: &[(&str, &std::ffi::OsStr)]) -> (String, String) {
        // libtest names a test by its module path below the crate: `config::tests::<fn>`.
        let below_the_crate = module_path!().split_once("::").map_or("", |(_, rest)| rest);
        let test = format!("{below_the_crate}::strict_wiring_probe_child");
        let mut child =
            std::process::Command::new(std::env::current_exe().expect("this test binary"));
        child
            .args([test.as_str(), "--exact", "--nocapture", "--test-threads=1"])
            // Nothing the operator's shell or the CI job exported may decide this test (a stray
            // `OORT_HOSTED_MEDIA_STRICT`, a `DATABASE_URL`, a malformed number): the child starts
            // empty and gets the one variable `from_env()` insists on — a dummy that is never dialled.
            .env_clear()
            .env(PROBE_MARKER, "1")
            .env("WORKER_DATABASE_URL", "postgres://probe.invalid/probe");
        for (key, value) in vars {
            child.env(key, value);
        }
        let out = child.output().expect("spawn the probe");
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        assert!(
            out.status.success() && stdout.contains("test result: ok. 1 passed;"),
            "the probe did not run its one test (a probe that ran 0 tests must not count):\n{stdout}\n{stderr}"
        );
        (stdout, stderr)
    }

    /// #4820 C2b second security review, Medium-1: the seam between the environment and the door
    /// switch. [`the_strict_media_attestation_is_an_exact_one`] pins the pure rule; this one runs the
    /// real `from_env()` — the `env()` read, the wiring line, the value exactly as a process gets it —
    /// so pinning `hosted_media_strict` to a constant, reading another name, or letting `env()` trim
    /// the value (`" 1"` would become `1`) turns it red. Only an exact `1` opens the switch.
    #[test]
    fn the_strict_media_value_opens_the_door_switch_only_as_an_exact_one() {
        assert!(
            the_door_switch_from_env_in_a_child(Some("1")),
            "an exact `1` is the operator's attestation"
        );
        for (label, value) in [
            ("not in the environment", None),
            ("empty", Some("")),
            ("blanks only", Some("   ")),
            ("a leading space", Some(" 1")),
            ("a trailing space", Some("1 ")),
            ("a trailing newline", Some("1\n")),
            ("a leading tab", Some("\t1")),
            ("a leading newline", Some("\n1")),
            ("zero-padded", Some("01")),
            ("doubled", Some("11")),
            ("zero", Some("0")),
            ("the word true", Some("true")),
            ("TRUE", Some("TRUE")),
            ("yes", Some("yes")),
            ("on", Some("on")),
        ] {
            assert!(
                !the_door_switch_from_env_in_a_child(value),
                "{label} ({value:?}) must leave the door switch shut"
            );
        }
    }

    /// #5685 review M3 + H1: the seam between the environment and the three operator ceilings, through the real
    /// `from_env()` in a child (no `set_var` here). Pinning `team_ai_hermes_daily_cap` (or a token/search
    /// ceiling) to a constant, reading another name, or reading a value that is not UTF-8 as "unset" turns it
    /// red. Unset and blank are no ceiling, `0` is off, a number is the ceiling, and anything unreadable —
    /// a word, or bytes that are not UTF-8 — stops the worker at boot.
    #[test]
    fn the_ceilings_reach_the_config_from_the_real_environment() {
        use std::ffi::OsStr;
        const HERMES: &str = "TEAM_AI_HERMES_DAILY_CAP";
        const TOKENS: &str = "TEAM_AI_DAILY_TOKEN_CAP";
        const SEARCHES: &str = "TEAM_AI_DAILY_SEARCH_CAP";
        /// (label, the operator variables in the child's environment, the probe's ceilings line)
        type Case<'a> = (&'a str, Vec<(&'a str, &'a OsStr)>, &'a str);
        let mut cases: Vec<Case> = vec![
            (
                "nothing set",
                vec![],
                "hermes=NoCeiling tokens=None searches=None",
            ),
            (
                "hermes empty",
                vec![(HERMES, OsStr::new(""))],
                "hermes=NoCeiling tokens=None searches=None",
            ),
            (
                "hermes blank",
                vec![(HERMES, OsStr::new("  "))],
                "hermes=NoCeiling tokens=None searches=None",
            ),
            (
                "hermes 0",
                vec![(HERMES, OsStr::new("0"))],
                "hermes=Off tokens=None searches=None",
            ),
            (
                "hermes 12",
                vec![(HERMES, OsStr::new(" 12 "))],
                "hermes=Ceiling(12) tokens=None searches=None",
            ),
            (
                "hermes a word",
                vec![(HERMES, OsStr::new("ten"))],
                "refused NotANumber(\"TEAM_AI_HERMES_DAILY_CAP\")",
            ),
            (
                "tokens 0, searches 7",
                vec![(TOKENS, OsStr::new("0")), (SEARCHES, OsStr::new("7"))],
                "hermes=NoCeiling tokens=Some(0) searches=Some(7)",
            ),
        ];
        // a value that is present but not UTF-8 is unreadable, never "unset" (= no ceiling)
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let broken = OsStr::from_bytes(b"0\xff");
            cases.push((
                "hermes not UTF-8",
                vec![(HERMES, broken)],
                "refused NotANumber(\"TEAM_AI_HERMES_DAILY_CAP\")",
            ));
            cases.push((
                "tokens not UTF-8",
                vec![(TOKENS, broken)],
                "refused NotANumber(\"TEAM_AI_DAILY_TOKEN_CAP\")",
            ));
            cases.push((
                "searches not UTF-8",
                vec![(SEARCHES, broken)],
                "refused NotANumber(\"TEAM_AI_DAILY_SEARCH_CAP\")",
            ));
        }
        for (label, vars, expected) in cases {
            assert_eq!(the_caps_from_env_in_a_child(&vars), expected, "{label}");
        }
    }

    /// #5685 마무리: the Hermes declarations through the real `from_env()` in a child. A value that is present but
    /// not UTF-8 is never "unset": a connection-mode declaration that cannot be read shuts G4 (absence would open
    /// it), and an unreadable tool lock or kind declaration is "not declared" (the closed side, as before).
    #[test]
    fn the_hermes_declarations_reach_the_config_from_the_real_environment() {
        use std::ffi::OsStr;
        const LOCKED: &str = "OORT_COHOSTED_AGENT_TOOLS_LOCKED";
        const CONNECTORS: &str = "OORT_COHOSTED_AGENT_CONNECTORS_LOCKED";
        const APPS: &str = "OORT_COHOSTED_AGENT_CONNECTOR_APPS";
        const SEARCH: &str = "OORT_COHOSTED_AGENT_SEARCH_TOOL";
        let line = |vars: &[(&str, &OsStr)]| the_probe_line(vars, DECL_PROBE_LINE);
        let locked = (LOCKED, OsStr::new("1"));
        let search = (SEARCH, OsStr::new("1"));
        assert_eq!(
            line(&[locked, search]),
            "g4=Ok(()) image=false search=true",
            "team default mode"
        );
        assert_eq!(
            line(&[locked, search, (APPS, OsStr::new("com.momo.plugins.gmail"))]),
            "g4=Err(ConnectionMode) image=false search=true"
        );
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            const IMAGE: &str = "OORT_COHOSTED_AGENT_IMAGE_TOOL";
            let broken = OsStr::from_bytes(b"x\xff");
            for name in [APPS, CONNECTORS] {
                assert_eq!(
                    line(&[locked, search, (name, broken)]),
                    "g4=Err(ConnectionMode) image=false search=true",
                    "{name} not UTF-8 is a value: connection mode, G4 shut"
                );
            }
            assert_eq!(
                line(&[(LOCKED, OsStr::from_bytes(b"1\xff")), search]),
                "g4=Err(ToolsNotLocked) image=false search=true",
                "an unreadable tool lock is not a lock"
            );
            assert_eq!(
                line(&[
                    locked,
                    (SEARCH, OsStr::from_bytes(b"1\xff")),
                    (IMAGE, OsStr::from_bytes(b"on\xff"))
                ]),
                "g4=Ok(()) image=false search=false",
                "an unreadable kind is not declared"
            );
        }
    }

    /// ADR-0245 CQ1-5 · CQ6-6 (#8097): how many turns run at once, and the connections they have, as the real
    /// `from_env()` reads them. What the deployment files pass when nobody has set anything is the worker as it was.
    #[test]
    fn the_seats_and_their_connections_come_from_the_real_environment() {
        const SEATS: &str = "WORKER_TURN_SEATS";
        const CONNECTIONS: &str = "WORKER_DB_MAX_CONNECTIONS";
        const HERMES: &str = "HERMES_CALLS_MAX";
        const FAILOVER: &str = "OORT_LIVE_KEY_FAILOVER_ENABLED";
        let one = "seats=1 connections=4 hermes=1";
        for (vars, expected) in [
            (vec![], one),
            (vec![(SEATS, "1"), (CONNECTIONS, ""), (HERMES, "1")], one),
            (vec![(SEATS, "4")], "seats=4 connections=10 hermes=1"),
            (vec![(SEATS, "8")], "seats=8 connections=18 hermes=1"),
            // what somebody has written down wins, also when it is too little
            (
                vec![(SEATS, "4"), (CONNECTIONS, "6"), (HERMES, "2")],
                "seats=4 connections=6 hermes=2",
            ),
            (vec![(SEATS, "4"), (FAILOVER, "true")], one),
            (
                vec![(SEATS, "4"), (FAILOVER, "1")],
                "seats=4 connections=10 hermes=1",
            ),
        ] {
            let raw: Vec<(&str, &std::ffi::OsStr)> = vars
                .iter()
                .map(|(name, value)| (*name, std::ffi::OsStr::new(*value)))
                .collect();
            assert_eq!(the_probe_line(&raw, SEATS_PROBE_LINE), expected, "{vars:?}");
        }
        for (value, refused) in [
            ("0", "refused MustBePositive(\"WORKER_TURN_SEATS\")"),
            ("-1", "refused MustBePositive(\"WORKER_TURN_SEATS\")"),
            ("four", "refused NotANumber(\"WORKER_TURN_SEATS\")"),
        ] {
            let raw = [(SEATS, std::ffi::OsStr::new(value))];
            assert_eq!(the_caps_from_env_in_a_child(&raw), refused, "{value}");
        }
        assert_eq!(WorkerConfig::for_target("postgres://x").seats(), 1);
    }

    /// #3431: the worker reads the Claude opt-in by the server's rule — only an
    /// exact `true` opens it, and the shipped default (`for_target`) is off.
    #[test]
    fn the_claude_opt_in_is_off_unless_exactly_true() {
        assert!(!WorkerConfig::for_target("postgres://x").claude_subscription_agents_enabled);
        assert!(claude_subscription_agents_switch_on(Some("true")));
        assert!(claude_subscription_agents_switch_on(Some(" true ")));
        for off in [
            None,
            Some(""),
            Some("True"),
            Some("1"),
            Some("yes"),
            Some("tru"),
        ] {
            assert!(!claude_subscription_agents_switch_on(off), "{off:?}");
        }
    }

    /// #6469 (아16): live-reply key failover defaults to off and opens only on exact `true`.
    #[test]
    fn live_key_failover_switch_defaults_off_and_requires_exact_true() {
        assert!(!WorkerConfig::for_target("postgres://x").live_key_failover_enabled);
        assert!(momo_settings::live_key_failover_switch_on(Some("true")));
        assert!(momo_settings::live_key_failover_switch_on(Some(" true ")));
        for off in [
            None,
            Some(""),
            Some("false"),
            Some("1"),
            Some("TRUE"),
            Some("yes"),
        ] {
            assert!(
                !momo_settings::live_key_failover_switch_on(off),
                "{off:?} must keep live key failover off"
            );
        }
    }

    /// Review M-1: the built-in `http://localhost:8088/v1` default must not
    /// become a connect-time exemption; an operator-written value does.
    #[test]
    fn only_an_operator_written_hermes_base_url_is_trusted_for_egress() {
        let default = ProviderConfig::from_env(|_| None);
        let policy = egress_policy(&default, false, |flag| momo_settings::EgressPolicy {
            allow_local: flag,
            ..Default::default()
        });
        assert!(policy.operator_hosts.is_empty(), "{policy:?}");
        assert!(policy
            .check_resolved("localhost", &["127.0.0.1".parse().unwrap()])
            .is_err());

        let written = ProviderConfig::from_env(|key| {
            (key == "HERMES_BASE_URL").then(|| "http://mock-hermes:8088/v1".to_string())
        });
        let policy = egress_policy(&written, true, |_| Default::default());
        assert_eq!(policy.operator_hosts, vec!["mock-hermes".to_string()]);
    }
    use super::*;

    /// #3173: embedding is on by default (with no model it degrades to keyword-only, so on is
    /// safe), reads the image's model directory, and every number is inside the range the
    /// operator can only make slower or smaller.
    #[test]
    fn embedding_defaults_are_on_and_point_at_the_images_model_directory() {
        let d = MemoryConfig::default();
        assert!(d.embed_enabled);
        assert_eq!(d.embed_model_dir, "/opt/momo/models/e5-small-int8");
        assert_eq!(d.embed_query_timeout, Duration::from_millis(250));
        assert!(
            d.embed_query_timeout < d.serve_timeout,
            "the query budget sits inside the serving budget"
        );
        assert!((0.0..=1.0).contains(&d.embed_min_similarity));
        assert!((0.0..=1.0).contains(&d.embed_margin));
        assert!(d.embed_batch >= 1 && d.embed_max_per_sweep >= d.embed_batch);
        // The same values a bare `from_env` (no MEMORY_EMBED_* set) produces.
        let from_env = MemoryConfig::from_env().expect("defaults parse");
        if std::env::vars().all(|(k, _)| !k.starts_with("MEMORY_EMBED_")) {
            assert_eq!(from_env.embed_model_dir, d.embed_model_dir);
            assert_eq!(from_env.embed_enabled, d.embed_enabled);
        }
    }

    /// #7369: the event-driven digest regeneration path ships **on** and follows the same
    /// opt-out vocabulary as the other `MEMORY_*_ENABLED` switches.
    #[test]
    fn regen_event_switch_defaults_on_and_honours_opt_out() {
        let d = MemoryConfig::default();
        assert!(d.regen_event_enabled, "shipped default is on");
        assert!(
            d.regen_event_debounce <= d.regen_event_max_wait,
            "debounce must not exceed max_wait"
        );
        let from_env = MemoryConfig::from_env().expect("defaults parse");
        if std::env::var_os("MEMORY_REGEN_EVENT_ENABLED").is_none() {
            assert!(from_env.regen_event_enabled);
        }
    }

    #[test]
    fn log_filter_prefers_rust_log_then_the_compose_log_level() {
        assert_eq!(choose_log_filter(None, None), "info");
        assert_eq!(choose_log_filter(None, Some("debug")), "debug");
        assert_eq!(choose_log_filter(Some("warn"), Some("debug")), "warn");
    }

    /// The struct is `Debug`-logged nowhere, but a future `tracing::info!(?config)`
    /// would be a credential leak, so the secrets are asserted to be the only
    /// fields a reviewer has to keep out of a log line.
    #[test]
    fn the_secret_bearing_fields_are_the_three_a_reviewer_must_watch() {
        let config = WorkerConfig::for_target("postgres://user:pw@host/db");
        assert!(config.provider_link_master_key.is_none());
        assert!(!config.database_url.is_empty());
        assert!(!config.provider.bearer.is_empty(), "env default bearer");
    }

    /// A typo in `AGENT_GATEWAY_MODE` must not move delegated jobs onto a feed
    /// nobody claims — Swift's parse falls back to `worker` for exactly this.
    #[test]
    fn only_the_literal_gateway_mode_turns_the_gateway_feed_on() {
        assert!(gateway_enabled(Some("gateway")));
        assert!(gateway_enabled(Some("  GATEWAY  ")));
        assert!(!gateway_enabled(Some("gatewey")));
        assert!(!gateway_enabled(Some("worker")));
        assert!(!gateway_enabled(None));
    }

    /// #1466 — the block ships **on**, and only an explicitly negative word
    /// takes it away.
    ///
    /// The asymmetry with [`only_the_literal_gateway_mode_turns_the_gateway_feed_on`]
    /// is the point: both fall back to the shipped behaviour on a typo, and the
    /// shipped behaviour differs. Flip this parse to "only the literal `1`
    /// keeps it" and every deployment that never heard of the key loses the
    /// card at its next boot.
    #[test]
    fn the_report_protocol_ships_on_and_only_an_explicit_word_removes_it() {
        assert!(report_protocol_enabled(None), "unset means on");
        for off in ["0", "false", "no", "off", "  OFF  ", "False"] {
            assert!(!report_protocol_enabled(Some(off)), "{off:?} must opt out");
        }
        for on in ["1", "true", "yes", "on", ""] {
            assert!(report_protocol_enabled(Some(on)), "{on:?} must keep it on");
        }
        // A typo keeps the capability rather than silently removing it.
        assert!(report_protocol_enabled(Some("offf")));
        assert!(report_protocol_enabled(Some("disabled")));
    }

    /// Off must hand the assembler the **pre-#1454 `None`**, not a block that
    /// happens to be empty: an empty `system` turn is still a turn, and the
    /// acceptance criterion is byte-identical context.
    ///
    /// The context-level proof is
    /// `context::tests::the_config_opt_out_assembles_the_byte_identical_pre_protocol_context`;
    /// this is the config half of the same seam.
    #[test]
    fn opting_out_hands_the_assembler_the_pre_protocol_none() {
        let mut config = WorkerConfig::for_target("postgres://x/y");
        assert!(config.report_protocol_enabled, "the shipped default is on");
        assert_eq!(
            config.report_protocol_block(),
            Some(crate::completion_report::REPORT_PROTOCOL_BLOCK)
        );
        config.report_protocol_enabled = false;
        assert_eq!(config.report_protocol_block(), None);
    }

    /// The shipped default is the ticket's cap, already clamped to the schema's
    /// (007 `depth <= 4`), so the worker cannot be booted into a configuration
    /// whose successful path aborts a turn transaction.
    #[test]
    fn the_default_a2a_depth_is_the_tickets_cap_and_fits_the_schema() {
        let config = WorkerConfig::for_target("postgres://x/y");
        assert_eq!(config.a2a.max_depth, momo_agent::DEFAULT_A2A_MAX_DEPTH);
        assert!(config.a2a.max_depth <= momo_agent::SCHEMA_DEPTH_CEILING);
        assert_eq!(
            config.a2a.max_consecutive_auto,
            momo_agent::DEFAULT_MAX_CONSECUTIVE_AUTO
        );
        assert_eq!(config.a2a.max_steps, momo_agent::DEFAULT_MAX_STEPS);
    }

    /// ADR-0201 증보 2026-11-12 (#5685): what the worker **enforces** for `TEAM_AI_HERMES_DAILY_CAP`, case by
    /// case — the same five rows as the api's `the_hermes_cap_is_explained_by_the_five_case_rule`. Columns:
    /// the boot (a value or the refusal), whether the door opens on this process (G4 and a kind declared),
    /// and the day cap G6 judges for a workspace that set nothing (`None` = closed).
    #[test]
    fn the_hermes_cap_is_enforced_by_the_five_case_rule() {
        use momo_workspace_actions::team_ai_hermes::HermesDeclarations;
        use momo_workspace_actions::team_ai_limits::{delegation_cap, HermesCeiling, TeamAiLimits};
        for (raw, ceiling, opened, day_cap) in [
            (None, HermesCeiling::NoCeiling, true, Some(30)), // unset: no ceiling
            (Some("  "), HermesCeiling::NoCeiling, true, Some(30)), // blank: no ceiling
            (Some("0"), HermesCeiling::Off, false, None),     // 0: off
            (Some("12"), HermesCeiling::Ceiling(12), true, Some(12)), // a ceiling
        ] {
            let read = operator_hermes_cap_from(raw).expect("a readable value boots");
            assert_eq!(read, ceiling, "{raw:?}");
            let config = WorkerConfig::for_target("postgres://x/y")
                .with_hermes_declarations(HermesDeclarations {
                    tools_locked: true,
                    search_tool: true,
                    ..HermesDeclarations::default()
                })
                .with_hermes_daily_cap(read);
            assert_eq!(config.hermes_delegation_opened(), opened, "{raw:?}");
            assert_eq!(
                delegation_cap(&TeamAiLimits::default(), &config.team_ai_caps()),
                day_cap,
                "{raw:?}"
            );
        }
        // unreadable: the worker does not boot
        assert!(matches!(
            operator_hermes_cap_from(Some("ten")),
            Err(ConfigError::NotANumber("TEAM_AI_HERMES_DAILY_CAP"))
        ));
        // #5685 review L3 — the template's own state: the tool lock declared, no kind, no ceiling. The kind
        // condition keeps the worker from even reading the delegation's inputs.
        let locked_only = WorkerConfig::for_target("postgres://x/y").with_hermes_declarations(
            HermesDeclarations {
                tools_locked: true,
                ..HermesDeclarations::default()
            },
        );
        assert!(!locked_only.hermes_delegation_opened(), "no kind declared");
        // the default config (what a test or a fresh process without the variable runs) is no ceiling
        assert_eq!(
            WorkerConfig::for_target("postgres://x/y").team_ai_hermes_daily_cap,
            HermesCeiling::NoCeiling
        );
    }

    /// #6476 Acceptance #3: worker model vault config rejects invalid key ref,
    /// wrap generation, and installation id at boot (never silently defaulting)
    /// and reads installation id from the exact same `MOMO_INSTANCE_ID` source
    /// as `momo-server`.
    #[test]
    fn model_vault_config_fails_worker_boot_on_invalid_values_and_reads_shared_instance_id() {
        let ok = model_vault_from_lookup_os(|k| match k {
            momo_settings::MOMO_INSTANCE_ID_ENV => Some("inst-worker-6476".into()),
            momo_settings::MODEL_VAULT_MASTER_KEY_REF_ENV => Some("vault-key-v2".into()),
            momo_settings::MODEL_VAULT_WRAP_GENERATION_ENV => Some("3".into()),
            _ => None,
        })
        .expect("valid model vault settings boot worker");
        assert_eq!(ok.installation_id.as_deref(), Some("inst-worker-6476"));
        assert_eq!(ok.master_key_ref, "vault-key-v2");
        assert_eq!(ok.wrap_generation, 3);

        for (env_key, bad_val) in [
            (momo_settings::MODEL_VAULT_MASTER_KEY_REF_ENV, "bad\nref"),
            (momo_settings::MODEL_VAULT_MASTER_KEY_REF_ENV, "   "),
            (momo_settings::MODEL_VAULT_WRAP_GENERATION_ENV, "0"),
            (momo_settings::MODEL_VAULT_WRAP_GENERATION_ENV, "-2"),
            (momo_settings::MODEL_VAULT_WRAP_GENERATION_ENV, "abc"),
            (momo_settings::MOMO_INSTANCE_ID_ENV, "inst\nbad"),
        ] {
            let err = model_vault_from_lookup_os(|k| (k == env_key).then(|| bad_val.into()))
                .expect_err("invalid model vault setting must refuse worker boot");
            let msg = err.to_string();
            assert!(
                matches!(err, ConfigError::InvalidModelVault(_)) && msg.contains(env_key),
                "expected InvalidModelVault naming {env_key}, got {msg}"
            );
        }
    }

    #[test]
    fn model_master_quality_and_separation_at_worker_boot() {
        use std::ffi::OsStr;
        let valid = "0123456789abcdef0123456789abcdef";
        let other = "independent-operator-provider-credential";
        for (key, rejection) in [
            (None, Some("missing")),
            (Some(""), Some("empty")),
            (Some("                                 "), Some("empty")),
            (Some(&valid[..31]), Some("short")),
            (
                Some("change-me-provider-link-master-key"),
                Some("placeholder"),
            ),
            (
                Some("placeholder-model-master-0123456789abcdef"),
                Some("placeholder"),
            ),
            (
                Some("${{shared.PROVIDER_LINK_MASTER_KEY}}"),
                Some("placeholder"),
            ),
            (Some(other), Some("reused")),
            (Some(valid), None),
            (Some("strong-credential-more-than-32-bytes"), None),
        ] {
            let decision = model_master(|name| match name {
                "PROVIDER_LINK_MASTER_KEY" => key.map(str::to_owned),
                "HERMES_API_KEY" => Some(other.to_owned()),
                _ => None,
            });
            assert_eq!(decision.err(), rejection);
            let expected = rejection.is_none();
            let mut vars = vec![("HERMES_API_KEY", OsStr::new(other))];
            if let Some(v) = key {
                vars.push(("PROVIDER_LINK_MASTER_KEY", OsStr::new(v)));
            }
            let (stdout, stderr) = probe_in_a_child(&vars);
            assert!(stdout.contains(&format!("model_master={expected} provider={expected}")));
            assert_eq!(
                stderr.contains("PROVIDER_LINK_MASTER_KEY rejected"),
                !expected
            );
            for canary in [key.unwrap_or_default(), other] {
                if !canary.is_empty() {
                    assert!(!stdout.contains(canary) && !stderr.contains(canary));
                }
            }
        }
        assert_eq!(
            model_master(|name| match name {
                "PROVIDER_LINK_MASTER_KEY" => Some(valid.to_owned()),
                "WORKER_DATABASE_URL" => Some(format!("postgres://worker:{valid}@localhost/db")),
                _ => None,
            })
            .err(),
            Some("reused")
        );
        // Independent of the production list: former API separation checks
        // (JWT, both webhooks, GitHub, status, preview, seal) move here.
        for reused in [
            "JWT_HMAC",
            "WEBHOOK_INGRESS_MASTER_KEY",
            "OUTBOUND_WEBHOOK_MASTER_KEY",
            "GITHUB_APP_MASTER_KEY",
            "MODEL_VAULT_INTERNAL_AUTH_KEY",
            "OORT_STATUS_TOKEN",
            "MOMO_HOSTED_QUICK_ADD_PREVIEW_SECRET",
            "HERMES_API_KEY",
        ] {
            assert!(
                model_master(
                    |name| (name == "PROVIDER_LINK_MASTER_KEY" || name == reused)
                        .then(|| valid.to_owned())
                )
                .is_err(),
                "{reused}"
            );
        }
    }

    #[test]
    fn model_vault_seal_config_validates_and_enforces_key_separation() {
        let auth_key_owned = ["mv-auth-", &"a1b2".repeat(10)].concat();
        let auth_key = auth_key_owned.as_str();
        let master_key_owned = ["pl-master-", &"c3d4".repeat(10)].concat();
        let master_key = master_key_owned.as_str();

        let ok = model_vault_seal_from_lookup_os(
            |k| match k {
                momo_settings::MODEL_VAULT_SEAL_HOST_ENV => Some("0.0.0.0".into()),
                momo_settings::MODEL_VAULT_SEAL_PORT_ENV => Some("8091".into()),
                momo_settings::MODEL_VAULT_INTERNAL_AUTH_KEY_ENV => Some(auth_key.into()),
                _ => None,
            },
            Some(master_key),
        )
        .expect("distinct auth key and valid bind address must pass");
        assert_eq!(ok.host, "0.0.0.0");
        assert_eq!(ok.port, 8091);
        assert_eq!(ok.internal_auth_key.as_deref(), Some(auth_key));
        assert!(!format!("{ok:?}").contains(auth_key));

        // A caller passing two equal accepted secrets is still refused. At
        // boot the model validator has already discarded the reused master.
        let same_err = model_vault_seal_from_lookup_os(
            |k| (k == momo_settings::MODEL_VAULT_INTERNAL_AUTH_KEY_ENV).then(|| master_key.into()),
            Some(master_key),
        )
        .expect_err("reject equal accepted secrets");
        assert!(same_err
            .to_string()
            .contains("MODEL_VAULT_INTERNAL_AUTH_KEY"));
        assert!(!same_err.to_string().contains(master_key));

        // Bad port / host / short auth key must refuse worker boot.
        for (env_key, bad_val) in [
            (momo_settings::MODEL_VAULT_SEAL_PORT_ENV, "0"),
            (momo_settings::MODEL_VAULT_SEAL_PORT_ENV, "not-a-port"),
            (momo_settings::MODEL_VAULT_SEAL_HOST_ENV, "bad host"),
            (
                momo_settings::MODEL_VAULT_INTERNAL_AUTH_KEY_ENV,
                "too-short",
            ),
            (
                momo_settings::MODEL_VAULT_INTERNAL_AUTH_KEY_ENV,
                "${{shared.MODEL_VAULT_INTERNAL_AUTH_KEY}}",
            ),
        ] {
            let err = model_vault_seal_from_lookup_os(
                |k| (k == env_key).then(|| bad_val.into()),
                Some(master_key),
            )
            .expect_err("invalid seal config must refuse boot");
            assert!(
                matches!(err, ConfigError::InvalidModelVault(_))
                    && err.to_string().contains(env_key),
                "expected error naming {env_key}, got {err}"
            );
        }
    }

    #[test]
    fn memory_config_wires_shared_operator_switches_and_rejects_invalid_values() {
        assert_eq!(
            MemoryConfig::default().operator_switches,
            momo_agent::MemoryOperatorSwitches {
                read_tools_enabled: false,
                off_server_delivery_enabled: false,
                agent_default_enabled: false,
            }
        );

        let source = include_str!("config.rs");
        let start = source
            .find("impl MemoryConfig {\n    pub fn from_env()")
            .expect("MemoryConfig::from_env");
        let body = &source[start..];
        let end = body.find("\n}\n").expect("MemoryConfig::from_env end");
        assert!(
            body[..end].contains("momo_agent::MemoryOperatorSwitches::from_env()?"),
            "MemoryConfig::from_env must read memory switches through the single shared function"
        );

        let err: ConfigError = momo_agent::MemoryOperatorSwitches::from_lookup_os(|name| {
            (name == momo_agent::MEMORY_READ_TOOLS_ENV).then(|| "yes".into())
        })
        .unwrap_err()
        .into();
        assert!(matches!(err, ConfigError::InvalidMemorySwitch(_)));
        assert!(err.to_string().contains(momo_agent::MEMORY_READ_TOOLS_ENV));
        assert!(!err.to_string().contains("yes"));

        let err: ConfigError = momo_agent::MemoryOperatorSwitches::from_lookup_os(|name| {
            (name == momo_agent::MEMORY_OFF_SERVER_DELIVERY_ENV).then(|| "1".into())
        })
        .unwrap_err()
        .into();
        assert!(matches!(err, ConfigError::InvalidMemorySwitch(_)));
        assert!(err
            .to_string()
            .contains(momo_agent::MEMORY_OFF_SERVER_DELIVERY_ENV));
    }

    #[test]
    fn t7366_tool_message_cap_config_defaults_accepts_positive_and_rejects_zero_or_negative() {
        let defaults = WorkerConfig::for_target("postgres://x/y");
        assert_eq!(defaults.tool_call_args_max_chars, 4_000);
        assert_eq!(defaults.tool_result_max_chars, 8_000);

        for (key, default_val) in [
            (
                AGENT_TOOL_CALL_ARGS_MAX_CHARS_ENV,
                momo_agent::DEFAULT_TOOL_CALL_ARGS_MAX_CHARS,
            ),
            (
                AGENT_TOOL_RESULT_MAX_CHARS_ENV,
                momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS,
            ),
        ] {
            assert_eq!(
                parse_positive_usize(key, None, default_val).expect("unset uses default"),
                default_val
            );
            assert_eq!(
                parse_positive_usize(key, Some("   "), default_val).expect("blank uses default"),
                default_val
            );
            assert_eq!(
                parse_positive_usize(key, Some("1"), default_val).expect("1 is valid"),
                1
            );
            assert_eq!(
                parse_positive_usize(key, Some(" 2500 "), default_val).expect("trimmed positive"),
                2500
            );

            for bad in ["0", "-1", "-4000"] {
                let err = parse_positive_usize(key, Some(bad), default_val)
                    .expect_err("zero or negative must refuse boot");
                assert!(
                    matches!(err, ConfigError::MustBePositive(k) if k == key),
                    "expected MustBePositive({key}) for {bad:?}, got {err:?}"
                );
            }
            for non_num in ["abc", "1.5", "10_000"] {
                let err = parse_positive_usize(key, Some(non_num), default_val)
                    .expect_err("non-integer must refuse boot");
                assert!(
                    matches!(err, ConfigError::NotANumber(k) if k == key),
                    "expected NotANumber({key}) for {non_num:?}, got {err:?}"
                );
            }
        }
    }

    #[test]
    fn t7388_private_tool_loop_token_cap_config_defaults_and_rejects_non_positive() {
        let defaults = WorkerConfig::for_target("postgres://x/y");
        assert_eq!(
            defaults.private_tool_loop_max_tokens,
            momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS
        );
        assert_eq!(
            parse_positive_usize(
                AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS_ENV,
                None,
                momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS,
            )
            .expect("unset uses default"),
            momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS
        );
        assert_eq!(
            parse_positive_usize(
                AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS_ENV,
                Some("4096"),
                momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS,
            )
            .expect("positive integer"),
            4096
        );
        for bad in ["0", "-10"] {
            let err = parse_positive_usize(
                AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS_ENV,
                Some(bad),
                momo_agent::PRIVATE_TOOL_DEFAULT_LOOP_MAX_TOKENS,
            )
            .expect_err("zero or negative must refuse boot");
            assert!(matches!(
                err,
                ConfigError::MustBePositive(AGENT_PRIVATE_TOOL_LOOP_MAX_TOKENS_ENV)
            ));
        }
    }
}
