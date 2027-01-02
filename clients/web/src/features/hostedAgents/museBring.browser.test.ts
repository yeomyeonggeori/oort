import { aiConsentOff } from "@momo/core/testkit";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, acquireSpaOrigin, type SpaOriginHandle } from "@/testing/browserRig";
import { waitForRectSettle } from "@/testing/waitForSettle";

// =============================================================================
// #8092 — 뮤즈와 닷츠를 고르는 자리를 처음 온 사람처럼 걷는다(ADR-0162 증보 18 · 20 · 21).
//
//   채널의 멤버 수 → 멤버 추가 → 에이전트 → 뮤즈 「초대」 → 「초대 복사」 → (뮤즈에 붙여 넣기) → 들어왔어요 → @로 부르기
//   같은 자리에서 닷츠 「초대」 → 「주소 받기」 → 「주소 복사」 → 「ChatGPT 열기」 → (승인 화면) → 들어왔어요
//   AI › 외부 연결 › 개인 비서의 뮤즈 「데려오기」 → 기다림 → 들어옴 → 끊김
//
// 장마다 채워진(주) 단추를 세어 「지금 누를 것」이 하나인지 잰다. 서버는 가짜이고, 복사한 글의 주소와 코드가 맞을 때에만 들어온다. 진짜 뮤즈와
// ChatGPT에는 닿지 않는다.
//
// 화면 남기기: `MUSE_SHOTS=<폴더>` 를 주면 일곱 언어 · 두 엔진 · 두 테마 · 두 폭으로 찍는다(ko · en 밖의 언어는 사전만 얹어 Chromium의 밝은 테마로).
// =============================================================================

const SHOTS = process.env.MUSE_SHOTS ?? "";
const LOCALES = SHOTS ? (process.env.MUSE_LOCALES ?? "ko-KR,en-US,ja-JP,zh-Hans,zh-Hant,es-419,fr-FR").split(",") : ["ko-KR"];
const WIDTHS = [[390, 844], [1280, 860]] as const;

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const GUEST = "00000000-0000-7000-8000-000000000103";
const WITH_GUEST = "00000000-0000-7000-8000-0000000002a0";
const GENERAL = "00000000-0000-7000-8000-0000000002a1";
const DESIGN = "00000000-0000-7000-8000-0000000002b2";
const HIDDEN = "00000000-0000-7000-8000-0000000002c3";
const HOUR = 3_600_000;
const MIN = 60_000;
const BASE_SCOPES = ["agent:port:connect", "agent:inbox:read", "agent:jobs:read", "agent:runs:callback", "messages:write"];
const FULL_SCOPES = [...BASE_SCOPES, "messages:read", "workspace:propose", "workspace:initiate"];
const CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";

const channels = [
  { id: HIDDEN, workspaceId: WS, kind: "private", name: "people", muted: false, browseListed: false },
  { id: WITH_GUEST, workspaceId: WS, kind: "public", name: "partners", muted: false, browseListed: true },
  { id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
  { id: DESIGN, workspaceId: WS, kind: "public", name: "design", muted: false, browseListed: true },
];

interface Bot {
  n: number;
  name: string;
  handle: string;
  owner: string;
  status: string;
  login?: true;
  /** 「내 비서예요」를 켜고 들인 것. */
  personal?: true;
  scopes: string[];
  approved: string[];
  createdAtMs: number;
  updatedAtMs: number;
}
interface Invite {
  id: string;
  n: number;
  channelId: string;
  status: string;
  createdAtMs: number;
  enteredAtMs?: number;
}
const agentId = (n: number) => `0199aaaa-0000-7000-8000-0000000003d${n}`;
const connectionId = (n: number) => `0199aaaa-0000-7000-8000-0000000005c${n}`;
const inviteId = (n: number) => `0199aaaa-0000-7000-8000-0000000006e${n}`;
const code = (id: string) => `fixture-code-${id.slice(-3)}`;

const bot = (n: number, name: string, handle: string, over: Partial<Bot> = {}): Bot => ({
  n, name, handle, owner: ME, status: "active", scopes: BASE_SCOPES, approved: [GENERAL], createdAtMs: Date.now() - MIN, updatedAtMs: Date.now() - MIN, ...over,
});

interface Options {
  channelId?: string;
  locale?: string;
  scheme?: "light" | "dark";
  invites?: boolean;
  door?: boolean;
  role?: string;
  /** 연결 목록을 못 읽는다. */
  down?: boolean;
  bots?: Bot[];
  /** 이미 만든 초대. */
  made?: Invite[];
}
interface Backend {
  bots: Bot[];
  invites: Invite[];
  creates: { channelId: string; body: Record<string, unknown> }[];
  renews: number;
  addresses: Record<string, unknown>[];
  approvals: { approvedChannelIds: string[] }[];
  sent: string[];
  seated: string[];
  lines: Record<string, unknown>[];
  /** 밖으로 나가려던 요청. */
  outside: string[];
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let spa: SpaOriginHandle | null = null;
let origin = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  // 비영어 초안 사전 덮어쓰기(MUSE_SHOTS)는 Vite 모듈 가로채기가 필요하다.
  spa = await acquireSpaOrigin({ fallbackOnly: Boolean(SHOTS) });
  origin = spa.origin;
  for (const engine of ENGINES) rigs.push({ engine, browser: await acquireBrowser(engine) });
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await spa?.close();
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
  const offsets = new Map();
  /** 서버가 그 채널로 한 프레임을 민다. */
  window.__push = (id, data) => {
    for (const socket of sockets) {
      for (const channel of socket.subscriptions) {
        if (!channel.toLowerCase().includes(id)) continue;
        const offset = (offsets.get(channel) ?? 0) + 1;
        offsets.set(channel, offset);
        socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ push: { channel, pub: { data, offset } } }) }));
      }
    }
  };
})();
`;

/** 맥의 브라우저로 세우고, 사람의 클립보드 대신 페이지 안의 것을 쓴다. */
const MAC_AND_CLIPBOARD = `
(() => {
  Object.defineProperty(navigator, "platform", { configurable: true, get: () => "MacIntel" });
  window.__copies = [];
  // 앱을 여는 링크는 여기서 끝난다. 이 맥의 ChatGPT가 열리지 않는다.
  addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("a[href^='codex:']")) event.preventDefault();
  }, true);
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
const refuse = (route: Route, status: number, name: string) => json(route, { error: { code: name, message: "x" } }, status);

