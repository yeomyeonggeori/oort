// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { exportWebThemeFile } from "@momo/core/design/themeFile";
import { THEME_TRY_ON_DURATION_MS } from "@momo/core/design/themeTryOn";
import { USER_THEME_MAX, serializeUserThemes, WEB_USER_THEMES_ENTRY, type UserTheme } from "@momo/core/design/userTheme";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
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
import { TryOnHeadSlot } from "./TryOnHeadSlot";
import { resetTryOnSlotRegistryForTest } from "./tryOnSlot";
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

function TryOnTestHost() {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ThemeTryOnBar />
      <header className="channel-head flex items-center justify-between gap-3">
        <div className="channel-head-main flex items-center gap-2">
          <h1>general</h1>
        </div>
        <div className="channel-head-tools flex items-center gap-2">
          <TryOnHeadSlot />
          <button type="button" data-testid="header-search">
            검색
          </button>
        </div>
      </header>
    </div>
  );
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
  resetTryOnSlotRegistryForTest();
});

afterEach(() => {
  cleanup();
  resetThemeTryOnForTest();
  resetTryOnSlotRegistryForTest();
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

    render(wrap(<TryOnTestHost />));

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

    // 빛줄기와 대화 머리 안 알약이 보이고, 빛줄기를 누르면 알약 ↔ 칩으로 전환된다.
    const beam = screen.getByTestId("theme-try-on-beam");
    expect(beam).toBeTruthy();
    expect(screen.getByTestId("theme-try-on-beam-frame")).toBeTruthy();
    expect(beam.className).toContain("focus-visible:focus-ring");
    expect(beam.getAttribute("aria-label")).not.toContain("열기");
    expect(screen.getByTestId("theme-try-on-pill")).toBeTruthy();
    expect(screen.getByTestId("theme-try-on-name").textContent).toBe("박도윤 님의 세팅");
    expect(screen.getByTestId("theme-try-on-remaining").textContent).toBe("입어 보는 중 · 10:00");

    fireEvent.click(beam);
    expect(screen.queryByTestId("theme-try-on-pill")).toBeNull();
    expect(screen.getByTestId("theme-try-on-chip")).toBeTruthy();
    expect(screen.getByTestId("theme-try-on-beam-frame")).toBeTruthy();

    fireEvent.click(screen.getByTestId("theme-try-on-beam"));
    expect(screen.getByTestId("theme-try-on-pill")).toBeTruthy();
    expect(screen.queryByTestId("theme-try-on-chip")).toBeNull();

    // 9분 59초까지는 입어 보기 유지, 10분이 지나면 자동 복귀.
    act(() => {
      vi.advanceTimersByTime(THEME_TRY_ON_DURATION_MS - 1000);
    });
    expect(getThemeTryOn()).not.toBeNull();
    expect(screen.getByTestId("theme-try-on-remaining").textContent).toBe("입어 보는 중 · 0:01");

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

  it("내 파일 입어 보기는 글자 크기를 바꾸고 알약에 세팅 이름을 보이며, 남의 카드 입어 보기는 내 글자 크기를 지킨다", () => {
    updateAppearance({ theme: "dawnsky", scheme: "light", fontSize: "larger" });
    const ownFile = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: false });
    if (ownFile.kind !== "ready") throw new Error("expected ready");

    render(wrap(<TryOnTestHost />));

    act(() => {
      startThemeTryOn(ownFile.plan, ownFile.look.name, {
        key: "file:sea.oort-theme.json",
        text: SAMPLE_FILE,
        fileName: "sea.oort-theme.json",
        bytes: SAMPLE_FILE.length,
        keepFontSize: false,
        origin: { kind: "file", fileName: "sea.oort-theme.json" },
      });
    });
    expect(document.documentElement.getAttribute("data-font-size")).toBe("smaller");
    expect(screen.getByTestId("theme-try-on-name").textContent).toBe("바다 안개");
    expect(screen.getByTestId("theme-try-on-remaining").textContent).toContain("입어 보는 중 ·");
  });

  it("초점 순서 · 빛줄기 세 변(위 변 없음) · 떠 있는 dock 없음: 제목 → 알약(되돌리기 → 적용) → 머리 단추", async () => {
    const inspected = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: true });
    if (inspected.kind !== "ready") throw new Error("expected ready");

    const { container } = render(
      wrap(
        <div className="flex h-full min-h-0 flex-col">
          <ThemeTryOnBar />
          <div className="min-h-0 flex-1 overflow-y-auto" data-testid="app-body">
            <button type="button" data-testid="ade-summary">
              대기 중인 작업 2개
            </button>
            <header className="channel-head flex items-center justify-between gap-3">
              <button type="button" data-testid="head-title-btn">
                general
              </button>
              <div className="channel-head-tools flex items-center gap-2">
                <TryOnHeadSlot />
                <button type="button" data-testid="head-search">
                  검색
                </button>
              </div>
            </header>
          </div>
        </div>
      )
    );

    const focusableIds = () =>
      [...container.querySelectorAll<HTMLElement>("button:not([disabled])")]
        .filter((el) => el.tabIndex >= 0)
        .map((el) => el.dataset.testid);

    // 입어 보기 전: DOM 0 · Tab 정거장 0.
    expect(screen.queryByTestId("theme-try-on-beam")).toBeNull();
    expect(screen.queryByTestId("theme-try-on-head-slot")).toBeNull();
    expect(focusableIds()).toEqual(["ade-summary", "head-title-btn", "head-search"]);

    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:att-order",
        text: SAMPLE_FILE,
        fileName: "sea.oort-theme.json",
        bytes: SAMPLE_FILE.length,
        keepFontSize: true,
        origin: { kind: "received", from: "박지훈", receivedAtMs: 1_700_000_000_000 },
      });
    });

    // 첫 Tab은 빛줄기, 머리 차례는 제목 → 알약(되돌리기 → 적용) → 머리 단추.
    expect(focusableIds()).toEqual([
      "theme-try-on-beam",
      "ade-summary",
      "head-title-btn",
      "theme-try-on-revert",
      "theme-try-on-apply",
      "head-search",
    ]);

    // 떠 있는 dock은 더는 없다.
    expect(screen.queryByTestId("theme-try-on-dock")).toBeNull();
    expect(container.querySelector(".try-on-dock")).toBeNull();

    // 넓은 창 빛줄기는 세 변(아래 본체 + 왼 · 오른 span)만 갖고 위 변은 없다(Q4 가).
    const beam = screen.getByTestId("theme-try-on-beam");
    expect(beam.querySelectorAll(".try-on-beam-side")).toHaveLength(2);
    expect(beam.querySelector(".try-on-beam-side-top")).toBeNull();
    const leftSide = beam.querySelector<HTMLElement>(".try-on-beam-side-left");
    const rightSide = beam.querySelector<HTMLElement>(".try-on-beam-side-right");
    expect(leftSide).not.toBeNull();
    expect(rightSide).not.toBeNull();

    // 오른쪽 변을 누르면 알약 → 칩, 왼쪽 변을 누르면 다시 알약.
    fireEvent.click(rightSide!);
    expect(screen.queryByTestId("theme-try-on-pill")).toBeNull();
    expect(screen.getByTestId("theme-try-on-chip")).toBeTruthy();
    expect(beam.getAttribute("aria-expanded")).toBe("false");
    expect(focusableIds()).toEqual([
      "theme-try-on-beam",
      "ade-summary",
      "head-title-btn",
      "theme-try-on-chip",
      "head-search",
    ]);

    fireEvent.click(leftSide!);
    expect(screen.getByTestId("theme-try-on-pill")).toBeTruthy();
    expect(beam.getAttribute("aria-expanded")).toBe("true");

    // 적용하면 같은 머리 칸에 되돌리기 줄이 서고 빛줄기는 사라진다.
    fireEvent.click(screen.getByTestId("theme-try-on-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("theme-undo-bar")).toBeTruthy();
    });
    expect(screen.queryByTestId("theme-try-on-beam")).toBeNull();
    expect(container.querySelector(".try-on-dock")).toBeNull();
    expect(focusableIds()).toEqual([
      "ade-summary",
      "head-title-btn",
      "theme-undo-bar-revert",
      "theme-undo-bar-close",
      "head-search",
    ]);
  });

  it("긴 이름(28자, TRY_NIGHT)을 적용한 되돌리기 줄은 이름 칸만 줄이고 「적용했어요」 동사와 단추는 줄이지 않는다(한/영)", async () => {
    const LONG_NAME = "밤바다 Night Sea for 디자인팀 겨울 회의";
    expect(LONG_NAME.length).toBe(28);
    const LONG_FILE = JSON.stringify({
      format: "oort-theme",
      version: 1,
      id: "night-sea",
      name: LONG_NAME,
      extends: "oort:graphite",
      scheme: "dark",
      overrides: { dark: { ink: hex(0xf1, 0xf3, 0xf7) } },
      text: { density: "compact" },
    });

    const inspected = inspectThemeText(LONG_FILE, "night.oort-theme.json", LONG_FILE.length, { keepFontSize: true });
    if (inspected.kind !== "ready") throw new Error("expected ready");

    const { rerender } = render(wrap(<TryOnTestHost />));

    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:att-long",
        text: LONG_FILE,
        fileName: "night.oort-theme.json",
        bytes: LONG_FILE.length,
        keepFontSize: true,
        origin: { kind: "received", from: "박지훈", receivedAtMs: 1_700_000_000_000 },
      });
    });

    fireEvent.click(screen.getByTestId("theme-try-on-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("theme-undo-bar")).toBeTruthy();
    });

    const koLabel = screen.getByTestId("theme-undo-bar-label");
    const koName = screen.getByTestId("theme-undo-bar-name");
    const koStatus = screen.getByTestId("theme-undo-bar-status");
    expect(koLabel.className).toContain("min-w-0");
    expect(koLabel.className).toContain("flex-1");
    expect(koLabel.textContent).toBe(`${LONG_NAME} 적용했어요`);
    expect(koName.textContent).toBe(LONG_NAME);
    expect(koName.className).toContain("try-on-undo-name");
    expect(koStatus.textContent).toBe("적용했어요");
    expect(koStatus.className).toContain("shrink-0");
    expect(koStatus.className).toContain("whitespace-nowrap");
    expect(koName.compareDocumentPosition(koStatus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const actionsWrap = screen.getByTestId("theme-undo-bar-revert").parentElement!;
    expect(actionsWrap.className).toContain("shrink-0");
    expect(actionsWrap.contains(screen.getByTestId("theme-undo-bar-close"))).toBe(true);

    const enLocale = await createAppLocale(
      {
        readPreference: () => "en-US",
        writePreference: () => {},
        readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
      },
      { applyLang: () => {} }
    );
    rerender(
      <LocaleProvider locale={enLocale}>
        <TryOnTestHost />
      </LocaleProvider>
    );
    const enLabel = screen.getByTestId("theme-undo-bar-label");
    const enName = screen.getByTestId("theme-undo-bar-name");
    const enStatus = screen.getByTestId("theme-undo-bar-status");
    expect(enLabel.textContent).toBe(`Applied ${LONG_NAME}`);
    expect(enStatus.textContent).toBe("Applied");
    expect(enStatus.className).toContain("shrink-0");
    expect(enStatus.className).toContain("whitespace-nowrap");
    expect(enName.textContent).toBe(LONG_NAME);
    expect(enName.className).toContain("try-on-undo-name");
    expect(enStatus.compareDocumentPosition(enName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("입어 보기 알약에서 적용 뒤 「되돌리기」 한 번으로 원래 모양이 돌아오고 시간 제한 없는 되돌림 안내가 같은 칸에 선다", async () => {
    updateAppearance({ theme: "graphite", scheme: "light", density: "comfortable" });
    const inspected = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: true });
    if (inspected.kind !== "ready") throw new Error("expected ready");

    render(wrap(<TryOnTestHost />));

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

    fireEvent.click(screen.getByTestId("theme-undo-bar-revert"));

    expect(getAppearance().theme).toBe("graphite");
    expect(getAppearance().scheme).toBe("light");
    expect(getAppearance().density).toBe("comfortable");
    expect(getUserThemes()).toHaveLength(1);

    // 되돌림 알림이 같은 머리 칸에 서고, 닫기 전에는 사라지지 않는다.
    expect(screen.getByTestId("theme-reverted-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("theme-reverted-bar-close"));
    expect(screen.queryByTestId("theme-reverted-bar")).toBeNull();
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

    render(wrap(<TryOnTestHost />));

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
    const originNode = screen.getByTestId(`my-theme-origin-${stored.id}`);
    const receivedText = originNode.textContent ?? "";
    expect(receivedText).toContain("박도윤 님에게 받음");
    expect(receivedText).not.toMatch(/2023년?/);
    expect(originNode.className).not.toContain("truncate");
    expect(originNode.className).not.toContain("mt-0.5");
    expect(originNode.className).toContain("break-keep");
    const menuTrigger = screen.getByTestId(`my-theme-menu-${stored.id}`);
    expect(menuTrigger.parentElement?.contains(originNode)).toBe(false);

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
