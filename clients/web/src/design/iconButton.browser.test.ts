// @vitest-environment jsdom

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ArrowUp, Search } from "lucide-react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { compile } from "tailwindcss";
import { createRequire } from "node:module";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { WorkHost, WorkSession } from "@momo/core/lib/api";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { IconButton, type IconButtonSize } from "@/design/ui/icon-button";
import { Gallery } from "@/design/Gallery";
import { AttachmentDownloadButton } from "@/features/attachments/AttachmentDownloadButton";
import { AttachmentOpenPdfButton } from "@/features/attachments/AttachmentOpenPdfButton";
import { DraftRow } from "@/features/drafts/DraftsRoute";
import { EmojiPickerPanel } from "@/features/emoji/EmojiPickerPanel";
import { EMOJI_CATEGORY_TABS } from "@/features/emoji/catalog";
import { ReminderRow } from "@/features/reminders/RemindersPanel";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { SessionProvider, type SessionContextValue } from "@/app/session";

// =============================================================================
// 웹 아이콘 단추 브라우저 실측 (DS-12, #6080)
//
// 지키는 것:
//   (1) 공용 IconButton 크기 3종(sm 28 · md 32 · default 34)의 계산 크기가 규격과 일치하고,
//       진행 중(busy) 토글과 키보드 초점(Tab) 시 크기 · 자리 이동이 0px이며 안쪽 2px 초점 고리가 보인다.
//   (2) 옮긴 다섯 기능 폴더(attachments · drafts · emoji · reminders · workConsole)마다 한 곳 이상(실제 7장면:
//       AttachmentDownloadButton 타임라인/라이트박스 · AttachmentOpenPdfButton · DraftRow 메뉴 ·
//       EmojiPickerPanel 카테고리 탭 · ReminderRow 메뉴 · WorkConsoleRoute 넓게 보기)의 옮기기 전/후 크기 · 자리 이동 0px,
//       모서리 반경 동일, 키보드 초점 고리 가시성을 밝게 · 어둡게에서 실측한다.
//   (3) 갤러리 아이콘 단추 구역(크기 3 × 상태 6 + 종류 4 · 열린 툴팁)이 폭 1280과 420에서
//       가로 넘침 0px이고, OORT_CAPTURE_6080_DIR이 지정되면 밝게 · 어둡게 스크린샷과 실측 JSON을 남긴다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const SESSION_ID = "00000000-0000-7000-8000-0000000000a1";
const HOST_ID = "00000000-0000-7000-8000-0000000000h1";

const PDF = {
  id: "0199eeee-0000-7000-8000-0000000000p1",
  name: "분기-보고서.pdf",
  mime: "application/pdf",
  sizeBytes: 182_000,
};

const WORK_SESSION: WorkSession = {
  id: SESSION_ID,
  workspaceId: WS,
  channelId: CH,
  channelMessageId: null,
  ownerMemberId: ME,
  agentMemberId: null,
  label: "DS-12 점검 세션",
  hostId: HOST_ID,
  state: "running",
  display: { active: false, width: null, height: null, fps: null, controllerMemberId: null },
  controlState: "none",
  startedAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_010_000,
  endedAtMs: null,
} as unknown as WorkSession;

const WORK_HOST: WorkHost = {
  id: HOST_ID,
  workspaceId: WS,
  displayName: "studio-mac",
  status: "online",
  lastSeenAtMs: 1_800_000_010_000,
  os: "macos",
} as unknown as WorkHost;

vi.mock("@/features/work/useWorkSessions", () => ({
  useWorkSessions: () => ({ data: [WORK_SESSION], error: null, isPending: false, refetch: () => undefined }),
  useWorkHosts: () => ({ data: [WORK_HOST], error: null, isPending: false, refetch: () => undefined }),
  useWorkSessionRail: () => ({ uncovered: [], liveEvents: [], controlFrames: [] }),
}));
vi.mock("@/features/work/WorkSessionDetail", () => ({ WorkSessionDetail: () => null }));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({ groups: { channels: [], dms: [] }, data: [], error: null }),
    useDirectory: () => ({ directory: makeDirectory([]), data: [], error: null }),
  };
});
vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
  useBrowserOffline: () => false,
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const { WorkConsoleRoute } = await import("@/features/workConsole/WorkConsoleRoute");

