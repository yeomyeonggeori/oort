import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {act, cleanup, fireEvent, render, screen} from './fixtures/darkWorld';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';
import React from 'react';
import {AccessibilityInfo, Animated, Dimensions, NativeModules, StyleSheet} from 'react-native';
import {makeDirectory} from '@momo/core/features/workspace/directory';

import {HEADER_CELL_COUNT_MAX_SCALE} from '../src/design/atoms';
import {
  EASE_OUT,
  HUDDLE_CHIP_REDUCED_MS,
  HUDDLE_CHIP_RETURN_MS,
  HUDDLE_CHIP_SPRING,
  HUDDLE_CHIP_SWELL_MS,
  HUDDLE_CHIP_SWELL_SCALE,
} from '../src/design/motion';
import {ConversationHeader, type HuddleSlot} from '../src/features/conversation/ConversationHeader';
import {chipShowsMicOff, chipText, HuddleChipSlot, type HuddleJoined, type HuddleLink} from '../src/design/HuddleChip';
import {HeaderActionGroup} from '../src/design/HeaderActionGroup';
import {formatHuddleCount, HEADER_PARTS} from '../src/design/headerParts';
import {space} from '../src/design/tokens';
import {CONV} from '../src/features/conversation/convDesign';
import {
  headerRowGeometry,
  huddleChipWidth,
  huddleTransitionPillShift,
} from '../src/features/conversation/headerPill';

// =============================================================================
// #6423 — 폰 대화 머리의 단추 묶음과 허들 칩 (시안 19 U9). 통화 상태는 아직 없다(#2768) — 칩은 속성으로 받는 값으로만 세운다.
// =============================================================================

const WINDOW_BEFORE = Dimensions.get('window');

afterEach(() => {
  cleanup();
  releaseReduceMotion();
  jest.useRealTimers();
  jest.restoreAllMocks();
  Dimensions.set({window: WINDOW_BEFORE, screen: WINDOW_BEFORE});
});

const flatten = (style: unknown) => StyleSheet.flatten(style as never) as Record<string, unknown>;
const DIRECTORY = makeDirectory([]);
/** 참가하면 오른쪽 칸이 헤드폰 칸 하나를 잃고 칩과 그 간격을 얻는다. 뒤로 칸은 그대로라, 이름 알약의 가운데가 그 차이의 반만큼 옮는다. */
const JOIN_SHIFT = (CONV.chipGap + huddleChipWidth({text: '4', micOff: false, fontScale: 1}) - CONV.groupCell) / 2;

type JoinedPatch = {
  count?: number;
  speaking?: boolean;
  micOff?: boolean;
  link?: HuddleLink;
  label?: string;
  announce?: string;
  onOpen?: () => void;
  menu?: HuddleJoined['menu'];
};

