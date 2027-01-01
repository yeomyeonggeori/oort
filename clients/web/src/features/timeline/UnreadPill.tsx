import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { UNREAD_PILL_EXIT_MS, UNREAD_PILL_MOTION } from "@/design/motion";
import { formatChipCount } from "@momo/core/features/sidebar/rowEmphasis";
import type { LocaleService } from "@momo/core/i18n";

// =============================================================================
// 타임라인 이동 알약 (BF-A2 · #6505, 시안 7 D1).
//
// 하단 「최신 메시지로 이동」과 상단 「안 읽은 메시지로」는 목적지만 다르고 옷은 같다.
// 줄 도구 막대·고른 글 서식 막대와 같은 재료(`toolbar-float`)의 완전 알약(높이 32,
// 손가락 44, 12 굵게)을 한 클래스로 입는다. 불투명으로 되돌렸던 면(#8057: 4px 블러에서 뒤 글자가 비쳤다)은 #8126에서 다시 유리다.
// 12px 블러가 뒤의 글자를 뭉갠다.
// =============================================================================

/** 위·아래 이동 알약이 함께 입는 한 클래스(시안 7 D1). */
export const UNREAD_PILL_CLASS = cn(
  "pointer-events-auto flex h-control tap-target items-center gap-2 rounded-full toolbar-float px-float-pill text-meta font-semibold text-ink press hover:bg-surface-hover focus-visible:focus-ring",
  UNREAD_PILL_MOTION
);

/** 새 글이 있을 때 알약 끝에 얹는 잉크 수 배지(시안 7 D1). */
export const UNREAD_PILL_BADGE_CLASS =
  "sidebar-badge bg-primary text-on-primary";

export function UnreadPill({
  direction,
  label,
  accessibleLabel,
  onClick,
  testId,
  count,
  leaving = false,
  onExited,
}: {
  direction: "up" | "down";
  label: ReactNode;
  accessibleLabel: string;
  onClick: () => void;
  testId: string;
  count?: number;
  /** 사라짐 애니메이션(120ms) 재생 중 여부. 떠나는 동안은 포인터·초점·테스트 표지를 내려놓는다. */
  leaving?: boolean;
  onExited?: () => void;
}) {
  const Arrow = direction === "up" ? ArrowUp : ArrowDown;
  const showBadge = count !== undefined && count > 0;
  return (
    <button
      type="button"
      data-testid={leaving ? undefined : testId}
      data-pill-leaving={leaving ? testId : undefined}
      data-state={leaving ? "closed" : "open"}
      data-unread-pill=""
      data-new-count={count}
      data-direction={direction}
      aria-label={accessibleLabel}
      aria-hidden={leaving ? true : undefined}
      tabIndex={leaving ? -1 : undefined}
      onClick={() => {
        if (!leaving) onClick();
      }}
      onAnimationEnd={(event) => {
        if (leaving && event.target === event.currentTarget) onExited?.();
      }}
      className={UNREAD_PILL_CLASS}
    >
      <Arrow className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{label}</span>
      {showBadge && (
        <span
          className={UNREAD_PILL_BADGE_CLASS}
          data-numeric
          data-unread-pill-badge=""
          aria-hidden="true"
        >
          {formatChipCount(count)}
        </span>
      )}
    </button>
  );
}

/**
 * 이동 알약의 나타남(180ms)·사라짐(120ms) 수명 주기(#6505, 시안 7 D1).
 * `visible`이 거짓이 되면 마지막 수(count)를 유지한 채 사라짐 애니메이션 동안만 노드를 남기고
 * `animationend`(또는 사다리 instant 120ms 안전 타이머) 뒤 뗀다. 동작 줄이기·채널 전환(`resetKey` 변경)에서는
 * 사라짐을 두지 않고 즉시 뗀다.
 */
export function useUnreadPillPresence(
  visible: boolean,
  count: number,
  reducedMotion: boolean,
  resetKey: number
): { mounted: boolean; leaving: boolean; count: number; onExited: () => void } {
  const [state, setState] = useState<{
    phase: "hidden" | "open" | "leaving";
    count: number;
    resetKey: number;
  }>(() => ({ phase: visible ? "open" : "hidden", count, resetKey }));

  let phase = state.phase;
  let shownCount = state.count;
  if (state.resetKey !== resetKey) {
    phase = visible ? "open" : "hidden";
    shownCount = count;
    setState({ phase, count, resetKey });
  } else if (visible) {
    phase = "open";
    shownCount = count;
    if (state.phase !== "open" || state.count !== count) {
      setState({ phase: "open", count, resetKey });
    }
  } else if (state.phase === "open") {
    phase = reducedMotion ? "hidden" : "leaving";
    setState({ phase, count: state.count, resetKey });
  } else if (state.phase === "leaving" && reducedMotion) {
    phase = "hidden";
    setState({ phase: "hidden", count: state.count, resetKey });
  }

  useEffect(() => {
    if (phase !== "leaving") return undefined;
    const timer = window.setTimeout(() => {
      setState((current) =>
        current.phase === "leaving" ? { ...current, phase: "hidden" } : current
      );
    }, UNREAD_PILL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const onExited = useCallback(() => {
    setState((current) =>
      current.phase === "leaving" ? { ...current, phase: "hidden" } : current
    );
  }, []);

  return {
    mounted: phase !== "hidden",
    leaving: phase === "leaving",
    count: shownCount,
    onExited,
  };
}

/** 타임라인 스크롤러 위/아래에 띄우는 자리. 클릭은 필만 받고 아래 행은 통과. */
export function UnreadPillDock({
  side,
  start = false,
  children,
}: {
  side: "top" | "bottom";
  start?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 layer-content-float flex",
        start ? "justify-start px-4" : "justify-center",
        side === "top" ? "talk-pill-top" : "talk-pill-bottom"
      )}
    >
      {children}
    </div>
  );
}

/** 화면에 보이는 알약 문구. 새 글이 있으면 짧은 이름(「새 메시지」) + 잉크 수 배지(UnreadPill이 붙인다). */
export function jumpLatestLabel(formatMessage: LocaleService["formatMessage"], newCount: number): ReactNode {
  if (newCount > 0) {
    return formatMessage("timeline.unread.newLabel");
  }
  return formatMessage("timeline.unread.jumpLatest");
}

export function jumpUnreadLabel(formatMessage: LocaleService["formatMessage"], count: number): ReactNode {
  // 하단과 동형. 방향은 화살표가 진다 (design-review L-1).
  return jumpLatestLabel(formatMessage, count);
}

/** 낭독 이름: 새 글이 있으면 「새 메시지 N개 보기」, 없으면 「최신 메시지로 이동」 그대로다. */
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
