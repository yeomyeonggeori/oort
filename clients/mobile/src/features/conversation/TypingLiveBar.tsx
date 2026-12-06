import {PHONE_TYPING_KEYS, typingLineParts} from '@momo/core/features/chat/typing';
import {memberFor, memberNameParts, type Directory} from '@momo/core/features/workspace/directory';
import React, {memo, useCallback, useEffect, useMemo} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useTimelineScrolledUp} from './Timeline';
import {TypingBar} from './TypingBar';
import {sweepTyping, useTypingNow, useTypists} from './typingSignals';

// 「작성 중」 줄과 그 시계를 한 부품에 묶는다 (#5756 · #6149).
// 1초 시계(`useTypingNow`)가 이 부품만 다시 그리게 하려는 것이다 — 대화 화면과 목록은 분 눈금 그대로다.
export const TypingLiveBar = memo(function TypingLiveBarInner({
  channelId,
  myMemberId,
  directory,
  hidden = false,
  scrolledUp,
}: {
  channelId: string;
  myMemberId: string;
  directory: Directory;
  /** 대화 안 검색 이동 막대가 서 있는 동안 숨긴다. */
  hidden?: boolean;
  /** 시험·계측용 덮어쓰기. 주지 않으면 `Timeline` 의 `TimelineScrolledUpContext` 를 읽는다. */
  scrolledUp?: boolean;
}) {
  const nowMs = useTypingNow();
  const formatMessage = useFormatMessage();
  const timelineScrolledUp = useTimelineScrolledUp();
  // 만료를 훑는다. 버릴 것이 없으면 아무 일도 일어나지 않는다(`sweepTyping`).
  useEffect(() => sweepTyping(nowMs), [nowMs]);

  // 에이전트·명부에 없는 id 는 화면에서 떨군다(「사람은 작성 중, 에이전트는 작업 중」).
  const isEligible = useCallback(
    (memberId: string) => memberFor(directory, memberId)?.kind === 'human',
    [directory],
  );
  const typists = useTypists({channelId, nowMs, myMemberId, isEligible});
  const names = useMemo(
    () => typists.map(id => memberNameParts(directory, id, '').name),
    [typists, directory],
  );
  const parts = useMemo(
    () => (hidden ? null : typingLineParts(formatMessage, names, PHONE_TYPING_KEYS)),
    [formatMessage, hidden, names],
  );
  return <TypingBar parts={parts} scrolledUp={scrolledUp ?? timelineScrolledUp} />;
});