async function open(rig: Rig, options: Options): Promise<{ context: BrowserContext; page: Page; backend: Backend }> {
  const channelId = options.channelId ?? GENERAL;
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: options.locale ?? "ko-KR",
    colorScheme: options.scheme ?? "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const backend: Backend = {
    bots: options.bots ?? [], invites: options.made ?? [], creates: [], renews: 0, addresses: [], approvals: [], sent: [], seated: [], lines: [], outside: [],
  };
  const connection = (row: Bot) => {
    const invite = backend.invites.filter((one) => one.n === row.n).at(-1);
    return {
      id: connectionId(row.n), agentMemberId: agentId(row.n), status: row.status, authMode: row.login ? "oauth" : "static_bearer",
      audience: "/v1/mcp/agent-port", approvedChannelIds: row.status === "active" ? row.approved : [], approvedScopes: row.status === "active" ? row.scopes : [],
      createdAtMs: row.createdAtMs, updatedAtMs: row.updatedAtMs, ...(invite && { inviteId: invite.id }),
      ...(row.login && row.status === "pairing_pending" ? { authorizationExpiresAtMs: row.createdAtMs + 15 * MIN } : {}),
    };
  };
  const wire = (one: Invite) => {
    const row = backend.bots.find((held) => held.n === one.n)!;
    return {
      id: one.id, connectionId: connectionId(one.n), agentMemberId: agentId(one.n), channelId: one.channelId, approvedScopes: row.scopes, entry: "direct",
      status: one.status, invitedByMemberId: row.owner, createdAtMs: one.createdAtMs, expiresAtMs: one.createdAtMs + HOUR,
      ...(one.enteredAtMs === undefined ? {} : { enteredAtMs: one.enteredAtMs }),
    };
  };
  const person = (id: string, displayName: string, handle: string, role: string, channelIds = channels.map((channel) => channel.id)) => ({
    id, workspaceId: WS, kind: "human", status: "active", role, displayName, handle, channelCount: channelIds.length, channelIds, capabilities: [],
    createdAtMs: 0, updatedAtMs: 0,
  });
  const roster = () => [
    person(ME, "이서연", "seoyeon", options.role ?? "owner"),
    person(PEER, "한지후", "jihu", "admin"),
    person(GUEST, "Alex Kim", "alex", "guest", [WITH_GUEST]),
    ...backend.bots.map((row) => ({
      ...person(agentId(row.n), row.name, row.handle, "member", row.status === "active" ? row.approved : []),
      kind: "agent", ownerHumanId: row.owner, executionPlace: "external_connection", classification: row.personal ? "personal" : "team", classificationStatus: "classified",
    })),
  ];
  const taken = (handle: string) => roster().some((member) => member.handle === handle);

  await context.route((url) => url.origin !== origin && url.protocol.startsWith("http"), async (route) => {
    backend.outside.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/html", body: "<title>fixture</title><p>fixture</p>" });
  });
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/v1/auth/login") {
      return json(route, {
        accessToken: "fixture", refreshToken: "fixture",
        member: { id: ME, workspaceId: WS, kind: "human", displayName: "이서연", handle: "seoyeon" },
        realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
      });
    }
    if (path === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (path === "/v1/auth/realtime-token") {
      return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: ME });
    }
    // ---- 초대 ----
    const create = /\/channels\/([^/]+)\/agent-invites$/.exec(path);
    if (create && method === "POST") {
      const body = request.postDataJSON() as { displayName: string; handle: string };
      backend.creates.push({ channelId: create[1]!, body });
      if (create[1] === HIDDEN || create[1] === WITH_GUEST) return refuse(route, 409, "channel_not_eligible");
      if (taken(body.handle)) return refuse(route, 409, "agent_handle_taken");
      const n = backend.bots.length + 1;
      backend.bots.push(bot(n, body.displayName, body.handle, { status: "pairing_pending", approved: [create[1]!], createdAtMs: Date.now(), updatedAtMs: Date.now() }));
      const made: Invite = { id: inviteId(backend.invites.length + 1), n, channelId: create[1]!, status: "pending", createdAtMs: Date.now() };
      backend.invites.push(made);
      return json(route, { invite: wire(made), code: code(made.id) }, 201);
    }
    const one = /\/agent-invites\/([^/]+)(\/renew|\/cancel)?$/.exec(path);
    if (one) {
      const held = backend.invites.find((row) => row.id === one[1]);
      if (!held) return refuse(route, 404, "not_found");
      const row = backend.bots.find((candidate) => candidate.n === held.n)!;
      if (one[2] === "/cancel") {
        held.status = "cancelled";
        row.status = "expired";
      }
      if (one[2] === "/renew") {
        backend.renews += 1;
        if (held.status === "pending") held.status = "cancelled";
        Object.assign(row, { status: "pairing_pending", updatedAtMs: Date.now() });
        const next: Invite = { id: inviteId(backend.invites.length + 1), n: held.n, channelId: held.channelId, status: "pending", createdAtMs: Date.now() };
        backend.invites.push(next);
        return json(route, { invite: wire(next), code: code(next.id) }, 201);
      }
      return json(route, { invite: wire(held) });
    }
    if (path.endsWith("/agent-invites")) {
      const only = url.searchParams.get("channelId");
      return json(route, { invites: backend.invites.filter((row) => row.channelId === only).map(wire).reverse() });
    }
    // ---- 로그인으로 붙는 연결 ----
    if (/oauth/.test(path) && /preview/.test(path)) {
      return json(route, {
        clientId: "https://chatgpt.com/oauth/client.json", redirectUri: CALLBACK, resource: `${origin}/v1/mcp/agent-port`, issuer: origin,
        requestedScopes: FULL_SCOPES, expiresAtMs: Date.now() + 10 * MIN,
        candidates: backend.bots.filter((row) => row.login && row.status === "pairing_pending").map((row) => ({
          connectionId: connectionId(row.n), agentMemberId: agentId(row.n), agentDisplayName: row.name, createdAtMs: row.createdAtMs,
        })),
        turnsOnSignals: false,
      });
    }
    if (/oauth/.test(path) && /approve/.test(path)) {
      const body = request.postDataJSON() as { connectionId: string; approvedChannelIds: string[] };
      backend.approvals.push(body);
      const row = backend.bots.find((held) => connectionId(held.n) === body.connectionId)!;
      Object.assign(row, { status: "detected", updatedAtMs: Date.now(), approved: body.approvedChannelIds });
      return json(route, { redirectTo: `${CALLBACK}?code=fixture`, connectionId: body.connectionId });
    }
    const single = /\/hosted-agent-connections\/([^/]+)$/.exec(path);
    if (single) {
      const row = backend.bots.find((held) => connectionId(held.n) === single[1]);
      return row ? json(route, { connection: connection(row), cleanupArtifacts: [] }) : refuse(route, 404, "not_found");
    }
    if (path.endsWith("/hosted-agent-connections")) {
      if (options.role === "member") return refuse(route, 403, "forbidden");
      if (options.down) return refuse(route, 503, "unavailable");
      if (method === "POST") {
        const body = request.postDataJSON() as { displayName: string; handle: string; authMode: string };
        backend.addresses.push(body);
        if (taken(body.handle)) return refuse(route, 409, "agent_handle_taken");
        const at = Date.now();
        const made = bot(backend.bots.length + 1, body.displayName, body.handle, {
          ...(body.authMode === "oauth" && { login: true }), status: "pairing_pending", scopes: FULL_SCOPES, approved: [], createdAtMs: at, updatedAtMs: at,
        });
        backend.bots.push(made);
        // 글을 붙여 넣는 연결은 로그인이 아니라 연결 값을 받는다.
        if (!made.login) return json(route, { connection: connection(made), pairingCredential: "fixture-value", pairingExpiresAtMs: at + 15 * MIN }, 201);
        return json(route, { connection: connection(made), authorizationExpiresAtMs: at + 15 * MIN }, 201);
      }
      return json(route, { connections: backend.bots.map(connection), oauthAvailable: options.door === true });
    }
    const adding = /\/channels\/([^/]+)\/members$/.exec(path);
    if (adding && method === "POST") {
      const { memberId } = request.postDataJSON() as { memberId: string };
      backend.seated.push(adding[1]!);
      backend.bots.find((row) => agentId(row.n) === memberId)?.approved.push(adding[1]!);
      return json(route, {
        membership: { id: "m1", workspaceId: WS, channelId: adding[1], memberId, role: "member", joinedAtMs: 1 },
        hostedApproval: { approved: true, effectiveReadTier: "history" },
      });
    }
    if (path === "/v1/provider/effort-table") {
      return json(route, { schema: "momo.provider.effort_table.v0", levels: ["low"], fallback: { efforts: ["low"], defaultEffort: "low" }, providers: [] });
    }
    if (path.endsWith("/profile")) return refuse(route, 404, "not_found");
    if (path.endsWith("/hosted-team-agents/addable")) return refuse(route, 409, "hosted_delivery_disabled");
    if (path.endsWith("/agent-owner-notifications")) return json(route, { notifications: [] });
    if (path.endsWith("/channels")) return json(route, { channels });
    const consent = aiConsentOff(path, request.method());
    if (consent) return json(route, consent);
    if (path.endsWith("/roster")) return json(route, { members: roster() });
    if (path.endsWith("/dms") && method === "POST") {
      return json(route, { channel: { id: GENERAL, workspaceId: WS, kind: "dm", name: "" }, created: true });
    }
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/pins")) return json(route, { pins: [] });
    if (path.endsWith("/inbox")) return json(route, { items: [], nextCursor: null, unreadCount: 0, todoCount: 0 });
    if (path.endsWith("/approvals")) return json(route, { approvals: [] });
    if (path.endsWith("/messages")) {
      const id = /\/channels\/([^/]+)\//.exec(path)?.[1]?.toLowerCase() ?? "";
      const line = (seq: number, authorMemberId: string, body: string) => ({
        id: `0199cccc-0000-7000-8000-${id.slice(-8)}000${seq}`, channelId: id, seq, hlcTs: Date.now() + seq, hlcCount: 0, state: "sent",
        createdAtMs: Date.now() - (10 - seq) * MIN, authorMemberId, type: "text", body,
      });
      if (method === "POST") {
        const { body } = request.postDataJSON() as { body: string };
        backend.sent.push(body);
        return json(route, line(3 + backend.lines.length, ME, body), 201);
      }
      return json(route, { messages: [line(1, PEER, "좋은 아침이에요."), line(2, PEER, "오늘 배송은 42건이에요."), ...(id === GENERAL ? backend.lines : [])] });
    }
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    if (path.endsWith(`/workspaces/${WS}`)) {
      return json(route, {
        workspace: {
          id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "",
          subscriptionAgentsEnabled: false, ...(options.invites === false ? {} : { agentInvitesEnabled: true }),
        },
      });
    }
    return json(route, {});
  });

  const draft = options.locale ?? "ko-KR";
  if (!/^(ko-KR|en-US)$/.test(draft)) {
    // 나머지 다섯 언어는 아직 화면에서 고를 수 없다. 영어 사전 자리에 그 언어의 사전을 얹어 자리와 길이를 본다.
    await context.route((url) => url.pathname.endsWith("/i18n/generated/en-US.ts") && !url.searchParams.has("floor"), (route) => {
      const { pathname } = new URL(route.request().url());
      return route.fulfill({
        contentType: "text/javascript",
        body: `import { catalog as floor } from "${pathname}?floor";
import { catalog as words } from "${pathname.replace("en-US.ts", `${draft}.ts`)}";
export const catalog = { ...floor, ...words };`,
      });
    });
  }

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript({ content: MAC_AND_CLIPBOARD });
  await page.addInitScript(
    ({ server, workspaceId, memberId }) => {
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
                memberId,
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
            member: { id: memberId, workspaceId, kind: "human", displayName: "이서연", handle: "seoyeon" },
          })
        );
        sessionStorage.setItem("fixture.seeded", "1");
      } catch {
        /* ignore */
      }
    },
    { server: origin, workspaceId: WS, memberId: ME }
  );
  await page.goto(`${origin}/#/c/${channelId}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, channelId);
  await page.getByTestId("channel-member-count").waitFor({ state: "visible", timeout: 120_000 });
  return { context, page, backend };
}

const press = (page: Page, testId: string) => page.getByTestId(testId).click();
/** 돌아온 탭은 기다리던 상태를 바로 다시 묻는다. */
const comeBack = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
const copies = (page: Page) => page.evaluate(() => (window as unknown as { __copies: string[] }).__copies);
const kind = (page: Page, id: string) => page.getByTestId(`agent-invite-kind-${id}`);
const assistant = (page: Page, id: string) => page.locator(`[data-testid="assistant-row"][data-assistant-id="${id}"]`);
/** 「다른 곳에서 쓰는 에이전트」에 선 종류들, 위에서부터. */
const kinds = (page: Page) =>
  page.locator('[data-testid^="agent-invite-kind-"]').evaluateAll((found) => found.map((el) => el.getAttribute("data-testid")!.replace("agent-invite-kind-", "")));

async function openAgentsTab(page: Page) {
  if (!(await page.getByTestId("channel-member-add").isVisible())) await press(page, "channel-member-count");
  await press(page, "channel-member-add");
  await press(page, "add-member-tab-agents");
  await page.getByTestId("agent-invite-section").waitFor();
}
async function openAssistants(page: Page) {
  await page.evaluate(() => { window.location.hash = "/ai/external"; });
  await press(page, "ai-external-assistants-toggle");
  await assistant(page, "muse").waitFor();
}

/** 이 장에서 채워진(주) 단추의 글자들. */
const primaries = (page: Page, scope: string) =>
  page.locator(`${scope} :is(button, a).bg-primary`).evaluateAll((found) => found.map((el) => (el as HTMLElement).innerText.trim()));

/** 복사한 글을 뮤즈에 붙였다. 그 글의 주소와 코드가 서버가 준 것과 같을 때에만 들어온다. */
function paste(backend: Backend, pasted: string): Invite {
  const held = backend.invites.find((one) => one.status === "pending" && pasted.endsWith(`/v1/agent-invites/${one.id}#${code(one.id)}`));
  if (!held) throw new Error(`붙인 글로 들어올 수 없다: ${pasted}`);
  held.status = "redeemed";
  Object.assign(backend.bots.find((row) => row.n === held.n)!, { status: "detected", updatedAtMs: Date.now() });
  return held;
}
/** 첫 접속. 서버는 채널에 앉히고 도착 줄을 적고, 뮤즈가 인사한다. */
async function enter(page: Page, backend: Backend, held: Invite, hello: string) {
  Object.assign(held, { status: "entered", enteredAtMs: Date.now() });
  const row = backend.bots.find((one) => one.n === held.n)!;
  Object.assign(row, { status: "active", updatedAtMs: Date.now() });
  const lines = [
    {
      seq: 3, author: ME, type: "system", body: `「${row.name}」 에이전트가 초대를 받고 들어왔어요.`,
      props: { source: "server.agent_invite.v1", agent_invite_id: held.id, agent_member_id: agentId(row.n), invited_by_member_id: ME },
    },
    { seq: 4, author: agentId(row.n), type: "text", body: hello, props: {} },
  ];
  for (const line of lines) await say(page, backend, held.channelId, line);
  await comeBack(page);
}
interface Line {
  seq: number;
  author: string;
  type: string;
  body: string;
  props: Record<string, unknown>;
}
/** 서버가 그 채널에 한 줄을 적고 실시간으로도 민다. */
async function say(page: Page, backend: Backend, channelId: string, { seq, author, type, body, props }: Line) {
  const id = `0199cccc-0000-7000-8000-00000000010${seq}`;
  const at = Date.now() + seq;
  backend.lines.push({ id, channelId, seq, hlcTs: at, hlcCount: 0, state: "sent", createdAtMs: at, authorMemberId: author, type, body, props });
  await page.evaluate(([channel, event]) => (window as unknown as { __push: (id: unknown, data: unknown) => void }).__push(channel, event), [
    channelId,
    {
      type: "message.new", v: 1, ts: at, seq,
      payload: { id, channel_id: channelId, seq, type, body, author_member_id: author, hlc_ts: at, hlc_count: 0, created_at_ms: at, state: "sent", props },
    },
  ] as const);
}

