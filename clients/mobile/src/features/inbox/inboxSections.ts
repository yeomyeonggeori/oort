import type {MailboxEntry, MailboxFilter} from '@momo/core/features/inbox/mailbox';
import type {FeedItem, InboxFilter} from '@momo/core/features/inbox/model';
import {needsMeTodo} from '@momo/core/features/inbox/needsMe';
import type {HostedSeatInboxRow, ServerWorkConfirmation, TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';

import type {InboxSignalItem} from './inboxSignalModel';
import type {ArrivalOnScreen} from './useWorkArrivals';

// =============================================================================
// 폰 인박스 P1-A 순수 모델 (#7512 IFS-2, 12-15 확정 시안 P1-A1 ~ A4 · Q2 ~ Q8).
//
// 칩 순서 · 칩 개수 · 날짜 묶음(오늘 / 어제 · 이전) · 처리할 일 묶음(승인 · 팀 기억 ·
// 신호 중복 제거와 할 일 / 끝난 일 분리)을 순수 함수로 분리해 UI와 시험이 같은
// 판정을 읽게 한다.
// =============================================================================

export type MailboxView = Extract<
  MailboxFilter,
  'all' | 'unread' | 'reply' | 'dm' | 'thread'
>;

/** `reports`는 메일함의 줄도 원장도 아닌 제 목록이다: 관리자의 처리함(ADR-0241 D11). */
export type InboxTab = MailboxView | InboxFilter | 'reports';

/**
 * 확정 시안 Q3 · AC1 칩 순서(8개).
 * 「결정 대기」 칩은 따로 남지 않고 「처리할 일」(`needs-action`) 칩 하나로 통합된다.
 */
export const INBOX_CHIP_ORDER: readonly InboxTab[] = [
  'all',
  'unread',
  'needs-action',
  'reports',
  'mentions',
  'dm',
  'thread',
  'reply',
  'agents',
] as const;

const MAILBOX_VIEW_SET = new Set<string>(['all', 'unread', 'reply', 'dm', 'thread']);

export function isMailboxViewTab(tab: InboxTab): tab is MailboxView {
  return MAILBOX_VIEW_SET.has(tab);
}

/**
 * 현재 서버 능력과 메일함 원천에 따라 보이는 칩을 확정 순서대로 돌려준다.
 * - 구 서버(`source !== 'server'`)에서는 `reply`를 빼고(기존 계약)
 * - 승인/실행 이력 미제공 시 `availableFilters`에 없는 원장 칩은 뺀다(fail-closed).
 * - 「신고」는 처리함을 볼 수 있는 사람에게만 선다.
 */
export function inboxTabsFor(input: {
  source: string;
  availableFilters: readonly InboxFilter[];
  reports?: boolean;
}): InboxTab[] {
  const allowedLedger = new Set<InboxFilter>(input.availableFilters);
  return INBOX_CHIP_ORDER.filter(tab => {
    if (tab === 'reply') return input.source === 'server';
    if (tab === 'reports') return input.reports === true;
    if (isMailboxViewTab(tab)) return true;
    return allowedLedger.has(tab);
  });
}

/**
 * 칩 수 표시 규칙 (AC4 · Q3):
 * - `처리할 일`(`needs-action`): 코어 `needsMeTodo`. 같은 이름의 묶음 머리(`todoCountOf`)와 같은 것을 센다(#8126)
 * - `멘션`(`mentions`): 안 읽은 멘션 수(`needsMe.mentions`)
 * - `신고`(`reports`): 처리함에 열려 있는 신고(서버가 센 수)
 * - 나머지 칩은 모두 0(숨김). 끝난 결정과 읽은 팀 기억 알림은 칩 수에 더하지 않는다.
 */
export function inboxChipCount(
  tab: InboxTab,
  needsMe: {approvals: number; arrivals: number; mentions: number; signals?: number; reports?: number},
): number {
  if (tab === 'needs-action') return Math.max(0, needsMeTodo(needsMe));
  if (tab === 'mentions') return Math.max(0, needsMe.mentions);
  if (tab === 'reports') return needsMe.reports ?? 0;
  return 0;
}

/** 「전체」의 처리할 일 바탕 카드에 미리 보여 주는 최대 줄 수(4번째부터는 「모두 보기」로). */
export const TODO_ALL_PREVIEW_CAP = 3;

/** 「처리할 일」 칩의 「끝난 일」 바탕 카드에 한 번에 그리는 최대 줄 수(시안에 별도 값 없어 20). */
export const TODO_DONE_PAGE_SIZE = 20;

export interface DoneTodoSlice {
  visible: InboxTodoEntry[];
  remaining: number;
  hasMore: boolean;
}

/**
 * 「끝난 일」 목록을 `limit` 건까지만 자르고 남은 건수를 돌려준다(#7512).
 * 0 이하 값이 와도 최소 1페이지(`TODO_DONE_PAGE_SIZE`)로 보정한다.
 */
export function sliceDoneTodoItems(
  settled: readonly InboxTodoEntry[],
  limit: number,
): DoneTodoSlice {
  const cap = limit > 0 ? limit : TODO_DONE_PAGE_SIZE;
  const visible = settled.slice(0, cap);
  const remaining = Math.max(0, settled.length - visible.length);
  return {visible, remaining, hasMore: remaining > 0};
}

export interface AskRecord {
  kind: 'ask-record';
  key: string;
  atMs: number;
  settled: true;
  note: string;
  position: number;
}

export type InboxTodoEntry =
  | AskRecord
  | {kind: 'seat'; key: string; atMs: number; settled: false; row: HostedSeatInboxRow}
  | {
      kind: 'approval';
      key: string;
      atMs: number;
      settled: boolean;
      item: FeedItem;
      mailboxEntry?: MailboxEntry;
    }
  | {
      /** 내 확인을 기다리는 업무(#8202). 정해지면 서버가 목록에서 빼므로 「끝난 일」에는 서지 않는다. */
      kind: 'work-confirm';
      key: string;
      atMs: number;
      settled: false;
      row: ServerWorkConfirmation;
    }
  | {
      /** 나에게 온 업무(#8202). 시각이 없다: 맡기거나 되돌린 때를 말하면 그 사람이 언제 일하는지가 드러난다. */
      kind: 'work-arrival';
      key: string;
      settled: false;
      stand: ArrivalOnScreen;
    }
  | {
      kind: 'team-memory';
      key: string;
      atMs: number;
      settled: boolean;
      notice: TeamMemoryAdminNotice;
    }
  | {
      kind: 'signal';
      key: string;
      atMs: number;
      settled: boolean;
      signal: InboxSignalItem;
    };

type TimedTodo = Exclude<InboxTodoEntry, {kind: 'work-arrival'}>;

/**
 * 묶음 머리의 수. 칩 · 하단 줄의 수와 어긋나지 않게, 자리에 남아 있어도 이미 끝난 줄은 세지 않는다: 「받았어요」를 말하느라 남은 줄(서버의 답에서 이미
 * 빠졌다)과 읽은 팀 기억 알림(「전체」는 읽은 것도 그 자리에 둔다).
 */
export const todoCountOf = (items: readonly InboxTodoEntry[]): number =>
  items.filter(todo => todo.kind !== 'ask-record' && (todo.kind === 'work-arrival' ? !todo.stand.gone : todo.kind !== 'team-memory' || todo.notice.readAtMs === null)).length;

/**
 * 줄마다 그 위에 선 것들. 이 글이 달라졌으면 윗줄이 빠졌거나 끼었거나 낮아져, 그 줄의 단추가 방금 손 밑으로 왔을 수 있다(`useArmed`). 받은 것은 넣지
 * 않는다: 받은 줄은 높이가 그대로라, 넣으면 이어서 받는 손을 까닭 없이 막는다. `receiptOf`는 답한 줄에 단추 대신 선 말이다.
 */
export function todosAbove(items: readonly InboxTodoEntry[], receiptOf: (id: string | undefined) => string | undefined): string[] {
  const seen: unknown[] = [];
  return items.map(todo => {
    const above = JSON.stringify(seen);
    if (todo.kind === 'work-arrival') {
      const {row} = todo.stand;
      seen.push([todo.key, row.projectName, row.kind === 'joined' ? null : row.title, row.kind === 'returned' ? row.reason : null]);
    } else {
      const id = todo.kind === 'work-confirm' ? todo.row.stepId : todo.kind === 'approval' ? todo.item.approvalId : undefined;
      seen.push([todo.key, todo.kind === 'ask-record' ? todo.note : receiptOf(id) ?? null]);
    }
    return above;
  });
}

export interface TodoPartition {
  active: InboxTodoEntry[];
  settled: InboxTodoEntry[];
}

/**
 * 승인 · 팀 기억 알림 · 신호를 하나의 「처리할 일」 묶음으로 합치고
 * `처리할 일`(`active`)과 `끝난 일`(`settled`)로 나눈다(AC3 · 중복 0개).
 * 나에게 온 업무에는 시각이 없어서, 새것부터 선 줄들 다음에 받은 차례대로 선다(#8202).
 */
export function partitionTodoItems(input: {
  approvals: readonly FeedItem[];
  mailboxTaskByKey?: ReadonlyMap<string, MailboxEntry>;
  teamMemoryNotices: readonly TeamMemoryAdminNotice[];
  signals: readonly InboxSignalItem[];
  seats?: readonly HostedSeatInboxRow[];
  confirmations?: readonly ServerWorkConfirmation[];
  arrivals?: readonly ArrivalOnScreen[];
  /**
   * 「전체」 탭(P1-A2)은 읽은 팀 기억 알림도 알림 묶음에 남겨 둔다(기존 `all` 조건).
   * 「처리할 일」 칩(P1-A4)은 읽은 알림을 「끝난 일」로 분리한다.
   */
  splitReadTeamMemoryAsDone: boolean;
}): TodoPartition {
  const seen = new Set<string>();
  const active: TimedTodo[] = [];
  const settled: TimedTodo[] = [];

  const pushUnique = (entry: TimedTodo) => {
    if (seen.has(entry.key)) return;
    seen.add(entry.key);
    if (entry.settled) {
      settled.push(entry);
    } else {
      active.push(entry);
    }
  };

  for (const signal of input.signals) {
    pushUnique({
      kind: 'signal',
      key: `signal:${signal.id}`,
      atMs: signal.atMs,
      settled: signal.settled === true,
      signal,
    });
  }

  for (const item of input.approvals) {
    if (item.kind !== 'approval') continue;
    pushUnique({
      kind: 'approval',
      key: item.key,
      atMs: item.sortAtMs,
      settled: !item.pending,
      item,
      mailboxEntry: input.mailboxTaskByKey?.get(item.key),
    });
  }

  for (const row of input.seats ?? []) {
    pushUnique({kind: 'seat', key: `seat:${row.seatRequestId}`, atMs: row.requestedAtMs, settled: false, row});
  }

  for (const row of input.confirmations ?? []) {
    pushUnique({kind: 'work-confirm', key: `work-confirm:${row.stepId}`, atMs: row.requestedAtMs, settled: false, row});
  }

  for (const notice of input.teamMemoryNotices) {
    const isRead = notice.readAtMs !== null;
    pushUnique({
      kind: 'team-memory',
      key: `team-memory:${notice.id}`,
      atMs: notice.createdAtMs,
      settled: input.splitReadTeamMemoryAsDone && isRead,
      notice,
    });
  }

  active.sort((a, b) => b.atMs - a.atMs);
  settled.sort((a, b) => b.atMs - a.atMs);

  const arrivals = (input.arrivals ?? []).map(stand => ({kind: 'work-arrival' as const, key: `work-arrival:${stand.key}`, settled: false as const, stand}));
  return {active: [...active, ...arrivals], settled};
}

/**
 * 답하는 동안의 차례(#8202): 물음을 열 때 서 있던 줄은 그 자리에 두고, 그 뒤에 온 줄은 아래에 선다. 새 줄이 위에 끼면 답하던 줄이
 * 「전체」의 셋 밖으로 밀려 쓰던 글과 함께 사라지거나, 단추가 자판과 아래 막대 뒤로 밀린다.
 */
export function keepPlaces(
  active: readonly InboxTodoEntry[],
  places: readonly string[] | null,
): readonly InboxTodoEntry[] {
  if (places === null) return active;
  const at = new Map(places.map((key, index) => [key, index]));
  const place = ({key}: InboxTodoEntry) => at.get(key) ?? places.length;
  return [...active].sort((a, b) => place(a) - place(b));
}

// 명시적인 결정 응답만 남긴다. 목록에서 사라졌다는 이유로 결과를 추측하지 않는다.
export function withAskRecords(partition: TodoPartition, history: readonly AskRecord[], visit: ReadonlySet<string>): TodoPartition {
  if (!history.length) return partition;
  const keys = new Set(history.map(row => row.key));
  const active = partition.active.filter(row => !keys.has(row.key));
  const settled = partition.settled.filter(row => !visit.has(row.key));
  const known = new Set(settled.map(row => row.key));
  for (const row of history.filter(line => visit.has(line.key)).sort((a, b) => a.position - b.position)) {
    active.splice(row.position, 0, row);
  }
  return {active, settled: [...history.filter(row => !visit.has(row.key) && !known.has(row.key)), ...settled]};
}

/** 로컬 달력 기준 오늘 자정(00:00:00.000)의 epoch ms. */
export function startOfLocalDayMs(nowMs: number): number {
  const date = new Date(nowMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export interface DayPartition<T = MailboxEntry> {
  today: T[];
  earlier: T[];
}

/**
 * 메시지 항목(처리할 일 제외)을 로컬 달력 기준 「오늘」과 「어제 · 이전」으로 나눈다(AC2 · Q8 가).
 * 같은 대화의 서로 다른 항목도 합치지 않고 각각 1줄씩 유지한다. 에이전트가 든 대화만 이미 한 줄로 접혀서 온다(`foldAgentTalks`, #8126).
 */
export function partitionMessagesByDay<T extends {kind: string; atMs: number}>(
  entries: readonly T[],
  nowMs: number,
): DayPartition<T> {
  const todayStart = startOfLocalDayMs(nowMs);
  const today: T[] = [];
  const earlier: T[] = [];

  for (const entry of entries) {
    if (entry.kind === 'task') continue;
    if (entry.atMs >= todayStart) {
      today.push(entry);
    } else {
      earlier.push(entry);
    }
  }

  return {today, earlier};
}
