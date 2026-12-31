import { useEffect, useMemo, useRef } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { ApiError, uuidEq } from "@momo/core/lib/api";
import { memberFor } from "@momo/core/features/workspace/directory";
import { getProject, listProjectDone, listProjects, listProjectWork, numberOfWorkFrame, projectOfWorkFrame, projectQueryKeys } from "@momo/core/features/projects/api";
import type { Project, ProjectDetail } from "@momo/core/features/projects/model";
import { knowsFlow } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { retriesAfter } from "@/app/queryClient";
import { useSession } from "@/app/session";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { projectAddress } from "./paths";
import { readProjectHint, writeProjectHint } from "./projectMemory";
import { refreshItem } from "./useWorkEdits";

// 프로젝트 화면이 읽는 것과, 권한을 잃었을 때 걷는 것 (#8202, ADR-0236).
//
// 볼 수 있는 것의 정본은 프로젝트 목록 하나다. 서버는 프로젝트에서 빠진 사람에게 아무 신호도 보내지 않으므로(프레임의 받는 사람은 지금
// 볼 수 있는 사람이다), 목록을 이 화면이 보이는 동안 1분마다, 화면을 열 때와 창으로 돌아올 때마다, 다시 이어질 때 읽는다. 목록에서 빠진
// 프로젝트는 그 자리에서 화면에서 사라지고 받아 둔 사람 · 덩어리 · 업무도 지운다. 하나 읽기가 먼저 404를 받으면 목록에서 바로 빼서 함께
// 지운다. 쓰기의 404는 뜻이 둘이라(`api.ts`) 그 프로젝트를 다시 읽는 신호로만 쓴다.

const REFRESH_MS = 60_000;
const FRAME_WINDOW_MS = 250;

/** 볼 수 없음: 없거나, 들지 않았거나, 이 서버에 기능이 없다(서버가 셋을 같은 404로 답한다). 403은 손님 · 사람이 아닌 세션이다. */
const isGone = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 403);

const reading = {
  retry: (count: number, error: unknown) => !isGone(error) && retriesAfter(count, error),
  refetchOnWindowFocus: true,
  refetchInterval: (query: { state: { error: unknown } }) => (isGone(query.state.error) ? false : REFRESH_MS),
} as const;

export function useProjectList(workspaceId: string, enabled = true) {
  // 거절(401 · 403 · 404)이면 이 훅이 받아 둔 답을 그 자리에서 걷는다. 잠깐의 실패에는 앞의 답을 지킨다.
  const query = useGuardedCachedQuery({
    ...reading,
    keepPrevious: true,
    // 돌아올 때마다 묻는다. 30초 안의 답이라도 그 사이 프로젝트에서 빠졌을 수 있다.
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
    // ⌘K가 프로젝트 이름을 여기서 찾는다(새로 묻지 않는다). 「업무」를 떠나고 5분 뒤에 이름이 사라지지 않게 창이 열려 있는 동안 둔다.
    gcTime: Infinity,
    queryKey: projectQueryKeys.list(workspaceId),
    queryFn: () => listProjects(workspaceId),
    enabled: enabled && workspaceId !== "",
  });
  const client = useQueryClient();
  const queryKey = projectQueryKeys.list(workspaceId);
  // 보호 조회는 읽기가 떠 있는 동안 손으로 고친 것을 화면에 내지 않는다(그 답이 정본이다). 걷을 때는 그 답을 기다리지 않는다: 받아 둔
  // 목록에서 뺀 것은 바로 빠지고, 고친 것은 고친 대로 보인다. 좁히기만 하고, 답에 없던 것을 더하지는 않는다.
  const kept = client.getQueryData<Project[]>(queryKey);
  const granted: Project[] | undefined = query.data;
  const projects = useMemo(
    () => (kept === undefined ? granted : granted?.flatMap((p) => kept.find((k) => k.id === p.id) ?? [])),
    [granted, kept]
  );
  const gone = query.denied && isGone(query.error);

  // 목록에서 빠진 프로젝트의 것을 지운다. 첫 답을 받기 전에는 지울 까닭이 없다. 목록을 읽는 자리에 두는 까닭: 하나뿐인 프로젝트에서
  // 빠지면 프로젝트 화면이 그 순간 사라지므로, 그 화면 안에서는 지울 틈이 없다. 남는 쪽(`useProjectsEntry`)이 지운다.
  const known = projects !== undefined || gone;
  const keep = (projects ?? []).map((p) => p.id.toLowerCase()).join(",");
  useEffect(() => {
    if (!known) return;
    const kept = new Set(keep.split(","));
    const predicate = (q: { queryKey: readonly unknown[] }) => !kept.has(String(q.queryKey[q.queryKey.length - 1]));
    for (const queryKey of [projectQueryKeys.ones(workspaceId), projectQueryKeys.works(workspaceId), projectQueryKeys.dones(workspaceId), projectQueryKeys.items(workspaceId)]) {
      client.removeQueries({ queryKey, predicate });
    }
  }, [known, keep, client, workspaceId]);
  return { query, projects, gone };
}

