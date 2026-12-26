// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { CLASSIC_SCROLLBARS_ATTRIBUTE, SCROLLBAR_SIZE_VAR, markClassicScrollbars } from "./classicScrollbars";

afterEach(() => vi.restoreAllMocks());

describe("자리를 차지하는 스크롤 막대의 표지와 폭 (#8119 · #8126)", () => {
  const root = document.documentElement;
  const read = () => [root.hasAttribute(CLASSIC_SCROLLBARS_ATTRIBUTE), root.style.getPropertyValue(SCROLLBAR_SIZE_VAR)];

  it("폭은 표지가 막대를 얇게 만든 뒤의 값이고, 떠 있는 막대로 돌아오면 0이다", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(40);
    const inner = vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => (root.hasAttribute(CLASSIC_SCROLLBARS_ATTRIBUTE) ? 29 : 25));
    markClassicScrollbars();
    expect(read()).toEqual([true, "11px"]);
    // 마우스를 뽑고 창으로 돌아온 때.
    inner.mockReturnValue(40);
    markClassicScrollbars();
    expect(read()).toEqual([false, "0px"]);
  });
});
