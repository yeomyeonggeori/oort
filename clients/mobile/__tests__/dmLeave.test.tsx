import {stopSendLine} from '../src/features/conversation/sendLine';
import {DM_LEAVE_KEYS, resetDmLeaveFoldForTest} from '@momo/core/features/channels/dmLeave';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, ScrollView, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {channelDraftKey, readDrafts, saveDraft, threadDraftKey} from '../src/features/conversation/drafts';
import {openFailedSendsForSession, readFailedSends, rememberFailedSend} from '../src/features/conversation/failedSends';
import {DM_LEAVE_CONFIRM_ARM_MS} from '../src/features/sidebar/useChannelRowActions';
import {NOTICE_DISMISS_GUARD_MS} from '../src/features/sidebar/noticeDismissGuard';
import {parseDmClosedCache} from '../src/features/sidebar/dmClosedCache';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {NON_SECRET_KEYS} from '../src/storage/kv';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {centrifugoChannelName} from '@momo/core/lib/realtimeEvents';
import {ACTIVATE_PX} from '../src/nav/edgeSwipe';
import {openConversationMenu} from './fixtures/conversationMenu';
import {finger, pane} from './fixtures/finger';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {menuRow, menuRowKeys, pressMenuBackdrop} from './fixtures/moreMenu';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// 1:1 「대화 나가기」 — 폰의 세 자리(ADR-0177 증보 2026-11-14 D21·D16·D18, #5826).
//
// 사이드바 행 길게 누르기 시트 · 대화 ⋮ 시트 · 대화 정보 페이지가 **같은 코어 판정·낱말**로 항목을 세우고, 같은 확인 단계와 같은 성공 뒤
// 정리를 지나는지 셸을 통째로 세워 잰다(서버는 가짜 응답). 판정 자체(행렬)는 코어 시험이 잠갔다 — 여기는 그 판정이 화면에 닿는 이음매다.
// 모든 이름은 가상 인물이다(이도현·박서연, 에이전트 달무리 도우미).
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const HUMAN_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const HUMAN2_ID = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
const AGENT_ID = 'cccccccc-1111-4111-8111-cccccccccccc';
const BASE = 'https://api.example.com';

const SELF: Member = {id: SELF_ID, workspaceId: WS, kind: 'human', displayName: '이도현', handle: 'dohyun'};

const ko = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

const CHANNELS = [
  {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {id: 'ch-dm-human', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, HUMAN_ID]},
  {id: 'ch-dm-human2', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, HUMAN2_ID]},
  {id: 'ch-dm-agent', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, AGENT_ID]},
  {
    id: 'ch-dm-group',
    workspaceId: WS,
    kind: 'dm',
    muted: false,
    dmKey: 'group:three',
    memberIds: [SELF_ID, HUMAN_ID, HUMAN2_ID],
  },
];

const ROW = {
  general: 'sidebar-row-channel:ch-general',
  human: 'sidebar-row-dm:ch-dm-human',
  human2: 'sidebar-row-dm:ch-dm-human2',
  agent: 'sidebar-row-dm:ch-dm-agent',
  group: 'sidebar-row-dm:ch-dm-group',
} as const;

