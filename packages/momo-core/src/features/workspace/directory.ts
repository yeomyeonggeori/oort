import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import type { Channel, ReadState, RosterMember } from "../../lib/api";

// 문구는 `i18n/catalogs/<언어>/workspace.json`과 `common.json`에 있다.
// `channelLabelParts`·`channelLabel`은 사용자 이름·인원·사전 낱말을 한 줄로 엮으므로 `formatMessage`를 첫 인자로 받는다.
//
// ## 대화의 이름은 사람의 것이다 (#8126, ADR-0217 증보 3 · 증보 5)
//
// 에이전트가 든 대화도 이름 · 얼굴 · 상태 점은 **사람**의 것이다. 대화의 머리 · 정보는 `ChannelLabelParts.agents`를 대표 얼굴과 수로 보이고,
// 목록은 이름만 둔다. 목록에서 같은 사람과의 대화가 둘 이상일 때만 `dmAgentNote`가 에이전트 이름을 옅은 글로 돌려준다. 바뀌는 것은 대화가
// 무엇으로 불리는지뿐이다. 누가 썼는지(말풍선 · 미리보기의 이름), 부르지 않으면 답하지 않는 것, 셋 이상인 대화의 배치는 `dmGroupFacts` 그대로다.
type FormatMessage = LocaleService["formatMessage"];

// =============================================================================
// The workspace directory, as pure functions (goal RN-C1 / ADR-0137 D3).
//
// Extracted from the web client's `useWorkspace.ts`, which kept two unrelated
// things in one file: the react-query reads (which are host wiring — RN gets the
// same queries with `focusManager`←AppState and `onlineManager`←NetInfo) and the
// naming rules below, which are the product's answer to "who is this row about"
// and are identical on every platform.
//
// The rule that must not be lost in a port: this roster really does carry two
// 김인턴 (a human @intern-kim and an agent @kim-intern), so any surface that
// names a member by displayName alone is showing two different people under one
// label. Everything here routes through the ambiguity index for that reason.
// =============================================================================

/** Case-insensitive uuid map: ids cross the wire in mixed case by design. */
export function idKey(id: string): string {
  return id.toLowerCase();
}

/** Fold a display name for comparison: case and edge whitespace carry nothing. */
function nameKey(displayName: string): string {
  return displayName.trim().toLowerCase();
}

export interface Directory {
  members: RosterMember[];
  /** 채널마다 명부 전체를 다시 훑지 않도록 활성 에이전트만 명부 순서로 모은다. */
  agentsByChannel?: ReadonlyMap<string, RosterMember[]>;
  byId: Map<string, RosterMember>;
  /**
   * Display names carried by MORE THAN ONE member of this workspace, folded by
   * nameKey. This roster really has two 김인턴 (a human, @intern-kim, and an
   * agent, @kim-intern), so a surface that names a member by displayName alone
   * is showing two different people under one label.
   */
  ambiguousNames: Set<string>;
}

/** Index a member list for lookup by id, whatever the case the ids arrive in. */
export function makeDirectory(members: RosterMember[]): Directory {
  const agentsByChannel = new Map<string, RosterMember[]>();
  const seen = new Map<string, number>();
  for (const member of members) {
    const key = nameKey(member.displayName);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (member.kind !== "agent" || member.status !== "active") continue;
    for (const channel of member.channelIds ?? []) {
      const id = idKey(channel);
      const seated = agentsByChannel.get(id);
      if (seated) seated.push(member);
      else agentsByChannel.set(id, [member]);
    }
  }
  const ambiguousNames = new Set<string>();
  for (const [key, count] of seen) {
    if (count > 1) ambiguousNames.add(key);
  }
  return {
    members,
    agentsByChannel,
    byId: new Map(members.map((m) => [idKey(m.id), m])),
    ambiguousNames,
  };
}

/** Does this display name identify one member here, or several? */
export function isAmbiguousName(
  directory: Directory,
  member: RosterMember
): boolean {
  return directory.ambiguousNames.has(nameKey(member.displayName));
}

/** Server unread for a channel, or null when the projection has no entry. */
export function unreadFor(
  byChannel: Map<string, ReadState>,
  channelId: string
): ReadState | null {
  return byChannel.get(idKey(channelId)) ?? null;
}

