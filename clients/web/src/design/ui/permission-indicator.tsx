import type { HTMLAttributes } from "react";
import { Lock } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 관리 화면 공용 「권한 표시」 부품 (시안 10 H9, #6625).
//
// 자물쇠 12 (`size-3`) + 글 12 흐림 (`text-meta text-ink-muted`).
// 낱말은 정확히 둘뿐이고 호출부가 임의 문구를 넘기지 못하게 `scope` 열거형으로 고정한다:
//   · operator        「운영자만 바꿔요」 (서버 몫: 키 · Hermes · 팀의 기본 AI)
//   · workspaceAdmin  「소유자·관리자만 바꿔요」 (워크스페이스 몫: 에이전트 만들기 · 외부 연결 · 팀 기억 스위치)
// =============================================================================

export const PERMISSION_INDICATOR_SCOPES = {
  operator: "common.permission.operatorOnly",
  workspaceAdmin: "common.permission.workspaceAdminOnly",
} as const;

export type PermissionScope = keyof typeof PERMISSION_INDICATOR_SCOPES;

export interface PermissionIndicatorProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  /** 권한 몫: 서버(`operator`) 또는 워크스페이스(`workspaceAdmin`). */
  scope: PermissionScope;
  testId?: string;
}

export function PermissionIndicator({
  scope,
  className,
  testId,
  ...rest
}: PermissionIndicatorProps) {
  const formatMessage = useFormatMessage();
  return (
    <span
      data-permission-indicator=""
      data-permission-scope={scope}
      data-testid={testId}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-meta text-ink-muted",
        className
      )}
      {...rest}
    >
      <Lock aria-hidden="true" className="size-3 shrink-0" />
      <span>{formatMessage(PERMISSION_INDICATOR_SCOPES[scope])}</span>
    </span>
  );
}
