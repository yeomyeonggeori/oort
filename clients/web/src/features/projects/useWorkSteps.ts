import { useEffect, useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { withTaken } from "@momo/core/features/inbox/workArrivals";
import { projectQueryKeys, type WorkWaiting } from "@momo/core/features/projects/api";
import { getWorkLinks, getWorkSteps, type StepsByNumber } from "@momo/core/features/projects/steps";
import { cameLate, MOVE_SETTLES, moveFailureKey, type MoveKind, type Settled } from "@momo/core/features/projects/words";
import type { WorkFlow, WorkItem, WorkItemLink } from "@momo/core/features/workItems/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { ApiError } from "@momo/core/lib/api";
import { retriesAfter } from "@/app/queryClient";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { putWork, refreshItem } from "./useWorkEdits";

// 업무 하나의 단계 줄을 읽고, 단계를 움직인다 (#8202, ADR-0236 D5 ~ D8).

const isGone = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 403);

/** 목록이 앞 업무의 번호와 쥔 쪽을 주지 않아서, 그것이 필요한 줄만 따로 읽는다. 한 번에 읽는 수의 끝이다. */
export const READ_AT_ONCE = 40;
/** 누가 쥔 업무. 쥔 쪽은 단계 줄에만 있다. */
export const heldSteps = (items: readonly WorkItem[]) => items.filter((i) => i.flow?.held === true).slice(0, READ_AT_ONCE);
/** 누가 쥐었거나 앞 업무를 기다리는 업무. 쥔 것이 먼저다: 못 읽으면 누가 하는지를 말할 수 없고, 한 번에 도는 단계는 몇 개뿐이다. */
export const needsSteps = (items: readonly WorkItem[]) => [
  ...items.filter((i) => i.flow?.held === true),
  ...items.filter((i) => i.flow?.blocked === true && !i.flow.held),
].slice(0, READ_AT_ONCE);

export type StepsOf = StepsByNumber;
export interface StepsRead {
  steps: StepsOf;
  /** 읽지 못했고 받아 둔 것도 없는 업무. */
  failed: ReadonlySet<number>;
  /** 지금 읽는 중인 업무. */
  reading: ReadonlySet<number>;
  retry: () => void;
}

/** 단계를 움직이는 데 드는 것만. 인박스의 「내 확인 차례」는 업무 전체가 아니라 이만큼을 준다. */
export type Moved = Pick<WorkItem, "number" | "projectId"> & { flow?: Pick<WorkFlow, "stepId" | "reviewerMemberId" | "halt"> };

/** 업무마다의 단계 줄. 프로젝트를 잃으면 `useProjects`가 함께 지운다. 하나 읽기의 404는 그 프로젝트를 다시 물어 가린다. */
export function useWorkSteps(items: readonly Moved[]): StepsRead {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const asked = items.filter((i) => i.flow !== undefined && i.projectId !== undefined);
  const reads = useQueries({
    queries: asked.map((i) => ({
      queryKey: projectQueryKeys.steps(workspaceId, i.number, i.projectId!),
      queryFn: () => getWorkSteps(workspaceId, i.number),
      retry: (count: number, error: unknown) => !isGone(error) && retriesAfter(count, error),
      refetchOnWindowFocus: true,
    })),
  });
  const gone = asked.filter((_, i) => isGone(reads[i]?.error)).map((i) => i.projectId!).join(",");
  useEffect(() => {
    for (const id of new Set(gone.split(",").filter(Boolean))) void client.invalidateQueries({ queryKey: projectQueryKeys.one(workspaceId, id) });
  }, [gone, client, workspaceId]);
  return {
    steps: new Map(asked.flatMap((i, at) => (reads[at]?.data && !isGone(reads[at]!.error) ? [[i.number, reads[at]!.data!] as const] : []))),
    failed: new Set(asked.filter((_, at) => reads[at]?.isError && reads[at]!.data === undefined).map((i) => i.number)),
    reading: new Set(asked.filter((_, at) => reads[at]?.isFetching).map((i) => i.number)),
    retry: () => { for (const read of reads) if (read.isError) void read.refetch(); },
  };
}

/** 업무에 붙은 링크. 읽지 못하면 없는 것처럼 두지 않고 `undefined`다. */
export function useWorkLinks(items: readonly WorkItem[]): ReadonlyMap<number, WorkItemLink[]> {
  const { workspaceId } = useSession();
  const asked = items.filter((i) => i.projectId !== undefined);
  const reads = useQueries({
    queries: asked.map((i) => ({
      queryKey: projectQueryKeys.links(workspaceId, i.number, i.projectId!),
      queryFn: () => getWorkLinks(workspaceId, i.number),
      retry: (count: number, error: unknown) => !isGone(error) && retriesAfter(count, error),
    })),
  });
  return new Map(asked.flatMap((i, at) => (reads[at]?.data && !isGone(reads[at]!.error) ? [[i.number, reads[at]!.data!] as const] : [])));
}

class OfflineError extends Error {}
const failureKey = (error: unknown, kind: MoveKind): PlainMessageKey =>
  (error instanceof OfflineError ? "workItems.offline.writeBlocked" : moveFailureKey(error, kind));

