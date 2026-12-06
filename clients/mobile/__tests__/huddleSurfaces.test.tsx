import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {ApiError, type Huddle, type JoinedHuddle} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, render, renderHook, screen} from '@testing-library/react-native';
import React from 'react';

import {createFakeHuddleRuntime} from '../measure/huddleFakeRuntime';
import {RECONNECT_WINDOW_MS} from '../src/features/huddle/callModel';
import {AudioRouteSheet} from '../src/features/huddle/AudioRouteSheet';
import {HuddleHost} from '../src/features/huddle/HuddleHost';
import {HuddleRecordRow} from '../src/features/huddle/HuddleRecordRow';
import {
  HuddleCallProvider,
  PARTICIPANT_REFRESH_MS,
  useHuddleCall,
  type HuddleCallApi,
  type HuddleCallValue,
} from '../src/features/huddle/huddleCallSession';
import {productionHuddleRuntime} from '../src/features/huddle/productionRuntime';
import {useHuddleHeaderSlot} from '../src/features/huddle/useHuddleHeaderSlot';

// =============================================================================
// 폰 허들 표면(#2768 1단계): 띠가 어디에 서는가 · 서버가 꺼졌거나 런타임이 없으면 0개 · 기록 글 카드와 한 줄 · 통화 화면의 낭독 이름.
// 진짜 부품이 가짜 런타임과 가짜 REST 위에서 선다.
// =============================================================================

const WS = 'ws-test';
const CH_A = 'cccccccc-0000-4000-8000-00000000000a';
const CH_B = 'cccccccc-0000-4000-8000-00000000000b';
const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
const PEER = 'aaaaaaaa-0000-4000-8000-000000000002';
const HUDDLE_ID = 'hhhhhhhh-0000-4000-8000-000000000001';

