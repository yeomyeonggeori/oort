import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createProjectWorkItem, setWorkItemAssignee, updateWorkItem } from "@momo/core/features/workItems/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import type { WorkItem } from "@momo/core/features/workItems/model";
import type { WorkPriority } from "@momo/core/features/workItems/workState";
import { useOffline } from "@/features/common/useOffline";

// 업무 줄에서 바로 고치기와 새 업무 (#8202). 고른 값을 먼저 보이고, 저장하지 못하면 앞의 값으로 돌아가 같은 줄에서 다시 한다.

export interface WorkChange { priority?: WorkPriority; assigneeMemberId?: string }
export interface WorkFailure { field: "priority" | "assignee"; again: () => void }

/** 보내는 중이거나 보내지 못한 새 업무. `key`가 요청 키라, 다시 보내도 업무가 둘이 되지 않는다. */
export interface WorkDraft extends Required<WorkChange> { key: string; projectId: string; title: string; failed: boolean }

function withChange(item: WorkItem, change: WorkChange | undefined): WorkItem {
  if (change === undefined) return item;
  const next = { ...item, assigneeMemberId: change.assigneeMemberId ?? item.assigneeMemberId };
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

  const setIn = <V,>(set: (update: (prev: ReadonlyMap<string, V>) => ReadonlyMap<string, V>) => void, id: string, value: V | null) =>
    set((prev) => {
      const next = new Map(prev);
      if (value === null) next.delete(id);
      else next.set(id, value);
      return next;
    });

  /** 받아 둔 목록에 한 줄을 넣거나 바꾼다. 떠나 있던 읽기가 옛 목록으로 덮지 않게 먼저 멈추고, 끝나면 서버의 것으로 다시 읽는다. */
  const put = async (projectId: string, item: WorkItem) => {
    const queryKey = projectQueryKeys.work(workspaceId, projectId);
    await client.cancelQueries({ queryKey });
    client.setQueryData<WorkItem[]>(queryKey, (old) =>
      old === undefined ? old
        // 고치기의 답에는 `activity`가 없다. 하고 있던 줄이 잠깐 쉬는 줄로 보이지 않게 앞의 것을 지킨다.
        : old.some((i) => i.id === item.id) ? old.map((i) => (i.id === item.id ? { ...item, dots: i.dots } : i)) : [...old, item]);
    void client.invalidateQueries({ queryKey });
  };

  const edit = async (projectId: string, item: WorkItem, change: WorkChange): Promise<void> => {
    if (saving.current.has(item.id)) return;
    saving.current.add(item.id);
    setIn(setFailures, item.id, null);
    setIn(setPending, item.id, change);
    let left = change;
    try {
      if (offline) throw new Error("offline");
      if (left.priority !== undefined) {
        const saved = await updateWorkItem(workspaceId, item.number, { priority: left.priority });
        if (saved !== null) await put(projectId, saved);
        left = { assigneeMemberId: left.assigneeMemberId };
      }
      if (left.assigneeMemberId !== undefined) {
        const saved = await setWorkItemAssignee(workspaceId, item.number, left.assigneeMemberId);
        if (saved !== null) await put(projectId, saved);
      }
    } catch {
      const again = left;
      setIn(setFailures, item.id, { field: again.priority !== undefined ? "priority" : "assignee", again: () => void edit(projectId, item, again) });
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
      item = await createProjectWorkItem(workspaceId, { title: draft.title, projectId: draft.projectId, clientRequestId: draft.key });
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
