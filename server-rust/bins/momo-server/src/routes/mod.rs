//! HTTP routes. Each module owns one Swift route file's parity surface.

/// ADR-0186 D1 — the workspace action catalog and its argument normaliser.
pub mod actions;
/// ADR-0162 증보 30 (#8092) — whether a call waits for an agent that is asleep.
pub(crate) mod agent_asleep;
/// #7659 (ADR-0229 D1-2 · R01 · R02 · ADR-0198 증보 3 D8) — joint confirmation of pending legacy agent classifications.
pub mod agent_classification;
pub mod agent_connector_owner;
pub mod agent_credentials;
/// ADR-0162 증보 28 PR1 (#8092) — what an agent is, chosen by a person after it has come in.
pub mod agent_face;
pub mod agent_gateway;
/// ADR-0186 증보 v5 U-a~U-d / #4704 — `oort_action_initiate`: an approval card nobody asked for.
pub mod agent_initiative;
pub mod agent_invites;
pub mod agent_media;
pub mod agent_mentions;
/// #6651 (ADR-0229 D1-3 · R06) — owner notifications when a workspace admin stops or removes a personal agent.
pub mod agent_owner_notifications;
/// ADR-0162 / HAP-E2 — stateless dual-era MCP Agent Port.
pub mod agent_port;
pub mod agent_port_events;
/// ADR-0196 증보 2026-12-02 불변식 1 · 3 · 4 · ADR-0162 증보 13 PX5 ② (#7382) — Agent Port memory entry gate ①.
pub mod agent_port_memory_gate;
pub mod agent_port_oauth;
pub mod agent_port_tools;
/// #7756 (ADR-0229 D1-4 · R13~R15 · D3) — personal-to-team agent promotion proposals and two-role decisions.
pub mod agent_promotion;
pub mod agent_provider_pin;
pub mod agent_recall;
pub mod agent_runs;
/// ADR-0196 증보 2026-12-02 불변식 4 · ADR-0229 R55 · R56 (#6668) — per-agent team memory grants.
pub mod agent_team_memory_grants;
pub mod agent_uploads;
pub mod agent_wake;
pub mod agents;
/// ADR-0251에 따라 받는 곳별로 내 답을 보거나 바꿔요.
pub mod ai_consent;
pub mod app_notice;
/// ADR-0238 (#8174) — how often the app was used and went down: the send and the operator's read of one week.
pub mod app_runs;
/// ADR-0113 증보 3 F8 / #4313 — `GET …/members/me/app-runtimes`: which of my agents run my
/// apps, and whether a message to each would be delivered right now (owner-only read).
pub mod app_runtimes;
pub mod approvals;
pub mod apps_used;
/// ADR-0151 증보 5 D3 (#4671) — the answer to a read of an attachment's bytes: `200`,
/// `206`, `416` and `HEAD`. It decides nothing about who may read.
pub(crate) mod attachment_bytes;
/// ADR-0151 — the Drive attachment surface: upload session, completion, and the
/// content proxy, plus the stub archive's own upload endpoint.
pub mod attachment_media;
pub mod attachments;
pub mod auth_routes;
/// ADR-0186 v6 R-f (#8126) — `canDecide`: may the person who is reading decide this approval?
pub(crate) mod can_decide;
/// ADR-0229 R23 · R24 (#7663) — in-channel agent access request cards, approval/decline, and admin notices.
pub mod channel_access_requests;
pub mod channels;
/// ADR-0166 / T-1 — public first-owner claim (unauthenticated write).
pub mod claim;
pub mod cloud_box_runner;
pub mod cloud_boxes;
pub mod cloud_hosts;
pub mod cohosted_agent;
/// ADR-0239 D1 ~ D4 (#8126) — the newest line of each conversation.
pub mod conversations;
pub mod credits;
/// #8164 (ADR-0201 증보 2026-12-22 KX) — `POST …/default-identity`: a workspace owner or admin seats
/// 코메토 in a workspace that already exists; and the one-time seat of a password-installed server.
pub mod default_identity;
/// ADR-0208 D4 — the send composition `POST …/messages` and the scheduler share.
pub(crate) mod deliver;
/// ADR-0216 (#4660): developer tokens — issue, list, revoke, whoami, self-revoke.
pub mod dev_access;
/// ADR-0216 D6 (나) / #4700: `oort login` — the human-subject arm of the OAuth authorization
/// server (browser consent, code exchange, refresh, revoke).
pub mod dev_login_oauth;
pub mod device_keys;
pub mod device_link;
pub mod devices;
/// ADR-0165 / LIVE-1 — 관전 라이브 화면: the display half of the attach plane.
pub mod display_attach;
pub mod dm_agent_answers;
pub mod dm_agent_calls;
pub mod dm_agents;
/// ADR-0177 증보 D7 / #4227 — `PUT|DELETE …/channels/{ch}/closure`: the member's own DM closure watermark.
pub mod dm_closure;
pub mod dm_leave;
pub mod dm_speaker;
pub mod dms;
/// 휘발 신호 — the one route family with no Swift ancestor (ADR-0149).
pub mod ephemeral;
/// #1222 — 이벤트 구독: what leaves the workspace, and who said it could.
pub mod event_subscriptions;
pub mod expression_grants;
/// ADR-0218 §22 (#8136) — the send's `expressionMake` field: a words-only 「만들기」 request.
pub(crate) mod expression_make;
pub mod expression_photo;
pub mod expressions;
/// ADR-0231 D1 · D6 · D7 (#6648) — channel file list and channel/workspace file collection reads.
pub mod file_collections;
pub mod github_app;
pub mod github_ingress;
pub mod health;
pub mod hosted_agent_connections;
pub mod hosted_agent_doorbell;
pub mod hosted_dm_approvals;
pub mod hosted_seat_approval;
/// ADR-0162 증보 17 (#7505, AI-E1) — admin channel quick-add for already-connected team hosted agents.
pub mod hosted_team_quick_add;
/// ADR-0122 / HD-1 — voice huddle lifecycle and LiveKit room grants.
pub mod huddles;
/// ADR-0216 D5 / #4661 — the human MCP, `POST /v1/mcp/me` (a developer token's MCP door).
pub mod human_mcp;
pub mod inbox;
pub mod invited_requests;
pub mod invites;
pub mod join;
/// ADR-0243 (#4253) — `GET /join`: the page an invite link opens, its card and its pictures.
pub mod join_page;
/// ADR-0204 증보 8 (#7520, LA-E1) — per-device Live Activity token registration & status reduction.
pub mod live_activity;
pub mod login_relay;
/// ADR-0239 D7 (#8125) — the agent on a person's button.
pub mod main_agent;
/// ADR-0240 D1 (#8158) — which agents have come back with a picture.
pub mod makers;
/// ADR-0174 증보 2026-11-30 S1~S4 · 증보 A S9 2 (#6667) — member-owned synced appearance document
/// (human app session only, closed values <= 16KB, optimistic rev CAS, no outbox/audit).
pub mod member_appearance;
/// ADR-0161 증보 (#3277) — the member avatar media surface (self-only write,
/// workspace-wide read).
pub mod member_avatar;
/// #1768 — ADR-0128 D2/D3 member lifecycle (role/suspend/remove/bans/channel leave).
pub mod member_blocks;
pub mod member_lifecycle;
/// ADR-0196 / #3164 — team-memory digest + receipt reads and settings (RLS-filtered).
pub mod memory;
/// ADR-0199 증보 3 (#7508 A1) — privacy-preserving mention re-notification request endpoint.
pub mod mention_renotify;
pub(crate) mod message_delete;
pub mod messages;
// ADR-0234 D3 (#6857): operator-token Prometheus text at GET /metrics.
pub mod metrics;
/// ADR-0147 증보 2026-12-02 D1 · 로18 ① (#6510) — per-key optional spend limits and workspace
/// period spend estimates (strict workspace-scoped human session; never operator-elevated).
pub mod model_key_limits;
/// ADR-0241 (#8175) — report a message or a member, ask first whether the report hides one's name, read one's own.
pub mod moderation;
pub mod moderation_cases;
/// ADR-0206 D11 (#4341) — 「왜 알림이 안 와요」 diagnostics and the test push (self-scoped, human only).
pub mod notification_diagnostics;
/// ADR-0206 D5·D13 (#4494 N3) — per-kind switches, presentation, work hours and delay (self-scoped, human only).
pub mod notification_prefs;
pub mod notification_rules;
/// #1767 — operator-issued password reset + self password change.
pub mod password;
pub mod personal_agents;
pub mod personal_links;
/// ADR-0113 증보 2026-10-15 P-S1 (#3859) — official plugin catalog + manifest reads.
pub mod plugins;
pub mod posted_keys;
/// ADR-0160 — declared presence status ③ (durable). The availability ② half is
/// in [`ephemeral`]; the connection ① half never reaches the server.
pub mod presence;
pub mod presence_activity;
/// #8123 (ADR-0236 WV-2a) — projects: people, agents, stages and milestones (app session only).
pub mod project_news;
pub mod project_panes;
pub mod projects;
pub mod provider_default_ai;
pub mod provider_keys;
pub mod provider_limits;
pub mod provider_link;
pub mod provider_settings;
pub mod push_action;
pub mod push_fetch;
pub mod push_reply;
pub mod read_state;
pub mod realtime;
pub mod reattach;
/// ADR-0175 / #1888 — personal message reminders (human-only, no outbox).
pub mod reminders;
/// ADR-0113 증보 3 F5 / #4313 — the send request's `apps` field and the server-owned
/// `props.requestedApps` marker (a marker, never a grant).
pub(crate) mod requested_apps;
pub mod roster;
/// ADR-0186 v6 R-f / #4763 — `AgentRunProgress.bundle`: one approval of a run, read for the viewer.
pub(crate) mod run_bundle;
/// ADR-0222 증보 2026-12-22 K6 / #8072 — the number of a run's work item, for a viewer who sees the item.
pub(crate) mod run_work_item;
/// ADR-0208 / #4214 — scheduled messages (human-only, owner-scoped, outbox event on every change).
pub mod scheduled_messages;
pub mod search;
/// #4820 C2a — the single-use address of the requester's own picture for the co-hosted Hermes picture tool.
pub mod self_media;
/// #1873 — BZ-4e self display-name rename (`PATCH …/members/me`).
pub mod self_profile;
pub mod shared;
/// #7702 (ADR-0228 D2 · ADR-0229 R73) — shared-runner personal profile creator designation.
pub mod shared_runner_profiles;
/// ADR-0177 / #1932 — member-owned sidebar sections (human-only, no outbox).
pub mod sidebar_prefs;
/// ADR-0234 D1 · D2 (#6713) — installation status (`GET /v1/status`).
pub mod status;
pub mod sticker_sets;
pub mod subscription_agents;
/// #7658 (ADR-0229 D1-8 · R17 · R18 · D3) — team agent rest/wake/archive/restore.
pub mod team_agent_lifecycle;
/// #7757 (ADR-0228 D3 · 로9 구독 차례) — team subscription turn policy, login reconnect, and
/// admin departure notifications.
pub mod team_subscription_turns;
pub mod terminal_attach;
/// ADR-0206 증보 1 / #4889 — `PUT`/`DELETE …/messages/{root}/follow`: follow a thread, or stop.
pub mod thread_follow;
/// ADR-0170 — link unfurl settings, message-level remove, image proxy.
pub mod unfurl;
pub mod usage;
/// ADR-0228 D5 · 로3 (#6484) — role-scoped read-only vault status (`GET …/vault/status`).
pub mod vault_status;
pub mod viewing;
/// #1265 — public signed + Slack-compatible ingress (ADR-0115).
pub mod webhook_ingress;
/// #1222 — 인바운드 웹훅 설치 관리 (ADR-0115).
/// Public ingress: [`webhook_ingress`].
pub mod webhooks;
pub mod welcome;
pub mod work_board;
/// #1114 — the host-control ledger (ADR-0114 D4/D5) and its spawn approval.
pub mod work_controls;
pub mod work_hosts;
pub mod work_instructions;
/// #6070 (ADR-0222 원장-2) — work item progress log, D3 run-ledger merge, thin frame and R1 retry.
pub mod work_item_events;
/// #8191 (ADR-0236 WV-3a) — how a project's item moves along its stages; no route lives here.
pub mod work_item_flow;
/// #6499 (ADR-0222 증보 F1 · ADR-0229 R61·R62·R71) — departure handoff queue, home-channel manager notifications, and held question cards.
pub mod work_item_handoffs;
/// #7265 (ADR-0222 원장-3) — work item links (PR · issue), human confirm.
pub mod work_item_links;
/// #7266 (ADR-0222 증보 2026-12-14 H6 · H9) — the work-item list: views, filters, dots and counts in SQL.
pub mod work_item_list;
pub mod work_item_participants;
/// #6066 (ADR-0222 원장-1) — work items: number, assignee, close (human only).
pub mod work_item_reports;
/// #8191 (ADR-0236 WV-3a) — confirm · move · needs · accept · redact (app session only).
pub mod work_item_steps;
pub mod work_item_take;
pub mod work_item_transfer;
pub mod work_items;
pub mod work_kill;
pub mod work_permissions;
pub mod work_session_share;
pub mod work_sessions;
pub mod work_spawns;
pub mod work_tier_policy;
pub mod work_tool_profiles;
/// ADR-0161 D5 — the workspace avatar media surface (upload session, completion,
/// the content proxy), the attachment surface re-aimed at a workspace.
pub mod workspace_avatar;
/// #1800 — operator-only `workspace.settings` bag.
pub mod workspace_settings;
/// #7794 (ADR-0228 D3/D4 발1 · ADR-0229 R36) — workspace-scoped team provider keys.
pub mod workspace_team_keys;
pub mod workspaces;