function rosterMember(over: Record<string, unknown>) {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    role: 'member',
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

interface Routes {
  /** 투영 행에 `history_from_seq` 키가 있는가(D21 옛 서버 판별). 기본 참. */
  leaveCarried?: boolean;
  /** 사람 DM 에 안 읽은 글이 있다(숨기기는 안 서고 나가기는 선다). */
  dmUnread?: boolean;
  /** 사람 DM 을 이미 나갔다(투영이 하한을 싣는다: 하한 3 · 숨김 2 · 최신 2). */
  alreadyLeft?: boolean;
  /** 내 예약 목록(그 방 pending+failed 둘, 다른 방 하나). */
  scheduled?: boolean;
  /** `PUT …/dm-leave` 의 응답 상태. 기본 204. */
  leaveStatus?: number;
  /** `PUT …/dm-leave` 실패 응답의 `error.code`(409 `dm_leave_unavailable`). */
  leaveCode?: string;
  /** `GET …/scheduled-messages` 의 응답 상태(기본 200). 404 는 「이 서버에 예약 없음」, 500 은 못 읽음. */
  scheduledStatus?: number;
  /** `PUT …/dm-leave` 가 `releaseHeld()` 전까지 끝나지 않는다. */
  holdLeave?: boolean;
  /** 내 예약 목록 응답(`GET …/scheduled-messages`)이 `releaseHeld()` 전까지 끝나지 않는다(예약 수를 세는 중). */
  holdScheduled?: boolean;
  /** 사람 DM 의 글 보내기(`POST …/messages`)가 `releaseHeld()` 전까지 끝나지 않고, 풀리면 500 으로 실패한다. */
  holdSend?: boolean;
  /** 대화 이력 - 사람 DM 의 글 seq 들(투영 최신 2 보다 높게 줄 수 있다). */
  humanMessages?: number[];
  /** 김도현과의 DM 을 전에 나갔고(하한 3) 그 뒤 새 글(최신 4)이 와 목록에 다시 섰다. */
  human2Floor?: boolean;
}

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

let calls: Call[] = [];
let held: Array<() => void> = [];
/** 서버가 기억하는 하한: 채널 → history_from_seq. */
let floors = new Map<string, number>();

function releaseHeld(): void {
  const waiting = held;
  held = [];
  for (const resume of waiting) resume();
}

function jsonResponse(status: number, body: unknown): Response {
  return {status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
}

const leaveCalls = () => calls.filter(call => call.method === 'PUT' && call.url.endsWith('/dm-leave'));

function readStates(routes: Routes) {
  const human = routes.alreadyLeft
    ? {channel_id: 'ch-dm-human', last_read_seq: 2, latest_seq: 2, unread_count: 0, mention_count: 0}
    : routes.dmUnread
      ? {channel_id: 'ch-dm-human', last_read_seq: 1, latest_seq: 2, unread_count: 1, mention_count: 0}
      : {channel_id: 'ch-dm-human', last_read_seq: 2, latest_seq: 2, unread_count: 0, mention_count: 0};
  const rows = [
    {channel_id: 'ch-general', last_read_seq: 15, latest_seq: 15, unread_count: 0, mention_count: 0},
    human,
    {channel_id: 'ch-dm-human2', last_read_seq: 4, latest_seq: 4, unread_count: 0, mention_count: 0},
    {channel_id: 'ch-dm-agent', last_read_seq: 2, latest_seq: 2, unread_count: 0, mention_count: 0},
    {channel_id: 'ch-dm-group', last_read_seq: 2, latest_seq: 2, unread_count: 0, mention_count: 0},
  ];
  return rows.map(row => {
    const floor = floors.get(row.channel_id);
    const closed = floor === undefined ? null : floor - 1;
    const withClosure = {
      ...row,
      ...(floor === undefined ? null : {last_read_seq: floor - 1, unread_count: 0}),
      latest_readable_seq: row.latest_seq,
      closed_at_seq: closed,
    };
    return routes.leaveCarried === false ? withClosure : {...withClosure, history_from_seq: floor ?? null};
  });
}

function installFetch(routes: Routes = {}) {
  calls = [];
  held = [];
  floors = new Map([
    ...(routes.alreadyLeft ? ([['ch-dm-human', 3]] as const) : []),
    ...(routes.human2Floor ? ([['ch-dm-human2', 3]] as const) : []),
  ]);
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    if (method !== 'GET') calls.push({method, url, body});
    const leave = /\/channels\/([^/]+)\/dm-leave$/.exec(url);
    if (leave && method === 'PUT') {
      if (routes.holdLeave) await new Promise<void>(resolve => held.push(resolve));
      const status = routes.leaveStatus ?? 204;
      if (status !== 204) return jsonResponse(status, {error: {message: 'nope', ...(routes.leaveCode === undefined ? {} : {code: routes.leaveCode})}});
      floors.set(leave[1], Math.max(floors.get(leave[1]) ?? 0, Number(body?.seenSeq) + 1));
      return jsonResponse(204, {});
    }
    if (routes.holdSend && method === 'POST' && /\/channels\/ch-dm-human\/messages$/.test(url)) {
      await new Promise<void>(resolve => held.push(resolve));
      return jsonResponse(500, {error: {message: 'late failure'}});
    }
    if (url.includes('/scheduled-messages')) {
      if (routes.holdScheduled) await new Promise<void>(resolve => held.push(resolve));
      if (routes.scheduledStatus !== undefined && routes.scheduledStatus !== 200) {
        return jsonResponse(routes.scheduledStatus, {error: {message: 'nope'}});
      }
      const row = (id: string, channelId: string, status: string) => ({
        id,
        workspaceId: WS,
        memberId: SELF_ID,
        channelId,
        body: '내일 아침에 보낼 글',
        sendAtMs: 1_900_000_000_000,
        status,
        rev: 1,
        createdAtMs: 1,
        updatedAtMs: 1,
      });
      const all = routes.scheduled
        ? [row('s1', 'ch-dm-human', 'pending'), row('s2', 'ch-dm-human', 'failed'), row('s3', 'ch-general', 'pending')]
        : [];
      const wanted = new URL(url).searchParams.get('channelId');
      return jsonResponse(200, {scheduledMessages: all.filter(item => wanted === null || item.channelId === wanted)});
    }
    if (method === 'PUT' && url.includes('/read-state')) {
      return jsonResponse(200, {channel_id: 'ch-general', last_read_seq: body?.last_read_seq, latest_seq: 15, unread_count: 0, mention_count: 0});
    }
    if (url.includes('/pins')) return jsonResponse(200, {pins: []});
    if (url.includes('/channels/ch-dm-human/messages')) {
      const seqs = routes.humanMessages ?? [];
      return jsonResponse(200, {
        messages: seqs
          .slice()
          .reverse()
          .map(seq => ({
            id: `m-${seq}`,
            channelId: 'ch-dm-human',
            seq,
            hlcTs: seq,
            hlcCount: 0,
            authorMemberId: HUMAN_ID,
            type: 'text',
            body: `글 ${seq}`,
            state: 'sent',
            createdAtMs: 1_700_000_000_000 + seq,
          })),
      });
    }
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/channels')) return jsonResponse(200, {channels: CHANNELS});
    if (url.includes('/roster')) {
      return jsonResponse(200, {
        members: [
          rosterMember({id: SELF_ID, displayName: '이도현', handle: 'dohyun'}),
          rosterMember({id: HUMAN_ID, displayName: '박서연', handle: 'seoyeon'}),
          rosterMember({id: HUMAN2_ID, displayName: '김도현', handle: 'dohyeon'}),
          rosterMember({id: AGENT_ID, kind: 'agent', displayName: '달무리 도우미', handle: 'dalmuri-helper', ownerHumanId: SELF_ID}),
        ],
      });
    }
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: readStates(routes)});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    if (url.includes('/work-sessions')) return jsonResponse(200, {sessions: []});
    if (url.includes('/liveness')) return jsonResponse(404, {error: {message: 'not found'}});
    if (/\/v1\/workspaces\/[^/]+$/.test(url)) {
      return jsonResponse(200, {workspace: {id: WS, slug: 'dalmuri', name: '달무리 스튜디오', updatedAtMs: 0}});
    }
    return jsonResponse(200, {});
  }) as unknown as typeof fetch;
}

let queryClient: QueryClient | null = null;

async function mountShell(routes: Routes = {}) {
  installFetch(routes);
  queryClient = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  render(
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId(ROW.general)).toBeTruthy());
}

function longPress(testID: string) {
  const row = screen.getByTestId(testID);
  fireEvent(row, 'touchStart', {nativeEvent: {pageX: 100, pageY: 200, locationX: 100, locationY: 200}});
  fireEvent(row, 'longPress');
  fireEvent(row, 'touchEnd', {nativeEvent: {pageX: 100, pageY: 200}});
}

/** 행 시트를 열고 「대화 나가기」가 설 때까지 기다린다(투영이 와야 판정이 선다). */
async function openRowSheet(testID: string) {
  await waitFor(() => {
    longPress(testID);
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
  });
}

const sheetKeys = (prefix: 'channel-sheet' | 'conversation-menu') =>
  menuRowKeys(prefix, new RegExp(`^${prefix}-(copy-name|copy-link|copy-id|mark-read|mark-unread|mute-toggle|close-dm|leave|leave-dm)$`));

const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;

let releaseMotion: (() => void) | null = null;
beforeEach(async () => {
  installAppClock();
  releaseMotion = await pinReduceMotion(true);
  mmkvStore.clear();
  openFailedSendsForSession(SELF_ID);
  resetDmLeaveFoldForTest();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
});

