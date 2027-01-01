import { aiConsentOff } from "@momo/core/testkit";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pressEscapeWhenReady, waitForFocusSettle } from "@/testing/pressEscapeWhenReady";
import { waitForScrollSettle } from "@/testing/waitForSettle";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import {
  ENGINES,
  type EngineName,
} from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser } from "@/testing/browserRig";

// =============================================================================
// 허들 참가자 판 (#2765, 시안 19 U3) — 실제 엔진에서 앱 전체를 띄워 판의 자리 · 닫힘 · 초점 · 말하는 중 표시 · 연결 수를 잰다.
//
// 통화 서버는 없다: huddle-gate 모드의 가짜 방(window.__huddleGateRoom)이 연결 수를 세고, 시험이 「말하는 사람」 목록을 밀어 넣는다.
// 서버 REST는 고정 응답이고 실시간은 가짜 소켓이다. 실제 소리 · 실제 LiveKit 이벤트는 runtime-unverified.
//
//   (1) 줄의 펼치기 단추가 판을 연다: 폭 320, 줄 위, 다른 채널을 보는 중에도 열린다. Esc로 닫으면 초점이 연 단추로 돌아오고, 바깥을 누르면 닫히며 누른 자리가 초점을 가져간다.
//   (2) 두 사람이 번갈아 말하면 「말하는 중」이 따라가고, 무음 유예 뒤에야 꺼진다. 마이크 꺼짐은 글자로 나온다.
//   (3) 펼치기 · 접기를 되풀이해도 통화 연결은 하나다.
//   (4) 15명이어도 판이 화면을 넘지 않고 목록이 판 안에서 키보드로 끝까지 스크롤된다.
//
// 사보타주: HuddleBar.tsx 의 PopoverTrigger 를 걷으면 (1)이, huddlePeers.ts 의 SPEAKING_HOLD_MS 를 0 으로 하면 (2)의 「무음 직후에도 켜짐」이,
// 판 목록의 overflow-y-auto 나 tabIndex={0} 을 걷으면 (4)가 붉다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const CH_A = "00000000-0000-7000-8000-000000000201";
const CH_B = "00000000-0000-7000-8000-000000000202";
const HUDDLE = "00000000-0000-7000-8000-000000000643";
const ME = "019f94e3-7a10-79cd-9dee-208f47edd9a8";
const ENGINE_NAMES = ENGINES;

const others = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    const n = String(index + 1).padStart(3, "0");
    return {
      id: "019f9a01-0000-7000-8000-000000000" + n,
      displayName: "참가자" + (index + 1),
      handle: "peer" + (index + 1),
    };
  });

type Rig = { engine: EngineName; browser: Browser };
type Fixture = { context: BrowserContext; page: Page };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINE_NAMES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-huddle-panel-vite-"));
  vite = await createServer({
    cacheDir,
    logLevel: "error",
    appType: "spa",
    mode: "huddle-gate",
    server: { middlewareMode: true, hmr: false },
  });
  const server = createHttpServer(vite.middlewares);
  http = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("브라우저 시험 포트가 없어요");
  origin = "http://127.0.0.1:" + address.port;
  console.info("huddle panel: real engines = " + ENGINE_NAMES.join(", "));
  for (const engine of ENGINE_NAMES)
    rigs.push({
      engine,
      browser: await acquireBrowser(engine),
    });
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await new Promise<void>((resolve) =>
    http ? http.close(() => resolve()) : resolve(),
  );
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

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

