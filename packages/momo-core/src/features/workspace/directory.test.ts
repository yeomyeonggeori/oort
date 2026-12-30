import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import type { Channel, RosterMember } from "../../lib/api";
import {
  channelLabel,
  channelLabelKind,
  channelLabelParts,
  dmAgentNote,
  dmAnswersInTalk,
  dmAutoReplyAgent,
  dmFace,
  dmGroupFacts,
  dmPeer,
  dmPeopleCount,
  dmPersonWithAgents,
  dmSeatsAgent,
  GONE_AGENT_LABEL_KEY,
  GONE_MEMBER_LABEL_KEY,
  goneMemberLabelKeyFor,
  labelName,
  labelRecipientKind,
  labelSpoken,
  makeDirectory,
  missingMemberLabelKey,
  PENDING_MEMBER_LABEL_KEY,
} from "./directory";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US" });

// #3675 / #3676: 한 DM은 어느 표면에서도 같은 이름이어야 하고, 그 이름이 섹션 제목 「다이렉트 메시지」일
// 수는 없다. 이 시험은 명부에서 빠진 상대(은퇴·정지된 에이전트)와의 DM을 픽스처로 쓴다.
const ME = "00000000-0000-7000-8000-00000000000A";
const PEER = "00000000-0000-7000-8000-00000000000B";
const GONE = "00000000-0000-7000-8000-00000000000C";

function member(patch: Partial<RosterMember>): RosterMember {
  return {
    id: PEER,
    workspaceId: "w",
    kind: "human",
    status: "active",
    displayName: "상대",
    handle: "peer",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...patch,
  };
}
function dm(memberIds: string[]): Channel {
  return { id: "c", workspaceId: "w", kind: "dm", muted: false, memberIds } as Channel;
}

const self = member({ id: ME, displayName: "구민수", handle: "gu" });

