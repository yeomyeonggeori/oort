// @vitest-environment jsdom

import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ReactElement,
  type Ref,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import type { HuddleController } from "@/features/huddles/useHuddle";

// =============================================================================
// #5913 — 대화 머리(채널 머리도 같음)의 ⋮ 가 늦게 서며 옆 단추를 38~40px 미는 결함 회귀 시험.
//
// 실제 `ChatShell` 을 `channelsQuery.isLoading: true`(채널 목록 도착 전) → 도착 뒤(1:1 DM · 공개 채널)로
// 렌더해 `<header>` 마크업을 얻고, `tokens.css` 컴파일 CSS 와 함께 번들 Chromium · WebKit 에서
// 옆 단추(`open-pin-list` · `huddle`)의 x 좌표가 0px 움직이는지 잰다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const DM_ID = "00000000-0000-7000-8000-000000000201";
const CH_ID = "00000000-0000-7000-8000-000000000202";

vi.mock("@/features/sidebar/dmRevival", () => ({ useDmRevival: () => () => undefined }));
vi.mock("@/features/sidebar/goneUnreadVerdicts", () => ({ useGoneUnreadVerdicts: () => new Map() }));
vi.mock("@/features/agents/AgentLivenessLabel", () => ({ AgentLivenessLabel: () => null }));
vi.mock("@/features/presence/HumanPresence", () => ({
  HumanPresenceLabel: () => null,
  AvatarWithPresence: ({ children }: { children: ReactElement }) => children,
}));
vi.mock("@/features/chat/usePersonalCall", () => ({
  usePersonalCall: () => ({
    planFor: () => null,
    notice: null,
    retry: () => undefined,
    dismiss: () => undefined,
    clear: () => undefined,
  }),
}));
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    _props: unknown,
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement("div", { "data-testid": "timeline-virtuoso" });
  }),
}));

const channelsState = {
  isLoading: true,
  error: null as Error | null,
  groups: { channels: [] as Channel[], dms: [] as Channel[] },
  data: undefined as Channel[] | undefined,
  refetch: () => undefined,
};

const selfMember: RosterMember = {
  id: ME,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName: "한지후",
  handle: "jihu",
  role: "owner",
  channelCount: 1,
  channelIds: [CH_ID],
  capabilities: [],
  createdAtMs: 1,
  updatedAtMs: 1,
};
const peerMember: RosterMember = {
  ...selfMember,
  id: PEER,
  displayName: "이서연",
  handle: "seoyeon",
  role: "member",
  channelIds: [CH_ID],
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => channelsState,
    useDirectory: () => ({
      directory: makeDirectory([selfMember, peerMember]),
      isPending: false,
      isFetching: false,
      isError: false,
      data: [selfMember, peerMember],
      error: null,
      refetch: () => undefined,
    }),
    useReadStates: () => ({
      byChannel: new Map(),
      data: [],
      isPending: false,
      error: null,
    }),
    useInvalidateReadStates: () => () => undefined,
  };
});

