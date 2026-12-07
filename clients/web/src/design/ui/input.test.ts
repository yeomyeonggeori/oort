// @vitest-environment jsdom

import { act, createElement, useState, type InputHTMLAttributes } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JUST_COMPOSED_WINDOW_MS } from "@momo/core/features/chat/composerKeys";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { pushEscapeLayer, resetEscapeLayers } from "./escapeLayer";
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
  resetEscapeLayers();
  vi.useRealTimers();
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

  it("조합이 키 입력 없이 끝난 뒤 직후(창 안) Esc는 닫지 않고, 짧은 창이 지나면 첫 Esc가 창을 닫는다 (#6474)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));

    // 1. 조합 직후(짧은 창 안): Esc는 창을 닫지 않는다.
    mountDialogInput();
    const first = input();
    fireComposition(first, "compositionstart");
    fireComposition(first, "compositionend", "탐");
    vi.advanceTimersByTime(JUST_COMPOSED_WINDOW_MS - 1);
    const immediateEsc = fireKey(first, "keydown", { key: "Escape", isComposing: false });
    expect(immediateEsc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();

    // 2. 조합 뒤 짧은 창이 지나면(후보 창 마우스 선택·받아쓰기 등 keyup 없음): 첫 Esc가 바로 창을 닫는다.
    fireComposition(first, "compositionstart");
    fireComposition(first, "compositionend", "탐");
    vi.advanceTimersByTime(JUST_COMPOSED_WINDOW_MS);
    fireKey(first, "keydown", { key: "Escape", isComposing: false });
    expect(dialog()).toBeNull();
  });

  it("층(useEscapeLayer)이 공용 Input보다 먼저 등록돼도 일반 화면 Input의 조합 중·직후 Esc가 층을 닫지 않는다 (#6474)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));

    const closeLayer = vi.fn();
    // 층이 먼저 열려 escapeLayer의 window 캡처 리스너가 Input보다 먼저 등록된 상황.
    pushEscapeLayer({ handle: closeLayer });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() =>
      root!.render(
        createElement(Input, {
          id: "test-input",
          type: "text",
          role: "searchbox",
          "aria-label": "찾기",
        })
      )
    );

    const el = input();
    // Chromium 순서: 조합 중 Esc는 층을 닫지 않는다.
    fireComposition(el, "compositionstart");
    fireKey(el, "keydown", { key: "Escape", isComposing: true });
    expect(closeLayer).not.toHaveBeenCalled();
    fireComposition(el, "compositionend", "탐");
    fireKey(el, "keyup", { key: "Escape" });

    // WebKit 순서: compositionend 직후(창 안) Esc도 층을 닫지 않는다.
    fireComposition(el, "compositionstart");
    fireComposition(el, "compositionend", "탐");
    vi.advanceTimersByTime(JUST_COMPOSED_WINDOW_MS - 1);
    fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(closeLayer).not.toHaveBeenCalled();

    // 조합 뒤 시간이 지난(창 밖) Esc는 keyup이 없어도 첫 Esc로 층을 닫는다.
    fireComposition(el, "compositionstart");
    fireComposition(el, "compositionend", "탐");
    vi.advanceTimersByTime(JUST_COMPOSED_WINDOW_MS);
    fireKey(el, "keydown", { key: "Escape", isComposing: false });
    expect(closeLayer).toHaveBeenCalledOnce();
  });

  it("한 번의 Esc에서 층과 Input이 같은 시각을 읽어 창 경계 1ms 틱에도 둘 다 물러나지 않는다 (#6526)", () => {
    const closeLayer = vi.fn();
    const downstream = vi.fn();
    // 층이 Input보다 먼저 등록돼 window 캡처에서 escapeLayer → Input 순서로 돈다.
    pushEscapeLayer({ handle: closeLayer });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() =>
      root!.render(
        createElement(Input, {
          id: "test-input",
          type: "text",
          role: "searchbox",
          "aria-label": "찾기",
        })
      )
    );

    const el = input();
    const t0 = 1_000;
    const nowSpy = vi.spyOn(Date, "now");
    try {
      // compositionend 시점 = t0. (act() 내부 호출과 섞이지 않게 이 구간 전체를 t0로 고정한다.)
      nowSpy.mockReturnValue(t0);
      fireComposition(el, "compositionstart");
      fireComposition(el, "compositionend", "탐");

      // 같은 Esc 이벤트 동안 Date.now()가 첫 호출엔 창 안(WINDOW - 1), 두 번째 호출엔 창 밖(WINDOW)으로
      // 넘어가도록 둔다. 이벤트 생성 자체의 시계 읽기와 섞이지 않게 이벤트 객체를 먼저 만든다.
      const escEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: false,
        bubbles: true,
        cancelable: true,
      });
      nowSpy.mockReset();
      nowSpy
        .mockReturnValueOnce(t0 + JUST_COMPOSED_WINDOW_MS - 1)
        .mockReturnValue(t0 + JUST_COMPOSED_WINDOW_MS);

      document.addEventListener("keydown", downstream, true);
      el.dispatchEvent(escEvent);
      expect(closeLayer).not.toHaveBeenCalled();
      expect(downstream).not.toHaveBeenCalled();
      expect(nowSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", downstream, true);
      nowSpy.mockRestore();
    }
  });
});
