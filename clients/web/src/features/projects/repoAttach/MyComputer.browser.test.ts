import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { START_STORAGE_KEY } from "@/features/workbench/local/startLocation";
import { waitForFocusSettle } from "@/testing/pressEscapeWhenReady";

// 「내 컴퓨터」의 폴더 목록과 붙이기 창을 진짜 엔진에서 (#8080). 메뉴가 닫히며 초점을 되가져가는 일과 글이 잘리는 일은 jsdom에 없다. 화면은 진짜이고,
// 셸은 IPC 자리의 대역(`FakeRepoAttachShell`), 서버는 HTTP 자리의 대역이다.

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../../..");
const CORE = join(WEB_ROOT, "../../packages/momo-core/src");
const ORIGIN = "http://my-computer.test/";
const WS = "0190ffff-0000-7000-8000-000000000001";
const ME = "0190aaaa-0000-7000-8000-000000000001";
const HERE_PROJECT = "0190cccc-0000-7000-8000-000000000001";
const OTHER_PROJECT = "0190cccc-0000-7000-8000-000000000002";
const APP = "/Users/x/projects/morning-app";
const API = "/Users/x/projects/morning-api";
const PASSWORD = "fixture-only";

interface Row { folder: string; projectId?: string; tool?: string; state?: string }
interface World { ko: boolean; recent: string[]; rows: Row[] }
type Probe = Window & { world: World; shell: { ran: string[]; exits: { attach?: number; add?: number } } };

const ENTRY = `
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { SessionProvider } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { FakeRepoAttachShell } from "@/testing/repoAttachShell";
import { MyComputer } from "./MyComputer";
const { ko, rows } = window.world;
const id = (n) => "0190dddd-0000-7000-8000-00000000000" + n;
const shell = window.shell = new FakeRepoAttachShell();
const live = rows.map((over, at) => {
  const row = shell.row({ connectionId: id(at + 1), workspaceId: "${WS}", memberId: "${ME}", projectId: "${HERE_PROJECT}", ...over });
  shell.rows.push(row);
  return { id: row.connectionId, tool: row.tool };
});
const scopes = ["dev:identity", "dev:work:read", "dev:work:write", "dev:work:report"];
const card = (one) => ({ kind: "card", name: "x", scopes, memberId: "${ME}", channelRestricted: false, createdAtMs: 1, expiresAtMs: 2, projectId: "${HERE_PROJECT}", ...one });
window.answer = (path, init) => {
  if (init?.method === "POST") {
    const { tool, currentPassword } = JSON.parse(init.body);
    if (currentPassword !== "${PASSWORD}") throw new Error("password");
    live.push({ id: id(live.length + 1), tool });
    return { ...card(live.at(-1)), token: "momo_dev_v1.fixture" };
  }
  if (path.endsWith("/calls")) return { calls: [] };
  return path.includes("/credentials") ? { credentials: live.map(card) } : { policy: "members", canCreate: true, canManageAll: false, allowedScopes: scopes };
};
const screen = (
  <QueryClientProvider client={new QueryClient()}>
    <SessionProvider value={{ workspaceId: "${WS}", session: { member: { id: "${ME}" } } }}>
      <MemoryRouter><main style={{ width: 560, padding: 24 }}><MyComputer project={{ id: "${HERE_PROJECT}", archived: false }} isGuest={false} work={[]} steps={new Map()} onStands={() => undefined} /></main></MemoryRouter>
    </SessionProvider>
  </QueryClientProvider>
);
const root = createRoot(document.getElementById("root"));
if (ko) void koreanLocale().then((locale) => root.render(<LocaleProvider locale={locale}>{screen}</LocaleProvider>));
else root.render(screen);
`;

/** 진짜 모듈 앞에 서는 대역: 적은 것만 바뀌고 나머지는 그대로다. */
const DOUBLES: Record<string, string> = {
  [join(CORE, "lib/api.ts")]: "export const authedRequest = async (path, init) => { const body = window.answer(path, init); return { json: () => body, jsonOrNull: () => body }; };",
  [join(CORE, "lib/sessionStamp.ts")]: `export const sessionStamp = () => ({ member: "${WS}:${ME}" }); export const isCurrentSession = () => true;`,
};

/** 소스에 적힌 글자 가운데 클래스 이름일 수 있는 것. */
const classTokens = (source: string) => [...source.matchAll(/"([^"\n]+)"/g)].flatMap((match) => match[1]!.split(/\s+/)).filter((token) => /^[a-z0-9@[\]&*_:/.()=%>-]+$/i.test(token));

