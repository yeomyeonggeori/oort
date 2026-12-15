//! Notifier configuration, sourced only from the environment.
//!
//! Keys match the Swift notifier (`workers/NotifierWorker/.../Config.swift`) and
//! the e2e compose `notifier` service verbatim
//! (`infra/docker-compose.e2e.yml:476-495`), so one env block drives either
//! implementation:
//!
//! * `NOTIFIER_DATABASE_URL` (preferred) or `DATABASE_URL` — the worker connects
//!   as the **BYPASSRLS `momo_notifier` role** (`bootstrap_roles.sql:33`) because
//!   a durable intent must converge whichever tenant owns it (Config.swift:52-53).
//! * `NOTIFIER_POLL_INTERVAL_MS` (300) — Swift runs both loops off one wake
//!   ticker at this cadence (Config.swift:56, `NotifierService.swift:67-91`);
//!   `MOMO_NOTIFIER_RECONCILE_INTERVAL_MS` / `MOMO_NOTIFIER_SWEEP_INTERVAL_MS`
//!   override each loop when an operator wants them to differ.
//! * `NOTIFIER_CLAIM_BATCH` (32) — candidates per iteration (Config.swift:71).
//! * `MOMO_HOST_OFFLINE_GRACE_S` (90, floored at 1) — ADR-0125 D11 stale
//!   heartbeat grace (Config.swift:73).
//! * `MOMO_T3_LIFECYCLE_CLAIM_DELAY_S` (5) — Swift's `interval '5 seconds'`
//!   claim delay (`CloudLifecycleReconciler.swift:54/117/138`), named here rather
//!   than baked in.
//! * `MOMO_T3_ENABLED` — `"1"` enables the reconciler
//!   (`CloudProviderSettings.swift:74`). T3 is unreleased and default-off: when
//!   it is off the reconciler does not even poll for candidates.
//!
//! * `MOMO_LIVEKIT_API_KEY` / `MOMO_LIVEKIT_API_SECRET` / `MOMO_LIVEKIT_URL` —
//!   the API's own LiveKit variables, all three or none (#2758). With none, the
//!   huddle ghost sweep does not run. `MOMO_HUDDLE_SWEEP_INTERVAL_MS` (30000,
//!   floored at 1000) sets its cadence. `MOMO_HUDDLE_SWEEP_DATABASE_URL` is the
//!   RLS-bound `momo_app` connection its writes use; without it the sweep does
//!   not run either. `MOMO_HUDDLE_SWEEP_LIVEKIT_URL` optionally overrides the
//!   URL the sweep itself uses to reach LiveKit (default `MOMO_LIVEKIT_URL`).
//!
//! * `MOMO_DRIVE_SA_KEY_PATH` / `MOMO_DRIVE_SHARED_DRIVE_ID` (and the backend
//!   `MOMO_DRIVE_ARCHIVE_BACKEND`, unset or `google`) — the API's own Drive
//!   variables (#3284). Both present: the avatar Drive reclaim runs, every
//!   `MOMO_AVATAR_RECLAIM_INTERVAL_MS` (600000, floored at 10000), at most
//!   `MOMO_AVATAR_RECLAIM_BATCH` (50, 1..=500) rows per table per tick, writing
//!   through `MOMO_AVATAR_RECLAIM_DATABASE_URL` (default
//!   `MOMO_HUDDLE_SWEEP_DATABASE_URL`: the RLS-bound `momo_app` connection).
//!
//! * The same Drive variables also configure the attachment Drive reclaim (#4443,
//!   ADR-0151 증보 2), every `MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS` (600000, floored at
//!   10000), at most `MOMO_ATTACHMENT_RECLAIM_BATCH` (50, 1..=500) attachments per tick,
//!   through `MOMO_ATTACHMENT_RECLAIM_DATABASE_URL` (default
//!   `MOMO_AVATAR_RECLAIM_DATABASE_URL`, then `MOMO_HUDDLE_SWEEP_DATABASE_URL`: the
//!   RLS-bound `momo_app` connection, which carries every statement but the one
//!   cross-tenant read of workspace ids). The idle time before a file is reclaimed is a
//!   constant (30 days), not an environment variable. **It ships off: it deletes nothing
//!   unless `MOMO_ATTACHMENT_RECLAIM` is exactly `1`** (it deletes files nobody can get
//!   back); switched off, each tick writes one `attachment reclaim dry-run: …` line with
//!   the files and bytes it would delete, counted with the delete's own predicate. On the
//!   default `local` backend (self-host, Railway) this sweep is not configured in this
//!   process; the api process runs the same sweep with the same variables.
//!
//! * `MOMO_SHARE_RETENTION_DATABASE_URL` (default `MOMO_HUDDLE_SWEEP_DATABASE_URL`)
//!   — the RLS-bound `momo_app` connection the shared-session retention sweep
//!   (#2862) deletes through (#3377: the notifier role has no DELETE).
//!   `MOMO_SHARE_RETENTION_INTERVAL_MS` (600000, floored at 10000) sets its cadence.
//!   Without the URL the sweep does not run.
//!
//! * `MOMO_WORK_PERMISSION_SWEEP_DATABASE_URL` (default
//!   `MOMO_SHARE_RETENTION_DATABASE_URL`, then `MOMO_HUDDLE_SWEEP_DATABASE_URL`) — the
//!   RLS-bound `momo_app` connection the work-permission expiry sweep (#5594, #5614 M2)
//!   closes lapsed requests and writes their lines through; the notifier's own pool only
//!   reads which workspaces have one. Without the URL the sweep does not run (the decision
//!   route still refuses a lapsed request by itself).
//!
//! No `.env` reading and no baked-in credential: a missing DB URL is a boot
//! error, not a silent dev default.

