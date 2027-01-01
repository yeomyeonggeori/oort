import {stopSendLine} from '../src/features/conversation/sendLine';
import {act, cleanup, fireEvent, render, renderHook, screen} from '@testing-library/react-native';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {FIXTURE_EXPRESSIONS} from '@momo/core/features/expressions/fixtures';
import type {SendEntry} from '@momo/core/features/connection/sendQueue';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {sendMessage} from '@momo/core/lib/api';
import {NetworkError} from '@momo/core/lib/http';
import React from 'react';
import {Animated, Dimensions, StyleSheet} from 'react-native';
import * as preference from '../src/lib/useReduceMotion';
import * as sendLine from '../src/features/conversation/sendLine';

import '../src/boot/polyfills';
import {FixedScheme} from '../src/design/theme';
import {PhoneExpressions} from '../src/features/expressions/ExpressionProvider';
import {CONV} from '../src/features/conversation/convDesign';
import {MessageRow, PendingRow} from '../src/features/conversation/MessageRow';
import {ROW_FACE} from '../src/features/conversation/rowFace';
import {
  nextSendMarkAt,
  SEND_ACTIONS_ROOM,
  SEND_ICON_FROM_BUBBLE,
  SEND_ICON_GAP,
  SEND_MARK,
  SEND_MARK_WIDTH,
  SEND_UNTIMED_CLOCK_RIGHT,
  sendActionsPlacement,
  sendMarkOf,
  sendSideRoom,
  waitingDiscardable,
} from '../src/features/conversation/sendMark';
import {useTimeline} from '../src/features/conversation/useTimeline';
import {flat, member, message} from './testkit';

// =============================================================================
// 내 말풍선 왼쪽의 보내기 표시 (#6838, 보내기 시안 12-10 3판 P-1 ~ P-9 · 자리 ① ~ ③, owner 확정 2026-12-11).
//
//   · 자리 셈(순수): 16 · 28 · 44 · 2, 가장 긴 말풍선 옆자리 88 · 83 · 67.6 → 밀림 2 · 7 · 아래로.
//   · 표시의 때(순수): 1.5초 시계 · 10초 점(코어가 「다시 보내는 중」이라 한 글만) · 오프라인은 시계만.
//   · 그리기: 실패한 글은 시각 대신 아이콘 둘, 거절된 글은 연필(코어의 거절 판정으로만), 입력창에 글이 있으면 연필이 막힌다.
//   · 기다리는 글의 지우기: 지우면 그 글의 요청이 더 나가지 않는다.
// jest 는 배치를 하지 않는다 — 시뮬레이터의 실제 자리 · 줄 높이는 화면 검수 몫이다(`runtime-unverified`).
// =============================================================================

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({workspaceId: 'ws', member: {id: 'self'}, signOut: jest.fn()}),
}));

// 큰 이모티콘 줄(#6898 Acceptance 3)의 높이만 잰다 — 그림을 받는 층은 이 시험의 몫이 아니라 정사각 칸 하나로 세운다.
jest.mock('../src/features/expressions/ExpressionImage', () => {
  const {View} = jest.requireActual('react-native');
  return {ExpressionImage: () => <View style={{width: 48, height: 48}} testID="expression-image-stub" />};
});

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  sendMessage: jest.fn(),
  sendThreadReply: jest.fn(),
}));

const SELF = '11111111-1111-4111-8111-111111111111';
const NOW = 1_700_000_000_000;
const DIRECTORY = makeDirectory([member({id: SELF, displayName: '박서연', handle: 'seoyeon'})]);

/** 가장 긴 말풍선(화면 폭의 72%) 옆 칸의 폭: 줄 그릇 좌우(바깥 6 + 안쪽 10) · 말풍선 · 말풍선과의 간격 4를 뺀 것. */
const longestSlot = (width: number) => width - 2 * (ROW_FACE.outer + ROW_FACE.inner) - width * CONV.mineMaxRatio - SEND_MARK.sideGap;

const entry = (over: Partial<SendEntry> = {}): SendEntry => ({
  clientMsgId: 'c-1',
  channelId: 'ch',
  stage: 'waiting',
  firstSentAt: NOW,
  attempts: 2,
  serverErrors: 0,
  lastAttemptAt: NOW,
  lastPullAt: null,
  pulls: 0,
  nextAt: null,
  serverWait: false,
  reason: 'server',
  ...over,
});

