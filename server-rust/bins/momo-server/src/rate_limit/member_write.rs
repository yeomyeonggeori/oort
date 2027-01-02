//! Per-member write-budget surface catalogue: names, key prefixes, and limit lookup.
//!
//! Each [`MemberWrite`] surface keeps its audit label, limiter key prefix, and config-to-limit
//! mapping in one place ([`MemberWrite::spec`]) so adding a new surface cannot silently omit
//! any of the three.

use momo_auth::PrincipalKind;
use uuid::Uuid;

use crate::config::RateLimitConfig;

#[derive(Debug, Clone, Copy)]
struct MemberWriteSpec {
    label: &'static str,
    key_prefix: &'static str,
    limit: fn(&RateLimitConfig, PrincipalKind) -> u32,
}

/// The write surfaces that carry a per-member budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MemberWrite {
    /// `POST …/channels/{ch}/messages` and `POST …/scheduled-messages/{id}/send-now`.
    /// The second is the same canonical send, so it spends the same budget and the
    /// two cannot be alternated to double it. So do `POST …/channels/{ch}/dm-agents` and
    /// `POST …/dm-agent-requests/{admission}/again` (ADR-0217 증보 2, #8126): they raise the request
    /// that a message with an `@` raises.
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
    /// 세트 빼기와 다시 보이기는 미디어 쓰기와 같은 한도를 따로 세요.
    StickerPicker,
    /// `GET …/unfurls/{id}/image` and `GET …/unfurls/{id}/icon`: reads, but reads that can make
    /// this server GET a site the caller's card names. Spent in the handler, **not** by a route
    /// layer, and only by a request that really would fetch (no cached picture, no recent failure
    /// remembered: `momo_unfurl::proxy_goes_outbound`), so rendering a timeline of cached cards
    /// costs nothing and the budget is what stops a member from using the proxy to knock on third
    /// parties' doors (#4881 security review M-2, ADR-0170 증보 D13). A request turned away for want
    /// of a place to fetch (`ProxyError::Busy`) is given its unit back ([`super::refund_member_write`]):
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
    /// request turned away for want of a place gets its unit back ([`super::refund_member_write`]).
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
    /// `POST …/work-items` (ADR-0222 원장-1, #6101): a person creates a numbered work item.
    /// App sessions and developer connections share this budget across REST and MCP (ADR-0216 D25).
    /// Retries and handler refusals also spend a unit, but allocate no additional number.
    /// `POST …/projects` (ADR-0236, #8123) spends it too.
    WorkItemCreate,
    /// `PATCH …/work-items/{number}` (ADR-0222 증보 H5 · H7, #7264): a person edits a work item. Human
    /// app sessions only. One accepted request can write the item, one progress-log line per changed
    /// field, an audit row and a room frame. A key space of its own; the number is the create budget's.
    /// Every project write but creation (ADR-0236, #8123) spends it too.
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
    /// `GET …/conversations/latest` (ADR-0239 D4, #8126): the newest line of every conversation of a person. One
    /// statement over all of them, read again on every return to the first screen.
    ConversationLatest,
}

impl MemberWrite {
    /// Every member-write budget surface, kept exhaustive by unit tests.
    #[cfg(test)]
    pub(crate) const ALL: [MemberWrite; 21] = [
        MemberWrite::MessageSend,
        MemberWrite::ScheduledWrite,
        MemberWrite::UploadStart,
        MemberWrite::MediaWrite,
        MemberWrite::StickerPicker,
        MemberWrite::UnfurlProxy,
        MemberWrite::PhotoDraft,
        MemberWrite::PhotoModel,
        MemberWrite::UnfurlPreview,
        MemberWrite::ThreadReadAll,
        MemberWrite::ChannelJoin,
        MemberWrite::ChannelEdit,
        MemberWrite::AttachmentList,
        MemberWrite::WorkItemCreate,
        MemberWrite::WorkItemEdit,
        MemberWrite::MessageRefResolve,
        MemberWrite::HuddleStart,
        MemberWrite::GroupDmCreate,
        MemberWrite::GroupDmRename,
        MemberWrite::MessageSearch,
        MemberWrite::ConversationLatest,
    ];

