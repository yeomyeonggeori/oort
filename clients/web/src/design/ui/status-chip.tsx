import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/design/lib/cn";

// =============================================================================
// 관리 화면 공용 「상태 칩」 부품 (시안 10 H9, #6625).
//
// 기존 칩 기하 한 줄(`features/common/chip.ts`의 `CHIP_CLASS`)을 부품으로 올린 한 꼴이다.
// 기존 화면은 시각 변화 없이 `CHIP_CLASS`와 `chipVessel.test.ts`를 유지하고, 관리 화면과
// 새 표면은 이 부품 한 꼴을 쓴다.
//
// 기하(시안 10 H9):
//   높이         20px (`min-h-admin-chip`, 큰 글씨 설정에서는 글자 줄 높이를 따라 자란다)
//   좌우 안쪽    8px (`px-2`)
//   모서리       10px (`rounded-md`)
//   글자         12px / 500 (`text-meta font-medium`)
//   테두리       없음
//   뜻 다섯      ok(좋음) · warn(챙길 것) · neutral(보통) · agent(나만/에이전트) · danger(위험)
//                뜻 색의 옅은 면(`-soft`) + 짝 전경 색. 색만이 아니라 낱말로도 뜻이 읽힌다.
// =============================================================================

export const STATUS_CHIP_TONES = {
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  neutral: "bg-muted-soft text-ink-muted",
  agent: "bg-agent-soft text-agent",
  danger: "bg-danger-soft text-danger",
} as const;

export type StatusChipTone = keyof typeof STATUS_CHIP_TONES;

export interface StatusChipProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  /** 다섯 뜻 중 하나(좋음 · 챙길 것 · 보통 · 나만/에이전트 · 위험). 기본값 `neutral`. */
  tone?: StatusChipTone;
  /** 색만이 아니라 낱말로도 읽히는 라벨. */
  children: ReactNode;
  /** 앞쪽 아이콘(선택, 12px). */
  icon?: ReactNode;
  /** 숫자가 담긴 수 칩일 때 `data-numeric`을 켠다. */
  numeric?: boolean;
  testId?: string;
}

export function StatusChip({
  tone = "neutral",
  children,
  icon,
  numeric = false,
  className,
  testId,
  ...rest
}: StatusChipProps) {
  return (
    <span
      data-status-chip={tone}
      data-numeric={numeric ? "" : undefined}
      data-testid={testId}
      className={cn(
        "inline-flex min-h-admin-chip shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-0 text-meta font-medium",
        STATUS_CHIP_TONES[tone],
        className
      )}
      {...rest}
    >
      {icon ? (
        <span aria-hidden="true" className="inline-flex shrink-0 items-center [&_svg]:size-3">
          {icon}
        </span>
      ) : null}
      {children}
    </span>
  );
}
