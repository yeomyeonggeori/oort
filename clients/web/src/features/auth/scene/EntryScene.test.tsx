// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EntryScene } from "./EntryScene";

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

function mount(): HTMLInputElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(EntryScene, { expression: "idle", children: createElement("input", { id: "name" }) })));
  return host.querySelector("input")!;
}

/** Enter를 누르고, 브라우저가 폼을 보낼 수 있었는지(막히지 않았는지)를 돌려준다. */
function enterSubmits(input: HTMLInputElement, init: KeyboardEventInit = {}): boolean {
  let allowed = true;
  act(() => {
    allowed = input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });
  return allowed;
}

describe("한글 입력 중 Enter (#8155)", () => {
  it("평범한 Enter는 폼을 보낸다", () => {
    expect(enterSubmits(mount())).toBe(true);
  });

  it("조합 중 Enter는 막는다(Chromium 순서)", () => {
    expect(enterSubmits(mount(), { isComposing: true })).toBe(false);
  });

  it("조합을 끝낸 바로 그 Enter는 막고, 다음 Enter는 보낸다(WebKit 순서)", () => {
    vi.useFakeTimers();
    const input = mount();
    act(() => void input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "후" })));
    expect(enterSubmits(input)).toBe(false);
    expect(enterSubmits(input)).toBe(true);
  });

  it("마우스로 조합을 끝내고 한참 뒤에 누른 Enter는 보낸다", () => {
    vi.useFakeTimers();
    const input = mount();
    act(() => void input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "후" })));
    vi.advanceTimersByTime(200);
    expect(enterSubmits(input)).toBe(true);
  });
});

describe("장면은 뜻을 말하지 않는다", () => {
  it("그림 전체가 읽는 도구에서 감춰지고 얼굴은 하나다", () => {
    mount();
    expect(host!.querySelector(".entry-art")?.getAttribute("aria-hidden")).toBe("true");
    expect(host!.querySelectorAll('[data-testid="cometto-face"]')).toHaveLength(1);
    expect(host!.querySelector(".entry-art")!.textContent).toBe("");
  });
});
