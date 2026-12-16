// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { reloadAppearanceForTest } from "@/design/theme";
import { resetThemeTryOnForTest, startThemeTryOn } from "@/design/themeTryOn";
import { reloadUserThemesForTest } from "@/design/userThemes";
import { ThemeTryOnBar } from "./ThemeTryOnBar";
import { TryOnHeadSlot } from "./TryOnHeadSlot";
import {
  TRY_ON_CHIP_WIDTH,
  TRY_ON_COMPACT_WIDTH,
  TRY_ON_PHONE_CHIP_SIZE,
  TRY_ON_PHONE_QUERY,
  TRY_ON_PILL_WIDTH,
  measureHeaderSpareWidth,
  pickTryOnHeadForm,
  resetTryOnSlotRegistryForTest,
} from "./tryOnSlot";
import { inspectThemeText } from "./ThisSettingBody";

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
  text: { density: "compact" },
});

function wrap(node: React.ReactNode) {
  return <LocaleProvider locale={locale}>{node}</LocaleProvider>;
}

function startSampleTryOn() {
  const inspected = inspectThemeText(SAMPLE_FILE, "sea.oort-theme.json", SAMPLE_FILE.length, { keepFontSize: true });
  if (inspected.kind !== "ready") throw new Error("expected ready");
  act(() => {
    startThemeTryOn(inspected.plan, inspected.look.name, {
      key: "card:att-slot",
      text: SAMPLE_FILE,
      fileName: "sea.oort-theme.json",
      bytes: SAMPLE_FILE.length,
      keepFontSize: true,
      origin: { kind: "received", from: "박지훈", receivedAtMs: 1_700_000_000_000 },
    });
  });
}

function mockMatchMedia(queries: Readonly<Record<string, boolean>>) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: Boolean(queries[query]),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() {
      return {};
    },
  };
}

function setBox(
  el: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
  scrollWidth = rect.width
) {
  Object.defineProperty(el, "clientWidth", { configurable: true, value: rect.width });
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  el.getBoundingClientRect = () => makeRect(rect.left, rect.top, rect.width, rect.height);
}

function intersectionArea(a: DOMRect, b: DOMRect): number {
  const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return x * y;
}

const originalMatchMedia = window.matchMedia;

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
  mockMatchMedia({});
});

afterEach(() => {
  cleanup();
  resetThemeTryOnForTest();
  resetTryOnSlotRegistryForTest();
  uninstallTabLocks();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  });
});

