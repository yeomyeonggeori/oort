// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { MessageRow } from "@/features/timeline/MessageRow";
import type { BubbleView } from "@/features/timeline/bubbleRows";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";

// =============================================================================
// 부른 글 아래의 진행 줄이 말풍선 꼴의 내 글 아래에서도 읽힌다 (#8126 33번).
//
// 줄의 칸은 제 폭을 재는 그릇(`@container`)이라 글이 칸의 폭을 만들지 못한다. 내 글의 몸은 자식을 오른쪽으로 붙이기만 해서 칸의 폭이 0이 됐고,
// 「코메토 · 생각 중」은 사라진 채 점과 화살표만 말풍선 밖으로 나갔다. 진짜 `MessageRow`의 마크업을 진짜 CSS로 두 엔진에 올려 잰다.
//   글이 보인다     「이름 · 상태」가 줄임표 없이 다 보인다(스레드를 가장 좁힌 192만 줄어든다).
//   밖으로 안 나간다  얼굴 · 글 · 점 · 화살표가 모두 말풍선의 칸 안에 있고, 줄의 오른쪽 끝이 말풍선의 오른쪽 끝과 같다.
//   말풍선과 무관   부른 글이 「응」 한 자여도 같다(칸은 말풍선이 아니라 대화 칸의 폭을 받는다).
// =============================================================================

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const COMETTO = "00000000-0000-7000-8000-0000000002aa";
const T0 = new Date("2026-12-26T01:20:30Z").getTime();

let korean: AppLocale;
beforeAll(async () => {
  korean = await koreanLocaleForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  }));
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const member = (id: string, kind: "human" | "agent", displayName: string, handle: string): RosterMember => ({
  id, workspaceId: WS, kind, status: "active", displayName, handle, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1,
});
const DIRECTORY = makeDirectory([member(ME, "human", "박서연", "seoyeon"), member(COMETTO, "agent", "코메토", "cometto")]);

const session: SessionContextValue = {
  session: {
    accessToken: "access",
    refreshToken: "refresh",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

const MINE: BubbleView = { side: "mine", shape: "single", joins: [], showTime: true, showName: false, avatarSize: 0, flush: false };

function run(latestStage: string | undefined): AgentRunProgress {
  return {
    id: "0199eeee-0000-7000-8000-00000000a001",
    channelId: CH,
    agentMemberId: COMETTO,
    triggerMessageId: "0199eeee-0000-7000-8000-000000000600",
    status: "running",
    phase: "running",
    leaseState: "live",
    stepCount: 1,
    ...(latestStage === undefined ? {} : { latestStage }),
    lastEventAtMs: T0 - 20_000,
    startedAtMs: T0 - 24_000,
    createdAtMs: T0 - 25_000,
    updatedAtMs: T0 - 20_000,
    ahead: [],
  };
}

function markup(body: string, stage: string | undefined): string {
  const message: Message = {
    id: "0199eeee-0000-7000-8000-000000000600", channelId: CH, seq: 11, hlcTs: 11, hlcCount: 0, authorMemberId: ME, type: "text", body, state: "sent", createdAtMs: T0 - 26_000,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node: ReactElement = createElement(LocaleProvider, {
    locale: korean,
    children: createElement(SessionProvider, { value: session },
      createElement(OpenMemberProfileContext.Provider, { value: () => undefined },
        createElement(QueryClientProvider, { client },
          createElement(MessageRow, { message, directory: DIRECTORY, startsGroup: true, bubble: MINE, runStatus: [run(stage)], showThought: true })))),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  const out = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return out;
}

const classesOf = (html: string) => [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

/** 스레드를 가장 좁힌 폭 · 스레드 기본 폭 · 폭 390 화면 · 좁은 창 · 넓은 창의 대화 칸. */
const WIDTHS = [192, 320, 390, 600, 1200] as const;
const CASES = [
  { name: "생각 중", body: "응", stage: undefined, says: "코메토 · 생각 중" },
  { name: "마감 안내", body: "응", stage: "위임: 팀 Hermes · 그림", says: "코메토 · 위임: 팀 Hermes · 그림" },
  { name: "긴 글 아래", body: "앱 아이콘을 눈 오는 밤으로 바꿔 줘 ".repeat(8), stage: undefined, says: "코메토 · 생각 중" },
] as const;

describe.skipIf(ENGINES.length === 0)("내 말풍선 아래의 진행 줄 (#8126)", () => {
  it.each(ENGINES)("%s: 글이 보이고 줄이 말풍선의 칸 밖으로 나가지 않는다", async (engine) => {
    const htmls = CASES.map((c) => markup(c.body, c.stage));
    const css = await compileTokensCss(htmls.flatMap(classesOf));
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      for (const width of WIDTHS) {
        for (const [i, c] of CASES.entries()) {
          await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0} #col{width:${width}px}</style></head><body class="bg-pane text-ink"><div id="col">${htmls[i]}</div></body></html>`);
          const m = await page.evaluate(() => {
            const at = (selector: string) => document.querySelector<HTMLElement>(selector)!;
            const line = at('[data-testid="request-thought-line"]');
            const words = [...line.querySelectorAll<HTMLElement>("span")].find((s) => s.classList.contains("truncate"))!;
            const shape = at(".bubble-shape").getBoundingClientRect();
            const body = at("[data-row-body]").getBoundingClientRect();
            const parts = [...line.children].map((child) => child.getBoundingClientRect());
            return {
              said: words.textContent ?? "",
              shown: words.clientWidth,
              needed: words.scrollWidth,
              out: Math.max(...parts.map((p) => p.right - body.right), ...parts.map((p) => body.left - p.left)),
              end: line.getBoundingClientRect().right - shape.right,
              height: at('[data-testid="request-thought-slot"]').getBoundingClientRect().height,
            };
          });
          const where = `${width} · ${c.name}`;
          expect([where, m.said.startsWith(c.says)]).toEqual([where, true]);
          expect([where, m.shown > 0]).toEqual([where, true]);
          if (c.stage === undefined && width >= 320) expect([where, m.needed - m.shown]).toEqual([where, 0]);
          expect([where, m.out <= 0.5]).toEqual([where, true]);
          expect([where, Math.abs(m.end) <= 0.5]).toEqual([where, true]);
          expect([where, m.height]).toEqual([where, 24]);
        }
      }
    } finally {
      await browser.close();
    }
  }, 120_000);
});
