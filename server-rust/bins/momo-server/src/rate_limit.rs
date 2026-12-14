//! Per-IP request rate limiting (MOMO-300), scoped to the public join and claim surfaces.
//!
//! Port of Swift `Middleware/RateLimitMiddleware.swift` — the sliding-window
//! limiter (:33-86), the client-IP resolution (:98-106), the 429 body (:108-118)
//! and the per-IP middleware (:161-200).
//!
//! ## Why this arrives with B4.3 rather than as a global middleware
//!
//! `POST /v1/join` and `POST /v1/claim` are the unauthenticated writes this
//! server mounts, and each accepts a bearer string in the body. Without a
//! limiter they are online guessing oracles against stored sha256 hashes.
//! "Far out of reach" is a property of the generator, not of the endpoint, and
//! an endpoint that will answer an unlimited number of guesses is a bad
//! endpoint regardless.
//!
//! So the limiter lands with the route that needs it, mounted on that route
//! only. What is **not** ported yet, and is recorded rather than implied:
//!
//! * the global mount over every path (Swift puts it on the root router);
//! * the Swift **global** per-member axis (`RATE_LIMIT_PER_MEMBER`, every
//!   authenticated route). What replaced it is narrower on purpose: the per-member
//!   **write** budget at the bottom of this file (#4234, ADR-0208 D10 증보), mounted
//!   on the five write endpoints (three surfaces) a member can flood, and spent in the
//!   handler, only when a request makes this server fetch from a remote site, by the
//!   two unfurl proxy reads (#4881, [`MemberWrite::UnfurlProxy`]). Other reads and the
//!   streaming `PATCH` have no per-member budget;
//! * the per-IP `audit_log` row. Swift never writes it for the per-IP axis either
//!   (:186-195), because that axis runs before any principal exists and
//!   `audit_log.workspace_id` is `NOT NULL`: a per-IP violation is a server log
//!   line on both servers. The per-**member** axis does have its row (Swift's
//!   `rate_limit.exceeded`), because it runs after the principal is known.
//!
//! ## v0 contract, stated because it is a real limitation
//!
//! In-process state. Counters reset on restart and are **not** shared between
//! replicas, so N replicas mean N times the limit. That is the same contract the
//! Swift server documents for the single-host v0 topology; a shared store is the
//! prerequisite for scaling the API out, not for shipping this.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use momo_auth::{Principal, PrincipalKind};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use momo_messaging::{
    pick_stricter_group_dm_cap, GroupDmCapExceeded, GroupDmCapKind, GroupDmCreationCaps,
    GROUP_DM_DAILY_WINDOW_SECS, GROUP_DM_HOURLY_WINDOW_SECS,
};
use momo_settings::{GuessRefused, PasswordGuessBudget};
use serde_json::json;
use uuid::Uuid;

use crate::config::RateLimitConfig;
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, audit_via_token_id};
use crate::{AppState, RateLimitState};

/// How many `check` calls pass before expired buckets are swept (Swift :79).
const SWEEP_INTERVAL: u32 = 4096;

/// What the limiter decided about one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Verdict {
    pub allowed: bool,
    /// Seconds until the oldest counted request leaves the window — the
    /// `Retry-After` value. Never 0 on a rejection: a client told to retry
    /// immediately would simply be rejected again.
    pub retry_after_seconds: u64,
    /// True for the first rejection of this key in the current burst, so a flood
    /// produces one log line rather than one per request.
    pub should_log: bool,
    /// Reservation that owns the first-denial log marker. Database-backed
    /// callers release it when their audit transaction fails, allowing a later
    /// denial to retry the bounded audit without opening a duplicate-write
    /// flood. Immediate log callers leave the reservation committed.
    pub(crate) log_reservation: Option<u64>,
}

#[derive(Debug, Default)]
struct Bucket {
    timestamps: Vec<Instant>,
    log_reservation: Option<u64>,
}

/// A sliding-window log keyed by an arbitrary string.
///
/// A window *log* rather than a counter because the log is what makes
/// `Retry-After` truthful: a fixed counter can only say "some time within the
/// window", and a client that retries on that guess arrives too early.
///
/// Memory is bounded by (active keys × limit) timestamps, plus the sweep.
#[derive(Debug, Default)]
pub struct SlidingWindowRateLimiter {
    buckets: Mutex<HashMap<String, Bucket>>,
    calls_since_sweep: Mutex<u32>,
    next_log_reservation: AtomicU64,
}

impl SlidingWindowRateLimiter {
    pub fn new() -> Self {
        SlidingWindowRateLimiter::default()
    }

    /// Without counting anything: is `key` already at `limit` inside the window? `Some(retry
    /// after seconds)` when it is. Used to turn an address away **before** the handler runs
    /// (the refused-credential budget of the runner routes), so an exhausted address no longer
    /// costs a transaction per guess.
    pub fn exhausted(&self, key: &str, limit: u32, window: Duration) -> Option<u64> {
        self.exhausted_at(key, limit, window, Instant::now())
    }

    /// [`exhausted`](Self::exhausted) with an injected clock and ceiling rounding matching
    /// [`check_many_at`](Self::check_many_at) so `Retry-After` is always sufficient.
    pub(crate) fn exhausted_at(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
        now: Instant,
    ) -> Option<u64> {
        if limit == 0 {
            return None;
        }
        let buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let bucket = buckets.get(key)?;
        let cutoff = now.checked_sub(window);
        let mut live: Vec<Instant> = bucket
            .timestamps
            .iter()
            .copied()
            .filter(|at| cutoff.is_none_or(|cutoff| *at > cutoff))
            .collect();
        if live.len() < limit as usize {
            return None;
        }
        live.sort_unstable();
        // The `limit`-th newest timestamp is the one that must age out before count < limit.
        let threshold = live[live.len() - limit as usize];
        let retry = window
            .checked_sub(now.saturating_duration_since(threshold))
            .unwrap_or_default();
        let retry_seconds = retry
            .as_secs()
            .saturating_add(u64::from(retry.subsec_nanos() != 0));
        Some(retry_seconds.max(1))
    }

    /// Record one committed event timestamp against `key` using `window` as the map's
    /// retention window (no cap refusal here — used by limiters that check before a DB
    /// transaction and record only after the write commits, so replays and rolled-back
    /// requests never consume a slot).
    pub(crate) fn record_at(&self, key: &str, window: Duration, now: Instant) {
        self.sweep_if_needed(window, now);
        let mut buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let cutoff = now.checked_sub(window);
        let bucket = buckets.entry(key.to_string()).or_default();
        bucket
            .timestamps
            .retain(|stamp| cutoff.is_none_or(|cutoff| *stamp > cutoff));
        bucket.timestamps.push(now);
    }

    /// Count one request against `key`. A `limit` of 0 disables the axis
    /// entirely (Swift :52-54), which is how an operator turns it off.
    pub fn check(&self, key: &str, limit: u32, window: Duration) -> Verdict {
        self.check_at(key, limit, window, Instant::now())
    }

    /// [`check`](Self::check) with an injected clock, so the window logic is
    /// testable without sleeping.
    pub fn check_at(&self, key: &str, limit: u32, window: Duration, now: Instant) -> Verdict {
        self.check_many_at(&[(key, limit)], window, now)[0]
    }

    /// Atomically admit a request against several independent keys.
    ///
    /// If any enabled key is full, none of the otherwise-open keys consume a
    /// timestamp. That makes the maximum denied-axis `Retry-After` truthful:
    /// retrying after it expires cannot discover that the rejected request
    /// silently filled another axis. The result order matches `checks`.
    pub fn check_many(&self, checks: &[(&str, u32)], window: Duration) -> Vec<Verdict> {
        self.check_many_at(checks, window, Instant::now())
    }

    /// [`check_many`](Self::check_many) with an injected clock.
    pub fn check_many_at(
        &self,
        checks: &[(&str, u32)],
        window: Duration,
        now: Instant,
    ) -> Vec<Verdict> {
        if checks.is_empty() {
            return Vec::new();
        }
        self.sweep_if_needed(window, now);

        let mut buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            // A poisoned lock means another thread panicked while holding it.
            // Recover the map rather than propagate the panic: a limiter that
            // cannot decide must not take the route down with it.
            Err(poisoned) => poisoned.into_inner(),
        };
        let cutoff = now.checked_sub(window);
        for (key, limit) in checks {
            if *limit == 0 {
                continue;
            }
            buckets
                .entry((*key).to_string())
                .or_default()
                .timestamps
                .retain(|stamp| cutoff.is_none_or(|cutoff| *stamp > cutoff));
        }

        let any_denied = checks.iter().any(|(key, limit)| {
            *limit > 0
                && buckets
                    .get(*key)
                    .is_some_and(|bucket| bucket.timestamps.len() >= *limit as usize)
        });

        checks
            .iter()
            .map(|(key, limit)| {
                if *limit == 0 {
                    return Verdict {
                        allowed: true,
                        retry_after_seconds: 0,
                        should_log: false,
                        log_reservation: None,
                    };
                }
                let bucket = buckets
                    .get_mut(*key)
                    .expect("enabled bucket was inserted before admission");
                if bucket.timestamps.len() >= *limit as usize {
                    let oldest = bucket.timestamps.first().copied().unwrap_or(now);
                    let retry = window
                        .checked_sub(now.saturating_duration_since(oldest))
                        .unwrap_or_default();
                    let retry_seconds = retry
                        .as_secs()
                        .saturating_add(u64::from(retry.subsec_nanos() != 0));
                    let log_reservation = if bucket.log_reservation.is_none() {
                        let reservation = self
                            .next_log_reservation
                            .fetch_add(1, Ordering::Relaxed)
                            .wrapping_add(1);
                        bucket.log_reservation = Some(reservation);
                        Some(reservation)
                    } else {
                        None
                    };
                    Verdict {
                        allowed: false,
                        retry_after_seconds: retry_seconds.max(1),
                        should_log: log_reservation.is_some(),
                        log_reservation,
                    }
                } else {
                    if !any_denied {
                        bucket.timestamps.push(now);
                        bucket.log_reservation = None;
                    }
                    Verdict {
                        allowed: true,
                        retry_after_seconds: 0,
                        should_log: false,
                        log_reservation: None,
                    }
                }
            })
            .collect()
    }

    /// Release an uncommitted first-denial marker iff this caller still owns
    /// it. The reservation comparison prevents a late failing transaction from
    /// clearing a newer window's marker after the bucket was reused.
    pub(crate) fn release_log_reservation(&self, key: &str, reservation: u64) {
        let mut buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(bucket) = buckets.get_mut(key) {
            if bucket.log_reservation == Some(reservation) {
                bucket.log_reservation = None;
            }
        }
    }

    /// Take back the one timestamp a `check_at(key, _, _, at)` admitted at exactly `at`,
    /// as if that request had not been counted. For a caller that claimed a single-use
    /// slot ahead of the work it guards and must give it back when the work did not
    /// happen ([`audit_denial_once`]). A no-op when no such timestamp is there.
    pub(crate) fn forget_at(&self, key: &str, at: Instant) {
        let mut buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(bucket) = buckets.get_mut(key) {
            if let Some(position) = bucket.timestamps.iter().rposition(|stamp| *stamp == at) {
                bucket.timestamps.remove(position);
            }
        }
    }

    /// Drop buckets whose entries have all left the window (Swift :77-85).
    fn sweep_if_needed(&self, window: Duration, now: Instant) {
        let due = {
            let mut calls = match self.calls_since_sweep.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            *calls += 1;
            if *calls < SWEEP_INTERVAL {
                return;
            }
            *calls = 0;
            true
        };
        if !due {
            return;
        }
        self.forget_stale_at(window, now);
    }

    /// Drop every bucket whose entries have all left `window` as of `now`, whatever the call
    /// count. For a map with one window of its own ([`PasswordGuessLimiter`]), whose owner
    /// sweeps on the clock as well as on the count.
    pub(crate) fn forget_stale_at(&self, window: Duration, now: Instant) {
        let cutoff = now.checked_sub(window);
        let mut buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        buckets.retain(|_, bucket| {
            cutoff.is_none_or(|cutoff| bucket.timestamps.iter().any(|stamp| *stamp > cutoff))
        });
    }

    /// Drop `key` if every entry it holds has left `window` as of `now` (a no-op otherwise, or
    /// when it is not there). For [`PasswordGuessLimiter`], which forgets keys in the order
    /// their entries expire.
    pub(crate) fn forget_key_if_stale(&self, key: &str, window: Duration, now: Instant) {
        let Some(cutoff) = now.checked_sub(window) else {
            return;
        };
        let mut buckets = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let stale = buckets
            .get(key)
            .is_some_and(|bucket| bucket.timestamps.iter().all(|stamp| *stamp <= cutoff));
        if stale {
            buckets.remove(key);
        }
    }

    /// How many keys the map holds right now, live or not yet swept.
    #[cfg(test)]
    pub(crate) fn key_count(&self) -> usize {
        match self.buckets.lock() {
            Ok(guard) => guard.len(),
            Err(poisoned) => poisoned.into_inner().len(),
        }
    }
}

/// The hourly row budget of the Agent Port call trace, one per credential (ADR-0200 증보 4, #4618).
///
/// A type of its own, with the limit and the window fixed in it, so the trace cannot be pointed at
/// the shared Agent Port limiter by accident: that map is swept by whichever call triggers the
/// sweep, with **that call's** window (60 s for the admission axes), and a sweep at the wrong
/// window silently forgets an hour-long bucket — the same hazard `RateLimitState::member_writes`
/// exists to avoid. Here the sweep always runs at the budget's own hour, so a bucket lives exactly
/// as long as its newest stamp is inside the hour.
///
/// Stop recording, never delete (ADR-0200 T3): once a credential has spent its rows the trace is
/// silent for it until the hour passes; the calls themselves are not limited by this.
#[derive(Debug, Default)]
pub struct CallTraceBudget {
    limiter: SlidingWindowRateLimiter,
}

impl CallTraceBudget {
    /// Rows one credential may leave in an hour. A 15-minute routine makes a few dozen calls an
    /// hour; a runaway client is bounded to this however hard it hammers.
    pub const PER_HOUR: u32 = 240;
    pub const WINDOW: Duration = Duration::from_secs(3600);

    /// Spend one row for `credential` now. `allowed == false` means the budget is spent;
    /// `should_log` is true once per burst, so the cap is announced once, not per call.
    pub fn admit(&self, credential: Uuid) -> Verdict {
        self.admit_at(credential, Instant::now())
    }

    /// [`admit`](Self::admit) with an injected clock.
    pub fn admit_at(&self, credential: Uuid, now: Instant) -> Verdict {
        self.limiter
            .check_at(&credential.to_string(), Self::PER_HOUR, Self::WINDOW, now)
    }
}

/// The client address to limit on: the first `X-Forwarded-For` hop when present,
/// else the socket peer (Swift `clientIP` :98-106).
///
/// v0 caveat, documented on both servers: a directly exposed API trusts the
/// header as written. Behind the deployed reverse proxy the header is the only
/// way to see past the proxy's own address, and trusting it there is correct;
/// the fix for a direct deployment is a trusted-proxy list, not dropping the
/// header.
///
/// `None` — no header and no peer address, which is what an in-process test
/// server without `ConnectInfo` produces — means **do not block**, exactly as
/// Swift returns early on a missing peer (:177-180). A limiter that cannot name
/// the caller cannot fairly limit them.
pub fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> Option<String> {
    if let Some(forwarded) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        let first = forwarded.split(',').next().unwrap_or("").trim();
        if !first.is_empty() {
            return Some(first.to_string());
        }
    }
    peer.map(|address| address.ip().to_string())
}

/// The 429, with the `Retry-After` a client should honour. The body is the
/// standard error envelope, so a client that parses every other error parses
/// this one (Swift sends the same `{"error":{"message":"rate limit exceeded"}}`).
pub(crate) fn too_many_requests(retry_after_seconds: u64) -> Response {
    let mut response =
        ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded").into_response();
    if let Ok(value) = retry_after_seconds.to_string().parse() {
        response.headers_mut().insert("retry-after", value);
    }
    response
}

/// Per-IP gate for the public join route.
///
/// Mounted with `route_layer` on `/v1/join` only — see the module docs for what
/// is deliberately not covered yet.
pub async fn per_ip(State(state): State<AppState>, request: Request, next: Next) -> Response {
    gate_per_ip(
        state,
        request,
        next,
        "ip",
        |config| config.per_ip_limit,
        "/v1/join",
    )
    .await
}

/// Per-IP gate for the public claim route. Independent key prefix and budget
/// from join so the two surfaces cannot starve each other.
pub async fn per_ip_claim(State(state): State<AppState>, request: Request, next: Next) -> Response {
    gate_per_ip(
        state,
        request,
        next,
        "ip:claim",
        |config| config.claim_per_ip_limit,
        "/v1/claim",
    )
    .await
}

/// Per-IP gate for public device-link redeem. Reuses the claim budget (no new
/// env) on an independent key so claim traffic cannot starve QR redeem.
pub async fn per_ip_device_link(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    gate_per_ip(
        state,
        request,
        next,
        "ip:device-link",
        |config| config.claim_per_ip_limit,
        "/v1/auth/device-link/redeem",
    )
    .await
}

/// Per-IP gate for the GitHub App manifest callback (ADR-0205 D2). Reuses the claim budget (no
/// new env) on an independent key so it cannot starve — or be starved by — claim / QR redeem.
pub async fn per_ip_github_callback(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    gate_per_ip(
        state,
        request,
        next,
        "ip:github-callback",
        |config| config.claim_per_ip_limit,
        "/v1/integrations/github/app/callback",
    )
    .await
}

/// Per-IP gate for GitHub's setup-URL redirect (ADR-0205 D3). Same claim budget, own key.
pub async fn per_ip_github_setup(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    gate_per_ip(
        state,
        request,
        next,
        "ip:github-setup",
        |config| config.claim_per_ip_limit,
        "/v1/integrations/github/setup",
    )
    .await
}

