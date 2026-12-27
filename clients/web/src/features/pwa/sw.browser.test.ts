import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { serviceWorkerSource } from "./swTestKit";

// =============================================================================
// 앱 → 초대 페이지 → 끊김 → 앱 (ADR-0243 받아들임 7 · I-7, #4253): 진짜 워커를 진짜 엔진에서.
//
// 초대 페이지가 앱의 자리에 남지 않게 막는 것은 둘이다: 워커의 건너뛰기(`sw.js`)와, 이미 깔린 옛 워커를 위한 서버의 `Vary: *`(저장이
// 아예 거절된다). 둘이 서로를 가리므로 하나씩만 있는 판을 따로 돌린다. 둘 다 없는 판은 이 시험이 그 고장을 정말 보는지 확인하는
// 대조다. 그 판까지 초록이면 이 시험이 아무것도 재지 못하는 것이다.
//
// 「끊김」은 서버를 연결까지 닫는 것이다. 요청을 가로채 막는 흉내는 워커가 내는 요청에 닿지 않는 엔진이 있다.
// =============================================================================

const CODE = "Ab3-_xYz".repeat(4);
const APP = "<!doctype html><meta charset=utf-8><title>앱</title><script>navigator.serviceWorker.register('/sw.js')</script>";
const INVITE_PAGE = "<!doctype html><meta charset=utf-8><title>초대 페이지</title>";

const real = serviceWorkerSource();
const withoutSkip = real.replace(/^.*pathname\.startsWith\("\/join\/"\).*$/m, "");

const browsers = new Map<EngineName, Browser>();

beforeAll(async () => {
  const playwright = await import("playwright");
  for (const engine of ENGINES) browsers.set(engine, await playwright[engine].launch({ headless: true }));
}, 60_000);

afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
});

function listen(worker: string, vary: boolean): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://x");
    const body = pathname === "/sw.js" ? worker : pathname.startsWith("/join") ? INVITE_PAGE : APP;
    response.writeHead(200, {
      "content-type": pathname === "/sw.js" ? "text/javascript" : "text/html",
      "cache-control": "no-store",
      ...(vary && body === INVITE_PAGE ? { vary: "*" } : {}),
    });
    response.end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    })
  );
}

const unplug = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** 끊긴 채 연 자리의 제목. 아무것도 서지 않으면 `null`. */
const titleAt = async (page: Page, url: string) => {
  try {
    await page.goto(url);
    return await page.title();
  } catch {
    return null;
  }
};

it("건너뛰지 않는 옛 워커는 `sw.js`에서 그 한 줄만 뺀 것이다", () => {
  expect(withoutSkip.split("\n")).toHaveLength(real.split("\n").length);
  expect(withoutSkip).not.toBe(real);
});

describe.each(ENGINES.map((engine) => [engine] as const))("앱 → 초대 페이지 → 끊김 → 앱 (%s)", (engine) => {
  it.each([
    { name: "건너뛰는 워커, Vary 없는 서버", worker: real, vary: false, app: "앱" },
    { name: "건너뛰지 않는 옛 워커, Vary 있는 서버", worker: withoutSkip, vary: true, app: "앱" },
    { name: "대조: 둘 다 없으면 앱 자리에 초대 페이지가 선다", worker: withoutSkip, vary: false, app: "초대 페이지" },
  ])("$name", async ({ worker, vary, app }) => {
    const { server, origin } = await listen(worker, vary);
    const context = await browsers.get(engine)!.newContext();
    try {
      const page = await context.newPage();
      await page.goto(origin);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await page.goto(`${origin}/join?code=${CODE}`);
      expect(await page.title()).toBe("초대 페이지");
      // 담는 일은 응답 뒤에 끝난다: 담겼다면 보일 만큼 기다린다.
      await page.waitForTimeout(300);
      await unplug(server);

      expect(await titleAt(page, origin)).toBe(app);
      if (!vary && app === "앱") expect(await titleAt(page, `${origin}/join?code=${CODE}`), "끊긴 초대 페이지에 앱을 세우지 않는다").toBeNull();
    } finally {
      await context.close();
      if (server.listening) await unplug(server);
    }
  }, 60_000);
});
