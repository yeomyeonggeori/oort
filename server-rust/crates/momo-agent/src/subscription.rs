//! Subscription agents are the owner's alone (ADR-0193 D4·D5·D6, #2815 OB2-9).
//!
//! An agent that joined through the subscription path — "이 맥의 Claude Code ·
//! Codex", the owner's own CLI logged into the owner's own consumer plan — is
//! recorded as `agent.invocation_scope = 'owner_only'` (migration 089). Its brain
//! is one person's subscription, and consumer terms do not let that person lend
//! it to a team, so **only `agent.owner_human_id` may invoke it**.
//!
//! ## What this module owns
//!
//! * the three agent-attributed sentences a server may post on the agent's
//!   behalf ([`SubscriptionNoticeKind`]) and their bodies;
//! * the pure gate that decides, before any hosted-delivery question is asked,
//!   whether an addressed `owner_only` agent may be called at all
//!   ([`owner_only_gate`]);
//! * the throttle's key and lookup (same thread, same person, same sentence, at
//!   most once per [`SUBSCRIPTION_NOTICE_THROTTLE_SECONDS`]);
//! * the one write that turns a fresh hosted identity into an `owner_only` one
//!   ([`mark_agent_owner_only_in_tx`]).
//!
//! ## What it deliberately does not own
//!
//! The message write. A notice is a message, so it goes through
//! `momo_messaging`'s single write path (`channel_seq` bump + `message` INSERT +
//! broadcast outbox INSERT, one transaction) exactly like ADR-0181 D5's static
//! `provider_required` line does — authored by the agent member, no run, no
//! model call, no subscription use. The route layer composes the two, the same
//! split `mention.rs` documents for the paused line.

use crate::classification::{resolve_agent_axes, AgentAxisInput, AgentReadAxes};
use crate::teammate_call::TEAMMATES_OPEN_SQL;
use momo_db::DbError;
use serde_json::{json, Value};
use sqlx::PgConnection;
use uuid::Uuid;

/// `agent.invocation_scope` for a subscription agent (migration 089).
pub const INVOCATION_SCOPE_OWNER_ONLY: &str = "owner_only";
/// `agent.invocation_scope` for every other agent (the column default).
pub const INVOCATION_SCOPE_WORKSPACE: &str = "workspace";

/// Same thread, same person, same sentence: at most once per ten minutes
/// (ADR-0193 D4, planner 판정 2026-09-26). Measured on the database clock
/// against the previous notice's `created_at`, never as a time bucket — a
/// bucket would let 9:59 and 10:01 both through.
pub const SUBSCRIPTION_NOTICE_THROTTLE_SECONDS: i64 = 600;

/// How recently the active connection's credential must have reached the Agent
/// Port for the agent to count as online (ADR-0193 D5).
///
/// **This is a heuristic and the PR says so.** The server observes exactly one
/// liveness fact for a hosted runtime: `token.last_used_at`, touched on every
/// admitted Agent Port request. Whether an idle, open Claude Code or Codex
/// session reaches the port on its own is not something this server can see.
/// Ten minutes matches the notice throttle, so an owner who keeps calling a
/// silent agent hears "offline" at most once per window. A false "offline" is
/// still a true sentence about the call itself: when a live connection exists
/// the job is queued and claimed on the next visit, which is why that variant
/// says 「이어서 답할게요」.
pub const SUBSCRIPTION_AGENT_ONLINE_WINDOW_SECONDS: i64 = 600;

/// `message.props.source` of every notice this module describes.
pub const SUBSCRIPTION_NOTICE_SOURCE: &str = "server.subscription_agent.notice.v1";

/// `audit_log.action` for a posted notice.
pub const SUBSCRIPTION_NOTICE_POSTED_ACTION: &str = "agent.subscription.notice_posted";
/// `audit_log.action` for a notice the throttle held back.
pub const SUBSCRIPTION_NOTICE_THROTTLED_ACTION: &str = "agent.subscription.notice_throttled";
pub const SUBSCRIPTION_NOTICE_AUDIT_SCHEMA: &str = "momo.agent.subscription_notice.v1";

/// The mention skip reasons this ADR adds (`agent.mention.skipped`).
pub const SKIP_OWNER_ONLY_NON_OWNER: &str = "owner_only_non_owner";
/// #3938 (ADR-0113 증보 2 E3): a person other than the owner called an agent
/// that runs the owner's connected apps. Mention, DM, thread wake and the
/// A2A/system/non-person senders all end here, under one reason word.
pub const SKIP_CONNECTOR_OWNER_NON_OWNER: &str = "connector_owner_non_owner";
pub const SKIP_SUBSCRIPTION_AGENTS_DISABLED: &str = "subscription_agents_disabled";
/// ADR-0198 증보 1 D7 (#3592): the owner mentioned (or DM'd) their own personal
/// agent. The server starts nothing — the owner's client sends a signed spawn
/// for the owner's own Mac — so this is an audited no-op, not a delivery.
pub const SKIP_PERSONAL_AGENT_CLIENT_SIGNS: &str = "personal_agent_client_signs";

/// Which official CLI the owner runs (`agent.subscription_harness`).
///
/// ADR-0188 §8.14 X5 (#7213): `grok_build` · `antigravity` are personal-agent
/// harnesses only. The hosted subscription lanes read [`Self::parse_hosted`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriptionHarness {
    ClaudeCode,
    Codex,
    GrokBuild,
    Antigravity,
}

impl SubscriptionHarness {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "claude_code" => Some(Self::ClaudeCode),
            "codex" => Some(Self::Codex),
            "grok_build" => Some(Self::GrokBuild),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }

    /// The harnesses a hosted subscription agent may name (ADR-0193 D2): the two
    /// the subscription lanes always had. A personal-agent-only harness is `None`.
    pub fn parse_hosted(value: &str) -> Option<Self> {
        Self::parse(value).filter(|harness| matches!(harness, Self::ClaudeCode | Self::Codex))
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::Codex => "codex",
            Self::GrokBuild => "grok_build",
            Self::Antigravity => "antigravity",
        }
    }

    /// The one work-tool key a personal agent of this harness may launch
    /// (ADR-0188 §8.14 X5: exactly one tool per harness).
    pub fn tool_key(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude",
            Self::Codex => "codex",
            Self::GrokBuild => "grok",
            Self::Antigravity => "antigravity",
        }
    }

    /// The product name the D5 sentence says.
    pub fn product_name(self) -> &'static str {
        match self {
            Self::ClaudeCode => "Claude Code",
            Self::Codex => "Codex",
            Self::GrokBuild => "Grok Build",
            Self::Antigravity => "Antigravity",
        }
    }
}

/// An addressed agent's `owner_only` facts, read with the candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerOnlyScope {
    pub owner_member_id: Uuid,
    pub owner_display_name: String,
    pub harness: SubscriptionHarness,
    /// The active connection's credential reached the Agent Port within
    /// [`SUBSCRIPTION_AGENT_ONLINE_WINDOW_SECONDS`].
    pub recently_seen: bool,
    /// A connection exists that a relaunch of the CLI can still finish
    /// (`pairing_pending` / `detected`). Expired, revoked or disconnected
    /// connections need a new pairing, so no "다시 열면" sentence is true for
    /// them and none is posted.
    pub reconnectable: bool,
    /// #3396 (ADR-0147 증보 2026-10-03): this `owner_only` agent's brain is its
    /// owner's personal API key, not a subscription. The operator's
    /// subscription kill switch (`subscription_agents_enabled`) does not apply
    /// to it — it governs subscription CLIs, and a personal key is neither.
    pub uses_owner_key: bool,
    /// ADR-0198 증보 1 D7 (#3591): this agent is a **personal agent** — the
    /// owner's connected harness under an alias. It never takes a hosted job:
    /// the owner's client signs a spawn for the owner's own Mac, and the
    /// instance switches below govern hosted subscription agents, not it
    /// ([`owner_only_gate`]).
    pub personal_agent: bool,
}

