import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {ActivityCalendar, ActivityFacts} from '@momo/core/features/workItems/activityView';
import type {WorkItemListQuery} from '@momo/core/features/workItems/api';
import type {WorkItemDoer, WorkItemListFilter} from '@momo/core/features/workItems/listFilter';
import type {WorkItem} from '@momo/core/features/workItems/model';

// =============================================================================
// 폰 업무 목록의 순수 규칙(#7268, ADR-0222 증보 H5 · H6 · H8 · H9). 화면 문구는 없다 — 사전 열쇠만.
//
// 보기(내 작업 · 팀 작업) · 묶음(열림 · 완료) · 거르기는 서버가 한다(#7266 계약). 값 이름은 서버와 같다: 하는 쪽
// `person` · `agent`, 점 `working` · `approval`. 점은 서버가 이 사람에게 정해 준 `activity`에서만 켜진다(코어 모형).
// =============================================================================

export type WorkItemsTab = 'mine' | 'team';

/** 거르기 셋(시안 W4의 폰 몫): 하는 쪽 · 채널 · 점. 나머지(담당 · 기한)는 다음 칸. */
export interface WorkItemFilter {
  doer: WorkItemDoer | null;
  channelId: string | null;
  dot: 'working' | 'approval' | null;
}
export const NO_FILTER: WorkItemFilter = {doer: null, channelId: null, dot: null};

export function filterActive(filter: WorkItemFilter): boolean {
  return filter.doer !== null || filter.channelId !== null || filter.dot !== null;
}

/** 탭 · 묶음 · 거르기 → 서버 목록 질의. 열린 묶음은 기본값이라 `group`을 보내지 않는다. */
export function workItemListParams(
  tab: WorkItemsTab,
  group: 'open' | 'done',
  filter: WorkItemFilter,
): WorkItemListQuery & WorkItemListFilter {
  return {
    view: tab,
    ...(group === 'done' ? {group} : {}),
    ...(filter.channelId !== null ? {channel: filter.channelId} : {}),
    ...(filter.doer !== null ? {doer: filter.doer} : {}),
    ...(filter.dot !== null ? {dot: filter.dot} : {}),
  };
}

/** 활동 보기 한 줄. 업무와 그 사실을 함께 든다. `nowLine`은 「지금 하는 일」(출처 agent) — 서버가 싣기 전엔 null. */
export type ActivityRow = ActivityFacts & {item: WorkItem; nowLine: string | null};

/**
 * 업무 → 활동 사실. 「하는 중」은 서버 `activity`가 `working` · `approval`인 업무 — 둘 다 그 업무에 묶인 끝나지 않은
 * run이 있다는 뜻이다(H6 · H8). 관련 작업 칸 · run 시각은 서버가 싣기 전이라 비어 있다(날짜 묶음 · 경과 시간 없음).
 */
export function activityRowOf(item: WorkItem): ActivityRow {
  return {
    item,
    number: item.number,
    live: item.dots.inProgress || item.dots.approvalRequested,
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
