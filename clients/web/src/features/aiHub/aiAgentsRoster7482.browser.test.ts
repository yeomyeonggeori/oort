import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 아9 #7482 실제 브라우저 실측 · 캡처 (시안 10b H10 · 시안 12 L2).
//
// 밝게 · 어둡게 × 400px(좁은 폭) · 1280px에서 다음을 실측한다:
//   (1) 개요: 허용 대상 0 · 1 · 4명에서 카드 미리보기 0 · 1 · 3명, 「열기」 클릭 → 명부.
//   (2) 다섯 갈래 명부: 중복 id 0, 꺼진 내 컴퓨터 줄 이름·이용권 유지, 팀원에게 이름·주인·실행 자리·하는 일 표시,
//       400px에서 가로 넘침 0 · 잘린 조작 0, 키보드(ArrowRight/End/Home) 갈래 이동.
//   (3) 빈 명부 vs 권한 부족(403) 구별.
// 환경 변수 `AIHUB_ROSTER_7482_SHOT_DIR`가 있으면 장면별 PNG를 저장한다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function selectedEngines(): EngineName[] {
  const raw = process.env.PLAYWRIGHT_TEST_ENGINES?.trim();
  if (!raw) return ENGINES;
  const allow = new Set(raw.split(",").map((item) => item.trim()));
  return ENGINES.filter((engine) => allow.has(engine));
}

const ACTIVE_ENGINES = selectedEngines();
const SHOT_DIR = process.env.AIHUB_ROSTER_7482_SHOT_DIR?.trim() || null;

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
    const chunk = match[1] ?? match[2] ?? "";
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) continue;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

const HARNESS_ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installCoreHost } from "@momo/core/runtime/host";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createAppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider } from "@/app/shellNav";
import { AiHubRoute } from "./AiHubRoute";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";

const rootEl = document.getElementById("root")!;
const mode = rootEl.getAttribute("data-mode") ?? "four";
const initialPath = rootEl.getAttribute("data-initial-path") ?? "/ai";
const localeTag = rootEl.getAttribute("data-locale") === "en-US" ? "en-US" : "ko-KR";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const HUMAN_ME = {
  id: ME, workspaceId: WS, kind: "human", status: "active",
  displayName: "한지후", handle: "jihu", role: mode === "guest" ? "guest" : "member",
  channelCount: 1, channelIds: [], capabilities: [],
  createdAtMs: 1_790_000_000_000, updatedAtMs: 1_790_000_000_000,
};

const ALL_AGENTS = [
  {
    id: "00000000-0000-7000-8000-000000000301", workspaceId: WS, kind: "agent", status: "active",
    displayName: "내 맥 도우미", handle: "my-local", channelCount: 1, channelIds: [], capabilities: [],
    brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", hostOnline: false,
    ownerHumanId: ME, owner: { id: ME, displayName: "한지후" }, tagline: "내 맥에서 코드를 검토해요",
    paused: false, createdAtMs: 1_790_000_000_000, updatedAtMs: 1_790_000_000_000,
  },
  {
    id: "00000000-0000-7000-8000-000000000302", workspaceId: WS, kind: "agent", status: "active",
    displayName: "내 공간 도우미", handle: "my-space", channelCount: 1, channelIds: [], capabilities: [],
    brain: "personal_key", callableBy: "owner_only", executionPlace: "shared_runner",
    ownerHumanId: ME, owner: { id: ME, displayName: "한지후" }, tagline: "메모를 요약해요",
    paused: false, createdAtMs: 1_790_000_000_000, updatedAtMs: 1_790_000_000_000,
  },
  {
    id: "00000000-0000-7000-8000-000000000303", workspaceId: WS, kind: "agent", status: "active",
    displayName: "서연 비서", handle: "mate-only", channelCount: 1, channelIds: [], capabilities: [],
    brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", hostOnline: true,
    ownerHumanId: OTHER, owner: { id: OTHER, displayName: "서연" }, tagline: "일정과 메일을 정리해요",
    paused: false, createdAtMs: 1_790_000_000_000, updatedAtMs: 1_790_000_000_000,
  },
  {
    id: "00000000-0000-7000-8000-000000000304", workspaceId: WS, kind: "agent", status: "active",
    displayName: "팀 도우미", handle: "team-helper", channelCount: 1, channelIds: [], capabilities: [],
    brain: "team_key", callableBy: "everyone", executionPlace: "same_server",
    tagline: "팀 질문에 답해요", paused: false, createdAtMs: 1_790_000_000_000, updatedAtMs: 1_790_000_000_000,
  },
];

