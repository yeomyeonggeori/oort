import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page, Route } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, acquireSpaOrigin, type SpaOriginHandle } from "@/testing/browserRig";

// =============================================================================
// #8119 — 사이드바에서 미는 면은 하나다. 낮은 창(높이 780 이하)에서 열과 채널 목록이 겹쳐 밀려 스크롤바가 두 줄로
// 섰다. 실제 앱을 두 엔진에 띄워 창 높이 420~900에서 **넘치는 스크롤 상자**를 세고, 끝까지 밀면 마지막 줄이 보이는지
// 본다. 막대가 자리를 차지하는 환경(마우스를 연결한 맥의 브라우저 탭)의 모양도 함께 잰다.
// =============================================================================

const WORKSPACE = "00000000-0000-7000-8000-0000000000a1";
const ME = "019f94e3-7a10-79cd-9dee-208f47edd901";
const HEIGHTS = [420, 480, 700, 780, 781, 900];
const CHANNELS = Array.from({ length: 24 }, (_, i) => ({
  id: `00000000-0000-7000-8000-0000000002${String(i).padStart(2, "0")}`,
  workspaceId: WORKSPACE,
  kind: "public",
  name: `project-${String(i + 1).padStart(2, "0")}`,
  muted: false,
}));
const SESSION_LIST_CSS = readFileSync(
  join(import.meta.dirname, "../workbench/local/sessionList.css"),
  "utf8"
);

let spa: SpaOriginHandle | null = null;
let origin = "";
const rigs: { engine: EngineName; browser: Browser }[] = [];

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  spa = await acquireSpaOrigin();
  origin = spa.origin;
  for (const engine of ENGINES) {
    rigs.push({ engine, browser: await acquireBrowser(engine) });
  }
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await spa?.close();
}, 60_000);

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

const SELF = { id: ME, workspaceId: WORKSPACE, kind: "human", displayName: "지후", handle: "jihu", status: "active", role: "owner", channelCount: 1, channelIds: [CHANNELS[0]!.id], capabilities: [], createdAtMs: 0, updatedAtMs: 0 };

async function openApp(
  browser: Browser,
  { channels = CHANNELS, members = [SELF], viewport = { width: 1100, height: 900 } }: { channels?: { id: string }[]; members?: object[]; viewport?: { width: number; height: number } } = {}
): Promise<Page> {
  const context = await browser.newContext({
    viewport,
    locale: "ko-KR",
    serviceWorkers: "block",
  });
  await context.route("**/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const base = `/v1/workspaces/${WORKSPACE}`;
    if (path === "/v1/auth/refresh") return json(route, { accessToken: "at", refreshToken: "rt" });
    if (path === "/v1/auth/realtime-token") {
      return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WORKSPACE, memberId: ME });
    }
    if (path === base) {
      return json(route, { workspace: { id: WORKSPACE, slug: "dawn", name: "새벽팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false } });
    }
    if (path === `${base}/channels`) return json(route, { channels });
    if (path === `${base}/roster`) return json(route, { members });
    if (path === `${base}/dms` && route.request().method() === "POST") {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "fixture" } }) });
    }
    if (path.endsWith("/messages")) return json(route, { messages: [], hasMore: false });
    if (path.endsWith("/pins")) return json(route, { pins: [] });
    if (path.endsWith("/expressions")) return json(route, { expressions: [] });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    return json(route, {});
  });
  const page = await context.newPage();
  await page.addInitScript(
    ({ server, workspaceId, memberId }) => {
      const ws = "ws://fixture.invalid/connection/websocket";
      localStorage.setItem("momo.web.server.v1", server);
      localStorage.setItem(
        "momo.accounts.ledger.v1",
        JSON.stringify({ version: 1, lastSlot: 1, rows: [{ slot: 1, generation: "g1", origin: server, base: server, workspaceId, memberId, workspaceName: "새벽팀", addedAtMs: 1, state: "ok" }] })
      );
      localStorage.setItem(
        "momo.web.session.v1",
        JSON.stringify({ refreshToken: "rt", realtimeWebSocketUrl: ws, accountGeneration: "g1", member: { id: memberId, workspaceId, kind: "human", displayName: "지후", handle: "jihu" } })
      );
    },
    { server: origin, workspaceId: WORKSPACE, memberId: ME }
  );
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="channel-list"] a').nth(channels.length - 1).waitFor({ state: "attached", timeout: 120_000 });
  return page;
}

