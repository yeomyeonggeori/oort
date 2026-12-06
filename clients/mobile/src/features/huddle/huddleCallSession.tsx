import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  fetchActiveHuddle,
  joinHuddle,
  leaveHuddle,
  startHuddle,
  uuidEq,
  ApiError,
  type Huddle,
  type JoinedHuddle,
  type LeftHuddle,
} from '@momo/core/lib/api';
import {huddleRetryDelaySeconds} from '@momo/core/features/huddles/huddleModel';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {
  RECONNECT_WINDOW_MS,
  type AudioRoute,
  type CallPhase,
  type CallView,
  type HuddlePeerState,
} from './callModel';
import {
  callErrorKind,
  TOKEN_EXPIRED_ERROR_NAME,
  type CallErrorKind,
  type HuddleAudioSession,
  type HuddleCallRuntime,
} from './callRuntime';

// =============================================================================
// 폰 허들 한 통화의 수명은 앱 틀이 진다 (#2768, ADR-0122 증보 D-H3 · D-H8).
//
// 웹 `huddleSession.tsx`(#2764)의 구조를 그대로 옮긴 것이다 — 통화(통화 서버 연결 · 서버 참가)는 셸에 하나뿐인 이 공급자가 쥐고,
// 대화 화면은 「이 채널에 서 있는 허들」(REST 투영)만 읽는다. 대화를 옮겨도 화면을 접어도 앱이 뒤로 가도 통화는 남고, 끝내는 길은
// 나가기 · 허들 종료 · 15초 안에 못 돌아온 끊김 · 공급자 해제(로그아웃 · 워크스페이스 바꿈)뿐이다. 한 번에 통화는 하나다.
//
// 폰이 웹과 다른 세 가지:
//   · 떠나는 페이지가 없다(`pagehide` 길 없음). 앱이 뒤로 가는 것은 떠나는 것이 아니다 — 소리는 백그라운드에서 이어진다(2단계).
//   · 끊김에 **15초**를 준다. 웹은 끊기면 바로 닫지만, 폰은 터널 · 엘리베이터가 흔해서 통화 부품이 다시 붙이는 동안(`reconnecting`)을
//     기다리고, 15초가 지나면(또는 부품이 포기하면) `lost`로 간다. `lost`의 통화는 소리와 서버 참가를 이미 걷었고, 띠가 「다시 참가」를 준다.
//   · 런타임이 없으면(`runtime === null`, 1단계의 실제 앱) `available`이 거짓이고 화면은 아무것도 그리지 않는다.
// =============================================================================

export type HuddleBusyAction = 'start-or-join' | 'leave' | 'microphone' | null;

export interface HuddleCallApi {
  fetchActiveHuddle: (workspaceId: string, channelId: string) => Promise<Huddle | null>;
  startHuddle: (workspaceId: string, channelId: string) => Promise<Huddle>;
  joinHuddle: (workspaceId: string, huddleId: string) => Promise<JoinedHuddle>;
  leaveHuddle: (workspaceId: string, huddleId: string) => Promise<LeftHuddle>;
}

export const CORE_HUDDLE_API: HuddleCallApi = {
  fetchActiveHuddle,
  startHuddle,
  joinHuddle,
  leaveHuddle,
};

/** 공급자가 채널 투영에 알리는 일. 그 채널을 보고 있는 `useChannelHuddle`이 자기 투영에 반영한다. */
export type HuddleProjectionEvent =
  | {type: 'huddle-updated'; huddle: Huddle}
  | {type: 'huddle-ended'; huddleId: string}
  | {type: 'unconfigured'}
  | {type: 'refresh'};

export interface HuddleNotice {
  channelId: string;
  key: PlainMessageKey;
}

