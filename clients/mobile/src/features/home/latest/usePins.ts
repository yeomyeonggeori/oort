import {
  fetchSidebarPrefs,
  putSidebarPrefs,
  sidebarPrefsQueryKey,
} from '@momo/core/features/sidebar/api';
import {
  isChannelStarred,
  moveStarredChannel,
  SIDEBAR_CHANNEL_REF_MAX,
  sidebarChannelRefCount,
  toggleStarredChannel,
  type SidebarPrefs,
} from '@momo/core/features/sidebar/sidebarSections';
import {isCurrentSession, sessionStamp} from '@momo/core/lib/sessionStamp';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AppState} from 'react-native';

import {useGuardedCachedQuery} from '../../../query/useGuardedCachedQuery';

// =============================================================================
// 고정한 대화와 그 차례 (#8126). 웹의 별표와 같은 값(`sidebar-prefs.starredChannelIds`, ADR-0177)이라 기기를 옮겨도 그대로다.
//
// 저장은 통째로 바꿔 쓰는 길이다(ADR-0177 D2). 그래서 **늘 방금 읽은 것 위에서 하나만 바꾼다**: 읽기 → 바꾸기 → 저장을 한 줄로 세우고, 읽지 못하면
// 쓰지 않는다. 화면에는 바꾸기를 바로 얹어 보이고 저장이 끝나면 내려놓는다. 방금 읽은 것은 저장하기 전에 먼저 받아 두므로, 실패하면 내려놓기만 해도 그 사이
// 다른 기기에서 바뀐 것까지 지금 값이다.
//
// 다른 기기에서 바꾼 것은 알려 오지 않는다. 홈으로 돌아올 때와 앱으로 돌아올 때 다시 읽는다.
// =============================================================================

const NONE: readonly string[] = [];
export type PinOutcome = 'done' | 'full' | 'failed';
/** 저장된 것 위에 한 번 더 얹어도 결과가 같아야 한다 — 저장한 값이 선 뒤에 내려놓는다. */
type Change = (prefs: SidebarPrefs) => SidebarPrefs;

export interface Pins {
  ids: readonly string[];
  /** 서버가 이 길을 안다. 모르면 고정을 내밀지 않는다. */
  ready: boolean;
  /** 첫 답이 왔다(못 읽은 것도 답이다). 그 전에 목록이 서면 고정한 줄이 뒤늦게 위로 튄다. */
  settled: boolean;
  /** `was` 는 풀기 전의 `ids` 다. 주면 새로 고정하는 것이 아니라 그때의 자리로 돌려놓는다. */
  set: (channelId: string, pinned: boolean, was?: readonly string[]) => Promise<PinOutcome>;
  /** `pane` 은 그 칸에 보이는 고정한 것들을 보던 차례대로 적은 것이고, `to` 는 옮긴 뒤의 자리다. */
  move: (pane: readonly string[], channelId: string, to: number) => Promise<PinOutcome>;
  refetch: () => Promise<unknown>;
}

export function usePins(workspaceId: string, enabled: boolean, visible = true): Pins {
  const client = useQueryClient();
  const query = useGuardedCachedQuery<SidebarPrefs>({
    queryKey: sidebarPrefsQueryKey(workspaceId),
    queryFn: () => fetchSidebarPrefs(workspaceId),
    keepPrevious: true,
    retry: false,
    enabled,
  });
  // 한 번 온 뒤로는 다시 읽는 동안에도 온 것이다: 선 목록이 「불러오는 중」으로 돌아가지 않는다.
  const first = useRef<string | null>(null);
  if (query.data !== undefined || query.isError || query.isPaused) first.current = workspaceId;
  const again = useRef<() => void>(() => undefined);
  again.current = () => {
    // 이 길을 모르는 서버에는 돌아올 때도 묻지 않는다.
    if (enabled && visible) void query.refetch();
  };
  const seen = useRef(visible);
  useEffect(() => {
    if (visible && !seen.current) again.current();
    seen.current = visible;
  }, [visible]);
  useEffect(() => {
    const app = AppState.addEventListener('change', state => {
      if (state === 'active') again.current();
    });
    return () => app.remove();
  }, []);
  const [waiting, setWaiting] = useState<readonly Change[]>([]);
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const change = useCallback(
    (apply: Change): Promise<PinOutcome> => {
      const queryKey = sidebarPrefsQueryKey(workspaceId);
      const keep = (prefs: SidebarPrefs) => {
        // 먼저 떠난 읽기가 늦게 와서 방금 쓴 것을 옛 값으로 덮지 않게 한다.
        void client.cancelQueries({queryKey});
        client.setQueryData<SidebarPrefs>(queryKey, prefs);
      };
      setWaiting(known => [...known, apply]);
      const startedAs = sessionStamp();
      const work = line.current.then(async (): Promise<PinOutcome> => {
        try {
          // 차례를 기다리거나 읽는 사이 다른 계정으로 옮겼으면 그친다: 다음 요청은 옮겨 간 계정의 토큰으로 나간다(#4289).
          if (!isCurrentSession(startedAs)) return 'failed';
          const fresh = await fetchSidebarPrefs(workspaceId);
          keep(fresh);
          if (!isCurrentSession(startedAs)) return 'failed';
          const next = apply(fresh);
          const full = next !== fresh && sidebarChannelRefCount(next) > SIDEBAR_CHANNEL_REF_MAX;
          if (!full && next !== fresh) keep(await putSidebarPrefs(workspaceId, next));
          return full ? 'full' : 'done';
        } catch {
          return 'failed';
        } finally {
          setWaiting(known => known.filter(one => one !== apply));
        }
      });
      line.current = work;
      return work;
    },
    [client, workspaceId],
  );
  const set = useCallback(
    (channelId: string, pinned: boolean, was?: readonly string[]) =>
      change(prefs => {
        const next = isChannelStarred(prefs, channelId) === pinned ? prefs : toggleStarredChannel(prefs, channelId);
        const at = pinned ? (was ?? NONE).findIndex(id => id.toLowerCase() === channelId.toLowerCase()) : -1;
        return at < 0 ? next : moveStarredChannel(next, was ?? NONE, channelId, at);
      }),
    [change],
  );
  const move = useCallback(
    (pane: readonly string[], channelId: string, to: number) => change(prefs => moveStarredChannel(prefs, pane, channelId, to)),
    [change],
  );
  const ids = useMemo(
    () => (query.data === undefined ? NONE : waiting.reduce((prefs, apply) => apply(prefs), query.data).starredChannelIds),
    [query.data, waiting],
  );
  return {ids, ready: query.data !== undefined, settled: first.current === workspaceId, set, move, refetch: query.refetch};
}
