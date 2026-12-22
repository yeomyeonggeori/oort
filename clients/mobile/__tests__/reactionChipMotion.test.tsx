import {fetchChannelPins, fetchMessages, fetchReactionSnapshot, setReaction, type Message} from '@momo/core/lib/api';
import {chipsFor, emptyReactions, type ReactionMap} from '@momo/core/features/timeline/reactions';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React, {createRef, type MutableRefObject} from 'react';
import {Animated, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import {
  REACTION_CHIP_STAGGER_MS,
  REACTION_EMOJI_BUMP_MS,
  REACTION_LEAVE_MS,
  REACTION_POP_FROM,
  REACTION_SETTLE_SCALE,
} from '../src/design/motion';
import type {PhoneShape} from '../src/features/conversation/groupEnds';
import {ReduceMotionRefContext} from '../src/features/conversation/LandedTintFade';
import {MessageRow} from '../src/features/conversation/MessageRow';
import {
  ListScrollingRefContext,
  decideReactionChipMotion,
  ingestReactionChange,
  reactionChipNoteSince,
  resetReactionChipMotionForTests,
  type ReactionChipNote,
} from '../src/features/conversation/reactionChipMotion';
import {createRowViewability, messageRowKey, RowViewabilityContext} from '../src/features/conversation/rowViewability';
import {useTimeline} from '../src/features/conversation/useTimeline';
import type {ChannelRail} from '../src/realtime/channelRail';
import {__setNonSecretStore} from '../src/storage/kv';

// =============================================================================
// 폰 반응 칩의 움직임 (#8030). 재는 것: 무엇이 움직이고 무엇이 움직이지 않는가, 움직이는 동안과 끝난 뒤의 자리(줄 높이를 정하는
// 스타일)가 그대로인가, 실시간 프레임과 내 누름이 정말 이 문을 지나는가. 손에 닿는 느낌은 재지 않는다.
// =============================================================================

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchMessages: jest.fn(),
  fetchReactionSnapshot: jest.fn(),
  fetchChannelPins: jest.fn(),
  setReaction: jest.fn(),
}));

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const THIRD = 'cccccccc-1111-4111-8111-cccccccccccc';
const NOW = 1_800_000_000_000;
const MSG: Message = {
  id: 'msg-1', channelId: 'ch', seq: 10, hlcTs: 10, hlcCount: 0, authorMemberId: OTHER,
  type: 'text', body: '본문', state: 'sent', createdAtMs: NOW,
};
const DIRECTORY = makeDirectory([]);
const SHAPE: PhoneShape = {
  corners: {topLeft: 18, topRight: 18, bottomLeft: 18, bottomRight: 18},
  cornerPosition: 'single', shapePosition: 'single', showName: false, avatarSize: 0, conversation: 'dm', mine: false,
};
const ACTIONS = {
  myMemberId: ME, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}, onOpenThread: () => {},
};

type Style = {opacity?: number; transform?: {scale?: number; translateY?: number}[]; [key: string]: unknown};
const flat = (style: unknown) => StyleSheet.flatten(style as never) as Style;
const scaleOf = (style: Style) => style.transform?.find(t => t.scale !== undefined)?.scale;
/** 자리를 정하는 스타일만: 변형 · 불투명도는 자리를 바꾸지 않는다. */
const boxOf = (style: Style) => {
  const box = {...style};
  for (const key of ['opacity', 'transform', 'transformOrigin']) delete box[key];
  return box;
};
/** 칩을 바로 담은 상자: 알약은 `reaction-slot`, 줄 보기는 움직이는 새 칩을 감싼 상자(가만한 칩은 칩 줄 자신). */
const holderOf = (emoji: string) => {
  let node = screen.getByTestId(`reaction-chip-${emoji}`).parent;
  while (node !== null && typeof node.type !== 'string') node = node.parent;
  return flat(node?.props.style);
};
const advance = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });

interface Surface {
  reduce?: boolean;
  scrolling?: boolean;
  /** 화면에 보이는 줄. 없으면 보이는 줄을 모르는 표면(스레드 판). */
  visible?: readonly string[];
}

function row(map: ReactionMap, {pills = true, surface = {}}: {pills?: boolean; surface?: Surface} = {}) {
  const store = surface.visible === undefined ? null : createRowViewability();
  store?.update(surface.visible ?? []);
  return (
    <ReduceMotionRefContext.Provider value={{current: surface.reduce === true}}>
      <RowViewabilityContext.Provider value={store}>
        <ListScrollingRefContext.Provider value={{current: surface.scrolling === true}}>
          <MessageRow
            message={MSG} startsGroup directory={DIRECTORY} nowMs={NOW} actions={ACTIONS}
            chips={chipsFor(map, MSG.id, ME)} shape={pills ? SHAPE : undefined}
          />
        </ListScrollingRefContext.Provider>
      </RowViewabilityContext.Provider>
    </ReduceMotionRefContext.Provider>
  );
}

