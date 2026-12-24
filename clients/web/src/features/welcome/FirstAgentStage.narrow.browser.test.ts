import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import {
  compileTokensCss,
  ENGINES,
} from "@/design/appearance/compileTokensTestKit";

function makeFormatter(locale: "ko-KR" | "en-US") {
  const service = createLocaleService(
    resolveLocaleContext(locale, { languages: [locale], timeZone: "UTC" })
  );
  service.updateContext({
    ...service.context,
    messageLocale: locale,
    catalog: locale === "ko-KR" ? koCatalog : enCatalog,
  });
  return service.formatMessage;
}

const koText = makeFormatter("ko-KR");
const enText = makeFormatter("en-US");

// =============================================================================
// 첫 실행 「내 컴퓨터의 에이전트」 좁은 폭 줄바꿈 기하 (#6616, M1).
//
// `@media (width < 600px)`에서 `.local-agent-row-main`이 `--spacing-theme-tile-min`
// (160px) 바닥 폭을 지켜 끝 단추가 다음 줄로 내려가고, 칩과 단추가 겹치지 않으며
// 가로 넘침이 0인지 실제 브라우저 엔진(WebKit · Chromium)으로 잰다.
// 720px(데스크탑 최소 창 폭) 이상에서는 기존 한 줄 배치가 그대로 유지되는지도 함께 잰다.
// =============================================================================

const TEXT_FLOOR = 160;
const TOL = 0.51;

const CANDIDATES = [
  "onboarding-frame",
  "onboarding-canvas",
  "onboarding-frame-body",
  "onboarding-step-chrome",
  "local-agent-stage",
  "local-agent-head",
  "local-agent-eyebrow",
  "local-agent-title-row",
  "local-agent-title",
  "local-agent-body",
  "local-agent-hero",
  "local-agent-tile",
  "local-agent-tile-agent",
  "local-agent-hero-text",
  "local-agent-hero-title",
  "local-agent-sub",
  "local-agent-section-head",
  "local-agent-section-title",
  "local-agent-row",
  "local-agent-row-main",
  "local-agent-row-name",
  "local-agent-row-detail",
  "local-agent-row-action",
  "local-agent-chip",
  "local-agent-note",
  "local-agent-note-text",
  "local-agent-foot",
  "rounded-2xl",
  "card-edge",
  "bg-surface-raised",
  "text-ink",
  "shadow-sm",
  "overflow-hidden",
  "p-0",
  "divide-y",
  "divide-line",
  "flex",
  "min-w-0",
  "flex-col",
  "gap-4",
  "w-full",
  "justify-center",
  "inline-flex",
  "items-center",
  "gap-2",
  "whitespace-nowrap",
  "rounded-full",
  "font-semibold",
  "bg-control",
  "control-edge",
  "button-width-floor",
  "button-text-sm",
  "h-control",
  "px-4",
  "bg-primary",
  "text-on-primary",
];

interface LocaleCopy {
  lang: "ko" | "en";
  label: "ko-KR" | "en-US";
  eyebrow: string;
  title: string;
  heroTitle: string;
  heroDetail: string;
  toolsHeading: string;
  rescan: string;
  rows: ReadonlyArray<{
    id: string;
    name: string;
    chip: string;
    tone: "ok" | "warn" | "mute";
    detail?: string;
    action: string;
  }>;
  privacyNote: string;
  skip: string;
  cont: string;
}

