import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { getWorkItem, workItemQueryKeys } from "@momo/core/features/workItems/api";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { uuidEq } from "@momo/core/lib/api";
import { ToolReport } from "./ToolReport";
import { useToolReport } from "./useToolReport";
import { WorkItemDetail } from "./WorkItemDetail";
import {
  EMPTY_EXTRAS, isBackKey, isWorkItemNotFound, listReturnState, parseWorkItemNumber, WORK_ITEMS_LIST_PATH,
} from "./workItemDetailModel";

// 업무 상세 주소(`/work/{number}`, #7270, 기능 표시 뒤). 네 상태: 받는 중(높이 지키는 막대) · 실패(이유 + 다시 시도) ·
// 찾을 수 없음(볼 수 없는 번호와 없는 번호가 같은 한 줄 — 서버의 같은 404) · 받은 것(오프라인이어도 받아 둔 것을 그대로 그린다).
// ← · Esc는 목록의 같은 줄로 돌아간다(덮는 층 · 입력 중 · 조합 중에는 물러난다).

/** 담당의 코딩 도구가 남긴 한 줄(#8080). 이 상세에는 「지금」이 따로 없어서 줄이 있을 때만 그 이름으로 선다. */
function ToolNow({ item, me, panel }: { item: WorkItem; me: string; panel: RefObject<HTMLDivElement> }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const queryKey = workItemQueryKeys.one(workspaceId, item.number);
  const report = useToolReport(item, me, {
    linesKey: workItemQueryKeys.toolLines(workspaceId, item.number),
    settle: async (toolReport) => {
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData<WorkItem | null>(queryKey, (old) => old && { ...old, toolReport });
      void client.invalidateQueries({ queryKey, exact: true });
      void client.invalidateQueries({ queryKey: workItemQueryKeys.lists(workspaceId) });
    },
  });
  return (
    <section className="empty:hidden mt-6" data-testid="work-item-now">
      {report.view === null ? null : <h2 className="mb-2 text-label font-semibold text-ink">{formatMessage("workItems.project.now")}</h2>}
      <ToolReport report={report} panel={panel} box="any" />
      {report.failed ? (
        <p role="alert" className="mt-2 flex items-center gap-2 text-code text-danger">
          {formatMessage("workItems.project.partial")}
          <Button size="sm" variant="ghost" className="tap-target" onClick={report.retry}>{formatMessage("workItems.error.retry")}</Button>
        </p>
      ) : null}
    </section>
  );
}

export function WorkItemDetailRoute() {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const number = parseWorkItemNumber(useParams().number);
  const navigate = useNavigate();
  const roster = useDirectory(workspaceId);
  const channels = useChannels(workspaceId);
  const query = useQuery({
    queryKey: workItemQueryKeys.one(workspaceId, number ?? 0),
    queryFn: () => getWorkItem(workspaceId, number ?? 0),
    enabled: number !== null && workspaceId !== "",
    retry: (count, error) => !isWorkItemNotFound(error) && count < 2,
  });
  const scope = useRef<HTMLDivElement>(null);
  const close = useCallback(() => navigate(WORK_ITEMS_LIST_PATH, { state: listReturnState(number) }), [navigate, number]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isBackKey(event, scope.current)) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  const frame = (body: ReactNode) => <div ref={scope} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none focus-visible:focus-ring">{body}</div>;
  const item = query.data;
  // 모르는 상태의 업무(`getWorkItem`의 null)도 그리지 않는다 — 없는 번호와 같은 한 줄.
  if (number === null || isWorkItemNotFound(query.error) || item === null) {
    return frame(<EmptyInvite heading headline={formatMessage("workItems.detail.notFound")} className="px-6" testId="work-item-not-found" />);
  }
  // 명부가 오기 전에는 그리지 않는다: 모든 이름이 「떠난 멤버」로, 요청 표식이 사람 → 에이전트로 뒤집혀 보이지 않게.
  // 명부를 받지 못했으면 기다리지 않고 그린다(못 찾은 이름은 사전 낱말).
  const rosterSettled = roster.data !== undefined || roster.isError;
  if (item === undefined || !rosterSettled) {
    if (item === undefined && query.isError) {
      return frame(
        <InlineBanner className="m-4" message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")}
          onAction={() => void query.refetch()} actionBusy={query.isFetching} testId="work-item-load-failed" />
      );
    }
    return frame(<div className="px-6 py-4" data-testid="work-item-loading"><Skeleton ready={false} rows={6} /></div>);
  }
  const home = item.homeChannelId;
  const channel = home === null ? undefined : (channels.data ?? []).find((c) => uuidEq(c.id, home));
  return frame(
    <WorkItemDetail item={item} extras={EMPTY_EXTRAS} directory={roster.directory} selfMemberId={session.member.id}
      channelName={channel?.name ?? null} onClose={close} now={<ToolNow key={item.number} item={item} me={session.member.id} panel={scope} />} />
  );
}
