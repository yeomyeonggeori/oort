import type {Member, Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClientProvider, QueryClient} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {Dimensions, Keyboard, StyleSheet, Text, View} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {space} from '../src/design/tokens';
import {ActivityRailSlot} from '../src/features/agents/ActivityRail';
import {railSlotHeight} from '../src/features/agents/railClock';
import {markAgentWorking, resetAgentWorking} from '../src/features/agents/workingSignal';
import {AiConnectCard} from '../src/features/aiConnect/AiConnectCard';
import {
  attachmentSurfaceKey,
  clearSurface,
  setPickerIssue,
} from '../src/features/attachments/draftStore';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {CONV} from '../src/features/conversation/convDesign';
import {JUMP_LATEST_GAP} from '../src/features/conversation/JumpPill';
import {Timeline} from '../src/features/conversation/Timeline';
import {
  conversationTailHeight,
  typingSlotHeight,
} from '../src/features/conversation/TypingBar';
import {markTyping, resetTyping} from '../src/features/conversation/typingSignals';
import {SessionProvider} from '../src/session/useSession';
import {DockGapSurface} from '../measure/dockGap';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {
  installAppClock,
  SHELL_WAIT_TEST_TIMEOUT_MS,
} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// 「마지막 행 아래 → 알약 위」 (#4264 — 입력 중 마지막 메시지와 입력 알약 사이 간격이
// 과도하게 벌어지지 않도록 유지한다, Buzz 대조 약 20pt).
//
// ## 무엇을 재고, 무엇을 못 재는가
//
// 제스트에는 레이아웃이 없다. 여기서 재는 것은 **화면이 실제로 세우는 렌더 트리에서 읽은 스타일의 합**이다 —
// `ConversationScreen` 을 셸째로 마운트해서(`conversationRenders.test.tsx` 와 같은 방식) 목록 꼬리, 목록 판,
// 도크 판, 「작성 중」 줄, 컴포저 루트의 **실제 스타일 값**을 읽는다. 상수 하나를 다시 단정하는 시험이 아니다:
// 어느 한 조각이든(어느 파일에서든) 바뀌면 합이 바뀐다. 시뮬레이터가 재는 진짜 레이아웃(`measure/dockGap.tsx` 가
// `measureInWindow` 로 읽는 값)과 같은 합이어야 하고, 그 대조는 PR 본문의 표에 있다.
//
// ## 이 간격이 틀렸던 이유 — 안전 영역이 아니었다
//
// 이슈의 추정은 「키보드가 올라왔는데 홈 인디케이터 여백(34)이 목록 아래에 남아 있다」였다. 아니다:
// 올라간 동안 패널은 `insets.bottom - bottomInset` 만큼만 (= `KEYBOARD_GAP` 4) 지고, 목록은 판 안에서 도크
// 바로 위에 선다(`conversationLayout.test.tsx` 「올라온 키보드와 컴포저 사이의 틈…」이 그 쪽을 잰다). 틀린 것은
// 세 조각의 **합**이었다 — 목록 꼬리 8 + 「작성 중」 줄의 예약 20(줄 16 + 아래 4) + 컴포저 위 여백 8 = 36.
// 각자 다른 때 다른 이유로 정해졌고 합은 아무도 안 정했다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const KIM_AGENT = 'cccccccc-1111-4111-8111-cccccccccccc';
const GENERAL = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BASE = 'https://api.example.com';
const BASE_MS = 1_700_000_000_000;

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '박서연',
  handle: 'seoyeon',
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

/** 「작성 중」 줄에 서는 사람들(가상 인물, #5645). 짧은 이름 하나와 한 줄을 넘치는 긴 이름 둘. */
const SHORT_TYPIST = {id: 'dddddddd-1111-4111-8111-dddddddddddd', name: '오민재'};
const LONG_TYPIST_A = {
  id: 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee',
  name: '한지후 플랫폼엔지니어링 리드 겸 인프라 운영 총괄',
};
const LONG_TYPIST_B = {
  id: 'ffffffff-1111-4111-8111-ffffffffffff',
  name: '윤서아 프로덕트디자인 리드 겸 서비스기획 총괄',
};

const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '박서연', handle: 'seoyeon'}),
  rosterMember({
    id: KIM_AGENT,
    kind: 'agent',
    displayName: '김인턴',
    handle: 'kim-intern',
    channelCount: 1,
    channelIds: [GENERAL],
  }),
  ...[SHORT_TYPIST, LONG_TYPIST_A, LONG_TYPIST_B].map((typist, index) =>
    rosterMember({
      id: typist.id,
      displayName: typist.name,
      handle: `typist-${index}`,
      channelCount: 1,
      channelIds: [GENERAL],
    }),
  ),
];