export function memberFor(
  directory: Directory,
  memberId: string | undefined
): RosterMember | null {
  if (!memberId) return null;
  return directory.byId.get(idKey(memberId)) ?? null;
}

/** A member named for a sentence: the name, plus the handle when it is needed. */
export interface MemberNameParts {
  name: string;
  handle?: string;
}

/**
 * Name a member the way `channelLabelParts` names a DM: display name, and
 * "@handle" whenever this workspace carries more than one member under that
 * name. Every surface that puts a member's name in a sentence goes through
 * here, because dropping the disambiguator is the bug the ambiguity index
 * exists to prevent.
 */
export function memberNameParts(
  directory: Directory,
  memberId: string,
  fallback: string
): MemberNameParts {
  const member = memberFor(directory, memberId);
  if (!member || member.displayName.trim() === "") return { name: fallback };
  return isAmbiguousName(directory, member)
    ? { name: member.displayName, handle: `@${member.handle}` }
    : { name: member.displayName };
}

/** 옛 서버에서만 셋 이상을 그룹으로 봐요. */
export function isGroupDm(channel: Pick<Channel, "kind" | "memberIds" | "isGroup">): boolean {
  return channel.kind === "dm" && (channel.isGroup ?? (channel.memberIds?.length ?? 0) > 2);
}

/**
 * The other participant of a 1:1 DM, resolved through the roster. A DM is fixed
 * to a participant pair by its dmKey (openapi `openDm`), so "the other one" is
 * a well-defined member, not a summary of a group.
 */
export function dmPeer(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): RosterMember | null {
  if (channel.kind !== "dm") return null;
  if (isGroupDm(channel) || (channel.memberIds ?? []).length !== 2) return null;
  const other = (channel.memberIds ?? []).find(
    (id) => idKey(id) !== idKey(selfMemberId)
  );
  return memberFor(directory, other);
}

/** 그룹에서 나를 뺀 참여자를 사람과 에이전트로 나눠요. */
export interface DmCompany {
  /** 사람의 id. **명부에 없는 참여자도 여기다**: 모르는 것을 에이전트라 부르지 않는다(`dmGroupFacts`와 같은 규칙). */
  peopleIds: string[];
  /** 명부로 에이전트임을 아는 참여자, 명단의 차례. */
  agents: RosterMember[];
}

/** 그룹에서만 나를 뺀 참여자를 나눠요. */
export function dmCompany(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): DmCompany | null {
  const ids = channel.memberIds ?? [];
  if (!isGroupDm(channel)) return null;
  const company: DmCompany = { peopleIds: [], agents: [] };
  for (const id of ids) {
    if (idKey(id) === idKey(selfMemberId)) continue;
    const member = memberFor(directory, id);
    if (member?.kind === "agent") {
      if (member.status === "active") company.agents.push(member);
    } else company.peopleIds.push(id);
  }
  return company;
}

/** 이름 옆에 사람 수를 따로 쓰는 자리예요. 옛 응답은 원래 모습대로 둬요. */
export function showGroupCount(channel: Pick<Channel, "isGroup" | "name">, count: number): boolean {
  return channel.isGroup === true ? !!channel.name?.trim() || count === 2 : count > 1;
}

/** 목록과 대화 위쪽, 정보 판에서 같은 두 사람을 골라요. 상대가 한 명이면 내 얼굴을 보태요. */
export function groupDmFaces(channel: Channel, directory: Directory, selfId: string): RosterMember[] {
  const company = dmCompany(channel, directory, selfId);
  if (!company) return [];
  return [...company.peopleIds, selfId]
    .map(id => memberFor(directory, id))
    .filter((member): member is RosterMember => member?.kind === "human")
    .slice(0, 2);
}

/** 나와 사람 하나가 에이전트들과 함께 쓰는 대화. */
export interface DmPersonWithAgents {
  person: RosterMember;
  /** 하나 이상, 명단의 차례. */
  agents: RosterMember[];
}

/**
 * 나 말고 **사람이 정확히 하나이고 에이전트가 하나 이상**인 대화인가. 이름 · 얼굴 · 상태 점이 이 사람의 것이다.
 *
 * `dmPeer`와 다른 물음이다. 그쪽은 「진짜 둘뿐」이고 프로필 · 자동 답장 · 기억의 자격이 그 말에 기댄다. 여기는 셋 이상인 대화이고 답은 「이 대화를 누구의
 * 이름으로 부르나」에만 쓴다. 사람을 명부에서 못 찾으면 `null`이다: 모르는 사람의 이름을 짓지 않는다.
 */
