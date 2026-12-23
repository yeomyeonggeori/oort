import { authedRequest } from "../../lib/api";
import { bool, record, str, WireShapeError } from "../../lib/wire";
import {
  checkWorkItemNote,
  workItemEventsFromWire,
  workItemFromWire,
  workItemLinkFromWire,
  workItemLinksFromWire,
  workItemListFromWire,
  workItemParticipantFromWire,
  workItemParticipantsFromWire,
  type WorkItem,
  type WorkItemEvent,
  type WorkItemLink,
  type WorkItemParticipantRow,
} from "./model";
import { workToolLinesFromWire, type WorkToolLine } from "./toolReports";
import type { WorkPriority } from "./workState";

// =============================================================================
// 업무 REST 클라이언트(#7262) — openapi `work-item` 태그에 있는 길만 부른다.
//
//   GET  /v1/workspaces/{ws}/work-items?cursor=&limit=        목록(커서) · &project={id} 한 프로젝트의 것(ADR-0236)
//   GET  …/work-items/{number}                                하나 읽기
//   POST …/work-items                       {title, homeChannelId} · {title, projectId, clientRequestId}
//   POST …/work-items/{number}/close        {state: done|cancelled}
//   PUT  …/work-items/{number}/assignee     {memberId}
//   GET  …/work-items/{number}/events?cursor=&limit=          진행 기록
//   POST …/work-items/{number}/events       {kind: "prompt", body}   사람의 말
//   PATCH …/work-items/{number}             {title?, description?, openStatus?, dueDate?, priority?, milestoneId?}   고치기(#7264, 뒤의 둘은 프로젝트 업무만)
//   GET · POST …/work-items/{number}/participants {memberId} · DELETE …/participants/{memberId}   함께(#7263)
//   DELETE …/work-items/{number}/tool-reports/{line}          내 코딩 도구가 남긴 한 줄 지우기(#8080)
//   GET · POST …/work-items/{number}/links {url} · POST …/links/{id}/confirm · DELETE …/links/{id}   링크(#7265)
//
// 목록 쿼리와 본문은 서버에서 닫혀 있다(모르는 칸 · 값은 400). 채널 업무 만들기는 요청 키를 보내지 않는다(옛 서버는 그 칸을 400으로 거절한다).
// 함께 더하기는 (업무, 멤버)가 요청 키다 — 이미 있으면 서버가 쓰지 않고 `created: false`로 답한다.
// =============================================================================

