// @vitest-environment jsdom

import { act, createElement, useState, type InputHTMLAttributes } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Input } from "./input";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// #6127: 공용 Input의 조합 중 Esc 규칙 — 조합 중 Esc는 조합만 취소하고 감싼 창(Dialog 등)을 닫지 않는다.
// 두 엔진 순서를 모두 잰다:
//   Chromium/Gecko: compositionstart → keydown(Escape, isComposing=true) → compositionend → keyup
//   WebKit(WKWebView): compositionstart → compositionend → keydown(Escape, isComposing=false) → keyup

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mountDialogInput(inputProps: InputHTMLAttributes<HTMLInputElement> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  function Harness() {
    const [open, setOpen] = useState(true);
    return createElement(
      Dialog,
      { open, onOpenChange: setOpen },
      createElement(
        DialogContent,
        { "aria-describedby": undefined, id: "test-dialog" },
        createElement(DialogTitle, null, "찾기"),
        createElement(Input, {
          id: "test-input",
          type: "text",
          role: "searchbox",
          "aria-label": "찾기",
          ...inputProps,
        })
      )
    );
  }
  act(() => root!.render(createElement(Harness)));
}

const dialog = () => document.querySelector("#test-dialog");
const input = () => document.querySelector<HTMLInputElement>("#test-input")!;

function fireKey(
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
  return event;
}

function fireComposition(el: HTMLElement, type: "compositionstart" | "compositionend", data = "") {
  act(() => {
    el.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("공용 Input 조합 중 Esc 가드 (#6127)", () => {
  it("조합 중이 아닐 때 Esc는 대화 상자를 바로 닫는다", () => {
    mountDialogInput();
    expect(dialog()).not.toBeNull();
    fireKey(input(), "keydown", { key: "Escape", isComposing: false });
    expect(dialog()).toBeNull();
  });

  it("Chromium 순서(keydown isComposing=true → compositionend → keyup): 조합 중 Esc는 창을 닫지 않고, 다음 Esc가 닫는다", () => {
    const onCompositionStart = vi.fn();
    const onCompositionEnd = vi.fn();
    mountDialogInput({ onCompositionStart, onCompositionEnd });

    const el = input();
    fireComposition(el, "compositionstart");
    const composingEsc = fireKey(el, "keydown", { key: "Escape", isComposing: true });
    // preventDefault는 부르지 않아 입력기의 조합 취소를 막지 않는다.
    expect(composingEsc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();

    fireComposition(el, "compositionend", "탐");
    fireKey(el, "keyup", { key: "Escape" });
    expect(onCompositionStart).toHaveBeenCalledOnce();
    expect(onCompositionEnd).toHaveBeenCalledOnce();
    expect(dialog()).not.toBeNull();

    // 조합이 끝난 뒤의 Esc는 창을 닫는다.
    fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(dialog()).toBeNull();
  });

  it("구형 엔진 표기(keyCode === 229)의 Esc도 창을 닫지 않는다", () => {
    mountDialogInput();
    const el = input();
    fireKey(el, "keydown", { key: "Escape", isComposing: false, keyCode: 229 });
    expect(dialog()).not.toBeNull();

    fireKey(el, "keydown", { key: "Escape", isComposing: false, keyCode: 27 });
    expect(dialog()).toBeNull();
  });

  it("WebKit 순서(compositionend → keydown isComposing=false → keyup): 조합을 끝낸 Esc는 창을 닫지 않고, 다음 Esc가 닫는다", () => {
    mountDialogInput();
    const el = input();
    fireComposition(el, "compositionstart");
    fireComposition(el, "compositionend", "탐");
    const webkitEsc = fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(webkitEsc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();
    fireKey(el, "keyup", { key: "Escape" });

    fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(dialog()).toBeNull();
  });

  it("다른 키로 조합이 끝난 뒤에는 첫 Esc가 창을 바로 닫는다(가드가 남지 않는다)", () => {
    mountDialogInput();
    const el = input();
    fireComposition(el, "compositionstart");
    fireComposition(el, "compositionend", "탐");
    fireKey(el, "keydown", { key: "Enter", isComposing: false });

    fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(dialog()).toBeNull();
  });

  it("클릭으로 조합이 끝난 뒤 keyup 없이 Esc를 눌러도 창이 바로 닫힌다", () => {
    mountDialogInput();
    const el = input();
    fireComposition(el, "compositionstart");
    fireComposition(el, "compositionend", "탐");
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(dialog()).toBeNull();
  });
});
