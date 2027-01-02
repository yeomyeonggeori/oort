// @vitest-environment jsdom

// #2764 수리 1회차: 소리 연결 · 서버 참가 기록 · 화면의 줄이 늘 같은 말을 한다.
// 로그아웃 · 다른 허들로 옮김 · 연결 중 취소와 페이지 떠남 · 끊긴 사이 끝난 허들 — 어느 길로 끝나도
// 서버에 참가자로 남지 않고, 나가기가 확인되지 않은 채 다음 통화에 들어가지 않는다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { nextSessionEpoch } from "@momo/core/lib/sessionStamp";
import type { RealtimeHandle } from "@/lib/realtime";

const fetchActiveHuddle = vi.fn();
const startHuddle = vi.fn();
const joinHuddle = vi.fn();
const leaveHuddle = vi.fn();
const leaveHuddleOnPageExit = vi.fn();
const connectHuddleAudio = vi.fn();
const disconnectAudio = vi.fn();
const coreLogout = vi.fn();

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
    logout: (...args: unknown[]) => coreLogout(...args),
  };
});

vi.mock("./huddleRuntimeLoader", () => ({
  loadHuddleRuntime: () =>
    Promise.resolve({
      connectHuddleAudio: (...args: unknown[]) => connectHuddleAudio(...args),
    }),
}));

import {
  SessionProvider,
  useRestoredSession,
  useSession,
  type SessionContextValue,
  type SessionLifecycle,
} from "@/app/session";
import { voiceHolder, voiceMic } from "@/features/dictation/voice";
import {
  HuddleSessionProvider,
  useHuddleSession,
  type HuddleSessionValue,
} from "./huddleSession";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;

const workspaceId = "00000000-0000-7000-8000-000000000001";
const channelA = "00000000-0000-7000-8000-000000000201";
const channelB = "00000000-0000-7000-8000-000000000202";
const huddleA = "00000000-0000-7000-8000-000000000643";
const huddleB = "00000000-0000-7000-8000-000000000644";
const huddleOf = (id: string, channelId: string) => ({
  id,
  workspaceId,
  channelId,
  startedBy: workspaceId,
  startedAtMs: 1,
  participants: [],
});
const setSpeakerDeviceId = vi.fn();
const audioSession = () => ({
  microphonePublished: true,
  disconnect: disconnectAudio,
  setMicrophoneMuted: vi.fn().mockResolvedValue(undefined),
  setMicrophoneDeviceId: vi.fn(),
  setMicrophoneGain: vi.fn(),
  setSpeakerDeviceId,
});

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
    setSpeakerDeviceId,
    coreLogout,
  ]) {
    fn.mockReset();
  }
  coreLogout.mockResolvedValue(undefined);
  fetchActiveHuddle.mockResolvedValue(null);
  startHuddle.mockImplementation((_ws: string, channelId: string) =>
    Promise.resolve(
      huddleOf(channelId === channelA ? huddleA : huddleB, channelId)
    )
  );
  joinHuddle.mockImplementation((_ws: string, id: string) =>
    Promise.resolve({
      huddle: huddleOf(id, id === huddleA ? channelA : channelB),
      livekitUrl: "wss://livekit.test",
      token: "tok",
      expiresAtMs: Date.now() + 60_000,
      ttlSeconds: 60,
    })
  );
  leaveHuddle.mockImplementation((_ws: string, id: string) =>
    Promise.resolve({ huddle: huddleOf(id, channelA), ended: false })
  );
  disconnectAudio.mockResolvedValue(undefined);
  connectHuddleAudio.mockResolvedValue(audioSession());
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(() => {
  delete reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
});

let call: HuddleSessionValue | null = null;
let signOut: SessionContextValue["logout"] | null = null;

function Probe(): ReactElement {
  call = useHuddleSession();
  return createElement(
    "span",
    { "data-testid": "call" },
    call.session ? `${call.session.channelId}:${call.session.phase}` : "none"
  );
}

function SignOutProbe(): null {
  signOut = useSession().logout;
  return null;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function mount(
  options: { realtime?: RealtimeHandle | null; outerLogout?: SessionContextValue["logout"] } = {}
): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const inner = createElement(
    HuddleSessionProvider,
    { workspaceId, realtime: options.realtime ?? null },
    createElement(Probe),
    createElement(SignOutProbe)
  );
  const outer = {
    workspaceId,
    logout: options.outerLogout ?? (() => undefined),
  } as unknown as SessionContextValue;
  act(() => mountedRoot?.render(createElement(SessionProvider, { value: outer }, inner)));
  return host;
}