afterEach(() => {
  releaseHeld();
  cleanup();
  queryClient?.clear();
  queryClient = null;
  releaseMotion?.();
  releaseMotion = null;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const arm = () =>
  act(() => {
    jest.advanceTimersByTime(DM_LEAVE_CONFIRM_ARM_MS);
  });

describe('행 시트 — 누구에게 서는가 (D20·D21, 코어 `dmLeaveOffered`)', () => {
  it('사람과의 1:1: 맨 아래 「대화 나가기」가 따로 선 카드에 서고, 안 읽음이 있어도 선다(숨기기는 안 선다)', async () => {
    await mountShell({dmUnread: true});
    await waitFor(() => {
      longPress(ROW.human);
      expect(sheetKeys('channel-sheet')).toContain('leave-dm');
    });
    const keys = sheetKeys('channel-sheet');
    expect(keys[keys.length - 1]).toBe('leave-dm');
    expect(keys).not.toContain('close-dm');
    expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toHaveTextContent(ko(DM_LEAVE_KEYS.action));
  });

  it('에이전트 DM · 그룹 DM · 채널에는 서지 않는다', async () => {
    await mountShell();
    // 사람 DM 에 서는 것을 먼저 보아 투영이 준비됐음을 안다 — 그 뒤의 「없음」이 늦어서 없는 것이 아니다.
    await waitFor(() => {
      longPress(ROW.human);
      expect(sheetKeys('channel-sheet')).toContain('leave-dm');
    });
    for (const row of [ROW.agent, ROW.group, ROW.general]) {
      pressMenuBackdrop('channel-sheet');
      await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
      longPress(row);
      expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
      expect(sheetKeys('channel-sheet')).not.toContain('leave-dm');
    }
  });

  it('옛 서버(투영 행에 `history_from_seq` 칸이 없다)에서는 메뉴 항목이 아예 없다', async () => {
    await mountShell({leaveCarried: false});
    await waitFor(() => {
      longPress(ROW.human);
      // 같은 투영이 싣는 닫기가 서면 투영은 준비된 것이다.
      expect(sheetKeys('channel-sheet')).toContain('close-dm');
    });
    expect(sheetKeys('channel-sheet')).not.toContain('leave-dm');
  });
});

describe('VoiceOver 로터 — 시트와 같은 항목, 같은 확인 단계', () => {
  it('사람 DM 행의 로터에 「대화 나가기」가 있고, 고르면 시트가 확인 단계로 열린다(요청은 아직 없다)', async () => {
    await mountShell();
    await waitFor(() => {
      const actions = screen.getByTestId(ROW.human).props.accessibilityActions as {name: string; label: string}[];
      expect(actions.map(action => action.name)).toContain('momoChannel:leave-dm');
    });
    const actions = screen.getByTestId(ROW.human).props.accessibilityActions as {name: string; label: string}[];
    expect(actions.find(action => action.name === 'momoChannel:leave-dm')?.label).toBe(ko(DM_LEAVE_KEYS.action));
    fireEvent(screen.getByTestId(ROW.human), 'accessibilityAction', {nativeEvent: {actionName: 'momoChannel:leave-dm'}});
    await screen.findByTestId('channel-dm-leave-confirm');
    expect(leaveCalls()).toHaveLength(0);
  });
});

describe('행 시트 — 확인 단계 (D21)', () => {
  it('문장은 코어 사전의 D21 그대로이고 예약 줄은 그 방의 pending+failed 를 센다 · 쌓인 단추는 위험 단추가 맨 위다', async () => {
    await mountShell({scheduled: true});
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    const step = await screen.findByTestId('channel-dm-leave-confirm');
    expect(within(step).getByTestId('channel-dm-leave-confirm-headline')).toHaveTextContent(
      ko(DM_LEAVE_KEYS.confirmTitle, {name: '박서연'}),
    );
    expect(screen.getByTestId('channel-dm-leave-confirm-detail')).toHaveTextContent(
      [
        ko(DM_LEAVE_KEYS.confirmBody, {name: '박서연'}),
        ko(DM_LEAVE_KEYS.confirmRevive),
        ko(DM_LEAVE_KEYS.confirmScheduled, {count: 2}),
        ko(DM_LEAVE_KEYS.confirmFinal),
      ].join('\n'),
    );
    // 항목 카드는 사라진다.
    expect(screen.queryByTestId('channel-sheet-leave-dm')).toBeNull();
    const buttons = screen.getAllByRole('button').map(node => node.props.accessibilityLabel);
    const cancelAt = buttons.indexOf(ko(DM_LEAVE_KEYS.cancel));
    const confirmAt = buttons.indexOf(ko(DM_LEAVE_KEYS.confirm));
    // 시험 창의 글자 배율은 2 라 두 단추가 쌓인다(ADR-0189 증보 9). 나란할 때는 settingsPage 가 같은 부품으로 잰다.
    expect(confirmAt).toBeGreaterThanOrEqual(0);
    expect(cancelAt).toBeGreaterThan(confirmAt);
    // 「취소」는 요청 없이 메뉴로 돌아간다.
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-cancel'));
    expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy();
    expect(leaveCalls()).toHaveLength(0);
  });

  it('예약이 없으면 예약 줄이 없다', async () => {
    await mountShell();
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await waitFor(() => expect(detailLines('channel-dm-leave-confirm')[2]).toBe('\u00A0'));
    expect(screen.getByTestId('channel-dm-leave-confirm-detail')).not.toHaveTextContent(/예약/);
  });

  it('두 번 누름: 단계가 선 직후의 확정 눌림은 받지 않고, 잠깐 뒤의 눌림만 내가 본 seq 로 한 번 보낸다', async () => {
    await mountShell();
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    expect(leaveCalls()).toHaveLength(0);
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    expect(leaveCalls()[0].body).toEqual({seenSeq: 2});
  });

  it('가드의 경계는 500ms 다: 499ms 에는 눌림을 받지 않고 500ms 부터 받는다(브리프가 숫자로 정한 값)', async () => {
    await mountShell();
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    expect(DM_LEAVE_CONFIRM_ARM_MS).toBe(500);
    await act(() => {
      jest.advanceTimersByTime(499);
    });
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    expect(leaveCalls()).toHaveLength(0);
    await act(() => {
      jest.advanceTimersByTime(1);
    });
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
  });

  it('예약 수를 세는 중에 정보 페이지를 닫았다 다시 열어도, 늦게 온 답이 누르지 않은 확인 단계를 세우지 않는다', async () => {
    await mountShell({holdScheduled: true});
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await screen.findByTestId('conversation-info-page');
    fireEvent.press(screen.getByTestId('conversation-info-more'));
      fireEvent.press(screen.getByTestId('conversation-info-leave-dm'));
    // 셈이 도는 중(예약 응답이 안 왔다) - 사람이 페이지를 닫는다.
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    releaseHeld();
    await act(() => {
      jest.advanceTimersByTime(100);
    });
    await openConversationMenu();
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await screen.findByTestId('conversation-info-page');
    expect(screen.queryByTestId('conversation-info-dm-leave-confirm')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-info-more'));
    expect(screen.getByTestId('conversation-info-leave-dm')).toBeTruthy();
  });
});

describe('행 시트 — 성공 뒤 (D21 · D17 기기 줄)', () => {
  it('줄이 목록에서 사라지고 영수증이 서며, 그 방의 초안·스레드 초안·못 보낸 글만 지우고 첫 프레임 사본에 적는다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    await mountShell();
    // 그 방과 다른 방의 기기 것들.
    saveDraft(channelDraftKey('ch-dm-human'), '보내지 못한 인사');
    saveDraft(channelDraftKey('ch-dm-human2'), '다른 대화의 초안');
    saveDraft(threadDraftKey('root-other'), '다른 스레드의 답글');
    const pendingRow = (channelId: string, id: string) => ({
      clientMsgId: id,
      channelId,
      authorMemberId: SELF_ID,
      body: '못 보낸 글',
      createdAtMs: 1,
      sinceSeq: null,
      status: 'failed' as const,
    });
    rememberFailedSend(WS, pendingRow('ch-dm-human', 'c-1'), null);
    rememberFailedSend(WS, pendingRow('ch-dm-human2', 'c-2'), null);
    expect(readFailedSends(WS, 'ch-dm-human', SELF_ID)).toHaveLength(1);

    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));

    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId(ROW.human)).toBeNull());
    expect(screen.getByTestId('dm-left-receipt')).toHaveTextContent(ko(DM_LEAVE_KEYS.done));
    expect(say).toHaveBeenCalledWith(ko(DM_LEAVE_KEYS.done));

    const drafts = readDrafts();
    expect(drafts[channelDraftKey('ch-dm-human')]).toBeUndefined();
    expect(drafts[channelDraftKey('ch-dm-human2')]?.body).toBe('다른 대화의 초안');
    expect(drafts[threadDraftKey('root-other')]?.body).toBe('다른 스레드의 답글');
    expect(readFailedSends(WS, 'ch-dm-human', SELF_ID)).toHaveLength(0);
    expect(readFailedSends(WS, 'ch-dm-human2', SELF_ID)).toHaveLength(1);
    await waitFor(() =>
      expect(parseDmClosedCache(mmkvStore.get(NON_SECRET_KEYS.dmClosedCache))[WS]).toContain('ch-dm-human'),
    );

    // 영수증은 사람이 닫을 때까지 남는다(되돌리기 단추 없음).
    await act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId('dm-left-receipt')).toBeTruthy();
  });
});

