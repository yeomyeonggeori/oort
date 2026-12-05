import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {act, cleanup, fireEvent, render, screen} from './fixtures/darkWorld';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';
import React from 'react';
import {AccessibilityInfo, Animated, StyleSheet} from 'react-native';
import {makeDirectory} from '@momo/core/features/workspace/directory';

import {HUDDLE_CHIP_REDUCED_MS, HUDDLE_CHIP_RETURN_MS, HUDDLE_CHIP_SPRING, HUDDLE_CHIP_SWELL_MS} from '../src/design/motion';
import {ConversationHeader, type HuddleSlot} from '../src/features/conversation/ConversationHeader';
import {chipShowsMicOff, chipText, type HuddleJoined} from '../src/design/HuddleChip';
import {HeaderActionGroup} from '../src/design/HeaderActionGroup';
import {space} from '../src/design/tokens';
import {CONV} from '../src/features/conversation/convDesign';

// =============================================================================
// #6423 — 폰 대화 머리의 단추 묶음과 허들 칩 (시안 19 U9). 통화 상태는 아직 없다(#2768) — 칩은 속성으로 받는 값으로만 세운다.
// =============================================================================

afterEach(() => {
  cleanup();
  releaseReduceMotion();
  jest.restoreAllMocks();
});

const flatten = (style: unknown) => StyleSheet.flatten(style as never) as Record<string, unknown>;
const DIRECTORY = makeDirectory([]);

const joined = (over: Partial<HuddleJoined> = {}): HuddleJoined => ({
  state: 'joined',
  count: 4,
  speaking: false,
  micOff: false,
  link: 'connected',
  label: '허들, 4명',
  onOpen: () => {},
  menu: {
    title: '허들',
    closeLabel: '허들 메뉴 닫기',
    muteLabel: '마이크 끄기',
    leaveLabel: '나가기',
    onToggleMute: () => {},
    onLeave: () => {},
  },
  ...over,
});

function header(huddle?: HuddleSlot, extra: Partial<React.ComponentProps<typeof ConversationHeader>> = {}) {
  return (
    <ConversationHeader
      title="디자인"
      kind="public"
      directory={DIRECTORY}
      onBack={() => {}}
      onOpenMenu={() => {}}
      onOpenSearch={() => {}}
      railStatus="connected"
      huddle={huddle}
      {...extra}
    />
  );
}

describe('새 스프링 — 앱에서 처음으로 일부러 넘친다', () => {
  it('360 · 26 · 1 은 감쇠비 0.6~0.75 의 부족감쇠다(다른 스프링은 0.99 이상)', () => {
    const {stiffness, damping, mass} = HUDDLE_CHIP_SPRING;
    expect({stiffness, damping, mass}).toEqual({stiffness: 360, damping: 26, mass: 1});
    const zeta = damping / (2 * Math.sqrt(stiffness * mass));
    expect(zeta).toBeGreaterThan(0.6);
    expect(zeta).toBeLessThan(0.75);
    // 넘침 비율 exp(-πζ/√(1-ζ²)) 은 약 5%.
    const overshoot = Math.exp((-Math.PI * zeta) / Math.sqrt(1 - zeta * zeta));
    expect(overshoot).toBeGreaterThan(0.03);
    expect(overshoot).toBeLessThan(0.08);
  });

  it('부풂 80ms · 나감 300ms · 줄인 움직임 150ms', () => {
    expect([HUDDLE_CHIP_SWELL_MS, HUDDLE_CHIP_RETURN_MS, HUDDLE_CHIP_REDUCED_MS]).toEqual([80, 300, 150]);
  });

  it('칩이 들어올 때 스프링은 이 값으로 불리고 overshootClamping 이 꺼져 있다', async () => {
    const spring = jest.spyOn(Animated, 'spring');
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const view = render(header({state: 'open', label: '허들 참가', onPress: () => {}, count: 3}));
    await act(async () => {});
    view.rerender(header(joined()));
    const ours = spring.mock.calls.filter(call => call[1]?.stiffness === HUDDLE_CHIP_SPRING.stiffness);
    expect(ours).toHaveLength(1);
    expect(ours[0]?.[1]).toMatchObject({toValue: 1, ...HUDDLE_CHIP_SPRING});
    expect(ours[0]?.[1]?.overshootClamping).toBeUndefined();
  });
});

