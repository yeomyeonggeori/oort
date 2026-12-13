import type {RosterMember} from '@momo/core/lib/api';
import {ApiError, uuidEq} from '@momo/core/lib/api';
import {isChannelMember} from '@momo/core/features/channels/memberAdd';
import {
  originTagKey,
  WORK_ITEM_STATUS_KEY,
  type WorkItem,
  type WorkItemEvent,
  type WorkItemEventKind,
  type WorkItemStatus,
} from '@momo/core/features/workItems/model';
import type {ClaimCard, PlanDraftCard} from '@momo/core/features/workItems/cards';
import type {PlainMessageKey} from '@momo/core/i18n/keys';

// =============================================================================
// 폰 업무 상세(#7267, ADR-0222 D2 · D3 · D4 · 증보 H3 · H4 · H5 · H7, 시안 업무 화면 W14 · W15)의 순수 판정.
// 웹 상세(#7270 `workItemDetailModel.ts`)와 같은 규칙이다: 볼 수 없는 번호와 없는 번호는 같은 한 줄, 출처를 모르는 값은
// 「에이전트 보고」, 쓰기는 계약 있는 길(닫기 · 담당 바꾸기)만. 계약이 없는 칸(함께 · 기한 · 예정 ↔ 진행 중)은 화살표도 시트도 없다.
// =============================================================================

/**
 * 허락 카드 · 계획 초안 카드는 서버 길(함께 · 담당 없음 · 계획 단계, W9-A4)이 착륙하기 전까지 가린다.
 * 원장 표시(`WORK_ITEMS_LEDGER_ENABLED`)와 따로 둔다 — 상세는 서도 카드는 서버가 실을 때 켠다.
 */
export const WORK_ITEM_CARDS_ENABLED = false;

/** 볼 수 없는 번호와 없는 번호는 서버가 같은 404로 답한다 — 화면도 같은 한 줄이다. 그 밖의 실패는 다시 시도. */
/** 셸이 업무 층을 그리는가 — 원장 표시가 켜지고 그 층이 열려 있을 때만. 꺼져 있으면 이 층을 여는 길도 그리지 않는다. */
export function workItemLayerShown(nav: {workItem: {number: number} | null}, ledgerEnabled: boolean): boolean {
  return ledgerEnabled && nav.workItem !== null;
}

export function isWorkItemNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** 코어 `WorkItem`에 아직 없는 칸(서버 W9-A1 ~ A4). 비어 있으면 그 자리는 「없음」이거나 그리지 않는다. */
export interface WorkItemDetailExtras {
  description: string | null;
  dueMs: number | null;
  claim: ClaimCard | null;
  plan: PlanDraftCard | null;
}
export const EMPTY_DETAIL_EXTRAS: WorkItemDetailExtras = {description: null, dueMs: null, claim: null, plan: null};

export type DetailFieldKey = 'status' | 'assignee' | 'participants' | 'due' | 'request' | 'channel';
export const DETAIL_FIELD_ORDER: readonly DetailFieldKey[] = ['status', 'assignee', 'participants', 'due', 'request', 'channel'];
export const DETAIL_FIELD_LABEL: Record<DetailFieldKey, PlainMessageKey> = {
  status: 'workItems.field.status',
  assignee: 'workItems.field.assignee',
  participants: 'workItems.field.participants',
  due: 'workItems.field.due',
  request: 'workItems.field.request',
  channel: 'workItems.field.channel',
};

/** 계약 있는 쓰기가 닿는 칸 — 닫기(상태) · 담당 바꾸기. */
const EDITABLE_FIELDS: readonly DetailFieldKey[] = ['status', 'assignee'];

const isOpen = (status: WorkItemStatus) => status === 'planned' || status === 'inProgress';

/**
 * 오른쪽 화살표(= 누르면 시트)가 서는 칸. 계약이 있는 쓰기만이다: 상태(닫기) · 담당(바꾸기), 둘 다 열린 업무에서.
 * 함께(맡기기) · 기한 · 예정 ↔ 진행 중은 서버 칸이 서기 전이라 화살표가 없다. 연결이 없으면 바꿀 수 없다.
 */
export function editableField(key: DetailFieldKey, item: Pick<WorkItem, 'status'>, online: boolean): boolean {
  if (!online || !isOpen(item.status)) return false;
  return EDITABLE_FIELDS.includes(key);
}

/** 담당 시트의 사람: 집 채널의 활성 사람 멤버(게스트 · 에이전트 제외). 서버가 다시 판정하고 화면은 거든다(F1.1). */
export function assigneeCandidates(roster: readonly RosterMember[], homeChannelId: string): RosterMember[] {
  return roster
    .filter(m => m.kind === 'human' && m.status === 'active' && m.role !== 'guest' && isChannelMember(m, homeChannelId))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** 이미 담당인 사람을 다시 고르면 요청을 보내지 않는다. */
export function isCurrentAssignee(item: Pick<WorkItem, 'assigneeMemberId'>, memberId: string): boolean {
  return item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, memberId);
}

export type StatusChoice = 'planned' | 'inProgress' | 'done';
export const STATUS_CHOICES: readonly StatusChoice[] = ['planned', 'inProgress', 'done'];
export function statusChoiceKey(choice: StatusChoice): PlainMessageKey {
  return WORK_ITEM_STATUS_KEY[choice] as PlainMessageKey;
}
/** 고를 수 있는 줄 — 계약이 있는 「완료」만. 예정 ↔ 진행 중은 서버 하위 상태 칸(H10)이 서기 전이라 잠근다. */
export function statusChoiceEnabled(choice: StatusChoice): boolean {
  return choice === 'done';
}

export const EVENT_KIND_KEY: Record<WorkItemEventKind, PlainMessageKey> = {
  prompt: 'workItems.event.prompt',
  thought: 'workItems.event.thought',
  action: 'workItems.event.action',
  elicitation: 'workItems.event.elicitation',
  response: 'workItems.event.response',
  error: 'workItems.event.error',
};

/** 활동 한 줄의 꼬리표(D3): 서버 · 사람 값은 없음, GitHub은 「GitHub 기준」, 없음 · 모름 · 에이전트는 「에이전트 보고」. */
export function eventTagKey(event: Pick<WorkItemEvent, 'origin'>): PlainMessageKey | null {
  return originTagKey(event.origin) as PlainMessageKey | null;
}

export type ActivityEntry =
  | {kind: 'event'; event: WorkItemEvent; index: number}
  | {kind: 'fold'; count: number; at: number};

/**
 * 활동 줄 세우기. 이어진 중간 과정 줄은 접어 「중간 과정 n개 펼치기」 한 줄로 두고, 남기는 기록(맡김 · 질문 · 결정 · 답 ·
 * 오류)은 늘 보인다. `open`에 든 접힘(첫 줄의 자리)은 펼쳐 그 줄들을 그린다.
 */
export function activityEntries(events: readonly WorkItemEvent[], open: ReadonlySet<number>): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  let i = 0;
  while (i < events.length) {
    if (!events[i].isIntermediate) {
      out.push({kind: 'event', event: events[i], index: i});
      i += 1;
      continue;
    }
    const at = i;
    while (i < events.length && events[i].isIntermediate) i += 1;
    if (open.has(at)) {
      for (let k = at; k < i; k += 1) out.push({kind: 'event', event: events[k], index: k});
    } else {
      out.push({kind: 'fold', count: i - at, at});
    }
  }
  return out;
}
