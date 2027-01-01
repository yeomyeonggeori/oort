import type { Message, ReadState } from "../../lib/api";
import { threadRollup, uuidEq } from "../../lib/api";
import { effectiveUnreadStartSeq } from "../readState/model";
import { attachmentPreviewLine } from "../attachments/model";
import type { FilterTabsSpec } from "../common/filterTabs";
import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { copyWithoutInvites } from "../../lib/inviteMask";
import { approvalRowControl, awaitedApprovalId } from "../approvals/canDecide";
import type { InboxWireKind, ServerInboxItem } from "./serverInbox";
import type { MessageRefStub } from "../timeline/originRef";
import {
  mailboxSource,
  sourceSaysKind,
  type InboxRequester,
  type MailboxPlace,
  type MailboxSource,
} from "./source";
import {
  actorToken,
  relativeLabel,
  type ActorNames,
  type FeedItem,
} from "./model";

// =============================================================================
// 인박스 = 나와 관련된 것의 목록 (#3663, 원천 교체 #3684/ADR-0199). 메일함·알림함처럼
// 한 줄 한 줄이 「누가, 어디서, 무슨 일로 나를 찾았는가」를 말하고, 오른쪽 패널이 그
// 맥락을 연다.
//
// 이 파일은 순수 판정이다. 항목의 원천은 둘이고, 화면은 어느 쪽이든 같은 모양
// (MailboxEntry)만 본다.
//
// ## 서버 투영 (정본, `serverEntry`)
//
// 서버가 `GET /inbox`로 「나와 관련된 것」을 기억해서 준다(ADR-0199). 종류는
// 답글(reply: 내 글에 답·인용), 멘션, 스레드, DM이고, 읽은 항목도 30일 동안 목록에
// 남는다. 읽음은 **항목마다** 서버가 가진다: 항목을 읽어도 채널 읽음 위치는 움직이지
// 않고, 채널에서 읽으면 그 안의 항목이 함께 읽음이 된다(한 방향).
//
// ## 구 서버 후퇴 (`dmEntry`·`mentionEntry`·`threadEntry`·`composeMailbox`)
//
// 인박스 투영이 없는 서버(v0.1.20 이하)는 `GET /inbox`가 404다. 그때만 이미 있는 네 가지
// 읽기 계약을 클라이언트에서 모은다.
//
//   DM       DM 채널의 최근 메시지 페이지 + 채널 read-state(읽음/안 읽음 둘 다 보인다)
//   멘션     read-state.mention_count 뒤의 메시지 중 서버가 기록한 멘션(안 읽은 것만)
//   스레드   내가 쓴 글의 `thread` 롤업(last_reply_seq)이 읽음 기준 뒤에 있는 것
//   처리할 일 대기 중 승인(`GET …/approvals?status=pending`)
//
// 후퇴 경로의 읽음 기준은 채널 커서 하나다(ADR-0178 D3). 안 읽음은 언제나
// `effectiveUnreadStartSeq(readState)` 이후인가로만 판정하고, 한 항목을 읽음으로
// 표시하면 같은 채널의 그 앞 메시지도 함께 읽음이 된다.
//
// 어느 경로든 처리할 일(승인)은 서버 투영에 저장되지 않는 상태 사실이라 따로 합친다.
// 클라이언트가 채널을 훑어 역사를 만들지 않는다(P7): 후퇴 경로가 읽은 멘션과 내가 답만
// 한 스레드를 못 보여 주는 것은 알려진 한계이고, 서버 경로가 그것을 채운다.
// =============================================================================

export type MailboxKind = "dm" | "mention" | "reply" | "thread" | "task";

export type MailboxFilter =
  | "all"
  | "unread"
  | "mention"
  | "reply"
  | "dm"
  | "thread"
  | "task";

export const MAILBOX_FILTERS: readonly MailboxFilter[] = [
  "all",
  "unread",
  "mention",
  "reply",
  "dm",
  "thread",
  "task",
];

// 문구는 `i18n/catalogs/<언어>/inbox.json`에 있다. 값을 엮어 한 줄을 짓는 함수(항목 빌더 · 낭독문)만 `formatMessage`를 받는다.
type FormatMessage = LocaleService["formatMessage"];

