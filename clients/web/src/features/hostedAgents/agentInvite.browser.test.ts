import { aiConsentOff } from "@momo/core/testkit";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, acquireSpaOrigin, type SpaOriginHandle } from "@/testing/browserRig";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import { waitForRectSettle } from "@/testing/waitForSettle";

// =============================================================================
// #8153 — 채널에서 시작한 에이전트 초대(ADR-0162 증보 18 AO-3의 IV-U1 · U2 · U3 · U4 · U6 · U7 · U8).
// 실제 앱을 눌러 가며 **누르기 5 · 글자 0 · 복사 1** 을 넘으면 실패한다. 수는 페이지 안의 귀가 센다.
//
// 가짜 클립보드는 `write`(글을 약속으로 받는 꼴)를 가졌다. 맥 앱의 WebKit은 답을 기다린 뒤의 복사를 거절하므로, 「누른 순간
// 걸었는가」를 서버가 답한 때와 견줘 본다. 실제 WKWebView의 클립보드는 이 시험이 증명하지 않는다.
//
// 화면 남기기: `INVITE_SHOTS=<폴더>` 를 주면 장면마다 밝은 · 어두운 테마로 찍는다. 권한 고르기와 채널에 앉히기(#8092)는 두 엔진 · 두 폭 · 두
// 언어로 찍는다.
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
/** 기밀 채널. 화면은 그 사실을 모르므로 서버의 거절로만 안다. */
const SEALED = "00000000-0000-7000-8000-0000000002d4";
/** 시험 안에서 만드는 채널. */
const MADE = "00000000-0000-7000-8000-0000000002e5";
const agentId = (n: number) => `0199aaaa-0000-7000-8000-0000000003d${n}`;
const connectionId = (n: number) => `0199aaaa-0000-7000-8000-0000000005c${n}`;
const inviteId = (n: number) => `0199aaaa-0000-7000-8000-0000000006e${n}`;
const code = (n: number) => `fixture-invite-code-${n}`;
const HOUR = 3_600_000;
const BASE_SCOPES = ["agent:port:connect", "agent:inbox:read", "agent:jobs:read", "agent:runs:callback", "messages:write"];
const FULL_SCOPES = [...BASE_SCOPES, "messages:read", "workspace:propose", "workspace:initiate"];

