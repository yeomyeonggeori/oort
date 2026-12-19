import { useEffect, useState } from "react";
import { Radio, X } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { isDesktop } from "@/lib/tauri";
import type { MembershipRole } from "@momo/core/lib/api";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import {
  canViewSignalRawPayload,
  formatSignalSummary,
  resolveSignalStatusLine,
  signalAvailableActions,
  type SignalMessageInfo,
  type SignalRawPayloadView,
} from "@momo/core/features/timeline/signal";
import {
  fetchSignalRawPayload,
  pauseSignalExecution,
  revertSignalDecision,
  takeOverSignal,
} from "@momo/core/features/timeline/signalApi";
import { MESSAGE_BODY_CLASS } from "./MessageBody";

// =============================================================================
// Signal message presentation on Web & Desktop (ADR-0235 D1 · D3 · D5 · D7 · D10, #7468).
//
// Invariants enforced here:
//   - Address label appears once in the author slot; 「바깥에서 온 글」 sits next to the name.
//   - Test signals show the 「시험 신호」 marker.
//   - Summary body (120 + 300 chars) is strict plain text (0 markdown, 0 mentions, 0 commands, 0 unfurls).
//   - Exactly one status line across all 13 S3 sentences; agent reports never claim PR/merge.
//   - Pause / take over / revert are rendered only for assigned human or workspace owner/admin.
//   - Masked raw payload viewer is rendered only for active channel members on web/desktop,
//     distinguishing masked count, 16KiB truncation, and 30-day expiry; source_url is plain text
//     with 0 copy buttons and 0 anchor links.
// =============================================================================

export interface SignalRowHandlers {
  workspaceId?: string;
  viewerMemberId?: string | null;
  viewerRole?: MembershipRole | null;
  viewerIsAgent?: boolean;
  /** Defaults to true when rendered inside an active channel view; false blocks raw payload viewing. */
  isChannelActiveMember?: boolean;
  onJumpToMessage?: (messageId: string) => void;
  onPauseSignal?: (signalId: string) => Promise<void> | void;
  onTakeOverSignal?: (signalId: string) => Promise<void> | void;
  onRevertSignalDecision?: (signalId: string) => Promise<void> | void;
  onLoadSignalRaw?: (signalId: string) => Promise<SignalRawPayloadView>;
}

const BADGE_CLASS =
  "inline-flex shrink-0 items-center gap-1 rounded-sm border border-line bg-surface-subtle px-1.5 py-0.5 text-meta font-medium text-ink-muted break-keep";

const ACTION_BTN_CLASS =
  "inline-flex min-h-7 shrink-0 items-center rounded-sm border border-line bg-surface px-2 py-0.5 text-meta font-medium text-ink hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring break-keep disabled:opacity-50";

export function SignalOriginBadges({ signal }: { signal: SignalMessageInfo }) {
  const formatMessage = useFormatMessage();
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1" data-testid="signal-origin-badges">
      <span className={BADGE_CLASS} data-testid="signal-external-badge">
        <Radio className="size-3 shrink-0 text-ink-muted" aria-hidden="true" />
        <span>{formatMessage("timeline.signal.externalBadge")}</span>
      </span>
      {signal.isTest && (
        <span className={BADGE_CLASS} data-testid="signal-test-badge">
          {formatMessage("timeline.signal.testBadge")}
        </span>
      )}
    </span>
  );
}

export function SignalPlainBody({
  signal,
  body,
}: {
  signal: SignalMessageInfo;
  body: string | undefined;
}) {
  const formatMessage = useFormatMessage();
  const { headline, detail } = formatSignalSummary(formatMessage, body, signal.addressLabel);
  return (
    <div className={cn(MESSAGE_BODY_CLASS, "min-w-0 text-ink")} data-testid="signal-plain-body">
      <p className="whitespace-pre-wrap break-words font-medium" data-testid="signal-summary-headline">
        {headline}
      </p>
      {detail !== null && (
        <p className="mt-1 whitespace-pre-wrap break-words text-ink-muted" data-testid="signal-summary-detail">
          {detail}
        </p>
      )}
    </div>
  );
}