const FILTER_LABEL_KEYS = {
  all: "inbox.mailbox.filterAll",
  unread: "inbox.mailbox.filterUnread",
  mention: "inbox.mailbox.filterMention",
  reply: "inbox.mailbox.filterReply",
  dm: "inbox.mailbox.filterDm",
  thread: "inbox.mailbox.filterThread",
  task: "inbox.mailbox.filterTask",
} as const satisfies Record<MailboxFilter, PlainMessageKey>;

export function mailboxFilterLabelKey(filter: MailboxFilter): PlainMessageKey {
  return FILTER_LABEL_KEYS[filter];
}

export function parseMailboxFilter(raw: string | null): MailboxFilter {
  return MAILBOX_FILTERS.includes(raw as MailboxFilter)
    ? (raw as MailboxFilter)
    : "all";
}

export function mailboxTabId(filter: MailboxFilter): string {
  return `inbox-tab-${filter}`;
}

export function mailboxPanelId(filter: MailboxFilter): string {
  return `inbox-panel-${filter}`;
}

export const MAILBOX_FILTER_TABS: FilterTabsSpec<MailboxFilter> = {
  label: { key: "inbox.filter.tabsLabel" },
  values: MAILBOX_FILTERS,
  labelFor: (filter) => ({ key: mailboxFilterLabelKey(filter) }),
  tabId: mailboxTabId,
  panelId: mailboxPanelId,
  testId: mailboxTabId,
};

export interface MailboxEntry {
  /** 목록 안에서 유일한 키. 채널이 같아도 종류가 다르면 다른 항목이다. */
  key: string;
  kind: MailboxKind;
  channelId: string;
  /** 사람이 읽는 채널 이름 (DM은 상대 이름). */
  channelLabel: string;
  /**
   * 오른쪽 패널 머리의 종류와 장소: 「DM · 서연」 / 「멘션 · #workbench」 / 「스레드 · #workbench」 /
   * 「처리할 일 · 승인 요청」. 목록 줄의 둘째 줄은 이것이 아니라 `source`다(#5696).
   */
  typeLabel: string;
  /** 목록 줄의 출처 한 줄 판정(#5696). 문장은 `mailboxSourceLine`이 사전 키로 짓는다. */
  source: MailboxSource;
  /**
   * 출처 줄 꼬리 「· ○○ 님 요청」의 판정(#7210, `inboxRequester`). 없으면 꼬리가 없다. 받은함 응답이 아니라
   * 풀기 읽기 답에서 화면이 채운다(ADR-0226 증보 E6).
   */
  requester?: InboxRequester | null;
  /** 아바타와 한 줄의 주어. 에이전트·사람 모두 표시 이름(`actorToken`). */
  actor: string;
  actorMemberId?: string;
  actorIsAgent: boolean;
  /** 본문 한 줄. 비어 있으면 빈 문자열이 아니라 `undefined`가 아닌 설명 문장이 온다. */
  preview: string;
  atMs: number;
  timeLabel: string;
  unread: boolean;
  /** DM·스레드에서 안 읽은 메시지 수(서버 커서 산술). 0이면 숫자 없음. */
  unreadCount: number;
  /** 타임라인 앵커와 읽음 커서를 옮길 위치. */
  seq?: number;
  messageId?: string;
  /** 이름과 말이 온 글. `messageId`(앵커)와 다를 때만 있다: 내 글에 달린 답글의 줄은 자리가 내 글이고 말은 마지막 답글이다. */
  saidInMessageId?: string;
  /** 말이 온 글의 참조 자리표. 가릴지 정할 때만 읽는다(ADR-0241 D5). */
  refs?: readonly MessageRefStub[];
  /** 스레드 항목의 루트 메시지 id. 답장은 이 루트로 보낸다. */
  rootId?: string;
  /** 스레드 항목: 내 글(루트)의 본문 한 줄. 패널이 맥락 맨 위에 둔다. */
  rootPreview?: string;
  /** 처리할 일이면 결정 컨트롤을 그릴 승인 행. */
  task?: FeedItem;
  /** 「왜 이게 여기 왔는지」. */
  reason: string;
  /**
   * 서버 투영 항목의 id. 있으면 읽음은 `PUT …/inbox/{id}/read`이고 채널 읽음 위치는
   * 움직이지 않는다. 없으면(후퇴 경로) 채널 커서가 읽음 기준이다.
   */
  itemId?: string;
  /** 서버가 붙인 사유 전부(우선순위 순). 필터는 종류가 아니라 이 사유로 건다. */
  reasons?: readonly MailboxKind[];
  /** 답글 항목: 내가 쓴 글(인용된 글)의 본문 한 줄. */
  quotedPreview?: string;
  quotedDeleted?: boolean;
  /** 가린 글의 줄이다(ADR-0241 D5). 이름 · 얼굴 · 글은 화면이 이미 비웠다. */
  hidden?: true;
  /** 얼굴 자리에 금지 표시가 선다: 내가 차단한 사람 쪽의 글이다. 없으면 깃발이다. */
  hiddenMark?: "blocked";
  /**
   * 에이전트가 든 대화 하나를 말하는 줄이다(`foldAgentTalks`, #8126). 읽음은 항목(`itemId`)이 아니라 그 대화의 읽음 위치다: 위치를 `seq`까지 올리면
   * 접힌 글이 모두 함께 읽힌다(ADR-0199 D3의 위치 → 항목).
   */
  talk?: true;
}

