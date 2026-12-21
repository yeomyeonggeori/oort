import type {Message} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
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

const REAL_TIMING = Animated.timing;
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

// 열림 · 끌기 · 닫기(`travel`, 네이티브)는 크기가 바뀌지 않는 감싸개(`page-sheet-travel`)에 있다(#6151 H1 r3).
const travelY = (): number => flat('page-sheet-travel').transform[0].translateY;
// 단 전환의 출발 오프셋은 시트가 아니라 네이티브 값이 없는 감싸개(`page-sheet-step`)에 있다(#6151 H1 r2).
const stepY = (): number => flat('page-sheet-step').transform[0].translateY;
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
    // 단 움직임은 JS 구동이다 — 네이티브로 올리면 출발 오프셋이 새 높이를 실은 커밋보다 먼저 그려진다(#6151 H1 r2).
    expect(growStep).toMatchObject({toValue: 0, duration: 260, easing: EASE_OUT, useNativeDriver: false});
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
    expect(shrinkStep).toMatchObject({toValue: 0, duration: 260, easing: EASE_OUT, useNativeDriver: false});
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
      // 단 움직임의 시작은 다음 화면 프레임이다 — 그 프레임을 흘린 뒤 완료를 부른다.
      jest.advanceTimersByTime(16);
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

  // r3 실측: 내용 맞춤 단의 잰 높이를 하나만 기억하면, 키보드가 떠 있을 때(큰 단의 위 끝에 눌려) 잰 높이로 키보드 없이 돌아오는
  // 전환(글 칸 키보드 → 이모지 칸 → X)의 출발 오프셋을 셈해 첫 프레임에 위로 튀었다. 잰 높이는 바닥 자리마다 따로다.
  it('내용 맞춤 단의 잰 높이는 바닥 자리마다 따로 — 키보드 없이 돌아오는 줄어듦은 키보드 없을 때 잰 높이(380)로 출발한다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<StepHost />);
    const hold = holdTiming();
    // 키보드 없이 잰 높이 380, 키보드(336)가 뜬 채 잰 높이 300(눌린 높이).
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 300}}});
    fireEvent.press(screen.getByTestId('to-large'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    hold.settle();
    act(() => {
      emitter().emit('keyboardWillHide', keyboardFrame(0, 874));
    });
    expect(stepY()).toBe(0);

    fireEvent.press(screen.getByTestId('to-fit'));
    // 키보드 없는 도착점의 높이는 380 — 눌린 300 을 쓰면 808 - 300 = 508 만큼 위로 출발해 80pt 위로 튄다.
    expect(stepY()).toBe(380 - 808);
    expect(stepY()).not.toBe(300 - 808);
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


/**
 * RN Jest mock 은 `useNativeDriver: true` 애니메이션이 끝나도 JS 값을 `toValue` 로 갱신하지 않는다.
 * 애니메이션을 붙잡아 두었다가(`settle`) 끝값으로 착지시키고 완료 콜백을 부른다 — 단을 여러 번 바꾸는 시험이 직전 단의 끝 자리에서 출발하게.
 */
function holdTiming() {
  const pending: Array<() => void> = [];
  jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
    return {
      start: (cb?: (res: {finished: boolean}) => void) => {
        pending.push(() => {
          (value as Animated.Value).setValue((config as {toValue: number}).toValue);
          cb?.({finished: true});
        });
      },
      stop: jest.fn(),
      reset: jest.fn(),
    } as unknown as Animated.CompositeAnimation;
  });
  return {
    settle() {
      act(() => {
        // 단 움직임은 새 높이가 화면에 붙은 다음 프레임에 시작한다(`requestAnimationFrame`) — 그 프레임을 먼저 흘린다.
        jest.advanceTimersByTime(16);
        for (const run of pending.splice(0)) run();
      });
    },
  };
}

