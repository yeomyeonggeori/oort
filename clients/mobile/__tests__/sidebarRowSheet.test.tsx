import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import React from 'react';
import {Image, PixelRatio} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {DM_CLOSE_FAILURE_KEY, DM_CLOSE_KEY} from '@momo/core/features/channels/model';
import {LONG_PRESS_MS} from '@momo/core/features/timeline/longPressModel';
import {CONV_ICONS} from '../src/design/icons';
import {PRESS_VISUAL_DELAY_MS} from '../src/design/motion';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {AGENT_LIST_ACTION_KEY} from '../src/screens/SidebarScreen';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock} from './fixtures/fakeClock';
import {menuRow, menuRowKeys, pressMenuBackdrop} from './fixtures/moreMenu';
import {flat} from './testkit';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 같은 문장을 그대로 단정한다.
const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;

/**
 * 확인 단계의 위험 단추는 서고 나서 `CONFIRM_ARM_MS` 동안 눌림을 받지 않는다(#5818 검수 High): 사람이 읽고 누르는 것처럼
 * 그 시간이 지난 뒤에 누른다. 가짜 시계가 켜져 있으면 시계를 옮기고, 아니면 실제로 기다린다.
 */
async function armedPress(testID: string, options?: Parameters<typeof screen.getByTestId>[1]) {
  const faked = typeof (setTimeout as unknown as {clock?: unknown}).clock !== 'undefined';
  if (faked) {
    act(() => {
      jest.advanceTimersByTime(CONFIRM_ARM_MS + 40);
    });
  } else {
    await act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 40));
    });
  }
  fireEvent.press(screen.getByTestId(testID, options));
}

// =============================================================================
// 사이드바 행 길게 누르기 → 시트 (#4229, Buzz식). 행 → 시트 → 서버 요청까지 **실제 화면**으로 잰다:
// 항목의 판정은 `channelRowActions.test.ts`, 여기는 그것이 손가락·로터·와이어에 닿는지.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const HUMAN_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const HERMES_ID = 'dddddddd-1111-4111-8111-dddddddddddd';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '이도현',
  handle: 'dohyun',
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

function roster(selfRole: string) {
  return [
    rosterMember({id: SELF_ID, displayName: '이도현', handle: 'dohyun', role: selfRole}),
    rosterMember({id: HUMAN_ID, displayName: '박서연', handle: 'seoyeon'}),
    rosterMember({id: HERMES_ID, kind: 'agent', displayName: '헤르메스', handle: 'hermes'}),
  ];
}

const CHANNELS = [
  {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {id: 'ch-quiet', workspaceId: WS, kind: 'public', name: 'quiet', muted: true, browseListed: true},
  {id: 'ch-dm-human', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, HUMAN_ID]},
];

const READ_STATES = [
  {channel_id: 'ch-general', last_read_seq: 10, latest_seq: 15, unread_count: 5, mention_count: 0},
  // 다 읽은 채널 — 「읽지 않음으로 표시」가 선다.
  {channel_id: 'ch-quiet', last_read_seq: 7, latest_seq: 7, unread_count: 0, mention_count: 0},
  {channel_id: 'ch-dm-human', last_read_seq: 1, latest_seq: 2, unread_count: 1, mention_count: 0},
];

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

interface Routes {
  /**
   * 서버가 닫기를 싣는 투영(`latest_readable_seq`·`closed_at_seq` 가 모든 행에 있다)인가. 기본은 옛 서버다: 닫기를 내밀지 않는다.
   * 켜면 닫기·다시 열기(`PUT`·`DELETE …/closure`)가 서버 상태(`closedDms`)에 쓰이고 다음 투영이 그것을 싣는다.
   */
  serverClosure?: boolean;
  /** 사람 DM 을 다 읽은 상태로 둔다(닫기는 안 읽은 것이 없을 때만 내밀어진다). */
  dmRead?: boolean;
  /** `PUT …/closure` 의 응답 상태. 기본 204. */
  closePutStatus?: number;
  /** 닫은 뒤의 읽음 투영 요청이 끝나지 않는다(서버가 느리다). 닫은 기기가 다음 투영을 기다리지 않고 반영하는지 잰다. */
  hangReadStateAfterClose?: boolean;
  selfRole?: string;
  /** DELETE members 의 응답 상태. 기본 200. */
  leaveStatus?: number;
  /** 읽음 PUT 의 응답 상태. 기본 200. */
  readPutStatus?: number;
}