export interface HuddleCallValue {
  workspaceId: string;
  /** 이 공급자가 쓰는 REST. 대화의 투영 읽기(`useChannelHuddle`)도 같은 길로 읽는다. */
  api: HuddleCallApi;
  /** 통화 · 띠 · 알림이 채널 이름을 말할 때 읽는 길(채널 목록에서). 모르는 채널은 빈 글. */
  channelTitle: (channelId: string) => string;
  /** 이 앱 판이 통화에 연결할 수 있는가(런타임이 꽂혀 있는가). 거짓이면 단추 · 띠 · 참가 단추가 하나도 서지 않는다. */
  available: boolean;
  call: CallView | null;
  busy: HuddleBusyAction;
  notice: HuddleNotice | null;
  /** 통화 화면이 올라와 있는가(띠 · 칩이 열고, 접기 · 밀기 · 나가기가 닫는다). */
  callOpen: boolean;
  setCallOpen: (open: boolean) => void;
  /** 알림 줄을 걷는다(사람이 지나쳤거나 시간이 지났다). */
  dismissNotice: () => void;
  startOrJoin: (channelId: string, active: Huddle | null) => Promise<void>;
  /** 끊겨 「다시 참가」를 기다리는 통화를 같은 채널로 다시 잇는다. */
  rejoin: () => Promise<void>;
  /** 연결 중인 참가를 그만둔다. 붙기 전이라 소리는 없었고 서버 참가는 돌려놓는다. */
  cancel: () => void;
  leave: () => Promise<void>;
  toggleMicrophone: () => Promise<void>;
  selectRoute: (route: AudioRoute) => Promise<void>;
  /** 내 마이크 소리의 크기 0~1(없으면 0). 통화 화면의 「내 소리」 띠가 자기 박자로 읽는다. */
  readInputLevel: () => number;
  subscribeProjection: (
    channelId: string,
    listener: (event: HuddleProjectionEvent) => void
  ) => () => void;
  peers: HuddlePeersStore;
}

export interface HuddlePeersStore {
  getSnapshot: () => readonly HuddlePeerState[];
  subscribe: (listener: () => void) => () => void;
}

const HuddleCallContext = createContext<HuddleCallValue | null>(null);

/** 공급자 밖(셸 없이 그린 화면 시험 등)에서는 `null`이다 — 그때 화면은 허들에 관해 아무것도 그리지 않는다. */
export function useOptionalHuddleCall(): HuddleCallValue | null {
  return useContext(HuddleCallContext);
}

export function useHuddleCall(): HuddleCallValue {
  const value = useContext(HuddleCallContext);
  if (value === null) {
    throw new Error('useHuddleCall must be used inside <HuddleCallProvider>');
  }
  return value;
}

/** 말하는 사람은 초 단위로 바뀌어 공급자의 값에 넣지 않는다: 넣으면 말할 때마다 띠 · 머리가 모두 다시 그려진다. */
const NO_PEERS: readonly HuddlePeerState[] = [];

export function useHuddlePeers(): readonly HuddlePeerState[] {
  const call = useOptionalHuddleCall();
  const subscribe = useCallback(
    (listener: () => void) => call?.peers.subscribe(listener) ?? (() => undefined),
    [call]
  );
  return useSyncExternalStore(
    subscribe,
    () => call?.peers.getSnapshot() ?? NO_PEERS,
    () => NO_PEERS
  );
}

interface JoinedSession {
  channelId: string;
  huddleId: string;
}

interface PendingJoin extends JoinedSession {
  abort: AbortController;
}

type LeaveOutcome = 'confirmed' | 'ended' | 'unconfirmed';

function leaveAnsweredAbsent(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 403 || error.status === 404 || error.status === 409)
  );
}

const MAX_LEAVE_RETRIES = 3;

class TokenExpiredBeforeConnectError extends Error {
  override name = TOKEN_EXPIRED_ERROR_NAME;
}

const FULL_NOTICE_KEY = 'mobile.huddleNotice.full' satisfies PlainMessageKey;
const MICROPHONE_BLOCKED_KEY = 'mobile.huddleNotice.microphoneBlocked' satisfies PlainMessageKey;