const change = (memberId: string, emoji: string, action: 'added' | 'removed') => ({messageId: MSG.id, memberId, emoji, action});
const seeded = (...pairs: [string, string][]) =>
  pairs.reduce<ReactionMap>((map, [member, emoji]) => ingestReactionChange(map, change(member, emoji, 'added'), 'initial'), emptyReactions());

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  resetReactionChipMotionForTests();
  // 시험에는 네이티브가 없다: 모든 움직임이 네이티브 드라이버를 청하는지 재고, 값은 JS 로 돌려 중간을 읽는다.
  for (const name of ['spring', 'timing'] as const) {
    const real = Animated[name] as (value: Animated.Value, config: {useNativeDriver: boolean}) => Animated.CompositeAnimation;
    jest.spyOn(Animated, name).mockImplementation(((value: Animated.Value, config: {useNativeDriver: boolean}) => {
      expect(config.useNativeDriver).toBe(true);
      return real(value, {...config, useNativeDriver: false});
    }) as never);
  }
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('장부와 허락', () => {
  it('실시간 · 내 손의 실제 변화만 적고, 되돌아온 같은 변화 · 불러오기 · 되돌림은 적지 않는다', () => {
    let map = ingestReactionChange(emptyReactions(), change(ME, '👍', 'added'), 'mine', NOW);
    expect(reactionChipNoteSince(MSG.id.toUpperCase(), '👍', 0)).toMatchObject({seq: 1, kind: 'chip-added', source: 'mine'});
    expect(ingestReactionChange(map, change(ME.toUpperCase(), '👍', 'added'), 'live', NOW)).toBe(map);
    expect(reactionChipNoteSince(MSG.id, '👍', 1)).toBeNull();
    for (const source of ['initial', 'resync', 'backfill'] as const) map = ingestReactionChange(map, change(OTHER, source, 'added'), source);
    for (const source of ['initial', 'resync', 'backfill']) expect(reactionChipNoteSince(MSG.id, source, 0)).toBeNull();
    ingestReactionChange(map, change(OTHER, '👍', 'added'), 'live', NOW);
    expect(reactionChipNoteSince(MSG.id, '👍', 1)).toMatchObject({kind: 'count-up', source: 'live', countAfter: 2});
  });

  const note = (over: Partial<ReactionChipNote> = {}): ReactionChipNote => ({
    seq: 1, kind: 'chip-added', source: 'live', occurredAtMs: NOW, countAfter: 1, ...over,
  });
  const open = {reducedMotion: false, onScreen: true, scrolling: false};

  it.each([
    ['실시간', note(), open, true],
    ['동작 줄이기', note(), {...open, reducedMotion: true}, false],
    ['동작 줄이기 · 내 손', note({source: 'mine'}), {...open, reducedMotion: true}, false],
    ['화면에 없는 줄', note(), {...open, onScreen: false}, false],
    ['스크롤 중', note(), {...open, scrolling: true}, false],
    ['스크롤 중 · 내 손', note({source: 'mine'}), {...open, scrolling: true}, true],
    ['1초가 지난 변화', note({occurredAtMs: NOW - 1001}), open, false],
  ] as const)('%s', (_name, given, surface, plays) => {
    expect(decideReactionChipMotion(given, surface, NOW).play).toBe(plays);
  });

  it('여덟이 한꺼번에 와도 셋만 40ms 간격으로 움직이고, 같은 변화를 두 곳에서 그려도 자리는 하나다', () => {
    const burst = Array.from({length: 8}, () => note());
    const first = decideReactionChipMotion(burst[0], open, NOW);
    expect(decideReactionChipMotion(burst[0], open, NOW)).toBe(first);
    const grants = burst.map(n => decideReactionChipMotion(n, open, NOW));
    expect(grants.map(g => (g.play ? g.delayMs : null))).toEqual([
      0, REACTION_CHIP_STAGGER_MS, REACTION_CHIP_STAGGER_MS * 2, null, null, null, null, null,
    ]);
  });
});