/// Per-IP budget for **refused** upload capabilities (#2628; #2631 review R12).
///
/// Mounted with `route_layer` on `/__momo_stub/drive/uploads/{token}`, but it
/// lets the handler decide first: the handler answers **404** for every
/// capability it refuses — malformed, unknown, spent or expired — and for
/// nothing else. Most of those refusals come before a byte of the body is read;
/// a capability that was live when its body started and was spent by a
/// concurrent PUT, or expired, before the body finished is refused after it.
/// Only that 404 spends the address's budget; once it is spent, the address's
/// refusals become 429s.
///
/// A live capability is never refused on this axis and spends none of it.
/// Where every client reaches the api from the edge's own address — Fly T1's
/// TCP passthrough, a Cloudflare tunnel, Railway without `X-Real-IP` — one
/// address is the whole instance, and a budget that counted every PUT would let
/// an anonymous fake-token flood refuse every real attachment and avatar upload.
///
/// **This budget does not slow guessing.** The handler runs first, so a PUT
/// from an address whose budget is spent is still handled in full: a wrong
/// token gets 429 where it would have got 404, a live one lands as before. All
/// the budget adds is 429 + `Retry-After`, and one WARN line per burst, on one
/// address's excess refusals. The defence against guessing is the token: 122
/// random bits (UUIDv4), spent by its first upload, dead after
/// `momo_drive::UPLOAD_SESSION_TTL`.
///
/// The surface logged is the route's shape: the token in the path is a
/// capability and never reaches a log line.
pub async fn per_ip_drive_upload(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let config: &RateLimitConfig = &state.rate_limit.config;
    let limit = config.drive_upload_per_ip_limit;
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| *address);
    let ip = client_ip(request.headers(), peer);

    let response = next.run(request).await;
    if limit == 0 || response.status() != StatusCode::NOT_FOUND {
        return response;
    }
    let Some(ip) = ip else {
        return response;
    };
    let verdict = state.rate_limit.limiter.check(
        &format!("{DRIVE_UPLOAD_KEY}:{ip}"),
        limit,
        Duration::from_secs(config.window_seconds),
    );
    if verdict.allowed {
        return response;
    }
    if verdict.should_log {
        tracing::warn!(
            ip = %ip,
            limit,
            window_seconds = config.window_seconds,
            surface = "PUT /__momo_stub/drive/uploads/{token}",
            "rate limit exceeded (per-ip, refused upload capabilities)"
        );
    }
    too_many_requests(verdict.retry_after_seconds)
}

/// A per-IP budget that only **refused credentials** spend (#3505): the handler
/// runs first and a `401` counts against the caller's address; once the budget is
/// spent the address's refusals become `429` + `Retry-After`. An accepted request
/// spends nothing, so a runner polling every few seconds is never throttled.
pub(crate) async fn per_ip_refused(
    state: AppState,
    request: Request,
    next: Next,
    key_prefix: &'static str,
    limit_of: fn(&RateLimitConfig) -> u32,
) -> Response {
    per_ip_refused_by(
        state,
        request,
        next,
        key_prefix,
        None,
        limit_of,
        StatusCode::UNAUTHORIZED,
    )
    .await
}

/// [`per_ip_refused`] for a surface whose one refusal is a different status. `refused` is the
/// status that spends the address's budget; every other answer — a served response above all —
/// spends nothing. #4820 C2a: the self-media route answers every refusal with one 404. (Since #5072 one thing it
/// answers is not charged: an archive that failed behind a token that was already spent is a 502 — it is not a
/// guess, and a storage outage must not lock a workspace's pictures out.)
///
/// `scope` splits one surface's budget further than the address: `Some(scope)` is a second part of
/// the key (`{key_prefix}:{scope}:{ip}`), so two scopes on one address never share a budget. The
/// caller validates the scope from the request line (a canonical id or a fixed word, never a raw
/// client string) and pairs a scoped budget with an address-wide one, because a caller who can pick
/// the scope can also rotate it: see [`per_ip_self_media_ceiling`]. Both the pre-check and the spend
/// below take their key from [`refused_key`], so they can never disagree about whose budget it is.
pub(crate) async fn per_ip_refused_by(
    state: AppState,
    request: Request,
    next: Next,
    key_prefix: &'static str,
    scope: Option<&str>,
    limit_of: fn(&RateLimitConfig) -> u32,
    refused: StatusCode,
) -> Response {
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| *address);
    let ip = client_ip(request.headers(), peer);
    refused_budget_for(
        state, request, next, key_prefix, scope, ip, limit_of, refused,
    )
    .await
}

/// [`per_ip_refused_by`] for a caller the surface has already named: `ip` is the budget's key (`None`
/// does not limit — a limiter that cannot name the caller cannot fairly limit them). Split out for the
/// Agent Port upload road (#6013, ADR-0151 증보 10 P3 5), whose key depends on the operator's edge
/// setting rather than on [`client_ip`] as written.
#[allow(clippy::too_many_arguments)]
async fn refused_budget_for(
    state: AppState,
    request: Request,
    next: Next,
    key_prefix: &'static str,
    scope: Option<&str>,
    ip: Option<String>,
    limit_of: fn(&RateLimitConfig) -> u32,
    refused: StatusCode,
) -> Response {
    let config: &RateLimitConfig = &state.rate_limit.config;
    let limit = limit_of(config);
    // Pre-check: an address whose refused-credential budget is already spent is turned away
    // before the handler (and its database transaction) runs.
    if let Some(ip) = ip.as_deref() {
        if let Some(retry_after) = state.rate_limit.limiter.exhausted(
            &refused_key(key_prefix, scope, ip),
            limit,
            Duration::from_secs(config.window_seconds),
        ) {
            return too_many_requests(retry_after);
        }
    }

    let response = next.run(request).await;
    if limit == 0 || response.status() != refused {
        return response;
    }
    let Some(ip) = ip else {
        return response;
    };
    let verdict = state.rate_limit.limiter.check(
        &refused_key(key_prefix, scope, &ip),
        limit,
        Duration::from_secs(config.window_seconds),
    );
    if verdict.allowed {
        return response;
    }
    if verdict.should_log {
        tracing::warn!(
            ip = %ip,
            limit,
            window_seconds = config.window_seconds,
            surface = key_prefix,
            scope = scope.unwrap_or("-"),
            "rate limit exceeded (per-ip, refused credentials)"
        );
    }
    too_many_requests(verdict.retry_after_seconds)
}

/// The limiter key of one refused-credential budget: `{key_prefix}:{ip}`, or
/// `{key_prefix}:{scope}:{ip}` when the surface splits its budget by scope. A scope never contains
/// `:`, so an IPv6 address after it cannot be read as part of it.
fn refused_key(key_prefix: &str, scope: Option<&str>, ip: &str) -> String {
    match scope {
        Some(scope) => format!("{key_prefix}:{scope}:{ip}"),
        None => format!("{key_prefix}:{ip}"),
    }
}

/// Budget for **refused** self-media addresses (#4820 C2a): the public
/// `GET /v1/self-media/{ws}/{token}` answers one 404 for everything it refuses (unknown, other
/// workspace, expired, spent, run over, not the requester's file). Only that 404 spends the
/// budget, and a key whose budget is spent is turned away (429 + `Retry-After`) before the handler
/// and its database transaction run. A served picture spends nothing, and neither does the 502 a caller who
/// has already spent a good token is told when the archive behind it failed (#5072, ADR-0151 증보 6).
///
/// **Its own limit, split by the workspace in the path** (security review L7). The co-hosted
/// Hermes reaches the api from one address for every workspace, and its picture tool lets any
/// well-shaped address through, so a budget keyed by address alone let one model's invented
/// addresses spend what every workspace's real ones needed. The key is now the address *and* the
/// path's workspace, and the number is [`RateLimitConfig::self_media_per_workspace_limit`], not the
/// claim budget. The address-wide ceiling that keeps this split from being a way around the limit
/// is [`per_ip_self_media_ceiling`], mounted on the same route.
pub async fn per_ip_self_media(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let scope = self_media_scope(request.uri().path());
    per_ip_refused_by(
        state,
        request,
        next,
        "ip:self-media",
        Some(&scope),
        |config| config.self_media_per_workspace_limit,
        StatusCode::NOT_FOUND,
    )
    .await
}

/// How many workspaces' worth of the per-workspace limit one address may be refused across **all**
/// workspaces in a window. Real traffic is refused almost never (a served picture spends nothing; a
/// refusal is a token that expired or was used twice), so this sits far above anything it produces.
const SELF_MEDIA_ADDRESS_CEILING_FACTOR: u32 = 10;

/// The address-wide ceiling on **refused** self-media addresses — the other half of the split in
/// [`per_ip_self_media`]. A budget per workspace id alone is one the caller can walk around: the
/// path names the workspace, so a caller who rotates it never spends the same budget twice and every
/// guess would cost a database transaction again. This one counts the address's refusals whichever
/// workspace the path names (`limit × SELF_MEDIA_ADDRESS_CEILING_FACTOR`, 300 by default), so a flood
/// that rotates ids is cut off at that number and the number of workspace buckets one address can
/// make is bounded by it.
///
/// What it costs: an address that really sends more refusals than that in a window — only Hermes,
/// only in a flood — is turned away for every workspace until the window passes. That is the
/// availability trade the split moves from "30 refusals" to "300", and no further: below it, one
/// workspace's refusals touch only that workspace's budget.
pub async fn per_ip_self_media_ceiling(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    per_ip_refused_by(
        state,
        request,
        next,
        "ip:self-media-all",
        None,
        |config| {
            config
                .self_media_per_workspace_limit
                .saturating_mul(SELF_MEDIA_ADDRESS_CEILING_FACTOR)
        },
        StatusCode::NOT_FOUND,
    )
    .await
}

/// The bucket one self-media request is charged to when the path's workspace is not written as a
/// canonical id (anything else: not a uuid, upper case, percent-encoded, no path at all).
const SELF_MEDIA_OTHER_SCOPE: &str = "other";

/// Which workspace's budget a self-media request spends: the id in `/v1/self-media/{ws}/…`,
/// when it is spelled exactly as the handler accepts it (lowercase, hyphenated), else
/// [`SELF_MEDIA_OTHER_SCOPE`]. Taken from the request line without decoding it, so it can neither
/// fail nor disagree about what was asked: a spelling the handler would decode into a real
/// workspace (a percent-encoded digit) lands in the shared `other` bucket — still counted, never
/// free.
fn self_media_scope(path: &str) -> String {
    path.strip_prefix(momo_messaging::SELF_MEDIA_PATH_PREFIX)
        .and_then(|rest| rest.split('/').next())
        .filter(|segment| Uuid::parse_str(segment).is_ok_and(|id| id.to_string() == *segment))
        .map_or_else(|| SELF_MEDIA_OTHER_SCOPE.to_string(), str::to_string)
}

/// Budget for **refused** agent-media write addresses (ADR-0151 증보 8 W12, #5371) — the twin of
/// [`per_ip_self_media`] for `PUT /v1/agent-media/{ws}/{token}`: the same limit
/// ([`RateLimitConfig::self_media_per_workspace_limit`]) and the same per-(address, path workspace)
/// shape, in **buckets of its own** (a refused read address never spends a write address's budget, or
/// the reverse). Only the route's one 404 (a refusal that depends on the token) spends it; a 405 is
/// answered by the router before this layer, and the 411/413/503 refusals are made before the
/// database and spend nothing.
pub async fn per_ip_agent_media(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let scope = agent_media_scope(request.uri().path());
    per_ip_refused_by(
        state,
        request,
        next,
        "ip:agent-media",
        Some(&scope),
        |config| config.self_media_per_workspace_limit,
        StatusCode::NOT_FOUND,
    )
    .await
}

/// The address-wide ceiling on **refused** agent-media addresses — the other half of
/// [`per_ip_agent_media`], for the reason [`per_ip_self_media_ceiling`] gives (a caller who rotates the
/// workspace in the path never spends the same bucket twice).
pub async fn per_ip_agent_media_ceiling(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    per_ip_refused_by(
        state,
        request,
        next,
        "ip:agent-media-all",
        None,
        |config| {
            config
                .self_media_per_workspace_limit
                .saturating_mul(SELF_MEDIA_ADDRESS_CEILING_FACTOR)
        },
        StatusCode::NOT_FOUND,
    )
    .await
}

/// [`self_media_scope`] for the write prefix: the canonical workspace id in
/// `/v1/agent-media/{ws}/…`, else the shared `other` bucket.
fn agent_media_scope(path: &str) -> String {
    path.strip_prefix(momo_messaging::AGENT_MEDIA_PATH_PREFIX)
        .and_then(|rest| rest.split('/').next())
        .filter(|segment| Uuid::parse_str(segment).is_ok_and(|id| id.to_string() == *segment))
        .map_or_else(|| SELF_MEDIA_OTHER_SCOPE.to_string(), str::to_string)
}

/// ADR-0151 증보 10 P3 5 · PA4 (#6013) — **who** an Agent Port upload request is, for its refusal budget.
///
/// The prefix is public (the edge does not block it), so the key must be the real caller behind the
/// public edge, and a header a caller writes must not choose it:
///
/// * the operator declared a trusted edge (`MOMO_AGENT_UPLOADS_TRUSTED_EDGE=true`): the first
///   `X-Forwarded-For` hop, as the edge wrote it ([`client_ip`]);
/// * otherwise: the socket peer, and `X-Forwarded-For` is not read at all.
fn agent_uploads_caller(state: &AppState, request: &Request) -> Option<String> {
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| *address);
    if state.agent_uploads.config.trusted_edge {
        client_ip(request.headers(), peer)
    } else {
        peer.map(|address| address.ip().to_string())
    }
}

/// The one key of the prefix-wide ceiling when the edge is not trusted: every caller is the same caller.
const AGENT_UPLOADS_ANY_CALLER: &str = "any";

/// Budget for **refused** Agent Port upload addresses (ADR-0151 증보 10 P3 5, #6013): the first of the two
/// layers, keyed by the caller ([`agent_uploads_caller`]) and the workspace the path names, in buckets of
/// its own (the worker road's and the read road's are never spent here). Only the route's one 404 spends
/// it; a 405, 411, 413 or 503 is decided before the token and spends nothing.
pub async fn per_ip_agent_uploads(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let scope = agent_uploads_scope(request.uri().path());
    let ip = agent_uploads_caller(&state, &request);
    refused_budget_for(
        state,
        request,
        next,
        "ip:agent-uploads",
        Some(&scope),
        ip,
        |config| config.self_media_per_workspace_limit,
        StatusCode::NOT_FOUND,
    )
    .await
}

/// The second layer (P3 5 ②): the caller's budget across **every** workspace id in the path, so rotating
/// the id does not walk around the first layer. With no trusted edge it keys on nobody in particular and is
/// one ceiling for the whole prefix (PA4): a caller who could choose its own address cannot choose a fresh
/// bucket. The price, accepted by the amendment: while that ceiling is spent, real uploads wait as well.
pub async fn agent_uploads_ceiling(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let ip = if state.agent_uploads.config.trusted_edge {
        agent_uploads_caller(&state, &request)
    } else {
        Some(AGENT_UPLOADS_ANY_CALLER.to_string())
    };
    refused_budget_for(
        state,
        request,
        next,
        "ip:agent-uploads-all",
        None,
        ip,
        |config| {
            config
                .self_media_per_workspace_limit
                .saturating_mul(SELF_MEDIA_ADDRESS_CEILING_FACTOR)
        },
        StatusCode::NOT_FOUND,
    )
    .await
}

/// [`self_media_scope`] for the upload prefix: the canonical workspace id in `/v1/agent-uploads/{ws}/…`,
/// else the shared `other` bucket.
fn agent_uploads_scope(path: &str) -> String {
    path.strip_prefix(momo_messaging::AGENT_UPLOADS_PATH_PREFIX)
        .and_then(|rest| rest.split('/').next())
        .filter(|segment| Uuid::parse_str(segment).is_ok_and(|id| id.to_string() == *segment))
        .map_or_else(|| SELF_MEDIA_OTHER_SCOPE.to_string(), str::to_string)
}

/// The upload budget's own key prefix — never the join/claim prefixes, so
/// spending one surface's budget cannot refuse another's (#2631 review S10).
const DRIVE_UPLOAD_KEY: &str = "ip:drive-upload";

async fn gate_per_ip(
    state: AppState,
    request: Request,
    next: Next,
    key_prefix: &'static str,
    limit_of: fn(&RateLimitConfig) -> u32,
    surface: &'static str,
) -> Response {
    let config: &RateLimitConfig = &state.rate_limit.config;
    let limit = limit_of(config);
    if limit == 0 {
        return next.run(request).await;
    }
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| *address);
    let Some(ip) = client_ip(request.headers(), peer) else {
        return next.run(request).await;
    };

    let verdict = state.rate_limit.limiter.check(
        &format!("{key_prefix}:{ip}"),
        limit,
        Duration::from_secs(config.window_seconds),
    );
    if verdict.allowed {
        return next.run(request).await;
    }
    if verdict.should_log {
        // The path is a fixed literal here, and the IP is not a secret. The
        // request body — which carries a token — is never touched.
        tracing::warn!(
            ip = %ip,
            limit,
            window_seconds = config.window_seconds,
            surface,
            "rate limit exceeded (per-ip)"
        );
    }
    too_many_requests(verdict.retry_after_seconds)
}