/** 에이전트(김인턴)가 없는 대화 — 사람만 있는 방. 레일 칸이 없고 간격은 20 그대로여야 한다. */
const ROOM = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const CHANNELS = [
  {id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {id: ROOM, workspaceId: WS, kind: 'public', name: 'design', muted: false},
];

function restMessage(seq: number) {
  return {
    id: `msg-${seq}`,
    channelId: GENERAL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: KIM_AGENT,
    type: 'text',
    body: `${seq}번째 메시지`,
    state: 'sent',
    createdAtMs: BASE_MS + seq * 1000,
  };
}

const HISTORY = Array.from({length: 6}, (_, i) => restMessage(i + 1));

/** 스레드·활동 줄 시험이 쓰는 진짜 디렉터리(이름 조회가 비어 있으면 줄이 이름을 못 그린다). */
const DIRECTORY = makeDirectory(
  ROSTER.map(entry => ({...entry}) as unknown as RosterMember),
);
const ONE_REPLY = restMessage(1) as unknown as Message;

/** 이 이슈 **이전** 스레드 패널의 간격(꼬리 기본 8 + 컴포저 위 8). 이 이슈는 그것을 바꾸지 않는다. */
const THREAD_LIST_PILL_GAP = 16;

/** 이 이슈 **이전** AI 카드 위의 공기: 목록 꼬리 8 + 카드 `wrap` 의 위 4. 줄이 꼬리를 대신 지므로 이 합은 그대로다. */
const AI_CARD_AIR_ABOVE = 12;

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function installFetch(): jest.Mock {
  const mock = jest.fn(async (url: string) => {
    if (url.includes('/reactions')) return jsonResponse(200, {});
    if (url.includes('/messages')) return jsonResponse(200, {messages: HISTORY});
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {channels: CHANNELS});
    }
    if (url.includes('/roster')) return jsonResponse(200, {members: ROSTER});
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (url.includes('/work-sessions')) return jsonResponse(200, {workSessions: []});
    if (url.includes('/work-hosts')) return jsonResponse(200, {workHosts: []});
    if (url.includes('/profile')) {
      return jsonResponse(403, {error: {message: 'agent owner required'}});
    }
    if (url.includes('/allowed-models')) {
      return jsonResponse(200, {allowedAgentModels: []});
    }
    if (url.includes('/inbox') || url.includes('/approvals')) {
      return jsonResponse(200, {mentions: [], approvals: [], items: []});
    }
    throw new Error(`unrouted request: ${url}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

const centrifugeMock = jest.requireMock('centrifuge') as {__reset: () => void};
const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

let queryClient: QueryClient | null = null;

/**
 * Mount the signed-in tree and open #general, settled.
 *
 * `insetBottom` 은 홈 인디케이터가 있는 기기(34)를 흉내 낸다. 제스트의 안전 영역은 기본 0 이라, 0 에서만 재면
 * 「목록 아래에 안전 영역을 다시 더한」 결함은 더한 값이 0 이어서 못 잡는다(이슈의 첫 추정이 바로 그것이었다).
 */
async function openConversation(insetBottom = 0, channelId = GENERAL) {
  const safeArea = require('react-native-safe-area-context');
  jest.spyOn(safeArea, 'useSafeAreaInsets').mockReturnValue({
    top: insetBottom > 0 ? 47 : 20,
    left: 0,
    right: 0,
    bottom: insetBottom,
  });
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
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  fireEvent.press(screen.getByTestId(`sidebar-row-channel:${channelId}`));
  await waitFor(() => expect(screen.getByTestId('timeline-list')).toBeTruthy());
  await waitFor(() =>
    expect(screen.getAllByTestId('message-row').length).toBeGreaterThan(0),
  );
  await act(async () => {
    await jest.advanceTimersByTimeAsync(25);
  });
}

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  installAppClock();
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  centrifugeMock.__reset();
  sessionPort.applyLogin(LOGIN_BODY);
  installFetch();
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  resetTyping();
  resetAgentWorking();
  Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** 제스트의 기본 창(글자 배율 2 — RN 프리셋의 목). 배율을 바꾼 시험은 끝나면 이것으로 되돌린다. */
const BASE_WINDOW = Dimensions.get('window');
/** 가장 큰 값 3.571 은 iOS 「더 큰 텍스트」 최대(AX5)에서 RN 이 주는 배율이다(`RCTAccessibilityManager` 의 표). */
const AX5_FONT_SCALE = 3.571;

/** 글자 크기 배율을 바꾼다(설정 앱의 「더 큰 텍스트」). 화면은 `useWindowDimensions` 로 읽는다. */
function setFontScale(fontScale: number): void {
  const window = {...BASE_WINDOW, fontScale};
  Dimensions.set({window, screen: window});
}


// ---- 렌더 트리에서 읽는 것 ----------------------------------------------------

type Flat = Record<string, unknown>;

const flat = (style: unknown): Flat => (StyleSheet.flatten(style as never) ?? {}) as Flat;
const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
const styleOf = (id: string, hidden = false): Flat =>
  flat(screen.getByTestId(id, {includeHiddenElements: hidden}).props.style);

/** 노드가 흐름에서 위에·아래에 먹는 세로(여백 + 안쪽 여백 + 테두리). */
const above = (s: Flat) => num(s.marginTop) + num(s.paddingTop) + num(s.borderTopWidth);
const below = (s: Flat) => num(s.marginBottom) + num(s.paddingBottom) + num(s.borderBottomWidth);

/** 쓰는 말풍선은 도크에 들어가지 않는다. */
function typingDockFlowHeight(): number {
  const dock = screen.getByTestId('composer-dock');
  const inDock = dock.findAll(
    (node: TestNode) => node.props?.testID === 'composer-typing',
  );
  if (inDock.length === 0) return 0;
  const s = flat(inDock[0].props.style);
  if (s.position === 'absolute') return 0;
  const own = Math.max(
    num(s.height),
    num(s.minHeight),
    num(s.paddingTop) + num(s.paddingBottom),
  );
  return num(s.marginTop) + own + num(s.marginBottom);
}

type TestNode = ReturnType<typeof screen.getByTestId>;

/** 호스트 자식만 — 합성 컴포넌트(`TypingBar`·`Composer`)는 건너 들어간다. */
function hostChildren(node: TestNode): TestNode[] {
  const out: TestNode[] = [];
  for (const child of node.children) {
    if (typeof child === 'string') continue;
    if (typeof child.type === 'string') out.push(child);
    else out.push(...hostChildren(child));
  }
  return out;
}

/**
 * 도크가 흐름에 세우는 줄들. 대화 안 검색(#5364)이 컴포저 묶음을 숨기려고 한 겹 감싸므로(`conversation-composer-stack`) 그 안으로 들어가 센다.
 * 감싼 틀은 **높이를 더하지 않는다** — 쉬는 상태에서 스타일이 없어서(`display: 'none'` 은 검색이 열린 동안만이다) 패딩·마진이 못 붙는다. 그 사실도 여기서 단정한다.
 */
function dockRows(): TestNode[] {
  const children = hostChildren(screen.getByTestId('composer-dock'));
  const stack = children.find(node => node.props.testID === 'conversation-composer-stack');
  if (stack === undefined) return children;
  expect(stack.props.style).toBeUndefined();
  return [...hostChildren(stack), ...children.filter(node => node !== stack)];
}

/** 마지막 행 아래(= 목록 꼬리 위 끝)에서 알약 위 끝까지, 흐름에서 먹는 조각들. */
function gapPieces() {
  const pieces = {
    /** 목록 꼬리 — 마지막 행 바로 아래의 이음매. */
    tail: num(styleOf('timeline-tail').height),
    /** 목록 판(`ConversationLayout`)이 꼬리 아래에 더하는 것. 없어야 한다. */
    listAfter: below(styleOf('conversation-list')),
    /** 도크 판이 자기 위에 더하는 것. 없어야 한다. */
    dockBefore: above(styleOf('composer-dock')),
    /** 입력창 레일 칸(#4620) — 에이전트가 있는 대화에서만 예약된 칸. 사람만 있는 대화에는 없다(0). */
    rail: screen.queryByTestId('composer-rail', {includeHiddenElements: true}) === null ? 0 : num(styleOf('composer-rail', true).height),
    /** 「작성 중」 줄이 도크 흐름에서 먹는 높이 — 목록 칸 아래 끝 절대 배치로 빠졌으므로 0(#6149). */
    typing: typingDockFlowHeight(),
    /** 컴포저가 자기 위에 늘 비워 두는 여백. */
    composerTop: above(styleOf('composer-root')),
    /** 알약이 자기 위에 더하는 것. 없어야 한다. */
    pillBefore: above(styleOf('composer-pill')),
  };
  return {...pieces, sum: Object.values(pieces).reduce((a, b) => a + b, 0)};
}

/** 목록 바닥(= conversation-list 아래 끝)에서 입력 알약 위 끝까지의 거리(꼬리 제외). */
function listBottomToPill(g: ReturnType<typeof gapPieces>): number {
  return g.listAfter + g.dockBefore + g.rail + g.typing + g.composerTop + g.pillBefore;
}

/** 「아래로」 단추의 아래 끝이 목록 칸 바닥에서 떨어진 거리. 음수면 바닥 아래, 도크의 빈칸 안이다. */
function jumpFromListBottom(): number {
  const dock = styleOf('jump-latest-dock');
  return num(dock.bottom);
}
/** 「아래로」 단추의 아래 끝에서 입력 알약의 위 끝까지, 화면이 세운 조각들의 합. */
const jumpToPill = () => jumpFromListBottom() + listBottomToPill(gapPieces());

/** 손으로 바닥에서 올려 읽는 자리로 굴린다(`!atBottom`). */
function scrollAway(): void {
  const list = screen.getByTestId('timeline-list');
  fireEvent(list, 'layout', {nativeEvent: {layout: {width: 390, height: 600}}});
  fireEvent(list, 'contentSizeChange', 390, 2000);
  const nativeEvent = {contentOffset: {x: 0, y: 800}, contentSize: {width: 390, height: 2000}, layoutMeasurement: {width: 390, height: 600}};
  fireEvent(list, 'scrollBeginDrag', {nativeEvent});
  fireEvent.scroll(list, {nativeEvent});
}

type Emitter = {emit: (event: string, payload: unknown) => void};
const emitter = (): Emitter => (Keyboard as unknown as {_emitter: Emitter})._emitter;
const keyboardFrame = (height: number) => ({
  endCoordinates: {height, screenX: 0, screenY: 0, width: 390},
  duration: 250,
  easing: 'keyboard',
});

describe('마지막 행 아래 → 알약 위 — 대화 화면 (#4264 · #6149)', () => {
  it.each([0, 34])('사람만 있는 대화: 글자 배율 1 의 쉬는 상태에서 CONV.listPillGap(20pt)이고, 목록이 알약 위 8pt 까지 그려진다 (빈 띠 높이 0, 하단 인셋 %i)', async inset => {
    setFontScale(1);
    await openConversation(inset, ROOM);
    const g = gapPieces();
    // 사람만 있는 대화다: 목록 꼬리 12 + 컴포저 위 여백 8 = 20pt 그대로.
    expect(g.rail).toBe(0);
    expect(g.sum).toBe(CONV.listPillGap);
    expect(g.tail).toBe(CONV.conversationTail);
    expect(g.tail).toBe(12);
    expect(g.typing).toBe(0);
    expect(g.composerTop).toBe(CONV.composerTopAir);
    expect(g.listAfter).toBe(0);
    expect(g.dockBefore).toBe(0);
    expect(g.pillBefore).toBe(0);
    // 아무도 치지 않을 때 목록 바닥 → 알약 위 8pt(빈 띠 높이 0).
    expect(listBottomToPill(g)).toBe(8);
    expect(screen.queryByTestId('composer-typing', {includeHiddenElements: true})).toBeNull();
  });

  it.each([0, 34])('에이전트가 있는 대화도 빈 16pt 자리를 남기지 않아 마지막 행 → 알약 간격 20pt 다 (#8126, 하단 인셋 %i)', async inset => {
    setFontScale(1);
    await openConversation(inset, GENERAL);
    const g = gapPieces();
    expect(screen.queryByTestId('composer-rail', {includeHiddenElements: true})).toBeNull();
    expect(g.rail).toBe(0);
    expect(g.sum).toBe(20);
    expect(g.sum).toBe(CONV.listPillGap);
    expect(g.tail).toBe(CONV.conversationTail);
    expect(g.typing).toBe(0);
    expect(g.composerTop).toBe(CONV.composerTopAir);
  });

  it('에이전트 대화에서도 쉬는 상태의 도크 흐름은 컴포저뿐이다 — 빈 레일 칸도 「작성 중」도 없다 (#8126)', async () => {
    await openConversation(0, GENERAL);
    const inFlow = dockRows().filter(
      node => flat(node.props.style).position !== 'absolute',
    );
    expect(inFlow.map(node => node.props.testID)).toEqual(['composer-root']);
  });

  it('답장 줄이나 첨부가 알약 안에 올라와도 목록 꼬리 + 컴포저 위 여백은 20pt 그대로다 (#8126)', () => {
    setFontScale(1);
    const target = {workspaceId: WS, channelId: GENERAL};
    const key = attachmentSurfaceKey(target);
    setPickerIssue(key, 'camera-permission-denied');
    try {
      render(
        <ConversationLayout
          list={
            <Timeline
              messages={[ONE_REPLY]}
              directory={DIRECTORY}
              status="ready"
              myMemberId={SELF_ID}
              nowMs={BASE_MS + 5000}
              tailGap={conversationTailHeight(1)}
            />
          }
          composer={
            <Composer
              channelLabel="일반"
              recipient="place"
              directory={DIRECTORY}
              draftKey="gap-reply-attach"
              attachmentTarget={target}
              replyTarget={{
                messageId: ONE_REPLY.id,
                authorMemberId: ONE_REPLY.authorMemberId,
                rootId: ONE_REPLY.id,
                mine: false,
                excerpt: {kind: 'text', text: ONE_REPLY.body ?? ''},
              }}
              onCancelReply={() => {}}
              onSend={() => {}}
            />
          }
        />,
      );
      expect(screen.getByTestId('reply-draft-card')).toBeTruthy();
      expect(screen.getByTestId('attachment-tray')).toBeTruthy();
      const g = gapPieces();
      expect(g.rail).toBe(0);
      expect(g.tail).toBe(12);
      expect(g.composerTop).toBe(8);
      expect(g.sum).toBe(20);
    } finally {
      clearSurface(key);
    }
  });

  it.each([0, 34])('키보드가 올라와도 내려가도 같은 값이다 — 조각들이 키보드를 모른다 (열림·닫힘 같은 간격, 하단 인셋 %i)', async inset => {
    setFontScale(1);
    await openConversation(inset);
    const closed = gapPieces();
    expect(closed.sum).toBe(CONV.listPillGap + closed.rail);
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336));
    });
    act(() => {
      emitter().emit('keyboardDidShow', keyboardFrame(336));
    });
    // 리프트는 네이티브 판 통째의 변환이다. 어느 조각도 키보드 때문에 다시 계산되지 않는다.
    expect(gapPieces()).toEqual(closed);
    act(() => {
      emitter().emit('keyboardWillHide', keyboardFrame(0));
    });
    act(() => {
      emitter().emit('keyboardDidHide', keyboardFrame(0));
    });
    expect(gapPieces()).toEqual(closed);
  });

  it.each([
    [0, 1],
    [34, 1],
    [34, AX5_FONT_SCALE],
  ] as const)(
    '코치마크는 마지막 행의 아래 가장자리 위에 선다 — 어느 배율에서나 목록 꼬리와 코치 아래 여백이 같다 (H-1a · #6506, 하단 인셋 %i · 배율 %p)',
    async (inset, scale) => {
      setFontScale(scale);
      await openConversation(inset);
      const tail = num(styleOf('timeline-tail').height);
      const coachAir = num(styleOf('long-press-hint').paddingBottom);
      expect(tail).toBeCloseTo(conversationTailHeight(scale), 10);
      if (scale === 1) expect(tail).toBe(12);
      expect(tail - coachAir).toBeCloseTo(0, 10);
    },
  );

  it('도크의 쉬는 상태에서 흐름 안의 줄은 컴포저뿐이다(에이전트 대화는 레일 칸 + 컴포저) — 빈 띠가 없다 (#6149)', async () => {
    await openConversation(0, ROOM);
    const children = dockRows();
    const inFlow = children.filter(node => flat(node.props.style).position !== 'absolute');
    expect(inFlow.map(node => node.props.testID)).toEqual(['composer-root']);
    const floating = children.filter(node => flat(node.props.style).position === 'absolute');
    expect(floating.length).toBeGreaterThan(0);
  });

  it('올려 읽을 때는 왼쪽 아래에만 두 칸이 보이고, 바닥에서는 목록으로 돌아온다', async () => {
    setFontScale(1);
    await openConversation(0, ROOM);
    const list = screen.getByTestId('timeline-list');
    scrollAway();
    // 사람 둘이 친다.
    act(() => {
      resetTyping();
      const now = Date.now();
      [LONG_TYPIST_A, SHORT_TYPIST].forEach((typist, index) =>
        markTyping({
          type: 'ephemeral.typing',
          v: 1,
          ts: now + index,
          payload: {
            workspace_id: WS,
            channel_id: ROOM,
            member_id: typist.id,
            expires_at: now + 6_000,
          },
        }),
      );
    });
    // 둘이 써도 알약은 하나다. 말풍선을 사람 수만큼 띄우면 읽던 글과 겹친다.
    expect(screen.getAllByTestId('typing-mini')).toHaveLength(1);
    expect(screen.queryByTestId('composer-typing')).toBeNull();
    expect(typingDockFlowHeight()).toBe(0);
    fireEvent.scroll(list, {
      nativeEvent: {
        contentOffset: {x: 0, y: 1400},
        contentSize: {width: 390, height: 2000},
        layoutMeasurement: {width: 390, height: 600},
      },
    });
    expect(screen.queryByTestId('composer-typing-glass', {includeHiddenElements: true})).toBeNull();
    expect(screen.queryByTestId('typing-mini')).toBeNull();
    expect(screen.getAllByTestId('composer-typing')).toHaveLength(2);
  });

  it('레일 칸은 비어 있으면 아무것도 그리지 않고(빈 16pt 없음), 줄이 설 때만 흐름 안의 고정 높이 상자다 (#8126)', () => {
    const empty = render(<ActivityRailSlot rail={null} live directory={DIRECTORY} />);
    expect(screen.queryByTestId('composer-rail')).toBeNull();
    empty.unmount();
    render(
      <ActivityRailSlot
        rail={{
          lead: {
            key: KIM_AGENT,
            memberId: KIM_AGENT,
            name: {name: '김인턴'},
            state: 'working',
            phase: 'approval',
            word: '승인 대기',
            active: false,
            needsHuman: true,
          },
          agents: [
            {
              key: KIM_AGENT,
              memberId: KIM_AGENT,
              name: {name: '김인턴'},
              state: 'working',
              phase: 'approval',
              word: '승인 대기',
              active: false,
              needsHuman: true,
            },
          ],
          extra: 0,
          leadLabel: '김인턴',
          text: '김인턴 · 승인 대기',
          label: '김인턴 · 승인 대기',
          active: false,
          needsHuman: true,
        }}
        live
        directory={DIRECTORY}
      />,
    );
    const style = styleOf('composer-rail');
    expect(num(style.height)).toBe(railSlotHeight(Dimensions.get('window').fontScale));
    expect(style.position).not.toBe('absolute');
    expect(above(style)).toBe(0);
    expect(below(style)).toBe(0);
  });
});

type TypingState = {typists: readonly {id: string; name: string}[]};
describe('「아래로」 단추는 쓰는 사람 수와 관계없이 입력 알약에서 12다 (#8126)', () => {
  let release: () => void;
  // 자리만 잰다. 미끄러지는 길은 아래의 마지막 시험이 잰다.
  beforeEach(async () => { release = await pinReduceMotion(true); });
  afterEach(() => release());

  const typing = (channelId: string, typists: TypingState['typists'], forMs = 6_000) => act(() => {
    const now = Date.now();
    typists.forEach((typist, index) => markTyping({
      type: 'ephemeral.typing', v: 1, ts: now + index,
      payload: {workspace_id: WS, channel_id: channelId, member_id: typist.id, expires_at: now + forMs},
    }));
  });
  // 일하는 동안에는 대화의 맨 아래 줄이 말한다(#8126). 입력창 위 줄이 서는 때는 사람을 기다릴 때다.
  const waiting = () => act(() => markAgentWorking({
    channelId: GENERAL, memberId: KIM_AGENT, state: 'awaiting_approval', source: 'run', runId: 'run-1', headlines: [], lastActivityAtMs: Date.now(), startedAtMs: Date.now() - 60_000,
  } as never));

  it.each([
    [ROOM, 1], [ROOM, 1.6], [ROOM, AX5_FONT_SCALE], [GENERAL, 0.823], [GENERAL, 1], [GENERAL, 1.3], [GENERAL, AX5_FONT_SCALE],
  ] as const)('쉬는 동안 12다 (대화 %s · 배율 %p)', async (channelId, scale) => {
    setFontScale(scale);
    await openConversation(34, channelId);
    scrollAway();
    expect(jumpToPill()).toBeCloseTo(JUMP_LATEST_GAP, 10);
    expect(JUMP_LATEST_GAP).toBe(12);
  });

  it.each([[ROOM, 1], [GENERAL, 1], [GENERAL, AX5_FONT_SCALE]] as const)('누가 쓰고 멈춰도 단추는 움직이지 않는다 (대화 %s · 배율 %p)', async (channelId, scale) => {
    setFontScale(scale);
    await openConversation(0, channelId);
    scrollAway();
    typing(channelId, [LONG_TYPIST_A, SHORT_TYPIST], 3_000);
    expect(screen.getByTestId('typing-mini')).toBeTruthy();
    expect(jumpFromListBottom()).toBe(space.xs);
    await act(async () => { await jest.advanceTimersByTimeAsync(3_500); });
    await act(async () => { await jest.advanceTimersByTimeAsync(1_500); });
    expect(screen.queryByTestId('composer-typing', {includeHiddenElements: true})).toBeNull();
    expect(jumpToPill()).toBeCloseTo(12, 10);
  });

  it('내가 쓰는 것은 줄이 서지 않으므로 비키지 않는다', async () => {
    setFontScale(1);
    await openConversation(0, ROOM);
    scrollAway();
    typing(ROOM, [{id: SELF_ID, name: '박서연'}]);
    expect(jumpToPill()).toBe(12);
  });

  it.each([1, AX5_FONT_SCALE])('입력창 위 줄이 서면 그 줄 위로 비켜 겹치지 않는다. 사람의 점은 왼쪽이다 (배율 %p)', async scale => {
    setFontScale(scale);
    await openConversation(0, GENERAL);
    scrollAway();
    const slot = railSlotHeight(scale);
    waiting();
    await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
    // 줄이 정말 섰다. 서지 않았으면 아래의 값은 쉴 때와 구별되지 않는다.
    expect(screen.getByTestId('composer-working')).toBeTruthy();
    expect(jumpFromListBottom()).toBe(space.xs);
    expect(jumpToPill()).toBeCloseTo(12 + slot, 10);
    typing(GENERAL, [SHORT_TYPIST]);
    expect(screen.getByTestId('typing-mini')).toBeTruthy();
    expect(jumpFromListBottom()).toBe(space.xs);
  });

  it('도크의 빈칸 위 단추를 도크가 가로채지 않는다: 위를 덮는 틀은 모두 누름을 통과시키고 빈 레일 칸은 없다 (#8126)', async () => {
    setFontScale(1);
    await openConversation(0, GENERAL);
    scrollAway();
    expect(jumpFromListBottom()).toBe(space.xs);
    expect(screen.queryByTestId('composer-rail', {includeHiddenElements: true})).toBeNull();
    for (const id of ['composer-dock', 'conversation-composer-stack']) {
      expect([id, screen.getByTestId(id, {includeHiddenElements: true}).props.pointerEvents]).toEqual([id, 'box-none']);
    }
  });

  it.each([0.823, 1, 1.18, 1.3, 1.6, AX5_FONT_SCALE])('배율 %p에서 점도 한 줄 높이를 지키고 꼬리는 12다', async scale => {
    setFontScale(scale);
    await openConversation(0, GENERAL);
    const before = gapPieces();
    typing(GENERAL, [SHORT_TYPIST]);
    expect(styleOf('typing-bubble', true).height).toBe(typingSlotHeight(scale));
    expect(typingSlotHeight(scale)).toBeCloseTo(23 * scale + 16);
    expect(gapPieces()).toEqual(before);
    expect(conversationTailHeight(scale)).toBe(12);
  });
});

describe('측정 장면 빈칸(`DockGapSurface`) — 사람 대화 20pt · 사진 마지막 행 · 「최신으로」 동시 · 영어 (#6506)', () => {
  function mockSafeAreaZero() {
    const safeArea = require('react-native-safe-area-context');
    jest.spyOn(safeArea, 'useSafeAreaInsets').mockReturnValue({
      top: 47,
      left: 0,
      right: 0,
      bottom: 34,
    });
  }

  function renderDockGap(which: string) {
    mockSafeAreaZero();
    queryClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 0}},
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider member={SELF}>
          <DockGapSurface which={which} />
        </SessionProvider>
      </QueryClientProvider>,
    );
  }

  it('`human`: 사람만 있는 대화는 레일 칸이 없고 배율 1에서 마지막 행 → 알약 간격 20pt다', () => {
    setFontScale(1);
    renderDockGap('human');
    expect(screen.queryByTestId('composer-rail', {includeHiddenElements: true})).toBeNull();
    const tail = num(styleOf('timeline-tail').height);
    const composerTop = above(styleOf('composer-root'));
    expect(tail).toBe(12);
    expect(composerTop).toBe(8);
    expect(tail + composerTop).toBe(20);
  });

  it('`human+photo+typing`: 마지막 행이 사진이고 큰 글자(AX5)에서도 간격 20 · 맨 아래 글줄과 겹침 0이다', () => {
    setFontScale(AX5_FONT_SCALE);
    renderDockGap('human+photo+typing');
    expect(screen.queryByTestId('composer-rail', {includeHiddenElements: true})).toBeNull();
    expect(screen.queryByTestId('composer-typing-glass', {includeHiddenElements: true})).toBeNull();
    const tail = num(styleOf('timeline-tail').height);
    expect(tail).toBe(12);
    expect(tail + above(styleOf('composer-root'))).toBe(20);
    // FlatList의 첫 열 칸 밖은 Jest가 그리지 않는다. 사진 뒤에 오는 항목을 확인한다.
    const data = screen.getByTestId('timeline-list').props.data;
    expect(data.at(-2).message.attachments).toHaveLength(1);
    expect(data.at(-1).kind).toBe('typing');
  });

  it('`scrolled+jump+typing-two`: 둘이 써도 유리 알약 하나와 아래로 단추가 함께 선다', () => {
    setFontScale(1);
    renderDockGap('scrolled+jump+typing-two');
    expect(screen.getAllByTestId('typing-mini')).toHaveLength(1);
    expect(screen.queryByTestId('composer-typing')).toBeNull();
    expect(screen.getByTestId('jump-latest')).toBeTruthy();
    expect(jumpFromListBottom()).toBe(space.xs);
  });

  it('`en+human+scrolled+jump+typing-many`: 영어 장면의 「작성 중」 줄과 「최신으로」 알약에 한글이 0글자다', async () => {
    setFontScale(1);
    renderDockGap('en+human+scrolled+jump+typing-many');
    await act(async () => {});
    const typingLabel = String(screen.getByLabelText(/typing$/).props.accessibilityLabel);
    const jumpLabel = String(screen.getByTestId('jump-latest').props.accessibilityLabel);
    expect(typingLabel).toBe('Alex and 2 others are typing');
    expect(typingLabel.match(/\p{Script=Hangul}/gu) ?? []).toHaveLength(0);
    expect(jumpLabel.match(/\p{Script=Hangul}/gu) ?? []).toHaveLength(0);
  });
});

describe('마지막 행 아래 → 알약 위 — 목록 꼬리가 사라진 만큼 위 여백을 지는 줄 (#4264 · #6560)', () => {
  it('AI 카드는 배율 1에서 12를 지키고, 큰 글자에서는 음수 걸침 없이 늘어난 목록 꼬리(최대 21.6)를 따른다', () => {
    const client = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: Infinity}},
    });
    try {
      // 1) 배율 1: 목록 꼬리 12 + 카드 위 여백 0 = 12 (`AI_CARD_AIR_ABOVE`).
      setFontScale(1);
      const view = render(
        <QueryClientProvider client={client}>
          <AiConnectCard line={null} offline={false} onClose={() => {}} />
        </QueryClientProvider>,
      );
      const wrap1x = styleOf('ai-connect-card-wrap');
      expect(num(wrap1x.paddingTop)).toBe(0);
      expect(num(wrap1x.marginTop)).toBeGreaterThanOrEqual(0);
      expect(num(wrap1x.paddingTop) + conversationTailHeight(1)).toBe(AI_CARD_AIR_ABOVE);

      // 2) 큰 글자(1.3 · 1.6 · AX5): 목록 꼬리가 모든 배율에서 12pt 이므로 카드 위 여백 0 + 꼬리 12 = 12pt 를 지킨다.
      for (const scale of [1.3, 1.6, AX5_FONT_SCALE] as const) {
        setFontScale(scale);
        view.rerender(
          <QueryClientProvider client={client}>
            <AiConnectCard line={null} offline={false} onClose={() => {}} />
          </QueryClientProvider>,
        );
        const wrapLarge = styleOf('ai-connect-card-wrap');
        expect(num(wrapLarge.paddingTop)).toBe(0);
        expect(num(wrapLarge.marginTop)).toBeGreaterThanOrEqual(0);
        expect(num(wrapLarge.paddingTop) + conversationTailHeight(scale)).toBe(
          AI_CARD_AIR_ABOVE,
        );
      }

      // 제품 소스도 고정 상수 `CONV.conversationTail` 대신 `conversationTailHeight`를 쓴다.
      const cardSource = fs
        .readFileSync(path.resolve(__dirname, '../src/features/aiConnect/AiConnectCard.tsx'), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(?<!:)\/\/.*$/gm, '');
      expect(cardSource).not.toMatch(/\bCONV\.conversationTail\b/);
      expect(cardSource).toMatch(/\bconversationTailHeight\(/);
    } finally {
      client.clear();
    }
  });
});

describe('측정 하네스의 대화 꼬리 높이와 사진 측정 준비물 (#6560)', () => {
  const MEASURE_DIR = path.resolve(__dirname, '../measure');

  it('측정 하네스(`measure/`)가 대화 꼬리 고정 값(`CONV.conversationTail` · 숫자 리터럴 `tailGap`)을 직접 쓰는 자리가 0이다', () => {
    const files = fs
      .readdirSync(MEASURE_DIR)
      .filter(name => /\.(ts|tsx)$/.test(name))
      .sort();
    const fixedConstUses: string[] = [];
    const literalTailGaps: string[] = [];
    const tailGapFiles: string[] = [];
    const missingFnFiles: string[] = [];

    for (const name of files) {
      const stripped = fs
        .readFileSync(path.join(MEASURE_DIR, name), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(?<!:)\/\/.*$/gm, '');
      if (/\bCONV\.conversationTail\b/.test(stripped)) {
        fixedConstUses.push(name);
      }
      if (/\btailGap=\{\s*\d/.test(stripped)) {
        literalTailGaps.push(name);
      }
      if (/\btailGap=\{/.test(stripped)) {
        tailGapFiles.push(name);
        if (!/\bconversationTailHeight\(/.test(stripped)) {
          missingFnFiles.push(name);
        }
      }
    }

    expect(fixedConstUses).toEqual([]);
    expect(literalTailGaps).toEqual([]);
    expect(missingFnFiles).toEqual([]);
    expect(tailGapFiles).toEqual([
      'bubbleFlow.tsx',
      'conversationSearch.tsx',
      'dockGap.tsx',
      'editLive.tsx',
      'jumpLatest.tsx',
      'jumpSeek.tsx',
      'olderHold.tsx',
      'shareAttachment.tsx',
      'steady.tsx',
      'surfaces.tsx',
      'tapDismiss.tsx',
    ]);
  });

  it('사진 장면의 측정 준비물(`measure/photo-stub.mjs`)이 트리에 있고 하네스 주석 · 문서가 실제 파일 이름을 가리킨다', () => {
    const stubPath = path.join(MEASURE_DIR, 'photo-stub.mjs');
    expect(fs.existsSync(stubPath)).toBe(true);
    const stubSource = fs.readFileSync(stubPath, 'utf8');
    for (const id of ['photo-solo', 'photo-a', 'photo-b', 'photo-c', 'photo-tall', 'photo-wide', 'photo-narrow']) {
      expect(stubSource).toContain(`'${id}'`);
    }

    const dockGapDoc = fs.readFileSync(path.join(MEASURE_DIR, 'dockGap.tsx'), 'utf8');
    const bubbleConvDoc = fs.readFileSync(path.join(MEASURE_DIR, 'bubbleConv.tsx'), 'utf8');
    const photoViewerDoc = fs.readFileSync(path.join(MEASURE_DIR, 'photoViewer.tsx'), 'utf8');
    const steadyDoc = fs.readFileSync(path.join(MEASURE_DIR, 'steady.tsx'), 'utf8');
    const designDoc = fs.readFileSync(
      path.resolve(__dirname, '../../../docs/design-system/typing-line.md'),
      'utf8',
    );

    expect(dockGapDoc).toContain('measure/photo-stub.mjs');
    expect(bubbleConvDoc).toContain('measure/photo-stub.mjs');
    expect(photoViewerDoc).toContain('measure/photo-stub.mjs');
    expect(steadyDoc).toContain('measure/photo-stub.mjs');
    expect(designDoc).toContain('clients/mobile/measure/photo-stub.mjs');
  });
});

describe('중단 영수증·개인 호출 알림(`stopOutcome`)은 도크에서 레일과 숨을 지킨다 (#6149)', () => {
  it('stopOutcome 은 위 여백 space.xs 를 지며 음수 걸침에 기대지 않는다', () => {
    const source = fs
      .readFileSync(path.resolve(__dirname, '../src/screens/ConversationScreen.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(?<!:)\/\/.*$/gm, '');
    const block = /\n {2}stopOutcome:\s*\{([\s\S]*?)\n {2}\},/.exec(source);
    expect(block).not.toBeNull();
    expect(block?.[1]).toMatch(/paddingTop:\s*space\.xs\b/);
  });
});

describe('마지막 행이 알약에 가려지지 않는다 (#4264)', () => {
  it('목록과 도크는 한 열의 형제다 — 도크가 목록 위로 올라타지 않는다', () => {
    render(
      <ConversationLayout
        list={<Text testID="list-slot">목록</Text>}
        composer={<View testID="composer-slot" />}
      />,
    );
    const list = styleOf('conversation-list');
    const dock = styleOf('composer-dock');
    // 목록이 남는 높이를 먹고(`flex: 1`), 도크는 흐름 안에 자기 높이로 선다. 도크가 절대 배치이거나
    // 음수 위 여백으로 목록 쪽으로 끌려 올라가면(꼬리 0 + 겹침) 마지막 행이 가려질 수 있다.
    expect(list.flex).toBe(1);
    expect(dock.position).toBeUndefined();
    expect(num(dock.marginTop)).toBeGreaterThanOrEqual(0);
    expect(num(list.marginBottom) + num(list.paddingBottom)).toBe(0);
  });

  it('스레드 패널의 간격은 이 이슈가 건드리지 않는다 — 꼬리 기본 8 + 컴포저 위 8 = 16', () => {
    // 스레드는 도크에 「작성 중」 줄이 없다. 공유 기본값(꼬리 8, 컴포저 위 8)을 대화 화면만 위해 줄이면
    // 스레드는 0 이 되어 알약이 마지막 답에 붙는다 — 그래서 대화 화면만 `tailGap` 으로 따로 받는다.
    // `ThreadPanel` 이 세우는 구성 그대로: `Timeline`(꼬리 기본) + `View` 안의 `Composer`.
    render(
      <ConversationLayout
        list={
          <Timeline
            messages={[ONE_REPLY]}
            directory={DIRECTORY}
            status="ready"
            myMemberId={SELF_ID}
            nowMs={BASE_MS + 5000}
          />
        }
        composer={
          <View>
            <Composer
              channelLabel="스레드"
              recipient="place"
              directory={DIRECTORY}
              draftKey="thread-gap"
              onSend={() => {}}
            />
          </View>
        }
      />,
    );
    const tail = num(styleOf('timeline-tail').height);
    const composerTop = above(styleOf('composer-root'));
    expect(tail).toBe(space.sm);
    expect(composerTop).toBe(CONV.composerTopAir);
    expect(tail + composerTop).toBe(THREAD_LIST_PILL_GAP);
  });
});
