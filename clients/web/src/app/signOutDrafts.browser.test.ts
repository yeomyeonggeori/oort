import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 로그아웃하면 이 기기에 쓰다 만 글이 남지 않는다 (#5799) — 실제 엔진에서 앱 전체를 띄워 잰다.
//
// 로그아웃 확인 창은 「쓰다 만 초안이 지워집니다」라고 말한다. 지우는 일은 로그아웃 순간에 일어나지만, 세션이 실제로 내려가는 것은
// 그 **뒤**다(React 가 화면을 바꾸며 입력창을 내린다). 그 사이·그 뒤에 쓰는 손이 있으면 지운 자리가 되살아난다. 내려가는 순서는
// jsdom 과 실제 브라우저가 다르므로 이 시험은 진짜 번들을 진짜 엔진에서 돌리고, 저장소를 직접 센다.
//
//   (1) 대화를 연 채 프로필 메뉴로 로그아웃: 그 자리·로그인 화면이 선 뒤 한 박자 기다린 뒤 모두 0건. 같은 페이지에서 다른 사람이
//       이어 들어와 같은 대화를 열어도 입력창은 비어 있다.
//   (2) 보내는 중인 글을 두고 설정에서 워크스페이스를 나간다: 그 요청이 로그아웃 **뒤에** 실패해도 0건.
//   (3) 로그아웃하지 않는 평소 길(대화 옮기기·새로 고침)에서는 초안이 그대로 남는다 — 다음 사람의 로그인이 저장소를 다시 연다.
//   (4) 같은 앱이 두 탭에 열려 있을 때 한 탭에서 로그아웃해도, 다른 탭이 내려가며 쓰는 글이 남지 않는다. 다시 들어와 한 번 더
//       로그아웃해도 같다(로그아웃마다 닫힘 표지가 새로 바뀐다).
//   (5) 다른 사람이 들어온 뒤에는 앞 사람의 보내기가 끝나도 남지 않는다. 같은 사람이면 평소처럼 「못 보낸 글」로 남는다.
//   (6) 토큰 만료로 나간 뒤: 같은 사람이 다시 들어오면 초안이 그대로, 다른 사람이 들어오면 입력창이 비고 저장소에서도 지워진다.
//   (7) 올리던 첨부(메모리)도 다음 사람의 같은 대화에 보이지 않는다.
//   (8) 닫힘 표지를 쓰지 못해도 로그아웃한 탭은 닫혀 있다.
//
// 세는 것은 같은 약속 아래 있는 세 묶음(초안·답글 초안·보내지 못한 글)의 열쇠 수다. 서버는 고정 응답이고 실시간은 가짜 소켓이다.
// 엔진은 `ENGINES`(설치된 WebKit·Chromium)이다. 하나도 없으면 건너뛴다(다른 브라우저 시험과 같은 규약).
// 사보타주: `draftStore.ts`의 `writeRaw` 첫 줄(닫힌 동안 쓰지 않는다)을 지우면 (1)·(2)·(4)가 붉고, `session.tsx`의
// `openDraftsForSignIn()`을 지우면 (3)이 붉고, 닫힘 표지를 공유 저장소가 아니라 이 탭에만 두면 (4)만 붉다. (5)~(8)도 지키는 줄을
// 하나씩 걷으면 그 장면이 붉다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const CH1 = "00000000-0000-7000-8000-000000000201";
const CH2 = "00000000-0000-7000-8000-000000000202";
const DOHYEON = "019f94e3-7a10-79cd-9dee-208f47edd9a8";
const SEOYEON = "019f94e3-7a10-79cd-9dee-208f47edd9b9";
const FAMILIES = ["momo.draft.v1:", "momo.thread-draft.v1:", "momo.failed-send.v1:"];
const MARK_KEY = "momo.drafts.signed-out-mark.v1";
/** 앱의 요청 시간 제한(`REQUEST_TIMEOUT_MS`, 15초)을 넘기는 기다림. */
const PAST_REQUEST_TIMEOUT_MS = 17_000;
/** 로그인 화면이 선 뒤 기다리는 한 박자. 입력창 저장에 미룸이 생겨도 이 안에 끝난다. */
const SETTLE_MS = 1_500;
/** 「언젠가 선다」를 기다리는 자리. 재는 것은 빠르기가 아니라 서는가다: 기본 1초는 느린 기계에 빠듯하다(#8126). */
const PATIENT = { timeout: 60_000 };

const channels = [
  { id: CH1, workspaceId: WS, kind: "public", name: "general", muted: false },
  { id: CH2, workspaceId: WS, kind: "public", name: "random", muted: false },
];
const people = [
  { id: DOHYEON, displayName: "김도현", handle: "dohyeon" },
  { id: SEOYEON, displayName: "이서연", handle: "seoyeon" },
];
const roster = people.map((person) => ({
  ...person,
  workspaceId: WS,
  kind: "human",
  status: "active",
  role: "owner",
  channelCount: channels.length,
  channelIds: channels.map((c) => c.id),
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
}));

type Rig = { engine: EngineName; browser: Browser };
/** `expire`가 켜지면 로그인 말고 모든 요청이 401 이다(토큰 만료). 로그인하면 꺼진다. */
type ServerState = { expire: boolean };
type Fixture = { context: BrowserContext; page: Page; heldPosts: Route[]; server: ServerState };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-signout-drafts-vite-"));
  // 미들웨어로만 붙이고 포트는 운영체제가 고른다: 설정의 고정 개발 포트(5173)를 이 시험이 차지하지 않게.
  vite = await createServer({ cacheDir, logLevel: "error", appType: "spa", server: { middlewareMode: true, hmr: false } });
  const server = createHttpServer(vite.middlewares);
  http = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  origin = `http://127.0.0.1:${address.port}`;
  console.info(`sign-out drafts: real engines = ${ENGINES.join(", ")}`);
  const playwright = await import("playwright");
  for (const engine of ENGINES) rigs.push({ engine, browser: await playwright[engine].launch({ headless: true }) });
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
    queueMicrotask(() => { if (this.onmessage) this.onmessage(new MessageEvent("message", { data: replies.map((reply) => JSON.stringify(reply)).join("\\n") })); });
  }
  close() { this.readyState = 3; if (this.onclose) this.onclose(new CloseEvent("close", { code: 1000 })); }
}
FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
window.WebSocket = FakeSocket;
`;

/** 앱이 답을 기다리는 보내기의 수. 느린 기계에서 시간만 기다리면 답이 닿기도 전에 「0건」을 세고 지나간다(#8126). */
const COUNT_SENDING = `{
  const ask = window.fetch;
  window.__sending = 0;
  window.fetch = async (to, how) => {
    const send = how?.method === "POST" && String(to).split("?")[0].endsWith("/messages") ? 1 : 0;
    window.__sending += send;
    try {
      return await ask(to, how);
    } finally {
      setTimeout(() => (window.__sending -= send), 0);
    }
  };
}`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** 앱 하나를 새 컨텍스트에 띄운다. 로그인은 차례로 김도현 → 이서연이다. `holdPosts`면 보내기 요청을 붙들어 둔다. */
async function openApp(rig: Rig, { holdPosts = false } = {}): Promise<Fixture> {
  const context = await rig.browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "ko-KR", reducedMotion: "reduce", serviceWorkers: "block" });
  const heldPosts: Route[] = [];
  const server: ServerState = { expire: false };
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/v1/auth/login") {
      // 고른 이메일의 사람으로 들어온다(`<핸들>@example.test`).
      const email = String((request.postDataJSON() as { email?: unknown } | null)?.email ?? "");
      const person = people.find((p) => email.startsWith(`${p.handle}@`)) ?? people[0];
      server.expire = false;
      return json(route, { accessToken: "fixture", refreshToken: "fixture", member: { ...person, workspaceId: WS, kind: "human" }, realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket" });
    }
    if (server.expire) return json(route, { error: "unauthorized" }, 401);
    if (path === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (path === "/v1/auth/logout") return json(route, {});
    if (path === "/v1/auth/realtime-token") return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: DOHYEON });
    if (path === `/v1/workspaces/${WS}/members/me` && method === "DELETE") return json(route, { memberId: DOHYEON, status: "left" });
    if (method === "POST" && path.endsWith("/messages") && holdPosts) {
      heldPosts.push(route);
      return;
    }
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith(`/workspaces/${WS}`)) return json(route, { workspace: { id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1_760_000_000_000, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false } });
    if (path.includes("/messages")) return json(route, { messages: [] });
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    return json(route, {});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  // 실시간 레일은 붙기만 하는 가짜다: 이 시험은 저장소를 잰다. 글자 그대로 넘겨 변환기의 도움 함수가 끼지 않게 한다.
  await page.addInitScript({ content: FAKE_SOCKET + COUNT_SENDING });
  // 서버 주소를 한 번만 심는다(첫 화면을 건너뛴다). 새로 고침은 심지 않는다.
  await page.addInitScript((server: string) => {
    try {
      if (!sessionStorage.getItem("fixture.seeded")) {
        localStorage.setItem("momo.web.server.v1", server);
        sessionStorage.setItem("fixture.seeded", "1");
      }
    } catch {
      /* 저장소가 없으면 첫 화면부터 간다. */
    }
  }, origin);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await signIn(page, "dohyeon");
  return { context, page, heldPosts, server };
}

async function signIn(page: Page, who: string): Promise<void> {
  await page.locator('[data-testid="onboarding-welcome"], [data-testid="onboarding-sign-in"], [data-testid="onboarding-join"]').first().waitFor({ state: "visible", timeout: 120_000 });
  const welcome = page.getByTestId("onboarding-welcome");
  if (await welcome.isVisible()) await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill(`${who}@example.test`);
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

async function typeInComposer(page: Page, text: string): Promise<void> {
  await composer(page).click();
  await page.keyboard.type(text);
}

/** 같은 약속 아래 있는 세 묶음의 열쇠: 초안 · 답글 초안 · 보내지 못한 글. */
function deviceDrafts(page: Page): Promise<string[]> {
  return page.evaluate((families) => Object.keys(localStorage).filter((key) => families.some((family) => key.startsWith(family))), FAMILIES);
}

/** 저장소에 남은 값 가운데 이 글을 든 열쇠. */
function keysHolding(page: Page, needle: string): Promise<string[]> {
  return page.evaluate((text) => Object.keys(localStorage).filter((key) => (localStorage.getItem(key) ?? "").includes(text)), needle);
}

function readDraftText(page: Page, channelId: string): Promise<string | null> {
  return page.evaluate(([ws, ch]) => {
    const raw = localStorage.getItem(`momo.draft.v1:${ws}:${ch}`);
    return raw === null ? null : (JSON.parse(raw) as { text: string }).text;
  }, [WS, channelId] as const);
}

/** 붙들어 둔 보내기에 이 상태로 답하고, 그 답이 앱에 닿을 때까지 기다린다. */
async function answer(page: Page, heldPosts: Route[], status: number): Promise<void> {
  for (const route of heldPosts.splice(0)) await route.fulfill({ status, contentType: "application/json", body: "{}" });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __sending: number }).__sending), { ...PATIENT, message: "답이 앱에 닿았다" }).toBe(0);
}

const rigOf = (engine: EngineName): Rig => rigs.find((rig) => rig.engine === engine)!;

async function logoutFromProfileMenu(page: Page): Promise<void> {
  // 메뉴는 포인터 누름으로 열린다(Radix). 헤드리스에서 확실히 열리게 누름과 클릭을 함께 낸다.
  await page.getByTestId("profile-card").first().evaluate((el) => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    (el as HTMLElement).click();
  });
  await page.getByTestId("profile-card-menu").waitFor();
  await page.getByTestId("profile-logout").click();
  await page.getByTestId("profile-logout-confirm-action").click();
}

describe("로그아웃하면 이 기기에 쓰다 만 글이 남지 않는다 (#5799)", () => {
  it("대화를 연 채 로그아웃: 그 자리와 한 박자 뒤 모두 0건, 다음 사람의 같은 대화 입력창은 비어 있고, 그 사람의 초안은 평소처럼 남는다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page } = await openApp(rig);
      try {
        await openChannel(page, CH1);
        await typeInComposer(page, "쓰다 만 초안");
        // 대조: 로그아웃 전에는 저장돼 있다(아무것도 저장하지 않아 0건이 되는 수리를 막는다).
        expect(await readDraftText(page, CH1), rig.engine).toBe("쓰다 만 초안");

        await logoutFromProfileMenu(page);
        expect(await deviceDrafts(page), `${rig.engine}: 로그아웃 직후`).toEqual([]);
        await page.getByTestId("login-email").waitFor({ state: "visible" });
        await page.waitForTimeout(SETTLE_MS);
        expect(await deviceDrafts(page), `${rig.engine}: 로그인 화면이 선 뒤 한 박자`).toEqual([]);

        // 같은 페이지에서 다른 사람이 이어 들어와 같은 대화를 연다.
        await signIn(page, "seoyeon");
        await openChannel(page, CH1);
        expect(await composer(page).inputValue(), `${rig.engine}: 다음 사람의 입력창`).toBe("");
        expect(await deviceDrafts(page), `${rig.engine}: 다음 사람이 들어온 뒤`).toEqual([]);

        // 평소 길: 대화를 옮기면 남고, 새로 고침 뒤에도 그 자리에 돌아온다(다음 로그인이 저장소를 다시 열었다).
        await typeInComposer(page, "이서연의 글");
        await openChannel(page, CH2);
        expect(await readDraftText(page, CH1), `${rig.engine}: 대화를 옮긴 뒤`).toBe("이서연의 글");
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
        await openChannel(page, CH1);
        await expect.poll(() => composer(page).inputValue(), { ...PATIENT, message: `${rig.engine}: 새로 고침 뒤` }).toBe("이서연의 글");
      } finally {
        await context.close();
      }
    }
  }, 600_000);

  it("같은 앱이 두 탭에 열려 있다: 한 탭에서 로그아웃하면 다른 탭이 내려가며 쓰는 글도 남지 않는다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page } = await openApp(rig);
      try {
        await openChannel(page, CH1);
        await typeInComposer(page, "쓰다 만 초안");
        // 둘째 탭: 같은 기기·같은 저장소. 같은 대화를 열면 그 입력창이 초안을 들고 있다(대조).
        const second = await context.newPage();
        await second.addInitScript({ content: FAKE_SOCKET });
        await second.goto(page.url(), { waitUntil: "domcontentloaded" });
        await second.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
        await openChannel(second, CH1);
        expect(await composer(second).inputValue(), `${rig.engine}: 둘째 탭 대조`).toBe("쓰다 만 초안");

        await logoutFromProfileMenu(page);
        await page.getByTestId("login-email").waitFor({ state: "visible" });
        // 둘째 탭도 세션이 끝나 로그인 화면으로 간다(그 입력창이 내려가며 마지막 글을 쓰려 한다).
        await second.getByTestId("login-email").waitFor({ state: "visible" });
        await page.waitForTimeout(SETTLE_MS);
        expect(await deviceDrafts(page), `${rig.engine}: 두 탭이 모두 내려간 뒤 한 박자`).toEqual([]);

        // 다시 들어와(같은 탭, 그리고 로그인 화면에 남은 둘째 탭) 쓴 뒤 한 번 더 로그아웃한다: 둘째 로그아웃도 두 탭 모두 0건.
        const firstMark = await page.evaluate((key) => localStorage.getItem(key), MARK_KEY);
        await signIn(page, "dohyeon");
        await openChannel(page, CH1);
        await typeInComposer(page, "다시 쓴 초안");
        await signIn(second, "dohyeon");
        await openChannel(second, CH2);
        await typeInComposer(second, "둘째 탭의 다시 쓴 초안");
        expect((await deviceDrafts(page)).length, `${rig.engine}: 둘째 로그아웃 전 대조`).toBe(2);
        await logoutFromProfileMenu(page);
        await page.getByTestId("login-email").waitFor({ state: "visible" });
        await second.getByTestId("login-email").waitFor({ state: "visible" });
        await page.waitForTimeout(SETTLE_MS);
        expect(await deviceDrafts(page), `${rig.engine}: 둘째 로그아웃 뒤 두 탭이 모두 내려간 뒤 한 박자`).toEqual([]);
        expect(await page.evaluate((key) => localStorage.getItem(key), MARK_KEY), `${rig.engine}: 로그아웃마다 새 표지`).not.toBe(firstMark);
      } finally {
        await context.close();
      }
    }
  }, 600_000);

  it("보내는 중인 글을 두고 워크스페이스를 나간다: 그 요청이 로그아웃 뒤에 실패해도 0건", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page, heldPosts } = await openApp(rig, { holdPosts: true });
      try {
        await openChannel(page, CH1);
        await typeInComposer(page, "날아가는 글");
        await page.keyboard.press("Enter");
        await expect.poll(() => heldPosts.length, { ...PATIENT, message: `${rig.engine}: 보내기 요청이 나갔다` }).toBe(1);

        // 설정으로 가면 대화가 내려가며 결과를 모르는 글을 「못 보낸 글」로 남긴다(로그인한 동안의 정상 동작).
        await page.evaluate(() => {
          window.location.hash = "#/settings?section=profile";
        });
        await page.getByTestId("workspace-leave").click();
        expect((await deviceDrafts(page)).length, `${rig.engine}: 나가기 전 대조`).toBe(1);
        await page.getByTestId("workspace-leave-confirm").click();
        await page.getByTestId("login-email").waitFor({ state: "visible" });
        expect(await deviceDrafts(page), `${rig.engine}: 나간 직후`).toEqual([]);

        // 붙들어 둔 요청이 이제 실패한다: 늦게 도착한 실패가 지운 자리를 되살리면 안 된다.
        await answer(page, heldPosts, 500);
        await page.waitForTimeout(SETTLE_MS);
        expect(await deviceDrafts(page), `${rig.engine}: 늦은 실패 뒤 한 박자`).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 600_000);
  // (5)는 지킬 것(다른 사람이면 남지 않는다) 둘과 대조(같은 사람이면 남는다) 하나다. 시험을 가르고 엔진마다도 가른다: 한 시험이면 대조가 떨어질 때 지킬 것이
  // 한 번도 돌지 않는다(#8126, 클라우드에서 밤마다 그랬다).
  it.each(ENGINES)("%s: 다른 사람이 같은 탭에 들어온 뒤에 끝난 앞 사람의 보내기는 남지 않는다", async (engine) => {
    // 실패하는 세 가지 모양: 날아가던 첫째, 줄 서 있던 둘째 · 셋째.
    const { context, page, heldPosts } = await openApp(rigOf(engine), { holdPosts: true });
    try {
      await openChannel(page, CH1);
      for (const body of ["앞 사람의 글 하나", "앞 사람의 글 둘", "앞 사람의 글 셋"]) {
        await typeInComposer(page, body);
        await page.keyboard.press("Enter");
      }
      // #6804: 한 대화에 한 줄 - 앞 글이 끝나기 전에는 뒤 글의 요청이 나가지 않는다(셋 중 하나만 날아가는 중).
      await expect.poll(() => heldPosts.length, { ...PATIENT, message: "보내기 셋 중 첫 요청" }).toBe(1);
      const sentAt = Date.now();
      await logoutFromProfileMenu(page);
      await page.getByTestId("login-email").waitFor({ state: "visible" });
      await signIn(page, "seoyeon");
      await answer(page, heldPosts, 500);
      await page.waitForTimeout(Math.max(SETTLE_MS, PAST_REQUEST_TIMEOUT_MS - (Date.now() - sentAt)));
      // 로그아웃과 함께 앞 사람의 보내기 줄은 멈췄다: 줄 서 있던 둘째 · 셋째도, 첫째의 다시 보내기도 나가지 않는다.
      expect(heldPosts, "로그아웃 뒤 앞 사람의 요청").toEqual([]);
      expect(await deviceDrafts(page), "다른 사람이 들어온 뒤 늦은 실패").toEqual([]);
      expect(await keysHolding(page, "앞 사람의 글"), "앞 사람의 글").toEqual([]);
    } finally {
      await context.close();
    }
  }, 300_000);

  it.each(ENGINES)("%s: 둘째 탭이 보내던 중 첫 탭에서 로그아웃하고 둘째 탭에 다른 사람이 들어온 뒤 실패해도 남지 않는다", async (engine) => {
    const { context, page, heldPosts } = await openApp(rigOf(engine), { holdPosts: true });
    try {
      await openChannel(page, CH1);
      const second = await context.newPage();
      await second.addInitScript({ content: FAKE_SOCKET + COUNT_SENDING });
      await second.goto(page.url(), { waitUntil: "domcontentloaded" });
      await second.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 120_000 });
      await openChannel(second, CH2);
      await typeInComposer(second, "둘째 탭에서 보내던 글");
      await second.keyboard.press("Enter");
      await expect.poll(() => heldPosts.length, { ...PATIENT, message: "둘째 탭 보내기" }).toBe(1);
      await logoutFromProfileMenu(page);
      await second.getByTestId("login-email").waitFor({ state: "visible" });
      await signIn(second, "seoyeon");
      await answer(second, heldPosts, 500);
      await second.waitForTimeout(SETTLE_MS);
      expect(await deviceDrafts(second), "둘째 탭에서 다른 사람이 들어온 뒤 실패").toEqual([]);
    } finally {
      await context.close();
    }
  }, 300_000);

  // 대조: 같은 사람이 다시 들어오면 쓰기는 다시 열린다 - 그 사람이 새로 보낸 글이 거절되면 「못 보낸 글」 1건이고, 그 대화를 다시 열면 실패 행이
  // 보인다. #6804: 로그아웃 전에 날아가던 요청은 세션의 보내기 줄이 로그아웃과 함께 멈춰 늦은 답을 버린다(로그아웃이 지운 글을 되살리지 않는다).
  it.each(ENGINES)("%s: 같은 사람이 다시 들어와 새로 보낸 글이 거절되면 평소처럼 남는다", async (engine) => {
    const { context, page, heldPosts } = await openApp(rigOf(engine), { holdPosts: true });
    try {
      await openChannel(page, CH1);
      await typeInComposer(page, "같은 사람의 글");
      await page.keyboard.press("Enter");
      await expect.poll(() => heldPosts.length, { ...PATIENT, message: "같은 사람 보내기" }).toBe(1);
      await logoutFromProfileMenu(page);
      await page.getByTestId("login-email").waitFor({ state: "visible" });
      await signIn(page, "dohyeon");
      await answer(page, heldPosts, 500);
      await page.waitForTimeout(SETTLE_MS);
      expect((await deviceDrafts(page)).length, "로그아웃 전 요청의 늦은 실패").toBe(0);
      await openChannel(page, CH1);
      await typeInComposer(page, "같은 사람의 글");
      await page.keyboard.press("Enter");
      await expect.poll(() => heldPosts.length, { ...PATIENT, message: "다시 들어온 뒤 보내기" }).toBe(1);
      await answer(page, heldPosts, 400);
      await expect.poll(async () => (await deviceDrafts(page)).length, { ...PATIENT, message: "같은 사람이 다시 들어온 뒤 실패" }).toBe(1);
      await openChannel(page, CH2);
      await openChannel(page, CH1);
      // 떠났다가 곧바로 돌아온다. 여기서 대화가 통째로 무너져 행이 끝내 서지 않는 때가 있었다(#8126, WebKit — `Timeline.shrinkBeforeMeasure.test.tsx`).
      await expect.poll(() => page.getByText("같은 사람의 글").count(), { ...PATIENT, message: "실패 행" }).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 300_000);

  it("토큰 만료로 나간 뒤: 같은 사람이 다시 들어오면 초안이 그대로, 다른 사람이 들어오면 입력창이 비고 저장소에도 남지 않는다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page, server } = await openApp(rig);
      try {
        /** 만료: 서버가 이 세션을 받지 않는다 → 새로 고침의 복원이 거절돼 로그인 화면으로 간다(로그아웃을 거치지 않는다). */
        const expire = async () => {
          server.expire = true;
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.getByTestId("login-email").waitFor({ state: "visible", timeout: 120_000 });
        };
        await openChannel(page, CH1);
        await typeInComposer(page, "만료 전에 쓰던 글");
        await expire();
        expect(await readDraftText(page, CH1), `${rig.engine}: 대조 — 만료는 초안을 남긴다`).toBe("만료 전에 쓰던 글");

        await signIn(page, "dohyeon");
        await openChannel(page, CH1);
        expect(await composer(page).inputValue(), `${rig.engine}: 같은 사람이 다시 들어온 입력창`).toBe("만료 전에 쓰던 글");

        await expire();
        await signIn(page, "seoyeon");
        await openChannel(page, CH1);
        expect(await composer(page).inputValue(), `${rig.engine}: 다른 사람의 입력창`).toBe("");
        expect(await keysHolding(page, "만료 전에 쓰던 글"), `${rig.engine}: 다른 사람이 들어온 뒤 저장소`).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 600_000);

  it("올리던 첨부는 로그아웃 뒤 다음 사람의 같은 대화에 보이지 않는다", async () => {
    if (rigs.length === 0) return;
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    for (const rig of rigs) {
      const { context, page } = await openApp(rig);
      try {
        await openChannel(page, CH1);
        await page.locator('input[type="file"]').first().setInputFiles({ name: "앞-사람-첨부.png", mimeType: "image/png", buffer: png });
        const chip = page.locator('[data-testid="attachment-chip-name"][title="앞-사람-첨부.png"]');
        await expect.poll(() => chip.count(), { ...PATIENT, message: `${rig.engine}: 대조 — 칩` }).toBe(1);
        await logoutFromProfileMenu(page);
        await page.getByTestId("login-email").waitFor({ state: "visible" });
        await signIn(page, "seoyeon");
        await openChannel(page, CH1);
        await page.waitForTimeout(SETTLE_MS);
        expect(await chip.count(), `${rig.engine}: 다음 사람의 같은 대화에 앞 사람의 첨부`).toBe(0);
        expect(await page.getByTestId("attachment-chip-name").count(), `${rig.engine}: 다음 사람의 첨부 칩`).toBe(0);
      } finally {
        await context.close();
      }
    }
  }, 600_000);

  it("닫힘 표지를 쓰지 못해도 로그아웃한 탭은 닫히고, 저장소가 가득 찬 첫 로그아웃에도 표지가 바뀐다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      // 표지 쓰기만 실패한다: 이 탭은 그래도 닫혀 있다.
      {
        const { context, page } = await openApp(rig);
        try {
          await openChannel(page, CH1);
          await typeInComposer(page, "쓰다 만 초안");
          await page.evaluate((key) => {
            const original = Storage.prototype.setItem;
            Storage.prototype.setItem = function (name: string, value: string) {
              if (name === key) throw new DOMException("막힌 저장소", "QuotaExceededError");
              original.call(this, name, value);
            };
          }, MARK_KEY);
          await logoutFromProfileMenu(page);
          await page.getByTestId("login-email").waitFor({ state: "visible" });
          await page.waitForTimeout(SETTLE_MS);
          expect(await page.evaluate((key) => localStorage.getItem(key), MARK_KEY), `${rig.engine}: 대조 — 표지를 못 씀`).toBeNull();
          expect(await deviceDrafts(page), `${rig.engine}: 표지를 못 쓴 로그아웃`).toEqual([]);
        } finally {
          await context.close();
        }
      }
      // 저장소가 가득 찬 이 기기의 첫 로그아웃: 초안을 지운 자리에 표지가 들어간다.
      {
        const { context, page } = await openApp(rig);
        try {
          await openChannel(page, CH1);
          await typeInComposer(page, `가득 찬 저장소의 초안 ${"가".repeat(60)}`);
          const markBefore = await page.evaluate((key) => localStorage.getItem(key), MARK_KEY);
          const full = await page.evaluate(() => {
            let chunk = "x".repeat(256 * 1024);
            let i = 0;
            while (chunk.length >= 1) {
              try {
                localStorage.setItem(`fixture.fill.${i}`, chunk);
                i += 1;
              } catch {
                chunk = chunk.slice(0, Math.floor(chunk.length / 2));
              }
            }
            try {
              localStorage.setItem("fixture.canary", "x".repeat(80));
              return false;
            } catch {
              return true;
            }
          });
          expect(full, `${rig.engine}: 대조 — 저장소가 가득 참`).toBe(true);
          await logoutFromProfileMenu(page);
          await page.getByTestId("login-email").waitFor({ state: "visible" });
          await page.waitForTimeout(SETTLE_MS);
          expect(markBefore, `${rig.engine}: 대조 — 첫 로그아웃`).toBeNull();
          expect(await page.evaluate((key) => localStorage.getItem(key), MARK_KEY), `${rig.engine}: 가득 찬 첫 로그아웃의 표지`).not.toBeNull();
          expect(await deviceDrafts(page), `${rig.engine}: 가득 찬 첫 로그아웃`).toEqual([]);
        } finally {
          await context.close();
        }
      }
    }
  }, 600_000);
});
