// @vitest-environment jsdom
// #7449 (ADR-0216 D8 · D24 · R12) — 웹 글 모델(`useTimeline` · `fetchThreadReplies`)이
// 목록 · 단건(전송 · 편집) · 실시간(`message.new` · `message.edited`)에서 서버 `sentVia` /
// `sent_via` 값을 원 응답과 같게 유지하고, 옛 응답(필드 없음)에도 글 손실이 0건임을 고정한다.

import { act, createElement, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fetchThreadReplies,
  type Message,
} from "@momo/core/lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import type { MessageNewEvent, RealtimeHandle } from "@/lib/realtime";
import { useTimeline } from "./useTimeline";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-000000000101";

const DEV_LIST_ID = "0199aaaa-0000-7000-8000-000000000011";
const APP_LIST_ID = "0199aaaa-0000-7000-8000-000000000012";
const LIVE_DEV_ID = "0199aaaa-0000-7000-8000-000000000013";
const LIVE_LEGACY_ID = "0199aaaa-0000-7000-8000-000000000014";
const SINGLE_APP_ID = "0199aaaa-0000-7000-8000-000000000015";
const REPLY_DEV_ID = "0199aaaa-0000-7000-8000-000000000016";
const REPLY_LEGACY_ID = "0199aaaa-0000-7000-8000-000000000017";

function wireMessage(
  id: string,
  seq: number,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    channelId: CH,
    seq,
    hlcTs: 1_700_000_000_000 + seq * 1_000,
    hlcCount: 0,
    authorMemberId: ME,
    type: "text",
    body: `웹 글 ${seq}`,
    state: "sent",
    createdAtMs: 1_700_000_000_000 + seq * 1_000,
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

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

type Handlers = Parameters<RealtimeHandle["subscribeChannel"]>[2];
const rail: { handlers: Handlers | null } = { handlers: null };

const realtime = {
  subscribeChannel: (_ws: string, _ch: string, handlers: Handlers) => {
    rail.handlers = handlers;
    return () => {
      rail.handlers = null;
    };
  },
  subscribeAgent: () => () => undefined,
  subscribeTyping: () => () => undefined,
  subscribeWorkSession: () => () => undefined,
  subscribeCascade: () => () => undefined,
  subscribeHuddle: () => () => undefined,
  reconnect: () => undefined,
  dispose: () => undefined,
} as unknown as RealtimeHandle;

const out: {
  status: string;
  messages: Message[];
  send: ((body: string) => Promise<void>) | null;
  editMessage: ((message: Message, body: string) => Promise<void>) | null;
} = {
  status: "loading",
  messages: [],
  send: null,
  editMessage: null,
};

function Probe(): ReactElement {
  const t = useTimeline(realtime, WS, CH, ME);
  useEffect(() => {
    out.status = t.status;
    out.messages = t.state.messages;
    out.send = t.send;
    out.editMessage = t.editMessage;
  });
  return createElement("div");
}

let root: Root | null = null;
let host: HTMLElement | null = null;

function defaultMatchMedia(q: string) {
  return {
    matches: false,
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: defaultMatchMedia,
    });
  }
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  rail.handlers = null;
  out.status = "loading";
  out.messages = [];
  out.send = null;
  out.editMessage = null;
  localStorage.clear();
  vi.unstubAllGlobals();
  resetCoreHost();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(Probe));
  });
  await flush();
}

