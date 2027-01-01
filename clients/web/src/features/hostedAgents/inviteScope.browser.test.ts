import { aiConsentOff } from "@momo/core/testkit";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #8092 — 데려올 때 「팀 모두 / 나만」 고르기 · 1:1 열기 · 공간 설정 이동 · 옛 서버.
//
// 가짜 서버로 다음 흐름을 1280 · 390, 밝게 · 어둡게에서 걷는다:
//   1. 능력 칸 있음 + 등록 켜짐 → 「누가 부르나요 · 팀 모두 [바꾸기]」 → 「나만」 → 초대 복사(classification=personal)
//      → 들어옴 → 「○○에는 승인을 기다려요」 + 「1:1 열기」 → 1:1 대화 열림
//   2. 앉히기 요청 없음(전 권한 등) → 승인 대기 줄 없이 「1:1 열기」만
//   3. 등록 꺼짐(canRegister=false) → 「나만」 잠김 + 「워크스페이스 설정에서 켜기」 → 워크스페이스 설정 스위치
//   4. 옛 서버(능력 칸 없음) → 고르개 없음 + 요청에 classification 없음
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const GENERAL = "00000000-0000-7000-8000-0000000002a1";
const DM_BASE = "00000000-0000-7000-8000-0000000002f";
const HOUR = 3_600_000;
const BASE_SCOPES = ["agent:port:connect", "agent:inbox:read", "agent:jobs:read", "agent:runs:callback", "messages:write"];

interface Bot {
  n: number;
  name: string;
  handle: string;
  owner: string;
  status: string;
  classification: "team" | "personal";
  scopes: string[];
  approved: string[];
  createdAtMs: number;
  updatedAtMs: number;
}

interface Invite {
  id: string;
  n: number;
  channelId: string;
  classification?: "team" | "personal";
  status: string;
  createdAtMs: number;
  enteredAtMs?: number;
}

const agentId = (n: number) => `0199aaaa-0000-7000-8000-0000000003d${n}`;
const connectionId = (n: number) => `0199aaaa-0000-7000-8000-0000000005c${n}`;
const inviteId = (n: number) => `0199aaaa-0000-7000-8000-0000000006e${n}`;
const dmId = (n: number) => `${DM_BASE}${n}`;
const inviteCode = (id: string) => `fixture-code-${id.slice(-3)}`;

interface Options {
  viewport?: { width: number; height: number };
  scheme?: "light" | "dark";
  classifications?: ("team" | "personal")[] | null;
  canRegister?: boolean;
  withSeatRequest?: boolean;
}

