import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #5913 · #6644 — 실제 앱 경로(`App` → `AppShell` → `ChannelRoute` → `ChatShell` / `ChannelPreviewScreen`)에서
// 채널 목록 · 명단 · 고정 목록 · 허들 상태 응답이 늦게 와도 머리 오른쪽 단추의 x 좌표 이동이 0.5px 이하임을
// 프레임 단위로 잰다.
//
// 훅(`useChannels` · `useDirectory` · `useHuddle`)은 목으로 바꾸지 않는다. 네트워크 답(`/v1/**`)과
// WebSocket 만 고정 응답으로 두고, 번들 Chromium · WebKit(1280폭)에서 매 animation frame 의
// `getBoundingClientRect().left` 와 `width` 를 기록해 검증한다:
//   1. 멤버 13명 · 고정 2개 (`/` · `/c/:id`): 숫자 자리 수(0 → 두 자리, 0 → 한 자리)가 늦게 와도 이동 <= 0.5px.
//   2. 멤버 5명 · 고정 0개 (`/` · `/c/:id`): 한 자리 멤버 · 고정 0개에서도 이동 <= 0.5px.
//   3. 1:1 DM (`/` · `/c/:id`): 방 종류 기억으로 멤버 수 슬롯을 잡지 않아 이동 <= 0.5px.
//   4. 그룹 DM (`/` · `/c/:id`): 방 종류 기억으로 멤버 수 · ⋮ 슬롯을 잡지 않아 이동 <= 0.5px.
//   5. 허들 꺼짐 (`/` · `/c/:id`): 허들 미구성(503) 서버에서 허들 슬롯/로딩을 처음부터 잡지 않아 이동 <= 0.5px.
//   6. 빈 방(`/`): 방이 하나도 없을 때도 예약 슬롯 0개로 이동 <= 0.5px.
//   7. 세 자리 숫자(`128명 · 고정 100개`): 세 자리까지 폭이 0 → 한 자리 → 두 자리 → 세 자리와 같다(<= 0.5px).
//   8. 좁은 머리(390 · 320 · 사이드바가 열린 720, `channel-head < 29rem`): 채널 · 1:1 DM · 그룹 DM에서
//      숫자 응답을 늦췄다 풀어도 터미널 · 고정 · 멤버 · 허들 · ⋮의 왼쪽 가장자리 이동 <= 0.5px,
//      고정 · 멤버 단추 폭이 다른 아이콘 단추(34px)와 같고 숫자는 화면에 그리지 않으며 낭독 이름에 수가 남는다.
//      320폭 확인 창은 화면 가장자리에서 좌우 여백(>= 15px)을 지킨다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const PEER2 = "00000000-0000-7000-8000-000000000103";
const HOST_ID = "00000000-0000-7000-8000-000000000199";
const CH_ID = "00000000-0000-7000-8000-000000000201";
const DM_ID = "00000000-0000-7000-8000-000000000202";
const GROUP_DM_ID = "00000000-0000-7000-8000-000000000203";
const MSG1 = "0199dddd-0000-7000-8000-000000000001";
const AT = 1_785_238_400_000;
const MAX_SHIFT_PX = 0.5;

interface ChannelFixture {
  id: string;
  workspaceId: string;
  kind: "public" | "private" | "dm";
  name?: string;
  dmKey?: string;
  muted: boolean;
  memberIds?: string[];
}

const PUBLIC_CHANNEL: ChannelFixture = {
  id: CH_ID,
  workspaceId: WS,
  kind: "public",
  name: "release-2026-oncall-handover",
  muted: false,
};

const DM_ONE_TO_ONE: ChannelFixture = {
  id: DM_ID,
  workspaceId: WS,
  kind: "dm",
  muted: false,
  memberIds: [ME, PEER],
};

const DM_GROUP: ChannelFixture = {
  id: GROUP_DM_ID,
  workspaceId: WS,
  kind: "dm",
  dmKey: "group:design-sync",
  muted: false,
  memberIds: [ME, PEER, PEER2],
};

function makeRoster(count: number, channelIds: readonly string[]) {
  const base = [
    { id: ME, displayName: "한지후", handle: "jihu", role: "owner" },
    { id: PEER, displayName: "이서연", handle: "seoyeon", role: "member" },
    { id: PEER2, displayName: "김도현", handle: "dohyeon", role: "member" },
  ];
  return Array.from({ length: count }, (_, index) => {
    const preset = base[index];
    const id =
      preset?.id ??
      `00000000-0000-7000-8000-${String(index + 1000).padStart(12, "0")}`;
    return {
      id,
      workspaceId: WS,
      kind: "human",
      status: "active",
      role: preset?.role ?? "member",
      displayName: preset?.displayName ?? `팀원 ${index + 1}`,
      handle: preset?.handle ?? `member-${index + 1}`,
      channelCount: channelIds.length,
      channelIds: [...channelIds],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    };
  });
}