const pending = (over: Partial<PendingMessage> = {}): PendingMessage => ({
  clientMsgId: 'c-1',
  channelId: 'ch',
  authorMemberId: SELF,
  body: '회의록 올렸어요.',
  status: 'failed',
  sinceSeq: null,
  createdAtMs: NOW,
  ...over,
});

afterEach(() => {
  cleanup();
  stopSendLine();
});

describe('자리 셈 — 시안 3판의 간격 표', () => {
  it('말풍선 ↔ 첫 아이콘 16, 아이콘 사이 28(가운데끼리 44), 옆에 드는 자리 90', () => {
    expect(SEND_ICON_FROM_BUBBLE).toBe(16);
    expect(SEND_ICON_GAP).toBe(28);
    expect(SEND_ACTIONS_ROOM).toBe(90);
  });

  it('시각이 없는 줄의 시계는 다시 보내기 아이콘이 설 바로 그 자리다: 가운데가 같고 말풍선에서 18', () => {
    // 옆 칸 오른쪽 끝(말풍선에서 4)에서 14 → 시계 오른쪽 끝이 말풍선에서 18, 가운데는 24 = 다시 보내기 아이콘의 가운데(16 + 8).
    expect(SEND_UNTIMED_CLOCK_RIGHT + SEND_MARK.sideGap).toBe(18);
    expect(SEND_UNTIMED_CLOCK_RIGHT + SEND_MARK.sideGap + SEND_MARK.clock / 2).toBe(SEND_ICON_FROM_BUBBLE + SEND_MARK.icon / 2);
  });

  it('시계 + 점은 29를 차지하고, 시각 · 시계 · 점은 69가 필요하다(시각 30)', () => {
    expect(SEND_MARK_WIDTH).toBe(29);
    expect(SEND_MARK.sideGap + 30 + SEND_MARK.clockTimeGap + SEND_MARK_WIDTH).toBe(69);
  });

  it.each([
    [393, 76.25, false, 13.75],
    [390, 75.5, true, 0],
    [375, 71.75, true, 0],
    [320, 58, true, 0],
  ])('폭 %d의 가장 긴 말풍선: 옆자리 %d → 아래로 %s, 누르는 자리 밀림 %d', (width, room, below, shift) => {
    const measured = sendSideRoom(longestSlot(width));
    expect(measured).toBeCloseTo(room, 1);
    const placement = sendActionsPlacement(measured, CONV.bubblePadX);
    expect(placement.below).toBe(below);
    expect(placement.shift).toBeCloseTo(shift, 1);
  });

  // 넘김선(#7051 — 보내기 3판 자리를 웹 말풍선과 같은 코어 규칙으로): 옆자리 76(= 90 − 2 − 안 여백 12)이 경계라 내 말풍선 75%에서 폭 392부터 옆.
  it.each([
    [392, false],
    [391, true],
  ])('폭 %d의 가장 긴 말풍선 → 아래로 %s(넘김선 392)', (width, below) => {
    expect(sendActionsPlacement(sendSideRoom(longestSlot(width)), CONV.bubblePadX).below).toBe(below);
  });

  it.each([[88, 2], [83, 7]])('옆자리 %d에서 누르는 자리만 %d 밀린다', (room, shift) => {
    expect(sendActionsPlacement(room, CONV.bubblePadX)).toEqual({below: false, shift});
  });

  it('옆자리 83에서 다시 보내기의 누르는 자리는 말풍선 안쪽 여백으로 5 겹치고, 그 여백을 넘지 않는다', () => {
    const placement = sendActionsPlacement(83, CONV.bubblePadX);
    expect(placement.shift - SEND_MARK.hitGap).toBeCloseTo(5, 1);
    expect(placement.shift - SEND_MARK.hitGap).toBeLessThanOrEqual(CONV.bubblePadX);
  });

  it('지우기의 누르는 자리는 줄 그릇 안이다: 폭 393 · 430에서 왼쪽 끝이 옆자리의 끝을 넘지 않는다', () => {
    for (const width of [393, 430]) {
      const room = sendSideRoom(longestSlot(width));
      const {shift} = sendActionsPlacement(room, CONV.bubblePadX);
      // 말풍선에서 지우기 누르는 자리의 바깥 끝까지 = 2 + 44 + 44 − 밀림.
      expect(SEND_ACTIONS_ROOM - shift).toBeLessThanOrEqual(room + 1e-9);
    }
  });
});

