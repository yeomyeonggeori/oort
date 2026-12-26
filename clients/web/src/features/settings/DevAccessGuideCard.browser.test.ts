// @vitest-environment jsdom

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { DevAccessGuideCard } from "./DevAccessGuideCard";

// =============================================================================
// 코딩 도구 연결 안내 카드(#7457) 실제 브라우저 기하 · 키보드 · 밝게/어둡게/400px 검증.
//
// 지키는 것:
//   (1) 400px 좁은 폭에서도 가로 넘침(scrollWidth > 400)과 잘린 조작(좌우 경계 밖 또는
//       폭·높이 0)이 0개다.
//   (2) 키보드 Tab으로 활성 탭 → 환경 변수 요약(summary) → 문서 링크로 이동한다.
//   (3) 밝게 · 어둡게 · 400px(펼친 환경 변수 · 미확인 탭 · 배포 후 oort mcp 첫 순서) 상태를
//       실제 컴파일된 `tokens.css`와 함께 렌더링한다.
// =============================================================================

const require_ = createRequire(import.meta.url);

type FixtureKind = "env-expanded" | "codex-collapsed" | "unverified-grok" | "cli-verified";

async function renderFixtureHtml(kind: FixtureKind): Promise<string> {
  const ko = await koreanLocale();
  const port: SessionPort = {
    getAccessToken: () => "access",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.dalmuri.example",
    absoluteApiBase: () => "https://oort.dalmuri.example",
    buildMode: () => "test",
    session: port,
  });

  const view = render(
    createElement(LocaleProvider, {
      locale: ko,
      children: createElement(DevAccessGuideCard, {
        cliVerified: kind === "cli-verified",
      }),
    })
  );

  try {
    if (kind === "env-expanded") {
      fireEvent.click(screen.getByTestId("dev-guide-env-summary"));
    } else if (kind === "codex-collapsed") {
      fireEvent.click(screen.getByTestId("dev-guide-tab-codex"));
    } else if (kind === "unverified-grok") {
      fireEvent.click(screen.getByTestId("dev-guide-tab-grok_build"));
    }
    return view.container.innerHTML;
  } finally {
    cleanup();
    resetCoreHost();
  }
}

function classTokensOf(html: string): string[] {
  const set = new Set<string>();
  for (const match of html.matchAll(/class="([^"]+)"/g)) {
    for (const token of match[1].split(/\s+/)) {
      if (token) set.add(token);
    }
  }
  return [...set];
}

function buildDocument(css: string, bodyHtml: string, theme: "light" | "dark"): string {
  return `<!doctype html>
<html lang="ko" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <style>${css}</style>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body { padding: 16px; }
  </style>
</head>
<body class="bg-canvas text-ink font-sans antialiased">
  <main class="mx-auto max-w-2xl">${bodyHtml}</main>
</body>
</html>`;
}