const joined = (over: JoinedPatch = {}): HuddleJoined => {
  const base = {
    state: 'joined' as const,
    count: over.count ?? 4,
    label: over.label ?? '허들, 4명',
    announce: over.announce,
    onOpen: over.onOpen ?? (() => {}),
    menu: over.menu ?? {
      title: '허들',
      closeLabel: '허들 메뉴 닫기',
      muteLabel: '마이크 끄기',
      leaveLabel: '나가기',
      onToggleMute: () => {},
      onLeave: () => {},
    },
  };
  const link = over.link ?? 'connected';
  const micOff = over.micOff ?? false;
  if (link === 'connecting' || link === 'listenOnly') {
    return {...base, link, micOff, speaking: false};
  }
  if (micOff) {
    return {...base, link, micOff: true, speaking: false};
  }
  return {...base, link, micOff: false, speaking: over.speaking ?? false};
};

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
  expect(flatten(screen.getByTestId('huddle-chip-slot').props.style)).toMatchObject({marginRight: CONV.chipGap, height: HEADER_PARTS.cellHeight});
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

  it('다시 읽는 중(idle + busy/disabled): 같은 자리 · 같은 폭(132) · 같은 모양을 지키고 누름만 막으며 까닭을 낭독한다 (#6545)', () => {
    const onHuddle = jest.fn();
    const onSearch = jest.fn();
    const onMenu = jest.fn();
    render(
      header(
        {
          state: 'idle',
          label: '허들 다시 확인 중',
          busy: true,
          disabled: true,
          onPress: onHuddle,
        },
        {onOpenSearch: onSearch, onOpenMenu: onMenu},
      ),
    );
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(3 * CONV.groupCell);
    expect(screen.queryByTestId('conversation-huddle-fill')).toBeNull();
    expect(screen.queryByTestId('conversation-huddle-count')).toBeNull();

    const huddleBtn = screen.getByTestId('conversation-huddle');
    expect(huddleBtn.props.accessibilityLabel).toBe('허들 다시 확인 중');
    expect(huddleBtn.props.accessibilityState).toEqual({busy: true, disabled: true});
    expect(huddleBtn.props.onPress).toBeUndefined();

    // 눌림을 보내도 허들만 막히고 옆 칸(찾기 · ⋮)은 그대로 눌린다.
    fireEvent.press(huddleBtn);
    fireEvent.press(screen.getByTestId('conversation-search'));
    fireEvent.press(screen.getByTestId('conversation-menu'));
    expect([onHuddle, onSearch, onMenu].map(f => f.mock.calls.length)).toEqual([0, 1, 1]);

    // 칸 하나(원)에서도 disabled 가 누름을 막고 낭독 상태를 넘긴다.
    const onSingle = jest.fn();
    render(
      <HeaderActionGroup
        actions={[
          {
            key: 'huddle',
            testID: 'only-refreshing',
            label: '허들 다시 확인 중',
            icon: 'headphones',
            busy: true,
            disabled: true,
            onPress: onSingle,
          },
        ]}
      />,
    );
    const single = screen.getByTestId('only-refreshing');
    expect(single.props.accessibilityState).toEqual({busy: true, disabled: true});
    expect(single.props.onPress).toBeUndefined();
    fireEvent.press(single);
    expect(onSingle).not.toHaveBeenCalled();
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
    const countNode = screen.getByTestId('conversation-huddle-count');
    expect(countNode.props.children).toBe('3');
    expect(countNode.props.numberOfLines).toBe(1);
    expect(countNode.props.maxFontSizeMultiplier).toBe(HEADER_CELL_COUNT_MAX_SCALE);
    expect(screen.getByTestId('conversation-huddle').props.accessibilityValue).toEqual({text: '3명 통화 중'});
    fireEvent.press(screen.getByTestId('conversation-huddle'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('칸 하나에 live 가 들어와도 초록 바탕과 수를 그린다', () => {
    render(
      <HeaderActionGroup
        actions={[{key: 'huddle', testID: 'only-live', label: '허들 참가', icon: 'headphones', live: {count: 5}, onPress: () => {}}]}
      />,
    );
    expect(screen.getByTestId('only-live-fill')).toBeTruthy();
    expect(screen.getByTestId('only-live-count').props.children).toBe('5');
    expect(screen.getByTestId('only-live-count').props.maxFontSizeMultiplier).toBe(HEADER_CELL_COUNT_MAX_SCALE);
  });

  it('인원 수 경계 방어: 0 · 음수 · NaN 은 0, 100 이상은 99+, 한 줄 고정', () => {
    expect([
      formatHuddleCount(0),
      formatHuddleCount(-3),
      formatHuddleCount(Number.NaN),
      formatHuddleCount(99),
      formatHuddleCount(100),
      formatHuddleCount(999),
    ]).toEqual(['0', '0', '0', '99', '99+', '99+']);
    const view = render(header(joined({count: 120})));
    const chipCount = screen.getByTestId('huddle-chip-count');
    expect(chipCount.props.children).toBe('99+');
    expect(chipCount.props.numberOfLines).toBe(1);
    view.rerender(header(joined({count: -2})));
    expect(screen.getByTestId('huddle-chip-count').props.children).toBe('0');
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

  it('불가능한 참가 상태 조합(연결 중 · 듣기만 · 마이크 꺼짐 + 말하는 중)은 타입이 막는다', () => {
    const valid = joined({speaking: true});
    const base = {
      state: 'joined' as const,
      count: 4,
      label: valid.label,
      onOpen: valid.onOpen,
      menu: valid.menu,
    };
    // @ts-expect-error 연결 중에는 말하는 중일 수 없다
    const badConnecting: HuddleJoined = {...base, link: 'connecting', micOff: false, speaking: true};
    // @ts-expect-error 듣기만(마이크 거부)에서는 말하는 중일 수 없다
    const badListenOnly: HuddleJoined = {...base, link: 'listenOnly', micOff: false, speaking: true};
    // @ts-expect-error 마이크가 꺼져 있으면 말하는 중일 수 없다
    const badMicOff: HuddleJoined = {...base, link: 'connected', micOff: true, speaking: true};
    expect([badConnecting.link, badListenOnly.link, badMicOff.micOff]).toEqual(['connecting', 'listenOnly', true]);
  });
});

describe('나가는 전환 · 정리 · 연타 (#6423 검수 수리)', () => {
  const openHuddle: HuddleSlot = {state: 'open', label: '허들 참가', value: '3명 통화 중', onPress: () => {}, count: 3};
  const idleHuddle: HuddleSlot = {state: 'idle', label: '허들 시작', onPress: () => {}};
  const setPhone393 = () => {
    const w = {...WINDOW_BEFORE, width: 393, height: 852, fontScale: 1};
    Dimensions.set({window: w, screen: w});
  };

  /**
   * RN Jest 프리셋의 `NativeAnimatedModule.startAnimatingNode` 는 길이를 무시하고 16ms 에 끝나고 `stopAnimation` 도 타이머를 취소하지 않는다.
   * 이 묶음에서는 실제 프레임 길이(80 · 150 · 300ms)와 중단을 그대로 재현해 가짜 타이머로 전환 중·완료·언마운트 정리를 잰다.
   *
   * 함께 iOS Fabric `RCTNativeAnimatedTurboModule` · `RCTPropsAnimatedNode` · `RCTViewComponentView` 의 실제 동작을 흉내 낸다:
   *   · `startAnimatingNode` / `setAnimatedNodeValue` / `stopAnimation` 만 `queueFlushedOperationBlock` 으로 즉시 `updateAnimations` 를
   *     돌려 네이티브 뷰 변환을 갱신한다(Fabric 레이아웃 트랜잭션 `performTransaction` 을 기다리지 않는다).
   *   · `connectAnimatedNodeToView` 는 연결만 하고 `updateAnimations` 를 부르지 않는다(`didMountComponentsWithRootTag`).
   *   · `restoreDefaultValues` 는 Fabric 에서 아무 일도 하지 않는다(`if (_managedByFabric) return`).
   *   · 네이티브가 아직 한 번도 `transform` 을 쓰지 않은 뷰는 Fabric 의 정적 `style.transform` 이 `CALayer.transform` 에
   *     반영되지만, 한 번 네이티브로 쓰인 뒤에는 `RCTViewComponentView` 가 일반 Fabric prop 갱신의 `transform` 을 건너뛰므로
   *     다음 네이티브 갱신 전까지 마지막 네이티브 `translateX` 가 뷰에 그대로 남는다.
   */
  function installTimedNativeAnimated() {
    type Entry = {
      timer: ReturnType<typeof setTimeout>;
      nodeTag: number;
      startedAt: number;
      duration: number;
      fromValue: number;
      toValue: number;
      endCallback: (res: {finished: boolean; value?: number}) => void;
    };
    type NativeNode = {
      type: string;
      value: number;
      config: Record<string, unknown>;
      parents: Set<number>;
      children: Set<number>;
      connectedView: number | null;
    };
    const nodes = new Map<number, NativeNode>();
    // `null` = 아직 네이티브가 `transform` 을 한 번도 쓰지 않음(Fabric 정적 `style.transform` 이 유효).
    let centerNativeTranslateX: number | null = null;
    let centerFlushLog: number[] = [];
    let hasConnectedCenterNode = false;
    let onBeforeEndCallback: (() => void) | null = null;

    const evalNode = (tag: number): number => {
      const node = nodes.get(tag);
      if (!node) return 0;
      if (node.type === 'value') return node.value;
      if (node.type === 'interpolation') {
        const parentTag = [...node.parents][0];
        const raw = parentTag !== undefined ? evalNode(parentTag) : 0;
        const inRange = node.config.inputRange as number[];
        const outRange = node.config.outputRange as number[];
        const left = (node.config.extrapolateLeft ?? 'extend') as string;
        const right = (node.config.extrapolateRight ?? 'extend') as string;
        let x = raw;
        if (x < inRange[0] && left === 'clamp') x = inRange[0];
        if (x > inRange[inRange.length - 1] && right === 'clamp') x = inRange[inRange.length - 1];
        const t = inRange[1] === inRange[0] ? 0 : (x - inRange[0]) / (inRange[1] - inRange[0]);
        return outRange[0] + t * (outRange[1] - outRange[0]);
      }
      if (node.type === 'multiplication') {
        const inputs = node.config.input as number[];
        return inputs.reduce((acc, inputTag) => acc * evalNode(inputTag), 1);
      }
      return node.value;
    };

    const readCenterPropsNode = (node: NativeNode): number | null => {
      if (node.type !== 'props' || node.connectedView === null) return null;
      const propsMap = node.config.props as Record<string, number> | undefined;
      const styleTag = propsMap?.style;
      const styleNode = styleTag !== undefined ? nodes.get(styleTag) : undefined;
      const styleMap = styleNode?.config.style as Record<string, number> | undefined;
      const transformTag = styleMap?.transform;
      const transformNode = transformTag !== undefined ? nodes.get(transformTag) : undefined;
      const transforms = transformNode?.config.transforms as
        | Array<{type: string; property: string; nodeTag?: number; value?: number}>
        | undefined;
      // 가운데 칸(`AnimatedHeaderCenter`)은 `translateX` 한 줄짜리 변환만 갖는다(칩 바깥은 3줄, 칩 안쪽은 `scaleX`).
      if (transforms && transforms.length === 1 && transforms[0].property === 'translateX') {
        const item = transforms[0];
        return item.type === 'animated' && item.nodeTag !== undefined ? evalNode(item.nodeTag) : (item.value ?? 0);
      }
      return null;
    };

    // 실제 `RCTNativeAnimatedNodesManager` 처럼 값이 바뀐 루트 노드에서 도달 가능한 dirty `props` 노드만 갱신한다.
    const flushNativeViewUpdatesFrom = (rootTag: number) => {
      const visited = new Set<number>();
      const queue = [rootTag];
      while (queue.length > 0) {
        const tag = queue.shift()!;
        if (visited.has(tag)) continue;
        visited.add(tag);
        const node = nodes.get(tag);
        if (!node) continue;
        const centerVal = readCenterPropsNode(node);
        if (centerVal !== null) {
          centerNativeTranslateX = centerVal;
          centerFlushLog.push(centerVal);
        }
        for (const childTag of node.children) {
          if (!visited.has(childTag)) queue.push(childTag);
        }
      }
    };

    const pending = new Map<number, Entry>();
    const native = NativeModules.NativeAnimatedModule as {
      createAnimatedNode: jest.Mock;
      connectAnimatedNodes: jest.Mock;
      disconnectAnimatedNodes: jest.Mock;
      connectAnimatedNodeToView: jest.Mock;
      disconnectAnimatedNodeFromView: jest.Mock;
      dropAnimatedNode: jest.Mock;
      setAnimatedNodeValue: jest.Mock;
      startAnimatingNode: jest.Mock;
      stopAnimation: jest.Mock;
    };
    jest.spyOn(native, 'createAnimatedNode').mockImplementation((tag: number, config: Record<string, unknown>) => {
      nodes.set(tag, {
        type: String(config.type ?? ''),
        value: typeof config.value === 'number' ? config.value : 0,
        config,
        parents: new Set(),
        children: new Set(),
        connectedView: null,
      });
    });
    jest.spyOn(native, 'connectAnimatedNodes').mockImplementation((parentTag: number, childTag: number) => {
      nodes.get(parentTag)?.children.add(childTag);
      nodes.get(childTag)?.parents.add(parentTag);
    });
    jest.spyOn(native, 'disconnectAnimatedNodes').mockImplementation((parentTag: number, childTag: number) => {
      nodes.get(parentTag)?.children.delete(childTag);
      nodes.get(childTag)?.parents.delete(parentTag);
    });
    jest.spyOn(native, 'connectAnimatedNodeToView').mockImplementation((nodeTag: number, viewTag: number) => {
      const node = nodes.get(nodeTag);
      if (node) {
        node.connectedView = viewTag;
        if (readCenterPropsNode(node) !== null) hasConnectedCenterNode = true;
      }
    });
    jest.spyOn(native, 'disconnectAnimatedNodeFromView').mockImplementation((nodeTag: number) => {
      const node = nodes.get(nodeTag);
      if (node) node.connectedView = null;
    });
    jest.spyOn(native, 'dropAnimatedNode').mockImplementation((tag: number) => {
      const node = nodes.get(tag);
      if (!node) return;
      for (const p of node.parents) nodes.get(p)?.children.delete(tag);
      for (const c of node.children) nodes.get(c)?.parents.delete(tag);
      nodes.delete(tag);
    });
    jest.spyOn(native, 'setAnimatedNodeValue').mockImplementation((tag: number, value: number) => {
      const node = nodes.get(tag);
      if (node) node.value = value;
      flushNativeViewUpdatesFrom(tag);
    });
    const startSpy = jest
      .spyOn(native, 'startAnimatingNode')
      .mockImplementation((id: number, nodeTag: number, config: {type?: string; frames?: number[]; toValue?: number}, cb) => {
        const duration =
          config.type === 'frames' && Array.isArray(config.frames)
            ? Math.round((config.frames.length - 1) * (1000 / 60))
            : 325;
        const toValue = typeof config.toValue === 'number' ? config.toValue : 0;
        const fromValue = nodes.get(nodeTag)?.value ?? 0;
        const startedAt = Date.now();
        const timer = setTimeout(() => {
          pending.delete(id);
          const node = nodes.get(nodeTag);
          if (node) node.value = toValue;
          flushNativeViewUpdatesFrom(nodeTag);
          onBeforeEndCallback?.();
          cb({finished: true, value: toValue});
        }, duration);
        pending.set(id, {timer, nodeTag, startedAt, duration, fromValue, toValue, endCallback: cb});
      });
    const stopSpy = jest.spyOn(native, 'stopAnimation').mockImplementation((id: number) => {
      const entry = pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(id);
      const ratio = entry.duration > 0 ? Math.min(1, Math.max(0, (Date.now() - entry.startedAt) / entry.duration)) : 1;
      const cur = entry.fromValue + (entry.toValue - entry.fromValue) * ratio;
      const node = nodes.get(entry.nodeTag);
      if (node) node.value = cur;
      flushNativeViewUpdatesFrom(entry.nodeTag);
      entry.endCallback({finished: false, value: cur});
    });
    return {
      startSpy,
      stopSpy,
      pending,
      /**
       * 현재 `CALayer.transform.translateX`. 네이티브가 한 번도 쓰지 않은 뷰는 Fabric 정적 `jsFallback` 을 쓰고,
       * 한 번 네이티브가 쓴 뒤에는 다음 네이티브 갱신 전까지 마지막 네이티브 값이 유지된다.
       */
      getCenterNativeTranslateX: (jsFallback: number = 0) => centerNativeTranslateX ?? jsFallback,
      hasConnectedCenterNode: () => hasConnectedCenterNode,
      drainCenterFlushLog: () => {
        const out = centerFlushLog;
        centerFlushLog = [];
        return out;
      },
      setOnBeforeEndCallback: (fn: (() => void) | null) => {
        onBeforeEndCallback = fn;
      },
      resetCenterNativeTranslateX: () => {
        centerNativeTranslateX = null;
        centerFlushLog = [];
        hasConnectedCenterNode = false;
        onBeforeEndCallback = null;
      },
    };
  }

  it('① 참가 → 열림/쉼 전환 동안 묶음에 헤드폰 칸이 서지 않고 오른쪽 칸 폭이 줄지 않으며, 300ms 끝나면 한꺼번에 바뀐다', async () => {
    jest.useFakeTimers();
    installTimedNativeAnimated();
    setPhone393();
    await setReduceMotion(false);

    for (const next of [openHuddle, idleHuddle, undefined] as const) {
      const view = render(header(joined(), {memberCount: '6명'}));
      const chipW = flatten(screen.getByTestId('huddle-chip-slot').props.style).width as number;
      const joinedEndW = 2 * CONV.groupCell + CONV.chipGap + chipW;
      const joinedStartW = flatten(screen.getByTestId('conversation-header-start').props.style).width;
      expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(joinedEndW);

      view.rerender(header(next, {memberCount: '6명'}));

      // 전환 시작(0ms) · 중간(80ms · 150ms) · 직전(299ms): 칩이 남아 있는 동안 묶음 헤드폰 칸이 동시에 서지 않고 오른쪽·왼쪽 칸 폭도 유지된다.
      for (const stepMs of [0, 80, 70, 149]) {
        if (stepMs > 0) {
          act(() => {
            jest.advanceTimersByTime(stepMs);
          });
        }
        expect(screen.queryByTestId('conversation-huddle')).toBeNull();
        expect(screen.getByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeTruthy();
        expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(joinedEndW);
        expect(flatten(screen.getByTestId('conversation-header-start').props.style).width).toBe(joinedStartW);
      }

      // 300ms 에 칩이 묶음 칸에 붙는 순간 한꺼번에 칩을 걷고 묶음 헤드폰 칸과 폭을 되돌린다.
      act(() => {
        jest.advanceTimersByTime(1);
      });
      expect(screen.queryByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeNull();
      if (next === undefined) {
        expect(screen.queryByTestId('conversation-huddle')).toBeNull();
        expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(2 * CONV.groupCell);
      } else {
        expect(screen.getByTestId('conversation-huddle')).toBeTruthy();
        expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(3 * CONV.groupCell);
      }
      view.unmount();
    }
  });

  it('①-b 움직임 줄이기에서도 150ms 동안 묶음 헤드폰과 동시 노출이 없고 끝나면 한꺼번에 바뀐다', async () => {
    jest.useFakeTimers();
    installTimedNativeAnimated();
    setPhone393();
    await setReduceMotion(true);

    const view = render(header(joined(), {memberCount: '6명'}));
    const chipW = flatten(screen.getByTestId('huddle-chip-slot').props.style).width as number;
    const joinedEndW = 2 * CONV.groupCell + CONV.chipGap + chipW;

    view.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_REDUCED_MS - 1);
    });
    expect(screen.queryByTestId('conversation-huddle')).toBeNull();
    expect(screen.getByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeTruthy();
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(joinedEndW);

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeNull();
    expect(screen.getByTestId('conversation-huddle')).toBeTruthy();
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(3 * CONV.groupCell);
  });

  it('② 나가는 동안 칩은 눌리지 않고 낭독기에도 숨으며, 헤드폰이 낭독기에 두 번 읽히지 않는다', async () => {
    jest.useFakeTimers();
    installTimedNativeAnimated();
    await setReduceMotion(false);
    const onOpen = jest.fn();
    const onToggleMute = jest.fn();
    const onLeave = jest.fn();
    const active = joined({
      onOpen,
      menu: {
        title: '허들',
        closeLabel: '허들 메뉴 닫기',
        muteLabel: '마이크 끄기',
        leaveLabel: '나가기',
        onToggleMute,
        onLeave,
      },
    });
    const view = render(header(active));
    view.rerender(header(openHuddle));

    // 나가는 동안 기본 쿼리(숨은 요소 제외)에서는 칩도 묶음 헤드폰도 보이지 않아 중복 낭독이 0이다.
    expect(screen.queryByTestId('huddle-chip')).toBeNull();
    expect(screen.queryByTestId('conversation-huddle')).toBeNull();

    const slot = screen.getByTestId('huddle-chip-slot', {includeHiddenElements: true});
    expect(slot.props.pointerEvents).toBe('none');
    expect(slot.props.accessibilityElementsHidden).toBe(true);
    expect(slot.props.importantForAccessibility).toBe('no-hide-descendants');

    const chip = screen.getByTestId('huddle-chip', {includeHiddenElements: true});
    expect(chip.props.accessibilityState).toEqual({disabled: true});
    expect(chip.props.accessible).toBe(false);
    expect(chip.props.accessibilityActions).toBeUndefined();

    // 누름 · 길게 누름 · 낭독 동작 모두 막힌다.
    fireEvent.press(chip);
    fireEvent(chip, 'longPress');
    fireEvent(chip, 'accessibilityAction', {nativeEvent: {actionName: 'mute'}});
    fireEvent(chip, 'accessibilityAction', {nativeEvent: {actionName: 'leave'}});
    expect(onOpen).not.toHaveBeenCalled();
    expect(onToggleMute).not.toHaveBeenCalled();
    expect(onLeave).not.toHaveBeenCalled();
    expect(screen.queryByTestId('huddle-chip-menu')).toBeNull();

    // 전환 완료 뒤에는 묶음 헤드폰 하나만 낭독에 남는다.
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_RETURN_MS);
    });
    expect(screen.queryByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeNull();
    expect(screen.getAllByTestId('conversation-huddle')).toHaveLength(1);
  });

  it('③ 참가 직후 부풂 80ms 구간에서 바로 나가면 부풂이 0으로 돌아오고 빈 유리 칩이 남지 않는다', async () => {
    jest.useFakeTimers();
    installTimedNativeAnimated();
    await setReduceMotion(false);
    const progress = new Animated.Value(0);
    const onExitComplete = jest.fn();

    const view = render(
      <HuddleChipSlot huddle={null} width={null} onExitComplete={onExitComplete} progress={progress} />,
    );
    // 참가 → 80ms 부풂 구간 시작.
    view.rerender(<HuddleChipSlot huddle={joined()} width={52} onExitComplete={onExitComplete} progress={progress} />);
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS / 2);
    });
    // 부풂 도중(40ms) 바로 퇴장.
    view.rerender(<HuddleChipSlot huddle={null} width={null} onExitComplete={onExitComplete} progress={progress} />);

    // 빈 유리 칩이 300ms 남지 않고 즉시 정리된다.
    expect(screen.queryByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeNull();
    expect(onExitComplete).toHaveBeenCalledTimes(1);
    expect((progress as unknown as {__getValue: () => number}).__getValue()).toBe(0);

    // 다시 참가했을 때 부풂(scale)과 내용이 초기값에서 깨끗하게 시작한다(이전 부풂 잔류 0).
    view.rerender(<HuddleChipSlot huddle={joined()} width={52} onExitComplete={onExitComplete} progress={progress} />);
    const slotStyle = flatten(screen.getByTestId('huddle-chip-slot').props.style);
    const transforms = slotStyle.transform as Array<Record<string, unknown>>;
    const scaleEntry = transforms.find(t => 'scale' in t)?.scale as {__getValue?: () => number} | number;
    const scaleVal = typeof scaleEntry === 'number' ? scaleEntry : scaleEntry?.__getValue?.();
    expect(scaleVal).toBeCloseTo(1, 3);
    view.unmount();

    // ConversationHeader 에서도 부풂 중 퇴장 시 묶음 헤드폰과 폭이 즉시 복귀한다.
    const hdr = render(header(openHuddle));
    hdr.rerender(header(joined()));
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS / 2);
    });
    hdr.rerender(header(openHuddle));
    expect(screen.queryByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeNull();
    expect(screen.getByTestId('conversation-huddle')).toBeTruthy();
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(3 * CONV.groupCell);
  });

  it('④ 언마운트 시 도는 애니메이션을 멈추고 언마운트 뒤 완료 콜백이 상태를 바꾸지 않는다', async () => {
    jest.useFakeTimers();
    const {pending} = installTimedNativeAnimated();
    await setReduceMotion(false);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const stopSpies: jest.Mock[] = [];
    const lateCallbacks: Array<(res: {finished: boolean}) => void> = [];
    const origParallel = Animated.parallel;
    jest.spyOn(Animated, 'parallel').mockImplementation((...args) => {
      const composite = origParallel(...args);
      const origStart = composite.start.bind(composite);
      composite.start = cb => {
        if (cb) lateCallbacks.push(cb);
        origStart(cb);
      };
      const stopSpy = jest.fn(composite.stop.bind(composite));
      composite.stop = stopSpy;
      stopSpies.push(stopSpy);
      return composite;
    });

    const onExitComplete = jest.fn();
    const view = render(<HuddleChipSlot huddle={joined()} width={52} onExitComplete={onExitComplete} />);
    // 퇴장(300ms)을 시작하고 중간(100ms)에 언마운트.
    view.rerender(<HuddleChipSlot huddle={null} width={null} onExitComplete={onExitComplete} />);
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(stopSpies.length).toBeGreaterThanOrEqual(1);
    expect(pending.size).toBeGreaterThan(0);
    view.unmount();
    expect(stopSpies[stopSpies.length - 1]).toHaveBeenCalledTimes(1);
    expect(pending.size).toBe(0);

    // 언마운트 뒤 시간이 흐르거나 늦은 네이티브 완료 콜백({finished: true})이 도착해도 상태 갱신 · 콜백이 0건이다.
    act(() => {
      jest.advanceTimersByTime(1000);
      lateCallbacks.forEach(cb => cb({finished: true}));
    });
    expect(onExitComplete).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('④-b 허들 없는 머리를 세웠다 걷으면 남는 시계가 0이다', async () => {
    await setReduceMotion(false);
    jest.useFakeTimers();
    const view = render(header(undefined));
    view.unmount();
    // 허들 값이 없을 때는 Animated.View · HuddleChipSlot 을 세우지 않아, 마이크로태스크를 비우지 않아도 곧바로 0이다.
    expect(jest.getTimerCount()).toBe(0);
  });

  it('④-c 참가 중 머리를 세웠다 걷으면(정지 · 부풂 중 · 퇴장 중) 남는 시계가 0이다', async () => {
    await setReduceMotion(false);
    jest.useFakeTimers();
    installTimedNativeAnimated();
    setPhone393();

    // 1) 정지한 참가 중 머리 언마운트.
    const steady = render(header(joined(), {memberCount: '6명'}));
    steady.unmount();
    // RN Animated.View 언마운트가 남기는 detach queueMicrotask 만 비운다(시계는 1ms 도 흘리지 않는다).
    jest.runAllTicks();
    expect(jest.getTimerCount()).toBe(0);

    // 2) 진입 부풂 80ms 구간(swellTimerRef + 애니메이션 모두 가동 중)에서 언마운트.
    const entering = render(header(openHuddle, {memberCount: '6명'}));
    entering.rerender(header(joined(), {memberCount: '6명'}));
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS / 2);
    });
    expect(jest.getTimerCount()).toBeGreaterThan(0);
    entering.unmount();
    jest.runAllTicks();
    expect(jest.getTimerCount()).toBe(0);

    // 3) 퇴장 300ms 구간 도중 언마운트.
    const leaving = render(header(joined(), {memberCount: '6명'}));
    leaving.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(jest.getTimerCount()).toBeGreaterThan(0);
    leaving.unmount();
    jest.runAllTicks();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('⑤ 참가 ↔ 퇴장을 빠르게 오가도 끝 상태가 마지막 값과 같고 빈 칩이 남지 않는다', async () => {
    jest.useFakeTimers();
    installTimedNativeAnimated();
    setPhone393();
    await setReduceMotion(false);

    // 1) 열림으로 끝나는 연타: open → joined → (30ms) open → (20ms) joined → (120ms) open → (60ms) joined → (100ms) open
    const viewA = render(header(openHuddle, {memberCount: '6명'}));
    viewA.rerender(header(joined(), {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(30));
    viewA.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(20));
    viewA.rerender(header(joined(), {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(120));
    viewA.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(60));
    viewA.rerender(header(joined(), {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(100));
    viewA.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(HUDDLE_CHIP_RETURN_MS + 200));

    expect(screen.queryByTestId('huddle-chip-slot', {includeHiddenElements: true})).toBeNull();
    expect(screen.getByTestId('conversation-huddle')).toBeTruthy();
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(3 * CONV.groupCell);
    viewA.unmount();

    // 2) 참가로 끝나는 연타(특히 퇴장 도중 재참가): joined → (100ms 퇴장 중) joined → 안정화
    const viewB = render(header(joined(), {memberCount: '6명'}));
    const chipW = flatten(screen.getByTestId('huddle-chip-slot').props.style).width as number;
    viewB.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(100));
    viewB.rerender(header(joined({count: 7}), {memberCount: '6명'}));
    act(() => jest.advanceTimersByTime(600));

    expect(screen.queryByTestId('conversation-huddle')).toBeNull();
    const chip = screen.getByTestId('huddle-chip');
    expect(chip.props.accessibilityState).not.toEqual({disabled: true});
    expect(chip.props.accessible).toBe(true);
    expect(screen.getByTestId('huddle-chip-count').props.children).toBe('7');
    expect(flatten(screen.getByTestId('conversation-header-end').props.style).width).toBe(
      2 * CONV.groupCell + CONV.chipGap + chipW,
    );
    const bodyOpacity = flatten(screen.getByTestId('huddle-chip-body').props.style).opacity as {__getValue?: () => number} | number;
    const opacityVal = typeof bodyOpacity === 'number' ? bodyOpacity : bodyOpacity?.__getValue?.();
    expect(opacityVal).toBeCloseTo(1, 2);
  });

  it('⑥ 나가는 움직임 · 들어오는 움직임이 끝난 뒤 가운데 칸 변환값(JS · 네이티브)과 배치가 처음부터 그린 머리와 0pt 로 같다', async () => {
    jest.useFakeTimers();
    const nativeAnim = installTimedNativeAnimated();
    setPhone393();
    await setReduceMotion(false);

    const readCenterLayoutLeft = (): number => {
      const style = flatten(screen.getByTestId('conversation-header-center').props.style);
      return typeof style.left === 'number' ? style.left : 0;
    };

    const readCenterJsTranslateX = (): number => {
      const style = flatten(screen.getByTestId('conversation-header-center').props.style);
      const transforms = style.transform as Array<{translateX?: {__getValue?: () => number} | number}> | undefined;
      if (!transforms) return 0;
      const entry = transforms.find(t => 'translateX' in t)?.translateX;
      if (typeof entry === 'number') return entry;
      return entry?.__getValue?.() ?? 0;
    };

    const snapshotHeader = (chipWidth: number | null, groupCells: number) => {
      const startWidth = flatten(screen.getByTestId('conversation-header-start').props.style).width as number;
      const endWidth = flatten(screen.getByTestId('conversation-header-end').props.style).width as number;
      const showSecondary = screen.queryByTestId('conversation-member-count') !== null;
      const layoutLeft = readCenterLayoutLeft();
      const jsTranslateX = readCenterJsTranslateX();
      const nativeTranslateX = nativeAnim.getCenterNativeTranslateX(jsTranslateX);
      const baseGeo = headerRowGeometry({
        name: '디자인',
        secondary: '6명',
        leading: CONV.titleGlyph,
        windowWidth: 393,
        fontScale: 1,
        groupCells,
        chipWidth,
      });
      return {
        startWidth,
        endWidth,
        showSecondary,
        jsOffsetX: layoutLeft + jsTranslateX,
        nativeOffsetX: layoutLeft + nativeTranslateX,
        visualPillX: baseGeo.pill.x + layoutLeft + nativeTranslateX,
        pillWidth: baseGeo.pill.width,
        groupX: baseGeo.group.x,
        groupWidth: baseGeo.group.width,
      };
    };

    const chipW = huddleChipWidth({text: '4', micOff: false, fontScale: 1});

    // 1) 나가는 쪽: 참가 → 열림 / 쉼으로 바뀌어 300ms 퇴장이 끝난 뒤 = 처음부터 열림 / 쉼으로 그린 머리.
    for (const rest of [openHuddle, idleHuddle] as const) {
      nativeAnim.resetCenterNativeTranslateX();
      const staticView = render(header(rest, {memberCount: '6명'}));
      const expected = snapshotHeader(null, 3);
      staticView.unmount();

      nativeAnim.resetCenterNativeTranslateX();
      const leaving = render(header(joined(), {memberCount: '6명'}));
      leaving.rerender(header(rest, {memberCount: '6명'}));
      act(() => {
        jest.advanceTimersByTime(HUDDLE_CHIP_RETURN_MS);
      });
      const actual = snapshotHeader(null, 3);
      expect(actual).toEqual(expected);
      expect(actual.jsOffsetX).toBe(0);
      expect(actual.nativeOffsetX).toBe(0);
      leaving.unmount();
    }

    // 2) 들어오는 쪽: 열림 / 쉼 → 참가로 바뀌어 부풂(80ms) + 스프링이 끝난 뒤 = 처음부터 참가 중으로 그린 머리.
    for (const startSlot of [openHuddle, idleHuddle] as const) {
      nativeAnim.resetCenterNativeTranslateX();
      const staticJoined = render(header(joined(), {memberCount: '6명'}));
      const expected = snapshotHeader(chipW, 2);
      staticJoined.unmount();

      nativeAnim.resetCenterNativeTranslateX();
      const entering = render(header(startSlot, {memberCount: '6명'}));
      entering.rerender(header(joined(), {memberCount: '6명'}));
      act(() => {
        jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS + 500);
      });
      const actual = snapshotHeader(chipW, 2);
      expect(actual).toEqual(expected);
      expect(actual.jsOffsetX).toBe(0);
      expect(actual.nativeOffsetX).toBe(0);
      entering.unmount();
    }

    // 3) 왕복(열림 → 참가 → 열림 → 재참가): 나간 뒤 0pt 로 돌아오고, 다시 들어올 때 0ms 에 보정(`JOIN_SHIFT`)이 다시 걸리며 끝난 뒤 0pt.
    nativeAnim.resetCenterNativeTranslateX();
    const roundTrip = render(header(openHuddle, {memberCount: '6명'}));
    const staticOpen = snapshotHeader(null, 3);

    roundTrip.rerender(header(joined(), {memberCount: '6명'}));
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS + 500);
    });
    expect(readCenterLayoutLeft() + nativeAnim.getCenterNativeTranslateX(readCenterJsTranslateX())).toBe(0);

    roundTrip.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_RETURN_MS);
    });
    expect(snapshotHeader(null, 3)).toEqual(staticOpen);

    roundTrip.rerender(header(joined(), {memberCount: '6명'}));
    expect(readCenterLayoutLeft() + readCenterJsTranslateX()).toBe(JOIN_SHIFT);
    expect(readCenterLayoutLeft() + nativeAnim.getCenterNativeTranslateX(readCenterJsTranslateX())).toBe(JOIN_SHIFT);
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS + 500);
    });
    expect(readCenterLayoutLeft() + readCenterJsTranslateX()).toBe(0);
    expect(readCenterLayoutLeft() + nativeAnim.getCenterNativeTranslateX(readCenterJsTranslateX())).toBe(0);
    roundTrip.unmount();
  });

  it('⑦ 첫 참가 · 두 번째 참가 · 왕복 두 번에서 배치(칸 폭)와 네이티브 값이 어느 순서로 반영돼도 이름 알약이 시작 자리를 넘지 않는다 (#6448)', async () => {
    jest.useFakeTimers();
    const nativeAnim = installTimedNativeAnimated();
    setPhone393();
    await setReduceMotion(false);

    const chipW = huddleChipWidth({text: '4', micOff: false, fontScale: 1});

    const readCenterState = (chipWidth: number | null, groupCells: number) => {
      const style = flatten(screen.getByTestId('conversation-header-center').props.style);
      const layoutLeft = typeof style.left === 'number' ? style.left : 0;
      const transforms = style.transform as Array<{translateX?: {__getValue?: () => number} | number}> | undefined;
      const txEntry = transforms?.find(t => 'translateX' in t)?.translateX;
      const jsTranslateX = typeof txEntry === 'number' ? txEntry : (txEntry?.__getValue?.() ?? 0);
      const nativeTranslateX = nativeAnim.getCenterNativeTranslateX(jsTranslateX);
      const baseGeo = headerRowGeometry({
        name: '디자인',
        secondary: '6명',
        leading: CONV.titleGlyph,
        windowWidth: 393,
        fontScale: 1,
        groupCells,
        chipWidth,
      });
      return {
        layoutPillX: baseGeo.pill.x + layoutLeft,
        jsTranslateX,
        nativeTranslateX,
        visualPillX: baseGeo.pill.x + layoutLeft + nativeTranslateX,
      };
    };

    /**
     * iOS Fabric 에서는 레이아웃 트랜잭션(`endWidth` · `left`)과 `NativeAnimatedModule.setAnimatedNodeValue` 의
     * 즉시 플러시(`queueFlushedOperationBlock`)가 서로 다른 프레임에 도착할 수 있다.
     * 전환 중 가능한 세 순서(네이티브 먼저 · 배치 먼저 · 둘 다 반영)의 시각 x 를 모두 잰다.
     */
    const measureOrderingFrames = (
      prev: {layoutPillX: number; nativeTranslateX: number},
      runTransition: () => void,
      nextArgs: {chipWidth: number | null; groupCells: number},
    ) => {
      nativeAnim.drainCenterFlushLog();
      runTransition();
      const flushed = nativeAnim.drainCenterFlushLog();
      const next = readCenterState(nextArgs.chipWidth, nextArgs.groupCells);
      const nativeFirstXs = flushed.map(tx => prev.layoutPillX + tx);
      const layoutFirstX = next.layoutPillX + prev.nativeTranslateX;
      const settledX = next.visualPillX;
      return {next, nativeFirstXs, layoutFirstX, settledX, allXs: [...nativeFirstXs, layoutFirstX, settledX]};
    };

    const view = render(header(openHuddle, {memberCount: '6명'}));
    expect(nativeAnim.hasConnectedCenterNode()).toBe(true);
    const openBaseline = readCenterState(null, 3);
    const startPillX = openBaseline.visualPillX;

    // 정적 기준(참가 중)도 미리 잰다.
    nativeAnim.resetCenterNativeTranslateX();
    const staticJoinedView = render(header(joined(), {memberCount: '6명'}));
    const staticJoinedX = readCenterState(chipW, 2).visualPillX;
    staticJoinedView.unmount();

    // 다시 깨끗한 첫 실행 상태로 시작해 열림 · 쉼 각각의 첫 참가 + 왕복 두 번(첫 참가 → 1차 나감 → 두 번째 참가 → 2차 나감)을 잰다.
    view.unmount();
    for (const restSlot of [openHuddle, idleHuddle] as const) {
      nativeAnim.resetCenterNativeTranslateX();
      const fresh = render(header(restSlot, {memberCount: '6명'}));
      expect(nativeAnim.hasConnectedCenterNode()).toBe(true);
      let current = readCenterState(null, 3);
      expect(current.visualPillX).toBeCloseTo(startPillX, 4);

      for (let cycle = 1; cycle <= 2; cycle++) {
        // 진입 0ms(첫 참가 · 두 번째 참가): 네이티브 먼저 / 배치 먼저 / 둘 다 반영 어느 프레임에서도 시작 자리를 넘지 않고(튐 0) 0pt 로 이어진다.
        const enterStart = measureOrderingFrames(
          current,
          () => {
            fresh.rerender(header(joined(), {memberCount: '6명'}));
          },
          {chipWidth: chipW, groupCells: 2},
        );
        for (const x of enterStart.allXs) {
          expect(x).toBeLessThanOrEqual(startPillX + 0.001);
          expect(x).toBeCloseTo(startPillX, 4);
        }

        // 부풂(80ms) + 스프링 완료 뒤 정적 참가 자리와 일치한다.
        act(() => {
          jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS + 500);
        });
        current = readCenterState(chipW, 2);
        expect(current.visualPillX).toBeCloseTo(staticJoinedX, 4);
        expect(current.visualPillX).toBeLessThanOrEqual(startPillX + 0.001);

        // 퇴장 시작 → 300ms 완료: 실제 iOS `stepAnimations` 는 마지막 프레임(progress=0)을 먼저 `CALayer` 에 반영한 뒤
        // JS 완료 콜백(`finishExit` → `onExitComplete` → 배치 복귀)을 부른다. 그 시점의 네이티브 값 기준으로
        // 배치 복귀와 네이티브 플러시가 어느 순서로 들어가도 +8pt 도 -8pt 도 튀지 않고 정적 열림 자리와 같다.
        fresh.rerender(header(restSlot, {memberCount: '6명'}));
        act(() => {
          jest.advanceTimersByTime(HUDDLE_CHIP_RETURN_MS - 1);
        });
        const justBeforeDock = readCenterState(chipW, 2);
        let preCommitNativeTx = justBeforeDock.nativeTranslateX;
        nativeAnim.setOnBeforeEndCallback(() => {
          preCommitNativeTx = nativeAnim.getCenterNativeTranslateX(justBeforeDock.jsTranslateX);
          nativeAnim.drainCenterFlushLog();
        });
        act(() => {
          jest.advanceTimersByTime(1);
        });
        nativeAnim.setOnBeforeEndCallback(null);
        const exitFlushed = nativeAnim.drainCenterFlushLog();
        const afterExit = readCenterState(null, 3);
        const exitAllXs = [
          ...exitFlushed.map(tx => justBeforeDock.layoutPillX + tx),
          afterExit.layoutPillX + preCommitNativeTx,
          afterExit.visualPillX,
        ];
        for (const x of exitAllXs) {
          expect(x).toBeLessThanOrEqual(startPillX + 0.001);
          expect(x).toBeCloseTo(startPillX, 4);
        }
        current = afterExit;
        expect(current.visualPillX).toBeCloseTo(startPillX, 4);
      }

      // 참가 완료 상태에서 긴 이름(말줄임, pillShift=0)으로 바뀌어도 네이티브 -8 이 굳지 않고 0 으로 돌아온다.
      fresh.rerender(header(joined(), {memberCount: '6명'}));
      act(() => {
        jest.advanceTimersByTime(HUDDLE_CHIP_SWELL_MS + 500);
      });
      fresh.rerender(header(joined(), {title: 'agent-lab-platform-engineering-oncall', memberCount: '6명'}));
      const longCenterStyle = flatten(screen.getByTestId('conversation-header-center').props.style);
      expect(typeof longCenterStyle.left === 'number' ? longCenterStyle.left : 0).toBe(0);
      expect(nativeAnim.getCenterNativeTranslateX() + 0).toBe(0);

      fresh.unmount();
    }

    // 움직임 줄이기 ON 에서도 첫 참가 · 나감 완료의 모든 순서에서 시작 자리를 넘지 않고 끝 자리가 정적과 같다.
    await setReduceMotion(true);
    nativeAnim.resetCenterNativeTranslateX();
    const reduced = render(header(openHuddle, {memberCount: '6명'}));
    let reducedCur = readCenterState(null, 3);
    expect(reducedCur.visualPillX).toBeCloseTo(startPillX, 4);
    const reducedEnter = measureOrderingFrames(
      reducedCur,
      () => {
        reduced.rerender(header(joined(), {memberCount: '6명'}));
      },
      {chipWidth: chipW, groupCells: 2},
    );
    for (const x of reducedEnter.allXs) {
      expect(x).toBeLessThanOrEqual(startPillX + 0.001);
    }
    expect(reducedEnter.settledX).toBeCloseTo(staticJoinedX, 4);
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_REDUCED_MS);
    });
    reducedCur = readCenterState(chipW, 2);
    reduced.rerender(header(openHuddle, {memberCount: '6명'}));
    act(() => {
      jest.advanceTimersByTime(HUDDLE_CHIP_REDUCED_MS - 1);
    });
    const reducedExit = measureOrderingFrames(
      readCenterState(chipW, 2),
      () => {
        act(() => {
          jest.advanceTimersByTime(1);
        });
      },
      {chipWidth: null, groupCells: 3},
    );
    for (const x of reducedExit.allXs) {
      expect(x).toBeLessThanOrEqual(startPillX + 0.001);
    }
    expect(reducedExit.settledX).toBeCloseTo(startPillX, 4);
    reduced.unmount();
  });
});

