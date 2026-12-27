import type {Message, RosterMember} from '@momo/core/lib/api';
import type {MemoryDigest} from '@momo/core/features/memory/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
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
import {FlatList, StyleSheet} from 'react-native';

import {ThreadPanel} from '../src/features/conversation/ThreadPanel';
import type {UseTimelineResult} from '../src/features/conversation/useTimeline';

// =============================================================================
// #3166 — 스레드의 「안 읽은 동안」 카드.
//
// 스레드에는 자기 안읽음 경계가 없다. 그래서 채널이 방문에서 얼린 경계(`sinceSeq`)
// 뒤에 온 **남의** 답글이 있을 때만 카드가 서고, 요청에는 threadRootId 가 실린다.
// 근거가 이 스레드 안 답글이면 판이 스스로 내려앉고, 밖이면 채널이 받아 간다.
// =============================================================================

const mockList = jest.fn();
jest.mock('@momo/core/features/memory/api', () => ({
  listMemoryDigests: (...args: unknown[]) => mockList(...args),
  getMemorySettings: async () => ({
    workspace: {enabled: true, paused: false, resetEpoch: 0},
    channels: [],
    me: {paused: false},
  }),
  getRunMemoryReceipt: async () => {
    throw new Error('not used');
  },
  patchMyMemorySettings: async () => ({paused: false}),
  // 답 밑의 제안 카드(#3171)가 부르는 자리. 이 파일은 제안을 시험하지 않으므로 빈 목록.
  listMemoryProposals: async () => [],
  acceptMemoryProposal: async () => {
    throw new Error('not used');
  },
  rejectMemoryProposal: async () => {
    throw new Error('not used');
  },
}));

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const ROOT_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const CH = 'cccccccc-1111-4111-8111-cccccccccccc';
const BASE_MS = 1_700_000_000_000;

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws', kind: 'human', status: 'active', displayName: '이름', handle: 'h',
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
  } as RosterMember;
}
const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '한지후', handle: 'jihu'}),
  member({id: OTHER, displayName: '김인턴', handle: 'intern-kim'}),
]);

function message(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `msg-${seq}`, channelId: CH, seq, hlcTs: seq, hlcCount: 0, authorMemberId: OTHER,
    type: 'text', body: `${seq}번째`, state: 'sent', createdAtMs: BASE_MS + seq * 1000, ...over,
  };
}

const ROOT = message(10, {id: ROOT_ID});
const REPLIES = Array.from({length: 5}, (_, i) =>
  message(20 + i, {id: `reply-${20 + i}`, rootId: ROOT_ID}),
);

function digest(evidenceId: string): MemoryDigest {
  return {
    id: 'd-1', channelId: CH, threadRootId: ROOT_ID, level: 'window', fromSeq: 20, toSeq: 24,
    body: '- 롤백 절차를 정리했어요.', sourceCount: 5, createdAtMs: BASE_MS,
    evidence: [{messageId: evidenceId, channelId: CH, seq: 22}],
  };
}

