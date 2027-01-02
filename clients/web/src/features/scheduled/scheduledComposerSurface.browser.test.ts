// @vitest-environment jsdom

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import type { Channel } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { ScheduledMessage } from "@momo/core/features/scheduled/types";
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
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { TOOLTIP_CLASS, TOOLTIP_SIDE_CLASS } from "@/design/ui/tooltip";
import { TOOLTIP_MOTION } from "@/design/motion";
import { menuRowClass } from "@/design/ui/dropdown-menu";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import {
  SCHEDULE_CUSTOM_ITEM_CLASS,
  SCHEDULE_MENU_CONTENT_CLASS,
  SCHEDULE_PRESET_ITEM_CLASS,
} from "./ScheduleSendMenu";

// =============================================================================
// #6586 실제 브라우저(WebKit · Chromium) 계산값 시험 (시안 7 D4 · D5 · D6 · D8).
//
// 진짜 `Composer` · `ThreadComposer` 가 그린 마크업을 Tailwind v4 컴파일 CSS와 함께
// 엔진에 올려 밝게·어둡게에서 다음을 계산된 값으로 잰다:
//   - 보내기 원 34×34 · 완전 원 · 시계 단추 34×34 · 스레드 판 320에서 가로 넘침 0
//   - 예약 메뉴 폭 272 · 두 줄 프리셋 높이 44
//   - 막힌 까닭 툴팁 폭 ≤ 228 · 여러 줄 어절 줄바꿈 · 판 가장자리 닿음 0
//   - 입력창 위 띠: 카드와 왼쪽·오른쪽 끝 차이 0px · 카드 위 8px · 높이 40px · 모서리 14px ·
//     대기 `--surface-muted` · 실패 `--danger-soft`
//
// 변조 증명: `Composer.tsx`에서 `<ScheduledBanner>`를 `<form>` 밖으로 빼면 넓은 창(1280)에서
// `banner.left - card.left === -24px`로 이 시험이 즉시 빨개진다.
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
  fetchAgentLiveness: vi.fn(),
  fetchApprovals: vi.fn(),
  sendThreadReply: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { clearDraft, clearThreadDraft } from "@/features/chat/draftStore";
import { Composer } from "@/features/chat/Composer";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { resetSchedulerDisabledForTest } from "./useScheduled";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");

const CATALOGS: Record<SupportedLocale, MessageCatalog> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

function testAppLocale(localeId: SupportedLocale): AppLocale {
  const context = resolveLocaleContext(localeId, { languages: [localeId], timeZone: "Asia/Seoul" });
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

function collectLiveMenuClasses(): string[] {
  const files = [
    join(WEB_ROOT, "src/features/scheduled/ScheduleSendMenu.tsx"),
    join(WEB_ROOT, "src/features/chat/ComposerCard.tsx"),
    join(WEB_ROOT, "src/design/ui/button.tsx"),
    join(WEB_ROOT, "src/design/ui/dropdown-menu.tsx"),
    join(WEB_ROOT, "src/design/ui/tooltip.tsx"),
  ];
  const tokens = new Set<string>([
    "thread-pane",
    "composer-card",
    "bg-pane",
    "bg-surface",
    "text-ink",
    "border-l",
    "border-line",
    "flex",
    "flex-col",
    "flex-1",
    "h-full",
    "mt-auto",
    "p-3",
    "overflow-hidden",
    "items-center",
    "justify-end",
    "gap-2",
    "pb-2",
    "pl-1",
    "pr-2",
    "pt-2",
  ]);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const match of src.matchAll(/"([^"\n]+)"/g)) {
      for (const word of (match[1] ?? "").split(/\s+/)) {
        if (word && !word.startsWith("/") && !word.includes("(")) {
          tokens.add(word);
        }
      }
    }
  }
  return [...tokens];
}