export function dmPersonWithAgents(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): DmPersonWithAgents | null {
  const company = dmCompany(channel, directory, selfMemberId);
  if (channel.isGroup === true || company === null || company.agents.length === 0 || company.peopleIds.length !== 1) return null;
  const person = memberFor(directory, company.peopleIds[0]);
  return person === null ? null : { person, agents: company.agents };
}

/**
 * 이 대화를 **부르는 이름의 주인**: 1:1의 상대, 또는 에이전트들과 함께 쓰는 그 사람. 이름 · 얼굴 · 점과 「○○ 님과의 대화」 같은 문장에만 쓴다. 무엇을 할 수 있는지는
 * `dmPeer`가 말한다.
 */
export function dmCounterpart(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): RosterMember | null {
  return (
    dmPeer(channel, directory, selfMemberId) ??
    dmPersonWithAgents(channel, directory, selfMemberId)?.person ??
    null
  );
}

/**
 * 대화가 **입는 얼굴의 주인**. 부르는 이름의 주인이고, 나 혼자인 대화(「이름 (나)」)는 나다. 사람이 여럿인 그룹 · 나간 멤버 · 명부를 기다리는 동안은 `null`이다.
 *
 * `dmPeer`로 얼굴을 고르면 나 혼자인 대화와 에이전트가 든 대화에서 늘 빈다 — 상대를 하나로 못 박을 수 없는 것이지 얼굴이 없는 것이 아니다(#8126).
 */
export function dmFace(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): RosterMember | null {
  return channelLabelKind(channel, directory, selfMemberId) === "self"
    ? memberFor(directory, selfMemberId)
    : dmCounterpart(channel, directory, selfMemberId);
}

/** 대화 소개와 이름에 쓸 사람 수를 구해요. 그룹인지는 서버의 표시를 먼저 봐요. */
export interface DmGroupFacts {
  /** 활성 참여자 전체(나 포함, 에이전트 포함). 채널 DTO의 `memberIds`는 활성 전체다. */
  count: number;
  /** 그중 명부로 에이전트임을 아는 수. 명부에 없는 멤버는 세지 않는다: 모르는 것을 에이전트라 부르지 않는다. */
  agentCount: number;
}

/** 그룹이 아니면 null을 돌려줘요. */
export function dmGroupFacts(
  channel: Channel,
  directory: Directory
): DmGroupFacts | null {
  if (channel.kind !== "dm") return null;
  const ids = channel.memberIds ?? [];
  if (!isGroupDm(channel)) return null;
  return {
    count: ids.length,
    agentCount: ids.filter((id) => memberFor(directory, id)?.kind === "agent")
      .length,
  };
}

/** 화면이 「N명」이라고 말할 수. 에이전트는 명으로 세지 않는다. 사람이 나뿐이면 1이고 이름도 「나」다(ADR-0221 D3). */
export function dmPeopleCount(facts: DmGroupFacts): number {
  return facts.count - facts.agentCount;
}

/**
 * The agent this channel answers **without an @mention**, or null.
 *
 * The server rule (goal B13 / QA H7, `momo_agent::dm::resolve_dm_addressing`) is
 * "a DM, a human author, exactly one agent counterpart", and this predicate is
 * written clause for clause against it so the composer never promises something
 * the send path will not do.
 *
 * Like [`dmPeer`], this requires an actual pair. The sender must be a human
 * participant and the counterpart an active agent; a consented group keeps
 * explicit mentions even when it contains only one agent.
 *
 * The server stays the authority. This is what the client can see of the same
 * decision, which is why the result is a hint and never a control.
 */
export function dmAutoReplyAgent(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): RosterMember | null {
  if (channel.kind !== "dm") return null;
  const memberIds = channel.memberIds ?? [];
  if (
    memberIds.length !== 2 ||
    !memberIds.some((id) => idKey(id) === idKey(selfMemberId))
  )
    return null;
  if (memberFor(directory, selfMemberId)?.kind !== "human") return null;
  const peer = dmPeer(channel, directory, selfMemberId);
  if (!peer || peer.kind !== "agent" || peer.status !== "active") return null;
  return peer;
}

