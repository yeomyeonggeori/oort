import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError, type Channel, type Message, type RosterMember } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createMessageCopy } from "../../testkit";
import { parseAgentDmDelivery } from "../hostedAgents/dmApproval";
import { makeDirectory } from "../workspace/directory";
import { blockedPeerOf, blockMember, blockRefusalKey, canBlockMember, fetchMyBlocks, hiddenAuthors, unblockMember } from "./blocks";
import { isDmUnavailable } from "./dmUnavailable";
import { hiddenSubjectOf, hiddenVerdict } from "./hidden";
import { hiddenOpenLabel } from "./hiddenLook";
import { foldHiddenRuns } from "./hiddenRuns";

// 차단의 재료와 판정 (ADR-0241 D5 · D6). 웹 · 데스크탑과 폰이 이 함수를 함께 쓴다.

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const WS = "00000000-0000-7000-8000-000000000001";
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ME = id(101), LOUD = id(102), PEER = id(103), HIS_BOT = id(104), TEAM_BOT = id(105), GONE = id(199);
const member = (memberId: string, over: Partial<RosterMember> = {}): RosterMember => ({
  id: memberId, workspaceId: WS, kind: "human", status: "active", displayName: memberId.slice(-3), handle: memberId.slice(-3), role: "member", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
});
const roster = [
  member(ME), member(LOUD), member(PEER),
  member(HIS_BOT, { kind: "agent", ownerHumanId: LOUD.toUpperCase(), classification: "personal" } as Partial<RosterMember>),
  member(TEAM_BOT, { kind: "agent", ownerHumanId: LOUD, classification: "team" } as Partial<RosterMember>),
];
const directory = makeDirectory(roster);
const blockedBook = { reported: new Set([id(2)]), blocked: hiddenAuthors([LOUD.toUpperCase()], roster) };

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function answer(status: number, body: unknown) {
  const session: SessionPort = { getAccessToken: () => "s", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {} };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

describe("차단 목록을 읽고 고친다", () => {
  it("새것부터 온 그대로, 번호는 소문자로 읽는다", async () => {
    const calls = answer(200, { blocks: [{ memberId: LOUD.toUpperCase(), blockedAtMs: 2 }, { memberId: GONE, blockedAtMs: 1 }] });
    expect(await fetchMyBlocks(WS)).toEqual([{ memberId: LOUD, blockedAtMs: 2 }, { memberId: GONE, blockedAtMs: 1 }]);
    expect(calls).toEqual([`GET /v1/workspaces/${WS}/members/me/blocks`]);
  });

  it("404만 「차단이 없는 서버」다. 다른 실패와 깨진 답은 빈 목록이 아니라 모르는 것이다", async () => {
    answer(404, { error: { code: "not_found", message: "x" } });
    expect(await fetchMyBlocks(WS)).toBeNull();
    answer(503, { error: { code: "x", message: "x" } });
    await expect(fetchMyBlocks(WS)).rejects.toBeInstanceOf(ApiError);
    answer(200, { blocks: [{ blockedAtMs: 1 }] });
    await expect(fetchMyBlocks(WS)).rejects.toBeInstanceOf(WireShapeError);
    answer(200, {});
    await expect(fetchMyBlocks(WS)).rejects.toBeInstanceOf(WireShapeError);
  });

  it("차단은 PUT, 풀기는 DELETE다", async () => {
    let calls = answer(200, { memberId: LOUD, blockedAtMs: 3 });
    expect(await blockMember(WS, LOUD)).toEqual({ memberId: LOUD, blockedAtMs: 3 });
    expect(calls).toEqual([`PUT /v1/workspaces/${WS}/members/me/blocks/${LOUD}`]);
    calls = answer(204, null);
    await unblockMember(WS, LOUD);
    expect(calls).toEqual([`DELETE /v1/workspaces/${WS}/members/me/blocks/${LOUD}`]);
  });

  it("거절마다 말이 다르다", () => {
    expect(blockRefusalKey(new ApiError(404, "x", "not_found"))).toBe("moderation.block.gone");
    expect(blockRefusalKey(new ApiError(409, "x", "block_limit_reached"))).toBe("moderation.block.limit");
    expect(blockRefusalKey(new Error("x"))).toBe("moderation.block.failed");
    expect(isDmUnavailable(new ApiError(409, "x", "dm_unavailable"))).toBe(true);
    expect(isDmUnavailable(new ApiError(409, "x", "conflict"))).toBe(false);
  });
});

describe("누구의 글을 가리나", () => {
  it("차단한 사람과 그 사람의 개인 에이전트다. 팀 에이전트는 주인이 그 사람이어도 아니다", () => {
    expect(hiddenAuthors([LOUD.toUpperCase()], roster)).toEqual(new Set([LOUD, HIS_BOT]));
    expect(hiddenAuthors([], roster).size).toBe(0);
  });

  it("쓴 사람이나 부탁한 사람이 그 사람이면 가린다. 신고도 했으면 금지 표시다", () => {
    expect(hiddenVerdict(blockedBook, { messageId: id(1), authorMemberId: LOUD.toUpperCase() })).toBe("blocked");
    expect(hiddenVerdict(blockedBook, { messageId: id(1), authorMemberId: TEAM_BOT, requesterMemberId: LOUD })).toBe("blocked");
    expect(hiddenVerdict(blockedBook, { messageId: id(2), authorMemberId: LOUD })).toBe("blocked");
    expect(hiddenVerdict(blockedBook, { messageId: id(2), authorMemberId: PEER })).toBe("reported");
    expect(hiddenVerdict(blockedBook, { messageId: id(1), authorMemberId: PEER })).toBeNull();
  });

  it("승인 카드는 차단해도 가리지 않고, 그 카드를 신고했으면 가린다", () => {
    expect(hiddenVerdict(blockedBook, { messageId: id(1), authorMemberId: HIS_BOT, approval: true })).toBeNull();
    expect(hiddenVerdict(blockedBook, { messageId: id(2), authorMemberId: HIS_BOT, approval: true })).toBe("reported");
  });

  it("부탁한 사람을 묻는 중이면 「모름」이다. 끝내 모르면 보이고, 차단한 사람이 없으면 묻지 않는다", () => {
    const asked = { id: id(5), authorMemberId: TEAM_BOT, refs: [{ id: id(9), role: "origin", kind: "message", ordinal: 0 }] } as unknown as Message;
    expect(hiddenVerdict(blockedBook, hiddenSubjectOf(asked))).toBe("unknown");
    expect(hiddenVerdict(blockedBook, hiddenSubjectOf(asked, new Map([[id(5), LOUD]])))).toBe("blocked");
    expect(hiddenVerdict(blockedBook, hiddenSubjectOf(asked, new Map([[id(5), null]])))).toBeNull();
    expect(hiddenVerdict({ reported: new Set() }, hiddenSubjectOf(asked))).toBeNull();
  });

  it("이어진 글은 같은 표시끼리만 겹치고, 말이 표시마다 다르다", () => {
    const rows = [1, 3, 2, 4].map((seq, at) => ({ message: { id: id(seq), seq: at + 1, authorMemberId: seq === 2 ? PEER : LOUD } }));
    const folded = foldHiddenRuns(rows, ({ message }) => message, (messageId, message) => hiddenVerdict(blockedBook, { messageId, authorMemberId: message.authorMemberId }), () => false);
    expect(folded.map(({ hidden }) => [hidden?.mark, hidden?.ids.length])).toEqual([["blocked", 2], ["reported", 1], ["blocked", 1]]);
    expect([hiddenOpenLabel(1, "blocked"), hiddenOpenLabel(3, "blocked"), hiddenOpenLabel(3)].map(({ key, values }) => ko(key, values as never))).toEqual(["차단한 사람의 글 보기", "차단한 사람의 글 3개 보기", "신고한 글 3개 보기"]);
  });
});

describe("누구를 차단할 수 있나", () => {
  it("함께 있는 사람만이다. 에이전트 · 나 · 떠난 사람은 아니다", () => {
    expect(canBlockMember(member(PEER), ME)).toBe(true);
    for (const no of [member(ME.toUpperCase()), member(HIS_BOT, { kind: "agent" }), member(PEER, { status: "suspended" }), null]) expect(canBlockMember(no, ME)).toBe(false);
  });
});

describe("이 1:1을 막은 것이 나인가 (D6의 표)", () => {
  const dm = (memberIds: string[], over: Partial<Channel> = {}): Channel => ({ id: id(300), workspaceId: WS, kind: "dm", muted: false, memberIds, ...over });
  const peerOf = (channel: Channel) => blockedPeerOf(channel, directory, ME, new Set([LOUD]));

  it.each([
    ["둘뿐인 대화의 상대", dm([ME, LOUD]), LOUD],
    ["사람이 나가 둘만 남은 그룹", dm([ME, LOUD], { isGroup: true }), LOUD],
    ["에이전트가 함께 앉은 둘의 대화", dm([ME, LOUD, TEAM_BOT]), LOUD],
    ["그 사람의 개인 에이전트와의 대화", dm([ME, HIS_BOT]), LOUD],
    ["명단에서 빠진 상대. 방의 열쇠로 안다", dm([ME], { dmKey: `${ME}:${LOUD}` }), LOUD],
    ["셋이 있는 그룹", dm([ME, LOUD, PEER], { isGroup: true }), null],
    ["차단하지 않은 사람", dm([ME, PEER]), null],
    ["팀 에이전트", dm([ME, TEAM_BOT]), null],
    ["채널", { ...dm([ME, LOUD]), kind: "private" } as Channel, null],
  ])("%s", (_name, channel, expected) => {
    expect(peerOf(channel)).toBe(expected);
  });
});

describe("입력칸의 답", () => {
  it("보낼 수 있는지를 참 · 거짓으로만 읽는다. 없거나 모르는 값이면 없는 것이다", () => {
    const base = { agentMemberId: null, ownerMemberId: null, state: null };
    expect(parseAgentDmDelivery({ ...base, canSend: false })?.canSend).toBe(false);
    expect(parseAgentDmDelivery({ ...base, canSend: true })?.canSend).toBe(true);
    expect(parseAgentDmDelivery(base)?.canSend).toBeUndefined();
    expect(parseAgentDmDelivery({ ...base, canSend: "no" })?.canSend).toBeUndefined();
  });
});
