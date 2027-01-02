import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// AI 개요 맨 위 「챙길 것」 실제 브라우저 실측 (시안 10 H2, #6742).
//
// 실제 제품 `AiHubRoute`(개요 · Hermes 카드 · 「챙길 것」)와 `tokens.css` 컴파일 결과를 esbuild로 묶어
// 가짜 서버 답으로 그리고, 계산된 값을 잰다. 창 900 × 밝게 · 어둡게 × 운영자 · 멤버(403) × 줄 0 · 1 · 2.
//   - 줄 0: 요약 설정 있음 · 브라우저 → 카드 0
//   - 줄 1: 요약 빔 · 브라우저 → 카드 1 · 수 칩 「1」(운영자: 「AI 고르기」 1 / 멤버: 단추 0 · 글 1)
//   - 줄 2: 요약 빔 · 데스크탑 감지 견본(design 빌드의 `?aiProbe=claude-ready` — Codex 로그인 풀림) → 수 칩 「2」
//     데스크탑 앱 자체가 아니라 design 캡처 빌드의 감지 견본이다(맥 앱 실측은 따로).
//   - 띠: 모서리 14 · 안쪽 10 × 12 · 아이콘 16 · 글 14 + 보조 12. 주 단추 수는 줄 0일 때와 같다.
//   - 카드는 본문 맨 위(같은 서버 Hermes 카드보다 앞) · 가로 넘침 0 · 콘솔 오류 0.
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
const HERMES_ID = "00000000-0000-7000-8000-000000000301";
const TEAM_AGENT_ID = "00000000-0000-7000-8000-000000000302";
const EXT_AGENT_ID = "00000000-0000-7000-8000-000000000303";
const PERSONAL_AGENT_ID = "00000000-0000-7000-8000-000000000304";

