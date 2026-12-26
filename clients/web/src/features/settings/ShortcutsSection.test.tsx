// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_APP_BINDINGS } from "@momo/core/features/workbench/keymap";
import { loadMessageCatalog } from "@momo/core/i18n";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { REGISTERED_SHORTCUTS } from "@/app/keyboardShortcuts";
import {
  OPEN_INBOX_SHORTCUT,
  OPEN_QUICK_SWITCHER_SHORTCUT,
  OPEN_SETTINGS_SHORTCUT,
} from "@/app/keyboardShortcuts";
import {
  SHORTCUT_HUDDLE_RESET_NOTICE_KEY,
  SHORTCUT_STORAGE_KEY,
  resetShortcutBindingsForTest,
} from "@/app/shortcutBindings";
import { ShortcutsSection } from "./ShortcutsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});

let cleanup: (() => void) | null = null;

function render(
  desktop: boolean,
  platform: "mac" | "other" = "mac",
  locale: AppLocale | null = ko
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const section = createElement(ShortcutsSection, { desktop, platform });
  act(() =>
    root.render(
      locale === null ? section : createElement(LocaleProvider, { locale, children: section })
    )
  );
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return host;
}

// 함수 안에서는 선언 형이 쓰여서, 앞선 `cleanup = null` 뒤의 좁혀진 `null` 형을 피한다.
function disposeRendered() {
  cleanup?.();
  cleanup = null;
}

function click(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).click();
  });
}

function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

