import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  fetchActiveHuddle,
  joinHuddle,
  leaveHuddle,
  leaveHuddleOnPageExit,
  startHuddle,
  uuidEq,
  type Huddle,
} from "@momo/core/lib/api";
import {
  HUDDLE_ERROR_KEYS,
  huddleErrorKind,
  type HuddleErrorKind,
} from "@momo/core/features/huddles/huddleModel";
import type { PlainMessageKey } from "@momo/core/i18n";
import type { RealtimeHandle } from "@/lib/realtime";
import type { HuddleAudioSession } from "./huddleRuntime";
import { loadHuddleRuntime } from "./huddleRuntimeLoader";
import {
  readHuddleMicDeviceId,
  writeHuddleMicDeviceId,
} from "./micDeviceStore";
import { clampGainPercent, gainPercentTo01 } from "./micGain";

// =============================================================================
// 허들 한 통화의 수명은 앱 틀이 진다(#2764, ADR-0122 증보 D-H3).
//
// 예전에는 채널 머리의 `useHuddle`이 통화를 쥐고 있어서, 채널을 옮기면 그 훅의 정리(cleanup)가 나가기를
// 불렀다 — 다른 채널을 누르는 순간 통화가 끊기고 흔적도 없었다. 이제 통화(LiveKit 연결 · 서버 참가)는 셸에
// 하나뿐인 이 공급자가 쥐고, 채널 머리는 「이 채널에 서 있는 허들」(REST 투영)만 읽는다. 채널 머리가 사라져도
// 통화는 남고, 끝내는 길은 나가기 · 통화 서버의 끊김 · 허들 종료 · 페이지 떠남 · 로그아웃(공급자 해제)뿐이다.
//
// 한 번에 통화는 하나다: 다른 채널에서 시작 · 참가를 누르면 지금 통화에서 먼저 나간 뒤 들어간다(LiveKit 연결 둘,
// 아무도 나가지 않는 서버 참가가 생기지 않게).
// =============================================================================

export type HuddleBusyAction =
  | "start-or-join"
  | "leave"
  | "microphone"
  | "device"
  | null;

export type HuddleSessionPhase = "connecting" | "joined" | "reconnecting";

/** 지금 통화 한 건. 없으면 공급자의 `session`이 `null`이다. */
export interface HuddleSessionView {
  channelId: string;
  phase: HuddleSessionPhase;
  /** 들어간 허들의 마지막 투영(참가자 얼굴 · 시작 시각). 연결 중에는 아직 없을 수 있다. */
  huddle: Huddle | null;
  muted: boolean;
  /** 마이크가 실리지 않았다(권한 거부 · 장치 없음) — 듣기만 한다. */
  listenOnly: boolean;
  microphoneDeviceId: string;
  microphoneGainPercent: number;
}

/** 공급자가 채널 투영에 알리는 일. 그 채널의 머리가 떠 있으면 자기 투영에 반영한다. */
export type HuddleProjectionEvent =
  | { type: "huddle-updated"; huddle: Huddle }
  | { type: "huddle-ended"; huddleId: string }
  | { type: "unconfigured" }
  | { type: "refresh" };

export interface HuddleSessionNotice {
  channelId: string;
  key: PlainMessageKey;
}

export interface HuddleSessionValue {
  session: HuddleSessionView | null;
  busy: HuddleBusyAction;
  notice: HuddleSessionNotice | null;
  startOrJoin: (channelId: string, active: Huddle | null) => Promise<void>;
  /** 연결 중인 참가를 그만둔다. 붙기 전이라 소리는 없었고, 서버 참가는 돌려놓는다. */
  cancel: () => void;
  leave: () => Promise<void>;
  toggleMicrophone: () => Promise<void>;
  setMicrophoneDevice: (deviceId: string) => Promise<void>;
  setMicrophoneGain: (gainPercent: number) => void;
  subscribeProjection: (
    channelId: string,
    listener: (event: HuddleProjectionEvent) => void
  ) => () => void;
}

const HuddleSessionContext = createContext<HuddleSessionValue | null>(null);

