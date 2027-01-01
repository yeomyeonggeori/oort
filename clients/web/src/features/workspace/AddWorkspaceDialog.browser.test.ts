import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #6849: 「워크스페이스 추가」 창의 새 장들(길 셋 · 이미 계정이 있어요 · 창 안 참여 · 만든 뒤 · 들어가기)을
// 실제 브라우저에서 폭 400으로 열어 가로 넘침 0을 잰다(Chromium · WebKit × 밝게 · 어둡게).
// \`calendarDialogs.browser.test.ts\`와 같은 방식(메모리 esbuild 번들 + tokens.css 컴파일, dev 서버 · 포트 없음).
// 환경 변수 CAPTURE_6849_DIR이 있으면 장마다 캡처를 그 폴더에 남긴다(PR 증거용, 시험의 판정과 무관).
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");
const WIDTH = 400;

function collectSourceClasses(): string[] {
  const files = [
    "src/features/workspace/AddWorkspaceDialog.tsx",
    "src/features/settings/SettingsFields.tsx",
    "src/features/common/States.tsx",
    "src/design/ui/button.tsx",
    "src/design/ui/input.tsx",
    "src/design/ui/dialog.tsx",
  ].map((file) => join(WEB_ROOT, file));
  const tokens = new Set<string>(["bg-pane", "text-ink", "focus-visible:focus-ring"]);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const match of src.matchAll(/"([^"\n]+)"/g)) {
      for (const word of (match[1] ?? "").split(/\s+/)) {
        if (word && !word.startsWith("/") && !word.includes("(")) tokens.add(word);
      }
    }
  }
  return [...tokens];
}

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const entry = `
    import { createElement, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { SessionProvider } from "@/app/session";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";
    import { AddWorkspaceDialog } from "@/features/workspace/AddWorkspaceDialog";
    import { setServerBase } from "@/lib/serverBase";

    const WS = "00000000-0000-7000-8000-000000000001";
    const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
    const SELF = {
      id: MEMBER_ID, workspaceId: WS, kind: "human", status: "active", displayName: "회원",
      handle: "member", role: "owner", channelCount: 0, channelIds: [], capabilities: [],
      createdAtMs: 0, updatedAtMs: 0, email: "member@example.test",
    };
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/workspaces") && init?.method === "POST") {
        return new Response(JSON.stringify({
          schema: "momo.workspace.created.v1",
          workspaceId: "019fa000-1111-7222-8333-444455556666",
          slug: "a-rather-long-workspace-name-for-narrow",
          name: "아주 긴 이름을 가진 새 워크스페이스 디자인 연구 모임",
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      // 참여 화면은 이 팀이 쓰는 AI 회사를 먼저 묻는다(#8177). 없는 주소로 나가면 느린 WebKit이 끊긴 요청을 오류로 적는다.
      if (url.endsWith("/v1/join/preview")) {
        return new Response(JSON.stringify({
          aiConsentTargets: ["OpenAI", "Anthropic", "Google Gemini", "OpenRouter"].map((label) => ({ key: "company:" + label, label, noticeVersion: 1 })),
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return origFetch(input, init);
    };
    const SESSION_VALUE = {
      session: {
        accessToken: "test-access", refreshToken: "test-refresh",
        member: { id: MEMBER_ID, workspaceId: WS, kind: "human", displayName: "회원", handle: "member" },
        realtimeWebSocketUrl: "wss://example.test/connection/websocket",
      },
      workspaceId: WS, realtime: null, connStatus: "connected",
      logout: () => undefined, replaceSessionMember: () => undefined,
    };
    function Harness() {
      const [draft, setDraft] = useState({ name: "", slug: "" });
      return createElement(AddWorkspaceDialog, { open: true, onOpenChange: () => undefined, draft, setDraft });
    }
    window.__mount = async () => {
      // 셸 페이지는 출처가 없어서(setContent) 서버를 하나 정해 둔다: 화면의 「서버」 줄이 실제처럼 호스트를 보인다.
      setServerBase("https://team.example.test");
      const ko = await koreanLocale();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
      client.setQueryData(["roster", WS], [SELF]);
      createRoot(document.getElementById("root")).render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(QueryClientProvider, { client },
            createElement(SessionProvider, { value: SESSION_VALUE }, createElement(Harness))),
        })
      );
    };
  `;
  const result = await esbuild.build({
    stdin: { contents: entry, resolveDir: WEB_ROOT, sourcefile: "add-workspace-harness.tsx", loader: "tsx" },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    tsconfig: join(WEB_ROOT, "tsconfig.app.json"),
    define: {
      "process.env.NODE_ENV": '"test"',
      "import.meta.env": "{}",
      "import.meta.url": '"http://localhost/"',
    },
  });
  return result.outputFiles[0]!.text;
}

