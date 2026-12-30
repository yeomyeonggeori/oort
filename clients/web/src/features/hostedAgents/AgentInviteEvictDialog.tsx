import { useState } from "react";
import { agentInviteJosa } from "@momo/core/features/hostedAgents/agentInvite";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEvictHostedAgent } from "./useEvictHostedAgent";
import { useAnswerInviteReuse } from "./useInviteNotices";

/** 도착 줄의 「내보내기」가 여는 확인 창. */
export function AgentInviteEvictDialog({
  open,
  onOpenChange,
  name,
  agentMemberId,
  connectionId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  agentMemberId: string;
  connectionId: string;
}) {
  const formatMessage = useFormatMessage();
  const [failed, setFailed] = useState(false);
  const { busy, evict } = useEvictHostedAgent();
  const answerReuse = useAnswerInviteReuse();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        // 앞 시도의 실패 문장은 다음 열기까지 따라오지 않는다.
        if (!next) setFailed(false);
        onOpenChange(next);
      }}
      title={formatMessage("hostedAgents.invite.evictTitle", { name, josa: agentInviteJosa(name) })}
      description={formatMessage("hostedAgents.invite.evictBody")}
      confirmLabel={formatMessage("hostedAgents.invite.evict")}
      busyLabel={formatMessage("hostedAgents.invite.evicting")}
      cancelLabel={formatMessage("common.action.cancel")}
      tone="destructive"
      busy={busy}
      error={failed ? formatMessage("hostedAgents.invite.evictFailed") : null}
      onConfirm={() => {
        void evict(connectionId).then((done) => {
          setFailed(!done);
          if (!done) return;
          answerReuse({ agentMemberId });
          onOpenChange(false);
        });
      }}
      testId="agent-invite-evict-confirm"
    />
  );
}