/**
 * DM에 앉은 활성 사람과 에이전트의 수. 서버가 답 자리를 정할 때 세는 것과 같다(`momo_db::small_dm`): 채널의 `memberIds`는 앉은 자리 모두라 쓰지 않는
 * 계정도 들어 있고, 명부에는 활성 멤버만 있다. 그래서 여기서는 명부에 없는 참여자를 세지 않는다 — 이름을 지을 때(`dmCompany`)와 다르다. DM이 아니면 `null`이다.
 */
function dmSeats(channel: Channel | null | undefined, directory: Directory): { people: number; agents: number } | null {
  if (channel?.kind !== "dm") return null;
  const seated = (channel.memberIds ?? []).flatMap((id) => memberFor(directory, id) ?? []).filter((member) => member.status === "active");
  const agents = seated.filter((member) => member.kind === "agent").length;
  return { people: seated.length - agents, agents };
}

/** 에이전트가 앉아 있는 DM인가. 사람의 수는 묻지 않는다. */
export function dmSeatsAgent(channel: Channel | null | undefined, directory: Directory): boolean {
  return (dmSeats(channel, directory)?.agents ?? 0) > 0;
}

/**
 * 에이전트의 답이 스레드가 아니라 **대화에 바로 서는** 곳인가 (#8097, ADR-0148 증보 2026-12-28): DM이고, 활성 사람이 둘 이하이고, 활성 에이전트가 앉아 있다.
 * 에이전트와의 1:1도 여기다. 부른 글 아래에 한 장을 세우지 않는 것, 하는 일과 승인과 실패가 서는 자리가 모두 이 답 하나를 읽는다. 웹과 폰이 함께 쓴다.
 *
 * 모든 글에 답하는가(`dmAutoReplyAgent`)와는 다른 물음이다. 그리고 이것은 **표시의 자리**일 뿐, 온 답이 어디 있는지는 그 글의 `rootId`가 말한다: 스레드에 선
 * 답(옛 서버, 스레드 안에서 부른 일)은 이 값과 상관없이 부른 글 아래의 스레드 줄이 이어 준다.
 */
export function dmAnswersInTalk(channel: Channel | null | undefined, directory: Directory): boolean {
  const seats = dmSeats(channel, directory);
  return seats !== null && seats.agents > 0 && seats.people <= 2;
}

/** 어떤 이름이 어떻게 정해졌나. 아바타·점·조사처럼 이름 말고 형태를 가르는 곳이 읽는다. */
export type ChannelLabelKind =
  | "channel"
  | "peer"
  | "group"
  | "self"
  | "pending"
  | "gone";

export interface ChannelLabelParts {
  /** The name to render. */
  text: string;
  /**
   * "@handle", present only when `text` alone does not identify the member.
   * The directory row shows the handle on every row because it is a roster;
   * a destination list shows it only where two rows would otherwise be twins.
   */
  handle: string | null;
  /** The DM peer is an agent, so the name carries the --agent token (§9). */
  isAgent: boolean;
  /** 이름이 어디서 왔나: 채널 이름 / 상대 / 나 혼자 / 명부 대기 / 명부에 없음. */
  kind: ChannelLabelKind;
  /**
   * 이름이 여럿인 DM만: `text`를 이루는 두 조각. 이름과 수를 따로 세우는 자리(웹 대화 머리, #8126)가 읽는다. 사람만 센다.
   */
  group?: { names: string; count: number };
  /** 사람 하나와 에이전트들의 대화만(`dmPersonWithAgents`): 이 이름의 주인. */
  person?: RosterMember;
  /**
   * 대화 머리 · 정보의 대표 얼굴과 수로 표시할 에이전트들(채널 또는 셋 이상인 DM, 명단 순서). `text`에는 들어 있지 않다:
   * 목록은 `dmAgentNote`(같은 사람의 대화가 둘 이상일 때)와 `labelSpoken`(낭독)으로 가른다.
   */
  agents?: RosterMember[];
}

/** 명부에 없는 멤버(은퇴·정지·나감)의 이름 키. DM 상대뿐 아니라 그 멤버가 쓴 글의 글쓴이에도 같은 이름을 쓴다. 사람 이름도 id도 지어내지 않는다. */
export const GONE_MEMBER_LABEL_KEY =
  "workspace.directory.goneMember" satisfies PlainMessageKey;