/** 목록 열 안(자신 포함)에서 실제로 세로로 밀리는 상자들. */
const scrollersInColumn = (page: Page) =>
  page.evaluate(() => {
    const root = document.querySelector<HTMLElement>('[data-testid="sidebar-list-root"]')!;
    return [root, ...root.querySelectorAll<HTMLElement>("*")]
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight)
      .map((el) => el.dataset.testid ?? el.className);
  });

/** 미는 면을 끝까지 밀었을 때 `selector`의 마지막 것이 목록 열 안에 온전히 서는가. */
const lastIsReachable = (page: Page, selector: string) =>
  page.evaluate((sel) => {
    const root = document.querySelector<HTMLElement>('[data-testid="sidebar-list-root"]')!;
    for (const el of [root, ...root.querySelectorAll<HTMLElement>("*")]) el.scrollTop = el.scrollHeight;
    const last = [...root.querySelectorAll<HTMLElement>(sel)].at(-1)!.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    // 높은 창에서는 끝 줄이 상자 바닥에 딱 붙는다. 소수점 자리의 차이만 봐준다.
    return last.top >= box.top - 1 && last.bottom <= box.bottom + 1;
  }, selector);

/** 고른 줄은 상자 밖으로 1px 테를 두른다(#8092). 구르는 상자는 가로도 자르므로 좌우에 그만한 자리가 있고, 그 탓에
 * 가로로 밀리지도 않아야 한다. 뼈대(`skeleton`)가 걷히는 동안은 그 상자가 자르므로 걷힌 뒤를 본다. */
const roomForEdge = (page: Page, selector: string) =>
  page.evaluate((sel) => {
    const row = [...document.querySelectorAll<HTMLElement>(sel)].find((el) => el.getBoundingClientRect().height > 0)!;
    const box = row.getBoundingClientRect();
    for (let el = row.parentElement; el !== null && el.dataset.testid !== "sidebar-channel-pane"; el = el.parentElement) {
      if (!/auto|scroll|hidden|clip/.test(getComputedStyle(el).overflowX)) continue;
      const clip = el.getBoundingClientRect();
      if (box.left - clip.left < 1 || clip.left + el.clientWidth - box.right < 1 || el.scrollWidth > el.clientWidth) return `${el.dataset.testid ?? el.className}: 왼쪽 ${box.left - clip.left} 오른쪽 ${clip.left + el.clientWidth - box.right} 넘침 ${el.scrollWidth - el.clientWidth}`;
    }
    return "ok";
  }, selector);

