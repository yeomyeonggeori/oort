// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { captureAppearance, reloadAppearanceForTest } from "@/design/theme";
import {
  getAppliedUndo,
  recordAppliedUndo,
  resetThemeTryOnForTest,
  startThemeTryOn,
  suggestionKey,
} from "@/design/themeTryOn";
import { reloadUserThemesForTest } from "@/design/userThemes";
import { ThemeTryOnBar } from "./ThemeTryOnBar";
import { TryOnHeadSlot } from "./TryOnHeadSlot";
import {
  TRY_ON_CHIP_WIDTH,
  TRY_ON_COMPACT_WIDTH,
  TRY_ON_ICON_CHIP_WIDTH,
  TRY_ON_PHONE_CHIP_SIZE,
  TRY_ON_PHONE_QUERY,
  TRY_ON_PILL_WIDTH,
  TRY_ON_UNDO_CHIP_WIDTH,
  measureHeaderSpareWidth,
  pickTryOnChipDensity,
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
    expect(sheet.getAttribute("data-dialog-variant")).toBe("sheet");
    expect(sheet.className).toContain("try-on-sheet");
    expect(sheet.className).toContain("sheet-panel");
    expect(sheet.className).not.toContain("dialog-panel-width");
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

  it("r4 High 1 회귀: 도구가 둘째 줄로 감겼더라도 제목과 단추의 한 줄 폭을 빼서 알약 → 줄인 알약 → 칩 → 아이콘으로 줄어든다", () => {
    // 1) 900 #general에서 초기 렌더 때 channel-head-tools가 둘째 줄(top=86)로 내려간 상태.
    //    예전 코드는 위쪽 channel-head-main(bottom=77 <= 86+2)을 건너뛰어 spare=353(큰 알약)으로 오판했다.
    const header = document.createElement("header");
    header.className = "channel-head";
    const main = document.createElement("div");
    main.className = "channel-head-main";
    const icon = document.createElement("span");
    const body = document.createElement("div");
    body.className = "channel-head-body";
    const h1 = document.createElement("h1");
    h1.textContent = "general";
    body.append(h1);
    main.append(icon, body);

    const toolsWrap = document.createElement("div");
    toolsWrap.className = "channel-head-tools";
    const slot = document.createElement("div");
    const controls = document.createElement("div");
    const btnGroup = document.createElement("div");
    controls.append(btnGroup);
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
      if (el === controls) {
        return {
          ...base,
          display: "flex",
          flexDirection: "row",
          flexWrap: "wrap",
          columnGap: "4px",
          gap: "4px",
        } as CSSStyleDeclaration;
      }
      return base;
    });

    // toolsWrap이 둘째 줄(top=86)에 있고, controls까지 일시적으로 120px로 줄바꿈된 상황에서도 한 줄 폭(168px)을 쓴다.
    setBox(header, { left: 0, top: 43, width: 568, height: 72 });
    setBox(main, { left: 24, top: 49, width: 526, height: 28 });
    setBox(icon, { left: 24, top: 54, width: 18, height: 18 });
    setBox(body, { left: 50, top: 52, width: 500, height: 22 });
    setBox(h1, { left: 50, top: 52, width: 56, height: 22 }, 56);
    setBox(toolsWrap, { left: 60, top: 86, width: 490, height: 32 });
    setBox(slot, { left: 60, top: 86, width: 323, height: 32 });
    setBox(controls, { left: 391, top: 86, width: 120, height: 64 });
    setBox(btnGroup, { left: 391, top: 86, width: 168, height: 32 });

    const spare900 = measureHeaderSpareWidth(slot);
    expect(spare900).toBe(526 - (18 + 8 + 56) - 12 - 168 - 8); // 256
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: spare900!, kind: "try-on" })).toBe(
      "compact"
    );

    // 2) 1280 에이전트 화면(r4 캡처 3): 오른쪽 행동 묶음이 둘째 줄로 감겼어도 왼쪽 제목+설명(520px)을 빼서 칩(91px)을 고른다.
    const agentHeader = document.createElement("header");
    const agentRow = document.createElement("div");
    const agentLeft = document.createElement("div");
    const agentH1 = document.createElement("h1");
    agentH1.textContent = "에이전트";
    const agentDesc = document.createElement("p");
    agentDesc.textContent = "워크스페이스 에이전트를 만들고, 상태와 기억, 작업 이력을 한 곳에서 봐요.";
    agentLeft.append(agentH1, agentDesc);

    const agentActions = document.createElement("div");
    const agentSlot = document.createElement("div");
    const agentCount = document.createElement("span");
    const agentInvite = document.createElement("button");
    const agentCreate = document.createElement("button");
    agentActions.append(agentSlot, agentCount, agentInvite, agentCreate);
    agentRow.append(agentLeft, agentActions);
    agentHeader.append(agentRow);
    document.body.appendChild(agentHeader);

    styleSpy.mockImplementation((el: Element) => {
      const base = originalGetComputedStyle(el);
      if (el === agentRow || el === agentActions) {
        return { ...base, display: "flex", flexDirection: "row", flexWrap: "wrap", columnGap: "12px", gap: "12px" } as CSSStyleDeclaration;
      }
      return base;
    });

    setBox(agentRow, { left: 0, top: 0, width: 916, height: 96 });
    setBox(agentLeft, { left: 0, top: 0, width: 520, height: 42 });
    setBox(agentActions, { left: 0, top: 54, width: 640, height: 32 });
    setBox(agentSlot, { left: 0, top: 54, width: 323, height: 32 });
    setBox(agentCount, { left: 335, top: 60, width: 25, height: 18 });
    setBox(agentInvite, { left: 372, top: 54, width: 112, height: 32 });
    setBox(agentCreate, { left: 496, top: 54, width: 110, height: 32 });

    const spareAgent = measureHeaderSpareWidth(agentSlot);
    expect(spareAgent).toBe(916 - 520 - 12 - (25 + 112 + 110) - 12 * 3); // 101
    expect(pickTryOnHeadForm({ isPhone: false, pillOpen: true, availableWidth: spareAgent!, kind: "try-on" })).toBe(
      "chip"
    );
    expect(pickTryOnChipDensity({ isPhone: false, availableWidth: spareAgent!, kind: "try-on", labeledWidth: 88 })).toBe(
      "labeled"
    );
    // 큰 글자에서 남는 폭이 54px로 줄면 아이콘 전용(32×32)으로 한 단계 더 줄어든다.
    expect(pickTryOnChipDensity({ isPhone: false, availableWidth: 54, kind: "try-on", labeledWidth: 92 })).toBe(
      "icon"
    );
    expect(TRY_ON_ICON_CHIP_WIDTH).toBe(32);

    // 3) 인박스: FilterTabs가 알약 없이 한 줄에 들어가면(536 >= 80+12+380) 밀려 내려갔더라도 뺀다.
    //    반대로 알약 없이도 한 줄에 못 들어가면(400 < 80+12+380) 건너뛰어 첫 줄 남는 폭을 쓴다.
    const inboxHeader = document.createElement("header");
    const inboxTitle = document.createElement("div");
    const inboxH1 = document.createElement("h1");
    inboxH1.textContent = "인박스";
    inboxTitle.append(inboxH1);
    const inboxSlot = document.createElement("div");
    const inboxTabs = document.createElement("div");
    inboxHeader.append(inboxTitle, inboxSlot, inboxTabs);
    document.body.appendChild(inboxHeader);

    styleSpy.mockImplementation((el: Element) => {
      const base = originalGetComputedStyle(el);
      if (el === inboxHeader) {
        return { ...base, paddingLeft: "16px", paddingRight: "16px", columnGap: "12px", gap: "12px" } as CSSStyleDeclaration;
      }
      return base;
    });

    setBox(inboxHeader, { left: 0, top: 0, width: 568, height: 84 }); // inner 536
    setBox(inboxTitle, { left: 16, top: 8, width: 80, height: 24 });
    setBox(inboxSlot, { left: 180, top: 8, width: 323, height: 32 });
    setBox(inboxTabs, { left: 16, top: 48, width: 380, height: 28 }); // 알약 때문에 밀림
    expect(measureHeaderSpareWidth(inboxSlot)).toBe(536 - 80 - 380 - 24); // 52 → 아이콘 전용으로 줄어 한 줄 복구

    setBox(inboxHeader, { left: 0, top: 0, width: 432, height: 84 }); // inner 400 (< 80+12+380=472)
    expect(measureHeaderSpareWidth(inboxSlot)).toBe(400 - 80 - 12); // 308 → 이미 2줄인 탭은 제외

    styleSpy.mockRestore();
    header.remove();
    agentHeader.remove();
    inboxHeader.remove();
  });

  it("폭 900 기본 · 큰 글자 · 긴 제목에서 TryOnHeadSlot이 실측 폭으로 스스로 줄어 한 줄을 지킨다(접기·다시 열기·적용 포함)", async () => {
    // 900×700 #general 시뮬레이션: header=568(inner 526), tools=168, gap=12/8.
    // 기본 글자(title=56 → spare=256): pill=323 → compact(236) 안착, 접기→칩(88), 다시 열기→compact, 적용(undo=238)→pill.
    // 큰 글자(title=64 → spare=248): pill=339 → compact=252(>248) → 칩(92), 적용(undo=254>248)→칩(98).
    // 긴 제목(title=270 → spare=42): 칩(92>42) → 아이콘만(32×32), 클릭 시 작은 창 열림.
    let mode: "default" | "large" | "long-title" = "default";
    const originalGetComputedStyle = window.getComputedStyle;
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
      const base = originalGetComputedStyle(el);
      if (el instanceof HTMLElement) {
        if (el.classList.contains("channel-head")) {
          return { ...base, paddingLeft: "24px", paddingRight: "18px", columnGap: "12px", gap: "12px" } as CSSStyleDeclaration;
        }
        if (
          el.classList.contains("channel-head-main") ||
          el.classList.contains("channel-head-body") ||
          el.classList.contains("channel-head-tools")
        ) {
          return { ...base, columnGap: "8px", gap: "8px" } as CSSStyleDeclaration;
        }
        if (el.dataset.testid === "theme-try-on-head-slot") {
          return { ...base, fontSize: mode === "large" ? "17.0667px" : "16px" } as CSSStyleDeclaration;
        }
      }
      return base;
    });

    const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains("channel-head")) return makeRect(0, 43, 568, 60);
      if (this.classList.contains("channel-head-main")) return makeRect(24, 55, 200, 32);
      if (this.dataset.headIcon !== undefined) return makeRect(24, 61, 18, 18);
      if (this.classList.contains("channel-head-body")) return makeRect(50, 59, 174, 22);
      if (this.tagName === "H1") {
        const w = mode === "default" ? 56 : mode === "large" ? 64 : 270;
        return makeRect(50, 59, w, 22);
      }
      if (this.classList.contains("channel-head-tools")) return makeRect(100, 54, 450, 32);
      if (this.dataset.testid === "channel-header-controls") return makeRect(382, 57, 168, 32);
      if (this.dataset.testid === "theme-try-on-head-slot") {
        const slotForm = this.dataset.tryOnSlot;
        const slotKind = this.dataset.tryOnKind;
        const chipEl = this.querySelector<HTMLElement>("[data-try-on-chip-density]");
        const density = chipEl?.dataset.tryOnChipDensity;
        if (slotKind === "try-on") {
          if (slotForm === "pill") return makeRect(0, 0, mode === "large" ? 339 : 323, 32);
          if (slotForm === "compact") return makeRect(0, 0, mode === "large" ? 252 : 236, 32);
          return makeRect(0, 0, density === "icon" ? 32 : mode === "large" ? 92 : 88, 32);
        }
        if (slotKind === "undo") {
          if (slotForm === "pill") return makeRect(0, 0, mode === "large" ? 254 : 238, 32);
          return makeRect(0, 0, density === "icon" ? 32 : mode === "large" ? 98 : TRY_ON_UNDO_CHIP_WIDTH, 32);
        }
      }
      return originalGetRect.call(this);
    });

    try {
      const renderHost = () =>
        wrap(
          <>
            <ThemeTryOnBar />
            <header className="channel-head flex min-w-0 flex-wrap items-center gap-y-1 py-row-fixed">
              <div className="channel-head-main flex items-center gap-2">
                <span data-head-icon="">#</span>
                <div className="channel-head-body flex items-center gap-2">
                  <h1>general</h1>
                </div>
              </div>
              <div className="channel-head-tools flex items-center justify-end gap-2">
                <TryOnHeadSlot />
                <div data-testid="channel-header-controls">단추</div>
              </div>
            </header>
          </>
        );

      const { rerender } = render(renderHost());

      // 1) 폭 900 기본 글자: 시작 → 줄인 알약(236), 접기 → 칩(88), 다시 열기 → 줄인 알약(236).
      startSampleTryOn();
      await waitFor(() => {
        expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnSlot).toBe("compact");
      });
      fireEvent.click(screen.getByTestId("theme-try-on-beam"));
      expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnSlot).toBe("chip");
      expect(screen.getByTestId("theme-try-on-chip").dataset.tryOnChipDensity).toBe("labeled");
      fireEvent.click(screen.getByTestId("theme-try-on-beam"));
      await waitFor(() => {
        expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnSlot).toBe("compact");
      });

      // 2) 폭 900 큰 글자: pill(339) · compact(252) 둘 다 spare(248)보다 커서 자동으로 칩(92)으로 줄어든다.
      mode = "large";
      act(() => {
        document.documentElement.dataset.fontSize = "larger";
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => {
        expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnSlot).toBe("chip");
        expect(screen.getByTestId("theme-try-on-chip").dataset.tryOnChipDensity).toBe("labeled");
      });

      // 3) 폭 900 긴 제목(spare=42): 칩(92)도 모자라 아이콘 전용(32×32)으로 줄고, 누르면 작은 창이 열린다.
      mode = "long-title";
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => {
        const chip = screen.getByTestId("theme-try-on-chip");
        expect(chip.dataset.tryOnChipDensity).toBe("icon");
        expect(chip.className).toContain("try-on-head-chip-icon");
        expect(screen.queryByTestId("theme-try-on-remaining")).toBeNull();
      });
      fireEvent.click(screen.getByTestId("theme-try-on-chip"));
      expect(await screen.findByTestId("theme-try-on-popover")).toBeTruthy();

      // 4) 적용 뒤 되돌리기 줄: 기본 글자(238 <= 256)는 알약, 큰 글자(254 > 248)는 칩으로 줄어 한 줄을 지킨다.
      mode = "default";
      act(() => {
        delete document.documentElement.dataset.fontSize;
        resetThemeTryOnForTest();
        recordAppliedUndo({
          sourceKey: "card:att-slot",
          appliedName: "바다 안개",
          previous: captureAppearance(),
          showBar: true,
        });
      });
      rerender(renderHost());
      await waitFor(() => {
        expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnKind).toBe("undo");
        expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnSlot).toBe("pill");
      });

      mode = "large";
      act(() => {
        document.documentElement.dataset.fontSize = "larger";
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => {
        expect(screen.getByTestId("theme-try-on-head-slot").dataset.tryOnSlot).toBe("chip");
        expect(screen.getByTestId("theme-undo-chip").dataset.tryOnChipDensity).toBe("labeled");
      });
    } finally {
      delete document.documentElement.dataset.fontSize;
      rectSpy.mockRestore();
      styleSpy.mockRestore();
    }
  });

  it("적용 안내의 「닫기」는 꾸미기 제안이면 안내만 접어 카드의 「되돌리기」를 남기고, 테마 파일이면 되돌릴 값도 함께 버린다 (#8095)", async () => {
    render(
      wrap(
        <header className="channel-head">
          <div className="channel-head-tools">
            <TryOnHeadSlot />
          </div>
        </header>
      )
    );
    for (const [sourceKey, kept] of [[suggestionKey("m1"), true], ["card:att-slot", false]] as const) {
      act(() => recordAppliedUndo({ sourceKey, appliedName: "성운", previous: captureAppearance(), showBar: true }));
      fireEvent.click(await screen.findByTestId("theme-undo-bar-close"));
      expect(screen.queryByTestId("theme-undo-bar")).toBeNull();
      expect(getAppliedUndo()?.showBar ?? null, sourceKey).toBe(kept ? false : null);
    }
  });
});
