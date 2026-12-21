import {AVAILABILITY_REFRESH_MS} from '@momo/core/features/presence/model';
import * as api from '@momo/core/lib/api';
import type {Channel, Member, RosterMember} from '@momo/core/lib/api';
import {createDeferred} from '@momo/core/testkit';
import {focusManager, QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, renderHook} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {
  getWorkspaceAuthSnapshot,
  recordWorkspaceAuthDenial,
  resetRosterServerState,
  useChannels,
  useDirectory,
  useWorkspaceAuthSnapshot,
  workspaceKeys,
} from '../src/features/workspace/queries';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock} from './fixtures/fakeClock';
import {member} from './testkit';

// =============================================================================
// 명부는 보이는 동안 주기적으로 다시 읽힌다 (#4692, ADR-0160 ②).
//
// 접속 여부(`online`)는 서버가 명부를 읽을 때 전송에서 읽어 싣는 값이라, 점은 마지막 명부 읽기만큼만
// 신선하다. 그래서 점이 그려지는 동안 명부는 `AVAILABILITY_REFRESH_MS` 마다 다시 읽혀야 하고, 앱이 앞에
// 없을 때는(`focusManager` 가 `AppState` 에 이어져 있다) 읽지 않아야 한다. `queries.ts` 에는 시험 파일이
// 없었다(대상이 같은 새 파일이다).
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF: Member = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: WS,
  kind: 'human',
  displayName: '이도현',
  handle: 'dohyun',
};

let rosterReads = 0;
let queryClient: QueryClient | null = null;