describe("개인 에이전트와의 대화를 못 열었을 때 (#8219)", () => {
  it("채널 11 · 대화 10이 1280×800을 채워도 까닭과 「다시 시도」가 누른 줄과 함께 보인다", async () => {
    const people = Array.from({ length: 10 }, (_, i) => ({
      ...SELF, id: `00000000-0000-7000-8000-0000000003${String(i).padStart(2, "0")}`, displayName: `동료 ${i + 1}`, handle: `mate-${i + 1}`, role: "member",
    }));
    const agent = {
      ...SELF, id: "00000000-0000-7000-8000-000000000400", kind: "agent", displayName: "지후의 개인 에이전트", handle: "jihu-claude", role: undefined,
      personalAgent: { label: "지후의 개인 에이전트", ownerId: ME, ownerDisplayName: "지후", harness: "claude_code", enabled: true, mentionable: true },
    };
    const channels = [
      ...CHANNELS.slice(0, 11),
      ...people.map((peer, i) => ({ id: `00000000-0000-7000-8000-0000000005${String(i).padStart(2, "0")}`, workspaceId: WORKSPACE, kind: "dm", muted: false, memberIds: [ME, peer.id] })),
    ];
    for (const { engine, browser } of rigs) {
      const page = await openApp(browser, { channels, members: [SELF, ...people, agent], viewport: { width: 1280, height: 800 } });
      try {
        const list = page.getByTestId("channel-list");
        const top = () => list.evaluate((el) => el.scrollTop);
        // 칠해지는 모든 프레임을 2초 동안 센다. 새 ResizeObserver의 첫 알림은 그 프레임의 배치가 끝나고 칠하기 직전에 온다.
        await page.evaluate(() => {
          const seen: string[] = [];
          Object.assign(window, { seen });
          let since = 0;
          const frame = () => {
            const error = document.querySelector('[data-testid="agent-dm-error"]');
            if (error === null) return void requestAnimationFrame(frame);
            since ||= performance.now();
            const paint = new ResizeObserver(() => {
              paint.disconnect();
              const view = document.querySelector('[data-testid="channel-list"]')!.getBoundingClientRect();
              const row = document.querySelector('[data-testid="agent-dm-row"]')!.getBoundingClientRect();
              const box = error.getBoundingClientRect();
              seen.push(row.top >= view.top - 1 && box.bottom <= view.bottom + 1 ? "보임" : `숨음 ${Math.round(performance.now() - since)}ms`);
              if (performance.now() - since < 2_000) requestAnimationFrame(frame);
              else seen.push("끝");
            });
            paint.observe(error);
          };
          requestAnimationFrame(frame);
        });
        await page.getByTestId("agent-dm-row").click();
        await page.getByTestId("agent-dm-error").waitFor();
        // 끊긴 소켓의 연결 카드가 바닥에 서며 목록이 낮아진다(#8225). 카드가 먼저 서 있던 느린 실행도 재도록 창도 조금 낮춘다.
        await page.getByTestId("connection-card").waitFor();
        await page.waitForTimeout(500);
        await page.setViewportSize({ width: 1280, height: 785 });
        await page.waitForFunction(() => (window as unknown as { seen: string[] }).seen.at(-1) === "끝");
        const frames = (await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).slice(0, -1);
        expect(frames.length, engine).toBeGreaterThan(10);
        expect(frames.filter((frame) => frame !== "보임"), `${engine}: ${frames.length}프레임`).toEqual([]);
        const shots = process.env.SIDEBAR_SHOTS_DIR;
        if (shots) await page.screenshot({ path: join(shots, `agent-dm-failed-${engine}.png`) });
        // 사람이 스스로 민 자리는 그 뒤에 목록이 낮아져도 빼앗지 않는다.
        await list.hover();
        await page.mouse.wheel(0, -200);
        await expect.poll(top).toBeLessThan((await list.evaluate((el) => el.scrollHeight - el.clientHeight)) - 100);
        await page.waitForTimeout(200);
        const left = await top();
        await page.setViewportSize({ width: 1280, height: 782 });
        await page.waitForTimeout(200);
        expect(await top(), engine).toBe(left);
      } finally {
        await page.context().close();
      }
    }
  }, 240_000);
});

