// =============================================================================
// 대화마다의 마지막 글 (ADR-0239 D1 ~ D6, #8126). 폰 첫 화면의 한 줄이 이 답에서 나온다.
//
//   GET /v1/workspaces/{ws}/conversations/latest?limit=  →  {"conversations": [{"channelId", "lastMessage"}]}
//
// - 문장은 서버가 짓지 않는다. 「사진 2장」 · 「승인 요청」은 여기서 일곱 언어로 쓴다(D3).
// - **미리 보기 글은 기기에 저장하지 않는다**(D6). 부르는 쪽은 메모리에만 두고, 새 답에 없는 방의 글은 바로 버린다.
// - 실시간 글은 서버가 다듬지 않은 원문이다(초대 링크 · 참조 표시 · 게스트에게 가릴 이름). 그대로 보여도 되는 글만 여기서 줄로 만들고, 나머지는
//   누가 · 언제만 먼저 바꾸고 다시 읽는다(`words: false`).
// =============================================================================

import type { MessageService } from "../../i18n/types";
import { ApiError, uuidEq, type Message } from "../../lib/api";
import { inviteCodesIn } from "../../lib/inviteMask";
import type { MessageNewEvent } from "../../lib/realtimeEvents";
import { arrayField, bool, num, record, str } from "../../lib/wire";
import { isPhotoAttachment, isVideoAttachment } from "../attachments/model";
import { serverSaysAbsent } from "../capabilities/serverSurfaces";
import { agentInviteJosa } from "../hostedAgents/agentInvite";
import { settingsRequest } from "../settings/api";
import { AGENT_CALL_ACTION } from "../timeline/agentCall";
import { messageRefStubsFromWire, type MessageRefStub } from "../timeline/originRef";

export interface ConversationAgentCall {
  agentMemberId?: string;
  agentName?: string;
  requestedBy?: string;
}

export interface ConversationLine {
  id: string;
  seq: number;
  authorMemberId: string;
  createdAtMs: number;
  type: string;
  cardKind?: string;
  agentCall?: ConversationAgentCall;
  text?: string;
  edited: boolean;
  images: number;
  videos: number;
  files: number;
  /** 글에 주소가 있어 서버에 다시 물어야 한다. 묻지 않는 자리(웹의 채널 카드)는 「(링크)」라고만 말한다. 글은 싣지 않는다. */
  link?: true;
  /** 그 글의 참조 자리표(ADR-0241 D5). 「○○ 님 요청」 글인지 안다. 옛 서버는 싣지 않는다. */
  refs?: readonly MessageRefStub[];
}

/** 답이나 프레임에 실린 참조 자리표. 없으면 칸을 만들지 않는다. */
const refsOf = (value: unknown): Pick<ConversationLine, "refs"> => {
  const refs = messageRefStubsFromWire(value);
  return refs.length === 0 ? {} : { refs };
};

/** 소문자 channel id → 마지막 글. 서버의 차례(최근 글부터) 그대로다. */
export type ConversationLines = Readonly<Record<string, ConversationLine>>;

/** 이 길이 없는 옛 서버면 `null` — 부르는 쪽은 지금 목록 그대로 둔다. */
export type LatestConversations = ConversationLines | null;

/** 서버의 한 번 상한(`LATEST_LIMIT_MAX`). */
export const LATEST_CONVERSATIONS_LIMIT = 500;
const TEXT_CHARS = 80;

const count = (source: unknown, key: string): number => Math.max(0, Math.floor(num(source, key) ?? 0));

/** 프레임 · 메시지의 첨부 배열을 사진 · 동영상 · 파일 개수로 센다. 이름과 크기는 읽지 않는다. */
function countAttachments(value: unknown): { images: number; videos: number; files: number } {
  if (!Array.isArray(value) || value.length === 0) return { images: 0, videos: 0, files: 0 };
  let images = 0;
  let videos = 0;
  let files = 0;
  for (const entry of value) {
    const mime = str(entry, "mime");
    if (mime === undefined) continue;
    if (isPhotoAttachment({ mime })) images += 1;
    else if (isVideoAttachment({ mime })) videos += 1;
    else files += 1;
  }
  return { images, videos, files };
}

function agentCallFromProps(props: unknown, authorMemberId: string): ConversationAgentCall | undefined {
  const action = record(record(props)?.["action"]);
  if (str(action, "id") !== AGENT_CALL_ACTION) return undefined;
  const row = str(arrayField(action, "rows")?.[0], "value") ?? "";
  const named = /^(.*?)\s*\(@([^)]+)\)\s*$/.exec(row);
  const agentName = (named?.[1] ?? row).trim() || undefined;
  const agentMemberId = str(props, "agent_member_id");
  const requestedBy = str(props, "requested_by") ?? authorMemberId;
  return {
    ...(agentMemberId === undefined ? {} : { agentMemberId }),
    ...(agentName === undefined ? {} : { agentName }),
    requestedBy,
  };
}