describe('전환 기하 — 0 · 80 · 150 · 300ms 겹침 0 과 연속성(순수 함수)', () => {
  const cases = [
    {label: '393 짧은 이름(디자인 6명)', windowWidth: 393, name: '디자인', secondary: '6명', micOff: false},
    {label: '393 짧은 이름 + 마이크 꺼짐', windowWidth: 393, name: '디자인', secondary: '6명', micOff: true},
    {label: '375 짧은 이름(디자인 6명)', windowWidth: 375, name: '디자인', secondary: '6명', micOff: false},
    {label: '430 짧은 이름(보조 글 없음)', windowWidth: 430, name: '디자인', secondary: null, micOff: false},
    {label: '393 긴 이름(말줄임)', windowWidth: 393, name: 'agent-lab-platform-engineering-oncall', secondary: '6명', micOff: false},
  ] as const;

  it.each(cases)('나가는 전환 0 · 80 · 150 · 300ms 모든 시점에서 알약 · 칩 · 묶음 겹침 0 — $label', ({
    windowWidth,
    name,
    secondary,
    micOff,
  }) => {
    const chipW = huddleChipWidth({text: '4', micOff, fontScale: 1});
    const pillShift = huddleTransitionPillShift({
      name,
      secondary,
      leading: CONV.titleGlyph,
      windowWidth,
      fontScale: 1,
      groupCells: 2,
      chipWidth: chipW,
      hasRestHuddleCell: true,
    });

    const frames = [0, 80, 150, 300].map(ms => {
      const progress = 1 - EASE_OUT(ms / HUDDLE_CHIP_RETURN_MS);
      return {
        ms,
        progress,
        geo: headerRowGeometry({
          name,
          secondary,
          leading: CONV.titleGlyph,
          windowWidth,
          fontScale: 1,
          groupCells: 2,
          chipWidth: chipW,
          progress,
          pillShift,
        }),
      };
    });

    for (const {geo} of frames) {
      expect(geo.chip).not.toBeNull();
      // 뒤로 칸과 알약 겹침 0, 알약과 칩 겹침 0(최소 headGap 이상), 칩과 묶음 겹침 0.
      expect(geo.pill.x).toBeGreaterThanOrEqual(geo.back.right + CONV.headGap - 0.01);
      expect(geo.pill.right).toBeLessThanOrEqual(geo.chip!.x - CONV.headGap + 0.01);
      expect(geo.chip!.right).toBeLessThanOrEqual(geo.group.x + 0.01);
      // 칩이 오른쪽 칸(묶음 + 간격 + 칩) 바깥으로 왼쪽 넘침 0.
      expect(geo.chip!.x).toBeGreaterThanOrEqual(geo.group.x - CONV.chipGap - chipW - 0.01);
    }

    // 300ms 도킹 순간 칩은 3칸 묶음의 첫 칸(헤드폰 칸)과 x · 폭이 0pt 오차로 일치한다.
    const atDock = frames[3].geo;
    const afterDock = headerRowGeometry({
      name,
      secondary,
      leading: CONV.titleGlyph,
      windowWidth,
      fontScale: 1,
      groupCells: 3,
      chipWidth: null,
    });
    expect(atDock.chip!.x).toBeCloseTo(afterDock.group.x, 4);
    expect(atDock.chip!.width).toBeCloseTo(CONV.groupCell, 4);
    expect(atDock.chip!.right).toBeCloseTo(afterDock.group.x + CONV.groupCell, 4);

    // 알약이 잘리지 않는 경우(pillShift > 0), 도킹 직전과 직후 알약의 x 가 0pt 로 이어져 튐이 없다.
    if (pillShift > 0) {
      expect(atDock.pill.x).toBeCloseTo(afterDock.pill.x, 4);
    }
  });

  it('들어오는 전환 0ms(부풂 중)에도 393 「디자인 6명」 알약이 튀지 않고 0pt 로 이어진다', () => {
    const chipW = huddleChipWidth({text: '4', micOff: false, fontScale: 1});
    const beforeJoin = headerRowGeometry({
      name: '디자인',
      secondary: '6명',
      leading: CONV.titleGlyph,
      windowWidth: 393,
      fontScale: 1,
      groupCells: 3,
      chipWidth: null,
    });
    const pillShift = huddleTransitionPillShift({
      name: '디자인',
      secondary: '6명',
      leading: CONV.titleGlyph,
      windowWidth: 393,
      fontScale: 1,
      groupCells: 2,
      chipWidth: chipW,
      hasRestHuddleCell: true,
    });
    expect(pillShift).toBe(JOIN_SHIFT);
    // 부풂 끝(80ms, progress=0, swell=1)에서도 알약 x 는 참가 전과 같고 부푼 칩과 겹치지 않는다.
    const atSwellPeak = headerRowGeometry({
      name: '디자인',
      secondary: '6명',
      leading: CONV.titleGlyph,
      windowWidth: 393,
      fontScale: 1,
      groupCells: 2,
      chipWidth: chipW,
      progress: 0,
      swell: 1,
      swellScale: HUDDLE_CHIP_SWELL_SCALE,
      pillShift,
    });
    expect(atSwellPeak.pill.x).toBeCloseTo(beforeJoin.pill.x, 4);
    expect(atSwellPeak.pill.right).toBeLessThan(atSwellPeak.chip!.x);
  });

  it('ConversationHeader 가운데 칸이 진입 0ms 에 보정으로 튐을 닫고, 긴 이름·동작 줄이기에는 보정을 걸지 않는다', async () => {
    jest.useFakeTimers();
    const w = {...WINDOW_BEFORE, width: 393, height: 852, fontScale: 1};
    Dimensions.set({window: w, screen: w});
    await setReduceMotion(false);

    const centerOffsetX = () => {
      const style = flatten(screen.getByTestId('conversation-header-center').props.style);
      const layoutLeft = typeof style.left === 'number' ? style.left : 0;
      const transforms = style.transform as
        | Array<{translateX?: {__getValue?: () => number} | number}>
        | undefined;
      const tx = transforms?.[0]?.translateX;
      const txVal = typeof tx === 'number' ? tx : (tx?.__getValue?.() ?? 0);
      return layoutLeft + txVal;
    };

    const openSlot: HuddleSlot = {state: 'open', label: '허들 참가', value: '3명 통화 중', onPress: () => {}, count: 3};
    const view = render(header(openSlot, {memberCount: '6명'}));
    expect(centerOffsetX()).toBe(0);

    // open → joined 직후(progress=0): 가운데 칸이 보정되어 이름 알약이 참가 전 자리에 그대로 선다.
    view.rerender(header(joined(), {memberCount: '6명'}));
    expect(centerOffsetX()).toBe(JOIN_SHIFT);

    // 긴 이름(말줄임)은 보정 없이 제자리를 지킨다(총 이동 0).
    view.rerender(header(joined(), {title: 'agent-lab-platform-engineering-oncall', memberCount: '6명'}));
    expect(centerOffsetX()).toBe(0);

    // 움직임 줄이기에서도 가로 이동 보정이 없다(총 이동 0).
    view.unmount();
    await setReduceMotion(true);
    const reduced = render(header(openSlot, {title: '디자인', memberCount: '6명'}));
    reduced.rerender(header(joined(), {title: '디자인', memberCount: '6명'}));
    expect(centerOffsetX()).toBe(0);
  });
});
