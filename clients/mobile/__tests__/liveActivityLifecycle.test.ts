import type {AgentRun} from '@momo/core/lib/api';

import {
  clearLiveActivityBindings,
  LIVE_ACTIVITY_MAX_TTL_MS,
  readLiveActivityBindings,
  type LiveActivityPersistedState,
} from '../src/liveActivity/bindings';
import {
  clearLiveActivityOnSessionEnd,
  LiveActivityController,
  revokeLiveActivityOnSignOut,
  type LiveActivityControllerDeps,
  type StartLiveActivityTarget,
} from '../src/liveActivity/controller';
import {
  __setLiveActivityNativeModuleForTest,
  type LiveActivityNativeSnapshot,
  type LiveActivityPushTokenEvent,
  type LiveActivityStateEvent,
  type MomoLiveActivityNativeSpec,
} from '../src/liveActivity/native';
import {LIVE_ACTIVITY_APNS_TOPIC} from '../src/liveActivity/api';
import {NON_SECRET_KEYS, nonSecretStore} from '../src/storage/kv';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const MEMBER_ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MEMBER_OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const CHANNEL_1 = 'cccccccc-1111-4111-8111-cccccccccccc';
const DEVICE_1 = 'dddddddd-1111-4111-8111-dddddddddddd';
const RUN_A = 'eeee0001-1111-4111-8111-eeeeeeeeeeee';
const RUN_B = 'eeee0002-1111-4111-8111-eeeeeeeeeeee';
const T0 = 1_797_340_800_000;

function makeServerDto(overrides: Partial<{
  id: string;
  deviceId: string;
  runId: string;
  activityId: string;
  tokenSuffix: string;
  apnsEnv: 'sandbox' | 'production';
  status: LiveActivityNativeSnapshot['status'];
  selectedAtMs: number;
  lastConfirmedAtMs: number;
  expiresAtMs: number;
  replacedPrevious: boolean;
}> = {}) {
  return {
    id: '019b2c10-4b2a-7c10-8a11-000000000001',
    deviceId: DEVICE_1,
    runId: RUN_A,
    activityId: 'act-1',
    tokenSuffix: '00112233',
    apnsEnv: 'production' as const,
    status: 'running' as const,
    selectedAtMs: T0,
    lastConfirmedAtMs: T0,
    expiresAtMs: T0 + LIVE_ACTIVITY_MAX_TTL_MS,
    replacedPrevious: false,
    ...overrides,
  };
}

interface Harness {
  controller: LiveActivityController;
  deps: LiveActivityControllerDeps;
  putMock: jest.Mock;
  getMock: jest.Mock;
  deleteMock: jest.Mock;
  startNativeMock: jest.Mock;
  endNativeMock: jest.Mock;
  endAllNativeMock: jest.Mock;
  updateNativeMock: jest.Mock;
  fetchRunDetailMock: jest.Mock;
  emitToken: (event: LiveActivityPushTokenEvent) => Promise<void>;
  emitState: (event: LiveActivityStateEvent) => Promise<void>;
  setNow: (ms: number) => void;
  setOnline: (online: boolean) => void;
  getNativeList: () => LiveActivityNativeSnapshot[];
  setNativeList: (list: LiveActivityNativeSnapshot[]) => void;
  confirmServerSupported: () => Promise<void>;
}