/// #3938 (ADR-0113 증보 2 E3): the human whose connected apps this agent runs
/// (`agent.connector_owner_human_id`). Present on the candidate exactly when the
/// column is set; the delivery rule is then 「작성자 = 이 사람」 and nothing else.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectorOwner {
    pub owner_member_id: Uuid,
    pub owner_display_name: String,
    /// #3948 (ADR-0203 증보 K2·K4): `Some` when the agent is also pinned to the
    /// operator's own env link — the co-hosted Hermes on a 「커넥터 시험」.
    /// Judged by [`crate::connector_trial::connector_trial_stop`].
    pub trial: Option<crate::connector_trial::ConnectorTrialFacts>,
}

/// The three sentences (ADR-0193 D4·D5·D6), plus E3's connector sentence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriptionNoticeKind {
    /// D4 — someone other than the owner called.
    NonOwner,
    /// D5 — the owner called while the CLI is away; the job **is queued** on a
    /// live connection and the next visit claims it.
    OfflineQueued,
    /// D5 — the owner called while the connection is not live yet (pairing not
    /// finished); nothing is queued, so the sentence promises only the future.
    OfflineNotQueued,
    /// D6 — the operator turned the subscription path off.
    Disabled,
    /// D14·D17 증보 2026-10-03 (#3397) — the agent is a Claude subscription agent
    /// and this instance has not opted in (「회색·문의 중」).
    ClaudePaused,
    /// ADR-0113 증보 2 E3 (#3938) — the agent runs its owner's connected apps
    /// and someone else called.
    ConnectorNonOwner,
    /// #3948 (ADR-0203 증보 K2) — the 「커넥터 시험」 stopped because the
    /// workspace no longer has exactly one active person.
    ConnectorTrialMembers,
    /// #3948 (ADR-0113 증보 2 E5) — an app switched on in Hermes lost the
    /// owner's grant.
    ConnectorTrialApps,
    /// #3948 (ADR-0203 증보 K4) — an operator attestation left the environment.
    ConnectorTrialAttest,
}

impl SubscriptionNoticeKind {
    /// The trial stop this kind announces, if it is one.
    pub fn connector_trial_stop(self) -> Option<crate::connector_trial::ConnectorTrialStop> {
        use crate::connector_trial::ConnectorTrialStop;
        match self {
            Self::ConnectorTrialMembers => Some(ConnectorTrialStop::Members),
            Self::ConnectorTrialApps => Some(ConnectorTrialStop::Apps),
            Self::ConnectorTrialAttest => Some(ConnectorTrialStop::Attest),
            _ => None,
        }
    }
}

impl From<crate::connector_trial::ConnectorTrialStop> for SubscriptionNoticeKind {
    fn from(stop: crate::connector_trial::ConnectorTrialStop) -> Self {
        use crate::connector_trial::ConnectorTrialStop;
        match stop {
            ConnectorTrialStop::Members => Self::ConnectorTrialMembers,
            ConnectorTrialStop::Apps => Self::ConnectorTrialApps,
            ConnectorTrialStop::Attest => Self::ConnectorTrialAttest,
        }
    }
}

impl SubscriptionNoticeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NonOwner => "non_owner",
            // Both offline variants share one throttle: the person is told once
            // per window that the CLI is away, whichever sentence was true.
            Self::OfflineQueued | Self::OfflineNotQueued => "offline",
            Self::Disabled => "disabled",
            Self::ClaudePaused => "claude_paused",
            Self::ConnectorNonOwner => "connector_non_owner",
            Self::ConnectorTrialMembers => "connector_trial_members",
            Self::ConnectorTrialApps => "connector_trial_apps",
            Self::ConnectorTrialAttest => "connector_trial_attest",
        }
    }
}

/// The sentence for `kind`. Only the owner's display name and the product name
/// are ever interpolated — never a device name, a location or a last-seen time
/// (ADR-0193 D5: others see "offline" and nothing more).
pub fn subscription_notice_body(kind: SubscriptionNoticeKind, scope: &OwnerOnlyScope) -> String {
    match kind {
        SubscriptionNoticeKind::ConnectorNonOwner => {
            connector_owner_notice_body(&scope.owner_display_name)
        }
        SubscriptionNoticeKind::ConnectorTrialMembers
        | SubscriptionNoticeKind::ConnectorTrialApps
        | SubscriptionNoticeKind::ConnectorTrialAttest => kind
            .connector_trial_stop()
            .map(|stop| crate::connector_trial::connector_trial_notice_body(stop).to_string())
            .unwrap_or_default(),
        SubscriptionNoticeKind::NonOwner => non_owner_notice_body(&scope.owner_display_name),
        SubscriptionNoticeKind::OfflineQueued => format!(
            "지금은 오프라인이에요. 맥에서 {}를 다시 열면 이어서 답할게요.",
            scope.harness.product_name()
        ),
        SubscriptionNoticeKind::OfflineNotQueued => format!(
            "지금은 오프라인이에요. 맥에서 {}를 다시 열면 답할 수 있어요.",
            scope.harness.product_name()
        ),
        SubscriptionNoticeKind::Disabled => {
            "지금은 이 서버에서 구독 에이전트를 쓸 수 없어요. AI 화면에서 팀 AI 키를 연결할 수 있어요."
                .to_string()
        }
        SubscriptionNoticeKind::ClaudePaused => {
            "Claude 구독으로 대신 답하는 기능은 Anthropic 확인이 끝날 때까지 쉬고 있어요. 내 작업에서 직접 쓰거나, AI 화면에서 팀 AI 키를 연결할 수 있어요."
                .to_string()
        }
    }
}

/// D4's sentence to a person who is not the owner. Also said by a personal external
/// connection's closed seat (#6760), so both say exactly the same words.
pub fn non_owner_notice_body(owner_display_name: &str) -> String {
    format!(
        "{}의 개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요.",
        // #2900: the owner chose this name; it must not become markup.
        crate::inert_display_name(owner_display_name)
    )
}

/// ADR-0113 증보 2 E3: the one sentence said, in the agent's name, to a person
/// who called an agent that runs the owner's connected apps. Only the owner's
/// display name is interpolated (#2900: it must not become markup).
pub fn connector_owner_notice_body(owner_display_name: &str) -> String {
    let name = crate::inert_display_name(owner_display_name);
    format!("이 에이전트는 {name}님의 앱 권한으로 움직여서, {name}님만 부를 수 있어요.")
}

/// Guest-safe nameless copy for [`SubscriptionNoticeKind::NonOwner`] (#6521).
/// Carries 0 chars of owner display name or id.
pub const GUEST_NON_OWNER_NOTICE_BODY: &str =
    "개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요.";

/// Guest-safe nameless copy for [`SubscriptionNoticeKind::ConnectorNonOwner`] (#6521).
/// Carries 0 chars of owner display name or id.
pub const GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY: &str =
    "이 에이전트는 주인의 앱 권한으로 움직여서, 주인만 부를 수 있어요.";

/// Returns the guest-safe nameless sentence for notice kinds that otherwise
/// name the agent's owner (`NonOwner`, `ConnectorNonOwner`), or `None` when
/// `kind` never interpolates an owner name (#6521).
pub const fn guest_subscription_notice_body(kind: SubscriptionNoticeKind) -> Option<&'static str> {
    match kind {
        SubscriptionNoticeKind::NonOwner => Some(GUEST_NON_OWNER_NOTICE_BODY),
        SubscriptionNoticeKind::ConnectorNonOwner => Some(GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY),
        SubscriptionNoticeKind::OfflineQueued
        | SubscriptionNoticeKind::OfflineNotQueued
        | SubscriptionNoticeKind::Disabled
        | SubscriptionNoticeKind::ClaudePaused
        | SubscriptionNoticeKind::ConnectorTrialMembers
        | SubscriptionNoticeKind::ConnectorTrialApps
        | SubscriptionNoticeKind::ConnectorTrialAttest => None,
    }
}