// ---- 읽음 -------------------------------------------------------------

/** 이 채널 상태에서 `seq`가 안 읽은 쪽인가. 합성은 `effectiveUnreadStartSeq` 한 곳. */
export function isUnreadSeq(
  readState: ReadState | undefined,
  seq: number
): boolean {
  if (!readState) return false;
  return seq >= effectiveUnreadStartSeq(readState);
}

function unreadCountOf(readState: ReadState | undefined): number {
  if (!readState) return 0;
  const start = effectiveUnreadStartSeq(readState);
  return Math.max(0, readState.latestSeq - start + 1);
}

// ---- 빌더 -------------------------------------------------------------

function bodyLine(formatMessage: FormatMessage, message: Message): string {
  if (message.state === "deleted") return formatMessage("inbox.preview.deleted");
  // 받은함의 한 줄은 사본이다: 초대 코드는 싣지 않는다(ADR-0243 D12).
  const body = copyWithoutInvites(message.body ?? "", formatMessage).trim().replace(/\s+/g, " ");
  if (body.length > 0) return body;
  // 글 없이 사진·파일만 보낸 메시지(#4294): 「내용 없는 메시지」가 아니라 무엇이 왔는지 말한다.
  return (
    attachmentPreviewLine((key, values) => formatMessage(key, values as never), message.attachments) ??
    formatMessage("inbox.preview.empty")
  );
}

function isConversational(message: Message): boolean {
  return message.type === "text" && message.rootId === undefined;
}

/**
 * DM 한 건. 최근 페이지에서 가장 새 대화형 메시지를 대표로 삼는다.
 *
 * 마지막 말이 내 것이어도 항목은 남는다: 메일함의 「대화」처럼 읽은 DM도 목록에서
 * 사라지지 않는다. 그때는 상대의 마지막 말이 아니라 내 말이므로 「나:」로 구분한다.
 */
