import React, {useEffect, useRef, useState} from 'react';
import {Animated, Easing, Image, StyleSheet, View} from 'react-native';

import {COMETTO_HOP_MS, COMETTO_HOP_RISE} from '../../design/motion';
import {ASK_LAYER} from '../../design/tokens';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {useAppForeground} from '../readState/useViewingBeat';
import {
  COMETTO_ASLEEP_FRAME,
  COMETTO_CHORE,
  COMETTO_COLUMNS,
  COMETTO_LINES,
  COMETTO_PAD,
  COMETTO_ROLL_AT,
  COMETTO_SHEETS,
  type ComettoChore,
  type ComettoMove,
} from './comettoMotion';

// =============================================================================
// 코메토의 그림 재생기 (#8126). 그림 한 장을 창(한 칸) 뒤에서 밀어 가며 차례로 보여 준다. 새 의존이 없다.
//
// - **도는 시계는 하나다.** 지금 보이는 장이 서 있을 시간만큼의 타이머 하나이고, 그 시간이 지나면 이 부품만 다시 그린다(초당 여섯에서 여덟 번).
//   화면 주사율로 도는 애니메이션을 걸지 않는다 — 가만히 있는 1초에 60번 깨우지 않으려는 것이다.
// - **멈추는 때**: 앱이 뒤에 있을 때 · 「동작 줄이기」 · 쉬는 코메토(눈을 감은 한 장). 그때 타이머는 없다.
// - **보이는 한 장만 푼다.** 움직임이 바뀔 때만 다음 장이 뒤에서 풀리고, 다 풀린 뒤에 바꾼다(빈 칸이 보이지 않게). 앞의 장은 바로 내린다.
// =============================================================================

/** 한 번 하고 하던 일로 돌아가는 움직임. 같은 움직임을 다시 시키려면 `id` 를 바꾼다. */
export interface ComettoAct {
  readonly move: ComettoMove;
  readonly id: number;
}

interface Play {
  readonly move: ComettoMove;
  readonly id: number;
  readonly step: number;
  readonly loops: number;
  /** 톡톡 ↔ 굴리기를 바꾸려고 뛰는 중. */
  readonly hop: boolean;
}

const NO_ACT = 0;
const FIRST: ComettoChore = 'tap';
const from = (move: ComettoMove, id: number): Play => ({move, id, step: 0, loops: 0, hop: false});
const isChore = (move: ComettoMove): move is ComettoChore => move in COMETTO_CHORE;

/** 창(그림 한 칸)의 한 변. 나머지는 사방의 여백이다. */
const PANE = ASK_LAYER.bot / (1 + 2 * COMETTO_PAD);

