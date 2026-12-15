import type {Message} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React, {useState} from 'react';
import {
  AccessibilityInfo,
  Animated,
  Dimensions,
  Keyboard,
  Pressable,
  StyleSheet,
  TextInput,
  Text,
  View,
} from 'react-native';

import {EASE_OUT} from '../src/design/motion';
import {PageSheet, SheetCrossfade} from '../src/design/PageSheet';
import {SheetHeader} from '../src/design/SheetChrome';
import {
  SHEET_CROSSFADE_MS,
  SHEET_SLIDE_MS,
  SHEET_STEP_MS,
  sheetStepDelta,
  sheetStepSkirtHeight,
  sheetTop,
  type SheetHeight,
} from '../src/design/sheetModel';
import {SheetScroll} from '../src/design/sheetParts';
import {FixedScheme} from '../src/design/theme';
import {MessageActionSheet} from '../src/features/conversation/MessageActionSheet';
import {StatusSheet} from '../src/features/profile/StatusSheet';
import * as phoneEmojiCatalog from '../src/features/emoji/catalog';
import {retainReduceMotion} from '../src/lib/useReduceMotion';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';

// =============================================================================
// 시트의 높이 단이 바뀔 때의 움직임 (#6151, 2026-11-27 확정 시안 1 P5).
//
// 수용기준을 한 줄씩 잰다:
//   1. 단이 커질 때 · 줄 때 모두 260ms(변환만 — 틀 값 아님), 본문 교차 180ms, 동작 줄이기 0ms.
//   2. 단이 바뀌는 동안 뒤 어둠(스크림) 불투명도 변화 0.
//   3. 단이 바뀌는 중에 끌어내리면 손가락을 따라 닫힘(멈춘 채 남는 시트 0).
//   4. 고르개의 찾기 칸이 키보드를 올릴 때 시트 아래 끝이 키보드에 붙음(어긋남 0pt).
//   5. 메시지 액션 시트 · 상태 설정 시트 모두 같은 그릇·교차를 지나 동작.
// =============================================================================

const a11y = AccessibilityInfo as unknown as {isReduceMotionEnabled: jest.Mock};
const BASE_WINDOW = Dimensions.get('window');

let releaseReduceMotion: (() => void) | null = null;

type Emitter = {emit: (event: string, payload: unknown) => void};
const emitter = () => (Keyboard as unknown as {_emitter: Emitter})._emitter;

function keyboardFrame(height: number, windowHeight = BASE_WINDOW.height) {
  return {
    endCoordinates: {height, screenX: 0, screenY: windowHeight - height, width: 390},
    duration: 250,
    easing: 'keyboard',
  };
}

function setWindow(width: number, height: number) {
  const window = {...BASE_WINDOW, width, height};
  act(() => {
    Dimensions.set({window, screen: window});
  });
}

function useInsets(top: number, bottom: number) {
  const safeArea = require('react-native-safe-area-context');
  return jest.spyOn(safeArea, 'useSafeAreaInsets').mockReturnValue({top, left: 0, right: 0, bottom});
}

async function mount(ui: React.ReactElement, reduceMotion = false) {
  a11y.isReduceMotionEnabled.mockImplementation(() => Promise.resolve(reduceMotion));
  releaseReduceMotion?.();
  releaseReduceMotion = retainReduceMotion();
  await act(async () => {});
  // RN Jest mock 은 `useNativeDriver: true` 열림 슬라이드가 끝나도 JS `_value` 를 `toValue` 로 갱신하지 않는다.
  // 마운트 시점의 초기 열림 슬라이드만 끝값(0)으로 착지시켜 시트가 완전히 열린 상태(`travel = 0`, `scrim = 1`)에서 시험을 시작한다.
  let openTravel: Animated.Value | null = null;
  const openSpy = jest.spyOn(Animated, 'timing');
  openSpy.mockImplementation((value, config) => {
    openTravel = value as Animated.Value;
    return {
      start: (cb?: (res: {finished: boolean}) => void) => {
        if ((config as {toValue?: number}).toValue === 0) {
          (value as Animated.Value).setValue(0);
        }
        cb?.({finished: true});
      },
      stop: jest.fn(),
      reset: jest.fn(),
    } as unknown as Animated.CompositeAnimation;
  });
  const utils = render(<FixedScheme scheme="light">{ui}</FixedScheme>);
  await act(async () => {});
  openSpy.mockRestore();
  if (openTravel) {
    act(() => {
      (openTravel as Animated.Value).setValue(0);
    });
  }
  return utils;
}