beforeEach(() => {
  installAppClock();
  rosterReads = 0;
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
  focusManager.setFocused(true);
  globalThis.fetch = jest.fn(async (url: string) => {
    if (url.includes('/roster')) rosterReads += 1;
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify({members: []}),
    } as unknown as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  focusManager.setFocused(undefined);
  jest.useRealTimers();
});

function mount() {
  queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const client = queryClient;
  return renderHook(() => useDirectory(WS), {
    wrapper: ({children}: {children: React.ReactNode}) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

const advance = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

describe('useDirectory: 명부를 점의 주기로 다시 읽는다 (#4692)', () => {
  it('마운트에 한 번, 그 뒤 주기마다 한 번씩 읽고, 언마운트하면 멈춘다', async () => {
    const view = mount();
    await advance(0);
    expect(rosterReads).toBe(1);

    await advance(AVAILABILITY_REFRESH_MS - 1);
    expect(rosterReads).toBe(1); // 때가 되기 전에는 읽지 않는다
    await advance(1);
    expect(rosterReads).toBe(2);
    await advance(AVAILABILITY_REFRESH_MS);
    expect(rosterReads).toBe(3);

    view.unmount();
    await advance(AVAILABILITY_REFRESH_MS * 3);
    expect(rosterReads).toBe(3); // 보는 사람이 없으면 묻는 사람도 없다
  });

  it('앱이 앞에 없는 동안은 읽지 않고, 돌아오면 다시 주기를 센다', async () => {
    mount();
    await advance(0);
    expect(rosterReads).toBe(1);

    focusManager.setFocused(false); // 백그라운드
    await advance(AVAILABILITY_REFRESH_MS * 3);
    expect(rosterReads).toBe(1);

    focusManager.setFocused(true);
    await advance(AVAILABILITY_REFRESH_MS);
    expect(rosterReads).toBeGreaterThan(1);
  });
});

describe('useChannels · useDirectory: 명부 거절 뒤 채널 목록 막기와 복구 (#7921)', () => {
  const CH_OLD: Channel = {
    id: 'cccccccc-1111-4111-8111-000000000101',
    workspaceId: WS,
    kind: 'private',
    name: '운영-비공개',
    muted: false,
  };
  const CH_NEW: Channel = {
    id: 'cccccccc-1111-4111-8111-000000000102',
    workspaceId: WS,
    kind: 'public',
    name: '일반',
    muted: false,
  };
  const REGULAR_ROSTER: RosterMember[] = [
    member({
      id: SELF.id,
      workspaceId: WS,
      kind: 'human',
      displayName: SELF.displayName,
      handle: SELF.handle,
      role: 'member',
    }),
  ];

  beforeEach(() => {
    jest.useRealTimers();
    resetRosterServerState();
  });

  afterEach(() => {
    cleanup();
    resetRosterServerState();
    jest.restoreAllMocks();
  });

  it('거절 뒤 시작된 채널 조회가 5xx 또는 취소로 확정 없이 끝나면 목록 지우기·막기를 다시 적용한다', async () => {
    const listChannelsSpy = jest
      .spyOn(api, 'listChannels')
      .mockResolvedValueOnce([CH_OLD]);
    const client = new QueryClient({
      defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: 60_000}},
    });
    const wrapper = ({children}: {children: React.ReactNode}) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const view = renderHook(() => useChannels(WS), {wrapper});
    try {
      await act(async () => {});
      await act(async () => {});
      // 양성 대조: 초기 200 응답은 화면·캐시에 모두 들어온다.
      expect(view.result.current.isSuccess).toBe(true);
      expect(view.result.current.denied).toBe(false);
      expect(view.result.current.data?.map(c => c.id)).toEqual([CH_OLD.id]);
      expect(
        client.getQueryData<Channel[]>(workspaceKeys.channels(WS))?.map(c => c.id),
      ).toEqual([CH_OLD.id]);

      // 1) 거절 뒤 시작된 조회가 500으로 끝난 경우: 캐시 지우기·guard 막기가 다시 적용돼야 한다.
      const postDenial500 = createDeferred<Channel[]>();
      listChannelsSpy.mockReturnValueOnce(postDenial500.promise);
      await act(async () => {
        recordWorkspaceAuthDenial(WS, new api.ApiError(403, 'forbidden'));
        void client.refetchQueries({queryKey: workspaceKeys.channels(WS)});
      });
      expect(view.result.current.data).toBeUndefined();
      expect(view.result.current.groups.channels).toEqual([]);

      await act(async () => {
        postDenial500.reject(new api.ApiError(500, 'server error'));
      });
      await act(async () => {});
      expect(client.getQueryData(workspaceKeys.channels(WS))).toBeUndefined();
      expect(view.result.current.denied).toBe(true);
      expect(view.result.current.data).toBeUndefined();
      expect(view.result.current.isSuccess).toBe(false);

      // 양성 대조: 막힌 뒤 새 200 조회가 성공하면 새 목록으로 열린다.
      listChannelsSpy.mockResolvedValueOnce([CH_NEW]);
      await act(async () => {
        await client.refetchQueries({queryKey: workspaceKeys.channels(WS)});
      });
      await act(async () => {});
      expect(view.result.current.denied).toBe(false);
      expect(view.result.current.isSuccess).toBe(true);
      expect(view.result.current.data?.map(c => c.id)).toEqual([CH_NEW.id]);

      // 2) 거절 뒤 시작된 조회가 취소(cancelQueries)로 끝난 경우: 캐시 지우기·guard 막기가 다시 적용돼야 한다.
      const postDenialCancel = createDeferred<Channel[]>();
      listChannelsSpy.mockReturnValueOnce(postDenialCancel.promise);
      await act(async () => {
        recordWorkspaceAuthDenial(WS, new api.ApiError(403, 'forbidden'));
        void client.refetchQueries({queryKey: workspaceKeys.channels(WS)});
      });
      expect(view.result.current.data).toBeUndefined();

      await act(async () => {
        await client.cancelQueries({queryKey: workspaceKeys.channels(WS), exact: true});
      });
      await act(async () => {});
      expect(client.getQueryData(workspaceKeys.channels(WS))).toBeUndefined();
      expect(view.result.current.denied).toBe(true);
      expect(view.result.current.data).toBeUndefined();
      expect(view.result.current.isSuccess).toBe(false);

      // 취소된 옛 응답이 뒤늦게 도착해도 캐시나 화면을 되살리지 않는다.
      await act(async () => {
        postDenialCancel.resolve([CH_OLD]);
      });
      await act(async () => {});
      expect(client.getQueryData(workspaceKeys.channels(WS))).toBeUndefined();
      expect(view.result.current.denied).toBe(true);
      expect(view.result.current.data).toBeUndefined();
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it('확정 알림은 새 데이터가 화면 상태에 들어간 뒤에 나가며, 동일 내용 200 응답도 새 확정으로 반영된다', async () => {
    const listChannelsSpy = jest
      .spyOn(api, 'listChannels')
      .mockResolvedValueOnce([CH_OLD]);
    const client = new QueryClient({
      defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: 60_000}},
    });
    const wrapper = ({children}: {children: React.ReactNode}) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const renders: Array<{
      dataIds: string[] | undefined;
      cacheIds: string[] | undefined;
      confirmedSeq: number;
      invalidatedSeq: number;
    }> = [];

    const view = renderHook(
      () => {
        const channels = useChannels(WS);
        const wsAuth = useWorkspaceAuthSnapshot(WS);
        renders.push({
          dataIds: channels.data?.map(c => c.id),
          cacheIds: client
            .getQueryData<Channel[]>(workspaceKeys.channels(WS))
            ?.map(c => c.id),
          confirmedSeq: wsAuth.channelsConfirmedStartedAtSeq,
          invalidatedSeq: wsAuth.invalidatedAtSeq,
        });
        return {channels, wsAuth};
      },
      {wrapper},
    );
    try {
      await act(async () => {});
      await act(async () => {});
      expect(view.result.current.channels.data?.map(c => c.id)).toEqual([CH_OLD.id]);

      // 거절 직후 새 조회를 붙여 옛 캐시가 남아 있는 경합 상황을 만든다.
      const postDenialOk = createDeferred<Channel[]>();
      listChannelsSpy.mockReturnValueOnce(postDenialOk.promise);
      let denialSeq = 0;
      await act(async () => {
        denialSeq = recordWorkspaceAuthDenial(WS, new api.ApiError(403, 'forbidden')) ?? 0;
        void client.refetchQueries({queryKey: workspaceKeys.channels(WS)});
      });
      expect(denialSeq).toBeGreaterThan(0);
      renders.length = 0;

      // listChannels 프로미스가 풀린 직후 마이크로태스크에서는 아직 새 데이터가 화면에 들어가기 전이므로
      // channelsConfirmedStartedAtSeq가 앞서 올라가면 안 된다.
      let microtaskCheck:
        | {confirmedSeq: number; cacheIds: string[] | undefined; dataIds: string[] | undefined}
        | undefined;
      const observed = postDenialOk.promise.then(() => {
        microtaskCheck = {
          confirmedSeq: getWorkspaceAuthSnapshot(WS).channelsConfirmedStartedAtSeq,
          cacheIds: client
            .getQueryData<Channel[]>(workspaceKeys.channels(WS))
            ?.map(c => c.id),
          dataIds: view.result.current.channels.data?.map(c => c.id),
        };
      });

      await act(async () => {
        postDenialOk.resolve([CH_NEW]);
        await observed;
      });
      await act(async () => {});

      expect(microtaskCheck).toBeDefined();
      expect(microtaskCheck!.confirmedSeq).toBeLessThanOrEqual(denialSeq);

      // 확정 알림이 나간 모든 렌더에는 이미 새 목록만 있어야 하고, 거절 뒤 옛 목록은 단 한 번도 노출되지 않는다.
      expect(renders.some(r => r.dataIds?.includes(CH_OLD.id))).toBe(false);
      const confirmedRenders = renders.filter(r => r.confirmedSeq > denialSeq);
      expect(confirmedRenders.length).toBeGreaterThan(0);
      for (const snap of confirmedRenders) {
        expect(snap.dataIds).toEqual([CH_NEW.id]);
        expect(snap.cacheIds).toEqual([CH_NEW.id]);
      }
      expect(view.result.current.wsAuth.channelsConfirmedStartedAtSeq).toBeGreaterThan(
        denialSeq,
      );
      expect(view.result.current.channels.data?.map(c => c.id)).toEqual([CH_NEW.id]);

      // 동일 내용([CH_NEW])으로 돌아온 복구 200 응답도 구조 공유에 막히지 않고 새 확정으로 풀린다.
      const secondDenialOk = createDeferred<Channel[]>();
      listChannelsSpy.mockReturnValueOnce(secondDenialOk.promise);
      let denialSeq2 = 0;
      await act(async () => {
        denialSeq2 = recordWorkspaceAuthDenial(WS, new api.ApiError(403, 'forbidden')) ?? 0;
        void client.refetchQueries({queryKey: workspaceKeys.channels(WS)});
      });
      expect(view.result.current.channels.data).toBeUndefined();
      await act(async () => {
        secondDenialOk.resolve([{...CH_NEW}]);
      });
      await act(async () => {});
      expect(getWorkspaceAuthSnapshot(WS).channelsConfirmedStartedAtSeq).toBeGreaterThan(
        denialSeq2,
      );
      expect(view.result.current.channels.data?.map(c => c.id)).toEqual([CH_NEW.id]);
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it('명부가 401/403 뒤 200으로 돌아오면 웹훅 화면이 없는 일반 멤버 화면에서도 채널 목록을 한 번 다시 읽는다', async () => {
    const fetchRosterSpy = jest
      .spyOn(api, 'fetchRoster')
      .mockResolvedValue(REGULAR_ROSTER);
    const listChannelsSpy = jest
      .spyOn(api, 'listChannels')
      .mockResolvedValue([CH_OLD]);
    const client = new QueryClient({
      defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: 60_000}},
    });
    const wrapper = ({children}: {children: React.ReactNode}) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    // 웹훅 권한 훅 없이 워크스페이스 훅(중복 useDirectory 포함)만 마운트된 일반 멤버 화면.
    const view = renderHook(
      () => {
        useDirectory(WS);
        const directory = useDirectory(WS);
        const channels = useChannels(WS);
        return {directory, channels};
      },
      {wrapper},
    );
    try {
      await act(async () => {});
      await act(async () => {});
      expect(listChannelsSpy).toHaveBeenCalledTimes(1);
      expect(view.result.current.channels.groups.channels.map(c => c.id)).toEqual([
        CH_OLD.id,
      ]);

      // 1) 명부 403 거절 -> 사이드바 채널 목록 비움·막기
      fetchRosterSpy.mockRejectedValueOnce(new api.ApiError(403, 'forbidden'));
      await act(async () => {
        await client.refetchQueries({queryKey: workspaceKeys.roster(WS)});
      });
      await act(async () => {});
      expect(view.result.current.channels.data).toBeUndefined();
      expect(view.result.current.channels.groups.channels).toEqual([]);
      expect(view.result.current.channels.denied).toBe(true);
      expect(listChannelsSpy).toHaveBeenCalledTimes(1);

      // 2) 일반 멤버 명부가 200으로 복구 -> 채널 목록을 자동으로 한 번 다시 읽어 사이드바가 채워진다
      fetchRosterSpy.mockResolvedValueOnce(REGULAR_ROSTER);
      listChannelsSpy.mockResolvedValueOnce([CH_NEW]);
      await act(async () => {
        await client.refetchQueries({queryKey: workspaceKeys.roster(WS)});
      });
      await act(async () => {});
      expect(listChannelsSpy).toHaveBeenCalledTimes(2);
      expect(view.result.current.channels.denied).toBe(false);
      expect(view.result.current.channels.isSuccess).toBe(true);
      expect(view.result.current.channels.groups.channels.map(c => c.id)).toEqual([
        CH_NEW.id,
      ]);

      // 3) 이어지는 평상시 명부 200 폴링에서는 채널 목록을 불필요하게 다시 읽지 않는다
      fetchRosterSpy.mockResolvedValueOnce(REGULAR_ROSTER);
      await act(async () => {
        await client.refetchQueries({queryKey: workspaceKeys.roster(WS)});
      });
      await act(async () => {});
      expect(listChannelsSpy).toHaveBeenCalledTimes(2);

      // 4) 명부 401 거절 뒤 200 복구에서도 똑같이 한 번 다시 읽는다
      fetchRosterSpy.mockRejectedValueOnce(new api.ApiError(401, 'unauthorized'));
      await act(async () => {
        await client.refetchQueries({queryKey: workspaceKeys.roster(WS)});
      });
      await act(async () => {});
      expect(view.result.current.channels.data).toBeUndefined();
      expect(view.result.current.channels.denied).toBe(true);

      fetchRosterSpy.mockResolvedValueOnce(REGULAR_ROSTER);
      listChannelsSpy.mockResolvedValueOnce([CH_OLD]);
      await act(async () => {
        await client.refetchQueries({queryKey: workspaceKeys.roster(WS)});
      });
      await act(async () => {});
      expect(listChannelsSpy).toHaveBeenCalledTimes(3);
      expect(view.result.current.channels.groups.channels.map(c => c.id)).toEqual([
        CH_OLD.id,
      ]);
    } finally {
      view.unmount();
      client.clear();
    }
  });
});
