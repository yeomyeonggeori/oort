import {ApiError, type Huddle, type JoinedHuddle} from '@momo/core/lib/api';
import {act, cleanup, render} from '@testing-library/react-native';
import React from 'react';

import {createFakeHuddleRuntime} from '../measure/huddleFakeRuntime';
import {RECONNECT_WINDOW_MS} from '../src/features/huddle/callModel';
import {
  PARTICIPANT_REFRESH_MS,
  HuddleCallProvider,
  useHuddleCall,
  type HuddleCallApi,
  type HuddleCallValue,
  type HuddleProjectionEvent,
} from '../src/features/huddle/huddleCallSession';
import {productionHuddleRuntime} from '../src/features/huddle/productionRuntime';

// =============================================================================
// 폰 허들 세션의 상태 전이 (#2768 1단계). 가짜 통화 런타임 + 가짜 REST 위에서 **진짜 공급자**가 돈다.
//   연결 중 → 참가 · 끊김 → 15초 → 「다시 참가」 · 15초 안에 돌아오면 그대로 · 듣기만 · 가득 참 거절 · 마지막 사람이 나가면 끝 · 취소 · 런타임 없음
// =============================================================================

const WS = 'ws-test';
const CH = 'cccccccc-0000-4000-8000-000000000001';
const SELF = 'aaaaaaaa-0000-4000-8000-000000000001';

function huddle(count: number, id = 'hhhhhhhh-0000-4000-8000-000000000001'): Huddle {
  return {
    id,
    workspaceId: WS,
    channelId: CH,
    startedBy: SELF,
    startedAtMs: Date.now(),
    participants: Array.from({length: count}, (_, index) => ({
      memberId: index === 0 ? SELF : `aaaaaaaa-0000-4000-8000-0000000000${String(index + 1).padStart(2, '0')}`,
      displayName: `참가자${index + 1}`,
      joinedAtMs: Date.now(),
    })),
  };
}

function joined(count: number): JoinedHuddle {
  return {huddle: huddle(count), livekitUrl: 'wss://call.test', token: 'token', expiresAtMs: Date.now() + 600_000, ttlSeconds: 600};
}

function fakeApi(over: Partial<HuddleCallApi> = {}): HuddleCallApi & {[K in keyof HuddleCallApi]: jest.Mock} {
  return {
    // 서 있는 허들은 같은 허들이다(끝났다고 답하면 통화가 닫힌다 — 아래 시험).
    fetchActiveHuddle: jest.fn(async () => huddle(2)),
    startHuddle: jest.fn(async () => huddle(1)),
    joinHuddle: jest.fn(async () => joined(2)),
    leaveHuddle: jest.fn(async () => ({huddle: huddle(1), ended: false})),
    ...over,
  } as never;
}

