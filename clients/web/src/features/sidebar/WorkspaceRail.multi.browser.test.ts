import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #6657 (시안 5 K1 · Acceptance #1 · #2 · #3 · #4 · #6) — 실제 브라우저 엔진
// (Chromium · WebKit)에서 레일 다중 타일의 계산값 · 0px 자리 이동 · 9타일 화살표/Enter 전환 ·
// 전환 직후 첫 프레임 비움 · 좁은 폭(390 · 320) 대화 머리/카드 폭 불변을 잰다.
// 에이전트 격리 안에서는 ENGINES가 비어 건너뛴다(`@/testing/agentSandbox`).
// =============================================================================

const ACCOUNT_SEEDS = Array.from({ length: 9 }, (_, idx) => {
  const slot = idx + 1;
  const names = [
    "디자인팀",
    "제품본부",
    "플랫폼실",
    "보안팀",
    "인프라팀",
    "모바일실",
    "데스크탑팀",
    "데이터팀",
    "운영본부",
  ];
  return {
    slot,
    workspaceId: `00000000-0000-7000-8000-0000000000a${slot}`,
    channelId: `00000000-0000-7000-8000-00000000020${slot}`,
    memberId: `019f94e3-7a10-79cd-9dee-208f47edd90${slot}`,
    handle: `member${slot}`,
    displayName: `사용자${slot}`,
    slug: `team-${slot}`,
    wsName: names[idx]!,
    message: `워크스페이스${slot} 전용 대화 문장`,
  };
});

const ELSEWHERE_ID = "00000000-0000-7000-8000-0000000002f0";

