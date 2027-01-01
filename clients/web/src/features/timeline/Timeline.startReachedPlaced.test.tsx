// @vitest-environment jsdom

import { act, createElement, forwardRef, useEffect, useImperativeHandle, type ReactElement, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { Timeline, type TimelineJump } from "./Timeline";
import { REVEAL_FAILSAFE_MS } from "./entryReveal";

// =============================================================================
// 진입 자리 잡기(`data-placed`) 전에는 맨 위 닿음으로 옛 쪽을 읽지 않는다 (#7347).
//
// 맨 위 닿음은 두 길로 나간다 — 가상 목록의 `startReached` 와 `Timeline` 의 닿음 확인(`atTopStateChange` 뒤 200ms). 둘 다 자리 잡기
// 전이면 미루고, 안전판(`REVEAL_FAILSAFE_MS`)이 자리 잡은 뒤에도 맨 위면 한 번 읽는다. 자리 잡기는 `ResizeObserver` 스텁으로 붙이지 않게 막아
// 안전판이 세게 한다. 진짜 엔진의 진입은 `Timeline.olderRetry.browser.test.ts` 가 잰다.
// =============================================================================

const virtuoso = vi.hoisted(() => ({
  startReached: null as (() => void) | null,
  atTopStateChange: null as ((top: boolean) => void) | null,
  atBottomStateChange: null as ((bottom: boolean) => void) | null,
  /** 참이면 상자를 아직 넘기지 않는다(부르면 넘긴다) — 바쁜 WebKit 에서 닿음이 상자보다 먼저 온 때(#8183). */
  holdScroller: false,
  giveScroller: null as (() => void) | null,
}));
vi.mock("./scrollHold", () => ({
  holdScrollPosition: () => ({ expectBottom: vi.fn(), stop: vi.fn() }),
  virtualListHold: () => ({}),
}));
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      data: { kind: string; key: string }[];
      itemContent: (index: number, item: { kind: string; key: string }) => ReactElement;
      startReached?: () => void;
      atTopStateChange?: (top: boolean) => void;
      atBottomStateChange?: (bottom: boolean) => void;
      scrollerRef?: (node: HTMLElement | Window | null) => void;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    virtuoso.startReached = props.startReached ?? null;
    virtuoso.atTopStateChange = props.atTopStateChange ?? null;
    virtuoso.atBottomStateChange = props.atBottomStateChange ?? null;
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    const scrollerRef = props.scrollerRef;
    useEffect(() => {
      const node = document.querySelector("[data-testid='timeline-virtuoso']");
      const give = () => scrollerRef?.(node instanceof HTMLElement ? node : null);
      if (virtuoso.holdScroller) virtuoso.giveScroller = give;
      else give();
      return () => scrollerRef?.(null);
    }, [scrollerRef]);
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item)))
    );
  }),
}));
vi.mock("./MessageRow", () => ({
  DayDivider: () => createElement("div"),
  RecoveryDivider: () => createElement("div"),
  UnreadDivider: () => createElement("div"),
  MessageRow: ({ message }: { message: { seq: number } }) => createElement("div", { "data-seq": message.seq }),
}));

const OTHER = "00000000-0000-7000-8000-000000000101";
const CHANNEL = "0199cccc-0000-7000-8000-000000000201";
const BASE = Date.now() - 3_600_000;

const message = (seq: number): Message => ({
  id: `0199cccc-0000-7000-8000-${String(seq).padStart(12, "0")}`,
  channelId: CHANNEL,
  seq,
  authorMemberId: OTHER,
  body: `메시지 ${seq}`,
  type: "text",
  state: "sent",
  createdAtMs: BASE + seq * 1_000,
  hlcTs: BASE + seq * 1_000,
  hlcCount: 0,
});

let root: Root | null = null;
let host: HTMLElement | null = null;
const onStartReached = vi.fn();
const jump: { current: TimelineJump | null } = { current: null };

const scroller = () => {
  const node = document.querySelector("[data-testid='timeline-virtuoso']");
  if (!(node instanceof HTMLElement)) throw new Error("스크롤 상자가 없다");
  return node;
};
const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

