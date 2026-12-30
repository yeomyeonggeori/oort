import { useEffect, useRef, useState } from "react";
import { Users } from "lucide-react";
import type { RosterMember } from "@momo/core/lib/api";
import { channelHeadCount } from "@momo/core/features/channels/memberPanel";
import { cn } from "@/design/lib/cn";
import { useRestoreFocusOnClose } from "@/design/ui/dialog";
import { Tooltip } from "@/design/ui/tooltip";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { warmOn } from "@/lib/lazyPart";
import type { ChannelMemberListStatus } from "./ChannelContextControls";
import { ChannelMemberDialog } from "./LazyChannelDialogs";

const WARM_MEMBERS = warmOn(ChannelMemberDialog);

function memberListLabel(
  formatMessage: ReturnType<typeof useFormatMessage>,
  status: ChannelMemberListStatus,
  count: number
): string {
  if (status === "loading") return formatMessage("channels.memberPanel.loadingLabel");
  if (status === "failed") return formatMessage("channels.memberPanel.failedLabel");
  return formatMessage("channels.memberPanel.countLabel", { count });
}

/**
 * 머리의 멤버 수 단추. 목록 창(`ChannelMemberDialog`)은 단추에 마우스나 초점이 오거나 누를 때 받는다(#8029): 수는 채널과 함께 서고, 목록은
 * 열 때만 필요하다.
 */
export function ChannelMemberPanel({
  channelId,
  channelName,
  members,
  status,
  offline,
  onRetry,
  onAddMember,
  grouped = true,
}: {
  channelId: string;
  channelName: string;
  members: RosterMember[];
  status: ChannelMemberListStatus;
  offline: boolean;
  onRetry: () => void;
  onAddMember: () => void;
  grouped?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const addAfterClose = useRef(false);
  const [open, setOpen] = useState(false);
  useRestoreFocusOnClose(open, triggerRef);
  // 머리 수는 활성 멤버만(#5781): 정지된 사람은 패널 맨 아래 「정지됨」 묶음에 따로 선다.
  const headCount = channelHeadCount(members);
  const label = memberListLabel(formatMessage, status, headCount);

  // 두 Radix focus scope를 같은 커밋에서 교체하면 닫히는 패널의 포커스 복귀가
  // 새 다이얼로그의 auto-focus를 뒤에서 덮을 수 있다. 먼저 이 패널을 완전히
  // 닫고, 그 다음 effect에서 셸 소유 다이얼로그를 연다.
  useEffect(() => {
    if (open || !addAfterClose.current) return;
    addAfterClose.current = false;
    onAddMember();
  }, [open, onAddMember]);

  const openAddMember = () => {
    addAfterClose.current = true;
    setOpen(false);
  };

  return (
    <>
      {/* 머리 단추의 툴팁은 디자인 시스템 `Tooltip`이다(#4591). 네이티브 `title`은 두지 않는다: 같은 말이 두 번 뜬다. */}
      <Tooltip label={label} side="bottom">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen(true)}
          {...WARM_MEMBERS}
          aria-label={label}
          data-testid="channel-member-count"
          data-roster-status={status}
          className={cn(
            channelHeaderControlClass({ wide: true, grouped }),
            "channel-head-count-button"
          )}
        >
          <Users className="size-4" aria-hidden="true" />
          {status === "ready" ? (
            <span
              data-numeric
              aria-label={formatMessage("channels.memberPanel.numericCountLabel", {
                count: headCount,
              })}
            >
              {headCount}
            </span>
          ) : status === "loading" ? (
            // 명단 응답이 오기 전에도 한 자리 수 폭을 예약해 응답 시 머리 단추가 밀리지 않게 한다(#5913).
            <span aria-hidden="true" className="invisible" data-numeric>
              0
            </span>
          ) : null}
        </button>
      </Tooltip>
      <ChannelMemberDialog
        open={open}
        onOpenChange={setOpen}
        opener={triggerRef}
        channelId={channelId}
        channelName={channelName}
        members={members}
        status={status}
        offline={offline}
        onRetry={onRetry}
        onAddMember={openAddMember}
      />
    </>
  );
}