type Rig = { engine: EngineName; browser: Browser };
const rigs: Rig[] = [];
let vite: ViteDevServer | null = null;
let http: Server | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-workspace-rail-multi-vite-"));
  // 미들웨어로만 붙이고 포트는 운영체제가 고른다(`accountSwitchDrafts.browser.test.ts`와 같은 틀).
  vite = await createServer({
    cacheDir,
    logLevel: "error",
    appType: "spa",
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  const server = createHttpServer((req, res) => {
    const pathname = req.url?.split("?")[0] ?? "";
    if (pathname.startsWith("/v1/") || pathname === "/health") {
      // vite.config.ts의 개발 프록시(127.0.0.1:28000)로 새지 않도록 앞단에서 끊는다.
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    vite!.middlewares(req, res);
  });
  http = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("브라우저 시험 포트가 없어요");
  }
  origin = `http://127.0.0.1:${address.port}`;
  const playwright = await import("playwright");
  for (const engine of ENGINES) {
    rigs.push({
      engine,
      browser: await playwright[engine].launch({ headless: true, timeout: 60_000 }),
    });
  }
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  http?.closeAllConnections?.();
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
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
    queueMicrotask(() => { if (this.onmessage) this.onmessage(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\\n") })); });
  }
  close() { this.readyState = 3; if (this.onclose) this.onclose(new CloseEvent("close", { code: 1000 })); }
}
FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
window.WebSocket = FakeSocket;
`;

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const wire = new WeakMap<Page, string[]>();
async function openSeededApp(
  rig: Rig,
  options: {
    count: number;
    viewport: { width: number; height: number };
    colorScheme: "light" | "dark";
    reducedMotion?: "reduce" | "no-preference";
    holdSlot2Refresh?: Promise<void>;
    delaySlot2RefreshMs?: number;
    delaySlot2ChannelsMs?: number;
    reauthSlots?: number[];
    rememberedEmail?: string;
    /** #7200: 쉬는 칸마다 확인기의 GET 둘이 받을 답 — 나를 부른 글 3 · 안 읽은 글만 · 없음 · 서버 오류. 지금 칸(1)도 같은 길로 읽는다. */
    idleReads?: Partial<Record<number, "mentions" | "unread" | "none" | "error">>;
    /** 나를 부른 글의 수(`idleReads`의 "mentions"). 기본 3. */
    mentions?: number;
    /** 목록 열을 접은 채로 연다(⌘B). */
    collapsed?: boolean;
    /** 지금 워크스페이스에 안 읽은 글이 있는 채널을 하나 더 둔다(열려 있지 않아 저절로 읽히지 않는다). */
    unreadElsewhere?: boolean;
  }
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await rig.browser.newContext({
    viewport: options.viewport,
    locale: "ko-KR",
    colorScheme: options.colorScheme,
    reducedMotion: options.reducedMotion ?? "no-preference",
    serviceWorkers: "block",
  });

  const seeds = ACCOUNT_SEEDS.slice(0, options.count);
  const reauthSet = new Set(options.reauthSlots ?? []);
  const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/v1/auth/login") {
      const body = (request.postDataJSON() as { workspace?: string } | null) ?? {};
      const targetWorkspace = (body.workspace ?? "").toLowerCase();
      const seed =
        seeds.find(
          (s) => s.workspaceId.toLowerCase() === targetWorkspace || s.slug.toLowerCase() === targetWorkspace
        ) ?? seeds[0]!;
      return json(route, {
        accessToken: `at-${seed.slot}`,
        refreshToken: `rt-${seed.slot}`,
        realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
        member: {
          id: seed.memberId,
          workspaceId: seed.workspaceId,
          kind: "human",
          displayName: seed.displayName,
          handle: seed.handle,
        },
      });
    }
    if (path === "/v1/auth/refresh") {
      const body = (request.postDataJSON() as { refreshToken?: string; refresh_token?: string } | null) ?? {};
      const token = body.refreshToken ?? body.refresh_token ?? "";
      const seed = seeds.find((s) => token === `rt-${s.slot}`) ?? seeds[0]!;
      if (seed.slot === 2 && options.holdSlot2Refresh) {
        await options.holdSlot2Refresh;
      }
      if (seed.slot === 2 && options.delaySlot2RefreshMs) {
        await waitMs(options.delaySlot2RefreshMs);
      }
      return json(route, { accessToken: `at-${seed.slot}`, refreshToken: `rt-${seed.slot}` });
    }
    if (path === "/v1/auth/realtime-token") {
      const auth = request.headers().authorization ?? "";
      const seed = seeds.find((s) => auth.includes(`at-${s.slot}`)) ?? seeds[0]!;
      return json(route, {
        token: "fixture",
        tokenType: "Bearer",
        expiresAtMs: Date.now() + 600_000,
        ttlSeconds: 60,
        workspaceId: seed.workspaceId,
        memberId: seed.memberId,
      });
    }
    for (const seed of seeds) {
      if (path === `/v1/workspaces/${seed.workspaceId}`) {
        return json(route, {
          workspace: {
            id: seed.workspaceId,
            slug: seed.slug,
            name: seed.wsName,
            updatedAtMs: 1_760_000_000_000,
            roleLabels: {},
            welcomeAgentMemberId: null,
            welcomePrompt: "",
            subscriptionAgentsEnabled: false,
          },
        });
      }
      if (path === `/v1/workspaces/${seed.workspaceId}/channels`) {
        if (seed.slot === 2 && options.delaySlot2ChannelsMs) {
          await waitMs(options.delaySlot2ChannelsMs);
        }
        const elsewhere = options.unreadElsewhere && seed.slot === 1 ? [{ id: ELSEWHERE_ID, workspaceId: seed.workspaceId, kind: "public", name: "random", muted: false }] : [];
        return json(route, {
          channels: [{ id: seed.channelId, workspaceId: seed.workspaceId, kind: "public", name: "general", muted: false }, ...elsewhere],
        });
      }
      if (path === `/v1/workspaces/${seed.workspaceId}/roster`) {
        return json(route, {
          members: [
            {
              id: seed.memberId,
              workspaceId: seed.workspaceId,
              kind: "human",
              displayName: seed.displayName,
              handle: seed.handle,
              status: "active",
              role: "owner",
              channelCount: 1,
              channelIds: [seed.channelId],
              capabilities: [],
              createdAtMs: 0,
              updatedAtMs: 0,
            },
          ],
        });
      }
      if (path === `/v1/workspaces/${seed.workspaceId}/channels/${seed.channelId}/messages`) {
        const after = Number(url.searchParams.get("after") ?? "0");
        if (after >= 1) {
          return json(route, { messages: [], hasMore: false });
        }
        return json(route, {
          messages: [
            {
              id: `00000000-0000-7000-8000-00000000900${seed.slot}`,
              channelId: seed.channelId,
              seq: 1,
              hlcTs: 1_760_000_000_000 + seed.slot * 1_000,
              hlcCount: 0,
              authorMemberId: seed.memberId,
              type: "text",
              body: seed.message,
              state: "sent",
              createdAtMs: 1_760_000_000_000 + seed.slot * 1_000,
            },
          ],
          hasMore: false,
        });
      }
      if (path.endsWith("/reactions")) return json(route, {});
      if (path.endsWith("/pins")) return json(route, { pins: [] });
      const idle = options.idleReads?.[seed.slot];
      if (idle && path === `/v1/workspaces/${seed.workspaceId}/inbox`) {
        return idle === "error" ? json(route, {}, 500) : json(route, { items: [], unreadCount: 0 });
      }
      if (idle && path === `/v1/workspaces/${seed.workspaceId}/read-state`) {
        if (idle === "error") return json(route, {}, 500);
        if (idle === "none") return json(route, { read_states: [] });
        return json(route, {
          read_states: [
            {
              channel_id: seed.channelId,
              last_read_seq: 1,
              latest_seq: 4,
              unread_count: options.mentions ?? 3,
              mention_count: idle === "mentions" ? (options.mentions ?? 3) : 0,
            },
            ...(options.unreadElsewhere && seed.slot === 1
              ? [{ channel_id: ELSEWHERE_ID, last_read_seq: 1, latest_seq: 3, unread_count: 2, mention_count: 0 }]
              : []),
          ],
        });
      }
    }
    if (path.endsWith("/expressions")) return json(route, { expressions: [] });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    return json(route, {});
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  // @ts-expect-error 진단 도구(자바스크립트)다.
  const { watchStall } = (await import("../../../gates/diag-stall.mjs")) as { watchStall: (page: Page, label: string) => Promise<void> };
  await watchStall(page, `rail ${rig.engine} ${options.viewport.width} 칸${options.count}`);
  const bornAt = Date.now();
  const close = context.close.bind(context);
  context.close = async (...args) => {
    if (Date.now() - bornAt > 25_000) {
      const seen = await page
        .evaluate(() => ({ now: Math.round(performance.now()), hash: location.hash, path: location.pathname, seen: document.visibilityState, focus: document.hasFocus(), ids: [...document.querySelectorAll("[data-testid]")].slice(0, 60).map((el) => el.getAttribute("data-testid")), text: document.body.innerText.slice(0, 600), stall: (window as unknown as { __stall?: unknown }).__stall }))
        .catch((error: Error) => error.message);
      console.log(`[n3 rail 오래 산 쪽 ${rig.engine} ${options.viewport.width} 칸${options.count} ${Date.now() - bornAt}ms]`, JSON.stringify(seen));
      console.log("[n3 rail 요청]", JSON.stringify(wire.get(page)?.slice(-70)));
    }
    return close(...args);
  };
  await page.addInitScript({ content: FAKE_SOCKET });
  // 쉬는 칸은 창이 앞에 있을 때만 확인한다. 러너의 머리 없는 창은 초점을 잃을 수 있어 앞에 둔다(#8183): 앞뒤 자체는
  // `idleAccountCheck.test.ts` · `useIdleWorkspaceStates.test.tsx` 가 본다.
  await page.addInitScript(() => {
    Document.prototype.hasFocus = () => true;
    window.addEventListener("blur", (event) => event.stopImmediatePropagation(), true);
  });
  await page.addInitScript(
    ({
      server,
      list,
      scheme,
      reauthSlots,
      rememberedEmail,
      collapsed,
    }: {
      server: string;
      list: typeof ACCOUNT_SEEDS;
      scheme: string;
      reauthSlots: number[];
      rememberedEmail?: string;
      collapsed: boolean;
    }) => {
      try {
        if (sessionStorage.getItem("fixture.seeded")) return;
        if (collapsed) localStorage.setItem("momo.web.shell.listColumn.collapsed.v1", "1");
        localStorage.setItem("momo.web.server.v1", server);
        localStorage.setItem("momo.theme.v1", scheme);
        if (rememberedEmail) {
          localStorage.setItem(
            "momo.web.login.remembered.v1",
            JSON.stringify({ v: 1, enabled: true, entries: [[server, rememberedEmail]] })
          );
        }
        const reauth = new Set(reauthSlots);
        const rows = list.map((item) => ({
          slot: item.slot,
          generation: `gen-${item.slot}`,
          origin: server,
          base: server,
          workspaceId: item.workspaceId,
          memberId: item.memberId,
          workspaceName: item.wsName,
          addedAtMs: 1_760_000_000_000 + item.slot,
          state: reauth.has(item.slot) ? "reauth" : "ok",
        }));
        localStorage.setItem(
          "momo.accounts.ledger.v1",
          JSON.stringify({ version: 1, rows, lastSlot: 1 })
        );
        for (const item of list) {
          if (reauth.has(item.slot)) continue;
          const key = item.slot === 1 ? "momo.web.session.v1" : `momo.web.session.v1.slot${item.slot}`;
          localStorage.setItem(
            key,
            JSON.stringify({
              refreshToken: `rt-${item.slot}`,
              realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket",
              member: {
                id: item.memberId,
                workspaceId: item.workspaceId,
                kind: "human",
                displayName: item.displayName,
                handle: item.handle,
              },
              accountGeneration: `gen-${item.slot}`,
            })
          );
        }
        sessionStorage.setItem("fixture.seeded", "1");
      } catch {
        /* ignore */
      }
    },
    {
      server: origin,
      list: seeds,
      scheme: options.colorScheme,
      reauthSlots: [...reauthSet],
      rememberedEmail: options.rememberedEmail,
      collapsed: options.collapsed ?? false,
    }
  );

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  const openedAt = Date.now();
  const lines: string[] = [];
  wire.set(page, lines);
  const note = (what: string) => (request: import("playwright").Request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/v1/") || what === "실패") lines.push(`${Date.now() - openedAt} ${what} ${request.method()} ${path}`);
  };
  page.on("request", note("보냄"));
  page.on("requestfinished", note("받음"));
  page.on("requestfailed", note("실패"));
  page.on("pageerror", (err) => lines.push(`${Date.now() - openedAt} 오류 ${err.message}`));

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  try {
    await page
      .locator('[data-testid="channel-header"]')
      .waitFor({ state: "visible", timeout: 120_000 });
  } catch (err) {
    const diag = await page
      .evaluate(() => ({
        hash: window.location.hash,
        testIds: Array.from(document.querySelectorAll("[data-testid]"))
          .slice(0, 20)
          .map((el) => el.getAttribute("data-testid")),
      }))
      .catch(() => null);
    await context.close();
    throw new Error(
      `openSeededApp(${rig.engine}, count=${options.count}, ${options.colorScheme}) failed: ${
        err instanceof Error ? err.message : String(err)
      } | diag=${JSON.stringify(diag)} | pageErrors=${JSON.stringify(pageErrors)}`
    );
  }
  return { context, page };
}

describe("실제 브라우저 — 시안 5 K1 레일 다중 타일 · 계산값 · 전환 · 좁은 폭 불변 (#6657)", () => {
  it("밝게 · 어둡게에서 9타일 계산값(레일 56 · 타일 44 · 모서리 10 · 사이 8 · 17/24 600 · 막대 3×24)과 0px 자리 이동을 지킨다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      for (const colorScheme of ["light", "dark"] as const) {
        const { context, page } = await openSeededApp(rig, {
          count: 9,
          viewport: { width: 1280, height: 800 },
          colorScheme,
        });
        try {
          await page.getByTestId("workspace-tile-list").waitFor({ state: "visible", timeout: 30_000 });
          await page.getByTestId("workspace-current-marker").waitFor({ state: "visible", timeout: 30_000 });
          await expect
            .poll(() => page.locator("[data-workspace-tile]").count(), {
              timeout: 15_000,
              message: `${rig.engine} ${colorScheme}: 9타일 렌더`,
            })
            .toBe(9);

          const metrics = await page.evaluate(() => {
            const rail = document.querySelector<HTMLElement>('[data-testid="workspace-rail"]')!;
            const tiles = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-workspace-tile]"));
            const current = document.querySelector<HTMLButtonElement>('[data-testid="workspace-current"]')!;
            const marker = document.querySelector<HTMLElement>('[data-testid="workspace-current-marker"]')!;
            const railRect = rail.getBoundingClientRect();
            const tileRects = tiles.map((t) => t.getBoundingClientRect());
            const tileStyle = getComputedStyle(current);
            const markerRect = marker.getBoundingClientRect();
            const markerStyle = getComputedStyle(marker);
            const gaps = tileRects.slice(1).map((rect, idx) => Math.round(rect.top - tileRects[idx]!.bottom));
            const addRect = document.querySelector<HTMLElement>('[data-testid="add-workspace"]')!.getBoundingClientRect();
            return {
              addWidth: Math.round(addRect.width),
              addHeight: Math.round(addRect.height),
              tileCount: tiles.length,
              ariaCurrentCount: document.querySelectorAll(
                '[data-testid="workspace-tile-list"] [aria-current]'
              ).length,
              railWidth: Math.round(railRect.width),
              tileWidths: tileRects.map((r) => Math.round(r.width)),
              tileHeights: tileRects.map((r) => Math.round(r.height)),
              gaps,
              borderRadius: tileStyle.borderRadius,
              fontSize: tileStyle.fontSize,
              lineHeight: tileStyle.lineHeight,
              fontWeight: tileStyle.fontWeight,
              currentShadow: tileStyle.boxShadow,
              markerWidth: Math.round(markerRect.width),
              markerHeight: Math.round(markerRect.height),
              markerRadius: markerStyle.borderRadius,
              markerLeftOfTile: markerRect.right <= tileRects[0]!.left,
              rectsBefore: tileRects.map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height })),
            };
          });

          expect(metrics.tileCount, `${rig.engine} ${colorScheme}`).toBe(9);
          expect(metrics.ariaCurrentCount, `${rig.engine} ${colorScheme}`).toBe(1);
          expect(metrics.railWidth, `${rig.engine} ${colorScheme}`).toBe(56);
          // #6849: 「+」의 누르는 자리는 44 이상(아홉 타일 아래에서도).
          expect(metrics.addWidth, `${rig.engine} ${colorScheme} +`).toBeGreaterThanOrEqual(44);
          expect(metrics.addHeight, `${rig.engine} ${colorScheme} +`).toBeGreaterThanOrEqual(44);
          expect(metrics.tileWidths.every((w) => w === 44), `${rig.engine} ${colorScheme}`).toBe(true);
          expect(metrics.tileHeights.every((h) => h === 44), `${rig.engine} ${colorScheme}`).toBe(true);
          expect(metrics.gaps.every((g) => g === 8), `${rig.engine} ${colorScheme}`).toBe(true);
          expect(metrics.borderRadius, `${rig.engine} ${colorScheme}`).toBe("10px");
          expect(metrics.fontSize, `${rig.engine} ${colorScheme}`).toBe("17px");
          expect(metrics.lineHeight, `${rig.engine} ${colorScheme}`).toBe("24px");
          expect(metrics.fontWeight, `${rig.engine} ${colorScheme}`).toBe("600");
          expect(metrics.currentShadow, `${rig.engine} ${colorScheme}`).toContain("inset");
          expect(metrics.markerWidth, `${rig.engine} ${colorScheme}`).toBe(3);
          expect(metrics.markerHeight, `${rig.engine} ${colorScheme}`).toBe(24);
          expect(metrics.markerRadius, `${rig.engine} ${colorScheme}`).toBe("6px");
          expect(metrics.markerLeftOfTile, `${rig.engine} ${colorScheme}`).toBe(true);

          // 호버 · 키보드 초점에서도 타일과 이웃 자리 이동 0px
          const tile1 = page.locator('[data-workspace-slot="1"]');
          const tile2 = page.locator('[data-workspace-slot="2"]');
          await tile2.hover();
          await tile1.focus();
          await page.keyboard.press("ArrowDown");
          await expect
            .poll(
              () =>
                page.evaluate(
                  () => document.activeElement?.getAttribute("data-workspace-slot") ?? null
                ),
              { timeout: 10_000, message: `${rig.engine} ${colorScheme}: 타일 키보드 초점 이동` }
            )
            .toBe("2");
          await expect
            .poll(
              () =>
                page.evaluate(() =>
                  Array.from(document.querySelectorAll<HTMLButtonElement>("[data-workspace-tile]")).map((t) => {
                    const r = t.getBoundingClientRect();
                    return { x: r.left, y: r.top, w: r.width, h: r.height };
                  })
                ),
              { timeout: 10_000, message: `${rig.engine} ${colorScheme}: 호버·초점 자리 이동 0px` }
            )
            .toEqual(metrics.rectsBefore);
        } finally {
          await context.close();
        }
      }
    }
  }, 240_000);

  it("쉬는 타일 표지(#7200): 서고 질 때 타일 · 「+」 자리 이동 0px, 밝게 · 어둡게 · 좁은 폭에서 레일 밖으로 잘리지 않는다", async () => {
    if (rigs.length === 0) return;
    const geometry = (page: Page) =>
      page.evaluate(() => {
        const box = (el: Element | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, w: r.width, h: r.height };
        };
        return {
          rail: box(document.querySelector('[data-testid="workspace-rail"]')),
          tiles: Array.from(document.querySelectorAll("[data-workspace-tile]")).map(box),
          add: box(document.querySelector('[data-testid="add-workspace"]')),
          pill: box(document.querySelector('[data-testid="workspace-tile-2-badge"]')),
          dot: box(document.querySelector('[data-testid="workspace-tile-3-dot"]')),
          labels: Array.from(document.querySelectorAll("[data-workspace-tile]")).map((t) => t.getAttribute("aria-label")),
        };
      });
    // 타일은 네 폭 모두 처음부터 서 있어 접기 단추를 누를 일이 없다. 느린 러너에서 한 번 안 섰고 까닭은 아직 모른다(#8031): 기다리고, 끝내 안 서면
    // 그때의 모습을 남긴다.
    const showRail = async (page: Page, tag: string) => {
      try {
        await page.getByTestId("workspace-tile-list").waitFor({ state: "visible", timeout: 30_000 });
      } catch (err) {
        const seen = await page.evaluate(() => ({
          path: location.pathname,
          tiles: document.querySelectorAll("[data-workspace-tile]").length,
          rail: document.querySelector('[data-testid="workspace-rail"]')?.outerHTML.slice(0, 600) ?? null,
          accounts: localStorage.getItem("momo.accounts.ledger.v1"),
        }));
        throw new Error(`${tag}: ${JSON.stringify(seen)}`, { cause: err });
      }
    };
    const measured: string[] = [];
    for (const rig of rigs) {
      for (const [width, colorScheme] of [[1280, "light"], [1280, "dark"], [390, "light"], [320, "dark"]] as const) {
        const tag = `${rig.engine} ${width}px ${colorScheme}`;
        const open = (idleReads: boolean) =>
          openSeededApp(rig, {
            count: 3,
            viewport: { width, height: 844 },
            colorScheme,
            idleReads: idleReads ? { 2: "mentions", 3: "unread" } : undefined,
          });
        const plain = await open(false);
        let before: Awaited<ReturnType<typeof geometry>>;
        try {
          await showRail(plain.page, `${tag} plain`);
          before = await geometry(plain.page);
        } finally {
          await plain.context.close();
        }
        const lit = await open(true);
        try {
          await showRail(lit.page, `${tag} lit`);
          await lit.page.getByTestId("workspace-tile-2-badge").waitFor({ state: "visible", timeout: 30_000 });
          await lit.page.getByTestId("workspace-tile-3-dot").waitFor({ state: "visible", timeout: 30_000 });
          const after = await geometry(lit.page);
          expect(before.pill, tag).toBeNull();
          expect(before.dot, tag).toBeNull();
          expect(after.tiles, `${tag}: 타일 자리`).toEqual(before.tiles);
          expect(after.add, `${tag}: 「+」 자리`).toEqual(before.add);
          const rail = after.rail!;
          for (const mark of [after.pill!, after.dot!]) {
            expect(mark.x, `${tag}: 왼쪽`).toBeGreaterThanOrEqual(rail.x);
            expect(mark.x + mark.w, `${tag}: 오른쪽`).toBeLessThanOrEqual(rail.x + rail.w);
            expect(mark.y, `${tag}: 위`).toBeGreaterThanOrEqual(rail.y);
          }
          expect(await lit.page.getByTestId("workspace-tile-2-badge").textContent(), tag).toBe("3");
          expect(after.labels[1], tag).toContain("3");
          const rightGap = rail.x + rail.w - (after.pill!.x + after.pill!.w);
          measured.push(`${tag}: 이동 0px · 알약 오른쪽 여유 ${rightGap}px · 위 여유 ${after.pill!.y - rail.y}px`);
          const captureDir = process.env.RAIL_IDLE_CAPTURE_DIR;
          if (captureDir) {
            await lit.page.getByTestId("workspace-rail").screenshot({ path: join(captureDir, `rail-idle-${rig.engine}-${width}-${colorScheme}.png`) });
          }
        } finally {
          await lit.context.close();
        }
      }
    }
    console.info(measured.join("\n"));
  }, 600_000);

  it("쉬는 타일 네 상태(#7200): 모름 · 불러오는 중 · 준비됨(필요 · 안 읽음 · 없음) · 오류의 낭독 이름과 표지, 밝게 · 어둡게 · 접힌 레일", async () => {
    if (rigs.length === 0) return;
    const read = (page: Page) =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll("[data-workspace-tile]")).map((t) => ({
          label: t.getAttribute("aria-label") ?? "",
          pill: t.querySelector(".sidebar-badge")?.textContent ?? null,
          dot: t.querySelector(".sidebar-dot")?.getAttribute("data-tone") ?? null,
        }))
      );
    const captureDir = process.env.RAIL_IDLE_CAPTURE_DIR;
    for (const rig of rigs) {
      for (const colorScheme of ["light", "dark"] as const) {
        // 확인기는 쉬는 칸 전체의 갱신을 60초에 둘까지만 하므로, 넷째 칸부터는 첫 1분 동안 「모름」이다.
        let releaseHold = () => {};
        const hold = new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
        const variants = [
          { name: "ready", idleReads: { 2: "mentions", 3: "unread" } as const, holdSlot2Refresh: undefined, want: [null, "3", "amber", null] },
          { name: "none-error", idleReads: { 2: "none", 3: "error" } as const, holdSlot2Refresh: undefined, want: [null, null, null, null] },
          { name: "loading", idleReads: { 3: "none" } as const, holdSlot2Refresh: hold, want: [null, null, null, null] },
        ];
        const labels: Record<string, string[]> = {};
        for (const variant of variants) {
          const tag = `${rig.engine} ${colorScheme} ${variant.name}`;
          const { context, page } = await openSeededApp(rig, {
            count: 4,
            viewport: { width: 1280, height: 800 },
            colorScheme,
            idleReads: variant.idleReads,
            holdSlot2Refresh: variant.holdSlot2Refresh,
          });
          try {
            await page.getByTestId("workspace-tile-list").waitFor({ state: "visible", timeout: 30_000 });
            // 칸 2 · 칸 3은 병렬로 확인하므로(오류 500이 정상 200 두 건보다 먼저 끝날 수 있다),
            // 칸 2를 붙잡아 두는 `loading`을 빼면 두 칸 모두 「확인 전/중」을 벗어날 때까지 기다린다.
            await expect
              .poll(async () => (await read(page))[2]?.label ?? "", { timeout: 30_000, message: `${tag}: 칸 3 확인 끝` })
              .not.toMatch(/확인 (?:전|중)$/);
            if (!variant.holdSlot2Refresh) {
              await expect
                .poll(async () => (await read(page))[1]?.label ?? "", { timeout: 30_000, message: `${tag}: 칸 2 확인 끝` })
                .not.toMatch(/확인 (?:전|중)$/);
            }
            const tiles = await read(page);
            labels[variant.name] = tiles.map((t) => t.label);
            expect(tiles.map((t) => t.pill ?? t.dot), tag).toEqual(variant.want);
            // 넷째 칸은 갱신 차례를 기다리는 「모름」: 표지 0, 이름이 그 상태를 말한다.
            expect(tiles[3]!.label, tag).toBe("보안팀, 안 읽은 글 확인 전");
            if (captureDir) {
              await page.getByTestId("workspace-rail").screenshot({ path: join(captureDir, `rail-states-${rig.engine}-${colorScheme}-${variant.name}.png`) });
            }
            if (variant.name === "ready") {
              // 접힌 레일(⌘B): 타일 칸은 같은 노드라 표지가 그대로 서고 레일 밖으로 나가지 않는다.
              await page.getByTestId("sidebar-toggle").click();
              await page.getByTestId("rail-destinations").waitFor({ state: "visible", timeout: 10_000 });
              const inside = await page.evaluate(() => {
                const rail = document.querySelector('[data-testid="workspace-rail"]')!.getBoundingClientRect();
                return ["workspace-tile-2-badge", "workspace-tile-3-dot"].map((id) => {
                  const r = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
                  return !!r && r.left >= rail.left && r.right <= rail.right && r.top >= rail.top;
                });
              });
              expect(inside, `${tag} 접힘`).toEqual([true, true]);
              if (captureDir) {
                await page.getByTestId("workspace-rail").screenshot({ path: join(captureDir, `rail-states-${rig.engine}-${colorScheme}-collapsed.png`) });
              }
            }
          } finally {
            if (variant.holdSlot2Refresh) releaseHold();
            await context.close();
          }
        }
        expect(labels.ready![1], rig.engine).toBe("제품본부, 나를 부른 글 3개");
        expect(labels.ready![2], rig.engine).toBe("플랫폼실, 안 읽은 글 있음");
        expect(labels["none-error"]![1], rig.engine).toBe("제품본부, 안 읽은 글 없음");
        expect(labels["none-error"]![2], rig.engine).toBe("플랫폼실, 안 읽은 글을 확인하지 못함");
        expect(labels.loading![1], rig.engine).toBe("제품본부, 안 읽은 글 확인 중");
        expect(labels.loading![2], rig.engine).toBe("플랫폼실, 안 읽은 글 없음");
      }
    }
  }, 600_000);

  it("좁은 폭(390 · 320)에서 타일이 1개일 때와 9개일 때 대화 머리와 카드 글 칸 폭 차이가 0px이다", async () => {
    if (rigs.length === 0) return;
    const measureForCount = async (rig: Rig, width: number, count: number) => {
      const { context, page } = await openSeededApp(rig, {
        count,
        viewport: { width, height: 844 },
        colorScheme: "light",
      });
      try {
        await page.locator('[data-testid="channel-header"]').waitFor({ state: "visible", timeout: 30_000 });
        const from = Date.now();
        try {
          await page.locator('[data-testid="timeline-message"]').first().waitFor({ state: "visible", timeout: 12_000 });
          console.log(`[n3 rail ${rig.engine} ${width} ${count}] 보임 ${Date.now() - from}ms`);
        } catch (error) {
          const seen = await page.evaluate(() => {
            const list = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]');
            return {
              hash: location.hash,
              ids: [...document.querySelectorAll("[data-testid]")].slice(0, 80).map((el) => el.getAttribute("data-testid")),
              list: list && { placed: list.getAttribute("data-placed"), html: list.outerHTML.slice(0, 1200), sh: list.scrollHeight, ch: list.clientHeight, top: list.scrollTop, seen: getComputedStyle(list).visibility },
              chat: document.querySelector('[data-testid="chat-timeline"]')?.outerHTML.slice(0, 1500) ?? null,
            };
          });
          console.log(`[n3 rail ${rig.engine} ${width} ${count}] 안 보임`, JSON.stringify(seen));
          console.log(`[n3 rail] 요청`, JSON.stringify(wire.get(page)?.slice(-60)));
          await page.waitForTimeout(8_000);
          console.log(`[n3 rail] 8초 뒤`, await page.locator('[data-testid="timeline-message"]').first().isVisible());
          throw error;
        }
        await expect
          .poll(
            () =>
              page.evaluate(() =>
                Math.round(
                  document.querySelector<HTMLElement>('[data-testid="timeline-message"]')?.getBoundingClientRect()
                    .width ?? 0
                )
              ),
            { timeout: 15_000, message: `${rig.engine} ${width}px count=${count}: 카드 폭 안정화` }
          )
          .toBeGreaterThan(0);
        return await page.evaluate(() => {
          const head = document.querySelector<HTMLElement>('[data-testid="channel-header"]')!;
          const main = document.querySelector<HTMLElement>("main")!;
          const msg = document.querySelector<HTMLElement>('[data-testid="timeline-message"]')!;
          return {
            headWidth: Math.round(head.getBoundingClientRect().width),
            mainWidth: Math.round(main.getBoundingClientRect().width),
            msgWidth: Math.round(msg.getBoundingClientRect().width),
          };
        });
      } finally {
        await context.close();
      }
    };

    for (const rig of rigs) for (let round = 0; round < 3; round += 1) {
      for (const width of [390, 320]) {
        const a = await measureForCount(rig, width, 1);
        const b = await measureForCount(rig, width, 9);
        expect(a.msgWidth, `${rig.engine} ${width}px single message width`).toBeGreaterThan(0);
        expect(b.headWidth, `${rig.engine} ${width}px header`).toBe(a.headWidth);
        expect(b.mainWidth, `${rig.engine} ${width}px main`).toBe(a.mainWidth);
        expect(b.msgWidth, `${rig.engine} ${width}px message`).toBe(a.msgWidth);
      }
    }
  }, 600_000);

  it("화살표 · Enter로 2번 타일 전환 시 복원 전 첫 프레임부터 앞 워크스페이스의 대화 · 초안 · 이름이 0건이고 완료 뒤 2번이 열린다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      let releaseSlot2!: () => void;
      const holdSlot2Refresh = new Promise<void>((resolve) => {
        releaseSlot2 = resolve;
      });
      const { context, page } = await openSeededApp(rig, {
        count: 2,
        viewport: { width: 1280, height: 800 },
        colorScheme: "light",
        holdSlot2Refresh,
      });
      try {
        await page.locator('[data-testid="timeline-message"]').first().waitFor({ state: "visible", timeout: 30_000 });
        const draftText = "앞워크스페이스비밀초안";
        const composer = page.locator('[data-testid="composer-input"]');
        await composer.waitFor({ state: "visible", timeout: 30_000 });
        await composer.fill(draftText);
        await expect
          .poll(() => composer.inputValue(), {
            timeout: 10_000,
            message: `${rig.engine}: 전환 전 초안 입력`,
          })
          .toBe(draftText);

        const tile1 = page.locator('[data-workspace-slot="1"]');
        await tile1.waitFor({ state: "visible", timeout: 30_000 });
        await tile1.focus();
        await page.keyboard.press("ArrowDown");
        await expect
          .poll(
            () =>
              page.evaluate(
                () => document.activeElement?.getAttribute("data-workspace-slot") ?? null
              ),
            { timeout: 10_000, message: `${rig.engine}: ArrowDown으로 2번 타일 초점 이동` }
          )
          .toBe("2");
        await page.keyboard.press("Enter");

        await page.getByTestId("workspace-switching").waitFor({ state: "visible", timeout: 15_000 });
        const switchingBodyText = await page.evaluate(() => document.body.textContent ?? "");
        expect(switchingBodyText, `${rig.engine}: 전환 뼈대 앞 대화 0건`).not.toContain(ACCOUNT_SEEDS[0]!.message);
        expect(switchingBodyText, `${rig.engine}: 전환 뼈대 앞 이름 0건`).not.toContain(ACCOUNT_SEEDS[0]!.wsName);
        expect(switchingBodyText, `${rig.engine}: 전환 뼈대 앞 초안 0건`).not.toContain(draftText);

        releaseSlot2();
        await page.locator('[data-testid="timeline-message"]', { hasText: ACCOUNT_SEEDS[1]!.message }).waitFor({
          state: "visible",
          timeout: 30_000,
        });
        await expect
          .poll(
            () =>
              page.evaluate(
                () =>
                  document
                    .querySelector('[data-testid="workspace-current"]')
                    ?.getAttribute("data-workspace-slot") ?? null
              ),
            { timeout: 15_000, message: `${rig.engine}: 전환 완료 뒤 2번 타일이 현재 타일` }
          )
          .toBe("2");
        const afterText = await page.evaluate(() => document.body.textContent ?? "");
        expect(afterText, `${rig.engine}: 전환 완료 뒤 2번 대화 표시`).toContain(ACCOUNT_SEEDS[1]!.message);
        expect(afterText, `${rig.engine}: 전환 완료 뒤 앞 대화 0건`).not.toContain(ACCOUNT_SEEDS[0]!.message);
        expect(afterText, `${rig.engine}: 전환 완료 뒤 앞 초안 0건`).not.toContain(draftText);
      } finally {
        releaseSlot2();
        await context.close();
      }
    }
  }, 240_000);

  it("화살표 · Space로 전환해도 완료 뒤 초점이 새 현재 타일에 돌아온다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page } = await openSeededApp(rig, {
        count: 2,
        viewport: { width: 1280, height: 800 },
        colorScheme: "light",
      });
      try {
        await page.locator('[data-testid="timeline-message"]').first().waitFor({ state: "visible", timeout: 30_000 });
        const tile1 = page.locator('[data-workspace-slot="1"]');
        await tile1.focus();
        await page.keyboard.press("ArrowDown");
        await expect
          .poll(
            () => page.evaluate(() => document.activeElement?.getAttribute("data-workspace-slot") ?? null),
            { timeout: 10_000, message: `${rig.engine}: Space 전 2번 타일 초점` }
          )
          .toBe("2");
        await page.keyboard.press("Space");
        await page.locator('[data-testid="timeline-message"]', { hasText: ACCOUNT_SEEDS[1]!.message }).waitFor({
          state: "visible",
          timeout: 30_000,
        });
        await expect
          .poll(
            () => page.evaluate(() => document.activeElement?.getAttribute("data-workspace-slot") ?? null),
            { timeout: 15_000, message: `${rig.engine}: Space 전환 뒤 2번 타일 초점 복귀` }
          )
          .toBe("2");
      } finally {
        await context.close();
      }
    }
  }, 240_000);

  it("실제 지연(토큰 12초 + 첫 내용 12초 = 24초)에서 20초 지점에 안내가 서고 전환이 끝나면 사라진다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page } = await openSeededApp(rig, {
        count: 2,
        viewport: { width: 1280, height: 800 },
        colorScheme: "light",
        delaySlot2RefreshMs: 12_000,
        delaySlot2ChannelsMs: 12_000,
      });
      try {
        await page.locator('[data-testid="timeline-message"]').first().waitFor({ state: "visible", timeout: 30_000 });
        const startedAt = Date.now();
        await page.locator('[data-workspace-slot="2"]').click();

        await page.getByTestId("workspace-switching").waitFor({ state: "visible", timeout: 15_000 });
        expect(
          await page.getByTestId("workspace-switch-slow-notice").count(),
          `${rig.engine}: 전환 직후 20초 안내 미표시`
        ).toBe(0);

        // ⑥(12초) 완료 뒤 ⑦(12초) 진행 중 합 20초 지점에 느림 안내가 선다
        await page.getByTestId("workspace-switch-slow-notice").waitFor({ state: "visible", timeout: 30_000 });
        const elapsedAtNotice = Date.now() - startedAt;
        expect(elapsedAtNotice, `${rig.engine}: 20초 안내 출현 시각`).toBeGreaterThanOrEqual(18_500);
        const noticeText = await page.getByTestId("workspace-switch-slow-notice").textContent();
        expect(noticeText, `${rig.engine}: 20초 안내 문장`).toContain("전환이 평소보다 오래 걸리고 있어요");

        // ⑦(채널 목록) 응답이 끝나면 느림 안내와 뼈대가 사라지고 2번 워크스페이스가 열린다
        await page.getByTestId("workspace-switch-slow-notice").waitFor({ state: "detached", timeout: 30_000 });
        await page.locator('[data-testid="timeline-message"]', { hasText: ACCOUNT_SEEDS[1]!.message }).waitFor({
          state: "visible",
          timeout: 30_000,
        });
        await expect
          .poll(
            () =>
              page.evaluate(
                () =>
                  document
                    .querySelector('[data-testid="workspace-current"]')
                    ?.getAttribute("data-workspace-slot") ?? null
              ),
            { timeout: 15_000, message: `${rig.engine}: 느린 전환 완료 뒤 2번 타일` }
          )
          .toBe("2");
      } finally {
        await context.close();
      }
    }
  }, 300_000);

  it("세션이 끝난 타일을 누르면 「다시 로그인」 단추로 기존 로그인 화면을 열어 복구하고 평상 타일로 연다", async () => {
    if (rigs.length === 0) return;
    for (const rig of rigs) {
      const { context, page } = await openSeededApp(rig, {
        count: 2,
        viewport: { width: 1280, height: 800 },
        colorScheme: "light",
        reauthSlots: [2],
        rememberedEmail: "member2@example.test",
      });
      try {
        await page.locator('[data-testid="timeline-message"]').first().waitFor({ state: "visible", timeout: 30_000 });
        const tile2 = page.locator('[data-workspace-slot="2"]');
        expect(await tile2.getAttribute("data-account-state")).toBe("reauth");
        await tile2.click();

        const banner = page.getByTestId("workspace-switch-error");
        await banner.waitFor({ state: "visible", timeout: 15_000 });
        const reauthBtn = page.getByTestId("workspace-switch-reauth");
        await reauthBtn.waitFor({ state: "visible", timeout: 15_000 });
        await reauthBtn.click();

        await page.getByTestId("onboarding-sign-in").waitFor({ state: "visible", timeout: 15_000 });
        expect(await page.getByTestId("login-email").inputValue()).toBe("member2@example.test");
        expect(await page.getByTestId("login-password").inputValue()).toBe("");
        // #6849: 칸은 날 ID가 아니라 이 기기 장부의 이름이고 고칠 수 없다. 아래 로그인이 통하는 것이 보내는 값은 그대로
        // ID라는 증거다(이 시험대의 서버는 ID · 영문 이름만 받는다).
        expect(await page.getByTestId("login-workspace").inputValue()).toBe(ACCOUNT_SEEDS[1]!.wsName);
        expect(await page.getByTestId("login-workspace").getAttribute("readonly")).not.toBeNull();

        await page.getByTestId("login-password").fill("fixture-password");
        await page.getByTestId("login-submit").click();

        await page.locator('[data-testid="timeline-message"]', { hasText: ACCOUNT_SEEDS[1]!.message }).waitFor({
          state: "visible",
          timeout: 30_000,
        });
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const el = document.querySelector('[data-workspace-slot="2"]');
                return el
                  ? { state: el.getAttribute("data-account-state"), current: el.getAttribute("aria-current") }
                  : null;
              }),
            { timeout: 15_000, message: `${rig.engine}: 재로그인 완료 뒤 2번 타일 평상 상태` }
          )
          .toEqual({ state: "ok", current: "true" });
      } finally {
        await context.close();
      }
    }
  }, 240_000);
});

// =============================================================================
// #8126 물음 ① C · ③ C — 접은 왼쪽 메뉴(글 없이 그림만)와 프로필 바로 위의 「업데이트」. 자리와 색은 jsdom이 모르므로 두 엔진의 계산값으로 잰다.
// 글꼴에 기대는 폭이나 줄 수는 재지 않는다. 데스크탑은 창 머리 띠가 40을 쓰므로 창 540 · 480은 이 시험의 500 · 440이다(480이 창의 최소 높이).
// =============================================================================
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
const UPDATE = { version: "9.9.9", currentVersion: "9.9.8", notes: null, publishedAt: null };
const UPDATE_STATES = [
  { name: "없음", state: { kind: "idle" } },
  { name: "새 판 있음", state: { kind: "available", update: UPDATE } },
  { name: "받는 중", state: { kind: "installing", update: UPDATE, downloaded: 42, total: 100 } },
  { name: "다시 시작", state: { kind: "installed", update: UPDATE } },
] as const;

/** 실제 앱의 업데이트 상태를 갈아 끼운다(같은 모듈). */
async function seedUpdate(page: Page, state: (typeof UPDATE_STATES)[number]["state"]): Promise<void> {
  // 카드가 열려 있는 동안에는 상태가 사라져도 단추가 남는다. 앞 상태의 카드를 먼저 닫는다.
  const later = page.getByTestId("update-card-later");
  if (await later.count()) await later.click();
  // 글로 넘긴다: 함수로 넘기면 시험 도구가 `import()`를 제 것으로 바꿔 놓아 브라우저가 모른다.
  await page.evaluate(`import("/src/features/updates/store.ts").then((store) => store.seedUpdateStateForTest(${JSON.stringify(state)}))`);
  await expect.poll(() => page.getByTestId("update-pill").count(), { timeout: 10_000 }).toBe(state.kind === "idle" ? 0 : 1);
}
const rectOf = (page: Page, testId: string): Promise<Rect | null> =>
  page.evaluate((id) => {
    const el = [...document.querySelectorAll(`[data-testid="${id}"]`)].find((e) => e.getClientRects().length > 0);
    if (!el) return null;
    const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
    return { left, top, right, bottom, width, height };
  }, testId);
const RAIL_ORDER = ["rail-find-or-ask", "rail-chat", "rail-inbox", "rail-work", "rail-ai", "rail-directory"];

describe("접은 왼쪽 메뉴와 「업데이트」 (#8126)", () => {
  it("칸 40 × 40에 글이 없고, 고른 면은 워크스페이스 타일과 다르며, 점과 수는 그림의 오른쪽 위에서 그림을 파낸다", async () => {
    for (const rig of rigs) {
      for (const [colorScheme, mentions] of [["light", 12], ["dark", 120]] as const) {
        const tag = `${rig.engine} ${colorScheme}`;
        const { context, page } = await openSeededApp(rig, { count: 1, viewport: { width: 1280, height: 860 }, colorScheme, collapsed: true, idleReads: { 1: "mentions" }, mentions, unreadElsewhere: true });
        try {
          await page.getByTestId("rail-inbox-badge").waitFor({ timeout: 30_000 });
          await page.getByTestId("rail-chat-dot").waitFor({ timeout: 30_000 });
          const seen = await page.evaluate((order) => {
            const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
            const face = (id: string) => {
              const cs = getComputedStyle(el(id));
              return { bg: cs.backgroundColor, shadow: cs.boxShadow };
            };
            /** 표지의 자리: 그림 상자의 왼쪽 위에서 잰다. */
            const corner = (cell: string, mark: string) => {
              const icon = el(cell).querySelector("svg")!.getBoundingClientRect();
              const box = el(mark).getBoundingClientRect();
              return { left: box.left - icon.left, top: box.top - icon.top, right: box.right, height: box.height };
            };
            /** 표지의 글이 표지 밖으로 나간 만큼(꺾여 세로로 서면 아래로 나간다). */
            const spill = (mark: string) => {
              const text = document.createRange();
              text.selectNodeContents(el(mark));
              const [inner, outer] = [text.getBoundingClientRect(), el(mark).getBoundingClientRect()];
              return Math.max(outer.left - inner.left, inner.right - outer.right, outer.top - inner.top, inner.bottom - outer.bottom);
            };
            return {
              rail: el("workspace-rail").getBoundingClientRect().right,
              cells: order.map((id) => {
                const box = el(id).getBoundingClientRect();
                return [box.width, box.height, getComputedStyle(el(id)).borderRadius, el(id).innerText.replace(/\d+\+?/g, "").trim()];
              }),
              tops: order.map((id) => el(id).getBoundingClientRect().top),
              current: order.filter((id) => el(id).hasAttribute("aria-current")),
              chosen: face("rail-chat"),
              resting: face("rail-ai"),
              tile: face("workspace-current"),
              dot: corner("rail-chat", "rail-chat-dot"),
              count: corner("rail-inbox", "rail-inbox-badge"),
              counted: el("rail-inbox-badge").textContent,
              spill: spill("rail-inbox-badge"),
              carved: order.slice(1).map((id) => getComputedStyle(el(id).querySelector("svg")!).maskImage !== "none"),
            };
          }, RAIL_ORDER);
          expect(seen.cells, tag).toEqual(RAIL_ORDER.map(() => [40, 40, "12px", ""]));
          expect(seen.tops, `${tag}: 보이는 차례`).toEqual([...seen.tops].sort((a, b) => a - b));
          // 고른 칸: 그림자 없는 옅은 면. 워크스페이스 타일은 그림자를 가진 불투명한 면이다.
          expect(seen.current, tag).toEqual(["rail-chat"]);
          expect(seen.chosen.shadow, tag).toBe("none");
          expect(seen.tile.shadow, tag).not.toBe("none");
          expect(seen.chosen.bg, tag).not.toBe(seen.tile.bg);
          expect(seen.chosen.bg, tag).not.toBe(seen.resting.bg);
          expect(seen.chosen.bg, `${tag}: 비치는 면`).toMatch(/[,/] ?0?\.\d+\)$/);
          // 점 8은 그림 20의 오른쪽 위 모서리에, 수 16은 그 바깥에 걸친다. 석 자(「99+」)는 레일을 넘지 않게 왼쪽으로 물러선다. 수의 폭은 글꼴마다 달라
          // 오른쪽 끝은 재지 않는다.
          expect(seen.dot, tag).toEqual({ left: 14, top: -1, right: expect.any(Number), height: 8 });
          expect(seen.count, tag).toEqual({ left: mentions > 99 ? 5 : 13, top: -5, right: expect.any(Number), height: 16 });
          expect(seen.dot.right, tag).toBeLessThanOrEqual(seen.rail);
          expect(seen.counted, tag).toBe(mentions > 99 ? "99+" : "12");
          expect(seen.spill, `${tag}: 두 자 · 석 자가 한 줄로 배지 안에 선다`).toBeLessThanOrEqual(2);
          expect(seen.carved, `${tag}: 표지가 있는 그림만 파낸다`).toEqual([true, true, false, false, false]);
        } finally {
          await context.close();
        }
      }
    }
  }, 240_000);

  it("Tab은 보이는 차례로 걷고, 닿은 칸의 이름이 오른쪽에 뜨며, 열린 카드와 겹치면 뜨지 않는다", async () => {
    for (const rig of rigs) {
      const { context, page } = await openSeededApp(rig, { count: 1, viewport: { width: 1280, height: 500 }, colorScheme: "light", collapsed: true, idleReads: { 1: "mentions" }, unreadElsewhere: true });
      try {
        await page.getByTestId("rail-inbox-badge").waitFor({ timeout: 30_000 });
        // 이름은 낭독이 읽는 것이 정본이다: 수와 점의 뜻까지 함께 읽힌다.
        await page.getByTestId("rail-chat-dot").waitFor({ timeout: 30_000 });
        for (const name of ["대화, 안 읽은 채널이 있어요", "인박스, 나에게 필요한 일 3개", "업무", "AI", "멤버"]) {
          expect(await page.getByTestId("rail-destinations").getByRole("link", { name, exact: true }).count(), `${rig.engine} ${name}`).toBe(1);
        }
        await seedUpdate(page, UPDATE_STATES[1].state);
        await page.getByTestId("add-workspace").focus();
        const walked: Array<[string | null, string | null]> = [];
        for (let i = 0; i < 8; i++) {
          // 맥 WebKit은 기본 설정에서 Tab이 링크를 건너뛴다.
          await page.keyboard.press(rig.engine === "webkit" ? "Alt+Tab" : "Tab");
          // 초점을 받은 칸이 가려져 있었으면 묶음이 굴러가고 이름표가 따라간다: 칸 바로 오른쪽에 설 때까지 본다.
          const beside = () => {
            const [cell, tip] = [document.activeElement!.getBoundingClientRect(), document.querySelector('[data-testid="tooltip"]')];
            const box = tip?.getBoundingClientRect();
            return box && box.left >= cell.right && Math.abs((box.top + box.bottom) / 2 - (cell.top + cell.bottom) / 2) <= 1 ? tip!.textContent : null;
          };
          await page.waitForFunction(beside, undefined, { timeout: 2_000 }).catch(() => undefined);
          walked.push([await page.evaluate(() => document.activeElement!.getAttribute("data-testid")), await page.evaluate(beside)]);
        }
        expect(walked.slice(0, 6), rig.engine).toEqual(RAIL_ORDER.map((id, i) => [id, ["찾기", "대화", "인박스", "업무", "AI", "멤버"][i]]));
        expect(walked.slice(6).map(([id]) => id), rig.engine).toEqual(["update-pill", "profile-card"]);

        // 받기가 끝나 저절로 선 카드가 낮은 창에서 메뉴 옆을 덮는다: 그 자리의 이름표는 물러난다.
        await seedUpdate(page, UPDATE_STATES[3].state);
        await page.getByTestId("update-card").waitFor();
        const card = (await rectOf(page, "update-card"))!;
        // 걷던 초점이 프로필에 남아 있으면 그 이름표가 함께 떠 있어 가리킨 칸의 것과 섞인다.
        await page.evaluate(() => (document.activeElement as HTMLElement).blur());
        const seen = { beside: new Set<boolean>(), clear: new Set<boolean>() };
        for (const id of RAIL_ORDER) {
          await page.getByTestId(id).hover();
          await page.waitForTimeout(700);
          // 가리키면서 묶음이 구를 수 있다: 자리는 가리킨 뒤에 잰다.
          const cell = (await rectOf(page, id))!;
          const shown = (await rectOf(page, "tooltip")) !== null;
          const middle = (cell.top + cell.bottom) / 2;
          if (middle > card.top && middle < card.bottom) seen.beside.add(shown);
          else if (cell.bottom < card.top || cell.top > card.bottom) seen.clear.add(shown);
        }
        expect(seen, `${rig.engine}: 카드 옆 칸은 뜨지 않고, 비켜 있는 칸은 뜬다`).toEqual({ beside: new Set([false]), clear: new Set([true]) });

        // 있는 곳이 맨 아래 칸이면 창이 낮아져도 그 칸은 보이는 자리에 남는다.
        await page.setViewportSize({ width: 1280, height: 860 });
        await page.getByTestId("rail-directory").click();
        await expect.poll(() => page.getByTestId("rail-directory").getAttribute("aria-current"), { timeout: 10_000 }).toBe("page");
        await page.setViewportSize({ width: 1280, height: 440 });
        await expect
          .poll(async () => {
            const [cell, box] = [(await rectOf(page, "rail-directory"))!, (await rectOf(page, "rail-destinations"))!];
            return cell.top >= box.top && cell.bottom <= box.bottom;
          }, { timeout: 5_000, message: `${rig.engine}: 지금 있는 칸` })
          .toBe(true);
      } finally {
        await context.close();
      }
    }
  }, 240_000);

  it("업데이트 네 상태 × 접음 · 펼침: 내 이름과 얼굴의 자리가 그대로이고, 낮은 창에서도 창 안이다 (워크스페이스 1 · 8)", async () => {
    for (const rig of rigs) {
      for (const count of [1, 8]) {
        const { context, page } = await openSeededApp(rig, { count, viewport: { width: 1280, height: 860 }, colorScheme: "light" });
        try {
          // 이름 아래 줄(워크스페이스 이름)은 서버의 답을 받고 선다. 느린 기계에서는 첫 자리를 적은 뒤에 와서 카드가 6px 자랐다.
          await page.getByTestId("self-subline").waitFor();
          for (const collapsed of [false, true]) {
            if (collapsed) {
              await page.getByTestId("sidebar-toggle").click();
              await page.getByTestId("rail-destinations").waitFor();
            }
            for (const height of [860, 500, 440]) {
              await page.setViewportSize({ width: 1280, height });
              let still: Array<Rect | null> | null = null;
              for (const { name, state } of UPDATE_STATES) {
                const tag = `${rig.engine} ${count}칸 ${collapsed ? "접음" : "펼침"} ${height} ${name}`;
                await seedUpdate(page, state);
                const [me, self, tile] = [await rectOf(page, "profile-card"), await rectOf(page, "self-name"), await rectOf(page, "workspace-current")];
                // 업데이트가 뜨고 져도 내 이름과 얼굴은 같은 자리 · 같은 폭이다.
                still ??= [me, self];
                expect([me, self], tag).toEqual(still);
                expect(self === null, tag).toBe(collapsed);
                expect(me!.bottom, tag).toBeLessThanOrEqual(height);
                expect(tile!.top, tag).toBeGreaterThanOrEqual(0);
                expect(tile!.bottom, tag).toBeLessThanOrEqual(me!.top);
                const pill = await rectOf(page, "update-pill");
                if (pill === null) continue;
                // 프로필 바로 위: 펼치면 찾기 칸과 같은 폭의 한 줄, 접으면 44 × 36.
                const find = await rectOf(page, "open-quick-switcher");
                expect([pill.width, pill.height], tag).toEqual([collapsed ? 44 : find!.width, 36]);
                expect(pill.bottom, tag).toBeLessThanOrEqual(me!.top);
                expect(me!.top - pill.bottom, tag).toBeLessThanOrEqual(12);
                if (collapsed) {
                  // 가운데 메뉴만 굴러간다: 마지막 칸까지 굴리면 업데이트 위에 온전히 보인다.
                  const places = (await rectOf(page, "rail-destinations"))!;
                  expect(places.bottom, tag).toBeLessThanOrEqual(pill.top + 0.5);
                  expect(places.height, `${tag}: 메뉴 세 칸`).toBeGreaterThanOrEqual(128);
                  // 굴리기와 재기를 한 번에 한다: 묶음이 방금 낮아졌으면 지금 있는 칸을 찾아가는 일이 그 사이에 끼어든다.
                  const last = await page.getByTestId("rail-directory").evaluate((el) => {
                    const box = el.closest('[data-testid="rail-destinations"]')!;
                    box.scrollTo(0, 9999);
                    const [cell, view] = [el.getBoundingClientRect(), box.getBoundingClientRect()];
                    return { above: view.top - cell.top, below: cell.bottom - view.bottom };
                  });
                  expect(Math.max(last.above, last.below), `${tag}: 마지막 칸`).toBeLessThanOrEqual(0);
                }
              }
            }
          }
          if (count === 1) continue;
          // 여덟 칸이면 「+」가 가려져 있다가 초점을 받으면 굴러 나온다. 맥 WebKit은 초점을 먼저 주고 그다음 굴린다: 이름표가 따라가 단추 옆에 선다.
          await seedUpdate(page, UPDATE_STATES[0].state);
          await page.getByTestId("workspace-current").focus();
          await page.keyboard.press(rig.engine === "webkit" ? "Alt+Tab" : "Tab");
          await expect
            .poll(async () => {
              const [cell, tip] = [await rectOf(page, "add-workspace"), await rectOf(page, "tooltip")];
              const on = await page.evaluate(() => document.activeElement!.getAttribute("data-testid"));
              return [on, tip === null ? null : Math.abs((tip.top + tip.bottom) / 2 - (cell!.top + cell!.bottom) / 2) <= 1];
            }, { timeout: 5_000, message: `${rig.engine}: 「+」의 이름표` })
            .toEqual(["add-workspace", true]);
          // 업데이트가 떠서 묶음이 낮아져도 초점이 있는 칸이 가려지지 않는다(지금 있는 칸으로 되돌리지 않는다).
          await seedUpdate(page, UPDATE_STATES[1].state);
          await expect
            .poll(async () => {
              const [cell, box] = [(await rectOf(page, "add-workspace"))!, await page.locator(".rail-spaces").evaluate((el) => el.getBoundingClientRect().bottom)];
              return cell.bottom <= box;
            }, { timeout: 5_000, message: `${rig.engine}: 초점이 있는 칸` })
            .toBe(true);
        } finally {
          await context.close();
        }
      }
    }
  }, 300_000);

  it("상태를 못 바꿨다는 한 줄은 「업데이트」 줄을 덮지 않고, 서 있는 동안 업데이트가 뜨고 져도 바로 위에 선다", async () => {
    for (const rig of rigs) {
      const { context, page } = await openSeededApp(rig, { count: 1, viewport: { width: 1280, height: 860 }, colorScheme: "light" });
      try {
        await page.route("**/presence**", (route) => (route.request().method() === "GET" ? route.fallback() : json(route, {}, 500)));
        await page.getByTestId("profile-card").click();
        await page.getByTestId("profile-status").click();
        await page.getByTestId("profile-status-menu").locator('[role^="menuitem"]').nth(1).click();
        await page.getByTestId("presence-failed").waitFor();
        for (const [state, under] of [[UPDATE_STATES[0], "profile-card"], [UPDATE_STATES[1], "update-pill"], [UPDATE_STATES[0], "profile-card"]] as const) {
          await seedUpdate(page, state.state);
          await expect
            .poll(async () => (await rectOf(page, under))!.top - (await rectOf(page, "presence-failed"))!.bottom, { timeout: 5_000, message: `${rig.engine} ${state.name}` })
            .toBeCloseTo(8, 0);
        }
      } finally {
        await context.close();
      }
    }
  }, 120_000);

  it("접은 메뉴에서 그 한 줄은 대화 판의 왼쪽 24, 입력칸 위에 선다. 가운데로 옮겨 간 큰 창의 입력 카드는 따라가지 않는다 (#8126 ⑤)", async () => {
    for (const rig of rigs) {
      const { context, page } = await openSeededApp(rig, { count: 1, viewport: { width: 1440, height: 860 }, colorScheme: "light", collapsed: true });
      try {
        await page.route("**/presence**", (route) => (route.request().method() === "GET" ? route.fallback() : json(route, {}, 500)));
        await page.getByTestId("profile-card").click();
        await page.getByTestId("profile-status").click();
        await page.getByTestId("profile-status-menu").locator('[role^="menuitem"]').nth(1).click();
        await page.getByTestId("presence-failed").waitFor();
        const at = async () => {
          const [line, dock, card] = [(await rectOf(page, "presence-failed"))!, (await rectOf(page, "composer"))!, (await rectOf(page, "composer-frame"))!];
          return { left: Math.round(line.left - dock.left), above: Math.round(dock.top - line.bottom), clear: line.right < card.left };
        };
        await expect.poll(at, { timeout: 5_000, message: rig.engine }).toEqual({ left: 24, above: 8, clear: true });
      } finally {
        await context.close();
      }
    }
  }, 120_000);
});
