// @vitest-environment jsdom

// #2764: 허들 통화의 수명은 셸 공급자가 진다. 채널을 옮겨(채널 머리가 내려가고 다른 채널의 머리가 서도)
// 나가기가 불리지 않고, LiveKit 연결은 한 번만 맺힌다. 예전에는 채널 머리의 `useHuddle` 정리가 나가기를 불러
// 다른 채널을 누르는 순간 통화가 끊겼다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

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

import type { HuddleLifecycleFrame, RealtimeHandle } from "@/lib/realtime";
import { readHeaderHuddleHint } from "@/features/chat/headerReserveStore";
import { useHuddle } from "./useHuddle";
import { HuddleSessionProvider, useHuddleSession } from "./huddleSession";
import { HuddleHeaderBanner, HuddleHeaderControl } from "./HuddleHeaderControl";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let ko: AppLocale;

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

beforeAll(async () => {
  ko = await koreanLocale();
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(() => {
  delete reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
});

/** 채널 머리 한 장. 채널마다 `key`가 달라 옮길 때 내려갔다 다시 선다(라우트가 머리를 새로 세우는 가장 센 경우). */
function ChannelHead({
  channelId,
  realtime = null,
  onStatus,
}: {
  channelId: string;
  realtime?: RealtimeHandle | null;
  onStatus?: (status: string) => void;
}): ReactElement {
  const state = useHuddle(workspaceId, channelId, realtime, false);
  onStatus?.(state.status);
  return createElement(
    "div",
    null,
    createElement(HuddleHeaderControl, { huddle: state, offline: false }),
    createElement(HuddleHeaderBanner, { huddle: state, offline: false }),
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

function render(
  host: HTMLElement,
  channelId: string,
  realtime: RealtimeHandle | null = null,
  onStatus?: (status: string) => void
): void {
  mountedRoot?.render(
    createElement(
      HuddleSessionProvider,
      { workspaceId, realtime },
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(ChannelHead, { key: channelId, channelId, realtime, onStatus }),
      }),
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

const button = (host: HTMLElement, action: "start" | "join") =>
  host.querySelector<HTMLButtonElement>(`[data-testid='huddle-${action}']`);

describe("허들 시작·참가의 503 (#6278)", () => {
  it.each(["start", "join"] as const)("%s: 버튼과 활성 표시를 유지해 같은 자리에서 다시 요청한다", async (action) => {
    if (action === "join") fetchActiveHuddle.mockResolvedValue(huddle);
    const request = action === "start" ? startHuddle : joinHuddle;
    request.mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, 1));
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));

    expect(button(host, action)).toBeTruthy();
    await act(async () => button(host, action)?.click());
    expect(request).toHaveBeenCalledTimes(1);
    expect(text(host, "call")).toBe("none");
    expect(button(host, action)?.disabled).toBe(false);
    expect(text(host, "huddle-notice")).toBe("잠시 뒤에 다시 시도해 주세요.");

    await act(async () => button(host, action)?.click());
    expect(request).toHaveBeenCalledTimes(2);
    expect(text(host, "call")).toBe(`${channelA}:joined`);
    expect(text(host, "huddle-notice")).toBeUndefined();
  });

  it("Retry-After가 없으면 시작 버튼을 접고 기존 미구성 안내를 보여 준다", async () => {
    startHuddle.mockRejectedValueOnce(new ApiError(503, "HTTP 503"));
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));

    expect(button(host, "start")).toBeTruthy();
    await act(async () => button(host, "start")?.click());
    expect(startHuddle).toHaveBeenCalledTimes(1);
    expect(button(host, "start")).toBeNull();
    expect(text(host, "huddle-notice")).toContain("운영자가 통화 서버를 연결");
  });
});