interface Backend {
  bots: Bot[];
  invites: Invite[];
  dms: Record<string, unknown>[];
  creates: { channelId: string; body: Record<string, unknown> }[];
  openedDms: string[];
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-invite-scope-vite-"));
  vite = await createServer({ cacheDir, logLevel: "error", appType: "spa", server: { middlewareMode: true, hmr: false } });
  const server = createHttpServer(vite.middlewares);
  http = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  origin = `http://127.0.0.1:${address.port}`;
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

const MAC_AND_CLIPBOARD = `
(() => {
  Object.defineProperty(navigator, "platform", { configurable: true, get: () => "MacIntel" });
  window.__copies = [];
  window.ClipboardItem = class { constructor(parts) { this.parts = parts; } };
  const clipboard = {
    write: async (items) => { window.__copies.push(await (await items[0].parts["text/plain"]).text()); },
    writeText: async (text) => { window.__copies.push(String(text)); },
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => clipboard });
})();
`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const refuse = (route: Route, status: number, name: string) =>
  json(route, { error: { code: name, message: "x" } }, status);

async function openApp(rig: Rig, options: Options = {}): Promise<{ context: BrowserContext; page: Page; backend: Backend }> {
  const viewport = options.viewport ?? { width: 1280, height: 860 };
  const classifications = options.classifications === undefined ? (["team", "personal"] as const) : options.classifications;
  const canRegister = options.canRegister ?? true;
  const withSeatRequest = options.withSeatRequest ?? true;

  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: "ko-KR",
    colorScheme: options.scheme ?? "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const backend: Backend = { bots: [], invites: [], dms: [], creates: [], openedDms: [] };
  const baseChannels = [
    { id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
  ];

  const wireInvite = (one: Invite) => {
    const row = backend.bots.find((held) => held.n === one.n)!;
    return {
      id: one.id,
      connectionId: connectionId(one.n),
      agentMemberId: agentId(one.n),
      channelId: one.channelId,
      approvedScopes: row.scopes,
      entry: "direct",
      status: one.status,
      invitedByMemberId: row.owner,
      createdAtMs: one.createdAtMs,
      expiresAtMs: one.createdAtMs + HOUR,
      ...(one.classification ? { classification: one.classification } : {}),
      ...(one.enteredAtMs === undefined ? {} : { enteredAtMs: one.enteredAtMs }),
    };
  };

  const person = (id: string, displayName: string, handle: string, role: string, channelIds = [GENERAL]) => ({
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role,
    displayName,
    handle,
    channelCount: channelIds.length,
    channelIds,
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  });

  const roster = () => [
    person(ME, "이서연", "seoyeon", "owner"),
    person(PEER, "박도윤", "doyun", "admin"),
    ...backend.bots.map((row) => ({
      ...person(agentId(row.n), row.name, row.handle, "member", row.status === "active" ? row.approved : []),
      kind: "agent",
      ownerHumanId: row.owner,
      owner: { id: row.owner, displayName: "이서연" },
      brain: "external",
      callableBy: row.classification === "personal" ? "owner_only" : "everyone",
      executionPlace: "external_connection",
      classification: row.classification,
      classificationStatus: "classified",
    })),
  ];

  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path === "/v1/auth/login") {
      return json(route, {
        accessToken: "fixture",
        refreshToken: "fixture",
        member: { id: ME, workspaceId: WS, kind: "human", displayName: "이서연", handle: "seoyeon" },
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
    if (path.endsWith("/members/me/personal-external-registration")) {
      return json(route, { canRegister });
    }
    const create = /\/channels\/([^/]+)\/agent-invites$/.exec(path);
    if (create && method === "POST") {
      const body = request.postDataJSON() as { displayName: string; handle: string; classification?: "team" | "personal" };
      backend.creates.push({ channelId: create[1]!, body });
      if (body.classification === "personal" && !canRegister) {
        return refuse(route, 403, "personal_external_connections_disabled");
      }
      const n = backend.bots.length + 1;
      const classification = body.classification === "personal" ? "personal" : "team";
      backend.bots.push({
        n,
        name: body.displayName,
        handle: body.handle,
        owner: ME,
        status: "pairing_pending",
        classification,
        scopes: BASE_SCOPES,
        approved: classification === "personal" ? [] : [create[1]!],
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
      const made: Invite = {
        id: inviteId(backend.invites.length + 1),
        n,
        channelId: create[1]!,
        ...(classifications ? { classification } : {}),
        status: "pending",
        createdAtMs: Date.now(),
      };
      backend.invites.push(made);
      return json(route, { invite: wireInvite(made), code: inviteCode(made.id) }, 201);
    }
    const oneInvite = /\/agent-invites\/([^/]+)$/.exec(path);
    if (oneInvite && method === "GET") {
      const held = backend.invites.find((row) => row.id === oneInvite[1]);
      return held ? json(route, { invite: wireInvite(held) }) : refuse(route, 404, "not_found");
    }
    if (path.endsWith("/agent-invites")) {
      const only = url.searchParams.get("channelId");
      return json(route, {
        invites: backend.invites.filter((row) => row.channelId === only).map(wireInvite).reverse(),
      });
    }
    const seatReq = /\/hosted-agent-connections\/([^/]+)\/seat-requests$/.exec(path);
    if (seatReq && method === "GET") {
      const row = backend.bots.find((bot) => connectionId(bot.n) === seatReq[1]);
      if (!row || row.classification !== "personal" || !withSeatRequest) {
        return json(route, { connectionId: seatReq[1], seatRequests: [] });
      }
      return json(route, {
        connectionId: seatReq[1],
        seatRequests: [
          {
            seatRequestId: `sr-${row.n}`,
            channelId: GENERAL,
            status: "pending",
            requestedAt: "2026-12-30T00:00:00Z",
            decidedAt: null,
          },
        ],
      });
    }
    if (path.endsWith("/hosted-agent-connections")) {
      return json(route, {
        connections: backend.bots.map((row) => ({
          id: connectionId(row.n),
          agentMemberId: agentId(row.n),
          status: row.status,
          authMode: "static_bearer",
          audience: "/v1/mcp/agent-port",
          approvedChannelIds: row.status === "active" ? row.approved : [],
          approvedScopes: row.status === "active" ? row.scopes : [],
          createdAtMs: row.createdAtMs,
          updatedAtMs: row.updatedAtMs,
          classification: row.classification,
        })),
        oauthAvailable: true,
      });
    }
    if (path.endsWith("/dms") && method === "POST") {
      const { memberId } = request.postDataJSON() as { memberId: string };
      backend.openedDms.push(memberId);
      const found = backend.bots.find((row) => agentId(row.n) === memberId);
      const id = dmId(found?.n ?? 1);
      const channel = { id, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, memberId] };
      if (!backend.dms.some((row) => row.id === id)) backend.dms.push(channel);
      return json(route, { channel });
    }
    if (path.endsWith("/settings")) {
      return json(route, { settings: { member_personal_hosted_connections: canRegister } });
    }
    if (path.endsWith("/channels")) return json(route, { channels: [...baseChannels, ...backend.dms] });
    const consent = aiConsentOff(path, request.method());
    if (consent) return json(route, consent);
    if (path.endsWith("/roster")) return json(route, { members: roster() });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/pins")) return json(route, { pins: [] });
    if (path.endsWith("/inbox")) return json(route, { items: [], nextCursor: null, unreadCount: 0, todoCount: 0 });
    if (path.endsWith("/approvals")) return json(route, { approvals: [] });
    if (path.endsWith("/messages")) return json(route, { messages: [] });
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    if (path.endsWith("/hosted-team-agents/addable")) return refuse(route, 409, "hosted_delivery_disabled");
    if (path.endsWith(`/workspaces/${WS}`)) {
      return json(route, {
        workspace: {
          id: WS,
          slug: "saebyeok",
          name: "새벽팀",
          updatedAtMs: 1,
          roleLabels: {},
          welcomeAgentMemberId: null,
          welcomePrompt: "",
          subscriptionAgentsEnabled: false,
          agentInvitesEnabled: true,
          ...(classifications !== null ? { agentInviteClassifications: [...classifications] } : {}),
        },
      });
    }
    return json(route, {});
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript({ content: MAC_AND_CLIPBOARD });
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
  if (await page.getByTestId("onboarding-welcome").isVisible()) await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill("seoyeon@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();

  await page.locator(`[data-testid="channel-item"][data-channel-id="${GENERAL}"]`).click();
  await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, GENERAL);
  await page.getByTestId("channel-member-count").waitFor();
  // 좁은 폭에서는 목록이 화면 밖의 서랍에 있다. 채널에 들어간 뒤에 그 폭으로 좁힌다.
  await page.setViewportSize(viewport);
  return { context, page, backend };
}

async function openMuseInvite(page: Page) {
  if (!(await page.getByTestId("channel-member-add").isVisible())) {
    await page.getByTestId("channel-member-count").click();
  }
  await page.getByTestId("channel-member-add").click();
  await page.getByTestId("add-member-tab-agents").click();
  await page.getByTestId("agent-invite-muse").click();
  await page.getByTestId("agent-invite-dialog").waitFor();
}

const comeBack = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    dialog: (() => {
      const el = document.querySelector<HTMLElement>('[data-testid="agent-invite-dialog"]');
      return el ? el.scrollWidth - el.clientWidth : 0;
    })(),
  }));
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.dialog).toBeLessThanOrEqual(1);
}