// 디자인 검수 r1 H1 · H2 (#6151): 단이 바뀐 **첫 프레임**의 위 끝이 직전 프레임과 같은 자리여야 한다.
// 시트는 화면 바닥(또는 키보드 윗면)에 붙은 상자라 위 끝 = 창 높이 − 바닥 자리 − 높이 + translateY. 새 높이가 붙는 커밋에
// translateY 가 이미 출발 오프셋이어야 하고(커밋 뒤 `setValue` 로 보내면 한 프레임 어긋난다), 첫 프레임 값이 0 에서 다시 시작하면 안 된다.
describe('단이 바뀐 첫 프레임에 위 끝이 직전 자리를 지킨다 (#6151 H1)', () => {
  const WINDOW_H = 874;
  const topOf = (boxHeight: number): number => {
    const style = flat('page-sheet');
    const bottom = (style.bottom as number | undefined) ?? 0;
    // 큰 단은 `top` 고정, 나머지는 바닥에서 올라온 높이(`boxHeight`).
    const boxTop = style.top !== undefined ? (style.top as number) : WINDOW_H - bottom - boxHeight;
    return boxTop + travelY() + stepY();
  };

  /** 단 전환 애니메이션이 시작될 때 값의 출발값과, 그 값에 시작 전 `setValue` 가 있었는지를 잡는다. */
  function watchStepStart() {
    const realTiming = REAL_TIMING;
    const setValueCalls = new Map<unknown, number>();
    const realSetValue = Animated.Value.prototype.setValue;
    jest.spyOn(Animated.Value.prototype, 'setValue').mockImplementation(function (this: Animated.Value, v: number) {
      setValueCalls.set(this, (setValueCalls.get(this) ?? 0) + 1);
      return realSetValue.call(this, v);
    });
    const seen: Array<{from: number; setValuesBeforeStart: number}> = [];
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      if ((config as {duration?: number}).duration === SHEET_STEP_MS) {
        seen.push({
          from: (value as unknown as {__getValue: () => number}).__getValue(),
          setValuesBeforeStart: setValueCalls.get(value) ?? 0,
        });
        return {start: jest.fn(), stop: jest.fn(), reset: jest.fn()} as unknown as Animated.CompositeAnimation;
      }
      return realTiming(value, config);
    });
    return seen;
  }

  it('커질 때(fit 380 → large 808): 새 높이가 붙는 첫 커밋의 위 끝이 직전과 같고, 출발값은 커밋 뒤 setValue 가 아니라 값의 초기값이다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    const before = topOf(380);
    expect(before).toBe(WINDOW_H - 380);
    const seen = watchStepStart();

    fireEvent.press(screen.getByTestId('to-large'));

    // 아직 새 높이(808) 레이아웃 이벤트가 오지 않은 첫 프레임: 큰 단 상자(top 66)에 translateY 428 → 위 끝 494 그대로.
    expect(flat('page-sheet').top).toBe(sheetTop(62));
    expect(stepY()).toBe(808 - 380);
    expect(topOf(808)).toBe(before);
    expect(seen).toEqual([{from: 808 - 380, setValuesBeforeStart: 0}]);
    // 닫기 이동(travel)과 뒤 어둠은 그대로.
    expect(travelY()).toBe(0);
    expect(scrimAlpha()).toBe(1);
  });

  it('줄어들 때(large 808 → fit 380): 첫 커밋의 위 끝이 직전(66)과 같고 바닥 치마가 같은 커밋에 서 있다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost initialHeight="large" />);
    const hold = holdTiming();
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    // 작은 단의 실제 높이를 알도록 한 번 다녀온다.
    fireEvent.press(screen.getByTestId('to-fit'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    hold.settle();
    fireEvent.press(screen.getByTestId('to-large'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    hold.settle();
    const before = topOf(808);
    expect(before).toBe(sheetTop(62));
    const seen = watchStepStart();

    fireEvent.press(screen.getByTestId('to-fit'));

    expect(stepY()).toBe(380 - 808);
    expect(topOf(380)).toBe(before);
    expect(seen).toEqual([{from: 380 - 808, setValuesBeforeStart: 0}]);
    // 시트가 위로 올라가 생기는 바닥 아래 틈이 그 첫 커밋에 이미 메워져 있다.
    expect(flat('page-sheet-step-skirt').height).toBe(808 - 380);
    expect(travelY()).toBe(0);
    expect(scrimAlpha()).toBe(1);
  });

  // r2 실측: 출발 오프셋을 네이티브 값(`travel`)과 같은 변환 배열에 두면, 붙는 순간 네이티브 움직임 모듈로 올라가 새 높이를 실은 커밋보다
  // 먼저 그려졌다(옛 높이 + 새 오프셋). jsdom 은 프레임 차례를 못 보니 구조를 못 박는다 — `travel` 감싸개의 변환은 `travel` 하나뿐이고, 출발 오프셋을
  // 든 값은 감싸개에만 있으며 어떤 길(단 전환 · fit 실측 재조정)에서도 네이티브 구동으로 움직이지 않는다.
  it('출발 오프셋은 네이티브 값이 있는 시트의 변환이 아니라 감싸개에 있고, 그 값은 어떤 길에서도 네이티브로 구동되지 않는다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    const timing = jest.spyOn(Animated, 'timing');
    timing.mockClear();

    fireEvent.press(screen.getByTestId('to-large'));
    const travelWrapper = flat('page-sheet-travel');
    expect(travelWrapper.transform).toEqual([{translateY: travelY()}]);
    const wrapper = flat('page-sheet-step');
    expect(wrapper.transform).toEqual([{translateY: 808 - 380}]);
    expect(wrapper.position).toBe('absolute');
    expect(screen.getByTestId('page-sheet-step', {includeHiddenElements: true}).props.pointerEvents).toBe('box-none');
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });

    // 줄어듦: 작은 단의 실측이 어림과 달라 재조정 길(`onSheetLayout`)까지 탄다.
    fireEvent.press(screen.getByTestId('to-fit'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 300}}});
    // 교차(180ms)를 뺀 나머지가 모두 위 끝 움직임이다(열림 슬라이드는 위에서 비웠다).
    const stepRuns = timing.mock.calls.filter(call => (call[1] as {duration: number}).duration !== SHEET_CROSSFADE_MS);
    // 커짐 1 · 줄어듦 1 · 실측 재조정 1
    expect(stepRuns).toHaveLength(3);
    for (const call of stepRuns) {
      expect((call[1] as {useNativeDriver?: boolean}).useNativeDriver).toBe(false);
    }
    expect(flat('page-sheet-travel').transform).toHaveLength(1);
  });

  // r3 실측: 끌어내려 놓아 단이 바뀌면(고르개 → 목록) 놓은 다음 프레임 666 → 690(놓은 자리) → 641, 8/8. iOS Fabric 의 뷰는 크기가 바뀌면 변환을
  // 저장된(그림자) props 에서 다시 푸는데(`RCTViewComponentView` `updateLayoutMetrics`), 네이티브 스프링이 도는 동안 그 props 의 `travel` 은 JS 가
  // 마지막으로 넣은 놓은 자리라 그 한 프레임 되돌아갔다. jsdom 은 그 프레임을 못 보니 구조를 못 박는다 — 높이 단마다 크기가 바뀌는 시트(`page-sheet`)에는
  // 변환이 없고, 두 변환은 크기가 바뀌지 않는 화면 전체 감싸개 둘(`page-sheet-step` 바깥 · `page-sheet-travel` 안)에 하나씩 있다.
  it('크기가 바뀌는 시트에는 변환이 없고, travel 과 단 오프셋은 크기가 바뀌지 않는 감싸개에 하나씩 있다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    const check = () => {
      expect(flat('page-sheet').transform).toBeUndefined();
      for (const id of ['page-sheet-step', 'page-sheet-travel']) {
        const style = flat(id);
        expect(style.position).toBe('absolute');
        expect([style.top, style.right, style.bottom, style.left]).toEqual([0, 0, 0, 0]);
        expect(style.height).toBeUndefined();
        expect(style.transform).toHaveLength(1);
        expect(screen.getByTestId(id, {includeHiddenElements: true}).props.pointerEvents).toBe('box-none');
      }
      // 시트는 `travel` 감싸개 안에, 그 감싸개는 단 감싸개 안에 있다.
      const sheet = screen.getByTestId('page-sheet', {includeHiddenElements: true});
      const travelHost = screen.getByTestId('page-sheet-travel', {includeHiddenElements: true});
      const stepHost = screen.getByTestId('page-sheet-step', {includeHiddenElements: true});
      expect(within(travelHost).getByTestId('page-sheet', {includeHiddenElements: true})).toBe(sheet);
      expect(within(stepHost).getByTestId('page-sheet-travel', {includeHiddenElements: true})).toBe(travelHost);
    };
    check();
    // 커지는 커밋 · 줄어드는 커밋에서도 같다.
    fireEvent.press(screen.getByTestId('to-large'));
    check();
    expect(stepY()).toBe(808 - 380);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    fireEvent.press(screen.getByTestId('to-fit'));
    check();
  });

  // r3 실측: 처음 여는 고르개는 커밋 뒤 마운트가 100ms 남짓이라, 시계를 커밋에서 걸면 첫 그려진 프레임이 이미 끝자리 가까이였다(211 → 79pt 한 번에).
  // 시작은 다음 화면 프레임(마운트가 끝난 뒤)이고, 그때까지 값은 출발 오프셋 그대로다. 시작 전에 단이 또 바뀌면 옛 시작은 버려진다.
  it('단 움직임은 커밋이 아니라 다음 화면 프레임에 시작하고, 그 전에는 출발 오프셋(직전 자리)에 서 있다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    const starts: Array<{duration: number; from: number}> = [];
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      const duration = (config as {duration: number}).duration;
      return {
        start: () => {
          starts.push({duration, from: (value as unknown as {__getValue: () => number}).__getValue()});
        },
        stop: jest.fn(),
        reset: jest.fn(),
      } as unknown as Animated.CompositeAnimation;
    });
    const before = topOf(380);

    fireEvent.press(screen.getByTestId('to-large'));
    expect(starts.filter(s => s.duration === SHEET_STEP_MS)).toEqual([]);
    expect(stepY()).toBe(808 - 380);
    expect(topOf(808)).toBe(before);

    act(() => {
      jest.advanceTimersByTime(16);
    });
    expect(starts.filter(s => s.duration === SHEET_STEP_MS)).toEqual([{duration: SHEET_STEP_MS, from: 808 - 380}]);

    // 시작 전에 단이 다시 바뀌면(X → + 아주 빠르게, 새 높이가 한 번도 안 그려짐) 옛 시작(줄어듦, 출발 380 - 808)은 버려진다.
    // 돌아온 단은 직전에 그려진 높이(808)와 같아 출발 오프셋 0 — 움직일 것이 없고 시트는 제자리다.
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    starts.length = 0;
    fireEvent.press(screen.getByTestId('to-fit'));
    expect(stepY()).toBe(380 - 808);
    fireEvent.press(screen.getByTestId('to-large'));
    act(() => {
      jest.advanceTimersByTime(16);
    });
    expect(starts.filter(s => s.duration === SHEET_STEP_MS)).toEqual([]);
    expect(stepY()).toBe(0);
  });

  it('연속으로 단을 바꿔도(커짐 → 줄어듦 → 커짐) 매번 첫 프레임의 위 끝이 직전과 같다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost />);
    const hold = holdTiming();
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    for (let round = 0; round < 2; round += 1) {
      const smallTop = topOf(380);
      fireEvent.press(screen.getByTestId('to-large'));
      expect(topOf(808)).toBe(smallTop);
      fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
      hold.settle();
      const largeTop = topOf(808);
      expect(largeTop).toBe(sheetTop(62));
      fireEvent.press(screen.getByTestId('to-fit'));
      expect(topOf(380)).toBe(largeTop);
      fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
      hold.settle();
    }
  });
});

