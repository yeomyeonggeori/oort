import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/design/lib/cn";
import { StatusChip } from "./status-chip";

// =============================================================================
// 관리 화면 공용 「카드 머리」 부품 (시안 10 H9, #6625).
//
// 구획 카드 맨 위에 놓는 한 줄이다.
//   아이콘 칸      36 × 36 (`size-admin-tile`), 모서리 10 (`rounded-md`), 면 `--surface-muted`
//                  (개인/에이전트 강조 자리는 `iconTone="agent"`로 `--agent-soft` / `--agent`)
//   칸과 이름 사이  8 (`gap-2`)
//   이름           15 / 600 (`text-body font-semibold text-ink`)
//   수 칩          선택(`count`, `StatusChip tone="neutral" numeric`) 또는 보조 `chip` 하나
//   오른쪽 끝      권한 표시(`PermissionIndicator`)나 단추 하나(`trailing`)
// =============================================================================

export interface CardHeadProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** 아이콘 칸(36 × 36)에 넣는 `lucide-react` 아이콘(16px). */
  icon: ReactNode;
  /** 아이콘 칸의 면. 기본 `muted`(`--surface-muted`), 개인/에이전트 강조는 `agent`. */
  iconTone?: "muted" | "agent";
  /** 카드 이름(15 / 600). */
  title: ReactNode;
  /** 제목 태그. 기본 `h2`. */
  as?: "h2" | "h3" | "div";
  /** `aria-labelledby`로 묶을 제목 id. */
  titleId?: string;
  /** 이름 옆 수 칩(예: 「3명」 · 「6개」). */
  count?: ReactNode;
  /** 이름 옆 상태/범위 칩(예: 「나만 써요」). `count`와 함께 쓰지 않는다. */
  chip?: ReactNode;
  /** 오른쪽 끝 자리: 권한 표시나 단추 하나. */
  trailing?: ReactNode;
  testId?: string;
}

export function CardHead({
  icon,
  iconTone = "muted",
  title,
  as = "h2",
  titleId,
  count,
  chip,
  trailing,
  className,
  testId,
  ...rest
}: CardHeadProps) {
  const Heading = as;
  return (
    <div
      data-card-head=""
      data-testid={testId}
      className={cn("flex min-w-0 flex-wrap items-center gap-2", className)}
      {...rest}
    >
      <span
        aria-hidden="true"
        data-card-head-icon=""
        className={cn(
          "flex size-admin-tile shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
          iconTone === "agent" ? "bg-agent-soft text-agent" : "bg-surface-muted text-ink"
        )}
      >
        {icon}
      </span>
      <Heading
        id={titleId}
        data-card-head-title=""
        className="min-w-0 break-keep text-body font-semibold text-ink"
      >
        {title}
      </Heading>
      {count !== undefined && count !== null ? (
        <StatusChip tone="neutral" numeric>
          {count}
        </StatusChip>
      ) : null}
      {chip}
      {trailing ? (
        <div className="ms-auto flex shrink-0 items-center" data-card-head-trailing="">
          {trailing}
        </div>
      ) : null}
    </div>
  );
}
