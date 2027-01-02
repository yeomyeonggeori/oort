//! `momo-server` — the Axum HTTP API (ADR-0145 B안, batch B1.5).
//!
//! This crate is the **orchestrator**: it mounts routers, wires middleware, and
//! translates HTTP to domain calls. It owns no SQL and no invariant of its own —
//! every invariant it touches is enforced one layer down (buzz's rule, D1 §2:
//! the server binary composes subsystems, subsystems do not call each other):
//!
//! | invariant | enforced by | this crate's part |
//! |---|---|---|
//! | #1 PG = SoT | `momo-messaging` writes to PG only | reads/writes nothing else |
//! | #2 Centrifugo = transport-only | `momo-relay` publishes the durable rail | holds **only** `momo-ephemeral`, whose whole API is `publish(&EphemeralSignal)` |
//! | #3 single write path | `momo_outbox::emit_outbox` | calls `send_message_in_tx`, never the outbox |
//! | #4 gapless seq | `channel_seq` row lock + UNIQUE | returns the authoritative `seq` |
//! | #5 agent = member | one `member` table | no agent branch in any handler |
//! | #6 RLS FORCE | `momo_db::with_tenant_tx` | opens every tenant access through it, keyed by the credential |
//!
//! **Row #2 changed with ADR-0149 (goal SRV-T2) and the change is the whole
//! cost of that decision.** Until then this crate had no HTTP client at all,
//! which made "only the relay publishes" a fact about the dependency graph. It
//! now has exactly one — `momo-ephemeral` — and the property that replaces the
//! old one is narrower but still mechanical: `reqwest` is *not* a dependency of
//! this crate, so no handler can build a request of its own, and the single
//! thing it can reach accepts a sealed [`momo_ephemeral::EphemeralSignal`]
//! rather than a channel and a JSON blob. Centrifugo is still transport-only;
//! there are simply two authors of that transport now, and neither of them can
//! be reached with arbitrary data.
//!
//! The router is a library so `tests/http_smoke_pg.rs` can boot the real app on
//! an ephemeral port; `main.rs` only reads the environment and serves.

/// ADR-0238 (#8174): how often the app was used and went down — the limits kept in memory, the add and the purge.
pub mod app_runs;
/// #4443 / ADR-0151 증보 2 D4 — the attachment reclaim tick of the api process (local volume).
pub mod attachment_reclaim;
pub mod auth;
pub mod config;
pub mod cors;
/// ADR-0216 (#4660): the developer-token door — limits, audit and the refresh wrapper.
pub mod dev_access;
mod dev_calls;
/// ADR-0216 (#4660): the request-extension marker a developer token travels with.
pub mod dev_credential;
pub mod dto;
pub mod error;
/// ADR-0203 증보 2026-10-25 (#4337): which platform this process runs on, as a closed enum.
pub mod host_platform;
pub mod human_control;
pub mod inbox_wait;
mod livekit;
// ADR-0234 D3 (#6857): LOG_FORMAT=json — one JSON object per log line.
pub mod log_format;
pub mod message_delete_backfill;
pub mod moderation_notice;
pub mod moderation_purge;
/// ADR-0113 D6 manifest admission (port of the retired Swift validator, #3859).
pub mod plugin_manifest;
/// ADR-0113 P3 (#3914): the registry's four writes as domain functions. The REST
/// handlers and the approval executor are the callers; the module is public only so
/// the conformance suite can drive a function without the HTTP shell in front of it.
pub mod plugin_writes;
pub mod rate_limit;
pub mod realtime_advert;
pub mod routes;
/// ADR-0208 D5/D7 — the scheduled-message tick that lives in the api process.
pub mod scheduler;
mod session_end;
pub mod status_reaction_sweep;
pub mod sticker_sets;
mod unstored;
pub mod work_host_auth;
/// ADR-0222 증보 2026-12-22 K1 · K3 · K7 (#8071): the tick that makes work items out of runs.
pub mod work_item_follow;
mod work_item_title;

pub use realtime_advert::{
    host_is_loopback_or_lan, requires_device_link_sas, DriveLocalBase, RealtimeAdvert,
    RealtimeAdvertError,
};

use std::sync::Arc;

use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post, put};
use axum::Router;
use momo_db::PgPool;

use crate::config::{
    AgentGatewaySettings, AgentPortConfig, CloudBoxConfig, CorsConfig, DeviceKeySettings,
    EphemeralSettings, LiveKitConfig, MentionSettings, RateLimitConfig, RealtimeSettings,
    SchedulerSettings, SettingsConfig, StatusSettings, T3Settings, WebhookSettings,
};
use crate::error::ApiError;
use crate::rate_limit::SlidingWindowRateLimiter;

/// The MOMO-300 limiter and the knobs it reads, held together because neither is
/// useful alone. Shared across handler clones by `Arc` so the window is
/// process-wide rather than per-request.
#[derive(Debug, Default)]
pub struct RateLimitState {
    pub config: RateLimitConfig,
    pub limiter: SlidingWindowRateLimiter,
    /// The per-member write budget's own counters (#4234, [`rate_limit::member_write`]).
    /// Separate from `limiter` because that map is shared by axes with other windows and
    /// its sweep forgets whatever is older than the window of the call that triggers it.
    pub member_writes: SlidingWindowRateLimiter,
    /// The password-guess budget's own counters (#4625, and login's since #6175 —
    /// [`rate_limit::PasswordGuessLimiter`]): one window that never goes under a minute,
    /// which the shared `limiter`'s sweep could not keep.
    pub password_guesses: rate_limit::PasswordGuessLimiter,
    /// Dedicated 1-hour and 24-hour front-end counters + 429 audit slots for
    /// `POST …/dms/groups` (ADR-0221 D2, #5390).
    pub group_dm: rate_limit::GroupDmCreateLimiter,
}

/// Agent Port's own bounded process-local limiter and trusted-origin config.
/// A separate state object keeps its keys and knobs out of the unauthenticated
/// join limiter, while one limiter map with `token:`/`agent:`/`ip:` prefixes
/// bounds all three Agent Port axes.
#[derive(Default)]
pub struct AgentPortState {
    pub config: AgentPortConfig,
    pub limiter: SlidingWindowRateLimiter,
    /// The `agent_port.call` trace's hourly row budget per credential (ADR-0200 증보 4, #4618) —
    /// its own type and its own map, because `limiter` is swept at the window of whichever call
    /// triggers the sweep (60 s), which would silently reset an hour-long cap.
    pub call_trace: rate_limit::CallTraceBudget,
    /// The key behind the two opaque Agent Port envelopes — HAP-E4's inbox
    /// cursor and HAP-E5's `leaseHandle`.
    ///
    /// It is a **secret**, so it is private and this struct's `Debug` redacts
    /// it: an `AgentPortState` reaches a `tracing` field the moment someone adds
    /// a diagnostic, and the derived formatter would have printed the key that
    /// authenticates every cursor and lease on the instance.
    ///
    /// Empty on a default state, which makes both codecs refuse rather than
    /// seal under a guessable key.
    envelope_secret: String,
}

impl std::fmt::Debug for AgentPortState {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AgentPortState")
            .field("config", &self.config)
            .field("limiter", &self.limiter)
            .field("call_trace", &self.call_trace)
            .field("envelope_secret", &"<redacted>")
            .finish()
    }
}

impl AgentPortState {
    /// The Agent Port envelope key. Callers hand it straight to a codec and
    /// never log, echo or persist it.
    pub fn envelope_secret(&self) -> &str {
        &self.envelope_secret
    }
}

/// 휘발 신호 state (ADR-0149): the operator's knobs plus the one object in this
/// process that can talk to Centrifugo.
///
/// `publisher` is `None` on any instance that was not handed `CENT_API_URL` +
/// `CENT_API_KEY`, and `None` is what makes the two 휘발 routes answer 503. The
/// capability and the switch are therefore the same value — there is no way to
/// have the routes enabled without a publisher, or a publisher with no
/// credential behind it.
#[derive(Debug, Default)]
pub struct EphemeralState {
    pub settings: EphemeralSettings,
    pub publisher: Option<momo_ephemeral::EphemeralPublisher>,
    /// The read half (ADR-0160 ②, #4692): 「who is connected to this workspace」,
    /// asked of Centrifugo's own presence table. Built from the **same** credential
    /// as `publisher` and absent exactly when it is, so an instance that never
    /// configured the transport reports no availability (the roster then carries no
    /// `online`, which clients read as unknown, never as offline).
    pub presence_reader: Option<momo_ephemeral::PresenceReader>,
}

impl EphemeralState {
    /// Build the state for `settings`, constructing the publisher only when the
    /// transport is fully configured.
    ///
    /// A publisher that fails to build (a TLS backend that will not initialise)
    /// is logged and left `None`: the surface closes, and no other route on the
    /// instance is affected by a failure in a typing indicator.
    pub fn new(settings: EphemeralSettings) -> EphemeralState {
        let publisher = settings.transport().and_then(|(url, key)| {
            match momo_ephemeral::EphemeralPublisher::new(url, key) {
                Ok(publisher) => Some(publisher),
                Err(error) => {
                    tracing::error!(%error, "ephemeral publisher unavailable; 휘발 신호 stays off");
                    None
                }
            }
        });
        let presence_reader = settings.transport().and_then(|(url, key)| {
            match momo_ephemeral::PresenceReader::new(url, key) {
                Ok(reader) => Some(reader),
                Err(error) => {
                    tracing::error!(%error, "presence reader unavailable; roster carries no availability");
                    None
                }
            }
        });
        EphemeralState {
            settings,
            publisher,
            presence_reader,
        }
    }
}

