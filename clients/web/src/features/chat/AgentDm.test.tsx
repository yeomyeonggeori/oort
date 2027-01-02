// @vitest-environment jsdom

import { AgentCard as LazyAgentCard } from "@/features/timeline/lazyRowCards";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Channel, RosterMember } from "@momo/core/lib/api";
import { useRef } from "react";
import type { Message } from "@momo/core/lib/api";
import type { ChannelAsk } from "@momo/core/features/approvals/channelAsks";
import { workItemQueryKeys } from "@momo/core/features/workItems/api";
import { ComposerActivityRail } from "@/features/agents/ActivityRail";
import { DmHeadNote } from "./ChannelHead";
import { signalFromProgress } from "@momo/core/features/agents/runPhase";
import { resetOurRuns } from "@momo/core/features/agents/ourRuns";
import { agentLivenessQueryKey } from "@/features/agents/useAgentLiveness";
import { clearAgentWorking, markAgentWorking } from "@/features/agents/agentWorkingSignal";
import { AgentWorkingRail } from "@/features/agents/AgentWorkingRail";
import { nudgeRunProgress } from "@/features/agents/agentRunProgressStore";
import { resetRequestCardsForTest, setRequestCardVisible } from "@/features/agents/requestCardStore";
import { AgentDm, DmCometto, useAgentDmSide } from "./AgentDm";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage as say, koreanLocale } from "@/testing/koLocale";
import "@/lib/coreHost";

