import { useId, type ReactNode } from "react";
import { Check, Eye, ListChecks, Lock, Minus, Pencil, type LucideIcon } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { DialogGroup } from "@/design/ui/dialog";

// Reading this as: settings capability summary for internal team users on
// web+Tauri, density 6/10, motion 0/10.

// =============================================================================
// 기능 칩 묶음 (`ScopeChips`, #7489 · 계획 칸 D4 · 모달 재디자인 M2(a·a′) · M4).
//
// 코어가 이미 판정한 상태(`enabled` · `blocked` · `unselected`)와 번역된 문구만
// 받아 그린다. 이 컴포넌트는 권한 · 정책 · 역할 · 범위 문자열을 다시 판정하지
// 않는다(화면 권한 재판정 0곳).
//
// 배치:
//   - 머리글: `DialogGroup` 제목(예: 「할 수 있는 일」) 옆에 쓸 수 있음과 막힘 수를
//     각각 `data-numeric`으로 표시한다. 고르지 않은 항목은 두 수에서 뺀다.
//   - 바탕 묶음(`bg-sheet`, 줄 사이만 1px 구분선): 읽기 · 쓰기 줄을 두고, 업무
//     항목(칩이 있는)이 있으면 업무 줄을 더한다. 각 줄 이름 앞에 12px 아이콘을 붙인다.
//   - 칩 기하: 기본 높이 28px(`min-h-control-sm`), 반경 10px(`rounded-md`),
//     `text-label` 500(`font-medium`). 켬은 `--surface` · 1px `--line` 테 · 16px
//     아이콘, 막힘은 `--warn-soft` · `--warn` · 16px 자물쇠(`Lock`)로 구분한다.
//   - 아래 줄(`DialogGroup` `after`, 회색 안내 상자 없음): 막힌 까닭마다 해당 기능
//     이름을 모아 한 줄씩 보이고, 고르지 않은 범위는 칩 0개 · 이름 목록 1줄로
//     보인다. 해당 항목이 없으면 빈 안내를 그리지 않는다.
// =============================================================================

export type ScopeChipGroup = "read" | "write" | "work";
export type ScopeChipStatus = "enabled" | "blocked" | "unselected";

export interface ScopeChipBlockedReason {
  /** 같은 막힘 까닭을 한 줄로 묶는 안정 키(예: 코어 판정 사유 코드). */
  key: string;
  /** 이 까닭으로 막힌 기능 이름 목록을 받아 번역된 한 줄 문장을 돌려준다. */
  formatLine: (itemLabels: readonly string[]) => string;
}

export interface ScopeChipBaseItem {
  /** 코어가 정한 고유 식별자. */
  id: string;
  /** 읽기 · 쓰기 · 업무 줄 구분. */
  group: ScopeChipGroup;
  /** 번역된 기능 이름. */
  label: string;
  /** 켬 칩의 16px 아이콘(선택). 생략하면 기본 16px 체크 아이콘을 쓴다. */
  icon?: ReactNode;
}

export type ScopeChipItem =
  | (ScopeChipBaseItem & {
      status: "enabled";
    })
  | (ScopeChipBaseItem & {
      status: "blocked";
      /** 코어가 판정한 막힘 까닭. 같은 `key` 항목이 아래 한 줄로 묶인다. */
      reason: ScopeChipBlockedReason;
    })
  | (ScopeChipBaseItem & {
      status: "unselected";
    });

export interface ScopeChipsCopy {
  /** 묶음 머리글(예: 번역된 「할 수 있는 일」). */
  heading: string;
  /** 쓸 수 있음 수 문구(예: 「쓸 수 있음 5」). */
  formatAvailableCount: (count: number) => string;
  /** 막힘 수 문구(예: 「막힘 3」). */
  formatBlockedCount: (count: number) => string;
  /** 읽기 · 쓰기 · 업무 줄 이름(번역된 값). */
  groups: {
    read: string;
    write: string;
    work?: string;
  };
  /** 고르지 않은 범위 이름 목록을 번역된 한 줄로 잇는다. */
  formatUnselectedLine: (itemLabels: readonly string[]) => string;
  /** 머리글 두 수 사이 시각 구분자(기본 `"·"`). */
  summarySeparator?: string;
}

export interface ScopeChipsProps {
  /** 코어가 켬 · 막힘 · 고르지 않음으로 판정한 범위 목록. */
  items: readonly ScopeChipItem[];
  /** 화면에 표시할 번역된 문구와 포매터. */
  copy: ScopeChipsCopy;
  className?: string;
  testId?: string;
}

const GROUP_ORDER: readonly ScopeChipGroup[] = ["read", "write", "work"];

const GROUP_ICON: Readonly<Record<ScopeChipGroup, LucideIcon>> = {
  read: Eye,
  write: Pencil,
  work: ListChecks,
};

const CHIP_BASE_CLASS =
  "inline-flex min-h-control-sm max-w-full items-center gap-1 rounded-md px-2 py-marker text-label font-medium break-keep [overflow-wrap:anywhere]";

const CHIP_ENABLED_CLASS = "border border-line bg-surface text-ink";
const CHIP_BLOCKED_CLASS = "bg-warn-soft text-warn";

interface GroupedBlockedReason {
  key: string;
  elementId: string;
  text: string;
}

interface VisibleScopeRow {
  group: ScopeChipGroup;
  label: string;
  chips: readonly Extract<ScopeChipItem, { status: "enabled" | "blocked" }>[];
}

