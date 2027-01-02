import { aiConsentOff } from "@momo/core/testkit";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, acquireSpaOrigin, type SpaOriginHandle } from "@/testing/browserRig";
import { waitForRectSettle } from "@/testing/waitForSettle";

// =============================================================================
// #8092 — 닷츠를 데려오는 길을 처음 온 사람처럼 끝까지 걷는다(ADR-0162 증보 21 · 23).
//
//   AI › 외부 연결 › 개인 비서 「데려오기」 → 「주소 복사하고 ChatGPT 열기」 → (승인 화면) 「이 범위로 승인」 → 들어왔어요 「인사하기」.
//
// 장마다 주 단추가 하나인지 잰다. 서버는 가짜이고, 진짜 ChatGPT에는 닿지 않는다: 우리 주소가 아닌 요청은 모두 여기서 끝나며,
// ChatGPT를 여는 누름은 페이지가 가로채 주소만 적는다(이 맥의 앱이 열리지 않는다). 맥의 브라우저가 앱을 실제로 여는지는 이 시험이 증명하지 않는다.
//
// 화면 남기기: `DOTS_SHOTS=<폴더>` 를 주면 두 엔진 · 두 언어 · 두 테마 · 세 폭으로 찍는다.
// =============================================================================

const SHOTS = process.env.DOTS_SHOTS ?? "";
const SCHEMES = SHOTS ? (["light", "dark"] as const) : (["light"] as const);
const LOCALES = SHOTS ? (["ko-KR", "en-US"] as const) : (["ko-KR"] as const);
const WIDTHS = [[402, 874], [1280, 860]] as const;

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const GENERAL = "00000000-0000-7000-8000-0000000002a1";
const agentId = (n: number) => `0199aaaa-0000-7000-8000-0000000003d${n}`;
const connectionId = (n: number) => `0199aaaa-0000-7000-8000-0000000005c${n}`;
const MIN = 60_000;
const SCOPES = [
  "agent:port:connect", "agent:inbox:read", "agent:jobs:read", "agent:runs:callback",
  "messages:write", "messages:read", "workspace:propose", "workspace:initiate",
];
const CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";

interface Bot {
  n: number;
  name: string;
  handle: string;
  status: string;
  createdAtMs: number;
  updatedAtMs: number;
  approved: string[];
  product?: string;
}
const bot = (n: number, status: string, over: Partial<Bot> = {}): Bot => ({
  n, name: n === 1 ? "이서연의 닷츠" : `이서연의 닷츠 ${n}`, handle: n === 1 ? "seoyeon-dots" : `seoyeon-dots-${n}`,
  status, createdAtMs: Date.now() - MIN, updatedAtMs: Date.now() - MIN, approved: [], ...over,
});

