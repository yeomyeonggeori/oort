import type {Message, RosterMember} from '@momo/core/lib/api';
import type {MemoryDigest} from '@momo/core/features/memory/model';
import type {TimelineStreamItem} from '@momo/core/features/timeline/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import React, {useMemo, useState} from 'react';
import {AccessibilityInfo, Keyboard, StyleSheet} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../src/design/atoms';
import {TOUCH_TARGET} from '../src/design/tokens';

import {Timeline, type PillState} from '../src/features/conversation/Timeline';
import {installAppClock} from './fixtures/fakeClock';

// =============================================================================
// 새 글 알약에 함께 선 요약 (#8097, owner 확정 2026-12-27 A). 두 누르는 자리 · 펴고 접기 · 근거로 가기 · 닫은 기억을 `Timeline` 에서 잰다.
// 요약이 있는지의 규칙은 `memoryUi.test.tsx` · `memoryModel.test.ts`, 자리는 `conversationSteady.test.tsx` 가 잰다.
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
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
  member({id: SELF, displayName: '이도현', handle: 'dohyun'}),
  member({id: OTHER, displayName: '박서연', handle: 'seoyeon'}),
]);

const BASE_MS = 1_700_000_000_000;

function message(seq: number): Message {
  return {
    id: `msg-${seq}`,
    channelId: 'ch',
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: `${seq}번째 메시지`,
    state: 'sent',
    createdAtMs: BASE_MS + seq * 1000,
  };
}

const HISTORY = [1, 2, 3, 4, 5, 6, 7, 8].map(message);

let pills: React.MutableRefObject<PillState | null> = {current: null};

const link = (seq: number) => ({messageId: `MSG-${seq}`, channelId: 'ch', seq});
const digest = (id: string, body: string, seqs: number[]): MemoryDigest => ({
  id, channelId: 'ch', level: 'window', fromSeq: 4, toSeq: 8, body, sourceCount: 5, createdAtMs: BASE_MS, evidence: seqs.map(link),
});
const DIGESTS = [digest('a', '- 의자는 스무 개예요\n- 하린 님이 넷을 가져와요', [6, 5]), digest('b', '- 토요일 아홉 시에 모여요', [])];

const onOpenEvidence = jest.fn();
/** 화면처럼 닫은 기억을 목록 밖에서 든다. */
function Room({partial = false, visitId = 'ch:-:3', digests = DIGESTS}: {partial?: boolean; visitId?: string; digests?: MemoryDigest[]}) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const summary = useMemo(
    () => (dismissed === visitId ? undefined : {visitId, sinceSeq: 3, digests, partial, dismiss: () => setDismissed(visitId), onOpenEvidence}),
    [dismissed, visitId, partial, digests],
  );
  return (
    <Timeline messages={HISTORY} directory={DIRECTORY} status="ready" myMemberId={SELF} nowMs={BASE_MS} lastReadSeq={3} unreadCount={5}
      jumpPills topPillInset={121} summary={summary} pillsRef={pills} />
  );
}

const flat = (style: unknown): Record<string, unknown> =>
  (StyleSheet.flatten(style as never) ?? {}) as Record<string, unknown>;

const list = () => screen.getByTestId('timeline-list');

