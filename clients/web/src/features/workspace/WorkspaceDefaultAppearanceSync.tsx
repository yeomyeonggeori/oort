import { useEffect } from "react";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { setWorkspaceDefaultAppearance } from "@/design/theme";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { workspaceIdentityKey } from "./useWorkspace";

/**
 * 로그인된 워크스페이스의 기본 모양(`defaultAppearance`)을 기기 테마 스토어에 동기화한다
 * (ADR-0174 증보 W, #7478).
 *
 * - `AppShell` 안에서만 마운트되므로 로그인 전 화면에는 닿지 않는다.
 * - 워크스페이스가 바뀌면 새 조회 결과가 오기 전에 이전 워크스페이스 기본이 즉시 비워진다.
 * - 언마운트(로그아웃)되면 공간 기본을 즉시 비운다.
 * - 직접 테마를 고른 기기에는 영향을 주지 않으며, 개인 설정 저장소에 쓰지 않는다.
 */
export function WorkspaceDefaultAppearanceSync({ workspaceId }: { workspaceId: string }) {
  const query = useGuardedCachedQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });

  useEffect(() => {
    setWorkspaceDefaultAppearance(workspaceId, query.data?.defaultAppearance);
  }, [workspaceId, query.data?.defaultAppearance]);

  useEffect(() => {
    return () => {
      setWorkspaceDefaultAppearance(null, undefined);
    };
  }, []);

  return null;
}
