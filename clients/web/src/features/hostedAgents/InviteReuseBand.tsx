import { useRef, useState } from "react";
import { CircleAlert } from "lucide-react";
import { getAgentInvite } from "@momo/core/features/hostedAgents/api";
import { uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { ROUTE_REGION_DOM_ID } from "@/app/shellNav";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import { useOpenAgentInvite } from "@/features/channels/useAddChannelMember";
import { InlineBanner } from "@/features/common/States";
import { memberFor, useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useOpenReuseNotice } from "./useInviteNotices";

// Reading this as: a one-line security notice above the current route, answered in the dialog it opens, for internal team users
// on web + Tauri, density 7/10, motion 0/10.
//
// 화면 위 띠 「같은 초대가 한 번 더 쓰였어요」 (시안 A, ADR-0162 증보 18 IV7). 답하기 전에는 사라지지 않고, 여러 건이면 하나씩 선다.
// 답할 수 있는 사람(소유자 · 관리자)에게만 선다: 그 사이 강등된 사람은 확인도 내보내기도 할 수 없다.

export function InviteReuseBand() {
  const { session, workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const { directory } = useDirectory(workspaceId);
  const { groups } = useChannels(workspaceId);
  const openInvite = useOpenAgentInvite();
  const notice = useOpenReuseNotice();
  const band = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [failedId, setFailedId] = useState<string | null>(null);

  const viewer = memberFor(directory, session.member.id);
  if (notice === null || !canCreateAgentNow(viewer !== null, session.member.kind, viewer?.role)) return null;

  const check = async () => {
    if (busy) return;
    setBusy(true);
    setFailedId(null);
    const answer = await getAgentInvite(workspaceId, notice.inviteId);
    setBusy(false);
    if (answer.kind !== "ok") {
      setFailedId(notice.id);
      return;
    }
    const name = groups.channels.find((channel) => uuidEq(channel.id, notice.channelId))?.name;
    openInvite({
      launch: {
        mode: "open",
        invite: answer.invite,
        channel: { id: notice.channelId, name: name ?? formatMessage("inbox.source.channelUnknown") },
      },
      // 답하면 이 띠가 사라진다. 돌아올 단추가 없으면 초점은 보던 화면에 앉는다.
      opener: {
        isConnected: true,
        focus: () => (band.current?.querySelector("button") ?? document.getElementById(ROUTE_REGION_DOM_ID))?.focus(),
      },
    });
  };

  return (
    <div ref={band}>
      <InlineBanner
        tone="warn"
        icon={<CircleAlert className="size-4 text-warn" />}
        message={
          <>
            {formatMessage("hostedAgents.invite.reusedTitle")}
            {failedId === notice.id && (
              <span className="text-ink-muted"> {formatMessage("hostedAgents.invite.checkFailed")}</span>
            )}
          </>
        }
        actionLabel={formatMessage("hostedAgents.invite.check")}
        actionBusy={busy}
        actionClassName="band-surface bg-surface shadow-sm"
        onAction={() => void check()}
        testId="agent-invite-reuse-band"
      />
    </div>
  );
}
