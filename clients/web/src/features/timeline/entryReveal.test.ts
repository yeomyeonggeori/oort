// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLACED_ATTRIBUTE, REVEAL_FAILSAFE_MS, REVEAL_LIMIT_MS, revealWhenPlaced, type EntryDestination } from "./entryReveal";

// 가상 목록이 바닥에 못 미친 채 멈추면 다시 보낸다 (#8183). 목록은 스스로는 움직이지 않는 상자이고, `go` 를 부르면 그때의 바닥으로
// 간다(따라가기가 놓친 때). 진짜 엔진의 진입은 `Timeline.olderRetry.browser.test.ts` 가 본다.

const VIEW = 800;
let scroller: HTMLElement;
let height = 2400;

const goToBottom = vi.fn(() => {
  scroller.scrollTop = scroller.scrollHeight;
});
const toBottom: EntryDestination = { kind: "bottom", row: () => 50, go: goToBottom };
/** 프레임 `n` 장. */
const frames = (n: number) => vi.advanceTimersByTime(n * 16);
const at = () => scroller.scrollTop;
const bottom = () => height - VIEW;
/** 마지막 줄(첨자 50)이 그려졌다. */
const renderLast = () => {
  const row = document.createElement("div");
  row.dataset.index = "50";
  scroller.append(row);
};

beforeEach(() => {
  goToBottom.mockClear();
  vi.useFakeTimers();
  // jsdom 의 프레임은 가짜 시계를 한 번 걷으면 다시 돌지 않는다: 시험마다 도는 프레임을 세운다.
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => window.setTimeout(() => run(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  height = 2400;
  scroller = document.createElement("div");
  let top = 0;
  Object.defineProperties(scroller, {
    clientHeight: { get: () => VIEW },
    scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => void (top = Math.max(0, Math.min(value, height - VIEW))) },
  });
  document.body.append(scroller);
});
afterEach(() => {
  scroller.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("진입은 바닥에 앉을 때까지 이어진다 (#8183)", () => {
  it("따라간 뒤 바닥이 더 멀어진 채 멈추면 다시 보내고, 앉은 뒤에 보인다", () => {
    revealWhenPlaced(scroller, toBottom);
    scroller.scrollTop = 1600;
    height = 2568;
    renderLast();
    expect(scroller.hasAttribute(PLACED_ATTRIBUTE)).toBe(false);
    frames(6);
    expect(at()).toBe(bottom());
    expect(scroller.getAttribute(PLACED_ATTRIBUTE)).toBe("bottom");
  });

  it("목록이 움직이는 동안에는 손대지 않는다", () => {
    revealWhenPlaced(scroller, toBottom);
    for (let i = 1; i <= 20; i += 1) {
      scroller.scrollTop = i * 20;
      frames(1);
    }
    expect(goToBottom).not.toHaveBeenCalled();
  });

  it("안전판이 먼저 보여 줘도 그 자리에 남지 않는다: 바닥에 앉을 때까지 이어 간다", () => {
    // 목록이 안전판까지 한 번도 멈추지 않고 헤맨다.
    revealWhenPlaced(scroller, toBottom);
    for (let ms = 0; ms <= REVEAL_FAILSAFE_MS; ms += 16) {
      scroller.scrollTop = ms;
      frames(1);
    }
    expect(scroller.getAttribute(PLACED_ATTRIBUTE)).toBe("timeout");
    renderLast();
    frames(6);
    expect(at()).toBe(bottom());
  });

  it("앉은 바로 뒤에 목록이 되밀면 다시 앉히고, 그대로 앉아 있으면 손을 뗀다", () => {
    renderLast();
    scroller.scrollTop = height;
    revealWhenPlaced(scroller, toBottom);
    expect(scroller.getAttribute(PLACED_ATTRIBUTE)).toBe("bottom");
    scroller.scrollTop = bottom() - 12;
    frames(5);
    expect(at()).toBe(bottom());
    // 그 뒤의 자리는 읽는 사람과 `scrollHold` 의 것이다.
    frames(10);
    scroller.scrollTop = 100;
    frames(20);
    expect(at()).toBe(100);
  });

  it("마지막 줄이 끝내 서지 않아도 영영 돌지 않는다", () => {
    revealWhenPlaced(scroller, toBottom);
    frames(400);
    const calls = goToBottom.mock.calls.length;
    frames(400);
    expect(goToBottom.mock.calls.length).toBe(calls);
    expect(scroller.hasAttribute(PLACED_ATTRIBUTE)).toBe(true);
  });

  it.each(["wheel", "touchmove", "keydown", "pointerdown"])("사람이 손을 대면(%s) 빼앗지 않는다", (type) => {
    revealWhenPlaced(scroller, toBottom);
    scroller.dispatchEvent(new Event(type));
    scroller.scrollTop = 300;
    frames(40);
    expect(at()).toBe(300);
  });

  it("다른 곳으로 가는 이동이 오면 그만둔다: 그 자리에 남는다", () => {
    const reveal = revealWhenPlaced(scroller, toBottom);
    reveal.reveal("jump");
    scroller.scrollTop = 700;
    vi.advanceTimersByTime(REVEAL_FAILSAFE_MS + 500);
    expect(at()).toBe(700);
    expect(scroller.getAttribute(PLACED_ATTRIBUTE)).toBe("jump");
  });
});

describe("느린 기계에서도 자리 잡은 모양부터 보인다 (#8126)", () => {
  const frameEvery = (ms: number) => vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => window.setTimeout(() => run(performance.now()), ms));
  const reason = () => scroller.getAttribute(PLACED_ATTRIBUTE);

  it("600ms 가 지났어도 프레임이 몇 장 돌기 전이면 기다린다: 맨 위를 보였다가 바닥으로 튀지 않는다", () => {
    frameEvery(200);
    revealWhenPlaced(scroller, toBottom);
    vi.advanceTimersByTime(REVEAL_FAILSAFE_MS + 100);
    expect(reason()).toBeNull();
    renderLast();
    scroller.scrollTop = height;
    vi.advanceTimersByTime(200);
    expect(reason()).toBe("bottom");
  });

  it("프레임을 넉넉히 주고도 못 앉으면 거기서 보인다", () => {
    frameEvery(200);
    revealWhenPlaced(scroller, toBottom);
    vi.advanceTimersByTime(1_100);
    expect(reason()).toBe("timeout");
  });

  it("프레임이 돌지 않아도 2초를 넘겨 가리지 않는다", () => {
    frameEvery(60_000);
    revealWhenPlaced(scroller, toBottom);
    vi.advanceTimersByTime(REVEAL_LIMIT_MS - 10);
    expect(reason()).toBeNull();
    vi.advanceTimersByTime(20);
    expect(reason()).toBe("timeout");
  });

  it("바닥에서 몇 px 모자란 첫 프레임은 그 프레임의 알림이 뒤이어 와도 보이지 않는다. 목록이 메우면 그때 보인다", () => {
    const notify = () => scroller.dispatchEvent(new Event("scroll"));
    renderLast();
    scroller.scrollTop = bottom() - 2;
    revealWhenPlaced(scroller, toBottom);
    notify();
    expect(reason()).toBeNull();
    scroller.scrollTop = bottom();
    notify();
    expect(reason()).toBe("bottom");
  });

  it("목록이 같은 프레임에서 우리보다 늦게 바닥에 닿아도 그 프레임에 보인다", () => {
    const waiting = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(readonly run: () => void) {}
        observe() {
          waiting.add(this.run);
        }
        unobserve() {}
        disconnect() {}
      }
    );
    /** 프레임의 끝: 새로 보기 시작한 상자를 알린다. */
    const beforePaint = () => {
      const runs = [...waiting];
      waiting.clear();
      for (const run of runs) run();
    };
    renderLast();
    revealWhenPlaced(scroller, toBottom);
    beforePaint();
    frames(1);
    expect(reason()).toBeNull();
    scroller.scrollTop = bottom();
    beforePaint();
    expect(reason()).toBe("bottom");
  });

  it("목록이 그 몇 px 를 끝내 메우지 않으면 오래 가리지 않고 그 자리에서 보인다", () => {
    renderLast();
    scroller.scrollTop = bottom() - 4;
    revealWhenPlaced(scroller, toBottom);
    frames(2);
    expect(reason()).toBe("bottom");
    expect(at()).toBe(bottom() - 4);
  });
});