describe("channelLabelParts · DM 이름 해석", () => {
  it("상대가 명부에 있으면 그 이름이다. 에이전트면 isAgent", () => {
    const dir = makeDirectory([self, member({ kind: "agent", displayName: "김인턴" })]);
    expect(channelLabelParts(ko, dm([ME, PEER]), dir, ME)).toMatchObject({
      text: "김인턴",
      isAgent: true,
    });
  });

  it("상대가 명부에서 빠졌으면(은퇴·정지) 「나간 멤버」다", () => {
    const dir = makeDirectory([self]);
    const parts = channelLabelParts(ko, dm([ME, GONE]), dir, ME);
    expect(parts.text).toBe("나간 멤버");
    expect(parts.handle).toBeNull();
    expect(channelLabelParts(en, dm([ME, GONE]), dir, ME).text).toBe("Former member");
  });

  it("명부에 없는 상대가 에이전트라고 **알 때만** 「꺼진 에이전트」다 - 모르면 「나간 멤버」 (ADR-0177 D11)", () => {
    const dir = makeDirectory([self]);
    expect(channelLabelParts(ko, dm([ME, GONE]), dir, ME, { goneKind: "agent" })).toMatchObject({
      text: "꺼진 에이전트",
      kind: "gone",
      isAgent: true,
    });
    expect(channelLabelParts(en, dm([ME, GONE]), dir, ME, { goneKind: "agent" }).text).toBe(
      "Inactive agent"
    );
    expect(channelLabelParts(ko, dm([ME, GONE]), dir, ME, { goneKind: "human" }).text).toBe("나간 멤버");
    expect(channelLabelParts(ko, dm([ME, GONE]), dir, ME).text).toBe("나간 멤버");
    expect(goneMemberLabelKeyFor("agent")).toBe(GONE_AGENT_LABEL_KEY);
    expect(goneMemberLabelKeyFor("human")).toBe(GONE_MEMBER_LABEL_KEY);
    expect(goneMemberLabelKeyFor(undefined)).toBe(GONE_MEMBER_LABEL_KEY);
    // 명부를 못 받았으면 종류와 무관하게 「불러오는 중」이다.
    expect(
      channelLabelParts(ko, dm([ME, GONE]), makeDirectory([]), ME, { goneKind: "agent" })
    ).toMatchObject({ text: "불러오는 중", kind: "pending", isAgent: false });
  });

  it("명부를 아직 못 받았으면 「불러오는 중」이고, 받은 뒤에는 「나간 멤버」다", () => {
    expect(channelLabelParts(ko, dm([ME, GONE]), makeDirectory([]), ME).text).toBe("불러오는 중");
    expect(channelLabelParts(en, dm([ME, GONE]), makeDirectory([]), ME).text).toBe("Loading");
    expect(
      channelLabelParts(ko, dm([ME, GONE]), makeDirectory([self]), ME, { rosterReady: false }).text
    ).toBe("불러오는 중");
    expect(
      channelLabelParts(ko, dm([ME, GONE]), makeDirectory([]), ME, { rosterReady: true }).text
    ).toBe("나간 멤버");
  });

  it("나 혼자뿐인 DM은 「이름 (나)」이고 이름이 없으면 「나」다", () => {
    const dir = makeDirectory([self]);
    expect(channelLabelParts(ko, dm([ME]), dir, ME).text).toBe("구민수 (나)");
    expect(channelLabelParts(en, dm([ME]), dir, ME).text).toBe("구민수 (you)");
    expect(channelLabelParts(ko, dm([ME]), makeDirectory([]), ME, { selfName: "구민수" }).text).toBe(
      "구민수 (나)"
    );
    expect(channelLabelParts(ko, dm([ME]), makeDirectory([]), ME).text).toBe("나");
    expect(channelLabelParts(en, dm([ME]), makeDirectory([]), ME).text).toBe("You");
  });

  it("얼굴은 상대의 것이고, 나 혼자뿐인 DM은 내 것이다 — 그룹 · 나간 멤버 · 명부 대기는 비운다 (#8126)", () => {
    const peer = member({});
    const dir = makeDirectory([self, peer]);
    expect(dmFace(dm([ME, PEER]), dir, ME)).toBe(peer);
    expect(dmFace(dm([ME]), dir, ME)).toBe(self);
    expect(dmFace(dm([ME, GONE]), dir, ME)).toBeNull();
    expect(dmFace(dm([ME, PEER, GONE]), dir, ME)).toBeNull();
    expect(dmFace(dm([ME]), makeDirectory([]), ME)).toBeNull();
    expect(dmFace({ ...dm([ME]), kind: "public" } as Channel, dir, ME)).toBeNull();
  });

  it("이름 없는 일반 채널은 「이름 없는 채널」이다", () => {
    const unnamed = { id: "c", workspaceId: "w", kind: "public", muted: false } as Channel;
    expect(channelLabelParts(ko, unnamed, makeDirectory([self]), ME).text).toBe("이름 없는 채널");
    expect(channelLabelParts(en, unnamed, makeDirectory([self]), ME).text).toBe("Unnamed channel");
  });

  it("어떤 경우에도 섹션 제목 「다이렉트 메시지」를 대화 이름으로 쓰지 않는다", () => {
    const dirs = [makeDirectory([]), makeDirectory([self])];
    for (const dir of dirs) {
      for (const ids of [[ME, GONE], [ME], []]) {
        for (const ready of [undefined, true, false]) {
          const opts = ready === undefined ? undefined : { rosterReady: ready };
          const parts = channelLabelParts(ko, dm(ids), dir, ME, opts);
          expect(parts.text).not.toBe("다이렉트 메시지");
          expect(parts.kind).toBe(channelLabelKind(dm(ids), dir, ME, opts));
          expect(channelLabel(ko, dm(ids), dir, ME, opts)).not.toContain("다이렉트 메시지");
        }
      }
    }
  });
});

