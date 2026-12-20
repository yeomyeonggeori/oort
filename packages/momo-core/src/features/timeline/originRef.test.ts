import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { fetchMessages, resolveMessageRefs, resolveVisibleOriginRefs, type Message } from "../../lib/api";
import { payloadToMessage, type MessageNewEvent } from "../../lib/realtimeEvents";
import { applyEditedMessage, emptyTimeline, reconcileMessages } from "./model";
import { mergeResolvedMessageRefs, originRefStub, pendingOriginRefMessageIds, resolvedOriginRef, type MessageRefStub, type ResolvedMessageRef } from "./originRef";

const WS = "00000000-0000-7000-8000-000000000001", CH = "00000000-0000-7000-8000-000000000002";
const TARGET_CH = "00000000-0000-7000-8000-000000000099", TARGET_MSG = "00000000-0000-7000-8000-000000000098";
const AGENT = "00000000-0000-7000-8000-000000000101", REQUESTER = "00000000-0000-7000-8000-000000000102";
const ORIGIN_STUB: MessageRefStub = { id: "00000000-0000-7000-8000-000000000201", role: "origin", kind: "message", ordinal: 0 };
const ORIGIN_STUB_2: MessageRefStub = { id: "00000000-0000-7000-8000-000000000202", role: "origin", kind: "channel", ordinal: 0 };
const MENTION_STUB: MessageRefStub = { id: "00000000-0000-7000-8000-000000000203", role: "mention", kind: "message", ordinal: 1 };
const RESOLVED_ORIGIN: ResolvedMessageRef = {
  id: ORIGIN_STUB.id, role: "origin", kind: "message", state: "ready",
  onBehalfOfMemberId: REQUESTER, channelId: TARGET_CH, messageId: TARGET_MSG, seq: 7, excerpt: "요청 글",
};
const msgId = (n: number) => `0199bbbb-0000-7000-8000-${String(n).padStart(12, "0")}`;
const jsonRes = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const wireMsg = (seq: number, extra: Record<string, unknown> = {}) => ({ id: msgId(seq), channelId: CH, seq, hlcTs: 1_700_000_000_000 + seq, hlcCount: 0, authorMemberId: AGENT, type: "text", body: `msg ${seq}`, state: "sent", createdAtMs: 1_700_000_000_000 + seq, ...extra });
const livePayload = (seq: number, extra: Record<string, unknown> = {}): MessageNewEvent["payload"] => ({ id: msgId(seq), channel_id: CH, seq, type: "text", body: `live ${seq}`, author_member_id: AGENT, hlc_ts: 1_700_000_000_000 + seq, hlc_count: 0, created_at_ms: 1_700_000_000_000 + seq, state: "sent", ...extra });
const installHost = (): void => {
  const session: SessionPort = { getAccessToken: () => "sess", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {} };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
};
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("originRef — #7813 ① 코어 응답과 묶음 호출", () => {
  it("MessageRefStub의 origin만 머리 줄 대상으로 고른다(mention · 지운 글 제외)", () => {
    expect(originRefStub({ refs: [MENTION_STUB, ORIGIN_STUB] })).toEqual(ORIGIN_STUB);
    expect(originRefStub({ refs: [MENTION_STUB] })).toBeNull();
    expect(originRefStub({ refs: [ORIGIN_STUB], state: "deleted" })).toBeNull();
    expect(originRefStub({})).toBeNull();
  });

  it("읽기 응답에 resolvedRefs가 있으면 추가 호출은 0회고, hidden·deleted 대상 정보는 제한한다", async () => {
    installHost();
    const fetchMock = vi.fn(async () => jsonRes({ messages: [
      wireMsg(1, { refs: [ORIGIN_STUB, MENTION_STUB], resolvedRefs: [RESOLVED_ORIGIN] }),
      wireMsg(2, { refs: [ORIGIN_STUB_2], resolvedRefs: [{ id: ORIGIN_STUB_2.id, role: "origin", kind: "channel", state: "hidden", onBehalfOfMemberId: REQUESTER, channelId: TARGET_CH, excerpt: "hidden-body" }] }),
      wireMsg(3, { refs: [ORIGIN_STUB], resolvedRefs: [{ id: ORIGIN_STUB.id, role: "origin", kind: "message", state: "deleted", onBehalfOfMemberId: REQUESTER, channelId: TARGET_CH, messageId: TARGET_MSG, excerpt: "erased" }] }),
    ] }));
    vi.stubGlobal("fetch", fetchMock);
    const page = await fetchMessages(WS, CH, { limit: 50 });
    expect(resolvedOriginRef(page.messages[0])).toEqual(RESOLVED_ORIGIN);
    expect(resolvedOriginRef(page.messages[1])).toEqual({ id: ORIGIN_STUB_2.id, role: "origin", kind: "channel", state: "hidden", onBehalfOfMemberId: REQUESTER });
    expect(resolvedOriginRef(page.messages[2])).toEqual({ id: ORIGIN_STUB.id, role: "origin", kind: "message", state: "deleted", onBehalfOfMemberId: REQUESTER, channelId: TARGET_CH });
    expect(pendingOriginRefMessageIds(page.messages)).toEqual([]);
    await expect(resolveVisibleOriginRefs(WS, page.messages)).resolves.toEqual({ refs: {} });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("실시간 글은 현재 보이는 글 번호만 중복 없이 messageIds에 싣고 대상·참조 번호는 보내지 않는다", async () => {
    installHost();
    const liveA = payloadToMessage(livePayload(10, { refs: [ORIGIN_STUB, MENTION_STUB] }));
    const liveDupUpper: Message = { ...liveA, id: liveA.id.toUpperCase() };
    const mentionOnly = payloadToMessage(livePayload(11, { refs: [MENTION_STUB] }));
    const hiddenByScroll = payloadToMessage(livePayload(13, { refs: [ORIGIN_STUB] }));
    expect(pendingOriginRefMessageIds([liveA, liveDupUpper, mentionOnly, payloadToMessage(livePayload(12))])).toEqual([liveA.id]);

    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return jsonRes({ refs: { [liveA.id]: [RESOLVED_ORIGIN] } }); }));
    const res = await resolveVisibleOriginRefs(WS, [liveA, liveDupUpper, mentionOnly]);
    expect(bodies).toEqual([{ messageIds: [liveA.id] }]);
    const sent = JSON.stringify(bodies);
    for (const forbidden of [ORIGIN_STUB.id, MENTION_STUB.id, TARGET_CH, TARGET_MSG, hiddenByScroll.id]) expect(sent).not.toContain(forbidden);
    const cache = mergeResolvedMessageRefs(new Map(), res);
    expect(resolvedOriginRef(liveA, cache)).toEqual(RESOLVED_ORIGIN);
    expect(pendingOriginRefMessageIds([liveA], cache)).toEqual([]);
  });

  it("50개는 한 번, 51개는 두 번 POST /message-refs/resolve로 나누어 부른다", async () => {
    installHost();
    const calls: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(`https://oort.test/v1/workspaces/${WS}/message-refs/resolve`);
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(["messageIds"]);
      const ids = parsed.messageIds as string[];
      calls.push(ids);
      return jsonRes({ refs: Object.fromEntries(ids.map((id) => [id, [RESOLVED_ORIGIN]])) });
    }));
    const fifty = Array.from({ length: 50 }, (_, i) => msgId(i + 1));
    expect(Object.keys((await resolveMessageRefs(WS, [...fifty, fifty[0].toUpperCase()])).refs)).toHaveLength(50);
    expect(calls.map((c) => c.length)).toEqual([50]);
    calls.length = 0;
    const fiftyOne = Array.from({ length: 51 }, (_, i) => msgId(i + 1));
    expect(Object.keys((await resolveMessageRefs(WS, fiftyOne)).refs)).toHaveLength(51);
    expect(calls.map((c) => c.length)).toEqual([50, 1]);
  });

  it("수정 알림(message.edited)에 refs가 빠지면 기존 자리표를 지키고, 들어오면 교체한다", () => {
    const initial = reconcileMessages(emptyTimeline(), [{ ...payloadToMessage(livePayload(20, { refs: [ORIGIN_STUB] })), resolvedRefs: [RESOLVED_ORIGIN] }]);
    const omitted = applyEditedMessage(initial, payloadToMessage(livePayload(20, { state: "edited", body: "고침" })));
    expect(omitted.messages[0].refs).toEqual([ORIGIN_STUB]);
    expect(omitted.messages[0].resolvedRefs).toEqual([RESOLVED_ORIGIN]);
    const sameStub = applyEditedMessage(omitted, payloadToMessage(livePayload(20, { state: "edited", body: "다시", refs: [ORIGIN_STUB] })));
    expect(sameStub.messages[0].refs).toEqual([ORIGIN_STUB]);
    expect(sameStub.messages[0].resolvedRefs).toEqual([RESOLVED_ORIGIN]);
    const replaced = applyEditedMessage(sameStub, payloadToMessage(livePayload(20, { state: "edited", body: "교체", refs: [ORIGIN_STUB_2] })));
    expect(replaced.messages[0].refs).toEqual([ORIGIN_STUB_2]);
    expect(replaced.messages[0].resolvedRefs).toBeUndefined();
    expect(pendingOriginRefMessageIds(replaced.messages)).toEqual([msgId(20)]);
  });

  it("resolvedByMessageId가 inline resolvedRefs보다 우선하고, ignoreInline은 inline 값을 차단한다", () => {
    const inlineMsg: Message = { ...payloadToMessage(livePayload(30, { refs: [ORIGIN_STUB] })), resolvedRefs: [RESOLVED_ORIGIN] };
    const hiddenAnswer: ResolvedMessageRef = { id: ORIGIN_STUB.id, role: "origin", kind: "message", state: "hidden", onBehalfOfMemberId: REQUESTER };
    const confirmedMap = new Map<string, readonly ResolvedMessageRef[]>([[inlineMsg.id.toLowerCase(), [hiddenAnswer]]]);
    expect(resolvedOriginRef(inlineMsg, confirmedMap)).toEqual(hiddenAnswer);
    expect(resolvedOriginRef(inlineMsg, new Map(), { ignoreInline: true })).toBeUndefined();
    expect(resolvedOriginRef(inlineMsg, confirmedMap, { ignoreInline: true })).toEqual(hiddenAnswer);
    expect(pendingOriginRefMessageIds([inlineMsg], undefined, { ignoreInline: true })).toEqual([inlineMsg.id]);
    expect(pendingOriginRefMessageIds([inlineMsg], confirmedMap, { ignoreInline: true })).toEqual([]);
  });
});
