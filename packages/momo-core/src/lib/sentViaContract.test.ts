import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  applyEditedMessage,
  emptyTimeline,
  reconcileMessages,
  reprojectHeldRows,
} from "../features/timeline/model";
import {
  deleteMessage,
  editMessage,
  fetchMessages,
  fetchThreadReplies,
  messageSentViaFromWire,
  sendMessage,
  sendThreadReply,
  type Message,
  type MessageSentVia,
} from "./api";
import { payloadToMessage, type MessageNewEvent } from "./realtimeEvents";

// #7449 (ADR-0216 D8 · D24 · R12) — 서버의 `sentVia` / `sent_via` 값이 코어의 목록 · 단건 ·
// 실시간 변환을 거쳐 손실 없이 이어지고, 옛 응답(키 없음)이나 모르는 값에도 글 손실이 0건임을 고정한다.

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

function sentBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const call = fetchMock.mock.calls[0];
  if (call === undefined) throw new Error("fetch was not called");
  const init = call[1];
  if (typeof init !== "object" || init === null || !("body" in init)) {
    throw new Error("fetch init has no body");
  }
  if (typeof init.body !== "string") throw new Error("fetch body is not a string");
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe("messageSentViaFromWire — 닫힌 어휘 (ADR-0216 D8 · ADR-0222 H2)", () => {
  it("dev 와 server_template 만 받아들이고 그 밖의 값은 undefined 다", () => {
    expect(messageSentViaFromWire("dev")).toBe("dev");
    expect(messageSentViaFromWire("server_template")).toBe("server_template");
    for (const bad of [undefined, null, "", "DEV", "cli", "claude_code", 1, true, {}]) {
      expect(messageSentViaFromWire(bad)).toBeUndefined();
    }
  });
});

describe("REST 목록 · 스레드 답글 — 원 응답과 대조, 옛 응답 글 손실 0건", () => {
  it("fetchMessages: dev · server_template · 앱 글(키 없음) · 모르는 값을 정확히 읽고 글 손실 0건", async () => {
    installHost();
    const rawDev = wireMessage(1, { sentVia: "dev" });
    const rawApp = wireMessage(2);
    const rawTemplate = wireMessage(3, { sentVia: "server_template" });
    const rawUnknown = wireMessage(4, { sentVia: "future_via" });
    const rawNull = wireMessage(5, { sentVia: null });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          messages: [rawNull, rawUnknown, rawTemplate, rawApp, rawDev],
          nextBefore: null,
        })
      )
    );

    const page = await fetchMessages(WS, CH, { limit: 50 });
    expect(page.messages).toHaveLength(5);

    const bySeq = new Map<number, Message>(page.messages.map((m) => [m.seq, m]));
    const devRow = bySeq.get(1)!;
    const appRow = bySeq.get(2)!;
    const templateRow = bySeq.get(3)!;
    const unknownRow = bySeq.get(4)!;
    const nullRow = bySeq.get(5)!;

    expect(devRow.sentVia).toBe(rawDev.sentVia as MessageSentVia);
    expect("sentVia" in appRow).toBe(false);
    expect(appRow.sentVia).toBeUndefined();
    expect(templateRow.sentVia).toBe(rawTemplate.sentVia as MessageSentVia);
    expect("sentVia" in unknownRow).toBe(false);
    expect(unknownRow.body).toBe(rawUnknown.body);
    expect("sentVia" in nullRow).toBe(false);
    expect(nullRow.body).toBe(rawNull.body);
  });

  it("fetchThreadReplies: 답글 목록에서도 dev · 앱 글(키 없음) · 모르는 값이 그대로 대조되고 글 손실 0건", async () => {
    installHost();
    const rawDevReply = wireMessage(10, { rootId: ROOT_ID, sentVia: "dev" });
    const rawLegacyReply = wireMessage(11, { rootId: ROOT_ID });
    const rawBadReply = wireMessage(12, { rootId: ROOT_ID, sentVia: "unknown" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          messages: [rawDevReply, rawLegacyReply, rawBadReply],
          following: true,
        })
      )
    );

    const page = await fetchThreadReplies(WS, CH, ROOT_ID);
    expect(page.messages).toHaveLength(3);
    expect(page.following).toBe(true);
    expect(page.messages[0].sentVia).toBe("dev");
    expect("sentVia" in page.messages[1]).toBe(false);
    expect("sentVia" in page.messages[2]).toBe(false);
    expect(page.messages[2].body).toBe(rawBadReply.body);
  });
});