const requestedEngine = process.env.OORT_BROWSER_ENGINE;
const TARGET_ENGINES: EngineName[] =
  requestedEngine === "chromium" || requestedEngine === "webkit"
    ? ENGINES.filter((engine) => engine === requestedEngine)
    : ENGINES;

const HERE = dirname(fileURLToPath(import.meta.url));
const PREVIEW_CSS_SRC = readFileSync(join(HERE, "gallery-preview.css"), "utf8");
const require_ = createRequire(import.meta.url);

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    // DraftRow는 `(hover: none)`일 때 오버플로 메뉴 단추를 즉시 그린다.
    matches: query === "(hover: none)",
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
});

function renderHtml(element: ReactElement, selector?: string): string {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(LocaleProvider, { locale: koLocale, children: element }));
  });
  act(() => undefined);
  const html = selector
    ? (host.querySelector(selector)?.outerHTML ?? "")
    : host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return html;
}

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)]
    .flatMap((m) => (m[1] ?? "").replaceAll("&amp;", "&").split(/\s+/))
    .filter(Boolean);

async function compileGalleryPreviewCss(): Promise<string> {
  const compiler = await compile(PREVIEW_CSS_SRC, {
    base: HERE,
    loadStylesheet: async (id: string, base: string) => {
      if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
        const path = require_.resolve("tailwindcss/index.css");
        return { path, base: dirname(path), content: readFileSync(path, "utf8") };
      }
      const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
  });
  return compiler.build([]);
}

