// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { exportWebThemeFile } from "@momo/core/design/themeFile";
import { THEME_TRY_ON_DURATION_MS } from "@momo/core/design/themeTryOn";
import { USER_THEME_MAX, serializeUserThemes, WEB_USER_THEMES_ENTRY, type UserTheme } from "@momo/core/design/userTheme";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import {
  APPEARANCE_STORAGE_KEY,
  getAppearance,
  reloadAppearanceForTest,
  updateAppearance,
} from "@/design/theme";
import { THEME_CACHE_STORAGE_KEY } from "@/design/themeCache";
import {
  getThemeTryOn,
  resetThemeTryOnForTest,
  startThemeTryOn,
} from "@/design/themeTryOn";
import { getUserThemes, reloadUserThemesForTest } from "@/design/userThemes";
import { storeUserTheme } from "@/design/userThemesWrite";
import { ThemeTryOnBar } from "./ThemeTryOnBar";
import { inspectThemeText } from "./ThisSettingBody";
import MyThemesBody from "./MyThemesBody";

let locale: AppLocale;

const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;

const SAMPLE_FILE = JSON.stringify({
  format: "oort-theme",
  version: 1,
  id: "look",
  name: "바다 안개",
  extends: "oort:noeul",
  scheme: "dark",
  overrides: { dark: { ink: hex(0xf1, 0xf3, 0xf7) } },
  text: { density: "compact", fontSize: "smaller" },
});

function wrap(node: React.ReactNode) {
  return <LocaleProvider locale={locale}>{node}</LocaleProvider>;
}

beforeAll(async () => {
  locale = await koreanLocaleForTest();
}, 60_000);

beforeEach(() => {
  installWebLocks();
  localStorage.clear();
  reloadUserThemesForTest();
  reloadAppearanceForTest();
  resetThemeTryOnForTest();
});

afterEach(() => {
  cleanup();
  resetThemeTryOnForTest();
  uninstallTabLocks();
  vi.useRealTimers();
});

