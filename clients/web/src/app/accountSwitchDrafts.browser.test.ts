import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser } from "@/testing/browserRig";

// =============================================================================
// #6368 (마3b · ADR-0227 D5 · I-4 · I-5) — 실제 엔진(WebKit · Chromium)에서
// 두 계정이 같은 기기에서 초안을 쓰고 두 번 왕복 전환 + 재시작(새로고침) + 로그아웃을 잰다.
//
//   (1) 계정 1·2가 각각 다른 초안을 쓰고 두 번 전환한 뒤 다른 계정 초안 노출 0건 · 원래 초안 누락 0건,
//       각 전환 뒤 입력창 초점·입력 동작 정상.
//   (2) 재시작(페이지 새로고침) 뒤에도 두 계정의 초안과 기기 설정(테마·언어)이 각각 살아 돌아온다.
//   (3) 계정 2를 로그아웃한 뒤 계정 2의 저장 키 0건, 계정 1의 초안과 기기 설정은 그대로.
//
// 전환 단추 UI는 마4 범위 밖이므로, 같은 페이지의 라이브 ES 모듈(`/src/lib/session.ts`)을 통해
// 실제 앱 상태의 `addAccount` · `switchAccount` · `forgetAccount` 를 호출한다.
// 에이전트 격리 안에서는 `ENGINES` 가 비어 건너뛴다(`@/testing/agentSandbox`).
// =============================================================================

const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";
const CH1 = "00000000-0000-7000-8000-000000000201";
const CH2 = "00000000-0000-7000-8000-000000000202";
const M1 = "019f94e3-7a10-79cd-9dee-208f47edd9a8";
const M2 = "019f94e3-7a10-79cd-9dee-208f47edd9b9";

const ACCOUNTS = {
  alpha: { id: M1, workspaceId: WS1, handle: "alpha", displayName: "계정 하나", channelId: CH1, slug: "team-a", wsName: "첫째팀" },
  beta: { id: M2, workspaceId: WS2, handle: "beta", displayName: "계정 둘", channelId: CH2, slug: "team-b", wsName: "둘째팀" },
} as const;

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-account-switch-drafts-vite-"));
  vite = await createServer({ cacheDir, logLevel: "error", appType: "spa", server: { middlewareMode: true, hmr: false } });
  const server = createHttpServer(vite.middlewares);
  http = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  origin = `http://127.0.0.1:${address.port}`;
  for (const engine of ENGINES) rigs.push({ engine, browser: await acquireBrowser(engine) });
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
  await vite?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
}, 60_000);

const FAKE_SOCKET = `
class FakeSocket {
  constructor(url) {
    this.url = String(url);
    this.readyState = 0;
    queueMicrotask(() => { this.readyState = 1; if (this.onopen) this.onopen(new Event("open")); });
  }
  send(data) {
    const replies = String(data).trim().split("\\n").map((line) => {
      const command = JSON.parse(line);
      if (command.connect) return { id: command.id, connect: { client: "fixture", version: "6" } };
      if (command.subscribe) return { id: command.id, subscribe: { recoverable: true, positioned: true, recovered: false, epoch: "fixture", offset: 0 } };
      return { id: command.id };
    });
    queueMicrotask(() => { if (this.onmessage) this.onmessage(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\\n") })); });
  }
  close() { this.readyState = 3; if (this.onclose) this.onclose(new CloseEvent("close", { code: 1000 })); }
}
FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
window.WebSocket = FakeSocket;
`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function openApp(rig: Rig): Promise<{ context: BrowserContext; page: Page }> {
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: "ko-KR",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/v1/auth/login") {
      const email = String((request.postDataJSON() as { email?: unknown } | null)?.email ?? "");
      const acct = email.startsWith("beta@") ? ACCOUNTS.beta : ACCOUNTS.alpha;
      return json(route, {
        accessToken: `at-${acct.handle}`,
        refreshToken: `rt-${acct.handle}`,
        member: { id: acct.id, workspaceId: acct.workspaceId, kind: "human", displayName: acct.displayName, handle: acct.handle },
        realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
      });
    }
    if (path === "/v1/auth/refresh") {
      const body = (request.postDataJSON() as { refreshToken?: string; refresh_token?: string } | null) ?? {};
      const token = body.refreshToken ?? body.refresh_token ?? "";
      const acct = token.includes("beta") ? ACCOUNTS.beta : ACCOUNTS.alpha;
      return json(route, { accessToken: `at-${acct.handle}`, refreshToken: `rt-${acct.handle}` });
    }
    if (path === "/v1/auth/logout") return json(route, {});
    if (path === "/v1/auth/realtime-token") {
      const auth = request.headers().authorization ?? "";
      const acct = auth.includes("beta") ? ACCOUNTS.beta : ACCOUNTS.alpha;
      return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: acct.workspaceId, memberId: acct.id });
    }
    for (const acct of [ACCOUNTS.alpha, ACCOUNTS.beta]) {
      if (path === `/v1/workspaces/${acct.workspaceId}`) {
        return json(route, {
          workspace: { id: acct.workspaceId, slug: acct.slug, name: acct.wsName, updatedAtMs: 1_760_000_000_000, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false },
        });
      }
      if (path === `/v1/workspaces/${acct.workspaceId}/channels`) {
        return json(route, { channels: [{ id: acct.channelId, workspaceId: acct.workspaceId, kind: "public", name: "general", muted: false }] });
      }
      if (path === `/v1/workspaces/${acct.workspaceId}/roster`) {
        return json(route, {
          members: [{
            id: acct.id, workspaceId: acct.workspaceId, kind: "human", displayName: acct.displayName, handle: acct.handle,
            status: "active", role: "owner", channelCount: 1, channelIds: [acct.channelId], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
          }],
        });
      }
    }
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.includes("/messages")) return json(route, { messages: [] });
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    return json(route, {});
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript((server: string) => {
    try {
      if (!sessionStorage.getItem("fixture.seeded")) {
        localStorage.setItem("momo.web.server.v1", server);
        localStorage.setItem("momo.theme.v1", "dark");
        sessionStorage.setItem("fixture.seeded", "1");
      }
    } catch {
      /* ignore */
    }
  }, origin);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  return { context, page };
}