    const fn spec(self) -> MemberWriteSpec {
        match self {
            MemberWrite::MessageSend => MemberWriteSpec {
                label: "message_send",
                key_prefix: "write:send",
                limit: |config, kind| match kind {
                    PrincipalKind::Human => config.message_send_per_member_limit,
                    PrincipalKind::Agent | PrincipalKind::WorkHost => {
                        config.message_send_per_agent_limit
                    }
                },
            },
            MemberWrite::ScheduledWrite => MemberWriteSpec {
                label: "scheduled_write",
                key_prefix: "write:schedule",
                limit: |config, _| config.scheduled_write_per_member_limit,
            },
            MemberWrite::UploadStart => MemberWriteSpec {
                label: "upload_start",
                key_prefix: "write:upload",
                limit: |config, _| config.upload_start_per_member_limit,
            },
            MemberWrite::StickerPicker => MemberWriteSpec {
                label: "sticker_picker",
                key_prefix: "write:sticker_picker",
                limit: |config, _| config.media_write_per_member_limit,
            },
            MemberWrite::MediaWrite => MemberWriteSpec {
                label: "media_write",
                key_prefix: "write:media",
                limit: |config, _| config.media_write_per_member_limit,
            },
            MemberWrite::UnfurlProxy => MemberWriteSpec {
                label: "unfurl_proxy",
                key_prefix: "write:unfurl",
                limit: |config, _| config.unfurl_proxy_per_member_limit,
            },
            MemberWrite::PhotoDraft => MemberWriteSpec {
                label: "photo_draft",
                key_prefix: "write:photo",
                limit: |config, _| config.photo_draft_per_member_limit,
            },
            MemberWrite::PhotoModel => MemberWriteSpec {
                label: "photo_model",
                key_prefix: "read:photo_model",
                limit: |config, _| config.photo_model_per_member_limit,
            },
            MemberWrite::UnfurlPreview => MemberWriteSpec {
                label: "unfurl_preview",
                key_prefix: "write:unfurl_preview",
                limit: |config, _| config.unfurl_preview_per_member_limit,
            },
            MemberWrite::ThreadReadAll => MemberWriteSpec {
                label: "thread_read_all",
                key_prefix: "write:thread_read_all",
                limit: |config, _| config.thread_read_all_per_member_limit,
            },
            MemberWrite::ChannelJoin => MemberWriteSpec {
                label: "channel_join",
                key_prefix: "write:channel_join",
                limit: |config, _| config.channel_join_per_member_limit,
            },
            MemberWrite::ChannelEdit => MemberWriteSpec {
                label: "channel_edit",
                key_prefix: "write:channel_edit",
                limit: |config, _| config.channel_edit_per_member_limit,
            },
            MemberWrite::AttachmentList => MemberWriteSpec {
                label: "attachment_list",
                key_prefix: "read:attachment_list",
                limit: |config, _| config.attachment_list_per_member_limit,
            },
            MemberWrite::WorkItemCreate => MemberWriteSpec {
                label: "work_item_create",
                key_prefix: "write:work_item_create",
                limit: |config, _| config.work_item_create_per_member_limit,
            },
            MemberWrite::WorkItemEdit => MemberWriteSpec {
                label: "work_item_edit",
                key_prefix: "write:work_item_edit",
                limit: |config, _| config.work_item_create_per_member_limit,
            },
            MemberWrite::MessageRefResolve => MemberWriteSpec {
                label: "message_ref_resolve",
                key_prefix: "read:message_ref_resolve",
                limit: |config, _| config.message_ref_resolve_per_member_limit,
            },
            MemberWrite::HuddleStart => MemberWriteSpec {
                label: "huddle_start",
                key_prefix: "write:huddle_start",
                limit: |config, _| config.huddle_start_per_member_limit,
            },
            MemberWrite::GroupDmCreate => MemberWriteSpec {
                label: "group_dm_create",
                key_prefix: "write:group_dm_create",
                limit: |config, _| config.group_dm_create_per_member_limit,
            },
            MemberWrite::GroupDmRename => MemberWriteSpec {
                label: "group_dm_rename",
                key_prefix: "write:group_dm_rename",
                limit: |config, _| config.group_dm_rename_per_member_limit,
            },
            MemberWrite::MessageSearch => MemberWriteSpec {
                label: "message_search",
                key_prefix: "read:message_search",
                limit: |config, _| config.message_search_per_member_limit,
            },
            MemberWrite::ConversationLatest => MemberWriteSpec {
                label: "conversation_latest",
                key_prefix: "read:conversation_latest",
                limit: |config, _| config.conversation_latest_per_member_limit,
            },
        }
    }

    /// The stable name an audit row and a log line carry. Never a path: a route's
    /// shape may change, and the ids in it are not the point.
    pub const fn label(self) -> &'static str {
        self.spec().label
    }

    /// One key space per surface, so spending one cannot refuse another — the
    /// reason the per-IP axes each have their own prefix.
    pub(super) const fn key_prefix(self) -> &'static str {
        self.spec().key_prefix
    }
}

/// How many requests `kind` may make on `surface` in one window; 0 = no budget.
///
/// Only the send surface tells humans from agents (see the section header in `rate_limit`). A
/// work-host credential counts with the agents: it is a machine, and its traffic
/// has the agents' shape.
pub fn member_write_limit(
    config: &RateLimitConfig,
    surface: MemberWrite,
    kind: PrincipalKind,
) -> u32 {
    (surface.spec().limit)(config, kind)
}

