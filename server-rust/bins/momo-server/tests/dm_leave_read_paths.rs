//! #5823 / ADR-0177 증보 2026-11-14 D17 — 길 전수 표 (ADR-0219 T2 방식), source leg.
//!
//! The leave floor is one `message` read policy (`dm_leave_history_floor`, migration 180). A read
//! is covered when it is a `message` statement in a tenant transaction that a human request runs
//! (the requester is bound there), or a copy that reaches `message` before it answers. What would
//! slip past it is a **new** read nobody looked at: a copy read that never touches `message`, or a
//! read that serves a human from somewhere the requester is not bound.
//!
//! This test scans the server source (`server-rust/{bins,crates}/*/src`, outside `#[cfg(test)]`
//! modules and comments) for every SQL read of `message` and of the content copies that are read by
//! id (`message_unfurl`, `attachment`, `attachment_media`) — a table named after `FROM`, `JOIN`,
//! `TABLE` or `UPDATE` (with `ONLY`, a `public.` schema or double quotes), each table of a
//! comma-separated `FROM` list, across a line break inside a (raw) string or between the pieces of
//! a `concat!` — keyed by file, enclosing item and table,
//! and holds the result **equal** to the table [`PATHS`]: a read with no row is red, a row whose read
//! is gone is red, a changed count is red. Every row carries a class and the reason it is covered.
//! The other copies (tables that reference `message` by a foreign key, and the definer functions
//! that read it) are classified against the real catalog in `dm_leave_copies_pg.rs`.
//!
//! Runs in `cargo test --workspace` (no database). Reads only files under `server-rust/`.
//!
//! | proof | test |
//! |---|---|
//! | every read in the source has a row, every row has a read, counts equal | `every_message_read_in_the_server_source_is_classified` |
//! | an unclassified read (also one split across a line continuation) turns the comparison red; comments, test modules and look-alike tables do not count; each wider shape is one read, and a table name passed as a `format!` argument (or chosen at run time) is not seen | `an_unclassified_read_turns_the_inventory_red` |

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Why a read cannot hand a person who left a 1:1 the messages below their floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    /// A statement that reads `message` (or reaches it in the same statement) inside a tenant
    /// transaction. When a human request runs it, the requester is bound and the policy decides.
    Floor,
    /// A copy read that runs only after a check in the same transaction that went through `message`
    /// (the caller already holds a readable message or file).
    Gated,
    /// Inside a write or its target check. Below the floor the target is the unknown id or the
    /// coded 409 (ADR-0177 D17 write table).
    Write,
    /// Runs without a human requester: a worker process, an agent principal or a signed work host.
    /// The policy lets it through by design (D17), and no agent sits in a human 1:1 (D20).
    Machine,
}

use Class::{Floor, Gated, Machine, Write};

/// The tables whose reads are inventoried here.
const TRACKED: &[&str] = &[
    "message",
    "message_unfurl",
    "attachment",
    "attachment_media",
];

