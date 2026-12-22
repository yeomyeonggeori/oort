import type {RosterMember} from '@momo/core/lib/api';
import {ApiError} from '@momo/core/lib/api';
import {workItemFromWire, type WorkItem, type WorkItemEvent} from '@momo/core/features/workItems/model';
import type {ClaimCard, PlanDraftCard} from '@momo/core/features/workItems/cards';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import * as ReactNative from 'react-native';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';

import {
  activityEntries,
  assigneeCandidates,
  fieldMode,
  NO_RIGHTS,
  workItemRights,
  writeFailureKey,
  type WorkItemRights,
  EMPTY_DETAIL_EXTRAS,
  eventTagKey,
  isWorkItemNotFound,
  statusChoiceEnabled,
  type DetailFieldKey,
} from '../src/features/workItemDetail/detailModel';
import {WorkItemDetailCards} from '../src/features/workItemDetail/WorkItemCards';
import {WorkItemAssigneeSheet, WorkItemStatusSheet} from '../src/features/workItemDetail/WorkItemSheets';
import {INITIAL_NAV, navReducer} from '../src/nav/state';
import WorkItemDetailScreen, {WorkItemDetailBody} from '../src/screens/WorkItemDetailScreen';
import {workItemLayerShown} from '../src/features/workItemDetail/detailModel';

// =============================================================================
// 폰 업무 상세(#7267, ADR-0222 D2 · D3 · D4 · 증보 H3 · H4). 서버가 아직 싣지 않는 칸(설명 · 기한 · 카드)은 wire에 지어 넣지
// 않고 부품에 값을 직접 넘겨 잰다. 쓰기는 코어 API(닫기 · 담당 바꾸기)를 가로채 무엇이 나갔는지만 본다.
// =============================================================================

let mockCards = false;
jest.mock('../src/features/workItemDetail/detailModel', () => {
  const actual = jest.requireActual('../src/features/workItemDetail/detailModel');
  return {
    ...actual,
    get WORK_ITEM_CARDS_ENABLED() {
      return mockCards;
    },
  };
});
let mockOnline = true;
jest.mock('../src/features/inbox/useOnline', () => ({useOnline: () => mockOnline}));
jest.mock('../src/session/useSession', () => ({
  useSession: () => ({workspaceId: 'ws-1', member: {id: 'aaaaaaaa-0000-4000-8000-00000000000a'}}),
}));
const mockClose = jest.fn();
const mockAssign = jest.fn();
const mockGet = jest.fn();
jest.mock('@momo/core/features/workItems/api', () => {
  const actual = jest.requireActual('@momo/core/features/workItems/api');
  return {
    ...actual,
    closeWorkItem: (...args: unknown[]) => mockClose(...args),
    setWorkItemAssignee: (...args: unknown[]) => mockAssign(...args),
    getWorkItem: (...args: unknown[]) => mockGet(...args),
    listWorkItemEvents: async () => ({events: [], nextCursor: null}),
  };
});
jest.mock('../src/features/workspace/queries', () => {
  const {makeDirectory} = jest.requireActual('@momo/core/features/workspace/directory');
  return {
    useDirectory: () => ({directory: makeDirectory([])}),
    useChannels: () => ({groups: {channels: [{id: 'dddddddd-0000-4000-8000-00000000000d', name: '채널-하나'}], dms: []}}),
  };
});

const ME = 'aaaaaaaa-0000-4000-8000-00000000000a';
const OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const AGENT = 'cccccccc-0000-4000-8000-00000000000c';
const GUEST = 'eeeeeeee-0000-4000-8000-00000000000e';
const OUTSIDE = 'ffffffff-0000-4000-8000-00000000000f';
const CH = 'dddddddd-0000-4000-8000-00000000000d';
const CH_OTHER = '99999999-0000-4000-8000-000000000009';

function item(over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'wi-142',
    number: 142,
    title: '업무 제목 하나',
    homeChannelId: CH,
    status: 'planned',
    assigneeMemberId: ME,
    doerMemberId: null,
    requestedByMemberId: ME,
    onBehalfOfMemberId: ME,
    createdAtMs: 0,
    closedAtMs: null,
    pendingHandoff: false,
    participants: [],
    dots: {inProgress: false, approvalRequested: false},
    ...over,
  };
}

