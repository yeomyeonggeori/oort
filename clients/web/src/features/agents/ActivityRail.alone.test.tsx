// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Channel, RosterMember } from "@momo/core/lib/api";
import { requestWord, runPhaseLabel } from "@momo/core/features/agents/runPhase";
import { TEAM_AI_DELEGATION_WAIT_COPY, TEAM_AI_DELEGATION_WAIT_SHORT_COPY } from "@momo/core/features/timeline/teamAiDelegationView";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage as say, koreanLocale } from "@/testing/koLocale";
import "@/lib/coreHost";
import { ComposerActivityRail } from "./ActivityRail";
import { AgentWorkingRail } from "./AgentWorkingRail";
import { nudgeRunProgress } from "./agentRunProgressStore";
import { RequestThoughtLine } from "./RequestThoughtLine";

// 에이전트와의 1:1에서는 입력창 위 줄 하나가 말한다 (#8126). 글 아래 줄이 하던 말(마감 안내 · 소식 끊김 · 낭독 · 과정으로 가는 길)이 이 줄에
// 그대로 있는가. 서버의 답(fetch)만 가짜이고 읽기 · 스토어 · 줄은 제품의 것이다. 자리와 0px은 `comettoClear.browser.test`가 잰다.

const panel = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./workLogStore", async (original) => ({ ...(await original<typeof import("./workLogStore")>()), openWorkPanel: panel.open }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const HELPER = "00000000-0000-7000-8000-000000000301";
const DM = "00000000-0000-7000-8000-000000000202";
const RUN = "0199aa11-2222-7000-8000-0000000000d1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const NAME = "나".repeat(3);
const STAGE = "가".repeat(5);
const LATER = "다".repeat(5);

const roster = [
  { id: ME, kind: "human", displayName: "라".repeat(3) },
  { id: HELPER, kind: "agent", displayName: NAME, defaultIdentity: true },
].map((each) => ({ workspaceId: WS, status: "active", handle: each.id.slice(-3), channelCount: 1, channelIds: [DM], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...each })) as unknown as RosterMember[];
const spent = { promptTokens: 1, completionTokens: 1, webSearches: 0, estimated: false, delegations: 0 };

