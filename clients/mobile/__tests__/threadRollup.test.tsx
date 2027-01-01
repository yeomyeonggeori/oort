import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo} from 'react-native';

import {ThreadPanel} from '../src/features/conversation/ThreadPanel';
import {Timeline} from '../src/features/conversation/Timeline';
import type {UseTimelineResult} from '../src/features/conversation/useTimeline';

// =============================================================================
// 「답글 N개」는 **목록의 장치**다 (goal RN-U2).
//
// 채널 목록에서는 스레드 존재를 알리기 위해 답글 개수를 보여 주지만,
// 이미 스레드 패널을 열어 둔 상태에서는 답글 개수 표시가 중복·산만하므로 그리지 않는다.
//
// 맞는 지적이고, 이유는 그 줄이 무엇을 위한 것인지에 있다. 롤업은 채널을 훑는 사람에게
// **"여기 스레드가 있다"** 를 알린다 — 그것이 없으면 답글이 달렸다는 사실이 목록
// 어디에도 남지 않는다. 이미 그 스레드를 열어 둔 사람에게 같은 문장은 자기가 서 있는
// 곳의 이름을 다시 읽어 주는 것이고, 답글을 달 때마다 숫자가 오르는 것은 산만하다.
//
// 그래서 이 파일은 **같은 컴포넌트가 표면에 따라 다르게 말한다**를 양쪽으로 못 박는다.
// 한쪽만 검사하면 고치는 김에 반대쪽까지 지워도 아무도 모른다 — 그리고 채널에서
// 지워지면 스레드로 들어가는 유일한 시각적 단서가 사라진다.
//
// 조건은 **핸들러 유무가 아니다.** 패널은 이미 `onOpenThread` 를 주지 않았고, 그래서
// 롤업이 버튼 대신 글로 그려지고 있었을 뿐 여전히 그려졌다. 그리는 조건이 `rollup`
// 하나였기 때문이다. 끊은 것은 그 조건이다.
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const ROOT_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BASE_MS = 1_700_000_000_000;

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws',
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
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '한지후', handle: 'jihu'}),
  member({id: OTHER, displayName: '김인턴', handle: 'intern-kim'}),
]);

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    channelId: 'ch',
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: '배포는 금요일에 합니다.',
    state: 'sent',
    createdAtMs: BASE_MS,
    ...over,
  };
}

const ROOT = message({id: ROOT_ID, seq: 10});
const REPLY = message({
  id: 'reply-1',
  seq: 11,
  rootId: ROOT_ID,
  authorMemberId: SELF,
  body: '금요일 좋습니다.',
  createdAtMs: BASE_MS + 60_000,
});

/** 서버가 이미 롤업을 실어 준 루트 — 목록에서 오는 그 객체. */
const SERVED_ROOT = message({
  id: ROOT_ID,
  seq: 10,
  thread: {reply_count: 3, last_reply_seq: 13, last_reply_at: BASE_MS + 60_000},
});

function actions(openThread?: jest.Mock) {
  return {
    myMemberId: SELF,
    onToggleReaction: jest.fn().mockResolvedValue(undefined),
    onEdit: jest.fn().mockResolvedValue(undefined),
    onDelete: jest.fn().mockResolvedValue(undefined),
    onOpenThread: openThread,
  };
}

afterEach(cleanup);

// -----------------------------------------------------------------------------

describe('채널 목록에서는 그대로 남는다', () => {
  it('루트에 「답글 N개」가 붙는다 — 스레드가 있다는 유일한 단서다', () => {
    render(
      <Timeline
        messages={[ROOT, REPLY]}
        directory={DIRECTORY}
        status="ready"
        myMemberId={SELF}
        nowMs={BASE_MS + 120_000}
        actions={actions(jest.fn())}
      />,
    );
    expect(screen.getByTestId('thread-rollup')).toBeTruthy();
    expect(screen.getByText(/답글 1개/)).toBeTruthy();
  });

  it('서버가 실어 준 롤업도 그대로 그린다', () => {
    render(
      <Timeline
        messages={[SERVED_ROOT]}
        directory={DIRECTORY}
        status="ready"
        myMemberId={SELF}
        nowMs={BASE_MS + 120_000}
        actions={actions(jest.fn())}
      />,
    );
    expect(screen.getByText(/답글 3개/)).toBeTruthy();
  });
});