const flat = (testID: string) =>
  StyleSheet.flatten(screen.getByTestId(testID, {includeHiddenElements: true}).props.style);

const travelY = (): number => flat('page-sheet').transform[0].translateY;
const stepY = (): number => flat('page-sheet').transform[1].translateY;
const scrimAlpha = (fadeId = 'page-sheet-scrim-fade'): number => flat(fadeId).opacity;

type Handlers = Record<string, (event: unknown) => unknown>;

function touch(y: number, at: number, previousY: number = y) {
  return {
    nativeEvent: {touches: [{}], changedTouches: [{}], timestamp: at},
    touchHistory: {
      touchBank: [
        {
          touchActive: true,
          startPageX: 0,
          startPageY: 0,
          startTimeStamp: 0,
          currentPageX: 0,
          currentPageY: y,
          currentTimeStamp: at,
          previousPageX: 0,
          previousPageY: previousY,
          previousTimeStamp: at - 16,
        },
      ],
      numberActiveTouches: 1,
      indexOfSingleActiveTouch: 0,
      mostRecentTimeStamp: at,
    },
  };
}

function dragHandle(steps: Array<[number, number]>, {release = true} = {}): boolean {
  const handlers = screen.getByTestId('page-sheet-handle').props as Handlers;
  let granted = false;
  act(() => {
    const down = touch(0, 1);
    handlers.onStartShouldSetResponderCapture?.(down);
    granted = Boolean(handlers.onStartShouldSetResponder?.(down));
    if (granted) handlers.onResponderGrant(down);
    let previous = 0;
    for (const [y, at] of steps) {
      const move = touch(y, at, previous);
      previous = y;
      if (granted) {
        handlers.onResponderMove(move);
        continue;
      }
      granted =
        Boolean(handlers.onMoveShouldSetResponderCapture?.(move)) ||
        Boolean(handlers.onMoveShouldSetResponder?.(move));
      if (granted) handlers.onResponderGrant(move);
    }
    if (granted && release) {
      const [lastY, lastAt] = steps[steps.length - 1];
      handlers.onResponderRelease(touch(lastY, lastAt + 1, lastY));
    }
  });
  return granted;
}

