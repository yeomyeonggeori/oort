import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  agoWords,
  caseWhere,
  endedByMyPress,
  fetchCase,
  fetchCaseFile,
  pressCase,
  pressRefusal,
  PRESS_REFUSAL_KEYS,
  type CasePress,
  type CaseSeen,
  type DeskCase,
} from "@momo/core/features/moderation/desk";
import { deskKey } from "@momo/core/features/moderation/deskList";
import type { RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { readAsDataUrl } from "@/features/attachments/content";
import { memberFor, rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// 사건 하나를 읽고 끝낸다 (ADR-0241 D7).
//
// 읽는 것이 「열어 본 것」이다: 부르는 쪽이 화면에 보인 뒤에만 `open`을 켠다(`useSeen`). 누가 바꾸면 개인 통로의 신호로 `HiddenProvider`가
// `deskKey` 아래를 모두 다시 읽힌다. 그때도 지금 화면에 서 있는 것만 읽는다.
// =============================================================================

export function useCase(id: string, open: boolean) {
  const { workspaceId, session } = useSession();
  return useGuardedCachedQuery({
    queryKey: [...deskKey(workspaceId, session.member.id), "case", id],
    queryFn: () => fetchCase(workspaceId, id),
    enabled: open,
    // 다시 읽다 끊겨도 펴 둔 카드를 거두지 않는다. 더는 볼 수 없다는 답(404)이면 거둔다.
    keepPrevious: true,
  });
}

/** 사건이 쥔 그림. 보안 정책이 `blob:`을 막아서 `data:`로 그린다. */
export function useCaseImage(caseId: string, fileId: string | undefined) {
  const { workspaceId, session } = useSession();
  return useGuardedCachedQuery({
    queryKey: [...deskKey(workspaceId, session.member.id), "file", caseId, fileId],
    queryFn: async ({ signal }) => readAsDataUrl(await fetchCaseFile(workspaceId, caseId, fileId!, signal)),
    enabled: fileId !== undefined,
    // 사본은 바뀌지 않는다.
    staleTime: Infinity,
  });
}

/** 신고된 사람의 지금 명부 줄. 나간 사람이면 없다. */
export function useWhose(c: DeskCase): RosterMember | null {
  const { workspaceId } = useSession();
  return memberFor(useDirectory(workspaceId).directory, c.whose.memberId) ?? null;
}

/** 「1:1 대화 · 어제 신고」. */
export function useCaseLine(c: DeskCase): string {
  const locale = useLocaleService();
  const t = locale.formatMessage;
  return t("moderation.desk.head", { where: caseWhere(t, c), when: agoWords(locale, c.openedAtMs, Date.now()) });
}

/** 이 사건이 어떻게 끝났나. `mine`이면 내가 누른 것이고, 아니면 남이 먼저 끝냈다. */
export interface CaseEnd {
  mine: boolean;
  outcome: string;
  by?: string;
}

export function useCasePress(c: DeskCase, seen: CaseSeen, onEnd: (end: CaseEnd) => void) {
  const { workspaceId, session } = useSession();
  const me = session.member.id;
  const client = useQueryClient();
  const { mutate, isPending, variables, error, reset } = useMutation({
    // 끊긴 채 누른 것이 멈춰 있다가 이어진 뒤에 혼자 나가지 않는다.
    networkMode: "always",
    mutationFn: async (press: CasePress): Promise<CaseEnd | null> => {
      try {
        const outcome = await pressCase(workspaceId, c.id, press, seen);
        return press.action === "note" || outcome === null ? null : { mine: true, outcome };
      } catch (failure) {
        if (pressRefusal(failure) !== "closed") throw failure;
        // 남이 먼저 끝냈거나, 답을 못 받아 다시 누른 내 것이 벌써 되어 있다. 다시 읽어서 가른다.
        const now = await fetchCase(workspaceId, c.id);
        if (now.outcome === null || now.outcome === c.outcome) throw failure;
        return { mine: endedByMyPress(now, press, me), outcome: now.outcome, by: now.ended?.by?.name };
      }
    },
    onSuccess: (end, press) => {
      if (press.action === "remove_member") void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
      if (end !== null) onEnd(end);
    },
    // 메모는 보일 때까지 기다린다: 적은 말이 칸에서 사라지고 잠시 아무 데도 없지 않게.
    onSettled: (_end, _error, press) => {
      const again = client.invalidateQueries({ queryKey: deskKey(workspaceId, me) });
      return press.action === "note" ? again : undefined;
    },
  });
  const refusal = error === null ? null : pressRefusal(error);
  return {
    press: mutate,
    /** 지금 보내고 있는 것. */
    sending: isPending ? variables.action : null,
    /** 안 된 까닭의 말. 메모는 끝내는 일이 아니라서 제 말이 있다. */
    failure: refusal === null ? null : variables!.action === "note" && refusal !== "missing" ? ("moderation.desk.noteFailed" as const) : PRESS_REFUSAL_KEYS[refusal === "closed" ? "retry" : refusal],
    reset,
  };
}
