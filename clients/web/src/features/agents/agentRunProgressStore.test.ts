import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type AgentRunProgress } from "@momo/core/lib/api";
import type {
  AgentProgressEvent,
  AgentRunEventFrame,
  RealtimeHandle,
} from "@momo/core/lib/realtimeEvents";
import { WAITING_REREAD_MS } from "@momo/core/features/agents/ourRuns";
import { WireShapeError } from "@momo/core/lib/wire";
import {
  noteRunFrame,
  nudgeRunProgress,
  resetRunProgress,
  runFactsFor,
  subscribeRunLedgerFrames,
  runProgressSignals,
  runProgressSnapshot,
  runProgressUnsupported,
  RUN_PROGRESS_POLL_MS,
  startRunProgress,
} from "./agentRunProgressStore";
import {
  clearAgentWorking,
  markAgentWorking,
  resetAgentWorking,
  sweepAgentWorking,
  agentWorkingSnapshot,
  ZOMBIE_CLEAR_MS,
} from "./agentWorkingSignal";

// =============================================================================
// 서버 진행 스토어 (ADR-0200, #3747). 규칙(phase → 낱말)은 core가 갖고 거기서
// 검증된다. 여기서 지키는 것은 core가 알 수 없는 것이다: **언제 다시 읽는가**,
// 그리고 **구 서버에서 두드리지 않는가**.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const CH_A = "00000000-0000-7000-8000-000000000201";
const CH_B = "00000000-0000-7000-8000-000000000202";
const AGENT = "00000000-0000-7000-8000-000000000301";
const RUN_1 = "0199aa11-2222-7000-8000-0000000000b1";
const T0 = 1_800_000_000_000;

function row(extra: Partial<AgentRunProgress> = {}): AgentRunProgress {
  return {
    id: RUN_1,
    channelId: CH_A,
    agentMemberId: AGENT,
    status: "queued",
    phase: "queued",
    leaseState: "none",
    stepCount: 0,
    ahead: [],
    queuePosition: 2,
    createdAtMs: T0,
    updatedAtMs: T0,
    ...extra,
  };
}

function fakeRealtime() {
  const handlers = new Map<
    string,
    { onRunEvent: (f: AgentRunEventFrame) => void; onResync: () => void }
  >();
  const stops: string[] = [];
  const realtime = {
    subscribeRunEvents: (
      _ws: string,
      channelId: string,
      h: { onRunEvent: (f: AgentRunEventFrame) => void; onResync: () => void }
    ) => {
      handlers.set(channelId, h);
      return () => stops.push(channelId);
    },
  } as unknown as RealtimeHandle;
  const frame = (channelId: string): AgentRunEventFrame => ({
    type: "agent.run.event",
    v: 1,
    ts: Date.now(),
    payload: { run_id: RUN_1, channel_id: channelId, kind: "stage" },
  });
  return { realtime, handlers, stops, frame };
}

/** 이어지는 마이크로태스크를 흘려 보낸다. */
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  resetRunProgress();
  resetAgentWorking();
});
afterEach(() => {
  vi.useRealTimers();
  resetRunProgress();
});