function StepHost({
  onClose = () => {},
  withBack = false,
  initialHeight = 'fit',
}: {
  onClose?: () => void;
  withBack?: boolean;
  initialHeight?: SheetHeight;
}) {
  const [step, setStep] = useState<SheetHeight>(initialHeight);
  return (
    <PageSheet
      height={step}
      onClose={onClose}
      onNavigateBack={withBack && step === 'large' ? () => setStep('fit') : undefined}
      accessibilityLabel="단계 시트"
      testID="step-sheet">
      <SheetCrossfade viewKey={step}>
        {step === 'large' ? (
          <View testID="step-large-view">
            <SheetHeader title="큰 단" closeLabel="큰 단 닫기" />
            <Pressable testID="to-fit" onPress={() => setStep('fit')}>
              <Text>줄이기</Text>
            </Pressable>
          </View>
        ) : (
          <View testID="step-fit-view">
            <SheetHeader title="작은 단" closeLabel="작은 단 닫기" />
            <SheetScroll>
              <Pressable testID="to-large" onPress={() => setStep('large')}>
                <Text>키우기</Text>
              </Pressable>
            </SheetScroll>
          </View>
        )}
      </SheetCrossfade>
    </PageSheet>
  );
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  cleanup();
  emitter().emit('keyboardDidHide', keyboardFrame(0));
  releaseReduceMotion?.();
  releaseReduceMotion = null;
  Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('순수 규칙 — 높이 단 전환 상수와 오프셋 (#6151)', () => {
  it('위 끝 이동은 260ms, 본문 교차는 180ms 다', () => {
    expect(SHEET_STEP_MS).toBe(260);
    expect(SHEET_STEP_MS).toBe(SHEET_SLIDE_MS);
    expect(SHEET_CROSSFADE_MS).toBe(180);
  });

  it('커질 때 양수, 줄 때 음수, 모르거나 같으면 0', () => {
    expect(sheetStepDelta(360, 816)).toBe(456);
    expect(sheetStepDelta(816, 360)).toBe(-456);
    expect(sheetStepDelta(400, 400)).toBe(0);
    expect(sheetStepDelta(0, 816)).toBe(0);
    expect(sheetStepDelta(816, Number.NaN)).toBe(0);
  });

  it('줄어들 때만 바닥 아래 치마 높이를 돌려준다', () => {
    expect(sheetStepSkirtHeight(-456)).toBe(456);
    expect(sheetStepSkirtHeight(-12.2)).toBe(13);
    expect(sheetStepSkirtHeight(456)).toBe(0);
    expect(sheetStepSkirtHeight(0)).toBe(0);
  });
});

describe('시트 그릇 높이 단 전환 — 260ms 위 끝 · 180ms 본문 교차 · 동작 줄이기 0ms', () => {
  it('단이 커질 때 · 줄 때 모두 260ms(변환만)와 본문 교차 180ms 가 돌고, 뒤 어둠 불투명도는 0 변화다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<StepHost />);
    const timing = jest.spyOn(Animated, 'timing');
    // 작은 단의 실제 높이(380)를 레이아웃으로 알린다.
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    timing.mockClear();

    // fit(380) -> large(874 - 66 = 808) 커짐
    fireEvent.press(screen.getByTestId('to-large'));

    const growConfigs = timing.mock.calls.map(call => call[1] as {duration?: number; toValue?: number; easing?: unknown; useNativeDriver?: boolean});
    const growStep = growConfigs.find(c => c.duration === SHEET_STEP_MS);
    const growFades = growConfigs.filter(c => c.duration === SHEET_CROSSFADE_MS);
    expect(growStep).toMatchObject({toValue: 0, duration: 260, easing: EASE_OUT, useNativeDriver: true});
    expect(growFades).toHaveLength(2);
    expect(growFades.map(c => c.toValue).sort()).toEqual([0, 1]);
    for (const c of growFades) {
      expect(c).toMatchObject({duration: 180, easing: EASE_OUT, useNativeDriver: true});
    }
    // 닫기 이동(`travel`)과 스크림 불투명도는 전혀 흔들리지 않는다.
    expect(travelY()).toBe(0);
    expect(scrimAlpha()).toBe(1);
    // 커질 때는 바닥 치마가 서지 않는다.
    expect(screen.queryByTestId('page-sheet-step-skirt')).toBeNull();

    // 커짐 전환 완료
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    expect(scrimAlpha()).toBe(1);

    // 큰 단의 실제 높이(808)를 알린 뒤 줄어듦(large -> fit)
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    timing.mockClear();

    // 줄어드는 동안 바닥 치마가 서는지 보기 위해 timing 완료를 붙잡아 둔다.
    const callbacks: Array<() => void> = [];
    timing.mockImplementation(() => ({
      start: (cb?: (res: {finished: boolean}) => void) => {
        if (cb) callbacks.push(() => cb({finished: true}));
      },
      stop: jest.fn(),
      reset: jest.fn(),
    }) as unknown as Animated.CompositeAnimation);

    fireEvent.press(screen.getByTestId('to-fit'));

    const shrinkConfigs = timing.mock.calls.map(call => call[1] as {duration?: number; toValue?: number; easing?: unknown; useNativeDriver?: boolean});
    const shrinkStep = shrinkConfigs.find(c => c.duration === SHEET_STEP_MS);
    const shrinkFades = shrinkConfigs.filter(c => c.duration === SHEET_CROSSFADE_MS);
    expect(shrinkStep).toMatchObject({toValue: 0, duration: 260, easing: EASE_OUT, useNativeDriver: true});
    expect(shrinkFades).toHaveLength(2);
    expect(shrinkFades.map(c => c.toValue).sort()).toEqual([0, 1]);
    // 줄어드는 동안 위 끝은 음수 오프셋(380 - 808 = -428)에서 출발하고, 바닥 치마가 같은 높이로 선다.
    expect(stepY()).toBe(380 - 808);
    expect(flat('page-sheet-step-skirt').height).toBe(808 - 380);
    expect(flat('page-sheet-step-skirt').bottom).toBe(-(808 - 380));
    // 뒤 어둠 불투명도는 단이 줄어드는 도중에도 변화 0.
    expect(travelY()).toBe(0);
    expect(scrimAlpha()).toBe(1);
    // 나가는 본문 층이 존재하며 터치·접근성에서 숨겨져 있다.
    const outLayer = screen.getByTestId('page-sheet-content-out', {includeHiddenElements: true});
    expect(outLayer.props.pointerEvents).toBe('none');
    expect(outLayer.props.accessibilityElementsHidden).toBe(true);

    // 애니메이션이 끝나면 바닥 치마와 나가는 본문 층이 정리된다.
    act(() => {
      for (const cb of callbacks) cb();
    });
    expect(screen.queryByTestId('page-sheet-step-skirt')).toBeNull();
    expect(screen.queryByTestId('page-sheet-content-out', {includeHiddenElements: true})).toBeNull();
    expect(scrimAlpha()).toBe(1);
  });

  it('「동작 줄이기」에서는 단이 커질 때 · 줄 때 모두 0ms(애니메이션 0건)', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    const timing = jest.spyOn(Animated, 'timing');
    await mount(<StepHost />, true);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    timing.mockClear();

    fireEvent.press(screen.getByTestId('to-large'));
    expect(timing).not.toHaveBeenCalled();
    expect(stepY()).toBe(0);
    expect(scrimAlpha()).toBe(1);
    expect(screen.queryByTestId('page-sheet-content-out', {includeHiddenElements: true})).toBeNull();

    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    fireEvent.press(screen.getByTestId('to-fit'));
    expect(timing).not.toHaveBeenCalled();
    expect(stepY()).toBe(0);
    expect(screen.queryByTestId('page-sheet-step-skirt')).toBeNull();
    expect(screen.queryByTestId('page-sheet-content-out', {includeHiddenElements: true})).toBeNull();
  });
});