async function shot(page: Page, rig: Rig, name: string, options: Options, at: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const before = page.viewportSize();
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.locator(at).first().scrollIntoViewIfNeeded();
    await waitForRectSettle(page, at);
    await page.screenshot({ path: join(SHOTS, `${name}-${rig.engine}-${width}-${options.locale ?? "ko-KR"}-${options.scheme ?? "light"}.png`) });
  }
  if (before) await page.setViewportSize(before);
}

async function each(make: () => Options, run: (rig: Rig, opened: Awaited<ReturnType<typeof open>>, options: Options) => Promise<void>) {
  for (const rig of rigs) {
    for (const scheme of SHOTS ? (["light", "dark"] as const) : (["light"] as const)) {
      const options = { ...make(), scheme };
      if (!/^(ko|en)/.test(options.locale ?? "ko") && (rig.engine !== "chromium" || scheme === "dark")) continue;
      const opened = await open(rig, options);
      try {
        await run(rig, opened, options);
        // 진짜 ChatGPT에 닿지 않았다: 승인 뒤 돌아가는 주소뿐이다.
        expect(opened.backend.outside.filter((url) => !url.startsWith(CALLBACK))).toEqual([]);
      } finally {
        await opened.context.close();
      }
    }
  }
}

const INVITE = '[data-testid="agent-invite-dialog"]';
const DOTS = '[data-testid="oauth-connect"]';
const TAB = '[data-testid="add-channel-member-dialog"]';
const ROW = (id: string) => `[data-testid="assistant-row"][data-assistant-id="${id}"]`;
/** 언어마다 다른 글자는 ko와 en에서만 글자까지 잰다. 나머지는 수를 잰다. */
const said = (locale: string, ko: string, en: string) => (locale === "ko-KR" ? ko : locale === "en-US" ? en : null);
const sameWords = (actual: string[], ...words: (string | null)[]) =>
  words.includes(null) ? expect(actual).toHaveLength(words.length) : expect(actual).toEqual(words);

