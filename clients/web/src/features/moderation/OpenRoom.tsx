import { useMemo, type ReactNode } from "react";
import { HiddenContext, useHidden } from "./hiddenContext";

/** 막힌 1:1을 직접 열면 그 안의 옛 글은 차단으로 가리지 않는다(ADR-0241 D5). 그 안에서 신고한 글은 그대로 가린다. */
export function OpenRoom({ open, children }: { open: boolean; children: ReactNode }) {
  const outer = useHidden();
  const value = useMemo(() => (open && outer.book?.blocked ? { ...outer, book: { reported: outer.book.reported } } : outer), [open, outer]);
  return <HiddenContext.Provider value={value}>{children}</HiddenContext.Provider>;
}
