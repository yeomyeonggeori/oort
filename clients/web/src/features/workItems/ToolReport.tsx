import { useId, useRef, useState, type RefObject } from "react";
import { ChevronRight, Ellipsis, Trash2 } from "lucide-react";
import type { ToolReportRow } from "@momo/core/features/workItems/toolReports";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { useOffline } from "@/features/common/useOffline";
import { useLocaleService } from "@/i18n/useLocaleService";
import type { ToolReportRead } from "./useToolReport";

// Reading this as: the line a person's coding tool left on a work item, inside the 「Now」 box of its detail, for internal team users on
// web + Tauri, density 8/10, motion 1/10.
//
// 도구가 남긴 한 줄 (#8080, 확정 시안 A). 도구의 글은 남의 글이다: 링크로 만들지 않고 적힌 그대로 그린다. 시각 · 앞서 남긴 줄 · 지우기는
// 쓴 본인에게만 선다. 무엇을 내줄지는 코어(`toolReportView`)가 정하고, 여기는 그것만 그린다.

const DAY_AND_TIME = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } as const;

export function ToolReport({ report, panel, box }: {
  report: ToolReportRead; panel: RefObject<HTMLElement>;
  /** 들어갈 상자가 없으면 스스로 그린다. `mine`이면 내 줄일 때만 선다. */
  box?: "any" | "mine";
}) {
  const { formatMessage, formatDate, formatTime } = useLocaleService();
  const offline = useOffline();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const view = box === "mine" && report.view?.mine === false ? null : report.view;
  const rows = view === null ? [] : [view.latest, ...view.earlier];
  // 지우면 누른 단추가 사라진다. 초점은 판이 받는다.
  const landing = { get isConnected() { return true; }, focus: () => (opener.current?.isConnected ? opener.current : panel.current)?.focus({ preventScroll: true }) };
  const remove = async () => {
    if (asking === null || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await report.remove(asking);
      setAsking(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const when = (ms: number) => (formatDate(ms) === formatDate(Date.now()) ? formatTime(ms) : formatDate(ms, DAY_AND_TIME));
  const line = (row: ToolReportRow, at: number) => (
    <div className="work-report-line">
      <p id={`${id}-${at}`} className="work-detail-words">{row.text}</p>
      {row.id === null ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="sm" tooltip={false} label={formatMessage("workItems.project.moreOf", { name: formatMessage("workItems.origin.agentReport") })} aria-describedby={`${id}-${at}`} className="tap-target text-ink-muted" onPointerDown={(e) => { opener.current = e.currentTarget; }} onKeyDown={(e) => { opener.current = e.currentTarget; }}>
              <Ellipsis aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem tone="danger" onSelect={() => { setFailed(false); setAsking(row.id); }}><Trash2 className="size-4" aria-hidden="true" />{formatMessage("workItems.report.delete")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
  const block = view === null ? null : (
    <div className="work-report" data-testid="work-report">
      {line(view.latest, 0)}
      <p className="work-report-meta">
        <span className="work-tag">{formatMessage("workItems.origin.agentReport")}</span>
        {view.latest.atMs === null ? null : <span className="work-note-meta" data-numeric="">{when(view.latest.atMs)}</span>}
      </p>
      {view.earlier.length === 0 ? null : (
        <Button size="sm" variant="ghost" aria-expanded={open} className="work-report-fold tap-target" onClick={() => setOpen(!open)}>
          {formatMessage("workItems.report.earlier", { count: view.earlier.length })}
          <ChevronRight aria-hidden="true" className="work-note-fold" />
        </Button>
      )}
      {open && view.earlier.length > 0 ? (
        <ul className="work-report-earlier">
          {view.earlier.map((row, i) => (
            <li key={row.id}>
              {line(row, i + 1)}
              {row.atMs === null ? null : <span className="work-note-meta" data-numeric="">{when(row.atMs)}</span>}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
  return (
    <>
      {box && block ? <div className="work-detail-now">{block}</div> : block}
      <ConfirmDialog
        open={asking !== null && rows.some((row) => row.id === asking)}
        onOpenChange={(next) => { if (!next) setAsking(null); }}
        opener={landing as unknown as HTMLElement}
        tone="destructive"
        title={formatMessage("workItems.report.deleteTitle")}
        description={formatMessage("workItems.flow.redactBody")}
        confirmLabel={formatMessage("workItems.report.delete")}
        busyLabel={formatMessage("workItems.report.deleting")}
        cancelLabel={formatMessage("workItems.create.cancel")}
        busy={busy}
        error={failed ? formatMessage("workItems.report.deleteFailed") : null}
        lockedReason={offline ? formatMessage("workItems.offline.writeLater") : undefined}
        onConfirm={() => void remove()}
        testId="work-report-delete"
      />
    </>
  );
}