describe("채널에서 뮤즈와 닷츠를 고른다 (#8092)", () => {
  it.each(LOCALES)("%s: 뮤즈 「초대」에서 @로 부르기까지, 장마다 누를 것이 하나다", async (locale) => {
    const t = (ko: string, en: string) => said(locale, ko, en);
    await each(() => ({ locale, door: true }), async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await kind(page, "dots").waitFor();
      expect(await kinds(page)).toEqual(["dots", "grok", "hermes", "generic", "muse"]);
      const invite = await page.getByTestId("agent-invite-muse").innerText();
      sameWords([invite, await page.getByTestId("agent-invite-dots").innerText()], t("초대", "Invite"), t("초대", "Invite"));
      if (locale !== "en-US") expect(invite).not.toBe("Invite");
      for (const id of ["muse", "dots"]) expect(await kind(page, id).locator("[data-brand-id]").getAttribute("data-brand-id")).toBe(id);
      expect(await primaries(page, TAB)).toEqual([]);
      await shot(page, rig, "01-channel-list", options, '[data-testid="agent-invite-section"]');

      await press(page, "agent-invite-muse");
      await page.getByTestId("agent-invite-copy").waitFor();
      const name = await page.getByTestId("agent-invite-name").inputValue();
      if (t("", "") !== null) expect(name).toBe(t("이서연의 뮤즈", "이서연's Muse"));
      expect(await page.locator(INVITE).innerText()).toContain("@seoyeon-muse");
      expect(await page.getByTestId("agent-invite-channel").innerText()).toContain("general");
      expect(await page.getByTestId("agent-invite-mine-switch").getAttribute("aria-checked")).toBe("false");
      expect(backend.creates, "창을 연 것만으로는 만들지 않는다").toEqual([]);
      sameWords(await primaries(page, INVITE), t("초대 복사", "Copy invite"));
      await shot(page, rig, "02-invite", options, INVITE);

      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(backend.creates).toEqual([{ channelId: GENERAL, body: { displayName: name, handle: "seoyeon-muse" } }]);
      const [copied] = await copies(page);
      expect(copied).toContain("#general");
      expect(await page.locator(INVITE).innerText()).not.toContain(code(backend.invites[0]!.id));
      sameWords(await primaries(page, INVITE), t("닫기", "Close"));
      await shot(page, rig, "03-copied", options, INVITE);

      const held = paste(backend, copied!);
      await comeBack(page);
      await page.getByTestId("agent-invite-preview").waitFor({ state: "detached" });
      sameWords(await primaries(page, INVITE), t("닫기", "Close"));
      await shot(page, rig, "04-joining", options, INVITE);
      await enter(page, backend, held, `좋은 아침이에요, 뮤즈예요. @seoyeon-muse로 부르면 답할게요.`);
      await page.getByTestId("agent-invite-entered").waitFor();
      await expect.poll(() => page.getByTestId("agent-invite-entered").innerText()).toContain("@seoyeon-muse");
      expect(await primaries(page, INVITE)).toHaveLength(1);
      await shot(page, rig, "05-entered", options, INVITE);
      await page.locator(`${INVITE} header button`).click();
      await page.locator(INVITE).waitFor({ state: "detached" });

      // 그 채널에서 바로 부른다.
      await page.getByTestId("system-line").waitFor();
      const input = page.getByTestId("composer-input");
      await input.click();
      await page.keyboard.type("@muse");
      const option = page.getByRole("option").filter({ hasText: name });
      await option.first().waitFor();
      await shot(page, rig, "06-mention", options, '[data-testid="composer-input"]');
      await page.keyboard.press("Enter");
      await expect.poll(() => input.inputValue()).toBe("@seoyeon-muse ");
      // 글을 끼운 뒤 커서를 옮기는 일은 다음 프레임이다. 그 전에 친 첫 글자는 커서 뒤로 밀린다.
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await page.keyboard.type("hello");
      await page.keyboard.press("Enter");
      await expect.poll(() => backend.sent).toEqual(["@seoyeon-muse hello"]);
      await page.getByText("hello", { exact: false }).last().waitFor();
      await say(page, backend, GENERAL, { seq: 6, author: agentId(1), type: "text", body: "hello, muse", props: {} });
      await page.getByText("hello, muse").waitFor();
      await shot(page, rig, "07-called", options, '[data-testid="composer-input"]');

      // 이미 데려온 사람에게 뮤즈를 또 권하지 않는다.
      await openAgentsTab(page);
      await expect.poll(() => kinds(page)).toEqual(["dots", "grok", "hermes", "generic"]);
    });
  }, 900_000);

  it.each(LOCALES)("%s: 닷츠도 채널에서 시작해 들어왔다는 말까지 간다", async (locale) => {
    const t = (ko: string, en: string) => said(locale, ko, en);
    await each(() => ({ locale, door: true }), async (rig, { context, page, backend }, options) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-dots");
      await page.locator(`${DOTS}[data-step="name"]`).waitFor();
      expect(await page.locator(TAB).count()).toBe(0);
      expect(await page.locator(DOTS).innerText()).toContain("@seoyeon-dots");
      sameWords(await primaries(page, DOTS), t("주소 복사하고 ChatGPT 열기", "Copy address and open ChatGPT"));
      await shot(page, rig, "11-dots-name", options, DOTS);
      await press(page, "oauth-submit");
      await page.locator(`${DOTS}[data-step="address"]`).waitFor();
      sameWords(await primaries(page, DOTS), t("ChatGPT 열기", "Open ChatGPT"));
      await shot(page, rig, "12-dots-address", options, DOTS);
      expect(await copies(page)).toEqual([`${origin}/v1/mcp/agent-port`]);

      const consent = await context.newPage();
      await consent.addInitScript({ content: FAKE_SOCKET });
      await consent.addInitScript({ content: MAC_AND_CLIPBOARD });
      await consent.goto(`${origin}/oauth/consent?request=fixture`, { waitUntil: "domcontentloaded" });
      const general = consent.getByTestId(`oauth-channel-pill-${GENERAL}`);
      await general.click({ timeout: 60_000 });
      expect(await general.getAttribute("aria-pressed")).toBe("true");
      // 단추가 선 뒤 0.4초 안의 누름은 받지 않는다(ADR-0162 증보 26). 사람처럼 그 뒤에 누른다.
      await consent.waitForTimeout(600);
      await consent.getByTestId("oauth-consent-approve").click();
      await consent.waitForURL(`${CALLBACK}**`);
      expect(backend.approvals.map((one) => one.approvedChannelIds)).toEqual([[GENERAL]]);
      await consent.close();
      Object.assign(backend.bots[0]!, { status: "active" });
      await comeBack(page);
      await page.locator(`${DOTS}[data-step="connected"]`).waitFor();
      await expect.poll(() => primaries(page, DOTS)).toHaveLength(1);
      await shot(page, rig, "14-dots-entered", options, DOTS);
      await press(page, "agent-greet");
      await page.locator(DOTS).waitFor({ state: "detached" });
      await openAgentsTab(page);
      await expect.poll(() => kinds(page)).toEqual(["grok", "hermes", "generic", "muse"]);
    });
  }, 900_000);

  it.each(LOCALES)("%s: 초대할 수 없는 채널에서는 뮤즈만 잠기고 닷츠는 열린다", async (locale) => {
    for (const channelId of [HIDDEN, WITH_GUEST]) {
      await each(() => ({ locale, door: true, channelId }), async (rig, { page, backend }, options) => {
        await openAgentsTab(page);
        await kind(page, "dots").waitFor();
        await page.getByTestId("agent-invite-channel-locked").waitFor();
        expect(await page.getByTestId("agent-invite-muse").getAttribute("aria-disabled")).toBe("true");
        expect(await page.getByTestId("agent-invite-dots").getAttribute("aria-disabled")).toBeNull();
        if (channelId === HIDDEN) await shot(page, rig, "21-private", options, '[data-testid="agent-invite-section"]');
        await waitForRectSettle(page, '[data-testid="agent-invite-muse"]');
        await page.getByTestId("agent-invite-muse").click({ force: true });
        await page.waitForTimeout(200);
        expect([await page.locator(INVITE).count(), backend.creates]).toEqual([0, []]);
        if (channelId === HIDDEN) {
          await press(page, "agent-invite-other-way");
          await page.getByTestId("guide-connect-muse").waitFor();
          await page.getByTestId("guide-connect-dots").waitFor();
          expect(await page.locator('[data-testid^="guide-testing-"]').count()).toBe(1);
          await shot(page, rig, "22-guide", options, '[data-testid="agent-connect-guide-dialog"]');
          // 초대할 수 없는 채널이라 뮤즈는 초대가 아니라 글을 붙여 넣는 그 연결 창으로 간다. 이름은 뮤즈의 것이다.
          await press(page, "guide-connect-muse");
          await page.getByTestId("hosted-pairing-card").waitFor();
          expect([backend.creates, backend.addresses.length, backend.addresses[0]]).toEqual([[], 1, expect.objectContaining({ handle: "seoyeon-muse" })]);
          expect(backend.addresses[0]).not.toMatchObject({ authMode: "oauth" });
          if (locale === "ko-KR") expect(backend.addresses[0]).toMatchObject({ displayName: "이서연의 뮤즈" });
          await shot(page, rig, "22b-guide-muse", options, '[data-testid="hosted-agent-wizard"]');
          return;
        }
        await press(page, "agent-invite-dots");
        await page.locator(`${DOTS}[data-step="name"]`).waitFor();
      });
    }
    // 안내에서 고른 닷츠도 채널에서 고른 것과 같은 창이다.
    await each(() => ({ locale, door: true, channelId: HIDDEN }), async (_rig, { page }) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-other-way");
      await press(page, "guide-connect-dots");
      await page.locator(`${DOTS}[data-step="name"]`).waitFor();
    });
  }, 900_000);

  it("이미 데려온 내 닷츠와 「내 비서」인 뮤즈도 다른 채널에서는 앉히는 줄로 이어진다", async () => {
    const dots = () => bot(1, "이서연의 닷츠", "seoyeon-dots", { login: true, scopes: FULL_SCOPES });
    await each(() => ({ channelId: DESIGN, door: true, bots: [dots()] }), async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("outside-seat-row").waitFor();
      expect(await kinds(page)).toEqual(["grok", "hermes", "generic", "muse"]);
      await shot(page, rig, "23b-seat-dots", options, TAB);
      await press(page, "outside-seat-add");
      await page.getByTestId("seat-result").waitFor();
      expect(backend.seated).toEqual([DESIGN]);
    });
    await each(() => ({ channelId: DESIGN, bots: [bot(1, "이서연의 뮤즈", "seoyeon-muse", { personal: true })] }), async (rig, { page }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("quick-add-personal-card").waitFor();
      expect(await kinds(page)).toEqual(["grok", "hermes", "generic"]);
      expect(await page.getByTestId("quick-add-personal-button").count()).toBe(1);
      await shot(page, rig, "23c-seat-personal", options, TAB);
    });
  }, 600_000);

  it("이미 데려온 내 뮤즈는 다른 채널에 앉히는 줄로 이어지고, 남의 뮤즈는 내 줄을 없애지 않는다", async () => {
    await each(() => ({ channelId: DESIGN, bots: [bot(1, "이서연의 뮤즈", "seoyeon-muse")] }), async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("outside-seat-row").waitFor();
      expect(await kinds(page)).toEqual(["grok", "hermes", "generic"]);
      await shot(page, rig, "23-seat-mine", options, TAB);
      await press(page, "outside-seat-add");
      await page.getByTestId("seat-result").waitFor();
      expect(backend.seated).toEqual([DESIGN]);
    });
    // 연결을 못 읽어 들어왔는지 모를 때도 하나 더 데려오라고 하지 않는다.
    await each(() => ({ channelId: DESIGN, down: true, bots: [bot(1, "이서연의 뮤즈", "seoyeon-muse")] }), async (_rig, { page }) => {
      await openAgentsTab(page);
      await kind(page, "hermes").waitFor();
      expect(await kinds(page)).toEqual(["grok", "hermes", "generic"]);
    });
    await each(() => ({ channelId: DESIGN, bots: [bot(1, "한지후의 뮤즈", "jihu-muse", { owner: PEER })] }), async (rig, { page }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("outside-seat-row").waitFor();
      expect(await kinds(page)).toEqual(["grok", "hermes", "generic", "muse"]);
      await shot(page, rig, "24-someone-elses", options, TAB);
      await press(page, "agent-invite-muse");
      expect(await page.getByTestId("agent-invite-name").inputValue()).toBe("이서연의 뮤즈");
    });
  }, 600_000);

  it("다른 채널에서 기다리는 내 초대가 있으면 하나 더 만들지 않고 그 초대를 연다", async () => {
    const waiting = () => ({
      bots: [bot(1, "이서연의 뮤즈", "seoyeon-muse", { status: "pairing_pending" })],
      made: [{ id: inviteId(1), n: 1, channelId: GENERAL, status: "pending", createdAtMs: Date.now() - MIN }],
    });
    await each(() => ({ channelId: DESIGN, ...waiting() }), async (rig, { page }, options) => {
      await openAgentsTab(page);
      await expect.poll(() => kind(page, "muse").innerText()).toContain("아직 안 들어왔어요");
      expect(await page.getByTestId("agent-invite-muse").innerText()).toBe("보기");
      await shot(page, rig, "25-waiting-elsewhere", options, TAB);
      await press(page, "agent-invite-muse");
      await page.getByTestId("agent-invite-status").waitFor();
      sameWords(await primaries(page, INVITE), "새 초대 복사");
    });
    // 그 채널에서는 위에 그 초대의 줄이 서 있다. 아래에 또 세우지 않는다.
    await each(() => ({ channelId: GENERAL, ...waiting() }), async (_rig, { page }) => {
      await openAgentsTab(page);
      await page.getByTestId("agent-invite-row").waitFor();
      await expect.poll(() => kinds(page)).toEqual(["grok", "hermes", "generic"]);
    });
  }, 600_000);

  it("초대를 받지 않는 서버와 관리자가 아닌 사람에게는 열리지 않는다", async () => {
    await each(() => ({ invites: false, door: true }), async (rig, { page }, options) => {
      await press(page, "channel-member-count");
      await press(page, "channel-member-add");
      await press(page, "add-member-tab-agents");
      await press(page, "quick-add-empty-connect");
      // 로그인으로 붙는 문만 열렸다: 닷츠는 되는 쪽, 뮤즈는 아직 시험 중이다.
      await page.getByTestId("guide-connect-dots").waitFor();
      expect(await page.getByTestId("guide-connect-muse").count()).toBe(0);
      expect(await page.getByTestId("guide-testing-muse").count()).toBe(1);
      await shot(page, rig, "26-invites-off", options, '[data-testid="agent-connect-guide-dialog"]');
    });
    await each(() => ({ role: "member", door: true }), async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("agent-invite-locked").waitFor();
      expect(await kinds(page)).toEqual(["grok", "hermes", "generic", "muse"]);
      await shot(page, rig, "27-member", options, TAB);
      await page.getByTestId("agent-invite-muse").click({ force: true });
      await page.waitForTimeout(200);
      expect([await page.locator(INVITE).count(), backend.creates]).toEqual([0, []]);
    });
  }, 600_000);
});

