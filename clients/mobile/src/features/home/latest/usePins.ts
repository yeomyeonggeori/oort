import {
  fetchSidebarPrefs,
  putSidebarPrefs,
  sidebarPrefsQueryKey,
} from '@momo/core/features/sidebar/api';
import {
  isChannelStarred,
  SIDEBAR_CHANNEL_REF_MAX,
  sidebarChannelRefCount,
  toggleStarredChannel,
  type SidebarPrefs,
} from '@momo/core/features/sidebar/sidebarSections';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useRef} from 'react';

import {useGuardedCachedQuery} from '../../../query/useGuardedCachedQuery';

// =============================================================================
// 고정한 대화 (#8126). 웹의 별표와 같은 값(`sidebar-prefs.starredChannelIds`, ADR-0177)이라 기기를 옮겨도 그대로다.
//
// 저장은 통째로 바꿔 쓰는 길이다(ADR-0177 D2). 그래서 **늘 방금 읽은 것 위에서 하나만 바꾼다**: 읽기 → 바꾸기 → 저장을 한 줄로 세우고, 읽지 못하면
// 쓰지 않는다. 되돌리기도 옛 값을 다시 쓰는 것이 아니라 새로 읽은 것에서 한 번 더 바꾼다 — 그 사이 다른 기기에서 만든 섹션을 지우지 않게.
// =============================================================================

const NONE: readonly string[] = [];
export type PinOutcome = 'done' | 'full' | 'failed';

export interface Pins {
  ids: readonly string[];
  /** 서버가 이 길을 안다. 모르면 고정을 내밀지 않는다. */
  ready: boolean;
  set: (channelId: string, pinned: boolean) => Promise<PinOutcome>;
  refetch: () => Promise<unknown>;
}

export function usePins(workspaceId: string, enabled: boolean): Pins {
  const client = useQueryClient();
  const query = useGuardedCachedQuery<SidebarPrefs>({
    queryKey: sidebarPrefsQueryKey(workspaceId),
    queryFn: () => fetchSidebarPrefs(workspaceId),
    keepPrevious: true,
    retry: false,
    enabled,
  });
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const set = useCallback(
    (channelId: string, pinned: boolean): Promise<PinOutcome> => {
      const queryKey = sidebarPrefsQueryKey(workspaceId);
      const flip = (prefs: SidebarPrefs) => (isChannelStarred(prefs, channelId) === pinned ? prefs : toggleStarredChannel(prefs, channelId));
      const work = line.current.then(async (): Promise<PinOutcome> => {
        const before = client.getQueryData<SidebarPrefs>(queryKey);
        void client.cancelQueries({queryKey}, {revert: false});
        client.setQueryData<SidebarPrefs>(queryKey, known => (known ? flip(known) : known));
        try {
          const fresh = await fetchSidebarPrefs(workspaceId);
          const next = flip(fresh);
          if (next !== fresh && sidebarChannelRefCount(next) > SIDEBAR_CHANNEL_REF_MAX) {
            client.setQueryData(queryKey, fresh);
            return 'full';
          }
          client.setQueryData(queryKey, next === fresh ? fresh : await putSidebarPrefs(workspaceId, next));
          return 'done';
        } catch {
          client.setQueryData(queryKey, before);
          return 'failed';
        }
      });
      line.current = work;
      return work;
    },
    [client, workspaceId],
  );
  return {ids: query.data?.starredChannelIds ?? NONE, ready: query.data !== undefined, set, refetch: query.refetch};
}