describe.each([['말풍선 알약', true], ['줄 보기 칩', false]])('%s', (_name, pills) => {
  const still = () => {
    expect(screen.queryByTestId('reaction-chip-leaving')).toBeNull();
    expect(screen.queryByTestId('reaction-count-roll')).toBeNull();
    expect(screen.queryByTestId('reaction-emoji-bump')).toBeNull();
  };

  it('내 손의 새 칩은 튀어 나오고, 누르던 칩이 다시 만들어지지 않은 채 제 크기로 선다', () => {
    const map = seeded([OTHER, '🎉']);
    const view = render(row(map, {pills}));
    const next = ingestReactionChange(map, change(ME, '👍', 'added'), 'mine');
    view.rerender(row(next, {pills}));
    const start = holderOf('👍');
    expect(start.opacity).toBe(0);
    expect(scaleOf(start)).toBeCloseTo(REACTION_POP_FROM, 5);
    const pressable = screen.getByTestId('reaction-chip-👍');
    advance(120);
    expect(scaleOf(holderOf('👍'))).toBeGreaterThan(1);
    advance(REACTION_EMOJI_BUMP_MS);
    const end = holderOf('👍');
    expect(end.opacity).toBe(1);
    expect(scaleOf(end)).toBe(1);
    expect(boxOf(end)).toEqual(boxOf(start));
    expect(screen.getByTestId('reaction-chip-👍')).toBe(pressable);
  });

  it('실시간으로 온 새 칩은 넘치지 않고 조용히 뜬다', () => {
    const map = seeded([OTHER, '🎉']);
    const view = render(row(map, {pills}));
    view.rerender(row(ingestReactionChange(map, change(OTHER, '👍', 'added'), 'live'), {pills}));
    expect(scaleOf(holderOf('👍'))).toBeCloseTo(REACTION_SETTLE_SCALE, 5);
    for (let t = 0; t < 240; t += 16) {
      advance(16);
      expect(scaleOf(holderOf('👍'))).toBeLessThanOrEqual(1);
    }
    expect(scaleOf(holderOf('👍'))).toBe(1);
  });

  it('숫자는 한 칸 넘어가고 내 손으로 올릴 때만 이모지가 튄다. 끝나면 평범한 글자로 돌아온다', () => {
    let map = seeded([OTHER, '👍'], [THIRD, '👍']);
    const view = render(row(map, {pills}));
    map = ingestReactionChange(map, change(ME, '👍', 'added'), 'mine');
    view.rerender(row(map, {pills}));
    expect(screen.getByTestId('reaction-count-roll')).toHaveTextContent('32');
    expect(screen.getByTestId('reaction-emoji-bump')).toBeTruthy();
    advance(REACTION_EMOJI_BUMP_MS + 32);
    still();
    expect(screen.getByTestId('reaction-chip-👍')).toHaveTextContent('👍3');

    map = ingestReactionChange(map, change(THIRD, '👍', 'removed'), 'live');
    view.rerender(row(map, {pills}));
    expect(screen.getByTestId('reaction-count-roll')).toHaveTextContent('23');
    expect(screen.queryByTestId('reaction-emoji-bump')).toBeNull();
  });

  it('마지막 칩을 떼면 같은 자리에서 옅어지고, 줄의 자리는 그 뒤에 한 번만 닫힌다', () => {
    const map = seeded([ME, '👍']);
    const view = render(row(map, {pills}));
    const before = flat(screen.getByTestId('reaction-chips').props.style);
    const slot = pills ? flat(screen.getByTestId('reaction-slot').props.style) : {};
    view.rerender(row(ingestReactionChange(map, change(ME, '👍', 'removed'), 'mine'), {pills}));
    // 칩은 이미 없다(누를 수 없음). 자리는 그대로다.
    expect(screen.queryByTestId('reaction-chip-👍')).toBeNull();
    const leaving = screen.getByTestId('reaction-chip-leaving', {includeHiddenElements: true});
    expect(leaving.props).toMatchObject({pointerEvents: 'none', accessibilityElementsHidden: true});
    expect(boxOf(flat(leaving.props.style))).toEqual(boxOf(slot));
    expect(flat(screen.getByTestId('reaction-chips').props.style)).toEqual(before);
    advance(REACTION_LEAVE_MS - 16);
    expect(flat(screen.getByTestId('reaction-chips').props.style)).toEqual(before);
    advance(64);
    expect(screen.queryByTestId('reaction-chips')).toBeNull();
  });

  it('사라지는 중에 다시 달면 사라지던 칩은 바로 걷히고 새 칩 하나만 선다', () => {
    const map = seeded([ME, '👍']);
    const view = render(row(map, {pills}));
    const off = ingestReactionChange(map, change(ME, '👍', 'removed'), 'mine');
    view.rerender(row(off, {pills}));
    advance(40);
    view.rerender(row(ingestReactionChange(off, change(ME, '👍', 'added'), 'mine'), {pills}));
    expect(screen.queryByTestId('reaction-chip-leaving', {includeHiddenElements: true})).toBeNull();
    advance(1000);
    expect(screen.getAllByTestId('reaction-chip-👍')).toHaveLength(1);
  });

  it.each<[string, 'mine' | 'live' | 'resync', Surface]>([
    ['동작 줄이기', 'mine', {reduce: true}],
    ['다시 맞추기 · 되돌림', 'resync', {}],
    ['스크롤 중의 실시간 도착', 'live', {scrolling: true}],
    ['화면에 없는 줄의 실시간 도착', 'live', {visible: ['m-99']}],
  ])('%s: 끝 상태로 바로 선다', (_case, source, surface) => {
    let map = seeded([OTHER, '👍'], [THIRD, '👍'], [ME, '🎉']);
    const view = render(row(map, {pills, surface}));
    const plain = view.toJSON();
    map = ingestReactionChange(map, change(ME, '👍', 'added'), source);
    map = ingestReactionChange(map, change(ME, '🎉', 'removed'), source);
    map = ingestReactionChange(map, change(OTHER, '👀', 'added'), source);
    view.rerender(row(map, {pills, surface}));
    still();
    expect(holderOf('👀').transform).toBeUndefined();
    // 처음부터 이 상태로 그린 줄과 나무가 같다: 움직이지 않는 칩에는 남는 것이 없다.
    const settled = JSON.stringify(view.toJSON());
    expect(settled).not.toBe(JSON.stringify(plain));
    view.unmount();
    expect(JSON.stringify(render(row(map, {pills, surface})).toJSON())).toBe(settled);
  });

  it('보이는 줄의 실시간 도착은 움직이고, 방금 온 반응이 있는 줄도 새로 붙을 때는 움직이지 않는다', () => {
    const surface = {visible: [messageRowKey(MSG.seq)]};
    const map = seeded([OTHER, '🎉']);
    const view = render(row(map, {pills, surface}));
    const next = ingestReactionChange(map, change(OTHER, '👍', 'added'), 'live');
    view.rerender(row(next, {pills, surface}));
    expect(holderOf('👍').transform).toBeDefined();
    view.unmount();
    render(row(next, {pills, surface}));
    expect(holderOf('👍').transform).toBeUndefined();
  });
});

