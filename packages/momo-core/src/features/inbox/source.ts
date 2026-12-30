import type { Channel } from "../../lib/api";
import type { MessageService } from "../../i18n/types";
import type { MailboxKind } from "./mailbox";
import {
  channelLabelParts,
  dmCompany,
  idKey,
  labelName,
  memberFor,
  memberNameParts,
  missingMemberLabelKey,
  type Directory,
} from "../workspace/directory";

// =============================================================================
// 받은함 줄의 출처 한 줄 (#5696, owner 11-13, Buzz 받은함 참고). 웹·데스크탑·폰이 같은 판정을 쓴다.
//
// 줄마다 이름 아래 둘째 줄에 「어디서 온 글인가」가 같은 자리·같은 모양으로 선다:
//
//   스레드 답글·스레드 안의 글   「스레드 · #채널」
//   DM                           「DM · 이름」, 여럿인 DM은 「DM · 이름, 이름 외 N명」, 에이전트가 들었으면 뒤에 「, 코메토 함께」(#8126)
//   에이전트와의 1:1             「DM」. 줄의 이름이 이미 그 에이전트라 이름이 두 번 서지 않는다(#8126). 스레드의 글은 「스레드 · DM」: 대화의 한 줄과 나란히 서도 같은 줄로 보이지 않는다
//   채널의 멘션·답글             「#채널」
//   처리할 일(승인 카드)          「처리할 일 · 승인 요청」(지금의 종류 표시를 그 자리에 둔다)
//
// 이 파일은 두 단계다. `mailboxPlace`·`mailboxSource`는 **판정**(문구 없음)이고, `mailboxSourceLine`이
// 사전 키(`inbox.source.*`)로 문장을 짓는다(`threadSummary`·`threadSummaryCopy`와 같은 나눔).
//
// ## 보이는 범위는 지금 그대로
//
// 장소의 이름은 **내 채널 목록에 있는 채널**(사이드바가 이미 보이는 것)에서만 짓는다. 목록에 없는 채널(볼 수 없게 된
// 채널·떠난 DM)은 서버 항목이 준 `channel.name`만 쓰고, DM은 이름 없이 「DM」이다 — 명부(디렉터리)에서 글쓴이 이름을
// 끌어와 DM 이름을 지어내지 않는다. 서버가 준 값도 이름도 없으면 「채널」이다(id 조각을 이름처럼 내지 않는다).
// =============================================================================

/** 항목이 온 장소. 이름이 없으면(`null`·빈 배열) 「모른다」이고 이름 없이 종류만 말한다. */
export type MailboxPlace =
  | { kind: "channel"; name: string | null }
  | {
      kind: "dm";
      /** 나를 뺀 **사람**의 이름(겹치는 이름은 핸들까지). 사람이 나뿐이면 에이전트들의 이름, 에이전트와의 1:1과 목록에 없는 DM은 빈 배열. */
      names: readonly string[];
      /** 함께 있는 에이전트의 이름. 사람의 이름 뒤에 따로 선다(대화의 이름표와 같은 판정). */
      agents?: readonly string[];
    };

/** 출처 한 줄의 판정. 화면은 `mailboxSourceLine`으로 문장을 받는다. */
export type MailboxSource =
  | { kind: "task" }
  | { kind: "thread"; place: MailboxPlace }
  | { kind: "place"; place: MailboxPlace };

/** 서버 항목이 싣는 채널 사실(`ServerInboxItem.channel`). 구 서버 경로에는 없다. */
export interface MailboxWireChannel {
  name: string | null;
  kind: string;
}

/** 여럿인 DM에서 이름으로 세우는 참가자 수. 나머지는 「외 N명」. */
export const SOURCE_DM_NAMES_MAX = 2;

/**
 * 항목의 장소를 정한다.
 *
 * - `channel`: 내 채널 목록(사이드바와 같은 목록)에서 찾은 채널. 있으면 그것으로 이름을 짓는다 — DM은
 *   `channelLabelParts`(사이드바·대화 머리와 같은 한 함수)로, 여럿인 DM은 참가자 이름을 하나씩.
 * - `wire`: 서버 항목이 준 채널 사실. 목록에 없을 때만 읽고, 이름은 서버가 준 것만 쓴다.
 */