const LOCALES: readonly LocaleCopy[] = [
  {
    lang: "ko",
    label: "ko-KR",
    eyebrow: koText("onboarding.localAgent.eyebrow"),
    title: koText("onboarding.localAgent.title"),
    heroTitle: koText("onboarding.localAgent.heroTitle"),
    heroDetail: koText("onboarding.localAgent.heroDetail"),
    toolsHeading: koText("onboarding.localAgent.toolsHeading"),
    rescan: koText("myTools.rescan.button"),
    rows: [
      {
        id: "claude",
        name: "Claude Code",
        chip: koText("onboarding.localAgent.statusNeedsLogin"),
        tone: "warn",
        action: koText("myTools.card.login"),
      },
      {
        id: "codex",
        name: "Codex",
        chip: koText("onboarding.localAgent.statusLoggedIn"),
        tone: "ok",
        action: koText("onboarding.localAgent.actionConnect"),
      },
      {
        id: "grok",
        name: koText("myTools.tool.grokName"),
        chip: koText("myTools.status.notInstalled"),
        tone: "mute",
        detail: koText("myTools.installOnly.grokDetail"),
        action: koText("myTools.installOnly.grokGuide"),
      },
      {
        id: "antigravity",
        name: koText("myTools.tool.antigravityName"),
        chip: koText("myTools.status.notInstalled"),
        tone: "mute",
        detail: koText("myTools.installOnly.antigravityDetail"),
        action: koText("myTools.installOnly.antigravityGuide"),
      },
    ],
    privacyNote: koText("onboarding.localAgent.privacyNote"),
    skip: koText("onboarding.localAgent.skip"),
    cont: koText("onboarding.localAgent.continue"),
  },
  {
    lang: "en",
    label: "en-US",
    eyebrow: enText("onboarding.localAgent.eyebrow"),
    title: enText("onboarding.localAgent.title"),
    heroTitle: enText("onboarding.localAgent.heroTitle"),
    heroDetail: enText("onboarding.localAgent.heroDetail"),
    toolsHeading: enText("onboarding.localAgent.toolsHeading"),
    rescan: enText("myTools.rescan.button"),
    rows: [
      {
        id: "claude",
        name: "Claude Code",
        chip: enText("onboarding.localAgent.statusNeedsLogin"),
        tone: "warn",
        action: enText("myTools.card.login"),
      },
      {
        id: "codex",
        name: "Codex",
        chip: enText("onboarding.localAgent.statusLoggedIn"),
        tone: "ok",
        action: enText("onboarding.localAgent.actionConnect"),
      },
      {
        id: "grok",
        name: enText("myTools.tool.grokName"),
        chip: enText("myTools.status.notInstalled"),
        tone: "mute",
        detail: enText("myTools.installOnly.grokDetail"),
        action: enText("myTools.installOnly.grokGuide"),
      },
      {
        id: "antigravity",
        name: enText("myTools.tool.antigravityName"),
        chip: enText("myTools.status.notInstalled"),
        tone: "mute",
        detail: enText("myTools.installOnly.antigravityDetail"),
        action: enText("myTools.installOnly.antigravityGuide"),
      },
    ],
    privacyNote: enText("onboarding.localAgent.privacyNote"),
    skip: enText("onboarding.localAgent.skip"),
    cont: enText("onboarding.localAgent.continue"),
  },
];

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildHtml(css: string, copy: LocaleCopy, scheme: "light" | "dark"): string {
  const secBtn =
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-semibold bg-control control-edge text-ink button-width-floor h-control px-4 button-text-sm";
  const priBtn =
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-semibold bg-primary text-on-primary button-width-floor h-control px-4 button-text-sm";
  const rowsMarkup = copy.rows
    .map(
      (row) => `<li class="local-agent-row" data-row="${row.id}">
        <span class="local-agent-tile" aria-hidden="true">T</span>
        <div class="local-agent-row-main">
          <span class="local-agent-row-name">${escapeHtml(row.name)}</span>
          <span class="local-agent-chip" data-tone="${row.tone}">${escapeHtml(row.chip)}</span>
          ${row.detail ? `<p class="local-agent-row-detail">${escapeHtml(row.detail)}</p>` : ""}
        </div>
        <div class="local-agent-row-action">
          <button type="button" class="${secBtn}">${escapeHtml(row.action)}</button>
        </div>
      </li>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="${copy.lang}" data-theme="${scheme}">
<head><style>${css}
html, body { margin: 0; }
ul { list-style: none; margin: 0; padding: 0; }
p, h1, h2 { margin: 0; }
</style></head>
<body>
  <div class="onboarding-frame onboarding-canvas">
    <div class="onboarding-frame-body">
      <div class="flex w-full justify-center">
        <section class="local-agent-stage">
          <div class="local-agent-head">
            <p class="local-agent-eyebrow">${escapeHtml(copy.eyebrow)}</p>
            <div class="local-agent-title-row">
              <h1 class="local-agent-title">${escapeHtml(copy.title)}</h1>
            </div>
          </div>
          <div class="local-agent-body">
            <div class="flex min-w-0 flex-col gap-4">
              <div class="local-agent-hero">
                <span class="local-agent-tile local-agent-tile-agent" aria-hidden="true">A</span>
                <div class="local-agent-hero-text">
                  <p class="local-agent-hero-title">${escapeHtml(copy.heroTitle)}</p>
                  <p class="local-agent-sub">${escapeHtml(copy.heroDetail)}</p>
                </div>
              </div>
              <div class="local-agent-section-head">
                <h2 class="local-agent-section-title">${escapeHtml(copy.toolsHeading)}</h2>
                <button type="button" class="${secBtn}">${escapeHtml(copy.rescan)}</button>
              </div>
              <div class="rounded-2xl card-edge bg-surface-raised text-ink shadow-sm overflow-hidden p-0">
                <ul class="divide-y divide-line">${rowsMarkup}</ul>
              </div>
              <div class="local-agent-note">
                <p class="local-agent-note-text">${escapeHtml(copy.privacyNote)}</p>
              </div>
              <div class="local-agent-foot">
                <button type="button" class="${secBtn}">${escapeHtml(copy.skip)}</button>
                <button type="button" class="${priBtn}">${escapeHtml(copy.cont)}</button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</body>
</html>`;
}

interface RowMetric {
  id: string;
  mainWidth: number;
  rowHeight: number;
  wrapped: boolean;
  chipOverlapsButton: boolean;
}

async function measureRows(page: Page): Promise<{ overflowX: number; rows: RowMetric[] }> {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLLIElement>(".local-agent-row")].map((li) => {
      const main = li.querySelector<HTMLElement>(".local-agent-row-main")!.getBoundingClientRect();
      const chip = li.querySelector<HTMLElement>(".local-agent-chip")!.getBoundingClientRect();
      const button = li.querySelector<HTMLElement>(".local-agent-row-action button")!.getBoundingClientRect();
      const horizOverlap = Math.min(chip.right, button.right) - Math.max(chip.left, button.left);
      const vertOverlap = Math.min(chip.bottom, button.bottom) - Math.max(chip.top, button.top);
      return {
        id: li.getAttribute("data-row") ?? "",
        mainWidth: main.width,
        rowHeight: li.getBoundingClientRect().height,
        wrapped: button.top >= main.bottom - 1,
        chipOverlapsButton: horizOverlap > 0.5 && vertOverlap > 0.5,
      };
    });
    return {
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      rows,
    };
  });
}

