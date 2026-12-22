import { useEffect, useRef } from "react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";

/** 화면이나 창의 묶음을 받지 못한 자리: 한 문장과 「다시 시도」 하나 (#8029). */
export function LoadFailed({
  message,
  retryLabel,
  onRetry,
  busy = false,
  takeFocus = false,
  className,
}: {
  message: string;
  retryLabel: string;
  onRetry: () => void;
  busy?: boolean;
  /** 이 자리가 방금 연 화면을 대신하면 여기로 초점을 옮긴다(`RenderErrorBoundary`와 같은 규칙). */
  takeFocus?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (takeFocus) ref.current?.focus();
  }, [takeFocus]);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      role="alert"
      data-testid="load-failed"
      className={cn(
        "flex min-w-0 max-w-2xl flex-col items-start gap-3 self-start break-keep p-4 focus-visible:focus-ring",
        className
      )}
    >
      <p className="text-body text-ink">{message}</p>
      <Button type="button" variant="secondary" size="sm" aria-busy={busy || undefined} onClick={onRetry}>
        {retryLabel}
      </Button>
    </section>
  );
}
