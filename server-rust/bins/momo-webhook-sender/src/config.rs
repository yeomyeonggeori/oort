//! Sender configuration, sourced only from the environment.
//!
//! Keys are the Swift relay's verbatim (`relay/OutboxRelay/.../Config.swift`) so
//! one env block drives either implementation during the cutover — with one
//! deliberate addition: `WEBHOOK_SENDER_DATABASE_URL`, preferred over
//! `RELAY_DATABASE_URL`/`DATABASE_URL`, so an operator *can* give the sender its
//! own credential without being forced to.
//!
//! Nothing here is a `.env` reader and nothing is a baked-in credential: a
//! missing DB URL is a boot error, and so — since ADR-0004 증보 4 / #2066 — is a
//! missing `OUTBOUND_WEBHOOK_MASTER_KEY`. The old `JWT_HMAC` fallback is
//! **deleted**, exactly as the api deleted its own: an outbound secret is
//! *derived* from that key, so a process that quietly signs with a different
//! root than the api used to mint the subscriber's credential produces exactly
//! the symptomless mismatch #2066 exists to remove. "Keep using the one in use"
//! is now the backfill's job (`scripts/oort upgrade`), not this binary's guess —
//! and that matters most where no compose `:?` catches the omission first
//! (Railway injects variables per service; see `infra/railway/railway.json`).

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use momo_db::WorkerService;
use momo_outbox::{
    DEFAULT_WEBHOOK_LEASE_SECONDS, DEFAULT_WEBHOOK_RETENTION_SECONDS, MAX_WEBHOOK_LEASE_SECONDS,
    MIN_WEBHOOK_LEASE_SECONDS,
};
use momo_webhook::{DisableRule, SubscriptionFormat, DEFAULT_DISABLE_AFTER_FAILURES};

/// Default HTTP timeout for polling the private `GET /v1/status` endpoint (ADR-0234 D4 · #7789).
pub const DEFAULT_ALERT_STATUS_TIMEOUT_MS: u64 = 5_000;
/// Default installation alert monitor cadence in seconds (matches heartbeat cadence).
pub const DEFAULT_ALERT_POLL_INTERVAL_SECS: u64 = 30;

/// Time allowed for the destination's DNS answer and the address check, which
/// run before the HTTP client's own timer starts (#6746). A send is wrapped in
/// `request_timeout + RESOLVE_BUDGET`, so it has a hard upper bound.
pub const RESOLVE_BUDGET: Duration = Duration::from_secs(5);

/// How much longer than one bounded send a lease must last (#6746): DB round
/// trips around the send and clock differences between this process and
/// Postgres.
pub const LEASE_MARGIN: Duration = Duration::from_secs(10);

/// The relationship between the "stuck after" lease and the send timeout, made
/// concrete (#6746).
///
/// A row is sent only after its lease has been renewed to outlast one bounded
/// send (`send_budget + LEASE_MARGIN`), so the lease itself must never be
/// shorter than that: otherwise a slow-but-alive send would be reclaimed and
/// sent a second time by another sender. If the configured lease is shorter,
/// it is raised to the floor; if the timeout is so large that no lease within
/// `MAX_WEBHOOK_LEASE_SECONDS` can cover it, the timeout is lowered instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeasePlan {
    pub lease: Duration,
    pub request_timeout: Duration,
    /// One line for the boot log when a value was corrected.
    pub correction: Option<String>,
}

/// Apply the floor. Pure, so the rule is unit-tested without a database.
pub fn lease_plan(request_timeout: Duration, configured_lease: Duration) -> LeasePlan {
    let max_lease = Duration::from_secs(MAX_WEBHOOK_LEASE_SECONDS as u64);
    let mut notes = Vec::new();
    let max_timeout = max_lease - LEASE_MARGIN - RESOLVE_BUDGET;
    let request_timeout = if request_timeout > max_timeout {
        notes.push(format!(
            "WEBHOOK_SENDER_TIMEOUT_MS lowered to {} ms so a lease can cover one send",
            max_timeout.as_millis()
        ));
        max_timeout
    } else {
        request_timeout
    };
    let floor = request_timeout + RESOLVE_BUDGET + LEASE_MARGIN;
    // Whole seconds: the lease is stored and compared in seconds.
    let floor = Duration::from_secs(floor.as_secs() + u64::from(floor.subsec_nanos() > 0));
    let lease = if configured_lease < floor {
        notes.push(format!(
            "WEBHOOK_SENDER_STUCK_AFTER_SECONDS raised from {} to {} (must exceed one send: timeout + {} s)",
            configured_lease.as_secs(),
            floor.as_secs(),
            (RESOLVE_BUDGET + LEASE_MARGIN).as_secs()
        ));
        floor
    } else {
        configured_lease.min(max_lease)
    };
    LeasePlan {
        lease,
        request_timeout,
        correction: (!notes.is_empty()).then(|| notes.join("; ")),
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error(
        "set WEBHOOK_SENDER_DATABASE_URL (or RELAY_DATABASE_URL / DATABASE_URL) \
         to a BYPASSRLS role connection string"
    )]
    MissingDatabaseUrl,
    /// ADR-0004 증보 4 D2(a) / #2066. The sentence carries the **next action**,
    /// the same one the api prints, because fail-closed is only humane when the
    /// operator is told how to close it — the generator's add-only backfill
    /// copies the value already in use, so following it re-issues nothing.
    #[error(
        "set OUTBOUND_WEBHOOK_MASTER_KEY — outbound signing no longer falls back to JWT_HMAC \
(ADR-0004 증보 4). Run `scripts/oort upgrade` (or `scripts/self_host_env.sh --ensure-managed-keys`) \
to backfill the key already in use; it re-issues nothing. It must be the **same value the api \
has** — a sender signing with a different root than the api minted with is a silent mismatch."
    )]
    MissingSigningKey,
    #[error("{0} must be a number")]
    NotANumber(&'static str),
    /// #6746: `WEBHOOK_DISABLE_RULE` is a closed word.
    #[error("WEBHOOK_DISABLE_RULE must be consecutive_failures or legacy_5xx")]
    InvalidDisableRule,
    #[error("MOMO_INSTALLATION_ALERT_FORMAT must be oort, slack, or discord")]
    InvalidAlertFormat,
    #[error("OORT_STATUS_DISABLED_WORKERS accepts only webhook-sender, notifier, agent-worker")]
    InvalidDisabledWorker,
}