describe("세팅 입어 보기 · 되돌리기 · 출처 (#6245)", () => {
  it("입어 보기는 저장 0건이고, 10분이 지나거나 창을 닫으면(pagehide) 원래 모양으로 돌아온다", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));

    updateAppearance({ theme: "graphite", scheme: "light", density: "comfortable", fontSize: "larger" });
    const beforeAppearanceRaw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    const beforeThemesRaw = localStorage.getItem(WEB_USER_THEMES_ENTRY);
    const beforeCacheRaw = localStorage.getItem(THEME_CACHE_STORAGE_KEY);

    const inspected = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: true });
    if (inspected.kind !== "ready") throw new Error("expected ready");

    render(wrap(<ThemeTryOnBar />));

    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:att-1",
        text: SAMPLE_FILE,
        fileName: "sea.oort-theme.json",
        bytes: SAMPLE_FILE.length,
        keepFontSize: true,
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      });
    });

    // 화면 스탬프는 입어 보기 모양으로 바뀌되, 남의 카드(keepFontSize)라 글자 크기는 지킨다.
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.getAttribute("data-density")).toBe("compact");
    expect(document.documentElement.getAttribute("data-font-size")).toBe("larger");
    // 저장소 쓰기 0건 + 저장된 상태 불변.
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(beforeAppearanceRaw);
    expect(localStorage.getItem(WEB_USER_THEMES_ENTRY)).toBe(beforeThemesRaw);
    expect(localStorage.getItem(THEME_CACHE_STORAGE_KEY)).toBe(beforeCacheRaw);
    expect(getAppearance().theme).toBe("graphite");
    expect(getAppearance().scheme).toBe("light");

    // 빛줄기와 알약이 보이고, 빛줄기를 누르면 알약이 접혔다 열린다.
    expect(screen.getByTestId("theme-try-on-beam")).toBeTruthy();
    expect(screen.getByTestId("theme-try-on-pill")).toBeTruthy();
    expect(screen.getByTestId("theme-try-on-name").textContent).toContain("바다 안개");
    expect(screen.getByTestId("theme-try-on-remaining").textContent).toContain("10:00");

    fireEvent.click(screen.getByTestId("theme-try-on-beam"));
    expect(screen.queryByTestId("theme-try-on-pill")).toBeNull();
    fireEvent.click(screen.getByTestId("theme-try-on-beam"));
    expect(screen.getByTestId("theme-try-on-pill")).toBeTruthy();

    // 9분 59초까지는 입어 보기 유지, 10분이 지나면 자동 복귀.
    act(() => {
      vi.advanceTimersByTime(THEME_TRY_ON_DURATION_MS - 1000);
    });
    expect(getThemeTryOn()).not.toBeNull();
    expect(screen.getByTestId("theme-try-on-remaining").textContent).toContain("0:01");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(getThemeTryOn()).toBeNull();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.getAttribute("data-density")).toBe("comfortable");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(beforeAppearanceRaw);
    expect(localStorage.getItem(WEB_USER_THEMES_ENTRY)).toBe(beforeThemesRaw);

    // 다시 입어 본 뒤 창 닫기(pagehide)로도 저장 0건 + 원래 모양 복귀.
    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:att-1",
        text: SAMPLE_FILE,
        fileName: "sea.oort-theme.json",
        bytes: SAMPLE_FILE.length,
        keepFontSize: true,
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      });
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(getThemeTryOn()).toBeNull();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(beforeAppearanceRaw);
    expect(localStorage.getItem(WEB_USER_THEMES_ENTRY)).toBe(beforeThemesRaw);
  });

  it("내 파일 입어 보기는 글자 크기를 바꾸고, 남의 카드 입어 보기는 내 글자 크기를 지킨다", () => {
    updateAppearance({ theme: "dawnsky", scheme: "light", fontSize: "larger" });
    const ownFile = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: false });
    if (ownFile.kind !== "ready") throw new Error("expected ready");

    startThemeTryOn(ownFile.plan, ownFile.look.name, {
      key: "file:sea.oort-theme.json",
      text: SAMPLE_FILE,
      fileName: "sea.oort-theme.json",
      bytes: SAMPLE_FILE.length,
      keepFontSize: false,
      origin: { kind: "file", fileName: "sea.oort-theme.json" },
    });
    expect(document.documentElement.getAttribute("data-font-size")).toBe("smaller");
  });

  it("입어 보기 알약에서 적용 뒤 「되돌리기」 한 번으로 적용 전 모양이 돌아오고 저장한 내 테마는 남는다", async () => {
    updateAppearance({ theme: "graphite", scheme: "light", density: "comfortable" });
    const inspected = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: true });
    if (inspected.kind !== "ready") throw new Error("expected ready");

    render(wrap(<ThemeTryOnBar />));

    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:att-2",
        text: SAMPLE_FILE,
        fileName: "sea.oort-theme.json",
        bytes: SAMPLE_FILE.length,
        keepFontSize: true,
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      });
    });

    fireEvent.click(screen.getByTestId("theme-try-on-apply"));

    await waitFor(() => {
      expect(getThemeTryOn()).toBeNull();
      expect(getAppearance().scheme).toBe("dark");
      expect(getAppearance().density).toBe("compact");
    });

    const savedThemes = getUserThemes();
    expect(savedThemes).toHaveLength(1);
    expect(savedThemes[0].origin).toEqual({ kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 });

    // 「되돌리기」 한 번으로 적용 전 모양으로 복귀하되, 저장된 내 테마 항목은 남는다.
    fireEvent.click(screen.getByTestId("theme-undo-bar-revert"));

    expect(getAppearance().theme).toBe("graphite");
    expect(getAppearance().scheme).toBe("light");
    expect(getAppearance().density).toBe("comfortable");
    expect(getUserThemes()).toHaveLength(1);
  });

  it("20개가 찬 상태에서 입어 보기 알약 「적용」을 누르면 기존 항목과 모양 모두 변화 0이다", async () => {
    const full: UserTheme[] = Array.from({ length: USER_THEME_MAX }, (_, idx) => ({
      id: `mine-${idx + 1}`,
      name: `테마 ${idx + 1}`,
      base: "dawnsky",
      signal: null,
      overrides: { dark: { ink: hex(0xf0, 0xf0, 0xf2) } },
    }));
    localStorage.setItem(WEB_USER_THEMES_ENTRY, serializeUserThemes(full));
    reloadUserThemesForTest();
    updateAppearance({ theme: "graphite", scheme: "light" });

    const inspected = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: true });
    if (inspected.kind !== "ready") throw new Error("expected ready");

    render(wrap(<ThemeTryOnBar />));

    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:att-full",
        text: SAMPLE_FILE,
        fileName: "sea.oort-theme.json",
        bytes: SAMPLE_FILE.length,
        keepFontSize: true,
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      });
    });

    fireEvent.click(screen.getByTestId("theme-try-on-apply"));

    await waitFor(() => {
      expect(screen.getByTestId("theme-try-on-error")).toBeTruthy();
    });
    expect(getUserThemes()).toHaveLength(USER_THEME_MAX);
    expect(getAppearance().theme).toBe("graphite");
  });

  it("받은 세팅을 고쳐 저장하면 출처 줄이 「내 것 · …에서 시작」으로 바뀌고, 다시 내보낼 때 원래 사람 이름을 싣지 않는다", async () => {
    const stored = await storeUserTheme(
      {
        id: "pending",
        name: "바다 안개",
        base: "dawnsky",
        signal: null,
        overrides: { dark: { ink: hex(0xf1, 0xf3, 0xf7) } },
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      },
      { create: true }
    );
    if (!stored.ok) throw new Error(stored.reason);

    const { rerender } = render(wrap(<MyThemesBody />));
    expect(screen.getByTestId(`my-theme-origin-${stored.id}`).textContent).toContain("박도윤 님에게 받음");

    // 색을 고쳐 저장(편집기가 호출하는 storeUserTheme과 동일한 경로).
    const before = getUserThemes().find((item) => item.id === stored.id)!;
    const edited = await storeUserTheme(
      {
        id: before.id,
        name: before.name,
        base: before.base,
        signal: before.signal,
        overrides: { dark: { ink: hex(0xe6, 0xec, 0xf5) } },
      },
      { create: false }
    );
    expect(edited.ok).toBe(true);

    rerender(wrap(<MyThemesBody />));
    const originText = screen.getByTestId(`my-theme-origin-${stored.id}`).textContent ?? "";
    expect(originText).toContain("내 것");
    expect(originText).toContain("박도윤 님의 세팅에서 시작");

    // 다시 내보낼 때 원래 사람의 이름 · 출처가 파일에 실리지 않는다.
    const current = getUserThemes().find((item) => item.id === stored.id)!;
    updateAppearance({ theme: `user:${stored.id}` });
    const exported = exportWebThemeFile(getAppearance(), current, current.name);
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.text).not.toContain("박도윤");
      expect(exported.text).not.toContain("origin");
    }
  });
});