function shellHtml(css: string, theme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}" data-focus-modality="keyboard"><head><style>${css}
html, body { margin: 0; padding: 0; }
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-pane text-ink"><div id="root"></div></body></html>`;
}

interface Overflow {
  readonly step: string;
  readonly docScroll: number;
  readonly docClient: number;
  readonly dialogScroll: number;
  readonly dialogClient: number;
  readonly dialogRight: number;
}

describe("#6849 워크스페이스 추가 창 · 폭 400 가로 넘침 0", () => {
  it.skipIf(ENGINES.length === 0)(
    "길 셋 · 이미 계정이 있어요 · 창 안 참여 · 만든 뒤 · 들어가기 × 밝게 · 어둡게",
    async () => {
      const css = await compileTokensCss(collectSourceClasses());
      const bundleJs = await buildHarnessJs();
      const playwright = await import("playwright");
      const captureDir = process.env.CAPTURE_6849_DIR;
      const measured: Array<Overflow & { engine: string; theme: string }> = [];
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const theme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({ viewport: { width: WIDTH, height: 760 } });
            try {
              const page = await ctx.newPage();
              const errors: string[] = [];
              page.on("pageerror", (err) => errors.push(err.message));
              await page.setContent(shellHtml(css, theme));
              await page.addScriptTag({ content: bundleJs });
              await page.evaluate(() => (window as unknown as { __mount: () => Promise<void> }).__mount());
              await page.getByTestId("add-workspace-dialog").waitFor({ timeout: 15_000 });
              const measure = async (step: string) => {
                await page.evaluate(
                  () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
                );
                const value = await page.evaluate((name) => {
                  const dialog = document.querySelector('[data-testid="add-workspace-dialog"]') as HTMLElement;
                  return {
                    step: name,
                    docScroll: document.documentElement.scrollWidth,
                    docClient: document.documentElement.clientWidth,
                    dialogScroll: dialog.scrollWidth,
                    dialogClient: dialog.clientWidth,
                    dialogRight: Math.round(dialog.getBoundingClientRect().right),
                  };
                }, step);
                measured.push({ ...value, engine, theme });
                if (captureDir) {
                  await page.screenshot({ path: join(captureDir, `${engine}-${theme}-${step}.png`) });
                }
              };
              await measure("choose");
              await page.getByTestId("add-workspace-choose-sign-in").click();
              await page.getByTestId("add-workspace-sign-in-workspace").waitFor();
              await measure("sign-in");
              await page.getByTestId("add-workspace-account-back").click();
              await page.getByTestId("add-workspace-choose-join").click();
              await page.getByTestId("add-workspace-join-link").fill("Q".repeat(24));
              await page.getByTestId("add-workspace-join-next").click();
              await page.getByTestId("add-workspace-display-name").waitFor();
              await page.getByTestId("consent-join").waitFor();
              await measure("join-account");
              await page.getByTestId("consent-join").getByRole("button").click();
              await measure("join-companies");
              await page.getByTestId("add-workspace-account-back").click();
              await page.getByTestId("add-workspace-back").click();
              await page.getByTestId("add-workspace-choose-create").click();
              await page.getByTestId("add-workspace-name").fill("아주 긴 이름을 가진 새 워크스페이스 디자인 연구 모임");
              await page.getByTestId("add-workspace-slug").fill("a-rather-long-workspace-name-for-narrow");
              await page.getByTestId("add-workspace-submit").click();
              await page.getByTestId("add-workspace-created").waitFor({ timeout: 10_000 });
              await measure("created");
              await page.getByTestId("add-workspace-enter").click();
              await page.getByTestId("add-workspace-password").waitFor();
              await measure("enter");
              expect(errors).toEqual([]);
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
      console.info("6849 overflow", JSON.stringify(measured));
      expect(measured.length).toBe(ENGINES.length * 2 * 6);
      for (const row of measured) {
        expect(row.docScroll, `${row.engine} ${row.theme} ${row.step} 문서`).toBeLessThanOrEqual(row.docClient);
        expect(row.dialogScroll, `${row.engine} ${row.theme} ${row.step} 창`).toBeLessThanOrEqual(row.dialogClient);
        expect(row.dialogRight).toBeLessThanOrEqual(WIDTH);
      }
    },
    180_000
  );
});