describe('찾기 칸 키보드가 뜬 채 X: 키보드 내림과 단 전환이 한 움직임이다 (#6151 H2)', () => {
  it('키보드 이벤트가 오기 전 첫 커밋부터 도착점(키보드 없음)을 기준으로 서고, 위 끝은 직전(66)과 같다', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<StepHost initialHeight="large" withBack />);
    const hold = holdTiming();
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    // 작은 단의 키보드 없는 실제 높이(380)를 알도록 한 번 다녀온다.
    fireEvent.press(screen.getByTestId('to-fit'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    hold.settle();
    fireEvent.press(screen.getByTestId('to-large'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    hold.settle();
    // 큰 단(고르개)의 찾기 칸에 키보드가 올라와 있다 — 큰 단은 키보드로 올리지 않는다(바닥 0).
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    expect(flat('page-sheet').bottom).toBe(0);
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    const realTiming = REAL_TIMING;
    const starts: number[] = [];
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
      if ((config as {duration?: number}).duration === SHEET_STEP_MS) {
        starts.push((value as unknown as {__getValue: () => number}).__getValue());
        return {start: jest.fn(), stop: jest.fn(), reset: jest.fn()} as unknown as Animated.CompositeAnimation;
      }
      return realTiming(value, config);
    });

    fireEvent.press(screen.getByLabelText('큰 단 닫기'));

    expect(dismiss).toHaveBeenCalledTimes(1);
    // 키보드는 아직 떠 있다고 보고되지만(will-hide 전) 시트는 이미 도착점 기준이다: 바닥이 키보드 윗면(336)에 앉지 않는다.
    expect(flat('page-sheet').bottom).toBe(0);
    // 출발값은 (380 + 0) - (808 + 0) = -428 이다. 키보드 높이를 도착점에 넣으면 380 + 336 - 808 = -92 로 어긋난다.
    expect(starts).toEqual([380 - 808]);
    expect(starts).not.toEqual([380 + 336 - 808]);
    expect(stepY()).toBe(380 - 808);
    // 위 끝: 바닥 0 + 높이 380 + translateY(-428) → 화면 위 874 - 380 + (-428) = 66 (직전 큰 단의 위 끝과 같다).
    expect(874 - 380 + stepY()).toBe(sheetTop(62));
    // 줄어드는 움직임이 곧바로 시작된다(260ms 움직임 없음이 아니다): 바닥 치마가 그 첫 커밋에 서 있다.
    expect(flat('page-sheet-step-skirt').height).toBe(808 - 380);

    // 이어서 키보드가 실제로 내려가도(will-hide) 단 전환이 다시 일어나거나 위치가 바뀌지 않는다 — 한 움직임이다.
    starts.length = 0;
    act(() => {
      emitter().emit('keyboardWillHide', keyboardFrame(0, 874));
    });
    expect(starts).toEqual([]);
    expect(flat('page-sheet').bottom).toBe(0);
    expect(stepY()).toBe(380 - 808);

    // 키보드 내림 뒤 풀린다: 다음에 키보드가 다시 오르면 작은 단은 평소대로 키보드 윗면에 앉는다.
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    expect(flat('page-sheet').bottom).toBe(336);
  });

  it('키보드가 없는 채 X 를 누르면 평소와 같다(도착점 기준 보정이 없다)', async () => {
    setWindow(402, 874);
    useInsets(62, 34);
    await mount(<StepHost initialHeight="large" withBack />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    fireEvent.press(screen.getByLabelText('큰 단 닫기'));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(flat('page-sheet').bottom).toBe(0);
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 20);
    });
    act(() => {
      emitter().emit('keyboardWillShow', keyboardFrame(336, 874));
    });
    expect(flat('page-sheet').bottom).toBe(336);
  });
});