use std::time::Duration;

use crate::attachment_reclaim::AttachmentReclaimConfig;
use crate::avatar_reclaim::AvatarReclaimConfig;
use crate::huddle_sweep::HuddleSweepConfig;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error(
        "set NOTIFIER_DATABASE_URL (or DATABASE_URL) to the momo_notifier role connection string"
    )]
    MissingDatabaseUrl,
    #[error("{0} must be a number")]
    NotANumber(&'static str),
    #[error("{0} must be >= 0")]
    MustBeNonNegative(&'static str),
    #[error(
        "push drain is enabled but no relay signing key is configured: set \
         MOMO_PUSH_RELAY_PRIVATE_KEY_PATH to an Ed25519 key, or set \
         MOMO_PUSH_RELAY_ALLOW_UNSIGNED=1 to accept unsigned dispatches (only a \
         local mock relay accepts those — the Dawn relay answers 403)"
    )]
    PushRelaySigningKeyMissing,
    /// ADR-0122 증보 2026-11-30 D-H11 2 (#6235 ④). Names the keys, never the value.
    #[error(
        "MOMO_HUDDLE_SWEEP_LIVEKIT_URL (or MOMO_LIVEKIT_URL) must be wss:// or https:// \
         unless it names a loopback or private-range IP or a single-label service name \
         (ADR-0122 증보 D-H11)"
    )]
    PlaintextLiveKitUrl,
}

/// Push-candidate drain configuration (ADR-0120, batch P2).
///
/// ## Credential posture
///
/// This process holds **no APNs key**. It cannot: a self-hosted momo server has
/// no Apple Developer account, which is the whole reason the relay hop exists
/// (ADR-0120 D1-A — "Dawn만 APNs .p8을 보유·배포한다"). The only credential here
/// is the **Ed25519 key that identifies this server to the relay**.
///
/// Two rules keep a missing credential from becoming a silent non-delivery:
///
/// * **Default off.** The drain runs only when `MOMO_PUSH_NOTIFIER_ENABLED=1`,
///   and boot logs say plainly when it is disabled. That is an explicit
///   deactivation, not a loop that quietly finds nothing to do.
/// * **Enabled without a key is a boot refusal.** The Swift notifier falls back
///   to sending unsigned (`Config.swift:25-27`), which against the real relay
///   means 403 → permanent failure → a notification that is dropped and never
///   retried. Inheriting that would be exactly the "quietly pretend it worked"
///   failure this batch must not ship, so an operator who wants unsigned has to
///   say so with `MOMO_PUSH_RELAY_ALLOW_UNSIGNED=1`.
#[derive(Debug, Clone)]
pub struct PushConfig {
    /// `MOMO_PUSH_NOTIFIER_ENABLED=1`. Default off.
    pub enabled: bool,
    /// `PUSH_RELAY_URL` — the relay's `/v1/push` endpoint.
    pub relay_url: String,
    /// `PUSH_RELAY_SERVER_ID` — this server's opaque identity at the relay.
    /// Carries no conversation content and no tenant identity.
    pub server_id: String,
    /// `MOMO_PUSH_RELAY_PRIVATE_KEY_PATH` — Ed25519 PKCS#8 PEM or raw 32-byte
    /// seed. Read once at boot; never logged.
    pub signing_key_path: Option<String>,
    /// `MOMO_PUSH_RELAY_ALLOW_UNSIGNED=1` — the deliberate mock-relay escape.
    pub allow_unsigned: bool,
    /// Drain cadence; the LISTEN wakeup covers the gaps.
    pub drain_interval: Duration,
    /// Attempts before a candidate is parked as `failed`.
    pub max_attempts: i32,
    /// `NOTIFIER_BULK_PUSH_PER_MINUTE` — how many dispatches the **best-effort layers** (the
    /// `thread_reply` reason, ADR-0206 증보 1 F6, **and the test notification**, 증보 4 G2) may send
    /// per minute across every tenant, from one shared budget, default
    /// [`crate::bulk::DEFAULT_BUDGET_PER_MINUTE`] (30: half of the relay's default per-server limit,
    /// so approvals, mentions and DMs keep the other half). A `thread_reply` push past it is not sent
    /// and its candidate completes; a test token past it is settled `429` / `notifier_budget_spent`;
    /// `0` sends neither.
    pub bulk_push_per_minute: u32,
}