async function openApp(rig: Rig, peerCount: number): Promise<Fixture> {
  const peers = others(peerCount);
  const channels = [
    { id: CH_A, workspaceId: WS, kind: "public", name: "디자인", muted: false },
    { id: CH_B, workspaceId: WS, kind: "public", name: "배포", muted: false },
  ];
  const member = (id: string, displayName: string, handle: string) => ({
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "member",
    displayName,
    handle,
    channelCount: 2,
    channelIds: [CH_A, CH_B],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  });
  const roster = [
    member(ME, "한지우", "jiwoo"),
    ...peers.map((p) => member(p.id, p.displayName, p.handle)),
  ];
  const part = (id: string, displayName: string) => ({
    memberId: id,
    displayName,
    joinedAtMs: Date.now() - 700_000,
  });
  let active: Record<string, unknown> | null = null;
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
      return json(route, {
        accessToken: "fixture",
        refreshToken: "fixture",
        member: {
          id: ME,
          workspaceId: WS,
          kind: "human",
          displayName: "한지우",
          handle: "jiwoo",
        },
        realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
      });
    }
    if (path === "/v1/auth/refresh")
      return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (path === "/v1/auth/realtime-token")
      return json(route, {
        token: "fixture",
        tokenType: "Bearer",
        expiresAtMs: Date.now() + 600_000,
        ttlSeconds: 60,
        workspaceId: WS,
        memberId: ME,
      });
    if (path.endsWith("/channels")) return json(route, { channels });
    const consent = aiConsentOff(path, request.method());
    if (consent) return json(route, consent);
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/huddles/active"))
      return json(route, { huddle: path.includes(CH_A) ? active : null });
    if (
      request.method() === "POST" &&
      path.endsWith("/channels/" + CH_A + "/huddles")
    ) {
      active = {
        id: HUDDLE,
        workspaceId: WS,
        channelId: CH_A,
        startedBy: ME,
        startedAtMs: Date.now() - 754_000,
        endedAtMs: null,
        participants: peers.map((p) => part(p.id, p.displayName)),
      };
      return json(route, { huddle: active });
    }
    if (path.endsWith("/huddles/" + HUDDLE + "/join")) {
      const huddle = {
        ...(active as object),
        participants: [
          ...(active as { participants: unknown[] }).participants,
          part(ME, "한지우"),
        ],
      };
      active = huddle;
      return json(route, {
        huddle,
        livekitUrl: "wss://livekit.fake.invalid",
        token: "t",
        expiresAtMs: Date.now() + 60_000,
        ttlSeconds: 60,
      });
    }
    if (path.endsWith("/huddles/" + HUDDLE + "/leave"))
      return json(route, { huddle: active, ended: false });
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
        sessionStorage.setItem("fixture.seeded", "1");
      }
    } catch {
      /* 저장소가 없으면 첫 화면부터 간다. */
    }
  }, origin);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page
    .locator(
      '[data-testid="onboarding-welcome"], [data-testid="onboarding-sign-in"], [data-testid="onboarding-join"]',
    )
    .first()
    .waitFor({ state: "visible", timeout: 120_000 });
  if (await page.getByTestId("onboarding-welcome").isVisible())
    await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill("jiwoo@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();
  await page
    .getByTestId("workspace-current")
    .waitFor({ state: "attached", timeout: 120_000 });
  await go(page, CH_A);
  await page.getByTestId("huddle-start").click();
  await page.waitForFunction(
    () =>
      document
        .querySelector("[data-testid='huddle-bar']")
        ?.getAttribute("data-state") === "joined",
  );
  return { context, page };
}

async function go(page: Page, channelId: string): Promise<void> {
  await page.evaluate((id) => {
    window.location.hash = "#/c/" + id;
  }, channelId);
  await page.waitForTimeout(300);
}

const panel = (page: Page) => page.getByTestId("huddle-panel-surface");
const expand = (page: Page) => page.getByTestId("huddle-bar-expand");

function pushPeers(
  page: Page,
  peers: { identity: string; speaking: boolean; micOn: boolean }[],
): Promise<void> {
  return page.evaluate((list) => {
    (
      window as unknown as {
        __huddleGateRoom: { emitPeers: (p: unknown) => void };
      }
    ).__huddleGateRoom.emitPeers(list);
  }, peers);
}

const speakingIds = (page: Page) =>
  page.evaluate(() =>
    Array.from(
      document.querySelectorAll(
        "[data-testid='huddle-panel-peer'][data-speaking]",
      ),
    ).map((el) => el.getAttribute("data-member-id")),
  );