const rootEl = document.getElementById("root")!;
const scene = rootEl.getAttribute("data-scene") ?? "overview";
const role = rootEl.getAttribute("data-role") === "member" ? "member" : "operator";
const lang = rootEl.getAttribute("data-lang") === "en-US" ? "en-US" : "ko-KR";
const cohostedError = false;
const summaryConfigured = rootEl.getAttribute("data-summary") !== "unset";
const requests: string[] = [];
(window as unknown as { __requests6742?: string[] }).__requests6742 = requests;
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
    id: HERMES_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "Hermes",
    handle: "hermes",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
  {
    id: TEAM_AGENT_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "팀 도우미",
    handle: "team-helper",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
  {
    id: EXT_AGENT_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "외부 도우미",
    handle: "external-helper",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
  {
    id: PERSONAL_AGENT_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "개인 도우미",
    handle: "personal-helper",
    ownerHumanId: OPERATOR_ID,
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
  requests.push(pathname);

  if (pathname.endsWith("/cohosted-agent")) {
    if (!isOperator) return forbiddenRes();
    if (cohostedError) {
      return jsonRes({ error: { code: "internal", message: "cohosted unavailable" } }, 500);
    }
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
  if (pathname.endsWith("/cohosted-agent/models")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({
      schema: "momo.cohosted_agent.models.v0",
      agentId: HERMES_ID,
      pinned: true,
      current: { provider: "openai-codex", model: "gpt-5.6-sol" },
      providers: [
        {
          provider: "openai-codex",
          models: [{ id: "gpt-5.6-sol", featured: true, current: true }],
        },
        {
          provider: "anthropic",
          models: [{ id: "claude-sonnet-5-5", featured: true, current: false }],
        },
      ],
    });
  }
  if (pathname.includes("/model-login")) {
    return forbiddenRes();
  }
  // 키 목록의 길을 모르는 옛 서버(#8099).
  if (pathname.startsWith("/v1/provider/keys")) return jsonRes({ error: { message: "not found" } }, 404);
  if (pathname.endsWith("/provider/link")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({
      schema: "momo.provider_link.v0",
      configured: true,
      source: "database",
      mode: "external-hermes",
      format: "anthropic",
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
  if (pathname.endsWith("/roster") || pathname.endsWith("/members")) {
    return jsonRes({ members: MEMBERS });
  }
  if (pathname.endsWith("/channels")) {
    return jsonRes({ channels: [] });
  }
  if (pathname.endsWith("/hosted-agent-connections")) {
    if (!isOperator) return forbiddenRes();
    return jsonRes({
      connections: [
        {
          id: "hc-ext",
          agentMemberId: EXT_AGENT_ID,
          status: "active",
          authMode: "bearer",
          audience: "https://oort.test",
          approvedChannelIds: [],
          approvedScopes: ["messages:read", "messages:write"],
          createdAtMs: 1_790_000_000_000,
          updatedAtMs: 1_790_000_000_000,
          invocationScope: "workspace",
        },
        {
          id: "hc-personal",
          agentMemberId: PERSONAL_AGENT_ID,
          status: "active",
          authMode: "bearer",
          audience: "https://oort.test",
          approvedChannelIds: [],
          approvedScopes: ["messages:read", "messages:write"],
          createdAtMs: 1_790_000_000_000,
          updatedAtMs: 1_790_000_000_000,
          invocationScope: "owner_only",
          subscriptionHarness: "claude_code",
        },
      ],
    });
  }
  if (pathname.endsWith("/webhooks")) {
    return isOperator ? jsonRes({ installations: [] }) : forbiddenRes();
  }
  if (pathname.endsWith("/event-subscriptions")) {
    return isOperator ? jsonRes({ eventSubscriptions: [] }) : forbiddenRes();
  }
  if (pathname.endsWith("/plugins")) {
    return jsonRes({
      plugins: [
        {
          pluginId: "com.oort.sample-one",
          name: "샘플 앱 하나",
          version: "1.0.0",
          description: "테스트용 앱",
          official: true,
          recommended: true,
          egressDomains: [],
          recommendedFor: [],
          installed: true,
          enabled: true,
        },
        {
          pluginId: "com.oort.sample-two",
          name: "샘플 앱 둘",
          version: "1.0.0",
          description: "테스트용 앱",
          official: true,
          recommended: false,
          egressDomains: [],
          recommendedFor: [],
          installed: true,
          enabled: true,
        },
      ],
    });
  }
  if (pathname.endsWith("/memory/notice")) {
    return jsonRes({
      enabled: true,
      paused: false,
      sending: summaryConfigured,
      resetEpoch: 0,
      summary: summaryConfigured
        ? { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: "gpt-5.4-mini" }
        : { configured: false },
      embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
      sends: ["channel_message_text"],
      neverSends: ["human_direct_messages"],
    });
  }
  if (pathname.endsWith("/work-hosts")) {
    return jsonRes({ hosts: [] });
  }
  return jsonRes({});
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
    member: {
      id: selfId,
      workspaceId: WS,
      kind: "human",
      displayName: isOperator ? "워크스페이스 운영자" : "일반 팀원",
      handle: isOperator ? "operator" : "teammate",
    },
    realtimeWebSocketUrl: "wss://oort.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

async function mount() {
  const catalog = lang === "en-US" ? enCatalog : koCatalog;
  const locale = await createAppLocale(
    {
      readPreference: () => lang,
      writePreference: () => undefined,
      readDevice: () => ({ languages: [lang], timeZone: "Asia/Seoul" }),
    },
    { loadCatalog: async () => catalog, applyLang: () => undefined }
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  createRoot(rootEl).render(
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <SessionProvider value={sessionValue}>
          <ShellNavProvider
            value={{ isMobile: false, drawerOpen: false, openDrawer: () => undefined, closeDrawer: () => undefined }}
          >
            <MemoryRouter initialEntries={["/ai"]}>
              <div className="app-shell">
                <aside className="sidebar-pane" aria-label="sidebar">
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
  (window as unknown as { __mounted6742?: boolean }).__mounted6742 = true;
}

mount().catch((err) => {
  (window as unknown as { __error6742?: string }).__error6742 = String(
    err instanceof Error ? err.stack ?? err.message : err
  );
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
      sourcefile: "ai-hub-attention.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "ai-hub-attention-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl", ".css": "empty" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    banner: { js: "globalThis.__emptyGlob = () => ({});" },
    define: {
      // design 빌드: 내 도구 감지 견본(`readProbeFixture`)이 셸 대신 쓰인다(브라우저 캡처에서 데스크탑 줄을 세우는 길).
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "design", SSR: false }),
      "import.meta.url": JSON.stringify("http://oort.test/ai-hub-attention-harness.js"),
      "import.meta.glob": "globalThis.__emptyGlob",
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("ai-hub-attention harness bundle produced no JS output");
  return js;
}

interface SceneOpts {
  scheme: "light" | "dark";
  role: "operator" | "member";
  rows: 0 | 1 | 2;
}

function pageHtml(css: string, opts: SceneOpts): string {
  return `<!doctype html><html lang="ko" data-theme="${opts.scheme}" data-palette="dawn"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; padding: 0; height: 100%; overflow-x: hidden; }
#root { height: 100%; }
.app-shell { display: grid; height: 100%; grid-template-columns: 1fr; }
.sidebar-pane { display: none; }
@media (width >= 600px) {
  .app-shell {
    grid-template-columns: min(324px, calc(100vw - 306px)) minmax(0, 1fr);
    padding: 8px 8px 8px 0;
    box-sizing: border-box;
    background: var(--canvas-mid);
  }
  .sidebar-pane { display: flex; min-width: 0; }
}
</style></head><body class="bg-canvas-mid text-ink"><div id="root" data-role="${opts.role}" data-lang="ko-KR" data-summary="${opts.rows === 0 ? "set" : "unset"}"></div><script src="/harness.js"></script></body></html>`;
}

const CSS_FILES = [
  "src/app/SidebarDrawerToggle.tsx",
  "src/features/aiHub/AiHubRoute.tsx",
  "src/features/aiHub/AiHubAttention.tsx",
  "src/features/aiHub/AiHubOverview.tsx",
  "src/features/settings/CohostedAgentCard.tsx",
  "src/features/settings/CohostedModelSection.tsx",
  "src/features/settings/aiAccountsParts.tsx",
  "src/features/common/LoadFailureBox.tsx",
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
  "src/design/ui/tooltip.tsx",
];

describe.skipIf(ACTIVE_ENGINES.length === 0)("AI 개요 맨 위 「챙길 것」 실제 브라우저 실측 (시안 10 H2, #6742)", () => {
  for (const engineName of ACTIVE_ENGINES) {
    it(
      `${engineName}: 줄 0 · 1 · 2 × 운영자 · 멤버 × 밝게 · 어둡게, 창 900`,
      async () => {
        const captureDir = process.env.OORT_CAPTURE_6742_DIR?.trim() || null;
        if (captureDir) mkdirSync(captureDir, { recursive: true });
        const measured: Record<string, unknown> = {};
        const candidates = new Set<string>([
          "bg-canvas-mid",
          "bg-sheet",
          "bg-pane",
          "bg-surface",
          "text-ink",
          "app-pane",
          "route-region",
          "flex",
          "min-h-0",
          "min-w-0",
          "flex-1",
          "flex-col",
          // 띠 · 카드 머리 · 칩의 아이콘 크기는 임의 변형(`[&_svg]:size-*`)이라 따옴표 글 줍기에서 빠진다.
          "[&_svg]:size-4",
          "[&_svg]:size-3",
        ]);
        for (const rel of CSS_FILES) {
          for (const tok of quotedClassTokens(readFileSync(join(WEB_ROOT, rel), "utf8"))) candidates.add(tok);
        }
        const [css, harnessJs, playwright] = await Promise.all([
          compileTokensCss(candidates),
          buildHarnessJs(),
          import("playwright"),
        ]);
        const browser = await playwright[engineName].launch({ headless: true });
        try {
          const primaryByRole: Record<string, number[]> = { operator: [], member: [] };
          for (const scheme of ["light", "dark"] as const) {
            for (const role of ["operator", "member"] as const) {
              for (const rows of [0, 1, 2] as const) {
                const opts: SceneOpts = { scheme, role, rows };
                const tag = `${role}/${scheme}/rows${rows}`;
                const ctx = await browser.newContext({
                  viewport: { width: 900, height: 900 },
                  colorScheme: scheme,
                  locale: "ko-KR",
                });
                const page = await ctx.newPage();
                const errors: string[] = [];
                page.on("pageerror", (err) => errors.push(err.stack ?? err.message));
                page.on("console", (msg) => {
                  if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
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
                  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: pageHtml(css, opts) });
                });
                await page.goto(rows === 2 ? "http://oort.test/?aiProbe=claude-ready" : "http://oort.test/", {
                  waitUntil: "load",
                });
                await page.waitForFunction(
                  () =>
                    Boolean(
                      (window as unknown as { __mounted6742?: boolean }).__mounted6742 ||
                        (window as unknown as { __error6742?: string }).__error6742
                    ),
                  undefined,
                  { timeout: 5_000 }
                );
                // 개요가 다 읽힌 뒤(구획 카드 격자 · 기억 카드)에 잰다.
                await page.waitForSelector('[data-testid="ai-hub-card-memory"]', { timeout: 5_000 });
                if (rows > 0) {
                  await page.waitForSelector('[data-testid="ai-hub-attention"]', { timeout: 5_000 });
                  if (role === "operator") {
                    await page.waitForSelector('[data-testid="ai-hub-attention-summary"] button', { timeout: 5_000 });
                  }
                } else {
                  await page.waitForTimeout(300);
                }
                await page.waitForTimeout(150);
                const bootErr = await page.evaluate(
                  () => (window as unknown as { __error6742?: string }).__error6742 ?? null
                );
                expect({ bootErr, errors }, tag).toEqual({ bootErr: null, errors: [] });

                const m = await page.evaluate(() => {
                  const px = (v: string) => Math.round(parseFloat(v) * 100) / 100;
                  const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-hub-attention"]')];
                  const card = cards[0] ?? null;
                  const content = document.querySelector<HTMLElement>('[data-testid="ai-hub-content"]');
                  const firstChild = content?.firstElementChild as HTMLElement | null;
                  const cohosted = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-overview"], [data-testid="ai-cohosted"]');
                  const bands = card
                    ? [...card.querySelectorAll<HTMLElement>('[data-inline-banner-variant="band"]')].map((band) => {
                        const cs = getComputedStyle(band);
                        const icon = band.querySelector<SVGElement>("[data-inline-banner-icon] svg");
                        const msg = band.querySelector<HTMLElement>("[data-inline-banner-message]");
                        const detail = band.querySelector<HTMLElement>("[data-inline-banner-detail]");
                        const buttons = [...band.querySelectorAll<HTMLElement>("button")];
                        return {
                          testId: band.getAttribute("data-testid"),
                          tone: band.getAttribute("data-inline-banner-tone"),
                          radius: px(cs.borderTopLeftRadius),
                          padTop: px(cs.paddingTop),
                          padBottom: px(cs.paddingBottom),
                          padLeft: px(cs.paddingLeft),
                          padRight: px(cs.paddingRight),
                          background: cs.backgroundColor,
                          height: Math.round(band.getBoundingClientRect().height),
                          iconSize: icon ? Math.round(icon.getBoundingClientRect().width) : null,
                          msgFont: msg ? px(getComputedStyle(msg).fontSize) : null,
                          msgWeight: msg ? getComputedStyle(msg).fontWeight : null,
                          detailFont: detail ? px(getComputedStyle(detail).fontSize) : null,
                          message: msg?.textContent ?? null,
                          buttons: buttons.map((b) => ({
                            text: b.textContent,
                            primary: b.className.split(/\s+/).includes("bg-primary"),
                            height: Math.round(b.getBoundingClientRect().height),
                            rightGap: Math.round(band.getBoundingClientRect().right - b.getBoundingClientRect().right),
                          })),
                        };
                      })
                    : [];
                  const chip = document.querySelector<HTMLElement>('[data-testid="ai-hub-attention-count"]');
                  const primary = [...document.querySelectorAll<HTMLElement>("a, button")].filter((el) =>
                    el.className.split(/\s+/).includes("bg-primary")
                  );
                  return {
                    cardCount: cards.length,
                    cardIsFirst: card !== null && firstChild === card,
                    cardBeforeCohosted:
                      card && cohosted ? Boolean(card.compareDocumentPosition(cohosted) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
                    cardRadius: card ? px(getComputedStyle(card).borderTopLeftRadius) : null,
                    cardPad: card ? px(getComputedStyle(card).paddingTop) : null,
                    cardGap: card ? px(getComputedStyle(card).rowGap) : null,
                    chipText: chip?.textContent ?? null,
                    chipHeight: chip ? Math.round(chip.getBoundingClientRect().height) : null,
                    chipBg: chip ? getComputedStyle(chip).backgroundColor : null,
                    bands,
                    primaryCount: primary.length,
                    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                    requests: (window as unknown as { __requests6742?: string[] }).__requests6742 ?? [],
                  };
                });
                measured[tag] = m;

                // 줄 수 = 카드 수 · 수 칩
                expect(m.cardCount, `${tag} card`).toBe(rows === 0 ? 0 : 1);
                expect(m.chipText, `${tag} chip`).toBe(rows === 0 ? null : String(rows));
                expect(m.bands.length, `${tag} bands`).toBe(rows);
                if (rows > 0) {
                  expect(m.cardIsFirst, `${tag} first`).toBe(true);
                  if (role === "operator") expect(m.cardBeforeCohosted, `${tag} before hermes`).toBe(true);
                  expect(m.chipHeight, `${tag} chip h`).toBe(20);
                  for (const band of m.bands) {
                    expect(band.radius, `${tag} radius`).toBe(14);
                    expect([band.padTop, band.padBottom], `${tag} pad y`).toEqual([10, 10]);
                    expect([band.padLeft, band.padRight], `${tag} pad x`).toEqual([12, 12]);
                    expect(band.iconSize, `${tag} icon`).toBe(16);
                    expect(band.msgFont, `${tag} msg`).toBe(14);
                    expect(band.detailFont, `${tag} detail`).toBe(12);
                    expect(band.buttons.every((b) => !b.primary), `${tag} band buttons not primary`).toBe(true);
                  }
                  const summary = m.bands[0]!;
                  expect(summary.testId).toBe("ai-hub-attention-summary");
                  expect(summary.tone).toBe("warn");
                  expect(summary.message).toBe("요약에 쓸 AI를 아직 고르지 않았어요.");
                  expect(summary.buttons.map((b) => b.text), `${tag} summary action`).toEqual(
                    role === "operator" ? ["AI 고르기"] : []
                  );
                }
                if (rows === 2) {
                  const tool = m.bands[1]!;
                  expect(tool.testId).toBe("ai-hub-attention-tool-codex");
                  expect(tool.tone).toBe("neutral");
                  expect(tool.message).toBe("Codex CLI 로그인이 풀렸어요.");
                  expect(tool.buttons.map((b) => b.text)).toEqual(["내 도구 열기"]);
                }
                expect(m.overflowX, `${tag} overflow`).toBeLessThanOrEqual(0);
                // 새 서버 호출 0: 화면이 보낸 요청은 모두 개요가 원래 읽던 경로다(도구 · 로그인 상태를 서버에 묻는 길 없음).
                const KNOWN_ROUTES = [
                  "/v1/provider/link",
                  "/v1/provider/keys",
                  "/cohosted-agent",
                  "/cohosted-agent/models",
                  "/roster",
                  "/memory/notice",
                  "/hosted-agent-connections",
                  "/webhooks",
                  "/event-subscriptions",
                  "/plugins",
                  // 코메토가 없는 곳의 관리자에게만: 부르는 길이 있는지 바꾸는 것 없이 묻는다(#8182).
                  "/default-identity",
                ];
                const unknown = [...new Set(m.requests as string[])].filter(
                  (p) => !KNOWN_ROUTES.some((route) => p === route || p.endsWith(`/workspaces/00000000-0000-7000-8000-000000000001${route}`))
                );
                expect(unknown, `${tag} unknown requests`).toEqual([]);
                expect((m.requests as string[]).filter((p) => p === "/v1/provider/link").length, `${tag} provider link once`).toBe(1);
                primaryByRole[role]!.push(m.primaryCount);

                if (captureDir) {
                  await page.screenshot({
                    path: join(captureDir, `attention-${role}-rows${rows}-${scheme}-900.png`),
                    fullPage: true,
                  });
                }
                await ctx.close();
              }
            }
          }
          // 주 단추 수는 줄 0 · 1 · 2에서 같다(운영자 1 — 머리의 「에이전트 만들기」).
          expect(new Set(primaryByRole.operator), "operator primary").toEqual(new Set([1]));
          expect(new Set(primaryByRole.member).size, "member primary same").toBe(1);
        } finally {
          await browser.close();
          if (captureDir) writeFileSync(join(captureDir, `measured-${engineName}.json`), JSON.stringify(measured, null, 2));
        }
      },
      180_000
    );
  }
});
