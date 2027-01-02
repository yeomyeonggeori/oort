import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets, setColorScheme } from "@/testing/browserRig";
import { waitForReactRender } from "@/testing/waitForSettle";

// =============================================================================
// AI 화면 세 탭(에이전트 · 외부 연결 · 내 도구) 실제 브라우저 실측 (시안 10 H6 · H7 · H8, #6752).
//
// 뼈대 실측(`aiHubRoute.browser.test.ts`)과 같은 묶음 방식(제품 `AiHubRoute` + `tokens.css` 컴파일 결과를 esbuild로
// 묶어 실제 엔진에 올리고 가짜 서버 답을 준다)으로, 운영자 · 멤버(403) × 밝게 · 어둡게 × 창 900 · 1440에서 잰다:
//   (1) 명부: 한 카드 안 · 줄 높이 ≥ 52 · 줄마다 링크 1 · 줄의 오른쪽 끝(상태 칸)을 눌러도 그 링크가 잡힘(줄 전체) ·
//       열 머리 5 · 칩 높이 20 / 모서리 10 · 이름 14 / 600 · 밑줄 글 링크 0. 에이전트 0명 답에서 빈 상태 1 · 주 단추 1.
//   (2) 외부 연결: 구획 카드(운영자 4) 모서리 20 · 안쪽 14 · 줄 3 · 줄 높이 ≥ 52 · 밑줄 글 링크 0.
//   (3) 내 도구(브라우저): 「나만」 띠 1 · 주 단추 「데스크탑 앱 받기」 1 · 로그인 단추 0 · 카드 넷.
// 환경 변수 `AIHUB_PANES_SHOT_DIR`가 있으면 장면마다 캡처를 그 폴더에 남긴다(없으면 찍지 않는다).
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
    brain: "team_key",
    callableBy: "everyone",
    paused: false,
  },
  {
    id: "00000000-0000-7000-8000-000000000303",
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "운영자의 구독 도우미",
    handle: "operator-codex",
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
    brain: "subscription",
    callableBy: "owner_only",
    hostOnline: false,
    ownerHumanId: OPERATOR_ID,
    owner: { id: OPERATOR_ID, displayName: "워크스페이스 운영자" },
    paused: false,
  },
  {
    id: "00000000-0000-7000-8000-000000000304",
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "바깥 도우미",
    handle: "outside",
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
    brain: "external",
    callableBy: "everyone",
    paused: true,
  },
];
const EMPTY_AGENTS = rootEl.getAttribute("data-empty-agents") === "1";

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
  // 키 목록의 길을 모르는 옛 서버(#8099).
  if (pathname.startsWith("/v1/provider/keys")) return jsonRes({ error: { message: "not found" } }, 404);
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
      schema: "momo.default_ai.v0",
      teamAgent: null,
      summary: null,
      guardrail: null,
    });
  }
  if (pathname.endsWith("/members") || pathname.endsWith("/roster")) {
    return jsonRes({ members: EMPTY_AGENTS ? MEMBERS.filter((m) => m.kind !== "agent") : MEMBERS });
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
      sourcefile: "ai-hub-panes.harness.tsx",
    },
    bundle: true,
    minify: true,
    write: false,
    outfile: "ai-hub-panes-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl", ".css": "empty" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    banner: { js: "globalThis.__emptyGlob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("http://oort.test/ai-hub-panes-harness.js"),
      "import.meta.glob": "globalThis.__emptyGlob",
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("ai-hub-route harness bundle produced no JS output");
  return js;
}

