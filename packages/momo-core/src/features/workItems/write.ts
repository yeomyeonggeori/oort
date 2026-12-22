import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, authedRequest, uuidEq, type MembershipRole, type RosterMember } from "../../lib/api";
import { arrayField, bool, num, record, str } from "../../lib/wire";
import { isChannelMember } from "../channels/memberAdd";
import { workItemFromWire, type WorkItem } from "./model";

// =============================================================================
// 업무 쓰기 (#7272, ADR-0222 증보 F1 · H2 · H3 · H5 · H7, ADR-0229 R60 · R61 · R71 · R98).
//
// 화면이 고를 수 있는 것과 고를 수 없는 것을 서버 규칙 그대로 비춘다 — 판정의 정본은 서버이고(403 · 409),
// 이 파일은 「누를 수 없는 줄을 흐리게」 하는 데만 쓴다. 모르는 역할 · 역할이 없는 명부 줄은 닫힌 쪽이다.
// 고치기(PATCH)는 #7264 계약이 엔진에 착륙하기 전이라, 함께 더하기는 서버 길(W9-A2)이 없어 표시 뒤에 둔다.
// =============================================================================

/** 고치기 길(`PATCH …/work-items/{n}`, #7264)이 엔진에 착륙하면 켠다 — 그 전에는 설명 · 기한 · 예정 ↔ 진행 중이 서지 않는다. */
export const WORK_ITEM_EDIT_ENABLED = false;
/** 함께 더하기 서버 길(W9-A2)이 착륙하면 켠다 — 그 전에는 「함께」 더하기가 화면에 서지 않는다. */
export const WORK_ITEM_PARTICIPANTS_ENABLED = false;

const JSON_HEADERS = { "Content-Type": "application/json" };
const base = (ws: string) => `/v1/workspaces/${encodeURIComponent(ws)}`;

export interface WorkItemPatch {
  openStatus?: "planned" | "in_progress";
  description?: string | null;
  dueDate?: string | null;
}

/** 고치기(#7264 `UpdateWorkItemRequest`): 네 칸만, null은 설명 · 기한을 비운다. 닫기 · 담당은 이 길이 아니다. */
export async function updateWorkItem(workspaceId: string, number: number, patch: WorkItemPatch): Promise<WorkItem | null> {
  const init = { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify(patch) };
  const res = await authedRequest(`${base(workspaceId)}/work-items/${encodeURIComponent(String(number))}`, init);
  return workItemFromWire(record(res.json<unknown>())?.workItem);
}

/** 인계 대기 한 줄(F1). `canReassign`은 서버가 이 사람에게 정한 값(R61 · R71) — 화면은 채널 관리자를 알 수 없다. */
export interface WorkItemHandoff { workItemNumber: number; canReassign: boolean }

export async function listWorkItemHandoffs(workspaceId: string, channelId: string): Promise<WorkItemHandoff[]> {
  const q = new URLSearchParams({ channelId });
  const res = await authedRequest(`${base(workspaceId)}/work-item-handoffs?${q.toString()}`);
  const rows = arrayField(res.json<unknown>(), "handoffs") ?? [];
  return rows.flatMap((row) => {
    const n = num(row, "workItemNumber");
    if (n === undefined || str(row, "status") !== "pending") return [];
    return [{ workItemNumber: n, canReassign: bool(row, "canReassign") === true }];
  });
}

const PERSON_ROLES: readonly MembershipRole[] = ["owner", "admin", "member"];
const isPerson = (role: MembershipRole | undefined) => role !== undefined && PERSON_ROLES.includes(role);
const isAdmin = (role: MembershipRole | undefined) => role === "owner" || role === "admin";

export interface WorkItemRights {
  /** 예정 ↔ 진행 중(H5 · R98): 볼 수 있는 게스트 아닌 사람 누구나. */
  move: boolean;
  /** 완료(F1.1 · R61): 현재 담당 또는 공간 관리자. */
  close: boolean;
  /** 취소: 완료와 같고, 담당이 비어 있는 동안에는 등록한 사람도(H3). */
  cancel: boolean;
  /** 담당 바꾸기(R61). 인계 대기의 채널 관리자(R71)는 서버의 `canReassign`으로 더한다. */
  assign: boolean;
}

/** 닫힌 업무는 아무것도 고를 수 없다(되열기 없음). */
export function workItemRights(item: WorkItem, viewerId: string, role: MembershipRole | undefined, handoff?: WorkItemHandoff): WorkItemRights {
  if (item.status === "done" || item.status === "cancelled" || !isPerson(role)) {
    return { move: false, close: false, cancel: false, assign: false };
  }
  const mine = item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, viewerId);
  const close = mine || isAdmin(role);
  // 모형은 아직 `createdByMemberId`를 읽지 않는다 — 앱에서 만든 업무는 요청한 사람 = 등록한 사람이다(서버가 호출자로 채움).
  const registrar = item.assigneeMemberId === null && uuidEq(item.requestedByMemberId, viewerId);
  return { move: true, close, cancel: close || registrar, assign: close || handoff?.canReassign === true };
}

/** 내 역할: 명부의 내 줄. 없으면 undefined(닫힌 쪽). */
export function viewerRole(roster: readonly RosterMember[], viewerId: string): MembershipRole | undefined {
  return roster.find((m) => uuidEq(m.id, viewerId))?.role;
}

/** 쓰기 실패를 화면 한 줄로(서버가 거절한 이유): 403 권한 없음 · 409 이미 닫힘 · 그 밖은 대신 쓸 말. */
export function writeFailureKey(error: unknown, fallback: PlainMessageKey): PlainMessageKey {
  if (error instanceof ApiError && error.status === 403) return "workItems.write.forbidden";
  if (error instanceof ApiError && error.status === 409) return "workItems.write.closed";
  return fallback;
}

/** 채널 없는 업무(#8084)는 아무도 들지 않는다 — 공간 전체로 넓히지 않는다. */
const inHome = (m: RosterMember, channelId: string | null) => channelId !== null && m.status === "active" && isChannelMember(m, channelId);
const byName = (a: RosterMember, b: RosterMember) => a.displayName.localeCompare(b.displayName, "ko");

/** 담당 후보(F1.1): 집 채널의 활성 · 게스트 아닌 사람만. 에이전트 · 게스트 · 채널 밖 · 정지 · 역할 모름은 빠진다. */
export function assigneeCandidates(roster: readonly RosterMember[], homeChannelId: string | null): RosterMember[] {
  return roster.filter((m) => m.kind === "human" && isPerson(m.role) && inHome(m, homeChannelId)).sort(byName);
}

/**
 * 함께 후보(H2): 집 채널의 사람(게스트 아님)과, 내가 그 채널에서 부를 수 있는 에이전트. 주인 전용인 남의 에이전트는 빠진다
 * (대화에서 부를 때와 같은 답 — 최종 판정은 서버).
 */
export function participantCandidates(roster: readonly RosterMember[], homeChannelId: string | null, viewerId: string, existing: readonly string[]) {
  const fresh = (m: RosterMember) => inHome(m, homeChannelId) && !existing.some((id) => uuidEq(id, m.id));
  const people = roster.filter((m) => m.kind === "human" && isPerson(m.role) && fresh(m)).sort(byName);
  const agents = roster
    .filter((m) => m.kind === "agent" && fresh(m) && !(m.callableBy === "owner_only" && !uuidEq(m.ownerHumanId ?? "", viewerId)))
    .sort(byName);
  return { people, agents };
}
