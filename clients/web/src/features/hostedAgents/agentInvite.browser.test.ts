import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #8153 — 채널에서 시작한 에이전트 초대(ADR-0162 증보 18 AO-3의 IV-U1 · U2 · U3 · U4 · U6 · U7 · U8).
// 실제 앱을 눌러 가며 **누르기 5 · 글자 0 · 복사 1** 을 넘으면 실패한다. 수는 페이지 안의 귀가 센다.
//
// 가짜 클립보드는 `write`(글을 약속으로 받는 꼴)를 가졌다. 맥 앱의 WebKit은 답을 기다린 뒤의 복사를 거절하므로, 「누른 순간
// 걸었는가」를 서버가 답한 때와 견줘 본다. 실제 WKWebView의 클립보드는 이 시험이 증명하지 않는다.
//
// 화면 남기기: `INVITE_SHOTS=<폴더>` 를 주면 장면마다 밝은 · 어두운 테마로 찍는다.
// =============================================================================

const SHOTS = process.env.INVITE_SHOTS ?? "";
const SCHEMES = SHOTS ? (["light", "dark"] as const) : (["light"] as const);

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const COMETTO = "00000000-0000-7000-8000-000000000103";
const GENERAL = "00000000-0000-7000-8000-0000000002a1";
const DESIGN = "00000000-0000-7000-8000-0000000002b2";
const HIDDEN = "00000000-0000-7000-8000-0000000002c3";
const agentId = (n: number) => `0199aaaa-0000-7000-8000-0000000003d${n}`;
const connectionId = (n: number) => `0199aaaa-0000-7000-8000-0000000005c${n}`;
const inviteId = (n: number) => `0199aaaa-0000-7000-8000-0000000006e${n}`;
const code = (n: number) => `fixture-invite-code-${n}`;
const HOUR = 3_600_000;

const channels = [
  { id: DESIGN, workspaceId: WS, kind: "public", name: "디자인", muted: false, browseListed: true },
  { id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
  { id: HIDDEN, workspaceId: WS, kind: "private", name: "인사", muted: false, browseListed: false },
];

function person(id: string, displayName: string, handle: string, role: string) {
  return {
    id, workspaceId: WS, kind: "human", status: "active", role, displayName, handle,
    channelCount: channels.length, channelIds: channels.map((channel) => channel.id), capabilities: [],
    createdAtMs: 0, updatedAtMs: 0,
  };
}

interface Seat {
  invite: Record<string, unknown> & { id: string; status: string; agentMemberId: string; channelId: string };
  name: string;
  handle: string;
  agent: number;
  connection: string;
}

interface Backend {
  seats: Seat[];
  creates: Record<string, unknown>[];
  renews: number;
  cancels: number;
  disconnects: string[];
  listReads: number;
  /** 만들기의 답이 나간 때. */
  answeredAt: number;
  redeem: (pasted: string) => boolean;
  enter: () => void;
}

interface Options {
  channelId?: string;
  locale?: string;
  scheme?: "light" | "dark";
  /** `agentInvitesEnabled`. `undefined`면 옛 서버처럼 칸이 없다. */
  enabled?: boolean;
  role?: string;
  seats?: Seat[];
  /** 첫 만들기는 서버에 남지만 답이 오지 않는다. */
  loseFirstAnswer?: boolean;
  clipboardBlocked?: boolean;
  /** 창을 여는 사이 서버의 스위치가 꺼졌다. */
  switchedOff?: boolean;
  arrivalOf?: Seat;
}

function seat(n: number, over: Record<string, unknown> = {}, name = "Hermes", handle = "hermes", connection = "pairing_pending"): Seat {
  const createdAtMs = Date.now() - 60_000;
  return {
    invite: {
      id: inviteId(n), connectionId: connectionId(n), agentMemberId: agentId(n), channelId: GENERAL, approvedScopes: [],
      entry: "direct", status: "pending", invitedByMemberId: ME, createdAtMs, expiresAtMs: createdAtMs + HOUR, ...over,
    },
    name, handle, agent: n, connection,
  };
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-agent-invite-vite-"));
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
});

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
  })();
