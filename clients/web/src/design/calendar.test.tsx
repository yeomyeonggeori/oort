// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { compile } from "tailwindcss";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext, supportedLocales } from "@momo/core/i18n";
import { formatCalendarTimeSlot, parseCalendarDayKey } from "@momo/core/lib/calendar";
import { SCHEDULED_MAX_LEAD_MS, SCHEDULED_MIN_LEAD_MS } from "@momo/core/features/scheduled/types";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { Calendar, TimePicker, type CalendarHandle } from "./ui/calendar";

function srgbChannel(hexPair: string): number {
  const c = parseInt(hexPair, 16) / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const clean = hex.slice(1);
  return (
    0.2126 * srgbChannel(clean.slice(0, 2)) +
    0.7152 * srgbChannel(clean.slice(2, 4)) +
    0.0722 * srgbChannel(clean.slice(4, 6))
  );
}

function wcagContrast(fg: string, bg: string): number {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function parseTokenPairs(css: string): Record<string, readonly [string, string]> {
  const out: Record<string, readonly [string, string]> = {};
  for (const match of css.matchAll(/--([a-z0-9-]+):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\);/gi)) {
    out[match[1]!] = [match[2]!, match[3]!];
  }
  return out;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..", "..");
const require_ = createRequire(import.meta.url);

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const MIN_AT = NOW + SCHEDULED_MIN_LEAD_MS;
const MAX_AT = NOW + SCHEDULED_MAX_LEAD_MS;

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let frLocale: AppLocale;
let enLocale: AppLocale;
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

async function makeLocale(locale: "en-US" | "fr-FR"): Promise<AppLocale> {
  return createAppLocale(
    {
      readPreference: () => locale,
      writePreference: () => undefined,
      readDevice: () => ({ languages: [locale], timeZone: "Asia/Seoul" }),
    },
    { loadCatalog: async () => ({}), applyLang: () => undefined }
  );
}

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await makeLocale("en-US");
  frLocale = await makeLocale("fr-FR");
  HTMLElement.prototype.scrollIntoView = () => undefined;
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

async function mount(element: ReactElement, locale: AppLocale = koLocale) {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  await act(async () => {
    mountedRoot?.render(createElement(LocaleProvider, { locale, children: element }));
  });
}

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss") {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") ? `${base}/${id.replace(/^\.\//, "")}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

describe("Calendar · TimePicker 공용 부품 (시안 7 D7 · #6492)", () => {
  it("오늘 안쪽 1px 테두리 1개 · 잉크 채움 고른 날 1개 · 테두리 없는 7×36 격자 · 앞뒤 달 흐린 숫자 · 격자 역할과 낭독을 가진다", async () => {
    function Controlled() {
      const [date, setDate] = useState("2026-10-23");
      return createElement(Calendar, {
        value: date,
        onValueChange: setDate,
        minAtMs: MIN_AT,
        maxAtMs: MAX_AT,
        nowMs: NOW,
        gridLabel: "날짜",
        prevMonthLabel: "이전 달",
        nextMonthLabel: "다음 달",
        testIdPrefix: "cal",
      });
    }
    await mount(createElement(Controlled));

    const panel = document.querySelector('[data-testid="cal-calendar-panel"]') as HTMLElement;
    // M3: 테두리 상자 없음 · 머리는 달 이름 왼쪽 + 화살표 둘 오른쪽.
    expect(panel.className).not.toContain("border-line");
    const heading = document.querySelector('[data-testid="cal-month-heading"]') as HTMLElement;
    const prevBtn = document.querySelector('[data-testid="cal-prev-month"]') as HTMLElement;
    const nextBtn = document.querySelector('[data-testid="cal-next-month"]') as HTMLElement;
    expect(heading.compareDocumentPosition(prevBtn) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(prevBtn.compareDocumentPosition(nextBtn) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    const grid = document.querySelector('[data-testid="cal-calendar"]') as HTMLElement;
    expect(grid.getAttribute("role")).toBe("grid");
    expect(grid.querySelectorAll('[role="columnheader"]')).toHaveLength(7);

    // H3: 오늘 표시는 점이 아니라 날 칸 안쪽 1px 테두리 1개.
    expect(grid.querySelectorAll("[data-calendar-today-dot]")).toHaveLength(0);
    expect(grid.querySelectorAll('[aria-current="date"]')).toHaveLength(1);
    const todayBtn = grid.querySelector('[data-calendar-day="2026-10-22"]') as HTMLButtonElement;
    expect(todayBtn.getAttribute("aria-current")).toBe("date");
    expect(todayBtn.className).toContain("inset-ring");
    expect(todayBtn.className).toContain("inset-ring-line-strong");

    // 고른 날 잉크 채움 정확히 1개.
    const selectedCells = [...grid.querySelectorAll('[aria-selected="true"]')];
    expect(selectedCells).toHaveLength(1);
    expect(selectedCells[0]?.getAttribute("data-calendar-day")).toBe("2026-10-23");
    expect(selectedCells[0]?.className).toContain("bg-primary");
    expect(selectedCells[0]?.className).toContain("text-on-primary");
    expect(selectedCells[0]?.className).toContain("size-calendar-day");
    expect(selectedCells[0]?.getAttribute("aria-label")).toContain("23");

    // M3: 앞뒤 다른 달 날(9/27~9/30)이 흐린 숫자로 표시되고 범위 밖이라 잠긴다.
    const outsidePrev = grid.querySelector('[data-calendar-day="2026-09-30"]') as HTMLButtonElement;
    expect(outsidePrev.getAttribute("data-outside-month")).toBe("true");
    expect(outsidePrev.className).toContain("opacity-55");
    expect(outsidePrev.className).toContain("text-ink-muted");
    expect(outsidePrev.disabled).toBe(true);

    // 로빙 탭인덱스: 격자 안 tabIndex=0 칸은 고른 날 정확히 1개.
    const tabStops = [...grid.querySelectorAll('button[role="gridcell"][tabindex="0"]')];
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]?.getAttribute("data-calendar-day")).toBe("2026-10-23");

    // 오늘을 직접 고르면 잉크 채움이 이기고(오늘 테두리 없음), aria-current="date" 1개가 유지된다.
    await act(async () => {
      todayBtn.click();
    });
    expect(panel.getAttribute("data-value")).toBe("2026-10-22");
    expect(todayBtn.getAttribute("aria-selected")).toBe("true");
    expect(todayBtn.getAttribute("aria-current")).toBe("date");
    expect(todayBtn.className).toContain("bg-primary");
    expect(todayBtn.className).not.toContain("inset-ring-line-strong");

    // M3: 다음 달(11월)로 넘어가서 범위 안의 뒤 다른 달 날(12/1)을 누르면 12월로 넘어가고 선택된다.
    await act(async () => {
      nextBtn.click();
    });
    const dec1 = grid.querySelector('[data-calendar-day="2026-12-01"]') as HTMLButtonElement;
    expect(dec1.getAttribute("data-outside-month")).toBe("true");
    expect(dec1.disabled).toBe(false);
    await act(async () => {
      dec1.click();
    });
    expect(panel.getAttribute("data-value")).toBe("2026-12-01");
    expect(heading.textContent).toContain("12");
  });

  it("범위 밖 날은 흐리고 잠겨 누를 수 없다(분기 제거 시 빨강)", async () => {
    const onChange = vi.fn();
    await mount(
      createElement(Calendar, {
        value: "2026-10-23",
        onValueChange: onChange,
        minAtMs: MIN_AT,
        maxAtMs: MAX_AT,
        nowMs: NOW,
        gridLabel: "날짜",
        prevMonthLabel: "이전 달",
        nextMonthLabel: "다음 달",
        testIdPrefix: "cal",
      })
    );

    const yesterday = document.querySelector('[data-testid="cal-day-2026-10-21"]') as HTMLButtonElement;
    expect(yesterday.disabled).toBe(true);
    expect(yesterday.className).toContain("disabled:opacity-50");
    await act(async () => {
      yesterday.click();
    });
    expect(onChange).not.toHaveBeenCalled();

    // 이전 달(2026-09)은 통째로 범위 밖이라 단추가 잠긴다.
    const prevBtn = document.querySelector('[data-testid="cal-prev-month"]') as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
  });

  it("화살표 · PageUp / PageDown으로 달을 넘겨 이동하고 초점을 유지한다", async () => {
    const handleRef: { current: CalendarHandle | null } = { current: null };
    function Controlled() {
      const [date, setDate] = useState("2026-10-31");
      return createElement(Calendar, {
        ref: (node) => {
          handleRef.current = node;
        },
        value: date,
        onValueChange: setDate,
        minAtMs: MIN_AT,
        maxAtMs: MAX_AT,
        nowMs: NOW,
        gridLabel: "날짜",
        prevMonthLabel: "이전 달",
        nextMonthLabel: "다음 달",
        testIdPrefix: "cal",
      });
    }
    await mount(createElement(Controlled));
    await act(async () => {
      expect(handleRef.current?.focusSelectedDay()).toBe(true);
    });
    expect((document.activeElement as HTMLElement)?.getAttribute("data-calendar-day")).toBe("2026-10-31");

    // 10월 31일에서 ArrowRight → 11월 1일로 달이 넘어가고 초점이 따라온다.
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })
      );
    });
    expect((document.activeElement as HTMLElement)?.getAttribute("data-calendar-day")).toBe("2026-11-01");

    // PageDown → 12월 1일, PageUp → 11월 1일.
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "PageDown", bubbles: true, cancelable: true })
      );
    });
    expect((document.activeElement as HTMLElement)?.getAttribute("data-calendar-day")).toBe("2026-12-01");
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true })
      );
    });
    expect((document.activeElement as HTMLElement)?.getAttribute("data-calendar-day")).toBe("2026-11-01");
  });

  it("언어가 바뀌면 달 · 요일 · 주 시작 요일이 기기 언어 Intl 형식에 맞게 바뀐다", async () => {
    await mount(
      createElement(Calendar, {
        value: "2026-10-23",
        onValueChange: () => undefined,
        nowMs: NOW,
        gridLabel: "Date",
        prevMonthLabel: "Prev",
        nextMonthLabel: "Next",
        testIdPrefix: "cal",
      }),
      enLocale
    );
    expect(document.querySelector('[data-testid="cal-month-heading"]')?.textContent).toBe("October 2026");
    const enHeaders = [...document.querySelectorAll('[role="columnheader"]')].map((n) => n.textContent);
    expect(enHeaders[0]).toBe("Sun");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();

    await mount(
      createElement(Calendar, {
        value: "2026-10-23",
        onValueChange: () => undefined,
        nowMs: NOW,
        gridLabel: "Date",
        prevMonthLabel: "Prev",
        nextMonthLabel: "Next",
        testIdPrefix: "cal",
      }),
      frLocale
    );
    expect(document.querySelector('[data-testid="cal-month-heading"]')?.textContent).toContain("octobre");
    const frHeaders = [...document.querySelectorAll('[role="columnheader"]')].map((n) => n.textContent);
    expect(frHeaders[0]).toContain("lun");
  });

  it("TimePicker는 목록 틀과 항목 모두 tabIndex=-1이고, 보이는 꼴은 화면 언어 시각 · 초점 때 24시간 편집이며 ↑/↓로 활성 시각만 오르내린다", async () => {
    function Controlled() {
      const [time, setTime] = useState("15:00");
      return createElement(TimePicker, {
        value: time,
        onValueChange: setTime,
        day: parseCalendarDayKey("2026-10-22"),
        minAtMs: MIN_AT,
        maxAtMs: MAX_AT,
        nowMs: NOW,
        label: "시간",
        listLabel: "시각 목록",
        inputTestId: "tp-input",
        listTestId: "tp-list",
        optionTestIdPrefix: "tp-opt",
      });
    }
    await mount(createElement(Controlled));

    const pastOption = document.querySelector('[data-testid="tp-opt-14:30"]') as HTMLButtonElement;
    const nextOption = document.querySelector('[data-testid="tp-opt-15:00"]') as HTMLButtonElement;
    expect(pastOption.disabled).toBe(true);
    expect(nextOption.disabled).toBe(false);
    expect(nextOption.getAttribute("aria-selected")).toBe("true");

    // H1: 30분 목록 틀(스크롤 상자)과 모든 옵션 모두 tabIndex=-1이라 Tab 정지점이 되지 않는다.
    const list = document.querySelector('[data-testid="tp-list"]') as HTMLElement;
    expect(list.getAttribute("tabindex")).toBe("-1");
    const options = [...list.querySelectorAll('[role="option"]')];
    expect(options).toHaveLength(48);
    expect(options.every((opt) => opt.getAttribute("tabindex") === "-1")).toBe(true);

    // H1 · M2: aria-expanded 고정값이 없고, 쉼 상태에서는 화면 언어 시각(목록과 같은 Intl 꼴), 초점 때 15:00 편집.
    const input = document.querySelector('[data-testid="tp-input"]') as HTMLInputElement;
    const fmt = (h: number, m: number) =>
      formatCalendarTimeSlot(h, m, koLocale.service.context.formatLocale, koLocale.service.context.hourCycle);
    expect(input.getAttribute("aria-expanded")).toBeNull();
    expect(input.getAttribute("role")).toBeNull();
    expect(input.value).toBe(fmt(15, 0));
    expect(nextOption.textContent?.trim()).toBe(fmt(15, 0));

    // ArrowDown → 15:30, ArrowUp 두 번 → 15:00에서 멈춤(14:30은 잠겨 건너뜀).
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe(fmt(15, 30));
    expect(input.getAttribute("data-value")).toBe("15:30");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe(fmt(15, 0));
    expect(input.getAttribute("data-value")).toBe("15:00");

    // 초점을 받으면 24시간 원값(15:00)으로 편집할 수 있고, 잃으면 다시 화면 언어 꼴로 돌아온다.
    await act(async () => {
      input.focus();
    });
    expect(input.value).toBe("15:00");
    await act(async () => {
      input.blur();
    });
    expect(input.value).toBe(fmt(15, 0));
  });
});

describe("토큰 컴파일 · 대비 · 장부 · 7개 언어 사전 완결성", () => {
  it("tokens.css가 폭 560 · 안쪽 24 · 날 칸 36 · 목록 높이 220을 컴파일한다", async () => {
    const css = readFileSync(join(HERE, "tokens.css"), "utf8");
    expect(css).toContain("--spacing-pane-calendar: 560px;");
    expect(css).toContain("--spacing-calendar-day: 36px;");
    expect(css).toContain("--spacing-calendar-list: 220px;");
    expect(css).toContain("--spacing-6: 24px;");

    const compiler = await compile(css, { base: HERE, loadStylesheet });
    const built = compiler.build([
      "max-w-pane-calendar",
      "p-6",
      "size-calendar-day",
      "h-calendar-list",
      "font-semibold",
      "inset-ring",
      "inset-ring-line-strong",
    ]);
    expect(built).toContain("var(--spacing-pane-calendar)");
    expect(built).toContain("var(--spacing-calendar-day)");
    expect(built).toContain("var(--spacing-calendar-list)");
    expect(built).toContain("var(--spacing-6)");
    expect(built).toContain("600");
    expect(built).toContain("inset 0 0 0 1px");
    expect(built).toContain("var(--line-strong)");
  });

  it("고른 날 · 고른 빠른 칩 잉크 채움 · 오늘 안쪽 1px 테두리 · 위험 테두리가 밝게·어둡게 모두 기준 대비를 넘는다", () => {
    const tokens = parseTokenPairs(readFileSync(join(HERE, "tokens.css"), "utf8"));
    for (const [scheme, idx] of [
      ["light", 0],
      ["dark", 1],
    ] as const) {
      // H4: 고른 빠른 칩(--primary / --on-primary)과 안 고른 칩(--surface-muted)의 배경색이 다르고 대비 >= 4.5.
      expect(tokens.primary![idx], `${scheme} active chip != inactive chip`).not.toBe(tokens["surface-muted"]![idx]);
      expect(wcagContrast(tokens["on-primary"]![idx], tokens.primary![idx]), `${scheme} selected ink / chip`).toBeGreaterThanOrEqual(4.5);
      // H3: 오늘 안쪽 1px 테두리(--line-strong on --surface) >= 3:1.
      expect(wcagContrast(tokens["line-strong"]![idx], tokens.surface![idx]), `${scheme} today inset border`).toBeGreaterThanOrEqual(3);
      expect(wcagContrast(tokens.danger![idx], tokens.surface![idx]), `${scheme} danger border`).toBeGreaterThanOrEqual(3);
    }
  });

  it("소스에 손으로 적은 달 · 요일 이름이 0개다", () => {
    const uiSrc = readFileSync(join(HERE, "ui", "calendar.tsx"), "utf8");
    const coreSrc = readFileSync(join(REPO_ROOT, "packages", "momo-core", "src", "lib", "calendar.ts"), "utf8");
    for (const [name, src] of [
      ["calendar.tsx", uiSrc],
      ["calendar.ts", coreSrc],
    ] as const) {
      expect(src, name).not.toMatch(/\["일",\s*"월"/);
      expect(src, name).not.toMatch(/\["Sun",\s*"Mon"/);
      expect(src, name).not.toMatch(/\["January",\s*"February"/);
    }
  });

  it("부품 장부 components.md에 「날짜 · 시각」 줄이 있고 7개 언어 사전에 새 키가 모두 있다", () => {
    const doc = readFileSync(join(REPO_ROOT, "docs", "design-system", "components.md"), "utf8");
    expect(doc).toContain("| 날짜 · 시각 |");
    expect(doc).toContain("`design/ui/calendar.tsx`");
    expect(doc).toContain("## 달력과 시각 고르기");

    const commonKeys = [
      "common.calendar.prevMonth",
      "common.calendar.nextMonth",
      "common.calendar.timeList",
      "common.calendar.dateLabel",
      "common.calendar.timeLabel",
      "common.calendar.galleryHeading",
      "common.calendar.galleryNote",
      "common.calendar.galleryNormal",
      "common.calendar.galleryError",
      "common.calendar.galleryDisabled",
    ];
    for (const locale of supportedLocales) {
      const common = JSON.parse(
        readFileSync(join(REPO_ROOT, "packages", "momo-core", "src", "i18n", "catalogs", locale, "common.json"), "utf8")
      ) as Record<string, string>;
      for (const key of commonKeys) {
        expect(common[key]?.trim().length ?? 0, `${locale} ${key}`).toBeGreaterThan(0);
      }
      const scheduled = JSON.parse(
        readFileSync(join(REPO_ROOT, "packages", "momo-core", "src", "i18n", "catalogs", locale, "scheduled.json"), "utf8")
      ) as Record<string, string>;
      expect(scheduled["scheduled.dialog.quickPresets"]?.trim().length ?? 0, `${locale} quickPresets`).toBeGreaterThan(0);
    }

    // en-US fallback context sanity check
    const svc = createLocaleService(resolveLocaleContext("en-US", { languages: ["en-US"] }));
    expect(svc.context.formatLocale).toBe("en-US");
  });
});
