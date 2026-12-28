import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #6377 — 이미 떠 있는 채널을 다시 눌러도 대화판이 새로 서지 않고, 글 · 반응 · 고정 목록 읽기가 0번이다.
//
// 로그인 직후 앱은 주소 없이(`#/`) 첫 채널을 스스로 연다. 그 상태에서 사이드바의 같은 채널(`/c/{id}`)을
// 눌렀을 때 `/` 와 `/c/:channelId` 가 서로 다른 라우트 컴포넌트(`ChatShell` vs `ChannelRoute`)를 쓰면
// React 가 `ChatShell` 을 언마운트하고 다시 마운트해 글 · 반응 · 고정 목록 읽기가 통째로 한 번 더 나간다.
//
// 실제 브라우저 엔진(`ENGINES`: WebKit · Chromium)에서 앱 전체를 띄워 네트워크 요청 수를 직접 센다:
//   1. 로그인 직후 `/` 콜드 로드(글 · 반응 · 고정 각 1회) 뒤 사이드바 같은 채널 클릭 → 추가 읽기 0회,
//      대화판 헤더 DOM 노드가 갈아끼워지지 않음, 같은 채널을 한 번 더 눌러도 0회, 대소문자만 다른 주소도 0회.
//   2. 다른 채널(`CH2`)로 갔다가 원래 채널(`CH1`)로 돌아오는 길은 지금과 같음(`CH2` 각 1회, `CH1` 복귀 각 1회).
//   3. 보안/미리 보기 음성 대조(ADR-0224 D5): 참여하지 않은 공개 채널(`/c/{UNJOINED}`)로 가면 `ChatShell` 이
//      서지 않고 미리 보기 요청만 나가며 글 · 반응 · 고정 읽기는 0회다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
// 16진 영문자(`a`/`b`/`f`)를 넣어 대소문자 정규화 단정이 헛돌지 않게 한다.
const CH1 = "00000000-0000-7000-8000-0000000002a1";
const CH2 = "00000000-0000-7000-8000-0000000002b2";
const UNJOINED = "00000000-0000-7000-8000-0000000002af";
const MSG1 = "0199cccc-0000-7000-8000-000000000001";
const MSG2 = "0199cccc-0000-7000-8000-000000000002";
const AT = 1_785_238_400_000;
const SETTLE_MS = 600;

const channels = [
  { id: CH1, workspaceId: WS, kind: "public", name: "general", muted: false },
  { id: CH2, workspaceId: WS, kind: "public", name: "random", muted: false },
];

const roster = [
  {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "owner",
    displayName: "한지후",
    handle: "jihu",
    channelCount: channels.length,
    channelIds: channels.map((c) => c.id),
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
];

interface Traffic {
  messages: string[];
  reactions: string[];
  pins: string[];
  previews: string[];
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-channel-reclick-vite-"));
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
}, 60_000);

const FAKE_SOCKET = `
(() => {
  const sockets = new Set();
  class FakeSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      this.subscriptions = new Set();
      sockets.add(this);
      queueMicrotask(() => { this.readyState = 1; if (this.onopen) this.onopen(new Event("open")); });
    }
    send(data) {
      const replies = String(data).trim().split("\\n").map((line) => {
        const command = JSON.parse(line);
        if (command.connect) return { id: command.id, connect: { client: "fixture", version: "6" } };
        if (command.subscribe) {
          this.subscriptions.add(command.subscribe.channel);
          return {
            id: command.id,
            subscribe: { recoverable: true, positioned: true, recovered: true, epoch: "fixture", offset: 0 },
          };
        }
        if (command.unsubscribe) {
          this.subscriptions.delete(command.unsubscribe.channel);
          return { id: command.id, unsubscribe: {} };
        }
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
      sockets.delete(this);
      if (this.onclose) this.onclose(new CloseEvent("close", { code: 1000 }));
    }
  }
  FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
  window.WebSocket = FakeSocket;
  window.__reclickSubscribed = (channelId) => {
    for (const socket of sockets) {
      for (const name of socket.subscriptions) {
        if (name.toLowerCase().includes(channelId.toLowerCase())) return true;
      }
    }
    return false;
  };
})();
`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

function channelIdFromPath(path: string): string {
  const match = /\/channels\/([^/]+)\//.exec(path);
  return (match?.[1] ?? "").toLowerCase();
}

function countFor(list: string[], channelId: string): number {
  const needle = channelId.toLowerCase();
  return list.filter((id) => id === needle).length;
}

function messageRow(channelId: string, id: string, seq: number, body: string) {
  return {
    id,
    channelId,
    seq,
    hlcTs: AT + seq * 1_000,
    hlcCount: 0,
    authorMemberId: ME,
    type: "text",
    body,
    state: "sent",
    createdAtMs: AT + seq * 1_000,
  };
}

