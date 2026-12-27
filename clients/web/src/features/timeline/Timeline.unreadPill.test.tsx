// @vitest-environment jsdom

import {
  act,
  createElement,
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ReactElement,
  type Ref,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { Timeline } from "./Timeline";
import { unreadDividerIndexOf } from "./navigation";
import { buildTimelineItems } from "@momo/core/features/timeline/model";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

const FIRST = 1_000_000;

/**
 * 바닥을 떠난다(#5575): 「최신 메시지로 이동」은 떠난 상태가 `JUMP_LATEST_SHOW_DELAY_MS`(240, 사다리 standard) 이어져야 선다(늦춤). 그보다 넉넉히 실제로 기다린다.
 */
async function leaveBottom() {
  act(() => {
    virtuoso.atBottomStateChange?.(false);
  });
  await waitReal(320);
}

/** 실제 시간을 기다린다(React 가 그 사이의 타이머 갱신을 그리도록 act 안에서). */
async function waitReal(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

type RangeHandler = (range: { startIndex: number; endIndex: number }) => void;
type ScrollerHandler = (node: HTMLElement | Window | null) => void;

const virtuoso = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  rangeChanged: null as RangeHandler | null,
  atBottomStateChange: null as ((bottom: boolean) => void) | null,
  scrollerRef: null as ScrollerHandler | null,
  renderUnread: true,
  data: [] as { kind: string; key: string }[],
}));

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      data: { kind: string; key: string }[];
      itemContent: (index: number, item: { kind: string; key: string }) => ReactElement;
      rangeChanged?: RangeHandler;
      scrollerRef?: ScrollerHandler;
      atBottomStateChange?: (bottom: boolean) => void;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    virtuoso.rangeChanged = props.rangeChanged ?? null;
    virtuoso.atBottomStateChange = props.atBottomStateChange ?? null;
    virtuoso.scrollerRef = props.scrollerRef ?? null;
    virtuoso.data = props.data;
    useImperativeHandle(ref, () => ({
      scrollToIndex: (opts: unknown) => {
        virtuoso.scrollToIndex(opts);
        if (
          opts !== null &&
          typeof opts === "object" &&
          "done" in opts &&
          typeof opts.done === "function"
        ) {
          opts.done();
        }
      },
    }));
    const scrollerRef = props.scrollerRef;
    useEffect(() => {
      const root = document.querySelector("[data-testid='timeline-virtuoso']");
      scrollerRef?.(root instanceof HTMLElement ? root : null);
      return () => scrollerRef?.(null);
    }, [scrollerRef]);
    const rows = virtuoso.renderUnread
      ? props.data
      : props.data.filter((item) => item.kind !== "unread");
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      rows.map((item, index) =>
        createElement("div", { key: item.key }, props.itemContent(index, item))
      )
    );
  }),
}));

vi.mock("./MessageRow", () => ({
  DayDivider: () => createElement("div", { "data-testid": "day-divider" }),
  RecoveryDivider: () => createElement("div", { "data-testid": "recovery-divider" }),
  UnreadDivider: ({ count }: { count: number }) =>
    createElement("div", { "data-testid": "unread-divider" }, `새 메시지 ${count}개`),
  MessageRow: ({ message }: { message: { seq: number } }) =>
    createElement("div", {
      "data-testid": "timeline-message",
      "data-seq": message.seq,
      tabIndex: 0,
    }),
}));

type IoCallback = (entries: IntersectionObserverEntry[]) => void;
let ioCallback: IoCallback | null = null;
let reducedMotion = false;

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

const OTHER = "00000000-0000-7000-8000-000000000101";
const ME = "00000000-0000-7000-8000-0000000001ff";
const CHANNEL = "0199cccc-0000-7000-8000-000000000201";

