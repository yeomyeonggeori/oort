import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 틀 안에 선 진짜 「내 컴퓨터의 에이전트」 장(O4) — 실제 엔진 실측 (#6816).
//
// 장은 캡처 자세(도구 둘 찾음 · 서버 질의 없음)로 세운다. 좁은 폭 400 · 1100 × 밝게 · 어둡게에서:
//   가로 넘침 0, 아래 줄 · 주 단추가 화면 안, 장 쪽의 건너뛰기 · 계속 · 머리 줄 · 점이 0벌(틀의 것 한 벌).
// OORT_CAPTURE_6816_DIR 이 있으면 캡처를 남긴다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";

vi.mock("@/app/session", () => ({
  useSession: () => ({
    workspaceId: WS,
    session: { member: { id: ME, workspaceId: WS, kind: "human", displayName: "지후", handle: "jihu" } },
  }),
}));
vi.mock("./useWelcomeChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./useWelcomeChannel")>();
  return { ...actual, useWelcomeChannelId: () => "" };
});
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, isDesktop: () => true };
});
vi.mock("./onboardingFlowStore", () => ({
  readOnboardingFlowStep: () => "local-agent",
  writeOnboardingFlowStep: () => undefined,
  clearOnboardingFlowStep: () => undefined,
  markOnboardingSeenOnThisDevice: () => undefined,
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("./firstAgent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./firstAgent")>();
  return { ...actual, readFirstAgentCapturePoseFromLocation: () => "default" };
});

const { OnboardingFlow } = await import("./OnboardingFlow");

function markup(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(OnboardingFlow, { onLeave: () => undefined }))
  );
}

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

const SLOT_OPEN = '<div class="flex h-dvh min-h-0 flex-col"><div data-probe="slot" class="min-h-0 flex-1 overflow-y-auto">';

describe("틀 안의 에이전트 연결 장 — 엔진 실측 (#6816)", () => {
  it.skipIf(ENGINES.length === 0)("넘침 0 · 아래 줄 화면 안 · 장 쪽 단추 0벌", async () => {
    const html = markup();
    // 정적 렌더 자체로 단추 두 벌이 없음을 먼저 본다.
    expect(html).toContain('data-testid="first-agent-stage"');
    expect(html).not.toContain('data-testid="first-agent-skip"');
    expect(html).not.toContain('data-testid="first-agent-continue"');
    expect(html).not.toContain('data-testid="onboarding-step-chrome"');
    expect(html.match(/data-testid="onboarding-dots"/g)?.length).toBe(1);
    expect(html.match(/data-testid="onboarding-flow-skip"/g)?.length).toBe(1);

    const css = await compileTokensCss([...classesOf(html), ...classesOf(SLOT_OPEN)]);
    const playwright = await import("playwright");
    const captureDir = process.env.OORT_CAPTURE_6816_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });
    const problems: string[] = [];
    let measured = 0;
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        for (const colorScheme of ["light", "dark"] as const) {
          for (const width of [400, 1100]) {
            const ctx = await browser.newContext({ viewport: { width, height: 720 }, colorScheme, reducedMotion: "reduce" });
            try {
              const tab = await ctx.newPage();
              await tab.setContent(
                `<!doctype html><html lang="ko"><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink">${SLOT_OPEN}${html}</div></div></body></html>`
              );
              const m = await tab.evaluate(() => {
                const stage = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-stage"]')!;
                const slot = document.querySelector<HTMLElement>('[data-probe="slot"]')!;
                const next = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-next"]')!.getBoundingClientRect();
                return {
                  vw: window.innerWidth,
                  vh: window.innerHeight,
                  docW: document.documentElement.scrollWidth,
                  stageW: stage.scrollWidth - stage.clientWidth,
                  slotScroll: slot.scrollHeight - slot.clientHeight,
                  next: { top: next.top, bottom: next.bottom },
                };
              });
              measured += 1;
              const at = `${engine}/${colorScheme}/${width}`;
              if (m.docW > m.vw) problems.push(`${at}: 문서 가로 넘침 ${m.docW}`);
              if (m.stageW > 0) problems.push(`${at}: 장 가로 넘침 ${m.stageW}`);
              if (m.slotScroll > 0) problems.push(`${at}: 앱 자리 스크롤 ${m.slotScroll}`);
              if (m.next.bottom > m.vh + 0.5 || m.next.top < 0) problems.push(`${at}: 주 단추가 화면 밖 ${JSON.stringify(m.next)}`);
              if (captureDir) {
                await tab.screenshot({ path: join(captureDir, `flow-agent-${width}-${colorScheme}-${engine}.png`) });
              }
            } finally {
              await ctx.close();
            }
          }
        }
      } finally {
        await browser.close();
      }
    }
    expect(measured).toBe(ENGINES.length * 4);
    expect(problems).toEqual([]);
  }, 120_000);
});
