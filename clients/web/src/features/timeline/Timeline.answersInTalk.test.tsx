// @vitest-environment jsdom

import { AgentCard as LazyAgentCard } from "@/features/timeline/lazyRowCards";
import { forwardRef, useImperativeHandle, type ReactElement, type Ref } from "react";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/coreHost";
import type { AgentRunProgress, Channel, Message, RosterMember } from "@momo/core/lib/api";
import { dmAnswersInTalk, makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ComposerActivityRail } from "@/features/agents/ActivityRail";
import { AgentWorkingRail } from "@/features/agents/AgentWorkingRail";
import { nudgeRunProgress, resetRunProgress } from "@/features/agents/agentRunProgressStore";
import { resetRequestCardsForTest } from "@/features/agents/requestCardStore";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { resetSettledApprovalsForTest } from "./settledApprovals";
import { Timeline } from "./Timeline";

// =============================================================================
// 답이 대화에 바로 서는 곳 (#8097, ADR-0148 증보 2026-12-28): 두 사람과 에이전트의 대화는 1:1과 같다. 부른 글 아래에 장이 서지 않고, 하는 일은 입력칸 위 줄이,
// 승인은 대화의 카드가, 실패와 끝은 부른 글 아래의 한 줄이 말한다. 목록 · 입력칸 위 줄 · 실행 기록은 제품의 것이고 서버의 답(fetch)만 가짜다. 자리는 채널과
// 명부에서 코어가 정한다: 시험이 손으로 고르지 않는다.
// =============================================================================

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: { data: { key: string }[]; itemContent: (index: number, item: { key: string }) => ReactElement },
    ref: Ref<{ scrollToIndex: () => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return <div>{props.data.map((item, index) => <div key={item.key}>{props.itemContent(index, item)}</div>)}</div>;
  }),
}));
vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const [WS, CH, ME, YUN, TAE, COM, HER, RUN, HER_RUN, ASK] = [1, 2, 11, 12, 13, 21, 22, 31, 32, 41].map(id) as [string, string, string, string, string, string, string, string, string, string];
const T0 = 1_800_000_000_000;

const roster = [[ME, "정하윤", "human"], [YUN, "윤서", "human"], [TAE, "문태경", "human"], [COM, "코메토", "agent"], [HER, "Hermes", "agent"]].map(([memberId, displayName, kind]) => ({
  id: memberId, workspaceId: WS, kind, status: "active", displayName, handle: displayName, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1,
  ...(memberId === COM ? { defaultIdentity: true } : {}),
})) as unknown as RosterMember[];
const directory = makeDirectory(roster);