describe('표시의 때 — 1.5초 · 10초 · 오프라인', () => {
  const sending = pending({status: 'sending'});
  it('1.5초 전에는 없고, 1.5초부터 시계, 10초부터 코어가 다시 보내는 중이라 한 글만 점', () => {
    expect(sendMarkOf(sending, entry(), NOW + 1_499, true)).toBe('none');
    expect(sendMarkOf(sending, entry(), NOW + 1_500, true)).toBe('clock');
    expect(sendMarkOf(sending, entry(), NOW + 9_999, true)).toBe('clock');
    expect(sendMarkOf(sending, entry(), NOW + 10_000, true)).toBe('dots');
  });

  it('10초가 지나도 첫 요청이 답을 기다리거나 앞 글 뒤에 줄 서 있으면 시계만(점은 맨 앞에서 다시 보내는 글에만)', () => {
    expect(sendMarkOf(sending, entry({stage: 'sending', attempts: 1}), NOW + 20_000, true)).toBe('clock');
    expect(sendMarkOf(sending, entry({stage: 'queued', attempts: 0}), NOW + 20_000, true)).toBe('clock');
  });

  it('오프라인이면 시계만(점 0), 실패한 글은 표시가 없다(아이콘 둘이 말한다)', () => {
    expect(sendMarkOf(sending, entry(), NOW + 20_000, false)).toBe('offline');
    expect(sendMarkOf(pending(), entry({stage: 'failed'}), NOW + 20_000, true)).toBe('none');
  });

  it('손으로 다시 보내면 줄의 새 5분부터 다시 센다', () => {
    expect(sendMarkOf(sending, entry({firstSentAt: NOW + 60_000}), NOW + 60_500, true)).toBe('none');
    expect(nextSendMarkAt(sending, entry({firstSentAt: NOW + 60_000}), NOW + 60_500)).toBe(NOW + 61_500);
  });

  it('기다리는 글의 지우기는 10초 뒤부터이고, 요청이 날아가 있는 동안은 막힌다', () => {
    expect(waitingDiscardable(entry(), NOW + 9_999)).toEqual({offered: false, enabled: false});
    expect(waitingDiscardable(entry(), NOW + 10_000)).toEqual({offered: true, enabled: true});
    expect(waitingDiscardable(entry({stage: 'sending'}), NOW + 10_000)).toEqual({offered: true, enabled: false});
    expect(waitingDiscardable(entry({stage: 'rejected'}), NOW + 60_000)).toEqual({offered: false, enabled: false});
  });
});