function person(id: string, over: Partial<RosterMember> = {}): RosterMember {
  return {
    id,
    workspaceId: 'ws-1',
    kind: 'human',
    status: 'active',
    displayName: id.slice(0, 4),
    handle: id.slice(0, 4),
    role: 'member',
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    ...over,
  } as RosterMember;
}

function event(over: Partial<WorkItemEvent> & {body: string}): WorkItemEvent {
  return {
    source: 'work_item',
    seq: null,
    supersedesSeq: null,
    runEventKind: null,
    refApprovalId: null,
    kind: 'action',
    origin: 'server',
    resultOrigin: null,
    isIntermediate: false,
    actorMemberId: null,
    runId: null,
    createdAtMs: 0,
    ...over,
  };
}

const ALL: WorkItemRights = {close: true, cancel: true, assign: true};

const VALUES: Record<DetailFieldKey, string> = {
  status: '예정',
  assignee: '사람 하나 (나)',
  participants: '아직 없어요',
  due: '없음',
  request: '사람 하나 님 요청으로',
  channel: '채널-하나',
};

function body(over: {item?: WorkItem; online?: boolean; events?: WorkItemEvent[]; onOpen?: jest.Mock; rights?: WorkItemRights} = {}) {
  render(
    <WorkItemDetailBody
      item={over.item ?? item()}
      extras={EMPTY_DETAIL_EXTRAS}
      values={VALUES}
      online={over.online ?? true}
      events={over.events ?? []}
      onOpen={over.onOpen ?? jest.fn()}
      nameOf={() => '에이전트 하나'}
      rights={over.rights ?? ALL}
    />,
  );
}

