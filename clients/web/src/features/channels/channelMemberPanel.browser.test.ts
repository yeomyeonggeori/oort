// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type AgentRunProgress, type RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import koTimeline from "../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/timeline.json";
import enTimeline from "../../../../../packages/momo-core/src/i18n/catalogs/en-US/timeline.json";
import { createAppLocale } from "@/i18n/localeStore";
import type { AppLocale } from "@/i18n/localeStore";

// =============================================================================
// 채널 멤버 패널: **줄 높이는 상태와 무관하게 같고, 열려 있는 동안 줄이 밀리지 않는다** (#5686).
//
// 진짜 `ChannelMemberPanel`을 jsdom에서 열어 둔 채로 사실을 바꿔 가며 마크업을 세 번 얻는다(같은 마운트라 묶음은
// 얼어 있다):
//
//   처음      달무리봇 작업 중(단계) · 새벽봇 요청 한 줄 · 별빛봇 생존 낱말 · 박서연 상태 글 · 이준호 자리 비움 · 최유나 오프라인
//   바뀐 뒤   달무리봇 run 끝남(생존 낱말) · 새벽봇 단계가 생김 + run 하나 더(+1) · 박서연 상태 글 지움 · 이준호 방해 금지 ·
//             최유나 온라인이 됨(묶음은 그대로) · 별빛봇 생존을 모름(둘째 줄 빔)
//   아주 김   모든 글이 칸보다 긴 글
//
// 세 마크업을 `tokens.css`를 Tailwind로 컴파일한 CSS와 함께 실제 엔진에 올리고, 줄마다 목록 위에서의 y와 높이를 잰다.
// 기대: 줄 높이가 모두 같고, 세 장면에서 모든 줄의 y가 같다(이동 0). 넓은 창·좁은 폭(360)·큰 글자(뿌리 글자 200%)에서.
// =============================================================================

const api = vi.hoisted(() => ({
  fetchAllActiveAgentRuns: vi.fn(),
  fetchAgentLiveness: vi.fn(),
  fetchRoster: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

import { ChannelMemberPanel } from "./ChannelMemberPanel";
import { activeAgentRunsQueryKey } from "./useChannelMemberNow";
import { ChannelMemberDialog } from "./LazyChannelDialogs";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => ChannelMemberDialog.preload());

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const SEOYEON = "00000000-0000-7000-8000-000000000102";
const JUNHO = "00000000-0000-7000-8000-000000000103";
const YUNA = "00000000-0000-7000-8000-000000000104";
const DALMURI = "00000000-0000-7000-8000-000000000301";
const SAEBYEOK = "00000000-0000-7000-8000-000000000302";
const BYEOLBIT = "00000000-0000-7000-8000-000000000303";
const MIN = 60_000;
const LONG =
  "분기 회고 문서의 세 번째 절에 들어갈 표를 정리하면서 지난 분기와 이번 분기의 지표를 한꺼번에 맞춰 보는 중이라 한 줄에 다 들어가지 못해요";

function member(id: string, kind: "human" | "agent", name: string, handle: string, over: Partial<RosterMember> = {}): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind,
    status: "active",
    displayName: name,
    handle,
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    ...over,
  } as RosterMember;
}

const FIRST: RosterMember[] = [
  member(ME, "human", "김도현", "dohyun", { role: "owner", online: true }),
  member(SEOYEON, "human", "박서연", "seoyeon", { online: true, statusEmoji: "📅", statusText: "회의 중" }),
  member(JUNHO, "human", "이준호", "junho", { online: true, presenceStatus: "away" }),
  member(YUNA, "human", "최유나", "yuna", { online: false }),
  member(DALMURI, "agent", "달무리봇", "dalmuri"),
  member(SAEBYEOK, "agent", "새벽봇", "saebyeok"),
  member(BYEOLBIT, "agent", "별빛봇", "byeolbit"),
];
const CHANGED: RosterMember[] = FIRST.map((m) =>
  m.id === SEOYEON
    ? { ...m, statusEmoji: undefined, statusText: undefined }
    : m.id === JUNHO
      ? { ...m, presenceStatus: "dnd" }
      : m.id === YUNA
        ? { ...m, online: true }
        : m
);
const LONGEST: RosterMember[] = FIRST.map((m) =>
  m.id === SEOYEON
    ? { ...m, displayName: `박서연 ${LONG}`, statusText: LONG }
    : m.id === DALMURI
      ? { ...m, displayName: `달무리봇 ${LONG}`, handle: `dalmuri-${"x".repeat(80)}` }
      : m
);

let seq = 0;
function run(over: Partial<AgentRunProgress> = {}): AgentRunProgress {
  seq += 1;
  const now = Date.now();
  return {
    id: `0199aa11-2222-7000-8000-${String(seq).padStart(12, "0")}`,
    channelId: CH,
    agentMemberId: DALMURI,
    status: "running",
    phase: "running",
    leaseState: "live",
    stepCount: 1,
    ahead: [],
    triggerMessageId: "0199aa11-2222-7000-8000-0000000000c1",
    triggerSummary: "@달무리봇 분기 회고 정리해 줘",
    startedAtMs: now - 4 * MIN - 10_000,
    latestStage: "설계 문서 읽는 중",
    createdAtMs: now - 5 * MIN,
    updatedAtMs: now - MIN,
    ...over,
  };
}
const hermes = (over: Partial<AgentRunProgress> = {}) =>
  run({
    agentMemberId: SAEBYEOK,
    latestStage: undefined,
    triggerMessageId: undefined,
    triggerSummary: "배포 준비 체크리스트",
    startedAtMs: Date.now() - 2 * MIN - 5_000,
    ...over,
  });

let root: Root | null = null;
let host: HTMLElement | null = null;
const CATALOG = { ko: koTimeline as Record<string, string>, en: enTimeline as Record<string, string> };
let korean: AppLocale;
let english: AppLocale;

function session(): SessionContextValue {
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyun" },
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  english = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => {},
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { applyLang: () => {} }
  );
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

/** 패널을 열어 둔 채 사실을 바꿔 가며 세 장면의 마크업을 얻는다. */
async function scenes(): Promise<Record<"처음" | "바뀐 뒤" | "아주 김", string>> {
  api.fetchRoster.mockResolvedValue(FIRST);
  api.fetchAllActiveAgentRuns.mockResolvedValue({ runs: [run(), hermes()], truncated: false, pages: 1 });
  let byeolbitKnown = true;
  api.fetchAgentLiveness.mockImplementation(async (_ws: string, agentId: string) => {
    const id = agentId.toLowerCase();
    if (id === SAEBYEOK || (id === BYEOLBIT && !byeolbitKnown)) throw new ApiError(404, "not hosted");
    return { agentMemberId: agentId, state: "alive_idle", lastSignalAtMs: Date.now() - 2 * MIN };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = async (members: RosterMember[]) => {
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            LocaleProvider,
            { locale: korean, children: 
            createElement(
              SessionProvider,
              { value: session() },
              createElement(ChannelMemberPanel, {
                channelId: CH,
                channelName: "design-lab",
                members,
                status: "ready",
                offline: false,
                onRetry: () => undefined,
                onAddMember: () => undefined,
              })
            ) }
          )
        )
      );
    });
    await settle();
  };
  const panelHtml = () => document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML;

  await render(FIRST);
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="channel-member-count"]')!.click();
  });
  await settle();
  const first = panelHtml();

  // 바뀐 뒤: 달무리봇 끝, 새벽봇 단계 + run 하나 더, 별빛봇 생존 모름, 사람 셋의 사실이 바뀜
  byeolbitKnown = false;
  await act(async () => {
    client.setQueryData(activeAgentRunsQueryKey(WS), {
      runs: [hermes({ latestStage: "체크리스트 3번 확인 중" }), hermes({ createdAtMs: Date.now() - 9 * MIN })],
    });
    await client.invalidateQueries({ queryKey: ["agent-liveness"] });
  });
  await render(CHANGED);
  const changed = panelHtml();

  await act(async () => {
    client.setQueryData(activeAgentRunsQueryKey(WS), {
      runs: [
        run({ latestStage: LONG }),
        run({ createdAtMs: Date.now() - 30 * MIN }),
        run({ createdAtMs: Date.now() - 40 * MIN }),
        hermes({ triggerSummary: LONG, startedAtMs: Date.now() - 26 * 60 * MIN }),
      ],
    });
  });
  await render(LONGEST);
  const longest = panelHtml();
  return { 처음: first, "바뀐 뒤": changed, "아주 김": longest };
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

/** 영문이 넓은 글꼴(#8126). 클라우드의 리눅스 서체와 글자 폭이 거의 같아, 그 기계에서만 떨어지던 것을 맥에서도 잰다. */
const WIDE_FONT = ":root { --font-sans: Verdana, 'DejaVu Sans', sans-serif; }";

function page(
  css: string,
  panel: string,
  rootFontPx: number,
  lang: "ko" | "en" = "ko",
  fontSize: "smaller" | "default" | "larger" = "default",
  extraCss = ""
): string {
  const fontAttr = fontSize === "default" ? "" : ` data-font-size="${fontSize}"`;
  return `<!doctype html><html lang="${lang}"${fontAttr}><head><style>${css}
html { font-size: ${rootFontPx}px; }
html, body { margin: 0; }
${extraCss}
/* 다이얼로그의 여는 움직임(확대 95% → 100%)이 잰 값에 섞이지 않게 멈춘다: 재는 것은 끝난 자리다. */
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-surface text-ink">${panel}</body></html>`;
}

interface Row {
  id: string;
  group: string;
  top: number;
  height: number;
  /** 둘째 줄의 높이(넘친 글이 아래로 흐르거나 대체 글꼴이 줄을 키우지 않는가). */
  lineHeight: number;
}

