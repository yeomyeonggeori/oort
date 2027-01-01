import type {MailboxEntry} from '@momo/core/features/inbox/mailbox';
import type {FeedItem} from '@momo/core/features/inbox/model';
import type {HiddenVerdict} from '@momo/core/features/moderation/hidden';
import type {AgentRun} from '@momo/core/lib/api';
import {useCallback, useMemo} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {Mailbox} from '../inbox/useMailbox';
import {isBlocked, useHidden, useHiddenVerdict, type Said} from './hiddenContext';
import {askedBy, useHiddenText} from './useHiddenText';

// 받은함과 홈 카드의 줄에서 가린 글의 이름 · 얼굴 · 글 · 부탁한 사람을 비운다 (ADR-0241 D5). 줄의 자리 · 때 · 안 읽음은 그대로다.
//
// 그리는 자리마다 묻지 않고 줄을 만드는 곳에서 비운다: 줄 하나가 보이는 글과 낭독 이름과 결정 단추로 여러 번 쓰인다.

/** 줄은 언제나 같은 높이다: 빈 글이면 높이가 줄어 아래 줄이 올라온다. */
export const NO_WORDS = '\u00a0';

const markOf = (verdict: HiddenVerdict) => (verdict === 'blocked' ? {hiddenMark: 'blocked' as const} : {});

/**
 * 원장의 한 줄(승인 · 멘션). 말하는 글로 묻는다: 멘션은 그 글이고, 승인은 카드 글의 번호뿐이다(`said`가 없다). 승인은 차단해도 그대로라(D6) 부탁한
 * 사람의 이름만 빠진다.
 */
export function useMaskItem(): (item: FeedItem, messageId: string | undefined, said: Said | null) => FeedItem {
  const verdictOf = useHiddenVerdict();
  const {blocks} = useHidden();
  const text = useFormatMessage()('moderation.hidden.text');
  return useCallback(
    (item, messageId, said) => {
      const verdict = verdictOf(messageId, said);
      if (verdict === null) return item.onBehalfOf !== undefined && isBlocked(blocks, item.onBehalfOf) ? {...item, onBehalfOf: undefined} : item;
      return {...item, actor: text, actorMemberId: undefined, actorIsAgent: false, predicate: '', detail: undefined, note: undefined, managedBy: undefined, agentCall: undefined, hidden: true, ...markOf(verdict)};
    },
    [verdictOf, blocks, text],
  );
}

/** 실행의 제목은 에이전트를 부른 말이다. 부른 글이 가린 글이거나 시킨 사람을 내가 차단했으면 「가린 글」이고, 상태와 단계는 그대로다. */
export function useMaskRun(): (run: AgentRun) => AgentRun {
  const hiddenText = useHiddenText();
  return useCallback(
    run => {
      const title = run.input?.title;
      return typeof title === 'string' ? {...run, input: {...run.input, title: hiddenText(run.triggerMessageId, title, askedBy(run))}} : run;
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
      // 차단해도 처리할 일은 그대로다(D6).
      const verdict = verdictOf(entry.saidInMessageId ?? entry.messageId, entry.kind === 'task' ? null : {authorMemberId: entry.actorMemberId, refs: entry.refs});
      if (verdict === null) return entry;
      return {...entry, actor: text, actorMemberId: undefined, actorIsAgent: false, requester: undefined, preview: NO_WORDS, hidden: true, ...markOf(verdict)};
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
  const signals = useMemo(() => signalItems?.map(item => (verdictOf(item.messageId, null) === null ? item : {...item, summary: ''})), [signalItems, verdictOf]);
  // 가릴 목록을 처음 읽는 동안(길어도 1초)은 줄을 세우지 않고 읽는 중이라고 한다: 모두 「가린 글」로 섰다가 바뀌지 않게.
  if (!known) return {...mailbox, entries: [], mentionRenotify: null, signalItems: [], isLoading: true};
  return {...mailbox, entries: masked, mentionRenotify: renotify, signalItems: signals};
}
