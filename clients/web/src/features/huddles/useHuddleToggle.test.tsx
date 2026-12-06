// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Huddle } from "@momo/core/lib/api";
import { publishHuddleChannel, resetHuddleChannelStoreForTest } from "./huddleChannelStore";
import { useHuddleToggle, type HuddleToggle } from "./useHuddleToggle";

// #2766 — 단축키와 ⌘K가 같이 읽는 「지금 할 일」의 표. 머리의 단추가 서 있는 때와 이 값이 있는 때는 늘 같아야 한다.

const call = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("./huddleSession", () => ({ useOptionalHuddleSession: () => call.value }));

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeAll(() => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
});

const CH = "00000000-0000-7000-8000-000000000201";
function huddle(n: number): Huddle {
  return {
    id: "00000000-0000-7000-8000-000000000643",
    workspaceId: "w",
    channelId: CH,
    startedBy: "m0",
    startedAtMs: 1,
    participants: Array.from({ length: n }, (_, i) => ({ memberId: "m" + i, displayName: "m" + i, joinedAtMs: i })),
  } as unknown as Huddle;
}
function session(over: Record<string, unknown> = {}) {
  return {
    session: null,
    busy: null,
    notice: null,
    startOrJoin: vi.fn(async () => undefined),
    leave: vi.fn(async () => undefined),
    cancel: vi.fn(),
    toggleMicrophone: vi.fn(async () => undefined),
    ...over,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;
let latest: HuddleToggle;
function Probe() {
  latest = useHuddleToggle();
  return null;
}
function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(Probe)));
}
function open(over: Record<string, unknown> = {}) {
  act(() =>
    publishHuddleChannel({ channelId: CH, status: "ready", active: null, joined: false, offline: false, ...over } as never)
  );
}

beforeEach(() => {
  resetHuddleChannelStoreForTest();
  call.value = session();
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

describe("useHuddleToggle: 할 일 표", () => {
  it("통화를 쥔 셸이 아니면(공급자 없음) 할 일이 없다", () => {
    call.value = null;
    mount();
    open();
    expect(latest.action).toBeNull();
  });

  it("열린 채널이 없으면 없다", () => {
    mount();
    expect(latest.action).toBeNull();
  });

  it("허들이 없고 준비됐으면 시작, 서 있으면 참가, 그 채널로 부른다", () => {
    mount();
    open();
    expect(latest.action).toBe("start");
    open({ active: huddle(2) });
    expect(latest.action).toBe("join");
    const c = call.value as ReturnType<typeof session>;
    act(() => latest.run());
    expect(c.startOrJoin).toHaveBeenCalledTimes(1);
    expect((c.startOrJoin.mock.calls[0] as unknown[])[0]).toBe(CH);
  });

  it("방이 가득(15)이면 없다 — 참가 단추가 잠기는 때와 같다. 14는 참가", () => {
    mount();
    open({ active: huddle(15) });
    expect(latest.action).toBeNull();
    open({ active: huddle(14) });
    expect(latest.action).toBe("join");
  });

  it("서버에 허들이 없거나 · 오프라인이거나 · 아직 못 읽었거나 · 허들 없는 채널을 다시 읽는 중이면 없다 — 단추가 없는 곳에서 키만 통화를 시작하지 않는다", () => {
    mount();
    open({ status: "unconfigured" });
    expect(latest.action).toBeNull();
    open({ status: "loading" });
    expect(latest.action).toBeNull();
    open({ status: "error" });
    expect(latest.action).toBeNull();
    open({ offline: true });
    expect(latest.action).toBeNull();
    // #6468: 한 번 준비된 채널(허들 없음)을 다시 읽는 동안에는 시작 단추가 눌리지 않고 단축키도 막힌다.
    const c = call.value as ReturnType<typeof session>;
    open({ status: "ready", active: null, refreshing: true });
    expect(latest.action).toBeNull();
    act(() => latest.run());
    expect(c.startOrJoin).not.toHaveBeenCalled();
    // 이미 허들이 서 있는 채널을 다시 읽는 중에는 참가를 유지한다.
    open({ status: "ready", active: huddle(2), refreshing: true });
    expect(latest.action).toBe("join");
    // 다시 읽기가 끝나면 시작이 다시 열린다.
    open({ status: "ready", active: null, refreshing: false });
    expect(latest.action).toBe("start");
  });

  it("통화 중이면 어느 채널을 보든 나가기다. 연결 중이면 나가기가 아니라 그만두기를 부른다", () => {
    const c = session({ session: { channelId: "other", phase: "joined", muted: false } });
    call.value = c;
    mount();
    expect(latest.action).toBe("leave");
    act(() => latest.run());
    expect(c.leave).toHaveBeenCalledTimes(1);
    expect(c.cancel).not.toHaveBeenCalled();
    const connecting = session({ session: { channelId: "other", phase: "connecting", muted: false } });
    call.value = connecting;
    act(() => root?.render(createElement(Probe)));
    act(() => latest.run());
    expect(connecting.cancel).toHaveBeenCalledTimes(1);
    expect(connecting.leave).not.toHaveBeenCalled();
  });

  it("마이크는 붙은 뒤에만 끄고 켠다", () => {
    const joined = session({ session: { channelId: CH, phase: "joined", muted: false } });
    call.value = joined;
    mount();
    expect(latest.canMute).toBe(true);
    act(() => latest.toggleMute());
    expect(joined.toggleMicrophone).toHaveBeenCalledTimes(1);
    const connecting = session({ session: { channelId: CH, phase: "connecting", muted: false } });
    call.value = connecting;
    act(() => root?.render(createElement(Probe)));
    expect(latest.canMute).toBe(false);
    act(() => latest.toggleMute());
    expect(connecting.toggleMicrophone).not.toHaveBeenCalled();
  });
});
