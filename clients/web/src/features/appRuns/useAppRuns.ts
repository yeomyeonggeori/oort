import { useSyncExternalStore } from "react";
import { appRunsStep } from "@momo/core/features/appRuns/model";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { appRunsSwitch, appRunsTold, subscribeAppRuns, type AppRunsSwitch } from "./appRuns";

/** `counts` 가 거짓이면(브라우저 · 개발용 빌드) 카드도 설정 줄도 보내기도 그리지 않는다. */
export function useAppRunsSwitch(): AppRunsSwitch {
  return useSyncExternalStore(subscribeAppRuns, appRunsSwitch, appRunsSwitch);
}

/**
 * 세는 판에서 지금 할 일(코어 `appRunsStep`). `takes` 는 이 서버가 받는가이고, 읽지 못한 동안은 null 이다(켜져 있는데 그러면 `unread`).
 * 셸의 다른 화면이 이미 읽는 워크스페이스 정보에 든 칸이라 요청이 늘지 않는다.
 */
export function useAppRunsStep(workspaceId: string) {
  const { on } = useAppRunsSwitch();
  const told = useSyncExternalStore(subscribeAppRuns, appRunsTold, appRunsTold);
  const { data, refetch } = useGuardedCachedQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });
  const takes = data === undefined ? null : data.appRunsEnabled === true;
  return { step: appRunsStep({ on, takes, told }), takes, unread: on && takes === null, refetch };
}