let calls: Call[] = [];
let channelListFetches = 0;
/** 서버가 기억하는 닫기: 채널 id -> closed_at_seq. */
let closedDms = new Map<string, number>();

function readStatesFor(routes: Routes) {
  return READ_STATES.map(state => {
    const row =
      routes.dmRead && state.channel_id === 'ch-dm-human'
        ? {...state, last_read_seq: 2, unread_count: 0}
        : state;
    return routes.serverClosure
      ? {
          ...row,
          latest_readable_seq: row.latest_seq,
          closed_at_seq: closedDms.get(row.channel_id) ?? null,
        }
      : row;
  });
}

function installFetch(routes: Routes = {}) {
  calls = [];
  channelListFetches = 0;
  closedDms = new Map();
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    if (method !== 'GET') calls.push({method, url, body});
    const closure = /\/channels\/([^/]+)\/closure$/.exec(url);
    if (closure && method === 'PUT') {
      if ((routes.closePutStatus ?? 204) !== 204) {
        return jsonResponse(routes.closePutStatus as number, {error: {message: 'nope'}});
      }
      closedDms.set(closure[1], Number(body?.seenSeq));
      return jsonResponse(204, {});
    }
    if (closure && method === 'DELETE') {
      closedDms.delete(closure[1]);
      return jsonResponse(204, {});
    }
    if (method === 'PUT' && url.endsWith('/notification-pref')) {
      return jsonResponse(200, {muted: body?.muted});
    }
    if (method === 'PUT' && url.includes('/read-state')) {
      if ((routes.readPutStatus ?? 200) !== 200) {
        return jsonResponse(routes.readPutStatus as number, {error: {message: 'nope'}});
      }
      return jsonResponse(200, {
        channel_id: 'ch-general',
        last_read_seq: body?.last_read_seq,
        latest_seq: 15,
        unread_count: 0,
        mention_count: 0,
      });
    }
    // 본인 나가기 길(#5778). 서버처럼 역할을 보지 않는다.
    if (method === 'DELETE' && url.endsWith('/members/me')) {
      if ((routes.leaveStatus ?? 200) !== 200) {
        return jsonResponse(routes.leaveStatus as number, {error: {message: 'direct message channels cannot be left'}});
      }
      return jsonResponse(200, {channelId: 'ch-general', memberId: SELF_ID, archived: false});
    }
    // 관리자 전용 길(`…/members/{id}`). 서버처럼 소유자·관리자만 받는다 — 일반 멤버의 나가기가 이 길로 새면 403 이다.
    if (method === 'DELETE' && url.includes('/members/')) {
      const role = routes.selfRole ?? 'admin';
      if (role !== 'owner' && role !== 'admin') {
        return jsonResponse(403, {error: {message: 'workspace owner or admin role required'}});
      }
      return jsonResponse(200, {
        membership: {
          id: 'm1',
          workspaceId: WS,
          channelId: 'ch-general',
          memberId: SELF_ID,
          role: 'member',
          joinedAtMs: 1,
          leftAtMs: 2,
        },
      });
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      channelListFetches += 1;
      return jsonResponse(200, {channels: CHANNELS});
    }
    if (url.includes('/roster')) {
      return jsonResponse(200, {members: roster(routes.selfRole ?? 'admin')});
    }
    if (url.includes('/read-state')) {
      if (routes.hangReadStateAfterClose && closedDms.size > 0) {
        return new Promise<Response>(() => {});
      }
      return jsonResponse(200, {read_states: readStatesFor(routes)});
    }
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    if (url.includes('/work-sessions')) return jsonResponse(200, {sessions: []});
    if (url.includes('/liveness')) return jsonResponse(404, {error: {message: 'not found'}});
    if (/\/v1\/workspaces\/[^/]+$/.test(url)) {
      return jsonResponse(200, {
        workspace: {id: WS, slug: 'dalmuri', name: '달무리 스튜디오', updatedAtMs: 0},
      });
    }
    return jsonResponse(200, {});
  }) as unknown as typeof fetch;
}

