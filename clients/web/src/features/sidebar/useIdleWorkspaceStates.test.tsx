// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

// #7200: 레일이 여러 자리에 서도 확인기는 하나다 — 켜기 한 번, 쓰는 곳이 바뀌는 한 커밋에서는 끄지 않고, 마지막이 떠날 때 한 번 끈다.
const fake = vi.hoisted(() => ({
  created: 0,
  start: vi.fn(),
  stop: vi.fn(),
  sync: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock("@momo/core/features/workspace/idleAccountCheck", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/workspace/idleAccountCheck")>()),
  createIdleAccountChecker: () => {
    fake.created += 1;
    return {
      start: fake.start,
      stop: fake.stop,
      sync: fake.sync,
      stateOf: () => ({ kind: "unknown" }),
      subscribe: (listener: () => void) => {
        fake.listeners.add(listener);
        return () => fake.listeners.delete(listener);
      },
    };
  },
}));
vi.mock("@/lib/session", () => ({
  accountPortOf: () => {
    throw new Error("not used");
  },
  getAccountLedger: () => null,
  getCurrentSlot: () => 1,
  subscribeSession: () => () => undefined,
}));

import { resetIdleWorkspaceStatesForTest, useIdleWorkspaceStates } from "./useIdleWorkspaceStates";

function Reader({ name }: { name: string }) {
  const stateOf = useIdleWorkspaceStates();
  return <span data-testid={name}>{stateOf(2).kind}</span>;
}

afterEach(() => {
  cleanup();
  resetIdleWorkspaceStatesForTest();
  fake.created = 0;
  fake.start.mockClear();
  fake.stop.mockClear();
  fake.sync.mockClear();
  fake.listeners.clear();
  vi.useRealTimers();
});

describe("useIdleWorkspaceStates — 확인기 하나", () => {
  it("두 곳이 읽어도 하나를 한 번 켜고, 마지막이 떠난 뒤에만 한 번 끈다", () => {
    vi.useFakeTimers();
    const view = render(
      <>
        <Reader name="a" />
        <Reader name="b" />
      </>
    );
    expect(fake.created).toBe(1);
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(view.getByTestId("a").textContent).toBe("unknown");
    view.rerender(<Reader name="a" />);
    act(() => vi.runAllTimers());
    expect(fake.stop).not.toHaveBeenCalled();
    view.unmount();
    expect(fake.stop).not.toHaveBeenCalled();
    act(() => vi.runAllTimers());
    expect(fake.stop).toHaveBeenCalledTimes(1);
  });

  it("사이드바 → 전환 뼈대처럼 한 커밋에서 쓰는 곳이 바뀌면 끄지 않고 다시 켜지도 않는다", () => {
    vi.useFakeTimers();
    const view = render(<Reader key="sidebar" name="sidebar" />);
    view.rerender(<Reader key="switching" name="switching" />);
    act(() => vi.runAllTimers());
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.stop).not.toHaveBeenCalled();
    expect(fake.created).toBe(1);
  });
});