/** 오류 종류가 말하는 사전 키(없는 기능 · 권한 · 정원은 웹과 같은 말, 폰의 말이 따로 필요한 둘은 `mobile.huddleNotice.*`). */
export function noticeKeyFor(kind: CallErrorKind): PlainMessageKey | null {
  switch (kind) {
    case 'unconfigured':
      return 'huddles.error.unconfigured';
    case 'retry-later':
      return 'cliLogin.consent.retryLater';
    case 'membership':
      return 'huddles.error.membership';
    case 'full':
      return FULL_NOTICE_KEY;
    case 'expired':
      return 'huddles.error.expired';
    case 'connection':
      return 'huddles.error.connection';
    case 'microphone':
      return MICROPHONE_BLOCKED_KEY;
    case 'aborted':
      return null;
    case 'unknown':
      return 'huddles.error.unknown';
  }
}

export function HuddleCallProvider({
  workspaceId,
  runtime,
  api = CORE_HUDDLE_API,
  channelTitle = NO_TITLE,
  children,
}: {
  workspaceId: string;
  channelTitle?: (channelId: string) => string;
  /** `null` = 「아직 연결되지 않음」(1단계의 실제 앱). */
  runtime: HuddleCallRuntime | null;
  api?: HuddleCallApi;
  children?: ReactNode;
}) {
  const [call, setCall] = useState<CallView | null>(null);
  const [busy, setBusy] = useState<HuddleBusyAction>(null);
  const [notice, setNotice] = useState<HuddleNotice | null>(null);
  const [callOpen, setCallOpenState] = useState(false);
  const activationRef = useRef(0);
  const attemptRef = useRef(0);
  const joinAttemptRef = useRef<JoinedSession | null>(null);
  const joinedRef = useRef<JoinedSession | null>(null);
  const pendingJoinRef = useRef<PendingJoin | null>(null);
  const cancelledLeaveRef = useRef<Promise<string | null> | null>(null);
  const strandedRef = useRef<JoinedSession | null>(null);
  const audioRef = useRef<HuddleAudioSession | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef<HuddleBusyAction>(null);
  const callRef = useRef<CallView | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listenersRef = useRef(new Map<string, Set<(event: HuddleProjectionEvent) => void>>());
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;

  const peersStore = useRef<{
    store: HuddlePeersStore;
    set: (peers: readonly HuddlePeerState[]) => void;
  } | null>(null);
  if (peersStore.current === null) {
    let peers: readonly HuddlePeerState[] = NO_PEERS;
    const listeners = new Set<() => void>();
    peersStore.current = {
      store: {
        getSnapshot: () => peers,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
      set(next) {
        peers = next;
        for (const listener of [...listeners]) listener();
      },
    };
  }

  const updateBusy = useCallback((next: HuddleBusyAction) => {
    busyRef.current = next;
    if (mountedRef.current) setBusy(next);
  }, []);
  const updateCall = useCallback(
    (next: (current: CallView | null) => CallView | null) => {
      callRef.current = next(callRef.current);
      if (callRef.current === null) {
        // 통화가 없으면 화면도 접혀 있다 — 다음 통화가 열린 채로 시작하지 않는다.
        peersStore.current?.set(NO_PEERS);
        if (mountedRef.current) setCallOpenState(false);
      } else if (callRef.current.phase !== 'joined' && callRef.current.phase !== 'reconnecting') {
        // 통화 화면은 joined · reconnecting에서만 그려진다 — lost · connecting으로 가면 열림을 내려 띠(다시 참가 · 취소)가 서게 한다.
        if (mountedRef.current) setCallOpenState(false);
      }
      if (mountedRef.current) setCall(callRef.current);
    },
    []
  );

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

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
      for (let retries = 0; ; retries += 1) {
        try {
          return await api.leaveHuddle(workspaceId, huddleId);
        } catch (error) {
          const delay = huddleRetryDelaySeconds(error);
          if (delay === undefined || retries === MAX_LEAVE_RETRIES) throw error;
          await new Promise<void>(resolve => setTimeout(resolve, delay * 1_000));
          if (!mountedRef.current) throw error;
        }
      }
    },
    [api, workspaceId]
  );

  const leaveOnServer = useCallback(
    async (joined: JoinedSession): Promise<LeaveOutcome> => {
      try {
        const result = await leaveWithRetry(joined.huddleId);
        if (result.ended) {
          emit(joined.channelId, {type: 'huddle-ended', huddleId: joined.huddleId});
          return 'ended';
        }
        emit(joined.channelId, {type: 'huddle-updated', huddle: result.huddle});
        return 'confirmed';
      } catch (error) {
        return leaveAnsweredAbsent(error) ? 'confirmed' : 'unconfirmed';
      }
    },
    [emit, leaveWithRetry]
  );

  /**
   * 지금 통화(와 앞서 확인되지 않은 퇴장)에서 나간다. 소리는 바로 끊고, 서버가 퇴장을 확인하지 않은 참가는 `strandedRef`에 남긴다.
   * `keepView`는 끊김(`lost`)이 「다시 참가」를 위해 통화 한 건을 화면에 남길 때다.
   */
  const leaveCurrent = useCallback(
    async (reportError: boolean, keepView: boolean = false): Promise<boolean> => {
      const activation = activationRef.current;
      const joined = joinedRef.current;
      const stranded = strandedRef.current;
      joinedRef.current = null;
      strandedRef.current = null;
      clearReconnectTimer();
      if (keepView) {
        updateCall(current => (current === null ? null : {...current, phase: 'lost'}));
        peersStore.current?.set(NO_PEERS);
      } else {
        updateCall(() => null);
      }
      await disconnectAudio();
      const targets = [stranded, joined].filter(
        (target): target is JoinedSession => target !== null
      );
      let confirmed = true;
      for (const target of targets) {
        const outcome = await leaveOnServer(target);
        if (outcome !== 'unconfirmed') continue;
        confirmed = false;
        strandedRef.current = target;
        if (reportError && mountedRef.current && activationRef.current === activation) {
          setNotice({channelId: target.channelId, key: 'huddles.notice.leaveUnconfirmed'});
          emit(target.channelId, {type: 'refresh'});
        }
      }
      return confirmed;
    },
    [clearReconnectTimer, disconnectAudio, emit, leaveOnServer, updateCall]
  );

  /** 끊김(`lost`): 소리와 서버 참가를 걷고 통화 한 건을 화면에 남겨 「다시 참가」를 준다. */
  const loseCall = useCallback(
    (channelId: string) => {
      const now = callRef.current;
      if (now === null || !uuidEq(now.channelId, channelId) || now.phase === 'lost') return;
      activationRef.current += 1;
      void leaveCurrent(false, true);
    },
    [leaveCurrent]
  );

  // 들어간 채널의 허들이 끝난 사실을 쥐고 있는 쪽은 `useChannelHuddle`의 투영이다. 다른 채널에서 통화하는 동안 허들이 끝나면
  // (마지막 사람이 나갔거나 서버가 닫았다) 그 재조회가 `huddle-ended`를 이 공급자에게도 알려야 하지만, 폰의 실시간 줄에는 아직
  // 허들 구독이 없다(`channelRail.ts` 머리말). 2단계가 구독을 잇기 전까지는 통화 참가자 목록을 주기적으로 읽어 같은 일을 한다.
  // 끊김(`lost`) 동안에도 이어 읽어, 그 사이 허들이 끝나면 「다시 참가」 띠가 스스로 걷히게 한다.
  const sessionChannelId = call?.channelId ?? null;
  const sessionPoll = call !== null && call.phase !== 'connecting';
  useEffect(() => {
    if (sessionChannelId === null || !sessionPoll) return;
    const timer = setInterval(() => {
      const current = callRef.current;
      if (current === null || !uuidEq(current.channelId, sessionChannelId)) return;
      if (current.phase === 'lost') {
        const lostHuddleId = current.huddle?.id ?? null;
        void api
          .fetchActiveHuddle(workspaceId, sessionChannelId)
          .then(huddle => {
            const now = callRef.current;
            if (now === null || now.phase !== 'lost' || !uuidEq(now.channelId, sessionChannelId)) {
              return;
            }
            if (huddle === null || (lostHuddleId !== null && !uuidEq(huddle.id, lostHuddleId))) {
              updateCall(() => null);
              emit(
                sessionChannelId,
                lostHuddleId !== null
                  ? {type: 'huddle-ended', huddleId: lostHuddleId}
                  : {type: 'refresh'}
              );
              return;
            }
            updateCall(prev =>
              prev !== null && prev.phase === 'lost' && uuidEq(prev.channelId, sessionChannelId)
                ? {...prev, huddle}
                : prev
            );
            emit(sessionChannelId, {type: 'huddle-updated', huddle});
          })
          .catch(() => undefined);
        return;
      }
      const held = joinedRef.current;
      if (held === null || !uuidEq(held.channelId, sessionChannelId)) return;
      void api
        .fetchActiveHuddle(workspaceId, sessionChannelId)
        .then(huddle => {
          if (joinedRef.current !== held) return;
          if (huddle === null || !uuidEq(huddle.id, held.huddleId)) {
            activationRef.current += 1;
            joinedRef.current = null;
            clearReconnectTimer();
            updateCall(() => null);
            void disconnectAudio();
            if (mountedRef.current) {
              setNotice({channelId: sessionChannelId, key: 'huddles.notice.endedAudioClosed'});
            }
            emit(sessionChannelId, {type: 'refresh'});
            return;
          }
          updateCall(prev =>
            prev !== null && uuidEq(prev.channelId, sessionChannelId)
              ? {...prev, huddle}
              : prev
          );
          emit(sessionChannelId, {type: 'huddle-updated', huddle});
        })
        .catch(() => undefined);
    }, PARTICIPANT_REFRESH_MS);
    return () => clearInterval(timer);
  }, [api, clearReconnectTimer, disconnectAudio, emit, sessionChannelId, sessionPoll, updateCall, workspaceId]);

  // 셸이 내려가면(로그아웃 · 워크스페이스 바꿈) 통화도 끝난다.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activationRef.current += 1;
      attemptRef.current += 1;
      clearReconnectTimer();
      const pending = takePendingJoin();
      if (pending) void leaveOnServer(pending);
      void leaveCurrent(false);
    };
  }, [clearReconnectTimer, leaveCurrent, leaveOnServer, takePendingJoin]);

  const startOrJoin = useCallback(
    async (channelId: string, active: Huddle | null) => {
      const activeRuntime = runtimeRef.current;
      if (activeRuntime === null || busyRef.current) return;
      const current = joinedRef.current;
      if (current && uuidEq(current.channelId, channelId)) return;
      const attempt = ++attemptRef.current;
      updateBusy('start-or-join');
      setNotice(null);
      if (cancelledLeaveRef.current) {
        const activation = activationRef.current;
        const endedHuddleId = await cancelledLeaveRef.current;
        if (attemptRef.current !== attempt) return;
        if (activationRef.current !== activation) {
          updateBusy(null);
          return;
        }
        if (endedHuddleId && uuidEq(active?.id, endedHuddleId)) active = null;
      }
      if (current || strandedRef.current) {
        const leavingActivation = ++activationRef.current;
        const confirmed = await leaveCurrent(false);
        if (attemptRef.current !== attempt) return;
        if (activationRef.current !== leavingActivation) {
          updateBusy(null);
          return;
        }
        if (!confirmed) {
          if (mountedRef.current) {
            setNotice({channelId, key: 'huddles.notice.leaveUnconfirmed'});
          }
          updateBusy(null);
          return;
        }
      }
      const activation = activationRef.current;
      clearReconnectTimer();
      updateCall(() => ({
        channelId,
        phase: 'connecting',
        huddle: active,
        muted: false,
        listenOnly: false,
        route: 'iphone',
      }));
      let joinedForRollback: JoinedSession | null = null;
      let pending: PendingJoin | null = null;
      let connectedAudio: HuddleAudioSession | null = null;
      const releasePending = (): boolean => {
        if (!pending || pendingJoinRef.current !== pending) return false;
        pendingJoinRef.current = null;
        return true;
      };
      const stale = () => !mountedRef.current || activationRef.current !== activation;
      try {
        const huddle = active ?? (await api.startHuddle(workspaceId, channelId));
        emit(channelId, {type: 'huddle-updated', huddle});
        joinAttemptRef.current = {channelId, huddleId: huddle.id};
        const joined = await api.joinHuddle(workspaceId, huddle.id);
        joinedForRollback = {channelId, huddleId: joined.huddle.id};
        if (stale()) {
          void api.leaveHuddle(workspaceId, joined.huddle.id);
          return;
        }
        pending = {...joinedForRollback, abort: new AbortController()};
        pendingJoinRef.current = pending;
        if (joined.expiresAtMs <= Date.now()) {
          throw new TokenExpiredBeforeConnectError('huddle join token expired before connect');
        }
        const markPhase = (phase: CallPhase) =>
          updateCall(now =>
            now && uuidEq(now.channelId, channelId) && now.phase !== 'connecting' && now.phase !== 'lost'
              ? {...now, phase}
              : now
          );
        connectedAudio = await activeRuntime.connectHuddleAudio({
          livekitUrl: joined.livekitUrl,
          token: joined.token,
          onReconnecting: () => {
            markPhase('reconnecting');
            clearReconnectTimer();
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = null;
              loseCall(channelId);
            }, RECONNECT_WINDOW_MS);
          },
          onReconnected: () => {
            clearReconnectTimer();
            markPhase('joined');
          },
          onDisconnected: () => loseCall(channelId),
          onPeersChanged: peers => peersStore.current?.set(peers),
          signal: pending.abort.signal,
        });
        if (stale()) {
          await connectedAudio.disconnect();
          if (releasePending()) void api.leaveHuddle(workspaceId, joined.huddle.id);
          return;
        }
        releasePending();
        audioRef.current = connectedAudio;
        joinedRef.current = joinedForRollback;
        const published = connectedAudio.microphonePublished;
        updateCall(() => ({
          channelId,
          phase: 'joined',
          huddle: joined.huddle,
          muted: !published,
          listenOnly: !published,
          route: 'iphone',
        }));
        emit(channelId, {type: 'huddle-updated', huddle: joined.huddle});
      } catch (error) {
        if (connectedAudio) await connectedAudio.disconnect();
        if (joinedForRollback && releasePending()) {
          try {
            const result = await api.leaveHuddle(workspaceId, joinedForRollback.huddleId);
            if (result.ended) {
              emit(channelId, {type: 'huddle-ended', huddleId: joinedForRollback.huddleId});
            } else {
              emit(channelId, {type: 'huddle-updated', huddle: result.huddle});
            }
          } catch {
            emit(channelId, {type: 'refresh'});
          }
        }
        const kind = callErrorKind(error);
        if (kind === 'unconfigured') emit(channelId, {type: 'unconfigured'});
        if (kind === 'full') emit(channelId, {type: 'refresh'});
        if (!stale()) {
          updateCall(() => null);
          const key = kind === 'full' ? FULL_NOTICE_KEY : noticeKeyFor(kind);
          if (key !== null) setNotice({channelId, key});
        }
      } finally {
        if (joinAttemptRef.current && uuidEq(joinAttemptRef.current.channelId, channelId)) {
          joinAttemptRef.current = null;
        }
        if (attemptRef.current === attempt) {
          updateBusy(null);
          if (callRef.current?.phase === 'connecting') updateCall(() => null);
        }
      }
    },
    [api, clearReconnectTimer, emit, leaveCurrent, loseCall, updateBusy, updateCall, workspaceId]
  );

  const rejoin = useCallback(async () => {
    const lost = callRef.current;
    if (lost === null || lost.phase !== 'lost') return;
    const huddle = lost.huddle;
    callRef.current = null;
    updateCall(() => null);
    await startOrJoin(lost.channelId, huddle);
  }, [startOrJoin, updateCall]);

  const cancel = useCallback(() => {
    if (callRef.current?.phase !== 'connecting') return;
    activationRef.current += 1;
    attemptRef.current += 1;
    updateCall(() => null);
    updateBusy(null);
    const pending = takePendingJoin();
    if (pending) {
      cancelledLeaveRef.current = leaveOnServer(pending).then(outcome => {
        cancelledLeaveRef.current = null;
        if (outcome === 'unconfirmed' && !strandedRef.current && mountedRef.current) {
          strandedRef.current = pending;
        }
        return outcome === 'ended' ? pending.huddleId : null;
      });
    }
  }, [leaveOnServer, takePendingJoin, updateBusy, updateCall]);

  const leave = useCallback(async () => {
    if (busyRef.current) return;
    // 끊겨 「다시 참가」를 기다리는 통화는 걷은 것이 이미 걷혔다: 화면만 내린다.
    if (callRef.current?.phase === 'lost') {
      updateCall(() => null);
      return;
    }
    updateBusy('leave');
    setNotice(null);
    await leaveCurrent(true);
    updateBusy(null);
  }, [leaveCurrent, updateBusy, updateCall]);

  const toggleMicrophone = useCallback(async () => {
    const now = callRef.current;
    if (busyRef.current || !audioRef.current || !now) return;
    updateBusy('microphone');
    setNotice(null);
    const target = !now.muted;
    try {
      await audioRef.current.setMicrophoneMuted(target);
      updateCall(current => (current ? {...current, muted: target, listenOnly: false} : current));
    } catch {
      if (mountedRef.current) {
        setNotice({
          channelId: now.channelId,
          key: MICROPHONE_BLOCKED_KEY,
        });
      }
    } finally {
      updateBusy(null);
    }
  }, [updateBusy, updateCall]);

  const selectRoute = useCallback(
    async (route: AudioRoute) => {
      const audio = audioRef.current;
      if (!audio || callRef.current === null) return;
      try {
        await audio.setAudioRoute?.(route);
        updateCall(current => (current ? {...current, route} : current));
      } catch {
        // 고르지 못하면 표시는 그대로다(거짓으로 바꾼 척하지 않는다).
      }
    },
    [updateCall]
  );

  const readInputLevel = useCallback(() => audioRef.current?.readInputLevel?.() ?? 0, []);

  const dismissNotice = useCallback(() => setNotice(null), []);

  const setCallOpen = useCallback((open: boolean) => {
    const now = callRef.current;
    if (open && (now === null || (now.phase !== 'joined' && now.phase !== 'reconnecting'))) return;
    setCallOpenState(open);
  }, []);

  const value = useMemo<HuddleCallValue>(
    () => ({
      workspaceId,
      api,
      channelTitle,
      available: runtime !== null,
      call,
      busy,
      notice,
      callOpen,
      setCallOpen,
      dismissNotice,
      startOrJoin,
      rejoin,
      cancel,
      leave,
      toggleMicrophone,
      selectRoute,
      readInputLevel,
      subscribeProjection,
      peers: (peersStore.current as {store: HuddlePeersStore}).store,
    }),
    [
      workspaceId,
      api,
      channelTitle,
      runtime,
      call,
      busy,
      notice,
      callOpen,
      setCallOpen,
      dismissNotice,
      startOrJoin,
      rejoin,
      cancel,
      leave,
      toggleMicrophone,
      selectRoute,
      readInputLevel,
      subscribeProjection,
    ]
  );

  return <HuddleCallContext.Provider value={value}>{children}</HuddleCallContext.Provider>;
}

const NO_TITLE = (): string => '';

/** 통화에 들어간 동안 참가자 목록을 다시 읽는 주기. 실시간 구독(2단계)이 이어지면 이 읽기는 안전망으로만 남는다. */
export const PARTICIPANT_REFRESH_MS = 20_000;
