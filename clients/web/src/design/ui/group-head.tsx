import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 묶음 머리와 진척 막대 (#8146, 규격: docs/design-system/work-parts.md 「묶음 머리와 진척 막대」).
//
// 접는 이름 · 날짜 자리 · 하는 일 자리 · 「8개 중 1개 끝남」과 막대가 한 줄에 선다. 열려 있으면 아래에 선 하나가 있다.
// 접혀서 안 보이는 급한 줄은 `alerts`가 낱말과 수로 말한다. 카드의 면과 위에 붙는 일(sticky)은 쓰는 화면의 것이다.

/** 끝난 만큼만 찬 막대. 뜻은 곁의 글자가 말하므로 기본은 낭독하지 않고, 글자가 없는 자리에서는 `label`을 준다. */
export function ProgressBar({ done, total, label, className }: {
  done: number;
  total: number;
  label?: string;
  className?: string;
}) {
  // 하나라도 끝났으면 조금은 차고, 하나라도 남았으면 가득 차지 않는다(300개 가운데 1개도 보이게).
  const share = total <= 0 ? 0 : done / total;
  const value = share <= 0 ? 0 : share >= 1 ? 1 : Math.min(0.96, Math.max(0.04, share));
  return (
    <progress
      value={value}
      max={1}
      aria-hidden={label === undefined || undefined}
      aria-label={label}
      aria-valuetext={label}
      className={cn("work-progress-bar", className)}
    />
  );
}

const ALERTS = [
  { state: "needsReply", tone: "text-signal-text" },
  { state: "blocked", tone: "text-danger" },
] as const;

export interface GroupHeadProps {
  name: string;
  open: boolean;
  onToggle: () => void;
  /** 이름 옆의 조용한 값(날짜). 바꿀 수 있으면 단추를 넘긴다. */
  meta?: ReactNode;
  /** 줄에 닿거나 초점이 들어왔을 때만 보이는 단추들. 손가락 기기에서는 늘 보인다. */
  actions?: ReactNode;
  /** 닿기 전에도 단추를 보인다. 이 묶음에서 할 일이 그것 하나일 때다. */
  actionsSteady?: boolean;
  /** 진척. 없으면 `count`만 선다(거르는 동안에는 진척이 뜻이 없다). */
  progress?: { done: number; total: number };
  count?: number;
  /** 접혀서 안 보이는 응답 필요 · 막힘의 수. 열려 있으면 그리지 않는다. */
  alerts?: { needsReply?: number; blocked?: number };
  /** 펼치는 내용의 id. */
  controls?: string;
  headingLevel?: 2 | 3 | 4;
  className?: string;
}

export function GroupHead({ name, open, onToggle, meta, actions, actionsSteady, progress, count, alerts, controls, headingLevel = 3, className }: GroupHeadProps) {
  const formatMessage = useFormatMessage();
  const Tag = `h${headingLevel}` as const;
  const urgent = open ? [] : ALERTS.filter(({ state }) => (alerts?.[state] ?? 0) > 0);
  return (
    <div className={cn("group-head", className)} data-open={open || undefined} data-alerts={urgent.length > 0 || undefined}>
      <Tag>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={controls}
          onClick={onToggle}
          className="group-head-name press-instant-fill hover:bg-surface-hover focus-visible:focus-ring"
        >
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-icon" />
          <span className="truncate">{name}</span>
        </button>
      </Tag>
      {meta ? <span className="group-head-meta">{meta}</span> : null}
      <span className="flex-1" />
      {actions ? <span className="group-head-actions" data-steady={actionsSteady || undefined}>{actions}</span> : null}
      {urgent.map(({ state, tone }) => (
        <span key={state} data-numeric="" className={cn("weight-650 shrink-0 text-meta", tone)}>
          {formatMessage(WORK_STATE_KEY[state])} {alerts?.[state]}
        </span>
      ))}
      {progress && progress.total > 0 ? (
        <span className="group-head-progress">
          <ProgressBar done={progress.done} total={progress.total} />
          <span data-numeric="">{formatMessage("workItems.group.progress", progress)}</span>
        </span>
      ) : count !== undefined ? (
        <span data-numeric="" className="shrink-0 text-meta text-ink-muted">{formatMessage("workItems.group.count", { count })}</span>
      ) : null}
    </div>
  );
}
