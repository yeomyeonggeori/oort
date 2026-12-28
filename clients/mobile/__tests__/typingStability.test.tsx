import {
  PHONE_TYPING_KEYS,
  typingLineParts,
} from '@momo/core/features/chat/typing';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from './fixtures/darkWorld';
import fs from 'node:fs';
import path from 'node:path';
import React, {useLayoutEffect} from 'react';
import {
  AccessibilityInfo,
  Animated,
  Dimensions,
  View,
} from 'react-native';

import {resetBlurSupportForTests} from '../src/design/glass';
import {TYPING_BAND_ENTER_OFFSET} from '../src/design/motion';
import {color, radius, space, TOUCH_TARGET} from '../src/design/tokens';
import {RESPONDING_DOTS_WIDTH} from '../src/features/agents/RespondingDots';
import {
  JumpPill,
  JumpLatestDock,
} from '../src/features/conversation/JumpPill';
import {
  shareTypingNameWidths,
  TYPING_BAND_PAD_Y,
  TypingBar,
  typingBandHeight,
  typingMaxWidth,
  typingNameRoom,
  typingSlotHeight,
} from '../src/features/conversation/TypingBar';
import {TypingLiveBar} from '../src/features/conversation/TypingLiveBar';
import {
  markTyping,
  resetTyping,
} from '../src/features/conversation/typingSignals';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {formatIsolatedKoreanMessage} from '../src/i18n/useFormatMessage';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// 「작성 중」 안정화 · 유리 띠 · 다국어 (#6149, 시안 1 P1 · P2, design-review H-3·M-4·M-6·N-4).
//
// ## 이 파일이 잠그는 것
//
//   1. **흐름 0 · 빈 띠 0**: 아무도 안 치면 `null`(빈 띠 높이 0), 서 있을 때는 목록 칸 아래 끝
//      절대 배치라 입력창 · 보내기 단추 · 마지막 행이 0pt 도 움직이지 않는다.
//   2. **올려 읽는 중 유리 띠 · 맨 아래 바탕 0**: 올려 읽으면 높이 24(상한 1.6) 유리 띠,
//      「투명도 줄이기」에서는 불투명 면(`color.surface`). 맨 아래에서는 바탕 넓이 0.
//   3. **폭 390 에서 「최신으로」 알약과 겹침 넓이 0**: 이름 둘 · 「외 2명」 모두 세로로 분리.
//   4. **불투명도 애니메이션 0건 · 동작 줄이기 즉시**: 등장에 `translateY` 만, 알파 없음.
//   5. **다국어**: 영어 폰 한글 0글자, 한국어는 예전 글과 글자째 같음(1명 · 2명 · 3명 이상).
//   6. **이름 무게 · 짧은 이름 보존 · 점 색 · AA · 무동작 liveRegion 금지** (기존 계약 유지).
// =============================================================================

const SRC = fs.readFileSync(
  path.resolve(__dirname, '../src/features/conversation/TypingBar.tsx'),
  'utf8',
);
const SCREEN = fs.readFileSync(
  path.resolve(__dirname, '../src/screens/ConversationScreen.tsx'),
  'utf8',
);

const BASE_WINDOW = Dimensions.get('window');
const AX5_FONT_SCALE = 3.571;

function setWindow(over: {width?: number; fontScale?: number}): void {
  const next = {...BASE_WINDOW, ...over};
  Dimensions.set({window: next, screen: next});
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.filter(Boolean).map(flatten));
  }
  return (style ?? {}) as Record<string, unknown>;
}

const koParts = (names: readonly string[]) =>
  typingLineParts(formatIsolatedKoreanMessage, names, PHONE_TYPING_KEYS);

function line() {
  return screen.getByTestId('composer-typing');
}

/** 호스트 `Text`의 글(안쪽 `Text`까지 이어 붙인 것). */
function textOf(node: {props: {children?: unknown}}): string {
  const walk = (child: unknown): string =>
    typeof child === 'string' || typeof child === 'number'
      ? String(child)
      : Array.isArray(child)
        ? child.map(walk).join('')
        : child && typeof child === 'object' && 'props' in child
          ? walk((child as {props: {children?: unknown}}).props.children)
          : '';
  return walk(node.props.children);
}

/** 보이는 글자만 이어 붙인다(거울·점 등 숨긴 노드는 제외). */
function visibleTypingText(): string {
  const node = screen.queryByTestId('composer-typing');
  if (node === null) return '';
  const walk = (child: unknown): string => {
    if (typeof child === 'string' || typeof child === 'number') {
      return String(child);
    }
    if (Array.isArray(child)) return child.map(walk).join('');
    if (child && typeof child === 'object' && 'props' in child) {
      const element = child as {
        props: {children?: unknown; accessibilityElementsHidden?: boolean};
      };
      if (element.props.accessibilityElementsHidden === true) return '';
      return walk(element.props.children);
    }
    return '';
  };
  return walk(node.props.children);
}

const a11y = AccessibilityInfo as unknown as {
  isReduceTransparencyEnabled: jest.Mock;
  isReduceMotionEnabled: jest.Mock;
};

let releaseMotion: (() => void) | null = null;

beforeEach(async () => {
  a11y.isReduceTransparencyEnabled.mockImplementation(() =>
    Promise.resolve(false),
  );
  releaseMotion = await pinReduceMotion(true);
});

afterEach(() => {
  cleanup();
  releaseMotion?.();
  releaseMotion = null;
  resetTyping();
  resetBlurSupportForTests(null);
  a11y.isReduceTransparencyEnabled.mockImplementation(() =>
    Promise.resolve(false),
  );
  a11y.isReduceMotionEnabled.mockImplementation(() => Promise.resolve(false));
  Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
});

