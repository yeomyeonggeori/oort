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
  ApiError,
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
  huddleRetryDelaySeconds,
  type HuddleErrorKind,
} from "@momo/core/features/huddles/huddleModel";
import { fetchWithDeadline } from "@momo/core/lib/http";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import type { PlainMessageKey } from "@momo/core/i18n";
import { SessionProvider, useOptionalSession, type SignOutOptions } from "@/app/session";
import type { RealtimeHandle } from "@/lib/realtime";
import type { HuddleAudioSession } from "./huddleRuntime";
import { voiceMic } from "@/features/dictation/voice";
import { loadHuddleRuntime } from "./huddleRuntimeLoader";
import {
  readHuddleMicDeviceId,
  writeHuddleMicDeviceId,
} from "./micDeviceStore";
import { clampGainPercent, gainPercentTo01 } from "./micGain";
import { createHuddleLiveStore, type HuddleLiveStore } from "./huddlePeers";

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
  /** 소리 나갈 곳. 빈 문자열이 시스템 기본이다(기억하지 않는다: 이 통화 동안만). */
  speakerDeviceId: string;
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
  /** 소리 나갈 곳을 바꾼다. 지원하지 않는 환경 · 실패는 안내 한 줄로 말하고 이전 장치가 남는다. */
  setSpeakerDevice: (deviceId: string) => Promise<void>;
  /**
   * 통화 서버가 알리는 말하는 사람 · 마이크 상태(#2765). 초 단위로 바뀌어 이 값 객체에는 싣지 않는다: 필요한 판만
   * `useSyncExternalStore`로 구독한다(통화가 없으면 늘 빈 목록).
   */
  live: HuddleLiveStore;
  /** 내 마이크 소리 크기 0-1(없으면 0). 「내 소리」 띠가 프레임마다 읽는다. */
  readInputLevel: () => number;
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

/** 서버 참가는 끝났고 소리는 아직 붙는 중(마이크 허용 대기 등)인 참가. `abort`가 그 방을 닫는다. */
interface PendingJoin extends JoinedSession {
  abort: AbortController;
}

type LeaveOutcome = "confirmed" | "ended" | "unconfirmed";

/**
 * 서버가 「그 허들에 너는 없다」고 답한 나가기(끝난 허들 · 이미 나감 · 채널에서 빠짐)는 확인된 퇴장이다. 응답이 없거나
 * 서버 오류이면 확인되지 않은 것이다.
 */
function leaveAnsweredAbsent(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 403 || error.status === 404 || error.status === 409)
  );
}

/** 로그아웃의 나가기는 서버 폐기가 기다린다: 짧게 묶는다(폰 기기 등록 해제와 같은 값). */
const SIGN_OUT_LEAVE_TIMEOUT_MS = 4_000;
const MAX_LEAVE_RETRIES = 3;

/**
 * 로그아웃이 로컬 인증을 지운 뒤에도 떠나는 세션의 토큰과 그 서버로 나간다(코어 `logout({ beforeRevoke })`의 창).
 * 저장소를 읽는 `leaveHuddle`은 이때 토큰이 없어 거절된다.
 */