describe('단이 바뀌는 중에 끌어내리면 손가락을 따라 닫힌다 (멈춘 채 남는 시트 0)', () => {
  it('large -> fit 전환 도중에 끌어내리면 시트가 손가락을 따라 닫히고 onClose 가 한 번 불린다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    const onClose = jest.fn();
    await mount(<StepHost onClose={onClose} initialHeight="large" />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});

    // 단 전환 애니메이션을 도중에 붙잡아 둔다(완료 콜백을 아직 부르지 않음).
    const stepStop = jest.fn();
    let holdStep = true;
    const realTiming = Animated.timing;
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      if (holdStep && (config as {duration?: number}).duration === SHEET_STEP_MS) {
        holdStep = false;
        return {
          start: jest.fn(),
          stop: stepStop,
          reset: jest.fn(),
        } as unknown as Animated.CompositeAnimation;
      }
      return realTiming(value, config);
    });

    // large -> fit 전환 시작(stepShift 는 음수로 도중에 멈춰 있는 상태)
    fireEvent.press(screen.getByTestId('to-fit'));
    expect(stepY()).toBeLessThan(0);

    // 단이 바뀌는 중에 손잡이를 아래로 충분히 끌어내린다.
    const claimed = dragHandle([
      [20, 100],
      [120, 200],
      [280, 300],
    ]);
    expect(claimed).toBe(true);
    expect(stepStop).toHaveBeenCalledTimes(1);
    act(() => {
      jest.advanceTimersByTime(SHEET_SLIDE_MS + 20);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('page-sheet-step-skirt')).toBeNull();
  });

  it('fit -> large 전환 도중(onNavigateBack 있음)에 끌어내리면 행동 목록으로 돌아간다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    const onClose = jest.fn();
    await mount(<StepHost onClose={onClose} withBack initialHeight="fit" />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});

    let holdStep = true;
    let capturedStart = 0;
    const realTiming = Animated.timing;
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      if (holdStep && (config as {duration?: number}).duration === SHEET_STEP_MS) {
        holdStep = false;
        capturedStart = (value as unknown as {__getValue: () => number}).__getValue();
        return {start: jest.fn(), stop: jest.fn(), reset: jest.fn()} as unknown as Animated.CompositeAnimation;
      }
      return realTiming(value, config);
    });

    fireEvent.press(screen.getByTestId('to-large'));
    expect(capturedStart).toBe(808 - 380);

    // 전환 중 끌어내리기 -> onNavigateBack 이 불려 작은 단으로 복귀
    dragHandle([
      [20, 100],
      [140, 200],
      [260, 300],
    ]);
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    expect(screen.getByTestId('step-fit-view')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('고르개 찾기 칸 키보드 올림(어긋남 0pt)과 메시지 액션 · 상태 설정 시트 배선', () => {
  const sampleMessage: Message = {
    id: 'msg-1',
    channelId: 'ch-1',
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: 'member-1',
    type: 'text',
    body: '안녕하세요',
    state: 'sent',
    createdAtMs: 1_700_000_000_000,
  };

  it('메시지 액션 시트: + 로 고르개를 열면 260ms · 180ms 가 돌고, 키보드가 올라와도 시트 바닥·목록 어긋남이 0pt 다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    jest.spyOn(phoneEmojiCatalog, 'loadPhoneEmojiCatalog').mockResolvedValue([
      {glyph: '🎉', name: 'tada', koreanName: '축하', category: 'objects', shortcodes: ['tada'], keywords: []},
    ]);

    await mount(
      <MessageActionSheet
        message={sampleMessage}
        chips={[]}
        availability={{react: true, reply: true, quote: false, pin: false, edit: false, delete: false}}
        authorLabel="기획팀"
        onClose={jest.fn()}
        onToggleReaction={jest.fn()}
        onReply={jest.fn()}
        onEdit={jest.fn()}
        onDelete={jest.fn()}
      />,
    );
    const timing = jest.spyOn(Animated, 'timing');
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 360}}});
    timing.mockClear();

    fireEvent.press(screen.getByTestId('all-reactions'));
    await act(async () => {});

    const durations = timing.mock.calls.map(c => (c[1] as {duration?: number}).duration);
    expect(durations).toContain(260);
    expect(durations.filter(d => d === 180)).toHaveLength(2);
    expect(scrimAlpha('sheet-backdrop-fade')).toBe(1);

    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });

    // 고르개 찾기 칸이 키보드를 올릴 때: 단 전환은 오작동하지 않고 시트 바닥·목록 어긋남 0pt.
    timing.mockClear();
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    expect(timing).not.toHaveBeenCalled();
    expect(stepY()).toBe(0);
    const sheetStyle = flat('page-sheet');
    expect(sheetStyle.top).toBe(sheetTop(62));
    expect(sheetStyle.bottom).toBe(0);
    expect(flat('emoji-grid').marginBottom).toBe(336);
  });

  it('상태 설정 시트: 이모지 고르기 열림·닫힘 모두 260ms · 180ms 가 돌고 쓰던 글이 보존되며 키보드 어긋남 0pt 다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    jest.spyOn(phoneEmojiCatalog, 'loadPhoneEmojiCatalog').mockResolvedValue([
      {glyph: '🌈', name: 'rainbow', koreanName: '무지개', category: 'nature', shortcodes: ['rainbow'], keywords: []},
    ]);
    const qc = new QueryClient({defaultOptions: {queries: {retry: false}}});

    await mount(
      <QueryClientProvider client={qc}>
        <StatusSheet workspaceId="ws-1" selfId="m-1" self={undefined} onClose={jest.fn()} />
      </QueryClientProvider>,
    );
    const timing = jest.spyOn(Animated, 'timing');
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 420}}});
    fireEvent.changeText(screen.getByTestId('status-text-input'), '집중 중');
    timing.mockClear();

    // fit -> large (이모지 고르개 열기)
    fireEvent.press(screen.getByTestId('status-emoji-input'));
    await act(async () => {});
    expect(timing.mock.calls.map(c => (c[1] as {duration?: number}).duration)).toContain(260);
    expect(timing.mock.calls.filter(c => (c[1] as {duration?: number}).duration === 180)).toHaveLength(2);
    expect(scrimAlpha('status-sheet-scrim-fade')).toBe(1);

    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });

    // 고르개 찾기 칸 키보드 올림 -> 어긋남 0pt
    timing.mockClear();
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    expect(timing).not.toHaveBeenCalled();
    expect(stepY()).toBe(0);
    expect(flat('emoji-grid').marginBottom).toBe(336);

    // large -> fit (X 로 돌아오기) -> 260ms · 180ms + 쓰던 글 보존
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    timing.mockClear();
    fireEvent.press(screen.getByTestId('emoji-picker-close'));
    expect(timing.mock.calls.map(c => (c[1] as {duration?: number}).duration)).toContain(260);
    expect(timing.mock.calls.filter(c => (c[1] as {duration?: number}).duration === 180)).toHaveLength(2);
    expect(scrimAlpha('status-sheet-scrim-fade')).toBe(1);
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    expect(screen.getByTestId('status-text-input').props.value).toBe('집중 중');
  });

  it('같은 단(fit)에서 키보드만 올라올 때는 높이 단 전환이 발화하지 않는다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    const timing = jest.spyOn(Animated, 'timing');
    await mount(<StepHost initialHeight="fit" />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 360}}});
    timing.mockClear();

    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    expect(timing).not.toHaveBeenCalled();
    expect(stepY()).toBe(0);
    expect(flat('page-sheet').bottom).toBe(336);
  });
});