export function ScopeChips({ items, copy, className, testId }: ScopeChipsProps) {
  const baseId = useId();
  const summarySeparator = copy.summarySeparator ?? "·";

  let availableCount = 0;
  let blockedCount = 0;

  const chipsByGroup: Record<
    ScopeChipGroup,
    Extract<ScopeChipItem, { status: "enabled" | "blocked" }>[]
  > = {
    read: [],
    write: [],
    work: [],
  };

  const blockedBuckets = new Map<
    string,
    { reason: ScopeChipBlockedReason; labels: string[] }
  >();
  const unselectedLabels: string[] = [];

  for (const item of items) {
    if (item.status === "enabled") {
      availableCount += 1;
      chipsByGroup[item.group].push(item);
      continue;
    }
    if (item.status === "blocked") {
      blockedCount += 1;
      chipsByGroup[item.group].push(item);
      const existing = blockedBuckets.get(item.reason.key);
      if (existing) {
        existing.labels.push(item.label);
      } else {
        blockedBuckets.set(item.reason.key, {
          reason: item.reason,
          labels: [item.label],
        });
      }
      continue;
    }
    unselectedLabels.push(item.label);
  }

  const blockedGroups: GroupedBlockedReason[] = [];
  const reasonIdByKey = new Map<string, string>();
  let reasonIndex = 0;
  for (const [key, bucket] of blockedBuckets) {
    const elementId = `${baseId}-blocked-reason-${reasonIndex}`;
    reasonIndex += 1;
    reasonIdByKey.set(key, elementId);
    blockedGroups.push({
      key,
      elementId,
      text: bucket.reason.formatLine(bucket.labels),
    });
  }

  const visibleRows: VisibleScopeRow[] = [];
  for (const group of GROUP_ORDER) {
    const chips = chipsByGroup[group];
    if (chips.length === 0) continue;
    const label = copy.groups[group] ?? "";
    visibleRows.push({ group, label, chips });
  }

  const hasAfter = blockedGroups.length > 0 || unselectedLabels.length > 0;

  const summary = (
    <span
      className="inline-flex max-w-full flex-wrap items-baseline gap-x-1 break-keep"
      data-testid={testId ? `${testId}-summary` : undefined}
    >
      <span data-numeric="" data-scope-count="available">
        {copy.formatAvailableCount(availableCount)}
      </span>
      <span aria-hidden="true">{summarySeparator}</span>
      <span data-numeric="" data-scope-count="blocked">
        {copy.formatBlockedCount(blockedCount)}
      </span>
    </span>
  );

  const after = hasAfter ? (
    <div
      data-scope-after=""
      className="flex min-w-0 flex-col gap-1 px-1 text-meta"
    >
      {blockedGroups.map((group) => (
        <p
          key={group.key}
          id={group.elementId}
          data-scope-blocked-reason={group.key}
          className="flex min-w-0 items-start gap-1 text-warn"
        >
          <Lock aria-hidden="true" className="mt-1 size-3 shrink-0" />
          <span className="min-w-0 flex-1 break-keep [overflow-wrap:anywhere]">
            {group.text}
          </span>
        </p>
      ))}
      {unselectedLabels.length > 0 ? (
        <p
          data-scope-unselected=""
          className="flex min-w-0 items-start gap-1 text-ink-muted"
        >
          <Minus aria-hidden="true" className="mt-1 size-3 shrink-0" />
          <span className="min-w-0 flex-1 break-keep [overflow-wrap:anywhere]">
            {copy.formatUnselectedLine(unselectedLabels)}
          </span>
        </p>
      ) : null}
    </div>
  ) : undefined;

  return (
    <DialogGroup
      title={copy.heading}
      summary={summary}
      after={after}
      wellClassName={visibleRows.length === 0 ? "hidden" : undefined}
      className={className}
      data-testid={testId}
    >
      {visibleRows.map((row) => {
        const GroupIcon = GROUP_ICON[row.group];
        return (
          <div
            key={row.group}
            data-scope-group={row.group}
            className="flex min-w-0 flex-col gap-2 p-3"
          >
            <span
              data-scope-group-label={row.group}
              className="flex min-w-0 items-center gap-1 text-meta font-semibold text-ink-muted"
            >
              <GroupIcon aria-hidden="true" className="size-3 shrink-0 text-icon" />
              <span className="min-w-0 break-keep [overflow-wrap:anywhere]">
                {row.label}
              </span>
            </span>
            <ul
              className="flex min-w-0 flex-wrap gap-2"
              aria-label={row.label || undefined}
            >
              {row.chips.map((item) => {
                const isBlocked = item.status === "blocked";
                const describedBy = isBlocked
                  ? reasonIdByKey.get(item.reason.key)
                  : undefined;
                return (
                  <li key={item.id} className="flex max-w-full">
                    <span
                      data-scope-chip={item.status}
                      data-scope-id={item.id}
                      aria-describedby={describedBy}
                      className={cn(
                        CHIP_BASE_CLASS,
                        isBlocked ? CHIP_BLOCKED_CLASS : CHIP_ENABLED_CLASS
                      )}
                    >
                      {isBlocked ? (
                        <Lock
                          aria-hidden="true"
                          data-scope-chip-icon="lock"
                          className="size-4 shrink-0 text-warn"
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          data-scope-chip-icon="enabled"
                          className="inline-flex shrink-0 items-center text-icon [&_svg]:size-4"
                        >
                          {item.icon ?? <Check aria-hidden="true" className="size-4" />}
                        </span>
                      )}
                      <span className="min-w-0">{item.label}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </DialogGroup>
  );
}