export function dmEntry(input: {
  formatMessage: FormatMessage;
  channelId: string;
  channelLabel: string;
  /** 출처 줄의 장소(`mailboxPlace`). */
  place: MailboxPlace;
  readState: ReadState | undefined;
  messages: readonly Message[];
  selfMemberId: string;
  actorFor: (memberId: string) => ActorNames;
  nowMs: number;
}): MailboxEntry | null {
  const { formatMessage } = input;
  const candidates = input.messages.filter(isConversational);
  if (candidates.length === 0) return null;
  const latest = candidates.reduce((a, b) => (b.seq > a.seq ? b : a));
  const mine = uuidEq(latest.authorMemberId, input.selfMemberId);
  const actor = input.actorFor(latest.authorMemberId);
  const unreadCount = unreadCountOf(input.readState);
  // 읽음 판정은 채널 커서 하나다. 내 말이 대표여도 그 뒤에 안 읽은 것이 있을 수는 없다.
  const unread = !mine && isUnreadSeq(input.readState, latest.seq);
  return {
    key: `dm:${input.channelId.toLowerCase()}`,
    kind: "dm",
    channelId: input.channelId,
    channelLabel: input.channelLabel,
    typeLabel: formatMessage("inbox.mailboxType.dm", { channel: input.channelLabel }),
    // 대표는 대화형(루트) 메시지뿐이라 스레드 안의 글이 아니다.
    source: mailboxSource("dm", input.place, false),
    actor: mine ? formatMessage("inbox.mailbox.actorMe") : actorToken(actor),
    actorMemberId: latest.authorMemberId,
    ...(latest.refs === undefined ? {} : { refs: latest.refs }),
    actorIsAgent: !mine && actor.isAgent,
    preview: mine
      ? formatMessage("inbox.mailbox.previewMine", {
          text: bodyLine(formatMessage, latest),
        })
      : bodyLine(formatMessage, latest),
    atMs: latest.createdAtMs,
    timeLabel: relativeLabel(formatMessage, latest.createdAtMs, input.nowMs),
    unread,
    unreadCount: unread ? unreadCount : 0,
    seq: latest.seq,
    messageId: latest.id,
    reason: formatMessage(mine ? "inbox.reason.dmMine" : "inbox.reason.dm"),
  };
}

/** 멘션 한 건. 서버가 기록한 멘션만 온다(`mention_member_ids`). 안 읽은 것뿐이다. */
export function mentionEntry(
  formatMessage: FormatMessage,
  message: Message,
  actor: ActorNames,
  channelLabel: string,
  nowMs: number,
  /** 출처 줄의 장소(`mailboxPlace`). */
  place: MailboxPlace
): MailboxEntry {
  return {
    key: `mention:${message.id}`,
    kind: "mention",
    channelId: message.channelId,
    channelLabel,
    typeLabel: formatMessage("inbox.mailboxType.mention", { channel: channelLabel }),
    source: mailboxSource("mention", place, message.rootId !== undefined),
    actor: actorToken(actor),
    actorMemberId: message.authorMemberId,
    ...(message.refs === undefined ? {} : { refs: message.refs }),
    actorIsAgent: actor.isAgent,
    preview: bodyLine(formatMessage, message),
    atMs: message.createdAtMs,
    timeLabel: relativeLabel(formatMessage, message.createdAtMs, nowMs),
    unread: true,
    unreadCount: 0,
    seq: message.seq,
    messageId: message.id,
    ...(message.rootId === undefined ? {} : { rootId: message.rootId }),
    reason: formatMessage("inbox.reason.mention"),
  };
}

/**
 * 내 글에 달린 새 답글. 내가 쓴 루트의 롤업이 읽음 기준 뒤에 있을 때만 항목이 된다.
 *
 * 롤업에는 마지막 답글의 본문이 없다. 본문을 이미 받아 둔 답글(`lastReply`)이 있으면
 * 그 한 줄을, 아니면 루트 본문을 보여 주고 「답글 N개」로 이유를 말한다.
 */
