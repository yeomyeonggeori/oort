import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {fetchMyBlocks, hiddenAuthors, myBlocksKey, type MemberBlock} from '@momo/core/features/moderation/blocks';
import {deskKey} from '@momo/core/features/moderation/deskList';
import {DM_UNAVAILABLE} from '@momo/core/features/moderation/dmUnavailable';
import {hiddenVerdict} from '@momo/core/features/moderation/hidden';
import {fetchMyReports, isModerationChanged, myReportsKey, reportedMessageIds} from '@momo/core/features/moderation/mine';
import {subscribeRestOutcome} from '@momo/core/lib/http';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {DM_DELIVERY, dmDeliveryKey} from '../conversation/dmDeliveryKey';
import {useDirectory, useInvalidateReadStates} from '../workspace/queries';
import {HiddenContext, NOTHING_HIDDEN, subjectOf, type HeldMessage, type HiddenReports} from './hiddenContext';
import {readStoredHidden, storeHidden} from './hiddenStore';
import {useRequesters} from './useRequesters';

// =============================================================================
// 내가 한 신고와 내가 차단한 사람의 목록을 앱에서 한 벌만 읽는다 (ADR-0241 D5 · D6). 두 목록은 저마다다: 한쪽을 못 읽거나 한쪽 길이 없어도 다른
// 쪽은 그대로 가린다.
//
//   기기에 둔 목록이 있다    그것으로 바로 가리고, 뒤에서 새로 읽는다. 못 읽으면 그대로 쓴다.
//   한 번도 못 읽었다        답을 1초까지만 기다린다(`book`이 비어 글을 그리지 않는다). 그 뒤이거나 읽기가 실패했으면 글을 보이고, 답이 오면 그때 가린다.
//   404                     그 길이 없는 옛 서버다: 가릴 것이 없고, 기기에 둔 것도 지운다.
//
// 다른 기기에서 신고하거나 차단하면 개인 통로의 신호로, 켜고 처음 이어지거나 끊겼다 이어지면 이어진 때에 다시 읽는다. 관리자의 처리함도 같은 신호로 온다.
// =============================================================================

/** 기기에 둔 목록이 없을 때 답을 기다리는 시간. 신고해 본 적 없는 사람도 처음 한 번은 여기를 지난다. */
export const FIRST_ANSWER_MS = 1_000;

const idsOf = (answer: unknown) => (answer === null ? null : reportedMessageIds(answer));
const NO_BLOCKS: readonly MemberBlock[] = [];

/** 마지막으로 아는 답: 받은 것, 없으면 기기에 둔 것(그리기 전에 읽는다). `null`은 옛 서버, `undefined`는 한 번도 못 읽었다. */
function useKnown<T>(owner: string, data: T | null | undefined, stored: () => T | undefined): T | null | undefined {
  const known = useRef<{owner: string; value: T | null | undefined} | null>(null);
  if (known.current?.owner !== owner) known.current = {owner, value: stored()};
  if (data !== undefined) known.current.value = data;
  return known.current.value;
}