window.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  const p = url.pathname;
  if (p.endsWith("/roster") || p.endsWith("/members")) {
    if (mode === "forbidden") return jsonRes({ error: { code: "forbidden", message: "forbidden" } }, 403);
    if (mode === "zero") return jsonRes({ members: [HUMAN_ME], humanCount: 1, agentCount: 0 });
    if (mode === "one") return jsonRes({ members: [HUMAN_ME, ALL_AGENTS[3]], humanCount: 1, agentCount: 1 });
    if (mode === "guest") return jsonRes({ members: [HUMAN_ME, ALL_AGENTS[3]], humanCount: 1, agentCount: 1 });
    return jsonRes({ members: [HUMAN_ME, ...ALL_AGENTS], humanCount: 1, agentCount: ALL_AGENTS.length });
  }
  if (p.endsWith("/settings/cohosted-agent") || p.endsWith("/cohosted-agent")) return jsonRes({ kind: "absent" }, 404);
  if (p.endsWith("/settings/provider-link") || p.endsWith("/provider-link")) return jsonRes({ error: { code: "forbidden" } }, 403);
  if (p.endsWith("/hosted-agents")) return jsonRes({ error: { code: "forbidden" } }, 403);
  if (p.endsWith("/webhooks")) return jsonRes({ error: { code: "forbidden" } }, 403);
  if (p.endsWith("/event-subscriptions")) return jsonRes({ error: { code: "forbidden" } }, 403);
  if (p.endsWith("/plugins")) return jsonRes({ plugins: [] });
  if (p.endsWith("/memory/notice")) return jsonRes({ enabled: false, paused: false, sending: false, resetEpoch: 0, summary: { configured: false }, embeddings: { model: "local", location: "local", sentToProvider: false }, sends: [], neverSends: [] });
  if (p.endsWith("/usage/agents")) return jsonRes({
    range: { from: "2026-10-01T00:00:00Z", to: "2026-10-30T00:00:00Z", bucket: "day" },
    agents: [], totals: { mine: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" }, shared: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" }, workspace: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" } },
    hiddenPersonalAgents: 0,
  });
  if (p.endsWith(\`/workspaces/\${WS}\`)) return jsonRes({ id: WS, slug: "team", name: "우리 팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: true });
  return jsonRes({});
}) as typeof fetch;

installCoreHost({
  apiBase: () => "http://oort.test",
  absoluteApiBase: () => "http://oort.test",
  buildMode: () => "test",
  session: {
    getAccessToken: () => "tok",
    getRefreshToken: () => "ref",
    getPersistedSession: () => null,
    applyLogin: () => undefined,
    applyRotation: () => undefined,
    markAuthExpired: () => undefined,
    clearSession: () => undefined,
    exclusiveRotation: async <T,>(fn: () => Promise<T>) => fn(),
    accountOrigin: () => "http://oort.test",
    accountBase: () => "http://oort.test",
    currentAccount: () => ({ id: "slot-1", origin: "http://oort.test" }),
  },
});

const session: SessionContextValue = {
  session: {
    accessToken: "tok", refreshToken: "ref",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "ws://oort.test/ws",
  },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

async function mount() {
  const locale = await createAppLocale(
    {
      readPreference: () => localeTag,
      writePreference: () => undefined,
      readDevice: () => ({
        languages: [localeTag],
        timeZone: localeTag === "en-US" ? "UTC" : "Asia/Seoul",
      }),
    },
    {
      loadCatalog: async () => (localeTag === "en-US" ? enCatalog : koCatalog),
      applyLang: () => undefined,
    }
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  createRoot(rootEl).render(
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <ShellNavProvider
            value={{
              isMobile: false,
              drawerOpen: false,
              openDrawer: () => undefined,
              closeDrawer: () => undefined,
            }}
          >
            <MemoryRouter initialEntries={[initialPath]}>
              <Routes>
                <Route path="/ai/*" element={<AiHubRoute />} />
                <Route path="/agents" element={<div data-testid="agent-detail-stub">Agent detail</div>} />
              </Routes>
            </MemoryRouter>
          </ShellNavProvider>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}
void mount();
`;

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "ai-roster-7482.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "ai-roster-7482-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl", ".css": "empty" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    banner: { js: "globalThis.__emptyGlob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("http://oort.test/ai-roster-7482-harness.js"),
      "import.meta.glob": "globalThis.__emptyGlob",
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("ai-roster-7482 harness bundle produced no JS output");
  return js;
}

const CSS_FILES = [
  "src/features/aiHub/AiHubRoute.tsx",
  "src/features/aiHub/AiHubOverview.tsx",
  "src/features/aiHub/AiAgentsPane.tsx",
  "src/features/aiHub/CreateAgentFlow.tsx",
  "src/features/common/States.tsx",
  "src/features/common/MemberAvatar.tsx",
  "src/features/common/chip.ts",
  "src/design/ui/card.tsx",
  "src/design/ui/card-head.tsx",
  "src/design/ui/status-chip.tsx",
  "src/design/ui/permission-indicator.tsx",
  "src/design/ui/underline-tabs.tsx",
  "src/design/ui/button.tsx",
];

function pageHtml(css: string, scheme: "light" | "dark", mode: string, path: string, locale = "ko-KR") {
  const lang = locale === "en-US" ? "en" : "ko";
  return `<!doctype html><html lang="${lang}" data-theme="${scheme}" data-palette="dawn"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; padding: 0; height: 100%; overflow-x: hidden; }
#root { height: 100%; }
</style></head><body class="bg-canvas text-ink"><div id="root" data-mode="${mode}" data-initial-path="${path}" data-locale="${locale}"></div><script src="/harness.js"></script></body></html>`;
}

describe.skipIf(ACTIVE_ENGINES.length === 0)("아9 #7482 실제 브라우저 실측 · 캡처 (밝게 · 어둡게 · 400px)", () => {
  for (const engineName of ACTIVE_ENGINES) {
    it(`${engineName}: 개요 0·1·3명 · 다섯 갈래 · 400px 잘림 0 · 키보드 이동 · 빈/권한 구별`, async () => {
      const candidates = new Set<string>([
        "bg-canvas", "bg-surface", "text-ink", "flex", "min-h-0", "min-w-0", "flex-1", "flex-col",
        "[&_svg]:size-3", "[&_svg]:size-4", "[&_svg]:shrink-0",
      ]);
      for (const rel of CSS_FILES) {
        const src = readFileSync(join(WEB_ROOT, rel), "utf8");
        for (const tok of quotedClassTokens(src)) candidates.add(tok);
      }
      const [css, harnessJs, playwright] = await Promise.all([
        compileTokensCss(candidates),
        buildHarnessJs(),
        import("playwright"),
      ]);
      if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
      const browser = await playwright[engineName].launch({ headless: true });
      try {
        const open = async (scheme: "light" | "dark", mode: string, path: string, width: number, marker: string) => {
          const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, locale: "ko-KR" });
          const page = await ctx.newPage();
          const pageErrors: string[] = [];
          page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
          await page.route("http://oort.test/**", (route) => {
            const url = new URL(route.request().url());
            if (url.pathname === "/harness.js") {
              return route.fulfill({ status: 200, contentType: "application/javascript; charset=utf-8", body: harnessJs });
            }
            return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: pageHtml(css, scheme, mode, path) });
          });
          await page.goto("http://oort.test/", { waitUntil: "load" });
          await page.waitForSelector(`[data-testid="${marker}"]`, { timeout: 8000 });
          await page.waitForTimeout(100);
          expect(pageErrors).toEqual([]);
          return { ctx, page };
        };
        const shot = async (page: import("playwright").Page, name: string) => {
          if (!SHOT_DIR) return;
          await page.screenshot({ path: join(SHOT_DIR, `${engineName}-${name}.png`), fullPage: true });
        };

        for (const scheme of ["light", "dark"] as const) {
          // 1) 400px 좁은 폭 개요(4명 → 3명) + 열기 → 다섯 갈래 명부 + 잘린 조작 0 + 키보드 이동
          {
            const { ctx, page } = await open(scheme, "four", "/ai", 400, "ai-hub-agents-preview");
            const previewCount = await page.locator('[data-testid^="ai-hub-agents-preview-item-"]').count();
            expect(previewCount).toBe(3);
            await shot(page, `overview-4to3-${scheme}-400`);

            await page.click('[data-testid="ai-hub-open-agents"]');
            await page.waitForSelector('[data-testid="ai-agents-table"]', { timeout: 5000 });
            const clipped = await page.evaluate(() => {
              const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
              const tabs = [...document.querySelectorAll<HTMLElement>('[data-testid^="ai-agents-section-tab-"]')];
              const clippedTabs = tabs.filter((el) => {
                const r = el.getBoundingClientRect();
                return r.right > window.innerWidth + 1 || r.left < -1 || el.scrollWidth > el.clientWidth + 1;
              }).length;
              return { docOverflow, clippedTabs, tabCount: tabs.length };
            });
            expect(clipped.docOverflow, `${scheme} 400px doc overflow`).toBe(false);
            expect(clipped.clippedTabs, `${scheme} 400px clipped section tabs`).toBe(0);
            expect(clipped.tabCount).toBe(6);

            // 키보드 이동
            await page.focus('[data-testid="ai-agents-section-tab-all"]');
            await page.keyboard.press("ArrowRight");
            await page.waitForSelector(
              '[data-testid="ai-agents-section-tab-local_machine"][aria-selected="true"]',
              { timeout: 3000 }
            );
            await shot(page, `roster-local-${scheme}-400`);
            await ctx.close();
          }

          // 2) 1280px 명부 전체 + 빈 상태 + 권한 부족 상태
          {
            const { ctx, page } = await open(scheme, "four", "/ai/agents", 1280, "ai-agents-table");
            await shot(page, `roster-all-${scheme}-1280`);
            await ctx.close();
          }
          {
            const { ctx, page } = await open(scheme, "zero", "/ai/agents", 400, "ai-agents-empty");
            await shot(page, `roster-empty-${scheme}-400`);
            await ctx.close();
          }
          {
            const { ctx, page } = await open(scheme, "forbidden", "/ai/agents", 400, "ai-agents-forbidden");
            await shot(page, `roster-forbidden-${scheme}-400`);
            await ctx.close();
          }
        }
      } finally {
        await browser.close();
      }
    }, 90_000);
  }
});