#[derive(Clone)]
pub struct SenderConfig {
    /// Connection string for the BYPASSRLS role. Never logged.
    pub database_url: String,
    pub max_connections: u32,
    /// `OUTBOUND_WEBHOOK_MASTER_KEY`, and nothing else (#2066: the `JWT_HMAC`
    /// fallback is deleted). Must equal the api's. **Never logged.**
    pub signing_master_key: String,
    /// Fallback poll cadence; NOTIFY provides the sub-second path.
    pub poll_interval: Duration,
    pub claim_batch_size: i64,
    /// Give up (`status='failed'`) once `attempts` reaches this.
    pub max_attempts: i32,
    /// Consecutive destination 5xx before the subscription is auto-disabled
    /// (`WEBHOOK_DISABLE_AFTER_5XX`, default 5, floor 1). Swift's
    /// `webhookDisableAfterServerFailures`. Read only under
    /// [`DisableRule::LegacyServer5xx`] (#6746).
    pub disable_after_server_failures: i32,
    /// #6746: which failures switch a subscription off (`WEBHOOK_DISABLE_RULE`,
    /// default `consecutive_failures`; `legacy_5xx` restores the 5xx-only rule).
    pub disable_rule: DisableRule,
    /// #6746: consecutive counted failures before the subscription is switched
    /// off under [`DisableRule::ConsecutiveFailures`]
    /// (`WEBHOOK_DISABLE_AFTER_FAILURES`, default 10, floor 1). 410 switches it
    /// off at once regardless.
    pub disable_after_failures: i32,
    /// #6746: finished delivery rows and their log lines are deleted after this
    /// (`WEBHOOK_DELIVERY_RETENTION_SECONDS`, default 7 days, floor 1 hour).
    pub retention: Duration,
    /// #6746: set by [`lease_plan`] when the env asked for a lease shorter than
    /// one send (or a timeout no lease can cover); logged once at boot.
    pub lease_correction: Option<String>,
    /// Per-request timeout. Swift's `HTTPClient.execute(timeout: .seconds(5))`.
    pub request_timeout: Duration,
    /// Duration a `processing` `webhook_delivery` row is held before reclaim
    /// returns it to `pending` (`WEBHOOK_SENDER_STUCK_AFTER_SECONDS`, default
    /// `DEFAULT_WEBHOOK_LEASE_SECONDS`, floor 1 s, #6691).
    pub processing_timeout: Duration,
    /// `MOMO_ENV=local` **and** `MOMO_EVENT_SUBSCRIPTION_ALLOW_HTTP=1`. Both
    /// halves required, so the flag cannot be effective in staging or prod.
    pub allow_development_http: bool,
    /// ADR-0171 D6. Exact lowercase `true` only.
    pub doorbell_enabled: bool,
    /// Cooldown window (D4). Default 60s.
    pub doorbell_cooldown: Duration,
    /// #3822: inside an open cooldown window, an `agent_job` wake fires at most once per
    /// this gap (flood bound). Never below 1 s.
    pub doorbell_urgent_gap: Duration,
    /// Per-doorbell POST timeout. Default 10s (D5).
    pub doorbell_timeout: Duration,
    /// Retries after the first attempt (D5 ≤2). Total attempts = 1 + this.
    pub doorbell_retries: u32,
    /// Rollback kill switch for Slack/Discord adapters (ADR-0233). Defaults to
    /// `true`; set `MOMO_EVENT_SUBSCRIPTION_ADAPTERS_ENABLED=false` to pause
    /// adapter deliveries without deleting subscriptions.
    pub adapters_enabled: bool,
    pub channel_subscriptions_enabled: bool,
    /// Minimum spacing between consecutive deliveries to the same Slack/Discord
    /// subscription (ADR-0233 D10, default 1,000 ms — Slack's 1 msg/sec/channel).
    pub adapter_min_interval: Duration,
    /// Maximum wait a sender sleeps inline before deferring back to `outbox` so
    /// one throttled subscription never blocks other subscriptions. Defaults to
    /// `0 ms` (non-blocking defer across tenants; tests or operators may raise).
    pub adapter_max_inline_wait: Duration,
    /// ADR-0233 (#7720): operator switch for `message.created` deliveries
    /// (`MOMO_EVENT_SUBSCRIPTION_MESSAGE_CREATED_ENABLED=true`, default off).
    pub message_created_enabled: bool,
    /// ADR-0233 (#7734): operator switch for `approval.resolved` and
    /// `subscription.disabled` deliveries
    /// (`MOMO_EVENT_SUBSCRIPTION_LIFECYCLE_EVENTS_ENABLED=true`, default off).
    pub lifecycle_events_enabled: bool,
    /// ADR-0171 증보 (#6712): narrow automatic doorbell wakes to delegated work
    /// (`agent_job`) and run notices (`agent_run`), ignoring plain channel
    /// messages. Default ON (`MOMO_DOORBELL_WORK_ONLY` unset/blank/`true`); any
    /// other value restores legacy every-message wakes.
    pub doorbell_work_only: bool,
    /// ADR-0171 증보 (#6712): maximum automatic doorbell fires per connection in
    /// any sliding 1-hour window (`MOMO_DOORBELL_HOURLY_CAP`). Never below 1.
    pub doorbell_hourly_cap: u32,
    pub alert_enabled: bool,
    pub alert_url: Option<String>,
    pub alert_format: SubscriptionFormat,
    pub alert_disabled_workers: BTreeSet<WorkerService>,
    /// Private-network `GET /v1/status` URL. Never logged or printed in `Debug`.
    pub alert_status_url: Option<String>,
    /// Read-only status token sent on `X-Oort-Status-Token`. Never logged or printed in `Debug`.
    pub alert_status_token: Option<String>,
    pub alert_status_timeout: Duration,
    pub alert_poll_interval: Duration,
    pub alert_migrations_dir: PathBuf,
}

