import type {WorkItem} from '@momo/core/features/workItems/model';
import {act, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo} from 'react-native';

import {
  activityRowOf,
  applyWorkItemFilter,
  canCreateWorkItem,
  deviceCalendar,
  itemsForTab,
  NO_FILTER,
  workMenuEntry,
  type ActivityRow,
} from '../src/features/workItems/model';
import {CONV_ICONS, HOME_ICONS} from '../src/design/icons';
import {WorkItemsView, type WorkItemsViewProps} from '../src/screens/WorkItemsScreen';

// 폰 업무 목록(#7268, ADR-0222 증보 H5 · H6 · H8 · H9). 서버가 아직 싣지 않는 칸(점 · 함께 · 관련 작업 사실)은
// wire 픽스처에 지어 넣지 않고, 화면 부품에 값을 직접 넘겨 그리는 몫만 잰다.

const ME = 'aaaaaaaa-0000-4000-8000-00000000000a';
const OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const AGENT = 'cccccccc-0000-4000-8000-00000000000c';
const CH_A = 'dddddddd-0000-4000-8000-00000000000d';
const CH_B = 'eeeeeeee-0000-4000-8000-00000000000e';
const NOW = Date.UTC(2026, 11, 14, 3, 0, 0);

function item(over: Partial<WorkItem> & {number: number}): WorkItem {
  return {
    id: `wi-${over.number}`,
    title: `업무 ${over.number}`,
    homeChannelId: CH_A,
    status: 'planned',
    assigneeMemberId: ME,
    doerMemberId: null,
    requestedByMemberId: ME,
    onBehalfOfMemberId: ME,
    createdAtMs: NOW - 60_000,
    closedAtMs: null,
    pendingHandoff: false,
    participants: [],
    dots: {inProgress: false, approvalRequested: false},
    ...over,
  };
}

const NAMES: Record<string, string> = {[ME]: '서연 (나)', [OTHER]: '지호'};

function props(over: Partial<WorkItemsViewProps> = {}): WorkItemsViewProps {
  const items = over.items ?? [];
  return {
    tab: 'mine',
    onTab: jest.fn(),
    items,
    activityRows: items.map(activityRowOf),
    runs: [],
    calendar: deviceCalendar(NOW),
    nowMs: NOW,
    activityOn: false,
    onToggleActivity: jest.fn(),
    news: false,
    filterOn: false,
    onFilter: jest.fn(),
    onSearch: jest.fn(),
    onNew: jest.fn(),
    online: true,
    hasData: true,
    pending: false,
    failed: false,
    onRetry: jest.fn(),
    assigneeOf: id => (id === null ? null : (NAMES[id] ?? null)),
    onOpenRun: jest.fn(),
    ...over,
  };
}

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
});
afterEach(() => jest.restoreAllMocks());

async function show(p: WorkItemsViewProps) {
  render(<WorkItemsView {...p} />);
  await act(async () => {});
}

describe('규칙(받은 줄 위)', () => {
  test('「내 작업」은 담당이 나인 업무만, 「팀 작업」은 받은 업무 전부', () => {
    const rows = [item({number: 1}), item({number: 2, assigneeMemberId: OTHER}), item({number: 3, assigneeMemberId: null})];
    expect(itemsForTab(rows, 'mine', ME.toUpperCase()).map(r => r.number)).toEqual([1]);
    expect(itemsForTab(rows, 'team', ME).map(r => r.number)).toEqual([1, 2, 3]);
  });

  test('거르기 셋: 하는 쪽(종류) · 채널 · 점', () => {
    const rows = [
      item({number: 1, doerMemberId: AGENT, dots: {inProgress: true, approvalRequested: false}}),
      item({number: 2, doerMemberId: OTHER, homeChannelId: CH_B, dots: {inProgress: false, approvalRequested: true}}),
      item({number: 3}),
    ];
    const kindOf = (id: string) => (id === AGENT ? 'agent' : id === OTHER ? 'human' : null);
    expect(applyWorkItemFilter(rows, NO_FILTER, kindOf)).toHaveLength(3);
    expect(applyWorkItemFilter(rows, {...NO_FILTER, doer: 'agent'}, kindOf).map(r => r.number)).toEqual([1]);
    expect(applyWorkItemFilter(rows, {...NO_FILTER, doer: 'human'}, kindOf).map(r => r.number)).toEqual([2]);
    expect(applyWorkItemFilter(rows, {...NO_FILTER, channelId: CH_B}, kindOf).map(r => r.number)).toEqual([2]);
    expect(applyWorkItemFilter(rows, {...NO_FILTER, dot: 'approvalRequested'}, kindOf).map(r => r.number)).toEqual([2]);
  });

  test('+ 메뉴 줄: 표시가 꺼지면 지금의 「작업」, 켜지면 「업무」', () => {
    expect(workMenuEntry(false)).toEqual({labelKey: 'sidebar.plus.work', hintKey: 'sidebar.plus.workHint'});
    expect(workMenuEntry(true)).toEqual({labelKey: 'workItems.nav.title', hintKey: 'workItems.nav.menuHint'});
  });

  test('만들기: 제목 · 채널 · 연결이 있고 가는 중이 아닐 때만', () => {
    const ok = {title: '공지 쓰기', channelId: CH_A, online: true, pending: false};
    expect(canCreateWorkItem(ok)).toBe(true);
    expect(canCreateWorkItem({...ok, title: '   '})).toBe(false);
    expect(canCreateWorkItem({...ok, channelId: null})).toBe(false);
    expect(canCreateWorkItem({...ok, online: false})).toBe(false);
    expect(canCreateWorkItem({...ok, pending: true})).toBe(false);
  });

  test('활동 사실: 하는 중은 진행 중 점, 관련 작업 칸이 없으면 시간 없음', () => {
    const row = activityRowOf(item({number: 7, status: 'done', dots: {inProgress: true, approvalRequested: false}}));
    expect(row).toMatchObject({live: true, closed: true, hasRun: null, runStartedAtMs: null, runEndedAtMs: null, nowLine: null});
  });
});

