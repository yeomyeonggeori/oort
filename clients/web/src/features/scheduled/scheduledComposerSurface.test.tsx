// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { ScheduledMessage } from "@momo/core/features/scheduled/types";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { buttonVariants } from "@/design/ui/button";
import { tooltipTextOf } from "@/design/ui/tooltipTestKit";
import { InlineBanner } from "@/features/common/States";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import {
  SCHEDULE_CUSTOM_ITEM_CLASS,
  SCHEDULE_MENU_CONTENT_CLASS,
  SCHEDULE_PRESET_ITEM_CLASS,
  SCHEDULE_TRIGGER_CLASS,
  THREAD_SCHEDULE_MENU_ALIGN_OFFSET,
} from "./ScheduleSendMenu";
import {
  SCHEDULED_BANNER_ACTION_CLASS,
  SCHEDULED_BANNER_BASE_CLASS,
  SCHEDULED_BANNER_FAILED_CLASS,
  SCHEDULED_BANNER_PENDING_CLASS,
} from "./ScheduledBanner";
import { ScheduledRow } from "./ScheduledRow";

// =============================================================================
// #6586 (시안 7 D4 · D5 · D6 · D8): 보내기 원 · 시계 예약 단추 · 예약 메뉴 ·
// 막힌 까닭 툴팁(228) · 입력창 위 띠(카드 세로줄 0px · 위 8 · 높이 36 · 모서리 14) ·
// 예약 목록 ⋯ 메뉴 줄마다 아이콘 1개 · 명세 다섯 절.
//
// 변조 증명: `Composer.tsx`에서 `<ScheduledBanner>`를 `<form>` 밖(카드 패딩 밖)으로
// 빼면 아래 「띠는 카드와 같은 가로 패딩 그릇 안에 선다」 단정이 즉시 빨개진다.
// =============================================================================

const scheduledApi = vi.hoisted(() => ({
  listAllScheduledMessages: vi.fn(),
  createScheduledMessage: vi.fn(),
  updateScheduledMessage: vi.fn(),
  sendScheduledMessageNow: vi.fn(),
  deleteScheduledMessage: vi.fn(),
}));
vi.mock("@momo/core/features/scheduled/api", () => scheduledApi);