describe('스레드 안에서는 그리지 않는다', () => {
  it('showRollup={false} 면 루트 행에 「답글 N개」가 없다', () => {
    render(
      <Timeline
        messages={[ROOT, REPLY]}
        directory={DIRECTORY}
        status="ready"
        myMemberId={SELF}
        nowMs={BASE_MS + 120_000}
        actions={actions(undefined)}
        markReplies={false}
        showRollup={false}
      />,
    );
    expect(screen.queryByTestId('thread-rollup')).toBeNull();
    expect(screen.queryByText(/답글 \d+개/)).toBeNull();
  });

  it('서버가 롤업을 실어 준 루트여도 그리지 않는다', () => {
    // 이것이 핵심 경계다. 화면이 내려받은 객체에 `thread` 가 붙어 있으면 행은
    // 아무 지시 없이도 그것을 그린다 — 끄는 쪽이 `null` 을 **명시**해야 한다.
    render(
      <Timeline
        messages={[SERVED_ROOT]}
        directory={DIRECTORY}
        status="ready"
        myMemberId={SELF}
        nowMs={BASE_MS + 120_000}
        actions={actions(undefined)}
        markReplies={false}
        showRollup={false}
      />,
    );
    expect(screen.queryByTestId('thread-rollup')).toBeNull();
  });

  it('↳ 표식과 한 단계 규칙은 건드리지 않는다', () => {
    // 롤업을 끄는 것이 "이게 답글이다"를 말하는 다른 장치까지 끄면 안 된다.
    // 채널에서는 표식이 그대로 붙는다.
    render(
      <Timeline
        messages={[ROOT, REPLY]}
        directory={DIRECTORY}
        status="ready"
        myMemberId={SELF}
        nowMs={BASE_MS + 120_000}
        actions={actions(jest.fn())}
        showRollup={false}
      />,
    );
    expect(screen.getAllByTestId('reply-marker')).toHaveLength(1);
    expect(screen.getByText('↳ 김인턴 님 스레드에 답글')).toBeTruthy();
  });
});

// -----------------------------------------------------------------------------

/** `ThreadPanel` 이 쓰는 만큼의 `useTimeline`. */
function panelTimeline(messages: Message[]): UseTimelineResult {
  return {
    state: {messages, oldestSeq: ROOT.seq, newestSeq: 30},
    status: 'ready',
    resume: {lastRecovered: null, lastBackfillCount: 0, resubscribeCount: 0},
    recoveryMarkers: [],
    pending: [],
    send: async () => {},
    resend: async () => {}, discard: () => null,
    toggleReaction: async () => {},
    editBody: async () => {},
    removeMessage: async () => {},
    loadReplies: async () => {},
    sendReply: async () => {},
    repliesPending: () => [],
    loadOlder: async () => {},
    reload: () => {},
    loadingOlder: false,
    reachedStart: true,
    reactions: {},
  } as unknown as UseTimelineResult;
}

async function renderPanel(messages: Message[], over: Partial<React.ComponentProps<typeof ThreadPanel>> = {}) {
  render(
    <ThreadPanel
      root={SERVED_ROOT}
      timeline={panelTimeline(messages)}
      directory={DIRECTORY}
      myMemberId={SELF}
      nowMs={BASE_MS + 120_000}
      onClose={() => {}}
      {...over}
    />,
  );
  // `loadReplies` 가 풀리고 status 가 'ready' 가 되는 프레임.
  await act(async () => {
    await Promise.resolve();
  });
}

