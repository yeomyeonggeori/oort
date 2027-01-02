import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { BrowserContext } from "playwright";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets, setColorScheme } from "@/testing/browserRig";

// =============================================================================
// 관리 화면 부품 ② · AI 개요 실제 브라우저 실측 시험 (시안 10 H2 · H9, #6625).
//
// 실제 제품 `AiHubRoute` · `AiHubOverview` · `CohostedAgentCard` · `CohostedModelSection` ·
// `CardHead` · `StatusChip` · `PermissionIndicator` · `InlineBanner(variant="band")`와
// `tokens.css` 컴파일 결과를 esbuild로 묶어 실제 브라우저에서 계산된 값을 직접 잰다:
//   (1) 갤러리 관리 화면 부품(밝게 · 어둡게):
//       - 상태 칩 5톤: 높이 20 · 좌우 안쪽 8 · 모서리 10 · 글자 12 / 500 · 테두리 0 · 낱말 있음
//       - 안내 띠(챙길 것 · 알림): 모서리 14 · 안쪽 10 × 12 · 아이콘 16 · 글 14 + 보조 12
//       - 카드 머리: 아이콘 칸 36 × 36 · 모서리 10 · 사이 8 · 이름 15 / 600
//       - 권한 표시(2종): 글자 12 · 자물쇠 12 · 낱말 2종 정확
//   (2) AI 화면 머리 · 본문 · 운영자 개요(900 · 1280 · 1440 × 밝게 · 어둡게):
//       - 머리: 제목 17 / 600 · 제목 줄 높이 28 · 제목 줄~탭 줄 사이 6 · 좌우 20 · 아래 테두리 0
//       - 본문: 안쪽 20 · 카드 사이 16 · 본문 폭 ≤ 960
//       - 밑줄 글 링크 0 · 주 단추 1 · 칩 꼴 1(모서리 6/알약 칩 0) · 구획 카드 모두 공용 Card
//       - 운영자 머리 카드: 얼굴 44 · 모델 고르개 높이 36 · 고르개 앞 라벨 0 · 「운영자만 바꿔요」 · 다른 에이전트 얼굴 24
//       - 창 900: 구획 카드 1칸 · 가로 넘침 0
//       - 영어 900: 머리와 탭 줄 넘침 0 · 문서 넘침 0
//   (3) 비운영자 멤버 개요(403, 900 · 1280 · 1440 × 밝게 · 어둡게):
//       - 키 값 0 · 모델 이름 0 · 모델 고르개 0 · Hermes 운영자 카드 0
//       - 권한 표시: 모델과 키 = 「운영자만 바꿔요」, 외부 연결 = 「소유자·관리자만 바꿔요」 (뒤바뀐 자리 0)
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
      if (tok && /^[A-Za-z0-9_@:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

const HARNESS_ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Bot, ChevronRight, KeyRound } from "lucide-react";
import { installCoreHost } from "@momo/core/runtime/host";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createAppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider } from "@/app/shellNav";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip } from "@/design/ui/status-chip";
import { InlineBanner } from "@/features/common/States";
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
const cohostedError = rootEl.getAttribute("data-cohosted-error") === "1";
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
      sending: true,
      resetEpoch: 0,
      summary: { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: "gpt-5.4-mini" },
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

function GallerySpecimenScene() {
  const formatMessage = useFormatMessage();
  return (
    <div className="min-h-full bg-sheet p-admin-body" data-testid="admin-gallery-scene">
      <div className="@container mx-auto flex w-full max-w-admin-max flex-col gap-4">
        <h1 className="text-title font-semibold text-ink">
          {formatMessage("common.galleryAdmin.heading")}
        </h1>

        <div className="grid gap-4 md:grid-cols-2">
          <Card className="flex flex-col gap-admin-card-gap p-card">
            <CardHead
              icon={<Bot aria-hidden="true" />}
              title={formatMessage("common.galleryAdmin.cardHeadSampleTitle")}
              count={formatMessage("common.galleryAdmin.cardHeadCount")}
              trailing={
                <Button type="button" size="sm" variant="ghost">
                  {formatMessage("common.galleryAdmin.cardHeadAction")}
                  <ChevronRight aria-hidden="true" />
                </Button>
              }
              testId="gallery-card-head-button"
            />
          </Card>
          <Card className="flex flex-col gap-admin-card-gap p-card">
            <CardHead
              icon={<KeyRound aria-hidden="true" />}
              title={formatMessage("common.galleryTabs.tabModels")}
              trailing={<PermissionIndicator scope="operator" />}
              testId="gallery-card-head-permission"
            />
          </Card>
        </div>

        <Card className="flex flex-wrap items-center gap-2 p-card" data-testid="gallery-status-chips">
          <StatusChip tone="ok" testId="gallery-status-chip-ok">
            {formatMessage("common.galleryAdmin.toneOk")}
          </StatusChip>
          <StatusChip tone="warn" testId="gallery-status-chip-warn">
            {formatMessage("common.galleryAdmin.toneWarn")}
          </StatusChip>
          <StatusChip tone="neutral" testId="gallery-status-chip-neutral">
            {formatMessage("common.galleryAdmin.toneNeutral")}
          </StatusChip>
          <StatusChip tone="agent" testId="gallery-status-chip-agent">
            {formatMessage("common.galleryAdmin.toneAgent")}
          </StatusChip>
          <StatusChip tone="danger" testId="gallery-status-chip-danger">
            {formatMessage("common.galleryAdmin.toneDanger")}
          </StatusChip>
        </Card>

        <Card className="flex flex-col gap-admin-card-gap p-card" data-testid="gallery-notice-bands">
          <InlineBanner
            variant="band"
            tone="warn"
            message={formatMessage("common.galleryAdmin.noticeWarnMessage")}
            detail={formatMessage("common.galleryAdmin.noticeWarnDetail")}
            actionLabel={formatMessage("common.galleryAdmin.noticeWarnAction")}
            onAction={() => undefined}
            testId="gallery-notice-band-warn"
          />
          <InlineBanner
            variant="band"
            tone="neutral"
            message={formatMessage("common.galleryAdmin.noticeNeutralMessage")}
            detail={formatMessage("common.galleryAdmin.noticeNeutralDetail")}
            actionLabel={formatMessage("common.galleryAdmin.noticeNeutralAction")}
            onAction={() => undefined}
            testId="gallery-notice-band-neutral"
          />
        </Card>

        <Card className="flex flex-wrap items-center gap-4 p-card" data-testid="gallery-permissions">
          <PermissionIndicator scope="operator" testId="gallery-permission-operator" />
          <PermissionIndicator scope="workspaceAdmin" testId="gallery-permission-workspace-admin" />
        </Card>
      </div>
    </div>
  );
}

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
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  createRoot(rootEl).render(
    <LocaleProvider locale={locale}>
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
            {scene === "gallery" ? (
              <GallerySpecimenScene />
            ) : (
              <MemoryRouter initialEntries={["/ai"]}>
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
            )}
          </ShellNavProvider>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
  (window as unknown as { __mounted6625?: boolean }).__mounted6625 = true;
}

