import { ExpressionsContext } from "./context";
import { watchExpressionChanges } from "@/lib/realtime";
import { getAccountLedger, getCurrentSlot } from "@/lib/session";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { everyWhileVisible } from "@/features/common/everyWhileVisible";
import { photoFixtureFromQuery } from "@momo/core/features/expressions/photo";
import { MANUAL_UPLOAD_CODES } from "@momo/core/features/expressions/types";
import type { ManualUploadCode } from "@momo/core/features/expressions/types";
import { ExpressionStore } from "./ExpressionStore";
import { sweepExpressionDiskOutside } from "./disk/boot";
import { expressionSlotDiskName } from "./disk/idb";
import { openExpressionDisk } from "./disk/open";
import { expressionNoticeHandlers } from "./notices";
import { createExpressionFixtureTransport, expressionHttpTransport } from "./transport";

export function TeamExpressionsProvider({ children }: { children: ReactNode }) {
  const { workspaceId, session, connStatus, realtime } = useSession();
  const offline = useOffline();
  const memberId = session.member.id;
  const [accountSlot] = useState(getCurrentSlot);
  const store = useMemo(() => {
    const query = new URLSearchParams(window.location.search);
    const failure = query.get("expressionFailure") as ManualUploadCode | null;
    const fixture = import.meta.env.DEV && query.get("expressions") === "fixture";
    const transport = fixture
      ? createExpressionFixtureTransport(workspaceId, memberId, failure && MANUAL_UPLOAD_CODES.includes(failure) ? failure : undefined, photoFixtureFromQuery(query))
      : expressionHttpTransport;
    // 이모티콘 그림의 기기 캐시(ADR-0218 §14 · ADR-0227 D5): 디스크 칸을 못 열면(`null`) 지금처럼 메모리만 쓴다. 개발용 가짜 서버의 그림은 디스크에 두지 않는다.
    return new ExpressionStore(workspaceId, memberId, transport, undefined, fixture ? null : openExpressionDisk(workspaceId, memberId, undefined, accountSlot), accountSlot);
  }, [workspaceId, memberId, accountSlot]);
  // 시작 청소의 둘째 걸음(§14 M2.5 · ADR-0227 D5): 장부에 살아 있는 계정의 보관 칸은 유지하고 그 밖의 고아 칸만 지운다.
  useEffect(() => {
    const keepNames = (getAccountLedger()?.rows ?? [])
      .filter((row) => !row.removing)
      .map((row) => expressionSlotDiskName(row.workspaceId, row.memberId, row.slot))
      .filter((name): name is string => name !== null);
    void sweepExpressionDiskOutside(workspaceId, memberId, undefined, accountSlot, keepNames);
  }, [workspaceId, memberId, accountSlot]);
  useEffect(() => {
    store.setOffline(offline);
    if (!offline) void store.refresh();
  }, [store, offline, connStatus]);
  useEffect(() => {
    if (!realtime) return;
    const notices = expressionNoticeHandlers(store);
    return watchExpressionChanges(realtime, workspaceId, notices.changed, notices.resync, notices.detail);
  }, [store, realtime, memberId, workspaceId]);
  useEffect(() => {
    const refresh = () => { if (navigator.onLine) void store.refresh(); };
    window.addEventListener("focus", refresh);
    // Foreground and periodic full reads also recover from missed catalogue signals. The periodic read skips a hidden
    // window and catches up once when it is shown again (#5660: the desktop webview keeps running behind the window).
    const stopPeriodic = everyWhileVisible(refresh, 30000);
    return () => { stopPeriodic(); window.removeEventListener("focus", refresh); store.dispose(); };
  }, [store]);
  return <ExpressionsContext.Provider value={store} key={`${workspaceId}:${memberId}`}>{children}</ExpressionsContext.Provider>;
}
