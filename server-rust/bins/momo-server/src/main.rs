//! `momo-server` entry point: environment → config → pool → serve.
//!
//! Nothing but wiring lives here. The process exits non-zero on a
//! misconfiguration (missing DB target or JWT secret) rather than booting with a
//! baked-in development credential.

use std::net::SocketAddr;

use momo_server::config::Config;
use momo_server::scheduler::{ensure_write_pool_rls_bound, SchedulerError};
use momo_server::{build_app, AppState};

// The scheduler can retry a failed lookup with its routes disabled. The request
// pool must be verified before any background work starts or HTTP can bind.
async fn check_request_pool(pool: &momo_db::PgPool) -> Result<(), &'static str> {
    ensure_write_pool_rls_bound(pool).await.map_err(|error| match error {
        SchedulerError::PoolBypassesRls => {
            "API database role is a superuser or has BYPASSRLS. Use momo_app (NOSUPERUSER NOBYPASSRLS)."
        }
        SchedulerError::Db(_) => {
            "Cannot verify the API database role. Check database access and use momo_app (NOSUPERUSER NOBYPASSRLS)."
        }
    })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // `RUST_LOG` first, then the prod compose's `LOG_LEVEL`, then `info`
    // (`config::log_filter`). An unparsable directive degrades to `info` rather
    // than killing the process over a logging knob.
    let filter = momo_server::config::log_filter();
    let env_filter = tracing_subscriber::EnvFilter::try_new(&filter)
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    // ADR-0234 D3 (#6857): `LOG_FORMAT=json` writes one JSON object per line; unset keeps the
    // text format. An unreadable value keeps the text format too, and says so once below.
    let log_format = momo_server::log_format::log_format_from_env();
    match log_format.format {
        momo_server::log_format::LogFormat::Json => momo_server::log_format::json_fmt()
            .with_env_filter(env_filter)
            .init(),
        momo_server::log_format::LogFormat::Text => {
            tracing_subscriber::fmt().with_env_filter(env_filter).init()
        }
    }
    if log_format.unreadable {
        tracing::warn!("LOG_FORMAT is neither text nor json; logging in the text format");
    }

    let config = Config::from_env()?;
    // ADR-0200 증보 3 E5: read once, clamped 1..=168 hours, fixed for the process.
    momo_agent::configure_welcome_hosted_signal_hours(
        std::env::var("MOMO_WELCOME_HOSTED_SIGNAL_HOURS")
            .ok()
            .as_deref(),
    );
    // Log the shape of the deployment, never a credential.
    tracing::info!(
        environment = %config.environment,
        host = %config.host,
        port = config.port,
        db_host = %config.db.host,
        db_port = config.db.port,
        db_name = %config.db.database,
        // Whether momo Cloud is on, and which adapter new hosts use. Never an
        // endpoint or a key — those stay in the process (invariant #7).
        t3_enabled = config.t3.enabled,
        t3_provider = %config.t3.default_provider_id,
        // Which agent runtime path is live, and whether the deprecated shared
        // secret is still accepted. The secret itself is never logged.
        agent_gateway_mode = config.agent_gateway.mode.as_str(),
        agent_gateway_legacy_secret = config.agent_gateway.legacy_secret_enabled(),
        // B4: whether the realtime rail can be served at all. Booleans only —
        // neither Centrifugo secret is ever logged.
        realtime_token_issuable = config.realtime.cent_token_hmac.is_some(),
        realtime_subscribe_proxy = config.realtime.cent_proxy_secret.is_some(),
        // ADR-0205 D1: whether the GitHub surface can seal. A boolean — never the key.
        github_app_configurable = config.github.master_key.is_some(),
        // ADR-0234 D1 (#6713): whether GET /v1/status is mounted and whether the operator status
        // token is configured. Booleans only — never the token.
        status_enabled = config.status.enabled,
        // ADR-0196 증보 2026-12-02 · ADR-0229 D3 (#7377): operator memory switches (booleans only).
        memory_read_tools_enabled = config.memory_operator_switches.read_tools_enabled,
        memory_off_server_delivery_enabled =
            config.memory_operator_switches.off_server_delivery_enabled,
        agent_memory_default_enabled = config.memory_operator_switches.agent_default_enabled,
        // ADR-0234 D3 (#6857): whether GET /metrics is mounted. A boolean — never the token.
        metrics_enabled = config.status.metrics_mounted(),
        status_token_configured = config.status.token.is_some(),
        instance_operators = config.settings.platform_admin_emails.len(),
        // B4.3: what guards the one unauthenticated write (`POST /v1/join`).
        rate_limit_per_ip = config.rate_limit.per_ip_limit,
        rate_limit_window_seconds = config.rate_limit.window_seconds,
        // #4234: the per-member write budget, per window. Numbers only.
        rate_limit_message_send_per_member = config.rate_limit.message_send_per_member_limit,
        rate_limit_message_send_per_agent = config.rate_limit.message_send_per_agent_limit,
        rate_limit_scheduled_write_per_member = config.rate_limit.scheduled_write_per_member_limit,
        rate_limit_upload_start_per_member = config.rate_limit.upload_start_per_member_limit,
        rate_limit_unfurl_proxy_per_member = config.rate_limit.unfurl_proxy_per_member_limit,
        rate_limit_photo_draft_per_member = config.rate_limit.photo_draft_per_member_limit,
        rate_limit_unfurl_preview_per_member = config.rate_limit.unfurl_preview_per_member_limit,
        rate_limit_thread_read_all_per_member = config.rate_limit.thread_read_all_per_member_limit,
        rate_limit_channel_join_per_member = config.rate_limit.channel_join_per_member_limit,
        rate_limit_channel_edit_per_member = config.rate_limit.channel_edit_per_member_limit,
        rate_limit_attachment_list_per_member = config.rate_limit.attachment_list_per_member_limit,
        rate_limit_work_item_create_per_member = config.rate_limit.work_item_create_per_member_limit,
        rate_limit_message_ref_resolve_per_member = config.rate_limit.message_ref_resolve_per_member_limit,
        rate_limit_huddle_start_per_member = config.rate_limit.huddle_start_per_member_limit,
        rate_limit_group_dm_create_per_member = config.rate_limit.group_dm_create_per_member_limit,
        rate_limit_group_dm_rename_per_member = config.rate_limit.group_dm_rename_per_member_limit,
        rate_limit_message_search_per_member = config.rate_limit.message_search_per_member_limit,
        rate_limit_conversation_latest_per_member = config.rate_limit.conversation_latest_per_member_limit,
        rate_limit_photo_model_per_member = config.rate_limit.photo_model_per_member_limit,
        rate_limit_group_dm_create_per_hour = config.rate_limit.group_dm_create_per_hour_limit,
        rate_limit_group_dm_create_per_day = config.rate_limit.group_dm_create_per_day_limit,
        rate_limit_group_dm_create_pair_per_day =
            config.rate_limit.group_dm_create_pair_per_day_limit,
        rate_limit_group_dm_max_pending_admission_rooms =
            config.rate_limit.group_dm_max_pending_admission_rooms,
        agent_port_rate_limit_per_token = config.agent_port.per_token_limit,
        agent_port_rate_limit_per_agent = config.agent_port.per_agent_limit,
        agent_port_rate_limit_per_ip = config.agent_port.per_ip_limit,
        agent_port_external_origin_configured = config.agent_port.external_origin.is_some(),
        // MOMO-605: how wide the cross-origin surface is. A count, not the list —
        // the origins themselves go in the warn below only when one was refused.
        cors_allowed_origins = config.cors.allowed_origins.len(),
        // ADR-0110 / ADR-0167: Fixed prints the URL; SameOrigin prints the mode
        // name. Never a secret.
        realtime_ws_url = %config.realtime_ws_url,
        // ADR-0151: which archive backs attachments. The backend name and
        // whether a shared drive was named — never the key path's contents and
        // never a token.
        drive_backend = %config.drive.backend,
        drive_local_base = %config.drive.local_base(
            config.port,
            &format!("http://127.0.0.1:{}", config.port)
        ),
        drive_configured = config.drive.shared_drive_id.is_some()
            || config.drive.backend == momo_drive::LOCAL_BACKEND,
        livekit_configured = config.livekit.is_some(),
        // ADR-0208 D15: whether schedules are accepted and sent. Booleans and numbers only.
        scheduler_enabled = config.scheduler.enabled,
        scheduler_tick_ms = config.scheduler.tick_ms,
        scheduler_grace_seconds = config.scheduler.grace_seconds,
        // #4443 (ADR-0151 증보 2 D4): whether the attachment reclaim runs in THIS process (only on the
        // local volume; with a Google Drive the notifier owns it) and whether it deletes. It ships off
        // (`MOMO_ATTACHMENT_RECLAIM` exactly `1` turns it on). Booleans and numbers only.
        attachment_reclaim_runs_here =
            momo_server::attachment_reclaim::runs_in_this_process(&config.drive.backend),
        attachment_reclaim_delete_enabled = config.attachment_reclaim.delete_enabled
            && momo_server::attachment_reclaim::runs_in_this_process(&config.drive.backend),
        attachment_reclaim_interval_ms = config.attachment_reclaim.interval_ms,
        attachment_reclaim_batch = config.attachment_reclaim.batch,
        "momo-server starting"
    );
    // MOMO-605: a refused entry is silent otherwise, and silence here reads as
    // "the allowlist worked" while the desktop client still cannot log in.
    if !config.cors.rejected_entries.is_empty() {
        tracing::warn!(
            rejected = ?config.cors.rejected_entries,
            "MOMO_CORS_ALLOWED_ORIGINS had entries that are not exact origins \
             (wildcards, `null`, a trailing slash or a path are all refused); they \
             were DROPPED. A typo can only narrow this allowlist, never widen it — \
             so the surface is now narrower than the operator intended."
        );
    }
    // #6175 (ADR-0227 D9): a raised password-guess budget loosens the one limit on guessing at an
    // account, so it is said once at start — a value meant for a test stack is visible if it
    // reaches a real one. Numbers only; the ceiling is `PASSWORD_GUESS_PER_ACCOUNT_CEILING`.
    let guesses = config.rate_limit.password_guess_per_account_limit;
    let default_guesses =
        momo_server::config::RateLimitConfig::default().password_guess_per_account_limit;
    if guesses > default_guesses {
        tracing::warn!(
            password_guess_per_account = guesses,
            default = default_guesses,
            ceiling = momo_server::config::PASSWORD_GUESS_PER_ACCOUNT_CEILING,
            "RATE_LIMIT_PASSWORD_GUESS_PER_ACCOUNT is above its default: each account (and each \
             login by a name no workspace has) may be guessed at this many times a minute. \
             Raise it on a test stack only."
        );
    }
    // #3397 (결재 2026-10-03): the owner kept Claude subscription use conservative
    // until Anthropic replies, so this switch is off unless an operator turns it on
    // knowingly. Said once at startup so nobody enables it by habit.
    if config.agent_port.claude_subscription_agents_enabled {
        tracing::warn!(
            "MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED=true: this instance lets oort drive \
             Claude subscription agents on behalf of their owners (ACP / `claude -p`). That \
             use is 「회색·문의 중」 under Anthropic's consumer terms until Anthropic \
             confirms it (ADR-0193 증보 2026-10-03, #3397). A person typing in the \
             terminal or Remote Control is unaffected either way. Enable only knowingly."
        );
    }
    // ADR-0186 증보 v5 U-d: read the unasked-card limits once, here, so an out-of-range or
    // unparsable `MOMO_AGENT_INITIATIVE_*` value is said at startup (the clamp applies either way).
    let _ = momo_server::config::initiative_limits();
    if config.rate_limit.per_ip_limit == 0 {
        tracing::warn!(
            "RATE_LIMIT_PER_IP=0 disables the per-IP limiter on POST /v1/join; \
             that route accepts an invite code in the body"
        );
    }
    if config.rate_limit.claim_per_ip_limit == 0 {
        tracing::warn!(
            "RATE_LIMIT_CLAIM_PER_IP=0 disables the per-IP limiter on POST /v1/claim; \
             that route accepts a claim token in the body"
        );
    }
    if config.rate_limit.drive_upload_per_ip_limit == 0 {
        tracing::warn!(
            "RATE_LIMIT_DRIVE_UPLOAD_PER_IP=0 disables the per-IP limiter on the public \
             upload PUT (/__momo_stub/drive/uploads/…); that route answers anyone"
        );
    }
    if config.rate_limit.self_media_per_workspace_limit == 0 {
        tracing::warn!(
            "RATE_LIMIT_SELF_MEDIA_PER_WORKSPACE=0 disables the budget on the public photo \
             address (GET /v1/self-media/…); that route answers anyone who knows the path shape"
        );
    }
    // #4234: each member-write axis that is off is said once, by its own name — an operator who
    // turned one off for a load test should not find out from an incident.
    for (name, limit, what) in [
        (
            "RATE_LIMIT_MESSAGE_SEND_PER_MEMBER",
            config.rate_limit.message_send_per_member_limit,
            "message sends by human members",
        ),
        (
            "RATE_LIMIT_MESSAGE_SEND_PER_AGENT",
            config.rate_limit.message_send_per_agent_limit,
            "message sends by agent credentials",
        ),
        (
            "RATE_LIMIT_SCHEDULED_WRITE_PER_MEMBER",
            config.rate_limit.scheduled_write_per_member_limit,
            "scheduled-message creates and edits",
        ),
        (
            "RATE_LIMIT_UPLOAD_START_PER_MEMBER",
            config.rate_limit.upload_start_per_member_limit,
            "attachment upload starts (each one is a Google Drive API call)",
        ),
        (
            "RATE_LIMIT_UNFURL_PROXY_PER_MEMBER",
            config.rate_limit.unfurl_proxy_per_member_limit,
            "link-card pictures and icons fetched from remote sites",
        ),
        (
            "RATE_LIMIT_PHOTO_DRAFT_PER_MEMBER",
            config.rate_limit.photo_draft_per_member_limit,
            "picture-from-photo starts (each one can be a call to the team's image model)",
        ),
        (
            "RATE_LIMIT_UNFURL_PREVIEW_PER_MEMBER",
            config.rate_limit.unfurl_preview_per_member_limit,
            "link previews of a draft, fetched from remote sites",
        ),
        (
            "RATE_LIMIT_THREAD_READ_ALL_PER_MEMBER",
            config.rate_limit.thread_read_all_per_member_limit,
            "marking every followed thread read at once (up to 100 positions per request)",
        ),
        (
            "RATE_LIMIT_CHANNEL_JOIN_PER_MEMBER",
            config.rate_limit.channel_join_per_member_limit,
            "joining a public channel from the browse list",
        ),
        (
            "RATE_LIMIT_CHANNEL_EDIT_PER_MEMBER",
            config.rate_limit.channel_edit_per_member_limit,
            "renaming a channel or switching its listing or default flag",
        ),
        (
            "RATE_LIMIT_ATTACHMENT_LIST_PER_MEMBER",
            config.rate_limit.attachment_list_per_member_limit,
            "reading a conversation's list of pictures and videos",
        ),
        (
            "RATE_LIMIT_WORK_ITEM_CREATE_PER_MEMBER",
            config.rate_limit.work_item_create_per_member_limit,
            "creating a numbered work item",
        ),
        (
            "RATE_LIMIT_MESSAGE_REF_RESOLVE_PER_MEMBER",
            config.rate_limit.message_ref_resolve_per_member_limit,
            "resolving structured message references in batch",
        ),
        (
            "RATE_LIMIT_HUDDLE_START_PER_MEMBER",
            config.rate_limit.huddle_start_per_member_limit,
            "starting a channel huddle",
        ),
        (
            "RATE_LIMIT_GROUP_DM_CREATE_PER_MEMBER",
            config.rate_limit.group_dm_create_per_member_limit,
            "creating a group DM",
        ),
        (
            "RATE_LIMIT_GROUP_DM_RENAME_PER_MEMBER",
            config.rate_limit.group_dm_rename_per_member_limit,
            "renaming a group DM",
        ),
        (
            "RATE_LIMIT_MESSAGE_SEARCH_PER_MEMBER",
            config.rate_limit.message_search_per_member_limit,
            "searching workspace or channel messages",
        ),
        (
            "RATE_LIMIT_CONVERSATION_LATEST_PER_MEMBER",
            config.rate_limit.conversation_latest_per_member_limit,
            "reading the newest line of each conversation",
        ),
        (
            "RATE_LIMIT_PHOTO_MODEL_PER_MEMBER",
            config.rate_limit.photo_model_per_member_limit,
            "asking which image model a photo would go to (each one asks the agent-worker)",
        ),
    ] {
        if limit == 0 {
            tracing::warn!("{name}=0 removes the per-member budget on {what}");
        }
    }
    if config.realtime.cent_token_hmac.is_none() || config.realtime.cent_proxy_secret.is_none() {
        tracing::warn!(
            "CENT_TOKEN_HMAC / CENT_PROXY_SECRET not both set; the realtime rail is \
             fail-closed (no connection tokens, every subscribe callback 401). \
             REST still serves."
        );
    }
    // LIVE-5a: silence here would read as "the TTL you asked for is what you
    // got". It is not, and the direction matters — a credential configured to
    // outlive a day is the static shared password this goal exists to retire,
    // wearing the word "ephemeral".
    if let Some(requested) = config.turn_ttl_clamped_from {
        tracing::warn!(
            requested_seconds = requested,
            applied_seconds = momo_t3::MAX_TURN_CREDENTIAL_TTL_SECONDS,
            "MOMO_TURN_CREDENTIAL_TTL_SECONDS exceeds the ceiling and was CLAMPED. \
             A relay credential that lives longer than a day is not scoped by \
             anything an operator can reason about; if you need one, rotate \
             MOMO_TURN_STATIC_AUTH_SECRET on a schedule instead — that bounds every \
             credential at once."
        );
    }
    // ADR-0186 D4 / 부록 C: the one-time invite link a workspace-action approval
    // answers with is built from this value when it is set, and from the
    // request's own `Host` + `X-Forwarded-Proto` when it is not. A value that is
    // NOT an absolute https origin is silently not configuration — it fails
    // `ready_public_base_url()` and the request origin is used instead — and an
    // operator who typed one deserves to be told rather than to discover it in a
    // link somebody could not open.
    if config.t3.public_base_url.is_some() && config.t3.ready_public_base_url().is_none() {
        tracing::warn!(
            "MOMO_PUBLIC_BASE_URL is set but is not an absolute https origin, so it \
             is IGNORED. Invite links minted by an approval decision (ADR-0186) then \
             fall back to this request's Host header, which behind a reverse proxy \
             may not be the address people can open. Set it to https://<your host> \
             (no trailing path), or unset it if same-origin is what you want."
        );
    }
    if config.agent_gateway.legacy_secret_enabled() {
        tracing::warn!(
            "MOMO_ALLOW_LEGACY_GATEWAY_SECRET is on; rotate gateway callers to \
             per-agent bearers — the shared secret names no member, so its actions \
             are unattributable"
        );
    }

    // ADR-0151: build the archive before the pool, because `build_archive`
    // reads the service-account key off disk and a misconfiguration should be in
    // the log before anything else is opened. It never fails — an unreadable key
    // degrades to the unavailable archive and the three attachment routes answer
    // 503 (see `momo_drive::build_archive`).
    let drive = momo_drive::build_archive(&config.drive.backend_config(config.port)).await;
    if config.drive.backend == momo_drive::STUB_BACKEND {
        tracing::warn!(
            "MOMO_DRIVE_ARCHIVE_BACKEND=stub — attachments are held in memory and are \
             LOST on restart. Refused outright in a deployed environment; this instance \
             is not one."
        );
    }
    if config.drive.backend == momo_drive::LOCAL_BACKEND {
        tracing::info!(
            "MOMO_DRIVE_ARCHIVE_BACKEND=local — attachments are stored under \
             MOMO_DRIVE_LOCAL_DIR and survive a restart"
        );
    }

    // ADR-0156 D4-④: the managed provisioner, built once from the process
    // environment. Absent whenever T3 is off, the default provider is the
    // degenerate one, or the operator supplied no endpoint for it — and in all
    // three cases the acquisition route answers 503 rather than writing a
    // billable row against a substrate nobody can reach (ADR-0142 D4).
    //
    // Deliberately gated on `t3.enabled` as well as on configuration: a disabled
    // instance must not even hold the object that can create paid instances.
    let t3_provisioner = config
        .t3
        .enabled
        .then(|| momo_t3::provisioner_from_process_env(&config.t3.default_provider_id))
        .flatten()
        .map(std::sync::Arc::new);
    tracing::info!(
        t3_provisioner_ready = t3_provisioner.is_some(),
        "oort Cloud managed provisioner resolved"
    );

    let pool = momo_db::connect(&config.db).await?;
    check_request_pool(&pool).await?;
    let ai_consent = momo_server::config::AiConsentSettings::from_env(&pool).await?;
    let state =
        AppState::new(
            pool,
            config.jwt_secret.clone(),
            config.realtime_ws_url.clone(),
        )
        // B2.2: T3 stays off unless the operator configured it (MOMO_T3_ENABLED=1).
        .with_t3(config.t3.clone())
        // B2.6: the gateway callback surface stays 403 unless the operator selected
        // AGENT_GATEWAY_MODE=gateway.
        .with_agent_gateway(config.agent_gateway.clone())
        // B4: connection-token issuance and the subscribe proxy stay shut unless the
        // operator supplied CENT_TOKEN_HMAC / CENT_PROXY_SECRET.
        .with_realtime(config.realtime.clone())
        .with_settings(config.settings.clone())
        // ADR-0205 D1: the GitHub surface stays 503 unless the operator supplied
        // GITHUB_APP_MASTER_KEY (an independent root; reuse of another master key refused the boot).
        .with_github(config.github.clone())
        // #2960: 「연결 확인」 dials the provider under the operator's egress policy
        // (the worker's inputs). The default state already holds a guarded probe
        // limited to public addresses; this adds the operator's own opt-ins.
        .with_provider_probe(std::sync::Arc::new(
            momo_provider_probe::GuardedProviderProbe::new(
                momo_server::config::provider_probe_policy_from_env(&config.settings),
                momo_server::routes::provider_link::PROBE_TIMEOUT,
            ),
        ))
        // ADR-0218 §8 (#4941): the team image model is dialled under the same egress policy as a
        // real turn; the hosts and models come from the environment (model ids only).
        .with_image_model(
            std::sync::Arc::new(momo_image_model::GuardedImageModel::new(
                momo_server::config::provider_probe_policy_from_env(&config.settings),
                momo_image_model::DEFAULT_DEADLINE,
            )),
            momo_image_model::ImageModelConfig::from_env(),
        )
        // ADR-0203: the co-hosted agent probe dials only the host the operator wrote
        // in HERMES_BASE_URL, under the same egress policy as a real turn.
        .with_cohosted(
            config.cohosted,
            std::sync::Arc::new(momo_provider_probe::GuardedProviderProbe::new(
                momo_server::config::provider_probe_policy_from_env(&config.settings),
                momo_server::routes::provider_link::PROBE_TIMEOUT,
            )),
        )
        // #4079: the Hermes login relay hop. Same egress policy as a real turn, plus the relay's own host as an
        // exact-match opt-in. Off (409 login_relay_off) unless both HERMES_LOGIN_RELAY_URL and _KEY are set.
        .with_login_relay(
            config.login_relay.clone(),
            std::sync::Arc::new(momo_provider_probe::GuardedLoginRelay::new(
                config.login_relay.egress_policy(
                    momo_server::config::provider_probe_policy_from_env(&config.settings),
                ),
                momo_provider_probe::RELAY_TIMEOUT,
            )),
        )
        // B4.3: the per-IP limiter in front of `POST /v1/join`. On by default —
        // `RATE_LIMIT_PER_IP=0` is the only way to turn it off, and the boot warns
        // when someone does.
        .with_rate_limit(config.rate_limit)
        // ADR-0162: the Agent Port has its own token/agent/IP bounds and an optional
        // trusted Origin comparison. It never borrows the public join knobs.
        .with_agent_port(config.agent_port)
        // ADR-0151 증보 10 P8 (#6013): the Agent Port picture road — on unless the operator turns
        // MOMO_AGENT_PORT_PICTURES off, and only while MOMO_PUBLIC_BASE_URL is an https address.
        .with_agent_uploads(momo_server::config::agent_uploads_from_env())
        // ADR-0216 D9 (#4660): the developer-token door's budgets. Always on; a 0 or a
        // value that does not parse keeps the default rather than switching one off.
        .with_dev_access(config.dev_access)
        // ADR-0197 M1 (#3500): the personal cloud box API stays closed unless the
        // operator sets MOMO_CLOUD_BOX_ENABLED=true.
        .with_cloud_box(config.cloud_box.clone())
        // B5.2: mention→run routing is always on (routing an `@mention` to its agent
        // is the product); the only knob is how much history rides the job.
        .with_mentions(config.mentions.clone())
        // ADR-0208 D15: scheduled messages are on unless an operator turns them off; off is
        // visible (503 `scheduler_disabled`), never a silent accept.
        .with_scheduler(config.scheduler)
        // ADR-0204 증보 7 A7-4 (#6072): the lock-screen reply is on unless an operator sets
        // MOMO_PUSH_REPLY_ENABLED to anything but `true`; off, the phone keeps the reply and
        // the app sends it through the ordinary send when it opens.
        .with_push_reply_enabled(momo_server::config::push_reply_enabled_from_env())
        // ADR-0227 D9 (#6175): signing in by workspace name is on unless an operator sets
        // MOMO_LOGIN_BY_WORKSPACE_NAME to anything but `true`; off, a name is a 400 again.
        .with_login_by_workspace_name(momo_server::config::login_by_workspace_name_from_env())
        // ADR-0151 증보 11 VD11 (#6185): a conversation's picture and video list is mounted unless an
        // operator sets MOMO_ATTACHMENT_LIST to anything but `true`; off, the path is a plain 404.
        .with_attachment_list_enabled(momo_server::config::attachment_list_enabled_from_env())
        // ADR-0226 D10 (#6366): structured message reference stubs and resolution are on unless an
        // operator sets MOMO_MESSAGE_REFS_ENABLED to anything but `true`; recording continues either way.
        .with_message_refs_enabled(momo_server::config::message_refs_enabled_from_env())
        // ADR-0226 증보 E2 (#7206): agents may pick references unless an operator sets
        // MOMO_MESSAGE_REF_PICKS_ENABLED to anything but `true`; off, `refs` is refused as before.
        .with_message_ref_picks_enabled(momo_server::config::message_ref_picks_enabled_from_env())
        // ADR-0229 D3 (#6499): work-item departure handoff notifications ship off and open only
        // when MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true.
        .with_work_item_handoff_notifications_enabled(
            momo_server::config::work_item_handoff_notifications_enabled_from_env(),
        )
        // #6772: a new workspace seats the default identity (코메토) unless an operator sets
        // MOMO_DEFAULT_IDENTITY_SEAT to anything but `true`.
        .with_default_identity_seat_enabled(
            momo_server::config::default_identity_seat_enabled_from_env(),
        )
        // ADR-0229 D3 · R19 (#6457 · #6550): channel archive/unarchive is off by default;
        // exact `true` (after trimming whitespace) opens both routes. Already-archived state
        // and auto-archive on leave are unchanged.
        .with_channel_archive_enabled(momo_server::config::channel_archive_enabled_from_env())
        .with_team_agent_archive_enabled(momo_server::config::team_agent_archive_enabled_from_env())
        .with_agent_promotion_enabled(momo_server::config::agent_promotion_enabled_from_env())
        .with_shared_runner_profiles_enabled(
            momo_server::config::shared_runner_profiles_enabled_from_env(),
        )
        // ADR-0236 WV-2a (#8123): projects ship off until their screens do; exact `true` opens them.
        .with_projects_enabled(momo_server::config::projects_enabled_from_env())
        .with_project_panes_enabled(momo_server::config::project_panes_enabled_from_env())
        // ADR-0238 D4 (#8174): how often the app was used and went down ships off; only an exact
        // `MOMO_APP_RUNS=true` mounts the send and the operator's read.
        .with_app_runs_enabled(momo_server::config::app_runs_enabled_from_env())
        // ADR-0243 D15 (#4253): the page an invite link opens ships off; `MOMO_JOIN_PAGE_ENABLED=true` mounts it.
        .with_join_page_enabled(momo_server::config::join_page_enabled_from_env())
        .with_operator_contact_url(config.operator_contact_url.clone())
        // ADR-0221 (#6454): group DM creation and rename stay off by default until server-1b rate
        // limits land; only an exact `MOMO_GROUP_DM_ENABLED=true` mounts the two routes.
        .with_group_dm_enabled(momo_server::config::group_dm_enabled_from_env())
        // ADR-0196 증보 2026-12-02 기1 (#6504): human memory topic reads stay off by default; only
        // an exact `MEMORY_TOPIC_READ_ENABLED=true` mounts the four topic routes.
        .with_memory_topic_read_enabled(momo_server::config::memory_topic_read_enabled_from_env())
        .with_message_created_events_enabled(momo_outbox::message_created_enabled_from_env())
        .with_lifecycle_events_enabled(momo_outbox::lifecycle_events_enabled_from_env())
        // ADR-0196 증보 2026-12-02 · ADR-0229 D3 (#7377): memory read-tools and off-server
        // delivery operator switches (both default off, read via the single shared reader).
        .with_memory_operator_switches(config.memory_operator_switches)
        .with_messenger_map(config.messenger_map.clone())
        // ADR-0234 D1 (#6713): installation status endpoint (`GET /v1/status`, default off).
        .with_status(config.status.clone())
        // ADR-0146 개정 (#3022): member-scoped host registration signatures are
        // verified when sent and required only when the operator turned on
        // MOMO_HOST_REGISTER_SIGNATURE_REQUIRED (off until the R1 re-review PASS).
        .with_device_keys(config.device_keys.clone())
        // ADR-0228 D4 금1 (#6456): model vault new-envelope write switch (default OFF).
        .with_model_vault(config.model_vault.clone())
        // MOMO-605: no cross-origin surface at all unless the operator named an
        // origin in MOMO_CORS_ALLOWED_ORIGINS.
        .with_cors(config.cors.clone())
        // ADR-0201 증보 v3 B9 (#4944): the operator's team-AI ceilings, so the settings screen can
        // say "서버 운영자가 하루 N까지로 제한했어요". The agent-worker enforces; this only explains.
        .with_team_ai_caps(momo_server::config::team_ai_caps_from_env())
        // ADR-0201 증보 v4 P8 (#5374): the delegation door's G4 declarations, so the same screen can say
        // 「지금은 쓸 수 없어요」 with the door's own word. The agent-worker enforces; this only explains.
        .with_team_ai_hermes(momo_server::config::team_ai_hermes_from_env())
        // ADR-0218 §20 Z2-7 (#6071): the old size table unless the operator set EXPRESSION_RENDITION_TABLE=768.
        .with_expression_rendition_table(momo_server::config::expression_rendition_table_from_env())
        // ADR-0218 §23 (#8090): off unless the operator wrote `true`; the block list holds either way.
        .with_sticker_sets(momo_server::sticker_sets::StickerSets::new(
            momo_server::config::sticker_sets_enabled_from_env(),
            momo_expressions::stickers::Stickers::built_in()
                .with_blocks(&momo_db::stickers::StickerBlocks::from_env()),
            momo_server::sticker_sets::StickerLimits::default(),
        ))
        // ADR-0149 (SRV-T2): 휘발 신호 stays 503 unless the operator handed this
        // process the Centrifugo publish credential (CENT_API_URL + CENT_API_KEY).
        // No deployment did before this batch, so an un-updated env block keeps the
        // surface closed rather than half-open.
        .with_ephemeral(config.ephemeral.clone())
        // #1222 / ADR-0004 증보 4: the webhook families. Unlike the builders above
        // this one cannot be unset — both master keys are required and `Config`
        // already refused the boot if either was missing. The reason is the same
        // one that used to justify the fallback: a webhook secret is *derived*, so
        // the key must be a value the operator chose and keeps, never one this
        // process picked up from somewhere else that rotates on its own schedule.
        .with_webhook(config.webhook.clone())
        // ADR-0151: the attachment surface answers 503 unless the operator named a
        // service-account key and a shared drive. The routes are mounted either way,
        // so "no archive here" is distinguishable from "no such route".
        // ADR-0169 증보 1: local capability URLs follow the 0167 Host/XFP pair
        // when the operator named `same-origin`; google/stub stay Fixed-empty.
        .with_drive(drive)
        .with_drive_local_base(
            config
                .drive
                .local_base(config.port, &format!("http://127.0.0.1:{}", config.port)),
        );
    let state = match config.livekit.clone() {
        Some(livekit) => state.with_livekit(livekit),
        None => state,
    };
    // ADR-0229 D3 (#6646): the channel access layer ships off; exact `true` opens new
    // direct-add read-tier grants while preserving already-stored tiers and revocations.
    let state = state.with_channel_access_layer_enabled(
        momo_server::config::channel_access_layer_enabled_from_env(),
    );
    let state = state
        .with_shared_runner_allowed_models(
            momo_server::config::shared_runner_allowed_models_from_env(),
        )
        .with_agent_model(momo_server::config::agent_model_from_env())
        .with_key_relay(momo_server::config::key_relay_from_env())
        .with_agent_name_calls(momo_server::config::agent_name_calls_from_env())
        .with_dm_listen(momo_server::config::dm_listen_from_env());
    // ADR-0162 증보 17 OD-Q4 · QA2 §4 (#7505): hosted team channel quick-add ships off;
    // exact `true` (together with MOMO_HOSTED_DELIVERY_ENABLED=true) opens the surface,
    // using the domain-separated 32-byte HMAC-SHA256 preview signing key.
    let state = state
        .with_hosted_quick_add_enabled(config.hosted_quick_add_enabled)
        .with_agent_invites_enabled(config.agent_invites_enabled)
        .with_ai_consent(ai_consent)
        .with_hosted_quick_add_preview_key(config.hosted_quick_add_preview_key)
        .with_live_activity_enabled(config.live_activity_enabled)
        .with_apns_ios_bundle_id(config.apns_ios_bundle_id.clone())
        .with_apns_env(config.apns_env.clone());
    // ADR-0156 D4-④: attached only when one was actually built, so "no managed
    // substrate here" stays distinguishable from "one that cannot be reached".
    let state = match t3_provisioner {
        Some(provisioner) => state.with_t3_provisioner(provisioner),
        None => state,
    };
    // LIVE-5a / ADR-0165 증보 1 D3-2: per-session ephemeral TURN credentials,
    // attached only when the operator gave this process a relay AND its
    // `static-auth-secret`. Without both, the display routes hand back an empty
    // `ice_servers` and the producer keeps the static credential the install
    // runbook shipped — the overlap that makes 「신규 실증 → 정적 제거」 possible
    // on a relay that is already carrying production traffic.
    let state = match config.turn.clone() {
        Some(policy) => state.with_turn(policy),
        None => state,
    };
    // ADR-0228 D4 금1 ②-1 (#6665): attach the internal model vault seal client
    // talking to `momo-agent-worker` only when origin, mutual auth key, and
    // installation id are all configured. Partial configuration warns once by
    // variable name (never value) and keeps the three registration paths closed.
    let state = match (
        config.model_vault_seal.origin.as_deref(),
        config.model_vault_seal.internal_auth_key.as_deref(),
        config.model_vault.installation_id.as_deref(),
    ) {
        (Some(origin), Some(auth_key), Some(installation_id)) => {
            match momo_provider_probe::HttpModelVaultSealClient::new(
                origin,
                installation_id,
                auth_key,
                momo_provider_probe::DEFAULT_VAULT_SEAL_TIMEOUT,
            ) {
                Ok(client) => {
                    tracing::info!(
                        origin = %origin,
                        "internal model vault seal client configured"
                    );
                    state.with_model_vault_sealer(std::sync::Arc::new(client))
                }
                Err(reason) => {
                    tracing::error!(
                        reason,
                        "failed to construct internal model vault seal client; \
                         model key registration paths will fail closed"
                    );
                    state
                }
            }
        }
        (None, None, _) => state,
        _ => {
            tracing::warn!(
                origin_set = config.model_vault_seal.origin.is_some(),
                auth_key_set = config.model_vault_seal.internal_auth_key.is_some(),
                instance_id_set = config.model_vault.installation_id.is_some(),
                "MODEL_VAULT_SEAL_ORIGIN, MODEL_VAULT_INTERNAL_AUTH_KEY, and MOMO_INSTANCE_ID \
                 must all be set together to enable internal model vault sealing; \
                 model key registration paths remain fail-closed"
            );
            state
        }
    };
    // ADR-0162 증보 10 D4 (#6856): the waiting `oort_inbox_read`. One `LISTEN hosted_inbox`
    // connection on **its own one-connection pool** (never the request pool), started only while
    // the operator's switch is on; a parked read holds no connection at all. Shutdown below ends
    // every parked read with its empty page.
    let inbox_wait_config = momo_server::inbox_wait::InboxWaitConfig::from_env();
    tracing::info!(
        inbox_wait_enabled = inbox_wait_config.enabled,
        inbox_wait_per_workspace = inbox_wait_config.per_workspace,
        inbox_wait_total = inbox_wait_config.total,
        "agent inbox waiting read"
    );
    let inbox_wait = std::sync::Arc::new(momo_server::inbox_wait::InboxWaitHub::new(
        inbox_wait_config,
    ));
    if inbox_wait_config.enabled {
        let pool = momo_db::connect(&momo_db::PoolConfig {
            max_connections: 1,
            ..config.db.clone()
        })
        .await?;
        tokio::spawn(momo_server::inbox_wait::listen(
            pool,
            std::sync::Arc::clone(&inbox_wait),
        ));
    }
    let state = state.with_inbox_wait(std::sync::Arc::clone(&inbox_wait));
    // ADR-0162 증보 22 (#8092): the wake addresses of outside agents. Their looks have a pool of their own, so that however
    // many scripts look, the requests keep their connections. Neither is there while the switch is off.
    tracing::info!(
        agent_wake_enabled = config.agent_wake.enabled,
        "wake addresses of outside agents"
    );
    let state = if config.agent_wake.enabled {
        let pool = momo_db::connect(&momo_db::PoolConfig {
            max_connections: momo_server::routes::agent_wake::WAKE_DOOR_CONNECTIONS,
            ..config.db.clone()
        })
        .await?;
        state.with_agent_wake(pool, config.agent_wake.previous_secret.as_deref())
    } else {
        state
    };
    // ADR-0208 D5: the scheduled-message tick lives in this process, on **its own two-connection
    // pool** so it never competes with requests. It connects as the same `momo_app` role
    // (NOBYPASSRLS) as the request pool, and `scheduler::start` refuses to run on a role that
    // skips row-level security (the routes then answer 503 `scheduler_disabled`).
    let (stop_scheduler, scheduler_stop) = tokio::sync::watch::channel(false);
    let scheduler_task = if config.scheduler.enabled {
        let pool = momo_db::connect(&momo_db::PoolConfig {
            max_connections: 2,
            ..config.db.clone()
        })
        .await?;
        momo_server::scheduler::start(state.clone(), pool, config.scheduler, scheduler_stop).await
    } else {
        tracing::warn!(
            "MOMO_SCHEDULER_ENABLED is off: scheduled messages are not sent and creating, \
             editing or sending one now answers 503 scheduler_disabled (listing and deleting still work)"
        );
        None
    };
    // #4443 (ADR-0151 증보 2 D4): the attachment reclaim tick of the **local volume**. Only the api
    // process can open that volume, so this is where it runs — and only on the `local` backend (with a
    // Google Drive the notifier does it). **It ships off**: it deletes nothing unless
    // `MOMO_ATTACHMENT_RECLAIM` is exactly `1`; switched off it writes one dry-run line per tick. Its
    // own two-connection pool as `momo_app` (NOBYPASSRLS), like the scheduler's: it holds a row lock
    // across an archive call, so it must never compete with requests, and `start` refuses a role
    // that skips row-level security.
    let (stop_reclaim, reclaim_stop) = tokio::sync::watch::channel(false);
    let reclaim_task =
        if momo_server::attachment_reclaim::runs_in_this_process(&config.drive.backend) {
            let pool = momo_db::connect(&momo_db::PoolConfig {
                max_connections: 2,
                ..config.db.clone()
            })
            .await?;
            momo_server::attachment_reclaim::start(
                std::sync::Arc::clone(&state.drive),
                std::sync::Arc::clone(&state.attachment_reclaim_touched),
                pool,
                config.attachment_reclaim,
                reclaim_stop,
            )
            .await
        } else {
            None
        };
    // #6067 (ADR-0200 증보 8 L7 5): the follow-up removal of the status eyes the notifier's two
    // sweeps leave (the notifier has no reaction privilege). Its own two-connection `momo_app`
    // pool; `start` refuses a role that bypasses row security.
    let (stop_status_eyes, status_eyes_stop) = tokio::sync::watch::channel(false);
    let status_eyes_pool = momo_db::connect(&momo_db::PoolConfig {
        max_connections: 2,
        ..config.db.clone()
    })
    .await?;
    let status_eyes_task = momo_server::status_reaction_sweep::start_with_options(
        std::sync::Arc::clone(&state.status_reaction_touched),
        status_eyes_pool,
        state.channel_access_layer_enabled,
        status_eyes_stop,
    )
    .await;
    // #8164: a server just installed with a password seats the default identity in its first
    // workspace here, once, before anyone can sign in. Nothing on any other server or boot.
    momo_server::routes::default_identity::seat_password_installed_workspace(&state).await;
    // #8071 (ADR-0222 증보 K7): work items made from runs, on its own one-connection `momo_app` pool.
    // It runs with the switch off too: the triggers do not know the switch, so somebody has to empty
    // the list.
    let (stop_work_items, work_items_stop) = tokio::sync::watch::channel(false);
    let work_items_pool = momo_db::connect(&momo_db::PoolConfig {
        max_connections: 1,
        ..config.db.clone()
    })
    .await?;
    let work_items_task = momo_server::work_item_follow::start(
        work_items_pool,
        momo_server::config::work_item_from_run_enabled_from_env(),
        std::sync::Arc::clone(&state.status_reaction_touched),
        work_items_stop,
    )
    .await;
    // ADR-0238 D6 (#8174): old counts and batch ids leave once a day, with the switch off too.
    let (stop_app_runs, app_runs_stop) = tokio::sync::watch::channel(false);
    let app_runs_task = momo_server::app_runs::start_purge(&state, app_runs_stop);
    // ADR-0241 D3 (#8175): what was reported leaves on its day. No switch.
    let (stop_reports, reports_stop) = tokio::sync::watch::channel(false);
    let reports_task = momo_server::moderation_purge::start(
        config.db.clone(),
        std::sync::Arc::clone(&state.drive),
        reports_stop,
    );
    // ADR-0241 D7 (#8175): an open case is announced once more before its day is over. No switch.
    let (stop_reminders, reminders_stop) = tokio::sync::watch::channel(false);
    let reminders_task = momo_server::moderation_notice::start(state.pool.clone(), reminders_stop);
    // ADR-0241 D7 (#8175): messages deleted earlier are finished once. It ships off: it runs for the workspaces that
    // `MOMO_MESSAGE_DELETE_BACKFILL_WORKSPACES` names, and for none otherwise.
    let (stop_backfill, backfill_stop) = tokio::sync::watch::channel(false);
    let backfill_task = momo_server::message_delete_backfill::start(
        config.db.clone(),
        momo_server::config::message_delete_backfill_workspaces_from_env(),
        state.message_refs_enabled,
        backfill_stop,
    );
    if state.app_runs_enabled && !(state.status.enabled && state.status.token.is_some()) {
        tracing::warn!(
            "MOMO_APP_RUNS is on but nobody can read the counts: set OORT_STATUS_ENABLED=true and OORT_STATUS_TOKEN"
        );
    }
    let app = build_app(state);

    let address: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    let listener = tokio::net::TcpListener::bind(address).await?;
    tracing::info!(%address, "listening");

    // `into_make_service_with_connect_info` is what gives the rate limiter a
    // socket peer to fall back on when there is no `X-Forwarded-For` — i.e. a
    // directly exposed deployment. Without it every un-proxied request would be
    // unattributable and therefore unlimited.
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        // #6856: every parked `oort_inbox_read` answers its empty page now, so draining does not
        // wait out anyone's `waitSeconds`.
        inbox_wait.begin_shutdown();
        // The tick finishes the row it is on and stops; what it leaves is still `pending`, and
        // the next process (or another replica) sends it.
        let _ = stop_scheduler.send(true);
        // The reclaim tick looks at the stop between ticks, so one in progress runs to its end (at
        // most `batch` files); a file whose archive delete has not answered by the time the process
        // exits keeps its row (the savepoint is never committed), and the next process retries.
        let _ = stop_reclaim.send(true);
        let _ = stop_status_eyes.send(true);
        let _ = stop_work_items.send(true);
        let _ = stop_app_runs.send(true);
        let _ = stop_reports.send(true);
        let _ = stop_reminders.send(true);
        let _ = stop_backfill.send(true);
    })
    .await?;
    if let Some(task) = scheduler_task {
        if tokio::time::timeout(std::time::Duration::from_secs(25), task)
            .await
            .is_err()
        {
            tracing::warn!("the scheduled messages tick did not stop within 25 seconds");
        }
    }
    if let Some(task) = reclaim_task {
        // One archive call is bounded by 30 s (`attachment_reclaim::DELETE_TIMEOUT`).
        if tokio::time::timeout(std::time::Duration::from_secs(35), task)
            .await
            .is_err()
        {
            tracing::warn!("the attachment reclaim tick did not stop within 35 seconds");
        }
    }
    if let Some(task) = work_items_task {
        if tokio::time::timeout(std::time::Duration::from_secs(20), task)
            .await
            .is_err()
        {
            // The run it was on rolls back whole and its rows are still in the list.
            tracing::warn!("the work item follow tick did not stop within 20 seconds");
        }
    }
    if let Some(task) = status_eyes_task {
        if tokio::time::timeout(std::time::Duration::from_secs(10), task)
            .await
            .is_err()
        {
            tracing::warn!("the agent status eye follow-up removal did not stop within 10 seconds");
        }
    }
    if tokio::time::timeout(std::time::Duration::from_secs(10), app_runs_task)
        .await
        .is_err()
    {
        tracing::warn!("the app runs purge did not stop within 10 seconds");
    }
    if tokio::time::timeout(std::time::Duration::from_secs(10), reports_task)
        .await
        .is_err()
    {
        tracing::warn!("the purge of old reports did not stop within 10 seconds");
    }
    if tokio::time::timeout(std::time::Duration::from_secs(10), reminders_task)
        .await
        .is_err()
    {
        tracing::warn!("the reminders of waiting reports did not stop within 10 seconds");
    }
    if let Some(task) = backfill_task {
        if tokio::time::timeout(std::time::Duration::from_secs(10), task)
            .await
            .is_err()
        {
            tracing::warn!("finishing the messages deleted earlier did not stop within 10 seconds");
        }
    }
    Ok(())
}

/// Drain in-flight requests on SIGTERM/SIGINT (compose stop, deploy rollover).
async fn shutdown_signal() {
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = interrupt => {}
        _ = terminate => {}
    }
    tracing::info!("shutdown signal received; draining");
}

#[tokio::test]
async fn control_request_pool_role_lookup_failure_stops_boot() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .connect_lazy_with(momo_db::sqlx::postgres::PgConnectOptions::new());
    pool.close().await;
    let error = check_request_pool(&pool).await.unwrap_err();
    assert!(error.contains("Cannot verify the API database role"));
    assert!(error.contains("momo_app (NOSUPERUSER NOBYPASSRLS)"));
    assert_eq!(error.lines().count(), 1);
}
