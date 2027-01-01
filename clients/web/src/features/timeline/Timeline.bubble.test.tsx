// @vitest-environment jsdom
// 웹 말풍선의 배선: 배치 값(말풍선 기본 · 줄 보기) · DM과 채널 · 여러 사람 DM의 이름 · 보내는 중 줄을 진짜 `Timeline` · `MessageRow`로 잰다(가상 목록 · 두 대화상자만 가짜).

import { readFileSync } from "node:fs";
import { clearTyping, recordTyping, resetTyping, sweepTyping } from "../chat/typingStore";
import { DayDivider } from "./MessageRow";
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
import { resetSendArriveLedger } from "./sendArrive";

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: { computeItemKey: (index: number, item: { key: string }) => string; data: { key: string }[]; itemContent: (index: number, item: { key: string }) => ReactElement },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement("div", null, props.data.map((item, index) => createElement("div", { key: props.computeItemKey(index, item) }, props.itemContent(index, item))));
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
  resetTyping();
  vi.useRealTimers();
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

function show(layout: MessageLayout | undefined, channelKind: "dm" | "public", dmGroup: DmGroupFacts | null = null, pending?: PendingMessage[], extra: Record<string, unknown> = {}, reuse = false): HTMLElement {
  if (!reuse || !host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const timeline = createElement(Timeline, {
    messages: MESSAGES, directory: makeDirectory([person(ME, "나"), person(PEER, "상대")]), status: "ready", reachedStart: true, channelKind, dmGroup, pending, ...(layout ? { messageLayout: layout } : {}), ...extra,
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
    // 대화의 첫 소개 · 날짜 · 시스템 줄도 말풍선과 같은 칸(판 전체)에 선다(#6937 검수 M5 · #8126).
    expect(Array.from(el.querySelectorAll(".bubble-lane > [data-testid]"), (row) => row.getAttribute("data-testid"))).toEqual(["message-channel-intro", "day-divider", "system-line"]);
  });

  it("글이 오기 전의 뼈대도 글이 설 칸에 선다. 줄 보기의 뼈대는 판 전체다 (#8126)", () => {
    const bars = (layout: MessageLayout | undefined) => {
      const el = show(layout, "public", null, undefined, { messages: [], status: "loading", reachedStart: false });
      const found = el.querySelector("[data-skel=\"bars\"]");
      expect(found).not.toBeNull();
      const inLane = found?.classList.contains("bubble-lane");
      act(() => root?.unmount());
      el.remove();
      return inLane;
    };
    expect(bars(undefined)).toBe(true);
    expect(bars("row")).toBe(false);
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

// 내 글 등장(ADR-0189 증보 8 S-3, #7006)의 배선: 보내는 중 줄이 스스로 시작하고, 확정된 줄은 이 화면의 메아리(`echoPins`)였을 때만 이어 받는다.
describe("내 글 등장 배선 (S-3, #7006)", () => {
  const NOW = BASE_MS + 10_000;
  const echo = (createdAtMs: number): PendingMessage => ({ clientMsgId: "c-arrive", channelId: CH, authorMemberId: ME, body: "방금", createdAtMs, sinceSeq: 4, status: "sending" });
  const pendingRow = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-testid=\"timeline-pending\"]");
  const confirmed = text(5, ME, { body: "방금" });
  const lastRow = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>("[data-testid=\"timeline-message\"]")).at(-1);
  afterEach(() => {
    vi.useRealTimers();
    resetSendArriveLedger();
  });

  it("방금 보낸 내 말풍선은 등장 표지를 달고, 몸통은 줄의 바로 아래 자식이며 그 안에 말풍선이 있다", () => {
    vi.useFakeTimers({ now: NOW });
    const row = pendingRow(show(undefined, "dm", null, [echo(NOW)]));
    expect(row?.hasAttribute("data-send-arrive")).toBe(true);
    expect(row?.querySelector(":scope > [data-row-body] .bubble-shape")).not.toBeNull();
  });

  it("줄 보기 · 보낸 지 1초가 지나 처음 그려진 글은 달지 않는다", () => {
    vi.useFakeTimers({ now: NOW });
    expect(pendingRow(show("row", "dm", null, [echo(NOW)]))?.hasAttribute("data-send-arrive")).toBe(false);
    act(() => root?.unmount());
    expect(pendingRow(show(undefined, "dm", null, [{ ...echo(NOW - 1_001), clientMsgId: "c-late" }]))?.hasAttribute("data-send-arrive")).toBe(false);
  });

  it("메아리가 오름 도중 확정되면 확정된 줄이 남은 만큼을 이어 받고, 이 화면의 메아리가 아니었으면 아무것도 달지 않는다", () => {
    vi.useFakeTimers({ now: NOW });
    show(undefined, "dm", null, [echo(NOW)]);
    act(() => vi.advanceTimersByTime(100));
    act(() => root?.unmount());
    const pins = new Map([[confirmed.id.toLowerCase(), { atMs: NOW, clientMsgId: "c-arrive" }]]);
    const row = lastRow(show(undefined, "dm", null, [], { messages: [...MESSAGES, confirmed], echoPins: pins }));
    expect(row?.hasAttribute("data-send-arrive")).toBe(true);
    expect(row?.style.getPropertyValue("--send-arrive-delay")).toBe(`${-100}ms`);
    expect(row?.querySelector(":scope > [data-row-body] .bubble-shape")).not.toBeNull();
    act(() => root?.unmount());
    expect(lastRow(show(undefined, "dm", null, [], { messages: [...MESSAGES, confirmed] }))?.hasAttribute("data-send-arrive")).toBe(false);
  });
});

describe("다음 글 자리", () => {
  const SECOND = PEER.replace(/1$/, "2");
  const THIRD = PEER.replace(/1$/, "3");
  const FOURTH = PEER.replace(/1$/, "4");
  const directory = makeDirectory([person(ME, "나"), person(PEER, "윤서"), person(SECOND, "가람"), person(THIRD, "지후"), person(FOURTH, "서진")]);
  const now = BASE_MS + 6_000;
  const type = (member = PEER, ts = now) => act(() => recordTyping({
    type: "ephemeral.typing", v: 1, ts,
    payload: { workspace_id: WS, channel_id: CH, member_id: member, expires_at: ts + 6_000 },
  }, now));
  const draw = (messages: Message[], layout: MessageLayout = "bubble") =>
    show(layout, "public", null, undefined, { messages, directory }, true);
  const typing = '[data-testid="typing-row"]';
  const post = text(7, PEER);

  it.each(["row", "bubble"] as const)("날짜는 두 곳에 같은 글자만 선다 (%s)", layout => {
    const el = draw(MESSAGES, layout);
    const inline = el.querySelector('[data-testid="day-divider"]')!;
    const box = document.createElement("div");
    const overlay = createRoot(box);
    act(() => overlay.render(<LocaleProvider locale={ko}><DayDivider atMs={MESSAGES[0].createdAtMs} nowMs={Date.now()} floating /></LocaleProvider>));
    const floating = box.firstElementChild!;
    expect(inline.textContent).toBe(floating.textContent);
    for (const date of [inline, floating]) {
      expect(date.className).toContain("text-meta font-medium text-ink-muted");
      expect(date.querySelector("[data-divider-rule]")).toBeNull();
      expect(date.className).not.toMatch(/border|bg-|glass/);
    }
    act(() => overlay.unmount());
  });

  it.each([["bubble", ME], ["bubble", PEER], ["row", ME], ["row", PEER]] as const)(
    "같은 열쇠로 한 줄 글을 받아 0px (%s, 직전 %s)", (layout, author) => {
      vi.useFakeTimers({ now });
      const messages = [text(5, author)];
      const el = draw(messages, layout);
      type(PEER.toUpperCase());
      const slot = el.querySelector("[data-typing-slot]")!;
      const dots = slot.querySelector(".typing-dots")!;
      expect(dots.querySelectorAll("[data-human] > span")).toHaveLength(3);
      const row = slot.firstElementChild!;
      const shape = row.getAttribute("data-bubble-shape");
      if (layout === "bubble") {
        expect(shape).toBe(author === PEER ? "last" : "single");
        expect(slot.querySelector(".bubble-name") === null).toBe(author === PEER);
        expect(el.querySelectorAll('[data-testid="bubble-avatar"]')).toHaveLength(1);
      } else expect(slot.querySelector(".bubble-shape")).toBeNull();
      const live = el.querySelector('[data-testid="typing-announcement"]')!;
      expect(live.textContent).toBe("윤서 님이 작성 중");
      const changed = vi.fn();
      const observer = new MutationObserver(changed);
      observer.observe(live, { childList: true, characterData: true, subtree: true });
      type(PEER, now + 10);
      expect(observer.takeRecords()).toHaveLength(0);
      observer.disconnect();
      act(() => clearTyping(CH, PEER, post.createdAtMs));
      draw([...messages, post], layout);
      expect(el.querySelector('[data-seq="7"]')?.closest("[data-typing-slot]")).toBe(slot);
      expect(slot.hasAttribute("data-typing-grow")).toBe(true);
      expect(el.querySelector(typing)).toBeNull();
      expect(live.textContent).toBe("");
      const message = slot.querySelector('[data-seq="7"]')!;
      expect(message.getAttribute("data-bubble-shape")).toBe(shape);
      const paragraph = message.querySelector("p")!;
      for (const part of [paragraph, dots]) expect(part.className).toContain("text-body leading-relaxed");
      // 같은 본문 글꼴에서 점 상자가 차지하는 줄 수. 실제 이동은 두 엔진 시험에서 따로 잰다.
      const css = readFileSync("src/design/styles/bubbles.css", "utf8");
      expect(css).toMatch(/\.typing-dots\s*\{\s*block-size: 1lh;/);
      type(PEER, now + 20);
      expect(el.querySelector(typing)).toBeNull();
    }
  );

  it("다른 기기의 나와 명부 밖은 빼고 둘은 따로, 셋은 한 칸, 내 글은 위에 둔다", () => {
    vi.useFakeTimers({ now });
    const el = draw(MESSAGES);
    type(ME);
    type("unknown");
    expect(el.querySelector(typing)).toBeNull();
    type();
    type(SECOND, now + 1);
    expect(el.querySelectorAll(typing)).toHaveLength(2);
    draw([...MESSAGES, text(6, ME)]);
    expect(el.querySelector('[data-seq="6"]')!.compareDocumentPosition(el.querySelector(typing)!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    type(THIRD, now + 2);
    expect(el.querySelectorAll(typing)).toHaveLength(1);
    expect(el.querySelector(typing)?.textContent).toContain("외 2명이 작성 중");
    draw([...MESSAGES, text(6, ME), post]);
    expect(el.querySelectorAll(typing)).toHaveLength(2);
    expect(el.querySelector('[data-seq="7"]')?.closest("[data-typing-grow]")).toBeTruthy();
  });

  it.each([SECOND, FOURTH])("넷 중 %s가 먼저 보내면 기존 요약 칸과 남은 세 사람의 칸이 갈린다", first => {
    vi.useFakeTimers({ now });
    const el = draw(MESSAGES);
    [PEER, SECOND, THIRD, FOURTH].forEach((id, i) => type(id, now + i));
    const summary = el.querySelector("[data-typing-slot]");
    draw([...MESSAGES, text(7, first)]);
    expect(el.querySelector('[data-seq="7"]')?.closest("[data-typing-slot]")).toBe(summary);
    const next = el.querySelector(typing)?.closest("[data-typing-slot]");
    expect(next).toBeTruthy();
    expect(next).not.toBe(summary);
    draw([...MESSAGES, text(7, first), text(8, THIRD)]);
    expect(el.querySelector('[data-seq="8"]')?.closest("[data-typing-slot]")).toBe(next);
    expect(el.querySelectorAll(typing)).toHaveLength(2);
  });

  it("어제 이후 첫 글은 점과 함께 오늘 날짜가 서고 도착할 때 같은 날짜를 쓴다", () => {
    vi.useFakeTimers({ now });
    const yesterday = [text(1, ME, { createdAtMs: now - 86400000 })];
    const el = draw(yesterday);
    type();
    const dates = () => el.querySelectorAll('[data-testid="day-divider"]');
    expect(dates()).toHaveLength(2);
    const today = dates()[1];
    draw([...yesterday, post]);
    expect(dates()[1]).toBe(today);
  });

  it("먼저 온 글 뒤의 늦은 신호는 무시하고 새 입력은 마지막 신호 만료 후 420 동안 두고 접는다", () => {
    vi.useFakeTimers({ now });
    const el = draw([...MESSAGES, post]);
    type();
    expect(el.querySelector(typing)).toBeNull();
    type(PEER, now + 2000);
    expect(el.querySelector(typing)).toBeTruthy();
    act(() => sweepTyping(now + 8000));
    act(() => vi.advanceTimersByTime(419));
    expect(el.querySelector(typing)).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(el.querySelector(typing)?.hasAttribute("data-typing-closing")).toBe(true);
    act(() => vi.advanceTimersByTime(150));
    expect(el.querySelector(typing)).toBeNull();
  });
});

it("동작 줄이기에서는 점이 멈추고 머문 뒤 바로 사라진다", () => {
  vi.useFakeTimers({ now: BASE_MS });
  const original = window.matchMedia;
  window.matchMedia = media => ({ ...original(media), matches: media.includes("prefers-reduced-motion") });
  try {
    const el = show("bubble", "public", null, undefined, { messages: [], typingChannelId: CH });
    act(() => recordTyping({ type: "ephemeral.typing", v: 1, ts: BASE_MS,
      payload: { workspace_id: WS, channel_id: CH, member_id: PEER, expires_at: BASE_MS + 6000 } }));
    expect(el.querySelector('[data-testid="typing-row"] [data-motion="still"]')).toBeTruthy();
    act(() => clearTyping(CH, PEER));
    act(() => vi.advanceTimersByTime(420));
    expect(el.querySelector("[data-typing-slot]")).toBeNull();
  } finally {
    window.matchMedia = original;
  }
});
