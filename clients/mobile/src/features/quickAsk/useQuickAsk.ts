import {fetchMessages, openDirectMessage, type RosterMember} from '@momo/core/lib/api';
import {openDmErrorMessage} from '@momo/core/features/directory/model';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {unreadFor, type Directory} from '@momo/core/features/workspace/directory';
import {useCallback, useEffect, useMemo, useRef} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {accountStage} from '../../session/accountMove';
import {useSession} from '../../session/useSession';
import {accountHere, captureSlotGeneration} from '../../storage/secureSession';
import {keepSendOfAuthor} from '../conversation/failedSends';
import {consentLine} from '../aiConsent/consentLine';
import {sendLineSend} from '../conversation/sendLine';
import {useDirectory, useReadStates, useRememberOpenedDm} from '../workspace/queries';
import {askScope, createAskBook, deskKey, openAskBook, returnAsk, type AskBook, type AskSession} from './askBook';

// =============================================================================
// 바로 시키기의 보내기 — 폰 (#8125). 웹 `features/quickAsk/useQuickAsk.ts` 와 같은 규칙이다.
//
// 새 길은 없다: 고른 에이전트와의 1:1 을 열고(있으면 그 대화) 보통 메시지를 앱의 보내기 줄에 세운다. 다시 보내기 · 오프라인 · 같은
// 열쇠의 멱등성이 대화와 같다. 바깥에서 연결한 에이전트도 이 길이다: 일하는 중에 또 시켜도 거절되지 않고 차례를 기다린다(일을 「맡기는」
// 길은 하나만 받는다).
//
// 셸이 든다(#8126): 대화를 여는 요청이 날아가는 사이 층이 닫혀도 글은 그대로 나가고, 다시 열면 그 일이 선다. 로그아웃하거나 워크스페이스를
// 옮기면 아직 나가지 않은 글은 보내지 않는다. 다른 계정으로 옮긴 것이면 그 글은 시킨 사람의 1:1 에 못 보낸 글로 남고, 1:1 을 열지도 못했으면 그 사람의 쓰던 말로
// 돌아간다(#4289).
// =============================================================================

export interface QuickAsk {
  /** 시킨 일과 쓰던 말. */
  readonly book: AskBook;
  /** 명부. 셸이 이미 받아 둔 것이라 층의 첫 그림부터 누구에게 시키는지 안다(층이 새로 읽으면 첫 그림에는 비어 있어 자판이 뜨지 않는다). */
  readonly directory: Directory;
  readonly rosterSettled: boolean;
  /** 보낸다. 나가지 못하면 거짓이고, 쓴 말은 쓰던 말의 자리로 돌아간다. */
  ask: (agent: RosterMember, text: string, preparedId?: string) => Promise<boolean>;
}