describe("진행 읽기", () => {
  it("시작하면 에이전트가 있는 채널마다 한 번 읽고, 대기 순번이 신호가 된다", async () => {
    const fetchProgress = vi.fn(async (_ws: string, ch: string) =>
      ch === CH_A ? [row()] : []
    );
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A, CH_B, CH_A.toUpperCase()],
      realtime: null,
      fetchProgress,
    });
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(2);
    const [signal] = runProgressSignals();
    expect(signal).toMatchObject({ state: "queued", runId: RUN_1 });
    expect(runFactsFor(RUN_1.toUpperCase())?.queuePosition).toBe(2);
    stop();
  });

  it("agent.run.event 프레임이 오면 그 채널만 다시 읽는다", async () => {
    const fetchProgress = vi.fn(async (_ws: string, _ch: string) => [row()]);
    const { realtime, handlers, frame } = fakeRealtime();
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A, CH_B],
      realtime,
      fetchProgress,
    });
    await settle();
    fetchProgress.mockClear();
    fetchProgress.mockResolvedValue([row({ phase: "claimed", queuePosition: undefined })]);
    handlers.get(CH_A)?.onRunEvent(frame(CH_A));
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    expect(fetchProgress.mock.calls[0]?.[1]).toBe(CH_A);
    expect(runFactsFor(RUN_1)?.phase).toBe("claimed");
    stop();
  });

  it("프레임이 몰려도 읽기는 겹치지 않고 끝난 뒤 한 번 더 읽는다", async () => {
    let release: (rows: AgentRunProgress[]) => void = () => {};
    const fetchProgress = vi.fn(
      () => new Promise<AgentRunProgress[]>((resolve) => (release = resolve))
    );
    const { realtime, handlers, frame } = fakeRealtime();
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A],
      realtime,
      fetchProgress,
    });
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i += 1) handlers.get(CH_A)?.onRunEvent(frame(CH_A));
    expect(fetchProgress).toHaveBeenCalledTimes(1); // 진행 중에는 새 요청이 없다
    release([row()]);
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(2); // 몰린 프레임은 한 번으로 접힌다
    release([row()]);
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(2);
    stop();
  });

  it("열린 run이 있는 동안에만 30초마다 다시 읽는다", async () => {
    const fetchProgress = vi.fn(async () => [row()]);
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A],
      realtime: null,
      fetchProgress,
    });
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(fetchProgress).toHaveBeenCalledTimes(2);

    // 끝난 run만 남으면 타이머가 더는 두드리지 않는다.
    fetchProgress.mockResolvedValue([row({ phase: "succeeded", status: "succeeded" })]);
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(fetchProgress).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS * 4);
    expect(fetchProgress).toHaveBeenCalledTimes(3);
    expect(runProgressSignals()).toEqual([]); // 끝난 run은 열린 턴이 아니다
    expect(runFactsFor(RUN_1)?.phase).toBe("succeeded"); // 패널은 끝난 사유를 읽는다
    stop();
  });

  it("멈추면 구독과 타이머를 놓는다", async () => {
    const fetchProgress = vi.fn(async () => [row()]);
    const { realtime, stops } = fakeRealtime();
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A, CH_B],
      realtime,
      fetchProgress,
    });
    await settle();
    stop();
    expect(stops.sort()).toEqual([CH_A, CH_B].sort());
    fetchProgress.mockClear();
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS * 3);
    expect(fetchProgress).not.toHaveBeenCalled();
  });
});

describe("구 서버 후퇴 경로", () => {
  it("404는 한 번 확인하고 접는다: 이후 프레임·타이머가 요청을 만들지 않는다", async () => {
    const fetchProgress = vi.fn(async () => {
      throw new ApiError(404, "not found");
    });
    const { realtime, handlers, frame } = fakeRealtime();
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A, CH_B],
      realtime,
      fetchProgress,
    });
    await settle();
    expect(runProgressUnsupported()).toBe(true);
    const calls = fetchProgress.mock.calls.length;
    handlers.get(CH_A)?.onRunEvent(frame(CH_A));
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS * 5);
    expect(fetchProgress.mock.calls.length).toBe(calls);
    expect(runProgressSignals()).toEqual([]);
    expect(runFactsFor(RUN_1)).toBeNull();
    stop();
  });

  it("읽지 못하는 모양도 같다 (서버가 클라이언트보다 앞선 경우)", async () => {
    const fetchProgress = vi.fn(async () => {
      throw new WireShapeError();
    });
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A],
      realtime: null,
      fetchProgress,
    });
    await settle();
    expect(runProgressUnsupported()).toBe(true);
    stop();
  });

  it("네트워크·5xx는 접지 않는다: 직전 답을 두고 다음에 다시 읽는다", async () => {
    const fetchProgress = vi
      .fn()
      .mockResolvedValueOnce([row()])
      .mockRejectedValueOnce(new ApiError(503, "unavailable"))
      .mockResolvedValue([row({ phase: "claimed", queuePosition: undefined })]);
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A],
      realtime: null,
      fetchProgress,
    });
    await settle();
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(runProgressUnsupported()).toBe(false);
    expect(runFactsFor(RUN_1)?.phase).toBe("queued"); // 오류가 상태를 지우지 않았다
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(runFactsFor(RUN_1)?.phase).toBe("claimed");
    expect(runProgressSnapshot().get(CH_A)).toHaveLength(1);
    stop();
  });
});

describe("서버가 답한 신호는 클라이언트 시계로 지워지지 않는다 (ADR-0200)", () => {
  it("zombie 청소는 server 신호를 건드리지 않는다 — 11분 대기도 그대로다", async () => {
    vi.setSystemTime(T0 + 11 * 60_000);
    const fetchProgress = vi.fn(async () => [row()]);
    const stop = startRunProgress({
      workspaceId: WS,
      channelIds: [CH_A],
      realtime: null,
      fetchProgress,
    });
    await settle();
    const [signal] = runProgressSignals();
    if (signal === undefined) throw new Error("signal");
    markAgentWorking(signal);
    sweepAgentWorking(Date.now() + ZOMBIE_CLEAR_MS * 10);
    expect(agentWorkingSnapshot().size).toBe(1);

    // 같은 신호에서 server만 빼면 청소가 지운다 — 시험이 규칙을 잡는다는 증거.
    clearAgentWorking(signal.channelId, signal.memberId);
    const { server: _s, ...legacy } = signal;
    markAgentWorking(legacy);
    sweepAgentWorking(Date.now() + ZOMBIE_CLEAR_MS * 10);
    expect(agentWorkingSnapshot().size).toBe(0);
    stop();
  });
});

