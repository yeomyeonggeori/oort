import { Headphones, Lock } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Tooltip } from "@/design/ui/tooltip";

/**
 * 남이 연 허들의 「참가」 · 「가득 찼어요」 알약 (시안 19 U1 · U2 · U8-5, #2766 · #6447).
 * 채널 머리(`HuddleHeaderControl`)와 대화 안 기록 글 카드(`HuddleRecordRow`)가 같은 부품을 쓴다.
 *
 *   · 참가 가능 — 공용 `Button` 기본 종류(`variant="default"`, 채움 위 초점 고리 `focus-ring-on-primary` 포함) 위에
 *                 초록 바탕(`bg-ok`) · `text-surface` 채움만 얹는다(헤드폰 + 「참가」).
 *   · 가득 참   — 공용 `Button` 중립 종류(`variant="secondary"`) + `aria-disabled="true"`(초점 · 툴팁 유지, 이유 낭독) ·
 *                 자물쇠 + 「가득 찼어요」.
 *
 * 글자 크기는 공용 `Button size="sm"`의 뜻에 맞는 `text-meta`(12px)를 그대로 쓴다(코드용 `text-code` 금지).
 * `placement="header"`는 칩과 같은 높이(`h-control`, 32px)와 좁은 머리(`< 29rem`) 원형 아이콘 접힘(`channel-head-join-pill`)을 얹고,
 * `placement="card"`는 카드 줄 높이(`h-control-sm`, 28px) 그대로 선다.
 */
export function HuddleJoinPill({
  testId,
  label,
  text,
  busy,
  locked,
  placement = "header",
  className,
  onClick,
}: {
  testId: string;
  label: string;
  text: string;
  busy?: boolean;
  locked?: boolean;
  placement?: "header" | "card";
  className?: string;
  onClick?: () => void;
}) {
  const headerClass = placement === "header" ? "channel-head-join-pill h-control" : undefined;
  if (locked) {
    return (
      <Tooltip label={label} side={placement === "card" ? "top" : "bottom"} className={className}>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={undefined}
          aria-label={label}
          aria-disabled="true"
          data-testid={testId}
          data-huddle-locked="true"
          className={cn(
            "shrink-0 cursor-not-allowed gap-1 font-semibold text-ink-muted hover:bg-surface-muted aria-disabled:active:transform-none",
            headerClass
          )}
        >
          <Lock aria-hidden="true" />
          <span data-join-label>{text}</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={label} side={placement === "card" ? "top" : "bottom"} className={className}>
      <Button
        type="button"
        variant="default"
        size="sm"
        busy={busy}
        onClick={onClick}
        aria-label={label}
        data-testid={testId}
        className={cn("shrink-0 gap-1 bg-ok font-semibold text-surface", headerClass)}
      >
        {!busy && <Headphones aria-hidden="true" />}
        <span data-join-label>{text}</span>
      </Button>
    </Tooltip>
  );
}
