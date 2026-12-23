import { useEffect, useRef } from "react";
import type { ServerWorkConfirmation } from "@momo/core/features/inbox/serverInbox";
import { useSession } from "@/app/session";
import { useWorkMoves, type Moved, type WorkMoves } from "@/features/projects/useWorkSteps";
import { SETTLED_KEY } from "@/features/projects/WorkConfirm";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 인박스에서 업무의 확인에 답하기 (#8202). 읽기(`useWorkConfirmations`)는 앱의 첫 묶음에 들어서, 업무 화면의 부품을 쓰는 것은 여기로 가른다.

/** 답하는 데 드는 것. 확인할 사람은 나다: 서버가 내 확인만 골라 준다. */
export const movedOf = (row: ServerWorkConfirmation, me: string): Moved =>
  ({ number: row.number, projectId: row.projectId, flow: { stepId: row.stepId, reviewerMemberId: me, halt: null } });

/** 인박스에서 답하기. 답과 줄이 빠진 목록은 한꺼번에 올 수 있어서, 지금 선 줄이 아니라 서 있던 줄마다 한 번 말한다. */
export function useWorkConfirmMoves(rows: readonly ServerWorkConfirmation[], onSettled: (text: string) => void): WorkMoves {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const moves = useWorkMoves(workspaceId);
  const waiting = useRef(new Map<string, ServerWorkConfirmation>());
  const said = useRef(new Set<string>());
  useEffect(() => {
    for (const row of rows) if (!said.current.has(row.stepId)) waiting.current.set(row.stepId, row);
    for (const [stepId, row] of waiting.current) {
      const as = moves.settled(movedOf(row, session.member.id));
      if (as === null) continue;
      waiting.current.delete(stepId);
      said.current.add(stepId);
      onSettled(formatMessage(SETTLED_KEY[as]));
    }
  });
  return moves;
}
