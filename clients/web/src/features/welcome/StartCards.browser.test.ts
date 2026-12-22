import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as enUS } from "@momo/core/i18n/generated/en-US";
import { catalog as koKR } from "@momo/core/i18n/generated/ko-KR";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 첫 대화의 「시작 카드」 — 실제 엔진 실측 (#6840, 시안 O6).
//
// 묶음을 정적으로 그려 tokens.css(진짜 컴파일)와 함께 엔진에 먹이고 잰다(밝게 · 어둡게 × 400 · 1100 × 한국어 · 영어):
//   - 카드가 한 줄씩 쌓인다(앞 카드 아래에 다음 카드, 카드 폭 = 목록 폭).
//   - 가로 넘침 0, 카드의 단추가 화면 안.
//   - 끝낸 카드(접힌 꼴)도 같은 폭에 선다.
// OORT_CAPTURE_6840_DIR 이 있으면 밝게 · 어둡게 · 좁은 폭 캡처를 남긴다(화면 검수용).
// =============================================================================

const slot = vi.hoisted(() => ({
  doc: {} as Record<string, string>,
  format: null as null | ((key: string, values?: Record<string, string>) => string),
}));

vi.mock("./startCardsStore", () => ({
  readStartCards: () => slot.doc,
  readStartCardsSnapshot: () => JSON.stringify(slot.doc),
  subscribeStartCards: () => () => undefined,
  markStartCard: () => undefined,
}));
vi.mock("./phoneLinkCardStore", () => ({
  readPhoneLinkCard: () => "pending",
  subscribePhoneLinkCard: () => () => undefined,
  collapsePhoneLinkCard: () => undefined,
  dismissPhoneLinkCard: () => undefined,
}));
vi.mock("@/i18n/useFormatMessage", () => ({
  useFormatMessage: () => (key: string, values?: Record<string, string>) => slot.format!(key, values),
}));

const { StartCards } = await import("./StartCards");

type Loc = "ko-KR" | "en-US";
const LOCALES = { "ko-KR": koKR, "en-US": enUS } as const;

function applyLocale(loc: Loc): void {
  const service = createLocaleService(resolveLocaleContext(loc, { languages: [loc], timeZone: "UTC" }));
  service.updateContext({ ...service.context, messageLocale: loc, catalog: LOCALES[loc] });
  slot.format = service.formatMessage as (key: string, values?: Record<string, string>) => string;
}

const FACES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../assets/brand/cometto");

function inlineFaces(html: string): string {
  return html.replace(/src="[^"]*brand\/cometto\/([a-z0-9-]+)\.webp[^"]*"/g, (_all, name: string) => {
    const bytes = readFileSync(join(FACES_DIR, `${name}.webp`));
    return `src="data:image/webp;base64,${bytes.toString("base64")}"`;
  });
}

function markup(loc: Loc, doc: Record<string, string>): string {
  slot.doc = doc;
  applyLocale(loc);
  return inlineFaces(
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(
          MemoryRouter,
          null,
          createElement(StartCards, { workspaceId: "ws", roster: "ready", role: "owner", hasPersonalAgent: false })
        )
      )
    )
  );
}

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

const COLUMN_OPEN = '<div class="flex h-dvh min-h-0 flex-col">';
const COLUMN_REST = '<div class="min-h-0 flex-1"></div></div>';

