import { originTagKey, type WorkItemEvent } from "@momo/core/features/workItems/model";
import type { MessageKey } from "@momo/core/i18n/generated/messages";

// 업무 상세 ② 활동 한 줄기의 판정(#7269, ADR-0222 D3 · D4). 화면 낱말은 사전 열쇠로만 내준다.

/** 허락 · 계획 초안 카드는 서버 길(함께 · 담당 없음 · 계획 단계 칸)이 착륙한 뒤에 켠다. */
export const WORK_ITEM_PLAN_CARDS_ENABLED = false;

/**
 * 서버 커서가 준 쪽을 잇는다. 겹침 · 빠짐은 서버 커서 몫이라 줄을 거르지 않는다. 다음 쪽이 앞 쪽보다 이른 줄을 실을 수 있어(#6446)
 * 시각으로 다시 세우되, 같은 시각은 받은 순서를 지킨다(안정 정렬).
 */
export function joinEventPages(pages: readonly { events: readonly WorkItemEvent[] }[] | undefined): WorkItemEvent[] {
  return (pages ?? []).flatMap((p) => p.events).sort((a, b) => a.createdAtMs - b.createdAtMs);
}

/** 접히는 줄: 서버가 중간 과정이라 한 줄과 생각 줄(생각 글은 저장 · 표시하지 않는다, ADR-0200 증보 7-4). */
export function isIntermediateEvent(e: WorkItemEvent): boolean {
  return e.isIntermediate || e.kind === "thought";
}

/** 대화의 승인 카드로 그리는 줄. 질문 카드는 서버 몫(카드-1)이 선 뒤에 — 그 전에는 run 원장의 승인 요청만. */
export function approvalIdOf(e: WorkItemEvent): string | null {
  if (e.source !== "agent_run" || e.runEventKind !== "approval_requested") return null;
  return e.refApprovalId;
}

export type EventText =
  | { kind: "body"; body: string }
  | { kind: "took"; agentId: string }
  | { kind: "finished"; agentId: string; result: string }
  /** 글 없는 run 원장 줄(서버는 run 줄에 글을 싣지 않는다) — 작업 기록 칸과 같은 낱말로 그린다. 모르는 종류는 `unknown`. */
  | { kind: "run"; runKind: string };

/** 글 없이도 그릴 낱말이 있는 run 원장 종류(`ledgerRows`가 한 줄로 말하는 것). 도구 호출 · 활동은 다른 칸 몫이다. */
const RUN_LINE_KINDS: ReadonlySet<string> = new Set([
  "queued", "claimed", "started", "stage", "paused", "resumed", "approval_decided", "succeeded", "failed", "timed_out", "cancelled", "doorbell_rung",
]);

/**
 * 줄의 글. 생각 줄은 null(글을 싣지 않는다). 남기는 기록(중간 과정이 아닌 줄)은 글이 없어도 버리지 않는다 — 모르는 종류도 한 줄이다.
 * 그릴 낱말이 없는 중간 과정(도구 호출 · 활동)만 null이다.
 */
export function eventText(e: WorkItemEvent): EventText | null {
  if (e.kind === "thought") return null;
  if (e.body) {
    if (e.actorMemberId !== null && e.runEventKind === "succeeded") return { kind: "finished", agentId: e.actorMemberId, result: e.body };
    return { kind: "body", body: e.body };
  }
  if (e.actorMemberId !== null && e.runEventKind === "claimed") return { kind: "took", agentId: e.actorMemberId };
  if (e.runEventKind !== null && RUN_LINE_KINDS.has(e.runEventKind)) return { kind: "run", runKind: e.runEventKind };
  return isIntermediateEvent(e) ? null : { kind: "run", runKind: "unknown" };
}

/**
 * 꼬리표(D3): 서버 · 사람 값은 없음, GitHub은 「GitHub 기준」, 그 밖(없음 · 모름)은 「에이전트 보고」.
 * 끝난 작업 줄은 끝남 자체가 서버 사실이고 결과 글만 `resultOrigin`으로 단다.
 */
export function eventTagKey(e: WorkItemEvent): MessageKey | null {
  if (e.runEventKind === "succeeded") return e.body ? originTagKey(e.resultOrigin) : null;
  return originTagKey(e.origin);
}

export type ActivityLine =
  | { kind: "event"; key: string; event: WorkItemEvent; approvalId: string | null }
  | { kind: "fold"; key: string; events: WorkItemEvent[] };

/** 남기는 기록은 늘 보이고, 이어진 중간 과정은 한 접힘 줄로 묶는다. 열쇠는 쪽을 이어 붙여도 바뀌지 않는 첫 줄 자리다. */
export function activityLines(events: readonly WorkItemEvent[], showIntermediate: boolean): ActivityLine[] {
  const out: ActivityLine[] = [];
  let fold: { at: number; events: WorkItemEvent[] } | null = null;
  const flush = () => {
    if (fold !== null) out.push({ kind: "fold", key: `fold-${fold.at}`, events: fold.events });
    fold = null;
  };
  events.forEach((event, at) => {
    const approvalId = approvalIdOf(event);
    if (approvalId === null && eventText(event) === null) return;
    if (approvalId === null && !showIntermediate && isIntermediateEvent(event)) {
      fold ??= { at, events: [] };
      fold.events.push(event);
      return;
    }
    flush();
    out.push({ kind: "event", key: `e-${at}`, event, approvalId });
  });
  flush();
  return out;
}

/** 「활동 n」의 n: 그릴 수 있는 줄 수(접힌 줄 포함). */
export function activityCount(events: readonly WorkItemEvent[]): number {
  return events.filter((e) => approvalIdOf(e) !== null || eventText(e) !== null).length;
}

/**
 * 「중간 과정 보이기」는 이 업무에만 기억한다 — 이 창이 떠 있는 동안의 메모리 한 칸(브라우저 저장소 · 서버에 쓰지 않는다).
 * 다른 업무 · 다른 공간의 같은 번호는 따로다. 기본은 끔.
 */
const shownIntermediate = new Set<string>();
const showKey = (workspaceId: string, number: number) => `${workspaceId}:${number}`;
export function readShowIntermediate(workspaceId: string, number: number): boolean {
  return shownIntermediate.has(showKey(workspaceId, number));
}
export function rememberShowIntermediate(workspaceId: string, number: number, on: boolean): void {
  if (on) shownIntermediate.add(showKey(workspaceId, number));
  else shownIntermediate.delete(showKey(workspaceId, number));
}