describe('P-1 ~ P-9 보내기 전환', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW + 2000);
    jest.spyOn(sendLine, 'sendLineEntry').mockReturnValue(entry());
  });
  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const file = {id: 'f', name: 'a.pdf', mime: 'application/pdf', sizeBytes: 10};
  const SNAPSHOT = {items: FIXTURE_EXPRESSIONS, shelf: FIXTURE_EXPRESSIONS, state: 'ready', revision: 0};
  const SHELF = {subscribe: () => () => {}, snapshot: () => SNAPSHOT};
  const row = (status: PendingMessage['status'], body: string, settling = false) => (
    <PhoneExpressions.Provider value={SHELF as never}>
      <FixedScheme scheme="light">
        <PendingRow
          pending={pending({status, body, attachments: body ? [] : [file]})} settling={settling}
          startsGroup directory={DIRECTORY} onResend={jest.fn()} onDiscard={jest.fn()}
        />
      </FixedScheme>
    </PhoneExpressions.Provider>
  );

  const confirmed = (body: string) => (
    <PhoneExpressions.Provider value={SHELF as never}>
      <FixedScheme scheme="light">
        <MessageRow
          message={message(1, {authorMemberId: SELF, body, createdAtMs: NOW})}
          startsGroup directory={DIRECTORY} chips={[]} nowMs={NOW}
          actions={{myMemberId: SELF, onToggleReaction: jest.fn(), onEdit: jest.fn(), onDelete: jest.fn()}}
        />
      </FixedScheme>
    </PhoneExpressions.Provider>
  );

  // 코드 아래 칸 · 마지막 덩어리 줄만 계산한다. 렌더된 가로줄은 가장 높은 자식, 세로줄은 합계이며 글자는 한 줄로 본다.
  type Node = {type: unknown; props: {style?: unknown}; children: (Node | string)[]};
  function hostChildren(node: Node): Node[] {
    return node.children.flatMap(child =>
      typeof child === 'string' ? [] : typeof child.type === 'string' ? [child] : hostChildren(child),
    );
  }
  function height(node: Node): number {
    const style = flat(node.props.style);
    if (style.position === 'absolute') return 0;
    const children = hostChildren(node).map(height);
    const content = style.flexDirection === 'row' ? Math.max(0, ...children) : children.reduce((a, b) => a + b, 0);
    return Math.max(style.minHeight ?? 0, style.height ?? style.lineHeight ?? content + (style.paddingTop ?? 0));
  }
  const footerHeight = () => height(screen.getByTestId('row-side-meta-below'));

  it('P-6 첨부만, 코드만, 코드 끝도 글과 같은 이유 줄 하나만 늘었다 접힌다', () => {
    jest.spyOn(preference, 'useReduceMotion').mockReturnValue(true);
    const view = render(row('failed', 'abc'));
    const deltas = ['abc', '', '```\na\n```', 'abc\n\n```\na\n```'].map(body => {
      view.rerender(row('failed', body));
      const measure = () => height(screen.getByTestId('pending-row'));
      const closed = measure();
      const button = screen.getAllByTestId('message-bubble-press').at(-1)!;
      expect(button.props.accessibilityHint).toBe('이유 보기');
      expect(button.props.accessibilityState.expanded).toBe(false);
      const target = !body ? screen.getByTestId('attachment-item') : body === 'abc' ? button : screen.getByText('a');
      fireEvent.press(target);
      expect(screen.getByTestId('pending-failed-reason')).toBeTruthy();
      expect(button.props.accessibilityState.expanded).toBe(true);
      const delta = measure() - closed;
      fireEvent.press(button);
      expect(screen.queryByTestId('pending-failed-reason')).toBeNull();
      expect(measure()).toBe(closed);
      return delta;
    });
    expect(deltas[0]).toBeGreaterThan(0);
    // 첨부 칸의 높이에 소수가 있어 빼기에서 마지막 자리가 어긋난다. 높이가 같은지만 본다.
    for (const delta of deltas) expect(delta).toBeCloseTo(deltas[0]!, 6);
  });

  it.each(['```\na\n```', 'abc\n\n```\na\n```'])('코드 끝 %s은 빠른 전송 · 시계 · 점 · 성공에서 확정본과 높이가 같다', body => {
    jest.spyOn(preference, 'useReduceMotion').mockReturnValue(false);
    jest.spyOn(Animated, 'timing').mockImplementation(
      () => ({start: jest.fn(), stop: jest.fn(), reset: jest.fn()}) as never,
    );
    jest.setSystemTime(NOW);
    const view = render(row('sending', body));
    expect(screen.queryByTestId('pending-mark')).toBeNull();
    const fast = footerHeight();
    act(() => jest.advanceTimersByTime(2000));
    expect(screen.getByTestId('pending-mark')).toBeTruthy();
    const clock = footerHeight();
    act(() => jest.advanceTimersByTime(8000));
    expect(screen.getByTestId('pending-dots', {includeHiddenElements: true})).toBeTruthy();
    const dots = footerHeight();
    view.rerender(row('sending', body, true));
    const settling = footerHeight();
    view.rerender(confirmed(body));
    const sent = footerHeight();
    view.unmount();
    expect(sent).toBeGreaterThan(0);
    expect([fast, clock, dots, settling]).toEqual([sent, sent, sent, sent]);
  });

  // 실패 칸 높이 = 확정본 높이(#6898 Acceptance 3): 코드 끝은 아래 칸, 큰 이모티콘 · 글 끝은 마지막 덩어리 줄(시각 칸이 그 옆이다)을 잰다.
  it.each([
    ['코드 끝', '```\na\n```', 'row-side-meta-below', 'pending-fail-over-actions'],
    ['큰 이모티콘 끝', ':party_parrot: :party_parrot:', 'message-bubble-line', 'pending-fail-actions'],
    ['글 끝', 'abc', 'message-bubble-line', 'pending-fail-actions'],
  ])('%s: 시계 → 점 → 실패의 줄 높이가 확정본과 같다 — 실패 단추는 흐름 밖에 겹쳐 선다', (name, body, lineId, actionsId) => {
    jest.spyOn(preference, 'useReduceMotion').mockReturnValue(true);
    const lineHeight = () => height(screen.getByTestId(lineId));
    const view = render(row('sending', body));
    if (name === '큰 이모티콘 끝') expect(screen.getByTestId('expression-body-medium')).toBeTruthy();
    expect(screen.getByTestId('pending-mark')).toBeTruthy();
    const clock = lineHeight();
    act(() => jest.advanceTimersByTime(8000));
    expect(screen.getByTestId('pending-dots', {includeHiddenElements: true})).toBeTruthy();
    const dots = lineHeight();
    view.rerender(row('failed', body));
    expect(screen.getByTestId('pending-resend')).toBeTruthy();
    const failed = lineHeight();
    const actions = screen.queryByTestId(actionsId);
    const actionsPosition = actions === null ? null : flat(actions.props.style).position;
    const below = screen.queryByTestId('pending-fail-below');
    view.rerender(confirmed(body));
    if (name === '큰 이모티콘 끝') expect(screen.getByTestId('expression-body-medium')).toBeTruthy();
    const sent = lineHeight();
    view.unmount();
    expect(sent).toBeGreaterThan(0);
    expect([clock, dots, failed]).toEqual([sent, sent, sent]);
    expect(actionsPosition).toBe('absolute');
    expect(below).toBeNull();
  });

  it('첨부 옆 시계 · 점은 같은 높이고 실패 단추는 줄 높이를 보태지 않는다', () => {
    jest.spyOn(preference, 'useReduceMotion').mockReturnValue(true);
    const view = render(row('sending', ''));
    const markHeight = () => flat(screen.getByTestId('pending-mark').props.style).height;
    expect(flat(screen.getByTestId('attachment-trailing-line').props.style).flexDirection).toBe('row');
    expect(markHeight()).toBe(12);
    act(() => jest.advanceTimersByTime(8000));
    expect(screen.getByTestId('pending-dots', {includeHiddenElements: true})).toBeTruthy();
    expect(markHeight()).toBe(12);
    view.rerender(row('failed', ''));
    expect(screen.queryByTestId('pending-mark')).toBeNull();
    expect(screen.getByTestId('pending-resend')).toBeTruthy();
    expect(flat(screen.getByTestId('pending-fail-actions').props.style).position).toBe('absolute');
  });

  it('폭 320에서도 파일 옆에 실패 단추 둘이 들어간다', () => {
    const base = Dimensions.get('window');
    const win = {...base, width: 320};
    Dimensions.set({window: win, screen: win});
    try {
      const view = render(row('failed', ''));
      const width = StyleSheet.flatten(screen.getByTestId('attachment-file-card').props.style).maxWidth;
      const slot = win.width - 2 * (ROW_FACE.outer + ROW_FACE.inner) - width - SEND_MARK.sideGap;
      expect(sendSideRoom(slot)).toBeGreaterThanOrEqual(90);
      fireEvent(screen.getByTestId('pending-fail-side'), 'layout', {nativeEvent: {layout: {width: slot}}});
      expect(screen.queryByTestId('pending-fail-below')).toBeNull();
      view.unmount();
    } finally {
      Dimensions.set({window: base, screen: base});
    }
  });

  it('실패할 때 점이 사라진 다음에만 단추가 나타난다', () => {
    jest.spyOn(preference, 'useReduceMotion').mockReturnValue(false);
    const timing = jest.spyOn(Animated, 'timing').mockImplementation(
      () => ({start: jest.fn(), stop: jest.fn(), reset: jest.fn()}) as never,
    );
    const view = render(row('sending', 'abc'));
    act(() => jest.advanceTimersByTime(8000));
    const dots = screen.getByTestId('pending-dots', {includeHiddenElements: true});
    const bubble = screen.getByTestId('message-bubble');
    timing.mockClear();
    view.rerender(row('failed', 'abc'));
    expect(screen.getByTestId('pending-dots', {includeHiddenElements: true})).toBe(dots);
    expect(screen.queryByTestId('pending-resend')).toBeNull();
    expect(screen.getByTestId('message-bubble')).not.toBe(bubble);
    expect(screen.getByTestId('message-bubble-press')).toBeTruthy();
    const leave = timing.mock.calls.findIndex(([, c]) => c.toValue === 0 && c.duration === 180);
    expect(leave).toBeGreaterThanOrEqual(0);
    expect(timing.mock.calls.filter(([, c]) => c.duration === 240)).toHaveLength(1);
    act(() => timing.mock.results[leave].value.start.mock.calls[0][0]({finished: true}));
    expect(screen.queryByTestId('pending-mark')).toBeNull();
    expect(screen.getByTestId('pending-resend')).toBeTruthy();
    expect(timing.mock.calls.filter(([, c]) => c.duration === 240)).toHaveLength(2);
  });
});

