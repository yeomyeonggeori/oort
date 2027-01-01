import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, acquireSpaOrigin, type SpaOriginHandle } from "@/testing/browserRig";
import { pressEscapeWhenReady, waitForFocusSettle } from "@/testing/pressEscapeWhenReady";
import { waitForReactRender } from "@/testing/waitForSettle";

// =============================================================================
// 「앱 받기」 창 (#8092) — 진짜 앱을 진짜 엔진에서.
//
// jsdom 시험(`GetAppHost.test.tsx` · `ProfileCard.test.tsx`)이 가르지 못하는 것만 본다.
//   (1) 받기를 누르면 링크가 화면에서 사라지는데도 새 탭이 뜨고, 이 탭은 그대로다.
//   (2) 글쇠만으로 끝까지 가고, 닫히면 초점이 연 자리로 돌아온다(폰은 서랍을 여는 단추).
//   (3) `#/get-app`: 로그인 전과 뒤, 컴퓨터와 폰. 라우터가 주소를 지우지 않고, 닫으면 있던 곳이다. 요청이 늘지 않고 초대가 그대로다.
//
// 시험하는 맥의 앱과 클립보드를 건드리지 않는다: `oort://`는 적기만 하고, 바깥 주소는 고정 응답이다. 엔진이 없으면 건너뛴다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const FIRST = "00000000-0000-7000-8000-000000000201";
const SECOND = "00000000-0000-7000-8000-000000000202";
const ME = { id: "019f94e3-7a10-79cd-9dee-208f47edd9a8", workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" };
const SESSION = { accessToken: "fixture", refreshToken: "fixture", member: ME, realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket" };
const LATEST = "https://github.com/yeomyeonggeori/momo-alpha/releases/latest/download/";
const PAGE = "https://app.oor7.com/";
const DESK = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

const browsers = new Map<EngineName, Browser>();
let spa: SpaOriginHandle | null = null;
let origin = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  spa = await acquireSpaOrigin({ logLevel: "silent" });
  origin = spa.origin;
  for (const engine of ENGINES) browsers.set(engine, await acquireBrowser(engine));
  // 개발 서버일 때만 차가운 첫 열기(의존성 묶기 · 변환)를 미리 치른다.
  if (!spa.isDist) {
    const { context, page } = await openApp(ENGINES[0]!, { signedIn: true, hash: "#/get-app" });
    await page.getByTestId("get-app-window").waitFor({ timeout: 150_000 });
    await context.close();
  }
}, 240_000);

afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
  await spa?.close();
});

const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

type Chip = { platform: string; architecture: string } | null;
type App = { context: BrowserContext; page: Page; asked: string[]; outside: string[]; errors: string[] };

async function openApp(engine: EngineName, { signedIn = false, hash = "", size = DESK, chip = null as Chip } = {}): Promise<App> {
  const context = await browsers.get(engine)!.newContext({ viewport: size, locale: "ko-KR", reducedMotion: "reduce", serviceWorkers: "block" });
  const asked: string[] = [];
  const outside: string[] = [];
  const errors: string[] = [];
  await context.route("**/v1/**", (route) => {
    const { pathname } = new URL(route.request().url());
    asked.push(`${route.request().method()} ${pathname}`);
    if (pathname === "/v1/auth/login") return json(route, SESSION);
    if (pathname === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (pathname === "/v1/auth/realtime-token") return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: ME.id });
    if (pathname.endsWith("/channels")) return json(route, { channels: [[FIRST, "general"], [SECOND, "design"]].map(([id, name]) => ({ id, workspaceId: WS, kind: "public", name, muted: false })) });
    if (pathname.endsWith("/roster")) return json(route, { members: [{ ...ME, status: "active", role: "owner", channelCount: 2, channelIds: [FIRST, SECOND], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }] });
    if (pathname.endsWith("/read-state")) return json(route, { read_states: [] });
    if (pathname.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (pathname.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (pathname.endsWith(`/workspaces/${WS}`)) return json(route, { workspace: { id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1_760_000_000_000, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false } });
    if (pathname.includes("/messages")) return json(route, { messages: [] });
    return json(route, {});
  });
  await context.route((url) => url.protocol === "https:", (route) => {
    outside.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/html", body: "<title>outside</title>" });
  });
  await context.addInitScript((data) => {
    const page = window as unknown as { __oort: string[] };
    page.__oort = [];
    document.addEventListener("click", (event) => {
      const link = event.target instanceof Element ? event.target.closest('a[href^="oort:"]') : null;
      if (!link) return;
      event.preventDefault();
      page.__oort.push(link.getAttribute("href")!);
    }, true);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.resolve() } });
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: data === null ? undefined : { platform: data.platform, getHighEntropyValues: () => Promise.resolve({ architecture: data.architecture }) },
    });
  }, chip);
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  page.on("pageerror", (error) => errors.push(error.message));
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
  await page.goto(`${origin}/${hash}`, { waitUntil: "domcontentloaded" });
  if (signedIn) await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
  return { context, page, asked, outside, errors };
}