function makePins(channelId: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    messageId: `0199eeee-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
    channelId,
    seq: index + 1,
    authorMemberId: ME,
    type: "text",
    state: "sent",
    body: `고정 글 ${index + 1}`,
    createdAtMs: AT + index * 1000,
    pinnedBy: ME,
    pinnedAtMs: AT + index * 1000,
  }));
}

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

function makeReadStates(channels: readonly ChannelFixture[]) {
  return channels.map((ch) => ({
    channel_id: ch.id,
    last_read_seq: 1,
    latest_seq: 1,
    unread_count: 0,
    mention_count: 0,
    marked_unread_before_seq: null,
    latest_readable_seq: 1,
    closed_at_seq: null,
    history_from_seq: null,
  }));
}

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

interface FixtureState {
  channels: ChannelFixture[];
  rosterCount: number;
  pinCount: number;
  huddleEnabled: boolean;
}

interface NetworkGates {
  channels: Deferred | null;
  roster: Deferred | null;
  pins: Deferred | null;
  huddle: Deferred | null;
  workHostsAnswered: number;
}

async function setupContext(
  rig: Rig,
  initial: FixtureState,
  viewport: { width: number; height: number } = { width: 1280, height: 800 }
): Promise<{ context: BrowserContext; state: FixtureState; gates: NetworkGates }> {
  const context = await rig.browser.newContext({
    viewport,
    locale: "ko-KR",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const state: FixtureState = { ...initial };
  const gates: NetworkGates = {
    channels: null,
    roster: null,
    pins: null,
    huddle: null,
    workHostsAnswered: 0,
  };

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
      return json(route, { channels: state.channels });
    }
    if (path.endsWith("/roster")) {
      const gate = gates.roster;
      if (gate) await gate.promise;
      const ids = state.channels.map((c) => c.id);
      return json(route, { members: makeRoster(state.rosterCount, ids) });
    }
    if (path.endsWith("/read-state")) {
      return json(route, { read_states: makeReadStates(state.channels) });
    }
    if (path.endsWith("/huddles/active")) {
      const gate = gates.huddle;
      if (gate) await gate.promise;
      if (!state.huddleEnabled) {
        return json(route, { message: "huddles not configured" }, 503);
      }
      return json(route, { huddle: null });
    }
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
    if (method === "GET" && path.endsWith("/pins")) {
      const gate = gates.pins;
      if (gate) await gate.promise;
      const chMatch = /\/channels\/([^/]+)\/pins$/.exec(path);
      const chId = chMatch?.[1] ?? CH_ID;
      return json(route, { pins: makePins(chId, state.pinCount) });
    }
    return json(route, {});
  });

  return { context, state, gates };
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

async function signIn(page: Page, beforeSubmit?: () => Promise<void> | void): Promise<void> {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page
    .locator('[data-testid="onboarding-welcome"], [data-testid="onboarding-sign-in"], [data-testid="onboarding-join"]')
    .first()
    .waitFor({ state: "visible", timeout: 60_000 });
  const welcome = page.getByTestId("onboarding-welcome");
  if (await welcome.isVisible()) await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill("jihu@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  if (beforeSubmit) await beforeSubmit();
  await page.getByTestId("login-submit").click();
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

interface TrackStat {
  count: number;
  first: number;
  last: number;
  min: number;
  max: number;
  shift: number;
  widthMin: number;
  widthMax: number;
  widthShift: number;
}

function measureTrack(frames: FrameSample[], keys: readonly string[]): TrackStat {
  const xs: number[] = [];
  const ws: number[] = [];
  for (const frame of frames) {
    for (const key of keys) {
      const box = frame[key];
      if (box) {
        xs.push(box.left);
        ws.push(box.width);
        break;
      }
    }
  }
  if (xs.length === 0) {
    return {
      count: 0,
      first: Number.NaN,
      last: Number.NaN,
      min: Number.NaN,
      max: Number.NaN,
      shift: Number.NaN,
      widthMin: Number.NaN,
      widthMax: Number.NaN,
      widthShift: Number.NaN,
    };
  }
  const min = Math.min(...xs);
  const max = Math.max(...xs);
  const widthMin = Math.min(...ws);
  const widthMax = Math.max(...ws);
  return {
    count: xs.length,
    first: xs[0]!,
    last: xs[xs.length - 1]!,
    min,
    max,
    shift: Math.round((max - min) * 100) / 100,
    widthMin,
    widthMax,
    widthShift: Math.round((widthMax - widthMin) * 100) / 100,
  };
}

function releaseAll(gates: NetworkGates): void {
  gates.channels?.release();
  gates.roster?.release();
  gates.pins?.release();
  gates.huddle?.release();
  gates.channels = null;
  gates.roster = null;
  gates.pins = null;
  gates.huddle = null;
}

describe.skipIf(ENGINES.length === 0)(
  "실제 진입 경로에서 명단 · 고정 · 허들 응답이 늦게 와도 머리 단추 x 이동은 0.5px 이하다 (#5913 · #6644)",
  () => {
    it("두 엔진(Chromium · WebKit, 1280폭)에서 다섯 핵심 경우 + 빈 방 · 세 자리 숫자 이동을 잰다", async () => {
      const summary: string[] = [];

      for (const rig of rigs) {
        // ---------------------------------------------------------------------
        // 경우 1: 멤버 13명 · 고정 2개 (`/` 콜드 진입 + `/c/:id` 지연)
        // ---------------------------------------------------------------------
        {
          const { context, state, gates } = await setupContext(rig, {
            channels: [PUBLIC_CHANNEL, DM_ONE_TO_ONE],
            rosterCount: 13,
            pinCount: 2,
            huddleEnabled: true,
          });
          try {
            const page = await preparePage(context);
            try {
              await signIn(page, async () => {
                gates.channels = deferred();
                gates.roster = deferred();
                gates.pins = deferred();
                gates.huddle = deferred();
                await page.evaluate(() => {
                  (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
                });
              });

              await page.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
              await page.waitForFunction(() => {
                const snaps = (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.snapshot();
                return snaps.filter((f) => Boolean(f["open-terminal-dock"]) && !f["channel-title-menu"]).length >= 3;
              });

              gates.channels!.release();
              gates.channels = null;
              await page.getByTestId("channel-title-menu").waitFor({ state: "visible" });
              await waitFrames(page, 3);

              gates.pins!.release();
              gates.pins = null;
              await page.locator('[data-testid="open-pin-list"][data-pin-count="2"]').waitFor({ state: "visible" });
              await waitFrames(page, 3);

              gates.roster!.release();
              gates.roster = null;
              await page.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
                state: "visible",
              });
              await waitFrames(page, 3);

              gates.huddle!.release();
              gates.huddle = null;
              await page.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(page, 6);

              const frames = await page.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              const tracks = {
                terminal: measureTrack(frames, ["open-terminal-dock"]),
                pin: measureTrack(frames, ["open-pin-list-slot", "open-pin-list"]),
                members: measureTrack(frames, ["channel-member-count-slot", "channel-member-count"]),
                huddle: measureTrack(frames, ["huddle-control-slot", "huddle-loading", "huddle-start"]),
                menu: measureTrack(frames, ["channel-title-menu-slot", "channel-title-menu"]),
              };
              for (const [name, stat] of Object.entries(tracks)) {
                expect(stat.count, `${rig.engine} 13명·고정2 / ${name} 프레임`).toBeGreaterThanOrEqual(8);
                expect(
                  stat.shift,
                  `${rig.engine} 13명·고정2 / ${name} x 이동: ${stat.first}→${stat.last} (Δ${stat.shift}px)`
                ).toBeLessThanOrEqual(MAX_SHIFT_PX);
              }
              expect(tracks.pin.widthShift, `${rig.engine} 13명·고정2 핀 폭 변화`).toBeLessThanOrEqual(MAX_SHIFT_PX);
              expect(tracks.members.widthShift, `${rig.engine} 13명·고정2 멤버 폭 변화`).toBeLessThanOrEqual(
                MAX_SHIFT_PX
              );
              summary.push(
                `${rig.engine} [1: 13명·고정2 /]: terminal Δ${tracks.terminal.shift}px, pin w=${tracks.pin.widthMin}→${tracks.pin.widthMax} (Δ${tracks.pin.shift}px), members w=${tracks.members.widthMin}→${tracks.members.widthMax} (Δ${tracks.members.shift}px), huddle Δ${tracks.huddle.shift}px, ⋮ Δ${tracks.menu.shift}px`
              );
            } finally {
              await page.close();
            }

            // 세 자리 숫자(128명 · 고정 100개) 대조: 폭 예약이 세 자리까지 흔들리지 않는다.
            state.rosterCount = 128;
            state.pinCount = 100;
            const threeDigitPage = await preparePage(context);
            try {
              gates.channels = deferred();
              gates.roster = deferred();
              gates.pins = deferred();
              gates.huddle = deferred();
              const beforeHosts = gates.workHostsAnswered;

              await threeDigitPage.goto(`${origin}/#/c/${CH_ID}`, { waitUntil: "domcontentloaded" });
              await threeDigitPage.evaluate(() => {
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
              });
              await threeDigitPage.getByTestId("channel-preview-loading").waitFor({ state: "visible" });
              await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
              await waitFrames(threeDigitPage, 2);

              gates.channels!.release();
              gates.channels = null;
              await threeDigitPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
              await waitFrames(threeDigitPage, 3);

              gates.pins!.release();
              gates.pins = null;
              await threeDigitPage.locator('[data-testid="open-pin-list"][data-pin-count="100"]').waitFor({
                state: "visible",
              });
              await waitFrames(threeDigitPage, 3);

              gates.roster!.release();
              gates.roster = null;
              await threeDigitPage.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
                state: "visible",
              });
              await waitFrames(threeDigitPage, 3);

              gates.huddle!.release();
              gates.huddle = null;
              await threeDigitPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(threeDigitPage, 6);

              const frames = await threeDigitPage.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              const tracks = {
                terminal: measureTrack(frames, ["open-terminal-dock"]),
                pin: measureTrack(frames, ["open-pin-list"]),
                members: measureTrack(frames, ["channel-member-count"]),
                huddle: measureTrack(frames, ["huddle-loading", "huddle-start"]),
                menu: measureTrack(frames, ["channel-title-menu"]),
              };
              for (const [name, stat] of Object.entries(tracks)) {
                expect(stat.count, `${rig.engine} 128명·고정100 ${name}`).toBeGreaterThanOrEqual(6);
                expect(
                  stat.shift,
                  `${rig.engine} 128명·고정100 ${name} x 이동: Δ${stat.shift}px`
                ).toBeLessThanOrEqual(MAX_SHIFT_PX);
              }
              summary.push(
                `${rig.engine} [세 자리 128명·고정100]: terminal Δ${tracks.terminal.shift}px, pin w=${tracks.pin.widthMin}→${tracks.pin.widthMax}, members w=${tracks.members.widthMin}→${tracks.members.widthMax}`
              );
            } finally {
              await threeDigitPage.close();
            }

            // -----------------------------------------------------------------
            // 경우 2: 멤버 5명 · 고정 0개 (`/c/:id`)
            // -----------------------------------------------------------------
            state.rosterCount = 5;
            state.pinCount = 0;
            const fiveZeroPage = await preparePage(context);
            try {
              gates.channels = deferred();
              gates.roster = deferred();
              gates.pins = deferred();
              gates.huddle = deferred();
              const beforeHosts = gates.workHostsAnswered;

              await fiveZeroPage.goto(`${origin}/#/c/${CH_ID}`, { waitUntil: "domcontentloaded" });
              await fiveZeroPage.evaluate(() => {
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
              });
              await fiveZeroPage.getByTestId("channel-preview-loading").waitFor({ state: "visible" });
              await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
              await waitFrames(fiveZeroPage, 2);

              gates.channels!.release();
              gates.channels = null;
              await fiveZeroPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
              await waitFrames(fiveZeroPage, 3);

              gates.pins!.release();
              gates.pins = null;
              gates.roster!.release();
              gates.roster = null;
              await fiveZeroPage.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
                state: "visible",
              });
              gates.huddle!.release();
              gates.huddle = null;
              await fiveZeroPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(fiveZeroPage, 6);

              const frames = await fiveZeroPage.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              const tracks = {
                terminal: measureTrack(frames, ["open-terminal-dock"]),
                pin: measureTrack(frames, ["open-pin-list"]),
                members: measureTrack(frames, ["channel-member-count"]),
                huddle: measureTrack(frames, ["huddle-loading", "huddle-start"]),
                menu: measureTrack(frames, ["channel-title-menu"]),
              };
              for (const [name, stat] of Object.entries(tracks)) {
                expect(stat.count, `${rig.engine} 5명·고정0 ${name}`).toBeGreaterThanOrEqual(6);
                expect(stat.shift, `${rig.engine} 5명·고정0 ${name} Δ${stat.shift}px`).toBeLessThanOrEqual(
                  MAX_SHIFT_PX
                );
              }
              summary.push(
                `${rig.engine} [2: 5명·고정0]: terminal Δ${tracks.terminal.shift}px, pin Δ${tracks.pin.shift}px, members Δ${tracks.members.shift}px, huddle Δ${tracks.huddle.shift}px, ⋮ Δ${tracks.menu.shift}px`
              );
            } finally {
              await fiveZeroPage.close();
            }
          } finally {
            releaseAll(gates);
            await context.close();
          }
        }

        // ---------------------------------------------------------------------
        // 경우 3: 1:1 DM (`/` 첫 방이 1:1 DM일 때 기기 기억으로 예약 일치)
        // ---------------------------------------------------------------------
        {
          const { context, gates } = await setupContext(rig, {
            channels: [DM_ONE_TO_ONE],
            rosterCount: 2,
            pinCount: 2,
            huddleEnabled: true,
          });
          try {
            // 1회 진입해 이 기기가 1:1 DM을 기억하게 한다.
            const seedPage = await preparePage(context);
            try {
              await signIn(seedPage);
              await seedPage.getByTestId("dm-profile-trigger").waitFor({ state: "visible" });
              await seedPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(seedPage, 3);
            } finally {
              await seedPage.close();
            }

            // 재진입(`/`): 채널 목록 · 명단 · 고정 · 허들 응답을 모두 늦춘다.
            const dmIndexPage = await preparePage(context);
            try {
              gates.channels = deferred();
              gates.roster = deferred();
              gates.pins = deferred();
              gates.huddle = deferred();
              const beforeHosts = gates.workHostsAnswered;

              await dmIndexPage.goto(origin, { waitUntil: "domcontentloaded" });
              await dmIndexPage.evaluate(() => {
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
              });
              await dmIndexPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
              await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
              await waitFrames(dmIndexPage, 4);

              gates.channels!.release();
              gates.channels = null;
              await dmIndexPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
              await waitFrames(dmIndexPage, 3);

              gates.pins!.release();
              gates.pins = null;
              await dmIndexPage.locator('[data-testid="open-pin-list"][data-pin-count="2"]').waitFor({
                state: "visible",
              });
              gates.roster!.release();
              gates.roster = null;
              gates.huddle!.release();
              gates.huddle = null;
              await dmIndexPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(dmIndexPage, 6);

              const frames = await dmIndexPage.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              const memberPresence = measureTrack(frames, ["channel-member-count-slot", "channel-member-count"]);
              expect(memberPresence.count, `${rig.engine} 1:1 DM 멤버 슬롯 0프레임`).toBe(0);
              const tracks = {
                terminal: measureTrack(frames, ["open-terminal-dock"]),
                pin: measureTrack(frames, ["open-pin-list-slot", "open-pin-list"]),
                huddle: measureTrack(frames, ["huddle-control-slot", "huddle-loading", "huddle-start"]),
                menu: measureTrack(frames, ["channel-title-menu-slot", "channel-title-menu"]),
              };
              for (const [name, stat] of Object.entries(tracks)) {
                expect(stat.count, `${rig.engine} 1:1 DM / ${name}`).toBeGreaterThanOrEqual(8);
                expect(stat.shift, `${rig.engine} 1:1 DM / ${name} Δ${stat.shift}px`).toBeLessThanOrEqual(
                  MAX_SHIFT_PX
                );
              }
              summary.push(
                `${rig.engine} [3: 1:1 DM /]: terminal Δ${tracks.terminal.shift}px, pin Δ${tracks.pin.shift}px, huddle Δ${tracks.huddle.shift}px, ⋮ Δ${tracks.menu.shift}px`
              );
            } finally {
              await dmIndexPage.close();
            }
          } finally {
            releaseAll(gates);
            await context.close();
          }
        }

        // ---------------------------------------------------------------------
        // 경우 4: 그룹 DM (`/` 첫 방이 그룹 DM일 때 기기 기억으로 예약 일치)
        // ---------------------------------------------------------------------
        {
          const { context, gates } = await setupContext(rig, {
            channels: [DM_GROUP],
            rosterCount: 3,
            pinCount: 2,
            huddleEnabled: true,
          });
          try {
            const seedPage = await preparePage(context);
            try {
              await signIn(seedPage);
              await seedPage.getByTestId("open-pin-list").waitFor({ state: "visible" });
              await seedPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(seedPage, 3);
            } finally {
              await seedPage.close();
            }

            const groupPage = await preparePage(context);
            try {
              gates.channels = deferred();
              gates.roster = deferred();
              gates.pins = deferred();
              gates.huddle = deferred();
              const beforeHosts = gates.workHostsAnswered;

              await groupPage.goto(origin, { waitUntil: "domcontentloaded" });
              await groupPage.evaluate(() => {
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
              });
              await groupPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
              await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
              await waitFrames(groupPage, 4);

              gates.channels!.release();
              gates.channels = null;
              await groupPage.getByTestId("open-pin-list").waitFor({ state: "visible" });
              await waitFrames(groupPage, 3);

              gates.pins!.release();
              gates.pins = null;
              await groupPage.locator('[data-testid="open-pin-list"][data-pin-count="2"]').waitFor({
                state: "visible",
              });
              gates.roster!.release();
              gates.roster = null;
              gates.huddle!.release();
              gates.huddle = null;
              await groupPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(groupPage, 6);

              const frames = await groupPage.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              expect(
                measureTrack(frames, ["channel-member-count-slot", "channel-member-count"]).count,
                `${rig.engine} 그룹 DM 멤버 슬롯 0프레임`
              ).toBe(0);
              expect(
                measureTrack(frames, ["channel-title-menu-slot", "channel-title-menu"]).count,
                `${rig.engine} 그룹 DM ⋮ 슬롯 0프레임`
              ).toBe(0);
              const tracks = {
                terminal: measureTrack(frames, ["open-terminal-dock"]),
                pin: measureTrack(frames, ["open-pin-list-slot", "open-pin-list"]),
                huddle: measureTrack(frames, ["huddle-control-slot", "huddle-loading", "huddle-start"]),
              };
              for (const [name, stat] of Object.entries(tracks)) {
                expect(stat.count, `${rig.engine} 그룹 DM / ${name}`).toBeGreaterThanOrEqual(8);
                expect(stat.shift, `${rig.engine} 그룹 DM / ${name} Δ${stat.shift}px`).toBeLessThanOrEqual(
                  MAX_SHIFT_PX
                );
              }
              summary.push(
                `${rig.engine} [4: 그룹 DM /]: terminal Δ${tracks.terminal.shift}px, pin Δ${tracks.pin.shift}px, huddle Δ${tracks.huddle.shift}px`
              );
            } finally {
              await groupPage.close();
            }
          } finally {
            releaseAll(gates);
            await context.close();
          }
        }

        // ---------------------------------------------------------------------
        // 경우 5: 허들 꺼짐 (503 서버에서 허들 자리를 처음부터 잡지 않아 0px)
        // ---------------------------------------------------------------------
        {
          const { context, gates } = await setupContext(rig, {
            channels: [PUBLIC_CHANNEL],
            rosterCount: 13,
            pinCount: 2,
            huddleEnabled: false,
          });
          try {
            // 1회 진입해 이 서버의 허들 꺼짐(503)을 확인한다.
            const seedPage = await preparePage(context);
            try {
              await signIn(seedPage);
              await seedPage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
              await seedPage.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
                state: "visible",
              });
              await waitFrames(seedPage, 6);
            } finally {
              await seedPage.close();
            }

            // 재진입(`/`): 채널 · 명단 · 고정 · 허들(503) 모두 지연.
            const noHuddlePage = await preparePage(context);
            try {
              gates.channels = deferred();
              gates.roster = deferred();
              gates.pins = deferred();
              gates.huddle = deferred();
              const beforeHosts = gates.workHostsAnswered;

              await noHuddlePage.goto(origin, { waitUntil: "domcontentloaded" });
              await noHuddlePage.evaluate(() => {
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
              });
              await noHuddlePage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
              await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
              await waitFrames(noHuddlePage, 4);

              gates.channels!.release();
              gates.channels = null;
              await noHuddlePage.getByTestId("channel-title-menu").waitFor({ state: "visible" });
              await waitFrames(noHuddlePage, 3);

              gates.pins!.release();
              gates.pins = null;
              await noHuddlePage.locator('[data-testid="open-pin-list"][data-pin-count="2"]').waitFor({
                state: "visible",
              });
              gates.roster!.release();
              gates.roster = null;
              await noHuddlePage.locator('[data-testid="channel-member-count"][data-roster-status="ready"]').waitFor({
                state: "visible",
              });
              gates.huddle!.release();
              gates.huddle = null;
              await waitFrames(noHuddlePage, 6);

              const frames = await noHuddlePage.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              const huddlePresence = measureTrack(frames, ["huddle-control-slot", "huddle-loading", "huddle-start"]);
              expect(huddlePresence.count, `${rig.engine} 허들 꺼짐 서버 허들 단추 0프레임`).toBe(0);
              const tracks = {
                terminal: measureTrack(frames, ["open-terminal-dock"]),
                pin: measureTrack(frames, ["open-pin-list-slot", "open-pin-list"]),
                members: measureTrack(frames, ["channel-member-count-slot", "channel-member-count"]),
                menu: measureTrack(frames, ["channel-title-menu-slot", "channel-title-menu"]),
              };
              for (const [name, stat] of Object.entries(tracks)) {
                expect(stat.count, `${rig.engine} 허들 꺼짐 / ${name}`).toBeGreaterThanOrEqual(8);
                expect(stat.shift, `${rig.engine} 허들 꺼짐 / ${name} Δ${stat.shift}px`).toBeLessThanOrEqual(
                  MAX_SHIFT_PX
                );
              }
              summary.push(
                `${rig.engine} [5: 허들 꺼짐 /]: huddle 0프레임, terminal Δ${tracks.terminal.shift}px, pin Δ${tracks.pin.shift}px, members Δ${tracks.members.shift}px, ⋮ Δ${tracks.menu.shift}px`
              );
            } finally {
              await noHuddlePage.close();
            }
          } finally {
            releaseAll(gates);
            await context.close();
          }
        }

        // ---------------------------------------------------------------------
        // 경우 6: 방이 하나도 없는 빈 워크스페이스(`/`)
        // ---------------------------------------------------------------------
        {
          const { context, gates } = await setupContext(rig, {
            channels: [],
            rosterCount: 1,
            pinCount: 0,
            huddleEnabled: true,
          });
          try {
            const seedPage = await preparePage(context);
            try {
              await signIn(seedPage);
              await seedPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
              await waitFrames(seedPage, 4);
            } finally {
              await seedPage.close();
            }

            const emptyPage = await preparePage(context);
            try {
              gates.channels = deferred();
              const beforeHosts = gates.workHostsAnswered;

              await emptyPage.goto(origin, { waitUntil: "domcontentloaded" });
              await emptyPage.evaluate(() => {
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
              });
              await emptyPage.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
              await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
              await waitFrames(emptyPage, 4);

              gates.channels!.release();
              gates.channels = null;
              await waitFrames(emptyPage, 6);

              const frames = await emptyPage.evaluate(() =>
                (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
              );
              expect(
                measureTrack(frames, [
                  "open-pin-list-slot",
                  "channel-member-count-slot",
                  "huddle-control-slot",
                  "channel-title-menu-slot",
                ]).count,
                `${rig.engine} 빈 방 예약 슬롯 0프레임`
              ).toBe(0);
              const terminal = measureTrack(frames, ["open-terminal-dock"]);
              expect(terminal.count).toBeGreaterThanOrEqual(8);
              expect(terminal.shift, `${rig.engine} 빈 방 terminal Δ${terminal.shift}px`).toBeLessThanOrEqual(
                MAX_SHIFT_PX
              );
              summary.push(`${rig.engine} [6: 빈 방 /]: 슬롯 0프레임, terminal Δ${terminal.shift}px`);
            } finally {
              await emptyPage.close();
            }
          } finally {
            releaseAll(gates);
            await context.close();
          }
        }
      }

      console.info(`[#6644 머리 단추 프레임 이동 실측]\n${summary.join("\n")}`);
    }, 240_000);

    it("좁은 머리(390 · 320 · 사이드바 열린 720)에서도 채널 · DM · 그룹 DM 이동 0.5px 이하, 고정 · 멤버 단추 34px 아이콘만 + 낭독 수 유지, 320 확인 창 여백을 지킨다 (#6644)", async () => {
      const lines: string[] = [];
      const scenarios: Array<{
        kind: "channel" | "dm" | "group-dm";
        label: string;
        fixture: FixtureState;
      }> = [
        {
          kind: "channel",
          label: "채널",
          fixture: {
            channels: [PUBLIC_CHANNEL, DM_ONE_TO_ONE],
            rosterCount: 13,
            pinCount: 2,
            huddleEnabled: true,
          },
        },
        {
          kind: "dm",
          label: "1:1 DM",
          fixture: {
            channels: [DM_ONE_TO_ONE],
            rosterCount: 2,
            pinCount: 2,
            huddleEnabled: true,
          },
        },
        {
          kind: "group-dm",
          label: "그룹 DM",
          fixture: {
            channels: [DM_GROUP],
            rosterCount: 3,
            pinCount: 2,
            huddleEnabled: true,
          },
        },
      ];

      for (const rig of rigs) {
        for (const scenario of scenarios) {
          const { context, gates } = await setupContext(rig, scenario.fixture);
          try {
            // 1회 진입해 세션과 이 방 종류의 기기 기억을 세운다.
            const seedPage = await preparePage(context);
            try {
              await signIn(seedPage);
              if (scenario.kind === "channel") {
                await seedPage
                  .locator('[data-testid="channel-member-count"][data-roster-status="ready"]')
                  .waitFor({ state: "visible" });
              } else {
                await seedPage.getByTestId("open-pin-list").waitFor({ state: "visible" });
              }
              await seedPage.getByTestId("huddle-start").waitFor({ state: "visible" });
              await waitFrames(seedPage, 3);
            } finally {
              await seedPage.close();
            }

            for (const width of [390, 320, 720]) {
              const page = await preparePage(context);
              try {
                await page.setViewportSize({ width, height: 800 });
                gates.channels = deferred();
                gates.roster = deferred();
                gates.pins = deferred();
                gates.huddle = deferred();
                const beforeHosts = gates.workHostsAnswered;

                await page.goto(origin, { waitUntil: "domcontentloaded" });
                await page.evaluate(() => {
                  (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.start();
                });
                await page.getByTestId("open-terminal-dock").waitFor({ state: "visible" });
                await expect.poll(() => gates.workHostsAnswered).toBeGreaterThan(beforeHosts);
                await waitFrames(page, 4);

                gates.channels!.release();
                gates.channels = null;
                if (scenario.kind === "group-dm") {
                  await page.getByTestId("open-pin-list").waitFor({ state: "visible" });
                } else {
                  await page.getByTestId("channel-title-menu").waitFor({ state: "visible" });
                }
                await waitFrames(page, 3);

                gates.pins!.release();
                gates.pins = null;
                await page.locator('[data-testid="open-pin-list"][data-pin-count="2"]').waitFor({
                  state: "visible",
                });
                await waitFrames(page, 3);

                gates.roster!.release();
                gates.roster = null;
                if (scenario.kind === "channel") {
                  await page
                    .locator('[data-testid="channel-member-count"][data-roster-status="ready"]')
                    .waitFor({ state: "visible" });
                }
                await waitFrames(page, 3);

                gates.huddle!.release();
                gates.huddle = null;
                await page.getByTestId("huddle-start").waitFor({ state: "visible" });
                await waitFrames(page, 6);

                const frames = await page.evaluate(() =>
                  (window as unknown as { __headerTrack: HeaderTrackHandle }).__headerTrack.stop()
                );

                const expectedTracks: Record<string, TrackStat> = {
                  terminal: measureTrack(frames, ["open-terminal-dock"]),
                  pin: measureTrack(frames, ["open-pin-list-slot", "open-pin-list"]),
                  huddle: measureTrack(frames, ["huddle-control-slot", "huddle-loading", "huddle-start"]),
                };
                if (scenario.kind === "channel") {
                  expectedTracks.members = measureTrack(frames, [
                    "channel-member-count-slot",
                    "channel-member-count",
                  ]);
                } else {
                  expect(
                    measureTrack(frames, ["channel-member-count-slot", "channel-member-count"]).count,
                    `${rig.engine} ${width}px ${scenario.label} 멤버 슬롯 0프레임`
                  ).toBe(0);
                }
                if (scenario.kind !== "group-dm") {
                  expectedTracks.menu = measureTrack(frames, ["channel-title-menu-slot", "channel-title-menu"]);
                } else {
                  expect(
                    measureTrack(frames, ["channel-title-menu-slot", "channel-title-menu"]).count,
                    `${rig.engine} ${width}px ${scenario.label} ⋮ 슬롯 0프레임`
                  ).toBe(0);
                }

                for (const [name, stat] of Object.entries(expectedTracks)) {
                  expect(stat.count, `${rig.engine} ${width}px ${scenario.label} ${name} 프레임`).toBeGreaterThanOrEqual(
                    8
                  );
                  expect(
                    stat.shift,
                    `${rig.engine} ${width}px ${scenario.label} ${name} x 이동: ${stat.first}→${stat.last} (Δ${stat.shift}px)`
                  ).toBeLessThanOrEqual(MAX_SHIFT_PX);
                }
                expect(
                  expectedTracks.pin!.widthShift,
                  `${rig.engine} ${width}px ${scenario.label} 고정 단추 폭 변화`
                ).toBeLessThanOrEqual(MAX_SHIFT_PX);
                if (expectedTracks.members) {
                  expect(
                    expectedTracks.members.widthShift,
                    `${rig.engine} ${width}px ${scenario.label} 멤버 단추 폭 변화`
                  ).toBeLessThanOrEqual(MAX_SHIFT_PX);
                }

                const measured = await page.evaluate(() => {
                  const round = (n: number) => Math.round(n * 100) / 100;
                  const header = document.querySelector('[data-testid="channel-header"]')!.getBoundingClientRect();
                  const title = document.querySelector(".channel-head-body")!.getBoundingClientRect();
                  const terminal = document.querySelector('[data-testid="open-terminal-dock"]')!.getBoundingClientRect();
                  const pinEl = document.querySelector<HTMLElement>('[data-testid="open-pin-list"]')!;
                  const pinRect = pinEl.getBoundingClientRect();
                  const pinNum = pinEl.querySelector<HTMLElement>("[data-numeric]");
                  const membersEl = document.querySelector<HTMLElement>('[data-testid="channel-member-count"]');
                  const membersRect = membersEl?.getBoundingClientRect() ?? null;
                  const membersNum = membersEl?.querySelector<HTMLElement>("[data-numeric]") ?? null;
                  return {
                    headerLeft: round(header.left),
                    headerWidth: round(header.width),
                    titleWidth: round(title.width),
                    terminalWidth: round(terminal.width),
                    pinWidth: round(pinRect.width),
                    pinAriaLabel: pinEl.getAttribute("aria-label") ?? "",
                    pinNumericExists: pinNum !== null,
                    pinNumericDisplay: pinNum ? getComputedStyle(pinNum).display : null,
                    pinNumericRects: pinNum ? pinNum.getClientRects().length : 0,
                    membersWidth: membersRect ? round(membersRect.width) : null,
                    membersAriaLabel: membersEl?.getAttribute("aria-label") ?? null,
                    membersNumericExists: membersNum !== null,
                    membersNumericDisplay: membersNum ? getComputedStyle(membersNum).display : null,
                    membersNumericRects: membersNum ? membersNum.getClientRects().length : 0,
                  };
                });

                // 좁은 머리(29rem = 464px 미만)인지 못 박는다. 720에서는 사이드바가 열려 머리 폭이 464px 미만이다.
                expect(measured.headerWidth, `${rig.engine} ${width}px 머리 컨테이너 폭 < 29rem`).toBeLessThan(464);
                if (width === 720) {
                  expect(measured.headerLeft, `${rig.engine} 720px 사이드바 열림`).toBeGreaterThanOrEqual(200);
                }
                // 좁은 머리에서는 고정 · 멤버 단추가 다른 아이콘 단추(34px 정사각)와 같은 폭이고 숫자를 그리지 않는다.
                expect(
                  Math.abs(measured.pinWidth - measured.terminalWidth),
                  `${rig.engine} ${width}px ${scenario.label} 고정 단추 폭(${measured.pinWidth}) == 아이콘 단추(${measured.terminalWidth})`
                ).toBeLessThanOrEqual(MAX_SHIFT_PX);
                expect(measured.pinNumericExists, `${rig.engine} ${width}px ${scenario.label} 고정 숫자 노드`).toBe(
                  true
                );
                expect(
                  measured.pinNumericDisplay,
                  `${rig.engine} ${width}px ${scenario.label} 좁은 머리 고정 숫자 미표시`
                ).toBe("none");
                expect(
                  measured.pinNumericRects,
                  `${rig.engine} ${width}px ${scenario.label} 좁은 머리 고정 숫자 상자 0`
                ).toBe(0);
                expect(
                  measured.pinAriaLabel,
                  `${rig.engine} ${width}px ${scenario.label} 고정 낭독 이름에 수(2) 포함`
                ).toContain("2");

                if (scenario.kind === "channel") {
                  expect(
                    Math.abs(measured.membersWidth! - measured.terminalWidth),
                    `${rig.engine} ${width}px ${scenario.label} 멤버 단추 폭(${measured.membersWidth}) == 아이콘 단추(${measured.terminalWidth})`
                  ).toBeLessThanOrEqual(MAX_SHIFT_PX);
                  expect(
                    measured.membersNumericExists,
                    `${rig.engine} ${width}px ${scenario.label} 멤버 숫자 노드`
                  ).toBe(true);
                  expect(
                    measured.membersNumericDisplay,
                    `${rig.engine} ${width}px ${scenario.label} 좁은 머리 멤버 숫자 미표시`
                  ).toBe("none");
                  expect(
                    measured.membersNumericRects,
                    `${rig.engine} ${width}px ${scenario.label} 좁은 머리 멤버 숫자 상자 0`
                  ).toBe(0);
                  expect(
                    measured.membersAriaLabel,
                    `${rig.engine} ${width}px ${scenario.label} 멤버 낭독 이름에 수(13) 포함`
                  ).toContain("13");
                }

                lines.push(
                  `${rig.engine} ${width}px [${scenario.label}]: head=${measured.headerWidth}px, title=${measured.titleWidth}px, term=${measured.terminalWidth}px(Δ${expectedTracks.terminal!.shift}px), pin=${measured.pinWidth}px(Δ${expectedTracks.pin!.shift}px)${
                    expectedTracks.members
                      ? `, members=${measured.membersWidth}px(Δ${expectedTracks.members.shift}px)`
                      : ""
                  }, huddle Δ${expectedTracks.huddle!.shift}px${
                    expectedTracks.menu ? `, ⋮ Δ${expectedTracks.menu.shift}px` : ""
                  }`
                );

                if (scenario.kind === "channel" && width === 320) {
                  // 320폭에서 확인 창(role="alertdialog")이 좌우 16px 여백을 지켜 모서리가 잘리지 않는다.
                  await page.getByTestId("channel-title-menu").click();
                  await page.getByTestId("channel-leave").waitFor({ state: "visible" });
                  await page.getByTestId("channel-leave").click();
                  await page.getByTestId("channel-leave-confirm").waitFor({ state: "visible" });
                  const dialogBox = await page.getByTestId("channel-leave-confirm").boundingBox();
                  expect(dialogBox).not.toBeNull();
                  expect(dialogBox!.x, `${rig.engine} 320폭 확인 창 왼쪽 여백`).toBeGreaterThanOrEqual(15);
                  expect(
                    320 - (dialogBox!.x + dialogBox!.width),
                    `${rig.engine} 320폭 확인 창 오른쪽 여백`
                  ).toBeGreaterThanOrEqual(15);
                  lines.push(
                    `${rig.engine} 320px confirm-dialog: x=${Math.round(dialogBox!.x)}px, w=${Math.round(dialogBox!.width)}px`
                  );
                }
              } finally {
                releaseAll(gates);
                await page.close();
              }
            }
          } finally {
            releaseAll(gates);
            await context.close();
          }
        }
      }
      console.info(`[#6644 좁은 머리 실측]\n${lines.join("\n")}`);
    }, 240_000);
  }
);
