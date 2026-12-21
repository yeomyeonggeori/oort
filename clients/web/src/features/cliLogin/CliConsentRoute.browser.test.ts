// @vitest-environment jsdom

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Browser, Page } from "playwright";
import type { LoginResponse } from "@momo/core/lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import {
  CLI_READ_ONLY_SCOPES,
  CLI_SCOPES,
  CLI_WORK_SCOPES,
} from "@momo/core/features/cliLogin/consent";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { CliConsentRoute } from "./CliConsentRoute";

// =============================================================================
// 브라우저 로그인 동의 화면(#7455) 실제 브라우저 기하 · 키보드 · 밝게/어둡게/400px 검증.
//
// 지키는 것:
//   (1) 400px 좁은 폭에서도 가로 넘침(scrollWidth > 400)과 잘린 조작(좌우 경계 밖 또는
//       폭·높이 0)이 0개다.
//   (2) 키보드 Tab으로 활성 프리셋 라디오 → 직접 고르기 활성 체크박스 → 비밀번호 →
//       허용 → 거절 순서로 이동한다.
//   (3) 밝게 · 어둡게 · 400px(직접 고르기 · 게스트 읽기만 · 상한 변경 안내) 상태를
//       실제 컴파일된 `tokens.css`와 함께 렌더링한다.
// =============================================================================

const require_ = createRequire(import.meta.url);
const WS = "00000000-0000-7000-8000-000000000001";
const REQUEST = "signed.envelope.value";

const SESSION: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: WS,
    kind: "human",
    displayName: "이도현",
    handle: "dohyun",
  },
  realtimeWebSocketUrl: "wss://oort.test/connection/websocket",
};