describe("깨우는 신호와 방금 보낸 메시지 (#3824)", () => {
  it("doorbell_rung 프레임은 그 run의 원장 구독자를 깨운다(진행 지문이 바뀌지 않아도)", async () => {
    const fetchProgress = vi.fn(async () => [row()]);
    const { realtime, handlers } = fakeRealtime();
    const stop = startRunProgress({ workspaceId: WS, channelIds: [CH_A], realtime, fetchProgress });
    await settle();
    const onLedger = vi.fn();
    const onOther = vi.fn();
    const unsubscribe = subscribeRunLedgerFrames(RUN_1.toUpperCase(), onLedger);
    const unsubscribeOther = subscribeRunLedgerFrames("0199aa11-2222-7000-8000-0000000000ff", onOther);
    handlers.get(CH_A)?.onRunEvent({
      type: "agent.run.event",
      v: 1,
      ts: Date.now(),
      payload: { run_id: RUN_1, channel_id: CH_A, kind: "doorbell_rung" },
    });
    expect(onLedger).toHaveBeenCalledTimes(1);
    expect(onOther).not.toHaveBeenCalled();
    unsubscribe();
    handlers.get(CH_A)?.onRunEvent({
      type: "agent.run.event",
      v: 1,
      ts: Date.now(),
      payload: { run_id: RUN_1, channel_id: CH_A, kind: "doorbell_rung" },
    });
    expect(onLedger).toHaveBeenCalledTimes(1);
    unsubscribeOther();
    stop();
  });

  it("방금 보낸 메시지가 지켜보는 채널을 한 번 당겨 읽고, 지켜보지 않는 채널은 건드리지 않는다", async () => {
    const fetchProgress = vi.fn(async (_ws: string, _ch: string) => [row()]);
    const stop = startRunProgress({ workspaceId: WS, channelIds: [CH_A], realtime: null, fetchProgress });
    await settle();
    fetchProgress.mockClear();
    nudgeRunProgress(CH_A.toUpperCase());
    nudgeRunProgress(CH_B);
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    expect(fetchProgress.mock.calls[0]?.[1]).toBe(CH_A);
    stop();
    fetchProgress.mockClear();
    nudgeRunProgress(CH_A);
    await settle();
    expect(fetchProgress).not.toHaveBeenCalled();
  });
});