/** 공급자 밖(셸 없이 그린 사이드바 시험 등)에서는 `null`이다. 떠 있는 줄은 그때 아무것도 그리지 않는다. */
export function useOptionalHuddleSession(): HuddleSessionValue | null {
  return useContext(HuddleSessionContext);
}

export function useHuddleSession(): HuddleSessionValue {
  const value = useContext(HuddleSessionContext);
  if (!value) {
    throw new Error("useHuddleSession must be used inside <HuddleSessionProvider>");
  }
  return value;
}

interface JoinedSession {
  channelId: string;
  huddleId: string;
}

/**
 * The join token was already past its expiry before audio dialled LiveKit.
 * Only this pre-connect case ends in the "expired" copy: once connected,
 * LiveKit validates `exp` at connection time only and pushes refreshed tokens
 * over the signal channel, which livekit-client keeps for resume and full
 * reconnects. A local timer on `expiresAtMs` therefore must not end a live
 * call (#2757 — it cut every huddle at the 600s TTL).
 */
class HuddleTokenExpiredBeforeConnectError extends Error {
  override name = "HuddleTokenExpiredBeforeConnectError";
}

export function HuddleSessionProvider({
  workspaceId,
  realtime,
  children,
}: {
  workspaceId: string;
  realtime: RealtimeHandle | null;
  children?: ReactNode;
}) {
  const [session, setSession] = useState<HuddleSessionView | null>(null);
  const [busy, setBusy] = useState<HuddleBusyAction>(null);
  const [notice, setNotice] = useState<HuddleSessionNotice | null>(null);
  const activationRef = useRef(0);
  const attemptRef = useRef(0);
  const joinAttemptRef = useRef<JoinedSession | null>(null);
  const joinedRef = useRef<JoinedSession | null>(null);
  const audioRef = useRef<HuddleAudioSession | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef<HuddleBusyAction>(null);
  const sessionRef = useRef<HuddleSessionView | null>(null);
  const listenersRef = useRef(
    new Map<string, Set<(event: HuddleProjectionEvent) => void>>()
  );

  const updateBusy = useCallback((next: HuddleBusyAction) => {
    busyRef.current = next;
    if (mountedRef.current) setBusy(next);
  }, []);
  const updateSession = useCallback(
    (next: (current: HuddleSessionView | null) => HuddleSessionView | null) => {
      sessionRef.current = next(sessionRef.current);
      if (mountedRef.current) setSession(sessionRef.current);
    },
    []
  );

  const emit = useCallback((channelId: string, event: HuddleProjectionEvent) => {
    for (const [key, listeners] of listenersRef.current) {
      if (!uuidEq(key, channelId)) continue;
      for (const listener of listeners) listener(event);
    }
  }, []);

  const subscribeProjection = useCallback(
    (channelId: string, listener: (event: HuddleProjectionEvent) => void) => {
      const listeners = listenersRef.current.get(channelId) ?? new Set();
      listeners.add(listener);
      listenersRef.current.set(channelId, listeners);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) listenersRef.current.delete(channelId);
      };
    },
    []
  );

  const disconnectAudio = useCallback(async () => {
    const audio = audioRef.current;
    audioRef.current = null;
    if (audio) await audio.disconnect();
  }, []);

  const leaveCurrent = useCallback(
    async (reportError: boolean): Promise<void> => {
      const activation = activationRef.current;
      const joined = joinedRef.current;
      joinedRef.current = null;
      updateSession(() => null);
      await disconnectAudio();
      if (!joined) return;
      try {
        const result = await leaveHuddle(workspaceId, joined.huddleId);
        if (result.ended) {
          emit(joined.channelId, { type: "huddle-ended", huddleId: joined.huddleId });
        } else {
          emit(joined.channelId, { type: "huddle-updated", huddle: result.huddle });
        }
      } catch {
        if (
          reportError &&
          mountedRef.current &&
          activationRef.current === activation
        ) {
          setNotice({
            channelId: joined.channelId,
            key: "huddles.notice.leaveUnconfirmed",
          });
          emit(joined.channelId, { type: "refresh" });
        }
      }
    },
    [disconnectAudio, emit, updateSession, workspaceId]
  );

  const leaveForReason = useCallback(
    async (channelId: string, kind: HuddleErrorKind) => {
      activationRef.current += 1;
      await leaveCurrent(false);
      if (mountedRef.current) setNotice({ channelId, key: HUDDLE_ERROR_KEYS[kind] });
    },
    [leaveCurrent]
  );

  // 들어간 채널의 허들 수명(끝남 · 참가자 바뀜)은 그 채널을 보고 있지 않아도 들어야 한다: 다른 채널에서 통화하는
  // 동안 허들이 끝나면 소리를 닫고, 참가자가 바뀌면 줄의 얼굴이 따라간다.
  const sessionChannelId = session?.channelId ?? null;
  const refreshSessionHuddle = useCallback(() => {
    const channelId = sessionRef.current?.channelId;
    if (!channelId) return;
    void fetchActiveHuddle(workspaceId, channelId)
      .then((huddle) => {
        if (!huddle) return;
        updateSession((current) =>
          current &&
          uuidEq(current.channelId, channelId) &&
          (current.huddle === null || uuidEq(current.huddle.id, huddle.id))
            ? { ...current, huddle }
            : current
        );
      })
      .catch(() => undefined);
  }, [updateSession, workspaceId]);

  useEffect(() => {
    if (!realtime || !sessionChannelId) return;
    return realtime.subscribeHuddle(workspaceId, sessionChannelId, {
      onLifecycle: (frame) => {
        if (!uuidEq(frame.payload.channel_id, sessionChannelId)) return;
        if (frame.type !== "huddle_ended") {
          refreshSessionHuddle();
          return;
        }
        // Also invalidates a start/join attempt that has not assigned joinedRef
        // yet. Its eventual join response is rolled back instead of connecting
        // audio to a room the channel already declared ended.
        const endedJoined = uuidEq(
          joinedRef.current?.huddleId,
          frame.payload.huddle_id
        );
        const endedJoinAttempt = uuidEq(
          joinAttemptRef.current?.huddleId,
          frame.payload.huddle_id
        );
        if (!endedJoined && !endedJoinAttempt) return;
        activationRef.current += 1;
        if (endedJoined) {
          joinedRef.current = null;
          updateSession(() => null);
          void disconnectAudio();
          setNotice({
            channelId: sessionChannelId,
            key: "huddles.notice.endedAudioClosed",
          });
        } else {
          setNotice({
            channelId: sessionChannelId,
            key: "huddles.notice.endedJoinCancelled",
          });
        }
      },
      onResync: refreshSessionHuddle,
    });
  }, [
    disconnectAudio,
    realtime,
    refreshSessionHuddle,
    sessionChannelId,
    updateSession,
    workspaceId,
  ]);

  useEffect(() => {
    const onPageExit = () => {
      activationRef.current += 1;
      const joined = joinedRef.current;
      if (!joined) return;
      joinedRef.current = null;
      void disconnectAudio();
      leaveHuddleOnPageExit(workspaceId, joined.huddleId);
    };
    window.addEventListener("pagehide", onPageExit);
    window.addEventListener("beforeunload", onPageExit);
    return () => {
      window.removeEventListener("pagehide", onPageExit);
      window.removeEventListener("beforeunload", onPageExit);
    };
  }, [disconnectAudio, workspaceId]);

  // 셸이 내려가면(로그아웃 · 워크스페이스 바꿈) 통화도 끝난다. 채널을 옮기는 것은 여기에 닿지 않는다.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activationRef.current += 1;
      attemptRef.current += 1;
      void leaveCurrent(false);
    };
  }, [leaveCurrent]);

  const startOrJoin = useCallback(
    async (channelId: string, active: Huddle | null) => {
      if (busyRef.current) return;
      const current = joinedRef.current;
      if (current && uuidEq(current.channelId, channelId)) return;
      const attempt = ++attemptRef.current;
      updateBusy("start-or-join");
      setNotice(null);
      if (current) {
        // 한 번에 통화는 하나다: 다른 채널의 통화에서 먼저 나간다.
        activationRef.current += 1;
        await leaveCurrent(false);
      }
      const activation = activationRef.current;
      const deviceAtStart = readHuddleMicDeviceId() ?? "";
      updateSession(() => ({
        channelId,
        phase: "connecting",
        huddle: active,
        muted: false,
        listenOnly: false,
        microphoneDeviceId: deviceAtStart,
        microphoneGainPercent: 100,
      }));
      let joinedForRollback: JoinedSession | null = null;
      let connectedAudio: HuddleAudioSession | null = null;
      const stale = () =>
        !mountedRef.current || activationRef.current !== activation;
      try {
        const huddle = active ?? (await startHuddle(workspaceId, channelId));
        emit(channelId, { type: "huddle-updated", huddle });
        joinAttemptRef.current = { channelId, huddleId: huddle.id };

        // Start loading the optional SDK beside the join request. Both begin only
        // after a user action, and neither depends on the other's result.
        const runtimePromise = loadHuddleRuntime();
        const joinedPromise = joinHuddle(workspaceId, huddle.id);
        const [runtime, joined] = await Promise.all([
          runtimePromise,
          joinedPromise,
        ]);
        joinedForRollback = { channelId, huddleId: joined.huddle.id };
        if (stale()) {
          void leaveHuddle(workspaceId, joined.huddle.id);
          return;
        }
        // The only point where token expiry is the client's concern. After
        // connect, disconnects surface through onDisconnected instead.
        if (joined.expiresAtMs <= Date.now()) {
          throw new HuddleTokenExpiredBeforeConnectError(
            "huddle join token expired before connect"
          );
        }
        const markPhase = (phase: HuddleSessionPhase) =>
          updateSession((now) =>
            now && uuidEq(now.channelId, channelId) && now.phase !== "connecting"
              ? { ...now, phase }
              : now
          );
        connectedAudio = await runtime.connectHuddleAudio({
          livekitUrl: joined.livekitUrl,
          token: joined.token,
          microphoneDeviceId: readHuddleMicDeviceId(),
          microphoneGain01: 1,
          onReconnecting: () => markPhase("reconnecting"),
          onReconnected: () => markPhase("joined"),
          onDisconnected: () => {
            void leaveForReason(channelId, "connection");
          },
        });
        if (stale()) {
          await connectedAudio.disconnect();
          void leaveHuddle(workspaceId, joined.huddle.id);
          return;
        }
        audioRef.current = connectedAudio;
        joinedRef.current = joinedForRollback;
        updateSession(() => ({
          channelId,
          phase: "joined",
          huddle: joined.huddle,
          muted: !connectedAudio?.microphonePublished,
          listenOnly: !connectedAudio?.microphonePublished,
          microphoneDeviceId: readHuddleMicDeviceId() ?? "",
          microphoneGainPercent: 100,
        }));
        emit(channelId, { type: "huddle-updated", huddle: joined.huddle });
      } catch (error) {
        if (connectedAudio) await connectedAudio.disconnect();
        if (joinedForRollback) {
          try {
            const result = await leaveHuddle(
              workspaceId,
              joinedForRollback.huddleId
            );
            if (result.ended) {
              emit(channelId, {
                type: "huddle-ended",
                huddleId: joinedForRollback.huddleId,
              });
            } else {
              emit(channelId, { type: "huddle-updated", huddle: result.huddle });
            }
          } catch {
            emit(channelId, { type: "refresh" });
          }
        }
        const kind =
          error instanceof HuddleTokenExpiredBeforeConnectError
            ? "expired"
            : huddleErrorKind(error);
        if (kind === "unconfigured") emit(channelId, { type: "unconfigured" });
        if (!stale()) {
          updateSession(() => null);
          setNotice({ channelId, key: HUDDLE_ERROR_KEYS[kind] });
        }
      } finally {
        if (
          joinAttemptRef.current &&
          uuidEq(joinAttemptRef.current.channelId, channelId)
        ) {
          joinAttemptRef.current = null;
        }
        if (attemptRef.current === attempt) {
          updateBusy(null);
          // 차례를 잃은 참가(허들이 끝남 · 끊김)는 위에서 스스로 돌려놓고 빠져나온다. 줄의 「연결 중」도 함께 걷는다.
          if (sessionRef.current?.phase === "connecting") updateSession(() => null);
        }
      }
    },
    [emit, leaveCurrent, leaveForReason, updateBusy, updateSession, workspaceId]
  );

  const cancel = useCallback(() => {
    if (sessionRef.current?.phase !== "connecting") return;
    // 진행 중인 참가는 자기 차례가 지났음을 보고(activation) 붙은 것을 스스로 돌려놓는다.
    activationRef.current += 1;
    attemptRef.current += 1;
    updateSession(() => null);
    updateBusy(null);
  }, [updateBusy, updateSession]);

  const leave = useCallback(async () => {
    if (busyRef.current) return;
    updateBusy("leave");
    setNotice(null);
    await leaveCurrent(true);
    updateBusy(null);
  }, [leaveCurrent, updateBusy]);

  const toggleMicrophone = useCallback(async () => {
    const now = sessionRef.current;
    if (busyRef.current || !audioRef.current || !now) return;
    updateBusy("microphone");
    setNotice(null);
    const target = !now.muted;
    try {
      await audioRef.current.setMicrophoneMuted(target);
      updateSession((current) =>
        current ? { ...current, muted: target, listenOnly: false } : current
      );
    } catch (error) {
      if (mountedRef.current) {
        setNotice({
          channelId: now.channelId,
          // 듣기만 하던 통화에서 다시 켜지 못한 것은 「참가하지 못했다」가 아니다: 통화는 그대로 이어진다.
          key: now.listenOnly
            ? "huddles.notice.microphoneBlocked"
            : HUDDLE_ERROR_KEYS[huddleErrorKind(error, "microphone")],
        });
      }
    } finally {
      updateBusy(null);
    }
  }, [updateBusy, updateSession]);

  const setMicrophoneDevice = useCallback(
    async (deviceId: string) => {
      const now = sessionRef.current;
      if (busyRef.current || !audioRef.current || !now) return;
      const previousId = now.microphoneDeviceId;
      const setDevice = (id: string) =>
        updateSession((current) =>
          current ? { ...current, microphoneDeviceId: id } : current
        );
      updateBusy("device");
      setNotice(null);
      setDevice(deviceId);
      try {
        const result = await audioRef.current.setMicrophoneDeviceId(deviceId);
        if (result.applied) {
          writeHuddleMicDeviceId(deviceId === "" ? null : deviceId);
          setDevice(deviceId);
          return;
        }
        const actual = result.deviceId.trim();
        const normalized =
          actual === "" || actual === "default" ? "" : actual;
        setDevice(normalized);
        writeHuddleMicDeviceId(normalized === "" ? null : normalized);
      } catch (error) {
        setDevice(previousId);
        if (mountedRef.current) {
          setNotice({
            channelId: now.channelId,
            key: HUDDLE_ERROR_KEYS[huddleErrorKind(error, "microphone")],
          });
        }
      } finally {
        updateBusy(null);
      }
    },
    [updateBusy, updateSession]
  );

  const setMicrophoneGain = useCallback(
    (gainPercent: number) => {
      const next = clampGainPercent(gainPercent);
      updateSession((current) =>
        current ? { ...current, microphoneGainPercent: next } : current
      );
      audioRef.current?.setMicrophoneGain(gainPercentTo01(next));
    },
    [updateSession]
  );

  const value = useMemo<HuddleSessionValue>(
    () => ({
      session,
      busy,
      notice,
      startOrJoin,
      cancel,
      leave,
      toggleMicrophone,
      setMicrophoneDevice,
      setMicrophoneGain,
      subscribeProjection,
    }),
    [
      session,
      busy,
      notice,
      startOrJoin,
      cancel,
      leave,
      toggleMicrophone,
      setMicrophoneDevice,
      setMicrophoneGain,
      subscribeProjection,
    ]
  );

  return (
    <HuddleSessionContext.Provider value={value}>
      {children}
    </HuddleSessionContext.Provider>
  );
}