/**
 * 명부에 없는 상대가 **에이전트**였을 때의 이름 키(ADR-0177 증보 D11). 사람은 「나간 멤버」, 에이전트는 「꺼진 에이전트」다.
 * 어느 쪽인지는 호출부가 **알 때만** 넘긴다(`ChannelLabelOptions.goneKind`): 명부에서 빠진 멤버의 종류는 채널 DTO 에도
 * 없다. 모르면 사람 쪽 이름을 쓴다 - 에이전트를 사람이라 부르는 쪽이 사람을 에이전트라 부르는 쪽보다 덜 틀리다.
 */
export const GONE_AGENT_LABEL_KEY =
  "workspace.directory.goneAgent" satisfies PlainMessageKey;

/** 명부에 없는 멤버의 이름 키를 종류로 가른다(D11). `undefined` 는 모른다. */
export function goneMemberLabelKeyFor(
  kind: "human" | "agent" | undefined
): PlainMessageKey {
  return kind === "agent" ? GONE_AGENT_LABEL_KEY : GONE_MEMBER_LABEL_KEY;
}

/** 명부를 아직 받는 중일 때의 이름 키. */
export const PENDING_MEMBER_LABEL_KEY =
  "common.state.loading" satisfies PlainMessageKey;

/**
 * 명부에서 못 찾은 멤버(글쓴이·인용 원문 작성자 등)의 이름 키. 명부를 아직 못 받았으면(나 자신조차
 * 없는 빈 명부) 「불러오는 중」, 받은 뒤에도 없으면 「나간 멤버」다. 멀쩡한 멤버를 명부 도착
 * 전에 「나간 멤버」라고 부르지 않고, id 조각도 이름으로 내지 않는다.
 */
export function missingMemberLabelKey(directory: Directory): PlainMessageKey {
  return directory.members.length > 0
    ? GONE_MEMBER_LABEL_KEY
    : PENDING_MEMBER_LABEL_KEY;
}

/** `channelLabelParts(...).kind`와 같은 종류 판정만 필요할 때 쓴다(문구를 짓지 않는다). */
export function channelLabelKind(
  channel: Channel,
  directory: Directory,
  selfMemberId: string,
  options: Pick<ChannelLabelOptions, "rosterReady"> = {}
): ChannelLabelKind {
  if (channel.kind !== "dm") return "channel";
  if (isGroupDm(channel)) return "group";
  if (dmPeer(channel, directory, selfMemberId)) return "peer";
  const others = (channel.memberIds ?? []).filter(
    (id) => idKey(id) !== idKey(selfMemberId)
  );
  if (others.length === 0) return "self";
  const ready = options.rosterReady ?? directory.members.length > 0;
  return ready ? "gone" : "pending";
}

export interface ChannelLabelOptions {
  /**
   * 명부를 다 받았나. 생략하면 명부에 멤버가 한 명이라도 있으면 받은 것으로 본다(나 자신은
   * 언제나 명부에 있으므로 빈 명부는 아직 못 받았다는 뜻이다).
   */
  rosterReady?: boolean;
  /** 명부에서 나를 못 찾을 때 「이름 (나)」에 쓸 내 이름(세션이 안다). */
  selfName?: string;
  /** 명부에 없는 상대의 종류를 **알 때만**(D11). 모르면 생략하고, 「나간 멤버」가 된다. */
  goneKind?: "human" | "agent";
}

/**
 * Channel label, structured. DM channels carry no name, so the label is the
 * other participant resolved through the directory. **모든 표면이 이 한 함수로 DM 이름을
 * 정한다**(#3675): 상대 이름 / 「이름 (나)」(나 혼자뿐인 DM) / 「불러오는 중」(명부 대기) /
 * 「나간 멤버」(명부에 없음 - 은퇴·정지 포함). 섹션 제목과 같은 낱말 「다이렉트 메시지」는
 * 대화 이름이 아니므로 어느 경로에서도 나오지 않는다.
 *
 * 셋 이상이면 **사람의 이름**이다(#8126): 사람이 하나면 그 사람, 여럿이면 「이름, 이름 · N명」. 에이전트는 `agents`로 따로 나온다. 사람이 나뿐이면
 * 「나」다. 명부를 못 받은 동안에는 누가 사람인지 몰라서 이름도 수도 말하지 않는다.
 */
