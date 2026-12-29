import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #8037 — 채널에서 연 에이전트 연결이 그 채널에서 끝난다. 처음(채널 머리의 멤버 수)부터 끝(입력 칸의 @이름)까지 실제 앱을
// 눌러 가며 **누르기 11 · 글자 0 · 복사 2** 를 넘으면 실패한다.
//
// 수는 시험 코드가 세지 않는다. 페이지 안의 귀가 진짜 누름(`isTrusted`) · 글자 넣기(`beforeinput`) · 클립보드 쓰기를 세므로,
// 화면에 누를 것이 하나 늘면 여기 숫자가 오른다. 주소도 페이지가 스스로 적은 기록(`pushState` · `replaceState`)을 읽는다.
//
// 가짜 서버는 상태 기계 하나다: 만들기 → (상대가 접속) 감지 → 승인 → (상대가 새 값으로 접속) 활성. 두 「접속」은 시험이
// 복사된 글을 실제로 읽어, 그 안의 값이 서버가 준 값과 같을 때만 일으킨다.
//
// 화면 남기기: `CONNECT_SHOTS=<폴더>` 를 주면 걸음마다 밝은 · 어두운 테마로 찍는다. 평소에는 찍지 않는다.
// =============================================================================

const BUDGET = { presses: 11, characters: 0, copies: 2 };
const SHOTS = process.env.CONNECT_SHOTS ?? "";
const SCHEMES = SHOTS ? (["light", "dark"] as const) : (["light"] as const);

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const GENERAL = "00000000-0000-7000-8000-0000000002a1";
const DESIGN = "00000000-0000-7000-8000-0000000002b2";
const HIDDEN = "00000000-0000-7000-8000-0000000002c3";
const AGENT = "0199aaaa-0000-7000-8000-0000000003d4";
const CONNECTION = "0199aaaa-0000-7000-8000-0000000005c1";
const CREDENTIAL_ID = "0199aaaa-0000-7000-8000-0000000006e1";
const FIRST_VALUE = "fixture-first-value";
const SECOND_VALUE = "fixture-second-value";
const AT = 1_785_238_400_000;

const channels = [
  { id: DESIGN, workspaceId: WS, kind: "public", name: "디자인", muted: false, browseListed: true },
  { id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
  { id: HIDDEN, workspaceId: WS, kind: "private", name: "인사", muted: false, browseListed: false },
];

function person(id: string, displayName: string, handle: string, role: string) {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role,
    displayName,
    handle,
    channelCount: channels.length,
    channelIds: channels.map((channel) => channel.id),
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

interface Backend {
  status: "none" | "pairing_pending" | "detected" | "active";
  identity: { displayName: string; handle: string } | null;
  approval: { approvedChannelIds: string[]; approvedScopes: string[] } | null;
  /** 상대 에이전트가 붙여 넣은 글로 접속한다. 글에 지금 통하는 값이 없으면 아무 일도 없다. */
  agentConnects: (pasted: string) => boolean;
}

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-connect-in-channel-vite-"));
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
  })();
