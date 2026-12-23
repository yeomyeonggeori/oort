import React, {createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, StyleSheet, useWindowDimensions, View, type LayoutChangeEvent, type ViewProps, type ViewStyle} from 'react-native';
import type {BubbleFlowStops} from '@momo/core/design/bubble';
import {useSpreadCell} from './searchSpread';

// =============================================================================
// 내 말풍선의 색 흐름 (폰 확정 시안 「가」 ⑤, #8126)
//
// 색은 말풍선이 아니라 **목록 칸의 높이**에 붙는다: 밀면 같은 말풍선의 색이 바뀐다. 말풍선마다 목록 칸만 한 그라데이션 한 겹을 두고, 목록이 민 만큼
// 거꾸로 옮긴다(`translateY = 민 양 − 말풍선의 자리`). 민 양은 네이티브가 스크롤 뷰에서 바로 읽으므로 미는 동안 JS 는 일하지 않는다.
//
//   BubbleFlowField   목록이 준다: 민 양 하나. 없으면 말풍선은 한 색이다(스레드 밖의 표면 · 하네스).
//   BubbleFlowCell    목록의 칸. 칸이 옮겨 가면(위에 옛 글이 붙음 · 윗줄이 자람) 안의 말풍선이 자기 자리를 다시 잰다.
//   BubbleFlowFill    말풍선 안쪽 바닥에 까는 한 겹.
//   FrozenBubbleFlow  목록 밖의 사본(꾹 누른 글). 누른 순간의 자리에 얼어 있다.
//
// 자판이 오르면 대화 칸이 통째로 들리고(`ConversationLayout`) 색도 함께 들린다 — 목록 칸 기준이라 다시 잴 것이 없다.
//
// **자리는 React 상태가 아니다.** 말풍선마다 `Animated.Value` 하나에 적는다. 상태로 두면 옛 글이 붙을 때마다 보이는 줄이 모두 다시 그려진다.
// 자리를 아직 모르는 말풍선은 이 겹을 숨기고 밑의 한 색(흐름의 맨 아래 색 = 신호색)으로 선다.
// =============================================================================

interface Field {
  /** 목록이 민 양. */
  scrollY: Animated.Value;
  /** 색이 붙는 높이. */
  height: number;
  /** 자바스크립트가 아는 민 양. 막 나타난 말풍선의 첫 장면과 「가까운가」만 읽는다(미는 동안의 색은 `scrollY` 가 진다). */
  offset: {current: number};
  /** 목록의 내용 상자. 칸의 자리를 여기서부터 잰다. */
  content: () => View | null;
  /** 칸마다의 다시 재기. `moved` 는 목록이 밀린 보고에서 온 물음이다. */
  cells: Set<(moved?: boolean) => void>;
}

interface Cell {
  root: React.RefObject<View | null>;
  /** 내용 상자에서 칸까지. 아직 모르면 `null`. */
  top: () => number | null;
  fills: Set<(moved?: boolean) => void>;
}

/** `Animated` 에 있지만 형 선언에는 빠진 문(RN 0.86). 스크롤 뷰를 바꾸지 않고 이미 선 뷰의 민 양을 네이티브에서 바로 잇는다. */
type AttachNativeEvent = (view: unknown, event: 'onScroll', mapping: readonly object[]) => {detach: () => void};

const FieldContext = createContext<Field | null>(null);
const CellContext = createContext<Cell | null>(null);

/** `onto` 에서 `node` 까지의 세로 거리. 새 아키텍처에서는 바로 답한다. */
function topWithin(node: View | null, onto: View | null): number | null {
  let top: number | null = null;
  if (node === null || onto === null || typeof node.measureLayout !== 'function') return null;
  node.measureLayout(onto, (_x, y) => {
    top = y;
  });
  return top;
}