const channels = [
  { id: DESIGN, workspaceId: WS, kind: "public", name: "디자인", muted: false, browseListed: true },
  { id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
  { id: HIDDEN, workspaceId: WS, kind: "private", name: "인사", muted: false, browseListed: false },
  { id: SEALED, workspaceId: WS, kind: "public", name: "계약", muted: false, browseListed: true },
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
  /** 초대받은 채널 말고 더 앉힌 채널. */
  also: string[];
}

/** 초대한 사람에게 가는 알림 한 줄(ADR-0162 증보 18 IV7). */
interface Notice {
  id: string;
  action: "invite_entered" | "invite_reused";
  seat: Seat;
  createdAtMs: number;
  readAtMs?: number;
}

const notice = (n: number, action: Notice["action"], of: Seat, createdAtMs = Date.now() - 60_000): Notice => ({
  id: `0199dddd-0000-7000-8000-0000000007f${n}`, action, seat: of, createdAtMs,
});

interface Backend {
  seats: Seat[];
  notices: Notice[];
  noticeReads: string[];
  noticeListReads: number;
  creates: Record<string, unknown>[];
  /** `POST …/channels/{ch}/members`의 본문. */
  seated: Record<string, unknown>[];
  renews: number;
  cancels: number;
  disconnects: string[];
  listReads: number;
  /** 시험 안에서 만든 채널. */
  made: (typeof channels)[number][];
  /** 만들기의 답이 나간 때. */
  answeredAt: number;
  redeem: (pasted: string) => boolean;
  enter: () => void;
}

interface Options {
  channelId?: string;
  /** 내 채널 목록에 없는 채널. 채널 밖 소유자다. */
  hiddenChannelId?: string;
  locale?: string;
  scheme?: "light" | "dark";
  /** `agentInvitesEnabled`. `undefined`면 옛 서버처럼 칸이 없다. */
  enabled?: boolean;
  role?: string;
  seats?: Seat[];
  /** 첫 만들기는 서버에 남지만 답이 오지 않는다. */
  loseFirstAnswer?: boolean;
  /** 만든 뒤 첫 목록 읽기도 끊긴다: 남은 초대가 있는지 모른 채로 창이 돌아온다. */
  loseFirstList?: boolean;
  /** 전 권한 초대를 아직 만들지 못하는 서버: 여덟을 400으로 거절한다. */
  oldServer?: boolean;
  /** 앉힌 답의 `hostedApproval`. 없으면 옛 서버처럼 칸이 없다. */
  seatAnswer?: Record<string, unknown>;
  /** 연결 목록을 읽지 못한다. */
  connectionsDown?: boolean;
  /** `channelId` 채널의 이름. */
  channelName?: string;
  clipboardBlocked?: boolean;
  /** 창을 여는 사이 서버의 스위치가 꺼졌다. */
  switchedOff?: boolean;
  arrivalOf?: Seat;
  notices?: Notice[];
}

/** 새로 초대하는 Hermes의 처음 이름은 초대하는 사람의 것이다(#8092). */
const mine = (locale: string) => ({ displayName: locale === "ko-KR" ? "한지후의 Hermes" : "한지후's Hermes", handle: "jihu-hermes" });

function seat(n: number, over: Record<string, unknown> = {}, name = "Hermes", handle = "hermes", connection = "pairing_pending"): Seat {
  const createdAtMs = Date.now() - 60_000;
  return {
    invite: {
      id: inviteId(n), connectionId: connectionId(n), agentMemberId: agentId(n), channelId: GENERAL, approvedScopes: BASE_SCOPES,
      entry: "direct", status: "pending", invitedByMemberId: ME, createdAtMs, expiresAtMs: createdAtMs + HOUR, ...over,
    },
    name, handle, agent: n, connection, also: [],
  };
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
  let offset = 0;
  /** 서버가 내 개인 채널로 한 프레임을 민다. */
  window.__pushPersonal = (data) => {
    for (const socket of sockets) {
      for (const channel of socket.subscriptions) {
        if (!channel.startsWith("user:read-state#")) continue;
        offset += 1;
        socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ push: { channel, pub: { data, offset } } }) }));
      }
    }
  };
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
    notices: options.notices ?? [], noticeReads: [], noticeListReads: 0,
    creates: [], seated: [], made: [], renews: 0, cancels: 0, disconnects: [], listReads: 0, answeredAt: 0,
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
      approvedScopes: row.invite.approvedScopes, inviteId: row.invite.id, createdAtMs: 1, updatedAtMs: 1,
    }));
  const roster = () => {
    const agents = new Map(backend.seats.map((row) => [row.invite.agentMemberId, row]));
    return [
      { ...person(ME, "한지후", "jihu", options.role ?? "owner"), channelIds: [...channels, ...backend.made].flatMap(({ id }) => (id === options.hiddenChannelId ? [] : [id])) },
      person(PEER, "박서연", "seoyeon", "member"),
      { ...person(COMETTO, "코메토", "cometto", "member"), kind: "agent", defaultIdentity: true },
      ...[...agents.values()].map((row) => ({
        ...person(row.invite.agentMemberId, row.name, row.handle, "member"),
        kind: "agent", executionPlace: "external_connection", classification: "team", classificationStatus: "classified",
        channelIds: row.connection === "active" ? [row.invite.channelId, ...row.also] : [],
      })),
    ];
  };

  let lostList = false;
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
      const body = request.postDataJSON() as { displayName: string; handle: string; approvedScopes?: string[] };
      backend.creates.push(body);
      if (body.approvedScopes && (options.oldServer || [...body.approvedScopes].sort().join() !== [...FULL_SCOPES].sort().join())) {
        return json(route, { error: { code: "agent_invite_scope_not_open", message: "x" } }, 400);
      }
      if (options.switchedOff) return json(route, { error: { code: "agent_invites_disabled", message: "x" } }, 409);
      if (create[1] === SEALED) return json(route, { error: { code: "channel_not_eligible", reason: "confidential", message: "x" } }, 409);
      if (roster().some((member) => member.handle === body.handle)) {
        return json(route, { error: { code: "agent_handle_taken", message: "x" } }, 409);
      }
      const n = backend.seats.length + 1;
      // 서버의 시계는 이 기계보다 조금 빠르다.
      const at = Date.now() + 500;
      const made = seat(
        n, { channelId: create[1], createdAtMs: at, expiresAtMs: at + HOUR, approvedScopes: body.approvedScopes ?? BASE_SCOPES }, body.displayName, body.handle
      );
      backend.seats.push(made);
      if (options.loseFirstAnswer && backend.creates.length === 1) return route.abort("connectionreset");
      // 답은 늦게 온다. 그동안 누른 자리의 권한이 살아 있기를 기대하면 안 된다.
      await new Promise((resolve) => setTimeout(resolve, 80));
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
        const { agentMemberId, connectionId: heldConnection, approvedScopes } = held.invite;
        const next = seat(
          n, { agentMemberId, connectionId: heldConnection, approvedScopes, createdAtMs: Date.now(), expiresAtMs: Date.now() + HOUR }, held.name, held.handle
        );
        backend.seats.push(next);
        return json(route, { invite: next.invite, code: code(n) }, 201);
      }
      return json(route, { invite: held.invite });
    }
    if (path.endsWith("/agent-invites")) {
      backend.listReads += 1;
      if (options.loseFirstList && backend.creates.length === 1 && !lostList) {
        lostList = true;
        return route.abort("connectionreset");
      }
      return json(route, { invites: backend.seats.map((row) => row.invite).reverse() });
    }
    if (path.endsWith("/agent-owner-notifications")) {
      backend.noticeListReads += 1;
      return json(route, {
        notifications: backend.notices.map((one) => ({
          id: one.id, workspaceId: WS, agentMemberId: one.seat.invite.agentMemberId, actorMemberId: one.seat.invite.agentMemberId,
          action: one.action, auditLogId: one.id, summaryLine: "x", createdAtMs: one.createdAtMs,
          inviteId: one.seat.invite.id, channelId: one.seat.invite.channelId, ...(one.readAtMs === undefined ? {} : { readAtMs: one.readAtMs }),
        })),
      });
    }
    const readNotice = /\/agent-owner-notifications\/([^/]+)\/read$/.exec(path);
    if (readNotice) {
      backend.noticeReads.push(readNotice[1] ?? "");
      for (const one of backend.notices) if (one.id === readNotice[1]) one.readAtMs ??= Date.now();
      return route.fulfill({ status: 204, body: "" });
    }
    const disconnect = /\/hosted-agent-connections\/([^/]+)\/disconnect$/.exec(path);
    if (disconnect) {
      backend.disconnects.push(disconnect[1] ?? "");
      for (const row of backend.seats) if (row.invite.connectionId === disconnect[1]) row.connection = "cleanup_pending";
      return json(route, { connection: connections()[0], cleanupArtifacts: [], startedNow: true });
    }
    if (path.endsWith("/hosted-agent-connections")) {
      return options.connectionsDown ? json(route, { error: { code: "busy", message: "x" } }, 503) : json(route, { connections: connections() });
    }
    const adding = /\/channels\/([^/]+)\/members$/.exec(path);
    if (adding && method === "POST") {
      const body = request.postDataJSON() as { memberId: string };
      backend.seated.push(body);
      backend.seats.find((row) => row.invite.agentMemberId === body.memberId)?.also.push(adding[1] ?? "");
      return json(route, {
        membership: { id: "m1", workspaceId: WS, channelId: adding[1], memberId: body.memberId, role: "member", joinedAtMs: 1 },
        ...(options.seatAnswer ? { hostedApproval: options.seatAnswer } : {}),
      });
    }
    if (path === "/v1/provider/effort-table") {
      return json(route, { schema: "momo.provider.effort_table.v0", levels: ["low"], fallback: { efforts: ["low"], defaultEffort: "low" }, providers: [] });
    }
    if (path.endsWith("/profile")) return json(route, { error: { code: "not_found", message: "none" } }, 404);
    if (path.endsWith("/hosted-team-agents/addable")) return json(route, { error: { code: "hosted_delivery_disabled", message: "off" } }, 409);
    if (path.endsWith("/channels")) {
      if (method === "POST") {
        const made = { ...(request.postDataJSON() as { kind: string; name: string }), id: MADE, workspaceId: WS, muted: false, browseListed: true };
        backend.made.push(made);
        return json(route, { channel: made, creatorMembership: { id: "m0", workspaceId: WS, channelId: MADE, memberId: ME, role: "owner", joinedAtMs: 1 } }, 201);
      }
      const named = [...channels, ...backend.made].map((channel) => (options.channelName && channel.id === channelId ? { ...channel, name: options.channelName } : channel));
      return json(route, { channels: named.filter((channel) => channel.id !== options.hiddenChannelId) });
    }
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
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    return json(route, {});
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: FAKE_SOCKET });
  await page.addInitScript({ content: EFFORT });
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
            member: { id: memberId, workspaceId, kind: "human", displayName: "한지후", handle: "jihu" },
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
  await page.evaluate((blocked) => {
    const effort = (window as unknown as { __effort: { on: boolean; blocked: boolean } }).__effort;
    effort.on = true;
    effort.blocked = blocked;
  }, options.clipboardBlocked === true);
  return { context, page, backend };
}

