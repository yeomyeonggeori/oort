import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, acquireSpaOrigin, type SpaOriginHandle } from "@/testing/browserRig";

// =============================================================================
// 웹으로 온 초대: 새로 고쳐도 남고, 끝나면 0 (ADR-0243 D9 · I-10 · 받아들임 10, #4253) — 진짜 앱을 진짜 엔진에서.
//
// jsdom 시험(`heldInvite.test.ts` · `ConnectPage.test.tsx` · `AddWorkspaceDialog.test.tsx`)이 가르지 못하는 것만 본다.
//   (1) 진짜 새로 고침: 페이지가 통째로 새로 뜬 뒤에도 초대가 있다.
//   (2) `#` 뒤만 바뀔 때의 차례: 로그인한 앱에는 라우터가 있어서, 라우터가 먼저 보면 주소를 `#/`로 바꾸고 초대를 버린다.
//   (3) 초대 코드가 남는 자리: 주소 · 두 저장소 · 방문 기록에 쓰는 글 · 제목 · 콘솔, 그리고 참여가 아닌 요청.
//
// 서버는 `/v1/**`를 가로챈 고정 응답이다. 엔진이 없으면 건너뛴다(다른 브라우저 시험과 같은 규약).
// =============================================================================

const CODE = "Ab3-_xYz0123456789abcdefghij01";
const WS = "00000000-0000-7000-8000-000000000001";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
const ME = { id: "019f94e3-7a10-79cd-9dee-208f47edd9a8", workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" };
const SESSION = { accessToken: "fixture", refreshToken: "fixture", member: ME, realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket" };

const browsers = new Map<EngineName, Browser>();
let spa: SpaOriginHandle | null = null;
let origin = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  spa = await acquireSpaOrigin({ logLevel: "silent" });
  origin = spa.origin;
  for (const engine of ENGINES) browsers.set(engine, await acquireBrowser(engine));
  if (!spa.isDist) {
    // 개발 서버일 때만 차가운 첫 열기(의존성 묶기 · 변환)를 미리 치른다.
    const { context, page } = await openApp(ENGINES[0]!, { signedIn: true });
    await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 150_000 });
    await context.close();
  }
}, 180_000);

afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
  await spa?.close();
}, 60_000);

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

type App = {
  context: BrowserContext;
  page: Page;
  /** 콘솔에 나온 글과, 참여가 아닌 요청의 주소 · 본문. */
  heard: string[];
  joins: string[];
};

async function openApp(engine: EngineName, { signedIn = false, path = "/" } = {}): Promise<App> {
  const context = await browsers.get(engine)!.newContext({ viewport: { width: 1280, height: 800 }, locale: "ko-KR", reducedMotion: "reduce", serviceWorkers: "block" });
  const heard: string[] = [];
  const joins: string[] = [];
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/v1/join") {
      joins.push(request.postData() ?? "");
      return json(route, { ...SESSION, createdMember: false });
    }
    if (pathname === "/v1/join/preview") {
      heard.push(request.url());
      return json(route, { aiConsentTargets: [{ key: "company:openai", label: "OpenAI", noticeVersion: 2 }] });
    }
    heard.push(request.url(), request.postData() ?? "");
    if (pathname === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (pathname === "/v1/auth/realtime-token") return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: ME.id });
    if (pathname.endsWith("/channels")) return json(route, { channels: [{ id: CHANNEL, workspaceId: WS, kind: "public", name: "general", muted: false }] });
    if (pathname.endsWith("/roster")) return json(route, { members: [{ ...ME, status: "active", role: "owner", channelCount: 1, channelIds: [CHANNEL], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }] });
    if (pathname.endsWith("/read-state")) return json(route, { read_states: [] });
    if (pathname.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (pathname.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (pathname.endsWith(`/workspaces/${WS}`)) return json(route, { workspace: { id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1_760_000_000_000, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false } });
    if (pathname.includes("/messages")) return json(route, { messages: [] });
    return json(route, {});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  page.on("console", (message) => heard.push(message.text()));
  // 방문 기록에 쓰는 글을 모두 적는다: 앱과 라우터가 거기에 코드를 쓰면 여기에 걸린다.
  await page.addInitScript(() => {
    const written: string[] = [];
    (window as unknown as { __written: string[] }).__written = written;
    for (const name of ["pushState", "replaceState"] as const) {
      const write = history[name].bind(history);
      history[name] = (state, unused, url) => {
        written.push(JSON.stringify([state, url]));
        write(state, unused, url);
      };
    }
  });
  if (signedIn) {
    await page.addInitScript(
      ({ server, workspaceId, member }) => {
        try {
          if (sessionStorage.getItem("fixture.seeded")) return;
          localStorage.setItem("momo.web.server.v1", server);
          localStorage.setItem(
            "momo.accounts.ledger.v1",
            JSON.stringify({
              version: 1,
              lastSlot: 1,
              rows: [
                {
                  slot: 1,
                  generation: "g1",
                  origin: server,
                  base: server,
                  workspaceId,
                  memberId: member.id,
                  workspaceName: "새벽팀",
                  addedAtMs: 1,
                  state: "ok",
                },
              ],
            })
          );
          localStorage.setItem(
            "momo.web.session.v1",
            JSON.stringify({
              refreshToken: "fixture",
              realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
              accountGeneration: "g1",
              member,
            })
          );
          sessionStorage.setItem("fixture.seeded", "1");
        } catch {
          /* ignore */
        }
      },
      { server: origin, workspaceId: WS, member: ME }
    );
  }
  await page.goto(origin + path, { waitUntil: "domcontentloaded" });
  if (signedIn) await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
  return { context, page, heard, joins };
}

/** 이 탭에 남은 것 모두: 두 저장소 · 주소 · 제목 · 방문 기록에 쓴 글. */
const left = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify([
      { ...sessionStorage },
      { ...localStorage },
      window.location.href,
      window.history.state,
      document.title,
      (window as unknown as { __written: string[] }).__written,
    ])
  );