#[derive(Debug, Clone)]
pub struct NotifierConfig {
    /// Connection string for the BYPASSRLS notifier role. Never logged.
    pub database_url: String,
    pub max_connections: u32,
    /// ADR-0140 D4 reconciliation cadence.
    pub reconcile_interval: Duration,
    /// ADR-0125 D11 tier-fallback cadence.
    pub sweep_interval: Duration,
    /// #1197 H1 lease-renewal cadence — how often the renewal loop *wakes*.
    ///
    /// Deliberately not the renewal period itself. Each adapter declares how
    /// long its own lease is and the loop simply renews every candidate on every
    /// tick, so this only has to be comfortably shorter than the shortest lease
    /// any configured provider declares. The default (30 s) leaves twelve ticks
    /// inside CubeSandbox's 360 s lease.
    pub lease_renewal_interval: Duration,
    /// Candidates claimed per iteration, per loop.
    pub claim_batch_size: i64,
    /// How long a `*ing` intent must sit before its first claim.
    pub lifecycle_claim_delay_seconds: i64,
    /// Heartbeat age past which a host counts as gone.
    pub host_offline_grace_seconds: i64,
    /// `MOMO_T3_ENABLED=1`. The sweep runs regardless — host loss is a T1/T2
    /// concern too — but the reconciler is T3-only and stays dark until opt-in.
    pub t3_enabled: bool,
    /// ADR-0120 push-candidate drain.
    pub push: PushConfig,
    /// #2758 huddle ghost sweep. `None` when LiveKit is not configured — the
    /// same all-or-nothing `MOMO_LIVEKIT_*` rule the API applies — and then the
    /// sweep does not run at all.
    pub huddle_sweep: Option<HuddleSweepConfig>,
    /// `MOMO_HUDDLE_SWEEP_DATABASE_URL` — the RLS-bound (`momo_app`) connection
    /// every huddle sweep settlement is written through. Never logged. Without
    /// it the sweep does not run even when LiveKit is configured: the notifier's
    /// own BYPASSRLS pool is never used for huddle writes.
    pub huddle_sweep_database_url: Option<String>,
    /// #3284 avatar Drive reclaim. `None` unless a **Google** Drive is configured
    /// (`MOMO_DRIVE_SA_KEY_PATH` + `MOMO_DRIVE_SHARED_DRIVE_ID`, backend unset or
    /// `google`): the local/stub archives live inside `momo-server`'s process or
    /// volume and are not safe to open from here.
    pub avatar_reclaim: Option<AvatarReclaimConfig>,
    /// `MOMO_AVATAR_RECLAIM_DATABASE_URL`, falling back to
    /// `MOMO_HUDDLE_SWEEP_DATABASE_URL` (the same RLS-bound `momo_app`
    /// connection). Every reclaim write goes through it; never logged.
    pub avatar_reclaim_database_url: Option<String>,
    /// #4443 attachment Drive reclaim (ADR-0151 증보 2). `None` unless a **Google** Drive
    /// is configured — the same condition, and the same credentials, as
    /// [`NotifierConfig::avatar_reclaim`]. `Some` does not mean it deletes: it ships off
    /// ([`AttachmentReclaimConfig::delete_enabled`], `MOMO_ATTACHMENT_RECLAIM=1`).
    pub attachment_reclaim: Option<AttachmentReclaimConfig>,
    /// `MOMO_ATTACHMENT_RECLAIM_DATABASE_URL`, falling back to
    /// `MOMO_AVATAR_RECLAIM_DATABASE_URL` and then `MOMO_HUDDLE_SWEEP_DATABASE_URL` (the
    /// same RLS-bound `momo_app` connection). Every statement but the one cross-tenant
    /// read of workspace ids — the dry-run count and every delete — goes through it;
    /// never logged.
    pub attachment_reclaim_database_url: Option<String>,
    /// #3377: `MOMO_SHARE_RETENTION_DATABASE_URL`, falling back to
    /// `MOMO_HUDDLE_SWEEP_DATABASE_URL` (the same RLS-bound `momo_app`
    /// connection). The shared-session retention sweep deletes through it and
    /// nothing else: the notifier's own pool has no DELETE. Never logged.
    pub share_retention_database_url: Option<String>,
    /// #5594 / #5614 M2: `MOMO_WORK_PERMISSION_SWEEP_DATABASE_URL`, falling back to
    /// `MOMO_SHARE_RETENTION_DATABASE_URL` and then `MOMO_HUDDLE_SWEEP_DATABASE_URL` (the
    /// same RLS-bound `momo_app` connection). The work-permission expiry sweep writes
    /// through it and nothing else. Never logged.
    pub work_permission_sweep_database_url: Option<String>,
    /// #3377: `MOMO_SHARE_RETENTION_INTERVAL_MS` (600000, floored at 10000). A
    /// payload that expires after 30 days does not need the 300 ms tier-sweep
    /// cadence the loop used to borrow.
    pub share_retention_interval: Duration,
    /// #7414 (ADR-0196 증보 2026-12-14 D29 · ADR-0200): `MOMO_TOOL_MESSAGE_RETENTION_DAYS`
    /// (default 30; `0` disables pruning; negative values refuse to boot).
    pub tool_message_retention_days: i32,
    /// #7414: `MOMO_TOOL_MESSAGE_RETENTION_BATCH` (default 100, clamped `1..=500`) — max
    /// `tool_call` / `tool_result` rows pruned per workspace per tick.
    pub tool_message_retention_batch: i64,
    /// ADR-0200 D1-4 (#3744): when the stall sweep ends a hosted run whose agent went quiet.
    /// `MOMO_RUN_LEASE_ABANDON_HOURS` (2, clamped 1..=168): the lease expired this long ago, no
    /// one re-claimed it and the run has had no event. `MOMO_RUN_UNCLAIMED_EXPIRE_HOURS` (24,
    /// clamped 1..=720): a queued run nobody took. Both end the run as `timed_out` with a closed
    /// code (`lease_abandoned` / `unclaimed_expired`); nothing is reassigned or retried.
    /// ADR-0200 증보 3 (#4284): `MOMO_RUN_WOKEN_EXPIRE_MINUTES` (30, clamped 10..=1440) is how
    /// long after the FIRST uncollected doorbell ring a hosted run is ended as
    /// `woken_not_collected` (two 15-minute sweeps; an out-of-range value takes the boundary).
    pub run_stall: momo_outbox::StallPolicy,
}