describe('목록', () => {
  test('예정 · 진행 중은 펼치고 완료는 접는다 — 화살표는 펼침 = 위, 접힘 = 아래', async () => {
    const items = [item({number: 3}), item({number: 2, status: 'inProgress'}), item({number: 1, status: 'done'})];
    await show(props({items}));
    expect(screen.getByTestId('work-items-head-planned-up')).toBeTruthy();
    expect(screen.getByTestId('work-items-head-inProgress-up')).toBeTruthy();
    expect(screen.getByTestId('work-items-head-done-down').props.source).toBe(HOME_ICONS.down);
    expect(screen.getByTestId('work-items-head-planned-up').props.source).toBe(CONV_ICONS.chevronUp);
    expect(screen.queryByTestId('work-item-row-1')).toBeNull();
    fireEvent.press(screen.getByTestId('work-items-head-done'));
    expect(screen.getByTestId('work-item-row-1')).toBeTruthy();
    expect(screen.getByTestId('work-items-head-done-up')).toBeTruthy();
  });

  test('점 셋: 승인 요청은 멈춘 앰버, 진행 중은 움직이고 낭독 이름이 있다', async () => {
    const items = [
      item({number: 5, dots: {inProgress: false, approvalRequested: true}}),
      item({number: 4, dots: {inProgress: true, approvalRequested: false}}),
    ];
    await show(props({items}));
    const ask = within(screen.getByTestId('work-item-row-5')).getByTestId('work-dots-ask-still');
    expect(ask.props.accessibilityLabel).toBe('승인 요청');
    const run = within(screen.getByTestId('work-item-row-4')).getByTestId('work-dots-run-moving');
    expect(run.props.accessibilityLabel).toBe('진행 중');
    expect(screen.getByTestId('work-item-row-4').props.accessibilityLabel).toContain('진행 중');
  });

  test('연결 없음: 마지막 목록을 흐리게 두고 점이 멈춘다', async () => {
    const items = [item({number: 4, dots: {inProgress: true, approvalRequested: false}})];
    await show(props({items, online: false}));
    expect(screen.getByText('연결이 없어요. 마지막으로 받은 목록이에요.')).toBeTruthy();
    expect(screen.getByTestId('work-items-dimmed')).toBeTruthy();
    expect(screen.getByTestId('work-dots-run-still')).toBeTruthy();
    expect(screen.queryByTestId('work-dots-run-moving')).toBeNull();
  });

  test('「팀 작업」: 번호 옆 담당 이름, 담당 없는 업무는 「담당 없음 · 에이전트가 물어봄」, 에이전트 겹친 원 + 넘친 수', async () => {
    const agents = ['a1', 'a2', 'a3', 'a4'].map(memberId => ({memberId, kind: 'agent' as const}));
    const items = [
      item({number: 9, assigneeMemberId: OTHER, participants: agents}),
      item({number: 8, assigneeMemberId: null}),
    ];
    await show(props({items, tab: 'team'}));
    expect(within(screen.getByTestId('work-item-row-9')).getByText('· 지호')).toBeTruthy();
    const stack = screen.getByTestId('work-item-agents-9', {includeHiddenElements: true});
    expect(within(stack).getByText('+1', {includeHiddenElements: true})).toBeTruthy();
    expect(screen.getByTestId('work-item-unassigned-8').props.children).toBe('담당 없음 · 에이전트가 물어봄');
  });

  test('「내 작업」 카드에는 담당 이름이 서지 않는다', async () => {
    await show(props({items: [item({number: 9})]}));
    expect(within(screen.getByTestId('work-item-row-9')).queryByText('· 서연 (나)')).toBeNull();
  });

  test('아래 단추 줄: 검색 · 거르기 낭독 이름, 눈은 켬 상태와 새 소식 점', async () => {
    const p = props({items: [item({number: 1})], news: true});
    await show(p);
    fireEvent.press(screen.getByLabelText('검색'));
    fireEvent.press(screen.getByLabelText('거르기'));
    expect(p.onSearch).toHaveBeenCalledTimes(1);
    expect(p.onFilter).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('work-items-eye-off-news')).toBeTruthy();
    const eye = screen.getByTestId('work-items-eye-off');
    expect(eye.props.accessibilityState).toMatchObject({checked: false});
    fireEvent.press(eye);
    expect(p.onToggleActivity).toHaveBeenCalledTimes(1);
  });

  test('동작 줄이기: 진행 중 점이 움직이지 않는다', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    await show(props({items: [item({number: 4, dots: {inProgress: true, approvalRequested: false}})]}));
    expect(screen.getByTestId('work-dots-run-still')).toBeTruthy();
    expect(screen.queryByTestId('work-dots-run-moving')).toBeNull();
  });

  test('연결 없음 + 받은 목록 없음: 「마지막 목록」이라고 말하지 않는다', async () => {
    await show(props({hasData: false, online: false}));
    expect(screen.getByText('업무를 불러오지 못했어요.')).toBeTruthy();
    expect(screen.queryByText('연결이 없어요. 마지막으로 받은 목록이에요.')).toBeNull();
  });

  test('눈 끔: 업무가 없으면 업무 없는 작업이 캐시에 남아 있어도 빈 문장이 선다', async () => {
    const run = {id: 'run-1', title: '온보딩', agentName: '그록봇', statusLabel: '완료', durationText: null, channel: 'agent-lab', channelId: CH_A};
    await show(props({runs: [run as unknown as WorkItemsViewProps['runs'][number]]}));
    expect(screen.getByText('맡은 업무가 없어요.')).toBeTruthy();
  });

  test('네 상태: 불러오는 중 · 오류 · 빈 목록(새 업무 단추)', async () => {
    await show(props({hasData: false, pending: true}));
    expect(screen.getByTestId('work-items-loading')).toBeTruthy();
    screen.unmount();
    await show(props({hasData: false, failed: true}));
    expect(screen.getByText('업무를 불러오지 못했어요.')).toBeTruthy();
    screen.unmount();
    const p = props();
    await show(p);
    expect(screen.getByText('맡은 업무가 없어요.')).toBeTruthy();
    fireEvent.press(screen.getByTestId('work-items-empty-new'));
    expect(p.onNew).toHaveBeenCalledTimes(1);
  });
});