const say = (seq: number, authorMemberId: string, body: string, over: Partial<Message> = {}): Message => ({
  id: id(900 + seq), channelId: CH, seq, hlcTs: seq, hlcCount: 0, authorMemberId, type: "text", body, state: "sent", createdAtMs: T0 + seq * 1000, ...over,
});
const call = say(1, ME, "@코메토 회의록 정리해 줘");
/** 장이 설 만한 일이다: 시작 보고 다음의 단계까지 왔다(`requestCardEarned`). */
const work = (phase: AgentRunProgress["phase"], over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({
  id: RUN, channelId: CH, agentMemberId: COM, triggerMessageId: call.id, phase, status: phase === "claimed" ? "queued" : phase, leaseState: phase === "running" ? "live" : "none", ahead: [],
  stepCount: phase === "queued" ? 0 : 3, ...(phase === "queued" ? {} : { latestStage: "회의록 읽는 중", claimedAtMs: T0, startedAtMs: T0 }), createdAtMs: T0, updatedAtMs: Date.now(), lastEventAtMs: Date.now(), ...over,
});
const answer = (over: Partial<Message> = {}) => say(3, COM, "정리했어요. 결정은 세 가지예요.", { props: { source: "agent_worker.final_text.v0", run_id: RUN }, ...over });
const card = (over: Partial<Message> = {}) =>
  say(2, COM, "초안을 올릴까요?", { type: "approval_request", props: { approval_id: ASK, run_id: RUN, action_type: "tool_call", status: "pending", intent: "초안을 올릴까요?", decision_mode: "inline", tool_call: { name: "draft.post" } }, ...over });
const asking = work("awaiting_approval", { approvalId: ASK, bundle: { approvalId: ASK, status: "pending", decisionMode: "inline", canDecide: true, actionType: "tool_call", intent: "초안을 올릴까요?" } } as never);

/** 승인 원장의 한 줄. 카드가 어느 글인지는 원장이 안다. */
const pending = (message: Message) => ({
  id: ASK, workspace_id: WS, run_id: RUN, channel_id: CH, requested_by: COM, action_type: "tool_call", status: "pending", request_message_id: message.id, expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {},
});

let ko: AppLocale;
let runs: AgentRunProgress[] = [];
let ledger: unknown[] = [];
beforeAll(() => LazyAgentCard.preload());
beforeAll(async () => {
  ko = await koreanLocale();
  HTMLElement.prototype.scrollIntoView = () => undefined;
});
beforeEach(() => {
  vi.useFakeTimers({ now: T0 + 10_000 });
  runs = [];
  ledger = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    new Response(JSON.stringify(String(input).includes("/agent-runs/progress") ? { runs } : String(input).includes("/approvals") ? { approvals: ledger } : { events: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  resetRunProgress();
  resetRequestCardsForTest();
  resetSettledApprovalsForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

/** 이 사람들이 앉은 대화를 연다. 돌려준 함수는 새 글과 새 기록을 함께 들인다. */
async function open(seats: string[], messages: Message[]) {
  const channel = { id: CH, workspaceId: WS, kind: "dm", muted: false, memberIds: seats } as Channel;
  const answersInTalk = dmAnswersInTalk(channel, directory);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0, refetchInterval: false } } });
  client.setQueryDefaults(["channels", WS], { staleTime: Infinity });
  client.setQueryDefaults(["roster", WS], { staleTime: Infinity });
  client.setQueryData(["channels", WS], [channel]);
  client.setQueryData(["roster", WS], roster);
  const session = { session: { member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;
  const actions = { myMemberId: ME, onToggleReaction: vi.fn(), onTogglePin: vi.fn(), onEditMessage: vi.fn(), onDeleteMessage: vi.fn() };
  const tree = (list: Message[]) => (
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SessionProvider value={session}>
            <OpenMemberProfileContext.Provider value={() => undefined}>
              <AgentWorkingRail />
              <Timeline {...({ messages: list, directory, actions, channelKind: "dm", answersInTalk, onOpenThread: () => undefined } as unknown as Parameters<typeof Timeline>[0])} />
              <ComposerActivityRail channelId={CH} directory={directory} reserved live alone={answersInTalk} />
            </OpenMemberProfileContext.Provider>
          </SessionProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  const view = render(tree(messages));
  await pass(50);
  return async (list: Message[], next: AgentRunProgress[], asks: unknown[] = []) => {
    runs = next;
    ledger = asks;
    view.rerender(tree(list));
    act(() => nudgeRunProgress(CH));
    await act(async () => void (await client.invalidateQueries({ predicate: ({ queryKey }) => String(queryKey[0]).includes("approval") })));
    await pass(400);
  };
}
const rowOf = (message: Message) => document.querySelector<HTMLElement>(`[data-testid="timeline-message"][data-seq="${message.seq}"]`)!;
/** 이 일을 지금 말하고 있는 자리들. */
const speaking = () => ({
  rail: screen.queryByTestId("composer-working-text")?.textContent ?? screen.queryByTestId("composer-ask-question")?.textContent ?? null,
  card: document.querySelectorAll('[data-testid="agent-card"]').length,
  under: [...rowOf(call).querySelectorAll('[data-testid="request-thought-line"], [data-testid="run-exception"]')].map((line) => line.textContent),
});
const noSheet = () => {
  expect(screen.queryByTestId("request-card")).toBeNull();
  expect(screen.queryByTestId("trigger-chip")).toBeNull();
};

describe("두 사람과 에이전트의 대화 (#8097)", () => {
  it("부름부터 답까지 장이 서지 않고, 매 순간 어느 한 자리는 이 일을 말한다. 답은 대화에 선다", async () => {
    const next = await open([ME, YUN, COM], [call]);
    const steps: [string, Message[], AgentRunProgress[], unknown[], ReturnType<typeof speaking>][] = [
      ["앞의 일을 기다림", [call], [work("queued", { turnsAhead: 1 })], [], { rail: "코메토 · 앞의 일을 하는 중", card: 0, under: [] }],
      ["일하는 중", [call], [work("running")], [], { rail: "코메토 · 회의록 읽는 중", card: 0, under: [] }],
      ["승인을 기다림", [call, card()], [asking], [pending(card())], { rail: "초안을 올릴까요?", card: 1, under: [] }],
    ];
    for (const [name, list, now, asks, expected] of steps) {
      await next(list, now, asks);
      expect(speaking(), name).toEqual(expected);
      noSheet();
    }
    const decided = card({ props: { ...card().props, status: "approved" } });
    await next([call, decided, answer()], [work("succeeded", { finishedAtMs: Date.now() })]);
    // 대화에 선 답이 끝을 말한다. 부른 글 아래에 같은 일을 또 적지 않는다.
    expect(speaking()).toMatchObject({ rail: null, under: [] });
    expect(rowOf(answer()).textContent).toContain("결정은 세 가지예요");
    expect(within(rowOf(call)).queryByTestId("thread-anchor")).toBeNull();
    noSheet();
  });

  it("에이전트가 답을 끝내지 못하면 까닭이 부른 글 아래에 선다", async () => {
    const next = await open([ME, YUN, COM], [call]);
    await next([call], [work("failed", { finishedAtMs: Date.now(), endReason: "agent_error" } as never)]);
    expect(speaking().under).toEqual([expect.stringContaining("실패")]);
    noSheet();
  });

  it("상대에게 한 말 아래에는 아무것도 서지 않고, 상대가 부른 일도 같은 자리에서 말한다", async () => {
    const chat = say(2, ME, "내일 점심 어때?");
    const theirs = say(1, YUN, "@코메토 회의록 정리해 줘");
    const next = await open([ME, YUN, COM], [theirs, chat]);
    await next([theirs, chat], [work("running")]);
    expect(speaking()).toEqual({ rail: "코메토 · 회의록 읽는 중", card: 0, under: [] });
    expect(rowOf(chat).querySelector('[data-testid^="request-thought"]')).toBeNull();
    noSheet();
  });

  it("답을 스레드에 다는 옛 서버: 부른 글 아래의 스레드 줄이 그 답으로 간다. 대화에 다시 그리지 않는다", async () => {
    const next = await open([ME, YUN, COM], [call]);
    const threaded = answer({ rootId: call.id });
    await next([call, threaded], [work("succeeded", { finishedAtMs: Date.now() })]);
    const row = within(rowOf(call));
    expect(row.getByTestId("thread-anchor").textContent).toContain("1");
    expect(speaking().under).toHaveLength(0);
    expect(rowOf(threaded)).toBeNull();
    noSheet();
    // 승인도 스레드에 서 있으면 「보기」가 그 스레드를 연다: 카드가 어디 있는지는 주소가 찾는다.
    const threadCard = card({ rootId: call.id });
    await next([call, threadCard], [asking], [pending(threadCard)]);
    expect(speaking()).toMatchObject({ rail: "초안을 올릴까요?", card: 0 });
    expect(screen.getByTestId("composer-ask-open").getAttribute("href")).toBe(`/c/${CH}?msg=${threadCard.id}&thread=find`);
  });
});

describe("사람이 셋 이상인 대화는 그대로다", () => {
  it("부른 글 아래 한 장이 선다", async () => {
    const next = await open([ME, YUN, TAE, COM], [call]);
    await next([call], [work("running")]);
    expect(within(rowOf(call)).getByTestId("request-card").textContent).toContain("회의록 읽는 중");
    await next([call, answer({ rootId: call.id })], [work("succeeded", { finishedAtMs: Date.now() })]);
    expect(within(rowOf(call)).queryByTestId("request-card")).toBeNull();
    expect(within(rowOf(call)).getByTestId("thread-anchor")).toBeTruthy();
  });
});

describe("에이전트가 둘 앉은 대화", () => {
  it("한 에이전트의 끝은 그 에이전트의 이름으로 읽히고, 아직 일하는 다른 에이전트의 끝으로 읽히지 않는다", async () => {
    const hers = say(2, YUN, "@Hermes 자리 예약해 줘");
    const hermes = (phase: AgentRunProgress["phase"], over: Partial<AgentRunProgress> = {}) => work(phase, { id: HER_RUN, agentMemberId: HER, triggerMessageId: hers.id, latestStage: "식당 찾는 중", ...over });
    const aloud = () => screen.getByTestId("composer-ask-announce").textContent;
    const next = await open([ME, YUN, COM, HER], [call, hers]);
    await next([call, hers], [work("running")]);
    expect(aloud()).toContain("코메토");
    await next([call, hers], [work("running"), hermes("running")]);
    expect(aloud()).toContain("Hermes");
    expect(screen.getByTestId("composer-working-text").textContent).toContain("+1");
    await next([call, hers], [work("running"), hermes("failed", { finishedAtMs: Date.now() })]);
    expect(aloud()).toBe("Hermes 실패");
    expect(screen.getByTestId("composer-working-text").textContent).toBe("코메토 · 회의록 읽는 중");
    await next([call, hers], [work("succeeded", { finishedAtMs: Date.now() }), hermes("failed", { finishedAtMs: Date.now() })]);
    expect(aloud()).toBe("코메토 끝");
  });
});