// ---------------------------------------------------------------------------
// #4234 — the per-member write budget (ADR-0208 D10 증보)
// ---------------------------------------------------------------------------
//
// Five write endpoints (three surfaces) are mounted behind `require_principal` and each does
// work out of proportion to its request line: a message send is a channel-seq bump + a
// message row + an outbox row (+ mention routing) in one transaction, an upload
// start is a Google Drive API call plus a `pending` row, and a scheduled-message
// create/edit is a transaction that locks the member's session and schedule rows
// and writes an outbox event. Before this budget nothing bounded how many of
// them one credential could ask for: a runaway agent loop or a leaked token
// could write at line rate.
//
// **Why a `route_layer` middleware and not a call in each handler.**
//
// * It runs before the handler's extractors, so a refused request costs neither a
//   JSON parse of up to 2 MiB nor the handler's own database work (the message
//   transaction, the outbox row) — and the upload gate is structurally ahead of the
//   Drive call, which is the expensive part. It does **not** run ahead of
//   authentication: `require_principal` is the outer layer, so a refused request still
//   pays what that layer pays (a `token_state` read for a person; for an agent bearer
//   also the `last_used_at` touch and an `auth.agent_bearer.used` audit row). A cheaper
//   rejection ahead of authentication is a follow-up (ADR-0208 증보 1).
// * `ApiError` has no header slot, so a handler cannot answer a 429 with the
//   `Retry-After` the contract promises (`password::admit_password_change` cannot,
//   today). A middleware returns the whole `Response`.
// * The route table is where a reader looks to learn what is guarded.
//
// **Whose budget.** The key is the authenticated principal's member id, never
// anything the request carries, so a caller can only spend its own budget and can
// create no key it does not own. Humans and agents are different credentials with
// different traffic shapes, so the send surface has two limits (the limit follows
// `Principal::kind`); the other surfaces are not reachable by an agent bearer at
// all (`required_agent_scope`, `scheduled_messages::require_human`), so they have
// one limit and a non-human principal that ever reached them would be held to it.
//
// **State.** A dedicated limiter, not `RateLimitState::limiter`: that map is shared
// by axes with other windows, and its sweep drops a bucket whose entries are all
// older than the window of *whichever call* triggered the sweep — which would
// forget part of a member's history. Same contract as every limiter here: in
// process, reset by a restart, not shared between replicas (N replicas admit N
// times the limit).

/// The write surfaces that carry a per-member budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberWrite {
    /// `POST …/channels/{ch}/messages` and `POST …/scheduled-messages/{id}/send-now`.
    /// The second is the same canonical send, so it spends the same budget and the
    /// two cannot be alternated to double it.
    MessageSend,
    /// `POST …/channels/{ch}/scheduled-messages` and `PATCH …/scheduled-messages/{id}`.
    /// Cancelling (`DELETE`) is not a write that is budgeted: it is the safety action.
    ScheduledWrite,
    /// `POST …/channels/{ch}/attachments/uploads`.
    UploadStart,
    /// `PUT …/channels/{ch}/attachments/{id}/media` (ADR-0151 증보 5 D5, #4673 review M-1): a video's
    /// length, size and poster. One accepted request writes up to 256 KiB into Postgres (a replace
    /// writes it again) and reads the object's first bytes from the archive, and an upload start
    /// does one Drive call: the two are the same kind of write and get the same size of budget, in a
    /// key space of their own, so a person who is uploading videos cannot be refused a media write
    /// by the uploads they have started, or the other way round. Refused requests count too — the
    /// gate runs before the body is read.
    MediaWrite,
    /// `GET …/unfurls/{id}/image` and `GET …/unfurls/{id}/icon`: reads, but reads that can make
    /// this server GET a site the caller's card names. Spent in the handler, **not** by a route
    /// layer, and only by a request that really would fetch (no cached picture, no recent failure
    /// remembered: `momo_unfurl::proxy_goes_outbound`), so rendering a timeline of cached cards
    /// costs nothing and the budget is what stops a member from using the proxy to knock on third
    /// parties' doors (#4881 security review M-2, ADR-0170 증보 D13). A request turned away for want
    /// of a place to fetch (`ProxyError::Busy`) is given its unit back ([`refund_member_write`]):
    /// nothing left the building.
    UnfurlProxy,
    /// `POST …/expressions/photo-drafts` (ADR-0218 §8 H9, #4941): a start may end in one call
    /// to the team's image model. A short-window guard on starts, not an allowance: how many
    /// pictures a team may draw is the team's own decision (#4944).
    PhotoDraft,
    /// `GET …/expressions/photo-model` (ADR-0228 D4 금1 ②-2b, #7223 security review r1): a read,
    /// but every one asks the agent-worker's internal model vault door which company the team key
    /// reaches, and that door shares the worker's database pool with agent turns. Mounted ahead of
    /// the handler, so a refused read never reaches the door. A key space of its own: opening the
    /// form never spends a photo start.
    PhotoModel,
    /// `POST …/channels/{ch}/unfurl-previews`: a link a member typed into the composer, asked about
    /// **before** the message exists (ADR-0170 증보 2026-11-01 D20, #4884). The one request where
    /// the member names the address this server will GET and the answer comes straight back, so
    /// the budget is smaller than the proxy's and counts only a request that really fetches (an
    /// answer the server already holds, a switch that is off, and a request turned away for want
    /// of a place spend nothing). Spent in the handler, like [`MemberWrite::UnfurlProxy`], and a
    /// request turned away for want of a place gets its unit back ([`refund_member_write`]).
    UnfurlPreview,
    /// `POST …/threads/read-all` (ADR-0124 증보 5, #5689): one request moves up to
    /// `THREAD_READ_ALL_MAX_THREADS` of the caller's thread read positions. Human bearers only.
    ThreadReadAll,
    /// `POST …/channels/{ch}/members/me` (ADR-0224 D4, #5838): a person joins a public channel
    /// from the browse list. Human bearers only. One accepted request can write a membership,
    /// a read position (and its read-state broadcast) and an audit row.
    ChannelJoin,
    /// `PATCH …/channels/{ch}` (ADR-0225 D10, #5905): an owner or admin renames a channel, switches
    /// its browse listing or its default flag. Human bearers only. One accepted request can write
    /// the channel row and up to three audit rows.
    ChannelEdit,
    /// `GET …/channels/{ch}/attachments` (ADR-0151 증보 11 VD10, #6185): a conversation's pictures and
    /// videos, newest first. A read, and the one read budgeted here besides the link-card proxy: it
    /// walks a conversation's whole record on one index and counts it. A key space of its own, so it
    /// neither spends nor is refused by the send and upload budgets. Human app sessions only.
    AttachmentList,
    /// `POST …/work-items` (ADR-0222 원장-1, #6101): a person creates a numbered work item. Human app
    /// sessions only. One accepted request bumps the workspace's shared number counter and writes the
    /// item and an audit row; a request the handler turns away spends a unit too (the gate runs before
    /// the handler, and a refused create writes nothing, not even a number).
    WorkItemCreate,
    /// `PATCH …/work-items/{number}` (ADR-0222 증보 H5 · H7, #7264): a person edits a work item. Human
    /// app sessions only. One accepted request can write the item, one progress-log line per changed
    /// field, an audit row and a room frame. A key space of its own; the number is the create budget's.
    WorkItemEdit,
    /// `POST …/message-refs/resolve` (ADR-0226 D10, #6366): resolve structured message references
    /// in batch for a person's app session. In-process sliding window: resets on restart and scales
    /// with replica count (not a security claim).
    MessageRefResolve,
    /// `POST …/channels/{ch}/huddles` (ADR-0208 D10 증보, #6405): starting a channel huddle writes
    /// a huddle row, a record message, and an immediate push candidate that skips delay and bulk
    /// collapsing (#2767). Budgeted per member ahead of the handler so a refusal leaves zero DB
    /// writes; human, agent, and work-host credentials share the same limit (ADR-0208 D10-b).
    HuddleStart,
    /// `POST …/dms/groups` (ADR-0221 D2 ⑤, #5390): short-window per-member write budget mounted
    /// ahead of JSON parsing and Postgres so invalid/replay floods cannot hammer the database.
    GroupDmCreate,
    /// `PATCH …/dms/{ch}` (ADR-0221 D2 ⑤ · D3, #5390): short-window per-member write budget on
    /// group DM renames (each rename writes a channel update, system line, and audit row).
    GroupDmRename,
    /// `GET …/search/messages` (#6677, ADR-0208 D10 증보 후속 ②): workspace/channel trigram
    /// message search. A read with a per-member sliding-window budget mounted ahead of query
    /// parsing and Postgres, keyed on `member_id` (all devices and credentials of a member share
    /// one bucket; separate key space from writes and other reads).
    MessageSearch,
}

impl MemberWrite {
    /// The stable name an audit row and a log line carry. Never a path: a route's
    /// shape may change, and the ids in it are not the point.
    pub const fn label(self) -> &'static str {
        match self {
            MemberWrite::MessageSend => "message_send",
            MemberWrite::ScheduledWrite => "scheduled_write",
            MemberWrite::UploadStart => "upload_start",
            MemberWrite::MediaWrite => "media_write",
            MemberWrite::UnfurlProxy => "unfurl_proxy",
            MemberWrite::PhotoDraft => "photo_draft",
            MemberWrite::PhotoModel => "photo_model",
            MemberWrite::UnfurlPreview => "unfurl_preview",
            MemberWrite::ThreadReadAll => "thread_read_all",
            MemberWrite::ChannelJoin => "channel_join",
            MemberWrite::ChannelEdit => "channel_edit",
            MemberWrite::AttachmentList => "attachment_list",
            MemberWrite::WorkItemCreate => "work_item_create",
            MemberWrite::WorkItemEdit => "work_item_edit",
            MemberWrite::MessageRefResolve => "message_ref_resolve",
            MemberWrite::HuddleStart => "huddle_start",
            MemberWrite::GroupDmCreate => "group_dm_create",
            MemberWrite::GroupDmRename => "group_dm_rename",
            MemberWrite::MessageSearch => "message_search",
        }
    }

    /// One key space per surface, so spending one cannot refuse another — the
    /// reason the per-IP axes each have their own prefix.
    const fn key_prefix(self) -> &'static str {
        match self {
            MemberWrite::MessageSend => "write:send",
            MemberWrite::ScheduledWrite => "write:schedule",
            MemberWrite::UploadStart => "write:upload",
            MemberWrite::MediaWrite => "write:media",
            MemberWrite::UnfurlProxy => "write:unfurl",
            MemberWrite::PhotoDraft => "write:photo",
            MemberWrite::PhotoModel => "read:photo_model",
            MemberWrite::UnfurlPreview => "write:unfurl_preview",
            MemberWrite::ThreadReadAll => "write:thread_read_all",
            MemberWrite::ChannelJoin => "write:channel_join",
            MemberWrite::ChannelEdit => "write:channel_edit",
            MemberWrite::AttachmentList => "read:attachment_list",
            MemberWrite::WorkItemCreate => "write:work_item_create",
            MemberWrite::WorkItemEdit => "write:work_item_edit",
            MemberWrite::MessageRefResolve => "read:message_ref_resolve",
            MemberWrite::HuddleStart => "write:huddle_start",
            MemberWrite::GroupDmCreate => "write:group_dm_create",
            MemberWrite::GroupDmRename => "write:group_dm_rename",
            MemberWrite::MessageSearch => "read:message_search",
        }
    }
}

/// `audit_log.action` of a per-member refusal. Swift's name (`RateLimitMiddleware`),
/// kept so a query written against the old server still finds the rows.
pub const MEMBER_WRITE_RATE_LIMIT_ACTION: &str = "rate_limit.exceeded";
const MEMBER_WRITE_AUDIT_SCHEMA: &str = "oort.rate_limit.exceeded.v1";

/// How many requests `kind` may make on `surface` in one window; 0 = no budget.
///
/// Only the send surface tells humans from agents (see the section header). A
/// work-host credential counts with the agents: it is a machine, and its traffic
/// has the agents' shape.
pub fn member_write_limit(
    config: &RateLimitConfig,
    surface: MemberWrite,
    kind: PrincipalKind,
) -> u32 {
    match (surface, kind) {
        (MemberWrite::MessageSend, PrincipalKind::Human) => config.message_send_per_member_limit,
        (MemberWrite::MessageSend, PrincipalKind::Agent | PrincipalKind::WorkHost) => {
            config.message_send_per_agent_limit
        }
        (MemberWrite::ScheduledWrite, _) => config.scheduled_write_per_member_limit,
        (MemberWrite::UploadStart, _) => config.upload_start_per_member_limit,
        (MemberWrite::MediaWrite, _) => config.media_write_per_member_limit,
        (MemberWrite::UnfurlProxy, _) => config.unfurl_proxy_per_member_limit,
        (MemberWrite::PhotoDraft, _) => config.photo_draft_per_member_limit,
        (MemberWrite::PhotoModel, _) => config.photo_model_per_member_limit,
        (MemberWrite::UnfurlPreview, _) => config.unfurl_preview_per_member_limit,
        (MemberWrite::ThreadReadAll, _) => config.thread_read_all_per_member_limit,
        (MemberWrite::ChannelJoin, _) => config.channel_join_per_member_limit,
        (MemberWrite::ChannelEdit, _) => config.channel_edit_per_member_limit,
        (MemberWrite::AttachmentList, _) => config.attachment_list_per_member_limit,
        (MemberWrite::WorkItemCreate, _) => config.work_item_create_per_member_limit,
        (MemberWrite::WorkItemEdit, _) => config.work_item_create_per_member_limit,
        (MemberWrite::MessageRefResolve, _) => config.message_ref_resolve_per_member_limit,
        (MemberWrite::HuddleStart, _) => config.huddle_start_per_member_limit,
        (MemberWrite::GroupDmCreate, _) => config.group_dm_create_per_member_limit,
        (MemberWrite::GroupDmRename, _) => config.group_dm_rename_per_member_limit,
        (MemberWrite::MessageSearch, _) => config.message_search_per_member_limit,
    }
}

const fn principal_kind_label(kind: PrincipalKind) -> &'static str {
    match kind {
        PrincipalKind::Human => "human",
        PrincipalKind::Agent => "agent",
        PrincipalKind::WorkHost => "work_host",
    }
}

fn member_write_key(surface: MemberWrite, member_id: Uuid) -> String {
    format!("{}:{member_id}", surface.key_prefix())
}

/// The per-member write gate. Mount it with `route_layer` on the method that does
/// the write, and only there: `route_layer` leaves every other method of the same
/// path untouched, which is what keeps `DELETE …/scheduled-messages/{id}` and
/// `PATCH …/messages/{id}` (streaming slices) outside the budget.
///
/// It sits inside `auth::require_principal`, so the principal is already in the
/// request extensions. A request with none cannot be named and so cannot be
/// fairly limited; it is passed on, where the handler's own `Extension<Principal>`
/// extractor refuses it as it always has.
pub async fn member_write(
    State((state, surface)): State<(AppState, MemberWrite)>,
    request: Request,
    next: Next,
) -> Response {
    let Some(principal) = request.extensions().get::<Principal>().cloned() else {
        return next.run(request).await;
    };
    match spend_member_write(&state, surface, &principal).await {
        Ok(()) => next.run(request).await,
        Err(retry_after_seconds) => too_many_requests(retry_after_seconds),
    }
}

/// Spend one unit of `principal`'s budget on `surface`: `Ok(())` admits, `Err(seconds)` is
/// the refusal and the `Retry-After` it carries.
///
/// This is the whole of [`member_write`]'s judgement, so that a caller which is **not** a
/// request passing through that route layer spends the very same counter, under the very
/// same key. The human MCP's `post` tool (ADR-0216 D5, #4661) is that caller: it sends
/// through the same canonical send, and a budget it spent from a copy of this key — or not
/// at all — would let `POST …/messages` and `POST /v1/mcp/me` be alternated to double the
/// limit (the reason the scheduled `send-now` spends [`MemberWrite::MessageSend`] too).
pub(crate) async fn spend_member_write(
    state: &AppState,
    surface: MemberWrite,
    principal: &Principal,
) -> Result<(), u64> {
    spend_member_write_unit(state, surface, principal)
        .await
        .map(|_| ())
}

/// One unit of a member's budget that a request spent, kept so the request can give it back
/// ([`refund_member_write`]) when the work it paid for did not happen.
#[derive(Debug)]
pub(crate) struct SpentUnit {
    key: String,
    at: Instant,
}

/// [`spend_member_write`] that also says which unit it spent: `Ok(Some(unit))` for a counted
/// request, `Ok(None)` when the surface has no budget (limit 0) and nothing was counted.
///
/// For a caller that spends **before** the work and must hand the unit back when the work is
/// turned away for a reason that is not the member's doing (the link-card proxy's `Busy`).
pub(crate) async fn spend_member_write_unit(
    state: &AppState,
    surface: MemberWrite,
    principal: &Principal,
) -> Result<Option<SpentUnit>, u64> {
    let config = &state.rate_limit.config;
    let limit = member_write_limit(config, surface, principal.kind);
    if limit == 0 {
        return Ok(None);
    }
    let key = member_write_key(surface, principal.member_id);
    let window = Duration::from_secs(config.window_seconds);
    let at = Instant::now();
    let verdict = state
        .rate_limit
        .member_writes
        .check_at(&key, limit, window, at);
    if verdict.allowed {
        return Ok(Some(SpentUnit { key, at }));
    }
    // Only the first denial of a burst owns a reservation, so a flood of parallel refusals has
    // exactly one request that goes on to the database.
    if let Some(reservation) = verdict.log_reservation {
        record_member_write_denial(state, principal, surface, limit, &key, reservation).await;
    }
    Err(verdict.retry_after_seconds)
}

/// Take back the unit [`spend_member_write_unit`] counted, as if the request had not been
/// counted: the member's budget is what it was before. A unit that has already left the window
/// is gone and this does nothing.
pub(crate) fn refund_member_write(state: &AppState, unit: SpentUnit) {
    state.rate_limit.member_writes.forget_at(&unit.key, unit.at);
}