/// `(file under server-rust, enclosing item, table, reads, class, why)`.
#[rustfmt::skip]
const PATHS: &[(&str, &str, &str, usize, Class, &str)] = &[
    ("bins/momo-agent-worker/src/key_relay.rs", "may_hear_it", "message", 1, Machine, "team key takeover: only whether somebody has ever written here; no id, no words (#8099)"),
    ("bins/momo-agent-worker/src/hosted_door.rs", "icon_gate_in_tx", "message", 1, Machine, "app icon door: the words of the run's own trigger, for the agent it was sent to (#8158)"),
    ("bins/momo-relay/src/audience.rs", "APPROVAL_CARD_SEQ_SQL", "message", 1, Machine, "relay: the seq of a room frame's target, never sent (D17)"),
    ("bins/momo-relay/src/audience.rs", "MESSAGE_SEQ_SQL", "message", 1, Machine, "relay: the seq of a room frame's target, never sent (D17)"),
    ("bins/momo-relay/src/audience.rs", "SESSION_CARD_SEQ_SQL", "message", 1, Machine, "relay: the seq of a room frame's target, never sent (D17)"),
    ("bins/momo-relay/src/takedown.rs", "AGENTS_OF_MESSAGE_SQL", "message", 1, Machine, "relay: the author id of a message that was deleted, to know which channels it was sent to; never sent (#8175)"),
    ("bins/momo-relay/src/takedown.rs", "frames_of_what_is_gone", "message", 3, Machine, "relay: whether what a frame repeats is deleted, its message or the call or the answer of its run; a yes or no, never sent (#8175, #8092)"),
    ("bins/momo-server/src/message_delete_backfill.rs", "next_page_in_tx", "message", 2, Machine, "messages deleted earlier: ids, and a yes or no about each; no person asks and nothing is returned to one (#8175)"),
    ("bins/momo-server/src/message_delete_backfill.rs", "next_page_in_tx", "message_unfurl", 1, Machine, "messages deleted earlier: whether a link card is left, a yes or no (#8175)"),
    ("bins/momo-server/src/routes/approvals.rs", "settle_link_then_decide_in_tx", "message", 1, Write, "expression candidate props on the card being decided; the decider is bound again in the spawned task"),
    ("bins/momo-server/src/routes/dm_agents.rs", "load_pre_admissions_in_tx", "message", 1, Floor, "group DM create replay: joins the system line that raised a pre-admission, in the creator's own tenant transaction with the requester bound; answers admission and approval ids only, no message content"),
    ("bins/momo-server/src/routes/expressions.rs", "replace_candidate", "message", 1, Write, "expression candidate props on the caller's own card"),
    ("bins/momo-server/src/routes/message_delete.rs", "finish_deleted_in_tx", "message", 1, Machine, "messages deleted earlier: the author's id, for the rest of the delete; no person asks (#8175)"),
    ("bins/momo-server/src/routes/messages.rs", "stop_refused_answer", "message", 1, Write, "a slice of an agent's own answer was refused: the room and the run of that message, by the agent that wrote it, to stop both; nothing is returned (#8175)"),
    ("bins/momo-server/src/routes/project_news.rs", "cards_in_tx", "message", 1, Floor, "project news: live channel membership, history_from_seq and live message checked together (#8080)"),
    ("bins/momo-server/src/routes/push_reply.rs", "reply", "message", 1, Write, "the lock-screen reply's target check (ADR-0204 증보 7): the notified message, in the reply's own tenant transaction with the requester bound; below the floor it is the same 403 as an unknown id"),
    ("bins/momo-server/src/routes/work_controls.rs", "card_thread_root_in_tx", "message", 1, Floor, "work control route"),
    ("bins/momo-server/src/routes/work_instructions.rs", "replay_in_tx", "message", 2, Floor, "work instruction route"),
    ("bins/momo-server/src/routes/work_item_transfer.rs", "reads_message_sql", "message", 1, Floor, "실행과 승인 글의 순번을 지금 멤버의 기록 시작점과 대조해요."),
    ("bins/momo-server/src/routes/work_item_events.rs", "append_event_in_tx", "message", 1, Write, "work item event ref_message_id target check in the caller's tenant tx; below the floor, deleted, or outside the home channel answers the same 400 as an unknown id"),
    ("bins/momo-server/src/routes/work_item_events.rs", "list_events_in_tx", "message", 1, Floor, "merged work item event read LEFT JOINs message so below-floor or deleted ref_message_id is cleared"),
    ("bins/momo-server/src/routes/work_sessions.rs", "session_agent_in_tx", "message", 1, Floor, "이어서 쓸 때 세션의 에이전트를 확인해요"),
    ("bins/momo-server/src/routes/work_spawns.rs", "origin_is_valid_in_tx", "message", 2, Floor, "spawn origin check in a request"),
    ("bins/momo-server/src/work_item_follow.rs", "item_to_join_in_tx", "message", 1, Machine, "work item follow tick: the thread and author id of a caller's earlier runs, never content (#8071)"),
    ("bins/momo-server/src/work_item_follow.rs", "join_or_make_in_tx", "message", 1, Machine, "work item follow tick: locks the calling message, reads its id only (#8071)"),
    ("bins/momo-server/src/work_item_follow.rs", "load_facts_in_tx", "message", 1, Machine, "work item follow tick: the calling message's author id, to tell whose run it is (#8071)"),
    ("bins/momo-server/src/work_item_follow.rs", "load_run_in_tx", "message", 1, Machine, "work item follow tick: the calling message's id, author, thread root and seq, never content (#8071)"),
    ("bins/momo-server/src/work_item_follow.rs", "siblings_in_tx", "message", 1, Machine, "work item follow tick: runs the same person called in the thread, ids only (#8071)"),
    ("bins/momo-server/src/work_item_follow.rs", "title_for_in_tx", "message", 1, Machine, "work item follow tick: copies the first line into work_item.title with the message's seq; every reader of the item is held to that seq by VISIBLE_ITEM (dm_leave_copies_pg work_item row, #8071)"),
    ("bins/momo-server/src/work_item_title.rs", "names_in_message_in_tx", "message", 1, Write, "display names the message mentions, to take them out of a title: the follow tick, and the author's own edit of the message (#8071)"),
    ("crates/momo-agent/src/approval.rs", "APPROVAL_CARD_JOIN_SQL", "message", 1, Floor, "approval list joins the card message"),
    ("crates/momo-agent/src/approval.rs", "CARD_IS_WITHIN_HISTORY_SQL", "message", 1, Floor, "the approval list and the waiting approvals of the inbox: an approval whose card the reader cannot read is no row; a yes or no, never content (#8126)"),
    ("crates/momo-agent/src/approval.rs", "count_pending_expression_cards_of_requester_in_tx", "message", 1, Machine, "an agent's proposal counts waiting cards; it returns a number, never a message"),
    ("crates/momo-agent/src/approval.rs", "approval_page", "message", 1, Floor, "approval list route"),
    ("crates/momo-agent/src/card_suggest.rs", "suggestion_requester_in_tx", "message", 1, Machine, "agent tools and team AI"),
    ("crates/momo-agent/src/dm_follow.rs", "load_what_it_comes_after_in_tx", "message", 8, Write, "agent mention routing at send, in the sender's own transaction: who wrote the quoted line and the newest line of somebody else, whom that one answered, the last of the sender's own lines it was asked with, and whether anybody else has written since; ids, seqs and times, never content (#8097)"),
    ("crates/momo-agent/src/dm_follow.rs", "own_lines_since_in_tx", "message", 2, Write, "agent mention routing at send: the sender's own lines since they asked an agent, to read whom they were said to; nothing is returned to anybody (#8097)"),
    ("crates/momo-agent/src/dm_listen.rs", "mark_in_tx", "message", 2, Write, "agent mention routing at send, in the sender's own transaction: the time and the id of the line just sent, and whether it quotes somebody else, a yes or no; never content (#8097)"),
    ("crates/momo-agent/src/dm_listen.rs", "why_not_in_tx", "message", 2, Machine, "the worker asks whether the team AI may speak to a line where two people and it sit together, never a human 1:1: that line, and whether anybody has written since; nothing is returned to a person (#8097)"),
    ("crates/momo-agent/src/entangled.rs", "entangled_with_run_in_tx", "message", 1, Write, "reporting: whose press the server wrote a call for, the author id only, never sent; below the floor nobody is found and the report hides the reporter's name (#8175)"),
    ("crates/momo-agent/src/first_person.rs", "chain_origin_in_tx", "message", 1, Machine, "delegation and resume: the root trigger's author id and server-written markers, never content (#8096)"),
    ("crates/momo-agent/src/first_person.rs", "handed_over_run_in_tx", "message", 1, Machine, "the start of handed-over work: the seq and the author id of the line that handed it over, for the audit row, never content (#8097)"),
    ("crates/momo-agent/src/invited_request.rs", "asked_by_inviter_in_tx", "message", 1, Machine, "an agent that came in by an invite takes its job: the trigger's author id, for a yes or no; never content (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "cards_with_a_call_of_author_in_tx", "message", 1, Write, "agent mention routing at send: which channel cards (never a 1:1) the sender's own call in that thread waits for, ids only (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "fit_one_request_in_tx", "message", 1, Write, "agent mention routing at send: how long the sender's own waiting request is, a yes or no (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "invited_agents_awaiting_author_in_tx", "message", 2, Write, "agent mention routing at send: which agents hold the sender's own waiting request, ids only (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "joined_to_waiting_run_in_tx", "message", 1, Write, "a delete sends the same author's later lines on their way again, to the agent they were for; nothing is returned to a person (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "joined_words_in_tx", "message", 2, Machine, "an agent that came in by an invite takes its job: the lines its caller added to the request, under the agent's own read policy (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "take_waited_calls_in_tx", "message", 1, Write, "calls that waited for a channel card (never a 1:1) go to the agent they were for; nothing is returned to a person (#8092)"),
    ("crates/momo-agent/src/invited_request.rs", "waiting_request_of_author_in_tx", "message", 2, Write, "agent mention routing at send: the sender's own waiting request, ids only (#8092)"),
    ("crates/momo-agent/src/memory.rs", "active_channels", "message", 1, Machine, "memory worker; a human 1:1 is not memory-eligible"),
    ("crates/momo-agent/src/memory.rs", "backfill_floor_seq", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory.rs", "day_bounds", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory.rs", "pending_stats", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory.rs", "read_channel_window", "message", 1, Floor, "memory worker and the memory route"),
    ("crates/momo-agent/src/memory.rs", "read_evidence_refs", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory.rs", "read_range", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory.rs", "read_thread_window", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory.rs", "summary_allowed_ids", "message", 1, Machine, "memory worker; keeps only ids it already read, never widens"),
    ("crates/momo-agent/src/memory.rs", "thread_candidates", "message", 1, Machine, "memory worker"),
    ("crates/momo-agent/src/memory_suggest.rs", "resolve_evidence", "message", 1, Machine, "agent tool"),
    ("crates/momo-agent/src/message_copies.rs", "blank_copies_in_tx", "message", 1, Write, "a delete blanks what runs copied out of the message: ids only, nothing is returned (#8175)"),
    ("crates/momo-agent/src/message_copies.rs", "lock_runs_of_message_in_tx", "message", 2, Write, "a delete ends the runs behind the message: the message's run and its stream mark, never content. The author's delete asks is_own_live_message_in_tx first; for the reports desk the database named the message (#8175)"),
    ("crates/momo-agent/src/origin.rs", "keep_posting_run_in_tx", "message", 1, Machine, "Agent Port post: writes which run posted the line this transaction just inserted, by the agent that wrote it; nothing is returned (#8175)"),
    ("crates/momo-agent/src/run.rs", "ANSWER_PLACE_JOINS", "message", 2, Machine, "agent run answer place"),
    ("crates/momo-agent/src/run.rs", "request_cometto_reply_in_tx", "message", 1, Write, "reply place request: only whether this run already has a line of its own; no content and nothing returned to a person (#8097)"),
    ("crates/momo-agent/src/run.rs", "on_behalf_of_for_new_run_in_tx", "message", 1, Write, "run creation reads the waking message's author id only (#6184)"),
    ("crates/momo-agent/src/run.rs", "work_item_for_new_run_in_tx", "message", 1, Write, "run creation reads the waking message's channel and server-written work item id, only when it is a server template (#7263); nothing is returned to a reader"),
    ("crates/momo-agent/src/run_progress.rs", "ASKED_BY_VIEWER", "message", 1, Floor, "run progress list and calling an agent again: whether the reader wrote the call, a yes or no (#8092)"),
    ("crates/momo-agent/src/run_progress.rs", "progress_select_sql", "message", 1, Floor, "run progress reads: the id of an ended run's newest answer, in the reader's own tenant transaction with the requester bound; below the floor there is no id (#8072, dm_leave_conformance_pg `an_ended_runs_answer_below_the_floor_is_not_named`)"),
    ("crates/momo-agent/src/signal.rs", "load_signal_envelope_for_run_in_tx", "message", 1, Machine, "signal execution envelope read scoped to assigned agent's signal message in unarchived non-DM channel (#7755)"),
    ("crates/momo-agent/src/signal.rs", "load_signal_run_scope_in_tx", "message", 1, Machine, "signal execution scope check: trigger message id and thread root only, never content (#7755)"),
    ("crates/momo-agent/src/subscription.rs", "lock_and_find_recent_server_notice_in_tx", "message", 1, Write, "server notice dedupe"),
    ("crates/momo-agent/src/subscription_transition.rs", "inspect", "message", 1, Machine, "subscription worker"),
    ("crates/momo-agent/src/team_ai_task.rs", "delegation_counts_in_tx", "message", 1, Machine, "team AI limits"),
    ("crates/momo-agent/src/team_ai_task.rs", "running_counts_in_tx", "message", 1, Machine, "team AI limits"),
    ("crates/momo-agent/src/teammate_call.rs", "create_forward_request_in_tx", "message", 1, Machine, "confirm-first request: a hash of the called message's body pinned on the request row, never sent (#6760)"),
    ("bins/momo-server/src/routes/agent_mentions.rs", "attach_app_tool_grants_in_tx", "message", 1, Write, "ADR-0216 증보 R33: inside the agent job write, whether the trigger message was a person's own (sent_via NULL) — answers no one; a row it cannot see grants nothing"),
    ("bins/momo-server/src/routes/agent_mentions.rs", "forward_end_notice_in_tx", "message", 1, Write, "the end line's target check: the called message still there, before the line is written (#6760)"),
    ("crates/momo-agent/src/teammate_call.rs", "run_invokers_in_tx", "message", 1, Floor, "run progress reads: the trigger author of a run already listed to a channel reader, joined in the reader's tenant transaction (#6760)"),
    ("crates/momo-agent/src/teammate_call.rs", "run_trigger_author_in_tx", "message", 1, Machine, "Agent Port teammate-job guard: the run's trigger author id only, never sent (#6760)"),
    ("crates/momo-agent/src/teammate_call/server.rs", "pending_teammate_runs_in_tx", "message", 1, Machine, "disable only retires other callers' jobs using the trigger author id, never content (#7657)"),
    ("crates/momo-agent/src/teammate_call/server.rs", "queued_call_in_tx", "message", 1, Machine, "delivery rechecks the trigger author id, never content (#7657)"),
    ("crates/momo-agent/src/thread_wake.rs", "find_unclaimed_team_ai_turns_in_tx", "message", 2, Write, "agent mention routing at send: the sender's own waiting turns, ids only (#8097)"),
    ("crates/momo-agent/src/thread_wake.rs", "find_unclaimed_thread_run_in_tx", "message", 1, Write, "agent mention routing at send"),
    ("crates/momo-agent/src/thread_wake.rs", "load_thread_wake_target_in_tx", "message", 2, Write, "agent mention routing at send"),
    ("crates/momo-agent/src/welcome.rs", "welcome_opener_already_queued_in_tx", "message", 1, Write, "welcome opener dedupe"),
    ("crates/momo-expressions/src/set.rs", "prove_run", "message", 1, Floor, "expression set proof"),
    ("crates/momo-expressions/src/store.rs", "attachment_source", "attachment", 1, Floor, "the same statement joins message"),
    ("crates/momo-expressions/src/store.rs", "attachment_source", "message", 1, Floor, "the caller's own sent file"),
    ("crates/momo-messaging/src/agent_avatar.rs", "attachments_for_messages_in_tx", "attachment", 1, Machine, "Agent Port"),
    ("crates/momo-messaging/src/agent_avatar.rs", "attachments_for_messages_in_tx", "message", 1, Machine, "Agent Port"),
    ("crates/momo-messaging/src/agent_avatar.rs", "find_requester_attachment_for_in_tx", "attachment", 1, Machine, "Agent Port and team AI, whose read_attachment binds the person who asks (#8097)"),
    ("crates/momo-messaging/src/agent_avatar.rs", "find_requester_attachment_for_in_tx", "message", 1, Machine, "Agent Port and team AI, whose read_attachment binds the person who asks (#8097)"),
    ("crates/momo-messaging/src/agent_avatar.rs", "find_visible_image_attachment_in_tx", "attachment", 1, Machine, "Agent Port"),
    ("crates/momo-messaging/src/agent_avatar.rs", "find_visible_image_attachment_in_tx", "message", 1, Machine, "Agent Port"),
    ("crates/momo-messaging/src/agent_avatar.rs", "requester_of_run_in_tx", "message", 1, Machine, "Agent Port and agent tools"),
    ("crates/momo-messaging/src/agent_picture.rs", "agent_picture_binding_in_tx", "message", 1, Machine, "agent picture"),
    ("crates/momo-messaging/src/agent_picture.rs", "is_icon_run_in_tx", "message", 1, Machine, "agent picture: the run's own trigger marker, never content (#8158)"),
    ("crates/momo-agent/src/app_icon.rs", "take_call_in_tx", "attachment", 1, Machine, "app icon budget: a count (#8158)"),
    ("crates/momo-agent/src/app_icon.rs", "take_call_in_tx", "message", 1, Machine, "app icon budget: who wrote a run's trigger, never content (#8158)"),
    ("crates/momo-messaging/src/agent_port_picture.rs", "picture_ceiling_reached_in_tx", "attachment", 1, Machine, "Agent Port picture count (#6013)"),
    ("crates/momo-messaging/src/agent_port_picture.rs", "pictures_linkable_in_tx", "attachment", 1, Machine, "Agent Port picture bind (#6013)"),
    ("crates/momo-messaging/src/agent_port_picture.rs", "pictures_linkable_in_tx", "message", 1, Machine, "Agent Port retry check (#6013)"),
    ("crates/momo-messaging/src/approval_card.rs", "settle_approval_card_in_tx", "message", 1, Write, "approval card settle; returns ids only"),
    ("crates/momo-messaging/src/attachment.rs", "CHANNEL_MEDIA_SOURCE", "attachment", 1, Floor, "the same statement joins message (channel media list, ADR-0151 증보 11)"),
    ("crates/momo-messaging/src/attachment.rs", "CHANNEL_MEDIA_SOURCE", "message", 1, Floor, "channel media list and its count; the message read policy drops the lines below the floor"),
    ("crates/momo-messaging/src/attachment.rs", "PAGED_ATTACHMENT_JOIN", "attachment", 1, Gated, "joined onto a page of readable messages"),
    ("crates/momo-messaging/src/attachment.rs", "PAGED_ATTACHMENT_JOIN", "attachment_media", 1, Gated, "joined onto a page of readable messages"),
    ("crates/momo-messaging/src/attachment.rs", "channel_media_list_sql", "attachment_media", 1, Floor, "LEFT JOIN onto CHANNEL_MEDIA_SOURCE in the same statement"),
    ("crates/momo-messaging/src/attachment.rs", "link_attachments_in_tx_inner", "attachment", 2, Write, "binding the sender's uploads"),
    ("crates/momo-messaging/src/attachment.rs", "load_attachment_in_tx", "attachment", 1, Write, "the uploader's own file"),
    ("crates/momo-messaging/src/attachment.rs", "load_readable_attachment_in_tx", "attachment", 1, Floor, "LEFT JOIN message in the same statement"),
    ("crates/momo-messaging/src/attachment.rs", "load_readable_attachment_in_tx", "message", 1, Floor, "content and poster routes"),
    ("crates/momo-messaging/src/attachment.rs", "message_attachments_in_tx", "attachment", 1, Write, "projection of a message just written"),
    ("crates/momo-messaging/src/attachment.rs", "message_attachments_in_tx", "attachment_media", 1, Write, "projection of a message just written"),
    ("crates/momo-messaging/src/attachment.rs", "message_attachments_in_tx", "message", 1, Write, "projection of a message just written"),
    ("crates/momo-messaging/src/attachment.rs", "message_attachments_without_media_in_tx", "attachment", 1, Write, "projection of a message just written"),
    ("crates/momo-messaging/src/attachment.rs", "message_attachments_without_media_in_tx", "message", 1, Write, "projection of a message just written"),
    ("crates/momo-messaging/src/attachment.rs", "reported_attachments_in_tx", "attachment", 1, Gated, "the files of a case, by the ids in the copy the row policy just gave this administrator; the seat does not count (ADR-0241 D3, #8175)"),
    ("crates/momo-messaging/src/attachment.rs", "settle_upload_in_tx", "attachment", 2, Write, "the uploader's own upload status"),
    ("crates/momo-messaging/src/attachment_media.rs", "load_poster_in_tx", "attachment_media", 1, Gated, "after load_readable_attachment_in_tx"),
    ("crates/momo-messaging/src/attachment_media.rs", "set_attachment_media_in_tx", "attachment_media", 1, Write, "the uploader's unsent file"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "candidate_ids_sql", "attachment", 1, Machine, "reclaim sweeper"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "delete_file_and_row_in_tx", "attachment", 1, Machine, "reclaim sweeper, and the purge of old reports (#8175)"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "lock_attachment_in_tx", "attachment", 1, Machine, "reclaim sweeper, and the purge of old reports (#8175)"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "recheck_sql", "attachment", 1, Machine, "reclaim sweeper"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "taken_down_sql", "attachment", 1, Machine, "the purge of old reports, a loop of the server without a requester (#8175)"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "taken_down_sql", "message", 1, Machine, "the purge of old reports: is the file's message a tombstone, never content (#8175)"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "tally_sql", "attachment", 1, Machine, "reclaim sweeper"),
    ("crates/momo-messaging/src/attachment_reclaim.rs", "workspaces_sql", "attachment", 1, Machine, "reclaim sweeper"),
    ("crates/momo-messaging/src/channel_preview.rs", "preview_channel_in_tx", "attachment", 1, Floor, "the same statement joins message"),
    ("crates/momo-messaging/src/channel_preview.rs", "preview_channel_in_tx", "message", 1, Floor, "channel preview route (human only, open public channels)"),
    ("crates/momo-messaging/src/context_refresh.rs", "refresh_context_windows_in_tx", "message", 1, Machine, "a job is handed to an agent, or to our worker: its context window as it is now, only messages that window has, under the agent's own read policy (#8092)"),
    ("crates/momo-messaging/src/conversation_latest.rs", "LATEST_SQL", "attachment", 1, Floor, "counts files of the line the same statement read from message"),
    ("crates/momo-messaging/src/conversation_latest.rs", "LATEST_SQL", "message", 1, Floor, "newest line of each conversation (ADR-0239 D4): a person's app session only, and no row unless the bound requester is the viewer"),
    ("crates/momo-messaging/src/dm.rs", "LIST_DIRECT_MESSAGES_SQL", "message", 1, Floor, "DM list orders by latest readable message timestamp (ADR-0221 #5390); requester floor hides below-floor timestamps"),
    ("crates/momo-messaging/src/expression_make.rs", "message_is_make_request_in_tx", "message", 1, Write, "agent mention routing at send: whether the message just written carries the make marker, never content (#8136)"),
    ("crates/momo-messaging/src/expression_make.rs", "trigger_make_request_in_tx", "message", 1, Machine, "hosted expression door: the run's own trigger marker, never content (#8136)"),
    ("crates/momo-messaging/src/file_collection.rs", "CHANNEL_FILE_SOURCE", "attachment", 1, Floor, "channel file list joins live message and active membership with history_from_seq (ADR-0231 D7)"),
    ("crates/momo-messaging/src/file_collection.rs", "CHANNEL_FILE_SOURCE", "message", 1, Floor, "channel file list and its readable total; message policy and explicit history_from_seq drop below-floor lines"),
    ("crates/momo-messaging/src/file_collection.rs", "COLLECTION_ITEM_AUTHORIZED_FROM", "attachment", 1, Floor, "collection item read joins live message (or active messageless vault original) and active channel membership with history_from_seq (ADR-0231 D7 · #6702)"),
    ("crates/momo-messaging/src/file_collection.rs", "COLLECTION_ITEM_AUTHORIZED_FROM", "message", 1, Floor, "collection item read and counts; message policy and explicit history_from_seq drop below-floor lines"),
    ("crates/momo-messaging/src/file_collection.rs", "VAULT_ORIGINAL_AUTHORIZED_FROM", "attachment", 1, Floor, "messageless vault original read joins file_vault_original with a.message_id IS NULL and active non-guest anchor-channel membership (ADR-0231 증보 #6249 · #6702)"),
    ("crates/momo-messaging/src/file_collection.rs", "check_vault_original_deletion_in_tx", "attachment", 1, Gated, "reads file_name only for primary deleters after inspect_vault_original_delete_in_tx verified live anchor-channel membership on a messageless vault original"),
    ("crates/momo-messaging/src/file_collection.rs", "list_channel_files_in_tx", "attachment_media", 1, Floor, "LEFT JOIN onto CHANNEL_FILE_SOURCE in the same statement"),
    ("crates/momo-messaging/src/file_collection.rs", "list_collections_with_items_in_tx", "attachment_media", 1, Floor, "LEFT JOIN onto COLLECTION_ITEM_AUTHORIZED_FROM in the same statement"),
    ("crates/momo-messaging/src/file_collection.rs", "list_vault_originals_in_tx", "attachment_media", 1, Floor, "LEFT JOIN onto VAULT_ORIGINAL_AUTHORIZED_FROM in the same statement"),
    ("crates/momo-messaging/src/file_collection.rs", "load_authorized_item_source_for_write_in_tx", "attachment", 1, Write, "collection item add/remove target check joins live message (with history_from_seq) or active vault original before write (#6702)"),
    ("crates/momo-messaging/src/file_collection.rs", "load_authorized_item_source_for_write_in_tx", "message", 1, Write, "collection item add/remove target check enforces live message + history_from_seq + message RLS floor before write (#6702)"),
    ("crates/momo-messaging/src/file_collection.rs", "load_readable_vault_original_in_tx", "attachment_media", 1, Floor, "LEFT JOIN onto VAULT_ORIGINAL_AUTHORIZED_FROM in the same statement"),
    ("crates/momo-messaging/src/file_collection.rs", "publish_vault_original_in_tx", "attachment", 1, Write, "locks the publisher's own complete unlinked attachment FOR UPDATE before inserting file_vault_original"),
    ("crates/momo-messaging/src/file_collection.rs", "visible_collection_cte_sql", "attachment", 1, Floor, "visible_item_events joins live message or vault original with active channel membership and history_from_seq before counting visible revision deltas (#6702)"),
    ("crates/momo-messaging/src/file_collection.rs", "visible_collection_cte_sql", "message", 1, Floor, "visible_item_events joins live message with history_from_seq and message RLS floor so hidden or below-floor events never advance revision or updated_at (#6702)"),
    ("crates/momo-messaging/src/hosted_inbox.rs", "append_message_reference_in_tx", "message", 1, Machine, "hosted agent inbox"),
    ("crates/momo-messaging/src/hosted_inbox.rs", "list_hosted_inbox_within_floors_in_tx", "message", 1, Machine, "hosted agent inbox: an agent bearer principal (no human requester, no agent in a human 1:1, D20); the read is only the author check of a connector-owner event, and message events in floored channels also pass message_ids_within_floor_in_tx"),
    ("crates/momo-messaging/src/huddle.rs", "write_ended_record_in_tx", "message", 2, Write, "the huddle end rewrites its own record message by the id the huddle row holds and checks whether a missed one was deleted (ADR-0122 D-H5), with the requester's floor and agent read boundary set aside for these statements only; nothing is returned to a person"),
    ("crates/momo-messaging/src/inbox.rs", "VISIBLE_FROM_WHERE", "message", 2, Floor, "inbox list and count"),
    ("crates/momo-messaging/src/interaction.rs", "body_is_in_tx", "message", 1, Write, "a slice of an agent's own answer: whether it closes with the words it has, after lock_message_in_tx; nothing is returned (#8175)"),
    ("crates/momo-messaging/src/interaction.rs", "channel_pins", "message", 1, Floor, "pin list"),
    ("crates/momo-messaging/src/interaction.rs", "channel_reaction_snapshot", "message", 1, Floor, "reaction list"),
    ("crates/momo-messaging/src/interaction.rs", "edit_message_in_tx", "message", 1, Write, "edit write after lock_message_in_tx"),
    ("crates/momo-messaging/src/interaction.rs", "emit_message_edited_batch_in_tx", "message", 1, Write, "re-emit server messages after a write, excluding deleted rows (#8080)"),
    ("crates/momo-messaging/src/interaction.rs", "forget_props_in_tx", "message", 2, Write, "what a delete leaves of `props`, read and written back under the lock of the delete; from the reports desk both read boundaries are set aside for the one message the case is about, and nothing of it is answered (#8175)"),
    ("crates/momo-messaging/src/interaction.rs", "grow_in_tx", "message", 1, Write, "an agent run writing its own message"),
    ("crates/momo-messaging/src/interaction.rs", "is_own_live_message_in_tx", "message", 1, Write, "delete target, asked before what it called is stopped; below the floor it is not theirs (#8175)"),
    ("crates/momo-messaging/src/interaction.rs", "locked_message_in_tx", "message", 1, Write, "edit, reaction and pin target"),
    ("crates/momo-messaging/src/interaction.rs", "make_tombstone_in_tx", "message", 1, Write, "delete write after lock_message_in_tx, or after the database named the message for the reports desk (#8175)"),
    ("crates/momo-messaging/src/interaction.rs", "message_props_in_tx", "message", 1, Write, "card props write"),
    ("crates/momo-messaging/src/interaction.rs", "open_stream_message", "message", 1, Floor, "agent run stream, by its run or by its id; also read by the deliver and message routes, and where such a message is stopped (#8175)"),
    ("crates/momo-messaging/src/interaction.rs", "reread_interaction_in_tx", "message", 1, Write, "re-read after a write"),
    ("crates/momo-messaging/src/interaction.rs", "server_template_refusal_in_tx", "message", 1, Write, "edit refusal reads the target's sent_via marker only, after the author check (#7263)"),
    ("crates/momo-messaging/src/interaction.rs", "set_pin_in_tx", "message", 1, Write, "pin target"),
    ("crates/momo-messaging/src/memory.rs", "attach_evidence", "message", 1, Floor, "memory route; a human 1:1 is not memory-eligible"),
    ("crates/momo-messaging/src/memory.rs", "evidence_for_digests_in_tx", "message", 1, Floor, "memory route"),
    ("crates/momo-messaging/src/memory.rs", "evidence_for_items_in_tx", "message", 1, Floor, "memory route"),
    ("crates/momo-messaging/src/memory.rs", "get_serving_in_tx", "message", 1, Floor, "memory route"),
    ("crates/momo-messaging/src/mention_renotify.rs", "LATEST_VALID_MENTION_RENOTIFY_SQL", "message", 1, Floor, "recipient-only inbox mention renotify lookup joins live non-DM message in the recipient's tenant tx (#7508)"),
    ("crates/momo-messaging/src/mention_renotify.rs", "request_mention_renotify_in_tx", "message", 1, Write, "mention renotify target check in the caller's tenant tx; non-DM active channel member author only, below-floor or missing answers the same 404 (#7508)"),
    ("crates/momo-messaging/src/message.rs", "PAGED_QUOTE_JOIN", "message", 1, Floor, "quote on a history page"),
    ("crates/momo-messaging/src/message.rs", "agent_auto_reply_streak_in_tx", "message", 2, Machine, "agent-to-agent gate"),
    ("crates/momo-messaging/src/message.rs", "agent_context_window_for_chain_in_tx", "message", 4, Floor, "agent context; also read by the mention route"),
    ("crates/momo-messaging/src/message.rs", "agent_signal_thread_context_window_in_tx", "message", 2, Machine, "signal execution context window scoped strictly to one signal thread in an unarchived non-DM channel (#7755)"),
    ("crates/momo-messaging/src/message.rs", "already_said_in_tx", "message", 1, Write, "send retry in a DM that takes nothing new: whether the author's own id is there; the row itself is read by the insert (#8175)"),
    ("crates/momo-messaging/src/message.rs", "channel_page_for_thread_sql", "message", 1, Floor, "agent port history narrowed in SQL to a single signal thread (#7755)"),
    ("crates/momo-messaging/src/message.rs", "channel_page_sql", "message", 1, Floor, "history"),
    ("crates/momo-messaging/src/message.rs", "agent_read_floor_predicate", "message", 1, Floor, "the valid-call thread condition of the agent port read floor, spliced into the two floored reads below (#6996)"),
    ("crates/momo-messaging/src/message.rs", "channel_page_within_floor_sql", "message", 1, Floor, "agent port history under the stored channel read tier"),
    ("crates/momo-messaging/src/message.rs", "client_msg_id_of", "message", 1, Write, "send retry"),
    ("crates/momo-messaging/src/message.rs", "find_client_message_in_tx", "message", 1, Machine, "agent gateway and tools"),
    ("crates/momo-messaging/src/message.rs", "find_message_in_tx", "message", 1, Floor, "approval and mention routes"),
    ("crates/momo-messaging/src/message.rs", "forget_quoted_call_in_tx", "message", 1, Write, "a delete takes the excerpt of the call out of the props of what its runs posted; by the ids of those runs, nothing is returned (#8175)"),
    ("crates/momo-messaging/src/message.rs", "hold_message_in_tx", "message", 1, Write, "a run is about to be made for a message that was found: keeps a delete out until it is (#8175)"),
    ("crates/momo-messaging/src/message.rs", "insert_message_in_tx", "message", 1, Write, "send retry re-read (409 below the floor)"),
    ("crates/momo-messaging/src/message.rs", "list_messages", "message", 1, Floor, "history"),
    ("crates/momo-messaging/src/message.rs", "message_ids_in_thread_in_tx", "message", 1, Machine, "signal execution snapshot filter returning message ids belonging to the signal thread only (#7755)"),
    ("crates/momo-messaging/src/message.rs", "message_ids_within_floor_in_tx", "message", 1, Floor, "a job's queued snapshot held to the agent port read floor (#6996)"),
    ("crates/momo-messaging/src/message.rs", "patch_and_prune_message_props_in_tx", "message", 1, Write, "card props write"),
    ("crates/momo-messaging/src/message.rs", "patch_message_props_in_tx", "message", 1, Write, "card props write"),
    ("crates/momo-messaging/src/message.rs", "settle_hosted_seat_request_card_in_tx", "message", 1, Write, "hosted seat request card status sync in place (#7527)"),
    ("crates/momo-messaging/src/message.rs", "thread_replies_sql", "message", 1, Floor, "thread replies"),
    ("crates/momo-messaging/src/message.rs", "thread_replies_within_floor_sql", "message", 1, Floor, "thread replies under the agent port read floor (#7437): one message statement in the tenant transaction, so the leave-floor policy applies when a human requester is bound, same as thread_replies_sql"),
    ("crates/momo-messaging/src/message.rs", "thread_root_state_in_tx", "message", 1, Write, "reply root check (404 below the floor)"),
    ("crates/momo-messaging/src/message_origin.rs", "MESSAGE_ORIGIN_SQL", "message", 1, Machine, "Agent Port message origin projection (#6710)"),
    ("crates/momo-messaging/src/message_ref.rs", "STUBS_FOR_VIEWER_SQL", "message", 1, Floor, "home, search, pins and quotes: the marks of lines already read in the same tenant transaction with the requester bound; no name, person or excerpt (#8175)"),
    ("crates/momo-messaging/src/message_ref.rs", "REF_VIEWER_CTES", "message", 1, Floor, "the one visible_message CTE every structured-ref judgment reads through, under the bound viewer floor (closed when unbound): RESOLVE_MESSAGE_REFS_SQL resolution (ADR-0226 D5/I8) and PICKS_READABLE_SQL, the agent's pick check at post time (#7206, D4)"),
    ("crates/momo-messaging/src/read_state.rs", "record_call_in_tx", "message", 2, Write, "quoted author and mention list at send"),
    ("crates/momo-messaging/src/read_state.rs", "speaks_to_another_in_tx", "message", 2, Write, "agent mention routing at send: does the sender's own message call or quote somebody else; it answers yes or no, never content (#8097)"),
    ("crates/momo-messaging/src/read_state.rs", "list_read_state", "message", 1, Floor, "heard_mentions_sql!: the number of calls after the reader's own position without the lines of whoever they blocked, in the read-state list and after a cursor is written; their own tenant transaction with the requester bound (#8175)"),
    ("crates/momo-messaging/src/read_state.rs", "recount_mentions_in_tx", "message", 1, Floor, "the number of calls after the reader's own position, in their own tenant transaction with the requester bound (#8175)"),
    ("crates/momo-messaging/src/read_state.rs", "update_read_cursor_with_intent_in_tx", "message", 1, Floor, "mention recount on read"),
    ("crates/momo-messaging/src/reminder.rs", "authorize_reminder_message_in_tx", "message", 1, Write, "reminder target"),
    ("crates/momo-messaging/src/report.rs", "reportable_message_in_tx", "message", 1, Floor, "the target of a report, in the reporter's own tenant transaction with the requester bound; below the floor it is the same 404 as an unknown id (#8175)"),
    ("crates/momo-messaging/src/report_desk.rs", "reported_message_now_in_tx", "message", 1, Gated, "the one message of a case the row policy just showed this administrator; both read boundaries are set aside for it, and all that is answered is whether it was changed or is gone, and the kind of its room (ADR-0241 D3, #8175)"),
    ("crates/momo-messaging/src/scheduled.rs", "reserve_attachments_in_tx", "attachment", 1, Write, "the author's own schedule"),
    ("crates/momo-messaging/src/scheduled.rs", "schedule_attachments_in_tx", "attachment", 1, Write, "the author's own schedule"),
    ("crates/momo-messaging/src/search.rs", "SEARCH_FROM", "message", 1, Floor, "search"),
    ("crates/momo-messaging/src/self_media.rs", "trigger_photo_in_tx", "attachment", 1, Machine, "agent self media"),
    ("crates/momo-messaging/src/status_reaction.rs", "answered_in_the_conversation", "message", 1, Floor, "the end of a run asks whether its answer stands in a DM with at most two people, a yes or no that only decides the check mark; nobody is handed anything (#8097)"),
    ("crates/momo-messaging/src/thread_follow.rs", "AUTO_FOLLOW_SQL", "message", 2, Write, "auto follow at send"),
    ("crates/momo-messaging/src/thread_follow.rs", "followed_unread_by_channel_in_tx", "message", 1, Floor, "followed thread counts"),
    ("crates/momo-messaging/src/thread_follow.rs", "mark_followed_threads_read_in_tx", "message", 1, Floor, "followed threads read"),
    ("crates/momo-messaging/src/thread_follow.rs", "thread_follow_views_in_tx", "message", 1, Floor, "followed thread list"),
    ("crates/momo-messaging/src/tool_message_retention.rs", "prune_expired_tool_messages_in_tx", "message", 2, Machine, "tool message payload retention sweep (#7414, ADR-0196 D29): the notifier tick, no human requester; selects agent-authored tool_call/tool_result rows past the window and blanks their payload; answers two counts only, no message content; no agent sits in a human 1:1 (D20)"),
    ("crates/momo-messaging/src/tool_message_retention.rs", "workspaces_with_expired_tool_messages", "message", 1, Machine, "tool message payload retention sweep (#7414, ADR-0196 D29): the notifier's cross-tenant read; answers workspace ids only, no message content"),
    ("crates/momo-messaging/src/word_filter.rs", "body_to_store_in_tx", "message", 1, Write, "whether an edit or a slice says what the message already says, after lock_message_in_tx; nothing is returned (#8175)"),
    ("crates/momo-outbox/src/agent_job.rs", "ASKED_BY", "message", 1, Machine, "the worker's claim with several seats: the author id of the message that started a job's run, to count whose turns run; ids only, never sent and never stored (#8097)"),
    ("crates/momo-outbox/src/gateway.rs", "CLAIMABLE_JOB_PREDICATE", "message", 1, Machine, "signal job claim predicate verifies the trigger message is live and undeleted; returns no message content (#7755)"),
    ("crates/momo-outbox/src/gateway.rs", "claim_hosted_gateway_jobs_in_tx", "message", 1, Machine, "teammate_call_stop_sql!: the claim predicate reads a resume job's run trigger author id only, never sent (#6760)"),
    ("crates/momo-push/src/judgment.rs", "judge_targets_for_source", "message", 4, Machine, "notifier; a push carries ids only"),
    ("crates/momo-push/src/live_activity.rs", "UPSERT_RUN_VISIBILITY_SQL", "message", 2, Write, "Live Activity PUT target check in the human caller's tenant tx with requester bound (#7520, ADR-0204 증보 8): two EXISTS checks on trigger_message_id (author and history_from_seq + message RLS floor) read no message content; below-floor or unauthorized answers the same 404 as an unknown run, and the response carries closed status/ids/timestamps only"),
    ("crates/momo-push/src/live_activity.rs", "resolve_live_activity_status_in_tx", "message", 1, Floor, "Live Activity status reducer in the human caller's tenant tx with requester bound (#7520, ADR-0204 증보 8): EXISTS on trigger_message_id enforces history_from_seq + message RLS floor and reads no message content; below-floor or unauthorized fails closed (None), and output carries closed display status and timestamps only"),
    ("crates/momo-push/src/refine.rs", "refine_targets", "message", 1, Floor, "notifier and the presence route"),
    ("crates/momo-t3/src/display_control.rs", "stamp_control_window_on_cards_in_tx", "message", 1, Write, "work card stamp; returns ids only"),
    ("crates/momo-t3/src/lifecycle.rs", "create_local_pty_work_session_with_id_in_tx", "message", 1, Write, "work session create"),
    ("crates/momo-t3/src/lifecycle.rs", "create_work_session_with_id_in_tx", "message", 1, Write, "work session create"),
    ("crates/momo-t3/src/lifecycle.rs", "lock_work_session_detail_in_tx", "message", 1, Write, "work session lock"),
    ("crates/momo-t3/src/lifecycle.rs", "update_session_card_props_in_tx", "message", 1, Write, "work card props write"),
    ("crates/momo-t3/src/reattach.rs", "list_session_events_in_tx", "message", 1, Floor, "session events"),
    ("crates/momo-t3/src/reattach.rs", "load_session_reattach_state_in_tx", "message", 1, Floor, "session reattach"),
    ("crates/momo-t3/src/reattach.rs", "reattach_columns", "message", 1, Floor, "session reattach"),
    ("crates/momo-t3/src/work_board.rs", "SELECT", "message", 2, Floor, "work board"),
    ("crates/momo-t3/src/session_name.rs", "forget_names_of_message_in_tx", "message", 1, Write, "a delete finds the works that came out of the message, by the card that quotes it: ids only, nothing is returned (#8175)"),
    ("crates/momo-t3/src/session_name.rs", "messages_with_names_in_tx", "message", 2, Machine, "messages deleted earlier: which of these ids a finished work is still named after (#8175)"),
    ("crates/momo-t3/src/session_name.rs", "rename_in_tx", "message", 1, Write, "the fixed name on the card of a work whose call is deleted; returns nothing (#8175)"),
    ("crates/momo-t3/src/session_name.rs", "work_approved_on_a_deleted_card_in_tx", "message", 1, Write, "a session that ends or is to be taken up: whether the card it was approved on is deleted; answers the work's id only (#8175)"),
    ("crates/momo-t3/src/session_name.rs", "work_called_from_a_deleted_message_in_tx", "message", 2, Write, "a session that ends or is to be taken up: whether the message it was called from is deleted; answers the work's id only (#8175)"),
    ("crates/momo-t3/src/work_control.rs", "forget_words_of_message_in_tx", "message", 1, Write, "a delete takes the words of the message out of what it asked a host for: ids only, nothing is returned (#8175)"),
    ("crates/momo-t3/src/work_control.rs", "message_of_control_is_deleted_in_tx", "message", 1, Machine, "a host opening or refusing what a control asks for: whether the message behind it is deleted; answers yes or no (#8175)"),
    ("crates/momo-t3/src/work_control.rs", "messages_with_words_in_tx", "message", 1, Machine, "messages deleted earlier: which of these ids the ledger still has words of (#8175)"),
    ("crates/momo-t3/src/work_control.rs", "settle_control_ack_in_tx", "message", 1, Machine, "a host's ack: whether the message behind the control is deleted; answers the control without its words (#8175)"),
    ("crates/momo-unfurl/src/remove.rs", "forget_cards_in_tx", "message_unfurl", 1, Write, "the cards of a message that is being deleted; returns nothing (#8175)"),
    ("crates/momo-unfurl/src/remove.rs", "message_channel", "message", 1, Floor, "card list and removal check"),
    ("crates/momo-unfurl/src/remove.rs", "remove_unfurls_in_tx", "message_unfurl", 1, Write, "the author removing cards"),
    ("crates/momo-unfurl/src/store.rs", "list_unfurls_in_tx", "message_unfurl", 1, Gated, "after message_channel; the unfurl worker"),
    ("crates/momo-unfurl/src/store.rs", "load_message", "message", 1, Machine, "unfurl worker"),
    ("crates/momo-unfurl/src/store.rs", "load_unfurl_in_tx", "message", 1, Floor, "card picture and icon (D17)"),
    ("crates/momo-unfurl/src/store.rs", "load_unfurl_in_tx", "message_unfurl", 1, Floor, "EXISTS message in the same statement"),
    ("crates/momo-unfurl/src/store.rs", "record_measured_size", "message_unfurl", 1, Write, "measured picture size after load_unfurl_in_tx; returns nothing"),
    ("crates/momo-unfurl/src/worker.rs", "commit_cards", "message_unfurl", 1, Machine, "unfurl worker: takes its own cards back when the message was deleted meanwhile (#8175)"),
    ("crates/momo-webhook/src/raw_payload.rs", "load_readable_raw_payload_in_tx", "message", 1, Floor, "raw webhook payload read joins live message and current channel membership with history_from_seq (#6711)"),
    ("crates/momo-webhook/src/signal_dispatch.rs", "notify_signal_assignee_inbox_as_of_in_tx", "message", 1, Write, "paused/failed/15m-unclaimed signal projects 1 inbox_item row for the assigned human from the immutable signal message in a non-DM channel without mutating message (#7786 · #7947)"),
    ("crates/momo-webhook/src/subscriptions.rs", "load_delivery_target", "message", 1, Machine, "outbound webhook sender worker resolves v1 envelope actor/origin and message.created body (only when subscription.include_body is true); no human requester, and live public-channel/no-connector egress is re-checked by is_delivery_eligible (#7660, #7720, #6690)"),
    ("crates/momo-workspace-actions/src/action_resolve.rs", "resolve_pin_target_scoped_in_tx", "attachment", 2, Floor, "the same statement joins message"),
    ("crates/momo-workspace-actions/src/action_resolve.rs", "resolve_pin_target_scoped_in_tx", "message", 1, Floor, "workspace action target"),
    ("crates/momo-workspace-actions/src/cometto_scripted.rs", "lock_and_find_recent_scripted_in_tx", "message", 1, Machine, "default identity's scripted-line throttle: an EXISTS over its own lines, no body leaves"),
    ("crates/momo-workspace-actions/src/cometto_scripted.rs", "trigger_thread_in_tx", "message", 1, Machine, "default identity's call path: the calling message's root_id only, no body leaves"),
    ("crates/momo-workspace-actions/src/team_ai.rs", "recent_requests_by_in_tx", "message", 1, Machine, "team AI"),
    ("crates/momo-workspace-actions/src/team_ai_attachments.rs", "readable_attachments_in_tx", "attachment", 1, Machine, "team AI"),
    ("crates/momo-workspace-actions/src/team_ai_attachments.rs", "readable_attachments_in_tx", "message", 1, Machine, "team AI"),
    ("crates/momo-workspace-actions/src/team_ai_conversation.rs", "ATTACHED", "attachment", 2, Gated, "team AI in a conversation of at most two people: how many pictures and files hang on a message the same statement already read below the policy, two numbers (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_conversation.rs", "MOMENT_SQL", "message", 1, Floor, "team AI in a conversation of at most two people: the message being answered; the worker binds the requester and the helper for this transaction and reads as momo_helper_read, and without both no row comes back (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_conversation.rs", "clean_lines_in_tx", "message", 3, Floor, "team AI in a conversation of at most two people: the requester's own lines, the answers to them, and which of their messages were taken back (a seq and a time), behind MOMENT_SQL in the same transaction (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_conversation.rs", "everybody_in_tx", "message", 1, Floor, "team AI in a conversation of at most two people: the read_conversation tool, behind MOMENT_SQL in the same transaction (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_conversation/heard.rs", "last_lines_in_tx", "message", 1, Floor, "team AI in a conversation of two people where it answers without being called: the last lines since that was turned on, behind MOMENT_SQL in the same transaction (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_request.rs", "request_text_in_tx", "message", 2, Machine, "team AI: the requester's own messages one turn answers; at send the same read, by their author with the requester bound, only measures the length (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_tools.rs", "read_channel", "message", 1, Floor, "team AI read tool: the worker binds the person who asks for this transaction and reads as momo_helper_read (#8097)"),
    ("crates/momo-workspace-actions/src/team_ai_tools.rs", "read_thread", "message", 1, Floor, "team AI read tool: the worker binds the person who asks for this transaction and reads as momo_helper_read (#8097)"),
];

type Key = (String, String, String);

fn server_rust_root() -> PathBuf {
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
}

/// `fn NAME` at any depth; `const`/`static NAME` only at column 0 (a const inside a function body
/// belongs to that function).
fn item_name(line: &str) -> Option<String> {
    let top_level = !line.starts_with(' ') && !line.starts_with('\t');
    let mut words = line.split_whitespace().peekable();
    while let Some(word) = words.next() {
        let word = word
            .trim_start_matches("pub(crate)")
            .trim_start_matches("pub(super)");
        match word {
            "" | "pub" | "async" | "unsafe" | "extern" => continue,
            "const" | "static" => {
                if words.peek() == Some(&"fn") {
                    continue;
                }
                if !top_level {
                    return None;
                }
                return words.next().map(identifier);
            }
            "fn" => return words.next().map(identifier),
            _ => return None,
        }
    }
    None
}

fn identifier(word: &str) -> String {
    word.chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect()
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// The keywords a table reference follows. `UPDATE` reads the rows its `WHERE`/`RETURNING` touch
/// (the `SELECT` policy applies), `TABLE x` is `SELECT * FROM x`.
const TABLE_KEYWORDS: &[&str] = &["from", "join", "table", "update"];

/// A table reference starting at `cursor`: an optional `ONLY`, an optional `public.` schema, and
/// the name, each optionally double-quoted (`"message"`, also escaped as `\"message\"` inside a Rust
/// string). Returns the name (lower case, unquoted) and where it ends.
fn table_ref(lower: &str, mut cursor: usize) -> Option<(String, usize)> {
    let bytes = lower.as_bytes();
    let skip_space = |mut at: usize| {
        while at < bytes.len() && bytes[at].is_ascii_whitespace() {
            at += 1;
        }
        at
    };
    let word = |at: usize| -> (String, usize) {
        let mut at = at;
        while at < bytes.len() && (bytes[at] == b'\\' || bytes[at] == b'"') {
            at += 1;
        }
        let end = (at..bytes.len())
            .find(|&i| !is_word(bytes[i]))
            .unwrap_or(bytes.len());
        let name = lower[at..end].to_string();
        let mut after = end;
        while after < bytes.len() && (bytes[after] == b'\\' || bytes[after] == b'"') {
            after += 1;
        }
        (name, after)
    };
    cursor = skip_space(cursor);
    let (mut name, mut end) = word(cursor);
    if name == "only" {
        let (next, next_end) = word(skip_space(end));
        name = next;
        end = next_end;
    }
    if name == "public" && bytes.get(end) == Some(&b'.') {
        let (next, next_end) = word(end + 1);
        name = next;
        end = next_end;
    }
    (!name.is_empty()).then_some((name, end))
}

/// Skip a balanced `( … )` at `at` (a function call or a subquery in a `FROM` list).
fn skip_parens(bytes: &[u8], mut at: usize) -> usize {
    let mut depth = 0i32;
    while at < bytes.len() {
        match bytes[at] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
        at += 1;
    }
    at
}

/// Tracked tables in one (already joined) line: named right after `FROM`, `JOIN`, `TABLE` or
/// `UPDATE` (with `ONLY`, a `public.` schema or double quotes), and every further table of a
/// comma-separated `FROM` list (`FROM channel c, message m`). `String::from(message)` is not a read:
/// the keyword must be followed by whitespace.
fn reads_in(line: &str) -> Vec<&'static str> {
    let lower = line.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut found = Vec::new();
    let mut push = |name: &str| {
        if let Some(tracked) = TRACKED.iter().find(|tracked| **tracked == name) {
            found.push(*tracked);
        }
    };
    for keyword in TABLE_KEYWORDS {
        let mut start = 0;
        while let Some(offset) = lower[start..].find(keyword) {
            let at = start + offset;
            start = at + keyword.len();
            if at > 0 && is_word(bytes[at - 1]) {
                continue;
            }
            if start >= bytes.len() || !bytes[start].is_ascii_whitespace() {
                continue;
            }
            let Some((name, mut end)) = table_ref(&lower, start) else {
                continue;
            };
            push(&name);
            if *keyword != "from" {
                continue;
            }
            // A comma-separated FROM list: after each reference (a call or subquery in parentheses,
            // an optional `AS` alias and column list), a comma starts the next reference.
            loop {
                let mut at = end;
                while at < bytes.len() && bytes[at].is_ascii_whitespace() {
                    at += 1;
                }
                if bytes.get(at) == Some(&b'(') {
                    at = skip_parens(bytes, at);
                }
                let (alias, alias_end) = table_ref(&lower, at).unwrap_or_default();
                if alias == "as" {
                    at = table_ref(&lower, alias_end).map_or(alias_end, |(_, e)| e);
                } else if !alias.is_empty()
                    && !matches!(
                        alias.as_str(),
                        "where"
                            | "join"
                            | "left"
                            | "right"
                            | "inner"
                            | "full"
                            | "cross"
                            | "on"
                            | "group"
                            | "order"
                            | "limit"
                            | "for"
                            | "union"
                            | "natural"
                            | "lateral"
                            | "returning"
                            | "having"
                            | "window"
                            | "offset"
                    )
                {
                    at = alias_end;
                }
                while at < bytes.len() && bytes[at].is_ascii_whitespace() {
                    at += 1;
                }
                if bytes.get(at) == Some(&b'(') {
                    at = skip_parens(bytes, at);
                    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
                        at += 1;
                    }
                }
                if bytes.get(at) != Some(&b',') {
                    break;
                }
                let Some((next, next_end)) = table_ref(&lower, at + 1) else {
                    break;
                };
                if next == "lateral" {
                    break;
                }
                push(&next);
                end = next_end;
            }
        }
    }
    found
}

/// Where a source line ends, lexically: in code, inside a `"…"` string, or inside a raw string
/// `r#…"…"#…` (with its number of `#`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lex {
    Code,
    Str,
    Raw(usize),
}

/// The lexical state at the end of `line`, starting from `state`. A `//` comment in code ends the
/// line; char literals (`'"'`) and lifetimes are not strings.
fn lex_line(line: &str, mut state: Lex) -> Lex {
    let bytes = line.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        match state {
            Lex::Str => match bytes[at] {
                b'\\' => at += 2,
                b'"' => {
                    state = Lex::Code;
                    at += 1;
                }
                _ => at += 1,
            },
            Lex::Raw(hashes) => {
                if bytes[at] == b'"'
                    && bytes.len() >= at + 1 + hashes
                    && bytes[at + 1..at + 1 + hashes].iter().all(|b| *b == b'#')
                {
                    state = Lex::Code;
                    at += 1 + hashes;
                } else {
                    at += 1;
                }
            }
            Lex::Code => match bytes[at] {
                b'/' if bytes.get(at + 1) == Some(&b'/') => return Lex::Code,
                b'"' => {
                    state = Lex::Str;
                    at += 1;
                }
                b'r' if (at == 0 || !is_word(bytes[at - 1]))
                    && matches!(bytes.get(at + 1), Some(b'"') | Some(b'#')) =>
                {
                    let mut hashes = 0;
                    let mut cursor = at + 1;
                    while bytes.get(cursor) == Some(&b'#') {
                        hashes += 1;
                        cursor += 1;
                    }
                    if bytes.get(cursor) == Some(&b'"') {
                        state = Lex::Raw(hashes);
                        at = cursor + 1;
                    } else {
                        at += 1;
                    }
                }
                b'\'' => {
                    // '"', '\'' and '\\' are char literals; anything else here is a lifetime.
                    if bytes.get(at + 1) == Some(&b'\\') {
                        at += 2;
                        while at < bytes.len() && bytes[at] != b'\'' {
                            at += 1;
                        }
                        at += 1;
                    } else if bytes.get(at + 2) == Some(&b'\'') {
                        at += 3;
                    } else {
                        at += 1;
                    }
                }
                _ => at += 1,
            },
        }
    }
    state
}

/// Does `text` end with a keyword a table name follows (at a word boundary)?
fn ends_with_keyword(text: &str) -> bool {
    let tail = text.trim_end().to_ascii_lowercase();
    TABLE_KEYWORDS.iter().chain(["only"].iter()).any(|keyword| {
        tail.ends_with(keyword)
            && tail[..tail.len() - keyword.len()]
                .bytes()
                .last()
                .is_none_or(|b| !is_word(b))
    })
}

/// Is the table name of this line's last SQL keyword on the next line? Either the line ends inside
/// a (raw) string right after the keyword, or a string closes right after it (`"… FROM ",` — the
/// next piece of a `concat!` or of an adjacent literal).
fn continues_on_next_line(line: &str, end: Lex) -> bool {
    let text = line.trim_end().trim_end_matches('\\');
    match end {
        Lex::Str | Lex::Raw(_) => ends_with_keyword(text),
        Lex::Code => {
            let before = text.trim_end_matches(',').trim_end();
            before
                .strip_suffix('"')
                .is_some_and(|inside| !inside.ends_with('\\') && ends_with_keyword(inside))
        }
    }
}

/// The gap between two Rust string literals of one SQL text (`"… FROM ", "message …"` in a
/// `concat!`, or `"… FROM " "message"` once two lines are joined) read as one space.
fn close_literal_gaps(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'"' && (index == 0 || bytes[index - 1] != b'\\') {
            let mut next = index + 1;
            while next < bytes.len() && bytes[next].is_ascii_whitespace() {
                next += 1;
            }
            if next < bytes.len() && bytes[next] == b',' {
                next += 1;
                while next < bytes.len() && bytes[next].is_ascii_whitespace() {
                    next += 1;
                }
            }
            if next > index + 1 && next < bytes.len() && bytes[next] == b'"' {
                out.push(' ');
                index = next + 1;
                continue;
            }
        }
        out.push(bytes[index] as char);
        index += 1;
    }
    out
}

