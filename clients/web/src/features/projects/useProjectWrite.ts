import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { projectQueryKeys, removeProjectMember } from "@momo/core/features/projects/api";
import type { Project, ProjectDetail } from "@momo/core/features/projects/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { ApiError } from "@momo/core/lib/api";
import { useOffline } from "@/features/common/useOffline";

// 프로젝트 고치기 (#8202): 멤버 · 에이전트 · 단계 · 덩어리 · 보관. 저장 단추가 없는 자리라 바꾼 곳마다 도는 표시와 실패를 따로 쥔다.

class OfflineError extends Error {}

/** 서버가 거절한 까닭. 404는 뜻이 여럿이라(넣을 수 없음 · 이미 없음 · 프로젝트를 못 봄) 부른 자리의 말로 하고, 못 보는 것은 다시 읽기가 가린다. */
function failureKey(error: unknown, missing: PlainMessageKey): PlainMessageKey {
  if (error instanceof OfflineError) return "workItems.offline.writeBlocked";
  if (error instanceof ApiError) {
    if (error.code === "project_last_lead") return "workItems.project.lastLead";
    if (error.code === "project_full") return "workItems.project.full";
    if (error.code === "project_archived") return "workItems.project.archivedNow";
    if (error.status === 404) return missing;
    if (error.status === 403) return "workItems.project.leadOnly";
  }
  return "workItems.write.failed";
}

export function useProjectWrite(workspaceId: string, projectId: string) {
  const client = useQueryClient();
  const offline = useOffline();
  const running = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, PlainMessageKey>>(new Map());
  const oneKey = projectQueryKeys.one(workspaceId, projectId);
  const listKey = projectQueryKeys.list(workspaceId);

  /** `at`은 바꾼 자리(그 옆에 도는 표시와 실패가 선다). 같은 자리는 끝날 때까지 한 번만 간다. 성공하면 참. */
  const run = async (at: string, call: () => Promise<ProjectDetail | void>, missing: PlainMessageKey = "workItems.write.failed"): Promise<boolean> => {
    if (running.current.has(at)) return false;
    running.current.add(at);
    setBusy(new Set(running.current));
    setFailures((prev) => new Map([...prev].filter(([k]) => k !== at)));
    try {
      if (offline) throw new OfflineError();
      const detail = await call();
      if (!detail) return true;
      // 보관과 내 자리는 목록에서 그린다. 떠나 있던 두 읽기가 옛 모습으로 덮지 않게 함께 멈춘다.
      await Promise.all([client.cancelQueries({ queryKey: oneKey }), client.cancelQueries({ queryKey: listKey })]);
      client.setQueryData<ProjectDetail>(oneKey, detail);
      client.setQueryData<Project[]>(listKey, (old) => old?.map((p) => (p.id === detail.project.id ? detail.project : p)));
      return true;
    } catch (error) {
      setFailures((prev) => new Map(prev).set(at, failureKey(error, missing)));
      return false;
    } finally {
      running.current.delete(at);
      setBusy(new Set(running.current));
      // 함께 보낸 다른 바꾸기의 답이 늦게 와 옛 모습으로 덮을 수 있고, 거절은 「이제 못 봄」일 수 있다. 어느 쪽이든 지금의 사실을 읽는다.
      if (!offline) {
        void client.invalidateQueries({ queryKey: oneKey });
        void client.invalidateQueries({ queryKey: listKey });
        // 맡는 쪽을 바꾸면 쥔 것이 놓이고, 사람을 넣고 빼면 그 사람의 업무가 막히거나 풀린다. 신호가 끊긴 화면에도 남지 않게 함께 읽는다.
        void client.invalidateQueries({ queryKey: projectQueryKeys.work(workspaceId, projectId) });
      }
    }
  };
  /** 남을 뺀다. 답에 본문이 없어서, 다시 읽기 전까지 뺀 줄이 남지 않게 받아 둔 것에서 먼저 지운다. */
  const remove = (memberId: string) => run(memberId, async () => {
    await removeProjectMember(workspaceId, projectId, memberId);
    const detail = client.getQueryData<ProjectDetail>(oneKey);
    return detail && { ...detail, members: detail.members.filter((m) => m.memberId !== memberId) };
  });
  return {
    run,
    remove,
    busy: (at: string) => busy.has(at),
    failure: (at: string): PlainMessageKey | null => failures.get(at) ?? null,
    clear: () => setFailures(new Map()),
  };
}

/** 나갔거나 빠진 프로젝트를 목록에서 바로 뺀다. 받아 둔 것은 목록을 읽는 자리(`useProjects`)가 함께 지운다. */
export function useForgetProject(workspaceId: string) {
  const client = useQueryClient();
  return (projectId: string) => {
    const queryKey = projectQueryKeys.list(workspaceId);
    client.setQueryData<Project[]>(queryKey, (old) => old?.filter((p) => p.id !== projectId));
    void client.invalidateQueries({ queryKey });
  };
}
