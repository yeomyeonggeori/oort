import type {AgentRunProgress, Message, RosterMember} from '@momo/core/lib/api';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageCopy} from '@momo/core/testkit/i18n';
import {triggerChip} from '@momo/core/features/agents/triggerChip';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {WorkingRow} from '../src/features/conversation/MessageRow';
import {NEUTRAL_ANCHOR_TEST_ID} from '../src/features/conversation/neutralAnchor';
import {Timeline} from '../src/features/conversation/Timeline';
import * as progressStore from '../src/features/agents/agentRunProgressStore';
import {RequestStatusChip} from '../src/features/agents/RequestStatusChip';
import * as thinkingLine from '../src/features/agents/RequestThinkingLine';
import {hasAgentRequest} from '../src/features/conversation/requestLoop';

// =============================================================================
// What the list renders, and how it is configured.
//
// The scroll-preservation numbers are NOT here — they cannot be: the correction
// lives in the native scroll view and a JS renderer has no layout. They are
// measured on the simulator by `measure/`, and reported in the PR. What this
// file pins is the configuration those measurements depend on, so a later edit
// cannot quietly remove the prop that made them true and leave the numbers in
// the PR describing a list that no longer exists.
// =============================================================================

const SELF_ID = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws',
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
  member({id: OTHER, displayName: '김인턴', handle: 'intern-kim'}),
  member({
    id: 'cccccccc-1111-4111-8111-cccccccccccc',
    displayName: '헤르메스',
    handle: 'hermes',
    kind: 'agent',
    ownerHumanId: SELF_ID,
  }),
]);

const DAY = 86_400_000;
const BASE_MS = 1_700_000_000_000;

function message(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `msg-${seq}`,
    channelId: 'ch',
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: `메시지 ${seq}`,
    state: 'sent',
    createdAtMs: BASE_MS + seq * 1000,
    ...over,
  };
}

function renderTimeline(props: Partial<React.ComponentProps<typeof Timeline>> = {}) {
  return render(
    <Timeline
      messages={[message(1), message(2)]}
      directory={DIRECTORY}
      status="ready"
      myMemberId={SELF_ID}
      nowMs={BASE_MS + 60_000}
      {...props}
    />,
  );
}

afterEach(cleanup);