export function SignalStatusStrip({
  signal,
  directory,
  handlers,
}: {
  signal: SignalMessageInfo;
  directory: Directory;
  handlers?: SignalRowHandlers;
}) {
  const formatMessage = useFormatMessage();
  const [busyAction, setBusyAction] = useState<"pause" | "takeOver" | "revert" | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const [rawLoading, setRawLoading] = useState(false);
  const [rawError, setRawError] = useState<"unauthorized" | "failed" | null>(null);
  const [rawData, setRawData] = useState<SignalRawPayloadView | null>(null);

  const agentMember = signal.state.agentMemberId
    ? memberFor(directory, signal.state.agentMemberId)
    : null;
  const assigneeMember = signal.state.assigneeMemberId
    ? memberFor(directory, signal.state.assigneeMemberId)
    : null;

  const resolved = resolveSignalStatusLine(formatMessage, signal.state, {
    agentName: agentMember?.displayName ?? signal.state.agentName,
    assigneeName: assigneeMember?.displayName ?? signal.state.assigneeName,
  });

  const actions = signalAvailableActions(signal.state, {
    viewerMemberId: handlers?.viewerMemberId,
    viewerRole: handlers?.viewerRole,
    viewerIsAgent: handlers?.viewerIsAgent,
    assignedHumanId: signal.state.assigneeMemberId,
  });

  const surface = isDesktop() ? "desktop" : "web";
  const canViewRaw = canViewSignalRawPayload({
    surface,
    isChannelActiveMember: handlers?.isChannelActiveMember ?? false,
  });

  useEffect(() => {
    if (!rawOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setRawOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rawOpen]);

  const runAction = async (kind: "pause" | "takeOver" | "revert") => {
    if (busyAction !== null) return;
    setBusyAction(kind);
    try {
      if (kind === "pause") {
        if (handlers?.onPauseSignal) {
          await handlers.onPauseSignal(signal.id);
        } else if (handlers?.workspaceId) {
          await pauseSignalExecution(handlers.workspaceId, signal.id);
        }
      } else if (kind === "takeOver") {
        if (handlers?.onTakeOverSignal) {
          await handlers.onTakeOverSignal(signal.id);
        } else if (handlers?.workspaceId) {
          await takeOverSignal(handlers.workspaceId, signal.id);
        }
      } else {
        if (handlers?.onRevertSignalDecision) {
          await handlers.onRevertSignalDecision(signal.id);
        } else if (handlers?.workspaceId) {
          await revertSignalDecision(handlers.workspaceId, signal.id);
        }
      }
    } finally {
      setBusyAction(null);
    }
  };

  const openRawViewer = async () => {
    if (!canViewRaw) return;
    setRawOpen(true);
    if (signal.payload.expired30d) {
      setRawData({
        signalId: signal.id,
        maskedJson: null,
        maskedCount: signal.payload.maskedCount,
        truncated16k: signal.payload.truncated16k,
        expired30d: true,
        sourceUrl: signal.sourceUrl,
      });
      setRawError(null);
      return;
    }
    setRawLoading(true);
    setRawError(null);
    try {
      const loaded = handlers?.onLoadSignalRaw
        ? await handlers.onLoadSignalRaw(signal.id)
        : handlers?.workspaceId
          ? await fetchSignalRawPayload(handlers.workspaceId, signal.id)
          : {
              signalId: signal.id,
              maskedJson: null,
              maskedCount: signal.payload.maskedCount,
              truncated16k: signal.payload.truncated16k,
              expired30d: signal.payload.expired30d,
              sourceUrl: signal.sourceUrl,
            };
      setRawData({
        ...loaded,
        sourceUrl: loaded.sourceUrl ?? signal.sourceUrl,
      });
    } catch (err) {
      const status = typeof err === "object" && err !== null && "status" in err ? (err as { status?: number }).status : undefined;
      setRawError(status === 403 || status === 404 ? "unauthorized" : "failed");
    } finally {
      setRawLoading(false);
    }
  };

  return (
    <div className="mt-1.5 flex min-w-0 flex-col gap-1.5" data-testid="signal-status-strip">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className="min-w-0 break-words text-meta font-medium text-ink-muted"
          data-testid="signal-status-line"
          data-signal-status={resolved.kind}
        >
          {resolved.text}
        </span>
        {resolved.includesAgentReport && (
          <span className={BADGE_CLASS} data-testid="signal-agent-report-tag">
            {formatMessage("timeline.signal.agentReportTag")}
          </span>
        )}
        {resolved.earlierSignalMessageId && handlers?.onJumpToMessage && (
          <button
            type="button"
            className={ACTION_BTN_CLASS}
            data-row-action=""
            data-testid="signal-jump-earlier"
            onClick={() => handlers.onJumpToMessage?.(resolved.earlierSignalMessageId!)}
          >
            {formatMessage("timeline.signal.actionOpenEarlierSignal")}
          </button>
        )}
        {actions.canPause && (
          <button
            type="button"
            className={ACTION_BTN_CLASS}
            data-row-action=""
            data-testid="signal-action-pause"
            disabled={busyAction !== null}
            onClick={() => void runAction("pause")}
          >
            {formatMessage("timeline.signal.actionPause")}
          </button>
        )}
        {actions.canTakeOver && (
          <button
            type="button"
            className={ACTION_BTN_CLASS}
            data-row-action=""
            data-testid="signal-action-take-over"
            disabled={busyAction !== null}
            onClick={() => void runAction("takeOver")}
          >
            {formatMessage("timeline.signal.actionTakeOver")}
          </button>
        )}
        {actions.canRevertDecision && (
          <button
            type="button"
            className={ACTION_BTN_CLASS}
            data-row-action=""
            data-testid="signal-action-revert"
            disabled={busyAction !== null}
            onClick={() => void runAction("revert")}
          >
            {formatMessage("timeline.signal.actionRevertDecision")}
          </button>
        )}
        {canViewRaw && (
          <button
            type="button"
            className={ACTION_BTN_CLASS}
            data-row-action=""
            data-testid="signal-action-view-raw"
            onClick={() => void openRawViewer()}
          >
            {formatMessage("timeline.signal.actionViewRaw")}
          </button>
        )}
      </div>

      {rawOpen && canViewRaw && (
        <section
          role="region"
          aria-label={formatMessage("timeline.signal.rawTitle")}
          className="min-w-0 rounded-md border border-line bg-surface-subtle p-3 text-meta text-ink"
          data-testid="signal-raw-viewer"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <h3 className="truncate font-semibold text-ink">
              {formatMessage("timeline.signal.rawTitle")}
            </h3>
            <button
              type="button"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-surface-hover focus-visible:focus-ring"
              aria-label={formatMessage("timeline.signal.actionCloseRaw")}
              data-testid="signal-raw-close"
              onClick={() => setRawOpen(false)}
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>

          {rawLoading ? (
            <p className="mt-2 text-ink-muted" data-testid="signal-raw-loading">
              {formatMessage("timeline.signal.rawLoading")}
            </p>
          ) : rawError !== null ? (
            <p className="mt-2 text-danger" data-testid="signal-raw-error">
              {formatMessage(
                rawError === "unauthorized"
                  ? "timeline.signal.rawUnauthorized"
                  : "timeline.signal.rawFailed"
              )}
            </p>
          ) : rawData !== null ? (
            <div className="mt-2 flex min-w-0 flex-col gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className={BADGE_CLASS} data-testid="signal-raw-masked">
                  {rawData.maskedCount > 0
                    ? formatMessage("timeline.signal.rawMaskedCount", {
                        count: rawData.maskedCount,
                      })
                    : formatMessage("timeline.signal.rawMaskedNone")}
                </span>
                {rawData.truncated16k && (
                  <span className={BADGE_CLASS} data-testid="signal-raw-truncated">
                    {formatMessage("timeline.signal.rawTruncated16k")}
                  </span>
                )}
              </div>

              {rawData.sourceUrl !== null && (
                <div className="flex min-w-0 flex-wrap items-baseline gap-1.5" data-testid="signal-raw-source-url-row">
                  <span className="shrink-0 font-medium text-ink-muted">
                    {formatMessage("timeline.signal.rawSourceUrlLabel")}
                  </span>
                  <span
                    className="min-w-0 break-all font-mono text-ink"
                    data-testid="signal-raw-source-url"
                  >
                    {rawData.sourceUrl}
                  </span>
                </div>
              )}

              {rawData.expired30d ? (
                <p className="text-ink-muted" data-testid="signal-raw-expired">
                  {formatMessage("timeline.signal.rawExpired30d")}
                </p>
              ) : (
                <pre
                  className="max-h-60 overflow-auto rounded-sm border border-line bg-surface p-2 font-mono text-meta text-ink whitespace-pre-wrap break-all"
                  data-testid="signal-raw-json"
                >
                  {rawData.maskedJson ?? "{}"}
                </pre>
              )}
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}