export function threadEntry(input: {
  formatMessage: FormatMessage;
  root: Message;
  channelLabel: string;
  /** 출처 줄의 장소(`mailboxPlace`). */
  place: MailboxPlace;
  readState: ReadState | undefined;
  lastReply: Message | undefined;
  selfMemberId: string;
  actorFor: (memberId: string) => ActorNames;
  nowMs: number;
}): MailboxEntry | null {
  const { formatMessage } = input;
  const rollup = threadRollup(input.root);
  if (rollup === null) return null;
  if (!uuidEq(input.root.authorMemberId, input.selfMemberId)) return null;
  if (!isUnreadSeq(input.readState, rollup.lastReplySeq)) return null;
  const reply = input.lastReply;
  const replyAuthor = reply ? input.actorFor(reply.authorMemberId) : undefined;
  const actor = replyAuthor
    ? actorToken(replyAuthor)
    : formatMessage("inbox.mailbox.actorThread");
  return {
    key: `thread:${input.root.id}`,
    kind: "thread",
    channelId: input.root.channelId,
    channelLabel: input.channelLabel,
    typeLabel: formatMessage("inbox.mailboxType.thread", { channel: input.channelLabel }),
    source: mailboxSource("thread", input.place, true),
    actor,
    ...(reply ? { actorMemberId: reply.authorMemberId, saidInMessageId: reply.id, ...(reply.refs === undefined ? {} : { refs: reply.refs }) } : {}),
    actorIsAgent: replyAuthor?.isAgent ?? false,
    preview: reply
      ? bodyLine(formatMessage, reply)
      : formatMessage("inbox.mailbox.threadPreview", {
          count: rollup.replyCount,
          text: bodyLine(formatMessage, input.root),
        }),
    atMs: rollup.lastReplyAtMs,
    timeLabel: relativeLabel(formatMessage, rollup.lastReplyAtMs, input.nowMs),
    unread: true,
    unreadCount: 0,
    seq: rollup.lastReplySeq,
    messageId: input.root.id,
    rootId: input.root.id,
    rootPreview: bodyLine(formatMessage, input.root),
    reason: formatMessage("inbox.reason.threadNewReply"),
  };
}

/** 처리할 일 한 건: 결정을 기다리는 승인. 결정할 수 있는 행만 온다. */
export function taskEntry(
  formatMessage: FormatMessage,
  item: FeedItem,
  nowMs: number
): MailboxEntry | null {
  if (awaitedApprovalId(approvalRowControl(item, { offline: false })) === null) return null;
  return {
    key: item.key,
    kind: "task",
    channelId: item.channelId,
    channelLabel: item.channelLabel,
    typeLabel: formatMessage("inbox.mailboxType.task"),
    source: mailboxSource("task", { kind: "channel", name: null }, false),
    actor: item.actor,
    ...(item.actorMemberId === undefined ? {} : { actorMemberId: item.actorMemberId }),
    actorIsAgent: item.actorIsAgent,
    preview: item.predicate,
    atMs: item.sortAtMs > 0 ? item.sortAtMs : nowMs,
    timeLabel: item.timeLabel,
    unread: true,
    unreadCount: 0,
    ...(item.seq === undefined ? {} : { seq: item.seq }),
    ...(item.messageId === undefined ? {} : { messageId: item.messageId }),
    task: item,
    reason: item.reason,
  };
}

// ---- 서버 투영 항목 -----------------------------------------------------

const SERVER_KIND: Record<InboxWireKind, Exclude<MailboxKind, "task">> = {
  reply_to_me: "reply",
  mention: "mention",
  thread_reply: "thread",
  dm: "dm",
};

const SERVER_TYPE_KEYS = {
  reply: "inbox.mailboxType.reply",
  mention: "inbox.mailboxType.mention",
  thread: "inbox.mailboxType.thread",
  dm: "inbox.mailboxType.dm",
} as const;

const SERVER_REASON_KEYS = {
  reply: "inbox.reason.reply",
  mention: "inbox.reason.mentionServer",
  thread: "inbox.reason.threadParticipant",
  dm: "inbox.reason.dm",
} as const satisfies Record<Exclude<MailboxKind, "task">, PlainMessageKey>;

function previewLine(
  formatMessage: FormatMessage,
  preview: string,
  deleted: boolean
): string {
  if (deleted) return formatMessage("inbox.preview.deleted");
  const text = preview.trim().replace(/\s+/g, " ");
  return text.length > 0 ? text : formatMessage("inbox.preview.empty");
}

/** 서버 와이어 종류(`reply_to_me`…)를 화면 종류로. */
export function mailboxKindOfWire(kind: InboxWireKind): MailboxKind {
  return SERVER_KIND[kind];
}