interface Options {
  door: boolean;
  bots?: Bot[];
  locale?: string;
  scheme?: "light" | "dark";
  redirectUri?: string;
  expiresInMs?: number;
  signals?: Record<string, unknown>;
}
interface Backend {
  bots: Bot[];
  creates: Record<string, unknown>[];
  approvals: Record<string, unknown>[];
  dms: unknown[];
  /** 밖으로 나가려던 요청. 승인 뒤 돌아가는 주소 말고는 없어야 한다. */
  outside: string[];
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let spa: SpaOriginHandle | null = null;
let origin = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  spa = await acquireSpaOrigin();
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
})();
`;


/** 맥의 브라우저로 세우고, 사람의 클립보드 대신 페이지 안의 것을 쓴다. */
const MAC_AND_CLIPBOARD = `
(() => {
  Object.defineProperty(navigator, "platform", { configurable: true, get: () => "MacIntel" });
  window.__copies = [];
  window.__opened = [];
  // 앱을 여는 링크는 여기서 끝난다.
  addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href^='codex:']") : null;
    if (!link) return;
    event.preventDefault();
    window.__opened.push(link.getAttribute("href"));
  }, true);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true, get: () => ({ writeText: async (text) => { window.__copies.push(String(text)); } }),
  });
})();
`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function open(rig: Rig, options: Options): Promise<{ context: BrowserContext; page: Page; backend: Backend }> {
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: options.locale ?? "ko-KR",
    colorScheme: options.scheme ?? "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const backend: Backend = { bots: options.bots ?? [], creates: [], approvals: [], dms: [], outside: [] };
  const wire = (row: Bot) => ({
    id: connectionId(row.n), agentMemberId: agentId(row.n), status: row.status, authMode: "oauth", audience: "/v1/mcp/agent-port",
    approvedChannelIds: row.approved, approvedScopes: row.approved.length > 0 ? SCOPES : [], createdAtMs: row.createdAtMs, updatedAtMs: row.updatedAtMs,
    ...(row.status === "pairing_pending" ? { authorizationExpiresAtMs: row.createdAtMs + 15 * MIN } : {}),
  });
  const member = (id: string, displayName: string, handle: string, over: Record<string, unknown>) => ({
    id, workspaceId: WS, status: "active", displayName, handle, channelCount: 1, channelIds: [GENERAL], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
  });

  await context.route((url) => url.origin !== origin && url.protocol.startsWith("http"), async (route) => {
    backend.outside.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/html", body: "<title>fixture</title><p>fixture</p>" });
  });
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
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
    if (/oauth/.test(path) && /preview/.test(path)) {
      return json(route, {
        clientId: "https://chatgpt.com/oauth/client.json", redirectUri: options.redirectUri ?? CALLBACK,
        resource: `${origin}/v1/mcp/agent-port`, issuer: origin, requestedScopes: SCOPES,
        expiresAtMs: Date.now() + (options.expiresInMs ?? 10 * MIN),
        candidates: backend.bots.filter((row) => row.status === "pairing_pending").map((row) => ({
          connectionId: connectionId(row.n), agentMemberId: agentId(row.n), agentDisplayName: row.name, createdAtMs: row.createdAtMs,
        })),
        ...options.signals,
      });
    }
    if (/oauth/.test(path) && /approve/.test(path)) {
      const body = request.postDataJSON() as { connectionId: string; approvedChannelIds: string[] };
      backend.approvals.push(body);
      const row = backend.bots.find((one) => connectionId(one.n) === body.connectionId);
      if (row) Object.assign(row, { status: "detected", updatedAtMs: Date.now(), approved: body.approvedChannelIds });
      return json(route, { redirectTo: `${CALLBACK}?code=fixture`, connectionId: body.connectionId });
    }
    const one = /\/hosted-agent-connections\/([^/]+)$/.exec(path);
    if (one) {
      const row = backend.bots.find((held) => connectionId(held.n) === one[1]);
      return row ? json(route, { connection: wire(row), cleanupArtifacts: [] }) : json(route, { error: { code: "not_found", message: "x" } }, 404);
    }
    if (path.endsWith("/hosted-agent-connections")) {
      if (method === "POST") {
        const body = request.postDataJSON() as { displayName: string; handle: string; product?: string };
        backend.creates.push(body);
        if (backend.bots.some((row) => row.handle === body.handle)) return json(route, { error: { code: "agent_handle_taken", message: "x" } }, 409);
        const made = bot(backend.bots.length + 1, "pairing_pending", { name: body.displayName, handle: body.handle, product: body.product, createdAtMs: Date.now(), updatedAtMs: Date.now() });
        backend.bots.push(made);
        return json(route, { connection: wire(made), authorizationExpiresAtMs: made.createdAtMs + 15 * MIN }, 201);
      }
      return json(route, { connections: backend.bots.map(wire), oauthAvailable: options.door });
    }
    if (path === "/v1/provider/effort-table") {
      return json(route, { schema: "momo.provider.effort_table.v0", levels: ["low"], fallback: { efforts: ["low"], defaultEffort: "low" }, providers: [] });
    }
    if (path.endsWith("/profile")) return json(route, { error: { code: "not_found", message: "none" } }, 404);
    if (path.endsWith("/hosted-team-agents/addable")) return json(route, { error: { code: "hosted_delivery_disabled", message: "off" } }, 409);
    if (path.endsWith("/channels")) {
      return json(route, { channels: [{ id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true }] });
    }
    const consent = aiConsentOff(path, request.method());
    if (consent) return json(route, consent);
    if (path.endsWith("/roster")) {
      return json(route, {
        members: [
          member(ME, "이서연", "seoyeon", { kind: "human", role: "owner" }),
          ...backend.bots.map((row) => member(agentId(row.n), row.name, row.handle, {
            kind: "agent", role: "member", ownerHumanId: ME, executionPlace: "external_connection", classification: "team", classificationStatus: "classified",
            ...(row.product ? { product: row.product } : {}),
            channelIds: row.status === "active" ? row.approved : [],
          })),
        ],
      });
    }
    if (path.endsWith("/dms") && method === "POST") {
      backend.dms.push(request.postDataJSON());
      return json(route, { channel: { id: GENERAL, workspaceId: WS, kind: "dm", name: "", memberIds: [ME, agentId(1)] }, created: true });
    }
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
    if (path.endsWith(`/workspaces/${WS}`)) {
      return json(route, {
        workspace: { id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false,
          hostedAgentProducts: ["muse", "dots", "grokbot", "hermes", "pickle"], agentProductEditable: true, agentAvatarEditable: true },
      });
    }
    return json(route, {});
  });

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
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator(`[data-testid="channel-item"][data-channel-id="${GENERAL}"]`).waitFor({ timeout: 120_000 });
  return { context, page, backend };
}

const press = (page: Page, testId: string) => page.getByTestId(testId).click();
const row = (page: Page) => page.locator('[data-testid="assistant-row"][data-assistant-id="dots"]');
/** 돌아온 탭은 기다리던 상태를 바로 다시 묻는다. */
const comeBack = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));

async function openAssistants(page: Page, look?: () => Promise<void>) {
  await page.evaluate(() => { window.location.hash = "/ai/external"; });
  await page.getByTestId("ai-external-assistants-toggle").waitFor();
  await look?.();
  await press(page, "ai-external-assistants-toggle");
  await row(page).waitFor();
}

async function openConsent(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript({ content: MAC_AND_CLIPBOARD });
  await page.goto(`${origin}/oauth/consent?request=fixture`, { waitUntil: "domcontentloaded" });
  return page;
}

/** 이 장에서 채워진(주) 단추의 글자들. */
const primaries = (page: Page, scope: string) =>
  page.locator(`${scope} :is(button, a).bg-primary`).evaluateAll((found) => found.map((el) => (el as HTMLElement).innerText.trim()));

async function shot(page: Page, rig: Rig, name: string, options: Options, at: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const before = page.viewportSize();
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.locator(at).first().scrollIntoViewIfNeeded();
    await waitForRectSettle(page, at);
    await page.screenshot({ path: join(SHOTS, `${name}-${rig.engine}-${width}-${(options.locale ?? "ko-KR").slice(0, 2)}-${options.scheme ?? "light"}.png`) });
  }
  if (before) await page.setViewportSize(before);
}

async function each(make: () => Options, run: (rig: Rig, opened: Awaited<ReturnType<typeof open>>, options: Options) => Promise<void>) {
  for (const rig of rigs) {
    for (const scheme of SCHEMES) {
      const options = { ...make(), scheme };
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

const DIALOG = '[data-testid="oauth-connect"]';
const DOTS_ROW = '[data-testid="assistant-row"][data-assistant-id="dots"]';

describe("닷츠를 데려오는 길 (#8092)", () => {
  it.each(LOCALES)("%s: 「데려오기」에서 「들어왔어요」까지, 장마다 누를 것이 하나다", async (locale) => {
    const ko = locale === "ko-KR";
    await each(() => ({ door: true, locale, signals: { turnsOnSignals: true, signalsReachOthers: 0 } }), async (rig, { context, page, backend }, options) => {
      await openAssistants(page, () => shot(page, rig, "00-external", options, '[data-testid="ai-external-row-assistants"]'));
      expect(await row(page).getByRole("button").allInnerTexts()).toEqual([ko ? "데려오기" : "Bring over"]);
      await shot(page, rig, "01-row", options, DOTS_ROW);
      await row(page).getByRole("button").click();

      // 이름과 주소가 한 장이고, 단추 하나가 복사 · 만들기 · 열기를 차례로 한다.
      await page.locator(`${DIALOG}[data-step="name"]`).waitFor();
      expect(await page.getByTestId("oauth-display-name").inputValue()).toBe(ko ? "이서연의 닷츠" : "이서연's Dots");
      expect(await page.locator(DIALOG).innerText()).toContain("@seoyeon-dots");
      expect(await page.getByTestId("oauth-address").innerText()).toBe(`${origin}/v1/mcp/agent-port`);
      expect(await primaries(page, DIALOG)).toEqual([ko ? "주소 복사하고 ChatGPT 열기" : "Copy address and open ChatGPT"]);
      await page.getByTestId("agent-photo").waitFor();
      expect(backend.creates).toEqual([]);
      await shot(page, rig, "02-name-address", options, DIALOG);
      await press(page, "oauth-submit");

      await page.locator(`${DIALOG}[data-step="address"]`).waitFor();
      expect(backend.creates).toEqual([{ displayName: ko ? "이서연의 닷츠" : "이서연's Dots", handle: "seoyeon-dots", product: "dots", authMode: "oauth" }]);
      const did = () => page.evaluate(() => { const seen = window as unknown as { __copies: string[]; __opened: string[] }; return [seen.__copies, seen.__opened]; });
      expect(await did()).toEqual([[`${origin}/v1/mcp/agent-port`], ["codex://skills"]]);
      expect(await primaries(page, DIALOG)).toEqual([ko ? "ChatGPT 열기" : "Open ChatGPT"]);
      await shot(page, rig, "03-waiting", options, DIALOG);

      const consent = await openConsent(context);
      await consent.getByTestId("oauth-consent-approve").waitFor();
      expect(await consent.getByTestId("oauth-consent-opens").count()).toBe(1);
      expect(await consent.getByTestId("oauth-consent-signals").count()).toBe(1);
      expect(await consent.getByTestId("oauth-consent-capabilities").getByRole("listitem").count()).toBe(3);
      await press(consent, "oauth-details-toggle");
      const picked = consent.getByTestId("oauth-scopes").getByRole("switch");
      expect(await picked.count()).toBe(SCOPES.length);
      expect(await picked.evaluateAll((found) => found.every((el) => el.getAttribute("aria-checked") === "true"))).toBe(true);
      await press(consent, "oauth-details-toggle");
      expect(await primaries(consent, "body")).toHaveLength(1);
      await shot(consent, rig, "05-approve", options, '[data-testid="oauth-consent-approve"]');
      // 단추가 선 뒤 0.4초 안의 누름은 받지 않는다(ADR-0162 증보 26). 사람처럼 그 뒤에 누른다.
      await consent.waitForTimeout(600);
      await consent.getByTestId("oauth-consent-approve").click();
      await consent.waitForURL(`${CALLBACK}**`);
      expect(backend.approvals).toHaveLength(1);
      await consent.close();

      // 아무것도 누르지 않아도 5초 안에 스스로 넘어간다.
      await page.locator(`${DIALOG}[data-step="finishing"]`).waitFor({ timeout: 12_000 });
      expect(await page.locator(DIALOG).innerText()).toContain(ko ? "브라우저에서 「열기」를 눌러 주세요" : "Press “Open” in your browser");
      expect(await primaries(page, DIALOG)).toEqual([]);
      await shot(page, rig, "06-press-open", options, DIALOG);

      // 채널까지 승인한 닷츠도 1:1로 인사한다. 그래야 왼쪽 목록에 선다.
      Object.assign(backend.bots[0]!, { status: "active", approved: [GENERAL] });
      await comeBack(page);
      await page.locator(`${DIALOG}[data-step="connected"]`).waitFor();
      await expect.poll(() => page.locator(`${DIALOG} h2`).innerText()).toBe(ko ? "이서연의 닷츠가 들어왔어요" : "이서연's Dots has joined");
      await expect.poll(() => primaries(page, DIALOG)).toHaveLength(1);
      await shot(page, rig, "07-entered", options, DIALOG);
      // 이미 무엇인지 아는 에이전트에게는 묻지 않는다.
      expect(await page.getByTestId("agent-product").count()).toBe(0);
      await press(page, "agent-greet");
      await page.locator(DIALOG).waitFor({ state: "detached" });
      expect(JSON.stringify(backend.dms)).toContain(agentId(1));
      await openAssistants(page);
      await expect.poll(() => row(page).getByRole("button").getAttribute("data-action-kind")).toBe("manage");
      await shot(page, rig, "08-row-in", options, DOTS_ROW);
    });
  }, 600_000);

  // 30초를 실제로 기다린다. 엔진이 가르는 일이 아니라 한 번만 잰다.
  it.runIf(ENGINES.length > 0)("보고 있는 동안 상대가 연결을 풀면 목록이 스스로 「다시 연결」로 바뀐다", async () => {
    const opened = await open(rigs[0]!, { door: true, bots: [bot(1, "active")] });
    try {
      await openAssistants(opened.page);
      const kind = () => row(opened.page).getByRole("button").getAttribute("data-action-kind");
      await expect.poll(kind).toBe("manage");
      opened.backend.bots[0]!.status = "cleanup_pending";
      await expect.poll(kind, { timeout: 45_000 }).toBe("reconnect");
    } finally {
      await opened.context.close();
    }
  }, 600_000);

  // 판정은 코어와 목록 시험이 한다. 여기서는 사진만 남긴다.
  it.runIf(SHOTS).each(LOCALES)("%s: 문이 닫힌 서버는 「곧」 그대로이고 누를 것이 없다", async (locale) => {
    await each(() => ({ door: false, locale }), async (rig, { page }, options) => {
      await openAssistants(page);
      expect(await row(page).getAttribute("data-state")).toBe("soon");
      expect(await row(page).getByRole("button").count()).toBe(0);
      await shot(page, rig, "09-closed", options, DOTS_ROW);
    });
  }, 300_000);

  it.each(LOCALES)("%s: 끊겼거나 시간이 지나면 「다시 연결」 하나이고, 다음 번호로 채워 이어 간다", async (locale) => {
    const ko = locale === "ko-KR";
    const again = ko ? "다시 연결" : "Reconnect";
    await each(() => ({ door: true, locale, bots: [bot(1, "cleanup_pending")] }), async (rig, { page, backend }, options) => {
      await openAssistants(page);
      expect(await row(page).innerText()).toContain(ko ? "연결이 끊겼어요" : "Disconnected");
      expect(await row(page).getByRole("button").allInnerTexts()).toEqual([again]);
      await shot(page, rig, "10-cut", options, DOTS_ROW);
      await row(page).getByRole("button").click();
      await page.locator(`${DIALOG}[data-step="name"]`).waitFor();
      expect(await page.locator(DIALOG).innerText()).toContain("@seoyeon-dots-2");
      await press(page, "oauth-submit");
      await page.locator(`${DIALOG}[data-step="address"]`).waitFor();
      await shot(page, rig, "11-address-again", options, DIALOG);
      expect(backend.creates).toHaveLength(1);
    });
    // 창을 연 다음에 시간이 끝난다. 「몇 초 뒤면 끝나는」 줄로 시작하면 느린 기계에서는 로그인하는 사이에 끝나서, 누른 줄이 이미 「다시 연결」이다.
    await each(() => ({ door: true, locale, bots: [bot(1, "detected", { updatedAtMs: Date.now() })] }), async (rig, { page, backend }, options) => {
      await openAssistants(page);
      await row(page).getByRole("button").click();
      await page.locator(`${DIALOG}[data-step="finishing"]`).waitFor();
      backend.bots[0]!.updatedAtMs = Date.now() - 10 * MIN;
      await comeBack(page);
      await page.getByTestId("oauth-restart").waitFor();
      expect(await primaries(page, DIALOG)).toEqual([again]);
      await shot(page, rig, "12-time-up", options, DIALOG);
      await press(page, "oauth-restart");
      await page.locator(`${DIALOG}[data-step="name"]`).waitFor();
      expect(await page.locator(DIALOG).innerText()).toContain("@seoyeon-dots-2");
    });
  }, 600_000);

  it.each(LOCALES)("%s: 승인 화면은 둘이 기다리면 고르게 하고, 시간이 지나면 ChatGPT에서 누를 것을 말한다", async (locale) => {
    const ko = locale === "ko-KR";
    await each(() => ({ door: true, locale, bots: [bot(1, "pairing_pending"), bot(2, "pairing_pending")], signals: { turnsOnSignals: true, signalsReachOthers: 2 } }), async (rig, { context }, options) => {
      const consent = await openConsent(context);
      await consent.getByTestId("oauth-consent-approve").waitFor();
      expect(await consent.getByRole("radio", { checked: true }).count()).toBe(0);
      expect(await consent.getByTestId("oauth-consent-approve").getAttribute("aria-disabled")).toBe("true");
      await shot(consent, rig, "13-two-waiting", options, "h1");
      await shot(consent, rig, "14-two-waiting-end", options, '[data-testid="oauth-consent-approve"]');
    });
    await each(() => ({ door: true, locale, bots: [bot(1, "pairing_pending")], expiresInMs: -1_000 }), async (rig, { context }, options) => {
      const consent = await openConsent(context);
      await consent.getByTestId("oauth-consent-expired").waitFor();
      expect(await consent.getByTestId("oauth-consent-expired").innerText()).toContain(ko ? "ChatGPT에서 「연결」을 다시 눌러 주세요" : "Press “Connect” in ChatGPT again");
      await shot(consent, rig, "15-consent-time-up", options, "h1");
    });
  }, 600_000);
});