describe('빈 띠 0 · 흐름 0 · 맨 아래 바탕 넓이 0 (#6149)', () => {
  it('아무도 안 치면 아무것도 그리지 않는다 — 빈 띠 높이 0', () => {
    render(<TypingBar parts={null} />);
    expect(
      screen.queryByTestId('composer-typing', {includeHiddenElements: true}),
    ).toBeNull();
    expect(
      screen.queryByTestId('composer-typing-glass', {includeHiddenElements: true}),
    ).toBeNull();
  });

  it('서 있을 때는 목록 칸 아래 끝 왼쪽 12 자리에 절대 배치로 겹쳐 뜨고 터치를 통과시킨다', () => {
    setWindow({fontScale: 1});
    render(<TypingBar parts={koParts(['김민수'])} />);
    const style = flatten(line().props.style);
    expect(style.position).toBe('absolute');
    expect(style.left).toBe(0);
    expect(style.right).toBe(0);
    expect(style.bottom).toBe(0);
    expect(style.paddingHorizontal).toBe(space.md);
    expect(style.alignItems).toBe('flex-start');
    expect(style.overflow).toBeUndefined();
    expect(line().props.pointerEvents).toBe('none');
    expect(style.height).toBe(16);
    const rowStyle = flatten(
      screen.getByTestId('composer-typing-row', {includeHiddenElements: true})
        .props.style,
    );
    expect(rowStyle.paddingHorizontal).toBeUndefined();
  });

  it('맨 아래(scrolledUp=false)에서는 유리 알약 바탕을 그리지 않는다 — 띠 바탕 넓이 0, 왼쪽 12 자리', () => {
    setWindow({fontScale: 1});
    render(<TypingBar parts={koParts(['김민수'])} scrolledUp={false} />);
    expect(
      screen.queryByTestId('composer-typing-glass', {includeHiddenElements: true}),
    ).toBeNull();
    expect(flatten(line().props.style).height).toBe(typingSlotHeight(1));
    expect(flatten(line().props.style).paddingHorizontal).toBe(space.md);
  });
});

describe('올려 읽는 중 작은 유리 알약 — 높이 24 · 모서리 10 · 좌우 안쪽 8 · 왼쪽 12 · 최대 폭 칸 폭−24 (#6149)', () => {
  it('배율 1에서 높이 24(글줄 16 + 위아래 4), 큰 글자(AX5)에서 배율 상한 1.6까지 자라고 멈춘다', () => {
    expect(TYPING_BAND_PAD_Y).toBe(space.xs);
    expect(typingBandHeight(1)).toBe(24);
    expect(typingBandHeight(1.3)).toBeCloseTo(28.8, 10);
    expect(typingBandHeight(1.6)).toBeCloseTo(33.6, 10);
    expect(typingBandHeight(AX5_FONT_SCALE)).toBeCloseTo(33.6, 10);

    for (const [scale, expected] of [
      [1, 24],
      [1.3, 28.8],
      [1.6, 33.6],
      [AX5_FONT_SCALE, 33.6],
    ] as const) {
      setWindow({fontScale: scale});
      const {unmount} = render(
        <TypingBar parts={koParts(['김민수'])} scrolledUp />,
      );
      expect(flatten(line().props.style).height).toBeCloseTo(expected, 10);
      expect(
        screen.getByTestId('composer-typing-glass', {includeHiddenElements: true}),
      ).toBeTruthy();
      unmount();
    }
  });

  it('왼쪽 12 · 최대 폭 칸 폭−24 · 좌우 안쪽 8 · 모서리 10 · 1px 유리 선 + 작은 그림자 알약으로 선다', () => {
    setWindow({width: 390, fontScale: 1});
    render(<TypingBar parts={koParts(['김민수'])} scrolledUp />);

    const frameStyle = flatten(line().props.style);
    expect(frameStyle.paddingHorizontal).toBe(space.md);
    expect(frameStyle.alignItems).toBe('flex-start');
    expect(typingMaxWidth(390)).toBe(366);

    const motionStyle = flatten(
      screen.getByTestId('composer-typing-motion', {includeHiddenElements: true})
        .props.style,
    );
    expect(motionStyle.maxWidth).toBe('100%');

    const glassStyle = flatten(
      screen.getByTestId('composer-typing-glass', {includeHiddenElements: true})
        .props.style,
    );
    expect(glassStyle.borderRadius).toBe(radius.badge);
    expect(glassStyle.borderRadius).toBe(10);
    expect(glassStyle.borderWidth).toBe(1);
    expect(glassStyle.borderColor).toBe(color.glassLine);
    expect(glassStyle.boxShadow).toBe(color.elevationRest);
    expect(glassStyle.maxWidth).toBe('100%');

    const rowStyle = flatten(
      screen.getByTestId('composer-typing-row', {includeHiddenElements: true})
        .props.style,
    );
    expect(rowStyle.paddingHorizontal).toBe(space.sm);
    expect(rowStyle.paddingHorizontal).toBe(8);
  });

  it('유리 재질이 뒤를 받치고, 시스템 「투명도 줄이기」에서는 같은 모양의 불투명 면으로 바뀌며, 맨 아래에서는 바탕이 사라진다', async () => {
    resetBlurSupportForTests(true);
    a11y.isReduceTransparencyEnabled.mockImplementation(() =>
      Promise.resolve(false),
    );
    const view = render(<TypingBar parts={koParts(['김민수'])} scrolledUp />);
    await act(async () => {});
    expect(
      screen.getByTestId('composer-typing-glass-blur', {
        includeHiddenElements: true,
      }),
    ).toBeTruthy();
    expect(
      screen.queryByTestId('composer-typing-glass-opaque', {
        includeHiddenElements: true,
      }),
    ).toBeNull();

    // 맨 아래로 내려오면 띠 바탕 자체가 없다(넓이 0).
    view.rerender(<TypingBar parts={koParts(['김민수'])} scrolledUp={false} />);
    expect(
      screen.queryByTestId('composer-typing-glass', {includeHiddenElements: true}),
    ).toBeNull();
    view.unmount();

    // 시스템 「투명도 줄이기」 켜짐 → 같은 모양(모서리 10 · 1px 선 · 그림자)의 불투명 면(color.surface)으로 전환.
    a11y.isReduceTransparencyEnabled.mockImplementation(() =>
      Promise.resolve(true),
    );
    render(<TypingBar parts={koParts(['김민수'])} scrolledUp />);
    await act(async () => {});
    const opaque = screen.getByTestId('composer-typing-glass-opaque', {
      includeHiddenElements: true,
    });
    expect(flatten(opaque.props.style).backgroundColor).toBe(color.surface);
    const glassStyle = flatten(
      screen.getByTestId('composer-typing-glass', {includeHiddenElements: true})
        .props.style,
    );
    expect(glassStyle.borderRadius).toBe(radius.badge);
    expect(glassStyle.borderWidth).toBe(1);
    expect(glassStyle.boxShadow).toBe(color.elevationRest);
    expect(
      screen.queryByTestId('composer-typing-glass-blur', {
        includeHiddenElements: true,
      }),
    ).toBeNull();
  });
});

