import { authedRequest } from "../../lib/api";
import { record, str } from "../../lib/wire";
import {
  workItemEventsFromWire,
  workItemFromWire,
  workItemListFromWire,
  type WorkItem,
  type WorkItemEvent,
} from "./model";

// =============================================================================
// 업무 REST 클라이언트(#7262) — openapi `work-item` 태그에 있는 길만 부른다.
//
//   GET  /v1/workspaces/{ws}/work-items?cursor=&limit=        목록(커서)
//   GET  …/work-items/{number}                                하나 읽기
//   POST …/work-items                       {title, homeChannelId}
//   POST …/work-items/{number}/close        {state: done|cancelled}
//   PUT  …/work-items/{number}/assignee     {memberId}
//   GET  …/work-items/{number}/events?cursor=&limit=          진행 기록
//   POST …/work-items/{number}/events       {kind: "prompt", body}   사람의 말
//
// 목록 쿼리와 만들기 본문은 서버에서 닫혀 있다(모르는 칸은 400). 거르기 · 보기 · 요청 키 ·
// 고치기 · 함께 더하기 · 링크 · 확인은 서버 몫(W9-A1 ~ A4)이 계약을 정한 뒤에 더한다.
// =============================================================================

function items(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-items`;
}
function item(workspaceId: string, number: number): string {
  return `${items(workspaceId)}/${encodeURIComponent(String(number))}`;
}
/** 목록 보기 · 묶음(#7266 계약: `view=mine|team`, `group=open|done` — 기본은 팀 · 열린 업무). */
export interface WorkItemListQuery { view?: "mine" | "team"; group?: "open" | "done" }
export type WorkItemDoer = "person" | "agent";
export type WorkItemDotFilter = "none" | "working" | "approval";
/**
 * 목록 거르기(#7266 openapi 이름 그대로). 거르기는 서버가 가시성 안에서 하므로 쪽 크기 · 커서 · `counts`가
 * 걸러진 줄을 세지 않고, 커서는 같은 질의에만 쓴다. `assignee`는 팀 보기에서만(내 작업이면 서버가 400).
 */
export interface WorkItemListFilter { assignee?: string | null; channel?: string | null; doer?: WorkItemDoer | null; dot?: WorkItemDotFilter | null }

function page(cursor?: string | null, limit?: number, query: WorkItemListQuery & WorkItemListFilter = {}): string {
  const q = new URLSearchParams();
  if (query.view) q.set("view", query.view);
  if (query.assignee) q.set("assignee", query.assignee);
  if (query.channel) q.set("channel", query.channel);
  if (query.doer) q.set("doer", query.doer);
  if (query.dot) q.set("dot", query.dot);
  if (query.group) q.set("group", query.group);
  if (cursor) q.set("cursor", cursor);
  if (limit !== undefined) q.set("limit", String(limit));
  const s = q.toString();
  return s ? `?${s}` : "";
}
const JSON_HEADERS = { "Content-Type": "application/json" };

/** 쿼리 열쇠. 얇은 프레임은 그 업무와 목록만 무효화한다. */
export const workItemQueryKeys = {
  all: (ws: string) => ["work-items", ws] as const,
  lists: (ws: string) => ["work-items", ws, "list"] as const,
  one: (ws: string, number: number) => ["work-items", ws, "item", number] as const,
  events: (ws: string, number: number) => ["work-items", ws, "events", number] as const,
};

/** `work_item.event` · `work_item.changed` 프레임 → 무효화할 열쇠. 다른 프레임 · 번호 없는 프레임은 빈 목록. */
export function workItemFrameInvalidation(workspaceId: string, frame: unknown): (readonly unknown[])[] {
  const type = str(frame, "type");
  if (type !== "work_item.event" && type !== "work_item.changed") return [];
  const n = record(record(frame)?.payload)?.work_item_number;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) return [];
  return [workItemQueryKeys.lists(workspaceId), workItemQueryKeys.one(workspaceId, n), workItemQueryKeys.events(workspaceId, n)];
}

async function itemResponse(res: { json<T>(): T }): Promise<WorkItem | null> {
  return workItemFromWire(record(res.json<unknown>())?.workItem);
}

/** 목록 쿼리 문자열(보기 · 거르기 · 묶음 · 커서). 빈 값은 보내지 않는다(모르는 값 · 칸은 서버가 400). */
export function workItemListSearch(opts: { cursor?: string | null; limit?: number } & WorkItemListQuery & WorkItemListFilter): string {
  return page(opts.cursor, opts.limit, opts);
}

/** 목록 하나의 길(보기 · 묶음 · 거르기 · 커서) — 웹 · 폰이 같이 부른다. */
export async function listWorkItems(workspaceId: string, opts: { cursor?: string | null; limit?: number } & WorkItemListQuery & WorkItemListFilter = {}) {
  const res = await authedRequest(`${items(workspaceId)}${workItemListSearch(opts)}`);
  return workItemListFromWire(res.json<unknown>());
}

/** 모르는 상태의 업무는 null(그리지 않는다). */
export async function getWorkItem(workspaceId: string, number: number): Promise<WorkItem | null> {
  return itemResponse(await authedRequest(item(workspaceId, number)));
}

export async function createWorkItem(workspaceId: string, input: { title: string; homeChannelId: string }) {
  const body = JSON.stringify({ title: input.title, homeChannelId: input.homeChannelId });
  return itemResponse(await authedRequest(items(workspaceId), { method: "POST", headers: JSON_HEADERS, body }));
}

export async function closeWorkItem(workspaceId: string, number: number, state: "done" | "cancelled") {
  const init = { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ state }) };
  return itemResponse(await authedRequest(`${item(workspaceId, number)}/close`, init));
}

export async function setWorkItemAssignee(workspaceId: string, number: number, memberId: string) {
  const init = { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ memberId }) };
  return itemResponse(await authedRequest(`${item(workspaceId, number)}/assignee`, init));
}

export async function listWorkItemEvents(
  workspaceId: string, number: number, opts: { cursor?: string | null; limit?: number } = {}
): Promise<{ events: WorkItemEvent[]; nextCursor: string | null }> {
  const res = await authedRequest(`${item(workspaceId, number)}/events${page(opts.cursor, opts.limit)}`);
  return workItemEventsFromWire(res.json<unknown>());
}

/** 사람의 말(`prompt`, 출처는 서버가 `human`으로 정한다). 계획 「고치기」의 말도 이 길이다. */
export async function postWorkItemNote(workspaceId: string, number: number, body: string): Promise<void> {
  const init = { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ kind: "prompt", body }) };
  await authedRequest(`${item(workspaceId, number)}/events`, init);
}