describe('요청 묶음의 채널 칩과 스레드 자리', () => {
  const run: AgentRunProgress = {id: 'run', channelId: 'ch', agentMemberId: OTHER,
    triggerMessageId: 'msg-1', approvalId: 'ap-1', status: 'awaiting_approval', phase: 'awaiting_approval',
    leaseState: 'live', stepCount: 1, ahead: [], createdAtMs: BASE_MS, updatedAtMs: BASE_MS};
  const request = message(1, {authorMemberId: SELF_ID});
  const card = message(2, {rootId: request.id, type: 'approval_request', body: '소개를 바꿔도 될까요?', props: {
    approval_id: 'ap-1', run_id: 'run', approval_status: 'pending', action_type: 'workspace_action',
    intent: '소개를 바꾸려고 해요', can_decide: false,
  }});
  afterEach(() => jest.restoreAllMocks());
  it('에이전트를 부르지 않은 일반 스레드에는 빈 생각 칸을 더하지 않아요', () => {
    expect(hasAgentRequest(request, DIRECTORY)).toBe(false);
    expect(hasAgentRequest({...request, body: '@hermes 소개를 바꿔 줘'}, DIRECTORY)).toBe(true);
    renderTimeline({messages: [request], showRollup: false, requestThoughts: true});
    expect(screen.queryByTestId('request-thinking-slot')).toBeNull();
  });
  it('부른 원글 아래의 칸은 막 보냈을 때만 비워 두고, 답이 서거나 할 말이 없으면 접어요', () => {
    const agent = 'cccccccc-1111-4111-8111-cccccccccccc';
    const asked = (createdAtMs: number) => message(1, {authorMemberId: SELF_ID, body: '@hermes 배웅해 줘', createdAtMs});
    const thread = (messages: Message[]) => (
      <Timeline messages={messages} directory={DIRECTORY} status="ready" myMemberId={SELF_ID} nowMs={Date.now()}
        showRollup={false} threadRootId="msg-1" requestThoughts requestRootId="msg-1" />
    );
    const room = () => StyleSheet.flatten(screen.getByTestId('request-thinking-slot').props.style)?.minHeight ?? 0;
    const now = Date.now();
    const view = render(thread([asked(now)]));
    expect(room()).toBeGreaterThanOrEqual(44);
    // 사람의 답글은 에이전트의 답이 아니다.
    view.rerender(thread([asked(now), message(2, {rootId: 'msg-1', createdAtMs: now})]));
    expect(room()).toBeGreaterThanOrEqual(44);
    view.rerender(thread([asked(now), message(2, {rootId: 'msg-1', authorMemberId: agent, createdAtMs: now})]));
    expect(room()).toBe(0);
    view.unmount();
    render(thread([asked(now - 60_000)]));
    expect(room()).toBe(0);
  });
  it.each(['running', 'succeeded'] as const)('원글이 부른 일이 %s면 답이 있어도 그 줄은 접지 않아요', phase => {
    const agent = 'cccccccc-1111-4111-8111-cccccccccccc';
    const line = jest.spyOn(thinkingLine, 'RequestThinkingLine').mockReturnValue(<></>);
    jest.spyOn(progressStore, 'useChannelRuns').mockReturnValue([{...run, agentMemberId: agent, approvalId: undefined, status: phase, phase}]);
    renderTimeline({
      messages: [{...request, body: '@hermes 배웅해 줘'}, message(2, {rootId: 'msg-1', authorMemberId: agent})],
      showRollup: false, threadRootId: 'msg-1', requestThoughts: true, requestRootId: 'msg-1',
    });
    expect(line.mock.calls.map(([props]) => [props.progress?.phase, props.quiet])).toContainEqual([phase, undefined]);
    expect(line.mock.calls.every(([props]) => props.quiet === undefined)).toBe(true);
  });
  it('채널에는 칩만 서고, 칩·요약 줄이 같은 스레드 카드로 가요', () => {
    jest.spyOn(progressStore, 'useChannelRuns').mockReturnValue([run]);
    const openMessage = jest.fn();
    const openThread = jest.fn();
    renderTimeline({messages: [request, card], actions: {myMemberId: SELF_ID, onOpenMessage: openMessage,
      onOpenThread: openThread, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}}});
    expect(screen.queryByTestId('request-bundle-card')).toBeNull();
    expect(screen.getByTestId('request-status-chip')).toHaveTextContent(/승인 필요/);
    fireEvent.press(screen.getByTestId('request-status-chip'));
    fireEvent.press(screen.getByTestId('thread-rollup'));
    expect(openMessage.mock.calls).toEqual([['ch', card.id], ['ch', card.id]]);
    expect(openThread).not.toHaveBeenCalled();
  });
  it('스레드와 에이전트 DM에서는 같은 카드가 서요', () => {
    const view = renderTimeline({messages: [request, card], showRollup: false});
    expect(screen.getByTestId('request-bundle-card')).toBeTruthy();
    view.rerender(<Timeline messages={[request, card]} directory={DIRECTORY} status="ready" myMemberId={SELF_ID} nowMs={BASE_MS} channelKind="dm" />);
    expect(screen.getByTestId('request-bundle-card')).toBeTruthy();
  });
  it('요청 메시지가 창 밖이면 묶음 카드를 감추지 않아요', () => {
    renderTimeline({messages: [card]});
    expect(screen.getByTestId('request-bundle-card')).toBeTruthy();
  });
  it('같은 목록의 종결 카드가 설명하는 옛 결과 줄만 접고, 창 밖이면 남겨요', () => {
    const done = {...card, props: {...card.props, approval_status: 'approved', result: {status: 'succeeded', line: '소개를 바꿨어요'}}};
    const result = message(3, {body: '소개를 바꿨어요', props: {bundle_of: 'ap-1'}});
    const view = renderTimeline({messages: [done, result], showRollup: false});
    expect(screen.getAllByTestId('message-row')).toHaveLength(1);
    view.rerender(<Timeline messages={[result]} directory={DIRECTORY} status="ready" myMemberId={SELF_ID} nowMs={BASE_MS} showRollup={false} />);
    expect(screen.getAllByTestId('message-row')).toHaveLength(1);
    expect(screen.getByText('소개를 바꿨어요')).toBeTruthy();
  });
  it('승인·거부·만료·실패로 바뀌어도 칩의 상자 크기는 같아요', () => {
    const ko = createMessageCopy({messageLocale: 'ko-KR', catalog: koCatalog});
    const view = render(<RequestStatusChip chip={triggerChip([run], () => ({name: '에이전트'}), BASE_MS, {formatMessage: ko})!} />);
    const box = StyleSheet.flatten(screen.getByTestId('request-status-chip').props.style);
    for (const [phase, endReason] of [['cancelled', 'approval_rejected'], ['timed_out', 'approval_expired'], ['failed', undefined]] as const) {
      const chip = triggerChip([{...run, phase, endReason}], () => ({name: '에이전트'}), BASE_MS, {formatMessage: ko})!;
      view.rerender(<RequestStatusChip chip={chip} />);
      const next = StyleSheet.flatten(screen.getByTestId('request-status-chip').props.style);
      expect([next.width, next.height]).toEqual([box.width, box.height]);
    }
  });
});

