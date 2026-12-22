import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 설정 › 보안 (L5 금고 + L6 읽기 전용 보안 점검, #7475) 실제 Chromium 시험.
 *
 * 검증 항목:
 * 1. 밝게(1280) · 어둡게(1280) · 좁은 폭(400px)에서 내가 맡긴 것 · 팀이 함께 쓰는 것 · 살펴볼 것 12종이 그려진다.
 * 2. 400px에서도 가로 넘침 0 · 잘린 조작(clipped button) 0개다.
 * 3. 키보드 Tab으로 회수/이동 단추 사이를 이동한다.
 * 4. `MOMO_CAPTURE_DIR`이 설정되면 세 장면(light · dark · narrow-400) 캡처를 저장한다.
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function chromiumMissing(): string | null {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return blocked;
  try {
    const exe = (require_("playwright") as typeof import("playwright")).chromium.executablePath();
    return existsSync(exe) ? null : exe;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const missing = chromiumMissing();
if (missing !== null) console.warn(`security section browser test: Playwright chromium missing (${missing})`);

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "__mocks__" || entry.name === "fixtures") continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.[jt]sx?$/.test(entry.name) && !/\.(?:test|spec|stories)\.[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/["'`]([^"'`]+)["'`]/g)) {
    const chunk = match[1];
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) continue;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

const HARNESS_ENTRY = `
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { loadMessageCatalog } from "@momo/core/i18n";
import { VAULT_STATUS_SCHEMA, STALE_CREDENTIAL_WARN_MS } from "@momo/core/features/settings/vaultStatus";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import { SecuritySection } from "./SecuritySection";

const NOW = 1_780_000_000_000;
const WS = "00000000-0000-7000-8000-000000000001";
const ADMIN_ID = "00000000-0000-7000-8000-0000000000a1";
const MEMBER_ID = "00000000-0000-7000-8000-0000000000b1";

const origFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/vault/status")) {
    return new Response(JSON.stringify({
      schema: VAULT_STATUS_SCHEMA,
      workspaceId: WS,
      observedAtMs: NOW,
      viewer: {
        memberId: ADMIN_ID,
        workspaceRole: "admin",
        isInstallationOperator: false,
        isWorkspaceAdmin: true,
      },
      sections: {
        installation: { status: "no_permission", source: null, checkedAtMs: null, rows: [] },
        workspace: {
          status: "ok",
          source: "workspace_vault",
          checkedAtMs: NOW,
          rows: [
            {
              key: "workspace.visible_team_keys",
              scope: "workspace",
              status: "ok",
              source: "provider_link",
              checkedAtMs: NOW,
              value: {
                totalCount: 2,
                items: [
                  { keyRef: "srv-primary", origin: "server_config", role: "primary", endpointLabel: "https://api.anthropic.com/v1" },
                  { keyRef: "srv-backup-1", origin: "server_config", role: "backup", endpointLabel: "https://api.openai.com/v1" },
                ],
              },
            },
            {
              key: "workspace.legacy_assigned_keys",
              scope: "workspace",
              status: "ok",
              source: "personal_provider_link",
              checkedAtMs: NOW,
              value: {
                activeCount: 1,
                revokedCount: 0,
                items: [{
                  keyRef: "00000000-0000-7000-8000-0000000004a1",
                  ownerMemberId: MEMBER_ID,
                  format: "openai",
                  endpointLabel: "https://api.x.ai/v1",
                  assignmentStatus: "active",
                  issuedAtMs: NOW - STALE_CREDENTIAL_WARN_MS - 10_000,
                  revokedAtMs: null,
                }],
              },
            },
            {
              key: "workspace.direct_personal_key_suspensions",
              scope: "workspace",
              status: "ok",
              source: "personal_direct_link",
              checkedAtMs: NOW,
              value: {
                items: [{ ownerMemberId: MEMBER_ID, hasPersonalConnection: true, workspaceSuspended: false }],
              },
            },
          ],
        },
        personal: {
          status: "ok",
          source: "personal_vault",
          checkedAtMs: NOW,
          rows: [
            {
              key: "personal.assigned_keys",
              scope: "personal",
              status: "ok",
              source: "personal_provider_link",
              checkedAtMs: NOW,
              value: {
                activeCount: 1,
                revokedCount: 0,
                items: [{
                  keyRef: "00000000-0000-7000-8000-0000000005a1",
                  origin: "legacy_assigned",
                  format: "anthropic",
                  endpointLabel: "https://api.anthropic.com/v1",
                  alias: "내 업무 키",
                  billingAccount: "org-self",
                  status: "active",
                  issuedAtMs: NOW - 86_400_000,
                  revokedAtMs: null,
                  lastUsedAtMs: null,
                  checkedAtMs: NOW,
                }],
              },
            },
          ],
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.includes("/members") || url.includes("/roster")) {
    return new Response(JSON.stringify({
      items: [
        { id: ADMIN_ID, kind: "human", status: "active", displayName: "관리자", handle: "admin", role: "admin" },
        { id: MEMBER_ID, kind: "human", status: "active", displayName: "팀원", handle: "member", role: "member" },
      ],
      members: [
        { id: ADMIN_ID, kind: "human", status: "active", displayName: "관리자", handle: "admin", role: "admin" },
        { id: MEMBER_ID, kind: "human", status: "active", displayName: "팀원", handle: "member", role: "member" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return origFetch(input, init);
};

async function boot() {
  const locale = await createAppLocale(
    {
      readPreference: () => "ko-KR",
      writePreference: () => {},
      readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
    },
    { loadCatalog: () => loadMessageCatalog("ko-KR") }
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={qc}>
      <LocaleProvider locale={locale}>
        <MemoryRouter initialEntries={["/settings?section=security"]}>
          <div className="min-h-screen bg-sheet p-4 text-ink">
            <SecuritySection
              workspaceId={WS}
              memberId={ADMIN_ID}
              offline={false}
              auditContext={{
                revocationFailures: { signal: "danger", source: "revoke_ledger", checkedAtMs: NOW, count: 1 },
              }}
            />
          </div>
        </MemoryRouter>
      </LocaleProvider>
    </QueryClientProvider>
  );
  (window as unknown as { __securityReady?: boolean }).__securityReady = true;
}

void boot();
`;

type Assets = { js: string; css: string };
let assets: Assets | null = null;
let browser: Browser | null = null;

async function buildAssets(): Promise<Assets> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "securitySection.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "security-section-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/security-section-harness.js"),
      "import.meta.glob": "__viteGlob",
    },
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  const extraCss = bundled.outputFiles
    .filter((file) => file.path.endsWith(".css"))
    .map((file) => file.text)
    .join("\n");
  if (!js) throw new Error("esbuild produced no security section harness");

  const sources = [
    join(SRC, "features/settings/SecuritySection.tsx"),
    join(SRC, "features/settings/aiAccountsParts.tsx"),
    join(SRC, "features/aiHub/tools/toolCardParts.tsx"),
    ...collectSourceFiles(join(SRC, "features/settings/shell")),
    ...collectSourceFiles(join(SRC, "design")),
  ];
  const candidates = [
    "min-h-screen",
    "bg-sheet",
    "p-4",
    "text-ink",
    "settings-card",
    "settings-row",
    "group-open:hidden",
    "group-open:rotate-180",
    ...sources.flatMap((file) => quotedClassTokens(readFileSync(file, "utf8"))),
  ];
  const css = `${await compileTokensCss(candidates)}\n${extraCss}`;
  return { js, css };
}

beforeAll(async () => {
  if (missing !== null) return;
  assets = await buildAssets();
  const playwright = await import("playwright");
  browser = await playwright.chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  browser = null;
}, 30_000);

async function openScene(opts: {
  theme: "light" | "dark";
  viewport: { width: number; height: number };
}): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await browser!.newContext({ viewport: opts.viewport, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.setContent(
    `<!doctype html><html data-theme="${opts.theme}"><head><meta charset="utf-8"><style>${assets!.css}</style></head><body><div id="root"></div></body></html>`
  );
  await page.addScriptTag({ content: assets!.js });
  await page.waitForSelector('[data-testid="security-audit"]', { timeout: 15_000 });
  return { page, errors, close: () => context.close() };
}

describe.skipIf(missing !== null)("설정 › 보안 실제 브라우저 (밝게 · 어둡게 · 400px)", () => {
  it("밝게 · 어둡게 · 400px에서 잘린 조작 0개 · 가로 넘침 0개 · 키보드 이동을 확인하고 캡처한다", async () => {
    const captureDir = process.env.MOMO_CAPTURE_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });

    const scenes: Array<{
      name: string;
      theme: "light" | "dark";
      viewport: { width: number; height: number };
    }> = [
      { name: "security-vault-7475-light.png", theme: "light", viewport: { width: 1280, height: 960 } },
      { name: "security-vault-7475-dark.png", theme: "dark", viewport: { width: 1280, height: 960 } },
      { name: "security-vault-7475-narrow-400.png", theme: "light", viewport: { width: 400, height: 960 } },
    ];

    for (const scene of scenes) {
      const { page, errors, close } = await openScene(scene);
      try {
        expect(errors).toEqual([]);
        // 회사 표식: 이 스킴의 한 장만 보인다(밝게 · 어둡게 두 파일이 겹쳐 서지 않는다).
        const marks = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLImageElement>("img[data-tool-logo]")]
            .filter((img) => img.getBoundingClientRect().width > 0)
            .map((img) => img.dataset.toolLogo)
        );
        expect(marks).toEqual(["claude", "claude", "grok"]);
        if (captureDir) {
          await page.screenshot({ path: join(captureDir, scene.name.replace(".png", "-folded.png")), fullPage: true });
        }
        await page.focus('[data-testid="security-audit-ok-toggle"]');
        await page.keyboard.press("Enter");
        await page.click('[data-testid="security-audit-unknown-toggle"]');
        expect(await page.locator('[data-testid^="security-audit-item-"]:visible').count()).toBe(12);
        // 펼치면 아래 줄이 이름을 말하므로 접힌 줄의 이름 나열은 사라진다.
        expect(await page.locator('[data-testid="security-audit-ok-toggle"]').innerText()).toBe("2가지는 괜찮아요");
        const metrics = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
          const clippedButtons = buttons.filter((btn) => {
            const rect = btn.getBoundingClientRect();
            return rect.width === 0 || rect.height === 0 || rect.right > window.innerWidth + 1 || rect.left < -1;
          });
          return {
            docOverflow,
            buttonCount: buttons.length,
            clippedCount: clippedButtons.length,
          };
        });
        expect(metrics.docOverflow).toBeLessThanOrEqual(0);
        expect(metrics.buttonCount).toBeGreaterThanOrEqual(12);
        expect(metrics.clippedCount).toBe(0);

        if (scene.viewport.width === 400) {
          await page.keyboard.press("Tab");
          const firstFocusedTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
          expect(firstFocusedTag).toBe("BUTTON");
        }

        if (captureDir) {
          await page.screenshot({ path: join(captureDir, scene.name), fullPage: true });
        }
      } finally {
        await close();
      }
    }
  }, 90_000);
});
