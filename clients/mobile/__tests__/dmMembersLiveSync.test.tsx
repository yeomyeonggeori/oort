import {
  DM_MEMBERS_CHANGED_EVENT,
  readStateRailChannelName,
} from '@momo/core/features/inbox/serverInbox';
import {focusManager} from '@tanstack/react-query';
import type {Centrifuge} from 'centrifuge';
import {act, cleanup, screen, waitFor, within} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {createChannelRail} from '../src/realtime/channelRail';
import {
  COMETTO,
  HIDDEN,
  JIAN,
  launch,
  ME,
  openHome,
  ROUTE,
  rowIds,
  said,
  sent,
  world,
  type HomeWorld,
  type Room,
} from './fixtures/homeServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// =============================================================================
// #8126 — 개인 채널의 `dm.members.changed` 신호가 오면 새 구독을 만들지 않고 대화 목록을
// 250ms로 합쳐 다시 읽어, 목록 줄과 대화 머리의 대표 에이전트 얼굴 + 수가 그 자리에서 바뀐다.
// 되돌리면 빨개지는 줄: `channelRail.ts`의 `subscribeDmMembers` 또는 `DmMembersLiveSync.tsx`의
// 250ms 무효화 · 정리 · 백그라운드 가드를 빼면 아래 시험이 실패한다.
// =============================================================================

interface FakeSubscription {
  channel: string;
  options: unknown;
  state: string;
  subscribeCount: number;
  __emit: (event: string, ctx: unknown) => void;
  __subscribed: (options?: {recovered?: boolean}) => void;
}
interface FakeClient {
  subs: Map<string, FakeSubscription>;
  getSubscription: (name: string) => FakeSubscription | null;
}

const centrifugeMock = jest.requireMock('centrifuge') as {
  __clients: FakeClient[];
  __reset: () => void;
  Centrifuge: new (url: string, options: unknown) => Centrifuge;
};

const latestClient = () => centrifugeMock.__clients.at(-1) ?? null;
const personalSub = () => latestClient()?.getSubscription(readStateRailChannelName(ME)) ?? null;
const dmChanged = (channelId: string) => ({
  type: DM_MEMBERS_CHANGED_EVENT,
  payload: {channel_id: channelId},
});
const emitPersonal = async (...frames: unknown[]) => {
  await act(async () => {
    for (const data of frames) personalSub()!.__emit('publication', {data});
    await jest.advanceTimersByTimeAsync(400);
  });
};
const channelReads = (state: HomeWorld) => sent(state, 'GET', '/channels').length;

const DUO_ONE: Room = {
  id: 'dm-duo',
  kind: 'dm',
  admitted: true,
  others: [JIAN, ROUTE],
  said: said(ROUTE, '모두 48장이에요', 3),
};

function dmWorld(rooms: Room[] = [DUO_ONE]): HomeWorld {
  return world({
    rooms: rooms.map(room => ({...room})),
    seats: {
      [JIAN]: {handle: 'jian'},
      [ROUTE]: {handle: 'route'},
      [COMETTO]: {handle: 'cometto', defaultIdentity: true},
    },
  });
}

const inRow = (id: string) => within(screen.getByTestId(`home-row-${id}`, HIDDEN));
const head = () => within(screen.getByTestId('conversation-header', HIDDEN));
const tagCount = (at: {queryAllByTestId: typeof screen.queryAllByTestId}) =>
  at.queryAllByTestId('dm-agent-count', HIDDEN)[0]?.props.children ?? null;
const tagFace = (at: {queryAllByTestId: typeof screen.queryAllByTestId}) => {
  const tag = at.queryAllByTestId('dm-agent-tag', HIDDEN)[0];
  if (!tag) return null;
  const scoped = within(tag);
  if (scoped.queryByTestId('avatar-default-identity-badge', HIDDEN)) return 'mark';
  return scoped.queryByTestId('avatar-initial', HIDDEN)?.props.children ?? null;
};

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  installAppClock();
  centrifugeMock.__reset();
});

afterEach(() => {
  cleanup();
  act(() => focusManager.setFocused(undefined));
  jest.useRealTimers();
});

