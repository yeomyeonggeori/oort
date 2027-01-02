//! `momo-messaging` — the messenger domain crate (ADR-0145 B안, batch B1).
//!
//! This crate is the **write-path spine**: the minimal identity + channel
//! surface the message write path requires, and the write path itself. It leans
//! entirely on the B0 shared infrastructure and never re-implements it:
//!
//! * RLS is wired only through [`momo_db::with_tenant_tx`] (invariant #6) — no
//!   query here sets `app.workspace_id` on its own.
//! * The outbox is written only through [`momo_outbox::emit_outbox`] (invariant
//!   #3) — this crate owns no `INSERT INTO outbox`.
//! * The broadcast payload uses the shared [`momo_wire::payload::BroadcastPayload`]
//!   DTO so server and relay/workd cannot drift.
//!
//! The invariant-bearing entry point is [`message::send_message`]; see that
//! module for the step-by-step mapping to Swift `MessageRoutes.swift:123-282`.
//!
//! * Action provenance is written only through [`momo_wire::record_provenance`]
//!   (ADR-0146, B2.5) — this crate owns no `INSERT INTO action_signature`, the
//!   same discipline it holds for the outbox. [`message::send_signed_message_in_tx`]
//!   is the signed twin of the spine; the unsigned path is untouched.
//!
//! **B1.2 adds the messenger's breadth** on top of that spine — [`dm`],
//! [`read_state`] (cursor + unread + the mention ledger) and [`search`] — under
//! the same rules. None of them opens a second write path: a DM is a `channel`
//! row the spine then serves unchanged, a read cursor is a `seq` on that spine's
//! counter, the mention pass runs inside the send transaction, and search is
//! read-only. The one outbox row B1.2 adds (the read-state broadcast) goes
//! through [`momo_outbox::emit_outbox`] like every other.
//!
//! **B5.2** adds exactly one read to this crate and no writes:
//! [`message::agent_context_window_in_tx`], the same-channel history window a
//! mention-triggered agent turn is assembled from (MOMO-302). It lives here
//! because it is a `message` read and this crate owns every `message` statement;
//! the agent-run half of mention routing stays in `momo-agent`, which owns
//! `agent_run` and — deliberately — no message SQL at all.
//!
//! **ADR-0151** adds [`attachment`] — every `attachment` statement, and the
//! binding step that runs inside the send transaction. It lives here rather than
//! in a crate of its own because the binding is part of the *message's*
//! transaction: a refused attachment has to roll the message back with it, and
//! that is only expressible where the send path already is. The bytes, by
//! contrast, are `momo-drive`'s and are deliberately not reachable from here —
//! this crate owns the ledger, that one owns the archive.
//!
//! **HD-1** restores the huddle lifecycle in [`huddle`]. Huddle state remains
//! PostgreSQL-owned and every live update uses the same transactional outbox;
//! LiveKit receives only a short-lived room grant. The pgvector memory plane
//! remains outside this crate.

pub mod agent_avatar;
pub mod agent_card;
/// #5371 (ADR-0151 증보 8): private on purpose (implementation review L-1). The only way in from another
/// crate is the names re-exported below, so a "no caller yet" guard that watches those names cannot be
/// walked around with a module path.
mod agent_picture;
// #6013 (ADR-0151 증보 10): the Agent Port agent's own picture road. Private like `agent_picture`: callers
// use the names exported below.
mod agent_port_picture;
/// ADR-0162 증보 8 / #6068 — the agent's own reactions through `oort_reaction_set`: what (R6), where
/// (R5), how many (R7) and the record (R11), in front of the REST path's own reaction statement.
pub mod agent_reaction;
mod agent_reaction_emoji;
pub mod approval_card;
pub mod archive_guard;
pub mod attachment;
pub mod attachment_media;
pub mod attachment_reclaim;
pub mod avatar_reclaim;
/// ADR-0217 증보 2026-12-28 (#8097) — whom a message is said to when nobody is tagged in it: the half read from words.
pub mod called;
pub mod channel;
pub mod channel_browse;
pub mod channel_icon;
pub mod channel_preview;
/// ADR-0216 D4 (#4660) — a developer token's channel restriction, as a domain argument.
pub mod channel_restriction;
pub mod channel_viewing;
/// #8092 — the context window of a job, brought up to date when the job is handed out.
pub mod context_refresh;
/// ADR-0239 D1 ~ D4 (#8126) — the newest line of every conversation a person is in.
pub mod conversation_latest;
pub mod dm;
/// ADR-0177 증보 D6·D7 / #4227 — a member's own DM closure watermark (no outbox fan-out, D10).
pub mod dm_closure;
/// ADR-0241 D6 (#8175) — whether something new may be said in a DM, asked by every way in.
pub mod dm_door;
/// ADR-0177 증보 2026-11-14 D15~D17 / #5822 — 1:1 「대화 나가기」: the requester's own read floor.
pub mod dm_leave;
pub mod error;
/// ADR-0218 §22 (#8136) — the marker of a words-only 「만들기」 request, and who may be believed about it.
pub mod expression_make;
/// ADR-0231 D1 · D6 · D7 (#6648) — channel file list and channel/workspace file collection reads.
pub mod file_collection;
/// ADR-0231 D2 · D4 · D5 · D7 (#7679) — per-channel file policy storage, defaults, and authority.
pub mod file_policy;
pub mod hosted_inbox;
pub mod huddle;
pub mod huddle_sweep;
pub mod identity;
pub mod inbox;
pub mod interaction;
pub mod invite_link;
/// ADR-0241 D7 (#8175) — what is left of the props of a message that was taken down.
pub mod kept_props;
/// ADR-0239 D7 (#8125) — the agent a person put on their button.
pub mod main_agent;
pub mod member_activity;
/// ADR-0174 증보 2026-11-30 S1~S4 · 증보 A S9 2 (#6667) — member-owned synced appearance document.
pub mod member_appearance;
pub mod member_avatar;
pub mod member_rename;
/// ADR-0196 / #3164 — team-memory digest + receipt reads and `mem_settings` writes (RLS only).
pub mod memory;
/// ADR-0199 증보 3 (#7508 A1) — privacy-preserving mention re-notification requests.
pub mod mention_renotify;
pub mod message;
/// ADR-0162 addendum (#6710) — server-derived message origin for agent read surfaces.
pub mod message_origin;
/// ADR-0226 D1 · D5 · D6 · D10 (#6366, R2) — structured message reference stubs and viewer-scoped resolution.
pub mod message_ref;
pub mod message_ref_sent;
pub mod name_guard;
pub mod notification_prefs;
pub mod notification_rule;
/// ADR-0208 — the owner-scope GUC (`app.member_id`) binders, shared by reminders and scheduled messages.
pub mod owner_scope;
pub mod presence;
pub mod read_state;
pub mod refine;
/// ADR-0175 / #1888 — personal message reminders (no outbox fan-out).
pub mod reminder;
pub mod report;
pub mod report_desk;
/// ADR-0208 / #4214 — scheduled messages: every `scheduled_message` statement (owner-scoped FORCE RLS).
pub mod scheduled;
pub mod search;
/// #4820 C2a — the short-lived, single-use address of the requester's own picture for the co-hosted
/// Hermes picture tool (ADR-0218 증보 G4·G8): token mint/redeem, the origin grammar, the log scrub.
pub mod self_media;
pub mod server_mark;
/// ADR-0177 / #1932 — member-owned sidebar sections (no outbox fan-out).
pub mod sidebar_prefs;
pub mod status_reaction;
/// ADR-0201 증보 v3 B10 / #4966 — the team AI's aliases follow its display name
/// (`sync_team_ai_aliases_in_tx`, migration 166).
pub mod team_ai_alias;
/// ADR-0206 증보 1 / #4889 — who follows which thread (`thread_follow`, migration 164).
pub mod thread_follow;
/// ADR-0196 증보 2026-12-14 D29 · ADR-0200 (#7414) — 30-day retention of built-in agent
/// `tool_call` / `tool_result` message payloads (in-place blanking, zero outbox/edits).
pub mod tool_message_retention;
pub mod word_filter;
pub mod workspace_avatar;