/**
 * 「업무」를 열었을 때 어느 화면인가. 서버에 기능이 있으면 프로젝트 화면이다(하나도 없으면 만들기가 선다). 기능이 없는 서버와, 프로젝트를
 * 만들 수도 들 수도 없는 게스트는 지금 화면 그대로다. 지난번 답을 기기에 적어 두어, 기능이 없는 서버에서 화면이 한 박자 늦게 서지 않는다.
 *
 * 적어 둔 것은 **답이 올 때까지만** 쓴다. 서버의 새 답이 다르면 그 자리에서 맞는 화면으로 바뀐다: 켠 뒤 처음 누른 「업무」도 프로젝트 화면이고,
 * 끈 뒤에는 거꾸로다. 답이 잠깐 비는 동안(다시 읽기)에는 마지막 답을 지켜 두 화면 사이를 오가지 않는다. 이미 지금 화면에 서 있으면 새로 서는
 * 것이 없으므로, 「업무」를 다시 누른 것이 묻는 때다(기능이 없다는 답 뒤에는 1분마다 묻지 않는다).
 */
export function useProjectsEntry(workspaceId: string, asked: boolean): "projects" | "jobs" | "wait" {
  const { query, projects, gone } = useProjectList(workspaceId);
  /** 마지막 답. `sure`가 거짓이면 지난번에 기기에 적어 둔 것이고, 이번에 들은 것이 아니다. */
  const last = useRef<{ workspaceId: string; has: boolean | null; sure: boolean } | null>(null);
  const { session } = useSession();
  const roster = useDirectory(workspaceId);
  const role = memberFor(roster.directory, session.member.id)?.role;
  // 서버는 게스트에게도 빈 목록을 준다. 명부가 게스트라고 하기 전에는 빈 목록만으로 정하지 않는다.
  const has = gone || role === "guest" ? false : projects === undefined || (projects.length === 0 && roster.isPending) ? null : true;
  const client = useQueryClient();
  useEffect(() => {
    // react-query는 탭이 다시 보일 때만 안다. 맥 앱에서 다른 창을 쓰다 돌아오면 창은 줄곧 보였으므로 초점으로 안다.
    const back = () => void client.invalidateQueries({ queryKey: projectQueryKeys.list(workspaceId) });
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [client, workspaceId]);
  const { key, search } = useLocation();
  const stood = useRef(key);
  useEffect(() => {
    if (stood.current === key) return;
    stood.current = key;
    if (has !== true && projectAddress(search, null) !== "none") void client.invalidateQueries({ queryKey: projectQueryKeys.list(workspaceId) });
  }, [key, search, has, client, workspaceId]);
  useEffect(() => {
    if (has === null) return;
    writeProjectHint(workspaceId, has);
  }, [has, workspaceId]);
  if (has !== null) last.current = { workspaceId, has, sure: true };
  else if (last.current?.workspaceId !== workspaceId) last.current = { workspaceId, has: readProjectHint(workspaceId), sure: false };
  const known = last.current!;
  // 아직 답이 없어도, 전에 프로젝트를 본 기기면 그 화면이 기다림과 실패를 그린다.
  if (known.has === true) return "projects";
  return known.sure || query.isError || (known.has === false && !asked) ? "jobs" : "wait";
}

export interface ProjectView {
  project: Project;
  detail: ProjectDetail | undefined;
  /** 열린 업무와 제안 전부. 다 읽기 전에는 undefined다 — 수를 0으로 적지 않는다. */
  work: WorkItem[] | undefined;
  /** 끝난 업무. 다 읽기 전에는 undefined라 진척을 그리지 않는다. */
  done: WorkItem[] | undefined;
}
/** 서버가 이 프로젝트의 단계를 주나. 마지막 열린 업무가 끝나도 끝난 업무가 말해 준다. */
export const flowsOf = (view: ProjectView) => knowsFlow([...(view.work ?? []), ...(view.done ?? [])]);

/** `open`은 주소가 연 프로젝트다. 보관한 프로젝트는 열었을 때만 사람과 업무를 읽는다. */
export function useProjectViews(workspaceId: string, open: string | null) {
  const client = useQueryClient();
  const list = useProjectList(workspaceId);
  const projects = useMemo(
    () => (list.projects ?? []).filter((p) => !p.archived || (open !== null && uuidEq(p.id, open))),
    [list.projects, open]
  );
  const details = useQueries({
    queries: projects.map((p) => ({ ...reading, queryKey: projectQueryKeys.one(workspaceId, p.id), queryFn: () => getProject(workspaceId, p.id) })),
  });
  const works = useQueries({
    queries: projects.map((p) => ({ ...reading, queryKey: projectQueryKeys.work(workspaceId, p.id), queryFn: () => listProjectWork(workspaceId, p.id) })),
  });

  const dones = useQueries({
    queries: projects.map((p, i) => ({
      ...reading, refetchInterval: false as const, enabled: works[i]?.data !== undefined,
      queryKey: projectQueryKeys.done(workspaceId, p.id), queryFn: () => listProjectDone(workspaceId, p.id),
    })),
  });
  // 흐름이 바뀌어 모르는 단계에 선 업무가 오면 그 프로젝트를 다시 읽는다. 단계마다 한 번만: 끝내 모르면 단계 이름 없이 선다.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    projects.forEach((p, i) => {
      const stages = details[i]?.data?.stages;
      const strange = stages && works[i]?.data?.find((w) => w.flow?.stageId && !stages.some((s) => uuidEq(s.id, w.flow!.stageId!)))?.flow?.stageId;
      if (!strange || asked.current.has(strange)) return;
      asked.current.add(strange);
      void client.invalidateQueries({ queryKey: projectQueryKeys.one(workspaceId, p.id) });
    });
  });

  const lost = projects.filter((_, i) => isGone(details[i]?.error)).map((p) => p.id).join(",");
  useEffect(() => {
    if (lost === "") return;
    const gone = new Set(lost.split(","));
    const queryKey = projectQueryKeys.list(workspaceId);
    client.setQueryData<Project[]>(queryKey, (old) => old?.filter((p) => !gone.has(p.id)));
    void client.invalidateQueries({ queryKey });
  }, [lost, client, workspaceId]);

  const views: ProjectView[] = projects.flatMap((project, i) =>
    isGone(details[i]?.error) ? [] : [{ project, detail: details[i]?.data, work: works[i]?.data, done: dones[i]?.data }]);
  const broken = [...details, ...works, ...dones].filter((q) => q.isError && q.data === undefined && !isGone(q.error));
  return {
    /** 지금 도는 프로젝트. 보관한 것은 어느 수 · 목록 · 고르기에도 들지 않는다. */
    views: list.projects === undefined ? undefined : views.filter((v) => !v.project.archived),
    archived: (list.projects ?? []).filter((p) => p.archived),
    opened: open === null ? undefined : views.find((v) => uuidEq(v.project.id, open)),
    failed: list.query.isError && list.projects === undefined,
    partial: broken.length > 0,
    busy: list.query.isFetching || broken.some((q) => q.isFetching),
    retry: () => {
      if (list.projects === undefined) void list.query.refetch();
      for (const query of broken) void query.refetch();
    },
  };
}