`;


/** 페이지 안의 귀. 세는 것은 사람의 손이 낸 사건뿐이고, 켜기 전(로그인)의 것은 세지 않는다. */
const EFFORT = `
(() => {
  const effort = { on: false, presses: [], characters: 0, copies: [], urls: [] };
  window.__effort = effort;
  document.addEventListener("click", (event) => {
    if (!effort.on || !event.isTrusted) return;
    const hit = event.target instanceof Element ? event.target.closest("button, a, input, label, summary") : null;
    effort.presses.push(hit?.getAttribute("data-testid") ?? hit?.textContent?.trim() ?? "?");
  }, true);
  document.addEventListener("beforeinput", (event) => {
    if (effort.on) effort.characters += (event.data ?? "").length || 1;
  }, true);
  const clipboard = { writeText: async (text) => { if (effort.on) effort.copies.push(String(text)); } };
  Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => clipboard });
  for (const name of ["pushState", "replaceState"]) {
    const original = history[name].bind(history);
    history[name] = (...args) => { original(...args); if (effort.on) effort.urls.push(location.hash); };
  }
})();
`;

interface Effort {
  presses: string[];
  characters: number;
  copies: string[];
  urls: string[];
}
const readEffort = (page: Page) =>
  page.evaluate(() => (window as unknown as { __effort: Effort }).__effort);

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function openChannel(
  rig: Rig,
  options: { channelId: string; locale: string; scheme: "light" | "dark" }
): Promise<{ context: BrowserContext; page: Page; backend: Backend }> {
  const context = await rig.browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: options.locale,
    colorScheme: options.scheme,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const backend: Backend = {
    status: "none",
    identity: null,
    approval: null,
    agentConnects: (pasted) => {
      if (backend.status === "pairing_pending" && pasted.includes(FIRST_VALUE)) {
        backend.status = "detected";
        return true;
      }
      if (backend.status === "detected" && backend.approval && pasted.includes(SECOND_VALUE)) {
        backend.status = "active";
        return true;
      }
      return false;
    },
  };
  let changedAt = Date.now();
  const connection = () => ({
    id: CONNECTION,
    agentMemberId: AGENT,
    status: backend.status,
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: backend.approval?.approvedChannelIds ?? [],
    approvedScopes: backend.approval?.approvedScopes ?? [],
    ...(backend.approval ? { activeCredentialId: CREDENTIAL_ID } : {}),
    createdAtMs: changedAt,
    updatedAtMs: changedAt,
  });
  const roster = () => [
    person(ME, "한지후", "jihu", "owner"),
    person(PEER, "박서연", "seoyeon", "member"),
    ...(backend.identity
      ? [
          {
            ...person(AGENT, backend.identity.displayName, backend.identity.handle, "member"),
            kind: "agent",
            channelIds: backend.status === "active" ? (backend.approval?.approvedChannelIds ?? []) : [],
          },
        ]
      : []),
  ];

  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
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
    if (path.endsWith("/hosted-agent-connections")) {
      if (method !== "POST") {
        return json(route, { connections: backend.status === "none" ? [] : [connection()] });
      }
      const body = request.postDataJSON() as { displayName: string; handle: string };
      backend.identity = { displayName: body.displayName, handle: body.handle };
      backend.status = "pairing_pending";
      changedAt = Date.now();
      return json(
        route,
        {
          connection: connection(),
          pairingCredential: FIRST_VALUE,
          pairingExpiresAtMs: changedAt + 15 * 60_000 + 5_000,
        },
        201
      );
    }
    if (path.endsWith(`/hosted-agent-connections/${CONNECTION}/confirm`)) {
      backend.approval = request.postDataJSON() as Backend["approval"];
      changedAt = Date.now();
      return json(route, {
        connection: connection(),
        credentialId: CREDENTIAL_ID,
        credential: SECOND_VALUE,
        tokenType: "Bearer",
      });
    }
    if (path.endsWith(`/hosted-agent-connections/${CONNECTION}`)) {
      return json(route, { connection: connection(), cleanupArtifacts: [] });
    }
    if (path === "/v1/provider/effort-table") {
      return json(route, {
        schema: "momo.provider.effort_table.v0",
        levels: ["low", "medium", "high"],
        fallback: { efforts: ["low", "medium", "high"], defaultEffort: "medium" },
        providers: [],
      });
    }
    // 새 에이전트에는 프로필이 아직 없다.
    if (path.endsWith("/profile")) return json(route, { error: { code: "not_found", message: "none" } }, 404);
    // 빠른 추가를 켜지 않은 서버(새 설치의 기본값).
    if (path.endsWith("/hosted-team-agents/addable")) {
      return json(route, { error: { code: "hosted_delivery_disabled", message: "off" } }, 409);
    }
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/roster")) return json(route, { members: roster() });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/pins")) return json(route, { pins: [] });
    if (path.endsWith("/messages")) {
      const channelId = /\/channels\/([^/]+)\//.exec(path)?.[1]?.toLowerCase() ?? "";
      const lines = ["이번 주 배포 순서 정리해 둘게요.", "릴리스 노트 초안은 오늘 안에 올릴게요."];
      return json(route, {
        messages: lines.map((body, index) => ({
          id: `0199cccc-0000-7000-8000-${channelId.slice(-8)}000${index + 1}`,
          channelId,
          seq: index + 1,
          hlcTs: AT + index * 60_000,
          hlcCount: 0,
          authorMemberId: index === 0 ? ME : PEER,
          type: "text",
          body,
          state: "sent",
          createdAtMs: AT + index * 60_000,
        })),
      });
    }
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
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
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
  if (await page.getByTestId("onboarding-welcome").isVisible()) {
    await page.getByTestId("connect-entry-submit").click();
  }
  await page.getByTestId("login-email").fill("jihu@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();
  await page.locator(`[data-testid="channel-item"][data-channel-id="${options.channelId}"]`).click();
  await page.waitForFunction((id) => window.location.hash === `#/c/${id}`, options.channelId);
  await page.getByTestId("channel-member-count").waitFor({ state: "visible" });
  // 여기부터가 사람이 하는 일이다.
  await page.evaluate(() => {
    (window as unknown as { __effort: { on: boolean } }).__effort.on = true;
  });
  return { context, page, backend };
}