export function HiddenProvider({children}: {children: React.ReactNode}): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const {rail, subscriptionsWanted} = useRealtime();
  const memberId = member.id;
  const owner = `${workspaceId}:${memberId}`.toLowerCase();
  const client = useQueryClient();
  const reports = useGuardedCachedQuery({
    queryKey: myReportsKey(workspaceId, memberId),
    queryFn: () => fetchMyReports(workspaceId),
    select: idsOf,
  });
  const blockList = useGuardedCachedQuery({
    queryKey: myBlocksKey(workspaceId, memberId),
    queryFn: () => fetchMyBlocks(workspaceId),
  });
  const ids = useKnown<readonly string[]>(owner, reports.data, () => readStoredHidden(owner));
  const blocks = useKnown<readonly MemberBlock[]>(owner, blockList.data, () =>
    readStoredHidden(owner, 'blocked')?.map(id => ({memberId: id, blockedAtMs: 0})),
  );
  // 이 앱에서 방금 신고한 글. 신고는 물릴 수 없으므로, 신고보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않게 늘 더한다.
  const [added, setAdded] = useState<{owner: string; ids: readonly string[]}>({owner, ids: []});
  if (added.owner !== owner) setAdded({owner, ids: []});
  const [held, setHeld] = useState<HeldMessage | null>(null);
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
  useLayoutEffect(() => {
    if (blocks !== undefined) storeHidden(owner, blocks && blocks.map(block => block.memberId), 'blocked');
  }, [owner, blocks]);

  // 풀었으면(다른 기기에서 했어도) 열려 있지 않은 1:1의 옛 답은 버린다: 다음에 열 때 잠긴 채 시작하지 않게. 열려 있는 방은 스스로 다시 묻는다.
  const people = useRef<{owner: string; ids: readonly string[]}>({owner, ids: []});
  useEffect(() => {
    const now = (blocks ?? NO_BLOCKS).map(block => block.memberId);
    if (people.current.owner === owner && people.current.ids.some(id => !now.includes(id))) {
      client.removeQueries({queryKey: [DM_DELIVERY, workspaceId], type: 'inactive'});
    }
    people.current = {owner, ids: now};
  }, [blocks, client, owner, workspaceId]);

  // 켤 때의 읽기가 아직 오는 중이면 `refetchQueries`는 새로 읽지 않고 그 읽기에 얹힌다. 신고보다 먼저 떠난 읽기이고 실패할 수도 있어서, 끝난 뒤에 한 번 더 읽는다.
  const reread = useCallback(
    async (queryKey: readonly unknown[]) => {
      const mine = {queryKey, type: 'active'} as const;
      const now = client.getQueryState(queryKey);
      if (now?.fetchStatus === 'fetching' && now.data === undefined) await client.refetchQueries(mine);
      await client.refetchQueries(mine);
    },
    [client],
  );

  const {requesters, askRequester, askAgain} = useRequesters(workspaceId);
  const countAgain = useInvalidateReadStates(workspaceId);
  useEffect(() => {
    if (!rail?.subscribePersonal || !subscriptionsWanted) return undefined;
    const again = () => {
      void reread(myReportsKey(workspaceId, memberId));
      void reread(myBlocksKey(workspaceId, memberId));
      // 처리함은 지금 화면에 있는 것만 읽는다. 관리자가 아니면 읽을 것이 없다.
      void client.invalidateQueries({queryKey: deskKey(workspaceId, memberId)});
    };
    return rail.subscribePersonal(memberId, {
      onFrame: frame => {
        if (!isModerationChanged(frame)) return;
        again();
        // 차단하면 부르기 수가 서버에서 바뀐다. 앱 아이콘의 숫자도 이 목록에서 나온다.
        countAgain();
      },
      // 처음 이어진 것도 다시 읽는다: 켤 때의 읽기가 실패했거나, 읽고 나서 이어지기까지의 신고를 놓쳤을 수 있다. 앱을 뒤에 오래 뒀다 돌아와도 구독이
      // 새것이라 여기로 온다(`BACKGROUND_GRACE_MS`).
      onResync: () => {
        again();
        askAgain();
      },
    });
  }, [rail, subscriptionsWanted, workspaceId, memberId, client, reread, askAgain, countAgain]);

  // 무엇을 하다가든 「새 말을 받지 않는다」는 거절을 받으면 그 방의 칸을 잠그고 다시 묻는다(D6).
  useEffect(
    () =>
      subscribeRestOutcome(outcome => {
        if (outcome.kind !== 'response' || outcome.status !== 409 || outcome.code !== DM_UNAVAILABLE) return;
        const room = /\/channels\/([^/]+)\//.exec(outcome.target)?.[1];
        if (room !== undefined) {
          client.setQueryData(dmDeliveryKey(workspaceId, room), (now: object | null | undefined) => ({
            agentMemberId: null, ownerMemberId: null, state: null, ...now, canSend: false,
          }));
        }
        void client.invalidateQueries({queryKey: [DM_DELIVERY, workspaceId]});
      }),
    [client, workspaceId],
  );

  // 차단한 사람의 개인 에이전트를 알려면 명부가 있어야 한다. 명부도 첫 1초까지는 기다린다.
  const roster = useDirectory(workspaceId, {enabled: !!blocks?.length});
  const members = roster.directory.members;
  // 명부는 접속 점 때문에 자주 바뀐다. 가릴 사람이 그대로면 목록을 다시 접지 않는다.
  const authors = useMemo(() => [...hiddenAuthors((blocks ?? NO_BLOCKS).map(block => block.memberId), members)].join(), [blocks, members]);
  const waits = (list: unknown, failed: boolean) => list === undefined && !late && !failed;
  const unsure = waits(ids, reports.isError) || waits(blocks, blockList.isError) || (!!blocks?.length && members.length === 0 && !late && !roster.isError);
  // 한 번 그린 뒤에는 되돌아가 비우지 않는다: 처음 차단한 순간에 명부를 기다리느라 화면의 글이 모두 걷히지 않게.
  const drawn = useRef<string | null>(null);
  if (!unsure) drawn.current = owner;
  const waiting = drawn.current !== owner;
  const book = useMemo(() => {
    if (waiting) return null;
    if (!reported && !authors) return NOTHING_HIDDEN;
    const seen = new Set(reported ?? []);
    return authors ? {reported: seen, blocked: new Set(authors.split(','))} : {reported: seen};
  }, [waiting, reported, authors]);

  const latest = useRef({book, requesters});
  useLayoutEffect(() => {
    latest.current = {book, requesters};
  }, [book, requesters]);
  // 붙잡은 글이 아직 가릴 글이 아니면 아무것도 바뀌지 않는다: 한 장을 열고 닫는 것만으로 화면의 줄을 모두 다시 그리지 않게.
  const spared = held !== null && hiddenVerdict(book, subjectOf(held.id, held, requesters)) !== null ? held.id.toLowerCase() : null;
  // 아래의 손은 바뀌지 않는다: 한 장이 서 있는 동안의 효과(`MessageReport`)가 목록이 바뀔 때마다 놓았다 다시 붙잡지 않게.
  const hide = useCallback(
    (messageId: string) => {
      setAdded(now => ({...now, ids: [...now.ids, messageId.toLowerCase()]}));
      void reread(myReportsKey(workspaceId, memberId));
    },
    [reread, workspaceId, memberId],
  );
  const hold = useCallback((message: HeldMessage | null) => {
    // 이미 가린 글을 펼친 줄이면 그 줄은 가림을 든 채로 서 있다. 붙잡으면 오히려 다른 줄로 바뀐다.
    const now = latest.current;
    setHeld(message === null || hiddenVerdict(now.book, subjectOf(message.id, message, now.requesters)) !== null ? null : message);
  }, []);
  const setBlock = useCallback<HiddenReports['setBlock']>(
    (blocked, block) => {
      const queryKey = myBlocksKey(workspaceId, memberId);
      const id = blocked.toLowerCase();
      // 차단보다 먼저 떠난 읽기의 답이 늦게 와서 되돌리지 않게 그 읽기는 버린다.
      void client.cancelQueries({queryKey}).then(() => {
        client.setQueryData<MemberBlock[] | null>(queryKey, now => [...(block ? [block] : []), ...(now ?? []).filter(one => one.memberId !== id)]);
        countAgain();
        return reread(queryKey);
      });
    },
    [client, reread, countAgain, workspaceId, memberId],
  );
  const canReport = !!ids;
  const canBlock = !!blocks;
  const value = useMemo(
    () => ({book, canReport, hide, hold, spared, me: memberId, canBlock, blocks: blocks ?? NO_BLOCKS, setBlock, requesters, askRequester}),
    [book, canReport, hide, hold, spared, memberId, canBlock, blocks, setBlock, requesters, askRequester],
  );
  return <HiddenContext.Provider value={value}>{children}</HiddenContext.Provider>;
}