fn env(key: &str) -> Option<String> {
    match std::env::var(key) {
        Ok(value) if !value.trim().is_empty() => Some(value),
        _ => None,
    }
}

fn env_number<T: std::str::FromStr>(key: &'static str, fallback: T) -> Result<T, ConfigError> {
    env_number_from(&env, key, fallback)
}

fn env_number_from<T: std::str::FromStr>(
    get: &dyn Fn(&str) -> Option<String>,
    key: &'static str,
    fallback: T,
) -> Result<T, ConfigError> {
    match get(key) {
        Some(raw) => raw
            .trim()
            .parse::<T>()
            .map_err(|_| ConfigError::NotANumber(key)),
        None => Ok(fallback),
    }
}

/// Parse `(retention_days, batch)` for the built-in agent tool message retention sweep (#7414).
///
/// * `MOMO_TOOL_MESSAGE_RETENTION_DAYS`: default 30, `0` = disabled ("정리 안 함"), negative =
///   boot refusal.
/// * `MOMO_TOOL_MESSAGE_RETENTION_BATCH`: default 100, clamped `1..=500`.
pub(crate) fn tool_message_retention_from(
    get: &dyn Fn(&str) -> Option<String>,
) -> Result<(i32, i64), ConfigError> {
    let days = env_number_from(
        get,
        "MOMO_TOOL_MESSAGE_RETENTION_DAYS",
        momo_messaging::DEFAULT_TOOL_MESSAGE_RETENTION_DAYS,
    )?;
    if days < 0 {
        return Err(ConfigError::MustBeNonNegative(
            "MOMO_TOOL_MESSAGE_RETENTION_DAYS",
        ));
    }
    let batch = env_number_from(
        get,
        "MOMO_TOOL_MESSAGE_RETENTION_BATCH",
        momo_messaging::DEFAULT_TOOL_MESSAGE_RETENTION_BATCH,
    )?
    .clamp(
        momo_messaging::MIN_TOOL_MESSAGE_RETENTION_BATCH,
        momo_messaging::MAX_TOOL_MESSAGE_RETENTION_BATCH,
    );
    Ok((days, batch))
}

/// The huddle sweep part of the config, read through `get` so a test can hand
/// in a map. Incomplete or malformed LiveKit values leave the sweep off, as
/// before; a complete unit whose effective URL is plaintext to anything but a
/// loopback or private-range IP or a single-label service name refuses to boot
/// (ADR-0122 증보 2026-11-30 D-H11 2, #6235 ④).
fn huddle_sweep_from(
    get: &dyn Fn(&str) -> Option<String>,
    interval: Duration,
) -> Result<Option<HuddleSweepConfig>, ConfigError> {
    // The server's own route to LiveKit may differ from the one clients use
    // (compose: `http://livekit:7880` on the private network vs a
    // loopback/public ws URL). Default: the same.
    let url = get("MOMO_HUDDLE_SWEEP_LIVEKIT_URL").or_else(|| get("MOMO_LIVEKIT_URL"));
    let Some(config) = HuddleSweepConfig::parse(
        get("MOMO_LIVEKIT_API_KEY").as_deref(),
        get("MOMO_LIVEKIT_API_SECRET").as_deref(),
        url.as_deref(),
        interval,
    ) else {
        return Ok(None);
    };
    if !momo_messaging::huddle::livekit_url_transport_allowed(url.as_deref().unwrap_or_default()) {
        return Err(ConfigError::PlaintextLiveKitUrl);
    }
    Ok(Some(config))
}

