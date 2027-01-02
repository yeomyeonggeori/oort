import {
  ASSISTANT_CELL_RATIO,
  ASSISTANT_COLUMNS,
  ASSISTANT_LATE_MS,
  ASSISTANT_OVERHANG,
  ASSISTANT_SHEETS,
  assistantLapMs,
  assistantRows,
  assistantTracks,
  isAssistantBrand,
  type AssistantBrand,
  type AssistantMood,
} from '@momo/core/features/agents/assistantMotion';
import {AVATAR_SIZE, type AgentBrand} from '@momo/core/features/workspace/avatar';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode} from 'react';
import {Animated, Easing, StyleSheet, View} from 'react-native';

import {along} from '../../design/brand/clock';
import {ComettoPane} from '../../design/brand/ComettoSprite';
import {radius} from '../../design/tokens';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {useAppForeground} from '../readState/useViewingBeat';
import {ASSISTANT_ART} from './assistantMotionArt';

// =============================================================================
// 일하는 비서 (#8092). 뮤즈 · 닷츠 · 그록봇 · 피클 · Hermes 가 부르는 중 · 일하는 중 · 정리하는 중 · 답함의 모습으로 움직인다. 웹의 같은 이름과 짝이고,
// 칸의 수와 시간은 코어의 같은 표를 읽는다.
//
// - 칸은 네이티브가 넘긴다. 자바스크립트가 바빠도 멈춰 서지 않고, 도는 동안 다시 그리지 않는다.
// - 모습이 바뀌면 다음 장이 풀린 뒤에 바꾼다. 그동안 앞 장이 계속 돈다. 첫 장이 풀리기 전과 실패했을 때는 `fallback` 이 선다.
// - 앱이 뒤에 있으면 멈추고, 돌아오면 그 모습을 처음부터 한다. 「동작 줄이기」에서는 첫 칸이 서 있다. 덮인 화면인지는 알지 못한다: 부르는 자리가 내린다.
// - 장식이라 화면을 읽어 주는 기능에는 없다. 무엇을 하는지는 곁의 글자가 말한다.
// =============================================================================

export type {AssistantMood};

/** 이 비서에게 움직임이 있는가. */
export function assistantMoves(brand: AgentBrand | null): boolean {
  return isAssistantBrand(brand);
}

function Sheet({brand, mood, size, shown, running, onReady, onLost, onEnd}: {
  brand: AssistantBrand;
  mood: AssistantMood;
  size: number;
  shown: boolean;
  running: boolean;
  onReady: () => void;
  onLost: () => void;
  onEnd: () => void;
}): React.JSX.Element {
  const sheet = ASSISTANT_SHEETS[brand][mood];
  const clock = useRef(new Animated.Value(0)).current;
  // 칸의 여분은 상자 밖으로 나가 보이지 않는다.
  const side = size * ASSISTANT_CELL_RATIO;
  const {x, y} = useMemo(() => {
    const {column, row} = assistantTracks(sheet);
    return {x: along(clock, column, side), y: along(clock, row, side)};
  }, [clock, sheet, side]);
  const told = useRef(onEnd);
  told.current = onEnd;
  const turns = shown && running;
  useEffect(() => {
    clock.setValue(0);
    if (!turns) return undefined;
    const lap = Animated.timing(clock, {toValue: 1, duration: assistantLapMs(sheet), easing: Easing.linear, isInteraction: false, useNativeDriver: true});
    const play = mood === 'done' ? lap : Animated.loop(lap);
    play.start(({finished}) => {
      if (finished && mood === 'done') told.current();
    });
    return () => play.stop();
  }, [clock, mood, sheet, turns]);
  return (
    <ComettoPane
      source={ASSISTANT_ART[brand][mood]}
      columns={ASSISTANT_COLUMNS}
      rows={assistantRows(sheet)}
      side={side}
      inset={-ASSISTANT_OVERHANG * size}
      x={x}
      y={y}
      shown={shown}
      onLoad={onReady}
      onError={onLost}
      testID={`assistant-sheet-${mood}`}
    />
  );
}