describe('활동 보기(눈 켬)', () => {
  test('하는 중의 에이전트 작업에만 경과 시간 · 지금 하는 일, 사람 업무에는 시간이 없다', async () => {
    const agentRun = item({number: 12, status: 'inProgress', dots: {inProgress: true, approvalRequested: false}});
    const human = item({number: 11, status: 'inProgress', dots: {inProgress: true, approvalRequested: false}});
    const rows: ActivityRow[] = [
      {...activityRowOf(agentRun), hasRun: true, runStartedAtMs: NOW - 2 * 60_000, nowLine: '실패한 요청을 모으는 중'},
      activityRowOf(human),
    ];
    await show(props({items: [agentRun, human], activityRows: rows, activityOn: true}));
    expect(screen.getByTestId('work-activity-head-doing-up')).toBeTruthy();
    const agentRow = within(screen.getByTestId('work-item-row-12'));
    expect(agentRow.getByText('· 2분')).toBeTruthy();
    expect(agentRow.getByText('실패한 요청을 모으는 중')).toBeTruthy();
    expect(agentRow.getByText('에이전트 보고')).toBeTruthy();
    expect(within(screen.getByTestId('work-item-row-11')).queryByText(/분$/)).toBeNull();
    expect(screen.queryByTestId('work-item-now-11')).toBeNull();
  });

  test('그릴 구간도 업무 없는 작업도 없으면 백지 대신 빈 문장', async () => {
    await show(props({items: [item({number: 2})], activityOn: true}));
    expect(screen.getByTestId('work-items-activity-empty')).toBeTruthy();
    expect(screen.getByText('관련 작업이 없어요.')).toBeTruthy();
  });

  test('끝남은 펼치고, 업무 없는 작업은 접힌 머리로 선다', async () => {
    const done = item({number: 3, status: 'done'});
    const run = {id: 'run-1', title: '온보딩 문구 다듬기', agentName: '그록봇', statusLabel: '완료', durationText: null, channel: 'agent-lab', channelId: CH_A};
    const p = props({items: [done], activityOn: true, runs: [run as unknown as WorkItemsViewProps['runs'][number]]});
    await show(p);
    expect(screen.getByTestId('work-activity-head-finished-up')).toBeTruthy();
    expect(screen.getByTestId('work-item-row-3')).toBeTruthy();
    expect(screen.getByTestId('work-activity-head-withoutWorkItem-down')).toBeTruthy();
    expect(screen.queryByTestId('work-activity-run-run-1')).toBeNull();
    fireEvent.press(screen.getByTestId('work-activity-head-withoutWorkItem'));
    fireEvent.press(screen.getByTestId('work-activity-run-run-1'));
    expect(p.onOpenRun).toHaveBeenCalledWith(expect.objectContaining({channelId: CH_A}));
  });
});
