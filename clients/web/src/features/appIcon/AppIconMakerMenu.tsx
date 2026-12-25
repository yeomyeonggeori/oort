import type { ReactNode } from "react";
import { ArrowRight, Bot, Check, ChevronDown, CircleDashed, Image, ImageOff, Plus } from "lucide-react";
import type { AppIconMaker } from "@momo/core/features/appIcon/model";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { Avatar } from "@/features/timeline/MessageRow";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 에이전트마다 아는 사실 하나(ADR-0240 D1). 모르는 것은 「못 그린다」가 아니라 「아직 모른다」다. */
function MakerFact({ makes, via }: AppIconMaker) {
  const t = useFormatMessage();
  const [icon, words]: [ReactNode, string] =
    makes === "no" ? [<ImageOff key="i" />, t("settings.appIcon.makerNo")]
    : via !== null ? [<ArrowRight key="i" />, t("settings.appIcon.makerVia", { name: via.displayName })]
    : makes === "yes" ? [<Image key="i" />, t("settings.appIcon.makerYes")]
    : [<CircleDashed key="i" />, t("settings.appIcon.makerUnknown")];
  return (
    <span className="flex min-w-0 items-center gap-1 text-meta text-ink-muted [&_svg]:size-3 [&_svg]:shrink-0">
      {icon}
      <span className="truncate">{words}</span>
    </span>
  );
}

/**
 * 글 칸 아래의 에이전트(#8158): 누구에게 부탁하는지 늘 보이고, 누르면 바꾼다. 부탁할 길이 없는 것도 숨기지 않고 까닭과 함께 보인다.
 * `onConnect`가 없으면 이을 것이 없거나 이을 수 없는 사람이라 「에이전트 연결」이 서지 않는다.
 */
export function AppIconMakerMenu({ makers, maker, onChoose, onConnect }: {
  makers: readonly AppIconMaker[];
  maker: AppIconMaker | null;
  onChoose: (agentId: string) => void;
  onConnect: (() => void) | null;
}) {
  const t = useFormatMessage();
  // 열어도 아무것도 없는 메뉴는 두지 않는다.
  if (makers.length === 0 && onConnect === null) return null;
  const name = maker?.agent.displayName ?? t("workItems.property.agent");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        type="button"
        aria-label={maker === null ? name : t("settings.appIcon.agent", { name })}
        className="app-icon-who press bg-surface-muted text-label font-semibold text-ink hover:bg-surface-hover focus-visible:focus-ring data-[state=open]:bg-surface-pressed"
        data-testid="app-icon-maker"
      >
        {maker === null ? <Bot className="ms-1 size-4 shrink-0 text-icon" aria-hidden="true" /> : <Avatar member={maker.agent} className="size-6" faceSize={24} />}
        <span className="min-w-0 truncate">{name}</span>
        <ChevronDown className="size-4 shrink-0 text-icon" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="max-h-menu-available w-pane-picker max-w-menu-available overflow-y-auto">
        {makers.length > 0 && (
          <DropdownMenuRadioGroup value={maker?.agent.id ?? ""} onValueChange={onChoose}>
            {makers.map((one) => (
              <DropdownMenuRadioItem key={one.agent.id} value={one.agent.id} disabled={one.makes === "no"} layout="stack" data-testid="app-icon-maker-option">
                <span className="flex w-full min-w-0 items-center gap-3 py-1">
                  <Avatar member={one.agent} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-body font-semibold text-agent">{one.agent.displayName}</span>
                    <MakerFact {...one} />
                  </span>
                  {one.agent.id === maker?.agent.id && <Check className="size-4 shrink-0" aria-hidden="true" />}
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
        {makers.length > 0 && onConnect !== null && <DropdownMenuSeparator />}
        {onConnect !== null && (
          <DropdownMenuItem onSelect={onConnect} className="gap-3 font-semibold" data-testid="app-icon-connect">
            <span className="flex w-8 justify-center"><Plus className="size-4" aria-hidden="true" /></span>
            {t("hostedAgents.wizard.title")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