function buildLiveMenuHarnessJs(): string {
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { scheduleGate } from "@momo/core/features/scheduled/gate";
    import { scheduledPresets, scheduledZoneLine } from "@momo/core/features/scheduled/presets";
    import { ComposerSend } from "@/features/chat/ComposerCard";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";

    const NOW = ${NOW};

    (async () => {
      const ko = await koreanLocale();
      const rootEl = document.getElementById("root");
      if (!rootEl) return;
      const presets = scheduledPresets(ko.service, NOW);
      const zoneRef = scheduledZoneLine(presets[0]?.atMs ?? NOW);
      const zoneLine = ko.service.formatMessage(zoneRef.key, zoneRef.values);
      const gate = scheduleGate({
        offered: true,
        offline: false,
        schedulerDisabled: false,
        text: "스레드 예약 메뉴 자리 확인",
        attachments: [],
        commandDraft: false,
        personalCall: false,
        quoting: false,
        pendingCount: 0,
      });

      const makeCard = (surface, testIdPrefix) =>
        createElement(
          "div",
          { className: "composer-card" },
          createElement(
            "div",
            { className: "flex items-center justify-end gap-2 pb-2 pl-1 pr-2 pt-2" },
            createElement(ComposerSend, {
              testIdPrefix,
              type: "button",
              onClick: () => undefined,
              disabled: false,
              busy: false,
              label: "보내기",
              title: "보내기",
              showsSchedule: true,
              schedule: {
                gate,
                busy: false,
                presets,
                zoneLine,
                onOpen: () => undefined,
                onPickPreset: () => undefined,
                onPickCustom: () => undefined,
                onBlockedPress: () => undefined,
                returnFocus: () => undefined,
                blockedTitle: null,
                surface,
                testIdPrefix,
              },
            })
          )
        );

      createRoot(rootEl).render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            "div",
            { id: "harness-shell" },
            createElement(
              "div",
              { id: "channel-col" },
              makeCard("channel", "composer")
            ),
            createElement(
              "aside",
              {
                id: "thread-aside",
                "data-testid": "thread-panel",
                className: "thread-pane flex h-full flex-col overflow-hidden border-l border-line bg-pane",
              },
              createElement(
                "div",
                { className: "mt-auto p-3" },
                makeCard("thread", "thread-composer")
              )
            )
          ),
        })
      );
    })();
  `;
  const builderScript = `
    import { build } from "esbuild";
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const result = await build({
      stdin: {
        contents: Buffer.concat(chunks).toString("utf8"),
        resolveDir: process.argv[1],
        sourcefile: "scheduled-menu-harness.tsx",
        loader: "tsx",
      },
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: "es2022",
      tsconfig: process.argv[2],
      define: {
        "process.env.NODE_ENV": '"test"',
        "import.meta.env": "{}",
      },
    });
    process.stdout.write(result.outputFiles[0].text);
  `;
  // 이 시험 파일은 jsdom 환경이라 in-process esbuild가 TextEncoder의 Uint8Array 검사에 걸린다.
  // 번들 단계만 순수 Node 자식 프로세스에서 돌려 동일한 메모리 번들을 얻는다.
  return execFileSync(
    process.execPath,
    ["--input-type=module", "-e", builderScript, WEB_ROOT, join(WEB_ROOT, "tsconfig.app.json")],
    {
      cwd: WEB_ROOT,
      input: entry,
      encoding: "utf8",
      // 줄이지 않은 시험 묶음이라 화면이 늘면 함께 자란다. 앱의 크기는 gate-boot-bundle이 따로 잰다.
      maxBuffer: 64 * 1024 * 1024,
    }
  );
}

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();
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

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});

beforeEach(() => {
  for (const fn of Object.values(scheduledApi)) fn.mockReset();
  for (const fn of Object.values(api)) fn.mockReset();
  api.listChannels.mockResolvedValue(CHANNELS);
  api.fetchRoster.mockResolvedValue([]);
  api.fetchWorkHosts.mockResolvedValue([]);
  api.fetchApprovals.mockResolvedValue([]);
  scheduledApi.listAllScheduledMessages.mockResolvedValue([]);
  resetSchedulerDisabledForTest();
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

async function renderHtml(
  kind: "channel" | "thread",
  rows: ScheduledMessage[],
  locale: AppLocale = koLocale
): Promise<string> {
  scheduledApi.listAllScheduledMessages.mockResolvedValue(rows);
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const node =
    kind === "channel"
      ? createElement(Composer, {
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
      : createElement(ThreadComposer, {
          workspaceId: WS,
          channelId: CH,
          rootId: ROOT,
          directory: makeDirectory([]),
          channels: CHANNELS,
          onSent: () => undefined,
        });
  await act(async () => {
    mountedRoot?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [`/c/${CH}`] },
            createElement(
              OpenAgentProfileContext.Provider,
              { value: () => undefined },
              createElement(SessionProvider, { value: session() }, node)
            )
          )
        ),
      })
    );
  });
  await settle();
  const out = host.innerHTML;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host.remove();
  host = null;
  return out;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

const split = (cls: string) => cls.split(/\s+/).filter(Boolean);

describe("보내기 원 · 시계 · 메뉴 · 228 툴팁 · 입력창 위 띠 실제 엔진 계산값 (#6586)", () => {
  it.skipIf(ENGINES.length === 0)(
    "밝게·어둡게에서 계산된 치수·정렬·넘침 0·툴팁 228 줄바꿈·배너 색을 지킨다",
    async () => {
      const channelPendingHtml = await renderHtml("channel", [scheduledRow()]);
      const channelFailedHtml = await renderHtml("channel", [
        scheduledRow({ status: "failed", failureReason: "missed", editableUntilMs: undefined }),
      ]);
      const threadPendingHtml = await renderHtml("thread", [scheduledRow({ rootId: ROOT })]);

      const extraCandidates = [
        ...split(SCHEDULE_MENU_CONTENT_CLASS),
        ...split(menuRowClass({ className: SCHEDULE_PRESET_ITEM_CLASS })),
        ...split(menuRowClass({ className: SCHEDULE_CUSTOM_ITEM_CLASS })),
        ...split(TOOLTIP_CLASS),
        ...split(TOOLTIP_SIDE_CLASS.top),
        ...split(TOOLTIP_MOTION),
        "layer-overlay-surface",
        "min-w-pane-sm",
        "rounded-lg",
        "border",
        "border-line",
        "bg-surface-raised",
        "p-1",
        "text-ink",
        "shadow-lg",
        "bg-surface-muted",
        "bg-danger-soft",
        "text-danger",
        "text-meta",
        "text-label",
        "text-ink-muted",
        "flex",
        "flex-col",
        "min-w-0",
        "flex-1",
        "truncate",
        "size-4",
        "shrink-0",
        "relative",
        "inline-flex",
      ];

      const css = await compileTokensCss([
        ...classesOf(channelPendingHtml),
        ...classesOf(channelFailedHtml),
        ...classesOf(threadPendingHtml),
        ...extraCandidates,
      ]);

      const playwright = await import("playwright");
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const scheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({
              viewport: { width: 1280, height: 900 },
              colorScheme: scheme,
            });
            try {
              const page = await ctx.newPage();

              // 1) 채널 입력창 + 대기 띠 + 272 메뉴 + 228 툴팁.
              await page.setContent(`<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; }
