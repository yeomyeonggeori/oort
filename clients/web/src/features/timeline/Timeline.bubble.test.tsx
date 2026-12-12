// @vitest-environment jsdom
// 웹 말풍선의 배선: 배치 값(말풍선 기본 · 줄 보기) · DM과 채널 · 여러 사람 DM의 이름 · 보내는 중 줄을 진짜 `Timeline` · `MessageRow`로 잰다(가상 목록 · 두 대화상자만 가짜).

import { act, createElement, forwardRef, useImperativeHandle, type ReactElement, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory, type DmGroupFacts } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { messageLayoutOf, type MessageLayout } from "./bubbleRows";
import { Timeline } from "./Timeline";

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: { data: { key: string }[]; itemContent: (index: number, item: { key: string }) => ReactElement },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement("div", null, props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item))));
  }),
}));
vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "0199cccc-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-0000000001ff";
const PEER = "00000000-0000-7000-8000-0000000000a1";
const BASE_MS = 1_700_000_000_000;
let root: Root | null = null;
let host: HTMLElement | null = null;
const ko = await koreanLocale();

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener: () => undefined, removeEventListener: () => undefined }));
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const person = (id: string, name: string): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName: name, handle: name, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1,
});
const session: SessionContextValue = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "나", handle: "me" }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};
const text = (seq: number, author: string, over: Partial<Message> = {}): Message => ({
  id: `0199eeee-0000-7000-8000-${String(seq).padStart(12, "0")}`, channelId: CH, seq, hlcTs: seq, hlcCount: 0, authorMemberId: author, type: "text", body: `메시지 ${seq}`, state: "sent", createdAtMs: BASE_MS + seq * 1_000, ...over,
});
const MESSAGES = [
  text(1, PEER),
  text(2, PEER, { type: "system", body: "사람이 실행을 중단했어요.", props: { kind: "agent_run_cancelled" } }),
  text(3, PEER),
  text(4, ME),
];

function show(layout: MessageLayout | undefined, channelKind: "dm" | "public", dmGroup: DmGroupFacts | null = null, pending?: PendingMessage[]): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const timeline = createElement(Timeline, {
    messages: MESSAGES, directory: makeDirectory([person(ME, "나"), person(PEER, "상대")]), status: "ready", reachedStart: true, channelKind, dmGroup, pending, ...(layout ? { messageLayout: layout } : {}),
    actions: { myMemberId: ME, onToggleReaction: vi.fn(), onTogglePin: vi.fn(), onEditMessage: vi.fn(), onDeleteMessage: vi.fn() },
  });
  act(() => root?.render(createElement(SessionProvider, { value: session }, createElement(OpenMemberProfileContext.Provider, { value: () => undefined },
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(LocaleProvider, { locale: ko, children: timeline }))))));
  return host;
}
const sides = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>("[data-testid=\"timeline-message\"]"), (row) => row.dataset.bubbleSide ?? "line");

describe("웹 말풍선 배선 — 말풍선 기본 · 줄 보기 · DM과 채널", () => {
  it("개인 설정이 줄 보기(layout row)면 DM도 줄 꼴 그대로다", () => {
    expect(messageLayoutOf({ layout: "row" })).toBe("row");
    expect(messageLayoutOf(undefined)).toBe("bubble");
    const el = show(messageLayoutOf({ layout: "row" }), "dm");
    expect(sides(el)).toEqual(["line", "line", "line"]);
    expect(el.querySelector("[data-testid=\"bubble-line\"]")).toBeNull();
    expect(el.querySelector(".bubble-lane")).toBeNull();
  });

  it("배치 값을 넘기지 않아도(기본) DM의 글 줄만 말풍선이고, 시스템 줄은 말풍선이 아니며 줄 꼴 사진 · 머리가 없다", () => {
    const el = show(undefined, "dm");
    expect(sides(el)).toEqual(["other", "other", "mine"]);
    expect(el.querySelectorAll("[data-testid=\"bubble-line\"]")).toHaveLength(3);
    expect(el.querySelector("[data-testid=\"timeline-message\"] [data-testid=\"row-avatar\"]")).toBeNull();
    expect(el.querySelector("[data-testid=\"bubble-name\"]")).toBeNull();
    // 날짜 · 시스템 줄도 말풍선과 같은 가운데 칸(최대 720)에 선다(#6937 검수 M5).
    expect(Array.from(el.querySelectorAll(".bubble-lane > [data-testid]"), (row) => row.getAttribute("data-testid"))).toEqual(["day-divider", "system-line"]);
  });

  it("켜면 채널도 말풍선이고, 받은 묶음의 첫 말풍선 위에 이름을 둔다 (시안 D-3b)", () => {
    const el = show("bubble", "public");
    expect(sides(el)).toEqual(["other", "other", "mine"]);
    expect(Array.from(el.querySelectorAll("[data-testid=\"bubble-name\"]"), (name) => name.textContent)).toEqual(["상대", "상대"]);
  });

  it("여러 사람 DM은 받은 묶음의 첫 말풍선 위에 이름을 둔다", () => {
    const el = show("bubble", "dm", { count: 3, agentCount: 0 } as DmGroupFacts);
    expect(Array.from(el.querySelectorAll("[data-testid=\"bubble-name\"]"), (name) => name.textContent)).toEqual(["상대", "상대"]);
  });

  it("보내는 중 줄도 내 말풍선이고, 시계는 말풍선 옆 칸(말풍선 밖)에 선다 (#6966)", () => {
    vi.useFakeTimers({ now: BASE_MS + 10_000 });
    const el = show(undefined, "dm", null, [{ clientMsgId: "c-1", channelId: CH, authorMemberId: ME, body: "보내는 중", createdAtMs: BASE_MS + 5_000, sinceSeq: 4, status: "sending" }]);
    vi.useRealTimers();
    const row = el.querySelector("[data-testid=\"timeline-pending\"]");
    expect(row?.getAttribute("data-bubble-side")).toBe("mine");
    expect(row?.querySelector("[data-testid=\"bubble-shape\"]")?.textContent).toContain("보내는 중");
    expect(row?.querySelector(".bubble-send-slot [data-testid=\"pending-mark\"]")).not.toBeNull();
    expect(row?.querySelector(".bubble-shape [data-testid=\"pending-mark\"]")).toBeNull();
  });
});