it('칩과 묶음 사이 간격은 칩의 오른쪽 바깥 여백이고 chipGap 과 같은 값이다', () => {
  expect(space.sm).toBe(CONV.chipGap);
  expect(space.xs).toBe(CONV.chipInnerGap); // 칩 안쪽 · 묶음 안 아이콘-수 간격은 이 토큰으로 그린다
  render(header(joined()));
  expect(flatten(screen.getByTestId('huddle-chip-slot').props.style).marginRight).toBe(CONV.chipGap);
  expect(flatten(screen.getByTestId('conversation-header-end').props.style).gap).toBe(0);
});

describe('묶음 — 칸 수 · 따로 눌림 · 낭독', () => {
  it('허들 없음(서버 꺼짐) = 칸 둘(찾기 · ⋮), 폭 88', () => {
    render(header(undefined));
    expect(screen.queryByTestId('conversation-huddle')).toBeNull();
    expect(screen.getByTestId('conversation-search')).toBeTruthy();
    expect(screen.getByTestId('conversation-menu')).toBeTruthy();
    expect(flatten(screen.getByTestId('conversation-header-group').props.style).height).toBe(44);
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(2 * CONV.groupCell);
  });

  it('허들 쉬는 중 = 칸 셋 · 폭 132 · 각 칸은 따로 눌리고 따로 읽힌다', () => {
    const onHuddle = jest.fn();
    const onSearch = jest.fn();
    const onMenu = jest.fn();
    render(header({state: 'idle', label: '허들 시작', onPress: onHuddle}, {onOpenSearch: onSearch, onOpenMenu: onMenu}));
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(3 * CONV.groupCell);
    fireEvent.press(screen.getByTestId('conversation-huddle'));
    fireEvent.press(screen.getByTestId('conversation-search'));
    fireEvent.press(screen.getByTestId('conversation-menu'));
    expect([onHuddle, onSearch, onMenu].map(f => f.mock.calls.length)).toEqual([1, 1, 1]);
    for (const id of ['conversation-huddle', 'conversation-search', 'conversation-menu']) {
      expect(screen.getByTestId(id).props.accessibilityRole).toBe('button');
      expect(screen.getByTestId(id).props.accessibilityLabel).toBeTruthy();
    }
    // 껍데기는 낭독 요소가 아니다 — 칸을 한 덩어리로 접지 않는다.
    expect(screen.getByTestId('conversation-header-group').props.accessible).not.toBe(true);
    expect(screen.queryByTestId('conversation-huddle-fill')).toBeNull();
  });

  it('칸 하나는 원(42)이다 — 따라가기 하나인 스레드 머리', () => {
    render(
      <HeaderActionGroup
        actions={[{key: 'a', testID: 'only', label: '따라가기', icon: 'bell', onPress: () => {}}]}
      />,
    );
    const style = flatten(screen.getByTestId('only').props.style);
    expect([style.width, style.height]).toEqual([CONV.circle, CONV.circle]);
  });

  it('열렸지만 안 들어감 = 같은 칸이 초록 바탕 + 작은 수, 누르면 참가', () => {
    const onPress = jest.fn();
    render(header({state: 'open', label: '허들 참가', value: '3명 통화 중', onPress, count: 3}));
    expect(screen.getByTestId('conversation-huddle-fill')).toBeTruthy();
    expect(screen.getByTestId('conversation-huddle-count').props.children).toBe(3);
    expect(screen.getByTestId('conversation-huddle').props.accessibilityValue).toEqual({text: '3명 통화 중'});
    fireEvent.press(screen.getByTestId('conversation-huddle'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('칩 — 참가 중', () => {
  it('참가하면 묶음에서 헤드폰 칸이 빠지고 칩 하나가 서며 인원 수를 보인다', () => {
    render(header(joined({count: 12})));
    expect(screen.queryByTestId('conversation-huddle')).toBeNull();
    expect(screen.getAllByTestId('huddle-chip')).toHaveLength(1);
    expect(screen.getByTestId('huddle-chip-count').props.children).toBe('12');
    // 묶음은 찾기 · ⋮ 둘로 줄고, 오른쪽 칸 = 묶음 88 + 간격 8 + 칩.
    const end = flatten(screen.getByTestId('conversation-header-end').props.style);
    const chip = flatten(screen.getByTestId('huddle-chip-slot').props.style);
    expect(end.width).toBe(2 * CONV.groupCell + CONV.chipGap + (chip.width as number));
  });

  it('말하는 중이면 2px 링, 아니면 없다', () => {
    const view = render(header(joined({speaking: true})));
    expect(flatten(screen.getByTestId('huddle-chip-face').props.style).borderWidth).toBe(CONV.chipRing);
    view.rerender(header(joined({speaking: false})));
    expect(flatten(screen.getByTestId('huddle-chip-face').props.style).borderWidth).not.toBe(CONV.chipRing);
  });

  it('마이크가 꺼졌거나 듣기만이면 꺼짐 표지가 선다', () => {
    const view = render(header(joined({micOff: true})));
    expect(screen.getByTestId('huddle-chip-mic-off')).toBeTruthy();
    view.rerender(header(joined({micOff: false})));
    expect(screen.queryByTestId('huddle-chip-mic-off')).toBeNull();
    view.rerender(header(joined({link: 'listenOnly'})));
    expect(screen.getByTestId('huddle-chip-mic-off')).toBeTruthy();
    expect(chipShowsMicOff({micOff: false, link: 'listenOnly'})).toBe(true);
  });

  it('연결 상태가 말해진다 — 연결 중은 「…」, 다시 연결은 따로 칠한다', () => {
    const view = render(header(joined({link: 'connecting'})));
    expect(screen.getByTestId('huddle-chip-count').props.children).toBe('…');
    expect(screen.getByTestId('huddle-chip-tone-connecting')).toBeTruthy();
    view.rerender(header(joined({link: 'reconnecting'})));
    expect(screen.getByTestId('huddle-chip-tone-reconnecting')).toBeTruthy();
    expect(chipText({count: 4, link: 'connected'})).toBe('4');
  });

  it('누르면 통화 화면, 낭독 이름은 부르는 쪽 글이고 메뉴 동작이 낭독 동작으로도 열려 있다', () => {
    const onOpen = jest.fn();
    const onToggleMute = jest.fn();
    const onLeave = jest.fn();
    render(
      header(
        joined({
          onOpen,
          menu: {
            title: '허들',
            closeLabel: '허들 메뉴 닫기',
            muteLabel: '마이크 끄기',
            leaveLabel: '나가기',
            onToggleMute,
            onLeave,
          },
        }),
      ),
    );
    const chip = screen.getByTestId('huddle-chip');
    expect(chip.props.accessibilityLabel).toBe('허들, 4명');
    fireEvent.press(chip);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(chip.props.accessibilityActions.map((a: {name: string}) => a.name)).toEqual(['mute', 'leave']);
    fireEvent(chip, 'accessibilityAction', {nativeEvent: {actionName: 'mute'}});
    fireEvent(chip, 'accessibilityAction', {nativeEvent: {actionName: 'leave'}});
    expect([onToggleMute.mock.calls.length, onLeave.mock.calls.length]).toEqual([1, 1]);
  });

  it('길게 누르면 공용 시트 메뉴가 서고 낭독 이름 · 고르면 닫힘 · 바깥 누르면 닫힘 · 알림 입구 닫힘이 모두 동작한다', async () => {
    await setReduceMotion(true);
    const onLeave = jest.fn();
    const onToggleMute = jest.fn();
    render(
      header(
        joined({
          menu: {
            title: '허들',
            closeLabel: '허들 메뉴 닫기',
            muteLabel: '마이크 끄기',
            leaveLabel: '나가기',
            onToggleMute,
            onLeave,
          },
        }),
      ),
    );
    fireEvent(screen.getByTestId('huddle-chip'), 'longPress');
    expect(screen.getByTestId('huddle-chip-menu')).toBeTruthy();
    expect(screen.getByTestId('huddle-chip-menu-title').props.children).toBe('허들');
    expect(screen.getByTestId('huddle-chip-menu-close').props.accessibilityLabel).toBe('허들 메뉴 닫기');
    // `PageSheet` 형제에 `accessibilityViewIsModal` 이 있어 스크림은 `sheetContract` 와 같이 숨은 요소 포함으로 찾는다.
    expect(screen.getByTestId('huddle-chip-menu-backdrop', {includeHiddenElements: true}).props.accessibilityLabel).toBe(
      '허들 메뉴 닫기',
    );
    expect(screen.getByTestId('huddle-chip-menu-mute').props.accessibilityLabel).toBe('마이크 끄기');
    expect(screen.getByTestId('huddle-chip-menu-leave').props.accessibilityLabel).toBe('나가기');

    // 고르면 닫히고 해당 동작이 불린다.
    fireEvent.press(screen.getByTestId('huddle-chip-menu-mute'));
    expect(onToggleMute).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('huddle-chip-menu')).toBeNull();

    fireEvent(screen.getByTestId('huddle-chip'), 'longPress');
    fireEvent.press(screen.getByTestId('huddle-chip-menu-leave'));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('huddle-chip-menu')).toBeNull();

    // 바깥(스크림)을 누르면 동작 없이 닫힌다.
    fireEvent(screen.getByTestId('huddle-chip'), 'longPress');
    expect(screen.getByTestId('huddle-chip-menu')).toBeTruthy();
    fireEvent.press(screen.getByTestId('huddle-chip-menu-backdrop', {includeHiddenElements: true}));
    expect(screen.queryByTestId('huddle-chip-menu')).toBeNull();
    expect([onToggleMute.mock.calls.length, onLeave.mock.calls.length]).toEqual([1, 1]);

    // 알림 입구 방송이 오면 떠 있던 메뉴도 닫힌다.
    fireEvent(screen.getByTestId('huddle-chip'), 'longPress');
    expect(screen.getByTestId('huddle-chip-menu')).toBeTruthy();
    act(() => {
      dismissTemporarySurfaces();
    });
    expect(screen.queryByTestId('huddle-chip-menu')).toBeNull();
    expect([onToggleMute.mock.calls.length, onLeave.mock.calls.length]).toEqual([1, 1]);
  });

  it('움직임 줄이기에서는 스프링이 돌지 않고 안쪽 내용만 150ms 겹쳐 바뀐다', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    const spring = jest.spyOn(Animated, 'spring');
    const timing = jest.spyOn(Animated, 'timing');
    const view = render(header({state: 'idle', label: '허들 시작', onPress: () => {}}));
    await act(async () => {});
    view.rerender(header(joined()));
    expect(spring.mock.calls.filter(c => c[1]?.stiffness === HUDDLE_CHIP_SPRING.stiffness)).toHaveLength(0);
    expect(timing.mock.calls.some(c => c[1]?.duration === HUDDLE_CHIP_REDUCED_MS)).toBe(true);
    // 칩의 바깥 틀과 안쪽 모두 움직임(transform)이 없다.
    expect(flatten(screen.getByTestId('huddle-chip-slot').props.style).transform).toBeUndefined();
    expect(flatten(screen.getByTestId('huddle-chip-body').props.style).transform).toBeUndefined();
  });

  it('움직임이 있을 때 바깥 틀이 늘어나는 만큼 안쪽에 역배율이 걸려 헤드폰이 납작해지지 않는다', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const view = render(header({state: 'idle', label: '허들 시작', onPress: () => {}}));
    await act(async () => {});
    view.rerender(header(joined()));
    const outer = flatten(screen.getByTestId('huddle-chip-slot').props.style);
    const inner = flatten(screen.getByTestId('huddle-chip-body').props.style);
    expect(JSON.stringify(outer.transform)).toContain('scaleX');
    expect(JSON.stringify(inner.transform)).toContain('scaleX');
  });

  it('들어올 때 한 번 읽을 말이 있으면 알린다', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    const view = render(header({state: 'idle', label: '허들 시작', onPress: () => {}}));
    view.rerender(header(joined({announce: '허들에 들어왔어요, 4명'})));
    expect(announce).toHaveBeenCalledWith('허들에 들어왔어요, 4명');
    // 인원이 바뀌어도 다시 읽지 않는다.
    view.rerender(header(joined({announce: '허들에 들어왔어요, 5명', count: 5})));
    expect(announce).toHaveBeenCalledTimes(1);
  });
});
