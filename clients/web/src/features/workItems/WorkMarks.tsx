import { Check, ChevronDown, ChevronsUp, ChevronUp, Minus } from "lucide-react";
import type { WorkPriority } from "@momo/core/features/workItems/workState";

// 우선순위와 단계의 표시 (#8146, 규격: docs/design-system/work-parts.md 「우선순위와 단계 눈금」). 둘 다 꾸밈이고 이름은 곁의 글자가 말한다.

const ARROW = { high: ChevronsUp, normal: ChevronUp, low: ChevronDown, none: Minus } as const;

/** 색을 쓰지 않고 무게로 갈린다: 긴급만 꽉 찬 먹색이다. */
export function PriorityMark({ priority }: { priority: WorkPriority }) {
  const Icon = priority === "urgent" ? null : ARROW[priority];
  return <span aria-hidden="true" className="work-priority" data-priority={priority}>{Icon ? <Icon /> : "!"}</span>;
}

/** 단계 눈금. **단계를 고르는 창 안에서만** 쓴다(줄 · 속성에서는 이름만). 동그라미가 사람이 확인하는 단계다. */
export function StageTicks({ stages, at }: { stages: readonly { person?: boolean }[]; at: number }) {
  if (at >= stages.length) return <span aria-hidden="true" className="stage-done"><Check /></span>;
  return (
    <span aria-hidden="true" className="stage-ticks">
      {stages.map((stage, index) => (
        <i key={index} data-at={index < at ? "past" : index === at ? "now" : undefined} data-person={stage.person ? "" : undefined} />
      ))}
    </span>
  );
}
