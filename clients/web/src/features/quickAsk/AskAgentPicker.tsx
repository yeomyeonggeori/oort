import type { RosterMember } from "@momo/core/lib/api";
import { idKey } from "@momo/core/features/workspace/directory";
import { Check } from "lucide-react";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { Avatar } from "@/features/timeline/MessageRow";

/**
 * 입력칸 앞의 얼굴 (#8125): 누구에게 가는지 늘 보이고, 고를 상대가 둘 이상이면 눌러서 바꾼다. 하나뿐이면 단추가 아니라 얼굴이다.
 * 팔레트의 화살표 · Enter가 메뉴의 키를 가로채지 않게 이 안의 키는 밖으로 나가지 않는다.
 */
export function AskAgentPicker({
  agent,
  options,
  onChoose,
  onClosed,
}: {
  agent: RosterMember;
  options: readonly RosterMember[];
  onChoose: (agentId: string) => void;
  /** 메뉴가 닫혔다. 캐럿은 입력칸으로 돌아간다. */
  onClosed: () => void;
}) {
  const formatMessage = useFormatMessage();
  if (options.length < 2) {
    return (
      <span className="shrink-0" data-testid="quick-ask-agent">
        <Avatar member={agent} />
      </span>
    );
  }
  return (
    <span
      className="flex shrink-0"
      onKeyDown={(event) => {
        if (event.key !== "Escape") event.stopPropagation();
      }}
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          type="button"
          data-testid="quick-ask-agent"
          aria-label={formatMessage("quickAsk.agent.choose", { name: agent.displayName })}
          className="press rounded-agent-face focus-visible:focus-ring"
        >
          <Avatar member={agent} />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onClosed();
          }}
        >
          {options.map((option) => {
            const chosen = idKey(option.id) === idKey(agent.id);
            return (
              <DropdownMenuItem
                key={option.id}
                aria-current={chosen || undefined}
                data-testid="quick-ask-agent-option"
                data-member-id={option.id}
                onSelect={() => onChoose(option.id)}
              >
                <Avatar member={option} className="size-6" faceSize={24} />
                <span className="min-w-0 flex-1 truncate">{option.displayName}</span>
                {chosen && <Check className="size-4 shrink-0" aria-hidden="true" />}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
