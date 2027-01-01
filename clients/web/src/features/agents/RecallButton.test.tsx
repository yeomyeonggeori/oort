// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityRail } from "@momo/core/features/agents/activityRail";
import { RecallRefusedError } from "@momo/core/features/agents/recall";
import { signalFromProgress } from "@momo/core/features/agents/runPhase";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { AgentRunProgress, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { ActivityRailView } from "./ActivityRail";
import { resetRunProgress, startRunProgress, useChannelRuns } from "./agentRunProgressStore";

// =============================================================================
// 입력창 위 줄의 「다시 부르기」 (#8092). 진행 스토어는 진짜이고 가짜는 서버의 답뿐이다. 지키는 것: 새 칸이 오면 새 길 한 번 · 역할을 다시 따지지
// 않는다 · 옛 서버면 옛 길 · 두 단추가 함께 서지 않는다 · 거절마다 맞는 말. 예전 길의 조건(관리자 · 켜진 연결 · 신호)은 늘 채워 둔다.
// =============================================================================

const recall = vi.hoisted(() => vi.fn());
const ring = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/agents/recall", async (original) => ({
  ...(await original<typeof import("@momo/core/features/agents/recall")>()), recallAgentRun: recall,
}));
vi.mock("@momo/core/features/hostedAgents/api", async (original) => ({
  ...(await original<typeof import("@momo/core/features/hostedAgents/api")>()), ringHostedDoorbell: ring,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CH = "00000000-0000-7000-8000-000000000201";
const MUSE = "00000000-0000-7000-8000-000000000301";
const RUN = "0199aa11-2222-7000-8000-0000000000a1";
const NOW = 1_800_000_000_000;
const SEC = 1_000;
const MIN = 60 * SEC;

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement;
let stop = () => {};
/** 서버가 지금 줄 진행 답. */
let answer: Partial<AgentRunProgress>;
let reads: ReturnType<typeof vi.fn>;

const row = (): AgentRunProgress => ({
  id: RUN, channelId: CH, agentMemberId: MUSE, triggerMessageId: "m", status: "queued", phase: "queued", leaseState: "none", stepCount: 0, ahead: [],
  createdAtMs: NOW - 4 * MIN, updatedAtMs: NOW - 4 * MIN, ...answer,
});
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = () => find("recall-agent-button") as HTMLButtonElement | null;
const note = () => find("recall-agent-note")?.textContent ?? "";
const press = async () => {
  act(() => button()!.click());
  await pass(10);
};

function Rail({ directory }: { directory: ReturnType<typeof makeDirectory> }) {
  const runs = useChannelRuns(CH);
  const turns = runs.flatMap((run) => signalFromProgress(run) ?? []);
  const rail = activityRail(turns, () => ({ name: "뮤즈" }), Date.now(), { formatMessage: koreanFormatMessage });
  return <ActivityRailView rail={rail} live directory={directory} channelId={CH} runs={runs} />;
}

async function mount(first: Partial<AgentRunProgress>, role: "owner" | "member" = "owner", by: "signal" | "look" = "signal") {
  answer = first;
  const person = (id: string, displayName: string, extra: object) =>
    ({ id, workspaceId: WS, status: "active", displayName, handle: displayName, channelIds: [CH], capabilities: [], ...extra }) as unknown as RosterMember;
  const members = [person(MUSE, "뮤즈", { kind: "agent", product: "muse" }), person(ME, "다온", { kind: "human", role })];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["roster", WS], members);
  client.setQueryData(["hosted-agents", "connections", WS], { connections: [{ id: "c", agentMemberId: MUSE, status: "active" }] });
  client.setQueryData(["agent-liveness", WS, MUSE], { agentMemberId: MUSE, state: "quiet", wake: { by, state: "quiet" } });
  stop = startRunProgress({ workspaceId: WS, channelIds: [CH], realtime: null, fetchProgress: reads as never });
  const session = { session: { member: { id: ME } }, workspaceId: WS, connStatus: "connected" } as unknown as SessionContextValue;
  const wrap = (children: ReactNode) => (
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}><SessionProvider value={session}>{children}</SessionProvider></QueryClientProvider>
    </LocaleProvider>
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(wrap(<Rail directory={makeDirectory(members)} />)));
  await pass(10);
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  recall.mockReset().mockResolvedValue({ waitMs: MIN });
  ring.mockReset().mockResolvedValue({ requestedAtMs: NOW, nextAllowedAtMs: NOW + MIN });
  reads = vi.fn(async () => [row()]);
  resetRunProgress();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  stop();
  host.remove();
  resetRunProgress();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("새 길을 아는 서버", () => {
  it("부른 본인(멤버)에게도 서고, 누르면 새 길로 한 번 가고 「다시 불렀어요」, 다음 때가 되면 다시 선다", async () => {
    await mount({ canRecall: true }, "member", "look");
    expect(find("composer-working-text")?.textContent).toBe("뮤즈가 아직 못 봤어요");
    expect(button()?.textContent).toBe("다시 부르기");
    let done = (_: { waitMs: number }) => {};
    recall.mockReturnValue(new Promise((resolve) => { done = resolve; }));
    act(() => { button()!.click(); button()!.click(); });
    await pass(10);
    expect(button()?.disabled).toBe(true);
    act(() => button()!.click());
    await act(async () => done({ waitMs: MIN }));
    await pass(10);
    expect(recall.mock.calls).toEqual([[WS, RUN]]);
    // 진행 답은 아직 「지금 됨」이다. 방금 보낸 것이 먼저다.
    expect([button(), note()]).toEqual([null, "다시 불렀어요"]);
    expect(find("composer-working-text")?.textContent).toBe("뮤즈가 아직 못 봤어요");
    await pass(MIN - 1 * SEC);
    expect(button()).toBeNull();
    await pass(2 * SEC);
    expect([button()?.textContent, note()]).toEqual(["다시 부르기", ""]);
  });

  it("두 길의 단추가 함께 서지 않는다: 예전 길의 조건을 모두 갖춘 관리자에게도 새 단추 하나다", async () => {
    await mount({ canRecall: true });
    expect([button() !== null, find("wake-agent-button")]).toEqual([true, null]);
    await press();
    expect([recall.mock.calls.length, ring.mock.calls.length]).toEqual([1, 0]);
    // 다시 읽은 답에서 두 칸이 빠져도 예전 단추가 끼어들지 않는다.
    answer = {};
    await pass(2 * MIN);
    expect([button(), find("wake-agent-button")]).toEqual([null, null]);
  });

  it("「그때부터」면 그 시각에 저절로 선다", async () => {
    await mount({ recallAtMs: NOW + 5 * SEC });
    expect([button(), find("wake-agent-button")]).toEqual([null, null]);
    await pass(5 * SEC);
    expect(button()).not.toBeNull();
  });

  it("너무 이르다는 답이면 그 시각까지 숨는다", async () => {
    recall.mockRejectedValue(new RecallRefusedError(429, "x", "recall_too_soon", 20 * SEC));
    await mount({ canRecall: true });
    await press();
    expect([button(), note()]).toEqual([null, "잠시 후 다시 시도해 주세요"]);
    await pass(19 * SEC);
    expect(button()).toBeNull();
    await pass(1 * SEC);
    expect([button() !== null, note()]).toEqual([true, ""]);
  });

  it("그사이 가져갔으면 실패라고 하지 않고 진행을 다시 읽는다", async () => {
    recall.mockImplementation(async () => {
      answer = { phase: "claimed", leaseState: "live", claimedAtMs: NOW };
      throw new RecallRefusedError(409, "x", "run_not_waiting");
    });
    await mount({ canRecall: true });
    expect(reads).toHaveBeenCalledTimes(1);
    await press();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(find("recall-agent")).toBeNull();
    expect(host.textContent).not.toMatch(/못 봤어요|못했어요|없어요|다시/);
  });

  it("닿을 길이 없으면 단추를 걷고 한 줄로 말한다. 바쁘거나 연결이 끊긴 것이면 다시 누를 수 있다", async () => {
    recall.mockImplementation(async () => {
      answer = {};
      throw new RecallRefusedError(409, "x", "agent_not_reachable");
    });
    await mount({ canRecall: true });
    await press();
    expect([button(), note()]).toEqual([null, "지금은 부를 수 없어요."]);
    act(() => root?.unmount());
    stop();
    for (const error of [new RecallRefusedError(503, "x", undefined), new TypeError("Failed to fetch")]) {
      recall.mockReset().mockRejectedValue(error);
      resetRunProgress();
      await mount({ canRecall: true });
      await press();
      expect([button()?.disabled, note()]).toEqual([false, "부르지 못했어요. 다시 시도해 주세요."]);
      act(() => root?.unmount());
      stop();
    }
  });
});

describe("옛 서버", () => {
  it("두 칸이 한 번도 안 오면 예전 길 그대로다: 관리자에게만 서고 초인종을 울린다", async () => {
    await mount({});
    expect([button(), find("wake-agent-button")?.textContent]).toEqual([null, "다시 부르기"]);
    act(() => find("wake-agent-button")!.click());
    await pass(10);
    expect(ring).toHaveBeenCalledWith(WS, "c");
    expect(recall).not.toHaveBeenCalled();
    act(() => root?.unmount());
    stop();
    await mount({}, "member");
    expect([button(), find("wake-agent-button")]).toEqual([null, null]);
  });
});