function htmlDoc(css: string, body: string, colorScheme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${colorScheme}" data-focus-modality="keyboard"><head><style>${css}
html, body { margin: 0; }
</style></head><body class="bg-canvas text-ink">${body}</body></html>`;
}

interface SitePair {
  id: string;
  folder: string;
  expectedPx: number;
  expectedRadiusPx: number;
  afterSelector: string;
  afterHtml: string;
  beforeHtml: string;
}

function replaceButtonClass(
  html: string,
  replacements: ReadonlyArray<readonly [string, string]>
): string {
  const wrap = document.createElement("div");
  wrap.innerHTML = html;
  for (const [selector, className] of replacements) {
    const el = wrap.querySelector(selector);
    if (!el) throw new Error(`replaceButtonClass: missing ${selector}`);
    el.setAttribute("class", className);
  }
  return wrap.innerHTML;
}

function buildMigratedSitePairs(): SitePair[] {
  const dlTimelineAfter = renderHtml(
    createElement(
      "div",
      { className: "flex items-center gap-1 p-2" },
      createElement(AttachmentDownloadButton, {
        workspaceId: WS,
        channelId: CH,
        attachment: PDF,
        joinsMessageRow: true,
        tooltipSide: "row",
      })
    )
  );
  const dlTimelineBefore = `<div class="flex items-center gap-1 p-2"><span class="relative inline-flex"><button type="button" aria-label="분기-보고서.pdf 내려받기" data-testid="attachment-download" data-row-action="" class="touch-target flex size-control shrink-0 items-center justify-center rounded-sm text-ink-muted press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring"><svg aria-hidden="true" class="size-4" width="16" height="16"></svg></button></span></div>`;

  const dlLightboxAfter = renderHtml(
    createElement(
      "div",
      { className: "flex items-center gap-2 p-2" },
      createElement(AttachmentDownloadButton, {
        workspaceId: WS,
        channelId: CH,
        attachment: PDF,
        tapTarget: true,
        className: "glass pointer-events-auto size-icon-button rounded-full text-ink",
      })
    )
  );
  const dlLightboxBefore = `<div class="flex items-center gap-2 p-2"><span class="relative inline-flex"><button type="button" aria-label="분기-보고서.pdf 내려받기" data-testid="attachment-download" class="tap-target flex size-icon-button shrink-0 items-center justify-center rounded-full text-ink glass pointer-events-auto press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring"><svg aria-hidden="true" class="size-4" width="16" height="16"></svg></button></span></div>`;

  const pdfOpenAfter = renderHtml(
    createElement(
      "div",
      { className: "flex items-center gap-1 p-2" },
      createElement(AttachmentOpenPdfButton, {
        workspaceId: WS,
        channelId: CH,
        attachment: PDF,
      })
    )
  );
  const pdfOpenBefore = `<div class="flex items-center gap-1 p-2"><span class="relative inline-flex"><button type="button" aria-label="분기-보고서.pdf 새 창에서 PDF 열기" data-testid="attachment-open-pdf" data-row-action="" class="touch-target flex size-control shrink-0 items-center justify-center rounded-sm text-ink-muted press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring"><svg aria-hidden="true" class="size-4" width="16" height="16"></svg></button></span></div>`;

  const draftRowAfter = renderHtml(
    createElement(
      MemoryRouter,
      null,
      createElement(
        "ul",
        { className: "w-pane" },
        createElement(DraftRow, {
          item: {
            workspaceId: WS,
            channelId: CH,
            text: "초안 내용",
            atMs: 1_800_000_000_000,
            preview: "초안 내용",
            destination: { text: "일반", handle: null, kind: "public", isAgent: false },
          },
          nowMs: 1_800_000_060_000,
          onDelete: () => undefined,
          onCloseAutoFocus: () => undefined,
        })
      )
    ),
    "ul"
  );
  // 옮기기 전 DraftRow 오버플로 단추의 정확한 마크업(같은 <li> · <div> 그릇 안).
  const draftRowBefore = replaceButtonClass(draftRowAfter, [
    [
      '[data-testid="draft-row-menu"]',
      "tap-target flex size-control items-center justify-center rounded-sm text-ink-muted press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring data-[state=open]:bg-surface-hover data-[state=open]:text-ink",
    ],
  ]);

  const emojiTabsAfter = renderHtml(
    createElement(EmojiPickerPanel, {
      itemPrefix: "emoji-item",
      entries: [],
      loading: false,
      error: false,
      onRetry: () => undefined,
      onPick: () => undefined,
      seed: [],
      searchRef: { current: null },
      skinOpen: false,
      onSkinOpenChange: () => undefined,
      autoFocusSearch: false,
    }),
    '[role="tablist"]'
  );
  const emojiTabsBefore = (() => {
    const wrap = document.createElement("div");
    wrap.innerHTML = emojiTabsAfter;
    const tabs = [...wrap.querySelectorAll('[role="tab"]')];
    if (tabs.length === 0) throw new Error("emojiTabsBefore: no tabs rendered");
    for (const tab of tabs) {
      const selected = tab.getAttribute("aria-selected") === "true";
      tab.setAttribute(
        "class",
        selected
          ? "tap-target flex size-control shrink-0 items-center justify-center rounded-sm press focus-visible:focus-ring bg-accent-soft text-ink active:bg-surface-pressed"
          : "tap-target flex size-control shrink-0 items-center justify-center rounded-sm press focus-visible:focus-ring text-ink-muted hover:bg-surface-hover hover:text-ink"
      );
    }
    return wrap.innerHTML;
  })();

  const reminderRowAfter = renderHtml(
    createElement(
      MemoryRouter,
      null,
      createElement(
        "ul",
        { className: "w-pane" },
        createElement(ReminderRow, {
          reminder: {
            id: "00000000-0000-7000-8000-000000000401",
            workspaceId: WS,
            memberId: ME,
            channelId: CH,
            messageId: "00000000-0000-7000-8000-000000000301",
            dueAtMs: 1_800_003_600_000,
            createdAtMs: 1_800_000_000_000,
            messagePreview: "분기 점검 초안 확인",
            messageSeq: 12,
          },
          channelLabel: "#일반",
          nowMs: 1_800_000_060_000,
          offline: false,
          pending: false,
          onComplete: () => undefined,
          onSnoozePreset: () => undefined,
          onSnoozeCustom: () => undefined,
          onDelete: () => undefined,
        })
      )
    ),
    "ul"
  );
  const reminderRowBefore = replaceButtonClass(reminderRowAfter, [
    [
      '[data-testid="reminder-row-menu"]',
      "tap-target flex size-control items-center justify-center rounded-sm text-ink-muted press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring data-[state=open]:bg-surface-hover data-[state=open]:text-ink",
    ],
  ]);

  const session = {
    workspaceId: WS,
    connStatus: "connected",
    session: { member: { id: ME } },
  } as unknown as SessionContextValue;
  const workConsoleAfter = renderHtml(
    createElement(
      MemoryRouter,
      { initialEntries: [`/work?session=${SESSION_ID}`] },
      createElement(
        SessionProvider,
        { value: session },
        createElement(WorkConsoleRoute)
      )
    ),
    '[data-testid="work-console-detail-location"]'
  );
  const workConsoleBefore = replaceButtonClass(workConsoleAfter, [
    [
      '[data-testid="work-console-detail-wide"]',
      "pane-wide-toggle flex size-control-sm shrink-0 items-center justify-center rounded-md text-ink-muted press hover:bg-surface-hover focus-visible:focus-ring",
    ],
  ]);

  return [
    {
      id: "attachments-download-timeline",
      folder: "features/attachments",
      expectedPx: 32,
      expectedRadiusPx: 6,
      afterSelector: '[data-testid="attachment-download"]',
      afterHtml: dlTimelineAfter,
      beforeHtml: dlTimelineBefore,
    },
    {
      id: "attachments-download-lightbox",
      folder: "features/attachments",
      expectedPx: 34,
      expectedRadiusPx: 9999,
      afterSelector: '[data-testid="attachment-download"]',
      afterHtml: dlLightboxAfter,
      beforeHtml: dlLightboxBefore,
    },
    {
      id: "attachments-open-pdf",
      folder: "features/attachments",
      expectedPx: 32,
      expectedRadiusPx: 6,
      afterSelector: '[data-testid="attachment-open-pdf"]',
      afterHtml: pdfOpenAfter,
      beforeHtml: pdfOpenBefore,
    },
    {
      id: "drafts-row-menu",
      folder: "features/drafts",
      expectedPx: 32,
      expectedRadiusPx: 6,
      afterSelector: '[data-testid="draft-row-menu"]',
      afterHtml: draftRowAfter,
      beforeHtml: draftRowBefore,
    },
    {
      id: "emoji-category-tab",
      folder: "features/emoji",
      expectedPx: 32,
      expectedRadiusPx: 6,
      afterSelector: `[data-testid="emoji-cat-${EMOJI_CATEGORY_TABS[1]!.id}"]`,
      afterHtml: emojiTabsAfter,
      beforeHtml: emojiTabsBefore,
    },
    {
      id: "reminders-row-menu",
      folder: "features/reminders",
      expectedPx: 32,
      expectedRadiusPx: 6,
      afterSelector: '[data-testid="reminder-row-menu"]',
      afterHtml: reminderRowAfter,
      beforeHtml: reminderRowBefore,
    },
    {
      id: "workConsole-detail-wide",
      folder: "features/workConsole",
      expectedPx: 28,
      expectedRadiusPx: 10,
      afterSelector: '[data-testid="work-console-detail-wide"]',
      afterHtml: workConsoleAfter,
      beforeHtml: workConsoleBefore,
    },
  ];
}

describe("IconButton 브라우저 실측 (DS-12 #6080)", () => {
  it.skipIf(TARGET_ENGINES.length === 0)(
    "크기 3종(28 · 32 · 34) · 옮긴 5폴더 0px 이동 · 초점 고리 · 갤러리 밝게/어둡게 실측",
    async () => {
      const sites = buildMigratedSitePairs();
      for (const site of sites) {
        expect(site.afterHtml.length, `${site.id} afterHtml`).toBeGreaterThan(0);
        expect(site.beforeHtml.length, `${site.id} beforeHtml`).toBeGreaterThan(0);
        expect(site.beforeHtml, `${site.id} before/after 마크업 비교 대상`).not.toBe(site.afterHtml);
      }

      const sizesSpec: readonly { size: IconButtonSize; px: number }[] = [
        { size: "sm", px: 28 },
        { size: "md", px: 32 },
        { size: "default", px: 34 },
      ];
      const primitiveHtml = renderHtml(
        createElement(
          "div",
          { className: "flex items-center gap-4 p-4" },
          ...sizesSpec.flatMap(({ size }) => [
            createElement(IconButton, {
              key: `${size}-ghost`,
              id: `ib-${size}-ghost`,
              size,
              variant: "ghost",
              label: `검색 ${size}`,
              children: createElement(Search, { "aria-hidden": "true" }),
            }),
            createElement(IconButton, {
              key: `${size}-default`,
              id: `ib-${size}-default`,
              size,
              variant: "default",
              label: `보내기 ${size}`,
              children: createElement(ArrowUp, { "aria-hidden": "true" }),
            }),
            createElement(IconButton, {
              key: `${size}-busy`,
              id: `ib-${size}-busy`,
              size,
              variant: "ghost",
              busy: true,
              label: `확인 중 ${size}`,
              children: createElement(Search, { "aria-hidden": "true" }),
            }),
          ])
        )
      );

      const galleryGridHtml = renderHtml(
        createElement(MemoryRouter, null, createElement(Gallery)),
        '[data-testid="icon-button-size-state-grid"]'
      );
      expect(galleryGridHtml.length).toBeGreaterThan(0);

      const allClasses = [
        "bg-canvas",
        "bg-surface",
        "text-ink",
        "p-4",
        "p-6",
        "max-w-full",
        ...classesOf(primitiveHtml),
        ...classesOf(galleryGridHtml),
        ...sites.flatMap((s) => [...classesOf(s.afterHtml), ...classesOf(s.beforeHtml)]),
      ];
      const [tokensCss, previewCss] = await Promise.all([
        compileTokensCss(allClasses),
        compileGalleryPreviewCss(),
      ]);
      const fullCss = `${tokensCss}\n${previewCss}`;

      const captureDir = process.env.OORT_CAPTURE_6080_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });
      const measured: Record<string, unknown> = {};

      const playwright = await import("playwright");

      for (const engine of TARGET_ENGINES) {
        const browser = await playwright[engine].launch({ headless: true });
        try {
          for (const colorScheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({
              viewport: { width: 1280, height: 900 },
              colorScheme,
              reducedMotion: "reduce",
            });
            try {
              const page = await ctx.newPage();
              const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";

              // (1) IconButton 크기 3종(28 · 32 · 34) + busy 0px + Tab 초점 고리.
              await page.setContent(
                htmlDoc(
                  fullCss,
                  `<button id="lead" type="button">앞</button>${primitiveHtml}`,
                  colorScheme
                )
              );
              const primReport: Record<string, unknown> = {};
              for (const { size, px } of sizesSpec) {
                const ghostRect = await page
                  .locator(`#ib-${size}-ghost`)
                  .evaluate((el) => {
                    const r = el.getBoundingClientRect();
                    const svg = el.querySelector("svg")?.getBoundingClientRect();
                    return {
                      x: r.x,
                      y: r.y,
                      w: r.width,
                      h: r.height,
                      svgW: svg?.width ?? 0,
                      svgH: svg?.height ?? 0,
                    };
                  });
                const busyRect = await page
                  .locator(`#ib-${size}-busy`)
                  .evaluate((el) => {
                    const r = el.getBoundingClientRect();
                    return { w: r.width, h: r.height };
                  });
                expect(ghostRect.w, `${engine} ${colorScheme} ${size} width`).toBe(px);
                expect(ghostRect.h, `${engine} ${colorScheme} ${size} height`).toBe(px);
                expect(ghostRect.svgW, `${engine} ${colorScheme} ${size} svgW`).toBe(16);
                expect(ghostRect.svgH, `${engine} ${colorScheme} ${size} svgH`).toBe(16);
                expect(busyRect.w, `${engine} ${colorScheme} ${size} busy width`).toBe(px);
                expect(busyRect.h, `${engine} ${colorScheme} ${size} busy height`).toBe(px);

                // Tab으로 ghost · default 각각 초점 닿기 → 초점 고리 가시 + 0px 이동.
                for (const kind of ["ghost", "default"] as const) {
                  const sel = `#ib-${size}-${kind}`;
                  const beforeFocus = await page.locator(sel).evaluate((el) => {
                    const r = el.getBoundingClientRect();
                    return { x: r.x, y: r.y, w: r.width, h: r.height };
                  });
                  await page.locator("#lead").focus();
                  let hit = false;
                  for (let step = 0; step < 12; step++) {
                    await page.keyboard.press(tabKey);
                    const active = await page.evaluate(
                      (s) => document.activeElement?.matches(s) ?? false,
                      sel
                    );
                    if (active) {
                      hit = true;
                      break;
                    }
                  }
                  expect(hit, `${engine} ${colorScheme} ${sel} Tab focus`).toBe(true);
                  const focused = await page.locator(sel).evaluate((el) => {
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {
                      x: r.x,
                      y: r.y,
                      w: r.width,
                      h: r.height,
                      outlineStyle: cs.outlineStyle,
                      outlineWidth: cs.outlineWidth,
                      outlineOffset: cs.outlineOffset,
                      outlineColor: cs.outlineColor,
                      backgroundColor: cs.backgroundColor,
                    };
                  });
                  expect(focused.x - beforeFocus.x, `${sel} focus dx`).toBe(0);
                  expect(focused.y - beforeFocus.y, `${sel} focus dy`).toBe(0);
                  expect(focused.w - beforeFocus.w, `${sel} focus dw`).toBe(0);
                  expect(focused.h - beforeFocus.h, `${sel} focus dh`).toBe(0);
                  expect(focused.outlineStyle, `${sel} outlineStyle`).toBe("solid");
                  expect(focused.outlineWidth, `${sel} outlineWidth`).toBe("2px");
                  expect(parseFloat(focused.outlineOffset), `${sel} inset offset`).toBeLessThan(0);
                  expect(focused.outlineColor, `${sel} visible ring color`).not.toBe(
                    focused.backgroundColor
                  );
                  primReport[`${size}-${kind}`] = focused;
                }
              }

              // (2) 옮긴 5폴더 7장면: 옮기기 전/후 크기 · 자리 이동 0px + 모서리 반경 동일 + 초점 고리.
              const siteReport: Record<string, unknown> = {};
              for (const site of sites) {
                const measureOne = async (markup: string) => {
                  await page.setContent(
                    htmlDoc(
                      fullCss,
                      `<button id="lead" type="button">앞</button><div id="stage" class="p-4">${markup}</div>`,
                      colorScheme
                    )
                  );
                  const loc = page.locator(`#stage ${site.afterSelector}`);
                  const rest = await loc.evaluate((el) => {
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {
                      x: Math.round(r.x * 100) / 100,
                      y: Math.round(r.y * 100) / 100,
                      w: Math.round(r.width * 100) / 100,
                      h: Math.round(r.height * 100) / 100,
                      radius: cs.borderTopLeftRadius,
                    };
                  });
                  // 탭 이동으로 초점 닿기(비활성 tabIndex=-1 탭이면 focus() 대신 roving tabIndex=0으로 열어 잼).
                  await loc.evaluate((el) => {
                    if (el.getAttribute("tabindex") === "-1") el.setAttribute("tabindex", "0");
                  });
                  await page.locator("#lead").focus();
                  let focused = false;
                  for (let step = 0; step < 25; step++) {
                    await page.keyboard.press(tabKey);
                    const matched = await page.evaluate(
                      (s) => document.activeElement?.matches(`#stage ${s}`) ?? false,
                      site.afterSelector
                    );
                    if (matched) {
                      focused = true;
                      break;
                    }
                  }
                  expect(focused, `${engine} ${colorScheme} ${site.id} Tab focus`).toBe(true);
                  const focusStyle = await loc.evaluate((el) => {
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {
                      x: Math.round(r.x * 100) / 100,
                      y: Math.round(r.y * 100) / 100,
                      w: Math.round(r.width * 100) / 100,
                      h: Math.round(r.height * 100) / 100,
                      outlineStyle: cs.outlineStyle,
                      outlineWidth: cs.outlineWidth,
                      outlineOffset: cs.outlineOffset,
                      outlineColor: cs.outlineColor,
                    };
                  });
                  return { rest, focusStyle };
                };

                const before = await measureOne(site.beforeHtml);
                const after = await measureOne(site.afterHtml);

                expect(after.rest.w, `${engine} ${colorScheme} ${site.id} w`).toBe(site.expectedPx);
                expect(after.rest.h, `${engine} ${colorScheme} ${site.id} h`).toBe(site.expectedPx);
                expect(after.rest.w - before.rest.w, `${site.id} dw`).toBe(0);
                expect(after.rest.h - before.rest.h, `${site.id} dh`).toBe(0);
                expect(after.rest.x - before.rest.x, `${site.id} dx`).toBe(0);
                expect(after.rest.y - before.rest.y, `${site.id} dy`).toBe(0);
                expect(after.rest.radius, `${site.id} radius`).toBe(before.rest.radius);
                if (site.expectedRadiusPx >= 999) {
                  expect(parseFloat(after.rest.radius), `${site.id} pill radius`).toBeGreaterThanOrEqual(
                    site.expectedPx / 2
                  );
                } else {
                  expect(parseFloat(after.rest.radius), `${site.id} radius px`).toBe(
                    site.expectedRadiusPx
                  );
                }
                expect(after.focusStyle.w - after.rest.w, `${site.id} focus dw`).toBe(0);
                expect(after.focusStyle.h - after.rest.h, `${site.id} focus dh`).toBe(0);
                expect(after.focusStyle.x - after.rest.x, `${site.id} focus dx`).toBe(0);
                expect(after.focusStyle.y - after.rest.y, `${site.id} focus dy`).toBe(0);
                expect(after.focusStyle.outlineStyle, `${site.id} focus ring style`).toBe("solid");
                expect(after.focusStyle.outlineWidth, `${site.id} focus ring width`).toBe("2px");
                expect(parseFloat(after.focusStyle.outlineOffset), `${site.id} focus inset`).toBeLessThan(0);

                siteReport[site.id] = {
                  folder: site.folder,
                  before: before.rest,
                  after: after.rest,
                  delta: {
                    dx: after.rest.x - before.rest.x,
                    dy: after.rest.y - before.rest.y,
                    dw: after.rest.w - before.rest.w,
                    dh: after.rest.h - before.rest.h,
                  },
                  focus: after.focusStyle,
                };
              }

              // (3) 갤러리 크기 × 상태 18칸 + 종류 4 · 열린 툴팁: 폭 1280 캡처 + 폭 420 가로 넘침 0px.
              await page.setContent(
                htmlDoc(
                  fullCss,
                  `<div data-gallery-root class="bg-surface p-6 text-ink">${galleryGridHtml}</div>`,
                  colorScheme
                )
              );
              const overflow1280 = await page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth
              );
              expect(overflow1280, `${engine} ${colorScheme} gallery 1280 overflow`).toBeLessThanOrEqual(0);
              if (captureDir && engine === "chromium") {
                await page
                  .locator("[data-gallery-root]")
                  .screenshot({
                    path: join(captureDir, `gallery-icon-button-${colorScheme}.png`),
                    animations: "disabled",
                  });
              }

              await page.setViewportSize({ width: 420, height: 900 });
              const overflow420 = await page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth
              );
              expect(overflow420, `${engine} ${colorScheme} gallery 420 overflow`).toBeLessThanOrEqual(0);

              measured[`${engine}-${colorScheme}`] = {
                primitives: primReport,
                sites: siteReport,
                overflow1280,
                overflow420,
              };
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }

      if (captureDir) {
        writeFileSync(
          join(captureDir, "measured.json"),
          JSON.stringify(measured, null, 2),
          "utf8"
        );
      }
    },
    180_000
  );
});