async function leaveWithLeavingToken(
  workspaceId: string,
  huddleId: string,
  accessToken: string,
  base: string
): Promise<void> {
  try {
    await fetchWithDeadline(
      `${base}/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/huddles/${encodeURIComponent(huddleId)}/leave`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: "{}",
      },
      SIGN_OUT_LEAVE_TIMEOUT_MS
    );
  } catch {
    // 최선의 시도: 로그아웃은 어떤 경우에도 끝나야 한다. 남은 참가는 서버의 주기 정리가 걷는다.
  }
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
  const liveStore = useMemo(() => createHuddleLiveStore(), []);
  const activationRef = useRef(0);
  const attemptRef = useRef(0);
  const pageExitRef = useRef(0);
  const joinAttemptRef = useRef<JoinedSession | null>(null);
  const joinedRef = useRef<JoinedSession | null>(null);
  // 서버 참가 직후부터 소리가 붙기 전까지의 참가. 취소 · 페이지 떠남 · 로그아웃이 이것을 가져가 나가기를 보낸다.
  const pendingJoinRef = useRef<PendingJoin | null>(null);
  // 연결 중 취소의 나가기가 끝나야 다음 참가를 보낼 수 있다.
  const cancelledLeaveRef = useRef<Promise<string | null> | null>(null);
  // 나가기가 서버에 확인되지 않은 참가. 소리는 이미 끊었고, 다음 참가 · 나가기 · 페이지 떠남 · 로그아웃이 먼저 다시 정리한다.
  const strandedRef = useRef<JoinedSession | null>(null);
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
      // 통화가 없으면 말하는 사람 · 마이크 상태도 없다: 다음 통화가 앞 통화의 표시를 물려받지 않는다.
      if (sessionRef.current === null) liveStore.clear();
      if (mountedRef.current) setSession(sessionRef.current);
    },
    [liveStore]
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

  const takePendingJoin = useCallback((): PendingJoin | null => {
    const pending = pendingJoinRef.current;
    pendingJoinRef.current = null;
    pending?.abort.abort();
    return pending;
  }, []);

  const leaveWithRetry = useCallback(
    async (huddleId: string) => {
      const sentAs = sessionStamp();
      const pageExit = pageExitRef.current;
      for (let retries = 0; ; retries += 1) {
        try {
          return await leaveHuddle(workspaceId, huddleId);
        } catch (error) {
          const delay = huddleRetryDelaySeconds(error);
          if (delay === undefined || retries === MAX_LEAVE_RETRIES) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, delay * 1_000));
          if (pageExitRef.current !== pageExit || !isCurrentSession(sentAs)) {
            throw error;
          }
        }
      }
    },
    [workspaceId]
  );

  /** 서버에서 나간다. 허들까지 끝났다면 다음 참가가 예전 투영을 쓰지 않게 알린다. */
  const leaveOnServer = useCallback(
    async (joined: JoinedSession): Promise<LeaveOutcome> => {
      try {
        const result = await leaveWithRetry(joined.huddleId);
        if (result.ended) {
          emit(joined.channelId, { type: "huddle-ended", huddleId: joined.huddleId });
          return "ended";
        }
        emit(joined.channelId, { type: "huddle-updated", huddle: result.huddle });
        return "confirmed";
      } catch (error) {
        return leaveAnsweredAbsent(error) ? "confirmed" : "unconfirmed";
      }
    },
    [emit, leaveWithRetry]
  );

  /**
   * 지금 통화(와 앞서 확인되지 않은 퇴장)에서 나간다. 소리는 바로 끊고, 서버가 퇴장을 확인하지 않은 참가는 번호를 버리지 않고
   * `strandedRef`에 남긴다. 모두 확인됐으면 참이다.
   */
  const leaveCurrent = useCallback(
    async (reportError: boolean): Promise<boolean> => {
      const activation = activationRef.current;
      const pageExit = pageExitRef.current;
      const joined = joinedRef.current;
      const stranded = strandedRef.current;
      joinedRef.current = null;
      strandedRef.current = null;
      updateSession(() => null);
      const sentAs = sessionStamp();
      await disconnectAudio();
      const targets = [stranded, joined].filter(
        (target): target is JoinedSession => target !== null
      );
      let confirmed = true;
      for (const target of targets) {
        if (!isCurrentSession(sentAs)) return false;
        const outcome = await leaveOnServer(target);
        if (!isCurrentSession(sentAs) || pageExitRef.current !== pageExit) {
          return false;
        }
        if (outcome !== "unconfirmed") continue;
        confirmed = false;
        strandedRef.current = target;
        if (
          reportError &&
          mountedRef.current &&
          activationRef.current === activation
        ) {
          setNotice({
            channelId: target.channelId,
            key: "huddles.notice.leaveUnconfirmed",
          });
          emit(target.channelId, { type: "refresh" });
        }
      }
      return confirmed;
    },
    [disconnectAudio, emit, leaveOnServer, updateSession]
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
    // 재조회가 답하는 것은 지금 쥔 참가에 대해서여야 한다: 요청할 때의 번호를 잡아 두고 응답과 견준다.
    const held =
      joinedRef.current && uuidEq(joinedRef.current.channelId, channelId)
        ? joinedRef.current
        : null;
    void fetchActiveHuddle(workspaceId, channelId)
      .then((huddle) => {
        if (
          held &&
          joinedRef.current === held &&
          (!huddle || !uuidEq(huddle.id, held.huddleId))
        ) {
          // 끊긴 사이 서버가 그 허들을 끝냈다(또는 다른 허들로 바뀌었다): 다시 붙은 방이 「참가 중」으로 남지 않게 방과 줄을 함께 닫는다.
          activationRef.current += 1;
          joinedRef.current = null;
          updateSession(() => null);
          void disconnectAudio();
          if (mountedRef.current) {
            setNotice({ channelId, key: "huddles.notice.endedAudioClosed" });
          }
          return;
        }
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
  }, [disconnectAudio, updateSession, workspaceId]);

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
        // 서버 참가를 마치고 소리가 붙는 중이었다면 그 방도 지금 닫는다(끝난 허들이라 나가기는 필요 없다).
        if (uuidEq(pendingJoinRef.current?.huddleId, frame.payload.huddle_id)) {
          takePendingJoin();
        }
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
    takePendingJoin,
    updateSession,
    workspaceId,
  ]);

  useEffect(() => {
    const onPageExit = () => {
      pageExitRef.current += 1;
      activationRef.current += 1;
      // 소리가 붙은 참가 · 붙는 중인 참가(마이크 허용 대기) · 확인되지 않은 퇴장 모두 떠나는 페이지에서 나가기를 보낸다.
      const targets = [
        joinedRef.current,
        takePendingJoin(),
        strandedRef.current,
      ].filter((target): target is JoinedSession => target !== null);
      joinedRef.current = null;
      strandedRef.current = null;
      if (targets.length === 0) return;
      void disconnectAudio();
      for (const target of targets) {
        // keepalive는 페이지가 내려가도 이 한 요청을 보내지만, 타이머는 보장하지 않는다.
        leaveHuddleOnPageExit(workspaceId, target.huddleId);
      }
    };
    window.addEventListener("pagehide", onPageExit);
    window.addEventListener("beforeunload", onPageExit);
    return () => {
      window.removeEventListener("pagehide", onPageExit);
      window.removeEventListener("beforeunload", onPageExit);
    };
  }, [disconnectAudio, takePendingJoin, workspaceId]);

  // 셸이 내려가면(로그아웃 · 워크스페이스 바꿈) 통화도 끝난다. 채널을 옮기는 것은 여기에 닿지 않는다.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activationRef.current += 1;
      attemptRef.current += 1;
      const pending = takePendingJoin();
      if (pending) void leaveOnServer(pending);
      void leaveCurrent(false);
    };
  }, [leaveCurrent, leaveOnServer, takePendingJoin]);

  const startOrJoin = useCallback(
    async (channelId: string, active: Huddle | null) => {
      if (busyRef.current) return;
      const current = joinedRef.current;
      if (current && uuidEq(current.channelId, channelId)) return;
      const attempt = ++attemptRef.current;
      updateBusy("start-or-join");
      setNotice(null);
      if (cancelledLeaveRef.current) {
        const activation = activationRef.current;
        const sentAs = sessionStamp();
        const endedHuddleId = await cancelledLeaveRef.current;
        if (attemptRef.current !== attempt) return;
        if (activationRef.current !== activation || !isCurrentSession(sentAs)) {
          updateBusy(null);
          return;
        }
        if (endedHuddleId && uuidEq(active?.id, endedHuddleId)) active = null;
      }
      if (current || strandedRef.current) {
        // 한 번에 통화는 하나다: 다른 채널의 통화(와 확인되지 않은 퇴장)에서 먼저 나간다. 서버가 퇴장을 확인하지 않으면
        // 두 허들에 참가자로 보이게 되므로 다음 참가를 시작하지 않고 그 자리에서 말한다.
        const leavingActivation = ++activationRef.current;
        const confirmed = await leaveCurrent(false);
        if (attemptRef.current !== attempt) return;
        if (activationRef.current !== leavingActivation) {
          updateBusy(null);
          return;
        }
        if (!confirmed) {
          if (mountedRef.current) {
            setNotice({ channelId, key: "huddles.notice.leaveUnconfirmed" });
          }
          updateBusy(null);
          return;
        }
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
        speakerDeviceId: "",
      }));
      let joinedForRollback: JoinedSession | null = null;
      let pending: PendingJoin | null = null;
      let connectedAudio: HuddleAudioSession | null = null;
      // 서버 참가를 아직 이 시도가 쥐고 있는가. 취소 · 페이지 떠남 · 로그아웃 · 허들 끝남이 가져갔으면 나가기도 그쪽이 맡았다.
      const releasePending = (): boolean => {
        if (!pending || pendingJoinRef.current !== pending) return false;
        pendingJoinRef.current = null;
        return true;
      };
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
          // 마이크는 하나다(#8098): 말로 쓰던 것이 마이크를 놓은 뒤에 통화가 켠다.
          voiceMic.quiet(),
        ]);
        joinedForRollback = { channelId, huddleId: joined.huddle.id };
        if (stale()) {
          void leaveHuddle(workspaceId, joined.huddle.id);
          return;
        }
        // 서버에는 이제 참가자다: 소리가 붙기 전이라도 이 번호를 쥐어 둔다(차례를 잃은 시도는 남의 번호를 덮지 않는다).
        pending = { ...joinedForRollback, abort: new AbortController() };
        pendingJoinRef.current = pending;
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
          // 차례를 잃은 연결(취소 · 끊김 · 나가기 · 허들 끝남)이 늦게 알리는 표시는 새 통화에 닿지 않는다.
          onPeersChanged: (peers) => {
            if (!stale() && sessionRef.current !== null) liveStore.set(peers);
          },
          onDisconnected: () => {
            void leaveForReason(channelId, "connection");
          },
          signal: pending.abort.signal,
        });
        if (stale()) {
          await connectedAudio.disconnect();
          if (releasePending()) void leaveHuddle(workspaceId, joined.huddle.id);
          return;
        }
        releasePending();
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
          speakerDeviceId: "",
        }));
        emit(channelId, { type: "huddle-updated", huddle: joined.huddle });
      } catch (error) {
        if (connectedAudio) await connectedAudio.disconnect();
        if (joinedForRollback && releasePending()) {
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
    [
      emit,
      leaveCurrent,
      leaveForReason,
      liveStore,
      updateBusy,
      updateSession,
      workspaceId,
    ]
  );

  const cancel = useCallback(() => {
    if (sessionRef.current?.phase !== "connecting") return;
    // 진행 중인 참가는 자기 차례가 지났음을 보고(activation) 붙은 것을 스스로 돌려놓는다.
    activationRef.current += 1;
    attemptRef.current += 1;
    updateSession(() => null);
    updateBusy(null);
    // 서버 참가를 마치고 마이크 허용을 기다리는 중이면 그 방을 지금 닫고 나가기도 지금 보낸다.
    const pending = takePendingJoin();
    if (pending) {
      const sentAs = sessionStamp();
      const pageExit = pageExitRef.current;
      cancelledLeaveRef.current = leaveOnServer(pending).then((outcome) => {
        cancelledLeaveRef.current = null;
        if (
          outcome === "unconfirmed" &&
          !strandedRef.current &&
          isCurrentSession(sentAs) &&
          pageExitRef.current === pageExit
        ) {
          strandedRef.current = pending;
        }
        return outcome === "ended" ? pending.huddleId : null;
      });
    }
  }, [leaveOnServer, takePendingJoin, updateBusy, updateSession]);

  const leave = useCallback(async () => {
    if (busyRef.current) return;
    activationRef.current += 1;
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

  const setSpeakerDevice = useCallback(
    async (deviceId: string) => {
      const now = sessionRef.current;
      const audio = audioRef.current;
      if (busyRef.current || !audio?.setSpeakerDeviceId || !now) return;
      updateBusy("device");
      setNotice(null);
      try {
        const result = await audio.setSpeakerDeviceId(deviceId);
        if (!result.applied) {
          if (
            mountedRef.current &&
            sessionRef.current &&
            uuidEq(sessionRef.current.channelId, now.channelId)
          ) {
            setNotice({
              channelId: now.channelId,
              key: "huddles.notice.speakerFailed",
            });
          }
          return;
        }
        updateSession((current) =>
          current && uuidEq(current.channelId, now.channelId)
            ? { ...current, speakerDeviceId: deviceId }
            : current
        );
      } catch {
        if (mountedRef.current) {
          setNotice({
            channelId: now.channelId,
            key: "huddles.notice.speakerFailed",
          });
        }
      } finally {
        updateBusy(null);
      }
    },
    [updateBusy, updateSession]
  );

  const readInputLevel = useCallback(
    () => audioRef.current?.readInputLevel?.() ?? 0,
    []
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

  // 로그아웃 · 다른 워크스페이스의 로그인 화면으로 넘어감: 코어 `logout()`은 로컬 인증을 먼저 지우므로, 셸이 내려갈 때의
  // 나가기는 토큰이 없어 거절된다. 그래서 로그아웃을 부르는 그 순간 참가를 가져와 소리와 줄을 닫고, 서버 폐기 직전의
  // `beforeRevoke` 창에서 떠나는 토큰과 그 서버로 나간다.
  const outerSession = useOptionalSession();
  const outerLogout = outerSession?.logout;
  const logoutLeavingHuddle = useCallback(
    (options?: SignOutOptions) => {
      activationRef.current += 1;
      attemptRef.current += 1;
      const targets = [
        joinedRef.current,
        takePendingJoin(),
        strandedRef.current,
      ].filter((target): target is JoinedSession => target !== null);
      joinedRef.current = null;
      strandedRef.current = null;
      updateSession(() => null);
      updateBusy(null);
      void disconnectAudio();
      const outerBeforeRevoke = options?.beforeRevoke;
      outerLogout?.({
        beforeRevoke: async (accessToken, base) => {
          await Promise.all(
            targets.map((target) =>
              leaveWithLeavingToken(workspaceId, target.huddleId, accessToken, base)
            )
          );
          if (outerBeforeRevoke) await outerBeforeRevoke(accessToken, base);
        },
      });
    },
    [disconnectAudio, outerLogout, takePendingJoin, updateBusy, updateSession, workspaceId]
  );
  const sessionWithHuddleLogout = useMemo(
    () =>
      outerSession ? { ...outerSession, logout: logoutLeavingHuddle } : null,
    [logoutLeavingHuddle, outerSession]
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
      setSpeakerDevice,
      live: liveStore,
      readInputLevel,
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
      setSpeakerDevice,
      liveStore,
      readInputLevel,
      subscribeProjection,
    ]
  );

  return (
    <HuddleSessionContext.Provider value={value}>
      <SessionProvider value={sessionWithHuddleLogout}>{children}</SessionProvider>
    </HuddleSessionContext.Provider>
  );
}