/// Decide whether an addressed `owner_only` agent may be called at all.
///
/// `None` = not refused here (not `owner_only`, or the owner with the path on);
/// the ordinary hosted checks run next. `Some(kind)` = refused, answer `kind`.
///
/// The order is the ADR's: a non-owner is told whose agent this is even when
/// the operator has turned the path off — they could not have called it either
/// way, and the D4 sentence is the one that points them somewhere useful. The
/// owner, with the switch off, is told the D6 sentence.
pub fn owner_only_gate(
    scope: Option<&OwnerOnlyScope>,
    connector_owner: Option<&ConnectorOwner>,
    author_member_id: Uuid,
    subscription_agents_enabled: bool,
    claude_subscription_agents_enabled: bool,
) -> Option<SubscriptionNoticeKind> {
    // ADR-0113 증보 2 E3 (#3938) — the connector branch comes first and is
    // independent of `scope`: an agent that runs its owner's apps need not be a
    // subscription agent at all (a Hermes or a hosted vendor agent is not), and
    // migration 089 ties `owner_only` to a subscription harness. Whoever is not
    // the owner is refused here whatever the instance switches say.
    if let Some(connector) = connector_owner {
        if author_member_id != connector.owner_member_id {
            return Some(SubscriptionNoticeKind::ConnectorNonOwner);
        }
    }
    let scope = scope?;
    if author_member_id != scope.owner_member_id {
        return Some(SubscriptionNoticeKind::NonOwner);
    }
    // ADR-0198 증보 1 「ADR-0193 D18」 table, row ①: a personal agent is not
    // delivered to by the hosted path at all, so the two instance switches
    // (`MOMO_SUBSCRIPTION_AGENTS_ENABLED`, `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED`)
    // do not apply — D7's own checks (signed spawn, member host, online) stand
    // in for them. A teammate was refused above, first (#3626 L2).
    if scope.personal_agent {
        return None;
    }
    if !subscription_agents_enabled && !scope.uses_owner_key {
        return Some(SubscriptionNoticeKind::Disabled);
    }
    if claude_subscription_blocked(
        Some(scope.harness),
        scope.uses_owner_key,
        claude_subscription_agents_enabled,
    ) {
        return Some(SubscriptionNoticeKind::ClaudePaused);
    }
    None
}

/// #3397 (결재 2026-10-03) — the runtime block. `true` = this agent's brain is a
/// Claude subscription and the instance has not opted in, so oort must not
/// drive it on anyone's behalf (ACP / `claude -p` / the hosted runtime that
/// dials in). A personal-key agent is not a subscription (`uses_owner_key`),
/// and Codex is not affected. Decided from the agent row on every call, so an
/// agent registered before the flag existed is blocked the same as a new one.
pub fn claude_subscription_blocked(
    harness: Option<SubscriptionHarness>,
    uses_owner_key: bool,
    claude_subscription_agents_enabled: bool,
) -> bool {
    !claude_subscription_agents_enabled
        && !uses_owner_key
        && harness == Some(SubscriptionHarness::ClaudeCode)
}

/// Is `agent_member_id` a Claude subscription agent that the instance's
/// conservative mode blocks? Used by surfaces that hold only an agent id (the
/// Agent Port tool view, the work-request route).
pub async fn agent_claude_subscription_blocked_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    claude_subscription_agents_enabled: bool,
) -> Result<bool, DbError> {
    if claude_subscription_agents_enabled {
        return Ok(false);
    }
    let row: Option<(String, Option<String>, bool)> = sqlx::query_as(
        "SELECT invocation_scope, subscription_harness, uses_owner_key FROM agent \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.is_some_and(|(scope, harness, uses_owner_key)| {
        scope == INVOCATION_SCOPE_OWNER_ONLY
            && claude_subscription_blocked(
                // Same default the mention path uses for an `owner_only` row
                // with no recorded harness.
                Some(
                    harness
                        .as_deref()
                        .and_then(SubscriptionHarness::parse)
                        .unwrap_or(SubscriptionHarness::ClaudeCode),
                ),
                uses_owner_key,
                false,
            )
    }))
}

/// Where a notice about `trigger` belongs: the thread it was said in, or a new
/// thread under it when it was said in the channel's main timeline.
pub fn notice_root(trigger_message_id: Uuid, trigger_root_id: Option<Uuid>) -> Uuid {
    trigger_root_id.unwrap_or(trigger_message_id)
}

/// The throttle's "same thread". A reply's thread is its root; the channel's
/// main timeline is one conversation, so top-level calls share the channel as
/// their key — otherwise every top-level re-mention would open a fresh thread
/// and the ten-minute rule would never apply to the most common case.
pub fn notice_thread_key(channel_id: Uuid, trigger_root_id: Option<Uuid>) -> Uuid {
    trigger_root_id.unwrap_or(channel_id)
}

/// The idempotency key the throttle serializes on.
pub fn subscription_notice_key(
    agent_member_id: Uuid,
    channel_id: Uuid,
    thread_key: Uuid,
    recipient_member_id: Uuid,
    kind: SubscriptionNoticeKind,
) -> String {
    format!(
        "subscription_notice:{agent_member_id}:{channel_id}:{thread_key}:{recipient_member_id}:{}",
        kind.as_str()
    )
}

/// `message.props` of a notice. The throttle reads these keys back.
pub fn subscription_notice_props(
    kind: SubscriptionNoticeKind,
    recipient_member_id: Uuid,
    thread_key: Uuid,
    trigger_message_id: Uuid,
) -> Value {
    json!({
        "source": SUBSCRIPTION_NOTICE_SOURCE,
        "subscription_notice": kind.as_str(),
        "notice_for_member_id": recipient_member_id,
        "notice_thread_key": thread_key,
        "trigger_message_id": trigger_message_id,
    })
}

/// Take the throttle's lock and report whether a notice with the same key was
/// already posted inside the window.
///
/// The advisory lock serializes two concurrent calls on the same key inside
/// their transactions, so the lookup and the write that follows it are one
/// decision: the second caller waits, then sees the first caller's row.
pub async fn lock_and_find_recent_notice_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    thread_key: Uuid,
    recipient_member_id: Uuid,
    kind: SubscriptionNoticeKind,
) -> Result<bool, DbError> {
    let key = subscription_notice_key(
        agent_member_id,
        channel_id,
        thread_key,
        recipient_member_id,
        kind,
    );
    lock_and_find_recent_server_notice_in_tx(
        conn,
        RecentNotice {
            key: &key,
            workspace_id,
            channel_id,
            author_member_id: agent_member_id,
            source: SUBSCRIPTION_NOTICE_SOURCE,
            kind_prop: "subscription_notice",
            kind: kind.as_str(),
            recipient_member_id,
            thread_key,
            window_seconds: SUBSCRIPTION_NOTICE_THROTTLE_SECONDS,
        },
    )
    .await
}

/// One throttle question: was a server-composed notice with this
/// `(source, props[kind_prop] = kind, recipient, thread)` posted by this author
/// inside the window? Shared by ADR-0193's notices and #2871's hosted skip
/// lines so both answer "same thread, same person, same sentence" identically.
#[derive(Debug, Clone, Copy)]
pub struct RecentNotice<'a> {
    /// The advisory-lock key. Must name every field the lookup filters on.
    pub key: &'a str,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub source: &'a str,
    pub kind_prop: &'a str,
    pub kind: &'a str,
    pub recipient_member_id: Uuid,
    pub thread_key: Uuid,
    pub window_seconds: i64,
}

