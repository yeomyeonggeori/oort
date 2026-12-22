import { authedRequest } from "../../lib/api";
import { record, str } from "../../lib/wire";
import { listWorkItems, workItemQueryKeys } from "../workItems/api";
import type { WorkItem } from "../workItems/model";
import { projectDetailFromWire, projectsPageFromWire, type Project, type ProjectDetail } from "./model";

// =============================================================================
// 프로젝트 읽기 (#8202, ADR-0236 · 서버 #8123 · #8191).
//
//   GET /v1/workspaces/{ws}/projects?state=active&cursor=&limit=   내가 든 프로젝트(커서)
//   GET …/projects/{id}                                            사람 · 단계 · 덩어리까지
//   GET …/work-items?project={id}                                  그 프로젝트의 열린 업무(커서)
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
  ones: (ws: string) => ["projects", ws, "one"] as const,
  one: (ws: string, id: string) => ["projects", ws, "one", id.toLowerCase()] as const,
  works: (ws: string) => [...workItemQueryKeys.lists(ws), "project"] as const,
  work: (ws: string, id: string) => [...workItemQueryKeys.lists(ws), "project", id.toLowerCase()] as const,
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

/** 내가 든 프로젝트 전부(보관한 것은 빠진다). */
export function listProjects(workspaceId: string): Promise<Project[]> {
  return everyPage(async (cursor) => {
    const q = new URLSearchParams({ state: "active", limit: String(PAGE) });
    if (cursor) q.set("cursor", cursor);
    const page = projectsPageFromWire((await authedRequest(`${projects(workspaceId)}?${q.toString()}`)).json<unknown>());
    return { rows: page.projects, nextCursor: page.nextCursor };
  });
}

export async function getProject(workspaceId: string, id: string): Promise<ProjectDetail> {
  return projectDetailFromWire((await authedRequest(`${projects(workspaceId)}/${encodeURIComponent(id)}`)).json<unknown>());
}

/** 한 프로젝트의 열린 업무 전부(제안도 실려 온다). 수를 세는 자리라 끝까지 읽은 뒤에만 답한다. */
export function listProjectWork(workspaceId: string, projectId: string): Promise<WorkItem[]> {
  return everyPage(async (cursor) => {
    const page = await listWorkItems(workspaceId, { view: "team", project: projectId, cursor, limit: PAGE });
    return { rows: page.items, nextCursor: page.nextCursor };
  });
}

/**
 * 내 개인 채널로 온 `work_item.changed` → 다시 읽을 프로젝트의 ID. 다른 프레임이면 null.
 * 이 프레임에는 시각(`ts`)이 없다(ADR-0236 D10): 시각을 요구하면 모든 변화를 버리게 된다.
 */
export function projectOfWorkFrame(frame: unknown): string | null {
  if (str(frame, "type") !== "work_item.changed") return null;
  return str(record(frame)?.payload, "project_id") || null;
}
