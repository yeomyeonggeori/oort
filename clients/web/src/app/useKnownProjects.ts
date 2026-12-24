import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import type { Project } from "@momo/core/features/projects/model";

const NONE: readonly Project[] = [];

/**
 * ⌘K가 찾을 프로젝트 (#8202): 「업무」가 이미 받아 둔 목록뿐이다. 여기서 서버에 묻지 않아서, 「업무」를 연 적이 없거나 기능이 꺼진 서버면 빈
 * 목록이고, 받아 둔 뒤에 프로젝트에서 빠졌으면 「업무」를 다시 열 때까지 그 이름이 남는다(누르면 볼 수 없다고 말한다). 보관한 프로젝트는 다른 고르기와 같이 뺀다. 조회를 새로 걸지 않는다: 여기서 걸면 「업무」가 읽는 방식(다시 읽기 · 거절 다루기)을 덮어쓴다.
 */
export function useKnownProjects(workspaceId: string): readonly Project[] {
  const client = useQueryClient();
  const known = useSyncExternalStore(
    useCallback((changed: () => void) => client.getQueryCache().subscribe(changed), [client]),
    () => client.getQueryData<Project[]>(projectQueryKeys.list(workspaceId)) ?? NONE
  );
  return useMemo(() => known.filter((project) => !project.archived), [known]);
}
