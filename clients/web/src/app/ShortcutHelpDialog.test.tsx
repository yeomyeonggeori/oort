// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { REGISTERED_SHORTCUTS } from "./keyboardShortcuts";
import { ShortcutHelpDialog } from "./ShortcutHelpDialog";
import { resetShortcutBindingsForTest } from "./shortcutBindings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// #6081 · #6127: 단축키 창의 찾기 · 빈 상태 · 낭독 상태(role="status") · 조합 중 Esc · Esc 뒤 초점 · 「단축키 바꾸기」 → 설정 › 단축키.
// 모양(폭 640 · 두 열 · 선 0 · 넘침 0 · 200% 잘림 0 · 가리킨 줄 바탕)은 jsdom 이 재지 못해 `ShortcutHelpDialog.browser.test.ts`가 잰다.

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let path = "";

function LocationProbe() {
  const location = useLocation();
  path = location.pathname + location.search;
  return null;
}

async function mount(useKorean = true) {
  const locale = useKorean ? await koreanLocale() : null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const tree = createElement(
    MemoryRouter,
    { initialEntries: ["/c/general"] },
    createElement(ShortcutHelpDialog),
    createElement(LocationProbe)
  );
  act(() =>
    root!.render(
      locale === null ? tree : createElement(LocaleProvider, { locale, children: tree })
    )
  );
  act(() => {
    (document.querySelector('[data-testid="shortcut-help-trigger"]') as HTMLElement).click();
  });
}

const search = () => document.querySelector<HTMLInputElement>('[data-testid="shortcut-help-search"]')!;
const status = () => document.querySelector<HTMLElement>('[data-testid="shortcut-help-status"]')!;
const rowIds = () =>
  [...document.querySelectorAll('[data-testid="shortcut-help-dialog"] [data-shortcut-id]')].map((el) =>
    el.getAttribute("data-shortcut-id")
  );

function pressKey(
  el: HTMLElement,
  type: "keydown" | "keyup",
  init: KeyboardEventInit & { keyCode?: number }
) {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: init.keyCode });
  }
  act(() => {
    el.dispatchEvent(event);
  });
}

function type(value: string) {
  const input = search();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  localStorage.clear();
  resetShortcutBindingsForTest();
  path = "";
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  localStorage.clear();
});

describe("단축키 창 찾기 (#6081)", () => {
  it("열리면 캐럿이 찾기 칸에 있고, 친 말에 맞는 줄만 남고, 0건이면 빈 상태 문장이 선다", async () => {
    await mount();
    expect(document.activeElement).toBe(search());
    expect(search().getAttribute("aria-label")).toBe("단축키 찾기");
    expect(rowIds()).toHaveLength(REGISTERED_SHORTCUTS.length);
    // 라이브 리전은 처음부터 문서에 있고, 찾기 전에는 비어 있다.
    expect(status().getAttribute("role")).toBe("status");
    expect(status().textContent).toBe("");

    type("설정");
    expect(rowIds()).toEqual(["open-settings"]);
    expect(status().textContent).toBe("단축키 1개");

    // 묶음 머리도 재료다: 「메시지 행」은 그 묶음의 줄을 남긴다. 두 낱말은 둘 다 맞아야 한다.
    type("메시지 이동");
    expect(rowIds()).toEqual(["row-actions"]);
    expect(status().textContent).toBe("단축키 1개");

    // 한글 조합 중의 마지막 글자(「탐새」 → 탐색)도 맞는다.
    type("탐새");
    expect(rowIds()).toContain("toggle-sidebar");
    expect(rowIds().length).toBeLessThan(REGISTERED_SHORTCUTS.length);
    expect(status().textContent).toBe(`단축키 ${rowIds().length}개`);

    type("없는낱말");
    expect(rowIds()).toHaveLength(0);
    expect(document.querySelector('[data-testid="shortcut-help-empty"]')?.textContent).toBe("맞는 단축키가 없어요");
    expect(status().textContent).toBe("맞는 단축키가 없어요");

    type("");
    expect(rowIds()).toHaveLength(REGISTERED_SHORTCUTS.length);
    expect(document.querySelector('[data-testid="shortcut-help-empty"]')).toBeNull();
    expect(status().textContent).toBe(`단축키 ${REGISTERED_SHORTCUTS.length}개`);
  });

  it("찾기 칸에서 한글 조합 중 Esc는 창을 닫지 않고, 조합 뒤 Esc는 창을 닫고 연 단추로 초점을 돌려준다 (#6127)", async () => {
    await mount();
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="shortcut-help-trigger"]')!;
    const input = search();

    // Chromium 순서: 조합 중 Esc는 창을 닫지 않는다.
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    pressKey(input, "keydown", { key: "Escape", isComposing: true });
    expect(document.querySelector('[data-testid="shortcut-help-dialog"]')).not.toBeNull();
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "탐" }));
    });
    pressKey(input, "keyup", { key: "Escape" });

    // WebKit 순서: compositionend 직후의 Esc도 창을 닫지 않는다.
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "탐" }));
    });
    pressKey(input, "keydown", { key: "Escape", isComposing: false });
    expect(document.querySelector('[data-testid="shortcut-help-dialog"]')).not.toBeNull();
    pressKey(input, "keyup", { key: "Escape" });

    // 조합이 끝난 뒤의 Esc는 창을 닫고 연 단추로 초점을 돌려준다(Radix FocusScope의 onCloseAutoFocus는 다음 매크로태스크에서 돈다).
    pressKey(input, "keydown", { key: "Escape", isComposing: false });
    expect(document.querySelector('[data-testid="shortcut-help-dialog"]')).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(trigger);

    // 다시 열면 찾기 칸과 낭독 상태가 처음 상태로 비어 있다.
    act(() => trigger.click());
    expect(search().value).toBe("");
    expect(status().textContent).toBe("");
  });

  it("「단축키 바꾸기」가 창을 닫고 설정 › 단축키를 연다", async () => {
    await mount();
    const change = document.querySelector<HTMLButtonElement>('[data-testid="shortcut-help-change"]')!;
    expect(change.textContent).toBe("단축키 바꾸기");
    expect(document.querySelector('[data-testid="shortcut-help-dialog"]')?.textContent).toContain("로 다시 열 수 있어요");
    act(() => change.click());
    expect(path).toBe("/settings?section=shortcuts");
    expect(document.querySelector('[data-testid="shortcut-help-dialog"]')).toBeNull();
  });

  it("영어 화면에서는 단축키 도움말 제목 · 묶음 이름 · 행 · 검색이 영어로 서고 한글이 0자다 (#6608)", async () => {
    await mount(false);
    const dialog = document.querySelector<HTMLElement>('[data-testid="shortcut-help-dialog"]')!;
    const trigger = document.querySelector<HTMLElement>('[data-testid="shortcut-help-trigger"]')!;
    const text = dialog.textContent ?? "";
    expect(text).toContain("Keyboard shortcuts");
    expect(text).toContain("Navigation");
    expect(text).toContain("Compose and actions");
    expect(text).toContain("Message rows");
    expect(text).not.toMatch(/[가-힣]/);
    expect(search().getAttribute("aria-label")).toBe("Search shortcuts");
    expect(search().getAttribute("placeholder")).toBe("Search shortcuts");
    expect(trigger.getAttribute("aria-label") ?? "").not.toMatch(/[가-힣]/);

    // 영어 묶음 이름으로 검색해도 맞는다.
    type("Message rows");
    expect(rowIds()).toEqual(["row-actions"]);
    expect(status().textContent).toBe("1 shortcut");
    expect(dialog.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
