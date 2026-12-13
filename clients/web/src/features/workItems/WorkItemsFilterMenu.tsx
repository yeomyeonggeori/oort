import { Check, ListFilter } from "lucide-react";
import {
  WORK_ITEM_DOER_VALUES,
  WORK_ITEM_DOT_VALUES,
  WORK_ITEM_FILTER_KEYS,
  type WorkItemFilterKey,
  type WorkItemFilterState,
} from "@momo/core/features/workItems/filterParams";
import { WORK_ITEM_ICON_LABEL } from "@momo/core/features/workItems/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { cn } from "@/design/lib/cn";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { Button } from "@/design/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: 업무 목록 거르기 메뉴와 칩 줄(#7292, 시안 W4) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// 머리 줄 거르기 아이콘 → 메뉴: 담당 · 하는 쪽 · 채널 · 점. 묶음마다 하나를 고르고, 고른 줄을 다시 고르면 풀린다.
// 고른 것은 탭 줄 오른쪽 칩으로 남고 「모두 지우기」가 한 번에 푼다. 담당은 팀 작업에서만 — 내 작업에서는 그 줄이 잠기고
// 까닭이 줄 안에 선다(잠긴 줄은 하위 메뉴에 넣지 않는다, dropdown-menu.tsx 머리말). 기한은 서버 계약이 없어 싣지 않는다.

export interface FilterChoice { value: string; label: string }
export interface FilterChoices { assignee: FilterChoice[]; channel: FilterChoice[] }

const FIELD_KEY: Record<WorkItemFilterKey, PlainMessageKey> = {
  assignee: "workItems.filter.assignee",
  doer: "workItems.filter.doer",
  channel: "workItems.filter.channel",
  dot: "workItems.filter.dot",
};
const DOER_KEY = { person: "workItems.filter.doerPerson", agent: "workItems.filter.doerAgent" } as const satisfies Record<string, PlainMessageKey>;
const DOT_KEY = { working: "workItems.dot.inProgress", approval: "workItems.dot.approvalRequested" } as const satisfies Record<string, PlainMessageKey>;

/** 한 묶음의 고를 값과 그 낱말. 채널 · 담당은 부르는 쪽이 이름을 붙여 넘긴다. */
function useChoices(choices: FilterChoices): Record<WorkItemFilterKey, FilterChoice[]> {
  const formatMessage = useFormatMessage();
  return {
    assignee: choices.assignee,
    channel: choices.channel,
    doer: WORK_ITEM_DOER_VALUES.map((v) => ({ value: v, label: formatMessage(DOER_KEY[v]) })),
    dot: WORK_ITEM_DOT_VALUES.map((v) => ({ value: v, label: formatMessage(DOT_KEY[v]) })),
  };
}

export function WorkItemsFilterMenu({
  team,
  filters,
  choices,
  onChange,
}: {
  team: boolean;
  filters: WorkItemFilterState;
  choices: FilterChoices;
  onChange: (key: WorkItemFilterKey, value: string | null) => void;
}) {
  const formatMessage = useFormatMessage();
  const byKey = useChoices(choices);
  const label = formatMessage(WORK_ITEM_ICON_LABEL.filter);
  // 고른 거르기가 있으면 머리 단추도 켜진 꼴(다른 머리 단추의 `pressed`와 같은 신호 면)이다.
  const active = WORK_ITEM_FILTER_KEYS.some((k) => filters[k] !== null);
  return (
    <DropdownMenu>
      <Tooltip label={label} side="bottom">
        <DropdownMenuTrigger asChild>
          <IconButton size="default" label={label} tooltip={false} className={channelHeaderControlClass({ pressed: active })} data-testid="work-items-filter">
            <ListFilter aria-hidden className="size-4" />
          </IconButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" data-testid="work-items-filter-menu">
        {WORK_ITEM_FILTER_KEYS.map((key) => {
          if (key === "assignee" && !team) {
            return (
              <DropdownMenuItem key={key} disabled layout="stack" data-testid="work-items-filter-assignee-locked">
                <span>{formatMessage(FIELD_KEY[key])}</span>
                <span className="text-meta text-ink-muted">{formatMessage("workItems.filter.assigneeTeamOnly")}</span>
              </DropdownMenuItem>
            );
          }
          const options = byKey[key];
          if (options.length === 0) return null;
          return (
            <DropdownMenuSub key={key}>
              <DropdownMenuSubTrigger data-testid={`work-items-filter-${key}`}>{formatMessage(FIELD_KEY[key])}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={filters[key] ?? ""}>
                  {options.map((o) => (
                    <DropdownMenuRadioItem
                      key={o.value}
                      value={o.value}
                      onSelect={() => onChange(key, filters[key] === o.value ? null : o.value)}
                      data-testid={`work-items-filter-${key}-${o.value}`}
                    >
                      <span className="min-w-0 flex-1 truncate">{o.label}</span>
                      <Check aria-hidden className={cn("size-4 shrink-0 text-icon", filters[key] !== o.value && "invisible")} />
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 탭 줄 오른쪽 칩(「하는 쪽: 에이전트」 · 「채널: #고객-지원」)과 「모두 지우기」. 고른 것이 없으면 아무것도 서지 않는다. */
export function WorkItemsFilterChips({
  filters,
  choices,
  onClear,
}: {
  filters: WorkItemFilterState;
  choices: FilterChoices;
  onClear: () => void;
}) {
  const formatMessage = useFormatMessage();
  const byKey = useChoices(choices);
  const chips = WORK_ITEM_FILTER_KEYS.flatMap((key) => {
    const value = filters[key];
    const label = value === null ? undefined : byKey[key].find((o) => o.value === value)?.label;
    if (label === undefined) return [];
    const text = key === "channel"
      ? formatMessage("workItems.filter.chipChannel", { channel: label })
      : formatMessage("workItems.filter.chip", { field: formatMessage(FIELD_KEY[key]), value: label });
    return [{ key, text }];
  });
  if (chips.length === 0) return null;
  return (
    <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2" data-testid="work-items-filter-chips">
      {chips.map((c) => (
        <span key={c.key} className="inline-flex h-6 items-center rounded-md bg-muted-soft px-2 text-meta font-semibold text-ink-muted" data-testid={`work-items-chip-${c.key}`}>
          {c.text}
        </span>
      ))}
      <Button type="button" variant="ghost" size="sm" onClick={onClear} data-testid="work-items-filter-clear">
        {formatMessage("workItems.filter.clearAll")}
      </Button>
    </div>
  );
}