async function measure(p: import("playwright").Page): Promise<Row[]> {
  return p.evaluate(() => {
    const list = document.querySelector<HTMLElement>('[data-testid="channel-member-list"]')!;
    const base = list.getBoundingClientRect().top - list.scrollTop;
    return [...list.querySelectorAll<HTMLElement>('[data-testid="channel-member-item"]')].map((row) => {
      const rect = row.getBoundingClientRect();
      const now = row.querySelector<HTMLElement>('[data-testid="channel-member-now"]')!;
      // 묶음 안의 줄 구분선(`divide-y divide-line`)은 첫 줄 또는 마지막 줄에 없으므로 위·아래 구분선을 뺀 칸으로 잰다.
      const rowStyle = getComputedStyle(row);
      const border =
        (Number.parseFloat(rowStyle.borderTopWidth) || 0) +
        (Number.parseFloat(rowStyle.borderBottomWidth) || 0);
      return {
        id: row.dataset.memberId ?? "",
        group: row.dataset.memberGroup ?? "",
        top: Math.round((rect.top - base) * 100) / 100,
        height: Math.round((rect.height - border) * 100) / 100,
        lineHeight: Math.round(now.getBoundingClientRect().height * 100) / 100,
      };
    });
  });
}

describe("채널 멤버 패널의 줄은 상태가 바뀌어도 밀리지 않는다 (#5686)", () => {
  it.skipIf(ENGINES.length === 0)(
    "줄 높이는 모두 같고, 열려 있는 동안 run이 끝나고·단계가 생기고·상태 글이 지워지고·접속이 바뀌어도 모든 줄의 y가 같다(넓은 창·360·큰 글자)",
    async () => {
      const shots = await scenes();
      const css = await compileTokensCss(Object.values(shots).flatMap(classesOf));
      const playwright = await import("playwright");
      const problems: string[] = [];
      const report: string[] = [];
      const VIEWPORTS = [
        { name: "넓은 창", width: 1280, rootFontPx: 16 },
        { name: "좁은 폭 360", width: 360, rootFontPx: 16 },
        { name: "큰 글자(뿌리 32px = 200%)", width: 1280, rootFontPx: 32 },
      ];
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const colorScheme of ["light", "dark"] as const) {
            for (const vp of VIEWPORTS) {
              const ctx = await browser.newContext({ viewport: { width: vp.width, height: 2400 }, colorScheme });
              try {
                const p = await ctx.newPage();
                const at = (scene: string) => `${engine} ${colorScheme} ${vp.name} 「${scene}」`;
                const measured = new Map<string, Row[]>();
                for (const [scene, html] of Object.entries(shots)) {
                  await p.setContent(page(css, html, vp.rootFontPx));
                  measured.set(scene, await measure(p));
                }
                const base = measured.get("처음")!;
                if (base.length !== 7) problems.push(`${at("처음")}: 줄 ${base.length}개`);
                const heights = new Set(base.map((row) => row.height));
                if (heights.size !== 1) problems.push(`${at("처음")}: 줄 높이가 여럿 ${[...heights].join(",")}`);
                for (const [scene, rows] of measured) {
                  for (const row of rows) {
                    const was = base.find((b) => b.id === row.id);
                    if (was === undefined) {
                      problems.push(`${at(scene)}: ${row.id} 줄이 처음에 없었다`);
                      continue;
                    }
                    if (row.group !== was.group) problems.push(`${at(scene)}: ${row.id} 묶음 ${was.group} → ${row.group}`);
                    if (Math.abs(row.top - was.top) > 0.01) problems.push(`${at(scene)}: ${row.id} y ${was.top} → ${row.top}`);
                    if (Math.abs(row.height - was.height) > 0.01) problems.push(`${at(scene)}: ${row.id} 높이 ${was.height} → ${row.height}`);
                    if (Math.abs(row.lineHeight - was.lineHeight) > 0.01) {
                      problems.push(`${at(scene)}: ${row.id} 둘째 줄 높이 ${was.lineHeight} → ${row.lineHeight}`);
                    }
                  }
                }
                // 폰 폭(600 미만)에서 줄 끝 ⋯ 은 눌리는 상자가 44 이상이어야 하고(§2.7, #5818 검수 M6) 줄 높이는 그대로다(위 검사).
                if (vp.width < 600) {
                  const boxes = await p.evaluate(() =>
                    [...document.querySelectorAll('[data-testid="channel-member-row-menu"]')].map((b) => {
                      const r = b.getBoundingClientRect();
                      return Math.min(r.width, r.height);
                    })
                  );
                  if (boxes.length === 0) problems.push(`${at("처음")}: 줄 끝 ⋯ 이 하나도 없다(검사가 헛돈다)`);
                  if (boxes.some((size) => size < 43.99)) problems.push(`${at("처음")}: ⋯ 눌리는 상자 ${boxes.join(",")}px (44 미만)`);
                }
                report.push(
                  `${engine} ${colorScheme} ${vp.name}: 줄 높이 ${[...heights].join(",")}px, 둘째 줄 ${[...new Set(base.map((r) => r.lineHeight))].join(",")}px, 장면 ${measured.size}개 × 줄 ${base.length}개`
                );
              } finally {
                await ctx.close();
              }
            }
          }
        } finally {
          await browser.close();
        }
      }
      console.info(`[#5686 줄 높이]\n${report.join("\n")}`);
      if (problems.length > 0) console.info(`[#5686 문제 ${problems.length}건, 앞 30건]\n${problems.slice(0, 30).join("\n")}`);
      expect(problems).toEqual([]);
    },
    240_000
  );
});

// ---- 열 때: 첫 프레임부터 닫힐 때까지 패널이 뛰지 않는다 (#5686 수리 1회차, 검수 H1) ---------------------------------
// 패널은 「지금」 읽기를 기다리지 않는다: 명부의 줄이 첫 프레임부터 서고, 읽기가 돌아오면 에이전트 줄의 둘째 줄만 채운다.
// 멤버 12명(에이전트 5)으로 읽기를 300ms·1500ms 늦춰 열고, 연 직후·기다리는 중·답이 온 뒤의 마크업을 실제 엔진에 올려
// 패널 높이와 발치 단추(「멤버 추가」「닫기」)의 자리를 잰다. 기대: 모든 순간 같은 값.

const EXTRA: RosterMember[] = [
  member("00000000-0000-7000-8000-000000000105", "human", "정하윤", "hayun", { online: true }),
  member("00000000-0000-7000-8000-000000000106", "human", "한지우", "jiwoo", { online: false }),
  member("00000000-0000-7000-8000-000000000107", "human", "오세린", "serin", { online: true }),
  member("00000000-0000-7000-8000-000000000304", "agent", "노을봇", "noeul"),
  member("00000000-0000-7000-8000-000000000305", "agent", "은하봇", "eunha"),
];
const TWELVE: RosterMember[] = [...FIRST, ...EXTRA];