describe('키보드가 떠 있는 채 단이 바뀔 때 위 끝 출발 오프셋에 바닥 자리 차이가 든다 (#6151 M1)', () => {
  it('fit(바닥이 키보드 윗면) -> large(바닥 0): 오프셋이 높이 차가 아니라 (808 + 0) - (380 + 336) 이다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<StepHost />);
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});

    const realTiming = Animated.timing;
    let capturedStart: number | null = null;
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      if ((config as {duration?: number}).duration === SHEET_STEP_MS) {
        capturedStart = (value as unknown as {__getValue: () => number}).__getValue();
        return {start: jest.fn(), stop: jest.fn(), reset: jest.fn()} as unknown as Animated.CompositeAnimation;
      }
      return realTiming(value, config);
    });

    fireEvent.press(screen.getByTestId('to-large'));
    // 높이 차만 쓰면 428 — 키보드 높이(336)만큼 튄다. 바닥 자리 차이를 넣으면 808 - (380 + 336) = 92.
    expect(capturedStart).toBe(808 - (380 + 336));
    expect(capturedStart).not.toBe(808 - 380);
  });

  it('large(바닥 0) -> fit(키보드 윗면): 오프셋이 (380 + 336) - (808 + 0) 이고 치마 높이도 그에 맞다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<StepHost initialHeight="large" />);
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    // 작은 단의 실제 높이(380)를 아는 상태로 시작하기 위해 한 번 다녀온다.
    fireEvent.press(screen.getByTestId('to-fit'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    fireEvent.press(screen.getByTestId('to-large'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });

    const realTiming = Animated.timing;
    let capturedStart: number | null = null;
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      if ((config as {duration?: number}).duration === SHEET_STEP_MS) {
        capturedStart = (value as unknown as {__getValue: () => number}).__getValue();
        return {start: jest.fn(), stop: jest.fn(), reset: jest.fn()} as unknown as Animated.CompositeAnimation;
      }
      return realTiming(value, config);
    });
    fireEvent.press(screen.getByTestId('to-fit'));
    expect(capturedStart).toBe(380 + 336 - 808);
    expect(flat('page-sheet-step-skirt').height).toBe(808 - (380 + 336));
  });
});

