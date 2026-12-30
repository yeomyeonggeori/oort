import { useState } from "react";
import type { AgentInviteArrival } from "@momo/core/features/hostedAgents/agentInvite";
import { uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import { Button } from "@/design/ui/button";
import { lazyDialog } from "@/features/common/lazyDialog";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { warmOn } from "@/lib/lazyPart";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedListQuery } from "./hostedCredentialScope";

/** 확인 창은 누를 때 받는다(#8029): 해제하는 길 전체가 함께 온다. */
const AgentInviteEvictDialog = lazyDialog(() => import("./AgentInviteEvictDialog").then((m) => m.AgentInviteEvictDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});
const WARM_EVICT = warmOn(AgentInviteEvictDialog);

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
        onClick={() => setOpen(true)}
        {...WARM_EVICT}
        data-testid="agent-invite-evict"
      >
        {formatMessage("hostedAgents.invite.evict")}
      </Button>
      <AgentInviteEvictDialog
        open={open}
        onOpenChange={setOpen}
        name={name}
        agentMemberId={arrival.agentMemberId}
        connectionId={connection.id}
      />
    </>
  );
}