// 우리 워커의 줄에서 기다리는 실행(ADR-0245 CQ7, #8097). 이 실행에는 `agent.run.event`가 없고, 시작하면 목록에서 빠진다.
describe("기다리는 우리 워커의 실행", () => {
  const waiting = (extra: Partial<AgentRunProgress> = {}) => row({ queuePosition: undefined, turnsAhead: 2, ...extra });
  const status = (run_status: string): AgentProgressEvent =>
    ({ type: "agent.status", v: 1, ts: Date.now(), payload: { run_id: RUN_1.toUpperCase(), run_status, phase: run_status === "queued" ? "queued" : "thinking" } }) as AgentProgressEvent;
  const partial = { type: "agent.partial", v: 1, ts: T0, payload: { run_id: RUN_1, text_delta: "회의" } } as AgentProgressEvent;

  function fakeForeground() {
    let front = true;
    let tell: (front: boolean) => void = () => {};
    const port = { isForeground: () => front, subscribe: (listener: (front: boolean) => void) => ((tell = listener), () => {}) };
    return { port, set: (next: boolean) => ((front = next), tell(next)) };
  }
  const start = (options: Partial<Parameters<typeof startRunProgress>[0]>) =>
    startRunProgress({ workspaceId: WS, channelIds: [CH_A], realtime: null, ...options });

  it("내가 부탁한 실행이 기다리는 동안에만 5초마다 읽는다: 0이어도, 수가 잠깐 빠져도 읽고, 시작하면 그만 읽는다", async () => {
    const fetchProgress = vi.fn(async () => [waiting()]);
    const stop = start({ fetchProgress });
    await settle();
    expect(runFactsFor(RUN_1)?.turnsAhead).toBe(2);
    fetchProgress.mockResolvedValueOnce([waiting({ turnsAhead: 0 })]).mockResolvedValueOnce([waiting({ turnsAhead: undefined })]).mockResolvedValueOnce([waiting({ turnsAhead: 3 })]);
    await vi.advanceTimersByTimeAsync(WAITING_REREAD_MS * 3);
    expect(fetchProgress).toHaveBeenCalledTimes(4);
    expect(runFactsFor(RUN_1)?.turnsAhead).toBe(3); // 늘 수도 있다
    // 30초 박자는 같은 채널을 겹쳐 읽지 않는다.
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS - WAITING_REREAD_MS * 3);
    expect(fetchProgress).toHaveBeenCalledTimes(1 + RUN_PROGRESS_POLL_MS / WAITING_REREAD_MS);

    noteRunFrame(CH_A.toUpperCase(), status("running"));
    fetchProgress.mockClear();
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS * 2);
    expect(fetchProgress).not.toHaveBeenCalled();
    stop();
  });

  it("시작했다는 소식이 오면 줄을 바로 거둔다. 끝남과 글 조각도 같은 소식이다", async () => {
    for (const news of [status("running"), status("cancelled"), partial]) {
      const stop = start({ fetchProgress: vi.fn(async () => [waiting()]) });
      await settle();
      expect(runProgressSignals()).toHaveLength(1);
      noteRunFrame(CH_A, news);
      expect(runProgressSignals()).toEqual([]);
      stop();
    }
  });

  it("소식보다 먼저 떠난 읽기는 시작한 실행을 되살리지 못한다", async () => {
    let release: (rows: AgentRunProgress[]) => void = () => {};
    const fetchProgress = vi.fn(() => new Promise<AgentRunProgress[]>((resolve) => (release = resolve)));
    const stop = start({ fetchProgress });
    await settle();
    // 한가한 에이전트: 첫 읽기가 돌아오기 전에 시작했다. 아직 아는 줄이 없다.
    noteRunFrame(CH_A, status("running"));
    release([waiting({ turnsAhead: 0 })]);
    await settle();
    expect(runProgressSignals()).toEqual([]);
    stop();
  });

  it("줄에 섰다는 소식은 모르는 실행일 때만 한 번 읽는다", async () => {
    const fetchProgress = vi.fn(async (): Promise<AgentRunProgress[]> => []);
    const stop = start({ fetchProgress });
    await settle();
    fetchProgress.mockResolvedValue([waiting()]);
    noteRunFrame(CH_A, status("queued"));
    noteRunFrame(CH_B, status("queued")); // 지켜보지 않는 채널
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(2);
    noteRunFrame(CH_A, status("queued"));
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(2);
    stop();
  });

  it("창이 뒤에 있으면 읽지 않고, 돌아오면 한 번 읽는다", async () => {
    const { port, set } = fakeForeground();
    const fetchProgress = vi.fn(async () => [waiting()]);
    const stop = start({ fetchProgress, foreground: port });
    await settle();
    fetchProgress.mockClear();
    set(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchProgress).not.toHaveBeenCalled();
    // 보이기와 초점은 따로 온다: 「앞에 있다」를 두 번 들어도 한 번이다.
    set(true);
    set(true);
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WAITING_REREAD_MS);
    expect(fetchProgress).toHaveBeenCalledTimes(2);
    stop();
  });

  it("뒤에 있는 동안 줄에 선 실행도 돌아왔을 때 읽는다", async () => {
    const { port, set } = fakeForeground();
    const fetchProgress = vi.fn(async (): Promise<AgentRunProgress[]> => []);
    const stop = start({ fetchProgress, foreground: port });
    await settle();
    fetchProgress.mockClear();
    set(false);
    noteRunFrame(CH_A, status("queued"));
    await settle();
    expect(fetchProgress).not.toHaveBeenCalled();
    set(true);
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    // 기다리는 것이 없는 채널은 다음에 돌아와도 읽지 않는다.
    set(false);
    set(true);
    await settle();
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    stop();
  });

  it("동료의 줄은 수 없이 남고 30초 박자로만 읽는다. 바깥 에이전트의 줄은 창이 뒤에 있어도 전처럼 읽는다", async () => {
    const { port, set } = fakeForeground();
    const livenessOf = vi.fn(async () => null);
    const fetchProgress = vi.fn(async () => [waiting({ turnsAhead: undefined })]);
    const stop = start({ fetchProgress, foreground: port, livenessOf });
    await settle();
    expect(runFactsFor(RUN_1)).toMatchObject({ ours: "other" });
    fetchProgress.mockClear();
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    set(false);
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(fetchProgress).toHaveBeenCalledTimes(1);

    set(true);
    fetchProgress.mockResolvedValue([row()]);
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    fetchProgress.mockClear();
    set(false);
    await vi.advanceTimersByTimeAsync(RUN_PROGRESS_POLL_MS);
    expect(fetchProgress).toHaveBeenCalledTimes(1);
    stop();
  });
});