export function channelLabelParts(
  formatMessage: FormatMessage,
  channel: Channel,
  directory: Directory,
  selfMemberId: string,
  options: ChannelLabelOptions = {}
): ChannelLabelParts {
  if (channel.kind !== "dm") {
    const agents = directory.agentsByChannel?.get(idKey(channel.id)) ?? [];
    return {
      ...(agents.length ? { agents } : {}),
      text: channel.name ?? formatMessage("workspace.directory.unnamedChannel"),
      handle: null,
      isAgent: false,
      kind: "channel",
    };
  }
  const company = dmCompany(channel, directory, selfMemberId);
  if (company !== null) {
    const base = { handle: null, isAgent: false, kind: "group" as const };
    if (!(options.rosterReady ?? directory.members.length > 0))
      return { ...base, text: channel.name?.trim() || formatMessage(PENDING_MEMBER_LABEL_KEY) };
    const { peopleIds, agents } = company;
    const missing = formatMessage(GONE_MEMBER_LABEL_KEY);
    const seated = agents.length > 0 ? { agents } : {};
    if (channel.isGroup === true) {
      const first = memberNames(directory, peopleIds.slice(0, 3), missing);
      const names = channel.name?.trim() || (peopleIds.length > 3
        ? formatMessage("memberList.groupDm.others", { names: first, count: peopleIds.length - 3 })
        : first || formatMessage("workspace.directory.self"));
      const count = peopleIds.length + 1;
      const group = { names, count };
      const text = showGroupCount(channel, count) ? formatMessage("workspace.directory.groupDm", group) : names;
      return { ...base, text, group, ...seated };
    }
    if (peopleIds.length === 0) {
      const text = formatMessage("workspace.directory.self");
      return { ...base, text, group: { names: text, count: 1 }, ...seated };
    }
    if (peopleIds.length === 1) {
      const person = memberFor(directory, peopleIds[0]);
      const part = memberNameParts(directory, peopleIds[0]!, missing);
      return { ...base, text: part.name, handle: part.handle ?? null, ...(person ? { person } : {}), ...seated };
    }
    const group = {
      names: memberNames(directory, peopleIds, missing),
      count: peopleIds.length + 1,
    };
    return { ...base, text: formatMessage("workspace.directory.groupDm", group), group, ...seated };
  }
  const member = dmPeer(channel, directory, selfMemberId);
  if (member) {
    return {
      text: member.displayName,
      handle: isAmbiguousName(directory, member) ? `@${member.handle}` : null,
      isAgent: member.kind === "agent",
      kind: "peer",
    };
  }
  const others = (channel.memberIds ?? []).filter(
    (id) => idKey(id) !== idKey(selfMemberId)
  );
  if (others.length === 0) {
    const selfName =
      memberFor(directory, selfMemberId)?.displayName ?? options.selfName;
    return {
      text: selfName
        ? formatMessage("workspace.directory.selfNamed", { name: selfName })
        : formatMessage("workspace.directory.self"),
      handle: null,
      isAgent: false,
      kind: "self",
    };
  }
  const ready = options.rosterReady ?? directory.members.length > 0;
  return {
    text: formatMessage(
      ready ? goneMemberLabelKeyFor(options.goneKind) : PENDING_MEMBER_LABEL_KEY
    ),
    handle: null,
    isAgent: options.goneKind === "agent" && ready,
    kind: ready ? "gone" : "pending",
  };
}

/** 이름 여럿을 한 줄로. 같은 이름이 둘이면 핸들까지 적는다. */
function memberNames(directory: Directory, ids: readonly string[], fallback: string): string {
  return ids
    .map((id) => memberNameParts(directory, id, fallback))
    .map((part) => (part.handle ? `${part.name} ${part.handle}` : part.name))
    .join(", ");
}

/**
 * 조사를 정하는 사실: 이름이 사람(상대·나·나뿐인 대화·나간 멤버)이면 「에게」, 방이거나 명부를 받는 중이면
 * 「에」다. 컴포저 문구가 이 한 판정을 따른다(#1384, #3675). 에이전트가 든 대화도 이름이 사람 하나면 사람이다(#8126).
 */
export function labelRecipientKind(
  parts: Pick<ChannelLabelParts, "kind" | "group" | "agents">
): "person" | "place" {
  return parts.kind === "peer" ||
    parts.kind === "gone" ||
    parts.kind === "self" ||
    parts.group?.count === 1 ||
    (parts.kind === "group" && parts.agents !== undefined && parts.group === undefined)
    ? "person"
    : "place";
}