const callText = (host: HTMLElement) =>
  host.querySelector("[data-testid='call']")?.textContent;

async function joinA(host: HTMLElement): Promise<void> {
  await act(async () => {
    await call?.startOrJoin(channelA, null);
  });
  await settle();
  expect(callText(host)).toBe(`${channelA}:joined`);
}

describe("마이크는 하나다 (#8098)", () => {
  it("말로 쓰던 것이 마이크를 놓은 뒤에 통화가 마이크를 켠다", async () => {
    const me = Symbol("voice");
    let closed = () => {};
    const end = vi.fn(() => voiceMic.closing(new Promise<void>((resolve) => (closed = resolve))));
    voiceHolder.take(me, end);
    const host = mount();
    await act(async () => void call?.startOrJoin(channelA, null));
    await settle();
    expect(end).toHaveBeenCalledTimes(1);
    expect(connectHuddleAudio).not.toHaveBeenCalled();
    voiceHolder.release(me);
    closed();
    await settle();
    await settle();
    expect(connectHuddleAudio).toHaveBeenCalledTimes(1);
    expect(callText(host)).toBe(`${channelA}:joined`);
  });
});

describe("허들 통화를 끝내는 길마다 서버 참가 기록이 함께 끝난다 (#2764)", () => {
  it("일시적인 503이면 즉시 오디오를 닫고 지정된 초 뒤 나가기를 다시 보낸다", async () => {
    vi.useFakeTimers();
    const host = mount();
    await joinA(host);
    leaveHuddle.mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, 2));

    await act(async () => { void call?.leave(); });
    expect(disconnectAudio).toHaveBeenCalledTimes(1);
    expect(callText(host)).toBe("none");
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1_999));
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(leaveHuddle).toHaveBeenCalledTimes(2);
    expect(leaveHuddle).toHaveBeenLastCalledWith(workspaceId, huddleA);
    expect(call?.notice).toBeNull();
  });

  it("나가기는 대기값 상한 5초와 잘못된 값 기본 1초를 적용하고 재시도 세 번에서 멈춘다", async () => {
    vi.useFakeTimers();
    const host = mount();
    await joinA(host);
    leaveHuddle
      .mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, 9))
      .mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, -1))
      .mockRejectedValue(new ApiError(503, "HTTP 503", undefined, 1));

    await act(async () => { void call?.leave(); });
    let attempts = 1;
    for (const delay of [5_000, 1_000, 1_000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay - 1));
      expect(leaveHuddle).toHaveBeenCalledTimes(attempts);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(leaveHuddle).toHaveBeenCalledTimes(++attempts);
    }
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(leaveHuddle).toHaveBeenCalledTimes(4);
    expect(call?.notice?.key).toBe("huddles.notice.leaveUnconfirmed");
  });

  it("Retry-After 없는 나가기 503은 기존 실패 안내를 즉시 띄운다", async () => {
    vi.useFakeTimers();
    const host = mount();
    await joinA(host);
    leaveHuddle.mockRejectedValueOnce(new ApiError(503, "HTTP 503"));

    await act(async () => { void call?.leave(); });
    expect(call?.notice?.key).toBe("huddles.notice.leaveUnconfirmed");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
  });

  it.each(["session", "pagehide"] as const)("%s 변경 뒤에는 기다리던 나가기를 다시 보내지 않는다", async (boundary) => {
    vi.useFakeTimers();
    const host = mount();
    await joinA(host);
    leaveHuddle.mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, 1));
    await act(async () => { void call?.leave(); });
    expect(leaveHuddle).toHaveBeenCalledTimes(1);

    if (boundary === "session") nextSessionEpoch();
    else window.dispatchEvent(new Event("pagehide"));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
  });

  it("로그아웃: 인증이 지워진 뒤에도 떠나는 토큰과 그 서버로 원래 허들에서 나간다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ huddle: huddleOf(huddleA, channelA), ended: true }), {
        status: 200,
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    // 코어 `logout()`처럼: 로컬을 지운 뒤 떠나는 토큰과 서버로 `beforeRevoke`를 기다린다.
    const outerLogout = vi.fn(
      (options?: Parameters<SessionContextValue["logout"]>[0]) =>
        void options?.beforeRevoke?.("leaving-access", "https://api.test")
    );
    const host = mount({ outerLogout });
    await joinA(host);

    await act(async () => signOut?.());
    await settle();

    expect(outerLogout).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://api.test/v1/workspaces/${workspaceId}/huddles/${huddleA}/leave`
    );
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer leaving-access");
    expect(disconnectAudio).toHaveBeenCalledTimes(1);
    expect(callText(host)).toBe("none");
  });

  it("다른 허들로 옮김: 앞 허들의 나가기가 서버에 닿지 않으면 다음 참가를 시작하지 않고, 다음 시도가 앞 허들부터 다시 나간다", async () => {
    const host = mount();
    await joinA(host);

    leaveHuddle.mockRejectedValueOnce(new NetworkError("unreachable", 4_000));
    await act(async () => {
      await call?.startOrJoin(channelB, null);
    });
    await settle();
    expect(disconnectAudio).toHaveBeenCalledTimes(1);
    expect(joinHuddle).toHaveBeenCalledTimes(1);
    expect(callText(host)).toBe("none");
    expect(call?.notice).toEqual({
      channelId: channelB,
      key: "huddles.notice.leaveUnconfirmed",
    });

    await act(async () => {
      await call?.startOrJoin(channelB, null);
    });
    await settle();
    expect(leaveHuddle.mock.calls.map((args) => args[1])).toEqual([huddleA, huddleA]);
    expect(joinHuddle).toHaveBeenLastCalledWith(workspaceId, huddleB);
    expect(callText(host)).toBe(`${channelB}:joined`);
  });

  it("연결 중 취소: 마이크 허용을 기다리는 동안에도 방을 닫고 서버에 나가기를 바로 보낸다", async () => {
    let signal: AbortSignal | undefined;
    connectHuddleAudio.mockImplementation(
      (options: { signal?: AbortSignal }) => {
        signal = options.signal;
        return new Promise(() => undefined);
      }
    );
    const host = mount();
    await act(async () => {
      void call?.startOrJoin(channelA, null);
    });
    await settle();
    expect(callText(host)).toBe(`${channelA}:connecting`);
    expect(connectHuddleAudio).toHaveBeenCalledTimes(1);

    await act(async () => call?.cancel());
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
    expect(leaveHuddle).toHaveBeenCalledWith(workspaceId, huddleA);
    expect(callText(host)).toBe("none");
  });

  it("연결 취소 뒤 재시도한 나가기로 허들이 끝나면 다음 클릭은 새 허들을 시작한다", async () => {
    vi.useFakeTimers();
    connectHuddleAudio.mockImplementationOnce(() => new Promise(() => undefined));
    const host = mount();
    await act(async () => { void call?.startOrJoin(channelA, null); });
    expect(callText(host)).toBe(`${channelA}:connecting`);
    const active = huddleOf(huddleA, channelA);
    leaveHuddle
      .mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, 1))
      .mockResolvedValueOnce({ huddle: active, ended: true });
    startHuddle.mockResolvedValueOnce(huddleOf(huddleB, channelA));

    await act(async () => call?.cancel());
    await act(async () => { void call?.startOrJoin(channelA, active); });
    expect(joinHuddle).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(leaveHuddle).toHaveBeenCalledTimes(2);
    expect(startHuddle).toHaveBeenCalledTimes(2);
    expect(joinHuddle).toHaveBeenLastCalledWith(workspaceId, huddleB);
  });

  it("연결 중 페이지 떠남: 서버 참가를 마친 시도는 떠나는 페이지에서도 나가기를 보낸다", async () => {
    let signal: AbortSignal | undefined;
    connectHuddleAudio.mockImplementation(
      (options: { signal?: AbortSignal }) => {
        signal = options.signal;
        return new Promise(() => undefined);
      }
    );
    const host = mount();
    await act(async () => {
      void call?.startOrJoin(channelA, null);
    });
    await settle();
    expect(callText(host)).toBe(`${channelA}:connecting`);

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(signal?.aborted).toBe(true);
    expect(leaveHuddleOnPageExit).toHaveBeenCalledTimes(1);
    expect(leaveHuddleOnPageExit).toHaveBeenCalledWith(workspaceId, huddleA);
  });

  it("끊긴 사이 서버가 끝낸 허들: 다시 붙어 재조회했더니 없으면 「참가 중」으로 남지 않고 방과 줄을 닫는다", async () => {
    let onResync: (() => void) | undefined;
    const realtime = {
      subscribeHuddle: (
        _ws: string,
        _channel: string,
        handlers: { onResync?: () => void }
      ) => {
        onResync = handlers.onResync;
        return () => undefined;
      },
    } as unknown as RealtimeHandle;
    const host = mount({ realtime });
    await joinA(host);
    expect(onResync).toBeTypeOf("function");

    fetchActiveHuddle.mockResolvedValue(null);
    await act(async () => onResync?.());
    await settle();
    expect(disconnectAudio).toHaveBeenCalledTimes(1);
    expect(callText(host)).toBe("none");
    expect(call?.notice).toEqual({
      channelId: channelA,
      key: "huddles.notice.endedAudioClosed",
    });
  });

  it("세션의 signOut은 받은 beforeRevoke를 코어 logout까지 넘긴다", async () => {
    let lifecycle: SessionLifecycle | null = null;
    function LifecycleProbe(): null {
      lifecycle = useRestoredSession();
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    act(() => mountedRoot?.render(createElement(LifecycleProbe)));
    const beforeRevoke = vi.fn(async () => undefined);
    act(() => (lifecycle as SessionLifecycle | null)?.signOut({ beforeRevoke }));
    expect(coreLogout).toHaveBeenCalledTimes(1);
    expect(coreLogout).toHaveBeenCalledWith({ beforeRevoke });
  });

  it("나가기 중(disconnect 대기) 늦게 온 onPeersChanged가 비운 liveStore를 다시 채우지 않는다 (#2765)", async () => {
    let onPeersChanged:
      | ((peers: { identity: string; speaking: boolean; micOn: boolean }[]) => void)
      | undefined;
    let finishDisconnect: () => void = () => undefined;
    disconnectAudio.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDisconnect = resolve;
        })
    );
    connectHuddleAudio.mockImplementationOnce(
      async (options: {
        onPeersChanged?: (
          peers: { identity: string; speaking: boolean; micOn: boolean }[]
        ) => void;
      }) => {
        onPeersChanged = options.onPeersChanged;
        return audioSession();
      }
    );
    const host = mount();
    await joinA(host);

    act(() => {
      onPeersChanged?.([{ identity: workspaceId, speaking: true, micOn: true }]);
    });
    expect(call?.live.getSnapshot()).toHaveLength(1);

    let leaving: Promise<void> | undefined;
    await act(async () => {
      leaving = call?.leave();
      await Promise.resolve();
    });
    expect(callText(host)).toBe("none");
    expect(call?.live.getSnapshot()).toEqual([]);

    // disconnect가 아직 끝나기 전에 늦게 도착한 이벤트가 상태를 되채우지 못한다.
    act(() => {
      onPeersChanged?.([{ identity: workspaceId, speaking: true, micOn: true }]);
    });
    expect(call?.live.getSnapshot()).toEqual([]);

    await act(async () => {
      finishDisconnect();
      await leaving;
    });
    expect(call?.live.getSnapshot()).toEqual([]);
  });

  it("출력 장치 전환이 applied: false이면 이전 선택을 유지하고 실패 안내를 보인다 (#2765)", async () => {
    const host = mount();
    await joinA(host);

    setSpeakerDeviceId.mockResolvedValueOnce({ applied: true, deviceId: "spk-1" });
    await act(async () => {
      await call?.setSpeakerDevice("spk-1");
    });
    expect(call?.session?.speakerDeviceId).toBe("spk-1");
    expect(call?.notice).toBeNull();

    setSpeakerDeviceId.mockResolvedValueOnce({ applied: false, deviceId: "" });
    await act(async () => {
      await call?.setSpeakerDevice("spk-2");
    });
    expect(call?.session?.speakerDeviceId).toBe("spk-1");
    expect(call?.notice).toEqual({
      channelId: channelA,
      key: "huddles.notice.speakerFailed",
    });
  });
});