describe("첫 실행 도구 줄 좁은 폭 줄바꿈 기하 (#6616, M1)", () => {
  it.skipIf(ENGINES.length === 0)(
    "390 · 320 × 한국어 · 영어 × 밝게 · 어둡게에서 글 칸 ≥ 160px · 칩과 단추 겹침 0 · 가로 넘침 0이고, 720 이상은 한 줄 그대로다",
    async () => {
      const css = await compileTokensCss(CANDIDATES);
      const playwright = await import("playwright");
      const problems: string[] = [];

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const copy of LOCALES) {
            for (const scheme of ["light", "dark"] as const) {
              for (const width of [390, 320, 720, 1280]) {
                const ctx = await browser.newContext({
                  viewport: { width, height: 900 },
                  colorScheme: scheme,
                  reducedMotion: "reduce",
                });
                try {
                  const page = await ctx.newPage();
                  await page.setContent(buildHtml(css, copy, scheme));
                  const m = await measureRows(page);
                  const tag = `${engine} ${width}px ${copy.label} ${scheme}`;

                  if (m.overflowX > 0) {
                    problems.push(`${tag}: 가로 넘침 ${m.overflowX}px`);
                  }
                  for (const row of m.rows) {
                    if (row.chipOverlapsButton) {
                      problems.push(`${tag} ${row.id}: 칩이 끝 단추와 겹침`);
                    }
                    if (width < 600) {
                      if (row.mainWidth < TEXT_FLOOR - TOL) {
                        problems.push(
                          `${tag} ${row.id}: 글 칸 ${row.mainWidth.toFixed(1)}px < ${TEXT_FLOOR}px`
                        );
                      }
                      if (width === 320 && !row.wrapped) {
                        problems.push(`${tag} ${row.id}: 320px에서 끝 단추가 아래 줄로 내려가지 않음`);
                      }
                    } else {
                      if (row.wrapped) {
                        problems.push(`${tag} ${row.id}: ${width}px에서 불필요한 줄바꿈 발생`);
                      }
                      if (row.mainWidth < 350) {
                        problems.push(
                          `${tag} ${row.id}: ${width}px 글 칸 ${row.mainWidth.toFixed(1)}px < 350px`
                        );
                      }
                    }
                  }
                } finally {
                  await ctx.close();
                }
              }
            }
          }
        } finally {
          await browser.close();
        }
      }
      expect(problems).toEqual([]);
    },
    120_000
  );
});