function mount(runtime: ReturnType<typeof createFakeHuddleRuntime>['runtime'] | null, api: HuddleCallApi) {
  const box: {value: HuddleCallValue | null} = {value: null};
  function Capture() {
    box.value = useHuddleCall();
    return null;
  }
  render(
    <HuddleCallProvider workspaceId={WS} runtime={runtime} api={api}>
      <Capture />
    </HuddleCallProvider>,
  );
  return {get: () => box.value as HuddleCallValue};
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('폰 허들 세션', () => {
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });

  it('연결 중이 먼저 서고, 붙으면 참가가 된다', async () => {
    const fake = createFakeHuddleRuntime({autoConnect: false});
    const api = fakeApi();
    const s = mount(fake.runtime, api);
    await act(async () => {
      void s.get().startOrJoin(CH, null);
    });
    await flush();
    expect(s.get().call?.phase).toBe('connecting');
    expect(api.startHuddle).toHaveBeenCalledWith(WS, CH);
    await act(async () => {
      fake.release();
    });
    await flush();
    expect(s.get().call).toMatchObject({channelId: CH, phase: 'joined', listenOnly: false, muted: false});
    expect(s.get().call?.huddle?.participants).toHaveLength(2);
  });

  it('끊기면 15초 동안 다시 연결하는 중이고, 안 되면 「다시 참가」(lost) — 소리와 서버 참가는 이미 걷혔다', async () => {
    jest.useFakeTimers();
    const fake = createFakeHuddleRuntime();
    const api = fakeApi();
    const s = mount(fake.runtime, api);
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    expect(s.get().call?.phase).toBe('joined');

    await act(async () => fake.reconnecting());
    expect(s.get().call?.phase).toBe('reconnecting');
    await act(async () => {
      jest.advanceTimersByTime(RECONNECT_WINDOW_MS - 1);
    });
    expect(s.get().call?.phase).toBe('reconnecting');
    expect(api.leaveHuddle).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    await flush();
    expect(s.get().call?.phase).toBe('lost');
    expect(fake.calls.disconnects).toBe(1);
    expect(api.leaveHuddle).toHaveBeenCalledTimes(1);

    // 「다시 참가」는 같은 채널로 새로 잇는다.
    await act(async () => {
      void s.get().rejoin();
    });
    await flush();
    expect(s.get().call?.phase).toBe('joined');
    expect(fake.calls.connects).toBe(2);
  });

  it('15초 안에 다시 붙으면 그대로 이어지고 서버 참가는 건드리지 않는다', async () => {
    jest.useFakeTimers();
    const fake = createFakeHuddleRuntime();
    const api = fakeApi();
    const s = mount(fake.runtime, api);
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    await act(async () => fake.reconnecting());
    await act(async () => {
      jest.advanceTimersByTime(RECONNECT_WINDOW_MS - 5_000);
    });
    await act(async () => fake.reconnected());
    await act(async () => {
      jest.advanceTimersByTime(RECONNECT_WINDOW_MS * 2);
    });
    expect(s.get().call?.phase).toBe('joined');
    expect(api.leaveHuddle).not.toHaveBeenCalled();
    expect(fake.calls.disconnects).toBe(0);
  });

  it('통화 중 서버가 그 허들이 끝났다고 답하면(주기 읽기) 소리를 닫고 알린다 — 실시간 구독이 없는 폰의 안전망', async () => {
    jest.useFakeTimers();
    const fake = createFakeHuddleRuntime();
    const api = fakeApi({fetchActiveHuddle: jest.fn(async () => null)});
    const s = mount(fake.runtime, api);
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    await act(async () => {
      jest.advanceTimersByTime(PARTICIPANT_REFRESH_MS);
    });
    await flush();
    expect(s.get().call).toBeNull();
    expect(s.get().notice).toEqual({channelId: CH, key: 'huddles.notice.endedAudioClosed'});
    expect(fake.calls.disconnects).toBe(1);
    // 이미 끝난 허들이라 나가기는 보내지 않는다.
    expect(api.leaveHuddle).not.toHaveBeenCalled();
  });

  it('통화 서버가 포기하면(onDisconnected) 기다리지 않고 lost다', async () => {
    const fake = createFakeHuddleRuntime();
    const api = fakeApi();
    const s = mount(fake.runtime, api);
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    await act(async () => fake.drop());
    await flush();
    expect(s.get().call?.phase).toBe('lost');
  });

  it('마이크가 안 실리면 듣기만이고 마이크 꺼짐으로 읽힌다 — 켜 보면 발행을 다시 시도한다', async () => {
    const fake = createFakeHuddleRuntime({microphonePublished: false});
    const s = mount(fake.runtime, fakeApi());
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    expect(s.get().call).toMatchObject({phase: 'joined', listenOnly: true, muted: true});
    await act(async () => {
      await s.get().toggleMicrophone();
    });
    expect(fake.calls.muted).toEqual([false]);
    expect(s.get().call).toMatchObject({listenOnly: false, muted: false});
  });

  it('15명이 차서 서버가 거절하면(409 huddle_full) 통화는 서지 않고 「가득 찼어요」 알림만 남는다', async () => {
    const fake = createFakeHuddleRuntime();
    const api = fakeApi({
      joinHuddle: jest.fn(async () => {
        throw new ApiError(409, 'full', 'huddle_full');
      }),
    });
    const s = mount(fake.runtime, api);
    const events: HuddleProjectionEvent[] = [];
    s.get().subscribeProjection(CH, event => events.push(event));
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(15));
    });
    await flush();
    expect(s.get().call).toBeNull();
    expect(s.get().notice).toEqual({channelId: CH, key: 'mobile.huddleNotice.full'});
    expect(fake.calls.connects).toBe(0);
    // 참가 행이 서버에 쓰이지 않았으니 나가기도 보내지 않는다.
    expect(api.leaveHuddle).not.toHaveBeenCalled();
    expect(events).toContainEqual({type: 'refresh'});
  });

  it('마지막 사람이 나가면 끝: 나가기가 ended를 답하면 채널 투영에 huddle-ended가 간다', async () => {
    const fake = createFakeHuddleRuntime();
    const api = fakeApi({leaveHuddle: jest.fn(async () => ({huddle: huddle(0), ended: true}))});
    const s = mount(fake.runtime, api);
    const events: HuddleProjectionEvent[] = [];
    s.get().subscribeProjection(CH, event => events.push(event));
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    await act(async () => {
      await s.get().leave();
    });
    expect(s.get().call).toBeNull();
    expect(events).toContainEqual({type: 'huddle-ended', huddleId: 'hhhhhhhh-0000-4000-8000-000000000001'});
    expect(fake.calls.disconnects).toBe(1);
  });

  it('연결 중 취소는 붙는 중인 방을 닫고 서버 참가를 되돌린다', async () => {
    const fake = createFakeHuddleRuntime({autoConnect: false});
    const api = fakeApi();
    const s = mount(fake.runtime, api);
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    expect(s.get().call?.phase).toBe('connecting');
    await act(async () => {
      s.get().cancel();
    });
    await flush();
    expect(s.get().call).toBeNull();
    expect(api.leaveHuddle).toHaveBeenCalledTimes(1);
  });

  it('통화 화면은 통화가 있을 때만 열리고, 통화가 끝나면 접힌다', async () => {
    const fake = createFakeHuddleRuntime();
    const s = mount(fake.runtime, fakeApi());
    await act(async () => s.get().setCallOpen(true));
    expect(s.get().callOpen).toBe(false);
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    await act(async () => s.get().setCallOpen(true));
    expect(s.get().callOpen).toBe(true);
    await act(async () => {
      await s.get().leave();
    });
    expect(s.get().callOpen).toBe(false);
  });

  it('소리 나갈 곳을 고르면 런타임에 전하고 표시를 바꾼다', async () => {
    const fake = createFakeHuddleRuntime();
    const s = mount(fake.runtime, fakeApi());
    await act(async () => {
      void s.get().startOrJoin(CH, huddle(1));
    });
    await flush();
    await act(async () => {
      await s.get().selectRoute('speaker');
    });
    expect(fake.calls.routes).toEqual(['speaker']);
    expect(s.get().call?.route).toBe('speaker');
  });

  it('런타임이 없으면(1단계의 실제 앱) available이 거짓이고 시작해도 서버에 아무것도 보내지 않는다', async () => {
    expect(productionHuddleRuntime()).toBeNull();
    const api = fakeApi();
    const s = mount(productionHuddleRuntime(), api);
    expect(s.get().available).toBe(false);
    await act(async () => {
      await s.get().startOrJoin(CH, null);
    });
    expect(s.get().call).toBeNull();
    expect(api.startHuddle).not.toHaveBeenCalled();
    expect(api.joinHuddle).not.toHaveBeenCalled();
  });
});
