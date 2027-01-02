// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchForMessageId, type WatchOptions } from "./anchor";

// =============================================================================
// 찾아간 글은 언제 · 어디가 물드나 (#8092, owner 2027-01-02). 물드는 것은 검색이나 알림으로 옛 글을 찾아간 때 한 번, 그 글의 말풍선뿐이다.
// 높이는 jsdom이 모르므로 시험이 목록에 적어 준다.
// =============================================================================

const row = (id: string, inner: string) => `<article data-testid="timeline-message" data-message-id="${id}"><div data-row-body>${inner}</div></article>`;
const BUBBLE = '<div class="bubble-shape">글</div>';

function list(rows: string, { content = 4000, viewport = 600 } = {}): void {
  document.body.innerHTML = `<div data-virtuoso-scroller>${rows}</div>`;
  const box = document.querySelector("[data-virtuoso-scroller]")!;
  Object.defineProperty(box, "scrollHeight", { value: content });
  Object.defineProperty(box, "clientHeight", { value: viewport });
}
const go = (id: string, options: WatchOptions = {}) => watchForMessageId(id, options);
const tinted = () => [...document.querySelectorAll(".landed-surface")];
const landed = (id: string) => document.querySelector(`[data-message-id="${id}"]`)!.hasAttribute("data-landed");

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 140, height: 40 } as DOMRect);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("찾아간 글이 물드는 규칙 (#8092)", () => {
  it("옛 글의 말풍선만 한 번 물들고 걷힌다. 줄 전체는 물들지 않는다", () => {
    list(row("old", BUBBLE) + row("new", BUBBLE));
    go("old");
    expect(tinted().map((node) => node.className)).toEqual(["bubble-shape landed-surface"]);
    vi.advanceTimersByTime(1_700);
    expect(tinted()).toHaveLength(0);
    expect(landed("old")).toBe(false);
  });

  it("말풍선이 없는 모양이면 글자 바탕이 물든다", () => {
    list(row("old", "글") + row("new", "글"));
    go("old");
    expect(tinted().map((node) => node.hasAttribute("data-row-body"))).toEqual([true]);
  });

  it("들어오고 나간 줄에는 내리기만 하고 물들지 않는다", () => {
    list('<div data-testid="system-line" data-message-id="join">들어왔어요</div>' + row("new", BUBBLE));
    go("join");
    expect(landed("join")).toBe(true);
    expect(tinted()).toHaveLength(0);
  });

  it("한 화면에 다 들어가는 대화는 물들지 않는다", () => {
    list(row("old", BUBBLE) + row("new", BUBBLE), { content: 500 });
    go("old");
    expect(landed("old")).toBe(true);
    expect(tinted()).toHaveLength(0);
  });

  it("마지막 글은 물들지 않는다", () => {
    list(row("old", BUBBLE) + row("new", BUBBLE));
    go("new");
    expect(landed("new")).toBe(true);
    expect(tinted()).toHaveLength(0);
  });

  it("대화 안에서 옮겨 간 것(인용 · 고정한 글)은 물들지 않는다", () => {
    list(row("old", BUBBLE) + row("new", BUBBLE));
    go("old", { tint: false });
    expect(landed("old")).toBe(true);
    expect(tinted()).toHaveLength(0);
  });
});
