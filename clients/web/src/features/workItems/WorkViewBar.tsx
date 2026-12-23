import { useEffect, useRef, useState, type ReactNode } from "react";
import { Eye, Layers, ListFilter, Plus, Search, X } from "lucide-react";
import { WORK_STATE_KEY, type WorkState } from "@momo/core/features/workItems/workState";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { Picker, type PickerItem } from "@/design/ui/picker";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: the one line above a work list (quick filters on the left, tools on the right) for internal team users on
// web + Tauri, density 8/10, motion 1/10.
//
// 업무 목록 위의 보기 줄 (#8146, 규격: docs/design-system/work-parts.md 「보기 줄」). 값은 모두 화면이 쥐고 이 부품은 그리기만 한다.
// 저장한 보기는 없다: 마지막에 쓰던 거르기와 묶기를 프로젝트마다 기억하는 일은 화면의 몫이다. 목록과 흐름은 프로젝트 머리의 탭이다.

export type WorkQuickFilter = Extract<WorkState, "needsReply" | "blocked" | "doing">;
const QUICK: readonly WorkQuickFilter[] = ["needsReply", "blocked", "doing"];
const CHIPS = 3;

/** 거르기 줄. `chip`은 고른 뒤 단추 안에 서는 작은 표시(16)이고, 없으면 이름이 선다. */
export interface WorkFilterItem extends PickerItem { chip?: ReactNode }

export interface WorkViewBarProps {
  /** 셀 수 있는 것만. 서버가 주지 않는 상태는 0이 아니라 칸 자체가 없다. */
  counts: Partial<Record<WorkQuickFilter, number>>;
  quick: WorkQuickFilter | null;
  onQuick: (next: WorkQuickFilter | null) => void;
  query: string;
  onQuery: (next: string) => void;
  filters: readonly WorkFilterItem[];
  picked: readonly string[];
  onPicked: (next: string[]) => void;
  /** 바로 거르기 · 찾는 말 · 고른 것을 모두 지운다. */
  onClear: () => void;
  /** 묶기. 묶는 꼴이 정해진 화면(흐름)은 비워 둔다. */
  groups: readonly PickerItem[];
  group: string;
  onGroup: (next: string) => void;
  /** 시간대로 보기(하고 있음 → 오늘 끝남 → 어제 …). 켜면 묶기 단추가 「시간대」로 바뀐다. 시각을 모르는 목록은 넘기지 않는다. */
  byTime?: boolean;
  onByTime?: (next: boolean) => void;
  /** 새 업무. 읽기만 하는 목록은 넘기지 않는다. */
  onNew?: () => void;
}

const TOOL = "work-view-tool rounded-button-sm press-instant-fill hover:bg-surface-hover aria-expanded:bg-surface-hover focus-visible:focus-ring";

