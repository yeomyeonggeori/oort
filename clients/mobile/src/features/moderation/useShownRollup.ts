import {useCallback, useMemo} from 'react';
import {withoutHiddenFaces} from '@momo/core/features/moderation/hiddenFaces';
import type {Message, ThreadRollup} from '@momo/core/lib/api';
import {useHidden, useHiddenVerdict} from './hiddenContext';

const NO_REPLIES: readonly Message[] = [];

/**
 * 스레드 요약에서 가린 답글을 쓴 사람의 얼굴을 뺀다(ADR-0241 D5). 요약에는 얼굴이 어느 글에서 왔는지가 없어서 대화가 든 답글로만 안다(답글도 채널의
 * 쪽에 함께 실려 온다). 거기서 못 찾은 신고한 글은 코어가 때로 가르고, 차단한 사람의 얼굴은 어느 답글에서 왔는지와 상관없이 뺀다. 가릴 것이 하나도 없으면 요약 그대로다.
 */
export function useShownRollup(threads: {
  byId: ReadonlyMap<string, Message>;
  repliesByRoot: ReadonlyMap<string, readonly Message[]>;
}): (root: Message, rollup: ThreadRollup | null) => ThreadRollup | null {
  const verdictOf = useHiddenVerdict();
  const book = useHidden().book;
  const reported = book?.reported;
  const blocked = book?.blocked;
  const active = (reported?.size ?? 0) > 0 || (blocked?.size ?? 0) > 0;
  const unfound = useMemo(() => [...(reported ?? [])].filter(id => !threads.byId.has(id)), [reported, threads]);
  return useCallback(
    (root, rollup) =>
      active && rollup?.participantIds?.length
        ? withoutHiddenFaces(root, rollup, threads.repliesByRoot.get(root.id.toLowerCase()) ?? NO_REPLIES, verdictOf, unfound, blocked)
        : rollup,
    [active, threads, verdictOf, unfound, blocked],
  );
}
