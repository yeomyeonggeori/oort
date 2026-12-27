import { useId, useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/design/ui/button";
import {
  MISSED_CARD_VISIBLE_DIGESTS,
  type MissedCard,
} from "@momo/core/features/memory/presentation";
import { EvidenceLinks } from "./EvidenceLinks";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 놓친 대화 요약 카드 (ADR-0196 D12 V1, #3165). The view half: it draws the
// summaries the server returned (`deriveMissedCard`) and nothing else. It writes no
// summary of its own and has no "regenerating" line, because a stale digest is
// hidden by the database and the API cannot say it is being rebuilt.
//
// A flat band above the timeline, not a floating card: it belongs to the
// channel the reader just opened, and it leaves with one press. It may arrive
// seconds after the channel opened; the list keeps the line being read in place
// (`scrollHold.ts`), so nothing here reserves room for it.
// =============================================================================

export function MissedSummaryCard({
  card,
  channelId,
  onDismiss,
  onJump,
}: {
  card: MissedCard;
  channelId: string;
  onDismiss: () => void;
  onJump?: (messageId: string, seq: number) => void;
}) {
  const [showOlder, setShowOlder] = useState(false);
  const headingId = useId();
  const formatMessage = useFormatMessage();
  const olderCount = Math.max(0, card.digests.length - MISSED_CARD_VISIBLE_DIGESTS);
  const digests = showOlder ? card.digests : card.digests.slice(olderCount);
  return (
    <section
      aria-labelledby={headingId}
      data-testid="missed-summary-card"
      className="missed-summary-lane my-2 flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface px-4 py-3"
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

      <div className="flex max-h-pane min-w-0 flex-col gap-3 overflow-y-auto">
        {olderCount > 0 && (
          <button
            type="button"
            className="self-start rounded-sm text-meta text-ink-muted press hover:text-ink focus-visible:focus-ring"
            aria-expanded={showOlder}
            data-testid="missed-summary-older"
            onClick={() => setShowOlder((value) => !value)}
          >
            {showOlder
              ? formatMessage("memory.missed.hideOlder")
              : formatMessage("memory.missed.showOlder", { count: olderCount })}
          </button>
        )}
        {digests.map((digest) => (
          <article key={digest.id} className="min-w-0" data-testid="missed-summary-digest">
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
        {card.behindHead && (
          <p
            className="break-keep text-meta text-ink-muted"
            data-testid="missed-summary-behind"
          >
            {formatMessage("memory.missed.behind")}
          </p>
        )}
      </div>
    </section>
  );
}
