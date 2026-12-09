import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// AI 화면 뼈대 실제 브라우저 실측 시험 (시안 10 H1, ADR-0198 증보 3 · ADR-0203 증보, #6554).
//
// 실제 제품 `AiHubRoute` · `UnderlineTabs` · `CohostedAgentCard` · `AiHubOverview`와
// `tokens.css` 컴파일 결과를 esbuild로 묶어 실제 브라우저 엔진에 올리고, 가짜 서버 답
// (운영자 200 / 비운영자 403)과 실제 탭 클릭 · 실제 뷰포트 폭(900 · 600 · 1280 · 1440)으로
// 아래를 직접 잰다:
//   (1) 운영자 가짜 서버 답: 「같은 서버의 Hermes」 카드 수 개요 1 · 모델과 키 1 · 에이전트 0 ·
//       외부 연결 0 · 내 도구 0 (두 곳으로 좁히는 분기를 지우면 빨개진다).
//   (2) 비운영자 멤버 가짜 서버 답(403): 다섯 구획 모두 Hermes 카드 0.
//   (3) 창 900(본문 580 안팎)에서 탭 5개가 1줄 · 줄바꿈 0 · 높이 36 · 좌우 안쪽 12 ·
//       밑줄 2/0 · 글자 굵기 600/500 · 알약 0개 · 「내 도구」 줄 끝 구분선 뒤 + 아이콘.
//   (4) 창 600에서 문서 전체 가로 넘침 0 · 탭 줄만 가로 스크롤(`data-scroll-x` · `data-fade="end"` ·
//       끝 갈매기 보임).
//   (5) 창 1280 · 1440 × 밝게 · 어둡게에서 같은 기하와 문서 넘침 0 유지.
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
import { createAppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider } from "@/app/shellNav";
import { AiHubRoute } from "./AiHubRoute";

const WS = "00000000-0000-7000-8000-000000000001";
const OPERATOR_ID = "00000000-0000-7000-8000-000000000101";
const MEMBER_ID = "00000000-0000-7000-8000-000000000102";
const AGENT_ID = "00000000-0000-7000-8000-000000000301";
const HERMES_ID = "00000000-0000-7000-8000-000000000302";

const rootEl = document.getElementById("root")!;
const role = rootEl.getAttribute("data-role") === "member" ? "member" : "operator";
const initialPath = rootEl.getAttribute("data-initial-path") ?? "/ai";
const isOperator = role === "operator";
const selfId = isOperator ? OPERATOR_ID : MEMBER_ID;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const forbiddenRes = () =>
  jsonRes({ error: { code: "forbidden", message: "operator required" } }, 403);

