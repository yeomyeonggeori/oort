import { uuidEq, type SharedWorkSession } from "../../lib/api";
import { isAwaitingApproval, isRunItem } from "../workbench/teamBoard";
import type { WorkItemDoer, WorkItemDotFilter, WorkItemListFilter } from "./api";

// =============================================================================
// 업무 목록의 거르기 주소 값(#7292, 시안 W4 · 증보 H9)과 옛 「작업」 주소 옮기기.
//
// 거르기 넷은 주소에 남는다(`?doer=agent&channel=<id>` — 링크로 건네도 그대로. 상세에서 돌아올 때 주소를 지키는지는 상세 칸 몫). 주소는 누구나
// 고칠 수 있으므로 닫힌 값만 읽는다: 하는 쪽 `person|agent`, 점 `working|approval`, 채널은 내가 든 채널의 ID,
// 담당은 팀 보기에서 명부의 활성 사람 ID만. 모르는 값은 버린다 — 서버에 보내지 않는다(서버는 모르는 값에 400).
// =============================================================================

export type WorkItemDoerValue = WorkItemDoer;
/** 화면이 고르게 하는 점 값(시안 W4: 진행 중 · 승인 요청). 서버의 `none`은 고르지 않는다. */
export type WorkItemDotValue = Exclude<WorkItemDotFilter, "none">;
export interface WorkItemFilterState {
  assignee: string | null;
  channel: string | null;
  doer: WorkItemDoerValue | null;
  dot: WorkItemDotValue | null;
}
export type WorkItemFilterKey = keyof WorkItemFilterState;

export const NO_WORK_ITEM_FILTER: WorkItemFilterState = { assignee: null, channel: null, doer: null, dot: null };
/** 주소 열쇠 = 서버 거르기 이름. 옛 주소 열쇠(`view` · `who`)와 겹치지 않는다. */
export const WORK_ITEM_FILTER_KEYS: readonly WorkItemFilterKey[] = ["assignee", "doer", "channel", "dot"];
export const WORK_ITEM_DOER_VALUES: readonly WorkItemDoerValue[] = ["person", "agent"];
export const WORK_ITEM_DOT_VALUES: readonly WorkItemDotValue[] = ["working", "approval"];

function pick<T extends string>(allowed: readonly T[], value: string | null): T | null {
  return allowed.find((v) => v === value) ?? null;
}
function known(ids: readonly string[], value: string | null): string | null {
  return value === null ? null : ids.find((id) => uuidEq(id, value)) ?? null;
}

/**
 * 주소 → 거르기. 채널 · 담당은 아는 ID일 때만 그 ID(명부 · 채널 목록의 글자 그대로)로 읽는다.
 * 담당은 팀 보기에서만 읽는다(내 작업에 담당을 실으면 서버가 400).
 */
export function readWorkItemFilters(
  params: URLSearchParams,
  ctx: { team: boolean; channelIds: readonly string[]; personIds: readonly string[] }
): WorkItemFilterState {
  return {
    assignee: ctx.team ? known(ctx.personIds, params.get("assignee")) : null,
    channel: known(ctx.channelIds, params.get("channel")),
    doer: pick(WORK_ITEM_DOER_VALUES, params.get("doer")),
    dot: pick(WORK_ITEM_DOT_VALUES, params.get("dot")),
  };
}

export function workItemFilterActive(f: WorkItemFilterState): boolean {
  return WORK_ITEM_FILTER_KEYS.some((k) => f[k] !== null);
}

/** 거르기 → 서버 질의 칸. 빈 칸은 싣지 않는다. */
export function workItemFilterQuery(f: WorkItemFilterState): WorkItemListFilter {
  return {
    ...(f.assignee !== null ? { assignee: f.assignee } : {}),
    ...(f.channel !== null ? { channel: f.channel } : {}),
    ...(f.doer !== null ? { doer: f.doer } : {}),
    ...(f.dot !== null ? { dot: f.dot } : {}),
  };
}

/**
 * 완료 묶음을 읽을 수 있는가(H8): 남을 담당으로 거른 팀 보기는 완료 수를 내지 않고 `group=done`이 400이다.
 * 담당 거르기가 없거나 나일 때만 읽는다.
 */
export function workItemDoneReadable(f: WorkItemFilterState, meId: string): boolean {
  return f.assignee === null || uuidEq(f.assignee, meId);
}

/**
 * 「업무 없는 작업」의 줄(= 지금 「작업」 화면이 읽는 run · 세션 줄)이 업무 목록의 거르기를 지나는가(#7292 M-1).
 * 서버가 이 줄에 업무 번호 · 「붙지 않음」 거르기를 아직 싣지 않아 화면이 짐작해 거른다 — 닫힌 사실만 쓴다:
 *  - 하는 쪽: run(호스팅 에이전트)은 에이전트, 세션(내 맥 하네스)은 사람.
 *  - 채널: 줄의 집 채널. 점: 승인 대기 run은 승인 요청, 돌고 있는 줄은 진행 중.
 *  - 담당: run · 세션에는 업무 담당이 없다 — 담당으로 거르면 이 줄은 서지 않는다.
 */
export function workJobMatchesFilters(item: SharedWorkSession, f: WorkItemFilterState): boolean {
  if (f.assignee !== null) return false;
  if (f.channel !== null && !uuidEq(item.homeChannel.id, f.channel)) return false;
  if (f.doer !== null && (f.doer === "agent") !== isRunItem(item)) return false;
  if (f.dot === "approval" && !isAwaitingApproval(item)) return false;
  if (f.dot === "working" && item.state !== "running") return false;
  return true;
}

/**
 * 세션 카드 서랍(`?card=`)을 닫은 뒤의 주소. 업무 원장이 켜져 있으면 옛 주소 열쇠(`view` · `who`)를 업무 목록의 탭으로 옮겨
 * `?view=team`이 남지 않게 한다(#7292 M-3). 꺼져 있으면 `card`만 지운다(옛 화면 그대로).
 */
export function searchAfterCardClose(current: URLSearchParams, ledgerEnabled: boolean): URLSearchParams {
  const next = new URLSearchParams(current);
  next.delete("card");
  if (!ledgerEnabled) return next;
  const moved = legacyWorkItemsSearch(next.toString());
  return moved === null ? next : new URLSearchParams(moved);
}

/**
 * 옛 「작업」 주소(`?view=team|mine` · `?who=team|mine`) → 새 업무 목록 주소의 검색 글. 옛 주소가 아니면 null.
 * 옛 판정 순서 그대로(`who`가 먼저, 그다음 `view=team`)이고 팀이면 `tab=team`, 아니면 「내 작업」이다.
 * `view` · `who`만 지우고 다른 칸은 남긴다.
 */
export function legacyWorkItemsSearch(search: string): string | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  if (!params.has("view") && !params.has("who")) return null;
  const who = params.get("who");
  const team = who === "team" || (who !== "mine" && params.get("view") === "team");
  params.delete("view");
  params.delete("who");
  params.delete("tab");
  if (team) params.set("tab", "team");
  const s = params.toString();
  return s ? `?${s}` : "";
}
