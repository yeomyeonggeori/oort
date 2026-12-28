import {WAIT_APPEAR_MS, WAIT_LEAVE_MS, WAIT_WORDS} from '@momo/core/features/waiting/ladder';
import {WAIT_SIZE} from '@momo/core/features/waiting/roller';
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, StyleSheet, useWindowDimensions, View} from 'react-native';

import {useLaunchHold, useLaunching} from '../../boot/launch';
import {ComettoSmall} from '../../design/brand/ComettoSmall';
import {EASE_OUT, ENTRY_RISE} from '../../design/motion';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useOnline} from '../inbox/useOnline';
import {ComettoWait} from '../waiting/ComettoWait';
import {useWait, waitNow} from '../waiting/useWait';

// =============================================================================
// 대화의 기다림 둘 (#8097): 대화를 열 때(`EntryWait`, 확정 시안 logo-motion B)와 지난 글을 이어 받을 때(`OlderWait`, 새로 받기와 같은 작은 코메토).
//
// 글을 받는 동안(`timeline-loading`)과 받은 글이 자리에 앉는 동안(`timeline-entry-veil`)은 목록에게는 다른 화면이지만 사람에게는 한 번의 기다림이다. 그래서 시계도
// 그림도 하나다. 0.3초 안에 열리면 아무것도 보이지 않고, 열리면 글이 바로 서고 코메토는 그 위에서 0.3초 물러난다.
//
// 앱을 켠 기다림이 이 대화로 이어졌으면(알림을 눌러 켰을 때) 켜는 코메토가 그대로 기다린다. 둘 다 창의 한가운데에 서므로 그림이 옮겨 가지 않는다.
// =============================================================================

export function EntryWait({waiting}: {waiting: boolean}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const launching = useLaunching();
  const [lent] = useState(launching);
  useLaunchHold(lent && waiting, {framed: true, speak: formatMessage, joins: true});
  // 시계는 화면이 선 때부터 간다. 화면을 짜는 동안은 어차피 아무것도 그리지 못하고, 그 시간까지 세면 빨리 열린 대화에서도 코메토가 번쩍인다.
  const [stood, setStood] = useState(false);
  useEffect(() => setStood(true), []);
  // 다시 기다리면(실패한 뒤 「다시 시도」) 새 기다림이다.
  const [turn, setTurn] = useState({waiting, count: 0});
  if (turn.waiting !== waiting) setTurn({waiting, count: turn.count + (waiting ? 1 : 0)});
  return stood ? <Waiting key={turn.count} waiting={waiting} lent={lent} launching={launching} /> : null;
}

function Waiting({waiting, lent, launching}: {waiting: boolean; lent: boolean; launching: boolean}): React.JSX.Element | null {
  const {height} = useWindowDimensions();
  const formatMessage = useFormatMessage();
  const online = useOnline();
  const [since] = useState(waitNow);
  const {act, word} = useWait({since, offline: !online, ready: !waiting});
  if (act === 'none' || launching || (lent && act === 'leave')) return null;
  const told = word === null ? null : WAIT_WORDS[word];
  return (
    <View pointerEvents="box-none" style={[layout.center, {top: (height - WAIT_SIZE.hero) / 2}]} testID="timeline-wait">
      <ComettoWait
        act={act}
        words={told === null ? null : {title: formatMessage(told.title), detail: told.detail && formatMessage(told.detail)}}
        testID="timeline-cometto"
      />
    </View>
  );
}

/**
 * 끊긴 채 연 대화인가. 읽기가 잘못된 것이 아니라 아직 붙지 못한 것이라 실패라고 말하지 않고 기다리며, 다시 붙으면 스스로 읽는다. 붙어 있는데 읽지 못한 것은 실패이고,
 * 다시 시도는 사람이 한다.
 */
export function useCutOff(failed: boolean, retry: (() => void) | undefined): boolean {
  const online = useOnline();
  const [cut, setCut] = useState(false);
  if (cut !== (failed && (cut || !online))) setCut(!cut);
  useEffect(() => {
    if (cut && online) retry?.();
  }, [cut, online, retry]);
  return cut;
}

/**
 * 지난 글을 이어 받는 동안. 작은 자리라 놀지도 말하지도 않는다. 그사이 어느 끝에서든 당기면(`resting`) 당긴 쪽의 코메토에게 자리를 비켜 물러나고, 그쪽이 끝난
 * 뒤에도 아직 받는 중이면 새로 기다린다: 한 화면에 큰 움직임은 하나다(ADR-0179 증보).
 */
export function OlderWait({resting}: {resting: boolean}): React.JSX.Element {
  const [turn, setTurn] = useState({resting, count: 0});
  if (turn.resting !== resting) setTurn({resting, count: turn.count + (resting ? 0 : 1)});
  return <Older key={turn.count} resting={resting} />;
}

function Older({resting}: {resting: boolean}): React.JSX.Element | null {
  const online = useOnline();
  const [since] = useState(waitNow);
  const {act} = useWait({since, offline: !online, ready: resting});
  const [ink] = useState(() => new Animated.Value(0));
  const waits = act !== 'none';
  const leaves = act === 'leave';
  useEffect(() => {
    if (!waits) return;
    Animated.timing(ink, {toValue: leaves ? 0 : 1, duration: leaves ? WAIT_LEAVE_MS : WAIT_APPEAR_MS, easing: EASE_OUT, isInteraction: false, useNativeDriver: true}).start();
  }, [waits, leaves, ink]);
  return waits ? (
    <Animated.View style={{opacity: ink}} testID="timeline-older-cometto">
      <ComettoSmall rocking={!leaves} asleep={act === 'off'} testID="timeline-older-small" />
    </Animated.View>
  ) : null;
}

/** 연 대화의 글이 떠오르며 나타난다. 「동작 줄이기」에서는 자리를 옮기지 않고 나타나기만 한다. */
export function useEntryRise(waiting: boolean): {opacity: Animated.Value; rise: Animated.AnimatedNode} {
  const reduceMotion = useReduceMotionRef();
  const [shown] = useState(() => new Animated.Value(1));
  const [from] = useState(() => new Animated.Value(ENTRY_RISE.from));
  const hid = useRef(false);
  // 글이 서는 그 장에서 바로 떠오르기 시작한다: 그린 뒤에 시작하면 글이 그만큼 늦게 보인다.
  useLayoutEffect(() => {
    if (waiting) {
      hid.current = true;
      shown.setValue(0);
      return;
    }
    // 가린 적이 없으면(스레드 · 빈 대화) 떠오를 것도 없다.
    if (!hid.current) return;
    hid.current = false;
    from.setValue(reduceMotion.current ? 0 : ENTRY_RISE.from);
    Animated.timing(shown, {toValue: 1, duration: ENTRY_RISE.ms, easing: EASE_OUT, isInteraction: false, useNativeDriver: true}).start();
  }, [waiting, shown, from, reduceMotion]);
  return useMemo(() => ({opacity: shown, rise: Animated.multiply(from, Animated.subtract(1, shown))}), [shown, from]);
}

const layout = StyleSheet.create({center: {position: 'absolute', left: 0, right: 0, alignItems: 'center'}});