impl std::fmt::Debug for SenderConfig {
    /// Hand-written: `signing_master_key` is a master key and `database_url`
    /// carries a password. A `{:?}` in a log line is how either reaches an
    /// aggregator.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SenderConfig")
            .field("claim_batch_size", &self.claim_batch_size)
            .field("max_attempts", &self.max_attempts)
            .field(
                "disable_after_server_failures",
                &self.disable_after_server_failures,
            )
            .field("request_timeout", &self.request_timeout)
            .field("processing_timeout", &self.processing_timeout)
            .field("disable_rule", &self.disable_rule)
            .field("disable_after_failures", &self.disable_after_failures)
            .field("retention", &self.retention)
            .field("allow_development_http", &self.allow_development_http)
            .field("doorbell_enabled", &self.doorbell_enabled)
            .field("doorbell_cooldown", &self.doorbell_cooldown)
            .field("doorbell_urgent_gap", &self.doorbell_urgent_gap)
            .field("adapters_enabled", &self.adapters_enabled)
            .field(
                "channel_subscriptions_enabled",
                &self.channel_subscriptions_enabled,
            )
            .field("message_created_enabled", &self.message_created_enabled)
            .field("lifecycle_events_enabled", &self.lifecycle_events_enabled)
            .field("adapter_min_interval", &self.adapter_min_interval)
            .field("doorbell_work_only", &self.doorbell_work_only)
            .field("doorbell_hourly_cap", &self.doorbell_hourly_cap)
            .field("alert_enabled", &self.alert_enabled)
            .field("alert_format", &self.alert_format)
            .field("alert_disabled_workers", &self.alert_disabled_workers)
            .field("alert_status_timeout", &self.alert_status_timeout)
            .field("alert_poll_interval", &self.alert_poll_interval)
            .finish_non_exhaustive()
    }
}

fn env(key: &str) -> Option<String> {
    match std::env::var(key) {
        Ok(value) if !value.trim().is_empty() => Some(value),
        _ => None,
    }
}

fn env_number<T: std::str::FromStr>(key: &'static str, fallback: T) -> Result<T, ConfigError> {
    match env(key) {
        Some(raw) => raw.parse::<T>().map_err(|_| ConfigError::NotANumber(key)),
        None => Ok(fallback),
    }
}

/// Default-on kill-switch parser matching the workspace convention
/// (`MOMO_SUBSCRIPTION_AGENTS_ENABLED`, `MOMO_HOSTED_INPLACE_GRANT_ENABLED`, …):
/// unset, blank, or exact `"true"` (after trim) = on; any other value = off.
pub fn doorbell_work_only_from_value(value: Option<&str>) -> bool {
    matches!(value.map(str::trim), None | Some("") | Some("true"))
}