let queryClient: QueryClient | null = null;

async function mount(routes: Routes = {}) {
  installFetch(routes);
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {retry: false, gcTime: 0},
      mutations: {retry: false, gcTime: 0},
    },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('sidebar-row-channel:ch-general')).toBeTruthy());
}

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;
const clipboard = jest.requireMock('expo-clipboard') as {__box: {value: string | null}};

beforeEach(() => {
  // 셸을 통째로 마운트하고 `waitFor` 로 기다리는 파일이라 앱 시계를 가짜로 둔다(`fixtures/fakeClock.ts`, #3796). 실시간이면 `waitFor` 의
  // 1초가 벽시계라서, 시트가 슬라이드로 닫히는 260ms(`SHEET_SLIDE_MS`)와 셸의 무거운 렌더가 부하에서 그 1초를 넘긴다 — 「확인하면 내 멤버십을
  // 지우고, 서버가 답한 뒤에 시트가 닫힌다」가 그렇게 흔들렸다(#4727 병합 트리 게이트, #4708). 가짜 시계에서는 예산이 폴링 횟수라 머신이 느려도 줄지 않는다.
  installAppClock();
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
  clipboard.__box.value = null;
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

/** 낭독에서 빠진 요소까지 찾는다 — 열린 대화 판 뒤를 건드리는 지름길 시험에서만 쓴다(아래 `longPress` 의 `behindLayer`). */
const BEHIND = {includeHiddenElements: true} as const;

/**
 * 폰이 실제로 보내는 제스처: 손가락이 닿고(무장), 플랫폼 타이머가 울린다.
 *
 * `behindLayer` 는 열린 대화 판 **뒤**의 행을 누르는 시험의 지름길이다(「열린 채널을 나가면 대화가 걷힌다」를 재려고). 판이 덮은 탭 판은
 * 손가락도 낭독도 닿지 않는 자리라 기본 찾기에서 빠진다(#5546) — 그래서 그때만 숨은 것까지 찾는다.
 */
function longPress(testID: string, {behindLayer = false}: {behindLayer?: boolean} = {}) {
  const row = screen.getByTestId(testID, {includeHiddenElements: behindLayer});
  fireEvent(row, 'touchStart', {nativeEvent: {pageX: 100, pageY: 200, locationX: 100, locationY: 200}});
  fireEvent(row, 'longPress');
  // 시트가 뜬 뒤 손가락이 떨어진다 — 다음 제스처가 새로 무장하려면 이 끝이 있어야 한다.
  fireEvent(row, 'touchEnd', {nativeEvent: {pageX: 100, pageY: 200}});
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const sheetKeys = () => menuRowKeys('channel-sheet', /^channel-sheet-(copy|mark|mute|close-dm|leave)/);

describe('길게 누르기가 시트를 연다', () => {
  it('채널 행: 첫 장은 읽음 처리 · 알림 끄기 · 링크 복사, 나머지와 채널 나가기는 「더 보기」 뒤다', async () => {
    await mount();
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
    longPress('sidebar-row-channel:ch-general');
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
    expect(screen.getByLabelText('general 채널 메뉴')).toBeTruthy();
    expect(screen.queryByTestId('channel-sheet-leave')).toBeNull();
    expect(sheetKeys()).toEqual(['mark-read', 'mute-toggle', 'copy-link', 'copy-name', 'copy-id', 'leave']);
  });

  it('채널 행: 스크롤하려는 손에는 물들지 않고(지연 안에 취소되면 눌림 0프레임), 길게 누르기는 닿은 지 250ms 에 시트를 연다 (#4664)', async () => {
    // `pressDelay.test.tsx` 와 같은 손가락(RN 응답 시스템의 호출을 그대로 한다 — `fireEvent.press`·`longPress` 는 `Pressability` 타이머를 건너뛴다).
    await mount();
    const id = 'sidebar-row-channel:ch-general';
    const host = () => screen.getByTestId(id) as unknown as {props: Record<string, (event: unknown) => unknown>};
    const fill = () => flat(host().props.style).backgroundColor;
    const touch = (touching: boolean) => {
      const point = {identifier: 0, pageX: 100, pageY: 200, locationX: 100, locationY: 200, timestamp: Date.now()};
      return {persist() {}, currentTarget: {measure() {}}, nativeEvent: {...point, touches: touching ? [point] : [], changedTouches: [point]}};
    };
    const down = () =>
      act(() => {
        host().props.onTouchStart(touch(true));
        host().props.onResponderGrant(touch(true));
      });
    const wait = (ms: number) =>
      act(() => {
        jest.advanceTimersByTime(ms);
      });
    const rest = fill();

    // 지연 직전에 스크롤이 터치를 가져간다. 그 뒤 2초가 지나도 행은 칠해진 적이 없다.
    down();
    expect(fill()).toBe(rest);
    wait(PRESS_VISUAL_DELAY_MS - 1);
    expect(fill()).toBe(rest);
    act(() => {
      host().props.onResponderTerminate(touch(true));
      host().props.onTouchCancel(touch(true));
    });
    wait(2000);
    expect(fill()).toBe(rest);
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();

    // 대조: 같은 행을 버티는 손가락에는 지연 뒤에 칠해지고, 시트는 닿은 지 250ms 에 열린다.
    down();
    wait(PRESS_VISUAL_DELAY_MS);
    expect(fill()).not.toBe(rest);
    wait(LONG_PRESS_MS - PRESS_VISUAL_DELAY_MS - 1);
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
    wait(1);
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
  });

  it('길게 누르기는 무거운 햅틱 한 번이다 — 대화 머리 ⋮ 의 탭(가벼운 한 번)과 갈린다 (#4319)', async () => {
    const haptics = (jest.requireMock('expo-haptics') as {__calls: string[]}).__calls;
    await mount();
    haptics.length = 0;
    longPress('sidebar-row-channel:ch-general');
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
    expect(haptics).toEqual(['impact:medium']);
  });

  it('그냥 탭은 시트를 열지 않는다', async () => {
    await mount();
    fireEvent.press(screen.getByTestId('sidebar-row-channel:ch-general'));
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
  });

  it('DM 행: 나가기가 없다', async () => {
    await mount();
    longPress('sidebar-row-dm:ch-dm-human');
    expect(sheetKeys()).toEqual(['mark-read', 'mute-toggle', 'copy-link', 'copy-name', 'copy-id']);
    expect(screen.getByLabelText('박서연 다이렉트 메시지 메뉴')).toBeTruthy();
  });

  it('읽음과 안 읽음은 새 홈의 메뉴와 같은 말이다 (#8126 3번)', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-general');
    expect(screen.getByTestId('channel-sheet-mark-read')).toHaveTextContent(/^읽음$/);
  });

  it('다 읽은 채널: 「안 읽음으로」, 켜진 뮤트: 「알림 켜기」', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-quiet');
    expect(sheetKeys()).toContain('mark-unread');
    expect(screen.getByTestId('channel-sheet-mark-unread')).toHaveTextContent(/^안 읽음으로$/);
    expect(sheetKeys()).not.toContain('mark-read');
    expect(screen.getByTestId('channel-sheet-mute-toggle')).toHaveTextContent('알림 켜기');
  });

  it.each([
    ['켜짐 — 종(bell)', 'ch-general', CONV_ICONS.bell, 2],
    ['꺼짐 — 빗금 종(bell-off)', 'ch-quiet', CONV_ICONS.bellOff, 3],
  ] as const)(
    '알림 줄의 아이콘 %s: 지금 상태를 말하고 20pt 다 (#5776 · #8126)',
    async (_name, channelId, source, scale) => {
      const ratio = jest.spyOn(PixelRatio, 'get').mockReturnValue(scale);
      try {
        await mount();
        longPress(`sidebar-row-channel:${channelId}`);
        const row = screen.getByTestId('channel-sheet-mute-toggle');
        const glyphs = within(row).UNSAFE_queryAllByType(Image);
        expect(glyphs.map(glyph => glyph.props.source)).toEqual([source]);
        expect(flat(glyphs[0].props.style)).toMatchObject({width: 20, height: 20});
        expect(row).not.toHaveTextContent(/🔔|🔕/);
      } finally {
        ratio.mockRestore();
      }
    },
  );

  it('DM 이 아직 없는 에이전트 줄은 시트를 열지 않는다 — 누르면 DM 을 여는 줄이다', async () => {
    await mount();
    longPress(`sidebar-row-agent:${HERMES_ID}`);
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
  });

  it('일반 멤버도 나가기가 서고, 확인하면 본인 나가기 길로 나간다 — 관리자 길이면 서버가 403 이다 (#5778)', async () => {
    await mount({selfRole: 'member'});
    longPress('sidebar-row-channel:ch-general');
    expect(sheetKeys()).toContain('leave');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    await armedPress('channel-leave-confirm-button');
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.url.replace(/^.*\/channels\//, ''))).toEqual([
      'ch-general/members/me',
    ]);
  });

  it('나가기 확인이 선 직후의 누름은 확정을 누르지 못하고, 지나면 받는다 — 목록 줄을 누른 자리에 위험 단추가 선다 (#5818 검수 High)', async () => {
    await mount({selfRole: 'member'});
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    // 같은 자리를 250ms·400ms 뒤에 한 번 더 누르는 더블탭: 확정은 받지 않는다(DELETE 0, 시트는 그대로).
    fireEvent.press(screen.getByTestId('channel-leave-confirm-button'));
    act(() => {
      jest.advanceTimersByTime(250);
    });
    fireEvent.press(screen.getByTestId('channel-leave-confirm-button'));
    expect(calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
    // 읽을 만큼 지난 뒤에는 받는다.
    await armedPress('channel-leave-confirm-button');
    await waitFor(() => expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1));
  });

  it('메뉴 밖을 누르면 닫힌다 — 닫기 단추는 없다 (#8126)', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-general');
    expect(screen.queryByText('닫기')).toBeNull();
    expect(screen.getByTestId('channel-sheet-backdrop').props.accessibilityLabel).toBe('대화 액션 닫기');
    pressMenuBackdrop('channel-sheet');
    // 메뉴는 닫히는 움직임 뒤에 사라진다. 재는 것은 「닫힌다」이지 속도가 아니다.
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull(), {timeout: 8000});
  }, 30000);
});