describe('폭 390에서 이름 둘 · 「외 2명」일 때 알약 폭 <= 칸 폭−24 · 서술어 온전 · 「최신으로」 알약 겹침 0 (#6149)', () => {
  const LONG_A = '한지후 플랫폼엔지니어링 리드 겸 인프라 운영 총괄';
  const SHORT_B = '오민재';
  const THIRD_C = '정하린';

  it.each([
    [1, '이름 둘', [LONG_A, SHORT_B], ' 작성 중'],
    [1, '외 2명', [LONG_A, SHORT_B, THIRD_C], ' 외 2명 작성 중'],
    [1.3, '이름 둘', [LONG_A, SHORT_B], ' 작성 중'],
    [AX5_FONT_SCALE, '외 2명', [LONG_A, SHORT_B, THIRD_C], ' 외 2명 작성 중'],
  ] as const)(
    '폭 390 · 배율 %p · %s: 알약이 칸 폭−24 안에 서고 서술어가 온전하며 「최신으로」 알약과 겹침 넓이 0 · 간격 4 다',
    (scale, _kind, names, expectedTail) => {
      setWindow({width: 390, fontScale: scale});
      render(
        <View style={{width: 390, height: 600}}>
          <JumpLatestDock typing emptyRail={false}>
            <JumpPill
              direction="down"
              newCount={2}
              testID="jump-latest"
              segments={[]}
              accessibilityLabel="새 메시지 2개 보기"
              onPress={() => {}}
            />
          </JumpLatestDock>
          <TypingBar parts={koParts(names)} scrolledUp />
        </View>,
      );

      const bandStyle = flatten(line().props.style);
      const bandBottom = Number(bandStyle.bottom ?? 0);
      const bandHeight = Number(bandStyle.height);
      const bandTop = bandBottom + bandHeight;

      // 왼쪽 12 · 최대 폭 칸 폭 − 24 = 366, 서술어(꼬리)는 줄지 않는다.
      expect(bandStyle.paddingHorizontal).toBe(space.md);
      expect(bandStyle.alignItems).toBe('flex-start');
      const maxBandWidth = 390 - 2 * Number(bandStyle.paddingHorizontal);
      expect(maxBandWidth).toBe(390 - 24);
      expect(maxBandWidth).toBe(typingMaxWidth(390));
      const glassStyle = flatten(
        screen.getByTestId('composer-typing-glass', {includeHiddenElements: true})
          .props.style,
      );
      expect(glassStyle.maxWidth).toBe('100%');
      const tailNode = screen.getByTestId('composer-typing-tail');
      expect(textOf(tailNode)).toBe(expectedTail);
      expect(flatten(tailNode.props.style).flexShrink).toBe(0);

      // 두 이름일 때 거울 측정 후 알약 전체 폭이 칸 폭 − 24(366)를 넘지 않는지 확인한다.
      if (names.length === 2) {
        layLine(390, [W.long + W.comma, W.space, W.short], W.tail);
        const widths = nameCellWidths() as number[];
        const rowPad = Number(
          flatten(
            screen.getByTestId('composer-typing-row', {
              includeHiddenElements: true,
            }).props.style,
          ).paddingHorizontal,
        );
        const border = Number(glassStyle.borderWidth);
        const totalPillWidth =
          2 * (rowPad + border) +
          RESPONDING_DOTS_WIDTH +
          space.xs +
          widths[0] +
          W.space +
          widths[1] +
          W.tail;
        expect(totalPillWidth).toBeLessThanOrEqual(390 - 24);
        expect(totalPillWidth).toBeCloseTo(366, 10);
      }

      const dockStyle = flatten(
        screen.getByTestId('jump-latest-dock').props.style,
      );
      const pillStyle = flatten(screen.getByTestId('jump-latest').props.style);
      // 단추의 자리는 변환 하나가 든다(#8126).
      expect(dockStyle.bottom).toBe(0);
      const pillBottom = -(dockStyle.transform as unknown as {translateY: number}[])[0].translateY;
      const pillHeight = Number(pillStyle.height);
      const pillTop = pillBottom + pillHeight;

      expect(pillHeight).toBe(TOUCH_TARGET);
      expect(pillBottom - bandTop).toBeCloseTo(space.xs, 10);

      // 세로 구간이 완전히 분리돼 겹치는 넓이가 0 이다.
      const overlapY = Math.max(
        0,
        Math.min(bandTop, pillTop) - Math.max(bandBottom, pillBottom),
      );
      const overlapWidth = TOUCH_TARGET;
      expect(overlapWidth * overlapY).toBe(0);
    },
  );
});