/// The attachment Drive reclaim part of the config, read through `get` so a test can hand in a
/// map. The one line that matters is the first argument: `MOMO_ATTACHMENT_RECLAIM` is what turns
/// the delete on (exactly `1`), and it reaches [`AttachmentReclaimConfig::delete_enabled`] here.
fn attachment_reclaim_from(
    get: &dyn Fn(&str) -> Option<String>,
) -> Result<Option<AttachmentReclaimConfig>, ConfigError> {
    Ok(AttachmentReclaimConfig::parse(
        get("MOMO_ATTACHMENT_RECLAIM").as_deref(),
        get("MOMO_DRIVE_ARCHIVE_BACKEND")
            .or_else(|| get("MOMO_DRIVE_BACKEND"))
            .as_deref(),
        get("MOMO_DRIVE_SA_KEY_PATH").as_deref(),
        get("MOMO_DRIVE_SHARED_DRIVE_ID").as_deref(),
        Duration::from_millis(
            env_number_from(get, "MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS", 600_000u64)?.max(10_000),
        ),
        env_number_from(get, "MOMO_ATTACHMENT_RECLAIM_BATCH", 50i64)?.clamp(1, 500),
    ))
}

impl NotifierConfig {
    pub fn from_env() -> Result<NotifierConfig, ConfigError> {
        let database_url = env("NOTIFIER_DATABASE_URL")
            .or_else(|| env("DATABASE_URL"))
            .ok_or(ConfigError::MissingDatabaseUrl)?;
        let poll_ms: u64 = env_number("NOTIFIER_POLL_INTERVAL_MS", 300u64)?;
        let reconcile_ms: u64 = env_number("MOMO_NOTIFIER_RECONCILE_INTERVAL_MS", poll_ms)?;
        let sweep_ms: u64 = env_number("MOMO_NOTIFIER_SWEEP_INTERVAL_MS", poll_ms)?;
        let lease_ms: u64 = env_number("MOMO_NOTIFIER_LEASE_RENEWAL_INTERVAL_MS", 30_000u64)?;
        // ADR-0122 증보 D-H4: default 30 s, floored at 1 s — each tick is one
        // LiveKit call per active huddle, so it must never inherit the 300 ms
        // poll cadence.
        let huddle_sweep_ms: u64 = env_number("MOMO_HUDDLE_SWEEP_INTERVAL_MS", 30_000u64)?;
        let (tool_message_retention_days, tool_message_retention_batch) =
            tool_message_retention_from(&env)?;

        Ok(NotifierConfig {
            database_url,
            max_connections: env_number("NOTIFIER_DB_MAX_CONNECTIONS", 4u32)?,
            reconcile_interval: Duration::from_millis(reconcile_ms.max(1)),
            sweep_interval: Duration::from_millis(sweep_ms.max(1)),
            lease_renewal_interval: Duration::from_millis(lease_ms.max(1)),
            claim_batch_size: env_number("NOTIFIER_CLAIM_BATCH", 32i64)?.max(1),
            lifecycle_claim_delay_seconds: env_number("MOMO_T3_LIFECYCLE_CLAIM_DELAY_S", 5i64)?
                .max(0),
            host_offline_grace_seconds: env_number("MOMO_HOST_OFFLINE_GRACE_S", 90i64)?.max(1),
            t3_enabled: env("MOMO_T3_ENABLED").as_deref() == Some("1"),
            push: PushConfig::from_env(poll_ms)?,
            huddle_sweep: huddle_sweep_from(
                &env,
                Duration::from_millis(huddle_sweep_ms.max(1_000)),
            )?,
            huddle_sweep_database_url: env("MOMO_HUDDLE_SWEEP_DATABASE_URL"),
            avatar_reclaim: AvatarReclaimConfig::parse(
                env("MOMO_DRIVE_ARCHIVE_BACKEND")
                    .or_else(|| env("MOMO_DRIVE_BACKEND"))
                    .as_deref(),
                env("MOMO_DRIVE_SA_KEY_PATH").as_deref(),
                env("MOMO_DRIVE_SHARED_DRIVE_ID").as_deref(),
                Duration::from_millis(
                    env_number("MOMO_AVATAR_RECLAIM_INTERVAL_MS", 600_000u64)?.max(10_000),
                ),
                env_number("MOMO_AVATAR_RECLAIM_BATCH", 50i64)?.clamp(1, 500),
            ),
            avatar_reclaim_database_url: env("MOMO_AVATAR_RECLAIM_DATABASE_URL")
                .or_else(|| env("MOMO_HUDDLE_SWEEP_DATABASE_URL")),
            attachment_reclaim: attachment_reclaim_from(&env)?,
            attachment_reclaim_database_url: env("MOMO_ATTACHMENT_RECLAIM_DATABASE_URL")
                .or_else(|| env("MOMO_AVATAR_RECLAIM_DATABASE_URL"))
                .or_else(|| env("MOMO_HUDDLE_SWEEP_DATABASE_URL")),
            share_retention_database_url: env("MOMO_SHARE_RETENTION_DATABASE_URL")
                .or_else(|| env("MOMO_HUDDLE_SWEEP_DATABASE_URL")),
            work_permission_sweep_database_url: env("MOMO_WORK_PERMISSION_SWEEP_DATABASE_URL")
                .or_else(|| env("MOMO_SHARE_RETENTION_DATABASE_URL"))
                .or_else(|| env("MOMO_HUDDLE_SWEEP_DATABASE_URL")),
            share_retention_interval: Duration::from_millis(
                env_number("MOMO_SHARE_RETENTION_INTERVAL_MS", 600_000u64)?.max(10_000),
            ),
            tool_message_retention_days,
            tool_message_retention_batch,
            run_stall: momo_outbox::StallPolicy {
                lease_grace_seconds: env_number("MOMO_RUN_LEASE_ABANDON_HOURS", 2i64)?
                    .clamp(1, 168)
                    * 3600,
                unclaimed_seconds: env_number("MOMO_RUN_UNCLAIMED_EXPIRE_HOURS", 24i64)?
                    .clamp(1, 720)
                    * 3600,
                woken_expire_seconds: momo_outbox::woken_expire_seconds_from_minutes(env_number(
                    "MOMO_RUN_WOKEN_EXPIRE_MINUTES",
                    momo_outbox::DEFAULT_WOKEN_EXPIRE_MINUTES,
                )?),
            },
        })
    }

