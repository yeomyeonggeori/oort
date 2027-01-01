import {contrast} from '@momo/core/design/color';
import {MODES, THEME_IDS} from '@momo/core/design/themes';
import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {ApiError, type Huddle, type JoinedHuddle} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, render, renderHook, screen, within} from '@testing-library/react-native';
import React, {useCallback, useState} from 'react';
import {Alert, StyleSheet, Text, View} from 'react-native';

import {createFakeHuddleRuntime} from '../measure/huddleFakeRuntime';
import {ScreenHeader} from '../src/design/atoms';
import {FixedScheme} from '../src/design/theme';
import {lightPalette, paletteFrom, space} from '../src/design/tokens';
import {
  TopBandInsetProvider,
  TopBandSpacer,
  TopBandSurfaceScope,
  useReportHeaderHeight,
  useTopBandClearance,
} from '../src/design/topBandInset';
import {Timeline} from '../src/features/conversation/Timeline';
import {CONV} from '../src/features/conversation/convDesign';
import {RECONNECT_WINDOW_MS, bandShownFor} from '../src/features/huddle/callModel';
import {AudioRouteSheet} from '../src/features/huddle/AudioRouteSheet';
import {BAND} from '../src/features/huddle/HuddleBand';
import {
  HuddleHost,
  huddleBandClearance,
  huddleTopHostShown,
} from '../src/features/huddle/HuddleHost';
import {HuddleRecordRow} from '../src/features/huddle/HuddleRecordRow';
import {
  HuddleCallProvider,
  PARTICIPANT_REFRESH_MS,
  useHuddleCall,
  type HuddleCallApi,
  type HuddleCallValue,
} from '../src/features/huddle/huddleCallSession';
import {productionHuddleRuntime} from '../src/features/huddle/productionRuntime';
import {PROJECTION_REFRESH_MS} from '../src/features/huddle/useChannelHuddle';
import {useHuddleHeaderSlot} from '../src/features/huddle/useHuddleHeaderSlot';
import {RoomDoorContext} from '../src/features/conversation/roomDoor';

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

  it.each([['없는', null], ['있는', huddle(CH_A, 2)]])('새 말을 받지 않는 1:1에서는 시작도 참가도 흐리고 안 눌린다. 이미 들어가 있는 통화는 그대로다 — 허들이 %s 방 (ADR-0241 D6)', async (_name, active) => {
    const shut = {locked: true, blockedPeerId: null, waiting: false, releasing: false, noteNewest() {}};
    const fake = createFakeHuddleRuntime();
    const testApi = api({fetchActiveHuddle: jest.fn(async () => active)});
    const box: {slot: ReturnType<typeof useHuddleHeaderSlot>; call: HuddleCallValue | null} = {slot: undefined, call: null};
    const Probe = () => {
      box.slot = useHuddleHeaderSlot({channelId: CH_A, selfMemberId: ME});
      box.call = useHuddleCall();
      return null;
    };
    render(<Provider runtime={fake.runtime} testApi={testApi}><RoomDoorContext.Provider value={shut}><Probe /></RoomDoorContext.Provider></Provider>);
    await flush();
    expect(box.slot).toMatchObject({state: 'idle', label: '허들 시작', disabled: true});
    await act(async () => (box.slot as {onPress: () => void}).onPress());
    await flush();
    expect([testApi.startHuddle, testApi.joinHuddle].map(ask => (ask as jest.Mock).mock.calls.length)).toEqual([0, 0]);
    if (active !== null) {
      await act(async () => { void box.call!.startOrJoin(CH_A, active); });
      await flush();
      expect(box.slot).toMatchObject({state: 'joined'});
    }
  });

  it('허들이 서 있지 않으면 시작이다', async () => {
    const result = await slotWith(api({fetchActiveHuddle: jest.fn(async () => null)}));
    expect(result.current).toMatchObject({state: 'idle', label: '허들 시작'});
  });

  it('한 번 준비된 대화(허들 없음)를 다시 읽는 동안 같은 idle 자리 · 모양을 지키고 누름만 막으며 까닭을 말한다 (#6545)', async () => {
    jest.useFakeTimers();
    try {
      let resolveRefresh: ((h: Huddle | null) => void) | null = null;
      let calls = 0;
      const startHuddle = jest.fn(async (_ws: string, channelId: string) => huddle(channelId, 1));
      const fetchActiveHuddle = jest.fn(() => {
        calls += 1;
        if (calls === 1) return Promise.resolve(null);
        return new Promise<Huddle | null>(resolve => {
          resolveRefresh = resolve;
        });
      });
      const result = await slotWith(api({fetchActiveHuddle, startHuddle}));
      expect(result.current).toMatchObject({state: 'idle', label: '허들 시작'});
      expect((result.current as {disabled?: boolean}).disabled).toBeUndefined();

      // 주기 재조회 시작: 응답 전 동안에도 undefined로 사라지지 않고 idle 자리를 유지하며 누름만 막는다.
      await act(async () => {
        jest.advanceTimersByTime(PROJECTION_REFRESH_MS);
      });
      expect(calls).toBe(2);
      expect(result.current).toMatchObject({
        state: 'idle',
        label: '허들 다시 확인 중',
        busy: true,
        disabled: true,
      });
      await act(async () => {
        (result.current as {onPress: () => void}).onPress();
      });
      await flush();
      expect(startHuddle).not.toHaveBeenCalled();

      // 재조회가 빈 결과로 끝나면 다시 시작 가능으로 돌아온다.
      await act(async () => {
        resolveRefresh?.(null);
      });
      await flush();
      expect(result.current).toMatchObject({state: 'idle', label: '허들 시작'});
      expect((result.current as {disabled?: boolean}).disabled).toBeUndefined();
      await act(async () => {
        (result.current as {onPress: () => void}).onPress();
      });
      await flush();
      expect(startHuddle).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      jest.useRealTimers();
    }
  });

  it('대조: 이미 허들이 서 있는 대화를 다시 읽는 동안에는 참가(open) 슬롯을 깜빡임 없이 유지한다 (#6545)', async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      const fetchActiveHuddle = jest.fn((_ws: string, channelId: string) => {
        calls += 1;
        if (calls === 1) return Promise.resolve(huddle(channelId, 2));
        return new Promise<Huddle | null>(() => {});
      });
      const result = await slotWith(api({fetchActiveHuddle}));
      expect(result.current).toMatchObject({state: 'open', count: 2, full: false});

      await act(async () => {
        jest.advanceTimersByTime(PROJECTION_REFRESH_MS);
      });
      expect(calls).toBe(2);
      expect(result.current).toMatchObject({state: 'open', count: 2, full: false});
    } finally {
      cleanup();
      jest.useRealTimers();
    }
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

