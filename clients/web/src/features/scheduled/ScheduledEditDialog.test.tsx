// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createLocaleService,
  resolveLocaleContext,
  supportedLocales,
  type MessageCatalog,
  type SupportedLocale,
} from "@momo/core/i18n";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as esCatalog } from "@momo/core/i18n/generated/es-419";
import { catalog as frCatalog } from "@momo/core/i18n/generated/fr-FR";
import { catalog as jaCatalog } from "@momo/core/i18n/generated/ja-JP";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "@momo/core/i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "@momo/core/i18n/generated/zh-Hant";
import type { ScheduledMessage } from "@momo/core/features/scheduled/types";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { ScheduledEditDialog, type ScheduledEditDialogProps } from "./ScheduledRowDialogs";

// =============================================================================
// 예약 목록 「고치기」 상자 단위 시험 (시안 11 X10 · 시안 7 D7 · #6578).
//
// 지키는 것:
//   1. `ScheduledRowDialogs.tsx`에 브라우저 기본 `type="date"` · `type="time"` 0건 (TS AST 훑기).
//   2. 열었을 때 시각 칸은 접혀 있고(현재 보낼 시각 + 시간대 + 「시각 바꾸기」), 펴기 전에는 달력 미렌더.
//   3. 글만 고쳐 저장하면 `sendAtMs`가 실리지 않음(초 단위 `sendAtMs`를 가진 행으로도 분기 변조 차단).
//   4. 시각을 펴서 바꾸면 새 시각 1개가 실리고, 폈다가 바꾸지 않거나 되돌리면 `sendAtMs`가 실리지 않음.
//   5. `sessions_ended`(hasTime=false)에는 「시각 바꾸기」 · 시각 줄 · 달력이 모두 없음(양성/음성 대조).
//   6. 키보드: Tab 차례에 「시각 바꾸기」가 서고, 펴면 초점이 달력의 고른 날로 이동, 화살표/PageUp/PageDown 동작,
//      Esc 한 번으로 닫히고 연 단추로 초점 복귀.
//   7. 범위 밖 날·시각 흐림/차단, 오류 시 틀린 칸 위험 테두리(`border-danger`)와 `role="alert"`.
//   8. 일곱 언어 사전 키(`scheduled.edit.changeTime`)와 영어 화면 `Intl` 달력/시각 문구.
// =============================================================================

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();
const MONDAY_9 = new Date("2026-10-26T09:00:00+09:00").getTime();

const CATALOGS: Record<SupportedLocale, MessageCatalog> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

function makeAppLocale(localeId: SupportedLocale): AppLocale {
  const context = resolveLocaleContext(localeId, { languages: [localeId], timeZone: "Asia/Seoul" });
  const service = createLocaleService({
    ...context,
    catalog: CATALOGS[localeId],
    fallbackCatalog: enCatalog,
  });
  const snapshot = {
    preference: localeId,
    context: service.context,
    status: "ready" as const,
    hasError: false,
    needsReload: false,
  };
  return {
    service,
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    setPreference: async () => undefined,
    retry: async () => undefined,
    refresh: async () => undefined,
  };
}

function makeRow(over: Partial<ScheduledMessage> = {}): ScheduledMessage {
  const sendAtMs = over.sendAtMs ?? TOMORROW_9;
  const status = over.status ?? "pending";
  return {
    id: "00000000-0000-7000-8000-000000000501",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    memberId: "00000000-0000-7000-8000-000000000101",
    channelId: "00000000-0000-7000-8000-000000000201",
    body: "내일 회의 전에 자료 올려 둘게요",
    sendAtMs,
    status,
    rev: 0,
    createdAtMs: NOW - 3_600_000,
    updatedAtMs: NOW - 3_600_000,
    ...(status === "pending" ? { editableUntilMs: sendAtMs - 30_000 } : {}),
    ...over,
  };
}

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

