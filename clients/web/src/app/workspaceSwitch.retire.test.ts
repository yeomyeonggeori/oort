import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";

// =============================================================================
// #7173 (ADR-0227 D7) — 레일 메뉴가 지금 칸을 빼며 남은 칸으로 전환할 때, 앞 칸을 지우는 일이 전환을 멈추지
// 않는다(돌아갈 곳만 없어진다). 표시가 없는 지움(다른 탭 등)은 지금처럼 전환을 걷는다(대조).
// =============================================================================

const env = vi.hoisted(() => ({
  current: 1,
  rows: [] as Array<{ slot: number; state: "ok"; removing?: true; workspaceId: string; origin: string }>,
  erased: [] as Array<(account: { slot: number }) => void>,
}));

vi.mock("@/app/queryClient", () => ({ currentQueryClient: () => ({ cancelQueries: async () => undefined }) }));
vi.mock("@/lib/session", () => ({
  getAccountLedger: () => ({ version: 1, rows: env.rows, lastSlot: env.current }),
  getCurrentSlot: () => env.current,
  switchAccount: (slot: number) => {
    env.current = slot;
    return true;
  },
  subscribeAccountAdded: () => () => undefined,
  subscribeAccountSwitch: () => () => undefined,
  subscribeAccountErased: (listener: (account: { slot: number }) => void) => {
    env.erased.push(listener);
    return () => undefined;
  },
}));

const sw = await import("./workspaceSwitch");
const FROM = { member: { id: "m1", workspaceId: "w1" } } as unknown as LoginResponse;

function erase(slot: number): void {
  env.rows = env.rows.filter((row) => row.slot !== slot);
  for (const listener of env.erased) listener({ slot });
}

beforeEach(() => {
  sw.resetWorkspaceSwitchForTest();
  env.current = 1;
  env.rows = [
    { slot: 1, state: "ok", workspaceId: "w1", origin: "https://chat.example.test" },
    { slot: 2, state: "ok", workspaceId: "w2", origin: "https://chat.example.test" },
  ];
});

describe("retireSwitchOrigin", () => {
  it("표시한 출발 칸이 지워져도 전환은 이어 가고, 실패하면 지운 칸으로 돌아가지 않는다", () => {
    sw.retireSwitchOrigin(1);
    expect(sw.requestWorkspaceSwitch({ targetSlot: 2, targetLabel: "", fromSlot: 1, fromSession: FROM })).toBe("switching");
    erase(1);
    const state = sw.getWorkspaceSwitchState();
    expect(state.phase).toBe("switching");
    if (state.phase !== "switching") return;
    sw.failWorkspaceSwitch(state.requestId);
    expect(sw.getWorkspaceSwitchState().phase).toBe("idle");
    expect(env.current).toBe(2);
    expect(sw.peekRevertSession(1)).toBeNull();
    expect(sw.peekRevertSession(2)).toBeNull();
    const after = sw.getWorkspaceSwitchState();
    expect(after.phase === "idle" ? after.error : "not idle").toBeNull();
  });

  it("대조: 표시 없이 출발 칸이 지워지면 지금처럼 전환을 걷는다", () => {
    expect(sw.requestWorkspaceSwitch({ targetSlot: 2, targetLabel: "", fromSlot: 1, fromSession: FROM })).toBe("switching");
    erase(1);
    expect(sw.getWorkspaceSwitchState().phase).toBe("idle");
  });
});