function Player({brand, mood, size, fallback, paused, onDone, onReady}: {
  brand: AssistantBrand;
  mood: AssistantMood;
  size: number;
  fallback: ReactNode;
  paused: boolean;
  onDone: () => void;
  onReady: () => void;
}): React.JSX.Element {
  const reduceMotion = useReduceMotion();
  const foreground = useAppForeground();
  const [shown, setShown] = useState<AssistantMood | null>(null);
  const [lost, setLost] = useState<AssistantMood | null>(null);
  // 다른 모습을 다녀오면 못 푼 장을 다시 푼다.
  if (lost !== null && lost !== mood) setLost(null);
  // 답함에 들어갈 때마다 새 장이다: 끝난 채 서 있던 답함을 다시 부르면 처음부터 돈다.
  const [visit, setVisit] = useState({mood, done: 0});
  if (visit.mood !== mood) setVisit({mood, done: visit.done + (mood === 'done' ? 1 : 0)});
  const failed = lost === mood;
  const wanted = useRef(mood);
  wanted.current = mood;
  const standing = failed || shown !== null;
  useEffect(() => {
    if (standing) onReady();
  }, [standing, onReady]);

  // 움직임이 끝을 알려 주지 못하는 때: 멈춘 그림은 한 바퀴만큼 서 있고, 그림이 늦으면 오래 기다리지 않는다.
  const plays = !reduceMotion && shown === mood && !failed;
  const late = !reduceMotion && !failed;
  useEffect(() => {
    if (mood !== 'done' || plays) return undefined;
    const timer = setTimeout(onDone, late ? ASSISTANT_LATE_MS : assistantLapMs(ASSISTANT_SHEETS[brand].done));
    return () => clearTimeout(timer);
  }, [brand, mood, plays, late, onDone]);

  const sheets = failed ? [] : [...new Set(shown === null ? [mood] : [shown, mood])];
  return (
    <>
      {sheets.map(each => (
        <Sheet
          key={each === 'done' ? `done-${visit.done}` : each}
          brand={brand}
          mood={each}
          size={size}
          shown={each === shown}
          running={!reduceMotion && foreground && !paused}
          onReady={() => each === wanted.current && setShown(each)}
          onLost={() => each === wanted.current && setLost(each)}
          // 다음 그림을 기다리는 동안 끝난 옛 답함은 알리지 않는다.
          onEnd={() => wanted.current === 'done' && onDone()}
        />
      ))}
      {failed || shown === null ? fallback : null}
    </>
  );
}

export function AssistantMotion({brand, mood, size, fallback, paused = false, onDone, onReady}: {
  brand: AgentBrand;
  mood: AssistantMood;
  /** 상자의 한 변(pt). */
  size: number;
  fallback: ReactNode;
  /**
   * `done` 이 끝났다. `done` 에 들어갈 때마다 꼭 한 번 부른다: 「동작 줄이기」 · 그림이 없을 때 · 움직임이 없는 비서에게도 온다(기다리는 화면이 멈추지
   * 않게). 앱이 뒤에 있으면 돌아온 뒤에 온다.
   */
  onDone?: () => void;
  /** 아직 보이지 않는 자리다. 그림만 풀어 두고, 보일 때 첫 칸부터 돈다. */
  paused?: boolean;
  /** 그릴 것이 섰다: 첫 그림이 풀렸거나, 풀지 못해 `fallback` 이 남는다. */
  onReady?: () => void;
}): ReactElement {
  const moving = isAssistantBrand(brand) ? brand : null;
  const told = useRef(onDone);
  told.current = onDone;
  const ready = useRef(onReady);
  ready.current = onReady;
  const stood = useCallback(() => ready.current?.(), []);
  const over = useRef(false);
  const end = useCallback(() => {
    if (over.current) return;
    over.current = true;
    told.current?.();
  }, []);
  useLayoutEffect(() => {
    over.current = false;
  }, [mood, brand]);
  const absent = moving === null;
  useEffect(() => {
    if (mood !== 'done' || !absent) return undefined;
    const timer = setTimeout(end, ASSISTANT_LATE_MS);
    return () => clearTimeout(timer);
  }, [mood, brand, absent, end]);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      // 얼굴 타일(`Avatar`)의 모서리 비율이다.
      style={[layout.box, {width: size, height: size, borderRadius: (size * radius.md) / AVATAR_SIZE}]}
      testID="assistant-motion">
      {moving ? <Player key={moving} brand={moving} mood={mood} size={size} fallback={fallback} paused={paused} onDone={end} onReady={stood} /> : fallback}
    </View>
  );
}

const layout = StyleSheet.create({box: {alignItems: 'center', justifyContent: 'center', overflow: 'hidden', flexShrink: 0}});