/// Shared handler state. Cheap to clone (pool handle + `Arc`'d strings).
#[derive(Clone)]
pub struct AppState {
    /// The api-role pool (`momo_app`, NOBYPASSRLS — the RLS policies must apply).
    pub pool: PgPool,
    /// HS256 App JWT secret. Never logged, never echoed in a response.
    pub jwt_secret: Arc<String>,
    /// Advertised realtime WebSocket endpoint (ADR-0110 / ADR-0167).
    pub realtime_ws_url: Arc<RealtimeAdvert>,
    /// T3 (momo Cloud) settings. **Off** unless [`AppState::with_t3`] says
    /// otherwise, so a deployment that never configured T3 answers 503 on every
    /// T3 route instead of half-provisioning something billable.
    pub t3: Arc<T3Settings>,
    /// The managed provisioner for [`T3Settings::default_provider_id`]
    /// (ADR-0156 D4-④). `None` on every instance that named no managed
    /// substrate — including every BYOC-only one — and `None` is what makes the
    /// managed acquisition route answer 503.
    ///
    /// It is the **only** object in this process that can create a billable
    /// instance, and its API is the [`momo_t3::CloudProvisioner`] surface: a
    /// deterministic bootstrap credential and a create. Same shape and same
    /// reason as [`EphemeralState::publisher`] — this crate still carries no
    /// `reqwest`, so no handler can build a provider request of its own
    /// (invariant #2).
    pub t3_provisioner: Option<Arc<momo_t3::CloudProvisioner>>,
    /// AgentGateway settings (B2.6). **`worker` mode** unless
    /// [`AppState::with_agent_gateway`] says otherwise, so the callback surface
    /// answers 403 on a deployment that never chose it.
    pub agent_gateway: Arc<AgentGatewaySettings>,
    /// Centrifugo connection-token / subscribe-proxy settings (B4). **Empty**
    /// unless [`AppState::with_realtime`] says otherwise, so an instance that
    /// never configured the broker refuses to mint connection tokens and denies
    /// every subscribe callback rather than half-authorizing one.
    pub realtime: Arc<RealtimeSettings>,
    /// 설정 표면 configuration (B4.2). **Empty** unless
    /// [`AppState::with_settings`] says otherwise, so an instance that never
    /// configured a provider master key answers 503 on the AI-연결 family rather
    /// than guessing at a key, and an empty `PLATFORM_ADMIN_EMAILS` grants the
    /// listed-instance-operator path to nobody.
    pub settings: Arc<SettingsConfig>,
    /// MOMO-300 per-IP limiter state (B4.3). Unlike every other field here the
    /// default is **on**, not fail-closed-off: the surfaces it guards
    /// (`POST /v1/join`, `POST /v1/claim`) are unauthenticated writes, so
    /// "the operator configured nothing" has to mean *limited*, not *open*.
    pub rate_limit: Arc<RateLimitState>,
    /// ADR-0162 Agent Port transport policy. It carries no session or product
    /// data; only trusted origin input and process-local abuse counters.
    pub agent_port: Arc<AgentPortState>,
    /// ADR-0216 D9 (#4660) — the developer-token door's budgets (per token, per
    /// member, the send row per token). Knobs only: the counters live in
    /// `agent_port.limiter` under `dev:` keys, one more set of axes on that one map.
    /// **On by default and never off** (0 and garbage keep the default).
    pub dev_access: Arc<config::DevAccessConfig>,
    /// D25 diagnostic writes have their own hourly window, independent of admission.
    pub dev_call_budget: Arc<rate_limit::CallTraceBudget>,
    /// Mention→run routing knobs (B5.2). The default is the shipped one, not a
    /// disabled state: routing an `@mention` to its agent is the product, so an
    /// instance that configured nothing still does it.
    pub mentions: Arc<MentionSettings>,
    /// ADR-0208 D15 — the scheduled-message knobs. On by default (the routes check
    /// `enabled`; the tick itself is started by `main`, never by [`AppState::new`], so a
    /// test drives `scheduler::run_tick` explicitly).
    pub scheduler: Arc<SchedulerSettings>,
    /// ADR-0204 증보 7 A7-4 (#6072) — the operator's switch for the lock-screen reply
    /// (`POST …/messages/{message}/push-reply`). **On** by default, read once when the
    /// process starts (`MOMO_PUSH_REPLY_ENABLED`); off makes the route the same 403 as
    /// a path off the push-action list, decided before any query. The decision route
    /// does not read it.
    pub push_reply_enabled: bool,
    /// ADR-0227 D9 (#6175) — the operator's switch for signing in by workspace name (slug).
    /// **On** by default, read once when the process starts (`MOMO_LOGIN_BY_WORKSPACE_NAME`);
    /// off, login reads the workspace box as before this switch existed: blank or a workspace
    /// id, and anything else is a 400. The login attempt budget does not read it.
    pub login_by_workspace_name: bool,
    /// ADR-0151 증보 11 VD11 (#6185) — the operator's switch for a conversation's picture and video
    /// list (`GET …/channels/{ch}/attachments`). **On** by default, read once when the process starts
    /// (`MOMO_ATTACHMENT_LIST`); off, the route is not mounted and the path answers the same 404 as
    /// one that does not exist. The content, poster and upload routes do not read it.
    pub attachment_list_enabled: bool,
    /// ADR-0226 D10 (#6366) — the operator's switch for showing structured message references
    /// (`MOMO_MESSAGE_REFS_ENABLED`, default on). Off suppresses reference stubs and resolved
    /// references across projections, realtime frames, history/replies reads, and batch resolve
    /// (every requested id gets an empty list), while origin recording and audit rows continue.
    pub message_refs_enabled: bool,
    /// ADR-0226 증보 E2 (#7206) — the operator's switch for agent-picked references
    /// (`MOMO_MESSAGE_REF_PICKS_ENABLED`, default on). Off, `oort_message_post.refs` is the closed
    /// input's refusal and a body's `{{ref:N}}` text is taken as it always was.
    pub message_ref_picks_enabled: bool,
    /// ADR-0229 D3 (#6499) — the operator's switch for work-item departure handoff notifications
    /// (`MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED`, **off by default**). While off, new
    /// workspace leaves/removals dispatch 0 handoff notifications or channel notices, while any
    /// previously created pending handoffs remain readable and reassignable.
    pub work_item_handoff_notifications_enabled: bool,
    /// #6772 — seat the default identity (코메토) when a workspace is born: the first owner's claim
    /// and the operator's `POST /v1/workspaces`. `main` reads `MOMO_DEFAULT_IDENTITY_SEAT`
    /// (**on unless an operator sets it to anything but `true`**). [`AppState::new`] leaves it off,
    /// so a test that does not ask for it sees a workspace born exactly as before #6772.
    pub default_identity_seat_enabled: bool,
    /// ADR-0229 D3 · R19 (#6457) — the operator's switch for channel archive and unarchive
    /// (`MOMO_CHANNEL_ARCHIVE_ENABLED`, default **off**). Off answers 404 before any DB access
    /// while preserving already-archived channels and last-member-leave auto-archive.
    pub channel_archive_enabled: bool,
    /// ADR-0229 D3 · R18 (#7658): team-agent archive/restore switch (`MOMO_TEAM_AGENT_ARCHIVE_ENABLED`).
    /// Off by default; while off, new archive transitions are refused while existing archived agents
    /// remain archived and closed across every door.
    pub team_agent_archive_enabled: bool,
    /// ADR-0228 D3 (#7757): installation ceilings for per-requester team subscription turn limits.
    pub team_subscription_turn_caps: momo_agent::team_subscription::TeamSubscriptionTurnCaps,
    /// ADR-0229 D3 · R13~R15 (#7756): personal-to-team agent promotion switch
    /// (`MOMO_AGENT_PROMOTION_ENABLED`, default **off**). While off, new promotion proposals
    /// and decisions are refused before any DB access while already-promoted agents stay intact.
    pub agent_promotion_enabled: bool,
    /// ADR-0228 「상한과 끄는 값」 (#7702): shared-runner personal profile creation switch
    /// (`MOMO_SHARED_RUNNER_PROFILES_ENABLED`, default **off**). Creator list reads stay open.
    pub shared_runner_profiles_enabled: bool,
    /// ADR-0236 WV-2a (#8123) — the operator's switch for projects (`MOMO_PROJECTS_ENABLED`,
    /// default **off**). Off, every project route answers 404.
    pub projects_enabled: bool,
    pub project_panes_enabled: bool,
    /// ADR-0238 D4 (#8174) — the operator's switch for how often the app was used and went down
    /// (`MOMO_APP_RUNS`, default **off**). Off, the send and the operator's read are not mounted.
    pub app_runs_enabled: bool,
    /// How long a doorbell's registration waits to hear how its first ring went (ADR-0171, #8092).
    pub doorbell_first_ring_wait: std::time::Duration,
    /// ADR-0238 D3 (#8174) — who sent how much today, in this process's memory and nowhere else.
    pub app_run_intake: Arc<app_runs::AppRunIntake>,
    /// ADR-0243 D15 (#4253) — the operator's switch for the page an invite link opens (`MOMO_JOIN_PAGE_ENABLED`,
    /// default **off**). Off, `/join` is not mounted and no answer says `joinPage`.
    pub join_page_enabled: bool,
    /// ADR-0243 D6 (#4253) — how many of that page's look-ups run at once, and for how long.
    pub join_page_lookups: Arc<routes::join_page::Lookups>,
    /// ADR-0241 D2 (#8175) — where to reach the operator (`MOMO_OPERATOR_CONTACT_URL`), for a report nobody can see
    /// or nobody looked at. Default: none, and the app says so.
    pub operator_contact_url: Option<String>,
    /// ADR-0228 D2 · 로8 (#7791): optional operator-declared model list offered by the shared
    /// runner (`MOMO_SHARED_RUNNER_ALLOWED_MODELS`). Empty uses the measured provider catalog.
    pub shared_runner_allowed_models: Vec<String>,
    /// `AGENT_MODEL`, the worker's setting. This process asks no model for anything; it reads it to say which one
    /// a 「기본 AI」 row nobody picked runs on (#8097). Blank: nobody set it.
    pub agent_model: String,
    /// `OORT_KEY_RELAY_ENABLED` (ADR-0135 증보 2027-01-02, #8099), the worker's setting: the team's keys are one list and
    /// the next takes over. This process asks no model; it says by it who is asked first. Default **off**.
    pub key_relay_enabled: bool,
    /// ADR-0217 증보 3 (#8097) — the operator's switch for asking whether the team AI should answer what nobody called it
    /// with (`DM_LISTEN_ENABLED`, default **off**). The worker is given the same value. Go by [`Self::listens`].
    pub dm_listen: bool,
    /// Explicit name calls in channels and larger DMs (#8097), independent of listening.
    pub agent_name_calls: bool,
    /// The Messenger Map as this server has it (ADR-0230 증보 2026-12-30, #8097): `MESSENGER_MAP_ENABLED` (default **off**),
    /// the switches a guide leans on and `MOMO_VERSION`. The worker is given the same values.
    pub messenger_map: momo_workspace_actions::messenger_map_switches::MapSettings,
    /// ADR-0229 D3 (#6646) — the operator's switch for the three-tier channel access layer
    /// (`MOMO_CHANNEL_ACCESS_LAYER_ENABLED`, default **off**). While off, new grants and tier
    /// upgrades are refused (0 writes), already-stored tiers and revocations remain preserved,
    /// and existing read paths stay unchanged.
    pub channel_access_layer_enabled: bool,
    /// ADR-0162 증보 17 OD-Q4 (#7505) — operator switch for admin channel quick-add of already
    /// connected team hosted agents (`MOMO_HOSTED_QUICK_ADD_ENABLED`, default **off**; requires
    /// `hosted_delivery_enabled = true` as well).
    pub hosted_quick_add_enabled: bool,
    /// ADR-0162 증보 18 (#8079) — operator switch for pre-approved agent invites
    /// (`MOMO_AGENT_INVITES_ENABLED`, default **off**). Read it through [`AppState::agent_invites_open`]:
    /// invites also need `MOMO_HOSTED_DELIVERY_ENABLED`.
    pub agent_invites_enabled: bool,
    /// ADR-0251에 따라 운영자가 열어 둔 경우에만 허락을 물어요.
    pub ai_consent: config::AiConsentSettings,
    /// How many invite redeems this process handles at once
    /// (`routes::agent_invites::REDEEM_SLOTS`, 2). A field so a test can hold the permits.
    pub agent_invite_slots: Arc<tokio::sync::Semaphore>,
    /// How long a redeem body may take (`routes::agent_invites::REDEEM_BODY_DEADLINE`, 5 s).
    pub agent_invite_body_deadline: std::time::Duration,
    /// ADR-0162 증보 22 (#8092) — the door behind the wake addresses of outside agents
    /// (`MOMO_AGENT_WAKE_ENABLED`, default **off**). `None` while the switch is off: `/v1/agent-wake` is not
    /// mounted, no invite carries an address and `oort_wake_setup` is not a tool.
    pub agent_wake: Option<Arc<routes::agent_wake::WakeDoor>>,
    /// ADR-0162 증보 17 QA2 §4 (#7505) — domain-separated 32-byte HMAC-SHA256 signing key for
    /// quick-add `previewToken` (`HKDF-SHA256` from `MOMO_HOSTED_QUICK_ADD_PREVIEW_SECRET` or
    /// `JWT_HMAC`). Never logged or echoed.
    pub hosted_quick_add_preview_key: Arc<[u8; 32]>,
    /// ADR-0204 증보 8 LA-P1 (#7520) — operator switch for Live Activity token registration
    /// (`MOMO_LIVE_ACTIVITY_ENABLED`, default **off**).
    pub live_activity_enabled: bool,
    /// ADR-0204 증보 8 LA1-2 (#7520) — fixed iOS bundle ID for Live Activity APNs topic matching
    /// (`<bundle_id>.push-type.liveactivity`).
    pub apns_ios_bundle_id: String,
    /// ADR-0204 증보 8 LA1-3 (#7520) — optional fixed APNs environment (`sandbox` | `production`).
    pub apns_env: Option<String>,
    /// ADR-0204 증보 8 LA1-3 (#7520) — per-device rate limiter for `PUT .../live-activity`.
    pub live_activity_rate_limiter: Arc<rate_limit::SlidingWindowRateLimiter>,
    /// ADR-0162 증보 10 D4 (#6856) — the room a waiting `oort_inbox_read` parks in. On by default
    /// with the default bounds, but nobody parks until [`inbox_wait::listen`] has registered — so a
    /// state nobody started a listener for answers every read at once, exactly as before #6856.
    pub inbox_wait: Arc<inbox_wait::InboxWaitHub>,
    /// ADR-0221 (#6454) — the operator's switch for group DM creation and rename
    /// (`POST …/dms/groups`, `PATCH …/dms/{ch}`). **Off** by default, read once at start-up
    /// (`MOMO_GROUP_DM_ENABLED=true` opens it); off, neither route is mounted and both answer
    /// the same 404 as an unknown path. Stays off in production until rate limits land (server-1b).
    pub group_dm_enabled: bool,
    /// ADR-0196 증보 2026-12-02 「끄기와 복구」 (#6504 기1) — the operator's switch for human
    /// memory topic reading (`GET …/channels/{ch}/memory/topics`, `GET …/memory/topics`,
    /// `GET …/memory/topics/{id}`, `GET …/memory/topics/{id}/evidence`). **Off** by default, read
    /// once at start-up (`MEMORY_TOPIC_READ_ENABLED=true` opens it); off, none of the four routes
    /// are mounted and all answer the same 404 as an unknown path.
    pub memory_topic_read_enabled: bool,
    /// ADR-0233 (#7720) — operator switch for `message.created` outbound event subscriptions.
    /// **Off** by default (`MOMO_EVENT_SUBSCRIPTION_MESSAGE_CREATED_ENABLED=true` opens it).
    pub message_created_events_enabled: bool,
    /// ADR-0233 (#7734) — operator switch for `approval.resolved` and `subscription.disabled`
    /// outbound event subscriptions. **Off** by default
    /// (`MOMO_EVENT_SUBSCRIPTION_LIFECYCLE_EVENTS_ENABLED=true` opens it).
    pub lifecycle_events_enabled: bool,
    /// ADR-0196 증보 2026-12-02 · ADR-0229 D3 (#7377) — operator switches for memory read tools
    /// (`MEMORY_READ_TOOLS_ENABLED`) and off-server team memory delivery
    /// (`MEMORY_OFF_SERVER_DELIVERY_ENABLED`). Both ship **off** by default and are read through
    /// the single shared reader [`momo_agent::MemoryOperatorSwitches::from_env`].
    pub memory_operator_switches: momo_agent::MemoryOperatorSwitches,
    /// Set by [`scheduler::start`] when the tick **refused** its database role (a superuser or
    /// BYPASSRLS pool). The scheduled-message routes then answer 503 `scheduler_disabled` like an
    /// operator's off switch: a server that will not send a schedule must not accept one
    /// (ADR-0208 D15). `false` on every state nobody started a tick for (tests drive
    /// `scheduler::run_tick` directly).
    pub scheduler_blocked: Arc<std::sync::atomic::AtomicBool>,
    /// ADR-0234 D2 (#6713) — in-process scheduler tick liveness snapshot observed by
    /// `GET /v1/status` without widening `momo_app` DB privileges.
    pub scheduler_health: Arc<scheduler::SchedulerHealth>,
    /// ADR-0234 D1 (#6713) — installation status endpoint (`GET /v1/status`) switch, operator
    /// token, stale threshold, and public cache TTL. **Off by default** (`OORT_STATUS_ENABLED=true`
    /// mounts `/v1/status`).
    pub status: Arc<StatusSettings>,
    /// ADR-0234 D1 · P1 (#6713) — short single-flight cache for unauthenticated `GET /v1/status`
    /// answers (default 5s) so external uptime polling does not amplify DB load.
    pub status_cache: Arc<routes::status::StatusCache>,
    /// ADR-0234 D3 (#6857) — this process's request counters (route group × status class) for
    /// `GET /metrics`. A fixed table: nothing keyed by request data.
    pub http_metrics: Arc<routes::metrics::HttpMetrics>,
    /// #4443 (ADR-0151 증보 2 D4) — the workspaces whose attachment uploads this process has
    /// served since it started. `create_upload` fills it (from the principal's own workspace,
    /// never from a request body); the local-volume reclaim tick
    /// ([`attachment_reclaim::start`], started by `main` only on the `local` backend) reads it,
    /// because this process has no cross-tenant read of its own. Nothing starts a tick for a
    /// state built by [`AppState::new`], so a test drives `attachment_reclaim::sweep_once`
    /// explicitly.
    pub attachment_reclaim_touched: Arc<attachment_reclaim::TouchedWorkspaces>,
    /// ADR-0200 증보 8 L7 5 (#6067): the workspaces this process has served an authenticated
    /// request for since it started — filled by `auth::require_principal` from the credential's own
    /// workspace, read by the agent status eye follow-up removal ([`status_reaction_sweep`]).
    pub status_reaction_touched: Arc<status_reaction_sweep::StatusReactionTouched>,
    /// ADR-0146 개정 2026-09-28 (#3022): the instance id signed statements echo
    /// and the (default-off) host-registration signature requirement.
    pub device_keys: Arc<DeviceKeySettings>,
    /// ADR-0228 D4 금1 (#6456): model key vault envelope v2 write switch
    /// (default OFF) and row-binding parameters.
    pub model_vault: Arc<momo_settings::ModelVaultConfig>,
    /// ADR-0197 M1 (#3500): the personal cloud box API. **Closed** unless
    /// [`AppState::with_cloud_box`] opens it.
    pub cloud_box: Arc<CloudBoxConfig>,
    /// MOMO-605 CORS origin allowlist (ADR-0133 P2). Fail-closed-empty like the
    /// rest: an instance that named no origin mounts no CORS middleware at all,
    /// which is byte-for-byte today's behaviour.
    pub cors: Arc<CorsConfig>,
    /// 휘발 신호 (ADR-0149, goal SRV-T2). Fail-closed like the realtime family:
    /// no Centrifugo publish credential ⇒ no publisher ⇒ both 휘발 routes answer
    /// 503, which is what every deployment that has not updated its env block
    /// gets.
    pub ephemeral: Arc<EphemeralState>,
    /// ADR-0151 — the workspace Drive archive. Fail-closed like the rest: an
    /// instance that named no service-account key holds
    /// `momo_drive::UnavailableDriveArchive`, so the three attachment routes are
    /// still mounted and answer **503 "Drive archive is not configured"**. They
    /// are mounted rather than conditionally absent so a client can distinguish
    /// "this server has no archive" from "this server is too old to have the
    /// route".
    ///
    /// Typed as the trait object, not the concrete backend, and that is the
    /// whole reason the conformance suite can drive the completion route's
    /// mismatch branch: a test supplies its own archive without a test-only
    /// branch existing anywhere in the handlers.
    pub drive: Arc<dyn momo_drive::DriveArchive>,
    /// ADR-0169 증보 1 — how local-archive capability URLs are advertised.
    /// Default is Fixed-empty (no rewrite) so every existing `AppState::new`
    /// call site keeps today's URL. `with_drive_local_base` opts into
    /// same-origin derivation; google/stub never select `SameOrigin`.
    pub drive_local_base: Arc<DriveLocalBase>,
    /// ADR-0122 / HD-1 — complete LiveKit issuer settings, or no huddle
    /// capability. The routes remain mounted in both cases so clients can tell
    /// 503 "not configured" from a server too old to know the path.
    pub livekit: Option<Arc<LiveKitConfig>>,
    /// #1222 — the two webhook families' knobs. Default: no dedicated outbound
    /// master key (the JWT secret stands in, as it does in Swift) and HTTPS
    /// required. Nothing here is a switch that *closes* a surface: an operator
    /// who configured nothing still gets working webhook management, because the
    /// derivation has a defined fallback and the strict URL policy is the safe
    /// end of its own axis.
    pub webhook: Arc<WebhookSettings>,
    pub channel_subscriptions_enabled: bool,
    /// The key `ephemeral_grant`s are signed and verified with, derived once at
    /// startup from the app JWT secret (`momo_auth::ephemeral_grant_key`).
    ///
    /// Derived once rather than per request because it is a hash of a secret:
    /// recomputing it in a handler would put `jwt_secret` on the hot path for no
    /// reason. Never logged — [`AppState`]'s hand-written `Debug` covers it by
    /// listing nothing.
    pub ephemeral_grant_key: Arc<String>,
    /// LIVE-5a — the oort TURN relay's ephemeral-credential policy
    /// (ADR-0165 증보 1 D3-2). `None` unless [`AppState::with_turn`] says
    /// otherwise, and `None` means the two display routes answer with an
    /// **empty** `ice_servers` rather than a credential nothing can verify.
    ///
    /// Fail-closed like the rest, with one difference worth naming: an empty
    /// array is not a closed surface. The producer template still carries the
    /// static credential the install runbook shipped, so an instance without
    /// this policy streams exactly as it does today. That overlap **is** the
    /// retirement order — 신규 단명 자격 실증 먼저, 정적 제거는 그다음 — and it
    /// lives in the default rather than in a runbook step somebody remembers.
    pub turn: Option<Arc<momo_t3::TurnCredentialPolicy>>,
    /// ADR-0170 — the only object in this process that can GET a remote URL.
    /// Default is the SSRF-guarded transport. Tests inject a loopback client.
    pub unfurl_http: Arc<dyn momo_unfurl::UnfurlHttp>,
    /// `MOMO_UNFURL_ENABLED == 1` at start-up: the instance's switch for every request this
    /// server makes to an outside address on someone's behalf (ADR-0170 D3). The expression
    /// link import honours it (ADR-0218 D5, planner decision 3), and so does the composer's link
    /// preview (ADR-0170 증보 2026-11-01 D16).
    pub unfurl_enabled: bool,
    /// ADR-0218 §8 (#4941) — the only object in this process that can ask a team-connected image
    /// model to draw. Default is the egress-guarded client under the default (public addresses
    /// only) policy; `main` gives it the operator's policy and a test injects its own.
    pub image_model: Arc<dyn momo_image_model::ImageModelClient>,
    /// Which team-key hosts are image providers, and which model each one asks for.
    pub image_models: Arc<momo_image_model::ImageModelConfig>,
    /// Where the photo routes open the team's image key from (ADR-0218 §8 H11 (a)). Default is the
    /// operator's sealed link; a test wraps it to count the openings.
    pub team_keys: Arc<dyn routes::expression_photo::TeamKeySource>,
    /// ADR-0218 G3.5 (#4820 C1b): where `oort_expression_assemble` runs the motion assembler
    /// child from. `None` is the production answer: resolved per call from
    /// `OORT_EXPRESSION_ASSEMBLER`, else beside this executable (like the decoder). A test sets
    /// a path here instead of the process-wide variable, which concurrent tests would race on.
    pub assembler_program: Option<Arc<std::path::PathBuf>>,
    /// The longest an authenticated Agent Port caller may take to send the 6 MiB
    /// `expression.create` body (#4829): `routes::agent_port::LARGE_BODY_DEADLINE` unless a
    /// test shortens it. The ordinary 64 KiB body has no such deadline.
    pub large_body_deadline: std::time::Duration,
    /// ADR-0151 증보 8 W4 (#5371): how many agent-worker picture writes this process serves at once
    /// (`routes::agent_media::WRITE_IN_FLIGHT`, 4). A field rather than a static so a test can hold
    /// the permits; a write beyond it answers 503 **before** the token is spent.
    pub agent_media_slots: Arc<tokio::sync::Semaphore>,
    /// ADR-0151 증보 8 W12 (M2): the api's own ceiling on agent-written attachments per workspace per
    /// 24 hours (`momo_messaging::AGENT_PICTURES_DAILY_CEILING`, 200). A test lowers it.
    pub agent_media_daily_ceiling: i64,
    /// ADR-0240 D3 (#8158): app icon candidates are made here (`momo_agent::drawing::APP_ICONS_READY`). A test turns it on.
    pub app_icons: bool,
    /// ADR-0151 증보 8 W4: the longest the route waits for the picture body after the token is spent
    /// (`routes::agent_media::BODY_DEADLINE`, 10 s). A test shortens it.
    pub agent_media_body_deadline: std::time::Duration,
    /// ADR-0151 증보 10 (#6013): the Agent Port picture road — the operator's switch and edge setting
    /// (read at boot), its own write slot (1 per process, P3 3), the workspace ceiling and the body deadline.
    pub agent_uploads: Arc<routes::agent_uploads::AgentUploadsState>,
    pub unfurl_cache: Arc<momo_unfurl::ImageCache>,
    /// ADR-0170 증보 2026-11-01 D18 (#4884) — the link previews this process holds for members who
    /// are still composing: in memory only, per (workspace, member, address). Tests build one with
    /// small limits.
    pub unfurl_previews: Arc<momo_unfurl::PreviewCache>,
    /// #2960 — 「연결 확인」: the only object in this process that can call a
    /// provider, and all it can do is one guarded read-only GET per hop
    /// (`momo_provider_probe`). Default is the guarded probe under the
    /// **default** egress policy (public addresses only); `main.rs` replaces
    /// it with the operator's policy, tests with a loopback-permitting one.
    pub provider_probe: Arc<routes::provider_link::ProviderProbeState>,
    /// ADR-0228 D4 금1 ②-1 (#6665) — mutually-authenticated internal client
    /// that delegates model key sealing to `momo-agent-worker`. Default `None`
    /// (fails closed with 503 `model_vault_sealer_unavailable` and 0 DB writes).
    pub model_vault_sealer: Option<Arc<dyn momo_provider_probe::ModelVaultSealClient>>,
    /// ADR-0203 (#3883) — the operator's declaration about a co-hosted agent
    /// (`HERMES_BASE_URL` set, tool-lock attested). Default: nothing declared,
    /// which keeps the whole feature silent and offline.
    pub cohosted: Arc<routes::cohosted_agent::CohostedAgentState>,
    /// #4079 (ADR-0203 증보 2026-10-19) — the Hermes login relay: where the sidecar listens and the key it
    /// wants. Default: off, so every `…/model-login` and `…/app-login` route answers `409 login_relay_off`.
    pub login_relay: Arc<routes::login_relay::LoginRelayState>,
    /// ADR-0205 (#3947) — the GitHub App surface: the dedicated sealing key and the one
    /// outbound hop (the manifest code → credentials conversion). Default: no key, so every
    /// `/v1/integrations/github/*` route answers 503 and the rest of the server is untouched.
    pub github: Arc<routes::github_app::GithubAppState>,
    /// ADR-0201 증보 v3 B9 (#4944) — the operator's ceilings on the team AI (`TEAM_AI_DAILY_TOKEN_CAP`,
    /// `TEAM_AI_DAILY_SEARCH_CAP`), **as the api reads them**: the agent-worker is what enforces the
    /// ceiling, and the api only explains it to the administrator on the settings screen
    /// (`team_ai_limits_status.operatorCeiling`). Default: no ceiling. Set the same values on both
    /// processes — a ceiling the api does not know is still enforced, just not shown.
    pub team_ai_caps: momo_workspace_actions::team_ai_limits::OperatorCaps,
    /// ADR-0201 증보 v4 P8 (#5374) — the delegation door's G4 declarations (`OORT_COHOSTED_AGENT_TOOLS_LOCKED`
    /// and the two connection-mode variables) **as the api reads them**, so the settings screen can say why
    /// the helper cannot hand work to Hermes now. The agent-worker enforces with its own copy; the templates
    /// keep the two equal. Default: nothing declared — the screen reads `tools_not_locked` (closed).
    pub team_ai_hermes: momo_workspace_actions::team_ai_hermes::HermesDeclarations,
    /// ADR-0218 §20 (#6071) — the size table this api stores a picture at when it encodes one from its
    /// input bytes (`EXPRESSION_RENDITION_TABLE`). Default: the old table, so a deployment that sets
    /// nothing stores exactly what every client reads. The operator turns on the §20 table only after the
    /// team's apps can read it (Z2-7). The agent-worker reads this api state's value through the private
    /// `agent-media` config door; it does not read an independent copy of the variable (#6117).
    pub expression_rendition_table: momo_expressions::media::RenditionTable,
    /// ADR-0218 §23 (#8090) — the sticker sets of this build, the line for adding them
    /// (`MOMO_STICKER_SETS_ENABLED`, default off) and the pictures nobody may see (the build's own list and
    /// `MOMO_STICKERS_BLOCKED`). The list holds with the switch off.
    pub sticker_sets: sticker_sets::StickerSets,
}

impl AppState {
    pub fn new(
        pool: PgPool,
        jwt_secret: String,
        realtime_ws_url: impl Into<RealtimeAdvert>,
    ) -> Self {
        let ephemeral_grant_key = momo_auth::ephemeral_grant_key(&jwt_secret);
        let hosted_quick_add_preview_key =
            momo_auth::derive_preview_key_hkdf_sha256(jwt_secret.as_bytes());
        AppState {
            pool,
            jwt_secret: Arc::new(jwt_secret),
            realtime_ws_url: Arc::new(realtime_ws_url.into()),
            t3: Arc::new(T3Settings::default()),
            t3_provisioner: None,
            agent_gateway: Arc::new(AgentGatewaySettings::default()),
            realtime: Arc::new(RealtimeSettings::default()),
            settings: Arc::new(SettingsConfig::default()),
            rate_limit: Arc::new(RateLimitState::default()),
            agent_port: Arc::new(AgentPortState::default()),
            dev_access: Arc::new(config::DevAccessConfig::default()),
            dev_call_budget: Arc::default(),
            mentions: Arc::new(MentionSettings::default()),
            scheduler: Arc::new(SchedulerSettings::default()),
            push_reply_enabled: true,
            login_by_workspace_name: true,
            attachment_list_enabled: true,
            message_refs_enabled: true,
            message_ref_picks_enabled: true,
            work_item_handoff_notifications_enabled: false,
            default_identity_seat_enabled: false,
            channel_archive_enabled: false,
            team_agent_archive_enabled: false,
            team_subscription_turn_caps:
                momo_agent::team_subscription::TeamSubscriptionTurnCaps::default(),
            agent_promotion_enabled: false,
            shared_runner_profiles_enabled: false,
            projects_enabled: false,
            project_panes_enabled: false,
            app_runs_enabled: false,
            doorbell_first_ring_wait: routes::hosted_agent_doorbell::FIRST_RING_WAIT,
            app_run_intake: Arc::default(),
            join_page_enabled: false,
            join_page_lookups: Arc::default(),
            operator_contact_url: None,
            shared_runner_allowed_models: Vec::new(),
            agent_model: String::new(),
            key_relay_enabled: false,
            dm_listen: false,
            agent_name_calls: false,
            messenger_map: Default::default(),
            channel_access_layer_enabled: false,
            hosted_quick_add_enabled: false,
            agent_invites_enabled: false,
            ai_consent: Default::default(),
            agent_invite_slots: Arc::new(tokio::sync::Semaphore::new(
                routes::agent_invites::REDEEM_SLOTS,
            )),
            agent_invite_body_deadline: routes::agent_invites::REDEEM_BODY_DEADLINE,
            agent_wake: None,
            hosted_quick_add_preview_key: Arc::new(hosted_quick_add_preview_key),
            live_activity_enabled: false,
            apns_ios_bundle_id: momo_push::DEFAULT_IOS_BUNDLE_ID.to_string(),
            apns_env: None,
            live_activity_rate_limiter: Arc::new(rate_limit::SlidingWindowRateLimiter::new()),
            inbox_wait: Arc::new(inbox_wait::InboxWaitHub::new(
                inbox_wait::InboxWaitConfig::default(),
            )),
            group_dm_enabled: false,
            memory_topic_read_enabled: false,
            message_created_events_enabled: false,
            lifecycle_events_enabled: false,
            memory_operator_switches: momo_agent::MemoryOperatorSwitches::default(),
            scheduler_blocked: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            scheduler_health: Arc::new(scheduler::SchedulerHealth::default()),
            status: Arc::new(StatusSettings::default()),
            status_cache: Arc::new(routes::status::StatusCache::new()),
            http_metrics: Arc::new(routes::metrics::HttpMetrics::default()),
            attachment_reclaim_touched: Arc::new(attachment_reclaim::TouchedWorkspaces::default()),
            status_reaction_touched: Arc::new(
                status_reaction_sweep::StatusReactionTouched::default(),
            ),
            device_keys: Arc::new(DeviceKeySettings::default()),
            model_vault: Arc::new(momo_settings::ModelVaultConfig::default()),
            cloud_box: Arc::new(CloudBoxConfig::default()),
            cors: Arc::new(CorsConfig::default()),
            ephemeral: Arc::new(EphemeralState::default()),
            webhook: Arc::new(WebhookSettings::default()),
            channel_subscriptions_enabled: momo_webhook::channel_subscriptions_enabled(),
            drive: Arc::new(momo_drive::UnavailableDriveArchive),
            drive_local_base: Arc::new(DriveLocalBase::Fixed(String::new())),
            livekit: None,
            ephemeral_grant_key: Arc::new(ephemeral_grant_key),
            turn: None,
            unfurl_http: Arc::new(momo_unfurl::SafeUnfurlTransport::production(false)),
            unfurl_enabled: momo_unfurl::enabled_from_env(),
            image_model: Arc::new(momo_image_model::GuardedImageModel::new(
                momo_settings::EgressPolicy::default(),
                momo_image_model::DEFAULT_DEADLINE,
            )),
            image_models: Arc::new(momo_image_model::ImageModelConfig::default()),
            team_keys: Arc::new(routes::expression_photo::SealedLink),
            assembler_program: None,
            large_body_deadline: routes::agent_port::LARGE_BODY_DEADLINE,
            agent_media_slots: Arc::new(tokio::sync::Semaphore::new(
                routes::agent_media::WRITE_IN_FLIGHT,
            )),
            agent_media_daily_ceiling: momo_messaging::AGENT_PICTURES_DAILY_CEILING,
            app_icons: momo_agent::drawing::APP_ICONS_READY,
            agent_media_body_deadline: routes::agent_media::BODY_DEADLINE,
            agent_uploads: Arc::new(routes::agent_uploads::AgentUploadsState::new(
                config::AgentUploadsConfig::default(),
            )),
            unfurl_cache: Arc::new(momo_unfurl::ImageCache::default()),
            unfurl_previews: Arc::new(momo_unfurl::PreviewCache::default()),
            provider_probe: Arc::new(routes::provider_link::ProviderProbeState::new(Arc::new(
                momo_provider_probe::GuardedProviderProbe::new(
                    momo_settings::EgressPolicy::default(),
                    routes::provider_link::PROBE_TIMEOUT,
                ),
            ))),
            model_vault_sealer: None,
            github: Arc::new(routes::github_app::GithubAppState::default()),
            login_relay: Arc::new(routes::login_relay::LoginRelayState::new(
                config::LoginRelayConfig::default(),
                Arc::new(momo_provider_probe::GuardedLoginRelay::new(
                    momo_settings::EgressPolicy::default(),
                    momo_provider_probe::RELAY_TIMEOUT,
                )),
            )),
            cohosted: Arc::new(routes::cohosted_agent::CohostedAgentState::new(
                config::CohostedAgentConfig::default(),
                Arc::new(momo_provider_probe::GuardedProviderProbe::new(
                    momo_settings::EgressPolicy::default(),
                    routes::provider_link::PROBE_TIMEOUT,
                )),
            )),
            team_ai_caps: momo_workspace_actions::team_ai_limits::OperatorCaps::default(),
            team_ai_hermes: momo_workspace_actions::team_ai_hermes::HermesDeclarations::default(),
            expression_rendition_table: momo_expressions::media::RenditionTable::Legacy,
            sticker_sets: sticker_sets::StickerSets::new(
                false,
                momo_expressions::stickers::Stickers::built_in(),
                sticker_sets::StickerLimits::default(),
            ),
        }
    }

    /// ADR-0218 §23 (#8090) — from the environment in `main.rs`, explicit in a test.
    pub fn with_sticker_sets(mut self, sets: sticker_sets::StickerSets) -> Self {
        self.sticker_sets = sets;
        self
    }

    /// ADR-0218 §20 (#6071) — the size table pictures are stored at (`main.rs` from the env, a test
    /// with an explicit value). Never read from the process environment here: a test must not set one.
    pub fn with_expression_rendition_table(
        mut self,
        table: momo_expressions::media::RenditionTable,
    ) -> Self {
        self.expression_rendition_table = table;
        self
    }

    /// ADR-0228 D4 금1 ②-1 (#6665) — attach the internal model vault seal client
    /// talking to `momo-agent-worker`.
    pub fn with_model_vault_sealer(
        mut self,
        sealer: Arc<dyn momo_provider_probe::ModelVaultSealClient>,
    ) -> Self {
        self.model_vault_sealer = Some(sealer);
        self
    }

