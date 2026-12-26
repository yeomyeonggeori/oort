import { deskKey, fetchCases } from "@momo/core/features/moderation/deskList";
import { useSession } from "@/app/session";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { useGuardedInfiniteQuery } from "@/lib/useGuardedCachedQuery";

// 처리함에 열려 있는 신고 (ADR-0241 D11). 배지와 인박스의 「신고」 칸이 이 읽기 하나를 나눠 쓴다: 수가 1인데 카드가 없는 일이 생기지 않는다.
// 관리자와 소유자만 묻는다. 바뀌면 개인 통로의 신호로 `HiddenProvider`가 다시 읽힌다.

/** `reports`는 칸이 있다, `none`은 없다(관리자가 아니거나 처리함이 없는 옛 서버), `unknown`은 아직 모른다. */
export type Desk = "reports" | "none" | "unknown";

export function useOpenReports() {
  const { workspaceId, session } = useSession();
  const me = session.member.id;
  const role = memberFor(useDirectory(workspaceId).directory, me)?.role;
  const enabled = role === "owner" || role === "admin";
  const query = useGuardedInfiniteQuery({
    queryKey: [...deskKey(workspaceId, me), "open"],
    // 더는 볼 수 없으면(403) 끝난 신고도, 받아 둔 글과 사진도 함께 버린다.
    scopeLength: 2,
    queryFn: ({ pageParam }) => fetchCases(workspaceId, "open", pageParam),
    initialPageParam: undefined,
    getNextPageParam: (last) => last?.next,
    enabled,
  });
  const last = query.data?.pages.at(-1);
  // 못 읽은 것은 없는 것이 아니다: 칸을 세우고 그 안에서 말한다.
  const desk: Desk = role === undefined ? "unknown" : !enabled || query.denied || last === null ? "none" : last || query.isError ? "reports" : "unknown";
  return { ...query, desk, count: enabled ? (last?.openCount ?? 0) : 0 };
}