function createHarness(
  options: {
    supported?: boolean;
    activitiesEnabled?: boolean;
    apnsEnv?: 'sandbox' | 'production' | null;
    online?: boolean;
    initialNow?: number;
    deviceRegistered?: boolean;
    initialTokenOnStart?: string;
  } = {},
): Harness {
  let currentNow = options.initialNow ?? T0;
  let online = options.online ?? true;
  let seq = 0;
  let linkSeq = 0;
  let nativeList: LiveActivityNativeSnapshot[] = [];
  let tokenListener: ((event: LiveActivityPushTokenEvent) => void) | null = null;
  let stateListener: ((event: LiveActivityStateEvent) => void) | null = null;
  let registeredDeviceId: string | null =
    options.deviceRegistered === false ? null : DEVICE_1;

  const startNativeMock = jest.fn(async opts => {
    seq += 1;
    // Mirror Swift coordinator: starting a new activity ends older local ones.
    nativeList = [];
    const snap: LiveActivityNativeSnapshot = {
      activityId: `act-${seq}`,
      workspaceId: opts.workspaceId,
      channelId: opts.channelId,
      runId: opts.runId,
      logoKey: opts.logoKey,
      canApprove: opts.canApprove,
      linkKey: opts.linkKey,
      state: 'active',
      status: opts.status,
      selectedAt: opts.selectedAt,
      lastConfirmedAt: opts.lastConfirmedAt,
      ...(options.initialTokenOnStart
        ? {pushTokenHex: options.initialTokenOnStart}
        : {}),
    };
    nativeList.push(snap);
    return snap;
  });

  const endNativeMock = jest.fn(async (activityId: string | null) => {
    if (activityId === null) {
      nativeList = [];
      return true;
    }
    const before = nativeList.length;
    nativeList = nativeList.filter(item => item.activityId !== activityId);
    return nativeList.length !== before;
  });

  const endAllNativeMock = jest.fn(async () => {
    const count = nativeList.length;
    nativeList = [];
    return count;
  });

  const updateNativeMock = jest.fn(async (activityId: string, st) => {
    nativeList = nativeList.map(item =>
      item.activityId === activityId
        ? {
            ...item,
            status: st.status,
            ...(st.selectedAt !== undefined ? {selectedAt: st.selectedAt} : {}),
            lastConfirmedAt: st.lastConfirmedAt,
          }
        : item,
    );
    return true;
  });

  const putMock = jest.fn(async req => ({
    kind: 'ok' as const,
    created: true,
    liveActivity: makeServerDto({
      deviceId: req.deviceId,
      runId: req.runId,
      activityId: req.activityId,
      tokenSuffix: req.activityPushToken.slice(-8),
      apnsEnv: req.apnsEnv,
    }),
  }));

  const getMock = jest.fn(async () => ({
    kind: 'ok' as const,
    liveActivity: null,
  }));

  const deleteMock = jest.fn(async () => ({
    kind: 'ok' as const,
    ended: true,
  }));

  const fetchRunDetailMock = jest.fn(
    async (): Promise<AgentRun> => ({
      id: RUN_A,
      workspaceId: WS_A,
      agentMemberId: 'agent-1',
      channelId: CHANNEL_1,
      status: 'succeeded',
      stepCount: 3,
      maxSteps: 10,
      createdAtMs: T0,
      updatedAtMs: T0 + 10_000,
      finishedAtMs: T0 + 10_000,
    }),
  );

  const deps: LiveActivityControllerDeps = {
    now: () => currentNow,
    isOnline: () => online,
    getApnsEnv: () =>
      options.apnsEnv !== undefined ? options.apnsEnv : 'production',
    getOrCreateDeviceId: () => {
      registeredDeviceId = DEVICE_1;
      return DEVICE_1;
    },
    getRegisteredDeviceId: () => registeredDeviceId,
    createLinkKey: () => {
      linkSeq += 1;
      return `linkkey00000000000000000000000${linkSeq}`;
    },
    isSupported: () => options.supported ?? true,
    areActivitiesEnabled: () => options.activitiesEnabled ?? true,
    startNative: startNativeMock,
    attachObservers: jest.fn(async () => [...nativeList]),
    getNativeActive: jest.fn(async () => [...nativeList]),
    updateNative: updateNativeMock,
    endNative: endNativeMock,
    endAllNative: endAllNativeMock,
    subscribePushToken: listener => {
      tokenListener = listener;
      return {remove: () => {
        tokenListener = null;
      }};
    },
    subscribeState: listener => {
      stateListener = listener;
      return {remove: () => {
        stateListener = null;
      }};
    },
    putServer: putMock,
    getServer: getMock,
    deleteServer: deleteMock,
    fetchRunDetail: fetchRunDetailMock,
    readStore: readLiveActivityBindings,
    writeStore: (next: LiveActivityPersistedState) => {
      nonSecretStore().set(
        NON_SECRET_KEYS.liveActivityBindings,
        JSON.stringify(next),
      );
    },
    clearStore: clearLiveActivityBindings,
  };

  const controller = new LiveActivityController(
    {workspaceId: WS_A, memberId: MEMBER_ME},
    deps,
  );
  controller.attach();

  return {
    controller,
    deps,
    putMock,
    getMock,
    deleteMock,
    startNativeMock,
    endNativeMock,
    endAllNativeMock,
    updateNativeMock,
    fetchRunDetailMock,
    emitToken: async event => {
      tokenListener?.(event);
      await Promise.resolve();
      await Promise.resolve();
    },
    emitState: async event => {
      stateListener?.(event);
      await Promise.resolve();
      await Promise.resolve();
    },
    setNow: ms => {
      currentNow = ms;
    },
    setOnline: value => {
      online = value;
    },
    getNativeList: () => nativeList,
    setNativeList: list => {
      nativeList = [...list];
    },
    confirmServerSupported: async () => {
      getMock.mockResolvedValueOnce({kind: 'ok', liveActivity: null});
      await controller.reconcileNow();
    },
  };
}