describe('레일: subscribeDmMembers는 개인 채널 구독을 나눠 쓴다 (#8126)', () => {
  const fakeClient = () =>
    new centrifugeMock.Centrifuge(
      'wss://example.test/connection/websocket',
      {},
    ) as unknown as Centrifuge & FakeClient;

  // 되돌리면 빨개지는 줄: `channelRail.ts`의 `subscribeDmMembers`에서 `readStateRailChannelName(memberId)` 공유 또는 `dmMembersChangedChannelId` 분기를 빼면 실패한다.
  it('개인 채널 구독 수가 늘지 않고, 맞는 신호만 넘기며, 떼면 멈춘다', () => {
    const client = fakeClient();
    const rail = createChannelRail(() => client);
    const personalFrames: unknown[] = [];
    const dmSignals: string[] = [];
    let resyncs = 0;

    const stopPersonal = rail.subscribePersonal!(ME, {
      onFrame: frame => personalFrames.push(frame),
      onResync: () => {},
    });
    const stopDm = rail.subscribeDmMembers!(ME, {
      onSignal: channelId => dmSignals.push(channelId),
      onResync: () => {
        resyncs += 1;
      },
    });

    const name = readStateRailChannelName(ME);
    expect([...client.subs.keys()]).toEqual([name]);
    expect(client.subs.get(name)?.subscribeCount).toBe(1);

    const sub = client.subs.get(name)!;
    sub.__emit('publication', {data: dmChanged('DM-DUO')});
    sub.__emit('publication', {data: {type: 'inbox_item.created', payload: {item_id: 'x1'}}});
    sub.__emit('publication', {data: {type: DM_MEMBERS_CHANGED_EVENT}});
    sub.__emit('publication', {data: DM_MEMBERS_CHANGED_EVENT});
    sub.__emit('publication', {data: null});
    expect(dmSignals).toEqual(['DM-DUO']);
    expect(personalFrames).toHaveLength(5);

    sub.__subscribed({recovered: false});
    expect(resyncs).toBe(1);

    stopDm();
    sub.__emit('publication', {data: dmChanged('DM-DUO')});
    expect(dmSignals).toEqual(['DM-DUO']);
    expect(client.subs.size).toBe(1);

    stopPersonal();
    expect(client.subs.size).toBe(0);
  });
});

