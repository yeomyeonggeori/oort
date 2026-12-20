import type { PlainMessageKey } from "@momo/core/i18n";
import type { ClaimCard } from "@momo/core/features/workItems/cards";
import type { WorkItemOrigin } from "@momo/core/features/workItems/model";
import { ApiError } from "@momo/core/lib/api";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { escapeIsClaimed } from "@/design/ui/escapeLayer";
import type { StatusChipTone } from "@/design/ui/status-chip";

// =============================================================================
// 업무 상세 ①(#7270, ADR-0222 D2 · D3 · 링크 계약 · F1 · 증보 H2 ~ H7, 시안 W7 · W10)의 순수 판정.
// 링크 · 관련 작업 · 설명 · 기한 · 허락 카드 · 시작점은 서버 몫(W9-A1 ~ A4)이 싣기 전까지 비어 있다 —
// 화면은 받은 것만 그리고 짐작하지 않는다.
// =============================================================================

export const WORK_ITEMS_LIST_PATH = "/work";
/** 목록으로 돌아갈 때 같은 줄을 가리키는 표시(목록이 `location.state`에서 읽는다). */
export const listReturnState = (n: number | null) => (n === null ? null : { workItemFocus: n });

/** 주소의 번호. 1 이상 정수 글자만 — 그 밖은 없는 번호와 같은 한 줄이다. */
export function parseWorkItemNumber(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** 볼 수 없는 번호와 없는 번호는 서버가 같은 404로 답한다 — 화면도 같은 한 줄 하나다. 그 밖의 실패는 다시 시도. */
export function isWorkItemNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

export type LinkStatus = "open" | "reviewWaiting" | "ciPassed" | "ciFailed" | "merged" | "closed" | "deployed";
export type DetailLink =
  | { kind: "signal"; id: string; title: string; channelName: string; atMs: number; path: string }
  | { kind: "pr"; id: string; number: number; title: string; url: string; status: LinkStatus;
      attachedByAgent: boolean; confirmed: boolean; statusOrigin: WorkItemOrigin | null };

export const LINK_STATUS_KEY: Record<LinkStatus, PlainMessageKey> = {
  open: "workItems.linkStatus.open",
  reviewWaiting: "workItems.linkStatus.reviewWaiting",
  ciPassed: "workItems.linkStatus.ciPassed",
  ciFailed: "workItems.linkStatus.ciFailed",
  merged: "workItems.linkStatus.merged",
  closed: "workItems.linkStatus.closed",
  deployed: "workItems.linkStatus.deployed",
};
/** 시안 W7: 리뷰 기다림 = 주의, 열림 = 좋음. 시안이 색을 정하지 않은 상태는 보통(낱말로 읽힌다). */
export const LINK_STATUS_TONE: Record<LinkStatus, StatusChipTone> = {
  open: "ok", reviewWaiting: "warn", ciPassed: "neutral", ciFailed: "neutral",
  merged: "neutral", closed: "neutral", deployed: "neutral",
};

/** 관련 작업 한 줄. 상태는 서버 사실(꼬리표 없음), 단계는 에이전트가 알린 값(`stepOrigin`의 꼬리표). */
export interface DetailRun {
  runId: string;
  agentMemberId: string;
  title: string;
  state: "running" | "paused";
  step: { current: number; total: number } | null;
  stepOrigin: WorkItemOrigin | null;
  atMs: number | null;
}
export const RUN_STATE: Record<DetailRun["state"], { key: PlainMessageKey; tone: StatusChipTone }> = {
  running: { key: "workItems.run.running", tone: "agent" },
  paused: { key: "workItems.run.paused", tone: "danger" },
};

/** 코어 `WorkItem`에 아직 없는 칸들. 비어 있으면 그 자리는 「없음」이거나 그리지 않는다. */
export interface WorkItemDetailExtras {
  description: string | null;
  dueMs: number | null;
  links: DetailLink[];
  runs: DetailRun[];
  claim: ClaimCard | null;
  startedFrom: "signal" | "cli" | null;
}
export const EMPTY_EXTRAS: WorkItemDetailExtras = {
  description: null, dueMs: null, links: [], runs: [], claim: null, startedFrom: null,
};

/**
 * ← · Esc로 목록에 돌아가도 되는 키인가. 입력 중 · 조합 중 · 덮는 층(다이얼로그 · 메뉴)이 있으면 그 쪽 것이다.
 * `scope`를 주면 초점이 그 안이나 문서 바탕(`body`)에 있을 때만 — 사이드바 같은 다른 판의 ←는 가져가지 않는다.
 */
export function isBackKey(event: KeyboardEvent, scope?: HTMLElement | null): boolean {
  if (event.key !== "Escape" && event.key !== "ArrowLeft") return false;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  if (isComposingEvent(event)) return false;
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return false;
  if (scope && target instanceof Node && target !== document.body && !scope.contains(target)) return false;
  return !escapeIsClaimed(event);
}
