import type { LocaleService } from "../../i18n/context";
import type { Channel, RosterMember } from "../../lib/api";
import { channelLabelParts, dmCompany, dmSeatsAgent, idKey, labelSpoken, type Directory } from "../workspace/directory";
import type { MailboxEntry, MailboxKind } from "./mailbox";
import { mailboxSource, mailboxSourceLine, SOURCE_DM_NAMES_MAX, type InboxRequester } from "./source";

// =============================================================================
// 에이전트가 든 대화는 인박스에 한 줄이다 (#8126). 웹 · 맥과 폰이 이 파일 하나를 읽는다.
//
// 에이전트는 태그 없이도 답하므로 서버의 줄(글마다 하나)을 그대로 세우면 한 화면이 방금 나눈 대화의 답으로 찬다. 그래서 에이전트가 앉은 DM은
// 옛 서버의 DM 줄(`dmEntry`)과 같은 규칙으로 선다: 대화 하나에 한 줄, 마지막 글, 읽음은 그 대화의 읽음 위치.
//
//   접는 것       그 대화에 바로 선 글(답 · 인용 답 · 부름 · 함께 있는 사람의 글)
//   접지 않는 것  스레드 안의 글, 채널의 글, 처리할 일(승인), 사람끼리의 DM(#7512: 글마다 한 줄)
// =============================================================================

type FormatMessage = LocaleService["formatMessage"];

/** 한 줄로 서는 대화들: 활성 에이전트가 앉은 DM. 사람의 수는 묻지 않는다. */
export function agentTalkIds(channels: readonly Channel[], directory: Directory): ReadonlySet<string> {
  return new Set(channels.filter((channel) => dmSeatsAgent(channel, directory)).map((channel) => idKey(channel.id)));
}

/** 접힌 줄이 세는 안 읽은 글: 서버의 줄은 글 하나, 옛 서버의 DM 줄은 이미 센 수. */
const unreadIn = (entry: MailboxEntry): number => (entry.unread ? Math.max(1, entry.unreadCount) : 0);

/**
 * 에이전트가 든 대화를 한 줄씩으로. 줄의 자리는 그 대화의 가장 새 줄이 있던 곳이고, 나머지 줄의 차례는 그대로다. 열쇠는 대화라서 새 답이 와도 같은
 * 줄이고, 고른 줄과 초점이 남는다.
 */
export function foldAgentTalks(
  entries: readonly MailboxEntry[],
  talks: ReadonlySet<string>,
  formatMessage: FormatMessage
): MailboxEntry[] {
  const groups = new Map<string, MailboxEntry[]>();
  const slots = entries.map((entry) => {
    const talk = idKey(entry.channelId);
    if (entry.kind === "task" || entry.kind === "thread" || entry.rootId !== undefined || !talks.has(talk)) return entry;
    const group = groups.get(talk);
    if (group === undefined) groups.set(talk, [entry]);
    else group.push(entry);
    return group === undefined ? talk : null;
  });
  return slots.flatMap((slot) => (slot === null ? [] : [typeof slot === "string" ? talkEntry(groups.get(slot)!, formatMessage) : slot]));
}

function talkEntry(group: readonly MailboxEntry[], formatMessage: FormatMessage): MailboxEntry {
  const latest = group.reduce((a, b) => ((b.seq ?? 0) > (a.seq ?? 0) ? b : a));
  const { quotedPreview: _quoted, quotedDeleted: _gone, ...entry } = latest;
  const unreadCount = group.reduce((sum, each) => sum + unreadIn(each), 0);
  const reasons = new Set<MailboxKind>(["dm", ...group.flatMap((each) => each.reasons ?? [each.kind])]);
  return {
    ...entry,
    key: `dm:${idKey(entry.channelId)}`,
    kind: "dm",
    talk: true,
    reasons: [...reasons],
    typeLabel: formatMessage("inbox.mailboxType.dm", { channel: entry.channelLabel }),
    source: mailboxSource("dm", entry.source.kind === "place" ? entry.source.place : { kind: "dm", names: [] }, false),
    unread: unreadCount > 0,
    unreadCount,
    reason: entry.kind === "dm" ? entry.reason : formatMessage("inbox.reason.dm"),
  };
}

