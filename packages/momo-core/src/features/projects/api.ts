import { ApiError, authedRequest, fetchInbox, isInboxAbsent, markInboxItemRead } from "../../lib/api";
import type { HostedSeatInboxRow, ServerWorkArrival, ServerWorkConfirmation, TeamMemoryAdminNotice } from "../inbox/serverInbox";
import type { ServerInboxSignalItem } from "../inbox/signalInbox";
import { num, record, str } from "../../lib/wire";
import { listWorkItems, workItemQueryKeys } from "../workItems/api";
import type { WorkItem } from "../workItems/model";
import {
  projectDetailFromWire, projectsPageFromWire,
  type Project, type ProjectDetail, type ProjectRole, type ProjectTemplate, type StageHandler,
} from "./model";

// =============================================================================
// 프로젝트 읽기와 고치기 (#8202, ADR-0236 · 서버 #8123 · #8191).
//
//   GET /v1/workspaces/{ws}/projects?state=active|archived&cursor=&limit=   내가 든 프로젝트(커서)
//   GET …/projects/{id}                                            사람 · 단계 · 덩어리까지
//   GET …/work-items?project={id}                                  그 프로젝트의 열린 업무(커서)
//   POST …/projects · PATCH …/{id} · POST …/{id}/members · PATCH · DELETE …/members/{m} · PATCH …/stages/{s} · POST · PATCH …/milestones
//
// 고치기는 이끄는 사람만 하고(스스로 나가기는 누구나), 답은 바뀐 프로젝트 전체다. **넣기의 404는 두 뜻이다**: 프로젝트를 못 보거나,
// 그 사람 · 에이전트를 넣을 수 없거나. 그래서 쓰기의 404로 권한을 잃었다고 보지 않고 프로젝트를 다시 읽어 가린다.
//
// 서버는 들지 않은 프로젝트와 없는 프로젝트를 같은 답으로 준다(하나 읽기 404, 업무 목록은 빈 목록). 그래서 「지금 볼 수 있는 것」의
// 정본은 프로젝트 목록 하나다: 목록에서 빠진 프로젝트는 받아 둔 것까지 걷는다. 기능을 켜지 않은 서버는 모든 길이 404다.
// =============================================================================

const PAGE = 100;
/** 커서가 돌거나 끝나지 않는 답에 묶이지 않는다. */
const MAX_PAGES = 50;

