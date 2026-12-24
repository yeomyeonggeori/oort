import { useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createProjectWorkItem, setWorkItemAssignee, updateWorkItem } from "@momo/core/features/workItems/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import type { WorkSteps } from "@momo/core/features/projects/steps";
import { withAssignee } from "@momo/core/features/projects/work";
import type { WorkItem, WorkToolReport } from "@momo/core/features/workItems/model";
import { uuidEq } from "@momo/core/lib/api";
import type { WorkPriority } from "@momo/core/features/workItems/workState";
import { useOffline } from "@/features/common/useOffline";

// 업무 줄에서 바로 고치기와 새 업무 (#8202). 고른 값을 먼저 보이고, 저장하지 못하면 앞의 값으로 돌아가 같은 줄에서 다시 한다.

export interface WorkChange { priority?: WorkPriority; milestoneId?: string | null; dueDate?: string | null; assigneeMemberId?: string }
export type WorkField = "priority" | "milestone" | "date" | "assignee";
export interface WorkFailure { field: WorkField; again: () => void }

/** 판에서 고치다 만 글. 손댄 칸만 있고, `from`은 손대기 시작할 때 화면에 있던 글이다. */
export interface WordsDraft { title?: { text: string; from: string }; description?: { text: string; from: string } }

/** 보내는 중이거나 보내지 못한 새 업무. `key`가 요청 키라, 다시 보내도 업무가 둘이 되지 않는다. */
export interface WorkDraft {
  key: string; projectId: string; title: string; priority: WorkPriority; assigneeMemberId: string; milestoneId: string | null; failed: boolean;
}

/** 이 업무의 단계 줄과, 이 업무를 앞 업무로 둔 것들의 단계 줄(앞 업무의 이름과 상태가 거기 실려 있다)을 다시 읽는다. */
export function refreshItem(client: QueryClient, workspaceId: string, number: number): void {
  void client.invalidateQueries({ queryKey: projectQueryKeys.item(workspaceId, number) });
  void client.invalidateQueries({
    queryKey: projectQueryKeys.items(workspaceId),
    predicate: (query) => (query.state.data as Partial<WorkSteps> | undefined)?.needs?.some((need) => need.number === number) === true,
  });
}

/**
 * 받아 둔 목록에 답으로 온 줄을 넣거나 바꾼다. 떠나 있던 읽기가 옛 목록으로 덮지 않게 먼저 멈추고, 끝나면 서버의 것으로 다시 읽는다. 닫힌 업무는
 * 열린 목록에서 빠져 끝난 목록에 선다: 두 목록 사이에서 사라지면 열린 판이 「찾을 수 없어요」가 된다.
 */
export async function putWork(client: QueryClient, workspaceId: string, projectId: string, saved: WorkItem | readonly WorkItem[]): Promise<void> {
  const queryKey = projectQueryKeys.work(workspaceId, projectId);
  const doneKey = projectQueryKeys.done(workspaceId, projectId);
  await Promise.all([client.cancelQueries({ queryKey }), client.cancelQueries({ queryKey: doneKey })]);
  // 쓰기의 답에는 도구가 남긴 한 줄도 없다. 담당이 그대로면 앞의 것을 지킨다. 담당이 바뀌었으면 그 줄은 새 담당의 것이 아니다.
  const before = [queryKey, doneKey].flatMap((key) => client.getQueryData<WorkItem[]>(key) ?? []);
  const items = ([saved].flat() as WorkItem[]).map((now) => {
    const was = before.find((i) => i.id === now.id);
    return was?.toolReport && !now.toolReport && sameHolder(was.assigneeMemberId, now.assigneeMemberId) ? { ...now, toolReport: was.toolReport } : now;
  });
  const got = (old: WorkItem) => items.find((i) => i.id === old.id);
  client.setQueryData<WorkItem[]>(doneKey, (old) => old && [...items.filter((i) => i.status === "done"), ...old.filter((i) => !got(i))]);
  client.setQueryData<WorkItem[]>(queryKey, (old) => {
    if (old === undefined) return old;
    // 고치기의 답에는 `activity`가 없다. 하고 있던 줄이 잠깐 쉬는 줄로 보이지 않게 앞의 것을 지킨다.
    const kept = old.map((i) => { const now = got(i); return now ? { ...now, dots: i.dots } : i; });
    return [...kept, ...items.filter((i) => !old.some((o) => o.id === i.id))].filter((i) => i.status !== "done" && i.status !== "cancelled");
  });
  void client.invalidateQueries({ queryKey });
  void client.invalidateQueries({ queryKey: doneKey });
  for (const item of items) refreshItem(client, workspaceId, item.number);
}

/** 도구의 한 줄을 지운 뒤, 받아 둔 두 목록에 남은 한 줄을 적고 다시 읽힌다. 지운 글이 받아 둔 것에 남지 않는다. */
export async function putToolReport(client: QueryClient, workspaceId: string, projectId: string, number: number, toolReport: WorkToolReport | undefined): Promise<void> {
  const keys = [projectQueryKeys.work(workspaceId, projectId), projectQueryKeys.done(workspaceId, projectId)];
  await Promise.all(keys.map((queryKey) => client.cancelQueries({ queryKey })));
  for (const queryKey of keys) {
    client.setQueryData<WorkItem[]>(queryKey, (old) => old?.map((i) => (i.number === number ? { ...i, toolReport } : i)));
    void client.invalidateQueries({ queryKey });
  }
}

const sameHolder = (a: string | null, b: string | null) => (a === null || b === null ? a === b : uuidEq(a, b));

const fieldOf = (change: WorkChange): WorkField =>
  change.priority !== undefined ? "priority" : change.milestoneId !== undefined ? "milestone" : change.dueDate !== undefined ? "date" : "assignee";