pub use approval_card::settle_approval_card_in_tx;

pub use agent_avatar::{
    apply_avatar_image_in_tx, apply_human_avatar_image_in_tx, attachments_for_messages_in_tx,
    bind_staged_image_to_approval_in_tx, clear_avatar_image_in_tx,
    delete_staged_avatar_image_in_tx, find_requester_attachment_for_in_tx,
    find_requester_attachment_in_tx, find_visible_image_attachment_in_tx,
    image_attachments_for_messages_in_tx, is_avatar_preset, process_avatar_image,
    purge_stale_staged_avatar_images_in_tx, read_avatar_image_bytes_in_tx, read_avatar_image_in_tx,
    read_current_avatar_image_in_tx, requester_of_run_in_tx, stage_avatar_image_in_tx,
    staged_image_matches_pin_in_tx, wallpaper_attachment_allowed_in_tx, AgentAvatarBytes,
    AgentAvatarImage, AvatarAttachmentSource, AvatarImageRejected, ProcessedAvatar,
    RequesterAttachmentUse, AGENT_AVATAR_DECODE_ALLOC_LIMIT, AGENT_AVATAR_IN_MAX_BYTES_ATTACHMENT,
    AGENT_AVATAR_IN_MAX_BYTES_GENERATED, AGENT_AVATAR_IN_MAX_DIM, AGENT_AVATAR_IN_MAX_PIXELS,
    AGENT_AVATAR_OUT_MAX_BYTES, AGENT_AVATAR_OUT_MAX_DIM, AGENT_AVATAR_PRESETS,
    AGENT_AVATAR_SOURCES, AGENT_AVATAR_STAGED_TTL_HOURS, WALLPAPER_ATTACHMENT_MAX_BYTES,
};
pub use agent_card::{
    apply_agent_card_in_tx, lock_agent_card_in_tx, read_agent_card_in_tx, AgentCard,
    AgentCardPatch, CardStatusPatch, FieldPatch,
};
// Only what another crate calls (a route, the worker, a test). The predicate every call shares
// (`agent_picture_binding_in_tx`) and the struct it returns stay inside the module: nobody outside asks it
// directly, and a name that is not exported cannot be a caller. `tests/agent_picture_static_guards.rs` in
// `momo-agent-worker` reads this list and fails on a function that is exported and not watched.
pub use agent_picture::{
    icon_name, mint_in_tx as mint_agent_picture_in_tx,
    mint_with_ttl_in_tx as mint_agent_picture_with_ttl_in_tx, picture_name,
    record_picture_refused_in_tx, redeem_in_tx as redeem_agent_picture_in_tx,
    run_picture_ids_in_tx, write_picture_in_tx, write_pictures_in_tx, AgentPictureGrant,
    AgentPictureTarget, PictureWriteRefused, StoredPicture, AGENT_ICON_SHEET_PICTURES,
    AGENT_MEDIA_PATH_PREFIX, AGENT_MEDIA_TTL_SECS, AGENT_PICTURES_DAILY_CEILING,
    AGENT_PICTURES_PER_RUN, AGENT_PICTURE_MAX_INPUT_BYTES,
};
pub use agent_port_picture::{
    issue_in_tx as issue_agent_upload_in_tx,
    issue_with_ttl_in_tx as issue_agent_upload_with_ttl_in_tx, pictures_linkable_in_tx,
    record_upload_refused_in_tx, redeem_in_tx as redeem_agent_upload_in_tx, upload_picture_name,
    write_upload_picture_in_tx, AgentUploadGrant, AgentUploadTarget, StoredUploadPicture,
    UploadIssueRefused, UploadWriteRefused, AGENT_PORT_PICTURES_PER_AGENT_DAILY,
    AGENT_PORT_PICTURES_PER_MESSAGE, AGENT_UPLOADS_PATH_PREFIX, AGENT_UPLOAD_DAILY_ISSUES,
    AGENT_UPLOAD_LIVE_TOKENS, AGENT_UPLOAD_TTL_SECS, AGENT_UPLOAD_UNLINKED_PICTURES,
};
pub use archive_guard::{
    channel_archived_in_tx, channel_archived_key_share_in_tx, channel_archived_share_in_tx,
    CHANNEL_ARCHIVED_CODE, CHANNEL_ARCHIVED_MESSAGE,
};
pub use attachment::{
    channel_media_count_sql, channel_media_list_sql, clamp_channel_media_limit,
    count_channel_media_in_tx, create_pending_upload_in_tx, is_attachment_channel_member,
    keep_media_list_off_sequential_scans_in_tx, link_attachments_in_tx, list_channel_media_in_tx,
    load_attachment_in_tx, load_readable_attachment_in_tx, message_attachments_in_tx,
    message_attachments_without_media_in_tx, settle_upload_in_tx, validate_attachment_id_list,
    validate_attachment_mime, validate_attachment_name, Attachment, AttachmentLinkRejected,
    AttachmentMedia, AttachmentSpecInvalid, ChannelMediaItem, ChannelMediaPage, MessageAttachment,
    ATTACHMENT_TEXT_MAX_CHARS, CHANNEL_MEDIA_PAGE_DEFAULT, CHANNEL_MEDIA_PAGE_MAX,
    CHANNEL_MEDIA_TOTAL_CAP, MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_BYTES, MEDIA_KIND_IMAGE,
    MEDIA_KIND_VIDEO,
};
pub use attachment_media::{
    image_magic_matches, load_poster_in_tx, may_hold_media, require_image_mime, require_video_mime,
    set_attachment_media_in_tx, validate_image_declaration, validate_media_declaration,
    validate_poster, video_magic_matches, ImageDeclaration, MediaDeclaration, MediaRejected,
    MediaWrite, Poster, PosterImage, IMAGE_MIMES, MEDIA_PREFIX_BYTES, VIDEO_PREFIX_BYTES,
};
pub use channel::{
    add_channel_member_in_tx, archive_channel_in_tx, channel_summary_in_tx,
    check_channel_default_change_in_tx, clamp_channel_list_limit, create_channel,
    create_channel_detailed_in_tx, create_channel_in_tx, create_hits_general_lock,
    fold_channel_name, is_channel_name_conflict, judge_channel_archive_access, judge_channel_name,
    list_workspace_channels, list_workspace_channels_within, live_channel_names_conflict,
    lock_channel_archive_target_in_tx, lock_channel_edit_target_in_tx, normalize_channel_kind,
    normalize_channel_name, normalize_channel_topic, normalize_membership_role,
    remove_channel_member_in_tx, rename_channel_in_tx, set_channel_browse_listed_in_tx,
    set_channel_default_in_tx, set_notification_pref_in_tx, unarchive_channel_in_tx,
    unarchive_hits_general_lock, validate_channel_mute, ActiveHuddleSummary, BrowseListedChange,
    Channel, ChannelArchiveAccess, ChannelArchiveLockOutcome, ChannelArchiveOutcome,
    ChannelArchiveTarget, ChannelCreateOutcome, ChannelEditTarget, ChannelKind, ChannelMembership,
    ChannelMute, ChannelMuteWrite, ChannelNameRefusal, ChannelRenameOutcome, ChannelSpecInvalid,
    ChannelSummary, ChannelUnarchiveOutcome, CreatedChannel, DefaultChannelCheck,
    MutedUntilInvalid, NewChannel, RenamedChannel, CHANNEL_LIST_LIMIT_DEFAULT,
    CHANNEL_LIST_LIMIT_MAX, CHANNEL_MUTE_MAX_DAYS, CHANNEL_NAME_MAX_CHARS, CHANNEL_TOPIC_MAX_CHARS,
    LOCKED_CHANNEL_NAME,
};
pub use channel_browse::{
    clamp_browse_limit, judge_browse_person, list_browsable_channels_in_tx,
    self_join_channel_in_tx, BrowsableChannel, BrowseAfter, BrowsePersonRefusal,
    ChannelOpenToPeople, SelfJoin, BROWSE_LIMIT_DEFAULT, BROWSE_LIMIT_MAX,
    CHANNEL_OPEN_TO_PEOPLE_SQL,
};
pub use channel_icon::{
    active_expression_name_in_tx, channel_icon_audit_detail, channel_icon_read_rejected_count,
    decode_channel_icon_column, is_extended_pictographic, is_valid_icon_name_syntax,
    judge_channel_icon_emoji, parse_channel_icon_json, set_channel_icon_in_tx, ChannelIcon,
    ChannelIconChange, ChannelIconInvalid, ChannelIconTone, EmojiRefusal, ALLOWED_TAG_FLAGS,
    CHANNEL_ICON_EMOJI_MAX_BYTES, CHANNEL_ICON_MAX_BYTES, CHANNEL_ICON_NAME_ALLOWLIST,
    CHANNEL_ICON_NAME_MAX_CHARS, CHANNEL_ICON_TONES, CHANNEL_ICON_UNICODE_VERSION,
    CHANNEL_VISIBLE_ICON_SQL, LOCK_EMOJI_CODEPOINTS, LOCK_EMOJI_REJECT_LIST,
};
pub use channel_preview::{
    begin_preview_snapshot, preview_channel_in_tx, PreviewChannel, PreviewMessage,
    PREVIEW_MESSAGE_LIMIT,
};
pub use channel_restriction::ChannelRestriction;
pub use channel_viewing::{touch_channel_viewing_in_tx, ViewingOutcome, VIEWING_MIN_REFRESH_SECS};
pub use context_refresh::{refresh_context_windows_in_tx, ContextEntry};
pub use conversation_latest::{
    latest_lines_in_tx, LatestLine, LATEST_LIMIT_MAX, LATEST_TIMEOUT_MS,
};
pub use dm::{
    canonical_participants, commit_group_dm_in_tx, direct_message_open_changes_state_in_tx,
    dm_lock_key, dm_participant_key, group_dm_member_left_body, group_dm_request_fingerprint,
    list_direct_messages, lock_direct_message_seq_in_tx, normalize_group_dm_name,
    open_direct_message_in_tx, pick_stricter_group_dm_cap, post_group_dm_member_left_in_tx,
    prepare_group_dm_in_tx, rename_group_dm_in_tx, validate_client_request_id,
    validate_direct_message_target, validate_group_dm_recipient_count, CommittedGroupDm,
    DirectMessage, DirectMessageTargetInvalid, GroupDmCapExceeded, GroupDmCapKind,
    GroupDmCreationCaps, GroupDmSpecInvalid, LockedDirectMessage, OpenedDirectMessage,
    PreparedGroupDm, ReadyGroupDm, RenamedGroupDm, DM_ADMISSION_RAISED_IN_CONVERSATION,
    DM_ADMISSION_RAISED_IN_KEY, DM_AGENT_MEMBERSHIP_EVENT_ANSWER_MODE,
    DM_AGENT_MEMBERSHIP_EVENT_JOINED, DM_AGENT_MEMBERSHIP_EVENT_REMOVED,
    DM_AGENT_MEMBERSHIP_EVENT_SPEAKER, DM_AGENT_MEMBERSHIP_SILENT_EVENTS, DM_CALL_WAIT,
    DM_LIST_LIMIT, DM_SYSTEM_KIND_AGENT_INVITED, DM_SYSTEM_KIND_AGENT_MEMBERSHIP,
    DM_SYSTEM_KIND_GROUP_CREATED, DM_SYSTEM_KIND_MEMBER_LEFT, DM_SYSTEM_KIND_RENAMED,
    GROUP_DM_CLIENT_REQUEST_ID_MAX_LEN, GROUP_DM_CREATION_CALL_WAIT, GROUP_DM_DAILY_WINDOW_SECS,
    GROUP_DM_DEFAULT_MAX_PAIR_PER_DAY, GROUP_DM_DEFAULT_MAX_PENDING_ADMISSION_ROOMS,
    GROUP_DM_DEFAULT_MAX_PER_DAY, GROUP_DM_DEFAULT_MAX_PER_HOUR, GROUP_DM_HOURLY_WINDOW_SECS,
    GROUP_DM_MAX_MEMBERS, GROUP_DM_MAX_RECIPIENTS, GROUP_DM_MIN_RECIPIENTS,
    GROUP_DM_NAME_MAX_CHARS, GROUP_DM_SILENT_SYSTEM_KINDS,
};
pub use dm_closure::{close_dm_in_tx, reopen_dm_in_tx, DmClosureOutcome};
pub use dm_door::{
    dm_unavailable_before_a_line_in_tx, dm_unavailable_in_tx, dm_unavailable_run_error,
    dm_unavailable_to_run_in_tx, room_shut_before_a_line_in_tx, room_shut_in_tx, DmWriter,
    RoomShut, DM_UNAVAILABLE_CODE, DM_UNAVAILABLE_MESSAGE,
};
pub use dm_leave::{
    clear_own_items_below_in_tx, dm_leave_participant_in_tx, lock_and_classify_in_tx,
    lock_own_open_schedules_in_tx, next_history_floor, raise_history_floor_in_tx, DmLeaveClass,
    DmLeaveCleanup,
};
pub use error::{MessagingError, ProvenanceRejected};
pub use expression_make::{
    is_one_to_one_in_tx, message_is_make_request_in_tx, trigger_make_request_in_tx, MakeRequest,
    PROP_APP_ICON_MAKE, PROP_EXPRESSION_MAKE,
};
pub use file_collection::{
    add_file_collection_item_in_tx, check_vault_original_deletion_in_tx, clamp_file_list_limit,
    decode_channel_file_cursor, decode_file_collection_cursor, decode_vault_original_cursor,
    delete_vault_original_in_tx, encode_channel_file_cursor, encode_file_collection_cursor,
    encode_vault_original_cursor, judge_vault_original_delete, list_channel_files_in_tx,
    list_collections_with_items_in_tx, list_vault_originals_in_tx, load_channel_file_access_in_tx,
    load_readable_vault_original_attachment_in_tx, load_readable_vault_original_in_tx,
    normalize_file_search_query, publish_vault_original_in_tx, remove_file_collection_item_in_tx,
    ChannelFileAccess, ChannelFileItem, ChannelFilePage, FileCollectionItemView,
    FileCollectionItemWriteError, FileCollectionPage, FileCollectionScope, FileCollectionView,
    FileItemFilters, FileKindFilter, FileMessageRef, PublishedVaultOriginal,
    VaultDeleteCheckOutcome, VaultDeleteDecision, VaultDeleteMode, VaultDeleteOutcome,
    VaultFileOriginRef, VaultFileOriginalFilters, VaultFileOriginalPage, VaultFileOriginalView,
    VaultFileSource, VaultOriginalPublishError, CHANNEL_FILES_TOTAL_CAP, FILE_LIST_PAGE_DEFAULT,
    FILE_LIST_PAGE_MAX, FILE_SEARCH_QUERY_MAX_CHARS,
};
pub use file_policy::{
    apply_policy_patch_slice1, can_edit_channel_file_policy, get_channel_file_policy_in_tx,
    judge_confidential_file_metadata, update_channel_file_policy_in_tx, ChannelFilePolicy,
    ChannelFilePolicyError, ChannelFilePolicyPatch, ChannelPolicyEditAuth,
    ConfidentialFileMetadataInput, ConfidentialFileMetadataVerdict, ConfidentialMetadataDenyReason,
    FileContentReadCeiling, FileExportScope, FileMetadataCallPurpose, FileMetadataExecutionPlace,
    FileOrganizeMode,
};
pub use hosted_inbox::{
    append_job_reference_in_tx, append_message_reference_in_tx, append_run_reference_in_tx,
    decode_hosted_inbox_cursor, encode_hosted_inbox_cursor, fan_out_message_reference_in_tx,
    hosted_inbox_notify_payload, hosted_inbox_recipients_in_tx, list_hosted_inbox_in_tx,
    list_hosted_inbox_within_floors_in_tx, parse_hosted_inbox_notify_payload, HostedInboxCursor,
    HostedInboxCursorError, HostedInboxEvent, HostedInboxPage, HostedInboxReadError,
    HOSTED_INBOX_LIMIT_DEFAULT, HOSTED_INBOX_LIMIT_MAX, HOSTED_INBOX_NOTIFY_CHANNEL,
};
pub use huddle::{
    active_huddle, join_huddle, leave_huddle, start_huddle, Huddle, HuddleActor, HuddleError,
    HuddleParticipant, JoinHuddleOutcome, LeaveHuddleOutcome, StartHuddleOutcome,
};
pub use identity::{
    active_workspace_role, can_observe_agent, clamp_roster_limit, get_member, get_workspace,
    is_active_agent, is_active_human_member, is_channel_member, list_workspace_roster,
    list_workspace_roster_with_status, members_visible_to_viewer_in_tx, parse_roster_kind_filter,
    read_workspace_for_active_member, resolve_member_signing_key, verify_password_login, Member,
    MemberKind, PasswordLogin, RosterKindFilterInvalid, RosterMember, RosterStatusScope, Workspace,
    WorkspaceIdentity, WorkspaceRead, WorkspaceRole, ROSTER_LIMIT_DEFAULT, ROSTER_LIMIT_MAX,
};
pub use inbox::{
    clamp_inbox_limit, delete_read_inbox_items_in_tx, inbox_event_payload,
    inbox_item_reachable_in_tx, inbox_unread_count_in_tx, inbox_unread_count_within_in_tx,
    list_inbox_in_tx, list_inbox_within_in_tx, make_preview, make_preview_within,
    mark_inbox_item_read_in_tx, mark_inbox_read_all_in_tx, somebody_left_meanwhile,
    workspaces_with_expired_inbox_items, InboxChannel, InboxCursor, InboxFilter,
    InboxItemReadOutcome, InboxItemView, InboxMessage, InboxPage, InboxQuoted, InboxReadAllOutcome,
    INBOX_DEFAULT_LIMIT, INBOX_MAX_LIMIT, INBOX_PREVIEW_CHARS, INBOX_READ_RETENTION_DAYS,
    INBOX_UNREAD_COUNT_CAP,
};
pub use interaction::{
    build_message_deleted_payload, build_message_edited_payload_with_refs, build_pin_payload,
    build_reaction_payload, channel_pins, channel_reaction_snapshot,
    close_stream_with_masked_body_in_tx, delete_message_in_tx, edit_message_in_tx,
    emit_message_edited_batch_in_tx, emit_message_edited_in_tx, is_own_live_message_in_tx,
    lock_message_in_tx, open_stream_message_for_run_in_tx, open_stream_run_id,
    opening_stream_props, set_pin_in_tx, set_reaction_in_tx, set_reaction_within_in_tx,
    stop_stream_in_tx, stop_stream_of_run_in_tx, stream_message_body_in_tx,
    take_down_message_in_tx, validate_reaction_emoji, DeletedMessage, EditedFrameRefs,
    InteractionMessage, InteractionRefused, LockedMessage, OpenStreamMessage, PinAction, PinDelta,
    PinnedMessage, ReactionAction, ReactionDelta, ReactionEmojiInvalid, ReactionSnapshot,
    StreamCloseOutcome, StreamEdit, StreamOutcome, CHANNEL_PIN_LIMIT, MESSAGE_REACTION_LIMIT,
    OPENING_STREAM_REV, REACTION_EMOJI_MAX_CHARS, STREAM_PROPS_KEY,
};
pub use main_agent::{main_agent_in_tx, set_main_agent_in_tx};
pub use member_activity::{
    touch_member_activity_in_tx, ActivityOutcome, ACTIVITY_LOCK_WAIT_SECS,
    ACTIVITY_MIN_REFRESH_SECS,
};
pub use member_appearance::{
    delete_member_appearance_in_tx, get_member_appearance_in_tx,
    parse_put_appearance_request_bytes, put_member_appearance_in_tx, validate_appearance_doc_raw,
    validate_appearance_doc_value, AppearanceDocInvalid, AppearanceWriteOutcome,
    StoredMemberAppearance, ValidatedAppearancePut, APPEARANCE_BUBBLE_CORNERS,
    APPEARANCE_BUBBLE_RADIUS_MAX, APPEARANCE_BUBBLE_RADIUS_MIN, APPEARANCE_BUTTON_RADIUS_MAX,
    APPEARANCE_BUTTON_RADIUS_MIN, APPEARANCE_BUTTON_SHAPES, APPEARANCE_DENSITIES,
    APPEARANCE_DOC_KEYS, APPEARANCE_FONT_SIZES, APPEARANCE_GRADIENT_DIRECTIONS, APPEARANCE_MODES,
    APPEARANCE_OVERRIDE_ROLES, APPEARANCE_SCHEMES, APPEARANCE_THREAD_LAYOUTS,
    APPEARANCE_WALLPAPER_KINDS, MAX_APPEARANCE_DOC_BYTES, MAX_APPEARANCE_ID_BYTES,
    MAX_APPEARANCE_PUT_BODY_BYTES,
};
pub use member_avatar::{
    activate_member_avatar_upload_in_tx, clear_member_avatar_in_tx, image_dimensions,
    load_own_member_avatar_media_in_tx, read_current_member_avatar_media_in_tx,
    reserve_member_avatar_upload_in_tx, settle_member_avatar_upload_in_tx, sniff_image_mime,
    validate_member_avatar_mime, AvatarActor, MemberAvatarMedia, IMAGE_HEADER_PREFIX_BYTES,
    IMAGE_SNIFF_PREFIX_BYTES, MAX_MEMBER_AVATAR_DIMENSION, MAX_MEMBER_AVATAR_UPLOADS_PER_HOUR,
    MEMBER_AVATAR_MIMES,
};
pub use member_rename::{
    announce_member_face_changed_in_tx, build_member_renamed_payload, change_own_handle_in_tx,
    load_roster_names_in_tx, lock_display_name_namespace_in_tx, rename_agent_display_name_in_tx,
    rename_own_display_name_in_tx, DisplayNameRename, HandleChangeRejected, HandleRename,
    MEMBER_RENAMED_BROADCAST_TYPE,
};
pub use memory::{
    accept_proposal_in_tx, bind_mem_reader_guc, clamp_mem_digest_limit, clamp_mem_item_limit,
    clamp_mem_proposal_limit, clamp_mem_topic_limit, digests_by_ids_in_tx, edit_item_in_tx,
    event_target_in_tx, evidence_for_digests_in_tx, evidence_for_items_in_tx, forget_item_in_tx,
    get_digest_in_tx, get_item_in_tx, get_proposal_in_tx, get_serving_in_tx, get_topic_in_tx,
    items_by_ids_in_tx, last_read_seq_in_tx, list_digests_in_tx, list_item_events_in_tx,
    list_items_in_tx, list_proposals_in_tx, list_settings_in_tx, list_topics_in_tx,
    memory_digest_regen_notify_payload, notify_memory_digest_regen_in_tx,
    open_topic_evidence_in_tx, parse_memory_digest_regen_notify_payload, reject_proposal_in_tx,
    reset_workspace_in_tx, revert_consolidation_in_tx, search_item_rows_in_tx, search_items_in_tx,
    summarized_through_seq_in_tx, summary_provider_in_tx, upsert_channel_settings_in_tx,
    upsert_member_settings_in_tx, upsert_workspace_settings_in_tx, DigestListFilter,
    ItemListFilter, ItemStatus, MemDigest, MemEvidence, MemItem, MemItemBrief, MemItemEvent,
    MemItemEvidence, MemItemHit, MemProposal, MemResetCounts, MemResetOutcome, MemServing,
    MemSettingsRow, MemTopicEvidenceRef, MemTopicPage, MemTopicRead, ProposalEvidence,
    ProposalListFilter, TopicListFilter, MEMORY_DIGEST_REGEN_NOTIFY_CHANNEL,
    MEM_DIGEST_LIMIT_DEFAULT, MEM_DIGEST_LIMIT_MAX, MEM_ITEM_KINDS, MEM_ITEM_LIMIT_DEFAULT,
    MEM_ITEM_LIMIT_MAX, MEM_ITEM_SEARCH_LIMIT_DEFAULT, MEM_ITEM_SEARCH_LIMIT_MAX,
    MEM_PROPOSAL_LIMIT_DEFAULT, MEM_PROPOSAL_LIMIT_MAX, MEM_TOPIC_LIMIT_DEFAULT,
    MEM_TOPIC_LIMIT_MAX,
};
pub use mention_renotify::{
    body_mentions_only_single_target, delete_expired_mention_renotify_requests_in_tx,
    is_message_age_eligible, latest_valid_mention_renotify_in_tx, mention_renotify_lock_keys,
    parse_single_mention_target, request_mention_renotify_in_tx, retry_after_seconds,
    workspaces_with_expired_mention_renotify_requests, MentionRenotifyOutcome,
    MentionRenotifyReceipt, MentionRenotifyView, TargetMentionIdentity, GROUP_MENTION_WORDS,
    LATEST_VALID_MENTION_RENOTIFY_SQL, MENTION_RENOTIFY_MAX_AGE_DAYS, MENTION_RENOTIFY_MAX_PER_24H,
    MENTION_RENOTIFY_MIN_AGE_HOURS, MENTION_RENOTIFY_WINDOW_HOURS,
};
pub use message::{
    agent_auto_reply_streak_in_tx, agent_context_window_for_chain_in_tx,
    agent_context_window_for_member_in_tx, agent_context_window_in_tx,
    agent_signal_thread_context_window_in_tx, build_broadcast_payload,
    build_thread_updated_payload, cent_channel, clamp_history_limit, clamp_replies_limit,
    context_message_body, counts_as_thread_reply, fetch_thread_rollup_in_tx,
    find_client_message_in_tx, find_message_in_tx, forget_quoted_call_in_tx,
    guest_redacted_subscription_notice_body, guest_redacted_subscription_notice_body_by_kind,
    hold_message_in_tx, list_channel_page, list_channel_page_for_thread,
    list_channel_page_within_floor, list_messages, list_thread_replies,
    list_thread_replies_within_floor, lock_channel_counter_in_tx, message_ids_in_thread_in_tx,
    message_ids_within_floor_in_tx, newest_channel_page_sql, parse_replies_cursor,
    patch_and_prune_message_props_in_tx, patch_message_props_in_tx,
    redact_paged_messages_for_guest, redact_paged_messages_for_model, send_line_or_skip_in_tx,
    send_message, send_message_in_tx, send_message_with_mentions_and_refs_in_tx,
    send_message_with_mentions_in_tx, send_message_with_mentions_via_in_tx, send_run_line_in_tx,
    send_run_line_or_skip_in_tx, send_signed_message_in_tx, send_thread_notice_in_tx,
    send_thread_notice_or_skip_in_tx, send_thread_notice_with_broadcast_body_in_tx,
    send_thread_notice_with_run_pictures_in_tx, settle_hosted_seat_request_card_in_tx,
    thread_root_state_in_tx, validate_quote_target_in_tx, validate_replies_root_in_tx,
    validate_thread_root_in_tx, BeforeBroadcastFuture, ChannelPageReadFloor, HistoryCursor,
    MessageSignature, MessageType, NewMessage, PagedMessage, QuoteTargetInvalid, QuotedMessage,
    RepliesCursorInvalid, SendExtras, SendRejected, SentMessage, SentVia, StoredMessage,
    ThreadReplyPage, ThreadRollup, ThreadRootInvalid, ThreadRootState,
    GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY, GUEST_NON_OWNER_NOTICE_BODY, HISTORY_LIMIT_DEFAULT,
    HISTORY_LIMIT_MAX, REPLIES_LIMIT_DEFAULT, REPLIES_LIMIT_MAX, SUBSCRIPTION_NOTICE_SOURCE,
    THREAD_SUMMARY_PARTICIPANTS,
};
pub use message_origin::{
    classify_message_origin, list_message_origins_in_tx, normalized_webhook_label,
    validated_github_repository, ExternalIngressKind, MessageAuthorKind, MessageOrigin,
    StoredMessageOriginFacts, MAX_WEBHOOK_LABEL_CHARS, MESSAGE_ORIGIN_SQL,
};
pub use message_ref::{
    insert_picked_refs_in_tx, list_message_ref_stubs_for_viewer_in_tx,
    list_message_ref_stubs_in_tx, make_ref_excerpt, picked_ref_ordinals_in_tx,
    picked_refs_readable_in_tx, ref_markers, ref_markers_pair, resolve_message_refs_in_tx,
    MessageRefKind, MessageRefRole, MessageRefStub, RefViewer, ResolvedMessageRef,
    ResolvedMessageRefState, MAX_PICKED_REFS, MAX_RESOLVE_MESSAGE_IDS, MESSAGE_REF_EXCERPT_CHARS,
    RESOLVE_MESSAGE_REFS_SQL,
};
pub use message_ref_sent::{list_sent_places_in_tx, SentPlace, SentPlaces, SENT_PLACES_SHOWN};
pub use notification_prefs::{
    get_prefs_in_tx, is_known_sound, kind_phone_switch_in_tx, parse_cells, parse_hhmm,
    patch_prefs_in_tx, phone_switch_on, window_state, CellPatch, Cells, CellsPatch, KindSwitch,
    NotificationKind, PrefsApplied, PrefsPatch, PrefsRejection, PrefsView, Quiet, Schedule,
    WindowState, BUNDLED_SOUNDS, PHONE_DELAY_CHOICES, PHONE_DELAY_DEFAULT_SECS,
};
pub use notification_rule::{
    get_notification_rule_in_tx, get_push_kinds_in_tx, patch_notification_rule_in_tx,
    patch_push_kinds_in_tx, pause_in_force, set_notification_rule_in_tx, NotificationRule,
    NotificationRulePatch, NotificationRuleUpdate, PushKinds, PushKindsPatch,
};
pub use owner_scope::{bind_owner_guc, clear_owner_guc, current_owner_guc};
pub use presence::{
    build_presence_payload, declared_presence_for, decode_optional_presence, effective_presence,
    normalize_status_emoji, normalize_status_text, presence_status_for,
    set_declared_presence_in_tx, set_presence_status_in_tx, status_expires_at_from_ms,
    CustomStatus, CustomStatusInvalid, CustomStatusPatch, DeclaredPresence, PresenceStatus,
    PresenceUpdate, StatusPatch, PRESENCE_BROADCAST_TYPE, STATUS_EMOJI_MAX_CHARS,
    STATUS_TEXT_MAX_CHARS,
};
pub use read_state::{
    build_read_state_payload, contains_mention, contains_mention_with_aliases, effective_cursor,
    first_called_in_tx, list_read_state, list_read_state_projection, mention_id_token,
    read_state_channel, record_mentions_in_tx, speaks_to_another_in_tx, unread_count,
    update_read_cursor_in_tx, update_read_cursor_with_intent_in_tx, MarkUnreadWrite,
    ReadCursorOutcome, ReadCursorUpdate, ReadIntent, ReadState, ReadStateProjection,
    SpeaksToAnother, MENTION_PROPS_KEY,
};
pub use refine::{
    harness_refine_client_msg_id, harness_refine_input_props, validate_harness_refine,
    HarnessRefine, HarnessRefineEdit, HarnessRefineInvalid, HarnessRefineTrigger,
    HARNESS_REFINE_EDITS_MAX, HARNESS_REFINE_ID_MAX_CHARS, HARNESS_REFINE_PROPS_KEY,
    HARNESS_REFINE_SCOPE, HARNESS_REFINE_SUMMARY_MAX_CHARS,
};
pub use reminder::{
    authorize_reminder_message_in_tx, clamp_reminder_list_limit, complete_reminder_in_tx,
    create_reminder_in_tx, delete_reminder_in_tx, get_own_reminder_in_tx, list_reminders_in_tx,
    normalize_reminder_note, parse_reminder_list_state, reminder_due_at_from_ms,
    snooze_reminder_in_tx, MessageReminder, ReminderDueInvalid, ReminderListState,
    ReminderNoteInvalid, ReminderStateInvalid, ReminderTarget, REMINDER_LIST_LIMIT_DEFAULT,
    REMINDER_LIST_LIMIT_MAX, REMINDER_NOTE_MAX_CHARS,
};
pub use scheduled::{
    backoff_seconds, begin_attempt_in_tx, cancel_member_schedules_in_tx, cancel_schedule_in_tx,
    clamp_schedule_list_limit, count_pending_in_tx, db_now_in_tx, due_schedules,
    edit_failed_body_in_tx, edit_pending_in_tx, expired_schedules, find_schedule_by_request_in_tx,
    get_own_schedule_in_tx, hold_lineage_schedules_in_tx, hold_member_schedules_in_tx,
    insert_schedule_in_tx, is_edit_locked, list_own_schedules_in_tx, lock_attempt_for_send_in_tx,
    lock_due_for_decision_in_tx, lock_member_schedules_in_tx, lock_own_schedule_in_tx,
    mark_failed_in_tx, mark_sent_in_tx, purge_expired_schedule_in_tx, rearm_failed_in_tx,
    record_created_in_tx, record_transition_in_tx, reserve_attachments_in_tx,
    reserved_attachment_ids_in_tx, schedule_attachments_in_tx, schedule_event_payload,
    validate_send_at, DueDecision, HeldSchedules, NewSchedule, ReserveRejected, RevocationCause,
    ScheduleActor, ScheduleAudit, ScheduleFailure, ScheduleFilterInvalid, ScheduleListFilter,
    ScheduleRef, ScheduledMessage, ScheduledStatus, SendAtInvalid, SCHEDULE_ATTACHMENT_LIMIT,
    SCHEDULE_DONE_RETENTION_DAYS, SCHEDULE_EDIT_LOCK_SECONDS, SCHEDULE_EVENT_TYPE,
    SCHEDULE_FAILED_RETENTION_DAYS, SCHEDULE_LIST_LIMIT_DEFAULT, SCHEDULE_LIST_LIMIT_MAX,
    SCHEDULE_MAX_LEAD_DAYS, SCHEDULE_MIN_LEAD_SECONDS, SCHEDULE_PENDING_LIMIT,
};
pub use search::{
    clamp_search_limit, decode_search_cursor, encode_search_cursor, literal_like_pattern,
    normalize_query, search_messages, search_messages_within, SearchCursor, SearchFilters,
    SearchHit, SearchPage, SearchRequestInvalid, SearchScope, SEARCH_LIMIT_DEFAULT,
    SEARCH_LIMIT_MAX, SEARCH_QUERY_MIN_CHARS,
};
pub use self_media::{
    bytes_match_mime, canonical_origin, mint_for_attachment_in_tx,
    mint_for_attachment_with_ttl_in_tx, mint_for_read_in_tx, mint_for_read_with_ttl_in_tx,
    mint_for_run_in_tx, mint_with_ttl_in_tx, read_kind, redact_self_media_urls, redeem_in_tx,
    self_media_url, token_hash, token_is_well_formed, trigger_photo_in_tx, ReadKind,
    SelfMediaGrant, SelfMediaSource, TriggerPhoto, READ_IMAGE_MIMES, READ_MIMES, READ_PDF_MIME,
    READ_TEXT_MIMES, SELF_MEDIA_INTERNAL_TTL_SECS, SELF_MEDIA_MAX_BYTES, SELF_MEDIA_PATH_PREFIX,
    SELF_MEDIA_TOKEN_CHARS, SELF_MEDIA_TTL_SECS,
};
pub use sidebar_prefs::{
    get_sidebar_prefs_in_tx, set_sidebar_prefs_in_tx, validate_sidebar_prefs, SidebarPrefs,
    SidebarPrefsInvalid, SidebarSection, StoredSidebarPrefs, CHANNEL_REF_MAX, SECTION_ID_MAX_CHARS,
    SECTION_MAX, SECTION_NAME_MAX_CHARS, SECTION_SORT_MAX_CHARS, SIDEBAR_PREFS_VERSION,
};
pub use thread_follow::{
    attach_unread_reply_counts, build_followed_unread_payload, followed_unread_by_channel_in_tx,
    is_following_thread_in_tx, mark_followed_threads_read_in_tx, mark_thread_read_in_tx,
    set_thread_follow_in_tx, thread_follow_views_in_tx, FollowRefused, FollowView,
    FollowedThreadsReadAll, ThreadReadState, FOLLOWED_UNREAD_FRAME_TYPE, STATE_AUTO,
    STATE_FOLLOWED, STATE_UNFOLLOWED, THREAD_READ_ALL_MAX_CHANNEL_IDS, THREAD_READ_ALL_MAX_THREADS,
};
pub use tool_message_retention::{
    prune_expired_tool_messages_in_tx, workspaces_with_expired_tool_messages,
    ToolMessagePruneCounts, DEFAULT_TOOL_MESSAGE_RETENTION_BATCH,
    DEFAULT_TOOL_MESSAGE_RETENTION_DAYS, MAX_TOOL_MESSAGE_RETENTION_BATCH,
    MIN_TOOL_MESSAGE_RETENTION_BATCH, TOOL_ORIGINAL_ARGUMENTS_LENGTH_KEY,
    TOOL_ORIGINAL_OUTPUT_LENGTH_KEY, TOOL_PAYLOAD_EXPIRED_KEY,
};
pub use word_filter::{
    blocked_words_in_tx, mask_agent_line_in_tx, mask_card, mask_line, mask_proposal,
    masked_card_in_tx, word_filter_in_tx,
};
pub use workspace_avatar::{
    create_pending_avatar_upload_in_tx, load_avatar_media_in_tx, read_current_avatar_media_in_tx,
    settle_avatar_upload_in_tx, validate_avatar_mime, validate_avatar_name, AvatarMedia,
    AvatarSpecInvalid, MAX_WORKSPACE_AVATAR_BYTES, WORKSPACE_AVATAR_TEXT_MAX_CHARS,
};