#col { width: 900px; padding-top: 240px; box-sizing: border-box; }
#pane { width: 320px; overflow: clip; padding: 80px 16px 16px; position: relative; }
#tip-anchor { margin-left: 160px; }
</style></head><body class="bg-surface text-ink">
<div id="ref-muted" class="bg-surface-muted"></div>
<div id="ref-danger-soft" class="bg-danger-soft"></div>
<div id="col">${channelPendingHtml}</div>
<div id="menu" class="layer-overlay-surface min-w-pane-sm rounded-lg border border-line bg-surface-raised p-1 text-ink shadow-lg ${SCHEDULE_MENU_CONTENT_CLASS}">
  <div id="preset-row" class="${menuRowClass({ className: SCHEDULE_PRESET_ITEM_CLASS })}">
    <svg class="size-4 shrink-0"></svg>
    <div class="flex min-w-0 flex-1 flex-col">
      <span class="truncate text-label text-ink">내일</span>
      <span class="truncate text-meta text-ink-muted">오전 9:00 · 10월 23일 (금)</span>
    </div>
  </div>
</div>
<div id="pane">
  <span id="tip-anchor" class="relative inline-flex">
    <button type="button" class="size-icon-button">c</button>
    <span id="reason-tip" data-side="top" data-max-width="reason" class="${TOOLTIP_CLASS} ${TOOLTIP_SIDE_CLASS.top} ${TOOLTIP_MOTION}">
      인용 답장은 예약할 수 없어요. 인용을 지우면 예약할 수 있어요.
    </span>
  </span>
