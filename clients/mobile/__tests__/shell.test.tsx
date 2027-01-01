import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ActionSheetIOS} from 'react-native';
import * as deviceKeyHook from '../src/features/deviceKey/useDeviceKey';
import AppShell from '../src/shell/AppShell';
import {faceOf} from '../src/storage/accountLedger';
import {
  __resetSessionStore,
  accountRows,
  getPersistedSession,
  sessionPort,
} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// The signed-in shell, from the network boundary up.
//
// Everything below the `fetch` mock is real: the core's decoders, the core's
// directory naming, the react-query wiring, the pure row model, the views. What
// is faked is one thing — what the server answered — which is the only thing this
// batch is not allowed to reach (실서버 접속은 오케스트레이터의 몫).
//
// The roster is again the awkward one: two 김인턴, one human and one agent.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

function rosterMember(over: Record<string, unknown>) {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
  rosterMember({
    id: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',
    displayName: '김인턴',
    handle: 'intern-kim',
  }),
  rosterMember({
    id: 'cccccccc-1111-4111-8111-cccccccccccc',
    kind: 'agent',
    displayName: '김인턴',
    handle: 'kim-intern',
  }),
  rosterMember({
    id: 'dddddddd-1111-4111-8111-dddddddddddd',
    kind: 'agent',
    displayName: '헤르메스',
    handle: 'hermes',
  }),
];