async function sleep(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

/** 진입이 앉을 때까지 — 구분선 판정은 목록이 바닥에 앉았다고 보고한 뒤에야 선다. */
async function settleAtBottom() {
  fireEvent(list(), 'contentSizeChange', 390, 4000);
  fireEvent.scroll(list(), {
    nativeEvent: {
      contentOffset: {y: 3200},
      contentSize: {height: 4000, width: 390},
      layoutMeasurement: {height: 800, width: 390},
    },
  });
  await sleep(0);
  for (let waited = 0; waited < 2000 && pills.current?.settled !== true; waited += 20) {
    await sleep(20);
  }
  expect(pills.current?.settled).toBe(true);
}

/** 구분선이 창 **위쪽 밖**이라고 보고한다 — 위 필이 서는 조건. */
function reportDividerAbove() {
  const data = list().props.data as TimelineStreamItem[];
  const at = data.findIndex(item => item.kind === 'unread');
  expect(at).toBeGreaterThanOrEqual(0);
  const viewableItems = data.slice(at + 2).map((item, offset) => ({
    item,
    key: item.key,
    index: at + 2 + offset,
    isViewable: true,
  }));
  act(() => {
    list().props.onViewableItemsChanged({viewableItems, changed: viewableItems});
  });
}

beforeEach(() => {
  installAppClock();
  (AccessibilityInfo.isReduceMotionEnabled as jest.Mock).mockResolvedValue(false);
  (AccessibilityInfo.setAccessibilityFocus as jest.Mock).mockClear();
  onOpenEvidence.mockReset();
  pills = {current: null};
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** 구분선이 창 **안**이다. */
function reportDividerIn() {
  const data = list().props.data as TimelineStreamItem[];
  const at = data.findIndex(item => item.kind === 'unread');
  const viewableItems = data.slice(at, at + 3).map((item, offset) => ({item, key: item.key, index: at + offset, isViewable: true}));
  act(() => list().props.onViewableItemsChanged({viewableItems, changed: viewableItems}));
}
async function stand(over: React.ComponentProps<typeof Room> = {}) {
  const view = render(<Room {...over} />);
  await settleAtBottom();
  reportDividerAbove();
  fireEvent(screen.getByTestId('summary-pill'), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 180, height: 44}}});
  return view;
}
async function unfold(height = 120) {
  fireEvent.press(screen.getByTestId('summary-pill-more'));
  fireEvent(screen.getByTestId('summary-pill-body'), 'contentSizeChange', 370, height);
  await sleep(1_000);
}
const size = () => flat(screen.getByTestId('summary-pill').props.style);
function keyboard(event: string, height: number) {
  act(() => {
    (Keyboard as unknown as {_emitter: {emit: (name: string, payload: unknown) => void}})._emitter.emit(event, {
      endCoordinates: {height, screenX: 0, screenY: 0, width: 390}, duration: 250, easing: 'keyboard',
    });
  });
}