function myRunTarget(
  overrides: Partial<StartLiveActivityTarget> = {},
): StartLiveActivityTarget {
  return {
    workspaceId: WS_A,
    channelId: CHANNEL_1,
    runId: RUN_A,
    requesterMemberId: MEMBER_ME,
    initialStatus: 'running',
    canApprove: true,
    ...overrides,
  };
}

describe('LA-P2 Live Activity lifecycle controller (#7524, AC1 & AC2)', () => {
  beforeEach(() => {
    clearLiveActivityBindings();
    __setLiveActivityNativeModuleForTest(undefined);
  });

  afterEach(() => {
    clearLiveActivityBindings();
    __setLiveActivityNativeModuleForTest(undefined);
    jest.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // AC1: Only 1 selected run owned by me, delayed/rotated/replaced token handling
  // ---------------------------------------------------------------------------
  it('AC1 negative controls: rejects another member run, foreign workspace, finished run, or disabled Live Activities', async () => {
    const h = createHarness();

    const otherMember = await h.controller.startFollowing(
      myRunTarget({requesterMemberId: MEMBER_OTHER}),
    );
    expect(otherMember).toEqual({kind: 'rejected', reason: 'not_my_run'});

    const otherWs = await h.controller.startFollowing(
      myRunTarget({workspaceId: WS_B}),
    );
    expect(otherWs).toEqual({kind: 'rejected', reason: 'workspace_mismatch'});

    const finished = await h.controller.startFollowing(
      myRunTarget({initialStatus: 'succeeded'}),
    );
    expect(finished).toEqual({kind: 'rejected', reason: 'run_already_finished'});
    expect(h.startNativeMock).not.toHaveBeenCalled();
    expect(h.putMock).not.toHaveBeenCalled();

    const disabled = createHarness({activitiesEnabled: false});
    const res = await disabled.controller.startFollowing(myRunTarget());
    expect(res).toEqual({kind: 'rejected', reason: 'activities_disabled'});
    expect(disabled.startNativeMock).not.toHaveBeenCalled();
  });

  it('AC1 positive + delayed/rotated/replaced tokens: registers only the current activity token and ignores replaced old tokens', async () => {
    const h = createHarness();
    await h.confirmServerSupported();

    // Start run A without synchronous token (delayed first token)
    const startA = await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    expect(startA.kind).toBe('started');
    expect(h.putMock).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot().active?.registrationState).toBe('awaiting_token');

    // Delayed first token arrives for act-1
    await h.emitToken({
      activityId: 'act-1',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_A,
      linkKey: startA.kind === 'started' ? startA.binding.linkKey : '',
      pushTokenHex: 'aabbccdd00112233',
      isInitial: true,
    });
    expect(h.putMock).toHaveBeenCalledTimes(1);
    expect(h.putMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceId: WS_A,
        deviceId: DEVICE_1,
        runId: RUN_A,
        activityId: 'act-1',
        activityPushToken: 'aabbccdd00112233',
        apnsTopic: LIVE_ACTIVITY_APNS_TOPIC,
      }),
    );
    expect(h.controller.getSnapshot().active?.registrationState).toBe('registered');

    // Raw push token is NEVER written to MMKV
    const rawStored = nonSecretStore().getString(NON_SECRET_KEYS.liveActivityBindings) ?? '';
    expect(rawStored).not.toContain('aabbccdd00112233');

    // Rotated token for act-1 registers via PUT
    await h.emitToken({
      activityId: 'act-1',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_A,
      linkKey: startA.kind === 'started' ? startA.binding.linkKey : '',
      pushTokenHex: 'eeff001122334455',
      isInitial: false,
    });
    expect(h.putMock).toHaveBeenCalledTimes(2);
    expect(h.putMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        activityId: 'act-1',
        activityPushToken: 'eeff001122334455',
      }),
    );

    // Replace with run B (act-2)
    const startB = await h.controller.startFollowing(myRunTarget({runId: RUN_B}));
    expect(startB.kind).toBe('started');
    expect(h.controller.getSnapshot().active?.activityId).toBe('act-2');

    // Late token from replaced act-1 MUST be ignored (0 extra PUT)
    await h.emitToken({
      activityId: 'act-1',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_A,
      linkKey: startA.kind === 'started' ? startA.binding.linkKey : '',
      pushTokenHex: '9988776655443322',
      isInitial: false,
    });
    expect(h.putMock).toHaveBeenCalledTimes(2);

    // Current act-2 token registers cleanly
    await h.emitToken({
      activityId: 'act-2',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_B,
      linkKey: startB.kind === 'started' ? startB.binding.linkKey : '',
      pushTokenHex: '1122334455667788',
      isInitial: true,
    });
    expect(h.putMock).toHaveBeenCalledTimes(3);
    expect(h.putMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: RUN_B,
        activityId: 'act-2',
        activityPushToken: '1122334455667788',
      }),
    );
  });

  it('AC1 deduplicates rapid double-tap for the same run (LA-P3 alignment)', async () => {
    const h = createHarness();
    await h.confirmServerSupported();
    const [r1, r2] = await Promise.all([
      h.controller.startFollowing(myRunTarget({runId: RUN_A})),
      h.controller.startFollowing(myRunTarget({runId: RUN_A})),
    ]);
    expect(r1.kind).toBe('started');
    expect(r2.kind).toBe('started');
    expect(h.startNativeMock).toHaveBeenCalledTimes(1);
  });

  it('AC1 reconciles registration failure on foreground return and settles R6 finished runs with 5m keep', async () => {
    const h = createHarness();
    await h.confirmServerSupported();
    // First PUT fails transiently (unreachable)
    h.putMock.mockResolvedValueOnce({kind: 'unreachable'});

    const started = await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    expect(started.kind).toBe('started');
    await h.emitToken({
      activityId: 'act-1',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_A,
      linkKey: started.kind === 'started' ? started.binding.linkKey : '',
      pushTokenHex: 'aabbccdd00112233',
      isInitial: true,
    });
    expect(h.controller.getSnapshot().active?.registrationState).toBe('pending_retry');

    // App returns to foreground -> reconcileNow sees server null + local pending_retry -> retries PUT!
    h.getMock.mockResolvedValueOnce({kind: 'ok', liveActivity: null});
    await h.controller.reconcileNow();
    expect(h.putMock).toHaveBeenCalledTimes(2);
    expect(h.controller.getSnapshot().active?.registrationState).toBe('registered');

    // R6: run finished before initial token -> 409 run_already_finished -> fetches final status + 5m dismissal
    const h2 = createHarness();
    await h2.confirmServerSupported();
    h2.putMock.mockResolvedValueOnce({
      kind: 'rejected',
      status: 409,
      code: 'run_already_finished',
      retryable: false,
    });
    const s2 = await h2.controller.startFollowing(myRunTarget({runId: RUN_A}));
    await h2.emitToken({
      activityId: 'act-1',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_A,
      linkKey: s2.kind === 'started' ? s2.binding.linkKey : '',
      pushTokenHex: 'aabbccdd00112233',
      isInitial: true,
    });
    expect(h2.fetchRunDetailMock).toHaveBeenCalledWith(WS_A, RUN_A);
    expect(h2.endNativeMock).toHaveBeenCalledWith(
      'act-1',
      expect.objectContaining({status: 'succeeded'}),
      'after_5m',
      expect.any(Number),
    );
    expect(h2.controller.getSnapshot().active).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // AC2: Off, swipe-dismiss, offline stop + reconcile, revocation, 8h expiry,
  //      logout cleanup, 0 run cancellations, 0 auto-restarts
  // ---------------------------------------------------------------------------
  it('AC2 closes locally first when offline and flushes server DELETE upon reconnect without cancelling any run', async () => {
    const h = createHarness({initialTokenOnStart: 'aabbccdd00112233'});
    await h.confirmServerSupported();
    await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    await Promise.resolve();

    // Go offline and turn off Live Activity
    h.setOnline(false);
    await h.controller.stopFollowing();

    // Local display closed immediately; pendingDelete persisted; 0 server calls while offline
    expect(h.endNativeMock).toHaveBeenCalledWith(
      'act-1',
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
    expect(h.controller.getSnapshot().active).toBeNull();
    expect(h.deleteMock).not.toHaveBeenCalled();
    expect(readLiveActivityBindings().pendingDelete?.activityId).toBe('act-1');

    // Come back online and reconcile -> flushes pending DELETE
    h.setOnline(true);
    h.getMock.mockResolvedValueOnce({kind: 'ok', liveActivity: null});
    await h.controller.reconcileNow();
    expect(h.deleteMock).toHaveBeenCalledWith(WS_A, DEVICE_1, 'act-1');
    expect(readLiveActivityBindings().pendingDelete).toBeNull();
  });

  it('AC2 cleans up server subscription on swipe-dismiss and NEVER auto-restarts', async () => {
    const h = createHarness({initialTokenOnStart: 'aabbccdd00112233'});
    await h.confirmServerSupported();
    const started = await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    await Promise.resolve();

    // User swipes away Live Activity on Lock Screen
    await h.emitState({
      activityId: 'act-1',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_A,
      linkKey: started.kind === 'started' ? started.binding.linkKey : '',
      state: 'dismissed',
    });

    expect(h.controller.getSnapshot().active).toBeNull();
    expect(h.deleteMock).toHaveBeenCalledWith(WS_A, DEVICE_1, 'act-1');
    // Zero automatic restarts!
    expect(h.startNativeMock).toHaveBeenCalledTimes(1);

    // Foreground return when server still had stale row while device swiped it away -> DELETE only, 0 restart
    h.setNativeList([]);
    h.getMock.mockResolvedValueOnce({
      kind: 'ok',
      liveActivity: makeServerDto({activityId: 'act-1'}),
    });
    await h.controller.reconcileNow();
    expect(h.deleteMock).toHaveBeenCalledWith(WS_A, DEVICE_1, 'act-1');
    expect(h.startNativeMock).toHaveBeenCalledTimes(1);
  });

  it('AC2 closes local activity immediately on permission revocation (401/403/404) and after 8-hour TTL with 0 auto-restarts', async () => {
    // 1. Permission revocation / withdrawal on foreground return (403)
    const h = createHarness({initialTokenOnStart: 'aabbccdd00112233'});
    await h.confirmServerSupported();
    await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    await Promise.resolve();

    h.getMock.mockResolvedValueOnce({
      kind: 'rejected',
      status: 403,
      code: 'forbidden',
      retryable: false,
    });
    await h.controller.reconcileNow();
    expect(h.endAllNativeMock).toHaveBeenCalledTimes(1);
    expect(h.controller.getSnapshot().active).toBeNull();
    expect(h.startNativeMock).toHaveBeenCalledTimes(1);

    // 2. 8-hour TTL expiry -> closes locally and deletes server subscription, 0 auto-restart
    const h2 = createHarness({initialTokenOnStart: 'aabbccdd00112233'});
    await h2.confirmServerSupported();
    await h2.controller.startFollowing(myRunTarget({runId: RUN_A}));
    await Promise.resolve();
    expect(h2.controller.getSnapshot().active?.activityId).toBe('act-1');

    h2.setNow(T0 + LIVE_ACTIVITY_MAX_TTL_MS + 1_000);
    h2.getMock.mockResolvedValueOnce({
      kind: 'ok',
      liveActivity: makeServerDto({activityId: 'act-1'}),
    });
    await h2.controller.reconcileNow();
    expect(h2.endNativeMock).toHaveBeenCalledWith(
      'act-1',
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
    expect(h2.deleteMock).toHaveBeenCalledWith(WS_A, DEVICE_1, 'act-1');
    expect(h2.controller.getSnapshot().active).toBeNull();
    expect(h2.startNativeMock).toHaveBeenCalledTimes(1);
  });

  it('AC2 clears local bindings and native activities on sign-out and sends DELETE with departing token', async () => {
    const endAllSpy = jest.fn(async () => 1);
    __setLiveActivityNativeModuleForTest({
      isSupported: () => true,
      areActivitiesEnabled: () => true,
      resolveLogoAsset: () => 'cometto-badge',
      decodeContentState: () => null,
      validatePayloadBudget: () => ({
        fixedBytes: 200,
        maxStateBytes: 90,
        totalBytes: 290,
        budgetBytes: 4096,
        withinBudget: true,
      }),
      endAllActivitiesImmediate: endAllSpy,
    } satisfies MomoLiveActivityNativeSpec);

    const h = createHarness({initialTokenOnStart: 'aabbccdd00112233'});
    await h.confirmServerSupported();
    await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    expect(readLiveActivityBindings().active).not.toBeNull();

    clearLiveActivityOnSessionEnd();
    expect(readLiveActivityBindings().active).toBeNull();
    expect(readLiveActivityBindings().linkIndex).toEqual({});
    expect(endAllSpy).toHaveBeenCalledTimes(1);

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ended: true}), {status: 200}),
    );
    const ok = await revokeLiveActivityOnSignOut(
      WS_A,
      DEVICE_1,
      'departing-bearer',
      'https://api.example.com',
    );
    expect(ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://api.example.com/v1/workspaces/${WS_A}/devices/${DEVICE_1}/live-activity`,
      expect.objectContaining({
        method: 'DELETE',
        headers: {Authorization: 'Bearer departing-bearer'},
      }),
    );
  });

  it('#7988 blocks native start before server support is confirmed or on 503, while preserving stopFollowing for an already-started activity', async () => {
    // 1. Fresh controller before reconcile -> serverSupported=false -> blocks start before touching native
    const h = createHarness();
    expect(h.controller.isServerSupported()).toBe(false);
    const beforeConfirm = await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    expect(beforeConfirm).toEqual({kind: 'rejected', reason: 'live_activity_disabled'});
    expect(h.startNativeMock).not.toHaveBeenCalled();
    expect(h.putMock).not.toHaveBeenCalled();

    // 2. Server returns 503 live_activity_disabled -> stays unsupported and blocks start
    h.getMock.mockResolvedValueOnce({
      kind: 'rejected',
      status: 503,
      code: 'live_activity_disabled',
      retryable: false,
    });
    await h.controller.reconcileNow();
    expect(h.controller.isServerSupported()).toBe(false);
    const after503 = await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    expect(after503).toEqual({kind: 'rejected', reason: 'live_activity_disabled'});
    expect(h.startNativeMock).not.toHaveBeenCalled();

    // 3. Server confirms 200 OK -> serverSupported=true -> start succeeds
    await h.confirmServerSupported();
    expect(h.controller.isServerSupported()).toBe(true);
    const started = await h.controller.startFollowing(myRunTarget({runId: RUN_A}));
    expect(started.kind).toBe('started');
    expect(h.startNativeMock).toHaveBeenCalledTimes(1);

    // 4. Persisted active binding loaded while offline (serverSupported=false):
    //    replacing with RUN_B is blocked, but stopping RUN_A still succeeds locally + queues DELETE
    const h2 = createHarness({online: false});
    expect(h2.controller.isServerSupported()).toBe(false);
    expect(h2.controller.getSnapshot().active?.runId).toBe(RUN_A);

    const blockedReplace = await h2.controller.startFollowing(myRunTarget({runId: RUN_B}));
    expect(blockedReplace).toEqual({kind: 'rejected', reason: 'live_activity_disabled'});
    expect(h2.startNativeMock).not.toHaveBeenCalled();

    await h2.controller.stopFollowing();
    expect(h2.endNativeMock).toHaveBeenCalledWith(
      'act-1',
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
    expect(h2.controller.getSnapshot().active).toBeNull();
    expect(readLiveActivityBindings().pendingDelete?.activityId).toBe('act-1');

    // 5. If PUT later hits 503 live_activity_disabled, local activity closes and serverSupported drops to false
    const h3 = createHarness({initialTokenOnStart: 'aabbccdd00112233'});
    await h3.confirmServerSupported();
    h3.putMock.mockResolvedValueOnce({
      kind: 'rejected',
      status: 503,
      code: 'live_activity_disabled',
      retryable: false,
    });
    await h3.controller.startFollowing(myRunTarget({runId: RUN_A}));
    await Promise.resolve();
    await Promise.resolve();
    expect(h3.controller.getSnapshot().active).toBeNull();
    expect(h3.controller.isServerSupported()).toBe(false);
  });
});