export function mailboxPlace(input: {
  formatMessage: Format;
  channel: Channel | undefined;
  wire?: MailboxWireChannel;
  directory: Directory;
  selfMemberId: string;
}): MailboxPlace {
  const { formatMessage, channel, wire, directory, selfMemberId } = input;
  if (channel === undefined) {
    if (wire?.kind === "dm") return { kind: "dm", names: [] };
    const name = wire?.name?.trim() ?? "";
    return { kind: "channel", name: name === "" ? null : name };
  }
  if (channel.kind !== "dm") {
    const name = channel.name?.trim() ?? "";
    return { kind: "channel", name: name === "" ? null : name };
  }
  const parts = channelLabelParts(formatMessage, channel, directory, selfMemberId);
  const company = dmCompany(channel, directory, selfMemberId);
  if (company === null && parts.isAgent) return { kind: "dm", names: [] };
  // 1:1·나 혼자·명부 대기·나간 멤버는 대화 이름을 정하는 한 함수가 이미 말한다(#3675).
  if (company === null || directory.members.length === 0) return { kind: "dm", names: [labelName(parts)] };
  const missing = formatMessage(missingMemberLabelKey(directory));
  const nameOf = (id: string) => {
    const part = memberNameParts(directory, id, missing);
    return part.handle ? `${part.name} ${part.handle}` : part.name;
  };
  const agents = company.agents.map((agent) => nameOf(agent.id));
  if (company.peopleIds.length === 0) return { kind: "dm", names: agents };
  return {
    kind: "dm",
    names: company.peopleIds.map(nameOf),
    ...(agents.length > 0 ? { agents } : {}),
  };
}

/**
 * 출처 판정. 처리할 일은 종류 표시 그대로, DM은 언제나 「DM · 이름」(DM 안의 스레드도 — 장소가 그 대화다),
 * 채널은 스레드 안의 글이면 「스레드 · #채널」, 아니면 「#채널」. 이름을 말하지 않는 DM(에이전트와의 1:1)의 스레드는 「스레드 · DM」이다.
 */
export function mailboxSource(
  kind: MailboxKind,
  place: MailboxPlace,
  inThread: boolean
): MailboxSource {
  if (kind === "task") return { kind: "task" };
  if ((place.kind === "channel" || place.names.length === 0) && (inThread || kind === "thread")) {
    return { kind: "thread", place };
  }
  return { kind: "place", place };
}

type Format = MessageService["formatMessage"];

function channelText(name: string): string {
  return `#${name}`;
}

function dmLine(place: Extract<MailboxPlace, { kind: "dm" }>, formatMessage: Format): string {
  const line = dmNames(place.names, formatMessage);
  return place.agents === undefined || place.agents.length === 0
    ? line
    : formatMessage("workspace.directory.withAgents", { name: line, agents: place.agents.join(", ") });
}

function dmNames(names: readonly string[], formatMessage: Format): string {
  if (names.length === 0) return formatMessage("inbox.source.dmUnknown");
  if (names.length <= SOURCE_DM_NAMES_MAX) {
    return formatMessage("inbox.source.dm", { name: names.join(", ") });
  }
  return formatMessage("inbox.source.dmGroup", {
    names: names.slice(0, SOURCE_DM_NAMES_MAX).join(", "),
    count: names.length - SOURCE_DM_NAMES_MAX,
  });
}

// =============================================================================
// 출처 줄의 꼬리 「· ○○ 님 요청」 (ADR-0226 D8 · 증보 E6, 시안 2 R6 · RC7, #7210).
//
// 에이전트가 사람의 요청으로 다른 자리에 올린 글(출처 자리표가 달린 글)이면 지금 출처 줄 뒤에 누가 시켰는지만 붙인다.
// 요청한 자리(어느 대화에서 시켰는지)는 적지 않는다 — 꼬리가 읽는 것은 자리표의 **역할**과 풀기 읽기 답의
// **대신한 사람 id** 둘뿐이고, 답의 자리 · 글 · 발췌 칸은 타입에도 없다.
//
// - 이름은 받은함 응답이 아니라 풀기 읽기(글 id) 답의 `onBehalfOfMemberId`를 내 명부로 풀어 짓는다(E6).
//   받은함 항목이나 자리표가 대신한 사람 id를 실어 와도 읽지 않는다.
// - 읽는 사람이 게스트면 꼬리가 없다(D5 — 서버도 게스트에게는 그 id를 싣지 않는다. 화면도 따로 닫는다).
// - 답이 아직 안 왔거나 명부를 아직 못 받았으면 꼬리가 없다. 꼬리는 한 줄 말줄임 줄의 끝에 붙는 글이라
//   늦게 와도 줄 높이 · 자리가 움직이지 않는다.
// =============================================================================

/** 꼬리가 자리표에서 읽는 것: 역할뿐(서버 `MessageRefStub`의 부분 모양). */
export interface InboxRefStubRole {
  readonly role: string;
}

