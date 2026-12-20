// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, useState, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import ts from "typescript";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { customDueAtMs } from "@momo/core/features/reminders/presets";
import { formatCalendarTimeSlot } from "@momo/core/lib/calendar";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { RemindDialog } from "./RemindDialog";

// =============================================================================
// 시안 7 D7 사4 (#6567):
// 1) 알림 다시 받기 · 일시 중지 · 상태 만료 세 상자에서 네이티브 `type="date"` · `type="time"` 0건 훑기.
// 2) `RemindDialog`의 달력 · 30분 시각 목록 · 범위 밖 차단 · 입력 표본 대조 회귀 ·
//    키보드 완주 · Esc 초점 복귀 · 다국어 Intl · 창 높이 600 레이아웃 계약.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "..", "..");

const THREE_DIALOG_FILES = [
  "features/reminders/RemindDialog.tsx",
  "features/settings/PauseUntilDialog.tsx",
  "features/sidebar/SetStatusDialog.tsx",
] as const;

/** JSX의 `<input>` · `<Input>` 등에서 `type="date"` 또는 `type="time"` 속성을 AST로 찾는다. */
function findNativeDateTimeInputs(relPath: string): string[] {
  const source = readFileSync(join(WEB_SRC, relPath), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === "type" && node.initializer) {
      let value: string | null = null;
      if (ts.isStringLiteral(node.initializer)) {
        value = node.initializer.text;
      } else if (
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        (ts.isStringLiteral(node.initializer.expression) ||
          ts.isNoSubstitutionTemplateLiteral(node.initializer.expression))
      ) {
        value = node.initializer.expression.text;
      }
      if (value === "date" || value === "time") {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${relPath}:${line} type="${value}"`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("세 대화 상자의 네이티브 date/time 입력 0건 훑기 (#6567)", () => {
  it("알림 다시 받기 · 일시 중지 · 상태 만료 소스에 type=\"date\" · type=\"time\"이 0개다", () => {
    const hits = THREE_DIALOG_FILES.flatMap(findNativeDateTimeInputs);
    expect(hits).toEqual([]);
  });
});

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 9, day, hour, minute, 0, 0).getTime();
const NOW = at(22, 14, 30);

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let koLocale: AppLocale;
let enLocale: AppLocale;
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "Asia/Seoul" }),
    },
    { applyLang: () => undefined }
  );
});

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

type Props = ComponentProps<typeof RemindDialog>;

function baseProps(over: Partial<Props> = {}): Props {
  return {
    open: true,
    onOpenChange: vi.fn(),
    mode: "create",
    opener: null,
    preview: "회의 전에 자료 공유 부탁해요",
    pending: false,
    error: null,
    onCommit: vi.fn(),
    nowMs: NOW,
    ...over,
  };
}

async function mount(over: Partial<Props> = {}, locale: AppLocale = koLocale) {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const props = baseProps(over);
  await act(async () => {
    mountedRoot?.render(
      createElement(LocaleProvider, { locale, children: createElement(RemindDialog, props) })
    );
  });
  return props;
}

const byId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

function need(testId: string): HTMLElement {
  const el = byId(testId);
  if (!el) throw new Error(`없다: ${testId}`);
  return el;
}

async function click(testId: string) {
  await act(async () => {
    need(testId).click();
  });
}

async function setTimeInput(value: string) {
  const el = need("remind-custom-time") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function pressKey(target: Element | null, key: string) {
  await act(async () => {
    target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

const koTime = (hour: number, minute: number) =>
  formatCalendarTimeSlot(
    hour,
    minute,
    koLocale.service.context.formatLocale,
    koLocale.service.context.hourCycle
  );

describe("RemindDialog 달력 · 시각 부품 (#6567)", () => {
  it("열리면 내일 09:00으로 채워지고 공용 달력과 30분 시각 목록을 그린다(네이티브 date/time 0개)", async () => {
    await mount();
    const dialog = need("remind-dialog");
    expect(dialog.querySelectorAll('input[type="date"], input[type="time"]')).toHaveLength(0);
    expect(dialog.className).toContain("max-w-pane-calendar");
    expect(dialog.className).toContain("overflow-hidden");
    expect(
      need("remind-dialog-body").querySelector("[data-dialog-scrollport]")?.className
    ).toContain("overflow-y-auto");
    expect(need("remind-dialog-footer").className).toContain("shrink-0");

    expect(need("remind-custom-date").getAttribute("data-value")).toBe("2026-10-23");
    const timeEl = need("remind-custom-time") as HTMLInputElement;
    expect(timeEl.value).toBe(koTime(9, 0));
    expect(timeEl.getAttribute("data-value")).toBe("09:00");
    expect(need("remind-custom-calendar").getAttribute("role")).toBe("grid");
    expect(need("remind-custom-time-list").getAttribute("tabindex")).toBe("-1");
  });

  it("범위 밖 날(어제)과 시각(오늘 지금 이하)은 흐리고 고를 수 없다", async () => {
    await mount();
    const yesterday = need("remind-custom-day-2026-10-21") as HTMLButtonElement;
    expect(yesterday.disabled).toBe(true);
    expect(yesterday.className).toContain("disabled:opacity-50");
    await click("remind-custom-day-2026-10-21");
    expect(need("remind-custom-date").getAttribute("data-value")).toBe("2026-10-23");
    expect((need("remind-custom-prev-month") as HTMLButtonElement).disabled).toBe(true);

    // 오늘(2026-10-22)을 고르면 지금 시각(14:30) 이하는 잠기고 15:00은 열린다.
    await click("remind-custom-day-2026-10-22");
    expect((need("remind-custom-time-option-14:00") as HTMLButtonElement).disabled).toBe(true);
    expect((need("remind-custom-time-option-14:30") as HTMLButtonElement).disabled).toBe(true);
    expect((need("remind-custom-time-option-15:00") as HTMLButtonElement).disabled).toBe(false);
  });

  it("전후 같은 입력 표본으로 대조해도 허용 · 오류 문장 · 제출 값이 동일하다", async () => {
    const samples: ReadonlyArray<{
      label: string;
      day: string;
      time: string;
      expectedError: string | null;
    }> = [
      { label: "빈 시각 거절", day: "2026-10-23", time: "", expectedError: "날짜와 시간을 확인하세요." },
      { label: "형식 오류 거절", day: "2026-10-23", time: "25:99", expectedError: "날짜와 시간을 확인하세요." },
      {
        label: "지금과 같은 시각 거절(<= now)",
        day: "2026-10-22",
        time: "14:30",
        expectedError: "지난 시각은 고를 수 없습니다. 다른 시각을 고르세요.",
      },
      {
        label: "지난 시각 거절",
        day: "2026-10-22",
        time: "14:00",
        expectedError: "지난 시각은 고를 수 없습니다. 다른 시각을 고르세요.",
      },
      { label: "오늘 분 단위 미래 시각 허용", day: "2026-10-22", time: "14:31", expectedError: null },
      { label: "미래 날 시각 허용", day: "2026-10-25", time: "16:45", expectedError: null },
    ];

    for (const sample of samples) {
      const onCommit = vi.fn();
      await mount({ onCommit });
      await click(`remind-custom-day-${sample.day}`);
      await setTimeInput(sample.time);
      await click("remind-dialog-custom-commit");

      const expectedAtMs = customDueAtMs(sample.day, sample.time);
      if (sample.expectedError !== null) {
        expect(onCommit, sample.label).not.toHaveBeenCalled();
        const alert = need("remind-custom-error");
        expect(alert.getAttribute("role"), sample.label).toBe("alert");
        expect(alert.textContent, sample.label).toBe(sample.expectedError);
        expect(need("remind-custom-time").className, sample.label).toContain("border-danger");
      } else {
        expect(byId("remind-custom-error"), sample.label).toBeNull();
        expect(onCommit, sample.label).toHaveBeenCalledTimes(1);
        expect(onCommit, sample.label).toHaveBeenCalledWith(expectedAtMs, "");
      }

      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = null;
    }
  });

  it("키보드만으로 끝낸다: ← → ↑ ↓ · PageUp / PageDown → Tab 시각 칸 → Tab 확인 단추 → Enter", async () => {
    const onCommit = vi.fn();
    await mount({ onCommit, mode: "snooze" });

    const startDay = need("remind-custom-day-2026-10-23");
    await act(async () => {
      startDay.focus();
    });
    expect(document.activeElement).toBe(startDay);

    await pressKey(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-10-24"));
    await pressKey(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-10-31"));
    await pressKey(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-10-24"));
    await pressKey(document.activeElement, "PageDown");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-11-24"));
    await pressKey(document.activeElement, "PageUp");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-10-24"));
    await pressKey(document.activeElement, "ArrowLeft");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-10-23"));
    await pressKey(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(need("remind-custom-day-2026-10-24"));

    // 달력 고른 날 뒤 탭 정지점은 30분 목록 48항목을 건너뛰고 시각 칸 → 취소 → 확인 단추다.
    const tabbables = [
      ...need("remind-dialog").querySelectorAll<HTMLElement>(
        'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"])'
      ),
    ];
    const fromSelected = tabbables.slice(tabbables.indexOf(document.activeElement as HTMLElement));
    expect(fromSelected.map((el) => el.getAttribute("data-testid"))).toEqual([
      "remind-custom-day-2026-10-24",
      "remind-custom-time",
      "remind-dialog-cancel",
      "remind-dialog-custom-commit",
    ]);

    const timeEl = need("remind-custom-time") as HTMLInputElement;
    await act(async () => {
      timeEl.focus();
    });
    expect(timeEl.value).toBe(koTime(9, 0));
    expect(timeEl.getAttribute("data-value")).toBe("09:00");
    await pressKey(timeEl, "ArrowDown");
    expect(timeEl.value).toBe(koTime(9, 30));
    expect(timeEl.getAttribute("data-value")).toBe("09:30");

    // 폼 제출(시각 칸 Enter 또는 확인 단추 Enter)이 고른 시각을 올린다.
    await act(async () => {
      timeEl.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(at(24, 9, 30), "");
  });

  it("Esc는 상자를 닫고 연 단추로 초점을 돌려준다", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);

    function Host(): ReactElement {
      const [open, setOpen] = useState(true);
      return createElement(RemindDialog, {
        ...baseProps({ opener }),
        open,
        onOpenChange: setOpen,
      });
    }

    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(createElement(LocaleProvider, { locale: koLocale, children: createElement(Host) }));
    });

    await pressKey(document.activeElement, "Escape");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(byId("remind-dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("영어 화면에서는 달 · 요일 · 시각 글자가 기기 언어 Intl에서 나오며 한국어가 섞이지 않는다", async () => {
    await mount({}, enLocale);
    const heading = need("remind-custom-month-heading").textContent ?? "";
    expect(heading).toContain("October");
    expect(heading).not.toMatch(/[가-힣]/);
    const weekdays = [...need("remind-custom-calendar").querySelectorAll('[role="columnheader"]')]
      .map((el) => el.textContent ?? "")
      .join(" ");
    expect(weekdays).not.toMatch(/[가-힣]/);
    expect((need("remind-custom-time") as HTMLInputElement).value).toBe("9:00 AM");
  });

  it("12시간 표기 입력(3:30 pm)을 받아들이고, 모호한 입력은 칸을 떠날 때 바로 오류를 알린다 (#6579)", async () => {
    const onCommit = vi.fn();
    await mount({ onCommit }, enLocale);
    const timeEl = need("remind-custom-time") as HTMLInputElement;
    await act(async () => {
      timeEl.focus();
    });
    expect(timeEl.value).toBe("9:00 AM");
    await setTimeInput("3:30 pm");
    expect(timeEl.getAttribute("data-value")).toBe("15:30");
    await act(async () => {
      timeEl.blur();
    });
    expect(timeEl.value).toBe("3:30 PM");
    expect(byId("remind-custom-error")).toBeNull();
    await act(async () => {
      timeEl.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onCommit).toHaveBeenCalledWith(at(23, 15, 30), "");

    await act(async () => {
      timeEl.focus();
    });
    await setTimeInput("13:30 pm");
    await act(async () => {
      timeEl.blur();
    });
    expect(byId("remind-custom-error")).not.toBeNull();
    expect(timeEl.getAttribute("aria-invalid")).toBe("true");
  });
});