export function WorkViewBar(props: WorkViewBarProps) {
  const { counts, quick, onQuick, query, onQuery, filters, picked, onPicked, onClear, groups, group, onGroup, byTime = false, onByTime, onNew } = props;
  const formatMessage = useFormatMessage();
  const [finding, setFinding] = useState(false);
  // Esc로 찾기를 접으면 칸이 사라지므로 초점을 열었던 단추로 돌려준다. 다른 곳을 눌러 접힌 때는 그대로 둔다.
  const findRef = useRef<HTMLButtonElement>(null);
  const backToFind = useRef(false);
  useEffect(() => {
    if (!backToFind.current || !findRef.current) return;
    backToFind.current = false;
    findRef.current.focus();
  });
  const chosen = filters.filter((item) => picked.includes(item.id));
  const narrowed = quick !== null || query !== "" || picked.length > 0;
  const filterWord = formatMessage("workItems.icon.filter");
  const groupByWord = formatMessage("workItems.viewBar.groupBy");
  const groupWord = byTime ? formatMessage("workItems.viewBar.time") : groups.find((item) => item.id === group)?.label ?? "";
  return (
    <div className="work-view-bar" role="group" aria-label={formatMessage("workItems.viewBar.label")}>
      <div className="work-view-bar-row">
        <div className="work-view-quick">
          {QUICK.filter((state) => counts[state] !== undefined).map((state) => (
            <button key={state} type="button" aria-pressed={quick === state} onClick={() => onQuick(quick === state ? null : state)} className={TOOL}>
              {formatMessage(WORK_STATE_KEY[state])}
              <span data-numeric="" data-work-state={state} data-zero={counts[state] === 0 ? "" : undefined} className="work-view-count">{counts[state]}</span>
            </button>
          ))}
        </div>
        <div className="work-view-tools">
          {finding || query !== "" ? (
            <label className="work-view-find rounded-button-sm">
              <Search aria-hidden="true" className="size-4 shrink-0 text-icon" />
              <Input
                autoFocus
                aria-label={formatMessage("workItems.viewBar.find")}
                placeholder={formatMessage("workItems.viewBar.find")}
                value={query}
                onChange={(event) => onQuery(event.target.value)}
                onBlur={() => setFinding(false)}
                onKeyDown={(event) => {
                  // 목록의 글쇠(J · K · C …)가 치는 글을 가져가지 않게 한다. 조합 중의 Esc는 공용 `Input`이 이미 막았다.
                  event.stopPropagation();
                  if (event.key !== "Escape") return;
                  backToFind.current = true;
                  onQuery("");
                  setFinding(false);
                }}
                className="h-auto min-w-0 flex-1 rounded-none border-0 px-0 py-0 text-code"
              />
            </label>
          ) : (
            <IconButton ref={findRef} label={formatMessage("workItems.viewBar.find")} size="sm" className="tap-target text-icon" onClick={() => setFinding(true)}>
              <Search aria-hidden="true" />
            </IconButton>
          )}
          <Picker
            label={filterWord}
            multiple
            align="end"
            items={filters}
            value={picked}
            onPick={(id) => onPicked(picked.includes(id) ? picked.filter((other) => other !== id) : [...picked, id])}
            trigger={
              <button
                type="button"
                aria-label={[filterWord, ...chosen.map((item) => item.label)].join(", ")}
                data-on={chosen.length > 0 ? "" : undefined}
                className={TOOL}
              >
                <ListFilter aria-hidden="true" className="size-4 text-icon" />
                <span className="work-view-word">{filterWord}</span>
                {chosen.slice(0, CHIPS).map((item) => <span key={item.id} className="work-view-chip">{item.chip ?? item.label}</span>)}
                {chosen.length > CHIPS ? <span data-numeric="" className="work-view-chip">+{chosen.length - CHIPS}</span> : null}
                {chosen.length > 0 ? <span data-numeric="" className="work-view-chosen">{chosen.length}</span> : null}
              </button>
            }
          />
          {narrowed ? (
            <IconButton label={formatMessage("workItems.viewBar.clear")} size="sm" className="tap-target" onClick={onClear}>
              <X aria-hidden="true" />
            </IconButton>
          ) : null}
          {groups.length === 0 ? null : (
            <Picker
              label={groupByWord}
              width="sm"
              align="end"
              items={groups}
              value={byTime ? [] : [group]}
              onPick={onGroup}
              trigger={
                <button type="button" aria-label={[groupByWord, groupWord].join(", ")} className={TOOL}>
                  <Layers aria-hidden="true" className="size-4 text-icon" />
                  <span className="work-view-word">{groupWord}</span>
                </button>
              }
            />
          )}
          {onByTime ? (
            <IconButton
              label={formatMessage("workItems.viewBar.byTime")}
              size="sm"
              variant={byTime ? "default" : "ghost"}
              aria-pressed={byTime}
              className={cn("tap-target", !byTime && "text-icon")}
              onClick={() => onByTime(!byTime)}
            >
              <Eye aria-hidden="true" />
            </IconButton>
          ) : null}
          {onNew ? (
            <Button size="sm" aria-label={formatMessage("workItems.list.new")} className="work-view-new tap-target" onClick={onNew}>
              <Plus aria-hidden="true" />
              <span>{formatMessage("workItems.list.new")}</span>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