export function conversationLineFromWire(value: unknown): ConversationLine | null {
  const id = str(value, "id");
  const seq = num(value, "seq");
  const authorMemberId = str(value, "authorMemberId");
  const createdAtMs = num(value, "createdAtMs");
  if (id === undefined || seq === undefined || authorMemberId === undefined || createdAtMs === undefined) return null;
  const type = str(value, "type") ?? "text";
  const cardKind = str(value, "cardKind");
  const text = type === "system" && cardKind === "project_news" ? undefined : str(value, "text");
  const files = record(value)?.attachments;
  const actionId = str(value, "actionId") ?? str(value, "action_id");
  const wireAgentId = str(value, "agentMemberId") ?? str(value, "agent_member_id");
  const wireAgentName = str(value, "agentName") ?? str(value, "agent_name");
  const agentCall: ConversationAgentCall | undefined =
    type === "approval_request" && (actionId === AGENT_CALL_ACTION || cardKind === "dm_agent_admit")
      ? {
          ...(wireAgentId === undefined ? {} : { agentMemberId: wireAgentId }),
          ...(wireAgentName === undefined ? {} : { agentName: wireAgentName }),
          requestedBy: str(value, "requestedBy") ?? str(value, "requested_by") ?? authorMemberId,
        }
      : undefined;
  return {
    id, seq, authorMemberId, createdAtMs,
    type,
    ...(cardKind === undefined ? {} : { cardKind }),
    ...(agentCall === undefined ? {} : { agentCall }),
    ...(text === undefined || text === "" ? {} : { text }),
    edited: bool(value, "edited") === true,
    images: count(files, "images"), videos: count(files, "videos"), files: count(files, "files"),
    ...refsOf(record(value)?.refs),
  };
}

/** 200 에 다른 몸통을 싣는 옛 서버 · 중간 서버도 「없음」으로 읽는다. 읽지 못한 줄 하나는 그 줄만 버린다. */
export function latestConversationsFromWire(value: unknown): LatestConversations {
  const rows = arrayField(value, "conversations");
  if (rows === null) return null;
  const lines: Record<string, ConversationLine> = {};
  for (const row of rows) {
    const channelId = str(row, "channelId");
    const line = conversationLineFromWire(record(row)?.lastMessage);
    if (channelId !== undefined && line !== null) lines[channelId.toLowerCase()] = line;
  }
  return lines;
}

