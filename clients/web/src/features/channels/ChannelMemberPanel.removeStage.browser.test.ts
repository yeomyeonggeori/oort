// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type MembershipRole, type RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// #5913 (M1) — 채널 멤버 패널의 「채널에서 내보내기」 확인 단계 빈 자리 회귀 시험.
//
// 확인 단계가 서도 패널 높이는 뛰지 않으면서(0px), 단계 자체는 내용 높이(`self-start`)로 서서
// 단추 아래 빈 자리가 28px(p-6 24px 패딩 + 1px 테두리, #7487) 이하이고, 뒤 목록은 흐리게 남되 `inert` 다.
// =============================================================================

const api = vi.hoisted(() => ({
  fetchAllActiveAgentRuns: vi.fn(),
  fetchAgentLiveness: vi.fn(),
  fetchRoster: vi.fn(),
  removeChannelMember: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

import { ChannelMemberPanel } from "./ChannelMemberPanel";
import { ChannelMemberDialog } from "./LazyChannelDialogs";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => ChannelMemberDialog.preload());

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const OWNER = "00000000-0000-7000-8000-00000000a001";

function member(id: string, name: string, handle: string, role: MembershipRole = "member"): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: name,
    handle,
    role,
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  } as RosterMember;
}

const MEMBERS: RosterMember[] = [
  member(OWNER, "김도현", "dohyeon", "owner"),
  ...Array.from({ length: 8 }, (_, i) =>
    member(`00000000-0000-7000-8000-00000000a10${i}`, `멤버 ${i + 1}`, `member-${i + 1}`)
  ),
];

let root: Root | null = null;
let host: HTMLElement | null = null;
let korean: AppLocale;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function press(target: HTMLElement) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
  });
  await settle();
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function page(css: string, panelHtml: string, rootFontPx: number): string {
  return `<!doctype html><html lang="ko"><head><style>${css}
html { font-size: ${rootFontPx}px; }
html, body { margin: 0; }
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-surface text-ink">${panelHtml}</body></html>`;
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchRoster.mockResolvedValue(MEMBERS);
  api.fetchAllActiveAgentRuns.mockResolvedValue({ runs: [], truncated: false, pages: 1 });
  api.fetchAgentLiveness.mockRejectedValue(new ApiError(404, "not hosted"));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

async function capturePanelPair(): Promise<{ listHtml: string; stageHtml: string }> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
  client.setQueryData(["roster", WS], MEMBERS);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const session: SessionContextValue = {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: OWNER, workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" },
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: korean,
          children: createElement(
            SessionProvider,
            { value: session },
            createElement(ChannelMemberPanel, {
              channelId: CH,
              channelName: "release-notes",
              members: MEMBERS,
              status: "ready",
              offline: false,
              onRetry: () => undefined,
              onAddMember: () => undefined,
            })
          ),
        })
      )
    );
  });
  await settle();
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="channel-member-count"]')!.click();
  });
  await settle();
  const listHtml = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML;

  const firstMenu = document.querySelector<HTMLElement>('[data-testid="channel-member-row-menu"]')!;
  await press(firstMenu);
  await press(document.querySelector<HTMLElement>('[data-testid="channel-member-remove"]')!);
  const stageHtml = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML;
  return { listHtml, stageHtml };
}

describe("채널 멤버 내보내기 확인 단계의 빈 자리 (#5913 M1)", () => {
  it("단계 마크업은 내용 높이(self-start) + 뒤 목록 흐림(opacity-30 · inert)이다", async () => {
    const { stageHtml } = await capturePanelPair();
    expect(stageHtml).toContain('data-testid="channel-member-remove-stage"');
    expect(stageHtml).toContain("self-start");
    expect(stageHtml).toContain("opacity-30");
    expect(stageHtml).toContain("inert");
  });

  it.skipIf(ENGINES.length === 0)(
    "두 엔진(Chromium · WebKit) × 1280 · 390: 패널 높이는 0px 변화이고, 확인 단계 단추 아래 빈 자리가 28px(p-6) 이하이다",
    async () => {
      const { listHtml, stageHtml } = await capturePanelPair();
      const css = await compileTokensCss([listHtml, stageHtml].flatMap(classesOf));
      const playwright = await import("playwright");
      const problems: string[] = [];
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const width of [1280, 390]) {
            const ctx = await browser.newContext({ viewport: { width, height: 900 } });
            try {
              const p = await ctx.newPage();
              await p.setContent(page(css, listHtml, 16));
              const listHeight = await p.evaluate(() =>
                Math.round(document.querySelector('[data-testid="channel-member-panel"]')!.getBoundingClientRect().height * 100) / 100
              );
              await p.setContent(page(css, stageHtml, 16));
              const measured = await p.evaluate(() => {
                const panel = document.querySelector('[data-testid="channel-member-panel"]')!.getBoundingClientRect();
                const stage = document.querySelector('[data-testid="channel-member-remove-stage"]')!.getBoundingClientRect();
                const confirm = document.querySelector('[data-testid="channel-member-remove-stage-confirm"]')!.getBoundingClientRect();
                // 그리는 차례: 흐려진 목록(opacity < 1)은 제 겹침 맥락을 만들어 흐름 위에 그려지므로, 단계가 그 위에
                // 서는지 누름 판정으로 잰다. 목록의 누름 막이(inert · pointer-events-none)를 걷어야 그리는 차례가 드러난다.
                const stageEl = document.querySelector('[data-testid="channel-member-remove-stage"]')!;
                for (const el of Array.from(document.querySelectorAll("[inert]"))) el.removeAttribute("inert");
                for (const el of Array.from(document.querySelectorAll(".pointer-events-none"))) {
                  el.classList.remove("pointer-events-none");
                }
                const hit = document.elementFromPoint(stage.left + stage.width / 2, stage.top + stage.height / 2);
                return {
                  panelHeight: Math.round(panel.height * 100) / 100,
                  stageHeight: Math.round(stage.height * 100) / 100,
                  belowButton: Math.round((stage.bottom - confirm.bottom) * 100) / 100,
                  stageOnTop: hit !== null && stageEl.contains(hit),
                };
              });
              if (Math.abs(measured.panelHeight - listHeight) > 0.5) {
                problems.push(`${engine} ${width}: 패널 높이 ${listHeight} → ${measured.panelHeight}`);
              }
              if (!measured.stageOnTop) {
                problems.push(`${engine} ${width}: 확인 단계가 흐려진 목록 아래에 그려짐`);
              }
              if (measured.belowButton > 28) {
                problems.push(`${engine} ${width}: 단추 아래 빈 자리 ${measured.belowButton}px (> 28px)`);
              }
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
      expect(problems).toEqual([]);
    },
    180_000
  );
});
