import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  applyEditedMessage,
  emptyTimeline,
  reconcileMessages,
} from "../features/timeline/model";
import {
  deleteMessage,
  editMessage,
  fetchMessages,
  fetchThreadReplies,
  messageSentViaFromWire,
  normalizeMessageFromWire,
  sendMessage,
  sendThreadReply,
  type Message,
} from "./api";
import { payloadToMessage, type MessageNewEvent } from "./realtimeEvents";

// #7454 · #7449 호환: REST 목록·답글·단건·실시간(sent_via) 읽기 변환과 빈/비객체 방어를 고정한다.

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const AUTHOR = "00000000-0000-7000-8000-000000000101";
const ROOT_ID = "0199aaaa-0000-7000-8000-000000000001";

function installHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "access-token",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function wireMessage(
  seq: number,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: `0199aaaa-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    channelId: CH,
    seq,
    hlcTs: 1_700_000_000_000 + seq * 1_000,
    hlcCount: 0,
    authorMemberId: AUTHOR,
    type: "text",
    body: `글 ${seq}`,
    state: "sent",
    createdAtMs: 1_700_000_000_000 + seq * 1_000,
    ...extra,
  };
}

function realtimePayload(
  seq: number,
  extra: Record<string, unknown> = {}
): MessageNewEvent["payload"] {
  return {
    id: `0199aaaa-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    channel_id: CH,
    seq,
    type: "text",
    body: `실시간 글 ${seq}`,
    author_member_id: AUTHOR,
    hlc_ts: 1_700_000_000_000 + seq * 1_000,
    hlc_count: 0,
    created_at_ms: 1_700_000_000_000 + seq * 1_000,
    state: "sent",
    ...extra,
  } as MessageNewEvent["payload"];
}

describe("sentVia 와이어 정규화와 방어 (#7454 · #7449)", () => {
  it("messageSentViaFromWire는 dev · server_template만 허용하고 나머지는 undefined다", () => {
    expect(messageSentViaFromWire("dev")).toBe("dev");
    expect(messageSentViaFromWire("server_template")).toBe("server_template");
    for (const bad of [undefined, null, "", "DEV", "cli", "claude_code", 1, true, {}]) {
      expect(messageSentViaFromWire(bad)).toBeUndefined();
    }
  });

  it("normalizeMessageFromWire는 null · undefined · 비객체 입력에서 던지지 않고 그대로 돌려준다", () => {
    expect(normalizeMessageFromWire(null as unknown as Message)).toBeNull();
    expect(normalizeMessageFromWire(undefined as unknown as Message)).toBeUndefined();
    expect(normalizeMessageFromWire("bad" as unknown as Message)).toBe("bad");
    expect(normalizeMessageFromWire(42 as unknown as Message)).toBe(42);

    const plain = wireMessage(1) as unknown as Message;
    expect(normalizeMessageFromWire(plain)).toBe(plain);

    const validDev = wireMessage(2, { sentVia: "dev" }) as unknown as Message;
    expect(normalizeMessageFromWire(validDev)).toBe(validDev);

    const unknownVia = wireMessage(3, { sentVia: "future_via" }) as unknown as Message;
    const cleaned = normalizeMessageFromWire(unknownVia);
    expect(cleaned).not.toBe(unknownVia);
    expect("sentVia" in cleaned).toBe(false);
    expect(cleaned.id).toBe(unknownVia.id);
  });

  it("fetchMessages · fetchThreadReplies는 dev · server_template · 누락 · 모르는 값을 읽고 글 손실이 0건이다", async () => {
    installHost();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          messages: [
            wireMessage(5, { sentVia: null }),
            wireMessage(4, { sentVia: "future_via" }),
            wireMessage(3, { sentVia: "server_template" }),
            wireMessage(2),
            wireMessage(1, { sentVia: "dev" }),
          ],
          nextBefore: null,
        })
      )
    );

    const list = await fetchMessages(WS, CH, { limit: 50 });
    expect(list.messages).toHaveLength(5);
    const bySeq = new Map(list.messages.map((m) => [m.seq, m]));
    expect(bySeq.get(1)?.sentVia).toBe("dev");
    expect("sentVia" in bySeq.get(2)!).toBe(false);
    expect(bySeq.get(3)?.sentVia).toBe("server_template");
    expect("sentVia" in bySeq.get(4)!).toBe(false);
    expect("sentVia" in bySeq.get(5)!).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          messages: [
            wireMessage(10, { rootId: ROOT_ID, sentVia: "dev" }),
            wireMessage(11, { rootId: ROOT_ID }),
            wireMessage(12, { rootId: ROOT_ID, sentVia: "unknown" }),
          ],
        })
      )
    );
    const replies = await fetchThreadReplies(WS, CH, ROOT_ID);
    expect(replies.messages).toHaveLength(3);
    expect(replies.messages[0].sentVia).toBe("dev");
    expect("sentVia" in replies.messages[1]).toBe(false);
    expect("sentVia" in replies.messages[2]).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({}))
    );
    const emptyReplies = await fetchThreadReplies(WS, CH, ROOT_ID);
    expect(emptyReplies.messages).toEqual([]);
  });

  it("단건 응답(sendMessage · sendThreadReply · editMessage · deleteMessage)도 sentVia를 정규화한다", async () => {
    installHost();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(wireMessage(20, { sentVia: "dev" }), 201))
    );
    const sent = await sendMessage(WS, CH, "c-20", "전송");
    expect(sent.sentVia).toBe("dev");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(wireMessage(21, { rootId: ROOT_ID, sentVia: "future_via" }), 201)
      )
    );
    const reply = await sendThreadReply(WS, CH, ROOT_ID, "c-21", "답글");
    expect("sentVia" in reply).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(wireMessage(22, { state: "edited", sentVia: "dev" }), 200)
      )
    );
    const edited = await editMessage(WS, "0199aaaa-0000-7000-8000-000000000022", "고침");
    expect(edited.sentVia).toBe("dev");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(wireMessage(23, { state: "deleted", sentVia: null }), 200)
      )
    );
    const deleted = await deleteMessage(WS, "0199aaaa-0000-7000-8000-000000000023");
    expect("sentVia" in deleted).toBe(false);
  });

  it("실시간 message.new · message.edited와 REST 재조회 합류에서 sentVia가 유지된다", async () => {
    installHost();
    const liveDev = payloadToMessage(realtimePayload(30, { sent_via: "dev" }));
    const liveApp = payloadToMessage(realtimePayload(31, { sent_via: "unknown" }));
    expect(liveDev.sentVia).toBe("dev");
    expect("sentVia" in liveApp).toBe(false);

    const state = reconcileMessages(emptyTimeline(), [liveDev, liveApp]);
    const edited = applyEditedMessage(
      state,
      payloadToMessage(
        realtimePayload(30, { state: "edited", body: "고친 뒤", sent_via: "dev" })
      )
    );
    expect(edited.messages[0].sentVia).toBe("dev");
    expect("sentVia" in edited.messages[1]).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          messages: [
            wireMessage(31, { body: "실시간 글 31" }),
            wireMessage(30, { state: "edited", body: "고친 뒤", sentVia: "dev" }),
          ],
          nextBefore: null,
        })
      )
    );
    const refetched = await fetchMessages(WS, CH, { limit: 50 });
    const reconciled = reconcileMessages(edited, refetched.messages).messages;
    expect(reconciled.find((m) => m.seq === 30)?.sentVia).toBe("dev");
    expect("sentVia" in reconciled.find((m) => m.seq === 31)!).toBe(false);
  });
});