pub fn parse_disabled_workers(raw: Option<&str>) -> Result<BTreeSet<WorkerService>, ConfigError> {
    let mut out = BTreeSet::new();
    for s in raw.unwrap_or_default().split(',').map(str::trim) {
        if !s.is_empty() {
            let w = WorkerService::parse(s).filter(|&w| w != WorkerService::Relay);
            out.insert(w.ok_or(ConfigError::InvalidDisabledWorker)?);
        }
    }
    Ok(out)
}

pub fn default_alert_migrations_dir() -> PathBuf {
    if let Some(dir) = env("MOMO_MIGRATIONS_DIR") {
        return PathBuf::from(dir);
    }
    let baked = Path::new("/opt/momo/migrations");
    if baked.is_dir() {
        baked.into()
    } else {
        momo_db::migrate::default_migrations_dir()
    }
}

impl SenderConfig {
    pub fn from_env() -> Result<SenderConfig, ConfigError> {
        let database_url = env("WEBHOOK_SENDER_DATABASE_URL")
            .or_else(|| env("RELAY_DATABASE_URL"))
            .or_else(|| env("DATABASE_URL"))
            .ok_or(ConfigError::MissingDatabaseUrl)?;
        let signing_master_key =
            env("OUTBOUND_WEBHOOK_MASTER_KEY").ok_or(ConfigError::MissingSigningKey)?;
        let poll_ms: u64 = env_number("WEBHOOK_SENDER_POLL_INTERVAL_MS", 300u64)?;
        let timeout_ms: u64 = env_number("WEBHOOK_SENDER_TIMEOUT_MS", 5_000u64)?;
        let stuck_after_secs: u64 = env_number(
            "WEBHOOK_SENDER_STUCK_AFTER_SECONDS",
            DEFAULT_WEBHOOK_LEASE_SECONDS as u64,
        )?;
        let disable_rule = match env("WEBHOOK_DISABLE_RULE") {
            Some(raw) => DisableRule::parse(&raw).ok_or(ConfigError::InvalidDisableRule)?,
            None => DisableRule::ConsecutiveFailures,
        };
        let af = match env("MOMO_INSTALLATION_ALERT_FORMAT") {
            Some(r) => {
                SubscriptionFormat::parse(r.trim()).ok_or(ConfigError::InvalidAlertFormat)?
            }
            None => SubscriptionFormat::Oort,
        };
        let ad = parse_disabled_workers(env("OORT_STATUS_DISABLED_WORKERS").as_deref())?;
        let at = env_number("MOMO_INSTALLATION_ALERT_STATUS_TIMEOUT_MS", 5_000u64)?;
        let ap = env_number("MOMO_INSTALLATION_ALERT_POLL_INTERVAL_SECONDS", 30u64)?;
        let retention_secs: u64 = env_number(
            "WEBHOOK_DELIVERY_RETENTION_SECONDS",
            DEFAULT_WEBHOOK_RETENTION_SECONDS as u64,
        )?;
        let plan = lease_plan(
            Duration::from_millis(timeout_ms.max(1)),
            Duration::from_secs(stuck_after_secs.clamp(
                MIN_WEBHOOK_LEASE_SECONDS as u64,
                MAX_WEBHOOK_LEASE_SECONDS as u64,
            )),
        );

        Ok(SenderConfig {
            database_url,
            max_connections: env_number("WEBHOOK_SENDER_DB_MAX_CONNECTIONS", 4u32)?,
            signing_master_key,
            poll_interval: Duration::from_millis(poll_ms.max(1)),
            claim_batch_size: env_number("WEBHOOK_SENDER_CLAIM_BATCH", 16i64)?,
            max_attempts: env_number("WEBHOOK_SENDER_MAX_ATTEMPTS", 8i32)?,
            disable_after_server_failures: env_number("WEBHOOK_DISABLE_AFTER_5XX", 5i32)?.max(1),
            disable_rule,
            disable_after_failures: env_number(
                "WEBHOOK_DISABLE_AFTER_FAILURES",
                DEFAULT_DISABLE_AFTER_FAILURES,
            )?
            .max(1),
            retention: Duration::from_secs(retention_secs.max(3_600)),
            request_timeout: plan.request_timeout,
            processing_timeout: plan.lease,
            lease_correction: plan.correction,
            allow_development_http: env("MOMO_ENV")
                .unwrap_or_else(|| "local".to_string())
                .trim()
                .eq_ignore_ascii_case("local")
                && env("MOMO_EVENT_SUBSCRIPTION_ALLOW_HTTP").as_deref() == Some("1"),
            doorbell_enabled: env("MOMO_DOORBELL_ENABLED")
                .as_deref()
                .is_some_and(|value| value.trim() == "true"),
            doorbell_cooldown: Duration::from_secs(env_number(
                "MOMO_DOORBELL_COOLDOWN_SECONDS",
                60u64,
            )?),
            doorbell_urgent_gap: Duration::from_secs(
                env_number("MOMO_DOORBELL_URGENT_GAP_SECONDS", 10u64)?.max(1),
            ),
            doorbell_timeout: Duration::from_millis(
                env_number("MOMO_DOORBELL_TIMEOUT_MS", 10_000u64)?.max(1),
            ),
            doorbell_retries: env_number("MOMO_DOORBELL_RETRIES", 2u32)?.min(2),
            adapters_enabled: !env("MOMO_EVENT_SUBSCRIPTION_ADAPTERS_ENABLED")
                .as_deref()
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("false")),
            channel_subscriptions_enabled: momo_webhook::channel_subscriptions_enabled(),
            message_created_enabled: momo_outbox::message_created_enabled_from_env(),
            lifecycle_events_enabled: momo_outbox::lifecycle_events_enabled_from_env(),
            adapter_min_interval: Duration::from_millis(
                env_number("WEBHOOK_ADAPTER_MIN_INTERVAL_MS", 1_000u64)?.min(60_000),
            ),
            adapter_max_inline_wait: Duration::from_millis(
                env_number("WEBHOOK_ADAPTER_MAX_INLINE_WAIT_MS", 0u64)?.min(10_000),
            ),
            doorbell_work_only: doorbell_work_only_from_value(
                env("MOMO_DOORBELL_WORK_ONLY").as_deref(),
            ),
            doorbell_hourly_cap: env_number(
                "MOMO_DOORBELL_HOURLY_CAP",
                momo_webhook::DEFAULT_DOORBELL_HOURLY_CAP,
            )?
            .max(1),
            alert_enabled: env("MOMO_INSTALLATION_ALERT_ENABLED").as_deref() == Some("true"),
            alert_url: env("MOMO_INSTALLATION_ALERT_URL").map(|v| v.trim().into()),
            alert_format: af,
            alert_disabled_workers: ad,
            alert_status_url: env("MOMO_INSTALLATION_ALERT_STATUS_URL").map(|v| v.trim().into()),
            alert_status_token: env("MOMO_INSTALLATION_ALERT_STATUS_TOKEN")
                .map(|v| v.trim().into()),
            alert_status_timeout: Duration::from_millis(at.max(1)),
            alert_poll_interval: Duration::from_secs(ap.max(1)),
            alert_migrations_dir: default_alert_migrations_dir(),
        })
    }

    /// Config for tests/embedding: everything explicit, nothing from env.
    pub fn for_target(
        database_url: impl Into<String>,
        signing_master_key: impl Into<String>,
    ) -> SenderConfig {
        SenderConfig {
            database_url: database_url.into(),
            max_connections: 4,
            signing_master_key: signing_master_key.into(),
            poll_interval: Duration::from_millis(300),
            claim_batch_size: 16,
            max_attempts: 8,
            disable_after_server_failures: 5,
            // The pre-#6746 rule, so conformance tests written against it keep
            // measuring it; tests of the #6746 rule opt in explicitly.
            disable_rule: DisableRule::LegacyServer5xx,
            disable_after_failures: DEFAULT_DISABLE_AFTER_FAILURES,
            retention: Duration::from_secs(DEFAULT_WEBHOOK_RETENTION_SECONDS as u64),
            lease_correction: None,
            request_timeout: Duration::from_secs(5),
            processing_timeout: Duration::from_secs(DEFAULT_WEBHOOK_LEASE_SECONDS as u64),
            allow_development_http: false,
            doorbell_enabled: false,
            doorbell_cooldown: Duration::from_secs(60),
            doorbell_urgent_gap: Duration::from_secs(10),
            doorbell_timeout: Duration::from_secs(10),
            doorbell_retries: 2,
            adapters_enabled: true,
            channel_subscriptions_enabled: false,
            message_created_enabled: false,
            lifecycle_events_enabled: false,
            adapter_min_interval: Duration::from_secs(1),
            adapter_max_inline_wait: Duration::ZERO,
            doorbell_work_only: true,
            doorbell_hourly_cap: momo_webhook::DEFAULT_DOORBELL_HOURLY_CAP,
            alert_enabled: false,
            alert_url: None,
            alert_format: SubscriptionFormat::Oort,
            alert_disabled_workers: BTreeSet::new(),
            alert_status_url: None,
            alert_status_token: None,
            alert_status_timeout: Duration::from_millis(DEFAULT_ALERT_STATUS_TIMEOUT_MS),
            alert_poll_interval: Duration::from_secs(DEFAULT_ALERT_POLL_INTERVAL_SECS),
            alert_migrations_dir: default_alert_migrations_dir(),
        }
    }

    pub fn with_doorbell_enabled(mut self, enabled: bool) -> SenderConfig {
        self.doorbell_enabled = enabled;
        self
    }

    pub fn with_adapters_enabled(mut self, enabled: bool) -> SenderConfig {
        self.adapters_enabled = enabled;
        self
    }

    pub fn with_channel_subscriptions_enabled(mut self, enabled: bool) -> SenderConfig {
        self.channel_subscriptions_enabled = enabled;
        self
    }

    pub fn with_message_created_enabled(mut self, enabled: bool) -> SenderConfig {
        self.message_created_enabled = enabled;
        self
    }

    pub fn with_lifecycle_events_enabled(mut self, enabled: bool) -> SenderConfig {
        self.lifecycle_events_enabled = enabled;
        self
    }

    pub fn with_adapter_pacing(
        mut self,
        min_interval: Duration,
        max_inline_wait: Duration,
    ) -> SenderConfig {
        self.adapter_min_interval = min_interval;
        self.adapter_max_inline_wait = max_inline_wait;
        self
    }

    pub fn with_doorbell_work_only(mut self, work_only: bool) -> SenderConfig {
        self.doorbell_work_only = work_only;
        self
    }

    pub fn with_doorbell_hourly_cap(mut self, cap: u32) -> SenderConfig {
        self.doorbell_hourly_cap = cap.max(1);
        self
    }
}

