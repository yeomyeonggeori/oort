import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import {
  ACTIVITY_BUCKET_KEY,
  elapsedMinutes,
  type ActivityBucket,
  type ActivityFacts,
  type RunWithoutWorkItemRow,
} from "@momo/core/features/workItems/activityView";
import type { WorkItem } from "@momo/core/features/workItems/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { Button } from "@/design/ui/button";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: 업무 목록 눈 단추 활동 보기(#7292, 시안 W1b · 증보 H8) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// 같은 업무 집합을 코어 `groupByActivity` 그대로 「하는 중 → 끝남 → 어제 · 이번 주 · 그 전」으로 읽는다. 빈 구간은 서지 않는다.
// 경과 시간은 에이전트 작업이 있는 줄에만(코어 `elapsedMinutes`가 사람 업무에 null) 서고, 승인 요청 줄 아래에는 서버 사실
// 「승인을 기다려요」가 선다. 맨 아래 접힌 「업무 없는 작업」은 지금 「작업」 화면이 읽는 줄 그대로다.
// 켬/끔의 기기 기억은 `useActivityViewPref`.

export type ActivityRow = ActivityFacts & { item: WorkItem };

/** 한 읽기의 상태. 활동 보기는 읽기 셋을 모으므로 읽기마다 따로 알린다. */
export type LoadState = "ready" | "loading" | "error";

function LoadingRows({ testId }: { testId: string }) {
  return (
    <ul aria-hidden data-testid={testId}>
      {[0, 1].map((i) => (
        <li key={i} className="flex min-h-control-lg items-center gap-3 border-b border-line px-4">
          <span className="h-3 w-8 rounded-md bg-surface-muted" />
          <span className="h-3 w-1/2 rounded-md bg-surface-muted" />
        </li>
      ))}
    </ul>
  );
}

export interface MoreControl { hasNext: boolean; busy: boolean; onMore: () => void }

function MoreButton({ more, testId }: { more: MoreControl; testId: string }) {
  const formatMessage = useFormatMessage();
  if (!more.hasNext) return null;
  return (
    <Button type="button" variant="ghost" size="sm" className="mx-4 my-2" disabled={more.busy} onClick={more.onMore} data-testid={testId}>
      {formatMessage("inbox.action.loadMore")}
    </Button>
  );
}

export function WorkItemsActivity({
  groups,
  runs,
  finishedState,
  runsState,
  onRetryFinished,
  onRetryRuns,
  nowMs,
  renderRow,
  finishedMore,
  runsMore,
}: {
  /** 코어 `groupByActivity`의 결과에서 빈 구간을 뺀 것. */
  groups: readonly { bucket: ActivityBucket; rows: ActivityRow[] }[];
  runs: readonly RunWithoutWorkItemRow[];
  /** 완료 업무 · 작업 줄의 읽기 상태: 오는 중이거나 실패하면 「관련 작업이 없어요」를 세우지 않고 그 자리에 알린다. */
  finishedState: LoadState;
  runsState: LoadState;
  onRetryFinished: () => void;
  onRetryRuns: () => void;
  nowMs: number;
  renderRow: (item: WorkItem, extra: { meta: string | null; sub: string | null }) => ReactNode;
  /** 닫힌 업무(완료 묶음)의 다음 쪽 — 「끝남」 아래에 선다. */
  finishedMore: MoreControl;
  runsMore: MoreControl;
}) {
  const formatMessage = useFormatMessage();
  const [runsOpen, setRunsOpen] = useState(false);
  // 빈 날짜 구간은 머리도 그리지 않는다(서버가 run 시각을 실기 전까지 어제 · 이번 주 · 그 전은 늘 비어 있다, M-2).
  const shown = groups.filter((g) => g.rows.length > 0);
  if (shown.length === 0 && runs.length === 0 && finishedState === "ready" && runsState === "ready") {
    return <EmptyInvite headline={formatMessage("workItems.section.relatedRunsEmpty")} testId="work-items-activity-empty" />;
  }
  return (
    <div data-testid="work-items-activity">
      {shown.map((g) => (
        <section key={g.bucket} data-testid={`work-items-activity-${g.bucket}`}>
          <h2 className="flex h-control items-center gap-2 bg-surface-muted px-4 text-meta font-semibold text-ink">
            {formatMessage(ACTIVITY_BUCKET_KEY[g.bucket] as PlainMessageKey)}
            <span className="font-semibold text-ink-muted">{g.rows.length}</span>
          </h2>
          <ul>
            {g.rows.map((r) => {
              const minutes = elapsedMinutes(r, nowMs);
              return renderRow(r.item, {
                meta: minutes === null ? null : formatMessage("workItems.activity.elapsedMinutes", { count: minutes }),
                sub: g.bucket === "doing" && r.item.dots.approvalRequested ? formatMessage("workItems.row.awaitingApproval") : null,
              });
            })}
          </ul>
          {g.bucket === "finished" && <MoreButton more={finishedMore} testId="work-items-finished-more" />}
        </section>
      ))}
      {finishedState === "loading" && <LoadingRows testId="work-items-finished-loading" />}
      {finishedState === "error" && (
        <InlineBanner variant="band" tone="error" message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")} onAction={onRetryFinished} testId="work-items-finished-error" />
      )}
      {runsState === "loading" && <LoadingRows testId="work-items-runs-loading" />}
      {runsState === "error" && (
        <InlineBanner variant="band" tone="error" message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")} onAction={onRetryRuns} testId="work-items-runs-error" />
      )}
      {runs.length > 0 && (
        // 접힌 「업무 없는 작업」은 브라우저의 펼침(`details`)이다(완료 묶음과 같은 꼴).
        <details open={runsOpen} onToggle={(e) => setRunsOpen(e.currentTarget.open)} data-testid="work-items-runs-group">
          <summary className="flex h-control w-full cursor-pointer list-none items-center gap-2 bg-surface-muted px-4 text-meta font-semibold text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden" data-testid="work-items-runs-fold">
            {formatMessage("workItems.activity.withoutWorkItem")}
            <span className="font-semibold text-ink-muted">{runs.length}</span>
            {runsOpen ? <ChevronUp aria-hidden className="ms-auto size-4 text-icon" /> : <ChevronDown aria-hidden className="ms-auto size-4 text-icon" />}
          </summary>
          {runsOpen && (
            <>
              <ul>
                {runs.map((run) => (
                  <li key={run.id} className="flex min-h-control-lg min-w-0 flex-col justify-center border-b border-line px-4 py-2" data-testid={`work-items-run-${run.id}`}>
                    <span className="truncate text-body text-ink">{run.title}</span>
                    <span className="truncate text-meta text-ink-muted">{[run.agentName, run.statusLabel, run.durationText].filter(Boolean).join(" · ")}</span>
                  </li>
                ))}
              </ul>
              <MoreButton more={runsMore} testId="work-items-runs-more" />
            </>
          )}
        </details>
      )}
    </div>
  );
}