    /// Config for tests/embedding: everything explicit, nothing from env.
    pub fn for_target(database_url: impl Into<String>) -> NotifierConfig {
        NotifierConfig {
            database_url: database_url.into(),
            max_connections: 4,
            reconcile_interval: Duration::from_millis(300),
            sweep_interval: Duration::from_millis(300),
            lease_renewal_interval: Duration::from_millis(300),
            claim_batch_size: 32,
            lifecycle_claim_delay_seconds: 5,
            host_offline_grace_seconds: 90,
            t3_enabled: true,
            push: PushConfig::for_target(),
            huddle_sweep: None,
            huddle_sweep_database_url: None,
            avatar_reclaim: None,
            avatar_reclaim_database_url: None,
            attachment_reclaim: None,
            attachment_reclaim_database_url: None,
            share_retention_database_url: None,
            work_permission_sweep_database_url: None,
            share_retention_interval: Duration::from_millis(300),
            tool_message_retention_days: momo_messaging::DEFAULT_TOOL_MESSAGE_RETENTION_DAYS,
            tool_message_retention_batch: momo_messaging::DEFAULT_TOOL_MESSAGE_RETENTION_BATCH,
            run_stall: momo_outbox::StallPolicy::default(),
        }
    }
}

/// What the drain will do about signing, decided once at boot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SigningPosture {
    /// The drain is off. Nothing is claimed and nothing is sent.
    Disabled,
    /// Dispatches are signed with the key at this path.
    Signed(String),
    /// Dispatches go out unsigned because an operator explicitly allowed it.
    /// Only a local mock relay accepts these.
    UnsignedByOptIn,
}

/// Decide the signing posture from the three env inputs.
///
/// Pure so the rule can be tested without touching process environment. The
/// rule itself is the point: there is no combination that sends unsigned
/// *without someone having asked for it*, and no combination that starts a
/// drain it cannot deliver from.
pub fn resolve_signing_posture(
    enabled: bool,
    signing_key_path: Option<&str>,
    allow_unsigned: bool,
) -> Result<SigningPosture, ConfigError> {
    if !enabled {
        return Ok(SigningPosture::Disabled);
    }
    match (signing_key_path, allow_unsigned) {
        (Some(path), _) => Ok(SigningPosture::Signed(path.to_string())),
        (None, true) => Ok(SigningPosture::UnsignedByOptIn),
        // Enabled, no key, no opt-in: refuse to boot. Starting here would mean
        // claiming candidates, posting them, being refused 403 by the relay,
        // settling them as permanently failed, and reporting healthy.
        (None, false) => Err(ConfigError::PushRelaySigningKeyMissing),
    }
}

impl PushConfig {
    fn from_env(poll_ms: u64) -> Result<PushConfig, ConfigError> {
        let enabled = env("MOMO_PUSH_NOTIFIER_ENABLED").as_deref() == Some("1");
        let signing_key_path = env("MOMO_PUSH_RELAY_PRIVATE_KEY_PATH");
        let allow_unsigned = env("MOMO_PUSH_RELAY_ALLOW_UNSIGNED").as_deref() == Some("1");

        // Fail closed, and fail at boot rather than per-notification.
        resolve_signing_posture(enabled, signing_key_path.as_deref(), allow_unsigned)?;

        let drain_ms: u64 = env_number("MOMO_PUSH_NOTIFIER_DRAIN_INTERVAL_MS", poll_ms)?;
        Ok(PushConfig {
            enabled,
            relay_url: env("PUSH_RELAY_URL")
                .unwrap_or_else(|| "http://localhost:8090/v1/push".to_string()),
            server_id: env("PUSH_RELAY_SERVER_ID").unwrap_or_else(|| "momo-local".to_string()),
            signing_key_path,
            allow_unsigned,
            drain_interval: Duration::from_millis(drain_ms.max(1)),
            max_attempts: env_number("NOTIFIER_MAX_ATTEMPTS", 8i32)?.max(1),
            bulk_push_per_minute: env_number(
                "NOTIFIER_BULK_PUSH_PER_MINUTE",
                crate::bulk::DEFAULT_BUDGET_PER_MINUTE,
            )?,
        })
    }

    /// Test/embedding default: enabled, unsigned (the repo-local mock relay).
    pub fn for_target() -> PushConfig {
        PushConfig {
            enabled: true,
            relay_url: "http://localhost:8090/v1/push".to_string(),
            server_id: "momo-local".to_string(),
            signing_key_path: None,
            allow_unsigned: true,
            drain_interval: Duration::from_millis(300),
            max_attempts: 8,
            bulk_push_per_minute: crate::bulk::DEFAULT_BUDGET_PER_MINUTE,
        }
    }
}

