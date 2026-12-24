import { useState } from "react";
import { agentInviteJosa, type AgentInviteArrival } from "@momo/core/features/hostedAgents/agentInvite";
import { uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedListQuery } from "./hostedCredentialScope";
import { useEvictHostedAgent } from "./useEvictHostedAgent";
import { useAnswerInviteReuse } from "./useInviteNotices";

/**
 * 도착 줄의 「내보내기」 (시안 W3, ADR-0162 증보 18 IV-U10). 소유자 · 관리자에게만 서고, 그 연결이 살아 있는 동안만 선다:
 * 이미 내보냈거나 해제한 에이전트의 옛 줄에는 누를 것이 없다. 그래서 연결 목록(다른 화면과 같은 캐시)을 본다.
 */
export function AgentInviteEvict({ arrival, directory }: { arrival: AgentInviteArrival; directory: Directory }) {
  const { session, workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const viewer = memberFor(directory, session.member.id);
  const allowed = canCreateAgentNow(viewer !== null, session.member.kind, viewer?.role);
  const list = useGuardedCachedQuery({ ...hostedListQuery(workspaceId), enabled: allowed });
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const { busy, evict } = useEvictHostedAgent();
  const answerReuse = useAnswerInviteReuse();

  const connection = list.data?.find(
    (row) => uuidEq(row.agentMemberId, arrival.agentMemberId) && row.status === "active"
  );
  const name = memberFor(directory, arrival.agentMemberId)?.displayName ?? "";
  if (!allowed || connection === undefined || name === "") return null;

  return (
    <>
      {" · "}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        // 글줄 안에 서는 단추라 높이와 안쪽 여백 없이 글자만 선다(시안 W3).
        className="h-auto rounded-sm px-0 align-baseline hover:bg-transparent hover:underline"
        aria-label={formatMessage("hostedAgents.invite.evictAria", { name })}
        onClick={() => {
          setFailed(false);
          setOpen(true);
        }}
        data-testid="agent-invite-evict"
      >
        {formatMessage("hostedAgents.invite.evict")}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={formatMessage("hostedAgents.invite.evictTitle", { name, josa: agentInviteJosa(name) })}
        description={formatMessage("hostedAgents.invite.evictBody")}
        confirmLabel={formatMessage("hostedAgents.invite.evict")}
        busyLabel={formatMessage("hostedAgents.invite.evicting")}
        cancelLabel={formatMessage("common.action.cancel")}
        tone="destructive"
        busy={busy}
        error={failed ? formatMessage("hostedAgents.invite.evictFailed") : null}
        onConfirm={() => {
          void evict(connection.id).then((done) => {
            setFailed(!done);
            if (!done) return;
            answerReuse({ agentMemberId: arrival.agentMemberId });
            setOpen(false);
          });
        }}
        testId="agent-invite-evict-confirm"
      />
    </>
  );
}
