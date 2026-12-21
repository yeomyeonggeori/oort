import React from 'react';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, screen, waitFor} from '@testing-library/react-native';
import {createLocaleService, resolveLocaleContext} from '@momo/core/i18n';
import {catalog as enCatalog} from '@momo/core/i18n/generated/en-US';
import {catalog as esCatalog} from '@momo/core/i18n/generated/es-419';
import {catalog as frCatalog} from '@momo/core/i18n/generated/fr-FR';
import {catalog as jaCatalog} from '@momo/core/i18n/generated/ja-JP';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {catalog as zhHansCatalog} from '@momo/core/i18n/generated/zh-Hans';
import {catalog as zhHantCatalog} from '@momo/core/i18n/generated/zh-Hant';
import {
  CHANNEL_AUTOMATION_NOTICE_SOURCE,
  formatChannelAutomationNotice,
  parseChannelAutomationNotice,
} from '@momo/core/features/timeline/channelAutomationNotice';
import {
  projectSignalInboxItems,
  SIGNAL_UNCLAIMED_ESCALATION_MS,
  type ServerInboxSignalItem,
} from '@momo/core/features/inbox/signalInbox';
import type {Channel, Member} from '@momo/core/lib/api';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {
  ConnectionProvider,
  NO_FEED,
  type SocketFeed,
} from '../src/features/connection/ConnectionProvider';
import {
  dedupeChannelNoticeTimelineItems,
  isSystemLineMessage,
} from '../src/features/conversation/systemLineRows';
import {
  canActOnSignalAddress,
  signalRowView,
  toMobileInboxSignals,
} from '../src/features/inbox/inboxSignalModel';
import {workspaceKeys} from '../src/features/workspace/queries';
import InboxScreen from '../src/screens/InboxScreen';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ASSIGNEE = '11111111-1111-4111-8111-111111117471';
const WS = '22222222-2222-4222-8222-222222227471';
const CH_QA = 'aaaaaaaa-0000-4000-8000-000000007471';
const CH_PUB = 'aaaaaaaa-0000-4000-8000-000000007472';
const HANGUL = /[\uAC00-\uD7A3]/;
const QA_CHANNEL = {id: CH_QA, kind: 'private', name: 'qa-signals'} as const;

const ALL_CATALOGS = {
  'ko-KR': koCatalog,
  'en-US': enCatalog,
  'ja-JP': jaCatalog,
  'zh-Hans': zhHansCatalog,
  'zh-Hant': zhHantCatalog,
  'es-419': esCatalog,
  'fr-FR': frCatalog,
} as const;

type LocaleTag = keyof typeof ALL_CATALOGS;

function makeLocale(tag: LocaleTag) {
  const svc = createLocaleService(
    resolveLocaleContext(tag, {languages: [tag], timeZone: 'Asia/Seoul'}),
  );
  svc.updateContext({
    ...svc.context,
    messageLocale: tag,
    catalog: ALL_CATALOGS[tag],
  });
  return svc;
}

function makeServerSignal(
  overrides: Partial<ServerInboxSignalItem> = {},
): ServerInboxSignalItem {
  return {
    id: overrides.id ?? 'row-1',
    signalId: overrides.signalId ?? 'sig-1',
    installationId: overrides.installationId ?? 'wh-1',
    channelId: overrides.channelId ?? CH_QA,
    channelName: overrides.channelName ?? 'qa-signals',
    messageId: overrides.messageId ?? 'msg-1',
    messageSeq: overrides.messageSeq ?? 12,
    addressLabel: overrides.addressLabel ?? 'QA Feedback',
    assignedHumanId: overrides.assignedHumanId ?? ASSIGNEE,
    status: overrides.status ?? 'received',
    severity: overrides.severity ?? 'normal',
    automationStage: overrides.automationStage ?? 'pull_request',
    summary: overrides.summary ?? 'Checkout button unresponsive',
    createdAtMs: overrides.createdAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 5_000,
    updatedAtMs: overrides.updatedAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 5_000,
    claimedAtMs: overrides.claimedAtMs ?? null,
    readAtMs: overrides.readAtMs ?? null,
    prUrl: overrides.prUrl ?? 'https://github.com/acme/oort/pull/99',
    prNumber: overrides.prNumber ?? 99,
    pausedReason: overrides.pausedReason ?? null,
    failureReason: overrides.failureReason ?? null,
    automationPaused: overrides.automationPaused ?? false,
  };
}

