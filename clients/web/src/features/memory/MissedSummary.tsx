import { useEffect, useState } from "react";
import { listScrollingAround, SCROLLING_QUIET_MS } from "@/features/timeline/scrollHold";
import { memoryIsOff } from "@momo/core/features/memory/model";
import { deriveMissedCard } from "@momo/core/features/memory/presentation";
import { MissedSummaryCard } from "./MissedSummaryCard";
import { useMemorySettings, useMissedDigests } from "./useMemory";

// =============================================================================
// 놓친 대화 요약 (V1, #3165): the connected half. Mounted by the channel shell
// when the reader comes back to unread messages; it draws nothing until there is
// a summary to show (`deriveMissedCard`, ADR-0196 증보 2026-12-26).
//
// The anchor is the read cursor AS IT STOOD when the channel was opened
// (`lastReadSeq`), and `headSeq` is the newest sequence at that moment. Both are
// visit-frozen by the shell, so the card does not change under the reader when
// the live cursor advances.
//
// Dismissal is per visit: it lives in this component's state as "up to here", so
// only a digest that reaches PAST what was on screen (or past the head the reader
// came back to) shows the card again. Leaving the channel and coming back with new
// unread starts clean.
// =============================================================================

/**
 * True once the channel's list has kept its place and height for `SCROLLING_QUIET_MS`.
 * While the reader scrolls up, and while a list just opened is still measuring its
 * rows, `scrollHold` cannot hold the line being read: a card standing up right then
 * pushed it down by the card's own height (208px measured, #8126). It waits instead.
 */
function useListAtRest(arrived: boolean): boolean {
  const [atRest, setAtRest] = useState(false);
  useEffect(() => {
    if (!arrived) {
      setAtRest(false);
      return;
    }
    let timer = 0;
    let seen: string | null = null;
    const look = () => {
      const list = document.querySelector('[data-testid="chat-timeline"] .timeline-scroller');
      const place = `${list?.scrollTop}/${list?.scrollHeight}`;
      if (place === seen && !listScrollingAround(list)) {
        setAtRest(true);
        return;
      }
      seen = place;
      timer = window.setTimeout(look, SCROLLING_QUIET_MS);
    };
    look();
    return () => window.clearTimeout(timer);
  }, [arrived]);
  return arrived && atRest;
}

export function MissedSummary({
  workspaceId,
  channelId,
  lastReadSeq,
  headSeq,
  onJump,
  onDismissed,
}: {
  workspaceId: string;
  channelId: string;
  /** The reader's cursor when the channel was opened; null for a channel never read. */
  lastReadSeq: number | null;
  /** The newest channel sequence when the channel was opened. */
  headSeq: number;
  onJump?: (messageId: string, seq: number) => void;
  /** Called after the reader closes the card, so the shell can put focus somewhere real. */
  onDismissed?: () => void;
}) {
  const settings = useMemorySettings(workspaceId).data;
  // No digest request while memory is off: the answer would only be empty.
  const page = useMissedDigests(
    workspaceId,
    channelId,
    lastReadSeq ?? 0,
    settings !== undefined && !memoryIsOff(settings, channelId)
  ).data;
  const card = deriveMissedCard({ settings, page, channelId, headSeq });
  const [dismissedThrough, setDismissedThrough] = useState(0);

  const newest = card?.digests.reduce((max, digest) => Math.max(max, digest.toSeq), 0) ?? 0;
  const atRest = useListAtRest(card !== null && newest > dismissedThrough);
  if (card === null || !atRest) return null;
  return (
    <MissedSummaryCard
      card={card}
      channelId={channelId}
      onDismiss={() => {
        setDismissedThrough(Math.max(headSeq, newest));
        onDismissed?.();
      }}
      onJump={onJump}
    />
  );
}
