// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it } from "vitest";
import { TERMINAL_APP_BINDINGS } from "@momo/core/features/workbench/keymap";
import { TERMINAL_THEME_ENTRY } from "@momo/core/features/workbench/terminalTheme";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { resetTerminalThemeForTest, terminalThemeSnapshot } from "@/features/workbench/local/terminalTheme";
import { TerminalSection, keycapLabel } from "./TerminalSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});

function render(desktop: boolean, platform: "mac" | "other" = "mac", locale: AppLocale | null = ko) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const section = createElement(TerminalSection, { desktop, platform });
  act(() =>
    root.render(
      locale === null ? section : createElement(LocaleProvider, { locale, children: section })
    )
  );
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe("설정 > 터미널 (#2774, ADR-0190 D5 「이 목록은 설정에서 볼 수 있다」)", () => {
  it("가로채는 키 표는 판정과 같은 배열의 모든 줄이다", () => {
    const { host, unmount } = render(true);
    const rows = host.querySelectorAll('[data-testid="terminal-shortcut-row"]');
    expect(rows.length).toBe(TERMINAL_APP_BINDINGS.length);
    expect(host.textContent).toContain("⌃`");
    expect(host.textContent).toContain("Esc를 포함해 모두 터미널로 가요");
    unmount();
  });

  it("브라우저에서는 로컬 터미널이 없다고 말한다", () => {
    const { host, unmount } = render(false);
    expect(host.textContent).toContain("이 브라우저에는 로컬 터미널이 없어요");
    unmount();
  });

  it("macOS 밖에서는 ⌘와 ⌃를 Ctrl로 적는다", () => {
    expect(keycapLabel("other", "⌘⇧D")).toBe("Ctrl+Shift+D");
    expect(keycapLabel("other", "⌃`")).toBe("Ctrl+`");
    expect(keycapLabel("mac", "⌘⇧↵")).toBe("⌘⇧↵");
  });
});

describe("설정 > 터미널 색 (#2849)", () => {
  function radios(host: HTMLElement) {
    return Array.from(
      host.querySelectorAll<HTMLInputElement>('[data-testid="terminal-theme-choice"] input[type="radio"]')
    );
  }

  it("데스크탑은 세 가지를 보이고, 고른 적이 없으면 앱 테마 따르기가 골라져 있다", () => {
    window.localStorage.removeItem(TERMINAL_THEME_ENTRY);
    resetTerminalThemeForTest();
    const { host, unmount } = render(true);
    const inputs = radios(host);
    expect(inputs.map((i) => i.value)).toEqual(["app", "light", "dark"]);
    expect(inputs.find((i) => i.checked)?.value).toBe("app");
    expect(host.textContent).toContain("기본이에요. 앱이 밝으면 밝게, 어두우면 어둡게 그려요.");
    unmount();
  });

  it("앞 판에서 어둡게를 고른 사람은 그대로 어둡게다", () => {
    window.localStorage.setItem(TERMINAL_THEME_ENTRY, '{"v":1,"theme":"dark"}');
    resetTerminalThemeForTest();
    const { host, unmount } = render(true);
    expect(radios(host).find((i) => i.checked)?.value).toBe("dark");
    expect(host.textContent).not.toContain("기본이에요");
    unmount();
    window.localStorage.removeItem(TERMINAL_THEME_ENTRY);
    resetTerminalThemeForTest();
  });

  it("고르면 이 기기에 저장하고 저장소가 바로 바뀐다", () => {
    window.localStorage.removeItem(TERMINAL_THEME_ENTRY);
    resetTerminalThemeForTest();
    const { host, unmount } = render(true);
    const light = radios(host).find((i) => i.value === "light")!;
    act(() => light.click());
    expect(terminalThemeSnapshot().theme).toBe("light");
    expect(JSON.parse(window.localStorage.getItem(TERMINAL_THEME_ENTRY) ?? "null")).toEqual({ v: 1, theme: "light" });
    expect(radios(host).find((i) => i.checked)?.value).toBe("light");
    unmount();
    window.localStorage.removeItem(TERMINAL_THEME_ENTRY);
    resetTerminalThemeForTest();
  });

  it("저장소를 못 읽으면 앱을 따라 그리고 그렇다고 말한다", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage")!;
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    try {
      resetTerminalThemeForTest();
      expect(terminalThemeSnapshot()).toEqual({ theme: "app", storageFailed: true });
      const { host, unmount } = render(true);
      expect(host.textContent).toContain("이 기기에 저장하지 못했어요");
      unmount();
    } finally {
      Object.defineProperty(window, "localStorage", original);
      resetTerminalThemeForTest();
    }
  });

  it("브라우저에는 터미널 색 고르기가 없다", () => {
    const { host, unmount } = render(false);
    expect(radios(host)).toHaveLength(0);
    unmount();
  });

  it("영어 화면에서 터미널 안내와 행 설명에 한글이 0자다 (#6608)", () => {
    for (const desktop of [false, true]) {
      const { host, unmount } = render(desktop, "mac", null);
      expect(host.textContent ?? "", `desktop=${desktop}`).not.toMatch(/[가-힣]/);
      unmount();
    }
  });
});
