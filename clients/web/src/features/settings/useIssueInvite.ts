import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  createInvite,
  type CreatedInvite,
  type InviteInput,
} from "@momo/core/features/settings/api";
import { markStartCard } from "@/features/welcome/startCardsStore";

// =============================================================================
// Shared invite issue mutation (#2333).
//
// Settings `InviteSection` and onboarding S2 both POST the same
// `/v1/workspaces/{ws}/invites` route. The raw code arrives once; this hook
// holds it in component state so callers can render it and never log it.
// =============================================================================

export function useIssueInvite(workspaceId: string) {
  const client = useQueryClient();
  const [issued, setIssued] = useState<CreatedInvite | null>(null);
  const issuedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (issued && issuedRef.current) {
      issuedRef.current.focus({ preventScroll: true });
      issuedRef.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [issued]);

  const create = useMutation({
    mutationFn: (input: InviteInput) => createInvite(workspaceId, input),
    onSuccess: (result) => {
      setIssued(result);
      // 첫 대화의 「팀원 초대」 시작 카드는 링크를 만들면 끝남으로 접힌다(#6840, ADR-0193 D26). 카드가
      // 여는 곳은 설정 › 멤버와 초대 그대로라 끝남도 이 한 곳에서 적는다. 새로 들어온 사람이 아니면 쓰지 않는다.
      markStartCard(workspaceId, "invite", "done");
      void client.invalidateQueries({
        queryKey: ["settings", "invites", workspaceId],
      });
    },
  });

  const clearIssued = () => setIssued(null);

  return { issued, issuedRef, create, clearIssued };
}
