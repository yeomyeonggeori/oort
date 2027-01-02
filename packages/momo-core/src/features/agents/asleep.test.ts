import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { agentRunProgressFromWire, type AgentRunProgress } from "../../lib/api";
import { createMessageCopy } from "../../testkit/i18n";
import { assistantOpen, nextAsleepRead, runAsleep } from "./asleep";
import { watchWaitingRuns } from "./ourRuns";
import { runException } from "./runException";
import { signalFromProgress } from "./runPhase";
import { callingSentence } from "./triggerChip";

const RUN = "0199aaaa-0000-7000-8000-0000000000a1";
const CH = "0199aaaa-0000-7000-8000-0000000000c1";
const BOT = "0199aaaa-0000-7000-8000-0000000000b1";
const ME = "0199aaaa-0000-7000-8000-0000000000e1";
const NOW = 1_000_000;
const read = (extra: Record<string, unknown> = {}) =>
  agentRunProgressFromWire({
    id: RUN, channelId: CH, agentMemberId: BOT, triggerMessageId: RUN, status: "queued", phase: "queued", leaseState: "none",
    stepCount: 0, createdAtMs: NOW - 10 * 60_000, updatedAtMs: NOW, ...extra,
  });
const formatMessage = createMessageCopy({ messageLocale: "ko-KR", catalog });

describe("자고 있는 비서 (#8092)", () => {
  it("서버가 적은 두 칸만 읽고, 모양이 다르거나 둘이 함께 오면 지금 자는 쪽이다", () => {
    expect(read({ asleep: true }).asleep).toBe(true);
    expect(read({ asleepAtMs: NOW }).asleepAtMs).toBe(NOW);
    expect(read({ asleep: true, asleepAtMs: NOW })).not.toHaveProperty("asleepAtMs");
    for (const asleep of [false, "true", 1, null]) expect(read({ asleep })).not.toHaveProperty("asleep");
    for (const asleepAtMs of ["soon", -1, null]) expect(read({ asleepAtMs })).not.toHaveProperty("asleepAtMs");
  });

  it("자고 있다고 말한 부름은 부르는 중도, 아직 못 봤어요도 아니고, 가져간 뒤에는 자고 있지 않다", () => {
    const plain = read();
    const asleep = read({ asleep: true });
    expect(runAsleep(plain)).toBe(false);
    expect(signalFromProgress(plain)).not.toBeNull();
    expect(runException(formatMessage, plain, NOW)?.kind).toBe("uncollected");
    expect(callingSentence([plain], () => ({ name: "뮤즈" }), formatMessage)).toBeDefined();
    expect(signalFromProgress(asleep)).toBeNull();
    expect(runException(formatMessage, asleep, NOW)).toBeNull();
    expect(callingSentence([asleep], () => ({ name: "뮤즈" }), formatMessage)).toBeUndefined();
    const taken = read({ asleep: true, status: "running", phase: "claimed", leaseState: "live" });
    expect(runAsleep(taken)).toBe(false);
    expect(signalFromProgress(taken)).not.toBeNull();
  });

  it("다음에 물을 때는 가장 이른 것이고, 이미 물은 때는 다시 묻지 않는다", () => {
    const late = read({ asleepAtMs: NOW + 5_000 });
    const soon = { ...read({ asleepAtMs: NOW + 1_000 }), id: "x" } as AgentRunProgress;
    const first = nextAsleepRead([["a", [late]], ["b", [soon]]], new Set());
    expect(first).toMatchObject({ channelId: "b", atMs: NOW + 1_000 });
    expect(nextAsleepRead([["a", [late]], ["b", [soon]]], new Set([first!.key]))).toMatchObject({ channelId: "a" });
    expect(nextAsleepRead([["a", [read({ asleep: true }), read()]]], new Set())).toBeNull();
  });

  it("여는 단추는 주인에게만, 여는 주소를 아는 비서에만 선다", () => {
    expect(assistantOpen({ ownerHumanId: ME, product: "muse" }, ME)?.href).toMatch(/^https:/);
    expect(assistantOpen({ ownerHumanId: BOT, product: "muse" }, ME)).toBeNull();
    expect(assistantOpen({ ownerHumanId: ME, product: "dots" }, ME)).toBeNull();
    expect(assistantOpen({ ownerHumanId: ME }, ME)).toBeNull();
  });
});

describe("그때 한 번 다시 읽는다", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());

  function watch(rows: AgentRunProgress[]) {
    const reads: string[] = [];
    let front = true;
    let tell: (next: boolean) => void = () => undefined;
    const held = { rows };
    const watching = watchWaitingRuns({
      channels: [CH], rowsIn: () => held.rows, put: () => undefined, read: (id) => void reads.push(id),
      foreground: { isForeground: () => front, subscribe: (listener) => { tell = (next) => { front = next; listener(next); }; return () => undefined; } },
    });
    watching.changed();
    return { reads, held, watching, show: (next: boolean) => tell(next) };
  }

  it("그때 전에는 묻지 않고, 서버가 같은 때를 다시 말해도 되풀이하지 않는다", () => {
    const { reads, watching } = watch([read({ asleepAtMs: NOW + 30_000 })]);
    vi.advanceTimersByTime(29_000);
    expect(reads).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(reads).toEqual([CH]);
    watching.changed();
    vi.advanceTimersByTime(60_000);
    expect(reads).toEqual([CH]);
  });

  it("그 사이 가져갔거나 창이 뒤에 있으면 묻지 않고, 돌아오면 묻는다", () => {
    const taken = watch([read({ asleepAtMs: NOW + 30_000 })]);
    taken.held.rows = [read({ status: "running", phase: "claimed", leaseState: "live" })];
    taken.watching.changed();
    vi.advanceTimersByTime(60_000);
    expect(taken.reads).toEqual([]);
    const hidden = watch([read({ asleepAtMs: NOW + 90_000 })]);
    hidden.show(false);
    vi.advanceTimersByTime(60_000);
    expect(hidden.reads).toEqual([]);
    hidden.show(true);
    vi.advanceTimersByTime(0);
    expect(hidden.reads).toEqual([CH]);
    hidden.watching.stop();
  });
});