/**
 * 실시간. 프로젝트의 업무에는 방이 없어 프레임이 내 개인 채널로 온다. 프레임의 값은 쓰지 않고 그 프로젝트의 업무만 다시 읽는다.
 * 처음 보는 프로젝트의 프레임이면(방금 들어왔다) 목록도 읽는다. 여럿이 한꺼번에 와도 한 번만 읽는다.
 */
export function useProjectsRail(workspaceId: string, views: readonly ProjectView[] | undefined) {
  const client = useQueryClient();
  const { realtime, session } = useSession();
  const memberId = session.member.id;
  const latest = useRef(views);
  latest.current = views;
  useEffect(() => {
    if (!realtime?.subscribePersonal) return;
    const touched = new Set<string>();
    const numbers = new Set<number>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      for (const number of numbers) refreshItem(client, workspaceId, number);
      numbers.clear();
      for (const id of touched) {
        void client.invalidateQueries({ queryKey: projectQueryKeys.work(workspaceId, id) });
        void client.invalidateQueries({ queryKey: projectQueryKeys.done(workspaceId, id) });
        if (!latest.current?.some((v) => uuidEq(v.project.id, id))) void client.invalidateQueries({ queryKey: projectQueryKeys.list(workspaceId) });
      }
      touched.clear();
    };
    const reread = (refetchType: "active" | "none") => {
      for (const queryKey of [projectQueryKeys.all(workspaceId), projectQueryKeys.works(workspaceId), projectQueryKeys.dones(workspaceId), projectQueryKeys.items(workspaceId)]) {
        void client.invalidateQueries({ queryKey, refetchType });
      }
    };
    const stop = realtime.subscribePersonal(memberId, {
      onFrame: (frame) => {
        const id = projectOfWorkFrame(frame);
        if (id === null) return;
        touched.add(id);
        const number = numberOfWorkFrame(frame);
        if (number !== null) numbers.add(number);
        timer ??= setTimeout(flush, FRAME_WINDOW_MS);
      },
      onResync: () => reread("active"),
    });
    return () => {
      stop();
      // 다른 화면에 있는 동안의 프레임은 듣지 못한다. 받아 둔 것을 낡은 것으로 적어 두어, 돌아오면 바로 다시 읽는다.
      reread("none");
      if (timer !== null) clearTimeout(timer);
    };
  }, [realtime, memberId, workspaceId, client]);
}
