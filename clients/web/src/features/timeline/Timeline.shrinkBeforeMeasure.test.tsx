// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { Timeline } from "./Timeline";

// =============================================================================
// 목록이 아직 재어지기 전에 줄이 줄어도 대화가 무너지지 않는다 (#8126).
//
// 못 보낸 글이 있는 대화를 떠났다가 곧바로 돌아오면 첫 렌더는 앞 방문의 줄 셋(소개 · 날짜 · 그 글), 다음 렌더는 둘(날짜 · 그 글)이다. 가상 목록은 칸을 재기 전이면
// 처음 받은 줄 수(`initialItemCount`)로 다시 그리는데, 새 `data` 를 새 줄 수보다 먼저 받아 없는 셋째 줄을 묻는다(react-virtuoso 4.18). 거기서 던지면 화면이 통째로
// 「이 화면을 열지 못했어요」가 된다: 느린 기계의 WebKit 에서 밤마다 났다. jsdom 은 칸을 재지 않으므로 늘 그 순간이다. 가상 목록은 진짜다.
// =============================================================================

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "0199cccc-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-0000000001ff";
const PENDING: PendingMessage[] = [
  { clientMsgId: "a", channelId: CH, authorMemberId: ME, body: "못 보낸 글", createdAtMs: 1_700_000_000_000, sinceSeq: 1, status: "failed" },
];

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

const session = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤", handle: "hayun" } },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
} as unknown as SessionContextValue;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function show(status: "loading" | "ready"): void {
  if (host === null) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const timeline = createElement(Timeline, { messages: [], directory: makeDirectory([]), status, reachedStart: status === "ready", pending: PENDING, channelKind: "public", channelName: "general" });
  act(() => root!.render(createElement(SessionProvider, { value: session }, createElement(QueryClientProvider, { client }, createElement(LocaleProvider, { locale: ko, children: timeline })))));
}
const rows = () => [...document.querySelectorAll('[data-testid="timeline-pending"]')].map((row) => row.getAttribute("data-client-msg-id"));

describe("목록이 재어지기 전에 줄이 줄어든다 (#8126)", () => {
  it("없는 줄을 물어도 던지지 않고, 못 보낸 글은 그대로 선다", () => {
    show("ready");
    expect(document.querySelector('[data-testid="message-channel-intro"]')).not.toBeNull();
    expect(rows()).toEqual(["a"]);
    show("loading");
    expect(document.querySelector('[data-testid="message-channel-intro"]')).toBeNull();
    expect(rows()).toEqual(["a"]);
    show("ready");
    expect(rows()).toEqual(["a"]);
  });
});