describe('화면 검수 수리 회귀 (B1 · H1 · H2 · M1 · M2 · M3 · M4 · 2회차 H-1)', () => {
  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
  });

  const baseRecord = {
    kind: 'huddle',
    v: 1,
    huddle_id: HUDDLE_ID,
    started_by: ME,
    started_at: '2026-12-06T01:00:00Z',
    ended_at: null,
    duration_s: null,
    participant_count: 2,
    participant_ids: [ME, PEER],
  };
  const recordOf = (props: Record<string, unknown>) =>
    huddleRecordOf({type: 'system', state: 'sent', props})!;

  it('B1 ①: 띠가 선 상태에서 마이크 실패 안내는 띠 그릇 안 띠 바로 아래에 흐름으로 선다', async () => {
    const fake = createFakeHuddleRuntime({muteError: new Error('denied')});
    const host = mountHost(CH_B, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    fireEvent.press(screen.getByTestId('huddle-band-mic'));
    await flush();

    const bandHost = screen.getByTestId('huddle-band-host');
    const bandStyle = StyleSheet.flatten(bandHost.props.style);
    expect(bandStyle.gap).toBe(space.sm);

    const notice = within(bandHost).getByTestId('huddle-notice');
    const noticeStyle = StyleSheet.flatten(notice.props.style);
    expect(noticeStyle?.position).not.toBe('absolute');
    const noticeBlockStyle = StyleSheet.flatten(
      within(bandHost).getByTestId('huddle-notice-block').props.style,
    );
    expect(noticeBlockStyle.marginHorizontal).toBe(0);
    expect(noticeBlockStyle.marginVertical).toBe(0);
    expect(within(bandHost).getByTestId('huddle-band')).toBeTruthy();
  });

  it('B1 ②: 통화 화면이 열린 상태에서 마이크 실패 안내는 통화 화면 안(단추 줄 위)에 선다', async () => {
    const fake = createFakeHuddleRuntime({muteError: new Error('denied')});
    const host = mountHost(CH_B, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    fireEvent.press(screen.getByTestId('huddle-band-open'));
    await flush();
    fireEvent.press(screen.getByTestId('huddle-call-mic'));
    await flush();

    const callScreen = screen.getByTestId('huddle-call-screen');
    expect(within(callScreen).getByTestId('huddle-notice')).toBeTruthy();
    expect(screen.getAllByTestId('huddle-notice')).toHaveLength(1);
  });

  it('H2: 다른 채널 통화 중 카드 「참가」는 「옮길까요?」를 묻고, 취소하면 유지 · 옮기면 이동한다', async () => {
    const fake = createFakeHuddleRuntime();
    const HUDDLE_B = 'hhhhhhhh-0000-4000-8000-000000000002';
    const huddleB: Huddle = {...huddle(CH_B, 2), id: HUDDLE_B};
    const testApi = api({
      fetchActiveHuddle: jest.fn(async (_ws, channelId) => (channelId === CH_B ? huddleB : huddle(CH_A, 2))),
      joinHuddle: jest.fn(async (_ws, id): Promise<JoinedHuddle> => ({
        huddle: id === HUDDLE_B ? huddleB : huddle(CH_A, 2),
        livekitUrl: 'wss://call.test',
        token: 't',
        expiresAtMs: Date.now() + 600_000,
        ttlSeconds: 600,
      })),
    });
    const recordB = recordOf({...baseRecord, huddle_id: HUDDLE_B, state: 'live'});
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const box: {value: HuddleCallValue | null} = {value: null};
    render(
      <Provider runtime={fake.runtime} testApi={testApi}>
        <Capture box={box} />
        <HuddleRecordRow record={recordB} channelId={CH_B} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    expect(box.value!.call?.channelId).toBe(CH_A);

    // 취소(그대로 있기) → 통화 유지
    fireEvent.press(screen.getByTestId('huddle-record-join'));
    await flush();
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0]?.[0]).toBe('지금 # 채널가 허들에 있어요. 옮길까요?');
    const buttons1 = alertSpy.mock.calls[0]?.[2] as Array<{text?: string; onPress?: () => void}>;
    await act(async () => {
      buttons1.find(b => b.text === '그대로 있기')?.onPress?.();
    });
    await flush();
    expect(box.value!.call?.channelId).toBe(CH_A);

    // 옮기기 → CH_B로 이동
    fireEvent.press(screen.getByTestId('huddle-record-join'));
    await flush();
    expect(alertSpy).toHaveBeenCalledTimes(2);
    const buttons2 = alertSpy.mock.calls[1]?.[2] as Array<{text?: string; onPress?: () => void}>;
    await act(async () => {
      buttons2.find(b => b.text === '옮기기')?.onPress?.();
    });
    await flush();
    expect(box.value!.call?.channelId).toBe(CH_B);
  });

  it('M4: 연결 중 띠는 설명 문장 대신 「연결 중」과 「취소」를 보여 준다', async () => {
    const fake = createFakeHuddleRuntime({autoConnect: false});
    const host = mountHost(CH_B, fake.runtime);
    await act(async () => {
      void host.get().startOrJoin(CH_A, huddle(CH_A, 1));
    });
    await flush();
    expect(screen.getByText('# 채널가')).toBeTruthy();
    expect(screen.getByText('연결 중')).toBeTruthy();
    expect(screen.getByTestId('huddle-band-cancel')).toBeTruthy();
    expect(screen.queryByText(/아직 소리가 없어요/)).toBeNull();
  });

  it('M2 ①: 가득 찬 카드는 「가득 찼어요」를 한 번만 말하고(잠긴 단추), 런타임이 있으면 단추만 잠긴다', async () => {
    const fake = createFakeHuddleRuntime();
    const many = Array.from({length: 15}, (_, i) => ({
      memberId: `aaaaaaaa-0000-4000-8000-0000000005${String(i).padStart(2, '0')}`,
      displayName: `참가자${i + 1}`,
      joinedAtMs: 0,
    }));
    const live = recordOf({...baseRecord, state: 'live'});
    render(
      <Provider runtime={fake.runtime} testApi={api({fetchActiveHuddle: jest.fn(async () => ({...huddle(CH_A), participants: many}))})}>
        <HuddleRecordRow record={live} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.getAllByText(/가득 찼어요/)).toHaveLength(1);
    expect(screen.getByTestId('huddle-record-full').props.accessibilityState?.disabled).toBe(true);
  });

  it('M2 ②: 런타임이 없는 15명 가득 찬 카드는 단추 없이 작은 글에만 「가득 찼어요」를 한 번 말한다', async () => {
    const many = Array.from({length: 15}, (_, i) => ({
      memberId: `aaaaaaaa-0000-4000-8000-0000000006${String(i).padStart(2, '0')}`,
      displayName: `참가자${i + 1}`,
      joinedAtMs: 0,
    }));
    const live = recordOf({...baseRecord, state: 'live'});
    render(
      <Provider runtime={productionHuddleRuntime()} testApi={api({fetchActiveHuddle: jest.fn(async () => ({...huddle(CH_A), participants: many}))})}>
        <HuddleRecordRow record={live} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    expect(screen.getAllByText(/가득 찼어요/)).toHaveLength(1);
    expect(screen.queryByTestId('huddle-record-full')).toBeNull();
    expect(screen.queryByTestId('huddle-record-join')).toBeNull();
  });

  it('M3 ①: 이미 그 통화에 있으면 카드에 「참가 중」을 보여 준다', async () => {
    const fake = createFakeHuddleRuntime();
    const live = recordOf({...baseRecord, state: 'live'});
    const box: {value: HuddleCallValue | null} = {value: null};
    render(
      <Provider runtime={fake.runtime} testApi={api()}>
        <Capture box={box} />
        <HuddleRecordRow record={live} channelId={CH_A} directory={DIRECTORY} />
      </Provider>,
    );
    await flush();
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    expect(screen.getByTestId('huddle-record-joined')).toBeTruthy();
    expect(screen.getByText('참가 중')).toBeTruthy();
  });

  it('M3 ②: 끝난 한 줄은 헤드폰 · 문구 · 얼굴(+N)을 웹과 같은 정보로 보여 준다', () => {
    const ended = recordOf({...baseRecord, state: 'ended', ended_at: '2026-12-06T01:32:00Z', duration_s: 1920, participant_count: 4});
    render(<HuddleRecordRow record={ended} channelId={CH_A} directory={DIRECTORY} />);
    expect(screen.getByTestId('huddle-record-ended-icon')).toBeTruthy();
    expect(screen.getByTestId('huddle-record-ended-faces')).toBeTruthy();
    expect(screen.getByText('허들 · 32분 · 참가자 4')).toBeTruthy();
    expect(screen.getByText('+2')).toBeTruthy();
  });

  it('M1: 밝은 화면 통화 화면의 단추 원과 「내 소리」 빈 칸이 시트 바탕과 3:1 이상 경계 대비를 가진다', async () => {
    const fake = createFakeHuddleRuntime();
    const box: {value: HuddleCallValue | null} = {value: null};
    render(
      <FixedScheme scheme="light">
        <Provider runtime={fake.runtime} testApi={api()}>
          <Capture box={box} />
          <HuddleHost openChannelId={CH_B} selfMemberId={ME} directory={DIRECTORY} onOpenChannel={jest.fn()} openSettings={jest.fn()} />
        </Provider>
      </FixedScheme>,
    );
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    fireEvent.press(screen.getByTestId('huddle-band-open'));
    await flush();

    const micCircle = screen.getByTestId('huddle-call-mic-circle');
    const micStyle = StyleSheet.flatten(micCircle.props.style);
    const micBoundary = String(micStyle.borderColor ?? micStyle.backgroundColor);
    expect(contrast(micBoundary, lightPalette.sheet)).toBeGreaterThanOrEqual(3);

    const track = screen.getByTestId('huddle-call-sound-track');
    const trackStyle = StyleSheet.flatten(track.props.style);
    const trackBoundary = String(trackStyle.borderColor ?? trackStyle.backgroundColor);
    expect(contrast(trackBoundary, lightPalette.sheet)).toBeGreaterThanOrEqual(3);

    // 모든 테마 × 모드에서 시트 위 경계 토큰 대비가 3:1 이상이다.
    for (const theme of THEME_IDS) {
      for (const mode of MODES) {
        const p = paletteFrom(theme, mode);
        expect(contrast(p.textFaint, p.sheet)).toBeGreaterThanOrEqual(3);
        expect(contrast(p.danger, p.sheet)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('H1 ①: 대화 화면에서 띠가 서면 목록 첫 줄(contentTopInset)이 띠 아래에서 시작하고, 띠가 걷히면 원래 자리로 돌아간다', async () => {
    const fake = createFakeHuddleRuntime();
    const box: {value: HuddleCallValue | null} = {value: null};

    function ConvHarness() {
      const huddleNow = useHuddleCall();
      box.value = huddleNow;
      const shown = huddleNow.call !== null && bandShownFor(huddleNow.call, CH_B);
      const clearance = huddleBandClearance(shown);
      const noop = useCallback(() => {}, []);
      return (
        <TopBandInsetProvider activeSurface="layer:conversation" clearance={clearance} onHeaderHeight={noop}>
          <TopBandSurfaceScope surfaceId="layer:conversation">
            <ConvListProbe />
          </TopBandSurfaceScope>
          <HuddleHost
            openChannelId={CH_B}
            selfMemberId={ME}
            directory={DIRECTORY}
            onOpenChannel={jest.fn()}
            headerHeight={CONV.headHeight}
          />
        </TopBandInsetProvider>
      );
    }

    function ConvListProbe() {
      const topClearance = useTopBandClearance();
      return (
        <Timeline
          messages={[
            {
              id: 'm1',
              channelId: CH_B,
              seq: 1,
              hlcTs: 1,
              hlcCount: 0,
              authorMemberId: ME,
              type: 'text',
              body: '목록 첫 줄',
              state: 'sent',
              createdAtMs: Date.now() - 60_000,
            },
          ]}
          directory={DIRECTORY}
          status="ready"
          myMemberId={ME}
          nowMs={Date.now()}
          contentTopInset={CONV.headHeight + topClearance}
        />
      );
    }

    render(
      <Provider runtime={fake.runtime} testApi={api()}>
        <ConvHarness />
      </Provider>,
    );
    await flush();

    const listBefore = StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle);
    expect(listBefore.paddingTop).toBe(CONV.headHeight);

    // 다른 채널(CH_A) 통화 시작 → CH_B 화면에 띠가 서고 목록 첫 줄이 띠 아래에서 시작
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    const bandStyle = StyleSheet.flatten(screen.getByTestId('huddle-band-host').props.style);
    const listWithBand = StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle);
    expect(Number(listWithBand.paddingTop)).toBe(CONV.headHeight + huddleBandClearance(true));
    expect(Number(listWithBand.paddingTop)).toBeGreaterThanOrEqual(Number(bandStyle.top) + BAND.height);

    // 통화 종료 → 띠가 걷히고 원래 자리로 복원
    await act(async () => {
      await box.value!.leave();
    });
    await flush();
    expect(screen.queryByTestId('huddle-band-host')).toBeNull();
    const listAfter = StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle);
    expect(listAfter.paddingTop).toBe(CONV.headHeight);
  });

  it('H1 ②: 홈 · 받은함의 측정된 머리 높이에 맞춰 띠가 서고, 띠가 서면 스페이서가 목록 첫 줄을 밀고 걷히면 사라진다', async () => {
    const fake = createFakeHuddleRuntime();
    const box: {value: HuddleCallValue | null; setTab?: (tab: 'tab:home' | 'tab:inbox') => void} = {value: null};

    function HomeHeaderProbe() {
      const onLayout = useReportHeaderHeight(58);
      return (
        <>
          <View onLayout={onLayout} testID="probe-home-header">
            <Text>홈</Text>
          </View>
          <TopBandSpacer />
        </>
      );
    }

    function ShellHarness() {
      const huddleNow = useHuddleCall();
      box.value = huddleNow;
      const [activeSurface, setActiveSurface] = useState<'tab:home' | 'tab:inbox'>('tab:inbox');
      box.setTab = setActiveSurface;
      const [headers, setHeaders] = useState<Record<string, number>>({});
      const onHeaderHeight = useCallback((id: string, h: number) => {
        setHeaders(prev => (prev[id] === h ? prev : {...prev, [id]: h}));
      }, []);
      const shown = huddleNow.call !== null && bandShownFor(huddleNow.call, null);
      const clearance = huddleBandClearance(shown);
      return (
        <TopBandInsetProvider activeSurface={activeSurface} clearance={clearance} onHeaderHeight={onHeaderHeight}>
          <TopBandSurfaceScope surfaceId="tab:home">
            <HomeHeaderProbe />
          </TopBandSurfaceScope>
          <TopBandSurfaceScope surfaceId="tab:inbox">
            <ScreenHeader title="받은함" titleTestID="probe-inbox-title" />
          </TopBandSurfaceScope>
          <HuddleHost
            openChannelId={null}
            selfMemberId={ME}
            directory={DIRECTORY}
            onOpenChannel={jest.fn()}
            headerHeight={headers[activeSurface] ?? CONV.headHeight}
          />
        </TopBandInsetProvider>
      );
    }

    render(
      <Provider runtime={fake.runtime} testApi={api()}>
        <ShellHarness />
      </Provider>,
    );
    await flush();

    // 홈 머리가 큰 글자 등으로 84pt로 측정됐다고 가정
    fireEvent(screen.getByTestId('probe-home-header'), 'layout', {nativeEvent: {layout: {height: 84}}});
    await flush();

    // 띠가 없을 때는 스페이서 없음
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();

    // 통화 시작 → 받은함(ScreenHeader 기본 56pt) 바로 아래에 띠가 서고 스페이서가 자리를 차지
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    const inboxBandTop = Number(StyleSheet.flatten(screen.getByTestId('huddle-band-host').props.style).top);
    expect(inboxBandTop).toBe(56 + space.sm);
    const spacer = screen.getByTestId('huddle-band-spacer');
    expect(StyleSheet.flatten(spacer.props.style).height).toBe(huddleBandClearance(true));
    expect(56 + Number(StyleSheet.flatten(spacer.props.style).height)).toBeGreaterThanOrEqual(inboxBandTop + BAND.height);

    // 홈 탭으로 전환 → 홈의 측정된 머리 높이(84pt) 아래로 띠가 이동
    await act(async () => {
      box.setTab?.('tab:home');
    });
    await flush();
    const homeBandTop = Number(StyleSheet.flatten(screen.getByTestId('huddle-band-host').props.style).top);
    expect(homeBandTop).toBe(84 + space.sm);

    // 통화 종료 → 스페이서 걷힘
    await act(async () => {
      await box.value!.leave();
    });
    await flush();
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();
  });

  it('2회차 H-1 ①: 띠와 알림이 함께 설 때 비켜 서기 값이 띠만 설 때보다 알림 높이만큼 커지고, 알림이 걷히면 띠만 설 때 값으로 돌아간다', async () => {
    const fake = createFakeHuddleRuntime({muteError: new Error('denied')});
    const box: {value: HuddleCallValue | null} = {value: null};

    function BandNoticeHarness() {
      const huddleNow = useHuddleCall();
      box.value = huddleNow;
      const [hostHeight, setHostHeight] = useState<number>(BAND.height);
      const shown = huddleTopHostShown(huddleNow, CH_B);
      const clearance = huddleBandClearance(shown, hostHeight);
      const noop = useCallback(() => {}, []);
      return (
        <TopBandInsetProvider activeSurface="layer:conversation" clearance={clearance} onHeaderHeight={noop}>
          <TopBandSurfaceScope surfaceId="layer:conversation">
            <BandNoticeListProbe />
          </TopBandSurfaceScope>
          <HuddleHost
            openChannelId={CH_B}
            selfMemberId={ME}
            directory={DIRECTORY}
            onOpenChannel={jest.fn()}
            headerHeight={CONV.headHeight}
            onBandHeightChange={setHostHeight}
          />
        </TopBandInsetProvider>
      );
    }

    function BandNoticeListProbe() {
      const topClearance = useTopBandClearance();
      return (
        <Timeline
          messages={[
            {
              id: 'm1',
              channelId: CH_B,
              seq: 1,
              hlcTs: 1,
              hlcCount: 0,
              authorMemberId: ME,
              type: 'text',
              body: '목록 첫 줄',
              state: 'sent',
              createdAtMs: Date.now() - 60_000,
            },
          ]}
          directory={DIRECTORY}
          status="ready"
          myMemberId={ME}
          nowMs={Date.now()}
          contentTopInset={CONV.headHeight + topClearance}
        />
      );
    }

    render(
      <Provider runtime={fake.runtime} testApi={api()}>
        <BandNoticeHarness />
      </Provider>,
    );
    await flush();

    // 1) 띠만 선 상태
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    const bandHost = screen.getByTestId('huddle-band-host');
    fireEvent(bandHost, 'layout', {nativeEvent: {layout: {height: BAND.height}}});
    await flush();
    const bandOnlyPadding = Number(
      StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle).paddingTop,
    );
    expect(bandOnlyPadding).toBe(CONV.headHeight + huddleBandClearance(true, BAND.height));

    // 2) 띠 위 마이크 실패 → 알림이 같은 그릇(huddle-band-host) 안에 서고, 측정 높이가 띠 + 틈 + 알림만큼 자람
    const noticeHeight = 56;
    const extraHeight = space.sm + noticeHeight;
    fireEvent.press(screen.getByTestId('huddle-band-mic'));
    await flush();
    const hostWithNotice = screen.getByTestId('huddle-band-host');
    expect(within(hostWithNotice).getByTestId('huddle-notice')).toBeTruthy();
    fireEvent(hostWithNotice, 'layout', {
      nativeEvent: {layout: {height: BAND.height + extraHeight}},
    });
    await flush();
    const withNoticePadding = Number(
      StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle).paddingTop,
    );
    expect(withNoticePadding).toBe(
      CONV.headHeight + huddleBandClearance(true, BAND.height + extraHeight),
    );
    expect(withNoticePadding - bandOnlyPadding).toBe(extraHeight);

    // 3) 알림을 닫으면 그릇이 띠 높이로 줄고 비켜 서기 값이 띠만 설 때로 돌아감
    fireEvent.press(screen.getByTestId('huddle-notice-block-dismiss'));
    await flush();
    expect(screen.queryByTestId('huddle-notice')).toBeNull();
    fireEvent(screen.getByTestId('huddle-band-host'), 'layout', {
      nativeEvent: {layout: {height: BAND.height}},
    });
    await flush();
    const afterDismissPadding = Number(
      StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle).paddingTop,
    );
    expect(afterDismissPadding).toBe(bandOnlyPadding);
  });

  it('2회차 H-1 ②: 띠 없이 알림만 설 때(가득 참) 비켜 서기 값이 0보다 크고, 알림이 걷히면 0으로 돌아간다', async () => {
    const fake = createFakeHuddleRuntime();
    const testApi = api({
      joinHuddle: jest.fn(async () => {
        throw new ApiError(409, 'full', 'huddle_full');
      }),
    });
    const box: {value: HuddleCallValue | null} = {value: null};

    function NoBandNoticeHarness() {
      const huddleNow = useHuddleCall();
      box.value = huddleNow;
      const [hostHeight, setHostHeight] = useState<number>(BAND.height);
      const shown = huddleTopHostShown(huddleNow, CH_B);
      const clearance = huddleBandClearance(shown, hostHeight);
      const noop = useCallback(() => {}, []);
      return (
        <TopBandInsetProvider activeSurface="tab:inbox" clearance={clearance} onHeaderHeight={noop}>
          <TopBandSurfaceScope surfaceId="tab:inbox">
            <ScreenHeader title="받은함" />
          </TopBandSurfaceScope>
          <HuddleHost
            openChannelId={CH_B}
            selfMemberId={ME}
            directory={DIRECTORY}
            onOpenChannel={jest.fn()}
            headerHeight={56}
            onBandHeightChange={setHostHeight}
          />
        </TopBandInsetProvider>
      );
    }

    render(
      <Provider runtime={fake.runtime} testApi={testApi}>
        <NoBandNoticeHarness />
      </Provider>,
    );
    await flush();
    expect(screen.queryByTestId('huddle-band-host')).toBeNull();
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();

    // 가득 참으로 참가 실패 → 띠는 없고 알림만 그릇에 섬
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 15));
    });
    await flush();
    const noticeHost = screen.getByTestId('huddle-band-host');
    expect(within(noticeHost).queryByTestId('huddle-band')).toBeNull();
    expect(within(noticeHost).getByTestId('huddle-notice')).toBeTruthy();
    const initialSpacer = Number(
      StyleSheet.flatten(screen.getByTestId('huddle-band-spacer').props.style).height,
    );
    expect(initialSpacer).toBeGreaterThan(0);

    // 실제 알림 높이(56pt)가 재어지면 그 높이 + 위아래 틈만큼 비켜 섬
    fireEvent(noticeHost, 'layout', {nativeEvent: {layout: {height: 56}}});
    await flush();
    const measuredSpacer = Number(
      StyleSheet.flatten(screen.getByTestId('huddle-band-spacer').props.style).height,
    );
    expect(measuredSpacer).toBe(huddleBandClearance(true, 56));
    expect(measuredSpacer).toBeGreaterThan(0);

    // 알림을 닫으면 그릇과 스페이서가 모두 걷힘(비켜 서기 0)
    fireEvent.press(screen.getByTestId('huddle-notice-block-dismiss'));
    await flush();
    expect(screen.queryByTestId('huddle-band-host')).toBeNull();
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();
  });

  it('2회차 H-1 ③: 통화가 열린 그 대화에서의 실패(띠 없음)도 알림 높이만큼 비켜 섰다가 걷히면 돌아간다', async () => {
    const fake = createFakeHuddleRuntime({muteError: new Error('denied')});
    const box: {value: HuddleCallValue | null} = {value: null};

    function SameChannelNoticeHarness() {
      const huddleNow = useHuddleCall();
      box.value = huddleNow;
      const [hostHeight, setHostHeight] = useState<number>(BAND.height);
      const shown = huddleTopHostShown(huddleNow, CH_A);
      const clearance = huddleBandClearance(shown, hostHeight);
      const noop = useCallback(() => {}, []);
      return (
        <TopBandInsetProvider activeSurface="layer:conversation" clearance={clearance} onHeaderHeight={noop}>
          <TopBandSurfaceScope surfaceId="layer:conversation">
            <TopBandSpacer />
          </TopBandSurfaceScope>
          <HuddleHost
            openChannelId={CH_A}
            selfMemberId={ME}
            directory={DIRECTORY}
            onOpenChannel={jest.fn()}
            headerHeight={CONV.headHeight}
            onBandHeightChange={setHostHeight}
          />
        </TopBandInsetProvider>
      );
    }

    render(
      <Provider runtime={fake.runtime} testApi={api()}>
        <SameChannelNoticeHarness />
      </Provider>,
    );
    await flush();

    // CH_A 대화 안에서 CH_A 통화 중 → 띠는 서지 않음
    await act(async () => {
      void box.value!.startOrJoin(CH_A, huddle(CH_A, 2));
    });
    await flush();
    expect(screen.queryByTestId('huddle-band-host')).toBeNull();
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();

    // 그 대화에서 마이크 실패 → 띠 없이 알림만 그릇에 서고 비켜 서기 값이 0보다 큼
    await act(async () => {
      await box.value!.toggleMicrophone();
    });
    await flush();
    const noticeHost = screen.getByTestId('huddle-band-host');
    expect(within(noticeHost).queryByTestId('huddle-band')).toBeNull();
    expect(within(noticeHost).getByTestId('huddle-notice')).toBeTruthy();
    fireEvent(noticeHost, 'layout', {nativeEvent: {layout: {height: 56}}});
    await flush();
    expect(
      Number(StyleSheet.flatten(screen.getByTestId('huddle-band-spacer').props.style).height),
    ).toBe(huddleBandClearance(true, 56));

    // 알림이 걷히면 비켜 서기 값도 0으로 돌아감
    fireEvent.press(screen.getByTestId('huddle-notice-block-dismiss'));
    await flush();
    expect(screen.queryByTestId('huddle-band-host')).toBeNull();
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();
  });
});
