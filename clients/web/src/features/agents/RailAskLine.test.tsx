// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Approval, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ARRIVAL_GUARD_MS } from "@/features/common/arrivalGuard";
import { resetSettledApprovalsForTest } from "@/features/timeline/settledApprovals";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { ComposerActivityRail } from "./ActivityRail";
import { resetRunProgress, startRunProgress } from "./agentRunProgressStore";
import { setRequestCardVisible } from "./requestCardStore";
import { markAgentWorking, resetAgentWorking } from "./agentWorkingSignal";

// 입력창 위에서 묻고 답하는 줄 (#8066)의 판정과 배선. 원장은 진짜 쿼리 경로, 자격은 진짜 진행 저장소, 결정은 진짜 부품이고 가짜인 것은
// 네트워크뿐이다. 높이 · 폭 · 0px은 `gates/gate-answer-in-place.mjs`가 실제 앱에서 잰다.

const api = vi.hoisted(() => ({ fetchApprovals: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchApprovals: api.fetchApprovals,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const CH = "00000000-0000-7000-8000-000000000201";
const AGENT = "00000000-0000-7000-8000-000000000301";
const QUESTION = "스테이징에 배포해서 확인할까요?";

const member = (id: string, kind: "human" | "agent", displayName: string) =>
  ({ id, workspaceId: WS, kind, status: "active", displayName, handle: displayName, channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
const directory = makeDirectory([member(ME, "human", "한지후"), member(PEER, "human", "박지훈"), member(AGENT, "agent", "Hermes")]);

let ledger: Approval[] = [];
const ask = (id: string, over: Partial<Approval> = {}): Approval => ({
  id, workspaceId: WS, runId: `run-${id}`, channelId: CH, requestedBy: AGENT, actionType: "tool_call", status: "pending",
  createdAtMs: Date.now() - 60_000, requestMessageId: "0199aa11-2222-7000-8000-0000000000c1", ...over,
});
const run = (id: string, bundle: Partial<NonNullable<AgentRunProgress["bundle"]>> = {}): AgentRunProgress => ({
  id: `run-${id}`, channelId: CH, agentMemberId: AGENT, status: "awaiting_approval", phase: "awaiting_approval", leaseState: "live",
  stepCount: 1, ahead: [], createdAtMs: Date.now(), updatedAtMs: Date.now(),
  bundle: { approvalId: id, status: "pending", decisionMode: "inline", canDecide: true, actionType: "tool_call", intent: QUESTION, ...bundle },
});

let ko!: AppLocale;
let stop: (() => void) | null = null;
let questionFits = true;

beforeAll(async () => {
  ko = await koreanLocale();
});
beforeEach(() => {
  ledger = [];
  questionFits = true;
  api.fetchApprovals.mockReset();
  api.fetchApprovals.mockImplementation(async (_ws: string, status: string) => ledger.filter((a) => a.status === status));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => (questionFits ? 200 : 400));
});
afterEach(() => {
  cleanup();
  stop?.();
  stop = null;
  resetRunProgress();
  resetAgentWorking();
  resetSettledApprovalsForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function mount(runs: AgentRunProgress[] | (() => AgentRunProgress[]), connStatus = "connected", alone = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = { session: { member: { id: ME, kind: "human" } }, workspaceId: WS, realtime: null, connStatus } as unknown as SessionContextValue;
  const wrap = (children: ReactNode) => (
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SessionProvider value={session}>{children}</SessionProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  await act(async () => {
    stop = startRunProgress({ workspaceId: WS, channelIds: [CH], realtime: null, fetchProgress: async () => (typeof runs === "function" ? runs() : runs) });
    render(wrap(<ComposerActivityRail channelId={CH} directory={directory} reserved live={connStatus === "connected"} alone={alone} />));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const decided = (status: string, http = 200) =>
  vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ approval_id: "a", status }), { status: http }));
/** 사람의 포인터 누름: 누르고 뗀다(`detail: 1`). */
const press = (el: HTMLElement) => {
  fireEvent.pointerDown(el);
  fireEvent.click(el, { detail: 1 });
};
const afterGuard = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, ARRIVAL_GUARD_MS + 20)));

describe("입력창 위에서 답하는 줄 (#8066)", () => {
  it("내가 결정할 물음: 이름 · 응답 필요 · 물음 한 문장 · 승인과 거부", async () => {
    ledger = [ask("a")];
    await mount([run("a")]);
    expect(screen.getByTestId("composer-ask-name").textContent).toBe("Hermes");
    expect(screen.getByTestId("composer-ask-state").textContent).toBe("응답 필요");
    expect(screen.getByTestId("composer-ask-question").textContent).toBe(QUESTION);
    expect(screen.getByRole("button", { name: `${QUESTION} 승인` })).toBeTruthy();
    expect(screen.getByRole("button", { name: `${QUESTION} 거부` })).toBeTruthy();
    expect(screen.queryByTestId("composer-ask-more")).toBeNull();
    expect(screen.getByTestId("composer-ask-announce").textContent).toBe(`Hermes, 응답 필요: ${QUESTION}`);
  });

  it.each([["답할 사람", ME], ["부른 사람", PEER]])("에이전트를 부르는 요청은 입력창 위에 서지 않는다: 대화 가운데의 줄이 묻는다 (%s)", async (_who, target) => {
    const call = { workspaceActionId: "dm.agent.admit", pinnedTargetId: target, actionType: "workspace_action" };
    ledger = [ask("a", call)];
    markAgentWorking({
      channelId: CH,
      memberId: AGENT,
      runId: "run-a",
      state: "awaiting_approval",
      source: "run",
      startedAtMs: Date.now() - 5_000,
      lastActivityAtMs: Date.now(),
      headlines: [],
    });
    await mount([run("a", { decisionMode: "open", canDecide: target === ME })]);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 220)));
    expect(screen.queryByTestId("composer-ask-name")).toBeNull();
    expect(screen.queryByTestId("composer-working-text")).toBeNull();
    expect(document.body.textContent).toBe("");
    cleanup();
    stop?.();
    resetRunProgress();
    resetAgentWorking();
    // 같은 대화의 다른 물음은 그대로 선다.
    ledger = [ask("a", call), ask("b")];
    await mount([run("a", { decisionMode: "open" }), run("b")]);
    expect(screen.getByTestId("composer-ask-question").textContent).toBe(QUESTION);
    expect(screen.queryByTestId("composer-ask-more")).toBeNull();
  });

  it("한 줄에 안 들어가거나 카드를 봐야 하는 물음은 「열어서 결정」이고 그 카드로 간다", async () => {
    questionFits = false;
    ledger = [ask("a")];
    await mount([run("a")]);
    expect(screen.queryByTestId("composer-ask-actions")).toBeNull();
    expect(screen.getByRole("link", { name: "열어서 결정" }).getAttribute("href")).toContain("msg=0199aa11-2222-7000-8000-0000000000c1");
    cleanup();
    stop?.();
    resetRunProgress();
    questionFits = true;
    await mount([run("a", { decisionMode: "open" })]);
    expect(screen.queryByTestId("composer-ask-actions")).toBeNull();
    expect(screen.getByRole("link", { name: "열어서 결정" })).toBeTruthy();
  });

  it("원장이 진행보다 먼저 와도 30초 박자를 기다리지 않는다: 진행을 한 번 당겨 읽어 그 자리 단추가 선다", async () => {
    ledger = [ask("a")];
    let reads = 0;
    // 첫 읽기는 아직 묻기 전의 진행이다(프레임이 빠졌다). 다음 읽기부터 물음을 안다.
    await mount(() => {
      reads += 1;
      return reads === 1 ? [{ ...run("a"), status: "running", phase: "running", bundle: undefined } as AgentRunProgress] : [run("a")];
    });
    expect(screen.getByTestId("composer-approval-approve")).toBeTruthy();
    // 한 번만 당긴다: 알게 된 뒤에는 다시 부르지 않는다.
    expect(reads).toBe(2);
  });

  it("남이 결정할 것은 누구를 기다리는지만 말하고 단추가 없다", async () => {
    ledger = [ask("a", { workspaceActionId: "member.avatar.set", pinnedTargetId: PEER })];
    await mount([run("a", { canDecide: false })]);
    expect(screen.queryByTestId("composer-ask")).toBeNull();
    expect(screen.getByTestId("composer-working-text").textContent).toBe("Hermes · 박지훈 님의 승인을 기다려요");
    expect(screen.queryByRole("button", { name: /승인$|거부$/ })).toBeNull();
    cleanup();
    ledger = [ask("a")];
    await mount([run("a", { canDecide: false })]);
    expect(screen.getByTestId("composer-working-text").textContent).toBe("Hermes · 관리자의 승인을 기다려요");
  });

  it("물음이 둘 이상이면 가장 오래된 것과 남은 수", async () => {
    ledger = [ask("new", { createdAtMs: 3 }), ask("old", { createdAtMs: 1 }), ask("mid", { createdAtMs: 2 })];
    await mount([run("new"), run("old", { intent: "오래된 물음인가요?" }), run("mid")]);
    expect(screen.getByTestId("composer-ask-question").textContent).toBe("오래된 물음인가요?");
    expect(screen.getByTestId("composer-ask-more").textContent).toBe("외 2건");
  });

  it("막 선 1초 동안 포인터 누름은 결정하지 않고, 지나면 한 번에 결정된다. 줄은 걷히고 결과가 한 줄로 선다", async () => {
    const fetch = decided("approved");
    vi.stubGlobal("fetch", fetch);
    ledger = [ask("a")];
    await mount([run("a")]);
    const approve = screen.getByTestId("composer-approval-approve");
    press(approve);
    expect(fetch).not.toHaveBeenCalled();
    // 막힌 동안 시작한 누름은 풀린 뒤에 떼도 결정하지 않는다.
    fireEvent.pointerDown(approve);
    await afterGuard();
    fireEvent.click(approve, { detail: 1 });
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => press(approve));
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ approve: true });
    expect(screen.queryByTestId("composer-ask")).toBeNull();
    expect(screen.getByTestId("composer-ask-receipt").textContent).toBe("승인을 기록했어요.");
  });

  it("키보드 결정은 막지 않고, 누른 단추가 사라지면 초점은 칸이 받는다", async () => {
    const fetch = decided("rejected");
    vi.stubGlobal("fetch", fetch);
    ledger = [ask("a")];
    await mount([run("a")]);
    const reject = screen.getByTestId("composer-approval-reject");
    reject.focus();
    await act(async () => { fireEvent.click(reject, { detail: 0 }); });
    expect(fetch).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(screen.getByTestId("composer-working"));
  });

  it("결정하면 다음 물음의 단추가 같은 자리에 서도 1초 동안은 눌리지 않는다", async () => {
    const fetch = decided("approved");
    vi.stubGlobal("fetch", fetch);
    ledger = [ask("a", { createdAtMs: 1 }), ask("b", { createdAtMs: 2 })];
    await mount([run("a"), run("b", { intent: "다음 물음인가요?" })]);
    await afterGuard();
    await act(async () => press(screen.getByTestId("composer-approval-approve")));
    expect(screen.getByTestId("composer-ask-question").textContent).toBe("다음 물음인가요?");
    press(screen.getByTestId("composer-approval-approve"));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("다른 곳에서 먼저 끝난 결정은 실제로 기록된 방향을 말한다", async () => {
    vi.stubGlobal("fetch", decided("rejected", 409));
    ledger = [ask("a", { createdAtMs: 1 }), ask("b", { createdAtMs: 2 })];
    await mount([run("a"), run("b")]);
    await act(async () => { fireEvent.click(screen.getByTestId("composer-approval-approve"), { detail: 0 }); });
    expect(screen.getByTestId("composer-ask-receipt").textContent).toBe("이미 거부로 기록되어 있었어요.");
  });

  it("실패하면 단추는 남고 까닭이 같은 줄에 선다", async () => {
    vi.stubGlobal("fetch", decided("", 500));
    ledger = [ask("a")];
    await mount([run("a")]);
    await act(async () => { fireEvent.click(screen.getByTestId("composer-approval-approve"), { detail: 0 }); });
    expect(screen.getByTestId("composer-approval-error").textContent).not.toBe("");
    expect(screen.getByTestId("composer-approval-approve")).toBeTruthy();
  });

  it("끊겼으면 단추 대신 까닭이 선다", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    ledger = [ask("a")];
    await mount([run("a")], "disconnected");
    expect(screen.queryByTestId("composer-ask-actions")).toBeNull();
    expect(screen.queryByTestId("composer-ask-state")).toBeNull();
    expect(screen.getByTestId("composer-ask-blocked").textContent).toContain("결정할 수 없");
  });
});