/// Take the advisory lock on `notice.key`, then look the notice up.
///
/// The lock serializes two concurrent calls on the same key inside their
/// transactions, so the lookup and the write that follows it are one decision:
/// the second caller waits, then sees the first caller's row.
pub async fn lock_and_find_recent_server_notice_in_tx(
    conn: &mut PgConnection,
    notice: RecentNotice<'_>,
) -> Result<bool, DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1::text))")
        .bind(notice.key)
        .execute(&mut *conn)
        .await?;
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM message \
             WHERE workspace_id = $1 \
               AND channel_id = $2 \
               AND author_member_id = $3 \
               AND props->>'source' = $4 \
               AND props->>($5::text) = $6 \
               AND props->>'notice_for_member_id' = $7 \
               AND props->>'notice_thread_key' = $8 \
               AND created_at > now() - make_interval(secs => $9) \
         )",
    )
    .bind(notice.workspace_id)
    .bind(notice.channel_id)
    .bind(notice.author_member_id)
    .bind(notice.source)
    .bind(notice.kind_prop)
    .bind(notice.kind)
    .bind(notice.recipient_member_id.to_string())
    .bind(notice.thread_key.to_string())
    .bind(notice.window_seconds as f64)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found)
}

/// Record a freshly created hosted identity as the owner's subscription agent.
///
/// One-way by construction: migration 089's trigger refuses every later UPDATE
/// that would reopen the scope, change the owner or change the harness, so this
/// is the only transition that exists (ADR-0193 D4 「소유자는 바꿀 수 없다」).
/// Returns `false` when no agent row matched (the caller treats that as a bug).
pub async fn mark_agent_owner_only_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    harness: SubscriptionHarness,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent SET invocation_scope = 'owner_only', subscription_harness = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 AND member_id = $2 AND owner_human_id IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(harness.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// What [`set_connector_owner_in_tx`] decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectorOwnerChange {
    /// The mark now reads as asked (a repeat of the same value is a no-op).
    Applied { enabled: bool },
    /// No active agent with that id in the workspace.
    NoSuchAgent,
    /// The caller is not the agent's owner (`agent.owner_human_id`). Also the
    /// answer for an agent with no owner: nobody may turn the mark on for it.
    NotOwner,
}

/// ADR-0113 증보 2 E3 — turn the 「앱 실행 장소」 mark on or off.
///
/// **Only the agent's own owner**, in either direction (the issue: 「켜고 끄는
/// 사람은 그 에이전트의 소유자 본인뿐」). Off is immediate: the next trigger is
/// judged on the cleared column. The row is locked so a concurrent delivery
/// decision sees one value or the other, never a torn read.
pub async fn set_connector_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    enabled: bool,
) -> Result<ConnectorOwnerChange, DbError> {
    let owner: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT a.owner_human_id \
           FROM agent a \
           JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
            FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(owner) = owner else {
        return Ok(ConnectorOwnerChange::NoSuchAgent);
    };
    if owner != Some(actor_member_id) {
        return Ok(ConnectorOwnerChange::NotOwner);
    }
    sqlx::query(
        "UPDATE agent SET connector_owner_human_id = CASE WHEN $3 THEN owner_human_id END, \
                updated_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(enabled)
    .execute(&mut *conn)
    .await?;
    Ok(ConnectorOwnerChange::Applied { enabled })
}

/// The human whose apps this agent runs, or `None` for an ordinary agent.
/// Surfaces that hold only an agent id (the work-request route) ask this.
pub async fn agent_connector_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let owner: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT connector_owner_human_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(owner.flatten())
}

/// Is `agent_member_id` an `owner_only` agent? Used by surfaces that only need
/// the yes/no (the Agent Port tool view under the kill switch).
pub async fn agent_is_owner_only_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let scope: Option<String> = sqlx::query_scalar(
        "SELECT invocation_scope FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(scope.as_deref() == Some(INVOCATION_SCOPE_OWNER_ONLY))
}

/// `(invocation_scope, subscription_harness)` per agent, for DTO projection.
pub async fn load_invocation_scopes_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_ids: &[Uuid],
) -> Result<Vec<(Uuid, String, Option<String>)>, DbError> {
    let rows: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
        "SELECT member_id, invocation_scope, subscription_harness FROM agent \
          WHERE workspace_id = $1 AND member_id = ANY($2)",
    )
    .bind(workspace_id)
    .bind(agent_member_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Read contract (#3392 AIH-2, ADR-0193 증보 2026-10-03)
// ---------------------------------------------------------------------------

/// Where an agent's thinking comes from, as the roster reports it. A closed
/// vocabulary derived from columns that already exist — nothing is stored for
/// it, so it cannot disagree with the delivery path that really runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentBrain {
    /// The owner's own CLI session on the owner's own consumer plan
    /// (`invocation_scope = 'owner_only'`).
    Subscription,
    /// Runs on the team's provider key with the agent's own model choice.
    TeamKey,
    /// Runs somewhere else and dials in (hosted connection, A2A card).
    External,
    /// Follows the team's 「기본 AI」 row (`model_source = 'instance_default'`).
    InstanceDefault,
    /// The owner's personal API key issued by the organisation (#3396, ADR-0147
    /// 증보 2026-10-03): `owner_only` + `agent.uses_owner_key`. Run by the
    /// server worker on that key only.
    PersonalKey,
}

impl AgentBrain {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Subscription => "subscription",
            Self::TeamKey => "team_key",
            Self::External => "external",
            Self::InstanceDefault => "instance_default",
            Self::PersonalKey => "personal_key",
        }
    }
}

/// `callableBy` on the wire: who the server will deliver a call from.
pub const CALLABLE_BY_OWNER_ONLY: &str = "owner_only";
pub const CALLABLE_BY_EVERYONE: &str = "everyone";

/// Pure derivation of [`AgentBrain`]. `owner_only` wins over everything: a
/// subscription agent is also hosted, and calling it `external` would hide the
/// one rule (only the owner may call) the hub exists to show. Within
/// `owner_only` the stored brain kind (`uses_owner_key`, #3396) tells a personal
/// API key from a subscription.
pub fn derive_brain(
    invocation_scope: &str,
    is_hosted: bool,
    is_card: bool,
    model_source: &str,
    uses_owner_key: bool,
) -> AgentBrain {
    if invocation_scope == INVOCATION_SCOPE_OWNER_ONLY {
        if uses_owner_key {
            AgentBrain::PersonalKey
        } else {
            AgentBrain::Subscription
        }
    } else if is_hosted || is_card {
        AgentBrain::External
    } else if model_source == "instance_default" {
        AgentBrain::InstanceDefault
    } else {
        AgentBrain::TeamKey
    }
}

pub fn callable_by(invocation_scope: &str) -> &'static str {
    if invocation_scope == INVOCATION_SCOPE_OWNER_ONLY {
        CALLABLE_BY_OWNER_ONLY
    } else {
        CALLABLE_BY_EVERYONE
    }
}

/// The liveness heuristic as one SQL expression over the aliases `m`
/// (`member`) and the bind `$3` (window seconds, `f64`). `mention.rs` splices
/// this very constant into its candidate query, so the two cannot drift apart.
///
/// **A heuristic, not presence.** The only liveness fact the server observes
/// for a hosted runtime is `token.last_used_at` of the active credential,
/// touched on every admitted Agent Port request. Whether an idle, open Claude
/// Code or Codex session reaches the port on its own is not visible here (see
/// [`SUBSCRIPTION_AGENT_ONLINE_WINDOW_SECONDS`]).
pub const HOSTED_RECENTLY_SEEN_SQL: &str = concat!(
    "COALESCE((SELECT t.last_used_at > now() - make_interval(secs => $3) \
                   FROM hosted_agent_connection hc \
                   JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                  WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                    AND ",
    momo_wire::hosted_attached_sql!(),
    " \
                  ORDER BY hc.id LIMIT 1), false)"
);

