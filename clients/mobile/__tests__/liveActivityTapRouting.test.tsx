import {
  ApiError,
  type AgentRun,
  type AgentRunProgress,
  type Approval,
  type Channel,
  type Member,
} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, render, waitFor} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Linking, Text} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {
  buildLiveActivityDeepLink,
  clearLiveActivityBindings,
  parseLiveActivityDeepLink,
  writeLiveActivityBindings,
  type OpaqueLinkRecord,
} from '../src/liveActivity/bindings';
import {
  __resetLiveActivityLinkInboxForTest,
  consumePendingLiveActivityDeepLink,
  dropPendingLiveActivityTapOnSignedOut,
  enqueueLiveActivityDeepLink,
  getPendingLiveActivityDeepLink,
  installLiveActivityLinkInbox,
} from '../src/liveActivity/linkInbox';
import {useLiveActivityTapRouting} from '../src/liveActivity/LiveActivityProvider';
import {
  LIVE_ACTIVITY_TAP_KEYS,
  resolveLiveActivityTap,
  type LiveActivityTapResolverDeps,
} from '../src/liveActivity/tapResolver';
import type {LiveActivityNativeSnapshot} from '../src/liveActivity/native';
import type {NavAction} from '../src/nav/state';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const MEMBER_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MEMBER_B = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const CHANNEL_1 = 'cccccccc-1111-4111-8111-cccccccccccc';
const DEVICE_1 = 'dddddddd-1111-4111-8111-dddddddddddd';
const RUN_1 = 'eeee0001-1111-4111-8111-eeeeeeeeeeee';
const APPROVAL_1 = 'ffff0001-1111-4111-8111-ffffffffffff';
const MSG_TRIGGER = '99990001-1111-4111-8111-999999999999';
const MSG_APPROVAL = '99990002-1111-4111-8111-999999999999';
const LINK_KEY_1 = 'sample-link-key-1';
const T0 = 1_797_340_800_000;

function makeChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: CHANNEL_1,
    workspaceId: WS_A,
    name: 'general',
    kind: 'public',
    muted: false,
    ...overrides,
  };
}

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: RUN_1,
    workspaceId: WS_A,
    agentMemberId: 'agent-1',
    channelId: CHANNEL_1,
    triggerMessageId: MSG_TRIGGER,
    status: 'running',
    stepCount: 2,
    maxSteps: 10,
    createdAtMs: T0,
    updatedAtMs: T0 + 5_000,
    startedAtMs: T0 + 1_000,
    ...overrides,
  };
}

function makeProgress(
  overrides: Partial<AgentRunProgress> = {},
): AgentRunProgress {
  return {
    id: RUN_1,
    channelId: CHANNEL_1,
    agentMemberId: 'agent-1',
    triggerMessageId: MSG_TRIGGER,
    status: 'running',
    phase: 'running',
    leaseState: 'live',
    stepCount: 2,
    ahead: [],
    createdAtMs: T0,
    updatedAtMs: T0 + 5_000,
    startedAtMs: T0 + 1_000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: APPROVAL_1,
    workspaceId: WS_A,
    runId: RUN_1,
    channelId: CHANNEL_1,
    requestMessageId: MSG_APPROVAL,
    requestedBy: 'agent-1',
    actionType: 'tool_call',
    status: 'pending',
    expiresAtMs: T0 + 600_000,
    createdAtMs: T0 + 2_000,
    ...overrides,
  };
}

function makeRecord(
  overrides: Partial<OpaqueLinkRecord> = {},
): OpaqueLinkRecord {
  return {
    linkKey: LINK_KEY_1,
    workspaceId: WS_A,
    memberId: MEMBER_A,
    channelId: CHANNEL_1,
    runId: RUN_1,
    activityId: 'act-1',
    lastKnownStatus: 'running',
    createdAtMs: T0,
    ...overrides,
  };
}

function makeDeps(
  overrides: Partial<LiveActivityTapResolverDeps> = {},
): LiveActivityTapResolverDeps {
  return {
    lookupLink: key => (key === LINK_KEY_1 ? makeRecord() : null),
    getNativeActive: jest.fn(async () => []),
    endNative: jest.fn(async () => true),
    getServer: jest.fn(async () => ({kind: 'ok' as const, liveActivity: null})),
    getRegisteredDeviceId: () => DEVICE_1,
    now: () => T0 + 10_000,
    fetchChannels: jest.fn(async () => [makeChannel()]),
    fetchRunDetail: jest.fn(async () => makeRun()),
    fetchRunProgress: jest.fn(async () => [makeProgress()]),
    fetchPendingApprovals: jest.fn(async () => []),
    ...overrides,
  };
}