describe("입어 보기 대화 머리 안 알약 · 검수가 잴 숫자 (#6245 ②)", () => {
  it("좁은 머리 단계 규칙: 322 → 236 → 칩, 빛줄기 접힘은 칩, 폰 폭(< 600px)은 늘 칩", () => {
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: TRY_ON_PILL_WIDTH, kind: "try-on" })).toBe("pill");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: TRY_ON_PILL_WIDTH - 1, kind: "try-on" })).toBe("compact");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: TRY_ON_COMPACT_WIDTH, kind: "try-on" })).toBe("compact");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: TRY_ON_COMPACT_WIDTH - 1, kind: "try-on" })).toBe("chip");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: 0, kind: "try-on" })).toBe("chip");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: false, availableWidth: 800, kind: "try-on" })).toBe("chip");
    expect(pickTryOnHeadForm({ isPhone: true, pillOpen: true, availableWidth: 800, kind: "try-on" })).toBe("chip");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: TRY_ON_COMPACT_WIDTH, kind: "undo" })).toBe("pill");
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: TRY_ON_COMPACT_WIDTH - 1, kind: "undo" })).toBe("chip");
  });

  it("실제 시안 장면(B1 · B2 · B2b · B5 · 900 스레드 · 인박스)의 머리 남는 폭이 규격 꼴과 겹침 0을 지킨다", () => {
    const scenarios = [
      // B1: 1280 #general (머리 948, 패딩 24+18=42 → 안쪽 906, 아이콘 18 + 틈 8 + 제목 56 = 82, 단추 168) → 알약(322)
      { name: "B1 1280 #general", headW: 948, titleW: 56, toolsW: 168, want: "pill" as const, slotW: TRY_ON_PILL_WIDTH },
      // B2: 900 #general (머리 568, 안쪽 526, 제목 56, 단추 168) → 줄인 알약(236)
      { name: "B2 900 #general", headW: 568, titleW: 56, toolsW: 168, want: "compact" as const, slotW: TRY_ON_COMPACT_WIDTH },
      // B2b: 900 긴 제목 #2026-하반기-릴리스-준비-회고 (제목 본래 폭 234 지킴, 남는 자리 78) → 칩(78)
      { name: "B2b 900 긴 제목", headW: 568, titleW: 234, toolsW: 168, want: "chip" as const, slotW: TRY_ON_CHIP_WIDTH },
      // B5: 1280 스레드 열림 #엔진 (머리 628, 안쪽 586, 제목 32) → 알약(322)
      { name: "B5 1280 스레드 #엔진", headW: 628, titleW: 32, toolsW: 168, want: "pill" as const, slotW: TRY_ON_PILL_WIDTH },
      // B5: 1280 스레드 열림 #general (머리 628, 안쪽 586, 제목 56) → 줄인 알약(236)
      { name: "B5 1280 스레드 #general", headW: 628, titleW: 56, toolsW: 168, want: "compact" as const, slotW: TRY_ON_COMPACT_WIDTH },
      // 900 스레드 옆 (머리 368, 안쪽 326, 제목 56, 좁은 단추 134) → 칩(78)
      { name: "900 스레드 옆", headW: 368, titleW: 56, toolsW: 134, want: "chip" as const, slotW: TRY_ON_CHIP_WIDTH },
    ];

    for (const s of scenarios) {
      const header = document.createElement("header");
      header.className = "channel-head";

      const main = document.createElement("div");
      main.className = "channel-head-main";
      const icon = document.createElement("span");
      const body = document.createElement("div");
      body.className = "channel-head-body";
      const h1 = document.createElement("h1");
      h1.textContent = s.name;
      const tail = document.createElement("div");
      tail.className = "channel-head-tail";
      tail.textContent = "팀 전체 공지와 이야기";
      body.append(h1, tail);
      main.append(icon, body);

      const toolsWrap = document.createElement("div");
      toolsWrap.className = "channel-head-tools";
      const slot = document.createElement("div");
      const controls = document.createElement("div");
      toolsWrap.append(slot, controls);
      header.append(main, toolsWrap);
      document.body.appendChild(header);

      const originalGetComputedStyle = window.getComputedStyle;
      const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
        const base = originalGetComputedStyle(el);
        if (el === header) {
          return { ...base, paddingLeft: "24px", paddingRight: "18px", columnGap: "12px", gap: "12px" } as CSSStyleDeclaration;
        }
        if (el === main || el === body || el === toolsWrap) {
          return { ...base, columnGap: "8px", gap: "8px" } as CSSStyleDeclaration;
        }
        return base;
      });

      const toolsRight = s.headW - 18;
      const controlsLeft = toolsRight - s.toolsW;
      const slotRight = controlsLeft - 8;
      const slotLeft = slotRight - s.slotW;

      setBox(header, { left: 0, top: 43, width: s.headW, height: 60 });
      setBox(main, { left: 24, top: 55, width: slotLeft - 36, height: 32 });
      setBox(icon, { left: 24, top: 61, width: 18, height: 18 });
      setBox(body, { left: 50, top: 59, width: slotLeft - 62, height: 22 });
      setBox(h1, { left: 50, top: 59, width: s.titleW, height: 22 }, s.titleW);
      setBox(tail, { left: 50 + s.titleW + 8, top: 62, width: 200, height: 18 });
      setBox(toolsWrap, { left: slotLeft, top: 54, width: s.slotW + 8 + s.toolsW, height: 32 });
      setBox(slot, { left: slotLeft, top: 54, width: s.slotW, height: 32 });
      setBox(controls, { left: controlsLeft, top: 57, width: s.toolsW, height: 32 });

      const spare = measureHeaderSpareWidth(slot);
      styleSpy.mockRestore();
      expect(spare, `${s.name} spare`).not.toBeNull();
      const chosen = pickTryOnHeadForm({
        isPhone: false,
        pillOpen: true,
        availableWidth: spare!,
        kind: "try-on",
      });
      expect(chosen, `${s.name} (spare=${spare})`).toBe(s.want);

      // 검수가 잴 숫자 #1 · #2: 머리 안 칸 ∩ 제목 상자 = 0, ∩ 머리 단추 = 0, ∩ 「새 메시지 N」(y=111) = 0.
      const slotRect = slot.getBoundingClientRect();
      const titleRect = h1.getBoundingClientRect();
      const controlsRect = controls.getBoundingClientRect();
      const jumpUnreadRect = makeRect(Math.round(s.headW / 2 - 61), 111, 122, 32);
      expect(intersectionArea(slotRect, titleRect), `${s.name} 제목 겹침`).toBe(0);
      expect(intersectionArea(slotRect, controlsRect), `${s.name} 단추 겹침`).toBe(0);
      expect(intersectionArea(slotRect, jumpUnreadRect), `${s.name} 새 메시지 겹침`).toBe(0);

      header.remove();
    }
  });

  it("390 폰 폭: 안 보이는 빛줄기 누름 면(.try-on-beam-hit)은 DOM에 없고, 44×44 원형 칩을 누르면 아래 시트가 열리며 Esc로 닫으면 칩으로 초점이 돌아온다", async () => {
    mockMatchMedia({ [TRY_ON_PHONE_QUERY]: true });

    const { container } = render(
      wrap(
        <>
          <ThemeTryOnBar />
          <header className="channel-head flex items-center justify-between gap-2">
            <h1>general</h1>
            <div className="channel-head-tools flex items-center gap-2">
              <TryOnHeadSlot />
              <button type="button" data-testid="head-more">
                더보기
              </button>
            </div>
          </header>
        </>
      )
    );

    startSampleTryOn();

    // 검수가 잴 숫자 #4: 빛줄기 틀은 있되, 안 보이는 누름 면(.try-on-beam-hit)은 DOM에 0건.
    expect(screen.getByTestId("theme-try-on-beam-frame")).toBeTruthy();
    expect(screen.queryByTestId("theme-try-on-beam")).toBeNull();
    expect(container.querySelector(".try-on-beam-hit")).toBeNull();

    // 보이는 44×44 원형 칩 = 누름 면.
    const chip = screen.getByTestId("theme-try-on-chip");
    expect(chip.className).toContain("try-on-head-chip-phone");
    expect(chip.className).toContain("tap-target");
    expect(TRY_ON_PHONE_CHIP_SIZE).toBe(44);
    expect(chip.getAttribute("aria-expanded")).toBe("false");

    // 칩을 누르면 아래 시트가 열리고 「적용」 단추에 초점이 앉는다(48px 시트 단추).
    fireEvent.click(chip);
    const sheet = await screen.findByTestId("theme-try-on-sheet");
    expect(sheet.className).toContain("try-on-sheet");
    const applyBtn = screen.getByTestId("theme-try-on-apply");
    const revertBtn = screen.getByTestId("theme-try-on-revert");
    expect(applyBtn.className).toContain("try-on-sheet-action");
    expect(revertBtn.className).toContain("try-on-sheet-action");
    await waitFor(() => {
      expect(document.activeElement).toBe(applyBtn);
    });

    // Esc로 닫으면 시트가 닫히고 초점이 칩으로 돌아온다(검수가 잴 숫자 #5).
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("theme-try-on-sheet")).toBeNull();
    });
    expect(document.activeElement).toBe(chip);
  });

  it("넓은 창 칩을 누르면 작은 창(Popover)이 열려 적용 · 되돌리기를 보이고, Esc로 닫으면 초점이 칩으로 돌아온다", async () => {
    render(
      wrap(
        <>
          <ThemeTryOnBar />
          <header className="flex items-center justify-between gap-2">
            <h1>에이전트</h1>
            <TryOnHeadSlot />
          </header>
        </>
      )
    );

    startSampleTryOn();
    // 빛줄기를 눌러 넓은 창 칩 상태로 전환.
    fireEvent.click(screen.getByTestId("theme-try-on-beam"));
    const chip = screen.getByTestId("theme-try-on-chip");
    expect(chip.className).toContain("try-on-head-chip");

    fireEvent.click(chip);
    const popover = await screen.findByTestId("theme-try-on-popover");
    expect(popover).toBeTruthy();
    const applyBtn = screen.getByTestId("theme-try-on-apply");
    expect(screen.getByTestId("theme-try-on-revert")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(applyBtn);
    });

    fireEvent.keyDown(popover, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("theme-try-on-popover")).toBeNull();
    });
    expect(document.activeElement).toBe(chip);
  });

  it("덮는 판(스레드 · 관제 서랍 · 터미널 전체 화면)이 열리면 칸이 덮은 판 머리로 옮겨 가고 중복 0을 지킨다", () => {
    const { rerender } = render(
      wrap(
        <>
          <header data-testid="route-header">
            <h1>general</h1>
            <TryOnHeadSlot layer="route" />
          </header>
        </>
      )
    );

    startSampleTryOn();
    expect(screen.getAllByTestId("theme-try-on-head-slot")).toHaveLength(1);
    expect(screen.getByTestId("route-header").contains(screen.getByTestId("theme-try-on-head-slot"))).toBe(true);

    // 스레드 덮는 판이 열리면 스레드 머리로 옮겨 간다.
    rerender(
      wrap(
        <>
          <header data-testid="route-header">
            <h1>general</h1>
            <TryOnHeadSlot layer="route" />
          </header>
          <header data-testid="thread-overlay-header">
            <h2>스레드</h2>
            <TryOnHeadSlot layer="pane-overlay" />
          </header>
        </>
      )
    );
    expect(screen.getAllByTestId("theme-try-on-head-slot")).toHaveLength(1);
    expect(
      screen.getByTestId("thread-overlay-header").contains(screen.getByTestId("theme-try-on-head-slot"))
    ).toBe(true);

    // 관제 서랍이 그 위를 덮으면 관제 서랍 머리로 옮겨 간다.
    rerender(
      wrap(
        <>
          <header data-testid="route-header">
            <h1>general</h1>
            <TryOnHeadSlot layer="route" />
          </header>
          <header data-testid="thread-overlay-header">
            <h2>스레드</h2>
            <TryOnHeadSlot layer="pane-overlay" />
          </header>
          <header data-testid="ade-drawer-header">
            <h2>작업 목록</h2>
            <TryOnHeadSlot layer="drawer-overlay" />
          </header>
        </>
      )
    );
    expect(screen.getAllByTestId("theme-try-on-head-slot")).toHaveLength(1);
    expect(
      screen.getByTestId("ade-drawer-header").contains(screen.getByTestId("theme-try-on-head-slot"))
    ).toBe(true);

    // 덮는 판이 닫히면 원래 라우트 머리로 돌아온다.
    rerender(
      wrap(
        <>
          <header data-testid="route-header">
            <h1>general</h1>
            <TryOnHeadSlot layer="route" />
          </header>
        </>
      )
    );
    expect(screen.getAllByTestId("theme-try-on-head-slot")).toHaveLength(1);
    expect(screen.getByTestId("route-header").contains(screen.getByTestId("theme-try-on-head-slot"))).toBe(true);
  });
});