/// The audit half of a first denial. Never fails the request: an audit that cannot
/// be written is logged and the 429 stands (Swift's rule: auditing must not turn a
/// 429 into a 500).
async fn record_member_write_denial(
    state: &AppState,
    principal: &Principal,
    surface: MemberWrite,
    limit: u32,
    key: &str,
    reservation: u64,
) {
    let window_seconds = state.rate_limit.config.window_seconds;
    tracing::warn!(
        member_id = %principal.member_id,
        surface = surface.label(),
        kind = principal_kind_label(principal.kind),
        limit,
        window_seconds,
        "rate limit exceeded (per-member write)"
    );
    // What the row says is what the limiter decided: who, which surface, which
    // budget. No path, no body, no id from the request.
    let mut entry = AuditEntry::new(principal.workspace_id, MEMBER_WRITE_RATE_LIMIT_ACTION)
        .by(principal.member_id)
        .via_token(audit_via_token_id(principal))
        .with_schema(
            MEMBER_WRITE_AUDIT_SCHEMA,
            json!({
                "scope": "member",
                "surface": surface.label(),
                "kind": principal_kind_label(principal.kind),
                "limit": limit,
                "window_seconds": window_seconds,
            }),
        );
    entry.target_type = Some("route".to_string());
    let (pool, workspace_id) = (state.pool.clone(), principal.workspace_id);
    audit_denial_detached(
        state.rate_limit.clone(),
        key.to_string(),
        reservation,
        Duration::from_secs(window_seconds),
        move || async move {
            agent_tenant_tx(&pool, workspace_id, move |conn| {
                Box::pin(async move { write_audit(conn, &entry).await.map(|_| ()) })
            })
            .await
        },
    )
    .await;
}

/// [`audit_denial_once`] on a task of its own, awaited by the request that asked for it.
///
/// A server drops the future of a request whose client went away, and does so while the
/// request is parked on the database. If the audit write were part of that future, a hang-up
/// would cancel it at an arbitrary point: before the `COMMIT` is answered, the row is rolled
/// back and the caller who keeps hanging up is never audited; after the `COMMIT` but before
/// the answer arrives, the row is committed while the dropped guard reports "not written" and
/// reopens the slot, so the next refusal of the same window writes a second row (#4234 review
/// r1, H-1; both reproduced against a real database). On its own task the claim, the write and
/// the commit run to the end whatever the request does. The request still waits for the task,
/// so the 429 follows the row and a test can read it right after; a request that was dropped
/// simply is not there to see the result.
///
/// A task that panics gives the slot and the marker back while it unwinds (its guard), and
/// counts as "not written".
async fn audit_denial_detached<W, Fut>(
    state: Arc<RateLimitState>,
    key: String,
    reservation: u64,
    window: Duration,
    write: W,
) -> bool
where
    W: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = Result<(), DbError>> + Send + 'static,
{
    let task = tokio::spawn(async move {
        audit_denial_once(
            &state.member_writes,
            &key,
            reservation,
            window,
            Instant::now(),
            write,
        )
        .await
    });
    match task.await {
        Ok(written) => written,
        Err(error) => {
            tracing::error!(error = %error, "rate limit audit task did not finish");
            false
        }
    }
}

/// Spend the one audit row a burst of denials may carry. Returns whether this call wrote it.
///
/// Two bounds, because the limiter's first-denial marker alone is not enough. It is
/// atomic, so a flood of parallel denials produces one writer, not a hundred. But it
/// resets whenever the key admits a request again, and a caller that stays just
/// over the limit is admitted once for every request that ages out of the window,
/// so every one of those starts a new "burst". Without the second bound that is up
/// to `limit` audit rows per window per surface — an agent's 600 a minute — from a
/// loop the budget was supposed to quiet. So a row also needs the **audit slot**
/// for the window (an `audit:` key, one admission per window): the log line says
/// every first denial, the table says at most one a window.
///
/// The slot is taken **before** the write, by the same atomic admission the budget
/// itself uses, and not after it commits. A slot that only closed once the row had
/// committed would let a second burst, restarted while the first row was still in
/// flight (a stalled database is exactly when that happens), read an open slot and
/// write a second row.
///
/// A row that did not get written gives the slot back, so the next denial can try
/// again: the burst's marker is handed back with it (the Agent Port and webhook
/// budgets do the same). "Did not get written" includes this future being dropped
/// mid-write — see [`SlotClaim`]. The middleware never lets that happen to a request's
/// audit: it runs this on a task of its own ([`audit_denial_detached`]), because a dropped
/// guard cannot tell a write that never reached the database from one that committed and
/// whose answer had not arrived yet.
///
/// `write` is the database half, injected so this bookkeeping can be tested with an
/// injected clock and without a database.
async fn audit_denial_once<W, Fut>(
    limiter: &SlidingWindowRateLimiter,
    key: &str,
    reservation: u64,
    window: Duration,
    now: Instant,
    write: W,
) -> bool
where
    W: FnOnce() -> Fut,
    Fut: Future<Output = Result<(), DbError>>,
{
    let slot = format!("audit:{key}");
    if !limiter.check_at(&slot, 1, window, now).allowed {
        return false;
    }
    let mut claim = SlotClaim {
        limiter,
        slot,
        at: now,
        key,
        reservation,
        written: false,
    };
    match write().await {
        Ok(()) => {
            claim.written = true;
            true
        }
        Err(error) => {
            tracing::error!(
                error = %error,
                key,
                "rate limit audit row failed; the 429 stands and the next denial retries the row"
            );
            false
        }
    }
}

/// The audit slot a denial holds while its row is being written. Unless the row was
/// written, dropping it — on a failed write, on a panic, or when the future is dropped
/// mid-write — reopens the slot and hands the burst's marker back.
struct SlotClaim<'a> {
    limiter: &'a SlidingWindowRateLimiter,
    slot: String,
    at: Instant,
    key: &'a str,
    reservation: u64,
    written: bool,
}

impl Drop for SlotClaim<'_> {
    fn drop(&mut self) {
        if !self.written {
            self.limiter.forget_at(&self.slot, self.at);
            self.limiter
                .release_log_reservation(self.key, self.reservation);
        }
    }
}

// ---------------------------------------------------------------------------
// #4625 — the per-account password-guess budget (and, since #6175, login's)
// ---------------------------------------------------------------------------
//
// `POST /v1/join` compares a password for one kind of request: an address that already
// has an `active` account. The caller holds a code and nothing else, so every comparison
// is a guess, and each one is bcrypt work inside the database. The domain asks this
// budget **before** it runs the comparison ([`momo_settings::PasswordGuessBudget`]) and a
// refusal means the comparison never happens. `POST /v1/auth/login` spends the same key
// (#6175, ADR-0227 D9) before it even looks at the workspace's membership lock.
//
// **Whose budget.** The account's: workspace + the address as the database stores it. Not
// the invite code (a second code would be a second budget), not the caller's address (the
// per-IP gate on the route trusts `X-Forwarded-For` as written, so it is a politeness limit
// and not a guess limit), and not the member id (the key has to be buildable by a door that
// has an address and has not looked the member up yet — login is that door). Both doors
// spending the one key is what makes it a budget for the account rather than for a door.
// Login builds the address with the same SQL `lower(btrim(..))` its lookup compares with,
// and every stored address is already in that form (migration 064), so for an account that
// exists the two doors name the same string.
//
// **The key holds no address.** The address is hashed with a per-process salt
// ([`password_guess_key`]): what a person typed (an address, or a password pasted into the
// wrong box) is not kept in the map in the clear. A login that names a workspace that does
// not exist has no workspace id, so its key hashes the name instead
// ([`password_guess_key_for_name`]) — per name, like a real workspace, so the budget
// cannot tell the two apart.
//
// **What counts.** Every comparison, a right one too: the limiter is atomic, so counting
// at admission is the only way N parallel guesses cannot all pass a "not yet exhausted"
// look. A person returning with a new link spends one of five.
//
// **No off switch.** `RATE_LIMIT_PASSWORD_GUESS_PER_ACCOUNT` of 0 (or garbage) is the
// default, in the config and again here: a `RateLimitConfig` built by hand with 0 must not
// silently unbudget a guessable surface.
//
// **Its own map, and a window that does not go under a minute.** The counters live in
// [`RateLimitState::password_guesses`], not in the shared `limiter`: that map is swept with
// the window of whichever call triggers the sweep, and its window is the operator's
// `RATE_LIMIT_WINDOW_SECONDS`, which can be one second. Here the window is that value or
// [`PASSWORD_GUESS_WINDOW_FLOOR`], whichever is longer ([`password_guess_window`]), and the
// sweep runs at that window only.
//
// State is process-local: reset by a restart, not shared between replicas (N replicas
// admit N times the limit) — the contract of every limiter in this file.

/// The shortest window the password-guess budget runs on (ADR-0227 D9, O-4): five a minute at
/// most, however short the shared `RATE_LIMIT_WINDOW_SECONDS` is set.
pub(crate) const PASSWORD_GUESS_WINDOW_FLOOR: Duration = Duration::from_secs(60);

/// Failed logins one source address may make per window before login answers it 429 (ADR-0227
/// D9 — the address axis). A courtesy limit, not a guess limit: the address is the first
/// `X-Forwarded-For` hop as written ([`client_ip`]), and a request whose address is unknown
/// is not limited on this axis at all. The account axis is what bounds guessing.
pub(crate) const LOGIN_FAILURES_PER_ADDRESS: u32 = 30;

/// The window of the password-guess budget and of login's address axis.
pub(crate) fn password_guess_window(config: &RateLimitConfig) -> Duration {
    Duration::from_secs(config.window_seconds).max(PASSWORD_GUESS_WINDOW_FLOOR)
}

/// The per-process salt of [`password_guess_key`]. Random, never stored or logged: the keys
/// only have to agree inside this process, which is all the limiter's state does.
fn password_guess_salt() -> &'static [u8; 16] {
    static SALT: std::sync::OnceLock<[u8; 16]> = std::sync::OnceLock::new();
    SALT.get_or_init(|| Uuid::new_v4().into_bytes())
}

fn password_guess_digest(scope: &str, address: &str) -> String {
    let mut material = Vec::with_capacity(16 + scope.len() + 1 + address.len());
    material.extend_from_slice(password_guess_salt());
    material.extend_from_slice(scope.as_bytes());
    material.push(0);
    material.extend_from_slice(address.as_bytes());
    momo_wire::signing::sha256_hex(&material)
}

/// The key one account's password guesses are counted under. A function, not an inline
/// `format!`, so every door that spends this budget spends the **same** key. The address
/// enters it only as a salted hash.
pub(crate) fn password_guess_key(workspace_id: Uuid, stored_email: &str) -> String {
    let scope = workspace_id.to_string();
    format!(
        "pwguess:{scope}:{}",
        password_guess_digest(&scope, stored_email)
    )
}

/// The key of a login that named a workspace (by its slug) that this server does not have.
/// The name and the address enter it only as a salted hash, so a flood of made-up names
/// leaves no name behind.
pub(crate) fn password_guess_key_for_name(slug: &str, address: &str) -> String {
    let scope = format!("name:{slug}");
    format!("pwguess:name:{}", password_guess_digest(&scope, address))
}

/// The password-guess budget's own map (see the section header). Every entry it records is
/// queued with its key, in the order it was made; each attempt first drops, in that order, the
/// keys whose entries have all left the window. So when an attempt is counted the map holds
/// only keys with an entry inside the last window — made-up names and addresses cannot pile
/// keys up past one window.
#[derive(Debug, Default)]
pub struct PasswordGuessLimiter {
    limiter: SlidingWindowRateLimiter,
    recorded: Mutex<VecDeque<(Instant, String)>>,
}

impl PasswordGuessLimiter {
    fn forget_expired(&self, window: Duration, now: Instant) {
        let Some(cutoff) = now.checked_sub(window) else {
            return;
        };
        let mut recorded = match self.recorded.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        while recorded.front().is_some_and(|(at, _)| *at <= cutoff) {
            if let Some((_, key)) = recorded.pop_front() {
                // A key with a newer entry stays: that entry is further back in the queue.
                self.limiter.forget_key_if_stale(&key, window, now);
            }
        }
    }

    /// Count one attempt against `key` at `now`.
    pub(crate) fn check_at(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
        now: Instant,
    ) -> Verdict {
        self.forget_expired(window, now);
        let verdict = self.limiter.check_at(key, limit, window, now);
        if verdict.allowed {
            let mut recorded = match self.recorded.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            recorded.push_back((now, key.to_string()));
        }
        verdict
    }

    /// Without counting: is `key` already full? `Some(retry after seconds)` when it is.
    pub(crate) fn exhausted(&self, key: &str, limit: u32, window: Duration) -> Option<u64> {
        self.limiter.exhausted(key, limit, window)
    }

    /// How many keys the map holds.
    #[cfg(test)]
    pub(crate) fn key_count(&self) -> usize {
        self.limiter.key_count()
    }
}

/// The budget per window — never 0 (see the section header).
fn password_guess_limit(config: &RateLimitConfig) -> u32 {
    match config.password_guess_per_account_limit {
        0 => RateLimitConfig::default().password_guess_per_account_limit,
        limit => limit,
    }
}

/// The join door's [`PasswordGuessBudget`], backed by the process limiter.
pub(crate) struct AccountGuessBudget {
    state: Arc<RateLimitState>,
}

impl AccountGuessBudget {
    pub(crate) fn new(state: Arc<RateLimitState>) -> Self {
        AccountGuessBudget { state }
    }

    /// The budget per window — never 0 (see the section header).
    fn limit(&self) -> u32 {
        password_guess_limit(&self.state.config)
    }

    fn spend_at(
        &self,
        workspace_id: Uuid,
        member_id: Uuid,
        stored_email: &str,
        now: Instant,
    ) -> Result<(), GuessRefused> {
        let limit = self.limit();
        let window = password_guess_window(&self.state.config);
        let verdict = self.state.password_guesses.check_at(
            &password_guess_key(workspace_id, stored_email),
            limit,
            window,
            now,
        );
        if verdict.allowed {
            return Ok(());
        }
        if verdict.should_log {
            // One line per burst. The workspace and member ids are not secrets; the
            // address is, so it is not logged, and neither is anything the request sent.
            tracing::warn!(
                workspace_id = %workspace_id,
                member_id = %member_id,
                limit,
                window_seconds = window.as_secs(),
                "password guesses at one account are over budget (join)"
            );
        }
        Err(GuessRefused {
            retry_after_seconds: verdict.retry_after_seconds,
        })
    }
}

impl PasswordGuessBudget for AccountGuessBudget {
    fn spend(&self, workspace_id: Uuid, member_id: Uuid, email: &str) -> Result<(), GuessRefused> {
        self.spend_at(workspace_id, member_id, email, Instant::now())
    }
}

/// Login's two budgets, asked once per attempt **before** the workspace's membership lock
/// (ADR-0227 D9): a refused address (over [`LOGIN_FAILURES_PER_ADDRESS`] failures), then one
/// guess from the account's budget under `account_key` — counted whatever the attempt turns
/// out to be (a right password, a 503 at the lock). `Err(retry after seconds)` is the 429.
///
/// `workspace_id` is `None` for a name this server does not have; it is only logged.
pub(crate) fn admit_login_attempt(
    state: &RateLimitState,
    account_key: &str,
    address: Option<&str>,
    workspace_id: Option<Uuid>,
) -> Result<(), u64> {
    let window = password_guess_window(&state.config);
    if let Some(address) = address {
        if let Some(retry) = state.password_guesses.exhausted(
            &login_failure_key(address),
            LOGIN_FAILURES_PER_ADDRESS,
            window,
        ) {
            return Err(retry);
        }
    }
    let limit = password_guess_limit(&state.config);
    let verdict = state
        .password_guesses
        .check_at(account_key, limit, window, Instant::now());
    if verdict.allowed {
        return Ok(());
    }
    if verdict.should_log {
        // One line per burst, with nothing the request sent: not the address, not the name.
        tracing::warn!(
            workspace_id = ?workspace_id,
            limit,
            window_seconds = window.as_secs(),
            "password guesses at one account are over budget (login)"
        );
    }
    Err(verdict.retry_after_seconds)
}

/// Count one failed login (a 401) against the source address, when it is known.
pub(crate) fn record_login_failure(state: &RateLimitState, address: Option<&str>) {
    if let Some(address) = address {
        state.password_guesses.check_at(
            &login_failure_key(address),
            LOGIN_FAILURES_PER_ADDRESS,
            password_guess_window(&state.config),
            Instant::now(),
        );
    }
}

/// The address axis's key. The address is whatever the first `X-Forwarded-For` hop says, of any
/// length, so it enters only as a salted hash: one fixed-length key per address.
fn login_failure_key(address: &str) -> String {
    format!(
        "loginfail:ip:{}",
        password_guess_digest("loginfail:ip", address)
    )
}

// ---------------------------------------------------------------------------
// #4596 — the operator's reissue budget and the refusal's audit slot (ADR-0215 D6, D9)
// ---------------------------------------------------------------------------
//
// `POST …/members/{member}/password-reset` asks the operator for their own current
// password, so every request to it is a guess at that password. The budget is spent
// **first**, before the standing or the body or the password is looked at, and a right
// password costs one like a wrong one: the limiter is atomic, so counting at admission is
// the only way N parallel guesses cannot all pass a "not yet exhausted" look.
//
// **Whose budget.** The operator's: the member making the request, and nothing else. Not a
// sign-in lineage — a stolen session can start new lineages without limit, so a lineage key
// would not limit guessing — not the target and not the caller's address. The cost is named in
// [`RateLimitConfig::password_reset_issue_per_admin_limit`]: whoever holds a stolen operator
// session can use that operator's reissues up for the window, and the other owners and admins
// can still issue.
//
// **No off switch.** 0 (or garbage) is the default in the config and again here, so a
// `RateLimitConfig` built by hand with 0 cannot silently unbudget a guessable surface.
//
// State is the shared in-process limiter: reset by a restart, not shared between replicas —
// the contract of every limiter in this file.

/// The key one operator's reissue requests are counted under. A function, not an inline
/// `format!`, so the budget and its tests spend the same key.
pub(crate) fn password_reset_issue_key(operator_id: Uuid) -> String {
    format!("pwreset-issue:member:{operator_id}")
}

/// Spend one request of `operator_id`'s reissue budget, now. `Err` is the 429.
pub(crate) fn admit_password_reset_issue(
    state: &RateLimitState,
    operator_id: Uuid,
) -> Result<(), ApiError> {
    admit_password_reset_issue_at(state, operator_id, Instant::now())
}