describe.skipIf(ENGINES.length === 0)("초대 「팀 모두 / 나만」 브라우저 흐름 (#8092)", () => {
  it.each([
    { label: "1280 · 밝게", viewport: { width: 1280, height: 860 }, scheme: "light" as const },
    { label: "390 · 어둡게", viewport: { width: 390, height: 844 }, scheme: "dark" as const },
  ])("$label: 고르기 → 만들기 → 들어옴 → 승인 대기 줄 + 1:1 열기", async ({ viewport, scheme }) => {
    for (const rig of rigs) {
      const { context, page, backend } = await openApp(rig, { viewport, scheme, withSeatRequest: true });
      try {
        await openMuseInvite(page);
        await page.getByTestId("agent-invite-scope").waitFor();
        expect(await page.getByTestId("agent-invite-scope").textContent()).toContain("누가 부르나요 · 팀 모두");
        await assertNoHorizontalOverflow(page);

        await page.getByTestId("agent-invite-scope-change").click();
        await page.getByTestId("agent-invite-scope-personal").click();
        expect(await page.getByTestId("agent-invite-scope").textContent()).toContain("누가 부르나요 · 나만");

        await page.getByTestId("agent-invite-copy").click();
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toHaveLength(1);
        expect(backend.creates[0]?.body.classification).toBe("personal");

        // 에이전트가 1:1로 들어온 상태를 서버에 반영하고 돌아옴 이벤트를 보낸다.
        const made = backend.invites[0]!;
        made.status = "entered";
        made.enteredAtMs = Date.now();
        backend.bots[0]!.status = "active";
        await comeBack(page);

        await page.getByTestId("agent-invite-open-dm").waitFor();
        await page.getByTestId("agent-invite-seat-pending").waitFor();
        expect(await page.getByTestId("agent-invite-entered").textContent()).toContain("이서연 · 나만");
        expect(await page.getByTestId("agent-invite-seat-pending").textContent()).toContain("#general에는 승인을 기다려요");
        await assertNoHorizontalOverflow(page);

        await page.getByTestId("agent-invite-open-dm").click();
        await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, dmId(1));
        expect(backend.openedDms).toEqual([agentId(1)]);
      } finally {
        await context.close();
      }
    }
  }, 180_000);

  it("앉히기 요청이 없으면 승인 대기 줄 없이 「1:1 열기」만 선다", async () => {
    for (const rig of rigs) {
      const { context, page, backend } = await openApp(rig, { withSeatRequest: false });
      try {
        await openMuseInvite(page);
        await page.getByTestId("agent-invite-scope-change").click();
        await page.getByTestId("agent-invite-scope-personal").click();
        await page.getByTestId("agent-invite-copy").click();
        await page.getByTestId("agent-invite-preview").waitFor();

        backend.invites[0]!.status = "entered";
        backend.invites[0]!.enteredAtMs = Date.now();
        backend.bots[0]!.status = "active";
        await comeBack(page);

        await page.getByTestId("agent-invite-open-dm").waitFor();
        expect(await page.getByTestId("agent-invite-seat-pending").count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  }, 180_000);

  it("등록 꺼짐(canRegister=false): 「나만」이 잠기고 「워크스페이스 설정에서 켜기」가 스위치에 초점을 맞춘다", async () => {
    for (const rig of rigs) {
      const { context, page } = await openApp(rig, { canRegister: false });
      try {
        await openMuseInvite(page);
        await page.getByTestId("agent-invite-scope-change").click();
        await page.getByTestId("agent-invite-scope-personal").waitFor();
        expect(await page.getByTestId("agent-invite-scope-personal").getAttribute("aria-disabled")).toBe("true");
        expect(await page.getByTestId("agent-invite-scope-settings").textContent()).toContain(
          "워크스페이스 설정에서 켜기"
        );
        await page.getByTestId("agent-invite-scope-settings").click();
        await page.waitForFunction(() =>
          window.location.hash.includes("/settings?section=workspace&focus=member-registration")
        );
        await page.getByTestId("workspace-member-registration-card").waitFor();
        expect(await page.getByTestId("workspace-member-registration-card").textContent()).toContain(
          "멤버가 「나만」 쓰는 외부 에이전트를 연결하도록 허용"
        );
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("data-testid") === "workspace-member-registration"
        );
        const inView = await page.evaluate(() => {
          const viewport = document.querySelector<HTMLElement>("[data-settings-scroll-viewport]");
          const card = document.querySelector<HTMLElement>('[data-testid="workspace-member-registration-card"]');
          if (!viewport || !card) return false;
          const vr = viewport.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          return cr.top >= vr.top && cr.bottom <= vr.bottom;
        });
        expect(inView).toBe(true);

        // 보통으로 워크스페이스 설정을 열 때는 스위치에 초점이 가지 않는다.
        await page.getByTestId("settings-back-to-app").click();
        await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, GENERAL);
        await page.evaluate(() => {
          window.location.hash = "#/settings?section=workspace";
        });
        await page.getByTestId("workspace-member-registration-card").waitFor();
        expect(
          await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
        ).not.toBe("workspace-member-registration");
      } finally {
        await context.close();
      }
    }
  }, 180_000);

  it("옛 서버(능력 칸 없음): 고르개가 없고 요청에 classification 칸을 싣지 않는다", async () => {
    for (const rig of rigs) {
      const { context, page, backend } = await openApp(rig, { classifications: null });
      try {
        await openMuseInvite(page);
        expect(await page.getByTestId("agent-invite-scope").count()).toBe(0);
        await page.getByTestId("agent-invite-copy").click();
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toHaveLength(1);
        expect("classification" in (backend.creates[0]?.body ?? {})).toBe(false);
      } finally {
        await context.close();
      }
    }
  }, 180_000);
});