function renderDialog(
  overrides: Partial<ScheduledEditDialogProps> = {},
  locale: AppLocale = koLocale
) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onOpenChange = vi.fn();
  const onCommit = vi.fn();
  const baseProps: ScheduledEditDialogProps = {
    open: true,
    onOpenChange,
    opener: null,
    row: makeRow(),
    placeLabel: "#일반",
    hasTime: true,
    pending: false,
    error: null,
    offline: false,
    lock: "open",
    onCommit,
    nowMs: NOW,
    ...overrides,
  };
  act(() => {
    root!.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(ScheduledEditDialog, baseProps),
      })
    );
  });
  const rerender = (next: Partial<ScheduledEditDialogProps>) => {
    act(() => {
      root!.render(
        createElement(LocaleProvider, {
          locale,
          children: createElement(ScheduledEditDialog, { ...baseProps, ...next }),
        })
      );
    });
  };
  return { onOpenChange, onCommit, rerender };
}

const byId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

function need(testId: string): HTMLElement {
  const el = byId(testId);
  if (!el) throw new Error(`missing testid: ${testId}`);
  return el;
}

function click(el: HTMLElement) {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function typeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function keyDown(el: Element, key: string) {
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function flushTimers() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("ScheduledEditDialog — 시안 11 X10 · 시안 7 D7 (#6578)", () => {
  it("ScheduledRowDialogs.tsx의 네이티브 date/time 입력 0건 훑기 (TS AST)", () => {
    const filePath = resolve(process.cwd(), "src/features/scheduled/ScheduledRowDialogs.tsx");
    const source = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const hits: string[] = [];

    const visit = (node: ts.Node) => {
      if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === "type" && node.initializer) {
        let value: string | null = null;
        if (ts.isStringLiteral(node.initializer)) {
          value = node.initializer.text;
        } else if (
          ts.isJsxExpression(node.initializer) &&
          node.initializer.expression &&
          ts.isStringLiteral(node.initializer.expression)
        ) {
          value = node.initializer.expression.text;
        }
        if (value === "date" || value === "time") {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`ScheduledRowDialogs.tsx:${pos.line + 1} type="${value}"`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    expect(hits).toEqual([]);
  });

  it("열었을 때 시각 칸은 접혀 있고 달력이 그려지지 않으며, 네이티브 날짜·시간 입력이 0개다", () => {
    renderDialog({ row: makeRow({ sendAtMs: MONDAY_9 }) });

    const dialog = need("scheduled-edit-dialog");
    expect(dialog.className).toContain("max-w-pane-calendar");
    expect(dialog.querySelector("[data-dialog-header]")?.className).toContain("px-6");
    expect(dialog.querySelector("[data-dialog-footer]")?.className).toContain("p-6");
    expect(dialog.querySelector("[data-dialog-body]")?.className).toContain("dialog-scroll-edge");
    expect(dialog.querySelectorAll('input[type="date"], input[type="time"]')).toHaveLength(0);

    // 접힌 한 줄: 현재 보낼 시각 + 시간대 + 「시각 바꾸기」(보조·작게).
    const whenRow = need("scheduled-edit-when-row");
    expect(whenRow.className).toContain("rounded-lg");
    expect(whenRow.className).toContain("border-line-strong");
    expect(need("scheduled-edit-when").textContent).toBe("10월 26일 (월) 오전 9:00에 보내요");
    expect(need("scheduled-edit-zone").textContent).toBe("Asia/Seoul (UTC+9) 기준이에요");

    const changeBtn = need("scheduled-edit-change-time");
    expect(changeBtn.textContent).toBe("시각 바꾸기");
    expect(changeBtn.getAttribute("type")).toBe("button");
    expect(changeBtn.className).toContain("h-control-sm");
    expect(changeBtn.className).toContain("bg-surface-muted");

    // 펴기 전에는 달력 · 시각 목록 · 빠른 시각 칩이 그려지지 않는다.
    expect(byId("scheduled-edit-picker")).toBeNull();
    expect(byId("scheduled-edit-calendar-panel")).toBeNull();
    expect(byId("scheduled-edit-time")).toBeNull();
    expect(dialog.querySelector('[role="grid"]')).toBeNull();
    expect(byId("scheduled-edit-result")).toBeNull();
  });

  it("글만 고치고 저장하면 초 단위 sendAtMs가 있는 행에서도 sendAtMs가 실리지 않는다", () => {
    // sendAtInputs는 초를 버리므로, !timeExpanded 분기가 깨지면 15초 차이로 sendAtMs가 실려 빨개진다.
    const { onCommit } = renderDialog({
      row: makeRow({ body: "원래 글", sendAtMs: TOMORROW_9 + 15_000 }),
    });

    typeValue(need("scheduled-edit-body") as HTMLTextAreaElement, "고친 글");
    click(need("scheduled-edit-commit"));

    expect(onCommit).toHaveBeenCalledTimes(1);
    const patch = onCommit.mock.calls[0]![0];
    expect(patch).toEqual({ body: "고친 글" });
    expect("sendAtMs" in patch).toBe(false);
  });

  it("시각을 펴서 바꾸면 새 시각 1개가 실리고, 폈다가 바꾸지 않거나 원래대로 되돌리면 실리지 않는다", () => {
    const { onCommit } = renderDialog({
      row: makeRow({ body: "원래 글", sendAtMs: TOMORROW_9 + 15_000 }),
    });

    // 펴기만 하고 안 바꾼 채 글만 고쳐 저장 → sendAtMs 미포함.
    click(need("scheduled-edit-change-time"));
    expect(byId("scheduled-edit-when-row")).toBeNull();
    expect(byId("scheduled-edit-calendar-panel")).not.toBeNull();
    expect(byId("scheduled-edit-time")).not.toBeNull();
    expect(need("scheduled-edit-result").textContent).toBe("내일 오전 9:00에 보내요");
    // 빠른 시각 칩은 X10 규격대로 두지 않는다.
    expect(byId("schedule-dialog-presets")).toBeNull();

    typeValue(need("scheduled-edit-body") as HTMLTextAreaElement, "바뀐 글 1");
    click(need("scheduled-edit-commit"));
    expect(onCommit).toHaveBeenLastCalledWith({ body: "바뀐 글 1" });
    expect("sendAtMs" in onCommit.mock.calls[0]![0]).toBe(false);

    // 다른 날을 눌렀다가 원래 날(2026-10-23)로 되돌리고 글만 고쳐 저장 → sendAtMs 미포함.
    click(need("scheduled-edit-day-2026-10-24"));
    click(need("scheduled-edit-day-2026-10-23"));
    typeValue(need("scheduled-edit-body") as HTMLTextAreaElement, "바뀐 글 2");
    click(need("scheduled-edit-commit"));
    expect(onCommit).toHaveBeenLastCalledWith({ body: "바뀐 글 2" });
    expect("sendAtMs" in onCommit.mock.calls[1]![0]).toBe(false);

    // 실제로 새 날 · 새 시각으로 바꾸고 저장 → 새 시각 1개 실림.
    click(need("scheduled-edit-day-2026-10-25"));
    click(need("scheduled-edit-time-option-10:30"));
    expect(need("scheduled-edit-result").textContent).toBe("10월 25일 (일) 오전 10:30에 보내요");
    click(need("scheduled-edit-commit"));
    expect(onCommit).toHaveBeenLastCalledWith({
      body: "바뀐 글 2",
      sendAtMs: new Date("2026-10-25T10:30:00+09:00").getTime(),
    });
  });

  it("음성/양성 대조: hasTime=false(sessions_ended)에는 「시각 바꾸기」가 없고, hasTime=true에는 있다", () => {
    const { rerender } = renderDialog({ hasTime: false });
    expect(byId("scheduled-edit-when-row")).toBeNull();
    expect(byId("scheduled-edit-change-time")).toBeNull();
    expect(byId("scheduled-edit-calendar-panel")).toBeNull();
    expect(byId("scheduled-edit-time")).toBeNull();

    rerender({ hasTime: true });
    expect(byId("scheduled-edit-when-row")).not.toBeNull();
    expect(byId("scheduled-edit-change-time")).not.toBeNull();
    expect(byId("scheduled-edit-calendar-panel")).toBeNull();
  });

  it("범위 밖 날·시각은 흐리고 선택 불가이며, 잘못된 시각 제출 시 위험 테두리와 role=alert가 선다", () => {
    const { onCommit } = renderDialog({ row: makeRow({ sendAtMs: TOMORROW_9 }) });
    click(need("scheduled-edit-change-time"));

    // 어제(2026-10-21)는 범위 밖이라 잠겨 있고 눌러도 값이 안 바뀐다.
    const yesterday = need("scheduled-edit-day-2026-10-21") as HTMLButtonElement;
    expect(yesterday.disabled).toBe(true);
    expect(yesterday.className).toContain("disabled:opacity-50");
    click(yesterday);
    expect(need("scheduled-edit-calendar-panel").getAttribute("data-value")).toBe("2026-10-23");

    // 오늘(2026-10-22)을 고르면 14:30은 잠기고 15:00은 열려 있다.
    click(need("scheduled-edit-day-2026-10-22"));
    expect((need("scheduled-edit-time-option-14:30") as HTMLButtonElement).disabled).toBe(true);
    expect((need("scheduled-edit-time-option-15:00") as HTMLButtonElement).disabled).toBe(false);

    // 시각 칸에 14:30(60초 미만)을 직접 입력하고 저장 → 위험 테두리 + role=alert, onCommit 미호출.
    const timeInput = need("scheduled-edit-time") as HTMLInputElement;
    typeValue(timeInput, "14:30");
    click(need("scheduled-edit-commit"));

    expect(onCommit).not.toHaveBeenCalled();
    expect(need("scheduled-edit-error").getAttribute("role")).toBe("alert");
    expect(need("scheduled-edit-error").textContent).toContain("1분 뒤부터 예약할 수 있어요");
    expect(byId("scheduled-edit-result")).toBeNull();
    expect(timeInput.getAttribute("aria-invalid")).toBe("true");
    expect(timeInput.className).toContain("border-danger");
    expect(need("scheduled-edit-time-list").className).toContain("border-danger");
  });

  it("키보드: 「시각 바꾸기」를 펴면 초점이 달력의 고른 날로 가고, Esc 한 번은 상자를 닫고 연 단추로 초점이 돌아간다", async () => {
    const opener = document.createElement("button");
    opener.textContent = "열기";
    document.body.append(opener);
    opener.focus();

    let isOpen = true;
    const { rerender } = renderDialog({
      opener,
      row: makeRow({ sendAtMs: MONDAY_9 }),
      onOpenChange: (next) => {
        isOpen = next;
        rerender({ open: next, opener });
      },
    });

    // 접힌 상태 Tab 정지점: 글 칸 → 「시각 바꾸기」 → 「취소」 → 「저장하기」.
    const tabbables = [
      ...need("scheduled-edit-dialog").querySelectorAll<HTMLElement>("textarea, button"),
    ]
      .filter((el) => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0)
      .map((el) => el.getAttribute("data-testid"));
    expect(tabbables).toEqual([
      "scheduled-edit-body",
      "scheduled-edit-change-time",
      "scheduled-edit-cancel",
      "scheduled-edit-commit",
    ]);

    // 「시각 바꾸기」에 초점을 두고 펴면(Enter → 클릭 경로) 달력의 고른 날로 초점이 간다.
    const changeBtn = need("scheduled-edit-change-time");
    changeBtn.focus();
    expect(document.activeElement).toBe(changeBtn);
    click(changeBtn);
    expect(document.activeElement).toBe(need("scheduled-edit-day-2026-10-26"));

    // 화살표 이동으로 다음 날(27일) 선택과 초점 이동.
    keyDown(need("scheduled-edit-day-2026-10-26"), "ArrowRight");
    expect(document.activeElement).toBe(need("scheduled-edit-day-2026-10-27"));
    expect(need("scheduled-edit-calendar-panel").getAttribute("data-value")).toBe("2026-10-27");

    // 펴진 상태에서도 30분 목록(`role="listbox"`)과 항목은 Tab 정지점이 아니다.
    expect(need("scheduled-edit-time-list").tabIndex).toBe(-1);

    // Esc 한 번으로 상자가 닫히고 연 단추로 초점이 복귀한다.
    keyDown(need("scheduled-edit-day-2026-10-27"), "Escape");
    await flushTimers();
    expect(isOpen).toBe(false);
    expect(byId("scheduled-edit-dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("일곱 언어 장부에 scheduled.edit.changeTime이 모두 있고 영어 화면은 영어 라벨과 Intl 달력을 쓴다", () => {
    for (const localeId of supportedLocales) {
      // 각 언어 카탈로그 자체에 키가 있어야 하며(en-US 폴백 금지), 풀었을 때 비어 있지 않아야 한다.
      expect(CATALOGS[localeId]["scheduled.edit.changeTime"], localeId).toBeDefined();
      const label = makeAppLocale(localeId).service.formatMessage("scheduled.edit.changeTime");
      expect(label.trim().length, localeId).toBeGreaterThan(0);
    }

    renderDialog({ row: makeRow({ sendAtMs: MONDAY_9 }) }, makeAppLocale("en-US"));
    expect(need("scheduled-edit-change-time").textContent).toBe("Change time");
    expect(need("scheduled-edit-when").textContent).not.toMatch(/[가-힣]/);

    click(need("scheduled-edit-change-time"));
    const heading = need("scheduled-edit-month-heading").textContent ?? "";
    expect(heading).toContain("October");
    expect(heading).toContain("2026");
    expect(heading).not.toMatch(/[가-힣]/);
  });

  it("고치기 상자에서 12시간 표기 입력을 받아들이고, 모호한 입력은 칸을 떠날 때 바로 오류를 알리며, 접힘 · 펴짐 오류 문장 스타일이 같다 (#6579)", () => {
    // 1) 접힌 상태 오류 문장 크기 · 굵기 확인(새 예약 상자와 같은 15px 굵게)
    const { rerender, onCommit } = renderDialog({
      row: makeRow({ sendAtMs: TOMORROW_9 }),
      offline: true,
    });
    const collapsedErr = need("scheduled-edit-error");
    const collapsedP = collapsedErr.querySelector("p");
    expect(collapsedP?.className).toContain("text-body");
    expect(collapsedP?.className).toContain("font-semibold");
    expect(collapsedP?.className).toContain("text-danger");

    // 2) 펼친 뒤 12시간 표기("오후 3:30") 직접 입력 → 저장 시 새 시각 반영
    rerender({ offline: false });
    click(need("scheduled-edit-change-time"));
    const timeInput = need("scheduled-edit-time") as HTMLInputElement;
    act(() => {
      timeInput.focus();
    });
    expect(timeInput.value).toBe("오전 9:00");
    typeValue(timeInput, "오후 3:30");
    act(() => {
      timeInput.blur();
    });
    expect(timeInput.value).toBe("오후 3:30");
    expect(byId("scheduled-edit-error")).toBeNull();
    click(need("scheduled-edit-commit"));
    expect(onCommit).toHaveBeenLastCalledWith({
      sendAtMs: new Date("2026-10-23T15:30:00+09:00").getTime(),
    });

    // 3) 모호한 입력("13:30 pm") 후 blur → 제출 전 즉시 오류 · 접힘과 같은 15px 굵은 오류 스타일
    act(() => {
      timeInput.focus();
    });
    typeValue(timeInput, "13:30 pm");
    act(() => {
      timeInput.blur();
    });
    const expandedErr = need("scheduled-edit-error");
    const expandedP = expandedErr.querySelector("p");
    expect(expandedP?.className).toBe(collapsedP?.className);
    expect(timeInput.getAttribute("aria-invalid")).toBe("true");
  });
});