function message(seq: number, authorMemberId: string = OTHER): Message {
  return {
    id: `0199cccc-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    channelId: CHANNEL,
    seq,
    authorMemberId,
    body: `메시지 ${seq}`,
    type: "text",
    state: "sent",
    createdAtMs: 1_700_000_000_000 + seq * 1_000,
    hlcTs: 1_700_000_000_000 + seq * 1_000,
    hlcCount: 0,
  };
}

const DIRECTORY = makeDirectory([]);
const koLocale = await koreanLocale();

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  virtuoso.scrollToIndex.mockReset();
  virtuoso.rangeChanged = null;
  virtuoso.scrollerRef = null;
  virtuoso.renderUnread = true;
  virtuoso.data = [];
  ioCallback = null;
  reducedMotion = false;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: IoCallback) {
        ioCallback = cb;
      }
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        ioCallback = null;
      }
    }
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reducedMotion && query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

function mountTimeline(
  over: {
    messages?: Message[];
    lastReadSeq?: number | null;
    unreadCount?: number;
    myMemberId?: string;
  } = {}
): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const messages = over.messages ?? [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq));
  act(() => {
    mountedRoot?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(Timeline, {
          messages,
          directory: DIRECTORY,
          status: "ready",
          lastReadSeq: over.lastReadSeq ?? 3,
          unreadCount: over.unreadCount ?? 5,
          actions: {
            myMemberId: over.myMemberId ?? ME,
            onToggleReaction: () => undefined,
            onTogglePin: () => undefined,
            onEditMessage: async () => undefined,
            onDeleteMessage: async () => undefined,
          },
        }),
      })
    );
  });
  return host;
}

function reportRange(dataStart: number, dataEnd: number) {
  act(() => {
    virtuoso.rangeChanged?.({
      startIndex: FIRST + dataStart,
      endIndex: FIRST + dataEnd,
    });
  });
}

function reportObserved(relation: "above" | "in" | "below", openTop = 100) {
  const root = { top: openTop, bottom: 500, height: 500 - openTop } as DOMRectReadOnly;
  const box =
    relation === "above"
      ? { top: 10, bottom: 40 }
      : relation === "below"
        ? { top: 540, bottom: 580 }
        : { top: 200, bottom: 240 };
  act(() => {
    ioCallback?.([
      {
        isIntersecting: relation === "in",
        rootBounds: root,
        boundingClientRect: box,
      } as IntersectionObserverEntry,
    ]);
  });
}

describe("Timeline unread jump pill", () => {
  it("구분선이 뷰포트 위쪽 밖일 때만 뜬다", () => {
    const root = mountTimeline();
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();

    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    expect(divider).not.toBeNull();
    if (divider === null) throw new Error("expected unread divider");

    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    const pill = root.querySelector("[data-testid='jump-unread']");
    expect(pill).not.toBeNull();
    expect(pill?.querySelector("span")?.textContent).toBe("새 메시지");
    expect(pill?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("5");
    expect(pill?.getAttribute("aria-label")).toBe("위쪽의 새 메시지 5개 보기");

    reportObserved("in");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("클릭하면 구분선으로 스크롤하고 reduced-motion이면 auto다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");

    const pill = root.querySelector<HTMLButtonElement>(
      "[data-testid='jump-unread']"
    );
    expect(pill).not.toBeNull();
    act(() => {
      pill?.click();
    });
    expect(virtuoso.scrollToIndex).toHaveBeenCalledWith(
      expect.objectContaining({
        index: divider,
        align: "start",
        behavior: "smooth",
      })
    );
  });

  it("reduced-motion이면 점프가 auto다", () => {
    reducedMotion = true;
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    const pill = root.querySelector<HTMLButtonElement>(
      "[data-testid='jump-unread']"
    );
    act(() => {
      pill?.click();
    });
    expect(virtuoso.scrollToIndex).toHaveBeenLastCalledWith(
      expect.objectContaining({
        index: divider,
        align: "start",
        behavior: "auto",
      })
    );
  });

  it("구분선이 창에 들어오면 소멸한다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();

    reportRange(divider - 1, divider + 4);
    reportObserved("in");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("채널을 갈아타면 필이 리셋된다", () => {
    const root = mountTimeline();
    const first = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(first);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();

    const nextMessages = [101, 102, 103, 104].map((seq) => message(seq));
    act(() => {
      mountedRoot?.render(
        createElement(Timeline, {
          messages: nextMessages,
          directory: DIRECTORY,
          status: "ready",
          lastReadSeq: 101,
          unreadCount: 3,
          actions: {
            myMemberId: ME,
            onToggleReaction: () => undefined,
            onTogglePin: () => undefined,
            onEditMessage: async () => undefined,
            onDeleteMessage: async () => undefined,
          },
        })
      );
    });
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();

    const nextItems = buildTimelineItems(nextMessages, {
      lastReadSeq: 101,
      unreadCount: 3,
    });
    const nextDivider = unreadDividerIndexOf(nextItems);
    if (nextDivider === null) throw new Error("expected next unread divider");
    reportRange(nextDivider + 1, nextDivider + 3);
    reportObserved("above");
    const pill = root.querySelector("[data-testid='jump-unread']");
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute("data-new-count")).toBe("3");
  });

  it("하단 필과 동시에 떠도 된다", async () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    await leaveBottom();
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();
    expect(root.querySelector("[data-testid='jump-latest']")).not.toBeNull();
    expect(
      root.querySelector("[data-testid='jump-latest']")?.textContent
    ).toBe("최신 메시지로 이동");
  });

  it("구분선이 가상화로 빠져도 range가 위쪽이면 뜬다", () => {
    virtuoso.renderUnread = false;
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 3, divider + 7);
    expect(root.querySelector("[data-testid='unread-divider']")).toBeNull();
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();
  });

  it("안읽음이 없으면 하단 필만 뜬다", async () => {
    const root = mountTimeline({ lastReadSeq: null, unreadCount: 0 });
    await leaveBottom();
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
    expect(root.querySelector("[data-testid='jump-latest']")).not.toBeNull();
  });

  it("하단 필은 늦춰 선다: 바닥을 잠깐 떠났다 돌아오면 한 번도 서지 않는다 (#5575)", async () => {
    const root = mountTimeline({ lastReadSeq: null, unreadCount: 0 });
    const mounts: number[] = [];
    const watch = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element && (node.matches("[data-testid='jump-latest']") || node.querySelector("[data-testid='jump-latest']"))) mounts.push(1);
        }
      }
    });
    watch.observe(root, { childList: true, subtree: true });
    // 목록이 잠깐 밀렸다 돌아온다(WebKit 의 줄 높이 변화): 떠남 → 120ms 뒤 돌아옴.
    act(() => {
      virtuoso.atBottomStateChange?.(false);
    });
    await waitReal(120);
    act(() => {
      virtuoso.atBottomStateChange?.(true);
    });
    await waitReal(320);
    watch.disconnect();
    expect(mounts).toHaveLength(0);
    expect(root.querySelector("[data-testid='jump-latest']")).toBeNull();
    // 정말로 떠나 있으면 선다.
    await leaveBottom();
    expect(root.querySelector("[data-testid='jump-latest']")).not.toBeNull();
    // 바닥에 닿으면 바로 걷는다(늦추지 않는다).
    act(() => {
      virtuoso.atBottomStateChange?.(true);
    });
    expect(root.querySelector("[data-testid='jump-latest']")).toBeNull();
  });

  it("라이브 꼬리는 상단 N에 섞지 않는다 — 구분선과 같은 동결 수다", () => {
    const messages = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((seq) =>
      message(seq)
    );
    const root = mountTimeline({
      messages,
      lastReadSeq: 3,
      unreadCount: 5,
    });
    const items = buildTimelineItems(messages, {
      lastReadSeq: 3,
      unreadCount: 5,
    });
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 8);
    reportObserved("above");
    const pill = root.querySelector("[data-testid='jump-unread']");
    expect(pill?.querySelector("span")?.textContent).toBe("새 메시지");
    expect(pill?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("5");
    expect(pill?.getAttribute("aria-label")).toBe("위쪽의 새 메시지 5개 보기");
    expect(pill?.getAttribute("data-new-count")).toBe("5");
  });

  it("구분선에 들어온 뒤 바닥까지 읽고 돌아와도 필이 다시 서지 않는다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();

    reportObserved("in");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();

    act(() => {
      virtuoso.atBottomStateChange?.(true);
    });
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("들어가는 중에 잰 「in」은 본 것이 아니다: 자리를 잡은 뒤 구분선이 위에 있으면 필이 선다 (#8126)", () => {
    // 들어가는 중이려면 크기를 볼 수 있어야 한다(`entryReveal`). 목록은 가려진 채 맨 위를 지나 바닥으로 간다.
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const root = mountTimeline();
    const divider = unreadDividerIndexOf(buildTimelineItems([1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)), { lastReadSeq: 3, unreadCount: 5 }));
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider, divider + 5);
    reportObserved("in");
    // 자리를 잡았다(사람의 손이 오면 데려가기는 끝난다).
    act(() => void root.querySelector("[data-testid='timeline-virtuoso']")?.dispatchEvent(new Event("wheel")));
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();
    // 그 뒤에 본 것은 본 것이다.
    reportObserved("in");
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("보이던 구분선을 위에 선 요약 카드가 덮으면 필이 다시 선다 (#8126)", () => {
    const root = mountTimeline();
    const divider = unreadDividerIndexOf(buildTimelineItems([1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)), { lastReadSeq: 3, unreadCount: 5 }));
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider, divider + 5);
    reportObserved("in");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
    reportObserved("above", 256);
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();
  });

  it("Enter 실행 후 포커스가 첫 안읽음 행 정거장에 착지한다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");

    const pill = root.querySelector<HTMLButtonElement>(
      "[data-testid='jump-unread']"
    );
    expect(pill).not.toBeNull();
    pill?.focus();
    expect(document.activeElement).toBe(pill);
    act(() => {
      pill?.click();
    });
    const landed = root.querySelector("[data-testid='timeline-message'][data-seq='4']");
    expect(document.activeElement).toBe(landed);
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("observed가 없을 때 range 「in」은 래치를 무장하지 않는다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");

    // 오버스캔 거짓: 구분선 첨자를 지나는 range. IO는 아직 침묵.
    reportRange(divider - 1, divider + 4);
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();

    // 구분선은 창 위쪽(오버스캔에만 마운트). 래치가 무장됐으면 필은 영구 소멸한다.
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();

    reportRange(divider + 2, divider + 6);
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();
  });

  it("채널 오픈 스윕이 구분선 첨자를 지나도 필이 선다", () => {
    const messages = Array.from({ length: 24 }, (_, i) => message(i + 1));
    const root = mountTimeline({
      messages,
      lastReadSeq: 3,
      unreadCount: 21,
    });
    const items = buildTimelineItems(messages, {
      lastReadSeq: 3,
      unreadCount: 21,
    });
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");

    // virtuoso 초기 bottom 수렴: rangeChanged가 구분선 첨자를 스친다.
    reportRange(divider - 1, divider + 4);
    reportRange(items.length - 6, items.length - 1);
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();
    expect(
      root.querySelector("[data-testid='jump-unread']")?.getAttribute("data-new-count")
    ).toBe("21");
  });

  it("IO 「in」에서만 래치가 무장되고 돌아와도 다시 서지 않는다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).not.toBeNull();

    reportObserved("in");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();

    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("상단 필 실행은 IO 「in」 없이 래치를 무장한다", () => {
    const root = mountTimeline();
    const items = buildTimelineItems(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => message(seq)),
      { lastReadSeq: 3, unreadCount: 5 }
    );
    const divider = unreadDividerIndexOf(items);
    if (divider === null) throw new Error("expected unread divider");
    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    const pill = root.querySelector<HTMLButtonElement>(
      "[data-testid='jump-unread']"
    );
    expect(pill).not.toBeNull();
    act(() => {
      pill?.click();
    });
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();

    reportRange(divider + 2, divider + 6);
    reportObserved("above");
    expect(root.querySelector("[data-testid='jump-unread']")).toBeNull();
  });

  it("하단 필 실행 후 포커스가 최신 행 정거장에 착지한다", async () => {
    const root = mountTimeline({ lastReadSeq: null, unreadCount: 0 });
    await leaveBottom();
    const pill = root.querySelector<HTMLButtonElement>(
      "[data-testid='jump-latest']"
    );
    expect(pill).not.toBeNull();
    pill?.focus();
    act(() => {
      pill?.click();
    });
    const landed = root.querySelector("[data-testid='timeline-message'][data-seq='8']");
    expect(document.activeElement).toBe(landed);
  });

  it("바닥에 닿으면 사라짐(UNREAD_PILL_EXIT_MS) 상태로 접히고, 동작 줄이기에서는 즉시 걷힌다 (#6505)", async () => {
    const root = mountTimeline({ lastReadSeq: null, unreadCount: 0 });
    await leaveBottom();
    expect(root.querySelector("[data-testid='jump-latest']")?.getAttribute("data-state")).toBe("open");

    act(() => {
      virtuoso.atBottomStateChange?.(true);
    });
    expect(root.querySelector("[data-testid='jump-latest']")).toBeNull();
    const leaving = root.querySelector("[data-pill-leaving='jump-latest']");
    expect(leaving).not.toBeNull();
    expect(leaving?.getAttribute("data-state")).toBe("closed");

    await waitReal(160);
    expect(root.querySelector("[data-pill-leaving='jump-latest']")).toBeNull();

    // 동작 줄이기에서는 사라짐 노드를 남기지 않고 즉시 걷는다.
    reducedMotion = true;
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    const reducedRoot = mountTimeline({ lastReadSeq: null, unreadCount: 0 });
    await leaveBottom();
    expect(reducedRoot.querySelector("[data-testid='jump-latest']")).not.toBeNull();
    act(() => {
      virtuoso.atBottomStateChange?.(true);
    });
    expect(reducedRoot.querySelector("[data-testid='jump-latest']")).toBeNull();
    expect(reducedRoot.querySelector("[data-pill-leaving='jump-latest']")).toBeNull();
  });
});
