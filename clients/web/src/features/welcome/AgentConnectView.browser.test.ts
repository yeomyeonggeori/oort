import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import {
  CONNECT_IDS,
  createConnectServer,
  installConnectShell,
  type ConnectServer,
  type ConnectShellHandles,
} from "@/testing/connectShell";

// 온보딩 틀 안에서 에이전트를 처음부터 끝까지 잇는다 — 진짜 엔진 · 진짜 화면 · 진짜 터미널(xterm), 가짜는
// 데스크탑 다리(IPC와 PTY 채널)와 서버 주소뿐이다 (#8091). 칸이 열리고 접히는 동안 왼쪽 카드가 튀는지도 여기서 잰다.

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const CORE = join(WEB_ROOT, "../../packages/momo-core/src");
const ORIGIN = "http://onboard-connect.test";

const ENTRY = `
import "@/lib/coreHost";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HashRouter } from "react-router-dom";
import { SessionProvider } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { writeOnboardingFlowStep } from "./onboardingFlowStore";
import { OnboardingFlow } from "./OnboardingFlow";
writeOnboardingFlowStep("local-agent");
const member = { id: "${CONNECT_IDS.me}", workspaceId: "${CONNECT_IDS.workspace}", kind: "human", displayName: "정하윤", handle: "hayun" };
const session = { workspaceId: "${CONNECT_IDS.workspace}", session: { member }, connStatus: "connected", realtime: null, logout() {}, replaceSessionMember() {} };
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
// 앱처럼, 온보딩을 떠나면 장이 내려가고 첫 대화가 선다.
function App() {
  const [left, setLeft] = useState(false);
  return left ? <main data-testid="app">첫 대화</main> : <OnboardingFlow onLeave={() => setLeft(true)} />;
}
void koreanLocale().then((locale) =>
  createRoot(document.getElementById("root")).render(
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <HashRouter><App /></HashRouter>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  )
);
`;

/** 진짜 모듈 앞에 서는 대역: 적은 것만 바뀌고 나머지는 그대로다. */
const DOUBLES: Record<string, string> = {
  [join(CORE, "lib/sessionStamp.ts")]:
    "export const sessionStamp = () => ({ member: 'fixture' }); export const isCurrentSession = () => true;",
  [join(WEB_ROOT, "src/lib/session.ts")]: `export const currentAccountClaim = () => ({ slot: 1, generation: "g", origin: "${ORIGIN}", workspaceId: "${CONNECT_IDS.workspace}", memberId: "${CONNECT_IDS.me}" });`,
};

const classTokens = (source: string) =>
  [...source.matchAll(/"([^"\n]+)"/g)]
    .flatMap((match) => match[1]!.split(/\s+/))
    .filter((token) => /^[a-z0-9@[\]&*_:/.()=%>-]+$/i.test(token));

async function build(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: { contents: ENTRY, resolveDir: HERE, loader: "tsx", sourcefile: "agent-connect.harness.tsx" },
    bundle: true,
    write: false,
    outdir: "agent-connect",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": join(WEB_ROOT, "src"), "@momo/core": CORE },
    banner: { js: "var __glob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "design", SSR: false }),
      "import.meta.glob": "__glob",
      "process.env.NODE_ENV": '"production"',
    },
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".woff2": "dataurl", ".mp3": "dataurl" },
    plugins: [
      {
        name: "doubles",
        setup(on) {
          on.onResolve({ filter: /\?real$/ }, (args) => ({ path: args.path.slice(0, -"?real".length), suffix: "?real" }));
          on.onLoad({ filter: /\.ts$/ }, (args) => {
            const double = args.suffix === "" ? DOUBLES[args.path] : undefined;
            return double === undefined
              ? undefined
              : { contents: `export * from ${JSON.stringify(`${args.path}?real`)}; ${double}`, resolveDir: dirname(args.path) };
          });
        },
      },
    ],
    logLevel: "silent",
  });
  const part = (ext: string) => bundled.outputFiles.find((one) => one.path.endsWith(ext))?.text ?? "";
  const sources = [
    HERE,
    join(HERE, "harnessLogin"),
    join(WEB_ROOT, "src/design/ui"),
    join(WEB_ROOT, "src/design/objet"),
    join(WEB_ROOT, "src/features/common"),
    join(WEB_ROOT, "src/features/workbench/local"),
    join(WEB_ROOT, "src/features/aiHub/tools"),
    join(WEB_ROOT, "src/features/onboarding/guide"),
    join(WEB_ROOT, "src/features/auth"),
  ].flatMap((dir) =>
    readdirSync(dir)
      .filter((name) => name.endsWith(".tsx") && !name.includes(".test."))
      .map((name) => readFileSync(join(dir, name), "utf8"))
  );
  const css = await compileTokensCss(["bg-canvas", ...sources.flatMap(classTokens)]);
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>${css}</style><style>${part(".css")} html, body, #root { block-size: 100%; margin: 0; }</style></head><body class="bg-canvas text-ink"><div id="root"></div><script>${part(".js").replaceAll("</script", "<\\/script")}</script></body></html>`;
}