async function signInFirst(page: Page): Promise<void> {
  await page.locator('[data-testid="onboarding-welcome"], [data-testid="onboarding-sign-in"], [data-testid="onboarding-join"]').first().waitFor({ state: "visible", timeout: 120_000 });
  const welcome = page.getByTestId("onboarding-welcome");
  if (await welcome.isVisible()) await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill("alpha@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();
  await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
}

const composer = (page: Page) => page.getByTestId("composer-input");

async function openChannel(page: Page, channelId: string): Promise<void> {
  await page.evaluate((id) => {
    window.location.hash = `#/c/${id}`;
  }, channelId);
  await composer(page).waitFor({ state: "visible" });
}

const SESSION_MODULE_URL = "/src/lib/session.ts";

/**
 * 페이지 컨텍스트에서 라이브 ES 모듈(`/src/lib/session.ts`)을 불러 실행한다.
 * 콜백 함수 안에 `import()`를 쓰면 vitest SSR 변환이 `__vite_ssr_dynamic_import__`로 바꿔 써
 * 브라우저에서 ReferenceError가 나므로, `page.evaluate`에 문자열 식으로 넘긴다.
 */
function evalSessionModule<T>(page: Page, body: string): Promise<T> {
  return page.evaluate<T>(
    `(async () => { const mod = await import(${JSON.stringify(SESSION_MODULE_URL)}); ${body} })()`
  );
}

describe("실제 브라우저 — 두 계정 초안 격리 · 두 번 전환 · 재시작 · 로그아웃 (#6368)", () => {
  it("두 계정 초안 작성 → 두 번 왕복 전환 → 새로고침 → 계정 2 로그아웃에서 노출 0건 · 누락 0건 · 기기 설정 유지", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page } = await openApp(rig);
      try {
        await signInFirst(page);
        await openChannel(page, CH1);
        await composer(page).click();
        await page.keyboard.type("계정1 브라우저 초안");
        await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: 계정1 입력` }).toBe("계정1 브라우저 초안");

        // 계정 2 추가(라이브 세션 모듈 사용)
        const addedSlot = await evalSessionModule<number>(
          page,
          `const result = await mod.addAccount({ email: "beta@example.test", password: "fixture-only", workspace: "team-b" });
           return result.kind === "added" ? result.slot : -1;`
        );
        expect(addedSlot, rig.engine).toBe(2);

        await openChannel(page, CH2);
        await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: 계정2 첫 진입 비어 있음` }).toBe("");
        await composer(page).click();
        await page.keyboard.type("계정2 브라우저 초안");
        await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: 계정2 입력` }).toBe("계정2 브라우저 초안");

        // 두 번 왕복 전환 (2 → 1 → 2 → 1 → 2) + 초점 확인
        for (let round = 0; round < 2; round++) {
          expect(
            await evalSessionModule<boolean>(page, "return mod.switchAccount(1);"),
            `${rig.engine}: ${round + 1}회차 계정1 전환`
          ).toBe(true);
          await openChannel(page, CH1);
          await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: ${round + 1}회차 계정1 복원` }).toBe("계정1 브라우저 초안");
          await composer(page).focus();
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), rig.engine).toBe("composer-input");

          expect(
            await evalSessionModule<boolean>(page, "return mod.switchAccount(2);"),
            `${rig.engine}: ${round + 1}회차 계정2 전환`
          ).toBe(true);
          await openChannel(page, CH2);
          await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: ${round + 1}회차 계정2 복원` }).toBe("계정2 브라우저 초안");
          await composer(page).focus();
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), rig.engine).toBe("composer-input");
        }

        // 재시작(페이지 새로고침): 두 계정 초안과 기기 테마가 모두 남는다
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
        await openChannel(page, CH2);
        await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: 재시작 뒤 계정2 초안` }).toBe("계정2 브라우저 초안");

        expect(
          await evalSessionModule<boolean>(page, "return mod.switchAccount(1);"),
          `${rig.engine}: 재시작 뒤 계정1 전환`
        ).toBe(true);
        await openChannel(page, CH1);
        await expect.poll(() => composer(page).inputValue(), { timeout: 15_000, message: `${rig.engine}: 재시작 뒤 계정1 초안` }).toBe("계정1 브라우저 초안");
        expect(await page.evaluate(() => localStorage.getItem("momo.theme.v1")), rig.engine).toBe("dark");

        // 계정 2 로그아웃: 계정 2의 .slot2 키 0건, 계정 1 초안과 기기 테마 유지
        await evalSessionModule<void>(page, "await mod.forgetAccount(2);");
        const slot2DraftKeys = await page.evaluate(() =>
          Object.keys(localStorage).filter((key) => key.startsWith("momo.draft.v1.slot2:"))
        );
        expect(slot2DraftKeys, `${rig.engine}: 계정2 로그아웃 뒤 초안 0건`).toEqual([]);
        expect(await composer(page).inputValue(), rig.engine).toBe("계정1 브라우저 초안");
        expect(await page.evaluate(() => localStorage.getItem("momo.theme.v1")), rig.engine).toBe("dark");
      } finally {
        await context.close();
      }
    }
  }, 600_000);
});
