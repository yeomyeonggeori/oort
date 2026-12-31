// clients/web에서 PROJECT_SHOTS를 정하고 node gates/gate-project-list.mjs 로 실행해요.
// 실제 섹션, 업무 경로, 확인 창과 xterm을 쓰고, 기기 목록 · HTTP · PTY만 시험용으로 바꿔요.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";
import { createServer } from "vite";

const local = String.raw`
let rows = [];
export const installPanes = panes => { rows = panes; };
export const useLocalPanes = () => rows;
export const openLocalPane = () => {};
export const endLocalPane = async () => "running";
export const renameLocalPane = () => {};
export const placeLocalPane = () => {};
`;

const fixture = String.raw`
import "@/lib/coreHost";
import "@/design/tokens.css";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { Hash, Inbox, ListChecks, Puzzle, Sparkles, Users } from "lucide-react";
import { ShellNavProvider } from "@/app/shellNav";
import { SessionProvider } from "@/app/session";
import { ComettoMark } from "@/design/brand/ComettoMark";
import { SidebarRow, SidebarSection } from "@/features/sidebar/SidebarRow";
import { ProjectPanesProvider } from "@/features/projects/useProjectPanes";
import { ProjectSection } from "@/features/projects/ProjectSection";
import { ProjectPanesRoute } from "@/features/projects/ProjectPanesRoute";
import { installPanes } from "@/features/workbench/local/runningPanes";
import { localSessions } from "@/features/workbench/local/localSessions";
import { desktopPty } from "@/lib/tauri";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

const key = n => "00000000-0000-7000-8000-" + String(n).padStart(12, "0");
const workspaceId = key(1), me = key(2), home = key(3), ship = key(4), book = key(5);
const session = { workspaceId, session: { member: { id: me, workspaceId, kind: "human" } }, connStatus: "connected", realtime: null };
const empty = location.search.includes("empty");
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
const projects = empty ? [] : [{ id: home, name: "홈페이지" }, { id: ship, name: "배송 안내" }, { id: book, name: "가계부", personalOwnerId: me }];
const groups = empty ? [] : [
  { id: key(6), name: "가게", collapsed: false, position: 0, projectIds: [home, ship] },
  { id: key(7), name: "개인", collapsed: false, position: 1, projectIds: [book] },
];
const pane = (n, label, tool, projectId, away = false) => ({
  id: key(n), generation: key(n + 100), hostId: key(away ? 9 : 8), hostAlias: away ? "집 데스크탑" : "맥북",
  label, tool, projectId, state: "running", version: 1, startedAtMs: 1000 - n,
});
const pay = pane(10, "결제 안내 글 고치기", "claude_code", home);
const photo = pane(11, "첫 화면 사진 바꾸기", "codex", home, true);
const panes = empty ? [] : [pay, photo, pane(12, "미리보기 서버", "shell", home),
  pane(13, "배송 안내 두 줄로 줄이기", "codex", ship), pane(14, "12월 가계부 정리", "claude_code", book),
  pane(15, "포장 사진", "shell", null)];
installPanes(panes.filter(p => p.hostId === key(8)).map((p,i) => ({
  ...p, here: true, activity: ["needs_input", null, "working", "done", null][i],
})));
let online = true;
window.stops = [];
window.disconnectHost = () => {
  online = false;
  return client.invalidateQueries({ queryKey: ["settings", "work-hosts", workspaceId] });
};
const original = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input.url || input, location.href);
  const path = url.pathname;
  if (!path.startsWith("/v1/")) return original(input, init);
  if (path.endsWith("/projects")) return Response.json({ projects: url.searchParams.get("state") === "active" ? projects : [] });
  if (path.endsWith("/project-groups")) return Response.json({ groups });
  if (path.endsWith("/panes")) return Response.json({ panes });
  if (path.endsWith("/work-hosts")) return Response.json({ workHosts: [{ id: key(9), online }] });
  if (path.endsWith("/work-items")) return Response.json({ workItems: ["결제 안내 고치기", "첫 화면 새 사진", "메뉴판 순서"].map((title,i) =>
    ({ number: i+1, id: key(30+i), projectId: home, state: "open", title, assigneeMemberId: me, requestedByMemberId: me, onBehalfOfMemberId: me })),
    counts: { open: 3, done: 0 } });
  if (path.endsWith("/panes/" + photo.id + "/stop")) {
    window.stops.push(JSON.parse(init.body));
    photo.state = "stopping";
    photo.version++;
    return Response.json({ nonce: key(40), expiresInMs: 30000 });
  }
  return Response.json({}, { status: 404 });
};

const noop = async () => {};
Object.assign(desktopPty, {
  async spawn(_, output) {
    const text = ["❯ 결제가 실패했을 때 나오는 안내를 짧게 고쳐 줘", "", "안내 글 세 곳을 고쳤어요.", "",
      "이 명령을 실행할까요?", "npm test", "", "❯ 1. 네", "  2. 아니요"].join("\r\n");
    setTimeout(() => output(new TextEncoder().encode(text).buffer), 0);
    return 1;
  },
  write: noop, resize: noop, kill: noop, ack: noop, inFront: async () => false,
});

function Shell() {
  const { search } = useLocation();
  const narrow = innerWidth < 600;
  const [drawer, set] = useState(narrow);
  useEffect(() => { if (search) set(false); }, [search]);
  const nav = { isMobile: narrow, drawerOpen: drawer, openDrawer: () => set(true), closeDrawer: () => set(false) };
  return <ShellNavProvider value={nav}><ProjectPanesProvider>
    <div className="app-shell canvas-gradient">
      <aside className="sidebar-drawer flex h-full" data-open={drawer ? "" : undefined}>
        <div className="sidebar-list flex h-full w-full min-w-0 flex-col">
          <div className="sidebar-ws"><span className="sidebar-ws-logo"><ComettoMark className="size-full object-cover" /></span>
            <span className="sidebar-ws-name">아침상자</span></div>
          <div className="sidebar-list-root">
            <ul className="sidebar-list-head">{[[Inbox,"인박스"],[ListChecks,"업무"],[Sparkles,"AI"],[Puzzle,"플러그인"],[Users,"멤버"]].map(([Icon,label],i) =>
              <SidebarRow key={label} label={label} icon={<Icon />} to={"/item/" + i} />)}</ul>
            <div className="sidebar-list-body overflow-y-auto"><nav>
              <ProjectSection />
              <SidebarSection title="채널" sectionId="channels" collapsed={false} onCollapsedChange={() => {}}>
                <SidebarRow label="배송" icon={<Hash />} to="/" />
                <SidebarRow label="출근" icon={<Hash />} to="/other" />
              </SidebarSection>
            </nav></div>
          </div>
        </div>
      </aside>
      <main className="app-pane flex min-h-0 min-w-0 flex-col">
        <Routes>
          <Route path="/work" element={<ProjectPanesRoute />} />
          <Route path="/" element={<header className="work-head-row"><Hash />배송</header>} />
        </Routes>
      </main>
    </div>
  </ProjectPanesProvider></ShellNavProvider>;
}

async function start() {
  if (!empty) await localSessions().ensure(pay.id, 80, 28);
  const locale = await koreanLocale();
  createRoot(document.getElementById("root")).render(
    <LocaleProvider locale={locale}><QueryClientProvider client={client}><MemoryRouter>
      <SessionProvider value={session}><Shell /></SessionProvider>
    </MemoryRouter></QueryClientProvider></LocaleProvider>
  );
}
void start();
`;

