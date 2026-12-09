import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #5913 — 실제 앱 경로(`App` → `AppShell` → `ChannelRoute` → `ChatShell` / `ChannelPreviewScreen`)에서
// 채널 목록 · 명단 응답이 늦게 와도 머리 오른쪽 단추의 x 좌표 이동이 0.5px 이하임을 프레임 단위로 잰다.
//
// 훅(`useChannels` · `useDirectory` · `useHuddle`)은 목으로 바꾸지 않는다. 네트워크 답(`/v1/**`)과
// WebSocket 만 고정 응답으로 두고, 번들 Chromium · WebKit(1280폭)에서 매 animation frame 의
// `getBoundingClientRect().left` 를 기록해 검증한다:
//   1. `/` 콜드 진입(채널 목록 지연): 목록 도착 전 `open-terminal-dock` 이 예약된 오른쪽 묶음 옆에 서고,
//      목록 도착 뒤 첫 채널(공개 채널)의 실제 단추(고정 · 멤버 수 · 허들 · ⋮)가 들어설 때 이동 <= 0.5px.
//   2. `/c/:id` 공개 채널 콜드 진입(채널 목록 + 명단 지연): 목록 전 골격(`ChannelPreviewScreen`) → 목록 뒤
//      `ChatShell` 마운트 → 명단 도착(`loading` → `ready`) 전 과정에서 머리 단추 이동 <= 0.5px.
//   3. `/c/:id` 1:1 DM 콜드 진입(채널 목록 + 명단 지연): 목록 전 골격 → 목록 뒤 `ChatShell` 마운트 →
//      명단 도착 전 과정에서 머리 단추 이동 <= 0.5px.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const HOST_ID = "00000000-0000-7000-8000-000000000199";
const CH_ID = "00000000-0000-7000-8000-000000000201";
const DM_ID = "00000000-0000-7000-8000-000000000202";
const MSG1 = "0199dddd-0000-7000-8000-000000000001";
const AT = 1_785_238_400_000;
const MAX_SHIFT_PX = 0.5;

const channelsFixture = [
  { id: CH_ID, workspaceId: WS, kind: "public", name: "general", muted: false },
  {
    id: DM_ID,
    workspaceId: WS,
    kind: "dm",
    muted: false,
    memberIds: [ME, PEER],
  },
];