</div>
</body></html>`);

              const m1 = await page.evaluate(() => {
                const send = document.querySelector<HTMLElement>('[data-testid="composer-send"]')!;
                const clock = document.querySelector<HTMLElement>('[data-testid="composer-schedule-trigger"]')!;
                const banner = document.querySelector<HTMLElement>('[data-testid="composer-scheduled-banner"]')!;
                const card = document.querySelector<HTMLElement>('[data-testid="composer-frame"]')!;
                const menu = document.getElementById("menu")!;
                const preset = document.getElementById("preset-row")!;
                const tip = document.getElementById("reason-tip")!;
                const refMuted = getComputedStyle(document.getElementById("ref-muted")!).backgroundColor;

                const sR = send.getBoundingClientRect();
                const cR = clock.getBoundingClientRect();
                const bR = banner.getBoundingClientRect();
                const fR = card.getBoundingClientRect();
                const mR = menu.getBoundingClientRect();
                const pR = preset.getBoundingClientRect();
                const tR = tip.getBoundingClientRect();
                const bStyle = getComputedStyle(banner);

                return {
                  sendW: Math.round(sR.width),
                  sendH: Math.round(sR.height),
                  sendRadius: Number.parseFloat(getComputedStyle(send).borderRadius),
                  clockW: Math.round(cR.width),
                  clockH: Math.round(cR.height),
                  clockLeftOfSend: cR.right <= sR.left,
                  bannerLeftDelta: Math.round((bR.left - fR.left) * 100) / 100,
                  bannerRightDelta: Math.round((bR.right - fR.right) * 100) / 100,
                  bannerGap: Math.round((fR.top - bR.bottom) * 100) / 100,
                  bannerH: Math.round(bR.height),
                  bannerRadius: Number.parseFloat(bStyle.borderRadius),
                  bannerBgMatchesMuted: bStyle.backgroundColor === refMuted,
                  menuW: Math.round(mR.width),
                  presetH: Math.round(pR.height),
                  tipW: Math.round(tR.width),
                  tipH: Math.round(tR.height),
                };
              });

              expect(m1.sendW, `${engine} ${scheme} sendW`).toBe(34);
              expect(m1.sendH, `${engine} ${scheme} sendH`).toBe(34);
              expect(m1.sendRadius, `${engine} ${scheme} sendRadius`).toBeGreaterThanOrEqual(17);
              expect(m1.clockW, `${engine} ${scheme} clockW`).toBe(34);
              expect(m1.clockH, `${engine} ${scheme} clockH`).toBe(34);
              expect(m1.clockLeftOfSend, `${engine} ${scheme} clock left of send`).toBe(true);
              expect(Math.abs(m1.bannerLeftDelta), `${engine} ${scheme} bannerLeftDelta`).toBeLessThanOrEqual(0.5);
              expect(Math.abs(m1.bannerRightDelta), `${engine} ${scheme} bannerRightDelta`).toBeLessThanOrEqual(0.5);
              expect(m1.bannerGap, `${engine} ${scheme} bannerGap`).toBe(8);
              expect(m1.bannerH, `${engine} ${scheme} bannerH`).toBe(40);
              expect(m1.bannerRadius, `${engine} ${scheme} bannerRadius`).toBe(14);
              expect(m1.bannerBgMatchesMuted, `${engine} ${scheme} pending bg`).toBe(true);
              expect(m1.menuW, `${engine} ${scheme} menuW`).toBe(272);
              expect(m1.presetH, `${engine} ${scheme} presetH`).toBe(44);
              expect(m1.tipW, `${engine} ${scheme} tipW`).toBeLessThanOrEqual(228);
              expect(m1.tipH, `${engine} ${scheme} tipH wraps`).toBeGreaterThan(36);

              // 2) 실패 띠 면 색(--danger-soft).
              await page.setContent(`<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; }