/** 목록이 쓰는 흐름의 바탕. `attach` 에 스크롤 뷰를, `remeasure` 는 내용이 바뀐 커밋마다 부른다. */
export function useBubbleFlowField(): {
  field: Field;
  attach: (scroller: unknown, content: () => View | null) => (() => void) | undefined;
  remeasure: () => void;
  /** 목록이 민 양의 보고. 반 화면을 옮겼을 때만 말풍선에게 「가까운가」를 다시 묻는다. */
  noteOffset: (y: number) => void;
} {
  const {height} = useWindowDimensions();
  const [scrollY] = useState(() => new Animated.Value(0));
  const [cells] = useState(() => new Set<(moved?: boolean) => void>());
  const contentRef = useRef<() => View | null>(() => null);
  const offset = useRef(0);
  const askedAt = useRef(0);
  const field = useMemo<Field>(() => ({scrollY, height, offset, content: () => contentRef.current(), cells}), [scrollY, height, cells]);
  const attach = useCallback(
    (scroller: unknown, content: () => View | null) => {
      contentRef.current = content;
      if (scroller === null || scroller === undefined) return undefined;
      const wire = (Animated as unknown as {attachNativeEvent: AttachNativeEvent}).attachNativeEvent(scroller, 'onScroll', [
        {nativeEvent: {contentOffset: {y: scrollY}}},
      ]);
      return () => wire.detach();
    },
    [scrollY],
  );
  const remeasure = useCallback(() => cells.forEach(measure => measure()), [cells]);
  const noteOffset = useCallback(
    (y: number) => {
      offset.current = y;
      if (Math.abs(y - askedAt.current) < height / 2) return;
      askedAt.current = y;
      cells.forEach(measure => measure(true));
    },
    [cells, height],
  );
  return {field, attach, remeasure, noteOffset};
}

export function BubbleFlowField({field, children}: {field: Field | null; children: React.ReactNode}): React.JSX.Element {
  return <FieldContext.Provider value={field}>{children}</FieldContext.Provider>;
}

/**
 * 목록의 칸 하나. 받은 속성을 그대로 네이티브 뷰에 넘긴다(칸은 언제나 제 뷰를 지킨다 — `Timeline` 의 #2586 머리말). `spreadKey` 는 대화 안 찾기가 접고
 * 펼칠 때 이 칸을 부르는 이름이다(`searchSpread.tsx`).
 */
export function BubbleFlowCell({onLayout, spreadKey, style, ...cell}: ViewProps & {spreadKey?: string}): React.JSX.Element {
  const spread = useSpreadCell(spreadKey);
  const field = useContext(FieldContext);
  const root = useRef<View | null>(null);
  const top = useRef<number | null>(null);
  const [fills] = useState(() => new Set<(moved?: boolean) => void>());
  const measure = useCallback(
    (moved = false) => {
      if (field === null || fills.size === 0) return;
      if (!moved) top.current = topWithin(root.current, field.content());
      fills.forEach(place => place(moved));
    },
    [field, fills],
  );
  const {register} = spread;
  const attach = useCallback(
    (node: View | null) => {
      root.current = node;
      const leave = register(node);
      return () => {
        leave?.();
        if (root.current === node) root.current = null;
      };
    },
    [register],
  );
  const value = useMemo<Cell>(() => ({root, top: () => (top.current ??= topWithin(root.current, field?.content() ?? null)), fills}), [field, fills]);
  useLayoutEffect(() => {
    if (field === null) return undefined;
    field.cells.add(measure);
    return () => {
      field.cells.delete(measure);
    };
  }, [field, measure]);
  const laidOut = useCallback(
    (event: LayoutChangeEvent) => {
      onLayout?.(event);
      measure();
    },
    [onLayout, measure],
  );
  return (
    <CellContext.Provider value={value}>
      {spread.moving ? (
        <Animated.View {...(cell as object)} ref={attach as never} style={[style, spread.style]} onLayout={laidOut} collapsable={false} />
      ) : (
        <View {...cell} ref={attach} style={style} onLayout={laidOut} collapsable={false} />
      )}
    </CellContext.Provider>
  );
}

/**
 * 목록 밖에 한 번 더 그리는 줄(꾹 누른 글의 사본)의 자리. `top` 은 누른 순간 **줄 윗변의 창 y**다(`measureInWindow` 값 그대로 — 자판이 들어 올린 몫은
 * 더하지도 빼지도 않는다). 사본이 옮겨 가도 색은 누른 순간의 것이다.
 */
export function FrozenBubbleFlow({top, children}: {top: number; children: React.ReactNode}): React.JSX.Element {
  const {height} = useWindowDimensions();
  const root = useRef<View | null>(null);
  const [scrollY] = useState(() => new Animated.Value(0));
  const [cells] = useState(() => new Set<(moved?: boolean) => void>());
  const [fills] = useState(() => new Set<(moved?: boolean) => void>());
  const offset = useRef(0);
  const field = useMemo<Field>(() => ({scrollY, height, offset, content: () => null, cells}), [scrollY, height, cells]);
  const cell = useMemo<Cell>(() => ({root, top: () => top, fills}), [top, fills]);
  return (
    <FieldContext.Provider value={field}>
      <CellContext.Provider value={cell}>
        <View ref={root} collapsable={false}>
          {children}
        </View>
      </CellContext.Provider>
    </FieldContext.Provider>
  );
}

