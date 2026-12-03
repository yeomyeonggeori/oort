// @vitest-environment jsdom

// #2764: 허들 통화의 수명은 셸 공급자가 진다. 채널을 옮겨(채널 머리가 내려가고 다른 채널의 머리가 서도)
// 나가기가 불리지 않고, LiveKit 연결은 한 번만 맺힌다. 예전에는 채널 머리의 `useHuddle` 정리가 나가기를 불러
// 다른 채널을 누르는 순간 통화가 끊겼다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fetchActiveHuddle = vi.fn();
const startHuddle = vi.fn();
const joinHuddle = vi.fn();
const leaveHuddle = vi.fn();
const leaveHuddleOnPageExit = vi.fn();
const connectHuddleAudio = vi.fn();
const disconnectAudio = vi.fn();

vi.mock("@momo/core/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@momo/core/lib/api")>(
    "@momo/core/lib/api"
  );
  return {
    ...actual,
    fetchActiveHuddle: (...args: unknown[]) => fetchActiveHuddle(...args),
    startHuddle: (...args: unknown[]) => startHuddle(...args),
    joinHuddle: (...args: unknown[]) => joinHuddle(...args),
    leaveHuddle: (...args: unknown[]) => leaveHuddle(...args),
    leaveHuddleOnPageExit: (...args: unknown[]) => leaveHuddleOnPageExit(...args),
  };
});

vi.mock("./huddleRuntimeLoader", () => ({
  loadHuddleRuntime: () =>
    Promise.resolve({
      connectHuddleAudio: (...args: unknown[]) => connectHuddleAudio(...args),
    }),
}));

import { useHuddle } from "./useHuddle";
import { HuddleSessionProvider, useHuddleSession } from "./huddleSession";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;

const workspaceId = "00000000-0000-7000-8000-000000000001";
const channelA = "00000000-0000-7000-8000-000000000201";
const channelB = "00000000-0000-7000-8000-000000000202";
const huddleId = "00000000-0000-7000-8000-000000000643";
const huddle = {
  id: huddleId,
  workspaceId,
  channelId: channelA,
  startedBy: workspaceId,
  startedAtMs: 1,
  participants: [],
};

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  });
  for (const fn of [
    fetchActiveHuddle,
    startHuddle,
    joinHuddle,
    leaveHuddle,
    leaveHuddleOnPageExit,
    connectHuddleAudio,
    disconnectAudio,
  ]) {
    fn.mockReset();
  }
  fetchActiveHuddle.mockResolvedValue(null);
  startHuddle.mockResolvedValue(huddle);
  joinHuddle.mockResolvedValue({
    huddle,
    livekitUrl: "wss://livekit.test",
    token: "tok",
    expiresAtMs: Date.now() + 60_000,
    ttlSeconds: 60,
  });
  leaveHuddle.mockResolvedValue({ huddle, ended: false });
  disconnectAudio.mockResolvedValue(undefined);
  connectHuddleAudio.mockResolvedValue({
    microphonePublished: true,
    disconnect: disconnectAudio,
    setMicrophoneMuted: vi.fn().mockResolvedValue(undefined),
    setMicrophoneDeviceId: vi.fn(),
    setMicrophoneGain: vi.fn(),
  });
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

afterAll(() => {
  delete reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
});

/** 채널 머리 한 장. 채널마다 `key`가 달라 옮길 때 내려갔다 다시 선다(라우트가 머리를 새로 세우는 가장 센 경우). */
function ChannelHead({ channelId }: { channelId: string }): ReactElement {
  const state = useHuddle(workspaceId, channelId, null, false);
  return createElement(
    "div",
    null,
    createElement("button", {
      type: "button",
      "data-testid": "start",
      onClick: () => void state.startOrJoin(),
    }),
    createElement("span", { "data-testid": "joined" }, state.joined ? "yes" : "no")
  );
}

function CallChannel(): ReactElement {
  const call = useHuddleSession();
  return createElement(
    "span",
    { "data-testid": "call" },
    call.session ? `${call.session.channelId}:${call.session.phase}` : "none"
  );
}

function render(host: HTMLElement, channelId: string): void {
  mountedRoot?.render(
    createElement(
      HuddleSessionProvider,
      { workspaceId, realtime: null },
      createElement(ChannelHead, { key: channelId, channelId }),
      createElement(CallChannel)
    )
  );
  void host;
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

const text = (host: HTMLElement, id: string) =>
  host.querySelector(`[data-testid='${id}']`)?.textContent;

describe("허들 통화는 채널을 옮겨도 이어진다 (#2764)", () => {
  it("A에서 참가한 뒤 B · A · B로 두 번 옮겨도 나가기 0회 · 연결 1회", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));
    await settle();

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-testid='start']")?.click();
    });
    await settle();
    expect(text(host, "call")).toBe(`${channelA}:joined`);
    expect(text(host, "joined")).toBe("yes");

    for (const next of [channelB, channelA, channelB, channelA]) {
      await act(async () => render(host, next));
      await settle();
      expect(text(host, "call")).toBe(`${channelA}:joined`);
      // 머리는 자기 채널의 통화만 「참가 중」으로 본다.
      expect(text(host, "joined")).toBe(next === channelA ? "yes" : "no");
    }

    expect(leaveHuddle).not.toHaveBeenCalled();
    expect(leaveHuddleOnPageExit).not.toHaveBeenCalled();
    expect(disconnectAudio).not.toHaveBeenCalled();
    expect(connectHuddleAudio).toHaveBeenCalledTimes(1);
    expect(joinHuddle).toHaveBeenCalledTimes(1);
  });

  it("셸이 내려가면(로그아웃) 그때는 나간다", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));
    await settle();
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-testid='start']")?.click();
    });
    await settle();
    expect(text(host, "call")).toBe(`${channelA}:joined`);

    await act(async () => mountedRoot?.unmount());
    mountedRoot = null;
    await settle();
    expect(disconnectAudio).toHaveBeenCalledTimes(1);
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
    expect(leaveHuddle).toHaveBeenCalledWith(workspaceId, huddleId);
  });
});
