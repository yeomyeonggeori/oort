// @vitest-environment jsdom
// #5757 · #5763: 웹 `useTimeline` 이 실제 코어 `fetchMessages` 와 실제 서버 응답 모양
// (글이 든 쪽은 마지막 글 쪽도 `nextBefore: 숫자`, 더 옛 글이 없는 빈 쪽만 `nextBefore: null`)으로
// 「대화 끝」을 정확히 한 번만 세우고, 그 뒤에는 `loadOlder` · `retryOlder` 로 옛 쪽을 다시 읽지 않는다.
// `@momo/core/lib/api` 를 목으로 바꾸지 않는다 — 코어 수리를 되돌리면 이 시험이 빨개져야 한다.

import { act, createElement, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import type { RealtimeHandle } from "@/lib/realtime";
import { useTimeline, type UseTimelineResult } from "./useTimeline";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-0000000001aa";

const out: { t: UseTimelineResult | null; reachedTransitions: boolean[] } = {
  t: null,
  reachedTransitions: [],
};

function Probe(): ReactElement {
  const timeline = useTimeline(null as unknown as RealtimeHandle, WS, CH, ME);
  useEffect(() => {
    out.t = timeline;
    const prev = out.reachedTransitions[out.reachedTransitions.length - 1];
    if (prev !== timeline.reachedStart) out.reachedTransitions.push(timeline.reachedStart);
  });
  return createElement("div");
}

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (q: string) => ({
        matches: false,
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
  }
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  out.t = null;
  out.reachedTransitions = [];
  vi.unstubAllGlobals();
  resetCoreHost();
  localStorage.clear();
});

function row(seq: number): Message {
  return {
    id: `0199cccc-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    channelId: CH,
    seq,
    hlcTs: 1_700_000_000_000 + seq * 1_000,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: "text",
    body: `줄 ${seq}`,
    state: "sent",
    createdAtMs: 1_700_000_000_000 + seq * 1_000,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** 실제 서버처럼 글이 든 쪽에는 가장 작은 `seq` 를 `nextBefore` 숫자로, 빈 쪽에만 `nextBefore: null` 을 준다. */
function installRealShapeServer(allSeqs: number[], pageSize: number): { beforeParams: string[] } {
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

  const sortedAsc = [...allSeqs].sort((a, b) => a - b);
  const beforeParams: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith("/reactions")) return jsonResponse({ reactions: [] });
      if (url.pathname.endsWith("/pins")) return jsonResponse({ pins: [] });
      if (url.pathname.endsWith("/unfurls")) return jsonResponse({ unfurls: [] });
      if (url.pathname.endsWith("/messages")) {
        if (url.searchParams.has("after")) return jsonResponse({ messages: [], nextBefore: null });
        const before = url.searchParams.get("before");
        if (before !== null) beforeParams.push(before);
        const pool = before === null ? sortedAsc : sortedAsc.filter((seq) => seq < Number(before));
        const sliceDesc = pool.slice(-pageSize).reverse();
        const messages = sliceDesc.map(row);
        const nextBefore = sliceDesc.length > 0 ? sliceDesc[sliceDesc.length - 1] : null;
        return jsonResponse({ messages, nextBefore });
      }
      return jsonResponse({});
    })
  );

  return { beforeParams };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(Probe));
  });
  await flush();
  expect(out.t?.status).toBe("ready");
}

const timeline = () => {
  if (!out.t) throw new Error("hook not mounted");
  return out.t;
};

describe("useTimeline · 실제 서버 모양의 대화 끝 판정 (#5763)", () => {
  it("쪽 나눔 뒤 빈 쪽(nextBefore: null)에서 끝이 한 번만 서고, 그 뒤 옛 쪽을 다시 읽지 않는다", async () => {
    const { beforeParams } = installRealShapeServer([1, 2, 3, 4, 5, 6], 3);
    await mount();

    // 첫 쪽(4..6)은 `nextBefore: 4` — 아직 끝이 아니다.
    expect(timeline().state.messages.map((m) => m.seq)).toEqual([4, 5, 6]);
    expect(timeline().reachedStart).toBe(false);

    // 둘째 쪽(1..3)도 실제 서버처럼 마지막 글 쪽에 `nextBefore: 1` 숫자를 준다 — 아직 끝이 아니다.
    await act(async () => {
      await timeline().loadOlder();
    });
    expect(timeline().state.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(timeline().reachedStart).toBe(false);
    expect(beforeParams).toEqual(["4"]);

    // 셋째 읽기(`before=1`)가 빈 쪽 + `nextBefore: null` — 여기서 끝이 한 번만 선다.
    await act(async () => {
      await timeline().loadOlder();
    });
    expect(timeline().reachedStart).toBe(true);
    expect(beforeParams).toEqual(["4", "1"]);
    expect(out.reachedTransitions).toEqual([false, true]);

    // 끝이 선 뒤에는 `loadOlder` · `retryOlder` 모두 옛 쪽을 다시 읽지 않는다.
    await act(async () => {
      await timeline().loadOlder();
      timeline().retryOlder();
      await Promise.resolve();
    });
    expect(timeline().reachedStart).toBe(true);
    expect(beforeParams).toEqual(["4", "1"]);
    expect(out.reachedTransitions).toEqual([false, true]);
  });

  it("빈 대화의 머리 읽기(messages: [], nextBefore: null)는 곧장 끝이 서고 옛 쪽을 읽지 않는다", async () => {
    const { beforeParams } = installRealShapeServer([], 3);
    await mount();

    expect(timeline().state.messages).toEqual([]);
    expect(timeline().reachedStart).toBe(true);
    expect(out.reachedTransitions.filter(Boolean)).toHaveLength(1);

    await act(async () => {
      await timeline().loadOlder();
      timeline().retryOlder();
      await Promise.resolve();
    });
    expect(beforeParams).toEqual([]);
  });
});
