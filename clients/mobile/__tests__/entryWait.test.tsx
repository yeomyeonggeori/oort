import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {WAIT_LEAVE_MS, WAIT_PLAY_MS, WAIT_SHOW_MS, WAIT_SLOW_MS} from '@momo/core/features/waiting/ladder';
import {WAIT_SIZE} from '@momo/core/features/waiting/roller';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {Dimensions} from 'react-native';

import {Timeline, type PillState} from '../src/features/conversation/Timeline';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {flat, HIDDEN, pass, setOnline} from './fixtures/waitWorld';

// =============================================================================
// 대화를 열 때와 지난 글을 받을 때의 기다림 (#8097, 확정 시안 logo-motion B). 차례의 시각은 코어의 시험(`waiting/ladder.test`)이 재고, 여기는 그 차례가 대화 화면의
// 진짜 상태(받는 중 → 앉는 중 → 다 됨 · 실패 · 끊김)에 바르게 걸렸는지 잰다.
//
// red proof (이 파일이 지키는 것)
//   - 0.3초를 기다리지 않고 세우면 → 「0.3초 안에 열리면」이 붉다
//   - 받는 중과 앉는 중이 로더를 따로 세우면 → 「같은 그림 하나」가 붉다
//   - 로더가 물러날 때까지 글을 가리면 → 「준비된 글을 붙들지 않는다」가 붉다
//   - 끊긴 읽기를 실패로 그리거나 붙은 뒤 다시 읽지 않으면 → 「끊긴 채 열면」이 붉다
//   - 다시 기다릴 때 옛 기다림을 이어 쓰면 → 「다시 시도」가 붉다
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE_MS = 1_700_000_000_000;
const person = (id: string, displayName: string) =>
  ({id, displayName, workspaceId: 'ws', kind: 'human', status: 'active', handle: displayName, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as unknown as RosterMember;
const DIRECTORY = makeDirectory([person(SELF, '이도현'), person(OTHER, '박서연')]);
const HISTORY = Array.from({length: 8}, (_, at): Message => ({
  id: `msg-${at + 1}`, channelId: 'ch', seq: at + 1, hlcTs: at + 1, hlcCount: 0, authorMemberId: OTHER, type: 'text', body: `${at + 1}번째 메시지`, state: 'sent', createdAtMs: BASE_MS + at * 1000,
}));

const pills: React.MutableRefObject<PillState | null> = {current: null};
const retry = jest.fn();
type Props = Partial<React.ComponentProps<typeof Timeline>>;
const conversation = (props: Props) => (
  <Timeline messages={[]} directory={DIRECTORY} status="loading" myMemberId={SELF} nowMs={BASE_MS} channelId="ch" lastReadSeq={8} unreadCount={0} jumpPills pillsRef={pills} onRetry={retry} {...props} />
);
const FILLED: Props = {status: 'ready', messages: HISTORY};

const cometto = () => screen.queryByTestId('timeline-cometto', HIDDEN);
const list = () => screen.getByTestId('timeline-list');
/** 목록이 끝에 닿았다고 보고한다: 앉는 중이 끝나는 조건이다. */
async function settle(): Promise<void> {
  fireEvent(list(), 'contentSizeChange', 390, 4000);
  fireEvent.scroll(list(), {nativeEvent: {contentOffset: {y: 3200}, contentSize: {height: 4000, width: 390}, layoutMeasurement: {height: 800, width: 390}}});
  for (let waited = 0; waited < 300 && screen.queryByTestId('timeline-entry-veil') !== null; waited += 10) await pass(10);
  expect(screen.queryByTestId('timeline-entry-veil')).toBeNull();
}

let release = () => {};
beforeEach(async () => {
  installAppClock();
  release = await pinReduceMotion(false);
  retry.mockClear();
  pills.current = null;
});
afterEach(() => {
  cleanup();
  release();
  jest.useRealTimers();
});

describe('대화를 열 때', () => {
  it('0.3초 안에 열리면 로더를 한 번도 보지 않는다', async () => {
    const {rerender} = render(conversation({}));
    await pass(120);
    rerender(conversation(FILLED));
    await settle();
    expect(cometto()).toBeNull();
    await pass(WAIT_SLOW_MS);
    expect(cometto()).toBeNull();
  });

  it('0.3초를 넘기면 창의 한가운데에 코메토 하나가 서고, 받는 중에서 앉는 중으로 넘어가도 같은 그림 하나다', async () => {
    const {rerender} = render(conversation({}));
    await pass(WAIT_SHOW_MS - 20);
    expect(cometto()).toBeNull();
    await pass(40);
    const first = cometto();
    expect(first).not.toBeNull();
    expect(flat(screen.getByTestId('timeline-wait').props.style).top).toBe((Dimensions.get('window').height - WAIT_SIZE.hero) / 2);
    rerender(conversation(FILLED));
    expect(screen.getByTestId('timeline-entry-veil')).toBeTruthy();
    expect(cometto()).toBe(first);
    expect(screen.getAllByTestId('timeline-cometto', HIDDEN)).toHaveLength(1);
  });

  it('준비된 글을 붙들지 않는다: 글은 그 자리에서 바로 서서 눌리고, 로더는 그 위에서 0.3초 안에 사라진다', async () => {
    const {rerender} = render(conversation({}));
    await pass(1_000);
    rerender(conversation(FILLED));
    await settle();
    expect(flat(list().props.style).opacity).not.toBe(0);
    expect(cometto()!.props.pointerEvents).toBe('none');
    await pass(WAIT_LEAVE_MS + 20);
    expect(cometto()).toBeNull();
  });

  it('오래 걸리면 「연결이 느려요」라고 말한다', async () => {
    render(conversation({}));
    await pass(WAIT_PLAY_MS + WAIT_SHOW_MS);
    expect(screen.queryByText('연결이 느려요')).toBeNull();
    await pass(WAIT_SLOW_MS - WAIT_PLAY_MS);
    expect(screen.getByText('연결이 느려요')).toBeTruthy();
  });

  it('끊긴 채 열면 실패라고 하지 않고 기다리다가, 붙으면 스스로 다시 읽는다', async () => {
    const {rerender} = render(conversation({}));
    await setOnline(false);
    rerender(conversation({status: 'error'}));
    expect(screen.queryByTestId('timeline-error')).toBeNull();
    await pass(WAIT_SHOW_MS + 20);
    expect(screen.getByText('오프라인이에요')).toBeTruthy();
    expect(screen.getByText('연결되면 자동으로 이어져요.')).toBeTruthy();
    expect(retry).not.toHaveBeenCalled();

    await setOnline(true);
    expect(retry).toHaveBeenCalledTimes(1);
    // 다시 읽기가 서기 전에도 실패 화면이 끼지 않는다.
    expect(screen.queryByTestId('timeline-error')).toBeNull();
    rerender(conversation({}));
    expect(screen.getByText('다시 연결됐어요')).toBeTruthy();
    rerender(conversation(FILLED));
    await settle();
    await pass(WAIT_LEAVE_MS + 20);
    expect(cometto()).toBeNull();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('붙어 있는데 읽지 못한 것은 지금처럼 실패를 말하고, 다시 시도하면 새로 기다린다', async () => {
    const {rerender} = render(conversation({}));
    await pass(1_000);
    rerender(conversation({status: 'error'}));
    expect(screen.getByTestId('timeline-error')).toBeTruthy();
    expect(retry).not.toHaveBeenCalled();
    await pass(WAIT_LEAVE_MS + 20);
    expect(cometto()).toBeNull();
    rerender(conversation({}));
    await pass(WAIT_SHOW_MS + 20);
    expect(cometto()).not.toBeNull();
  });

  it('스레드 패널에는 코메토가 서지 않는다', async () => {
    render(conversation({jumpPills: false}));
    await pass(2_000);
    expect(cometto()).toBeNull();
    expect(screen.getByTestId('timeline-loading')).toHaveTextContent('대화를 불러오는 중이에요.', {exact: false});
  });
});

describe('지난 글을 이어 받을 때', () => {
  const older = () => screen.queryByTestId('timeline-older-cometto', HIDDEN);

  it('0.3초를 넘기면 목록 머리의 칸 안에 작은 코메토(38) 하나가 서고, 말하지 않는다', async () => {
    render(conversation({...FILLED, loadingOlder: true}));
    await settle();
    await pass(WAIT_SHOW_MS + 20);
    expect(within(screen.getByTestId('timeline-header')).getAllByTestId('timeline-older-cometto', HIDDEN)).toHaveLength(1);
    // 위아래로 당길 때와 같은 그림이다: 같은 크기로 앉아 흔들린다.
    expect(flat(screen.getByTestId('timeline-older-small', HIDDEN).props.style)).toMatchObject({width: 38, height: 38});
    expect(screen.getByTestId('timeline-older-small-seated', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('timeline-header').props.accessibilityLabel).toBe('대화를 불러오는 중이에요.');
    await pass(WAIT_SLOW_MS);
    expect(screen.queryByText('연결이 느려요')).toBeNull();
  });

  it('빨리 붙으면 아무것도 보이지 않는다', async () => {
    const {rerender} = render(conversation({...FILLED, loadingOlder: true}));
    await pass(WAIT_SHOW_MS - 40);
    expect(older()).toBeNull();
    rerender(conversation(FILLED));
    await pass(1_000);
    expect(older()).toBeNull();
  });
});