type FixtureKind = "custom" | "guest" | "scope-changed";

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
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session: port,
  });

  const url = new URL(`https://oort.test/oauth/cli?request=${REQUEST}`);
  vi.stubGlobal("location", {
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    replace: vi.fn(),
    assign: vi.fn(),
    reload: vi.fn(),
  });

  const basePreview = {
    clientName: "oort CLI",
    clientId: "oort-cli",
    issuer: "https://oort.dalmuri.example",
    serverHost: "oort.dalmuri.example",
    workspaceId: WS,
    workspaceName: "달무리 스튜디오",
    memberDisplayName: "이도현",
    deviceName: "oort CLI · macOS",
    expiresAtMs: Date.now() + 9 * 60_000,
    accessMinutes: 15,
    idleDays: 30,
    maxDays: 90,
  };

  let previewCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/preview")) {
        previewCalls += 1;
        if (kind === "guest") {
          return new Response(
            JSON.stringify({
              ...basePreview,
              role: "guest",
              requestedScopes: [...CLI_SCOPES],
              approvableScopes: [...CLI_READ_ONLY_SCOPES],
              cappedScopes: [],
              roleDeniedScopes: CLI_SCOPES.filter((s) => !CLI_READ_ONLY_SCOPES.includes(s)),
              canSend: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (kind === "scope-changed" && previewCalls > 1) {
          return new Response(
            JSON.stringify({
              ...basePreview,
              role: "member",
              requestedScopes: [
                "dev:identity",
                "dev:channels:read",
                "dev:messages:read",
                "dev:inbox:read",
                "dev:messages:write",
                "dev:search",
                "dev:members:read",
              ],
              approvableScopes: [...CLI_READ_ONLY_SCOPES, "dev:members:read"],
              cappedScopes: ["dev:messages:write", "dev:search"],
              roleDeniedScopes: [],
              canSend: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            ...basePreview,
            role: "member",
            requestedScopes: [
              "dev:identity",
              "dev:channels:read",
              "dev:messages:read",
              "dev:inbox:read",
              "dev:messages:write",
              "dev:search",
              "dev:members:read",
              ...CLI_WORK_SCOPES,
            ],
            approvableScopes: [
              "dev:identity",
              "dev:channels:read",
              "dev:messages:read",
              "dev:inbox:read",
              "dev:search",
              "dev:members:read",
            ],
            cappedScopes: ["dev:messages:write"],
            roleDeniedScopes: [],
            canSend: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (path.endsWith("/approve")) {
        return new Response(
          JSON.stringify({
            error: { message: "capped", code: "dev_scope_capped" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(null, { status: 404 });
    })
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    createElement(LocaleProvider, {
      locale: ko,
      children: createElement(
        QueryClientProvider,
        { client },
        createElement(CliConsentRoute, {
          status: "signed-in",
          session: SESSION,
          onLoggedIn: () => {},
        })
      ),
    })
  );

  await screen.findByTestId("cli-consent-form");
  if (kind === "custom" || kind === "scope-changed") {
    const customRadio = screen
      .getAllByRole("radio")
      .find((node) => (node as HTMLInputElement).value === "custom") as HTMLInputElement;
    fireEvent.click(customRadio);
    const searchCheckbox = screen
      .getAllByRole("checkbox")
      .find((node) => (node as HTMLInputElement).value === "search") as HTMLInputElement;
    fireEvent.click(searchCheckbox);
    if (kind === "scope-changed") {
      fireEvent.change(screen.getByTestId("cli-consent-password"), {
        target: { value: "pw" },
      });
      fireEvent.click(screen.getByTestId("cli-consent-approve"));
      await screen.findByTestId("cli-consent-scope-changed");
    }
  }

  // React는 controlled checked/disabled를 프로퍼티로 두므로 정적 마크업에 속성을 동기화한다.
  for (const input of container.querySelectorAll<HTMLInputElement>("input")) {
    if (input.checked) input.setAttribute("checked", "");
    else input.removeAttribute("checked");
    if (input.disabled) input.setAttribute("disabled", "");
    else input.removeAttribute("disabled");
  }

  const html = container.innerHTML;
  cleanup();
  vi.unstubAllGlobals();
  resetCoreHost();
  return html;
}

const classTokensOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)]
    .flatMap((m) => (m[1] ?? "").split(/\s+/))
    .filter(Boolean);

function buildDocument(css: string, body: string, scheme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-scheme="${scheme}"><head><meta charset="utf-8"><style>${css}
html { color-scheme: ${scheme}; }
html, body { margin: 0; min-height: 100%; }
</style></head><body class="bg-canvas text-ink">${body}</body></html>`;
}

async function assertNoOverflowOrClippedControls(page: Page, viewportWidth: number) {
  const result = await page.evaluate((maxWidth) => {
    const overflow = document.documentElement.scrollWidth - maxWidth;
    const controls = [
      ...document.querySelectorAll<HTMLElement>(
        'input:not([disabled]), button:not([disabled]), [role="button"]'
      ),
    ];
    const clipped = controls
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          id: el.id || el.dataset.testid || "",
          left: Math.round(r.left),
          right: Math.round(r.right),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      })
      .filter((box) => box.left < 0 || box.right > maxWidth || box.width <= 0 || box.height <= 0);
    return { overflow, controlCount: controls.length, clipped };
  }, viewportWidth);
  expect(result.overflow).toBeLessThanOrEqual(0);
  expect(result.controlCount).toBeGreaterThan(0);
  expect(result.clipped).toEqual([]);
}

describe.skipIf(ENGINES.length === 0)(
  "CliConsentRoute 실제 브라우저 기하 · 키보드 · 캡처 (#7455)",
  () => {
    it.each(ENGINES)(
      "%s: 400px 잘림 0건 · 키보드 이동 · 밝게/어둡게/게스트/상한변경 렌더",
      async (engine: EngineName) => {
        const customHtml = await renderFixtureHtml("custom");
        const guestHtml = await renderFixtureHtml("guest");
        const scopeChangedHtml = await renderFixtureHtml("scope-changed");
        const css = await compileTokensCss([
          "bg-canvas",
          "text-ink",
          ...classTokensOf(customHtml),
          ...classTokensOf(guestHtml),
          ...classTokensOf(scopeChangedHtml),
        ]);

        const playwright = require_("playwright") as typeof import("playwright");
        const browser: Browser = await playwright[engine].launch();
        const captureDir = process.env.CLI_CONSENT_CAPTURE_DIR;
        if (captureDir && engine === "chromium") {
          mkdirSync(captureDir, { recursive: true });
        }

        try {
          // (1) 720px 밝게 · 직접 고르기
          const lightContext = await browser.newContext({
            viewport: { width: 720, height: 1120 },
            colorScheme: "light",
          });
          const lightPage = await lightContext.newPage();
          await lightPage.setContent(buildDocument(css, customHtml, "light"));
          await assertNoOverflowOrClippedControls(lightPage, 720);
          if (captureDir && engine === "chromium") {
            await lightPage.screenshot({
              path: join(captureDir, "cli-consent-7455-light.png"),
              fullPage: true,
            });
          }
          await lightContext.close();

          // (2) 720px 어둡게 · 직접 고르기
          const darkContext = await browser.newContext({
            viewport: { width: 720, height: 1120 },
            colorScheme: "dark",
          });
          const darkPage = await darkContext.newPage();
          await darkPage.setContent(buildDocument(css, customHtml, "dark"));
          await assertNoOverflowOrClippedControls(darkPage, 720);
          if (captureDir && engine === "chromium") {
            await darkPage.screenshot({
              path: join(captureDir, "cli-consent-7455-dark.png"),
              fullPage: true,
            });
          }
          await darkContext.close();

          // (3) 400px 좁은 폭 · 직접 고르기 + 실제 키보드 Tab 이동 확인
          const narrowContext = await browser.newContext({
            viewport: { width: 400, height: 1200 },
            colorScheme: "light",
          });
          const narrowPage = await narrowContext.newPage();
          await narrowPage.setContent(buildDocument(css, customHtml, "light"));
          await assertNoOverflowOrClippedControls(narrowPage, 400);

          // 제목에서 시작해 Tab으로 라디오 → 체크박스 → 비밀번호 → 허용 → 거절까지 닿는다.
          await narrowPage.focus('[data-testid="cli-consent-title"]');
          const visited: string[] = [];
          for (let step = 0; step < 12; step += 1) {
            // WebKit(macOS)은 Tab이 라디오·체크박스·링크를 건너뛰므로 Alt+Tab으로 컨트롤 전체를 돈다.
            await narrowPage.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
            const active = await narrowPage.evaluate(() => {
              const el = document.activeElement as HTMLElement | null;
              return el?.dataset.testid || el?.id || el?.tagName || "";
            });
            if (active) visited.push(active);
          }
          expect(visited).toContain("cli-preset-custom");
          expect(visited).toContain("cli-custom-scopes-read");
          expect(visited).toContain("cli-custom-scopes-search");
          expect(visited).toContain("cli-custom-scopes-members");
          expect(visited).toContain("cli-consent-password");
          expect(visited).toContain("cli-consent-approve");
          expect(visited).toContain("cli-consent-deny");

          if (captureDir && engine === "chromium") {
            await narrowPage.screenshot({
              path: join(captureDir, "cli-consent-7455-narrow-400.png"),
              fullPage: true,
            });
          }

          // (4) 400px 게스트 읽기만 1개
          await narrowPage.setContent(buildDocument(css, guestHtml, "light"));
          await assertNoOverflowOrClippedControls(narrowPage, 400);
          const guestRadios = await narrowPage.locator('input[type="radio"]').count();
          expect(guestRadios).toBe(1);
          if (captureDir && engine === "chromium") {
            await narrowPage.screenshot({
              path: join(captureDir, "cli-consent-7455-guest-400.png"),
              fullPage: true,
            });
          }

          // (5) 400px 승인 사이 상한 변경 안내 1개
          await narrowPage.setContent(buildDocument(css, scopeChangedHtml, "light"));
          await assertNoOverflowOrClippedControls(narrowPage, 400);
          expect(
            await narrowPage.locator('[data-testid="cli-consent-scope-changed"]').count()
          ).toBe(1);
          expect(
            await narrowPage.locator('[data-testid="cli-consent-returning"]').count()
          ).toBe(0);
          if (captureDir && engine === "chromium") {
            await narrowPage.screenshot({
              path: join(captureDir, "cli-consent-7455-scope-changed-400.png"),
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
