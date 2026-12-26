// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WAIT_LEAVE_MS, WAIT_SHOW_MS } from "@momo/core/features/waiting/ladder";
import { LEAVE_MS, useBootWait, type BootWait } from "./bootWait";
import { RestoringScreen } from "./RestoringScreen";
import { SHOW_MS } from "./WaitLayer";

/**
 * 첫 로딩의 기다림은 하나다 (#8097). 되살리는 화면은 두 번 따로 서는데(되살리는 동안 · 셸을 받는 동안) 그때마다 시계가 다시 시작하면 0.3초를 두 번
 * 비우고 코메토가 처음부터 다시 구른다.
 */

let host: HTMLElement;
let root: Root;
let seen: (BootWait | null)[] = [];

function Watch() {
  const wait = useBootWait();
  if (seen[seen.length - 1] !== wait) seen.push(wait);
  return null;
}
/** `key` 가 다르면 앞의 화면이 내려가고 새 화면이 선다 — 앱에서 두 번 서는 꼴 그대로다. */
const render = (screen: string | null) =>
  act(async () =>
    root.render(
      <>
        {screen && <RestoringScreen key={screen} />}
        <Watch />
      </>
    )
  );
const now = () => seen[seen.length - 1] ?? null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  seen = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await act(async () => vi.advanceTimersByTime(1_000));
  host.remove();
  vi.useRealTimers();
});

describe("첫 로딩의 시계", () => {
  it("두 번째 화면이 이어 서도 처음 기다린 때부터 센다", async () => {
    await render("되살리는 동안");
    const first = now()!;
    await act(async () => vi.advanceTimersByTime(900));
    await render("셸을 받는 동안");
    expect(now()).toBe(first);
    expect(now()!.done).toBeNull();
  });

  it("앱이 서면 준비됐다고 말하고, 물러나는 0.3초가 지나면 없어진다", async () => {
    await render("되살리는 동안");
    const { since } = now()!;
    await act(async () => vi.advanceTimersByTime(1_200));
    await render(null);
    expect(now()).toEqual({ since, done: since + 1_200 });
    await act(async () => vi.advanceTimersByTime(LEAVE_MS - 1));
    expect(now()).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(now()).toBeNull();
  });

  it("물러나는 중에 다시 기다리게 되면 새로 센다", async () => {
    await render("되살리는 동안");
    const first = now()!;
    await act(async () => vi.advanceTimersByTime(500));
    await render(null);
    await act(async () => vi.advanceTimersByTime(100));
    await render("다시");
    expect(now()!.since).toBeGreaterThan(first.since);
    // 앞의 것이 걸어 둔 정리가 새 기다림을 지우지 않는다.
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(now()!.done).toBeNull();
  });

  it("첫 묶음에 다시 적은 두 값은 코어의 값이다", () => {
    expect(SHOW_MS).toBe(WAIT_SHOW_MS);
    expect(LEAVE_MS).toBe(WAIT_LEAVE_MS);
  });
});