function setQuery(host: HTMLElement, value: string) {
  const input = host.querySelector<HTMLInputElement>('[data-testid="shortcut-search"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const rowIds = (host: HTMLElement) =>
  [...host.querySelectorAll("[data-shortcut-row]")].map((el) => el.getAttribute("data-shortcut-row"));
const live = (host: HTMLElement) => host.querySelector('[data-testid="shortcut-live"]')?.textContent ?? "";

beforeEach(() => {
  localStorage.clear();
  resetShortcutBindingsForTest();
});
afterEach(() => {
  cleanup?.();
  cleanup = null;
  localStorage.clear();
  resetShortcutBindingsForTest();
});

describe("설정 › 단축키 (#3281)", () => {
  it("목록은 도움말과 같은 등록표의 모든 줄이고, 데스크탑에는 터미널 표의 나머지가 붙는다", () => {
    const desktop = render(true);
    const ids = rowIds(desktop);
    for (const shortcut of REGISTERED_SHORTCUTS) expect(ids).toContain(shortcut.id);
    const terminalOnly = TERMINAL_APP_BINDINGS.filter(
      (b) => !REGISTERED_SHORTCUTS.some((s) => s.id === b.id)
    );
    expect(ids.length).toBe(REGISTERED_SHORTCUTS.length + terminalOnly.length);
    // ⌘B는 한 번만 적힌다.
    expect(ids.filter((id) => id?.endsWith("toggle-sidebar")).length).toBe(1);
  });

  it("웹에서도 데스크탑 전용 키를 보이되 「데스크탑 전용」으로 표시하고 터미널 안내는 없다", () => {
    const web = render(false);
    const row = web.querySelector('[data-shortcut-row="terminal:jump-palette"]');
    expect(row?.textContent).toContain("데스크탑 전용");
    expect(row?.textContent).not.toContain("앱이 받는");
    expect(web.textContent).toContain("이 브라우저에서는 동작하지 않아요");
    expect(web.querySelector('[data-shortcut-row="toggle-sidebar"]')?.textContent).not.toContain("터미널");
  });

  it("데스크탑에서는 터미널 묶음 머리말이 통과 규칙을 한 번 말하고, 줄마다 되풀이하지 않는다", () => {
    const desktop = render(true);
    const heading = desktop.textContent ?? "";
    expect(heading).toContain("터미널에 포커스가 있어도 앱이 받는 키예요");
    expect(heading.split("터미널에 포커스가 있어도 앱이 받는 키예요").length - 1).toBe(1);
    expect(desktop.querySelector('[data-shortcut-row="open-inbox"]')?.textContent).not.toContain("터미널");
  });

  it("데스크탑에서 ⌘B 줄은 터미널 동작을 고정으로 안내한다", () => {
    const desktop = render(true);
    const text = desktop.querySelector('[data-shortcut-row="toggle-sidebar"]')?.textContent ?? "";
    expect(text).toContain("터미널 안에서도 ⌘B로 접혀요");
    expect(text).toContain("Ctrl+B는 터미널이 받아요");
  });

  it("바꿀 수 있는 줄은 다섯 개이고 나머지는 고정이다", () => {
    const host = render(true);
    const rebindable = [...host.querySelectorAll('[data-rebindable="true"]')].map((el) =>
      el.getAttribute("data-shortcut-row")
    );
    expect(rebindable.sort()).toEqual(
      ["open-inbox", "open-new-dm", "open-quick-switcher", "open-settings", "toggle-sidebar"].sort()
    );
  });

  it("검색은 이름과 키(⌘ 표기·Ctrl 표기)로 거르고, 없으면 빈 상태를 말한다", () => {
    const host = render(true);
    setQuery(host, "인박스");
    expect(rowIds(host)).toEqual(["open-inbox"]);
    setQuery(host, "cmd+shift+a");
    expect(rowIds(host)).toEqual(["open-inbox"]);
    setQuery(host, "⌘,");
    expect(rowIds(host)).toEqual(["open-settings"]);
    setQuery(host, "zzzz");
    expect(rowIds(host)).toEqual([]);
    expect(host.querySelector('[data-testid="shortcut-empty"]')).not.toBeNull();
  });

  it("검색 중에는 걸러지지 않는 터미널 키 목록을 숨기고 비우면 되돌린다 (#3615)", () => {
    const host = render(true);
    const terminalRows = () => host.querySelectorAll('[data-testid="terminal-shortcut-row"]').length;
    expect(terminalRows()).toBeGreaterThan(0);
    setQuery(host, "zzzz");
    expect(terminalRows()).toBe(0);
    setQuery(host, "");
    expect(terminalRows()).toBeGreaterThan(0);
  });

  it("macOS 밖에서는 키캡을 Ctrl 표기로 적는다", () => {
    const host = render(false, "other");
    expect(host.querySelector('[data-shortcut-row="open-inbox"]')?.textContent).toContain("Ctrl+Shift+A");
  });

  it("변경 → 키 입력으로 바꾸고 낭독하며, 등록표 키캡·판정이 바뀐다. 초기화로 되돌린다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    expect(host.querySelector('[data-testid="shortcut-capture"]')).not.toBeNull();
    const ev = press({ key: "g", code: "KeyG", metaKey: true, shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧G"]);
    expect(host.querySelector('[data-testid="shortcut-capture"]')).toBeNull();
    expect(live(host)).toContain("바꿨어요");
    expect(host.querySelector('[data-shortcut-row="open-inbox"]')?.textContent).toContain("변경됨");

    click(host.querySelector('[data-testid="shortcut-reset-open-inbox"]'));
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);
    expect(host.querySelector('[data-testid="shortcut-reset-open-inbox"]')).toBeNull();
  });

  it("입력 중의 ⌘K는 팔레트로 새지 않는다(사건을 소비한다)", () => {
    const host = render(false);
    let leaked = false;
    const spy = () => {
      leaked = true;
    };
    window.addEventListener("keydown", spy);
    click(host.querySelector('[data-testid="shortcut-change-open-settings"]'));
    press({ key: "k", code: "KeyK", metaKey: true });
    window.removeEventListener("keydown", spy);
    expect(leaked).toBe(false);
  });

  it("충돌: 다른 항목의 키를 누르면 바꾸지 않고 경고한다. 서로 바꾸기를 고르면 맞바꾼다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-settings"]'));
    press({ key: "k", code: "KeyK", metaKey: true });
    expect(OPEN_SETTINGS_SHORTCUT.keycaps).toEqual(["⌘,"]);
    const notice = host.querySelector('[data-testid="shortcut-notice"]');
    expect(notice?.textContent).toContain("「찾거나 시키기 열기」");
    expect(live(host)).toContain("이미 「찾거나 시키기 열기」");
    click(host.querySelector('[data-testid="shortcut-swap"]'));
    expect(OPEN_SETTINGS_SHORTCUT.keycaps).toEqual(["⌘K"]);
    expect(OPEN_QUICK_SWITCHER_SHORTCUT.keycaps).toEqual(["⌘,"]);
  });

  it("충돌 알림에서 취소하면 아무것도 바뀌지 않는다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-settings"]'));
    press({ key: "k", code: "KeyK", metaKey: true });
    click(host.querySelector('[data-testid="shortcut-swap-cancel"]'));
    expect(OPEN_SETTINGS_SHORTCUT.keycaps).toEqual(["⌘,"]);
    expect(OPEN_QUICK_SWITCHER_SHORTCUT.keycaps).toEqual(["⌘K"]);
    expect(host.querySelector('[data-testid="shortcut-notice"]')).toBeNull();
  });

  it("예약 키(⌘Q)와 수식 없는 키는 막고, 입력은 계속된다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    press({ key: "q", code: "KeyQ", metaKey: true });
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);
    expect(host.querySelector('[data-testid="shortcut-notice"]')?.textContent).toContain("앱 종료");
    expect(host.querySelector('[data-testid="shortcut-capture"]')).not.toBeNull();
    press({ key: "x", code: "KeyX" });
    expect(host.querySelector('[data-testid="shortcut-notice"]')?.textContent).toContain("⌘ 키와 함께");
  });

  it("데스크탑에서 터미널 키(⌘J)는 막고 이유를 말한다", () => {
    const host = render(true);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    press({ key: "j", code: "KeyJ", metaKey: true });
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);
    expect(host.querySelector('[data-testid="shortcut-notice"]')?.textContent).toContain("세션 목록 열기");
  });

  it("Esc는 입력을 취소하고 낭독한다. 키는 그대로다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    const ev = press({ key: "Escape", code: "Escape" });
    expect(ev.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-testid="shortcut-capture"]')).toBeNull();
    expect(live(host)).toContain("취소");
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);
  });

  it("포커스가 입력 칸을 벗어나면 입력이 끝나고 낭독하며 남은 경고를 걷는다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    press({ key: "q", code: "KeyQ", metaKey: true });
    expect(host.querySelector('[data-testid="shortcut-notice"]')).not.toBeNull();
    const capture = host.querySelector('[data-testid="shortcut-capture"]') as HTMLElement;
    expect(document.activeElement).toBe(capture);
    act(() => capture.blur());
    expect(host.querySelector('[data-testid="shortcut-capture"]')).toBeNull();
    expect(host.querySelector('[data-testid="shortcut-notice"]')).toBeNull();
    expect(live(host)).toContain("포커스를 옮겨");
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);
  });

  it("버튼의 접근 이름은 화면에 보이는 글자로 시작한다", () => {
    const host = render(false);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    press({ key: "g", code: "KeyG", metaKey: true, shiftKey: true });
    const change = host.querySelector('[data-testid="shortcut-change-open-inbox"]') as HTMLElement;
    expect(change.textContent).toBe("변경");
    expect(change.getAttribute("aria-label")?.startsWith("변경")).toBe(true);
    const reset = host.querySelector('[data-testid="shortcut-reset-open-inbox"]') as HTMLElement;
    expect(reset.getAttribute("aria-label")?.startsWith(reset.textContent ?? "?")).toBe(true);
  });

  it("모두 초기화는 바꾼 키가 없으면 꺼져 있고, 있으면 전부 되돌린다", () => {
    const host = render(false);
    const reset = () => host.querySelector<HTMLButtonElement>('[data-testid="shortcut-reset-all"]') as HTMLButtonElement;
    expect(reset().disabled).toBe(true);
    click(host.querySelector('[data-testid="shortcut-change-open-inbox"]'));
    press({ key: "g", code: "KeyG", metaKey: true, shiftKey: true });
    expect(reset().disabled).toBe(false);
    click(reset());
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);
    expect(reset().disabled).toBe(true);
  });

  it("허들 단축키(⌘⇧H)와 겹치는 저장 조합이 있었으면 기본 키 복귀 안내를 한 번 보이고 닫으면 사라진다 (#6447)", () => {
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: { "open-inbox": { code: "KeyH", shift: true, alt: false } },
      })
    );
    resetShortcutBindingsForTest();

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(ShortcutsSection, { desktop: false, platform: "mac" }),
        })
      )
    );
    cleanup = () => {
      act(() => root.unmount());
      host.remove();
    };

    const banner = host.querySelector('[data-testid="huddle-shortcut-reset-notice"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("인박스 열기");
    expect(banner?.textContent).toContain("기본 키로 되돌렸어요");
    expect(OPEN_INBOX_SHORTCUT.keycaps).toEqual(["⌘⇧A"]);

    const closeBtn = banner?.querySelector("button") ?? null;
    click(closeBtn);
    expect(host.querySelector('[data-testid="huddle-shortcut-reset-notice"]')).toBeNull();

    // 닫은 뒤 다시 마운트해도 다시 뜨지 않는다.
    act(() => root.unmount());
    host.remove();
    cleanup = null;
    resetShortcutBindingsForTest();
    const host2 = render(false);
    expect(host2.querySelector('[data-testid="huddle-shortcut-reset-notice"]')).toBeNull();
  });

  it("허들 단축키(⌘⇧H · ⌘⇧Space)와 겹친 여러 항목이 있으면 바뀐 기능 이름을 모두 안내한다 (#6468)", () => {
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: {
          "open-inbox": { code: "KeyH", shift: true, alt: false },
          "open-settings": { code: "Space", shift: true, alt: false },
        },
      })
    );
    resetShortcutBindingsForTest();

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(ShortcutsSection, { desktop: false, platform: "mac" }),
        })
      )
    );
    cleanup = () => {
      act(() => root.unmount());
      host.remove();
    };

    const banner = host.querySelector('[data-testid="huddle-shortcut-reset-notice"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("설정 열기, 인박스 열기 단축키를 기본 키로 되돌렸어요.");
    expect(banner?.textContent).not.toContain("및");
  });

  it("한국어 복귀 안내는 셋일 때도 「A, B, C」 쉼표 나열을 글자 그대로 유지한다 (#6608 M-1)", () => {
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: {
          "open-inbox": { code: "KeyH", shift: true, alt: false },
          "open-settings": { code: "Space", shift: true, alt: false },
          "open-quick-switcher": { code: "KeyH", shift: true, alt: false },
        },
      })
    );
    resetShortcutBindingsForTest();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(ShortcutsSection, { desktop: false, platform: "mac" }),
        })
      )
    );
    cleanup = () => {
      act(() => root.unmount());
      host.remove();
    };
    const text = host.querySelector('[data-testid="huddle-shortcut-reset-notice"]')?.textContent ?? "";
    expect(text).toContain(
      "허들 단축키와 겹치던 찾거나 시키기 열기, 설정 열기, 인박스 열기 단축키를 기본 키로 되돌렸어요."
    );
    expect(text).not.toContain("및");
  });

  it("영어 화면 안내는 과거 · 수동 꼴이고 단수 · 복수를 가르며 기능 이름에도 한글이 0자다 (#6468 M-1 · #6545)", () => {
    // 1건(단수): was reset to its default because it overlapped a huddle shortcut.
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: { "open-inbox": { code: "KeyH", shift: true, alt: false } },
      })
    );
    resetShortcutBindingsForTest();
    const hostSingle = render(false, "mac", null);
    const singleText = hostSingle.querySelector('[data-testid="huddle-shortcut-reset-notice"]')?.textContent ?? "";
    expect(singleText).toContain("Open inbox was reset to its default because it overlapped a huddle shortcut.");
    expect(singleText).not.toMatch(/^Reset\b/);
    expect(singleText).not.toMatch(/[가-힣]/);

    // 설정 › 단축키 목록의 등록 행 이름 11건 모두 영어 화면에서 한글 0자이고 영어 검색이 맞는다.
    for (const shortcut of REGISTERED_SHORTCUTS) {
      const row = hostSingle.querySelector(`[data-shortcut-row="${shortcut.id}"]`);
      const label = row?.querySelector(".settings-row .text-body")?.textContent ?? "";
      expect(label.trim().length, `${shortcut.id} label`).toBeGreaterThan(0);
      expect(label, `${shortcut.id} label`).not.toMatch(/[가-힣]/);
    }
    setQuery(hostSingle, "Open inbox");
    expect(rowIds(hostSingle)).toEqual(["open-inbox"]);

    cleanup?.();
    cleanup = null;
    localStorage.clear();

    // 2건(복수): were reset to their defaults because they overlapped a huddle shortcut.
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: {
          "open-inbox": { code: "KeyH", shift: true, alt: false },
          "open-settings": { code: "Space", shift: true, alt: false },
        },
      })
    );
    resetShortcutBindingsForTest();
    const hostPlural = render(false, "mac", null);
    const pluralText = hostPlural.querySelector('[data-testid="huddle-shortcut-reset-notice"]')?.textContent ?? "";
    expect(pluralText).toContain("Open settings and Open inbox");
    expect(pluralText).toContain("were reset to their defaults because they overlapped a huddle shortcut.");
    expect(pluralText).not.toMatch(/^Reset\b/);
    expect(pluralText).not.toMatch(/[가-힣]/);
  });

  it("영어 화면에서 설정 › 단축키 전체(웹 · 데스크탑)의 본문 · 단추 · 접근성 라벨에 한글이 0자다 (#6608)", () => {
    for (const desktop of [false, true]) {
      const host = render(desktop, "mac", null);
      const text = host.textContent ?? "";
      expect(text, `desktop=${desktop} text`).toContain("Reset all");
      expect(text, `desktop=${desktop} text`).toContain("Navigation");
      expect(text, `desktop=${desktop} text`).toContain("Workspace and terminal");
      expect(text, `desktop=${desktop} text`).toContain("Default");
      expect(text, `desktop=${desktop} text`).toContain("Change");
      expect(text, `desktop=${desktop} text`).not.toMatch(/[가-힣]/);

      for (const el of host.querySelectorAll("[aria-label], [placeholder]")) {
        const aria = el.getAttribute("aria-label") ?? "";
        const placeholder = el.getAttribute("placeholder") ?? "";
        expect(aria, `desktop=${desktop} aria-label`).not.toMatch(/[가-힣]/);
        expect(placeholder, `desktop=${desktop} placeholder`).not.toMatch(/[가-힣]/);
      }
      cleanup?.();
      cleanup = null;
    }
  });

  it("단축키 복귀 안내의 기능 이름 목록은 화면 언어의 목록 꼴(Intl.ListFormat)을 따른다 (#6608)", async () => {
    const makeLocale = (lang: "ja-JP" | "zh-Hans" | "zh-Hant") =>
      createAppLocale(
        {
          readPreference: () => lang,
          writePreference: () => {},
          readDevice: () => ({ languages: [lang], timeZone: "Asia/Seoul" }),
        },
        {
          applyLang: () => {},
          pseudo: async () => ({ locale: lang, catalog: await loadMessageCatalog(lang) }),
        }
      );

    // 일본어(ja-JP) 2건: 일본어 목록 구분 글자 「、」가 나오고 손으로 이어 붙인 ", "가 나오지 않는다.
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: {
          "open-inbox": { code: "KeyH", shift: true, alt: false },
          "open-settings": { code: "Space", shift: true, alt: false },
        },
      })
    );
    resetShortcutBindingsForTest();
    const ja = await makeLocale("ja-JP");
    const hostJa = render(false, "mac", ja);
    const jaText = hostJa.querySelector('[data-testid="huddle-shortcut-reset-notice"]')?.textContent ?? "";
    expect(jaText).toContain("設定を開く、受信トレイを開く");
    expect(jaText).not.toContain(", ");
    expect(jaText).not.toMatch(/[가-힣]/);
    cleanup?.();
    cleanup = null;

    // 중국어 간체(zh-Hans) 3건: 「、」와 「和」로 이어진다.
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: {
          "open-inbox": { code: "KeyH", shift: true, alt: false },
          "open-settings": { code: "Space", shift: true, alt: false },
          "open-quick-switcher": { code: "KeyH", shift: true, alt: false },
        },
      })
    );
    resetShortcutBindingsForTest();
    const zhHans = await makeLocale("zh-Hans");
    const hostZhHans = render(false, "mac", zhHans);
    const zhHansText = hostZhHans.querySelector('[data-testid="huddle-shortcut-reset-notice"]')?.textContent ?? "";
    expect(zhHansText).toContain("、");
    expect(zhHansText).toContain("和");
    expect(zhHansText).not.toContain(", ");
    expect(zhHansText).not.toMatch(/[가-힣]/);
    disposeRendered();

    // 중국어 번체(zh-Hant) 3건: 「、」와 「和」로 이어진다.
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: {
          "open-inbox": { code: "KeyH", shift: true, alt: false },
          "open-settings": { code: "Space", shift: true, alt: false },
          "open-quick-switcher": { code: "KeyH", shift: true, alt: false },
        },
      })
    );
    resetShortcutBindingsForTest();
    const zhHant = await makeLocale("zh-Hant");
    const hostZhHant = render(false, "mac", zhHant);
    const zhHantText = hostZhHant.querySelector('[data-testid="huddle-shortcut-reset-notice"]')?.textContent ?? "";
    expect(zhHantText).toContain("、");
    expect(zhHantText).toContain("和");
    expect(zhHantText).not.toContain(", ");
    expect(zhHantText).not.toMatch(/[가-힣]/);
  });

  it("두 창 시험: 한 창에서 복귀 안내를 닫으면 이미 열린 다른 창의 안내도 걷힌다 (#6468)", async () => {
    localStorage.setItem(
      SHORTCUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        bindings: { "open-inbox": { code: "KeyH", shift: true, alt: false } },
      })
    );

    // 서로 독립된 메모리 상태를 가진 두 창(모듈 인스턴스 A · B)이 같은 localStorage를 공유한다.
    vi.resetModules();
    const windowABindings = await import("@/app/shortcutBindings");
    const windowALocale = await import("@/i18n/LocaleProvider");
    const windowASection = await import("./ShortcutsSection");

    vi.resetModules();
    const windowBBindings = await import("@/app/shortcutBindings");
    const windowBLocale = await import("@/i18n/LocaleProvider");
    const windowBSection = await import("./ShortcutsSection");

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);
    cleanup = () => {
      act(() => {
        rootA.unmount();
        rootB.unmount();
      });
      hostA.remove();
      hostB.remove();
      windowABindings.resetShortcutBindingsForTest();
      windowBBindings.resetShortcutBindingsForTest();
    };

    act(() => {
      rootA.render(
        createElement(windowALocale.LocaleProvider, {
          locale: ko,
          children: createElement(windowASection.ShortcutsSection, { desktop: false, platform: "mac" }),
        })
      );
      rootB.render(
        createElement(windowBLocale.LocaleProvider, {
          locale: ko,
          children: createElement(windowBSection.ShortcutsSection, { desktop: false, platform: "mac" }),
        })
      );
    });

    const bannerA = hostA.querySelector('[data-testid="huddle-shortcut-reset-notice"]');
    const bannerB = hostB.querySelector('[data-testid="huddle-shortcut-reset-notice"]');
    expect(bannerA?.textContent).toContain("인박스 열기");
    expect(bannerB?.textContent).toContain("인박스 열기");

    // 무관한 저장소 이벤트로는 다른 창의 안내가 걷히지 않는다.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "oort.unrelated.key",
          oldValue: "1",
          newValue: null,
          storageArea: localStorage,
        })
      );
    });
    expect(hostB.querySelector('[data-testid="huddle-shortcut-reset-notice"]')).not.toBeNull();

    // 창 A에서 닫기를 누르면 localStorage에서 안내 키가 지워지고, 브라우저가 창 B에 storage 이벤트를 전달한다.
    const oldValue = localStorage.getItem(SHORTCUT_HUDDLE_RESET_NOTICE_KEY);
    click(bannerA?.querySelector("button") ?? null);
    expect(hostA.querySelector('[data-testid="huddle-shortcut-reset-notice"]')).toBeNull();
    expect(localStorage.getItem(SHORTCUT_HUDDLE_RESET_NOTICE_KEY)).toBeNull();

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: SHORTCUT_HUDDLE_RESET_NOTICE_KEY,
          oldValue,
          newValue: null,
          storageArea: localStorage,
        })
      );
    });
    expect(hostB.querySelector('[data-testid="huddle-shortcut-reset-notice"]')).toBeNull();
  });
});