describe('불투명도 애니메이션 0건 · 「동작 줄이기」에서는 바로 선다 (#6149)', () => {
  it('띠 등장 층에는 opacity 스타일이 없고, 소스에도 불투명도 애니메이션이 0건이다', () => {
    const code = codeOnly(SRC);
    // 거울의 정적 숨김(`mirror: {opacity: 0, ...}`) 외에 opacity를 애니메이션으로 쓰는 코드가 없어야 한다.
    expect(code).not.toMatch(/Animated\.(timing|spring|decay)\([^)]*opacity/i);
    render(<TypingBar parts={koParts(['김민수'])} scrolledUp />);
    const motion = screen.getByTestId('composer-typing-motion', {
      includeHiddenElements: true,
    });
    const style = flatten(motion.props.style);
    expect(style.opacity).toBeUndefined();
    expect(Array.isArray(style.transform)).toBe(true);
  });

  it('동작 줄이기가 꺼져 있으면 짧은 세로 이동(translateY)만 돌고, 켜져 있으면 애니메이션 0회로 바로 선다', async () => {
    // beforeEach 가 붙든 기본값을 놓고 꺼짐 상태로 다시 고정한다.
    releaseMotion?.();
    releaseMotion = null;
    // 꺼짐: translateY 짧은 이동 1회, opacity 애니메이션 0회.
    releaseMotion = await pinReduceMotion(false);
    const timing = jest.spyOn(Animated, 'timing');
    try {
      const view = render(<TypingBar parts={null} scrolledUp />);
      expect(timing).not.toHaveBeenCalled();

      view.rerender(<TypingBar parts={koParts(['김민수'])} scrolledUp />);
      // RespondingDots(점 셋)는 Animated.loop 안의 timing 2개 × 3 = 6개를 만들 수 있으므로
      // TypingBar 자신의 이동(toValue: 0, useNativeDriver: true, duration: 150)만 골라 확인한다.
      const slideCalls = timing.mock.calls.filter(
        ([, cfg]) =>
          (cfg as {toValue?: unknown; duration?: unknown}).toValue === 0 &&
          (cfg as {duration?: unknown}).duration === 150,
      );
      expect(slideCalls).toHaveLength(1);
      const motionStyle = flatten(
        screen.getByTestId('composer-typing-motion', {
          includeHiddenElements: true,
        }).props.style,
      );
      expect(motionStyle.opacity).toBeUndefined();
      const transforms = motionStyle.transform as Record<string, unknown>[];
      expect(transforms.some(item => 'translateY' in item)).toBe(true);
      view.unmount();
      releaseMotion();
      releaseMotion = null;

      // 켜짐: 띠 등장 이동 0회, 즉시 translateY === 0 으로 바로 선다.
      timing.mockClear();
      releaseMotion = await pinReduceMotion(true);
      const reduced = render(<TypingBar parts={null} scrolledUp />);
      reduced.rerender(<TypingBar parts={koParts(['김민수'])} scrolledUp />);
      expect(timing).not.toHaveBeenCalled();
      const reducedMotion = flatten(
        screen.getByTestId('composer-typing-motion', {
          includeHiddenElements: true,
        }).props.style,
      );
      const reducedTransforms = reducedMotion.transform as {
        translateY?: number | {_value?: number};
      }[];
      const raw = reducedTransforms.find(
        item => item.translateY !== undefined,
      )?.translateY;
      const numeric = typeof raw === 'number' ? raw : raw?._value;
      expect(numeric).toBe(0);
    } finally {
      timing.mockRestore();
    }
  });

  it('처음 설 때와 사라졌다 다시 설 때 모두 첫 프레임부터 시작 자리(translateY = 8)로 선다 — 제자리 → 아래 → 제자리 튐 0 (#6506)', async () => {
    releaseMotion?.();
    releaseMotion = null;
    releaseMotion = await pinReduceMotion(false);

    const readTranslateY = (): number | null => {
      const node = screen.queryByTestId('composer-typing-motion', {
        includeHiddenElements: true,
      });
      if (node === null) return null;
      const motionStyle = flatten(node.props.style);
      const transforms = motionStyle.transform as {
        translateY?: number | {_value?: number; __getValue?: () => number};
      }[];
      const raw = transforms.find(item => item.translateY !== undefined)?.translateY;
      if (typeof raw === 'number') return raw;
      if (typeof raw?.__getValue === 'function') return raw.__getValue();
      return typeof raw?._value === 'number' ? raw._value : null;
    };

    const commits: (number | null)[] = [];
    let screenReady = false;
    function FirstFrameProbe(): null {
      // `useLayoutEffect`는 커밋 직후 · `useEffect` 실행 전에 돈다 — 첫 프레임의 실제 `translateY`를 본다.
      useLayoutEffect(() => {
        if (!screenReady) return;
        commits.push(readTranslateY());
      });
      return null;
    }

    const completions: (() => void)[] = [];
    const realTiming = Animated.timing.bind(Animated);
    const timing = jest
      .spyOn(Animated, 'timing')
      .mockImplementation((value, config) => {
        const cfg = config as {toValue?: unknown; duration?: unknown};
        if (cfg.toValue === 0 && cfg.duration === 150) {
          return {
            start: (callback?: Animated.EndCallback) => {
              completions.push(() => {
                (value as Animated.Value).setValue(0);
                callback?.({finished: true});
              });
            },
            stop: () => {},
            reset: () => {},
          } as unknown as Animated.CompositeAnimation;
        }
        return realTiming(value, config);
      });

    try {
      const view = render(
        <>
          <TypingBar parts={null} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      screenReady = true;
      expect(readTranslateY()).toBeNull();

      // 1) 처음 설 때: `useEffect` 실행 전 첫 프레임부터 시작 자리(8).
      view.rerender(
        <>
          <TypingBar parts={koParts(['김민수'])} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      expect(commits[commits.length - 1]).toBe(TYPING_BAND_ENTER_OFFSET);
      expect(completions).toHaveLength(1);

      // 애니메이션이 끝나 제자리(0)에 앉는다.
      act(() => {
        completions.shift()?.();
      });
      expect(readTranslateY()).toBe(0);

      // 서 있는 채 사람만 바뀌면 제자리(0) 그대로 유지된다.
      view.rerender(
        <>
          <TypingBar parts={koParts(['김민수', '이하늘'])} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      expect(commits[commits.length - 1]).toBe(0);
      expect(completions).toHaveLength(0);

      // 2) 사라졌다가 다시 설 때: 첫 프레임부터 다시 시작 자리(8) — 0 → 8 → 0 튐 없음.
      view.rerender(
        <>
          <TypingBar parts={null} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      expect(commits[commits.length - 1]).toBeNull();

      view.rerender(
        <>
          <TypingBar parts={koParts(['박도윤'])} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      expect(commits[commits.length - 1]).toBe(TYPING_BAND_ENTER_OFFSET);
      expect(completions).toHaveLength(1);
      act(() => {
        completions.shift()?.();
      });
      expect(readTranslateY()).toBe(0);
      view.unmount();

      // 3) 동작 줄이기 ON: 처음 설 때와 다시 설 때 모두 첫 프레임부터 즉시 0.
      releaseMotion();
      releaseMotion = null;
      releaseMotion = await pinReduceMotion(true);
      commits.length = 0;
      screenReady = false;
      const reduced = render(
        <>
          <TypingBar parts={null} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      screenReady = true;
      reduced.rerender(
        <>
          <TypingBar parts={koParts(['김민수'])} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      expect(commits[commits.length - 1]).toBe(0);
      reduced.rerender(
        <>
          <TypingBar parts={null} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      reduced.rerender(
        <>
          <TypingBar parts={koParts(['박도윤'])} scrolledUp />
          <FirstFrameProbe />
        </>,
      );
      expect(commits[commits.length - 1]).toBe(0);
      expect(completions).toHaveLength(0);
    } finally {
      timing.mockRestore();
    }
  });
});

describe('다국어 — 영어 폰 한글 0글자 · 한국어는 예전 글과 글자째 같음 (#6149)', () => {
  const WS = '22222222-2222-4222-8222-222222222222';
  const CH = '33333333-3333-4333-8333-333333333333';
  const SELF = '11111111-1111-4111-8111-111111111111';
  const U1 = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
  const U2 = 'dddddddd-1111-4111-8111-dddddddddddd';
  const U3 = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
  const U4 = 'ffffffff-1111-4111-8111-ffffffffffff';

  function rosterEntry(id: string, displayName: string): RosterMember {
    return {
      id,
      workspaceId: WS,
      kind: 'human',
      status: 'active',
      displayName,
      handle: id.slice(0, 6),
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    } as RosterMember;
  }

  function emitTypists(ids: readonly string[]): void {
    act(() => {
      resetTyping();
      const now = Date.now();
      ids.forEach((id, index) =>
        markTyping({
          type: 'ephemeral.typing',
          v: 1,
          ts: now + index,
          payload: {
            workspace_id: WS,
            channel_id: CH,
            member_id: id,
            expires_at: now + 60_000,
          },
        }),
      );
    });
  }

  it('영어로 켠 폰의 줄(1명 · 2명 · 3명 이상)에 한글이 0글자다', async () => {
    const dir = makeDirectory([
      rosterEntry(SELF, 'Me'),
      rosterEntry(U1, 'Alice'),
      rosterEntry(U2, 'Bob'),
      rosterEntry(U3, 'Carol'),
    ]);
    const controller = await createMobileLocaleController({
      port: {
        readPreference: () => 'en-US',
        writePreference: () => {},
        readDevice: () => ({languages: ['en-US']}),
      },
      initializeIntl: () => {},
    });
    const createController = () => Promise.resolve(controller);
    render(
      <MobileLocaleProvider createController={createController}>
        <TypingLiveBar channelId={CH} myMemberId={SELF} directory={dir} />
      </MobileLocaleProvider>,
    );
    await act(async () => {});
    expect(screen.queryByTestId('locale-boot')).toBeNull();

    const cases: readonly [readonly string[], string][] = [
      [[U1], 'Alice is typing'],
      [[U1, U2], 'Alice and Bob are typing'],
      [[U1, U2, U3], 'Alice and 2 others are typing'],
    ];
    for (const [ids, expected] of cases) {
      emitTypists(ids);
      const visible = visibleTypingText();
      const spoken = String(line().props.accessibilityLabel);
      expect(visible).toBe(expected);
      expect(spoken).toBe(expected);
      expect(visible.match(/\p{Script=Hangul}/gu) ?? []).toHaveLength(0);
      expect(spoken.match(/\p{Script=Hangul}/gu) ?? []).toHaveLength(0);
    }
  });

  it('한국어 폰의 줄은 예전 글과 글자째 같다(1명 · 2명 · 3명 이상)', async () => {
    const dir = makeDirectory([
      rosterEntry(SELF, '박서연'),
      rosterEntry(U1, '김민수'),
      rosterEntry(U2, '이하늘'),
      rosterEntry(U3, '박도윤'),
      rosterEntry(U4, '정하린'),
    ]);
    const controller = await createMobileLocaleController({
      port: {
        readPreference: () => 'ko-KR',
        writePreference: () => {},
        readDevice: () => ({languages: ['ko-KR']}),
      },
      initializeIntl: () => {},
    });
    const createController = () => Promise.resolve(controller);
    render(
      <MobileLocaleProvider createController={createController}>
        <TypingLiveBar channelId={CH} myMemberId={SELF} directory={dir} />
      </MobileLocaleProvider>,
    );
    await act(async () => {});
    expect(screen.queryByTestId('locale-boot')).toBeNull();

    const cases: readonly [readonly string[], string][] = [
      [[U1], '김민수 작성 중'],
      [[U1, U2], '김민수, 이하늘 작성 중'],
      [[U1, U2, U3], '김민수 외 2명 작성 중'],
      [[U1, U2, U3, U4], '김민수 외 3명 작성 중'],
    ];
    for (const [ids, expected] of cases) {
      emitTypists(ids);
      expect(visibleTypingText()).toBe(expected);
      expect(line().props.accessibilityLabel).toBe(expected);
    }
  });
});

describe('M-4 — 이름에 눈에 보이는 축을 준다', () => {
  it('이름 조각만 다르게 칠한다', () => {
    render(<TypingBar parts={koParts(['김민수'])} />);
    const name = screen.getByText('김민수');
    expect(flatten(name.props.style).color).toBe(color.text);
  });

  it('화면 조각을 잇지 않는다', () => {
    const code = codeOnly(SRC);
    const fnStart = code.indexOf('export function TypingBar');
    expect(fnStart).toBeGreaterThan(-1);
    const visibleStart = code.indexOf('return (', fnStart);
    expect(visibleStart).toBeGreaterThan(fnStart);
    const visible = code.slice(visibleStart);
    expect(visible).not.toMatch(/\.join\(/);
  });

  it('한 줄이다 — 읽던 자리를 밀어내지 않는다', () => {
    render(<TypingBar parts={koParts(['김민수', '이하늘'])} />);
    const rowStyle = flatten(
      screen.getByTestId('composer-typing-row', {includeHiddenElements: true})
        .props.style,
    );
    expect(rowStyle.flexDirection).toBe('row');
    expect(flatten(screen.getByText(' 작성 중').props.style).flexShrink).toBe(0);
  });

  it('둘이면 이름마다 자기 한 줄 칸에서 줄어든다 — 첫 이름이 길어도 둘째 사람이 남는다 (#5582 R2-M1)', () => {
    render(
      <TypingBar
        parts={koParts([
          '김민수 프로덕트디자인 리드 겸 서비스기획 총괄',
          '이하늘',
        ])}
      />,
    );
    const cells = screen.getAllByTestId('composer-typing-name');
    expect(cells.map(cell => textOf(cell))).toEqual([
      '김민수 프로덕트디자인 리드 겸 서비스기획 총괄,',
      '이하늘',
    ]);
    for (const cell of cells) {
      expect(cell.props.numberOfLines).toBe(1);
      expect(flatten(cell.props.style).flexShrink).toBe(1);
    }
    expect(
      screen.queryByText(
        '김민수 프로덕트디자인 리드 겸 서비스기획 총괄, 이하늘',
      ),
    ).toBeNull();
    expect(
      flatten(
        screen.getByText('김민수 프로덕트디자인 리드 겸 서비스기획 총괄').props
          .style,
      ).fontWeight,
    ).toBe('700');
    expect(flatten(screen.getByText(',').props.style ?? {}).fontWeight).toBeUndefined();
  });

  it('세 명부터 첫 이름 외 N명으로 접고, 꼬리는 줄지 않는다', () => {
    render(<TypingBar parts={koParts(['김민수', '이하늘', '박도윤'])} />);
    expect(screen.getByText('김민수')).toBeTruthy();
    expect(
      flatten(screen.getByText(' 외 2명 작성 중').props.style).flexShrink,
    ).toBe(0);
    expect(flatten(screen.getByText('김민수').props.style).color).toBe(
      color.text,
    );
    expect(screen.queryByText('이하늘')).toBeNull();
    expect(screen.queryByText('박도윤')).toBeNull();
    expect(line().props.accessibilityLabel).toBe('김민수 외 2명 작성 중');
  });
});

describe('점 색 — 사람의 줄은 에이전트 색을 쓰지 않는다 (#5645, #5582 검수 M3)', () => {
  it('「작성 중」 줄의 점은 글자와 같은 흐린 잉크다', () => {
    render(<TypingBar parts={koParts(['김민수'])} />);
    const dots = screen.getAllByTestId(/^responding-dot-/, {
      includeHiddenElements: true,
    });
    expect(dots).toHaveLength(3);
    for (const dot of dots) {
      expect(flatten(dot.props.style).backgroundColor).toBe(color.textMuted);
      expect(flatten(dot.props.style).backgroundColor).not.toBe(color.agent);
    }
    expect(flatten(screen.getByText(' 작성 중').props.style).color).toBe(
      color.textMuted,
    );
  });
});

// ---- 두 이름이 넘칠 때 (#5645, #5582 검수 M1) ------------------------------------------------

const SHORT_NAME = '오민재';
const LONG_NAME = '한지후 플랫폼엔지니어링 리드 겸 인프라 운영 총괄';
const LONG_NAME_B = '윤서아 프로덕트디자인 리드 겸 서비스기획 총괄';
/** 잰 폭(pt, 12pt 굵은 한글 ≈ 10.3pt/자 근사 — dr5582 Yoga 계산과 같은 수). */
const W = {long: 309, longB: 280, short: 31, comma: 3, space: 3.4, tail: 40} as const;

function giveLayout(testID: string, width: number): void {
  fireEvent(screen.getByTestId(testID, {includeHiddenElements: true}), 'layout', {
    nativeEvent: {layout: {x: 0, y: 0, width, height: 16}},
  });
}

function layLine(
  lineWidth: number,
  cellWidths: readonly number[],
  tailWidth: number = W.tail,
): void {
  giveLayout('composer-typing', lineWidth);
  cellWidths.forEach((width, index) =>
    giveLayout(`composer-typing-measure-${index}`, width),
  );
  giveLayout('composer-typing-measure-tail', tailWidth);
}

function nameCellWidths(): unknown[] {
  return screen
    .getAllByTestId('composer-typing-name')
    .map(cell => flatten(cell.props.style).width);
}

/** 이 줄의 실제 스타일에서 읽은 「이름 아닌 것」의 폭 — 셈이 구조와 갈라지면 여기서 드러난다. */
function roomFromRenderedLine(
  lineWidth: number,
  textWidths: readonly number[],
): number {
  const frameStyle = flatten(line().props.style);
  const rowStyle = flatten(
    screen.getByTestId('composer-typing-row', {includeHiddenElements: true})
      .props.style,
  );
  const glass = screen.queryByTestId('composer-typing-glass', {
    includeHiddenElements: true,
  });
  const glassStyle = glass ? flatten(glass.props.style) : {};
  const dots = screen.getAllByTestId(/^responding-dot-/, {
    includeHiddenElements: true,
  });
  const dotRow = flatten(
    screen.getByTestId('responding-dots', {includeHiddenElements: true}).props
      .style,
  );
  const dotsWidth =
    dots.reduce((sum, dot) => sum + Number(flatten(dot.props.style).width), 0) +
    (dots.length - 1) * Number(dotRow.gap);
  return (
    lineWidth -
    2 * Number(frameStyle.paddingHorizontal ?? 0) -
    2 * Number(rowStyle.paddingHorizontal ?? 0) -
    2 * Number(glassStyle.borderWidth ?? 0) -
    space.xs -
    dotsWidth -
    W.tail -
    textWidths.reduce((sum, width) => sum + width, 0)
  );
}

describe('두 이름이 넘치면 짧은 이름은 온전히 남고 긴 이름만 준다 (#5645, 웹 typing-names 와 같은 규칙)', () => {
  it('나누는 규칙: 똑같이 나누되 자기 글 폭에서 멈추고, 멈춘 몫은 남은 이름이 받는다', () => {
    const near = (value: number) => expect.closeTo(value, 10);
    expect(shareTypingNameWidths([309, 31], 290.6)).toEqual([near(259.6), 31]);
    expect(shareTypingNameWidths([31, 309], 290.6)).toEqual([31, near(259.6)]);
    expect(shareTypingNameWidths([309, 280], 290.6)).toEqual([
      near(145.3),
      near(145.3),
    ]);
    expect(shareTypingNameWidths([150, 160], 290.6)).toEqual([
      near(145.3),
      near(145.3),
    ]);
    expect(shareTypingNameWidths([120, 120], 290.6)).toBeNull();
    expect(shareTypingNameWidths([309, 31], -5)).toEqual([0, 0]);
  });

  it('셈에 쓰는 「이름 아닌 것」의 폭이 줄의 실제 스타일과 같다 — 맨 아래(왼쪽 12)와 올려 읽는 중 알약(안쪽 8 + 선 1) 모두', () => {
    const view = render(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
    expect(typingNameRoom(390, W.tail, [W.space], false)).toBe(
      roomFromRenderedLine(390, [W.space]),
    );
    expect(RESPONDING_DOTS_WIDTH).toBe(3 * 4 + 2 * space.xs);
    expect(flatten(line().props.style).paddingHorizontal).toBe(space.md);

    view.rerender(
      <TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} scrolledUp />,
    );
    expect(typingNameRoom(390, W.tail, [W.space], true)).toBe(
      roomFromRenderedLine(390, [W.space]),
    );
    const rowStyle = flatten(
      screen.getByTestId('composer-typing-row', {includeHiddenElements: true})
        .props.style,
    );
    expect(rowStyle.paddingHorizontal).toBe(space.sm);
  });

  it.each([
    [390, '긴+짧', [LONG_NAME, SHORT_NAME], [W.long + W.comma, W.space, W.short], 1],
    [320, '긴+짧', [LONG_NAME, SHORT_NAME], [W.long + W.comma, W.space, W.short], 1],
    [375, '짧+긴', [SHORT_NAME, LONG_NAME], [W.short + W.comma, W.space, W.long], 0],
  ] as const)(
    '폭 %i, %s: 짧은 이름 칸은 제 폭 그대로이고 긴 이름이 남은 몫을 다 받는다',
    (lineWidth, _order, names, cellWidths, shortAt) => {
      render(<TypingBar parts={koParts([...names])} />);
      expect(nameCellWidths()).toEqual([undefined, undefined]);
      layLine(lineWidth, cellWidths);
      const widths = nameCellWidths() as number[];
      const room = roomFromRenderedLine(lineWidth, [W.space]);
      const shortNatural = cellWidths[shortAt === 0 ? 0 : 2];
      const longAt = shortAt === 0 ? 1 : 0;
      expect(widths[shortAt]).toBe(shortNatural);
      expect(widths[longAt]).toBeCloseTo(room - shortNatural, 10);
      expect(widths[0] + widths[1]).toBeCloseTo(room, 10);
    },
  );

  it('긴+긴: 반씩 나눈다 — 둘째 사람도 줄에 남는다', () => {
    render(<TypingBar parts={koParts([LONG_NAME, LONG_NAME_B])} />);
    layLine(390, [W.long + W.comma, W.space, W.longB]);
    const widths = nameCellWidths() as number[];
    const room = roomFromRenderedLine(390, [W.space]);
    expect(widths[0]).toBeCloseTo(room / 2, 10);
    expect(widths[1]).toBeCloseTo(room / 2, 10);
  });

  it('다 들어가면 명시 폭이 없다 — 이름이 제 폭으로 선다', () => {
    render(<TypingBar parts={koParts([SHORT_NAME, '정하린'])} />);
    layLine(390, [W.short + W.comma, W.space, W.short]);
    expect(nameCellWidths()).toEqual([undefined, undefined]);
  });

  it('한 이름(1명 · 3명 이상)은 재지 않는다 — 줄어드는 칸이 하나라 앞 판 그대로가 같은 답이다', () => {
    const {rerender} = render(<TypingBar parts={koParts([LONG_NAME])} />);
    expect(
      screen.queryByTestId('composer-typing-measure', {
        includeHiddenElements: true,
      }),
    ).toBeNull();
    rerender(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME, '정하린'])} />);
    expect(
      screen.queryByTestId('composer-typing-measure', {
        includeHiddenElements: true,
      }),
    ).toBeNull();
  });

  it('재는 거울은 흐름 밖이고 보이지도 · 읽히지도 · 눌리지도 않는다', () => {
    render(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
    const mirror = screen.getByTestId('composer-typing-measure', {
      includeHiddenElements: true,
    });
    const style = flatten(mirror.props.style);
    expect(style.position).toBe('absolute');
    expect(style.opacity).toBe(0);
    expect(mirror.props.accessibilityElementsHidden).toBe(true);
    expect(mirror.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(mirror.props.pointerEvents).toBe('none');
    expect(screen.getAllByText(SHORT_NAME)).toHaveLength(1);
  });

  it('거울의 조각은 하나도 줄지 않는다 — 칸 높이에 묶인 그릇에서 이름 조각이 높이 0 으로 눌려 재이지 않게', () => {
    render(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
    const pieces = [0, 1, 2, 'tail'].map(at =>
      screen.getByTestId(`composer-typing-measure-${at}`, {
        includeHiddenElements: true,
      }),
    );
    for (const piece of pieces) {
      expect(flatten(piece.props.style).flexShrink).toBe(0);
    }
    for (const cell of screen.getAllByTestId('composer-typing-name')) {
      expect(flatten(cell.props.style).flexShrink).toBe(1);
    }
  });

  it('이름이 바뀌면 바뀐 조각만 다시 잰다 — 남은 조각의 잰 값은 그대로 쓴다', () => {
    const {rerender} = render(
      <TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />,
    );
    layLine(390, [W.long + W.comma, W.space, W.short]);
    rerender(<TypingBar parts={koParts([LONG_NAME, '정하린'])} />);
    expect(nameCellWidths()).toEqual([undefined, undefined]);
    giveLayout('composer-typing-measure-2', 30);
    const widths = nameCellWidths() as number[];
    expect(widths[1]).toBe(30);
    expect(widths[0]).toBeCloseTo(
      roomFromRenderedLine(390, [W.space]) - 30,
      10,
    );
  });

  it('같은 사람들이 사라졌다 다시 설 때 첫 프레임부터 같은 이름 칸 폭으로 선다 — 한두 프레임 튐 0 (#6560)', async () => {
    releaseMotion?.();
    releaseMotion = null;
    releaseMotion = await pinReduceMotion(false);

    const readTranslateY = (): number | null => {
      const node = screen.queryByTestId('composer-typing-motion', {
        includeHiddenElements: true,
      });
      if (node === null) return null;
      const motionStyle = flatten(node.props.style);
      const transforms = motionStyle.transform as {
        translateY?: number | {_value?: number; __getValue?: () => number};
      }[];
      const raw = transforms.find(item => item.translateY !== undefined)?.translateY;
      if (typeof raw === 'number') return raw;
      if (typeof raw?.__getValue === 'function') return raw.__getValue();
      return typeof raw?._value === 'number' ? raw._value : null;
    };

    const snapshots: {widths: unknown[]; translateY: number | null}[] = [];
    let watching = false;
    function WidthProbe(): null {
      // `useLayoutEffect`는 커밋 직후 · `useEffect` · `onLayout` 재발화 전에 돈다 —
      // 다시 선 첫 프레임의 이름 칸 폭과 `translateY`를 함께 읽는다.
      useLayoutEffect(() => {
        if (!watching) return;
        const cells = screen.queryAllByTestId('composer-typing-name');
        snapshots.push({
          widths: cells.map(cell => flatten(cell.props.style).width),
          translateY: readTranslateY(),
        });
      });
      return null;
    }

    const view = render(
      <>
        <TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />
        <WidthProbe />
      </>,
    );
    layLine(390, [W.long + W.comma, W.space, W.short]);
    const settled = nameCellWidths() as number[];
    const room = roomFromRenderedLine(390, [W.space]);
    expect(settled[1]).toBe(W.short);
    expect(settled[0]).toBeCloseTo(room - W.short, 10);

    // 줄이 사라진다(`parts = null`).
    watching = true;
    view.rerender(
      <>
        <TypingBar parts={null} />
        <WidthProbe />
      </>,
    );
    expect(snapshots[snapshots.length - 1]).toEqual({widths: [], translateY: null});

    // 같은 두 사람이 다시 선다 — `onLayout`을 다시 받기 전 첫 프레임부터 같은 명시 폭이 그대로이고,
    // 동시에 진입 애니메이션 시작 자리(`translateY = TYPING_BAND_ENTER_OFFSET`)도 유지된다(#6506).
    view.rerender(
      <>
        <TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />
        <WidthProbe />
      </>,
    );
    const firstFrame = snapshots[snapshots.length - 1];
    expect(firstFrame.widths).toHaveLength(2);
    expect(firstFrame.widths[1]).toBe(W.short);
    expect(firstFrame.widths[0]).toBeCloseTo(room - W.short, 10);
    expect(firstFrame.translateY).toBe(TYPING_BAND_ENTER_OFFSET);
  });

  it('줄이 진 동안 글자 배율이 바뀌면 예전 배율에서 잰 이름 칸 폭을 재사용하지 않는다 (#6560)', () => {
    const initial = Dimensions.get('window');
    try {
      act(() => {
        Dimensions.set({window: {...initial, fontScale: 1}});
      });
      const view = render(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
      layLine(390, [W.long + W.comma, W.space, W.short]);
      expect(nameCellWidths()[1]).toBe(W.short);

      // 줄이 진 뒤 글자 배율이 1 → 1.3으로 커진다.
      view.rerender(<TypingBar parts={null} />);
      act(() => {
        Dimensions.set({window: {...initial, fontScale: 1.3}});
      });
      view.rerender(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
      // 예전 배율의 폭을 쓰지 않고 새 배율 측정을 기다린다.
      expect(nameCellWidths()).toEqual([undefined, undefined]);
    } finally {
      act(() => {
        Dimensions.set({window: initial});
      });
    }
  });
});

describe('거울은 보이는 칸과 같은 옷으로 그린다 — 굵기·크기 상한이 다르면 잰 폭이 좁아져 이름이 잘린다 (#5719)', () => {
  function dressOf(cell: {
    props: Record<string, unknown>;
    findAll: (match: (node: any) => boolean) => any[];
  }) {
    const inner = cell.findAll(node => node.type === 'Text' && node !== cell);
    return {
      cap: cell.props.maxFontSizeMultiplier,
      lines: cell.props.numberOfLines,
      pieces: inner.map(node => flatten(node.props.style)),
    };
  }

  it('이름 칸마다 거울 조각의 안쪽 조각 옷 · 글자 상한 · 줄 수가 보이는 칸과 같고, 이름은 굵다', () => {
    render(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
    const visible = screen.getAllByTestId('composer-typing-name');
    expect(visible).toHaveLength(2);
    [0, 2].forEach((at, order) => {
      const mirror = screen.getByTestId(`composer-typing-measure-${at}`, {
        includeHiddenElements: true,
      });
      const seen = dressOf(visible[order]);
      const mirrored = dressOf(mirror);
      expect(mirrored).toEqual(seen);
      expect(seen.pieces.some(piece => piece.fontWeight === '700')).toBe(true);
      expect(mirrored.pieces.some(piece => piece.fontWeight === '700')).toBe(
        true,
      );
      expect(mirrored.cap).toBe(1.6);
      expect(mirrored.lines).toBe(1);
    });
  });
});

describe('잰 폭 기억은 쌓이지 않는다 — 지금 줄에 없는 조각은 잊는다 (#5719)', () => {
  it('둘째 사람이 바뀌어 새로 잰 뒤 옛 사람으로 돌아오면 옛 잰 값을 쓰지 않고 다시 잰다', () => {
    const {rerender} = render(
      <TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />,
    );
    layLine(390, [W.long + W.comma, W.space, W.short]);
    expect((nameCellWidths() as number[])[1]).toBe(W.short);
    rerender(<TypingBar parts={koParts([LONG_NAME, '정하린'])} />);
    giveLayout('composer-typing-measure-2', 30);
    expect((nameCellWidths() as number[])[1]).toBe(30);
    rerender(<TypingBar parts={koParts([LONG_NAME, SHORT_NAME])} />);
    expect(nameCellWidths()).toEqual([undefined, undefined]);
  });
});

describe('M-6 — 이 줄이 AA 를 지난다', () => {
  it('textFaint 를 쓰지 않는다', () => {
    render(<TypingBar parts={koParts(['김민수'])} />);
    const style = flatten(screen.getByText(' 작성 중').props.style);
    expect(style.color).toBe(color.textMuted);
    expect(style.color).not.toBe(color.textFaint);
  });
});

describe('N-4 — 무동작인 방어를 남겨 두지 않는다', () => {
  it('accessibilityLiveRegion 이 없다', () => {
    render(<TypingBar parts={koParts(['김민수'])} />);
    expect(
      screen.getByTestId('composer-typing').props.accessibilityLiveRegion,
    ).toBeUndefined();
  });

  it('보조기술 라벨은 여전히 말줄임표가 없다', () => {
    render(<TypingBar parts={koParts(['김민수'])} />);
    const label: string =
      screen.getByTestId('composer-typing').props.accessibilityLabel;
    expect(label).not.toContain('…');
  });
});

describe('M-5 — 작성 중은 목록 아래 끝, 작업 중은 도크 맨 위에 따로 선다 (#6149)', () => {
  it('TypingLiveBar 는 도크가 아니라 Timeline 의 bottomOverlay 에 있고, 작업 중 레일은 도크에 따로 선다', () => {
    const code = codeOnly(SCREEN);
    const timeline = code.indexOf('<Timeline');
    const bottomOverlay = code.indexOf('bottomOverlay={typingOverlay}');
    const activity = code.indexOf('<ConversationActivityRail');
    const composerProp = code.indexOf('composer={');
    expect(timeline).toBeGreaterThan(-1);
    expect(bottomOverlay).toBeGreaterThan(timeline);
    expect(bottomOverlay).toBeLessThan(composerProp);
    expect(activity).toBeGreaterThan(composerProp);
    // 도크 안에는 TypingLiveBar 가 없다.
    expect(code.indexOf('<TypingLiveBar', composerProp)).toBe(-1);
  });
});
