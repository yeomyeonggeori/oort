import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// AI 화면 뼈대 · 기억 탭 실제 브라우저 실측 시험 (시안 10 H1 · H5, ADR-0198 증보 3 · ADR-0196 D12 증보).
//
// 실제 제품 `AiHubRoute` · `UnderlineTabs` · `CohostedAgentCard` · `AiHubOverview` · `AiMemoryPane`와
// `tokens.css` 컴파일 결과를 esbuild로 묶어 실제 브라우저 엔진에 올리고, 가짜 서버 답
// (운영자 200 / 비운영자 403 / 기억 고지 6조합 + 미제공 404)과 실제 탭 클릭 · 실제 뷰포트 폭으로
// 아래를 직접 잰다:
//   (1) 운영자 가짜 서버 답: 「같은 서버의 Hermes」 카드 수 개요 1 · 모델과 키 1 · 에이전트 0 ·
//       외부 연결 0 · 기억 0 · 내 도구 0 (두 곳으로 좁히는 분기를 지우면 빨개진다).
//   (2) 비운영자 멤버 가짜 서버 답(403): 여섯 구획 모두 Hermes 카드 0, 기억 화면 키·모델 0.
//   (3) 창 900(본문 580 안팎)에서 탭 6개가 1줄 · 줄바꿈 0 · 높이 36 · 좌우 안쪽 12 ·
//       밑줄 2/0 · 글자 굵기 600/500 · 알약 0개 · 「내 도구」 줄 끝 구분선 뒤 + 아이콘.
//   (4) 창 600에서 문서 전체 가로 넘침 0 · 탭 줄만 가로 스크롤(`data-scroll-x` · `data-fade="end"` ·
//       끝 갈매기 보임).
//   (5) 기억 고지 6조합과 미제공(404) 답으로 탭(6 vs 5) · 점(6×6) · 개요 카드 · 기억 화면(주 단추 1,
//       밑줄 링크 0, 스위치 0, 초기화 0) 계산값을 밝게 · 어둡게 둘 다 잰다.
//   (6) 좁은 폭(390 · 320) × 한국어 · 영어 × 밝게 · 어둡게에서 기억 화면 머리의 설명 글 폭이
//       바닥 치수(192px) 이상이고 단추 묶음이 설명 아래 줄로 내려가 겹치지 않음을 계산값으로 잰다.
//       운영자 확인 응답이 늦을 때 1280 · 390 · 320(밝게 · 어둡게, 한국어 · 영어) 모두에서
//       까닭 띠 높이와 아래 카드 y좌표가 응답 전 · 후 같고(0px 이동), 비운영자(403)는 응답 뒤
//       예약 자리 · 단추 · 키/모델이 모두 0임을 함께 잰다.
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
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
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
const memoryMode = rootEl.getAttribute("data-memory-mode") ?? "on";
const localeTag = rootEl.getAttribute("data-locale") === "en-US" ? "en-US" : "ko-KR";
const delayProviderLink = rootEl.getAttribute("data-delay-provider-link") === "1";
const isOperator = role === "operator";
const selfId = isOperator ? OPERATOR_ID : MEMBER_ID;

let releaseProviderLink: (() => void) | null = null;
const providerLinkGate = delayProviderLink
  ? new Promise<void>((resolve) => {
      releaseProviderLink = resolve;
    })
  : Promise.resolve();