#col { width: 900px; }
</style></head><body class="bg-surface text-ink">
<div id="ref-danger-soft" class="bg-danger-soft"></div>
<div id="col">${channelFailedHtml}</div>
</body></html>`);
              const failedOk = await page.evaluate(() => {
                const banner = document.querySelector<HTMLElement>('[data-testid="composer-scheduled-banner"]')!;
                const ref = getComputedStyle(document.getElementById("ref-danger-soft")!).backgroundColor;
                return getComputedStyle(banner).backgroundColor === ref;
              });
              expect(failedOk, `${engine} ${scheme} failed bg`).toBe(true);

              // 3) 스레드 판 320: 시계와 보내기가 카드 밖으로 나가지 않음(가로 넘침 0) + 띠 세로줄 0px.
              await page.setContent(`<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; }
#thread { width: 320px; box-sizing: border-box; }
</style></head><body class="bg-surface text-ink">
<div id="thread">${threadPendingHtml}</div>
</body></html>`);
              const m3 = await page.evaluate(() => {
                const card = document.querySelector<HTMLElement>('[data-testid="thread-composer-frame"]')!;
                const send = document.querySelector<HTMLElement>('[data-testid="thread-composer-send"]')!;
                const clock = document.querySelector<HTMLElement>('[data-testid="thread-composer-schedule-trigger"]')!;
                const banner = document.querySelector<HTMLElement>('[data-testid="thread-composer-scheduled-banner"]')!;
                const fR = card.getBoundingClientRect();
                const sR = send.getBoundingClientRect();
                const cR = clock.getBoundingClientRect();
                const bR = banner.getBoundingClientRect();
                return {
                  sendOverflow: Math.max(0, sR.right - fR.right),
                  clockOverflow: Math.max(0, fR.left - cR.left),
                  bannerLeftDelta: Math.round((bR.left - fR.left) * 100) / 100,
                  bannerRightDelta: Math.round((bR.right - fR.right) * 100) / 100,
                  bannerGap: Math.round((fR.top - bR.bottom) * 100) / 100,
                };
              });
              expect(m3.sendOverflow, `${engine} ${scheme} thread 320 send overflow`).toBe(0);
              expect(m3.clockOverflow, `${engine} ${scheme} thread 320 clock overflow`).toBe(0);
              expect(Math.abs(m3.bannerLeftDelta), `${engine} ${scheme} thread bannerLeftDelta`).toBeLessThanOrEqual(0.5);
              expect(Math.abs(m3.bannerRightDelta), `${engine} ${scheme} thread bannerRightDelta`).toBeLessThanOrEqual(0.5);
              expect(m3.bannerGap, `${engine} ${scheme} thread bannerGap`).toBe(8);
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
    },
    60_000
  );

  it.skipIf(ENGINES.length === 0)(
    "#6598: 스레드 판(폭 320) 예약 메뉴 왼쪽 끝 ≥ 판 왼쪽 끝(채널 그대로) · 일곱 언어 320 띠 한 줄 높이 40 · 긴 까닭 툴팁 마지막 줄 고아 낱말 0",
    async () => {
      // 일곱 언어 × 대기/실패 스레드 배너 마크업을 진짜 ThreadComposer에서 뽑는다.
      const bannerHtmls: Array<{ locale: SupportedLocale; tone: "pending" | "failed"; html: string }> = [];
      for (const localeId of supportedLocales) {
        const locale = testAppLocale(localeId);
        bannerHtmls.push({
          locale: localeId,
          tone: "pending",
          html: await renderHtml("thread", [scheduledRow({ rootId: ROOT })], locale),
        });
        bannerHtmls.push({
          locale: localeId,
          tone: "failed",
          html: await renderHtml(
            "thread",
            [scheduledRow({ rootId: ROOT, status: "failed", failureReason: "missed", editableUntilMs: undefined })],
            locale
          ),
        });
      }

      const css = await compileTokensCss([
        ...collectLiveMenuClasses(),
        ...bannerHtmls.flatMap((entry) => classesOf(entry.html)),
        ...split(TOOLTIP_CLASS),
        ...split(TOOLTIP_SIDE_CLASS.top),
        ...split(TOOLTIP_MOTION),
        "relative",
        "inline-flex",
        "size-icon-button",
      ]);
      const liveBundle = buildLiveMenuHarnessJs();
      const playwright = await import("playwright");

      const reasonCases = [
        { lang: "en", text: "Commands can't be scheduled. Remove the command to schedule it." },
        { lang: "en", text: "Quoted replies can't be scheduled. Remove the quote to schedule it." },
        { lang: "en", text: "A file didn't upload. Upload it again or remove it to schedule." },
        { lang: "ko", text: "인용 답장은 예약할 수 없어요. 인용을 지우면 예약할 수 있어요." },
        { lang: "ko", text: "올리지 못한 파일이 있어요. 다시 올리거나 지우면 예약할 수 있어요." },
      ] as const;

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const scheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({
              viewport: { width: 1280, height: 900 },
              colorScheme: scheme,
              reducedMotion: "reduce",
            });
            try {
              const page = await ctx.newPage();

              // 1) 실제 Radix ScheduleSendMenu: 스레드 판(폭 320, left=960) 메뉴 왼쪽 끝 ≥ 판 왼쪽 끝, 채널은 기존 align=end 그대로.
              await page.setContent(`<!doctype html><html lang="ko" data-theme="${scheme}"><head><style>${css}