describe("시작 카드 — 엔진 실측 (#6840)", () => {
  it.skipIf(ENGINES.length === 0)("400 · 1100 × 밝게 · 어둡게 × 한국어 · 영어: 한 줄씩 쌓임 · 넘침 0 · 단추 화면 안", async () => {
    const pages: Record<string, string> = {};
    for (const loc of ["ko-KR", "en-US"] as const) {
      pages[`${loc}/todo`] = markup(loc, {});
      pages[`${loc}/done`] = markup(loc, { ai: "done" });
    }
    for (const [key, html] of Object.entries(pages)) {
      expect(html, key).toContain('data-testid="start-cards"');
    }
    const css = await compileTokensCss([...Object.values(pages).flatMap(classesOf), ...classesOf(COLUMN_OPEN + COLUMN_REST)]);
    const playwright = await import("playwright");
    const captureDir = process.env.OORT_CAPTURE_6840_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });
    const problems: string[] = [];
    let measured = 0;
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        for (const colorScheme of ["light", "dark"] as const) {
          for (const width of [400, 1100]) {
            const ctx = await browser.newContext({ viewport: { width, height: 720 }, colorScheme, reducedMotion: "reduce" });
            try {
              const tab = await ctx.newPage();
              for (const [key, html] of Object.entries(pages)) {
                const lang = key.startsWith("ko") ? "ko" : "en";
                await tab.setContent(
                  `<!doctype html><html lang="${lang}"><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink">${COLUMN_OPEN}${html}${COLUMN_REST}</body></html>`
                );
                const m = await tab.evaluate(() => {
                  const list = document.querySelector<HTMLElement>('[data-testid="start-cards"] > ul')!;
                  const items = [...list.children].map((li) => li.getBoundingClientRect());
                  const buttons = [...document.querySelectorAll<HTMLElement>('[data-testid="start-cards"] button, [data-testid="start-cards"] a')].map(
                    (b) => b.getBoundingClientRect()
                  );
                  return {
                    vw: window.innerWidth,
                    docW: document.documentElement.scrollWidth,
                    listW: list.getBoundingClientRect().width,
                    items: items.map((r) => ({ top: r.top, bottom: r.bottom, w: r.width })),
                    buttons: buttons.map((r) => ({ left: r.left, right: r.right, w: r.width, h: r.height })),
                  };
                });
                measured += 1;
                const at = `${engine}/${colorScheme}/${width}/${key}`;
                if (m.docW > m.vw) problems.push(`${at}: 가로 넘침 ${m.docW} > ${m.vw}`);
                if (m.items.length !== 4) problems.push(`${at}: 카드 ${m.items.length}장(기대 4)`);
                m.items.forEach((item, index) => {
                  if (Math.abs(item.w - m.listW) > 0.5) problems.push(`${at}: ${index}번 카드 폭 ${item.w} ≠ 목록 ${m.listW}`);
                  const prev = m.items[index - 1];
                  if (prev && item.top < prev.bottom - 0.5) problems.push(`${at}: ${index}번 카드가 앞 카드와 같은 줄`);
                });
                for (const button of m.buttons) {
                  if (button.left < -0.5 || button.right > m.vw + 0.5 || button.w <= 0 || button.h <= 0) {
                    problems.push(`${at}: 단추가 화면 밖 ${JSON.stringify(button)}`);
                  }
                }
                if (captureDir) {
                  await tab.screenshot({ path: join(captureDir, `start-cards-${key.replace("/", "-")}-${width}-${colorScheme}-${engine}.png`) });
                }
              }
            } finally {
              await ctx.close();
            }
          }
        }
      } finally {
        await browser.close();
      }
    }
    expect(measured).toBe(ENGINES.length * 4 * 4);
    expect(problems).toEqual([]);
  }, 180_000);

  // 「글 목록을 가리지 않아요」: ChatShell과 같은 겹(행 flex 안의 세로 판)에 머리 · 카드 묶음 · 글 목록(flex-1) · 킥오프 띠 ·
  // 입력창을 세우고, 낮은 창(400×640 · 1100×560)에서 글 목록이 밀려 사라지지 않는지 잰다. 묶음은 판 높이의 2/5까지만 차지하고
  // 그보다 길면 안에서 스크롤한다. 차례는 카드 묶음 → 글 → 띠 → 입력창이고 서로 겹치지 않는다.
  it.skipIf(ENGINES.length === 0)("낮은 창에서 묶음은 판의 2/5까지(넘치면 안에서 스크롤), 글 목록은 판의 1/5 이상 남고, 묶음 · 글 · 띠 · 입력창이 겹치지 않는다", async () => {
    const cards = markup("ko-KR", {});
    const shellOpen =
      '<div class="flex h-dvh"><div class="relative flex min-w-0 flex-1"><div class="flex flex-1 flex-col">' +
      '<div data-probe="head" class="h-control-lg shrink-0"></div>';
    const shellClose =
      '<div data-probe="timeline" class="min-h-0 flex-1 overflow-hidden"></div>' +
      '<div data-probe="band" class="h-pill shrink-0"></div>' +
      '<div data-probe="composer" class="h-control-lg shrink-0"></div></div></div></div>';
    const css = await compileTokensCss([...classesOf(cards), ...classesOf(shellOpen + shellClose)]);
    const playwright = await import("playwright");
    const problems: string[] = [];
    let measured = 0;
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        for (const viewport of [
          { width: 400, height: 640 },
          { width: 1100, height: 560 },
        ]) {
          const ctx = await browser.newContext({ viewport, reducedMotion: "reduce" });
          try {
            const tab = await ctx.newPage();
            await tab.setContent(
              `<!doctype html><html lang="ko"><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink">${shellOpen}${cards}${shellClose}</body></html>`
            );
            const m = await tab.evaluate(() => {
              const r = (sel: string) => document.querySelector<HTMLElement>(sel)!.getBoundingClientRect();
              const bundle = document.querySelector<HTMLElement>('[data-testid="start-cards"]')!;
              const column = bundle.parentElement!.getBoundingClientRect();
              return {
                column: column.height,
                bundle: { top: r('[data-testid="start-cards"]').top, bottom: r('[data-testid="start-cards"]').bottom, h: bundle.clientHeight, scroll: bundle.scrollHeight },
                timeline: { top: r('[data-probe="timeline"]').top, bottom: r('[data-probe="timeline"]').bottom, h: r('[data-probe="timeline"]').height },
                band: { top: r('[data-probe="band"]').top, bottom: r('[data-probe="band"]').bottom },
                composer: { top: r('[data-probe="composer"]').top, bottom: r('[data-probe="composer"]').bottom },
                vh: window.innerHeight,
              };
            });
            measured += 1;
            const at = `${engine}/${viewport.width}x${viewport.height}`;
            if (m.bundle.h > m.column * 0.4 + 0.5) problems.push(`${at}: 묶음 높이 ${m.bundle.h} > 판의 2/5(${m.column * 0.4})`);
            if (m.timeline.h < m.column * 0.2) problems.push(`${at}: 글 목록 높이 ${m.timeline.h}가 판(${m.column})의 1/5보다 작다`);
            if (m.bundle.scroll > m.bundle.h + 0.5 && m.bundle.h <= 0) problems.push(`${at}: 묶음이 0 높이`);
            if (m.bundle.bottom > m.timeline.top + 0.5) problems.push(`${at}: 묶음이 글 목록과 겹침`);
            if (m.timeline.bottom > m.band.top + 0.5) problems.push(`${at}: 글 목록이 띠와 겹침`);
            if (m.band.bottom > m.composer.top + 0.5) problems.push(`${at}: 띠가 입력창과 겹침`);
            if (m.composer.bottom > m.vh + 0.5) problems.push(`${at}: 입력창이 화면 밖`);
          } finally {
            await ctx.close();
          }
        }
      } finally {
        await browser.close();
      }
    }
    expect(measured).toBe(ENGINES.length * 2);
    expect(problems).toEqual([]);
  }, 120_000);
});