function roster(id: string, displayName: string): RosterMember {
  return {id, workspaceId: WS, kind: 'human', status: 'active', displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember;
}
const DIRECTORY = makeDirectory([roster(ME, '참가자1'), roster(PEER, '참가자2')]);

function huddle(channelId: string, count = 2): Huddle {
  return {
    id: HUDDLE_ID,
    workspaceId: WS,
    channelId,
    startedBy: ME,
    startedAtMs: Date.now() - 754_000,
    participants: [ME, PEER].slice(0, count).map((memberId, index) => ({memberId, displayName: `참가자${index + 1}`, joinedAtMs: 0})),
  };
}

function api(over: Partial<HuddleCallApi> = {}): HuddleCallApi {
  return {
    fetchActiveHuddle: jest.fn(async (_ws: string, channelId: string) => huddle(channelId)),
    startHuddle: jest.fn(async (_ws: string, channelId: string) => huddle(channelId, 1)),
    joinHuddle: jest.fn(async (_ws: string, _id: string): Promise<JoinedHuddle> => ({huddle: huddle(CH_A), livekitUrl: 'wss://call.test', token: 't', expiresAtMs: Date.now() + 600_000, ttlSeconds: 600})),
    leaveHuddle: jest.fn(async () => ({huddle: huddle(CH_A, 1), ended: false})),
    ...over,
  };
}

const TITLES: Record<string, string> = {[CH_A]: '# 채널가', [CH_B]: '# 채널나'};

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function Provider({runtime, testApi, children}: {runtime: ReturnType<typeof productionHuddleRuntime>; testApi: HuddleCallApi; children: React.ReactNode}) {
  return (
    <HuddleCallProvider workspaceId={WS} runtime={runtime} api={testApi} channelTitle={id => TITLES[id] ?? ''}>
      {children}
    </HuddleCallProvider>
  );
}

function Capture({box}: {box: {value: HuddleCallValue | null}}) {
  box.value = useHuddleCall();
  return null;
}

function mountHost(openChannelId: string | null, runtime: ReturnType<typeof productionHuddleRuntime>, testApi = api()) {
  const box: {value: HuddleCallValue | null} = {value: null};
  render(
    <Provider runtime={runtime} testApi={testApi}>
      <Capture box={box} />
      <HuddleHost openChannelId={openChannelId} selfMemberId={ME} directory={DIRECTORY} onOpenChannel={jest.fn()} openSettings={jest.fn()} />
    </Provider>,
  );
  return {get: () => box.value as HuddleCallValue, api: testApi};
}

describe('통화 띠는 그 대화에는 안 서고 다른 곳에 선다', () => {
  afterEach(cleanup);

  async function joinChannelA(fake = createFakeHuddleRuntime()) {
    const host = mountHost(CH_B, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    return host;
  }

  it('다른 대화(B)에서는 띠가 서고 채널 이름과 지난 시간 · 인원을 말한다', async () => {
    await joinChannelA();
    expect(screen.getByTestId('huddle-band')).toBeTruthy();
    expect(screen.getByText('# 채널가')).toBeTruthy();
    expect(screen.getByText(/12:3\d · 2명/)).toBeTruthy();
    // 마이크 · 나가기는 띠에서 바로.
    expect(screen.getByTestId('huddle-band-mic')).toBeTruthy();
    expect(screen.getByTestId('huddle-band-leave')).toBeTruthy();
  });

  it('통화가 열린 그 대화(A)에서는 띠가 없다 — 머리의 칩이 말한다', async () => {
    const fake = createFakeHuddleRuntime();
    const host = mountHost(CH_A, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    expect(host.get().call?.phase).toBe('joined');
    expect(screen.queryByTestId('huddle-band')).toBeNull();
  });

  it('홈(열린 대화 없음)에서도 선다', async () => {
    const fake = createFakeHuddleRuntime();
    const host = mountHost(null, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    expect(screen.getByTestId('huddle-band')).toBeTruthy();
  });

  it('끊김은 「다시 참가」, 연결 중은 「취소」를 띠가 준다', async () => {
    const fake = createFakeHuddleRuntime({autoConnect: false});
    const host = mountHost(CH_B, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    expect(screen.getByTestId('huddle-band-cancel')).toBeTruthy();
    await act(async () => {
      fake.release();
    });
    await flush();
    await act(async () => fake.drop());
    await flush();
    expect(screen.getByTestId('huddle-band-rejoin')).toBeTruthy();
  });

  it('띠를 누르면 통화 화면이 열리고 얼굴 칸의 낭독 이름이 상태를 말한다', async () => {
    const fake = createFakeHuddleRuntime();
    const host = await joinChannelA(fake);
    await act(async () => fake.peers([{identity: PEER, speaking: true, micOn: true}]));
    fireEvent.press(screen.getByTestId('huddle-band-open'));
    await flush();
    expect(host.get().callOpen).toBe(true);
    expect(screen.getByTestId('huddle-call-screen').props.accessibilityViewIsModal).toBe(true);
    // 나는 「나」로, 말하는 사람은 「말하는 중」으로 읽힌다.
    expect(screen.getByTestId(`huddle-call-face-${ME}`).props.accessibilityLabel).toBe('참가자1, 나');
    expect(screen.getByTestId(`huddle-call-face-${PEER}`).props.accessibilityLabel).toBe('참가자2, 말하는 중');
    expect(screen.getAllByTestId('huddle-call-ring')).toHaveLength(1);
    // 단추 넷의 낭독 이름.
    expect(screen.getByTestId('huddle-call-mic').props.accessibilityLabel).toBe('마이크 끄기');
    expect(screen.getByTestId('huddle-call-leave').props.accessibilityLabel).toBe('허들 나가기');
  });

  it('H-1 ①: 통화 화면이 열린 채 15초 끊김(lost)이 되면 열림을 내리고 띠의 「다시 참가」가 보인다', async () => {
    jest.useFakeTimers();
    try {
      const fake = createFakeHuddleRuntime();
      const host = await joinChannelA(fake);
      fireEvent.press(screen.getByTestId('huddle-band-open'));
      await flush();
      expect(host.get().callOpen).toBe(true);
      await act(async () => fake.reconnecting());
      await act(async () => {
        jest.advanceTimersByTime(RECONNECT_WINDOW_MS);
      });
      await flush();
      expect(host.get().call?.phase).toBe('lost');
      expect(host.get().callOpen).toBe(false);
      expect(screen.getByTestId('huddle-band-rejoin')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('H-1 ②: 통화 화면이 열린 채 lost가 된 뒤 카드의 「참가」를 누르면 연결 중 띠(「취소」)가 선다', async () => {
    const fake = createFakeHuddleRuntime({autoConnect: false});
    const testApi = api();
    const record = huddleRecordOf({
      type: 'system',
      state: 'sent',
      props: {
        kind: 'huddle',
        v: 1,
        huddle_id: HUDDLE_ID,
        state: 'live',
        started_by: ME,
        started_at: '2026-12-06T01:00:00Z',
        ended_at: null,
        duration_s: null,
        participant_count: 1,
        participant_ids: [ME],
      },
    })!;
    const box: {value: HuddleCallValue | null} = {value: null};
    render(
      <Provider runtime={fake.runtime} testApi={testApi}>
        <Capture box={box} />
        <HuddleHost openChannelId={CH_B} selfMemberId={ME} directory={DIRECTORY} onOpenChannel={jest.fn()} openSettings={jest.fn()} />
        <HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    await act(async () => {
      fake.release();
    });
    await flush();
    fireEvent.press(screen.getByTestId('huddle-band-open'));
    await flush();
    expect(box.value!.callOpen).toBe(true);
    await act(async () => fake.drop());
    await flush();
    expect(box.value!.call?.phase).toBe('lost');

    fireEvent.press(screen.getByTestId('huddle-record-join'));
    await flush();
    expect(box.value!.call?.phase).toBe('connecting');
    expect(box.value!.callOpen).toBe(false);
    expect(screen.getByTestId('huddle-band-cancel')).toBeTruthy();
  });

  it('M-7: 소리 시트를 연 채 통화가 끝나면 열림이 내려가, 다음 통화에서 저절로 뜨지 않는다', async () => {
    const fake = createFakeHuddleRuntime();
    const host = await joinChannelA(fake);
    fireEvent.press(screen.getByTestId('huddle-band-open'));
    await flush();
    fireEvent.press(screen.getByTestId('huddle-call-sound'));
    await flush();
    expect(screen.getByTestId('huddle-route-sheet')).toBeTruthy();

    await act(async () => {
      await host.get().leave();
    });
    await flush();
    expect(screen.queryByTestId('huddle-route-sheet')).toBeNull();

    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    expect(host.get().call?.phase).toBe('joined');
    expect(screen.queryByTestId('huddle-route-sheet')).toBeNull();
  });

  it('M-5: lost 동안 주기 읽기가 이어져 허들이 끝나면 띠가 스스로 걷힌다', async () => {
    jest.useFakeTimers();
    try {
      const fake = createFakeHuddleRuntime();
      let active: Huddle | null = huddle(CH_A);
      const testApi = api({
        fetchActiveHuddle: jest.fn(async () => active),
      });
      const host = mountHost(CH_B, fake.runtime, testApi);
      await act(async () => {
        void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
      });
      await flush();
      await act(async () => fake.drop());
      await flush();
      expect(host.get().call?.phase).toBe('lost');
      expect(screen.getByTestId('huddle-band-rejoin')).toBeTruthy();

      active = null;
      await act(async () => {
        jest.advanceTimersByTime(PARTICIPANT_REFRESH_MS);
      });
      await flush();
      expect(host.get().call).toBeNull();
      expect(screen.queryByTestId('huddle-band')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('L-3: 알림 줄은 VoiceOver 낭독 동작(dismiss)으로도 걷을 수 있다', async () => {
    const fake = createFakeHuddleRuntime();
    const testApi = api({
      joinHuddle: jest.fn(async () => {
        throw new ApiError(409, 'full', 'huddle_full');
      }),
    });
    const host = mountHost(CH_B, fake.runtime, testApi);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    const notice = screen.getByTestId('huddle-notice');
    expect(notice.props.accessibilityActions).toEqual([{name: 'dismiss', label: '닫기'}]);
    fireEvent(notice, 'accessibilityAction', {nativeEvent: {actionName: 'dismiss'}});
    await flush();
    expect(screen.queryByTestId('huddle-notice')).toBeNull();
  });
});

describe('서버가 허들을 안 켰거나 런타임이 없으면 단추 · 띠 · 참가 단추가 0개다', () => {
  afterEach(cleanup);

  it('런타임 없음(1단계의 실제 앱): 머리 자리는 undefined, 띠 · 알림 · 통화 화면 없음, 서버에 읽기도 하지 않는다', async () => {
    const testApi = api();
    const box: {slot: unknown} = {slot: 'unset'};
    function Probe() {
      box.slot = useHuddleHeaderSlot({channelId: CH_A, selfMemberId: ME});
      return null;
    }
    render(
      <Provider runtime={productionHuddleRuntime()} testApi={testApi}>
        <Probe />
        <HuddleHost openChannelId={null} selfMemberId={ME} directory={DIRECTORY} onOpenChannel={jest.fn()} />
      </Provider>,
    );
    await flush();
    expect(box.slot).toBeUndefined();
    expect(screen.queryByTestId('huddle-band')).toBeNull();
    expect(screen.queryByTestId('huddle-notice')).toBeNull();
    expect(screen.queryByTestId('huddle-call-screen')).toBeNull();
    expect(testApi.fetchActiveHuddle).not.toHaveBeenCalled();
  });

  it.each([404, 405, 501, 503])('서버가 %i로 답하면(허들 없음) 머리 자리는 undefined다', async status => {
    const fake = createFakeHuddleRuntime();
    const testApi = api({fetchActiveHuddle: jest.fn(async () => {
      throw new ApiError(status, 'off');
    })});
    const {result} = renderHook(() => useHuddleHeaderSlot({channelId: CH_A, selfMemberId: ME}), {
      wrapper: ({children}) => (
        <Provider runtime={fake.runtime} testApi={testApi}>
          {children}
        </Provider>
      ),
    });
    await flush();
    expect(testApi.fetchActiveHuddle).toHaveBeenCalled();
    expect(result.current).toBeUndefined();
  });

  async function slotWith(testApi: HuddleCallApi, args: Partial<Parameters<typeof useHuddleHeaderSlot>[0]> = {}) {
    const fake = createFakeHuddleRuntime();
    const hook = renderHook(() => useHuddleHeaderSlot({channelId: CH_A, selfMemberId: ME, ...args}), {
      wrapper: ({children}: {children: React.ReactNode}) => (
        <Provider runtime={fake.runtime} testApi={testApi}>
          {children}
        </Provider>
      ),
    });
    await flush();
    return hook.result;
  }

  const FULL_ROOM = Array.from({length: 15}, (_, i) => ({memberId: `aaaaaaaa-0000-4000-8000-0000000002${String(i).padStart(2, '0')}`, displayName: `참가자${i}`, joinedAtMs: 0}));

  it('허들이 서 있지 않으면 시작이다', async () => {
    const result = await slotWith(api({fetchActiveHuddle: jest.fn(async () => null)}));
    expect(result.current).toMatchObject({state: 'idle', label: '허들 시작'});
  });

  it('허들이 서 있으면 참가(인원)다', async () => {
    const result = await slotWith(api());
    expect(result.current).toMatchObject({state: 'open', count: 2, full: false});
  });

  it('15명이면 잠긴 참가다 — 눌러도 서버에 참가를 보내지 않는다', async () => {
    const join = jest.fn();
    const result = await slotWith(
      api({fetchActiveHuddle: jest.fn(async () => ({...huddle(CH_A), participants: FULL_ROOM})), joinHuddle: join}),
    );
    expect(result.current).toMatchObject({state: 'open', count: 15, full: true});
    await act(async () => {
      (result.current as {onPress: () => void}).onPress();
    });
    await flush();
    expect(join).not.toHaveBeenCalled();
  });

  it('에이전트 1:1에서는 허들 자리가 서지 않는다(에이전트는 소리에 들어오지 않는다)', async () => {
    const result = await slotWith(api(), {agentDm: true});
    expect(result.current).toBeUndefined();
  });

  it('오프라인이고 이 대화에 통화가 없으면 허들 자리가 서지 않는다', async () => {
    const result = await slotWith(api(), {offline: true});
    expect(result.current).toBeUndefined();
  });

  it('다른 통화 중에 누르면 한 번 묻고, 「그대로 있기」면 아무것도 바꾸지 않는다', async () => {
    const fake = createFakeHuddleRuntime();
    const confirm = jest.fn(async () => false);
    const testApi = api();
    const box: {slot: ReturnType<typeof useHuddleHeaderSlot>; call: HuddleCallValue | null} = {slot: undefined, call: null};
    function Probe() {
      box.slot = useHuddleHeaderSlot({channelId: CH_B, selfMemberId: ME, confirmSwitch: confirm});
      box.call = useHuddleCall();
      return null;
    }
    render(
      <Provider runtime={fake.runtime} testApi={testApi}>
        <Probe />
      </Provider>,
    );
    await flush();
    await act(async () => {
      void box.call!.startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    const joinsBefore = (testApi.joinHuddle as jest.Mock).mock.calls.length;
    await act(async () => {
      (box.slot as {onPress: () => void}).onPress();
    });
    await flush();
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({title: '지금 # 채널가 허들에 있어요. 옮길까요?'}));
    expect((testApi.joinHuddle as jest.Mock).mock.calls.length).toBe(joinsBefore);
    expect(box.call!.call?.channelId).toBe(CH_A);
  });
});

describe('대화 안 허들 기록 글', () => {
  afterEach(cleanup);

  const base = {kind: 'huddle', v: 1, huddle_id: HUDDLE_ID, started_by: ME, started_at: '2026-12-06T01:00:00Z', ended_at: null, duration_s: null, participant_count: 1, participant_ids: [ME]};
  const recordOf = (props: Record<string, unknown>) =>
    huddleRecordOf({type: 'system', state: 'sent', props})!;

  it('통화 중에는 카드(시작한 사람 · 지난 시간 · 인원) + 「참가」', async () => {
    const fake = createFakeHuddleRuntime();
    const record = recordOf({...base, state: 'live'});
    render(
      <Provider runtime={fake.runtime} testApi={api()}>
        <HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.getByTestId('huddle-record-live')).toBeTruthy();
    expect(screen.getByText('참가자1 님이 허들을 시작했어요')).toBeTruthy();
    expect(screen.getByTestId('huddle-record-join')).toBeTruthy();
  });

  it('M-2: 런타임이 없는 판에서도 읽기 전용 투영(4명)으로 지금 인원을 말하고 「참가」 단추는 0개다', async () => {
    const four = Array.from({length: 4}, (_, i) => ({
      memberId: `aaaaaaaa-0000-4000-8000-0000000004${String(i).padStart(2, '0')}`,
      displayName: `참가자${i + 1}`,
      joinedAtMs: 0,
    }));
    const record = recordOf({...base, state: 'live', participant_count: 1});
    render(
      <Provider
        runtime={productionHuddleRuntime()}
        testApi={api({fetchActiveHuddle: jest.fn(async () => ({...huddle(CH_A), participants: four}))})}>
        <HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.getByTestId('huddle-record-live')).toBeTruthy();
    expect(screen.getByText(/· 4명 참가 중/)).toBeTruthy();
    expect(screen.queryByTestId('huddle-record-join')).toBeNull();
  });

  it('M-2: 투영을 못 읽은 동안에는 오래된 시작 인원으로 떨어지지 않고 인원 문구를 말하지 않는다', async () => {
    const record = recordOf({...base, state: 'live', participant_count: 15});
    render(
      <Provider
        runtime={productionHuddleRuntime()}
        testApi={api({fetchActiveHuddle: jest.fn(async () => null)})}>
        <HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.getByTestId('huddle-record-live')).toBeTruthy();
    expect(screen.queryByText(/명/)).toBeNull();
    expect(screen.queryByTestId('huddle-record-full')).toBeNull();
    expect(screen.queryByTestId('huddle-record-join')).toBeNull();
  });

  it('투영이 이미 끝났다고 말하면(기록 글만 옛것) 참가 단추가 없다', async () => {
    const fake = createFakeHuddleRuntime();
    const record = recordOf({...base, state: 'live'});
    render(
      <Provider runtime={fake.runtime} testApi={api({fetchActiveHuddle: jest.fn(async () => null)})}>
        <HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.queryByTestId('huddle-record-join')).toBeNull();
  });

  it('15명이 찼으면 「참가」 대신 「가득 찼어요」(잠금)', async () => {
    const fake = createFakeHuddleRuntime();
    const many = Array.from({length: 15}, (_, i) => ({memberId: `aaaaaaaa-0000-4000-8000-0000000003${String(i).padStart(2, '0')}`, displayName: `참가자${i}`, joinedAtMs: 0}));
    const record = recordOf({...base, state: 'live'});
    render(
      <Provider runtime={fake.runtime} testApi={api({fetchActiveHuddle: jest.fn(async () => ({...huddle(CH_A), participants: many}))})}>
        <HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.queryByTestId('huddle-record-join')).toBeNull();
    expect(screen.getByTestId('huddle-record-full')).toBeTruthy();
  });

  it('끝나면 같은 글이 한 줄: 「허들 · 32분 · 참가자 4」', () => {
    const record = recordOf({...base, state: 'ended', ended_at: '2026-12-06T01:32:00Z', duration_s: 1920, participant_count: 4});
    render(<HuddleRecordRow record={record} channelId={CH_A} directory={DIRECTORY} />);
    expect(screen.getByText('허들 · 32분 · 참가자 4')).toBeTruthy();
    expect(screen.queryByTestId('huddle-record-live')).toBeNull();
  });
});

describe('소리 나갈 곳 시트', () => {
  afterEach(cleanup);

  it('셋 중 고른 줄에만 ✓가 서고, 고르면 알린다', async () => {
    jest.useFakeTimers();
    try {
      const onSelect = jest.fn();
      const onClose = jest.fn();
      render(<AudioRouteSheet route="speaker" onSelect={onSelect} onClose={onClose} />);
      expect(screen.getByTestId('huddle-route-speaker-check')).toBeTruthy();
      expect(screen.queryByTestId('huddle-route-iphone-check')).toBeNull();
      expect(screen.queryByTestId('huddle-route-bluetooth-check')).toBeNull();
      // 시트는 고른 뒤 닫히는 미끄러짐이 끝나야 행동을 부른다(`usePageSheetAction`).
      fireEvent.press(screen.getByTestId('huddle-route-bluetooth'));
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith('bluetooth');
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('고른 줄의 행동은 시트가 닫힌 뒤 한 번 불린다', async () => {
    jest.useFakeTimers();
    try {
      const onSelect = jest.fn();
      render(<AudioRouteSheet route="iphone" onSelect={onSelect} onClose={jest.fn()} />);
      fireEvent.press(screen.getByTestId('huddle-route-speaker'));
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith('speaker');
    } finally {
      jest.useRealTimers();
    }
  });
});