/** 이름과 핸들만. 조사가 붙는 문장 · 입력칸처럼 에이전트를 함께 말하면 안 되는 자리가 쓴다. */
export function labelName(parts: Pick<ChannelLabelParts, "text" | "handle">): string {
  return parts.handle ? `${parts.text} ${parts.handle}` : parts.text;
}

/**
 * 얼굴과 수를 그릴 수 없는 자리와 낭독의 이름: 「윤서, 코메토 함께」. 에이전트가 없으면 이름 그대로다. 이름에 조사가 붙은 문장이면 그 문장을 `name`으로 넘긴다
 * (「윤서 님과의 대화, 코메토 함께」): 조사가 에이전트 뒤에 붙지 않게.
 */
export function labelSpoken(
  formatMessage: FormatMessage,
  parts: ChannelLabelParts,
  directory: Directory,
  name = labelName(parts)
): string {
  if (parts.agents === undefined || parts.kind === "channel") return name;
  return formatMessage("workspace.directory.withAgents", {
    name,
    agents: memberNames(directory, parts.agents.map((agent) => agent.id), ""),
  });
}

/**
 * DM이 누구의 이름으로 불리는가를 나타내는 사람의 키. 에이전트를 뺀 사람 집합이다.
 * 나 혼자뿐인 DM(「이름 (나)」), 에이전트와의 1:1(에이전트 이름), 채널은 비교 대상이 아니라 `null`이다.
 */
function dmPeopleKey(
  channel: Channel,
  directory: Directory,
  selfMemberId: string
): string | null {
  if (channel.kind !== "dm") return null;
  const ids = channel.memberIds ?? [];
  if (ids.length < 2) return null;
  const others = ids.filter((id) => idKey(id) !== idKey(selfMemberId));
  if (others.length === 0) return null;
  if (ids.length === 2 && dmPeer(channel, directory, selfMemberId)?.kind === "agent") return null;
  const people = new Set<string>();
  for (const id of others) {
    if (memberFor(directory, id)?.kind === "agent") continue;
    people.add(idKey(id));
  }
  return [...people].sort().join(",");
}

/**
 * 목록에서 같은 사람과의 대화가 둘 이상일 때만 에이전트 이름을 옅은 글로 돌려준다(#8126, ADR-0217 증보 5).
 *
 * 목록에는 대표 얼굴과 수를 그리지 않으므로, 같은 사람과의 대화가 여럿이면 에이전트가 든 줄이 1:1과 똑같아 보인다.
 * 그때만 첫 에이전트 이름(둘 이상이면 「이름 외 N」)을 붙이고, 같은 사람의 대화가 하나뿐이면 `null`이다.
 */
export function dmAgentNote(
  formatMessage: FormatMessage,
  channel: Channel,
  channels: readonly Channel[],
  directory: Directory,
  selfMemberId: string
): string | null {
  const company = dmCompany(channel, directory, selfMemberId);
  if (channel.isGroup === true || company === null || company.agents.length === 0) return null;
  const key = dmPeopleKey(channel, directory, selfMemberId);
  if (key === null) return null;
  const hasTwin = channels.some(
    (other) =>
      idKey(other.id) !== idKey(channel.id) &&
      dmPeopleKey(other, directory, selfMemberId) === key
  );
  if (!hasTwin) return null;
  const first = company.agents[0]!.displayName;
  if (company.agents.length === 1) return first;
  return formatMessage("workItems.field.participantsMore", {
    name: first,
    count: company.agents.length - 1,
  });
}

/**
 * The same label as one string, for the places that can only take one (aria
 * labels, the composer placeholder, cmdk search values, the inbox meta cell).
 * It carries the handle too: a label that drops the disambiguator is the bug
 * this function exists to avoid. The agents ride along for the same reason
 * (#8126): two rooms with the same person differ only by them.
 */
export function channelLabel(
  formatMessage: FormatMessage,
  channel: Channel,
  directory: Directory,
  selfMemberId: string,
  options: ChannelLabelOptions = {}
): string {
  const parts = channelLabelParts(
    formatMessage,
    channel,
    directory,
    selfMemberId,
    options
  );
  return labelSpoken(formatMessage, parts, directory);
}