async function build(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: { contents: ENTRY, resolveDir: HERE, loader: "tsx", sourcefile: "my-computer.harness.tsx" },
    bundle: true,
    write: false,
    outdir: "my-computer",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": join(WEB_ROOT, "src"), "@momo/core": CORE },
    // 진짜 셸처럼 말도 답도 다음 차례에 온다.
    banner: { js: "var __glob = () => ({}); window.wire = () => new Promise((done) => setTimeout(done, 5)); window.__TAURI_INTERNALS__ = { invoke: async (command, args) => { await window.wire(); const said = await window.shell.invoke(command, args); await window.wire(); return said; }, transformCallback: () => 0, unregisterCallback: () => undefined };" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "design", SSR: false }),
      "import.meta.glob": "__glob",
      "process.env.NODE_ENV": '"production"',
    },
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".woff2": "dataurl" },
    plugins: [{
      name: "doubles",
      setup(on) {
        on.onResolve({ filter: /\?real$/ }, (args) => ({ path: args.path.slice(0, -"?real".length), suffix: "?real" }));
        on.onLoad({ filter: /\.ts$/ }, (args) => {
          const double = args.suffix === "" ? DOUBLES[args.path] : undefined;
          return double === undefined ? undefined : { contents: `export * from ${JSON.stringify(`${args.path}?real`)}; ${double}`, resolveDir: dirname(args.path) };
        });
      },
    }],
    logLevel: "silent",
  });
  const part = (ext: string) => bundled.outputFiles.find((file) => file.path.endsWith(ext))?.text ?? "";
  const sources = [HERE, join(WEB_ROOT, "src/design/ui"), join(WEB_ROOT, "src/features/settings")].flatMap((dir) =>
    readdirSync(dir).filter((name) => name.endsWith(".tsx") && !name.includes(".test.")).map((name) => readFileSync(join(dir, name), "utf8"))
  );
  const css = await compileTokensCss(sources.flatMap(classTokens));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${css}</style><style>${part(".css")} body { margin: 0; }</style></head><body class="bg-pane text-ink"><div id="root"></div><script>${part(".js").replaceAll("</script", "<\\/script")}</script></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("「내 컴퓨터」의 폴더 목록과 붙이기 창 (실제 엔진, #8080)", () => {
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

  const on = async (engine: string, { ko = true, rows = [], motion = true, dark = false }: { ko?: boolean; rows?: Row[]; motion?: boolean; dark?: boolean }, run: (page: Page) => Promise<void>) => {
    const context = await browsers.get(engine)!.newContext({ viewport: { width: 1180, height: 800 }, reducedMotion: motion ? "no-preference" : "reduce", colorScheme: dark ? "dark" : "light" });
    const page = await context.newPage();
    await page.addInitScript(({ world, key }) => {
      Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
      Object.assign(window, { world });
      const facts = world.recent.map((path) => ({ path, name: path.split("/").at(-1), repo: "ready" }));
      window.localStorage.setItem(key, JSON.stringify({ choice: { kind: "home" }, recent: facts }));
    }, { world: { ko, rows, recent: [APP, API] } satisfies World, key: START_STORAGE_KEY });
    await page.route(`${ORIGIN}**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(ORIGIN);
    await page.getByTestId("attach-add").waitFor();
    await run(page);
    await context.close();
  };
  const focused = (page: Page) => page.evaluate(() => { const at = document.activeElement; return at === null || at === document.body ? "초점 없음" : at.getAttribute("data-testid") ?? at.textContent; });

  const WAYS: Record<string, (page: Page) => Promise<void>> = {
    "마우스": async (page) => {
      await page.getByTestId("attach-add").click();
      await page.getByRole("menuitem", { name: "morning-app" }).click();
    },
    "글쇠": async (page) => {
      await page.getByTestId("attach-add").focus();
      await page.keyboard.press("Enter");
      await page.getByRole("menuitem", { name: "morning-app" }).waitFor();
      await waitForFocusSettle(page);
      await page.keyboard.press("Home");
      await expect.poll(() => focused(page)).toBe("morning-app");
      await page.keyboard.press("Enter");
    },
  };
  for (const engine of ENGINES) {
    it.each(Object.entries(WAYS).flatMap(([way, go]) => [true, false].map((motion) => ({ way, go, motion }))))(`${engine}: 최근 폴더를 고르면 바로 친 비밀번호가 들어가고 Enter로 붙는다 — $way, 움직임 $motion`, async ({ go, motion }) => {
      await on(engine, { motion }, async (page) => {
        await go(page);
        await page.getByTestId("attach-password").waitFor();
        // 메뉴가 다 닫힌 뒤에도 그 자리다.
        await page.getByRole("menu").waitFor({ state: "detached" });
        await waitForFocusSettle(page);
        expect(await focused(page)).toBe("attach-password");
        await page.keyboard.type(PASSWORD);
        await page.keyboard.press("Enter");
        await expect.poll(() => page.evaluate(() => (window as unknown as Probe).shell.ran), { timeout: 10_000 }).toEqual(["attach", "add"]);
      });
    }, 60_000);

    it.each([[true, "다시"], [false, "Try again"]] as const)(`${engine}: 「다시」는 보이는 글로 불리고, 연 창은 비밀번호 칸에서 시작한다 — 한국어 %s`, async (ko, name) => {
      await on(engine, { ko, rows: [{ folder: APP, state: "ended" }] }, async (page) => {
        await page.getByRole("button", { name }).click();
        await page.getByTestId("attach-password").waitFor();
        await waitForFocusSettle(page);
        expect(await focused(page)).toBe("attach-password");
      });
    }, 60_000);

    it(`${engine}: 글쇠로 누른 「다시」가 또 안 되면 초점이 그 단추로 돌아온다`, async () => {
      await on(engine, {}, async (page) => {
        await page.evaluate(() => { (window as unknown as Probe).shell.exits.add = 1; });
        await WAYS["마우스"]!(page);
        await page.getByTestId("attach-password").fill(PASSWORD);
        await page.keyboard.press("Enter");
        const again = page.getByRole("button", { name: "다시" });
        await again.waitFor();
        await page.getByTestId("attach-dialog").waitFor({ state: "detached" });
        await waitForFocusSettle(page);
        await again.focus();
        await page.keyboard.press("Enter");
        await expect.poll(() => page.evaluate(() => (window as unknown as Probe).shell.ran.length), { timeout: 10_000 }).toBe(3);
        await expect.poll(() => focused(page), { timeout: 5_000 }).toBe("다시");
      });
    }, 60_000);

    it(`${engine}: 글쇠로 처음 연 목록은 첫 최근 폴더에서 시작한다`, async () => {
      await on(engine, {}, async (page) => {
        await page.getByTestId("attach-add").focus();
        await page.keyboard.press("Enter");
        await page.getByRole("menuitem", { name: "morning-app" }).waitFor();
        await waitForFocusSettle(page);
        expect(await focused(page)).toBe("morning-app");
      });
    }, 60_000);

    it(`${engine}: 잠긴 폴더의 이름과 까닭이 잘리지도 흐려지지도 않는다`, async () => {
      // 이 프로젝트와 다른 프로젝트에 모두 붙은 폴더는 도구 표지까지 선다: 이름의 자리가 가장 좁다.
      const rows = [{ folder: APP }, { folder: APP, projectId: OTHER_PROJECT, tool: "codex" }, { folder: API, projectId: OTHER_PROJECT }];
      for (const ko of [true, false]) for (const dark of [false, true]) {
        await on(engine, { ko, rows, dark }, async (page) => {
          await page.getByTestId("attach-add").click();
          await page.getByRole("menuitem", { name: /^morning-api/ }).waitFor();
          await waitForFocusSettle(page);
          const seen = await page.getByRole("menuitem", { name: /^morning-/ }).evaluateAll((items) => {
            const muted = document.body.appendChild(document.createElement("i"));
            muted.className = "text-ink-muted";
            const wanted = getComputedStyle(muted).color;
            return items.map((item) => {
              const [name, why] = [...item.querySelectorAll<HTMLElement>("span")].filter((el) => el.childElementCount === 0 && el.textContent !== "") as [HTMLElement, HTMLElement];
              const clear = (el: HTMLElement) => {
                let opacity = 1;
                for (let at: Element | null = el; at !== null && item.contains(at); at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
                return opacity === 1 && getComputedStyle(el).color === wanted;
              };
              const whole = (el: HTMLElement) => el.scrollWidth <= el.clientWidth || getComputedStyle(el).display === "inline";
              const inside = (el: HTMLElement) => el.getBoundingClientRect().right <= item.getBoundingClientRect().right && el.getBoundingClientRect().bottom <= item.getBoundingClientRect().bottom;
              return { name: name.textContent, locked: item.hasAttribute("data-disabled"), marks: item.querySelectorAll('[role="img"]').length, whole: [name, why].every((el) => whole(el) && inside(el)), clear: [name, why].every(clear) };
            });
          });
          const read = { locked: true, whole: true, clear: true };
          expect(seen).toEqual([{ name: "morning-app", marks: 1, ...read }, { name: "morning-api", marks: 0, ...read }]);
        });
      }
    }, 90_000);
  }
});