    /// ADR-0201 증보 v4 P8 (#5374) — attach the operator's delegation declarations (`main.rs` from the env,
    /// a test with explicit values). Never read from the process environment here: a test must not set one.
    pub fn with_team_ai_hermes(
        mut self,
        declarations: momo_workspace_actions::team_ai_hermes::HermesDeclarations,
    ) -> Self {
        self.team_ai_hermes = declarations;
        self
    }

    /// ADR-0201 증보 v3 B9 (#4944) — attach the operator's team-AI ceilings (`main.rs` from the
    /// env, a test with explicit values). Never read from the process environment here: a test
    /// must not set one.
    pub fn with_team_ai_caps(
        mut self,
        caps: momo_workspace_actions::team_ai_limits::OperatorCaps,
    ) -> Self {
        self.team_ai_caps = caps;
        self
    }

    /// ADR-0205 — attach the GitHub App sealing key (`GITHUB_APP_MASTER_KEY`). The converter
    /// stays whatever it was (the production one unless a test replaced it).
    pub fn with_github(mut self, settings: config::GithubAppSettings) -> Self {
        self.github = Arc::new(routes::github_app::GithubAppState::new(
            settings,
            self.github.converter.clone(),
        ));
        self
    }

    /// Replace the GitHub manifest-conversion hop — conformance tests with a scripted one.
    pub fn with_github_converter(
        mut self,
        converter: Arc<dyn momo_github::GithubAppConverter>,
    ) -> Self {
        self.github = Arc::new(routes::github_app::GithubAppState::new(
            self.github.settings.clone(),
            converter,
        ));
        self
    }

    /// ADR-0203 — attach the operator's declaration and the probe that dials the
    /// declared host (`main.rs` with the operator's egress policy, tests with a
    /// loopback-permitting one). A fresh throttle comes with it.
    pub fn with_cohosted(
        mut self,
        config: config::CohostedAgentConfig,
        probe: Arc<dyn momo_provider_probe::CohostedAgentProbe>,
    ) -> Self {
        self.cohosted = Arc::new(routes::cohosted_agent::CohostedAgentState::new(
            config, probe,
        ));
        self
    }

    /// #4079 — attach the login relay's address/key and the client that dials it (`main.rs` with the
    /// operator's egress policy; conformance tests with a loopback-permitting one).
    pub fn with_login_relay(
        mut self,
        config: config::LoginRelayConfig,
        client: Arc<dyn momo_provider_probe::LoginRelayClient>,
    ) -> Self {
        self.login_relay = Arc::new(routes::login_relay::LoginRelayState::new(config, client));
        self
    }

    /// Replace the 「연결 확인」 probe (#2960) — `main.rs` with the operator's
    /// egress policy, conformance tests with one that admits a loopback mock.
    /// A fresh throttle comes with it.
    pub fn with_provider_probe(
        mut self,
        probe: Arc<dyn momo_provider_probe::ProviderProbe>,
    ) -> Self {
        self.provider_probe = Arc::new(routes::provider_link::ProviderProbeState::new(probe));
        self
    }

    /// Replace the unfurl HTTP hop (conformance tests with a mock origin).
    pub fn with_unfurl_enabled(mut self, enabled: bool) -> Self {
        self.unfurl_enabled = enabled;
        self
    }

    /// Run the motion assembler from `program` instead of resolving it per call
    /// (conformance tests: a built binary, or a path that does not exist).
    pub fn with_assembler_program(mut self, program: impl Into<std::path::PathBuf>) -> Self {
        self.assembler_program = Some(Arc::new(program.into()));
        self
    }

    /// Shorten (conformance tests) the time an Agent Port caller has for the 6 MiB body.
    pub fn with_large_body_deadline(mut self, deadline: std::time::Duration) -> Self {
        self.large_body_deadline = deadline;
        self
    }

    /// Conformance tests: how many agent picture writes may run at once (ADR-0151 증보 8 W4).
    pub fn with_agent_media_slots(mut self, slots: usize) -> Self {
        self.agent_media_slots = Arc::new(tokio::sync::Semaphore::new(slots));
        self
    }

    /// Conformance tests: the per-workspace 24-hour ceiling on agent-written pictures (W12).
    pub fn with_agent_media_daily_ceiling(mut self, ceiling: i64) -> Self {
        self.agent_media_daily_ceiling = ceiling;
        self
    }

    /// Conformance tests: app icon candidates, before they are turned on (ADR-0240 D3).
    pub fn with_app_icons(mut self, on: bool) -> Self {
        self.app_icons = on;
        self
    }

    /// Conformance tests: shorten the time the picture body has after the token is spent (W4).
    pub fn with_agent_media_body_deadline(mut self, deadline: std::time::Duration) -> Self {
        self.agent_media_body_deadline = deadline;
        self
    }

    /// ADR-0151 증보 10 P8 · P3 5 (#6013): the operator's picture switch and edge setting.
    pub fn with_agent_uploads(mut self, config: config::AgentUploadsConfig) -> Self {
        let mut uploads = (*self.agent_uploads).clone();
        uploads.config = config;
        self.agent_uploads = Arc::new(uploads);
        self
    }

    /// Conformance tests: the upload road's write slots, workspace ceiling and body deadline.
    pub fn with_agent_uploads_limits(
        mut self,
        slots: usize,
        daily_ceiling: i64,
        body_deadline: std::time::Duration,
    ) -> Self {
        let mut uploads = (*self.agent_uploads).clone();
        uploads.slots = Arc::new(tokio::sync::Semaphore::new(slots));
        uploads.daily_ceiling = daily_ceiling;
        uploads.body_deadline = body_deadline;
        self.agent_uploads = Arc::new(uploads);
        self
    }

    pub fn with_unfurl_http(mut self, http: Arc<dyn momo_unfurl::UnfurlHttp>) -> Self {
        self.unfurl_http = http;
        self
    }

    /// ADR-0218 §8 (#4941) — the image-model client and the hosts/models it may be pointed at.
    pub fn with_image_model(
        mut self,
        client: Arc<dyn momo_image_model::ImageModelClient>,
        config: momo_image_model::ImageModelConfig,
    ) -> Self {
        self.image_model = client;
        self.image_models = Arc::new(config);
        self
    }

    /// Where the photo routes open the team's image key from (see [`AppState::team_keys`]).
    pub fn with_team_keys(
        mut self,
        source: Arc<dyn routes::expression_photo::TeamKeySource>,
    ) -> Self {
        self.team_keys = source;
        self
    }

    /// The URL login/join/claim put in `realtimeWebSocketUrl` (ADR-0110 / ADR-0167).
    pub fn advertised_realtime_ws_url(
        &self,
        headers: &HeaderMap,
        connection_scheme: Option<&str>,
    ) -> Result<String, ApiError> {
        self.realtime_ws_url
            .advertise_from_headers(headers, connection_scheme)
            .map_err(|error| ApiError::internal("realtime.advertise", error))
    }

    /// Local-archive capability URL for this request (ADR-0169 증보 1).
    ///
    /// Fixed leaves the archive's boot-time URL alone. SameOrigin rewrites
    /// through [`DriveLocalBase::apply_to_upload_url`], which is the 0167
    /// Host / X-Forwarded-Proto pair — not the raw request URI.
    pub fn advertised_local_upload_url(
        &self,
        headers: &HeaderMap,
        connection_scheme: Option<&str>,
        upload_url: String,
    ) -> Result<String, ApiError> {
        self.drive_local_base
            .apply_to_upload_url(headers, connection_scheme, &upload_url)
            .map_err(|error| ApiError::internal("drive.advertise", error))
    }

    /// Attach the oort TURN relay's ephemeral-credential policy (LIVE-5a).
    ///
    /// A builder like every other, and the default it leaves alone is the one
    /// that matters: without it the display routes mint no credential and the
    /// producer keeps the static one, which is how the new path is proved beside
    /// the old rather than instead of it.
    pub fn with_turn(mut self, policy: momo_t3::TurnCredentialPolicy) -> Self {
        self.turn = Some(Arc::new(policy));
        self
    }

    /// Attach the operator's Drive archive (ADR-0151), same rationale as every
    /// builder above: the default is an attachment surface that says "not
    /// configured", not one that quietly stores bytes somewhere nobody chose.
    pub fn with_drive(mut self, archive: Arc<dyn momo_drive::DriveArchive>) -> Self {
        self.drive = archive;
        self
    }

    /// Attach the local-archive URL advertisement mode (ADR-0169 증보 1).
    pub fn with_drive_local_base(mut self, base: DriveLocalBase) -> Self {
        self.drive_local_base = Arc::new(base);
        self
    }

    /// Attach the complete LiveKit issuer unit. The default remains `None`,
    /// which closes every huddle route with the Swift-compatible 503.
    pub fn with_livekit(mut self, config: LiveKitConfig) -> Self {
        self.livekit = Some(Arc::new(config));
        self
    }

    /// Attach the operator's T3 configuration (B2.2). A builder rather than a
    /// `new` parameter so every existing call site keeps compiling *and* keeps
    /// the fail-closed default.
    pub fn with_t3(mut self, settings: T3Settings) -> Self {
        self.t3 = Arc::new(settings);
        self
    }

    /// Attach the managed provisioner for the configured default provider
    /// (ADR-0156 D4-④).
    ///
    /// Separate from [`AppState::with_t3`] rather than folded into it, and the
    /// split is the fail-closed property: `T3Settings` is operator *intent* read
    /// from the environment, while this is the *capability* that intent asks for.
    /// An instance that named a managed provider but supplied no endpoint gets
    /// intent without capability, which is a 503 on the acquisition route — never
    /// a durable row against a substrate nobody can reach.
    pub fn with_t3_provisioner(mut self, provisioner: Arc<momo_t3::CloudProvisioner>) -> Self {
        self.t3_provisioner = Some(provisioner);
        self
    }

    /// Attach the operator's AgentGateway configuration (B2.6), same rationale.
    pub fn with_agent_gateway(mut self, settings: AgentGatewaySettings) -> Self {
        self.agent_gateway = Arc::new(settings);
        self
    }

    /// Attach the operator's Centrifugo configuration (B4), same rationale: the
    /// default is a realtime rail that cannot be opened, not one opened on a
    /// guessed secret.
    pub fn with_realtime(mut self, settings: RealtimeSettings) -> Self {
        self.realtime = Arc::new(settings);
        self
    }

    /// Attach the 설정 표면 configuration (B4.2), same rationale again: the
    /// default is a provider-link family that answers "not configured", not one
    /// that opens stored ciphertext with a guessed key.
    pub fn with_settings(mut self, settings: SettingsConfig) -> Self {
        self.settings = Arc::new(settings);
        self
    }

    /// Attach installation status settings (ADR-0234 D1 · #6713) and start a fresh public cache.
    pub fn with_status(mut self, settings: StatusSettings) -> Self {
        self.status = Arc::new(settings);
        self.status_cache = Arc::new(routes::status::StatusCache::new());
        self
    }

    /// Attach the operator's MOMO-300 knobs (B4.3), and with them a **fresh**
    /// limiter — the window is per-process state, so replacing the config
    /// replaces the counters it was measured against.
    pub fn with_rate_limit(mut self, config: RateLimitConfig) -> Self {
        self.rate_limit = Arc::new(RateLimitState {
            config,
            limiter: SlidingWindowRateLimiter::new(),
            member_writes: SlidingWindowRateLimiter::new(),
            password_guesses: rate_limit::PasswordGuessLimiter::default(),
            group_dm: rate_limit::GroupDmCreateLimiter::default(),
        });
        self
    }

    /// Attach Agent Port's dedicated transport knobs and start with empty
    /// process-local buckets. This is intentionally independent of `/v1/join`.
    pub fn with_agent_port(mut self, config: AgentPortConfig) -> Self {
        // The envelope key is derived from the app JWT secret rather than taken
        // from a second env var: an operator who configured nothing still gets
        // a per-instance key instead of a default one, and the derivation is
        // domain-separated inside each codec so a cursor and a lease handle
        // never share a key. (`OUTBOUND_WEBHOOK_MASTER_KEY` used to be cited
        // here as the precedent; #2066 removed that fallback, because these
        // envelopes are short-lived and a webhook secret is not — rotating the
        // JWT re-mints a cursor and *invalidates* an issued webhook secret.)
        let envelope_secret = format!("oort/agent-port/envelope/v1|{}", self.jwt_secret);
        self.agent_port = Arc::new(AgentPortState {
            config,
            limiter: SlidingWindowRateLimiter::new(),
            call_trace: rate_limit::CallTraceBudget::default(),
            envelope_secret,
        });
        self
    }

    /// Attach the developer-token door's budgets (ADR-0216 D9, #4660). Normalized on
    /// the way in, so a hand-built config with a 0 keeps that budget's default rather
    /// than switching the axis off. The counters are not replaced here: they live in
    /// the Agent Port limiter map, which [`AppState::with_agent_port`] owns.
    pub fn with_dev_access(mut self, config: config::DevAccessConfig) -> Self {
        self.dev_access = Arc::new(config.normalized());
        self
    }

    /// Attach the mention-routing knobs (B5.2).
    pub fn with_mentions(mut self, settings: MentionSettings) -> Self {
        self.mentions = Arc::new(settings);
        self
    }

    /// Attach the scheduled-message knobs (ADR-0208 D15). Default: on, 5 s tick, batch 100,
    /// 60 minutes of grace.
    pub fn with_scheduler(mut self, settings: SchedulerSettings) -> Self {
        self.scheduler = Arc::new(settings);
        self
    }

    /// Set the lock-screen reply switch (ADR-0204 증보 7 A7-4). Default: on.
    pub fn with_push_reply_enabled(mut self, enabled: bool) -> Self {
        self.push_reply_enabled = enabled;
        self
    }

    /// Set the sign-in-by-workspace-name switch (ADR-0227 D9). Default: on.
    pub fn with_login_by_workspace_name(mut self, enabled: bool) -> Self {
        self.login_by_workspace_name = enabled;
        self
    }

    /// Set the channel picture and video list switch (ADR-0151 증보 11 VD11). Default: on.
    pub fn with_attachment_list_enabled(mut self, enabled: bool) -> Self {
        self.attachment_list_enabled = enabled;
        self
    }

    /// Set the structured message reference display switch (ADR-0226 D10). Default: on.
    pub fn with_message_refs_enabled(mut self, enabled: bool) -> Self {
        self.message_refs_enabled = enabled;
        self
    }

    /// Set the agent-picked reference write switch (ADR-0226 증보 E2, #7206). Default: on.
    pub fn with_message_ref_picks_enabled(mut self, enabled: bool) -> Self {
        self.message_ref_picks_enabled = enabled;
        self
    }

    /// Set the work-item departure handoff notification switch (ADR-0229 D3, #6499). Default: off.
    pub fn with_work_item_handoff_notifications_enabled(mut self, enabled: bool) -> Self {
        self.work_item_handoff_notifications_enabled = enabled;
        self
    }

    /// Set the default-identity seat switch (#6772). Default here: off; `main` turns it on unless
    /// the operator declined (`MOMO_DEFAULT_IDENTITY_SEAT`).
    pub fn with_default_identity_seat_enabled(mut self, enabled: bool) -> Self {
        self.default_identity_seat_enabled = enabled;
        self
    }

    /// Set the channel archive / unarchive switch (ADR-0229 D3 · R19). Default: off.
    pub fn with_channel_archive_enabled(mut self, enabled: bool) -> Self {
        self.channel_archive_enabled = enabled;
        self
    }

    /// Enable or disable team-agent archive/restore transitions
    /// (`MOMO_TEAM_AGENT_ARCHIVE_ENABLED`, ADR-0229 D3 · R18, #7658).
    pub fn with_team_agent_archive_enabled(mut self, enabled: bool) -> Self {
        self.team_agent_archive_enabled = enabled;
        self
    }

    /// Override installation ceilings for team subscription turn limits (ADR-0228 D3, #7757).
    pub fn with_team_subscription_turn_caps(
        mut self,
        caps: momo_agent::team_subscription::TeamSubscriptionTurnCaps,
    ) -> Self {
        self.team_subscription_turn_caps = caps;
        self
    }

    /// Enable or disable personal-to-team agent promotion
    /// (`MOMO_AGENT_PROMOTION_ENABLED`, ADR-0229 D3 · R13~R15, #7756). Default: off.
    pub fn with_agent_promotion_enabled(mut self, enabled: bool) -> Self {
        self.agent_promotion_enabled = enabled;
        self
    }

    /// Enable or disable shared-runner personal profile creation
    /// (`MOMO_SHARED_RUNNER_PROFILES_ENABLED`, ADR-0228, #7702). Default: off.
    pub fn with_shared_runner_profiles_enabled(mut self, enabled: bool) -> Self {
        self.shared_runner_profiles_enabled = enabled;
        self
    }

    pub fn with_project_panes_enabled(mut self, enabled: bool) -> Self {
        self.project_panes_enabled = enabled;
        self
    }

    /// Set the projects switch (`MOMO_PROJECTS_ENABLED`, ADR-0236, #8123). Default: off.
    pub fn with_projects_enabled(mut self, enabled: bool) -> Self {
        self.projects_enabled = enabled;
        self
    }

    /// Set the switch of ADR-0238 (`MOMO_APP_RUNS`, #8174). Default: off.
    pub fn with_app_runs_enabled(mut self, enabled: bool) -> Self {
        self.app_runs_enabled = enabled;
        self
    }

    /// Conformance tests without a sender: how long a registration waits for its first ring.
    pub fn with_doorbell_first_ring_wait(mut self, wait: std::time::Duration) -> Self {
        self.doorbell_first_ring_wait = wait;
        self
    }

    /// Set the switch of the invite page (`MOMO_JOIN_PAGE_ENABLED`, ADR-0243 D15, #4253). Default: off.
    pub fn with_join_page_enabled(mut self, enabled: bool) -> Self {
        self.join_page_enabled = enabled;
        self
    }

    /// Set where to reach the operator (`MOMO_OPERATOR_CONTACT_URL`, ADR-0241, #8175). Default: nowhere.
    pub fn with_operator_contact_url(mut self, url: Option<String>) -> Self {
        self.operator_contact_url = url;
        self
    }

    /// Override the model list offered by the shared runner
    /// (`MOMO_SHARED_RUNNER_ALLOWED_MODELS`, ADR-0228 D2, #7791).
    pub fn with_shared_runner_allowed_models(mut self, models: Vec<String>) -> Self {
        self.shared_runner_allowed_models = models;
        self
    }

    /// Say what the worker was told as `AGENT_MODEL` (#8097). Default: nothing.
    pub fn with_agent_model(mut self, model: impl Into<String>) -> Self {
        self.agent_model = model.into();
        self
    }

    pub fn with_key_relay(mut self, enabled: bool) -> Self {
        self.key_relay_enabled = enabled;
        self
    }

    pub fn with_agent_name_calls(mut self, enabled: bool) -> Self {
        self.agent_name_calls = enabled;
        self
    }

    /// Set the switch of ADR-0217 증보 3 (`DM_LISTEN_ENABLED`, #8097). Default: off.
    pub fn with_dm_listen(mut self, enabled: bool) -> Self {
        self.dm_listen = enabled;
        self
    }

    /// Set the Messenger Map (ADR-0230 증보 2026-12-30, #8097). Default: a server without it.
    pub fn with_messenger_map(
        mut self,
        settings: momo_workspace_actions::messenger_map_switches::MapSettings,
    ) -> Self {
        self.messenger_map = settings;
        self
    }

    /// Does this server ask whether the team AI should answer what nobody called it with? Never where jobs go to somebody
    /// else's gateway: what the turn after a yes may do is held by our own worker, which goes by the same rule.
    pub fn listens(&self) -> bool {
        self.dm_listen && !self.agent_gateway.enabled()
    }

    /// Set the channel access layer switch (ADR-0229 D3, #6646). Default: off.
    pub fn with_channel_access_layer_enabled(mut self, enabled: bool) -> Self {
        self.channel_access_layer_enabled = enabled;
        self
    }

    /// Set the hosted team channel quick-add switch (ADR-0162 증보 17 OD-Q4, #7505). Default: off.
    pub fn with_hosted_quick_add_enabled(mut self, enabled: bool) -> Self {
        self.hosted_quick_add_enabled = enabled;
        self
    }

    /// Set the agent invite switch (ADR-0162 증보 18, #8079). Default: off.
    pub fn with_agent_invites_enabled(mut self, enabled: bool) -> Self {
        self.agent_invites_enabled = enabled;
        self
    }

    pub fn with_ai_consent(mut self, settings: config::AiConsentSettings) -> Self {
        self.ai_consent = settings;
        self
    }

    /// Conformance tests: shorten the time a redeem body has.
    pub fn with_agent_invite_body_deadline(mut self, deadline: std::time::Duration) -> Self {
        self.agent_invite_body_deadline = deadline;
        self
    }

    /// Open the wake addresses of outside agents (ADR-0162 증보 22, #8092). Default: closed. `pool` is the door's
    /// own, of [`routes::agent_wake::WAKE_DOOR_CONNECTIONS`] connections. Its keys are drawn from this server's
    /// `JWT_HMAC`; `previous_secret` is the one before it, while its addresses are still to open.
    pub fn with_agent_wake(mut self, pool: PgPool, previous_secret: Option<&str>) -> Self {
        let keys = momo_auth::agent_wake::AgentWakeKeys::new(
            self.jwt_secret.as_bytes(),
            previous_secret.map(str::as_bytes),
        );
        self.agent_wake = Some(Arc::new(routes::agent_wake::WakeDoor::new(pool, keys)));
        self
    }

    /// Agent invites may be made, redeemed and entered: both their own switch and hosted delivery are
    /// on. Without delivery an agent would come in and never be given a call.
    pub fn agent_invites_open(&self) -> bool {
        self.agent_invites_enabled && self.agent_port.config.hosted_delivery_enabled
    }

    /// Override the 32-byte HMAC-SHA256 signing key for quick-add `previewToken` (QA2 §4, #7505).
    pub fn with_hosted_quick_add_preview_key(mut self, key: [u8; 32]) -> Self {
        self.hosted_quick_add_preview_key = Arc::new(key);
        self
    }

    /// Set the Live Activity registration switch (ADR-0204 증보 8, #7520). Default: off.
    pub fn with_live_activity_enabled(mut self, enabled: bool) -> Self {
        self.live_activity_enabled = enabled;
        self
    }

    /// Set the allowed iOS bundle ID for Live Activity APNs topic matching (#7520).
    pub fn with_apns_ios_bundle_id(mut self, bundle_id: impl Into<String>) -> Self {
        self.apns_ios_bundle_id = bundle_id.into();
        self
    }

    /// Optionally pin the server's expected APNs environment (`sandbox` | `production`, #7520).
    pub fn with_apns_env(mut self, env: Option<String>) -> Self {
        self.apns_env = env;
        self
    }

    /// Attach the waiting inbox read's room (ADR-0162 증보 10 D4, #6856): `main.rs` from the env
    /// with its listener, a test with its own room and listener.
    pub fn with_inbox_wait(mut self, hub: Arc<inbox_wait::InboxWaitHub>) -> Self {
        self.inbox_wait = hub;
        self
    }

    /// Set the group DM creation and rename switch (ADR-0221, #6454). Default: off.
    pub fn with_group_dm_enabled(mut self, enabled: bool) -> Self {
        self.group_dm_enabled = enabled;
        self
    }

    /// Set the human memory topic read switch (ADR-0196 증보 기1, #6504). Default: off.
    pub fn with_memory_topic_read_enabled(mut self, enabled: bool) -> Self {
        self.memory_topic_read_enabled = enabled;
        self
    }

    /// Set the `message.created` outbound subscription switch (ADR-0233, #7720). Default: off.
    pub fn with_message_created_events_enabled(mut self, enabled: bool) -> Self {
        self.message_created_events_enabled = enabled;
        self
    }

    /// Set the `approval.resolved` · `subscription.disabled` outbound subscription switch
    /// (ADR-0233, #7734). Default: off.
    pub fn with_lifecycle_events_enabled(mut self, enabled: bool) -> Self {
        self.lifecycle_events_enabled = enabled;
        self
    }

    /// Set the memory read-tools and off-server-delivery operator switches (ADR-0196 증보 ·
    /// ADR-0229 D3, #7377). Default: both off.
    pub fn with_memory_operator_switches(
        mut self,
        switches: momo_agent::MemoryOperatorSwitches,
    ) -> Self {
        self.memory_operator_switches = switches;
        self
    }

