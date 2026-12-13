import type { MessageKey } from "../../i18n/generated/messages";
import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";

// =============================================================================
// 업무 원장 코어 모형 (#7262, ADR-0222 D2 · D3 · 증보 2026-12-14 H1 ~ H10).
// 화면 낱말은 사전 열쇠(`workItems.*`)로만 내준다 — 이 파일에는 화면 문구가 없다.
// =============================================================================

/** 서버 몫(W9-A1 ~ A4)이 착륙하기 전이라 화면 칸은 이 표시가 켜질 때만 입구를 세운다. */
export const WORK_ITEMS_LEDGER_ENABLED = false;

export type WorkItemStatus = "planned" | "inProgress" | "done" | "cancelled";
export type WorkItemOrigin = "server" | "agent" | "human" | "external";
export type WorkItemEventKind = "prompt" | "thought" | "action" | "elicitation" | "response" | "error";
export interface WorkItemDots { inProgress: boolean; approvalRequested: boolean }
export interface WorkItemParticipant { memberId: string; kind: "human" | "agent" }

export interface WorkItem {
  id: string;
  number: number;
  title: string;
  homeChannelId: string;
  status: WorkItemStatus;
  /** H3: 담당은 비어 있을 수 있다(사람 한 명 또는 없음). */
  assigneeMemberId: string | null;
  doerMemberId: string | null;
  requestedByMemberId: string;
  onBehalfOfMemberId: string;
  createdAtMs: number;
  closedAtMs: number | null;
  pendingHandoff: boolean;
  /** H2 · H6: 서버가 아직 싣지 않는다(W9-A2 · A4) — 그 전에는 비어 있다. */
  participants: WorkItemParticipant[];
  dots: WorkItemDots;
}

const EVENT_KINDS: readonly WorkItemEventKind[] = ["prompt", "thought", "action", "elicitation", "response", "error"];
const ORIGINS: readonly WorkItemOrigin[] = ["server", "agent", "human", "external"];

/** 닫힌 목록 밖의 출처는 null — 그리는 쪽은 약한 쪽(「에이전트 보고」)으로 그린다(D3). */
export function parseOrigin(value: unknown): WorkItemOrigin | null {
  return ORIGINS.find((o) => o === value) ?? null;
}

/** H6 점: 서버가 이 사람에게 정해 준 한 값(`activity`). 승인 요청이 진행 중을 이긴다 — 둘이 함께 켜지지 않는다. */
function dotsFromWire(activity: string | undefined): WorkItemDots {
  return { inProgress: activity === "working", approvalRequested: activity === "approval" };
}

function statusFromWire(state: string | undefined): WorkItemStatus | null {
  // H5: 예정 · 진행 중은 `open` 안의 하위 값(H10)이고 그 칸은 아직 없다 — 열림은 예정으로 읽는다.
  if (state === "open") return "planned";
  if (state === "done") return "done";
  if (state === "cancelled") return "cancelled";
  return null;
}

/** 한 줄. 모르는 상태 · 필수 칸이 빠진 줄은 null(그 줄만 버린다). */
export function workItemFromWire(value: unknown): WorkItem | null {
  const status = statusFromWire(str(value, "state"));
  const id = str(value, "id");
  const number = num(value, "number");
  const title = str(value, "title");
  const homeChannelId = str(value, "homeChannelId");
  const requestedByMemberId = str(value, "requestedByMemberId");
  const onBehalfOfMemberId = str(value, "onBehalfOfMemberId");
  const createdAtMs = num(value, "createdAtMs");
  if (status === null || id === undefined || number === undefined || title === undefined
    || homeChannelId === undefined || requestedByMemberId === undefined
    || onBehalfOfMemberId === undefined || createdAtMs === undefined) return null;
  return {
    id, number, title, homeChannelId, status,
    assigneeMemberId: str(value, "assigneeMemberId") ?? null,
    doerMemberId: str(value, "doerMemberId") ?? null,
    requestedByMemberId, onBehalfOfMemberId, createdAtMs,
    closedAtMs: num(value, "closedAtMs") ?? null,
    pendingHandoff: record(record(value)?.pendingHandoff) !== null,
    participants: [],
    dots: dotsFromWire(str(value, "activity")),
  };
}

/** 목록 응답. 배열이 아니면 모양 오류, 읽지 못한 줄은 그 줄만 빠진다. */
export function workItemListFromWire(value: unknown): { items: WorkItem[]; nextCursor: string | null; doneCount: number | null } {
  const rows = arrayField(value, "workItems");
  if (rows === null) throw new WireShapeError();
  const items = rows.map(workItemFromWire).filter((item): item is WorkItem => item !== null);
  // 완료 수는 남의 담당으로 거른 팀 보기에서 빠진다(H8) — 없으면 null(수를 그리지 않는다).
  return { items, nextCursor: str(value, "nextCursor") ?? null, doneCount: num(record(value)?.counts, "done") ?? null };
}