type ReactTestInstance = ReturnType<typeof screen.getByTestId>;

/** 합성 노드 아래의 첫 호스트 뷰 — 셀 래퍼들이 한 겹씩 싸고 있다. */
function firstHost(node: ReactTestInstance): ReactTestInstance {
  let cursor: ReactTestInstance = node;
  while (typeof cursor.type !== 'string') {
    const next = (cursor.children as unknown[]).find(
      (child): child is ReactTestInstance => typeof child !== 'string',
    );
    if (next === undefined) return cursor;
    cursor = next;
  }
  return cursor;
}

describe('리스트 구성 — 정방향과 프리펜드 보정', () => {
  it('maintainVisibleContentPosition 으로 위쪽 삽입을 보정한다', () => {
    renderTimeline();
    const list = screen.getByTestId('timeline-list');
    // This testID lands on the underlying ScrollView, which is the useful place
    // to assert: it is the value the native side receives, and it counts native
    // subviews. 1 is the slot right after the header — the oldest data row. It is
    // decided by `AnchoredScrollView`, not by the number the list is given
    // (`KEEP_FROM_ROW`): while an older page is on its way the slot moves down
    // (`timelineOlderHold.test.tsx`), and a resting list always comes back here.
    expect(list.props.maintainVisibleContentPosition).toEqual({
      minIndexForVisible: 1,
    });
  });

  // #4689 — 먼 「최신으로」는 위 prop 을 떼지 않는 대신, 헤더 바로 뒤의 보초 뷰가 네이티브 앵커가 된다(`neutralAnchor.tsx`). 아래 둘은 그 자리·모양이 바뀌면 빨개진다:
  // 앞은 네이티브 스캔이 `minIndexForVisible`(0 + 헤더 1)에서 시작하므로 보초가 서브뷰 1번이어야 한다는 것, 뒤는 평상의 보초가 어느 앵커 스캔에도 안 걸리고 손도 안 받는다는 것.
  it('보초는 헤더 바로 뒤에 선다 — 네이티브 앵커 스캔의 첫 후보 자리', () => {
    renderTimeline({messages: [message(1), message(2), message(3)]});
    const sentinel = screen.getByTestId(NEUTRAL_ANCHOR_TEST_ID, {includeHiddenElements: true});
    let container: ReactTestInstance | null = sentinel.parent;
    while (container !== null && typeof container.type !== 'string') container = container.parent;
    const hosts = ((container?.children ?? []) as unknown[])
      .filter((child): child is ReactTestInstance => typeof child !== 'string')
      .map(firstHost);
    expect(hosts.indexOf(sentinel)).toBe(1);
    // 셀들과 꼬리가 그 뒤에 이어진다 — 보초는 목록의 끝이 아니다.
    expect(hosts.length).toBeGreaterThan(3);
  });

  it('평상의 보초는 앵커 스캔에 걸리지 않는 높이 0 뷰이고, 터치도 접근성도 받지 않는다', () => {
    renderTimeline();
    const sentinel = screen.getByTestId(NEUTRAL_ANCHOR_TEST_ID, {includeHiddenElements: true});
    // y + 높이 < 오프셋(오버스크롤 포함)이라 「보이는 첫 뷰」가 될 수 없다 — 앵커는 지금까지처럼 첫 보이는 셀이다.
    expect(StyleSheet.flatten(sentinel.props.style)).toMatchObject({
      position: 'absolute',
      top: -1000,
      height: 0,
    });
    // 네이티브 뷰로 남아야 서브뷰 목록에 있다(납작해지면 앵커가 될 수 없다).
    expect(sentinel.props.collapsable).toBe(false);
    expect(sentinel.props.pointerEvents).toBe('none');
    expect(sentinel.props.accessible).toBe(false);
    expect(sentinel.props.accessibilityElementsHidden).toBe(true);
  });

  it('최신이 아래다 — 배열 순서 그대로 그린다', () => {
    renderTimeline({messages: [message(1), message(2), message(3)]});
    const list = screen.getByTestId('timeline-list');
    const seqs = list.props.data
      .filter((item: {kind: string}) => item.kind === 'message')
      .map((item: {message: Message}) => item.message.seq);
    // Ascending: the newest is last, which on a forward list is the bottom.
    expect(seqs).toEqual([1, 2, 3]);
  });

  // ===========================================================================
  // goal RN-U1. 아래 둘은 실기기에서 잰 숫자가 성립하기 위한 **전제**다. 지우면
  // 측정 결과가 설명하는 리스트가 더 이상 존재하지 않는다.
  // ===========================================================================

  it('화면보다 짧은 대화는 바닥에 붙는다 — 키보드가 들어 올려도 위로 잘리지 않게', () => {
    // 결함 4의 원인 그 자체. 위로 정렬된 짧은 대화는 `ConversationLayout` 의
    // 리프트(아이폰 17에서 302pt)에 통째로 헤더 위로 밀려 나가 키보드를 닫기 전까지
    // 메시지가 가려지던 원인이었다. 내용이 화면보다 길면 `flexGrow` 가
    // 나눠 줄 여백이 없으므로 이 값은 아무것도 바꾸지 않는다 — 그래서 RN-P3 의
    // 수치를 다시 얻지 않고도 두 화면에 함께 켤 수 있다.
    renderTimeline();
    expect(
      screen.getByTestId('timeline-list').props.contentContainerStyle,
    ).toEqual({flexGrow: 1, justifyContent: 'flex-end'});
  });

  it('끌어 아래로 48pt 면 키보드가 내려간다(#4665) — 그리고 탭은 행이 판정한다', () => {
    // `interactive` 였다. 그 모드는 드래그가 **키보드에 닿아야** 내리는데, 리프트
    // 이후로 리스트의 아래끝은 컴포저에서 멈추고 컴포저는 키보드 위에서 멈춘다 —
    // 손가락이 그 모드가 말하는 곳에 영영 도착하지 못한다.
    //
    // `never` 가 아니라 `handled` 인 것도 고른 것이다. `never` 는 캡처 단계에서
    // 스크롤뷰가 터치를 가져가므로(RN `ScrollView._handleStartShouldSetResponderCapture`),
    // 키보드가 올라와 있는 동안 길게 누르기도 반응 칩도 죽는다. `handled` 는 행의
    // 제스처를 살려 두고, 탭 규칙은 `MessageRow` 가 적는다.
    renderTimeline();
    const list = screen.getByTestId('timeline-list');
    // #4665: 끌기 즉시(`on-drag`)가 아니라 손가락이 아래로 48pt 누적될 때(`dragRest.ts`)다 —
    // `on-drag` 로 두면 UIKit 이 문턱보다 먼저 첫 1px 에 자판을 걷는다.
    expect(list.props.keyboardDismissMode).toBe('none');
    expect(list.props.keyboardShouldPersistTaps).toBe('handled');
    // 그리고 **끌 수 있어야** 그 판정이 존재한다. 새 판정도 UIScrollView 의
    // `scrollViewWillBeginDragging`(`onScrollBeginDrag`)에 걸리는데, 짧은 대화는
    // 스크롤할 것이 없다 — 바운스가 꺼져 있으면 드래그 자체가 시작되지 않아 이
    // 배치의 수정이 가장 필요한 화면에서만 조용히 죽는다. RN 은 세로 리스트에 이
    // 값을 켜서 주고(`ScrollView.js`: `alwaysBounceVertical = !horizontal`), 이 줄은
    // 누군가 그것을 끄면 알아채기 위한 것이다.
    expect(list.props.alwaysBounceVertical).not.toBe(false);
  });

  it('대화의 시작에 닿으면 더 요청하지 않는다', () => {
    renderTimeline({reachedStart: true, onStartReached: () => {}});
    expect(screen.getByTestId('timeline-list').props.onStartReached).toBeUndefined();
    expect(screen.getByText('대화의 시작이에요.')).toBeTruthy();
  });
});