interface Spot { x: number; y: number; h: number }

/** `expect.poll`만 기본이 1초다. 느린 기계의 WebKit에서 모자라므로 이 파일의 다른 기다림(`waitFor`)과 같은 30초로 둔다. */
const SHOWS = { timeout: 30_000 };

describe.skipIf(ENGINES.length === 0)("온보딩 옆 터미널 (실제 엔진, #8091)", () => {
  let html: string;
  const browsers = new Map<string, Browser>();
  beforeAll(async () => {
    html = await build();
    const playwright = await import("playwright");
    for (const engine of ENGINES) browsers.set(engine, await playwright[engine].launch());
  }, 120_000);
  afterAll(async () => {
    for (const browser of browsers.values()) await browser.close();
  });

  const on = async (
    engine: string,
    start: { auth: ConnectShellHandles["auth"]; registered?: boolean; signed?: boolean; width?: number; height?: number },
    run: (page: Page, server: ConnectServer) => Promise<void>
  ) => {
    const { auth, registered = true, signed = true, width = 1280, height = 800 } = start;
    const context = await browsers.get(engine)!.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    const server = createConnectServer({ registered, signed });
    await page.addInitScript((origin) => localStorage.setItem("momo.web.server.v1", origin), ORIGIN);
    await page.addInitScript(installConnectShell, { ids: CONNECT_IDS, auth, registered, signed, server: ORIGIN });
    await page.route(`${ORIGIN}/**`, (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (!path.startsWith("/v1/")) return route.fulfill({ contentType: "text/html", body: html });
      const answer = server.answer(request.method(), path, request.postData()) ?? { status: 200, body: { members: [], channels: [] } };
      return route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
    });
    await page.goto(`${ORIGIN}/`);
    await page.locator('[data-scene="choose"]').waitFor();
    await run(page, server);
    expect(problems).toEqual([]);
    await context.close();
  };
  const shell = <T,>(page: Page, act: (shell: ConnectShellHandles) => T) =>
    page.evaluate(`(${act.toString()})(window.connectShell)`) as Promise<T>;
  const next = (page: Page) => page.getByTestId("onboarding-flow-next");
  const scene = (page: Page, name: string) => page.locator(`[data-scene="${name}"]`).waitFor();

  /** 다음 장면이 설 때까지 카드의 자리를 프레임마다 적는다. */
  const track = (page: Page) =>
    page.evaluate(() => {
      const seen: Spot[] = [];
      const state = { on: true, seen };
      (window as unknown as { tracked: typeof state }).tracked = state;
      const look = () => {
        const card = document.querySelector(".connect-card")?.getBoundingClientRect();
        if (card) seen.push({ x: card.x + card.width / 2, y: card.y, h: card.height });
        if (state.on) requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
  /** 느린 기계는 정한 시간에 대여섯 장만 그린다. 시간이 아니라 그린 장으로 센다: 열 장 넘게 그렸고 카드가 멎을 때까지 적는다. */
  const tracked = async (page: Page) => {
    await page.waitForFunction(() => {
      const { seen } = (window as unknown as { tracked: { seen: Spot[] } }).tracked;
      const last = seen.slice(-3);
      return seen.length > 10 && last.every((spot) => spot.x === last[0]!.x);
    });
    return page.evaluate(() => {
      const state = (window as unknown as { tracked: { on: boolean; seen: Spot[] } }).tracked;
      state.on = false;
      return state.seen;
    });
  };
  /** 위아래로 움직이지 않고, 옆으로는 한 방향으로만 민다. */
  const expectGlide = (spots: Spot[], direction: 1 | -1) => {
    expect(spots.length).toBeGreaterThan(10);
    const ys = spots.map((spot) => spot.y);
    const heights = spots.map((spot) => spot.h);
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(1);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    const steps = spots.slice(1).map((spot, at) => (spot.x - spots[at]!.x) * direction);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(-0.5);
    expect(Math.abs(spots.at(-1)!.x - spots[0]!.x)).toBeGreaterThan(200);
  };

  it.each(ENGINES)("%s: 고르기 → 옆 터미널 → 로그인 → 연결됨 → 다음 장. 카드는 옆으로만 미끄러진다", async (engine) => {
    await on(engine, { auth: { claude: "needs_login", codex: "missing" } }, async (page, server) => {
      // 깔린 것은 켜진 채로 서고, 깔려 있지 않은 것은 설치 안내로 이어진다.
      await page.getByTestId("agent-connect-pick-claude").waitFor({ state: "attached" });
      expect(await page.getByTestId("agent-connect-pick-claude").isChecked()).toBe(true);
      expect(await page.getByTestId("agent-connect-pick-codex").count()).toBe(0);
      await page.getByTestId("local-agent-action-codex").click();
      await expect.poll(() => shell(page, (one) => one.opened), SHOWS).toEqual(["https://developers.openai.com/codex/cli"]);
      expect(await shell(page, (one) => one.spawned.length)).toBe(0);

      await next(page).click();
      await page.locator(".connect-card").waitFor();
      await track(page);
      await page.getByTestId("agent-connect-terminal").waitFor();
      await page.waitForTimeout(700);
      expectGlide(await tracked(page), -1);
      expect(await shell(page, (one) => one.spawned)).toEqual([{ id: 1, tool: "claude", kind: "login" }]);
      expect(await next(page).isDisabled()).toBe(true);

      // 떠 있는 둥근 칸: 창의 가장자리에 붙지 않고, 머리 아래 선이 없고, 진짜 xterm이 글을 그린다.
      const box = await page.getByTestId("agent-connect-terminal").evaluate((node) => {
        const at = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        const head = getComputedStyle(node.querySelector("header")!);
        return { top: at.top, right: innerWidth - at.right, bottom: innerHeight - at.bottom, share: at.width / innerWidth, radius: parseFloat(style.borderTopLeftRadius), line: head.borderBottomWidth };
      });
      expect(box).toMatchObject({ top: 8, right: 8, bottom: 8, radius: 18, line: "0px" });
      expect(box.share).toBeGreaterThan(0.48);
      await shell(page, (one) => one.print("Waiting for login"));
      await page.locator(".xterm-rows", { hasText: "Waiting for login" }).waitFor();

      // 도구가 물으면 칸의 테두리가 켜지고 왼쪽이 말한다.
      await shell(page, (one) => one.signal("waiting-permission"));
      await page.getByText("Claude Code에 허락이 필요해요").waitFor();
      expect(await page.getByTestId("agent-connect-terminal").getAttribute("data-asking")).toBe("");
      await shell(page, (one) => one.signal("working"));
      await page.getByText("Claude Code 로그인을 기다려요").waitFor();

      // 브라우저에서 돌아오면 저절로 다시 확인한다. PTY가 끝나기를 기다리지 않는다.
      expect(server.asked.filter((one) => one.startsWith("POST"))).toEqual([]);
      await track(page);
      await shell(page, (one) => {
        one.auth.claude = "logged_in";
        one.comeBack();
      });
      await page.getByTestId("agent-connect-done").waitFor();
      await page.waitForTimeout(900);
      expectGlide(await tracked(page), 1);
      expect(await page.getByTestId("agent-connect-terminal").count()).toBe(0);
      expect(server.agents.map((agent) => [agent.harness, agent.handle])).toEqual([["claude_code", "hayun-claude"]]);

      await next(page).click();
      await page.getByTestId("onboarding-done-connected").waitFor();
      expect(await page.getByTestId("onboarding-done-connected").textContent()).toContain("@hayun-claude");
    });
  }, 60_000);

  it.each(ENGINES)("%s: 취소하면 로그인을 끝내고 고르기로 돌아간다. 늦은 신호는 아무것도 잇지 않는다", async (engine) => {
    await on(engine, { auth: { claude: "needs_login", codex: "missing" } }, async (page, server) => {
      await page.getByTestId("agent-connect-pick-claude").waitFor({ state: "attached" });
      await next(page).click();
      await page.getByTestId("agent-connect-terminal").waitFor();
      await page.waitForTimeout(100);
      await page.getByTestId("agent-connect-cancel").click();
      await scene(page, "choose");
      await shell(page, (one) => {
        one.auth.claude = "logged_in";
        one.exit(0);
      });
      await page.waitForTimeout(900);
      expect(await shell(page, (one) => one.killed)).toEqual([1]);
      expect(await page.getByTestId("agent-connect-terminal").count()).toBe(0);
      expect(server.agents).toEqual([]);
    });
  }, 60_000);

  it.each(ENGINES)("%s: 터미널이 열린 채 「나중에」를 누르면 로그인을 끝내고 첫 대화로 간다. 늦은 신호는 아무것도 잇지 않는다", async (engine) => {
    await on(engine, { auth: { claude: "needs_login", codex: "missing" } }, async (page, server) => {
      await page.getByTestId("agent-connect-pick-claude").waitFor({ state: "attached" });
      await next(page).click();
      await page.getByTestId("agent-connect-terminal").waitFor();
      await page.waitForTimeout(700);
      await page.getByTestId("onboarding-flow-skip").click();
      await page.getByTestId("app").waitFor();
      await shell(page, (one) => {
        one.auth.claude = "logged_in";
        one.exit(0);
        one.comeBack();
      });
      await page.waitForTimeout(900);
      expect(await shell(page, (one) => one.killed)).toEqual([1]);
      expect(await page.getByTestId("agent-connect-terminal").count()).toBe(0);
      expect(server.agents).toEqual([]);
    });
  }, 60_000);

  it.each(ENGINES)("%s: 둘 다 켠 기본값: 옛 서버에서 확인하지 못한 Codex를 두고 지나가도 이어진 Claude Code가 남는다", async (engine) => {
    await on(engine, { auth: { claude: "needs_login", codex: "logged_in" } }, async (page, server) => {
      await page.getByTestId("agent-connect-pick-codex").waitFor({ state: "attached" });
      await next(page).click();
      await page.getByTestId("agent-connect-terminal").waitFor();
      await shell(page, (one) => {
        one.auth.claude = "logged_in";
        one.comeBack();
      });
      // 옛 서버는 실행 자리의 Codex 로그인을 알려 주지 않는다. 끝났다고 하지 않는다(D24 8).
      const card = page.getByTestId("onboarding-readiness-card");
      await card.getByText("로그인했는지 확인하지 못했어요", { exact: true }).waitFor();
      await page.waitForTimeout(900);
      expect(server.agents.map((agent) => agent.harness).sort()).toEqual(["claude_code", "codex"]);
      expect(await shell(page, (one) => one.spawned.map((pane) => pane.tool))).toEqual(["claude"]);
      expect(await page.getByTestId("agent-connect-terminal").count()).toBe(0);
      expect(await page.getByTestId("agent-connect-done").count()).toBe(0);
      await next(page).click();
      await page.getByTestId("onboarding-done-connected").waitFor();
      expect(await page.getByTestId("onboarding-done-connected").textContent()).toContain("@hayun-claude");
    });
  }, 60_000);

  const enterCodex = async (page: Page) => {
    await page.getByTestId("agent-connect-pick-codex").waitFor({ state: "attached" });
    await next(page).click();
  };
  const openCodex = async (page: Page) => {
    const button = page.getByTestId("readiness-tool-login-open");
    await button.waitFor();
    expect(await shell(page, (one) => one.spawned.some((pane) => pane.tool === "codex"))).toBe(false);
    await button.click();
    await page.locator('[data-testid="agent-connect-terminal"][data-harness="codex"]').waitFor();
    await expect.poll(() => shell(page, (one) => one.spawned.at(-1)?.kind), SHOWS).toBe("workHostCodexLogin");
  };

  it.each(ENGINES)("%s: 두 도구를 켜도 기기와 이 맥은 한 번씩만 등록하고 차례로 로그인한다", async (engine) => {
    await on(engine, { auth: { claude: "needs_login", codex: "needs_login" }, signed: false, registered: false }, async (page, server) => {
      server.codexLogin = false;
      await enterCodex(page);
      await expect.poll(() => shell(page, (one) => one.spawned.map((pane) => pane.tool)), SHOWS).toEqual(["claude"]);
      await shell(page, (one) => { one.auth.claude = "logged_in"; one.exit(); });
      await page.getByTestId("readiness-signing-password").fill("typed-by-person");
      await page.getByTestId("readiness-signing-submit").click();
      await page.getByTestId("readiness-host-register").click();
      await page.getByText("준비하고 있어요", { exact: true }).waitFor();
      server.folderReady = true;
      await openCodex(page);
      server.codexLogin = true;
      server.lastSeenAtMs++;
      await shell(page, (one) => one.exit());
      const done = page.getByTestId("agent-connect-done");
      await done.waitFor();
      expect(await done.textContent()).toContain("Claude Code와 Codex가 연결됐어요");
      expect(server.asked.filter((line) => line.startsWith("POST") && line.endsWith("/device-keys"))).toHaveLength(1);
      expect(server.asked.filter((line) => line === "POST fixture/host-registered")).toHaveLength(1);
      expect(await shell(page, (one) => one.spawned.map((pane) => pane.tool))).toEqual(["claude", "codex"]);
    });
  }, 60_000);

  it.each(ENGINES)("%s: Codex만 켜고 같은 시각의 참은 건너뛴 뒤 다음 알림으로 마친다", async (engine) => {
    await on(engine, { auth: { claude: "missing", codex: "logged_in" } }, async (page, server) => {
      server.codexLogin = false;
      await enterCodex(page);
      await openCodex(page);
      server.codexLogin = true;
      await shell(page, (one) => { one.print("Login successful"); one.comeBack(); one.exit(); });
      await page.waitForTimeout(3000);
      expect(await page.getByTestId("agent-connect-done").count()).toBe(0);
      server.lastSeenAtMs++;
      await page.getByTestId("agent-connect-done").waitFor();
      await next(page).click();
      await page.getByTestId("onboarding-done-connected").waitFor();
      await shell(page, (one) => one.comeBack());
      await page.waitForTimeout(500);
      expect(await page.getByTestId("onboarding-done-connected").textContent()).toContain("@hayun-codex");
    });
  }, 60_000);

  it.each(ENGINES)("%s: 30초 동안 소식이 없으면 확인하지 못한 채 멈추고 다시 확인할 수 있다", async (engine) => {
    await on(engine, { auth: { claude: "missing", codex: "unknown" } }, async (page, server) => {
      server.codexLogin = false;
      await enterCodex(page);
      await openCodex(page);
      await shell(page, (one) => one.exit());
      await page.getByText("로그인했는지 확인하지 못했어요", { exact: true }).waitFor({ timeout: 40_000 });
      expect(await page.getByTestId("agent-connect-done").count()).toBe(0);
      server.codexLogin = true;
      server.lastSeenAtMs++;
      await page.getByTestId("readiness-recheck").click();
      await page.getByTestId("agent-connect-done").waitFor();
      expect(await shell(page, (one) => one.spawned.length)).toBe(1);
    });
  }, 70_000);

  it.each(ENGINES)("%s: 전용 자리가 이미 로그인됐으면 기본 자리와 무관하게 칸을 열지 않는다", async (engine) => {
    await on(engine, { auth: { claude: "missing", codex: "needs_login" } }, async (page, server) => {
      server.codexLogin = true;
      await enterCodex(page);
      await page.getByTestId("agent-connect-done").waitFor();
      expect(await shell(page, (one) => one.spawned)).toEqual([]);
    });
  }, 60_000);

  it.each(ENGINES)("%s: 가장 작은 창(720 × 480)에서도 넘치지 않고, 남은 걸음을 하나씩 지나 연결됨까지 간다", async (engine) => {
    await on(
      engine,
      { auth: { claude: "needs_login", codex: "missing" }, registered: false, signed: false, width: 720, height: 480 },
      async (page, server) => {
        const fits = () =>
          page.evaluate(() => {
            const at = document.querySelector('[data-testid="onboarding-flow-next"]')!.getBoundingClientRect();
            const stage = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-stage"]')!;
            return { wide: document.documentElement.scrollWidth - innerWidth, stage: stage.scrollWidth - stage.clientWidth, seen: at.top >= 0 && at.bottom <= innerHeight };
          });
        const good = { wide: 0, stage: 0, seen: true };
        await page.getByTestId("agent-connect-pick-claude").waitFor({ state: "attached" });
        // 장이 옆에서 미끄러져 들어오는 동안은 재지 않는다.
        await page.waitForTimeout(700);
        expect(await fits()).toEqual(good);
        await next(page).click();
        await page.getByTestId("agent-connect-terminal").waitFor();
        await page.waitForTimeout(700);
        expect(await fits()).toEqual(good);
        await shell(page, (one) => {
          one.auth.claude = "logged_in";
          one.exit(0);
        });
        await scene(page, "steps");
        // 남은 걸음은 한 번에 하나, 로그인 카드와 같은 꼴로. 등록은 사람이 누를 때만이고, 끝나기 전에는
        // 「연결됐어요」가 서지 않는다(D24).
        const card = page.getByTestId("onboarding-readiness-card");
        const step = async (title: string) => {
          await card.getByText(title, { exact: true }).waitFor();
          await page.waitForTimeout(300);
          expect(await fits()).toEqual(good);
          expect(await page.getByTestId("agent-connect-done").count()).toBe(0);
          expect(await card.locator("[data-testid=readiness-upcoming-list], [data-testid=readiness-done-list]").count()).toBe(0);
          expect(await page.getByTestId("first-agent-stage").textContent()).not.toMatch(/지시 서명|작업 호스트|별칭|어댑터/);
          expect(await next(page).isEnabled()).toBe(true);
        };
        await step("이 맥을 내 기기로 등록해요");
        expect(server.asked.filter((one) => one.startsWith("POST") && one.endsWith("device-keys"))).toEqual([]);
        await page.getByTestId("readiness-signing-password").fill("typed-by-person");
        await page.getByTestId("readiness-signing-submit").click();

        await step("이 맥에서 답하게 할까요?");
        expect(await page.getByTestId("readiness-host-notices").locator("li").allTextContents()).toEqual([
          "내가 시킨 일만 해요",
          "정한 폴더 안에서만 일해요",
          "끝나면 내 기기로 알려요",
        ]);
        expect(server.registered).toBe(false);
        await page.getByTestId("readiness-host-register").click();

        await step("준비하고 있어요");
        expect(await card.getByRole("button").count()).toBe(0);
        server.folderReady = true;
        await page.getByTestId("agent-connect-done").waitFor();
        expect(await fits()).toEqual(good);
      }
    );
  }, 60_000);
});

declare global {
  interface Window {
    connectShell: ConnectShellHandles;
  }
}
