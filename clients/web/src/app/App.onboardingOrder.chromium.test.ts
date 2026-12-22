import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

// =============================================================================
// 가입 직후 첫 화면 (#6725), 실제 브라우저(Chromium) · 실제 앱 부팅(`src/main.tsx` 그대로).
//
// 초대 링크로 들어와 가입 폼을 실제로 채워 보낸다(서버 응답만 가짜). 문서가 읽히기 전에
// 관찰자를 걸어, 셸(앱)이 온보딩보다 먼저 한 번이라도 DOM에 들어왔는지를 센다.
//   음성: 온보딩이 서기 전까지 셸 0번.
//   양성: 온보딩을 끝내면 같은 관찰자가 셸을 본다(관찰자가 헛돌지 않는다).
// =============================================================================

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");
const ORIGIN = "https://oort-onboarding.test";
const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const GENERAL = "00000000-0000-7000-8000-000000000201";

function detectChromium(): { ok: true } | { ok: false; path: string } {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return { ok: false, path: blocked };
  try {
    const { chromium } = require_("playwright") as typeof import("playwright");
    const exe = chromium.executablePath();
    if (!existsSync(exe)) return { ok: false, path: exe };
    return { ok: true };
  } catch (err) {
    return { ok: false, path: err instanceof Error ? err.message : String(err) };
  }
}

const availability = detectChromium();
if (!availability.ok) {
  console.warn(`onboarding order Chromium test skipped: Playwright Chromium missing (${availability.path})`);
}

let bundle: string | null = null;

beforeAll(async () => {
  if (!availability.ok) return;
  const esbuild = await import("esbuild");
  const built = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    entryPoints: [join(SRC, "main.tsx")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify(`${ORIGIN}/app.js`),
      // Vite 전용 `import.meta.glob`은 테마 CSS를 붙이는 데만 쓰인다(`design/themes/index.ts`). CSS는 이 시험이 재지 않는다.
      "import.meta.glob": "__viteGlobNoop",
    },
    banner: { js: "var __viteGlobNoop = function () { return {}; };" },
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl", ".css": "empty", ".woff2": "dataurl" },
    logLevel: "silent",
  });
  bundle = built.outputFiles[0]?.text ?? null;
  if (!bundle) throw new Error("esbuild produced no app bundle");
}, 180_000);

afterAll(() => {
  bundle = null;
});

const SESSION = {
  accessToken: "test-only-not-a-credential",
  refreshToken: "test-only-not-a-credential",
  member: { id: ME, workspaceId: WS, kind: "human", displayName: "새 사람", handle: "new-person" },
  realtimeWebSocketUrl: "ws://127.0.0.1:9/connection/websocket",
};

/** 문서가 읽히기 전에 걸리는 관찰자: 셸 · 온보딩 장이 처음 보인 차례를 남긴다. */
const OBSERVER = `(() => {
  const SHELL = '#sidebar-channel-pane, [data-testid="channel-list"], [data-testid="composer-input"], [data-testid="open-sidebar-drawer"]';
  const STAGE = '[data-testid="onboarding-flow"]';
  const state = { order: [], shell: 0, stage: 0 };
  window.__onboardingOrder = state;
  const scan = () => {
    if (document.querySelector(SHELL)) { state.shell += 1; if (!state.order.includes("shell")) state.order.push("shell"); }
    if (document.querySelector(STAGE)) { state.stage += 1; if (!state.order.includes("stage")) state.order.push("stage"); }
  };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true });
})();`;

describe.skipIf(!availability.ok)("가입 직후 첫 화면은 온보딩이다 — Chromium (#6725)", () => {
  it("초대 가입을 보낸 뒤 셸은 온보딩보다 먼저 0번 서고, 끝낸 뒤에 선다", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.addInitScript(OBSERVER);
      await page.route(`${ORIGIN}/**`, async (route) => {
        const url = new URL(route.request().url());
        const method = route.request().method();
        const json = (body: unknown, status = 200) =>
          route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
        if (url.pathname === "/app.js") {
          return route.fulfill({ status: 200, contentType: "text/javascript", body: bundle ?? "" });
        }
        if (!url.pathname.startsWith("/v1/")) {
          return route.fulfill({
            status: 200,
            contentType: "text/html",
            body: '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
          });
        }
        if (url.pathname === "/v1/join" && method === "POST") return json({ ...SESSION, createdMember: true });
        if (/\/v1\/workspaces\/[^/]+\/channels$/.test(url.pathname) && method === "GET") {
          return json({ channels: [{ id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false }] });
        }
        if (/\/v1\/workspaces\/[^/]+\/roster/.test(url.pathname)) {
          return json({ members: [{ ...SESSION.member, status: "active", role: "member" }] });
        }
        return json({ error: { message: "not stubbed in this test" } }, 404);
      });

      const deepLink = `oort://join?server=${encodeURIComponent(ORIGIN)}&code=onboarding-order`;
      await page.goto(`${ORIGIN}/?join=${encodeURIComponent(deepLink)}`);
      const dump = async () =>
        JSON.stringify({
          errors: pageErrors.slice(0, 5),
          url: page.url(),
          testIds: await page.evaluate(() =>
            [...document.querySelectorAll("[data-testid]")].slice(0, 40).map((el) => el.getAttribute("data-testid"))
          ),
          text: (await page.evaluate(() => document.body.innerText)).slice(0, 400),
        });
      await page
        .getByTestId("onboarding-join")
        .waitFor({ state: "visible", timeout: 30_000 })
        .catch(async (err: unknown) => {
          throw new Error(`join form missing ${await dump()} (${String(err)})`);
        });
      await page.getByTestId("login-email").fill("new-person@example.test");
      await page.getByTestId("login-password").fill("test-only-not-a-credential");
      await page.getByTestId("login-submit").click();

      await page
        .getByTestId("onboarding-flow")
        .waitFor({ state: "visible", timeout: 30_000 })
        .catch(async (err: unknown) => {
          throw new Error(`onboarding stage missing ${await dump()} (${String(err)})`);
        });
      const atStage = await page.evaluate(() => (window as unknown as { __onboardingOrder: { order: string[]; shell: number } }).__onboardingOrder);
      expect(atStage.shell, JSON.stringify(atStage)).toBe(0);
      expect(atStage.order).toEqual(["stage"]);

      // 틀의 주 단추로 끝까지 넘긴다(#6816 · #6839): 환영 → 모양 → 내 컴퓨터의 에이전트 → 끝 → 「oort 시작하기」.
      for (const step of ["welcome", "look", "access", "local-agent", "done"]) {
        await page.locator(`[data-testid="onboarding-flow"][data-step="${step}"]`).waitFor({ state: "visible", timeout: 30_000 });
        await page.getByTestId("onboarding-flow-next").click({ timeout: 30_000 });
      }
      await page.waitForFunction(
        () => (window as unknown as { __onboardingOrder: { shell: number } }).__onboardingOrder.shell > 0,
        undefined,
        { timeout: 30_000 }
      );
      const after = await page.evaluate(() => (window as unknown as { __onboardingOrder: { order: string[] } }).__onboardingOrder);
      // 양성 대조: 같은 관찰자가 셸을 본다. 차례는 장 → 셸이다.
      expect(after.order).toEqual(["stage", "shell"]);
      expect(await page.getByTestId("onboarding-flow").count()).toBe(0);
    } finally {
      await browser.close();
    }
  }, 120_000);
});