describe("웹 글 모델 sentVia 전달 계약 (#7449)", () => {
  it("목록 · 단건(전송 · 편집) · 실시간(message.new · message.edited) 값이 원 응답과 일치하고 옛 응답 글 손실은 0건이다", async () => {
    installHost();

    const rawDevList = wireMessage(DEV_LIST_ID, 1, { body: "연결로 보낸 글", sentVia: "dev" });
    const rawAppList = wireMessage(APP_LIST_ID, 2, { body: "앱 글(키 없음)" });
    const rawEditedDev = wireMessage(DEV_LIST_ID, 1, {
      body: "연결 글 단건 편집",
      state: "edited",
      editedAtMs: 1_700_000_050_000,
      sentVia: "dev",
    });
    const rawSingleApp = wireMessage(SINGLE_APP_ID, 5, { body: "웹에서 보낸 앱 글" });
    const rawDevReply = wireMessage(REPLY_DEV_ID, 6, {
      rootId: DEV_LIST_ID,
      body: "연결 답글",
      sentVia: "dev",
    });
    const rawLegacyReply = wireMessage(REPLY_LEGACY_ID, 7, {
      rootId: DEV_LIST_ID,
      body: "옛 응답 답글",
    });

    const postBodies: Record<string, unknown>[] = [];
    const patchBodies: Record<string, unknown>[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/reactions")) return jsonResponse({});
        if (url.includes("/pins")) return jsonResponse({ pins: [] });
        if (url.includes("/unfurls")) return jsonResponse({ unfurls: [] });
        if (url.includes("/replies")) {
          return jsonResponse({ messages: [rawDevReply, rawLegacyReply], following: true });
        }
        if (url.includes("/messages") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          postBodies.push(body);
          return jsonResponse({ ...rawSingleApp, clientMsgId: body.clientMsgId }, 201);
        }
        if (url.includes("/messages") && method === "PATCH") {
          patchBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(rawEditedDev, 200);
        }
        if (url.includes("/messages") && method === "GET") {
          return jsonResponse({ messages: [rawAppList, rawDevList], nextBefore: null });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      })
    );

    await mount();

    // 1) 목록(GET …/messages): dev 글은 "dev", 앱 글(필드 없음)은 키 없음, 글 손실 0건.
    expect(out.status).toBe("ready");
    expect(out.messages).toHaveLength(2);
    expect(out.messages[0].id).toBe(DEV_LIST_ID);
    expect(out.messages[0].sentVia).toBe(rawDevList.sentVia);
    expect(out.messages[1].id).toBe(APP_LIST_ID);
    expect("sentVia" in out.messages[1]).toBe(false);

    // 2) 실시간 message.new: dev 글은 sent_via -> sentVia("dev"), 옛 형식(필드 없음)은 글 손실 0건.
    // 사보타주: 코어 `payloadToMessage` 에서 `sent_via` 변환을 빼면 아래 `sentVia` 단정이 RED 다.
    const liveDevFrame: MessageNewEvent = {
      type: "message.new",
      v: 1,
      ts: 1_700_000_003_000,
      seq: 3,
      payload: {
        id: LIVE_DEV_ID,
        channel_id: CH,
        seq: 3,
        type: "text",
        body: "실시간 연결 글",
        author_member_id: OTHER,
        hlc_ts: 1_700_000_003_000,
        hlc_count: 0,
        created_at_ms: 1_700_000_003_000,
        state: "sent",
        sent_via: "dev",
      },
    };
    const liveLegacyFrame: MessageNewEvent = {
      type: "message.new",
      v: 1,
      ts: 1_700_000_004_000,
      seq: 4,
      payload: {
        id: LIVE_LEGACY_ID,
        channel_id: CH,
        seq: 4,
        type: "text",
        body: "실시간 옛 형식 글",
        author_member_id: OTHER,
        hlc_ts: 1_700_000_004_000,
        hlc_count: 0,
        created_at_ms: 1_700_000_004_000,
        state: "sent",
      },
    };
    act(() => {
      rail.handlers?.onMessage(liveDevFrame);
      rail.handlers?.onMessage(liveLegacyFrame);
    });
    expect(out.messages).toHaveLength(4);
    expect(out.messages.find((m) => m.id === LIVE_DEV_ID)?.sentVia).toBe(
      liveDevFrame.payload.sent_via
    );
    const liveLegacy = out.messages.find((m) => m.id === LIVE_LEGACY_ID)!;
    expect(liveLegacy.body).toBe("실시간 옛 형식 글");
    expect("sentVia" in liveLegacy).toBe(false);

    // 3) 실시간 message.edited: dev 글 편집 프레임이 와도 sentVia("dev")가 유지된다.
    const liveEditedDev: MessageNewEvent = {
      type: "message.edited",
      v: 1,
      ts: 1_700_000_040_000,
      seq: 3,
      payload: {
        ...liveDevFrame.payload,
        body: "실시간 연결 글 편집됨",
        state: "edited",
        edited_at_ms: 1_700_000_040_000,
        sent_via: "dev",
      },
    };
    act(() => {
      rail.handlers?.onMessage(liveEditedDev);
    });
    const editedLiveRow = out.messages.find((m) => m.id === LIVE_DEV_ID)!;
    expect(editedLiveRow.body).toBe("실시간 연결 글 편집됨");
    expect(editedLiveRow.sentVia).toBe("dev");

    // 4) 단건 편집(PATCH …/messages/{id}): 요청에 sentVia 없이 보내고 응답의 sentVia("dev")를 유지한다.
    await act(async () => {
      await out.editMessage?.(out.messages[0], "연결 글 단건 편집");
    });
    expect(patchBodies).toEqual([{ body: "연결 글 단건 편집" }]);
    const patchedRow = out.messages.find((m) => m.id === DEV_LIST_ID)!;
    expect(patchedRow.body).toBe("연결 글 단건 편집");
    expect(patchedRow.sentVia).toBe("dev");

    // 5) 단건 전송(POST …/messages): 앱 글 요청 본문에 sentVia 키가 없고 응답도 기존 값(키 없음)이다.
    await act(async () => {
      await out.send?.("웹에서 보낸 앱 글");
    });
    await flush();
    expect(postBodies).toHaveLength(1);
    expect(Object.keys(postBodies[0])).not.toContain("sentVia");
    expect(Object.keys(postBodies[0])).not.toContain("sent_via");
    const sentRow = out.messages.find((m) => m.id === SINGLE_APP_ID)!;
    expect(sentRow.body).toBe("웹에서 보낸 앱 글");
    expect("sentVia" in sentRow).toBe(false);

    // 6) 스레드 답글 목록(GET …/replies): 웹 ThreadPanel이 직접 소비하는 Message[]에서 sentVia 유지.
    const replies = await fetchThreadReplies(WS, CH, DEV_LIST_ID);
    expect(replies.messages).toHaveLength(2);
    expect(replies.messages[0].sentVia).toBe(rawDevReply.sentVia);
    expect("sentVia" in replies.messages[1]).toBe(false);
    expect(replies.messages[1].body).toBe(rawLegacyReply.body);
  });
});