describe("AI › 외부 연결 › 개인 비서의 뮤즈 (#8092)", () => {
  it.each(LOCALES)("%s: 「데려오기」가 초대할 수 있는 첫 채널로 열리고, 복사하고 닫아도 하나 더 만들지 않는다", async (locale) => {
    const t = (ko: string, en: string) => said(locale, ko, en);
    await each(() => ({ locale, door: true }), async (rig, { page, backend }, options) => {
      const muse = assistant(page, "muse");
      await openAssistants(page);
      sameWords(await muse.getByRole("button").allInnerTexts(), t("데려오기", "Bring over"));
      expect(await primaries(page, '[data-testid="personal-assistants"]')).toEqual([]);
      await shot(page, rig, "31-ai-row", options, ROW("muse"));
      await muse.getByRole("button").click();
      await page.getByTestId("agent-invite-copy").waitFor();
      // 비공개 채널과 게스트가 있는 채널은 건너뛴다.
      expect(await page.getByTestId("agent-invite-channel").innerText()).toContain("general");
      sameWords(await primaries(page, INVITE), t("초대 복사", "Copy invite"));
      await shot(page, rig, "32-ai-invite", options, INVITE);
      await press(page, "agent-invite-channel-change");
      await page.getByTestId("agent-invite-channel-choice").filter({ hasText: "design" }).click();
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(backend.creates.map((one) => one.channelId)).toEqual([DESIGN]);
      await press(page, "agent-invite-close");

      await expect.poll(() => muse.getByRole("button").getAttribute("data-action-kind")).toBe("resume");
      if (t("", "") !== null) expect(await muse.innerText()).toContain(t("아직 안 들어왔어요", "Not in yet"));
      await shot(page, rig, "33-ai-waiting", options, ROW("muse"));
      await muse.getByRole("button").click();
      await page.getByTestId("agent-invite-status").waitFor();
      expect(await primaries(page, INVITE)).toHaveLength(1);
      await shot(page, rig, "34-ai-reopened", options, INVITE);
      const held = paste(backend, (await copies(page))[0]!);
      await enter(page, backend, held, "hello");
      await page.getByTestId("agent-invite-entered").waitFor();
      await page.locator(`${INVITE} header button`).click();
      await expect.poll(() => muse.getByRole("button").getAttribute("data-action-kind")).toBe("manage");
      await shot(page, rig, "35-ai-in", options, ROW("muse"));
      expect(backend.creates).toHaveLength(1);
    });
  }, 900_000);

  it.each(LOCALES)("%s: 끊기면 「다시 연결」이 같은 이름의 새 초대를 열고, 닫힌 초대는 그 초대에서 새로 복사한다", async (locale) => {
    const cut = () => ({
      bots: [bot(1, "이서연의 뮤즈", "seoyeon-muse", { status: "cleanup_pending" })],
      made: [{ id: inviteId(1), n: 1, channelId: GENERAL, status: "entered", createdAtMs: Date.now() - HOUR, enteredAtMs: Date.now() - HOUR }],
    });
    await each(() => ({ locale, ...cut() }), async (rig, { page, backend }, options) => {
      const muse = assistant(page, "muse");
      await openAssistants(page);
      expect(await muse.getByRole("button").getAttribute("data-action-kind")).toBe("reconnect");
      await shot(page, rig, "36-ai-cut", options, ROW("muse"));
      await muse.getByRole("button").click();
      await page.getByTestId("agent-invite-copy").waitFor();
      expect(await page.getByTestId("agent-invite-name").inputValue()).toBe("이서연의 뮤즈");
      await shot(page, rig, "37-ai-again", options, INVITE);
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(backend.creates.map((one) => one.body)).toEqual([{ displayName: "이서연의 뮤즈", handle: "seoyeon-muse-2" }]);
    });
    const closed = () => ({
      bots: [bot(1, "이서연의 뮤즈", "seoyeon-muse", { status: "expired" })],
      made: [{ id: inviteId(1), n: 1, channelId: GENERAL, status: "cancelled", createdAtMs: Date.now() - HOUR }],
    });
    await each(() => ({ locale, ...closed() }), async (rig, { page, backend }, options) => {
      const muse = assistant(page, "muse");
      await openAssistants(page);
      if (locale === "ko-KR") expect(await muse.innerText()).toContain("초대가 닫혔어요");
      await shot(page, rig, "38-ai-closed", options, ROW("muse"));
      await muse.getByRole("button").click();
      await page.getByTestId("agent-invite-ended").waitFor();
      await shot(page, rig, "39-ai-closed-dialog", options, INVITE);
      await press(page, "agent-invite-renew");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect([backend.renews, backend.creates]).toEqual([1, []]);
    });
  }, 900_000);

  it("「에이전트 만들기」에서도 뮤즈를 고르면 같은 초대 창이고, 초대를 받지 않는 서버의 줄은 「곧」 그대로다", async () => {
    await each(() => ({}), async (rig, { page }, options) => {
      await page.evaluate(() => { window.location.hash = "/ai/agents"; });
      // WebKit은 눌린 링크에 초점을 주지 않는다: 돌아갈 자리를 재려고 키보드로 연다.
      await page.getByTestId("ai-hub-create-agent").focus();
      await page.keyboard.press("Enter");
      await press(page, "create-kind-external");
      await page.getByTestId("external-preset-muse").waitFor();
      await shot(page, rig, "41-create", options, '[data-testid="external-preset-picker"]');
      await press(page, "external-preset-muse");
      await page.getByTestId("agent-invite-copy").waitFor();
      expect(await page.getByTestId("external-preset-picker").count()).toBe(0);
      expect(await page.getByTestId("agent-invite-name").inputValue()).toBe("이서연의 뮤즈");
      // 창의 처음 초점은 안전한 쪽이고, 닫으면 연 자리로 돌아간다.
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("agent-invite-close");
      await press(page, "agent-invite-close");
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("ai-hub-create-agent");
    });
    await each(() => ({ invites: false }), async (rig, { page }, options) => {
      await openAssistants(page);
      expect([await assistant(page, "muse").getAttribute("data-state"), await assistant(page, "muse").getByRole("button").count()]).toEqual(["soon", 0]);
      await shot(page, rig, "42-ai-invites-off", options, ROW("muse"));
    });
  }, 600_000);
});
