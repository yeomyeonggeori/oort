import { useEffect, useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { getWorkLinks, getWorkSteps, type StepsByNumber } from "@momo/core/features/projects/steps";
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
const READ_AT_ONCE = 40;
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
/** 무엇을 했나. 답한 줄이 제자리에서 이 말을 한다. `already`는 남이 먼저 정했거나, 앞의 내 답이 이미 닿은 것이다. */
export type Settled = "approved" | "returned" | "wentOn" | "already" | "taken";
/** `accept`는 제안 받기, `take`는 남이 맡긴 업무 받기다. */
type Kind = "approve" | "return" | "next" | "move" | "handler" | "need" | "accept" | "take" | "release" | "words";
const SETTLES: Partial<Record<Kind, Settled>> = { approve: "approved", return: "returned", next: "wentOn", accept: "taken", take: "taken" };

function failureKey(error: unknown, kind: Kind): PlainMessageKey {
  if (error instanceof OfflineError) return "workItems.offline.writeBlocked";
  if (error instanceof ApiError) {
    if (error.code === "project_archived") return "workItems.project.archivedNow";
    if (error.code === "work_item_need_cycle") return "workItems.flow.cycle";
    if (error.code === "work_item_need_limit") return "workItems.flow.needLimit";
    if (error.code === "work_item_text_changed") return "workItems.flow.textChanged";
    if (error.code === "work_item_need_proposal") return "workItems.flow.needFirst";
    if (error.status === 403) return kind === "approve" || kind === "return" ? "workItems.flow.notReviewer" : "workItems.flow.notAllowed";
    if (error.status >= 400 && error.status < 500 && error.status !== 429) return "workItems.flow.notAllowed";
  }
  return "workItems.flow.sendFailed";
}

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
  const [busy, setBusy] = useState<ReadonlyMap<number, Kind>>(new Map());
  const [failures, setFailures] = useState<ReadonlyMap<number, { kind: Kind; key: PlainMessageKey }>>(new Map());
  const [settled, setSettled] = useState<ReadonlyMap<number, { stepId: string | null; as: Settled }>>(new Map());
  const without = <V,>(map: ReadonlyMap<number, V>, numbers: readonly number[]) => new Map([...map].filter(([n]) => !numbers.includes(n)));
  const withAll = <V,>(map: ReadonlyMap<number, V>, numbers: readonly number[], value: V) => new Map([...map, ...numbers.map((n) => [n, value] as const)]);

  /** 여럿이면 한 번에 보내고 함께 잠근다(제안 모두 받기). 한 프로젝트의 것이어야 한다. */
  const run = async (asked: Moved | readonly Moved[], kind: Kind, call: () => Promise<WorkItem | readonly WorkItem[] | null>): Promise<boolean> => {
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
    const as = SETTLES[kind];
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
      if (saved !== null) await putWork(client, workspaceId, projectId, saved);
      else refresh();
      return true;
    } catch (error) {
      if (as && error instanceof ApiError && (error.code === "work_item_step_closed" || error.code === "work_item_not_waiting")) {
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
    busy: (number: number): Kind | null => busy.get(number) ?? null,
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