describe('머리 칸 높이 (#5757)', () => {
  // 읽는 동안만 돌림표가 서서 목록 길이가 늘었다 줄면 맨 아래 따라가기가 계속 끊긴다. 읽는 중·아닐 때·시작에 닿았을 때 높이가 같아야 한다.
  const headerHeight = () =>
    StyleSheet.flatten(screen.getByTestId('timeline-header').props.style).minHeight;
  it('돌림표가 서도 서지 않아도 같은 자리를 잡는다', () => {
    const first = renderTimeline({loadingOlder: false});
    const idle = headerHeight();
    first.unmount();
    const second = renderTimeline({loadingOlder: true});
    const loading = headerHeight();
    second.unmount();
    const third = renderTimeline({reachedStart: true});
    const atStart = headerHeight();
    third.unmount();
    expect(idle).toBeGreaterThanOrEqual(20 + 16);
    expect(loading).toBe(idle);
    expect(atStart).toBe(idle);
  });
});

describe('네 가지 상태', () => {
  it('불러오는 중', () => {
    renderTimeline({messages: [], status: 'loading'});
    expect(screen.getByTestId('timeline-loading')).toBeTruthy();
  });

  it('빈 채널은 코어의 문구로 다음 할 일을 말한다', () => {
    // 문구의 정본은 코어다 (#1536 — 첫 행동을 초대에서 첫 메시지로 옮겼다). 이
    // 화면은 아직 액션 버튼을 그리지 않는다: `EmptyState` 아톰에 액션 자리가
    // 없어서 빈 DM 도 버튼이 없다. 그래서 폰에서 바뀌는 것은 문장뿐이고, 그 문장이
    // 가리키는 컴포저는 이 화면 바로 아래에 이미 서 있다.
    renderTimeline({messages: [], status: 'ready', channelKind: 'public'});
    expect(screen.getByTestId('timeline-empty')).toBeTruthy();
    expect(screen.getByText('이 채널을 첫 메시지로 시작하세요.')).toBeTruthy();
  });

  it('빈 DM 은 채널과 다른 말을 한다 — 참여자를 더할 수 없으므로', () => {
    renderTimeline({
      messages: [],
      status: 'ready',
      channelKind: 'dm',
      peer: member({id: OTHER, displayName: '김인턴', handle: 'intern-kim'}),
    });
    expect(screen.getByText('김인턴 님과의 대화를 시작하세요.')).toBeTruthy();
  });

  it('빈 그룹 DM 은 「둘만 봅니다」라고 말하지 않는다 — 웹과 같은 코어 문구 (#4912)', () => {
    // 에이전트가 모두의 허락으로 들어온 3명 대화(ADR-0217). `peer` 는 그룹에서 null 이라서 명부 대기와 같은 모양이다 —
    // 그룹임은 `dmGroup` 이 말한다. 두 사람 DM 의 문장(위 테스트의 `peer` 경로)은 그대로다.
    renderTimeline({
      messages: [],
      status: 'ready',
      channelKind: 'dm',
      peer: null,
      dmGroup: {count: 3, agentCount: 1},
    });
    expect(
      screen.getByText(
        '이 대화에 있는 2명이 함께 봐요. 에이전트는 이 대화에 들어온 뒤에 쓴 글만 봐요.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/둘만 봅니다/)).toBeNull();
    expect(screen.queryByText(/이 둘로 고정/)).toBeNull();
  });

  it.each([
    ['그룹 사실이 없을 때', undefined],
    ['그룹 사실이 null 일 때', null],
    ['그룹 사실이 두 명일 때', {count: 2, agentCount: 0}],
  ])('두 사람 DM에 따로 설명을 붙이지 않는다 — %s (#4912)', (_name, dmGroup) => {
    renderTimeline({
      messages: [],
      status: 'ready',
      channelKind: 'dm',
      peer: member({id: OTHER, displayName: '김인턴', handle: 'intern-kim'}),
      dmGroup,
    });
    expect(
      screen.queryByText('둘만 보는 대화예요.'),
    ).toBeNull();
  });

  it('오류는 다시 시도를 준다', () => {
    renderTimeline({status: 'error', onRetry: () => {}});
    expect(screen.getByTestId('timeline-error')).toBeTruthy();
    expect(screen.getByText('다시 시도')).toBeTruthy();
  });

  it('보낸 메시지가 있으면 빈 상태가 아니다', () => {
    // A local echo is content: the first message in an empty channel must show
    // the moment it is sent, not after the round trip.
    const pending: PendingMessage[] = [
      {
        clientMsgId: 'c1',
        channelId: 'ch',
        authorMemberId: SELF_ID,
        body: '첫 마디',
        createdAtMs: BASE_MS,
        sinceSeq: null,
        status: 'sending',
      },
    ];
    renderTimeline({messages: [], status: 'ready', pending});
    expect(screen.queryByTestId('timeline-empty')).toBeNull();
    expect(screen.getByTestId('pending-row')).toBeTruthy();
    // 본문이 그려졌다 — 「전송 중」 줄은 더는 없다(#4455: 정상 전송에는 아무 글자도 깜빡이지 않는다).
    expect(screen.getByText('첫 마디')).toBeTruthy();
    expect(screen.queryByText('전송 중')).toBeNull();
  });
});

describe('행이 말하는 것', () => {
  it('날짜가 바뀌면 구분선이 선다', () => {
    renderTimeline({
      messages: [message(1), message(2, {createdAtMs: BASE_MS + DAY})],
    });
    expect(screen.getAllByTestId('day-divider')).toHaveLength(2);
  });

  // #4749 — 날이 바뀐 뒤 처음 보내는 글. 날짜 줄이 확정본에만 서던 때는 POST 가 답하는 순간 이미 본 행 위에 줄이 새로 끼어서
  // 행이 줄 높이만큼 밀리고 목록이 한 번 더 올라갔다(첫 보내기에서 두 번 출렁). 줄은 에코일 때부터 서 있고, 확정으로 바뀌어도 그대로다.
  it('날이 바뀐 뒤 처음 보내는 글은 에코일 때부터 날짜 구분선이 서고, 확정으로 바뀌어도 줄이 같다', () => {
    const echo: PendingMessage = {
      clientMsgId: 'c1',
      channelId: 'ch',
      authorMemberId: SELF_ID,
      body: '오늘 첫 마디',
      createdAtMs: BASE_MS + DAY,
      sinceSeq: 1,
      status: 'sending',
    };
    const shared = {
      directory: DIRECTORY,
      status: 'ready' as const,
      myMemberId: SELF_ID,
      nowMs: BASE_MS + DAY + 60_000,
    };
    const view = render(<Timeline {...shared} messages={[message(1)]} pending={[echo]} />);
    expect(screen.getAllByTestId('day-divider')).toHaveLength(2);
    expect(screen.getByTestId('pending-row')).toBeTruthy();

    const confirmed = message(2, {authorMemberId: SELF_ID, body: '오늘 첫 마디', createdAtMs: BASE_MS + DAY + 800});
    view.rerender(<Timeline {...shared} messages={[message(1), confirmed]} pending={[]} />);
    expect(screen.queryByTestId('pending-row')).toBeNull();
    expect(screen.getAllByTestId('day-divider')).toHaveLength(2);
  });

  it('안 읽은 경계를 서버가 준 수로 그린다', () => {
    renderTimeline({
      messages: [message(1), message(2), message(3)],
      lastReadSeq: 1,
      unreadCount: 2,
    });
    expect(screen.getByTestId('unread-divider')).toBeTruthy();
    expect(screen.getByText('새 메시지 2개, 여기까지 읽음')).toBeTruthy();
  });

  it('재연결 표시는 어디까지 복구됐는지 말한다 — seq 를 읽어 주지 않고', () => {
    // 문장이 U4-6 에서 바뀌었다(design-review U4-4 C-1, 코어 승격분 소비). 옛
    // 판은 「재연결됨, seq 2까지 복구」였고 폰은 그 숫자에 자릿폭 고정까지 걸어
    // 강조했다. 「어디까지」의 답은 **이 줄이 서 있는 자리**가 이미 하고 있었고
    // (표지는 자기가 확인한 것들 아래에 앵커된다), 그 숫자를 대조할 대상은 화면에
    // 하나도 없었다 — 어느 행도 자기 seq 를 그리지 않는다.
    renderTimeline({
      messages: [message(1), message(2)],
      recoveryMarkers: [{id: 'r1', seq: 2, source: 'replay'}],
    });
    expect(screen.getByText('재연결됨, 여기까지 복구')).toBeTruthy();
    expect(screen.queryByText(/seq/)).toBeNull();
    // 그리고 소리로 듣는 사람에게 「여기」는 가리킬 곳이 없다. 낭독은 그 자리를
    // 말로 되돌려 받는다 (`recoveryDividerLabel`) — `dayDividerLabel` 이 「오늘」
    // 에 대해 이미 하는 것과 같은 판단이고, 이 표지만 그 짝이 없었다.
    expect(screen.getByTestId('recovery-divider').props.accessibilityLabel).toBe(
      '연결이 다시 이어졌어요. 이 줄 위까지 복구했어요.',
    );
  });

  it('삭제된 메시지는 자리를 지키고 본문을 지운다', () => {
    renderTimeline({
      messages: [message(1, {state: 'deleted', body: undefined}), message(2)],
    });
    expect(screen.getByTestId('tombstone')).toBeTruthy();
    expect(screen.queryByText('메시지 1')).toBeNull();
    // The row is still there — its seq is the recovery cursor.
    expect(screen.getAllByTestId('message-row')).toHaveLength(2);
  });

  it('수정된 메시지에 수정됨을 붙인다', () => {
    renderTimeline({messages: [message(1, {state: 'edited'})]});
    expect(screen.getByTestId('edited-mark')).toBeTruthy();
  });

  it('스레드가 있으면 몇 개인지 말한다', () => {
    renderTimeline({
      messages: [
        message(1, {
          thread: {reply_count: 3, last_reply_seq: 9, last_reply_at: BASE_MS},
        }),
      ],
    });
    expect(screen.getByTestId('thread-rollup')).toBeTruthy();
    expect(screen.getByText(/답글 3개/)).toBeTruthy();
  });

  it('반응 칩은 서버가 센 수를 보여준다', () => {
    renderTimeline({
      messages: [message(1)],
      reactions: {'msg-1': {'👍': [SELF_ID, OTHER]}},
    });
    expect(screen.getByTestId('reaction-chips')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('에이전트는 이름으로 구별되고 책임자를 밝힌다 — 「에이전트」 배지는 눈에 없고 낭독에만 있다 (#4065)', () => {
    renderTimeline({
      messages: [
        message(1, {authorMemberId: 'cccccccc-1111-4111-8111-cccccccccccc'}),
      ],
    });
    expect(screen.queryByText('에이전트')).toBeNull();
    expect(screen.getByLabelText(/^헤르메스, 에이전트, /)).toBeTruthy();
    // ADR-0131: an agent has a human who is accountable for it.
    expect(screen.getByText('· 한지후 님이 관리')).toBeTruthy();
    // 자리가 모자라면(큰 글자) 「○○님이 관리」가 다 줄어든 뒤에야 이름이 줄어든다 — 앞서는 이름이 0이 되고 이 줄만 남았다(#8126).
    const shrink = (text: string) => (StyleSheet.flatten(screen.getByText(text).props.style) as {flexShrink?: number}).flexShrink ?? 0;
    expect(shrink('헤르메스')).toBe(1);
    expect(shrink('· 한지후 님이 관리')).toBeGreaterThanOrEqual(100);
  });

  // 팀이 함께 쓰는 에이전트에는 주인이 뜻이 없다(#8126, 웹 `MessageRow.agentOwner.test`와 같은 판정). 글 행과 「작업 중」 행이 같다.
  it.each<[string, Partial<RosterMember>, boolean]>([
    ['코메토', {defaultIdentity: true, brain: 'instance_default', executionPlace: 'shared_runner'}, false],
    ['우리 서버가 돌리는 팀 에이전트', {brain: 'team_key', executionPlace: 'shared_runner', classification: 'team', classificationStatus: 'classified'}, false],
    ['데려온 비서', {brain: 'external', executionPlace: 'external_connection'}, true],
  ])('글 위의 「○○ 님이 관리」: %s', (_name, over, owned) => {
    const id = 'cccccccc-2222-4222-8222-cccccccccccc';
    const directory = makeDirectory([
      member({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
      member({id, displayName: '비서', handle: 'helper', kind: 'agent', ownerHumanId: SELF_ID, ...over}),
    ]);
    const rows = [
      () => renderTimeline({directory, messages: [message(1, {authorMemberId: id})]}),
      () => render(<WorkingRow memberId={id} directory={directory} />),
    ];
    for (const draw of rows) {
      const screenOf = draw();
      expect(screenOf.getByText('비서')).toBeTruthy();
      expect(screenOf.queryAllByText('· 한지후 님이 관리')).toHaveLength(owned ? 1 : 0);
      expect(screenOf.queryAllByLabelText(/님이 관리/)).toHaveLength(0);
      screenOf.unmount();
    }
  });

  it('「작업 중」 행도 배지 없이 낭독에만 「에이전트」를 말한다 (#4065)', () => {
    render(
      <WorkingRow memberId="cccccccc-1111-4111-8111-cccccccccccc" directory={DIRECTORY} />,
    );
    expect(screen.queryByText('에이전트')).toBeNull();
    expect(
      screen.getByLabelText('헤르메스, 에이전트, 작업 중, 답을 기다리는 중이에요'),
    ).toBeTruthy();
  });

  it('사람 행의 낭독 라벨에는 「에이전트」가 없다 (#4065)', () => {
    renderTimeline({messages: [message(1, {authorMemberId: OTHER})]});
    expect(screen.queryByLabelText(/에이전트/)).toBeNull();
  });

  it('실패한 서버 행은 그 자리에서 다시 보내기를 준다', () => {
    renderTimeline({
      messages: [message(1, {state: 'failed', authorMemberId: SELF_ID})],
      onResend: () => {},
    });
    expect(screen.getByTestId('message-resend')).toBeTruthy();
  });
});


it('S1 #4789 머리 여백은 스크롤 안에 있고 날짜·안 읽음 자리는 머리 아래다', () => {
  renderTimeline({contentTopInset: 121, topPillInset: 121, jumpPills: true, loadingOlder: true});
  const list = screen.getByTestId('timeline-list');
  expect(StyleSheet.flatten(list.props.contentContainerStyle)).toMatchObject({paddingTop: 121, flexGrow: 1, justifyContent: 'flex-end'});
  expect(StyleSheet.flatten(list.props.style)?.paddingTop).toBeUndefined();
  expect(StyleSheet.flatten(screen.getByTestId('timeline-top-pills').props.style).top).toBe(121);
  // 옛 대화를 불러오는 중이라는 이름은 목록 **안**(머리)에 하나다. 그림은 0.3초 뒤에 선다(`entryWait.test`). 진입 베일(#5403)이 목록 밖에 세우는 같은 이름은 세지 않는다.
  expect(within(list).getAllByLabelText('대화를 불러오는 중이에요.')).toHaveLength(1);
});