// 디자인 검수 r4 H1 (#6151): 짧게 튕기거나 닫힘 문턱을 갓 넘겨 놓아 목록으로 돌아갈 때, 놓기 스프링(travel, 네이티브, 멈춘 채 출발 · 위로)과 단 오프셋
// (JS, EASE_OUT · 아래로)이 **두 시계**로 반대로 돌아 시트가 놓은 자리보다 35~44pt 가라앉았다가 올라왔다(9/9). JS 가 멈추면 긴 놓기도 되돌아갔다.
// 이제 놓을 때 travel 을 붙잡아 두고(새 높이 커밋에서 위 끝 = 놓은 자리), 그다음 프레임에 단 오프셋과 travel 이 **같은 스프링 설정 · 같은 JS 블록**에서
// 함께 출발한다. jsdom 은 프레임을 못 보니 짜임을 못 박는다 — 놓을 때 스프링 0, 다음 프레임에 같은 설정의 스프링 둘(travel · 단 오프셋), 단 오프셋의
// JS EASE_OUT 260ms 0.
describe('끌어 놓아 단이 바뀌면 travel 과 단 오프셋이 한 시계로 간다 (#6151 H1 r4)', () => {
  const WINDOW_H = 874;
  const val = (value: unknown): number => (value as {__getValue: () => number}).__getValue();

  function SameHeightBack({onBack}: {onBack: () => void}) {
    return (
      <PageSheet height="large" onClose={() => {}} onNavigateBack={onBack} accessibilityLabel="같은 단 시트">
        <SheetHeader title="같은 단" closeLabel="같은 단 닫기" />
      </PageSheet>
    );
  }

  it('놓을 때는 travel 이 놓은 자리에 서 있고, 새 높이 커밋에서 위 끝이 그대로이며, 다음 프레임에 같은 스프링 둘이 함께 출발한다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    await mount(<StepHost withBack initialHeight="fit" />);
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 380}}});
    fireEvent.press(screen.getByTestId('to-large'));
    fireEvent(screen.getByTestId('page-sheet'), 'layout', {nativeEvent: {layout: {height: 808}}});
    act(() => {
      jest.advanceTimersByTime(SHEET_STEP_MS + 40);
    });
    expect(stepY()).toBe(0);

    const springs: Array<{at: number; value: unknown; config: Record<string, unknown>}> = [];
    const timings: Array<{at: number; config: Record<string, unknown>}> = [];
    let frame = 0;
    const realSpring = Animated.spring;
    const realTiming = Animated.timing;
    // 만든 때가 아니라 **출발한 때**(`start`)를 적는다 — 그 프레임에 무엇이 움직이기 시작했는가가 시계다.
    const onStart = <T extends Animated.CompositeAnimation>(anim: T, note: () => void): T => {
      const start = anim.start.bind(anim);
      anim.start = cb => {
        note();
        start(cb);
      };
      return anim;
    };
    jest.spyOn(Animated, 'spring').mockImplementation((value, config) =>
      onStart(realSpring(value, config), () =>
        springs.push({at: frame, value: val(value), config: {...config} as Record<string, unknown>}),
      ),
    );
    jest.spyOn(Animated, 'timing').mockImplementation((value, config) =>
      onStart(realTiming(value, config), () => timings.push({at: frame, config: {...config} as Record<string, unknown>})),
    );

    // 큰 단(위 끝 66)을 손잡이로 끌어내려 놓는다 — 닫힘 판정을 넘으니 되돌아가기(onNavigateBack)로 작은 단이 된다.
    dragHandle([
      [20, 100],
      [140, 200],
      [260, 300],
    ]);
    expect(screen.getByTestId('step-fit-view')).toBeTruthy();
    const released = travelY();
    expect(released).toBeGreaterThan(0);
    // 놓은 그 렌더(새 높이 커밋): 스프링도 단 움직임도 아직 없다 — 시트는 놓은 자리에 서 있다(JS 가 멈춰도 첫 프레임이 놓은 자리).
    expect(springs).toHaveLength(0);
    expect(timings.filter(t => t.config.duration === SHEET_STEP_MS)).toHaveLength(0);
    // 위 끝 = 창 − 새 높이(380) + 단 오프셋 + travel = 놓기 직전의 위 끝(창 − 808 + travel).
    expect(WINDOW_H - 380 + stepY() + travelY()).toBe(WINDOW_H - 808 + released);
    expect(stepY()).toBe(-(808 - 380));

    // 다음 화면 프레임: 같은 설정의 네이티브 스프링 둘이 같은 블록에서 출발한다 — travel(놓은 자리에서) · 단 오프셋(출발 오프셋에서).
    frame = 1;
    act(() => {
      jest.advanceTimersByTime(16);
    });
    const started = springs.filter(s => s.at === 1);
    expect(started).toHaveLength(2);
    const starts = started.map(s => s.value as number).sort((a, b) => a - b);
    expect(starts).toEqual([-(808 - 380), released].sort((a, b) => a - b));
    // 같은 스프링(toValue 0 · bounciness 0) — travel 은 네이티브, 단 오프셋은 새 높이와 같은 커밋 길(JS).
    const byStart = new Map(started.map(s => [s.value as number, s.config]));
    expect(byStart.get(released)).toEqual({toValue: 0, useNativeDriver: true, bounciness: 0});
    expect(byStart.get(-(808 - 380))).toEqual({toValue: 0, useNativeDriver: false, bounciness: 0});
    // 두 시계의 원인이던 단 오프셋의 JS EASE_OUT 260ms 는 이 길에 없다.
    expect(timings.filter(t => t.config.duration === SHEET_STEP_MS)).toHaveLength(0);
  });

  it('단이 그대로인 되돌아가기는 다음 프레임에 travel 만 보통 스프링으로 돌아간다', async () => {
    setWindow(402, WINDOW_H);
    useInsets(62, 34);
    const onBack = jest.fn();
    await mount(<SameHeightBack onBack={onBack} />);
    const springs: Array<{value: number; config: Record<string, unknown>}> = [];
    const realSpring = Animated.spring;
    jest.spyOn(Animated, 'spring').mockImplementation((value, config) => {
      const anim = realSpring(value, config);
      const start = anim.start.bind(anim);
      anim.start = cb => {
        springs.push({value: val(value), config: {...config} as Record<string, unknown>});
        start(cb);
      };
      return anim;
    });
    dragHandle([
      [20, 100],
      [140, 200],
      [260, 300],
    ]);
    expect(onBack).toHaveBeenCalledTimes(1);
    const released = travelY();
    expect(springs).toHaveLength(0);
    act(() => {
      jest.advanceTimersByTime(16);
    });
    expect(springs).toHaveLength(1);
    expect(springs[0].value).toBe(released);
    expect(springs[0].config).toEqual({toValue: 0, useNativeDriver: true, bounciness: 0});
  });
});