mount().catch((err) => {
  (window as unknown as { __error6625?: string }).__error6625 = String(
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
      sourcefile: "ai-hub-overview.harness.tsx",
    },
    bundle: true,
    minify: true,
    write: false,
    outfile: "ai-hub-overview-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl", ".css": "empty" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    banner: { js: "globalThis.__emptyGlob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("http://oort.test/ai-hub-overview-harness.js"),
      "import.meta.glob": "globalThis.__emptyGlob",
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("ai-hub-overview harness bundle produced no JS output");
  return js;
}

function pageHtml(
  opts: {
    scheme: "light" | "dark";
    scene: "overview" | "gallery";
    role: "operator" | "member";
    lang: "ko-KR" | "en-US";
    cohostedError?: boolean;
  }
): string {
  return `<!doctype html><html lang="${opts.lang === "en-US" ? "en" : "ko"}" data-theme="${opts.scheme}" data-palette="dawn"><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><style>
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
  .sidebar-pane {
    display: flex;
    min-width: 0;
  }
}
</style></head><body class="bg-canvas-mid text-ink"><div id="root" data-scene="${opts.scene}" data-role="${opts.role}" data-lang="${opts.lang}" data-cohosted-error="${opts.cohostedError ? "1" : "0"}"></div><script src="/harness.js"></script></body></html>`;
}

const CSS_FILES = [
  "src/app/SidebarDrawerToggle.tsx",
  "src/features/aiHub/AiHubRoute.tsx",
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
  "src/design/Gallery.tsx",
];

describe.skipIf(ACTIVE_ENGINES.length === 0)(
  "관리 화면 부품 ② · AI 개요 실제 브라우저 실측 (시안 10 H2 · H9, #6625)",
  () => {
    for (const engineName of ACTIVE_ENGINES) {
      it(
        `${engineName}: 갤러리 부품 계산 값 · 머리/본문/운영자/멤버(403) 개요 실측 · 900/1280/1440 · 영어 900`,
        async () => {
          const captureDir = process.env.OORT_CAPTURE_6625_DIR?.trim() || null;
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
            "min-h-full",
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
          const [css, harnessJs] = await Promise.all([
            compileTokensCss(candidates),
            buildHarnessJs(),
          ]);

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
          const ctxByLang = new Map<"ko-KR" | "en-US", BrowserContext>();
          try {
            const openScene = async (opts: {
              width: number;
              height: number;
              scheme: "light" | "dark";
              scene: "overview" | "gallery";
              role: "operator" | "member";
              lang: "ko-KR" | "en-US";
              cohostedError?: boolean;
            }) => {
              let ctx = ctxByLang.get(opts.lang);
              if (!ctx) {
                ctx = await browser.newContext({
                  viewport: { width: opts.width, height: opts.height },
                  locale: opts.lang,
                });
                ctxByLang.set(opts.lang, ctx);
              }
              const page = await ctx.newPage();
              await page.setViewportSize({ width: opts.width, height: opts.height });
              await page.emulateMedia({ colorScheme: opts.scheme });
              const errors: string[] = [];
              page.on("pageerror", (err) => errors.push(err.stack ?? err.message));
              page.on("console", (msg) => {
                if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
              });
              const routePath = `/scene/${++htmlNonce}`;
              htmlPages.set(routePath, pageHtml(opts));
              try {
                await page.goto(`${staticServer.origin}${routePath}`, { waitUntil: "load" });
              } finally {
                htmlPages.delete(routePath);
              }
              await page.waitForFunction(
                () =>
                  Boolean(
                    (window as unknown as { __mounted6625?: boolean; __error6625?: string }).__mounted6625 ||
                      (window as unknown as { __error6625?: string }).__error6625
                  ),
                undefined,
                { timeout: 5_000 }
              );
              const bootErr = await page.evaluate(
                () => (window as unknown as { __error6625?: string }).__error6625 ?? null
              );
              expect({ bootErr, errors }, `${opts.scene}/${opts.role}/${opts.scheme}@${opts.width}`).toEqual({
                bootErr: null,
                errors: [],
              });
              return { close: () => page.close(), page };
            };

            // (1) 갤러리 부품 계산 값 실측 (밝게 · 어둡게)
            {
              const { close, page } = await openScene({
                width: 1024,
                height: 760,
                scheme: "light",
                scene: "gallery",
                role: "operator",
                lang: "ko-KR",
              });
              try {
                await page.waitForSelector('[data-testid="admin-gallery-scene"]', { timeout: 5000 });
                for (const scheme of ["light", "dark"] as const) {
                  if (scheme === "dark") await setColorScheme(page, "dark");
                  const g = await page.evaluate(() => {
                    const chips = [...document.querySelectorAll<HTMLElement>("[data-status-chip]")].map((el) => {
                      const r = el.getBoundingClientRect();
                      const cs = getComputedStyle(el);
                      return {
                        tone: el.getAttribute("data-status-chip"),
                        text: el.textContent?.trim() ?? "",
                        height: Math.round(r.height),
                        paddingLeft: cs.paddingLeft,
                        paddingRight: cs.paddingRight,
                        borderRadius: cs.borderRadius,
                        fontSize: cs.fontSize,
                        fontWeight: cs.fontWeight,
                        borderTopWidth: cs.borderTopWidth,
                        backgroundColor: cs.backgroundColor,
                      };
                    });
                    const bands = [...document.querySelectorAll<HTMLElement>('[data-inline-banner-variant="band"]')].map((el) => {
                      const cs = getComputedStyle(el);
                      const icon = el.querySelector<SVGElement>("[data-inline-banner-icon] svg")?.getBoundingClientRect();
                      const msg = el.querySelector<HTMLElement>("[data-inline-banner-message]")!;
                      const detail = el.querySelector<HTMLElement>("[data-inline-banner-detail]")!;
                      return {
                        tone: el.getAttribute("data-inline-banner-tone"),
                        borderRadius: cs.borderRadius,
                        paddingTop: cs.paddingTop,
                        paddingBottom: cs.paddingBottom,
                        paddingLeft: cs.paddingLeft,
                        paddingRight: cs.paddingRight,
                        borderTopWidth: cs.borderTopWidth,
                        iconSize: icon ? [Math.round(icon.width), Math.round(icon.height)] : null,
                        messageFontSize: getComputedStyle(msg).fontSize,
                        detailFontSize: getComputedStyle(detail).fontSize,
                        actionCount: el.querySelectorAll("button").length,
                      };
                    });
                    const cardHead = document.querySelector<HTMLElement>('[data-testid="gallery-card-head-button"]')!;
                    const iconBox = cardHead.querySelector<HTMLElement>("[data-card-head-icon]")!;
                    const title = cardHead.querySelector<HTMLElement>("[data-card-head-title]")!;
                    const perms = [...document.querySelectorAll<HTMLElement>("[data-permission-indicator]")].map((el) => {
                      const cs = getComputedStyle(el);
                      const lock = el.querySelector<SVGElement>("svg")?.getBoundingClientRect();
                      return {
                        scope: el.getAttribute("data-permission-scope"),
                        text: el.textContent?.trim() ?? "",
                        fontSize: cs.fontSize,
                        lockSize: lock ? [Math.round(lock.width), Math.round(lock.height)] : null,
                      };
                    });
                    return {
                      chips,
                      bands,
                      cardHead: {
                        gap: getComputedStyle(cardHead).columnGap,
                        iconWidth: Math.round(iconBox.getBoundingClientRect().width),
                        iconHeight: Math.round(iconBox.getBoundingClientRect().height),
                        iconRadius: getComputedStyle(iconBox).borderRadius,
                        titleFontSize: getComputedStyle(title).fontSize,
                        titleFontWeight: getComputedStyle(title).fontWeight,
                      },
                      perms,
                    };
                  });

                  measured[`gallery_${scheme}`] = g;
                  expect(g.chips.length).toBeGreaterThanOrEqual(5);
                  for (const chip of g.chips) {
                    expect(chip.height, `${scheme} chip ${chip.tone} h`).toBe(20);
                    expect(chip.paddingLeft, `${scheme} chip ${chip.tone} pl`).toBe("8px");
                    expect(chip.paddingRight, `${scheme} chip ${chip.tone} pr`).toBe("8px");
                    expect(chip.borderRadius, `${scheme} chip ${chip.tone} r`).toBe("10px");
                    expect(chip.fontSize, `${scheme} chip ${chip.tone} fs`).toBe("12px");
                    expect(chip.fontWeight, `${scheme} chip ${chip.tone} fw`).toBe("500");
                    expect(chip.borderTopWidth, `${scheme} chip ${chip.tone} bw`).toBe("0px");
                    expect(chip.text.length, `${scheme} chip ${chip.tone} text`).toBeGreaterThan(0);
                  }
                  expect(g.bands).toHaveLength(2);
                  for (const band of g.bands) {
                    expect(band.borderRadius, `${scheme} band ${band.tone} r`).toBe("14px");
                    expect(band.paddingTop, `${scheme} band ${band.tone} pt`).toBe("10px");
                    expect(band.paddingBottom, `${scheme} band ${band.tone} pb`).toBe("10px");
                    expect(band.paddingLeft, `${scheme} band ${band.tone} pl`).toBe("12px");
                    expect(band.paddingRight, `${scheme} band ${band.tone} pr`).toBe("12px");
                    expect(band.borderTopWidth, `${scheme} band ${band.tone} bw`).toBe("0px");
                    expect(band.iconSize, `${scheme} band ${band.tone} icon`).toEqual([16, 16]);
                    expect(band.messageFontSize, `${scheme} band ${band.tone} msg fs`).toBe("14px");
                    expect(band.detailFontSize, `${scheme} band ${band.tone} detail fs`).toBe("12px");
                    expect(band.actionCount, `${scheme} band ${band.tone} actions`).toBe(1);
                  }
                  expect(g.cardHead).toEqual({
                    gap: "8px",
                    iconWidth: 36,
                    iconHeight: 36,
                    iconRadius: "10px",
                    titleFontSize: "15px",
                    titleFontWeight: "600",
                  });
                  expect(g.perms.length).toBeGreaterThanOrEqual(2);
                  for (const perm of g.perms) {
                    expect(perm.fontSize).toBe("12px");
                    expect(perm.lockSize).toEqual([12, 12]);
                  }
                  if (captureDir) {
                    await page.screenshot({ path: join(captureDir, `gallery-admin-${scheme}.png`), fullPage: true });
                  }
                }
              } finally {
                await close();
              }
            }

            // (2) 운영자 & 비운영자 멤버 개요 (900 · 1280 · 1440 × 밝게 · 어둡게 = 12장 + 계산 값 실측)
            for (const role of ["operator", "member"] as const) {
              const { close, page } = await openScene({
                width: 900,
                height: 1220,
                scheme: "light",
                scene: "overview",
                role,
                lang: "ko-KR",
              });
              try {
                if (role === "operator") {
                  await page.waitForSelector('[data-testid="ai-cohosted-model-select"]', { timeout: 5000 });
                  await page.waitForSelector('[data-testid="ai-cohosted-other-agents"]', { timeout: 5000 });
                } else {
                  await page.waitForSelector('[data-testid="ai-hub-hero-member"]', { timeout: 5000 });
                  await page.waitForSelector('[data-testid="ai-hub-permission-teamKeys"]', { timeout: 5000 });
                  await page.waitForSelector('[data-testid="ai-hub-permission-external"]', { timeout: 5000 });
                }
                await page.waitForFunction(
                  () =>
                    ![...document.querySelectorAll("[data-status-chip]")].some((el) =>
                      el.textContent?.includes("확인하는 중")
                    ),
                  { timeout: 5000 }
                );

                for (const scheme of ["light", "dark"] as const) {
                  if (scheme === "dark") await setColorScheme(page, "dark");
                  for (const width of [900, 1280, 1440] as const) {
                    await page.setViewportSize({ width, height: width === 900 ? 1220 : 960 });
                    await page.evaluate(
                      () =>
                        new Promise<void>((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                        )
                    );

                  const m = await page.evaluate(() => {
                    const header = document.querySelector<HTMLElement>('[data-testid="ai-hub-header"]')!;
                    const titleRow = document.querySelector<HTMLElement>('[data-testid="ai-hub-title-row"]')!;
                    const h1 = header.querySelector<HTMLElement>("h1")!;
                    const tabs = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                    const body = document.querySelector<HTMLElement>('[data-testid="ai-hub-body"]')!;
                    const content = document.querySelector<HTMLElement>('[data-testid="ai-hub-content"]')!;
                    const grid = document.querySelector<HTMLElement>('[data-testid="ai-hub-section-grid"]')!;
                    const gridCards = [...grid.querySelectorAll<HTMLElement>('[data-testid^="ai-hub-card-"]')];
                    const allCards = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-cohosted"], [data-testid="ai-hub-hero-member"], [data-testid^="ai-hub-card-"]')];
                    const hCs = getComputedStyle(header);
                    const bCs = getComputedStyle(body);
                    const cCs = getComputedStyle(content);
                    const titleRect = titleRow.getBoundingClientRect();
                    const tabsRect = tabs.getBoundingClientRect();
                    const h1Cs = getComputedStyle(h1);
                    const createBtn = document.querySelector<HTMLElement>('[data-testid="ai-hub-create-agent"]');
                    const primaryButtons = [...document.querySelectorAll<HTMLElement>("a, button")].filter((el) =>
                      el.className.split(/\s+/).includes("bg-primary")
                    );
                    const underlinedLinks = [...document.querySelectorAll<HTMLElement>("a, button")].filter((el) =>
                      getComputedStyle(el).textDecorationLine.includes("underline")
                    );
                    const chips = [...document.querySelectorAll<HTMLElement>("[data-status-chip]")].map((el) => ({
                      radius: getComputedStyle(el).borderRadius,
                      height: Math.round(el.getBoundingClientRect().height),
                      text: el.textContent?.trim() ?? "",
                    }));
                    const modelSelect = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-select"]');
                    const modelPerm = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-permission"]');
                    const modelRow = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-current"]');
                    const overlaps = (a: DOMRect, b: DOMRect) =>
                      a.left < b.right - 0.5 &&
                      a.right > b.left + 0.5 &&
                      a.top < b.bottom - 0.5 &&
                      a.bottom > b.top + 0.5;
                    const msRect = modelSelect?.getBoundingClientRect() ?? null;
                    const mpRect = modelPerm?.getBoundingClientRect() ?? null;
                    const heroAvatar = document.querySelector<HTMLElement>(
                      '[data-testid="ai-cohosted-connected"] [data-testid="member-avatar"], [data-testid="ai-cohosted-hero-avatar"]'
                    );
                    const otherAvatar = document.querySelector<HTMLElement>(
                      '[data-testid="ai-cohosted-other-agents"] [data-testid="member-avatar"]'
                    );
                    const perms = [...document.querySelectorAll<HTMLElement>("[data-permission-indicator]")].map((el) => ({
                      testId: el.getAttribute("data-testid"),
                      scope: el.getAttribute("data-permission-scope"),
                      text: el.textContent?.trim() ?? "",
                    }));
                    const openLinks = [...document.querySelectorAll<HTMLAnchorElement>('a[data-testid^="ai-hub-open-"]')].map(
                      (a) => ({
                        testId: a.getAttribute("data-testid"),
                        ariaLabel: a.getAttribute("aria-label")?.trim() ?? "",
                        text: a.textContent?.trim() ?? "",
                      })
                    );
                    const cardsHaveGroupRole = allCards.every((c) => c.getAttribute("role") === "group");
                    return {
                      docScrollWidth: document.documentElement.scrollWidth,
                      innerWidth: window.innerWidth,
                      header: {
                        h1FontSize: h1Cs.fontSize,
                        h1FontWeight: h1Cs.fontWeight,
                        titleRowHeight: Math.round(titleRect.height),
                        titleToTabsGap: Math.round(tabsRect.top - titleRect.bottom),
                        paddingTop: hCs.paddingTop,
                        paddingLeft: hCs.paddingLeft,
                        paddingRight: hCs.paddingRight,
                        borderBottomWidth: hCs.borderBottomWidth,
                        boxShadow: hCs.boxShadow,
                        createBtnHeight: createBtn ? Math.round(createBtn.getBoundingClientRect().height) : null,
                      },
                      body: {
                        paddingTop: bCs.paddingTop,
                        paddingLeft: bCs.paddingLeft,
                        paddingRight: bCs.paddingRight,
                        paddingBottom: bCs.paddingBottom,
                        contentGap: cCs.rowGap,
                        contentWidth: Math.round(content.getBoundingClientRect().width),
                      },
                      gridColumns: new Set(gridCards.map((c) => Math.round(c.getBoundingClientRect().left))).size,
                      allCardsUseUiCard: allCards.every((c) => c.hasAttribute("data-ui-card")),
                      cardsHaveGroupRole,
                      openLinks,
                      primaryButtonCount: primaryButtons.length,
                      underlinedLinkCount: underlinedLinks.length,
                      chips,
                      cohostedCount: document.querySelectorAll('[data-testid="ai-cohosted"]').length,
                      comboboxCount: document.querySelectorAll('[role="combobox"]').length,
                      modelSelectWidth: msRect ? Math.round(msRect.width) : null,
                      modelSelectHeight: msRect ? Math.round(msRect.height) : null,
                      modelPermBelow: msRect && mpRect ? mpRect.top >= msRect.bottom - 1 : null,
                      modelPermOverlaps: msRect && mpRect ? overlaps(msRect, mpRect) : null,
                      modelRowHasLabel: modelRow ? modelRow.querySelectorAll("label").length : 0,
                      modelSelectIsFirst: modelRow && modelSelect ? modelRow.firstElementChild?.contains(modelSelect) === true : null,
                      heroAvatarSize: heroAvatar
                        ? [Math.round(heroAvatar.getBoundingClientRect().width), Math.round(heroAvatar.getBoundingClientRect().height)]
                        : null,
                      otherAvatarSize: otherAvatar
                        ? [Math.round(otherAvatar.getBoundingClientRect().width), Math.round(otherAvatar.getBoundingClientRect().height)]
                        : null,
                      perms,
                      neutralChipCount: document.querySelectorAll('[data-status-chip="neutral"]').length,
                      bodyText: document.body.textContent ?? "",
                    };
                  });

                  const tag = `${role}_${scheme}_${width}`;
                  if (width === 1280 || width === 900) {
                    measured[tag] = {
                      header: m.header,
                      body: m.body,
                      gridColumns: m.gridColumns,
                      heroAvatarSize: m.heroAvatarSize,
                      otherAvatarSize: m.otherAvatarSize,
                      modelSelectWidth: m.modelSelectWidth,
                      modelSelectHeight: m.modelSelectHeight,
                      modelPermBelow: m.modelPermBelow,
                      perms: m.perms,
                    };
                  }

                  // 문서 가로 넘침 0
                  expect(m.docScrollWidth, `${tag} overflow`).toBeLessThanOrEqual(m.innerWidth);
                  // 머리 계산 값
                  expect(m.header.h1FontSize, `${tag} h1 fs`).toBe("17px");
                  expect(m.header.h1FontWeight, `${tag} h1 fw`).toBe("600");
                  expect(m.header.titleRowHeight, `${tag} titleRow h`).toBe(32);
                  expect(m.header.titleToTabsGap, `${tag} gap`).toBe(6);
                  expect(m.header.paddingTop, `${tag} pt`).toBe("12px");
                  expect(m.header.paddingLeft, `${tag} pl`).toBe("20px");
                  expect(m.header.paddingRight, `${tag} pr`).toBe("20px");
                  expect(m.header.borderBottomWidth, `${tag} borderBottom`).toBe("0px");
                  expect(m.header.boxShadow, `${tag} shadow`).not.toBe("none");
                  // 본문 계산 값
                  expect(m.body.paddingTop, `${tag} body pt`).toBe("20px");
                  expect(m.body.paddingLeft, `${tag} body pl`).toBe("20px");
                  expect(m.body.paddingRight, `${tag} body pr`).toBe("20px");
                  expect(m.body.contentGap, `${tag} content gap`).toBe("16px");
                  expect(m.body.contentWidth, `${tag} content w`).toBeLessThanOrEqual(960);
                  // 구획 카드 격자: 900은 1칸, 1280 · 1440은 2칸
                  expect(m.gridColumns, `${tag} grid cols`).toBe(width === 900 ? 1 : 2);
                  // 공통 불변식: 밑줄 링크 0, 공용 Card, 카드 group 역할, 열기 링크 다섯의 서로 다른 낭독 이름, 칩 꼴 1(모서리 10px)
                  expect(m.underlinedLinkCount, `${tag} underline links`).toBe(0);
                  expect(m.allCardsUseUiCard, `${tag} ui-card`).toBe(true);
                  expect(m.cardsHaveGroupRole, `${tag} group role`).toBe(true);
                  expect(m.openLinks, `${tag} open links count`).toHaveLength(5);
                  expect(
                    new Set(m.openLinks.map((link) => link.ariaLabel || link.text)).size,
                    `${tag} distinct open link names`
                  ).toBe(5);
                  for (const link of m.openLinks) {
                    expect(link.ariaLabel.length, `${tag} open aria-label`).toBeGreaterThan(link.text.length);
                    expect(link.ariaLabel, `${tag} open label includes visible`).toContain(link.text);
                  }
                  expect(m.chips.length, `${tag} chips`).toBeGreaterThan(0);
                  // 뜻 없는 회색 칩 0(#8108): 개수 · 역할 · 확인하는 중.
                  expect(m.neutralChipCount, `${tag} neutral chips`).toBe(0);
                  for (const chip of m.chips) {
                    expect(chip.radius, `${tag} chip r`).toBe("10px");
                    expect(chip.height, `${tag} chip h`).toBe(20);
                    expect(chip.text.length, `${tag} chip text`).toBeGreaterThan(0);
                  }

                  if (role === "operator") {
                    expect(m.primaryButtonCount, `${tag} primary`).toBe(1);
                    expect(m.header.createBtnHeight, `${tag} create h`).toBe(32);
                    expect(m.cohostedCount, `${tag} cohosted`).toBe(1);
                    expect(m.heroAvatarSize, `${tag} hero avatar`).toEqual([44, 44]);
                    expect(m.otherAvatarSize, `${tag} other avatar`).toEqual([24, 24]);
                    expect(m.modelSelectWidth, `${tag} select w`).toBeGreaterThanOrEqual(192);
                    expect(m.modelSelectHeight, `${tag} select h`).toBe(36);
                    expect(m.modelPermBelow, `${tag} perm same row`).toBe(false);
                    expect(m.modelPermOverlaps, `${tag} perm overlap`).toBe(false);
                    expect(m.modelRowHasLabel, `${tag} label`).toBe(0);
                    expect(m.modelSelectIsFirst, `${tag} first`).toBe(true);
                    expect(m.perms).toEqual([
                      { testId: "ai-cohosted-model-permission", scope: "operator", text: "운영자만 바꿔요" },
                    ]);
                  } else {
                    // 비운영자 멤버(403) 음성 대조: 키 값 0 · 모델 이름 0 · 모델 고르개 0
                    expect(m.primaryButtonCount, `${tag} member primary`).toBe(0);
                    expect(m.cohostedCount, `${tag} member cohosted`).toBe(0);
                    expect(m.comboboxCount, `${tag} member combobox`).toBe(0);
                    expect(m.bodyText).not.toContain("gpt-5.6-sol");
                    expect(m.bodyText).not.toContain("claude-sonnet-5-5");
                    expect(m.bodyText).not.toContain("7c1e");
                    expect(m.bodyText).not.toContain("api.anthropic.com");
                    expect(m.bodyText).toContain("활동 중인 에이전트");
                    expect(m.perms).toEqual([
                      { testId: "ai-hub-permission-teamKeys", scope: "operator", text: "운영자만 바꿔요" },
                      { testId: "ai-hub-permission-external", scope: "workspaceAdmin", text: "소유자·관리자만 바꿔요" },
                    ]);
                  }

                  if (captureDir) {
                    await page.screenshot({
                      path: join(captureDir, `overview-${role}-${width}-${scheme}.png`),
                      fullPage: false,
                    });
                  }
                  }
                }
              } finally {
                await close();
              }
            }

            // (3) 영어 화면 창 900 폭(운영자 · 멤버): 넘침 0 · 한글 0(가짜 서버 이름 제외) · 열기 링크 4종 서로 다른 낭독 이름
            const FIXTURE_AGENT_NAMES = ["팀 도우미", "외부 도우미", "개인 도우미"];
            const stripFixtureNames = (raw: string) =>
              FIXTURE_AGENT_NAMES.reduce((acc, name) => acc.replaceAll(name, ""), raw);

            for (const role of ["operator", "member"] as const) {
              const { close, page } = await openScene({
                width: 900,
                height: 1220,
                scheme: "light",
                scene: "overview",
                role,
                lang: "en-US",
              });
              try {
                if (role === "operator") {
                  await page.waitForSelector('[data-testid="ai-cohosted-model-select"]', { timeout: 5000 });
                  await page.waitForSelector('[data-testid="ai-cohosted-other-agents"]', { timeout: 5000 });
                } else {
                  await page.waitForSelector('[data-testid="ai-hub-hero-member"]', { timeout: 5000 });
                  await page.waitForSelector('[data-testid="ai-hub-permission-teamKeys"]', { timeout: 5000 });
                  await page.waitForSelector('[data-testid="ai-hub-permission-external"]', { timeout: 5000 });
                }
                await page.waitForFunction(
                  () =>
                    ![...document.querySelectorAll("[data-status-chip]")].some((el) => {
                      const t = el.textContent ?? "";
                      return t.includes("확인하는 중") || t.includes("Checking");
                    }),
                  { timeout: 5000 }
                );
                const en = await page.evaluate(() => {
                  const route = document.querySelector<HTMLElement>('[data-testid="ai-hub-route"]')!;
                  const header = document.querySelector<HTMLElement>('[data-testid="ai-hub-header"]')!;
                  const nav = document.querySelector<HTMLElement>('[data-testid="ai-hub-tabs"]')!;
                  const createBtn = document.querySelector<HTMLElement>('[data-testid="ai-hub-create-agent"]');
                  const tabs = [...nav.querySelectorAll<HTMLElement>("a[data-underline-tab]")];
                  const hRect = header.getBoundingClientRect();
                  const bRect = createBtn?.getBoundingClientRect() ?? null;
                  const openLinks = [
                    ...document.querySelectorAll<HTMLAnchorElement>('a[data-testid^="ai-hub-open-"]'),
                  ].map((a) => ({
                    ariaLabel: a.getAttribute("aria-label")?.trim() ?? "",
                    text: a.textContent?.trim() ?? "",
                  }));
                  const ariaLabels = [...route.querySelectorAll<HTMLElement>("[aria-label]")].map(
                    (el) => el.getAttribute("aria-label") ?? ""
                  );
                  const routeClone = route.cloneNode(true) as HTMLElement;
                  for (const avatar of routeClone.querySelectorAll('[data-testid="member-avatar"]')) avatar.remove();
                  return {
                    docScrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    headerScrollWidth: header.scrollWidth,
                    headerClientWidth: header.clientWidth,
                    navScrollWidth: nav.scrollWidth,
                    navClientWidth: nav.clientWidth,
                    createBtnFitsHeader: bRect ? bRect.right <= hRect.right + 1 : true,
                    tabRowCount: new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().top))).size,
                    createText: createBtn?.textContent?.trim() ?? null,
                    routeText: routeClone.textContent ?? "",
                    ariaLabels,
                    openLinks,
                  };
                });
                measured[`en_900_${role}`] = {
                  docScrollWidth: en.docScrollWidth,
                  innerWidth: en.innerWidth,
                  openLinks: en.openLinks,
                };
                expect(en.docScrollWidth, `en ${role} overflow`).toBeLessThanOrEqual(en.innerWidth);
                expect(en.headerScrollWidth, `en ${role} header`).toBeLessThanOrEqual(en.headerClientWidth + 1);
                expect(en.navScrollWidth, `en ${role} nav`).toBeLessThanOrEqual(en.navClientWidth + 1);
                expect(en.createBtnFitsHeader, `en ${role} create btn`).toBe(true);
                expect(en.tabRowCount, `en ${role} tab rows`).toBe(1);
                if (role === "operator") expect(en.createText).toBe("Create agent");
                expect(stripFixtureNames(en.routeText), `en ${role} zero hangul`).not.toMatch(/[가-힣]/);
                for (const label of en.ariaLabels) {
                  expect(label, `en ${role} aria-label zero hangul`).not.toMatch(/[가-힣]/);
                }
                expect(en.ariaLabels, `en ${role} drawer aria-label`).toContain("Open channel list");
                expect(en.openLinks, `en ${role} open links`).toHaveLength(5);
                expect(
                  new Set(en.openLinks.map((link) => link.ariaLabel || link.text)).size,
                  `en ${role} distinct open links`
                ).toBe(5);
                expect(en.openLinks.map((link) => link.ariaLabel)).toEqual([
                  "Open Agents",
                  "Open Models and keys",
                  "Open External connections",
                  "Open Memory",
                  "Open My tools",
                ]);
                if (captureDir) {
                  await page.screenshot({
                    path: join(captureDir, `overview-${role}-900-en-light.png`),
                    fullPage: false,
                  });
                }
                if (role === "operator") {
                  for (const wideWidth of [900, 1280, 1440] as const) {
                    if (wideWidth !== 900) {
                      await page.setViewportSize({ width: wideWidth, height: 960 });
                      await page.evaluate(
                        () =>
                          new Promise<void>((resolve) =>
                            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                          )
                      );
                    }
                    const wideModel = await page.evaluate(() => {
                      const sel = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-select"]')!;
                      const perm = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-permission"]')!;
                      const sr = sel.getBoundingClientRect();
                      const pr = perm.getBoundingClientRect();
                      const overlaps =
                        sr.left < pr.right - 0.5 &&
                        sr.right > pr.left + 0.5 &&
                        sr.top < pr.bottom - 0.5 &&
                        sr.bottom > pr.top + 0.5;
                      return {
                        docScrollWidth: document.documentElement.scrollWidth,
                        innerWidth: window.innerWidth,
                        selectWidth: Math.round(sr.width),
                        selectHeight: Math.round(sr.height),
                        permBelow: pr.top >= sr.bottom - 1,
                        overlaps,
                      };
                    });
                    measured[`en_${wideWidth}_operator_model`] = wideModel;
                    expect(wideModel.docScrollWidth, `en ${wideWidth} overflow`).toBeLessThanOrEqual(
                      wideModel.innerWidth
                    );
                    expect(wideModel.selectWidth, `en ${wideWidth} select w`).toBeGreaterThanOrEqual(192);
                    expect(wideModel.selectHeight, `en ${wideWidth} select h`).toBe(36);
                    expect(wideModel.permBelow, `en ${wideWidth} perm same row`).toBe(false);
                    expect(wideModel.overlaps, `en ${wideWidth} perm overlap`).toBe(false);
                  }
                }
              } finally {
                await close();
              }
            }

            // (4) 좁은 폭(390 · 320) × 한국어 · 영어 × 밝게 · 어둡게:
            //     - 운영자: 머리 카드 이름 · 설명 바닥 폭 + 모델 고르개 폭 ≥ 192px(320은 카드 안쪽 전체) · 모델 이름 읽힘 · 권한 표시 아래 줄 · 겹침 0
            //     - 비운영자 멤버: 권한 표시 2종 카드 안 정렬 · 겹침 0 · 고르개 0 · 가로 넘침 0
            for (const lang of ["ko-KR", "en-US"] as const) {
              const { close, page } = await openScene({
                width: 390,
                height: 900,
                scheme: "light",
                scene: "overview",
                role: "operator",
                lang,
              });
              try {
                await page.waitForSelector('[data-testid="ai-cohosted-model-select"]', { timeout: 5000 });
                await page.waitForSelector('[data-testid="ai-cohosted-other-agents"]', { timeout: 5000 });
                await page.waitForFunction(
                  () =>
                    ![...document.querySelectorAll("[data-status-chip]")].some((el) => {
                      const t = el.textContent ?? "";
                      return t.includes("확인하는 중") || t.includes("Checking");
                    }),
                  { timeout: 5000 }
                );

                for (const scheme of ["light", "dark"] as const) {
                  if (scheme === "dark") await setColorScheme(page, "dark");
                  for (const width of [390, 320] as const) {
                    await page.setViewportSize({ width, height: 900 });
                    await page.evaluate(
                      () =>
                        new Promise<void>((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                        )
                    );
                    const narrow = await page.evaluate(() => {
                      const card = document.querySelector<HTMLElement>('[data-testid="ai-cohosted"]')!;
                      const identity = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-hero-identity"]')!;
                      const subtitle = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-hero-subtitle"]')!;
                      const actions = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-hero-actions"]')!;
                      const title = document.querySelector<HTMLElement>("#ai-cohosted-title")!;
                      const modelSelect = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-select"]')!;
                      const modelPerm = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-model-permission"]')!;
                      const labelSpan = modelSelect.querySelector<HTMLElement>("span")!;
                      const cRect = card.getBoundingClientRect();
                      const cCs = getComputedStyle(card);
                      const cardInnerWidth = Math.round(
                        cRect.width -
                          parseFloat(cCs.paddingLeft) -
                          parseFloat(cCs.paddingRight) -
                          parseFloat(cCs.borderLeftWidth) -
                          parseFloat(cCs.borderRightWidth)
                      );
                      const iRect = identity.getBoundingClientRect();
                      const sRect = subtitle.getBoundingClientRect();
                      const aRect = actions.getBoundingClientRect();
                      const msRect = modelSelect.getBoundingClientRect();
                      const mpRect = modelPerm.getBoundingClientRect();
                      const lRect = labelSpan.getBoundingClientRect();
                      const lCs = getComputedStyle(labelSpan);
                      const modelPrefix = "gpt-5.6-sol";
                      let modelNameWidth = 0;
                      const textNode = labelSpan.firstChild;
                      if (textNode && textNode.nodeType === Node.TEXT_NODE) {
                        const range = document.createRange();
                        const len = Math.min(modelPrefix.length, (textNode.textContent ?? "").length);
                        range.setStart(textNode, 0);
                        range.setEnd(textNode, len);
                        modelNameWidth = Math.round(range.getBoundingClientRect().width);
                      }
                      const overlaps = (a: DOMRect, b: DOMRect) =>
                        a.left < b.right - 0.5 &&
                        a.right > b.left + 0.5 &&
                        a.top < b.bottom - 0.5 &&
                        a.bottom > b.top + 0.5;
                      return {
                        docScrollWidth: document.documentElement.scrollWidth,
                        innerWidth: window.innerWidth,
                        cardInnerWidth,
                        identityWidth: Math.round(iRect.width),
                        subtitleWidth: Math.round(sRect.width),
                        titleScrollWidth: Math.round(title.scrollWidth),
                        titleClientWidth: Math.round(title.clientWidth),
                        actionsBelowIdentity: aRect.top >= iRect.bottom - 1,
                        overlapsIdentity: overlaps(iRect, aRect),
                        overlapsSubtitle: overlaps(sRect, aRect),
                        actionsWithinCard: aRect.right <= cRect.right + 1,
                        modelSelectWidth: Math.round(msRect.width),
                        modelSelectWithinCard: msRect.right <= cRect.right + 1,
                        modelLabelClientWidth: Math.round(labelSpan.clientWidth),
                        modelLabelScrollWidth: Math.round(labelSpan.scrollWidth),
                        modelLabelHeight: Math.round(lRect.height),
                        modelLabelTextOverflow: lCs.textOverflow,
                        modelLabelWhiteSpace: lCs.whiteSpace,
                        modelNameWidth,
                        permBelowSelect: mpRect.top >= msRect.bottom - 1,
                        overlapsSelectPerm: overlaps(msRect, mpRect),
                        permWithinCard: mpRect.right <= cRect.right + 1,
                      };
                    });
                    const tag = `hero_${lang}_${scheme}_${width}`;
                    measured[tag] = narrow;
                    // 390px 기대 266px · 바닥 220px, 320px 기대 196px · 바닥 160px
                    const widthFloor = width === 390 ? 220 : 160;
                    expect(narrow.docScrollWidth, `${tag} overflow`).toBeLessThanOrEqual(narrow.innerWidth);
                    expect(narrow.identityWidth, `${tag} identity width`).toBeGreaterThanOrEqual(widthFloor);
                    expect(narrow.subtitleWidth, `${tag} subtitle width`).toBeGreaterThanOrEqual(widthFloor);
                    expect(narrow.titleScrollWidth, `${tag} title not truncated`).toBeLessThanOrEqual(
                      narrow.titleClientWidth + 1
                    );
                    expect(narrow.actionsBelowIdentity, `${tag} actions below identity`).toBe(true);
                    expect(narrow.overlapsIdentity, `${tag} overlaps identity`).toBe(false);
                    expect(narrow.overlapsSubtitle, `${tag} overlaps subtitle`).toBe(false);
                    expect(narrow.actionsWithinCard, `${tag} actions within card`).toBe(true);
                    // 모델 고르개 바닥 폭(192px) · 320 카드 안쪽 전체 · 모델 이름 읽힘 · 권한 표시 아래 줄 · 겹침 0
                    expect(narrow.modelSelectWidth, `${tag} model select width`).toBeGreaterThanOrEqual(192);
                    if (width === 320) {
                      expect(
                        Math.abs(narrow.modelSelectWidth - narrow.cardInnerWidth),
                        `${tag} model select fills 320 card inner width`
                      ).toBeLessThanOrEqual(2);
                    }
                    if (width === 320 || lang === "en-US") {
                      expect(narrow.permBelowSelect, `${tag} permission below select`).toBe(true);
                    }
                    expect(narrow.modelNameWidth, `${tag} model name measured`).toBeGreaterThan(0);
                    expect(narrow.modelLabelClientWidth, `${tag} model name readable`).toBeGreaterThanOrEqual(
                      narrow.modelNameWidth
                    );
                    expect(narrow.modelLabelHeight, `${tag} single-line label`).toBeLessThanOrEqual(24);
                    expect(narrow.modelLabelWhiteSpace, `${tag} label nowrap`).toBe("nowrap");
                    expect(narrow.modelLabelTextOverflow, `${tag} label single ellipsis`).toBe("ellipsis");
                    expect(narrow.overlapsSelectPerm, `${tag} select overlaps permission`).toBe(false);
                    expect(narrow.modelSelectWithinCard, `${tag} select within card`).toBe(true);
                    expect(narrow.permWithinCard, `${tag} permission within card`).toBe(true);
                    if (width === 390) {
                      const expectedDrawerLabel = lang === "en-US" ? "Open channel list" : "채널 목록 열기";
                      const drawerBtn = page.locator('[data-testid="open-sidebar-drawer"]');
                      const drawerAria = await drawerBtn.getAttribute("aria-label");
                      expect(drawerAria, `${tag} drawer aria-label`).toBe(expectedDrawerLabel);
                      await drawerBtn.hover();
                      const tip = page.locator('[data-testid="tooltip"]');
                      await tip.waitFor({ state: "visible", timeout: 2000 });
                      const tipText = (await tip.textContent())?.trim() ?? "";
                      expect(tipText, `${tag} drawer tooltip`).toBe(expectedDrawerLabel);
                      if (lang === "en-US") {
                        expect(drawerAria ?? "", `${tag} drawer aria zero hangul`).not.toMatch(/[가-힣]/);
                        expect(tipText, `${tag} drawer tooltip zero hangul`).not.toMatch(/[가-힣]/);
                      }
                      await page.keyboard.press("Escape"); // raw-escape: 툴팁 정리일 뿐 닫힘을 단정하지 않음
                      await page.mouse.move(0, 0);
                    }
                    if (captureDir) {
                      await page.screenshot({
                        path: join(captureDir, `overview-operator-${lang}-${width}-${scheme}.png`),
                        fullPage: false,
                      });
                    }
                  }
                }
              } finally {
                await close();
              }

              // 비운영자 멤버 좁은 폭(390 · 320): 권한 표시 2종 카드 안 정렬 · 겹침 0 · 가로 넘침 0 · 고르개 0
              const { close: mClose, page: mPage } = await openScene({
                width: 390,
                height: 900,
                scheme: "light",
                scene: "overview",
                role: "member",
                lang,
              });
              try {
                await mPage.waitForSelector('[data-testid="ai-hub-hero-member"]', { timeout: 5000 });
                await mPage.waitForSelector('[data-testid="ai-hub-permission-teamKeys"]', { timeout: 5000 });
                await mPage.waitForSelector('[data-testid="ai-hub-permission-external"]', { timeout: 5000 });
                await mPage.waitForFunction(
                  () =>
                    ![...document.querySelectorAll("[data-status-chip]")].some((el) => {
                      const t = el.textContent ?? "";
                      return t.includes("확인하는 중") || t.includes("Checking");
                    }),
                  { timeout: 5000 }
                );

                for (const scheme of ["light", "dark"] as const) {
                  if (scheme === "dark") await setColorScheme(mPage, "dark");
                  for (const width of [390, 320] as const) {
                    await mPage.setViewportSize({ width, height: 900 });
                    await mPage.evaluate(
                      () =>
                        new Promise<void>((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                        )
                    );
                    const memberNarrow = await mPage.evaluate(() => {
                      const overlaps = (a: DOMRect, b: DOMRect) =>
                        a.left < b.right - 0.5 &&
                        a.right > b.left + 0.5 &&
                        a.top < b.bottom - 0.5 &&
                        a.bottom > b.top + 0.5;
                      const perms = [
                        ...document.querySelectorAll<HTMLElement>('[data-testid^="ai-hub-permission-"]'),
                      ].map((el) => {
                        const card = el.closest<HTMLElement>("[data-ui-card]")!;
                        const openLink = card.querySelector<HTMLElement>('a[data-testid^="ai-hub-open-"]')!;
                        const pRect = el.getBoundingClientRect();
                        const cRect = card.getBoundingClientRect();
                        const oRect = openLink.getBoundingClientRect();
                        return {
                          testId: el.getAttribute("data-testid"),
                          scope: el.getAttribute("data-permission-scope"),
                          text: el.textContent?.trim() ?? "",
                          width: Math.round(pRect.width),
                          withinCard: pRect.right <= cRect.right + 1 && pRect.left >= cRect.left - 1,
                          overlapsOpen: overlaps(pRect, oRect),
                        };
                      });
                      return {
                        docScrollWidth: document.documentElement.scrollWidth,
                        innerWidth: window.innerWidth,
                        cohostedCount: document.querySelectorAll('[data-testid="ai-cohosted"]').length,
                        comboboxCount: document.querySelectorAll('[role="combobox"]').length,
                        perms,
                        bodyText: document.body.textContent ?? "",
                      };
                    });
                    const tag = `member_${lang}_${scheme}_${width}`;
                    measured[tag] = {
                      docScrollWidth: memberNarrow.docScrollWidth,
                      innerWidth: memberNarrow.innerWidth,
                      perms: memberNarrow.perms,
                    };
                    expect(memberNarrow.docScrollWidth, `${tag} overflow`).toBeLessThanOrEqual(
                      memberNarrow.innerWidth
                    );
                    expect(memberNarrow.cohostedCount, `${tag} cohosted`).toBe(0);
                    expect(memberNarrow.comboboxCount, `${tag} combobox`).toBe(0);
                    expect(memberNarrow.bodyText, `${tag} no model leak`).not.toContain("gpt-5.6-sol");
                    expect(memberNarrow.bodyText, `${tag} no key leak`).not.toContain("7c1e");
                    expect(memberNarrow.perms, `${tag} perm count`).toHaveLength(2);
                    for (const perm of memberNarrow.perms) {
                      expect(perm.withinCard, `${tag} ${perm.testId} within card`).toBe(true);
                      expect(perm.overlapsOpen, `${tag} ${perm.testId} overlaps open`).toBe(false);
                    }
                    expect(
                      memberNarrow.perms.map((p) => ({ testId: p.testId, scope: p.scope, text: p.text })),
                      `${tag} perm labels`
                    ).toEqual(
                      lang === "en-US"
                        ? [
                            {
                              testId: "ai-hub-permission-teamKeys",
                              scope: "operator",
                              text: "Only the operator can change this",
                            },
                            {
                              testId: "ai-hub-permission-external",
                              scope: "workspaceAdmin",
                              text: "Only owners and admins can change this",
                            },
                          ]
                        : [
                            { testId: "ai-hub-permission-teamKeys", scope: "operator", text: "운영자만 바꿔요" },
                            {
                              testId: "ai-hub-permission-external",
                              scope: "workspaceAdmin",
                              text: "소유자·관리자만 바꿔요",
                            },
                          ]
                    );
                  }
                }
              } finally {
                await mClose();
              }
            }

            // (5) 오류 상태 머리 카드: 안내 줄이 카드 안쪽 선과 정렬(들여쓰기 0) · 아래 구분선 0
            {
              const { close, page } = await openScene({
                width: 1280,
                height: 900,
                scheme: "light",
                scene: "overview",
                role: "operator",
                lang: "ko-KR",
                cohostedError: true,
              });
              try {
                await page.waitForSelector('[data-testid="ai-cohosted-error"]', { timeout: 5000 });
                for (const width of [1280, 390] as const) {
                  await page.setViewportSize({ width, height: 900 });
                  await page.evaluate(
                    () =>
                      new Promise<void>((resolve) =>
                        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                      )
                  );
                  const errMeasure = await page.evaluate(() => {
                    const card = document.querySelector<HTMLElement>('[data-testid="ai-cohosted"]')!;
                    const head = card.querySelector<HTMLElement>("[data-card-head]")!;
                    const note = document.querySelector<HTMLElement>('[data-testid="ai-cohosted-error"]')!;
                    const hRect = head.getBoundingClientRect();
                    const nRect = note.getBoundingClientRect();
                    const nCs = getComputedStyle(note);
                    return {
                      leftDiff: Math.round(Math.abs(nRect.left - hRect.left)),
                      rightDiff: Math.round(Math.abs(nRect.right - hRect.right)),
                      paddingLeft: nCs.paddingLeft,
                      paddingRight: nCs.paddingRight,
                      borderBottomWidth: nCs.borderBottomWidth,
                    };
                  });
                  measured[`hero_error_${width}`] = errMeasure;
                  expect(errMeasure.leftDiff, `error@${width} left align`).toBeLessThanOrEqual(1);
                  expect(errMeasure.rightDiff, `error@${width} right align`).toBeLessThanOrEqual(1);
                  expect(errMeasure.paddingLeft, `error@${width} pl`).toBe("0px");
                  expect(errMeasure.paddingRight, `error@${width} pr`).toBe("0px");
                  expect(errMeasure.borderBottomWidth, `error@${width} borderBottom`).toBe("0px");
                }
              } finally {
                await close();
              }
            }

            if (captureDir) {
              writeFileSync(join(captureDir, "measured.json"), `${JSON.stringify(measured, null, 2)}\n`, "utf8");
            }
          } finally {
            for (const ctx of ctxByLang.values()) await ctx.close();
            ctxByLang.clear();
            await browser.close();
            await staticServer.close();
          }
        },
        180_000
      );
    }
  }
);
