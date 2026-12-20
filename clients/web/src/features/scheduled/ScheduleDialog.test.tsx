// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleGate } from "@momo/core/features/scheduled/gate";
import { formatScheduledClock, scheduledPresets, scheduledZoneLine } from "@momo/core/features/scheduled/presets";
import { ScheduleDialog, type ScheduleDialogProps } from "./ScheduleDialog";
import { ScheduleSendMenu } from "./ScheduleSendMenu";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as esCatalog } from "@momo/core/i18n/generated/es-419";
import { catalog as frCatalog } from "@momo/core/i18n/generated/fr-FR";
import { catalog as jaCatalog } from "@momo/core/i18n/generated/ja-JP";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "@momo/core/i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "@momo/core/i18n/generated/zh-Hant";
import {
  createLocaleService,
  resolveLocaleContext,
  supportedLocales,
  type MessageCatalog,
  type SupportedLocale,
} from "@momo/core/i18n";

const CATALOGS: Record<SupportedLocale, MessageCatalog> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

function testAppLocale(
  localeId: SupportedLocale,
  hourCycle?: "h11" | "h12" | "h23" | "h24"
): AppLocale {
  const context = resolveLocaleContext(localeId, {
    languages: [localeId],
    timeZone: "Asia/Seoul",
    ...(hourCycle === undefined ? {} : { hourCycle }),
  });
  const service = createLocaleService({ ...context, catalog: CATALOGS[localeId], fallbackCatalog: enCatalog });
  const snapshot = { preference: localeId, context: service.context, status: "ready" as const, hasError: false, needsReload: false };
  return {
    service,
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    setPreference: async () => undefined,
    retry: async () => undefined,
    refresh: async () => undefined,
  };
}

// 화면 문구는 사전에서 나오고 공급자 밖의 화면은 번들된 영어로 물러난다. 한국어 문장을 단정하는 이 시험은 한국어 언어 객체로 감싸 그대로 단정한다(#6058).
let koLocale: AppLocale;
let enLocale: AppLocale;
beforeAll(async () => {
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
const withKo = (element: ReactElement) => createElement(LocaleProvider, { locale: koLocale, children: element });
const koTime = (hour: number, minute: number) =>
  formatScheduledClock(koLocale.service, hour, minute);

// =============================================================================
// 시안 7 D7 · #6492 + ADR-0208 부록 B 1.4·1.9(#4215): 「보낼 시각 고르기」 대화상자.
// 앱이 그리는 달력 · 30분 시각 목록 · 빠른 시각 칩 · 굵은 결과 문장 · 키보드 완주 ·
// 범위 밖 차단 · 오류 위험 테두리 · 서머타임 결과 문장과 기존 불변식을 모두 잰다.
// =============================================================================

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.stubEnv("TZ", "Asia/Seoul");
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
  vi.unstubAllEnvs();
});

function propsOf(over: Partial<ScheduleDialogProps> = {}): ScheduleDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    mode: "create",
    opener: null,
    placeLabel: "#일반",
    preview: "내일 회의 전에 자료 올려 둘게요",
    initialAtMs: TOMORROW_9,
    pending: false,
    error: null,
    offline: false,
    onCommit: vi.fn(),
    nowMs: NOW,
    ...over,
  };
}

async function mount(props: ScheduleDialogProps) {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  await act(async () => {
    mountedRoot?.render(withKo(createElement(ScheduleDialog, props)));
  });
}

