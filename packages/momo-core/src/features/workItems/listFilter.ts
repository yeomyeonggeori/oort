import { authedRequest } from "../../lib/api";
import type { WorkItemListQuery } from "./api";
import { workItemListFromWire } from "./model";

// =============================================================================
// 업무 목록 거르기(#7266 서버 계약, ADR-0222 증보 H9): 집 채널 · 하는 쪽(`person` | `agent` — 보는 사람이 볼 수 있는 run이
// 그 업무에 붙어 있으면 agent) · 점(`none` | `working` | `approval`). 보기 · 묶음은 `WorkItemListQuery`(api.ts)와 같다.
// 거르기는 서버가 가시성 안에서 하므로 쪽 크기 · 커서 · `counts`가 걸러진 줄을 세지 않는다. 커서는 같은 질의에만 쓴다.
// =============================================================================

export type WorkItemDoer = "person" | "agent";
export type WorkItemDotFilter = "none" | "working" | "approval";
export interface WorkItemListFilter { channel?: string | null; doer?: WorkItemDoer | null; dot?: WorkItemDotFilter | null }

/** 쿼리 문자열. 빈 값은 보내지 않는다(모르는 값 · 칸은 서버가 400). */
export function workItemListSearch(
  opts: WorkItemListQuery & WorkItemListFilter & { cursor?: string | null; limit?: number },
): string {
  const q = new URLSearchParams();
  if (opts.view) q.set("view", opts.view);
  if (opts.channel) q.set("channel", opts.channel);
  if (opts.doer) q.set("doer", opts.doer);
  if (opts.dot) q.set("dot", opts.dot);
  if (opts.group) q.set("group", opts.group);
  if (opts.cursor) q.set("cursor", opts.cursor);
  if (opts.limit !== undefined) q.set("limit", String(opts.limit));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export async function listWorkItemsFiltered(
  workspaceId: string,
  opts: WorkItemListQuery & WorkItemListFilter & { cursor?: string | null; limit?: number } = {},
) {
  const res = await authedRequest(`/v1/workspaces/${encodeURIComponent(workspaceId)}/work-items${workItemListSearch(opts)}`);
  return workItemListFromWire(res.json<unknown>());
}