function shellPageHtml(
  scheme: "light" | "dark",
  role: "operator" | "member",
  initialPath: string,
  memoryMode: "on" | "summary-unset" | "paused" | "paused-unset" | "off" | "off-unset" | "absent" = "on",
  options: { locale?: "ko-KR" | "en-US"; delayProviderLink?: boolean; emptyAgents?: boolean } = {}
): string {
  const locale = options.locale ?? "ko-KR";
  const lang = locale === "en-US" ? "en" : "ko";
  const delayAttr =
    (options.delayProviderLink ? ' data-delay-provider-link="1"' : "") + (options.emptyAgents ? ' data-empty-agents="1"' : "");
  return `<!doctype html><html lang="${lang}" data-theme="${scheme}" data-palette="dawn"><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><style>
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

const CSS_FILES = [
  "src/features/aiHub/CreateAgentFlow.tsx",
  "src/features/aiHub/MyPersonalKeysSection.tsx",
  "src/features/aiHub/tools/PersonalAgentRow.tsx",
  "src/features/aiHub/tools/toolCardParts.tsx",
  "src/design/ui/state-word.tsx",
  "src/features/hostedAgents/PersonalAssistantsList.tsx",
  "src/design/ui/switch.tsx",
  "src/design/ui/dialog.tsx",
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
];


const SHOT_DIR = process.env.AIHUB_PANES_SHOT_DIR?.trim() || null;

describe.skipIf(ACTIVE_ENGINES.length === 0)("AI 화면 세 탭 실제 브라우저 실측 (시안 10 H6 · H7 · H8, #6752)", () => {
  for (const engineName of ACTIVE_ENGINES) {
    it(`${engineName}: 명부 · 외부 연결 · 내 도구 — 운영자/멤버 × 밝게/어둡게 × 900 · 1440`, async () => {
      // `[&_svg]:size-*`는 아래 낱말 추출(`&` 제외)이 못 집으므로 직접 넣는다(실제 빌드는 소스 전체를 훑는다).
      const candidates = new Set<string>([
        "bg-canvas", "bg-surface", "text-ink", "app-pane", "route-region", "flex", "min-h-0", "min-w-0", "flex-1", "flex-col",
        "[&_svg]:size-3", "[&_svg]:size-4", "[&_svg]:shrink-0",
      ]);
      for (const rel of CSS_FILES) {
        const src = readFileSync(join(WEB_ROOT, rel), "utf8");
        for (const tok of quotedClassTokens(src)) candidates.add(tok);
      }
      const [css, harnessJs] = await Promise.all([compileTokensCss(candidates), buildHarnessJs()]);
      if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
      const htmlPages = new Map<string, string>();
      let htmlNonce = 0;
      const staticServer = await serveStaticAssets((pathname) => {
        if (pathname === "/harness.js") {
          return { body: harnessJs, contentType: "application/javascript; charset=utf-8" };
        }
        if (pathname === "/styles.css") {
          return { body: css, contentType: "text/css; charset=utf-8" };
        }
        const html = htmlPages.get(pathname);
        return html !== undefined ? { body: html, contentType: "text/html; charset=utf-8" } : null;
      });
      const browser = await acquireBrowser(engineName);
      const sharedCtx = await browser.newContext({ viewport: { width: 900, height: 900 }, locale: "ko-KR" });
      const report: Record<string, unknown> = {};
      try {
        const open = async (
          role: "operator" | "member",
          path: string,
          marker: string,
          opts: { emptyAgents?: boolean } = {}
        ) => {
          const page = await sharedCtx.newPage();
          await page.setViewportSize({ width: 900, height: 900 });
          await page.emulateMedia({ colorScheme: "light" });
          const pageErrors: string[] = [];
          page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
          const routePath = `/scene/${++htmlNonce}`;
          htmlPages.set(routePath, shellPageHtml("light", role, path, "on", { emptyAgents: opts.emptyAgents }));
          try {
            await page.goto(`${staticServer.origin}${routePath}`, { waitUntil: "load" });
          } finally {
            htmlPages.delete(routePath);
          }
          await page.waitForSelector(`[data-testid="${marker}"]`, { timeout: 8000, state: "attached" }).catch(async (err) => {
            const text = await page.evaluate(() => document.body.innerHTML.slice(0, 3000));
            const mountErr = await page.evaluate(() => (window as unknown as { __aiHubError?: string }).__aiHubError ?? null);
            throw new Error(`${String(err)}\nbody: ${text}\nmountErr: ${mountErr}\npageErrors: ${pageErrors.join(" | ")}`);
          });
          await waitForReactRender(page);
          expect(pageErrors, `${engineName} ${role} ${path} errors`).toEqual([]);
          return { page, pageErrors, close: () => page.close() };
        };
        const shot = async (page: import("playwright").Page, name: string) => {
          if (!SHOT_DIR) return;
          await page.screenshot({ path: join(SHOT_DIR, `${engineName}-${name}.png`), fullPage: true });
        };

        for (const role of ["operator", "member"] as const) {
          // (1) 명부
          {
            const { page, pageErrors, close } = await open(role, "/ai/agents", "ai-agents-table");
            try {
              for (const scheme of ["light", "dark"] as const) {
                await setColorScheme(page, scheme);
                for (const width of [900, 1440]) {
                  await page.setViewportSize({ width, height: 900 });
                  await waitForReactRender(page);
                  const tag = `${role}-${scheme}-${width}`;
                  const snap = await page.evaluate(() => {
                    const pane = document.querySelector('[data-testid="ai-hub-pane-agents"]') as HTMLElement;
                    const rows = [...pane.querySelectorAll<HTMLElement>("tbody tr[data-agent-id]")];
                    const rowFacts = rows.map((row) => {
                      // 묶음 이름이 서면서(#8108) 좁은 폭의 끝 줄은 창 아래에 있다: 보이는 자리에서 누른다.
                      row.scrollIntoView({ block: "center" });
                      const r = row.getBoundingClientRect();
                      const links = row.querySelectorAll("a");
                      const status = row.querySelector('[data-testid^="ai-agent-status-"]') as HTMLElement;
                      const sr = status.getBoundingClientRect();
                      const hit = document.elementFromPoint(sr.right - 4, sr.top + sr.height / 2);
                      const name = links[0] as HTMLElement;
                      const ns = getComputedStyle(name);
                      return {
                        height: Math.round(r.height * 10) / 10,
                        links: links.length,
                        hitIsRowLink: hit !== null && hit.closest("a") === links[0],
                        nameSize: ns.fontSize,
                        nameWeight: ns.fontWeight,
                      };
                    });
                    const chips = [...pane.querySelectorAll<HTMLElement>("tbody [data-status-chip]")].map((c) => {
                      const s = getComputedStyle(c);
                      return {
                        h: Math.round(c.getBoundingClientRect().height * 10) / 10,
                        radius: s.borderTopLeftRadius,
                        text: c.textContent,
                        lineHeight: s.lineHeight,
                      };
                    });
                    const card = pane.querySelector("[data-ui-card]") as HTMLElement;
                    const underlined = [...pane.querySelectorAll("a")].filter((a) => getComputedStyle(a).textDecorationLine.includes("underline")).length;
                    return {
                      rows: rowFacts,
                      chips,
                      cardRadius: card ? getComputedStyle(card).borderTopLeftRadius : null,
                      tableInCard: Boolean(card?.querySelector("table")),
                      heads: pane.querySelectorAll("thead th[scope='col']").length,
                      wide: pane.querySelector("[data-wide]") !== null,
                      underlined,
                      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                    };
                  });
                  report[`agents-${tag}`] = snap;
                  expect(pageErrors, `${engineName} ${tag} errors`).toEqual([]);
                  expect(snap.rows.length, tag).toBe(3);
                  for (const row of snap.rows) {
                    expect(row.height, `${tag} row height`).toBeGreaterThanOrEqual(52);
                    expect(row.links, tag).toBe(1);
                    expect(row.hitIsRowLink, `${tag} 줄 전체가 링크`).toBe(true);
                    expect(row.nameWeight, tag).toBe("600");
                    expect(row.nameSize, tag).toBe("14px");
                  }
                  for (const chip of snap.chips) {
                    expect(chip.h, `${tag} chip height ${JSON.stringify(chip)}`).toBe(20);
                    expect(chip.radius, tag).toBe("10px");
                  }
                  // 뜻이 있는 상태만 칩이다(#8108): 부를 수 있는 사람은 글자로 열에 선다.
                  expect(snap.chips.length, tag).toBeGreaterThanOrEqual(2);
                  expect(snap.cardRadius, tag).toBe("20px");
                  expect(snap.tableInCard, tag).toBe(true);
                  expect(snap.heads, tag).toBe(5);
                  expect(snap.underlined, tag).toBe(0);
                  expect(snap.overflowX, tag).toBeLessThanOrEqual(0);
                  await shot(page, `agents-${tag}`);
                  if (role === "operator" && scheme === "light") {
                    // 줄 링크의 초점 고리: 링크 자신의 외곽선 대신 줄을 덮는 `::after` 상자에 선다.
                    await page.focus("[data-agent-link]");
                    const ring = await page.evaluate(() => {
                      const a = document.querySelector("[data-agent-link]") as HTMLElement;
                      const after = getComputedStyle(a, "::after");
                      return { width: after.outlineWidth, style: after.outlineStyle, focused: document.activeElement === a };
                    });
                    report[`agents-focus-${tag}`] = ring;
                    expect(ring.focused, tag).toBe(true);
                    expect(ring.style, `${tag} focus ring`).not.toBe("none");
                    expect(ring.width, tag).not.toBe("0px");
                    // 탭 안에 머리 단추가 따로 없으므로, 이 탭에 서 있을 때 화면 머리 「에이전트 만들기」가 창을 연다(두 번째도).
                    for (let i = 0; i < 2; i += 1) {
                      await page.click('[data-testid="ai-hub-create-agent"]');
                      await page.waitForSelector('[data-testid="create-agent-chooser"]', { timeout: 5000 });
                      await pressEscapeWhenReady(page);
                      await page.waitForSelector('[data-testid="create-agent-chooser"]', { state: "detached", timeout: 5000 });
                    }
                  }
                }
              }
            } finally {
              await close();
            }
          }
          // (2) 외부 연결
          {
            const { page, pageErrors, close } = await open(role, "/ai/external", "ai-external-cards");
            try {
              for (const scheme of ["light", "dark"] as const) {
                await setColorScheme(page, scheme);
                for (const width of [900, 1440]) {
                  await page.setViewportSize({ width, height: 900 });
                  await waitForReactRender(page);
                  const tag = `${role}-${scheme}-${width}`;
                  const snap = await page.evaluate(() => {
                    const cards = [...document.querySelectorAll<HTMLElement>('[data-external-kind="card"]')].map((c) => {
                      const s = getComputedStyle(c);
                      return { radius: s.borderTopLeftRadius, padding: s.paddingTop, left: Math.round(c.getBoundingClientRect().left) };
                    });
                    const rows = [...document.querySelectorAll<HTMLElement>('[data-external-kind="row"]')].map((r) =>
                      Math.round(r.getBoundingClientRect().height * 10) / 10
                    );
                    const chips = [...document.querySelectorAll<HTMLElement>('[data-testid^="ai-external-chip-"]')].map((c) => ({
                      id: c.getAttribute("data-testid"),
                      text: c.textContent,
                      h: Math.round(c.getBoundingClientRect().height * 10) / 10,
                    }));
                    const underlined = [...document.querySelectorAll('[data-testid="ai-hub-content"] a')].filter((a) =>
                      getComputedStyle(a).textDecorationLine.includes("underline")
                    ).length;
                    return { cards, rows, chips, columns: new Set(cards.map((c) => c.left)).size, underlined };
                  });
                  report[`external-${tag}`] = snap;
                  expect(pageErrors, `${engineName} ${tag} errors`).toEqual([]);
                  expect(snap.cards.length, tag).toBe(4);
                  for (const c of snap.cards) {
                    expect(c.radius, tag).toBe("20px");
                    expect(c.padding, tag).toBe("14px");
                  }
                  expect(snap.rows.length, tag).toBe(3);
                  for (const h of snap.rows) expect(h, `${tag} row`).toBeGreaterThanOrEqual(52);
                  expect(snap.underlined, tag).toBe(0);
                  // 개수 칩은 없다(#8108): 못 읽은 갈래만 칩이 서고, 가짜 답은 모두 읽히거나 403이다.
                  expect(snap.chips, tag).toEqual([]);
                  await shot(page, `external-${tag}`);
                }
              }
            } finally {
              await close();
            }
          }
          // (3) 내 도구(브라우저)
          {
            const { page, pageErrors, close } = await open(role, "/ai/accounts", "tool-cards");
            try {
              for (const scheme of ["light", "dark"] as const) {
                await setColorScheme(page, scheme);
                for (const width of [900, 1440]) {
                  await page.setViewportSize({ width, height: 900 });
                  await waitForReactRender(page);
                  const tag = `${role}-${scheme}-${width}`;
                  const snap = await page.evaluate(() => {
                    const pane = document.querySelector('[data-testid="ai-tools-pane"]') as HTMLElement;
                    const primaries = [...pane.querySelectorAll<HTMLElement>("a, button")].filter((el) => el.className.includes("bg-primary"));
                    const band = pane.querySelector('[data-testid="my-tools-only-me"]') as HTMLElement;
                    return {
                      bands: pane.querySelectorAll('[data-testid="my-tools-only-me"]').length,
                      bandBg: band ? getComputedStyle(band).backgroundColor : null,
                      primaries: primaries.map((el) => el.getAttribute("data-testid")),
                      logins: pane.querySelectorAll('[data-testid$="-login"]').length,
                      cards: pane.querySelectorAll('[data-testid="tool-cards"] > li').length,
                      columns: new Set(
                        [...pane.querySelectorAll<HTMLElement>('[data-testid="tool-cards"] > li')].map((li) => Math.round(li.getBoundingClientRect().left))
                      ).size,
                    };
                  });
                  report[`tools-${tag}`] = snap;
                  expect(pageErrors, `${engineName} ${tag} errors`).toEqual([]);
                  expect(snap.bands, tag).toBe(1);
                  expect(snap.primaries, tag).toEqual(["ai-accounts-get-app"]);
                  expect(snap.logins, tag).toBe(0);
                  expect(snap.cards, tag).toBe(4);
                  await shot(page, `tools-${tag}`);
                }
              }
            } finally {
              await close();
            }
          }
        }
        // 빈 상태(운영자, 900)
        {
          const { page, pageErrors, close } = await open("operator", "/ai/agents", "ai-agents-empty", { emptyAgents: true });
          try {
            for (const scheme of ["light", "dark"] as const) {
              await setColorScheme(page, scheme);
              const snap = await page.evaluate(() => {
                const pane = document.querySelector('[data-testid="ai-hub-pane-agents"]') as HTMLElement;
                const card = pane.querySelector('[data-testid="ai-agents-empty-card"]') as HTMLElement;
                const s = getComputedStyle(card);
                const tile = card.querySelector("span[aria-hidden]") as HTMLElement;
                return {
                  empties: pane.querySelectorAll('[data-testid="ai-agents-empty"]').length,
                  primariesInPane: [...pane.querySelectorAll<HTMLElement>("a, button")].filter((el) => el.className.includes("bg-primary")).length,
                  padTop: s.paddingTop,
                  tile: Math.round(tile.getBoundingClientRect().width),
                };
              });
              report[`agents-empty-${scheme}`] = snap;
              expect(pageErrors, `${engineName} empty ${scheme} errors`).toEqual([]);
              expect(snap.empties).toBe(1);
              expect(snap.primariesInPane).toBe(1);
              expect(snap.tile).toBe(44);
              await shot(page, `agents-empty-operator-${scheme}-900`);
            }
          } finally {
            await close();
          }
        }
      } finally {
        await sharedCtx.close();
        await browser.close();
        await staticServer.close();
        if (SHOT_DIR) {
          const { writeFileSync } = await import("node:fs");
          writeFileSync(join(SHOT_DIR, `${engineName}-measured.json`), JSON.stringify(report, null, 2));
        }
      }
    }, 240_000);
  }
});