describe('모바일 S10 · S11 (#7471)', () => {
  afterEach(() => {
    cleanup();
  });

  it('S10: 폰 타임라인 시스템 줄은 서버 출처가 확인된 비공개 알림 시작 · 해제 · 신호 설정 변경 5종을 인식하고 다시 읽어도 중복 0건이다', () => {
    const startMsg = {
      id: 'm-1',
      seq: 1,
      channelId: 'ch-priv',
      authorMemberId: 'admin-1',
      type: 'system' as const,
      hlcTs: NOW,
      hlcCount: 0,
      body: 'https://hooks.slack.com/services/T1/B2/SECRET_LEAK',
      props: {
        source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
        kind: 'outbound_private_started',
        noticeKey: 'evt-start-1',
        actorName: '지민',
        url: 'https://hooks.slack.com/services/T1/B2/SECRET_LEAK',
      },
      state: 'sent' as const,
      createdAtMs: NOW,
    };
    expect(isSystemLineMessage(startMsg)).toBe(true);

    const notice = parseChannelAutomationNotice(startMsg);
    expect(notice?.destinationHost).toBe('hooks.slack.com');
    const ko = makeLocale('ko-KR');
    const text = formatChannelAutomationNotice(notice!, ko.formatMessage);
    expect(text).toContain('지민');
    expect(text).toContain('hooks.slack.com');
    expect(text).not.toContain('SECRET_LEAK');
    expect(text).not.toContain('https://');

    const deduped = dedupeChannelNoticeTimelineItems([
      {kind: 'message', key: 'a', startsGroup: true, message: startMsg},
      {kind: 'message', key: 'b', startsGroup: true, message: {...startMsg, id: 'm-1-dup', seq: 2}},
    ]);
    expect(deduped).toHaveLength(1);
  });

  it('S10 보안 대조(High 1): 같은 type: system이라도 서버 출처가 없거나 별칭 kind인 행은 안내 · 중복 제거에서 제외한다', () => {
    const genuine = {
      id: 'm-genuine',
      seq: 2,
      channelId: 'ch-priv',
      authorMemberId: 'admin-1',
      type: 'system' as const,
      hlcTs: NOW,
      hlcCount: 0,
      body: '',
      props: {
        source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
        kind: 'outbound_private_stopped',
        noticeKey: 'evt-stop-1',
        actorName: '관리자',
      },
      state: 'sent' as const,
      createdAtMs: NOW,
    };
    const forgedNoSource = {
      ...genuine,
      id: 'm-forged',
      seq: 1,
      authorMemberId: 'member-attacker',
      body: 'spoofed stop',
      props: {
        kind: 'outbound_private_stopped',
        noticeKey: 'evt-stop-1',
        actorMemberId: 'admin-1',
        actorName: '관리자',
      },
    };
    const aliasKind = {
      ...genuine,
      id: 'm-alias',
      seq: 3,
      props: {
        source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
        kind: 'private_outbound_stopped',
        noticeKey: 'evt-alias-1',
      },
    };

    expect(isSystemLineMessage(genuine)).toBe(true);
    expect(isSystemLineMessage(forgedNoSource)).toBe(false);
    expect(parseChannelAutomationNotice(forgedNoSource)).toBeNull();
    expect(isSystemLineMessage(aliasKind)).toBe(false);
    expect(parseChannelAutomationNotice(aliasKind)).toBeNull();

    // 위조 행이 먼저 와도 진짜 서버 안내를 중복 제거로 지우지 못한다.
    const deduped = dedupeChannelNoticeTimelineItems([
      {kind: 'message', key: 'forged', startsGroup: true, message: forgedNoSource},
      {kind: 'message', key: 'genuine', startsGroup: true, message: genuine},
    ]);
    expect(deduped.map(entry => entry.key)).toEqual(['forged', 'genuine']);
  });

  it('S11: 같은 신호는 담당자의 처리할 일에 1건이고 비관리자 · 에이전트 · 채널 이탈은 주소 조작이 0개다', () => {
    const projectedMember = projectSignalInboxItems(
      [
        makeServerSignal({signalId: 'sig-dup', status: 'received'}),
        makeServerSignal({signalId: 'sig-dup', status: 'paused', automationPaused: true}),
      ],
      {
        viewerMemberId: ASSIGNEE,
        viewerRole: 'member',
        viewerMemberKind: 'human',
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: true,
        nowMs: NOW,
      },
    );
    expect(projectedMember).toHaveLength(1);
    const mobileMember = toMobileInboxSignals(projectedMember, {
      onClaim: jest.fn(),
      onOpen: jest.fn(),
      onOpenPr: jest.fn(),
      onViewAddress: jest.fn(),
      onResumeAutomation: jest.fn(),
    });
    expect(mobileMember[0]?.onViewAddress).toBeUndefined();
    expect(mobileMember[0]?.onResumeAutomation).toBeUndefined();
    expect(canActOnSignalAddress('member')).toBe(false);
    expect(canActOnSignalAddress('admin', {memberKind: 'agent', hasChannelAccess: true, rosterReady: true})).toBe(false);
    expect(canActOnSignalAddress('admin', {memberKind: 'human', hasChannelAccess: false, rosterReady: true})).toBe(false);

    const projectedAdmin = projectSignalInboxItems(
      [makeServerSignal({signalId: 'sig-admin', status: 'paused', automationPaused: true})],
      {
        viewerMemberId: ASSIGNEE,
        viewerRole: 'admin',
        viewerMemberKind: 'human',
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: true,
        nowMs: NOW,
      },
    );
    const mobileAdmin = toMobileInboxSignals(projectedAdmin, {
      onViewAddress: jest.fn(),
      onResumeAutomation: jest.fn(),
    });
    expect(mobileAdmin[0]?.onViewAddress).toBeDefined();
    expect(mobileAdmin[0]?.onResumeAutomation).toBeDefined();
    expect(canActOnSignalAddress('admin', {memberKind: 'human', hasChannelAccess: true, rosterReady: true})).toBe(true);
  });

  it('화면 낭독 순서(accessibilityLabel)에 출처 · 제목 · 시각 · 요약이 순서대로 담기고 영어 화면 한글 0개다', () => {
    const en = makeLocale('en-US');
    const projected = projectSignalInboxItems(
      [makeServerSignal({signalId: 'sig-a11y', status: 'failed'})],
      {
        viewerMemberId: ASSIGNEE,
        viewerRole: 'member',
        viewerMemberKind: 'human',
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: true,
        nowMs: NOW,
      },
    );
    const mobileItems = toMobileInboxSignals(projected, {onOpen: jest.fn()});
    const view = signalRowView({
      signal: mobileItems[0]!,
      nowMs: NOW,
      formatMessage: en.formatMessage,
    });
    expect(view.accessibilityLabel).not.toMatch(HANGUL);
    expect(view.accessibilityLabel).toContain('QA Feedback');
    expect(view.accessibilityLabel).toContain('Checkout button unresponsive');
    const sourceIdx = view.accessibilityLabel.indexOf(view.source);
    const titleIdx = view.accessibilityLabel.indexOf(view.title);
    const previewIdx = view.accessibilityLabel.indexOf(view.preview);
    expect(sourceIdx).toBeGreaterThanOrEqual(0);
    expect(titleIdx).toBeGreaterThan(sourceIdx);
    expect(previewIdx).toBeGreaterThan(titleIdx);
  });

  it('S11 보안 대조(High 2): 같은 사람 관리자가 비공개 채널을 떠난 뒤 받은함 갱신이 실패(500)해도 카드 · 낭독 · 조작이 모두 사라지고 캐시에서도 빠진다', async () => {
    const origFetch = globalThis.fetch;
    const self: Member = {
      id: ASSIGNEE,
      workspaceId: WS,
      kind: 'human',
      displayName: '한지후',
      handle: 'jihu',
    };
    __resetSessionStore();
    __resetServerBaseCache();
    setServerBase('https://api.example.com');
    sessionPort.applyLogin({
      accessToken: 'tok-7471',
      refreshToken: 'ref-7471',
      realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
      member: self,
    });

    const json = (status: number, body: unknown): Response =>
      ({status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body)}) as unknown as Response;

    let failInbox = false;
    let currentChannels: Channel[] = [
      {id: CH_QA, workspaceId: WS, kind: 'private', name: 'qa-signals', muted: false},
      {id: CH_PUB, workspaceId: WS, kind: 'public', name: 'general', muted: false},
    ];
    const staleInboxPayload = {
      items: [],
      nextCursor: null,
      unreadCount: 2,
      signalItems: [
        {
          id: 'row-priv',
          signalId: 'sig-priv-leave',
          installationId: 'wh-priv',
          channelId: CH_QA,
          channelName: 'qa-signals',
          messageId: 'msg-priv',
          messageSeq: 12,
          addressLabel: '비공개 결제 주소',
          assignedHumanId: ASSIGNEE,
          status: 'paused',
          severity: 'urgent',
          automationStage: 'pull_request',
          summary: '비공개 방 결제 멈춤',
          createdAt: new Date(NOW - 30 * 60_000).toISOString(),
          prUrl: 'https://github.com/acme/oort/pull/910',
          automationPaused: true,
        },
        {
          id: 'row-pub',
          signalId: 'sig-pub-stay',
          installationId: 'wh-pub',
          channelId: CH_PUB,
          channelName: 'general',
          messageId: 'msg-pub',
          messageSeq: 13,
          addressLabel: '공개 상태 주소',
          assignedHumanId: ASSIGNEE,
          status: 'failed',
          severity: 'normal',
          automationStage: 'triage_and_work',
          summary: '공개 방 실패',
          createdAt: new Date(NOW - 30 * 60_000).toISOString(),
        },
      ],
    };

    globalThis.fetch = jest.fn(async (url: string) => {
      const parsed = new URL(String(url));
      if (/\/inbox(\/|$)/.test(parsed.pathname)) {
        if (parsed.searchParams.get('limit') === '1') {
          return json(200, {items: [], nextCursor: null, unreadCount: 0});
        }
        if (failInbox) {
          return json(500, {error: {code: 'internal', message: 'inbox down'}});
        }
        return json(200, staleInboxPayload);
      }
      if (parsed.pathname.includes('/roster')) {
        return json(200, {
          members: [
            {
              id: ASSIGNEE,
              workspaceId: WS,
              kind: 'human',
              role: 'admin',
              status: 'active',
              displayName: '한지후',
              handle: 'jihu',
              channelCount: currentChannels.length,
              channelIds: currentChannels.map(ch => ch.id),
              capabilities: [],
              createdAtMs: 0,
              updatedAtMs: 0,
            },
          ],
        });
      }
      if (parsed.pathname.includes('/channels')) {
        return json(200, {channels: currentChannels});
      }
      if (parsed.pathname.includes('/approvals')) {
        return json(200, {approvals: []});
      }
      if (parsed.pathname.includes('/read-state')) {
        return json(200, {read_states: []});
      }
      if (parsed.pathname.includes('/notification-rules')) {
        return json(200, {dnd: false});
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {retry: false, gcTime: Infinity},
        mutations: {retry: false, gcTime: 0},
      },
    });
    const feedRef: React.MutableRefObject<SocketFeed> = {current: NO_FEED};

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <SessionProvider member={self}>
            <ConnectionProvider feedRef={feedRef}>
              <InboxScreen active onOpenConversation={jest.fn()} />
            </ConnectionProvider>
          </SessionProvider>
        </QueryClientProvider>,
      );

      // 1) 양성 대조: 비공개 채널 멤버인 사람 관리자에게 카드 · 낭독 · 주소 조작이 모두 보인다.
      await waitFor(
        () => {
          expect(screen.getByTestId('inbox-signal-row-sig-priv-leave')).toBeTruthy();
          expect(screen.getByTestId('inbox-signal-view-address-sig-priv-leave')).toBeTruthy();
          expect(screen.getByTestId('inbox-signal-resume-sig-priv-leave')).toBeTruthy();
        },
        {timeout: 10_000},
      );
      expect(screen.getByLabelText(/비공개 방 결제 멈춤/)).toBeTruthy();
      expect(screen.getByTestId('inbox-signal-row-sig-pub-stay')).toBeTruthy();
      // #7997: 인수 API가 없는 동안 폰 받은함에서 내가 맡을게요 단추는 닫혀 있고 신호 열기만 보인다.
      expect(screen.queryByTestId('inbox-signal-claim-sig-pub-stay')).toBeNull();
      expect(screen.getByTestId('inbox-signal-open-sig-pub-stay')).toBeTruthy();

      // 2) 같은 계정이 비공개 채널을 떠남 + 받은함 재조회 실패(500)로 이전 데이터가 남는 상황.
      failInbox = true;
      currentChannels = currentChannels.filter(ch => ch.id !== CH_QA);
      await act(async () => {
        queryClient.setQueryData<Channel[]>(workspaceKeys.channels(WS), currentChannels);
        void queryClient.invalidateQueries({queryKey: ['inbox', WS]});
      });

      // 카드 · 낭독 · 조작이 모두 즉시 사라지고, 공개 채널 신호만 남는다.
      await waitFor(
        () => expect(screen.queryByTestId('inbox-signal-row-sig-priv-leave')).toBeNull(),
        {timeout: 10_000},
      );
      expect(screen.queryByTestId('inbox-signal-view-address-sig-priv-leave')).toBeNull();
      expect(screen.queryByTestId('inbox-signal-resume-sig-priv-leave')).toBeNull();
      expect(screen.queryByLabelText(/비공개 방 결제 멈춤/)).toBeNull();
      expect(screen.queryByLabelText(/qa-signals/)).toBeNull();
      expect(screen.getByTestId('inbox-signal-row-sig-pub-stay')).toBeTruthy();

      // 캐시된 이전 받은함 자료에서도 비공개 채널 신호가 제거됐다.
      const cached = queryClient.getQueryData<{
        pages: Array<{signalItems?: Array<{signalId: string}>}>;
      }>(['inbox', WS, 'all']);
      expect(cached?.pages[0]?.signalItems?.map(s => s.signalId)).toEqual(['sig-pub-stay']);
    } finally {
      queryClient.clear();
      globalThis.fetch = origFetch;
      __resetSessionStore();
      __resetServerBaseCache();
    }
  });

  it('S10 #7997: 서버 보호 형식 event_subscription_channel_notice(시작 · 종료 · 삭제, body 없음, source 없음)를 폰 타임라인 시스템 줄이 7개 언어로 읽는다', () => {
    const attached = {
      id: 'm-sub-attach',
      seq: 11,
      channelId: CH_QA,
      authorMemberId: 'admin-1',
      type: 'system' as const,
      hlcTs: NOW,
      hlcCount: 0,
      body: undefined,
      props: {
        kind: 'event_subscription_channel_notice',
        action: 'attached',
        actor_member_id: 'admin-1',
        destination_host: 'hooks.slack.com',
      },
      state: 'sent' as const,
      createdAtMs: NOW,
    };
    const detached = {
      id: 'm-sub-detach',
      seq: 12,
      channelId: CH_QA,
      authorMemberId: 'admin-1',
      type: 'system' as const,
      hlcTs: NOW + 1_000,
      hlcCount: 0,
      body: undefined,
      props: {
        kind: 'event_subscription_channel_notice',
        action: 'detached',
        actor_member_id: 'admin-1',
        destination_host: 'hooks.slack.com',
      },
      state: 'sent' as const,
      createdAtMs: NOW + 1_000,
    };
    const badText = {
      ...attached,
      id: 'm-sub-spoof',
      type: 'text' as const,
    };

    expect(isSystemLineMessage(attached)).toBe(true);
    expect(isSystemLineMessage(detached)).toBe(true);
    expect(isSystemLineMessage(badText)).toBe(false);

    const parsedAttached = parseChannelAutomationNotice(attached);
    const parsedDetached = parseChannelAutomationNotice(detached);
    expect(parsedAttached?.kind).toBe('outbound_private_started');
    expect(parsedAttached?.destinationHost).toBe('hooks.slack.com');
    expect(parsedDetached?.kind).toBe('outbound_private_stopped');

    const lookup = {
      resolveMemberName: (id: string) => (id === 'admin-1' ? 'AdminA' : undefined),
    };
    for (const tag of Object.keys(ALL_CATALOGS) as LocaleTag[]) {
      const svc = makeLocale(tag);
      const startText = formatChannelAutomationNotice(parsedAttached!, svc.formatMessage, lookup);
      const stopText = formatChannelAutomationNotice(parsedDetached!, svc.formatMessage, lookup);
      expect(startText).toContain('AdminA');
      expect(startText).toContain('hooks.slack.com');
      expect(stopText).toContain('AdminA');
      if (tag === 'en-US') {
        expect(startText).not.toMatch(HANGUL);
        expect(stopText).not.toMatch(HANGUL);
      }
    }

    const deduped = dedupeChannelNoticeTimelineItems([
      {kind: 'message', key: 'a1', startsGroup: true, message: attached},
      {kind: 'message', key: 'a2', startsGroup: true, message: {...attached}},
      {kind: 'message', key: 'd1', startsGroup: true, message: detached},
    ]);
    expect(deduped.map(entry => entry.key)).toEqual(['a1', 'd1']);
  });

  it('S11 #7997: 인수 API가 없는 기본 상태에서 toMobileInboxSignals는 onClaim을 닫아 두고 지원 확인 시에만 연다', () => {
    const projectedClosed = projectSignalInboxItems([makeServerSignal({signalId: 'sig-no-claim'})], {
      viewerMemberId: ASSIGNEE,
      viewerRole: 'admin',
      viewerMemberKind: 'human',
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    const mobileClosed = toMobileInboxSignals(projectedClosed, {
      onClaim: jest.fn(),
      onOpen: jest.fn(),
    });
    expect(mobileClosed).toHaveLength(1);
    expect(mobileClosed[0]?.onClaim).toBeUndefined();
    expect(mobileClosed[0]?.onOpen).toBeDefined();

    const projectedOpen = projectSignalInboxItems([makeServerSignal({signalId: 'sig-can-claim'})], {
      viewerMemberId: ASSIGNEE,
      viewerRole: 'admin',
      viewerMemberKind: 'human',
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      handoffApiAvailable: true,
      nowMs: NOW,
    });
    const mobileOpen = toMobileInboxSignals(projectedOpen, {
      onClaim: jest.fn(),
      onOpen: jest.fn(),
    });
    expect(mobileOpen).toHaveLength(1);
    expect(mobileOpen[0]?.onClaim).toBeDefined();
  });
});