/** 대화의 줄(`seqs`). 다른 번호의 줄은 다른 대화다. */
function conversation(seqs: number[]) {
  return createElement(Timeline, {
    messages: seqs.map(message),
    directory: makeDirectory([]),
    status: "ready",
    lastReadSeq: seqs.at(-1) ?? null,
    unreadCount: 0,
    pending: [],
    onStartReached,
    jumpHandleRef: jump,
    actions: {
      myMemberId: "00000000-0000-7000-8000-0000000001ff",
      onToggleReaction: () => undefined,
      onTogglePin: () => undefined,
      onEditMessage: async () => undefined,
      onDeleteMessage: async () => undefined,
    },
  });
}

/** 새 목록은 붙자마자, React 가 다시 그리기 전에 「바닥이 아니다」를 알린다. 부모의 효과는 `Timeline` 의 효과 뒤에 같은 묶음으로 돈다. */
function SaysNotAtBottom({ when, children }: { when: number; children: ReactNode }) {
  useEffect(() => {
    if (when > 0) virtuoso.atBottomStateChange?.(false);
  }, [when]);
  return children;
}

/** 대화 하나를 세운다. */
function mount() {
  root = createRoot(host as HTMLElement);
  act(() => root?.render(createElement(SaysNotAtBottom, { when: 0, children: conversation([1, 2, 3, 4]) })));
}
/** 다른 대화로 바꾼다. */
const switchConversation = () => act(() => root?.render(createElement(SaysNotAtBottom, { when: 1, children: conversation([101, 102, 103, 104]) })));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
  onStartReached.mockReset();
  virtuoso.startReached = null;
  virtuoso.atTopStateChange = null;
  virtuoso.holdScroller = false;
  virtuoso.giveScroller = null;
  // 아무 일도 안 하는 관찰자: 줄이 바닥에 붙었다는 알림이 오지 않아 `data-placed` 는 안전판이 세운다.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
  );
  host = document.createElement("div");
  document.body.append(host);
  mount();
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("진입 자리 잡기 전의 맨 위 닿음은 옛 쪽을 읽지 않는다 (#7347)", () => {
  it("전제: 자리 잡기 전에는 `data-placed` 가 없고, 안전판 뒤에 선다", () => {
    expect(scroller().hasAttribute("data-placed")).toBe(false);
    advance(REVEAL_FAILSAFE_MS + 50);
    expect(scroller().hasAttribute("data-placed")).toBe(true);
  });

  it("`startReached` 길: 자리 잡기 전에는 읽지 않고, 자리 잡은 뒤에도 맨 위면 한 번 읽는다", () => {
    act(() => virtuoso.startReached?.());
    advance(300);
    expect(scroller().hasAttribute("data-placed")).toBe(false);
    expect(onStartReached).not.toHaveBeenCalled();
    advance(REVEAL_FAILSAFE_MS + 400);
    expect(scroller().hasAttribute("data-placed")).toBe(true);
    expect(onStartReached).toHaveBeenCalledTimes(1);
  });

  it("닿음 확인 길: `atTopStateChange(true)` 뒤 닿음 확인 대기가 지나도 자리 잡기 전에는 읽지 않고, 뒤에 한 번 읽는다", () => {
    act(() => virtuoso.atTopStateChange?.(true));
    advance(450);
    expect(scroller().hasAttribute("data-placed")).toBe(false);
    expect(onStartReached).not.toHaveBeenCalled();
    advance(REVEAL_FAILSAFE_MS + 400);
    expect(onStartReached).toHaveBeenCalledTimes(1);
  });

  it("자리 잡기 전에 바닥으로 내려가면(맨 위가 아님) 자리 잡은 뒤에도 읽지 않는다", () => {
    act(() => virtuoso.startReached?.());
    act(() => virtuoso.atTopStateChange?.(false));
    scroller().scrollTop = 500;
    advance(REVEAL_FAILSAFE_MS + 800);
    expect(scroller().hasAttribute("data-placed")).toBe(true);
    expect(onStartReached).not.toHaveBeenCalled();
  });

  it("자리 잡은 뒤의 `startReached` 는 바로 읽는다", () => {
    advance(REVEAL_FAILSAFE_MS + 50);
    act(() => virtuoso.startReached?.());
    expect(onStartReached).toHaveBeenCalledTimes(1);
  });

  it("들어가는 중에는 「최신 메시지로 이동」을 세우지 않는다. 다 들어온 뒤에도 바닥이 아니면 선다 (#8126)", () => {
    const pill = () => document.querySelector("[data-testid='jump-latest']");
    act(() => virtuoso.atBottomStateChange?.(false));
    advance(REVEAL_FAILSAFE_MS);
    expect(pill()).toBeNull();
    advance(1_500);
    expect(pill()).not.toBeNull();
  });

  it("이미 바닥이면 목록의 알림이 늦어도 「최신 메시지로 이동」을 세우지 않는다. 위로 올라가면 선다 (#8126)", () => {
    const pill = () => document.querySelector("[data-testid='jump-latest']");
    act(() => virtuoso.atBottomStateChange?.(false));
    Object.defineProperties(scroller(), { scrollHeight: { value: 2_400 }, clientHeight: { value: 800 } });
    scroller().scrollTop = 1_600;
    advance(REVEAL_FAILSAFE_MS + 1_500);
    expect(pill()).toBeNull();
    scroller().scrollTop = 500;
    advance(300);
    expect(pill()).not.toBeNull();
  });

  it("앞 대화에 선 「최신 메시지로 이동」은 새 대화로 넘어오지 않는다 (#8126)", () => {
    const pill = () => document.querySelector("[data-testid='jump-latest']");
    act(() => virtuoso.atBottomStateChange?.(false));
    advance(REVEAL_FAILSAFE_MS + 1_500);
    expect(pill()).not.toBeNull();
    switchConversation();
    expect(pill()).toBeNull();
    advance(REVEAL_FAILSAFE_MS);
    expect(pill()).toBeNull();
    // 들어온 뒤에도 바닥이 아니면 이 대화의 알약이 선다.
    advance(1_500);
    expect(pill()).not.toBeNull();
  });

  it("한 화면에 다 들어오는 대화에는 「최신 메시지로 이동」을 세우지 않는다. 넘치게 자라면 선다 (#8126)", () => {
    const pill = () => document.querySelector("[data-testid='jump-latest']");
    act(() => virtuoso.atBottomStateChange?.(false));
    let height = 800;
    Object.defineProperties(scroller(), { scrollHeight: { get: () => height }, clientHeight: { value: 800 } });
    advance(REVEAL_FAILSAFE_MS + 1_500);
    expect(pill()).toBeNull();
    height = 1_600;
    advance(300);
    expect(pill()).not.toBeNull();
  });

  describe("상자를 아직 모를 때도 진입 중이다 (#8183)", () => {
    beforeEach(() => {
      act(() => root?.unmount());
      virtuoso.holdScroller = true;
      mount();
    });

    it("상자보다 먼저 온 `startReached` 는 읽지 않고, 상자가 와서 자리 잡은 뒤에도 맨 위면 한 번 읽는다", () => {
      act(() => virtuoso.startReached?.());
      advance(500);
      expect(onStartReached).not.toHaveBeenCalled();
      act(() => virtuoso.giveScroller?.());
      advance(REVEAL_FAILSAFE_MS + 400);
      expect(onStartReached).toHaveBeenCalledTimes(1);
    });

    it("상자를 받은 뒤 React가 다시 그리기 전에 마지막 줄이 바닥에 닿아도 바로 보인다 (#8448)", () => {
      const node = scroller();
      Object.defineProperties(node, { clientHeight: { value: 800 }, scrollHeight: { value: 2400 } });
      node.lastElementChild!.setAttribute("data-index", String(node.childElementCount - 1));
      node.scrollTop = 1600 - 51;
      act(() => {
        virtuoso.giveScroller?.();
        expect(node.hasAttribute("data-placed")).toBe(false);
        node.scrollTop = 1600;
        node.dispatchEvent(new Event("scroll"));
        expect(node.getAttribute("data-placed")).toBe("bottom");
      });
    });

    it("상자보다 먼저 온 「메시지로 이동」은 지킨다: 진입이 바닥으로 데려가지 않는다", () => {
      const node = scroller();
      Object.defineProperties(node, { clientHeight: { value: 800 }, scrollHeight: { value: 4000 } });
      expect(jump.current?.bringIntoView({ seq: 2 })).toBe(true);
      act(() => virtuoso.giveScroller?.());
      node.scrollTop = 700;
      advance(REVEAL_FAILSAFE_MS + 400);
      expect(node.getAttribute("data-placed")).toBe("jump");
      expect(node.scrollTop).toBe(700);
    });
  });
});
