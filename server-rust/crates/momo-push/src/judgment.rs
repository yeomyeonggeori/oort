//! ADR-0204 addendum 6 D6-5 exception: approval-settlement candidates read
//! `source`, then use only the requester arm, at judgment time. Their category
//! is mention and their dispatch key differs from the original approval push.
//! Rollout: deploy the notifier before or together with the server, so an
//! already-settled approval is not pushed to deciders a second time.
//! Judgment v0 — **the** single place notification judgment lives (ux-bible P9).
//!
//! Port of `NotifierService.judgeTargets` / `unreadBadge`
//! (`NotifierService.swift:324-478`).
//!
//! The 011 trigger is deliberately unconditional: it records that activity
//! happened, never who should hear about it. Deciding *who* is this module's
//! job and nowhere else's — that separation is the Slack activity/delivery
//! lesson ADR-0120 D3 encodes.
//!
//! ## What is decided here
//!
//! * **DM** — every message in a `dm` channel notifies the other active members.
//! * **Mention** — from `message.props.mention_member_ids`, the server-recomputed
//!   projection persisted at insert time. Judgment **never re-parses the body**;
//!   it never even reads it.
//! * **Approval request** — an `approval_request` message notifies the humans
//!   who **may approve it**, excluding the requesting agent: active human members
//!   of its channel that the decision route would let through (ADR-0204 D7; the
//!   rule is read through [`crate::approvers::may_approve_in_tx`], which asks the
//!   same functions the route asks). Everyone else in the channel sees the card
//!   and hears nothing. A card with no `approval` row (a message that merely has
//!   the type) has nobody to ask and pushes nobody — the relay would refuse the
//!   dispatch anyway, since an approval category must name its approval.
//! * **Resume offer** — the owning member of the orphaned session.
//! * **Work complete (`work_session_idle`, ADR-0120 부록 A, #3341)** — only the
//!   member who started the session, only when the turn ran at least
//!   [`WORK_COMPLETE_MIN_RAN_MS`], only once per turn, only when they have not
//!   just been reading that channel ([`WORK_COMPLETE_FOREGROUND_WINDOW_SECS`]),
//!   and only while `notification_rule.work_complete_push` is on. An idle card
//!   that fails any of these selects NO reason — it must never fall through to
//!   `dm`, which would push the card's own text to a DM peer.
//! * **Work run done (`work_run_done`, ADR-0162 증보 3 D14, #3517)** — the final
//!   answer a hosted agent posts when its `type=work` run ends is the push
//!   candidate (one message per run: `client_msg_id = run_id`). Only the person
//!   who asked for the run (the actor of the run's `agent.work.queued` audit row —
//!   `agent_run` has no requester column; no row, no push), only when the run
//!   ended `succeeded`/`failed`/`timed_out` and ran at least
//!   [`WORK_COMPLETE_MIN_RAN_MS`], only when they have not just been reading that
//!   channel (same A-8 window as the idle card) and only while
//!   `notification_rule.work_complete_push` is on. A cancelled run posts no
//!   answer, so it has no candidate at all. For the requester, a run answer that
//!   fails any of these selects NO reason — like the idle card it must not fall
//!   through to `dm`, so turning the switch off really silences it. Everyone else
//!   in the channel is judged as for any message.
//! * **Work permission request (`work_permission`, ADR-0188 D5·D8, #5340)** — a member host's ACP
//!   permission request is recorded in the session's thread as a System message
//!   (`props.kind = work_session_event`, `props.event_type = approval.requested`) and is always
//!   pushed — to the one person who can decide it: the session's owner, who is the host's owner
//!   (ADR-0188 D3; the decision route's own two conditions), and nobody else. Not the room's other
//!   humans, and not through the `dm` arm: a request that fails any condition below selects NO
//!   reason, so a DM never turns it into a plain DM push. The owner is a recipient even when they
//!   wrote the event (the session speaks as the owner unless a personal agent was called), which is
//!   why the author exemption of the recipients join covers this one event and no other session
//!   event. The conditions: a System message written by the session's owner or its persona; the
//!   session is still `running`, on a host that is the owner's own and not revoked; the request
//!   offers an `allow_once`/`reject_once` option (the only ones the bridge records,
//!   `momo_t3::work_permission::bridgeable_options`); and it is younger than its own deadline
//!   ([`WORK_PERMISSION_PUSH_WINDOW_SECS`]). The wire reason is `approval_request` and the category
//!   `momo.approval.open` (「열어서 결정」: no lock-screen allow, the app opens on the request, D5), so
//!   no app, relay or NSE needs a new word. `approval_id` is the request's own id — the host-issued
//!   `event_id` that the decision route and the owner-only preview are keyed by; `thread_id` is the
//!   session's root and `message_id` the event, so a tap can find the session and the request
//!   with ids alone. Nothing of the request's content is read: the option **kinds** only (a JSON-path
//!   existence test), never their names, the tool's title or the preview — those are the owner's to
//!   read in the app. The member's own switches apply as for any approval (ADR-0206 D5): the
//!   `approval` phone switch off, DND and a channel mute each suppress it, and it is not delayed or
//!   held back by the reading windows the work-complete pushes have. It reads only tables the
//!   notifier role already reads (`work_session`, `work_host`, `message`): the request's pending
//!   status is not read from `work_permission_request`, so a request that was already decided or
//!   cancelled before the candidate is judged can still push (the window above bounds that to the
//!   request's deadline, and the app's card is the authority on what is still open).
//! * **A work session stopped (`work_session_notice`, #5594, ADR-0188 D7·D8, ADR-0220 P2 ③·④)** — the
//!   server's own System line in a session's thread: the Mac went quiet (`host_lost`), the Mac ended the
//!   session with an error (`failed`), a permission request passed its deadline unanswered
//!   (`permission_expired`), or the Mac refused to start the work (`spawn_refused`). The arm **claims the
//!   message for everyone** (a DM peer never falls through to `dm`) and selects at most one person: the
//!   session's owner, re-checked against `work_session` (owner = `props.owner_member_id` = the session's
//!   member, the line in the session's channel and thread, written by the owner or the session's persona).
//!   A `host_lost` line of a session that had no turn running (`was_running: false`) pushes nobody
//!   (ADR-0220 P5: a Mac that sleeps with finished sessions is one cause, not a burst of pushes).
//!   A resumable `host_lost` is the existing `resume_offer` reason (always sent, ADR-0206 D5 table
//!   「이어받기」: the host-death path ADR-0120 A-4 names). `failed`, `permission_expired` and a host loss
//!   the member's policy ended are the `work_notice` arm — wire `mention`, kind `agentAnswer`, the reason
//!   and switch ADR-0204 D8 gives the server-written expiry and stall notices — not sent while the owner
//!   is reading the channel (the same 30 s window, ADR-0188 D8 「완료·실패: 활동 중이 아닐 때만」). A
//!   `spawn_refused` line pushes nobody. The owner is a recipient even when they wrote the line.
//! * **An agent's answer to you (ADR-0204 D8, #3929)** — a run's closing line pushes
//!   the person whose message the run answered: the final answer, the approval-expiry
//!   result, the stall notice. "Answers" is a fact the line carries — `reply_to_id`
//!   (the final answer, ADR-0148 rule 6) or `props.answers_message_id`
//!   ([`momo_agent::PROP_ANSWERS_MESSAGE_ID`], the two lines a sweep writes) — and the
//!   asker is the author of the message it names, in the same channel. Only an
//!   **agent's** line that belongs to a **run** counts: a work-session card quotes the
//!   owner's message too, but it has no run, and tool lines, rejection lines and
//!   notices carry neither marker. The wire reason is the existing `mention`; the
//!   asker is not pushed while they are reading the channel (the same 30 s
//!   [`WORK_COMPLETE_FOREGROUND_WINDOW_SECS`] as the work reasons). In a DM the `dm`
//!   arm has already answered, with its old rules: this arm is for everywhere else.
//!
//!   Everything else about the asker is the ordinary rules of a `mention`: a muted
//!   channel silences it unless the asker kept 「멘션은 예외」, DND silences it, and a
//!   person who left the channel is not a recipient at all (`left_at IS NULL` in the
//!   recipients join). A *failed* run's closing line is an answer like any other — the
//!   asker hears that it failed. A `type=work` run's requester is not this arm's
//!   business: `work_run_done` sits above it, and a work run raised from the work
//!   surface has no trigger message for the sweeps to point at, so its expiry and
//!   stall lines carry no marker. An agent can name any message of the room in
//!   `reply_to_id` when it sends over REST or the Agent Port (ADR-0148's quote); that
//!   is no more reach than its `@mention` already has, and the line must still belong
//!   to a run. Those REST sends (`send_message_with_mentions_in_tx`) record the quoted
//!   author as *mentioned*, so they are judged by the explicit-mention arm above — with
//!   no reading window — and never reach this one: only the worker's and the gateway's
//!   sends (`send_message_in_tx`, which records no mentions) do. The two paths differ
//!   in the window because ADR-0120 gives mentions none and D8 gives answers one.
//!
//!   **A streamed answer is judged when it closes (ADR-0204 증보 1 D8-a, #3987).** The
//!   in-process worker (`MessageStream`) writes one answer in two steps: the opening
//!   slice is the INSERT — which the 011 trigger turns into a candidate — and
//!   `commit_turn`'s closing slice is an UPDATE. A line that is still streaming
//!   (`momo.stream.streaming = true`) is therefore **held** by this arm: it has no
//!   answer yet, only the first words. So is one a retried turn froze between two attempts
//!   (`momo.stream.provisional = true`, written by the worker's between-attempts freeze): it
//!   reads `streaming: false, outcome: failed` like the end of a turn that really failed, but
//!   the turn expects to reopen it. The write that ends it enqueues the second
//!   candidate (`momo_messaging::stream_message_body_in_tx` →
//!   `momo_outbox::emit_stream_closed_push_candidate`), and this arm judges the finished
//!   answer then — with "reading" read at **judgment time** (`now()`), not at the opening
//!   slice (`created_at`), and without the `last_read_seq >= seq` shortcut: a cursor that
//!   reached the line when its first words arrived says they saw it begin, not that they
//!   are still there. So an asker who left during the stream is pushed once, at the
//!   close; one who was moving their cursor in the 30 s before it is not; and one who
//!   was away from the start gets one push, not an opening one and a closing one.
//!
//!   *Judgment time is when the notifier processes the candidate.* That is the moment of
//!   the close while the notifier keeps up (a second or two), and later by exactly its
//!   lag when it does not: the question the window asks is "are they looking at this
//!   channel right now?", and it is asked when the push would go out.
//!
//!   *What the cursor cannot tell, and the heartbeat that can* (ADR-0204 증보 3, #4018). A
//!   person's cursor — and `last_read_at` with it — moves only when `last_read_seq` does
//!   (`read_state.rs`), and a stream spends no `seq`. So an asker who watched a stream for
//!   longer than 30 s from a cursor that stood still looks, to the cursor alone, like one
//!   who left. A client with the channel on screen therefore beats
//!   `PUT .../channels/{ch}/viewing` (`channel_viewing.seen_at`), and this arm also reads
//!   that stamp inside the same window: a fresh beat means "looking", whatever the cursor
//!   says. The two signals OR together (either one inside the window suppresses the push),
//!   so a client that predates the heartbeat keeps today's cursor-only behaviour
//!   (`a_stream_watched_longer_than_the_window_from_a_standing_cursor_is_pushed_without_a_heartbeat`
//!   pins that edge; `..._is_not_pushed_while_the_heartbeat_is_fresh` pins the fix).
//!
//!   *Streams this arm does not judge at all.* A line that never streamed (the hosted
//!   gateway's `complete`, the team-AI helper's sends, both sweeps' lines, a worker turn
//!   that never opened a stream) is judged at its INSERT exactly as before — `created_at`,
//!   with the `seq` shortcut. REST streamers (prime/hermes) whose opening `POST` quotes the
//!   asker's message name that author as *mentioned*, so they are judged by the
//!   explicit-mention arm at their opening, as before; the close candidate finds that
//!   person's push already settled (`collapse_id`) and is skipped. One that quotes nobody has
//!   no asker for this arm. A stream that is never closed is never judged by this arm — a
//!   producer that died and whose run nobody closed, a close the domain refuses (the agent
//!   left the channel, the message was deleted), and a retried turn's freeze that no path
//!   ever ends — its job is never reclaimed, its run is parked on an approval that is then
//!   rejected, expires or is cancelled (those routes close no stream, an open one included),
//!   or a refused turn's run was cancelled before the refusal; and a close the worker
//!   attempts after its transaction and that fails (a database error) is only logged, as
//!   ADR-0155 chose for a best-effort close; the opening candidate has long been consumed,
//!   so there is nothing left to judge it.
//!
//!   Not settled here and left to the ADR's wording: a chat answer that arrives within 30 s
//!   of the asker's own question is "reading" even without streaming, because the question
//!   moved their cursor (ADR-0204 D8: 「30초 안에 움직였으면」).
//!
//!   *A provisional freeze is not a close.* `streaming: false` with `outcome: failed` is also
//!   how a turn that really failed ends, and a candidate judged inside a retried turn's freeze
//!   — the opening candidate when the notifier is a moment late, a judgment that was requeued
//!   — would push the asker the half answer, and spend the message's one push slot
//!   (`collapse_id` is per message) so the finished answer's push is skipped. The marker is
//!   what tells them apart: this arm holds a `provisional` block like an open stream, and the
//!   write that ends the turn (the retry's commit, or the terminal close when the retries
//!   never reopen the stream) enqueues the candidate that pushes.
//!
//!   *The close candidate re-judges the whole message*, not only this arm, against the
//!   ledgers as they are at that moment: the mute and DND rows, the asker's membership, a
//!   run's status. A person who muted the channel or left it between the opening and the
//!   close is judged as muted or gone; a hosted agent's `type=work` answer streamed over REST
//!   is also judged by `work_run_done` at its close, and can push its requester there if the
//!   run ended after the opening. The mentions recorded at the INSERT are not touched by the
//!   close.
//!
//!   *Roll-out.* A notifier that holds streaming lines depends on the producer that
//!   enqueues the closing candidate: ship the producers (server, agent-worker) first or
//!   together. The other order leaves a streamed answer held and never judged. An old
//!   notifier with the new producers is harmless: it holds no stream at all, so it judges
//!   the opening candidate when the stream opens, as before, and the closing candidate as
//!   one more opening — `collapse_id` keeps it to one push.
//! * **A quiet line (`props.announce: true`, ADR-0186 증보 v6 R-e · ADR-0204 증보 6 D6-5)** —
//!   the one line a channel's main stream may get when an approval's result is visible there
//!   (「채널에도 한 줄」). It pushes **nobody**, whoever it quotes or mentions: the person who asked
//!   already heard the result from the settlement candidate. The key is read as a JSON
//!   **boolean** `true` and nothing else — a client's props are strings, so `"true"` is an
//!   ordinary message — and it is a server-owned key that a REST send strips
//!   (`is_server_owned_props_key`). The check is first in the reason `CASE`, above every arm.
//! * **Huddle started (`huddle_start`, ADR-0206 증보 6 HN1–HN3, #2767)** — a channel or 1:1 DM
//!   huddle's start record message, identified **only** by the `huddle` row pointing at it
//!   (`huddle.record_message_id = message.id` in the same workspace and channel) — never by
//!   `type`/`props.kind` alone. The arm sits after quiet lines, work and approval arms and **before**
//!   `mention` and `dm`, claiming any record linked to a `huddle` row for everyone: if the huddle is
//!   still live (`ended_at IS NULL`) and `huddleStart.phone` is not `false`, the member gets
//!   `huddle_start` under `momo.message`; if the huddle has already ended or `huddleStart.phone` is
//!   `false`, it suppresses rather than falling through to `dm`. Starter exclusion, active/undeleted
//!   human membership, history floor (`membership.history_from_seq`), non-archived channel, DND and
//!   channel/DM mute (no mention exception) all apply; there is no 30 s viewing suppression and no
//!   desktop-activity delay.
//! * **A new reply in a thread you follow (ADR-0206 증보 1 F4, #4889 2단계)** — the seventh
//!   reason, `thread_reply`. The recipient is a human whose `thread_follow` row for the message's
//!   root is `auto` or `followed` (migration 164; a stopped follow and no row at all are the same
//!   silence). Only a finished `text` line of a non-DM thread counts: a still-streaming or
//!   provisional line is **held** like the answer arm holds it and judged again by the second
//!   candidate the close enqueues, and the reading window is the answer arm's (a `read_state` cursor
//!   or a `channel_viewing` beat inside 30 s — the thread panel has no presence signal of its own, so
//!   looking at the channel quiets its threads too). The replier is not a recipient (the same join
//!   that drops every author). It is the **last** arm: a mention, a DM or an agent's answer to the
//!   same person already claimed the message, so one message is one reason and one push, and a
//!   person who is both mentioned and a follower hears it once, as the `mention`. It has no way
//!   through a channel mute and none through DND — the `WHERE` below lets only `reason = 'mention'`
//!   past a mute — and the envelope's `thread_id` is the root, which is where a tap goes.
//!   `momo_notifier` reads `thread_follow` with SELECT only (migration 165).
//! * **Mute (ADR-0124)** — the per-channel `notification_pref` row suppresses
//!   every reason, mentions and approvals included. Read at judgment time; no
//!   cache.
//! * **DND / mention-exception (ADR-0124 증보 1)** — the per-member,
//!   workspace-global `notification_rule` row. `dnd` suppresses every reason for
//!   that member (it sits ABOVE channel mute — DND wins even over a mention
//!   exception). `mention_overrides_mute` lets a `reason='mention'` candidate
//!   through a channel this member muted, and only a mention: it modifies the
//!   018 mute, it does not undo it for DMs or approvals.
//! * **Pause expiry (ADR-0124 증보 2)** — `notification_rule.dnd_until`. A pause
//!   suppresses only while `dnd_until IS NULL OR dnd_until > now()`, compared
//!   HERE at judgment time. There is no sweeper: an expired pause row simply
//!   stops matching. Declared DND reaches this SQL only through that same
//!   column — the presence write sets the pause in its own transaction
//!   (「묶어」), so judgment still reads one ledger and never `member`.
//!
//! Reason precedence per member is the `CASE` arm order below: the three work
//! reasons (`resume_offer`, `work_session_idle`, `work_run_done` — each claims its
//! message for the one person it names, and the work notice beside them, #5594) > `work_permission` (the same: its message is claimed for
//! the session's owner) > `approval_request` > `mention` > `dm` > an
//! agent's answer to you > a reply in a thread you follow. The last two never outrank a
//! mention or a DM, and only a person nothing else selected reaches them, so one message
//! carries one reason.
//! Suppression precedence across the two ledgers
//! is `dnd > channel-mute(with mention exception) > deliver`, expressed by the
//! `WHERE` clause: absence of a `notification_rule` row is `dnd=false,
//! mention_overrides_mute=false`, which is the pre-증보 behaviour exactly.
//!
//! ## Kind switches (ADR-0206 D5, #4494 N3)
//!
//! A member's per-kind **phone** switches (`notification_rule.kinds`, and `work_complete_push` for
//! `workDone`) are part of the arm conditions. The statement tags every target with the arm it stood
//! on (`arm`) and [`decode_arm`] turns that into the wire reason and the [`NotificationKind`]. A missing
//! row or cell is on and **only a literal JSON `false` is off**, so no row is today's behavior and a
//! hand-edited `kinds` cannot silence a push by accident. Where a switched-off arm sends the message
//! depends on what the arm is *about*:
//!
//! * An arm about the **message's shape** — the three work reasons, `approval`, `work_permission`, and a
//!   DM channel's `dm` — claims the message whether or not its switch is on, and an off switch **suppresses**. It
//!   must never fall through to a weaker reason that would push the same card as something else: an
//!   approval card in an agent DM does not come back as a `dm` push, a work answer does not come back as
//!   a `dm`, and turning `dm` off silences the agent's answer in that DM too.
//! * An arm about **why this person**, which can coexist with other reasons for one message —
//!   `mentionHuman`, `mentionAgent`, `agentAnswer` — **falls through** to the next arm when off (so a
//!   person who turned `mentionHuman` off still hears a DM). `threadReply` is last: nowhere to fall to.
//!
//! ## What is *not* read
//!
//! `message.body` appears nowhere in these statements. A target carries ids,
//! enum labels and a count — nothing this module returns can carry prose.
//!
//! The one table read here that does hold prose is `approval`, and it is read
//! through a **projection** of its payload: only the keys the shared functions
//! read — the audience's (`action.id`, `action.pins`, `execution`, `origin`, and a bare
//! marker for whether `action.args.role` is `admin`; see
//! `momo_agent::decider`) and the open-in-app list's (`tool_call.name`, and a bare
//! marker for whether `action.args` is an object with an `avatar` or `displayName` key; see
//! `momo_agent::actions::decision_mode`) — never the card's argument values,
//! `arguments` or rationale. That is a boundary (the card's text does not enter this
//! process) and a bound (a model-sized tool input is not copied once per recipient
//! and device). `tests/judgment_projection.rs` fails if the statement reads a path of
//! the payload that nobody listed, or reaches the approval row any other way. The
//! projection and `decision_mode` must agree on every card (the decision route calls the
//! same function on the whole payload): the category test in `push_conformance_pg`
//! asserts it for each card of its table.