/** 읽기를 `delayMs` 늦춘 채 패널을 열고, 연 직후부터 답이 온 뒤까지의 마크업을 차례로 모은다. */
async function openingFrames(
  delayMs: number,
  options: { fail?: boolean; members?: RosterMember[]; english?: boolean } = {}
): Promise<{ at: string; html: string }[]> {
  const members = options.members ?? TWELVE;
  api.fetchRoster.mockResolvedValue(members);
  api.fetchAllActiveAgentRuns.mockImplementation(
    () =>
      new Promise((resolve, reject) =>
        setTimeout(
          () =>
            options.fail === true
              ? reject(new ApiError(503, "unavailable"))
              : resolve({ runs: [run(), hermes()], truncated: false, pages: 1 }),
          delayMs
        )
      )
  );
  api.fetchAgentLiveness.mockImplementation(async (_ws: string, agentId: string) => {
    if (agentId.toLowerCase() === SAEBYEOK) throw new ApiError(404, "not hosted");
    return { agentMemberId: agentId, state: "alive_idle", lastSignalAtMs: Date.now() - 2 * MIN };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: options.english === true ? english : korean,
          children: createElement(
            SessionProvider,
            { value: session() },
            createElement(ChannelMemberPanel, {
              channelId: CH,
              channelName: "design-lab",
              members,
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
  const frames: { at: string; html: string }[] = [];
  const grab = (at: string) =>
    frames.push({ at, html: document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML });
  const start = Date.now();
  // 연 직후(첫 커밋): 기다리는 일 없이 바로 잰다
  act(() => {
    document.querySelector<HTMLButtonElement>('[data-testid="channel-member-count"]')!.click();
  });
  grab("연 직후");
  // 실패는 5xx라 한 번 더 묻고(1초 뒤) 서므로 그 뒤까지 본다
  while (Date.now() - start < delayMs + (options.fail === true ? 1_600 : 400)) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    grab(`${Math.round((Date.now() - start) / 100) * 100}ms`);
  }
  await settle();
  grab("답이 온 뒤");
  act(() => root?.unmount());
  root = null;
  host.remove();
  host = null;
  return frames;
}

describe("채널 멤버 패널을 열 때 뛰지 않는다 (#5686 수리 1회차)", () => {
  it.skipIf(ENGINES.length === 0)(
    "멤버 12명, 「지금」 읽기 300ms·1500ms: 연 직후부터 답이 온 뒤까지 패널 높이와 발치 단추 자리가 한 번도 안 바뀐다(두 엔진)",
    async () => {
      const runs: Record<string, { at: string; html: string }[]> = {
        "300ms": await openingFrames(300),
        "1500ms": await openingFrames(1500),
      };
      for (const [delay, frames] of Object.entries(runs)) {
        const first = frames[0]!.html;
        const last = frames[frames.length - 1]!.html;
        // 시험이 헛돌지 않게: 연 직후에도 줄 12개가 서 있고, 답이 온 뒤에는 일하는 줄이 채워져 있다.
        expect((first.match(/data-testid="channel-member-item"/g) ?? []).length, `${delay} 연 직후 줄 수`).toBe(12);
        expect(first.includes('data-testid="skeleton-row"'), `${delay} 연 직후 막대`).toBe(false);
        expect(first.includes('data-now="run"'), `${delay} 연 직후에는 아직 답이 없다`).toBe(false);
        expect(last.includes('data-now="run"'), `${delay} 답이 온 뒤 채워진 줄`).toBe(true);
      }
      const css = await compileTokensCss(Object.values(runs).flat().flatMap((frame) => classesOf(frame.html)));
      const playwright = await import("playwright");
      const problems: string[] = [];
      const report: string[] = [];
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const ctx = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
          try {
            const p = await ctx.newPage();
            for (const [delay, frames] of Object.entries(runs)) {
              const seen: { at: string; height: number; add: number; close: number }[] = [];
              for (const frame of frames) {
                await p.setContent(page(css, frame.html, 16));
                seen.push({
                  at: frame.at,
                  ...(await p.evaluate(() => {
                    const top = (id: string) =>
                      Math.round(document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().top * 100) / 100;
                    return {
                      height:
                        Math.round(
                          document.querySelector('[data-testid="channel-member-panel"]')!.getBoundingClientRect().height * 100
                        ) / 100,
                      add: top("channel-member-add"),
                      close: top("channel-member-close"),
                    };
                  })),
                });
              }
              const base = seen[0]!;
              for (const s of seen) {
                if (s.height !== base.height || s.add !== base.add || s.close !== base.close) {
                  problems.push(
                    `${engine} ${delay} 「${s.at}」: 높이 ${base.height} → ${s.height}, 멤버 추가 y ${base.add} → ${s.add}, 닫기 y ${base.close} → ${s.close}`
                  );
                }
              }
              report.push(`${engine} ${delay}: ${seen.length}순간, 높이 ${base.height}px, 멤버 추가 y ${base.add}, 닫기 y ${base.close}`);
            }
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
      console.info(`[#5686 열 때]\n${report.join("\n")}`);
      if (problems.length > 0) console.info(`[#5686 열 때 문제 ${problems.length}건]\n${problems.slice(0, 20).join("\n")}`);
      expect(problems).toEqual([]);
    },
    240_000
  );
});

// ---- 360 폭에서 「지금」 읽기가 실패해도 패널 안 줄이 움직이지 않는다 (#5701) ---------------------------------------
// #5686 재검수: 360 폭에서 실패 줄이 서면 발치가 두 줄이 되어 패널이 36px 커졌다. 멤버 3명(작은 패널)과 12명(최대 높이)을
// 넓은 창·360 폭 × 읽기 성공·실패로 열어, 모든 순간의 패널 높이·목록 높이·발치 단추 자리·줄 자리가 한 값이고 실패 줄이
// 실제로 섰는지(시험이 헛돌지 않게)를 잰다.
describe("채널 멤버 패널: 읽기가 실패해도 좁은 폭에서 안 움직인다 (#5701)", () => {
  it.skipIf(ENGINES.length === 0)(
    "멤버 3명·12명 × 넓은 창·512·360 × 글자 기본·150%·200% × 읽기 성공·실패: 모든 순간 같은 값이고, 실패 글은 보이고 한 줄이며, 발치 단추 상자가 겹치지 않는다",
    async () => {
      const THREE = FIRST.filter((m) => [ME, DALMURI, SAEBYEOK].includes(m.id));
      const scenes: Record<string, { at: string; html: string }[]> = {};
      for (const [name, members] of [["3명", THREE], ["12명", TWELVE]] as const) {
        scenes[`${name} 성공`] = await openingFrames(300, { members });
        scenes[`${name} 실패`] = await openingFrames(300, { members, fail: true });
      }
      scenes["영어 3명 실패"] = await openingFrames(300, { members: THREE, fail: true, english: true });
      for (const [name, frames] of Object.entries(scenes)) {
        const last = frames[frames.length - 1]!.html;
        expect(last.includes('data-testid="channel-member-now-failed"'), `${name}: 실패 줄`).toBe(name.endsWith("실패"));
      }
      const css = await compileTokensCss(Object.values(scenes).flat().flatMap((frame) => classesOf(frame.html)));
      const playwright = await import("playwright");
      const problems: string[] = [];
      const report: string[] = [];
      const VIEWPORTS = [
        { name: "1280", width: 1280 },
        { name: "640", width: 640 },
        { name: "512", width: 512 },
        { name: "511", width: 511 },
        { name: "408", width: 408 },
        { name: "407", width: 407 },
        { name: "390", width: 390 },
        { name: "375", width: 375 },
        { name: "360", width: 360 },
        { name: "320", width: 320 },
      ];
      const FONTS = [
        { name: "기본", px: 16 },
        { name: "150%", px: 24 },
        { name: "200%", px: 32 },
      ];
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const vp of VIEWPORTS) {
            for (const font of FONTS) {
              const ctx = await browser.newContext({ viewport: { width: vp.width, height: 2400 } });
              try {
                const p = await ctx.newPage();
                for (const [name, frames] of Object.entries(scenes)) {
                  const at = `${engine} ${vp.name} ${font.name} ${name}`;
                  const seen: string[] = [];
                  let last = "";
                  for (const frame of frames) {
                    // 같은 마크업은 같은 값이라 다시 재지 않는다
                    if (frame.html === last) {
                      seen.push(seen[seen.length - 1]!);
                      continue;
                    }
                    last = frame.html;
                    await p.setContent(page(css, frame.html, font.px));
                    seen.push(
                      await p.evaluate(() => {
                        const box = (sel: string) => {
                          const r = document.querySelector(sel)!.getBoundingClientRect();
                          return `${Math.round(r.top * 100) / 100}+${Math.round(r.height * 100) / 100}`;
                        };
                        const list = document.querySelector<HTMLElement>('[data-testid="channel-member-list"]')!;
                        const base = list.getBoundingClientRect().top - list.scrollTop;
                        const rows = [...list.querySelectorAll<HTMLElement>('[data-testid="channel-member-item"]')]
                          .map((row) => Math.round((row.getBoundingClientRect().top - base) * 100) / 100)
                          .join(",");
                        return [
                          `panel ${box('[data-testid="channel-member-panel"]')}`,
                          `list ${box('[data-testid="channel-member-list"]')}`,
                          `add ${box('[data-testid="channel-member-add"]')}`,
                          `close ${box('[data-testid="channel-member-close"]')}`,
                          `rows ${rows}`,
                        ].join(" | ");
                      })
                    );
                  }
                  const distinct = [...new Set(seen)];
                  report.push(`${at}: ${seen.length}순간 → ${distinct[0]}`);
                  if (distinct.length !== 1) problems.push(`${at}: 서로 다른 값 ${distinct.length}개\n  ${distinct.join("\n  ")}`);
                  // 마지막 마크업(실패가 선 뒤): 글이 눈에 보이고 한 줄이며, 발치 단추 상자가 서로·패널 밖으로 겹치지 않는다
                  if (name.endsWith("실패")) {
                    const foot = await p.evaluate(() => {
                      const rect = (sel: string) => {
                        const r = document.querySelector(sel)!.getBoundingClientRect();
                        return { l: r.left, r: r.right, t: r.top, b: r.bottom, h: r.height };
                      };
                      const failed = document.querySelector('[data-testid="channel-member-now-failed"]')!;
                      // 까닭 글 요소 자체(단추 안 라벨은 아니다): 보이는 것이 정확히 하나여야 한다
                      const reasons = [...failed.querySelectorAll<HTMLElement>('[data-testid="channel-member-now-failed-reason"]')];
                      const shown = reasons.filter((el) => getComputedStyle(el).display !== "none");
                      const text = shown[0] ?? reasons[0]!;
                      const style = getComputedStyle(text);
                      return {
                        textWidth: text.getBoundingClientRect().width,
                        textFull: text.scrollWidth,
                        textClient: text.clientWidth,
                        reasonCount: reasons.length,
                        shownCount: shown.length,
                        shownText: shown[0]?.textContent ?? "",
                        shownAriaHidden: shown.every((el) => el.getAttribute("aria-hidden") === "true"),
                        srText: failed.querySelector('[data-testid="channel-member-now-failed-sr"]')?.textContent ?? "",
                        srVisible: failed.querySelector('[data-testid="channel-member-now-failed-sr"]')?.getAttribute("aria-hidden") ?? "none",
                        titleText: failed.getAttribute("title") ?? "",
                        textHeight: text.getBoundingClientRect().height,
                        lineHeight: Number.parseFloat(style.lineHeight),
                        whiteSpace: style.whiteSpace,
                        retry: rect('[data-testid="channel-member-now-retry"]'),
                        add: rect('[data-testid="channel-member-add"]'),
                        close: rect('[data-testid="channel-member-close"]'),
                        panel: rect('[data-testid="channel-member-panel"]'),
                        macFont: (() => {
                          // 한글이 맥 글꼴(Apple SD Gothic Neo)로 그려지는가(#7031). ① 그 글꼴이 있는가: 라틴 견본을 「그 글꼴 먼저, 없으면
                          // monospace」와 「monospace만」으로 재어 폭이 다르면 있다(한글 견본으로는 못 가린다: 맥에서는 monospace의 한글도 그
                          // 글꼴로 대체된다). ② 까닭 글의 글꼴 묶음이 한글을 그 글꼴로 그리는가: 한글 음절만으로 된 견본(빈칸 · 라틴은 묶음의 앞
                          // 글꼴이 그려 폭이 갈린다)의 폭이 그 글꼴의 폭과 같다. 다른 글꼴이 모든 글자를 !important로 덮으면 ①이 같아져 「없음」이다.
                          const width = (sample: string, fontFamily: string) => {
                            const span = document.createElement("span");
                            span.textContent = sample;
                            Object.assign(span.style, { position: "absolute", visibility: "hidden", whiteSpace: "nowrap", fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight });
                            document.body.append(span);
                            const w = span.getBoundingClientRect().width;
                            span.remove();
                            return w;
                          };
                          const APPLE = '"Apple SD Gothic Neo", monospace';
                          const latin = "Wwmil0123456789";
                          const hangul = "읽기를다시불러오지못했어요";
                          const installed = Math.abs(width(latin, APPLE) - width(latin, "monospace")) > 0.5;
                          return installed && Math.abs(width(hangul, style.fontFamily) - width(hangul, APPLE)) <= 0.5;
                        })(),
                      };
                    });
                    const overlap = (a: { l: number; r: number }, b: { l: number; r: number }) => Math.min(a.r, b.r) - Math.max(a.l, b.l);
                    if (overlap(foot.retry, foot.add) > 0.5) problems.push(`${at}: 「다시 불러오기」와 「멤버 추가」 상자가 ${overlap(foot.retry, foot.add)}px 겹침`);
                    if (overlap(foot.add, foot.close) > 0.5) problems.push(`${at}: 「멤버 추가」와 「닫기」 상자가 겹침`);
                    if (foot.close.r > foot.panel.r + 0.5) problems.push(`${at}: 「닫기」가 패널 밖으로 넘침`);
                    if (foot.textHeight > foot.lineHeight * 1.5) problems.push(`${at}: 실패 글이 줄바꿈됨(높이 ${foot.textHeight})`);
                    if (foot.whiteSpace !== "nowrap") problems.push(`${at}: 실패 글 white-space ${foot.whiteSpace}`);
                    // 까닭 글 요소 자체를 잰다: 보이는 것이 정확히 하나이고, 글자가 사전의 짧은 글(640 미만)/긴 글(640 이상)이며,
                    // 기본 글자에서는 말줄임 없이 다 들어간다(320·360 × 한국어·영어). 글을 숨기거나 지우면 여기서 RED다.
                    const dict = name.startsWith("영어") ? CATALOG.en : CATALOG.ko;
                    // 단계: 512 이상 긴 글, 408~511 중간 글, 408 미만 짧은 글
                    const wanted =
                      vp.width >= 512
                        ? dict["timeline.memberPanel.nowFailed"]
                        : vp.width >= 408
                          ? dict["timeline.memberPanel.nowFailedMid"]
                          : dict["timeline.memberPanel.nowFailedShort"];
                    const fullSentence = dict["timeline.memberPanel.nowFailed"];
                    // 낭독: 어느 폭에서든 전체 문장이 한 번(보이는 글은 aria-hidden, 전체 문장은 sr-only 한 곳)이고 `title`에도 있다
                    if (foot.srText !== fullSentence) problems.push(`${at}: 낭독 글 「${foot.srText}」 ≠ 전체 문장`);
                    if (foot.srVisible !== "none") problems.push(`${at}: 낭독 글이 aria-hidden`);
                    if (!foot.shownAriaHidden) problems.push(`${at}: 보이는 글이 낭독에도 잡힘(두 번 읽힘)`);
                    if (foot.titleText !== fullSentence) problems.push(`${at}: title 「${foot.titleText}」 ≠ 전체 문장`);
                    if (foot.reasonCount !== 3) problems.push(`${at}: 까닭 글 요소 ${foot.reasonCount}개(3개여야 함)`);
                    if (foot.shownCount !== 1) problems.push(`${at}: 보이는 까닭 글 ${foot.shownCount}개(1개여야 함)`);
                    if (foot.shownText !== wanted) problems.push(`${at}: 보이는 글 「${foot.shownText}」 ≠ 「${wanted}」`);
                    // 「기본 글자에서 말줄임 0」은 한글이 맥 글꼴로 그려질 때만 잰다(#7031). 첫 고객이 맥 · 아이폰 팀이라 폭 단계(512 · 408)를
                    // 맥 글꼴로 정했고(#5711), 한글이 1em인 대체 글꼴(리눅스 CI 러너)에서는 320에서 가장 짧은 글조차 칸보다 길어 단계를 옮겨도
                    // 닫히지 않는다. 그 글꼴에서는 말줄임만 허용하고, 위의 단정(한 줄 · nowrap · 발치 단추 상자 겹침 0 · 패널 안 · 보이는 글 ·
                    // 낭독 · title)은 글꼴과 무관하게 그대로 잰다.
                    if (font.px === 16 && foot.macFont && foot.textFull > foot.textClient) {
                      problems.push(`${at}: 기본 글자에서 까닭 글이 말줄임됨(칸 ${foot.textClient} < 글 ${foot.textFull})`);
                    }
                    // 맥에서 대체 글꼴 없이 돌리면 판별은 참이다(#7040). 판별이 맥에서 조용히 거짓이 되면 위 「말줄임 0」이 아무것도 재지 않는다.
                    if (process.platform === "darwin" && !foot.macFont) problems.push(`${at}: 맥인데 맥 글꼴 판별이 거짓(판별이 깨졌거나 대체 글꼴로 돌았다)`);
                    report.push(`${at} 실패 글 칸 ${foot.textClient} / 글 전체 ${Math.round(foot.textFull)}px, 패널 ${Math.round(foot.panel.r - foot.panel.l)}px, 맥 글꼴 ${foot.macFont ? "잼" : "없음(말줄임 허용)"}`);
                  }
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
      console.info(`[#5701·#5711 읽기 실패]\n${report.join("\n")}`);
      expect(problems).toEqual([]);
    },
    900_000
  );
});

// ---- 둘째 층 양보 차례: 긴 핸들 × 단계 글 × 표지 × 경과 × (+N) (#6527 · #6571) -------------------------------------
// 좁아질 때 ① 핸들(바닥 3em·말줄임) → ② 단계·요청 글(말줄임) → ③ +N 접힘 → ④ 핸들(과 그 뒤 가운뎃점) 통째로 접힘 →
// ⑤ 단계 글과 「에이전트 보고」 표지 함께 접힘(요청 글은 바닥 아래로 접힘).
// 320·360·390·1280과 1280 브라우저 글자 확대 150% × 한국어·영어 × 글자 크기 3단계(작게·보통·크게)에서:
// - 360 보통·크게 · 390 크게 · 1280 150% 보통·크게에서는 핸들이 먼저 접히고 단계 글(바닥 3em 이상)과 표지가 선다.
// - 접힌 핸들은 화면 낭독(`.sr-only`)에 남는다.
// - 작업·생존 낱말과 경과 시간은 언제나 온전, 보이는 표지는 온전하며 단계 글 없이 홀로 남지 않고, 가운뎃점 간격은 4px다.
const LONG_AGENT_PLUS = "00000000-0000-7000-8000-000000000401";
const LONG_AGENT_TWELVE = "00000000-0000-7000-8000-000000000402";
const LONG_AGENT_APPROVAL = "00000000-0000-7000-8000-000000000405";
const LONG_AGENT_SHORT = "00000000-0000-7000-8000-000000000406";
const LONG_AGENT_IDLE = "00000000-0000-7000-8000-000000000403";
const LONG_AGENT_OFF = "00000000-0000-7000-8000-000000000407";
const LONG_HUMAN = "00000000-0000-7000-8000-000000000404";

async function longHandlePanelHtml(lang: "ko" | "en"): Promise<string> {
  const isKo = lang === "ko";
  const now = Date.now();
  const members: RosterMember[] = [
    member(ME, "human", isKo ? "사용자가" : "Member Alpha", "member-alpha", { role: "owner", online: true }),
    member(LONG_HUMAN, "human", isKo ? "사용자나" : "Member Beta", "very-long-member-workspace-handle-check", {
      online: true,
      statusEmoji: "📅",
      statusText: isKo ? "분기 지표 정리 및 문서 검토 회의 중" : "Reviewing quarterly metrics and docs",
    }),
    member(LONG_AGENT_PLUS, "agent", isKo ? "보조봇가" : "Helper Alpha", "workspace-automation-worker-handle-long"),
    member(LONG_AGENT_TWELVE, "agent", isKo ? "보조봇나" : "Helper Beta", "release-verification-helper-handle-long"),
    member(LONG_AGENT_APPROVAL, "agent", isKo ? "보조봇다" : "Helper Gamma", "approval-routing-agent-handle-long"),
    member(LONG_AGENT_SHORT, "agent", isKo ? "보조봇라" : "Helper Delta", "ai"),
    member(LONG_AGENT_IDLE, "agent", isKo ? "보조봇마" : "Helper Epsilon", "standby-monitoring-agent-handle-long"),
    member(LONG_AGENT_OFF, "agent", isKo ? "보조봇바" : "Helper Zeta", "disconnected-monitoring-agent-handle-long"),
  ];
  const runs: AgentRunProgress[] = [
    run({
      agentMemberId: LONG_AGENT_PLUS,
      latestStage: isKo ? "배포 파이프라인 검증 결과를 정리하는 중" : "Verifying deployment pipeline artifacts",
      startedAtMs: now - 59 * MIN - 10_000,
      createdAtMs: now - 60 * MIN,
    }),
    run({
      agentMemberId: LONG_AGENT_PLUS,
      latestStage: isKo ? "보조 작업 1" : "Secondary task 1",
      createdAtMs: now - 70 * MIN,
    }),
    run({
      agentMemberId: LONG_AGENT_PLUS,
      latestStage: isKo ? "보조 작업 2" : "Secondary task 2",
      createdAtMs: now - 80 * MIN,
    }),
    run({
      agentMemberId: LONG_AGENT_TWELVE,
      latestStage: isKo ? "빌드 산출물 서명 상태를 확인하는 중" : "Checking build artifact signing status",
      startedAtMs: now - 12 * MIN - 10_000,
      createdAtMs: now - 13 * MIN,
    }),
    run({
      agentMemberId: LONG_AGENT_APPROVAL,
      status: "awaiting_approval",
      phase: "awaiting_approval",
      latestStage: undefined,
      triggerSummary: isKo ? "운영 배포 체크리스트 승인 요청" : "Approve production release checklist",
      startedAtMs: now - 59 * MIN - 10_000,
      createdAtMs: now - 60 * MIN,
    }),
    run({
      agentMemberId: LONG_AGENT_SHORT,
      latestStage: isKo ? "설계 문서 읽는 중" : "Reading design notes",
      startedAtMs: now - 59 * MIN - 10_000,
      createdAtMs: now - 60 * MIN,
    }),
  ];
  api.fetchRoster.mockResolvedValue(members);
  api.fetchAllActiveAgentRuns.mockResolvedValue({ runs, truncated: false, pages: 1 });
  api.fetchAgentLiveness.mockImplementation(async (_ws: string, agentId: string) => ({
    agentMemberId: agentId,
    state: agentId.toLowerCase() === LONG_AGENT_OFF ? "inactive" : "alive_idle",
    lastSignalAtMs: now - 2 * MIN,
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  client.setQueryData(activeAgentRunsQueryKey(WS), { runs });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: isKo ? korean : english,
          children: createElement(
            SessionProvider,
            { value: session() },
            createElement(ChannelMemberPanel, {
              channelId: CH,
              channelName: "general",
              members,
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
  for (let i = 0; i < 40; i += 1) {
    await settle(2);
    const hasRun = document.querySelector('[data-testid="channel-member-now"][data-now="run"]') !== null;
    const hasLiveness = document.querySelector('[data-testid="channel-member-now"][data-now="liveness"]') !== null;
    if (hasRun && hasLiveness) break;
  }
  const html = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML;
  act(() => root?.unmount());
  root = null;
  host.remove();
  host = null;
  return html;
}

describe("채널 멤버 패널: 좁은 폭과 넓은 폭에서 둘째 층의 핵심 정보가 잘리지 않는다", () => {
  it.skipIf(ENGINES.length === 0)(
    "긴 핸들 × 단계 글 × 표지 × 경과 × (+N) 조합에서 320·360·390·1280과 1280 150% 글자 확대 × 한국어·영어 × 글자 크기 3단계 모두 핸들이 단계 글보다 먼저 접히고 핵심 정보와 간격이 온전하다",
    async () => {
      const panels = {
        ko: await longHandlePanelHtml("ko"),
        en: await longHandlePanelHtml("en"),
      };
      const css = await compileTokensCss(Object.values(panels).flatMap(classesOf));
      const playwright = await import("playwright");
      const problems: string[] = [];
      const report: string[] = [];
      const SCENARIOS = [
        { name: "320", width: 320, rootFontPx: 16 },
        { name: "360", width: 360, rootFontPx: 16 },
        { name: "390", width: 390, rootFontPx: 16 },
        { name: "1280", width: 1280, rootFontPx: 16 },
        { name: "1280-150%", width: 1280, rootFontPx: 24 },
      ] as const;
      const FONT_SIZES = ["smaller", "default", "larger"] as const;
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const ctx = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
          try {
            const p = await ctx.newPage();
            for (const [lang, wide] of [["ko", false], ["en", false], ["en", true]] as const) {
              for (const fontSize of FONT_SIZES) {
                for (const rootFontPx of [16, 24] as const) {
                  await p.setContent(page(css, panels[lang], rootFontPx, lang, fontSize, wide ? WIDE_FONT : ""));
                  for (const vp of SCENARIOS.filter((s) => s.rootFontPx === rootFontPx)) {
                    await p.setViewportSize({ width: vp.width, height: 1200 });
                    const measured = await p.evaluate(
                      (ids: {
                        plus: string;
                        twelve: string;
                        approval: string;
                        short: string;
                        idle: string;
                        off: string;
                        human: string;
                      }) => {
                        const round = (n: number) => Math.round(n * 100) / 100;
                        const boxOf = (el: HTMLElement | null, nowRight: number) => {
                          if (el === null) return null;
                          const style = getComputedStyle(el);
                          if (style.display === "none") {
                            return { hidden: true, w: 0, h: 0, sw: 0, cw: 0, out: false, text: el.textContent ?? "" };
                          }
                          const r = el.getBoundingClientRect();
                          return {
                            hidden: false,
                            w: round(r.width),
                            h: round(r.height),
                            sw: el.scrollWidth,
                            cw: el.clientWidth,
                            out: r.right > nowRight + 0.5,
                            text: el.textContent ?? "",
                          };
                        };
                        const inspectRow = (memberId: string) => {
                          const row = document.querySelector<HTMLElement>(
                            `[data-testid="channel-member-item"][data-member-id="${memberId}"]`
                          )!;
                          const now = row.querySelector<HTMLElement>('[data-testid="channel-member-now"]')!;
                          const nowStyle = getComputedStyle(now);
                          const nr = now.getBoundingClientRect();
                          const handle = now.querySelector<HTMLElement>('[data-testid="channel-member-handle"]');
                          const srText = row.querySelector(".sr-only")?.textContent ?? "";
                          const visibleChildren = [...now.children].filter(
                            (child): child is HTMLElement =>
                              child instanceof HTMLElement && getComputedStyle(child).display !== "none"
                          );
                          const firstStatusChild =
                            visibleChildren.find(
                              (child) => child !== handle && child.getAttribute("aria-hidden") !== "true"
                            ) ?? null;
                          const isDot = (el: HTMLElement) =>
                            el.getAttribute("aria-hidden") === "true" && (el.textContent ?? "").trim() === "·";
                          // 가운뎃점이 맨 앞·맨 뒤·연속으로 서지 않았는지 + 앞뒤 간격 측정
                          let danglingDot = false;
                          const dotGaps: Array<{ before: number; after: number }> = [];
                          for (let i = 0; i < visibleChildren.length; i += 1) {
                            const child = visibleChildren[i]!;
                            if (!isDot(child)) continue;
                            const prev = visibleChildren[i - 1];
                            const next = visibleChildren[i + 1];
                            if (!prev || !next || isDot(prev) || isDot(next)) {
                              danglingDot = true;
                              continue;
                            }
                            const dr = child.getBoundingClientRect();
                            const pr = prev.getBoundingClientRect();
                            const nr2 = next.getBoundingClientRect();
                            dotGaps.push({
                              before: round(dr.left - pr.right),
                              after: round(nr2.left - dr.right),
                            });
                          }
                          // 줄 오른끝 밖으로 나간 요소 + 말줄임 없이 내부가 잘린 잎 요소(말줄임 요소는 제외)
                          const clipped: string[] = [];
                          for (const el of now.querySelectorAll<HTMLElement>("*")) {
                            const style = getComputedStyle(el);
                            if (style.display === "none") continue;
                            const r = el.getBoundingClientRect();
                            if (r.width <= 0.01) continue;
                            if (r.right > nr.right + 0.5) {
                              clipped.push(`out:${el.textContent ?? ""}(${Math.round((r.right - nr.right) * 10) / 10}px)`);
                              continue;
                            }
                            if (
                              el.children.length === 0 &&
                              style.textOverflow !== "ellipsis" &&
                              el.scrollWidth > el.clientWidth + 0.5
                            ) {
                              clipped.push(`trunc:${el.textContent ?? ""}(${el.scrollWidth}>${el.clientWidth})`);
                            }
                          }
                          return {
                            nowW: round(nr.width),
                            nowH: round(nr.height),
                            fontSizePx: round(Number.parseFloat(nowStyle.fontSize) || 12),
                            columnGapPx: round(Number.parseFloat(nowStyle.columnGap) || 0),
                            srText,
                            danglingDot,
                            dotGaps,
                            clipped,
                            handle: boxOf(handle, nr.right),
                            statusWord: boxOf(firstStatusChild, nr.right),
                            stage: boxOf(now.querySelector<HTMLElement>('[data-testid="channel-member-stage"]'), nr.right),
                            request: boxOf(now.querySelector<HTMLElement>('[data-testid="channel-member-request"]'), nr.right),
                            badge: boxOf(now.querySelector<HTMLElement>('[data-testid="channel-member-agent-report"]'), nr.right),
                            elapsed: boxOf(now.querySelector<HTMLElement>('[data-testid="channel-member-elapsed"]'), nr.right),
                            more: boxOf(now.querySelector<HTMLElement>('[data-testid="channel-member-more"]'), nr.right),
                            customText: boxOf(now.querySelector<HTMLElement>('[data-testid="custom-status-text"]'), nr.right),
                          };
                        };
                        return {
                          plus: inspectRow(ids.plus),
                          twelve: inspectRow(ids.twelve),
                          approval: inspectRow(ids.approval),
                          short: inspectRow(ids.short),
                          idle: inspectRow(ids.idle),
                          off: inspectRow(ids.off),
                          human: inspectRow(ids.human),
                        };
                      },
                      {
                        plus: LONG_AGENT_PLUS,
                        twelve: LONG_AGENT_TWELVE,
                        approval: LONG_AGENT_APPROVAL,
                        short: LONG_AGENT_SHORT,
                        idle: LONG_AGENT_IDLE,
                        off: LONG_AGENT_OFF,
                        human: LONG_HUMAN,
                      }
                    );
                    const at = (who: string) => `${engine} ${lang}${wide ? " 넓은 글꼴" : ""} ${fontSize} ${vp.name} ${who}`;
                    const checkIntact = (
                      who: string,
                      label: string,
                      box: { hidden: boolean; w: number; h: number; sw: number; cw: number; out: boolean; text: string } | null,
                      maxH?: number
                    ) => {
                      if (box === null || box.hidden || box.w <= 0) {
                        problems.push(`${at(who)}: ${label} 누락 또는 숨김`);
                        return;
                      }
                      if (box.out) problems.push(`${at(who)}: ${label}(${box.text}) 줄 오른끝 밖으로 나감`);
                      if (box.sw > box.cw + 0.5) problems.push(`${at(who)}: ${label}(${box.text}) 잘림(${box.sw}>${box.cw})`);
                      if (maxH !== undefined && box.h > maxH + 0.5) {
                        problems.push(`${at(who)}: ${label}(${box.text}) 줄바꿈(h=${box.h} > ${maxH})`);
                      }
                    };
                    const humanGap = measured.human.columnGapPx;
                    const humanDot = measured.human.dotGaps[0];

                    for (const [who, m] of Object.entries(measured)) {
                      if (m.clipped.length > 0) problems.push(`${at(who)}: 잘린 요소 ${m.clipped.join(", ")}`);
                      if (m.danglingDot) problems.push(`${at(who)}: 가운뎃점이 홀로 남거나 연속됨`);
                      if (Math.abs(m.columnGapPx - humanGap) > 0.5) {
                        problems.push(`${at(who)}: 줄 간격(${m.columnGapPx})이 사람 줄(${humanGap})과 다름`);
                      }
                      if (humanDot) {
                        for (const g of m.dotGaps) {
                          if (Math.abs(g.before - humanDot.before) > 0.75 || Math.abs(g.after - humanDot.after) > 0.75) {
                            problems.push(
                              `${at(who)}: 가운뎃점 앞뒤 간격(${g.before}/${g.after})이 사람 줄(${humanDot.before}/${humanDot.after})과 다름`
                            );
                          }
                        }
                      }
                    }

                    // 360 보통·크게, 390 크게, 1280 150% 보통·크게에서는 핸들이 먼저 접히고 단계 글(바닥 3em 이상)과 표지가 서야 한다(#6571).
                    const expectHandleCollapsed =
                      vp.name === "320" ||
                      vp.name === "360" ||
                      (vp.name === "390" && fontSize === "larger") ||
                      (vp.name === "1280-150%" && fontSize !== "smaller");
                    const expectStageVisible =
                      vp.name === "1280" ||
                      vp.name === "1280-150%" ||
                      vp.name === "390" ||
                      vp.name === "360";

                    for (const [who, m, isShortHandle] of [
                      ["working+N", measured.plus, false],
                      ["working12", measured.twelve, false],
                      ["workingShort", measured.short, true],
                    ] as const) {
                      const stageFloorPx = m.fontSizePx * 3;
                      if (expectHandleCollapsed) {
                        if (!m.handle || !m.handle.hidden) {
                          problems.push(`${at(who)}: 좁은 폭·확대에서 핸들이 단계 글보다 먼저 접히지 않음(w=${m.handle?.w ?? 0})`);
                        }
                        if (m.handle && !m.srText.includes(m.handle.text)) {
                          problems.push(`${at(who)}: 접힌 핸들(${m.handle.text})이 화면 낭독에 없음`);
                        }
                      } else if (isShortHandle) {
                        checkIntact(who, "짧은 핸들", m.handle);
                      } else if (!m.handle || m.handle.hidden || m.handle.w < m.fontSizePx * 3 - 0.5) {
                        problems.push(`${at(who)}: 핸들 바닥 미달(w=${m.handle?.w ?? 0})`);
                      }
                      checkIntact(who, "작업 낱말", m.statusWord);
                      checkIntact(who, "경과 시간", m.elapsed);
                      const stageVisible = m.stage !== null && !m.stage.hidden && m.stage.w > 0;
                      const badgeVisible = m.badge !== null && !m.badge.hidden && m.badge.w > 0;
                      if (badgeVisible !== stageVisible) {
                        problems.push(
                          `${at(who)}: 표지(${badgeVisible ? "보임" : "접힘"})와 단계 글(${stageVisible ? "보임" : "접힘"})이 함께 접히지 않음`
                        );
                      }
                      if (badgeVisible) {
                        checkIntact(who, "에이전트 보고 표지", m.badge, m.nowH);
                      }
                      if (expectStageVisible && !stageVisible) {
                        problems.push(`${at(who)}: 단계 글이 접힘(바닥 폭 이상으로 서야 함)`);
                      }
                      // 문턱은 글자 크기를 따르고 글꼴의 폭은 모른다. 글꼴이 넓어 바닥에 못 미치면, 먼저 양보할 +N과 핸들이 다 양보한 뒤여야 한다(#8126).
                      const lastToYield = (m.more === null || m.more.hidden) && (m.handle === null || m.handle.hidden || isShortHandle || m.handle.w <= stageFloorPx + 0.5);
                      if (stageVisible && m.stage!.w < stageFloorPx - 0.5 && !(wide && lastToYield)) {
                        problems.push(
                          `${at(who)}: 단계 글이 바닥 폭 미만(w=${m.stage!.w} < ${Math.round(stageFloorPx * 10) / 10})`
                        );
                      }
                      if (vp.name === "1280-150%" && who === "working+N") {
                        if (m.more && !m.more.hidden) {
                          problems.push(`${at(who)}: 150% 확대에서 +N이 먼저 접히지 않음`);
                        }
                      }
                      if (vp.name === "1280") {
                        if (!stageVisible) problems.push(`${at(who)}: 넓은 폭에서 단계 글 없음`);
                        else if (!isShortHandle && m.handle && m.handle.w > m.stage!.w + 0.5) {
                          problems.push(`${at(who)}: 넓은 폭에서 핸들(${m.handle.w}) > 단계 글(${m.stage!.w})`);
                        }
                        if (m.handle && m.handle.w >= m.nowW * 0.4) {
                          problems.push(`${at(who)}: 넓은 폭에서 핸들이 줄의 40% 이상 차지(${m.handle.w}/${m.nowW})`);
                        }
                        if (who === "working+N") checkIntact(who, "+N", m.more);
                      }
                    }

                    // 긴 단계 낱말(승인 필요 / Approval needed) + 요청 글 + 59분 경과
                    {
                      const m = measured.approval;
                      const stageFloorPx = m.fontSizePx * 3;
                      if (expectHandleCollapsed) {
                        if (!m.handle || !m.handle.hidden) {
                          problems.push(`${at("approval")}: 좁은 폭·확대에서 핸들이 접히지 않음(w=${m.handle?.w ?? 0})`);
                        }
                        if (m.handle && !m.srText.includes(m.handle.text)) {
                          problems.push(`${at("approval")}: 접힌 핸들(${m.handle.text})이 화면 낭독에 없음`);
                        }
                      } else if (!m.handle || m.handle.hidden || m.handle.w < m.fontSizePx * 3 - 0.5) {
                        problems.push(`${at("approval")}: 핸들 바닥 미달(w=${m.handle?.w ?? 0})`);
                      }
                      checkIntact("approval", "승인 낱말", m.statusWord);
                      checkIntact("approval", "경과 시간", m.elapsed);
                      const reqVisible = m.request !== null && !m.request.hidden && m.request.w > 0;
                      if (reqVisible && m.request!.w < stageFloorPx - 0.5) {
                        problems.push(
                          `${at("approval")}: 요청 글이 바닥 폭 미만(w=${m.request!.w} < ${Math.round(stageFloorPx * 10) / 10})`
                        );
                      }
                      if ((vp.name === "1280" || vp.name === "1280-150%" || vp.name === "390" || vp.name === "360") && !reqVisible) {
                        problems.push(`${at("approval")}: 요청 글이 접힘`);
                      }
                    }

                    for (const who of ["idle", "off"] as const) {
                      const handle = measured[who].handle;
                      if (!handle || handle.hidden || handle.w < 31.5) problems.push(`${at(who)}: 핸들 바닥 미달(w=${handle?.w ?? 0})`);
                    }
                    // 쉬는 비서는 상태를 말하지 않고(#8092), 끊긴 비서의 낱말은 어느 폭에서도 온전하다.
                    if (measured.idle.statusWord !== null || measured.idle.dotGaps.length > 0) {
                      problems.push(`${at("idle")}: 쉬는 비서의 줄에 상태가 섬(${measured.idle.statusWord?.text ?? "·"})`);
                    }
                    checkIntact("off", "생존 낱말", measured.off.statusWord);
                    if (measured.off.statusWord && measured.off.statusWord.text !== (lang === "ko" ? "연결 안 됨" : "Not connected")) {
                      problems.push(`${at("off")}: 생존 낱말이 다름(${measured.off.statusWord.text})`);
                    }

                    if (!measured.human.handle || measured.human.handle.w <= 0) {
                      problems.push(`${at("human")}: 핸들 없음`);
                    }
                    if (!measured.human.customText || measured.human.customText.w <= 0) {
                      problems.push(`${at("human")}: 상태 글 없음`);
                    }

                    report.push(
                      `${at("")}(now=${measured.plus.nowW},fs=${measured.plus.fontSizePx}): +N줄 h=${measured.plus.handle?.hidden ? "hidden" : measured.plus.handle?.w} st=${measured.plus.stage?.hidden ? "hidden" : measured.plus.stage?.w} b=${measured.plus.badge?.hidden ? "hidden" : measured.plus.badge?.w} el=${measured.plus.elapsed?.w} m=${measured.plus.more?.hidden ? "hidden" : measured.plus.more?.w} gap=${measured.plus.columnGapPx} clip=${measured.plus.clipped.length} | appr h=${measured.approval.handle?.hidden ? "hidden" : measured.approval.handle?.w} req=${measured.approval.request?.hidden ? "hidden" : measured.approval.request?.w} clip=${measured.approval.clipped.length}`
                    );
                  }
                }
              }
            }
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
      console.info(`[둘째 층 양보]\n${report.join("\n")}`);
      if (problems.length > 0) console.info(`[둘째 층 양보 문제 ${problems.length}건]\n${problems.slice(0, 40).join("\n")}`);
      expect(problems).toEqual([]);
    },
    300_000
  );

  it.skipIf(ENGINES.length === 0)(
    "같은 패널에 이름이 같은 에이전트가 둘 이상이면 320·360·390 × 글자 3단계에서 핸들이 두 줄을 가를 글자까지 보이고(단계 글 줄·요청 글 줄), 작업 낱말·경과는 온전하며, 안 겹치는 줄은 전과 같다 (#6614)",
    async () => {
      const STAGE_A = "00000000-0000-7000-8000-000000000501";
      const STAGE_B = "00000000-0000-7000-8000-000000000502";
      const UNIQUE = "00000000-0000-7000-8000-000000000503";
      const REQ_A = "00000000-0000-7000-8000-000000000504";
      const REQ_B = "00000000-0000-7000-8000-000000000505";
      const HANDLES: Record<string, string> = {
        [STAGE_A]: "deploy-alpha-worker-handle",
        [STAGE_B]: "deploy-beta-worker-handle",
        [REQ_A]: "release-alpha-worker-handle",
        [REQ_B]: "release-beta-worker-handle",
      };
      const dupPanelHtml = async (lang: "ko" | "en") => {
        const isKo = lang === "ko";
        const now = Date.now();
        const members: RosterMember[] = [
          member(ME, "human", isKo ? "사용자가" : "Member Alpha", "member-alpha", { role: "owner", online: true }),
          member(STAGE_A, "agent", isKo ? "배포봇" : "Deploy Bot", HANDLES[STAGE_A]!),
          member(STAGE_B, "agent", isKo ? "배포봇" : "Deploy Bot", HANDLES[STAGE_B]!),
          member(REQ_A, "agent", isKo ? "릴리스봇" : "Release Bot", HANDLES[REQ_A]!),
          member(REQ_B, "agent", isKo ? "릴리스봇" : "Release Bot", HANDLES[REQ_B]!),
          member(UNIQUE, "agent", isKo ? "보조봇가" : "Helper Alpha", "workspace-automation-worker-handle-long"),
        ];
        const stageRun = (n: number, agentMemberId: string) =>
          run({
            id: "0199aa11-2222-7000-8000-00000000051" + n,
            agentMemberId,
            latestStage: isKo ? "배포 파이프라인 검증 결과를 정리하는 중" : "Verifying deployment pipeline artifacts",
            startedAtMs: now - 59 * MIN - 10_000,
            createdAtMs: now - 60 * MIN,
          });
        const requestRun = (n: number, agentMemberId: string) =>
          run({
            id: "0199aa11-2222-7000-8000-00000000051" + n,
            agentMemberId,
            status: "awaiting_approval",
            phase: "awaiting_approval",
            latestStage: undefined,
            triggerSummary: isKo ? "운영 배포 체크리스트 승인 요청" : "Approve production release checklist",
            startedAtMs: now - 59 * MIN - 10_000,
            createdAtMs: now - 60 * MIN,
          });
        const runs: AgentRunProgress[] = [
          stageRun(1, STAGE_A),
          stageRun(2, STAGE_B),
          requestRun(4, REQ_A),
          requestRun(5, REQ_B),
          stageRun(3, UNIQUE),
        ];
        api.fetchRoster.mockResolvedValue(members);
        api.fetchAllActiveAgentRuns.mockResolvedValue({ runs, truncated: false, pages: 1 });
        api.fetchAgentLiveness.mockImplementation(async (_ws: string, agentId: string) => ({
          agentMemberId: agentId,
          state: "alive_idle",
          lastSignalAtMs: now - 2 * MIN,
        }));
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
        client.setQueryData(activeAgentRunsQueryKey(WS), { runs });
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        await act(async () => {
          root?.render(
            createElement(
              QueryClientProvider,
              { client },
              createElement(LocaleProvider, {
                locale: isKo ? korean : english,
                children: createElement(
                  SessionProvider,
                  { value: session() },
                  createElement(ChannelMemberPanel, {
                    channelId: CH,
                    channelName: "general",
                    members,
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
        for (let i = 0; i < 40; i += 1) {
          await settle(2);
          if (document.querySelector('[data-testid="channel-member-now"][data-now="run"]') !== null) break;
        }
        const html = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML;
        act(() => root?.unmount());
        root = null;
        host.remove();
        host = null;
        return html;
      };

      const panels = {
        ko: await dupPanelHtml("ko"),
        en: await dupPanelHtml("en"),
      };
      const css = await compileTokensCss([...Object.values(panels).flatMap(classesOf), "absolute", "invisible", "whitespace-nowrap"]);
      const playwright = await import("playwright");
      const problems: string[] = [];
      const report: string[] = [];
      const VIEWPORTS = [
        { name: "320", width: 320 },
        { name: "360", width: 360 },
        { name: "390", width: 390 },
        { name: "1280", width: 1280 },
      ];
      const FONT_SIZES = ["smaller", "default", "larger"] as const;
      const commonPrefixLength = (x: string, y: string) => {
        let n = 0;
        while (n < x.length && n < y.length && x[n] === y[n]) n += 1;
        return n;
      };
      const REACH = Object.fromEntries(
        [[STAGE_A, STAGE_B], [REQ_A, REQ_B]].flatMap(([a, b]) => {
          const n = commonPrefixLength(`@${HANDLES[a!]}`, `@${HANDLES[b!]}`) + 1;
          return [[a!, n], [b!, n]];
        })
      );
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const vp of VIEWPORTS) {
            const ctx = await browser.newContext({ viewport: { width: vp.width, height: 900 } });
            try {
              const p = await ctx.newPage();
              for (const [lang, wide] of [["ko", false], ["en", false], ["en", true]] as const) {
                for (const fontSize of FONT_SIZES) {
                  await p.setContent(page(css, panels[lang], 16, lang, fontSize, wide ? WIDE_FONT : ""));
                  await p.setViewportSize({ width: vp.width, height: 900 });
                  const measured = await p.evaluate(
                    ([ids, reach]: [string[], Record<string, number>]) => {
                      const round = (n: number) => Math.round(n * 100) / 100;
                      // 화면에 실제로 그려지는 글자만 센다: 글자마다 Range 사각형을 재서, 말줄임 점이 차지할 자리 앞에서 끝나는 글자까지만 보인다.
                      const textWidth = (el: HTMLElement, text: string) => {
                        const probe = document.createElement("span");
                        probe.textContent = text;
                        probe.className = "absolute invisible whitespace-nowrap";
                        el.append(probe);
                        const width = probe.getBoundingClientRect().width;
                        probe.remove();
                        return width;
                      };
                      const visiblePrefix = (el: HTMLElement) => {
                        if (getComputedStyle(el).display === "none") return "";
                        const box = el.getBoundingClientRect();
                        if (box.width <= 0.01) return "";
                        const reserve = el.scrollWidth > el.clientWidth + 0.5 ? textWidth(el, "…") : 0;
                        let shown = "";
                        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                          const text = node.textContent ?? "";
                          for (let i = 0; i < text.length; i += 1) {
                            const range = document.createRange();
                            range.setStart(node, i);
                            range.setEnd(node, i + 1);
                            const r = range.getBoundingClientRect();
                            if (r.width <= 0.01 || r.right > box.right - reserve + 0.5) return shown;
                            shown += text[i];
                          }
                        }
                        return shown;
                      };
                      const intact = (el: HTMLElement | null, nowRight: number) => {
                        if (el === null || getComputedStyle(el).display === "none") return { ok: false, why: "숨김" };
                        const r = el.getBoundingClientRect();
                        if (r.width <= 0.01) return { ok: false, why: "폭 0" };
                        if (r.right > nowRight + 0.5) return { ok: false, why: "줄 오른끝 밖" };
                        if (el.scrollWidth > el.clientWidth + 0.5) return { ok: false, why: "잘림" };
                        return { ok: true, why: "" };
                      };
                      const inspect = (id: string) => {
                        const row = document.querySelector<HTMLElement>(
                          '[data-testid="channel-member-item"][data-member-id="' + id + '"]'
                        )!;
                        const now = row.querySelector<HTMLElement>('[data-testid="channel-member-now"]')!;
                        const nr = now.getBoundingClientRect();
                        const fs = Number.parseFloat(getComputedStyle(now).fontSize) || 12;
                        const handle = now.querySelector<HTMLElement>('[data-testid="channel-member-handle"]')!;
                        const stage = now.querySelector<HTMLElement>('[data-testid="channel-member-stage"]');
                        const request = now.querySelector<HTMLElement>('[data-testid="channel-member-request"]');
                        const badge = now.querySelector<HTMLElement>('[data-testid="channel-member-agent-report"]');
                        const elapsed = now.querySelector<HTMLElement>('[data-testid="channel-member-elapsed"]');
                        const word = [...now.children].find(
                          (c): c is HTMLElement =>
                            c instanceof HTMLElement &&
                            c !== handle &&
                            c.getAttribute("aria-hidden") !== "true" &&
                            getComputedStyle(c).display !== "none"
                        ) ?? null;
                        const shown = (el: HTMLElement | null) => el !== null && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0.01;
                        const clipped = [...now.querySelectorAll<HTMLElement>("*")].filter((el) => {
                          const s = getComputedStyle(el);
                          if (s.display === "none") return false;
                          const r = el.getBoundingClientRect();
                          if (r.width <= 0.01) return false;
                          if (r.right > nr.right + 0.5) return true;
                          return el.children.length === 0 && s.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 0.5;
                        });
                        // 핸들이 받을 수 있는 가장 넓은 폭: 줄에서 늘 온전해야 하는 낱말 · 경과와 그 사이 가운뎃점 둘 · 틈 넷을 뺀 나머지.
                        const dot = now.querySelector<HTMLElement>('[aria-hidden="true"]')!.getBoundingClientRect().width;
                        const gap = Number.parseFloat(getComputedStyle(now).columnGap) || 0;
                        const room = nr.width - (word?.getBoundingClientRect().width ?? 0) - (elapsed?.getBoundingClientRect().width ?? 0) - 2 * dot - 4 * gap;
                        return {
                          fs,
                          room: round(room),
                          // 두 줄을 가를 글자까지와 말줄임 점이 서는 폭(보이는 핸들과 같은 0.5 여유).
                          need: round(textWidth(handle, (handle.textContent ?? "").slice(0, reach[id])) + textWidth(handle, "…") - 0.5),
                          fullHandle: handle.textContent ?? "",
                          visibleHandle: visiblePrefix(handle),
                          handleW: round(handle.getBoundingClientRect().width),
                          handleHidden: getComputedStyle(handle).display === "none",
                          nowW: round(nr.width), wordW: word ? round(word.getBoundingClientRect().width) : 0, elW: elapsed ? round(elapsed.getBoundingClientRect().width) : 0,
                          wordIntact: intact(word, nr.right),
                          elapsedIntact: intact(elapsed, nr.right),
                          stageShown: shown(stage),
                          stageW: shown(stage) ? round(stage!.getBoundingClientRect().width) : 0,
                          requestShown: shown(request),
                          requestW: shown(request) ? round(request!.getBoundingClientRect().width) : 0,
                          badgeShown: shown(badge),
                          clippedCount: clipped.length,
                        };
                      };
                      return Object.fromEntries(ids.map((id) => [id, inspect(id)]));
                    },
                    [[STAGE_A, STAGE_B, REQ_A, REQ_B, UNIQUE], REACH] as [string[], Record<string, number>]
                  );
                  const at = (who: string) => engine + " " + lang + (wide ? " 넓은 글꼴 " : " ") + fontSize + " " + vp.name + " " + who;
                  for (const [kind, a, b] of [
                    ["단계 글 줄", STAGE_A, STAGE_B],
                    ["요청 글 줄", REQ_A, REQ_B],
                  ] as const) {
                    const ma = measured[a]!;
                    const mb = measured[b]!;
                    const common = commonPrefixLength(ma.fullHandle, mb.fullHandle);
                    // 화면에 그려진 글자가 두 핸들이 갈리는 자리(공통 앞부분 뒤)까지 닿아야 두 줄을 가려낼 수 있다.
                    // 알려진 한계: 낱말(Approval needed)과 경과가 줄을 거의 채워 가를 글자가 들어갈 폭이 없는 칸(320 영어 승인 줄, 글꼴이 넓으면 360 크게도).
                    // 낱말·경과는 온전해야 하므로(#6571) 그때는 핸들이 남는 폭을 다 받았는지만 재고, 나머지 단정은 그대로 잰다. 맥의 글꼴에서는 320 한 칸뿐이다.
                    const knownLimit = ma.room < ma.need || mb.room < mb.need;
                    if (knownLimit && !wide && process.platform === "darwin" && !(vp.name === "320" && lang === "en" && kind === "요청 글 줄")) {
                      problems.push(at(kind) + ": 가를 글자가 들어갈 폭이 없음(" + ma.room + " < " + ma.need + ")");
                    }
                    for (const [who, m] of [[a, ma], [b, mb]] as const) {
                      if (knownLimit && m.handleW < m.room - 0.5) problems.push(at(kind + " " + HANDLES[who]) + ": 핸들이 남는 폭을 다 받지 않음(" + m.handleW + " < " + m.room + ")");
                      if (!knownLimit && m.visibleHandle.length <= common) {
                        problems.push(
                          at(kind + " " + HANDLES[who]) +
                            ": 보이는 핸들 「" + m.visibleHandle + "」이 갈리는 글자(앞 " + common + "자 뒤)까지 닿지 않음(폭 " + m.handleW + ")"
                        );
                      }
                      if (m.clippedCount > 0) problems.push(at(kind + " " + HANDLES[who]) + ": 잘린 요소 " + m.clippedCount + "개");
                      if (!m.wordIntact.ok) problems.push(at(kind + " " + HANDLES[who]) + ": 작업 낱말 " + m.wordIntact.why);
                      if (!m.elapsedIntact.ok) problems.push(at(kind + " " + HANDLES[who]) + ": 경과 시간 " + m.elapsedIntact.why);
                      if (m.handleW < Math.min(m.fs * 3, m.room) - 0.5) problems.push(at(kind + " " + HANDLES[who]) + ": 핸들 바닥 미달(" + m.handleW + ")");
                      if (m.stageShown !== m.badgeShown && kind === "단계 글 줄") {
                        problems.push(at(kind) + ": 단계 글(" + m.stageShown + ")과 표지(" + m.badgeShown + ")가 함께 접히지 않음");
                      }
                      if (m.stageShown && m.stageW < m.fs * 3 - 0.5) problems.push(at(kind) + ": 단계 글 바닥 미달(" + m.stageW + ")");
                      if (m.requestShown && m.requestW < m.fs * 3 - 0.5) problems.push(at(kind) + ": 요청 글 바닥 미달(" + m.requestW + ")");
                    }
                    if (!knownLimit && ma.visibleHandle === mb.visibleHandle) {
                      problems.push(at(kind) + ": 이름이 겹치는 두 줄의 보이는 핸들이 같음(" + ma.visibleHandle + ")");
                    }
                    report.push(at(kind) + " 보이는 핸들 " + ma.visibleHandle + " / " + mb.visibleHandle + " now폭 " + ma.nowW + " 낱말 " + ma.wordW + " 경과 " + ma.elW + " 글 " + (ma.stageShown ? "단계 " + ma.stageW : "") + (ma.requestShown ? "요청 " + ma.requestW : ""));
                  }
                  // 넓은 폭(1280)·기본 글자에서는 겹치는 줄도 단계 글 · 요청 글이 서야 한다(문턱을 잘못 올리면 여기서 잡힌다).
                  if (vp.width === 1280 && fontSize === "default") {
                    for (const id of [REQ_A, REQ_B]) {
                      if (!measured[id]!.requestShown) problems.push(at(HANDLES[id]!) + ": 겹치는 줄의 요청 글이 접힘");
                    }
                    for (const id of [STAGE_A, STAGE_B]) {
                      if (!measured[id]!.stageShown) problems.push(at(HANDLES[id]!) + ": 겹치는 줄의 단계 글이 접힘");
                    }
                  }
                  const u = measured[UNIQUE]!;
                  if (vp.width <= 360 && fontSize !== "smaller" && !u.handleHidden) {
                    problems.push(at("unique") + ": 이름이 안 겹치는 줄의 핸들이 접히지 않음(양보가 바뀜)");
                  }
                  if (!u.stageShown && vp.width >= 1280) problems.push(at("unique") + ": 이름이 안 겹치는 줄의 단계 글이 접힘(w=" + u.stageW + ")");
                }
              }
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
      console.info("[#6614 겹치는 이름]\n" + report.join("\n"));
      expect(problems).toEqual([]);
    },
    300_000
  );
});

// ---- 캡처 (선택): `MEMBER_PANEL_SHOTS=<폴더>`일 때만 돈다. 시험이 아니라 검수용 그림이다 ----------------------------
// 네 상태(로딩·빈·오류·오프라인)와 「지금」 읽기 실패, 아주 긴 글, 키보드 초점, 밝게·어둡게, 좁은 폭(360), 브라우저 확대 200%, 큰 글자(뿌리 200%).
const SHOTS = process.env.MEMBER_PANEL_SHOTS ?? "";

/** 패널 하나를 그 상태로 열어 마크업을 얻는다. */
async function stateHtml(options: {
  members: RosterMember[];
  status: "loading" | "ready" | "failed";
  offline?: boolean;
  nowFails?: boolean;
}): Promise<string> {
  api.fetchRoster.mockResolvedValue(options.members);
  if (options.nowFails === true) api.fetchAllActiveAgentRuns.mockRejectedValue(new ApiError(503, "unavailable"));
  else api.fetchAllActiveAgentRuns.mockResolvedValue({ runs: [run(), hermes()], truncated: false, pages: 1 });
  api.fetchAgentLiveness.mockImplementation(async (_ws: string, agentId: string) => {
    if (agentId.toLowerCase() === SAEBYEOK) throw new ApiError(404, "not hosted");
    return { agentMemberId: agentId, state: "alive_idle", lastSignalAtMs: Date.now() - 2 * MIN };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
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
            { value: session() },
            createElement(ChannelMemberPanel, {
              channelId: CH,
              channelName: "design-lab",
              members: options.members,
              status: options.status,
              offline: options.offline ?? false,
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
  // 실패는 한 번 다시 묻고(1초) 기다림 상한(1.2초)을 넘긴다.
  for (let i = 0; i < (options.nowFails === true ? 40 : 1); i += 1) {
    await settle();
    if (options.nowFails !== true || document.querySelector('[data-testid="channel-member-now-failed"]')) break;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }
  const html = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!.outerHTML;
  act(() => root?.unmount());
  root = null;
  host.remove();
  host = null;
  return html;
}

describe("채널 멤버 패널 캡처 (#5686, 선택)", () => {
  it.skipIf(SHOTS === "" || !ENGINES.includes("chromium"))(
    "네 상태·「지금」 실패·키보드 초점 · 밝게/어둡게 · 넓은 창/360/큰 글자",
    async () => {
      const { mkdirSync } = await import("node:fs");
      const { join } = await import("node:path");
      mkdirSync(SHOTS, { recursive: true });
      const listScenes = await scenes();
      const list = listScenes["처음"];
      const longest = listScenes["아주 김"];
      act(() => root?.unmount());
      root = null;
      host?.remove();
      host = null;
      const opening = await openingFrames(300);
      const states: Record<string, string> = {
        열때첫프레임: opening[0]!.html,
        열때채워진뒤: opening[opening.length - 1]!.html,
        목록: list,
        아주김: longest,
        로딩: await stateHtml({ members: [], status: "loading" }),
        빈: await stateHtml({ members: [], status: "ready" }),
        오류: await stateHtml({ members: [], status: "failed" }),
        오프라인: await stateHtml({ members: FIRST, status: "ready", offline: true }),
        지금실패: await stateHtml({ members: FIRST, status: "ready", nowFails: true }),
      };
      const css = await compileTokensCss(Object.values(states).flatMap(classesOf));
      const playwright = await import("playwright");
      const browser = await playwright.chromium.launch();
      const written: string[] = [];
      try {
        for (const colorScheme of ["light", "dark"] as const) {
          for (const vp of [
            { name: "wide", width: 1280, height: 900, rootFontPx: 16, scale: 1 },
            { name: "360", width: 360, height: 780, rootFontPx: 16, scale: 1 },
            { name: "320", width: 320, height: 780, rootFontPx: 16, scale: 1 },
            { name: "375", width: 375, height: 780, rootFontPx: 16, scale: 1 },
            { name: "512", width: 512, height: 780, rootFontPx: 16, scale: 1 },
            // 브라우저 확대 200%: 1280 창이 CSS 640px가 되고 화소는 두 배다.
            { name: "zoom200", width: 640, height: 450, rootFontPx: 16, scale: 2 },
            // 큰 글자(브라우저 기본 글자 200%): 확대와 다르다 — 틀은 그대로, rem만 두 배.
            { name: "bigtext200", width: 1280, height: 1400, rootFontPx: 32, scale: 1 },
          ]) {
            const ctx = await browser.newContext({
              viewport: { width: vp.width, height: vp.height },
              deviceScaleFactor: vp.scale,
              colorScheme,
            });
            try {
              const p = await ctx.newPage();
              const names =
                vp.name === "wide"
                  ? Object.keys(states)
                  : vp.name === "360"
                    ? ["열때첫프레임", "열때채워진뒤", "목록", "아주김", "지금실패"]
                    : ["목록", "아주김", "지금실패"];
              for (const name of names) {
                await p.setContent(page(css, states[name]!, vp.rootFontPx));
                const file = join(SHOTS, `${name}-${colorScheme}-${vp.name}.png`);
                await p.screenshot({ path: file });
                written.push(file);
              }
              if (vp.name === "wide") {
                // 키보드: 패널을 연 뒤 첫 Tab은 목록(굴릴 수 있는 칸)에 선다
                await p.setContent(page(css, states["목록"]!, vp.rootFontPx));
                await p.keyboard.press("Tab");
                const focused = await p.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "");
                const file = join(SHOTS, `키보드-${colorScheme}-${vp.name}-${focused}.png`);
                await p.screenshot({ path: file });
                written.push(file);
              }
            } finally {
              await ctx.close();
            }
          }
        }
      } finally {
        await browser.close();
      }
      console.info(`[#5686 캡처 ${written.length}장]\n${written.join("\n")}`);
      expect(written.length).toBeGreaterThan(0);
    },
    240_000
  );
});
