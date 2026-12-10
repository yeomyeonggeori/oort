import {isFailedRow} from '@momo/core/features/connection/sendFailure';
import type {PendingMessage} from '@momo/core/features/timeline/model';

// =============================================================================
// 보내지 못한 글이 여럿일 때의 알약을 어디에 세우나 (#5222 → #6838, 보내기 시안 3판 P-8).
//
// 실패한 글이 **둘 이상**일 때만, **마지막 실패 줄 아래에 한 번만** 선다(웹과 같은 자리 — 줄마다 달면 같은 단추가 줄 수만큼 되풀이된다).
// 한 줄뿐이면 그 줄의 아이콘 둘이면 충분하다. 알약은 「N개를 보내지 못했어요」 + 「M개 모두 다시 보내기」 + 「모두 지우기」이고, 거절된 글은
// 다시 보내도 같은 답이라 M에 세지 않는다. 순수 판정이라 시험이 화면 없이 잰다.
// =============================================================================

/** 이 개수부터 알약이 선다(감사 문서 §6.1 W4: 「2개 이상이면」). */
const RESEND_ALL_MIN = 2;

export interface ResendAllOffer {
  /** 이 줄 **아래에** 알약이 선다: 보낸 순서로 가장 나중에 실패한 줄의 멱등 키. */
  anchorId: string;
  /** 실패한 글의 수(N). */
  count: number;
  /** 다시 보낼 수 있는 글의 수(M) — 거절된 글을 뺀다. */
  resendable: number;
}

export function resendAllOffer(
  pending: readonly PendingMessage[] | undefined,
  rejected?: (clientMsgId: string) => boolean,
): ResendAllOffer | null {
  const failed = (pending ?? []).filter(isFailedRow);
  if (failed.length < RESEND_ALL_MIN) return null;
  const last = failed.reduce((latest, row) =>
    row.createdAtMs >= latest.createdAtMs ? row : latest,
  );
  const resendable = failed.filter(row => rejected?.(row.clientMsgId) !== true).length;
  return {anchorId: last.clientMsgId, count: failed.length, resendable};
}