describe('대화의 문: 실시간 프레임과 내 누름', () => {
  type Handlers = Parameters<ChannelRail['subscribeChannel']>[2];
  let handlers: Handlers | null = null;
  const rail = {
    subscribeChannel: (_ws: string, _ch: string, next: Handlers) => {
      handlers = next;
      return () => undefined;
    },
  } as unknown as ChannelRail;
  const timeline = createRef() as MutableRefObject<ReturnType<typeof useTimeline> | null>;

  function Room() {
    timeline.current = useTimeline(rail, 'ws', 'ch', ME);
    return row(timeline.current.reactions);
  }
  const settle = () => act(async () => { await jest.advanceTimersByTimeAsync(0); });
  const frame = (memberId: string, emoji: string, ts: number) =>
    act(() => handlers?.onReaction?.({
      type: 'reaction.added', v: 1, ts, seq: MSG.seq,
      payload: {action: 'added', message_id: MSG.id, member_id: memberId, emoji},
    }));
  const moving = (emoji: string) => holderOf(emoji).transform !== undefined;

  beforeEach(async () => {
    const map = new Map<string, string>();
    __setNonSecretStore({
      getString: (key: string) => map.get(key),
      set: (key: string, value: string) => void map.set(key, String(value)),
      remove: (key: string) => map.delete(key),
    });
    jest.mocked(fetchMessages).mockResolvedValue({messages: [], nextBefore: undefined} as never);
    jest.mocked(fetchReactionSnapshot).mockResolvedValue({} as never);
    jest.mocked(fetchChannelPins).mockResolvedValue([] as never);
    render(<Room />);
    await settle();
  });
  afterEach(() => __setNonSecretStore(null));

  it('방금 온 프레임은 움직이고, 다시 붙으며 되받은 지난 프레임은 움직이지 않는다', () => {
    frame(OTHER, '👍', NOW);
    expect(moving('👍')).toBe(true);
    frame(OTHER, '🎉', NOW - 5000);
    expect(moving('🎉')).toBe(false);
  });

  it('내 누름은 튀어 나오고, 저장이 실패해 되돌릴 때는 움직이지 않는다', async () => {
    let fail: (error: Error) => void = () => {};
    jest.mocked(setReaction).mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }) as never);
    let toggled: Promise<unknown> = Promise.resolve();
    act(() => { toggled = timeline.current!.toggleReaction(MSG, '👍').catch(() => 'failed'); });
    expect(moving('👍')).toBe(true);
    await act(async () => {
      fail(new Error('offline'));
      await toggled;
    });
    expect(await toggled).toBe('failed');
    expect(screen.queryByTestId('reaction-chips')).toBeNull();
  });
});