use std::collections::{HashMap, HashSet};

use momo_agent::actions::{decision_mode, DecisionMode};
use momo_agent::PROP_ANSWERS_MESSAGE_ID;
use momo_db::DbError;
use momo_messaging::{
    NotificationKind, DM_AGENT_MEMBERSHIP_SILENT_EVENTS, DM_SYSTEM_KIND_AGENT_MEMBERSHIP,
    GROUP_DM_SILENT_SYSTEM_KINDS, STREAM_PROPS_KEY,
};
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::approvers::{ApprovalCard, CardAudience};
use crate::dispatch::{category_for, PushCategory, PushReason};

/// A work turn must have run at least this long (ms) to earn a 「작업 끝남」 push
/// (최소 1분 이상 실행된 턴에만 완료 푸시 발송; ADR-0120 부록 A). Measured per turn at the
/// idle transition and stamped on the card as `props.ran_ms`.
pub const WORK_COMPLETE_MIN_RAN_MS: i64 = 60_000;

/// The "app is not in the foreground" heuristic (ADR-0120 부록 A-8). The server
/// has no foreground signal, so a person is treated as looking at the session
/// when their read cursor in its channel advanced within this many seconds
/// before the idle card, or already covers the card.
pub const WORK_COMPLETE_FOREGROUND_WINDOW_SECS: f64 = 30.0;