const rosterFixture = [
  {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "owner",
    displayName: "한지후",
    handle: "jihu",
    channelCount: 2,
    channelIds: [CH_ID, DM_ID],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
  {
    id: PEER,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "member",
    displayName: "이서연",
    handle: "seoyeon",
    channelCount: 2,
    channelIds: [CH_ID, DM_ID],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
];

const workHostsFixture = [
  {
    id: HOST_ID,
    workspaceId: WS,
    scope: "workspace",
    ownerMemberId: ME,
    type: "daemon",
    displayName: "fixture-host",
    capabilities: {},
    lastSeenAtMs: AT,
    createdAtMs: AT,
    online: true,
  },
];

const readStatesFixture = [
  {
    channel_id: CH_ID,
    last_read_seq: 1,
    latest_seq: 1,
    unread_count: 0,
    mention_count: 0,
    marked_unread_before_seq: null,
    latest_readable_seq: 1,
    closed_at_seq: null,
    history_from_seq: null,
  },
  {
    channel_id: DM_ID,
    last_read_seq: 1,
    latest_seq: 1,
    unread_count: 0,
    mention_count: 0,
    marked_unread_before_seq: null,
    latest_readable_seq: 1,
    closed_at_seq: null,
    history_from_seq: null,
  },
];

interface ControlBox {
  left: number;
  width: number;
}

type FrameSample = Record<string, ControlBox>;

interface HeaderTrackHandle {
  start: () => void;
  stop: () => FrameSample[];
  snapshot: () => FrameSample[];
}

interface Deferred {
  promise: Promise<void>;
  release: () => void;
}

function deferred(): Deferred {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-header-slot-vite-"));
  vite = await createServer({
    cacheDir,
    logLevel: "error",
    appType: "spa",
    server: { middlewareMode: true, hmr: false },
  });
  const server = createHttpServer(vite.middlewares);
  http = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  origin = `http://127.0.0.1:${address.port}`;
  const playwright = await import("playwright");
  for (const engine of ENGINES) {
    rigs.push({ engine, browser: await playwright[engine].launch({ headless: true }) });
  }
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
  await vite?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
}, 30_000);

const FAKE_SOCKET = `
(() => {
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
        if (command.subscribe) {
          return {
            id: command.id,
            subscribe: { recoverable: true, positioned: true, recovered: true, epoch: "fixture", offset: 0 },
          };
        }
        if (command.unsubscribe) return { id: command.id, unsubscribe: {} };
        return { id: command.id };
      });
      queueMicrotask(() => {
        if (this.onmessage) {
          this.onmessage(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\\n") }));
        }
      });
    }
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose(new CloseEvent("close", { code: 1000 }));
    }
  }
  FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
  window.WebSocket = FakeSocket;
})();
`;

const FRAME_TRACKER_SCRIPT = `
(() => {
  const IDS = [
    "open-terminal-dock",
    "open-pin-list",
    "open-pin-list-slot",
    "channel-member-count",
    "channel-member-count-slot",
    "huddle-loading",
    "huddle-start",
    "huddle-control-slot",
    "channel-title-menu",
    "channel-title-menu-slot",
  ];
  const frames = [];
  let active = false;
  let rafId = 0;
  const tick = () => {
    if (!active) return;
    const snap = {};
    for (const id of IDS) {
      const el = document.querySelector('[data-testid="' + id + '"]');
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      snap[id] = {
        left: Math.round(r.left * 100) / 100,
        width: Math.round(r.width * 100) / 100,
      };
    }
    frames.push(snap);
    rafId = window.requestAnimationFrame(tick);
  };
  window.__headerTrack = {
    start() {
      frames.length = 0;
      active = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(tick);
    },
    stop() {
      active = false;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      return frames.slice();
    },
    snapshot() {
      return frames.slice();
    },
  };
})();
`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

interface NetworkGates {
  channels: Deferred | null;
  roster: Deferred | null;
  workHostsAnswered: number;
}

async function setupContext(rig: Rig): Promise<{ context: BrowserContext; gates: NetworkGates }> {
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: "ko-KR",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const gates: NetworkGates = { channels: null, roster: null, workHostsAnswered: 0 };

  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path === "/v1/auth/login") {
      return json(route, {
        accessToken: "fixture",
        refreshToken: "fixture",
        member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
        realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
      });
    }
    if (path === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (path === "/v1/auth/realtime-token") {
      return json(route, {
        token: "fixture",
        tokenType: "Bearer",
        expiresAtMs: Date.now() + 600_000,
        ttlSeconds: 60,
        workspaceId: WS,
        memberId: ME,
      });
    }
    if (path.endsWith("/channels")) {
      const gate = gates.channels;
      if (gate) await gate.promise;
      return json(route, { channels: channelsFixture });
    }
    if (path.endsWith("/roster")) {
      const gate = gates.roster;
      if (gate) await gate.promise;
      return json(route, { members: rosterFixture });
    }
    if (path.endsWith("/read-state")) return json(route, { read_states: readStatesFixture });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) {
      gates.workHostsAnswered += 1;
      return json(route, { workHosts: workHostsFixture });
    }
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith(`/workspaces/${WS}`)) {
      return json(route, {
        workspace: {
          id: WS,
          slug: "saebyeok",
          name: "새벽팀",
          updatedAtMs: AT,
          roleLabels: {},
          welcomeAgentMemberId: null,
          welcomePrompt: "",
          subscriptionAgentsEnabled: false,
        },
      });
    }
    if (method === "GET" && path.endsWith("/messages")) {
      if (url.searchParams.has("after")) return json(route, { messages: [] });
      const chMatch = /\/channels\/([^/]+)\/messages$/.exec(path);
      const chId = chMatch?.[1] ?? CH_ID;
      return json(route, {
        messages: [
          {
            id: MSG1,
            channelId: chId,
            seq: 1,
            hlcTs: AT,
            hlcCount: 0,
            authorMemberId: ME,
            type: "text",
            body: "첫 글이에요.",
            state: "sent",
            createdAtMs: AT,
          },
        ],
      });
    }
    if (method === "GET" && path.endsWith("/reactions")) return json(route, {});
    if (method === "GET" && path.endsWith("/pins")) return json(route, { pins: [] });
    return json(route, {});
  });

  return { context, gates };
}