/** 상대 서비스에 붙이고 이 창으로 돌아왔다. 돌아온 탭은 기다리던 상태를 바로 다시 묻는다. */
async function pasteElsewhere(page: Page, backend: Backend, copy: number) {
  const pasted = (await readEffort(page)).copies[copy];
  expect(pasted, "복사된 글").toBeDefined();
  expect(backend.agentConnects(pasted ?? ""), "붙인 글에 지금 통하는 값이 있다").toBe(true);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
}

const press = (page: Page, testId: string) => page.getByTestId(testId).click();

describe("채널에서 연 에이전트 연결이 그 채널에서 끝난다 (#8037)", () => {
  const CASES = [
    // 권하는 단추를 모두 누르는 가장 긴 길. 값 카드의 「붙여 넣었어요」 두 번까지 센다.
    { row: "generic", locale: "ko-KR", pressPasted: true, name: "에이전트", handle: "agent" },
    // 붙이고 돌아오면 저절로 넘어가는 길. 영어 화면에 한국어가 남지 않는지도 함께 본다.
    { row: "grok", locale: "en-US", pressPasted: false, name: "한지후's Grok Bot", handle: "jihu-grokbot" },
  ] as const;

  it.each(CASES)(
    "$row ($locale): 누르기 11 · 글자 0 · 복사 2 안에서 끝나고, 끝나면 입력 칸에 @이름이 있다",
    async ({ row, locale, pressPasted, name, handle }) => {
      for (const rig of rigs) {
        for (const scheme of SCHEMES) {
          const { context, page, backend } = await openChannel(rig, { channelId: GENERAL, locale, scheme });
          let step = 0;
          const seen: string[] = [];
          const look = async (name: string) => {
            const dialog = page.getByRole("dialog");
            if ((await dialog.count()) > 0) seen.push(await dialog.last().innerText());
            step += 1;
            if (!SHOTS || rig.engine !== "chromium") return;
            mkdirSync(SHOTS, { recursive: true });
            const file = `${row}-${locale.slice(0, 2)}-${String(step).padStart(2, "0")}-${name}-${scheme}.png`;
            await page.screenshot({ path: join(SHOTS, file) });
          };
          try {
            await press(page, "channel-member-count");
            await page.getByTestId("channel-member-add").waitFor();
            await look("members");
            await press(page, "channel-member-add");
            await press(page, "add-member-tab-agents");
            await page.getByTestId("quick-add-empty-connect").waitFor();
            await look("agents-tab");
            await press(page, "quick-add-empty-connect");
            await page.getByTestId("agent-connect-guide-dialog").waitFor();
            await look("guide");
            await press(page, `guide-connect-${row}`);

            // 이름은 이미 정해졌고 붙여 넣을 글이 바로 뜬다.
            await page.getByTestId("hosted-pairing-card").waitFor();
            expect(backend.identity, "종류에서 채운 이름").toEqual({ displayName: name, handle });
            const preview = await page.getByTestId("hosted-prompt-preview").innerText();
            expect(preview, "화면에는 값이 없다").not.toContain(FIRST_VALUE);
            await look("paste");
            await press(page, "hosted-prompt-copy");
            if (pressPasted) {
              await press(page, "hosted-secret-done");
              await page.getByTestId("hosted-recheck").waitFor();
              await look("waiting");
            }
            await pasteElsewhere(page, backend, 0);

            // 시작한 채널이 골라져 있고 권한은 접혀 있다.
            await page.getByTestId("hosted-channels").waitFor();
            const picked = page.locator('[data-testid="hosted-channels"] input:checked');
            expect(await picked.evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value))).toEqual([
              GENERAL,
            ]);
            expect(await page.getByTestId("hosted-scopes").isVisible(), "권한은 접혀 있다").toBe(false);
            await look("approve");
            await press(page, "hosted-confirm");
            await page.getByTestId("hosted-active-card").waitFor();
            await look("paste-again");
            await press(page, "hosted-swap-prompt-copy");
            if (pressPasted) {
              await press(page, "hosted-secret-done");
              await page.getByTestId("hosted-awaiting-proof").waitFor();
              await look("waiting-again");
            }
            await pasteElsewhere(page, backend, 1);
            await page.getByTestId("hosted-test-mention").waitFor();
            await look("connected");
            await press(page, "hosted-test-mention");
            await page.getByTestId("hosted-agent-wizard").waitFor({ state: "detached" });

            const composer = page.locator("#composer-input");
            await expect.poll(() => composer.inputValue()).toBe(`@${handle} `);
            await expect
              .poll(() => page.evaluate(() => document.activeElement?.id), { message: "초점은 입력 칸" })
              .toBe("composer-input");
            await look("channel");

            const effort = await readEffort(page);
            const label = `${rig.engine}: ${effort.presses.join(" → ")}`;
            expect(effort.presses.length, label).toBeLessThanOrEqual(BUDGET.presses);
            // 하한은 귀가 살아 있다는 증거다(아무것도 못 세면 상한은 늘 통과한다).
            expect(effort.presses.length, label).toBeGreaterThanOrEqual(9);
            expect(effort.characters, "글자").toBe(BUDGET.characters);
            expect(effort.copies.length, "복사").toBe(BUDGET.copies);
            for (const url of effort.urls) expect(url, "주소는 이 채널을 떠나지 않는다").toContain(`/c/${GENERAL}`);
            // 첫 글에는 첫 값만, 둘째 글에는 새 값만.
            expect(effort.copies[0]).not.toContain(SECOND_VALUE);
            expect(effort.copies[1]).not.toContain(FIRST_VALUE);
            for (const text of effort.copies) expect(text).toContain("/v1/mcp/agent-port");
            expect(backend.approval?.approvedChannelIds).toEqual([GENERAL]);
            expect(backend.approval?.approvedScopes).toEqual([
              "agent:port:connect",
              "agent:inbox:read",
              "messages:write",
              "agent:jobs:read",
              "agent:runs:callback",
            ]);
            if (locale === "en-US") {
              // 채널 · 사람 · 워크스페이스 이름(과 얼굴의 첫 글자)은 자료라 뺀다. 나머지 창 글과 붙여 넣을 글은 영어다.
              const words = [...seen, ...effort.copies]
                .join("\n")
                .replaceAll(/한지후|박서연|디자인|인사|새벽팀|^[한박]$/gm, "");
              expect(words.match(/[^\n]*[가-힣][^\n]*/g) ?? []).toEqual([]);
            }
          } finally {
            await context.close();
          }
        }
      }
    },
    300_000
  );

  it("고를 수 없는 채널에서 시작하면 까닭을 말하고, 채널 0개로는 승인되지 않는다", async () => {
    for (const rig of rigs) {
      for (const scheme of SCHEMES) {
        const { context, page, backend } = await openChannel(rig, { channelId: HIDDEN, locale: "ko-KR", scheme });
        try {
          await press(page, "channel-member-count");
          await press(page, "channel-member-add");
          await press(page, "add-member-tab-agents");
          await press(page, "quick-add-empty-connect");
          await press(page, "guide-connect-generic");
          await press(page, "hosted-prompt-copy");
          await pasteElsewhere(page, backend, 0);
          const blocked = page.getByTestId("hosted-start-channel-blocked");
          await blocked.waitFor();
          expect(await blocked.innerText()).toContain("#인사");
          expect(await blocked.innerText()).toContain("먼저 이 채널에 에이전트를 멤버로 추가해 주세요.");
          expect(await page.locator('[data-testid="hosted-channels"] input:checked').count()).toBe(0);
          const approve = page.getByTestId("hosted-confirm");
          expect(await approve.getAttribute("aria-disabled")).toBe("true");
          if (SHOTS && rig.engine === "chromium") {
            await page.screenshot({ path: join(SHOTS, `blocked-ko-approve-${scheme}.png`) });
          }
          // 잠긴 채로 초점은 받는 단추라 억지로 눌러 본다.
          await approve.click({ force: true });
          await page.waitForTimeout(300);
          expect(backend.approval, "잠긴 승인은 요청을 보내지 않는다").toBeNull();
          await page.locator(`#hosted-channels-${DESIGN}`).check();
          expect(await approve.getAttribute("aria-disabled")).toBeNull();
          await approve.click();
          await page.getByTestId("hosted-active-card").waitFor();
          expect(backend.approval?.approvedChannelIds).toEqual([DESIGN]);
        } finally {
          await context.close();
        }
      }
    }
  }, 300_000);
});