/** 저장소를 뺀 나머지: 들고 있는 동안에도 여기는 늘 0이다. */
const outside = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify([
      { ...localStorage },
      window.location.href,
      window.history.state,
      document.title,
      document.documentElement.outerHTML,
      (window as unknown as { __written: string[] }).__written,
    ])
  );
/** 열려 있는 탭의 주소창에서 `#` 뒤만 고친다. */
const editHash = (page: Page, hash: string) => page.evaluate((next) => void (window.location.hash = next), hash);

describe.each(ENGINES.map((engine) => [engine] as const))("웹으로 온 초대 (%s)", (engine) => {
  it.each(["새로 연 주소", "# 뒤만 바뀐 주소"])("로그인 전 · %s: 새로 고쳐도 참여하고, 참여하면 0이다", async (arrival) => {
    const { context, page, heard, joins } = await openApp(engine, { path: arrival === "새로 연 주소" ? `/#join?code=${CODE}` : "/" });
    try {
      if (arrival !== "새로 연 주소") {
        await page.getByTestId("connect-entry").waitFor();
        await editHash(page, `join?code=${CODE}`);
      }
      await page.getByTestId("onboarding-join").waitFor();
      expect(await outside(page)).not.toContain(CODE);
      for (let turn = 0; turn < 2; turn += 1) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("onboarding-join").waitFor();
      }
      // 회사를 미리 읽은 뒤에도 코드가 남는 자리는 이 탭이 들고 있는 하나뿐이다(#8177).
      await page.getByTestId("consent-join").waitFor();
      expect(await outside(page)).not.toContain(CODE);
      expect(await page.evaluate((code) => Object.keys(sessionStorage).filter((key) => sessionStorage.getItem(key)?.includes(code)), CODE)).toEqual(["momo.join.invite.v1"]);
      await page.getByTestId("login-email").fill("jian@example.test");
      await page.getByTestId("login-password").fill("fixture-only-1");
      await page.getByTestId("login-submit").click();
      await page.getByTestId("onboarding-join").waitFor({ state: "detached" });
      expect(joins).toHaveLength(1);
      expect(JSON.parse(joins[0]!)).toMatchObject({ code: CODE, aiConsents: {
        choices: [{ key: "company:openai", noticeVersion: 2, allowed: false }],
      } });
      expect(await left(page)).not.toContain(CODE);
      expect(heard.join("\n")).not.toContain(CODE);
    } finally {
      await context.close();
    }
  }, 120_000);

  it.each(["새로 연 주소", "# 뒤만 바뀐 주소"])("로그인한 채 · %s: 확인 창이 서고, 새로 고쳐도 서고, 닫으면 0이다", async (arrival) => {
    const { context, page, heard, joins } = await openApp(engine, {
      signedIn: true,
      path: arrival === "새로 연 주소" ? `/#join?code=${CODE}` : "/",
    });
    const dialog = page.locator('[data-testid="add-workspace-dialog"][data-step="link"]');
    try {
      if (arrival !== "새로 연 주소") {
        await editHash(page, `join?code=${CODE}`);
      }
      await dialog.waitFor();
      expect(await outside(page)).not.toContain(CODE);
      await page.reload({ waitUntil: "domcontentloaded" });
      await dialog.waitFor();
      expect(await outside(page)).not.toContain(CODE);
      expect(joins).toEqual([]);
      // 「계속」의 누름이 다음 장의 빈 폼까지 보내지 않는다(#8126): 첫 칸이 비었다는 말 없이 열린다.
      await page.getByTestId("add-workspace-link-continue").click();
      await page.getByTestId("add-workspace-email").waitFor();
      await page.waitForTimeout(300);
      expect(await page.getByTestId("add-workspace-email-error").count()).toBe(0);
      await page.getByTestId("add-workspace-account-back").click();
      await dialog.waitFor();
      await page.getByTestId("add-workspace-link-cancel").click();
      await dialog.waitFor({ state: "detached" });
      expect(await left(page)).not.toContain(CODE);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("workspace-current").waitFor({ state: "attached" });
      await page.waitForTimeout(300);
      expect(await dialog.count()).toBe(0);
      expect(heard.join("\n")).not.toContain(CODE);
    } finally {
      await context.close();
    }
  }, 120_000);
});

// 엔진이 하나도 없으면(CI 레인 · 에이전트 격리) 위 시험은 만들어지지 않는다: 빈 파일로 실패하지 않게 건너뜀 표시만 남긴다.
if (ENGINES.length === 0) it.skip("엔진 없음: 건너뜀", () => undefined);