/// `RUST_LOG` wins, else the compose stack's `LOG_LEVEL`, else `info`. Same rule
/// as every other binary, kept per-binary because each process owns its own
/// environment contract.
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

    #[test]
    fn log_filter_prefers_rust_log_then_the_compose_log_level() {
        assert_eq!(choose_log_filter(None, None), "info");
        assert_eq!(choose_log_filter(None, Some("debug")), "debug");
        assert_eq!(choose_log_filter(Some("warn"), Some("debug")), "warn");
    }

    // -- ADR-0004 증보 4 / #2066 ------------------------------------------

    /// `SenderConfig::from_env` is this binary's only reader of these
    /// variables, so a lock held across set/read/restore makes them
    /// deterministic under the test harness's threads.
    static SENDER_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// The api refuses to boot without `OUTBOUND_WEBHOOK_MASTER_KEY`; this
    /// process must refuse on the same terms. A `JWT_HMAC` fallback here is
    /// worse than a missing key: the sender would sign with a root the api
    /// never minted with, and every delivery would fail the subscriber's
    /// verification with no boot error to point at. Railway is the live path —
    /// it injects variables per service, so "api has it, sender does not" is a
    /// reachable shape with no compose `:?` in the way.
    ///
    /// Restoring the `.or_else(|| env("JWT_HMAC"))` makes this RED.
    #[test]
    fn outbound_signing_has_no_jwt_hmac_fallback() {
        let guard = SENDER_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let restore: Vec<(&str, Option<String>)> = [
            "WEBHOOK_SENDER_DATABASE_URL",
            "RELAY_DATABASE_URL",
            "DATABASE_URL",
            "OUTBOUND_WEBHOOK_MASTER_KEY",
            "JWT_HMAC",
        ]
        .iter()
        .map(|key| (*key, std::env::var(key).ok()))
        .collect();

        // The DB URL is read first, so it has to be satisfied or this test
        // would measure `MissingDatabaseUrl` and prove nothing.
        std::env::set_var(
            "WEBHOOK_SENDER_DATABASE_URL",
            "postgres://momo_relay:fixture@127.0.0.1:1/momo",
        );
        std::env::remove_var("RELAY_DATABASE_URL");
        std::env::remove_var("DATABASE_URL");

        // The shape #2066 removes: the app JWT secret present, the master key
        // absent. Before this change it booted and signed with the JWT secret.
        std::env::remove_var("OUTBOUND_WEBHOOK_MASTER_KEY");
        std::env::set_var("JWT_HMAC", "jwt-secret-that-must-not-sign-webhooks");
        assert!(
            matches!(
                SenderConfig::from_env(),
                Err(ConfigError::MissingSigningKey)
            ),
            "an absent OUTBOUND_WEBHOOK_MASTER_KEY must refuse the boot, not fall back to JWT_HMAC"
        );

        // Present but empty — a platform variable set to "" is how an
        // un-backfilled install actually arrives.
        std::env::set_var("OUTBOUND_WEBHOOK_MASTER_KEY", "   ");
        assert!(
            matches!(
                SenderConfig::from_env(),
                Err(ConfigError::MissingSigningKey)
            ),
            "an empty OUTBOUND_WEBHOOK_MASTER_KEY is absence, not a key"
        );

        std::env::set_var("OUTBOUND_WEBHOOK_MASTER_KEY", "outbound-key");
        let config = SenderConfig::from_env().expect("both the DSN and the master key are present");
        assert_eq!(
            config.signing_master_key, "outbound-key",
            "the master key is the only signing root; JWT_HMAC must not reach it"
        );

        for (key, value) in restore {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        drop(guard);
    }

    /// Fail-closed is only humane when the sentence carries the next action —
    /// and it must never carry a value.
    #[test]
    fn the_missing_signing_key_sentence_names_the_backfill() {
        let rendered = ConfigError::MissingSigningKey.to_string();
        assert!(rendered.contains("OUTBOUND_WEBHOOK_MASTER_KEY"));
        assert!(
            rendered.contains("scripts/oort upgrade") && rendered.contains("--ensure-managed-keys"),
            "the sentence must name the backfill: {rendered}"
        );
    }

    /// Neither secret may be printable by accident.
    #[test]
    fn debug_never_prints_the_master_key_or_the_dsn() {
        let rendered = format!(
            "{:?}",
            SenderConfig::for_target("postgres://momo:hunter2@db/momo", "super-secret-master-key")
        );
        assert!(!rendered.contains("hunter2"), "{rendered}");
        assert!(!rendered.contains("super-secret-master-key"), "{rendered}");
    }

    // -- ADR-0171 증보 / #6712 --------------------------------------------

    #[test]
    fn doorbell_work_only_switch_defaults_on_and_turns_off_for_non_true_values() {
        assert!(doorbell_work_only_from_value(None));
        assert!(doorbell_work_only_from_value(Some("")));
        assert!(doorbell_work_only_from_value(Some("   ")));
        assert!(doorbell_work_only_from_value(Some("true")));
        assert!(doorbell_work_only_from_value(Some(" true ")));
        assert!(!doorbell_work_only_from_value(Some("false")));
        assert!(!doorbell_work_only_from_value(Some("0")));
        assert!(!doorbell_work_only_from_value(Some("off")));
        assert!(!doorbell_work_only_from_value(Some("True")));
    }

    #[test]
    fn doorbell_narrowing_and_hourly_cap_env_contract() {
        let guard = SENDER_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let restore: Vec<(&str, Option<String>)> = [
            "WEBHOOK_SENDER_DATABASE_URL",
            "RELAY_DATABASE_URL",
            "DATABASE_URL",
            "OUTBOUND_WEBHOOK_MASTER_KEY",
            "MOMO_DOORBELL_ENABLED",
            "MOMO_DOORBELL_WORK_ONLY",
            "MOMO_DOORBELL_HOURLY_CAP",
        ]
        .iter()
        .map(|key| (*key, std::env::var(key).ok()))
        .collect();

        std::env::set_var(
            "WEBHOOK_SENDER_DATABASE_URL",
            "postgres://momo_relay:fixture@127.0.0.1:1/momo",
        );
        std::env::set_var("OUTBOUND_WEBHOOK_MASTER_KEY", "outbound-key");
        std::env::remove_var("MOMO_DOORBELL_ENABLED");
        std::env::remove_var("MOMO_DOORBELL_WORK_ONLY");
        std::env::remove_var("MOMO_DOORBELL_HOURLY_CAP");

        // Fresh install defaults: doorbell gate stays OFF (Out of scope),
        // narrowing is ON, hourly cap is DEFAULT_DOORBELL_HOURLY_CAP.
        let defaults = SenderConfig::from_env().expect("defaults");
        assert!(!defaults.doorbell_enabled);
        assert!(defaults.doorbell_work_only);
        assert_eq!(
            defaults.doorbell_hourly_cap,
            momo_webhook::DEFAULT_DOORBELL_HOURLY_CAP
        );

        // AC6: kill switch turns narrowing off; AC3: hourly cap is configurable.
        std::env::set_var("MOMO_DOORBELL_WORK_ONLY", "false");
        std::env::set_var("MOMO_DOORBELL_HOURLY_CAP", "12");
        let custom = SenderConfig::from_env().expect("custom");
        assert!(!custom.doorbell_work_only);
        assert_eq!(custom.doorbell_hourly_cap, 12);

        // Fail-closed: 0 never disables the cap (clamped to 1).
        std::env::set_var("MOMO_DOORBELL_HOURLY_CAP", "0");
        let clamped = SenderConfig::from_env().expect("clamped");
        assert_eq!(clamped.doorbell_hourly_cap, 1);

        // Non-numeric hourly cap fails boot rather than silently falling back.
        std::env::set_var("MOMO_DOORBELL_HOURLY_CAP", "unlimited");
        assert!(matches!(
            SenderConfig::from_env(),
            Err(ConfigError::NotANumber("MOMO_DOORBELL_HOURLY_CAP"))
        ));

        for (key, value) in restore {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        drop(guard);
    }

    #[test]
    fn processing_timeout_defaults_and_clamps_to_bounds() {
        let guard = SENDER_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let restore: Vec<(&str, Option<String>)> = [
            "WEBHOOK_SENDER_DATABASE_URL",
            "OUTBOUND_WEBHOOK_MASTER_KEY",
            "WEBHOOK_SENDER_STUCK_AFTER_SECONDS",
        ]
        .iter()
        .map(|key| (*key, std::env::var(key).ok()))
        .collect();

        std::env::set_var(
            "WEBHOOK_SENDER_DATABASE_URL",
            "postgres://momo_relay:fixture@127.0.0.1:1/momo",
        );
        std::env::set_var("OUTBOUND_WEBHOOK_MASTER_KEY", "outbound-key");

        std::env::remove_var("WEBHOOK_SENDER_STUCK_AFTER_SECONDS");
        let default_cfg = SenderConfig::from_env().expect("default config");
        assert_eq!(
            default_cfg.processing_timeout,
            Duration::from_secs(DEFAULT_WEBHOOK_LEASE_SECONDS as u64)
        );

        assert!(
            default_cfg.lease_correction.is_none(),
            "the default lease already outlasts one default send"
        );

        // #6746: a lease shorter than one send is raised to the floor (timeout
        // 5 s + RESOLVE_BUDGET 5 s + LEASE_MARGIN 10 s), never left at 1 s where a
        // send still in flight would be reclaimed and sent twice.
        std::env::set_var("WEBHOOK_SENDER_STUCK_AFTER_SECONDS", "0");
        let floored = SenderConfig::from_env().expect("floored config");
        assert_eq!(floored.processing_timeout, Duration::from_secs(20));
        assert!(floored.processing_timeout > Duration::from_secs(MIN_WEBHOOK_LEASE_SECONDS as u64));
        assert!(floored.lease_correction.is_some());

        std::env::set_var("WEBHOOK_SENDER_STUCK_AFTER_SECONDS", "999999");
        let capped = SenderConfig::from_env().expect("capped config");
        assert_eq!(
            capped.processing_timeout,
            Duration::from_secs(MAX_WEBHOOK_LEASE_SECONDS as u64)
        );

        std::env::set_var("WEBHOOK_SENDER_STUCK_AFTER_SECONDS", "45");
        let custom = SenderConfig::from_env().expect("custom config");
        assert_eq!(custom.processing_timeout, Duration::from_secs(45));
        assert!(custom.lease_correction.is_none());

        for (key, value) in restore {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        drop(guard);
    }

    /// #6746: the lease is always longer than one bounded send, whichever of
    /// the two settings moved. Removing the floor (or computing it from the
    /// timeout alone) is RED here.
    #[test]
    fn the_lease_always_outlasts_one_bounded_send() {
        for (timeout_ms, lease_s) in [
            (5_000u64, 120u64),
            (5_000, 1),
            (30_000, 10),
            (90_000, 120),
            (1, 1),
            (60 * 60 * 1000, 120),
            (10 * 60 * 60 * 1000, 3_600),
        ] {
            let plan = lease_plan(
                Duration::from_millis(timeout_ms),
                Duration::from_secs(lease_s),
            );
            let one_send = plan.request_timeout + RESOLVE_BUDGET;
            assert!(
                plan.lease >= one_send + LEASE_MARGIN,
                "timeout {timeout_ms} ms / lease {lease_s} s -> {plan:?}"
            );
            assert!(plan.lease <= Duration::from_secs(MAX_WEBHOOK_LEASE_SECONDS as u64));
        }
        let untouched = lease_plan(Duration::from_secs(5), Duration::from_secs(120));
        assert_eq!(untouched.lease, Duration::from_secs(120));
        assert!(untouched.correction.is_none());
        let raised = lease_plan(Duration::from_secs(90), Duration::from_secs(60));
        assert_eq!(raised.lease, Duration::from_secs(105));
        assert!(raised.correction.is_some());
        let capped = lease_plan(
            Duration::from_secs(10 * 60 * 60),
            Duration::from_secs(3_600),
        );
        assert!(capped.request_timeout < Duration::from_secs(3_600));
        assert!(capped.correction.is_some());
    }

    #[test]
    fn the_disable_rule_defaults_to_consecutive_failures_and_refuses_other_words() {
        let guard = SENDER_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let restore: Vec<(&str, Option<String>)> = [
            "WEBHOOK_SENDER_DATABASE_URL",
            "OUTBOUND_WEBHOOK_MASTER_KEY",
            "WEBHOOK_DISABLE_RULE",
            "WEBHOOK_DISABLE_AFTER_FAILURES",
        ]
        .iter()
        .map(|key| (*key, std::env::var(key).ok()))
        .collect();
        std::env::set_var(
            "WEBHOOK_SENDER_DATABASE_URL",
            "postgres://momo_relay:fixture@127.0.0.1:1/momo",
        );
        std::env::set_var("OUTBOUND_WEBHOOK_MASTER_KEY", "outbound-key");
        std::env::remove_var("WEBHOOK_DISABLE_RULE");
        std::env::remove_var("WEBHOOK_DISABLE_AFTER_FAILURES");
        let default_cfg = SenderConfig::from_env().expect("default config");
        assert_eq!(default_cfg.disable_rule, DisableRule::ConsecutiveFailures);
        assert_eq!(default_cfg.disable_after_failures, 10);

        std::env::set_var("WEBHOOK_DISABLE_RULE", "legacy_5xx");
        let legacy = SenderConfig::from_env().expect("legacy config");
        assert_eq!(legacy.disable_rule, DisableRule::LegacyServer5xx);

        std::env::set_var("WEBHOOK_DISABLE_RULE", "never");
        assert!(matches!(
            SenderConfig::from_env(),
            Err(ConfigError::InvalidDisableRule)
        ));

        for (key, value) in restore {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        drop(guard);
    }
}