async function openSignedInApp(rig: Rig): Promise<{ context: BrowserContext; page: Page; traffic: Traffic }> {
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: "ko-KR",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const traffic: Traffic = { messages: [], reactions: [], pins: [], previews: [] };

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
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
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

    if (method === "GET" && path.endsWith("/preview")) {
      const ch = channelIdFromPath(path);
      traffic.previews.push(ch);
      return json(route, {
        channel: { id: UNJOINED, name: "open-preview", topic: "미리 보기", memberCount: 3, isMember: false },
        messages: [
          {
            id: "preview-1",
            body: "미리 보기 글이에요.",
            author: { displayName: "한지후", kind: "human" },
            createdAtMs: AT,
            edited: false,
            deleted: false,
            replyCount: 0,
            attachmentNames: [],
          },
        ],
      });
    }
    if (method === "GET" && path.endsWith("/messages")) {
      const ch = channelIdFromPath(path);
      traffic.messages.push(ch);
      if (url.searchParams.has("after")) return json(route, { messages: [] });
      if (ch === CH1) return json(route, { messages: [messageRow(CH1, MSG1, 1, "첫 채널 글")] });
      if (ch === CH2) return json(route, { messages: [messageRow(CH2, MSG2, 1, "둘째 채널 글")] });
      return json(route, { messages: [] });
    }
    if (method === "GET" && path.endsWith("/reactions")) {
      traffic.reactions.push(channelIdFromPath(path));
      return json(route, {});
    }
    if (method === "GET" && path.endsWith("/pins")) {
      traffic.pins.push(channelIdFromPath(path));
      return json(route, { pins: [] });
    }
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    return json(route, {});
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript((server: string) => {
    try {
      localStorage.setItem("momo.web.server.v1", server);
    } catch {
      /* ignore */
    }
  }, origin);

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page
    .locator('[data-testid="onboarding-welcome"], [data-testid="onboarding-sign-in"], [data-testid="onboarding-join"]')
    .first()
    .waitFor({ state: "visible", timeout: 120_000 });
  const welcome = page.getByTestId("onboarding-welcome");
  if (await welcome.isVisible()) await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill("jihu@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();

  await page.locator(`[data-testid="channel-item"][data-channel-id="${CH1}"]`).waitFor({ state: "visible" });
  await page.locator(`[data-testid="timeline-message"][data-message-id="${MSG1}"]`).waitFor({ state: "visible" });
  await page.waitForFunction((id) => (window as unknown as { __reclickSubscribed?: (c: string) => boolean }).__reclickSubscribed?.(id) === true, CH1);
  await page.waitForTimeout(SETTLE_MS);

  return { context, page, traffic };
}

describe("이미 떠 있는 채널 재클릭 시 추가 읽기 0회 (#6377)", () => {
  it("로그인 직후 `/` 에서 같은 채널을 다시 눌러도 글 · 반응 · 고정 읽기가 0번 늘고, 다른 채널 왕복은 지금과 같으며, 미참여 채널은 미리 보기만 연다", async () => {
    if (rigs.length === 0) return;

    for (const rig of rigs) {
      const { context, page, traffic } = await openSignedInApp(rig);
      try {
        // 1) 로그인 직후 콜드 로드: 주소 없이(`#/`) 첫 채널을 1번씩 읽었다.
        expect(await page.evaluate(() => window.location.hash), `${rig.engine}: 콜드 로드 주소`).toMatch(/^#?\/?$/);
        expect(countFor(traffic.messages, CH1), `${rig.engine}: 콜드 로드 messages`).toBe(1);
        expect(countFor(traffic.reactions, CH1), `${rig.engine}: 콜드 로드 reactions`).toBe(1);
        expect(countFor(traffic.pins, CH1), `${rig.engine}: 콜드 로드 pins`).toBe(1);

        // 대화판 헤더 DOM 노드에 표식을 남겨 언마운트 · 재마운트 여부를 직접 잰다.
        await page.evaluate(() => {
          const header = document.querySelector('[data-testid="channel-header"]');
          if (header) (header as unknown as Record<string, unknown>).__reclickIdentity = "same-shell";
        });

        // 2) 이미 떠 있는 첫 채널을 사이드바에서 다시 누른다(`/` → `/c/${CH1}`).
        await page.locator(`[data-testid="channel-item"][data-channel-id="${CH1}"]`).click();
        await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, CH1);
        await page.waitForTimeout(SETTLE_MS);

        expect(countFor(traffic.messages, CH1), `${rig.engine}: 첫 채널 재클릭 후 messages`).toBe(1);
        expect(countFor(traffic.reactions, CH1), `${rig.engine}: 첫 채널 재클릭 후 reactions`).toBe(1);
        expect(countFor(traffic.pins, CH1), `${rig.engine}: 첫 채널 재클릭 후 pins`).toBe(1);
        const keptNode = await page.evaluate(
          () => (document.querySelector('[data-testid="channel-header"]') as unknown as Record<string, unknown> | null)?.__reclickIdentity
        );
        expect(keptNode, `${rig.engine}: 대화판 헤더 DOM 유지`).toBe("same-shell");

        // 3) 주소가 붙은 뒤 같은 채널을 한 번 더 눌러도 0번이다.
        await page.locator(`[data-testid="channel-item"][data-channel-id="${CH1}"]`).click();
        await page.waitForTimeout(SETTLE_MS);
        expect(countFor(traffic.messages, CH1), `${rig.engine}: 주소 붙은 뒤 재클릭 messages`).toBe(1);
        expect(countFor(traffic.reactions, CH1), `${rig.engine}: 주소 붙은 뒤 재클릭 reactions`).toBe(1);
        expect(countFor(traffic.pins, CH1), `${rig.engine}: 주소 붙은 뒤 재클릭 pins`).toBe(1);

        // 4) 대소문자만 다른 같은 채널 주소로 옮겨도 같은 상태 열쇠라 0번이다.
        expect(CH1.toUpperCase()).not.toBe(CH1);
        await page.evaluate((id) => {
          window.location.hash = `#/c/${id.toUpperCase()}`;
        }, CH1);
        await page.waitForFunction((id) => window.location.hash === `#/c/${id.toUpperCase()}`, CH1);
        await page.waitForTimeout(SETTLE_MS);
        expect(countFor(traffic.messages, CH1), `${rig.engine}: 대문자 UUID 주소 messages`).toBe(1);
        expect(countFor(traffic.reactions, CH1), `${rig.engine}: 대문자 UUID 주소 reactions`).toBe(1);
        expect(countFor(traffic.pins, CH1), `${rig.engine}: 대문자 UUID 주소 pins`).toBe(1);
        const keptAfterUpper = await page.evaluate(
          () => (document.querySelector('[data-testid="channel-header"]') as unknown as Record<string, unknown> | null)?.__reclickIdentity
        );
        expect(keptAfterUpper, `${rig.engine}: 대문자 UUID 주소 헤더 DOM 유지`).toBe("same-shell");

        // 5) 양성 대조: 다른 채널(`CH2`)로 갔다가 원래 채널(`CH1`)로 돌아오는 길은 각 1회씩 읽는다.
        await page.locator(`[data-testid="channel-item"][data-channel-id="${CH2}"]`).click();
        await page.locator(`[data-testid="timeline-message"][data-message-id="${MSG2}"]`).waitFor({ state: "visible" });
        await page.waitForTimeout(SETTLE_MS);
        expect(countFor(traffic.messages, CH2), `${rig.engine}: CH2 이동 messages`).toBe(1);
        expect(countFor(traffic.reactions, CH2), `${rig.engine}: CH2 이동 reactions`).toBe(1);
        expect(countFor(traffic.pins, CH2), `${rig.engine}: CH2 이동 pins`).toBe(1);

        await page.locator(`[data-testid="channel-item"][data-channel-id="${CH1}"]`).click();
        await page.locator(`[data-testid="timeline-message"][data-message-id="${MSG1}"]`).waitFor({ state: "visible" });
        await page.waitForTimeout(SETTLE_MS);
        expect(countFor(traffic.messages, CH1), `${rig.engine}: CH1 복귀 messages`).toBe(2);
        expect(countFor(traffic.reactions, CH1), `${rig.engine}: CH1 복귀 reactions`).toBe(2);
        expect(countFor(traffic.pins, CH1), `${rig.engine}: CH1 복귀 pins`).toBe(2);

        // 6) 음성 대조(ADR-0224 D5): 참여하지 않은 공개 채널로 가면 미리 보기만 서고 글 · 반응 · 고정 읽기는 0번이다.
        await page.evaluate((id) => {
          window.location.hash = `#/c/${id}`;
        }, UNJOINED);
        await page.locator('[data-testid="channel-preview"][data-state="list"]').waitFor({ state: "visible" });
        await page.waitForTimeout(SETTLE_MS);
        expect(countFor(traffic.previews, UNJOINED), `${rig.engine}: 미참여 채널 preview`).toBe(1);
        expect(countFor(traffic.messages, UNJOINED), `${rig.engine}: 미참여 채널 messages`).toBe(0);
        expect(countFor(traffic.reactions, UNJOINED), `${rig.engine}: 미참여 채널 reactions`).toBe(0);
        expect(countFor(traffic.pins, UNJOINED), `${rig.engine}: 미참여 채널 pins`).toBe(0);
      } finally {
        await context.close();
      }
    }
  }, 180_000);
});