describe("허들 참가자 판 (실제 엔진)", () => {
  it("(1) 줄 위로 폭 320의 판이 열리고, Esc로 닫으면 초점이 단추로 돌아오고 바깥을 누르면 닫힌다 — 다른 채널을 보는 중에도", async () => {
    for (const rig of rigs) {
      const { context, page } = await openApp(rig, 3);
      try {
        await go(page, CH_B);
        await expand(page).click();
        await panel(page).waitFor({ state: "visible" });
        const box = await panel(page).boundingBox();
        const bar = await page.getByTestId("huddle-bar").boundingBox();
        expect(box?.width, rig.engine).toBe(320);
        expect(
          (box?.y ?? 0) + (box?.height ?? 0),
          rig.engine,
        ).toBeLessThanOrEqual((bar?.y ?? 0) + 0.5);
        expect(
          await page.getByTestId("huddle-panel-peer").count(),
          rig.engine,
        ).toBe(4);
        await pressEscapeWhenReady(page);
        await panel(page).waitFor({ state: "detached" });
        // 판이 내려간 뒤 연 단추로 초점을 돌려주는 일은 한 틱 늦다(Radix 닫힘 자동 초점).
        await waitForFocusSettle(page);
        expect(
          await page.evaluate(() =>
            document.activeElement?.getAttribute("data-testid"),
          ),
          rig.engine,
        ).toBe("huddle-bar-expand");
        await expand(page).click();
        await panel(page).waitFor({ state: "visible" });
        await page.mouse.click(700, 120);
        await panel(page).waitFor({ state: "detached" });
        // 바깥을 눌러 닫을 때는 누른 자리가 초점을 가져간다(Radix 규약: 초점을 되가져오지 않는다). 판 안에 남지만 않으면 된다.
        expect(
          await page.evaluate(
            () =>
              document.activeElement?.closest(
                "[data-testid='huddle-panel-surface']",
              ) ?? null,
          ),
          rig.engine,
        ).toBe(null);
      } finally {
        await context.close();
      }
    }
  }, 240_000);

  it("(2) 두 사람이 번갈아 말하면 말하는 중이 따라가고, 무음 유예 뒤에야 꺼진다 · 마이크 꺼짐은 글자로", async () => {
    for (const rig of rigs) {
      const { context, page } = await openApp(rig, 3);
      try {
        const [a, b] = others(3);
        await expand(page).click();
        await panel(page).waitFor({ state: "visible" });
        const idA = a!.id;
        const idB = b!.id;
        await pushPeers(page, [
          { identity: idA, speaking: true, micOn: true },
          { identity: idB, speaking: false, micOn: false },
        ]);
        await page.waitForFunction(
          () =>
            document.querySelectorAll(
              "[data-testid='huddle-panel-peer'][data-speaking]",
            ).length === 1,
        );
        expect(await speakingIds(page), rig.engine).toEqual([idA]);
        expect(
          await page.getByTestId("huddle-panel-speaking").textContent(),
          rig.engine,
        ).toBe("말하는 중");
        expect(
          (
            await page.getByTestId("huddle-panel-mic-off").textContent()
          )?.trim(),
          rig.engine,
        ).toBe("마이크 꺼짐");
        await pushPeers(page, [
          { identity: idA, speaking: false, micOn: true },
          { identity: idB, speaking: true, micOn: true },
        ]);
        await page.waitForTimeout(150);
        // 앞 사람은 무음이 이어지는 600ms 동안 아직 켜져 있다(깜빡임 방지).
        expect((await speakingIds(page)).sort(), rig.engine).toEqual(
          [idA, idB].sort(),
        );
        await page.waitForFunction(
          () =>
            document.querySelectorAll(
              "[data-testid='huddle-panel-peer'][data-speaking]",
            ).length === 1,
          null,
          { timeout: 3000 },
        );
        expect(await speakingIds(page), rig.engine).toEqual([idB]);
      } finally {
        await context.close();
      }
    }
  }, 240_000);

  it("(3) 펼치기 · 접기를 되풀이해도 통화 연결은 하나다", async () => {
    for (const rig of rigs) {
      const { context, page } = await openApp(rig, 3);
      try {
        for (let i = 0; i < 5; i += 1) {
          await expand(page).click();
          await panel(page).waitFor({ state: "visible" });
          await pressEscapeWhenReady(page);
          await panel(page).waitFor({ state: "detached" });
        }
        const room = await page.evaluate(
          () =>
            (
              window as unknown as {
                __huddleGateRoom: { connects: number; disconnects: number };
              }
            ).__huddleGateRoom,
        );
        expect(room.connects, rig.engine).toBe(1);
        expect(room.disconnects, rig.engine).toBe(0);
      } finally {
        await context.close();
      }
    }
  }, 240_000);

  it("(4) 15명이어도 판이 화면을 넘지 않고 목록이 판 안에서 키보드로 끝까지 스크롤된다", async () => {
    for (const rig of rigs) {
      const { context, page } = await openApp(rig, 14);
      try {
        await page.setViewportSize({ width: 1280, height: 600 });
        await expand(page).click();
        await panel(page).waitFor({ state: "visible" });
        const list = page.getByTestId("huddle-panel-list");
        await list.focus();
        expect(
          await page.evaluate(
            () =>
              document.activeElement?.getAttribute("data-testid") ===
              "huddle-panel-list",
          ),
          rig.engine,
        ).toBe(true);
        const scrollState = () =>
          page.evaluate(() => {
            const el = document.querySelector(
              "[data-testid='huddle-panel-list']",
            )!;
            return {
              scrollTop: el.scrollTop,
              atEnd: el.scrollTop + el.clientHeight >= el.scrollHeight - 1,
            };
          });
        // 키보드만으로 끝까지 내린다: PageDown이 움직이면 끝까지 누르고, 모자라면 ArrowDown으로 마무리한다.
        for (let step = 0; step < 20; step += 1) {
          const before = await scrollState();
          if (before.atEnd) break;
          await page.keyboard.press("PageDown");
          await page.waitForTimeout(30);
          await waitForScrollSettle(page, "[data-testid='huddle-panel-list']");
          const after = await scrollState();
          if (after.scrollTop === before.scrollTop) break;
        }
        for (let step = 0; step < 40; step += 1) {
          const before = await scrollState();
          if (before.atEnd) break;
          await page.keyboard.press("ArrowDown");
          await page.waitForTimeout(20);
          await waitForScrollSettle(page, "[data-testid='huddle-panel-list']");
          const after = await scrollState();
          if (after.scrollTop === before.scrollTop) break;
        }
        // 키보드 스크롤은 몇 프레임에 걸쳐 끝난다. 멈춘 뒤에 잰다.
        await waitForScrollSettle(page, "[data-testid='huddle-panel-list']");
        const m = await page.evaluate(() => {
          const surface = document
            .querySelector("[data-testid='huddle-panel-surface']")!
            .getBoundingClientRect();
          const listEl = document.querySelector(
            "[data-testid='huddle-panel-list']",
          )!;
          const listBox = listEl.getBoundingClientRect();
          const last = listEl.lastElementChild!.getBoundingClientRect();
          return {
            top: surface.top,
            bottom: surface.bottom,
            vh: innerHeight,
            scrollTop: listEl.scrollTop,
            scrollable:
              listEl.scrollHeight > listEl.clientHeight &&
              ["auto", "scroll"].includes(getComputedStyle(listEl).overflowY),
            // 키보드로 끝까지 내리면 마지막 사람이 목록과 판 안에 들어온다(초점이나 스크롤이 없으면 판 밖으로 넘친다).
            lastInside:
              last.bottom <= listBox.bottom + 0.5 &&
              last.top >= listBox.top - 0.5 &&
              last.bottom <= surface.bottom + 0.5 &&
              last.top >= surface.top,
            rows: listEl.children.length,
          };
        });
        expect(m.rows, rig.engine).toBe(15);
        expect(m.top, rig.engine).toBeGreaterThanOrEqual(0);
        expect(m.bottom, rig.engine).toBeLessThanOrEqual(m.vh);
        expect(m.scrollable, rig.engine).toBe(true);
        expect(m.scrollTop, rig.engine).toBeGreaterThan(0);
        expect(m.lastInside, rig.engine).toBe(true);
      } finally {
        await context.close();
      }
    }
  }, 240_000);
});