// #8126 (ADR-0217 증보 3). 에이전트가 든 대화는 사람의 이름과 얼굴이고, 에이전트는 대표 얼굴과 수로 따로 나온다. 처음부터 둘 이상을 잰다.
describe("에이전트가 든 대화의 이름", () => {
  const id = (n: number) => `00000000-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`;
  const [YUN, MUN, COM, DOT, MUS, HER] = [1, 2, 11, 12, 13, 14].map(id) as [string, string, string, string, string, string];
  const yun = member({ id: YUN, displayName: "윤서", handle: "yunseo" });
  const mun = member({ id: MUN, displayName: "문태경", handle: "taekyung" });
  const agent = (memberId: string, displayName: string, handle: string) => member({ id: memberId, kind: "agent", displayName, handle });
  const com = agent(COM, "코메토", "cometto");
  const dot = agent(DOT, "닷츠", "dots");
  const dir = makeDirectory([self, yun, mun, com, dot, agent(MUS, "뮤즈", "muse"), agent(HER, "헤르메스", "hermes")]);
  const label = (ids: string[]) => channelLabelParts(ko, dm(ids), dir, ME);

  it("사람이 하나면 그 사람의 이름 · 얼굴이고, 에이전트가 하나든 넷이든 이름과 수에 섞이지 않는다", () => {
    // 명단의 차례가 어떻든 같다: 서버는 id의 차례로 준다.
    for (const agents of [[COM], [COM, DOT], [COM, DOT, MUS, HER]]) {
      const ids = [...agents, ME, YUN];
      const parts = label(ids);
      expect(parts).toMatchObject({ text: "윤서", handle: null, kind: "group", isAgent: false, person: yun });
      expect(parts.group).toBeUndefined();
      expect(parts.agents?.map((one) => one.id)).toEqual(agents);
      expect(parts.text).not.toMatch(/명|코메토|닷츠/);
      expect(dmFace(dm(ids), dir, ME)).toBe(yun);
      expect(labelRecipientKind(parts)).toBe("person");
    }
    // 대표 얼굴과 수를 못 그리는 자리는 함께 말한다. 같은 사람과의 대화 둘이 이 말로만 갈린다.
    expect(channelLabel(ko, dm([ME, YUN, COM]), dir, ME)).toBe("윤서, 코메토 함께");
    expect(channelLabel(ko, dm([ME, YUN, COM, DOT]), dir, ME)).toBe("윤서, 코메토, 닷츠 함께");
    expect(channelLabel(en, dm([ME, YUN, COM]), dir, ME)).toBe("윤서, with 코메토");
    expect(channelLabel(ko, dm([ME, YUN]), dir, ME)).toBe("윤서");
    expect(labelName(label([ME, YUN, COM]))).toBe("윤서");
  });

  it("사람이 여럿이면 사람의 이름과 수이고 에이전트는 따로다", () => {
    const parts = label([ME, COM, YUN, MUN]);
    expect(parts).toMatchObject({ text: "윤서, 문태경 · 3명", kind: "group", group: { names: "윤서, 문태경", count: 3 }, agents: [com] });
    expect(parts.person).toBeUndefined();
    expect(dmFace(dm([ME, COM, YUN, MUN]), dir, ME)).toBeNull();
    expect(labelRecipientKind(parts)).toBe("place");
    expect(labelSpoken(ko, parts, dir)).toBe("윤서, 문태경 · 3명, 코메토 함께");
    // 에이전트가 없는 그룹은 그대로다.
    expect(label([ME, YUN, MUN])).toEqual({ text: "윤서, 문태경 · 3명", handle: null, isAgent: false, kind: "group", group: { names: "윤서, 문태경", count: 3 } });
  });

  it("나와 에이전트들만 있으면 이름은 나이고 명단은 따로다", () => {
    const parts = label([ME, COM, DOT]);
    expect(parts).toMatchObject({ text: "나", agents: [com, dot] });
    expect(channelLabel(ko, dm([ME, COM, DOT]), dir, ME)).toBe("나, 코메토, 닷츠 함께");
    // 「나에 메시지 보내기」가 되지 않는다.
    expect(labelRecipientKind(parts)).toBe("person");
    // 소개 문구가 세는 수도 이름과 같다: 에이전트는 사람으로 세지 않는다.
    expect(parts.group?.count).toBe(1);
    expect(dmPeopleCount(dmGroupFacts(dm([ME, COM, DOT]), dir)!)).toBe(1);
  });

  it("채널은 추가 권한에 관계없이 해당 채널에 있는 활성 에이전트만 센다", () => {
    const room = { ...dm([]), id: "ROOM", kind: "public", name: "배송" } as Channel;
    const roster = makeDirectory([{ ...dot, channelIds: ["room"] }, com, { ...yun, channelIds: ["room"] }]);
    const parts = channelLabelParts(ko, room, roster, ME);
    expect(parts.agents?.map((one) => one.id)).toEqual([DOT]);
    expect(labelRecipientKind(parts)).toBe("place");
    expect(labelName(parts)).toBe("배송");
  });

  it("에이전트와의 1:1 · 사람끼리의 1:1 · 채널은 이 판정 밖이다", () => {
    expect(label([ME, COM])).toEqual({ text: "코메토", handle: null, isAgent: true, kind: "peer" });
    for (const ids of [[ME, COM], [ME, YUN], [ME], [ME, YUN, MUN], [ME, YUN, MUN, COM], [ME, COM, DOT]])
      expect(dmPersonWithAgents(dm(ids), dir, ME), ids.join()).toBeNull();
    expect(dmPersonWithAgents({ ...dm([ME, YUN, COM]), kind: "private" } as Channel, dir, ME)).toBeNull();
    expect(dmPersonWithAgents(dm([ME, YUN, COM, DOT]), dir, ME)).toEqual({ person: yun, agents: [com, dot] });
  });

  it("dmPeer는 진짜 둘뿐일 때만 답한다 — 프로필 · 자동 답장 · 기억의 자격이 이 말에 기댄다", () => {
    expect(dmPeer(dm([ME, YUN]), dir, ME)).toBe(yun);
    expect(dmPeer(dm([ME, COM]), dir, ME)).toBe(com);
    for (const ids of [[ME, YUN, COM], [ME, YUN, COM, DOT], [ME, YUN, MUN], [ME]]) expect(dmPeer(dm(ids), dir, ME), ids.join()).toBeNull();
  });

  it("명부에 없는 참여자는 사람으로 세고 이름을 짓지 않는다. 명부를 못 받았으면 이름도 수도 없다", () => {
    expect(dmPersonWithAgents(dm([ME, GONE, COM]), dir, ME)).toBeNull();
    expect(label([ME, GONE, COM])).toMatchObject({ text: "나간 멤버", agents: [com] });
    expect(labelRecipientKind(label([ME, GONE, COM]))).toBe("person");
    expect(label([ME, YUN, GONE, COM])).toMatchObject({ text: "윤서, 나간 멤버 · 3명", agents: [com] });
    const waiting = channelLabelParts(ko, dm([ME, YUN, COM]), makeDirectory([]), ME);
    expect(waiting).toEqual({ text: "불러오는 중", handle: null, isAgent: false, kind: "group" });
    expect(labelRecipientKind(waiting)).toBe("place");
  });

  it("같은 이름이 둘이면 사람도 에이전트도 핸들로 가른다", () => {
    const twin = agent(HER, "윤서", "yunseo-bot");
    const twins = makeDirectory([self, yun, twin]);
    const parts = channelLabelParts(ko, dm([ME, YUN, HER]), twins, ME);
    expect(parts).toMatchObject({ text: "윤서", handle: "@yunseo" });
    expect(labelName(parts)).toBe("윤서 @yunseo");
    expect(labelSpoken(ko, parts, twins)).toBe("윤서 @yunseo, 윤서 @yunseo-bot 함께");
  });

  it("dmAgentNote는 같은 사람과의 대화가 둘 이상일 때만 옅은 글을 내고, 하나뿐이면 null이다 (#8126 증보 5)", () => {
    const dmWithId = (channelId: string, memberIds: string[]): Channel => ({
      ...dm(memberIds),
      id: channelId,
    });
    const yunSolo = dmWithId("dm-yun", [ME, YUN]);
    const yunCom = dmWithId("dm-yun-com", [ME, YUN, COM]);
    const yunTwo = dmWithId("dm-yun-two", [ME, YUN, COM, DOT]);
    const munCom = dmWithId("dm-mun-com", [ME, MUN, COM]);
    const groupPlain = dmWithId("dm-group", [ME, YUN, MUN]);
    const groupCom = dmWithId("dm-group-com", [ME, YUN, MUN, COM]);
    const selfOnly = dmWithId("dm-self", [ME]);
    const comPeer = dmWithId("dm-com", [ME, COM]);
    const selfAgentsA = dmWithId("dm-self-a", [ME, COM, DOT]);
    const selfAgentsB = dmWithId("dm-self-b", [ME, COM, MUS]);
    const pubRoom = { ...dm([]), id: "ch-1", kind: "public", name: "배송" } as Channel;

    // 윤서 대화가 하나뿐이면 에이전트가 있어도 옅은 글을 붙이지 않는다.
    expect(dmAgentNote(ko, yunCom, [yunCom, munCom, comPeer], dir, ME)).toBeNull();
    expect(dmAgentNote(ko, yunTwo, [yunTwo, munCom], dir, ME)).toBeNull();

    // 같은 사람과의 대화가 둘이면 에이전트가 든 쪽에만 붙는다. 하나면 이름만, 둘 이상이면 「이름 외 N」.
    expect(dmAgentNote(ko, yunCom, [yunSolo, yunCom], dir, ME)).toBe("코메토");
    expect(dmAgentNote(ko, yunSolo, [yunSolo, yunCom], dir, ME)).toBeNull();
    expect(dmAgentNote(ko, yunTwo, [yunSolo, yunTwo], dir, ME)).toBe("코메토 외 1");
    expect(dmAgentNote(en, yunTwo, [yunSolo, yunTwo], dir, ME)).toBe("코메토 and 1 more");

    // 에이전트가 든 대화 둘이 같은 사람이어도 둘 다 붙는다.
    expect(dmAgentNote(ko, yunCom, [yunCom, yunTwo], dir, ME)).toBe("코메토");
    expect(dmAgentNote(ko, yunTwo, [yunCom, yunTwo], dir, ME)).toBe("코메토 외 1");

    // 사람 여럿인 그룹도 같은 사람 집합의 대화가 또 있으면 붙는다.
    expect(dmAgentNote(ko, groupCom, [groupPlain, groupCom], dir, ME)).toBe("코메토");
    expect(dmAgentNote(ko, groupCom, [groupCom], dir, ME)).toBeNull();

    // 나 + 에이전트들은 나 혼자(1명)·에이전트 1:1과 겹치지 않는다. 같은 「나」 대화 둘이면 붙는다.
    expect(dmAgentNote(ko, selfAgentsA, [selfOnly, comPeer, selfAgentsA], dir, ME)).toBeNull();
    expect(dmAgentNote(ko, selfAgentsA, [selfAgentsA, selfAgentsB], dir, ME)).toBe("코메토 외 1");

    // 채널 · 에이전트 1:1 · 명부 대기 중에는 null이다.
    expect(dmAgentNote(ko, pubRoom, [pubRoom, yunCom], dir, ME)).toBeNull();
    expect(dmAgentNote(ko, comPeer, [comPeer, yunCom], dir, ME)).toBeNull();
    expect(dmAgentNote(ko, yunCom, [yunSolo, yunCom], makeDirectory([]), ME)).toBeNull();

    // 같은 표시 이름의 다른 사람은 서로 다른 사람으로 본다.
    const otherYunId = id(99);
    const otherYun = member({ id: otherYunId, displayName: "윤서", handle: "yunseo-2" });
    const sameNameDir = makeDirectory([self, yun, otherYun, com]);
    const otherYunSolo = dmWithId("dm-other-yun", [ME, otherYunId]);
    expect(dmAgentNote(ko, yunCom, [yunCom, otherYunSolo], sameNameDir, ME)).toBeNull();
  });
});

