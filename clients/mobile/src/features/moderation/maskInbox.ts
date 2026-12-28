import type {MailboxEntry} from '@momo/core/features/inbox/mailbox';
import type {FeedItem} from '@momo/core/features/inbox/model';
import type {AgentRun} from '@momo/core/lib/api';
import {useCallback, useMemo} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {Mailbox} from '../inbox/useMailbox';
import {useHidden, useHiddenVerdict} from './hiddenContext';
import {useHiddenText} from './useHiddenText';

// 받은함과 홈 카드의 줄에서 가린 글의 이름 · 얼굴 · 글 · 부탁한 사람을 비운다 (ADR-0241 D5). 줄의 자리 · 때 · 안 읽음은 그대로다.
//
// 그리는 자리마다 묻지 않고 줄을 만드는 곳에서 비운다: 줄 하나가 보이는 글과 낭독 이름과 결정 단추로 여러 번 쓰인다.

/** 줄은 언제나 같은 높이다: 빈 글이면 높이가 줄어 아래 줄이 올라온다. */
export const NO_WORDS = '\u00a0';

/** 원장의 한 줄(승인 · 멘션). 말하는 글의 번호로 묻는다: 승인은 카드 글, 멘션은 그 글이다. */
export function useMaskItem(): (item: FeedItem, messageId: string | undefined) => FeedItem {
  const verdictOf = useHiddenVerdict();
  const text = useFormatMessage()('moderation.hidden.text');
  return useCallback(
    (item, messageId) => {
      if (verdictOf(messageId) === null) return item;
      return {...item, actor: text, actorMemberId: undefined, actorIsAgent: false, predicate: '', detail: undefined, note: undefined, managedBy: undefined, agentCall: undefined, hidden: true};
    },
    [verdictOf, text],
  );
}

/** 실행의 제목은 에이전트를 부른 말이다. 부른 글이 가린 글이면 「가린 글」이고, 상태와 단계는 그대로다. */
export function useMaskRun(): (run: AgentRun) => AgentRun {
  const hiddenText = useHiddenText();
  return useCallback(
    run => {
      const title = run.input?.title;
      return typeof title === 'string' ? {...run, input: {...run.input, title: hiddenText(run.triggerMessageId, title)}} : run;
    },
    [hiddenText],
  );
}

function useMaskEntry(): (entry: MailboxEntry) => MailboxEntry {
  const verdictOf = useHiddenVerdict();
  const text = useFormatMessage()('moderation.hidden.text');
  return useCallback(
    entry => {
      // 처리할 일은 원장이 줄을 만들 때 이미 비웠다. 말한 글이 앵커와 다른 줄(내 글에 달린 답글)은 말한 글로 묻는다.
      if (verdictOf(entry.saidInMessageId ?? entry.messageId) === null) return entry;
      return {...entry, actor: text, actorMemberId: undefined, actorIsAgent: false, requester: undefined, preview: NO_WORDS, hidden: true};
    },
    [verdictOf, text],
  );
}

export function useMaskedMailbox(mailbox: Mailbox): Mailbox {
  const mask = useMaskEntry();
  const verdictOf = useHiddenVerdict();
  const known = useHidden().book !== null;
  const {entries, mentionRenotify, signalItems} = mailbox;
  const masked = useMemo(() => entries.map(mask), [entries, mask]);
  const renotify = useMemo(() => mentionRenotify && {...mentionRenotify, entry: mask(mentionRenotify.entry)}, [mentionRenotify, mask]);
  const signals = useMemo(() => signalItems?.map(item => (verdictOf(item.messageId) === null ? item : {...item, summary: ''})), [signalItems, verdictOf]);
  // 가릴 목록을 처음 읽는 동안(길어도 1초)은 줄을 세우지 않고 읽는 중이라고 한다: 모두 「가린 글」로 섰다가 바뀌지 않게.
  if (!known) return {...mailbox, entries: [], mentionRenotify: null, signalItems: [], isLoading: true};
  return {...mailbox, entries: masked, mentionRenotify: renotify, signalItems: signals};
}
