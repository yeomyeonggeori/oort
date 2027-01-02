// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentRunProgress } from "@momo/core/lib/api";
import { resetRunProgress, startRunProgress, useChannelRuns, useFreshCalls } from "./agentRunProgressStore";

// 24시간이 지나 서버가 끝낸 부름에는 프레임이 없을 수 있다. 끝났다는 글이 오거나 대화를 다시 열면 바로 다시 읽는다 (#8092).

const WS = "00000000-0000-7000-8000-000000000001";
const ROOM = "00000000-0000-7000-8000-000000000201";
const OTHER = "00000000-0000-7000-8000-000000000202";
const queued = {
  id: "0199aa11-2222-7000-8000-0000000000b1", channelId: ROOM, agentMemberId: "00000000-0000-7000-8000-000000000301", status: "queued", phase: "queued", leaseState: "none",
  stepCount: 0, ahead: [], createdAtMs: 1, updatedAtMs: 1,
} as AgentRunProgress;
const over = { ...queued, status: "timed_out", phase: "timed_out", endReason: "unclaimed_expired", finishedAtMs: 2 } as AgentRunProgress;

function Room({ id, last }: { id: string; last?: string }) {
  useFreshCalls(id, last);
  return <p data-testid="phase">{useChannelRuns(ROOM)[0]?.phase}</p>;
}
const phase = () => screen.getByTestId("phase").textContent;

let stop = () => {};
afterEach(() => {
  cleanup();
  stop();
  resetRunProgress();
});

async function start(now: { rows: AgentRunProgress[] }) {
  const fetchProgress = vi.fn(async (_ws: string, channelId: string) => (channelId === ROOM ? now.rows : []));
  stop = startRunProgress({ workspaceId: WS, channelIds: [ROOM, OTHER], realtime: null, fetchProgress: fetchProgress as never });
  const reads = () => fetchProgress.mock.calls.filter(([, channelId]) => channelId === ROOM).length;
  await vi.waitFor(() => expect(reads()).toBe(1));
  return reads;
}

it("끝났다는 글이 오면 바로 다시 읽어 부르는 중을 걷는다", async () => {
  const now = { rows: [queued] };
  const reads = await start(now);
  const view = render(<Room id={ROOM} last="a" />);
  await vi.waitFor(() => expect(reads()).toBe(2));
  expect(phase()).toBe("queued");
  now.rows = [over];
  view.rerender(<Room id={ROOM} last="ended" />);
  await vi.waitFor(() => expect(phase()).toBe("timed_out"));
  // 열린 부름이 없으면 글이 와도 더 읽지 않는다.
  const before = reads();
  view.rerender(<Room id={ROOM} last="next" />);
  await Promise.resolve();
  expect(reads()).toBe(before);
});

it("다른 대화에 있다가 다시 열면 바로 다시 읽는다", async () => {
  const now = { rows: [queued] };
  await start(now);
  const view = render(<Room id={OTHER} />);
  now.rows = [over];
  expect(phase()).toBe("queued");
  view.rerender(<Room id={ROOM} />);
  await vi.waitFor(() => expect(phase()).toBe("timed_out"));
});