`;

const EFFORT = `
(() => {
  const effort = { on: false, presses: [], characters: 0, copies: [], heldAt: [], urls: [], blocked: false };
  window.__effort = effort;
  document.addEventListener("click", (event) => {
    if (!effort.on || !event.isTrusted) return;
    const hit = event.target instanceof Element ? event.target.closest("button, a, input, label, summary") : null;
    effort.presses.push(hit?.getAttribute("data-testid") ?? hit?.textContent?.trim() ?? "?");
  }, true);
  document.addEventListener("beforeinput", (event) => {
    if (effort.on) effort.characters += (event.data ?? "").length || 1;
  }, true);
  window.ClipboardItem = class { constructor(parts) { this.parts = parts; } };
  const refuse = () => { if (effort.blocked) throw new DOMException("blocked", "NotAllowedError"); };
  const clipboard = {
    write: async (items) => {
      effort.heldAt.push(Date.now());
      refuse();
      effort.copies.push(await (await items[0].parts["text/plain"]).text());
    },
    writeText: async (text) => { refuse(); effort.copies.push(String(text)); },
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => clipboard });
  for (const name of ["pushState", "replaceState"]) {
    const original = history[name].bind(history);
    history[name] = (...args) => { original(...args); if (effort.on) effort.urls.push(location.href); };
  }
})();
`;

interface Effort {
  presses: string[];
  characters: number;
  copies: string[];
  heldAt: number[];
  urls: string[];
  blocked: boolean;
}
const readEffort = (page: Page) => page.evaluate(() => (window as unknown as { __effort: Effort }).__effort);

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function openChannel(rig: Rig, options: Options = {}): Promise<{ context: BrowserContext; page: Page; backend: Backend }> {
  const channelId = options.channelId ?? GENERAL;
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: options.locale ?? "ko-KR",
    colorScheme: options.scheme ?? "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const backend: Backend = {
    seats: options.seats ?? [],
    creates: [], renews: 0, cancels: 0, disconnects: [], listReads: 0, answeredAt: 0,
    redeem: (pasted) => {
      const held = backend.seats.find((row) => row.invite.status === "pending" && pasted.includes(`${row.invite.id}#`));
      if (!held) return false;
      held.invite.status = "redeemed";
      held.connection = "detected";
      return true;
    },
    enter: () => {
      for (const held of backend.seats.filter((row) => row.invite.status === "redeemed")) {
        held.invite.status = "entered";
        held.invite.enteredAtMs = Date.now();
        held.connection = "active";
      }
    },
  };
  const connections = () =>
    backend.seats.map((row) => ({
      id: row.invite.connectionId, agentMemberId: row.invite.agentMemberId, status: row.connection, authMode: "static_bearer",
      audience: "/v1/mcp/agent-port", approvedChannelIds: row.connection === "active" ? [row.invite.channelId] : [],
      approvedScopes: [], inviteId: row.invite.id, createdAtMs: 1, updatedAtMs: 1,
    }));
  const roster = () => {
    const agents = new Map(backend.seats.map((row) => [row.invite.agentMemberId, row]));
    return [
      person(ME, "한지후", "jihu", options.role ?? "owner"),
      person(PEER, "박서연", "seoyeon", "member"),
      { ...person(COMETTO, "코메토", "cometto", "member"), kind: "agent", defaultIdentity: true },
      ...[...agents.values()].map((row) => ({
        ...person(row.invite.agentMemberId, row.name, row.handle, "member"),
        kind: "agent",
        channelIds: row.connection === "active" ? [row.invite.channelId] : [],
      })),
    ];
  };

  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/v1/auth/login") {
      return json(route, {
        accessToken: "fixture", refreshToken: "fixture",
        member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
        realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
      });
    }
    if (path === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (path === "/v1/auth/realtime-token") {
      return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: ME });
    }
    const create = /\/channels\/([^/]+)\/agent-invites$/.exec(path);
    if (create && method === "POST") {
      const body = request.postDataJSON() as { displayName: string; handle: string };
      backend.creates.push(body);
      if (options.switchedOff) return json(route, { error: { code: "agent_invites_disabled", message: "x" } }, 409);
      if (create[1] === HIDDEN) return json(route, { error: { code: "channel_not_eligible", reason: "not_listed", message: "x" } }, 409);
      if (roster().some((member) => member.handle === body.handle)) {
        return json(route, { error: { code: "agent_handle_taken", message: "x" } }, 409);
      }
      const n = backend.seats.length + 1;
      const made = seat(n, { channelId: create[1], createdAtMs: Date.now(), expiresAtMs: Date.now() + HOUR }, body.displayName, body.handle);
      backend.seats.push(made);
      if (options.loseFirstAnswer && backend.creates.length === 1) return route.abort("connectionreset");
      // 답은 늦게 온다. 그동안 누른 자리의 권한이 살아 있기를 기대하면 안 된다.
      await new Promise((resolve) => setTimeout(resolve, 300));
      backend.answeredAt = Date.now();
      return json(route, { invite: made.invite, code: code(n) }, 201);
    }
    const one = /\/agent-invites\/([^/]+)(\/renew|\/cancel)?$/.exec(path);
    if (one) {
      const held = backend.seats.find((row) => row.invite.id === one[1]);
      if (!held) return json(route, { error: { code: "not_found", message: "x" } }, 404);
      if (one[2] === "/cancel") {
        backend.cancels += 1;
        held.invite.status = "cancelled";
        return json(route, { invite: held.invite });
      }
      if (one[2] === "/renew") {
        backend.renews += 1;
        held.invite.status = "cancelled";
        const n = backend.seats.length + 1;
        const next = seat(n, { agentMemberId: held.invite.agentMemberId, connectionId: held.invite.connectionId, createdAtMs: Date.now(), expiresAtMs: Date.now() + HOUR }, held.name, held.handle);
        backend.seats.push(next);
        return json(route, { invite: next.invite, code: code(n) }, 201);
      }
      return json(route, { invite: held.invite });
    }
    if (path.endsWith("/agent-invites")) {
      backend.listReads += 1;
      return json(route, { invites: backend.seats.map((row) => row.invite).reverse() });
    }
    const disconnect = /\/hosted-agent-connections\/([^/]+)\/disconnect$/.exec(path);
    if (disconnect) {
      backend.disconnects.push(disconnect[1] ?? "");
      for (const row of backend.seats) if (row.invite.connectionId === disconnect[1]) row.connection = "cleanup_pending";
      return json(route, { connection: connections()[0], cleanupArtifacts: [], startedNow: true });
    }
    if (path.endsWith("/hosted-agent-connections")) return json(route, { connections: connections() });
    if (path === "/v1/provider/effort-table") {
      return json(route, { schema: "momo.provider.effort_table.v0", levels: ["low"], fallback: { efforts: ["low"], defaultEffort: "low" }, providers: [] });
    }
    if (path.endsWith("/profile")) return json(route, { error: { code: "not_found", message: "none" } }, 404);
    if (path.endsWith("/hosted-team-agents/addable")) return json(route, { error: { code: "hosted_delivery_disabled", message: "off" } }, 409);
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/roster")) return json(route, { members: roster() });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/pins")) return json(route, { pins: [] });
    if (path.endsWith("/messages")) {
      const id = /\/channels\/([^/]+)\//.exec(path)?.[1]?.toLowerCase() ?? "";
      const at = Date.now() - 600_000;
      const base = (seq: number) => ({
        id: `0199cccc-0000-7000-8000-${id.slice(-8)}000${seq}`, channelId: id, seq, hlcTs: at + seq, hlcCount: 0, state: "sent", createdAtMs: at + seq,
      });
      const arrived = options.arrivalOf;
      return json(route, {
        messages: [
          { ...base(1), authorMemberId: PEER, type: "text", body: "이번 주 배포 순서 정리해 둘게요." },
          { ...base(2), authorMemberId: ME, type: "text", body: "Hermes한테 맡겨 볼게요." },
          ...(arrived
            ? [
                {
                  ...base(3), authorMemberId: ME, type: "system", body: "「Hermes」 에이전트가 초대를 받고 들어왔어요.",
                  props: {
                    source: "server.agent_invite.v1", agent_invite_id: arrived.invite.id,
                    agent_member_id: arrived.invite.agentMemberId, invited_by_member_id: ME,
                  },
                },
                { ...base(4), authorMemberId: arrived.invite.agentMemberId, type: "text", body: "안녕하세요, Hermes예요." },
              ]
            : []),
        ],
      });
    }
    if (path.endsWith(`/workspaces/${WS}`)) {
      return json(route, {
        workspace: {
          id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "",
          subscriptionAgentsEnabled: false, ...(options.enabled === undefined ? {} : { agentInvitesEnabled: options.enabled }),
        },
      });
    }
    return json(route, {});
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript({ content: EFFORT });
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
  await page.getByTestId("login-email").fill("jihu@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();
  await page.locator(`[data-testid="channel-item"][data-channel-id="${channelId}"]`).click();
  await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, channelId);
  await page.getByTestId("channel-member-count").waitFor({ state: "visible" });
  await page.evaluate((blocked) => {
    const effort = (window as unknown as { __effort: { on: boolean; blocked: boolean } }).__effort;
    effort.on = true;
    effort.blocked = blocked;
  }, options.clipboardBlocked === true);
  return { context, page, backend };
}