describe('DmMembersLiveSync (#8126)', () => {
  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 250ms 타이머 합치기(`clearTimeout`)를 빼면 실패한다.
  it('신호 셋이 몰려도 목록 읽기는 한 번이고 개인 채널 구독 수는 늘지 않는다', async () => {
    const state = dmWorld();
    await openHome(state);
    await waitFor(() => expect(personalSub()).toBeTruthy());
    await waitFor(() => expect(rowIds()).toContain('dm-duo'));

    expect(personalSub()?.subscribeCount).toBe(1);
    const before = channelReads(state);
    await emitPersonal(dmChanged('DM-DUO'), dmChanged('DM-DUO'), dmChanged('DM-NEW'));
    expect(channelReads(state)).toBe(before + 1);
  });

  // 되돌리면 빨개지는 줄: `channelRail.ts`의 `dmMembersChangedChannelId` 거르기를 빼면 다른 종류에도 목록을 다시 읽는다.
  it('다른 종류나 모양이 틀린 신호에는 목록을 다시 읽지 않는다', async () => {
    const state = dmWorld();
    await openHome(state);
    await waitFor(() => expect(personalSub()).toBeTruthy());
    await waitFor(() => expect(rowIds()).toContain('dm-duo'));

    const before = channelReads(state);
    await emitPersonal(
      {type: 'read_state.updated'},
      {type: 'followed_unread.updated', payload: {channel_id: 'DM-DUO'}},
      {type: DM_MEMBERS_CHANGED_EVENT},
      DM_MEMBERS_CHANGED_EVENT,
      null,
    );
    expect(channelReads(state)).toBe(before);
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 정리 함수에서 `stop()` · `clearTimeout`이나 백그라운드 가드를 빼면 실패한다.
  it('부품을 떼거나 앱이 뒤에 있으면 더 읽지 않는다', async () => {
    const state = dmWorld();
    const view = await openHome(state);
    await waitFor(() => expect(personalSub()).toBeTruthy());
    await waitFor(() => expect(rowIds()).toContain('dm-duo'));

    // 앱이 뒤에 있는 동안에는 새로 읽지 않는다.
    act(() => focusManager.setFocused(false));
    const beforeBg = channelReads(state);
    await emitPersonal(dmChanged('DM-DUO'));
    expect(channelReads(state)).toBe(beforeBg);

    // 앞으로 돌아온 뒤 신호를 보내고 바로 언마운트하면 남은 타이머도 거둬 더 읽지 않는다.
    act(() => focusManager.setFocused(true));
    const beforeUnmount = channelReads(state);
    act(() => personalSub()!.__emit('publication', {data: dmChanged('DM-DUO')}));
    view.unmount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(500);
    });
    expect(channelReads(state)).toBe(beforeUnmount);
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `workspaceKeys.channels(workspaceId)` 무효화를 빼면 홈 줄과 대화 머리가 옛 값에 머문다.
  it('신호 뒤 새 목록으로 홈 목록 줄이 읽는 이름이 다시 열지 않고 바뀐다. 얼굴과 수는 서지 않는다', async () => {
    const state = dmWorld();
    await openHome(state);
    await waitFor(() => expect(personalSub()).toBeTruthy());
    await waitFor(() => expect(rowIds()).toContain('dm-duo'));

    const spoken = () => String(screen.getByTestId('home-row-dm-duo', HIDDEN).props.accessibilityLabel);
    expect(spoken()).toContain('백지안, 배송 길잡이 함께');
    expect(tagCount(inRow('dm-duo'))).toBeNull();

    // 코메토(기본 신원)가 들어왔다: 화면을 다시 열지 않고 신호만으로 읽는 이름이 바뀐다.
    state.rooms[0].others = [JIAN, ROUTE, COMETTO];
    await emitPersonal(dmChanged('DM-DUO'));
    await waitFor(() => expect(spoken()).toContain('백지안, 배송 길잡이, 코메토 함께'));

    // 모든 에이전트가 나가면 사람의 이름만 읽는다.
    state.rooms[0].others = [JIAN];
    await emitPersonal(dmChanged('DM-DUO'));
    await waitFor(() => expect(spoken()).not.toContain('함께'));
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `workspaceKeys.channels(workspaceId)` 무효화를 빼면 대화 머리가 옛 값에 머문다.
  it('신호 뒤 새 목록으로 대화 머리의 대표 에이전트 얼굴 + 수가 다시 열지 않고 바뀐다', async () => {
    const state = dmWorld();
    launch(state, {conversation: {channelId: 'dm-duo', title: '백지안'}});
    await waitFor(() => expect(personalSub()).toBeTruthy());
    await waitFor(() => expect(tagCount(head())).toBe(1));
    expect(tagFace(head())).toBe('배');
    expect(head().getByTestId('dm-agents-button', HIDDEN).props.accessibilityLabel).toBe('에이전트 1');

    state.rooms[0].others = [JIAN, ROUTE, COMETTO];
    await emitPersonal(dmChanged('DM-DUO'));
    await waitFor(() => expect(tagCount(head())).toBe(2));
    expect(tagFace(head())).toBe('mark');
    expect(head().getByTestId('dm-agents-button', HIDDEN).props.accessibilityLabel).toBe('에이전트 2');

    state.rooms[0].others = [JIAN];
    await emitPersonal(dmChanged('DM-DUO'));
    await waitFor(() => expect(head().queryByTestId('dm-agents-button', HIDDEN)).toBeNull());
    expect(tagCount(head())).toBeNull();
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `joinedOnce` 건너뛰기나 `onResync` 다시 읽기를 빼면 첫 연결에 읽거나 재연결 때 안 읽는다.
  it('처음 붙을 때는 목록을 두 번 읽지 않고, 다시 붙은 뒤에는 한 번 읽는다', async () => {
    const state = dmWorld();
    await openHome(state);
    await waitFor(() => expect(personalSub()).toBeTruthy());
    await waitFor(() => expect(rowIds()).toContain('dm-duo'));

    const before = channelReads(state);
    await act(async () => {
      personalSub()!.__subscribed({recovered: false});
      await jest.advanceTimersByTimeAsync(400);
    });
    expect(channelReads(state)).toBe(before);

    await act(async () => {
      personalSub()!.__subscribed({recovered: false});
      await jest.advanceTimersByTimeAsync(400);
    });
    expect(channelReads(state)).toBe(before + 1);
  });
});