/** 이 말풍선이 흐름 안에 서 있는가. 아니면 한 색이다. */
export function useInBubbleFlow(): boolean {
  const field = useContext(FieldContext);
  const cell = useContext(CellContext);
  return field !== null && cell !== null;
}

/** 말풍선 바닥에 까는 색 한 겹. `shape` 는 말풍선과 같은 모서리다(말풍선 자신은 자르지 않는다 — 반응 칩이 밖으로 걸친다). */
export function BubbleFlowFill({stops, shape}: {stops: BubbleFlowStops; shape: Animated.WithAnimatedValue<ViewStyle> | readonly unknown[]}): React.JSX.Element | null {
  const field = useContext(FieldContext);
  const cell = useContext(CellContext);
  const box = useRef<View | null>(null);
  const [top] = useState(() => new Animated.Value(0));
  const [shown] = useState(() => new Animated.Value(0));
  const placed = useRef<number | null>(null);
  // 움직이는 겹은 창 위아래 한 화면 안의 말풍선만 갖는다: 목록은 스무 화면쯤을 그려 두므로 모두 움직이면 화면 실의 일이 두 배가 된다.
  // 값은 겹이 서는 순간의 자리(민 양 − 말풍선)다 — 네이티브가 이어받기 전 첫 장면도 제자리 색으로 선다.
  const [start, setStart] = useState<number | null>(null);
  const place = useCallback((moved = false) => {
    if (cell === null) return;
    const outer = cell.top();
    const inner = topWithin(box.current, cell.root.current);
    if (outer === null || inner === null) return;
    const next = outer + inner;
    const at = field?.offset.current ?? 0;
    const reach = field?.height ?? 0;
    const near = next > at - reach * REACH && next < at + reach * (REACH + 1);
    // 끄는 것은 목록이 밀린 보고에서만 한다: 옛 글이 위에 붙는 커밋에서는 자리는 새것인데 아는 민 양이 옛것이라 모두 「멀다」가 된다.
    if (near) setStart(was => was ?? at - next);
    else if (moved) setStart(null);
    if (placed.current === next) return;
    placed.current = next;
    top.setValue(next);
  }, [cell, field, top]);
  const live = start !== null;
  useLayoutEffect(() => {
    shown.setValue(live ? 1 : 0);
  }, [live, shown]);
  useLayoutEffect(() => {
    if (cell === null) return undefined;
    cell.fills.add(place);
    place();
    return () => {
      cell.fills.delete(place);
    };
  }, [cell, place]);
  const scrollY = field?.scrollY;
  const shift = useMemo(
    () => (scrollY === undefined ? null : {opacity: shown, transform: [{translateY: Animated.subtract(scrollY, top)}]}),
    [scrollY, top, shown],
  );
  if (field === null || shift === null) return null;
  const wash = {height: field.height, experimental_backgroundImage: `linear-gradient(180deg, ${stops[0]} 0%, ${stops[1]} 50%, ${stops[2]} 100%)`};
  return (
    <Animated.View ref={box as never} pointerEvents="none" onLayout={() => place()} collapsable={false} style={[layer.fill, shape as never]} testID="bubble-flow">
      {start === null ? null : (
        <>
          <View style={[layer.wash, wash, {transform: [{translateY: start}]}]} />
          <Animated.View style={[layer.wash, wash, shift]} />
        </>
      )}
    </Animated.View>
  );
}

/** 움직이는 겹을 갖는 범위: 창 위아래로 이만큼의 화면. 세게 튕겨도 겹이 먼저 서 있을 만큼이다. */
const REACH = 2;

// 색이 없는 배치 상수다(색은 `stops` 로만 들어온다) — `neutralAnchor.tsx` 와 같은 이유로 스타일시트로 굳히지 않는다.
const layer = {
  fill: {...StyleSheet.absoluteFill, overflow: 'hidden'},
  wash: {position: 'absolute', left: 0, right: 0, top: 0},
} as const;