const api = vi.hoisted(() => ({
  listChannels: vi.fn(),
  fetchRoster: vi.fn(),
  fetchWorkHosts: vi.fn(),
  sendThreadReply: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { clearDraft, clearThreadDraft } from "@/features/chat/draftStore";
import { resetAttachmentDraftsForTest } from "@/features/attachments/draftStore";
import { Composer } from "@/features/chat/Composer";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { resetSchedulerDisabledForTest } from "./useScheduled";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(HERE, "../..");
const REPO_ROOT = resolve(HERE, "../../../../..");
const TOKENS_CSS = readFileSync(resolve(WEB_SRC, "design/tokens.css"), "utf8");
const SPEC_MD = readFileSync(resolve(REPO_ROOT, "docs/design-system/scheduled-messages-ui.md"), "utf8");
const DS_README_MD = readFileSync(resolve(REPO_ROOT, "docs/design-system/README.md"), "utf8");
const SCHEDULE_MENU_SRC = readFileSync(resolve(HERE, "ScheduleSendMenu.tsx"), "utf8");
const THREAD_COMPOSER_SRC = readFileSync(resolve(WEB_SRC, "features/timeline/ThreadComposer.tsx"), "utf8");

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();
const SUNDAY = new Date("2026-10-25T22:00:00+09:00").getTime();

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CH = "00000000-0000-7000-8000-000000000201";
const ROOT = "00000000-0000-7000-8000-000000000301";
const CHANNELS: Channel[] = [{ id: CH, workspaceId: WS, kind: "public", name: "일반", muted: false } as Channel];

function scheduledRow(over: Partial<ScheduledMessage> = {}): ScheduledMessage {
  return {
    id: "00000000-0000-7000-8000-0000000004a1",
    workspaceId: WS,
    memberId: ME,
    channelId: CH,
    body: "내일 회의 전에 자료 올려 둘게요",
    sendAtMs: TOMORROW_9,
    status: "pending",
    editableUntilMs: TOMORROW_9 - 30_000,
    rev: 0,
    createdAtMs: NOW - 3_600_000,
    updatedAtMs: NOW - 3_600_000,
    ...over,
  };
}

function parseLightDarkHex(css: string, token: string): [string, string] {
  const match = css.match(
    new RegExp(`--${token}:\\s*light-dark\\(\\s*(#[0-9a-fA-F]{6})\\s*,\\s*(#[0-9a-fA-F]{6})\\s*\\);`)
  );
  if (!match) throw new Error(`tokens.css에 --${token} light-dark() 선언이 없다`);
  return [match[1], match[2]];
}

function relativeLuminance(hex: string): number {
  const channel = (start: number) => {
    const srgb = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(a: string, b: string): number {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const fn of Object.values(scheduledApi)) fn.mockReset();
  for (const fn of Object.values(api)) fn.mockReset();
  api.listChannels.mockResolvedValue(CHANNELS);
  api.fetchRoster.mockResolvedValue([]);
  api.fetchWorkHosts.mockResolvedValue([]);
  scheduledApi.listAllScheduledMessages.mockResolvedValue([]);
  resetSchedulerDisabledForTest();
  resetAttachmentDraftsForTest();
  clearDraft(WS, CH);
  clearThreadDraft(WS, ROOT);
  onlineManager.setOnline(true);
  window.dispatchEvent(new Event("online"));
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function session(): SessionContextValue {
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "사용자", handle: "member" },
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

async function settle(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountTree(element: ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await act(async () => {
    mountedRoot?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [`/c/${CH}`] },
            createElement(
              OpenAgentProfileContext.Provider,
              { value: () => undefined },
              createElement(SessionProvider, { value: session() }, element)
            )
          )
        ),
      })
    );
  });
  await settle();
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function need(id: string): HTMLElement {
  const el = byId(id);
  if (!el) throw new Error(`없다: ${id}`);
  return el;
}

async function typeInto(testId: string, value: string) {
  const area = need(testId) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("토큰 · 컴파일 CSS · 대비 (시안 7 D4 · D5 · D6 · D8)", () => {
  it("보내기 원(34) · 시계 단추(34) · 메뉴(272 / 두 줄 44) · 툴팁(228) · 입력창 위 띠(36 / 14 / 8)가 기대 값으로 컴파일된다", async () => {
    const sendClasses = buttonVariants({ variant: "default", size: "icon" }).split(/\s+/);
    const ghostClasses = `${buttonVariants({ variant: "ghost", size: "icon" })} ${SCHEDULE_TRIGGER_CLASS}`.split(/\s+/);
    const css = await compileTokensCss([
      ...sendClasses,
      ...ghostClasses,
      ...SCHEDULE_MENU_CONTENT_CLASS.split(/\s+/),
      ...SCHEDULE_PRESET_ITEM_CLASS.split(/\s+/),
      ...SCHEDULE_CUSTOM_ITEM_CLASS.split(/\s+/),
      ...SCHEDULED_BANNER_BASE_CLASS.split(/\s+/),
      ...SCHEDULED_BANNER_PENDING_CLASS.split(/\s+/),
      ...SCHEDULED_BANNER_FAILED_CLASS.split(/\s+/),
      ...SCHEDULED_BANNER_ACTION_CLASS.split(/\s+/),
      "tooltip-surface",
      "mb-2",
    ]);

    expect(css).toContain("--spacing-icon-button: 34px;");
    expect(css).toContain("--spacing-menu-schedule: 272px;");
    expect(css).toContain("--spacing-menu-two-line: 44px;");
    expect(css).toContain("--spacing-tooltip-reason: 228px;");
    expect(css).toContain("--spacing-composer-banner: 36px;");
    expect(css).toContain("--radius-lg: 14px;");
    expect(css).toMatch(/\.size-icon-button\s*\{[^}]*var\(--spacing-icon-button\)/);
    expect(css).toMatch(/\.w-menu-schedule\s*\{[^}]*var\(--spacing-menu-schedule\)/);
    expect(css).toMatch(/\.min-h-menu-two-line\s*\{[^}]*var\(--spacing-menu-two-line\)/);
    expect(css).toMatch(/\.min-h-composer-banner\s*\{[^}]*var\(--spacing-composer-banner\)/);
    expect(css).toMatch(/\.rounded-lg\s*\{[^}]*var\(--radius-lg\)/);
    expect(css).toMatch(/\.bg-danger-soft\s*\{[^}]*var\(--(?:color-)?danger-soft\)/);
    expect(css).toMatch(/\.bg-surface-muted\s*\{[^}]*var\(--(?:color-)?surface-muted\)/);
    expect(css).toMatch(/\[data-max-width="reason"\][^{]*\{[^}]*max-inline-size:\s*var\(--spacing-tooltip-reason\)/);
    expect(css).toMatch(/\[data-max-width="reason"\][^{]*\{[^}]*word-break:\s*keep-all/);
    expect(css).toMatch(/\[data-max-width="reason"\][^{]*\{[^}]*text-wrap:\s*balance/);
    // 보내기 단추 규격 상태 값: 흐림 50% · 가리킴 90% · 누름(.press) · 초점 고리.
    expect(sendClasses).toEqual(
      expect.arrayContaining([
        "size-icon-button",
        "rounded-button",
        "bg-primary",
        "text-on-primary",
        "disabled:opacity-50",
        "hover:opacity-90",
        "press",
        "focus-visible:focus-ring",
        "focus-ring-on-primary",
      ])
    );
  });

  it("입력창 위 띠의 글자·면 대비(대기 --ink/--surface-muted, 실패 --danger/--danger-soft)가 밝게·어둡게 모두 4.5:1 이상이다", () => {
    const [inkL, inkD] = parseLightDarkHex(TOKENS_CSS, "ink");
    const [mutedL, mutedD] = parseLightDarkHex(TOKENS_CSS, "surface-muted");
    const [dangerL, dangerD] = parseLightDarkHex(TOKENS_CSS, "danger");
    const [dangerSoftL, dangerSoftD] = parseLightDarkHex(TOKENS_CSS, "danger-soft");

    expect(contrastRatio(inkL, mutedL)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(inkD, mutedD)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dangerL, dangerSoftL)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dangerD, dangerSoftD)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("D4 · D5 · D6: 보내기 원 · 시계 단추 · Tab 차례 · 오른쪽 클릭 · 예약 중 돌림 표시 · 메뉴", () => {
  const channelElement = () =>
    createElement(Composer, {
      workspaceId: WS,
      channelId: CH,
      directory: makeDirectory([]),
      channels: CHANNELS,
      channelLabel: "일반",
      recipient: "place",
      dmAgent: null,
      quote: null,
      onCancelQuote: () => undefined,
      onSend: () => undefined,
    });

  const threadElement = () =>
    createElement(ThreadComposer, {
      workspaceId: WS,
      channelId: CH,
      rootId: ROOT,
      directory: makeDirectory([]),
      channels: CHANNELS,
      onSent: () => undefined,
    });

  it("채널·스레드 모두 위 화살표(ArrowUp) 34 원이고, Tab 차례가 도구 줄 → 시계 → 보내기다", async () => {
    for (const [prefix, element] of [
      ["composer", channelElement()],
      ["thread-composer", threadElement()],
    ] as const) {
      await mountTree(element);
      const actions = need(`${prefix}-actions`);
      const buttons = [...actions.querySelectorAll<HTMLButtonElement>("button")];
      const testIds = buttons.map((b) => b.getAttribute("data-testid"));
      const triggerIdx = testIds.indexOf(`${prefix}-schedule-trigger`);
      const sendIdx = testIds.indexOf(`${prefix}-send`);
      const mentionIdx = testIds.indexOf(`${prefix}-mention-trigger`);
      const emojiIdx = testIds.indexOf(`${prefix}-emoji-trigger`);

      expect(mentionIdx).toBeGreaterThan(-1);
      expect(emojiIdx).toBeGreaterThan(mentionIdx);
      expect(triggerIdx).toBeGreaterThan(emojiIdx);
      expect(sendIdx).toBe(triggerIdx + 1);

      const send = need(`${prefix}-send`);
      expect(send.className).toContain("rounded-button");
      expect(send.className).toContain("size-icon-button");
      expect(send.className).not.toContain("rounded-r-none");
      expect(send.querySelector("svg.lucide-arrow-up")).not.toBeNull();
      expect(send.querySelector("svg.lucide-send-horizontal")).toBeNull();

      const trigger = need(`${prefix}-schedule-trigger`);
      expect(trigger.className).toContain("rounded-button");
      expect(trigger.className).toContain("size-icon-button");
      expect(trigger.querySelector("svg.lucide-clock")).not.toBeNull();

      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = null;
    }
  });

  it("시계 단추는 막히지 않았을 때도 툴팁 「예약해서 보내기」가 뜨고, 막히면 228 줄바꿈 표지를 단다", async () => {
    await mountTree(channelElement());
    const trigger = need("composer-schedule-trigger");

    // 비어 있을 때(막힘): 까닭 문장 + data-max-width="reason".
    const origMatches = trigger.matches.bind(trigger);
    trigger.matches = (sel: string) => (sel === ":focus-visible" ? true : origMatches(sel));
    act(() => {
      trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    const blockedTip = document.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(blockedTip?.textContent).toBe("보낼 내용을 쓰면 예약할 수 있어요");
    expect(blockedTip?.getAttribute("data-max-width")).toBe("reason");
    act(() => {
      trigger.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    trigger.matches = origMatches;

    // 글을 쓰면(막히지 않음): 이름 「예약해서 보내기」가 툴팁으로 뜨고 reason 폭 상한은 없다.
    await typeInto("composer-input", "내일 보내요");
    expect(trigger.hasAttribute("aria-disabled")).toBe(false);
    expect(tooltipTextOf(trigger)).toBe("예약해서 보내기");

    trigger.matches = (sel: string) => (sel === ":focus-visible" ? true : origMatches(sel));
    act(() => {
      trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    const openTip = document.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(openTip?.textContent).toBe("예약해서 보내기");
    expect(openTip?.hasAttribute("data-max-width")).toBe(false);
    act(() => {
      trigger.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    trigger.matches = origMatches;
  });

  it("보내기 원을 오른쪽 누르면 같은 예약 메뉴가 열리고, 예약을 끈 서버(404)에서는 열리지 않는다", async () => {
    await mountTree(channelElement());
    await typeInto("composer-input", "오른쪽 클릭 예약");
    const send = need("composer-send");

    const contextEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => {
      send.dispatchEvent(contextEvent);
    });
    await settle(1);
    expect(contextEvent.defaultPrevented).toBe(true);
    const menu = need("composer-schedule-menu");
    expect(menu.className).toContain("w-menu-schedule");
    expect(document.activeElement).toBe(need("composer-schedule-preset-tomorrow"));

    // 404 서버(예약 없음): 시계 없고, 오른쪽 클릭도 가로채지 않는다.
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    host = null;
    scheduledApi.listAllScheduledMessages.mockRejectedValue(new ApiError(404, "not found"));
    await mountTree(channelElement());
    expect(byId("composer-schedule-trigger")).toBeNull();
    const send404 = need("composer-send");
    const plainContext = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => {
      send404.dispatchEvent(plainContext);
    });
    expect(plainContext.defaultPrevented).toBe(false);
    expect(byId("composer-schedule-menu")).toBeNull();
  });

  it("예약을 거는 동안 시계 자리에 돌림 표시가 서고 보내기 원은 disabled로 눌리지 않는다", async () => {
    let release!: (row: ScheduledMessage) => void;
    scheduledApi.createScheduledMessage.mockImplementationOnce(
      () => new Promise<ScheduledMessage>((resolve) => { release = resolve; })
    );
    await mountTree(channelElement());
    await typeInto("composer-input", "진행 중 테스트");

    await act(async () => {
      need("composer-schedule-trigger").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    });
    await settle(1);
    const tomorrow = need("composer-schedule-preset-tomorrow");
    await act(async () => {
      tomorrow.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
      tomorrow.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true }));
      tomorrow.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await settle(1);

    const trigger = need("composer-schedule-trigger");
    const send = need("composer-send") as HTMLButtonElement;
    expect(trigger.querySelector("[data-schedule-busy-spinner]")).not.toBeNull();
    expect(trigger.querySelector("svg.lucide-clock")).toBeNull();
    expect(send.disabled).toBe(true);
    expect(send.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      release(scheduledRow());
    });
    await settle(2);
    expect(trigger.querySelector("[data-schedule-busy-spinner]")).toBeNull();
    expect(trigger.querySelector("svg.lucide-clock")).not.toBeNull();
  });

  it("예약 메뉴는 구분선 1개, 줄 수 = 아이콘 수(평일 3=3 · 일요일 2=2), 두 줄 프리셋(높이 44 클래스), 맨 아래 시간대 줄이다", async () => {
    for (const [when, expectedRows] of [
      [NOW, 3],
      [SUNDAY, 2],
    ] as const) {
      vi.setSystemTime(when);
      await mountTree(channelElement());
      await typeInto("composer-input", "메뉴 구조 확인");
      await act(async () => {
        need("composer-schedule-trigger").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
      });
      await settle(1);

      const menu = need("composer-schedule-menu");
      const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      const separators = menu.querySelectorAll('[role="separator"]');
      expect(items).toHaveLength(expectedRows);
      expect(separators).toHaveLength(1);

      let iconCount = 0;
      for (const item of items) {
        const svgs = item.querySelectorAll("svg");
        expect(svgs).toHaveLength(1);
        iconCount += svgs.length;
      }
      expect(iconCount).toBe(items.length);

      // 프리셋 줄은 44px 두 줄 클래스.
      expect(need("composer-schedule-preset-tomorrow").className).toContain("min-h-menu-two-line");
      // 맨 아래는 시간대 줄.
      expect(menu.lastElementChild).toBe(need("composer-schedule-zone"));

      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = null;
    }
  });
});

describe("D8: 입력창 위 띠는 카드 폭·세로줄(0px)을 따르고 공용 InlineBanner 기본 모양을 바꾸지 않는다", () => {
  it("채널·스레드 입력창 모두 띠가 카드와 같은 패딩 그릇(form / p-3) 안에 mb-2로 바로 위에 서고, 대기는 --surface-muted · 실패는 --danger-soft다", async () => {
    scheduledApi.listAllScheduledMessages.mockResolvedValue([scheduledRow()]);
    await mountTree(
      createElement(Composer, {
        workspaceId: WS,
        channelId: CH,
        directory: makeDirectory([]),
        channels: CHANNELS,
        channelLabel: "일반",
        recipient: "place",
        dmAgent: null,
        quote: null,
        onCancelQuote: () => undefined,
        onSend: () => undefined,
      })
    );
    const channelBanner = need("composer-scheduled-banner");
    const channelCard = need("composer-frame");
    // 변조 증명 대상: `<ScheduledBanner>`를 `<form>` 밖으로 빼면 parentElement가 달라져 즉시 빨개진다.
    expect(channelBanner.closest("form")).toBe(channelCard.closest("form"));
    expect(channelBanner.parentElement).toBe(channelCard.parentElement);
    expect(channelBanner.className).toContain("mb-2");
    expect(channelBanner.className).toContain("min-h-composer-banner");
    expect(channelBanner.className).toContain("rounded-lg");
    expect(channelBanner.className).toContain("bg-surface-muted");
    expect(channelBanner.className).not.toContain("border-b");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    host = null;

    // 실패 띠는 옅은 위험 면(--danger-soft).
    scheduledApi.listAllScheduledMessages.mockResolvedValue([
      scheduledRow({ rootId: ROOT, status: "failed", failureReason: "missed", editableUntilMs: undefined }),
    ]);
    await mountTree(
      createElement(ThreadComposer, {
        workspaceId: WS,
        channelId: CH,
        rootId: ROOT,
        directory: makeDirectory([]),
        channels: CHANNELS,
        onSent: () => undefined,
      })
    );
    const threadBanner = need("thread-composer-scheduled-banner");
    const threadCard = need("thread-composer-frame");
    expect(threadBanner.parentElement).toBe(threadCard.parentElement?.parentElement);
    expect(threadBanner.parentElement?.className).toContain("p-3");
    expect(threadBanner.className).toContain("mb-2");
    expect(threadBanner.className).toContain("min-h-composer-banner");
    expect(threadBanner.className).toContain("rounded-lg");
    expect(threadBanner.className).toContain("bg-danger-soft");
    expect(threadBanner.className).toContain("text-danger");
  });

  it("공용 InlineBanner를 직접 쓰는 다른 화면은 전·후 차이가 0이다", async () => {
    await mountTree(
      createElement(
        "div",
        null,
        createElement(InlineBanner, { tone: "neutral", message: "중립 안내", testId: "plain-neutral" }),
        createElement(InlineBanner, { tone: "error", message: "오류 안내", testId: "plain-error" })
      )
    );
    const neutral = need("plain-neutral");
    const error = need("plain-error");
    expect(neutral.className).toContain("border-b");
    expect(neutral.className).toContain("bg-surface-hover");
    expect(neutral.className).toContain("px-4");
    expect(neutral.className).toContain("py-2");
    expect(neutral.className).toContain("text-body");
    expect(neutral.className).not.toContain("rounded-lg");
    expect(neutral.className).not.toContain("min-h-composer-banner");

    expect(error.className).toContain("border-b");
    expect(error.className).toContain("border-danger");
    expect(error.className).not.toContain("bg-danger-soft");
    expect(error.className).not.toContain("rounded-lg");
  });
});

describe("D6 답 가: 예약 목록 ⋯ 메뉴도 줄마다 아이콘 1개(줄 수 = 아이콘 수)", () => {
  it.each([
    ["보낼 예정(4줄)", scheduledRow(), 4],
    ["마감 30초 안 잠긴 줄(4줄)", scheduledRow({ sendAtMs: NOW + 20_000 }), 4],
    ["실패 missed(5줄)", scheduledRow({ status: "failed", failureReason: "missed", editableUntilMs: undefined }), 5],
    ["sessions_ended(4줄)", scheduledRow({ status: "failed", failureReason: "sessions_ended", editableUntilMs: undefined }), 4],
  ])("%s에서 ⋯ 메뉴의 줄 수와 아이콘 수가 같다", async (_label, row, expectedCount) => {
    await mountTree(
      createElement(
        "ul",
        null,
        createElement(ScheduledRow, {
          row,
          place: {
            kind: "public",
            label: "일반",
            markedLabel: "#일반",
            word: "channel",
            errorWord: "channel",
            isAgent: false,
            peer: null,
            known: true,
          },
          nowMs: NOW,
          offline: false,
          busy: null,
          error: null,
          onAction: () => undefined,
        })
      )
    );
    await act(async () => {
      need("scheduled-row-menu").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    });
    await settle(1);
    const panel = need("scheduled-row-menu-panel");
    const items = [...panel.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items).toHaveLength(expectedCount);
    for (const item of items) {
      const svgs = item.querySelectorAll("svg.lucide");
      expect(svgs).toHaveLength(1);
    }
  });
});

describe("명세 문서 일대일 대조 (docs/design-system/scheduled-messages-ui.md)", () => {
  it("1.1 · 1.2 · 1.3 · 1.6 · 1.10 다섯 절이 새 모양(시안 7 D4 · D5 · D6 · D8)을 담는다", () => {
    const section = (heading: string, nextHeading: string) => {
      const start = SPEC_MD.indexOf(heading);
      const end = SPEC_MD.indexOf(nextHeading, start + heading.length);
      expect(start, heading).toBeGreaterThan(-1);
      expect(end, nextHeading).toBeGreaterThan(start);
      return SPEC_MD.slice(start, end);
    };

    const s11 = section("### 1.1 컴포넌트 지정", "### 1.2 상태 1. 기본");
    const s12 = section("### 1.2 상태 1. 기본", "### 1.3 상태 2. 메뉴 열림");
    const s13 = section("### 1.3 상태 2. 메뉴 열림", "### 1.4 상태 3. 직접 고르기");
    const s16 = section("### 1.6 상태 5. 배너 (입력창 위)", "### 1.7 상태 6. 목록");
    const s110 = section("### 1.10 키보드와 접근성", "## 2. 폰");

    expect(s11).toContain("ArrowUp");
    expect(s11).toContain("34×34");
    expect(s11).toContain("폭 272");
    expect(s11).toContain("높이 44");
    expect(s11).toContain("폭 228");
    expect(s11).toContain("높이 36");
    expect(s11).toContain("모서리 14");
    expect(s11).toContain("--danger-soft");

    expect(s12).toContain("도구 줄 → 시계 → 보내기");
    expect(s12).toContain("오른쪽 누르면");
    expect(s12).toContain("돌림 표시");
    expect(s12).toContain("가로 넘침 0");

    expect(s13).toContain("272");
    expect(s13).toContain("44");
    expect(s13).toContain("줄 수 = 아이콘 수");
    expect(s13).toContain("구분선");
    expect(s13).toContain("[Sunrise]");
    expect(s13).toContain("[CalendarDays]");
    expect(s13).toContain("[CalendarClock]");
    expect(s13).not.toContain("[cal]");
    expect(s13).not.toContain("[clock]");

    expect(s16).toContain("차이 0px");
    expect(s16).toContain("카드 위 8px");
    expect(s16).toContain("높이 36");
    expect(s16).toContain("모서리 14");
    expect(s16).toContain("--danger-soft");
    expect(s16).toContain("banner.pendingNarrow");
    expect(s16).toContain("banner.failedNarrow");

    expect(s110).toContain("도구 줄 → 시계 단추 → 보내기 원");
    expect(s110).toContain("폭 228");
    expect(s110).toContain("text-wrap: balance");
    expect(s110).toContain("오른쪽 클릭");
    expect(s110).toContain("돌림 표시");
  });

  it("#6598: 스레드 메뉴 보정 상수 · 좁은 판 배너 연결 · 디자인 시스템 README §2.18 입력창 위 띠 규격을 지킨다", () => {
    expect(THREAD_SCHEDULE_MENU_ALIGN_OFFSET).toBe(-38);
    expect(SCHEDULE_MENU_SRC).toContain("alignOffset={inThread ? THREAD_SCHEDULE_MENU_ALIGN_OFFSET : undefined}");
    expect(SCHEDULE_MENU_SRC).toContain("collisionBoundary={threadBoundary}");
    expect(THREAD_COMPOSER_SRC).toMatch(/<ScheduledBanner[\s\S]*?\bnarrow\b[\s\S]*?testId="thread-composer-scheduled-banner"/);

    const start = DS_README_MD.indexOf("### 2.18 떠 있는 것");
    const end = DS_README_MD.indexOf("\n---", start);
    const s218 = DS_README_MD.slice(start, end);
    expect(s218).toContain("입력창 위 띠 한 벌 규격");
    expect(s218).toContain("text-meta");
    expect(s218).toContain('Button size="sm"');
    expect(s218).toContain("높이 **36**");
    expect(s218).toContain("어둡게에서는 `--surface`");
    expect(s218).toContain("안쪽 1px 하이라이트");
    expect(s218).toContain("InlineBanner");
  });
});