describe('항목이 서버에 닿는다', () => {
  it('읽음 처리: 최신 seq 를 explicit_open 으로 광고하고 시트가 닫힌다', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(screen.getByTestId('channel-sheet-mark-read'));
    await waitFor(() => expect(calls.filter(call => call.url.includes('/read-state'))).toHaveLength(1));
    const put = calls.find(call => call.url.includes('/read-state'))!;
    expect(put.method).toBe('PUT');
    expect(put.url).toContain('/channels/ch-general/read-state');
    expect(put.body).toEqual({last_read_seq: 15, read_intent: 'explicit_open'});
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
  });

  it('읽지 않음으로 표시: 읽음 커서는 그대로, 마크는 최신 seq, 판별자는 없다', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-quiet');
    fireEvent.press(screen.getByTestId('channel-sheet-mark-unread'));
    await waitFor(() => expect(calls.some(call => call.url.includes('/read-state'))).toBe(true));
    const put = calls.find(call => call.url.includes('/read-state'))!;
    expect(put.body).toEqual({last_read_seq: 7, mark_unread_before_seq: 7});
    expect(put.body).not.toHaveProperty('read_intent');
  });

  it('읽음 실패: 시트가 열린 채 그 자리에서 이유를 말한다', async () => {
    await mount({readPutStatus: 500});
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(screen.getByTestId('channel-sheet-mark-read'));
    await waitFor(() => expect(screen.getByTestId('channel-sheet-error')).toBeTruthy());
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
  });

  it('알림 끄기: notification-pref 에 muted:true, 그다음 채널 목록을 다시 읽는다', async () => {
    await mount();
    const before = channelListFetches;
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(screen.getByTestId('channel-sheet-mute-toggle'));
    await waitFor(() => expect(calls.some(call => call.url.endsWith('/notification-pref'))).toBe(true));
    const put = calls.find(call => call.url.endsWith('/notification-pref'))!;
    expect(put.url).toContain('/channels/ch-general/notification-pref');
    expect(put.body).toEqual({muted: true});
    await waitFor(() => expect(channelListFetches).toBeGreaterThan(before));
  });

  it('알림 켜기: 이미 껐으면 muted:false', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-quiet');
    fireEvent.press(screen.getByTestId('channel-sheet-mute-toggle'));
    await waitFor(() => expect(calls.some(call => call.url.endsWith('/notification-pref'))).toBe(true));
    expect(calls.find(call => call.url.endsWith('/notification-pref'))!.body).toEqual({muted: false});
  });

  it('복사: ID 는 채널 id, 이름은 행의 이름, 링크는 웹과 같은 모양', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(menuRow('channel-sheet-copy-id', 'channel-sheet'));
    await flush();
    expect(clipboard.__box.value).toBe('ch-general');
    // 영수증: 낱말이 「복사됨」으로 뒤집힌다.
    expect(menuRow('channel-sheet-copy-id', 'channel-sheet')).toHaveTextContent('ID 복사됨');

    fireEvent.press(menuRow('channel-sheet-copy-name', 'channel-sheet'));
    await flush();
    expect(clipboard.__box.value).toBe('general');

    fireEvent.press(menuRow('channel-sheet-copy-link', 'channel-sheet'));
    await flush();
    expect(clipboard.__box.value).toBe(`${BASE}/#/c/ch-general`);
  });
});