const MEMBERS = [
  {
    id: OPERATOR_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "워크스페이스 운영자",
    handle: "operator",
    role: "owner",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
  {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "일반 팀원",
    handle: "teammate",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
  {
    id: AGENT_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "팀 도우미",
    handle: "helper",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
];

window.fetch = async (input: RequestInfo | URL) => {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const pathname = new URL(rawUrl, "http://oort.test").pathname;

  if (pathname.endsWith("/cohosted-agent")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({
      schema: "momo.cohosted_agent.status.v0",
      declaration: "ready",
      endpointLabel: "http://hermes.internal:8642/v1",
      toolsLockAttested: true,
      connectable: false,
      connectedAgentId: HERMES_ID,
      environment: { platform: "railway", loginRelay: "off" },
    });
  }
  if (pathname.includes("/cohosted-agent/models") || pathname.includes("/model-login")) {
    return forbiddenRes();
  }
  if (pathname.endsWith("/provider/link")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({
      schema: "momo.provider_link.v0",
      configured: true,
      source: "database",
      mode: "external-hermes",
      baseUrl: "https://api.anthropic.com/v1",
      endpointLabel: "https://api.anthropic.com/v1",
      bearerConfigured: true,
      bearerLast4: "7c1e",
      availability: "live",
      keyConfigured: true,
      updatedAtMs: 1_790_000_000_000,
      diagnostics: [],
      credentialKind: "bearer",
    });
  }
  if (pathname.endsWith("/provider/link/chain")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({ schema: "momo.provider_link_chain.v0", entries: [] });
  }
  if (pathname.endsWith("/provider/default-ai")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({
      schema: "momo.default_ai.v0",
      teamAgent: null,
      summary: null,
      guardrail: null,
    });
  }
  if (pathname.endsWith("/members")) {
    return jsonRes({ members: MEMBERS });
  }
  if (pathname.endsWith("/channels")) {
    return jsonRes({ channels: [] });
  }
  if (pathname.endsWith("/hosted-agents")) {
    return isOperator ? jsonRes({ connections: [] }) : forbiddenRes();
  }
  if (pathname.endsWith("/webhooks")) {
    return isOperator ? jsonRes({ webhooks: [] }) : forbiddenRes();
  }
  if (pathname.endsWith("/event-subscriptions")) {
    return isOperator ? jsonRes({ eventSubscriptions: [] }) : forbiddenRes();
  }
  if (pathname.endsWith("/plugins")) {
    return jsonRes({ plugins: [] });
  }
  if (pathname.endsWith("/work-hosts")) {
    return jsonRes({ hosts: [] });
  }
  if (pathname.includes("/personal-keys")) {
    return isOperator ? jsonRes({ keys: [] }) : forbiddenRes();
  }
  if (pathname.includes("/team-ai/limits") || pathname.includes("/team-ai/helper")) {
    return jsonRes({}, 404);
  }
  return jsonRes({});
};

const sessionMember = {
  id: selfId,
  workspaceId: WS,
  kind: "human" as const,
  displayName: isOperator ? "워크스페이스 운영자" : "일반 팀원",
  handle: isOperator ? "operator" : "teammate",
};

installCoreHost({
  apiBase: () => "http://oort.test",
  absoluteApiBase: () => "http://oort.test",
  buildMode: () => "test",
  session: {
    getAccessToken: () => "access-token",
    getRefreshToken: () => "refresh-token",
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

const sessionValue: SessionContextValue = {
  session: {
    accessToken: "access-token",
    refreshToken: "refresh-token",
    member: sessionMember,
    realtimeWebSocketUrl: "wss://oort.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

async function mount() {
  const ko = await createAppLocale(
    {
      readPreference: () => "ko-KR",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
    },
    { loadCatalog: async () => koCatalog, applyLang: () => undefined }
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  createRoot(rootEl).render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={queryClient}>
        <SessionProvider value={sessionValue}>
          <ShellNavProvider
            value={{
              isMobile: false,
              drawerOpen: false,
              openDrawer: () => undefined,
              closeDrawer: () => undefined,
            }}
          >
            <MemoryRouter initialEntries={[initialPath]}>
              <div className="app-shell">
                <aside className="sidebar-pane" aria-label="사이드바 견본">
                  <div className="sidebar-rail" />
                  <div className="sidebar-list-stub" />
                </aside>
                <main className="app-pane flex min-h-0 min-w-0 flex-col">
                  <div className="route-region flex min-h-0 flex-1">
                    <Routes>
                      <Route path="ai/*" element={<AiHubRoute />} />
                    </Routes>
                  </div>
                </main>
              </div>
            </MemoryRouter>
          </ShellNavProvider>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
  (window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted = true;
}

mount().catch((err) => {
  (window as unknown as { __aiHubError?: string }).__aiHubError = String(err instanceof Error ? err.stack ?? err.message : err);
});
`;

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "ai-hub-route.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "ai-hub-route-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl", ".css": "empty" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    banner: { js: "globalThis.__emptyGlob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("http://oort.test/ai-hub-route-harness.js"),
      "import.meta.glob": "globalThis.__emptyGlob",
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("ai-hub-route harness bundle produced no JS output");
  return js;
}

function shellPageHtml(
  css: string,
  scheme: "light" | "dark",
  role: "operator" | "member",
  initialPath: string
): string {
  return `<!doctype html><html lang="ko" data-theme="${scheme}" data-palette="dawn"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; padding: 0; height: 100%; overflow-x: hidden; }
#root { height: 100%; }
.app-shell { display: grid; height: 100%; grid-template-columns: 1fr; }
.sidebar-pane { display: none; }
@media (width >= 600px) {
  .app-shell {
    grid-template-columns: min(324px, calc(100vw - 306px)) minmax(0, 1fr);
    padding: 8px 8px 8px 0;
    box-sizing: border-box;
    background: var(--canvas);
  }
  .sidebar-pane {
    display: flex;
    min-width: 0;
  }
}
</style></head><body class="bg-canvas text-ink"><div id="root" data-role="${role}" data-initial-path="${initialPath}"></div><script src="/harness.js"></script></body></html>`;
}

function isTransparent(color: string): boolean {
  if (color === "transparent") return true;
  const nums = (color.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  return nums.length >= 4 && nums[3] === 0;
}

const CSS_FILES = [
  "src/app/SidebarDrawerToggle.tsx",
  "src/features/aiHub/AiHubRoute.tsx",
  "src/features/aiHub/AiHubOverview.tsx",
  "src/features/aiHub/AiTeamKeysPane.tsx",
  "src/features/aiHub/AiAgentsPane.tsx",
  "src/features/aiHub/AiExternalPane.tsx",
  "src/features/aiHub/tools/MyToolsPane.tsx",
  "src/features/aiHub/tools/HarnessCard.tsx",
  "src/features/aiHub/tools/InstallOnlyToolCard.tsx",
  "src/features/settings/CohostedAgentCard.tsx",
  "src/features/settings/CohostedModelSection.tsx",
  "src/features/settings/aiAccountsParts.tsx",
  "src/features/common/States.tsx",
  "src/features/common/MemberAvatar.tsx",
  "src/features/common/chip.ts",
  "src/design/ui/card.tsx",
  "src/design/ui/card-head.tsx",
  "src/design/ui/status-chip.tsx",
  "src/design/ui/permission-indicator.tsx",
  "src/design/ui/listbox-select.tsx",
  "src/design/ui/underline-tabs.tsx",
  "src/design/ui/button.tsx",
];

describe.skipIf(ACTIVE_ENGINES.length === 0)(
  "AI 화면 뼈대 실제 브라우저 실측 (시안 10 H1, #6554)",
  () => {
    for (const engineName of ACTIVE_ENGINES) {
      it(
        `${engineName}: 운영자/멤버 구획별 Hermes 카드 수, 900 1줄 기하, 600 가로 스크롤 · 넘침 0`,
        async () => {
          const candidates = new Set<string>([
            "bg-canvas",
            "bg-surface",
            "text-ink",
            "app-pane",
            "route-region",
            "flex",
            "min-h-0",
            "min-w-0",
            "flex-1",
            "flex-col",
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

          const browser = await playwright[engineName].launch({ headless: true });
          try {
            // (1) 운영자: 900 창에서 5구획 클릭 순회하며 카드 수(1 · 0 · 1 · 0 · 0)와 탭 기하 확인
            for (const scheme of ["light", "dark"] as const) {
              const ctx = await browser.newContext({
                viewport: { width: 900, height: 760 },
                colorScheme: scheme,
                locale: "ko-KR",
              });
              const page = await ctx.newPage();
              const pageErrors: string[] = [];
              page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
              page.on("console", (msg) => {
                if (msg.type() === "error") pageErrors.push(`console.error: ${msg.text()}`);
              });
              await page.route("http://oort.test/**", (route) => {
                const url = new URL(route.request().url());
                if (url.pathname === "/harness.js") {
                  return route.fulfill({
                    status: 200,
                    contentType: "application/javascript; charset=utf-8",
                    body: harnessJs,
                  });
                }
                return route.fulfill({
                  status: 200,
                  contentType: "text/html; charset=utf-8",
                  body: shellPageHtml(css, scheme, "operator", "/ai"),
                });
              });
              await page.goto("http://oort.test/", { waitUntil: "load" });
              await page.waitForFunction(
                () =>
                  Boolean(
                    (window as unknown as { __aiHubMounted?: boolean; __aiHubError?: string }).__aiHubMounted ||
                      (window as unknown as { __aiHubError?: string }).__aiHubError
                  ),
                undefined,
                { timeout: 5_000 }
              ).catch(() => undefined);
              const mountErr = await page.evaluate(
                () => (window as unknown as { __aiHubError?: string }).__aiHubError ?? null
              );
              expect({ mountErr, pageErrors }, `${scheme} boot`).toEqual({ mountErr: null, pageErrors: [] });
              await page.waitForSelector('[data-testid="ai-cohosted"]', { timeout: 5000 });

              const nineHundred = await page.evaluate(() => {
                const navs = [...document.querySelectorAll("nav")];
                const strip = document.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                const tabs = [...document.querySelectorAll<HTMLAnchorElement>('[data-testid="ai-hub-tabs"] a[data-underline-tab]')];
                const pane = document.querySelector<HTMLElement>(".app-pane")!;
                const divider = document.querySelector<HTMLElement>("[data-underline-tab-divider]");
                const trailing = document.querySelector<HTMLAnchorElement>('a[data-underline-tab-role="trailing"]');
                const trailingIcon = trailing?.querySelector("svg")?.getBoundingClientRect() ?? null;
                return {
                  navCount: navs.length,
                  paneWidth: Math.round(pane.getBoundingClientRect().width),
                  docScrollWidth: document.documentElement.scrollWidth,
                  innerWidth: window.innerWidth,
                  stripClientWidth: strip.clientWidth,
                  stripScrollWidth: strip.scrollWidth,
                  stripHasScrollX: strip.hasAttribute("data-scroll-x"),
                  stripFade: strip.getAttribute("data-fade"),
                  overflowChevrons: document.querySelectorAll("[data-underline-tab-overflow]").length,
                  hasDivider: divider !== null,
                  trailingId: trailing?.getAttribute("data-underline-tab") ?? null,
                  trailingIconSize: trailingIcon ? [Math.round(trailingIcon.width), Math.round(trailingIcon.height)] : null,
                  tabs: tabs.map((tab) => {
                    const rect = tab.getBoundingClientRect();
                    const cs = getComputedStyle(tab);
                    return {
                      id: tab.getAttribute("data-underline-tab"),
                      text: tab.textContent?.trim() ?? "",
                      current: tab.getAttribute("aria-current"),
                      top: Math.round(rect.top),
                      height: Math.round(rect.height),
                      paddingLeft: cs.paddingLeft,
                      paddingRight: cs.paddingRight,
                      borderBottomWidth: cs.borderBottomWidth,
                      fontWeight: cs.fontWeight,
                      borderRadius: cs.borderRadius,
                      backgroundColor: cs.backgroundColor,
                    };
                  }),
                };
              });

              expect(nineHundred.navCount, `${scheme}@900 navCount`).toBe(1);
              expect(nineHundred.tabs, `${scheme}@900 tabCount`).toHaveLength(5);
              expect(nineHundred.tabs.map((t) => t.text), `${scheme}@900 labels`).toEqual([
                "개요",
                "에이전트",
                "모델과 키",
                "외부 연결",
                "내 도구",
              ]);
              expect(nineHundred.tabs.filter((t) => t.text === "에이전트")).toHaveLength(1);
              // 창 900 본문 580 안팎에서 1줄 (줄바꿈 0, 가로 넘침 0)
              expect(nineHundred.paneWidth).toBeGreaterThanOrEqual(550);
              expect(nineHundred.paneWidth).toBeLessThanOrEqual(590);
              expect(nineHundred.docScrollWidth).toBeLessThanOrEqual(nineHundred.innerWidth);
              expect(nineHundred.stripScrollWidth).toBeLessThanOrEqual(nineHundred.stripClientWidth + 1);
              expect(nineHundred.overflowChevrons).toBe(0);
              const tops = new Set(nineHundred.tabs.map((t) => t.top));
              expect(tops.size, `${scheme}@900 single row`).toBe(1);
              // 계산된 값: 높이 36, 좌우 안쪽 12, 고른 탭 밑줄 2/굵기 600, 안 고른 탭 밑줄 0/굵기 500, 알약 0개
              for (const tab of nineHundred.tabs) {
                expect(tab.height, `${scheme} ${tab.id} height`).toBe(36);
                expect(tab.paddingLeft, `${scheme} ${tab.id} pl`).toBe("12px");
                expect(tab.paddingRight, `${scheme} ${tab.id} pr`).toBe("12px");
                expect(tab.borderRadius, `${scheme} ${tab.id} radius`).toBe("0px");
                expect(isTransparent(tab.backgroundColor), `${scheme} ${tab.id} bg`).toBe(true);
                if (tab.current === "page") {
                  expect(tab.borderBottomWidth, `${scheme} ${tab.id} active border`).toBe("2px");
                  expect(tab.fontWeight, `${scheme} ${tab.id} active weight`).toBe("600");
                } else {
                  expect(tab.borderBottomWidth, `${scheme} ${tab.id} inactive border`).toBe("0px");
                  expect(tab.fontWeight, `${scheme} ${tab.id} inactive weight`).toBe("500");
                }
              }
              expect(nineHundred.hasDivider).toBe(true);
              expect(nineHundred.trailingId).toBe("accounts");
              expect(nineHundred.trailingIconSize).toEqual([16, 16]);

              // 5개 탭을 실제 클릭하며 운영자 Hermes 카드 수 측정 (개요 1 · 에이전트 0 · 모델과 키 1 · 외부 연결 0 · 내 도구 0)
              if (scheme === "light") {
                const countsByTab: Record<string, number> = {};
                const steps: Array<[string, string, number]> = [
                  ["overview", "ai-hub-overview", 1],
                  ["agents", "ai-hub-pane-agents", 0],
                  ["teamKeys", "ai-hub-pane-teamKeys", 1],
                  ["external", "ai-hub-pane-external", 0],
                  ["accounts", "ai-hub-pane-accounts", 0],
                ];
                for (const [tabId, markerTestId, expectedCards] of steps) {
                  await page.click(`[data-testid="ai-hub-tab-${tabId}"]`);
                  await page.waitForSelector(`[data-testid="${markerTestId}"]`, { timeout: 5000 });
                  if (expectedCards === 1) {
                    await page.waitForSelector('[data-testid="ai-cohosted"]', { timeout: 5000 });
                  } else {
                    await page.waitForTimeout(80);
                  }
                  const count = await page.locator('[data-testid="ai-cohosted"]').count();
                  countsByTab[tabId] = count;
                }
                expect(countsByTab).toEqual({
                  overview: 1,
                  agents: 0,
                  teamKeys: 1,
                  external: 0,
                  accounts: 0,
                });
                // 「모델과 키」 탭 안 카드 제목은 여전히 「팀 AI 키」
                await page.click('[data-testid="ai-hub-tab-teamKeys"]');
                await page.waitForSelector('[data-testid="ai-hub-pane-teamKeys"] h2', { timeout: 5000 });
                expect(await page.textContent('[data-testid="ai-hub-tab-teamKeys"]')).toBe("모델과 키");
                expect(await page.textContent('[data-testid="ai-hub-pane-teamKeys"] h2')).toBe("팀 AI 키");
              }

              // 창 600: 문서 전체 가로 넘침 0, 탭 줄만 가로로 밀림
              await page.setViewportSize({ width: 600, height: 760 });
              await page.waitForTimeout(80);
              const sixHundred = await page.evaluate(() => {
                const strip = document.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                const endChevron = document.querySelector<HTMLElement>('[data-underline-tab-overflow="end"]');
                return {
                  docScrollWidth: document.documentElement.scrollWidth,
                  innerWidth: window.innerWidth,
                  stripClientWidth: strip.clientWidth,
                  stripScrollWidth: strip.scrollWidth,
                  stripHasScrollX: strip.hasAttribute("data-scroll-x"),
                  stripFade: strip.getAttribute("data-fade"),
                  hasEndChevron: endChevron !== null,
                };
              });
              expect(sixHundred.docScrollWidth, `${scheme}@600 docOverflow`).toBeLessThanOrEqual(sixHundred.innerWidth);
              expect(sixHundred.stripHasScrollX, `${scheme}@600 data-scroll-x`).toBe(true);
              expect(sixHundred.stripScrollWidth, `${scheme}@600 strip scroll`).toBeGreaterThan(sixHundred.stripClientWidth);
              expect(sixHundred.stripFade, `${scheme}@600 fade`).toBe("end");
              expect(sixHundred.hasEndChevron, `${scheme}@600 end chevron`).toBe(true);

              // 창 1280 · 1440: 문서 넘침 0, 1줄 유지
              for (const width of [1280, 1440]) {
                await page.setViewportSize({ width, height: 820 });
                await page.waitForTimeout(60);
                const wide = await page.evaluate(() => {
                  const strip = document.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const tabs = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-hub-tabs"] a[data-underline-tab]')];
                  return {
                    docScrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    stripClientWidth: strip.clientWidth,
                    stripScrollWidth: strip.scrollWidth,
                    rowCount: new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().top))).size,
                  };
                });
                expect(wide.docScrollWidth, `${scheme}@${width} docOverflow`).toBeLessThanOrEqual(wide.innerWidth);
                expect(wide.stripScrollWidth, `${scheme}@${width} strip fit`).toBeLessThanOrEqual(wide.stripClientWidth + 1);
                expect(wide.rowCount, `${scheme}@${width} rowCount`).toBe(1);
              }

              await ctx.close();
            }

            // (2) 비운영자 멤버: 5개 구획 모두 Hermes 카드 0
            {
              const ctx = await browser.newContext({
                viewport: { width: 1280, height: 800 },
                colorScheme: "light",
                locale: "ko-KR",
              });
              const page = await ctx.newPage();
              const pageErrors: string[] = [];
              page.on("pageerror", (err) => pageErrors.push(err.message));
              await page.route("http://oort.test/**", (route) => {
                const url = new URL(route.request().url());
                if (url.pathname === "/harness.js") {
                  return route.fulfill({
                    status: 200,
                    contentType: "application/javascript; charset=utf-8",
                    body: harnessJs,
                  });
                }
                return route.fulfill({
                  status: 200,
                  contentType: "text/html; charset=utf-8",
                  body: shellPageHtml(css, "light", "member", "/ai"),
                });
              });
              await page.goto("http://oort.test/", { waitUntil: "load" });
              await page.waitForFunction(
                () => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted),
                undefined,
                { timeout: 5_000 }
              );
              expect(pageErrors, "member pageErrors").toEqual([]);

              const memberCounts: Record<string, number> = {};
              for (const [tabId, markerTestId] of [
                ["overview", "ai-hub-overview"],
                ["agents", "ai-hub-pane-agents"],
                ["teamKeys", "ai-hub-pane-teamKeys"],
                ["external", "ai-hub-pane-external"],
                ["accounts", "ai-hub-pane-accounts"],
              ] as const) {
                await page.click(`[data-testid="ai-hub-tab-${tabId}"]`);
                await page.waitForSelector(`[data-testid="${markerTestId}"]`, { timeout: 5000 });
                await page.waitForTimeout(80);
                memberCounts[tabId] = await page.locator('[data-testid="ai-cohosted"]').count();
              }
              expect(memberCounts).toEqual({
                overview: 0,
                agents: 0,
                teamKeys: 0,
                external: 0,
                accounts: 0,
              });
              await ctx.close();
            }
          } finally {
            await browser.close();
          }
        },
        90_000
      );
    }
  }
);