pub(super) fn member_write_key(surface: MemberWrite, member_id: Uuid) -> String {
    format!("{}:{member_id}", surface.key_prefix())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use momo_auth::PrincipalKind;
    use uuid::Uuid;

    use super::{member_write_key, member_write_limit, MemberWrite};
    use crate::config::RateLimitConfig;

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
            conversation_latest_per_member_limit: 222,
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
            assert_eq!(
                limit(MemberWrite::ConversationLatest, kind),
                222,
                "the first screen's read has its own number"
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
            (MemberWrite::StickerPicker, "sticker_picker"),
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
            (MemberWrite::ConversationLatest, "conversation_latest"),
            (MemberWrite::PhotoModel, "photo_model"),
        ];
        let mut keys = HashSet::new();
        for (surface, label) in surfaces {
            assert_eq!(surface.label(), label);
            assert!(keys.insert(member_write_key(surface, member)));
        }
        assert_eq!(keys.len(), MemberWrite::ALL.len());
        assert_ne!(
            member_write_key(MemberWrite::MessageSend, member),
            member_write_key(MemberWrite::MessageSend, Uuid::from_u128(8)),
            "two members never share a bucket"
        );
    }

    /// Adding a variant to `MemberWrite` must fail compilation here until it is added to
    /// `MemberWrite::ALL` and pinned with its expected label, key prefix, and default limits.
    #[test]
    fn every_variant_is_listed_once_with_expected_prefix_and_default_limits() {
        let defaults = RateLimitConfig::default();
        let member = Uuid::from_u128(42);
        let mut seen_surfaces = HashSet::new();
        let mut seen_labels = HashSet::new();
        let mut seen_prefixes = HashSet::new();

        for surface in MemberWrite::ALL {
            assert!(
                seen_surfaces.insert(surface),
                "duplicate MemberWrite::ALL entry: {surface:?}"
            );
            let (expected_label, expected_prefix, expected_human, expected_machine) = match surface
            {
                MemberWrite::MessageSend => ("message_send", "write:send", 120, 600),
                MemberWrite::ScheduledWrite => ("scheduled_write", "write:schedule", 60, 60),
                MemberWrite::UploadStart => ("upload_start", "write:upload", 60, 60),
                MemberWrite::MediaWrite => ("media_write", "write:media", 60, 60),
                MemberWrite::StickerPicker => ("sticker_picker", "write:sticker_picker", 60, 60),
                MemberWrite::UnfurlProxy => ("unfurl_proxy", "write:unfurl", 240, 240),
                MemberWrite::PhotoDraft => ("photo_draft", "write:photo", 10, 10),
                MemberWrite::PhotoModel => ("photo_model", "read:photo_model", 30, 30),
                MemberWrite::UnfurlPreview => ("unfurl_preview", "write:unfurl_preview", 60, 60),
                MemberWrite::ThreadReadAll => ("thread_read_all", "write:thread_read_all", 60, 60),
                MemberWrite::ChannelJoin => ("channel_join", "write:channel_join", 60, 60),
                MemberWrite::ChannelEdit => ("channel_edit", "write:channel_edit", 60, 60),
                MemberWrite::AttachmentList => {
                    ("attachment_list", "read:attachment_list", 120, 120)
                }
                MemberWrite::WorkItemCreate => {
                    ("work_item_create", "write:work_item_create", 60, 60)
                }
                MemberWrite::WorkItemEdit => ("work_item_edit", "write:work_item_edit", 60, 60),
                MemberWrite::MessageRefResolve => {
                    ("message_ref_resolve", "read:message_ref_resolve", 60, 60)
                }
                MemberWrite::HuddleStart => ("huddle_start", "write:huddle_start", 10, 10),
                MemberWrite::GroupDmCreate => ("group_dm_create", "write:group_dm_create", 30, 30),
                MemberWrite::GroupDmRename => ("group_dm_rename", "write:group_dm_rename", 30, 30),
                MemberWrite::MessageSearch => ("message_search", "read:message_search", 30, 30),
                MemberWrite::ConversationLatest => {
                    ("conversation_latest", "read:conversation_latest", 60, 60)
                }
            };

            assert_eq!(surface.label(), expected_label);
            assert_eq!(surface.key_prefix(), expected_prefix);
            assert_eq!(
                member_write_key(surface, member),
                format!("{expected_prefix}:{member}")
            );
            assert!(
                seen_labels.insert(surface.label()),
                "duplicate label: {}",
                surface.label()
            );
            assert!(
                seen_prefixes.insert(surface.key_prefix()),
                "duplicate key prefix: {}",
                surface.key_prefix()
            );
            assert_eq!(
                member_write_limit(&defaults, surface, PrincipalKind::Human),
                expected_human
            );
            assert_eq!(
                member_write_limit(&defaults, surface, PrincipalKind::Agent),
                expected_machine
            );
            assert_eq!(
                member_write_limit(&defaults, surface, PrincipalKind::WorkHost),
                expected_machine
            );
        }

        assert_eq!(seen_surfaces.len(), MemberWrite::ALL.len());
    }
}