describe("dmAnswersInTalk · 답이 대화에 바로 서는 곳 (#8097)", () => {
  const YUN = member({ id: "p1", displayName: "윤서" });
  const TAE = member({ id: "p2", displayName: "문태경" });
  const COMETTO = member({ id: "a1", kind: "agent", displayName: "코메토" });
  const HERMES = member({ id: "a2", kind: "agent", displayName: "Hermes" });
  const roster = makeDirectory([self, YUN, TAE, COMETTO, HERMES]);
  const of = (ids: string[], directory = roster) => [dmAnswersInTalk(dm(ids), directory), dmSeatsAgent(dm(ids), directory), dmAutoReplyAgent(dm(ids), directory, ME)?.id ?? null];

  // 서버의 규칙(`momo_db::small_dm`)과 같은 표다. 모든 글에 답하는 방(셋째 칸)은 여전히 둘뿐인 1:1 하나다.
  it.each([
    ["에이전트와의 1:1", [ME, "a1"], [true, true, "a1"]],
    ["사람 둘과 에이전트", [ME, "p1", "a1"], [true, true, null]],
    ["사람 둘과 에이전트 둘", [ME, "p1", "a1", "a2"], [true, true, null]],
    ["나와 에이전트 둘", [ME, "a1", "a2"], [true, true, null]],
    ["사람 셋과 에이전트", [ME, "p1", "p2", "a1"], [false, true, null]],
    ["사람 둘", [ME, "p1"], [false, false, null]],
    ["나 혼자", [ME], [false, false, null]],
  ] as const)("%s", (_name, ids, expected) => {
    expect(of([...ids])).toEqual(expected);
  });

  it("쓰지 않는 계정은 사람으로도 에이전트로도 세지 않는다: 자리는 남아 있어도 명부에 없거나 활성이 아니다", () => {
    expect(of([ME, "p1", "gone", "a1"])[0]).toBe(true);
    const suspended = makeDirectory([self, YUN, { ...TAE, status: "suspended" }, COMETTO, { ...HERMES, status: "suspended" }]);
    expect(of([ME, "p1", "p2", "a1"], suspended)[0]).toBe(true);
    expect(of([ME, "p1", "a2"], suspended).slice(0, 2)).toEqual([false, false]);
  });

  it("채널과 명부를 기다리는 동안은 아니다", () => {
    expect(dmAnswersInTalk({ ...dm([ME, "p1", "a1"]), kind: "private" }, roster)).toBe(false);
    expect(of([ME, "p1", "a1"], makeDirectory([]))).toEqual([false, false, null]);
    expect([dmAnswersInTalk(null, roster), dmSeatsAgent(undefined, roster)]).toEqual([false, false]);
  });
});