/// How long a permission request stays worth a push (seconds): the request's own deadline
/// (ADR-0188 D7 「짧은 TTL」, `momo_t3::work_permission::PERMISSION_REQUEST_TTL_SECONDS`, pinned
/// equal by `work_permission_push_conformance_pg`). A candidate judged later than this — the
/// notifier was down, or the candidate kept failing — is for a request the host has already
/// refused, so it wakes nobody.
pub const WORK_PERMISSION_PUSH_WINDOW_SECS: i64 = 600;

/// The arm label of a work-session permission request (ADR-0188 D5·D8, #5340): the same wire
/// reason and notification kind as an `approval`, but a different arm, because its person, its
/// category and its id are not an `approval` row's.
pub(crate) const WORK_PERMISSION_ARM: &str = "work_permission";

/// The arm label of a work session's failure notice (#5594, ADR-0220 P2 ④ 실패 · P3): a
/// `work_session_notice` line whose `code` is `failed` or `permission_expired` (or `host_lost` when
/// the member's policy ended the session rather than leaving it resumable), pushed to the session's
/// owner only. The wire reason is the existing `mention` and the kind `agentAnswer` — the reason and
/// switch ADR-0204 D8 already gives the server-written expiry and stall notices of a hosted run —
/// under the `momo.work` category (no reply button: a reply in the session's thread is not an
/// instruction). No relay, app or NSE change: no new word on the wire.
pub(crate) const WORK_NOTICE_ARM: &str = "work_notice";

/// One (member, active token) pair to notify, with the reason that selected it.
#[derive(Debug, Clone)]
pub struct JudgedTarget {
    pub member_id: Uuid,
    pub token_id: Uuid,
    pub device_id: Uuid,
    pub device_platform: String,
    pub apns_token: String,
    pub apns_env: String,
    pub apns_topic: String,
    pub reason: PushReason,
    /// The notification kind judgment tagged this target with (ADR-0206 D5) — the unit the member's
    /// kind switches and every later stage of the judgment (work hours, the phone delay, sender
    /// rules) speak. `None` only for `resume_offer`, which is not a switchable kind. It is **not** the
    /// wire reason: three kinds share `mention`, and `workDone` is two reasons.
    pub kind: Option<NotificationKind>,
    pub thread_id: Uuid,
    pub category: PushCategory,
    pub approval_id: Option<Uuid>,
}

