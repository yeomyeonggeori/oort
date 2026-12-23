import { useEffect, useRef } from "react";
import { InlineBanner } from "@/features/common/States";
import { ComettoTile } from "./ComettoTile";
import type { CallCometto } from "./useCallCometto";

// Reading this as: one attention line for workspace admins on web+Tauri, density 6/10, motion 0/10.

/**
 * 코메토 부르기 한 줄: 할 말 하나와 단추 하나 (#8182). 묻는 말 · 거절 · 결과 · 다음 걸음이 모두 이 자리에서 바뀐다.
 * 단추가 사라지는 결과에서는 초점이 body로 떨어지지 않게 줄이 받는다.
 */
export function CallComettoBand({ call, takeFocus = false }: { call: CallCometto; takeFocus?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const had = useRef(takeFocus);
  useEffect(() => {
    if (!had.current) return;
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (lost) (ref.current?.querySelector("button") ?? ref.current)?.focus();
  }, [call.kind]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="rounded-lg focus-visible:focus-ring"
      onFocus={() => {
        had.current = true;
      }}
    >
      <InlineBanner
        variant="band"
        tone={call.kind === "refused" ? "warn" : "neutral"}
        icon={<ComettoTile />}
        message={call.line}
        detail={call.detail ?? undefined}
        actionLabel={call.action ?? undefined}
        onAction={call.act}
        actionBusy={call.kind === "calling"}
        testId="call-cometto"
      />
    </div>
  );
}