describe("missingMemberLabelKey · 글쓴이 이름", () => {
  it("명부를 받은 뒤 없는 멤버는 「나간 멤버」, 받기 전에는 「불러오는 중」이며 id 조각이 아니다", () => {
    expect(missingMemberLabelKey(makeDirectory([self]))).toBe(GONE_MEMBER_LABEL_KEY);
    expect(missingMemberLabelKey(makeDirectory([]))).toBe(PENDING_MEMBER_LABEL_KEY);
    expect(ko(missingMemberLabelKey(makeDirectory([self])))).toBe("나간 멤버");
    expect(ko(missingMemberLabelKey(makeDirectory([])))).toBe("불러오는 중");
    expect(en(missingMemberLabelKey(makeDirectory([self])))).toBe("Former member");
    expect(en(missingMemberLabelKey(makeDirectory([])))).toBe("Loading");
  });
});

// #4912 (S3 묶음 검증 R3). `dmPeer`가 null이라는 사실만으로는 「셋 이상 DM」과 「명부를 아직 못 받음」을 가를 수 없다.
// 그룹 판정은 머리 이름(`channelLabelParts`의 「… · N명」)이 쓰는 것과 **같은 판정**이어야, 머리가 3명이라 말하는데
// 소개 문구가 둘이라 말하는 일이 구조적으로 없다.
describe("dmGroupFacts · 3명 이상 DM의 참여자 사실", () => {
  const AGENT = "00000000-0000-7000-8000-00000000000D";
  const THIRD = "00000000-0000-7000-8000-00000000000E";
  const dir = makeDirectory([
    self,
    member({ id: PEER, displayName: "정하윤", handle: "hayun" }),
    member({ id: AGENT, kind: "agent", displayName: "코메토", handle: "cometo" }),
  ]);

  it("셋 이상이면 활성 참여자 전체와 그중 에이전트 수를 센다", () => {
    expect(dmGroupFacts(dm([ME, PEER, AGENT]), dir)).toEqual({ count: 3, agentCount: 1 });
    expect(dmGroupFacts(dm([ME, PEER, THIRD, AGENT]), dir)).toEqual({ count: 4, agentCount: 1 });
  });

  it("실제 1:1(둘 이하)과 DM이 아닌 방은 null이다 - 그쪽은 dmPeer가 말한다", () => {
    expect(dmGroupFacts(dm([ME, PEER]), dir)).toBeNull();
    expect(dmGroupFacts(dm([ME]), dir)).toBeNull();
    expect(dmGroupFacts(dm([]), dir)).toBeNull();
    const channel = { ...dm([ME, PEER, AGENT]), kind: "public" } as Channel;
    expect(dmGroupFacts(channel, dir)).toBeNull();
    expect(dmGroupFacts({ ...dm([ME, PEER, AGENT]), memberIds: undefined } as Channel, dir)).toBeNull();
  });

  it("명부에 없는 멤버는 에이전트로 세지 않는다 - 모르는 것을 에이전트라 부르지 않는다", () => {
    expect(dmGroupFacts(dm([ME, PEER, GONE]), dir)).toEqual({ count: 3, agentCount: 0 });
    expect(dmGroupFacts(dm([ME, PEER, AGENT]), makeDirectory([]))).toEqual({ count: 3, agentCount: 0 });
  });

  it("머리 이름과 같은 판정·같은 수다: 이름이 여럿이면 언제나 사람의 수를 말한다", () => {
    const everyone = [ME, PEER, AGENT, THIRD, GONE];
    for (let n = 0; n <= everyone.length; n += 1) {
      const channel = dm(everyone.slice(0, n));
      const facts = dmGroupFacts(channel, dir);
      const label = channelLabelParts(ko, channel, dir, ME);
      expect(facts !== null, `n=${n}`).toBe(label.kind === "group");
      if (!facts) continue;
      const count = dmPeopleCount(facts);
      expect(label.group?.count, `n=${n}`).toBe(n === 3 ? undefined : count);
      if (label.group === undefined) continue;
      expect(label.text.endsWith(` · ${count}명`), `n=${n}`).toBe(true);
      expect(channelLabelParts(en, channel, dir, ME).text.endsWith(` · ${count} members`), `en n=${n}`).toBe(true);
    }
  });

  it("그룹 DM 인원 수 표기는 천 단위에서도 쉼표 없이 옛 글자와 같다", () => {
    const ids1000 = [ME, ...Array.from({ length: 999 }, (_, idx) => `00000000-0000-7000-8000-${String(idx + 1).padStart(12, "0")}`)];
    const ids1234 = [ME, ...Array.from({ length: 1233 }, (_, idx) => `00000000-0000-7000-8000-${String(idx + 1).padStart(12, "0")}`)];
    const label1000 = channelLabelParts(ko, dm(ids1000), dir, ME);
    const label1234 = channelLabelParts(ko, dm(ids1234), dir, ME);
    expect(label1000.text.endsWith(" · 1000명")).toBe(true);
    expect(label1000.text).not.toContain("1,000명");
    expect(label1234.text.endsWith(" · 1234명")).toBe(true);
    expect(label1234.text).not.toContain("1,234명");
  });
});
