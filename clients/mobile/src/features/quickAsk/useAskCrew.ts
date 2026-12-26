import type {RosterMember} from '@momo/core/lib/api';
import {useMemo, useSyncExternalStore} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {AskBook} from './askBook';
import {askSay} from './askSay';

/** 하단 줄에서 고개를 내밀 에이전트 하나. */
export interface AskMate {
  readonly key: string;
  readonly agent: RosterMember;
  readonly state: 'work' | 'wait' | 'late';
}

export interface AskCrew {
  /** 층이 열려 있다: 고개를 내밀지 않는다. */
  readonly out: boolean;
  /** 지금 일하거나 기다리는 에이전트, 시킨 차례대로. */
  readonly mates: readonly AskMate[];
  /** 안 본 답이 온 에이전트. */
  readonly answered: ReadonlySet<string>;
  /** 안 본 것이 있다: 새 답 · 가지 못함 · 답 없이 멈춤 · 보내지 못함. */
  readonly dot: boolean;
  /** 화면을 읽어 주는 기능에 단추 이름 뒤로 이어 주는 말. 눈에 보이는 것과 같은 사실이다. */
  readonly words: string;
}

/** 시킨 일들을 하단 줄이 그릴 수 있는 모습으로. 층과 같은 사실(`facts`)을 읽으므로 두 곳이 다른 말을 하지 않는다. */
export function useAskCrew(book: AskBook): AskCrew {
  const formatMessage = useFormatMessage();
  // 쓰던 말이 바뀔 때는 다시 그리지 않는다.
  const desks = useSyncExternalStore(book.subscribe, () => book.read().desks);
  const facts = useSyncExternalStore(book.subscribe, () => book.read().facts);
  const troubles = useSyncExternalStore(book.subscribe, () => book.read().troubles);
  const out = useSyncExternalStore(book.subscribe, () => book.read().at !== null);
  return useMemo(() => {
    const mates: AskMate[] = [];
    const answered = new Set<string>();
    const words: string[] = [];
    let dot = false;
    for (const [key, {agent}] of Object.entries(desks).sort(([, a], [, b]) => a.sentAtMs - b.sentAtMs)) {
      const known = facts[key];
      // 막 시켜 아직 읽기 전이면 하는 중이다.
      const phase = known?.phase ?? 'work';
      if (phase === 'work' || phase === 'wait' || phase === 'late') mates.push({key, agent, state: phase});
      if (known === undefined) continue;
      const say = known.unsent ? formatMessage('workItems.flow.sendFailed') : askSay(formatMessage, known)?.text;
      if (say !== undefined && (phase !== 'rest' || known.news)) words.push(formatMessage('quickAsk.bar.doing', {name: agent.displayName, doing: say}));
      if (known.unseen && known.answered) {
        answered.add(key);
        words.push(formatMessage('quickAsk.bar.doing', {name: agent.displayName, doing: formatMessage('quickAsk.bar.answer')}));
      }
      dot = dot || known.news;
    }
    for (const {agent, message} of Object.values(troubles)) {
      dot = true;
      words.push(message ?? formatMessage('quickAsk.bar.doing', {name: agent.displayName, doing: formatMessage('workItems.flow.sendFailed')}));
    }
    return {out, mates, answered, dot: dot && !out, words: words.join(', ')};
  }, [desks, facts, troubles, out, formatMessage]);
}