describe("허들 통화는 채널을 옮겨도 이어진다 (#2764)", () => {
  it("A에서 참가한 뒤 B · A · B로 두 번 옮겨도 나가기 0회 · 연결 1회", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));
    await settle();

    await act(async () => {
      button(host, "start")?.click();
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

  it("셸 언마운트 뒤에도 같은 세션의 나가기를 Retry-After만큼 기다려 다시 보낸다", async () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));
    await settle();
    await act(async () => {
      button(host, "start")?.click();
    });
    await settle();
    expect(text(host, "call")).toBe(`${channelA}:joined`);

    leaveHuddle.mockRejectedValueOnce(new ApiError(503, "HTTP 503", undefined, 1));
    await act(async () => mountedRoot?.unmount());
    mountedRoot = null;
    await settle();
    expect(disconnectAudio).toHaveBeenCalledTimes(1);
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
    expect(leaveHuddle).toHaveBeenCalledWith(workspaceId, huddleId);
    await vi.advanceTimersByTimeAsync(999);
    expect(leaveHuddle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(leaveHuddle).toHaveBeenCalledTimes(2);
    expect(leaveHuddle).toHaveBeenLastCalledWith(workspaceId, huddleId);
  });

  it("한 번 준비된 채널(허들 없음)을 실시간 신호로 다시 읽는 동안에도 같은 시작 단추와 초점을 지키고 누름만 막는다 (#6468)", async () => {
    let onLifecycle: ((frame: HuddleLifecycleFrame) => void) | null = null;
    const realtime = {
      subscribeHuddle: vi.fn((_ws: string, _ch: string, handlers: { onLifecycle: (frame: HuddleLifecycleFrame) => void }) => {
        onLifecycle = handlers.onLifecycle;
        return () => {
          onLifecycle = null;
        };
      }),
    } as unknown as RealtimeHandle;

    let resolveRefetch!: (value: typeof huddle | null) => void;
    fetchActiveHuddle
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(
        () =>
          new Promise<typeof huddle | null>((resolve) => {
            resolveRefetch = resolve;
          })
      );

    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA, realtime));
    await settle();

    // 첫 조회(허들 없음)가 끝나면 시작 단추가 서고 초점을 얻는다.
    const startBefore = button(host, "start");
    expect(startBefore).not.toBeNull();
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    act(() => {
      startBefore?.focus();
    });
    expect(document.activeElement).toBe(startBefore);

    // 다른 사람이 허들을 시작해 huddle_started 신호로 다시 읽기가 시작돼도, 응답 전까지 같은 <button> 요소와 초점을 유지하고 누름만 막는다.
    act(() => {
      onLifecycle?.({
        type: "huddle_started",
        v: 1,
        ts: 2,
        payload: {
          huddle_id: huddleId,
          channel_id: channelA,
          participant_member_ids: [workspaceId],
        },
      });
    });
    const startDuring = button(host, "start");
    expect(startDuring).toBe(startBefore);
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    expect(startDuring?.getAttribute("aria-disabled")).toBe("true");
    expect(startDuring?.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(startBefore);

    await act(async () => {
      startDuring?.click();
      await Promise.resolve();
    });
    expect(startHuddle).not.toHaveBeenCalled();

    // 다시 읽기가 끝나 허들이 실제로 생기면 참가 알약으로 전환된다.
    await act(async () => {
      resolveRefetch(huddle);
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    expect(button(host, "start")).toBeNull();
    expect(button(host, "join")).not.toBeNull();
  });

  it("허들이 꺼진 서버(503)를 기억한 뒤에는 새 채널의 첫 프레임부터 huddle-loading 자리를 잡지 않고, 서버가 켜지면 복구한다 (#6644)", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });

    fetchActiveHuddle.mockRejectedValueOnce(new ApiError(503, "huddles not configured"));
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));
    await settle();
    expect(readHeaderHuddleHint(workspaceId)).toBe("unconfigured");
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    expect(button(host, "start")).toBeNull();

    // 다음 채널로 옮겨 응답이 늦어져도 첫 렌더 프레임부터 단 한 번도 loading 자리를 잡지 않는다.
    let resolveNext!: (value: typeof huddle | null) => void;
    fetchActiveHuddle.mockImplementationOnce(
      () =>
        new Promise<typeof huddle | null>((resolve) => {
          resolveNext = resolve;
        })
    );
    const seenStatuses: string[] = [];
    await act(async () => render(host, channelB, null, (s) => seenStatuses.push(s)));
    expect(seenStatuses).not.toContain("loading");
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    expect(button(host, "start")).toBeNull();

    // 운영자가 나중에 LiveKit을 켜서 200으로 돌아오면 자동으로 허들이 복구되고 기억도 갱신된다.
    await act(async () => {
      resolveNext(null);
      await Promise.resolve();
    });
    expect(readHeaderHuddleHint(workspaceId)).toBe("available");
    expect(button(host, "start")).not.toBeNull();
  });

  it("허들이 없다고 들은 서버는 못 읽은 동안에도 없는 것이다: 끊긴 채 다른 채널로 가도 단추가 서지 않는다 (#8126)", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    fetchActiveHuddle.mockRejectedValueOnce(new ApiError(503, "x"));
    const host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => render(host, channelA));
    await settle();
    fetchActiveHuddle.mockRejectedValue(new TypeError("x"));
    await act(async () => render(host, channelB));
    await settle();
    expect(fetchActiveHuddle).toHaveBeenCalledTimes(2);
    expect(host.querySelector("button")).toBeNull();
    expect(readHeaderHuddleHint(workspaceId)).toBe("unconfigured");
  });
});
