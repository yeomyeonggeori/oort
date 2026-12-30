import type {ApprovalWait} from '@momo/core/features/agents/workingSignal';
import {AGENT_CALL_ACTION} from '@momo/core/features/timeline/agentCall';
import {agentCardModel, approvalRunId} from '@momo/core/features/timeline/agentCardModel';
import type {Message} from '@momo/core/lib/api';
import {useMemo, useRef} from 'react';

import type {ApprovalGate, ApprovalReceipt} from './approvalGate';

// =============================================================================
// 지금 사람의 답을 기다리는 승인 (#8126).
//
// 무엇이 기다리는지는 승인 목록이 말한다. 그런데 막 선 카드는 목록을 다시 읽기까지(0.3초쯤) 목록에 없다. 그사이에는 카드가 말한다: 카드가 선 그 장에 맨 아래의
// 하는 일 줄이 걷히고 부른 글의 「승인 필요」가 선다.
//
// **목록을 읽고 난 뒤에는 목록만 믿는다.** 카드 글의 「대기」는 그때의 기록이라 이미 끝난 승인일 수 있다. 그래서 대화를 열 때 이미 있던 카드와 위로 올려 불러온 카드는
// 여기에 들지 않는다. 결정 단추는 이것을 읽지 않는다: 단추를 여는 것은 여전히 목록뿐이다(`approvalGate.ts`).
// =============================================================================

export interface FreshAsk extends ApprovalWait {
  approvalId: string;
}

/** 이 기기에서 방금 정한 승인인가. 목록은 다시 읽을 때까지 그것을 모른다. */
function decided(receipts: ReadonlyMap<string, ApprovalReceipt>, approvalId: string): boolean {
  const status = receipts.get(approvalId)?.status;
  return status !== undefined && status !== 'pending';
}

/** 목록이 아직 모르는 카드. `messages` 는 이 대화의 모든 글이다(스레드의 답까지). */
export function useFreshAsks(
  channelId: string,
  messages: readonly Message[],
  readAtMs: number,
): readonly FreshAsk[] {
  // 이 기기가 그 카드를 처음 본 때. 서버의 시각과 견주면 시계가 어긋난 만큼 틀린다.
  const book = useRef({channelId, top: null as number | null, met: new Map<string, number>()});
  if (book.current.channelId !== channelId) book.current = {channelId, top: null, met: new Map()};
  const cards = useMemo(() => {
    const {top, met} = book.current;
    const pending: FreshAsk[] = [];
    let last = top;
    for (const message of messages) {
      const live = top !== null && message.seq > top;
      if (last === null || message.seq > last) last = message.seq;
      if (message.type !== 'approval_request' || message.state === 'deleted') continue;
      const card = agentCardModel(message);
      if (card?.kind !== 'approval' || card.approvalId === null || card.status !== 'pending' || card.action?.id === AGENT_CALL_ACTION) continue;
      if (live && !met.has(card.approvalId)) met.set(card.approvalId, Date.now());
      if (!met.has(card.approvalId)) continue;
      pending.push({
        approvalId: card.approvalId, channelId: message.channelId, requestedBy: message.authorMemberId, runId: approvalRunId(message) ?? undefined,
        ...(card.expiresAtMs === undefined ? {} : {expiresAtMs: card.expiresAtMs}),
      });
    }
    book.current.top = last;
    return pending;
  }, [messages]);
  return useMemo(() => {
    const fresh = cards.filter(({approvalId}) => (book.current.met.get(approvalId) ?? 0) > readAtMs);
    return fresh.length === 0 ? NONE : fresh;
  }, [cards, readAtMs]);
}
const NONE: readonly FreshAsk[] = [];

/**
 * 기다리는 승인의 id 들. 기한이 지난 것(코어 `applyApprovalWaits` 와 같다)과 방금 정한 것은 목록에 남아 있어도 기다림이 아니다. 판정 시각은 에이전트의 말이 흐르는 동안 계속
 * 바뀌므로, 든 것이 같으면 같은 객체를 준다: 아니면 목록 전체가 그 박자로 다시 그려진다.
 */
export function useAskingIds(gates: ReadonlyMap<string, ApprovalGate>, fresh: readonly FreshAsk[], receipts: ReadonlyMap<string, ApprovalReceipt>, nowMs: number): ReadonlySet<string> {
  const waits = (id: string, expiresAtMs: number | null | undefined) => (expiresAtMs == null || expiresAtMs > nowMs) && !decided(receipts, id);
  const ids = [
    ...[...gates].flatMap(([id, {expiresAtMs}]) => (waits(id, expiresAtMs) ? [id] : [])),
    ...fresh.flatMap(({approvalId, expiresAtMs}) => (waits(approvalId, expiresAtMs) ? [approvalId] : [])),
  ].join(' ');
  return useMemo(() => new Set(ids === '' ? [] : ids.split(' ')), [ids]);
}