describe("사이드바에서 미는 면은 하나다 (#8119)", () => {
  it("창 높이 420~900에서 채널 목록이 넘쳐도 밀리는 상자는 하나이고 끝 줄까지 닿는다", async () => {
    for (const { engine, browser } of rigs) {
      const page = await openApp(browser);
      try {
        // 연결 안내는 조금 늦게 서서 목록의 자리를 더 좁힌다. 가장 좁을 때를 잰다.
        await page.locator('[data-testid="sidebar-channel-pane"]').getByText("연결 중").first().waitFor({ timeout: 30_000 });
        for (const height of HEIGHTS) {
          await page.setViewportSize({ width: 1100, height });
          const at = `${engine} ${height}`;
          expect(await scrollersInColumn(page), at).toHaveLength(1);
          expect(await lastIsReachable(page, "a"), `${at}: 끝 줄`).toBe(true);
          expect(await page.locator('[data-testid="open-in-app"]').isVisible(), `${at}: 「앱에서 열기」는 낮은 창에서 물러난다`).toBe(height >= 480);
          await expect.poll(() => roomForEdge(page, '[data-testid="channel-list"] a'), { message: `${at}: 고른 줄의 테가 설 자리`, timeout: 5_000 }).toBe("ok");
        }
      } finally {
        await page.context().close();
      }
    }
  }, 240_000);

  it("터미널 세션 목록이 본문 자리에 서도 낮은 창에서 겹쳐 밀리지 않는다", async () => {
    for (const { engine, browser } of rigs) {
      const page = await openApp(browser);
      try {
        // 세션 목록은 데스크탑 셸에서만 서므로, 그 마크업의 뼈대를 본문 자리에 세우고 출하하는 CSS로 잰다.
        await page.addStyleTag({ content: SESSION_LIST_CSS });
        await page.evaluate(() => {
          document.querySelector<HTMLElement>('[data-testid="channel-list"]')!.hidden = true;
          const slot = document.querySelector<HTMLElement>('[data-testid="sidebar-body-slot"]')!;
          slot.hidden = false;
          slot.innerHTML = `<section class="sl"><div class="sl-hd"><h2>세션</h2></div><div class="sl-tree">${'<button class="sl-row"><span class="sl-ses">세션</span></button>'.repeat(40)}</div></section>`;
        });
        for (const height of HEIGHTS) {
          await page.setViewportSize({ width: 1100, height });
          const at = `${engine} ${height}`;
          expect(await scrollersInColumn(page), at).toHaveLength(1);
          expect(await lastIsReachable(page, ".sl-row"), `${at}: 끝 줄`).toBe(true);
          await expect.poll(() => roomForEdge(page, ".sl-row"), { message: `${at}: 고른 줄의 테가 설 자리`, timeout: 5_000 }).toBe("ok");
        }
      } finally {
        await page.context().close();
      }
    }
  }, 240_000);

  it("막대가 자리를 차지하는 브라우저에서는 얇고, 포인터가 그 판에 있을 때만 칠한다", async (ctx) => {
    if (!ENGINES.includes("chromium")) return;
    const { chromium } = await import("playwright");
    // 헤드리스는 막대를 숨긴 채 뜬다. 그 옵션을 빼면 마우스를 연결한 맥의 브라우저 탭과 같다.
    const browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
    try {
      const page = await openApp(browser);
      await page.setViewportSize({ width: 1100, height: 480 });
      // 막대의 폭은 기기의 설정이다: 마우스가 없는 맥은 떠 있는 막대라 0이고, 그때 앱은 아무 표지도 찍지 않는다(`classicScrollbars.ts`).
      const bar = await page.evaluate(() => {
        const box = document.createElement("div");
        box.style.cssText = "position:absolute;visibility:hidden;width:40px;height:40px;overflow:scroll";
        document.body.append(box);
        const width = box.offsetWidth - box.clientWidth;
        box.remove();
        return width;
      });
      // 다른 러너에서 0이면 건너뛰지 않는다: 위에서 뺀 옵션이 듣지 않게 된 것이라 아래 단정이 빨개져야 한다.
      if (bar === 0 && process.platform === "darwin") {
        console.warn("이 기기의 스크롤 막대는 떠 있어서 폭이 0이다(마우스 없는 맥). 자리를 차지하는 막대는 여기서 잴 수 없어 건너뛴다.");
        ctx.skip();
      }
      const read = () =>
        page.getByTestId("sidebar-list-root").evaluate((el) => {
          const style = getComputedStyle(el);
          return { width: style.scrollbarWidth, thumb: /^\S+0, 0, 0, 0\)/.test(style.scrollbarColor) ? "clear" : "painted" };
        });
      await page.mouse.move(800, 200);
      expect(await read()).toEqual({ width: "thin", thumb: "clear" });
      await page.getByTestId("sidebar-list-root").hover();
      expect(await read()).toEqual({ width: "thin", thumb: "painted" });
    } finally {
      await browser.close();
    }
  }, 240_000);
});