/// What the roster and the hosted-connection list say about one agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentReadFacts {
    pub agent_member_id: Uuid,
    pub brain: AgentBrain,
    pub callable_by: &'static str,
    /// `(member id, display name)` — agents that are one person's: `owner_only` ones (subscription and personal-key), a shared
    /// runner's profile and somebody's own external agent (#8092).
    pub owner: Option<(Uuid, String)>,
    /// `Some` only for an agent that dials in; see [`HOSTED_RECENTLY_SEEN_SQL`].
    pub host_online: Option<bool>,
    /// Which official CLI a subscription agent runs; `None` for every other agent
    /// and for a personal agent (#3591: the Claude opt-in does not govern D7).
    pub subscription_harness: Option<SubscriptionHarness>,
    /// #3591 (ADR-0198 증보 1 D7): set for a personal agent.
    pub personal: Option<PersonalAgentFacts>,
    /// #3567 (ADR-0198 증보 1 D2): the 「이전 구독 에이전트」 marker. Set by the
    /// retirement tool (`agent.subscription_retired_at`); the member is
    /// suspended and keeps every past message.
    pub subscription_retired: bool,
    /// #6470 (ADR-0228 D1 · ADR-0229 D1-2 · ADR-0198 증보 3 D8): classification,
    /// invocation scope, execution place, and auth location read separately in
    /// one place.
    pub axes: AgentReadAxes,
    /// #6470 (ADR-0198 증보 3 D8): human co-managing owner on a team agent
    /// (`agent.co_managing_owner_id`). Internal read fact; never exposed on
    /// guest-visible additive fields.
    pub co_managing_owner_id: Option<Uuid>,
}

/// What the roster says about a personal agent (#3591).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalAgentFacts {
    pub harness: SubscriptionHarness,
    /// `member.status = 'active'`: not switched off, not suspended.
    pub enabled: bool,
}

/// `brainUnavailableReason` for a Claude subscription agent on an instance that
/// has not opted in (#3397 결재 2026-10-03: 「회색·문의 중」, default off).
pub const CLAUDE_SUBSCRIPTION_AGENT_PAUSED: &str = "claude_subscription_agent_paused";

impl AgentReadFacts {
    /// The wire's `brainUnavailableReason`: set when this agent's brain is a
    /// Claude subscription and the instance has not opted in. Reporting only —
    /// runtime blocking of existing agents is #3397's.
    pub fn unavailable_reason(
        &self,
        claude_subscription_agents_enabled: bool,
    ) -> Option<&'static str> {
        (self.subscription_harness == Some(SubscriptionHarness::ClaudeCode)
            && !claude_subscription_agents_enabled)
            .then_some(CLAUDE_SUBSCRIPTION_AGENT_PAUSED)
    }
}

/// Read-contract facts for `agent_member_ids`. Tenant-scoped by the caller's
/// transaction (RLS FORCE) and by the explicit `workspace_id` predicate. An id
/// that is not an agent of this workspace simply returns no row.
pub async fn load_agent_read_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_ids: &[Uuid],
) -> Result<Vec<AgentReadFacts>, DbError> {
    use sqlx::Row;
    let sql = format!(
        "SELECT m.id AS agent_id, a.invocation_scope, a.subscription_harness, a.model_source, \
                a.owner_human_id, a.uses_owner_key, \
                a.personal_agent, (m.status = 'active') AS member_active, \
                (a.subscription_retired_at IS NOT NULL) AS subscription_retired, \
                a.classification, a.classification_status, \
                CASE WHEN a.classification_status = 'classified' \
                      AND a.classification = 'team' \
                      AND EXISTS ( \
                        SELECT 1 \
                          FROM member cm \
                          JOIN workspace_membership cwm \
                            ON cwm.workspace_id = cm.workspace_id \
                           AND cwm.member_id = cm.id \
                         WHERE cm.workspace_id = m.workspace_id \
                           AND cm.id = a.co_managing_owner_id \
                           AND cm.kind = 'human' \
                           AND cm.status = 'active' \
                           AND cm.deleted_at IS NULL \
                           AND cwm.role <> 'guest' \
                      ) \
                     THEN a.co_managing_owner_id \
                     ELSE NULL \
                END AS co_managing_owner_id, \
                a.base_url, COALESCE(a.config->>'execution_mode', '') AS execution_mode, \
                COALESCE(a.config->>'execution_mode', '') = 'hosted_dial_in' AS config_hosted, \
                EXISTS (SELECT 1 FROM agent_provider_pin p \
                         WHERE p.workspace_id = m.workspace_id \
                           AND p.agent_member_id = m.id \
                           AND p.kind = 'operator_env') \
                  AS has_operator_env_pin, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id) \
                  AS has_connection, \
                EXISTS (SELECT 1 FROM agent_card_registration acr \
                         WHERE acr.workspace_id = m.workspace_id \
                           AND acr.agent_member_id = m.id AND acr.status = 'confirmed') \
                  AS is_card, \
                (SELECT o.display_name FROM member o \
                  WHERE o.workspace_id = m.workspace_id AND o.id = a.owner_human_id) \
                  AS owner_display_name, \
                EXISTS (SELECT 1 FROM shared_runner_profile srp \
                         WHERE srp.workspace_id = m.workspace_id \
                           AND srp.agent_member_id = m.id) \
                  AS is_shared_runner_profile, \
                EXISTS (SELECT 1 FROM agent_teammate_call atc \
                         WHERE atc.workspace_id = m.workspace_id \
                           AND atc.agent_member_id = m.id \
                           AND atc.owner_member_id = a.owner_human_id \
                           AND atc.enabled_since IS NOT NULL) \
                  AS shared_runner_teammate_call_enabled, \
                (a.personal_external_owner_id IS NOT NULL) AS personal_external, \
                {TEAMMATES_OPEN_SQL} AS personal_external_teammates_open, \
                {HOSTED_RECENTLY_SEEN_SQL} AS host_online \
           FROM member m \
           JOIN agent a ON a.member_id = m.id AND a.workspace_id = m.workspace_id \
          WHERE m.workspace_id = $1 AND m.id = ANY($2) AND m.kind = 'agent'"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_ids)
        .bind(SUBSCRIPTION_AGENT_ONLINE_WINDOW_SECONDS as f64)
        .fetch_all(&mut *conn)
        .await?;
    let mut facts = Vec::with_capacity(rows.len());
    for row in &rows {
        let scope: String = row.try_get("invocation_scope")?;
        let model_source: String = row.try_get("model_source")?;
        let has_connection: bool = row.try_get("has_connection")?;
        let config_hosted: bool = row.try_get("config_hosted")?;
        let is_card: bool = row.try_get("is_card")?;
        // #3567: a converted agent keeps its (expired) connection row, but it is
        // not a hosted runtime any more — its brain is the owner's harness on the
        // owner's member host, never an Agent Port dial-in.
        let personal_row: bool = row.try_get("personal_agent")?;
        let hosted = !personal_row && (has_connection || config_hosted);
        let owner_id: Option<Uuid> = row.try_get("owner_human_id")?;
        let owner_name: Option<String> = row.try_get("owner_display_name")?;
        let owner_only = scope == INVOCATION_SCOPE_OWNER_ONLY;
        let uses_owner_key: bool = row.try_get("uses_owner_key")?;
        // A subscription agent dials in from the owner's machine; a personal-key
        // agent is served by the server worker and has no host to be online.
        let personal: bool = row.try_get("personal_agent")?;
        let member_active: bool = row.try_get("member_active")?;
        // #3591: a personal agent runs on the owner's member host (signed spawn),
        // never through the Agent Port, so the hosted liveness heuristic and the
        // Claude opt-in say nothing about it.
        let subscription = owner_only && !uses_owner_key && !personal;
        let harness = row
            .try_get::<Option<String>, _>("subscription_harness")?
            .as_deref()
            .and_then(SubscriptionHarness::parse);
        let stored_classification: Option<String> = row.try_get("classification")?;
        let stored_classification_status: String = row.try_get("classification_status")?;
        let co_managing_owner_id: Option<Uuid> = row.try_get("co_managing_owner_id")?;
        let base_url: String = row.try_get("base_url")?;
        let execution_mode: String = row.try_get("execution_mode")?;
        let has_operator_env_pin: bool = row.try_get("has_operator_env_pin")?;
        let axes = resolve_agent_axes(&AgentAxisInput {
            stored_classification: stored_classification.as_deref(),
            stored_classification_status: &stored_classification_status,
            invocation_scope: &scope,
            subscription_harness: harness,
            personal_agent: personal,
            uses_owner_key,
            execution_mode: &execution_mode,
            base_url: &base_url,
            has_operator_env_pin,
            has_hosted_connection: has_connection,
            is_card,
        });
        let is_shared_runner_profile: bool = row.try_get("is_shared_runner_profile")?;
        let shared_runner_teammate_call_enabled: bool =
            row.try_get("shared_runner_teammate_call_enabled")?;
        // Somebody's own external agent (ADR-0162 증보 13) is stored with 089's `workspace` value, which says nothing about who
        // calls it: its owner does, and a teammate only where the owner opened one of its places (#8092).
        let personal_external: bool = row.try_get("personal_external")?;
        let opened_to_teammates = if personal_external {
            row.try_get("personal_external_teammates_open")?
        } else {
            shared_runner_teammate_call_enabled
        };
        let owner_decides = is_shared_runner_profile || personal_external;
        let effective_callable_by = if owner_decides {
            if opened_to_teammates {
                CALLABLE_BY_EVERYONE
            } else {
                CALLABLE_BY_OWNER_ONLY
            }
        } else {
            callable_by(&scope)
        };
        facts.push(AgentReadFacts {
            agent_member_id: row.try_get("agent_id")?,
            brain: derive_brain(&scope, hosted, is_card, &model_source, uses_owner_key),
            callable_by: effective_callable_by,
            owner: match (owner_only || owner_decides, owner_id, owner_name) {
                (true, Some(id), Some(name)) => Some((id, name)),
                _ => None,
            },
            subscription_harness: if subscription { harness } else { None },
            personal: match (personal, harness) {
                (true, Some(harness)) => Some(PersonalAgentFacts {
                    harness,
                    enabled: member_active,
                }),
                _ => None,
            },
            host_online: if !personal && (hosted || subscription) {
                Some(row.try_get("host_online")?)
            } else {
                None
            },
            subscription_retired: row.try_get("subscription_retired")?,
            axes,
            co_managing_owner_id,
        });
    }
    Ok(facts)
}