describe('영수증을 닫을 때 — 올라온 단추를 둘째 탭이 누르지 않는다 (design-review r1 M5)', () => {
  it('닫으면 영수증이 있던 칸을 투명한 막이 잠깐 덮고(홈 화면 좌표), 그 시간이 지나면 걷힌다', async () => {
    await mountShell();
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await screen.findByTestId('dm-left-receipt');
    expect(screen.queryByTestId('notice-dismiss-guard', {includeHiddenElements: true})).toBeNull();
    // 기기가 알려 주는 영수증 칸의 자리(테스트에는 레이아웃이 없다).
    fireEvent(screen.getByTestId('dm-left-receipt-slot'), 'layout', {
      nativeEvent: {layout: {x: 0, y: 12, width: 402, height: 70}},
    });
    fireEvent.press(screen.getByTestId('dm-left-receipt-dismiss'));
    expect(screen.queryByTestId('dm-left-receipt')).toBeNull();
    const guard = screen.getByTestId('notice-dismiss-guard', {includeHiddenElements: true});
    expect(StyleSheet.flatten(guard.props.style)).toMatchObject({position: 'absolute', top: 12, height: 70});
    // 막은 목록보다 먼저 그려진다 - 겹침 순서를 올려야 목록 머리의 단추보다 눌림을 먼저 받는다(기기 측정: r2).
    expect(StyleSheet.flatten(guard.props.style).zIndex).toBeGreaterThanOrEqual(1);
    await act(() => {
      jest.advanceTimersByTime(NOTICE_DISMISS_GUARD_MS - 1);
    });
    expect(screen.getByTestId('notice-dismiss-guard', {includeHiddenElements: true})).toBeTruthy();
    await act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('notice-dismiss-guard', {includeHiddenElements: true})).toBeNull();
  });
});

describe('행 시트 — 실패 (D21)', () => {
  it('서버 오류: 단계 안에서 코어 실패 문장을 말하고 아무것도 바뀌지 않으며, 「나가기」를 다시 누르면 다시 보낸다', async () => {
    await mountShell({leaveStatus: 500});
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    expect(await screen.findByTestId('channel-dm-leave-confirm-error')).toHaveTextContent(ko(DM_LEAVE_KEYS.failed));
    expect(screen.getByTestId(ROW.human)).toBeTruthy();
    expect(screen.queryByTestId('dm-left-receipt')).toBeNull();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(2));
  });

  it.each([204, 404])('나간 계정의 대화 정리 응답(%i)은 새로 쓴 초안을 지우지 않는다', async leaveStatus => {
    await mountShell({holdLeave: true, leaveStatus});
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    // 예약 글 수가 오면 보호 시간이 새로 시작돼요. 단추가 열린 뒤부터 시간을 재요.
    await waitFor(() => expect(screen.getByTestId('channel-dm-leave-confirm-button')).toBeEnabled());
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    act(() => sessionPort.applyLogin({
      accessToken: crypto.randomUUID(),
      refreshToken: crypto.randomUUID(),
      realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
      member: {...SELF, id: crypto.randomUUID()},
    }));
    const key = channelDraftKey('ch-dm-human');
    saveDraft(key, '다음 인사');
    releaseHeld();
    await act(async () => { jest.advanceTimersByTime(5_000); });
    expect(readDrafts()[key]?.body).toBe('다음 인사');
  });

  it('진행 중에는 「취소」가 먹지 않고 확정 단추가 잠긴다', async () => {
    await mountShell({holdLeave: true});
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    const confirm = screen.getByTestId('channel-dm-leave-confirm-button');
    expect(confirm.props.accessibilityState).toMatchObject({busy: true, disabled: true});
    // 진행 낱말은 코어 사전 키다(「나가기…」로 임시 조립하지 않는다).
    expect(within(confirm).getByText(ko(DM_LEAVE_KEYS.busy))).toBeTruthy();
    // 「취소」는 눌려도 소용없다 - 살아 있는 모양으로 두지 않는다: 잠긴 모양(흐림)과 낭독 상태(disabled).
    const cancel = screen.getByTestId('channel-dm-leave-confirm-cancel');
    expect(cancel.props.accessibilityState).toMatchObject({disabled: true});
    expect(StyleSheet.flatten(cancel.props.style)).toMatchObject({opacity: 0.55});
    fireEvent.press(cancel);
    expect(screen.getByTestId('channel-dm-leave-confirm')).toBeTruthy();
    releaseHeld();
    await waitFor(() => expect(screen.queryByTestId(ROW.human)).toBeNull());
  });

  it('진행이 실패로 끝나면 「취소」가 다시 풀려 눌린다 · 쉬는 동안은 잠기지 않는다', async () => {
    await mountShell({holdLeave: true, leaveStatus: 500});
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await arm();
    const cancel = () => screen.getByTestId('channel-dm-leave-confirm-cancel');
    expect(cancel().props.accessibilityState?.disabled ?? false).toBe(false);
    expect(StyleSheet.flatten(cancel().props.style)?.opacity).toBeUndefined();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    expect(cancel().props.accessibilityState).toMatchObject({disabled: true});
    releaseHeld();
    await screen.findByTestId('channel-dm-leave-confirm-error');
    expect(cancel().props.accessibilityState?.disabled ?? false).toBe(false);
    expect(StyleSheet.flatten(cancel().props.style)?.opacity).toBeUndefined();
    fireEvent.press(cancel());
    expect(screen.queryByTestId('channel-dm-leave-confirm')).toBeNull();
  });

  it('경로 없음(404): 문장 없이 시트가 닫히고 정리가 돌며(줄은 서버의 투영이 걷는다), 메뉴는 접히지 않는다(다른 사람 DM 에서도) (D21)', async () => {
    await mountShell({leaveStatus: 404});
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('channel-dm-leave-confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('channel-dm-leave-confirm')).toBeNull());
    expect(screen.queryByTestId('channel-dm-leave-confirm-error')).toBeNull();
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
    expect(leaveCalls()).toHaveLength(1);
    // 404 는 이 워크스페이스의 나가기를 접지 않는다: 다른 사람 DM 의 시트에 「대화 나가기」가 그대로다.
    await openRowSheet(ROW.human2);
    await waitFor(() => expect(sheetKeys('channel-sheet')).toContain('leave-dm'));
  });
});

