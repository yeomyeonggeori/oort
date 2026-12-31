import { Check, Ellipsis, Folder, Laptop, Terminal, X } from "lucide-react";
import { HARNESS_BRAIN, HARNESS_LABEL } from "@momo/core/features/onboarding/aiConnect";
import { paneActivity } from "@momo/core/features/projects/panes";
import { NeedsReply } from "@/features/common/NeedsReply";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AttachToolMark } from "./repoAttach/AttachToolMark";
import type { PaneRow } from "./useProjectPanes";
import "./panes.css";

export function ToolMark({ panes, size = "row" }: { panes: PaneRow[]; size?: "row" | "child" | "large" }) {
  const format = useFormatMessage();
  const tool = panes[0]?.tool;
  if (!tool) return <Folder className="size-4 shrink-0 text-icon" aria-hidden="true" />;
  const name = tool === "shell" ? format("workItems.panes.terminal") : tool === "codex" ? HARNESS_BRAIN.codex : HARNESS_LABEL.claude;
  return (
    <span className="pane-tool" data-size={size} data-tool={tool} data-count={Math.min(3, panes.length)} role="img" aria-label={name}>
      {tool === "shell" ? <Terminal aria-hidden="true" /> : <AttachToolMark tool={tool} />}
    </span>
  );
}

export function PaneIdentity({ pane, full = false }: { pane: PaneRow; full?: boolean }) {
  const format = useFormatMessage();
  const tool = pane.tool === "shell" ? format("workItems.panes.terminal") : pane.tool === "codex" ? HARNESS_BRAIN.codex : HARNESS_LABEL.claude;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3 text-ink">
      <ToolMark panes={[pane]} size="large" />
      <div className="min-w-0 flex-1">
        <div className={full ? "break-words text-body font-semibold" : "truncate text-body font-semibold"}>{pane.label}</div>
        <div className="flex flex-wrap items-center gap-1 text-meta text-ink-muted">
          {tool} · <Laptop className="size-3 shrink-0" aria-hidden="true" /><span className={full ? "min-w-0 break-words" : "truncate"}>{pane.hostAlias}</span>
        </div>
      </div>
    </div>
  );
}

export function PaneStatus({ panes, mode = "side" }: { panes: PaneRow[]; mode?: "side" | "row" | "detail" }) {
  const format = useFormatMessage();
  if (!panes.length) return null;
  const active = panes.filter((p) => !p.offline);
  const activity = paneActivity(active);
  const state = (panes.length === 1 ? panes[0] : undefined)?.state;
  const message = state === "checking" ? format("workItems.panes.checking")
    : state === "stopping" ? format("workItems.panes.stopping")
    : !active.length ? format("workItems.panes.off")
    : mode === "detail" && !activity ? format("workItems.panes.running") : null;
  if (message) {
    return <span className="min-w-0 text-meta text-ink-muted" role="status">{message}</span>;
  }
  if (activity === "needs_input") {
    return mode === "side" ? <span className="size-2 shrink-0 rounded-full bg-signal" role="img" aria-label={format("workItems.panes.needsInput")} />
      : <NeedsReply className="rounded-full bg-signal-soft px-2 py-1" />;
  }
  if (activity === "working") return <Ellipsis className="size-4 shrink-0 text-ink-muted" role="img" aria-label={format("workItems.panes.working")} />;
  if (activity === "done") return <Check className="size-4 shrink-0 text-ok" role="img" aria-label={format("workItems.activity.finished")} />;
  if (activity === "failed") return <X className="size-4 shrink-0 text-danger" role="img" aria-label={format("workItems.panes.failed")} />;
  return null;
}