describe('나가는 본문은 리마운트되지 않고 상태 그대로 옅어진다 (#6151 M2)', () => {
  const mounts = jest.fn();
  const unmounts = jest.fn();

  function Probe() {
    const [text, setText] = useState('');
    React.useEffect(() => {
      mounts();
      return () => unmounts();
    }, []);
    return <TextInput testID="probe-input" value={text} onChangeText={setText} />;
  }

  function ProbeHost() {
    const [step, setStep] = useState<SheetHeight>('fit');
    return (
      <PageSheet height={step} onClose={() => {}} accessibilityLabel="탐침 시트" testID="step-sheet">
        <SheetCrossfade viewKey={step}>
          {step === 'fit' ? (
            <View testID="probe-fit">
              <Probe />
              <Pressable testID="probe-to-large" onPress={() => setStep('large')}>
                <Text>키우기</Text>
              </Pressable>
            </View>
          ) : (
            <View testID="probe-large">
              <Pressable testID="probe-to-fit" onPress={() => setStep('fit')}>
                <Text>줄이기</Text>
              </Pressable>
            </View>
          )}
        </SheetCrossfade>
      </PageSheet>
    );
  }

  it('교차 중 나가는 층의 본문이 같은 인스턴스로 남고(마운트 1 · 언마운트 0) 쓰던 글이 보존되며, 끝나면 정리된다', async () => {
    mounts.mockClear();
    unmounts.mockClear();
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<ProbeHost />);
    expect(mounts).toHaveBeenCalledTimes(1);
    fireEvent.changeText(screen.getByTestId('probe-input'), '찾는 글');

    fireEvent.press(screen.getByTestId('probe-to-large'));

    // 나가는 층 안에 같은 입력칸이 같은 글을 든 채 있다 — 다시 마운트되었다면 글이 비고 mounts 가 2 가 된다.
    const out = screen.getByTestId('page-sheet-content-out', {includeHiddenElements: true});
    expect(out).toBeTruthy();
    expect(screen.getByTestId('probe-input', {includeHiddenElements: true}).props.value).toBe('찾는 글');
    expect(mounts).toHaveBeenCalledTimes(1);
    expect(unmounts).not.toHaveBeenCalled();
    expect(screen.getByTestId('probe-large')).toBeTruthy();

    // 교차가 끝나면 나가는 층(과 그 본문)만 정리된다.
    act(() => {
      jest.advanceTimersByTime(SHEET_CROSSFADE_MS + 20);
    });
    expect(screen.queryByTestId('page-sheet-content-out', {includeHiddenElements: true})).toBeNull();
    expect(unmounts).toHaveBeenCalledTimes(1);
  });
});