describe('채널 나가기는 확인 단계를 지난다', () => {
  it('누르면 DELETE 가 아니라 확인이 먼저다', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    expect(screen.getByTestId('channel-leave-confirm')).toBeTruthy();
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    // 취소하면 항목 목록으로 돌아온다.
    fireEvent.press(screen.getByTestId('channel-leave-cancel'));
    expect(screen.queryByTestId('channel-leave-confirm')).toBeNull();
    expect(sheetKeys()).toContain('leave');
  });

  it.each([
    ['둘러보기에 보이는 채널', 'ch-quiet', 'mobile.moreMenu.leavePublicBrowse'],
    ['보이는지 모르는 채널', 'ch-general', 'mobile.moreMenu.leavePublic'],
  ] as const)('돌아오는 길을 채널에 맞게 말한다 — %s', async (_which, channel, key) => {
    await mount();
    longPress(`sidebar-row-channel:${channel}`);
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    expect(screen.getByTestId('channel-leave-confirm-detail')).toHaveTextContent(koFormat(key));
  });

  it('확인하면 내 멤버십을 지우고, 서버가 답한 뒤에 시트가 닫힌다', async () => {
    await mount();
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    await armedPress('channel-leave-confirm-button');
    await waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true));
    const del = calls.find(call => call.method === 'DELETE')!;
    expect(del.url).toMatch(/\/channels\/ch-general\/members\/me$/);
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
  });

  it('열려 있는 채널을 나가면 그 대화가 걷히고 사이드바로 돌아간다 (웹은 `/` 로 착지한다)', async () => {
    await mount();
    fireEvent.press(screen.getByTestId('sidebar-row-channel:ch-general'));
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    longPress('sidebar-row-channel:ch-general', {behindLayer: true});
    // 시트는 덮인 탭 판(사이드바) 안에서 그려지는 RN `Modal` 이다. 기기에서는 다른 창이라 틀의 숨김이 닿지 않지만 RNTL 은 리액트 조상을
    // 따라 숨김을 물려받으므로, 지름길로 연 이 시트 안의 찾기·「없다」 단정은 숨은 것까지 본다(#5546).
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet', BEHIND));
    await armedPress('channel-leave-confirm-button', BEHIND);
    // DELETE 가 나간 뒤에 걷힘을 기다린다. 확인 버튼 직후 곧장 「걷힘」 만 기다리면 waitFor 가 그 조건이
    // 첫 검사에서 거짓인 채 제한 시간 끝의 마지막 검사에서야 참이 되어(로컬에서도 ~1.1s), 부하가 걸린 CI 에서는
    // 그 마지막 검사마저 넘긴다. 같은 파일의 형제 시험처럼 요청 발송을 먼저 기다리면 즉시 걷힌다.
    await waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane', BEHIND)).toBeNull());
  });

  it('다른 채널을 나가도 열려 있는 대화는 그대로다', async () => {
    await mount();
    fireEvent.press(screen.getByTestId('sidebar-row-channel:ch-quiet'));
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    longPress('sidebar-row-channel:ch-general', {behindLayer: true});
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet', BEHIND));
    await armedPress('channel-leave-confirm-button', BEHIND);
    await waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet', BEHIND)).toBeNull());
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
  });

  it('403: 확인 단계가 그대로 서서 이유를 말한다 — 시트가 사라지지 않는다', async () => {
    await mount({leaveStatus: 403});
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    await armedPress('channel-leave-confirm-button');
    await waitFor(() => expect(screen.getByTestId('channel-leave-error')).toBeTruthy());
    expect(screen.getByTestId('channel-leave-error')).toHaveTextContent(/나갈 수 없어요/);
    expect(screen.getByTestId('channel-leave-confirm')).toBeTruthy();
  });

  it('404: 이미 나간 채널이다 — 문장을 세우지 않고 시트를 닫는다(웹과 같다) (#5818 검수 r2)', async () => {
    await mount({leaveStatus: 404});
    longPress('sidebar-row-channel:ch-general');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    await armedPress('channel-leave-confirm-button');
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
    expect(screen.queryByTestId('channel-leave-error')).toBeNull();
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });
});

