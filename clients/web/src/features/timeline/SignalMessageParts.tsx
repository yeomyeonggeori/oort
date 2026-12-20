import { useEffect, useRef, useState } from "react";
import { Radio, X } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { isDesktop } from "@/lib/tauri";
import { uuidEq, type MembershipRole } from "@momo/core/lib/api";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import {
  applySignalControlResult,
  canViewSignalRawPayload,
  formatSignalSummary,
  hasSignalRawPayload,
  isSignalRawPayloadExpired,
  resolveSignalState,
  resolveSignalStatusLine,
  signalAvailableActions,
  type SignalMessageInfo,
  type SignalRawPayloadView,
  type SignalStateSnapshot,
} from "@momo/core/features/timeline/signal";
import { fetchSignalRawPayload } from "@momo/core/features/timeline/signalApi";
import { MESSAGE_BODY_CLASS } from "./MessageBody";

// =============================================================================
// Signal message presentation on Web & Desktop (ADR-0235 D1 · D3 · D5 · D7 · D10, #7468).
//
// Invariants enforced here:
//   - Address label appears once in the author slot; 「바깥에서 온 글」 sits next to the name.
//   - Test signals show the 「시험 신호」 marker.
//   - Summary body (120 + 300 chars) is strict plain text (0 markdown, 0 mentions, 0 commands, 0 unfurls).
//   - Exactly one status line across all 13 S3 sentences; unverified/agent reports never claim work/PR/merge.
//   - Pause / take over / revert are rendered ONLY when viewer is authorized AND a verified host
//     handler is supplied; failures are always surfaced inline (`role="alert"`).
//   - Masked raw payload viewer is rendered ONLY for verified active human channel members on
//     web/desktop, scoped to `(workspace, channel, message, signal, viewer)` with request
//     cancellation, response-ID validation, and zero stale leakage across switches.
// =============================================================================

export interface SignalRowHandlers {
  workspaceId?: string;
  viewerMemberId?: string | null;
  viewerRole?: MembershipRole | null;
  viewerIsAgent?: boolean;
  viewerIsHuman?: boolean | null;
  viewerStatus?: string | null;
  viewerWorkspaceId?: string | null;
  /** Must be explicitly true (verified active human member of this channel) to open raw payload viewing. */
  isChannelActiveMember?: boolean;
  /** Optional separate server `signal_state` snapshot overriding immutable message props (ADR-0235 D1). */
  signalState?: SignalStateSnapshot | null;
  onJumpToMessage?: (messageId: string) => void;
  onPauseSignal?: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void;
  onTakeOverSignal?: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void;
  onRevertSignalDecision?: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void;
  onLoadSignalRaw?: (signalId: string) => Promise<SignalRawPayloadView>;
}

/** Host-supplied signal callbacks forwarded through Timeline and ThreadPanel. */
export type HostSignalHandlers = Pick<
  SignalRowHandlers,
  "onPauseSignal" | "onTakeOverSignal" | "onRevertSignalDecision" | "onLoadSignalRaw"
>;

const BADGE_CLASS =
  "inline-flex shrink-0 items-center gap-1 rounded-sm border border-line bg-surface-subtle px-1.5 py-0.5 text-meta font-medium text-ink-muted break-keep";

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

interface ScopedRawState {
  scope: string;
  open: boolean;
  loading: boolean;
  error: "unauthorized" | "failed" | null;
  data: SignalRawPayloadView | null;
}

interface ScopedActionError {
  scope: string;
  message: string;
}

interface ScopedSignalState {
  scope: string;
  state: SignalStateSnapshot;
}

function emptyRawState(scope: string): ScopedRawState {
  return { scope, open: false, loading: false, error: null, data: null };
}

function rawResponseMatchesTarget(
  loaded: SignalRawPayloadView,
  messageId: string,
  signalId: string
): boolean {
  if (loaded.messageId !== undefined && loaded.messageId !== null) {
    return uuidEq(loaded.messageId, messageId);
  }
  return uuidEq(loaded.signalId, signalId) || uuidEq(loaded.signalId, messageId);
}