async function assertNoOverflowOrClippedControls(page: Page, viewportWidth: number) {
  const metrics = await page.evaluate((vw) => {
    const scrollWidth = document.documentElement.scrollWidth;
    const controls = [
      ...document.querySelectorAll<HTMLElement>(
        'button, a[href], summary, [role="tab"]'
      ),
    ];
    const clipped: Array<{ id: string; left: number; right: number; width: number; height: number }> = [];
    for (const el of controls) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      // 고르는 칸은 접지 않고 제 줄 안에서 민다(#8126). 창 밖으로 나가면 안 되는 것은 칸이 아니라 그 줄이다.
      const strip = el.closest<HTMLElement>('[role="tablist"]');
      const rect = (strip !== null && getComputedStyle(strip).overflowX === "auto" ? strip : el).getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.left < -1 || rect.right > vw + 1) {
        clipped.push({
          id: el.dataset.testid || el.id || el.textContent?.trim().slice(0, 24) || el.tagName,
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    return { scrollWidth, clipped, controlCount: controls.length };
  }, viewportWidth);

  expect(metrics.controlCount).toBeGreaterThan(0);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(viewportWidth);
  expect(metrics.clipped).toEqual([]);
}

describe.skipIf(ENGINES.length === 0)(
  "DevAccessGuideCard 실제 브라우저 기하 · 키보드 · 밝게/어둡게/400px (#7457)",
  () => {
    it.each(ENGINES)(
      "%s: 400px 잘림 0건 · 키보드 이동 · 밝게/어둡게/미확인/배포후 렌더",
      async (engine: EngineName) => {
        const expandedHtml = await renderFixtureHtml("env-expanded");
        const codexHtml = await renderFixtureHtml("codex-collapsed");
        const grokHtml = await renderFixtureHtml("unverified-grok");
        const cliHtml = await renderFixtureHtml("cli-verified");
        const css = await compileTokensCss([
          "bg-canvas",
          "text-ink",
          "mx-auto",
          "max-w-2xl",
          ...classTokensOf(expandedHtml),
          ...classTokensOf(codexHtml),
          ...classTokensOf(grokHtml),
          ...classTokensOf(cliHtml),
        ]);

        const playwright = require_("playwright") as typeof import("playwright");
        const browser: Browser = await playwright[engine].launch();
        const captureDir = process.env.DEV_GUIDE_CAPTURE_DIR;
        if (captureDir && engine === "chromium") {
          mkdirSync(captureDir, { recursive: true });
        }

        try {
          // (1) 720px 밝게 · Claude Code 환경 변수 펼침
          const lightContext = await browser.newContext({
            viewport: { width: 720, height: 1120 },
            colorScheme: "light",
          });
          const lightPage = await lightContext.newPage();
          await lightPage.setContent(buildDocument(css, expandedHtml, "light"));
          await assertNoOverflowOrClippedControls(lightPage, 720);
          if (captureDir && engine === "chromium") {
            await lightPage.screenshot({
              path: join(captureDir, "dev-guide-7457-light.png"),
              fullPage: true,
            });
          }
          await lightContext.close();

          // (2) 720px 어둡게 · 배포 후 oort mcp 첫 순서 + 환경 변수 접힘
          const darkContext = await browser.newContext({
            viewport: { width: 720, height: 1120 },
            colorScheme: "dark",
          });
          const darkPage = await darkContext.newPage();
          await darkPage.setContent(buildDocument(css, cliHtml, "dark"));
          await assertNoOverflowOrClippedControls(darkPage, 720);
          if (captureDir && engine === "chromium") {
            await darkPage.screenshot({
              path: join(captureDir, "dev-guide-7457-dark-cli.png"),
              fullPage: true,
            });
          }
          await darkContext.close();

          // (3) 400px 좁은 폭 · Codex 접힘 + 백업 주의 + 키보드 Tab 이동
          const narrowContext = await browser.newContext({
            viewport: { width: 400, height: 1000 },
            colorScheme: "light",
          });
          const narrowPage = await narrowContext.newPage();
          await narrowPage.setContent(buildDocument(css, codexHtml, "light"));
          await assertNoOverflowOrClippedControls(narrowPage, 400);

          await narrowPage.focus('[data-testid="dev-guide-tab-codex"]');
          const visited: string[] = [];
          for (let step = 0; step < 6; step += 1) {
            // WebKit(macOS)은 Tab이 링크·버튼을 건너뛰므로 Alt+Tab으로 컨트롤 전체를 돈다.
            await narrowPage.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
            const active = await narrowPage.evaluate(() => {
              const el = document.activeElement as HTMLElement | null;
              return el?.dataset.testid || el?.id || el?.tagName || "";
            });
            if (active) visited.push(active);
          }
          expect(visited).toContain("dev-guide-env-summary");
          expect(visited).toContain("dev-guide-docs-link");

          if (captureDir && engine === "chromium") {
            await narrowPage.screenshot({
              path: join(captureDir, "dev-guide-7457-narrow-400-codex.png"),
              fullPage: true,
            });
          }

          // (4) 400px 좁은 폭 · Grok Build 미확인 안내 + 문서 링크
          await narrowPage.setContent(buildDocument(css, grokHtml, "light"));
          await assertNoOverflowOrClippedControls(narrowPage, 400);
          expect(await narrowPage.locator('[data-testid="dev-guide-unverified"]').count()).toBe(1);
          expect(await narrowPage.locator("pre").count()).toBe(0);
          if (captureDir && engine === "chromium") {
            await narrowPage.screenshot({
              path: join(captureDir, "dev-guide-7457-narrow-400-unverified.png"),
              fullPage: true,
            });
          }
          await narrowContext.close();
        } finally {
          await browser.close();
        }
      },
      30_000
    );
  }
);