    /// Attach the device-key settings (#3022). Default: no instance id and no
    /// host-registration signature requirement.
    pub fn with_device_keys(mut self, settings: DeviceKeySettings) -> Self {
        self.device_keys = Arc::new(settings);
        self
    }

    /// Attach the model key vault settings (ADR-0228 D4, #6456). Default: new
    /// envelope writes OFF (`false`), legacy v1 write behavior preserved.
    pub fn with_model_vault(mut self, config: momo_settings::ModelVaultConfig) -> Self {
        self.model_vault = Arc::new(config);
        self
    }

    /// Attach the personal-cloud-box switch (#3500). Default: closed.
    pub fn with_cloud_box(mut self, config: CloudBoxConfig) -> Self {
        self.cloud_box = Arc::new(config);
        self
    }

    /// Attach the MOMO-605 CORS allowlist. Same rationale as every builder
    /// above: the default is "no cross-origin surface at all", and an operator
    /// has to name each origin to open one.
    pub fn with_cors(mut self, config: CorsConfig) -> Self {
        self.cors = Arc::new(config);
        self
    }

    /// Attach the 휘발 신호 configuration (ADR-0149), and with it the publisher
    /// — the two are one value because the credential *is* the switch.
    pub fn with_ephemeral(mut self, settings: EphemeralSettings) -> Self {
        self.ephemeral = Arc::new(EphemeralState::new(settings));
        self
    }

    /// Attach the operator's webhook configuration (#1222).
    pub fn with_webhook(mut self, settings: WebhookSettings) -> Self {
        self.webhook = Arc::new(settings);
        self
    }

    pub fn with_channel_subscriptions_enabled(mut self, enabled: bool) -> Self {
        self.channel_subscriptions_enabled = enabled;
        self
    }
}

impl std::fmt::Debug for AppState {
    /// Hand-written so a `{:?}` of the state can never print the JWT secret.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AppState")
            .field("realtime_ws_url", &self.realtime_ws_url)
            .finish_non_exhaustive()
    }
}

