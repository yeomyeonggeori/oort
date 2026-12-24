import { useState } from "react";
import { listProjects, projectQueryKeys } from "@momo/core/features/projects/api";
import type { Project } from "@momo/core/features/projects/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { ApiError, uuidEq } from "@momo/core/lib/api";
import { retriesAfter } from "@/app/queryClient";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { SelectField } from "./SettingsFields";

// Reading this as: choosing which project a developer connection works in, inside a settings form and the browser approval page, for
// internal team users on web + Tauri, density 6/10, motion 0/10.
//
// 「어느 프로젝트에서」 (#8202, ADR-0236 D9). 연결 만들기와 로그인 승인이 한 벌을 나눠 쓴다.
//
// **좁히려던 연결이 말없이 넓어지지 않는다.** 고른 프로젝트가 사라지거나 서버가 거절하면 「고르지 않음」으로 돌아가지 않고 고른 채로
// 멈춘다(`lost`). 부르는 쪽은 그동안 보내지 않고, 사람이 다시 골라야 풀린다.

const NONE = "none";
/** 보기만 · 보기와 제안 · 보기와 진행 · 셋 모두. */
const HINTS = ["settings.devAccess.projectReadHint", "settings.devAccess.projectHint", "settings.devAccess.projectReportHint", "settings.devAccess.projectAllHint"] as const satisfies readonly PlainMessageKey[];
const isDenied = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 403);

/** 내가 든 프로젝트. 404는 이 서버에 기능이 없는 것이라 묻지 않는다. 승인 화면에는 세션 공급자가 없어서 공간을 받아 쓴다. */
export function useConnectionProjects(workspaceId: string, enabled: boolean) {
  const query = useGuardedCachedQuery<Project[]>({
    queryKey: projectQueryKeys.list(workspaceId),
    queryFn: () => listProjects(workspaceId),
    enabled,
    keepPrevious: true,
    refetchOnMount: "always",
    // 끊긴 동안 말없이 멈춰 서지 않고 실패해, 다시 하기가 선다(승인 화면의 미리 보기와 같다).
    networkMode: "always",
    retry: (count: number, error: unknown) => !isDenied(error) && retriesAfter(count, error),
  });
  return {
    projects: query.data,
    denied: query.denied,
    failed: query.isError && query.data === undefined && !isDenied(query.error),
    busy: query.isFetching,
    refetch: () => void query.refetch(),
    nameOf: (id: string | undefined) => (id === undefined ? undefined : query.data?.find((p) => uuidEq(p.id, id))?.name),
  };
}

/**
 * 고른 프로젝트. `enabled`가 거짓이면(업무 범위가 막혔거나 요청에 없다) 묻지 않는다. `initial`은 프로젝트 화면에서 온 사람의 프로젝트다:
 * 이미 고른 것으로 서고, 쓸 수 없으면 똑같이 `lost`다.
 */
export function useProjectChoice(workspaceId: string, enabled: boolean, initial: string | null = null) {
  const list = useConnectionProjects(workspaceId, enabled);
  const [picked, setPicked] = useState<string | null>(initial);
  const [refused, setRefused] = useState(false);
  const active = list.projects?.filter((p) => !p.archived);
  const missing = active === undefined ? list.denied : !active.some((p) => uuidEq(p.id, picked ?? ""));
  return {
    ...list,
    active: active ?? [],
    projectId: picked,
    lost: picked !== null && (!enabled || refused || missing),
    /** 고른 채로 왔는데 아직 목록을 읽지 못했다. 이름을 모르는 것을 「고르지 않음」으로 그리지 않고, 보내지도 않는다. */
    unread: picked !== null && enabled && active === undefined && !list.denied,
    /** 칸을 그릴까. 고른 뒤에는 목록이 사라져도 남아서 까닭을 말한다. */
    offered: picked !== null || (enabled && (list.failed || (active?.length ?? 0) > 0)),
    pick: (id: string | null) => { setPicked(id); setRefused(false); },
    /** 서버가 그 프로젝트를 모른다고 했다. */
    refuse: () => { setRefused(true); list.refetch(); },
  };
}
export type ProjectChoice = ReturnType<typeof useProjectChoice>;

export function ProjectScopeField({ id, choice, scopes, busy }: { id: string; choice: ProjectChoice; /** 고르면 열리는 업무 범위. */ scopes: readonly string[]; busy?: boolean }) {
  const formatMessage = useFormatMessage();
  if (choice.failed && (choice.projectId === null || choice.unread)) {
    return (
      <InlineBanner className="px-0" separator={false} message={formatMessage("settings.devAccess.projectsFailed")}
        actionLabel={formatMessage("settings.devAccess.retry")} onAction={choice.refetch} actionBusy={choice.busy} testId={`${id}-failed`} />
    );
  }
  const hint = choice.lost ? "settings.devAccess.projectLost"
    : choice.projectId === null ? "settings.devAccess.projectNoneHint"
      : HINTS[(scopes.includes("dev:work:write") ? 1 : 0) + (scopes.includes("dev:work:report") ? 2 : 0)]!;
  return (
    <SelectField
      id={id}
      label={formatMessage("settings.devAccess.fieldProject")}
      hint={<span className="break-keep">{formatMessage(hint)}</span>}
      hintTone={choice.lost ? "danger" : "muted"}
      value={choice.lost || choice.unread ? "" : choice.active.find((p) => uuidEq(p.id, choice.projectId ?? ""))?.id ?? NONE}
      choices={[{ id: NONE, label: formatMessage("settings.devAccess.projectNone") }, ...choice.active.map((p) => ({ id: p.id, label: p.name }))]}
      onChange={(next) => choice.pick(next === NONE ? null : next)}
      busy={busy}
      testId={id}
    />
  );
}
