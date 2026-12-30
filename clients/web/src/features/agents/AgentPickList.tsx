import type { ComponentProps } from "react";
import { Loader2 } from "lucide-react";
import type { DmAgentPick } from "@momo/core/features/agents/dmAgents";
import type { RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { buttonVariants } from "@/design/ui/button";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 판의 전폭 줄 단추. 이웃 줄과 같은 채움으로만 눌린다. */
export function AgentsPanelRow({ className, ...rest }: ComponentProps<"button">) {
  return <button type="button" className={cn("agents-panel-row press hover:bg-surface-hover focus-visible:focus-ring", className)} {...rest} />;
}

/**
 * 에이전트를 고르는 목록 (#8126). 어디에서 열든 같은 줄이다: 이미 있는 것은 「여기 있어요」, 허락을 기다리는 것은 「승인 기다리는 중」, 나머지는 줄 전체가
 * 단추 하나이고 누르면 끝이다. 무엇을 하는 단추인지(부르기 · 추가)와 그 앞의 관문은 여는 쪽의 것이다.
 */
export function AgentPickList({
  picks,
  label,
  actionLabel,
  actionAria,
  pendingId,
  onPick,
}: {
  picks: readonly DmAgentPick[];
  /** 목록의 이름(낭독). */
  label: string;
  actionLabel: string;
  actionAria: (name: string) => string;
  /** 지금 보내고 있는 것. 그동안 다른 줄도 누르지 못한다. */
  pendingId: string | null;
  onPick: (member: RosterMember) => void;
}) {
  const formatMessage = useFormatMessage();
  return (
    <ul aria-label={label} data-testid="agent-pick-list">
      {picks.map(({ member, state, handle }) => {
        const pending = pendingId === member.id;
        const who = (
          <>
            <MemberAvatar member={member} size="pair" />
            <span className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden">
              <span className="max-w-full shrink-0 truncate font-semibold">{member.displayName}</span>
              {handle !== null && <span className="min-w-0 truncate text-meta text-ink-muted">{handle}</span>}
            </span>
          </>
        );
        return (
          <li key={member.id} data-testid="agent-pick" data-member-id={member.id} data-state={state}>
            {state === "open" ? (
              <AgentsPanelRow
                aria-label={actionAria(handle === null ? member.displayName : `${member.displayName} ${handle}`)}
                aria-busy={pending || undefined}
                aria-disabled={pendingId !== null || undefined}
                onClick={() => pendingId === null && onPick(member)}
              >
                {who}
                <span aria-hidden="true" className={cn(buttonVariants({ size: "sm" }), "shrink-0")}>
                  {pending && <Loader2 className="spinner-busy" />}
                  {actionLabel}
                </span>
              </AgentsPanelRow>
            ) : (
              // 탭 정거장은 아니다. 방금 부른 줄이 단추에서 글로 바뀔 때 초점이 여기 남아 바뀐 상태가 읽힌다.
              <div tabIndex={-1} data-pick-settled={member.id} className="agents-panel-row text-ink-muted outline-none focus-visible:focus-ring">
                {who}
                <span className="shrink-0 text-meta">
                  {formatMessage(state === "here" ? "chat.dmAgents.here" : "hostedAgents.entry.waiting")}
                </span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
