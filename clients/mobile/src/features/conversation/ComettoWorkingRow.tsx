import {comettoEndOf} from '@momo/core/features/cometto/doing';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {Animated, Pressable, StyleSheet, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {EASE_OUT, PRESS_VISUAL_DELAY_MS, WORKING_ROW_FOLD_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {COMETTO_WORK, font, line, PRESSED_OPACITY, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {ComettoSpot, wearsCometto, type ComettoTurn} from '../agents/ComettoSpot';
import {doingLabel, doorHint, useDoingNow} from '../agents/doingNow';
import {endedRunResult} from '../agents/endedRuns';

// =============================================================================
// 대화의 하는 일 줄 (#8097, 확정 시안 「일하는 코메토」의 대화). 답이 나타날 자리에 코메토가 온몸(48)으로 앉아 일하고, 곁에 지금 하는 일을 한마디 적는다.
//
// 하는 일은 초 단위로 바뀌므로 이 줄이 스스로 듣는다(`useDoingNow`).
//
// 일하는 동안의 말은 이 줄 하나다(#8126, `workBelow.ts`). 그래서 누르면 하던 일이 열리고, 소식이 끊긴 것도 이 줄이 말한다.
//
// 답은 이 줄 위에 선다. 턴이 끝나면 말이 먼저 지고(더는 하고 있지 않다) 코메토가 한 번 신난 뒤 줄이 접히며 걷힌다(`useComettoFinale`).
// =============================================================================

export function ComettoWorkingRow({channelId, memberId, name, nowMs, onOpen, opensAgents = false}: {
  channelId: string;
  memberId: string;
  name: string;
  nowMs: number;
  /** 이 일을 연다. 없으면 눌리지 않는다. */
  onOpen?: (memberId: string) => void;
  /** 문이 「일하는 에이전트」를 연다(채널). */
  opensAgents?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const doing = useDoingNow(channelId, memberId, nowMs);
  const {turn: signal, what} = doing;
  const turn = useRef<ComettoTurn>({state: 'working', runId: lastRuns.get(channelId)});
  if (signal !== undefined) {
    turn.current = signal;
    lastRuns.set(channelId, signal.runId);
  }
  const over = signal === undefined && endedRunResult(turn.current.runId) !== undefined;
  const {leaving, leave, tall} = useLeave(over, () => finales.forEach(finish => finish()));
  const said = {
    accessible: !over,
    accessibilityElementsHidden: over,
    importantForAccessibility: over ? 'no-hide-descendants' : 'auto',
    accessibilityLabel: doingLabel(formatMessage, name, doing),
    testID: `working-row-${memberId}`,
  } as const;
  const inside = (
    <>
      <ComettoSpot
        turn={over ? null : turn.current}
        was={turn.current}
        place="talk"
        size={COMETTO_WORK.talk}
        room={COMETTO_WORK.talk}
        live
        onOver={leave}
      />
      {over ? null : (
        <Sentence numberOfLines={2} style={styles.what} testID="cometto-doing">
          {what === '' ? formatMessage('chat.working.body') : what}
        </Sentence>
      )}
    </>
  );
  return (
    <Animated.View style={leaving && [styles.leaving, {opacity: tall, height: tall.interpolate({inputRange: [0, 1], outputRange: [0, ROW_TALL]})}]}>
      {onOpen === undefined ? (
        <View {...said} style={styles.row}>{inside}</View>
      ) : (
        <Pressable
          {...said}
          accessibilityRole="button"
          accessibilityHint={doorHint(formatMessage, name, doing, opensAgents)}
          disabled={over}
          onPress={() => onOpen(memberId)}
          unstable_pressDelay={PRESS_VISUAL_DELAY_MS}
          style={({pressed}) => [styles.row, pressed && styles.pressed]}>
          {inside}
        </Pressable>
      )}
    </Animated.View>
  );
}

/**
 * 대화마다 코메토가 마지막으로 하던 일. 답이 끼어들면 목록은 뒤로 밀린 이 줄을 걷었다 다시 세운다. 답과 끝이 한꺼번에 오면 새로 선 줄은 열린 턴을 한 번도 못 봐서,
 * 이것이 없으면 답이 선 뒤에도 「작업 중…」을 되뇐다(#8126).
 */
const lastRuns = new Map<string, string | undefined>();

/** 마지막 모습만 남은 줄의 높이. 말은 이미 졌다. */
const ROW_TALL = COMETTO_WORK.top + COMETTO_WORK.talk + COMETTO_WORK.bottom;

/** 마지막 모습을 마친 줄은 접히고 나서 걷힌다: 한 번에 빠지면 읽던 글이 줄 하나만큼 툭 내려온다. 접히는 사이 새 일이 오면 도로 선다. */
function useLeave(over: boolean, gone: () => void): {leaving: boolean; leave: () => void; tall: Animated.Value} {
  const reduceMotion = useReduceMotionRef();
  const tall = useRef(new Animated.Value(1)).current;
  const [left, go] = useState(false);
  if (left && !over) go(false);
  const leaving = left && over;
  const done = useRef(gone);
  done.current = gone;
  useEffect(() => {
    if (!leaving) {
      tall.setValue(1);
      return undefined;
    }
    if (reduceMotion.current) {
      done.current();
      return undefined;
    }
    const move = Animated.timing(tall, {toValue: 0, duration: WORKING_ROW_FOLD_MS, easing: EASE_OUT, useNativeDriver: false});
    move.start(({finished}) => finished && done.current());
    return () => move.stop();
  }, [leaving, reduceMotion, tall]);
  return {leaving, leave: () => go(true), tall};
}

/** 마지막 모습을 기다리는 화면. 보통 하나다. */
const finales = new Set<() => void>();
/** 줄이 화면 밖이라 마지막 모습이 없으면 이때 걷는다. */
const FINALE_MOST_MS = 8_000;

/** 자리표시의 열쇠(`turnPlaceholderKey`)에서 방금 끝난 코메토를 마지막 모습이 끝날 때까지 남긴다. 무엇으로 끝났는지 모르면 남기지 않는다. */
export function useComettoFinale(channelId: string, key: string, turns: readonly AgentWorkingSignal[], directory: Directory): string {
  const cometto = directory.members.find(wearsCometto)?.id.toLowerCase();
  const on = cometto !== undefined && key.split('|').includes(cometto);
  const run = useRef<string | undefined>(undefined);
  if (on) run.current = turns.find(turn => turn.memberId.toLowerCase() === cometto)?.runId;
  const [was, become] = useState({channelId, on, stays: false});
  if (was.channelId !== channelId || was.on !== on) {
    become({channelId, on, stays: was.channelId === channelId && was.on && comettoEndOf(endedRunResult(run.current)) !== null});
  }
  const {stays} = was;
  useEffect(() => {
    if (!stays) return undefined;
    const finish = () => become(now => ({...now, stays: false}));
    const timer = setTimeout(finish, FINALE_MOST_MS);
    finales.add(finish);
    return () => {
      clearTimeout(timer);
      finales.delete(finish);
    };
  }, [stays]);
  return stays && !on && cometto !== undefined ? [key, cometto].filter(Boolean).join('|') : key;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row', alignItems: 'center', gap: COMETTO_WORK.gap, paddingTop: COMETTO_WORK.top, paddingBottom: COMETTO_WORK.bottom,
      paddingLeft: COMETTO_WORK.left, paddingRight: space.lg,
    },
    what: {flexShrink: 1, fontSize: font.body, lineHeight: line.body, color: color.agent},
    pressed: {opacity: PRESSED_OPACITY},
    leaving: {overflow: 'hidden'},
  });
