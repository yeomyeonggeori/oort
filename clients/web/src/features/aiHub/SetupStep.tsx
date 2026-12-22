import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "@/design/lib/cn";

/**
 * 차례가 있는 준비 줄 하나(번호 · 이름 · 한 줄 설명 · 단추). 「모델과 키」의 도우미 켜기(#3893)와 개요의 Hermes 첫 걸음(#8153)이
 * 함께 쓴다. `state` 를 주면 지금 할 걸음의 번호가 채워지고, 아직인 걸음은 이름이 흐리다. 주지 않으면 모든 걸음이 같은 무게다.
 */
export function SetupStep({
  index,
  done,
  state,
  title,
  doneLabel,
  detail = null,
  action = null,
  children,
  testId,
}: {
  index: number;
  done: boolean;
  /** 끝나지 않은 걸음의 자리: 지금 할 걸음(`now`)이거나 앞 걸음을 기다리는 걸음(`later`). */
  state?: "now" | "later";
  title: string;
  /** 끝난 걸음의 낭독 말. 눈에는 체크 표시가 말한다. */
  doneLabel: string;
  detail?: ReactNode;
  action?: ReactNode;
  /** 이름 아래에 펼치는 내용(로그인 줄 · 모델 고르개). */
  children?: ReactNode;
  testId: string;
}) {
  return (
    <li
      className="flex min-w-0 flex-col gap-2"
      aria-current={!done && state === "now" ? "step" : undefined}
      data-testid={testId}
      data-done={done ? "yes" : "no"}
      data-state={done ? undefined : state}
    >
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span
            className={cn(
              "mt-px flex size-6 shrink-0 items-center justify-center rounded-full text-timestamp font-semibold",
              done
                ? "bg-ok-soft text-ok"
                : state === "now"
                  ? "bg-primary text-on-primary"
                  : "bg-muted-soft text-ink-muted"
            )}
            aria-hidden="true"
            data-numeric
          >
            {done ? <Check className="size-3" /> : index}
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <span className={cn("text-body font-semibold", !done && state === "later" ? "text-ink-muted" : "text-ink")}>
              {title}
              {done && <span className="sr-only">, {doneLabel}</span>}
            </span>
            {detail && <span className="break-keep text-meta text-ink-muted">{detail}</span>}
          </div>
        </div>
        {action && <div className="ms-1 flex shrink-0 ps-8 sm:ms-0 sm:ps-0">{action}</div>}
      </div>
      {children && <div className="ms-1 flex min-w-0 flex-col ps-8">{children}</div>}
    </li>
  );
}