const press = (page: Page, testId: string) => page.getByTestId(testId).click();
/** 돌아온 탭은 기다리던 상태를 바로 다시 묻는다. */
const comeBack = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));

async function openAgentsTab(page: Page) {
  await press(page, "channel-member-count");
  await press(page, "channel-member-add");
  await press(page, "add-member-tab-agents");
}

async function shot(page: Page, rig: Rig, name: string, options: Options) {
  if (!SHOTS || rig.engine !== "chromium") return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}-${(options.locale ?? "ko-KR").slice(0, 2)}-${options.scheme ?? "light"}.png`) });
}

async function each(options: Options | (() => Options), run: (rig: Rig, opened: Awaited<ReturnType<typeof openChannel>>, options: Options) => Promise<void>) {
  for (const rig of rigs) {
    for (const scheme of SCHEMES) {
      const chosen = { ...(typeof options === "function" ? options() : options), scheme };
      const opened = await openChannel(rig, chosen);
      try {
        await run(rig, opened, chosen);
      } finally {
        await opened.context.close();
      }
    }
  }
}

describe("채널에서 시작한 에이전트 초대 (#8153)", () => {
  it.each(["ko-KR", "en-US"])(
    "%s: 누르기 5 · 글자 0 · 복사 1로 초대가 복사되고, 들어오면 창이 말한다",
    async (locale) => {
      await each({ enabled: true, locale }, async (rig, { page, backend }, options) => {
        const seen: string[] = [];
        const look = async (name: string) => {
          seen.push(await page.getByRole("dialog").last().innerText());
          await shot(page, rig, name, options);
        };
        await openAgentsTab(page);
        await page.getByTestId("agent-invite-hermes").waitFor();
        expect(await page.getByTestId("agent-invite-team").innerText()).toContain("@cometto");
        expect(await page.getByTestId("quick-add-empty-connect").count(), "옛 안내는 없다").toBe(0);
        await look("w1");
        await press(page, "agent-invite-hermes");
        await page.getByTestId("agent-invite-copy").waitFor();
        await look("w2");
        await page.waitForTimeout(200);
        expect(backend.creates, "창을 연 것만으로는 만들지 않는다").toEqual([]);

        await press(page, "agent-invite-copy");
        await page.getByTestId("agent-invite-preview").waitFor();
        const effort = await readEffort(page);
        expect(effort.presses.length, `${rig.engine}: ${effort.presses.join(" → ")}`).toBe(5);
        expect(effort.characters).toBe(0);
        expect(effort.copies).toHaveLength(1);
        expect(effort.heldAt[0], "답이 오기 전, 누른 자리에서 클립보드를 건다").toBeLessThan(backend.answeredAt);
        expect(backend.creates).toEqual([{ displayName: "Hermes", handle: "hermes" }]);
        const [sentence, address] = (effort.copies[0] ?? "").split("\n");
        expect(sentence).toContain("#general");
        expect(address).toBe(`${origin}/v1/agent-invites/${inviteId(1)}#${code(1)}`);

        // 코드는 화면 · 주소창 · 저장소에 없다.
        await look("w3");
        const kept = await page.evaluate(() =>
          [document.documentElement.outerHTML, location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage), JSON.stringify(history.state)].join("\n")
        );
        expect(kept).not.toContain(code(1));
        expect(effort.urls.join("\n")).not.toContain(code(1));

        expect(backend.redeem(effort.copies[0] ?? ""), "붙인 글로 들어올 수 있다").toBe(true);
        await comeBack(page);
        await page.getByTestId("agent-invite-preview").waitFor({ state: "detached" });
        await look("joining");
        backend.enter();
        await comeBack(page);
        await page.getByTestId("agent-invite-entered").waitFor();
        await expect.poll(() => page.getByTestId("agent-invite-entered").innerText()).toContain("@hermes");
        await look("entered");
        await press(page, "agent-invite-close");
        await page.getByTestId("agent-invite-dialog").waitFor({ state: "detached" });
        if (locale === "en-US") {
          const words = [...seen, ...effort.copies].join("\n").replaceAll(/한지후|박서연|코메토|디자인|새벽팀/g, "");
          expect(words.match(/[^\n]*[가-힣][^\n]*/g) ?? []).toEqual([]);
        }
      });
    },
    300_000
  );

  it.each([{ enabled: false }, { enabled: undefined }])(
    "초대를 꺼 둔 서버와 옛 서버($enabled)에는 초대가 없고 묻지도 않는다",
    async ({ enabled }) => {
      await each({ enabled }, async (_rig, { page, backend }) => {
        await openAgentsTab(page);
        await page.getByTestId("quick-add-empty-connect").waitFor();
        expect(await page.locator('[data-testid^="agent-invite-"]').count()).toBe(0);
        expect(backend.listReads).toBe(0);
        await press(page, "quick-add-empty-connect");
        await page.getByTestId("guide-connect-generic").waitFor();
      });
    },
    200_000
  );

  it("창을 닫은 뒤에도 목록에서 찾아 취소하고, 끝난 초대는 새로 복사한다", async () => {
    await each(
      () => ({ enabled: true, seats: [seat(1), seat(2, { status: "expired", expiresAtMs: Date.now() - 1_000 }, "에이전트", "agent", "expired")] }),
      async (rig, { page, backend }, options) => {
        await openAgentsTab(page);
        const row = (phase: string) => page.locator(`[data-testid="agent-invite-row"][data-phase="${phase}"]`);
        await row("waiting").waitFor();
        await shot(page, rig, "rows", options);
        await row("expired").getByTestId("agent-invite-open").click();
        await page.getByTestId("agent-invite-ended").waitFor();
        await shot(page, rig, "w5-expired", options);
        await press(page, "agent-invite-renew");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.renews).toBe(1);
        expect((await readEffort(page)).copies[0]).toContain(`${inviteId(3)}#${code(3)}`);
        await press(page, "agent-invite-close");

        await openAgentsTabAgain(page);
        await row("waiting").filter({ hasText: "Hermes" }).getByTestId("agent-invite-open").click();
        await page.getByTestId("agent-invite-cancel").waitFor();
        expect(await page.getByTestId("agent-invite-preview").count(), "닫은 창의 코드는 다시 보이지 않는다").toBe(0);
        await shot(page, rig, "waiting-reopened", options);
        await press(page, "agent-invite-cancel");
        await page.locator('[data-testid="agent-invite-ended"][data-phase="cancelled"]').waitFor();
        expect(backend.cancels).toBe(1);
        expect(backend.creates).toEqual([]);
      }
    );
  }, 200_000);

  it("두 번 쓰인 초대는 내보낸 뒤에만 새 초대 한 장을 열고, 「맞아요」는 아무것도 바꾸지 않는다", async () => {
    await each(
      () => ({ enabled: true, seats: [seat(1, { status: "entered", enteredAtMs: Date.now() - 30_000, reusedAtMs: Date.now() }, "Hermes", "hermes", "active")] }),
      async (rig, { page, backend }, options) => {
        const open = async () => {
          await page.locator('[data-testid="agent-invite-row"][data-phase="reused"]').getByTestId("agent-invite-open").click();
          await page.getByTestId("agent-invite-correct").waitFor();
        };
        await openAgentsTab(page);
        await open();
        await shot(page, rig, "w5-reused", options);
        await press(page, "agent-invite-correct");
        expect(backend.disconnects).toEqual([]);
        await openAgentsTabAgain(page);
        await open();
        await press(page, "agent-invite-evict-and-invite");
        await page.getByTestId("agent-invite-copy").waitFor();
        expect(backend.disconnects).toEqual([connectionId(1)]);
        expect(await page.getByTestId("agent-invite-dialog").innerText()).toContain("Hermes 초대");
        expect(backend.creates).toEqual([]);
        await press(page, "agent-invite-copy");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toEqual([{ displayName: "Hermes", handle: "hermes-2" }]);
      }
    );
  }, 200_000);

  it("답을 잃으면 같은 에이전트를 하나 더 만들지 않고, 남은 초대를 새로 복사한다", async () => {
    await each({ enabled: true, loseFirstAnswer: true }, async (_rig, { page, backend }) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-hermes");
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(backend.creates).toHaveLength(1);
      expect(backend.renews).toBe(1);
      expect((await readEffort(page)).copies).toEqual([expect.stringContaining(`#${code(2)}`)]);
    });
  }, 200_000);

  it("복사가 막히면 그렇게 말하고, 다시 복사는 새로 만들지 않는다", async () => {
    await each({ enabled: true, clipboardBlocked: true }, async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-grok");
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-copy-failed").waitFor();
      await shot(page, rig, "copy-failed", options);
      await page.evaluate(() => {
        (window as unknown as { __effort: { blocked: boolean } }).__effort.blocked = false;
      });
      await press(page, "agent-invite-copy-again");
      await page.getByTestId("agent-invite-copy-failed").waitFor({ state: "detached" });
      await expect.poll(() => page.getByTestId("agent-invite-copy-again").innerText()).toBe("복사했어요");
      expect(backend.creates).toHaveLength(1);
      expect((await readEffort(page)).copies).toEqual([expect.stringContaining(`#${code(1)}`)]);
    });
  }, 200_000);

  it("초대할 수 없는 채널은 까닭을 말하고 다른 채널이나 지금의 연결 창으로 이어진다", async () => {
    await each({ enabled: true, channelId: HIDDEN }, async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-generic");
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-blocked").waitFor();
      await shot(page, rig, "blocked", options);
      expect((await readEffort(page)).copies).toEqual([]);
      await press(page, "agent-invite-channel-change");
      await page.getByTestId("agent-invite-channel-choice").filter({ hasText: "디자인" }).click();
      await page.getByTestId("agent-invite-blocked").waitFor({ state: "detached" });
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(backend.seats[0]?.invite.channelId).toBe(DESIGN);
      expect((await readEffort(page)).copies[0]).toContain("#디자인");
    });
  }, 200_000);

  it("그 사이 스위치가 꺼졌으면 지금의 연결 창으로 간다", async () => {
    await each({ enabled: true, switchedOff: true }, async (_rig, { page }) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-grok");
      await press(page, "agent-invite-copy");
      await page.getByTestId("hosted-agent-wizard").waitFor();
      expect(await page.getByTestId("agent-invite-dialog").count()).toBe(0);
      expect((await readEffort(page)).copies).toEqual([]);
    });
  }, 200_000);

  it("관리자가 아니면 잠기고 까닭이 보인다", async () => {
    await each({ enabled: true, role: "member" }, async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("agent-invite-locked").waitFor();
      await shot(page, rig, "member", options);
      await page.getByTestId("agent-invite-hermes").click({ force: true });
      await page.waitForTimeout(200);
      expect(await page.getByTestId("agent-invite-dialog").count()).toBe(0);
      expect(backend.listReads).toBe(0);
    });
  }, 200_000);

  it("도착 줄은 이름으로 말하고, 관리자가 한 번 확인한 뒤 내보내면 단추가 사라진다", async () => {
    const arrived = () => seat(1, { status: "entered", enteredAtMs: Date.now() }, "Hermes", "hermes", "active");
    await each(
      () => {
        const one = arrived();
        // 스위치가 꺼진 뒤에도 이미 들어온 에이전트의 줄은 그대로다.
        return { enabled: false, seats: [one], arrivalOf: one };
      },
      async (rig, { page, backend }, options) => {
        const line = page.locator('[data-testid="system-line"]');
        await line.waitFor();
        await expect.poll(() => line.innerText()).toBe("한지후 님이 Hermes를 초대했어요 · 내보내기");
        await shot(page, rig, "arrival", options);
        await press(page, "agent-invite-evict");
        await page.getByTestId("agent-invite-evict-confirm").waitFor();
        await shot(page, rig, "evict", options);
        await page.waitForTimeout(700);
        await press(page, "agent-invite-evict-confirm-confirm");
        await page.getByTestId("agent-invite-evict").waitFor({ state: "detached" });
        expect(backend.disconnects).toEqual([connectionId(1)]);
        expect(await line.innerText()).toBe("한지후 님이 Hermes를 초대했어요");
      }
    );
    await each(
      () => {
        const one = arrived();
        return { role: "member", seats: [one], arrivalOf: one };
      },
      async (_rig, { page }) => {
        await page.locator('[data-testid="system-line"]').waitFor();
        expect(await page.getByTestId("agent-invite-evict").count()).toBe(0);
      }
    );
  }, 300_000);
});

/** 멤버 패널이 이미 열려 있을 때. */
async function openAgentsTabAgain(page: Page) {
  await page.getByTestId("agent-invite-dialog").waitFor({ state: "detached" });
  if (!(await page.getByTestId("channel-member-add").isVisible())) await press(page, "channel-member-count");
  await press(page, "channel-member-add");
  await press(page, "add-member-tab-agents");
}