const press = (page: Page, testId: string) => page.getByTestId(testId).click();
/** 잠긴 단추를 억지로 누른다. `force`는 자리가 멈추기를 기다리지 않아서, 목록이 늦게 와 줄이 내려가는 사이에 누르면 엉뚱한 곳을 누른다. */
const forcePress = async (page: Page, testId: string) => {
  await waitForRectSettle(page, `[data-testid="${testId}"]`);
  await page.getByTestId(testId).click({ force: true });
};
/** 알림이 생겼을 때와 읽었을 때의 신호는 같은 모양이다. */
const signal = (page: Page, action: Notice["action"]) =>
  page.evaluate((name) => {
    (window as unknown as { __pushPersonal: (data: unknown) => void }).__pushPersonal({ type: "agent.owner_notified", v: 1, payload: { action: name } });
  }, action);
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

/** #8092의 장면은 두 엔진 · 두 폭으로 남긴다. 창을 연 채 폭만 바꾼다. 창이 아닌 장면은 `at`을 화면 안으로 데려온다. */
async function shotWidths(page: Page, rig: Rig, name: string, options: Options, at?: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const [width, height] of [[390, 844], [1280, 860]] as const) {
    await page.setViewportSize({ width, height });
    if (at) await page.locator(at).scrollIntoViewIfNeeded();
    await waitForRectSettle(page, at ?? '[role="dialog"]');
    await page.screenshot({ path: join(SHOTS, `8092-${name}-${rig.engine}-${width}-${(options.locale ?? "ko-KR").slice(0, 2)}-${options.scheme ?? "light"}.png`) });
  }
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
        expect(backend.creates).toEqual([mine(locale)]);
        const [sentence, address] = (effort.copies[0] ?? "").split("\n");
        expect(sentence).toContain("#general");
        expect(address).toBe(`${origin}/v1/agent-invites/${inviteId(1)}#${code(1)}`);

        // 코드는 화면 · 주소창 · 저장소에 없다.
        await look("w3");
        // 기다리는 동안 도는 그림은 창의 마지막 줄에 있다. 기울어 가장 커졌을 때도 스크롤 칸 안이어야 막대가 생겼다 사라지지 않는다.
        const corner = await page.getByTestId("agent-invite-status").evaluate((status) => {
          const mark = status.querySelector("svg")!;
          const spin = mark.getAnimations()[0];
          if (!spin) return null;
          spin.pause();
          spin.currentTime = Number(spin.effect!.getTiming().duration) / 8;
          const port = status.closest("[data-dialog-scrollport]")!.getBoundingClientRect();
          const tilted = mark.getBoundingClientRect();
          spin.play();
          return { size: tilted.height, room: port.bottom - tilted.bottom };
        });
        expect(corner?.size, "정말 기울여 쟀다").toBeGreaterThan(22);
        expect(corner?.room, `${rig.engine}: 도는 그림이 스크롤 칸을 넘친다`).toBeGreaterThanOrEqual(0);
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
        await expect.poll(() => page.getByTestId("agent-invite-entered").innerText()).toContain("@jihu-hermes");
        await look("entered");
        await page.getByTestId("agent-invite-dialog").locator("header button").click();
        await page.getByTestId("agent-invite-dialog").waitFor({ state: "detached" });
        if (locale === "en-US") {
          const words = [...seen, ...effort.copies].join("\n").replaceAll(/한지후|박서연|코메토|디자인|새벽팀|^한$/gm, ""); // 「한」은 이름의 첫 글자 얼굴이다.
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
      () => {
        const one = seat(1, { status: "entered", enteredAtMs: Date.now() - 30_000, reusedAtMs: Date.now() }, "Hermes", "hermes", "active");
        return { enabled: true, seats: [one], notices: [notice(1, "invite_reused", one)] };
      },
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
        // 멤버 추가에서 열어 답해도 띠가 함께 내려간다. 다시 쓰여 새 알림이 와도 내보내면 그것이 답이다.
        await expect.poll(() => backend.noticeReads.length).toBe(1);
        backend.notices.push(notice(2, "invite_reused", backend.seats[0]!));
        await signal(page, "invite_reused");
        await openAgentsTabAgain(page);
        await open();
        await press(page, "agent-invite-evict-and-invite");
        await page.getByTestId("agent-invite-copy").waitFor();
        expect(backend.disconnects).toEqual([connectionId(1)]);
        await expect.poll(() => backend.noticeReads.length).toBe(2);
        expect(await page.getByTestId("agent-invite-dialog").innerText()).toContain("Hermes 초대");
        expect(backend.creates).toEqual([]);
        await press(page, "agent-invite-copy");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toEqual([{ displayName: "Hermes", handle: "hermes-2" }]);
      }
    );
  }, 200_000);

  it("들어오면 초대한 사람의 인박스에 한 줄이 바로 서고, 누르면 도착 줄로 간다", async () => {
    await each(
      () => {
        const one = seat(1, { status: "entered", enteredAtMs: Date.now() }, "Hermes", "hermes", "active");
        return { enabled: true, seats: [one], arrivalOf: one };
      },
      async (rig, { page, backend }, options) => {
        await page.getByTestId("nav-inbox").click();
        await page.getByTestId("inbox-empty").waitFor();
        expect(backend.noticeListReads).toBeGreaterThan(0);
        backend.notices.push(notice(1, "invite_entered", backend.seats[0]!));
        await signal(page, "invite_entered");
        const row = page.locator('[data-testid="mailbox-row"][data-kind="arrival"]');
        await row.waitFor();
        await expect.poll(() => page.title()).toMatch(/^\(1\)/);
        expect(await row.innerText()).toContain("초대를 받고 들어왔어요");
        await shot(page, rig, "inbox-arrival", options);
        await row.focus();
        await page.keyboard.press("Enter");
        const line = page.locator('[data-testid="system-line"]');
        await line.waitFor();
        await expect.poll(() => line.innerText()).toBe("한지후 님이 Hermes를 초대했어요 · 내보내기");
        expect(backend.noticeReads).toEqual([backend.notices[0]!.id]);
        // 찾아온 줄이 시스템 줄이어도 「찾지 못했다」고 하지 않는다.
        await page.waitForTimeout(3_500);
        expect(await page.getByTestId("chat-anchor-missed").count()).toBe(0);
        await page.getByTestId("nav-inbox").click();
        await row.waitFor();
        expect(await row.getAttribute("data-unread")).toBe("false");
        expect(await page.title()).not.toMatch(/^\(/);
      }
    );
  }, 200_000);

  it("두 번 쓰였다는 띠는 답할 때까지 남는다: Esc와 새로 고침으로는 내려가지 않고 「맞아요」로만 내려간다", async () => {
    await each(
      () => {
        const one = seat(1, { status: "entered", enteredAtMs: Date.now() - 30_000, reusedAtMs: Date.now() }, "Hermes", "hermes", "active");
        return { enabled: true, seats: [one], notices: [notice(1, "invite_reused", one)] };
      },
      async (rig, { page, backend }, options) => {
        const band = page.getByTestId("agent-invite-reuse-band");
        await band.waitFor();
        await shot(page, rig, "reuse-band", options);
        const check = band.getByRole("button");
        await check.click();
        await page.getByTestId("agent-invite-correct").waitFor();
        // 물음은 창의 설명이다: 제목 곁에 이어져야 화면 읽기가 무엇을 묻는지 말한다.
        const described = await page.getByTestId("agent-invite-dialog").evaluate((el) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent);
        expect(described).toBe("두 번째는 막았어요. 먼저 들어온 Hermes가 맞는지 확인해 주세요.");
        await pressEscapeWhenReady(page);
        await page.getByTestId("agent-invite-dialog").waitFor({ state: "detached" });
        await expect.poll(() => check.evaluate((el) => el === document.activeElement), { message: "초점은 띠의 단추로 돌아온다" }).toBe(true);
        expect(backend.noticeReads).toEqual([]);
        await page.evaluate(() => { window.location.hash = "/settings"; });
        await band.waitFor({ state: "detached" });
        await page.evaluate((id) => { window.location.hash = `/c/${id}`; }, GENERAL);
        await band.waitFor();
        await page.reload({ waitUntil: "domcontentloaded" });
        await band.waitFor();
        await check.click();
        await press(page, "agent-invite-correct");
        await band.waitFor({ state: "detached" });
        expect(backend.noticeReads).toEqual([backend.notices[0]!.id]);
        expect(backend.disconnects).toEqual([]);
        await expect.poll(() => page.evaluate(() => document.activeElement !== document.body), { message: "띠가 사라져도 초점은 화면에 남는다" }).toBe(true);
      }
    );
  }, 200_000);

  it("들어오기 전에 두 번 쓰인 초대는 물을 것이 없어서, 닫혔다는 말을 보면 띠가 내려간다", async () => {
    await each(
      () => {
        const one = seat(1, { status: "closed", closedReason: "reused_before_entry", reusedAtMs: Date.now() });
        return { enabled: true, seats: [one], notices: [notice(1, "invite_reused", one)] };
      },
      async (rig, { page, backend }, options) => {
        const band = page.getByTestId("agent-invite-reuse-band");
        await band.getByRole("button").click();
        await page.getByTestId("agent-invite-ended").waitFor();
        expect(await page.getByTestId("agent-invite-correct").count()).toBe(0);
        // 어느 에이전트의, 어느 채널의 초대인지 말한다.
        expect((await page.getByTestId("agent-invite-closed-of").innerText()).split(/\n+/)).toEqual(["Hermes", "#general"]);
        await shot(page, rig, "closed-before-entry", options);
        await band.waitFor({ state: "detached" });
        expect(backend.noticeReads).toEqual([backend.notices[0]!.id]);
      }
    );
  }, 200_000);

  it("채널 밖 소유자의 새 초대는 누르기 전에 잠겨 까닭을 말하고, 내보낸 에이전트의 들어왔어요도 읽은 것이 된다", async () => {
    await each(
      () => {
        const one = seat(1, { channelId: DESIGN, status: "entered", enteredAtMs: Date.now() - 30_000, reusedAtMs: Date.now() }, "Hermes", "hermes", "active");
        return { enabled: true, seats: [one], hiddenChannelId: DESIGN, notices: [notice(1, "invite_reused", one), notice(2, "invite_entered", one)] };
      },
      async (rig, { page, backend }, options) => {
        await page.getByTestId("agent-invite-reuse-band").getByRole("button").click();
        await press(page, "agent-invite-evict-and-invite");
        const blocked = page.getByTestId("agent-invite-blocked");
        await blocked.waitFor();
        expect(await blocked.innerText()).toContain("이 채널의 멤버만 초대할 수 있어요.");
        await shot(page, rig, "outside-owner", options);
        const dialog = page.getByTestId("agent-invite-dialog");
        expect(await dialog.getAttribute("aria-describedby"), "묻는 장면이 지나면 설명도 없다").toBeNull();
        await page.getByTestId("agent-invite-copy").click({ force: true });
        await page.waitForTimeout(200);
        expect(backend.creates).toEqual([]);
        await expect.poll(() => [...backend.noticeReads].sort()).toEqual(backend.notices.map((one) => one.id).sort());
        await press(page, "agent-invite-channel-change");
        await page.getByTestId("agent-invite-channel-choice").filter({ hasText: "general" }).click();
        await blocked.waitFor({ state: "detached" });
        await press(page, "agent-invite-copy");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toEqual([{ displayName: "Hermes", handle: "hermes-2" }]);
        // 복사하자마자 「1시간」이 61분이 되지 않는다.
        expect(await page.getByTestId("agent-invite-status").innerText()).toContain("60분");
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

  it("초대할 수 없는 줄 이미 아는 채널은 누르기 전에 잠그고 까닭과 다른 길을 세운다", async () => {
    await each({ enabled: true, channelId: HIDDEN }, async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      const reason = page.getByTestId("agent-invite-channel-locked");
      await reason.waitFor();
      await shot(page, rig, "channel-locked", options);
      await forcePress(page, "agent-invite-hermes");
      await page.waitForTimeout(200);
      expect(await page.getByTestId("agent-invite-dialog").count()).toBe(0);
      expect(backend.creates).toEqual([]);
      await press(page, "agent-invite-other-way");
      await page.getByTestId("guide-connect-generic").waitFor();
    });
  }, 200_000);

  it("부르는 이름이 이름을 따라가고, 겹치면 핸들에만 번호가 붙는다", async () => {
    await each(
      () => ({ enabled: true, seats: [seat(1, { status: "cancelled" }, "Claude", "claude-4", "revoked")] }),
      async (rig, { page, backend }, options) => {
        await openAgentsTab(page);
        await press(page, "agent-invite-generic");
        const dialog = page.getByTestId("agent-invite-dialog");
        const name = dialog.getByRole("textbox");
        await name.fill("Codex");
        await expect.poll(() => dialog.innerText()).toContain("@codex");
        await shot(page, rig, "named", options);
        await name.fill("Claude 4");
        await expect.poll(() => dialog.innerText()).toContain("@claude-4-2");
        await press(page, "agent-invite-copy");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toEqual([{ displayName: "Claude 4", handle: "claude-4-2" }]);
      }
    );
  }, 200_000);

  it("화면이 모르는 까닭은 서버의 답으로 말하고 다른 채널로 이어진다", async () => {
    await each({ enabled: true, channelId: SEALED }, async (rig, { page, backend }, options) => {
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
      await forcePress(page, "agent-invite-hermes");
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

// =============================================================================
// #8092 — 초대의 권한 고르기와, 바깥 에이전트를 다른 채널에 앉히기(ADR-0162 증보 20).
// =============================================================================

const LOCALES = SHOTS ? (["ko-KR", "en-US"] as const) : (["ko-KR"] as const);
/** 영어 화면에 남은 한글. 가짜 팀의 사람 · 채널 이름은 뺀다. */
const hangulLeft = (words: string) => words.replaceAll(/한지후|박서연|코메토|디자인|새벽팀/g, "").match(/[^\n]*[가-힣][^\n]*/g) ?? [];
const lines = async (page: Page, testId: string) => (await page.getByTestId(testId).innerText()).split(/\n+/);
async function chooseFull(page: Page) {
  await press(page, "agent-invite-access-change");
  await press(page, "agent-invite-access-full");
  await page.getByRole("menu").waitFor({ state: "detached" });
}

describe("초대의 권한 고르기 (#8092)", () => {
  it.each([
    ["ko-KR", ["기본", "부른 글과 이어진 답만 읽어요"], ["전 권한", "지난 대화까지 읽어요"]],
    ["en-US", ["Basic", "Reads only messages that call it and their replies"], ["Full access", "Reads past messages too"]],
  ])(
    "%s: 기본에서 시작하고, 사람이 고른 전 권한만 여덟을 보낸다. 고른 것은 창에 적혀 있다",
    async (locale, base, full) => {
      await each({ enabled: true, locale }, async (rig, { page, backend }, options) => {
        await openAgentsTab(page);
        await press(page, "agent-invite-hermes");
        await expect.poll(async () => (await lines(page, "agent-invite-reads")).slice(0, 2)).toEqual(base);
        await shotWidths(page, rig, "1-pick-base", options);

        // 글자판으로 연다: 지금 고른 것에 표가 있고, 고르면 초점이 연 단추로 돌아온다.
        await page.getByTestId("agent-invite-access-change").focus();
        await page.keyboard.press("Enter");
        const menu = page.getByRole("menu");
        await menu.waitFor();
        expect(await menu.getByRole("menuitemradio").allInnerTexts()).toEqual([full.join("\n"), base.join("\n")]);
        expect(await menu.getByRole("menuitemradio", { checked: true }).innerText()).toBe(base.join("\n"));
        await shotWidths(page, rig, "2-pick-menu", options);
        const seen = await page.getByTestId("agent-invite-dialog").evaluate((el) => el.textContent ?? "");
        await page.getByTestId("agent-invite-access-full").focus();
        await page.keyboard.press("Enter");
        await menu.waitFor({ state: "detached" });
        await expect.poll(async () => (await lines(page, "agent-invite-reads")).slice(0, 2)).toEqual(full);
        await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("agent-invite-access-change");
        await shotWidths(page, rig, "3-pick-full", options);

        await press(page, "agent-invite-copy");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.creates).toHaveLength(1);
        const { approvedScopes, ...rest } = backend.creates[0]!;
        expect(rest).toEqual(mine(locale));
        expect([...(approvedScopes as string[])].sort()).toEqual([...FULL_SCOPES].sort());
        // 만든 뒤의 창도 같은 말을 한다. 고르기는 사라졌고, 이제 초대가 말한다.
        expect(await page.getByTestId("agent-invite-full-access").innerText()).toBe(full.join(" · "));
        await shotWidths(page, rig, "11-copied-full", options);
        if (locale === "en-US") expect(hangulLeft(`${seen}\n${await page.getByTestId("agent-invite-dialog").innerText()}`)).toEqual([]);
      });
    },
    300_000
  );

  it.each(LOCALES)("%s: 전 권한을 못 만드는 서버면 기본으로 되돌리고 한 줄로 말하며, 다시 누르면 기본으로 들인다", async (locale) => {
    await each({ enabled: true, locale, oldServer: true }, async (rig, { page, backend }, options) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-hermes");
      const [base] = await lines(page, "agent-invite-reads");
      await chooseFull(page);
      await press(page, "agent-invite-copy");
      const refused = page.getByTestId("agent-invite-error");
      await refused.waitFor();
      expect(await refused.innerText()).toBe(
        locale === "ko-KR" ? "이 서버는 아직 전 권한 초대를 못 만들어요" : "This server can’t create full-access invites yet"
      );
      expect((await lines(page, "agent-invite-reads"))[0]).toBe(base);
      expect((await readEffort(page)).copies).toEqual([]);
      expect(backend.creates, "저절로 다시 보내지 않는다").toHaveLength(1);
      await shotWidths(page, rig, "4-old-server", options);
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(await refused.count()).toBe(0);
      expect(backend.creates[1]).toEqual(mine(locale));
    });
  }, 300_000);

  it("전 권한으로 만들다 답을 잃고 기본으로 바꾸면, 남은 전 권한 초대를 내주지 않고 기본으로 새로 만든다", async () => {
    await each({ enabled: true, loseFirstAnswer: true, loseFirstList: true }, async (_rig, { page, backend }) => {
      await openAgentsTab(page);
      await press(page, "agent-invite-hermes");
      await page.getByTestId("agent-invite-copy").waitFor();
      await chooseFull(page);
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-error").waitFor();
      await press(page, "agent-invite-access-change");
      await press(page, "agent-invite-access-base");
      expect(await page.getByTestId("agent-invite-error").count()).toBe(0);
      await press(page, "agent-invite-copy");
      await page.getByTestId("agent-invite-preview").waitFor();
      expect(backend.renews).toBe(0);
      expect(backend.creates.at(-1)).toEqual({ ...mine("ko-KR"), handle: "jihu-hermes-2" });
      const copied = (await readEffort(page)).copies;
      expect(copied).toHaveLength(1);
      const made = backend.seats.find((row) => copied[0]!.includes(`${row.invite.id}#`));
      expect(made?.invite.approvedScopes).toEqual(BASE_SCOPES);
    });
  }, 200_000);
});

describe("목록에서 다시 연 전 권한 초대 (#8092)", () => {
  it.each([
    ["ko-KR", "전 권한 · 지난 대화까지 읽어요"],
    ["en-US", "Full access · Reads past messages too"],
  ])("%s: 기다리는 창과 끝난 창이 전 권한을 말하고, 새로 복사한 창도 이어 말한다. 기본 초대에는 없다", async (locale, line) => {
    const ended = { status: "expired", expiresAtMs: Date.now() - 1_000 };
    await each(
      () => ({
        enabled: true, locale,
        seats: [
          seat(1, { approvedScopes: FULL_SCOPES }), seat(2, { ...ended, approvedScopes: FULL_SCOPES }, "Codex", "codex", "expired"), seat(3, {}, "Claude", "claude"),
        ],
      }),
      async (rig, { page, backend }, options) => {
        const reopen = async (name: string) => {
          await page.getByTestId("agent-invite-row").filter({ hasText: name }).getByTestId("agent-invite-open").click();
          await page.getByTestId("agent-invite-close").waitFor();
        };
        const said = page.getByTestId("agent-invite-full-access");
        await openAgentsTab(page);
        await reopen("Claude");
        await page.getByTestId("agent-invite-status").waitFor();
        expect(await said.count(), "기본 초대").toBe(0);
        await press(page, "agent-invite-close");

        await openAgentsTabAgain(page);
        await reopen("Hermes");
        expect(await said.innerText()).toBe(line);
        await shotWidths(page, rig, "12-reopened-full", options);
        await press(page, "agent-invite-close");

        await openAgentsTabAgain(page);
        await reopen("Codex");
        await page.getByTestId("agent-invite-ended").waitFor();
        expect(await said.innerText()).toBe(line);
        await shotWidths(page, rig, "13-expired-full", options);
        await press(page, "agent-invite-renew");
        await page.getByTestId("agent-invite-preview").waitFor();
        expect(backend.renews).toBe(1);
        expect(await said.innerText()).toBe(line);
      }
    );
  }, 300_000);

  it("두 번 쓰인 전 권한 초대는 맞는지 묻는 창에서도 무엇이 열려 있는지 말한다", async () => {
    await each(
      () => ({
        enabled: true,
        seats: [seat(1, { status: "entered", enteredAtMs: Date.now() - 30_000, reusedAtMs: Date.now(), approvedScopes: FULL_SCOPES }, "Hermes", "hermes", "active")],
      }),
      async (rig, { page }, options) => {
        await openAgentsTab(page);
        await page.locator('[data-testid="agent-invite-row"][data-phase="reused"]').getByTestId("agent-invite-open").click();
        await page.getByTestId("agent-invite-correct").waitFor();
        expect(await page.getByTestId("agent-invite-full-access").innerText()).toBe("전 권한 · 지난 대화까지 읽어요");
        await shotWidths(page, rig, "14-reused-full", options);
      }
    );
  }, 200_000);
});

describe("바깥 에이전트를 다른 채널에 앉히기 (#8092)", () => {
  /** `general`에 들어와 있는 뮤즈를 다른 채널에 앉힌다. */
  const elsewhere = (locale: string, approvedScopes = FULL_SCOPES): Options => ({
    enabled: true, locale, channelId: DESIGN, channelName: locale === "ko-KR" ? "배송" : "shipping",
    seats: [seat(1, { status: "entered", enteredAtMs: Date.now() - 30_000, approvedScopes }, locale === "ko-KR" ? "뮤즈" : "Muse", "muse", "active")],
  });
  const dialogWords = (page: Page) => page.getByTestId("add-channel-member-dialog").innerText();

  it.each([
    ["ko-KR", "#배송의 지난 대화까지 읽어요", "#배송에 들어왔어요"],
    ["en-US", "Reads past messages in #shipping too", "Added to #shipping"],
  ])(
    "%s: 전 권한 에이전트는 무엇을 읽게 되는지 말하고, 누르면 그것이 허락이라 들어왔다고 말한다",
    async (locale, reads, entered) => {
      await each(() => ({ ...elsewhere(locale), seatAnswer: { approved: true, effectiveReadTier: "history" } }), async (rig, { page, backend }, options) => {
        await openAgentsTab(page);
        const row = page.getByTestId("outside-seat-row");
        await row.waitFor();
        expect(await page.getByTestId("seat-reads").innerText()).toBe(reads);
        await shotWidths(page, rig, "5-add", options);
        const words = [await dialogWords(page)];
        await page.getByTestId("outside-seat-add").focus();
        await page.keyboard.press("Enter");
        await page.getByTestId("seat-result").waitFor();
        expect(await page.getByTestId("seat-result").innerText()).toBe(entered);
        expect(backend.seated).toEqual([{ memberId: agentId(1), role: "member" }]);
        // 누른 단추가 그대로 「대화로」가 된다. 명부를 다시 읽어도 줄은 제자리다.
        await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("quick-add-go-channel");
        await page.waitForTimeout(300);
        expect(await row.count()).toBe(1);
        await shotWidths(page, rig, "6-added", options);
        words.push(await dialogWords(page));
        if (locale === "en-US") expect(hangulLeft(words.join("\n"))).toEqual([]);
        await press(page, "quick-add-go-channel");
        await page.getByTestId("add-channel-member-dialog").waitFor({ state: "detached" });
      });
    },
    300_000
  );

  it.each(LOCALES)("%s: 서버가 허락하지 않았거나 답에 칸이 없으면 처음 부를 때 묻는다고 말한다", async (locale) => {
    for (const seatAnswer of [{ approved: false, reason: "connection_not_ready" }, undefined]) {
      await each(() => ({ ...elsewhere(locale, BASE_SCOPES), seatAnswer }), async (rig, { page }, options) => {
        await openAgentsTab(page);
        await page.getByTestId("outside-seat-row").waitFor();
        expect(await page.getByTestId("seat-reads").innerText()).toBe(
          locale === "ko-KR" ? "부른 글과 이어진 답만 읽어요" : "Reads only messages that call it and their replies"
        );
        await press(page, "outside-seat-add");
        await page.getByTestId("seat-result").waitFor();
        expect(await page.getByTestId("seat-result").innerText()).toBe(
          locale === "ko-KR" ? "처음 부를 때 한 번 물어요" : "You’ll be asked once, the first time it’s called"
        );
        if (seatAnswer) await shotWidths(page, rig, "7-asks-later", options);
      });
    }
  }, 300_000);

  it.each(LOCALES)("%s: 연결을 읽지 못하면 읽는 범위를 짐작하지 않고, 사람 칸의 줄도 같은 말을 한다", async (locale) => {
    await each(() => ({ ...elsewhere(locale), connectionsDown: true }), async (rig, { page }, options) => {
      await openAgentsTab(page);
      await page.getByTestId("outside-seat-row").waitFor();
      expect(await dialogWords(page)).not.toMatch(/지난 대화까지|이어진 답만|past messages|only messages/);
      await shotWidths(page, rig, "8-unknown", options);
    });
    await each(() => ({ ...elsewhere(locale), seatAnswer: { approved: true, effectiveReadTier: "history" } }), async (rig, { page }, options) => {
      await press(page, "channel-member-count");
      await press(page, "channel-member-add");
      const row = page.locator(`[data-testid="add-member-row"][data-member-id="${agentId(1)}"]`);
      await row.getByTestId("seat-reads").waitFor();
      await shotWidths(page, rig, "9-people", options);
      await row.getByTestId("add-member-button").click();
      await row.getByTestId("seat-result").waitFor();
      expect(await row.getByTestId("add-member-present").count()).toBe(1);
      await shotWidths(page, rig, "10-people-added", options);
    });
  }, 300_000);

  // ---- 창 밖의 자리: 에이전트 화면 「채널에 추가」 -------------------------------------------------
  const SECTION = '[data-testid="agent-hub-channels"]';
  /** 에이전트 화면을 열고 채널을 고른다. 고르는 사이 단추가 움직이지 않는지도 잰다. */
  async function pickOnAgentScreen(page: Page, channelId = DESIGN) {
    await page.evaluate((id) => { window.location.hash = `/agents?agent=${id}`; }, agentId(1));
    await page.getByTestId("agent-hub-channel-add").waitFor();
    await page.getByTestId("agent-hub-channel-add").scrollIntoViewIfNeeded();
    await waitForRectSettle(page, SECTION);
    const top = () => page.getByTestId("agent-hub-channel-add-submit").evaluate((el) => {
      const section = el.closest('[data-testid="agent-hub-channels"]')!.getBoundingClientRect();
      return Math.round(el.getBoundingClientRect().top - section.top);
    });
    const before = await top();
    await press(page, "agent-hub-channel-add");
    await page.locator(`[role="option"][data-value="${channelId}"]`).click();
    await page.getByTestId("seat-reads").waitFor();
    expect(await top(), "한 줄이 서도 누를 단추는 제자리다").toBe(before);
  }
  /** 누르기 전의 한 줄(`seat-reads`)과 앉힌 뒤의 답(`seat-result`)은 굴리지 않아도 누르는 단추 바로 아래에 보여야 한다. */
  async function underButton(page: Page, testId: "seat-reads" | "seat-result"): Promise<string> {
    await page.getByTestId(testId).waitFor();
    await waitForRectSettle(page, SECTION);
    const at = await page.getByTestId(testId).evaluate((el) => {
      const box = el.getBoundingClientRect();
      const seen = document.elementFromPoint(box.left + 4, box.top + box.height / 2);
      return {
        gap: box.top - document.querySelector('[data-testid="agent-hub-channel-add-submit"]')!.getBoundingClientRect().bottom,
        seen: seen !== null && (el === seen || el.contains(seen)),
      };
    });
    expect(at.seen, "굴리지 않아도 보인다").toBe(true);
    expect(at.gap).toBeGreaterThanOrEqual(0);
    expect(at.gap).toBeLessThanOrEqual(16);
    return page.getByTestId(testId).innerText();
  }

  it.each([
    ["ko-KR", "#배송의 지난 대화까지 읽어요", "#배송에 들어왔어요"],
    ["en-US", "Reads past messages in #shipping too", "Added to #shipping"],
  ])("%s: 에이전트 화면에서 채널을 고르면 무엇을 읽게 되는지 말하고, 앉힌 뒤에는 들어왔다고 말한다", async (locale, reads, entered) => {
    await each(() => ({ ...elsewhere(locale), seatAnswer: { approved: true, effectiveReadTier: "history" } }), async (rig, { page, backend }, options) => {
      await pickOnAgentScreen(page);
      expect(await page.getByTestId("seat-reads").innerText()).toBe(reads);
      await shotWidths(page, rig, "15-agent-screen", options, SECTION);
      await page.getByTestId("agent-hub-channel-add-submit").focus();
      await page.keyboard.press("Enter");
      expect(await underButton(page, "seat-result")).toBe(entered);
      expect(backend.seated).toEqual([{ memberId: agentId(1), role: "member" }]);
      // 명부를 다시 읽으면 그 채널이 위의 목록에 선다. 아래에는 앉힌 답만 남는다.
      await page.locator(`[data-testid="agent-hub-channel-row"][data-channel-id="${DESIGN}"]`).waitFor();
      expect(await underButton(page, "seat-result")).toBe(entered);
      expect(await page.getByTestId("seat-reads").count()).toBe(0);
      await shotWidths(page, rig, "16-agent-screen-added", options, SECTION);
    });
  }, 300_000);

  it.each(LOCALES)("%s: 에이전트 화면도 허락되지 않은 답이면 처음 부를 때 묻는다고 하고, 못 읽었으면 짐작하지 않는다", async (locale) => {
    await each(() => ({ ...elsewhere(locale, BASE_SCOPES), seatAnswer: { approved: false, reason: "channel_not_eligible" } }), async (rig, { page }, options) => {
      await pickOnAgentScreen(page);
      expect(await page.getByTestId("seat-reads").innerText()).toBe(
        locale === "ko-KR" ? "부른 글과 이어진 답만 읽어요" : "Reads only messages that call it and their replies"
      );
      await press(page, "agent-hub-channel-add-submit");
      expect(await underButton(page, "seat-result")).toBe(
        locale === "ko-KR" ? "#배송 · 처음 부를 때 한 번 물어요" : "#shipping · You’ll be asked once, the first time it’s called"
      );
      await shotWidths(page, rig, "17-agent-screen-asks", options, SECTION);
    });
    await each(() => ({ ...elsewhere(locale), connectionsDown: true }), async (rig, { page }, options) => {
      await pickOnAgentScreen(page);
      expect(await page.locator(SECTION).innerText()).not.toMatch(/지난 대화까지|이어진 답만|past messages|only messages/);
      await shotWidths(page, rig, "18-agent-screen-unknown", options, SECTION);
    });
  }, 300_000);

  it.each([[1280, 560], [390, 844]])("%i 폭: 단추가 화면 맨 아래에 걸려 있어도, 누르기 전의 한 줄과 앉힌 뒤의 답이 굴리지 않고 보인다", async (width, height) => {
    await each(() => ({ ...elsewhere("ko-KR"), seatAnswer: { approved: false, reason: "channel_not_eligible" } }), async (_rig, { page }) => {
      await page.setViewportSize({ width, height });
      await page.evaluate((id) => { window.location.hash = `/agents?agent=${id}`; }, agentId(1));
      const submit = page.getByTestId("agent-hub-channel-add-submit");
      await submit.waitFor();
      // 이어서 앉히면 목록이 한 줄씩 길어진다.
      for (const [channel, name] of [[DESIGN, "배송"], [HIDDEN, "인사"], [SEALED, "계약"]] as const) {
        await submit.evaluate((el) => el.scrollIntoView({ block: "end" }));
        expect(await submit.evaluate((el) => window.innerHeight - el.getBoundingClientRect().bottom), "아래에 한 줄이 설 자리가 없다").toBeLessThan(24);
        // 고르개를 마우스로 누르면 시험 도구가 화면을 옮긴다. 키보드로 고른다.
        await page.getByTestId("agent-hub-channel-add").evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
        await page.keyboard.press("Enter");
        await page.locator(`[role="option"][data-value="${channel}"]`).evaluate((el) => (el as HTMLElement).click());
        expect(await underButton(page, "seat-reads")).toBe(`#${name}의 지난 대화까지 읽어요`);
        expect(await page.getByTestId("seat-result").count(), "앞 채널의 답은 내려갔다").toBe(0);
        await submit.evaluate((el) => (el as HTMLElement).click());
        await page.locator(`[data-testid="agent-hub-channel-row"][data-channel-id="${channel}"]`).waitFor();
        expect(await underButton(page, "seat-result")).toBe(`#${name} · 처음 부를 때 한 번 물어요`);
      }
    });
  }, 300_000);

  // ---- 같은 창을 여는 다른 문: 채널을 만든 직후와 입력창의 @ ---------------------------------------
  it("채널을 만들고 이어 열린 창과 @에서 연 창에도 같은 한 줄이 선다", async () => {
    await each(elsewhere("ko-KR"), async (rig, { page, backend }, options) => {
      await page.getByTestId("composer-input").click();
      await page.keyboard.type("@");
      await press(page, "composer-mention-add-agent");
      await page.getByTestId("outside-seat-row").waitFor();
      expect(await page.getByTestId("seat-reads").innerText()).toBe("#배송의 지난 대화까지 읽어요");
      await shotWidths(page, rig, "19-from-mention", options);
      await press(page, "add-member-close");
      await page.getByTestId("add-channel-member-dialog").waitFor({ state: "detached" });

      // 만들기 단추는 채널 묶음에 다가가야 선다.
      await page.locator('[data-testid^="sidebar-section-"][data-testid$="-header"]').filter({ hasText: "채널" }).first().hover();
      await press(page, "new-channel");
      await press(page, "new-channel-create");
      await page.getByTestId("create-channel-dialog").getByRole("textbox").first().fill("launch");
      await press(page, "create-channel-submit");
      const row = page.locator(`[data-testid="add-member-row"][data-member-id="${agentId(1)}"]`);
      await row.getByTestId("seat-reads").waitFor();
      expect(await row.getByTestId("seat-reads").innerText()).toBe("#launch의 지난 대화까지 읽어요");
      await shotWidths(page, rig, "20-after-create", options);
      expect(backend.seated).toEqual([]);
    });
  }, 300_000);
});

/** 멤버 패널이 이미 열려 있을 때. */
async function openAgentsTabAgain(page: Page) {
  await page.getByTestId("agent-invite-dialog").waitFor({ state: "detached" });
  if (!(await page.getByTestId("channel-member-add").isVisible())) await press(page, "channel-member-count");
  await press(page, "channel-member-add");
  await press(page, "add-member-tab-agents");
}
