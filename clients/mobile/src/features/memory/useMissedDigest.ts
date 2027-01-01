import {memoryIsOff} from '@momo/core/features/memory/model';
import {useCallback, useMemo, useState} from 'react';
import {MISSED_MIN_UNREAD, missedCard, type MissedCard} from './model';
import {useMemorySettings, useMissedDigests} from './queries';

/** 보여 줄 요약과 그 닫기. */
export interface MissedDigest extends MissedCard {
  /** 「이 방문 · 이 경계」. 달라지면 새 요약이다. */
  visitId: string;
  /** 얼린 읽음 경계. 이보다 뒤가 안 읽은 글이다. */
  sinceSeq: number;
  dismiss: () => void;
}

/**
 * 안 읽은 동안의 요약 — 대화의 새 글 알약과 스레드의 카드가 같은 규칙을 쓴다. 방문이 얼린 경계(`sinceSeq`)를 받아 요약과 설정을 읽고, 보여 줄 요약이
 * 없으면(문턱 밑 · 자격 없음 · 꺼짐 · 읽는 중 · 실패 · 요약 전 · 닫음) `null` 이다.
 *
 * 닫기는 「이 방문 · 이 경계」에 걸린다: 같은 방을 다시 열어 경계가 움직이면 새 요약이다.
 */
export function useMissedDigest({
  workspaceId,
  channelId,
  threadRootId = null,
  sinceSeq,
  unreadCount,
  headSeq,
  eligible = true,
}: {
  workspaceId: string;
  channelId: string;
  threadRootId?: string | null;
  sinceSeq: number;
  unreadCount: number;
  headSeq: number;
  eligible?: boolean;
}): MissedDigest | null {
  const visitId = `${channelId}:${threadRootId ?? '-'}:${sinceSeq}`;
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  // 문턱 밑에서는 요청도 보내지 않는다(요약이 설 자리가 없으니 답을 쓸 곳이 없다).
  const wanted = eligible && unreadCount >= MISSED_MIN_UNREAD && dismissedId !== visitId;
  const {data: settings, isPending: settingsPending} = useMemorySettings(workspaceId, wanted);
  const {data: page} = useMissedDigests({
    workspaceId,
    channelId,
    threadRootId,
    sinceSeq,
    headSeq,
    // 설정이 답한 뒤에 묻는다: 꺼진 방에는 요청을 보내지 않는다. 설정을 못 읽었으면 그대로 묻는다.
    enabled: wanted && !settingsPending && (settings === undefined || !memoryIsOff(settings, channelId)),
  });
  const dismiss = useCallback(() => setDismissedId(visitId), [visitId]);
  return useMemo(() => {
    const card = wanted ? missedCard({channelId, unreadCount, eligible, headSeq, settingsPending, settings, page}) : null;
    return card === null ? null : {...card, visitId, sinceSeq, dismiss};
  }, [wanted, channelId, unreadCount, eligible, headSeq, settingsPending, settings, page, visitId, sinceSeq, dismiss]);
}
