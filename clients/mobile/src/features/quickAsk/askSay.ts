import {uncollectedReason, uncollectedWord} from '@momo/core/features/agents/runWaiting';
import {waitingReasonText} from '@momo/core/features/agents/waitingReason';

import type {useFormatMessage} from '../../i18n/useFormatMessage';
import type {AskBook} from './askBook';
import type {AskTurns} from './useAskTurns';

type FormatMessage = ReturnType<typeof useFormatMessage>;

/** 지금 하는 일을 말하는 한 줄. 층의 머리 알약과 하단 줄의 읽어 주는 이름이 같은 말을 한다. */
export interface AskSay {
  readonly text: string;
  /** 그 아래의 작은 줄: 서버가 아는 까닭. */
  readonly sub: string | null;
  /** 지금 답하고 있다(점 셋). */
  readonly dots: boolean;
  /** 에이전트가 쓴 말이다. 길이를 우리가 정하지 못한다. */
  readonly told: boolean;
}

const still = (text: string, sub: string | null = null): AskSay => ({text, sub, dots: false, told: false});

/**
 * 아는 만큼만 말한다. 「받았어요」와 하는 일은 바깥에서 붙은 에이전트가 정말 가져가고 알려 준 때뿐이고, 앞에 남은 수는 서버가 줄 때뿐이다.
 * 우리 서버의 에이전트는 「답하는 중」이다. 할 말이 없으면 `null`.
 */
export function askSay(formatMessage: FormatMessage, facts: AskTurns): AskSay | null {
  if (facts.phase === 'cut') return facts.offline ? still(formatMessage('directory.liveness.inactive')) : null;
  if (facts.stopped !== null) return still(formatMessage(facts.stopped === 'ended' ? 'quickAsk.turn.ended' : 'quickAsk.turn.silent'));
  if (facts.phase === 'rest') return null;
  if (facts.phase === 'late') return still(uncollectedWord(formatMessage), waitingReasonText(facts, formatMessage) ?? uncollectedReason(facts.liveness, formatMessage) ?? null);
  if (facts.ahead > 0) return still(formatMessage('quickAsk.turn.ahead', {count: facts.ahead}));
  if (facts.queued) return still(formatMessage('sidebar.now.queued'));
  if (facts.taken) return still(formatMessage('quickAsk.turn.taken'));
  if (facts.stage !== null) return {text: facts.stage, sub: null, dots: true, told: true};
  if (facts.slow) return still(formatMessage('quickAsk.turn.slow'));
  return {text: formatMessage('quickAsk.turn.waiting'), sub: null, dots: true, told: false};
}

/**
 * 하단 줄의 얼굴을 누르면 누구 앞에 서나: 안 본 것이 있는 쪽 → 보내지 못한 쪽 → 마지막에 시킨 하는 중인 쪽. 아무 일도 없으면 `null`(고른 에이전트).
 */
export function askDoor(book: AskBook): string | null {
  const {desks, facts, troubles} = book.read();
  const recent = Object.entries(desks).sort(([, a], [, b]) => b.sentAtMs - a.sentAtMs).map(([key]) => key);
  return (
    recent.find(key => facts[key]?.news === true) ??
    Object.keys(troubles)[0] ??
    recent.find(key => facts[key]?.unsent === true) ??
    recent[0] ??
    null
  );
}