/// Resolve who to notify for one committed message, and on which active tokens.
///
/// One statement against committed state. A member with no active token
/// contributes no row, so agents (which never have devices) drop out naturally
/// — and `mem.kind = 'human'` is a second, defensive filter against schema
/// drift (review #424 L1).
pub async fn judge_targets(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<JudgedTarget>, DbError> {
    judge_targets_for_source(conn, workspace_id, message_id, false, None).await
}

/// Consume the source of an id-only candidate. Keep the original message-only
/// entry point for callers judging an INSERT/stream-close candidate.
pub async fn judge_candidate_targets(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    candidate: &crate::PushCandidate,
) -> Result<Vec<JudgedTarget>, DbError> {
    judge_targets_for_source(
        conn,
        workspace_id,
        candidate.message_id,
        candidate.is_approval_settlement(),
        Some(candidate.channel_id),
    )
    .await
}

/// The judgment statement's `arm` labels — the kind-level answer of its `recipients` CASE — as the wire
/// reason and the notification kind they stand for (ADR-0206 D5). An arm is finer than a reason (three
/// arms are `mention`) and finer than a kind (two arms are `workDone`), which is why the statement says
/// *which arm* and this table says what that means, in one place:
///
/// | arm | reason | kind |
/// |---|---|---|
/// | `resume_offer` | `resume_offer` | — (always sent) |
/// | `work_session_idle`, `work_run_done` | the same | `workDone` |
/// | `approval` | `approval_request` | `approval` |
/// | `work_permission` | `approval_request` | `approval` (a work-session permission request, to the session's owner; ADR-0188 D5·D8) |
/// | `work_notice` | `mention` | `agentAnswer` (a work session's failure or expiry notice, to the session's owner; #5594) |
/// | `huddleStart` | `huddle_start` | `huddleStart` (a live huddle's start record linked by `huddle.record_message_id`; ADR-0206 증보 6) |
/// | `mentionHuman`, `mentionAgent` | `mention` | the same (by the author's kind) |
/// | `agentAnswer` | `mention` | `agentAnswer` (the agent's answer to you, and the settled-approval
/// notice to the person who asked) |
/// | `dm` | `dm` | `dm` |
/// | `threadReply` | `thread_reply` | `threadReply` |
///
/// Every arm the statement can produce must be a row here: an unknown label fails the decode, so a
/// candidate retries instead of a push silently vanishing. `tests/judgment_arms.rs` pins that the SQL
/// text and this table name the same set.
pub(crate) fn decode_arm(label: &str) -> Option<(PushReason, Option<NotificationKind>)> {
    Some(match label {
        "resume_offer" => (PushReason::ResumeOffer, None),
        WORK_NOTICE_ARM => (PushReason::Mention, Some(NotificationKind::AgentAnswer)),
        "work_session_idle" => (
            PushReason::WorkSessionIdle,
            Some(NotificationKind::WorkDone),
        ),
        "work_run_done" => (PushReason::WorkRunDone, Some(NotificationKind::WorkDone)),
        "approval" => (
            PushReason::ApprovalRequest,
            Some(NotificationKind::Approval),
        ),
        WORK_PERMISSION_ARM => (
            PushReason::ApprovalRequest,
            Some(NotificationKind::Approval),
        ),
        "huddleStart" => (PushReason::HuddleStart, Some(NotificationKind::HuddleStart)),
        "mentionHuman" => (PushReason::Mention, Some(NotificationKind::MentionHuman)),
        "mentionAgent" => (PushReason::Mention, Some(NotificationKind::MentionAgent)),
        "agentAnswer" => (PushReason::Mention, Some(NotificationKind::AgentAnswer)),
        "dm" => (PushReason::Dm, Some(NotificationKind::Dm)),
        "threadReply" => (PushReason::ThreadReply, Some(NotificationKind::ThreadReply)),
        _ => return None,
    })
}

/// 차단으로 빠지는 갈래예요(ADR-0241 D6): 부르기 · 답글 · 따라가는 스레드 · 허들 시작 · 1:1과 그룹의 글. 승인 · 업무 · 이어받기의 갈래는
/// 여기 없어요. 새 갈래를 만들면 어느 쪽인지 아래의 시험이 물어요.
pub(crate) const ARMS_A_BLOCK_SILENCES: [&str; 6] = [
    "huddleStart",
    "mentionHuman",
    "mentionAgent",
    "agentAnswer",
    "dm",
    "threadReply",
];

/// 받을 사람 가운데 이 글의 쪽을 차단한 사람이에요. 차단으로 빠질 수 있는 갈래에 선 사람만 한 번에 물어요.
async fn silenced_by_a_block_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    rows: &[sqlx::postgres::PgRow],
) -> Result<HashSet<Uuid>, DbError> {
    let mut asked: Vec<Uuid> = rows
        .iter()
        .filter(|row| ARMS_A_BLOCK_SILENCES.contains(&row.get::<&str, _>("arm")))
        .map(|row| row.get("member_id"))
        .collect();
    asked.dedup();
    if asked.is_empty() {
        return Ok(HashSet::new());
    }
    momo_db::member_block::who_keeps_away_from_message_in_tx(conn, workspace_id, &asked, message_id)
        .await
}