describe('PendingRow — 실패한 내 말풍선 옆', () => {
  function mount(props: Partial<React.ComponentProps<typeof PendingRow>> = {}) {
    return render(
      <FixedScheme scheme="light">
        <PendingRow pending={pending()} startsGroup directory={DIRECTORY} onResend={jest.fn()} onDiscard={jest.fn()} {...props} />
      </FixedScheme>,
    );
  }

  it('시각 · 시계가 있던 칸에 아이콘 둘이 서고 시각은 보이지 않는다. 다시 보내기가 말풍선 쪽(나중), 지우기가 바깥쪽(먼저)', () => {
    mount();
    expect(screen.queryByTestId('row-time')).toBeNull();
    const actions = screen.getByTestId('pending-fail-actions');
    const order = actions
      .findAll((node: {type: unknown; props: {testID?: string}}) => typeof node.type === 'string' && /^pending-(resend|discard)$/.test(node.props.testID ?? ''), {deep: true})
      .map((node: {props: {testID?: string}}) => node.props.testID);
    expect(order).toEqual(['pending-discard', 'pending-resend']);
    // 절대 배치의 기준은 옆 칸 자신이다(말풍선 아래 끝과 같은 높이). 사이에 감싸개가 끼면 아이콘이 말풍선 높이만큼 뜬다.
    let host = actions.parent;
    while (host !== null && typeof host.type !== 'string') host = host.parent;
    expect(host?.props.testID).toBe('pending-fail-side');
  });

  it('거절된 글에만 연필(「입력창으로」)이 서고 누르면 그 행의 키로 부른다', () => {
    const onPencil = jest.fn();
    mount({failure: {reason: 'forbidden', rejected: true}, onPencil});
    expect(screen.queryByTestId('pending-resend')).toBeNull();
    const pencil = screen.getByRole('button', {name: '입력창으로'});
    fireEvent.press(pencil);
    expect(onPencil).toHaveBeenCalledWith('c-1');
  });

  it('서버 5xx 세 번 · 답이 없던 글은 거절이 아니라 다시 보내기다(문구가 「서버」 갈래여도)', () => {
    mount({failure: {reason: 'serverError', rejected: false}, failureKind: 'rejected', onPencil: jest.fn()});
    expect(screen.queryByTestId('pending-pencil')).toBeNull();
    expect(screen.getByTestId('pending-resend')).toBeTruthy();
  });

  it('입력창에 쓰던 글이 있으면 연필은 흐려지고 눌리지 않는다(덮지 않는다)', () => {
    const onPencil = jest.fn();
    mount({failure: {reason: 'notFound', rejected: true}, onPencil, pencilBlocked: true});
    const pencil = screen.getByTestId('pending-pencil');
    expect(pencil.props.accessibilityState).toEqual(expect.objectContaining({disabled: true}));
    fireEvent.press(pencil);
    expect(onPencil).not.toHaveBeenCalled();
  });

  it.each([
    [null, '답글을 스레드 입력창으로'],
    [SELF, '답글을 스레드 입력창으로'],
    ['other', '답글을 작성자 님 스레드 입력창으로'],
  ] as const)('P-7 대화 목록의 연필은 원글 작성자 %s에 맞춰 목적지를 읽는다', (author, label) => {
    const rootId = 'root';
    mount({
      pending: pending({rootId}),
      directory: makeDirectory([
        member({id: SELF, displayName: '내 이름'}),
        member({id: 'other', displayName: '작성자'}),
      ]),
      replyHome: {rootId, root: author ? message(1, {id: rootId, authorMemberId: author}) : null},
      failure: {reason: 'unknown', rejected: true},
      onPencil: jest.fn(),
    });
    expect(screen.getByTestId('pending-pencil').props.accessibilityLabel).toBe(label);
  });

  it.each([
    ['offline', '오프라인이라 보내지 못했어요'],
    ['server', '서버에 닿지 못해 보내지 못했어요'],
    ['busy', '서버가 바빠 보내지 못했어요. 잠시 뒤에 다시 보내 주세요'],
    ['serverError', '서버에 문제가 있어 보내지 못했어요'],
    ['forbidden', '이 대화에는 보낼 수 없어요'],
    ['notFound', '답하려던 글을 찾을 수 없어 보내지 못했어요'],
    ['rejected', '서버가 이 글을 받지 않았어요'],
    ['unknown', '알 수 없는 문제로 보내지 못했어요'],
  ] as const)('이유 %s는 문장만 정한다. 거절 판정이 없으면 연필이 없다', (reason, sentence) => {
    mount({failure: {reason, rejected: false}, onPencil: jest.fn()});
    fireEvent.press(screen.getByTestId('message-bubble-press'));
    expect(screen.getByTestId('pending-failed-reason').props.children).toBe(sentence);
    expect(screen.queryByTestId('pending-pencil')).toBeNull();
    expect(screen.getByTestId('pending-resend')).toBeTruthy();
  });

  it('이유는 갈래마다 완결된 한 문장이고 눌러 펼친 동안만 선다', () => {
    mount({failure: {reason: 'busy', rejected: false}});
    expect(screen.queryByTestId('pending-failed-reason')).toBeNull();
    const bubble = screen.getByTestId('message-bubble-press');
    fireEvent.press(bubble);
    expect(screen.getByTestId('pending-failed-reason')).toHaveTextContent('서버가 바빠 보내지 못했어요. 잠시 뒤에 다시 보내 주세요');
    expect(screen.getByTestId('pending-failed-reason')).not.toHaveTextContent(/\d{3}/);
    fireEvent.press(bubble);
    expect(screen.queryByTestId('pending-failed-reason')).toBeNull();
  });
});