describe("들어온 까닭인 글이 있으면 그 글로 간다 (#8183)", () => {
  /** 목록 위에서 `top` 에 있는 48px 줄. */
  const renderRow = (index: number, top: number) => {
    const row = document.createElement("div");
    row.dataset.index = String(index);
    row.getBoundingClientRect = () => new DOMRect(0, top - at(), 600, 48);
    scroller.append(row);
  };
  beforeEach(() => {
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 600, VIEW);
  });

  it("맨 위에 그려진 채로는 보이지 않고, 가운데 선 뒤에 보인다", () => {
    const go = vi.fn();
    const onSettled = vi.fn();
    renderRow(14, 700);
    revealWhenPlaced(scroller, { kind: "target", row: () => 14, go }, { onSettled });
    expect(go).toHaveBeenCalledTimes(1);
    expect(scroller.hasAttribute(PLACED_ATTRIBUTE)).toBe(false);
    scroller.scrollTop = 324;
    frames(1);
    expect(scroller.getAttribute(PLACED_ATTRIBUTE)).toBe("target");
    expect(onSettled).not.toHaveBeenCalled();
    frames(6);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(at()).toBe(324);
  });

  it("맨 위 글은 더 밀 데가 없으니 맨 위에서 보인다", () => {
    renderRow(0, 0);
    revealWhenPlaced(scroller, { kind: "target", row: () => 0, go: () => void (scroller.scrollTop = 0) });
    expect(scroller.getAttribute(PLACED_ATTRIBUTE)).toBe("target");
  });
});