function withChange(item: WorkItem, change: WorkChange | undefined): WorkItem {
  if (change === undefined) return item;
  const next = { ...(change.assigneeMemberId === undefined ? item : withAssignee(item, change.assigneeMemberId)) };
  if (!sameHolder(next.assigneeMemberId, item.assigneeMemberId)) next.toolReport = undefined;
  if (change.milestoneId !== undefined) next.milestoneId = change.milestoneId;
  if (change.dueDate !== undefined) next.dueDate = change.dueDate;
  if (change.priority !== undefined) next.priority = change.priority === "none" ? undefined : change.priority;
  return next;
}

export function useWorkEdits(workspaceId: string, me: string) {
  const client = useQueryClient();
  const offline = useOffline();
  const [pending, setPending] = useState<ReadonlyMap<string, WorkChange>>(new Map());
  const [failures, setFailures] = useState<ReadonlyMap<string, WorkFailure>>(new Map());
  const [drafts, setDrafts] = useState<readonly WorkDraft[]>([]);
  const saving = useRef(new Set<string>());
  // 다른 업무를 열었다 돌아와도 고치다 만 글이 남는다. 그리는 것은 판뿐이라 상태로 두지 않는다.
  const words = useRef(new Map<string, WordsDraft>());

  const setIn = <V,>(set: (update: (prev: ReadonlyMap<string, V>) => ReadonlyMap<string, V>) => void, id: string, value: V | null) =>
    set((prev) => {
      const next = new Map(prev);
      if (value === null) next.delete(id);
      else next.set(id, value);
      return next;
    });

  const put = (projectId: string, item: WorkItem) => putWork(client, workspaceId, projectId, item);

  const edit = async (projectId: string, item: WorkItem, change: WorkChange): Promise<void> => {
    if (saving.current.has(item.id)) return;
    saving.current.add(item.id);
    setIn(setFailures, item.id, null);
    setIn(setPending, item.id, change);
    let left = change;
    try {
      if (offline) throw new Error("offline");
      const { assigneeMemberId, ...fields } = left;
      if (Object.values(fields).some((value) => value !== undefined)) {
        const saved = await updateWorkItem(workspaceId, item.number, fields);
        if (saved !== null) await put(projectId, saved);
        left = { assigneeMemberId };
      }
      if (left.assigneeMemberId !== undefined) {
        const saved = await setWorkItemAssignee(workspaceId, item.number, left.assigneeMemberId);
        if (saved !== null) await put(projectId, saved);
      }
    } catch {
      const again = left;
      setIn(setFailures, item.id, { field: fieldOf(again), again: () => void edit(projectId, item, again) });
      // 못 바꾼 까닭이 「이제 볼 수 없음」이나 「남이 먼저 바꿈」일 수 있다. 지금의 사실을 다시 읽는다.
      if (!offline) {
        void client.invalidateQueries({ queryKey: projectQueryKeys.one(workspaceId, projectId) });
        void client.invalidateQueries({ queryKey: projectQueryKeys.work(workspaceId, projectId) });
      }
    } finally {
      saving.current.delete(item.id);
      setIn(setPending, item.id, null);
    }
  };

  const send = async (draft: WorkDraft) => {
    const mark = (failed: boolean) => setDrafts((prev) => prev.map((d) => (d.key === draft.key ? { ...d, failed } : d)));
    mark(false);
    if (offline) return mark(true);
    let item: WorkItem | null;
    try {
      item = await createProjectWorkItem(workspaceId, { title: draft.title, projectId: draft.projectId, clientRequestId: draft.key, milestoneId: draft.milestoneId });
      if (item === null) void client.invalidateQueries({ queryKey: projectQueryKeys.work(workspaceId, draft.projectId) });
      else await put(draft.projectId, item);
    } catch {
      mark(true);
      // 업무 목록은 못 보는 프로젝트에도 빈 목록으로 답한다. 이제 볼 수 없는지는 프로젝트를 다시 읽어야 안다.
      void client.invalidateQueries({ queryKey: projectQueryKeys.one(workspaceId, draft.projectId) });
      return;
    }
    setDrafts((prev) => prev.filter((d) => d.key !== draft.key));
    // 만들기에는 우선순위와 다른 담당을 실을 수 없다. 만든 뒤 고치고, 그것이 실패하면 그 줄에서 고치기만 다시 한다(업무를 또 만들지 않는다).
    if (item === null) return;
    const change: WorkChange = {};
    if (draft.priority !== "none") change.priority = draft.priority;
    if (draft.assigneeMemberId !== me) change.assigneeMemberId = draft.assigneeMemberId;
    if (Object.keys(change).length > 0) await edit(draft.projectId, item, change);
  };

  return {
    shown: (items: readonly WorkItem[]) => items.map((item) => withChange(item, pending.get(item.id))),
    busy: (id: string) => pending.has(id),
    failure: (id: string) => failures.get(id) ?? null,
    dismiss: (id: string) => setIn(setFailures, id, null),
    edit: (projectId: string, item: WorkItem, change: WorkChange) => void edit(projectId, item, change),
    words: (id: string): WordsDraft | null => words.current.get(id) ?? null,
    keepWords: (id: string, draft: WordsDraft | null) => { if (draft === null) words.current.delete(id); else words.current.set(id, draft); },
    drafts,
    create: (input: Omit<WorkDraft, "key" | "failed">) => {
      const draft: WorkDraft = { ...input, key: crypto.randomUUID(), failed: false };
      setDrafts((prev) => [...prev, draft]);
      void send(draft);
    },
    retryDraft: (draft: WorkDraft) => void send(draft),
    dropDraft: (key: string) => setDrafts((prev) => prev.filter((d) => d.key !== key)),
  };
}

export type WorkEdits = ReturnType<typeof useWorkEdits>;