assert(!process.env.CODEX_SANDBOX, "브라우저는 격리 밖에서 실행해요.");
assert(process.env.PROJECT_SHOTS, "PROJECT_SHOTS에 캡처를 둘 폴더를 지정해요.");
const output = resolve(process.env.PROJECT_SHOTS);
await mkdir(output, { recursive: true });
const entry = "/project-list-scene.tsx";
const scene = resolve("src/project-list-scene.tsx");
const stub = resolve("src/features/workbench/local/runningPanes.ts");
const server = await createServer({
  server: { host: "127.0.0.1", port: 0, hmr: false, open: false },
  plugins: [{
    name: "project-list-fixture", enforce: "pre",
    resolveId(id) { if (id === entry) return scene; },
    load(id) { if (id === scene) return fixture; if (id === stub) return local; },
  }],
});
try {
  await server.listen();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const colorScheme of ["light", "dark"]) for (const width of [1280, 900, 402]) {
        const page = await browser.newPage({ locale: "ko-KR", viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.clock.install();
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== origin || url.pathname.startsWith("/v1/")) return route.abort();
          if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body:
            '<!doctype html><html lang="ko" data-theme="' + colorScheme + '"><body><div id="root"></div><script type="module" src="' + entry + '"></script></body></html>' });
          return route.continue();
        });
        const snap = async (name) => {
          await page.mouse.move(width - 2, 2);
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          });
          const spill = await page.evaluate(() => [...document.querySelectorAll("html, main, .sidebar-list, .pane-link, [role=alertdialog], [role=dialog]")]
            .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.tagName + "." + el.className));
          assert.deepEqual(spill, [], name);
          assert.deepEqual(errors, []);
          await page.screenshot({ path: join(output, [engine.name(), colorScheme, width, name].join("-") + ".png") });
        };
        const byId = (id) => page.getByTestId(id);
        const main = page.locator("main");
        await page.goto(origin);
        await page.locator(".sidebar-list").getByText("홈페이지", { exact: true }).waitFor({ timeout: 60000 });
        await snap("list");
        await byId("pane-add").click();
        await page.getByRole("menuitem", { name: /가게.*묶음 고치기/ }).click();
        await byId("pane-group-dialog").waitFor();
        await snap("edit-group");
        await page.getByRole("button", { name: "취소", exact: true }).click();
        await page.locator(".sidebar-list").getByText("홈페이지", { exact: true }).click();
        await byId("pane-overview").getByText("업무", { exact: true }).waitFor();
        await snap("project");
        await main.getByText("결제 안내 글 고치기", { exact: true }).click();
        await page.locator(".xterm-screen").waitFor();
        await snap("local");
        await main.getByText("홈페이지", { exact: true }).click();
        await main.getByText("첫 화면 사진 바꾸기", { exact: true }).click();
        await main.getByText("집 데스크탑에서 열려 있어요.").waitFor();
        assert.equal(await main.locator(".xterm").count(), 0);
        await snap("remote");
        await byId("pane-stop").click();
        await page.locator('[data-testid="pane-confirm-confirm"][data-armed="true"]').waitFor();
        assert.equal(await byId("pane-confirm").getByRole("button").count(), 2);
        await snap("confirm");
        await byId("pane-confirm-cancel").click();
        assert.equal(await page.evaluate(() => window.stops.length), 0);
        await byId("pane-stop").click();
        await page.locator('[data-testid="pane-confirm-confirm"][data-armed="true"]').click();
        await main.getByText("끄는 중").waitFor();
        assert.deepEqual(await page.evaluate(() => window.stops.map(s => Object.keys(s).sort())), [["clientRequestId", "generation"]]);
        await snap("stopping");
        await page.clock.fastForward(30100);
        await main.getByText("끝났는지 확인하고 있어요").waitFor();
        await snap("checking");
        await page.reload();
        await page.locator(".sidebar-list").getByText("홈페이지", { exact: true }).click();
        await main.getByText("첫 화면 사진 바꾸기").click();
        await page.evaluate(() => window.disconnectHost());
        await main.getByText("다시 연결").waitFor();
        assert.equal(await byId("pane-stop").count(), 0);
        await snap("offline");
        await page.goto(origin + "/?empty");
        await page.getByText("프로젝트가 없어요.").waitFor();
        await snap("empty");
        await page.close();
      }
    } finally { await browser.close(); }
  }
} finally { await server.close(); }
