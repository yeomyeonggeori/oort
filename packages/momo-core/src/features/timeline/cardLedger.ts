import type { Message } from "../../lib/api";
import type { AgentCardModel } from "./agentCardModel";
import type { CommandSuggestCard } from "./commandSuggest";

export type TimelineCardKind =
  | AgentCardModel["kind"]
  | CommandSuggestCard["commandId"]
  | "request_bundle" // RequestBundleModel is a projection of an approval and has no discriminator.
  | "app_icon"; // Four pictures on a plain message (features/appIcon/model), not an agent card model.

type CardButton = {
  registry: "serverAction" | "suggestionCommand";
  id: string;
  surfaces?: readonly ("web" | "phone")[];
};

type CardEntry = {
  writer: "server" | "agent_suggestion";
  messageTypes?: readonly Message["type"][];
  props: readonly string[];
  agentFields: readonly string[];
  buttons: readonly CardButton[];
  otherControls?: readonly string[];
  web: string;
  phone: string;
  serverOnlyPropsKinds?: readonly string[];
};

// The decision endpoint reads the pending approval's action.id. The same
// registry-backed actions can appear in either approval surface.
const approvalButtons = [
  "invite.create",
  "channel.create",
  "channel.member.add",
  "agent.rename",
  "hosted.channels.grant",
  "workspace.settings.update",
  "agent.profile.update",
  "agent.invite",
  "member.avatar.set",
  "member.display_name.set",
  "message.pin",
  "message.unpin",
  "expression.create",
  "workspace.unfurl.update",
  "workspace.memory.update",
  "workspace.work_tier.update",
  "plugin.install",
  "team_ai.roles.set",
  "expression.set.create",
  "expression.set.plan",
  "dm.agent.admit",
].map((id) => ({ registry: "serverAction", id }) as const);

const suggestionProps = [
  "momo.command_suggest.v", // 1
  "momo.command_suggest.command_id", // command id
  "momo.command_suggest.for_member_id", // member id
  "momo.command_suggest.label", // optional server-derived string
] as const;