/// Build the application router.
///
/// Public routes (`/healthz`, `/health`, `/v1/auth/login`, `/v1/auth/refresh`,
/// `/v1/auth/logout`) are mounted OUTSIDE the auth middleware, exactly like the
/// Swift server's public router group (`AuthRoutes.swift:36-44`); everything
/// else sits behind [`auth::require_principal`].
///
/// refresh and logout verify the presented JWT themselves. logout in particular
/// **must** stay outside the middleware: the middleware's MOMO-300 revocation
/// check would turn a second logout into a 401, and logout is specified as
/// idempotent (200 with `alreadyRevoked=true`).
///
/// B2.2 adds two more public routes, and both are public for a reason that is
/// measured, not assumed:
///   * `…/work-hosts/{host}/heartbeat` — Swift mounts it with `addPublic`
///     (`WorkHostRoutes.swift:116-118`); a daemon authenticates with an Ed25519
///     signature over the heartbeat payload, never with a bearer token.
///   * `…/work-hosts/cloud/register` — Swift `addPublic`
///     (`CloudProvisionerRoutes.swift:75-77`); the workd spending its one-shot
///     bootstrap token has no bearer credential yet, by construction.
///
/// B2.4 adds a third, for the same measured reason: a **daemon** holds a signing
/// key, never a bearer.
///   * `…/work-hosts/{host}/terminal-attach/validate` — the direct PTY host
///     asking whether a capability is still good. Authenticated inside the
///     handler by [`work_host_auth`] (v2 request signature + one-time request
///     id, migration 048); mounting it behind the bearer middleware would have
///     inverted its authorization.
///
/// Everything else this batch mounts sits behind [`auth::require_principal`].
pub fn build_app(state: AppState) -> Router {
    // #4234 — the per-member write budget (ADR-0208 D10 증보). One gate per write surface, attached
    // with `route_layer` to the verb that does the write *before* any other verb is chained on:
    // a layer covers only the handlers its method router already holds, which is what keeps
    // `DELETE …/scheduled-messages/{id}` (cancelling, the safety action) and `PATCH …/messages/{id}`
    // (streaming slices) outside the budget. The gate sits inside `require_principal`, which
    // wraps the whole `protected` router below.
    let member_write = |surface: rate_limit::MemberWrite| {
        axum::middleware::from_fn_with_state((state.clone(), surface), rate_limit::member_write)
    };
    let protected = Router::new()
        .route(
            "/v1/workspaces/{ws}/expressions",
            get(routes::expressions::list).post(routes::expressions::activate),
        )
        .route(
            "/v1/workspaces/{ws}/expressions/uploads",
            post(routes::expressions::upload).layer(axum::extract::DefaultBodyLimit::max(momo_expressions::REQUEST_BYTES)),
        )
        .route(
            "/v1/workspaces/{ws}/expressions/from-attachment",
            post(routes::expressions::from_attachment),
        )
        .route(
            "/v1/workspaces/{ws}/expressions/import",
            post(routes::expressions::import),
        )
        // ADR-0218 §8 (#4941): the team image model. Availability first (it reads the team key to
        // say which company a photo would go to), then the one route that sends a photo.
        // #7223: each read asks the agent-worker's door, so it is budgeted per member ahead of the
        // handler (`RATE_LIMIT_PHOTO_MODEL_PER_MEMBER`, default 30/60s).
        .route(
            "/v1/workspaces/{ws}/expressions/photo-model",
            get(routes::expression_photo::availability)
                .route_layer(member_write(rate_limit::MemberWrite::PhotoModel)),
        )
        // The list is chained after the layers, so neither the start budget nor the body limit
        // covers it: a read is never counted (ADR-0218 §9 I1, #4992).
        .route(
            "/v1/workspaces/{ws}/expressions/photo-drafts",
            post(routes::expression_photo::create)
                .route_layer(member_write(rate_limit::MemberWrite::PhotoDraft))
                .layer(axum::extract::DefaultBodyLimit::max(momo_expressions::REQUEST_BYTES))
                .get(routes::expression_photo::list),
        )
        .route(
            "/v1/workspaces/{ws}/expression-drafts/{draftId}",
            get(routes::expressions::get_draft),
        )
        .route(
            "/v1/workspaces/{ws}/expression-drafts/{draftId}/file",
            put(routes::expressions::replace).layer(axum::extract::DefaultBodyLimit::max(momo_expressions::REQUEST_BYTES)),
        )
        .route(
            "/v1/workspaces/{ws}/expression-drafts/{draftId}/image",
            get(routes::expressions::draft_image),
        )
        .route(
            "/v1/workspaces/{ws}/expressions/{id}",
            patch(routes::expressions::patch).delete(routes::expressions::delete),
        )
        .route(
            "/v1/workspaces/{ws}/expressions/{id}/image",
            get(routes::expressions::expression_image),
        )
        .route(
            "/v1/workspaces/{ws}/expressions/{id}/report",
            post(routes::expressions::report),
        )
        // ADR-0218 §23 (#8090): a person's full app session only, and only while the switch is on.
        .route(
            "/v1/workspaces/{ws}/sticker-sets",
            get(routes::sticker_sets::list),
        )
        .route(
            "/v1/workspaces/{ws}/sticker-sets/{set}/add",
            post(routes::sticker_sets::add),
        )
        .route(
            "/v1/workspaces/{ws}/sticker-sets/{set}/progress",
            get(routes::sticker_sets::progress),
        )
        .route(
            "/v1/workspaces/{ws}/sticker-sets/{set}/picker",
            put(routes::sticker_sets::picker).route_layer(member_write(rate_limit::MemberWrite::StickerPicker)),
        )
        .route(
            "/v1/workspaces/{ws}/sticker-sets/{set}/preview",
            get(routes::sticker_sets::preview),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/messages",
            // ADR-0216 D4 · R12 (#4660): the developer-token body allow-list, on the send
            // only and inside the member write budget. It reads a body only when the
            // request carries the developer marker; every other send passes untouched.
            post(routes::messages::send)
                .route_layer(axum::middleware::from_fn(
                    routes::messages::dev_send_body_gate,
                ))
                .route_layer(member_write(rate_limit::MemberWrite::MessageSend))
                .get(routes::messages::history),
        )
        // #6072 (ADR-0204 증보 7) — the lock screen's reply to the notification it was woken
        // by. Not a second write path: the handler calls the send's own write function. Its
        // body ceiling is this route's own (16 KiB), and it spends the same member send budget
        // as the send above, so alternating the two cannot double it (A7-4).
        .route(
            "/v1/workspaces/{ws}/messages/{id}/push-reply",
            post(routes::push_reply::reply)
                .layer(axum::extract::DefaultBodyLimit::max(
                    routes::push_reply::PUSH_REPLY_MAX_BODY_BYTES,
                ))
                .route_layer(member_write(rate_limit::MemberWrite::MessageSend)),
        )
        // B4.1 — one level of threads, the way the client already asks for them:
        // replies are read here and written through the send above with a
        // `rootId`. There is no second write path.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies",
            get(routes::messages::replies),
        )
        // ADR-0206 증보 1 F8 (#4889) — follow a thread, or stop following it. A personal
        // setting, so the caller is always the bearer and nothing is broadcast.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/follow",
            put(routes::thread_follow::follow).delete(routes::thread_follow::unfollow),
        )
        // #4889 stage 2 — 「여기까지 읽었어요」: move the caller's read position in a followed
        // thread forward. Personal like the follow verbs; the signal is explicit because a
        // `GET …/replies` is also the inbox's and the work panels' read.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/read",
            put(routes::thread_follow::mark_read),
        )
        // ADR-0124 증보 5 (#5689) — 「모두 읽음」 for the threads the caller follows: the same
        // position statement as the route above, for every followed thread with an unread reply.
        // One request moves up to 100 positions, so it carries a per-member budget.
        .route(
            "/v1/workspaces/{ws}/threads/read-all",
            post(routes::thread_follow::read_all)
                .route_layer(member_write(rate_limit::MemberWrite::ThreadReadAll)),
        )
        // B11 — the things you can do to a message that is already sent.
        // Message-scoped, not channel-scoped: Swift mounts these under
        // `/workspaces/{ws}/messages/{id}` (`MessageRoutes.swift:28-31`) because
        // a message id is already unique inside a tenant, and its channel is a
        // fact about the row rather than an argument the caller gets to assert.
        // None of them consumes a `seq` — see `momo_messaging::interaction`.
        .route(
            "/v1/workspaces/{ws}/messages/{id}",
            patch(routes::messages::edit).delete(routes::messages::delete_message),
        )
        // ADR-0199 증보 3 (#7508 A1) — privacy-preserving mention re-notification request.
        // Full human app session only (absent from agent, developer-token, push-fetch,
        // push-action, and signed-host route tables; handler checks FullPersonSession too).
        .route(
            "/v1/workspaces/{ws}/messages/{id}/mention-renotify",
            post(routes::mention_renotify::request)
                .layer(axum::extract::DefaultBodyLimit::max(8 * 1024)),
        )
        // ADR-0226 D5 · D10 (#6366) — batch resolve of structured message references for a
        // person's full app session only (absent from agent, developer-token, push-fetch,
        // push-action, and signed-host route tables; handler checks FullPersonSession too).
        .route(
            "/v1/workspaces/{ws}/message-refs/resolve",
            post(routes::messages::resolve_refs)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024))
                .route_layer(member_write(rate_limit::MemberWrite::MessageRefResolve)),
        )
        // ADR-0226 증보 E5 (#7207) — 「보낸 곳」 reverse read: same app-session-only door and the
        // same per-member budget axis as resolve (absent from every narrow route table).
        .route(
            "/v1/workspaces/{ws}/message-refs/sent-places",
            post(routes::messages::sent_places)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024))
                .route_layer(member_write(rate_limit::MemberWrite::MessageRefResolve)),
        )
        .route(
            "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}",
            // ADR-0216 증보 L10 · L11: a developer token sends the path and nothing else.
            put(routes::messages::add_reaction)
                .delete(routes::messages::remove_reaction)
                .route_layer(axum::middleware::from_fn(
                    dev_credential::dev_path_only_gate,
                )),
        )
        // The cold-load counterpart of history: that returns messages, this
        // returns the reactions on them. Two calls rather than one join, exactly
        // like Swift — a reaction changes far more often than the message it
        // annotates, and folding it into the history projection would make every
        // page re-read the whole reaction table.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/reactions",
            get(routes::messages::reaction_snapshot),
        )
        // 이슈 #1112 — pin. Message-scoped verbs like the reaction toggle above,
        // for the same reason: a pin is a fact *about a message*, and its channel
        // is a column on that row rather than an argument the caller asserts.
        // The channel-scoped list is its cold-load counterpart, exactly as
        // `/reactions` is to the reaction toggle — one read per channel, then
        // `message.pinned`/`message.unpinned` keeps it live.
        .route(
            "/v1/workspaces/{ws}/messages/{id}/pin",
            put(routes::messages::pin_message).delete(routes::messages::unpin_message),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/pins",
            get(routes::messages::pin_list),
        )
        // ADR-0170 — link unfurl server half. Workspace on/off is owner/admin;
        // message-level remove is the author; the image bytes never leave this
        // origin (CSP). Personal render-fold is the client ticket.
        .route(
            "/v1/workspaces/{ws}/unfurl-settings",
            get(routes::unfurl::get_settings).put(routes::unfurl::put_settings),
        )
        .route(
            "/v1/workspaces/{ws}/messages/{id}/unfurls",
            get(routes::unfurl::list).delete(routes::unfurl::remove),
        )
        // #6711 — redacted raw JSON webhook payload sidecar read. Current channel
        // member with a person's full app session only (absent from agent,
        // developer-token, push-fetch, and push-action tables).
        .route(
            "/v1/workspaces/{ws}/messages/{id}/webhook-payload",
            get(routes::webhooks::get_raw_payload),
        )
        .route(
            "/v1/workspaces/{ws}/unfurls/{id}/image",
            get(routes::unfurl::image),
        )
        // ADR-0170 amendment 2026-10-31 D9 — the site icon, through the same proxy kind.
        .route(
            "/v1/workspaces/{ws}/unfurls/{id}/icon",
            get(routes::unfurl::icon),
        )
        // ADR-0170 amendment 2026-11-01 D14/D19 (#4884) — the card of a link that is still in the
        // composer. The request belongs to a channel (it is allowed where a send would be); the
        // picture and icon come back through two paths keyed by the preview's own id, served by
        // the same proxy code as a stored card's. Neither is on a developer token's closed table.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/unfurl-previews",
            post(routes::unfurl::preview),
        )
        .route(
            "/v1/workspaces/{ws}/unfurl-previews/{id}/image",
            get(routes::unfurl::preview_image),
        )
        .route(
            "/v1/workspaces/{ws}/unfurl-previews/{id}/icon",
            get(routes::unfurl::preview_icon),
        )
        // ADR-0151 — 첨부. Three routes, and the split between them is the
        // decision: the upload session hands out a Drive capability so the bytes
        // never cross this process, while the content proxy reads them here so
        // that authorization stays with PostgreSQL. A client is never given a
        // URL it can read a file from.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/uploads",
            post(routes::attachments::create_upload)
                .route_layer(member_write(rate_limit::MemberWrite::UploadStart)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{attachment}/complete",
            post(routes::attachments::complete),
        )
        // `HEAD` is mounted next to `GET` on purpose, though axum would answer it from
        // the GET handler: the same handler answers both (it reads the method), a
        // `HEAD` opens nothing of the archive's, and the mounted table now says what
        // the contract file says (ADR-0151 증보 5 D3, #4671).
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{attachment}/content",
            get(routes::attachments::content).head(routes::attachments::content),
        )
        // ADR-0151 증보 5 D5 (#4673) — a video's length, size and poster. The write is the
        // uploader's, before the send, and spends a per-member budget of its own like the upload
        // start beside it (review M-1: a write of up to 256 KiB into Postgres per request); the read
        // is the content route's own authorization, so the picture is as visible as the bytes and
        // no more. Absent from the agent-route allow-list and from a developer token's closed
        // table, like the three above.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{attachment}/media",
            put(routes::attachment_media::set_media)
                .route_layer(member_write(rate_limit::MemberWrite::MediaWrite))
                .layer(axum::extract::DefaultBodyLimit::max(
                    routes::attachment_media::MAX_MEDIA_BODY_BYTES,
                )),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{attachment}/poster",
            get(routes::attachment_media::poster),
        )
        // ADR-0231 D1 · D6 · D7 (#6648) — channel file list and channel/workspace file collection
        // reads. Default-off behind `workspace.settings.file_collections`; full human app session
        // only (absent from agent, developer-token, push, and work-host tables).
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/files",
            get(routes::file_collections::list_channel_files),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/file-collections",
            get(routes::file_collections::list_channel_collections),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/file-policy",
            get(routes::file_collections::get_channel_file_policy)
                .patch(routes::file_collections::patch_channel_file_policy),
        )
        .route(
            "/v1/workspaces/{ws}/file-collections",
            get(routes::file_collections::list_workspace_collections),
        )
        // ADR-0231 증보 #6249 · #6702 — messageless workspace vault originals (list, read,
        // content bytes, redacted deletion-check, and delete). Same switch and full human app
        // session gate; absent from agent, developer-token, push, and signed work-host tables.
        .route(
            "/v1/workspaces/{ws}/file-vault/originals",
            get(routes::file_collections::list_vault_originals),
        )
        .route(
            "/v1/workspaces/{ws}/file-vault/originals/{original}",
            get(routes::file_collections::get_vault_original)
                .delete(routes::file_collections::delete_vault_original),
        )
        .route(
            "/v1/workspaces/{ws}/file-vault/originals/{original}/content",
            get(routes::file_collections::vault_original_content),
        )
        .route(
            "/v1/workspaces/{ws}/file-vault/originals/{original}/deletion-check",
            get(routes::file_collections::check_vault_original_deletion),
        )
        .merge(routes::huddles::router(&state))
        // ADR-0161 D5 — the workspace avatar media surface. The attachment three
        // re-aimed at a workspace: owner/admin sets, any member reads, the bytes
        // ride the same Drive primitive. `content` carries the rail's avatar for
        // everyone (a wider read scope than an attachment's channel membership).
        .route(
            "/v1/workspaces/{ws}/avatar/uploads",
            post(routes::workspace_avatar::avatar_create_upload),
        )
        .route(
            "/v1/workspaces/{ws}/avatar/{id}/complete",
            post(routes::workspace_avatar::avatar_complete),
        )
        .route(
            "/v1/workspaces/{ws}/avatar/content",
            get(routes::workspace_avatar::avatar_content),
        )
        // ADR-0239 (#8126) — the newest line of each conversation, for the phone's first screen. In no agent,
        // developer-token, signed-host or push route table; the handler asks for FullPersonSession too.
        .route(
            "/v1/workspaces/{ws}/conversations/latest",
            get(routes::conversations::latest)
                .route_layer(member_write(rate_limit::MemberWrite::ConversationLatest)),
        )
        // B4 — the client's first authenticated read after login. Without it the
        // sidebar has nothing and there is no way into a conversation.
        // B4.1 adds the write beside it (D-7): a dogfooding workspace that
        // cannot grow past its seeded channels is not being used.
        .route(
            "/v1/workspaces/{ws}/channels",
            get(routes::channels::list).post(routes::channels::create),
        )
        // ADR-0225 D10 — rename (the first channel-editing route; later pieces
        // add fields to the same PATCH).
        // ADR-0224 D3 — the public channels a person may find. A literal segment beats
        // `{ch}`, so this GET never reaches the channel routes below.
        .route(
            "/v1/workspaces/{ws}/channels/browse",
            get(routes::channels::browse),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}",
            patch(routes::channels::update)
                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),
        )
        // ADR-0229 D1-8 · R19 (#6457) — archive and unarchive a public or private
        // channel while keeping memberships, messages and approvals intact. Default-off
        // behind `channel_archive_enabled`; full human app session only; shares the
        // `MemberWrite::ChannelEdit` per-member budget with `PATCH …/channels/{ch}`.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/archive",
            post(routes::channels::archive)
                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/unarchive",
            post(routes::channels::unarchive)
                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/notification-pref",
            put(routes::channels::notification_pref),
        )
        // B5.3a — channel membership. This is what makes an invited agent
        // *mentionable*: `POST …/agents` mints the identity, this puts it in a
        // room, and only then does an `@handle` become a run instead of an
        // audited `agent_not_channel_member` no-op. No agent branch either side
        // (invariant #5) — a human joins through the same route.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/members",
            post(routes::channels::add_member),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/members/{member}",
            delete(routes::channels::remove_member),
        )
        // ADR-0224 D4 — joining from the browse list spends a per-member budget; leaving
        // does not (it is the safety action).
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/members/me",
            post(routes::channels::join_channel)
                .route_layer(member_write(rate_limit::MemberWrite::ChannelJoin))
                .delete(routes::member_lifecycle::leave_channel),
        )
        // ADR-0224 D5 — read a public channel before joining it. Same gate as the join;
        // read-only, no budget of its own (a read, like the browse list).
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/preview",
            get(routes::channels::preview),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/members/{member}/role",
            patch(routes::member_lifecycle::change_channel_role),
        )
        // ADR-0229 D3 · R24 · R28 (#6646 · #7758) — inspect, downgrade, or directly revoke
        // one agent's channel read grant. Full human app session only; never on agent or
        // developer token route tables.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant",
            get(routes::channels::get_agent_read_grant)
                .patch(routes::channels::downgrade_agent_read_grant)
                .delete(routes::channels::revoke_agent_read_grant),
        )
        // ADR-0229 R23 · R24 (#7663) — in-channel access request cards, approval/decline, and
        // out-of-channel / execution-place-change admin notifications.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/agents/{agent}/access-requests",
            post(routes::channel_access_requests::create_access_request),
        )
        .route(
            "/v1/workspaces/{ws}/channel-access-requests/{request}",
            get(routes::channel_access_requests::get_access_request),
        )
        .route(
            "/v1/workspaces/{ws}/channel-access-requests/{request}/decision",
            post(routes::channel_access_requests::decide_access_request),
        )
        .route(
            "/v1/workspaces/{ws}/channel-access-notifications",
            get(routes::channel_access_requests::list_notifications),
        )
        // B4.1 — the roster. Not a feature: without it every message, mention
        // and sidebar row is labelled with a uuid prefix (diff matrix D-1).
        // Swift serves the same handler at both paths (`RosterRoutes.swift:18-19`).
        .route("/v1/workspaces/{ws}/roster", get(routes::roster::roster))
        .route("/v1/workspaces/{ws}/members", get(routes::roster::roster))
        // B4.1 — the settings panel's first read (workspace name + the rename
        // endpoint's concurrency token).
        .route(
            "/v1/workspaces/{ws}",
            get(routes::workspaces::get).patch(routes::workspaces::rename),
        )
        // #1800 — operator-only bag. Not folded into GET /{ws}: that surface is
        // every member, and settings may later hold keys not every member may read.
        .route(
            "/v1/workspaces/{ws}/settings",
            get(routes::workspace_settings::get).patch(routes::workspace_settings::patch),
        )
        // #8164 (ADR-0201 증보 2026-12-22 KX): seat the default identity in a workspace that already
        // exists. Workspace owner/admin on a full app session only; absent from the agent and
        // developer-token route tables.
        .route(
            "/v1/workspaces/{ws}/default-identity",
            post(routes::default_identity::seat),
        )
        // ADR-0113 증보 2026-10-15 P-S1 (#3859) — the plugin registry's two
        // reads, official four only — and P3 (#3914), its four writes: install
        // and uninstall (workspace owner/admin), and the caller's own grant and
        // revoke of one scope (D2). The web 「앱 설치」 surface can switch on
        // once these are deployed (P-U1, #3860).
        .route("/v1/workspaces/{ws}/plugins", get(routes::plugins::list))
        .route(
            "/v1/workspaces/{ws}/plugins/{plugin}",
            get(routes::plugins::detail),
        )
        .route(
            "/v1/workspaces/{ws}/plugins/{plugin}/install",
            post(routes::plugins::install).delete(routes::plugins::uninstall),
        )
        .route(
            "/v1/workspaces/{ws}/plugins/{plugin}/grants",
            post(routes::plugins::grant),
        )
        .route(
            "/v1/workspaces/{ws}/plugins/{plugin}/grants/{scope}",
            delete(routes::plugins::revoke_grant),
        )
        // ADR-0161 D4 — self-leave. The higher-scoped sibling of channel leave:
        // ends the caller's whole workspace membership. The last owner is refused
        // (409) so a workspace is never orphaned.
        // #1873 — PATCH is the self display-name write (human only). Mounted on
        // the same path so `/me` stays the caller's own row; a body cannot name
        // another member.
        .route(
            "/v1/workspaces/{ws}/members/me",
            delete(routes::workspaces::leave).patch(routes::self_profile::rename_self),
        )
        // ADR-0113 증보 3 F8 (#4313) — which of the caller's own agents run the caller's apps,
        // and whether a message to each would be delivered right now. Human-only and
        // `/me`-addressed like the sidebar prefs below: the path is absent from the agent
        // allowlist (layer one) and the handler calls `require_human` (layer two).
        .route(
            "/v1/workspaces/{ws}/members/me/app-runtimes",
            get(routes::app_runtimes::list),
        )
        // #7092 (ADR-0162 증보 14 EN5 · ADR-0229 R87 · R88) — may I register an external connection
        // of my own here: one boolean. Human-only and `/me`-addressed like the read above.
        .route(
            "/v1/workspaces/{ws}/members/me/personal-external-registration",
            get(routes::hosted_agent_connections::personal_registration),
        )
        // ADR-0177 / #1932 — the caller's own sidebar organization (custom
        // sections + channel placement + stars). Human-only and member-owned:
        // `/me` is the entire addressing scheme, so no request can name another
        // member's layout. Separate path from the `/me` PATCH above because this
        // is a personal *preference* blob, not an identity field.
        .route(
            "/v1/workspaces/{ws}/members/me/sidebar-prefs",
            get(routes::sidebar_prefs::get).put(routes::sidebar_prefs::put),
        )
        // ADR-0239 D7 (#8125) — the agent the caller put on their button. The same two layers as the route below.
        .route(
            "/v1/workspaces/{ws}/members/me/main-agent",
            get(routes::main_agent::get).put(routes::main_agent::put),
        )
        // ADR-0174 증보 2026-11-30 S1~S4 · 증보 A S9 2 (#6667) — the caller's own synced
        // appearance document (closed values <= 16KB, optimistic baseRev CAS). Human app session
        // only twice over: absent from agent, developer-token, work-host, and narrow-push route
        // tables (layer 1), and every handler checks `require_human` + `FullPersonSession`
        // (layer 2). `/members/me` is the entire path; no route names another member.
        .route(
            "/v1/workspaces/{ws}/members/me/appearance",
            get(routes::member_appearance::get)
                .put(routes::member_appearance::put)
                .delete(routes::member_appearance::delete),
        )
        // ADR-0161 증보 (#3277) — member avatar. Write paths are `/members/me/…`
        // only (no `{member}` to name someone else); the read path serves any
        // member's avatar to any active workspace member.
        .route(
            "/v1/workspaces/{ws}/members/me/avatar/uploads",
            post(routes::member_avatar::create_upload),
        )
        .route(
            "/v1/workspaces/{ws}/members/me/avatar/{id}/complete",
            post(routes::member_avatar::complete),
        )
        .route(
            "/v1/workspaces/{ws}/members/me/avatar",
            delete(routes::member_avatar::remove),
        )
        .route(
            "/v1/workspaces/{ws}/members/{member}/avatar/content",
            get(routes::member_avatar::content),
        )
        // #1767 — self password change. Separate path from leave so a PATCH
        // cannot be read as a lifecycle mutation.
        .route(
            "/v1/workspaces/{ws}/members/me/password",
            patch(routes::password::change_own_password),
        )
        // #1767 — operator-issued reset token. Raw token in the 201 once;
        // operator delivers the /claim/<token> link out of band.
        .route(
            "/v1/workspaces/{ws}/members/{member}/password-reset",
            post(routes::password::issue_password_reset),
        )
        // ADR-0216 (#4660) — developer tokens. The first three paths take a person's session
        // only: the developer door's closed table does not list them, and each handler refuses
        // a developer token again. `…/dev-access/self` is the reverse — a developer token's own
        // whoami (L1) and logout (L2), the two rows of the table that live here; its template
        // must stay byte-identical to `momo_auth::dev_token::DEV_ROUTE_TABLE`.
        .route(
            "/v1/workspaces/{ws}/dev-access",
            get(routes::dev_access::policy).patch(routes::dev_access::update_policy),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/preview",
            post(routes::dev_access::preview_policy),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/credentials",
            get(routes::dev_access::list).post(routes::dev_access::issue),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/credentials/{id}",
            delete(routes::dev_access::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/credentials/{id}/calls",
            get(routes::dev_access::calls),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/credentials/revoke-member",
            post(routes::dev_access::revoke_member),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/self",
            get(routes::dev_access::whoami).delete(routes::dev_access::revoke_self),
        )
        // ADR-0216 D6 (나) / #4700 — the person's half of `oort login`: preview, approve (the
        // current password again) and deny a browser login request. Person-session only, like the
        // four routes above: not in the developer door's closed table (403 at the door), and each
        // handler refuses a developer token again. The unauthenticated half of the flow is the
        // OAuth authorization server below (`/v1/oauth/*`), which gained the built-in `oort-cli`
        // client and mounts nothing new.
        .route(
            "/v1/workspaces/{ws}/dev-access/authorization-requests/preview",
            get(routes::dev_login_oauth::preview),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/authorization-requests/approve",
            post(routes::dev_login_oauth::approve),
        )
        .route(
            "/v1/workspaces/{ws}/dev-access/authorization-requests/deny",
            post(routes::dev_login_oauth::deny),
        )
        // #1768 — ADR-0128 D2/D3. Role/status/ban mutations; leave `/me` stays
        // the more specific sibling registered above.
        .route(
            "/v1/workspaces/{ws}/members/{member}/role",
            patch(routes::member_lifecycle::change_workspace_role),
        )
        .route(
            "/v1/workspaces/{ws}/members/{member}/suspend",
            post(routes::member_lifecycle::suspend),
        )
        .route(
            "/v1/workspaces/{ws}/members/{member}/reinstate",
            post(routes::member_lifecycle::reinstate),
        )
        .route(
            "/v1/workspaces/{ws}/members/{member}",
            delete(routes::member_lifecycle::remove),
        )
        .route(
            "/v1/workspaces/{ws}/bans",
            get(routes::member_lifecycle::list_bans).post(routes::member_lifecycle::create_ban),
        )
        .route(
            "/v1/workspaces/{ws}/bans/{ban}",
            delete(routes::member_lifecycle::delete_ban),
        )
        // B4.2 — 설정 표면 (diff matrix D-3). Three authorization tiers sit in
        // this block and the grouping is deliberate:
        //
        //   * `/v1/provider/link[…]` and `POST /v1/workspaces` are
        //     INSTANCE-GLOBAL: one row (or one new tenant) that every workspace
        //     on this instance shares, so they take the MOMO-583 gate
        //     (`platform:read` or a listed instance operator).
        //   * `work-tier-policy` and the invite pair are
        //     PER-WORKSPACE rows under the uniform RLS policy, so a workspace
        //     owner/admin is the right authority.
        //   * `effort-table` and `quota-snapshots` are reads with no tenant row
        //     and no secret — any authenticated principal, and any active
        //     member, respectively.
        .route("/v1/workspaces", post(routes::workspaces::create))
        .route(
            "/v1/provider/link",
            get(routes::provider_link::get)
                .put(routes::provider_link::put)
                .delete(routes::provider_link::delete),
        )
        .route("/v1/provider/link/test", post(routes::provider_link::test))
        // #8099 — the same keys as one list, one at a time. The same operator gate.
        .route(
            "/v1/provider/keys",
            get(routes::provider_keys::list).post(routes::provider_keys::add),
        )
        .route(
            "/v1/provider/keys/order",
            put(routes::provider_keys::set_order),
        )
        .route(
            "/v1/provider/keys/check",
            post(routes::provider_keys::check),
        )
        .route(
            "/v1/provider/keys/{key}",
            put(routes::provider_keys::replace).delete(routes::provider_keys::remove),
        )
        // #3886 — 「한도·남은 크레딧」: operator-typed monthly budget + oort's
        // month-to-date spend ESTIMATE per company. Same operator gate.
        .route("/v1/provider/limits", get(routes::provider_limits::get))
        .route(
            "/v1/provider/limits/budget",
            put(routes::provider_limits::put_budget),
        )
        // #3009 — 「기본 AI」 team rows. Instance-global like `provider/link`,
        // so the same MOMO-583 operator gate on both verbs.
        .route(
            "/v1/provider/default-ai",
            get(routes::provider_default_ai::get).put(routes::provider_default_ai::put),
        )
        .route(
            "/v1/provider/link/chain",
            get(routes::provider_link::get_chain)
                .put(routes::provider_link::put_chain)
                .delete(routes::provider_link::delete_chain),
        )
        .route(
            "/v1/provider/effort-table",
            get(routes::provider_settings::get_effort_table),
        )
        .route(
            "/v1/provider/quota-snapshots",
            get(routes::provider_settings::get_quota_snapshots),
        )
        .route(
            "/v1/workspaces/{ws}/work-tier-policy",
            get(routes::work_tier_policy::get_workspace_default)
                .put(routes::work_tier_policy::put_workspace_default),
        )
        .route(
            "/v1/workspaces/{ws}/work-tier-policy/me",
            get(routes::work_tier_policy::get_member_override)
                .put(routes::work_tier_policy::put_member_override),
        )
        // ADR-0124 증보 1 — the caller's member-global notification rules (DND +
        // mention exception). A PER-WORKSPACE self-scoped row like
        // `work-tier-policy/me`: the member id is the credential's, never the
        // path's, so it takes an active-membership gate rather than the operator
        // one. The per-CHANNEL sibling is `channels/{ch}/notification-pref` above.
        .route(
            "/v1/workspaces/{ws}/notification-rules",
            get(routes::notification_rules::get)
                .put(routes::notification_rules::put)
                .patch(routes::notification_rules::patch),
        )
        // ADR-0120 부록 A (#3341) — which kinds of push the caller wants
        // (「작업 끝남」 on/off). Self-scoped exactly like the rules above.
        .route(
            "/v1/workspaces/{ws}/notification-rules/push-kinds",
            get(routes::notification_rules::get_push_kinds)
                .patch(routes::notification_rules::patch_push_kinds),
        )
        // ADR-0206 D11 (#4341) — 「왜 알림이 안 와요」. The caller's own blockers as closed
        // codes, and a test push to the caller's own devices that bypasses the push judgment.
        // Self-scoped (the member is the credential's) and human-only: the agent-bearer
        // allow-list does not list these paths, and each handler checks `require_human` again.
        .route(
            "/v1/workspaces/{ws}/notification-diagnostics",
            get(routes::notification_diagnostics::get),
        )
        .route(
            "/v1/workspaces/{ws}/notification-diagnostics/test",
            post(routes::notification_diagnostics::test),
        )
        // ADR-0206 D5·D13 (#4494 N3) — the caller's per-kind switches (kind × surface), sound
        // slots, work hours and phone delay, with the server's own `effective` evaluation. Self-scoped
        // (the member is the credential's) and human-only like the diagnostics above: the
        // agent-bearer allow-list does not list this path and each handler checks `require_human`.
        .route(
            "/v1/workspaces/{ws}/notification-prefs",
            get(routes::notification_prefs::get)
                .patch(routes::notification_prefs::patch)
                .layer(axum::extract::DefaultBodyLimit::max(
                    routes::notification_prefs::MAX_PATCH_BODY_BYTES,
                )),
        )
        // ADR-0196 / #3164 — team memory v2: digest + receipt reads and the
        // settings switches. Human-only; visibility and write authority are the
        // `mem_*` RLS policies (the transaction binds app.member_id).
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/memory/digests",
            get(routes::memory::list_digests),
        )
        .route(
            "/v1/workspaces/{ws}/memory/digests/{id}",
            get(routes::memory::get_digest),
        )
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}/memory-receipt",
            get(routes::memory::get_receipt),
        )
        // #3169 — 「기억해 둘게요」: an agent proposes, a person decides.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/memory/proposals",
            get(routes::memory::list_proposals),
        )
        .route(
            "/v1/workspaces/{ws}/memory/proposals/{id}/accept",
            post(routes::memory::accept_proposal),
        )
        .route(
            "/v1/workspaces/{ws}/memory/proposals/{id}/reject",
            post(routes::memory::reject_proposal),
        )
        .route(
            "/v1/workspaces/{ws}/memory/settings",
            get(routes::memory::get_settings).patch(routes::memory::patch_workspace_settings),
        )
        .route(
            "/v1/workspaces/{ws}/memory/settings/me",
            patch(routes::memory::patch_member_settings),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/memory/settings",
            patch(routes::memory::patch_channel_settings),
        )
        // #3212 — 팀 고지(무엇이 어느 제공자로 가는지)와 기억 초기화(owner/admin, 전량 영구 삭제).
        .route(
            "/v1/workspaces/{ws}/memory/notice",
            get(routes::memory::get_notice),
        )
        .route(
            "/v1/workspaces/{ws}/memory/reset",
            post(routes::memory::reset_memory),
        )
        // ADR-0196 D9 / D12 V4 / #3208 — the memory browser: item list + search, detail, evidence,
        // event ledger, edit (supersede) and forget (permanent delete). Human only, RLS decides.
        .route(
            "/v1/workspaces/{ws}/memory/items",
            get(routes::memory::list_items),
        )
        .route(
            "/v1/workspaces/{ws}/memory/items/{id}",
            get(routes::memory::get_item)
                .patch(routes::memory::edit_item)
                .delete(routes::memory::forget_item),
        )
        .route(
            "/v1/workspaces/{ws}/memory/items/{id}/evidence",
            get(routes::memory::get_item_evidence),
        )
        .route(
            "/v1/workspaces/{ws}/memory/items/{id}/events",
            get(routes::memory::get_item_events),
        )
        // #3172 M-2: a person can undo a consolidation event (merge / decision closing / decay) of an item they can read.
        .route(
            "/v1/workspaces/{ws}/memory/items/{id}/events/{event}/revert",
            post(routes::memory::revert_item_event),
        )
        // ADR-0175 / #1888 — personal message reminders. Human-only, owner
        // scoped, no outbox fan-out (v1 is a client poll).
        .route(
            "/v1/workspaces/{ws}/reminders",
            post(routes::reminders::create).get(routes::reminders::list),
        )
        .route(
            "/v1/workspaces/{ws}/reminders/{id}",
            patch(routes::reminders::update).delete(routes::reminders::delete),
        )
        // ADR-0208 / #4214 — scheduled messages: the server sends it itself at
        // `sendAtMs`. Human-only, owner scoped (an agent bearer is not on the allow-list).
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/scheduled-messages",
            post(routes::scheduled_messages::create)
                .route_layer(member_write(rate_limit::MemberWrite::ScheduledWrite)),
        )
        .route(
            "/v1/workspaces/{ws}/scheduled-messages",
            get(routes::scheduled_messages::list),
        )
        .route(
            "/v1/workspaces/{ws}/scheduled-messages/{id}",
            patch(routes::scheduled_messages::update)
                .route_layer(member_write(rate_limit::MemberWrite::ScheduledWrite))
                .delete(routes::scheduled_messages::delete),
        )
        // `send-now` is the canonical send, so it spends the send budget — not the schedule one.
        .route(
            "/v1/workspaces/{ws}/scheduled-messages/{id}/send-now",
            post(routes::scheduled_messages::send_now)
                .route_layer(member_write(rate_limit::MemberWrite::MessageSend)),
        )
        // ADR-0186 D1 — the action catalog an agent proposes from and a
        // person's palette merges in. Read-only: proposing is the Agent Port's
        // `oort_action_propose` and executing is the decision route.
        .route(
            "/v1/workspaces/{ws}/actions",
            get(routes::actions::list),
        )
        .route(
            "/v1/workspaces/{ws}/invites",
            get(routes::invites::list).post(routes::invites::create),
        )
        .route(
            "/v1/workspaces/{ws}/invites/redeem",
            post(routes::invites::redeem),
        )
        .route(
            "/v1/workspaces/{ws}/invites/{invite}",
            get(routes::invites::get_one).delete(routes::invites::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/invites/{invite}/revoke",
            post(routes::invites::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/invites/{invite}/regenerate",
            post(routes::invites::regenerate),
        )
        // B4 — the Centrifugo connection token (Swift mounts it protected too:
        // `AuthRoutes.addProtected`, :46-49).
        .route(
            "/v1/auth/realtime-token",
            post(routes::realtime::issue_token),
        )
        // #3121 — the notification extension's narrow token. Minted by the app
        // from its ordinary session; the extension's own token cannot reach it.
        .route(
            "/v1/auth/push-fetch-token",
            post(routes::push_fetch::issue),
        )
        // #3927 (ADR-0204 D6, 증보 7) — the lock screen's decision-and-reply token. Minted by
        // the app from its ordinary session; neither narrow token can reach it.
        .route(
            "/v1/auth/push-action-token",
            post(routes::push_action::issue),
        )
        // ADR-0180 — human issuer only. The phone redeem half is public (below).
        .route(
            "/v1/auth/device-link",
            post(routes::device_link::issue),
        )
        .route(
            "/v1/auth/device-link/{id}",
            get(routes::device_link::status),
        )
        .route(
            "/v1/auth/device-link/{id}/confirm-sas",
            post(routes::device_link::confirm_sas),
        )
        // ADR-0180 D5 / #2029 — linked-device list + disconnect. Distinct from
        // the push-token registry at `/v1/workspaces/{ws}/devices`.
        .route(
            "/v1/auth/devices",
            get(routes::device_link::list_devices),
        )
        .route(
            "/v1/auth/devices/{id}",
            delete(routes::device_link::revoke_device),
        )
        // ADR-0149 (SRV-T2) — 「작성 중」. The first surface on this server whose
        // handler does not go through Postgres, and the pair is what makes that
        // safe: the grant route does the ONE membership read (under RLS, with
        // the same predicate the subscribe proxy uses) and the signal route
        // verifies its result. Both are protected — 휘발 신호 is not a public
        // surface, and the credential is what binds a grant to its caller.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/typing/grant",
            post(routes::ephemeral::issue_grant),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/typing",
            post(routes::ephemeral::typing),
        )
        // Presence (ADR-0160, 프레즌스 6b). Declared status ③ is durable
        // (REST→PG→outbox), availability ② rides the same channel-scoped grant
        // the typing route mints and the same 휘발 rail beside it.
        .route(
            "/v1/workspaces/{ws}/presence",
            get(routes::presence::get_presence).put(routes::presence::set_presence),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/availability",
            post(routes::ephemeral::availability),
        )
        // messenger breadth (B1.2) — DM, read state, search. All three sit
        // behind the same credential gate as messages: there is no anonymous
        // read of a workspace's conversations.
        .route(
            "/v1/workspaces/{ws}/dms",
            get(routes::dms::list).post(routes::dms::open),
        )
        .route(
            "/v1/workspaces/{ws}/read-state",
            get(routes::read_state::list),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/read-state",
            // ADR-0216 증보 L13: a developer token's body carries `last_read_seq` only.
            put(routes::read_state::update).route_layer(axum::middleware::from_fn(
                routes::read_state::dev_read_state_body_gate,
            )),
        )
        // presence heartbeat (ADR-0204 증보 3, #4018): "I have this channel on screen".
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/viewing",
            put(routes::viewing::touch),
        )
        // activity heartbeat (ADR-0206 D4, #4497): "a web or desktop client of mine is in use". Human-only
        // twice over (absent from `required_agent_scope`, `require_human` first); no body, no member id,
        // no read API: the owner is the bearer.
        .route(
            "/v1/workspaces/{ws}/presence/activity",
            put(routes::presence_activity::touch),
        )
        // DM closure (ADR-0177 증보 D7, #4227): the caller's own "I closed this DM" watermark.
        // Human-only twice over — the path is absent from `required_agent_scope` and the handlers
        // `require_human` first. The owner is the bearer; there is no member in the request. No event
        // (D10): other devices converge on the next `GET read-state`.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/closure",
            put(routes::dm_closure::put).delete(routes::dm_closure::delete),
        )
        // 1:1 「대화 나가기」 (ADR-0177 증보 2026-11-14 D16, #5822): the caller's own read floor.
        // Human-only twice over, exactly like the closure route (absent from `required_agent_scope`,
        // `require_human` first). No DELETE: the floor is never lowered through the API.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/dm-leave",
            put(routes::dm_leave::put),
        )
        // inbox (ADR-0199, #3681): the member's own "to me" list. Humans only;
        // the member is the bearer, never a request field.
        .route("/v1/workspaces/{ws}/inbox", get(routes::inbox::list))
        .route(
            "/v1/workspaces/{ws}/inbox/read-all",
            post(routes::inbox::read_all),
        )
        .route(
            "/v1/workspaces/{ws}/inbox/{item}/read",
            // ADR-0216 증보 L14: a developer token sends the path and nothing else.
            put(routes::inbox::read_item).route_layer(axum::middleware::from_fn(
                dev_credential::dev_path_only_gate,
            )),
        )
        // #6677 (ADR-0208 D10 증보 후속 ②): per-member message search budget ahead of query/cursor
        // parsing and Postgres (`RATE_LIMIT_MESSAGE_SEARCH_PER_MEMBER`, default 30/60s).
        .route(
            "/v1/workspaces/{ws}/search/messages",
            get(routes::search::messages)
                .route_layer(member_write(rate_limit::MemberWrite::MessageSearch)),
        )
        // APNs devices (ADR-0120 D4, P2). Workspace-scoped like every other
        // tenant-data surface: `device`/`push_token` carry a NOT NULL
        // workspace_id under FORCE RLS, so registration keeps the same guard
        // and RLS path as the rest of the router.
        .route(
            "/v1/workspaces/{ws}/devices",
            post(routes::devices::register).get(routes::devices::list),
        )
        .route(
            "/v1/workspaces/{ws}/devices/{device}",
            delete(routes::devices::revoke),
        )
        // A person's device signing keys (ADR-0146 개정 2026-09-28, #3022).
        .route(
            "/v1/workspaces/{ws}/device-keys",
            post(routes::device_keys::register).get(routes::device_keys::list),
        )
        // What a device signs against (#3023): the instance id and the clock.
        .route(
            "/v1/workspaces/{ws}/device-keys/signing-context",
            get(routes::device_keys::signing_context),
        )
        .route(
            "/v1/workspaces/{ws}/device-keys/{key}/endorsement",
            post(routes::device_keys::endorse),
        )
        .route(
            "/v1/workspaces/{ws}/device-keys/{key}/revocation",
            post(routes::device_keys::revoke),
        )
        // work hosts (ADR-0125 registry)
        .route(
            "/v1/workspaces/{ws}/work-hosts",
            post(routes::work_hosts::register).get(routes::work_hosts::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-hosts/{host}",
            delete(routes::work_hosts::revoke),
        )
        // #1114: the daemon's queue. Protected like its Swift twin
        // (`addProtected` :97-100) — the credential is a `MomoHost` signature,
        // which `auth::require_principal` now resolves to a `WorkHost`
        // principal, so this route needs no mounting of its own.
        .route(
            "/v1/workspaces/{ws}/work-hosts/{host}/pending-controls",
            get(routes::work_hosts::pending_controls),
        )
        // cloud hosts (ADR-0142 BYOC + ADR-0136 D1-A managed acquisition).
        // Both end at the same row and the same public `register`; only the
        // managed one calls a provider, and it can only do so on an instance the
        // operator handed a provisioner (ADR-0156 D4-④).
        .route(
            "/v1/workspaces/{ws}/work-hosts/byoc/enrollments",
            post(routes::cloud_hosts::enroll),
        )
        .route(
            "/v1/workspaces/{ws}/work-hosts/cloud",
            post(routes::cloud_hosts::provision),
        )
        .route(
            "/v1/workspaces/{ws}/work-hosts/cloud/{provision}",
            get(routes::cloud_hosts::get_cloud_host),
        )
        // work sessions (ADR-0114 ledger + ADR-0140 billing)
        .route(
            "/v1/workspaces/{ws}/work-sessions",
            post(routes::work_sessions::create).get(routes::work_sessions::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}",
            patch(routes::work_sessions::end),
        )
        // #3322 (#2863 server half): the team board's reads. Human bearer only,
        // filtered to the viewer's home channels in SQL; a literal segment beats
        // `{session}` in the router, so `shared` is never parsed as an id.
        .route(
            "/v1/workspaces/{ws}/work-sessions/shared",
            get(routes::work_board::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/shared",
            get(routes::work_board::get_one),
        )
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/resume",
            post(routes::work_sessions::resume),
        )
        // #2862 (ADR-0194 D4): a shared local session's S1 payload. Host-signed
        // only — a human bearer is refused in the handler, and the path is on the
        // signed allow-list (`work_host_auth::is_allowed_signed_path`).
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/share",
            patch(routes::work_session_share::share),
        )
        // ADR-0188 D5 (#3000): the session owner's permission decision.
        // Human bearer only — never on the signed host allow-list, and absent
        // from `momo_auth::required_agent_scope`.
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/permission-decisions",
            post(routes::work_permissions::decide),
        )
        // #3118 (ADR-0188 D5): the owner's read of one request's preview.
        // Same boundary: human bearer only, never host-signable, absent from
        // `momo_auth::required_agent_scope`.
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/permission-requests/{request}",
            get(routes::work_permissions::preview),
        )
        // ADR-0146 개정 D-5b (#3027): the owner's signed instruction. Same
        // boundary as the decision route: human bearer only, never signable
        // by a host, absent from `momo_auth::required_agent_scope`.
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/instructions",
            post(routes::work_instructions::send),
        )
        // ADR-0198 N4 (#3628): the owner's stop. Human bearer only, unsigned
        // (`kill` never is), absent from `momo_auth::required_agent_scope` and
        // from the signed-host allow-list. Writes a `kill` work_control.
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/kill",
            post(routes::work_kill::kill),
        )
        // ADR-0198 D4 (#3570, T5): the owner's signed NEW-work spawn onto their
        // own Mac. Human bearer only — never signable by a host, absent from
        // `momo_auth::required_agent_scope`. Writes a work_control, not a message.
        .route(
            "/v1/workspaces/{ws}/work-spawns",
            post(routes::work_spawns::spawn),
        )
        // work controls — the host-control ledger (#1114, ADR-0114 D4/D5)
        .route(
            "/v1/workspaces/{ws}/work-controls",
            post(routes::work_controls::create),
        )
        .route(
            "/v1/workspaces/{ws}/work-controls/{control}/ack",
            post(routes::work_controls::acknowledge),
        )
        .route(
            "/v1/workspaces/{ws}/work-auto-approvals",
            get(routes::work_controls::list_auto_approvals),
        )
        .route(
            "/v1/workspaces/{ws}/work-auto-approvals/{tool}",
            put(routes::work_controls::enable_auto_approve)
                .delete(routes::work_controls::disable_auto_approve),
        )
        // #1777: daemon-boot catalog. GET only — Swift CRUD stays unported.
        .route(
            "/v1/workspaces/{ws}/work-tool-profiles",
            get(routes::work_tool_profiles::list),
        )
        // reattach + replay (ADR-0139)
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/reattach",
            get(routes::reattach::reattach),
        )
        // terminal attach capability (ADR-0125 D10 / ADR-0126 D1)
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/terminal-attach",
            post(routes::terminal_attach::issue),
        )
        // display attach capability (ADR-0165 / LIVE-1). The issue half is a
        // human asking to watch, so it sits behind the bearer middleware beside
        // its PTY twin. The publish half is a **daemon** telling the ledger which
        // screen it serves — protected like `…/pending-controls`, because
        // `auth::require_principal` resolves a `MomoHost` authorization into a
        // `WorkHost` principal and the route therefore needs no mounting of its
        // own. It is the first work-session write this server accepts from a
        // signed host, and it is deliberately narrow: two columns, one session,
        // and a signer pinned to that session's host inside the handler.
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/display-attach",
            post(routes::display_attach::issue),
        )
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/display-binding",
            post(routes::display_attach::publish_binding),
        )
        // The 반환 half of ADR-0004 증보 3 (LIVE-3). DELETE because what is
        // addressed is the open control window and the act is ending it — which
        // also gives a return the retry semantics it needs, since deleting
        // something already gone is success.
        .route(
            "/v1/workspaces/{ws}/work-sessions/{session}/display-control",
            delete(routes::display_attach::return_control),
        )
        // paid credit
        .route(
            "/v1/admin/workspaces/{ws}/credits/topups",
            post(routes::credits::topup),
        )
        // agent runs (B2.6) — creation is human-only; the gateway callbacks below
        // are the agent/gateway half of the same run's life.
        //
        // #1223 mounted the `GET` beside the `POST`. Until it did, this path was
        // POST-only, so a read answered **405** rather than 404 — which is why
        // the client's absence judgement has to read 405 as "not here" at all
        // (`features/capabilities/serverSurfaces.ts`). Writing the pair on one
        // `.route()` is the shape that keeps them from drifting apart.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/agent-runs",
            post(routes::agent_runs::create).get(routes::agent_runs::list),
        )
        // ADR-0200 D1/D2/D3 (#3741): the server's own answer to "what is this run
        // doing" — derived phase, lease state, queue position — and the run event
        // ledger. Beside, not instead of, the legacy list above.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/agent-runs/progress",
            get(routes::agent_runs::progress),
        )
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}/events",
            get(routes::agent_runs::events),
        )
        // The other two reads of the same record (#1223): one agent's
        // workspace-global history (MOMO-653 — bounded summaries, joined to the
        // reader's own channel membership) and one run in full.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/liveness",
            get(routes::hosted_agent_connections::agent_liveness),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/runs",
            get(routes::agent_runs::list_by_agent),
        )
        // ADR-0200 증보 2026-10-15 R1 (#3847): "running now" across the
        // channels the reader is a member of, with per-agent concurrency. The
        // collection path, not a channel's — there is still no workspace-wide
        // queue: rows are the reader's rooms, other rooms are a count only.
        .route(
            "/v1/workspaces/{ws}/agent-runs",
            get(routes::agent_runs::active),
        )
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}",
            get(routes::agent_runs::detail),
        )
        // goal SRV-C2 — the other end of that life, and the one that was
        // missing: a person's "멈춰라". Human-only like creation, but authorized
        // by **channel membership** rather than ownership (ADR-0132 D1), because
        // an agent looping in a room is the room's problem to end.
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}/cancel",
            post(routes::agent_runs::cancel),
        )
        // ADR-0162 증보 27 (#8092): the same call, announced to its agent once more.
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}/recall",
            post(routes::agent_recall::recall),
        )
        // B5.2 — "에이전트 초대". There is no bot to install: an agent is a
        // `member` with `kind='agent'`, so creating one puts it in the roster
        // beside the humans and makes it mentionable as soon as it is added to a
        // channel. The profile read is the minimum a hub UI consumes.
        // #3396 (ADR-0147 증보 2026-10-03) — 개인 API 키(소유자 있는 BYOK). 발급·전체 목록은
        // 워크스페이스 관리자, `mine`은 본인, 회수는 관리자 또는 키의 소유자. 키는 쓰기 전용.
        .route(
            "/v1/workspaces/{ws}/personal-keys",
            post(routes::personal_links::issue).get(routes::personal_links::list),
        )
        .route(
            "/v1/workspaces/{ws}/personal-keys/mine",
            get(routes::personal_links::list_mine),
        )
        .route(
            "/v1/workspaces/{ws}/personal-keys/{key}/revoke",
            post(routes::personal_links::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/personal-keys/{key}/agent",
            post(routes::personal_links::create_agent),
        )
        // #6484 (ADR-0228 D5 · 로3) — 역할별 금고 상태 읽기 전용 조회.
        // 설치 운영자 · 공간 주인/관리자 · 멤버 본인이 같은 조회로 자기 권한 범위만 읽고,
        // 조회 중 복호 · 외부 HTTP · DB 쓰기는 0회.
        .route(
            "/v1/workspaces/{ws}/vault/status",
            get(routes::vault_status::get),
        )
        // #6510 (ADR-0147 증보 2026-12-02 D1 · 로18 ①) — 키마다 선택 금액 한도와 이 공간의
        // 기간 쓰임 어림액. 사람 전체 앱 세션 + 해당 공간 권한만 허용(설치 운영자 자격 단독 거절).
        .route(
            "/v1/workspaces/{ws}/model-key-limits",
            get(routes::model_key_limits::list),
        )
        .route(
            "/v1/workspaces/{ws}/model-key-limits/{key_ref_id}",
            put(routes::model_key_limits::put),
        )
        // #7737 (ADR-0147 증보 D1 · D2 「로18 · 공간 전체 월 상한」) — 공간 전체 팀 키 월 상한.
        // 해당 공간의 활성 주인 · 관리자(사람 전체 앱 세션)만 읽고 바꾼다.
        .route(
            "/v1/workspaces/{ws}/model-key-monthly-cap",
            get(routes::model_key_limits::get_workspace_cap)
                .put(routes::model_key_limits::put_workspace_cap),
        )
        // #7792 (ADR-0147 389·444·538줄 · ADR-0228 281줄 · 로18-2-후속) — 불명 4건 정지·알림 조회와
        // 권한자 확인 해제(팀 키=공간 주인·관리자, 개인 키=키 주인; 잔액 변화 0 · 재전송 0).
        .route(
            "/v1/workspaces/{ws}/model-key-unknown-holds",
            get(routes::model_key_limits::list_unknown_holds),
        )
        .route(
            "/v1/workspaces/{ws}/model-key-unknown-holds/{hold_id}/confirm",
            post(routes::model_key_limits::confirm_unknown_hold),
        )
        // #7995 (#7701 · #7252 · ADR-0147 389·392·535–540줄) — 미결 불명 시도 조회와
        // 청구 근거 기반 건별 정산(model_key_ledger_close_unknown 연결; 정지 해제는 따로 유지).
        .route(
            "/v1/workspaces/{ws}/model-key-unknown-attempts",
            get(routes::model_key_limits::list_unknown_attempts),
        )
        .route(
            "/v1/workspaces/{ws}/model-key-unknown-attempts/{attempt_id}/close",
            post(routes::model_key_limits::close_unknown_attempt),
        )
        // #7757 (ADR-0228 D3 · 로9 구독 차례) — 팀 구독 차례 정책 · 로그인 재연결 · 관리자 알림.
        .route(
            "/v1/workspaces/{ws}/team-subscription-turns/policy",
            get(routes::team_subscription_turns::get_policy)
                .put(routes::team_subscription_turns::put_policy),
        )
        .route(
            "/v1/workspaces/{ws}/team-subscription-turns/logins/reconnect",
            post(routes::team_subscription_turns::reconnect_login),
        )
        .route(
            "/v1/workspaces/{ws}/team-subscription-turns/notifications",
            get(routes::team_subscription_turns::list_notifications),
        )
        // #7794 (ADR-0228 D3/D4 발1 · ADR-0229 R36) — 공간별 팀 키 등록 · 조회 · 용도 전환 · 회수.
        .route(
            "/v1/workspaces/{ws}/team-keys",
            get(routes::workspace_team_keys::list).post(routes::workspace_team_keys::create),
        )
        .route(
            "/v1/workspaces/{ws}/team-keys/{key_id}",
            patch(routes::workspace_team_keys::update),
        )
        .route(
            "/v1/workspaces/{ws}/team-keys/{key_id}/revoke",
            post(routes::workspace_team_keys::revoke),
        )
        // #3500 (ADR-0197 M1) — 개인 클라우드 박스 수명주기. 기본 닫힘(MOMO_CLOUD_BOX_ENABLED).
        // 만들기·켜기·계속 켜 둠은 박스 주인만, 정지·삭제·전체 목록은 주인 또는 워크스페이스 관리자.
        .route(
            "/v1/workspaces/{ws}/cloud-boxes",
            post(routes::cloud_boxes::create).get(routes::cloud_boxes::list),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-boxes/mine",
            get(routes::cloud_boxes::mine),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-boxes/{box}/start",
            post(routes::cloud_boxes::start),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-boxes/{box}/stop",
            post(routes::cloud_boxes::stop),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-boxes/{box}/delete",
            post(routes::cloud_boxes::delete),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-boxes/{box}/keep-awake",
            post(routes::cloud_boxes::keep_awake),
        )
        // #6066 (ADR-0222 원장-1) — 작업 원장: 번호로 부르는 작업. 사람만 만들고, 닫기·담당자 바꾸기는
        // 앱에서는 담당자 본인과 관리자만. 개발자 연결은 목록·조회·생성·본인 닫기만 연다(ADR-0216 D19).
        .route(
            "/v1/workspaces/{ws}/work-items",
            post(routes::work_items::create)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemCreate))
                .get(routes::work_items::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}",
            patch(routes::work_items::update)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit))
                .merge(get(routes::work_items::get_one).route_layer(axum::middleware::from_fn(
                    dev_credential::dev_path_only_gate,
                ))),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/close",
            post(routes::work_items::close),
        )
        // #8080 (ADR-0222 증보 2026-12-22 K5) — 담당 본인의 개발자 연결만 부르는 진행 보고. 앱 세션 · 에이전트는 거절한다.
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/report",
            post(routes::work_item_reports::report),
        )
        // ADR-0236 D8 — 내 도구가 남긴 한 줄을 내가 앱에서 지운다(비밀이 적혔을 때). 연결 · 에이전트 표에는 줄이 없다.
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/tool-reports/{line}",
            delete(routes::work_item_reports::remove_line)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/assignee",
            put(routes::work_items::set_assignee),
        )
        // #6070 (ADR-0222 원장-2) — 작업 진행 기록 · run 원장 병합 읽기(사람 앱 세션만) · 쓰기(사람 앱 세션 또는 진행/lease 보유 에이전트).
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/events",
            get(routes::work_item_events::list_events).post(routes::work_item_events::append_event),
        )
        // #7265 (ADR-0222 데이터 계약 「링크」) — 업무 링크: 읽기 · 확인은 사람 앱 세션만, 붙이기 · 떼기는 사람 앱
        // 세션 또는 그 업무의 진행 에이전트. 상태 출처 external 은 서명된 GitHub 수신만 쓴다(테이블 트리거).
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/links",
            get(routes::work_item_links::list).post(routes::work_item_links::attach),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/links/{link}",
            delete(routes::work_item_links::detach),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/links/{link}/confirm",
            post(routes::work_item_links::confirm),
        )
        // #7263 (ADR-0222 증보 2026-12-14 H2) — 함께하는 사람 · 에이전트 더하기 · 빼기(사람 앱 세션만, 집 채널의
        // 활성 비게스트 사람). 에이전트를 더하면 서버가 그 사람 이름으로 부르는 틀 글을 쓴다. 에이전트 · 개발자
        // 토큰 · 서명 호스트 표에는 줄이 없다.
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/participants",
            // Adding an agent sends a message in the caller's name, so it spends the send budget.
            post(routes::work_item_participants::add)
                .route_layer(member_write(rate_limit::MemberWrite::MessageSend))
                .get(routes::work_item_participants::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/participants/{member}",
            delete(routes::work_item_participants::remove),
        )
        // #8191 (ADR-0236 WV-3a) — 단계 줄 · 확인 · 앞 업무 · 제안 받기 · 쪽지 가리기. 앱의 사람 세션만: 에이전트 ·
        // 개발자 토큰 · 서명 호스트 표에는 줄이 없다. 프로젝트 업무에만 있고 채널 업무는 409.
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/steps",
            get(routes::work_item_steps::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/steps/{step}/redact",
            post(routes::work_item_steps::redact)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/steps/{step}/release",
            post(routes::work_item_steps::release)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        // #8191 (ADR-0236 WV-3b) — 프로젝트로 좁힌 개발자 연결만: 단계를 쥐고 넘긴다. 앱 세션 · 에이전트는 거절한다.
        .route(
            "/v1/workspaces/{ws}/work-items/take",
            post(routes::work_item_take::take),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/hand-off",
            post(routes::work_item_take::hand_off),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/confirm",
            post(routes::work_item_steps::confirm)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/next",
            post(routes::work_item_steps::next)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/move",
            post(routes::work_item_steps::move_to)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/stages/{stage}",
            put(routes::work_item_steps::choose_handler)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/needs/{other}",
            put(routes::work_item_steps::add_need)
                .delete(routes::work_item_steps::remove_need)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/assignee/accept",
            post(routes::work_item_steps::accept_assignment)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/transfer",
            post(routes::work_item_transfer::transfer)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/transferred-work-items",
            get(routes::work_item_transfer::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/accept",
            post(routes::work_item_steps::accept)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        // #8123 (ADR-0236 WV-2a) — 프로젝트 · 멤버 · 단계 · 묶음. 앱의 사람 세션만: 에이전트 · 개발자 토큰 · 서명 호스트
        // 표에는 줄이 없다. 스위치(MOMO_PROJECTS_ENABLED)가 꺼져 있으면 모두 404.
        .route(
            "/v1/workspaces/{ws}/projects",
            post(routes::projects::create)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemCreate))
                .get(routes::projects::list),
        )
        .route(
            "/v1/workspaces/{ws}/projects/leaderless",
            get(routes::projects::list_leaderless),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}",
            patch(routes::projects::update)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit))
                .get(routes::projects::get_one),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/news-channel",
            put(routes::projects::set_news_channel)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/project-news/lookup",
            post(routes::project_news::lookup),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/lead",
            post(routes::projects::restore_lead)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/members",
            post(routes::projects::add_member)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/members/{member}",
            patch(routes::projects::update_member)
                .delete(routes::projects::remove_member)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/stages",
            post(routes::projects::create_stage)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/stages/{stage}",
            patch(routes::projects::update_stage)
                .delete(routes::projects::remove_stage)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/stages/{stage}/impact",
            get(routes::projects::stage_impact),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/milestones",
            post(routes::projects::create_milestone)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        .route(
            "/v1/workspaces/{ws}/projects/{project}/milestones/{milestone}",
            patch(routes::projects::update_milestone)
                .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
        )
        // #6499 (ADR-0222 증보 F1 · ADR-0229 R61·R62·R71) — 담당자가 공간을 떠난 열린 일감의 인계 대기와
        // 홈 채널 관리자 개별 알림 읽기(사람 앱 세션만, 열 때마다 홈 채널 멤버십 재확인).
        .route(
            "/v1/workspaces/{ws}/work-item-handoffs",
            get(routes::work_item_handoffs::list_handoffs),
        )
        .route(
            "/v1/workspaces/{ws}/work-item-handoffs/notifications",
            get(routes::work_item_handoffs::list_notifications),
        )
        // #6651 (ADR-0229 D1-3 · R06) — 관리자가 남의 개인 에이전트를 멈추거나 내보낼 때
        // 주인에게 남긴 알림 한 줄 조회(본인 수신자 고정 바인딩).
        .route(
            "/v1/workspaces/{ws}/agent-owner-notifications",
            get(routes::agent_owner_notifications::list),
        )
        // #8079 (ADR-0162 증보 18 IV7) — 받은 사람 본인의 읽음.
        .route(
            "/v1/workspaces/{ws}/agent-owner-notifications/{notification}/read",
            post(routes::agent_owner_notifications::mark_read),
        )
        // #3505 (ADR-0197 M2) — 런너 등록·회전·폐기. 인스턴스 운영자만(D2 역할 분리). 런너가 쓰는
        // claim/complete/boxes 는 이 라우터가 아니라 아래 공개 라우터에 있다(런너 자격 하나만 받는다).
        .route(
            "/v1/workspaces/{ws}/cloud-box-runners",
            post(routes::cloud_box_runner::register).get(routes::cloud_box_runner::list),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-box-runners/{runner}/rotate",
            post(routes::cloud_box_runner::rotate),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-box-runners/{runner}/revoke",
            post(routes::cloud_box_runner::revoke),
        )
        .route("/v1/workspaces/{ws}/agents", post(routes::agents::create))
        // HAP-E1 — human owner/admin lifecycle for generic per-agent bearer
        // credentials. Hosted-connection credentials will be connection-managed
        // by HAP-E3 through the typed policy seam in momo-auth.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/credentials",
            post(routes::agent_credentials::create).get(routes::agent_credentials::list),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/credentials/{credential}/revoke",
            post(routes::agent_credentials::revoke),
        )
        // #3392 AIH-2 (ADR-0193 증보 2026-10-03) — 로그인 직후 대행 등록. Owner/admin
        // only, idempotent per (caller, harness, device), kill-switch aware.
        .route(
            "/v1/workspaces/{ws}/subscription-agents/register",
            post(routes::subscription_agents::register),
        )
        // #3591 P2 (ADR-0198 증보 1 D7) — 개인 에이전트 켜기·끄기. 호출자 본인의
        // 하네스만(소유자 id는 요청 필드가 아니다), 서버는 토큰을 갖지 않는다.
        .route(
            "/v1/workspaces/{ws}/personal-agents",
            post(routes::personal_agents::enable).get(routes::personal_agents::list),
        )
        .route(
            "/v1/workspaces/{ws}/personal-agents/{agent}/disable",
            post(routes::personal_agents::disable),
        )
        .route(
            "/v1/workspaces/{ws}/personal-agents/{agent}/teammate-calls",
            get(routes::personal_agents::read_teammate_calls)
                .put(routes::personal_agents::put_teammate_calls),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections",
            post(routes::hosted_agent_connections::create)
                .get(routes::hosted_agent_connections::list),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}",
            get(routes::hosted_agent_connections::get),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/pairing-challenge/regenerate",
            post(routes::hosted_agent_connections::regenerate),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/confirm",
            post(routes::hosted_agent_connections::confirm),
        )
        // #6760 (ADR-0193 D19 증보 T1 · ADR-0229 R89) — a personal external connection's
        // per-channel teammate-call value; its owner alone sets it.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/channels/{channel}/teammate-call",
            put(routes::hosted_agent_connections::put_teammate_call),
        )
        // #6760 fix2 (ADR-0193 D19 증보 T1) — the per-channel teammate-call values of the
        // personal external connections seated in a channel, for a person who reads it now.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/teammate-calls",
            get(routes::hosted_agent_connections::get_channel_teammate_calls),
        )
        // #6976 (ADR-0193 D19 증보 T1) — the owner's own view: every channel the connection is
        // seated in and its value; anyone else gets the missing-connection answer.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/teammate-calls",
            get(routes::hosted_agent_connections::get_connection_teammate_calls),
        )
        // #6760 (ADR-0162 증보 13 PX2 · ADR-0229 R91 · R92) — the owner requests a seat; today's
        // channel approver (a workspace admin in that channel, never the owner) decides it.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests",
            post(routes::hosted_agent_connections::request_seat)
                .get(routes::hosted_agent_connections::list_own_seat_requests),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-seat-requests/{request}/decision",
            post(routes::hosted_agent_connections::decide_seat_request),
        )
        // #6760 (ADR-0193 D19 증보 T3 · ADR-0229 R90) — the owner forwards (or not) a teammate's
        // 「확인 뒤 전달」 request; only a forward makes the one job.
        .route(
            "/v1/workspaces/{ws}/teammate-forwards/{forward}/decision",
            post(routes::hosted_agent_connections::decide_teammate_forward),
        )
        // HAP-E6 — the disconnect lifecycle. `disconnect` is the atomic start
        // (revoke + pause + suppress + `cleanup_pending` + manifest seed);
        // `disconnect/complete` is the terminal transition, refused while any
        // required artifact is unresolved; the acknowledge route is the manual
        // half of cleanup confirmation.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/disconnect",
            post(routes::hosted_agent_connections::disconnect),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/disconnect/complete",
            post(routes::hosted_agent_connections::complete_disconnect),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/cleanup-artifacts/{artifact}/acknowledge",
            post(routes::hosted_agent_connections::acknowledge_cleanup_artifact),
        )
        // ADR-0162 증보 2 (#2915) — the owner's per-DM approval list, and
        // what a DM member's next message would do (the composer hint).
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/dm-approvals",
            get(routes::hosted_dm_approvals::list),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/dm-approvals/{channel}",
            put(routes::hosted_dm_approvals::approve)
                .delete(routes::hosted_dm_approvals::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{channel}/agent-dm-delivery",
            get(routes::hosted_dm_approvals::dm_delivery),
        )
        // ADR-0171 — doorbell register/unregister. Mounted unconditionally so
        // the router shape does not leak the gate; handlers answer empty 404
        // when MOMO_DOORBELL_ENABLED is not the exact word `true`.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/doorbell",
            put(routes::hosted_agent_doorbell::register)
                .delete(routes::hosted_agent_doorbell::unregister),
        )
        // ADR-0200 D4 (#3743): ring it now. Same gate as the registration beside it.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/doorbell/ring",
            post(routes::hosted_agent_doorbell::ring),
        )
        // ADR-0162 증보 22 (#8092): end the connection's wake address. Works while the switch is off too.
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/wake-address",
            delete(routes::agent_wake::end),
        )
        // ADR-0162 증보 12 EV8 · EV10 (#6767): the workspace event switch and a connection's
        // signal status. Admin only (a personal agent's signal status: its owner only, #6651);
        // the door itself lives on the Agent Port.
        .route(
            "/v1/workspaces/{ws}/agent-port-events",
            get(routes::agent_port_events::get_switch).put(routes::agent_port_events::put_switch),
        )
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/event-signal",
            get(routes::agent_port_events::get_signal_status),
        )
        // B5.3a completes the pair: B5.2 could read a profile and respect
        // `paused`, but nothing could write either — an agent's behaviour was
        // fixed at birth and the only way to stop one was to remove it from
        // every channel. `allowed-models` is the picker's vocabulary and the
        // only agent read a plain member may make.
        // ADR-0186 증보 V4 — rename an agent. Human only (owner or admin); absent
        // from the agent-route allow-list, so an agent bearer cannot reach it.
        // #7659 (ADR-0229 D1-2 · ADR-0198 증보 3 D8) — list and jointly confirm
        // pending legacy agent classifications. Full human app session only;
        // absent from agent, dev-token, and work-host allow-lists.
        // ADR-0240 D1 (#8158) — which agents have come back with a picture. In no agent, developer-token, signed-host or
        // push route table; the handler asks for FullPersonSession too.
        .route(
            "/v1/workspaces/{ws}/agents/makers",
            get(routes::makers::list),
        )
        .route(
            "/v1/workspaces/{ws}/agents/pending-classifications",
            get(routes::agent_classification::list_pending),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/classification-confirmations",
            post(routes::agent_classification::confirm),
        )
        // #7756 (ADR-0229 D1-4 · R13~R15 · D3) & #7787 (R16 · ADR-0198 D9) —
        // personal-to-team agent promotion, team transfer, revert to personal, and
        // former-owner personal connection detach. Full human app session only.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/promotion-proposals",
            post(routes::agent_promotion::propose),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{proposal}/decisions",
            post(routes::agent_promotion::decide),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/transfer-to-team",
            post(routes::agent_promotion::transfer_to_team),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/revert-to-personal",
            post(routes::agent_promotion::revert_to_personal),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/personal-connections/detach",
            post(routes::agent_promotion::detach_personal_connections),
        )
        .route(
            "/v1/workspaces/{ws}/agent-ownership-notifications",
            get(routes::agent_promotion::list_ownership_notifications),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}",
            patch(routes::agents::rename),
        )
        // ADR-0162 증보 28 (#8092) — what an agent is, and its picture, by whoever may rename it. A person's app session only.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/product",
            put(routes::agent_face::put_product),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/avatar/uploads",
            post(routes::member_avatar::create_agent_upload),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/avatar/{id}/complete",
            post(routes::member_avatar::complete_agent),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/avatar",
            delete(routes::member_avatar::remove_agent),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/profile",
            get(routes::agents::get_profile).put(routes::agents::put_profile),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/pause",
            put(routes::agents::put_pause),
        )
        // #7658 (ADR-0229 D1-8 · R17 · R18 · D3) — team agent rest/wake/archive/restore.
        // Full human app session only; archive & restore are behind `team_agent_archive_enabled`
        // (`MOMO_TEAM_AGENT_ARCHIVE_ENABLED`, default off). Absent from agent and dev allow-lists.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/rest",
            post(routes::team_agent_lifecycle::rest),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/wake",
            post(routes::team_agent_lifecycle::wake),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/archive",
            post(routes::team_agent_lifecycle::archive),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/restore",
            post(routes::team_agent_lifecycle::restore),
        )
        // #3883 (ADR-0203) — the co-hosted Hermes: status (no network), probe
        // (two fixed GETs at the operator-declared host) and the one-click connect.
        // Instance operator only; absent from the agent-route allow-list.
        .route(
            "/v1/workspaces/{ws}/cohosted-agent",
            get(routes::cohosted_agent::status),
        )
        .route(
            "/v1/workspaces/{ws}/cohosted-agent/probe",
            post(routes::cohosted_agent::probe),
        )
        .route(
            "/v1/workspaces/{ws}/cohosted-agent/connect",
            post(routes::cohosted_agent::connect),
        )
        // #4143 (ADR-0203 증보 2026-10-20) — which provider + model the co-hosted
        // Hermes answers on. Instance operator only, both verbs.
        .route(
            "/v1/workspaces/{ws}/cohosted-agent/models",
            get(routes::cohosted_agent::models),
        )
        .route(
            "/v1/workspaces/{ws}/cohosted-agent/model",
            put(routes::cohosted_agent::put_model),
        )
        // #7702 (ADR-0228 D2 · ADR-0229 R73) — workspace admin designates active non-guest
        // humans allowed to create one personal shared-runner profile. Full human app session only.
        .route(
            "/v1/workspaces/{ws}/shared-runner/profile-creators",
            get(routes::shared_runner_profiles::list_creators),
        )
        .route(
            "/v1/workspaces/{ws}/shared-runner/profile-creators/{member}",
            put(routes::shared_runner_profiles::designate_creator)
                .delete(routes::shared_runner_profiles::revoke_creator),
        )
        // #7791 (ADR-0228 D2 · 로8 · ADR-0229 R04 · R73) — designated active non-guest human
        // creates, reads, and updates their own personal profile on the shared runner.
        .route(
            "/v1/workspaces/{ws}/shared-runner/profiles",
            post(routes::shared_runner_profiles::create_profile),
        )
        .route(
            "/v1/workspaces/{ws}/shared-runner/profiles/{agent}",
            get(routes::shared_runner_profiles::get_profile)
                .patch(routes::shared_runner_profiles::update_profile),
        )
        // #3873 (ADR-0147 증보 2026-10-16) — which AI link an agent is pinned to.
        // Instance operator only (both verbs); absent from the agent-route
        // allow-list, so an agent bearer cannot reach it.
        // #6069 (ADR-0218 증보 13 §19 Y2.1) — the standing grant for an agent's own expressions. A
        // person's full app session only (the handler's two checks); absent from the agent-route
        // allow-list, so an agent bearer cannot reach it.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/expression-grant",
            get(routes::expression_grants::get)
                .put(routes::expression_grants::put)
                .delete(routes::expression_grants::delete),
        )
        .route(
            "/v1/workspaces/{ws}/expression-grants",
            get(routes::expression_grants::list),
        )
        // #6668 (ADR-0196 증보 2026-12-02 불변식 4 · ADR-0229 R55 · R56) — per-agent team memory
        // read grants: admin eligible list, per-agent status read, admin grant/revoke, and owner
        // opt-out/resume. Full person app session only; absent from agent/dev/work-host allow-lists.
        .route(
            "/v1/workspaces/{ws}/memory/agent-grants",
            get(routes::agent_team_memory_grants::list),
        )
        .route(
            "/v1/workspaces/{ws}/memory/agent-default",
            put(routes::agent_team_memory_grants::put_default),
        )
        .route(
            "/v1/workspaces/{ws}/memory/agent-default/ask/later",
            post(routes::agent_team_memory_grants::ask_later),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/team-memory-grant",
            get(routes::agent_team_memory_grants::get)
                .put(routes::agent_team_memory_grants::grant)
                .delete(routes::agent_team_memory_grants::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/team-memory-grant/owner-opt-out",
            put(routes::agent_team_memory_grants::put_owner_opt_out),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/team-memory-grant/teammate-device-delivery",
            put(routes::agent_team_memory_grants::put_teammate_device_delivery),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/provider-pin",
            get(routes::agent_provider_pin::get).put(routes::agent_provider_pin::put),
        )
        // #3938 (ADR-0113 증보 2 E3) — the 「앱 실행 장소」 mark. The agent's own
        // owner, a person, in both directions; absent from the agent-route
        // allow-list.
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/connector-owner",
            put(routes::agent_connector_owner::put),
        )
        // #3948 (ADR-0203 증보 K2·K4) — the 「커넥터 시험」: instance operator
        // only, both verbs; absent from the agent-route allow-list.
        // #4079 — Hermes login relay (operator only; ADR-0203 증보 2026-10-19 L4)
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/model-login",
            get(routes::login_relay::model_targets).post(routes::login_relay::model_start),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/model-login/{login_id}",
            get(routes::login_relay::model_poll).delete(routes::login_relay::model_cancel),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/model-login/{login_id}/complete",
            post(routes::login_relay::model_complete),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/app-login",
            get(routes::login_relay::app_targets).post(routes::login_relay::app_start),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/app-login/{login_id}",
            get(routes::login_relay::app_poll).delete(routes::login_relay::app_cancel),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/app-login/{login_id}/complete",
            post(routes::login_relay::app_complete),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/connector-trial",
            get(routes::cohosted_agent::get_connector_trial)
                .put(routes::cohosted_agent::put_connector_trial),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/allowed-models",
            get(routes::agents::allowed_models),
        )
        // agent gateway (MOMO-325 / migration 008)
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/gateway/jobs/pending",
            get(routes::agent_gateway::pending_jobs),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/gateway/jobs/{job}/lease/renew",
            post(routes::agent_gateway::renew_lease),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/gateway/jobs/{job}/lease/release",
            post(routes::agent_gateway::release_lease),
        )
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}/gateway/events",
            post(routes::agent_gateway::event),
        )
        .route(
            "/v1/workspaces/{ws}/agent-runs/{run}/gateway/complete",
            post(routes::agent_gateway::complete),
        )
        // approvals (goal SRV-T1) — ADR-0137 D5's third v0 axis, and the one
        // that had no server surface at all: `INSERT INTO approval` was 0, so
        // porting these routes alone would have served an empty inbox. The
        // producer is the agent worker's tool-call branch; these are the two
        // things a person meets — the inbox, and the tap that decides. The
        // second POST is Swift's compatibility route
        // (`ApprovalDecisionRoutes.swift:19`); it has no `{ws}` segment and
        // takes its workspace from the credential, exactly as Swift does.
        .route(
            "/v1/workspaces/{ws}/approvals",
            get(routes::approvals::list),
        )
        .route(
            "/v1/workspaces/{ws}/approvals/{approval}/decision",
            post(routes::approvals::decide_by_approval),
        )
        .route(
            "/v1/workspaces/{ws}/approvals/{approval}/avatar-preview",
            get(routes::approvals::avatar_preview),
        )
        .route(
            "/v1/agent-runs/{run}/approval-decisions",
            post(routes::approvals::decide_by_run),
        )
        // LLM spend (MOMO-615) — the read side of the ledger B2.6 finally writes.
        .route(
            "/v1/workspaces/{ws}/usage/summary",
            get(routes::usage::summary),
        )
        .route(
            "/v1/workspaces/{ws}/usage/agents",
            get(routes::usage::agents),
        )
        .route(
            "/v1/workspaces/{ws}/agents/{agent}/subscription-fee",
            put(routes::usage::put_subscription_fee),
        )
        // #1222 (T13) — the two webhook families, both workspace owner/admin.
        //
        // They are mounted together because they are one decision surface even
        // though they point in opposite directions: `/webhooks` is what an
        // outside system may push INTO a channel, `/event-subscriptions` is what
        // oort pushes OUT of the workspace. Both were live on the Swift server
        // and both had a deployed client waiting on them
        // (`features/webhooks/api.ts`, `features/settings/eventSubscriptions.ts`),
        // so until this block existed the two settings panels talked to a 404.
        //
        // The outbound half is the one with a privacy boundary attached: the 033
        // mention/approval projections carry the message BODY to a third-party
        // address, which is why the sender writes an egress audit row (#1204)
        // and why this surface — the only place a person can turn that off —
        // takes the owner/admin gate rather than plain membership.
        .route(
            "/v1/workspaces/{ws}/webhooks",
            get(routes::webhooks::list).post(routes::webhooks::create),
        )
        .route(
            "/v1/workspaces/{ws}/webhooks/{installation}/rotate",
            post(routes::webhooks::rotate),
        )
        .route(
            "/v1/workspaces/{ws}/webhooks/{installation}/assignee-decision",
            post(routes::webhooks::decide_assignee),
        )
        .route(
            "/v1/workspaces/{ws}/webhooks/{installation}",
            patch(routes::webhooks::update).delete(routes::webhooks::revoke),
        )
        .route(
            "/v1/workspaces/{ws}/webhooks/{installation}/receipts",
            get(routes::webhooks::list_receipts),
        )
        .route(
            "/v1/workspaces/{ws}/webhooks/{installation}/test",
            post(routes::webhooks::send_test),
        )
        .route(
            "/v1/workspaces/{ws}/event-subscriptions",
            get(routes::event_subscriptions::list).post(routes::event_subscriptions::create),
        )
        // ADR-0205 (#3947) — the GitHub App registration surface, operator side. Instance-global
        // like `/v1/provider/link` (one App per instance), so the same MOMO-583 operator gate;
        // the write verbs take the stricter listed-operator form. All 503 without
        // GITHUB_APP_MASTER_KEY. The unauthenticated GitHub redirect lives on the public router.
        .route(
            "/v1/integrations/github/app",
            get(routes::github_app::get).put(routes::github_app::paste),
        )
        .route(
            "/v1/integrations/github/app/manifest",
            post(routes::github_app::start_manifest),
        )
        // ADR-0205 D3/D5 (#3954) — the instance operator sees installations nobody linked yet
        // (a workspace admin never does) and attaches one to a workspace.
        .route(
            "/v1/integrations/github/installations",
            get(routes::github_ingress::unlinked_installations),
        )
        .route(
            "/v1/integrations/github/installations/{installation}/link",
            post(routes::github_ingress::operator_link),
        )
        // ADR-0205 D3/D5 (#3954) — a workspace owner/admin links an installation and subscribes
        // channels. All 503 without GITHUB_APP_MASTER_KEY.
        .route(
            "/v1/workspaces/{ws}/github",
            get(routes::github_ingress::workspace_overview),
        )
        .route(
            "/v1/workspaces/{ws}/github/link",
            post(routes::github_ingress::link_start),
        )
        .route(
            "/v1/workspaces/{ws}/github/subscriptions",
            post(routes::github_ingress::subscribe),
        )
        .route(
            "/v1/workspaces/{ws}/github/subscriptions/{subscription}",
            delete(routes::github_ingress::unsubscribe),
        )
        // ADR-0162 증보 1 / HAP-E7 — the resource owner's half of an OAuth
        // authorization request. Inside the bearer middleware because the only
        // caller is a logged-in human owner/admin: the browser redirect that
        // starts the flow is unauthenticated and lives on the public router
        // below, and it writes nothing.
        .route(
            "/v1/workspaces/{ws}/oauth/authorization-requests/preview",
            get(routes::agent_port_oauth::preview),
        )
        .route(
            "/v1/workspaces/{ws}/oauth/authorization-requests/approve",
            post(routes::agent_port_oauth::approve),
        )
        .route(
            "/v1/workspaces/{ws}/oauth/authorization-requests/deny",
            post(routes::agent_port_oauth::deny),
        )
        .route(
            "/v1/workspaces/{ws}/event-subscriptions/{subscription}",
            put(routes::event_subscriptions::update).delete(routes::event_subscriptions::delete),
        )
        // #6746 — the operator's half of outbound delivery. Human owner/admin
        // only (the handlers' own gate); no agent, developer, push or work-host
        // table names these paths.
        .route(
            "/v1/workspaces/{ws}/event-subscriptions/{subscription}/deliveries",
            get(routes::event_subscriptions::deliveries),
        )
        .route(
            "/v1/workspaces/{ws}/event-subscriptions/{subscription}/test",
            post(routes::event_subscriptions::test),
        )
        .route(
            "/v1/workspaces/{ws}/event-subscriptions/{subscription}/deliveries/{delivery}/redeliver",
            post(routes::event_subscriptions::redeliver),
        )
        .route(
            "/v1/workspaces/{ws}/event-subscriptions/{subscription}/rotate",
            post(routes::event_subscriptions::rotate),
        )
        .route(
            "/v1/workspaces/{workspace}/channels/{channel}/dm-agents/{agent}",
            axum::routing::delete(routes::dm_agents::remove),
        )
        // ADR-0217 증보 2026-12-28 (#8097) — when the agents of a DM answer. A person's app session only, twice over:
        // in no agent, developer-token, signed-host or push route table, and the handlers ask for FullPersonSession.
        // Each change is a line in the conversation, so it spends the channel-edit budget.
        //
        // 증보 2 (#8126) — calling an agent there without a message, and asking again after nobody answered: the same
        // two walls. What they raise is what an `@` raises, so they spend what a message spends, and the three cannot be
        // alternated to ask more often.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/dm-agents",
            post(routes::dm_agent_calls::call)
                .route_layer(member_write(rate_limit::MemberWrite::MessageSend))
                .get(routes::dm_agent_answers::list),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/dm-agent-requests/{admission}/again",
            post(routes::dm_agent_calls::again)
                .route_layer(member_write(rate_limit::MemberWrite::MessageSend)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/dm-agents/{agent}/answer-mode",
            put(routes::dm_agent_answers::choose)
                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),
        )
        // 증보 3 (#8097) — which of them answers without being called: the same walls and the same budget.
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/dm-agents/speaker",
            put(routes::dm_speaker::choose)
                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),
        );
    // ADR-0250. Off means no router entry, including the four signed routes.
    let protected = if state.projects_enabled && state.project_panes_enabled {
        use routes::project_panes as panes;
        protected
            .route("/v1/workspaces/{ws}/panes", get(panes::list))
            .route(
                "/v1/workspaces/{ws}/projects/{project}/panes",
                get(panes::project_list),
            )
            .route(
                "/v1/workspaces/{ws}/panes/{pane}/stop",
                post(panes::stop).route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
            )
            .route(
                "/v1/workspaces/{ws}/project-groups",
                post(panes::create_group)
                    .route_layer(member_write(rate_limit::MemberWrite::WorkItemCreate))
                    .get(panes::groups),
            )
            .route(
                "/v1/workspaces/{ws}/project-groups/{group}",
                patch(panes::update_group)
                    .route_layer(member_write(rate_limit::MemberWrite::WorkItemEdit)),
            )
            .route(
                "/v1/workspaces/{ws}/work-hosts/{host}/panes",
                post(panes::register),
            )
            .route(
                "/v1/workspaces/{ws}/work-hosts/{host}/panes/{pane}/state",
                post(panes::report),
            )
            .route(
                "/v1/workspaces/{ws}/work-hosts/{host}/pending-pane-stops",
                get(panes::pending),
            )
            .route(
                "/v1/workspaces/{ws}/work-hosts/{host}/pane-stops/{nonce}/ack",
                post(panes::ack),
            )
    } else {
        protected
    };
    // ADR-0151 증보 11 (#6185) — one conversation's pictures and videos, newest first. A person's app
    // session only (the handler's second layer; no agent, developer, push or work-host table names
    // the path). Mounted only while the operator's switch is on (VD11): off, the path is the same 404
    // as one that does not exist. The per-member budget is spent before the list runs (VD10).
    let protected = if state.attachment_list_enabled {
        protected.route(
            "/v1/workspaces/{ws}/channels/{ch}/attachments",
            get(routes::attachments::list)
                .route_layer(member_write(rate_limit::MemberWrite::AttachmentList)),
        )
    } else {
        protected
    };
    // ADR-0221 D2 · D3 (#6454 · #5390) — group DM create and rename. Full-human-session
    // only twice over (absent from agent, work-host, dev-token, and push-token allow-lists;
    // `require_full_human_session` runs first inside each handler), guarded by the per-member
    // write budgets (`GroupDmCreate` · `GroupDmRename`) plus the in-process & DB-backed caps
    // inside `create_group`. Mounted only while `MOMO_GROUP_DM_ENABLED=true` (kept default off
    // until server-2 and server-3 land per ADR-0221 opening gate): off, both paths are absent
    // from the router and answer the same 404 as an unknown path.
    let protected = if state.group_dm_enabled {
        protected
            .route(
                "/v1/workspaces/{ws}/dms/groups",
                post(routes::dms::create_group)
                    .route_layer(member_write(rate_limit::MemberWrite::GroupDmCreate)),
            )
            .route(
                "/v1/workspaces/{ws}/dms/{ch}",
                patch(routes::dms::rename_group)
                    .route_layer(member_write(rate_limit::MemberWrite::GroupDmRename)),
            )
    } else {
        protected
    };
    // ADR-0196 증보 2026-12-02 기1 (#6504) — human memory topic reads (name, count, summary,
    // evidence judged in DB first). Human-only twice over (absent from `required_agent_scope`,
    // `work_host_auth`, and dev-token allow-lists; `require_human` runs inside each handler).
    // Mounted only while `MEMORY_TOPIC_READ_ENABLED=true` (default off).
    let protected = if state.memory_topic_read_enabled {
        protected
            .route(
                "/v1/workspaces/{ws}/channels/{ch}/memory/topics",
                get(routes::memory::list_channel_topics),
            )
            .route(
                "/v1/workspaces/{ws}/memory/topics",
                get(routes::memory::list_workspace_topics),
            )
            .route(
                "/v1/workspaces/{ws}/memory/topics/{id}",
                get(routes::memory::get_topic),
            )
            .route(
                "/v1/workspaces/{ws}/memory/topics/{id}/evidence",
                get(routes::memory::get_topic_evidence),
            )
    } else {
        protected
    };

    let protected = protected.route(
        "/v1/workspaces/{ws}/members/me/ai-consents",
        get(routes::ai_consent::get).put(routes::ai_consent::put),
    );
    let protected = if state.ai_consent.enabled {
        protected.route(
            "/v1/workspaces/{ws}/ai-consents/schedule",
            put(routes::ai_consent::schedule),
        )
    } else {
        protected
    };

    // ADR-0238 (#8174) — counts of a day from a person's full app session. The handler refuses every
    // other credential. Mounted only while `MOMO_APP_RUNS=true` (default off).
    let protected = if state.app_runs_enabled {
        protected.route(
            "/v1/app-runs",
            post(routes::app_runs::add).layer(axum::extract::DefaultBodyLimit::max(
                routes::app_runs::BODY_LIMIT,
            )),
        )
    } else {
        protected
    };
    let protected = protected.route_layer(axum::middleware::from_fn_with_state(
        state.clone(),
        auth::require_principal,
    ));

    // ADR-0162 증보 17 (#7505, AI-E1) — admin channel quick-add for already-connected team
    // hosted agents. Mounted in its own sub-router so `no_store_middleware` wraps BOTH
    // `require_principal` (401/403) and the handlers (200/400/403/404/409/500), guaranteeing
    // `Cache-Control: no-store` on every outcome (QA-T14).
    let hosted_team_quick_add = Router::new()
        .route(
            "/v1/workspaces/{ws}/channels/{channel}/hosted-team-agents/addable",
            get(routes::hosted_team_quick_add::list_addable),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{channel}/hosted-team-agents/{connection}/approve",
            post(routes::hosted_team_quick_add::approve),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_principal,
        ))
        .route_layer(axum::middleware::from_fn(
            routes::hosted_team_quick_add::no_store_middleware,
        ));

    // #8079 (ADR-0162 증보 18) — pre-approved agent invites, a person's side. Own sub-router so
    // `no_store_middleware` wraps `require_principal` and the handlers: the create and renew answers
    // carry a one-time code.
    let agent_invites = Router::new()
        .route(
            "/v1/workspaces/{ws}/channels/{channel}/agent-invites",
            post(routes::agent_invites::create),
        )
        .route(
            "/v1/workspaces/{ws}/agent-invites",
            get(routes::agent_invites::list),
        )
        .route(
            "/v1/workspaces/{ws}/agent-invites/{invite}",
            get(routes::agent_invites::get),
        )
        .route(
            "/v1/workspaces/{ws}/agent-invites/{invite}/cancel",
            post(routes::agent_invites::cancel),
        )
        .route(
            "/v1/workspaces/{ws}/agent-invites/{invite}/renew",
            post(routes::agent_invites::renew),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_principal,
        ))
        .route_layer(axum::middleware::from_fn(
            routes::hosted_team_quick_add::no_store_middleware,
        ));

    // The agent's side. **Public by design**: the caller has no credential yet, and the one-time
    // code in the body is the only authority. The refusal budget is spent only by the redeem
    // door's own 404 and never stops a right code (`rate_limit::per_ip_agent_invite`).
    let agent_invite_doors = Router::new()
        .route(
            "/v1/agent-invites/{invite}",
            get(routes::agent_invites::instructions),
        )
        .route(
            "/v1/agent-invites/{invite}/redeem",
            post(routes::agent_invites::redeem).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip_agent_invite,
            )),
        )
        .route_layer(axum::middleware::from_fn(
            routes::hosted_team_quick_add::no_store_middleware,
        ));

    // #7527 (AI-E3) — the requester withdraws one of their own still-pending personal
    // hosted seat requests. Mounted in its own sub-router so `no_store_middleware` wraps
    // both `require_principal` and the handler (`Cache-Control: no-store` on every outcome).
    let hosted_seat_request_withdraw = Router::new()
        .route(
            "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests/{request}/withdraw",
            post(routes::hosted_agent_connections::withdraw_own_seat_request),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_principal,
        ))
        .route_layer(axum::middleware::from_fn(
            routes::hosted_team_quick_add::no_store_middleware,
        ));

    // ADR-0241 (#8175) — reporting a message or a member, and the desk. Own sub-router so `no_store_middleware` wraps
    // `require_principal` and the handlers. No `member_write` gate: its refusal writes the member into the audit log
    // and the server log, and who reports is written in one place only. The day's limit is counted from the rows.
    let moderation = Router::new()
        .route(
            "/v1/workspaces/{ws}/moderation/reports/check",
            post(routes::moderation::check),
        )
        .route(
            "/v1/workspaces/{ws}/moderation/reports",
            post(routes::moderation::report),
        )
        .route(
            "/v1/workspaces/{ws}/moderation/reports/mine",
            get(routes::moderation::mine),
        )
        .route(
            "/v1/workspaces/{ws}/moderation/cases/{case}/actions",
            post(routes::moderation::act),
        )
        .route(
            "/v1/workspaces/{ws}/moderation/cases",
            get(routes::moderation_cases::list),
        )
        .route(
            "/v1/workspaces/{ws}/moderation/cases/{case}",
            get(routes::moderation_cases::get),
        )
        // Nor does whom somebody blocked belong in a log: the same layers, and no budget either.
        .route(
            "/v1/workspaces/{ws}/members/me/blocks",
            get(routes::member_blocks::list),
        )
        .route(
            "/v1/workspaces/{ws}/members/me/blocks/{member}",
            put(routes::member_blocks::put).delete(routes::member_blocks::delete),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_principal,
        ))
        .route_layer(axum::middleware::from_fn(
            routes::hosted_team_quick_add::no_store_middleware,
        ));
    // A file says `no-store` itself, with `no-transform` beside it: its ranges count bytes.
    let moderation_files = Router::new()
        .route(
            "/v1/workspaces/{ws}/moderation/cases/{case}/files/{file}",
            get(routes::moderation_cases::file),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_principal,
        ))
        .route_layer(axum::middleware::from_fn(
            routes::moderation_cases::never_stored,
        ));

    // ADR-0204 증보 8 (#7520, LA-E1) — per-device Live Activity token registration & status
    // reduction. Mounted in its own sub-router so `no_store_middleware` wraps BOTH
    // `require_principal` (401/403) and the handlers (200/201/4xx/5xx), guaranteeing
    // `Cache-Control: no-store` on every outcome.
    let live_activity = Router::new()
        .route(
            "/v1/workspaces/{ws}/devices/{device}/live-activity",
            put(routes::live_activity::put)
                .get(routes::live_activity::get)
                .delete(routes::live_activity::delete),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_principal,
        ))
        .route_layer(axum::middleware::from_fn(
            routes::live_activity::no_store_middleware,
        ));

    // ADR-0216 D5 / #4661 — the human MCP: a developer token's MCP door.
    //
    // **Not in `protected`**, on purpose, for the reason `/v1/mcp/agent-port` is not: a generic
    // bearer door answers each credential class its own way (an agent bearer's closed route list
    // is a 403; a session JWT is admitted), and ADR-0216 R1(b) wants every non-developer
    // credential to get the one 401 an unknown string gets. `routes::human_mcp::door` takes only
    // developer envelopes, answers the rest without the database, and hands the former to the
    // very door the REST rows use (`dev_access::require_dev_principal`) — so the closed table
    // (L8, `POST /v1/mcp/me`), the budgets and the `used` audit row are that door's, not a copy.
    // A router-level `route_layer` wraps the method-mismatch answer too: a developer token's GET
    // or DELETE here is the door's own 403, and nothing but a POST is ever answered 200.
    let human_mcp = Router::new()
        .route(routes::human_mcp::ROUTE, post(routes::human_mcp::post))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            routes::human_mcp::door,
        ));

    // MOMO-605: taken before `with_state` moves the state below.
    let cors = state.cors.clone();
    // ADR-0151 / ADR-0169: the in-process upload endpoint exists when the
    // archive accepts stub-shaped PUTs (the in-memory stub, or the local-volume
    // archive). Swift gated it on the same predicate (`App.swift:115-117`). A
    // deployed environment cannot reach this branch via the stub (that is a
    // boot error); `local` is allowed there because the bytes survive a restart.
    let accepts_stub_uploads = state.drive.accepts_stub_uploads();
    let status_enabled = state.status.enabled;
    let app_run_weeks_mounted = state.app_runs_enabled && state.status.enabled;
    let metrics_mounted = state.status.metrics_mounted();
    let join_page_enabled = state.join_page_enabled;
    let agent_wake_mounted = state.agent_wake.is_some();
    let http_metrics = Arc::clone(&state.http_metrics);

    let app = Router::new()
        .route("/healthz", get(routes::health::health))
        // Swift serves `/health`; every verification script polls it. Keep both.
        .route("/health", get(routes::health::health));
    // ADR-0234 D1 · 되돌리기 (#6713) — installation status endpoint. Mounted only while
    // `OORT_STATUS_ENABLED=true` (default off): off, `GET /v1/status` and every other method
    // answer the exact same 404 as an unknown path.
    let app = if status_enabled {
        app.route("/v1/status", get(routes::status::status))
    } else {
        app
    };
    // ADR-0238 D5 (#8174) — one finished week of app runs for the installation operator. Mounted
    // only while both `MOMO_APP_RUNS=true` and `OORT_STATUS_ENABLED=true`.
    let app = if app_run_weeks_mounted {
        app.route("/v1/status/app-runs", get(routes::app_runs::week))
    } else {
        app
    };
    // ADR-0234 D3 (#6857) — Prometheus text for the installation operator. Mounted only while
    // `OORT_METRICS_ENABLED=true` and `OORT_STATUS_TOKEN` is set (default off): off, the path
    // answers the same 404 as an unknown path. Every edge Caddyfile answers it 403.
    let app = if metrics_mounted {
        app.route(routes::metrics::METRICS_PATH, get(routes::metrics::metrics))
    } else {
        app
    };
    // ADR-0243 D4 (#4253) — the page an invite link opens, and its pictures. Public for the reason `/v1/join` is: who
    // opens it holds a code and nothing else. It reads and never writes, and answers 200 whatever it is asked, so its
    // limit is on what it may ask of the database (`Lookups`, D6) and not on an address. Mounted only while
    // `MOMO_JOIN_PAGE_ENABLED=true` (default off): off, both are the 404 of an unknown path and the edge shows the app.
    let app = if join_page_enabled {
        app.route("/join", get(routes::join_page::page))
            .route("/join/art/{file}", get(routes::join_page::art))
    } else {
        app
    };
    // ADR-0162 증보 22 (#8092) — the address an outside agent's script looks at. **Public by design**: the signed address
    // is the only authority, and it opens nothing but the question whether something waits. What it may ask of the database
    // is the door's own (`WakeDoor`), so no limit counts who asks. Mounted only while `MOMO_AGENT_WAKE_ENABLED=true`
    // (default off): off, every method answers the 404 of an unknown path.
    let app = if agent_wake_mounted {
        app.route("/v1/agent-wake", get(routes::agent_wake::look))
    } else {
        app
    };
    let app = app
        .route("/v1/auth/login", post(routes::auth_routes::login))
        .route("/v1/auth/refresh", post(routes::auth_routes::refresh))
        .route("/v1/auth/logout", post(routes::auth_routes::logout))
        // ADR-0162 / HAP-E2 — intentionally outside generic bearer middleware:
        // this route accepts only agent bearers, emits MCP-specific challenges,
        // and never falls through to human JWT authentication.
        .route("/v1/mcp/agent-port", post(routes::agent_port::post))
        // ADR-0162 증보 1 / HAP-E7 — the OAuth 2.1 authorization server.
        //
        // Public for the same structural reason `/v1/join` is: the callers hold
        // no oort credential. A browser arriving at `/authorize` has a provider
        // redirect and nothing else, and a client at `/token` presents an
        // authorization code or a refresh credential — neither is a bearer this
        // middleware could resolve, and putting them behind it would make the
        // flow permanently unstartable.
        //
        // Every one of these five answers 404 while
        // `AgentPortOauthConfig::is_enabled` is false, which is the default and
        // stays the default until #1369's consent surface lands. The routes are
        // mounted unconditionally so the router shape does not itself leak the
        // operator's configuration.
        .route(
            "/.well-known/oauth-protected-resource/v1/mcp/agent-port",
            get(routes::agent_port_oauth::protected_resource),
        )
        // ADR-0162 증보 11 OA2: the path-less address a client tries after the path-ful one
        // serves the same one document (the Agent Port's resource and no other), and is 404
        // exactly when that one is.
        .route(
            "/.well-known/oauth-protected-resource",
            get(routes::agent_port_oauth::protected_resource),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(routes::agent_port_oauth::authorization_server),
        )
        .route(
            "/v1/oauth/authorize",
            get(routes::agent_port_oauth::authorize),
        )
        .route("/v1/oauth/token", post(routes::agent_port_oauth::token))
        .route("/v1/oauth/revoke", post(routes::agent_port_oauth::revoke))
        .route(
            "/v1/workspaces/{ws}/work-hosts/{host}/heartbeat",
            post(routes::work_hosts::heartbeat),
        )
        .route(
            "/v1/workspaces/{ws}/work-hosts/cloud/register",
            post(routes::cloud_hosts::register_cloud_host),
        )
        .route(
            "/v1/workspaces/{ws}/work-hosts/{host}/terminal-attach/validate",
            post(routes::terminal_attach::validate),
        )
        // LIVE-1's twin of the line above, public for the identical reason: the
        // caller is the WebRTC producer inside the sandbox, and it holds a
        // signing key rather than a bearer.
        .route(
            "/v1/workspaces/{ws}/work-hosts/{host}/display-attach/validate",
            post(routes::display_attach::validate),
        )
        // B4 adds the fourth, and it is public for the same measured reason: the
        // caller is **Centrifugo**, which holds no bearer at all. It presents the
        // `X-Centrifugo-Proxy-Secret` static header instead, checked in constant
        // time inside the handler (Swift mounts it with the same rationale,
        // `CentrifugoRoutes.swift:35-39`). Putting it behind the bearer
        // middleware would make the broker permanently unable to ask.
        .route(
            "/v1/centrifugo/subscribe",
            post(routes::realtime::subscribe),
        )
        // B4.3 adds the fifth, and it is the one that is public by
        // *construction* rather than by credential shape: the caller holds an
        // invite code and nothing else, so there is no bearer it could present
        // and no workspace it could be scoped to before the code is resolved
        // (Swift mounts it outside AuthMiddleware for the same reason,
        // `JoinRoutes.swift:6-12`).
        //
        // It is therefore an unauthenticated WRITE, and it carries a rate
        // limiter: `route_layer` runs the per-IP gate ahead of the handler and
        // — unlike `layer` — leaves every other route untouched, so this stays
        // a decision about the join surface rather than an accidental global one.
        .route(
            "/v1/join",
            post(routes::join::join).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip,
            )),
        )
        .route(
            "/v1/join/preview",
            post(routes::join::preview).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip,
            )),
        )
        // ADR-0166 / T-1: the sixth public write, and public for the same
        // construction reason as `/v1/join`. The caller holds a one-time claim
        // token and no bearer. Mounted outside auth middleware; own per-IP
        // budget so join traffic cannot starve first-owner setup.
        .route(
            "/v1/claim",
            post(routes::claim::claim).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip_claim,
            )),
        )
        // ADR-0180: public for the same construction reason as `/v1/join` and
        // `/v1/claim`. The phone holds a one-time voucher and no bearer.
        .route(
            "/v1/auth/device-link/redeem",
            post(routes::device_link::redeem).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip_device_link,
            )),
        )
        // #3505 (ADR-0197 M2) — 런너의 문. 베어러 미들웨어 밖이다: 호출자는 사람·에이전트·work host 가
        // 아니라 런너 자격 하나(`oort_runner.…`)만 쥔다. 인증은 핸들러가 경로의 워크스페이스 tenant
        // tx 안에서 하고(런너 행을 그 안에서 읽는다), 실패는 한 가지 401 이다. 거절된 자격만 IP 예산을
        // 쓴다(폴링은 막지 않는다). 모두 MOMO_CLOUD_BOX_ENABLED 가 닫혀 있으면 404.
        .route(
            "/v1/workspaces/{ws}/cloud-box-runner/claim",
            post(routes::cloud_box_runner::claim)
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    routes::cloud_box_runner::refused_credential_budget,
                ))
                .layer(axum::extract::DefaultBodyLimit::max(
                    routes::cloud_box_runner::MAX_RUNNER_BODY_BYTES,
                )),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-box-runner/controls/{control}/complete",
            post(routes::cloud_box_runner::complete)
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    routes::cloud_box_runner::refused_credential_budget,
                ))
                .layer(axum::extract::DefaultBodyLimit::max(
                    routes::cloud_box_runner::MAX_RUNNER_BODY_BYTES,
                )),
        )
        .route(
            "/v1/workspaces/{ws}/cloud-box-runner/boxes",
            get(routes::cloud_box_runner::boxes).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                routes::cloud_box_runner::refused_credential_budget,
            )),
        )
        // ADR-0205 D2 (#3947) — GitHub sends the operator's browser here after the manifest is
        // approved. Public by construction (a top-level navigation carries no bearer); the
        // one-time, hash-only, one-hour `state` minted by `POST …/app/manifest` is the only
        // authority, and it is spent before any outbound call. Own per-IP budget.
        .route(
            "/v1/integrations/github/app/callback",
            get(routes::github_app::callback).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip_github_callback,
            )),
        )
        // ADR-0205 D3 (#3954) — GitHub sends the installing browser here. The installation_id it
        // carries can be forged, so it is only the pending half of a link; own per-IP budget.
        .route(
            "/v1/integrations/github/setup",
            get(routes::github_ingress::setup).route_layer(axum::middleware::from_fn_with_state(
                state.clone(),
                rate_limit::per_ip_github_setup,
            )),
        )
        // ADR-0205 D4 (#3954) — the GitHub App webhook receiver. Authenticated by
        // X-Hub-Signature-256 against the sealed instance secret, never by a bearer; own
        // 5 MiB body ceiling. Distinct from ADR-0115's per-installation modes below.
        .route(
            "/v1/integrations/github/webhook",
            post(routes::github_ingress::receive),
        )
        // #1265 / ADR-0115 — public ingress. Authenticated by HMAC headers or
        // the URL token, never by a bearer. Mounted outside require_principal
        // for the same reason Swift's `addPublic` did.
        .route(
            "/v1/webhooks/{ws}/{installation}",
            post(routes::webhook_ingress::receive_native),
        )
        .route(
            "/hooks/{token}",
            post(routes::webhook_ingress::receive_slack),
        )
        // #4820 C2a — the address the co-hosted Hermes picture tool downloads (ADR-0218 증보 G4·G8).
        // Public by construction: the caller is Hermes and holds no oort credential; the one-time,
        // hash-only, five-minute token in the path is the only authority, and the path's workspace
        // is the tenant the token is looked up in. axum serves HEAD with the GET handler, which would
        // spend the token with the body dropped, so the handler itself answers 405 to anything but GET.
        // Its own budget per (address, path workspace) and an address-wide ceiling above it (so a
        // caller cannot walk around the first by rotating the workspace), both spent only by the
        // route's one 404.
        .route(
            "/v1/self-media/{ws}/{token}",
            get(routes::self_media::serve)
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::per_ip_self_media,
                ))
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::per_ip_self_media_ceiling,
                )),
        )
        // #5371 — the address the agent-worker writes ONE re-encoded picture to (ADR-0151 증보 8).
        // Public by construction like its read twin above (the caller holds no oort credential; the
        // one-time, hash-only, 60-second token in the path is the only authority), but its one
        // legitimate caller is the worker on the private network, so the public edge answers 403 for
        // this prefix (the Caddyfiles). A separate prefix and a PUT-only route: the read route's
        // contract (GET only, 405, one refusal) stays what it was. The budget is spent only by the
        // route's own 404, never by a 405 (the router answers that before this layer) or a 411/413.
        .route(
            momo_expressions::media::RENDITION_TABLE_STATUS_PATH,
            get(routes::agent_media::config),
        )
        .route(
            "/v1/agent-media/{ws}/{token}",
            put(routes::agent_media::write)
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::per_ip_agent_media,
                ))
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::per_ip_agent_media_ceiling,
                )),
        )
        // #6013 — the address an Agent Port agent uploads ONE picture for its own message to (ADR-0151
        // 증보 10 P3). **Public by design** (the agent's own shell holds no oort credential; the one-time,
        // hash-only, 120-second token in the path is the only authority), so no Caddyfile blocks this
        // prefix — which is why it is not the worker's prefix above. A PUT-only route; the refusal budget is
        // spent only by the route's own 404 (P3 5), in two layers, keyed as the edge setting says.
        .route(
            "/v1/agent-uploads/{ws}/{token}",
            put(routes::agent_uploads::upload)
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::per_ip_agent_uploads,
                ))
                .route_layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::agent_uploads_ceiling,
                )),
        )
        .merge(protected)
        .merge(hosted_team_quick_add)
        .merge(agent_invites)
        .merge(agent_invite_doors)
        .merge(hosted_seat_request_withdraw)
        .merge(moderation)
        .merge(moderation_files)
        .merge(live_activity)
        .merge(human_mcp);

    // The stand-in for Google's resumable session URL. Public for the same
    // reason that URL is: the client uploading has no bearer to present to it,
    // and its authorization is the unguessable token in the path.
    //
    // #2628: no `DefaultBodyLimit` here, on purpose. The handler takes the raw
    // body and hands it to the archive unread, and a raw body is not what that
    // limit applies to; the 100 MB ceiling is enforced by the archive as the
    // bytes arrive (`momo_drive::ReceivedLength`), after the capability and the
    // announced length were checked. Around the handler sits the per-IP gate
    // (#2631 review R12): it lets the handler decide and spends the address's
    // budget only on a refused capability (the route's 404), so a fake-token
    // flood from an edge address that every client shares cannot turn a live
    // upload into a 429. A refusal made before the body reads none, and neither
    // does its 429; a capability refused at commit (spent by a concurrent PUT,
    // or expired mid-body) is refused, and counted, after its body was read.
    let app = if accepts_stub_uploads {
        app.route(
            "/__momo_stub/drive/uploads/{token}",
            put(routes::attachments::stub_upload).route_layer(
                axum::middleware::from_fn_with_state(
                    state.clone(),
                    rate_limit::per_ip_drive_upload,
                ),
            ),
        )
    } else {
        app
    };
    let app = app.with_state(state);
    // An API answer that says nothing about being kept is not kept (`unstored`).
    let app = app.layer(axum::middleware::from_fn(unstored::unless_the_route_chose));
    // ADR-0234 D3 (#6857) — while metrics are mounted, count every answered request by its
    // matched route template's group (`layer`, so the matched template is in the request
    // extensions; never the request path). With metrics off the layer is not attached at all, so
    // the default deployment's router is the same as before.
    let app = if metrics_mounted {
        app.layer(axum::middleware::from_fn_with_state(
            http_metrics,
            routes::metrics::count_http,
        ))
    } else {
        app
    };

    // MOMO-605 / ADR-0133 P2 — the desktop webview's cross-origin gate.
    //
    // `layer` (not `route_layer`) on purpose: it wraps the router itself, so an
    // allowlisted `OPTIONS` is answered by the middleware BEFORE routing turns it
    // into the 405 that was breaking desktop login, and a 429 from the `/v1/join`
    // limiter still carries `Access-Control-Allow-Origin`.
    //
    // When the operator named no origin the layer is not attached at all — this
    // branch, not a pass-through middleware, is what makes the default
    // deployment byte-for-byte identical to the pre-MOMO-605 server.
    if cors.is_enabled() {
        app.layer(axum::middleware::from_fn_with_state(cors, cors::allowlist))
    } else {
        app
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Building the router must not panic.
    ///
    /// `axum`/`matchit` rejects conflicting routes when the `Router` is built,
    /// not when it is compiled — and B2.2 mounted several paths that overlap by
    /// shape (`…/work-hosts/{host}` vs `…/work-hosts/cloud/{provision}`,
    /// `…/work-hosts/{host}/heartbeat` vs `…/work-hosts/cloud/register`). Without
    /// this test the first proof that they coexist would be a boot-time panic in
    /// a docker gate; with it, `cargo test` says so in milliseconds.
    ///
    /// `connect_lazy` builds a pool handle without touching the network (it does
    /// want a Tokio context), so this stays a DB-free unit test.
    #[tokio::test]
    async fn the_router_builds_without_conflicting_routes() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("a lazy pool never dials");
        let state = AppState::new(
            pool,
            "test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        );
        assert!(
            !state.group_dm_enabled,
            "group DM routes must default off until server-1b rate limits land"
        );
        assert!(
            !state.memory_topic_read_enabled,
            "memory topic read routes must default off (ADR-0196 증보)"
        );
        assert_eq!(
            state.memory_operator_switches,
            momo_agent::MemoryOperatorSwitches {
                read_tools_enabled: false,
                off_server_delivery_enabled: false,
                agent_default_enabled: false,
            },
            "memory read-tools and off-server-delivery switches must default off (#7377)"
        );
        let _router_off = build_app(state.clone());
        let _router_on = build_app(
            state
                .with_group_dm_enabled(true)
                .with_memory_topic_read_enabled(true)
                .with_memory_operator_switches(momo_agent::MemoryOperatorSwitches {
                    read_tools_enabled: true,
                    off_server_delivery_enabled: true,
                    agent_default_enabled: true,
                }),
        );
    }

    /// #6117: the worker-facing answer is the api's exact runtime value. Changing the shared table or
    /// adding a second worker-side setting must not create another source of truth.
    #[tokio::test]
    async fn the_private_worker_config_reports_the_apis_expression_table() {
        let state = |table| {
            let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
                .expect("a lazy pool never dials");
            AppState::new(
                pool,
                "test-secret".to_string(),
                "ws://127.0.0.1:8000/connection/websocket".to_string(),
            )
            .with_expression_rendition_table(table)
        };
        for table in [
            momo_expressions::media::RenditionTable::Legacy,
            momo_expressions::media::RenditionTable::Wide,
        ] {
            let (_, axum::Json(status)) =
                routes::agent_media::config(axum::extract::State(state(table))).await;
            assert_eq!(status.expression_rendition_table, table);
            let expected_edges = match table {
                momo_expressions::media::RenditionTable::Legacy => (512, 128, 512),
                momo_expressions::media::RenditionTable::Wide => (768, 256, 768),
            };
            let sizes = status.expression_rendition_table.sizes();
            assert_eq!(
                (sizes.large_edge, sizes.thumb_edge, sizes.motion_canvas),
                expected_edges
            );
        }
    }
}
