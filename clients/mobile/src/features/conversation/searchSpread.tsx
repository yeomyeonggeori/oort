import React, {createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, Easing, StyleSheet, View, type ViewStyle} from 'react-native';
import {spreadSlide, type LandingArea} from './conversationSearchModel';

// =============================================================================
// 접힌 대화 ↔ 펼친 대화의 움직임 (#8126, 확정 시안 대화 안 찾기 4판 A)
//
// 같은 자리에 목록이 둘 선다: 대화(`Timeline`)와 접힌 대화(`ConversationSearchFold`). 검색하는 동안 둘 다 붙어 있고 하나만 보인다. 바꿔 세우는 커밋에서
// 두 목록의 줄 자리를 함께 재어, 양쪽에 다 있는 말풍선은 앞 자리에서 새 자리로 미끄러지고 새로 드러나는 줄은 고른 말풍선 쪽에서 살짝 밀려 나온다.
//
//   SpreadStage   목록 하나의 줄 명부(메시지 id → 칸 · 말풍선)와 민 양.
//   SpreadPane    목록 하나가 서는 자리. 안 보이는 목록은 옆으로 치워 둔다 — 투명도로 숨기지 않으므로 재거나 밀 수 있다.
//   useSpreadCell 목록의 칸이 명부에 자기를 올리고 제 움직임을 받는다.
//   useSpreadSwap 화면이 쥐는 손잡이.
//
// 자리를 잴 수 없는 곳(시험)이나 「동작 줄이기」에서는 움직임 없이 바로 바뀐다.
// =============================================================================

export type SpreadSide = 'timeline' | 'fold';

/** 목록이 명부에 알려 주는 것 — 물을 때마다 지금 값을 답한다. */
export interface SpreadList {
  content: () => View | null;
  /** 목록이 민 양. */
  offset: () => number;
  /** 목록이 보이는 높이(입력창 밑으로 들어간 몫은 뺀다). */
  height: () => number;
  /** 그 자리로 바로 민다. 다음 `offset()` 은 곧바로 민 값을 답한다. */
  scrollTo?: (offset: number) => void;
}

export interface SpreadStage {
  cells: Map<string, View>;
  /** 말풍선이 있는 줄은 칸이 아니라 말풍선으로 자리를 맞춘다 — 이름 줄과 위 여백이 두 목록에서 다르다. */
  bubbles: Map<string, View>;
  list: {current: SpreadList | null};
}

export interface SpreadFrame {
  top: number;
  height: number;
}

export interface SpreadEnter {
  progress: Animated.Value;
  startedAt: number;
  rows: ReadonlyMap<string, {from: number; fade: boolean}>;
}

export interface SpreadLeave {
  fade: Animated.Value;
  /** 들어오는 목록이 이어받은 줄 — 두 번 보이지 않게 바로 숨긴다. */
  hidden: ReadonlySet<string>;
  /** 자판이 들어 올린 몫이 이 커밋에 사라질 때, 나가는 목록을 보이던 높이에 붙드는 값. */
  shift: number;
  /** 다 물러나 옆으로 치워졌다. 옅어진 값을 되돌리는 한 박자만 더 붙어 있는다. */
  gone: boolean;
}

const EASE = Easing.bezier(0.22, 1, 0.36, 1);
const ENTER_MS = 380;
const LEAVE_MS = 130;
/**
 * 이어받은 줄은 옅기가 움직이기 시작하면(1 에서 이 아래로) 바로 사라지고, 끝에 1 을 돌려받으면 함께 되돌아온다. 네이티브가 한 번이라도 움직인 투명도는
 * React 가 준 고정값으로는 더 바뀌지 않으므로, 숨기는 것도 되돌리는 것도 옅기 값 하나로 한다.
 */
const HIDDEN_BELOW = 0.99;
/** 치워진 커밋이 화면에 닿은 뒤에 되돌린다 — 같은 틈에 되돌리면 물러난 목록이 한 장면 번쩍인다. */
const SETTLE_MS = 60;
/** 새 줄은 움직임의 이만큼이 지난 뒤부터 나타난다 — 물러나는 줄과 겹쳐 보이지 않는다. */
const FADE_FROM = 0.18;
/** 창 밖이라도 이만큼 안이면 움직임에 넣는다. */
const NEAR = 40;

