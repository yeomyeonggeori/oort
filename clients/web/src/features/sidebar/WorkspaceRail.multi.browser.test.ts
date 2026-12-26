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
    /** #7200: 쉬는 칸마다 확인기의 GET 둘이 받을 답 — 나를 부른 글 3 · 안 읽은 글만 · 없음 · 서버 오류. */
    idleReads?: Partial<Record<number, "mentions" | "unread" | "none" | "error">>;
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
        return json(route, {
          channels: [{ id: seed.channelId, workspaceId: seed.workspaceId, kind: "public", name: "general", muted: false }],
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
              unread_count: 3,
              mention_count: idle === "mentions" ? 3 : 0,
            },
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
    }: {
      server: string;
      list: typeof ACCOUNT_SEEDS;
      scheme: string;
      reauthSlots: number[];
      rememberedEmail?: string;
    }) => {
      try {
        if (sessionStorage.getItem("fixture.seeded")) return;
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
    }
  );

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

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
    const showRail = async (page: Page) => {
      const list = page.getByTestId("workspace-tile-list");
      if (!(await list.isVisible())) await page.getByTestId("sidebar-toggle").click();
      await list.waitFor({ state: "visible", timeout: 30_000 });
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
          await showRail(plain.page);
          before = await geometry(plain.page);
        } finally {
          await plain.context.close();
        }
        const lit = await open(true);
        try {
          await showRail(lit.page);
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
        await page.locator('[data-testid="timeline-message"]').first().waitFor({ state: "visible", timeout: 30_000 });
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

    for (const rig of rigs) {
      for (const width of [390, 320]) {
        const a = await measureForCount(rig, width, 1);
        const b = await measureForCount(rig, width, 9);
        expect(a.msgWidth, `${rig.engine} ${width}px single message width`).toBeGreaterThan(0);
        expect(b.headWidth, `${rig.engine} ${width}px header`).toBe(a.headWidth);
        expect(b.mainWidth, `${rig.engine} ${width}px main`).toBe(a.mainWidth);
        expect(b.msgWidth, `${rig.engine} ${width}px message`).toBe(a.msgWidth);
      }
    }
  }, 240_000);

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