async fn judge_targets_for_source(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    approval_settled: bool,
    channel_id: Option<Uuid>,
) -> Result<Vec<JudgedTarget>, DbError> {
    let rows = sqlx::query(
        "WITH msg AS ( \
           SELECT m.id, m.channel_id, m.author_member_id, \
                  m.type::text AS message_type, \
                  COALESCE(m.props->'mention_member_ids', '[]'::jsonb) AS mention_ids, \
                  m.props->>'kind' AS props_kind, \
                  m.props->>'event' AS props_event, \
                  COALESCE(m.props->'announce' = 'true'::jsonb, false) AS announce, \
                  m.props#>>'{result,status}' AS result_status, \
                  m.props->>'owner_member_id' AS owner_member_id, \
                  m.props->>'session_id' AS session_id, \
                  m.props->>'event_type' AS event_type, \
                  m.props->>'code' AS notice_code, \
                  COALESCE(m.props->'resumable' = 'true'::jsonb, false) AS notice_resumable, \
                  COALESCE(m.props->'was_running' = 'true'::jsonb, false) AS notice_was_running, \
                  CASE WHEN m.props->>'event_id' \
                            ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' \
                       THEN (m.props->>'event_id')::uuid END AS event_id, \
                  m.props#>>'{event,work_session_id}' AS event_session_id, \
                  jsonb_path_exists(m.props, \
                    '$.event.options[*] ? (@.kind == \"allow_once\" || @.kind == \"reject_once\")') \
                    AS decidable, \
                  m.props->'turn_started_ms' AS turn_started_ms, \
                  CASE WHEN jsonb_typeof(m.props->'ran_ms') = 'number' \
                       THEN (m.props->>'ran_ms')::numeric END AS ran_ms, \
                  m.seq, \
                  m.run_id, \
                  m.client_msg_id, \
                  m.created_at, \
                  m.root_id, \
                  m.reply_to_id, \
                  (COALESCE((m.props->$6::text)->>'streaming', '') = 'true' \
                   OR COALESCE((m.props->$6::text)->>'provisional', '') = 'true') AS streaming, \
                  jsonb_exists(m.props, $6::text) AS streamed, \
                  CASE WHEN m.props->>$5::text \
                            ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' \
                       THEN (m.props->>$5::text)::uuid END AS answers_message_id, \
                  (SELECT au.kind::text FROM member au \
                    WHERE au.workspace_id = $1 AND au.id = m.author_member_id) AS author_kind, \
                  c.kind::text AS channel_kind, \
                  dm_is_group(c) AS is_group_dm, \
                  COALESCE(cs.last_readable_seq, 0) AS last_readable_seq, \
                  c.created_by AS channel_created_by \
             FROM message m \
             JOIN channel c \
               ON c.id = m.channel_id \
              AND c.workspace_id = $1 \
              AND c.archived_at IS NULL \
             LEFT JOIN channel_seq cs \
               ON cs.channel_id = c.id \
              AND cs.workspace_id = $1 \
            WHERE m.id = $2 \
              AND m.workspace_id = $1 AND ($8::uuid IS NULL OR m.channel_id = $8) \
              AND m.state <> 'deleted' \
         ), \
         card AS ( \
           SELECT a.id, a.run_id, a.requested_by, a.decided_by, a.status, a.expires_at, a.action_type, \
                  jsonb_build_object( \
                  'action', jsonb_build_object( \
                              'id', a.payload#>'{action,id}', \
                              'pins', a.payload#>'{action,pins}', \
                              'args', CASE \
                                WHEN jsonb_typeof(a.payload#>'{action,args}') = 'object' \
                                  THEN jsonb_strip_nulls(jsonb_build_object( \
                                    'avatar', CASE WHEN jsonb_exists(a.payload#>'{action,args}', 'avatar') THEN true END, \
                                    'displayName', CASE WHEN jsonb_exists(a.payload#>'{action,args}', 'displayName') THEN true END, \
                                    'pluginId', a.payload#>'{action,args,pluginId}', \
                                    'role', CASE WHEN a.payload#>>'{action,args,role}' = 'admin' THEN 'admin' END)) \
                                ELSE '{}'::jsonb END), \
                  'tool_call', jsonb_build_object('name', a.payload#>'{tool_call,name}'), \
                  'execution', a.payload->'execution', \
                  'initiative', jsonb_build_object('connection_id', a.payload#>'{initiative,connection_id}'), \
                  'origin', a.payload->'origin') AS approval_payload \
             FROM msg \
             JOIN approval a ON a.workspace_id = $1 AND a.request_message_id = msg.id \
                            AND a.channel_id = msg.channel_id \
         ), \
         wrun AS ( \
           SELECT r.id AS run_id, \
                  CASE WHEN r.started_at IS NOT NULL AND r.finished_at IS NOT NULL \
                       THEN extract(epoch FROM (r.finished_at - r.started_at)) * 1000 \
                  END AS ran_ms, \
                  (SELECT a.actor_member_id FROM audit_log a \
                    WHERE a.workspace_id = $1 AND a.run_id = r.id \
                      AND a.action = 'agent.work.queued' \
                    ORDER BY a.created_at, a.id LIMIT 1) AS requester_id \
             FROM agent_run r \
             JOIN msg ON r.id = msg.run_id AND r.agent_member_id = msg.author_member_id \
                     AND msg.client_msg_id = r.id \
            WHERE r.workspace_id = $1 \
              AND r.input->>'type' = 'work' \
              AND r.status IN ('succeeded', 'failed', 'timed_out') \
              AND EXISTS ( \
                SELECT 1 FROM hosted_agent_connection hc \
                 WHERE hc.workspace_id = $1 AND hc.agent_member_id = r.agent_member_id) \
         ), \
         asked AS ( \
           SELECT t.author_member_id AS asker_id \
             FROM msg \
             JOIN message t \
               ON t.workspace_id = $1 \
              AND t.channel_id = msg.channel_id \
              AND t.id = COALESCE(msg.reply_to_id, msg.answers_message_id) \
            WHERE msg.author_kind = 'agent' \
              AND msg.run_id IS NOT NULL \
         ), \
         settled AS ( \
           SELECT trigger.author_member_id AS requester_id, a.decided_by \
             FROM msg \
             JOIN card a ON a.run_id = msg.run_id AND a.requested_by = msg.author_member_id \
             JOIN agent_run run ON run.workspace_id = $1 AND run.id = a.run_id \
             JOIN message trigger ON trigger.workspace_id = $1 \
                                 AND trigger.channel_id = msg.channel_id \
                                 AND trigger.id = run.trigger_message_id \
            WHERE $7::boolean AND msg.message_type = 'approval_request' \
              AND msg.author_kind = 'agent' \
              AND (a.status IN ('rejected', 'expired') \
                   OR (a.status = 'approved' AND a.action_type = 'workspace_action' \
                       AND msg.result_status = 'executed')) \
         ), \
         huddle_rec AS ( \
           SELECT h.ended_at IS NULL AS live \
             FROM msg \
             JOIN huddle h \
               ON h.workspace_id = $1 \
              AND h.channel_id = msg.channel_id \
              AND h.record_message_id = msg.id \
         ), \
         recipients AS ( \
           SELECT ms.member_id, \
                  CASE \
                    WHEN (SELECT announce FROM msg) THEN NULL \
                    WHEN $7::boolean THEN \
                      CASE WHEN mem.id = (SELECT requester_id FROM settled) \
                             AND mem.id IS DISTINCT FROM (SELECT decided_by FROM settled) \
                             AND NOT EXISTS ( \
                               SELECT 1 FROM read_state seen \
                                WHERE seen.workspace_id = $1 \
                                  AND seen.channel_id = (SELECT channel_id FROM msg) \
                                  AND seen.member_id = mem.id \
                                  AND seen.last_read_at >= now() \
                                      - make_interval(secs => $4::double precision)) \
                             AND NOT EXISTS ( \
                               SELECT 1 FROM channel_viewing viewing \
                                WHERE viewing.workspace_id = $1 \
                                  AND viewing.channel_id = (SELECT channel_id FROM msg) \
                                  AND viewing.member_id = mem.id \
                                  AND viewing.seen_at >= now() \
                                      - make_interval(secs => $4::double precision)) \
                             AND nr0.kinds->'agentAnswer'->'phone' IS DISTINCT FROM 'false'::jsonb \
                        THEN 'agentAnswer' END \
                    WHEN (SELECT props_kind FROM msg) = 'resume_offer' \
                         AND lower(mem.id::text) = lower((SELECT owner_member_id FROM msg)) \
                      THEN 'resume_offer' \
                    WHEN (SELECT props_kind FROM msg) = 'work_session_notice' THEN \
                      CASE WHEN (SELECT message_type FROM msg) = 'system' \
                            AND lower(mem.id::text) = lower((SELECT owner_member_id FROM msg)) \
                            AND EXISTS ( \
                              SELECT 1 FROM work_session nws \
                               WHERE nws.workspace_id = $1 \
                                 AND lower(nws.id::text) = lower((SELECT session_id FROM msg)) \
                                 AND nws.member_id = mem.id \
                                 AND nws.channel_id = (SELECT channel_id FROM msg) \
                                 AND nws.root_message_id = (SELECT root_id FROM msg) \
                                 AND ( nws.member_id = (SELECT author_member_id FROM msg) \
                                       OR nws.persona_member_id = (SELECT author_member_id FROM msg) ) \
                            ) THEN \
                        CASE WHEN (SELECT notice_code FROM msg) = 'host_lost' \
                                  AND NOT (SELECT notice_was_running FROM msg) \
                               THEN NULL \
                             WHEN (SELECT notice_code FROM msg) = 'host_lost' \
                                  AND (SELECT notice_resumable FROM msg) \
                               THEN 'resume_offer' \
                             WHEN (SELECT notice_code FROM msg) IN ('host_lost', 'failed', 'permission_expired') \
                                  AND nr0.kinds->'agentAnswer'->'phone' IS DISTINCT FROM 'false'::jsonb \
                                  AND NOT EXISTS ( \
                                    SELECT 1 FROM read_state seen \
                                     WHERE seen.workspace_id = $1 \
                                       AND seen.channel_id = (SELECT channel_id FROM msg) \
                                       AND seen.member_id = mem.id \
                                       AND seen.last_read_seq > 0 \
                                       AND ( seen.last_read_seq >= (SELECT seq FROM msg) \
                                             OR seen.last_read_at >= (SELECT created_at FROM msg) \
                                                  - make_interval(secs => $4::double precision) ) \
                                  ) \
                                  AND NOT EXISTS ( \
                                    SELECT 1 FROM channel_viewing viewing \
                                     WHERE viewing.workspace_id = $1 \
                                       AND viewing.channel_id = (SELECT channel_id FROM msg) \
                                       AND viewing.member_id = mem.id \
                                       AND viewing.seen_at >= (SELECT created_at FROM msg) \
                                            - make_interval(secs => $4::double precision) \
                                  ) \
                               THEN 'work_notice' \
                        END \
                      END \
                    WHEN (SELECT props_kind FROM msg) = 'work_session_idle' THEN \
                      CASE WHEN lower(mem.id::text) = lower((SELECT owner_member_id FROM msg)) \
                            AND ( mem.id = (SELECT author_member_id FROM msg) \
                                  OR EXISTS ( \
                                    SELECT 1 FROM work_session pws \
                                     WHERE pws.workspace_id = $1 \
                                       AND lower(pws.id::text) = lower((SELECT session_id FROM msg)) \
                                       AND pws.member_id = mem.id \
                                       AND pws.persona_member_id = (SELECT author_member_id FROM msg) \
                                  ) ) \
                            AND (SELECT message_type FROM msg) = 'system' \
                            AND COALESCE((SELECT ran_ms FROM msg), 0) >= $3::bigint \
                            AND EXISTS ( \
                              SELECT 1 FROM work_session ws \
                               WHERE ws.workspace_id = $1 \
                                 AND lower(ws.id::text) = lower((SELECT session_id FROM msg)) \
                                 AND ws.member_id = mem.id \
                                 AND ws.root_message_id = (SELECT root_id FROM msg) \
                            ) \
                            AND NOT EXISTS ( \
                              SELECT 1 FROM message prior \
                               WHERE prior.workspace_id = $1 \
                                 AND prior.channel_id = (SELECT channel_id FROM msg) \
                                 AND prior.seq < (SELECT seq FROM msg) \
                                 AND prior.props->>'kind' = 'work_session_idle' \
                                 AND prior.props->>'session_id' = (SELECT session_id FROM msg) \
                                 AND prior.props->'turn_started_ms' = (SELECT turn_started_ms FROM msg) \
                            ) \
                            AND NOT EXISTS ( \
                              SELECT 1 FROM read_state seen \
                               WHERE seen.workspace_id = $1 \
                                 AND seen.channel_id = (SELECT channel_id FROM msg) \
                                 AND seen.member_id = mem.id \
                                 AND seen.last_read_seq > 0 \
                                 AND ( seen.last_read_seq >= (SELECT seq FROM msg) \
                                       OR seen.last_read_at >= (SELECT created_at FROM msg) \
                                            - make_interval(secs => $4::double precision) ) \
                            ) \
                        THEN 'work_session_idle' END \
                    WHEN mem.id = (SELECT requester_id FROM wrun) THEN \
                      CASE WHEN COALESCE((SELECT ran_ms FROM wrun), 0) >= $3::bigint \
                            AND NOT EXISTS ( \
                              SELECT 1 FROM read_state seen \
                               WHERE seen.workspace_id = $1 \
                                 AND seen.channel_id = (SELECT channel_id FROM msg) \
                                 AND seen.member_id = mem.id \
                                 AND seen.last_read_seq > 0 \
                                 AND ( seen.last_read_seq >= (SELECT seq FROM msg) \
                                       OR seen.last_read_at >= (SELECT created_at FROM msg) \
                                            - make_interval(secs => $4::double precision) ) \
                            ) \
                        THEN 'work_run_done' END \
                    WHEN (SELECT props_kind FROM msg) = 'work_session_event' \
                         AND (SELECT event_type FROM msg) = 'approval.requested' THEN \
                      CASE WHEN (SELECT message_type FROM msg) = 'system' \
                            AND (SELECT event_id FROM msg) IS NOT NULL \
                            AND (SELECT decidable FROM msg) \
                            AND (SELECT created_at FROM msg) \
                                  >= now() - make_interval(secs => $9::bigint) \
                            AND EXISTS ( \
                              SELECT 1 FROM work_session pws \
                                JOIN work_host pwh \
                                  ON pwh.workspace_id = $1 AND pwh.id = pws.host_id \
                               WHERE pws.workspace_id = $1 \
                                 AND lower(pws.id::text) = lower((SELECT event_session_id FROM msg)) \
                                 AND pws.channel_id = (SELECT channel_id FROM msg) \
                                 AND pws.root_message_id = (SELECT root_id FROM msg) \
                                 AND pws.status = 'running' \
                                 AND pws.member_id = mem.id \
                                 AND pwh.owner_member_id = pws.member_id \
                                 AND pwh.revoked_at IS NULL \
                                 AND ( pws.member_id = (SELECT author_member_id FROM msg) \
                                       OR pws.persona_member_id = (SELECT author_member_id FROM msg) ) \
                            ) \
                            AND nr0.kinds->'approval'->'phone' IS DISTINCT FROM 'false'::jsonb \
                        THEN 'work_permission' END \
                    WHEN (SELECT message_type FROM msg) = 'approval_request' \
                         AND mem.kind = 'human' THEN \
                      CASE WHEN EXISTS (SELECT 1 FROM card WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > clock_timestamp())) \
                                AND nr0.kinds->'approval'->'phone' IS DISTINCT FROM 'false'::jsonb \
                           THEN 'approval' END \
                    WHEN EXISTS (SELECT 1 FROM huddle_rec) THEN \
                      CASE WHEN (SELECT live FROM huddle_rec) \
                            AND nr0.kinds->'huddleStart'->'phone' IS DISTINCT FROM 'false'::jsonb \
                           THEN 'huddleStart' END \
                    WHEN EXISTS ( \
                      SELECT 1 FROM jsonb_array_elements_text((SELECT mention_ids FROM msg)) t(v) \
                       WHERE lower(t.v) = lower(ms.member_id::text) \
                    ) AND CASE WHEN (SELECT author_kind FROM msg) = 'agent' \
                               THEN nr0.kinds->'mentionAgent'->'phone' IS DISTINCT FROM 'false'::jsonb \
                               ELSE nr0.kinds->'mentionHuman'->'phone' IS DISTINCT FROM 'false'::jsonb \
                          END \
                    THEN CASE WHEN (SELECT author_kind FROM msg) = 'agent' \
                              THEN 'mentionAgent' ELSE 'mentionHuman' END \
                    WHEN (SELECT channel_kind FROM msg) = 'dm' THEN \
                      CASE WHEN nr0.kinds->'dm'->'phone' IS DISTINCT FROM 'false'::jsonb \
                            AND NOT ( \
                              (SELECT message_type FROM msg) = 'system' \
                              AND ( \
                                COALESCE((SELECT props_kind FROM msg) = ANY($10::text[]), false) \
                                OR ( \
                                  (SELECT props_kind FROM msg) IS NOT DISTINCT FROM $11::text \
                                  AND COALESCE((SELECT props_event FROM msg) = ANY($12::text[]), false) \
                                ) \
                              ) \
                            ) \
                            AND NOT ( \
                              (SELECT is_group_dm FROM msg) \
                              AND (SELECT last_readable_seq FROM msg) = 0 \
                              AND (SELECT channel_created_by FROM msg) IS DISTINCT FROM ms.member_id \
                            ) \
                           THEN 'dm' END \
                    WHEN mem.id = (SELECT asker_id FROM asked) \
                         AND nr0.kinds->'agentAnswer'->'phone' IS DISTINCT FROM 'false'::jsonb THEN \
                      CASE WHEN NOT (SELECT streaming FROM msg) \
                            AND NOT EXISTS ( \
                            SELECT 1 FROM read_state seen \
                             WHERE seen.workspace_id = $1 \
                               AND seen.channel_id = (SELECT channel_id FROM msg) \
                               AND seen.member_id = mem.id \
                               AND seen.last_read_seq > 0 \
                               AND CASE WHEN (SELECT streamed FROM msg) \
                                    THEN seen.last_read_at >= now() \
                                           - make_interval(secs => $4::double precision) \
                                    ELSE ( seen.last_read_seq >= (SELECT seq FROM msg) \
                                           OR seen.last_read_at >= (SELECT created_at FROM msg) \
                                                - make_interval(secs => $4::double precision) ) \
                                    END \
                            ) \
                            AND NOT EXISTS ( \
                            SELECT 1 FROM channel_viewing viewing \
                             WHERE viewing.workspace_id = $1 \
                               AND viewing.channel_id = (SELECT channel_id FROM msg) \
                               AND viewing.member_id = mem.id \
                               AND viewing.seen_at >= CASE WHEN (SELECT streamed FROM msg) \
                                    THEN now() ELSE (SELECT created_at FROM msg) END \
                                    - make_interval(secs => $4::double precision) \
                            ) \
                        THEN 'agentAnswer' END \
                    WHEN (SELECT root_id FROM msg) IS NOT NULL \
                         AND (SELECT message_type FROM msg) = 'text' \
                         AND (SELECT channel_kind FROM msg) <> 'dm' \
                         AND EXISTS ( \
                           SELECT 1 FROM thread_follow tf \
                            WHERE tf.workspace_id = $1 \
                              AND tf.root_id = (SELECT root_id FROM msg) \
                              AND tf.member_id = ms.member_id \
                              AND tf.state IN ('auto', 'followed') \
                         ) \
                         AND nr0.kinds->'threadReply'->'phone' IS DISTINCT FROM 'false'::jsonb THEN \
                      CASE WHEN NOT (SELECT streaming FROM msg) \
                            AND NOT EXISTS ( \
                            SELECT 1 FROM read_state seen \
                             WHERE seen.workspace_id = $1 \
                               AND seen.channel_id = (SELECT channel_id FROM msg) \
                               AND seen.member_id = mem.id \
                               AND seen.last_read_seq > 0 \
                               AND CASE WHEN (SELECT streamed FROM msg) \
                                    THEN seen.last_read_at >= now() \
                                           - make_interval(secs => $4::double precision) \
                                    ELSE ( seen.last_read_seq >= (SELECT seq FROM msg) \
                                           OR seen.last_read_at >= (SELECT created_at FROM msg) \
                                                - make_interval(secs => $4::double precision) ) \
                                    END \
                            ) \
                            AND NOT EXISTS ( \
                            SELECT 1 FROM channel_viewing viewing \
                             WHERE viewing.workspace_id = $1 \
                               AND viewing.channel_id = (SELECT channel_id FROM msg) \
                               AND viewing.member_id = mem.id \
                               AND viewing.seen_at >= CASE WHEN (SELECT streamed FROM msg) \
                                    THEN now() ELSE (SELECT created_at FROM msg) END \
                                    - make_interval(secs => $4::double precision) \
                            ) \
                        THEN 'threadReply' END \
                    ELSE NULL \
                  END AS arm \
             FROM membership ms \
             JOIN member mem \
               ON mem.id = ms.member_id \
              AND mem.workspace_id = $1 \
              AND mem.status = 'active' \
              AND mem.deleted_at IS NULL \
              AND mem.kind = 'human' \
             LEFT JOIN notification_rule nr0 \
               ON nr0.workspace_id = $1 \
              AND nr0.member_id = ms.member_id \
            WHERE ms.channel_id = (SELECT channel_id FROM msg) \
              AND ms.workspace_id = $1 \
              AND ms.left_at IS NULL \
              AND (ms.history_from_seq IS NULL OR (SELECT seq FROM msg) >= ms.history_from_seq) \
              AND ( \
                ms.member_id <> (SELECT author_member_id FROM msg) \
                OR (SELECT props_kind FROM msg) IN ('resume_offer', 'work_session_idle', \
                                                    'work_session_notice') \
                OR ((SELECT props_kind FROM msg) = 'work_session_event' \
                    AND (SELECT event_type FROM msg) = 'approval.requested') \
              ) \
         ) \
         SELECT r.member_id, \
                t.id AS token_id, \
                d.id AS device_id, \
                d.platform::text AS platform, \
                t.apns_token, \
                t.env::text AS env, \
                t.topic, \
                r.arm, \
                COALESCE((SELECT root_id FROM msg), (SELECT channel_id FROM msg)) AS thread_id, \
                (SELECT message_type FROM msg) AS message_type, \
                (SELECT props_kind FROM msg) AS props_kind, \
                (SELECT event_id FROM msg) AS event_id, \
                a.id AS approval_id, \
                a.action_type AS approval_action_type, \
                a.approval_payload AS approval_payload \
           FROM recipients r \
           JOIN push_token t \
             ON t.member_id = r.member_id \
            AND t.workspace_id = $1 \
            AND t.invalidated_at IS NULL \
           JOIN device d \
             ON d.id = t.device_id \
            AND d.workspace_id = $1 \
           LEFT JOIN notification_pref np \
             ON np.workspace_id = $1 \
            AND np.channel_id = (SELECT channel_id FROM msg) \
            AND np.member_id = r.member_id \
           LEFT JOIN notification_rule nr \
             ON nr.workspace_id = $1 \
            AND nr.member_id = r.member_id \
           LEFT JOIN card a ON true \
          WHERE r.arm IS NOT NULL \
            AND NOT ( \
              COALESCE(nr.dnd, false) \
              AND (nr.dnd_until IS NULL OR nr.dnd_until > now()) \
            ) \
            AND NOT (r.arm IN ('work_session_idle', 'work_run_done') \
                     AND NOT COALESCE(nr.work_complete_push, true)) \
            AND ( \
              np.member_id IS NULL \
              OR (np.muted_until IS NOT NULL AND np.muted_until <= now()) \
              OR (r.arm IN ('mentionHuman', 'mentionAgent', 'agentAnswer') \
                  AND COALESCE(nr.mention_overrides_mute, false)) \
            ) \
          ORDER BY r.member_id, t.id",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(WORK_COMPLETE_MIN_RAN_MS)
    .bind(WORK_COMPLETE_FOREGROUND_WINDOW_SECS)
    .bind(PROP_ANSWERS_MESSAGE_ID)
    .bind(STREAM_PROPS_KEY)
    .bind(approval_settled)
    .bind(channel_id)
    .bind(WORK_PERMISSION_PUSH_WINDOW_SECS)
    .bind(GROUP_DM_SILENT_SYSTEM_KINDS)
    .bind(DM_SYSTEM_KIND_AGENT_MEMBERSHIP)
    .bind(DM_AGENT_MEMBERSHIP_SILENT_EVENTS)
    .fetch_all(&mut *conn)
    .await?;

    // 차단한 사람은 이 한 곳에서만 빼요. 승인이 끝난 알림은 부탁한 본인에게 가는 승인의 사유라 묻지 않아요.
    let silenced = if approval_settled {
        HashSet::new()
    } else {
        silenced_by_a_block_in_tx(&mut *conn, workspace_id, message_id, &rows).await?
    };

    let mut targets = Vec::with_capacity(rows.len());
    // One answer per person per card: a member with three devices is asked once. And
    // one resolution per card: the gate it puts on its decider and the owner of the
    // machine it is about do not depend on who is being asked. (Keyed by approval, not
    // just by person: `approval.request_message_id` is not unique in the schema, and a
    // message that two approval rows claim must not let the second reuse the first's
    // answers.)
    let mut may_approve: HashMap<(Uuid, Uuid), bool> = HashMap::new();
    let mut audiences: HashMap<Uuid, CardAudience> = HashMap::new();
    for row in rows {
        let arm_label: String = row.get("arm");
        let Some((reason, kind)) = decode_arm(&arm_label) else {
            // An unknown arm means the judgment SQL and this table drifted.
            // Dropping the target silently would be a lost notification, so
            // treat it as a decode failure and let the candidate retry.
            return Err(DbError::Sqlx(sqlx::Error::Decode(
                format!("unknown push arm from judgment: {arm_label}").into(),
            )));
        };
        let message_type: String = row.get("message_type");
        let props_kind: Option<String> = row.get("props_kind");
        let member_id: Uuid = row.get("member_id");
        if silenced.contains(&member_id) && ARMS_A_BLOCK_SILENCES.contains(&arm_label.as_str()) {
            continue;
        }
        let work_permission = arm_label == WORK_PERMISSION_ARM;
        // A work-session permission request is named by the host-issued id of its
        // `approval.requested` event (the one the decision route and the owner's preview take).
        // The SQL arm already required it; a missing one would make the relay refuse the pair.
        let permission_request_id: Option<Uuid> = if work_permission {
            let id: Option<Uuid> = row.get("event_id");
            if id.is_none() {
                tracing::warn!(
                    workspace_id = %workspace_id,
                    message_id = %message_id,
                    "work permission request has no event id; nobody is pushed"
                );
                continue;
            }
            id
        } else {
            None
        };

        // The approval this message is the card of, when it is one.
        let card = row
            .get::<Option<Uuid>, _>("approval_id")
            .map(|approval_id| ApprovalCard {
                approval_id,
                action_type: row.get("approval_action_type"),
                payload: row.get::<Value, _>("approval_payload"),
            });

        // ADR-0204 D7 — an approval request goes to the people who may approve it.
        // The SQL above chose every active human in the room; the decision route's
        // role/owner conditions narrow that here, through the functions the route
        // calls (`crate::approvers`). Only the `approval_request` reason is
        // narrowed: a resume offer, a work card or a mention on the same message
        // were chosen by their own rules. A work-session permission request is
        // not an `approval` card: the person it names is the session's owner and
        // the SQL arm has already applied that rule (ADR-0188 D3), so there is no
        // card to resolve an audience from.
        if reason == PushReason::ApprovalRequest && !work_permission {
            let Some(card) = card.as_ref() else {
                // A card with no `approval` row has nobody to ask. Silent in the
                // result, loud in the log: this used to surface as the relay's 400.
                tracing::warn!(
                    workspace_id = %workspace_id,
                    message_id = %message_id,
                    "approval_request message has no approval row; nobody is pushed"
                );
                continue;
            };
            let key = (card.approval_id, member_id);
            let allowed = match may_approve.get(&key) {
                Some(answer) => *answer,
                None => {
                    let audience = match audiences.get(&card.approval_id) {
                        Some(audience) => audience.clone(),
                        None => {
                            let resolved =
                                CardAudience::resolve_for_push(conn, workspace_id, card).await?;
                            audiences.insert(card.approval_id, resolved.clone());
                            resolved
                        }
                    };
                    let answer = audience.allows(conn, workspace_id, member_id).await?;
                    may_approve.insert(key, answer);
                    answer
                }
            };
            if !allowed {
                continue;
            }
        }

        // ADR-0204 증보 6 D6-2: the category reads the one `decision_mode` — the same answer the
        // card's `props.decision_mode` and the `push_action` refusal read. A message that is
        // the card of no approval reads as `Inline` here, and `category_for` ignores it for
        // everything that is not an `approval_request`.
        let decision = card.as_ref().map_or(DecisionMode::Inline, |card| {
            decision_mode(&card.action_type, &card.payload)
        });
        let category = if approval_settled {
            PushCategory::Mention
        } else if work_permission {
            // ADR-0188 D5: the push's action does not allow from the lock screen; after the
            // unlock it opens the app on the request. That is the open-in-app category.
            PushCategory::ApprovalOpen
        } else {
            category_for(&message_type, props_kind.as_deref(), reason, decision)
        };

        targets.push(JudgedTarget {
            member_id,
            token_id: row.get("token_id"),
            device_id: row.get("device_id"),
            device_platform: row.get("platform"),
            apns_token: row.get("apns_token"),
            apns_env: row.get("env"),
            apns_topic: row.get("topic"),
            reason,
            kind,
            thread_id: row.get("thread_id"),
            category,
            // An approval id is meaningful only for the two approval categories —
            // the relay and the NSE both reject the pair otherwise.
            approval_id: if work_permission {
                permission_request_id
            } else if category.carries_approval_id() {
                card.as_ref().map(|card| card.approval_id)
            } else {
                None
            },
        });
    }
    Ok(targets)
}

/// The ADR-0109 badge query.
///
/// A `CASE WHEN` gates `dm_is_group(c)` behind the cheap column checks
/// (`COALESCE(cs.last_readable_seq, 0) = 0`, `c.kind = 'dm'`,
/// `c.created_by IS DISTINCT FROM $2`): PostgreSQL guarantees `CASE` does not
/// evaluate `THEN` when `WHEN` is false, so active rooms with readable messages
/// never invoke `dm_is_group(c)` (#6547).
const UNREAD_BADGE_SQL: &str = "SELECT COALESCE(SUM(GREATEST( \
                  COALESCE(cs.last_seq, 0) - COALESCE(rs.last_read_seq, 0), \
                  0 \
                )), 0)::bigint \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = $1 \
            AND c.archived_at IS NULL \
           JOIN channel_seq cs \
             ON cs.channel_id = c.id \
            AND cs.workspace_id = $1 \
           LEFT JOIN read_state rs \
             ON rs.channel_id = ms.channel_id \
            AND rs.member_id = ms.member_id \
            AND rs.workspace_id = $1 \
          WHERE ms.workspace_id = $1 \
            AND ms.member_id = $2 \
            AND ms.left_at IS NULL \
            AND CASE \
              WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
               AND c.kind = 'dm' \
               AND c.created_by IS DISTINCT FROM $2 \
              THEN NOT dm_is_group(c) \
              ELSE TRUE \
            END";

/// The ADR-0109 badge: the server-owned unread projection summed across every
/// active channel membership.
///
/// Deliberately the same `channel_seq`/`read_state` formula as
/// `GET /read-state` — clients and the notifier never derive unread from a
/// local message cache, so the number on the app icon and the number in the app
/// cannot disagree.
pub async fn unread_badge(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<i64, DbError> {
    let badge: Option<i64> = sqlx::query_scalar(UNREAD_BADGE_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?
        .flatten();
    Ok(badge.unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    /// Every arm label the statement can produce. A new `THEN '<label>'` in the `recipients` CASE
    /// must be a row of [`decode_arm`] (an unknown label fails the decode so the candidate retries),
    /// and a row of [`decode_arm`] the statement no longer produces is dead.
    const ARM_LABELS: [&str; 12] = [
        "resume_offer",
        "work_notice",
        "work_session_idle",
        "work_run_done",
        "approval",
        "work_permission",
        "huddleStart",
        "mentionHuman",
        "mentionAgent",
        "agentAnswer",
        "dm",
        "threadReply",
    ];

    /// The judgment statement's text, from its first CTE to its `ORDER BY` — the same slice
    /// `tests/judgment_projection.rs` reads, taken from this file.
    fn statement() -> &'static str {
        const SOURCE: &str = include_str!("judgment.rs");
        let start = SOURCE
            .find("\"WITH msg AS ( \\")
            .expect("the judgment statement starts with `WITH msg AS (`");
        let end = start
            + SOURCE[start..]
                .find("ORDER BY r.member_id, t.id")
                .expect("the judgment statement ends with its ORDER BY");
        &SOURCE[start..end]
    }

    #[test]
    fn the_sql_and_the_arm_table_name_the_same_arms() {
        // The `recipients` CTE's `arm` CASE only: other CTEs have quoted literals of their own
        // (`ELSE '{}'::jsonb`).
        let sql = statement();
        let from = sql.find("recipients AS (").expect("the recipients CTE");
        let sql = &sql[from..from + sql[from..].find("END AS arm").expect("the arm CASE")];
        let mut produced = BTreeSet::new();
        // A label is a quoted literal right after `THEN` (an arm) or `ELSE` (the author-kind split of
        // the explicit-mention arm).
        for marker in ["THEN '", "ELSE '"] {
            for (at, _) in sql.match_indices(marker) {
                let rest = &sql[at + marker.len()..];
                let label = &rest[..rest.find('\'').expect("a closed string literal")];
                produced.insert(label.to_string());
            }
        }
        let known: BTreeSet<String> = ARM_LABELS.iter().map(|label| label.to_string()).collect();
        assert_eq!(
            produced, known,
            "the statement's arm labels and ARM_LABELS (and decode_arm) must agree"
        );
        for label in ARM_LABELS {
            assert!(decode_arm(label).is_some(), "{label} must decode");
        }
        assert!(
            decode_arm("mention").is_none(),
            "a wire reason is not an arm"
        );
        assert!(decode_arm("channel_message").is_none());
    }

    #[test]
    fn every_arm_but_the_resume_offer_names_one_notification_kind() {
        for label in ARM_LABELS {
            let (_, kind) = decode_arm(label).unwrap();
            assert_eq!(kind.is_none(), label == "resume_offer", "{label}");
        }
        // Four arms share the wire reason `mention` (#5594 added the work notice), two share the
        // kind `workDone`.
        let mention: Vec<_> = ARM_LABELS
            .iter()
            .filter(|label| decode_arm(label).unwrap().0 == PushReason::Mention)
            .collect();
        assert_eq!(mention.len(), 4);
        let work: Vec<_> = ARM_LABELS
            .iter()
            .filter(|label| decode_arm(label).unwrap().1 == Some(NotificationKind::WorkDone))
            .collect();
        assert_eq!(work.len(), 2);
    }

    /// ADR-0241 D6: 승인 · 업무 · 이어받기의 갈래는 차단으로 빠지지 않고, 나머지는 모두 빠져요. 새 갈래는 둘 가운데 하나에 적혀야 해요.
    #[test]
    fn a_block_silences_every_arm_but_approvals_and_work() {
        const KEPT: [&str; 6] = [
            "resume_offer",
            "work_notice",
            "work_session_idle",
            "work_run_done",
            "approval",
            "work_permission",
        ];
        let written: BTreeSet<&str> = KEPT.into_iter().chain(ARMS_A_BLOCK_SILENCES).collect();
        assert_eq!(written, ARM_LABELS.into_iter().collect::<BTreeSet<_>>());
        assert_eq!(written.len(), KEPT.len() + ARMS_A_BLOCK_SILENCES.len());
    }

    /// The switch rule the SQL spells (`kinds->'<kind>'->'phone' IS DISTINCT FROM 'false'::jsonb`) is
    /// the one [`momo_messaging::phone_switch_on`] spells: every switchable arm's SQL names exactly its
    /// kind's cell, so renaming a kind on one side cannot silently leave the switch dead.
    #[test]
    fn each_switch_in_the_sql_names_a_kind_of_the_closed_table() {
        let sql = statement();
        let mut named = BTreeSet::new();
        for (at, _) in sql.match_indices("nr0.kinds->'") {
            let rest = &sql[at + "nr0.kinds->'".len()..];
            let kind = &rest[..rest.find('\'').unwrap()];
            assert!(
                NotificationKind::from_wire(kind).is_some(),
                "`{kind}` is not a notification kind"
            );
            assert!(
                rest.starts_with(&format!("{kind}'->'phone' IS DISTINCT FROM 'false'::jsonb")),
                "the switch of `{kind}` must read only a literal false as off"
            );
            named.insert(kind.to_string());
        }
        let expected: BTreeSet<String> = [
            "dm",
            "mentionHuman",
            "mentionAgent",
            "agentAnswer",
            "approval",
            "huddleStart",
            "threadReply",
        ]
        .iter()
        .map(|kind| kind.to_string())
        .collect();
        // `workDone` is the `work_complete_push` column, not a cell; the kinds without an arm yet
        // (`keyword`, `channelAll`, `scheduledFailed`) get theirs from the slices that add the arm.
        assert_eq!(named, expected);
    }

    /// ADR-0221 D12 (#5390): the `dm` push arm suppresses only the outcome system
    /// lines named by the shared `momo_messaging` constants (`group_created`,
    /// `member_left`, `renamed`, `agent_invited`, and `dm_agent_membership` with
    /// `joined`/`removed`), keeping other DM system lines (such as 1:1 agent run
    /// timeout/failure lines) on the `dm` arm and keeping `approval_request` ahead.
    #[test]
    fn dm_push_arm_filters_only_outcome_system_kinds_and_keeps_approval_request_arm_ahead() {
        const SOURCE: &str = include_str!("judgment.rs");
        let sql = statement();
        let approval_pos = sql
            .find("WHEN (SELECT message_type FROM msg) = 'approval_request'")
            .expect("approval_request arm");
        let dm_pos = sql
            .find("WHEN (SELECT channel_kind FROM msg) = 'dm' THEN")
            .expect("dm arm");
        assert!(
            approval_pos < dm_pos,
            "approval_request arm must precede the dm arm so consent cards keep approval pushes"
        );
        let dm_end = dm_pos + sql[dm_pos..].find("THEN 'dm' END").expect("dm arm end");
        let dm_arm = &sql[dm_pos..dm_end];
        assert!(
            !dm_arm.contains("(SELECT message_type FROM msg) <> 'system'"),
            "dm arm must not blanket-exclude all system messages: {dm_arm}"
        );
        assert!(
            dm_arm.contains("COALESCE((SELECT props_kind FROM msg) = ANY($10::text[]), false)"),
            "dm arm must suppress only the shared group DM lifecycle kinds ($10): {dm_arm}"
        );
        assert!(
            dm_arm.contains("(SELECT props_kind FROM msg) IS NOT DISTINCT FROM $11::text")
                && dm_arm
                    .contains("COALESCE((SELECT props_event FROM msg) = ANY($12::text[]), false)"),
            "dm arm must suppress only the shared dm_agent_membership outcome events ($11/$12): {dm_arm}"
        );
        assert!(
            !dm_arm.contains("approval_request"),
            "dm arm must not broaden the filter to approval_request: {dm_arm}"
        );
        assert!(
            SOURCE.contains(".bind(GROUP_DM_SILENT_SYSTEM_KINDS)")
                && SOURCE.contains(".bind(DM_SYSTEM_KIND_AGENT_MEMBERSHIP)")
                && SOURCE.contains(".bind(DM_AGENT_MEMBERSHIP_SILENT_EVENTS)"),
            "judgment statement must bind the shared silent-system-line constants directly"
        );
        assert_eq!(
            GROUP_DM_SILENT_SYSTEM_KINDS,
            &["group_created", "member_left", "renamed", "agent_invited"]
        );
        assert_eq!(DM_SYSTEM_KIND_AGENT_MEMBERSHIP, "dm_agent_membership");
        assert_eq!(
            DM_AGENT_MEMBERSHIP_SILENT_EVENTS,
            &["joined", "removed", "answer_mode", "speaker"]
        );
    }

    /// #6547 Acceptance #1: `UNREAD_BADGE_SQL` must gate `dm_is_group(c)` inside
    /// a `CASE WHEN` whose cheap `COALESCE(cs.last_readable_seq, 0) = 0` check
    /// runs first, so active rooms with readable messages never call `dm_is_group(c)`.
    #[test]
    fn unread_badge_guard_checks_readable_seq_before_dm_is_group() {
        let case_pos = UNREAD_BADGE_SQL
            .find("AND CASE")
            .expect("UNREAD_BADGE_SQL must guard dm_is_group(c) with CASE WHEN");
        let guard = &UNREAD_BADGE_SQL[case_pos..];
        let readable_pos = guard
            .find("WHEN COALESCE(cs.last_readable_seq, 0) = 0")
            .expect("CASE WHEN must check last_readable_seq = 0 first");
        let kind_pos = guard
            .find("AND c.kind = 'dm'")
            .expect("CASE WHEN must narrow to c.kind = 'dm'");
        let creator_pos = guard
            .find("AND c.created_by IS DISTINCT FROM $2")
            .expect("CASE WHEN must exclude creator before calling dm_is_group(c)");
        let then_pos = guard
            .find("THEN NOT dm_is_group(c)")
            .expect("dm_is_group(c) must sit in the THEN branch");
        let else_pos = guard
            .find("ELSE TRUE")
            .expect("CASE must fall through to ELSE TRUE");
        assert!(readable_pos < kind_pos);
        assert!(kind_pos < creator_pos);
        assert!(creator_pos < then_pos);
        assert!(then_pos < else_pos);
        assert_eq!(
            UNREAD_BADGE_SQL.matches("dm_is_group").count(),
            1,
            "dm_is_group must not appear outside the guarded THEN branch"
        );
    }
}