export const spreadKeyOf = (messageId: string): string => messageId.toLowerCase();

export function createSpreadStage(): SpreadStage {
  return {cells: new Map(), bubbles: new Map(), list: {current: null}};
}

const contentOf = (stage: SpreadStage): View | null => stage.list.current?.content() ?? null;
const offsetOf = (stage: SpreadStage): number => stage.list.current?.offset() ?? 0;
const heightOf = (stage: SpreadStage): number => stage.list.current?.height() ?? 0;

/** 새 아키텍처에서는 그 자리에서 답한다. 답이 없으면 잴 수 없는 곳이다. */
export function frameWithin(node: View | null | undefined, onto: View | null): SpreadFrame | null {
  if (node === null || node === undefined || onto === null || typeof node.measureLayout !== 'function') return null;
  let frame: SpreadFrame | null = null;
  node.measureLayout(onto, (_x, top, _width, height) => {
    frame = {top, height};
  });
  return frame;
}

/** 목록의 내용 상자에서 그 줄(말풍선이 있으면 말풍선)까지. */
export function spreadFrame(stage: SpreadStage, key: string): SpreadFrame | null {
  return frameWithin(stage.bubbles.get(key) ?? stage.cells.get(key), contentOf(stage));
}

export function spreadContentHeight(stage: SpreadStage): number | null {
  const content = contentOf(stage);
  if (content === null || typeof content.measure !== 'function') return null;
  let height: number | null = null;
  content.measure((_x, _y, _width, measured) => {
    height = measured;
  });
  return height;
}

/** 이 목록의 자리를 잴 수 있는가 — 칸 하나라도 답하면 그렇다. */
export function spreadMeasurable(stage: SpreadStage): boolean {
  const content = contentOf(stage);
  for (const node of stage.cells.values()) if (frameWithin(node, content) !== null) return true;
  return false;
}

/** 지금 보이는 자리의 닻: 위 띠(`inset`) 아래 처음 온전히 보이는 줄과 그 높이. */
export function spreadAnchor(stage: SpreadStage, inset: number): {key: string; top: number} | null {
  let anchor: {key: string; top: number} | null = null;
  spreadSnapshot(stage).forEach((frame, key) => {
    if (!stage.bubbles.has(key) || frame.top < inset || frame.top > heightOf(stage)) return;
    if (anchor === null || frame.top < anchor.top) anchor = {key, top: frame.top};
  });
  return anchor;
}

/** 보이는 높이를 줄이 다 메우고 있는가. 멀리 건너뛴 목록은 줄이 그려지기 전 잠깐 비어 있다. */
export function spreadCovered(stage: SpreadStage, inset: number): boolean {
  const content = contentOf(stage);
  const total = spreadContentHeight(stage);
  if (total === null) return true;
  const start = offsetOf(stage) + inset;
  const end = Math.min(offsetOf(stage) + heightOf(stage), total - NEAR);
  let filled = 0;
  for (const node of stage.cells.values()) {
    const frame = frameWithin(node, content);
    if (frame !== null) filled += Math.max(0, Math.min(end, frame.top + frame.height) - Math.max(start, frame.top));
  }
  return filled >= (end - start) * 0.9;
}

/** 줄마다 지금 서 있는 높이(목록 칸 기준). */
export type SpreadSnapshot = ReadonlyMap<string, SpreadFrame>;

export function spreadSnapshot(stage: SpreadStage, shift = 0): SpreadSnapshot {
  const tops = new Map<string, SpreadFrame>();
  const offset = offsetOf(stage);
  for (const key of stage.cells.keys()) {
    const frame = spreadFrame(stage, key);
    if (frame !== null) tops.set(key, {top: frame.top - offset + shift, height: frame.height});
  }
  return tops;
}

const near = (frame: SpreadFrame, height: number): boolean => frame.top + frame.height > -NEAR && frame.top < height + NEAR;

