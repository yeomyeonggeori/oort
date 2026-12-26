import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { InviteInput } from "@momo/core/features/settings/api";
import { issueInvite, type IssuedInvite } from "@momo/core/features/settings/inviteShare";
import { useSession } from "@/app/session";
import { markStartCard } from "@/features/welcome/startCardsStore";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";

// =============================================================================
// Shared invite issue mutation (#2333).
//
// Settings `InviteSection`, the member tab's 멤버 추가 and onboarding S2 all POST
// the same `/v1/workspaces/{ws}/invites` route. The raw code arrives once; this
// hook holds it in component state so callers can render it and never log it.
// Nothing else keeps it: the mutation leaves the query cache with its caller
// (`gcTime: 0`), so a closed window leaves no code behind (ADR-0243 D10).
// =============================================================================

export function useIssueInvite(workspaceId: string) {
  const client = useQueryClient();
  const { context } = useLocaleService();
  const [issued, setIssued] = useState<IssuedInvite | null>(null);
  const issuedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (issued && issuedRef.current) {
      issuedRef.current.focus({ preventScroll: true });
      issuedRef.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [issued]);

  const create = useMutation({
    // 카드의 말은 지금 화면의 언어와 시간대다: 이 창이 그 카드를 미리 보여 준다(ADR-0243 D2).
    mutationFn: (input: InviteInput) =>
      issueInvite(workspaceId, input, { locale: context.messageLocale, timeZone: context.timeZone }),
    gcTime: 0,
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

/** 초대를 만드는 사람: 「관리자」를 고를 수 있는지와 카드에 실릴 이름. 이름은 로그인 때 받은 것보다 명부의 것이 새것이다. */
export function useInviteMaker(workspaceId: string) {
  const { session } = useSession();
  const { directory } = useDirectory(workspaceId);
  const self = memberFor(directory, session.member.id);
  return { role: self?.role, name: self?.displayName ?? session.member.displayName };
}