const CHANNELS = [
  {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {
    id: 'ch-archive',
    workspaceId: WS,
    kind: 'public',
    name: 'old-stuff',
    muted: false,
    archivedAtMs: 1_700_000_000_000,
  },
  {
    id: 'ch-dm-human',
    workspaceId: WS,
    kind: 'dm',
    muted: false,
    memberIds: [SELF_ID, 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb'],
  },
];

const READ_STATES = [
  {
    channel_id: 'ch-general',
    last_read_seq: 10,
    latest_seq: 13,
    unread_count: 3,
    mention_count: 1,
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

interface RouteOverrides {
  workspace?: () => Response | Promise<Response>;
  channels?: () => Response | Promise<Response>;
  roster?: () => Response | Promise<Response>;
  readState?: () => Response | Promise<Response>;
  messages?: () => Response | Promise<Response>;
  dms?: () => Response | Promise<Response>;
  approvals?: () => Response | Promise<Response>;
  /** 「내 맥에 보내기」 시트가 여는 순간 읽는 셋(#4972). 없으면 이 픽스처 서버는 옛 서버처럼 모른다. */
  workHosts?: () => Response | Promise<Response>;
  workSessions?: () => Response | Promise<Response>;
  signingContext?: () => Response | Promise<Response>;
}

function installFetch(overrides: RouteOverrides = {}): jest.Mock {
  const mock = jest.fn(async (url: string) => {
    // Checked BEFORE `/channels`: the reaction snapshot lives at
    // `/channels/{id}/reactions`, so a looser order answers it with the channel
    // list and the conversation builds chips out of a channel array.
    if (url.includes('/reactions')) {
      return jsonResponse(200, {});
    }
    // 이 픽스처 서버는 인박스 투영(ADR-0199)이 없는 구 서버다: 404 → 클라이언트 조합.
    if (/\/inbox(\/|$)/.test(new URL(url).pathname)) {
      return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
    }
    // 차단 목록(ADR-0241)이 없는 구 서버다. 답이 없으면(던지면) 연결이 끊긴 것으로 읽혀 안내 띠가 서고, 느린 기계에서는 그 띠가
    // 먼저 서서 목록의 오류 한 줄이 숨는다.
    if (url.includes('/members/me/blocks')) {
      return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      return overrides.channels
        ? overrides.channels()
        : jsonResponse(200, {channels: CHANNELS});
    }
    if (url.includes('/roster')) {
      return overrides.roster ? overrides.roster() : jsonResponse(200, {members: ROSTER});
    }
    if (url.includes('/read-state')) {
      return overrides.readState
        ? overrides.readState()
        : jsonResponse(200, {read_states: READ_STATES});
    }
    if (url.includes('/messages')) {
      return overrides.messages
        ? overrides.messages()
        : jsonResponse(200, {messages: []});
    }
    // goal W-AP1: 승인 표면이 제공으로 뒤집히면서 인박스가 이 경로를 **실제로**
    // 부른다. 그 전에는 `isSurfaceProvided('approvals')`가 false라 정적 판정이
    // 요청 자체를 만들지 않았고, 그래서 이 목에는 이 줄이 없어도 됐다. 라우트가
    // 없으면 아래 `unrouted request`가 던지고, 그 실패가 결정 대기 탭의 오류
    // 상태가 되어 이 파일의 인박스 테스트가 한꺼번에 붉어진다. 답하는 것은
    // 원장이 비어 있다는 사실이고, 그것이 이 픽스처 서버의 진실이다.
    if (url.includes('/approvals')) {
      return overrides.approvals
        ? overrides.approvals()
        : jsonResponse(200, {approvals: []});
    }
    if (overrides.workspace && url.endsWith(`/v1/workspaces/${WS}`)) return overrides.workspace();
    if (overrides.workHosts && url.endsWith('/work-hosts')) return overrides.workHosts();
    if (overrides.workSessions && url.endsWith('/work-sessions')) return overrides.workSessions();
    if (overrides.signingContext && url.endsWith('/signing-context')) {
      return overrides.signingContext();
    }
    if (url.includes('/dms')) {
      return overrides.dms
        ? overrides.dms()
        : jsonResponse(200, {
            channel: {
              id: 'ch-dm-hermes',
              workspaceId: WS,
              kind: 'dm',
              muted: false,
              memberIds: [SELF_ID, 'dddddddd-1111-4111-8111-dddddddddddd'],
            },
            created: true,
          });
    }
    throw new Error(`unrouted request: ${url}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

// Held so it can be torn down: `useReadStates` polls on a 30s interval, and a
// client left alive after a test keeps that timer (and jest's worker) running.
let queryClient: QueryClient | null = null;

function renderShell() {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {retry: false, gcTime: 0},
      // `gcTime` for MUTATIONS defaults to five minutes, and that timer is what
      // kept jest's event loop alive for exactly 300s after this file's tests
      // finished. It is correct in the app and pointless here, where the tree is
      // thrown away between tests.
      mutations: {retry: false, gcTime: 0},
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
}

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

beforeEach(() => {
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  // A live session, as `login()` would have left it: an in-memory access token
  // and the identity beside it.
  sessionPort.applyLogin(LOGIN_BODY);
});

afterEach(() => {
  // `cleanup()` unmounts the tree, which detaches the observers; clearing the
  // client then drops the queries themselves along with the poll they scheduled.
  cleanup();
  queryClient?.clear();
  queryClient = null;
});

/**
 * 이름 찾기 칸은 섹션 머리 ⋯ 의 「이름으로 찾기」가 연다(DS2-3). iOS 액션 시트는
 * 네이티브라 여기서는 그 항목을 고른 것으로 답한다 — 고르는 낱말은 화면의 상수다.
 */
function openNameFilter(): void {
  const spy = jest
    .spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
    .mockImplementation((options, callback) =>
      callback(options.options.indexOf('이름으로 찾기')),
    );
  fireEvent.press(screen.getByTestId('home-section-menu-channels'));
  spy.mockRestore();
}

describe('the 대화 list, end to end', () => {
  it('lists channels and DMs, naming the DM through the roster', async () => {
    installFetch();
    renderShell();

    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.getByTestId('sidebar-row-channel:ch-general')).toHaveTextContent(
      /general/,
    );
    // A DM carries no name; the label is the other participant, resolved by the
    // core — and it carries `@intern-kim` because the workspace holds a second
    // 김인턴 (the agent one, which is why the plain name appears twice).
    expect(screen.getByTestId('sidebar-row-dm:ch-dm-human')).toHaveTextContent(
      /김인턴@intern-kim/,
    );
    expect(screen.getAllByText('김인턴')).toHaveLength(2);
  });

  it('keeps a copy of the workspace’s name and picture for the list of accounts (#4289)', async () => {
    const avatarUrl = `/v1/workspaces/${WS}/avatar/content?v=1`;
    installFetch({
      workspace: () => jsonResponse(200, {workspace: {id: WS, slug: 'moon', name: '달빛 스튜디오', updatedAtMs: 0, avatarUrl}}),
    });
    renderShell();
    await waitFor(() =>
      expect(accountRows().map(faceOf)).toEqual([{name: '달빛 스튜디오', slug: 'moon', iconUrl: avatarUrl}]),
    );
  });

  it('hides an archived channel', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.queryByText('old-stuff')).toBeNull();
  });

  it('renders the server’s unread and mention counts', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    // 멘션이 있으면 잉크 `@N` 배지 하나(시안 A `.a-badge.at`), 안 읽은 수는 굵은
    // 이름과 낭독 라벨이 진다 — 라벨은 두 수를 모두 말로 풀어 쓴다.
    expect(screen.getByTestId('sidebar-row-channel:ch-general')).toHaveTextContent(
      /general@1/,
    );
    expect(screen.getByLabelText('#general, 멘션 1개, 새 메시지 3개')).toBeTruthy();
  });

  it('offers an agent that has no DM yet', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.getByText('헤르메스')).toBeTruthy();
  });

  it('filters synchronously as the person types', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    openNameFilter();
    const search = screen.getByTestId('sidebar-search');
    // Nothing awaited between the keystroke and the assertion: the same property
    // the iOS IME needs (spike #837 gate 1 case D).
    fireEvent.changeText(search, '헤르');
    expect(search.props.value).toBe('헤르');
    expect(screen.queryByText('general')).toBeNull();
    expect(screen.getByText('헤르메스')).toBeTruthy();
  });

  it('says nothing matched, rather than showing an empty workspace', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    openNameFilter();
    fireEvent.changeText(screen.getByTestId('sidebar-search'), 'zzzz');
    expect(screen.getByTestId('channels-no-match')).toBeTruthy();
  });
});

describe('the four states of the 대화 list', () => {
  it('shows a loading state before the first answer', async () => {
    installFetch();
    renderShell();
    expect(screen.getByTestId('channels-loading')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  });

  it('shows an empty state when the workspace has no channels', async () => {
    installFetch({
      channels: () => jsonResponse(200, {channels: []}),
      roster: () => jsonResponse(200, {members: [ROSTER[0]]}),
    });
    renderShell();
    await waitFor(() => expect(screen.getByTestId('channels-empty')).toBeTruthy());
    expect(screen.getByTestId('channels-empty')).toHaveTextContent(
      /아직 참여한 채널이 없어요(?!\.)/,
    );
  });

  it('shows an error state with a retry when the server refuses', async () => {
    installFetch({
      channels: () => jsonResponse(500, {error: {message: 'boom'}}),
    });
    renderShell();
    await waitFor(() => expect(screen.getByTestId('channels-error')).toBeTruthy());
    expect(screen.getByTestId('channels-error-retry')).toBeTruthy();
    // The server's English never reaches the person.
    expect(screen.queryByText(/boom/)).toBeNull();
  });

  it('treats a roster failure as a list failure, not a silent degrade', async () => {
    // Without the roster every DM falls back to the handle-less "다이렉트
    // 메시지", the 에이전트 section disappears and the two 김인턴 collapse into
    // one label. Rendering that as a normal list is the exact failure this
    // screen exists to prevent, shown as if nothing were wrong.
    installFetch({roster: () => jsonResponse(500, {error: {message: 'boom'}})});
    renderShell();
    await waitFor(() => expect(screen.getByTestId('channels-error')).toBeTruthy());
    expect(screen.queryByTestId('sidebar-list')).toBeNull();
  });

  it('says the unread counts are missing rather than implying everything is read', async () => {
    installFetch({readState: () => jsonResponse(500, {error: {message: 'boom'}})});
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    // The list still works — only the projection behind the badges failed.
    expect(screen.getByTestId('read-state-error')).toHaveTextContent(
      /안 읽음 표시를 불러오지 못했어요\./,
    );
  });

  it('says what failed in the dictionary’s sentence when nothing answered — the cause is the strip’s to say, once (#5285)', async () => {
    globalThis.fetch = jest.fn(async () => {
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;
    renderShell();
    await waitFor(() => expect(screen.getByTestId('channels-error')).toBeTruthy());
    // The box names WHAT failed in the dictionary's 해요체 sentence. The core's raw transport copy (an old 합쇼체 hint about addresses)
    // is gone — that classification now lives in the dictionary (`connection.load.*`), not in whatever `NetworkError.message` says.
    expect(screen.getByTestId('channels-error')).toHaveTextContent('채널 목록을 불러오지 못했어요', {exact: false});
    expect(screen.queryByText(/주소와 네트워크를 확인/)).toBeNull();
    // Three reads that never got an answer put the shell strip up; from then on the box does not repeat the cause the strip says.
    await waitFor(() =>
      expect(screen.getByTestId('shell-connection-strip')).toHaveTextContent('서버에 닿지 못했어요', {exact: false}),
    );
    expect(screen.queryAllByText(/서버에 닿지 못했어요/)).toHaveLength(1);
  });
});

describe('opening a conversation', () => {
  it('opens the conversation surface, and comes back', async () => {
    // 이 시험의 「comes back」은 누른 즉시 걷힘이다 — 대화 층의 물러나는 움직임(#6150, 180ms)은 `conversationLayerMotion.test.tsx` 가 잰다.
    const releaseMotion = await pinReduceMotion(true);
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    fireEvent.press(screen.getByTestId('sidebar-row-channel:ch-general'));
    expect(screen.getByTestId('conversation-title')).toHaveTextContent('general');
    // The composer is the proof the surface is real: the placeholder this
    // replaced could show a title too, and could not be written into.
    expect(screen.getByTestId('composer-input')).toBeTruthy();
    // An empty channel says what to do about it, in the core's words.
    await waitFor(() => expect(screen.getByTestId('timeline-empty')).toBeTruthy());

    fireEvent.press(screen.getByTestId('header-back'));
    expect(screen.queryByTestId('composer-input')).toBeNull();
    releaseMotion();
  });

  // #4972 S9 — 도우미의 「작업 요청 열기」 카드는 대화 안에서 셸의 「내 맥에 보내기」 시트를 글·도구가
  // 채워진 작업 요청으로 연다. 셸 → 대화 화면 → 타임라인 → 행 → 카드 → 셸 상태 → 시트가 한 줄로 이어진다.
  it('opens the 「내 맥에 보내기」 sheet as a filled-in task request from the helper’s card (#4972)', async () => {
    const PROMPT = '로그인 화면의 비밀번호 보기 버튼이 눌리지 않아요. 원인을 찾아 고쳐 주세요.';
    const card = {
      id: 'm-card',
      channelId: 'ch-general',
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: 'dddddddd-1111-4111-8111-dddddddddddd',
      type: 'text',
      body: '내 맥에서 바로 열 수 있어요.',
      state: 'sent',
      createdAtMs: 1_700_000_000_000,
      props: {
        'momo.command_suggest': {
          v: 1,
          command_id: 'work.request.open',
          args: {harness: 'codex', prompt: PROMPT},
          for_member_id: SELF_ID,
          label: '내 맥의 Codex에 맡기기',
        },
      },
    };
    const macWire = {
      id: '55555555-5555-4555-8555-555555555551',
      workspaceId: WS,
      scope: 'member',
      ownerMemberId: SELF_ID,
      type: 'workd',
      displayName: '지후의 MacBook',
      capabilities: {},
      createdAtMs: 1,
      lastSeenAtMs: 1000,
      online: true,
      folders: [{id: 'fld_app', displayName: 'oort-app', kind: 'project'}],
    };
    installFetch({
      messages: () => jsonResponse(200, {messages: [card]}),
      workHosts: () => jsonResponse(200, {workHosts: [macWire]}),
      workSessions: () => jsonResponse(200, {workSessions: []}),
      signingContext: () =>
        jsonResponse(200, {
          instanceId: 'inst',
          serverTimeMs: 1,
          maxLifetimeMs: 600000,
          maxClockSkewMs: 300000,
          humanControlSignatureRequired: true,
          hostRegisterSignatureRequired: false,
        }),
    });
    // 시뮬레이터에는 Secure Enclave가 없다: 서명 키가 승인된 폰으로 읽는다(시트가 막히지 않게). 이 시험만이다.
    const deviceKey = jest.spyOn(deviceKeyHook, 'useDeviceKey').mockReturnValue({
      view: {kind: 'approved'},
      enroll: jest.fn(),
      replace: jest.fn(),
      refresh: jest.fn(),
      busy: false,
      failure: null,
    } as unknown as ReturnType<typeof deviceKeyHook.useDeviceKey>);
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    fireEvent.press(screen.getByTestId('sidebar-row-channel:ch-general'));

    // 카드가 선다. 글은 카드에 그리지 않고, 누르기 전에는 시트가 없다.
    const open = await screen.findByTestId('work-request-suggest-open');
    expect(screen.getByTestId('work-request-suggest-label')).toHaveTextContent('내 맥의 Codex에 맡기기');
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(screen.queryByTestId('ask-mac-sheet')).toBeNull();

    fireEvent.press(open);
    // 시트가 작업 요청 모드로, 글이 채워진 채, 고른 도구로 열린다. 보내는 것은 사람이다(보내기 단추가 있다).
    const prompt = await screen.findByTestId('ask-mac-prompt');
    expect(prompt.props.value).toBe(PROMPT);
    expect(screen.getByTestId('ask-mac-mode-work').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('ask-mac-destination-line')).toHaveTextContent(
      '내 맥 · 지후의 MacBook · Codex CLI',
    );
    expect(screen.getByTestId('ask-mac-send')).toBeTruthy();
    deviceKey.mockRestore();
  });

  it('opens a group DM (an agent seated by everyone’s consent) and never says only two people see it (#4912)', async () => {
    // 폰의 전 경로: 채널 목록 → 명부 → `ConversationScreen` 이 `dmGroupFacts` 로 판정 → `Timeline` → 코어 문구.
    // 기록이 없는 그룹은 실서버에서는 드물지만(합류 요청 메시지가 첫 줄이다) 웹과 같은 코어 모델을 쓴다는 사실이 여기서 잰다.
    installFetch({
      channels: () =>
        jsonResponse(200, {
          channels: [
            ...CHANNELS,
            {
              id: 'ch-dm-group',
              workspaceId: WS,
              kind: 'dm',
              muted: false,
              memberIds: [
                SELF_ID,
                'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',
                'dddddddd-1111-4111-8111-dddddddddddd',
              ],
            },
          ],
        }),
    });
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    fireEvent.press(screen.getByTestId('sidebar-row-dm:ch-dm-group'));
    await waitFor(() => expect(screen.getByTestId('timeline-empty')).toBeTruthy());
    expect(screen.getByTestId('timeline-empty')).toHaveTextContent(
      /이 대화에 있는 2명이 함께 봐요\. 에이전트는 이 대화에 들어온 뒤에 쓴 글만 봐요\./,
    );
    expect(screen.getByTestId('timeline-empty')).not.toHaveTextContent(/둘만 보는/);
  });

  it.each([
    ['대화', 'sidebar-row-dm:ch-dm-group', '김인턴 @intern-kim 님과의 대화', '김인턴 @intern-kim 님과의 대화, 헤르메스 함께'],
    ['채널', 'sidebar-row-channel:ch-general', '#general', '#general, 에이전트 1'],
  ])('에이전트가 있는 %s의 스레드는 「스레드」로 읽히고, 어디인지와 에이전트는 장소가 말한다 (#8126)', async (_name, row, place, spoken) => {
    const hermes = 'dddddddd-1111-4111-8111-dddddddddddd';
    installFetch({
      channels: () => jsonResponse(200, {channels: [...CHANNELS,
        {id: 'ch-dm-group', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb', hermes]}]}),
      roster: () => jsonResponse(200, {members: ROSTER.map(one => ('id' in one && one.id === hermes ? {...one, channelIds: ['ch-general']} : one))}),
      messages: () => jsonResponse(200, {messages: [{id: 'm-root', channelId: row.split(':')[1], seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',
        type: 'text', body: '상자가 왔어요', createdAtMs: Date.now() - 60_000, thread: {reply_count: 1, last_reply_seq: 2, last_reply_at: Date.now() - 30_000}}]}),
    });
    renderShell();
    fireEvent.press(await screen.findByTestId(row));
    fireEvent.press(await screen.findByTestId('thread-rollup'));
    const title = await screen.findByTestId('thread-title');
    expect(title.props.accessibilityLabel ?? title.props.children).toBe('스레드');
    expect(screen.getByTestId('conversation-title-place').props).toMatchObject({children: place, accessibilityLabel: spoken});
  });

  it('asks the SERVER which channel an agent DM is, then opens it', async () => {
    const fetchMock = installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    fireEvent.press(
      screen.getByTestId('sidebar-row-agent:dddddddd-1111-4111-8111-dddddddddddd'),
    );

    await waitFor(() =>
      expect(screen.getByTestId('composer-input')).toBeTruthy(),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE}/v1/workspaces/${WS}/dms`,
      expect.objectContaining({method: 'POST'}),
    );
    // The header names the peer, resolved through the core from the channel the
    // server answered with — not from the row that was tapped.
    expect(screen.getByTestId('conversation-title')).toHaveTextContent('헤르메스');
  });

  it('says so in Korean when the DM could not be opened', async () => {
    installFetch({dms: () => jsonResponse(403, {error: {message: 'forbidden'}})});
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    fireEvent.press(
      screen.getByTestId('sidebar-row-agent:dddddddd-1111-4111-8111-dddddddddddd'),
    );
    await waitFor(() => expect(screen.getByTestId('open-dm-error')).toBeTruthy());
    expect(screen.getByTestId('open-dm-error')).toHaveTextContent(
      /이 사람과는 대화를 열 수 없어요\. 워크스페이스 관리자에게 문의하세요\./,
    );
    expect(screen.queryByText(/forbidden/)).toBeNull();
  });

  it('「다시 시도」 sends the request again instead of hiding the sentence', async () => {
    // It used to call `reset()`: the banner disappeared and nothing was sent.
    // Found while fixing the same shape on the agent pause control (goal RN-A1
    // R1 High-3), which named this the precedent.
    let attempts = 0;
    const fetchMock = installFetch({
      dms: () => {
        attempts += 1;
        return jsonResponse(503, {error: {message: 'upstream down'}});
      },
    });
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    fireEvent.press(
      screen.getByTestId('sidebar-row-agent:dddddddd-1111-4111-8111-dddddddddddd'),
    );
    await waitFor(() => expect(screen.getByTestId('open-dm-error')).toBeTruthy());
    expect(attempts).toBe(1);

    fireEvent.press(screen.getByTestId('open-dm-error-retry'));
    await waitFor(() => expect(attempts).toBe(2));
    // …and it asked for the same person, not a fresh guess.
    const dmCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/dms'),
    );
    expect(dmCalls).toHaveLength(2);
    expect(JSON.parse(dmCalls[1][1].body)).toEqual(
      JSON.parse(dmCalls[0][1].body),
    );
  });
});

describe('the 인박스 tab', () => {
  it('is reachable and carries 「나에게 필요한 일」 (the server’s mention count here)', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.getByLabelText('인박스, 나에게 필요한 일 1개')).toBeTruthy();
  });

  // goal W-AP1: 이 블록은 **플립 전 세계**를 단정하고 있었다.
  //
  // `serverSurfaces.ts`의 `approvals.provided`가 false인 동안 이 서버에는 결정
  // 대기와 에이전트 탭이 없었고, 남은 탭이 하나뿐이라 탭 줄 자체가 서지 않았으며,
  // 화면 위에는 `approvals-absent` 안내가 떠 있었다. 그때 인박스를 열면 곧바로
  // 멘션 목록에 착지했으므로 아래 테스트들이 그 목록을 전제로 쓰였다.
  //
  // goal SRV-T1이 서버에 승인 3라우트를 올렸고 판정이 뒤집혔다. 그러므로 이제
  // 참인 것은 정반대다: 세 탭이 서고, 첫 탭(결정 대기)에 착지하며,
  // `approvals-absent`는 그릴 이유가 없다. 멘션을 보려면 **탭을 눌러야 한다**.
  it('offers the mailbox views and the three ledger tabs, landing on 전체', async () => {
    installFetch();
    renderShell();
    fireEvent.press(screen.getByTestId('tab-inbox'));

    // 메일함 보기 넷(전체·안 읽음·DM·스레드, #3663)과 원장 보기 셋. 승인 원장이
    // 있으므로 그 위에 선 두 탭(결정 대기·에이전트)도 함께 산다
    // (`availableInboxFilters`).
    for (const id of ['all', 'unread', 'dm', 'thread', 'needs-action', 'mentions', 'agents']) {
      expect(screen.getByTestId(`inbox-tab-${id}`)).toBeTruthy();
    }
    // 미제공 안내는 사라진다. 없는 기능을 없다고 말하는 것이 그 안내의 일이었고,
    // 이제 그 문장은 참이 아니다.
    expect(screen.queryByTestId('approvals-absent')).toBeNull();
    // 착지하는 곳은 「전체」다: 나와 관련된 것의 목록. 비어 있으면 조용한 게 정상이다.
    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy());
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent(
      /인박스가 비어 있어요\. 조용한 게 정상이에요\./,
    );
    // 결정 대기 보기는 한 번 눌러서 간다.
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-empty')).toHaveTextContent(
        '지금 처리할 일이 없어요. 조용한 게 정상이에요.',
      ),
    );
  });

  it('says a quiet inbox is normal', async () => {
    installFetch();
    renderShell();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    // 멘션은 이제 첫 탭이 아니다: 승인 원장이 살아나면서 결정 대기가 앞에 선다.
    fireEvent.press(screen.getByTestId('inbox-tab-mentions'));
    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy());
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent(
      /읽지 않은 멘션이 없어요\. 조용한 게 정상이에요\./,
    );
  });

  it('builds a mention row through the core when the server has one', async () => {
    installFetch({
      messages: () =>
        jsonResponse(200, {
          messages: [
            {
              id: 'm-11',
              channelId: 'ch-general',
              seq: 11,
              hlcTs: 11,
              hlcCount: 0,
              authorMemberId: 'cccccccc-1111-4111-8111-cccccccccccc',
              type: 'text',
              body: '이거 확인 부탁드립니다',
              createdAtMs: Date.now() - 60_000,
              props: {mention_member_ids: [SELF_ID]},
            },
          ],
        }),
    });
    renderShell();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    // 결정 대기가 첫 탭이 된 뒤로, 멘션 행을 보려면 멘션 탭을 눌러야 한다.
    fireEvent.press(screen.getByTestId('inbox-tab-mentions'));

    await waitFor(() => expect(screen.getByTestId('inbox-list')).toBeTruthy());
    // #7511: 에이전트도 핸들이 아니라 표시 이름을 쓰고, 공용 줄에 출처(#general)와 본문을 세운다.
    expect(screen.getByText('김인턴')).toBeTruthy();
    expect(screen.queryByText('@kim-intern')).toBeNull();
    expect(screen.getByText('#general')).toBeTruthy();
    expect(screen.getByText('이거 확인 부탁드립니다')).toBeTruthy();
  });

  it('marks a mention read by advancing the server cursor', async () => {
    const fetchMock = installFetch({
      messages: () =>
        jsonResponse(200, {
          messages: [
            {
              id: 'm-11',
              channelId: 'ch-general',
              seq: 11,
              hlcTs: 11,
              hlcCount: 0,
              authorMemberId: 'cccccccc-1111-4111-8111-cccccccccccc',
              type: 'text',
              body: '확인 부탁',
              createdAtMs: Date.now() - 60_000,
              props: {mention_member_ids: [SELF_ID]},
            },
          ],
        }),
    });
    renderShell();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    fireEvent.press(screen.getByTestId('inbox-tab-mentions'));
    await waitFor(() => expect(screen.getByTestId('inbox-list')).toBeTruthy());

    fireEvent.press(screen.getByTestId('mark-read-mention:m-11'));

    const cursorUrl = `${BASE}/v1/workspaces/${WS}/channels/ch-general/read-state`;
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => url === cursorUrl),
      ).toBe(true),
    );
    // The client reports a position; the server owns the count (P7).
    const call = fetchMock.mock.calls.find(([url]) => url === cursorUrl);
    expect(call![1].method).toBe('PUT');
    expect(JSON.parse(call![1].body)).toEqual({last_read_seq: 11});
  });
});

describe('signing out', () => {
  it('confirms first, then erases the session', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(getPersistedSession()).not.toBeNull();

    // #2702: the account lives behind the header avatar now, not in a footer.
    fireEvent.press(screen.getByTestId('profile-avatar'));
    fireEvent.press(screen.getByTestId('sign-out'));
    // One deliberate step: this is the only irreversible action in this batch.
    expect(screen.getByTestId('sign-out-confirm')).toBeTruthy();

    fireEvent.press(screen.getByTestId('sign-out-cancel'));
    expect(getPersistedSession()).not.toBeNull();

    fireEvent.press(screen.getByTestId('sign-out'));
    fireEvent.press(screen.getByTestId('sign-out-confirm'));

    // The local wipe is synchronous and unconditional — it does not wait for the
    // server to acknowledge the revocation.
    expect(getPersistedSession()).toBeNull();
  });
});