/** 꼬리가 풀기 읽기 답 한 칸에서 읽는 것: 역할과 대신한 사람 id뿐(서버 `ResolvedMessageRef`의 부분 모양). */
export interface InboxRefAnswerFacts {
  readonly role: string;
  readonly onBehalfOfMemberId?: string | null;
}

/** 출처 자리표의 역할(서버 `MessageRefRole::Origin`의 와이어 값). */
export const REF_ROLE_ORIGIN = "origin";

/** 꼬리의 판정. 문장은 `mailboxSourceLine`이 사전 키로 짓는다. */
export type InboxRequester =
  | { kind: "self" }
  | { kind: "named"; name: string }
  | { kind: "gone" };

/**
 * 받은함 줄 꼬리의 판정. 꼬리가 없으면 `null`.
 *
 * `stubs`는 그 글의 자리표(받은함 항목이 싣는 것), `answers`는 그 글 id로 받은 풀기 읽기 답(아직 안 왔으면
 * `undefined`)이다.
 */
export function inboxRequester(input: {
  stubs: readonly InboxRefStubRole[] | undefined;
  answers: readonly InboxRefAnswerFacts[] | undefined;
  viewerIsGuest: boolean;
  selfMemberId: string;
  directory: Directory;
}): InboxRequester | null {
  const { stubs, answers, directory } = input;
  if (input.viewerIsGuest) return null;
  if (!(stubs ?? []).some((stub) => stub.role === REF_ROLE_ORIGIN)) return null;
  const memberId = (answers ?? []).find((answer) => answer.role === REF_ROLE_ORIGIN)
    ?.onBehalfOfMemberId;
  if (typeof memberId !== "string" || memberId.trim() === "") return null;
  if (idKey(memberId) === idKey(input.selfMemberId)) return { kind: "self" };
  // 명부가 아직 비었으면 「나간 멤버」라고 부르지 않고 기다린다(`missingMemberLabelKey`와 같은 규칙).
  if (directory.members.length === 0) return null;
  const member = memberFor(directory, memberId);
  if (!member || member.displayName.trim() === "") return { kind: "gone" };
  const parts = memberNameParts(directory, memberId, member.displayName);
  return { kind: "named", name: parts.handle ? `${parts.name} ${parts.handle}` : parts.name };
}

/**
 * 출처 한 줄의 문장. 비는 경우가 없다(줄 높이가 출처에 따라 달라지지 않게 언제나 글이 선다).
 * `requester`가 있으면 그 뒤에 꼬리를 붙인 한 문장이다(처리할 일 줄에는 붙이지 않는다).
 */
export function mailboxSourceLine(
  source: MailboxSource,
  formatMessage: Format,
  requester?: InboxRequester | null
): string {
  const line = placeLine(source, formatMessage);
  if (requester == null || source.kind === "task") return line;
  switch (requester.kind) {
    case "self":
      return formatMessage("inbox.source.requestedSelf", { source: line });
    case "gone":
      return formatMessage("inbox.source.requestedGone", { source: line });
    case "named":
      return formatMessage("inbox.source.requested", { source: line, name: requester.name });
  }
}

function placeLine(source: MailboxSource, formatMessage: Format): string {
  switch (source.kind) {
    case "task":
      return formatMessage("inbox.source.task");
    case "thread":
      if (source.place.kind === "dm") return formatMessage("inbox.source.thread", { channel: dmLine(source.place, formatMessage) });
      return source.place.name === null
        ? formatMessage("inbox.source.threadUnknown")
        : formatMessage("inbox.source.thread", {
            channel: channelText(source.place.name),
          });
    case "place":
      if (source.place.kind === "dm") return dmLine(source.place, formatMessage);
      return source.place.name === null
        ? formatMessage("inbox.source.channelUnknown")
        : channelText(source.place.name);
  }
}

/** 「○○에게 메시지 보내기」의 ○○. DM이면 사람의 이름만이다: 함께 있는 에이전트에게 쓰는 글이 아니고, 조사도 사람의 이름에 붙는다. */
export function mailboxRecipient(entry: { source: MailboxSource; channelLabel: string }): string {
  const { source } = entry;
  return source.kind === "place" && source.place.kind === "dm" && source.place.names.length > 0
    ? source.place.names.join(", ")
    : entry.channelLabel;
}

/** 출처 줄이 항목의 종류를 이미 말하는가. 낭독 이름이 종류 낱말을 따로 붙일지 정한다. */
export function sourceSaysKind(kind: MailboxKind, source: MailboxSource): boolean {
  if (source.kind === "task") return kind === "task";
  if (source.kind === "thread") return kind === "thread";
  return source.place.kind === "dm" && kind === "dm";
}