async function signIn(page: Page) {
  await page.getByTestId("login-email").fill("dohyeon@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();
  await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 150_000 });
}

const hashOf = (page: Page) => page.evaluate(() => window.location.hash);
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.textContent ?? "");
const untilFocused = (page: Page, id: string) => page.waitForFunction((want) => document.activeElement?.getAttribute("data-testid") === want, id);
const dialog = (page: Page) => page.getByTestId("get-app-window");
const closed = (page: Page) => dialog(page).waitFor({ state: "detached" });
/**
 * 창 바깥을 누른다. CI에서 두 번 이 누름 하나가 사라졌는데 까닭은 아직 모른다(따로 150번 눌러 0번). 사라지면 그때의 상태를 남기고 사람처럼 한 번 더 누른다.
 */
async function pressOutside(page: Page) {
  await page.mouse.click(8, 8);
  if (await dialog(page).waitFor({ state: "detached", timeout: 3_000 }).then(() => true, () => false)) return;
  const seen = await page.evaluate(() => ({
    hit: document.elementFromPoint(8, 8)?.outerHTML.slice(0, 160) ?? null,
    active: document.activeElement?.outerHTML.slice(0, 160) ?? null,
    menu: document.querySelector('[data-testid="profile-card-menu"]') !== null,
    body: document.body.style.pointerEvents,
    shown: document.visibilityState,
    focused: document.hasFocus(),
  }));
  console.warn(`[앱 받기] 바깥 누름이 사라졌다: ${JSON.stringify(seen)}`);
  await page.mouse.click(8, 8);
}
/** 맥의 WebKit은 Option을 함께 눌러야 단추와 링크에 선다. */
const tab = (engine: EngineName) => (engine === "webkit" ? "Alt+Tab" : "Tab");