export interface WorkItemEvent {
  /** 원장 둘 가운데 어디서 온 줄인가. `seq` · `supersedesSeq`는 업무 원장 줄에만 있다. */
  source: "work_item" | "agent_run" | null;
  seq: number | null;
  supersedesSeq: number | null;
  runEventKind: string | null;
  refApprovalId: string | null;
  kind: WorkItemEventKind;
  origin: WorkItemOrigin | null;
  resultOrigin: WorkItemOrigin | null;
  isIntermediate: boolean;
  actorMemberId: string | null;
  runId: string | null;
  body: string | null;
  createdAtMs: number;
}

/** 진행 기록 한 쪽. 모르는 종류는 그 줄만 버리고, 출처가 없거나 모르면 줄은 남긴다. */
export function workItemEventsFromWire(value: unknown): { events: WorkItemEvent[]; nextCursor: string | null } {
  const rows = arrayField(value, "events");
  if (rows === null) throw new WireShapeError();
  const events: WorkItemEvent[] = [];
  for (const row of rows) {
    const kind = EVENT_KINDS.find((k) => k === str(row, "kind"));
    const createdAtMs = num(row, "createdAtMs");
    if (kind === undefined || createdAtMs === undefined) continue;
    const source = str(row, "source");
    events.push({
      source: source === "work_item" || source === "agent_run" ? source : null,
      seq: num(row, "seq") ?? null,
      supersedesSeq: num(row, "supersedesSeq") ?? null,
      runEventKind: str(row, "runEventKind") ?? null,
      refApprovalId: str(row, "refApprovalId") ?? null,
      kind, createdAtMs,
      origin: parseOrigin(str(row, "origin")),
      resultOrigin: parseOrigin(str(row, "resultOrigin")),
      // 중간 과정 칸이 없으면 늘 보이는 쪽으로 둔다(접어서 숨기지 않는다).
      isIntermediate: bool(row, "isIntermediate") ?? false,
      actorMemberId: str(row, "actorMemberId") ?? null,
      runId: str(row, "runId") ?? null,
      body: str(row, "body") ?? null,
    });
  }
  // 다음 쪽이 앞 쪽보다 이른 줄을 실을 수 있어(#6446) 합칠 때 시각으로 다시 줄 세운다.
  events.sort((a, b) => a.createdAtMs - b.createdAtMs);
  return { events, nextCursor: str(value, "nextCursor") ?? null };
}

/** D3 꼬리표. 서버 · 사람 값은 표시 없음, GitHub은 「GitHub 기준」, 그 밖(없음 · 모름 포함)은 「에이전트 보고」. */
export function originTagKey(origin: WorkItemOrigin | null | undefined): MessageKey | null {
  if (origin === "server" || origin === "human") return null;
  if (origin === "external") return "workItems.origin.github";
  return "workItems.origin.agentReport";
}

/** 링크 꼬리표: 에이전트가 붙인 링크는 사람이 확인하기 전까지 상태 출처와 무관하게 그 꼬리표다. */
export function linkTagKey(link: { attachedByAgent: boolean; confirmed: boolean; statusOrigin: WorkItemOrigin | null }): MessageKey | null {
  if (link.attachedByAgent && !link.confirmed) return "workItems.origin.agentLink";
  return originTagKey(link.statusOrigin);
}

export const WORK_ITEM_STATUS_KEY: Record<WorkItemStatus, MessageKey> = {
  planned: "workItems.group.planned",
  inProgress: "workItems.group.inProgress",
  done: "workItems.group.done",
  cancelled: "workItems.state.cancelled",
};

/** 점 둘의 낭독 이름. 켜진 점만, 진행 중 → 승인 요청 순서로. */
export function dotLabelKeys(dots: WorkItemDots): MessageKey[] {
  const keys: MessageKey[] = [];
  if (dots.inProgress) keys.push("workItems.dot.inProgress");
  if (dots.approvalRequested) keys.push("workItems.dot.approvalRequested");
  return keys;
}

export const WORK_ITEM_ICON_LABEL = {
  search: "workItems.icon.search",
  filter: "workItems.icon.filter",
  activityView: "workItems.icon.activityView",
  close: "workItems.icon.close",
} as const satisfies Record<string, MessageKey>;

export type StatusGroup = "planned" | "inProgress" | "done";
/** 기본 묶기: 예정 · 진행 중 · 완료(취소는 완료 안, 완료는 접힘). 큰 번호가 위. */
export function groupByStatus(items: readonly WorkItem[]): { group: StatusGroup; collapsed: boolean; items: WorkItem[] }[] {
  const pick = (want: (s: WorkItemStatus) => boolean) =>
    items.filter((i) => want(i.status)).sort((a, b) => b.number - a.number);
  return [
    { group: "planned", collapsed: false, items: pick((s) => s === "planned") },
    { group: "inProgress", collapsed: false, items: pick((s) => s === "inProgress") },
    { group: "done", collapsed: true, items: pick((s) => s === "done" || s === "cancelled") },
  ];
}