export async function fetchLatestConversations(workspaceId: string): Promise<LatestConversations> {
  try {
    return latestConversationsFromWire(
      await settingsRequest<unknown>(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/conversations/latest?limit=${LATEST_CONVERSATIONS_LIMIT}`
      )
    );
  } catch (error) {
    if (error instanceof ApiError && serverSaysAbsent(error)) return null;
    throw error;
  }
}

/** 목록의 본류가 아닌 것(D2): 도구 기록 · 시스템 줄 · 작업 세션 카드 · 스레드에만 있는 답글. */
function quiet(type: string, kind?: string): boolean {
  return type === "tool_call" || type === "tool_result" || (type === "system" && kind !== "project_news");
}
/**
 * 서버가 손보고 내보내는 표시: 주소(초대 링크일 수 있다) · 참조 표시 · oort가 내는 자격(에이전트 초대 코드도)과 백분율로 바꿔 쓴 글자. 뒤의 둘은
 * 서버의 가리개가 보는 글과 같은 조건이다(`momo_wire::invite_link`: `momo_` 나 `%` 가 없으면 자격이 없다). ADR-0162 증보 18 「가리는 자리」.
 */
const NEEDS_SERVER = /https?:|join\?|code=|momo_|%[0-9a-f]{2}|\{\{/i;

/**
 * 실시간 글 하나를 줄로. `null` 이면 첫 화면의 줄이 아니다. `words` 가 거짓이면 글은 서버에 다시 물어야 한다(그동안은 글 없이).
 */
export function conversationLineFromFrame(
  event: MessageNewEvent
): { channelId: string; line: ConversationLine; words: boolean } | null {
  const { payload } = event;
  const kind = str(payload.props, "kind");
  if (quiet(payload.type, kind)) return null;
  if (payload.root_id != null && payload.also_in_channel !== true) return null;
  if (kind === "work_session") return null;
  const props = record(payload.props) ?? {};
  const body = payload.type === "text" ? (payload.body ?? "").split(/\s+/).filter(Boolean).join(" ") : "";
  // 카드거나 구독 알림이면 서버의 규칙(이름 가림 · 링크 가림)이 걸린다. 초대는 가리개에게도 묻는다: 표시 낱말 안에 보이지 않는 글자가 끼면
  // `NEEDS_SERVER` 는 모른다(ADR-0243 D12).
  const plain = kind === undefined && props.subscription_notice === undefined && props.source === undefined &&
    !NEEDS_SERVER.test(body) && inviteCodesIn(payload.body ?? "").length === 0;
  const chars = [...body];
  const text = chars.length > TEXT_CHARS ? `${chars.slice(0, TEXT_CHARS).join("")}…` : body;
  const counts = countAttachments(payload.attachments);
  const agentCall = payload.type === "approval_request" ? agentCallFromProps(payload.props, payload.author_member_id) : undefined;
  return {
    channelId: payload.channel_id.toLowerCase(),
    words: (payload.type === "system" && kind === "project_news") || (plain && body !== "") || agentCall !== undefined,
    line: {
      id: payload.id, seq: payload.seq, authorMemberId: payload.author_member_id,
      createdAtMs: payload.created_at_ms ?? event.ts, type: payload.type,
      ...(kind === undefined ? {} : { cardKind: kind }),
      ...(agentCall === undefined ? {} : { agentCall }),
      ...(plain && text !== "" ? { text } : {}),
      ...(!plain && /https?:/i.test(body) ? { link: true as const } : {}),
      edited: event.type === "message.edited", ...counts, ...refsOf(payload.refs),
    },
  };
}

/** 서버 참조 표시(`{{ref:…}}`). 미리 보기에서는 낱말 없이 뺀다. */
const REFERENCE = /\{\{ref:[^}]*\}\}/g;

/**
 * 대화에서 읽어 온 글을 같은 줄로(꾹 눌러 보는 미리 보기). 본류에 보이지 않는 글이면 `null`. 읽어 온 글은 서버가 이 사람에게 보여 주기로 한 것이라
 * 가리지 않는다.
 */
export function conversationLineFromMessage(message: Message): ConversationLine | null {
  const kind = str(message.props, "kind");
  if (quiet(message.type, kind) || kind === "work_session" || message.state === "deleted" || message.rootId != null) return null;
  const files = message.attachments ?? [];
  const images = files.filter(isPhotoAttachment).length;
  const videos = files.filter((file) => typeof file.mime === "string" && file.mime.startsWith("video/")).length;
  const text = message.type === "text" ? (message.body ?? "").replace(REFERENCE, "").trim() : "";
  const agentCall = message.type === "approval_request" ? agentCallFromProps(message.props, message.authorMemberId) : undefined;
  return {
    id: message.id, seq: message.seq, authorMemberId: message.authorMemberId, createdAtMs: message.createdAtMs, type: message.type,
    ...(kind === undefined ? {} : { cardKind: kind }),
    ...(agentCall === undefined ? {} : { agentCall }),
    ...(text === "" ? {} : { text }),
    edited: false, images, videos, files: files.length - images - videos,
    ...(message.refs?.length ? { refs: message.refs } : {}),
  };
}

/** 마지막 글이 하는 말. 글이 있으면 글, 없으면 사진 · 동영상 · 파일 · 카드의 이름. 아직 모르면 `null`. */
export function conversationLineText(
  formatMessage: MessageService["formatMessage"],
  line: ConversationLine,
  context?: { viewerId?: string; nameOf?: (memberId: string) => string | undefined }
): string | null {
  if (line.type === "system" && line.cardKind === "project_news") return formatMessage("workItems.news.fallback");
  if (line.text !== undefined) return line.text;
  const { images, videos, files } = line;
  if (images + videos + files > 0) {
    const parts = [
      images > 0 ? formatMessage("sidebar.latest.photos", { count: images }) : null,
      videos > 0 ? formatMessage("sidebar.latest.videos", { count: videos }) : null,
      files > 0 ? formatMessage("sidebar.latest.files", { count: files }) : null,
    ].filter((part): part is string => part !== null);
    return parts.join(", ");
  }
  // 실시간으로 온 사진 · 동영상 · 파일은 장수를 받기 전에 0 으로 올 수 있다. 그때도 종류 말을 먼저 세우고 서버 답으로 수를 맞춘다.
  if (line.type === "image") return formatMessage("sidebar.latest.photos", { count: 1 });
  if (line.type === "video") return formatMessage("sidebar.latest.videos", { count: 1 });
  if (line.type === "file") return formatMessage("sidebar.latest.files", { count: 1 });
  if (line.agentCall !== undefined) {
    const agent =
      (line.agentCall.agentMemberId ? context?.nameOf?.(line.agentCall.agentMemberId)?.trim() : undefined) ||
      line.agentCall.agentName?.trim();
    if (agent) {
      const callerId = line.agentCall.requestedBy ?? line.authorMemberId;
      const josa = agentInviteJosa(agent);
      if (context?.viewerId !== undefined && uuidEq(callerId, context.viewerId)) {
        return formatMessage("sidebar.latest.agentCalledMine", { agent, josa });
      }
      const actor = context?.nameOf?.(callerId)?.trim();
      if (actor) {
        return formatMessage("sidebar.latest.agentCalledBy", { actor, agent, josa });
      }
      return formatMessage("sidebar.latest.agentCalledMine", { agent, josa });
    }
  }
  if (line.type === "approval_request") return formatMessage("sidebar.latest.approval");
  if (line.cardKind === "team_ai_invite_link") return formatMessage("sidebar.latest.inviteLink");
  if (line.type !== "text" || line.cardKind !== undefined) return formatMessage("sidebar.latest.card");
  return null;
}