function renderThread(replies: Message[], memory?: React.ComponentProps<typeof ThreadPanel>['memory']) {
  const timeline = {
    state: {messages: [ROOT, ...replies], oldestSeq: 10, newestSeq: 99},
    status: 'ready', resume: {lastRecovered: null, lastBackfillCount: 0, resubscribeCount: 0},
    recoveryMarkers: [], pending: [], send: async () => {}, resend: async () => {}, discard: () => null,
    toggleReaction: async () => {}, editBody: async () => {}, removeMessage: async () => {},
    loadReplies: async () => {}, sendReply: async () => {}, repliesPending: () => [],
    loadOlder: async () => {}, reload: () => {}, loadingOlder: false, reachedStart: true,
    reactions: {}, pins: new Map(), pinsStatus: 'ready', reloadPins: () => {}, togglePin: async () => {},
  } as unknown as UseTimelineResult;
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  return render(
    <QueryClientProvider client={client}>
      <ThreadPanel
        root={ROOT}
        workspaceId="ws-1"
        channelId={CH}
        timeline={timeline}
        directory={DIRECTORY}
        myMemberId={SELF}
        nowMs={BASE_MS + 120_000}
        onClose={() => {}}
        memory={memory}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => mockList.mockReset());
afterEach(cleanup);

describe('스레드 요약 카드', () => {
  it('경계 뒤 남의 답글이 문턱만큼 쌓였을 때만 서고 threadRootId 를 싣는다', async () => {
    mockList.mockResolvedValue({digests: [digest('reply-22')], afterSeq: 15, summarizedThroughSeq: 24});
    renderThread(REPLIES, {sinceSeq: 15, headSeq: 24, onOpenEvidenceOutside: jest.fn()});
    await waitFor(() => expect(screen.getByTestId('missed-digest-ready')).toBeTruthy());
    expect(mockList).toHaveBeenCalledWith('ws-1', CH, expect.objectContaining({sinceSeq: 15, threadRootId: ROOT_ID}));
  });

  it('내가 쓴 답글은 안 읽은 것이 아니다', async () => {
    const mine = REPLIES.map(r => ({...r, authorMemberId: SELF}));
    renderThread(mine, {sinceSeq: 15, headSeq: 24, onOpenEvidenceOutside: jest.fn()});
    await act(async () => {});
    expect(mockList).not.toHaveBeenCalled();
    expect(screen.queryByTestId('missed-digest-card')).toBeNull();
  });

  it('경계보다 앞선 답글뿐이면 카드가 없다', async () => {
    renderThread(REPLIES, {sinceSeq: 30, headSeq: 30, onOpenEvidenceOutside: jest.fn()});
    await act(async () => {});
    expect(mockList).not.toHaveBeenCalled();
  });

  it.each([0, 5])('S1 #4789 High 1: 안읽음 %i·요약 닫힘에서 스레드 머리 여백은 목록 안 한 번뿐이다', async unread => {
    mockList.mockResolvedValue({digests: [digest('reply-22')], afterSeq: 15, summarizedThroughSeq: 24});
    renderThread(REPLIES, {sinceSeq: unread === 0 ? 30 : 15, headSeq: 24, onOpenEvidenceOutside: jest.fn()});
    if (unread > 0) {
      await waitFor(() => expect(screen.getByTestId('missed-digest-ready')).toBeTruthy());
      // 실제 카드가 스크롤 목록 안에 있어야 한다.
      expect(screen.getByTestId('timeline-list').findByProps({testID: 'missed-digest-ready'})).toBeTruthy();
      fireEvent.press(screen.getByTestId('missed-digest-dismiss'));
    } else {
      await act(async () => {});
    }
    expect(screen.queryByTestId('missed-digest-card')).toBeNull();
    const list = screen.getByTestId('timeline-list');
    expect(StyleSheet.flatten(list.props.contentContainerStyle).paddingTop).toBe(62);
    let node = list.parent;
    while (node) {
      if (node.type === 'View') expect(StyleSheet.flatten(node.props.style)?.paddingTop ?? 0).toBe(0);
      node = node.parent;
    }
  });

  describe('늦게 온 카드는 읽던 글을 밀지 않는다 (#8126)', () => {
    type Box = {position?: string; top?: number; opacity?: number; flexGrow?: number};
    const list = () => screen.getByTestId('timeline-list');
    const cell = () => screen.getByTestId('thread-missed-digest');
    const flat = (style: unknown) => StyleSheet.flatten(style as never) as Box;
    const measured = (height: number) => fireEvent(cell(), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 402, height}}});
    const scrollTo = (y: number) =>
      fireEvent.scroll(list(), {
        nativeEvent: {contentOffset: {x: 0, y}, contentSize: {width: 402, height: 700}, layoutMeasurement: {width: 402, height: 700}},
      });
    async function open() {
      mockList.mockResolvedValue({digests: [digest('reply-22')], afterSeq: 15, summarizedThroughSeq: 24});
      renderThread(REPLIES, {sinceSeq: 15, headSeq: 24, onOpenEvidenceOutside: jest.fn()});
      await waitFor(() => expect(screen.getByTestId('missed-digest-ready')).toBeTruthy());
      measured(176);
    }

    it('원글 위 바깥에 서고, 글의 배치는 그대로 둔 채 그 높이만큼 위로 더 당겨진다', async () => {
      await open();
      expect(flat(cell().props.style)).toMatchObject({position: 'absolute', top: 0});
      expect(list().props.contentInset).toEqual({top: 176});
      // 흐름에서는 0 이다. 카드가 높이 있는 칸 안에 들어야 VoiceOver 가 찾는다.
      expect(list().props.ListHeaderComponentStyle).toEqual({marginTop: -176, paddingTop: 176});
      // 창보다 짧은 글도 창을 채운다 — 아니면 iOS 가 위를 여는 순간 원글을 그만큼 내려 앉힌다.
      expect(flat(list().props.contentContainerStyle).flexGrow).toBe(1);
    });

    it('쉬는 자리에서는 머리 뒤로 비치지 않고, 당긴 만큼 짙어진다', async () => {
      await open();
      expect(flat(cell().props.style).opacity).toBe(0);
      scrollTo(-22);
      expect(flat(cell().props.style).opacity).toBeCloseTo(0.5);
      scrollTo(-176);
      expect(flat(cell().props.style).opacity).toBe(1);
    });

    it('당겨 보다 닫으면 제자리로 활강한 뒤에 위를 닫는다', async () => {
      const toOffset = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
      await open();
      scrollTo(-176);
      toOffset.mockClear();
      jest.useFakeTimers();
      fireEvent.press(screen.getByTestId('missed-digest-dismiss'));
      expect(screen.queryByTestId('missed-digest-card')).toBeNull();
      measured(0);
      expect(toOffset).toHaveBeenCalledWith({offset: 0, animated: true});
      expect(list().props.contentInset).toEqual({top: 176});
      act(() => jest.advanceTimersByTime(400));
      expect(list().props.contentInset).toBeUndefined();
      jest.useRealTimers();
      toOffset.mockRestore();
    });

    it('글을 읽는 자리에서 카드가 걷히면 목록을 움직이지 않는다', async () => {
      const toOffset = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
      await open();
      scrollTo(0);
      toOffset.mockClear();
      measured(0);
      expect(toOffset).not.toHaveBeenCalled();
      expect(list().props.contentInset).toBeUndefined();
      toOffset.mockRestore();
    });
  });

  it('memory 가 없으면 카드도 요청도 없다 (옛 호출자)', async () => {
    renderThread(REPLIES, undefined);
    await act(async () => {});
    expect(mockList).not.toHaveBeenCalled();
  });

  it('스레드 밖 근거는 채널에 넘긴다', async () => {
    const outside = jest.fn();
    mockList.mockResolvedValue({digests: [digest('main-msg-1')], afterSeq: 15, summarizedThroughSeq: 24});
    renderThread(REPLIES, {sinceSeq: 15, headSeq: 24, onOpenEvidenceOutside: outside});
    await waitFor(() => expect(screen.getByTestId('missed-digest-evidence-1')).toBeTruthy());
    fireEvent.press(screen.getByTestId('missed-digest-evidence-1'));
    expect(outside).toHaveBeenCalledWith({messageId: 'main-msg-1', channelId: CH, seq: 22});
  });

  it('스레드 안 답글 근거는 채널에 넘기지 않고 판이 직접 내려앉는다', async () => {
    const outside = jest.fn();
    mockList.mockResolvedValue({digests: [digest('reply-22')], afterSeq: 15, summarizedThroughSeq: 24});
    renderThread(REPLIES, {sinceSeq: 15, headSeq: 24, onOpenEvidenceOutside: outside});
    await waitFor(() => expect(screen.getByTestId('missed-digest-evidence-1')).toBeTruthy());
    fireEvent.press(screen.getByTestId('missed-digest-evidence-1'));
    expect(outside).not.toHaveBeenCalled();
  });
});