function projects(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`;
}

/** ID의 글자 크기가 달라도 같은 칸에 놓이도록 열쇠는 소문자다. 업무 목록은 `work-items … list` 밑이라 업무 프레임의 무효화가 함께 닿는다. */
export const projectQueryKeys = {
  all: (ws: string) => ["projects", ws] as const,
  list: (ws: string) => ["projects", ws, "list"] as const,
  /** 내 확인을 기다리는 업무와 나에게 온 업무(`WorkWaiting`). 정본은 인박스(`GET …/inbox`)이고, 단계를 움직이면 함께 다시 읽도록 이 밑에 둔다. */
  confirmations: (ws: string) => ["projects", ws, "confirmations"] as const,
  ones: (ws: string) => ["projects", ws, "one"] as const,
  one: (ws: string, id: string) => ["projects", ws, "one", id.toLowerCase()] as const,
  /** 「내 업무」. 업무 프레임과 고치기의 무효화가 함께 닿도록 업무 목록 밑이다. */
  mine: (ws: string) => [...workItemQueryKeys.lists(ws), "mine"] as const,
  works: (ws: string) => [...workItemQueryKeys.lists(ws), "project"] as const,
  work: (ws: string, id: string) => [...workItemQueryKeys.lists(ws), "project", id.toLowerCase()] as const,
  dones: (ws: string) => [...workItemQueryKeys.lists(ws), "project-done"] as const,
  done: (ws: string, id: string) => [...workItemQueryKeys.lists(ws), "project-done", id.toLowerCase()] as const,
  /** 업무 하나의 단계 줄 · 링크 · 내 도구가 남긴 줄. 프로젝트를 잃으면 함께 지우도록 끝은 늘 프로젝트 ID다. */
  items: (ws: string) => ["work-items", ws, "project-item"] as const,
  item: (ws: string, number: number) => ["work-items", ws, "project-item", number] as const,
  steps: (ws: string, number: number, id: string) => ["work-items", ws, "project-item", number, "steps", id.toLowerCase()] as const,
  links: (ws: string, number: number, id: string) => ["work-items", ws, "project-item", number, "links", id.toLowerCase()] as const,
  toolLines: (ws: string, number: number, id: string) => ["work-items", ws, "project-item", number, "tool-lines", id.toLowerCase()] as const,
};

async function everyPage<T>(read: (cursor: string | null) => Promise<{ rows: T[]; nextCursor: string | null }>): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const page = await read(cursor);
    rows.push(...page.rows);
    if (page.nextCursor === null || seen.has(page.nextCursor)) return rows;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return rows;
}

/**
 * 내가 든 프로젝트 전부. 보관한 것이 뒤에 선다. 둘을 다 받은 뒤에만 답한다: 한쪽만으로는 무엇이 빠졌는지 알 수 없다.
 * **차례로 읽는다**: 함께 읽으면 그 사이 보관된 프로젝트가 양쪽 모두에서 빠질 수 있고, 빠진 프로젝트는 화면에서 걷힌다.
 */
export async function listProjects(workspaceId: string): Promise<Project[]> {
  const active = await listProjectsIn(workspaceId, "active");
  const archived = await listProjectsIn(workspaceId, "archived");
  // 두 읽기 사이에 보관된 프로젝트는 양쪽에 있다. 보관한 쪽이 뒤의 사실이다(되돌리지 못한다).
  const done = new Set(archived.map((p) => p.id));
  return [...active.filter((p) => !done.has(p.id)), ...archived];
}

function listProjectsIn(workspaceId: string, state: "active" | "archived"): Promise<Project[]> {
  return everyPage(async (cursor) => {
    const q = new URLSearchParams({ state, limit: String(PAGE) });
    if (cursor) q.set("cursor", cursor);
    const page = projectsPageFromWire((await authedRequest(`${projects(workspaceId)}?${q.toString()}`)).json<unknown>());
    return { rows: page.projects, nextCursor: page.nextCursor };
  });
}

export async function getProject(workspaceId: string, id: string): Promise<ProjectDetail> {
  return projectDetailFromWire((await authedRequest(`${projects(workspaceId)}/${encodeURIComponent(id)}`)).json<unknown>());
}

async function write(path: string, method: "POST" | "PATCH", body: unknown): Promise<ProjectDetail> {
  const init = { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  return projectDetailFromWire((await authedRequest(path, init)).json<unknown>());
}
const one = (ws: string, id: string) => `${projects(ws)}/${encodeURIComponent(id)}`;

/** 만들기에는 요청 키가 없다: 답을 못 받고 다시 부르면 둘이 생길 수 있다. 부르는 쪽이 목록을 먼저 다시 읽는다. */
export function createProject(ws: string, input: { name: string; goal: string | null; template: ProjectTemplate; personal?: boolean }): Promise<ProjectDetail> {
  return write(projects(ws), "POST", { name: input.name, template: input.template, ...(input.personal ? { personal: true } : {}), ...(input.goal === null ? {} : { goal: input.goal }) });
}
export function updateProject(ws: string, id: string, change: { name?: string; goal?: string | null; maxActive?: number }): Promise<ProjectDetail> {
  const { maxActive, ...rest } = change;
  return write(one(ws, id), "PATCH", { ...rest, ...(maxActive === undefined ? {} : { maxActiveSteps: maxActive }) });
}
/** 되돌리는 길이 없다. */
export function archiveProject(ws: string, id: string): Promise<ProjectDetail> {
  return write(one(ws, id), "PATCH", { state: "archived" });
}
export function addProjectMember(ws: string, id: string, memberId: string): Promise<ProjectDetail> {
  return write(`${one(ws, id)}/members`, "POST", { memberId });
}
export function setProjectRole(ws: string, id: string, memberId: string, role: ProjectRole): Promise<ProjectDetail> {
  return write(`${one(ws, id)}/members/${encodeURIComponent(memberId)}`, "PATCH", { role });
}
/** 빼기와 스스로 나가기. 보관한 뒤에도 된다. */
export async function removeProjectMember(ws: string, id: string, memberId: string): Promise<void> {
  await authedRequest(`${one(ws, id)}/members/${encodeURIComponent(memberId)}`, { method: "DELETE" });
}
/** `person`의 담당(null)은 빼지 않고 null로 보낸다(없으면 서버가 400). */
export function setStageHandler(ws: string, id: string, stageId: string, handler: StageHandler): Promise<ProjectDetail> {
  return write(`${one(ws, id)}/stages/${encodeURIComponent(stageId)}`, "PATCH", { handler });
}
export function createMilestone(ws: string, id: string, input: { name: string; dueDate: string | null }): Promise<ProjectDetail> {
  return write(`${one(ws, id)}/milestones`, "POST", input);
}
/** `position`은 1부터다. */
export function updateMilestone(ws: string, id: string, milestoneId: string, change: { name?: string; dueDate?: string | null; position?: number }): Promise<ProjectDetail> {
  return write(`${one(ws, id)}/milestones/${encodeURIComponent(milestoneId)}`, "PATCH", change);
}

/** 한 프로젝트의 열린 업무 전부(제안도 실려 온다). 수를 세는 자리라 끝까지 읽은 뒤에만 답한다. */
export function listProjectWork(workspaceId: string, projectId: string): Promise<WorkItem[]> {
  return everyPage(async (cursor) => {
    const page = await listWorkItems(workspaceId, { view: "team", project: projectId, cursor, limit: PAGE });
    return { rows: page.items, nextCursor: page.nextCursor };
  });
}

/**
 * 「내 업무」(폰, 확정 시안 B): 내가 담당인 열린 업무와 내가 지금 확인할 차례인 업무 전부.
 *
 * 이 보기를 모르는 옛 서버는 400으로 답한다. 그때는 담당인 것만 읽는다. **첫 쪽에서만 물러난다**: 뒤쪽의 400은 커서가 틀린 것이고, 다른 보기로
 * 다시 읽으면 두 목록이 섞인다. 처음 고른 보기를 끝까지 든다.
 */
export function listMyWork(workspaceId: string): Promise<WorkItem[]> {
  let view: "mine_or_confirm" | "mine" = "mine_or_confirm";
  return everyPage(async (cursor) => {
    const read = () => listWorkItems(workspaceId, { view, cursor, limit: PAGE });
    let page;
    try {
      page = await read();
    } catch (error) {
      if (cursor !== null || !(error instanceof ApiError) || error.status !== 400) throw error;
      view = "mine";
      page = await read();
    }
    return { rows: page.items, nextCursor: page.nextCursor };
  });
}

/** 인박스의 「처리할 일」에 서는 업무. */
export interface WorkWaiting {
  seats?: HostedSeatInboxRow[];
  seatViewer?: string;
  /** 내 확인을 기다리는 업무, 오래 기다린 것부터. */
  confirmations: ServerWorkConfirmation[];
  /** 나에게 온 업무: 맡음과 되돌아옴이 새것부터, 그 뒤에 들어간 프로젝트. */
  arrivals: ServerWorkArrival[];
  /** 나에게 온 신호와 팀 기억 알림. 인박스를 열지 않아도 「나에게 필요한 일」의 수가 맞게 같은 응답에서 함께 꺼낸다(#8126). */
  signals?: ServerInboxSignalItem[];
  notices?: TeamMemoryAdminNotice[];
}

/** 첫 응답을 나눠 쓰고 추가 요청에 다음 쪽이 있을 때만 더 읽는다. 인박스가 없는 옛 서버와 프로젝트 기능이 꺼진 서버에서는 업무가 빈 목록이다. */
export async function listWorkWaiting(workspaceId: string, viewer?: string): Promise<WorkWaiting> {
  try {
    const page = await fetchInbox(workspaceId, { limit: 1 });
    // Seat requests have their own cursor. A normal inbox cursor skips them.
    const requests = await everyPage(async (cursor) => {
      const part = cursor === null ? page : await fetchInbox(workspaceId, { limit: 1, seatRequestsCursor: cursor });
      return { rows: part.hostedSeatRequestsPending ?? [], nextCursor: part.hostedSeatRequestsNextCursor ?? null };
    });
    const seats = new Map<string, HostedSeatInboxRow>();
    for (const row of requests) {
      if (row.requester.memberId.toLowerCase() !== viewer?.toLowerCase()) seats.set(row.seatRequestId.toLowerCase(), row);
    }
    return {
      ...(viewer ? { seatViewer: viewer, seats: [...seats.values()] } : {}),
      confirmations: page.workConfirmations ?? [],
      arrivals: page.workArrivals ?? [],
      signals: page.signalItems ?? [],
      notices: page.teamMemoryNotices ?? [],
    };
  } catch (error) {
    if (isInboxAbsent(error)) return { confirmations: [], arrivals: [] };
    throw error;
  }
}

/** 들어간 프로젝트를 열어 보았다. 인박스의 「읽음」 길에 프로젝트 ID를 보낸다. 이제 볼 수 없거나 보관했으면 404다: 부르는 쪽은 어느 쪽이든 다시 읽는다. */
export async function markProjectSeen(workspaceId: string, projectId: string): Promise<void> {
  await markInboxItemRead(workspaceId, projectId);
}

/** 끝난 업무(취소한 것은 뺀다). 덩어리의 진척을 세는 자리라 끝까지 읽은 뒤에만 답한다. */
export async function listProjectDone(workspaceId: string, projectId: string): Promise<WorkItem[]> {
  const rows = await everyPage(async (cursor) => {
    const page = await listWorkItems(workspaceId, { view: "team", group: "done", project: projectId, cursor, limit: PAGE });
    return { rows: page.items, nextCursor: page.nextCursor };
  });
  return rows.filter((i) => i.status === "done");
}

/**
 * 내 개인 채널로 온 `work_item.changed` → 다시 읽을 프로젝트의 ID. 다른 프레임이면 null.
 * 이 프레임에는 시각(`ts`)이 없다(ADR-0236 D10): 시각을 요구하면 모든 변화를 버리게 된다.
 */
export function projectOfWorkFrame(frame: unknown): string | null {
  if (str(frame, "type") !== "work_item.changed") return null;
  return str(record(frame)?.payload, "project_id") || null;
}
/** 그 프레임의 업무 번호. 단계 줄은 이 업무의 것만 다시 읽는다. */
export const numberOfWorkFrame = (frame: unknown): number | null => num(record(frame)?.payload, "work_item_number") ?? null;