export function ComettoSprite({
  doing,
  act = null,
  onActEnd,
  paused = false,
}: {
  /** 하던 일: 쉬기 · 일하기(톡톡 ↔ 굴리기) · 잠. */
  doing: 'idle' | 'work' | 'asleep';
  act?: ComettoAct | null;
  onActEnd?: () => void;
  /** 지금 서 있는 장에서 멈춰 선다(하단 줄이 덮였거나, 오래 걸리는 일). */
  paused?: boolean;
}): React.JSX.Element {
  const reduceMotion = useReduceMotion();
  const foreground = useAppForeground();
  const [chore, setChore] = useState<ComettoChore>(FIRST);
  const still = reduceMotion || doing === 'asleep';
  const wanted: ComettoMove = act !== null && !still ? act.move : doing === 'work' ? (still ? FIRST : chore) : 'idle';
  const wantedId = act !== null && !still ? act.id : NO_ACT;
  const [play, setPlay] = useState<Play>(() => from(wanted, wantedId));
  /** 지금 서 있는 장들 가운데 다 풀린 것. */
  const [ready, setReady] = useState<readonly ComettoMove[]>([]);

  const line = COMETTO_LINES[play.move];
  const lastLoop = isChore(play.move) && play.loops + 1 >= COMETTO_CHORE[play.move];
  const next: ComettoChore = play.move === 'tap' ? 'roll' : 'tap';
  // 보이는 장 · 바꾸려는 장 · 뛰어오르기 전에 미리 풀어 둘 장.
  const sheets = [...new Set([play.move, wanted, ...(doing === 'work' && !still && lastLoop ? [next] : [])])];

  // 내려간 장은 잊는다 — 다시 세우면 처음부터 풀린다.
  const standing = sheets.join(' ');
  useEffect(() => {
    setReady(now => (now.every(move => standing.includes(move)) ? now : now.filter(move => standing.includes(move))));
  }, [standing]);
  // 바꿀 장이 다 풀렸으면 바꾼다. 같은 장을 다시 시키면 처음부터 돈다.
  const canShow = wanted === play.move ? wantedId !== play.id : ready.includes(wanted);
  useEffect(() => {
    if (!canShow) return;
    setPlay(from(wanted, wantedId));
    setReady([wanted]);
  }, [canShow, wanted, wantedId]);
  useEffect(() => {
    if (doing !== 'work') setChore(FIRST);
  }, [doing]);

  const rise = useRef(new Animated.Value(0)).current;
  useEffect(() => () => rise.stopAnimation(), [rise]);
  const ended = useRef(onActEnd);
  ended.current = onActEnd;
  const running = !still && foreground && !paused;
  useEffect(() => {
    if (!running) return undefined;
    if (play.hop) {
      const half = {duration: COMETTO_HOP_MS / 2, useNativeDriver: true} as const;
      Animated.sequence([
        Animated.timing(rise, {...half, toValue: 1, easing: Easing.out(Easing.sin)}),
        Animated.timing(rise, {...half, toValue: 0, easing: Easing.in(Easing.sin)}),
      ]).start();
      // 그림은 꼭대기에서 바꾼다. 겹쳐 비추면 꼬리가 둘로 보인다.
      const top = setTimeout(() => setChore(next), half.duration);
      return () => clearTimeout(top);
    }
    const timer = setTimeout(() => {
      if (play.step + 1 < line.length) setPlay({...play, step: play.step + 1});
      else if (play.id !== NO_ACT) ended.current?.();
      else if (lastLoop) setPlay({...play, step: 0, hop: true});
      else setPlay({...play, step: 0, loops: play.loops + 1});
    }, line[play.step]?.ms ?? 0);
    return () => clearTimeout(timer);
  }, [running, play, line, lastLoop, next, rise]);

  const frame =
    doing === 'asleep' ? COMETTO_ASLEEP_FRAME : still ? COMETTO_SHEETS[play.move].still : line[play.step]?.frame ?? 0;
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[
        layout.box,
        {transform: [{translateY: rise.interpolate({inputRange: [0, 1], outputRange: [0, -COMETTO_HOP_RISE * PANE]})}]},
      ]}
      testID="cometto-sprite">
      {sheets.map(move => {
        const {source, ms} = COMETTO_SHEETS[move];
        const shown = move === play.move;
        const at = shown ? frame : 0;
        return (
          <View key={move} style={[layout.pane, move === 'roll' && layout.rolling, !shown && layout.waiting]}>
            <Image
              source={source}
              fadeDuration={0}
              onLoad={() => setReady(now => (now.includes(move) ? now : [...now, move]))}
              resizeMode="stretch"
              style={{
                width: COMETTO_COLUMNS * PANE,
                height: Math.ceil(ms.length / COMETTO_COLUMNS) * PANE,
                transform: [
                  {translateX: -(at % COMETTO_COLUMNS) * PANE},
                  {translateY: -Math.floor(at / COMETTO_COLUMNS) * PANE},
                ],
              }}
              testID={shown ? `cometto-${move}-${frame}` : `cometto-next-${move}`}
            />
          </View>
        );
      })}
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  box: {width: ASK_LAYER.bot, height: ASK_LAYER.bot},
  pane: {
    position: 'absolute',
    left: COMETTO_PAD * PANE,
    top: COMETTO_PAD * PANE,
    width: PANE,
    height: PANE,
    overflow: 'hidden',
  },
  rolling: {left: (COMETTO_PAD + COMETTO_ROLL_AT.x) * PANE, top: (COMETTO_PAD + COMETTO_ROLL_AT.y) * PANE},
  waiting: {opacity: 0},
});