export function SignalStatusStrip({
  messageId,
  channelId,
  messageCreatedAtMs,
  signal,
  directory,
  handlers,
}: {
  messageId: string;
  channelId: string;
  messageCreatedAtMs?: number;
  signal: SignalMessageInfo;
  directory: Directory;
  handlers?: SignalRowHandlers;
}) {
  const formatMessage = useFormatMessage();
  const scopeKey = `${handlers?.workspaceId ?? ""}|${channelId}|${messageId}|${signal.id}|${handlers?.viewerMemberId ?? ""}`;
  const [busyAction, setBusyAction] = useState<"pause" | "takeOver" | "revert" | null>(null);
  const [actionErrorState, setActionErrorState] = useState<ScopedActionError | null>(null);
  const [stateOverride, setStateOverride] = useState<ScopedSignalState | null>(null);
  const [rawState, setRawState] = useState<ScopedRawState>(() => emptyRawState(scopeKey));

  const effectiveState = resolveSignalState(
    signal.state,
    (stateOverride !== null && stateOverride.scope === scopeKey ? stateOverride.state : null) ??
      handlers?.signalState
  );

  const agentMember = effectiveState.agentMemberId
    ? memberFor(directory, effectiveState.agentMemberId)
    : null;
  const assigneeMember = effectiveState.assigneeMemberId
    ? memberFor(directory, effectiveState.assigneeMemberId)
    : null;

  const resolved = resolveSignalStatusLine(formatMessage, effectiveState, {
    agentName: agentMember?.displayName ?? effectiveState.agentName,
    assigneeName: assigneeMember?.displayName ?? effectiveState.assigneeName,
  });

  const actions = signalAvailableActions(effectiveState, {
    viewerMemberId: handlers?.viewerMemberId,
    viewerRole: handlers?.viewerRole,
    viewerIsAgent: handlers?.viewerIsAgent,
    viewerIsHuman: handlers?.viewerIsHuman,
    viewerStatus: handlers?.viewerStatus,
    workspaceId: handlers?.workspaceId,
    viewerWorkspaceId: handlers?.viewerWorkspaceId,
    isChannelActiveMember: handlers?.isChannelActiveMember,
    assignedHumanId: effectiveState.assigneeMemberId,
  });

  // Only render a control when BOTH authorized AND a verified host handler is wired.
  const showPause = actions.canPause && handlers?.onPauseSignal !== undefined;
  const showTakeOver = actions.canTakeOver && handlers?.onTakeOverSignal !== undefined;
  const showRevert = actions.canRevertDecision && handlers?.onRevertSignalDecision !== undefined;

  const surface = isDesktop() ? "desktop" : "web";
  const canViewRaw =
    hasSignalRawPayload(signal) &&
    canViewSignalRawPayload({
      surface,
      isChannelActiveMember: handlers?.isChannelActiveMember === true,
      viewerIsAgent: handlers?.viewerIsAgent,
      viewerIsHuman: handlers?.viewerIsHuman,
      viewerStatus: handlers?.viewerStatus,
      workspaceId: handlers?.workspaceId,
      viewerWorkspaceId: handlers?.viewerWorkspaceId,
    });

  // Refs track the live scope & authorization so in-flight responses arriving after
  // a switch or permission revocation are aborted and discarded immediately.
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const canViewRawRef = useRef(canViewRaw);
  canViewRawRef.current = canViewRaw;
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setStateOverride(null);
  }, [scopeKey, handlers?.signalState]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;
    setRawState(emptyRawState(scopeKey));
    setActionErrorState(null);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current += 1;
    };
  }, [scopeKey, canViewRaw]);

  const currentRaw =
    canViewRaw && rawState.scope === scopeKey ? rawState : emptyRawState(scopeKey);
  const actionError =
    actionErrorState !== null && actionErrorState.scope === scopeKey
      ? actionErrorState.message
      : null;

  useEffect(() => {
    if (!currentRaw.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        abortRef.current?.abort();
        abortRef.current = null;
        requestSeqRef.current += 1;
        setRawState(emptyRawState(activeScopeRef.current));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentRaw.open]);

  const runAction = async (kind: "pause" | "takeOver" | "revert") => {
    if (busyAction !== null) return;
    const handler =
      kind === "pause"
        ? handlers?.onPauseSignal
        : kind === "takeOver"
          ? handlers?.onTakeOverSignal
          : handlers?.onRevertSignalDecision;
    if (!handler) return;
    const scopeAtStart = scopeKey;
    const stateAtStart = effectiveState;
    setBusyAction(kind);
    setActionErrorState(null);
    try {
      const returned = await handler(signal.id);
      if (activeScopeRef.current !== scopeAtStart) return;
      const outcome = applySignalControlResult(stateAtStart, kind, returned);
      if (!outcome.ok) {
        setActionErrorState({
          scope: scopeAtStart,
          message: formatMessage("timeline.signal.actionFailed"),
        });
        return;
      }
      if (returned !== undefined) {
        setStateOverride({ scope: scopeAtStart, state: outcome.state });
      }
    } catch {
      if (activeScopeRef.current === scopeAtStart) {
        setActionErrorState({
          scope: scopeAtStart,
          message: formatMessage("timeline.signal.actionFailed"),
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const closeRawViewer = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;
    setRawState(emptyRawState(activeScopeRef.current));
  };

  const openRawViewer = async () => {
    if (!canViewRaw) return;
    const scopeAtStart = scopeKey;
    const targetMessageId = messageId;
    const targetSignalId = signal.id;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqSeq = ++requestSeqRef.current;

    if (isSignalRawPayloadExpired(signal, messageCreatedAtMs)) {
      setRawState({
        scope: scopeAtStart,
        open: true,
        loading: false,
        error: null,
        data: {
          signalId: targetSignalId,
          messageId: targetMessageId,
          maskedJson: null,
          maskedCount: signal.payload.maskedCount,
          truncated16k: signal.payload.truncated16k,
          expired30d: true,
          sourceUrl: signal.sourceUrl,
        },
      });
      return;
    }

    setRawState({
      scope: scopeAtStart,
      open: true,
      loading: true,
      error: null,
      data: null,
    });

    try {
      const loaded = handlers?.onLoadSignalRaw
        ? await handlers.onLoadSignalRaw(targetSignalId)
        : handlers?.workspaceId
          ? await fetchSignalRawPayload(handlers.workspaceId, targetMessageId, {
              signal: controller.signal,
            })
          : null;

      if (
        requestSeqRef.current !== reqSeq ||
        activeScopeRef.current !== scopeAtStart ||
        !canViewRawRef.current
      ) {
        return;
      }

      if (loaded === null || !rawResponseMatchesTarget(loaded, targetMessageId, targetSignalId)) {
        setRawState({
          scope: scopeAtStart,
          open: true,
          loading: false,
          error: "failed",
          data: null,
        });
        return;
      }

      setRawState({
        scope: scopeAtStart,
        open: true,
        loading: false,
        error: null,
        data: {
          ...loaded,
          maskedJson: loaded.expired30d ? null : loaded.maskedJson,
          sourceUrl: loaded.sourceUrl ?? signal.sourceUrl,
        },
      });
    } catch (err) {
      if (
        requestSeqRef.current !== reqSeq ||
        activeScopeRef.current !== scopeAtStart ||
        !canViewRawRef.current
      ) {
        return;
      }
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? (err as { status?: number }).status
          : undefined;
      // Never infer expiry or existence from 404; only 403 maps to explicit unauthorized.
      setRawState({
        scope: scopeAtStart,
        open: true,
        loading: false,
        error: status === 403 ? "unauthorized" : "failed",
        data: null,
      });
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
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0 break-keep"
            data-row-action=""
            data-testid="signal-jump-earlier"
            onClick={() => handlers.onJumpToMessage?.(resolved.earlierSignalMessageId!)}
          >
            {formatMessage("timeline.signal.actionOpenEarlierSignal")}
          </Button>
        )}
        {showPause && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0 break-keep"
            data-row-action=""
            data-testid="signal-action-pause"
            disabled={busyAction !== null}
            onClick={() => void runAction("pause")}
          >
            {formatMessage("timeline.signal.actionPause")}
          </Button>
        )}
        {showTakeOver && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0 break-keep"
            data-row-action=""
            data-testid="signal-action-take-over"
            disabled={busyAction !== null}
            onClick={() => void runAction("takeOver")}
          >
            {formatMessage("timeline.signal.actionTakeOver")}
          </Button>
        )}
        {showRevert && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0 break-keep"
            data-row-action=""
            data-testid="signal-action-revert"
            disabled={busyAction !== null}
            onClick={() => void runAction("revert")}
          >
            {formatMessage("timeline.signal.actionRevertDecision")}
          </Button>
        )}
        {canViewRaw && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0 break-keep"
            data-row-action=""
            data-testid="signal-action-view-raw"
            onClick={() => void openRawViewer()}
          >
            {formatMessage("timeline.signal.actionViewRaw")}
          </Button>
        )}
      </div>

      {actionError !== null && (
        <p role="alert" className="text-meta text-danger" data-testid="signal-action-error">
          {actionError}
        </p>
      )}

      {currentRaw.open && canViewRaw && (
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
            <IconButton
              size="sm"
              label={formatMessage("timeline.signal.actionCloseRaw")}
              data-testid="signal-raw-close"
              className="rounded-sm text-ink-muted hover:text-ink"
              onClick={closeRawViewer}
            >
              <X className="size-4" aria-hidden="true" />
            </IconButton>
          </div>

          {currentRaw.loading ? (
            <p className="mt-2 text-ink-muted" data-testid="signal-raw-loading">
              {formatMessage("timeline.signal.rawLoading")}
            </p>
          ) : currentRaw.error !== null ? (
            <p className="mt-2 text-danger" data-testid="signal-raw-error">
              {formatMessage(
                currentRaw.error === "unauthorized"
                  ? "timeline.signal.rawUnauthorized"
                  : "timeline.signal.rawFailed"
              )}
            </p>
          ) : currentRaw.data !== null ? (
            <div className="mt-2 flex min-w-0 flex-col gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className={BADGE_CLASS} data-testid="signal-raw-masked">
                  {currentRaw.data.maskedCount > 0
                    ? formatMessage("timeline.signal.rawMaskedCount", {
                        count: currentRaw.data.maskedCount,
                      })
                    : formatMessage("timeline.signal.rawMaskedNone")}
                </span>
                {currentRaw.data.truncated16k && (
                  <span className={BADGE_CLASS} data-testid="signal-raw-truncated">
                    {formatMessage("timeline.signal.rawTruncated16k")}
                  </span>
                )}
              </div>

              {currentRaw.data.sourceUrl !== null && (
                <div className="flex min-w-0 flex-wrap items-baseline gap-1.5" data-testid="signal-raw-source-url-row">
                  <span className="shrink-0 font-medium text-ink-muted">
                    {formatMessage("timeline.signal.rawSourceUrlLabel")}
                  </span>
                  <span
                    className="min-w-0 break-all font-mono text-ink"
                    data-testid="signal-raw-source-url"
                  >
                    {currentRaw.data.sourceUrl}
                  </span>
                </div>
              )}

              {currentRaw.data.expired30d ? (
                <p className="text-ink-muted" data-testid="signal-raw-expired">
                  {formatMessage("timeline.signal.rawExpired30d")}
                </p>
              ) : (
                <pre
                  className="max-h-60 overflow-auto rounded-sm border border-line bg-surface p-2 font-mono text-meta text-ink whitespace-pre-wrap break-all"
                  data-testid="signal-raw-json"
                >
                  {currentRaw.data.maskedJson ?? "{}"}
                </pre>
              )}
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}