let client: QueryClient | null = null;
function withQuery(node: React.ReactElement) {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

afterEach(async () => {
  // 바뀜 알림(`notifyManager`)이 다음 틱에 서므로 한 번 흘려보낸 뒤 내린다 — 열린 시계가 남지 않게.
  await act(async () => {});
  cleanup();
  client?.clear();
  client = null;
});

beforeEach(() => {
  mockCards = false;
  mockOnline = true;
  mockClose.mockReset();
  mockAssign.mockReset();
  mockGet.mockReset();
});

describe('판정', () => {
  test('찾을 수 없음은 404 하나 — 500 · 네트워크는 다시 시도 쪽', () => {
    expect(isWorkItemNotFound(new ApiError(404, 'not found'))).toBe(true);
    expect(isWorkItemNotFound(new ApiError(403, 'forbidden'))).toBe(false);
    expect(isWorkItemNotFound(new ApiError(500, 'boom'))).toBe(false);
    expect(isWorkItemNotFound(new Error('network'))).toBe(false);
  });

  test('칸 모양: 계약 있는 칸(상태 · 담당)만 시트, 권한이 없으면 흐림, 닫힌 업무 · 연결 없음은 그냥 값', () => {
    const open = item();
    expect(fieldMode('status', open, true, ALL)).toBe('open');
    expect(fieldMode('assignee', open, true, ALL)).toBe('open');
    for (const key of ['participants', 'due', 'request', 'channel'] as const) {
      expect(fieldMode(key, open, true, ALL)).toBe('plain');
    }
    expect(fieldMode('status', open, true, NO_RIGHTS)).toBe('locked');
    expect(fieldMode('assignee', open, true, {...ALL, assign: false})).toBe('locked');
    expect(fieldMode('status', open, true, {close: false, cancel: true, assign: false})).toBe('open');
    expect(fieldMode('status', open, false, ALL)).toBe('plain');
    expect(fieldMode('assignee', item({status: 'done'}), true, ALL)).toBe('plain');
    // 채널 없는 업무(#8084): 고를 담당 후보가 없어 담당만 그냥 값이다.
    expect(fieldMode('assignee', item({homeChannelId: null}), true, ALL)).toBe('plain');
    expect(fieldMode('status', item({homeChannelId: null}), true, ALL)).toBe('open');
  });

  test('권한(R61 · H3): 담당 본인 · 공간 관리자는 셋 다, 다른 멤버 · 게스트 · 역할 모름은 없음, 담당 없는 업무의 등록자는 취소만', () => {
    const open = item({assigneeMemberId: OTHER, requestedByMemberId: OTHER});
    expect(workItemRights(item(), ME, 'member')).toEqual({close: true, cancel: true, assign: true});
    expect(workItemRights(open, ME, 'admin')).toEqual({close: true, cancel: true, assign: true});
    expect(workItemRights(open, ME, 'owner')).toEqual({close: true, cancel: true, assign: true});
    expect(workItemRights(open, ME, 'member')).toEqual(NO_RIGHTS);
    expect(workItemRights(item(), ME, 'guest')).toEqual(NO_RIGHTS);
    expect(workItemRights(item(), ME, undefined)).toEqual(NO_RIGHTS);
    expect(workItemRights(item({status: 'done'}), ME, 'admin')).toEqual(NO_RIGHTS);
    expect(workItemRights(item({assigneeMemberId: null}), ME, 'member')).toEqual({close: false, cancel: true, assign: false});
  });

  test('실패 한 줄: 403 권한 없음 · 409 이미 닫힘 · 그 밖은 다시 시도', () => {
    expect(writeFailureKey(new ApiError(403, 'no'))).toBe('workItems.write.forbidden');
    expect(writeFailureKey(new ApiError(409, 'closed'))).toBe('workItems.write.closed');
    expect(writeFailureKey(new ApiError(500, 'boom'))).toBe('workItems.detail.saveFailed');
  });

  test('담당 후보: 집 채널의 활성 사람만 — 에이전트 · 게스트 · 채널 밖 · 정지는 빠진다', () => {
    const roster = [
      person(OTHER),
      person(ME),
      person(AGENT, {kind: 'agent'}),
      person(GUEST, {role: 'guest'}),
      person(OUTSIDE, {channelIds: [CH_OTHER]}),
      person('12121212-0000-4000-8000-000000000012', {status: 'suspended'}),
    ];
    expect(assigneeCandidates(roster, CH).map(m => m.id).sort()).toEqual([ME, OTHER].sort());
    expect(assigneeCandidates(roster, null)).toEqual([]);
  });

  test('상태 줄: 완료만 고를 수 있다(예정 ↔ 진행 중은 서버 칸 전)', () => {
    expect(statusChoiceEnabled('done')).toBe(true);
    expect(statusChoiceEnabled('planned')).toBe(false);
    expect(statusChoiceEnabled('inProgress')).toBe(false);
  });

  test('꼬리표: 서버 · 사람 값은 없음, GitHub은 「GitHub 기준」, 출처 없음 · 모름 · 에이전트는 「에이전트 보고」', () => {
    expect(eventTagKey({origin: 'server'})).toBeNull();
    expect(eventTagKey({origin: 'human'})).toBeNull();
    expect(eventTagKey({origin: 'external'})).toBe('workItems.origin.github');
    expect(eventTagKey({origin: 'agent'})).toBe('workItems.origin.agentReport');
    expect(eventTagKey({origin: null})).toBe('workItems.origin.agentReport');
  });

  test('중간 과정은 이어진 줄마다 하나로 접히고, 남기는 기록은 늘 보인다', () => {
    const events = [
      event({body: '맡았어요'}),
      event({body: '파일 읽기', isIntermediate: true, origin: 'agent'}),
      event({body: '테스트 돌리기', isIntermediate: true, origin: 'agent'}),
      event({body: '승인을 요청해요', kind: 'elicitation', origin: 'agent'}),
    ];
    const folded = activityEntries(events, new Set());
    expect(folded.map(e => e.kind)).toEqual(['event', 'fold', 'event']);
    expect(folded[1]).toEqual({kind: 'fold', count: 2, at: 1});
    expect(activityEntries(events, new Set([1])).map(e => e.kind)).toEqual(['event', 'event', 'event', 'event']);
  });
});

describe('길(나브)', () => {
  test('알림 · 링크로 연 상세는 층을 모두 걷고 홈 위에 선다 — 뒤로 한 번이면 홈', () => {
    const covered = navReducer(navReducer(INITIAL_NAV, {type: 'openWorkList'}), {
      type: 'openConversation',
      conversation: {channelId: CH, title: 'x'} as never,
    });
    const landed = navReducer(covered, {type: 'openWorkItemFromNotification', workItem: {number: 142}});
    expect(landed.workItem).toEqual({number: 142});
    expect(landed.conversation).toBeNull();
    expect(landed.workList).toBe(false);
    expect(landed.tab).toBe('home');
    expect(navReducer(landed, {type: 'back'}).workItem).toBeNull();
  });

  test('목록에서 연 상세는 목록 위 — 뒤로는 상세만 벗긴다', () => {
    const list = navReducer(INITIAL_NAV, {type: 'openWorkList'});
    const opened = navReducer(list, {type: 'openWorkItem', workItem: {number: 7}});
    const back = navReducer(opened, {type: 'back'});
    expect(back.workItem).toBeNull();
    expect(back.workList).toBe(true);
  });
});

describe('상세 읽기', () => {
  test('칸 여섯(「진행」 칸 없음), 화살표는 상태 · 담당에만 — 누르면 그 칸의 시트', () => {
    const onOpen = jest.fn();
    body({onOpen});
    expect(screen.queryByTestId('work-item-field-doer')).toBeNull();
    for (const key of ['status', 'assignee', 'participants', 'due', 'request', 'channel']) {
      expect(screen.getByTestId(`work-item-field-${key}`)).toBeTruthy();
    }
    fireEvent.press(screen.getByTestId('work-item-field-status'));
    fireEvent.press(screen.getByTestId('work-item-field-due'));
    fireEvent.press(screen.getByTestId('work-item-field-participants'));
    expect(onOpen.mock.calls).toEqual([['status']]);
    expect(screen.getByText('업무 제목 하나')).toBeTruthy();
  });

  test('권한이 없으면 상태 · 담당 줄이 흐리고 눌리지 않는다', () => {
    const onOpen = jest.fn();
    body({onOpen, rights: NO_RIGHTS});
    fireEvent.press(screen.getByTestId('work-item-field-status'));
    fireEvent.press(screen.getByTestId('work-item-field-assignee'));
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByTestId('work-item-field-status').props.accessibilityState).toMatchObject({disabled: true});
  });

  test('연결이 없으면 어느 칸도 시트를 열지 않는다', () => {
    const onOpen = jest.fn();
    body({online: false, onOpen});
    fireEvent.press(screen.getByTestId('work-item-field-status'));
    fireEvent.press(screen.getByTestId('work-item-field-assignee'));
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('활동: 에이전트 보고에는 꼬리표, 서버 사실에는 없음 · 접힌 중간 과정을 누르면 펼친다', () => {
    body({
      events: [
        event({body: '맡았어요'}),
        event({body: '파일 읽기', isIntermediate: true, origin: 'agent'}),
        event({body: '끝났어요', kind: 'response', origin: null}),
      ],
    });
    const tagged = (id: string) => within(screen.getByTestId(id)).queryByText('에이전트 보고') !== null;
    expect(within(screen.getByTestId('work-item-event-0')).getByText('맡았어요')).toBeTruthy();
    expect(tagged('work-item-event-0')).toBe(false);
    expect(tagged('work-item-event-2')).toBe(true);
    expect(screen.queryByText('파일 읽기')).toBeNull();
    fireEvent.press(screen.getByTestId('work-item-fold-1'));
    expect(screen.getByText('파일 읽기')).toBeTruthy();
    expect(tagged('work-item-event-1')).toBe(true);
  });
});

const CLAIM: ClaimCard = {approvalId: 'ap-1', agentMemberId: AGENT, canAllow: true, canDeny: false, expiresAtMs: null};
const PLAN: PlanDraftCard = {
  approvalId: 'ap-2',
  agentMemberId: AGENT,
  revision: 1,
  goal: '답장 초안을 달아 둬요',
  steps: ['문의 읽기', '틀 만들기', 'PR 열기'],
  sources: [{kind: 'memory', label: '기억 하나'}],
  deliverables: 'PR 1개',
  ifBlocked: '담당에게 물어요',
  canDecide: true,
};

describe('세로 카드(기능 표시 뒤)', () => {
  test('표시가 꺼져 있으면 카드가 서지 않는다', () => {
    render(<WorkItemDetailCards item={{assigneeMemberId: null}} extras={{claim: CLAIM, plan: PLAN}} nameOf={() => '에이전트'} onClaim={jest.fn()} />);
    expect(screen.queryByTestId('work-item-claim-card')).toBeNull();
    expect(screen.queryByTestId('work-item-plan-card')).toBeNull();
  });

  test('켜면: 담당 없는 업무에만 허락 카드, 「아니요」는 서버가 준 칸이 있을 때만', () => {
    mockCards = true;
    const onClaim = jest.fn();
    const {rerender} = render(
      <WorkItemDetailCards item={{assigneeMemberId: null}} extras={{claim: CLAIM, plan: null}} nameOf={() => '에이전트'} onClaim={onClaim} />,
    );
    expect(screen.getByTestId('work-item-claim-card')).toBeTruthy();
    expect(screen.getByText('허락')).toBeTruthy();
    expect(screen.queryByText('아니요')).toBeNull();
    fireEvent.press(screen.getByText('허락'));
    expect(onClaim).toHaveBeenCalledWith('allow');
    rerender(<WorkItemDetailCards item={{assigneeMemberId: ME}} extras={{claim: CLAIM, plan: null}} nameOf={() => '에이전트'} onClaim={onClaim} />);
    expect(screen.queryByTestId('work-item-claim-card')).toBeNull();
  });

  test('계획 초안: 결정자면 「진행 · 고치기 · 그만」, 판 상한에선 「고치기」가 빠지고, 결정자가 아니면 단추 0', () => {
    mockCards = true;
    const onPlan = jest.fn();
    const {rerender} = render(
      <WorkItemDetailCards item={{assigneeMemberId: ME}} extras={{claim: null, plan: PLAN}} nameOf={() => '에이전트'} onPlan={onPlan} />,
    );
    expect(screen.getByText('에이전트 보고')).toBeTruthy();
    for (const label of ['진행', '고치기', '그만']) expect(screen.getByText(label)).toBeTruthy();
    fireEvent.press(screen.getByText('그만'));
    expect(onPlan).toHaveBeenCalledWith('stop');
    rerender(<WorkItemDetailCards item={{assigneeMemberId: ME}} extras={{claim: null, plan: {...PLAN, revision: 5}}} nameOf={() => '에이전트'} onPlan={onPlan} />);
    expect(screen.queryByText('고치기')).toBeNull();
    rerender(<WorkItemDetailCards item={{assigneeMemberId: ME}} extras={{claim: null, plan: {...PLAN, canDecide: false}}} nameOf={() => '에이전트'} onPlan={onPlan} />);
    expect(screen.queryByText('진행')).toBeNull();
    expect(screen.queryByText('그만')).toBeNull();
  });
});

describe('바꾸기 시트', () => {
  test('상태: 완료 → 닫기(done), 취소하기 → 닫기(cancelled), 예정은 잠김 · 권한 안내가 선다', async () => {
    mockClose.mockResolvedValue(item({status: 'done'}));
    withQuery(<WorkItemStatusSheet item={item()} rights={ALL} onClose={jest.fn()} />);
    expect(screen.getByTestId('work-item-status-rule')).toBeTruthy();
    fireEvent.press(screen.getByTestId('work-item-status-planned'));
    expect(mockClose).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-done'));
    });
    expect(mockClose).toHaveBeenLastCalledWith('ws-1', 142, 'done');
  });

  test('채널 없는 업무(#8084)의 상태 시트에는 「홈 채널」을 말하는 안내가 없다', () => {
    withQuery(<WorkItemStatusSheet item={item({homeChannelId: null})} rights={ALL} onClose={jest.fn()} />);
    expect(screen.getByTestId('work-item-status-done')).toBeTruthy();
    expect(screen.queryByTestId('work-item-status-rule')).toBeNull();
  });

  test('「취소하기」는 확인 단계를 거친다 — 그대로 두기면 요청 0, 확정하면 닫기(cancelled)', async () => {
    mockClose.mockResolvedValue(item({status: 'cancelled'}));
    withQuery(<WorkItemStatusSheet item={item()} rights={ALL} onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-cancel'));
    });
    expect(mockClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('work-item-cancel-confirm')).toBeTruthy();
    fireEvent.press(screen.getByTestId('work-item-cancel-confirm-keep'));
    expect(screen.queryByTestId('work-item-cancel-confirm')).toBeNull();
    expect(mockClose).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-cancel'));
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 600));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-cancel-confirm-go'));
    });
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(mockClose).toHaveBeenLastCalledWith('ws-1', 142, 'cancelled');
  });

  test('권한이 없으면 완료 · 취소하기가 눌리지 않는다(확인 단계도 서지 않음), 완료 권한만 없으면 취소하기는 산다', async () => {
    const {rerender} = withQuery(<WorkItemStatusSheet item={item()} rights={NO_RIGHTS} onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-done'));
      fireEvent.press(screen.getByTestId('work-item-status-cancel'));
    });
    expect(mockClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('work-item-cancel-confirm')).toBeNull();
    rerender(
      <QueryClientProvider client={client as QueryClient}>
        <WorkItemStatusSheet item={item({assigneeMemberId: null})} rights={{close: false, cancel: true, assign: false}} onClose={jest.fn()} />
      </QueryClientProvider>,
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-done'));
    });
    expect(mockClose).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-cancel'));
    });
    expect(screen.getByTestId('work-item-cancel-confirm')).toBeTruthy();
  });

  test('거절(403)이면 「권한이 없어요」 한 줄이 서고 그 업무를 다시 읽는다', async () => {
    mockClose.mockRejectedValue(new ApiError(403, 'forbidden'));
    withQuery(<WorkItemStatusSheet item={item()} rights={ALL} onClose={jest.fn()} />);
    const invalidate = jest.spyOn(client as QueryClient, 'invalidateQueries');
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-done'));
    });
    expect(await screen.findByText('이 업무를 바꿀 권한이 없어요.')).toBeTruthy();
    expect(screen.queryByText('바꾸지 못했어요. 다시 시도해 주세요.')).toBeNull();
    expect(invalidate).toHaveBeenCalledWith({queryKey: ['work-items', 'ws-1', 'item', 142]});
  });

  test('연결이 없으면 바꾸지 않는다', async () => {
    mockOnline = false;
    withQuery(<WorkItemStatusSheet item={item()} rights={ALL} onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-done'));
      fireEvent.press(screen.getByTestId('work-item-status-cancel'));
    });
    expect(mockClose).not.toHaveBeenCalled();
  });

  test('담당: 집 채널의 사람만 서고(에이전트 · 게스트 없음), 고르면 그 사람으로 바꾼다', async () => {
    mockAssign.mockResolvedValue(item({assigneeMemberId: OTHER}));
    const roster = [person(ME), person(OTHER), person(AGENT, {kind: 'agent'}), person(GUEST, {role: 'guest'})];
    withQuery(<WorkItemAssigneeSheet item={item()} roster={roster} channelName="채널-하나" onClose={jest.fn()} />);
    expect(screen.queryByTestId(`work-item-assignee-${AGENT}`)).toBeNull();
    expect(screen.queryByTestId(`work-item-assignee-${GUEST}`)).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId(`work-item-assignee-${ME}`));
    });
    expect(mockAssign).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByTestId(`work-item-assignee-${OTHER}`));
    });
    expect(mockAssign).toHaveBeenCalledWith('ws-1', 142, OTHER);
  });
});