const byId = (testId: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
function need(testId: string): HTMLElement {
  const el = byId(testId);
  if (!el) throw new Error(`없다: ${testId}`);
  return el;
}
const textOf = (testId: string): string => (byId(testId)?.textContent ?? "").replace(/\s+/g, " ").trim();

async function click(testId: string) {
  await act(async () => {
    need(testId).click();
  });
}

async function pickDay(dateKey: string) {
  await click(`schedule-dialog-day-${dateKey}`);
}

function setTimeInput(value: string) {
  const el = need("schedule-dialog-time") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  return act(async () => {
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

async function submit() {
  await act(async () => {
    need("schedule-dialog-commit").click();
  });
}

describe("처음 값 · 구성 · 빠른 시각 칩 · 굵은 결과 문장", () => {
  it("만들기: 폭 560 · 안쪽 24 · 날 칸 36 · 오늘 1 · 잉크 채움 1 · 받는 곳 카드 · 빠른 칩 · 굵은 결과 문장", async () => {
    await mount(propsOf());
    const dialog = need("schedule-dialog");
    expect(dialog.className).toContain("max-w-pane-calendar");
    expect(dialog.querySelector("[data-dialog-header]")?.className).toContain("px-6");
    expect(dialog.querySelector("[data-dialog-footer]")?.className).toContain("p-6");
    expect(dialog.querySelector("[data-dialog-footer]")?.className).not.toContain("border-t");
    expect(textOf("schedule-dialog")).toContain("보낼 시각 고르기");
    expect(textOf("schedule-dialog")).toContain("고른 시각에 이 메시지를 보내요. 내 기기가 꺼져 있어도 보내요.");
    expect(textOf("schedule-dialog-place")).toBe("#일반");
    expect(textOf("schedule-dialog-preview")).toBe("내일 회의 전에 자료 올려 둘게요");
    expect(need("schedule-dialog-calendar-panel").getAttribute("data-value")).toBe("2026-10-23");
    expect((need("schedule-dialog-time") as HTMLInputElement).value).toBe(koTime(9, 0));
    expect(need("schedule-dialog-time").getAttribute("data-value")).toBe("09:00");
    expect(need("schedule-dialog-time").getAttribute("aria-expanded")).toBeNull();
    expect(need("schedule-dialog-time-list").getAttribute("tabindex")).toBe("-1");

    // H3: 오늘 안쪽 1px 테두리 1개(점 0개) · 고른 날 잉크 채움 1개 · 날 칸 36.
    const calendar = need("schedule-dialog-calendar");
    expect(calendar.getAttribute("role")).toBe("grid");
    expect(calendar.querySelectorAll("[data-calendar-today-dot]")).toHaveLength(0);
    const todayCells = [...calendar.querySelectorAll('[aria-current="date"]')];
    expect(todayCells).toHaveLength(1);
    expect(todayCells[0]?.className).toContain("inset-ring");
    expect(todayCells[0]?.className).toContain("inset-ring-line-strong");
    const selected = [...calendar.querySelectorAll('[aria-selected="true"]')];
    expect(selected).toHaveLength(1);
    expect(selected[0]?.getAttribute("data-calendar-day")).toBe("2026-10-23");
    expect(selected[0]?.className).toContain("bg-primary");
    expect(selected[0]?.className).toContain("size-calendar-day");

    // H4: 빠른 시각 칩 둘 — 고른 칩은 잉크 채움(bg-primary text-on-primary), 안 고른 칩은 보조 채움.
    const tomorrowChip = need("schedule-dialog-preset-tomorrow");
    const nextMondayChip = need("schedule-dialog-preset-next-monday");
    expect(koTime(9, 0)).toBe("오전 9:00");
    expect(textOf("schedule-dialog-preset-tomorrow")).toBe("내일 오전 9:00");
    expect(textOf("schedule-dialog-preset-next-monday")).toBe("다음 주 월요일 오전 9:00");
    expect(tomorrowChip.getAttribute("aria-pressed")).toBe("true");
    expect(tomorrowChip.className).toContain("bg-primary");
    expect(tomorrowChip.className).toContain("text-on-primary");
    expect(nextMondayChip.getAttribute("aria-pressed")).toBe("false");
    expect(nextMondayChip.className).toContain("bg-surface-muted");

    // 굵은 결과 문장과 위 틈 16(pt-4) · 시간대 줄.
    expect(need("schedule-dialog-footer").className).toContain("pt-4");
    const result = need("schedule-dialog-result");
    expect(textOf("schedule-dialog-result")).toBe("내일 오전 9:00에 보내요");
    expect(result.className).toContain("font-semibold");
    expect(result.getAttribute("aria-live")).toBe("polite");
    expect(textOf("schedule-dialog-zone")).toBe("Asia/Seoul (UTC+9) 기준이에요");
    expect(textOf("schedule-dialog-commit")).toBe("예약하기");
  });

  it("영어 화면에서는 빠른 시각 칩의 글과 낭독 이름(aria-label) · 시각 칸이 영어(Intl)로 나온다(M1 · M2)", async () => {
    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(
        createElement(LocaleProvider, { locale: enLocale, children: createElement(ScheduleDialog, propsOf()) })
      );
    });

    const tomorrowChip = need("schedule-dialog-preset-tomorrow");
    const nextMondayChip = need("schedule-dialog-preset-next-monday");
    expect(tomorrowChip.textContent?.trim()).toBe("Tomorrow 9:00 AM");
    expect(nextMondayChip.textContent?.trim()).toBe("Next Monday 9:00 AM");
    expect(tomorrowChip.getAttribute("aria-label")).toContain("Tomorrow 9:00 AM");
    expect(tomorrowChip.getAttribute("aria-label")).toContain("October");
    expect(tomorrowChip.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    expect(nextMondayChip.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    expect((need("schedule-dialog-time") as HTMLInputElement).value).toBe("9:00 AM");
  });

  it("빠른 시각 칩을 누르면 달력과 시각 목록, 결과 문장이 함께 바뀌고 일요일에는 둘째 칩이 숨는다", async () => {
    await mount(propsOf());
    await click("schedule-dialog-preset-next-monday");
    expect(need("schedule-dialog-calendar-panel").getAttribute("data-value")).toBe("2026-10-26");
    expect((need("schedule-dialog-time") as HTMLInputElement).value).toBe(koTime(9, 0));
    expect(textOf("schedule-dialog-result")).toBe("10월 26일 (월) 오전 9:00에 보내요");
    expect(need("schedule-dialog-preset-next-monday").getAttribute("aria-pressed")).toBe("true");

    // 일요일(2026-10-25): 내일과 다음 주 월요일이 같은 시각이라 둘째 칩이 없다.
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    const sunday = new Date("2026-10-25T10:00:00+09:00").getTime();
    const monday9 = new Date("2026-10-26T09:00:00+09:00").getTime();
    await mount(propsOf({ nowMs: sunday, initialAtMs: monday9 }));
    expect(byId("schedule-dialog-preset-tomorrow")).not.toBeNull();
    expect(byId("schedule-dialog-preset-next-monday")).toBeNull();
  });

  it("달력 날과 30분 목록에서 값을 고르면 결과 문장이 고른 시각을 다시 말한다", async () => {
    await mount(propsOf());
    await pickDay("2026-10-26");
    await click("schedule-dialog-time-option-15:30");
    expect((need("schedule-dialog-time") as HTMLInputElement).value).toBe(koTime(15, 30));
    expect(need("schedule-dialog-time").getAttribute("data-value")).toBe("15:30");
    expect(textOf("schedule-dialog-result")).toBe("10월 26일 (월) 오후 3:30에 보내요");
  });

  it("첨부만 있는 예약은 미리보기 줄이 없다", async () => {
    await mount(propsOf({ preview: "" }));
    expect(byId("schedule-dialog-preview")).toBeNull();
  });

  it("바꾸기와 다시 예약은 제목과 확인 문구가 다르다", async () => {
    await mount(propsOf({ mode: "change" }));
    expect(textOf("schedule-dialog")).toContain("보낼 시각 바꾸기");
    expect(textOf("schedule-dialog-commit")).toBe("변경하기");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    await mount(propsOf({ mode: "rearm" }));
    expect(textOf("schedule-dialog")).toContain("다시 예약하기");
    expect(textOf("schedule-dialog-commit")).toBe("예약하기");
  });

  it("모델 지정이 켜져 있으면 「모델 지정은 예약에 담기지 않아요」 한 줄이 선다", async () => {
    await mount(propsOf({ routingNote: true }));
    expect(textOf("schedule-dialog-routing-note")).toBe("모델 지정은 예약에 담기지 않아요");
  });

  it("모델 지정이 없으면 그 줄이 없다", async () => {
    await mount(propsOf());
    expect(byId("schedule-dialog-routing-note")).toBeNull();
  });
});

describe("범위 밖 차단 · 오류 위험 테두리 · 확인 (시안 7 D7 · UI 명세 0.5·1.4)", () => {
  it("확인하면 고른 시각의 에포크를 올린다", async () => {
    const props = propsOf();
    await mount(props);
    await pickDay("2026-10-24");
    await submit();
    expect(props.onCommit).toHaveBeenCalledTimes(1);
    expect(props.onCommit).toHaveBeenCalledWith(new Date("2026-10-24T09:00:00+09:00").getTime());
  });

  it("마지막 칸(시각 칸)에서 Enter로도 제출된다(폼 제출)", async () => {
    const props = propsOf();
    await mount(props);
    await act(async () => {
      need("schedule-dialog-time").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(props.onCommit).toHaveBeenCalledWith(TOMORROW_9);
  });

  it("범위 밖 날(어제 · 121일째)과 시각은 흐리고 고를 수 없다(분기 제거 시 빨강)", async () => {
    await mount(propsOf());
    // 어제(2026-10-21)는 비활성이고 눌러도 바뀌지 않는다.
    const yesterday = need("schedule-dialog-day-2026-10-21") as HTMLButtonElement;
    expect(yesterday.disabled).toBe(true);
    expect(yesterday.className).toContain("disabled:opacity-50");
    await click("schedule-dialog-day-2026-10-21");
    expect(need("schedule-dialog-calendar-panel").getAttribute("data-value")).toBe("2026-10-23");

    // 2026년 10월에서 이전 달 단추는 비활성이다.
    expect((need("schedule-dialog-prev-month") as HTMLButtonElement).disabled).toBe(true);

    // 오늘(2026-10-22)을 고르면 14:30 이하는 잠기고 지난 날과 같은 흐림(disabled:text-ink-muted disabled:opacity-50)을 쓰며 15:00은 열린다(#6538).
    await pickDay("2026-10-22");
    const pastSlot = need("schedule-dialog-time-option-14:30") as HTMLButtonElement;
    const nextSlot = need("schedule-dialog-time-option-15:00") as HTMLButtonElement;
    expect(pastSlot.disabled).toBe(true);
    expect(pastSlot.className).toContain("disabled:text-ink-muted");
    expect(pastSlot.className).toContain("disabled:opacity-50");
    expect(yesterday.className).toContain("disabled:text-ink-muted");
    expect(nextSlot.disabled).toBe(false);

    // 120일 뒤 달(2027년 2월)로 4달 넘기기: 2월 19일 허용, 2월 20일 차단, 다음 달 단추 잠김.
    for (let i = 0; i < 4; i += 1) {
      await click("schedule-dialog-next-month");
    }
    const lastDay = need("schedule-dialog-day-2027-02-19") as HTMLButtonElement;
    const pastLimitDay = need("schedule-dialog-day-2027-02-20") as HTMLButtonElement;
    expect(lastDay.disabled).toBe(false);
    expect(pastLimitDay.disabled).toBe(true);
    expect((need("schedule-dialog-next-month") as HTMLButtonElement).disabled).toBe(true);

    // 120일째 날(2027-02-19)의 14:30은 열리고 15:00은 잠긴다.
    await pickDay("2027-02-19");
    expect((need("schedule-dialog-time-option-14:30") as HTMLButtonElement).disabled).toBe(false);
    expect((need("schedule-dialog-time-option-15:00") as HTMLButtonElement).disabled).toBe(true);
  });

  it("지금보다 1분 안의 시각은 틀린 시각 칸에 위험 테두리와 결과 문장 자리에 role=alert를 세운다", async () => {
    const props = propsOf();
    await mount(props);
    await pickDay("2026-10-22");
    await setTimeInput("14:30");
    await submit();

    expect(byId("schedule-dialog-result")).toBeNull();
    expect(textOf("schedule-dialog-error")).toBe("1분 뒤부터 예약할 수 있어요");
    expect(need("schedule-dialog-error").getAttribute("role")).toBe("alert");
    expect(need("schedule-dialog-time").className).toContain("border-danger");
    expect(need("schedule-dialog-time").getAttribute("aria-invalid")).toBe("true");
    expect(props.onCommit).not.toHaveBeenCalled();

    // 값을 고치면 오류와 위험 테두리가 걷히고 굵은 결과 문장이 돌아온다.
    await setTimeInput("15:30");
    expect(byId("schedule-dialog-error")).toBeNull();
    expect(need("schedule-dialog-time").className).not.toContain("border-danger");
    expect(textOf("schedule-dialog-result")).toBe("오늘 오후 3:30에 보내요");
  });

  it("120일을 넘는 시각(120일째 14:31)은 위험 테두리와 「120일 안에서 골라 주세요」를 말한다", async () => {
    const props = propsOf();
    await mount(props);
    for (let i = 0; i < 4; i += 1) await click("schedule-dialog-next-month");
    await pickDay("2027-02-19");
    await setTimeInput("14:31");
    await submit();
    expect(textOf("schedule-dialog-error")).toBe("120일 안에서 골라 주세요");
    expect(need("schedule-dialog-time").className).toContain("border-danger");
    expect(props.onCommit).not.toHaveBeenCalled();

    // 정확히 120일째 14:30은 통과한다(서버 이하 경계와 동일).
    await setTimeInput("14:30");
    await submit();
    expect(props.onCommit).toHaveBeenCalledWith(new Date("2027-02-19T14:30:00+09:00").getTime());
  });

  it("비어 있거나 잘못된 시각은 확인해 달라고 말하고 시각 칸에 위험 테두리를 세운다", async () => {
    const props = propsOf();
    await mount(props);
    await setTimeInput("");
    await submit();
    expect(textOf("schedule-dialog-error")).toBe("날짜와 시간을 확인해 주세요");
    expect(need("schedule-dialog-time").className).toContain("border-danger");
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it("범위 밖 날짜(어제)로 다시 예약하기를 열어 제출하면 달력 패널에 위험 테두리와 안쪽 여백(p-2)이 선다(#6538)", async () => {
    const yesterday9 = new Date("2026-10-21T09:00:00+09:00").getTime();
    const props = propsOf({ mode: "rearm", initialAtMs: yesterday9 });
    await mount(props);
    await submit();

    expect(textOf("schedule-dialog-error")).toBe("1분 뒤부터 예약할 수 있어요");
    const calPanel = need("schedule-dialog-calendar-panel");
    expect(calPanel.getAttribute("data-invalid")).toBe("true");
    expect(calPanel.className).toContain("border-danger");
    expect(calPanel.className).toContain("p-2");
    expect(need("schedule-dialog-time").className).not.toContain("border-danger");
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it("서머타임 시작일(America/New_York 2026-03-08)의 빈 현지 시각(02:30)은 실제로 걸릴 시각(03:30)을 결과 문장으로 말한다", async () => {
    vi.stubEnv("TZ", "America/New_York");
    expect(new Date(2026, 0, 15, 12, 0).getTimezoneOffset()).toBe(300);
    const satNoon = new Date(2026, 2, 7, 12, 0, 0, 0).getTime();
    const sunNine = new Date(2026, 2, 8, 9, 0, 0, 0).getTime();
    vi.setSystemTime(satNoon);

    const props = propsOf({ nowMs: satNoon, initialAtMs: sunNine });
    await mount(props);
    await setTimeInput("02:30");
    expect(textOf("schedule-dialog-result")).toBe("내일 오전 3:30에 보내요");
    expect(textOf("schedule-dialog-zone")).toBe("America/New_York (UTC-4) 기준이에요");
    await submit();
    expect(props.onCommit).toHaveBeenCalledWith(Date.UTC(2026, 2, 8, 7, 30, 0));
  });
});

describe("진행·오류·잠금 (UI 명세 0.5·0.6·1.9)", () => {
  it("요청이 나는 동안: 칸이 잠기고 확인은 「예약 중」(aria-busy), 취소·Esc·바깥 누름은 닫지 않는다", async () => {
    const props = propsOf({ pending: true });
    await mount(props);
    expect((need("schedule-dialog-day-2026-10-23") as HTMLButtonElement).disabled).toBe(true);
    expect((need("schedule-dialog-time") as HTMLInputElement).disabled).toBe(true);
    expect((need("schedule-dialog-preset-tomorrow") as HTMLButtonElement).disabled).toBe(true);
    expect(textOf("schedule-dialog-commit")).toBe("예약 중");
    expect(need("schedule-dialog-commit").getAttribute("aria-busy")).toBe("true");
    expect((need("schedule-dialog-cancel") as HTMLButtonElement).disabled).toBe(true);
    await pressKey(need("schedule-dialog"), "Escape");
    expect(props.onOpenChange).not.toHaveBeenCalled();
    // 확인을 또 눌러도 두 번째 요청이 없다(제출 자체가 잠겨 있다).
    await act(async () => {
      need("schedule-dialog-time").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it("바꾸기에서 진행 낱말은 「저장 중」이다", async () => {
    await mount(propsOf({ mode: "change", pending: true }));
    expect(textOf("schedule-dialog-commit")).toBe("저장 중");
  });

  it("취소와 Esc는 닫는다", async () => {
    const props = propsOf();
    await mount(props);
    await click("schedule-dialog-cancel");
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("호출부의 오류는 role=alert 줄로 서고 다음 행동 줄도 함께 선다", async () => {
    await mount(
      propsOf({
        error: {
          text: { key: "scheduled.disabled.unavailableReason" },
          next: { key: "scheduled.disabled.unavailableNext" },
        },
      })
    );
    expect(need("schedule-dialog-error").getAttribute("role")).toBe("alert");
    expect([...need("schedule-dialog-error").querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "이 서버에서는 예약을 쓸 수 없어요",
      "관리자에게 물어보세요",
    ]);
  });

  it("오프라인: 칸과 확인이 흐리고 안내 한 줄이 오류 줄 자리에 선다", async () => {
    await mount(propsOf({ offline: true, error: { text: { key: "scheduled.errors.otherCreate" } } }));
    expect(textOf("schedule-dialog-error")).toBe("연결이 없어서 지금은 할 수 없어요. 연결되면 다시 눌러 주세요.");
    expect((need("schedule-dialog-commit") as HTMLButtonElement).disabled).toBe(true);
    expect((need("schedule-dialog-day-2026-10-23") as HTMLButtonElement).disabled).toBe(true);
    expect((need("schedule-dialog-time") as HTMLInputElement).disabled).toBe(true);
  });

  it("마감 30초 안으로 잠기면 저장이 잠기고 「곧 보내서 바꿀 수 없어요」를 말한다(오프라인·오류보다 먼저)", async () => {
    await mount(
      propsOf({
        mode: "change",
        lock: "tooLate",
        offline: true,
        error: { text: { key: "scheduled.errors.otherCreate" } },
      })
    );
    expect(textOf("schedule-dialog-error")).toBe("곧 보내서 바꿀 수 없어요. 지금 보내거나 지울 수 있어요.");
    expect((need("schedule-dialog-commit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("서버가 예약을 껐으면 「예약하기」가 흐리고 이유와 다음 행동이 오류 줄 자리에 서며 제출해도 올리지 않는다 (명세 0.5 ③)", async () => {
    const props = propsOf({ unavailable: true });
    await mount(props);
    expect((need("schedule-dialog-commit") as HTMLButtonElement).disabled).toBe(true);
    expect([...need("schedule-dialog-error").querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "이 서버에서는 예약을 쓸 수 없어요",
      "관리자에게 물어보세요",
    ]);
    expect(need("schedule-dialog-error").getAttribute("role")).toBe("alert");
    await act(async () => {
      need("schedule-dialog-time").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(props.onCommit).not.toHaveBeenCalled();
    expect((need("schedule-dialog-cancel") as HTMLButtonElement).disabled).toBe(false);
    expect((need("schedule-dialog-day-2026-10-23") as HTMLButtonElement).disabled).toBe(true);
    expect((need("schedule-dialog-time") as HTMLInputElement).disabled).toBe(true);
  });

  it("오류 줄 자리의 우선순위: 잠금 > 오프라인 > 예약을 끈 서버 > 호출부의 오류", async () => {
    await mount(propsOf({ unavailable: true, error: { text: { key: "scheduled.errors.otherCreate" } } }));
    expect(textOf("schedule-dialog-error")).toContain("이 서버에서는 예약을 쓸 수 없어요");
    expect(textOf("schedule-dialog-error")).not.toContain("예약하지 못했어요");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    await mount(propsOf({ unavailable: true, offline: true }));
    expect(textOf("schedule-dialog-error")).toBe("연결이 없어서 지금은 할 수 없어요. 연결되면 다시 눌러 주세요.");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    await mount(propsOf({ mode: "change", lock: "tooLate", unavailable: true, offline: true }));
    expect(textOf("schedule-dialog-error")).toBe("곧 보내서 바꿀 수 없어요. 지금 보내거나 지울 수 있어요.");
  });

  it("이미 나간 행이면 「이미 보냈어요」", async () => {
    await mount(propsOf({ mode: "change", lock: "gone" }));
    expect(textOf("schedule-dialog-error")).toBe("이미 보냈어요");
    expect((need("schedule-dialog-commit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("잠긴 대화상자에서 제출해도 올리지 않는다", async () => {
    const props = propsOf({ mode: "change", lock: "tooLate" });
    await mount(props);
    await act(async () => {
      need("schedule-dialog-time").closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(props.onCommit).not.toHaveBeenCalled();
  });
});

describe("키보드만으로 끝까지 · 초점 복귀", () => {
  it("열림(고른 날) → ← → ↑ ↓ · PageUp / PageDown → Tab 순서(시각 칸 · 취소 · 예약하기) → 제출", async () => {
    const props = propsOf();
    await mount(props);

    // 1. 열리면 초점은 달력의 고른 날이다.
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-23"));
    expect((document.activeElement as HTMLElement).getAttribute("role")).toBe("gridcell");
    expect((document.activeElement as HTMLElement).getAttribute("aria-selected")).toBe("true");
    expect((document.activeElement as HTMLElement).getAttribute("aria-label")).toContain("23");

    // 2. 방향키 · PageUp / PageDown 이동.
    await pressKey(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-24"));
    await pressKey(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-31"));
    await pressKey(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-24"));
    await pressKey(document.activeElement, "PageDown");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-11-24"));
    await pressKey(document.activeElement, "PageUp");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-24"));
    await pressKey(document.activeElement, "ArrowLeft");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-23"));
    await pressKey(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(need("schedule-dialog-day-2026-10-24"));

    // 3. 달력 고른 날 뒤의 탭 정지점은 30분 목록 48칸을 건너뛰어 시각 칸 → 취소 → 예약하기뿐이다.
    const tabbables = [
      ...need("schedule-dialog").querySelectorAll<HTMLElement>(
        'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"])'
      ),
    ];
    const fromSelected = tabbables.slice(tabbables.indexOf(document.activeElement as HTMLElement));
    expect(fromSelected.map((el) => el.getAttribute("data-testid"))).toEqual([
      "schedule-dialog-day-2026-10-24",
      "schedule-dialog-time",
      "schedule-dialog-cancel",
      "schedule-dialog-commit",
    ]);

    // 4. 시각 칸에서 초점을 받아도 보이는 12시간 표기를 유지하고 ArrowDown으로 오전 9:30 선택 뒤 제출.
    const timeEl = need("schedule-dialog-time") as HTMLInputElement;
    await act(async () => {
      timeEl.focus();
    });
    expect(timeEl.value).toBe(koTime(9, 0));
    expect(timeEl.getAttribute("data-value")).toBe("09:00");
    await pressKey(timeEl, "ArrowDown");
    expect(timeEl.value).toBe(koTime(9, 30));
    expect(timeEl.getAttribute("data-value")).toBe("09:30");
    await submit();
    expect(props.onCommit).toHaveBeenCalledWith(new Date("2026-10-24T09:30:00+09:00").getTime());
  });

  it("닫히면 초점은 연 단추로 돌아가고, 호출부가 가로채면 그쪽이 이긴다", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    function Host({ onClose }: { onClose?: (event: Event) => void }) {
      const [open, setOpen] = useState(true);
      return createElement(ScheduleDialog, {
        ...propsOf({ opener, ...(onClose === undefined ? {} : { onCloseAutoFocus: onClose }) }),
        open,
        onOpenChange: setOpen,
      });
    }
    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(withKo(createElement(Host)));
    });
    await pressKey(document.activeElement, "Escape");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(opener);

    // 가로채면: 호출부가 `preventDefault`하고 다른 곳으로 보낸다.
    const other = document.createElement("input");
    document.body.append(other);
    const onClose = vi.fn((event: Event) => {
      event.preventDefault();
      other.focus();
    });
    act(() => mountedRoot?.unmount());
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(withKo(createElement(Host, { onClose })));
    });
    await click("schedule-dialog-cancel");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(other);
  });
});

describe("일곱 언어 화면의 예약 대화 상자 결과 문장과 코어 원문 검사 (#6511)", () => {
  const FOREIGN_SCRIPT: Record<SupportedLocale, RegExp> = {
    "ko-KR": /[A-Za-z\u3040-\u30ff\u4e00-\u9fff]/,
    "en-US": /[가-힣\u3040-\u30ff\u4e00-\u9fff]/,
    "ja-JP": /[가-힣A-Za-z]/,
    "zh-Hans": /[가-힣A-Za-z\u3040-\u30ff]/,
    "zh-Hant": /[가-힣A-Za-z\u3040-\u30ff]/,
    "es-419": /[가-힣\u3040-\u30ff\u4e00-\u9fff]|\b(?:AM|PM)\b/,
    "fr-FR": /[가-힣\u3040-\u30ff\u4e00-\u9fff]|\b(?:AM|PM)\b/,
  };

  it("영어 화면에서 결과 문장에 한글이 0이고, 일곱 언어 모두 다른 언어 글자가 0이다", async () => {
    for (const localeId of supportedLocales) {
      if (mountedRoot) act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = document.createElement("div");
      document.body.append(host);
      mountedRoot = createRoot(host);
      const locale = testAppLocale(localeId);
      await act(async () => {
        mountedRoot?.render(
          createElement(LocaleProvider, {
            locale,
            children: createElement(ScheduleDialog, propsOf({ placeLabel: "#1", preview: "123" })),
          })
        );
      });
      const initialResult = textOf("schedule-dialog-result");
      if (localeId === "en-US") expect(initialResult).toBe("Sends tomorrow at 9:00 AM");
      if (localeId === "ko-KR") expect(initialResult).toBe("내일 오전 9:00에 보내요");
      expect(initialResult, `${localeId} initial: ${initialResult}`).not.toMatch(FOREIGN_SCRIPT[localeId]);

      await pickDay("2026-10-26");
      await setTimeInput("15:30");
      const changedResult = textOf("schedule-dialog-result");
      if (localeId === "en-US") expect(changedResult).toBe("Sends Mon, Oct 26 at 3:30 PM");
      if (localeId === "ko-KR") expect(changedResult).toBe("10월 26일 (월) 오후 3:30에 보내요");
      expect(changedResult, `${localeId} changed: ${changedResult}`).not.toMatch(FOREIGN_SCRIPT[localeId]);
    }
  });

  it("코어 presets.ts에 손으로 적은 오전·오후·요일·상대 날짜 한글 리터럴이 0개다", () => {
    const source = readFileSync(
      resolve(process.cwd(), "../../packages/momo-core/src/features/scheduled/presets.ts"),
      "utf8"
    );
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/["'`](?:[^"'`]*(?:오전|오후|오늘|내일|모레|월요일|화요일|수요일|목요일|금요일|토요일|일요일)[^"'`]*)["'`]/);
    expect(codeOnly).not.toMatch(/[가-힣]/);
  });
});

describe("한 화면 12시간 · 24시간 일치와 빠른 시각 낭독 이름 일치 (#6539)", () => {
  const MERIDIEM_12H_RE = /오전|오후|\b(?:AM|PM)\b|a\.m\.|p\.m\.|午前|午後|上午|下午|matin|après-midi/i;

  it("기기가 24시간제인 한국어 화면에서 결과 문장 · 빠른 칩 · 시각 칸 · 시각 목록이 모두 24시간제로 일치한다", async () => {
    const ko24 = testAppLocale("ko-KR", "h23");
    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(
        createElement(LocaleProvider, { locale: ko24, children: createElement(ScheduleDialog, propsOf()) })
      );
    });

    expect((need("schedule-dialog-time") as HTMLInputElement).value).toBe("09:00");
    expect(textOf("schedule-dialog-time-option-09:00")).toBe("09:00");
    expect(textOf("schedule-dialog-time-option-15:30")).toBe("15:30");
    expect(textOf("schedule-dialog-preset-tomorrow")).toBe("내일 09:00");
    expect(textOf("schedule-dialog-preset-next-monday")).toBe("다음 주 월요일 09:00");
    expect(textOf("schedule-dialog-result")).toBe("내일 09:00에 보내요");
    expect(textOf("schedule-dialog-result")).not.toMatch(/오전|오후/);

    await pickDay("2026-10-26");
    await click("schedule-dialog-time-option-15:30");
    expect((need("schedule-dialog-time") as HTMLInputElement).value).toBe("15:30");
    expect(textOf("schedule-dialog-result")).toBe("10월 26일 (월) 15:30에 보내요");
    expect(textOf("schedule-dialog-result")).not.toMatch(/오전|오후/);
  });

  it("일곱 언어 × 12시간 · 24시간 설정에서 예약 대화 상자 안의 결과 문장 · 빠른 칩 · 시각 칸 · 시각 목록에 섞임이 0이다", async () => {
    for (const localeId of supportedLocales) {
      for (const hourCycle of ["h12", "h23"] as const) {
        if (mountedRoot) act(() => mountedRoot?.unmount());
        mountedRoot = null;
        host?.remove();
        host = document.createElement("div");
        document.body.append(host);
        mountedRoot = createRoot(host);

        const locale = testAppLocale(localeId, hourCycle);
        const tag = `${localeId} (${hourCycle})`;
        await act(async () => {
          mountedRoot?.render(
            createElement(LocaleProvider, {
              locale,
              children: createElement(ScheduleDialog, propsOf({ placeLabel: "#1", preview: "123" })),
            })
          );
        });

        const expected0900 = formatScheduledClock(locale.service, 9, 0);
        const expected1530 = formatScheduledClock(locale.service, 15, 30);

        const input0900 = (need("schedule-dialog-time") as HTMLInputElement).value;
        const option0900 = textOf("schedule-dialog-time-option-09:00");
        const option1530 = textOf("schedule-dialog-time-option-15:30");
        const chipTomorrow = textOf("schedule-dialog-preset-tomorrow");
        const chipNextMonday = textOf("schedule-dialog-preset-next-monday");
        const result0900 = textOf("schedule-dialog-result");

        expect(input0900, `${tag} input 09:00`).toBe(expected0900);
        expect(option0900, `${tag} list 09:00`).toBe(expected0900);
        expect(option1530, `${tag} list 15:30`).toBe(expected1530);
        expect(chipTomorrow, `${tag} tomorrow chip`).toContain(expected0900);
        expect(chipNextMonday, `${tag} next-monday chip`).toContain(expected0900);
        expect(result0900, `${tag} initial result`).toContain(expected0900);

        await pickDay("2026-10-26");
        await click("schedule-dialog-time-option-15:30");
        const input1530 = (need("schedule-dialog-time") as HTMLInputElement).value;
        const result1530 = textOf("schedule-dialog-result");

        expect(input1530, `${tag} input 15:30`).toBe(expected1530);
        expect(result1530, `${tag} changed result`).toContain(expected1530);

        const allPieces = [input0900, option0900, option1530, chipTomorrow, chipNextMonday, result0900, input1530, result1530];
        if (hourCycle === "h23") {
          for (const piece of allPieces) {
            expect(piece, `${tag} 24h must not mix 12h marker: ${piece}`).not.toMatch(MERIDIEM_12H_RE);
          }
          expect(option1530, `${tag} 24h list has 15:30`).toContain("15:30");
          expect(result1530, `${tag} 24h result has 15:30`).toContain("15:30");
        } else {
          for (const piece of [option1530, input1530, result1530]) {
            expect(piece, `${tag} 12h must not show 15:30: ${piece}`).not.toContain("15:30");
            expect(piece, `${tag} 12h shows 3:30: ${piece}`).toMatch(/0?3:30/);
          }
          if (localeId === "ko-KR") {
            for (const piece of allPieces) {
              expect(piece, `${tag} ko-KR 12h no AM/PM: ${piece}`).not.toMatch(/\b(?:AM|PM)\b/);
            }
          }
          if (localeId === "fr-FR") {
            for (const piece of allPieces) {
              expect(piece, `${tag} fr-FR 12h no hand-written matin/après-midi: ${piece}`).not.toMatch(/matin|après-midi/i);
            }
          }
        }
      }
    }
  });

  it("같은 빠른 시각의 낭독 이름(aria-label)이 예약 대화 상자 칩과 보내기 메뉴에서 글자째 같다(해 포함 여부 · 첫 글자)", async () => {
    const scenes = [
      { name: "same-year", nowMs: NOW, initialAtMs: TOMORROW_9, expectYear: false },
      {
        name: "cross-year",
        nowMs: new Date("2026-12-31T20:00:00+09:00").getTime(),
        initialAtMs: new Date("2027-01-01T09:00:00+09:00").getTime(),
        expectYear: true,
      },
    ] as const;

    for (const scene of scenes) {
      for (const localeId of supportedLocales) {
        for (const hourCycle of ["h12", "h23"] as const) {
          if (mountedRoot) act(() => mountedRoot?.unmount());
          mountedRoot = null;
          host?.remove();
          document.body.innerHTML = "";
          host = document.createElement("div");
          document.body.append(host);
          mountedRoot = createRoot(host);

          const locale = testAppLocale(localeId, hourCycle);
          const presets = scheduledPresets(locale.service, scene.nowMs);
          const zoneRef = scheduledZoneLine(presets[0]?.atMs ?? scene.nowMs);
          const zoneLine = locale.service.formatMessage(zoneRef.key, zoneRef.values as never);

          // 1) 예약 대화 상자 칩의 aria-label 수집
          await act(async () => {
            mountedRoot?.render(
              createElement(LocaleProvider, {
                locale,
                children: createElement(
                  ScheduleDialog,
                  propsOf({ nowMs: scene.nowMs, initialAtMs: scene.initialAtMs })
                ),
              })
            );
          });
          const dialogArias = presets.map((preset) =>
            need(`schedule-dialog-preset-${preset.id}`).getAttribute("aria-label")
          );

          // 2) 보내기 메뉴 항목의 aria-label 수집
          act(() => mountedRoot?.unmount());
          mountedRoot = null;
          host?.remove();
          document.body.innerHTML = "";
          host = document.createElement("div");
          document.body.append(host);
          mountedRoot = createRoot(host);
          await act(async () => {
            mountedRoot?.render(
              createElement(LocaleProvider, {
                locale,
                children: createElement(ScheduleSendMenu, {
                  gate: scheduleGate({
                    offered: true,
                    offline: false,
                    schedulerDisabled: false,
                    text: "hello",
                    attachments: [],
                    commandDraft: false,
                    personalCall: false,
                    quoting: false,
                    pendingCount: 0,
                    routingSet: false,
                  }),
                  busy: false,
                  presets,
                  zoneLine,
                  onOpen: () => undefined,
                  onPickPreset: () => undefined,
                  onPickCustom: () => undefined,
                  onBlockedPress: () => undefined,
                  returnFocus: () => undefined,
                  blockedTitle: null,
                  testIdPrefix: "composer",
                }),
              })
            );
          });
          await act(async () => {
            need("composer-schedule-trigger").dispatchEvent(
              new MouseEvent("pointerdown", { bubbles: true, cancelable: true })
            );
          });
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          const menuArias = presets.map((preset) =>
            need(`composer-schedule-preset-${preset.id}`).getAttribute("aria-label")
          );

          const tag = `${scene.name} ${localeId} (${hourCycle})`;
          expect(dialogArias, `${tag} dialog vs menu aria`).toEqual(menuArias);
          for (const aria of dialogArias) {
            expect(aria, `${tag} non-empty`).toBeTruthy();
            if (scene.expectYear) {
              expect(aria, `${tag} cross-year includes 2027`).toContain("2027");
            } else {
              expect(aria, `${tag} same-year omits 2026`).not.toContain("2026");
            }
          }
          if (scene.name === "same-year" && localeId === "en-US" && hourCycle === "h12") {
            expect(dialogArias[0]).toBe("Tomorrow 9:00 AM, Friday, October 23");
            expect(menuArias[0]).toBe("Tomorrow 9:00 AM, Friday, October 23");
          }
          if (scene.name === "same-year" && localeId === "fr-FR" && hourCycle === "h23") {
            expect(dialogArias[0]).toBe("Demain à 9:00, vendredi 23 octobre");
            expect(menuArias[0]).toBe("Demain à 9:00, vendredi 23 octobre");
          }
        }
      }
    }
  });

  it("12시간 표기 화면에서 보이는 꼴 그대로(오후 3:30 · 3:30 pm) 입력하면 받아들이고, 모호한 입력은 칸을 떠날 때 바로 오류를 알린다 (#6579)", async () => {
    const mountWithLocale = async (
      overrides: Partial<ScheduleDialogProps>,
      locale: AppLocale
    ) => {
      if (mountedRoot) act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = document.createElement("div");
      document.body.append(host);
      mountedRoot = createRoot(host);
      await act(async () => {
        mountedRoot?.render(
          createElement(LocaleProvider, {
            locale,
            children: createElement(ScheduleDialog, propsOf(overrides)),
          })
        );
      });
    };

    const typeInto = async (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // 1) 한국어 h12: 초점 시 "오전 9:00" 유지, "오후 3:30" 직접 입력 → 결과 문장 갱신 및 제출 성공
    const koH12 = testAppLocale("ko-KR", "h12");
    const koCommit = vi.fn();
    await mountWithLocale({ onCommit: koCommit }, koH12);
    const koInput = need("schedule-dialog-time") as HTMLInputElement;
    await act(async () => {
      koInput.focus();
    });
    expect(koInput.value).toBe("오전 9:00");
    await typeInto(koInput, "오후 3:30");
    expect(koInput.getAttribute("data-value")).toBe("15:30");
    expect(textOf("schedule-dialog-result")).toBe("내일 오후 3:30에 보내요");
    await act(async () => {
      koInput.blur();
    });
    expect(koInput.value).toBe("오후 3:30");
    expect(byId("schedule-dialog-error")).toBeNull();
    await submit();
    expect(koCommit).toHaveBeenCalledWith(new Date("2026-10-23T15:30:00+09:00").getTime());

    // 2) 영어 h12: "3:30 pm" 입력 수용 + 모호한 입력("13:30 pm")은 제출 단추 전 blur 시점에 즉시 오류 표시
    const enH12 = testAppLocale("en-US", "h12");
    const enCommit = vi.fn();
    await mountWithLocale({ onCommit: enCommit }, enH12);
    const enInput = need("schedule-dialog-time") as HTMLInputElement;
    await act(async () => {
      enInput.focus();
    });
    expect(enInput.value).toBe("9:00 AM");
    await typeInto(enInput, "3:30 pm");
    expect(enInput.getAttribute("data-value")).toBe("15:30");
    await act(async () => {
      enInput.blur();
    });
    expect(enInput.value).toBe("3:30 PM");
    expect(byId("schedule-dialog-error")).toBeNull();

    await act(async () => {
      enInput.focus();
    });
    await typeInto(enInput, "13:30 pm");
    await act(async () => {
      enInput.blur();
    });
    expect(byId("schedule-dialog-error")).not.toBeNull();
    expect(enInput.getAttribute("aria-invalid")).toBe("true");
    expect(enCommit).not.toHaveBeenCalled();
  });
});
