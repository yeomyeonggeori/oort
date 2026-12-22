// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { compile } from "tailwindcss";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocaleService, loadMessageCatalog, resolveLocaleContext, supportedLocales } from "@momo/core/i18n";
import { formatCalendarTimeSlot, parseCalendarDayKey } from "@momo/core/lib/calendar";
import { SCHEDULED_MAX_LEAD_MS, SCHEDULED_MIN_LEAD_MS } from "@momo/core/features/scheduled/types";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { Calendar, TimePicker, type CalendarHandle } from "./ui/calendar";

function hexToRgb(hex: string): readonly [number, number, number] {
  const clean = hex.slice(1);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function blendOver(fgHex: string, bgHex: string, alpha: number): string {
  const fg = hexToRgb(fgHex);
  const bg = hexToRgb(bgHex);
  return rgbToHex(
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha)
  );
}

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
    { loadCatalog: loadMessageCatalog, applyLang: () => undefined }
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

    // M3 · #6522: 앞뒤 다른 달 날(9/27~9/30)은 범위 밖이라 잠기고(disabled:opacity-50),
    // 범위 안의 다른 달 날은 opacity-55 없이 text-ink-muted로 범위 밖 날보다 또렷하다.
    const outsidePrev = grid.querySelector('[data-calendar-day="2026-09-30"]') as HTMLButtonElement;
    expect(outsidePrev.getAttribute("data-outside-month")).toBe("true");
    expect(outsidePrev.className).toContain("text-ink-muted");
    expect(outsidePrev.className).toContain("disabled:text-ink-muted");
    expect(outsidePrev.className).toContain("disabled:opacity-50");
    expect(outsidePrev.className).not.toContain("opacity-55");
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

    // M3 · #6522: 다음 달(11월)로 넘어가서 범위 안의 뒤 다른 달 날(12/1)을 누르면
    // 12월로 넘어가고 선택되며, 단추가 다시 만들어져도 초점이 새 달의 12/1 단추로 돌아온다.
    await act(async () => {
      nextBtn.click();
    });
    const dec1Before = grid.querySelector('[data-calendar-day="2026-12-01"]') as HTMLButtonElement;
    expect(dec1Before.getAttribute("data-outside-month")).toBe("true");
    expect(dec1Before.className).toContain("text-ink-muted");
    expect(dec1Before.className).not.toContain("opacity-55");
    expect(dec1Before.disabled).toBe(false);
    await act(async () => {
      dec1Before.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: 210, clientY: 220 })
      );
    });
    expect(panel.getAttribute("data-value")).toBe("2026-12-01");
    expect(heading.textContent).toContain("12");
    const dec1After = grid.querySelector('[data-calendar-day="2026-12-01"]') as HTMLButtonElement;
    expect(dec1After).not.toBe(dec1Before);
    expect(document.activeElement).toBe(dec1After);

    // #6522: 마우스로 다른 달 날을 누른 직후에는 포인터가 남은 자리의 엉뚱한 날에 가리킴 표시가
    // 서지 않게 억제하고, 포인터가 실제로 움직이면 다시 푼다.
    expect(grid.getAttribute("data-suppress-hover")).toBe("true");
    const dec15 = grid.querySelector('[data-calendar-day="2026-12-15"]') as HTMLButtonElement;
    expect(dec15.className).not.toContain("hover:bg-surface-hover");
    await act(async () => {
      grid.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 210, clientY: 220 }));
    });
    expect(grid.getAttribute("data-suppress-hover")).toBe("true");
    await act(async () => {
      grid.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 218, clientY: 220 }));
    });
    expect(grid.getAttribute("data-suppress-hover")).toBeNull();
    expect(dec15.className).toContain("hover:bg-surface-hover");
  });

  it("날짜 오류(invalid) 테두리는 안쪽 여백(p-2)을 두어 가장자리 열 원과 맞닿지 않는다(#6522)", async () => {
    await mount(
      createElement(Calendar, {
        value: "2026-10-23",
        onValueChange: () => undefined,
        minAtMs: MIN_AT,
        maxAtMs: MAX_AT,
        nowMs: NOW,
        invalid: true,
        gridLabel: "날짜",
        prevMonthLabel: "이전 달",
        nextMonthLabel: "다음 달",
        testIdPrefix: "cal-err",
      })
    );
    const panel = document.querySelector('[data-testid="cal-err-calendar-panel"]') as HTMLElement;
    expect(panel.className).toContain("border");
    expect(panel.className).toContain("border-danger");
    expect(panel.className).toContain("p-2");
    expect(panel.className).not.toContain("inset-ring-danger");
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

  it("TimePicker는 목록 틀과 항목 모두 tabIndex=-1이고, 초점 때도 보이는 시각 표기를 유지하며 ↑/↓ · 12시간 입력 · 오류 blur를 처리한다", async () => {
    const onInvalidBlur = vi.fn();
    function Controlled() {
      const [time, setTime] = useState("15:00");
      return createElement(TimePicker, {
        value: time,
        onValueChange: setTime,
        onInvalidBlur,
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
    // #6538: 지난 시각 줄은 지난 날과 같은 흐림 규칙(disabled:text-ink-muted disabled:opacity-50)을 쓴다.
    expect(pastOption.className).toContain("disabled:text-ink-muted");
    expect(pastOption.className).toContain("disabled:opacity-50");
    expect(nextOption.disabled).toBe(false);
    expect(nextOption.className).toContain("text-ink");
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

    // 초점을 받아도 보이는 표기 그대로 유지되며 전체 선택된다(#6522 · #6579).
    const icon = document.querySelector('[data-time-picker-icon="true"]') as SVGElement | null;
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(input.className).toContain("pr-8");

    const shown1500 = fmt(15, 0);
    await act(async () => {
      input.focus();
    });
    expect(input.value).toBe(shown1500);
    expect(input.getAttribute("data-value")).toBe("15:00");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(shown1500.length);

    // 4자리 숫자(0001)는 00:01로 해석된다(#6522).
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "0001");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("00:01");
    expect(input.getAttribute("data-value")).toBe("00:01");

    // 12시간 표기("오후 3:30" · "3:30 pm")를 그대로 쳐도 받아들이고, blur 시 화면 표기로 정리된다(#6579).
    await act(async () => {
      setter?.call(input, "오후 3:30");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("오후 3:30");
    expect(input.getAttribute("data-value")).toBe("15:30");
    await act(async () => {
      input.blur();
    });
    expect(input.value).toBe(fmt(15, 30));
    expect(onInvalidBlur).not.toHaveBeenCalled();

    // 모호하거나 잘못된 입력("13:30 pm")을 치고 칸을 떠나면 즉시 onInvalidBlur를 부른다.
    await act(async () => {
      input.focus();
    });
    await act(async () => {
      setter?.call(input, "13:30 pm");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.blur();
    });
    expect(onInvalidBlur).toHaveBeenCalledTimes(1);
    expect(onInvalidBlur).toHaveBeenCalledWith("13:30 pm");
  });

  it("낮은 창에서 바깥 스크롤 조상이 시각 목록 아래를 자르면 보이는 구간 가운데로 고른 시각 줄을 맞춘다(#6522)", async () => {
    const scrollWrapper = document.createElement("div");
    document.body.append(scrollWrapper);
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const computedSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (el === scrollWrapper) {
        return { overflowY: "auto" } as CSSStyleDeclaration;
      }
      return origGetComputedStyle(el, pseudo);
    });
    Object.defineProperty(scrollWrapper, "clientTop", { value: 0, configurable: true });
    Object.defineProperty(scrollWrapper, "clientHeight", { value: 293, configurable: true });
    Object.defineProperty(scrollWrapper, "offsetHeight", { value: 293, configurable: true });
    scrollWrapper.getBoundingClientRect = () =>
      ({ top: 173, bottom: 466, left: 0, right: 510, width: 510, height: 293, x: 0, y: 173, toJSON: () => ({}) }) as DOMRect;

    const innerHost = document.createElement("div");
    scrollWrapper.append(innerHost);
    mountedRoot = createRoot(innerHost);

    // 1차 마운트 뒤 목록·옵션의 실제 낮은 창(높이 600) 기하를 심고, 시각을 09:00으로 맞춰 재정렬한다.
    let setTimeExternal: ((next: string) => void) | null = null;
    function Harness() {
      const [time, setTime] = useState("08:30");
      setTimeExternal = setTime;
      return createElement(TimePicker, {
        value: time,
        onValueChange: setTime,
        day: parseCalendarDayKey("2026-10-23"),
        minAtMs: MIN_AT,
        maxAtMs: MAX_AT,
        nowMs: NOW,
        label: "시간",
        listLabel: "시각 목록",
        inputTestId: "tp-short-input",
        listTestId: "tp-short-list",
      });
    }
    try {
      await act(async () => {
        mountedRoot?.render(createElement(LocaleProvider, { locale: koLocale, children: createElement(Harness) }));
      });

      const list = scrollWrapper.querySelector('[data-testid="tp-short-list"]') as HTMLElement;
      const opt0900 = list.querySelector('[data-time-slot="09:00"]') as HTMLElement;
      Object.defineProperty(list, "clientTop", { value: 1, configurable: true });
      Object.defineProperty(list, "clientHeight", { value: 218, configurable: true });
      Object.defineProperty(list, "offsetHeight", { value: 220, configurable: true });
      Object.defineProperty(list, "scrollHeight", { value: 1580, configurable: true });
      list.getBoundingClientRect = () =>
        ({ top: 357, bottom: 577, left: 268, right: 510, width: 242, height: 220, x: 268, y: 357, toJSON: () => ({}) }) as DOMRect;
      Object.defineProperty(opt0900, "offsetTop", { value: 580, configurable: true });
      Object.defineProperty(opt0900, "offsetHeight", { value: 32, configurable: true });

      await act(async () => {
        setTimeExternal?.("09:00");
      });

      // 목록의 실제 보이는 높이는 466 - 358 = 108px. 고른 줄(32px)의 위·아래가 [0, 108] 안이어야 한다.
      const visibleHeight = 466 - 358;
      const optionTopInList = 580 - list.scrollTop;
      const optionBottomInList = optionTopInList + 32;
      expect(optionTopInList).toBeGreaterThanOrEqual(24);
      expect(optionBottomInList).toBeLessThanOrEqual(visibleHeight);
    } finally {
      computedSpy.mockRestore();
      scrollWrapper.remove();
    }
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
      "p-2",
      "pr-8",
      "right-3",
      "top-1/2",
      "-translate-y-1/2",
      "size-calendar-day",
      "h-calendar-list",
      "font-semibold",
      "inset-ring",
      "inset-ring-line-strong",
      "border-danger",
      "disabled:text-ink-muted",
      "disabled:opacity-50",
    ]);
    expect(built).toContain("var(--spacing-pane-calendar)");
    expect(built).toContain("var(--spacing-calendar-day)");
    expect(built).toContain("var(--spacing-calendar-list)");
    expect(built).toContain("var(--spacing-6)");
    expect(built).toContain("var(--spacing-2)");
    expect(built).toContain("var(--spacing-8)");
    expect(built).toContain("var(--spacing-3)");
    expect(built).toContain("var(--danger)");
    expect(built).toContain("600");
    expect(built).toContain("inset 0 0 0 1px");
    expect(built).toContain("var(--line-strong)");
  });

  it("고른 날 · 고른 빠른 칩 잉크 채움 · 오늘 안쪽 1px 테두리 · 위험 테두리 · 다른 달 활성 날 대비가 밝게·어둡게 모두 기준을 넘는다", () => {
    const paletteFiles = [
      join(HERE, "tokens.css"),
      join(HERE, "themes", "palettes", "dawnsky.css"),
      join(HERE, "themes", "palettes", "graphite.css"),
      join(HERE, "themes", "palettes", "noeul.css"),
    ];
    for (const file of paletteFiles) {
      const tokens = parseTokenPairs(readFileSync(file, "utf8"));
      for (const [scheme, idx] of [
        ["light", 0],
        ["dark", 1],
      ] as const) {
        const tag = `${file.split("/").pop()} ${scheme}`;
        const surface = tokens.surface![idx];
        const ink = tokens.ink![idx];
        const inkMuted = tokens["ink-muted"]![idx];
        // H4: 고른 빠른 칩(--primary / --on-primary)과 안 고른 칩(--surface-muted)의 배경색이 다르고 대비 >= 4.5.
        expect(tokens.primary![idx], `${tag} active chip != inactive chip`).not.toBe(tokens["surface-muted"]![idx]);
        expect(wcagContrast(tokens["on-primary"]![idx], tokens.primary![idx]), `${tag} selected ink / chip`).toBeGreaterThanOrEqual(4.5);
        // H3: 오늘 안쪽 1px 테두리(--line-strong on --surface) >= 3:1.
        expect(wcagContrast(tokens["line-strong"]![idx], surface), `${tag} today inset border`).toBeGreaterThanOrEqual(3);
        expect(wcagContrast(tokens.danger![idx], surface), `${tag} danger border`).toBeGreaterThanOrEqual(3);
        // #6522 Acceptance 1 · #6538 Acceptance 1·2: 범위 안의 다른 달 날(--ink-muted, 불투명도 1)의 대비가
        // 범위 밖 날(--ink-muted @ 0.5 및 기존 --ink @ 0.5 모두)보다 높고 3:1 이상이며,
        // 같은 달 활성 날(--ink)보다는 조용하다.
        // 지난 시각 줄도 지난 날과 같은 흐림(--ink-muted @ 0.5)을 쓰며, 고를 수 있는 줄(--ink) > 지난 줄 차례를 지킨다.
        const inMonthActive = wcagContrast(ink, surface);
        const outsideSelectable = wcagContrast(inkMuted, surface);
        const outOfRange = wcagContrast(blendOver(inkMuted, surface, 0.5), surface);
        const legacyDisabled = wcagContrast(blendOver(ink, surface, 0.5), surface);
        const enabledTimeSlot = wcagContrast(ink, surface);
        const pastTimeSlot = wcagContrast(blendOver(inkMuted, surface, 0.5), surface);
        expect(outsideSelectable, `${tag} outside selectable >= 3:1`).toBeGreaterThanOrEqual(3);
        expect(outsideSelectable, `${tag} outside selectable > out-of-range`).toBeGreaterThan(outOfRange);
        expect(outsideSelectable, `${tag} outside selectable > legacy ink@0.5`).toBeGreaterThan(legacyDisabled);
        expect(inMonthActive, `${tag} in-month active > outside selectable`).toBeGreaterThan(outsideSelectable);
        expect(pastTimeSlot, `${tag} past time slot matches out-of-range day`).toBe(outOfRange);
        expect(enabledTimeSlot, `${tag} enabled time slot > past time slot`).toBeGreaterThan(pastTimeSlot);
        expect(legacyDisabled, `${tag} past time slot softer than legacy ink@0.5`).toBeGreaterThan(pastTimeSlot);
      }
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
