import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  ApiError,
  fetchActiveHuddle,
  uuidEq,
  type Huddle,
} from "@momo/core/lib/api";
import type {
  HuddleLifecycleFrame,
  RealtimeHandle,
} from "@/lib/realtime";
import {
  initialHuddleProjection,
  isHuddleUnsupportedStatus,
  reduceHuddleProjection,
} from "@momo/core/features/huddles/huddleModel";
import type { PlainMessageKey } from "@momo/core/i18n";
import {
  readHeaderHuddleHint,
  writeHeaderHuddleHint,
} from "@/features/chat/headerReserveStore";
import { useHuddleSession, type HuddleBusyAction } from "./huddleSession";

export type { HuddleBusyAction } from "./huddleSession";

export interface HuddleController {
  status: ReturnType<typeof initialHuddleProjection>["status"];
  /** 준비된 투영을 다시 읽는 중이다(#6468). `active === null`일 때 시작 단추의 자리 · 모양을 지키고 누름 · 단축키만 막는다. */
  refreshing?: boolean;
  active: Huddle | null;
  joined: boolean;
  muted: boolean;
  busy: HuddleBusyAction;
  /** 머리 아래 배너의 사전 키. 문장은 배너가 그릴 때 지금 언어로 푼다(#6020): 배너가 서 있는 동안 언어를 바꿔도 따라간다. */
  notice: PlainMessageKey | null;
  microphoneDeviceId: string;
  microphoneGainPercent: number;
  retry: () => void;
  startOrJoin: () => Promise<void>;
  leave: () => Promise<void>;
  toggleMicrophone: () => Promise<void>;
  setMicrophoneDevice: (deviceId: string) => Promise<void>;
  setMicrophoneGain: (gainPercent: number) => void;
}

/** 못 읽은 것은 새 소식이 아니다. 허들이 없다고 들은 서버는 끊긴 동안에도 없는 것이라, 흐린 단추를 세우지 않는다(#8126). */
const failedLoad = (workspaceId: string) =>
  readHeaderHuddleHint(workspaceId) === "unconfigured" ? ("load-unconfigured" as const) : ("load-failed" as const);

/**
 * One channel's view of huddles: the REST projection of the huddle standing in
 * this channel, plus the shell's call when that call is in this channel.
 * PostgreSQL's active projection remains the truth; realtime only invalidates
 * it and LiveKit carries audio only.
 *
 * The call itself lives in `HuddleSessionProvider` (#2764). Unmounting this
 * hook — switching channels — never leaves the call.
 */
