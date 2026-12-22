import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

/** 접힌 한 줄. 연결 창과 값 카드가 같은 모양으로 보조 내용을 접는다(설정의 접힌 줄과 같은 꼴). */
export function Fold({
  summary,
  open,
  children,
  testId,
}: {
  summary: ReactNode;
  /** 참이면 펼쳐 둔다. 없으면 사람이 여닫는 대로 둔다. */
  open?: boolean;
  children: ReactNode;
  testId: string;
}) {
  return (
    <details className="group min-w-0" open={open || undefined} data-testid={testId}>
      <summary className="-mx-1 flex cursor-pointer list-none items-center gap-1 rounded-sm px-1 py-2 text-meta text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="size-4 shrink-0 transition-transform group-open:rotate-90"
        />
        <span className="min-w-0 break-keep">{summary}</span>
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  );
}