let asks: ChannelAsk[] = [];
const work = vi.hoisted(() => ({ enabled: false }));
vi.mock("@momo/core/features/workItems/model", async (load) => ({
  ...await load<typeof import("@momo/core/features/workItems/model")>(),
  get WORK_ITEMS_LEDGER_ENABLED() { return work.enabled; },
}));
vi.mock("@/features/agents/useChannelAsks", () => ({ useChannelAsks: () => asks }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const HELPER = "00000000-0000-7000-8000-000000000301";
const DM = "00000000-0000-7000-8000-000000000202";
const RUN = "0199aa11-2222-7000-8000-0000000000d1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const NAME = "나".repeat(3);
const STAGE = "가".repeat(5);
const roster = [
  { id: ME, kind: "human", displayName: "라".repeat(3) },
  { id: HELPER, kind: "agent", displayName: NAME, defaultIdentity: true },
].map((each) => ({ workspaceId: WS, status: "active", handle: each.id.slice(-3), channelCount: 1, channelIds: [DM], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...each })) as unknown as RosterMember[];
const directory = makeDirectory(roster);
const run = (phase: AgentRunProgress["phase"], over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({
  id: RUN, channelId: DM, agentMemberId: HELPER, triggerMessageId: "0199aa11-2222-7000-8000-0000000000e1", phase, status: phase === "claimed" ? "queued" : phase, leaseState: phase === "running" ? "live" : "none", ahead: [], stepCount: 1,
  createdAtMs: T0, startedAtMs: T0, updatedAtMs: Date.now(), lastEventAtMs: Date.now(), ...over,
});

let runs: AgentRunProgress[] = [];
let ko: AppLocale;
beforeAll(() => LazyAgentCard.preload());
beforeAll(async () => {
  ko = await koreanLocale();
});
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  runs = [];
  asks = [];
  work.enabled = false;
  width = 1440;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    return new DOMRect(this.tagName === "MAIN" ? 324 : 0, 0, width, 800);
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    new Response(JSON.stringify(String(input).includes("/agent-runs/progress") ? { runs } : { approvals: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  resetRequestCardsForTest();
  resetOurRuns();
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

const ASK = "0199aa11-2222-7000-8000-0000000000f1";
const mine: Message = { id: "0199aa11-2222-7000-8000-0000000000e1", channelId: DM, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: "text", body: "시험판을 올려 줘", state: "sent", createdAtMs: T0 - 130_000 };
const card: Message = { ...mine, id: "0199aa11-2222-7000-8000-0000000000e2", seq: 2, authorMemberId: HELPER, type: "approval_request", body: "올릴까요?", props: { approval_id: ASK, action_type: "tool_call", intent: "올릴까요?", tool_call: { name: "deploy.staging" } } };


const reply = { ...mine, id: card.id, authorMemberId: HELPER, props: { source: "team_ai", run_id: RUN } };
const next = "0199aa11-2222-7000-8000-0000000000f2";
const other = { ...card, id: "0199aa11-2222-7000-8000-0000000000e3", props: { ...card.props, approval_id: next, intent: "이어서 할까요?" } };
const ask = (message = card, id = ASK) => ({
  approvalId: id, agentMemberId: HELPER, channelId: DM, mine: true, runId: RUN, messageId: message.id, question: message.body,
}) as ChannelAsk;
let width: number;
type Options = { compare?: boolean; occupied?: boolean; account?: string; live?: boolean; up?: boolean; external?: boolean; replied?: boolean; asked?: boolean };
function Place({ account = ME, occupied = false, live = true, up = false, external, replied, asked }: Options) {
  const region = useRef<HTMLDivElement>(null);
  const side = useAgentDmSide(region, account, occupied);
  return <div className="app-shell"><main><div ref={region}>
    <AgentDm key={account} peer={{ ...roster[1]!, defaultIdentity: external ? undefined : true }} directory={directory} channelId={DM}
      messages={asked ? [mine] : replied ? [mine, reply] : [mine, card, other]} live={live} side={side} name={NAME} profile={<h1>{NAME}</h1>} readingUp={up} />
  </div></main></div>;
}

async function mount(options: Options = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchInterval: false } } });
  client.setQueryData(["channels", WS], [{ id: DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, HELPER] }] as Channel[]);
  client.setQueryData(["roster", WS], roster);
  client.setQueryData(agentLivenessQueryKey(WS, HELPER), { agentMemberId: HELPER, state: "unresponsive" });
  const items = ["planned", "inProgress", "done", "planned", "planned"].map((status, i) => ({
    id: String(i), number: i + 1, title: "본문 " + i, doerMemberId: i === 3 ? ME : HELPER, proposal: i === 4, status,
  }));
  client.setQueryData([...workItemQueryKeys.lists(WS), "agent-dm", ME], { pages: [{ items }], pageParams: [undefined] });
  const session = { session: { member: { id: ME, workspaceId: WS, kind: "human" } }, workspaceId: WS, realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
  const tree = (opt: Options) => <LocaleProvider locale={ko}><QueryClientProvider client={client}>
    <MemoryRouter><SessionProvider value={session}>
      {!opt.compare && <AgentWorkingRail />}<Place {...opt} />
      {opt.compare && <>
        <header><DmHeadNote member={roster[1]!} channelId={DM} mayAct /></header>
        <ComposerActivityRail channelId={DM} directory={directory} reserved live />
      </>}
    </SessionProvider></MemoryRouter>
  </QueryClientProvider></LocaleProvider>;
  const view = render(tree(options));
  await pass(50);
  return (opt: Options) => view.rerender(tree(opt));
}
const find = (selector: string) => document.querySelector(selector);
const word = () => find(".dm-word")?.textContent;
const stage = () => find(".dm-cometto")?.getAttribute("data-state");

describe("에이전트 한 명과의 대화", () => {
  it("쉴 때는 말로 채우지 않고 다른 에이전트는 명부의 얼굴을 쓴다", async () => {
    const change = await mount();
    expect(stage()).toBe("rest");
    expect(find(".dm-group, .dm-word")).toBeNull();
    change({ external: true });
    expect(find("[data-cometto-sprite]")).toBeNull();
  });
  it.each([[1220, true], [1219, false]])("창 %i에서 판 608까지 옆에 선다", async (w, side) => {
    width = w;
    await mount();
    expect(!!find(".dm-place[data-open]")).toBe(side);
    expect(!!find(".dm-pill")).toBe(!side);
    expect(document.querySelectorAll(".dm-cometto")).toHaveLength(1);
  });
  it("다른 칸은 잠시 자리를 내주고, 직접 접은 선택은 계정마다 기억한다", async () => {
    const change = await mount();
    change({ occupied: true });
    expect(find("aside")).toBeNull();
    change({});
    fireEvent.click(screen.getByLabelText("옆 자리 접기"));
    change({ account: HELPER });
    expect(find("aside")).toBeTruthy();
    change({});
    expect(find("aside")).toBeNull();
    fireEvent.click(screen.getByLabelText("옆 자리 펼치기"));
    expect(find("aside")).toBeTruthy();
  });
  it("이름 곁과 알약은 늘 같은 말을 하고, 입력창 위 줄은 일을 받은 뒤에 선다 #8092", async () => {
    /** 이름 곁과 알약은 상태를, 입력창 위 줄은 하는 일을 말한다(스스로 적은 단계가 없으면 같은 낱말). */
    const same = (label: string | null, doing = label) => {
      expect(find("header [data-testid=agent-liveness]")?.textContent ?? null).toBe(label);
      expect(word() ?? null).toBe(label);
      const rail = find("[data-testid=composer-working-text]")?.textContent;
      if (doing) expect(rail).toContain(doing);
      else expect(rail).toBeUndefined();
    };
    const publish = (progress: AgentRunProgress) => act(() => {
      const signal = signalFromProgress(progress);
      if (signal) markAgentWorking(signal);
      else clearAgentWorking(DM, HELPER);
    });
    await mount({ compare: true });
    same(null);
    publish(run("queued", {startedAtMs: undefined}));
    same("부르는 중", null);
    await pass(179_000);
    same("부르는 중", null);
    await pass(1_000);
    same("아직 못 봤어요");
    for (const selector of ["header [data-testid=agent-liveness]", ".dm-word", "[data-testid=composer-working-text]"]) {
      expect(find(selector)?.className).toContain("bg-muted-soft");
      expect(find(selector + " [aria-hidden]")?.className).toContain("border-current");
    }
    publish(run("queued", {turnsAhead: 2}));
    same("앞의 일을 하는 중", null);
    publish(run("claimed", {claimedAtMs: Date.now()}));
    same("일하는 중");
    publish(run("running", {latestStage: STAGE}));
    same("일하는 중", STAGE);
    publish(run("succeeded", {finishedAtMs: Date.now()}));
    same(null);
  });
  it("부탁한 뒤와 앞에 남은 건수를 구별한다", async () => {
    runs = [run("queued", { startedAtMs: undefined })];
    await mount();
    expect(word()).toBe("부르는 중");
    await read([run("queued", { turnsAhead: 3, startedAtMs: undefined })]);
    expect(word()).toBe("앞의 일을 하는 중");
  });
  it("받기 전에도 알약을 누르면 그 부름을 거둘 수 있다 (#8092)", async () => {
    runs = [run("queued", { startedAtMs: undefined })];
    await mount({ occupied: true });
    expect(word()).toBe("부르는 중");
    fireEvent.click(find(".dm-pill")!);
    expect(find(".dm-work-pop")?.textContent).toContain("취소");
  });
  it("일하는 알약을 누르면 실제 단계와 부탁, 그만하기가 펼쳐진다", async () => {
    runs = [run("running", { latestStage: STAGE, startedAtMs: T0 - 2 * MIN })];
    await mount({ occupied: true });
    expect(stage()).toBe("work");
    fireEvent.click(find(".dm-pill")!);
    expect(find(".dm-work-pop")?.textContent).toContain(mine.body);
    expect(find(".dm-trail")?.textContent).toContain(STAGE);
    expect(find(".dm-work-pop")?.textContent).toContain("그만");
  });
  it("원장이 없는 짧은 실행은 실제 신호와 그 실행을 가리킨 답만 쓴다", async () => {
    const change = await mount();
    act(() => markAgentWorking({ source: "run", state: "working", channelId: DM, memberId: HELPER, runId: RUN,
      startedAtMs: T0, lastActivityAtMs: T0, headlines: [] }));
    expect(stage()).toBe("work");
    expect(find(".dm-work-row")?.textContent).toContain(say("chat.agentDm.details"));
    expect(find(".dm-trail")).toBeNull();
    change({ asked: true });
    expect(find(".dm-work-row")?.textContent).toContain(mine.body);
    change({});
    act(() => clearAgentWorking(DM, HELPER));
    expect(stage()).toBe("rest");
    change({ replied: true, up: true });
    expect(screen.getByText("답 보기").getAttribute("href")).toContain(reply.id);
  });
  it("업무가 켜진 곳의 맡긴 일에는 이 에이전트가 할 일과 하는 일만 남긴다", async () => {
    work.enabled = true;
    await mount();
    expect(screen.getByText("맡긴 일")).toBeTruthy();
    expect(screen.getAllByText(/^본문 /).map(x => x.textContent)).toEqual(["본문 0", "본문 1"]);
  });
  it("허락 카드가 대화에서 보일 때만 데려가는 줄로 줄인다", async () => {
    asks = [ask()];
    await mount();
    expect(stage()).toBe("ask");
    expect(find(".dm-side-ask")).toBeTruthy();
    act(() => setRequestCardVisible(ASK, true));
    expect(find(".dm-side-ask")).toBeNull();
    expect(find("aside a")?.getAttribute("href")).toContain(card.id);
    act(() => setRequestCardVisible(ASK, false));
    expect(find(".dm-side-ask")).toBeTruthy();
  });
  it("허락 둘이면 먼저 온 카드만 펼친다", async () => {
    asks = [ask(), ask(other, next)];
    await mount();
    expect(document.querySelectorAll(".dm-side-ask")).toHaveLength(1);
    expect(find("aside h3")?.textContent).toContain("2");
    expect(find("aside")?.textContent).toContain("이어서 할까요?");
  });
  it("올려 읽을 때 방금 끝난 답으로 가고 재연결 때 다시 축하하지 않는다", async () => {
    runs = [run("running")];
    const change = await mount({ up: true });
    await read([run("succeeded", { result: { messageId: card.id }, finishedAtMs: T0 })]);
    expect(screen.getByText("답 보기").getAttribute("href")).toContain(card.id);
    change({ live: false });
    change({ live: true, up: true });
    expect(screen.queryByText("답 보기")).toBeNull();
  });
  it("끝난 일은 1분을 넘은 것만 접어 두고 완료 인사는 사라진다", async () => {
    runs = [run("running")];
    await mount();
    await read([run("succeeded", { startedAtMs: T0 - MIN - 1, finishedAtMs: T0 }),
      run("succeeded", { id: next, startedAtMs: T0 - MIN, finishedAtMs: T0 })]);
    expect(stage()).toBe("done");
    expect(find("summary")?.textContent).toBe("한 일 1");
    expect(find("details")?.hasAttribute("open")).toBe(false);
    await pass(4000);
    expect(stage()).toBe("rest");
  });
  it("오래 받지 않은 일은 일하는 중으로 그리지 않는다", async () => {
    runs = [run("queued", { startedAtMs: undefined, createdAtMs: T0 - 6 * MIN })];
    await mount();
    expect(word()).toBe("아직 못 봤어요");
    expect(find(".dm-trail")).toBeNull();
  });
  it("한 창에 한 그림만 움직이고 배경이나 동작 줄이기에서는 멈춘다", () => {
    const focused = vi.spyOn(document, "hasFocus");
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const pair = <><DmCometto side state="rest" /><DmCometto side={false} state="work" /></>;
    const view = render(pair);
    expect(document.querySelectorAll("[data-playing]")).toHaveLength(1);
    focused.mockReturnValue(false);
    fireEvent(window, new Event("blur"));
    expect(find("[data-playing]")).toBeNull();
    view.unmount();
    focused.mockReturnValue(true);
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(pair);
    expect(find("[data-playing]")).toBeNull();
  });
});