describe('useTimeline.discardWaiting — 지운 글은 요청이 더 나가지 않는다', () => {
  const send = jest.mocked(sendMessage);
  beforeEach(() => {
    jest.useFakeTimers({now: NOW});
    send.mockReset();
    send.mockRejectedValue(new NetworkError('timeout', 15_000));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('10초 뒤 기다리는 글을 지우면 행이 빠지고, 그 뒤 1분 동안 요청 0건이다', async () => {
    const view = renderHook(() => useTimeline(null, 'workspace', 'ch', 'self'));
    await act(async () => {
      await view.result.current.send('닿지 못하는 글');
    });
    // 요청의 답(거절된 약속)이 풀리도록 1초씩 민다.
    for (let i = 0; i < 11; i += 1) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
      });
    }
    const before = send.mock.calls.length;
    expect(before).toBeGreaterThanOrEqual(2);
    const id = view.result.current.pending[0].clientMsgId;
    let removed = false;
    // 요청이 날아가 있는 동안은 지우지 않는다: 지울 수 있을 때까지 조금씩 민다(사다리 간격 사이에 반드시 쉬는 때가 있다).
    for (let i = 0; i < 20 && !removed; i += 1) {
      await act(async () => {
        removed = view.result.current.discardWaiting(id);
        if (!removed) jest.advanceTimersByTime(100);
      });
    }
    expect(removed).toBe(true);
    expect(view.result.current.pending).toEqual([]);
    const after = send.mock.calls.length;
    for (let i = 0; i < 60; i += 1) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
      });
    }
    expect(send.mock.calls.length).toBe(after);
  });
});
