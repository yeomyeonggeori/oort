import type {Member, Message} from '@momo/core/lib/api';
import NetInfo from '@react-native-community/netinfo';
import {createLocaleService, resolveLocaleContext} from '@momo/core/i18n';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import AppShell from '../src/shell/AppShell';
import {MessageActionSheet} from '../src/features/conversation/MessageActionSheet';
import {
  jumpMissedNotice,
  jumpNoticeSpeech,
} from '../src/features/conversation/jumpNotice';
import {resetMobileMentionRenotifyStore} from '../src/features/conversation/useMentionRenotify';
import {setHapticMode} from '../src/lib/haptics';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {
  releaseReduceMotion,
  setReduceMotion as setSheetReduceMotion,
} from './fixtures/sheetContract';

const WS = '22222222-2222-4222-8222-222222222222';
const ME = '11111111-1111-4111-8111-111111111111';
const SENDER = '33333333-3333-4333-8333-333333333333';
const PUBLIC_CH = 'aaaaaaaa-0000-4000-8000-000000000001';
const DM_CH = 'aaaaaaaa-0000-4000-8000-000000000002';
const PRIVATE_CH = 'aaaaaaaa-0000-4000-8000-000000000003';
const MSG_RENOTIFY = 'bbbbbbbb-0000-4000-8000-000000000011';
const MSG_OTHER = 'bbbbbbbb-0000-4000-8000-000000000012';
const MSG_PRIV_EXTRA = 'bbbbbbbb-0000-4000-8000-000000000013';
const ITEM_RENOTIFY = 'cccccccc-0000-4000-8000-000000000021';
const ITEM_OTHER = 'cccccccc-0000-4000-8000-000000000022';
const ITEM_PRIV_EXTRA = 'cccccccc-0000-4000-8000-000000000023';
const BASE = 'https://api.example.com';

const netInfo = NetInfo as unknown as {
  __emit: (state: {isConnected: boolean; isInternetReachable: boolean}) => void;
};