/** 앞 자리와 새 자리에서 줄마다의 움직임을 정한다. */
export function spreadRows(
  before: SpreadSnapshot,
  after: SpreadSnapshot,
  height: number,
  anchorKey: string | null,
): {rows: Map<string, {from: number; fade: boolean}>; shared: Set<string>} {
  const anchorTop = (anchorKey === null ? undefined : after.get(anchorKey)?.top) ?? height * 0.6;
  const rows = new Map<string, {from: number; fade: boolean}>();
  const shared = new Set<string>();
  after.forEach((frame, key) => {
    if (!near(frame, height)) return;
    const was = before.get(key);
    if (was !== undefined && near(was, height)) {
      shared.add(key);
      if (Math.abs(was.top - frame.top) > 1) rows.set(key, {from: was.top - frame.top, fade: false});
    } else {
      rows.set(key, {from: spreadSlide(anchorTop, frame.top), fade: true});
    }
  });
  return {rows, shared};
}

interface Scope {
  stage: SpreadStage;
  enter: SpreadEnter | null;
  leave: SpreadLeave | null;
}

const ScopeContext = createContext<Scope | null>(null);
const BubbleKeyContext = createContext<string | null>(null);

/** 이 목록이 선 자리의 명부. 접는 화면이 아니면 `null`. */
export function useSpreadStage(): SpreadStage | null {
  return useContext(ScopeContext)?.stage ?? null;
}

/** 목록의 칸 하나. `moving` 은 이 칸이 움직임을 받을 수 있는 자리에 있는가 — 붙어 있는 동안 바뀌지 않는다. */
export function useSpreadCell(key: string | undefined): {
  moving: boolean;
  register: (node: View | null) => (() => void) | undefined;
  style: Animated.WithAnimatedValue<ViewStyle> | null;
} {
  const scope = useContext(ScopeContext);
  const stage = scope?.stage;
  const register = useCallback(
    (node: View | null) => {
      if (stage === undefined || key === undefined || node === null) return undefined;
      stage.cells.set(key, node);
      return () => {
        if (stage.cells.get(key) === node) stage.cells.delete(key);
      };
    },
    [stage, key],
  );
  const enter = scope?.enter ?? null;
  const leave = scope?.leave ?? null;
  const style = useMemo(() => {
    if (key === undefined) return null;
    if (leave !== null) {
      return {opacity: leave.hidden.has(key) ? leave.fade.interpolate({inputRange: [0, HIDDEN_BELOW, 1], outputRange: [0, 0, 1]}) : leave.fade};
    }
    const row = enter?.rows.get(key);
    if (enter === null || row === undefined) return null;
    const transform = [{translateY: enter.progress.interpolate({inputRange: [0, 1], outputRange: [row.from, 0]})}];
    if (!row.fade) return {transform};
    return {transform, opacity: enter.progress.interpolate({inputRange: [0, FADE_FROM, 1], outputRange: [0, 0, 1]})};
  }, [key, enter, leave]);
  return {moving: scope !== null, register, style};
}

/** 줄 안의 첫 말풍선이 자기를 올릴 이름. 줄(`MessageRow`)이 준다. */
export function SpreadBubbleKey({messageId, children}: {messageId: string; children: React.ReactNode}): React.JSX.Element {
  return <BubbleKeyContext.Provider value={spreadKeyOf(messageId)}>{children}</BubbleKeyContext.Provider>;
}

export function useSpreadBubble(): ((node: View | null) => (() => void) | undefined) | undefined {
  const stage = useSpreadStage();
  const key = useContext(BubbleKeyContext);
  const register = useCallback(
    (node: View | null) => {
      if (stage === null || key === null || node === null) return undefined;
      stage.bubbles.set(key, node);
      return () => {
        if (stage.bubbles.get(key) === node) stage.bubbles.delete(key);
      };
    },
    [stage, key],
  );
  return stage === null || key === null ? undefined : register;
}