function items(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-items`;
}
function item(workspaceId: string, number: number): string {
  return `${items(workspaceId)}/${encodeURIComponent(String(number))}`;
}
/**
 * 목록 보기 · 묶음(#7266 계약: `group=open|done` — 기본은 팀 · 열린 업무). `mine_or_confirm`(#8202)은 내가 담당인 것에 내가 지금 확인할 차례인 것을
 * 더한 것이고, 그 줄에만 `now`가 온다. 이 값을 모르는 옛 서버는 400으로 답한다.
 */
export interface WorkItemListQuery { view?: "mine" | "mine_or_confirm" | "team"; group?: "open" | "done" }
export type WorkItemDoer = "person" | "agent";
export type WorkItemDotFilter = "none" | "working" | "approval";
/**
 * 목록 거르기(#7266 openapi 이름 그대로). 거르기는 서버가 가시성 안에서 하므로 쪽 크기 · 커서 · `counts`가
 * 걸러진 줄을 세지 않고, 커서는 같은 질의에만 쓴다. `assignee`는 팀 보기에서만(다른 보기면 서버가 400).
 */
export interface WorkItemListFilter { assignee?: string | null; channel?: string | null; doer?: WorkItemDoer | null; dot?: WorkItemDotFilter | null; project?: string | null }

function page(cursor?: string | null, limit?: number, query: WorkItemListQuery & WorkItemListFilter = {}): string {
  const q = new URLSearchParams();
  if (query.view) q.set("view", query.view);
  if (query.assignee) q.set("assignee", query.assignee);
  if (query.channel) q.set("channel", query.channel);
  if (query.project) q.set("project", query.project);
  if (query.doer) q.set("doer", query.doer);
  if (query.dot) q.set("dot", query.dot);
  if (query.group) q.set("group", query.group);
  if (cursor) q.set("cursor", cursor);
  if (limit !== undefined) q.set("limit", String(limit));
  const s = q.toString();
  return s ? `?${s}` : "";
}
const JSON_HEADERS = { "Content-Type": "application/json" };

/**
 * 쿼리 열쇠. 얇은 프레임은 그 업무와 목록만 무효화한다. 함께 · 링크 · 도구가 남긴 줄의 열쇠는 그 업무 열쇠(`one`) 아래라
 * 업무 열쇠를 무효화하면 함께 무효화된다(앞머리 맞춤).
 */
export const workItemQueryKeys = {
  all: (ws: string) => ["work-items", ws] as const,
  lists: (ws: string) => ["work-items", ws, "list"] as const,
  one: (ws: string, number: number) => ["work-items", ws, "item", number] as const,
  events: (ws: string, number: number) => ["work-items", ws, "events", number] as const,
  participants: (ws: string, number: number) => ["work-items", ws, "item", number, "participants"] as const,
  links: (ws: string, number: number) => ["work-items", ws, "item", number, "links"] as const,
  toolLines: (ws: string, number: number) => ["work-items", ws, "item", number, "tool-lines"] as const,
};

/**
 * `work_item.event` · `work_item.changed` 프레임 → 무효화할 열쇠. 다른 프레임 · 번호 없는 프레임은 빈 목록.
 * `work_item.changed`(#7264: `{work_item_id, work_item_number}`)와 보통 `work_item.event`는 목록 · 그 업무 · 그 진행 기록.
 * 중간 과정 줄(`is_intermediate: true`, 업무마다 잦다)은 업무 칸 · 목록 줄을 바꾸지 않으므로 진행 기록만.
 */
export function workItemFrameInvalidation(workspaceId: string, frame: unknown): (readonly unknown[])[] {
  const type = str(frame, "type");
  if (type !== "work_item.event" && type !== "work_item.changed") return [];
  const payload = record(record(frame)?.payload);
  const n = payload?.work_item_number;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) return [];
  if (type === "work_item.event" && payload?.is_intermediate === true) return [workItemQueryKeys.events(workspaceId, n)];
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

/**
 * 프로젝트의 업무(ADR-0236). 부른 사람이 담당이 된다. `clientRequestId`는 요청 키다: 답을 못 받아 다시 보내도 업무가 둘이 되지 않고,
 * 같은 키로 다른 제목을 보내면 서버가 409로 거절한다. 우선순위는 만들기에 실을 수 없다(400) — 만든 뒤 고친다.
 */
export async function createProjectWorkItem(workspaceId: string, input: { title: string; projectId: string; clientRequestId: string; milestoneId?: string | null }) {
  const body = JSON.stringify({
    title: input.title, projectId: input.projectId, clientRequestId: input.clientRequestId,
    // 덩어리를 모르는 옛 서버는 그 칸을 400으로 거절한다. 고른 때만 싣는다.
    ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
  });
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

/** 내 코딩 도구가 이 업무에 남긴 줄. 기록의 첫 쪽에만 실려 와서 기록은 한 줄만 받는다. */
export async function listWorkToolLines(workspaceId: string, number: number): Promise<WorkToolLine[]> {
  return workToolLinesFromWire((await authedRequest(`${item(workspaceId, number)}/events${page(null, 1)}`)).json<unknown>());
}

/** 내 도구가 남긴 한 줄을 지운다. 되돌릴 수 없다. 이미 없는 줄과 남의 줄은 같은 404다. 보관한 프로젝트와 닫힌 업무에서도 된다. */
export async function removeWorkToolLine(workspaceId: string, number: number, lineId: string): Promise<void> {
  await authedRequest(`${item(workspaceId, number)}/tool-reports/${encodeURIComponent(lineId)}`, { method: "DELETE" });
}

/** `postWorkItemNote`가 보내기 전에 거른 말(비었거나 200자를 넘음). 서버까지 가지 않는다. */
export class WorkItemNoteRejected extends Error {
  constructor(readonly reason: "empty" | "tooLong") {
    super(`work item note ${reason}`);
    this.name = "WorkItemNoteRejected";
  }
}

/** 사람의 말(`prompt`, 출처는 서버가 `human`으로 정한다). 계획 「고치기」의 말도 이 길이다. 상한은 `checkWorkItemNote`. */
export async function postWorkItemNote(workspaceId: string, number: number, body: string): Promise<void> {
  const checked = checkWorkItemNote(body);
  if (!checked.ok) throw new WorkItemNoteRejected(checked.reason);
  const init = { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ kind: "prompt", body: checked.body }) };
  await authedRequest(`${item(workspaceId, number)}/events`, init);
}

/**
 * 고치기(#7264 `updateWorkItem`) — 네 칸과, 프로젝트 업무의 우선순위(「없음」은 null로 비운다) · 덩어리. 넘기지 않은 칸은 보내지 않고, `null`은 설명 · 기한을 비운다.
 * 닫기 · 담당 바꾸기는 이 길이 아니다. 칸이 하나도 없으면 서버가 400이라 보내지 않는다.
 */
export interface WorkItemEdit { title?: string; description?: string | null; openStatus?: "planned" | "inProgress"; dueDate?: string | null; priority?: WorkPriority; milestoneId?: string | null }

export async function updateWorkItem(workspaceId: string, number: number, edit: WorkItemEdit): Promise<WorkItem | null> {
  const body: Record<string, unknown> = {};
  if (edit.title !== undefined) body.title = edit.title;
  if (edit.description !== undefined) body.description = edit.description;
  if (edit.openStatus !== undefined) body.openStatus = edit.openStatus === "inProgress" ? "in_progress" : "planned";
  if (edit.dueDate !== undefined) body.dueDate = edit.dueDate;
  if (edit.priority !== undefined) body.priority = edit.priority === "none" ? null : edit.priority;
  if (edit.milestoneId !== undefined) body.milestoneId = edit.milestoneId;
  if (Object.keys(body).length === 0) throw new Error("updateWorkItem needs at least one field");
  const init = { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify(body) };
  return itemResponse(await authedRequest(item(workspaceId, number), init));
}

// --- 함께(#7263) ---------------------------------------------------------------------------

export async function listWorkItemParticipants(workspaceId: string, number: number): Promise<WorkItemParticipantRow[]> {
  const res = await authedRequest(`${item(workspaceId, number)}/participants`);
  return workItemParticipantsFromWire(res.json<unknown>());
}

/**
 * 사람 · 에이전트를 함께 더한다. `created: false` = 이미 함께라 서버가 아무것도 쓰지 않음.
 * `runId`는 에이전트를 부른 run(부를 수 없으면 null). 모르는 모양의 참여자 줄이면 모양 오류.
 */
export async function addWorkItemParticipant(
  workspaceId: string, number: number, memberId: string
): Promise<{ participant: WorkItemParticipantRow; created: boolean; runId: string | null }> {
  const init = { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ memberId }) };
  const res = record((await authedRequest(`${item(workspaceId, number)}/participants`, init)).json<unknown>());
  const participant = workItemParticipantFromWire(res?.participant);
  const created = bool(res, "created");
  if (participant === null || created === undefined) throw new WireShapeError();
  return { participant, created, runId: str(res, "runId") ?? null };
}

export async function removeWorkItemParticipant(workspaceId: string, number: number, memberId: string): Promise<void> {
  await authedRequest(`${item(workspaceId, number)}/participants/${encodeURIComponent(memberId)}`, { method: "DELETE" });
}

// --- 링크(#7265) — 서버 DTO 이름 그대로(openapi에는 아직 없다) ----------------------------------

export async function listWorkItemLinks(workspaceId: string, number: number) {
  const res = await authedRequest(`${item(workspaceId, number)}/links`);
  return workItemLinksFromWire(res.json<unknown>());
}

function linkResponse(res: { json<T>(): T }): WorkItemLink {
  const link = workItemLinkFromWire(record(res.json<unknown>())?.link);
  if (link === null) throw new WireShapeError();
  return link;
}

/** 사람이 링크를 붙인다. 사람은 상태를 보내지 않는다(서버가 400) — 상태는 서명된 수신 · 에이전트 몫. */
export async function attachWorkItemLink(workspaceId: string, number: number, url: string): Promise<WorkItemLink> {
  const init = { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ url }) };
  return linkResponse(await authedRequest(`${item(workspaceId, number)}/links`, init));
}

/** 에이전트가 붙인 링크를 사람이 확인한다(한 번 정하면 바뀌지 않는다). */
export async function confirmWorkItemLink(workspaceId: string, number: number, linkId: string): Promise<WorkItemLink> {
  return linkResponse(await authedRequest(`${item(workspaceId, number)}/links/${encodeURIComponent(linkId)}/confirm`, { method: "POST" }));
}

export async function detachWorkItemLink(workspaceId: string, number: number, linkId: string): Promise<void> {
  await authedRequest(`${item(workspaceId, number)}/links/${encodeURIComponent(linkId)}`, { method: "DELETE" });
}