const SELF: Member = {
  id: ME,
  workspaceId: WS,
  kind: 'human',
  displayName: '수신자',
  handle: 'recipient',
};
const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};
const ROSTER = [
  {
    id: ME,
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '수신자',
    handle: 'recipient',
    channelCount: 3,
    channelIds: [PUBLIC_CH, DM_CH, PRIVATE_CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
  {
    id: SENDER,
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '작성자',
    handle: 'sender',
    channelCount: 3,
    channelIds: [PUBLIC_CH, DM_CH, PRIVATE_CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
];
const CHANNELS = [
  {id: PUBLIC_CH, workspaceId: WS, kind: 'public', name: '일반', muted: false},
  {id: DM_CH, workspaceId: WS, kind: 'dm', dmKey: 'a', memberIds: [ME, SENDER], muted: false},
  {id: PRIVATE_CH, workspaceId: WS, kind: 'private', name: '비공개', muted: false},
];

const json = (status: number, body: unknown): Response =>
  ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

function sampleMessage(): Message {
  return {
    id: MSG_RENOTIFY,
    channelId: PUBLIC_CH,
    seq: 42,
    hlcTs: 42,
    hlcCount: 0,
    authorMemberId: ME,
    type: 'text',
    body: '@sender 테스트 멘션 본문 확인 요청',
    state: 'sent',
    createdAtMs: Date.now() - 25 * 60 * 60 * 1000,
  };
}

beforeEach(() => {
  setHapticMode('off');
  setSheetReduceMotion(true);
  resetMobileMentionRenotifyStore();
  __resetSessionStore();
  __resetServerBaseCache();
});

afterEach(() => {
  act(() => {
    netInfo.__emit({isConnected: true, isInternetReachable: true});
  });
  cleanup();
  releaseReduceMotion();
  jest.restoreAllMocks();
});

describe('phone mentionRenotify R1 sheet & R4 jump notice', () => {
  const baseAvailability = {
    reply: true,
    quote: true,
    react: true,
    pin: true,
    remind: false,
    markUnread: false,
    edit: true,
    delete: true,
  };

  it('shows enabled renotify row with once hint and invokes onRenotify on press (R1-c)', () => {
    const onRenotify = jest.fn();
    render(
      <MessageActionSheet
        message={sampleMessage()}
        chips={[]}
        availability={baseAvailability}
        authorLabel="수신자"
        renotify={{
          title: '다시 알리기',
          detail: '한 번만 보낼 수 있어요',
          disabled: false,
          warnDetail: false,
          alreadyRequested: false,
        }}
        onRenotify={onRenotify}
        onClose={jest.fn()}
        onToggleReaction={jest.fn()}
        onReply={jest.fn()}
        onEdit={jest.fn()}
        onDelete={jest.fn()}
      />,
    );

    fireEvent.press(screen.getByTestId('sheet-more'));
    const row = screen.getByTestId('sheet-renotify');
    expect(screen.getByText('다시 알리기')).toBeTruthy();
    expect(screen.getByText('한 번만 보낼 수 있어요')).toBeTruthy();
    fireEvent.press(row);
    expect(onRenotify).toHaveBeenCalledTimes(1);
  });

  it('keeps disabled renotify row unpressable (R1-d) and hides it when null', () => {
    const onRenotify = jest.fn();
    const {rerender} = render(
      <MessageActionSheet
        message={sampleMessage()}
        chips={[]}
        availability={baseAvailability}
        authorLabel="수신자"
        renotify={{
          title: '다시 알리기',
          detail: '고친 글은 다시 알릴 수 없어요',
          disabled: true,
          warnDetail: false,
          alreadyRequested: false,
        }}
        onRenotify={onRenotify}
        onClose={jest.fn()}
        onToggleReaction={jest.fn()}
        onReply={jest.fn()}
        onEdit={jest.fn()}
        onDelete={jest.fn()}
      />,
    );

    fireEvent.press(screen.getByTestId('sheet-more'));
    const row = screen.getByTestId('sheet-renotify');
    expect(screen.getByText('고친 글은 다시 알릴 수 없어요')).toBeTruthy();
    fireEvent.press(row);
    expect(onRenotify).not.toHaveBeenCalled();

    rerender(
      <MessageActionSheet
        message={sampleMessage()}
        chips={[]}
        availability={baseAvailability}
        authorLabel="수신자"
        renotify={null}
        onRenotify={onRenotify}
        onClose={jest.fn()}
        onToggleReaction={jest.fn()}
        onReply={jest.fn()}
        onEdit={jest.fn()}
        onDelete={jest.fn()}
      />,
    );
    expect(screen.queryByTestId('sheet-renotify')).toBeNull();
  });

  it('produces exact R4-d missing-message notice for renotify jump', () => {
    const ko = createLocaleService({
      ...resolveLocaleContext('ko-KR', {
        languages: ['ko-KR'],
        timeZone: 'Asia/Seoul',
        hourCycle: 'h23',
      }),
      catalog: koCatalog,
    });
    const notice = jumpMissedNotice('unknown', 'renotify', ko.formatMessage);
    expect(notice.headline).toBe('이 메시지는 이 채널에 더 이상 없어요. 최근 대화로 열었어요.');
    expect(notice.detail).toBe('');
    expect(jumpNoticeSpeech(notice)).toBe(notice.headline);
  });
});

describe('phone mentionRenotify R3 InboxScreen section, deduplication, and jump', () => {
  interface InboxWorld {
    legacyServer?: boolean;
    renotifyChannelId?: string;
    includePrivateChannel?: boolean;
    includePrivateExtraItem?: boolean;
    inboxStatus?: number;
    omitRenotify?: boolean;
    omitPrivateItems?: boolean;
    emptyInbox?: boolean;
    gcTime?: number;
    multiPage?: boolean;
    page2Status?: number;
    holdInbox?: (filter: string) => Promise<{emptyInbox?: boolean} | void> | null;
    holdPage2?: () => Promise<void> | null;
  }

  async function mountInboxApp(world: InboxWorld = {}) {
    setServerBase(BASE);
    sessionPort.applyLogin(LOGIN_BODY);

    const now = Date.now();
    const requestedAt = new Date(now - 60_000).toISOString();
    const expiresAt = new Date(now + 23 * 60 * 60 * 1000).toISOString();
    const createdAt = new Date(now - 26 * 60 * 60 * 1000).toISOString();
    const readCalls: string[] = [];
    const inboxListQueries: string[] = [];
    const targetChannel = world.renotifyChannelId ?? PUBLIC_CH;

    const fetchMock = jest.fn(async (url: string, init?: {method?: string}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/auth/refresh')) {
        return json(200, LOGIN_BODY);
      }
      if (parsed.pathname.endsWith('/roster') || parsed.pathname.endsWith('/members')) {
        return json(200, {members: ROSTER});
      }
      if (parsed.pathname.endsWith('/channels')) {
        const channels =
          world.includePrivateChannel === false
            ? CHANNELS.filter(ch => ch.id !== PRIVATE_CH)
            : CHANNELS;
        return json(200, {channels});
      }
      if (parsed.pathname.includes('/read-state')) {
        return json(200, {
          read_states: [
            {channel_id: PUBLIC_CH, last_read_seq: 40, latest_seq: 43, unread_count: 2, mention_count: 2},
            {channel_id: PRIVATE_CH, last_read_seq: 10, latest_seq: 12, unread_count: 2, mention_count: 2},
            {channel_id: DM_CH, last_read_seq: 5, latest_seq: 5, unread_count: 0, mention_count: 0},
          ],
        });
      }
      if (/\/inbox(\/|$)/.test(parsed.pathname)) {
        if (world.legacyServer) {
          return json(404, {error: {code: 'not_found', message: 'not found'}});
        }
        if (parsed.pathname.endsWith('/read') && (init?.method === 'PUT' || init?.method === 'POST')) {
          readCalls.push(parsed.pathname);
          return json(200, {id: ITEM_RENOTIFY, readAt: new Date(now).toISOString(), unreadCount: 1});
        }
        const probe = parsed.searchParams.get('limit') === '1';
        if (probe) {
          return json(200, {items: [], nextCursor: null, unreadCount: 2});
        }
        const filterParam = parsed.searchParams.get('filter') ?? 'all';
        const cursorParam = parsed.searchParams.get('cursor');
        inboxListQueries.push(filterParam);
        if (cursorParam) {
          const hold2 = world.holdPage2?.();
          if (hold2) await hold2;
          if (world.page2Status && world.page2Status >= 400) {
            return json(world.page2Status, {error: {code: 'server_error', message: 'page2 failed'}});
          }
          return json(200, {
            items: [
              {
                id: '00000000-0000-7000-8000-000000004099',
                kind: 'mention',
                reasons: ['mention'],
                channel: {id: PUBLIC_CH, name: '일반', kind: 'public'},
                message: {
                  id: '00000000-0000-7000-8000-000000003099',
                  seq: 39,
                  authorMemberId: SENDER,
                  preview: '@recipient 둘째 쪽 공개 테스트 문구',
                  deleted: false,
                },
                actorMemberId: SENDER,
                createdAt: requestedAt,
                readAt: null,
              },
            ],
            nextCursor: null,
            unreadCount: 1,
          });
        }
        const hold = world.holdInbox?.(filterParam);
        const holdOverride = hold ? await hold : undefined;
        if (world.inboxStatus && world.inboxStatus >= 400) {
          return json(world.inboxStatus, {error: {code: 'forbidden', message: 'forbidden'}});
        }
        const isEmpty =
          holdOverride && typeof holdOverride === 'object' && holdOverride.emptyInbox !== undefined
            ? holdOverride.emptyInbox
            : world.emptyInbox;
        if (isEmpty) {
          return json(200, {items: [], nextCursor: null, unreadCount: 0});
        }
        if (filterParam === 'dm') {
          return json(200, {items: [], nextCursor: null, unreadCount: 0});
        }
        const renotifyChannelObj =
          targetChannel === PRIVATE_CH
            ? {id: PRIVATE_CH, name: '비공개', kind: 'private'}
            : {id: PUBLIC_CH, name: '일반', kind: 'public'};
        const items: unknown[] = [];
        if (!world.omitPrivateItems) {
          items.push({
            id: ITEM_RENOTIFY,
            kind: 'mention',
            reasons: ['mention'],
            channel: renotifyChannelObj,
            message: {
              id: MSG_RENOTIFY,
              seq: targetChannel === PRIVATE_CH ? 11 : 42,
              authorMemberId: SENDER,
              preview: '@recipient 테스트 멘션 본문 확인 요청',
              deleted: false,
            },
            actorMemberId: SENDER,
            createdAt,
            readAt: null,
          });
        }
        if (world.includePrivateExtraItem && !world.omitPrivateItems) {
          items.push({
            id: ITEM_PRIV_EXTRA,
            kind: 'mention',
            reasons: ['mention'],
            channel: {id: PRIVATE_CH, name: '비공개', kind: 'private'},
            message: {
              id: MSG_PRIV_EXTRA,
              seq: 12,
              authorMemberId: SENDER,
              preview: '@recipient 비공개 채널 추가 테스트 문구',
              deleted: false,
            },
            actorMemberId: SENDER,
            createdAt: requestedAt,
            readAt: null,
          });
        }
        items.push({
          id: ITEM_OTHER,
          kind: 'mention',
          reasons: ['mention'],
          channel: {id: PUBLIC_CH, name: '일반', kind: 'public'},
          message: {
            id: MSG_OTHER,
            seq: 43,
            authorMemberId: SENDER,
            preview: '@recipient 일반 멘션 테스트 문구',
            deleted: false,
          },
          actorMemberId: SENDER,
          createdAt: requestedAt,
          readAt: null,
        });
        return json(200, {
          items,
          nextCursor: world.multiPage ? 'p2-cursor' : null,
          unreadCount: items.length,
          ...(world.omitRenotify
            ? {}
            : {
                mentionRenotify: {
                  inboxItemId: ITEM_RENOTIFY,
                  messageId: MSG_RENOTIFY,
                  channelId: targetChannel,
                  requesterMemberId: SENDER,
                  requestedAt,
                  expiresAt,
                },
              }),
        });
      }
      if (parsed.pathname.includes(`/channels/${PUBLIC_CH}/messages`)) {
        const msgs: unknown[] = [
          {
            id: MSG_OTHER,
            channelId: PUBLIC_CH,
            seq: 43,
            hlcTs: 43,
            hlcCount: 0,
            authorMemberId: SENDER,
            type: 'text',
            body: '@recipient 일반 멘션 테스트 문구',
            createdAtMs: now - 60_000,
            props: {mention_member_ids: [ME]},
          },
        ];
        if (targetChannel === PUBLIC_CH) {
          msgs.unshift({
            id: MSG_RENOTIFY,
            channelId: PUBLIC_CH,
            seq: 42,
            hlcTs: 42,
            hlcCount: 0,
            authorMemberId: SENDER,
            type: 'text',
            body: '@recipient 테스트 멘션 본문 확인 요청',
            createdAtMs: now - 26 * 60 * 60 * 1000,
            props: {mention_member_ids: [ME]},
          });
        }
        return json(200, {messages: msgs, nextBeforeSeq: null});
      }
      if (parsed.pathname.includes(`/channels/${PRIVATE_CH}/messages`)) {
        return json(200, {
          messages:
            targetChannel === PRIVATE_CH
              ? [
                  {
                    id: MSG_RENOTIFY,
                    channelId: PRIVATE_CH,
                    seq: 11,
                    hlcTs: 11,
                    hlcCount: 0,
                    authorMemberId: SENDER,
                    type: 'text',
                    body: '@recipient 테스트 멘션 본문 확인 요청',
                    createdAtMs: now - 26 * 60 * 60 * 1000,
                    props: {mention_member_ids: [ME]},
                  },
                ]
              : [],
          nextBeforeSeq: null,
        });
      }
      if (parsed.pathname.includes('/approvals')) {
        return json(200, {approvals: []});
      }
      if (parsed.pathname.includes('/agent-runs')) {
        return json(404, {error: {code: 'not_found', message: 'not found'}});
      }
      return json(200, {});
    });
    (globalThis as {fetch?: unknown}).fetch = fetchMock;

    const gcTime = world.gcTime ?? 0;
    const client = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime}, mutations: {retry: false, gcTime: 0}},
    });
    render(
      <QueryClientProvider client={client}>
        <AppShell member={SELF} />
      </QueryClientProvider>,
    );

    return {fetchMock, readCalls, inboxListQueries, client};
  }

  it('renders top section without count, deduplicates row, marks read and opens original message on press', async () => {
    const {readCalls} = await mountInboxApp();

    // Wait for Inbox tab to open or tap Inbox tab if not default.
    const inboxTab = await screen.findByTestId('tab-inbox');
    fireEvent.press(inboxTab);

    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });

    expect(screen.getByText('다시 알림')).toBeTruthy();
    // Deduplication: the renotified message preview appears exactly once (inside the top section, not duplicated below).
    expect(screen.getAllByText('@recipient 테스트 멘션 본문 확인 요청')).toHaveLength(1);
    // Regular sibling mention remains visible below.
    expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

    // Press renotify row -> marks inbox item read and navigates to channel.
    await act(async () => {
      fireEvent.press(screen.getByTestId('inbox-renotify-row'));
    });

    await waitFor(() => {
      expect(readCalls.some(path => path.includes(ITEM_RENOTIFY))).toBe(true);
    });
  });

  it('hides renotify section on legacy servers without /inbox support', async () => {
    await mountInboxApp({legacyServer: true});
    const inboxTab = await screen.findByTestId('tab-inbox');
    fireEvent.press(inboxTab);

    await waitFor(() => {
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    });
  });

  it('hides renotify and suppresses private previews on disconnect, 403 error, and lost channel access, then restores only after allowed fresh response (High 1)', async () => {
    let releaseReconnect!: () => void;
    let holdActive = false;
    const world: InboxWorld = {
      renotifyChannelId: PRIVATE_CH,
      includePrivateChannel: true,
      includePrivateExtraItem: true,
      inboxStatus: 200,
      holdInbox: () =>
        holdActive
          ? new Promise<void>(resolve => {
              releaseReconnect = resolve;
            })
          : null,
    };

    await mountInboxApp(world);
    fireEvent.press(await screen.findByTestId('tab-inbox'));

    // 1. 정상 표시: 비공개 채널 재알림 상단 노출, 일반 목록에 중복 없음, 공개 줄 유지.
    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });
    expect(screen.getAllByText('@recipient 테스트 멘션 본문 확인 요청')).toHaveLength(1);
    expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

    // 2. 연결 끊김: 같은 캐시에서 상단 재알림 제거, 재알림 미리보기가 일반 줄로 돌아오지 않음, 공개 줄 보존.
    act(() => {
      netInfo.__emit({isConnected: false, isInternetReachable: false});
    });
    await waitFor(() => {
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    });
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
    expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

    // 3. 재연결 직후 새 응답 도착 전: 캐시만으로 복원되지 않음.
    holdActive = true;
    world.inboxStatus = 403;
    act(() => {
      netInfo.__emit({isConnected: true, isInternetReachable: true});
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

    // 4. 새 응답이 403 권한 거절: 공용 가드(#7636)가 받은편지함 캐시를 비워(fail-closed) 오류 상태를 표시한다.
    holdActive = false;
    act(() => {
      releaseReconnect();
    });
    await waitFor(() => {
      expect(screen.getByTestId('inbox-error')).toBeTruthy();
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
    expect(screen.queryByText('@recipient 일반 멘션 테스트 문구')).toBeNull();

    // 5. 채널 접근 상실(비공개 채널 제거) 후 다시 시도: 비공개 채널의 다른 캐시 미리보기도 일반 줄로 돌아오지 않음.
    world.inboxStatus = 200;
    world.includePrivateChannel = false;
    fireEvent.press(screen.getByTestId('inbox-error-retry'));
    await waitFor(() => {
      expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 비공개 채널 추가 테스트 문구')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

    // 5b. High 2: 접근 상실 뒤 오프라인·403 권한 거절이 이어져도 비공개 채널 두 줄 모두 계속 숨긴다.
    act(() => {
      netInfo.__emit({isConnected: false, isInternetReachable: false});
    });
    await waitFor(() => {
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    });
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
    expect(screen.queryByText('@recipient 비공개 채널 추가 테스트 문구')).toBeNull();
    expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

    world.inboxStatus = 403;
    act(() => {
      netInfo.__emit({isConnected: true, isInternetReachable: true});
    });
    await waitFor(() => {
      expect(screen.getByTestId('inbox-error')).toBeTruthy();
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
    expect(screen.queryByText('@recipient 비공개 채널 추가 테스트 문구')).toBeNull();
    expect(screen.queryByText('@recipient 일반 멘션 테스트 문구')).toBeNull();

    // 6. 정상 복귀: 채널 접근 복원 + 200 새 응답 후 다시 시도 → 재알림 복원.
    world.inboxStatus = 200;
    world.includePrivateChannel = true;
    fireEvent.press(screen.getByTestId('inbox-error-retry'));
    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });
    expect(screen.getAllByText('@recipient 테스트 멘션 본문 확인 요청')).toHaveLength(1);
    expect(screen.getByText('@recipient 비공개 채널 추가 테스트 문구')).toBeTruthy();

    // 7. High 1: 탭을 떠났다가 오프라인→온라인 전환 후 다시 들어와도 새 응답 도착·허용 전엔 재알림이 바로 보이지 않음.
    fireEvent.press(await screen.findByTestId('tab-home'));
    act(() => {
      netInfo.__emit({isConnected: false, isInternetReachable: false});
    });
    holdActive = true;
    act(() => {
      netInfo.__emit({isConnected: true, isInternetReachable: true});
    });
    fireEvent.press(await screen.findByTestId('tab-inbox'));
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

    holdActive = false;
    act(() => {
      releaseReconnect();
    });
    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });
  });

  it('refreshes server /inbox on pull-to-refresh in the phone mentions tab (Medium 1)', async () => {
    const world: InboxWorld = {omitRenotify: false};
    const {inboxListQueries} = await mountInboxApp(world);
    fireEvent.press(await screen.findByTestId('tab-inbox'));

    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });

    // 멘션 탭으로 이동.
    fireEvent.press(await screen.findByTestId('inbox-tab-mentions'));
    await waitFor(() => {
      expect(inboxListQueries.filter(f => f === 'mention').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });

    const beforeCount = inboxListQueries.filter(f => f === 'mention').length;
    world.omitRenotify = true;

    await act(async () => {
      await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
    });

    await waitFor(() => {
      expect(inboxListQueries.filter(f => f === 'mention').length).toBeGreaterThan(beforeCount);
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    });
  });

  it('keeps stale renotify hidden while page 2 is pending or fails on multi-page re-entry, and restores only after full commit (High 1 r3)', async () => {
    let holdPage2 = false;
    let releasePage2: (() => void) | null = null;
    const world: InboxWorld = {
      renotifyChannelId: PRIVATE_CH,
      includePrivateChannel: true,
      includePrivateExtraItem: true,
      multiPage: true,
      omitRenotify: false,
      omitPrivateItems: false,
      holdPage2: () =>
        holdPage2
          ? new Promise<void>(resolve => {
              releasePage2 = resolve;
            })
          : null,
    };

    await mountInboxApp(world);
    fireEvent.press(await screen.findByTestId('tab-inbox'));

    // 1. 첫 쪽 + 둘째 쪽을 모두 읽어 두 쪽 캐시를 만든다.
    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });
    await act(async () => {
      screen.getByTestId('inbox-list').props.onEndReached?.();
    });
    await waitFor(() => {
      expect(screen.getByText('@recipient 둘째 쪽 공개 테스트 문구')).toBeTruthy();
    });

    // 2. 탭을 나갔다 다시 들어올 때: 새 첫 쪽에는 재알림이 없고 채널 확인도 성공했지만 둘째 쪽이 대기 중.
    fireEvent.press(await screen.findByTestId('tab-home'));
    world.omitRenotify = true;
    world.omitPrivateItems = true;
    holdPage2 = true;
    fireEvent.press(await screen.findByTestId('tab-inbox'));

    await waitFor(() => {
      expect(releasePage2).not.toBeNull();
    });
    // 옛 코드는 첫 쪽 queryFn 완료 시점에 verified를 올려 둘째 쪽 대기 중 이전 재알림을 다시 보였다.
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

    // 둘째 쪽 완료 → 재알림 없이 공개 줄만 남는다.
    holdPage2 = false;
    act(() => {
      releasePage2?.();
      releasePage2 = null;
    });
    await waitFor(() => {
      expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();
      expect(screen.getByText('@recipient 둘째 쪽 공개 테스트 문구')).toBeTruthy();
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

    // 3. 대조(새로 허용된 재알림): 다시 두 쪽에 재알림을 채운 뒤 재진입.
    fireEvent.press(await screen.findByTestId('tab-home'));
    world.omitRenotify = false;
    world.omitPrivateItems = false;
    world.page2Status = undefined;
    fireEvent.press(await screen.findByTestId('tab-inbox'));
    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });

    // 재진입에서 둘째 쪽이 대기 중 → 실패하면 이전 재알림이 보이지 않는다.
    fireEvent.press(await screen.findByTestId('tab-home'));
    holdPage2 = true;
    world.page2Status = 500;
    fireEvent.press(await screen.findByTestId('tab-inbox'));
    await waitFor(() => {
      expect(releasePage2).not.toBeNull();
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();

    holdPage2 = false;
    act(() => {
      releasePage2?.();
      releasePage2 = null;
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
    expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

    // 당겨서 새로고침으로 첫 쪽·둘째 쪽이 모두 성공해 새 첫 쪽이 반영되면 그때 비로소 재알림이 열린다.
    world.page2Status = undefined;
    await act(async () => {
      await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
    });
    await waitFor(() => {
      expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
    });
  });

  it('invalidates cached renotify across filters on 403 rejection or empty all-page without leaving inbox, and restores on re-allow (High 1 r4)', async () => {
    let holdInbox = false;
    let releaseInbox: (() => void) | null = null;
    const world: InboxWorld = {
      renotifyChannelId: PRIVATE_CH,
      includePrivateChannel: true,
      inboxStatus: 200,
      emptyInbox: false,
      gcTime: 30_000,
      holdInbox: () =>
        holdInbox
          ? new Promise<void>(resolve => {
              releaseInbox = resolve;
            })
          : null,
    };

    const {inboxListQueries, client} = await mountInboxApp(world);
    try {
      fireEvent.press(await screen.findByTestId('tab-inbox'));

      // 1. 같은 화면·온라인 상태에서 all · unread · mentions 칩의 재알림 캐시를 15초 안에 모두 채운다.
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      fireEvent.press(await screen.findByTestId('inbox-tab-unread'));
      await waitFor(() => {
        expect(inboxListQueries.filter(f => f === 'unread').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      fireEvent.press(await screen.findByTestId('inbox-tab-mentions'));
      await waitFor(() => {
        expect(inboxListQueries.filter(f => f === 'mention').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      fireEvent.press(await screen.findByTestId('inbox-tab-all'));
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });

      // 2. all 당겨서 새로고침: 채널 확인은 성공하고 받은편지함은 403 거절(공용 가드 #7636이 캐시를 fail-closed로 비운다).
      world.inboxStatus = 403;
      await act(async () => {
        await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(screen.getByTestId('inbox-error')).toBeTruthy();
      });
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
      expect(screen.queryByText('@recipient 일반 멘션 테스트 문구')).toBeNull();

      // 같은 화면에서 mentions로 전환(화면 닫기·오프라인 없음): 이전 비공개 재알림·미리보기를 숨기고 새로 확인한다.
      const mentionCallsBefore403Switch = inboxListQueries.filter(f => f === 'mention').length;
      fireEvent.press(await screen.findByTestId('inbox-tab-mentions'));
      await waitFor(() => {
        expect(inboxListQueries.filter(f => f === 'mention').length).toBeGreaterThan(
          mentionCallsBefore403Switch,
        );
      });
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
      expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

      // Wait for pull-to-refresh minimum visible window to finish before next refresh.
      await waitFor(() => {
        expect(screen.getByTestId('inbox-list').props.refreshControl.props.refreshing).toBe(false);
      });

      // mentions 재허용 응답 후 복원.
      world.inboxStatus = 200;
      await act(async () => {
        await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });

      // all · unread도 다시 허용 상태로 맞춘 뒤 all로 돌아간다.
      fireEvent.press(await screen.findByTestId('inbox-tab-unread'));
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      fireEvent.press(await screen.findByTestId('inbox-tab-all'));
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      await waitFor(() => {
        expect(screen.getByTestId('inbox-list').props.refreshControl.props.refreshing).toBe(false);
      });

      // 3. 403 대신 all이 재알림 없는 빈 첫 쪽 + 안 읽은 수 0을 정상(200)으로 받은 경우.
      world.emptyInbox = true;
      await act(async () => {
        await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      });

      // 같은 화면에서 unread로 전환: 새 확인 응답 대기 중에도 이전 재알림과 미리보기는 숨고 공개 일반 줄은 유지.
      const unreadCallsBeforeEmptySwitch = inboxListQueries.filter(f => f === 'unread').length;
      holdInbox = true;
      fireEvent.press(await screen.findByTestId('inbox-tab-unread'));
      await waitFor(() => {
        expect(releaseInbox).not.toBeNull();
        expect(inboxListQueries.filter(f => f === 'unread').length).toBeGreaterThan(
          unreadCallsBeforeEmptySwitch,
        );
      });
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
      expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

      // 빈 응답 도착 후에도 계속 비노출.
      holdInbox = false;
      act(() => {
        releaseInbox?.();
        releaseInbox = null;
      });
      await waitFor(() => {
        expect(screen.queryByText('@recipient 일반 멘션 테스트 문구')).toBeNull();
      });
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();

      // mentions로 전환해도 새 확인 요청을 보내고 이전 재알림을 되살리지 않는다.
      const mentionCallsBeforeEmptySwitch = inboxListQueries.filter(f => f === 'mention').length;
      fireEvent.press(await screen.findByTestId('inbox-tab-mentions'));
      await waitFor(() => {
        expect(inboxListQueries.filter(f => f === 'mention').length).toBeGreaterThan(
          mentionCallsBeforeEmptySwitch,
        );
      });
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();

      // 재허용 응답 후 당겨서 새로고침 → 복원.
      await waitFor(() => {
        expect(screen.getByTestId('inbox-list').props.refreshControl.props.refreshing).toBe(false);
      });
      world.emptyInbox = false;
      await act(async () => {
        await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
    } finally {
      cleanup();
      client.clear();
    }
  });

  it('rejects stale out-of-order first mention response after newer empty all response and restores only on newly allowed response (High 1 r5)', async () => {
    let mentionCount = 0;
    let releaseFirstMention: ((override?: {emptyInbox?: boolean}) => void) | null = null;
    let releaseReverifyMention: ((override?: {emptyInbox?: boolean}) => void) | null = null;

    const world: InboxWorld = {
      renotifyChannelId: PRIVATE_CH,
      includePrivateChannel: true,
      inboxStatus: 200,
      emptyInbox: false,
      gcTime: 30_000,
      holdInbox: filter => {
        if (filter !== 'mention') return null;
        mentionCount += 1;
        if (mentionCount === 1) {
          return new Promise<{emptyInbox?: boolean} | void>(resolve => {
            releaseFirstMention = resolve;
          });
        }
        if (mentionCount === 2) {
          return new Promise<{emptyInbox?: boolean} | void>(resolve => {
            releaseReverifyMention = resolve;
          });
        }
        return null;
      },
    };

    const {inboxListQueries, client} = await mountInboxApp(world);
    try {
      fireEvent.press(await screen.findByTestId('tab-inbox'));

      // 1. 전체(all)에서 비공개 재알림 확인.
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      const allCallsAfterInitial = inboxListQueries.filter(f => f === 'all').length;
      expect(allCallsAfterInitial).toBeGreaterThanOrEqual(1);
      expect(inboxListQueries.filter(f => f === 'mention').length).toBe(0);

      // 2. 멘션 첫 조회 시작(아직 응답 미도착 · 캐시 없음).
      fireEvent.press(await screen.findByTestId('inbox-tab-mentions'));
      await waitFor(() => {
        expect(releaseFirstMention).not.toBeNull();
        expect(inboxListQueries.filter(f => f === 'mention').length).toBe(1);
      });

      // 3. 멘션 응답을 기다리는 동안 전체로 돌아가 새로 고침 → 빈 목록 · 안 읽은 수 0 확정.
      world.emptyInbox = true;
      fireEvent.press(await screen.findByTestId('inbox-tab-all'));
      await waitFor(() => {
        expect(screen.getByTestId('inbox-list').props.refreshControl.props.refreshing).toBe(false);
      });
      await act(async () => {
        await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(inboxListQueries.filter(f => f === 'all').length).toBeGreaterThan(allCallsAfterInitial);
        expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      });

      // 4. 멘션으로 돌아가 먼저 요청했던 옛 멘션 응답(옛 비공개 재알림·미리보기 포함)을 늦게 받는다.
      const totalCallsBeforeLateMention = inboxListQueries.length;
      fireEvent.press(await screen.findByTestId('inbox-tab-mentions'));
      act(() => {
        releaseFirstMention?.({emptyInbox: false});
        releaseFirstMention = null;
      });

      // 늦은 옛 멘션 응답은 확인 상태를 바꾸지 못하고 추가 확인 요청을 보내며, 대기 중에도 비공개 재알림·미리보기를 숨긴다.
      await waitFor(() => {
        expect(inboxListQueries.length).toBeGreaterThan(totalCallsBeforeLateMention);
        expect(inboxListQueries.filter(f => f === 'mention').length).toBeGreaterThanOrEqual(2);
        expect(releaseReverifyMention).not.toBeNull();
      });
      expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      expect(screen.queryByText('@recipient 테스트 멘션 본문 확인 요청')).toBeNull();
      expect(screen.getByText('@recipient 일반 멘션 테스트 문구')).toBeTruthy();

      // 5. 4번째 확인 요청이 빈 목록으로 확정돼도 비공개 재알림은 비노출 유지.
      act(() => {
        releaseReverifyMention?.({emptyInbox: true});
        releaseReverifyMention = null;
      });
      await waitFor(() => {
        expect(screen.queryByTestId('inbox-renotify-section')).toBeNull();
      });

      // 6. 새로 허용된 응답을 받아 당겨서 새로고침한 뒤에만 비공개 재알림·미리보기를 복원한다.
      await waitFor(() => {
        expect(screen.getByTestId('inbox-list').props.refreshControl.props.refreshing).toBe(false);
      });
      world.emptyInbox = false;
      await act(async () => {
        await screen.getByTestId('inbox-list').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(screen.getByTestId('inbox-renotify-section')).toBeTruthy();
      });
      expect(screen.getByText('@recipient 테스트 멘션 본문 확인 요청')).toBeTruthy();
    } finally {
      cleanup();
      client.clear();
    }
  });
});