describe('화면 네 상태', () => {
  async function screenWith() {
    withQuery(<WorkItemDetailScreen number={142} active onBack={jest.fn()} />);
    await act(async () => {});
    await act(async () => {});
  }

  test('404는 「찾을 수 없어요」 한 줄(다시 시도 없음)', async () => {
    mockGet.mockRejectedValueOnce(new ApiError(404, 'not found'));
    await screenWith();
    expect(await screen.findByTestId('work-item-not-found')).toBeTruthy();
    expect(screen.queryByTestId('work-item-error-retry')).toBeNull();
  });

  test('모르는 상태의 업무(코어가 null)도 같은 한 줄', async () => {
    mockGet.mockResolvedValueOnce(null);
    await screenWith();
    expect(await screen.findByTestId('work-item-not-found')).toBeTruthy();
  });

  test('500은 찾을 수 없음이 아니라 실패 + 다시 시도', async () => {
    mockGet.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await screenWith();
    expect(await screen.findByTestId('work-item-error-retry')).toBeTruthy();
    expect(screen.queryByTestId('work-item-not-found')).toBeNull();
  });

  test('연결 없음 + 받은 것 없음은 받는 중에 갇히지 않고 실패 칸', async () => {
    mockOnline = false;
    mockGet.mockReturnValue(new Promise(() => {}));
    await screenWith();
    expect(screen.queryByTestId('work-item-loading')).toBeNull();
    expect(screen.getByTestId('work-item-offline-empty')).toBeTruthy();
  });

  test('받으면 제목 · 칸, 연결 없음이면 바꿀 수 없다는 한 줄', async () => {
    mockGet.mockResolvedValue(item());
    await screenWith();
    expect(await screen.findByText('업무 제목 하나')).toBeTruthy();
    expect(screen.getByTestId('work-item-field-status')).toBeTruthy();
    expect(screen.queryByTestId('work-item-offline')).toBeNull();
  });

  const wireItem = (extra: Record<string, unknown> = {}) =>
    workItemFromWire({
      id: 'wi-142',
      number: 142,
      title: '업무 제목 하나',
      homeChannelId: CH,
      state: 'open',
      assigneeMemberId: ME,
      doerMemberId: null,
      requestedByMemberId: ME,
      onBehalfOfMemberId: ME,
      createdAtMs: 0,
      closedAtMs: null,
      ...extra,
    });

  test('채널 칸이 없는 업무도 열리고 채널 줄만 없다, 있으면 채널 이름이 선다 (#8084)', async () => {
    mockGet.mockResolvedValue(wireItem({homeChannelId: undefined}));
    const none = withQuery(<WorkItemDetailScreen number={142} active onBack={jest.fn()} />);
    expect(await none.findByText('업무 제목 하나')).toBeTruthy();
    expect(none.getByTestId('work-item-field-request')).toBeTruthy();
    expect(none.queryByTestId('work-item-field-channel')).toBeNull();
    none.unmount();
    client?.clear();

    mockGet.mockResolvedValue(wireItem());
    await screenWith();
    expect(within(await screen.findByTestId('work-item-field-channel')).getByText('채널-하나')).toBeTruthy();
  });

  test('createdVia=dev는 요청 칸에 「명령줄에서 만듦」 1개이고, 낭독 순서가 요청 → 값이며 새로 열어도 같다 (#7458)', async () => {
    mockGet.mockResolvedValue(wireItem({createdVia: 'dev'}));
    const first = withQuery(<WorkItemDetailScreen number={142} active onBack={jest.fn()} />);
    await act(async () => {});
    await act(async () => {});
    const requestRow = await first.findByTestId('work-item-field-request');
    expect(within(requestRow).getAllByText('명령줄에서 만듦')).toHaveLength(1);
    const rowTexts = within(requestRow)
      .getAllByText(/.+/)
      .map(node => node.props.children);
    expect(rowTexts).toEqual(['요청', '명령줄에서 만듦']);
    first.unmount();
    client?.clear();

    const reopened = withQuery(<WorkItemDetailScreen number={142} active onBack={jest.fn()} />);
    await act(async () => {});
    await act(async () => {});
    expect(within(await reopened.findByTestId('work-item-field-request')).getAllByText('명령줄에서 만듦')).toHaveLength(1);
  });

  test.each([
    ['앱 생성(null)', {createdVia: null}],
    ['필드 누락', {}],
    ['닫은 길만 dev', {state: 'done', createdVia: null, closedVia: 'dev'}],
  ])('createdVia 음성 대조(%s): 「명령줄에서 만듦」 표식 0개 (#7458)', async (_label, extra) => {
    mockGet.mockResolvedValue(wireItem(extra));
    await screenWith();
    const negRow = await screen.findByTestId('work-item-field-request');
    expect(within(negRow).queryByText('명령줄에서 만듦')).toBeNull();
  });

  test('신호에서 시작한 업무는 createdVia=dev여도 「신호에서 시작」만 1개(겹친 줄 0개, #7458)', async () => {
    mockGet.mockResolvedValue(wireItem({createdVia: 'dev'}));
    withQuery(<WorkItemDetailScreen number={142} active onBack={jest.fn()} extras={{...EMPTY_DETAIL_EXTRAS, startedFrom: 'signal'}} />);
    await act(async () => {});
    await act(async () => {});
    const signalRow = await screen.findByTestId('work-item-field-request');
    expect(within(signalRow).getAllByText('신호에서 시작')).toHaveLength(1);
    expect(within(signalRow).queryByText('명령줄에서 만듦')).toBeNull();
  });

  test('큰 글자(AX)에서 요청 칸 값이 잘리지 않고 세로 배치된다 (#7458)', async () => {
    const dimSpy = jest
      .spyOn(ReactNative, 'useWindowDimensions')
      .mockReturnValue({width: 390, height: 844, scale: 3, fontScale: 2.0});
    try {
      mockGet.mockResolvedValue(item({createdVia: 'dev'}));
      await screenWith();
      const stackedValue = await screen.findByTestId('work-item-field-request-value');
      expect(stackedValue.props.children).toBe('명령줄에서 만듦');
      expect(stackedValue.props.allowFontScaling).not.toBe(false);
    } finally {
      dimSpy.mockRestore();
    }
  });

  test('영어 화면에서 createdVia가 dev인 요청 칸은 영문이고 새 한글 문구는 0개다 (#7458)', async () => {
    mockGet.mockResolvedValue(item({title: 'CLI work item', createdVia: 'dev'}));
    withQuery(
      <MobileLocaleProvider
        createController={() =>
          createMobileLocaleController({
            port: {
              readPreference: () => 'en-US',
              writePreference: () => {},
              readDevice: () => ({languages: ['en-US']}),
            },
            initializeIntl: () => {},
          })
        }>
        <WorkItemDetailScreen number={142} active onBack={jest.fn()} />
      </MobileLocaleProvider>,
    );
    await act(async () => {});
    await act(async () => {});
    const enRow = await screen.findByTestId('work-item-field-request');
    const enLabel = within(enRow).getByText('Created from the command line');
    expect(enLabel.props.children).not.toMatch(/[가-힣]/);
  });
});

describe('셸 층', () => {
  test('원장 표시가 꺼지면 업무 층이 서지 않고, 켜면 열린 층만 선다', () => {
    expect(workItemLayerShown({workItem: {number: 1}}, false)).toBe(false);
    expect(workItemLayerShown({workItem: {number: 1}}, true)).toBe(true);
    expect(workItemLayerShown({workItem: null}, true)).toBe(false);
  });
});

describe('두 번 누름', () => {
  test('같은 틱에 「완료」를 두 번 눌러도 요청은 하나', async () => {
    mockClose.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(item({status: 'done'})), 20)));
    withQuery(<WorkItemStatusSheet item={item()} rights={ALL} onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('work-item-status-done'));
      fireEvent.press(screen.getByTestId('work-item-status-done'));
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
    });
    expect(mockClose).toHaveBeenCalledTimes(1);
  });
});
