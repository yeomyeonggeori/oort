import {useCallback, useEffect, useReducer, useRef} from 'react';
import {ApiError, type Huddle} from '@momo/core/lib/api';
import {
  initialHuddleProjection,
  isHuddleUnsupportedStatus,
  reduceHuddleProjection,
  type HuddleLoadStatus,
} from '@momo/core/features/huddles/huddleModel';
import {CORE_HUDDLE_API, useOptionalHuddleCall, type HuddleCallApi} from './huddleCallSession';

/** 대화를 열어 둔 동안 서 있는 허들을 다시 읽는 주기. 폰의 실시간 줄에 허들 구독이 이어지면(2단계) 안전망으로만 남는다. */
export const PROJECTION_REFRESH_MS = 20_000;

export interface ChannelHuddle {
  status: HuddleLoadStatus;
  /** 준비된 투영을 다시 읽는 중이다(#6545). `active === null`일 때 머리 시작 단추의 자리 · 모양을 지키고 누름만 막는다. */
  refreshing: boolean;
  /** 서 있는 허들. 없으면 `null`. */
  active: Huddle | null;
  refresh: () => void;
}

/**
 * 한 대화가 보는 허들: REST 투영(서 있는 허들)이다. PostgreSQL의 투영이 진실이고 통화 서버는 소리만 나른다.
 * 웹 `useHuddle`의 투영 절반과 같은 흐름이다 — 요청 번호가 가장 새 응답을 이기고, 끝난 허들 표식이 늦게 온 응답이 되살리지 못하게
 * 막는다(`reduceHuddleProjection`, 코어). 서버에 허들이 없으면(404 · 405 · 501 · 503) `unconfigured`라 표면이 접힌다.
 * 공급자가 없으면 읽지 않는다. 런타임이 없는 판에서도 대화 안 카드의 읽기 전용 투영(지금 인원)은 읽을 수 있게 열어 두고,
 * 런타임 없이 단추를 세우지 않는 자리(머리 자리 등)는 `enabled: false`로 끈다.
 */
export function useChannelHuddle(
  channelId: string,
  options: {enabled?: boolean; api?: Pick<HuddleCallApi, 'fetchActiveHuddle'>} = {}
): ChannelHuddle {
  const call = useOptionalHuddleCall();
  const workspaceId = call?.workspaceId ?? null;
  const enabled = (options.enabled ?? true) && call !== null;
  const api = options.api ?? call?.api ?? CORE_HUDDLE_API;
  const [projection, dispatch] = useReducer(reduceHuddleProjection, channelId, initialHuddleProjection);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const apiRef = useRef(api);
  apiRef.current = api;

  const load = useCallback(
    (kind: 'channel' | 'refresh') => {
      if (workspaceId === null) return;
      const requestId = ++requestIdRef.current;
      dispatch(
        kind === 'channel'
          ? {type: 'channel', channelId, requestId}
          : {type: 'load-started', requestId}
      );
      void apiRef.current
        .fetchActiveHuddle(workspaceId, channelId)
        .then(huddle => {
          if (mountedRef.current) dispatch({type: 'load-succeeded', requestId, huddle});
        })
        .catch((error: unknown) => {
          if (!mountedRef.current) return;
          dispatch({
            type:
              error instanceof ApiError && isHuddleUnsupportedStatus(error.status)
                ? 'load-unconfigured'
                : 'load-failed',
            requestId,
          });
        });
    },
    [channelId, workspaceId]
  );
  const refresh = useCallback(() => load('refresh'), [load]);

  useEffect(() => {
    mountedRef.current = true;
    if (enabled) load('channel');
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, [enabled, load]);

  const subscribeProjection = call?.subscribeProjection ?? null;
  useEffect(() => {
    if (!enabled || subscribeProjection === null) return;
    return subscribeProjection(channelId, event => {
      if (event.type === 'refresh') {
        refresh();
      } else if (event.type === 'unconfigured') {
        const requestId = ++requestIdRef.current;
        dispatch({type: 'load-started', requestId});
        dispatch({type: 'load-unconfigured', requestId});
      } else {
        dispatch(event);
      }
    });
  }, [channelId, enabled, refresh, subscribeProjection]);

  const unconfigured = projection.status === 'unconfigured' && projection.channelId === channelId;
  useEffect(() => {
    if (!enabled || unconfigured) return;
    const timer = setInterval(refresh, PROJECTION_REFRESH_MS);
    return () => clearInterval(timer);
  }, [enabled, refresh, unconfigured]);

  const current = projection.channelId === channelId ? projection : initialHuddleProjection(channelId);
  return {
    status: enabled ? current.status : 'unconfigured',
    refreshing: enabled ? current.refreshing : false,
    active: enabled ? current.active : null,
    refresh,
  };
}