fn admit_password_reset_issue_at(
    state: &RateLimitState,
    operator_id: Uuid,
    now: Instant,
) -> Result<(), ApiError> {
    let limit = match state.config.password_reset_issue_per_admin_limit {
        0 => RateLimitConfig::default().password_reset_issue_per_admin_limit,
        limit => limit,
    };
    let window_seconds = state.config.window_seconds;
    let verdict = state.limiter.check_at(
        &password_reset_issue_key(operator_id),
        limit,
        Duration::from_secs(window_seconds),
        now,
    );
    if verdict.allowed {
        return Ok(());
    }
    if verdict.should_log {
        // One line per burst, and nothing but the operator's id (not a secret) and the
        // reason: no workspace address, no target, nothing the request sent.
        tracing::warn!(
            member_id = %operator_id,
            limit,
            window_seconds,
            "operator password-reset issue requests are over budget"
        );
    }
    let mut refused = ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded");
    refused.retry_after_seconds = Some(verdict.retry_after_seconds);
    Err(refused)
}

/// The one `member.password_reset.refused` row a window of wrong operator passwords may
/// leave per operator (ADR-0215 D9). The same shape as [`audit_denial_once`]'s slot: an
/// `audit:` key admitting one request per window, taken **before** the row is written and
/// handed back unless the row was committed ([`RefusalAuditSlot::written`]), so a write that
/// failed, or a request dropped mid-write, does not use the window's only row up.
///
/// A flood of wrong passwords is bounded twice: by the reissue budget (5 a window) and by
/// this slot (one row a window). The member, not the sign-in lineage, is what a slot is for.
///
/// It owns the state by `Arc` rather than borrowing it, so the task that writes the row
/// (see `routes::password::record_wrong_operator_password`) can carry the slot with it: a
/// task that panics gives the slot back while it unwinds, like [`SlotClaim`].
pub(crate) struct RefusalAuditSlot {
    state: Arc<RateLimitState>,
    slot: String,
    at: Instant,
    written: bool,
}

impl RefusalAuditSlot {
    /// Take this operator's slot for the current window, or `None` when the window's row
    /// has already been spoken for.
    pub(crate) fn take(state: &Arc<RateLimitState>, operator_id: Uuid) -> Option<Self> {
        Self::take_at(state, operator_id, Instant::now())
    }

    fn take_at(state: &Arc<RateLimitState>, operator_id: Uuid, now: Instant) -> Option<Self> {
        let slot = format!("audit:{}", password_reset_issue_key(operator_id));
        let window = Duration::from_secs(state.config.window_seconds);
        if !state.limiter.check_at(&slot, 1, window, now).allowed {
            return None;
        }
        Some(RefusalAuditSlot {
            state: Arc::clone(state),
            slot,
            at: now,
            written: false,
        })
    }

    /// The row committed: the slot stays taken for the rest of the window.
    pub(crate) fn written(mut self) {
        self.written = true;
    }
}

impl Drop for RefusalAuditSlot {
    fn drop(&mut self) {
        if !self.written {
            self.state.limiter.forget_at(&self.slot, self.at);
        }
    }
}

// ---------------------------------------------------------------------------
// #5390 — group DM creation front-end limiter & 429 audit (ADR-0221 D2 ①·⑥)
// ---------------------------------------------------------------------------
//
// Dedicated sliding-window maps for the fixed 1-hour (3600s) and 24-hour (86400s)
// per-creator windows so `RATE_LIMIT_WINDOW_SECONDS` sweeps can never prematurely
// drop hourly or daily history, plus a dedicated audit-slot map for `rate_limit.exceeded`
// deduplication across all group DM creation refusals (hourly, daily, DB hard caps,
// 24-hour recipient pair cap, and concurrent pending-admission rooms cap).
//
// Replays (`clientRequestId` hits) neither check nor record here; only committed
// new creations call [`GroupDmCreateLimiter::record_created`]. Backstopped by DB
// queries under the per-creator transaction advisory lock in `momo_messaging::dm`.

/// Dedicated in-process front-end for `POST /v1/workspaces/{ws}/dms/groups` (ADR-0221 D2).
#[derive(Debug, Default)]
pub struct GroupDmCreateLimiter {
    hourly: SlidingWindowRateLimiter,
    daily: SlidingWindowRateLimiter,
    audit_slots: SlidingWindowRateLimiter,
}

impl GroupDmCreateLimiter {
    pub const HOURLY_WINDOW: Duration = Duration::from_secs(GROUP_DM_HOURLY_WINDOW_SECS);
    pub const DAILY_WINDOW: Duration = Duration::from_secs(GROUP_DM_DAILY_WINDOW_SECS);

    fn key(axis: &str, workspace_id: Uuid, creator_id: Uuid) -> String {
        format!("gdm:{axis}:{workspace_id}:{creator_id}")
    }

    /// Read-only front-end check: `Some(exceeded)` if this creator has already
    /// filled the in-process hourly or daily window. Never consumes a slot.
    pub(crate) fn check_exhausted(
        &self,
        workspace_id: Uuid,
        creator_id: Uuid,
        caps: GroupDmCreationCaps,
    ) -> Option<GroupDmCapExceeded> {
        self.check_exhausted_at(workspace_id, creator_id, caps, Instant::now())
    }

    /// [`check_exhausted`](Self::check_exhausted) with an injected clock.
    pub(crate) fn check_exhausted_at(
        &self,
        workspace_id: Uuid,
        creator_id: Uuid,
        caps: GroupDmCreationCaps,
        now: Instant,
    ) -> Option<GroupDmCapExceeded> {
        let caps = caps.effective();
        let hourly_hit = self
            .hourly
            .exhausted_at(
                &Self::key("hour", workspace_id, creator_id),
                caps.max_per_hour,
                Self::HOURLY_WINDOW,
                now,
            )
            .map(|retry_after_seconds| GroupDmCapExceeded {
                kind: GroupDmCapKind::CreatorHourly,
                limit: caps.max_per_hour,
                window_seconds: GROUP_DM_HOURLY_WINDOW_SECS,
                retry_after_seconds,
            });
        let daily_hit = self
            .daily
            .exhausted_at(
                &Self::key("day", workspace_id, creator_id),
                caps.max_per_day,
                Self::DAILY_WINDOW,
                now,
            )
            .map(|retry_after_seconds| GroupDmCapExceeded {
                kind: GroupDmCapKind::CreatorDaily,
                limit: caps.max_per_day,
                window_seconds: GROUP_DM_DAILY_WINDOW_SECS,
                retry_after_seconds,
            });
        pick_stricter_group_dm_cap(hourly_hit, daily_hit)
    }

    /// Record one committed new group DM creation into both the 1-hour and 24-hour maps.
    pub(crate) fn record_created(&self, workspace_id: Uuid, creator_id: Uuid) {
        self.record_created_at(workspace_id, creator_id, Instant::now());
    }

    /// [`record_created`](Self::record_created) with an injected clock.
    pub(crate) fn record_created_at(&self, workspace_id: Uuid, creator_id: Uuid, now: Instant) {
        self.hourly.record_at(
            &Self::key("hour", workspace_id, creator_id),
            Self::HOURLY_WINDOW,
            now,
        );
        self.daily.record_at(
            &Self::key("day", workspace_id, creator_id),
            Self::DAILY_WINDOW,
            now,
        );
    }
}

/// Audit guard for a single group DM 429 refusal slot. Releases the slot on drop
/// unless [`Self::written`] is called, so a failed or panicked audit write lets
/// the next refusal retry without turning a 429 into a 500.
struct GroupDmAuditSlot<'a> {
    limiter: &'a SlidingWindowRateLimiter,
    slot: String,
    at: Instant,
    written: bool,
}

impl Drop for GroupDmAuditSlot<'_> {
    fn drop(&mut self) {
        if !self.written {
            self.limiter.forget_at(&self.slot, self.at);
        }
    }
}

async fn audit_group_dm_denial_once<W, Fut>(
    limiter: &SlidingWindowRateLimiter,
    slot_key: &str,
    window: Duration,
    now: Instant,
    write: W,
) -> bool
where
    W: FnOnce() -> Fut,
    Fut: Future<Output = Result<(), DbError>>,
{
    if !limiter.check_at(slot_key, 1, window, now).allowed {
        return false;
    }
    let mut guard = GroupDmAuditSlot {
        limiter,
        slot: slot_key.to_string(),
        at: now,
        written: false,
    };
    match write().await {
        Ok(()) => {
            guard.written = true;
            true
        }
        Err(error) => {
            tracing::error!(
                error = %error,
                slot_key,
                "group DM rate limit audit row failed; the 429 stands and the next denial retries"
            );
            false
        }
    }
}

