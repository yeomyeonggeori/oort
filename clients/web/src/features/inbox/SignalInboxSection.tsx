import { useCallback, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, GitPullRequest, Radio } from "lucide-react";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { relativeLabel } from "@momo/core/features/inbox/model";
import type { ProjectedSignalInboxItem } from "@momo/core/features/inbox/signalInbox";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 담당 사람 받은함 「처리할 일」 신호 구역 (#7471, wh-U4, S11).
//
// - 15분 초과 미수령 · 실패 · 멈춤 · 확인 기다림 신호를 담당 사람에게 신호당 1건씩 보여 준다.
// - 「내가 맡을게요」는 한 번에 인계하고 신호와 PR을 열 수 있게 한다.
// - 비관리자에게 「주소 열기」 · 「자동 실행 다시 켜기」는 0개이고 관리자 안내만 보인다.
// - 400px 좁은 폭에서도 잘린 조작이 0개이고 키보드(↑/↓ · Tab · Enter)로 이동한다.
// =============================================================================

export interface SignalInboxSectionProps {
  items: readonly ProjectedSignalInboxItem[];
  nowMs?: number;
  /** 신호 인수 API가 열려 있을 때만 전달한다(#7997: API 부재 시 생략). */
  onClaim?: (item: ProjectedSignalInboxItem) => Promise<void> | void;
  onOpenSignal: (item: ProjectedSignalInboxItem) => void;
  onOpenAddress?: (item: ProjectedSignalInboxItem) => void;
  onResumeAutomation?: (item: ProjectedSignalInboxItem) => Promise<void> | void;
}

function signalSourceCopy(
  item: ProjectedSignalInboxItem,
  formatMessage: ReturnType<typeof useFormatMessage>
): string {
  const channel =
    item.channelName !== ""
      ? item.channelName
      : formatMessage("inbox.source.channelUnknown");
  switch (item.escalation) {
    case "failed":
      return formatMessage("inbox.signal.sourceFailed", { channel });
    case "address_paused":
      return formatMessage("inbox.signal.sourceAddressPaused", { channel });
    case "review_waiting":
      return formatMessage("inbox.signal.sourceReviewWaiting", { channel });
    case "unclaimed_overdue":
      return formatMessage("inbox.signal.sourceUnclaimed", { channel });
  }
}

function SignalLeadIcon({ escalation }: { escalation: ProjectedSignalInboxItem["escalation"] }) {
  if (escalation === "review_waiting") {
    return <GitPullRequest className="size-4 text-ok" aria-hidden="true" />;
  }
  if (escalation === "address_paused" || escalation === "failed") {
    return <AlertTriangle className="size-4 text-warn" aria-hidden="true" />;
  }
  return <Radio className="size-4 text-signal-text" aria-hidden="true" />;
}

export function SignalInboxSection({
  items,
  nowMs = Date.now(),
  onClaim,
  onOpenSignal,
  onOpenAddress,
  onResumeAutomation,
}: SignalInboxSectionProps) {
  const formatMessage = useFormatMessage();
  const listRef = useRef<HTMLUListElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [claimedIds, setClaimedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [resumedIds, setResumedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorById, setErrorById] = useState<Readonly<Record<string, string>>>({});

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const cards = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-signal-inbox-card]") ?? []
    );
    if (cards.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    const currentCard = active?.closest<HTMLElement>("[data-signal-inbox-card]") ?? null;
    const index = currentCard ? cards.indexOf(currentCard) : -1;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = cards[(Math.max(index, 0) + (index < 0 ? 0 : step) + cards.length) % cards.length];
    next?.focus();
  }, []);

  if (items.length === 0) return null;

  const handleClaim = async (item: ProjectedSignalInboxItem) => {
    if (!item.canClaim || !onClaim) return;
    setBusyId(item.signalId);
    setErrorById((prev) => {
      const next = { ...prev };
      delete next[item.signalId];
      return next;
    });
    try {
      await onClaim(item);
      setClaimedIds((prev) => {
        const next = new Set(prev);
        next.add(item.signalId);
        return next;
      });
    } catch {
      setErrorById((prev) => ({
        ...prev,
        [item.signalId]: formatMessage("inbox.signal.actionFailed"),
      }));
    } finally {
      setBusyId(null);
    }
  };

  const handleResume = async (item: ProjectedSignalInboxItem) => {
    if (!item.addressPolicy.canResumeAutomation || !onResumeAutomation) return;
    setBusyId(item.signalId);
    setErrorById((prev) => {
      const next = { ...prev };
      delete next[item.signalId];
      return next;
    });
    try {
      await onResumeAutomation(item);
      setResumedIds((prev) => {
        const next = new Set(prev);
        next.add(item.signalId);
        return next;
      });
    } catch {
      setErrorById((prev) => ({
        ...prev,
        [item.signalId]: formatMessage("inbox.signal.actionFailed"),
      }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      aria-label={formatMessage("inbox.signal.sectionLabel")}
      data-testid="inbox-signal-section"
      className="border-b border-line"
    >
      <ul ref={listRef} onKeyDown={onKeyDown} className="flex flex-col divide-y divide-line">
        {items.map((item) => {
          const isClaimed = item.settled || claimedIds.has(item.signalId);
          const canClaim = !isClaimed && item.canClaim && onClaim !== undefined;
          const isResumed = resumedIds.has(item.signalId);
          const isBusy = busyId === item.signalId;
          const errorMsg = errorById[item.signalId];
          const sourceText = signalSourceCopy(item, formatMessage);
          const timeText = relativeLabel(formatMessage, item.atMs, nowMs);

          return (
            <li
              key={item.signalId}
              tabIndex={0}
              data-signal-inbox-card=""
              data-testid={`inbox-signal-card-${item.signalId}`}
              data-escalation={item.escalation}
              className="flex min-w-0 flex-col gap-2 px-4 py-3 focus-visible:focus-ring"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-hover"
                >
                  <SignalLeadIcon escalation={item.escalation} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span
                      className={cn(
                        "min-w-0 break-words text-body",
                        item.unread && !isClaimed ? "font-semibold text-ink" : "font-medium text-ink"
                      )}
                      data-testid={`inbox-signal-title-${item.signalId}`}
                    >
                      {item.title}
                    </span>
                    <span className="shrink-0 text-meta text-ink-muted">{timeText}</span>
                  </div>
                  <p
                    className="mt-0.5 min-w-0 break-words text-meta text-ink-muted"
                    data-testid={`inbox-signal-source-${item.signalId}`}
                  >
                    {sourceText}
                  </p>
                  {item.summary !== "" && (
                    <p
                      className="mt-1 min-w-0 break-words text-body text-ink-soft"
                      data-testid={`inbox-signal-summary-${item.signalId}`}
                    >
                      {item.summary}
                    </p>
                  )}
                  {item.escalation === "unclaimed_overdue" && !isClaimed && (
                    <p className="mt-1 min-w-0 break-words text-meta text-ink-muted">
                      {formatMessage("inbox.signal.unclaimedOverdueHint")}
                    </p>
                  )}
                </div>
              </div>

              {item.escalation === "address_paused" && item.addressPolicy.showAdminOnlyNotice && (
                <p
                  className="min-w-0 break-words text-meta text-ink-muted"
                  data-testid={`inbox-signal-admin-only-${item.signalId}`}
                >
                  {formatMessage("inbox.signal.adminOnlyNotice")}
                </p>
              )}

              {isClaimed && (
                <p
                  role="status"
                  className="min-w-0 break-words text-meta text-ok"
                  data-testid={`inbox-signal-claimed-${item.signalId}`}
                >
                  {formatMessage("inbox.signal.claimedReceipt")}
                </p>
              )}

              {isResumed && (
                <p
                  role="status"
                  className="min-w-0 break-words text-meta text-ok"
                  data-testid={`inbox-signal-resumed-${item.signalId}`}
                >
                  {formatMessage("inbox.signal.resumedReceipt")}
                </p>
              )}

              {errorMsg && (
                <p
                  role="alert"
                  className="min-w-0 break-words text-meta text-danger"
                  data-testid={`inbox-signal-error-${item.signalId}`}
                >
                  {errorMsg}
                </p>
              )}

              <div
                className="flex min-w-0 flex-wrap items-center gap-2 pt-0.5"
                data-testid={`inbox-signal-actions-${item.signalId}`}
              >
                {canClaim && (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={isBusy}
                    onClick={() => void handleClaim(item)}
                    data-testid={`inbox-signal-claim-${item.signalId}`}
                    className="shrink-0"
                  >
                    {formatMessage("inbox.signal.claim")}
                  </Button>
                )}

                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onOpenSignal(item)}
                  data-testid={`inbox-signal-open-${item.signalId}`}
                  className="shrink-0"
                >
                  {formatMessage("inbox.signal.open")}
                </Button>

                {item.prUrl !== null && (
                  <Button asChild size="sm" variant="secondary" className="shrink-0">
                    <a
                      href={item.prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid={`inbox-signal-open-pr-${item.signalId}`}
                    >
                      <span>{formatMessage("inbox.signal.openPr")}</span>
                      <ExternalLink aria-hidden="true" />
                    </a>
                  </Button>
                )}

                {item.escalation === "address_paused" &&
                  item.addressPolicy.canOpenAddress &&
                  onOpenAddress && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onOpenAddress(item)}
                      data-testid={`inbox-signal-open-address-${item.signalId}`}
                      className="shrink-0"
                    >
                      {formatMessage("inbox.signal.openAddress")}
                    </Button>
                  )}

                {item.escalation === "address_paused" &&
                  item.addressPolicy.canResumeAutomation &&
                  !isResumed &&
                  onResumeAutomation && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isBusy}
                      onClick={() => void handleResume(item)}
                      data-testid={`inbox-signal-resume-${item.signalId}`}
                      className="shrink-0"
                    >
                      {formatMessage("inbox.signal.resumeAutomation")}
                    </Button>
                  )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
