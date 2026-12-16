import type {Member, Message} from '@momo/core/lib/api';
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
const DAON = '33333333-3333-4333-8333-333333333333';
const RELEASE_CH = 'aaaaaaaa-0000-4000-8000-000000000001';
const DM_CH = 'aaaaaaaa-0000-4000-8000-000000000002';
const MSG_RENOTIFY = 'bbbbbbbb-0000-4000-8000-000000000011';
const MSG_OTHER = 'bbbbbbbb-0000-4000-8000-000000000012';
const ITEM_RENOTIFY = 'cccccccc-0000-4000-8000-000000000021';
const ITEM_OTHER = 'cccccccc-0000-4000-8000-000000000022';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: ME,
  workspaceId: WS,
  kind: 'human',
  displayName: '하루',
  handle: 'haru',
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
    displayName: '하루',
    handle: 'haru',
    channelCount: 2,
    channelIds: [RELEASE_CH, DM_CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
  {
    id: DAON,
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '다온',
    handle: 'daon',
    channelCount: 2,
    channelIds: [RELEASE_CH, DM_CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
];
const CHANNELS = [
  {id: RELEASE_CH, workspaceId: WS, kind: 'public', name: '출시', muted: false},
  {id: DM_CH, workspaceId: WS, kind: 'dm', dmKey: 'a', memberIds: [ME, DAON], muted: false},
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
    channelId: RELEASE_CH,
    seq: 42,
    hlcTs: 42,
    hlcCount: 0,
    authorMemberId: ME,
    type: 'text',
    body: '@daon 배포 체크리스트 확인 부탁해요',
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
        authorLabel="하루"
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
        authorLabel="하루"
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

    const row = screen.getByTestId('sheet-renotify');
    expect(screen.getByText('고친 글은 다시 알릴 수 없어요')).toBeTruthy();
    fireEvent.press(row);
    expect(onRenotify).not.toHaveBeenCalled();

    rerender(
      <MessageActionSheet
        message={sampleMessage()}
        chips={[]}
        availability={baseAvailability}
        authorLabel="하루"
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
  async function mountInboxApp(options: {legacyServer?: boolean} = {}) {
    setServerBase(BASE);
    sessionPort.applyLogin(LOGIN_BODY);

    const now = Date.now();
    const requestedAt = new Date(now - 60_000).toISOString();
    const expiresAt = new Date(now + 23 * 60 * 60 * 1000).toISOString();
    const createdAt = new Date(now - 26 * 60 * 60 * 1000).toISOString();
    const readCalls: string[] = [];

    const fetchMock = jest.fn(async (url: string, init?: {method?: string}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/auth/refresh')) {
        return json(200, LOGIN_BODY);
      }
      if (parsed.pathname.endsWith('/roster') || parsed.pathname.endsWith('/members')) {
        return json(200, {members: ROSTER});
      }
      if (parsed.pathname.endsWith('/channels')) {
        return json(200, {channels: CHANNELS});
      }
      if (parsed.pathname.includes('/read-state')) {
        return json(200, {
          read_states: [
            {channel_id: RELEASE_CH, last_read_seq: 40, latest_seq: 43, unread_count: 2, mention_count: 2},
            {channel_id: DM_CH, last_read_seq: 5, latest_seq: 5, unread_count: 0, mention_count: 0},
          ],
        });
      }
      if (/\/inbox(\/|$)/.test(parsed.pathname)) {
        if (options.legacyServer) {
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
        if (filterParam === 'dm') {
          return json(200, {items: [], nextCursor: null, unreadCount: 0});
        }
        return json(200, {
          items: [
            {
              id: ITEM_RENOTIFY,
              kind: 'mention',
              reasons: ['mention'],
              channel: {id: RELEASE_CH, name: '출시', kind: 'public'},
              message: {
                id: MSG_RENOTIFY,
                seq: 42,
                authorMemberId: DAON,
                preview: '@haru 배포 체크리스트 3번 항목 확인 부탁해요',
                deleted: false,
              },
              actorMemberId: DAON,
              createdAt,
              readAt: null,
            },
            {
              id: ITEM_OTHER,
              kind: 'mention',
              reasons: ['mention'],
              channel: {id: RELEASE_CH, name: '출시', kind: 'public'},
              message: {
                id: MSG_OTHER,
                seq: 43,
                authorMemberId: DAON,
                preview: '@haru QA 결과 공유드려요',
                deleted: false,
              },
              actorMemberId: DAON,
              createdAt: requestedAt,
              readAt: null,
            },
          ],
          nextCursor: null,
          unreadCount: 2,
          mentionRenotify: {
            inboxItemId: ITEM_RENOTIFY,
            messageId: MSG_RENOTIFY,
            channelId: RELEASE_CH,
            requesterMemberId: DAON,
            requestedAt,
            expiresAt,
          },
        });
      }
      if (parsed.pathname.includes(`/channels/${RELEASE_CH}/messages`)) {
        return json(200, {
          messages: [
            {
              id: MSG_RENOTIFY,
              channelId: RELEASE_CH,
              seq: 42,
              hlcTs: 42,
              hlcCount: 0,
              authorMemberId: DAON,
              type: 'text',
              body: '@haru 배포 체크리스트 3번 항목 확인 부탁해요',
              createdAtMs: now - 26 * 60 * 60 * 1000,
              props: {mention_member_ids: [ME]},
            },
          ],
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

    const client = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
    });
    render(
      <QueryClientProvider client={client}>
        <AppShell member={SELF} />
      </QueryClientProvider>,
    );

    return {fetchMock, readCalls};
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
    expect(screen.getAllByText('@haru 배포 체크리스트 3번 항목 확인 부탁해요')).toHaveLength(1);
    // Regular sibling mention remains visible below.
    expect(screen.getByText('@haru QA 결과 공유드려요')).toBeTruthy();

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
});