async function preparePage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript({ content: FRAME_TRACKER_SCRIPT });
  await page.addInitScript((server: string) => {
    try {
      localStorage.setItem("momo.web.server.v1", server);
    } catch {
      /* ignore */
    }
  }, origin);
  return page;
}

async function waitFrames(page: Page, count: number): Promise<void> {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let left = n;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve();
          else window.requestAnimationFrame(step);
        };
        window.requestAnimationFrame(step);
      }),
    count
  );
}

function measureTrack(
  frames: FrameSample[],
  keys: readonly string[]
): { count: number; min: number; max: number; shift: number } {
  const xs: number[] = [];
  for (const frame of frames) {
    for (const key of keys) {
      const box = frame[key];
      if (box) {
        xs.push(box.left);
        break;
      }
    }
  }
  if (xs.length === 0) return { count: 0, min: Number.NaN, max: Number.NaN, shift: Number.NaN };
  const min = Math.min(...xs);
  const max = Math.max(...xs);
  return { count: xs.length, min, max, shift: Math.round((max - min) * 100) / 100 };
}

describe.skipIf(ENGINES.length === 0)(
  "실제 진입 경로(`/`, `/c/:id`)에서 채널 목록 · 명단이 늦게 와도 머리 오른쪽 단추 이동은 0.5px 이하다 (#5913)",
  () => {
    it("두 엔진(Chromium · WebKit, 1280폭)에서 `/` · `/c/:id`(공개 채널 · 1:1 DM) 프레임 단위 x 이동을 잰다", async () => {
      const summary: string[] = [];

      for (const rig of rigs) {
        const { context, gates } = await setupContext(rig);
        try {
          // 1) `/` 콜드 진입: 로그인 직후 `/channels` 응답을 늦춰 로딩 프레임 → 도착 뒤 프레임을 연속 기록한다.
          const indexPage = await preparePage(context);
          try {
            await indexPage.goto(origin, { waitUntil: "domcontentloaded" });
            await indexPage
              .locator('[data-testid="onboarding-welcome"], [data-testid="onboarding-sign-in"], [data-testid="onboarding-join"]')
              .first()
              .waitFor({ state: "visible", timeout: 60_000 });
            const welcome = indexPage.getByTestId("onboarding-welcome");
            if (await welcome.isVisible()) await indexPage.getByTestId("connect-entry-submit").click();
            await indexPage.getByTestId("login-email").fill("jihu@example.test");
            await indexPage.getByTestId("login-password").fill("fixture-only");

            gates.channels = deferred();
            await indexPage.evaluate(() => {
              (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
            });
            await indexPage.getByTestId("login-submit").click();

            // 채널 목록이 오기 전에 터미널 도크 단추가 실제로 선 프레임을 충분히 확보한다.
            await indexPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
            await indexPage.waitForFunction(() => {
              const snaps = (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.snapshot();
              return snaps.filter((f) => Boolean(f["open-terminal-dock"]) && !f["channel-title-menu"]).length >= 4;
            });

            // 채널 목록 응답을 풀어 첫 채널(공개 채널)이 정해지는 전환 프레임을 그대로 기록한다.
            gates.channels.release();
            gates.channels = null;

            await indexPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
            await indexPage.getByTestId("huddle-start").waitFor({ state: "visible" });
            await indexPage.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
              state: "visible",
            });
            await waitFrames(indexPage, 6);

            const indexFrames = await indexPage.evaluate(() =>
              (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
            );

            const preFrames = indexFrames.filter((f) => Boolean(f["open-terminal-dock"]) && !f["channel-title-menu"]);
            const postFrames = indexFrames.filter(
              (f) =>
                Boolean(f["open-terminal-dock"]) &&
                Boolean(f["open-pin-list"]) &&
                Boolean(f["channel-member-count"]) &&
                Boolean(f["huddle-start"]) &&
                Boolean(f["channel-title-menu"])
            );
            expect(preFrames.length, `${rig.engine} / 목록 도착 전 프레임`).toBeGreaterThanOrEqual(4);
            expect(postFrames.length, `${rig.engine} / 목록 도착 뒤 프레임`).toBeGreaterThanOrEqual(4);

            const indexTracks = {
              terminal: measureTrack(indexFrames, ["open-terminal-dock"]),
              pin: measureTrack(indexFrames, ["open-pin-list-slot", "open-pin-list"]),
              members: measureTrack(indexFrames, ["channel-member-count-slot", "channel-member-count"]),
              huddle: measureTrack(indexFrames, ["huddle-control-slot", "huddle-loading", "huddle-start"]),
              menu: measureTrack(indexFrames, ["channel-title-menu-slot", "channel-title-menu"]),
            };
            for (const [name, stat] of Object.entries(indexTracks)) {
              expect(stat.count, `${rig.engine} / ${name} 측정 프레임 수`).toBeGreaterThanOrEqual(8);
              expect(
                stat.shift,
                `${rig.engine} / ${name} 이동: ${stat.min}→${stat.max} (${stat.shift}px)`
              ).toBeLessThanOrEqual(MAX_SHIFT_PX);
            }
            summary.push(
              `${rig.engine} /: terminal ${indexTracks.terminal.min}→${indexTracks.terminal.max} (Δ${indexTracks.terminal.shift}px), pin Δ${indexTracks.pin.shift}px, members Δ${indexTracks.members.shift}px, huddle Δ${indexTracks.huddle.shift}px, ⋮ Δ${indexTracks.menu.shift}px`
            );
          } finally {
            await indexPage.close();
          }

          // 2) `/c/:id` 공개 채널 콜드 진입: 채널 목록과 명단을 차례로 늦춰
          //    ChannelPreviewScreen(골격) → ChatShell(명단 loading) → 명단 ready 전 구간의 이동을 잰다.
          const channelPage = await preparePage(context);
          try {
            gates.channels = deferred();
            gates.roster = deferred();
            const beforeHosts = gates.workHostsAnswered;

            await channelPage.goto(`${origin}/#/c/${CH_ID}`, { waitUntil: "domcontentloaded" });
            await channelPage.evaluate(() => {
              (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
            });
            await channelPage.getByTestId("channel-preview-loading").waitFor({ state: "visible" });
            await waitFrames(channelPage, 4);
            // 온라인 호스트 답이 먼저 끝난 뒤 목록을 풀어 ChatShell 첫 프레임부터 터미널 단추가 함께 서게 한다.
            await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
            await waitFrames(channelPage, 2);

            gates.channels.release();
            gates.channels = null;

            await channelPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
            await channelPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
            await channelPage.locator('[data-testid="channel-member-count"][data-roster-status="loading"]').waitFor({
              state: "visible",
            });
            await waitFrames(channelPage, 4);

            gates.roster.release();
            gates.roster = null;

            await channelPage.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
              state: "visible",
            });
            await channelPage.getByTestId("huddle-start").waitFor({ state: "visible" });
            await waitFrames(channelPage, 6);

            const chFrames = await channelPage.evaluate(() =>
              (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
            );
            const chTracks = {
              terminal: measureTrack(chFrames, ["open-terminal-dock"]),
              pin: measureTrack(chFrames, ["open-pin-list"]),
              members: measureTrack(chFrames, ["channel-member-count"]),
              huddle: measureTrack(chFrames, ["huddle-loading", "huddle-start"]),
              menu: measureTrack(chFrames, ["channel-title-menu"]),
            };
            for (const [name, stat] of Object.entries(chTracks)) {
              expect(stat.count, `${rig.engine} /c/channel ${name} 측정 프레임 수`).toBeGreaterThanOrEqual(6);
              expect(
                stat.shift,
                `${rig.engine} /c/channel ${name} 이동: ${stat.min}→${stat.max} (${stat.shift}px)`
              ).toBeLessThanOrEqual(MAX_SHIFT_PX);
            }
            summary.push(
              `${rig.engine} /c/channel: terminal Δ${chTracks.terminal.shift}px, pin Δ${chTracks.pin.shift}px, members Δ${chTracks.members.shift}px, huddle Δ${chTracks.huddle.shift}px, ⋮ Δ${chTracks.menu.shift}px`
            );
          } finally {
            await channelPage.close();
          }

          // 3) `/c/:id` 1:1 DM 콜드 진입: 채널 목록과 명단을 차례로 늦춰 전 구간 이동 <= 0.5px.
          const dmPage = await preparePage(context);
          try {
            gates.channels = deferred();
            gates.roster = deferred();
            const beforeHosts = gates.workHostsAnswered;

            await dmPage.goto(`${origin}/#/c/${DM_ID}`, { waitUntil: "domcontentloaded" });
            await dmPage.evaluate(() => {
              (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
            });
            await dmPage.getByTestId("channel-preview-loading").waitFor({ state: "visible" });
            await waitFrames(dmPage, 4);
            await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
            await waitFrames(dmPage, 2);

            gates.channels.release();
            gates.channels = null;

            await dmPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
            await dmPage.getByTestId("open-pin-list").waitFor({ state: "visible" });
            await dmPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
            await waitFrames(dmPage, 4);

            gates.roster.release();
            gates.roster = null;

            await dmPage.getByTestId("dm-profile-trigger").waitFor({ state: "visible" });
            await dmPage.getByTestId("huddle-start").waitFor({ state: "visible" });
            await waitFrames(dmPage, 6);

            const dmFrames = await dmPage.evaluate(() =>
              (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
            );
            const dmTracks = {
              terminal: measureTrack(dmFrames, ["open-terminal-dock"]),
              pin: measureTrack(dmFrames, ["open-pin-list"]),
              huddle: measureTrack(dmFrames, ["huddle-loading", "huddle-start"]),
              menu: measureTrack(dmFrames, ["channel-title-menu"]),
            };
            for (const [name, stat] of Object.entries(dmTracks)) {
              expect(stat.count, `${rig.engine} /c/dm ${name} 측정 프레임 수`).toBeGreaterThanOrEqual(6);
              expect(
                stat.shift,
                `${rig.engine} /c/dm ${name} 이동: ${stat.min}→${stat.max} (${stat.shift}px)`
              ).toBeLessThanOrEqual(MAX_SHIFT_PX);
            }
            summary.push(
              `${rig.engine} /c/dm: terminal Δ${dmTracks.terminal.shift}px, pin Δ${dmTracks.pin.shift}px, huddle Δ${dmTracks.huddle.shift}px, ⋮ Δ${dmTracks.menu.shift}px`
            );
          } finally {
            await dmPage.close();
          }
        } finally {
          gates.channels?.release();
          gates.roster?.release();
          await context.close();
        }
      }

      console.info(`[#5913 머리 단추 프레임 이동 실측]\n${summary.join("\n")}`);
    }, 180_000);
  }
);
