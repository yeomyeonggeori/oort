import type {HiddenRequesters} from '@momo/core/features/moderation/hidden';
import {resolveMessageRefs} from '@momo/core/lib/api';
import {useCallback, useEffect, useRef, useState} from 'react';

import {NO_REQUESTERS} from './hiddenContext';

const newLine = (workspaceId: string) => ({workspaceId, asked: new Set<string>(), wanted: new Set<string>(), failed: new Set<string>()});

/**
 * 「○○ 님 요청」 글을 부탁한 사람을 찾는다 (ADR-0241 D5). 묻는 쪽은 가릴지 정하는 문(`useHiddenVerdict`)이고, 차단한 사람이 있을 때만 온다.
 *
 * 한 그림에서 물은 것은 한 번에 묻는다. 답에 부탁한 사람이 없거나(게스트에게는 서버가 알려 주지 않는다) 못 읽었으면 `null`로 두어 글을 보인다:
 * 끝내 모르는 글이 빈 칸으로 남지 않게. 못 읽은 것은 다시 이어졌을 때 한 번 더 묻는다.
 */
export function useRequesters(workspaceId: string): {requesters: HiddenRequesters; askRequester(messageId: string): void; askAgain(): void} {
  const [state, setState] = useState({workspaceId, requesters: NO_REQUESTERS});
  if (state.workspaceId !== workspaceId) setState({workspaceId, requesters: NO_REQUESTERS});
  const line = useRef(newLine(workspaceId));
  if (line.current.workspaceId !== workspaceId) line.current = newLine(workspaceId);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);

  const flush = useCallback(() => {
    const now = line.current;
    const ids = [...now.wanted];
    now.wanted.clear();
    if (ids.length === 0 || !live.current) return;
    const settle = (who: (id: string) => string | null) => {
      if (!live.current || line.current !== now) return;
      setState(known => ({workspaceId, requesters: new Map([...known.requesters, ...ids.map(id => [id, who(id)] as const)])}));
    };
    resolveMessageRefs(workspaceId, ids).then(
      ({refs}) => {
        const found = new Map(Object.entries(refs).map(([id, rows]) => [id.toLowerCase(), rows.find(ref => ref.role === 'origin')?.onBehalfOfMemberId ?? null]));
        settle(id => found.get(id) ?? null);
      },
      () => {
        for (const id of ids) now.failed.add(id);
        settle(() => null);
      },
    );
  }, [workspaceId]);

  const askRequester = useCallback(
    (messageId: string) => {
      const now = line.current;
      const id = messageId.toLowerCase();
      if (now.asked.has(id)) return;
      now.asked.add(id);
      now.wanted.add(id);
      if (now.wanted.size === 1) queueMicrotask(flush);
    },
    [flush],
  );
  const askAgain = useCallback(() => {
    const now = line.current;
    for (const id of now.failed) now.wanted.add(id);
    now.failed.clear();
    flush();
  }, [flush]);
  return {requesters: state.requesters, askRequester, askAgain};
}