describe('DM 의 「목록에서 숨기기」 (#4367, ADR-0177 증보 D7)', () => {
  const DM_ROW = 'sidebar-row-dm:ch-dm-human';
  const closureCalls = () => calls.filter(call => call.url.endsWith('/closure'));

  it('서버가 닫기를 싣고 다 읽은 DM: 맨 끝에 「목록에서 숨기기」가 서고, 나가기는 여전히 없다', async () => {
    await mount({serverClosure: true, dmRead: true});
    longPress(DM_ROW);
    expect(sheetKeys()).toEqual(['mark-unread', 'mute-toggle', 'copy-link', 'copy-name', 'copy-id', 'close-dm']);
    expect(menuRow('channel-sheet-close-dm', 'channel-sheet')).toHaveTextContent(koFormat(DM_CLOSE_KEY));
  });

  it('안 읽은 메시지가 있는 DM 에는 내밀지 않는다 (2026-10-17 소유자 결정)', async () => {
    await mount({serverClosure: true});
    longPress(DM_ROW);
    expect(sheetKeys()).toContain('mark-read');
    expect(sheetKeys()).not.toContain('close-dm');
  });

  it('서버가 닫기를 안 싣는 옛 서버에서는 내밀지 않는다: 폰에 기기 로컬 닫기는 없다', async () => {
    await mount({dmRead: true});
    longPress(DM_ROW);
    expect(sheetKeys()).not.toContain('close-dm');
  });

  it('채널 행에는 서버가 닫기를 실어도 없다', async () => {
    await mount({serverClosure: true, dmRead: true});
    longPress('sidebar-row-channel:ch-quiet');
    expect(sheetKeys()).not.toContain('close-dm');
  });

  it('누르면 서버에 PUT …/closure 를 seenSeq(투영의 latestSeq)로 한 번 보내고, 시트가 닫히고, 행이 목록에서 사라진다', async () => {
    await mount({serverClosure: true, dmRead: true});
    longPress(DM_ROW);
    fireEvent.press(menuRow('channel-sheet-close-dm', 'channel-sheet'));
    await waitFor(() => expect(closureCalls()).toHaveLength(1));
    const put = closureCalls()[0];
    expect(put.method).toBe('PUT');
    expect(put.url).toContain('/channels/ch-dm-human/closure');
    expect(put.body).toEqual({seenSeq: 2});
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId(DM_ROW)).toBeNull());
    // 닫기는 지우기가 아니다: DM 섹션의 ⋯ 에 돌아올 문이 선다.
    expect(screen.getByTestId('home-section-menu-dms')).toBeTruthy();
  });

  it('닫은 기기는 다음 투영을 기다리지 않는다: 서버가 답하면 이 기기의 투영 행에 바로 적어 행이 사라진다', async () => {
    await mount({serverClosure: true, dmRead: true, hangReadStateAfterClose: true});
    longPress(DM_ROW);
    fireEvent.press(menuRow('channel-sheet-close-dm', 'channel-sheet'));
    await waitFor(() => expect(closureCalls()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId(DM_ROW)).toBeNull());
  });

  it('서버가 거절하면(500) 시트가 열린 채 그 자리에서 이유를 말하고, 행은 목록에 그대로 있다', async () => {
    await mount({serverClosure: true, dmRead: true, closePutStatus: 500});
    longPress(DM_ROW);
    fireEvent.press(menuRow('channel-sheet-close-dm', 'channel-sheet'));
    await waitFor(() => expect(screen.getByTestId('channel-sheet-error')).toBeTruthy());
    expect(screen.getByTestId('channel-sheet-error')).toHaveTextContent(koFormat(DM_CLOSE_FAILURE_KEY));
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
    expect(screen.getByTestId(DM_ROW)).toBeTruthy();
    expect(closedDms.size).toBe(0);
  });

  it('지금 보고 있는 DM 을 닫으면 그 대화가 걷히고 사이드바로 돌아간다 (웹은 `/` 로 착지한다)', async () => {
    await mount({serverClosure: true, dmRead: true});
    fireEvent.press(screen.getByTestId(DM_ROW));
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    longPress(DM_ROW, {behindLayer: true});
    fireEvent.press(menuRow('channel-sheet-close-dm', 'channel-sheet', BEHIND));
    await waitFor(() => expect(closureCalls()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane', BEHIND)).toBeNull());
  });

  it('로터의 「목록에서 숨기기」도 같은 일을 한다 (시트를 열지 않고 같은 PUT)', async () => {
    await mount({serverClosure: true, dmRead: true});
    const row = screen.getByTestId(DM_ROW);
    const actions = row.props.accessibilityActions as {name: string; label: string}[];
    expect(actions.map(action => action.label)).toContain(koFormat(DM_CLOSE_KEY));
    fireEvent(row, 'accessibilityAction', {nativeEvent: {actionName: 'momoChannel:close-dm'}});
    await waitFor(() => expect(closureCalls()).toHaveLength(1));
    expect(closureCalls()[0].body).toEqual({seenSeq: 2});
  });
});