describe('이음매 — 홈 화면이 투영의 하한을 보임 판정에 넘긴다 (D18)', () => {
  it('이미 나간 대화(하한 3 · 숨김 2 · 최신 2)는 목록에 없다', async () => {
    await mountShell({alreadyLeft: true});
    await waitFor(() => expect(screen.getByTestId(ROW.human2)).toBeTruthy());
    expect(screen.queryByTestId(ROW.human)).toBeNull();
  });
});

interface FakeSubscription {
  __subscribed: (o?: {recovered?: boolean; publications?: unknown[]}) => void;
}
const centrifugeMock = jest.requireMock('centrifuge') as {
  __clients: Array<{getSubscription: (name: string) => FakeSubscription | null}>;
};

function publication(seq: number) {
  return {
    type: 'message.new',
    v: 1,
    ts: 1,
    seq,
    payload: {
      id: `rt-${seq}`,
      channel_id: 'ch-dm-human2',
      seq,
      type: 'text',
      body: `실시간 ${seq}`,
      author_member_id: HUMAN2_ID,
      state: 'sent',
      created_at_ms: 1_700_000_000_000 + seq,
    },
  };
}

describe('대화 화면 — 투영의 하한을 실시간 거름에 넘긴다 (D22 한계 3)', () => {
  it('다시 이어진 대화(하한 3)를 열면, 다시 보내기로 온 하한 아래 글은 그리지 않고 하한 위 글만 그린다', async () => {
    await mountShell({human2Floor: true});
    await waitFor(() => expect(screen.getByTestId(ROW.human2)).toBeTruthy());
    fireEvent.press(screen.getByTestId(ROW.human2));
    await screen.findByTestId('conversation-menu');
    let sub: FakeSubscription | null = null;
    await waitFor(() => {
      const clients = centrifugeMock.__clients;
      sub = clients[clients.length - 1]?.getSubscription(centrifugoChannelName(WS, 'ch-dm-human2')) ?? null;
      expect(sub).not.toBeNull();
    });
    await act(async () => {
      (sub as unknown as FakeSubscription).__subscribed({
        recovered: true,
        publications: [publication(2), publication(4)],
      });
    });
    await screen.findByText('실시간 4');
    expect(screen.queryByText('실시간 2')).toBeNull();
  });
});

