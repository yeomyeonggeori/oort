import type { ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/design/lib/cn";
import type { LocaleService } from "@momo/core/i18n";

// =============================================================================
// 타임라인 점프 필 (BF-A2).
//
// 하단 「최신으로」와 상단 「안읽음으로」는 목적지만 다르고 옷은 같다. 두 벌을
// 그리면 한쪽만 손대는 다음 티켓이 얼굴을 가른다 — 그래서 direction 하나로
// 같은 버튼을 쓴다 (buzz UnreadPill 동형).
// =============================================================================

/** 하단 jump-latest가 쓰던 클래스. 상단 필도 이 한 줄을 입는다. */
export const UNREAD_PILL_CLASS =
  "pointer-events-auto flex h-control-sm tap-target items-center gap-2 rounded-sm border border-line-strong bg-surface-raised px-3 text-meta text-ink shadow-lg press hover:bg-surface-hover focus-visible:focus-ring";

export function UnreadPill({
  direction,
  label,
  accessibleLabel,
  onClick,
  testId,
  count,
}: {
  direction: "up" | "down";
  label: ReactNode;
  accessibleLabel: string;
  onClick: () => void;
  testId: string;
  count?: number;
}) {
  const Arrow = direction === "up" ? ArrowUp : ArrowDown;
  return (
    <button
      type="button"
      data-testid={testId}
      data-unread-pill=""
      data-new-count={count}
      data-direction={direction}
      aria-label={accessibleLabel}
      onClick={onClick}
      className={UNREAD_PILL_CLASS}
    >
      <Arrow className="size-4 shrink-0" aria-hidden="true" />
      {/* 라벨은 한 조각. flex 자식으로 쪼개면 gap이 낱말 사이에 끼어
          「새 메시지  1  개」가 된다. */}
      <span>{label}</span>
    </button>
  );
}

/** 타임라인 스크롤러 위/아래에 띄우는 자리. 클릭은 필만 받고 아래 행은 통과. */
export function UnreadPillDock({
  side,
  children,
}: {
  side: "top" | "bottom";
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 layer-content-float flex justify-center",
        side === "top" ? "top-2" : "bottom-2"
      )}
    >
      {children}
    </div>
  );
}

export function jumpLatestLabel(formatMessage: LocaleService["formatMessage"], newCount: number): ReactNode {
  if (newCount > 0) {
    const count = String(newCount);
    const text = formatMessage("timeline.unread.newCount", { count });
    const at = text.indexOf(count);
    if (at >= 0) {
      return <>{text.slice(0, at)}<span data-numeric>{count}</span>{text.slice(at + count.length)}</>;
    }
    return text;
  }
  return formatMessage("timeline.unread.jumpLatest");
}

export function jumpUnreadLabel(formatMessage: LocaleService["formatMessage"], count: number): ReactNode {
  // 하단과 동형. 방향은 화살표가 진다 (design-review L-1).
  return jumpLatestLabel(formatMessage, count);
}

/** 보이는 문장과 같은 이름. 새 aria-label을 붙이면 낭독이 달라진다. */
export function jumpLatestAriaLabel(formatMessage: LocaleService["formatMessage"], newCount: number): string {
  if (newCount > 0) {
    return formatMessage("timeline.unread.newCount", { count: String(newCount) });
  }
  return formatMessage("timeline.unread.jumpLatest");
}

/**
 * 상단만 「위쪽의」를 붙인다. N이 동결이라 그 방향이 참이고, 두 필 접근명이
 * 숫자만 다른 낭독을 가른다. 화면 문장은 화살표가 방향을 진다.
 */
export function jumpUnreadAriaLabel(formatMessage: LocaleService["formatMessage"], count: number): string {
  return formatMessage("timeline.unread.aboveCount", { count: String(count) });
}
