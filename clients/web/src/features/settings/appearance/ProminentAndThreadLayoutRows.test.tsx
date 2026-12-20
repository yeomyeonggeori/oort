// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  APPEARANCE_STORAGE_KEY,
  getAppearance,
  reloadAppearanceForTest,
  updateAppearance,
} from "@/design/theme";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { AppearanceSection } from "../AppearanceSection";
import { PROMINENT_ROW_OPEN } from "./ProminentRow";
import { THREAD_LAYOUT_ROW_OPEN } from "./ThreadLayoutRow";

// =============================================================================
// #6602 (시안 8 C9 ② ③ · AP-2b #4193): 설정 › 모양에서 두 줄(선택한 항목 강조 · 스레드 배치)이
// 같은 PR에서 열리고, 값을 바꾼 직후 다시 고침 없이 루트 속성과 기존 모양 저장 칸(`prominentActive` ·
// `threadLayout`)에 즉시 반영됨을 잠근다.
// =============================================================================

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  await Promise.all([import("./ThemeGallery"), import("./AccentGroup")]);
}, 60_000);

function reset() {
  localStorage.clear();
  document.documentElement.removeAttribute("data-prominent-active");
  document.documentElement.removeAttribute("data-thread-layout");
  reloadAppearanceForTest();
}

beforeEach(reset);

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  reset();
});

function mountSection(): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <LocaleProvider locale={korean}>
        <AppearanceSection />
      </LocaleProvider>
    );
  });
  return host;
}

describe("선택한 항목 강조 · 스레드 배치 두 줄 열림 (#6602)", () => {
  it("두 줄의 열림 표식이 모두 참이고, 같은 설정 페이지에 함께 그려진다", () => {
    expect(PROMINENT_ROW_OPEN).toBe(true);
    expect(THREAD_LAYOUT_ROW_OPEN).toBe(true);
    const page = mountSection();
    const prominentRow = page.querySelector('[data-testid="prominent-active-row"]');
    const threadRow = page.querySelector('[data-testid="thread-layout-row"]');
    expect(prominentRow).not.toBeNull();
    expect(threadRow).not.toBeNull();
    expect(prominentRow?.textContent).toContain("선택한 항목 강조");
    expect(threadRow?.textContent).toContain("스레드 배치");
  });

  it("선택한 항목 강조: 끄기(기본) → 켜기 → 끄기 즉시 루트 data-prominent-active와 기존 저장 칸을 바꾼다", () => {
    const page = mountSection();
    const toggle = page.querySelector<HTMLButtonElement>('[data-testid="prominent-active-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.hasAttribute("data-prominent-active")).toBe(false);

    act(() => {
      toggle?.click();
    });
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(getAppearance().prominentActive).toBe(true);
    expect(document.documentElement.getAttribute("data-prominent-active")).toBe("");
    const savedOn = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}") as {
      prominentActive?: boolean;
    };
    expect(savedOn.prominentActive).toBe(true);
    // 새 저장 키를 만들지 않는다(기존 v2 저장 칸 하나만 사용).
    expect(Object.keys(localStorage)).toEqual([APPEARANCE_STORAGE_KEY]);

    act(() => {
      toggle?.click();
    });
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(getAppearance().prominentActive ?? false).toBe(false);
    expect(document.documentElement.hasAttribute("data-prominent-active")).toBe(false);
    const savedOff = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}") as {
      prominentActive?: boolean;
    };
    expect(savedOff.prominentActive).toBeUndefined();
  });

  it("스레드 배치: 낱말 「나란히 / 겹쳐서」와 좁은 폭 자동 겹침 설명이 보이고, 누르는 즉시 data-thread-layout이 바뀐다", () => {
    const page = mountSection();
    const row = page.querySelector('[data-testid="thread-layout-row"]');
    const group = page.querySelector('[data-testid="thread-layout-choice"]');
    expect(group?.tagName).toBe("FIELDSET");
    const radios = [...(group?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? [])];
    expect(radios.map((r) => r.value)).toEqual(["split", "focus"]);
    expect(radios.map((r) => r.checked)).toEqual([true, false]);
    expect(row?.textContent).toContain("나란히");
    expect(row?.textContent).toContain("겹쳐서");
    // 나란히를 골라도 좁은 창에서는 저절로 겹친다는 사실이 행 설명에 있다(ADR-0189 증보 3 D8).
    expect(row?.textContent).toContain("좁으면");
    expect(row?.textContent).toContain("겹쳐");
    expect(document.documentElement.getAttribute("data-thread-layout")).toBe("split");

    const focusRadio = page.querySelector<HTMLInputElement>('[data-testid="thread-layout-choice-focus"]');
    const splitRadio = page.querySelector<HTMLInputElement>('[data-testid="thread-layout-choice-split"]');
    expect(focusRadio).not.toBeNull();
    expect(splitRadio).not.toBeNull();

    act(() => {
      focusRadio?.click();
    });
    expect(focusRadio?.checked).toBe(true);
    expect(getAppearance().threadLayout).toBe("focus");
    expect(document.documentElement.getAttribute("data-thread-layout")).toBe("focus");
    const savedFocus = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}") as {
      threadLayout?: string;
    };
    expect(savedFocus.threadLayout).toBe("focus");
    expect(Object.keys(localStorage)).toEqual([APPEARANCE_STORAGE_KEY]);

    act(() => {
      splitRadio?.click();
    });
    expect(splitRadio?.checked).toBe(true);
    expect(getAppearance().threadLayout ?? "split").toBe("split");
    expect(document.documentElement.getAttribute("data-thread-layout")).toBe("split");
    const savedSplit = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}") as {
      threadLayout?: string;
    };
    expect(savedSplit.threadLayout).toBeUndefined();
  });

  it("외부 updateAppearance 호출에도 두 컨트롤의 선택 상태가 새로고침 없이 따라온다", () => {
    const page = mountSection();
    act(() => {
      updateAppearance({ prominentActive: true, threadLayout: "focus" });
    });
    expect(
      page.querySelector<HTMLButtonElement>('[data-testid="prominent-active-toggle"]')?.getAttribute("aria-checked")
    ).toBe("true");
    expect(
      page.querySelector<HTMLInputElement>('[data-testid="thread-layout-choice-focus"]')?.checked
    ).toBe(true);
  });
});