/// The tracing filter directive: `RUST_LOG` wins, else the compose `LOG_LEVEL`,
/// else `info`. Same rule as `momo-relay`, kept per-binary because each process
/// owns its own environment contract.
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
    use super::*;

    /// #4443: the operator's `MOMO_ATTACHMENT_RECLAIM` is the variable that reaches the
    /// notifier's `delete_enabled`, through the same lookup `from_env` uses. Configured with a
    /// Google Drive but no switch, it looks and counts and **does not delete**; only the exact
    /// text `1` deletes; the cadence variables never turn it on. A non-Google backend configures
    /// nothing here at all (the api process owns the local volume).
    #[test]
    fn the_attachment_reclaim_switch_reaches_the_notifiers_config() {
        let lookup = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| (*v).to_string())
            }
        };
        const DRIVE: [(&str, &str); 2] = [
            ("MOMO_DRIVE_SA_KEY_PATH", "/k.json"),
            ("MOMO_DRIVE_SHARED_DRIVE_ID", "0ABC"),
        ];
        let configured = |extra: &[(&'static str, &'static str)]| {
            let mut pairs: Vec<(&'static str, &'static str)> = DRIVE.to_vec();
            pairs.extend_from_slice(extra);
            let pairs: &'static [(&'static str, &'static str)] =
                Box::leak(pairs.into_boxed_slice());
            attachment_reclaim_from(&lookup(pairs)).expect("parses")
        };
        let off = configured(&[]).expect("a Google Drive is configured");
        assert!(!off.delete_enabled, "no switch: looking only");
        assert!(
            configured(&[("MOMO_ATTACHMENT_RECLAIM", "1")])
                .unwrap()
                .delete_enabled
        );
        for near_miss in ["0", "true", "yes", " 1", "01", "on"] {
            let cfg = configured(&[("MOMO_ATTACHMENT_RECLAIM", near_miss)]).unwrap();
            assert!(!cfg.delete_enabled, "{near_miss:?} leaves the delete off");
        }
        let tuned = configured(&[
            ("MOMO_ATTACHMENT_RECLAIM_INTERVAL_MS", "60000"),
            ("MOMO_ATTACHMENT_RECLAIM_BATCH", "9"),
        ])
        .unwrap();
        assert_eq!(tuned.interval, Duration::from_secs(60));
        assert_eq!(tuned.batch, 9);
        assert!(
            !tuned.delete_enabled,
            "tuning the cadence does not turn the delete on"
        );
        // The local volume is the api process's: nothing is configured in the notifier.
        let local = attachment_reclaim_from(&lookup(&[
            ("MOMO_DRIVE_ARCHIVE_BACKEND", "local"),
            ("MOMO_DRIVE_SA_KEY_PATH", "/k.json"),
            ("MOMO_DRIVE_SHARED_DRIVE_ID", "0ABC"),
            ("MOMO_ATTACHMENT_RECLAIM", "1"),
        ]))
        .expect("parses");
        assert!(local.is_none());
    }

    /// #6235 ④: the sweep judges its effective URL (the override, else the
    /// client one); outside plaintext refuses to boot, an unset huddle boots.
    #[test]
    fn huddle_sweep_outside_plaintext_url_refuses_to_boot_and_an_unset_huddle_still_boots() {
        let tick = Duration::from_secs(30);
        let sweep = |pairs: Vec<(&'static str, &'static str)>| {
            huddle_sweep_from(
                &move |key: &str| {
                    pairs
                        .iter()
                        .find(|(k, _)| *k == key)
                        .map(|(_, v)| (*v).to_string())
                },
                tick,
            )
        };
        let keys = [
            ("MOMO_LIVEKIT_API_KEY", "key"),
            ("MOMO_LIVEKIT_API_SECRET", "secret"),
        ];
        let with = |extra: &[(&'static str, &'static str)]| {
            let mut pairs = keys.to_vec();
            pairs.extend_from_slice(extra);
            sweep(pairs)
        };
        assert!(matches!(
            with(&[("MOMO_LIVEKIT_URL", "ws://media.example.com:7880")]),
            Err(ConfigError::PlaintextLiveKitUrl)
        ));
        assert!(matches!(
            with(&[
                ("MOMO_LIVEKIT_URL", "wss://media.example.com"),
                (
                    "MOMO_HUDDLE_SWEEP_LIVEKIT_URL",
                    "http://media.example.com:7880"
                ),
            ]),
            Err(ConfigError::PlaintextLiveKitUrl)
        ));
        assert!(matches!(
            sweep(vec![("MOMO_LIVEKIT_URL", "ws://media.example.com:7880")]),
            Ok(None)
        ));
        assert!(matches!(sweep(vec![]), Ok(None)));
        for allowed in [
            "ws://127.0.0.1:7880",
            "http://10.0.0.4:7880",
            "http://livekit:7880",
            "wss://media.example.com",
        ] {
            assert!(
                matches!(
                    with(&[("MOMO_HUDDLE_SWEEP_LIVEKIT_URL", allowed)]),
                    Ok(Some(_))
                ),
                "{allowed}"
            );
        }
    }

    #[test]
    fn log_filter_prefers_rust_log_then_the_compose_log_level() {
        assert_eq!(choose_log_filter(None, None), "info");
        assert_eq!(choose_log_filter(None, Some("debug")), "debug");
        assert_eq!(choose_log_filter(Some("warn"), Some("debug")), "warn");
    }

    /// The red test the packet asks for: a missing credential must never
    /// resolve into "run anyway and hope".
    ///
    /// The Swift notifier falls back to unsigned when no key is configured
    /// (`Config.swift:25-27`). Against the real relay that is a 403 → a
    /// permanent failure → a notification silently dropped and never retried.
    /// Delete the `(None, false) => Err(...)` arm and this goes red.
    #[test]
    fn an_enabled_drain_without_a_signing_key_refuses_to_boot() {
        let error = resolve_signing_posture(true, None, false)
            .expect_err("an enabled drain with no key and no opt-in must not boot");
        assert!(matches!(error, ConfigError::PushRelaySigningKeyMissing));

        // And the message has to tell the operator what to do about it.
        let rendered = error.to_string();
        assert!(rendered.contains("MOMO_PUSH_RELAY_PRIVATE_KEY_PATH"));
        assert!(rendered.contains("MOMO_PUSH_RELAY_ALLOW_UNSIGNED"));
    }

    #[test]
    fn unsigned_dispatch_requires_an_explicit_opt_in() {
        assert_eq!(
            resolve_signing_posture(true, None, true).unwrap(),
            SigningPosture::UnsignedByOptIn,
            "unsigned is reachable, but only by asking for it"
        );
        assert_eq!(
            resolve_signing_posture(true, Some("/run/keys/push.pem"), false).unwrap(),
            SigningPosture::Signed("/run/keys/push.pem".to_string())
        );
        assert_eq!(
            resolve_signing_posture(true, Some("/run/keys/push.pem"), true).unwrap(),
            SigningPosture::Signed("/run/keys/push.pem".to_string()),
            "a real key wins over the unsigned escape hatch"
        );
    }

    /// Default-off is an *explicit* disable, not a silent one: nothing is
    /// claimed, so nothing can be reported as delivered.
    #[test]
    fn the_drain_is_off_until_asked_for_and_then_needs_no_key_to_stay_off() {
        assert_eq!(
            resolve_signing_posture(false, None, false).unwrap(),
            SigningPosture::Disabled
        );
        assert_eq!(
            resolve_signing_posture(false, None, true).unwrap(),
            SigningPosture::Disabled,
            "a disabled drain never needs a credential"
        );
    }

    #[test]
    fn a_test_config_is_explicit_about_every_cadence() {
        let config = NotifierConfig::for_target("postgres://notifier@localhost/momo");
        assert_eq!(config.reconcile_interval, Duration::from_millis(300));
        assert_eq!(config.sweep_interval, Duration::from_millis(300));
        assert_eq!(config.lifecycle_claim_delay_seconds, 5);
        assert_eq!(config.host_offline_grace_seconds, 90);
        assert_eq!(config.tool_message_retention_days, 30);
        assert_eq!(config.tool_message_retention_batch, 100);
    }

    #[test]
    fn t7414_tool_message_retention_config_defaults_allows_zero_and_rejects_negative() {
        let lookup = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| (*v).to_string())
            }
        };
        assert_eq!(
            tool_message_retention_from(&lookup(&[])).unwrap(),
            (30, 100)
        );
        assert_eq!(
            tool_message_retention_from(&lookup(&[("MOMO_TOOL_MESSAGE_RETENTION_DAYS", "0")]))
                .unwrap(),
            (0, 100)
        );
        assert_eq!(
            tool_message_retention_from(&lookup(&[
                ("MOMO_TOOL_MESSAGE_RETENTION_DAYS", "14"),
                ("MOMO_TOOL_MESSAGE_RETENTION_BATCH", "50"),
            ]))
            .unwrap(),
            (14, 50)
        );
        assert_eq!(
            tool_message_retention_from(&lookup(&[("MOMO_TOOL_MESSAGE_RETENTION_BATCH", "0"),]))
                .unwrap()
                .1,
            1
        );
        assert_eq!(
            tool_message_retention_from(&lookup(&[("MOMO_TOOL_MESSAGE_RETENTION_BATCH", "9999"),]))
                .unwrap()
                .1,
            500
        );
        assert!(matches!(
            tool_message_retention_from(&lookup(&[("MOMO_TOOL_MESSAGE_RETENTION_DAYS", "-1")])),
            Err(ConfigError::MustBeNonNegative(
                "MOMO_TOOL_MESSAGE_RETENTION_DAYS"
            ))
        ));
        assert!(matches!(
            tool_message_retention_from(&lookup(&[("MOMO_TOOL_MESSAGE_RETENTION_DAYS", "abc")])),
            Err(ConfigError::NotANumber("MOMO_TOOL_MESSAGE_RETENTION_DAYS"))
        ));
    }
}
