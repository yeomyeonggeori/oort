import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {deskKey} from '@momo/core/features/moderation/deskList';
import {fetchMyReports, isModerationChanged, myReportsKey, reportedMessageIds} from '@momo/core/features/moderation/mine';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {HiddenContext, NOTHING_HIDDEN} from './hiddenContext';
import {readStoredHidden, storeHidden} from './hiddenStore';

// =============================================================================
// 내가 한 신고의 목록을 앱에서 한 벌만 읽는다 (ADR-0241 D5).
//
//   기기에 둔 목록이 있다    그것으로 바로 가리고, 뒤에서 새로 읽는다. 못 읽으면 그대로 쓴다.
//   한 번도 못 읽었다        답을 1초까지만 기다린다(`book`이 비어 글을 그리지 않는다). 그 뒤이거나 읽기가 실패했으면 글을 보이고, 답이 오면 그때 가린다.
//   404                     신고가 없는 옛 서버다: 가릴 것이 없고, 기기에 둔 것도 지운다.
//
// 다른 기기에서 신고하면 개인 통로의 신호로, 켜고 처음 이어지거나 끊겼다 이어지면 이어진 때에 다시 읽는다. 관리자의 처리함도 같은 신호로 온다.
// =============================================================================

/** 기기에 둔 목록이 없을 때 답을 기다리는 시간. 신고해 본 적 없는 사람도 처음 한 번은 여기를 지난다. */
export const FIRST_ANSWER_MS = 1_000;

const idsOf = (answer: unknown) => (answer === null ? null : reportedMessageIds(answer));

export function HiddenProvider({children}: {children: React.ReactNode}): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const {rail, subscriptionsWanted} = useRealtime();
  const memberId = member.id;
  const owner = `${workspaceId}:${memberId}`.toLowerCase();
  const client = useQueryClient();
  const query = useGuardedCachedQuery({
    queryKey: myReportsKey(workspaceId, memberId),
    queryFn: () => fetchMyReports(workspaceId),
    select: idsOf,
  });
  // 기기에 둔 목록은 그리기 전에 읽는다: 신고한 적이 있는 폰은 첫 그림부터 가려져 있다. 그 뒤로는 마지막으로 받은 답이다(`null`은 옛 서버).
  const known = useRef<{owner: string; ids: readonly string[] | null | undefined} | null>(null);
  if (known.current?.owner !== owner) known.current = {owner, ids: readStoredHidden(owner)};
  if (query.data !== undefined) known.current.ids = query.data;
  const ids = known.current.ids;
  // 이 앱에서 방금 신고한 글. 신고는 물릴 수 없으므로, 신고보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않게 늘 더한다.
  const [added, setAdded] = useState<{owner: string; ids: readonly string[]}>({owner, ids: []});
  if (added.owner !== owner) setAdded({owner, ids: []});
  const [held, setHeld] = useState<string | null>(null);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), FIRST_ANSWER_MS);
    return () => clearTimeout(timer);
  }, []);

  const reported = useMemo(() => ids && [...new Set([...ids, ...added.ids])], [ids, added]);
  // 그린 그 순간에 적는다. 뒤로 미루면(`useEffect`) 그 사이의 로그아웃이 지운 자리에 다시 적힌다.
  useLayoutEffect(() => {
    if (reported !== undefined) storeHidden(owner, reported);
  }, [owner, reported]);

  // 켤 때의 읽기가 아직 오는 중이면 `refetchQueries`는 새로 읽지 않고 그 읽기에 얹힌다. 신고보다 먼저 떠난 읽기이고 실패할 수도 있어서, 끝난 뒤에 한 번 더 읽는다.
  const reread = useCallback(async () => {
    const mine = {queryKey: myReportsKey(workspaceId, memberId), type: 'active'} as const;
    const now = client.getQueryState(mine.queryKey);
    if (now?.fetchStatus === 'fetching' && now.data === undefined) await client.refetchQueries(mine);
    await client.refetchQueries(mine);
  }, [client, workspaceId, memberId]);

  useEffect(() => {
    if (!rail?.subscribePersonal || !subscriptionsWanted) return undefined;
    const again = () => {
      void reread();
      // 처리함은 지금 화면에 있는 것만 읽는다. 관리자가 아니면 읽을 것이 없다.
      void client.invalidateQueries({queryKey: deskKey(workspaceId, memberId)});
    };
    return rail.subscribePersonal(memberId, {
      onFrame: frame => {
        if (isModerationChanged(frame)) again();
      },
      // 처음 이어진 것도 다시 읽는다: 켤 때의 읽기가 실패했거나, 읽고 나서 이어지기까지의 신고를 놓쳤을 수 있다. 앱을 뒤에 오래 뒀다 돌아와도 구독이
      // 새것이라 여기로 온다(`BACKGROUND_GRACE_MS`).
      onResync: again,
    });
  }, [rail, subscriptionsWanted, workspaceId, memberId, client, reread]);

  const latest = useRef(reported);
  useLayoutEffect(() => {
    latest.current = reported;
  }, [reported]);
  // 붙잡은 글이 아직 신고 전이면 아무것도 바뀌지 않는다: 한 장을 열고 닫는 것만으로 화면의 줄을 모두 다시 그리지 않게.
  const waited = late || query.isError;
  const spared = held !== null && reported?.includes(held) ? held : null;
  const book = useMemo(() => {
    if (reported) return {reported: new Set(reported.filter(id => id !== spared))};
    return reported === null || waited ? NOTHING_HIDDEN : null;
  }, [reported, spared, waited]);
  const canReport = !!ids;
  // 둘은 바뀌지 않는 손이다: 신고 한 장이 서 있는 동안의 효과(`MessageReport`)가 목록이 바뀔 때마다 놓았다 다시 붙잡지 않게.
  const hide = useCallback(
    (messageId: string) => {
      setAdded(now => ({...now, ids: [...now.ids, messageId.toLowerCase()]}));
      void reread();
    },
    [reread],
  );
  const hold = useCallback((messageId: string | null) => {
    const id = messageId?.toLowerCase();
    // 이미 신고해서 펼친 글이면 그 줄은 가림을 든 채로 서 있다. 붙잡으면 오히려 다른 줄로 바뀐다.
    setHeld(id === undefined || latest.current?.includes(id) ? null : id);
  }, []);
  const value = useMemo(() => ({book, canReport, hide, hold}), [book, canReport, hide, hold]);
  return <HiddenContext.Provider value={value}>{children}</HiddenContext.Provider>;
}