/** 한 화면을 채우는 줄의 수. 이보다 적게 섰으면 다음 쪽을 이어 읽는다. */
const FILL_ROWS = 10;
/** 한 번에 이어 읽는 쪽의 상한. 넘으면 「더 보기」를 기다린다. */
const FILL_PAGES = 5;

/**
 * 접고 나니 선 줄이 모자라 다음 쪽을 이어 읽을 것인가. 서버의 한 쪽(서른 줄)이 통째로 한 대화면 한 줄만 서서, 그 아래의 다른 사람의 글이 가려지고
 * 「더 보기」를 눌러도 아무 일이 없는 것처럼 보인다. `rows`와 `pages`는 처음 열었거나 「더 보기」를 누른 뒤로 늘어난 수다.
 */
export function foldWantsNextPage(grown: { rows: number; pages: number }, folded: boolean): boolean {
  return folded && grown.rows < FILL_ROWS && grown.pages < FILL_PAGES;
}

/** DM 줄이 말하는 것. 가린 글의 줄에는 쓰지 않는다. */
export interface DmRowWords {
  /** 대화의 이름: 1:1은 상대, 사람이 든 대화는 그 사람(여럿이면 둘까지와 나머지의 수), 사람이 나뿐이면 나. */
  title: string;
  /** 이름 뒤에 대표 얼굴과 수로 표시하는 에이전트들. */
  agents: RosterMember[];
  /** 읽히는 이름: 에이전트가 있으면 「윤서, 코메토 함께」. */
  spoken: string;
  /** 마지막 글. 이름의 주인이 하나로 정해지지 않는 대화는 누가 썼는지를 앞에 붙인다. */
  preview: string;
}

export function dmRowWords(input: {
  entry: MailboxEntry;
  channel: Channel | undefined;
  directory: Directory;
  selfMemberId: string;
  formatMessage: FormatMessage;
}): DmRowWords {
  const { entry, channel, directory, selfMemberId, formatMessage } = input;
  const names = entry.source.kind === "place" && entry.source.place.kind === "dm" ? entry.source.place.names : [];
  const company = channel === undefined ? null : dmCompany(channel, directory, selfMemberId);
  const agents = company?.agents ?? [];
  const several = company !== null || names.length > 1;
  const mine = entry.actorMemberId !== undefined && idKey(entry.actorMemberId) === idKey(selfMemberId);
  const text = entry.preview;
  const title = company?.peopleIds.length === 0 ? formatMessage("workspace.directory.self") : names.length > 1 ? dmNamesTitle(names, formatMessage) : agents.length > 0 && names[0] !== undefined ? names[0] : entry.channelLabel;
  return {
    title,
    agents,
    spoken:
      channel !== undefined && agents.length > 0
        ? labelSpoken(formatMessage, channelLabelParts(formatMessage, channel, directory, selfMemberId), directory, title)
        : title,
    // 옛 서버의 줄(`dmEntry`)은 내 글에 이미 「나:」를 붙였다.
    preview: mine
      ? entry.itemId === undefined
        ? text
        : formatMessage("inbox.mailbox.previewMine", { text })
      : several
        ? formatMessage("inbox.row.previewAuthor", { author: entry.actor, text })
        : text,
  };
}

/** 이름 둘까지, 나머지는 「외 N명」. */
export function dmNamesTitle(names: readonly string[], formatMessage: FormatMessage): string {
  if (names.length <= SOURCE_DM_NAMES_MAX) return names.join(", ");
  return formatMessage("inbox.row.dmGroupTitle", {
    names: names.slice(0, SOURCE_DM_NAMES_MAX).join(", "),
    count: names.length - SOURCE_DM_NAMES_MAX,
  });
}

/** DM 줄의 출처. 이름은 제목이 이미 말하므로 「DM」이고, 부탁한 사람이 있으면 뒤에 붙는다. */
export function dmRowSource(formatMessage: FormatMessage, requester?: InboxRequester | null): string {
  return mailboxSourceLine({ kind: "place", place: { kind: "dm", names: [] } }, formatMessage, requester);
}
