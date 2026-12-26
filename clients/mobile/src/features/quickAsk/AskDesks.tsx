import type {Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {memo, useEffect, useLayoutEffect, useMemo, useSyncExternalStore} from 'react';

import {usePalette} from '../../design/theme';
import {useNow} from '../../lib/useNow';
import {bubbleFor} from '../conversation/bubble';
import {useAppForeground} from '../readState/useViewingBeat';
import {deskKey, type AskBook, type AskSession} from './askBook';
import {useAfter, useAskTurns} from './useAskTurns';

/** 승인한 뒤 일이 다시 도는 것이 서버에서 보일 때까지 기다리는 길이. */
const RESUME_WAIT_MS = 10_000;

/**
 * 시킨 일을 지켜보는 자리 (#8126). 그리는 것은 없다. 셸이 들고 있어서 층이 닫혀 있어도, 다른 화면에 있어도, 앱을 뒤로 보냈다 와도 같은 사실을 안다.
 *
 * 다 본 일은 여기서 걷는다: 층이 그 자리를 떠났고, 할 일이 없고, 안 본 것이 없을 때. 하는 중이거나 보내지 못한 일은 남고, 결정의 답을 기다리는 자리도
 * 남는다(`kept`). 막 승인한 카드가 마지막 글인 자리도 잠깐 남는다: 일은 곧 다시 돌고, 그 틈에 걷으면 고개도 답의 점도 서지 않는다.
 */
export const AskDesks = memo(function DesksView({book, directory, openChannelId}: {
  book: AskBook;
  directory: Directory;
  /** 지금 열려 있는 대화. 그 1:1 을 보고 있으면 거기서 온 답은 본 것이다. */
  openChannelId: string | null;
}): React.JSX.Element {
  const desks = useSyncExternalStore(book.subscribe, () => book.read().desks);
  return (
    <>
      {Object.values(desks).map(session => (
        <AskDesk key={deskKey(session.agent)} session={session} book={book} directory={directory} openChannelId={openChannelId} />
      ))}
    </>
  );
});

function AskDesk({session, book, directory, openChannelId}: {
  session: AskSession;
  book: AskBook;
  directory: Directory;
  openChannelId: string | null;
}): null {
  const key = deskKey(session.agent);
  const at = useSyncExternalStore(book.subscribe, () => book.read().at);
  const kept = useSyncExternalStore(book.subscribe, () => book.read().kept.has(key));
  const seenSeq = useSyncExternalStore(book.subscribe, () => book.read().seen[key] ?? 0);
  const palette = usePalette();
  const radius = useMemo(() => bubbleFor(palette).radius, [palette]);
  const nowMs = useNow();
  const shown = at === key;
  const facts = useAskTurns({session, book, directory, nowMs, radius, shown, seenSeq});

  useLayoutEffect(() => {
    // 막 걷은 자리에 옛 사실을 도로 세우지 않는다.
    if (book.read().desks[key] === undefined) return;
    book.write({facts: {...book.read().facts, [key]: facts}});
  });

  const foreground = useAppForeground();
  const reading = foreground && openChannelId !== null && session.channelId !== null && uuidEq(openChannelId, session.channelId);
  const {lastSeq} = facts;
  useEffect(() => {
    if (reading && lastSeq > 0) book.see(key, lastSeq);
  }, [book, key, reading, lastSeq]);

  const approvedAtMs = useSyncExternalStore(book.subscribe, () => book.read().approvedAtMs[key] ?? 0);
  const waited = useAfter(approvedAtMs > 0, approvedAtMs, RESUME_WAIT_MS);
  const resuming = approvedAtMs > 0 && !waited && facts.turns[facts.turns.length - 1]?.card === true;
  const over = facts.ready && (facts.phase === 'rest' || facts.phase === 'cut') && !facts.unsent && !facts.news;
  useEffect(() => {
    // 지금 자리의 일이 이 사실이 읽은 그 일일 때만이다. 막 이어서 시킨 일은 아직 읽기 전이다.
    if (over && !shown && !kept && !resuming && book.read().desks[key] === session) book.desk(key, null);
  }, [book, key, over, shown, kept, resuming, session]);
  return null;
}
