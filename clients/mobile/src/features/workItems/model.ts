import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {ActivityCalendar, ActivityFacts} from '@momo/core/features/workItems/activityView';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {idKey} from '@momo/core/features/workspace/directory';

// =============================================================================
// 폰 업무 목록의 순수 규칙(#7268, ADR-0222 증보 H5 · H6 · H8 · H9). 화면 문구는 없다 — 사전 열쇠만.
//
// 서버가 아직 싣지 않는 칸(점 · 함께 · 관련 작업 사실 · 거르기 질의, W9-A2)은 코어가 주는 빈 값 그대로 읽는다.
// 「내 작업」 · 거르기 셋 · 묶음 수는 **받은 줄 위에서만** 정한다 — 서버 거르기 길이 서면 그쪽으로 옮긴다.
// =============================================================================

export type WorkItemsTab = 'mine' | 'team';

/** 「내 작업」 = 담당이 나인 업무(가장 작은 쪽). 「팀 작업」 = 내가 볼 수 있는 업무 전부. */
export function itemsForTab(items: readonly WorkItem[], tab: WorkItemsTab, meId: string): WorkItem[] {
  if (tab === 'team') return [...items];
  const me = idKey(meId);
  return items.filter(item => item.assigneeMemberId !== null && idKey(item.assigneeMemberId) === me);
}

/** 거르기 셋(시안 W4의 폰 몫): 하는 쪽(종류만) · 채널 · 점. 나머지(담당 · 기한)는 다음 칸. */
export interface WorkItemFilter {
  doer: 'human' | 'agent' | null;
  channelId: string | null;
  dot: 'inProgress' | 'approvalRequested' | null;
}
export const NO_FILTER: WorkItemFilter = {doer: null, channelId: null, dot: null};

export function filterActive(filter: WorkItemFilter): boolean {
  return filter.doer !== null || filter.channelId !== null || filter.dot !== null;
}

/** `kindOf`는 명부에서 그 멤버의 종류를 읽는다. 하는 쪽이 비었거나 모르는 멤버면 하는 쪽 거르기에서 빠진다. */
export function applyWorkItemFilter(
  items: readonly WorkItem[],
  filter: WorkItemFilter,
  kindOf: (memberId: string) => 'human' | 'agent' | null,
): WorkItem[] {
  return items.filter(item => {
    if (filter.doer !== null && (item.doerMemberId === null || kindOf(item.doerMemberId) !== filter.doer)) return false;
    if (filter.channelId !== null && idKey(item.homeChannelId) !== idKey(filter.channelId)) return false;
    if (filter.dot !== null && !item.dots[filter.dot]) return false;
    return true;
  });
}

/** 활동 보기 한 줄. 업무와 그 사실을 함께 든다. `nowLine`은 「지금 하는 일」(출처 agent) — 서버가 싣기 전엔 null. */
export type ActivityRow = ActivityFacts & {item: WorkItem; nowLine: string | null};

/**
 * 업무 → 활동 사실. 「하는 중」은 진행 중 점(H6의 정의가 H8 「살아 있는 관련 작업 · 사람이 진행 중으로 둔 업무」와 같다),
 * 관련 작업 칸 · run 시각은 서버가 싣기 전이라 비어 있다(관련 작업 없음으로 읽는다 — 날짜 묶음 · 경과 시간 없음).
 */
export function activityRowOf(item: WorkItem): ActivityRow {
  return {
    item,
    number: item.number,
    live: item.dots.inProgress,
    hasRun: null,
    closed: item.status === 'done' || item.status === 'cancelled',
    runStartedAtMs: null,
    runEndedAtMs: null,
    nowLine: null,
  };
}

const DAY_MS = 86_400_000;
/** 이 기기 시간대의 날 번호. 주 시작은 월요일(ISO) — 사용자 설정 칸이 생기면 그 값으로 바꾼다. */
export function deviceCalendar(nowMs: number): ActivityCalendar {
  const dayOf = (ms: number) => Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / DAY_MS);
  const today = dayOf(nowMs);
  const weekday = new Date(nowMs).getDay(); // 0 = 일요일
  return {dayOf, today, weekStartDay: today - ((weekday + 6) % 7)};
}

/** + 메뉴의 그 줄. 원장 표시가 켜지면 「업무」, 꺼져 있으면 지금의 「작업」 그대로. */
export function workMenuEntry(ledgerEnabled: boolean): {labelKey: PlainMessageKey; hintKey: PlainMessageKey} {
  return ledgerEnabled
    ? {labelKey: 'workItems.nav.title', hintKey: 'workItems.nav.menuHint'}
    : {labelKey: 'sidebar.plus.work', hintKey: 'sidebar.plus.workHint'};
}

/** 만들기 단추가 눌리는가: 제목(빈칸뿐이면 아님) · 채널 · 연결 · 가는 중이 아님. 두 번 누름은 `pending`이 막는다. */
export function canCreateWorkItem(f: {title: string; channelId: string | null; online: boolean; pending: boolean}): boolean {
  return f.title.trim() !== '' && f.channelId !== null && f.online && !f.pending;
}