// Inventory only. The existing model readers and renderers own dispatch.
export const TIMELINE_CARD_LEDGER = {
  cards: {
    approval: {
      writer: "server",
      messageTypes: ["approval_request"],
      props: [
        "kind", // optional resume_offer or work_control_approval
        "approval_id", // string except for resume_offer
        "title", // optional string
        "summary", // optional string
        "approval_status", // optional status, with status as a legacy alias
        "action", // optional public action block with id, rows and rationale
        "execution", // optional host selection block
        "expires_at_ms", // optional timestamp
      ],
      agentFields: ["proposal.actionId", "proposal.args", "proposal.rationale", "toolCall.name", "toolCall.arguments"],
      buttons: approvalButtons,
      otherControls: ["approval decision", "resume offer", "details"],
      // Fallback: Missing approval id falls back to the message body unless it is a resume offer.
      web: "ApprovalBody",
      phone: "AgentCard",
      serverOnlyPropsKinds: ["resume_offer", "work_control_approval"],
    },
    tool: {
      writer: "server",
      messageTypes: ["tool_call", "tool_result"],
      props: [
        "name", // optional tool name, with tool_name and tool as aliases
        "label", // optional string
        "status", // optional run status
        "is_error", // optional boolean
        "error", // optional string
      ],
      agentFields: ["toolCall.name", "toolCall.arguments"],
      buttons: [],
      otherControls: ["details"],
      // Fallback: Uses the generic tool title and the message type or error flag for status.
      web: "ToolBody",
      phone: "AgentCard",
    },
    turn: {
      writer: "server",
      props: [
        "status", // optional run status
        "usage", // optional model and usage object
        "error", // optional string
        "error_code", // optional failure code
      ],
      agentFields: ["message.body"],
      buttons: [],
      otherControls: ["details"],
      // Fallback: Plain message without a readable turn record. Unknown nonempty failure codes use generic failure guidance.
      web: "TurnBody",
      phone: "AgentCard",
    },
    login_handoff: {
      writer: "server",
      messageTypes: ["approval_request"],
      props: [
        "kind", // login_handoff
        "approval_id", // optional string
        "session_id", // optional string
        "summary", // optional reason
        "approval_status", // optional status, with status as a legacy alias
        "control_started_at_ms", // optional timestamp
        "control_ended_at_ms", // optional timestamp
        "control_end_reason", // optional outcome code
      ],
      agentFields: ["toolCall.arguments.reason", "toolCall.arguments.session_id"],
      buttons: [],
      otherControls: ["approval decision", "open work session", "details"],
      // Fallback: Unknown control outcome falls back to the approval status. Missing session id leaves out the session link.
      web: "LoginHandoffBody",
      phone: "LoginHandoffCardView",
      serverOnlyPropsKinds: ["login_handoff"],
    },
    completion_report: {
      writer: "server",
      props: [
        "kind", // completion_report
        "title", // optional string
        "summary", // optional string
        "actions", // optional action rows
        "gates", // optional check rows
        "elapsed_ms", // optional nonnegative duration
      ],
      agentFields: ["title", "summary", "actions", "gates", "message.body"],
      buttons: [],
      otherControls: ["details"],
      // Fallback: No readable summary, actions or gates falls back to the turn reader, then to the message body.
      web: "CompletionReportBody",
      phone: "CompletionReportCardView",
      serverOnlyPropsKinds: ["completion_report"],
    },
    action_result: {
      writer: "server",
      messageTypes: ["tool_result"],
      props: [
        "momo.action_result.v", // 1
        "momo.action_result.action_id", // nonempty string
        "momo.action_result.status", // known result status
        "momo.action_result.rows", // optional public rows
        "momo.action_result.ref", // optional result reference
        "momo.action_result.next", // optional internal link
      ],
      agentFields: [],
      buttons: [],
      otherControls: ["open result link", "details"],
      // Fallback: Unknown version or status, or missing action id, falls back to the tool result.
      web: "ActionResultCard",
      phone: "ActionResultCardView",
    },
    request_bundle: {
      writer: "server",
      messageTypes: ["approval_request"],
      props: [
        "approval_id", // string, with approvalId as a legacy alias in the snapshot
        "approval_status", // optional string, with status as a legacy alias
        "intent", // optional public string
        "can_decide", // optional boolean
        "decision_mode", // optional inline or open
        "result", // optional status, code, line, rows, ref and next link
      ],
      agentFields: ["proposal.actionId", "proposal.args", "proposal.rationale", "toolCall.name", "toolCall.arguments"],
      buttons: approvalButtons,
      otherControls: ["approval decision", "open decision stage", "open result link", "details"],
      // Fallback: An older snapshot uses the approval data and existing decision-mode hints. Invalid result links are omitted.
      web: "RequestBundleCard",
      phone: "RequestBundleCard",
    },
    app_icon: {
      writer: "server",
      messageTypes: ["text"],
      props: [
        "kind", // app_icon
        "appIcon.v", // 1
        "appIcon.forMemberId", // member id of the person who asked
      ],
      agentFields: [],
      buttons: [],
      otherControls: ["pick a picture", "wear it on this Mac", "ask again", "undo"],
      // Fallback: Outside the Mac app, for anyone but the person who asked, or without exactly four pictures: the message and its pictures.
      web: "AppIconMakeCard",
      phone: "AttachmentList",
      serverOnlyPropsKinds: ["app_icon"],
    },
    "ai.connect": {
      writer: "agent_suggestion",
      props: [
        ...suggestionProps,
        "momo.command_suggest.args", // optional object with harness and scope
      ],
      agentFields: ["commandId", "args.harness", "args.scope", "body"],
      buttons: [{ registry: "suggestionCommand", id: "ai.connect" }],
      // Fallback: Unknown envelope falls back to the message body. Unreadable args or label leave a line without controls.
      web: "AiConnectSuggestion",
      phone: "AiConnectSuggestion",
    },
    "settings.open": {
      writer: "agent_suggestion",
      props: [
        ...suggestionProps,
        "momo.command_suggest.args", // object with section
      ],
      agentFields: ["commandId", "args.section", "body"],
      buttons: [{ registry: "suggestionCommand", id: "settings.open", surfaces: ["web"] }],
      // Fallback: Unknown envelope, unreadable section or label, or an unreachable settings page for the target falls back to the message body.
      web: "SettingsOpenSuggestion",
      phone: "SettingsOpenSuggestion",
    },
    "work.request.open": {
      writer: "agent_suggestion",
      props: [
        ...suggestionProps,
        "momo.command_suggest.args", // object with required prompt and optional harness
      ],
      agentFields: ["commandId", "args.prompt", "args.harness", "body"],
      buttons: [{ registry: "suggestionCommand", id: "work.request.open" }],
      // Fallback: Unknown envelope falls back to the message body. An unknown harness uses the sheet default. Unreadable prompt or label leaves a line without controls.
      web: "WorkRequestOpenSuggestion",
      phone: "WorkRequestSuggestion",
    },
  } satisfies Record<TimelineCardKind, CardEntry>,
  // These reserved wire kinds are read by other timeline, work or notification
  // projections. The Rust list reserves these alongside the card props kinds.
  otherServerOnlyPropsKinds: [
    "team_ai_invite_link",
    "dm_agent_membership",
    "group_created",
    "member_left",
    "renamed",
    "agent_invited",
    "agent_run_cancelled",
    "agent_paused",
    "work_session",
    "work_session_idle",
    "work_session_event",
    "work_session_notice",
    "agent_hosted_skip",
    "agent_run_timed_out",
    "a2a_blocked",
    "team_ai.delegate.v1",
    "huddle",
    "event_subscription_channel_notice",
    "webhook_settings_changed",
  ],
} as const;