describe('VoiceOver 로터는 시트와 같은 항목이다', () => {
  it('행의 사용자 동작이 메뉴의 줄과 같은 것이고, 같은 일을 한다', async () => {
    await mount();
    const row = screen.getByTestId('sidebar-row-channel:ch-general');
    const actions = row.props.accessibilityActions as {name: string; label: string}[];
    longPress('sidebar-row-channel:ch-general');
    // 로터는 코어 표의 차례 그대로이고 메뉴는 자주 쓰는 줄이 앞장이다 — 같은 것이 빠짐없이 있는지만 본다(알림의 낱말은 로터는 상태, 메뉴는 하는 일).
    const keys = sheetKeys().map(key => (key === 'mute-toggle' ? 'mute' : key));
    expect(actions.map(action => action.name.replace('momoChannel:', '')).sort()).toEqual(keys.sort());
    pressMenuBackdrop('channel-sheet');

    // 로터로 알림 끄기 — 시트를 열지 않고 같은 PUT 이 나간다.
    fireEvent(row, 'accessibilityAction', {nativeEvent: {actionName: 'momoChannel:mute'}});
    await waitFor(() => expect(calls.some(call => call.url.endsWith('/notification-pref'))).toBe(true));
    expect(calls.find(call => call.url.endsWith('/notification-pref'))!.body).toEqual({muted: true});
  });

  it('로터의 나가기도 확인 단계로 간다 — 시트가 열려 확인을 보인다', async () => {
    await mount();
    const row = screen.getByTestId('sidebar-row-channel:ch-general');
    fireEvent(row, 'accessibilityAction', {nativeEvent: {actionName: 'momoChannel:leave'}});
    expect(screen.getByTestId('channel-leave-confirm')).toBeTruthy();
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  });

  it('에이전트 줄에는 로터 동작이 없다', async () => {
    await mount();
    const row = screen.getByTestId(`sidebar-row-agent:${HERMES_ID}`);
    expect(row.props.accessibilityActions).toBeUndefined();
  });
});

// 이 파일이 잘못 이름으로 묶이지 않았는지 — 섹션 메뉴(⋯)는 그대로다.
it('섹션 메뉴의 낱말은 그대로다', () => {
  expect(koFormat(AGENT_LIST_ACTION_KEY)).toBe('에이전트 목록');
});