export function useHuddle(
  workspaceId: string,
  channelId: string,
  realtime: RealtimeHandle | null,
  offline: boolean
): HuddleController {
  const call = useHuddleSession();
  const [projection, dispatch] = useReducer(
    reduceHuddleProjection,
    { workspaceId, channelId },
    ({ workspaceId: ws, channelId: ch }) => {
      const base = initialHuddleProjection(ch);
      // 이 서버에서 허들이 꺼져 있음을 이미 확인했으면 첫 프레임부터 `huddle-loading`(34px)을 세우지 않는다(#6644).
      return readHeaderHuddleHint(ws) === "unconfigured"
        ? { ...base, status: "unconfigured" as const }
        : base;
    }
  );
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  const refresh = useCallback(() => {
    const requestId = ++requestIdRef.current;
    dispatch({ type: "load-started", requestId });
    if (readHeaderHuddleHint(workspaceId) === "unconfigured") {
      dispatch({ type: "load-unconfigured", requestId });
    }
    void fetchActiveHuddle(workspaceId, channelId)
      .then((huddle) => {
        if (!mountedRef.current) return;
        writeHeaderHuddleHint(workspaceId, "available");
        dispatch({ type: "load-succeeded", requestId, huddle });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        if (
          error instanceof ApiError &&
          isHuddleUnsupportedStatus(error.status)
        ) {
          writeHeaderHuddleHint(workspaceId, "unconfigured");
          dispatch({ type: "load-unconfigured", requestId });
        } else {
          dispatch({ type: failedLoad(workspaceId), requestId });
        }
      });
  }, [workspaceId, channelId]);

  const handleRealtime = useCallback(
    (frame: HuddleLifecycleFrame) => {
      if (!uuidEq(frame.payload.channel_id, channelId)) return;
      if (frame.type === "huddle_ended") {
        // 소리를 닫는 일은 통화를 쥔 공급자가 한다(같은 프레임을 자기 구독으로 듣는다). 여기는 투영만 걷는다.
        dispatch({
          type: "huddle-ended",
          huddleId: frame.payload.huddle_id,
        });
        return;
      }
      refresh();
    },
    [channelId, refresh]
  );

  useEffect(() => {
    mountedRef.current = true;
    const requestId = ++requestIdRef.current;
    dispatch({ type: "channel", channelId, requestId });
    if (readHeaderHuddleHint(workspaceId) === "unconfigured") {
      dispatch({ type: "load-unconfigured", requestId });
    }
    void fetchActiveHuddle(workspaceId, channelId)
      .then((huddle) => {
        if (mountedRef.current) {
          writeHeaderHuddleHint(workspaceId, "available");
          dispatch({ type: "load-succeeded", requestId, huddle });
        }
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        const unsupported =
          error instanceof ApiError &&
          isHuddleUnsupportedStatus(error.status);
        if (unsupported) {
          writeHeaderHuddleHint(workspaceId, "unconfigured");
        }
        dispatch({
          type: unsupported ? "load-unconfigured" : failedLoad(workspaceId),
          requestId,
        });
      });

    // 채널을 옮겨도 통화에서 나가지 않는다(#2764): 이 정리는 이 채널의 투영 요청만 버린다.
    return () => {
      requestIdRef.current += 1;
    };
  }, [channelId, workspaceId]);

  const { subscribeProjection } = call;
  useEffect(
    () =>
      subscribeProjection(channelId, (event) => {
        if (event.type === "refresh") {
          refresh();
        } else if (event.type === "unconfigured") {
          writeHeaderHuddleHint(workspaceId, "unconfigured");
          const requestId = ++requestIdRef.current;
          dispatch({ type: "load-started", requestId });
          dispatch({ type: "load-unconfigured", requestId });
        } else {
          dispatch(event);
        }
      }),
    [channelId, refresh, subscribeProjection, workspaceId]
  );

  useEffect(() => {
    if (!realtime) return;
    return realtime.subscribeHuddle(workspaceId, channelId, {
      onLifecycle: handleRealtime,
      onResync: refresh,
    });
  }, [realtime, workspaceId, channelId, handleRealtime, refresh]);

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );

  const session = call.session;
  const here = session !== null && uuidEq(session.channelId, channelId);
  const joined = here && session.phase !== "connecting";
  const startOrJoinCall = call.startOrJoin;
  const leaveCall = call.leave;
  const currentChannel =
    projection.channelId === channelId
      ? projection
      : readHeaderHuddleHint(workspaceId) === "unconfigured"
        ? { ...initialHuddleProjection(channelId), status: "unconfigured" as const }
        : initialHuddleProjection(channelId);
  const startOrJoin = useCallback(async () => {
    if (offline) return;
    if (
      currentChannel.status === "ready" &&
      currentChannel.active === null &&
      currentChannel.refreshing
    ) {
      return;
    }
    await startOrJoinCall(channelId, currentChannel.active);
  }, [
    channelId,
    currentChannel.active,
    currentChannel.refreshing,
    currentChannel.status,
    offline,
    startOrJoinCall,
  ]);
  const leave = useCallback(async () => {
    if (!joined) return;
    await leaveCall();
  }, [joined, leaveCall]);

  return {
    status: currentChannel.status,
    refreshing: currentChannel.refreshing,
    active: currentChannel.active,
    joined,
    muted: joined ? session.muted : false,
    busy: here ? call.busy : null,
    notice:
      call.notice && uuidEq(call.notice.channelId, channelId)
        ? call.notice.key
        : null,
    microphoneDeviceId: here ? session.microphoneDeviceId : "",
    microphoneGainPercent: here ? session.microphoneGainPercent : 100,
    retry: refresh,
    startOrJoin,
    leave,
    toggleMicrophone: call.toggleMicrophone,
    setMicrophoneDevice: call.setMicrophoneDevice,
    setMicrophoneGain: call.setMicrophoneGain,
  };
}
