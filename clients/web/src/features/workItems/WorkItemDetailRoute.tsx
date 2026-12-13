import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";
import { useSession } from "@/app/session";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { getWorkItem, workItemQueryKeys } from "@momo/core/features/workItems/api";
import { uuidEq } from "@momo/core/lib/api";
import { WorkItemDetail } from "./WorkItemDetail";
import {
  EMPTY_EXTRAS, isBackKey, isWorkItemNotFound, listReturnState, parseWorkItemNumber, WORK_ITEMS_LIST_PATH,
} from "./workItemDetailModel";

// 업무 상세 주소(`/work/{number}`, #7270, 기능 표시 뒤). 네 상태: 받는 중(높이 지키는 막대) · 실패(이유 + 다시 시도) ·
// 찾을 수 없음(볼 수 없는 번호와 없는 번호가 같은 한 줄 — 서버의 같은 404) · 받은 것(오프라인이어도 받아 둔 것을 그대로 그린다).
// ← · Esc는 목록의 같은 줄로 돌아간다(덮는 층 · 입력 중 · 조합 중에는 물러난다).

export function WorkItemDetailRoute() {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const number = parseWorkItemNumber(useParams().number);
  const navigate = useNavigate();
  const { directory } = useDirectory(workspaceId);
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

  const frame = (body: ReactNode) => <div ref={scope} className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>;
  const item = query.data;
  // 모르는 상태의 업무(`getWorkItem`의 null)도 그리지 않는다 — 없는 번호와 같은 한 줄.
  if (number === null || isWorkItemNotFound(query.error) || item === null) {
    return frame(<EmptyInvite heading headline={formatMessage("workItems.detail.notFound")} className="px-6" testId="work-item-not-found" />);
  }
  if (item === undefined) {
    if (query.isError) {
      return frame(
        <InlineBanner className="m-4" message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")}
          onAction={() => void query.refetch()} actionBusy={query.isFetching} testId="work-item-load-failed" />
      );
    }
    return frame(<div className="px-6 py-4" data-testid="work-item-loading"><Skeleton ready={false} rows={6} /></div>);
  }
  const channel = (channels.data ?? []).find((c) => uuidEq(c.id, item.homeChannelId));
  return frame(
    <WorkItemDetail item={item} extras={EMPTY_EXTRAS} directory={directory} selfMemberId={session.member.id}
      channelName={channel?.name ?? null} onClose={close} />
  );
}