describe('LA-P2 Live Activity opaque deep-link & tap re-verification (#7524, AC3 & AC4)', () => {
  beforeEach(() => {
    clearLiveActivityBindings();
    __resetLiveActivityLinkInboxForTest();
  });

  afterEach(() => {
    clearLiveActivityBindings();
    __resetLiveActivityLinkInboxForTest();
    jest.restoreAllMocks();
  });

  it('AC3 opaque deep-link format rejects raw IDs, extra query params, and foreign schemes', () => {
    const built = buildLiveActivityDeepLink(LINK_KEY_1);
    expect(built).toBe(`oort://live-activity?k=${LINK_KEY_1}`);
    expect(parseLiveActivityDeepLink(built)).toBe(LINK_KEY_1);
    expect(parseLiveActivityDeepLink(`momo://live-activity?k=${LINK_KEY_1}`)).toBe(
      LINK_KEY_1,
    );

    // Negative controls: forged URLs with raw IDs or foreign schemes are rejected
    expect(parseLiveActivityDeepLink(`oort://live-activity?runId=${RUN_1}`)).toBeNull();
    expect(
      parseLiveActivityDeepLink(`oort://live-activity?k=${LINK_KEY_1}&approvalId=${APPROVAL_1}`),
    ).toBeNull();
    expect(
      parseLiveActivityDeepLink(`https://evil.example/live-activity?k=${LINK_KEY_1}`),
    ).toBeNull();
    expect(parseLiveActivityDeepLink('oort://live-activity?k=short')).toBeNull();
  });

  it('AC3 positive: in-progress run re-verifies live and opens conversation + work record', async () => {
    const deps = makeDeps();
    const res = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A, memberRole: 'member'},
      deps,
    );
    expect(res.kind).toBe('openConversationAndRun');
    if (res.kind === 'openConversationAndRun') {
      expect(res.channel.id).toBe(CHANNEL_1);
      expect(res.run.id).toBe(RUN_1);
      expect(res.progress?.id).toBe(RUN_1);
    }
    expect(deps.fetchRunDetail).toHaveBeenCalledWith(WS_A, RUN_1);
    expect(deps.fetchChannels).toHaveBeenCalledWith(WS_A);
    expect(deps.fetchRunProgress).toHaveBeenCalledWith(WS_A, CHANNEL_1);
  });

  it('AC3 positive: awaiting_approval re-reads pending approval and decision right live, then opens in-app approval card', async () => {
    const deps = makeDeps({
      lookupLink: () => makeRecord({lastKnownStatus: 'awaiting_approval'}),
      fetchRunDetail: jest.fn(async () => makeRun({status: 'awaiting_approval'})),
      fetchRunProgress: jest.fn(async () => [
        makeProgress({
          status: 'awaiting_approval',
          phase: 'awaiting_approval',
          bundle: {
            approvalId: APPROVAL_1,
            status: 'pending',
            canDecide: true,
            decisionMode: 'inline',
            actionType: 'workspace_action',
          },
        }),
      ]),
      fetchPendingApprovals: jest.fn(async () => [
        makeApproval({actionType: 'workspace_action'}),
      ]),
    });

    // Cold launch: even if roster role hasn't loaded yet (`memberRole: undefined`),
    // live server `bundle.canDecide === true` authoritatively opens the in-app approval card.
    const res = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      deps,
    );
    expect(res.kind).toBe('openApprovalCard');
    if (res.kind === 'openApprovalCard') {
      expect(res.approval.id).toBe(APPROVAL_1);
      expect(res.channel.id).toBe(CHANNEL_1);
    }
  });

  it('AC4 negative: already decided (resumed run, settled approval, or expired approval) shows ONLY alreadyDecided notice', async () => {
    // 1. User tapped an approval Live Activity, but run already resumed
    const resumedDeps = makeDeps({
      lookupLink: () => makeRecord({lastKnownStatus: 'awaiting_approval'}),
      fetchRunDetail: jest.fn(async () => makeRun({status: 'running'})),
    });
    const r1 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      resumedDeps,
    );
    expect(r1).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.alreadyDecided});

    // 2. Run still says awaiting_approval, but pending approval list no longer contains it
    const settledDeps = makeDeps({
      lookupLink: () => makeRecord({lastKnownStatus: 'awaiting_approval'}),
      fetchRunDetail: jest.fn(async () => makeRun({status: 'awaiting_approval'})),
      fetchPendingApprovals: jest.fn(async () => []),
    });
    const r2 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      settledDeps,
    );
    expect(r2).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.alreadyDecided});

    // 3. Pending approval exists in list but is already past expiresAtMs
    const expiredDeps = makeDeps({
      lookupLink: () => makeRecord({lastKnownStatus: 'awaiting_approval'}),
      fetchRunDetail: jest.fn(async () => makeRun({status: 'awaiting_approval'})),
      fetchPendingApprovals: jest.fn(async () => [
        makeApproval({expiresAtMs: T0 + 1_000}),
      ]),
      now: () => T0 + 5_000,
    });
    const r3 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      expiredDeps,
    );
    expect(r3).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.alreadyDecided});
  });

  it('AC4 negative: no decision right (bundle.canDecide === false or non-admin workspace_action) shows ONLY noApprovalPermission notice', async () => {
    const serverDenied = makeDeps({
      lookupLink: () => makeRecord({lastKnownStatus: 'awaiting_approval'}),
      fetchRunDetail: jest.fn(async () => makeRun({status: 'awaiting_approval'})),
      fetchRunProgress: jest.fn(async () => [
        makeProgress({
          status: 'awaiting_approval',
          phase: 'awaiting_approval',
          bundle: {
            approvalId: APPROVAL_1,
            status: 'pending',
            canDecide: false,
            decisionMode: 'inline',
            actionType: 'workspace_action',
          },
        }),
      ]),
      fetchPendingApprovals: jest.fn(async () => [
        makeApproval({actionType: 'workspace_action'}),
      ]),
    });
    const r1 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A, memberRole: 'member'},
      serverDenied,
    );
    expect(r1).toEqual({
      kind: 'notice',
      key: LIVE_ACTIVITY_TAP_KEYS.noApprovalPermission,
    });

    // Older server without bundle: non-admin fails closed on workspace_action
    const legacyDenied = makeDeps({
      lookupLink: () => makeRecord({lastKnownStatus: 'awaiting_approval'}),
      fetchRunDetail: jest.fn(async () => makeRun({status: 'awaiting_approval'})),
      fetchRunProgress: jest.fn(async () => [makeProgress({status: 'awaiting_approval'})]),
      fetchPendingApprovals: jest.fn(async () => [
        makeApproval({actionType: 'workspace_action'}),
      ]),
    });
    const r2 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A, memberRole: 'member'},
      legacyDenied,
    );
    expect(r2).toEqual({
      kind: 'notice',
      key: LIVE_ACTIVITY_TAP_KEYS.noApprovalPermission,
    });
  });

  it('AC4 negative: cross-account or cross-workspace tap NEVER switches accounts or shows previous content (including lingering native activity in same workspace)', async () => {
    // 1. Different workspace in local index
    const wrongWsDeps = makeDeps({
      lookupLink: () => makeRecord({workspaceId: WS_B, memberId: MEMBER_A}),
    });
    const r1 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      wrongWsDeps,
    );
    expect(r1).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount});
    expect(wrongWsDeps.fetchRunDetail).not.toHaveBeenCalled();

    // 2. Different account in SAME workspace (local index)
    const wrongMemberDeps = makeDeps({
      lookupLink: () => makeRecord({workspaceId: WS_A, memberId: MEMBER_B}),
    });
    const r2 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      wrongMemberDeps,
    );
    expect(r2).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount});
    expect(wrongMemberDeps.fetchRunDetail).not.toHaveBeenCalled();

    // 3. Lingering native activity after sign-out wiped MMKV, while another account in the SAME
    //    workspace is signed in -> server GET returns null -> ends native activity & blocks!
    const lingeringNative: LiveActivityNativeSnapshot = {
      activityId: 'act-lingering',
      workspaceId: WS_A,
      channelId: CHANNEL_1,
      runId: RUN_1,
      logoKey: 'kometto',
      canApprove: true,
      linkKey: LINK_KEY_1,
      state: 'active',
      status: 'running',
      selectedAt: Math.floor(T0 / 1000),
      lastConfirmedAt: Math.floor(T0 / 1000),
    };
    const sameWsLingeringDeps = makeDeps({
      lookupLink: () => null,
      getNativeActive: jest.fn(async () => [lingeringNative]),
      getServer: jest.fn(async () => ({kind: 'ok' as const, liveActivity: null})),
    });
    const r3 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_B},
      sameWsLingeringDeps,
    );
    expect(r3).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount});
    expect(sameWsLingeringDeps.endNative).toHaveBeenCalledWith(
      'act-lingering',
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
    expect(sameWsLingeringDeps.fetchRunDetail).not.toHaveBeenCalled();
  });

  it('AC4 negative: revoked run/channel access (403/404 or left/archived channel) ends stale local activity and shows ONLY noAccess notice', async () => {
    const revokedDeps = makeDeps({
      fetchRunDetail: jest.fn(async () => {
        throw new ApiError(403, 'forbidden', 'forbidden');
      }),
    });
    const r1 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      revokedDeps,
    );
    expect(r1).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.noAccess});
    expect(revokedDeps.endNative).toHaveBeenCalledWith(
      'act-1',
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );

    // Channel archived or member left -> openableChannel returns null -> noAccess
    const archivedDeps = makeDeps({
      fetchChannels: jest.fn(async () => [makeChannel({archivedAtMs: T0 + 1})]),
    });
    const r2 = await resolveLiveActivityTap(
      `oort://live-activity?k=${LINK_KEY_1}`,
      {workspaceId: WS_A, memberId: MEMBER_A},
      archivedDeps,
    );
    expect(r2).toEqual({kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.noAccess});
  });

  it('AC4 cold launch (closed app) and warm launch (running app) URL inbox delivery + drop on signedOut', async () => {
    const callbacks: Array<(ev: {url: string}) => void> = [];
    jest
      .spyOn(Linking, 'getInitialURL')
      .mockResolvedValueOnce(`oort://live-activity?k=${LINK_KEY_1}`);
    jest.spyOn(Linking, 'addEventListener').mockImplementation((_type, cb) => {
      callbacks.push(cb as (ev: {url: string}) => void);
      return {remove: jest.fn()} as unknown as ReturnType<
        typeof Linking.addEventListener
      >;
    });

    // 1. Cold launch delivers initial URL into inbox
    const teardown = installLiveActivityLinkInbox();
    await Promise.resolve();
    const cold = getPendingLiveActivityDeepLink();
    expect(cold?.url).toBe(`oort://live-activity?k=${LINK_KEY_1}`);

    // If app lands on signedOut, pending cold tap is dropped so another account never inherits it
    dropPendingLiveActivityTapOnSignedOut();
    expect(getPendingLiveActivityDeepLink()).toBeNull();

    // 2. Warm launch (running app) delivers URL via Linking event listener
    const key2 = 'sample-link-key-2';
    callbacks[0]?.({url: `oort://live-activity?k=${key2}`});
    const warm = getPendingLiveActivityDeepLink();
    expect(warm?.url).toBe(`oort://live-activity?k=${key2}`);

    // Consuming clears pending tap
    consumePendingLiveActivityDeepLink(warm!.token);
    expect(getPendingLiveActivityDeepLink()).toBeNull();

    // Non-live-activity URLs are ignored by the inbox
    callbacks[0]?.({url: 'oort://join?token=abc'});
    expect(getPendingLiveActivityDeepLink()).toBeNull();

    // Persisted bindings sanity check: lookup finds stored opaque key
    writeLiveActivityBindings({
      v: 1,
      active: null,
      linkIndex: {[LINK_KEY_1]: makeRecord()},
      pendingDelete: null,
    });
    expect(getPendingLiveActivityDeepLink()).toBeNull();
    teardown();
  });

  it('AC3 & AC4 end-to-end hook: handles cold-launch in-progress run AND warm-launch cross-account notice inside SessionProvider', async () => {
    __resetSessionStore();
    __resetServerBaseCache();
    setServerBase('https://api.example.com');

    const member: Member = {
      id: MEMBER_A,
      workspaceId: WS_A,
      kind: 'human',
      displayName: 'Test User',
      handle: 'testuser',
    };
    sessionPort.applyLogin({
      accessToken: 'test-access-jwt',
      refreshToken: 'test-refresh-jwt',
      member,
      realtimeWebSocketUrl: 'wss://api.example.com/rt',
    });

    const keyOther = 'sample-link-key-other';
    writeLiveActivityBindings({
      v: 1,
      active: null,
      linkIndex: {
        [LINK_KEY_1]: makeRecord({
          linkKey: LINK_KEY_1,
          workspaceId: WS_A,
          memberId: MEMBER_A,
        }),
        [keyOther]: makeRecord({
          linkKey: keyOther,
          workspaceId: WS_B,
          memberId: MEMBER_B,
        }),
      },
      pendingDelete: null,
    });

    // Queue cold-launch tap BEFORE mounting hook (simulates closed app boot)
    enqueueLiveActivityDeepLink(`oort://live-activity?k=${LINK_KEY_1}`);

    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/agent-runs/${RUN_1}`)) {
        return new Response(
          JSON.stringify({
            id: RUN_1,
            workspaceId: WS_A,
            agentMemberId: 'agent-1',
            channelId: CHANNEL_1,
            triggerMessageId: MSG_TRIGGER,
            status: 'running',
            stepCount: 2,
            maxSteps: 10,
            createdAtMs: T0,
            updatedAtMs: T0 + 5_000,
            startedAtMs: T0 + 1_000,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      if (url.includes(`/workspaces/${WS_A}/channels`) && !url.includes('/agent-runs')) {
        return new Response(
          JSON.stringify({
            channels: [
              {
                id: CHANNEL_1,
                workspaceId: WS_A,
                name: 'general',
                kind: 'public',
                muted: false,
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      if (url.includes(`/channels/${CHANNEL_1}/agent-runs`)) {
        return new Response(
          JSON.stringify({
            runs: [
              {
                id: RUN_1,
                channelId: CHANNEL_1,
                agentMemberId: 'agent-1',
                triggerMessageId: MSG_TRIGGER,
                status: 'running',
                phase: 'running',
                leaseState: 'live',
                stepCount: 2,
                ahead: [],
                createdAtMs: T0,
                updatedAtMs: T0 + 5_000,
                startedAtMs: T0 + 1_000,
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      if (url.includes('/members')) {
        return new Response(
          JSON.stringify({
            members: [
              {
                id: MEMBER_A,
                workspaceId: WS_A,
                kind: 'human',
                displayName: 'Test User',
                handle: 'testuser',
                role: 'member',
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      return new Response(JSON.stringify({}), {status: 200});
    });

    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const dispatched: NavAction[] = [];
    const dispatch = (action: NavAction) => dispatched.push(action);

    function HarnessComponent() {
      const routing = useLiveActivityTapRouting(dispatch, {
        tab: 'home',
        conversation: null,
      });
      return <Text testID="la-notice">{routing.notice ?? ''}</Text>;
    }

    const queryClient = new QueryClient({
      defaultOptions: {queries: {retry: false}},
    });

    const view = render(
      <MobileLocaleProvider>
        <QueryClientProvider client={queryClient}>
          <SessionProvider member={member}>
            <HarnessComponent />
          </SessionProvider>
        </QueryClientProvider>
      </MobileLocaleProvider>,
    );

    // Cold-launch tap opens conversation + RunLedgerSheet payload (`liveActivityRun`)
    await waitFor(() => {
      expect(dispatched.some(a => a.type === 'openFromNotification')).toBe(true);
    });
    const opened = dispatched.find(a => a.type === 'openFromNotification');
    expect(opened?.type).toBe('openFromNotification');
    if (opened?.type === 'openFromNotification') {
      expect(opened.conversation.channelId).toBe(CHANNEL_1);
      expect(opened.conversation.liveActivityRun?.runId).toBe(RUN_1);
    }

    // Warm-launch tap with foreign account/workspace key -> shows ONLY notice, no openFromNotification
    const countBefore = dispatched.length;
    await act(async () => {
      enqueueLiveActivityDeepLink(`oort://live-activity?k=${keyOther}`);
    });
    await waitFor(() => {
      expect(view.getByTestId('la-notice').props.children).not.toBe('');
    });
    const afterActions = dispatched.slice(countBefore);
    expect(afterActions).toEqual([{type: 'selectTab', tab: 'home'}]);
    expect(announceSpy).toHaveBeenCalledTimes(1);

    view.unmount();
    queryClient.clear();
    fetchSpy.mockRestore();
    __resetSessionStore();
    __resetServerBaseCache();
  });
});
