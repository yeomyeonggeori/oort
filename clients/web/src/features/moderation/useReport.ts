import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { checkReport, reportRefusal, sendReport, type ReportOutcome, type ReportReason, type ReportRefusal, type ReportTarget } from "@momo/core/features/moderation/report";
import { useSession } from "@/app/session";

// =============================================================================
// 신고 하나 (ADR-0241 D2 · D11). 글의 한 장(`ReportCard`)과 프로필 창의 단계가 같은 것을 쓴다.
//
// 서면 먼저 이름을 가리는 신고인지 묻고(`check`), 답이 오기 전에는 보낼 수 없다. 적는 칸은 「기타」이면서 이름을 보이는 신고일 때만 있다:
// 이름을 가리는 신고에서는 쓴 말로 누구인지 드러난다.
//
// 끊긴 채 누른 것은 바로 안 됐다고 한다(`networkMode`). 멈춰 있으면 보내는 중인 창이라 닫히지 않고, 이어진 뒤에 혼자 나간다.
// =============================================================================

export interface Report {
  /** `undefined`는 아직 모른다: 묻는 중이거나 못 물었다. */
  nameHidden: boolean | undefined;
  asking: boolean;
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

/** 창이 읽는 깃발에 옮겨 적는다: 보내는 동안에는 Esc와 바깥 누름이 창을 닫지 않는다. */
export function useSendingFlag(flag: { current: boolean }, sending: boolean): void {
  useEffect(() => {
    flag.current = sending;
    return () => void (flag.current = false);
  }, [flag, sending]);
}

/** `onDone`은 답을 받은 순간 한 번 불린다. 볼 사람이 없었던 신고도 답이다. 창을 먼저 닫았어도 불린다. */
export function useReport(target: ReportTarget, onDone?: (outcome: ReportOutcome) => void): Report {
  const { workspaceId } = useSession();
  const [reason, pick] = useState<ReportReason | null>(null);
  const [note, setNote] = useState("");
  const { mutate: ask, ...check } = useMutation({ networkMode: "always", mutationFn: () => checkReport(workspaceId, target) });
  const { mutate, ...post } = useMutation({
    networkMode: "always",
    mutationFn: (picked: ReportReason) => sendReport(workspaceId, target, picked, note),
    onSuccess: onDone,
  });
  useEffect(() => ask(), [ask]);

  const nameHidden = check.data?.nameHidden;
  const noteOpen = reason === "other" && nameHidden === false;
  const failed = check.error ?? post.error;
  const refusal = failed === null ? null : reportRefusal(failed);
  const ready = nameHidden !== undefined && reason !== null && !post.isPending && (refusal === null || refusal === "retry");
  return {
    nameHidden,
    asking: nameHidden === undefined && check.error === null,
    ask,
    reason,
    pick,
    note,
    setNote,
    noteOpen,
    refusal,
    ready,
    sending: post.isPending,
    send: () => {
      if (ready) mutate(reason);
    },
    outcome: post.data ?? null,
  };
}
