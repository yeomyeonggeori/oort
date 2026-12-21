import { useId, useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import {
  MISSED_CARD_VISIBLE_DIGESTS,
  type MissedCardState,
} from "@momo/core/features/memory/presentation";
import { EvidenceLinks } from "./EvidenceLinks";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 놓친 대화 요약 카드 (ADR-0196 D12 V1, #3165). The view half: it draws a
// `MissedCardState` and nothing else. Every state is a function of what the
// server returned (`deriveMissedCard`); this file writes no summary of its own
// and has no "regenerating" line, because a stale digest is hidden by the
// database and the API cannot say it is being rebuilt.
//
// A flat band above the timeline, not a floating card: it belongs to the
// channel the reader just opened, and it leaves with one press.
// =============================================================================

export function MissedSummaryCard({
  state,
  channelId,
  onRetry,
  onDismiss,
  onJump,
}: {
  state: Exclude<MissedCardState, { kind: "hidden" }>;
  channelId: string;
  onRetry: () => void;
  onDismiss: () => void;
  onJump?: (messageId: string, seq: number) => void;
}) {
  const [showOlder, setShowOlder] = useState(false);
  const headingId = useId();
  const formatMessage = useFormatMessage();
  return (
    <section
      aria-labelledby={headingId}
      data-testid="missed-summary-card"
      data-state={state.kind}
      className="mx-4 my-2 flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface px-4 py-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-body font-semibold text-ink">
          {formatMessage("memory.missed.title")}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          className="tap-target"
          aria-label={formatMessage("memory.missed.dismiss")}
          data-testid="missed-summary-dismiss"
          onClick={onDismiss}
        >
          <X aria-hidden="true" />
        </Button>
      </div>

      {state.kind === "loading" && (
        <div
          role="status"
          aria-busy="true"
          data-testid="missed-summary-loading"
          className="flex flex-col gap-2"
        >
          <span className="sr-only">{formatMessage("memory.missed.loading")}</span>
          <span className="h-3 w-full rounded-sm bg-surface-muted" aria-hidden="true" />
          <span className="h-3 w-4/5 rounded-sm bg-surface-muted" aria-hidden="true" />
          <span className="h-3 w-3/5 rounded-sm bg-surface-muted" aria-hidden="true" />
        </div>
      )}

      {(state.kind === "off" ||
        state.kind === "notYet" ||
        state.kind === "empty") && (
        <p
          className="break-keep text-body text-ink-muted"
          data-testid={`missed-summary-${state.kind}`}
        >
          {formatMessage(
            state.kind === "off" ? `memory.missedOff.${state.reason}` : `memory.missed.${state.kind}`
          )}
        </p>
      )}

      {state.kind === "error" && (
        <div className="flex flex-wrap items-center gap-3" role="alert">
          <p
            className="break-keep text-body text-ink"
            data-testid="missed-summary-error"
          >
            {formatMessage("memory.missed.error")}
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="tap-target"
            data-testid="missed-summary-retry"
            onClick={onRetry}
          >
            {formatMessage("common.action.retry")}
          </Button>
        </div>
      )}

      {state.kind === "ready" && (
        <ReadyBody
          state={state}
          channelId={channelId}
          showOlder={showOlder}
          onToggleOlder={() => setShowOlder((value) => !value)}
          onJump={onJump}
        />
      )}
    </section>
  );
}

function ReadyBody({
  state,
  channelId,
  showOlder,
  onToggleOlder,
  onJump,
}: {
  state: Extract<MissedCardState, { kind: "ready" }>;
  channelId: string;
  showOlder: boolean;
  onToggleOlder: () => void;
  onJump?: (messageId: string, seq: number) => void;
}) {
  const formatMessage = useFormatMessage();
  const olderCount = Math.max(0, state.digests.length - MISSED_CARD_VISIBLE_DIGESTS);
  const digests = showOlder
    ? state.digests
    : state.digests.slice(olderCount);
  return (
    <div className="flex max-h-pane min-w-0 flex-col gap-3 overflow-y-auto">
      {olderCount > 0 && (
        <button
          type="button"
          className="self-start rounded-sm text-meta text-ink-muted press hover:text-ink focus-visible:focus-ring"
          aria-expanded={showOlder}
          data-testid="missed-summary-older"
          onClick={onToggleOlder}
        >
          {showOlder
            ? formatMessage("memory.missed.hideOlder")
            : formatMessage("memory.missed.showOlder", { count: olderCount })}
        </button>
      )}
      {digests.map((digest) => (
        <article
          key={digest.id}
          className={cn("min-w-0")}
          data-testid="missed-summary-digest"
        >
          <p className="whitespace-pre-line break-keep text-body text-ink">
            {digest.body}
          </p>
          <p className="mt-1 text-meta text-ink-muted">{formatMessage("memory.missed.source", { count: digest.sourceCount })}</p>
          <EvidenceLinks
            evidence={digest.evidence}
            currentChannelId={channelId}
            onJump={onJump}
            testId="missed-summary-evidence"
          />
        </article>
      ))}
      {state.behindHead && (
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid="missed-summary-behind"
        >
          {formatMessage("memory.missed.behind")}
        </p>
      )}
    </div>
  );
}
