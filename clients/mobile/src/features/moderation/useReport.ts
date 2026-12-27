import {checkReport, reportRefusal, sendReport, type ReportOutcome, type ReportReason, type ReportRefusal, type ReportTarget} from '@momo/core/features/moderation/report';
import {useMutation} from '@tanstack/react-query';
import {useEffect, useState} from 'react';

import {useSession} from '../../session/useSession';

// =============================================================================
// 신고 하나 (ADR-0241 D2 · D11). 글의 한 장(`MessageReport`)과 프로필의 한 장(`MemberReport`)이 같은 것을 쓴다.
//
// 서면 먼저 이름을 가리는 신고인지 묻고(`check`), 답이 오기 전에는 보낼 수 없다. 적는 칸은 「기타」이면서 이름을 보이는 신고일 때만 있다:
// 이름을 가리는 신고에서는 쓴 말로 누구인지 드러난다.
//
// 끊긴 채 누른 것은 바로 안 됐다고 한다(`networkMode`). 멈춰 있다가 이어진 뒤에 혼자 나가지 않는다.
// =============================================================================

export interface Report {
  /** `undefined`는 아직 모른다: 묻는 중이거나 못 물었다. */
  nameHidden: boolean | undefined;
  ask(): void;
  reason: ReportReason | null;
  pick(reason: ReportReason): void;
  note: string;
  setNote(note: string): void;
  noteOpen: boolean;
  /** 거절의 까닭. `retry`만 다시 해 볼 수 있다. */
  refusal: ReportRefusal | null;
  /** 지금 누르면 나간다. */
  ready: boolean;
  sending: boolean;
  send(): void;
  outcome: ReportOutcome | null;
}

/** `onDone`은 답을 받은 순간 한 번 불린다. 볼 사람이 없었던 신고도 답이다. 화면을 먼저 닫았어도 불린다. */
export function useReport(target: ReportTarget, onDone?: () => void): Report {
  const {workspaceId} = useSession();
  const [reason, pick] = useState<ReportReason | null>(null);
  const [note, setNote] = useState('');
  const {mutate: ask, ...check} = useMutation({networkMode: 'always', mutationFn: () => checkReport(workspaceId, target)});
  const {mutate, ...post} = useMutation({
    networkMode: 'always',
    mutationFn: (picked: ReportReason) => sendReport(workspaceId, target, picked, note),
    onSuccess: onDone,
  });
  useEffect(() => ask(), [ask]);

  const nameHidden = check.data?.nameHidden;
  const failed = check.error ?? post.error;
  const refusal = failed === null ? null : reportRefusal(failed);
  const ready = nameHidden !== undefined && reason !== null && !post.isPending && (refusal === null || refusal === 'retry');
  return {
    nameHidden,
    ask,
    reason,
    pick,
    note,
    setNote,
    noteOpen: reason === 'other' && nameHidden === false,
    refusal,
    ready,
    sending: post.isPending,
    send: () => {
      if (ready) mutate(reason);
    },
    outcome: post.data ?? null,
  };
}