/**
 * 서버 항목이 아직 안 읽음인가 (#5331). 항목의 `readAt`이 비었고 **그 채널의 읽음 위치가 항목을 지나지
 * 않았을 때**만이다.
 *
 * 서버는 채널 읽음 위치가 전진하는 트랜잭션에서 그 채널의 `seq <= 위치` 안 읽은 항목을 읽음으로 채운다
 * (ADR-0199 D3, 위치 → 항목 한 방향). 그 일은 서버 안에서 끝나서 목록 응답은 그 전의 스냅샷으로 남을 수
 * 있다 — 항목을 눌러 대화를 연 직후의 재조회가 그렇고(그때 위치는 아직 안 갔다), 홈에서 연 대화·알림 탭·다른
 * 기기에서 읽은 것은 목록이 다시 읽히지도 않는다. 클라이언트는 읽음 위치(read-state 투영)를 이미 따로 들고 있고
 * 그것은 위치가 움직일 때마다 다시 읽힌다. 그래서 두 사실을 합친다: 목록이 읽음이라 하거나 위치가 항목을
 * 지났으면 안 읽음이 아니다. 점을 켜는 방향은 없다(항목 → 위치 방향이 없는 것과 같은 규칙).
 *
 * `lastReadSeq`를 모르면(투영이 아직 안 왔다) 항목의 `readAt`만 본다.
 */
export function isServerItemUnread(
  item: ServerInboxItem,
  lastReadSeq: number | undefined
): boolean {
  if (item.readAtMs !== null) return false;
  return lastReadSeq === undefined || item.message.seq > lastReadSeq;
}

/**
 * 서버 투영 한 건. 안 읽음은 `isServerItemUnread` 한 곳이 정한다(항목의 `readAt`, 그리고 채널 읽음
 * 위치를 아는 호출자는 `lastReadSeq`로). 읽은 항목도 그대로 항목이다 — 목록에서 사라지지 않는다.
 */
export function serverEntry(
  item: ServerInboxItem,
  input: {
    formatMessage: FormatMessage;
    channelLabel: string;
    /** 출처 줄의 장소(`mailboxPlace`, 서버 항목의 `channel`을 `wire`로 넘겨 짓는다). */
    place: MailboxPlace;
    actor: ActorNames;
    nowMs: number;
    /** 이 항목의 채널에 대한 서버 읽음 위치(`read_state.last_read_seq`). 모르면 생략. */
    lastReadSeq?: number;
  }
): MailboxEntry {
  const { formatMessage } = input;
  const kind = SERVER_KIND[item.kind];
  const quoted = item.quotedMessage;
  return {
    key: `inbox:${item.id.toLowerCase()}`,
    itemId: item.id,
    kind,
    reasons: item.reasons.map((reason) => SERVER_KIND[reason]),
    channelId: item.channel.id,
    channelLabel: input.channelLabel,
    typeLabel: formatMessage(SERVER_TYPE_KEYS[kind], { channel: input.channelLabel }),
    source: mailboxSource(
      kind,
      input.place,
      item.kind === "thread_reply" || item.rootId !== undefined
    ),
    actor: actorToken(input.actor),
    actorMemberId: item.actorMemberId,
    ...(item.refs === undefined ? {} : { refs: item.refs }),
    actorIsAgent: input.actor.isAgent,
    preview: previewLine(formatMessage, item.message.preview, item.message.deleted),
    atMs: item.createdAtMs,
    timeLabel: relativeLabel(formatMessage, item.createdAtMs, input.nowMs),
    unread: isServerItemUnread(item, input.lastReadSeq),
    unreadCount: 0,
    seq: item.message.seq,
    messageId: item.message.id,
    ...(item.rootId === undefined ? {} : { rootId: item.rootId }),
    ...(quoted === undefined
      ? {}
      : {
          quotedPreview: previewLine(formatMessage, quoted.preview, quoted.deleted),
          quotedDeleted: quoted.deleted,
        }),
    reason: formatMessage(SERVER_REASON_KEYS[kind]),
  };
}

// ---- 오른쪽 패널 맥락 창 (#3694) ----------------------------------------