/// Record a `rate_limit.exceeded` audit row for a group DM creation refusal
/// (ADR-0221 D2 ⑥, #5390). Runs in a detached task awaited by the caller so a
/// client disconnect mid-write never loses the row and an audit error never
/// converts a 429 into a 500. Bounded to at most 1 row per `(member, surface)`
/// per `RATE_LIMIT_WINDOW_SECONDS`.
pub(crate) async fn record_group_dm_denial(
    state: &AppState,
    principal: &Principal,
    exceeded: GroupDmCapExceeded,
) {
    let surface = exceeded.kind.audit_surface();
    tracing::warn!(
        member_id = %principal.member_id,
        surface,
        kind = principal_kind_label(principal.kind),
        limit = exceeded.limit,
        window_seconds = exceeded.window_seconds,
        retry_after_seconds = exceeded.retry_after_seconds,
        "rate limit exceeded (group dm create)"
    );
    let mut entry = AuditEntry::new(principal.workspace_id, MEMBER_WRITE_RATE_LIMIT_ACTION)
        .by(principal.member_id)
        .via_token(audit_via_token_id(principal))
        .with_schema(
            MEMBER_WRITE_AUDIT_SCHEMA,
            json!({
                "scope": "member",
                "surface": surface,
                "kind": principal_kind_label(principal.kind),
                "limit": exceeded.limit,
                "window_seconds": exceeded.window_seconds,
            }),
        );
    entry.target_type = Some("route".to_string());
    let slot_key = format!(
        "audit:gdm:{surface}:{}:{}",
        principal.workspace_id, principal.member_id
    );
    let slot_window = Duration::from_secs(state.rate_limit.config.window_seconds);
    let rate_limit = state.rate_limit.clone();
    let pool = state.pool.clone();
    let workspace_id = principal.workspace_id;
    let task = tokio::spawn(async move {
        audit_group_dm_denial_once(
            &rate_limit.group_dm.audit_slots,
            &slot_key,
            slot_window,
            Instant::now(),
            move || async move {
                agent_tenant_tx(&pool, workspace_id, move |conn| {
                    Box::pin(async move { write_audit(conn, &entry).await.map(|_| ()) })
                })
                .await
            },
        )
        .await
    });
    if let Err(error) = task.await {
        tracing::error!(error = %error, "group DM rate limit audit task did not finish");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(forwarded: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(value) = forwarded {
            headers.insert("x-forwarded-for", value.parse().expect("header value"));
        }
        headers
    }

    /// #4820 C2a security review (L7): the workspace a self-media request is charged to is the id the
    /// path spells exactly as the handler accepts it, and every other spelling shares one bucket —
    /// so a caller can neither make a key out of arbitrary text nor get a spelling the handler would
    /// decode into a real workspace for free.
    #[test]
    fn a_self_media_request_is_charged_to_the_canonical_workspace_in_its_path() {
        let ws = "01234567-89ab-cdef-0123-456789abcdef";
        let token = "T".repeat(43);
        for (path, scope) in [
            (format!("/v1/self-media/{ws}/{token}"), ws),
            // only the segment right after the prefix is the workspace; what follows it does not matter here
            (format!("/v1/self-media/{ws}/{token}/extra"), ws),
            (format!("/v1/self-media/{ws}/"), ws),
            (format!("/v1/self-media/{ws}"), ws),
            // not written as the handler accepts it: one shared bucket
            (
                format!("/v1/self-media/{}/{token}", ws.to_uppercase()),
                "other",
            ),
            (format!("/v1/self-media/%30{}/{token}", &ws[1..]), "other"),
            (
                format!("/v1/self-media/{}/{token}", ws.replace('-', "")),
                "other",
            ),
            (format!("/v1/self-media/{ws}x/{token}"), "other"),
            (format!("/v1/self-media/ {ws}/{token}"), "other"),
            (format!("/v1/self-media//{token}"), "other"),
            ("/v1/self-media/".to_string(), "other"),
            ("/v1/self-media/not-a-uuid/x".to_string(), "other"),
            (format!("/elsewhere/{ws}/{token}"), "other"),
        ] {
            assert_eq!(self_media_scope(&path), scope, "{path}");
        }
        // a scope never holds the separator the key is joined with
        assert!(!SELF_MEDIA_OTHER_SCOPE.contains(':'));
        assert_eq!(
            refused_key("ip:self-media", Some(ws), "2001:db8::1"),
            format!("ip:self-media:{ws}:2001:db8::1")
        );
        assert_eq!(
            refused_key("ip:runner", None, "198.51.100.1"),
            "ip:runner:198.51.100.1"
        );
    }

    /// ADR-0151 증보 8 W12 (WA19): the write address is charged to the workspace in **its own** path, in
    /// buckets that never meet the read address's (a different key prefix), and the read prefix is not
    /// a scope for it (nor the write prefix for the read route).
    #[test]
    fn an_agent_media_request_is_charged_to_the_canonical_workspace_in_its_path() {
        let ws = "01234567-89ab-cdef-0123-456789abcdef";
        let token = "T".repeat(43);
        for (path, scope) in [
            (format!("/v1/agent-media/{ws}/{token}"), ws),
            (format!("/v1/agent-media/{ws}/{token}/extra"), ws),
            (format!("/v1/agent-media/{ws}"), ws),
            (
                format!("/v1/agent-media/{}/{token}", ws.to_uppercase()),
                "other",
            ),
            (format!("/v1/agent-media/%30{}/{token}", &ws[1..]), "other"),
            (
                format!("/v1/agent-media/{}/{token}", ws.replace('-', "")),
                "other",
            ),
            (format!("/v1/agent-media//{token}"), "other"),
            ("/v1/agent-media/".to_string(), "other"),
            ("/v1/agent-media/not-a-uuid/x".to_string(), "other"),
            // the other prefix is not this one's scope, in either direction
            (format!("/v1/self-media/{ws}/{token}"), "other"),
        ] {
            assert_eq!(agent_media_scope(&path), scope, "{path}");
        }
        assert_eq!(
            self_media_scope(&format!("/v1/agent-media/{ws}/{token}")),
            "other"
        );
        assert_ne!(
            refused_key("ip:agent-media", Some(ws), "198.51.100.1"),
            refused_key("ip:self-media", Some(ws), "198.51.100.1"),
            "a refused read address must never spend a write address's budget"
        );
        assert_ne!(
            refused_key("ip:agent-media-all", None, "198.51.100.1"),
            refused_key("ip:self-media-all", None, "198.51.100.1")
        );
    }

    #[test]
    fn the_window_admits_exactly_the_limit_then_refuses() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let start = Instant::now();
        for attempt in 0..3 {
            assert!(
                limiter.check_at("ip:1.2.3.4", 3, window, start).allowed,
                "request {attempt} is within the limit"
            );
        }
        let refused = limiter.check_at("ip:1.2.3.4", 3, window, start);
        assert!(!refused.allowed);
        assert_eq!(
            refused.retry_after_seconds, 60,
            "the oldest request has not aged at all, so the full window remains"
        );
        assert!(refused.should_log, "the first rejection of a burst logs");
        assert!(
            !limiter.check_at("ip:1.2.3.4", 3, window, start).should_log,
            "the rest of the burst does not"
        );
    }

    /// The window slides: once the oldest request ages out, one more is allowed.
    #[test]
    fn a_request_that_left_the_window_stops_counting() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let start = Instant::now();
        assert!(limiter.check_at("k", 1, window, start).allowed);
        assert!(!limiter.check_at("k", 1, window, start).allowed);
        let later = start + Duration::from_secs(61);
        assert!(
            limiter.check_at("k", 1, window, later).allowed,
            "the only counted request is older than the window"
        );
    }

    /// `Retry-After` shrinks as the oldest request ages, and never reaches 0 —
    /// a client told to retry immediately would just be refused again.
    #[test]
    fn retry_after_tracks_the_oldest_request_and_never_reaches_zero() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let start = Instant::now();
        assert!(limiter.check_at("k", 1, window, start).allowed);
        assert_eq!(
            limiter
                .check_at("k", 1, window, start + Duration::from_secs(20))
                .retry_after_seconds,
            40
        );
        assert_eq!(
            limiter
                .check_at("k", 1, window, start + Duration::from_secs(59))
                .retry_after_seconds,
            1,
            "the floor is one second, not zero"
        );
        assert_eq!(
            limiter
                .check_at("k", 1, window, start + Duration::from_millis(500))
                .retry_after_seconds,
            60,
            "fractional remaining time is rounded up so Retry-After is sufficient"
        );
        assert!(
            limiter
                .check_at("k", 1, window, start + Duration::from_millis(60_500))
                .allowed,
            "waiting the advertised whole seconds must admit the retry"
        );
    }

    #[test]
    fn multi_axis_denial_does_not_consume_an_open_axis() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let start = Instant::now();
        assert!(limiter.check_at("agent", 1, window, start).allowed);

        let denied = limiter.check_many_at(
            &[("new-token", 1), ("agent", 1)],
            window,
            start + Duration::from_secs(59),
        );
        assert!(denied[0].allowed);
        assert!(!denied[1].allowed);
        assert_eq!(denied[1].retry_after_seconds, 1);

        let retry = limiter.check_many_at(
            &[("new-token", 1), ("agent", 1)],
            window,
            start + Duration::from_secs(60),
        );
        assert!(
            retry.iter().all(|verdict| verdict.allowed),
            "the rejected request must not silently fill the token bucket"
        );
    }

    #[test]
    fn keys_are_independent() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let start = Instant::now();
        assert!(limiter.check_at("ip:a", 1, window, start).allowed);
        assert!(!limiter.check_at("ip:a", 1, window, start).allowed);
        assert!(
            limiter.check_at("ip:b", 1, window, start).allowed,
            "one noisy address must not shut out everyone else"
        );
    }

    #[test]
    fn a_zero_limit_disables_the_axis() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let start = Instant::now();
        for _ in 0..100 {
            assert!(limiter.check_at("k", 0, window, start).allowed);
        }
    }

    #[test]
    fn an_unrepresentably_large_window_fails_closed() {
        let limiter = SlidingWindowRateLimiter::new();
        let start = Instant::now();
        assert!(limiter.check_at("k", 1, Duration::MAX, start).allowed);
        assert!(
            !limiter.check_at("k", 1, Duration::MAX, start).allowed,
            "checked_sub underflow must retain rather than erase the bucket"
        );
    }

    #[test]
    fn a_failed_audit_can_release_only_its_own_log_reservation() {
        let limiter = SlidingWindowRateLimiter::new();
        let start = Instant::now();
        let window = Duration::from_secs(60);
        assert!(limiter.check_at("token", 1, window, start).allowed);

        let first_denial = limiter.check_at("token", 1, window, start);
        let reservation = first_denial
            .log_reservation
            .expect("first denial owns the audit reservation");
        assert!(first_denial.should_log);
        assert!(!limiter.check_at("token", 1, window, start).should_log);

        limiter.release_log_reservation("token", reservation.wrapping_add(1));
        assert!(
            !limiter.check_at("token", 1, window, start).should_log,
            "a stale or foreign reservation cannot reopen the audit marker"
        );

        limiter.release_log_reservation("token", reservation);
        assert!(
            limiter.check_at("token", 1, window, start).should_log,
            "a rolled-back audit lets one later denial retry"
        );
    }

    #[test]
    fn the_forwarded_header_wins_over_the_socket_peer() {
        let peer: SocketAddr = "10.0.0.9:44321".parse().expect("peer");
        assert_eq!(
            client_ip(&headers(Some("203.0.113.7, 10.0.0.1")), Some(peer)),
            Some("203.0.113.7".to_string()),
            "behind a proxy the first hop is the client"
        );
        assert_eq!(
            client_ip(&headers(Some("  ")), Some(peer)),
            Some("10.0.0.9".to_string()),
            "a blank header falls through to the peer rather than keying on empty"
        );
        assert_eq!(
            client_ip(&headers(None), Some(peer)),
            Some("10.0.0.9".to_string())
        );
        assert_eq!(
            client_ip(&headers(None), None),
            None,
            "no resolvable caller means do not block (Swift :177-180)"
        );
    }
    // -- #4234 per-member write budget -----------------------------------------

    use std::sync::atomic::AtomicUsize;

    /// Different numbers for every surface, so a swapped field cannot pass by coincidence.
    fn budget_config() -> RateLimitConfig {
        RateLimitConfig {
            message_send_per_member_limit: 11,
            message_send_per_agent_limit: 22,
            scheduled_write_per_member_limit: 33,
            upload_start_per_member_limit: 44,
            unfurl_proxy_per_member_limit: 55,
            photo_draft_per_member_limit: 66,
            unfurl_preview_per_member_limit: 77,
            media_write_per_member_limit: 88,
            thread_read_all_per_member_limit: 99,
            channel_join_per_member_limit: 111,
            channel_edit_per_member_limit: 122,
            attachment_list_per_member_limit: 133,
            work_item_create_per_member_limit: 144,
            message_ref_resolve_per_member_limit: 166,
            huddle_start_per_member_limit: 155,
            group_dm_create_per_member_limit: 177,
            group_dm_rename_per_member_limit: 188,
            message_search_per_member_limit: 199,
            photo_model_per_member_limit: 211,
            ..RateLimitConfig::default()
        }
    }

    #[test]
    fn the_limit_follows_the_surface_and_only_the_send_surface_tells_humans_from_agents() {
        let config = budget_config();
        let limit = |surface, kind| member_write_limit(&config, surface, kind);
        assert_eq!(limit(MemberWrite::MessageSend, PrincipalKind::Human), 11);
        assert_eq!(limit(MemberWrite::MessageSend, PrincipalKind::Agent), 22);
        assert_eq!(
            limit(MemberWrite::MessageSend, PrincipalKind::WorkHost),
            22,
            "a machine credential is held to the agents' budget, not the humans'"
        );
        for kind in [
            PrincipalKind::Human,
            PrincipalKind::Agent,
            PrincipalKind::WorkHost,
        ] {
            assert_eq!(limit(MemberWrite::ScheduledWrite, kind), 33);
            assert_eq!(
                limit(MemberWrite::UploadStart, kind),
                44,
                "an agent bearer cannot reach this route today; if one ever does it is held to a budget, not exempt"
            );
            assert_eq!(
                limit(MemberWrite::UnfurlProxy, kind),
                55,
                "the proxy budget is one number for every credential"
            );
            assert_eq!(
                limit(MemberWrite::PhotoDraft, kind),
                66,
                "a photo start has one limit whoever asks"
            );
            assert_eq!(
                limit(MemberWrite::UnfurlPreview, kind),
                77,
                "the preview budget is its own number, not the proxy's"
            );
            assert_eq!(
                limit(MemberWrite::MediaWrite, kind),
                88,
                "a media write has one limit whoever asks, and it is not the upload start's"
            );
            assert_eq!(
                limit(MemberWrite::ThreadReadAll, kind),
                99,
                "the thread read-all budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::ChannelJoin, kind),
                111,
                "the channel join budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::ChannelEdit, kind),
                122,
                "the channel edit budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::AttachmentList, kind),
                133,
                "the attachment list budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::WorkItemCreate, kind),
                144,
                "the work item create budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::WorkItemEdit, kind),
                144,
                "the work item edit budget shares the create number in its own key space"
            );
            assert_eq!(
                limit(MemberWrite::MessageRefResolve, kind),
                166,
                "the message ref resolve budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::HuddleStart, kind),
                155,
                "huddle start holds human, agent, and work-host credentials to one shared limit"
            );
            assert_eq!(
                limit(MemberWrite::GroupDmCreate, kind),
                177,
                "group dm create budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::GroupDmRename, kind),
                188,
                "group dm rename budget is its own number"
            );
            assert_eq!(
                limit(MemberWrite::PhotoModel, kind),
                211,
                "the photo model read has its own number, not the photo start's"
            );
            assert_eq!(
                limit(MemberWrite::MessageSearch, kind),
                199,
                "message search holds human, agent, and work-host credentials to one shared limit"
            );
        }
    }

    /// The labels are an audit-row contract (`detail.surface`) and the prefixes keep one
    /// surface's spending from refusing another's.
    #[test]
    fn every_surface_has_its_own_label_and_its_own_key_space() {
        let member = Uuid::from_u128(7);
        let surfaces = [
            (MemberWrite::MessageSend, "message_send"),
            (MemberWrite::ScheduledWrite, "scheduled_write"),
            (MemberWrite::UploadStart, "upload_start"),
            (MemberWrite::UnfurlProxy, "unfurl_proxy"),
            (MemberWrite::PhotoDraft, "photo_draft"),
            (MemberWrite::UnfurlPreview, "unfurl_preview"),
            (MemberWrite::MediaWrite, "media_write"),
            (MemberWrite::ThreadReadAll, "thread_read_all"),
            (MemberWrite::ChannelJoin, "channel_join"),
            (MemberWrite::ChannelEdit, "channel_edit"),
            (MemberWrite::AttachmentList, "attachment_list"),
            (MemberWrite::WorkItemCreate, "work_item_create"),
            (MemberWrite::WorkItemEdit, "work_item_edit"),
            (MemberWrite::MessageRefResolve, "message_ref_resolve"),
            (MemberWrite::HuddleStart, "huddle_start"),
            (MemberWrite::GroupDmCreate, "group_dm_create"),
            (MemberWrite::GroupDmRename, "group_dm_rename"),
            (MemberWrite::MessageSearch, "message_search"),
            (MemberWrite::PhotoModel, "photo_model"),
        ];
        let mut keys = std::collections::HashSet::new();
        for (surface, label) in surfaces {
            assert_eq!(surface.label(), label);
            assert!(keys.insert(member_write_key(surface, member)));
        }
        assert_eq!(keys.len(), 19);
        assert_ne!(
            member_write_key(MemberWrite::MessageSend, member),
            member_write_key(MemberWrite::MessageSend, Uuid::from_u128(8)),
            "two members never share a bucket"
        );
    }

    #[tokio::test]
    async fn huddle_start_spend_holds_human_agent_and_work_host_to_the_same_budget() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(50))
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let state = AppState::new(
            pool,
            "huddle-start-budget-test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_rate_limit(RateLimitConfig {
            window_seconds: 60,
            huddle_start_per_member_limit: 2,
            message_send_per_member_limit: 50,
            message_send_per_agent_limit: 100,
            ..RateLimitConfig::default()
        });
        let principal_of = |member_id: Uuid, kind: PrincipalKind| Principal {
            member_id,
            workspace_id: Uuid::from_u128(1),
            token_id: Some(Uuid::new_v4()),
            scopes: Vec::new(),
            kind,
        };

        // Human, Agent, and WorkHost each get the exact same limit (2), never the send limit.
        for kind in [
            PrincipalKind::Human,
            PrincipalKind::Agent,
            PrincipalKind::WorkHost,
        ] {
            let member = principal_of(Uuid::new_v4(), kind);
            assert!(
                spend_member_write(&state, MemberWrite::HuddleStart, &member)
                    .await
                    .is_ok(),
                "{kind:?} 1st start is inside the budget"
            );
            assert!(
                spend_member_write(&state, MemberWrite::HuddleStart, &member)
                    .await
                    .is_ok(),
                "{kind:?} 2nd start is inside the budget"
            );
            let retry_after = spend_member_write(&state, MemberWrite::HuddleStart, &member)
                .await
                .expect_err("3rd start must be refused for every credential kind");
            assert!(
                (1..=60).contains(&retry_after),
                "{kind:?} Retry-After must stay inside the configured window: {retry_after}"
            );
        }

        // Switching credential kind for the same member_id cannot bypass the member's bucket.
        let shared_member_id = Uuid::new_v4();
        let as_human = principal_of(shared_member_id, PrincipalKind::Human);
        let as_agent = principal_of(shared_member_id, PrincipalKind::Agent);
        assert!(
            spend_member_write(&state, MemberWrite::HuddleStart, &as_human)
                .await
                .is_ok()
        );
        assert!(
            spend_member_write(&state, MemberWrite::HuddleStart, &as_agent)
                .await
                .is_ok()
        );
        assert!(
            spend_member_write(&state, MemberWrite::HuddleStart, &as_agent)
                .await
                .is_err(),
            "same member_id across human and agent credentials shares one huddle_start bucket"
        );
        // MessageSend stays in its own key space.
        assert!(
            spend_member_write(&state, MemberWrite::MessageSend, &as_human)
                .await
                .is_ok(),
            "spending HuddleStart must not spend MessageSend"
        );

        // Positive control: limit 0 disables the huddle start axis.
        let unlimited = AppState::new(
            momo_db::sqlx::postgres::PgPoolOptions::new()
                .acquire_timeout(Duration::from_millis(50))
                .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
                .expect("lazy pool"),
            "huddle-start-budget-test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_rate_limit(RateLimitConfig {
            huddle_start_per_member_limit: 0,
            ..RateLimitConfig::default()
        });
        let anyone = principal_of(Uuid::new_v4(), PrincipalKind::Human);
        for _ in 0..15 {
            assert!(
                spend_member_write(&unlimited, MemberWrite::HuddleStart, &anyone)
                    .await
                    .is_ok()
            );
        }
    }

    #[tokio::test]
    async fn message_search_spend_shares_devices_and_credentials_and_isolates_members_and_surfaces()
    {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(50))
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let state = AppState::new(
            pool,
            "message-search-budget-test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_rate_limit(RateLimitConfig {
            window_seconds: 60,
            message_search_per_member_limit: 2,
            message_send_per_member_limit: 50,
            message_send_per_agent_limit: 100,
            attachment_list_per_member_limit: 50,
            ..RateLimitConfig::default()
        });
        let principal_of = |member_id: Uuid, token_id: Uuid, kind: PrincipalKind| Principal {
            member_id,
            workspace_id: Uuid::from_u128(1),
            token_id: Some(token_id),
            scopes: Vec::new(),
            kind,
        };

        // Two distinct device sessions (token_id) of the same member share one bucket.
        let alice_id = Uuid::new_v4();
        let alice_dev1 = principal_of(alice_id, Uuid::new_v4(), PrincipalKind::Human);
        let alice_dev2 = principal_of(alice_id, Uuid::new_v4(), PrincipalKind::Human);
        assert!(
            spend_member_write(&state, MemberWrite::MessageSearch, &alice_dev1)
                .await
                .is_ok()
        );
        assert!(
            spend_member_write(&state, MemberWrite::MessageSearch, &alice_dev2)
                .await
                .is_ok()
        );
        let retry_after = spend_member_write(&state, MemberWrite::MessageSearch, &alice_dev1)
            .await
            .expect_err("3rd search across two device sessions must be refused");
        assert!(
            (1..=60).contains(&retry_after),
            "Retry-After must stay inside the configured window: {retry_after}"
        );

        // Switching credential kind for the same member_id cannot bypass the bucket.
        let alice_as_agent = principal_of(alice_id, Uuid::new_v4(), PrincipalKind::Agent);
        assert!(
            spend_member_write(&state, MemberWrite::MessageSearch, &alice_as_agent)
                .await
                .is_err(),
            "same member_id with another credential kind shares the message_search bucket"
        );

        // Positive control: another member and other surfaces stay untouched.
        let bob = principal_of(Uuid::new_v4(), Uuid::new_v4(), PrincipalKind::Human);
        assert!(
            spend_member_write(&state, MemberWrite::MessageSearch, &bob)
                .await
                .is_ok(),
            "spending Alice's search budget must not affect Bob"
        );
        for other_surface in [
            MemberWrite::MessageSend,
            MemberWrite::AttachmentList,
            MemberWrite::MessageRefResolve,
        ] {
            assert!(
                spend_member_write(&state, other_surface, &alice_dev1)
                    .await
                    .is_ok(),
                "spending MessageSearch must not spend {other_surface:?}"
            );
        }

        // Positive control: Agent and WorkHost credentials are held to the same search limit.
        for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
            let member = principal_of(Uuid::new_v4(), Uuid::new_v4(), kind);
            assert!(
                spend_member_write(&state, MemberWrite::MessageSearch, &member)
                    .await
                    .is_ok()
            );
            assert!(
                spend_member_write(&state, MemberWrite::MessageSearch, &member)
                    .await
                    .is_ok()
            );
            assert!(
                spend_member_write(&state, MemberWrite::MessageSearch, &member)
                    .await
                    .is_err(),
                "{kind:?} must be refused past message_search_per_member_limit"
            );
        }

        // Positive control: limit 0 disables the search axis.
        let unlimited = AppState::new(
            momo_db::sqlx::postgres::PgPoolOptions::new()
                .acquire_timeout(Duration::from_millis(50))
                .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
                .expect("lazy pool"),
            "message-search-budget-test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_rate_limit(RateLimitConfig {
            message_search_per_member_limit: 0,
            ..RateLimitConfig::default()
        });
        let anyone = principal_of(Uuid::new_v4(), Uuid::new_v4(), PrincipalKind::Human);
        for _ in 0..10 {
            assert!(
                spend_member_write(&unlimited, MemberWrite::MessageSearch, &anyone)
                    .await
                    .is_ok()
            );
        }
    }

    fn db_failure() -> DbError {
        DbError::from(momo_db::sqlx::Error::PoolClosed)
    }

    /// Run the audit bookkeeping with a stand-in writer that counts its calls.
    async fn audit_with(
        limiter: &SlidingWindowRateLimiter,
        key: &str,
        reservation: u64,
        now: Instant,
        write_succeeds: bool,
        calls: &AtomicUsize,
    ) -> bool {
        audit_denial_once(
            limiter,
            key,
            reservation,
            Duration::from_secs(60),
            now,
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                if write_succeeds {
                    Ok(())
                } else {
                    Err(db_failure())
                }
            },
        )
        .await
    }

    /// A caller that stays just over the limit is admitted once for every request that
    /// ages out, and each admission resets the burst marker — so "one row per burst"
    /// alone is up to `limit` rows a window. The audit slot is what makes it one.
    #[tokio::test]
    async fn a_committed_audit_row_closes_the_slot_even_when_the_burst_restarts() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let (key, calls, t0) = ("write:send:m", AtomicUsize::new(0), Instant::now());
        let at = |millis: u64| t0 + Duration::from_millis(millis);

        assert!(limiter.check_at(key, 2, window, at(0)).allowed);
        assert!(limiter.check_at(key, 2, window, at(10_000)).allowed);
        let first = limiter.check_at(key, 2, window, at(11_000));
        assert!(!first.allowed);
        let reservation = first
            .log_reservation
            .expect("the first denial owns the marker");
        assert!(audit_with(&limiter, key, reservation, at(11_000), true, &calls).await);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // The oldest request ages out, the key admits one and the marker resets: the next
        // denial is a NEW burst, inside the window the audit slot already covers.
        assert!(limiter.check_at(key, 2, window, at(60_500)).allowed);
        let restarted = limiter.check_at(key, 2, window, at(60_600));
        assert!(!restarted.allowed);
        assert!(restarted.should_log, "the limiter calls this a new burst");
        let again = restarted.log_reservation.expect("a new marker");
        assert!(
            !audit_with(&limiter, key, again, at(60_600), true, &calls).await,
            "…and the slot refuses a second row in the same window"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1, "the writer never ran");

        // A window after the row committed (11 s + 60 s) the slot is open again.
        assert!(limiter.check_at(key, 2, window, at(71_500)).allowed);
        let next = limiter.check_at(key, 2, window, at(71_600));
        assert!(next.should_log);
        assert!(
            audit_with(
                &limiter,
                key,
                next.log_reservation.expect("a marker"),
                at(71_600),
                true,
                &calls
            )
            .await
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    /// A row that did not commit must not count as recorded: the burst's marker is handed
    /// back so the next denial retries it, and the slot stays open for that retry.
    #[tokio::test]
    async fn a_failed_audit_row_hands_the_marker_back_and_leaves_the_slot_open() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let (key, calls, t0) = ("write:upload:m", AtomicUsize::new(0), Instant::now());

        assert!(limiter.check_at(key, 1, window, t0).allowed);
        let denied = limiter.check_at(key, 1, window, t0);
        let reservation = denied.log_reservation.expect("first denial");
        assert!(!audit_with(&limiter, key, reservation, t0, false, &calls).await);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let retry = limiter.check_at(key, 1, window, t0);
        assert!(
            retry.should_log,
            "the marker came back, so the same burst's next denial carries the retry"
        );
        assert!(
            audit_with(
                &limiter,
                key,
                retry.log_reservation.expect("a marker"),
                t0,
                true,
                &calls
            )
            .await,
            "a failure did not close the slot, so the retry wrote"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(
            !limiter.check_at(key, 1, window, t0).should_log,
            "a committed row keeps its marker: the rest of the burst logs nothing"
        );
    }

    /// Drive `future` until it has reached its first real wait (the stand-in database write),
    /// without letting it finish.
    async fn run_to_first_wait<F: Future + Unpin>(future: &mut F) {
        tokio::select! {
            biased;
            _ = &mut *future => panic!("the stand-in write finished; it was meant to be waiting"),
            _ = tokio::task::yield_now() => {}
        }
    }

    /// The overlap the slot is taken *before* the write for. The first row is still being
    /// written (a database that stalls) when the burst restarts and its first denial reaches
    /// the slot: it has to find the slot taken. A slot that only closed once the row had
    /// committed would let both write.
    #[tokio::test]
    async fn a_row_still_in_flight_holds_the_slot_against_a_burst_that_restarts_meanwhile() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let (key, calls, t0) = ("write:send:m", AtomicUsize::new(0), Instant::now());
        let at = |millis: u64| t0 + Duration::from_millis(millis);

        assert!(limiter.check_at(key, 2, window, at(0)).allowed);
        assert!(limiter.check_at(key, 2, window, at(10_000)).allowed);
        let first = limiter.check_at(key, 2, window, at(11_000));
        let first_reservation = first
            .log_reservation
            .expect("the first denial owns the marker");

        // The first row's write starts and does not finish until `finish` fires.
        let (finish, finished) = tokio::sync::oneshot::channel::<()>();
        let counted = &calls;
        let in_flight = audit_denial_once(
            &limiter,
            key,
            first_reservation,
            window,
            at(11_000),
            move || async move {
                counted.fetch_add(1, Ordering::SeqCst);
                let _ = finished.await;
                Ok(())
            },
        );
        tokio::pin!(in_flight);
        run_to_first_wait(&mut in_flight).await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "the first row is being written"
        );

        // Meanwhile the oldest request ages out, the key admits one, and the next denial is a
        // NEW burst with a marker of its own.
        assert!(limiter.check_at(key, 2, window, at(60_500)).allowed);
        let restarted = limiter.check_at(key, 2, window, at(60_600));
        assert!(restarted.should_log, "the limiter calls this a new burst");
        assert!(
            !audit_with(
                &limiter,
                key,
                restarted.log_reservation.expect("a new marker"),
                at(60_600),
                true,
                &calls
            )
            .await,
            "the row in flight holds the slot, so the new burst writes nothing"
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "the second writer never ran"
        );

        finish.send(()).expect("the first write is still waiting");
        assert!(in_flight.await, "the first row committed");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    /// The slot is one per member and surface, not one for the server: a member's audit row
    /// must not silence another member's, nor the same member's other surface.
    #[tokio::test]
    async fn one_members_audit_row_does_not_close_another_members_slot() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let (calls, t0) = (AtomicUsize::new(0), Instant::now());
        for key in ["write:send:m1", "write:send:m2", "write:upload:m1"] {
            assert!(limiter.check_at(key, 1, window, t0).allowed);
            let denied = limiter.check_at(key, 1, window, t0);
            let reservation = denied.log_reservation.expect("the first denial of its key");
            assert!(
                audit_with(&limiter, key, reservation, t0, true, &calls).await,
                "{key} writes its own row"
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    fn rate_limit_state() -> Arc<RateLimitState> {
        Arc::new(RateLimitState {
            config: RateLimitConfig::default(),
            limiter: SlidingWindowRateLimiter::new(),
            member_writes: SlidingWindowRateLimiter::new(),
            password_guesses: PasswordGuessLimiter::default(),
            group_dm: GroupDmCreateLimiter::default(),
        })
    }

    /// The request that asked for the row can be dropped (its client hung up) at any point
    /// after the write started, and the write must not notice: the row, its commit and the
    /// slot bookkeeping go on without it. (#4234 review r1, H-1: inline, a drop before the
    /// `COMMIT` answer lost the row, and a drop after it reopened the slot for a second row.)
    #[tokio::test]
    async fn a_dropped_request_does_not_cancel_the_audit_write() {
        let state = rate_limit_state();
        let window = Duration::from_secs(60);
        let key = "write:send:m";
        assert!(state.member_writes.check(key, 1, window).allowed);
        let denied = state.member_writes.check(key, 1, window);
        let reservation = denied
            .log_reservation
            .expect("the first denial owns the marker");

        let (answer, answered) = tokio::sync::oneshot::channel::<()>();
        let committed = Arc::new(AtomicUsize::new(0));
        {
            let committed = committed.clone();
            let request = audit_denial_detached(
                state.clone(),
                key.to_string(),
                reservation,
                window,
                move || async move {
                    let _ = answered.await; // the database answers late
                    committed.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
            );
            tokio::pin!(request);
            run_to_first_wait(&mut request).await;
            // `request` is dropped here, with its row still being written.
        }
        answer.send(()).expect("the write is still waiting");
        for _ in 0..100 {
            if committed.load(Ordering::SeqCst) == 1 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            committed.load(Ordering::SeqCst),
            1,
            "the write ran to its end although the request that asked for it was gone"
        );

        // It counted as written: the slot stays closed for the window, so the next denial of a
        // restarted burst writes nothing. (A guard that had been dropped with the request would
        // have reopened it.)
        let slot = format!("audit:{key}");
        assert!(
            !state.member_writes.check(&slot, 1, window).allowed,
            "a row that committed keeps its slot closed"
        );
    }

    /// A write that panics gives the slot and the marker back while its task unwinds, and is
    /// reported as not written (#4234 review r2, N-2): the claim in `audit_denial_detached`'s
    /// docs, which no other test reaches.
    #[tokio::test]
    async fn a_panicking_audit_write_gives_the_slot_and_the_marker_back() {
        let state = rate_limit_state();
        let window = Duration::from_secs(60);
        let key = "write:send:m";
        assert!(state.member_writes.check(key, 1, window).allowed);
        let reservation = state
            .member_writes
            .check(key, 1, window)
            .log_reservation
            .expect("first denial");

        let written = audit_denial_detached(
            state.clone(),
            key.to_string(),
            reservation,
            window,
            || async {
                if true {
                    panic!("the write blew up");
                }
                Ok(())
            },
        )
        .await;
        assert!(!written, "a panicked task is reported as not written");

        let retry = state.member_writes.check(key, 1, window);
        assert!(retry.should_log, "the marker came back after the panic");
        assert!(
            audit_denial_detached(
                state.clone(),
                key.to_string(),
                retry.log_reservation.expect("a marker"),
                window,
                || async { Ok(()) },
            )
            .await,
            "the slot came back after the panic, so the retry wrote"
        );
    }

    /// A request that is *not* dropped gets the result back, and a failed write still hands the
    /// slot and the marker back through the detached task.
    #[tokio::test]
    async fn the_detached_audit_reports_the_result_and_a_failure_gives_the_slot_back() {
        let state = rate_limit_state();
        let window = Duration::from_secs(60);
        let key = "write:upload:m";
        assert!(state.member_writes.check(key, 1, window).allowed);
        let denied = state.member_writes.check(key, 1, window);
        let reservation = denied.log_reservation.expect("first denial");

        let failed = audit_denial_detached(
            state.clone(),
            key.to_string(),
            reservation,
            window,
            || async { Err(db_failure()) },
        )
        .await;
        assert!(!failed, "a failed write is reported as not written");

        let retry = state.member_writes.check(key, 1, window);
        assert!(retry.should_log, "the marker came back through the task");
        let written = audit_denial_detached(
            state.clone(),
            key.to_string(),
            retry.log_reservation.expect("a marker"),
            window,
            || async { Ok(()) },
        )
        .await;
        assert!(written, "the slot came back too, so the retry wrote");
        assert!(
            !state.member_writes.check(key, 1, window).should_log,
            "a committed row keeps its marker"
        );
    }

    /// A client that goes away drops the request future wherever it is. If that is the audit
    /// write, the slot and the marker have to come back with it — otherwise one dropped
    /// connection at the first denial would close the slot and silence the audit for a window.
    #[tokio::test]
    async fn an_audit_write_dropped_mid_flight_gives_the_slot_and_the_marker_back() {
        let limiter = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let (key, calls, t0) = ("write:upload:m", AtomicUsize::new(0), Instant::now());

        assert!(limiter.check_at(key, 1, window, t0).allowed);
        let denied = limiter.check_at(key, 1, window, t0);
        let reservation = denied.log_reservation.expect("first denial");
        {
            let counted = &calls;
            let hung =
                audit_denial_once(&limiter, key, reservation, window, t0, move || async move {
                    counted.fetch_add(1, Ordering::SeqCst);
                    std::future::pending::<Result<(), DbError>>().await
                });
            tokio::pin!(hung);
            run_to_first_wait(&mut hung).await;
            assert_eq!(calls.load(Ordering::SeqCst), 1, "the write had started");
            // `hung` is dropped here, with the write unfinished: the client went away.
        }

        let retry = limiter.check_at(key, 1, window, t0);
        assert!(
            retry.should_log,
            "the marker came back with the dropped write"
        );
        assert!(
            audit_with(
                &limiter,
                key,
                retry.log_reservation.expect("a marker"),
                t0,
                true,
                &calls
            )
            .await,
            "…and so did the slot: the retry wrote"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    // -- #4625 per-account password-guess budget ---------------------------------

    fn guess_budget(limit: u32) -> AccountGuessBudget {
        AccountGuessBudget::new(Arc::new(RateLimitState {
            config: RateLimitConfig {
                password_guess_per_account_limit: limit,
                ..RateLimitConfig::default()
            },
            limiter: SlidingWindowRateLimiter::new(),
            member_writes: SlidingWindowRateLimiter::new(),
            password_guesses: PasswordGuessLimiter::default(),
            group_dm: GroupDmCreateLimiter::default(),
        }))
    }

    /// The budget is the account's: the limit admits exactly that many guesses, the next
    /// is refused with a truthful `Retry-After`, and the window slides.
    #[test]
    fn an_account_may_be_guessed_at_exactly_its_limit_per_window() {
        let budget = guess_budget(3);
        let (workspace, member) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();
        for attempt in 0..3 {
            assert!(
                budget
                    .spend_at(workspace, member, "ada@example.com", start)
                    .is_ok(),
                "guess {attempt} is within the budget"
            );
        }
        let refused = budget
            .spend_at(workspace, member, "ada@example.com", start)
            .expect_err("the fourth guess in one window is refused");
        assert_eq!(
            refused.retry_after_seconds, 60,
            "nothing has aged, so the whole window remains"
        );
        assert!(
            budget
                .spend_at(
                    workspace,
                    member,
                    "ada@example.com",
                    start + Duration::from_secs(61)
                )
                .is_ok(),
            "the window slid, so the budget has room again"
        );
    }

    /// The key is the account — workspace and stored address — and nothing else, so one
    /// account's spent budget refuses neither another address nor another workspace's
    /// account with the same address, and the member id (which the caller of a door that
    /// has only an address cannot supply) is not part of it.
    #[test]
    fn the_budget_is_keyed_by_workspace_and_address_and_nothing_else() {
        let budget = guess_budget(1);
        let (workspace, other_workspace) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();
        assert!(budget
            .spend_at(workspace, Uuid::new_v4(), "ada@example.com", start)
            .is_ok());
        assert!(
            budget
                .spend_at(workspace, Uuid::new_v4(), "ada@example.com", start)
                .is_err(),
            "another member id with the same stored address is the same account's budget"
        );
        assert!(
            budget
                .spend_at(workspace, Uuid::new_v4(), "grace@example.com", start)
                .is_ok(),
            "another address in the same workspace is another account"
        );
        assert!(
            budget
                .spend_at(other_workspace, Uuid::new_v4(), "ada@example.com", start)
                .is_ok(),
            "the same address in another workspace is another account"
        );
        let key = password_guess_key(workspace, "ada@example.com");
        assert_eq!(
            key,
            password_guess_key(workspace, "ada@example.com"),
            "one function, one key: what a second door has to reuse"
        );
        let digest = key
            .strip_prefix(&format!("pwguess:{workspace}:"))
            .expect("the workspace is in the key");
        assert!(
            is_sha256_hex(digest),
            "the address enters only as a digest: {key}"
        );
    }

    /// A SHA-256 in lower-case hex: 64 characters of `0-9a-f`, nothing else.
    fn is_sha256_hex(text: &str) -> bool {
        text.len() == 64
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    /// #6175 (ADR-0227 D9, O-4): the budget's window never goes under a minute. With the
    /// shared window set to one second, the spent budget is still spent two seconds later —
    /// and neighbours on the shared map, checked at their one-second window, cannot sweep
    /// it away (its counters are not on that map).
    #[test]
    fn the_guess_window_does_not_go_under_a_minute() {
        let state = Arc::new(RateLimitState {
            config: RateLimitConfig {
                window_seconds: 1,
                password_guess_per_account_limit: 2,
                ..RateLimitConfig::default()
            },
            ..RateLimitState::default()
        });
        assert_eq!(
            password_guess_window(&state.config),
            Duration::from_secs(60)
        );
        let budget = AccountGuessBudget::new(state.clone());
        let (workspace, member) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();
        for _ in 0..2 {
            assert!(budget
                .spend_at(workspace, member, "ada@example.com", start)
                .is_ok());
        }
        // Enough one-second traffic on the shared map to trigger its sweep.
        for n in 0..(SWEEP_INTERVAL + 1) {
            state.limiter.check_at(
                &format!("ip:198.51.100.{n}"),
                1,
                Duration::from_secs(1),
                start + Duration::from_secs(2),
            );
        }
        let refused = budget
            .spend_at(
                workspace,
                member,
                "ada@example.com",
                start + Duration::from_secs(2),
            )
            .expect_err("two seconds into a one-second shared window, still refused");
        assert_eq!(refused.retry_after_seconds, 58);
        assert!(budget
            .spend_at(
                workspace,
                member,
                "ada@example.com",
                start + Duration::from_secs(61)
            )
            .is_ok());
    }

    /// #6175 (ADR-0227 D9): made-up names and addresses do not pile keys up. When an attempt
    /// is counted, the map holds only keys with an entry inside the last window — whether the
    /// earlier keys came in one burst or one at a time across the window.
    #[test]
    fn guess_keys_do_not_outlive_their_window() {
        let window = PASSWORD_GUESS_WINDOW_FLOOR;
        let start = Instant::now();
        let key = |n: &str| password_guess_key_for_name(&format!("made-up-{n}"), "ada@example.com");

        // One at a time: 0 s, 1 s, 60 s, 62 s.
        let limiter = PasswordGuessLimiter::default();
        let mut held = Vec::new();
        for second in [0, 1, 60, 62] {
            let at = start + Duration::from_secs(second);
            assert!(
                limiter
                    .check_at(&key(&second.to_string()), 5, window, at)
                    .allowed
            );
            held.push(limiter.key_count());
        }
        assert_eq!(
            held,
            vec![1, 2, 2, 2],
            "keys held after the attempts at 0, 1, 60, 62 s"
        );

        // A burst: ten thousand at once, kept while live, gone a window on.
        let limiter = PasswordGuessLimiter::default();
        for n in 0..10_000 {
            assert!(
                limiter
                    .check_at(&key(&n.to_string()), 5, window, start)
                    .allowed
            );
        }
        assert_eq!(limiter.key_count(), 10_000);
        limiter.check_at(&key("half"), 5, window, start + Duration::from_secs(30));
        assert_eq!(limiter.key_count(), 10_001, "live keys are kept");
        limiter.check_at(&key("later"), 5, window, start + Duration::from_secs(61));
        assert_eq!(
            limiter.key_count(),
            2,
            "a minute and a second later only the half-way key and this one are left"
        );
        // A key refreshed inside the window is not dropped with its older entry.
        limiter.check_at(&key("half"), 5, window, start + Duration::from_secs(80));
        limiter.check_at(&key("last"), 5, window, start + Duration::from_secs(95));
        assert_eq!(
            limiter.key_count(),
            3,
            "`half` (its 30 s entry gone, its 80 s one live), `later` (61 s) and this one…"
        );
        limiter.check_at(&key("last"), 5, window, start + Duration::from_secs(122));
        assert_eq!(
            limiter.key_count(),
            2,
            "…until its entry leaves the window: `half`, `last`"
        );
    }

    /// #6175 (ADR-0227 D9): neither the address nor a made-up workspace name is kept in a key,
    /// and a name's key is its own budget, not any workspace's. Each key is a fixed prefix and a
    /// SHA-256 digest — a shape no typed text can survive in — and different inputs part.
    #[test]
    fn a_guess_key_holds_no_address_and_no_name() {
        let workspace = Uuid::new_v4();
        let by_id = password_guess_key(workspace, "zqx-address@example.com");
        let by_name = password_guess_key_for_name("zqx-team", "zqx-address@example.com");
        let id_digest = by_id
            .strip_prefix(&format!("pwguess:{workspace}:"))
            .expect("an id key is the workspace and a digest");
        let name_digest = by_name
            .strip_prefix("pwguess:name:")
            .expect("a name key is its own space and a digest");
        assert!(is_sha256_hex(id_digest), "{by_id}");
        assert!(is_sha256_hex(name_digest), "{by_name}");
        for key in [&by_id, &by_name] {
            assert!(!key.contains('@') && !key.contains("zqx"), "{key}");
        }
        // Same input, same key; any other name or address, another key.
        assert_eq!(
            by_name,
            password_guess_key_for_name("zqx-team", "zqx-address@example.com")
        );
        assert_ne!(
            by_name,
            password_guess_key_for_name("zqy-team", "zqx-address@example.com")
        );
        assert_ne!(
            by_name,
            password_guess_key_for_name("zqx-team", "zqy-address@example.com")
        );
        assert_ne!(
            by_id,
            password_guess_key(workspace, "zqy-address@example.com")
        );

        // The address axis: whatever the forwarded header says, at any length, is one
        // fixed-length key with nothing of it inside.
        let long = format!("zqx-{}", "x".repeat(200_000));
        for address in ["203.0.113.7", "zqx-not-an-address", long.as_str()] {
            let key = login_failure_key(address);
            let digest = key
                .strip_prefix("loginfail:ip:")
                .expect("an address key is its own space and a digest");
            assert!(is_sha256_hex(digest), "{}", &key[..key.len().min(80)]);
            assert!(
                !key.contains("zqx") && !key.contains("203.0"),
                "{}",
                &key[..key.len().min(80)]
            );
        }
        assert_ne!(
            login_failure_key("203.0.113.7"),
            login_failure_key("203.0.113.8")
        );
        assert_eq!(
            login_failure_key("203.0.113.7"),
            login_failure_key("203.0.113.7")
        );
    }

    /// A budget of 0 in a hand-built config is not "off": it is the default.
    #[test]
    fn a_zero_budget_is_the_default_not_an_off_switch() {
        let budget = guess_budget(0);
        assert_eq!(
            budget.limit(),
            RateLimitConfig::default().password_guess_per_account_limit
        );
        let (workspace, member) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();
        let admitted = (0..100)
            .take_while(|_| {
                budget
                    .spend_at(workspace, member, "ada@example.com", start)
                    .is_ok()
            })
            .count();
        assert_eq!(
            admitted,
            RateLimitConfig::default().password_guess_per_account_limit as usize,
            "a 0 must not let the guesses through unbudgeted"
        );
    }

    /// This budget does not touch the per-IP, password-change or member-write keys — and
    /// they do not touch it: an `ip:` or `pwchange:` bucket being full says nothing about an
    /// account's guesses.
    #[test]
    fn the_guess_budget_has_its_own_key_space() {
        let budget = guess_budget(1);
        let (workspace, member) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();
        let window = Duration::from_secs(60);
        for key in [
            format!("ip:{workspace}"),
            format!("pwchange:member:{member}"),
            format!("pwchange:ip:{workspace}"),
        ] {
            assert!(
                budget
                    .state
                    .limiter
                    .check_at(&key, 1, window, start)
                    .allowed,
                "{key}"
            );
        }
        assert!(
            budget
                .spend_at(workspace, member, "ada@example.com", start)
                .is_ok(),
            "full neighbours do not spend the account's guesses"
        );
    }

    // ---- CallTraceBudget (ADR-0200 증보 4, #4618) -------------------------------------------

    /// The two numbers ADR-0200 증보 4 (A4) states: 240 rows an hour per credential. The test below
    /// walks `PER_HOUR` whatever it is, so on its own it would follow a change; the PostgreSQL suite
    /// pins 240 too but runs only where a database is. This line is the default lane's pin: changing
    /// the number is an edit of this test and of the ADR together.
    #[test]
    fn the_call_trace_budget_is_the_number_the_adr_states() {
        assert_eq!(CallTraceBudget::PER_HOUR, 240);
        assert_eq!(CallTraceBudget::WINDOW, Duration::from_secs(3600));
    }

    /// The budget is the cap, per credential, and an hour later it reopens.
    #[test]
    fn the_call_trace_budget_stops_at_its_cap_and_a_new_hour_reopens_it() {
        let budget = CallTraceBudget::default();
        let t0 = Instant::now();
        let credential = Uuid::new_v4();
        for spent in 0..CallTraceBudget::PER_HOUR {
            assert!(
                budget.admit_at(credential, t0).allowed,
                "row {} of {}",
                spent + 1,
                CallTraceBudget::PER_HOUR
            );
        }
        let spent = budget.admit_at(credential, t0);
        assert!(!spent.allowed, "the budget is spent");
        assert!(
            spent.should_log,
            "the first refusal of a burst is announced"
        );
        assert!(spent.retry_after_seconds > 0);
        assert!(
            !budget.admit_at(credential, t0).should_log,
            "and only the first"
        );
        // Another credential has a budget of its own.
        assert!(budget.admit_at(Uuid::new_v4(), t0).allowed);
        // An hour on, the oldest rows have left the window.
        assert!(
            budget
                .admit_at(
                    credential,
                    t0 + CallTraceBudget::WINDOW + Duration::from_secs(1)
                )
                .allowed
        );
    }

    /// The hazard the type exists for. A shared limiter is swept at the window of whichever call
    /// triggers the sweep; the budget is swept at its own hour, so a spent bucket survives any
    /// amount of unrelated traffic inside that hour. Goes red if the budget's window shrinks to
    /// the admission axes' 60 s.
    #[test]
    fn a_spent_budget_survives_a_sweep_and_the_shared_limiter_would_not() {
        let t0 = Instant::now();
        let later = t0 + Duration::from_secs(120);

        let budget = CallTraceBudget::default();
        let credential = Uuid::new_v4();
        for _ in 0..CallTraceBudget::PER_HOUR {
            assert!(budget.admit_at(credential, t0).allowed);
        }
        // More than a sweep interval of other credentials, two minutes later.
        for _ in 0..SWEEP_INTERVAL + 8 {
            budget.admit_at(Uuid::new_v4(), later);
        }
        assert!(
            !budget
                .admit_at(credential, later + Duration::from_secs(1))
                .allowed,
            "the sweep ran at the budget's own hour and kept the spent bucket"
        );

        // The same traffic on the shared limiter, whose callers use a 60 s window, forgets it.
        let shared = SlidingWindowRateLimiter::new();
        let minute = Duration::from_secs(60);
        for _ in 0..CallTraceBudget::PER_HOUR {
            assert!(
                shared
                    .check_at(
                        "trace",
                        CallTraceBudget::PER_HOUR,
                        CallTraceBudget::WINDOW,
                        t0
                    )
                    .allowed
            );
        }
        for index in 0..SWEEP_INTERVAL + 8 {
            shared.check_at(&format!("other-{index}"), 1000, minute, later);
        }
        assert!(
            shared
                .check_at(
                    "trace",
                    CallTraceBudget::PER_HOUR,
                    CallTraceBudget::WINDOW,
                    later + Duration::from_secs(1)
                )
                .allowed,
            "on a shared map a 60 s sweep forgets an hour-long bucket — why the budget is a type"
        );
    }

    // -- #4596 the operator's reissue budget and the refusal's audit slot ---------------------

    fn reissue_state(limit: u32) -> RateLimitState {
        RateLimitState {
            config: RateLimitConfig {
                password_reset_issue_per_admin_limit: limit,
                ..RateLimitConfig::default()
            },
            limiter: SlidingWindowRateLimiter::new(),
            member_writes: SlidingWindowRateLimiter::new(),
            password_guesses: PasswordGuessLimiter::default(),
            group_dm: GroupDmCreateLimiter::default(),
        }
    }

    fn shared_reissue_state(limit: u32) -> Arc<RateLimitState> {
        Arc::new(reissue_state(limit))
    }

    /// The limit admits exactly that many requests per operator and window — the next one is
    /// the 429, with a truthful `Retry-After` — and one operator's spent budget refuses nobody
    /// else (the key is the member, ADR-0215 D6).
    #[test]
    fn an_operator_may_ask_for_exactly_their_limit_and_nobody_elses_budget_moves() {
        let state = reissue_state(2);
        let (operator, other) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();
        assert!(admit_password_reset_issue_at(&state, operator, start).is_ok());
        assert!(admit_password_reset_issue_at(&state, operator, start).is_ok());
        let refused = admit_password_reset_issue_at(&state, operator, start)
            .expect_err("the third request in the window is over budget");
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        assert!(
            refused
                .retry_after_seconds
                .is_some_and(|seconds| seconds > 0),
            "a 429 that says when to come back, never 0"
        );
        assert!(
            admit_password_reset_issue_at(&state, other, start).is_ok(),
            "another operator has a budget of their own"
        );
        assert!(
            admit_password_reset_issue_at(&state, operator, start + Duration::from_secs(61))
                .is_ok(),
            "the window slid, so the operator has room again"
        );
        assert_eq!(
            password_reset_issue_key(operator),
            format!("pwreset-issue:member:{operator}"),
            "the key is the member and nothing else — never a lineage"
        );
    }

    /// A budget of 0 in a hand-built config is not "off": it is the default.
    #[test]
    fn a_zero_reissue_budget_is_the_default_not_an_off_switch() {
        let state = reissue_state(0);
        let operator = Uuid::new_v4();
        let start = Instant::now();
        let admitted = (0..100)
            .take_while(|_| admit_password_reset_issue_at(&state, operator, start).is_ok())
            .count();
        assert_eq!(
            admitted,
            RateLimitConfig::default().password_reset_issue_per_admin_limit as usize,
            "a 0 must not let the requests through unbudgeted"
        );
    }

    /// One audit row per operator and window, handed back unless it was written — so a write
    /// that failed (or a dropped request) does not use the window's only row up, and one
    /// operator's slot does not close another's.
    #[test]
    fn the_refusal_audit_slot_is_one_per_operator_and_window_and_comes_back_unless_written() {
        let state = shared_reissue_state(5);
        let (operator, other) = (Uuid::new_v4(), Uuid::new_v4());
        let start = Instant::now();

        let first = RefusalAuditSlot::take_at(&state, operator, start).expect("the window's slot");
        assert!(
            RefusalAuditSlot::take_at(&state, operator, start).is_none(),
            "one row a window, however many wrong passwords"
        );
        assert!(
            RefusalAuditSlot::take_at(&state, other, start).is_some(),
            "another operator's slot is their own"
        );
        drop(first);
        let retry = RefusalAuditSlot::take_at(&state, operator, start)
            .expect("a slot whose row was never written is handed back");
        retry.written();
        assert!(
            RefusalAuditSlot::take_at(&state, operator, start).is_none(),
            "a slot whose row committed stays taken for the window"
        );
        assert!(
            RefusalAuditSlot::take_at(&state, operator, start + Duration::from_secs(61)).is_some(),
            "the next window has a row again"
        );
    }

    // -- #5390 group DM creation front-end limiter & audit slot ----------------

    /// ADR-0221 D2 ①: hourly (3600s) and daily (86400s) windows live in dedicated maps
    /// independent of `RATE_LIMIT_WINDOW_SECONDS`, isolate creators and workspaces,
    /// admit again once the oldest timestamp leaves the window, and fail closed on 0.
    #[test]
    fn group_dm_limiter_enforces_independent_hourly_and_daily_sliding_windows() {
        let limiter = GroupDmCreateLimiter::default();
        let ws_a = Uuid::from_u128(1);
        let ws_b = Uuid::from_u128(2);
        let alice = Uuid::from_u128(10);
        let bob = Uuid::from_u128(11);
        let caps = GroupDmCreationCaps {
            max_per_hour: 2,
            max_per_day: 3,
            max_pair_per_day: 5,
            max_pending_admission_rooms: 3,
        };
        let t0 = Instant::now();

        // 0/2 hourly, 0/3 daily -> admitted.
        assert_eq!(limiter.check_exhausted_at(ws_a, alice, caps, t0), None);

        // Two committed creations fill the 1-hour cap (2/2), while daily is 2/3.
        limiter.record_created_at(ws_a, alice, t0);
        limiter.record_created_at(ws_a, alice, t0 + Duration::from_secs(10));
        // Repeated read-only checks (like replays or pre-checks) never consume extra slots.
        let hit_hour = limiter
            .check_exhausted_at(ws_a, alice, caps, t0 + Duration::from_secs(20))
            .expect("3rd creation within 1 hour must be refused by hourly cap");
        assert_eq!(hit_hour.kind, GroupDmCapKind::CreatorHourly);
        assert_eq!(hit_hour.limit, 2);
        assert_eq!(hit_hour.window_seconds, 3600);
        assert_eq!(hit_hour.retry_after_seconds, 3580);

        // Another creator in the same workspace and the same creator in another workspace stay open.
        assert_eq!(
            limiter.check_exhausted_at(ws_a, bob, caps, t0 + Duration::from_secs(20)),
            None
        );
        assert_eq!(
            limiter.check_exhausted_at(ws_b, alice, caps, t0 + Duration::from_secs(20)),
            None
        );

        // After 1h + 1s, the 1st creation aged out of the hourly window (1/2) -> admitted!
        let t_hour_later = t0 + Duration::from_secs(3601);
        assert_eq!(
            limiter.check_exhausted_at(ws_a, alice, caps, t_hour_later),
            None,
            "hourly window must slide after 3600s"
        );
        // Recording a 3rd creation fills the 24-hour cap (3/3), even though hourly is only 2/2
        // once the 2nd creation ages out at t0 + 3611s.
        limiter.record_created_at(ws_a, alice, t_hour_later);
        let t_after_second_hour = t0 + Duration::from_secs(3611);
        let hit_day = limiter
            .check_exhausted_at(ws_a, alice, caps, t_after_second_hour)
            .expect("4th creation within 24 hours must be refused by daily cap");
        assert_eq!(hit_day.kind, GroupDmCapKind::CreatorDaily);
        assert_eq!(hit_day.limit, 3);
        assert_eq!(hit_day.window_seconds, 86_400);
        assert_eq!(hit_day.retry_after_seconds, 86_400 - 3611);

        // After 24h + 1s, the oldest creation aged out of the daily window -> admitted again.
        let t_day_later = t0 + Duration::from_secs(86_401);
        assert_eq!(
            limiter.check_exhausted_at(ws_a, alice, caps, t_day_later),
            None,
            "daily window must slide after 86400s"
        );

        // Fail-closed: zero caps fall back to ADR-0221 defaults (20/hour) instead of disabling.
        let zero_caps = GroupDmCreationCaps {
            max_per_hour: 0,
            max_per_day: 0,
            max_pair_per_day: 0,
            max_pending_admission_rooms: 0,
        };
        let charlie = Uuid::from_u128(12);
        for _ in 0..20 {
            assert_eq!(
                limiter.check_exhausted_at(ws_a, charlie, zero_caps, t0),
                None
            );
            limiter.record_created_at(ws_a, charlie, t0);
        }
        let hit_default = limiter
            .check_exhausted_at(ws_a, charlie, zero_caps, t0)
            .expect("zero cap must enforce default 20/hour");
        assert_eq!(hit_default.kind, GroupDmCapKind::CreatorHourly);
        assert_eq!(hit_default.limit, 20);
    }

    #[tokio::test]
    async fn group_dm_audit_slot_deduplicates_per_surface_and_retries_after_failure() {
        let slots = SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(60);
        let t0 = Instant::now();
        let calls = AtomicUsize::new(0);

        // Failed write releases the slot so the next denial retries.
        let failed =
            audit_group_dm_denial_once(&slots, "audit:gdm:hourly:m1", window, t0, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(db_failure())
            })
            .await;
        assert!(!failed);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Retry succeeds and closes the slot for the window.
        let written =
            audit_group_dm_denial_once(&slots, "audit:gdm:hourly:m1", window, t0, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
            .await;
        assert!(written);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Same surface within window is deduplicated (0 extra writes).
        let deduped = audit_group_dm_denial_once(
            &slots,
            "audit:gdm:hourly:m1",
            window,
            t0 + Duration::from_secs(10),
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(!deduped);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // A different cap surface writes its own audit row immediately.
        let other_surface = audit_group_dm_denial_once(
            &slots,
            "audit:gdm:pair:m1",
            window,
            t0 + Duration::from_secs(10),
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(other_surface);
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // After the window passes, the first surface can write again.
        let next_window = audit_group_dm_denial_once(
            &slots,
            "audit:gdm:hourly:m1",
            window,
            t0 + Duration::from_secs(61),
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(next_window);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn group_dm_member_write_spend_isolates_create_rename_and_members() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(50))
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let state = AppState::new(
            pool,
            "group-dm-budget-test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_rate_limit(RateLimitConfig {
            window_seconds: 60,
            group_dm_create_per_member_limit: 2,
            group_dm_rename_per_member_limit: 1,
            ..RateLimitConfig::default()
        });
        let principal_of = |member_id: Uuid| Principal {
            member_id,
            workspace_id: Uuid::from_u128(1),
            token_id: Some(Uuid::new_v4()),
            scopes: Vec::new(),
            kind: PrincipalKind::Human,
        };
        let alice = principal_of(Uuid::new_v4());
        let bob = principal_of(Uuid::new_v4());

        assert!(
            spend_member_write(&state, MemberWrite::GroupDmCreate, &alice)
                .await
                .is_ok()
        );
        assert!(
            spend_member_write(&state, MemberWrite::GroupDmCreate, &alice)
                .await
                .is_ok()
        );
        let retry_create = spend_member_write(&state, MemberWrite::GroupDmCreate, &alice)
            .await
            .expect_err("3rd create must be refused");
        assert!((1..=60).contains(&retry_create));

        // Separate surface & separate member stay open.
        assert!(spend_member_write(&state, MemberWrite::GroupDmCreate, &bob)
            .await
            .is_ok());
        assert!(
            spend_member_write(&state, MemberWrite::GroupDmRename, &alice)
                .await
                .is_ok()
        );
        let retry_rename = spend_member_write(&state, MemberWrite::GroupDmRename, &alice)
            .await
            .expect_err("2nd rename must be refused");
        assert!((1..=60).contains(&retry_rename));
        assert!(spend_member_write(&state, MemberWrite::GroupDmRename, &bob)
            .await
            .is_ok());
    }
}