const run = (phase: AgentRunProgress["phase"], over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({
  id: RUN, channelId: DM, agentMemberId: HELPER, triggerMessageId: "0199aa11-2222-7000-8000-0000000000e1", phase, status: phase === "claimed" ? "queued" : phase, leaseState: phase === "running" ? "live" : "none", ahead: [], stepCount: 1,
  createdAtMs: T0, startedAtMs: T0, updatedAtMs: Date.now(), lastEventAtMs: Date.now(), ...over,
});

let runs: AgentRunProgress[] = [];
let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  runs = [];
  panel.open.mockReset();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    new Response(JSON.stringify(String(input).includes("/agent-runs/progress") ? { runs } : { approvals: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const read = async (next: AgentRunProgress[]) => {
  runs = next;
  act(() => nudgeRunProgress(DM));
  await pass(50);
};

async function mount(alone: boolean, threadRun?: AgentRunProgress, assistant = false) {
  const members = assistant ? [roster[0]!, { ...roster[1]!, defaultIdentity: undefined, product: "muse" as const }] : roster;
  const directory = makeDirectory(members);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchInterval: false } } });
  client.setQueryData(["channels", WS], [{ id: DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, HELPER] }] as Channel[]);
  client.setQueryData(["roster", WS], members);
  const session = { session: { member: { id: ME, workspaceId: WS, kind: "human" } }, workspaceId: WS, realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
  const tree = (thread?: AgentRunProgress) => (
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SessionProvider value={session}>
            <AgentWorkingRail />
            <ComposerActivityRail channelId={DM} directory={directory} reserved live alone={alone} />
            {thread && <RequestThoughtLine run={thread} directory={directory} />}
          </SessionProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  const view = render(tree(threadRun));
  await pass(0);
  return (thread?: AgentRunProgress) => view.rerender(tree(thread));
}

const line = () => screen.queryByTestId("composer-working-text")?.textContent ?? null;
const aloud = () => screen.getByTestId("composer-ask-announce").textContent;
const doing = NAME + " · 일하는 중";
/** 비서가 스스로 적은 단계는 줄에 보이고, 낭독은 상태가 바뀔 때만 한다. */
const showing = (stage: string) => NAME + " · " + stage;

describe("에이전트와의 1:1에서 입력창 위 줄 (#8126)", () => {
  it.each([true, false])("비서는 상태가 달라질 때만 새로 읽는다 (단둘 %s)", async alone => {
    runs = [run("queued", { queuePosition: 1, startedAtMs: undefined })];
    await mount(alone, undefined, true);
    expect(aloud()).toBe(`${NAME} · 부르는 중`);
    expect(line()).toBeNull();
    // 그림만 보이지 않게 먼저 풀고, 받으면 같은 그림이 그대로 드러난다.
    const art = screen.getByTestId("assistant-motion");
    expect(art.closest("[data-coming]")?.className).toContain("invisible");
    await read([run("claimed", { claimedAtMs: T0 })]);
    expect(line()).toBe(`${NAME} · 일하는 중`);
    expect(screen.getByTestId("assistant-motion")).toBe(art);
    expect(art.closest("[data-coming]")).toBeNull();
    expect(aloud()).toBe(doing);
    await read([run("running", { latestStage: STAGE })]);
    expect(line()).toBe(showing(STAGE));
    expect(aloud()).toBe(doing);
    await read([run("succeeded", { finishedAtMs: Date.now() })]);
    expect(aloud()).toBe(`${NAME} ${requestWord("done", say)}`);
  });

  it("앞에 남은 일 · 하는 일 · 끝을 한 번씩만 소리 내어 읽고, 단계가 바뀌어도 끼어들지 않는다", async () => {
    runs = [run("queued", { turnsAhead: 2, startedAtMs: undefined })];
    await mount(true);
    // 받기 전에는 줄이 서지 않고 낭독만 한다(#8092).
    expect(line()).toBeNull();
    expect(aloud()).toBe(`${NAME} · 앞의 일을 하는 중`);
    await read([run("running", { latestStage: STAGE })]);
    expect(line()).toBe(showing(STAGE));
    const begun = doing;
    expect(aloud()).toBe(begun);
    await read([run("running", { latestStage: LATER, updatedAtMs: T0 + 1 })]);
    expect(line()).toBe(showing(LATER));
    expect(aloud()).toBe(begun);
    await read([run("succeeded", { finishedAtMs: Date.now() })]);
    expect(line()).toBeNull();
    expect(aloud()).toBe(`${NAME} ${requestWord("done", say)}`);
  });

  it("실패와 시간 초과로 끝난 것도 읽는다", async () => {
    runs = [run("running")];
    await mount(true);
    await read([run("failed", { finishedAtMs: Date.now() })]);
    expect(aloud()).toBe(`${NAME} ${requestWord("failed", say)}`);
    await read([run("timed_out", { finishedAtMs: Date.now() })]);
    expect(aloud()).toBe(`${NAME} ${runPhaseLabel({ phase: "timed_out", leaseState: "none", queuedAtMs: T0 }, say)}`);
  });

  it("스레드 판이 같은 일을 읽는 동안에는 낭독을 되풀이하지 않는다", async () => {
    const working = run("running", { latestStage: STAGE });
    runs = [working];
    const again = await mount(true, working);
    expect(aloud()).toBe("");
    expect(screen.getAllByRole("status").filter((each) => each.textContent !== "")).toHaveLength(1);
    again();
    await pass(0);
    expect(aloud()).toBe(doing);
  });

  it("90초 넘게 소식이 없으면 몇 분째인지 말한다", async () => {
    runs = [run("running", { latestStage: STAGE })];
    await mount(true);
    await pass(80_000);
    expect(line()).toBe(showing(STAGE));
    await pass(50_000);
    expect(line()).toBe(showing(STAGE));
    expect(screen.getByTestId("composer-working-open").getAttribute("aria-label")).toContain(say("timeline.agentRail.quiet", { minutes: "2" }));
  });

  it("Hermes를 기다리는 동안에는 마감 안내가 붙고, 마감을 넘기면 소식 없음으로 바뀐다", async () => {
    const handed = "위임: 팀 Hermes · 그림";
    runs = [run("running", { latestStage: handed, spent })];
    await mount(true);
    await pass(100_000);
    const wait = screen.getByTestId("composer-working-wait");
    expect(line()).toBe(showing(handed));
    expect(wait.textContent).toBe(` · ${say(TEAM_AI_DELEGATION_WAIT_COPY.image, { minutes: 2 })}${say(TEAM_AI_DELEGATION_WAIT_SHORT_COPY.image, { minutes: 2 })}`);
    await pass(30_000);
    expect(screen.queryByTestId("composer-working-wait")).toBeNull();
    expect(line()).toBe(showing(handed));
  });

  it("코메토도 같은 창에서 본다", async () => {
    runs = [run("running")];
    await mount(true);
    vi.useRealTimers();
    fireEvent.click(screen.getByTestId("composer-working-open"));
    const section = await screen.findByTestId("composer-working-agent");
    expect(section.textContent).toContain("그만하기");
    expect(screen.getByTestId("activity-close")).toBeTruthy();
    expect(panel.open).not.toHaveBeenCalled();
  });

  it("채널의 줄은 예전 그대로다: 낭독도 소식 없음도 없다", async () => {
    runs = [run("running", { latestStage: STAGE, lastEventAtMs: T0 - 5 * MIN })];
    await mount(false);
    expect(line()).toBe(showing(STAGE));
    expect(aloud()).toBe("");
  });
});