// ---------------------------------------------------------------------------
// Register-after-login (#3392 AIH-2)
// ---------------------------------------------------------------------------

/// At most this many live subscription agents per (owner, harness): one per Mac
/// plus slack. The cap keeps a script from minting connection values without
/// bound, and keeps "one person's own CLI" literal (ADR-0193 D2).
pub const SUBSCRIPTION_AGENTS_PER_HARNESS_LIMIT: i64 = 5;

/// A device id is an opaque, app-made install id — not a hardware id.
pub fn valid_device_id(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// `claude` / `codex` — the suffix of the default name (owner decision
/// 2026-10-03: `<표시이름>-claude`, `<표시이름>-codex`).
pub fn harness_name_suffix(harness: SubscriptionHarness) -> &'static str {
    match harness {
        SubscriptionHarness::ClaudeCode => "claude",
        SubscriptionHarness::Codex => "codex",
        SubscriptionHarness::GrokBuild => "grok",
        SubscriptionHarness::Antigravity => "antigravity",
    }
}

/// A device label reduced to something safe inside a handle and a display name:
/// ascii lowercase letters and digits, at most 12. Empty when nothing survives.
pub fn device_slug(label: &str) -> String {
    label
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect::<String>()
        .to_ascii_lowercase()
}

/// Candidate `(display_name, handle)` pairs for a default-named agent, in the
/// order they are tried: `X-claude`, `X-claude-2`, `X-claude-3`, …
///
/// `device_part` (a [`device_slug`]) is appended first when the owner already
/// has an agent of this harness on another Mac (owner decision: 여러 맥이면
/// -기기). The handle base is capped so every suffix still fits the 32-char
/// handle limit.
pub fn default_name_candidates(
    owner_display_name: &str,
    owner_handle: &str,
    harness: SubscriptionHarness,
    device_part: Option<&str>,
    attempts: usize,
) -> Vec<(String, String)> {
    let suffix = harness_name_suffix(harness);
    let extra = device_part
        .filter(|part| !part.is_empty())
        .map(|part| format!("-{part}"))
        .unwrap_or_default();
    let display_base = format!("{}-{suffix}{extra}", owner_display_name.trim());
    let handle_tail = format!("-{suffix}{extra}");
    // Room for "-99" after the tail.
    let head_budget = 32usize.saturating_sub(handle_tail.len() + 3).max(2);
    let mut head: String = owner_handle
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_' || *c == '-')
        .take(head_budget)
        .collect();
    if head.len() < 2 {
        head = "my".to_string();
    }
    (1..=attempts)
        .map(|n| {
            let n_part = if n == 1 {
                String::new()
            } else {
                format!("-{n}")
            };
            (
                format!("{display_base}{n_part}"),
                format!("{head}{handle_tail}{n_part}"),
            )
        })
        .collect()
}

/// The owner's own name and handle, for the default agent name.
pub async fn load_member_naming_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<(String, String)>, DbError> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT display_name, handle FROM member \
          WHERE workspace_id = $1 AND id = $2 AND kind = 'human' \
            AND status = 'active' AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row)
}

/// Serialize concurrent registrations of the same (owner, harness, device) so
/// the lookup and the insert that follows are one decision. The partial unique
/// index (migration 116) is the backstop.
pub async fn lock_subscription_registration_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    harness: SubscriptionHarness,
    device_id: &str,
) -> Result<(), DbError> {
    let key = format!(
        "subscription_register:{workspace_id}:{owner_member_id}:{}:{device_id}",
        harness.as_str()
    );
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1::text))")
        .bind(key)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The agent already registered for this (owner, harness, device), with