(window as unknown as { __releaseProviderLink?: () => void }).__releaseProviderLink = () => {
  releaseProviderLink?.();
};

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
    await providerLinkGate;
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
      schema: "momo.provider.default_ai.v0",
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
  if (pathname.endsWith("/memory/notice")) {
    if (memoryMode === "absent") {
      return jsonRes({ error: { code: "not_found", message: "not found" } }, 404);
    }
    const modeMap: Record<string, { enabled: boolean; paused: boolean; configured: boolean }> = {
      on: { enabled: true, paused: false, configured: true },
      "summary-unset": { enabled: true, paused: false, configured: false },
      paused: { enabled: true, paused: true, configured: true },
      "paused-unset": { enabled: true, paused: true, configured: false },
      off: { enabled: false, paused: false, configured: true },
      "off-unset": { enabled: false, paused: false, configured: false },
    };
    const cfg = modeMap[memoryMode] ?? modeMap.on;
    return jsonRes({
      enabled: cfg.enabled,
      paused: cfg.paused,
      sending: cfg.enabled && !cfg.paused && cfg.configured,
      resetEpoch: 0,
      summary: cfg.configured
        ? { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: "gpt-5.4-mini" }
        : { configured: false },
      embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
      sends: ["channel_message_text"],
      neverSends: ["human_direct_messages"],
    });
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
  const activeLocale = await createAppLocale(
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
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  createRoot(rootEl).render(
    <LocaleProvider locale={activeLocale}>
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
  initialPath: string,
  memoryMode: "on" | "summary-unset" | "paused" | "paused-unset" | "off" | "off-unset" | "absent" = "on",
  options: { locale?: "ko-KR" | "en-US"; delayProviderLink?: boolean } = {}
): string {
  const locale = options.locale ?? "ko-KR";
  const lang = locale === "en-US" ? "en" : "ko";
  const delayAttr = options.delayProviderLink ? ' data-delay-provider-link="1"' : "";
  return `<!doctype html><html lang="${lang}" data-theme="${scheme}" data-palette="dawn"><head><meta charset="utf-8"><style>${css}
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
</style></head><body class="bg-canvas text-ink"><div id="root" data-role="${role}" data-initial-path="${initialPath}" data-memory-mode="${memoryMode}" data-locale="${locale}"${delayAttr}></div><script src="/harness.js"></script></body></html>`;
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
  "src/features/aiHub/AiMemoryPane.tsx",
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
  // 「모델과 키」(시안 10 H4, #6741): 표 · 키 카드 · 나머지 카드의 클래스도 컴파일한다.
  "src/features/settings/AiDefaultsTable.tsx",
  "src/features/aiHub/KeyConsoleLink.tsx",
  "src/features/aiHub/TeamAiNextStepCard.tsx",
  "src/features/aiHub/TeamAiHelperCard.tsx",
  "src/features/aiHub/PersonalKeysOperatorSection.tsx",
  "src/features/settings/TeamAiLimitsSection.tsx",
  "src/design/ui/icon-button.tsx",
  "src/design/ui/dropdown-menu.tsx",
];

describe.skipIf(ACTIVE_ENGINES.length === 0)(
  "AI 화면 뼈대 · 기억 탭 실제 브라우저 실측 (시안 10 H1 · H5)",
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
              expect(nineHundred.tabs, `${scheme}@900 tabCount`).toHaveLength(6);
              expect(nineHundred.tabs.map((t) => t.text), `${scheme}@900 labels`).toEqual([
                "개요",
                "에이전트",
                "모델과 키",
                "외부 연결",
                "기억",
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

              // 6개 탭을 실제 클릭하며 운영자 Hermes 카드 수 측정 (개요 1 · 에이전트 0 · 모델과 키 1 · 외부 연결 0 · 기억 0 · 내 도구 0)
              if (scheme === "light") {
                const countsByTab: Record<string, number> = {};
                const steps: Array<[string, string, number]> = [
                  ["overview", "ai-hub-overview", 1],
                  ["agents", "ai-hub-pane-agents", 0],
                  ["teamKeys", "ai-hub-pane-teamKeys", 1],
                  ["external", "ai-hub-pane-external", 0],
                  ["memory", "ai-hub-pane-memory", 0],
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
                  memory: 0,
                  accounts: 0,
                });
                // 「모델과 키」 탭 안 카드 제목은 여전히 「팀 AI 키」
                await page.click('[data-testid="ai-hub-tab-teamKeys"]');
                await page.waitForSelector('[data-testid="ai-hub-pane-teamKeys"] h2', { timeout: 5000 });
                expect(await page.textContent('[data-testid="ai-hub-tab-teamKeys"]')).toBe("모델과 키");
                expect(await page.textContent('[data-testid="ai-hub-pane-teamKeys"] h2')).toBe("팀 API 키");
              }

              // 창 600: 문서 전체 가로 넘침 0, 탭 줄만 가로로 밀림
              await page.setViewportSize({ width: 600, height: 760 });
              // 흐림은 탭 줄의 폭을 잰 다음 그림에 선다. 느린 기계에서는 0.08초로 모자랐다(#8126).
              await page.waitForSelector("[data-underline-tab-strip][data-fade]", { timeout: 5_000 });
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
                ["memory", "ai-hub-pane-memory"],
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
                memory: 0,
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

      it(
        `${engineName}: 기억 고지 6조합 · 미제공(404) · 운영자/멤버 경계 및 기억 화면 기하 실측`,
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
            const openHarness = async (
              scheme: "light" | "dark",
              role: "operator" | "member",
              initialPath: string,
              memoryMode: "on" | "summary-unset" | "paused" | "paused-unset" | "off" | "off-unset" | "absent"
            ) => {
              const ctx = await browser.newContext({
                viewport: { width: 1280, height: 820 },
                colorScheme: scheme,
                locale: "ko-KR",
              });
              const page = await ctx.newPage();
              const pageErrors: string[] = [];
              page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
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
                  body: shellPageHtml(css, scheme, role, initialPath, memoryMode),
                });
              });
              await page.goto("http://oort.test/", { waitUntil: "load" });
              await page.waitForFunction(
                () => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted),
                undefined,
                { timeout: 5_000 }
              );
              return { ctx, page, pageErrors };
            };

            // (A) 6조합 실측: 칩 · 탭 점(6×6) · 맨 위 까닭 띠 · 개요 카드
            const sixCases: ReadonlyArray<{
              mode: "on" | "summary-unset" | "paused" | "paused-unset" | "off" | "off-unset";
              expectedChips: string[];
              expectDot: boolean;
              expectBanner: boolean;
            }> = [
              { mode: "on", expectedChips: ["켜짐"], expectDot: false, expectBanner: false },
              { mode: "summary-unset", expectedChips: ["켜짐", "새 요약 중지"], expectDot: true, expectBanner: true },
              { mode: "paused", expectedChips: ["멈춤"], expectDot: false, expectBanner: false },
              { mode: "paused-unset", expectedChips: ["멈춤"], expectDot: false, expectBanner: false },
              { mode: "off", expectedChips: ["꺼짐"], expectDot: false, expectBanner: false },
              { mode: "off-unset", expectedChips: ["꺼짐"], expectDot: false, expectBanner: false },
            ];

            for (const { mode, expectedChips, expectDot, expectBanner } of sixCases) {
              const { ctx, page, pageErrors } = await openHarness("light", "operator", "/ai", mode);
              await page.waitForSelector('[data-testid="ai-hub-card-memory"]', { timeout: 5000 });
              await page.waitForFunction(
                (firstChip) => {
                  const card = document.querySelector('[data-testid="ai-hub-card-memory"]');
                  return card?.textContent?.includes(firstChip) ?? false;
                },
                expectedChips[0],
                { timeout: 5000 }
              );
              const overviewSnap = await page.evaluate(() => {
                const cardChips = [
                  ...document.querySelectorAll('[data-testid="ai-hub-card-memory"] ul li'),
                ].map((li) => li.textContent?.trim() ?? "");
                const dot = document.querySelector<HTMLElement>(
                  '[data-testid="ai-hub-tab-memory"] [data-underline-tab-dot]'
                );
                const dotRect = dot?.getBoundingClientRect() ?? null;
                return {
                  cardChips,
                  dotCount: dot ? 1 : 0,
                  dotSize: dotRect ? [Math.round(dotRect.width), Math.round(dotRect.height)] : null,
                };
              });
              expect(pageErrors, `${mode} overview errors`).toEqual([]);
              expect(overviewSnap.cardChips, `${mode} overview chips`).toEqual(expectedChips);
              expect(overviewSnap.dotCount, `${mode} tab dot`).toBe(expectDot ? 1 : 0);
              if (expectDot) {
                expect(overviewSnap.dotSize, `${mode} dot size`).toEqual([6, 6]);
              }

              // 기억 탭 클릭 → 기억 화면 머리 · 띠 · 주 단추 1 · 밑줄 링크 0 · 스위치 0
              await page.click('[data-testid="ai-hub-tab-memory"]');
              await page.waitForSelector('[data-testid="ai-memory-head"]', { timeout: 5000 });
              const paneSnap = await page.evaluate(() => {
                const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                const headChips = [...pane.querySelectorAll('[data-testid="ai-memory-chips"] li')].map(
                  (li) => li.textContent?.trim() ?? ""
                );
                const banner = pane.querySelector('[data-testid="ai-memory-summary-banner"]');
                const pickAi = pane.querySelector('[data-testid="ai-memory-pick-ai"]');
                const viewBtn = pane.querySelector<HTMLElement>('[data-testid="ai-memory-open-browser"]')!;
                const settingsBtn = pane.querySelector<HTMLElement>('[data-testid="ai-memory-open-settings"]')!;
                const links = [...pane.querySelectorAll<HTMLAnchorElement>("a")];
                const underlined = links.filter((a) => getComputedStyle(a).textDecorationLine.includes("underline"));
                const primaryControls = [...pane.querySelectorAll<HTMLElement>("a, button")].filter((el) =>
                  el.className.split(/\s+/).includes("bg-primary")
                );
                return {
                  headChips,
                  hasBanner: banner !== null,
                  hasPickAi: pickAi !== null,
                  primaryCount: primaryControls.length,
                  underlinedCount: underlined.length,
                  switchCount: pane.querySelectorAll('[role="switch"]').length,
                  viewBtnHeight: Math.round(viewBtn.getBoundingClientRect().height),
                  viewBtnWeight: getComputedStyle(viewBtn).fontWeight,
                  settingsBtnHeight: Math.round(settingsBtn.getBoundingClientRect().height),
                  docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                };
              });
              expect(paneSnap.headChips, `${mode} pane chips`).toEqual(expectedChips);
              expect(paneSnap.hasBanner, `${mode} banner`).toBe(expectBanner);
              expect(paneSnap.hasPickAi, `${mode} pickAi`).toBe(expectBanner);
              expect(paneSnap.primaryCount, `${mode} primaryCount`).toBe(1);
              expect(paneSnap.underlinedCount, `${mode} underlinedCount`).toBe(0);
              expect(paneSnap.switchCount, `${mode} switchCount`).toBe(0);
              expect(paneSnap.viewBtnHeight, `${mode} viewBtnHeight`).toBe(38);
              expect(paneSnap.viewBtnWeight, `${mode} viewBtnWeight`).toBe("600");
              expect(paneSnap.settingsBtnHeight, `${mode} settingsBtnHeight`).toBe(38);
              expect(paneSnap.docOverflow, `${mode} overflow`).toBe(false);
              await ctx.close();
            }

            // (B) 어둡게 + 비운영자 멤버 경계 (요약 빔 & 요약 있음 모두 모델 · 키 · AI 고르기 0)
            for (const mode of ["on", "summary-unset"] as const) {
              const { ctx, page, pageErrors } = await openHarness("dark", "member", "/ai/memory", mode);
              await page.waitForSelector('[data-testid="ai-memory-head"]', { timeout: 5000 });
              await page.waitForTimeout(80);
              const memberSnap = await page.evaluate(() => {
                const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                return {
                  chips: [...pane.querySelectorAll('[data-testid="ai-memory-chips"] li')].map(
                    (li) => li.textContent?.trim() ?? ""
                  ),
                  text: pane.textContent ?? "",
                  hasBanner: pane.querySelector('[data-testid="ai-memory-summary-banner"]') !== null,
                  hasPickAi: pane.querySelector('[data-testid="ai-memory-pick-ai"]') !== null,
                  docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                };
              });
              expect(pageErrors, `member ${mode} errors`).toEqual([]);
              expect(memberSnap.chips, `member ${mode} chips`).toEqual(
                mode === "on" ? ["켜짐"] : ["켜짐", "새 요약 중지"]
              );
              expect(memberSnap.text, `member ${mode} no model`).not.toContain("gpt-5.4-mini");
              expect(memberSnap.text, `member ${mode} no key`).not.toContain("7c1e");
              expect(memberSnap.hasBanner, `member ${mode} banner`).toBe(mode === "summary-unset");
              expect(memberSnap.hasPickAi, `member ${mode} pickAi`).toBe(false);
              expect(memberSnap.docOverflow, `member ${mode} overflow`).toBe(false);
              await ctx.close();
            }

            // (C) 팀 기억 미제공(404): 탭 5개 · 개요 기억 카드 0 · /ai/memory 직접 진입 → 개요
            {
              const { ctx, page, pageErrors } = await openHarness("light", "operator", "/ai/memory", "absent");
              await page.waitForSelector('[data-testid="ai-hub-overview"]', { timeout: 5000 });
              const absentSnap = await page.evaluate(() => {
                const tabs = [
                  ...document.querySelectorAll<HTMLElement>(
                    '[data-testid="ai-hub-tabs"] [data-underline-tab-label]'
                  ),
                ].map((el) => el.textContent?.trim() ?? "");
                return {
                  tabs,
                  memoryCardCount: document.querySelectorAll('[data-testid="ai-hub-card-memory"]').length,
                  memoryPaneCount: document.querySelectorAll('[data-testid="ai-hub-pane-memory"]').length,
                  overviewCount: document.querySelectorAll('[data-testid="ai-hub-overview"]').length,
                  activeLabel:
                    document
                      .querySelector('[data-testid="ai-hub-tabs"] [aria-current="page"] [data-underline-tab-label]')
                      ?.textContent?.trim() ?? null,
                };
              });
              expect(pageErrors, "absent errors").toEqual([]);
              expect(absentSnap).toEqual({
                tabs: ["개요", "에이전트", "모델과 키", "외부 연결", "내 도구"],
                memoryCardCount: 0,
                memoryPaneCount: 0,
                overviewCount: 1,
                activeLabel: "개요",
              });
              await ctx.close();
            }
          } finally {
            await browser.close();
          }
        },
        120_000
      );

      it(
        `${engineName}: 좁은 폭(390 · 320) × 한국어 · 영어 기억 머리 바닥 폭 · 단추 겹침 0 및 지연 띠 높이 유지`,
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

          // `--spacing-pane-sm`(192px)이 설명 영역의 바닥 폭이다.
          const TITLE_WIDTH_FLOOR = 192;

          const browser = await playwright[engineName].launch({ headless: true });
          try {
            // (1) 390 · 320 × 한국어 · 영어 × 밝게 · 어둡게: 설명 폭 ≥ 192px, 단추 묶음 아래 줄(겹침 0), 넘침 0
            for (const scheme of ["light", "dark"] as const) {
              for (const locale of ["ko-KR", "en-US"] as const) {
                const ctx = await browser.newContext({
                  viewport: { width: 390, height: 844 },
                  colorScheme: scheme,
                  locale,
                });
                const page = await ctx.newPage();
                const pageErrors: string[] = [];
                page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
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
                    body: shellPageHtml(css, scheme, "operator", "/ai/memory", "summary-unset", {
                      locale,
                    }),
                  });
                });
                await page.goto("http://oort.test/", { waitUntil: "load" });
                await page.waitForFunction(
                  () => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted),
                  undefined,
                  { timeout: 5_000 }
                );
                await page.waitForSelector('[data-testid="ai-memory-pick-ai"]', { timeout: 5_000 });

                for (const width of [390, 320] as const) {
                  await page.setViewportSize({ width, height: 844 });
                  await page.waitForTimeout(60);
                  const snap = await page.evaluate(() => {
                    const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                    const head = pane.querySelector<HTMLElement>('[data-testid="ai-memory-head"]')!;
                    const title = head.firstElementChild as HTMLElement;
                    const actions = pane.querySelector<HTMLElement>('[data-testid="ai-memory-actions"]')!;
                    const headRect = head.getBoundingClientRect();
                    const titleRect = title.getBoundingClientRect();
                    const actRect = actions.getBoundingClientRect();
                    const overlaps =
                      actRect.left < titleRect.right - 0.5 &&
                      actRect.right > titleRect.left + 0.5 &&
                      actRect.top < titleRect.bottom - 0.5 &&
                      actRect.bottom > titleRect.top + 0.5;
                    return {
                      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                      headWidth: Math.round(headRect.width),
                      headRight: Math.round(headRect.right),
                      titleWidth: Math.round(titleRect.width),
                      titleBottom: Math.round(titleRect.bottom),
                      actionsTop: Math.round(actRect.top),
                      actionsRight: Math.round(actRect.right),
                      overlaps,
                      hangulInPane: (pane.textContent?.match(/[가-힣]/g) ?? []).length,
                    };
                  });
                  const tag = `${scheme}@${width} ${locale}`;
                  expect(pageErrors, `${tag} errors`).toEqual([]);
                  expect(snap.docOverflow, `${tag} docOverflow`).toBe(false);
                  expect(snap.titleWidth, `${tag} titleWidth >= ${TITLE_WIDTH_FLOOR}`).toBeGreaterThanOrEqual(
                    TITLE_WIDTH_FLOOR
                  );
                  expect(snap.titleWidth, `${tag} title fills head row`).toBeGreaterThanOrEqual(
                    snap.headWidth - 2
                  );
                  expect(snap.overlaps, `${tag} actions do not overlap title`).toBe(false);
                  expect(snap.actionsTop, `${tag} actions wrap below title`).toBeGreaterThanOrEqual(
                    snap.titleBottom - 1
                  );
                  expect(snap.actionsRight, `${tag} actions stay inside head`).toBeLessThanOrEqual(
                    snap.headRight + 1
                  );
                  if (locale === "en-US") {
                    expect(snap.hangulInPane, `${tag} no hangul in English`).toBe(0);
                  }
                }
                await ctx.close();
              }
            }

            // (2) 운영자 확인(`/v1/provider/link`) 응답 지연 중 1280 · 390 · 320 × 한국어 · 영어 × 밝게 · 어둡게
            //     띠 높이와 아래 카드 y좌표 유지 (fail-closed 유지 + 흔들림 0px)
            for (const scheme of ["light", "dark"] as const) {
              for (const locale of ["ko-KR", "en-US"] as const) {
                const ctx = await browser.newContext({
                  viewport: { width: 1280, height: 844 },
                  colorScheme: scheme,
                  locale,
                });
                try {
                  const page = await ctx.newPage();
                  const pageErrors: string[] = [];
                  page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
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
                      body: shellPageHtml(css, scheme, "operator", "/ai/memory", "summary-unset", {
                        locale,
                        delayProviderLink: true,
                      }),
                    });
                  });

                  for (const width of [320, 390, 1280] as const) {
                    await page.setViewportSize({ width, height: 844 });
                    await page.goto("http://oort.test/", { waitUntil: "load" });
                    await page.waitForFunction(
                      () => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted),
                      undefined,
                      { timeout: 5_000 }
                    );
                    await page.waitForSelector('[data-testid="ai-memory-summary-banner"]', { timeout: 5_000 });
                    const before = await page.evaluate(() => {
                      const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                      const banner = pane.querySelector<HTMLElement>('[data-testid="ai-memory-summary-banner"]')!;
                      const card = pane.querySelector<HTMLElement>("[data-ui-card]")!;
                      const slot = pane.querySelector<HTMLElement>('[data-testid="ai-memory-pick-ai-slot"]');
                      const slotCs = slot ? getComputedStyle(slot) : null;
                      return {
                        height: Math.round(banner.getBoundingClientRect().height),
                        cardTop: Math.round(card.getBoundingClientRect().top),
                        pickAiCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai"]').length,
                        pickAiLinkCount: pane.querySelectorAll('a[href="/ai/team-keys"]').length,
                        slotCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai-slot"]').length,
                        slotHidden:
                          slot !== null &&
                          slot.getAttribute("aria-hidden") === "true" &&
                          slotCs?.visibility === "hidden" &&
                          slotCs?.pointerEvents === "none",
                        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                      };
                    });
                    const tag = `delay ${scheme}@${width} ${locale}`;
                    expect(before.pickAiCount, `${tag} fail-closed button`).toBe(0);
                    expect(before.pickAiLinkCount, `${tag} fail-closed link`).toBe(0);
                    expect(before.docOverflow, `${tag} before overflow`).toBe(false);

                    await page.evaluate(() => {
                      (window as unknown as { __releaseProviderLink?: () => void }).__releaseProviderLink?.();
                    });
                    await page.waitForSelector('[data-testid="ai-memory-pick-ai"]', { timeout: 5_000 });
                    const after = await page.evaluate(() => {
                      const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                      const banner = pane.querySelector<HTMLElement>('[data-testid="ai-memory-summary-banner"]')!;
                      const card = pane.querySelector<HTMLElement>("[data-ui-card]")!;
                      return {
                        height: Math.round(banner.getBoundingClientRect().height),
                        cardTop: Math.round(card.getBoundingClientRect().top),
                        pickAiCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai"]').length,
                        slotCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai-slot"]').length,
                        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                        hangulInPane: (pane.textContent?.match(/[가-힣]/g) ?? []).length,
                      };
                    });
                    expect(pageErrors, `${tag} errors`).toEqual([]);
                    expect(after.pickAiCount, `${tag} pickAi ready`).toBe(1);
                    expect(after.height, `${tag} banner height stable`).toBe(before.height);
                    expect(after.cardTop, `${tag} card top stable`).toBe(before.cardTop);
                    expect(before.slotCount, `${tag} reserved slot present`).toBe(1);
                    expect(before.slotHidden, `${tag} reserved slot hidden`).toBe(true);
                    expect(after.slotCount, `${tag} reserved slot replaced`).toBe(0);
                    expect(after.docOverflow, `${tag} after overflow`).toBe(false);
                    if (locale === "en-US") {
                      expect(after.hangulInPane, `${tag} no hangul in English`).toBe(0);
                    }
                  }
                } finally {
                  await ctx.close();
                }

                // (2b) 음성 대조: 비운영자 멤버(403)는 응답 전 단추 0 · 응답 뒤 예약 자리와 단추 모두 0
                const mCtx = await browser.newContext({
                  viewport: { width: 390, height: 844 },
                  colorScheme: scheme,
                  locale,
                });
                try {
                  const mPage = await mCtx.newPage();
                  const mErrors: string[] = [];
                  mPage.on("pageerror", (err) => mErrors.push(err.stack ?? err.message));
                  await mPage.route("http://oort.test/**", (route) => {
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
                      body: shellPageHtml(css, scheme, "member", "/ai/memory", "summary-unset", {
                        locale,
                        delayProviderLink: true,
                      }),
                    });
                  });
                  await mPage.goto("http://oort.test/", { waitUntil: "load" });
                  await mPage.waitForFunction(
                    () => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted),
                    undefined,
                    { timeout: 5_000 }
                  );
                  await mPage.waitForSelector('[data-testid="ai-memory-summary-banner"]', { timeout: 5_000 });
                  const memberBefore = await mPage.evaluate(() => {
                    const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                    return {
                      pickAiCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai"]').length,
                      pickAiLinkCount: pane.querySelectorAll('a[href="/ai/team-keys"]').length,
                      slotCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai-slot"]').length,
                    };
                  });
                  const mTag = `delay-member ${scheme}@390 ${locale}`;
                  expect(memberBefore.pickAiCount, `${mTag} before button`).toBe(0);
                  expect(memberBefore.pickAiLinkCount, `${mTag} before link`).toBe(0);
                  expect(memberBefore.slotCount, `${mTag} before slot`).toBe(1);

                  await mPage.evaluate(() => {
                    (window as unknown as { __releaseProviderLink?: () => void }).__releaseProviderLink?.();
                  });
                  await mPage.waitForFunction(
                    () => document.querySelectorAll('[data-testid="ai-memory-pick-ai-slot"]').length === 0,
                    undefined,
                    { timeout: 5_000 }
                  );
                  const memberAfter = await mPage.evaluate(() => {
                    const pane = document.querySelector<HTMLElement>('[data-testid="ai-hub-pane-memory"]')!;
                    return {
                      pickAiCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai"]').length,
                      pickAiLinkCount: pane.querySelectorAll('a[href="/ai/team-keys"]').length,
                      slotCount: pane.querySelectorAll('[data-testid="ai-memory-pick-ai-slot"]').length,
                      text: pane.textContent ?? "",
                      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                    };
                  });
                  expect(mErrors, `${mTag} errors`).toEqual([]);
                  expect(memberAfter.pickAiCount, `${mTag} after button`).toBe(0);
                  expect(memberAfter.pickAiLinkCount, `${mTag} after link`).toBe(0);
                  expect(memberAfter.slotCount, `${mTag} after slot cleared`).toBe(0);
                  expect(memberAfter.text, `${mTag} no key leak`).not.toContain("7c1e");
                  expect(memberAfter.docOverflow, `${mTag} overflow`).toBe(false);
                } finally {
                  await mCtx.close();
                }
              }
            }
          } finally {
            await browser.close();
          }
        },
        120_000
      );

      it(
        `${engineName}: 「모델과 키」 카드 차례 · 묶음 둘 · 요약 쉬는 줄(칩 · 띠 · 탭 점) · 창 900 두 층 · 운영자/멤버 (시안 10 H4)`,
        async () => {
          const candidates = new Set<string>(["bg-canvas", "bg-surface", "text-ink", "app-pane", "route-region", "flex", "min-h-0", "min-w-0", "flex-1", "flex-col", "@container"]);
          for (const rel of CSS_FILES) {
            const src = readFileSync(join(WEB_ROOT, rel), "utf8");
            for (const tok of quotedClassTokens(src)) candidates.add(tok);
          }
          const [css, harnessJs, playwright] = await Promise.all([compileTokensCss(candidates), buildHarnessJs(), import("playwright")]);
          // 캡처는 MOMO_CAPTURE_DIR이 있을 때만 남긴다(시험 자체는 잰 값으로 판정).
          const captureDir = process.env.MOMO_CAPTURE_DIR?.trim() || null;
          const browser = await playwright[engineName].launch({ headless: true });
          try {
            const scenes: ReadonlyArray<{
              role: "operator" | "member";
              memory: "on" | "summary-unset";
              width: number;
            }> = [
              { role: "operator", memory: "on", width: 1280 },
              { role: "operator", memory: "summary-unset", width: 1280 },
              { role: "member", memory: "on", width: 1280 },
              { role: "member", memory: "summary-unset", width: 1280 },
              { role: "operator", memory: "summary-unset", width: 900 },
            ];
            for (const scene of scenes) {
              for (const scheme of ["light", "dark"] as const) {
                const tag = `${scene.role}/${scene.memory}/${scene.width}/${scheme}`;
                const ctx = await browser.newContext({ viewport: { width: scene.width, height: 1400 }, colorScheme: scheme, locale: "ko-KR" });
                try {
                  const page = await ctx.newPage();
                  const pageErrors: string[] = [];
                  page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
                  await page.route("http://oort.test/**", (route) => {
                    const url = new URL(route.request().url());
                    if (url.pathname === "/harness.js") {
                      return route.fulfill({ status: 200, contentType: "application/javascript; charset=utf-8", body: harnessJs });
                    }
                    return route.fulfill({
                      status: 200,
                      contentType: "text/html; charset=utf-8",
                      body: shellPageHtml(css, scheme, scene.role, "/ai/team-keys", scene.memory),
                    });
                  });
                  await page.goto("http://oort.test/", { waitUntil: "load" });
                  await page.waitForFunction(() => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted), undefined, { timeout: 5_000 });
                  await page.waitForSelector('[data-testid="ai-defaults"] [data-testid="ai-default-summary"]', { timeout: 5000 });
                  await page.waitForSelector(scene.role === "operator" ? '[data-testid="ai-link-row"]' : '[data-testid="operator-notice"]', { timeout: 5000 });
                  if (scene.role === "operator") await page.waitForSelector('[data-testid="ai-cohosted"]', { timeout: 5000 });
                  if (scene.memory === "summary-unset") await page.waitForSelector('[data-testid="ai-default-summary-resting-band"]', { timeout: 5000 });
                  else await page.waitForTimeout(120);
                  const m = await page.evaluate(() => {
                    const pane = document.querySelector<HTMLElement>('[data-testid="ai-team-keys"]')!;
                    const top = [...pane.children] as HTMLElement[];
                    const testIdOf = (el: HTMLElement) => el.dataset.testid ?? el.querySelector<HTMLElement>("[data-testid]")?.dataset.testid ?? "?";
                    const px = (v: string) => Math.round(parseFloat(v));
                    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-defaults-table"] li[data-audience]')];
                    const rowGeom = rows.map((li) => {
                      const f = li.querySelector<HTMLElement>('[data-slot="feature"]')!.getBoundingClientRect();
                      const c = li.querySelector<HTMLElement>('[data-slot="choice"]')!.getBoundingClientRect();
                      return { id: li.dataset.testid, twoLayers: c.top >= f.bottom - 1, sideBySide: Math.abs(c.top - f.top) < 2 && c.left > f.left };
                    });
                    const controls = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-defaults-table"] [role="combobox"], [data-testid="ai-defaults-table"] [data-readonly-value]')].map((el) => {
                      const cs = getComputedStyle(el);
                      return { kind: el.matches("[data-readonly-value]") ? "readonly" : "select", h: Math.round(el.getBoundingClientRect().height), border: cs.borderTopStyle === "none" || px(cs.borderTopWidth) === 0 ? 0 : px(cs.borderTopWidth), bg: cs.backgroundColor, padL: cs.paddingLeft };
                    });
                    const groupHeads = [...document.querySelectorAll<HTMLElement>('section[data-testid^="ai-defaults-group-"] > [data-defaults-group-head] h3')].map((h) => {
                      const cs = getComputedStyle(h);
                      return { text: h.textContent, size: cs.fontSize, weight: cs.fontWeight };
                    });
                    const chip = document.querySelector<HTMLElement>('[data-testid="ai-default-summary-resting-chip"]');
                    const band = document.querySelector<HTMLElement>('[data-testid="ai-default-summary-resting-band"]');
                    const surfaceMuted = getComputedStyle(document.documentElement).getPropertyValue("--surface-muted").trim();
                    // 같은 화면의 `--surface-muted` 면(표 카드 머리의 아이콘 칸)에서 계산된 색을 읽는다(런타임 스타일 쓰기 0).
                    const tile = document.querySelector<HTMLElement>('[data-testid="ai-defaults"] [data-card-head-icon]')!;
                    const surfaceMutedRgb = getComputedStyle(tile).backgroundColor;
                    const row = document.querySelector<HTMLElement>('[data-testid="ai-link-row"]');
                    return {
                      order: top.map(testIdOf),
                      allCards: top.every((el) => el.hasAttribute("data-ui-card")),
                      groupHeads,
                      rowCount: rows.length,
                      rowGeom,
                      controls,
                      surfaceMuted,
                      surfaceMutedRgb,
                      chipCount: document.querySelectorAll('[data-testid="ai-defaults"] [data-status-chip]').length,
                      chip: chip ? { h: Math.round(chip.getBoundingClientRect().height), size: getComputedStyle(chip).fontSize, weight: getComputedStyle(chip).fontWeight, padL: getComputedStyle(chip).paddingLeft } : null,
                      bandCount: document.querySelectorAll('[data-testid$="-resting-band"]').length,
                      band: band ? { h: Math.round(band.getBoundingClientRect().height) } : null,
                      tabDot: document.querySelectorAll('[data-testid="ai-hub-tab-teamKeys"] [data-underline-tab-dot]').length,
                      dashed: [...pane.querySelectorAll<HTMLElement>("*")].filter((el) => getComputedStyle(el).borderTopStyle === "dashed").length,
                      underlinedLinks: [...pane.querySelectorAll<HTMLElement>("a")].filter((a) => getComputedStyle(a).textDecorationLine.includes("underline")).map((a) => `${a.closest("[data-testid]")?.getAttribute("data-testid")}:${a.textContent}`),
                      rowButtons: row ? [...row.querySelectorAll<HTMLElement>("button")].filter((b) => b.dataset.testid !== "ai-link-row-more").map((b) => b.dataset.testid) : null,
                      keyText: pane.textContent?.includes("7c1e") ?? false,
                      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                      paneWidth: Math.round(pane.getBoundingClientRect().width),
                    };
                  });
                  expect(pageErrors, `${tag} errors`).toEqual([]);
                  expect(m.order[0], `${tag} first card`).toBe("ai-defaults");
                  expect(m.order[1], `${tag} second card`).toBe("ai-hub-pane-teamKeys");
                  if (scene.role === "operator") expect(m.order[2], `${tag} third card`).toBe("ai-cohosted");
                  else expect(m.order, `${tag} no hermes`).not.toContain("ai-cohosted");
                  expect(m.allCards, `${tag} cards only`).toBe(true);
                  expect(m.groupHeads.map((g) => g.text), `${tag} heads`).toEqual(["팀 모두", "나만"]);
                  for (const g of m.groupHeads) expect([g.size, g.weight], `${tag} head type`).toEqual(["15px", "700"]);
                  expect(m.rowCount, `${tag} rows`).toBe(6);
                  for (const c of m.controls) expect(c.h, `${tag} control ${c.kind} height`).toBe(36);
                  for (const c of m.controls.filter((x) => x.kind === "readonly")) {
                    expect(c.border, `${tag} readonly border`).toBe(0);
                    expect(c.bg, `${tag} readonly face`).toBe(m.surfaceMutedRgb);
                  }
                  const resting = scene.memory === "summary-unset";
                  expect([m.chipCount, m.bandCount, m.tabDot], `${tag} resting`).toEqual(resting ? [1, 1, 1] : [0, 0, 0]);
                  expect(m.dashed, `${tag} dashed`).toBe(0);
                  expect(m.underlinedLinks, `${tag} underline`).toEqual([]);
                  expect(m.docOverflow, `${tag} overflow`).toBe(false);
                  if (scene.role === "operator") {
                    expect(m.rowButtons, `${tag} key row buttons`).toEqual(["ai-link-check"]);
                    expect(m.controls.some((c) => c.kind === "select"), `${tag} operator selects`).toBe(true);
                  } else {
                    expect(m.keyText, `${tag} no key value`).toBe(false);
                    expect(m.rowButtons, `${tag} no key row`).toBeNull();
                  }
                  if (scene.width === 900) {
                    for (const r of m.rowGeom) expect(r.twoLayers, `${tag} ${r.id} two layers`).toBe(true);
                  } else {
                    for (const r of m.rowGeom) expect(r.sideBySide, `${tag} ${r.id} side by side`).toBe(true);
                  }
                  if (captureDir) {
                    const { mkdirSync, writeFileSync } = await import("node:fs");
                    mkdirSync(captureDir, { recursive: true });
                    const name = `${engineName}-${scene.role}-${scene.memory}-${scene.width}-${scheme}`;
                    await page.screenshot({ path: join(captureDir, `${name}.png`), fullPage: true });
                    writeFileSync(join(captureDir, `${name}.json`), JSON.stringify(m, null, 2));
                  }
                } finally {
                  await ctx.close();
                }
              }
            }
          } finally {
            await browser.close();
          }
        },
        180_000
      );

      it(
        `${engineName}: 좁은 폭(390 · 320) × 한국어 · 영어 × 밝게 · 어둡게 밑줄 탭 넘침 4항목 · 갈매기 휠 실측 (#6582)`,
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
            for (const scheme of ["light", "dark"] as const) {
              for (const locale of ["ko-KR", "en-US"] as const) {
                for (const width of [390, 320] as const) {
                  const tag = `${engineName} ${scheme}@${width} ${locale}`;
                  const ctx = await browser.newContext({
                    viewport: { width, height: 844 },
                    colorScheme: scheme,
                    locale,
                    reducedMotion: "reduce",
                  });
                  try {
                    const page = await ctx.newPage();
                    const pageErrors: string[] = [];
                    page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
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
                        body: shellPageHtml(css, scheme, "operator", "/ai", "summary-unset", {
                          locale,
                        }),
                      });
                    });
                    await page.goto("http://oort.test/", { waitUntil: "load" });
                    await page.waitForFunction(
                      () => Boolean((window as unknown as { __aiHubMounted?: boolean }).__aiHubMounted),
                      undefined,
                      { timeout: 5_000 }
                    );
                    await page.waitForSelector('[data-testid="ai-hub-tab-teamKeys"] [data-underline-tab-dot]', {
                      timeout: 5_000,
                    });
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );

                    // (1) 갈매기 뒤 글자 조각 0(16px 0% 투명 구획) · 갈매기 클릭 비이동 · 표시 점 비흐림
                    const initial = await page.evaluate(() => {
                      const nav = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                      const strip = nav.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const endChevron = nav.querySelector<HTMLElement>('[data-underline-tab-overflow="end"]');
                      const cs = getComputedStyle(strip);
                      const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                      const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                      const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                      const maskClearPx = stops.length >= 2 ? stops[0]! : 0;
                      const maskFadePx = stops.length >= 2 ? stops[1]! : (stops[0] ?? 0);
                      const sr = strip.getBoundingClientRect();
                      const cr = endChevron?.getBoundingClientRect() ?? null;
                      const cx = cr ? cr.left + cr.width / 2 : 0;
                      const cy = cr ? cr.top + cr.height / 2 : 0;
                      const hit = cr ? document.elementFromPoint(cx, cy) : null;
                      const dot = nav.querySelector<HTMLElement>(
                        '[data-testid="ai-hub-tab-teamKeys"] [data-underline-tab-dot]'
                      );
                      const dr = dot?.getBoundingClientRect() ?? null;
                      return {
                        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                        scrollWidth: strip.scrollWidth,
                        clientWidth: strip.clientWidth,
                        fade: strip.getAttribute("data-fade"),
                        fadeTight: strip.getAttribute("data-fade-tight"),
                        maskClearPx,
                        maskFadePx,
                        stripLeft: sr.left,
                        stripRight: sr.right,
                        chevronRect: cr ? { left: cr.left, right: cr.right, width: cr.width } : null,
                        chevronCenter: cr ? { cx, cy } : null,
                        hitInsideChevron: Boolean(hit?.closest('[data-underline-tab-overflow="end"]')),
                        hitInsideTab: Boolean(hit?.closest("a[data-underline-tab]")),
                        dotRight: dr?.right ?? null,
                        allDots: [...nav.querySelectorAll<HTMLElement>("[data-underline-tab-dot]")].map((d) => {
                          const q = d.getBoundingClientRect();
                          return { left: q.left, right: q.right };
                        }),
                        dotSize: dr ? [Math.round(dr.width), Math.round(dr.height)] : null,
                      };
                    });

                    expect(pageErrors, `${tag} errors`).toEqual([]);
                    expect(initial.docOverflow, `${tag} docOverflow`).toBe(false);
                    expect(initial.scrollWidth, `${tag} overflows`).toBeGreaterThan(initial.clientWidth);
                    expect(initial.fade, `${tag} initial fade`).toBe("end");
                    expect(Math.abs(initial.maskClearPx - 16), `${tag} maskClearPx=16`).toBeLessThanOrEqual(0.5);
                    // 기대 흐림 폭은 점의 실제 위치로 시험이 정한다(제품의 data-fade-tight를 읽지 않는다, #6582 M2).
                    const wantInitialFade = initial.allDots.some(
                      (d) => d.right > initial.stripRight - 24 - 1 && d.left < initial.stripRight - 16
                    )
                      ? 16
                      : 24;
                    expect(
                      Math.abs(initial.maskFadePx - wantInitialFade),
                      `${tag} maskFadePx=${wantInitialFade}`
                    ).toBeLessThanOrEqual(0.5);
                    expect(initial.chevronRect, `${tag} end chevron`).not.toBeNull();
                    expect(
                      initial.chevronRect!.left,
                      `${tag} end chevron inside clear zone`
                    ).toBeGreaterThanOrEqual(initial.stripRight - initial.maskClearPx - 0.5);
                    expect(initial.chevronRect!.right, `${tag} end chevron right`).toBeLessThanOrEqual(
                      initial.stripRight + 0.5
                    );
                    expect(initial.hitInsideChevron, `${tag} chevron hit`).toBe(true);
                    expect(initial.hitInsideTab, `${tag} chevron blocks tab`).toBe(false);
                    expect(initial.dotSize, `${tag} dot 6x6`).toEqual([6, 6]);
                    if (
                      initial.dotRight !== null &&
                      initial.dotRight <= initial.stripRight - initial.maskClearPx + 0.5
                    ) {
                      expect(
                        initial.dotRight,
                        `${tag} visible dot outside fade`
                      ).toBeLessThanOrEqual(initial.stripRight - initial.maskFadePx + 0.5);
                    }

                    // 끝 갈매기를 눌러도 탭이 바뀌지 않고 줄도 움직이지 않는다
                    await page.mouse.click(initial.chevronCenter!.cx, initial.chevronCenter!.cy);
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );
                    const afterChevronClick = await page.evaluate(() => {
                      const strip = document.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      return {
                        activeId:
                          strip
                            .querySelector<HTMLElement>('[aria-current="page"]')
                            ?.getAttribute("data-underline-tab") ?? null,
                        scrollLeft: strip.scrollLeft,
                      };
                    });
                    expect(afterChevronClick, `${tag} chevron click no-op`).toEqual({
                      activeId: "overview",
                      scrollLeft: 0,
                    });

                    // 끝 갈매기 위 세로 휠이 탭 줄을 움직인다(#6582 Acceptance 2)
                    await page.mouse.move(initial.chevronCenter!.cx, initial.chevronCenter!.cy);
                    await page.mouse.wheel(0, 48);
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );
                    const afterChevronWheel = await page.evaluate(
                      () => document.querySelector<HTMLElement>("[data-underline-tab-strip]")!.scrollLeft
                    );
                    expect(afterChevronWheel, `${tag} chevron wheel scrolls`).toBeGreaterThan(0);

                    // (2) 표시 점이 흐림 띠(16..24px)에 걸려도 data-fade-tight가 흐림을 16px로 물려 흐려지지 않는다
                    const tightCheck = await page.evaluate(() => {
                      const nav = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                      const strip = nav.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const dot = [...nav.querySelectorAll<HTMLElement>("[data-underline-tab-dot]")].at(-1)!;
                      const sr = strip.getBoundingClientRect();
                      const dr = dot.getBoundingClientRect();
                      const dotEndContent = strip.scrollLeft + (dr.right - sr.left);
                      const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
                      const desired = Math.max(0, Math.min(max, Math.round(dotEndContent - (sr.width - 20))));
                      strip.scrollLeft = desired;
                      strip.dispatchEvent(new Event("scroll"));
                      return { desired, max };
                    });
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );
                    const dotGuardSnap = await page.evaluate(() => {
                      const nav = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                      const strip = nav.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const dot = [...nav.querySelectorAll<HTMLElement>("[data-underline-tab-dot]")].at(-1)!;
                      const cs = getComputedStyle(strip);
                      const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                      const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                      const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                      const calcParts = maskImage.split("calc(").slice(1);
                      const endFadeFromCalc = Number(calcParts[0]?.match(/(\d+(?:\.\d+)?)px/)?.[1] ?? 0);
                      const endClearFromCalc = Number(calcParts[1]?.match(/(\d+(?:\.\d+)?)px/)?.[1] ?? 0);
                      const isBoth = strip.getAttribute("data-fade") === "both";
                      const maskClearPx = isBoth ? endClearFromCalc : (stops[0] ?? 0);
                      const maskEndFadePx = isBoth ? endFadeFromCalc : (stops[1] ?? stops[0] ?? 0);
                      const sr = strip.getBoundingClientRect();
                      const dr = dot.getBoundingClientRect();
                      return {
                        fadeTight: strip.getAttribute("data-fade-tight"),
                        maskClearPx,
                        maskEndFadePx,
                        dotRight: dr.right,
                        stripRight: sr.right,
                      };
                    });
                    // 점이 끝 흐림 띠(stripRight-24..-16)에 실제로 놓였는지 먼저 단정한다. 못 놓으면 건너뛰지 않고 실패(#6582 M1).
                    expect(
                      dotGuardSnap.dotRight >= dotGuardSnap.stripRight - 24 &&
                        dotGuardSnap.dotRight <= dotGuardSnap.stripRight - 16,
                      `${tag} dot placed in end fade band ${JSON.stringify({ tightCheck, dotGuardSnap })}`
                    ).toBe(true);
                    {
                      expect(
                        dotGuardSnap.fadeTight === "end" || dotGuardSnap.fadeTight === "both",
                        `${tag} dot triggers fade-tight`
                      ).toBe(true);
                      expect(
                        Math.abs(dotGuardSnap.maskClearPx - 16),
                        `${tag} tight maskClearPx=16`
                      ).toBeLessThanOrEqual(0.5);
                      expect(
                        Math.abs(dotGuardSnap.maskEndFadePx - 16),
                        `${tag} tight maskEndFadePx=16`
                      ).toBeLessThanOrEqual(0.5);
                      expect(
                        dotGuardSnap.dotRight,
                        `${tag} dot stays outside tight fade`
                      ).toBeLessThanOrEqual(dotGuardSnap.stripRight - dotGuardSnap.maskEndFadePx + 0.5);
                    }

                    // (3) 흐림 밑의 이미 고른 탭(overview)을 다시 누르면 통째로 보이고, 시작 갈매기 클릭은 뚫리지 않는다
                    const reclickSetup = await page.evaluate(() => {
                      const nav = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                      const strip = nav.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const overview = nav.querySelector<HTMLElement>('[data-underline-tab="overview"]')!;
                      const ow = overview.getBoundingClientRect().width;
                      strip.scrollLeft = Math.max(10, Math.floor(ow * 0.4));
                      strip.dispatchEvent(new Event("scroll"));
                      return { scrollLeftBefore: strip.scrollLeft };
                    });
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );
                    const startCheck = await page.evaluate(() => {
                      const nav = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                      const strip = nav.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const startChevron = nav.querySelector<HTMLElement>('[data-underline-tab-overflow="start"]')!;
                      const overview = nav.querySelector<HTMLElement>('[data-underline-tab="overview"]')!;
                      const sr = strip.getBoundingClientRect();
                      const cr = startChevron.getBoundingClientRect();
                      const or = overview.getBoundingClientRect();
                      const cx = cr.left + cr.width / 2;
                      const cy = cr.top + cr.height / 2;
                      const hit = document.elementFromPoint(cx, cy);
                      const clickableLeft = Math.max(or.left, sr.left + 18);
                      return {
                        stripLeft: sr.left,
                        chevronLeft: cr.left,
                        chevronRight: cr.right,
                        chevronCenter: { cx, cy },
                        hitInsideChevron: Boolean(hit?.closest('[data-underline-tab-overflow="start"]')),
                        hitInsideTab: Boolean(hit?.closest("a[data-underline-tab]")),
                        overviewClick: { x: (clickableLeft + or.right) / 2, y: or.top + or.height / 2 },
                      };
                    });
                    expect(startCheck.chevronLeft, `${tag} start chevron left`).toBeGreaterThanOrEqual(
                      startCheck.stripLeft - 0.5
                    );
                    expect(startCheck.chevronRight, `${tag} start chevron inside clear zone`).toBeLessThanOrEqual(
                      startCheck.stripLeft + 16.5
                    );
                    expect(startCheck.hitInsideChevron, `${tag} start chevron hit`).toBe(true);
                    expect(startCheck.hitInsideTab, `${tag} start chevron blocks tab`).toBe(false);

                    // 시작 갈매기 클릭 → scrollLeft 불변
                    await page.mouse.click(startCheck.chevronCenter.cx, startCheck.chevronCenter.cy);
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );
                    const afterStartChevron = await page.evaluate(
                      () => document.querySelector<HTMLElement>("[data-underline-tab-strip]")!.scrollLeft
                    );
                    expect(
                      Math.abs(afterStartChevron - reclickSetup.scrollLeftBefore),
                      `${tag} start chevron click no-op`
                    ).toBeLessThanOrEqual(0.5);

                    // 갈매기 바깥 overview 재클릭 → scrollLeft=0 · fade="end"로 통째 노출
                    await page.mouse.click(startCheck.overviewClick.x, startCheck.overviewClick.y);
                    await page.evaluate(
                      () =>
                        new Promise((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(resolve))
                        )
                    );
                    const afterReclick = await page.evaluate(() => {
                      const strip = document.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const overview = strip.querySelector<HTMLElement>('[data-underline-tab="overview"]')!;
                      return {
                        activeId:
                          strip
                            .querySelector<HTMLElement>('[aria-current="page"]')
                            ?.getAttribute("data-underline-tab") ?? null,
                        scrollLeft: strip.scrollLeft,
                        fade: strip.getAttribute("data-fade"),
                        tabLeft: overview.getBoundingClientRect().left,
                        stripLeft: strip.getBoundingClientRect().left,
                      };
                    });
                    expect(afterReclick.activeId, `${tag} reclick stays overview`).toBe("overview");
                    expect(afterReclick.scrollLeft, `${tag} reclick reveals overview`).toBeLessThanOrEqual(0.5);
                    expect(afterReclick.fade, `${tag} reclick fade=end`).toBe("end");
                    expect(afterReclick.tabLeft, `${tag} reclick tabLeft`).toBeGreaterThanOrEqual(
                      afterReclick.stripLeft - 0.5
                    );
                  } finally {
                    await ctx.close();
                  }
                }
              }
            }
          } finally {
            await browser.close();
          }
        },
        180_000
      );
    }
  }
);