/** 항목 메시지 앞뒤로 보여 줄 개수. 긴 채널이어도 패널은 몇 개만 연다. */
export const CONTEXT_BEFORE = 4;
export const CONTEXT_AFTER = 2;

/**
 * 패널에 보일 메시지와 항목 메시지(`targetIndex`)를 정한다. `messages`는 seq 오름차순.
 *
 * `window: true`면 항목 메시지를 가운데 두고 앞 `CONTEXT_BEFORE`·뒤 `CONTEXT_AFTER`개만
 * 남긴다. 페이지에 항목 메시지가 없으면(삭제·범위 밖) 자르지 않고 `targetIndex`는 -1이다 —
 * 없는 위치를 아는 척 스크롤하지 않는다. `window: false`는 DM·스레드처럼 받은 대화를
 * 통째로 보일 때다(자르지 않고 위치만 알려 준다).
 */
export function contextWindow<T extends { id: string; seq: number }>(
  messages: readonly T[],
  target: { messageId?: string; seq?: number },
  options: { window: boolean }
): { rows: T[]; targetIndex: number } {
  const byId =
    target.messageId === undefined
      ? -1
      : messages.findIndex((m) => uuidEq(m.id, target.messageId as string));
  const index =
    byId >= 0
      ? byId
      : target.seq === undefined
        ? -1
        : messages.findIndex((m) => m.seq === target.seq);
  if (index < 0) return { rows: [...messages], targetIndex: -1 };
  if (!options.window) return { rows: [...messages], targetIndex: index };
  const from = Math.max(0, index - CONTEXT_BEFORE);
  const to = Math.min(messages.length, index + CONTEXT_AFTER + 1);
  return { rows: messages.slice(from, to), targetIndex: index - from };
}

// ---- 모으기·거르기·세기 ---------------------------------------------------

/**
 * 한 목록으로 모은다. DM 채널에서 온 멘션은 DM 항목이 이미 말하므로 접는다(같은
 * 사건이 두 줄로 보이면 안 읽음 수가 이중으로 센다). 같은 키는 한 번만.
 */
export function composeMailbox(input: {
  dms: readonly (MailboxEntry | null)[];
  mentions: readonly MailboxEntry[];
  threads: readonly (MailboxEntry | null)[];
  tasks: readonly (MailboxEntry | null)[];
  dmChannelIds: ReadonlySet<string>;
}): MailboxEntry[] {
  const seen = new Set<string>();
  const out: MailboxEntry[] = [];
  const push = (entry: MailboxEntry | null) => {
    if (entry === null || seen.has(entry.key)) return;
    seen.add(entry.key);
    out.push(entry);
  };
  input.tasks.forEach(push);
  input.dms.forEach(push);
  input.threads.forEach(push);
  for (const entry of input.mentions) {
    if (input.dmChannelIds.has(entry.channelId.toLowerCase())) continue;
    push(entry);
  }
  return orderMailbox(out);
}