html, body { margin: 0; padding: 0; }
#harness-shell { display: flex; width: 1280px; height: 900px; }
#channel-col { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; padding: 24px; }
#thread-aside { width: 320px; flex: 0 0 320px; }
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-surface text-ink"><div id="root"></div></body></html>`);
              await page.addScriptTag({ content: liveBundle });
              await page.locator('[data-testid="thread-composer-schedule-trigger"]').waitFor({ timeout: 15_000 });

              await page.locator('[data-testid="thread-composer-schedule-trigger"]').click();
              await page.locator('[data-testid="thread-composer-schedule-menu"]').waitFor({ timeout: 10_000 });
              await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
              const threadMenuBox = await page.evaluate(() => {
                const panel = document.querySelector<HTMLElement>('[data-testid="thread-panel"]')!.getBoundingClientRect();
                const send = document.querySelector<HTMLElement>('[data-testid="thread-composer-send"]')!.getBoundingClientRect();
                const menu = document.querySelector<HTMLElement>('[data-testid="thread-composer-schedule-menu"]')!.getBoundingClientRect();
                return {
                  panelLeft: panel.left,
                  panelRight: panel.right,
                  panelW: Math.round(panel.width),
                  sendRight: send.right,
                  menuLeft: menu.left,
                  menuRight: menu.right,
                  menuW: Math.round(menu.width),
                };
              });
              expect(threadMenuBox.panelW, `${engine} ${scheme} thread panel width`).toBe(320);
              expect(threadMenuBox.menuW, `${engine} ${scheme} thread menu width`).toBe(272);
              expect(threadMenuBox.menuLeft, `${engine} ${scheme} thread menu left >= panel left`).toBeGreaterThanOrEqual(
                threadMenuBox.panelLeft
              );
              expect(threadMenuBox.menuRight, `${engine} ${scheme} thread menu right <= panel right`).toBeLessThanOrEqual(
                threadMenuBox.panelRight
              );
              expect(
                Math.abs(threadMenuBox.menuRight - threadMenuBox.sendRight),
                `${engine} ${scheme} thread menu aligns with send right edge`
              ).toBeLessThanOrEqual(1);

              await pressEscapeWhenReady(page);
              await page.locator('[data-testid="thread-composer-schedule-menu"]').waitFor({ state: "detached", timeout: 5_000 });
              await page.locator('[data-testid="composer-schedule-trigger"]').click();
              await page.locator('[data-testid="composer-schedule-menu"]').waitFor({ timeout: 10_000 });
              await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
              const channelMenuBox = await page.evaluate(() => {
                const trigger = document.querySelector<HTMLElement>('[data-testid="composer-schedule-trigger"]')!.getBoundingClientRect();
                const menu = document.querySelector<HTMLElement>('[data-testid="composer-schedule-menu"]')!.getBoundingClientRect();
                return {
                  menuW: Math.round(menu.width),
                  rightDelta: Math.abs(menu.right - trigger.right),
                };
              });
              expect(channelMenuBox.menuW, `${engine} ${scheme} channel menu width`).toBe(272);
              expect(channelMenuBox.rightDelta, `${engine} ${scheme} channel menu align=end unchanged`).toBeLessThanOrEqual(1);

              // 2) 폭 320 스레드 판에서 일곱 언어 × 대기/실패 띠 모두 한 줄 · 높이 40.
              for (const entry of bannerHtmls) {
                await page.setContent(`<!doctype html><html lang="${entry.locale}" data-theme="${scheme}"><head><style>${css}
html, body { margin: 0; }
#thread { width: 320px; box-sizing: border-box; border-left: 1px solid var(--line); }
</style></head><body class="bg-surface text-ink"><div id="thread">${entry.html}</div></body></html>`);
                const bm = await page.evaluate(() => {
                  const banner = document.querySelector<HTMLElement>('[data-testid="thread-composer-scheduled-banner"]')!;
                  const textSpan = banner.querySelector<HTMLElement>("span.text-balance")!;
                  const range = document.createRange();
                  range.selectNodeContents(textSpan);
                  const tops = new Set(
                    [...range.getClientRects()]
                      .filter((r) => r.width > 0 && r.height > 0)
                      .map((r) => Math.round(r.top / 4))
                  );
                  return {
                    h: Math.round(banner.getBoundingClientRect().height),
                    lines: tops.size,
                    text: textSpan.textContent ?? "",
                  };
                });
                expect(bm.h, `${engine} ${scheme} ${entry.locale} ${entry.tone} height (${bm.text})`).toBe(40);
                expect(bm.lines, `${engine} ${scheme} ${entry.locale} ${entry.tone} single line (${bm.text})`).toBe(1);
              }

              // 3) 긴 까닭 툴팁(영어 포함, 폭 228 유지): 마지막 줄에 낱말 하나만 홀로 남지 않는다.
              for (const sample of reasonCases) {
                await page.setContent(`<!doctype html><html lang="${sample.lang}" data-theme="${scheme}"><head><style>${css}
html, body { margin: 0; }
#pane { width: 360px; padding: 120px 16px 16px; position: relative; }
#tip-anchor { margin-left: 160px; }
</style></head><body class="bg-surface text-ink"><div id="pane">
  <span id="tip-anchor" class="relative inline-flex">
    <button type="button" class="size-icon-button">c</button>
    <span id="reason-tip" data-side="top" data-max-width="reason" class="${TOOLTIP_CLASS} ${TOOLTIP_SIDE_CLASS.top} ${TOOLTIP_MOTION}">${sample.text}</span>
  </span>
</div></body></html>`);
                const tm = await page.evaluate(() => {
                  const tip = document.getElementById("reason-tip")!;
                  const textNode = tip.firstChild as Text;
                  const str = textNode.data;
                  const byLine = new Map<number, string[]>();
                  const wordRe = /\S+/g;
                  let match: RegExpExecArray | null;
                  while ((match = wordRe.exec(str)) !== null) {
                    const range = document.createRange();
                    range.setStart(textNode, match.index);
                    range.setEnd(textNode, match.index + match[0].length);
                    const rect = range.getBoundingClientRect();
                    const key = Math.round(rect.top / 4);
                    const list = byLine.get(key) ?? [];
                    list.push(match[0]);
                    byLine.set(key, list);
                  }
                  const lines = [...byLine.entries()].sort(([a], [b]) => a - b).map(([, words]) => words);
                  return {
                    w: Math.round(tip.getBoundingClientRect().width),
                    textWrap: getComputedStyle(tip).getPropertyValue("text-wrap"),
                    lines,
                  };
                });
                expect(tm.w, `${engine} ${scheme} tooltip width (${sample.text})`).toBeLessThanOrEqual(228);
                expect(tm.lines.length, `${engine} ${scheme} tooltip wraps (${sample.text})`).toBeGreaterThanOrEqual(2);
                expect(
                  tm.lines[tm.lines.length - 1]?.length ?? 0,
                  `${engine} ${scheme} no orphan word on last line (${JSON.stringify(tm.lines)})`
                ).toBeGreaterThanOrEqual(2);
              }
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );
});