/**
 * 단계를 움직이는 일 하나 (승인 · 수정 요청 · 다음으로 · 옮기기 · 맡는 쪽 · 앞 업무 · 받기). 첫 화면의 줄과 판이 한 벌을 나눠 쓴다.
 *
 * - **두 번 눌러도 한 번이다.** 업무마다 하나만 보내고, 답한 확인(`stepId`)은 다시 보내지 않는다. 보내는 `stepId`는 누른 화면에 있던 것이라,
 *   바로 뒤의 확인도 같은 사람이어도 그 확인에 닿지 않는다.
 * - 답을 못 받고 다시 누른 것은 서버가 「이미 끝난 줄」로 답한다. 실패가 아니라 정해진 것으로 보인다.
 * - 통과를 먼저 그리지 않는다. 서버의 답이 온 뒤에만 줄이 바뀐다.
 * - 받기가 거절되면 바뀐 글이 화면에 선 뒤에야 다시 누를 수 있다. 옛 글의 판을 되풀이해 보내지 않는다.
 */
export function useWorkMoves(workspaceId: string) {
  const client = useQueryClient();
  const offline = useOffline();
  const running = useRef(new Set<number>());
  const spent = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlyMap<number, MoveKind>>(new Map());
  const [failures, setFailures] = useState<ReadonlyMap<number, { kind: MoveKind; key: PlainMessageKey }>>(new Map());
  const [settled, setSettled] = useState<ReadonlyMap<number, { stepId: string | null; as: Settled }>>(new Map());
  const without = <V,>(map: ReadonlyMap<number, V>, numbers: readonly number[]) => new Map([...map].filter(([n]) => !numbers.includes(n)));
  const withAll = <V,>(map: ReadonlyMap<number, V>, numbers: readonly number[], value: V) => new Map([...map, ...numbers.map((n) => [n, value] as const)]);

  /** 여럿이면 한 번에 보내고 함께 잠근다(제안 모두 받기). 한 프로젝트의 것이어야 한다. */
  const run = async (asked: Moved | readonly Moved[], kind: MoveKind, call: () => Promise<WorkItem | readonly WorkItem[] | null>): Promise<boolean> => {
    const items = [asked].flat() as Moved[];
    const numbers = items.map((i) => i.number);
    const [item] = items;
    if (item === undefined) return false;
    const projectId = item.projectId!;
    const stepId = kind === "approve" || kind === "return" ? item.flow?.stepId ?? null : null;
    if (numbers.some((n) => running.current.has(n)) || (stepId !== null && spent.current.has(stepId))) return false;
    for (const n of numbers) running.current.add(n);
    setBusy((prev) => withAll(prev, numbers, kind));
    setFailures((prev) => without(prev, numbers));
    const as = MOVE_SETTLES[kind];
    const refresh = () => {
      void client.invalidateQueries({ queryKey: projectQueryKeys.one(workspaceId, projectId) });
      void client.invalidateQueries({ queryKey: projectQueryKeys.work(workspaceId, projectId) });
      void client.invalidateQueries({ queryKey: projectQueryKeys.done(workspaceId, projectId) });
      for (const n of numbers) refreshItem(client, workspaceId, n);
    };
    try {
      if (offline) throw new OfflineError();
      const saved = await call();
      if (stepId !== null) spent.current.add(stepId);
      if (as) setSettled((prev) => withAll(prev, numbers, { stepId: item.flow?.stepId ?? null, as }));
      // 인박스의 줄과 수는 다시 읽는 답을 기다리지 않는다. 목록이 온 때는 그대로 둔다: 서버의 답이 아니다.
      if (kind === "take") {
        const queryKey = projectQueryKeys.confirmations(workspaceId);
        client.setQueryData<WorkWaiting>(queryKey, (was) => was && withTaken(was, numbers), { updatedAt: client.getQueryState(queryKey)?.dataUpdatedAt });
      }
      if (saved !== null) await putWork(client, workspaceId, projectId, saved);
      else refresh();
      return true;
    } catch (error) {
      if (as && cameLate(error)) {
        if (stepId !== null) spent.current.add(stepId);
        setSettled((prev) => withAll(prev, numbers, { stepId: item.flow?.stepId ?? null, as: "already" as const }));
        refresh();
        return true;
      }
      // 그 사이 도구가 넘겼거나 남이 먼저 놓았다. 놓을 것이 없으니 지금의 사실만 다시 읽는다.
      if (kind === "release" && error instanceof ApiError && error.code === "work_item_step_closed") {
        refresh();
        return true;
      }
      // 거절은 「이제 못 봄」이나 「그 사이 바뀜」일 수 있다. 지금의 사실을 다시 읽는다.
      if (!offline) refresh();
      if (!offline && (kind === "accept" || kind === "take")) await client.refetchQueries({ queryKey: projectQueryKeys.work(workspaceId, projectId) });
      setFailures((prev) => withAll(prev, numbers, { kind, key: failureKey(error, kind) }));
      return false;
    } finally {
      for (const n of numbers) running.current.delete(n);
      // 인박스의 「내 확인 차례」와 그 수도 지금의 것으로.
      if (!offline) void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) });
      setBusy((prev) => without(prev, numbers));
    }
  };
  return {
    offline,
    run,
    busy: (number: number): MoveKind | null => busy.get(number) ?? null,
    failure: (number: number) => failures.get(number) ?? null,
    dismiss: (...numbers: number[]) => setFailures((prev) => without(prev, numbers)),
    /** 방금 정한 것. 그 업무에 새 확인이 열렸으면 앞의 답은 더 말하지 않는다. */
    settled: (item: Moved): Settled | null => {
      const mark = settled.get(item.number);
      return mark === undefined || (item.flow?.stepId != null && item.flow.stepId !== mark.stepId && item.flow.reviewerMemberId !== null) ? null : mark.as;
    },
  };
}
export type WorkMoves = ReturnType<typeof useWorkMoves>;