describe("REST 단건 응답(전송 · 답글 · 편집 · 삭제)과 요청 본문 위조 차단", () => {
  it("sendMessage · sendThreadReply · editMessage · deleteMessage 응답의 sentVia 가 원 응답과 일치한다", async () => {
    installHost();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(wireMessage(20), 201))
    );
    const appSent = await sendMessage(WS, CH, "c-app", "앱 글");
    expect("sentVia" in appSent).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(wireMessage(21, { rootId: ROOT_ID, sentVia: "dev" }), 201))
    );
    const devReply = await sendThreadReply(WS, CH, ROOT_ID, "c-reply", "답글");
    expect(devReply.sentVia).toBe("dev");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          wireMessage(22, {
            state: "edited",
            body: "고친 뒤",
            editedAtMs: 1_700_000_099_000,
            sentVia: "dev",
          }),
          200
        )
      )
    );
    const editedDev = await editMessage(WS, "0199aaaa-0000-7000-8000-000000000022", "고친 뒤");
    expect(editedDev.sentVia).toBe("dev");
    expect(editedDev.body).toBe("고친 뒤");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          wireMessage(22, {
            state: "deleted",
            body: undefined,
            deletedAtMs: 1_700_000_120_000,
            sentVia: "dev",
          }),
          200
        )
      )
    );
    const deletedDev = await deleteMessage(WS, "0199aaaa-0000-7000-8000-000000000022");
    expect(deletedDev.sentVia).toBe("dev");
    expect(deletedDev.state).toBe("deleted");
  });

  it("클라이언트 전송 · 답글 · 편집 요청 본문에는 sentVia · sent_via · props 를 싣지 않는다", async () => {
    installHost();

    const sendFetch = vi.fn(async () => jsonResponse(wireMessage(30), 201));
    vi.stubGlobal("fetch", sendFetch);
    await sendMessage(WS, CH, "c-1", "본문", {
      sentVia: "dev",
      sent_via: "dev",
      props: { sentVia: "dev" },
    } as never);
    const sendKeys = Object.keys(sentBody(sendFetch));
    expect(sendKeys).not.toContain("sentVia");
    expect(sendKeys).not.toContain("sent_via");
    expect(sendKeys).not.toContain("props");

    const replyFetch = vi.fn(async () => jsonResponse(wireMessage(31, { rootId: ROOT_ID }), 201));
    vi.stubGlobal("fetch", replyFetch);
    await sendThreadReply(WS, CH, ROOT_ID, "c-2", "답글", {
      sentVia: "dev",
      sent_via: "dev",
      props: { sentVia: "dev" },
    } as never);
    const replyKeys = Object.keys(sentBody(replyFetch));
    expect(replyKeys).not.toContain("sentVia");
    expect(replyKeys).not.toContain("sent_via");
    expect(replyKeys).not.toContain("props");

    const editFetch = vi.fn(async () => jsonResponse(wireMessage(32, { state: "edited" }), 200));
    vi.stubGlobal("fetch", editFetch);
    await editMessage(WS, "0199aaaa-0000-7000-8000-000000000032", "고친 글");
    expect(sentBody(editFetch)).toEqual({ body: "고친 글" });
  });
});

describe("실시간 수신(payloadToMessage · 타임라인 합류) — sent_via → sentVia", () => {
  // 사보타주: `payloadToMessage` 에서 `sent_via` 복사 줄을 빼면 아래 두 시험이 즉시 RED 다.
  it("message.new 프레임의 sent_via 가 dev · server_template 이면 sentVia 로 옮기고, 없거나 모르는 값은 키를 빼되 글은 남긴다", () => {
    const devMsg = payloadToMessage(realtimePayload(40, { sent_via: "dev" }));
    expect(devMsg.sentVia).toBe("dev");

    const templateMsg = payloadToMessage(realtimePayload(41, { sent_via: "server_template" }));
    expect(templateMsg.sentVia).toBe("server_template");

    for (const extra of [{}, { sent_via: null }, { sent_via: "" }, { sent_via: "unknown" }, { sent_via: 7 }]) {
      const msg = payloadToMessage(realtimePayload(42, extra));
      expect(msg.id).toBe("0199aaaa-0000-7000-8000-000000000042");
      expect(msg.body).toBe("실시간 글 42");
      expect("sentVia" in msg).toBe(false);
    }
  });

  it("REST로 읽은 dev 글에 message.edited 실시간 프레임이 와도 sentVia 가 사라지지 않는다", () => {
    const initial = reconcileMessages(emptyTimeline(), [
      wireMessage(50, { sentVia: "dev", body: "고치기 전" }) as unknown as Message,
      wireMessage(51, { body: "앱 글" }) as unknown as Message,
    ]);
    expect(initial.messages[0].sentVia).toBe("dev");
    expect("sentVia" in initial.messages[1]).toBe(false);

    const editedDev = payloadToMessage(
      realtimePayload(50, {
        state: "edited",
        body: "고친 뒤",
        edited_at_ms: 1_700_000_099_000,
        sent_via: "dev",
      })
    );
    const editedApp = payloadToMessage(
      realtimePayload(51, {
        state: "edited",
        body: "앱 글 고침",
        edited_at_ms: 1_700_000_100_000,
      })
    );

    const afterDev = applyEditedMessage(initial, editedDev);
    const afterBoth = applyEditedMessage(afterDev, editedApp);

    expect(afterBoth.messages[0].body).toBe("고친 뒤");
    expect(afterBoth.messages[0].sentVia).toBe("dev");
    expect(afterBoth.messages[1].body).toBe("앱 글 고침");
    expect("sentVia" in afterBoth.messages[1]).toBe(false);
  });

  it("reprojectHeldRows: 같은 sentVia 는 같은 state 참조를 유지하고, 바뀐 sentVia 는 갱신한다", () => {
    const row = wireMessage(60, { sentVia: "dev" }) as unknown as Message;
    const held = reconcileMessages(emptyTimeline(), [row]);
    expect(reprojectHeldRows(held, [{ ...row }])).toBe(held);

    const legacyHeld = reconcileMessages(emptyTimeline(), [
      wireMessage(61) as unknown as Message,
    ]);
    const refreshed = reprojectHeldRows(legacyHeld, [
      wireMessage(61, { sentVia: "dev" }) as unknown as Message,
    ]);
    expect(refreshed).not.toBe(legacyHeld);
    expect(refreshed.messages[0].sentVia).toBe("dev");
  });
});