/** 처리할 일이 먼저, 그다음 최신순. 같은 시각이면 키로 고정해 깜빡이지 않게 한다. */
export function orderMailbox(entries: readonly MailboxEntry[]): MailboxEntry[] {
  return [...entries].sort((a, b) => {
    if ((a.kind === "task") !== (b.kind === "task")) {
      return a.kind === "task" ? -1 : 1;
    }
    if (b.atMs !== a.atMs) return b.atMs - a.atMs;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

export function matchesMailboxFilter(
  entry: Pick<MailboxEntry, "kind" | "unread" | "reasons">,
  filter: MailboxFilter
): boolean {
  if (filter === "all") return true;
  if (filter === "unread") return entry.unread;
  // 서버 항목은 사유가 여럿일 수 있다(멘션이면서 인용 답). 서버 필터와 같은 기준이다.
  return (entry.reasons ?? [entry.kind]).includes(filter);
}

/** `taskEntry`가 만드는 줄의 모양(종류·안 읽음·사유 없음)만. 필터가 이 줄을 담는지 묻는 데만 쓴다. */
const TASK_PROBE: Pick<MailboxEntry, "kind" | "unread" | "reasons"> = {
  kind: "task",
  unread: true,
};

/**
 * 이 필터의 목록에 **처리할 일(승인) 줄이 들어올 수 있는가** (#5116).
 *
 * 승인 원장은 인박스 투영과 따로 오고 따로 실패한다. 원장이 늦거나 실패했다는 말(로딩·오류)은 승인이
 * 섞인 탭에만 걸어야 한다: 멘션·답글·DM·스레드 탭의 내용은 원장과 무관한데 그 탭이 원장 때문에 로딩이나
 * 오류를 말하면 거짓이다. 어느 탭에 승인이 드는지를 호출자가 탭 이름으로 다시 적지 않도록, 처리할 일
 * 줄이 이 필터를 통과하는지를 `matchesMailboxFilter` 한 벌에 묻는다(탭이 늘어도 판정이 따라간다).
 * 필터 밖의 값(웹의 「나중에」 탭 같은 것)은 어느 줄도 담지 않으므로 `false`다.
 */
export function mailboxFilterHasTasks(filter: string): boolean {
  return matchesMailboxFilter(TASK_PROBE, filter as MailboxFilter);
}

export function filterMailbox(
  entries: readonly MailboxEntry[],
  filter: MailboxFilter
): MailboxEntry[] {
  return entries.filter((entry) => matchesMailboxFilter(entry, filter));
}

/**
 * 탭 배지: 그 필터 안의 「안 읽음」 수. 전체·종류 탭 모두 같은 규칙이다. 서버 경로에서는
 * 읽어 온 쪽만 센 수라 전체 수로 쓰지 않는다(서버의 `unreadCount`가 전체 수다).
 */
export function mailboxCounts(
  entries: readonly MailboxEntry[]
): Record<MailboxFilter, number> {
  const counts: Record<MailboxFilter, number> = {
    all: 0,
    unread: 0,
    mention: 0,
    reply: 0,
    dm: 0,
    thread: 0,
    task: 0,
  };
  for (const entry of entries) {
    if (!entry.unread) continue;
    counts.all += 1;
    counts.unread += 1;
    for (const kind of new Set(entry.reasons ?? [entry.kind])) {
      counts[kind] += 1;
    }
  }
  return counts;
}

/** 서버가 센 멘션 수로 이 항목들이 전부 담겼는지(캡 때문에 잘렸는지) 말한다. */
export function mentionsTruncated(
  entries: readonly MailboxEntry[],
  serverMentionCount: number
): boolean {
  const have = entries.filter((e) => e.kind === "mention").length;
  return serverMentionCount > have;
}

/** 항목을 읽음으로 보낼 때 커서를 옮길 seq. 앵커가 없으면 옮기지 않는다. */
export function readTargetSeq(entry: MailboxEntry): number | null {
  return entry.seq === undefined ? null : entry.seq;
}

/**
 * 스크린리더가 한 줄로 읽는 문장: (안 읽음일 때만 「안 읽음」) 출처 · 보낸 이 · 시각 · 미리보기 (#5696).
 *
 * `sourceLine`은 화면이 둘째 줄에 그린 바로 그 문장(`mailboxSourceLine`)이다 — 보이는 출처와 읽히는 출처가 하나다.
 * 출처 줄이 종류를 말하지 않으면(채널의 멘션·답글 「#채널」, DM 안의 스레드) 종류 낱말을 앞에 붙인다: 아바타가 있는
 * 줄은 종류 그림도 없어서, 이 낱말이 아니면 낭독에서 종류가 사라진다.
 */
export function entryAriaLabel(
  formatMessage: FormatMessage,
  entry: MailboxEntry,
  sourceLine: string
): string {
  const showKind = !sourceSaysKind(entry.kind, entry.source);
  return formatMessage("inbox.mailbox.ariaLabel", {
    unread: entry.unread ? (entry.unreadCount > 1 ? "many" : "one") : "none",
    count: entry.unreadCount,
    showKind: showKind ? "yes" : "no",
    kind: formatMessage(mailboxFilterLabelKey(entry.kind)),
    source: sourceLine,
    actor: entry.actor,
    time: entry.timeLabel,
    preview: entry.preview,
  });
}