describe('새 글 알약에 함께 선 요약 (#8097)', () => {
  it('알약 하나에 누르는 자리가 둘이다 — 둘 다 44이고 글은 막대의 상한까지만 커진다', async () => {
    await stand();
    expect(screen.queryByTestId('jump-unread')).toBeNull();
    expect(screen.getByText('새 메시지 5개').props.maxFontSizeMultiplier).toBe(BAR_CONTROL_MAX_SCALE);
    expect(screen.getByText('요약').props.maxFontSizeMultiplier).toBe(BAR_CONTROL_MAX_SCALE);
    for (const id of ['summary-pill-go', 'summary-pill-more']) {
      expect(flat(screen.getByTestId(id).props.style).minHeight).toBe(TOUCH_TARGET);
    }
    expect(screen.getByTestId('summary-pill-go').props.accessibilityLabel).toBe('위쪽의 새 메시지 5개 보기');
    expect(screen.getByTestId('summary-pill-more').props.accessibilityState).toEqual({expanded: false});
    // 자르는 상자가 누르는 자리를 깎지 않는다.
    expect(size().overflow).toBeUndefined();
  });

  it('「새 메시지」는 구분선으로 가고 알약은 요약과 함께 물러난다', async () => {
    await stand();
    fireEvent.press(screen.getByTestId('summary-pill-go'));
    expect(screen.queryByTestId('summary-pill')).toBeNull();
    expect(screen.queryByTestId('jump-unread')).toBeNull();
  });

  it('「요약」은 알약을 카드로 키우고, 밖을 누르면 접힌다', async () => {
    await stand();
    expect(size().width).toBeUndefined();
    await unfold();
    expect(size().height).toBe(44 + 120);
    expect(size().width).toBeGreaterThan(180);
    expect(screen.getByText('하린 님이 넷을 가져와요')).toBeTruthy();
    // 상한 없는 읽는 글이다.
    expect(screen.getByText('하린 님이 넷을 가져와요').props.maxFontSizeMultiplier).toBeUndefined();
    fireEvent.press(screen.getByTestId('summary-pill-away'));
    await sleep(1_000);
    expect(screen.queryByTestId('summary-pill-body')).toBeNull();
    expect(screen.queryByTestId('summary-pill-away')).toBeNull();
    expect(size().width).toBeUndefined();
    expect(screen.getByTestId('summary-pill-more')).toBeTruthy();
  });

  it('긴 요약은 카드 안에서 스크롤한다 — 카드가 화면을 넘지 않는다', async () => {
    await stand();
    await unfold(5_000);
    expect(size().height).toBeLessThan(1334 / 2);
    expect(screen.getByTestId('summary-pill-close')).toBeTruthy();
  });

  it('한 줄은 요약 하나다 — 누르면 접히고 안 읽은 글 가운데 가장 앞선 근거로 간다. 근거가 없으면 단추가 아니다', async () => {
    await stand();
    await unfold();
    const row = screen.getByTestId('summary-pill-row-1');
    expect(within(row).getByText('의자는 스무 개예요')).toBeTruthy();
    expect(within(row).getByText('하린 님이 넷을 가져와요')).toBeTruthy();
    // 근거 둘을 쓴 사람은 하나다.
    expect(within(row).getAllByTestId('avatar-human', {includeHiddenElements: true})).toHaveLength(1);
    expect(screen.getByTestId('summary-pill-row-2').props.accessibilityRole).toBeUndefined();
    fireEvent.press(row);
    expect(onOpenEvidence).toHaveBeenCalledWith(link(5));
    await sleep(1_000);
    expect(screen.queryByTestId('summary-pill-body')).toBeNull();
    expect(screen.getByTestId('summary-pill')).toBeTruthy();
  });

  it('근거로 간 뒤 구분선이 보여도 요약은 접힌 채 남아 다시 펼 수 있고, 「새 메시지」를 누르면 물러난다', async () => {
    await stand();
    await unfold();
    fireEvent.press(screen.getByTestId('summary-pill-row-1'));
    reportDividerIn();
    await sleep(1_000);
    expect(screen.getByTestId('summary-pill')).toBeTruthy();
    expect(screen.queryByTestId('summary-pill-body')).toBeNull();
    await unfold();
    expect(screen.getByText('토요일 아홉 시에 모여요')).toBeTruthy();
    fireEvent.press(screen.getByTestId('summary-pill-go'));
    expect(screen.queryByTestId('summary-pill')).toBeNull();
  });

  it('줄을 누르지 않고 구분선까지 올라왔으면 알약과 함께 물러난다', async () => {
    await stand();
    reportDividerIn();
    expect(screen.queryByTestId('summary-pill')).toBeNull();
    expect(screen.queryByTestId('jump-unread')).toBeNull();
  });

  it.each([
    ['이미 읽은 근거는 건너뛴다', [2, 6, 5], 5],
    ['안 읽은 근거가 없으면 첫 근거로 간다', [2, 1], 1],
  ])('%s', async (_name, seqs, to) => {
    await stand({digests: [digest('day', '- 하루 요약이에요', seqs)]});
    await unfold();
    fireEvent.press(screen.getByTestId('summary-pill-row-1'));
    expect(onOpenEvidence).toHaveBeenCalledWith(link(to));
  });

  it('덜 요약됐으면 그 사실을 카드 끝에 말한다', async () => {
    await stand({partial: true});
    await unfold();
    expect(screen.getByTestId('summary-pill-partial')).toHaveTextContent('가장 최근 대화는 아직 요약하지 못했어요.');
  });

  it('✕는 요약만 치운다 — 자판이 올라왔다 내려가도 요약은 돌아오지 않고 새 글 알약은 남는다', async () => {
    await stand();
    await unfold();
    fireEvent.press(screen.getByTestId('summary-pill-close'));
    expect(screen.queryByTestId('summary-pill')).toBeNull();
    expect(screen.queryByTestId('summary-pill-away')).toBeNull();
    expect(screen.getByTestId('jump-unread')).toBeTruthy();
    keyboard('keyboardWillShow', 336);
    expect(screen.queryByTestId('jump-unread')).toBeNull();
    keyboard('keyboardWillHide', 0);
    expect(screen.queryByTestId('summary-pill')).toBeNull();
    expect(screen.getByTestId('jump-unread')).toBeTruthy();
  });

  it('편 채로 자판이 올라오면 접힌다 — 보이지 않는 막이 글을 가리지 않는다', async () => {
    await stand();
    await unfold();
    keyboard('keyboardWillShow', 336);
    expect(screen.queryByTestId('summary-pill-away')).toBeNull();
    keyboard('keyboardWillHide', 0);
    expect(screen.getByTestId('summary-pill')).toBeTruthy();
    expect(screen.queryByTestId('summary-pill-body')).toBeNull();
    expect(screen.queryByTestId('summary-pill-away')).toBeNull();
  });

  it('방문이 바뀌면 접힌 채로 새 요약이 선다', async () => {
    const view = await stand();
    await unfold();
    view.rerender(<Room visitId="ch:-:9" />);
    expect(screen.getByTestId('summary-pill')).toBeTruthy();
    expect(screen.queryByTestId('summary-pill-body')).toBeNull();
  });

  it('동작 줄이기에서는 기다리지 않고 바뀐다', async () => {
    (AccessibilityInfo.isReduceMotionEnabled as jest.Mock).mockResolvedValue(true);
    await stand();
    fireEvent.press(screen.getByTestId('summary-pill-more'));
    fireEvent(screen.getByTestId('summary-pill-body'), 'contentSizeChange', 370, 120);
    expect(size().height).toBe(44 + 120);
    fireEvent.press(screen.getByTestId('summary-pill-away'));
    expect(screen.queryByTestId('summary-pill-body')).toBeNull();
  });
});