describe("에이전트와의 1:1에서 승인 카드와 이 줄 (#8126)", () => {
  const see = (id: string, shown: boolean) => act(() => setRequestCardVisible(id, shown));
  const idle = () => {
    expect(screen.getByTestId("composer-working").getAttribute("data-state")).toBe("idle");
    expect(screen.getByTestId("composer-working").textContent).toBe("");
  };

  it("카드가 다 보이는 동안 이 줄은 비고, 화면 밖이면 물음과 「보기」가 선다. 승인 · 거부는 카드에만 있다", async () => {
    ledger = [ask("a")];
    await mount([run("a")], "connected", true);
    expect(screen.getByTestId("composer-ask-question").textContent).toBe(QUESTION);
    expect(screen.queryByTestId("composer-ask-actions")).toBeNull();
    const view = screen.getByRole("link", { name: `${QUESTION} 보기` });
    expect(view.textContent).toBe("보기");
    expect(view.getAttribute("href")).toContain("msg=0199aa11-2222-7000-8000-0000000000c1");
    see("a", true);
    idle();
    see("a", false);
    expect(screen.getByRole("link", { name: `${QUESTION} 보기` })).toBeTruthy();
  });

  it("남이 결정할 카드가 다 보이면 기다린다는 말도 카드가 한다", async () => {
    ledger = [ask("a")];
    await mount([run("a", { canDecide: false })], "connected", true);
    expect(screen.getByTestId("composer-working-text").textContent).toBe("Hermes · 관리자의 승인을 기다려요");
    see("a", true);
    idle();
    see("a", false);
  });

  it("보이는 카드가 다른 물음의 것이면 이 줄은 그대로다", async () => {
    ledger = [ask("new", { runId: "run-a" })];
    await mount([run("a", { approvalId: "new" })], "connected", true);
    see("old", true);
    expect(screen.getByTestId("composer-ask-question").textContent).toBe(QUESTION);
    see("old", false);
  });

  it("어느 글의 카드인지 모르면 데려갈 곳이 없으므로 이 줄에서 답한다", async () => {
    ledger = [ask("a", { requestMessageId: undefined })];
    await mount([run("a")], "connected", true);
    expect(screen.getByRole("button", { name: `${QUESTION} 승인` })).toBeTruthy();
  });
});
