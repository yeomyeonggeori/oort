import { useState, type ReactNode } from "react";
import { Ban, Check, ChevronDown, CircleDot, CircleX, Clock, Octagon, ShieldQuestion, type LucideIcon } from "lucide-react";
import type { RequestBundleModel, RequestBundleState } from "@momo/core/features/timeline/requestBundle";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { isReachableHref } from "./ActionResultCard";
import { useFormatMessage } from "@/i18n/useFormatMessage";

const ICON: Record<RequestBundleState, LucideIcon> = {
  thinking: CircleDot, approval: ShieldQuestion, executing: CircleDot, done: Check,
  declined: Ban, expired: Clock, failed: CircleX, cancelled: Octagon,
};
const TONE = {
  working: "text-warn", warn: "text-warn", ok: "text-ok", muted: "text-ink-muted", danger: "text-danger",
};

/** 상태의 판정·말·톤은 코어가 정하고, 이 표면은 lucide 글리프만 붙여요. */
export function RequestBundleMark({ bundle }: { bundle: RequestBundleModel }) {
  const Icon = ICON[bundle.state];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-meta", TONE[bundle.tone])} data-testid="request-bundle-state">
      <Icon aria-hidden="true" className="size-4" />{bundle.word}
    </span>
  );
}

/** 값이 곧 펼침 손잡이다. 접힌 동안에는 관리자 원본과 긴 행을 만들지 않는다. */
export function AskValues({ summary, children, muted = false }: { muted?: boolean; summary: ReactNode; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className={cn("group min-w-0 rounded-lg", muted ? "bg-surface-muted" : "bg-surface")} data-testid="request-bundle-details"
      onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 text-body text-ink row-wash focus-visible:focus-ring">
        <span className="min-w-0 flex-1 break-words">{summary}</span>
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-muted group-open:rotate-180" />
      </summary>
      {expanded && children}
    </details>
  );
}

function Values({ bundle }: { bundle: RequestBundleModel }) {
  const t = useFormatMessage();
  if (!bundle.valueChips.length) return bundle.summary || bundle.details.label;
  return (
    <span data-testid="request-bundle-values">
      {bundle.valueChips.map((value, index) => (
        <span key={index}>
          {index > 0 && " · "}
          <span role="group" aria-label={value.labelText}>
            <span aria-hidden="true">
              {value.before !== undefined && value.after !== undefined &&
                <><s className="text-ink-muted">{value.before}</s> → </>}
              {value.after ?? value.value}
            </span>
          </span>
        </span>
      ))}
      {bundle.moreValues > 0 && <> · {t("timeline.requestBundle.moreValues", { count: String(bundle.moreValues) })}</>}
    </span>
  );
}

export function RequestBundleCard({ face, bundle, children, raw, footer, note, onOpenStage, decisionTime, onExpandAsk }: {
  face?: ReactNode;
  bundle: RequestBundleModel;
  children: ReactNode;
  raw?: ReactNode;
  footer?: ReactNode;
  note?: ReactNode;
  decisionTime?: string;
  onOpenStage?: () => void;
  onExpandAsk?: () => void;
}) {
  const t = useFormatMessage();
  const [expanded, setExpanded] = useState(false);
  const { onPointerDownCapture, onClickCapture } = useArrivalGuard();
  const details = <><dl className="py-1">{children}</dl>{bundle.details.approvalId !== undefined && raw}</>;
  const question = (
    <span className="min-w-0 break-keep break-words text-body font-semibold text-ink line-clamp-2" data-testid="request-bundle-headline">
      {bundle.intent ?? bundle.headline}
    </span>
  );
  if (bundle.state !== "approval") {
    const by = bundle.decider && (bundle.state === "done" || bundle.state === "executing")
      ? t("timeline.requestBundle.approvedBy", { name: bundle.decider }) : undefined;
    const Icon = ICON[bundle.state];
    return (
      <div className="flex flex-wrap items-center gap-1 px-3 py-1">
        <details className="group min-w-0 flex-1" onToggle={event => setExpanded(event.currentTarget.open)} data-testid="request-bundle-details">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm py-2 text-meta text-ink-muted row-wash focus-visible:focus-ring">
            <Icon className={cn("size-4 shrink-0", TONE[bundle.tone])} aria-hidden="true" />
            <span className="min-w-0 break-words">
              <span className="font-semibold text-ink" data-testid="request-bundle-result">{bundle.sentence}</span>
              <span className="sr-only" data-testid="request-bundle-state">{bundle.word}</span>
              {" · "}{by ?? bundle.intent ?? bundle.headline}
              {decisionTime && <> · {decisionTime}</>}
            </span>
            <ChevronDown className="ml-auto size-4 shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <div className="py-1 text-meta text-ink-muted">
            {bundle.headline}
            {bundle.valueChips.length > 0 && <p><Values bundle={bundle} /></p>}
            {expanded && details}
          </div>
        </details>
        {bundle.next && isReachableHref(bundle.next.href) &&
          <a className="text-meta text-ink underline press focus-visible:focus-ring" href={`#${bundle.next.href}`}>{bundle.next.label}</a>}
        {footer}
      </div>
    );
  }
  const status = <>
    <RequestBundleMark bundle={bundle} />
    {bundle.remainingLine && <span data-numeric>{bundle.remainingLine}</span>}
    {bundle.isReversible === false && <span className="text-warn">{t("inbox.feedApproval.irreversible")}</span>}
    {bundle.waitingFor && <span>{bundle.waitingFor}</span>}
  </>;
  if (onExpandAsk) return (
    <button type="button" className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left row-wash focus-visible:focus-ring"
      aria-expanded={false} onClick={event => {
        event.currentTarget.closest("section")?.focus({ preventScroll: true });
        onExpandAsk();
      }}>
      {face && <span className="shrink-0">{face}</span>}
      <span className="min-w-0">
        {question}
        <span className="flex flex-wrap items-center gap-2 text-meta font-normal text-ink-muted">{bundle.proposer}{status}</span>
      </span>
    </button>
  );
  return (
    <div className="flex min-w-0 flex-col gap-2 p-3">
      <div className="flex items-center gap-2">
        {face && <span className="shrink-0">{face}</span>}
        <div className="min-w-0">
          {bundle.proposer && <p className="text-meta font-semibold text-ink">{bundle.proposer}</p>}
          {question}
        </div>
      </div>
      <AskValues summary={<Values bundle={bundle} />}>{details}</AskValues>
      {note}
      <div className="flex flex-wrap items-center justify-end gap-2" onPointerDownCapture={onPointerDownCapture} onClickCapture={onClickCapture}>
        <div className="mr-auto flex min-w-0 flex-wrap items-center gap-2 text-meta text-ink-muted">{status}</div>
        {bundle.canDecide && onOpenStage
          ? <Button className="tap-target" size="sm" onClick={onOpenStage}>{t("timeline.requestBundle.openDecision")}</Button>
          : footer}
      </div>
    </div>
  );
}