export function useQuickAsk(): QuickAsk {
  const {workspaceId, member} = useSession();
  const memberId = member.id;
  const formatMessage = useFormatMessage();
  const {directory, isPending} = useDirectory(workspaceId);
  const rememberOpenedDm = useRememberOpenedDm(workspaceId);
  const reads = useReadStates(workspaceId);
  const readsRef = useRef(reads.byChannel);
  readsRef.current = reads.byChannel;
  const scope = askScope(workspaceId, memberId);
  const book = useMemo(() => createAskBook(scope), [scope]);
  /** 지금 이 앱의 자리. 떠난 자리의 늦은 일은 여기에 손대지 못한다. */
  const here = useRef<AskBook | null>(book);
  useEffect(() => {
    here.current = book;
    // 옮기느라 내려가는 것이고 그 계정이 이 폰에 남아 있을 때만 쓰던 말을 맡긴다.
    const close = openAskBook(book, () => accountStage().down && accountHere(workspaceId, memberId));
    return () => {
      here.current = null;
      close();
    };
  }, [book, workspaceId, memberId]);

  const rowOf = useCallback(
    (clientMsgId: string, channelId: string, body: string, sinceSeq: number | null): PendingMessage => ({
      clientMsgId,
      channelId,
      authorMemberId: memberId,
      body,
      createdAtMs: Date.now(),
      sinceSeq,
      status: 'sending',
    }),
    [memberId],
  );
  const post = useCallback(
    (...row: Parameters<typeof rowOf>) => {
      consentLine.bind(row[0], row[1]);
      sendLineSend(workspaceId, rowOf(...row));
    },
    [workspaceId, rowOf],
  );

  const ask = useCallback(
    async (agent: RosterMember, text: string, preparedId?: string): Promise<boolean> => {
      const body = text.trim();
      if (body === '') return false;
      const key = deskKey(agent);
      const open = book.read().desks[key];
      const sendId = preparedId ?? crypto.randomUUID();
      if (open !== undefined) {
        // 대화를 여는 중에는 두 번째 글을 받지 않는다. 층이 그동안 보내기를 끄고 쓰던 말을 그대로 둔다.
        if (open.channelId === null) return false;
        book.desk(key, {...open, asks: [...open.asks, body], sendIds: [...open.sendIds, sendId], sentAtMs: Date.now()});
        post(sendId, open.channelId, body, book.newest.get(key) ?? open.floorSeq);
        return true;
      }
      const first: AskSession = {
        agent,
        channelId: null,
        floorSeq: 0,
        hadUnread: false,
        asks: [body],
        sendIds: [sendId],
        sentAtMs: Date.now(),
      };
      book.desk(key, first);
      /** 이 일의 자리가 아직 그대로인가. 층이 다른 에이전트를 보여 주고 있어도 제 자리에 적는다. */
      const mine = () => book.read().desks[key] === first;
      let room: string | null = null;
      /** 답을 기다리는 사이 이 자리를 떠났다. 남은 걸음은 지금 보는 계정의 토큰으로 나가므로 하지 않고, 시킨 말만 남긴다. */
      const holds = captureSlotGeneration();
      const left = () => {
        if (!holds()) return true;
        if (here.current === book) return false;
        if (room !== null) keepSendOfAuthor(workspaceId, rowOf(sendId, room, body, null));
        return true;
      };
      try {
        const {channel, created} = await openDirectMessage(workspaceId, agent.id);
        if (!holds()) return false;
        rememberOpenedDm(channel);
        room = channel.id;
        if (left()) return false;
        const read = unreadFor(readsRef.current, channel.id);
        // 어디까지가 옛 대화인지 모르면 보내지 않는다: 바닥을 0 으로 치면 옛 말과 옛 승인 카드가 방금 시킨 일처럼 서고, 그 「승인」이 눌린다. 방금 생긴
        // 대화에는 옛 말이 없다.
        const newest = await fetchMessages(workspaceId, channel.id, {limit: 1}).then(
          page => page.messages.reduce((top, message) => Math.max(top, message.seq), 0),
          (failure: unknown) => {
            if (created) return 0;
            throw failure;
          },
        );
        if (left()) return false;
        const floorSeq = Math.max(newest, read?.latestSeq ?? 0);
        post(sendId, channel.id, body, floorSeq);
        if (mine()) {
          book.newest.set(key, floorSeq);
          // 읽음 기록이 없거나 방금 읽은 글보다 뒤처졌으면 모르는 것이다: 안 읽은 글이 있었다고 본다.
          const hadUnread = (read?.unreadCount ?? 0) > 0 || newest > (read?.latestSeq ?? 0);
          book.desk(key, {...first, channelId: channel.id, floorSeq, hadUnread});
        }
        return true;
      } catch (failure) {
        const why = openDmErrorMessage(formatMessage, failure, agent.displayName);
        if (left()) {
          // 1:1 을 열지 못했으니 못 보낸 글로 둘 대화도 없다.
          if (room === null && holds() && accountHere(workspaceId, memberId)) returnAsk(scope, agent, why, body);
        } else if (mine()) book.fail(agent, why, body);
        return false;
      }
    },
    [book, formatMessage, memberId, post, rememberOpenedDm, rowOf, scope, workspaceId],
  );

  return useMemo(() => ({book, directory, rosterSettled: !isPending, ask}), [book, directory, isPending, ask]);
}