/** 목록 하나가 서는 자리. */
export function SpreadPane({
  side,
  spread,
  over = false,
  testID,
  children,
}: {
  side: SpreadSide;
  spread: SpreadSwap;
  /** 다른 목록 위에 겹쳐 선다(자리를 차지하지 않는다). */
  over?: boolean;
  testID?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const shown = spread.shown === side;
  const leave = shown ? null : spread.leave;
  const enter = shown ? spread.enter : null;
  const away = !shown && (leave === null || leave.gone);
  const stage = spread.stages[side];
  const scope = useMemo(() => ({stage, enter, leave}), [stage, enter, leave]);
  const rest = over ? place.over : place.fill;
  return (
    <View
      collapsable={false}
      pointerEvents={shown ? 'auto' : 'none'}
      accessibilityElementsHidden={!shown}
      importantForAccessibility={shown ? 'auto' : 'no-hide-descendants'}
      style={shown ? rest : away ? [rest, place.away] : [rest, {transform: [{translateY: leave?.shift ?? 0}]}]}
      testID={testID}>
      <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>
    </View>
  );
}

interface SpreadSwapOptions {
  anchorKey?: string | null;
  area?: LandingArea;
  lift?: number;
  still?: boolean;
}

export interface SpreadSwap {
  stages: Readonly<Record<SpreadSide, SpreadStage>>;
  shown: SpreadSide;
  enter: SpreadEnter | null;
  leave: SpreadLeave | null;
  /**
   * 다른 목록을 세운다. 두 목록의 자리가 정해진 커밋의 레이아웃 효과에서 부른다. `anchorKey` 는 자리를 지키는 말풍선이다 — 새 목록이 스스로 밀 수 있으면
   * (`scrollTo`) 그 말풍선이 보이던 높이에 오도록 민다(`area` 밖이면 그 안으로). `lift` 는 이 커밋에 사라지는 자판의 몫이고, `still` 이면 움직임 없이 바꾼다.
   */
  swap: (to: SpreadSide, options?: SpreadSwapOptions) => void;
  /** 보이는 목록의 줄이 바뀌었다 — 앞 자리에서 새 자리로 미끄러진다. */
  reflow: (before: SpreadSnapshot) => void;
}

interface Standing {
  shown: SpreadSide;
  enter: SpreadEnter | null;
  leave: SpreadLeave | null;
}

const AT_REST: Standing = {shown: 'timeline', enter: null, leave: null};

/**
 * 도중에 끊긴 움직임을 제자리로 보낸다. 네이티브가 움직인 값은 스타일을 떼어도 뷰에 남으므로(React 는 그 값을 모른다) **떼기 전에** 끝값으로 돌려놓는다 —
 * 안 돌려놓으면 물러났던 줄이 다시 설 때 투명한 채로 선다.
 */
function finish({enter, leave}: Standing): void {
  for (const value of [enter?.progress, leave?.fade]) {
    value?.stopAnimation();
    value?.setValue(1);
  }
}

/** 움직이던 줄은 목록이 답한 자리가 아니라 지금 보이는 자리에서 이어 간다. */
function inFlight(places: SpreadSnapshot, enter: SpreadEnter | null): SpreadSnapshot {
  if (enter === null) return places;
  const left = 1 - EASE(Math.min(1, (Date.now() - enter.startedAt) / ENTER_MS));
  return new Map([...places].map(([key, frame]) => [key, {...frame, top: frame.top + (enter.rows.get(key)?.from ?? 0) * left}]));
}

const entering = (rows: SpreadEnter['rows']): SpreadEnter => ({progress: new Animated.Value(0), startedAt: Date.now(), rows});

/**
 * 새 목록이 화면에 선 다음에 움직이기 시작한다. 같은 틈에 시작하면 네이티브 움직임이 새 화면보다 먼저 닿아, 이어받을 말풍선이 두어 장면 비었다가 나타난다.
 */
function runAfterMount(run: Animated.CompositeAnimation, {begin, done}: {begin?: () => void; done: () => void}): () => void {
  const frame = requestAnimationFrame(() => {
    begin?.();
    run.start(({finished}) => {
      if (finished) done();
    });
  });
  return () => {
    cancelAnimationFrame(frame);
    run.stop();
  };
}

export function useSpreadSwap(reduceMotion: {readonly current: boolean}): SpreadSwap {
  const [stages] = useState(() => ({timeline: createSpreadStage(), fold: createSpreadStage()}));
  const [standing, setStanding] = useState<Standing>(AT_REST);
  const shownRef = useRef<SpreadSide>(standing.shown);
  const standingRef = useRef(standing);
  standingRef.current = standing;

  const swap = useCallback<SpreadSwap['swap']>(
    (to, {anchorKey = null, area, lift = 0, still = false} = {}) => {
      if (shownRef.current === to) return;
      const from = stages[shownRef.current];
      shownRef.current = to;
      const before = inFlight(spreadSnapshot(from, -lift), standingRef.current.enter);
      finish(standingRef.current);
      const place = anchorKey === null ? null : spreadFrame(stages[to], anchorKey);
      if (anchorKey !== null && place !== null) {
        const low = area?.top ?? 0;
        const high = Math.max(low, (area?.bottom ?? heightOf(from)) - place.height);
        const top = before.get(anchorKey)?.top ?? (low + high) / 2;
        stages[to].list.current?.scrollTo?.(place.top - Math.max(low, Math.min(high, top)));
      }
      if (still || reduceMotion.current || (!spreadMeasurable(from) && !spreadMeasurable(stages[to]))) {
        setStanding({shown: to, enter: null, leave: null});
        return;
      }
      const height = Math.max(heightOf(from), heightOf(stages[to]));
      const {rows, shared} = spreadRows(before, spreadSnapshot(stages[to]), height, anchorKey);
      setStanding({
        shown: to,
        enter: entering(rows),
        leave: {fade: new Animated.Value(1), hidden: shared, shift: -lift, gone: false},
      });
    },
    [stages, reduceMotion],
  );

  const reflow = useCallback<SpreadSwap['reflow']>(
    before => {
      const stage = stages[shownRef.current];
      if (reduceMotion.current || before.size === 0) return;
      const {enter} = standingRef.current;
      const {rows} = spreadRows(inFlight(before, enter), spreadSnapshot(stage), heightOf(stage), null);
      if (rows.size === 0) return;
      finish({...AT_REST, enter});
      setStanding(now => ({...now, enter: entering(rows)}));
    },
    [stages, reduceMotion],
  );

  const {enter, leave} = standing;
  useLayoutEffect(() => {
    if (enter === null) return undefined;
    // 출발 자리는 화면보다 먼저 네이티브에 닿아야 한다 — 한 번 움직인 줄은 React 가 준 첫 값을 듣지 않아 도착 자리에서 한 장면 번쩍인다.
    Animated.timing(enter.progress, {toValue: 0, duration: 1, useNativeDriver: true}).start();
    return runAfterMount(Animated.timing(enter.progress, {toValue: 1, duration: ENTER_MS, easing: EASE, useNativeDriver: true}), {
      begin: () => {
        enter.startedAt = Date.now();
      },
      done: () => setStanding(now => (now.enter === enter ? {...now, enter: null} : now)),
    });
  }, [enter]);
  useLayoutEffect(() => {
    if (leave === null) return undefined;
    const become = (next: SpreadLeave | null) => setStanding(now => (now.leave === leave ? {...now, leave: next} : now));
    if (!leave.gone) {
      return runAfterMount(Animated.timing(leave.fade, {toValue: 0, duration: LEAVE_MS, easing: Easing.linear, useNativeDriver: true}), {
        done: () => become({...leave, gone: true}),
      });
    }
    const timers = [setTimeout(() => leave.fade.setValue(1), SETTLE_MS), setTimeout(() => become(null), SETTLE_MS * 2)];
    return () => timers.forEach(clearTimeout);
  }, [leave]);

  return useMemo(() => ({stages, ...standing, swap, reflow}), [stages, standing, swap, reflow]);
}

// 색이 없는 배치 상수다 — `bubbleFlow.tsx` 와 같은 이유로 스타일시트로 굳히지 않는다.
const place = {
  fill: {flex: 1},
  over: StyleSheet.absoluteFill,
  away: {transform: [{translateX: 10000}]},
} as const;