/// Every tracked read of one source file, by enclosing item and table. A string continued with a
/// trailing `\` is read as one line, so `FROM \` + `message` on the next line is still a read.
fn scan_source(text: &str) -> BTreeMap<(String, String), usize> {
    let raw: Vec<&str> = text.lines().collect();
    let mut out = BTreeMap::new();
    let mut item = String::from("<module>");
    let mut depth: i64 = 0;
    let mut skip_until: Option<i64> = None;
    let mut cfg_test = false;
    let mut index = 0;
    let mut lex = Lex::Code;
    while index < raw.len() {
        let mut line = raw[index].to_string();
        lex = lex_line(raw[index], lex);
        while (line.trim_end().ends_with('\\') || continues_on_next_line(&line, lex))
            && index + 1 < raw.len()
        {
            index += 1;
            lex = lex_line(raw[index], lex);
            let kept = line.trim_end().trim_end_matches('\\').to_string();
            line = format!("{kept} {}", raw[index].trim());
        }
        let line = close_literal_gaps(&line);
        index += 1;
        let trimmed = line.trim();
        let opens = line.matches('{').count() as i64;
        let closes = line.matches('}').count() as i64;
        if let Some(floor) = skip_until {
            depth += opens - closes;
            if depth <= floor {
                skip_until = None;
            }
            continue;
        }
        if trimmed.starts_with("#[cfg(test)]") {
            cfg_test = true;
            continue;
        }
        if cfg_test && !trimmed.is_empty() && !trimmed.starts_with("#[") {
            cfg_test = false;
            let module = trimmed
                .strip_prefix("pub ")
                .unwrap_or(trimmed)
                .starts_with("mod ");
            if module && opens > 0 {
                let floor = depth;
                depth += opens - closes;
                if depth > floor {
                    skip_until = Some(floor);
                }
                continue;
            }
        }
        depth += opens - closes;
        if let Some(name) = item_name(&line) {
            item = name;
        }
        if trimmed.starts_with("//") {
            continue;
        }
        for table in reads_in(&line) {
            *out.entry((item.clone(), table.to_string())).or_insert(0) += 1;
        }
    }
    out
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

/// `server-rust/{bins,crates}/<crate>/src/**/*.rs`.
fn scan_tree(root: &Path) -> BTreeMap<Key, usize> {
    let mut out = BTreeMap::new();
    for group in ["bins", "crates"] {
        let Ok(crates) = std::fs::read_dir(root.join(group)) else {
            panic!("{} is not readable", root.join(group).display());
        };
        for krate in crates.flatten() {
            let mut files = Vec::new();
            rust_files(&krate.path().join("src"), &mut files);
            for file in files {
                let text = std::fs::read_to_string(&file).expect("read a source file");
                let rel = file
                    .strip_prefix(root)
                    .expect("under server-rust")
                    .to_string_lossy()
                    .replace('\\', "/");
                for ((item, table), count) in scan_source(&text) {
                    out.insert((rel.clone(), item, table), count);
                }
            }
        }
    }
    out
}

fn table() -> BTreeMap<Key, usize> {
    let mut out = BTreeMap::new();
    for (file, item, table, count, _, why) in PATHS {
        assert!(!why.is_empty(), "{file} {item}: a row says why");
        let key = (file.to_string(), item.to_string(), table.to_string());
        assert!(
            out.insert(key, *count).is_none(),
            "{file} {item} {table}: one row per read site"
        );
    }
    out
}

/// What the source has and the table does not, and the other way round.
fn differences(found: &BTreeMap<Key, usize>, listed: &BTreeMap<Key, usize>) -> Vec<String> {
    let mut out = Vec::new();
    for (key, count) in found {
        match listed.get(key) {
            None => out.push(format!(
                "unclassified: (\"{}\", \"{}\", \"{}\", {count}, <class>, \"<why>\")",
                key.0, key.1, key.2
            )),
            Some(listed) if listed != count => out.push(format!(
                "count changed: {} {} {}: source {count}, table {listed}",
                key.0, key.1, key.2
            )),
            Some(_) => {}
        }
    }
    for key in listed.keys() {
        if !found.contains_key(key) {
            out.push(format!("stale row: {} {} {}", key.0, key.1, key.2));
        }
    }
    out
}

#[test]
fn every_message_read_in_the_server_source_is_classified() {
    let found = scan_tree(&server_rust_root());
    assert!(
        found.len() >= 100,
        "the scan must see the server's reads, saw {}",
        found.len()
    );
    let problems = differences(&found, &table());
    assert!(
        problems.is_empty(),
        "every read of message or of a content copy needs a row in PATHS (ADR-0177 D17 길 전수 표):\n{}",
        problems.join("\n")
    );
    for class in [Floor, Gated, Write, Machine] {
        assert!(
            PATHS.iter().any(|row| row.4 == class),
            "{class:?} is in use"
        );
    }
}

#[test]
fn an_unclassified_read_turns_the_inventory_red() {
    let listed = table();
    let mut found = scan_tree(&server_rust_root());
    assert!(differences(&found, &listed).is_empty(), "baseline is green");

    // A new read in a new function: one more site than the table knows.
    let source = "pub async fn sneaky_page_in_tx(conn: &mut PgConnection) {\n\
                  \x20   sqlx::query(\"SELECT body FROM \\\n\
                  \x20        message WHERE channel_id = $1\");\n\
                  \x20   sqlx::query(\"SELECT title FROM message_unfurl WHERE id = $1\");\n\
                  }\n\
                  // SELECT body FROM message — a comment is not a read\n\
                  pub fn not_a_table() { let _ = \"FROM message_reminder JOIN messages\"; }\n\
                  #[cfg(test)]\n\
                  mod tests {\n\
                  \x20   fn helper() { let _ = \"SELECT 1 FROM message\"; }\n\
                  }\n\
                  fn after_the_tests() { let _ = \"x JOIN public.attachment a\"; }\n";
    let scanned = scan_source(source);
    let expected: BTreeMap<(String, String), usize> = [
        (("sneaky_page_in_tx", "message"), 1),
        (("sneaky_page_in_tx", "message_unfurl"), 1),
        (("after_the_tests", "attachment"), 1),
    ]
    .into_iter()
    .map(|((item, table), n)| ((item.to_string(), table.to_string()), n))
    .collect();
    assert_eq!(
        scanned, expected,
        "a split read is seen; comments, test modules and look-alike tables are not"
    );
    for ((item, table), count) in scanned {
        found.insert(
            (
                "crates/momo-messaging/src/sneaky.rs".to_string(),
                item,
                table,
            ),
            count,
        );
    }
    let problems = differences(&found, &listed);
    assert_eq!(problems.len(), 3, "{problems:#?}");
    assert!(problems.iter().all(|p| p.starts_with("unclassified")));

    // The other shapes a read can take: a comma join, `ONLY` with a quoted name, the pieces of a
    // `concat!`, a raw string split after `FROM`, `UPDATE … RETURNING`, `TABLE x`, and a copy table in
    // a comma join. A table name passed as a `format!` argument is NOT seen — the claim's scope
    // says so, and this control pins that limit.
    let shapes = r##"
pub async fn comma_join_in_tx() {
    sqlx::query("SELECT m.body FROM channel c, message m WHERE m.channel_id = c.id");
}
pub fn only_and_quoted() {
    let _ = "SELECT body FROM ONLY \"message\" WHERE id = $1";
}
pub fn split_concat() {
    let _ = concat!(
        "SELECT title FROM ",
        "message_unfurl WHERE id = $1",
    );
}
pub fn raw_multiline() {
    let _ = r#"SELECT a.name
        FROM
        attachment a"#;
}
pub fn update_returning() {
    let _ = "UPDATE message SET body = $2 WHERE id = $1 RETURNING body";
}
pub fn table_statement() {
    let _ = "TABLE attachment_media";
}
pub fn copy_in_a_list() {
    let _ = "SELECT a.name FROM unnest($1::uuid[]) AS r (id), attachment a WHERE a.id = r.id";
}
pub fn format_argument() {
    let _ = format!("SELECT body FROM {} WHERE id = $1", "message");
}
"##;
    let expected: BTreeMap<(String, String), usize> = [
        (("comma_join_in_tx", "message"), 1),
        (("only_and_quoted", "message"), 1),
        (("split_concat", "message_unfurl"), 1),
        (("raw_multiline", "attachment"), 1),
        (("update_returning", "message"), 1),
        (("table_statement", "attachment_media"), 1),
        (("copy_in_a_list", "attachment"), 1),
    ]
    .into_iter()
    .map(|((item, table), n)| ((item.to_string(), table.to_string()), n))
    .collect();
    assert_eq!(
        scan_source(shapes),
        expected,
        "each shape is one read; a format argument is not seen"
    );

    // A read that disappears leaves a stale row, and a second read in a listed function changes
    // its count: both are red too.
    let mut moved = scan_tree(&server_rust_root());
    let search = (
        "crates/momo-messaging/src/search.rs".to_string(),
        "SEARCH_FROM".to_string(),
        "message".to_string(),
    );
    moved.remove(&search);
    let history = (
        "crates/momo-messaging/src/message.rs".to_string(),
        "channel_page_sql".to_string(),
        "message".to_string(),
    );
    *moved.get_mut(&history).expect("history is listed") += 1;
    let problems = differences(&moved, &listed);
    assert_eq!(problems.len(), 2, "{problems:#?}");
}