vi.mock("@/features/timeline/useTimeline", async () => {
  const { idleTimelineMock } = await import("@/features/timeline/idleTimelineMock");
  return { useTimeline: () => idleTimelineMock() };
});
vi.mock("@/features/chat/useTyping", () => ({ useTypingReceive: () => undefined }));
vi.mock("@/features/channels/useCreateChannel", () => ({ useOpenCreateChannel: () => () => undefined }));
vi.mock("@/features/channels/useAddChannelMember", () => ({ useOpenAddChannelMember: () => () => undefined }));
vi.mock("@/features/directory/memberProfileContext", () => ({ useOpenMemberProfile: () => () => undefined }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/agents/workLogStore", () => ({ useWorkPanelTarget: () => null }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/chat/Composer", () => ({
  Composer: () => createElement("textarea", { "data-testid": "composer-input" }),
}));
vi.mock("@/features/hostedAgents/FirstMentionOnboarding", () => ({ FirstMentionOnboarding: () => null }));
vi.mock("@/features/timeline/LongPressHint", () => ({ LongPressHint: () => null }));
vi.mock("@/features/work/WorkPanel", () => ({ WorkPanel: () => null }));
vi.mock("@/features/work/WorkPlanDock", () => ({ WorkPlanDock: () => null }));
vi.mock("@/features/work/TerminalDock", () => ({ TerminalDock: () => null }));
vi.mock("@/features/timeline/ThreadPanel", () => ({ ThreadPanel: () => null }));
vi.mock("@/features/capabilities/useSurfaceProvided", () => ({
  useSurfaceProvided: () => false,
  useSurfaceProvidedWhileOpen: () => false,
  useSurfaceProvidedPredicate: () => () => false,
  useWorkHostPresence: () => "absent",
}));

const huddleState = vi.hoisted(() => ({ status: "loading" as "loading" | "ready" }));
vi.mock("@/features/huddles/useHuddle", () => ({
  useHuddle: (): HuddleController => ({
    status: huddleState.status,
    active: null,
    joined: false,
    muted: false,
    busy: null,
    notice: null,
    audioState: "idle",
    speakingMemberIds: new Set(),
    refreshing: false,
    startOrJoin: async () => undefined,
    leave: async () => undefined,
    toggleMute: async () => undefined,
    retry: () => undefined,
  }) as unknown as HuddleController,
}));

import { ChatShell } from "./ChatShell";

let root: Root | null = null;
let host: HTMLElement | null = null;
let korean: AppLocale;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

async function captureHeaderHtml(path: string): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: korean,
          children: createElement(
            SessionProvider,
            { value: sessionValue() },
            createElement(
              MemoryRouter,
              { initialEntries: [path] },
              createElement(
                Routes,
                null,
                createElement(Route, { path: "/c/:channelId", element: createElement(ChatShell) })
              )
            )
          ),
        })
      )
    );
    await Promise.resolve();
  });
  const header = document.querySelector<HTMLElement>('[data-testid="channel-header"]');
  if (!header) throw new Error("channel-header 가 없다");
  const html = header.outerHTML;
  act(() => root?.unmount());
  root = null;
  host.remove();
  host = null;
  return html;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function page(css: string, headerHtml: string, rootFontPx: number): string {
  return `<!doctype html><html lang="ko"><head><style>${css}
html { font-size: ${rootFontPx}px; }
html, body { margin: 0; }
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-surface text-ink">${headerHtml}</body></html>`;
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

describe("머리 ⋮ 가 늦게 서도 옆 단추의 이동은 0px 이다 (#5913)", () => {
  it("로딩 자리 예약(channel-title-menu-slot)과 실제 ⋮(channel-title-menu)가 같은 size-icon-button(34px) 규칙을 쓴다", async () => {
    const dmChannel: Channel = {
      id: DM_ID,
      workspaceId: WS,
      kind: "dm",
      muted: false,
      memberIds: [ME, PEER],
    } as Channel;
    channelsState.isLoading = true;
    channelsState.groups = { channels: [], dms: [] };
    channelsState.data = undefined;
    huddleState.status = "loading";
    const loadingHtml = await captureHeaderHtml(`/c/${DM_ID}`);

    channelsState.isLoading = false;
    channelsState.groups = { channels: [], dms: [dmChannel] };
    channelsState.data = [dmChannel];
    huddleState.status = "ready";
    const readyHtml = await captureHeaderHtml(`/c/${DM_ID}`);

    expect(loadingHtml).toContain('data-testid="channel-title-menu-slot"');
    expect(loadingHtml).toContain("size-icon-button");
    expect(loadingHtml).not.toContain('data-testid="channel-title-menu"');
    expect(readyHtml).toContain('data-testid="channel-title-menu"');
    expect(readyHtml).not.toContain('data-testid="channel-title-menu-slot"');

    const css = await compileTokensCss([loadingHtml, readyHtml].flatMap(classesOf));
    expect(css).toContain("--spacing-icon-button: 34px");
    expect(css).toContain(".size-icon-button");
  });

  it.skipIf(ENGINES.length === 0)(
    "두 엔진(Chromium · WebKit) × 1280 · 390 · 200%: 채널 목록 도착 전(⋮ 자리 예약) → 도착 뒤(1:1 DM · 공개 채널) 옆 단추 x 이동 0px",
    async () => {
      const dmChannel: Channel = {
        id: DM_ID,
        workspaceId: WS,
        kind: "dm",
        muted: false,
        memberIds: [ME, PEER],
      } as Channel;
      const publicChannel: Channel = {
        id: CH_ID,
        workspaceId: WS,
        kind: "public",
        name: "general",
        muted: false,
      };

      // 1) 채널 목록 도착 전(isLoading=true, channel=null) + 허들 로딩
      channelsState.isLoading = true;
      channelsState.groups = { channels: [], dms: [] };
      channelsState.data = undefined;
      huddleState.status = "loading";
      const dmLoadingHtml = await captureHeaderHtml(`/c/${DM_ID}`);
      const chLoadingHtml = await captureHeaderHtml(`/c/${CH_ID}`);

      // 2) 채널 목록 도착 뒤(1:1 DM · 공개 채널) + 허들 준비
      channelsState.isLoading = false;
      channelsState.groups = { channels: [publicChannel], dms: [dmChannel] };
      channelsState.data = [publicChannel, dmChannel];
      huddleState.status = "ready";
      const dmReadyHtml = await captureHeaderHtml(`/c/${DM_ID}`);
      const chReadyHtml = await captureHeaderHtml(`/c/${CH_ID}`);

      // 헛도는 시험 방지: 로딩에는 자리 예약이 있고 ⋮ 는 없으며, 도착 뒤에는 ⋮ 가 있고 자리 예약은 없다.
      expect(dmLoadingHtml).toContain('data-testid="channel-title-menu-slot"');
      expect(dmLoadingHtml).not.toContain('data-testid="channel-title-menu"');
      expect(dmReadyHtml).toContain('data-testid="channel-title-menu"');
      expect(dmReadyHtml).not.toContain('data-testid="channel-title-menu-slot"');
      expect(chReadyHtml).toContain('data-testid="channel-title-menu"');

      const css = await compileTokensCss(
        [dmLoadingHtml, dmReadyHtml, chLoadingHtml, chReadyHtml].flatMap(classesOf)
      );
      const playwright = await import("playwright");
      const problems: string[] = [];
      const report: string[] = [];
      const VIEWPORTS = [
        { name: "1280", width: 1280, rootFontPx: 16 },
        { name: "390", width: 390, rootFontPx: 16 },
        { name: "200%", width: 1280, rootFontPx: 32 },
      ];

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const vp of VIEWPORTS) {
            const ctx = await browser.newContext({ viewport: { width: vp.width, height: 800 } });
            try {
              const p = await ctx.newPage();
              const rectOf = (id: string) =>
                p.evaluate((tid) => {
                  const el = document.querySelector(`[data-testid="${tid}"]`);
                  if (!el) return null;
                  const r = el.getBoundingClientRect();
                  return {
                    left: Math.round(r.left * 100) / 100,
                    width: Math.round(r.width * 100) / 100,
                    height: Math.round(r.height * 100) / 100,
                  };
                }, id);

              // 1:1 DM: 로딩(slot + huddle-loading + pin) → 준비(menu + huddle-start + pin)
              await p.setContent(page(css, dmLoadingHtml, vp.rootFontPx));
              const dmBefore = {
                pin: await rectOf("open-pin-list"),
                huddle: await rectOf("huddle-loading"),
                menu: await rectOf("channel-title-menu-slot"),
              };
              await p.setContent(page(css, dmReadyHtml, vp.rootFontPx));
              const dmAfter = {
                pin: await rectOf("open-pin-list"),
                huddle: await rectOf("huddle-start"),
                menu: await rectOf("channel-title-menu"),
              };
              const dmChecks: Array<[string, typeof dmBefore.pin, typeof dmAfter.pin]> = [
                ["1:1 고정 단추", dmBefore.pin, dmAfter.pin],
                ["1:1 허들 단추", dmBefore.huddle, dmAfter.huddle],
                ["1:1 ⋮ 자리", dmBefore.menu, dmAfter.menu],
              ];
              for (const [label, b, a] of dmChecks) {
                if (!b || !a) {
                  problems.push(`${engine} ${vp.name} ${label}: 요소 누락`);
                } else if (Math.abs(a.left - b.left) > 0.01 || Math.abs(a.width - b.width) > 0.01) {
                  problems.push(
                    `${engine} ${vp.name} ${label}: left ${b.left}→${a.left}, width ${b.width}→${a.width}`
                  );
                }
              }

              // 일반 채널: 로딩(slot + huddle-loading) → 준비(menu + huddle-start) — ⋮ 바로 옆 단추 이동 0px
              await p.setContent(page(css, chLoadingHtml, vp.rootFontPx));
              const chBefore = {
                huddle: await rectOf("huddle-loading"),
                menu: await rectOf("channel-title-menu-slot"),
              };
              await p.setContent(page(css, chReadyHtml, vp.rootFontPx));
              const chAfter = {
                huddle: await rectOf("huddle-start"),
                menu: await rectOf("channel-title-menu"),
              };
              for (const [label, b, a] of [
                ["채널 허들 단추", chBefore.huddle, chAfter.huddle],
                ["채널 ⋮ 자리", chBefore.menu, chAfter.menu],
              ] as const) {
                if (!b || !a) {
                  problems.push(`${engine} ${vp.name} ${label}: 요소 누락`);
                } else if (Math.abs(a.left - b.left) > 0.01 || Math.abs(a.width - b.width) > 0.01) {
                  problems.push(
                    `${engine} ${vp.name} ${label}: left ${b.left}→${a.left}, width ${b.width}→${a.width}`
                  );
                }
              }

              report.push(
                `${engine} ${vp.name}: DM pin ${dmBefore.pin?.left}→${dmAfter.pin?.left}, huddle ${dmBefore.huddle?.left}→${dmAfter.huddle?.left}, ⋮ ${dmBefore.menu?.left}(${dmBefore.menu?.width})→${dmAfter.menu?.left}(${dmAfter.menu?.width}) | CH huddle ${chBefore.huddle?.left}→${chAfter.huddle?.left}`
              );
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
      console.info(`[#5913 머리 ⋮ 자리]\n${report.join("\n")}`);
      expect(problems).toEqual([]);
    },
    180_000
  );
});
