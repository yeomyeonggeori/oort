import {fetchMessages, openDirectMessage, type RosterMember} from '@momo/core/lib/api';
import {openDmErrorMessage} from '@momo/core/features/directory/model';
import {unreadFor} from '@momo/core/features/workspace/directory';
import {useCallback, useRef, useState} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {sendLineSend} from '../conversation/sendLine';
import {useReadStates, useRememberOpenedDm} from '../workspace/queries';

// =============================================================================
// 바로 시키기의 보내기 — 폰 (#8125). 웹 `features/quickAsk/useQuickAsk.ts` 와 같은 규칙이다.
//
// 새 길은 없다: 메인 에이전트와의 1:1 을 열고(있으면 그 대화) 보통 메시지를 앱의 보내기 줄에 세운다. 다시 보내기 · 오프라인 · 같은
// 열쇠의 멱등성이 대화와 같다. 대화를 여는 요청이 날아가는 사이 시트가 닫혀도 글은 그대로 나간다.
// =============================================================================

export interface AskSession {
  readonly agent: RosterMember;
  /** 1:1 대화. 여는 중이면 `null`. */
  readonly channelId: string | null;
  /** 이 시트가 보여 줄 첫 글의 바로 앞. 그 앞의 옛 대화는 여기 서지 않는다. */
  readonly floorSeq: number;
  /** 시키기 전에 안 읽은 글이 있었거나 모른다. 그러면 시트가 읽음을 앞으로 옮기지 않는다: 여기 보이지 않는 글이다. */
  readonly hadUnread: boolean;
  /** 이 시트에서 시킨 말, 차례대로. */
  readonly asks: readonly string[];
  /** 그 말들의 보내기 열쇠. 이 대화에 남아 있던 옛 못 보낸 글과 가른다. */
  readonly sendIds: readonly string[];
}

export interface QuickAsk {
  readonly session: AskSession | null;
  /** 대화를 열지 못했다. 쓴 말은 입력칸으로 돌아간다. */
  readonly error: string | null;
  /** 보낸다. 대화를 열지 못하면 거짓이다. */
  ask: (agent: RosterMember, text: string) => Promise<boolean>;
  /** 시트가 지금까지 본 가장 새 글. 다음 글의 메아리를 옛 같은 말과 가른다. */
  noteNewest: (seq: number) => void;
}

export function useQuickAsk(): QuickAsk {
  const {workspaceId, member} = useSession();
  const memberId = member.id;
  const formatMessage = useFormatMessage();
  const rememberOpenedDm = useRememberOpenedDm(workspaceId);
  const reads = useReadStates(workspaceId);
  const readsRef = useRef(reads.byChannel);
  readsRef.current = reads.byChannel;
  const [current, setCurrent] = useState<AskSession | null>(null);
  const currentRef = useRef<AskSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const newestRef = useRef(0);

  const put = useCallback((next: AskSession | null) => {
    currentRef.current = next;
    setCurrent(next);
  }, []);

  const post = useCallback(
    (clientMsgId: string, channelId: string, body: string, sinceSeq: number) =>
      sendLineSend(workspaceId, {
        clientMsgId,
        channelId,
        authorMemberId: memberId,
        body,
        createdAtMs: Date.now(),
        sinceSeq,
        status: 'sending',
      }),
    [workspaceId, memberId],
  );

  const ask = useCallback(
    async (agent: RosterMember, text: string): Promise<boolean> => {
      const body = text.trim();
      const open = currentRef.current;
      if (body === '') return false;
      setError(null);
      const sendId = crypto.randomUUID();
      if (open !== null) {
        // 대화를 여는 중에는 두 번째 글을 받지 않는다. 부르는 쪽이 글을 그대로 둔다.
        if (open.channelId === null) return false;
        put({...open, asks: [...open.asks, body], sendIds: [...open.sendIds, sendId]});
        post(sendId, open.channelId, body, newestRef.current);
        return true;
      }
      const first: AskSession = {agent, channelId: null, floorSeq: 0, hadUnread: false, asks: [body], sendIds: [sendId]};
      put(first);
      try {
        const {channel} = await openDirectMessage(workspaceId, agent.id);
        rememberOpenedDm(channel);
        const read = unreadFor(readsRef.current, channel.id);
        const newest = await fetchMessages(workspaceId, channel.id, {limit: 1}).then(
          page => page.messages.reduce((top, message) => Math.max(top, message.seq), 0),
          () => 0,
        );
        const floorSeq = Math.max(newest, read?.latestSeq ?? 0);
        post(sendId, channel.id, body, floorSeq);
        newestRef.current = floorSeq;
        // 읽음 기록이 없거나 방금 읽은 글보다 뒤처졌으면 모르는 것이다: 안 읽은 글이 있었다고 본다.
        const hadUnread = (read?.unreadCount ?? 0) > 0 || newest > (read?.latestSeq ?? 0);
        put({...first, channelId: channel.id, floorSeq, hadUnread});
        return true;
      } catch (failure) {
        put(null);
        setError(openDmErrorMessage(formatMessage, failure, agent.displayName));
        return false;
      }
    },
    [formatMessage, post, put, rememberOpenedDm, workspaceId],
  );

  const noteNewest = useCallback((seq: number) => {
    newestRef.current = Math.max(newestRef.current, seq);
  }, []);

  return {session: current, error, ask, noteNewest};
}