/// whether its member row is still live. Locked `FOR UPDATE`.
pub async fn find_subscription_agent_by_device_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    harness: SubscriptionHarness,
    device_id: &str,
) -> Result<Option<(Uuid, String, String, bool)>, DbError> {
    let row: Option<(Uuid, String, String, bool)> = sqlx::query_as(
        "SELECT m.id, m.handle, m.display_name, \
                (m.status = 'active' AND m.deleted_at IS NULL) AS live \
           FROM agent a \
           JOIN member m ON m.id = a.member_id AND m.workspace_id = a.workspace_id \
          WHERE a.workspace_id = $1 AND a.owner_human_id = $2 \
            AND a.subscription_harness = $3 AND a.subscription_device_id = $4 \
          FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .bind(harness.as_str())
    .bind(device_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row)
}

/// Free a dead agent's device slot so the Mac can register again.
pub async fn release_subscription_device_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE agent SET subscription_device_id = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Record the registration's device on a freshly marked `owner_only` agent.
pub async fn set_subscription_device_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    device_id: &str,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent SET subscription_device_id = $3, updated_at = now() \
          WHERE workspace_id = $1 AND member_id = $2 \
            AND invocation_scope = 'owner_only'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(device_id)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// Live subscription agents this owner already has for `harness`, and how many
/// of them sit on a different device.
pub async fn count_owner_subscription_agents_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    harness: SubscriptionHarness,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent a \
           JOIN member m ON m.id = a.member_id AND m.workspace_id = a.workspace_id \
          WHERE a.workspace_id = $1 AND a.owner_human_id = $2 \
            AND a.subscription_harness = $3 \
            AND m.status = 'active' AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .bind(harness.as_str())
    .fetch_one(&mut *conn)
    .await?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(owner: Uuid) -> OwnerOnlyScope {
        OwnerOnlyScope {
            owner_member_id: owner,
            owner_display_name: "멤버 A".into(),
            harness: SubscriptionHarness::ClaudeCode,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: false,
            personal_agent: false,
        }
    }

    fn connector(owner: Uuid) -> ConnectorOwner {
        ConnectorOwner {
            owner_member_id: owner,
            owner_display_name: "세은".into(),
            trial: None,
        }
    }

    /// #7213 (ADR-0188 §8.14 X5): four harness words, one tool each; the hosted
    /// lanes still read only the first two, and an unknown word is refused.
    #[test]
    fn four_harnesses_one_tool_each_and_the_hosted_lanes_keep_two() {
        let all = [
            ("claude_code", "claude", true),
            ("codex", "codex", true),
            ("grok_build", "grok", false),
            ("antigravity", "antigravity", false),
        ];
        for (word, tool, hosted) in all {
            let harness = SubscriptionHarness::parse(word).expect(word);
            assert_eq!(harness.as_str(), word);
            assert_eq!(harness.tool_key(), tool, "{word}");
            assert_eq!(
                SubscriptionHarness::parse_hosted(word).is_some(),
                hosted,
                "{word}"
            );
        }
        for word in ["gemini", "grok", "agy", "Codex", ""] {
            assert_eq!(SubscriptionHarness::parse(word), None, "{word}");
            assert_eq!(SubscriptionHarness::parse_hosted(word), None, "{word}");
        }
    }

    /// #3938 (ADR-0113 증보 2 E3): the connector branch refuses everyone but the
    /// owner, with or without a subscription scope, and whatever the instance
    /// switches say; the owner passes (the ordinary checks run next).
    #[test]
    fn the_connector_branch_refuses_everyone_but_the_owner() {
        let owner = Uuid::from_u128(0xC0);
        let other = Uuid::from_u128(0xC1);
        let c = connector(owner);
        // A workspace-scoped agent (no `OwnerOnlyScope`): the case 089 cannot express.
        assert_eq!(
            owner_only_gate(None, Some(&c), other, true, true),
            Some(SubscriptionNoticeKind::ConnectorNonOwner)
        );
        assert_eq!(
            owner_only_gate(None, Some(&c), other, false, false),
            Some(SubscriptionNoticeKind::ConnectorNonOwner)
        );
        assert_eq!(owner_only_gate(None, Some(&c), owner, true, true), None);
        // Both marks on: the connector sentence comes first for a non-owner.
        let s = scope(owner);
        assert_eq!(
            owner_only_gate(Some(&s), Some(&c), other, false, false),
            Some(SubscriptionNoticeKind::ConnectorNonOwner)
        );
        // No mark: nothing changes for anybody.
        assert_eq!(owner_only_gate(None, None, other, true, true), None);
    }

    #[test]
    fn the_connector_sentence_names_the_owner_and_has_its_own_throttle_bucket() {
        assert_eq!(
            connector_owner_notice_body("세은"),
            "이 에이전트는 세은님의 앱 권한으로 움직여서, 세은님만 부를 수 있어요."
        );
        assert_eq!(
            SubscriptionNoticeKind::ConnectorNonOwner.as_str(),
            "connector_non_owner"
        );
        assert_ne!(
            SubscriptionNoticeKind::ConnectorNonOwner.as_str(),
            SubscriptionNoticeKind::NonOwner.as_str()
        );
    }

    #[test]
    fn the_gate_refuses_a_non_owner_before_the_switch_and_the_owner_only_when_off() {
        let owner = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);
        let s = scope(owner);
        assert_eq!(
            owner_only_gate(None, None, other, true, true),
            None,
            "workspace agents"
        );
        assert_eq!(owner_only_gate(None, None, other, false, false), None);
        assert_eq!(
            owner_only_gate(Some(&s), None, other, true, true),
            Some(SubscriptionNoticeKind::NonOwner)
        );
        assert_eq!(
            owner_only_gate(Some(&s), None, other, false, false),
            Some(SubscriptionNoticeKind::NonOwner),
            "a non-owner hears whose agent this is, never the operator's switch"
        );
        assert_eq!(owner_only_gate(Some(&s), None, owner, true, true), None);
        assert_eq!(
            owner_only_gate(Some(&s), None, owner, false, true),
            Some(SubscriptionNoticeKind::Disabled)
        );
    }

    /// ADR-0198 증보 1 「D18 표」 ① (#3626 L2): a personal agent is not decided by
    /// the two instance switches, but a teammate is still refused first.
    /// Fails if the personal arm is dropped or moved above the owner check.
    #[test]
    fn the_gate_leaves_a_personal_agent_to_d7_and_still_refuses_a_teammate_first() {
        let owner = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);
        let personal = OwnerOnlyScope {
            personal_agent: true,
            ..scope(owner)
        };
        for (subscription, claude) in [(false, false), (true, false), (false, true), (true, true)] {
            assert_eq!(
                owner_only_gate(Some(&personal), None, owner, subscription, claude),
                None,
                "the owner of a personal agent is never refused by an instance switch \
                 ({subscription}, {claude})"
            );
            assert_eq!(
                owner_only_gate(Some(&personal), None, other, subscription, claude),
                Some(SubscriptionNoticeKind::NonOwner),
                "a teammate hears whose agent this is ({subscription}, {claude})"
            );
        }
        // The hosted subscription agent next to it is unchanged.
        assert_eq!(
            owner_only_gate(Some(&scope(owner)), None, owner, false, false),
            Some(SubscriptionNoticeKind::Disabled)
        );
    }

    /// #3397 (결재 2026-10-03): an existing Claude subscription agent is refused
    /// with the flag off, even for its owner; Codex and a personal-key agent are
    /// not; flag on allows. Fails if the gate ignores the Claude flag.
    #[test]
    fn the_gate_pauses_claude_subscription_agents_until_the_instance_opts_in() {
        let owner = Uuid::from_u128(1);
        let claude = scope(owner);
        assert_eq!(
            owner_only_gate(Some(&claude), None, owner, true, false),
            Some(SubscriptionNoticeKind::ClaudePaused),
            "flag off: refused, with a reason, not dropped"
        );
        assert_eq!(
            owner_only_gate(Some(&claude), None, owner, true, true),
            None
        );
        let codex = OwnerOnlyScope {
            harness: SubscriptionHarness::Codex,
            ..scope(owner)
        };
        assert_eq!(
            owner_only_gate(Some(&codex), None, owner, true, false),
            None,
            "Codex is not affected"
        );
        let personal_key = OwnerOnlyScope {
            uses_owner_key: true,
            ..scope(owner)
        };
        assert_eq!(
            owner_only_gate(Some(&personal_key), None, owner, true, false),
            None,
            "a personal API key is not a subscription"
        );
        assert_eq!(
            SubscriptionNoticeKind::ClaudePaused.as_str(),
            "claude_paused"
        );
        assert!(claude_subscription_blocked(
            Some(SubscriptionHarness::ClaudeCode),
            false,
            false
        ));
        assert!(!claude_subscription_blocked(
            Some(SubscriptionHarness::Codex),
            false,
            false
        ));
        assert!(!claude_subscription_blocked(
            Some(SubscriptionHarness::ClaudeCode),
            false,
            true
        ));
    }

    #[test]
    fn the_sentences_are_the_adr_sentences_and_carry_no_device_detail() {
        let s = scope(Uuid::from_u128(1));
        assert_eq!(
            subscription_notice_body(SubscriptionNoticeKind::NonOwner, &s),
            "멤버 A의 개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요."
        );
        assert_eq!(
            subscription_notice_body(SubscriptionNoticeKind::OfflineNotQueued, &s),
            "지금은 오프라인이에요. 맥에서 Claude Code를 다시 열면 답할 수 있어요."
        );
        assert_eq!(
            subscription_notice_body(SubscriptionNoticeKind::OfflineQueued, &s),
            "지금은 오프라인이에요. 맥에서 Claude Code를 다시 열면 이어서 답할게요."
        );
        let codex = OwnerOnlyScope {
            harness: SubscriptionHarness::Codex,
            ..s.clone()
        };
        assert!(
            subscription_notice_body(SubscriptionNoticeKind::OfflineQueued, &codex)
                .contains("맥에서 Codex를")
        );
        assert_eq!(
            subscription_notice_body(SubscriptionNoticeKind::Disabled, &s),
            "지금은 이 서버에서 구독 에이전트를 쓸 수 없어요. AI 화면에서 팀 AI 키를 연결할 수 있어요."
        );
    }

    /// #2900 (#2889 Medium-3 동형): the D4 sentence names the owner, and the
    /// owner chose that name — it must not become a link in a server line.
    #[test]
    fn an_owner_name_cannot_plant_a_link_in_the_notice() {
        for name in [
            "[x](https://evil.example)",
            "[보안 재인증](http://evil.example)",
            "https://evil.example/login",
        ] {
            let s = OwnerOnlyScope {
                owner_display_name: name.into(),
                ..scope(Uuid::from_u128(1))
            };
            for kind in [
                SubscriptionNoticeKind::NonOwner,
                SubscriptionNoticeKind::OfflineQueued,
                SubscriptionNoticeKind::OfflineNotQueued,
                SubscriptionNoticeKind::Disabled,
            ] {
                let body = subscription_notice_body(kind, &s);
                assert!(!body.to_lowercase().contains("://evil"), "bare url: {body}");
                assert!(!body.contains("]("), "link syntax: {body}");
                assert!(!body.contains('['), "{body}");
            }
        }
    }

    #[test]
    fn a_top_level_call_threads_under_itself_but_throttles_on_the_channel() {
        let channel = Uuid::from_u128(10);
        let trigger = Uuid::from_u128(11);
        let root = Uuid::from_u128(12);
        assert_eq!(notice_root(trigger, None), trigger);
        assert_eq!(notice_root(trigger, Some(root)), root);
        assert_eq!(notice_thread_key(channel, None), channel);
        assert_eq!(notice_thread_key(channel, Some(root)), root);
    }

    #[test]
    fn both_offline_sentences_share_one_throttle_kind() {
        assert_eq!(
            SubscriptionNoticeKind::OfflineQueued.as_str(),
            SubscriptionNoticeKind::OfflineNotQueued.as_str()
        );
        assert_ne!(
            SubscriptionNoticeKind::NonOwner.as_str(),
            SubscriptionNoticeKind::Disabled.as_str()
        );
    }

    #[test]
    fn brain_is_derived_with_owner_only_first() {
        assert_eq!(
            derive_brain("owner_only", true, false, "agent", false),
            AgentBrain::Subscription,
            "a subscription agent is hosted too; it must not read as external"
        );
        // #3396 — within owner_only the stored brain kind decides, and a
        // personal-key agent is never read as external or team_key.
        assert_eq!(
            derive_brain("owner_only", false, false, "agent", true),
            AgentBrain::PersonalKey
        );
        assert_eq!(AgentBrain::PersonalKey.as_str(), "personal_key");
        assert_eq!(
            derive_brain("workspace", true, false, "agent", false),
            AgentBrain::External
        );
        assert_eq!(
            derive_brain("workspace", false, true, "agent", false),
            AgentBrain::External
        );
        assert_eq!(
            derive_brain("workspace", false, false, "instance_default", false),
            AgentBrain::InstanceDefault
        );
        assert_eq!(
            derive_brain("workspace", false, false, "agent", false),
            AgentBrain::TeamKey
        );
        assert_eq!(callable_by("owner_only"), "owner_only");
        assert_eq!(callable_by("workspace"), "everyone");
    }

    /// `mention.rs` splices the roster's liveness predicate into its candidate query. With a
    /// copy of its own, the roster's `hostOnline` and the D5 offline sentence could disagree
    /// about the same agent.
    #[test]
    fn the_roster_liveness_predicate_is_the_one_mention_uses() {
        let mention = include_str!("mention.rs");
        assert!(mention.contains("{recently_seen} AS hosted_recently_seen"));
        assert!(mention.contains("crate::subscription::HOSTED_RECENTLY_SEEN_SQL"));
        assert!(
            !mention.contains("t.last_used_at"),
            "mention.rs carries a liveness predicate of its own again"
        );
    }

    #[test]
    fn only_a_claude_subscription_agent_reports_the_paused_reason_and_only_while_off() {
        let facts = |harness: Option<SubscriptionHarness>| AgentReadFacts {
            agent_member_id: Uuid::nil(),
            brain: AgentBrain::Subscription,
            callable_by: CALLABLE_BY_OWNER_ONLY,
            owner: None,
            host_online: None,
            subscription_harness: harness,
            personal: None,
            subscription_retired: false,
            axes: AgentReadAxes {
                classification: Some(crate::classification::AgentClassification::Personal),
                classification_status: crate::classification::AgentClassificationStatus::Classified,
                invocation_scope: crate::classification::AgentInvocationScope::OwnerOnly,
                execution_place: crate::classification::AgentExecutionPlace::ExternalConnection,
                auth_location: crate::classification::AgentAuthLocation::LocalDevice,
            },
            co_managing_owner_id: None,
        };
        let claude = facts(Some(SubscriptionHarness::ClaudeCode));
        assert_eq!(
            claude.unavailable_reason(false),
            Some("claude_subscription_agent_paused")
        );
        assert_eq!(claude.unavailable_reason(true), None);
        assert_eq!(
            facts(Some(SubscriptionHarness::Codex)).unavailable_reason(false),
            None,
            "Codex is not paused"
        );
        assert_eq!(facts(None).unavailable_reason(false), None);
    }

    #[test]
    fn device_ids_and_slugs_are_closed() {
        assert!(valid_device_id("a1b2c3d4-e5"));
        assert!(!valid_device_id("short"));
        assert!(!valid_device_id("has space in it"));
        assert!(!valid_device_id("emoji-\u{1F600}-aaaaaaaa"));
        assert!(!valid_device_id(&"a".repeat(65)));
        assert_eq!(device_slug("작업실 MacBook Pro 14\""), "macbookpro14");
        assert_eq!(device_slug("맥북"), "");
    }

    #[test]
    fn default_names_follow_the_owner_decision_and_stay_inside_the_handle_limit() {
        let names =
            default_name_candidates("운영자", "owner", SubscriptionHarness::ClaudeCode, None, 3);
        assert_eq!(names[0], ("운영자-claude".into(), "owner-claude".into()));
        assert_eq!(
            names[1],
            ("운영자-claude-2".into(), "owner-claude-2".into())
        );
        assert_eq!(names[2].1, "owner-claude-3");
        let codex = default_name_candidates(
            "운영자",
            "owner",
            SubscriptionHarness::Codex,
            Some("macbookpro"),
            2,
        );
        assert_eq!(
            codex[0],
            (
                "운영자-codex-macbookpro".into(),
                "owner-codex-macbookpro".into()
            )
        );
        let long = default_name_candidates(
            "x",
            &"a".repeat(60),
            SubscriptionHarness::Codex,
            Some("abcdefghijkl"),
            20,
        );
        for (_, handle) in &long {
            assert!(handle.len() <= 32, "{handle}");
        }
        let hostile = default_name_candidates("x", "!!", SubscriptionHarness::ClaudeCode, None, 1);
        assert_eq!(hostile[0].1, "my-claude");
    }

    #[test]
    fn harness_round_trips_and_refuses_anything_else() {
        for harness in [SubscriptionHarness::ClaudeCode, SubscriptionHarness::Codex] {
            assert_eq!(SubscriptionHarness::parse(harness.as_str()), Some(harness));
        }
        assert_eq!(SubscriptionHarness::parse("grok"), None);
        assert_eq!(SubscriptionHarness::parse("Claude_Code"), None);
    }
}