describe('대화 ⋮ 시트와 정보 페이지 — 같은 판정·낱말·단계', () => {
  it('⋮ 시트: 맨 아래 따로 선 카드에 「대화 나가기」, 확인 → 성공하면 대화가 걷히고 홈에 영수증 · seenSeq 는 이력이 든 가장 큰 seq', async () => {
    await mountShell({humanMessages: [1, 2, 5]});
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    // 이력의 첫 쪽이 온 뒤(seq 5) — 투영 최신(2)보다 크다.
    await screen.findByText('글 5');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toHaveTextContent(ko(DM_LEAVE_KEYS.action));
    fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    await screen.findByTestId('conversation-menu-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('conversation-menu-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    expect(leaveCalls()[0].body).toEqual({seenSeq: 5});
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.getByTestId('dm-left-receipt')).toHaveTextContent(ko(DM_LEAVE_KEYS.done));
  });

  it('열린 대화에서 나가면: 입력칸에 쓰던 글과 그 방의 못 보낸 글이 대화가 걷힌 뒤에도 다시 적히지 않는다', async () => {
    await mountShell();
    rememberFailedSend(
      WS,
      {
        clientMsgId: 'c-open',
        channelId: 'ch-dm-human',
        authorMemberId: SELF_ID,
        body: '나가기 전에 못 보낸 글',
        createdAtMs: 1,
        sinceSeq: null,
        status: 'failed',
      },
      null,
    );
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    // 다시 연 대화가 못 보낸 글을 실패 행으로 되살린다 — 그 행과 입력칸의 글이 마운트된 채로 정리가 돈다.
    await screen.findByText('나가기 전에 못 보낸 글');
    fireEvent.changeText(screen.getByTestId('composer-input'), '쓰다 만 인사');
    expect(readDrafts()[channelDraftKey('ch-dm-human')]?.body).toBe('쓰다 만 인사');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    await screen.findByTestId('conversation-menu-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('conversation-menu-dm-leave-confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    await act(() => {
      jest.advanceTimersByTime(5_000);
    });
    expect(readDrafts()[channelDraftKey('ch-dm-human')]).toBeUndefined();
    expect(readFailedSends(WS, 'ch-dm-human', SELF_ID)).toHaveLength(0);
  });

  it('⋮ 시트: 요청이 가는 동안 「취소」와 확정이 잠긴 모양이고 진행 낱말이 사전 낱말이다', async () => {
    await mountShell({holdLeave: true});
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    const expectLocked = (head: string) => {
      const cancel = screen.getByTestId(`${head}-cancel`);
      const confirm = screen.getByTestId(`${head}-button`);
      expect(cancel.props.accessibilityState).toMatchObject({disabled: true});
      expect(StyleSheet.flatten(cancel.props.style)).toMatchObject({opacity: 0.55});
      expect(confirm.props.accessibilityState).toMatchObject({busy: true, disabled: true});
      expect(within(confirm).getByText(ko(DM_LEAVE_KEYS.busy))).toBeTruthy();
      fireEvent.press(cancel);
      expect(screen.getByTestId(head)).toBeTruthy();
    };
    // ⋮ 시트
    fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    await screen.findByTestId('conversation-menu-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('conversation-menu-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    expectLocked('conversation-menu-dm-leave-confirm');
    releaseHeld();
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
  });

  it('정보 페이지: 요청이 가는 동안 「취소」와 확정이 잠긴 모양이다', async () => {
    await mountShell({holdLeave: true});
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await screen.findByTestId('conversation-info-page');
    fireEvent.press(screen.getByTestId('conversation-info-more'));
      fireEvent.press(screen.getByTestId('conversation-info-leave-dm'));
    await screen.findByTestId('conversation-info-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('conversation-info-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    const cancel = screen.getByTestId('conversation-info-dm-leave-confirm-cancel');
    expect(cancel.props.accessibilityState).toMatchObject({disabled: true});
    expect(StyleSheet.flatten(cancel.props.style)).toMatchObject({opacity: 0.55});
    expect(within(screen.getByTestId('conversation-info-dm-leave-confirm-button')).getByText(ko(DM_LEAVE_KEYS.busy))).toBeTruthy();
    fireEvent.press(cancel);
    expect(screen.getByTestId('conversation-info-dm-leave-confirm')).toBeTruthy();
    releaseHeld();
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
  });

  it('보내는 중이던 글: 나가기가 성공해 대화가 걷힌 뒤 요청이 늦게 실패해도 못 보낸 글로 다시 적히지 않는다', async () => {
    await mountShell({holdSend: true});
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    fireEvent.changeText(screen.getByTestId('composer-input'), '나가기 전에 보내던 글');
    fireEvent.press(screen.getByTestId('composer-send'));
    await waitFor(() => expect(calls.some(call => call.method === 'POST' && call.url.endsWith('/messages'))).toBe(true));
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    await screen.findByTestId('conversation-menu-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('conversation-menu-dm-leave-confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    // 대화가 걷히며 보내는 중이던 글을 적으려 했다 - 정리 뒤라서 막혔다.
    expect(readFailedSends(WS, 'ch-dm-human', SELF_ID)).toHaveLength(0);
    // 그 요청이 이제 늦게 실패한다 - 그래도 다시 적히지 않는다.
    releaseHeld();
    await act(() => {
      jest.advanceTimersByTime(5_000);
    });
    expect(readFailedSends(WS, 'ch-dm-human', SELF_ID)).toHaveLength(0);
  });

  it('확인 단계가 서면 스크롤이 맨 위로 돌아간다 — 가장 큰 글자에서 제목이 위로 밀려 안 보이지 않게(⋮ 시트 · 정보 페이지 · 행 시트)', async () => {
    await mountShell();
    const scrollTo = ScrollView.prototype.scrollTo as jest.Mock;
    // 행 시트
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    scrollTo.mockClear();
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
    await screen.findByTestId('channel-dm-leave-confirm');
    expect(scrollTo).toHaveBeenCalledWith({y: 0, animated: false});
    pressMenuBackdrop('channel-sheet');
    await waitFor(() => expect(screen.queryByTestId('channel-action-sheet')).toBeNull());
    // ⋮ 시트와 정보 페이지
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    scrollTo.mockClear();
    fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    await screen.findByTestId('conversation-menu-dm-leave-confirm');
    expect(scrollTo).toHaveBeenCalledWith({y: 0, animated: false});
    fireEvent.press(screen.getByTestId('conversation-menu-dm-leave-confirm-cancel'));
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await screen.findByTestId('conversation-info-page');
    scrollTo.mockClear();
    fireEvent.press(screen.getByTestId('conversation-info-more'));
      fireEvent.press(screen.getByTestId('conversation-info-leave-dm'));
    await screen.findByTestId('conversation-info-dm-leave-confirm');
    expect(scrollTo).toHaveBeenCalledWith({y: 0, animated: false});
  });

  it('확정하고 곧바로 뒤로 가도(204 가 화면이 걷힌 뒤에 와도) 정리가 돈다 — 쓰던 글·못 보낸 글이 남지 않는다', async () => {
    await mountShell({holdLeave: true});
    rememberFailedSend(
      WS,
      {
        clientMsgId: 'c-back',
        channelId: 'ch-dm-human',
        authorMemberId: SELF_ID,
        body: '곧바로 뒤로 가기 전 못 보낸 글',
        createdAtMs: 1,
        sinceSeq: null,
        status: 'failed',
      },
      null,
    );
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await screen.findByText('곧바로 뒤로 가기 전 못 보낸 글');
    fireEvent.changeText(screen.getByTestId('composer-input'), '쓰다 만 인사');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    await screen.findByTestId('conversation-menu-dm-leave-confirm');
    await arm();
    fireEvent.press(screen.getByTestId('conversation-menu-dm-leave-confirm-button'));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    // 요청이 떠 있는 채 사람이 뒤로 간다 - 이 훅의 화면이 사라진다.
    fireEvent.press(screen.getAllByTestId('header-back')[0]);
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    releaseHeld();
    await act(() => {
      jest.advanceTimersByTime(5_000);
    });
    expect(readDrafts()[channelDraftKey('ch-dm-human')]).toBeUndefined();
    expect(readFailedSends(WS, 'ch-dm-human', SELF_ID)).toHaveLength(0);
    await waitFor(() => expect(screen.queryByTestId(ROW.human)).toBeNull());
  });

  it('⋮ 시트: 에이전트 DM 에는 없다', async () => {
    await mountShell();
    fireEvent.press(screen.getByTestId(ROW.agent));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      // 같은 투영이 싣는 닫기가 서면 판정은 준비된 것이다.
      expect(menuRow('conversation-menu-close-dm', 'conversation-menu')).toBeTruthy();
    });
    expect(screen.queryByTestId('conversation-menu-leave-dm')).toBeNull();
  });

  it('정보 페이지: 「대화 나가기」 → 같은 확인 단계 → 성공하면 대화와 페이지가 걷힌다', async () => {
    await mountShell();
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await screen.findByTestId('conversation-info-page');
    fireEvent.press(screen.getByTestId('conversation-info-more'));
    expect(screen.getByTestId('conversation-info-leave-dm')).toHaveTextContent(ko(DM_LEAVE_KEYS.action));
    fireEvent.press(screen.getByTestId('conversation-info-leave-dm'));
    await screen.findByTestId('conversation-info-dm-leave-confirm');
    expect(screen.getByTestId('conversation-info-dm-leave-confirm-headline')).toHaveTextContent(
      ko(DM_LEAVE_KEYS.confirmTitle, {name: '박서연'}),
    );
    await arm();
    fireEvent.press(screen.getByTestId('conversation-info-dm-leave-confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(leaveCalls()).toHaveLength(1);
    expect(screen.getByTestId('dm-left-receipt')).toBeTruthy();
  });
});

// =============================================================================
// 웹과 같은 말·같은 처리 (ADR-0177 증보 2026-11-14 D17·D21, #5876) — 세 자리(행 시트 · ⋮ 시트 · 정보 페이지) 모두.
// =============================================================================

type LeaveSite = 'row' | 'menu' | 'info';
const SITES: LeaveSite[] = ['row', 'menu', 'info'];
const STEP_HEAD: Record<LeaveSite, string> = {
  row: 'channel-dm-leave-confirm',
  menu: 'conversation-menu-dm-leave-confirm',
  info: 'conversation-info-dm-leave-confirm',
};

/** 그 자리에서 「대화 나가기」를 눌러 확인 단계가 서기까지(예약 목록 응답은 기다리지 않는다). */
async function openLeaveStep(site: LeaveSite): Promise<string> {
  if (site === 'row') {
    await openRowSheet(ROW.human);
    await waitFor(() => expect(menuRow('channel-sheet-leave-dm', 'channel-sheet')).toBeTruthy());
    fireEvent.press(menuRow('channel-sheet-leave-dm', 'channel-sheet'));
  } else {
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    await waitFor(async () => {
      await openConversationMenu();
      expect(menuRow('conversation-menu-leave-dm', 'conversation-menu')).toBeTruthy();
    });
    if (site === 'menu') {
      fireEvent.press(menuRow('conversation-menu-leave-dm', 'conversation-menu'));
    } else {
      fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
      await screen.findByTestId('conversation-info-page');
      fireEvent.press(screen.getByTestId('conversation-info-more'));
      fireEvent.press(screen.getByTestId('conversation-info-leave-dm'));
    }
  }
  await screen.findByTestId(STEP_HEAD[site]);
  return STEP_HEAD[site];
}

/** 단계의 설명 줄들(화면에 서는 차례 그대로). */
function detailLines(head: string): string[] {
  const children = screen.getByTestId(`${head}-detail`).props.children as unknown;
  return String(Array.isArray(children) ? children.join('') : children).split('\n');
}

const confirmState = (head: string) => screen.getByTestId(`${head}-button`).props.accessibilityState as {disabled?: boolean} | undefined;

describe('확인 단계의 문장 차례 — 웹과 같다 (#5876)', () => {
  it.each(SITES)('%s: 본문 · 되살림 · 예약 N개 · 마지막에 「되돌릴 수 없어요」', async site => {
    await mountShell({scheduled: true});
    const head = await openLeaveStep(site);
    await waitFor(() => expect(detailLines(head)[2]).toBe(ko(DM_LEAVE_KEYS.confirmScheduled, {count: 2})));
    expect(detailLines(head)).toEqual([
      ko(DM_LEAVE_KEYS.confirmBody, {name: '박서연'}),
      ko(DM_LEAVE_KEYS.confirmRevive),
      ko(DM_LEAVE_KEYS.confirmScheduled, {count: 2}),
      ko(DM_LEAVE_KEYS.confirmFinal),
    ]);
  });
});

describe('예약 목록을 아직 모를 때 — 「확인 중…」 (#5876)', () => {
  it.each(SITES)('%s: 단계가 바로 서고 확정이 잠긴 채 「확인 중…」, 알게 되면 같은 자리의 문장만 바뀐다(줄 수 그대로)', async site => {
    await mountShell({scheduled: true, holdScheduled: true});
    const head = await openLeaveStep(site);
    const checking = detailLines(head);
    expect(checking).toEqual([
      ko(DM_LEAVE_KEYS.confirmBody, {name: '박서연'}),
      ko(DM_LEAVE_KEYS.confirmRevive),
      ko(DM_LEAVE_KEYS.checking),
      ko(DM_LEAVE_KEYS.confirmFinal),
    ]);
    expect(confirmState(head)).toMatchObject({disabled: true});
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    expect(leaveCalls()).toHaveLength(0);

    releaseHeld();
    await waitFor(() => expect(detailLines(head)[2]).toBe(ko(DM_LEAVE_KEYS.confirmScheduled, {count: 2})));
    // 같은 줄 수 - 시트 높이·단추 자리가 줄 수로는 움직이지 않는다.
    expect(detailLines(head)).toHaveLength(checking.length);
    expect(confirmState(head)?.disabled ?? false).toBe(false);
    // 풀린 단추도 알게 된 순간부터 500ms 는 눌림을 받지 않는다(손가락 밑에서 풀릴 수 있다).
    fireEvent.press(screen.getByTestId(`${head}-button`));
    expect(leaveCalls()).toHaveLength(0);
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
  });

  it('예약이 없다고 알게 되어도 그 자리는 한 줄을 지킨다(줄 수 그대로)', async () => {
    await mountShell({holdScheduled: true});
    const head = await openLeaveStep('row');
    expect(detailLines(head)).toHaveLength(4);
    releaseHeld();
    await waitFor(() => expect(detailLines(head)[2]).toBe(' '));
    expect(detailLines(head)).toHaveLength(4);
    expect(confirmState(head)?.disabled ?? false).toBe(false);
  });

  it('목록을 못 읽으면(404 아닌 오류) 모름을 0 으로 읽지 않는다: 까닭을 말하고 확정은 잠근 채, 「취소」는 먹는다', async () => {
    await mountShell({scheduledStatus: 500});
    const head = await openLeaveStep('row');
    await waitFor(() => expect(detailLines(head)[2]).toBe(ko(DM_LEAVE_KEYS.scheduledFailed)));
    // 사전 키다(웹과 같은 키 · 마침표 포함) - 옛 고정 문장(마침표 없음)이 아니다.
    expect(ko(DM_LEAVE_KEYS.scheduledFailed)).toBe('예약 목록을 불러오지 못했어요.');
    expect(confirmState(head)).toMatchObject({disabled: true});
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    expect(leaveCalls()).toHaveLength(0);
    fireEvent.press(screen.getByTestId(`${head}-cancel`));
    expect(screen.queryByTestId(head)).toBeNull();
  });

  it('목록이 404(이 서버에 예약이 없다)면 0 개로 알고 확정이 풀린다', async () => {
    await mountShell({scheduledStatus: 404});
    const head = await openLeaveStep('row');
    await waitFor(() => expect(detailLines(head)[2]).toBe(' '));
    expect(confirmState(head)?.disabled ?? false).toBe(false);
  });
});

describe('가장 큰 접근성 글자의 예약 자리 — 후보 가운데 가장 큰 높이를 미리 잡는다 (#5903)', () => {
  it.each(SITES)('%s: 숨은 후보 사본이 낭독에서 빠지고, 잰 가장 큰 높이가 설명 글의 최소 높이가 된다', async site => {
    await mountShell({scheduled: true, holdScheduled: true});
    const head = await openLeaveStep(site);
    const copies = [0, 1, 2].map(index => screen.getByTestId(`${head}-detail-reserve-${index}`, {includeHiddenElements: true}));
    for (const copy of copies) {
      expect(copy.props.accessibilityElementsHidden).toBe(true);
      expect(copy.props.importantForAccessibility).toBe('no-hide-descendants');
    }
    // 첫 그림: 잰 값이 없으면 최소 높이도 없다(글 그대로).
    expect(StyleSheet.flatten(screen.getByTestId(`${head}-detail`).props.style).minHeight).toBeUndefined();
    // 화면이 후보를 꺾어 본 높이(기기에서는 가장 큰 글자에서 한 후보가 한 줄 더 길다)를 흉내 낸다.
    [100, 164, 100].forEach((height, index) => {
      act(() => {
        copies[index].props.onLayout({nativeEvent: {layout: {x: 0, y: 0, width: 300, height}}});
      });
    });
    expect(StyleSheet.flatten(screen.getByTestId(`${head}-detail`).props.style).minHeight).toBe(164);
  });
});

describe('나갈 수 없는 대화 — 409·405 (#5876)', () => {
  it.each(SITES)('%s: 409 dm_leave_unavailable 는 「이 대화에서는 나갈 수 없어요.」 + 확정 잠금, 요청은 한 번뿐이고 「취소」만 남는다', async site => {
    await mountShell({leaveStatus: 409, leaveCode: 'dm_leave_unavailable'});
    const head = await openLeaveStep(site);
    await waitFor(() => expect(confirmState(head)?.disabled ?? false).toBe(false));
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    expect(await screen.findByTestId(`${head}-error`)).toHaveTextContent(ko(DM_LEAVE_KEYS.unavailable));
    expect(screen.queryByText(ko(DM_LEAVE_KEYS.failed))).toBeNull();
    expect(confirmState(head)).toMatchObject({disabled: true});
    fireEvent.press(screen.getByTestId(`${head}-button`));
    await act(() => {
      jest.advanceTimersByTime(DM_LEAVE_CONFIRM_ARM_MS);
    });
    expect(leaveCalls()).toHaveLength(1);
    // 「취소」는 먹고 단계가 걷힌다.
    expect(screen.getByTestId(`${head}-cancel`).props.accessibilityState?.disabled ?? false).toBe(false);
    fireEvent.press(screen.getByTestId(`${head}-cancel`));
    expect(screen.queryByTestId(head)).toBeNull();
  });

  it.each(SITES)('%s: 405 도 같다 - 이 워크스페이스의 메뉴는 접히지만 서 있는 단계와 그 문장은 그대로다', async site => {
    await mountShell({leaveStatus: 405});
    const head = await openLeaveStep(site);
    await waitFor(() => expect(confirmState(head)?.disabled ?? false).toBe(false));
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    expect(await screen.findByTestId(`${head}-error`)).toHaveTextContent(ko(DM_LEAVE_KEYS.unavailable));
    expect(screen.getByTestId(head)).toBeTruthy();
    expect(confirmState(head)).toMatchObject({disabled: true});
    fireEvent.press(screen.getByTestId(`${head}-cancel`));
    expect(screen.queryByTestId(head)).toBeNull();
    // 접힌 메뉴: 다시 열어도 「대화 나가기」가 없다.
    if (site === 'row') {
      await waitFor(() => {
        longPress(ROW.human);
        expect(sheetKeys('channel-sheet')).not.toContain('leave-dm');
      });
    } else if (site === 'menu') {
      expect(screen.queryByTestId('conversation-menu-leave-dm')).toBeNull();
    } else {
      expect(screen.queryByTestId('conversation-info-leave-dm')).toBeNull();
    }
  });

  it('망·서버 오류(500)는 지금처럼 「나가지 못했어요」 + 살아 있는 확정이다(잠그지 않는다)', async () => {
    await mountShell({leaveStatus: 500});
    const head = await openLeaveStep('menu');
    await waitFor(() => expect(confirmState(head)?.disabled ?? false).toBe(false));
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    expect(await screen.findByTestId(`${head}-error`)).toHaveTextContent(ko(DM_LEAVE_KEYS.failed));
    expect(confirmState(head)?.disabled ?? false).toBe(false);
  });
});

describe('진행 중에는 시트가 몸짓으로 닫히지 않는다 (#5876)', () => {
  const DISMISS: Record<LeaveSite, string[]> = {
    row: ['channel-sheet-backdrop'],
    menu: ['conversation-menu-backdrop'],
    info: ['conversation-info-more-backdrop', 'conversation-info-back'],
  };

  it.each(SITES)('%s: 요청이 가는 동안 닫는 몸짓은 아무 일도 하지 않고, 끝나면 평소처럼 걷힌다', async site => {
    await mountShell({holdLeave: true});
    const head = await openLeaveStep(site);
    await waitFor(() => expect(confirmState(head)?.disabled ?? false).toBe(false));
    await arm();
    fireEvent.press(screen.getByTestId(`${head}-button`));
    await waitFor(() => expect(leaveCalls()).toHaveLength(1));
    // 닫는 자리는 잠김으로 읽히고, 확정의 낭독 이름은 보이는 진행 낱말이다(#5903).
    for (const closer of DISMISS[site]) {
      expect(screen.getByTestId(closer, {includeHiddenElements: true}).props.accessibilityState).toMatchObject({disabled: true});
    }
    expect(screen.getByTestId(`${head}-button`).props.accessibilityLabel).toBe(ko(DM_LEAVE_KEYS.busy));
    if (site === 'info') {
      // 가장자리 밀기 잠금(#5903 M3): 빼면 이 몸짓이 층을 가져간다. 잠금은 enabled 값으로만 지키므로 값이 아니라 몸짓으로 잰다.
      const touch = finger(pane('conversation-info-pane'));
      touch.down(6, 400);
      expect(touch.move(6 + ACTIVATE_PX + 40, 400)).toBe(false);
      expect(touch.granted).toBe(false);
    }
    for (const gesture of DISMISS[site]) {
      fireEvent.press(screen.getByTestId(gesture, {includeHiddenElements: true}));
      await act(() => {
        jest.advanceTimersByTime(600);
      });
      expect(screen.getByTestId(head)).toBeTruthy();
    }
    if (site === 'info') {
      // VoiceOver 두 손가락 문지르기(escape)도 같다.
      fireEvent(screen.getByTestId('conversation-info-page'), 'accessibilityEscape');
      expect(screen.getByTestId(head)).toBeTruthy();
    }
    releaseHeld();
    if (site === 'row') await waitFor(() => expect(screen.queryByTestId(ROW.human)).toBeNull());
    else await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId(head)).toBeNull();
  });

  it.each(SITES)('%s: 쉬는 동안(요청 전)은 닫는 몸짓이 먹는다 - 잠금은 진행 중에만 걸린다', async site => {
    await mountShell({holdLeave: true});
    const head = await openLeaveStep(site);
    const closer = screen.getByTestId(DISMISS[site][0]);
    expect(closer.props.accessibilityState?.disabled ?? false).toBe(false);
    expect(screen.getByTestId(`${head}-button`).props.accessibilityLabel).toBe(ko(DM_LEAVE_KEYS.confirm));
    if (site === 'info') {
      const touch = finger(pane('conversation-info-pane'));
      touch.down(6, 400);
      expect(touch.move(6 + ACTIVATE_PX + 40, 400)).toBe(true);
    }
    fireEvent.press(screen.getByTestId(DISMISS[site][0]));
    await waitFor(() => expect(screen.queryByTestId(head)).toBeNull());
    expect(leaveCalls()).toHaveLength(0);
  });
});

describe('개인 채널 이음매 — 열린 대화가 그 방의 옮겨 온 프레임을 듣는다 (D17, #5876)', () => {
  it('대화를 열면 로그인한 멤버의 개인 채널(user:read-state#<나>)을 구독한다', async () => {
    await mountShell();
    fireEvent.press(screen.getByTestId(ROW.human));
    await screen.findByTestId('conversation-menu');
    const centrifuge = jest.requireMock('centrifuge') as {__clients: Array<{subs: Map<string, unknown>}>};
    await waitFor(() => {
      const names = centrifuge.__clients.flatMap(client => [...client.subs.keys()]);
      expect(names).toContain(`user:read-state#${SELF_ID.toUpperCase()}`);
    });
  });
});

// 보내기 줄은 세션에 하나라(#6805) 시험 사이에 거둔다: 앞 시험이 남긴 글이 다음 시험의 요청 수에 섞이지 않게.
afterEach(() => stopSendLine());