describe('스레드 화면에서 개수는 원글과 답글 사이 한 줄에만 있다 (#8126)', () => {
  it('루트 행의 롤업도, 헤더 부제의 개수도 없다', async () => {
    // 부제는 롤업과 **같은 결함이고 더 눈에 띄는 쪽**이었다: 답글을 하나 달 때마다
    // 화면 맨 위의 숫자가 올랐다. 스레드 헤더에 올라가던 「답글 1개」가 글자 그대로
    // 이 부제다.
    await renderPanel([SERVED_ROOT, REPLY]);
    expect(screen.queryByTestId('thread-rollup')).toBeNull();
    expect(within(screen.getByTestId('thread-header-overlay')).queryByText(/답글 \d+개/)).toBeNull();
    // 원글과 답글을 가르는 줄이 한 번 말한다(owner 확정 시안).
    expect(screen.getAllByText(/답글 \d+개/)).toHaveLength(1);
    expect(screen.getByTestId('thread-lead-count')).toHaveTextContent('답글 1개');
  });

  it('답글이 없으면 숫자 없이 「답글」이다', async () => {
    await renderPanel([SERVED_ROOT]);
    expect(screen.getByTestId('thread-lead-count')).toHaveTextContent('답글');
  });

  it.each([
    ['답글이 없으면 입력칸에 초점이 간다', [SERVED_ROOT], false, 1],
    ['답글이 있으면 읽는 자리로 연다', [SERVED_ROOT, REPLY], false, 0],
    ['화면 낭독 중이면 원글부터 읽게 둔다', [SERVED_ROOT], true, 0],
  ])('%s (#8126)', async (_name, messages, listening, focused) => {
    const {default: native} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {focus: jest.Mock}};
    (AccessibilityInfo.isScreenReaderEnabled as jest.Mock).mockResolvedValue(listening);
    native.focus.mockClear();
    await renderPanel(messages);
    await act(async () => {});
    expect(native.focus).toHaveBeenCalledTimes(focused);
    (AccessibilityInfo.isScreenReaderEnabled as jest.Mock).mockResolvedValue(false);
  });

  it('화면 제목은 그대로 「스레드」다 — 여기가 어디인지는 계속 말한다', async () => {
    await renderPanel([SERVED_ROOT, REPLY]);
    expect(screen.getByTestId('thread-title').props.children).toBe('스레드');
  });

  it.each([
    ['윤서 님과의 대화', '윤서 님과의 대화, 코메토 함께'],
    ['#배송', '#배송, 에이전트 1'],
  ])('에이전트가 있는 곳(%s)에서도 제목의 낭독은 「스레드」이고, 에이전트는 장소가 말한다', async (place, spoken) => {
    await renderPanel([SERVED_ROOT, REPLY], {place, agents: {agents: [DIRECTORY.members[1]!], spoken}});
    const title = screen.getByTestId('thread-title');
    expect(title.props.accessibilityLabel ?? title.props.children).toBe('스레드');
    expect(screen.getByTestId('conversation-title-place').props).toMatchObject({children: place, accessibilityLabel: spoken});
    expect(within(screen.getByTestId('thread-header-overlay')).getByTestId('dm-agent-count', {includeHiddenElements: true})).toHaveTextContent('1');
  });

  it('답글이 없는 스레드에는 안내 문장이 없다 — 입력창의 자리 표시 「답글 쓰기」만 남는다 (#4690)', async () => {
    await renderPanel([SERVED_ROOT]);
    // 입력창 위의 「첫 답글을 남겨 이 대화를 이어가세요.」와 그 자리의 이름표가 둘 다 없다.
    expect(screen.queryByTestId('thread-empty')).toBeNull();
    expect(screen.queryByText(/첫 답글을 남겨/)).toBeNull();
    // 초대는 입력창 하나가 말한다. 이 단정이 서 있으므로 위의 「없다」가 패널이 안 그려져서 맞는 헛단정이 아니다.
    expect(screen.getByPlaceholderText('답글 쓰기')).toBeTruthy();
  });
});