describe.each(ENGINES.map((engine) => [engine] as const))("앱 받기 (%s)", (engine) => {
  // 칩을 말하는 것은 크로미엄뿐이다. 나머지 갈래(맥이 아님 · 거절)는 `addresses.test.ts`에 있다.
  const chips: [string, Chip, string][] = [
    ["칩을 앎: 애플", { platform: "macOS", architecture: "arm" }, `${LATEST}oort-macos-aarch64.dmg`],
    ["칩을 앎: 인텔", { platform: "macOS", architecture: "x86" }, `${LATEST}oort-macos-x86_64.dmg`],
    ["모름", null, PAGE],
  ];
  it.each(engine === "chromium" ? chips : chips.slice(-1))("메뉴 → 창 → 받기 → 두 걸음 → 닫기 · %s", async (_, chip, address) => {
    const { context, page, outside, errors } = await openApp(engine, { signedIn: true, hash: `#/c/${SECOND}`, chip });
    try {
      await page.getByTestId("profile-card").click();
      await page.getByTestId("profile-get-app").click();
      await dialog(page).waitFor();
      await page.waitForFunction((want) => document.querySelector('[data-testid="get-app-mac"]')?.getAttribute("href") === want, address);
      // 마우스로 열면 「닫기」 이름표가 저절로 뜨지 않는다.
      expect(await focused(page)).toBe("get-app-window");
      expect(outside).toEqual([]);

      const opened = context.waitForEvent("page");
      await page.getByTestId("get-app-mac").click();
      const tabOpened = await opened;
      await tabOpened.waitForURL(address);
      expect(outside).toEqual([address]);
      expect(await tabOpened.evaluate(() => [window.opener, document.referrer])).toEqual([null, ""]);
      await tabOpened.close();

      await page.getByTestId("get-app-steps").waitFor();
      expect(await page.getByTestId("get-app-mac").count()).toBe(0);
      await page.getByTestId("get-app-open").click();
      expect(await page.evaluate(() => (window as unknown as { __oort: string[] }).__oort)).toEqual(["oort://open"]);
      await dialog(page).locator("[data-dialog-close]").click();
      await closed(page);
      await untilFocused(page, "profile-card");
      expect(await hashOf(page)).toBe(`#/c/${SECOND}`);

      await page.getByTestId("profile-card").click();
      await page.getByTestId("profile-get-app").click();
      await page.getByTestId("get-app-mac").waitFor();
      // 바깥을 눌러도 닫힌다.
      await untilFocused(page, "get-app-window");
      await waitForFocusSettle(page);
      await pressOutside(page);
      await closed(page);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("「앱에서 열기」: 내 이름 바로 위에 서고, 앱이 없으면 「앱 받기」가 열린다. 폰은 서랍을 닫고 연다", async () => {
    for (const size of [DESK, PHONE]) {
      const { context, page } = await openApp(engine, { signedIn: true, hash: `#/c/${SECOND}`, size });
      try {
        if (size === PHONE) await page.getByTestId("open-sidebar-drawer").click();
        const button = page.getByTestId("open-in-app");
        const [box, foot] = [(await button.boundingBox())!, (await page.getByTestId("sidebar-profile-foot").boundingBox())!];
        expect(box.y + box.height).toBeLessThanOrEqual(foot.y + 0.5);
        expect(box.height).toBeGreaterThanOrEqual(size === PHONE ? 44 : 40);
        await button.click();
        await dialog(page).waitFor();
        // 시험하는 맥의 앱을 부르지 않는다: 누른 주소는 적기만 한다.
        expect(await page.evaluate(() => (window as unknown as { __oort: string[] }).__oort)).toEqual([`oort://open?ws=${WS}&channel=${SECOND}`]);
        await dialog(page).locator("[data-dialog-close]").click();
        await closed(page);
        await untilFocused(page, size === PHONE ? "open-sidebar-drawer" : "open-in-app");
      } finally {
        await context.close();
      }
    }
  }, 120_000);

  it("글쇠만으로 끝까지 간다", async () => {
    const { context, page, outside } = await openApp(engine, { signedIn: true });
    try {
      await page.getByTestId("profile-card").focus();
      await page.keyboard.press("Enter");
      await page.getByTestId("profile-card-menu").waitFor();
      // 메뉴는 초점을 한 박자 뒤에 옮긴다: 옮겨 간 것을 보고 다음 글쇠를 누른다.
      await page.waitForFunction(() => document.activeElement?.closest('[data-testid="profile-card-menu"]') != null);
      for (let step = 0; step < 12 && (await focused(page)) !== "profile-get-app"; step += 1) {
        const before = await focused(page);
        await page.keyboard.press("ArrowDown");
        await page.waitForFunction((was) => document.activeElement?.getAttribute("data-testid") !== was, before);
      }
      await page.keyboard.press("Enter");
      await dialog(page).waitFor();
      // 글쇠로 열면 부품의 규칙대로 닫기에서 시작한다.
      await page.waitForFunction(() => document.activeElement?.hasAttribute("data-dialog-close"));
      await page.keyboard.press(tab(engine));
      expect(await focused(page)).toBe("get-app-mac");
      const opened = context.waitForEvent("page");
      await page.keyboard.press("Enter");
      await (await opened).close();
      expect(outside).toEqual([PAGE]);
      await page.bringToFront();
      await page.getByTestId("get-app-steps").waitFor();
      expect(await focused(page)).toBe("oort 앱");
      await page.keyboard.press(tab(engine));
      expect(await focused(page)).toBe("get-app-open");
      // 초점은 창 안에서만 돈다.
      for (let step = 0; step < 4; step += 1) {
        await page.keyboard.press(tab(engine));
        expect(await dialog(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
      }
      await pressEscapeWhenReady(page);
      await closed(page);
      await untilFocused(page, "profile-card");
    } finally {
      await context.close();
    }
  }, 120_000);

  it("앱 그림이 폴더까지 이어서 옮겨 가고, 움직임을 줄였으면 멈춰 있다", async () => {
    const { context, page } = await openApp(engine, { hash: "#/get-app" });
    try {
      const opened = context.waitForEvent("page");
      await page.getByTestId("get-app-mac").click();
      await (await opened).close();
      const icon = page.locator(".get-app-hauled");
      await icon.waitFor();
      expect(await icon.evaluate((el) => el.getAnimations().length)).toBe(0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const at = (ms: number) =>
        icon.evaluate((el, time) => {
          const [animation] = el.getAnimations();
          animation!.pause();
          animation!.currentTime = time;
          const { left, width } = el.getBoundingClientRect();
          return Math.round(left + width / 2);
        }, ms);
      const [start, middle, end] = [await at(0), await at(850), await at(1736)];
      const folder = await page.locator(".get-app-folder").evaluate((el) => el.getBoundingClientRect().left);
      expect(middle).toBeGreaterThan(start + 20);
      expect(middle).toBeLessThan(end - 20);
      expect(Math.abs(end - folder)).toBeLessThan(8);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("낮은 창: 창 안에서 굴러 QR까지 닿고, 굴릴 때의 선이 그림을 가르지 않는다", async () => {
    const { context, page } = await openApp(engine, { hash: "#/get-app", size: { width: 844, height: 390 } });
    try {
      await dialog(page).waitFor();
      const box = (await dialog(page).boundingBox())!;
      expect([Math.round(box.y), Math.round(box.height)]).toEqual([32, 390 - 64]);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      // 글꼴이 넓은 기계에서는 글이 길어져 더 굴러야 하고, 구르는 동안에 재면 아직 덜 올라와 있다.
      await page.mouse.wheel(0, 1200);
      const body = dialog(page).locator('[data-dialog-body][data-scroll-top="true"]');
      await body.waitFor();
      expect(await body.evaluate((el) => getComputedStyle(el, "::before").top)).toBe("0px");
      await expect.poll(async () => { const qr = (await page.getByTestId("get-app-qr").boundingBox())!; return qr.y + qr.height; }, { timeout: 5_000 }).toBeLessThanOrEqual(box.y + box.height);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("폰 폭: 서랍의 「앱 받기」가 서랍을 닫고 「아이폰 앱」 창을 대화 위에 연다", async () => {
    const { context, page, outside, errors } = await openApp(engine, { signedIn: true, size: PHONE });
    try {
      await page.getByTestId("open-sidebar-drawer").click();
      await page.getByTestId("profile-card").click();
      await page.getByTestId("profile-get-app").click();
      await page.getByTestId("get-app-how").waitFor();
      expect(await dialog(page).getAttribute("aria-labelledby").then((id) => page.locator(`[id="${id}"]`).textContent())).toBe("아이폰 앱");
      expect(await page.getByTestId("open-sidebar-drawer").getAttribute("aria-expanded")).toBe("false");
      // 창은 폭 358로 가운데 서고, 누르는 것은 모두 손가락 크기다.
      const box = (await dialog(page).boundingBox())!;
      expect([Math.round(box.x), Math.round(box.width), Math.round(box.y + box.height / 2)]).toEqual([16, 358, PHONE.height / 2]);
      await page.getByTestId("get-app-on-mac").click();
      for (const target of await dialog(page).locator("a, button").all()) {
        const { width, height } = (await target.boundingBox())!;
        expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
      }
      await page.getByTestId("get-app-copy").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="get-app-copy"]')?.textContent === "복사했어요");
      await pressEscapeWhenReady(page);
      await closed(page);
      await untilFocused(page, "open-sidebar-drawer");
      expect([outside, errors]).toEqual([[], []]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it.each([["컴퓨터", DESK, "computer"], ["폰", PHONE, "phone"]] as const)("#/get-app · 로그인 전 · %s: 첫 화면 위에 서고, 새로 고쳐도 서고, 닫으면 그대로 로그인한다", async (_, size, on) => {
    const plain = await openApp(engine, { size });
    await plain.page.getByTestId("connect-entry").waitFor();
    await plain.page.waitForLoadState("networkidle");
    await waitForReactRender(plain.page);
    await plain.context.close();
    const { context, page, asked, errors } = await openApp(engine, { size, hash: "#/get-app" });
    try {
      await dialog(page).waitFor();
      expect(await dialog(page).getAttribute("data-on")).toBe(on);
      await page.getByTestId("connect-entry").waitFor({ state: "attached" });
      await page.waitForLoadState("networkidle");
      await waitForReactRender(page);
      // 창 없이 열었을 때보다 요청이 늘지 않는다.
      expect([...asked].sort()).toEqual([...plain.asked].sort());
      expect(await dialog(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
      await page.reload({ waitUntil: "domcontentloaded" });
      await dialog(page).waitFor();
      await dialog(page).locator("[data-dialog-close]").click();
      await closed(page);
      expect(await hashOf(page)).toBe("#/");
      await page.getByTestId("connect-entry-submit").click();
      await signIn(page);
      expect(await dialog(page).count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it.each([["컴퓨터", DESK, "computer"], ["폰", PHONE, "phone"]] as const)("#/get-app · 로그인한 채 · %s: 대화 위에 서고, 닫으면 보던 대화다", async (_, size, on) => {
    const { context, page, errors } = await openApp(engine, { signedIn: true, size, hash: "#/get-app" });
    try {
      await dialog(page).waitFor();
      expect(await dialog(page).getAttribute("data-on")).toBe(on);
      await page.getByTestId("composer-input").waitFor({ state: "attached" });
      expect(await hashOf(page)).toBe("#/get-app");
      await dialog(page).locator("[data-dialog-close]").click();
      await closed(page);
      expect(await hashOf(page)).toBe("#/");
      // 열려 있는 탭에서 `#` 뒤만 바뀌어도 서고, 닫으면 보던 대화로 돌아간다.
      await page.evaluate((next) => void (window.location.hash = next), `#/c/${SECOND}`);
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-input"]') !== null);
      await page.evaluate(() => void (window.location.hash = "#/get-app"));
      await dialog(page).waitFor();
      await pressEscapeWhenReady(page);
      await closed(page);
      expect(await hashOf(page)).toBe(`#/c/${SECOND}`);
      await page.waitForFunction((id) => document.querySelector(`a[href="#/c/${id}"][aria-current="page"]`) !== null, SECOND);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("로그인 뒤 가던 곳과 초대 주소는 그대로다", async () => {
    const deep = await openApp(engine, { hash: `#/c/${SECOND}` });
    try {
      await deep.page.getByTestId("connect-entry-submit").click();
      await signIn(deep.page);
      expect(await hashOf(deep.page)).toBe(`#/c/${SECOND}`);
      expect(await dialog(deep.page).count()).toBe(0);
    } finally {
      await deep.context.close();
    }
    for (const hash of ["#/join?code=Ab3-_xYz0123456789abcdefghij01", "join?code=Ab3-_xYz0123456789abcdefghij01"]) {
      const invite = await openApp(engine, { hash });
      try {
        await invite.page.getByTestId("onboarding-join").waitFor();
        expect(await dialog(invite.page).count()).toBe(0);
        // 초대를 든 채 이 창을 열고 닫아도 초대가 남는다.
        await invite.page.evaluate(() => void (window.location.hash = "#/get-app"));
        await dialog(invite.page).waitFor();
        await pressEscapeWhenReady(invite.page);
        await closed(invite.page);
        await invite.page.getByTestId("onboarding-join").waitFor();
      } finally {
        await invite.context.close();
      }
    }
  }, 120_000);
});

// 엔진이 하나도 없으면(CI 레인 · 에이전트 격리) 위 시험은 만들어지지 않는다: 빈 파일로 실패하지 않게 건너뜀 표시만 남긴다.
if (ENGINES.length === 0) it.skip("엔진 없음: 건너뜀", () => undefined);
