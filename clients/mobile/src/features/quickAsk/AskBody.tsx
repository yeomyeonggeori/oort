import {isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState} from 'react';
import {Animated, Pressable, StyleSheet, View} from 'react-native';

import {ComettoSprite, type ComettoAct} from '../../design/brand/ComettoSprite';
import {ASK_REDUCED_MS, COMETTO_SPRING, EASE_OUT, SEAT_ENTER, SEAT_LEAVE} from '../../design/motion';
import {ASK_LAYER} from '../../design/tokens';
import {useComettoFloor} from '../agents/comettoFloor';
import {AgentPlate, type PlateBeat, type PlateMood} from './AgentPlate';
import {deskKey} from './askBook';

// =============================================================================
// 앉은 에이전트 (#8126, 확정 시안 ask-other 2 A). 코메토는 몸으로, 다른 에이전트는 제 얼굴로 앉는다.
//
// 다시 고르면 있던 쪽은 비켜나고(230ms) 고른 쪽이 그 자리로 들어온다. 「동작 줄이기」면 옮겨 다니지 않고 바로 바뀐다. 톡 누르면 코메토는 놀라고 얼굴은
// 글쇠처럼 눌린다 — 장난이라 화면을 읽어 주는 기능에는 없다.
// =============================================================================

interface Sitter {
  readonly key: string;
  /** 앉을 때마다 새 번호다. 비켜나는 동안에도 같은 부품이라 그림이 다시 풀리지 않는다. */
  readonly id: number;
  readonly agent: RosterMember;
  /** 오른쪽(1)에서 들어오나 왼쪽(-1)에서 들어오나. 비켜날 때는 그 반대쪽으로 간다. */
  readonly dir: 1 | -1;
  readonly leaving: boolean;
}

export function AskBody({agent, order, directory, doing, mood, act, onActEnd, beat, leaning, moving, reduceMotion, onPoke}: {
  agent: RosterMember;
  /** 고르는 줄에 선 차례(`deskKey`). 뒤에 선 얼굴은 오른쪽에서, 앞에 선 얼굴은 왼쪽에서 들어온다. */
  order: readonly string[];
  directory: Directory;
  /** 코메토가 하던 일. */
  doing: 'idle' | 'work' | 'asleep';
  /** 다른 에이전트의 얼굴이 하던 일. */
  mood: PlateMood;
  act: ComettoAct | null;
  onActEnd: () => void;
  beat: PlateBeat | null;
  leaning: boolean;
  /** 되풀이해도 되는가. */
  moving: boolean;
  reduceMotion: boolean;
  /** 톡 눌렀다. 지금 놀 때가 아니면 없다. */
  onPoke: (() => void) | undefined;
}): React.JSX.Element {
  const key = deskKey(agent);
  // 이 층이 서 있는 동안 아래 화면의 코메토는 가만히 있는다(#8097).
  useComettoFloor('ask', true);
  const [sitters, setSitters] = useState<readonly Sitter[]>([{key, id: 0, agent, dir: 1, leaving: false}]);
  const now = sitters.find(each => !each.leaving);
  // 그리기 전에 바꾼다: 고른 얼굴이 한 박자 늦게 서지 않는다.
  if (now?.key !== key) {
    const dir: Sitter['dir'] = order.indexOf(key) < order.indexOf(now?.key ?? '') ? -1 : 1;
    setSitters([...(reduceMotion || now === undefined ? [] : [{...now, dir, leaving: true}]), {key, id: (now?.id ?? 0) + 1, agent, dir, leaving: false}]);
  }
  return (
    <>
      {sitters.map(each => (
        <Seated
          key={each.id}
          dir={each.dir}
          leaving={each.leaving}
          entering={each.id > 0}
          reduceMotion={reduceMotion}
          onGone={() => setSitters(all => all.filter(other => other.id !== each.id))}>
          {isDefaultIdentity(each.agent) ? (
            <ComettoSprite size={ASK_LAYER.bot} doing={each.leaving ? 'idle' : doing} act={each.leaving ? null : act} onActEnd={onActEnd} />
          ) : (
            <View style={layout.plate}>
              <AgentPlate
                directory={directory}
                memberId={each.agent.id}
                size={ASK_LAYER.plate}
                thick={ASK_LAYER.plateThick}
                mood={each.leaving ? 'rest' : mood}
                moving={moving && !each.leaving}
                leaning={leaning && !each.leaving}
                beat={each.leaving ? null : beat}
              />
            </View>
          )}
        </Seated>
      ))}
      <Pressable
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onPress={onPoke}
        style={layout.poke}
        testID={isDefaultIdentity(agent) ? 'quick-ask-cometto' : 'quick-ask-plate'}
      />
    </>
  );
}

function Seated({dir, leaving, entering, reduceMotion, onGone, children}: {
  dir: 1 | -1;
  leaving: boolean;
  entering: boolean;
  reduceMotion: boolean;
  onGone: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  const [plan] = useState(() => (!entering ? 'stay' : reduceMotion ? 'appear' : 'enter'));
  const come = useRef(new Animated.Value(plan === 'enter' ? 0 : 1)).current;
  const go = useRef(new Animated.Value(0)).current;
  const seen = useRef(new Animated.Value(plan === 'stay' ? 1 : 0)).current;
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    if (plan === 'stay') return;
    const native = {useNativeDriver: true} as const;
    const delay = plan === 'enter' ? SEAT_ENTER.delayMs : 0;
    Animated.parallel([
      ...(plan === 'enter' ? [Animated.spring(come, {...COMETTO_SPRING, ...native, delay, toValue: 1})] : []),
      Animated.timing(seen, {...native, delay, toValue: 1, duration: plan === 'enter' ? SEAT_ENTER.fadeMs : ASK_REDUCED_MS}),
    ]).start();
  }, [plan, come, seen]);
  useEffect(() => {
    if (!leaving) return undefined;
    const out = {useNativeDriver: true, duration: SEAT_LEAVE.ms, easing: EASE_OUT} as const;
    Animated.parallel([Animated.timing(go, {...out, toValue: 1}), Animated.timing(seen, {...out, toValue: 0})]).start();
    // 움직임의 끝을 기다리지 않는다: 멈추면 그 소식이 오지 않는다.
    const timer = setTimeout(() => gone.current(), SEAT_LEAVE.ms);
    return () => clearTimeout(timer);
  }, [leaving, go, seen]);
  const step = (value: Animated.Value, from: number, to: number) => value.interpolate({inputRange: [0, 1], outputRange: [from, to]});
  const tilt = (value: Animated.Value, from: number, to: number) => value.interpolate({inputRange: [0, 1], outputRange: [`${from}deg`, `${to}deg`]});
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        layout.sitter,
        {
          opacity: seen,
          transform: [
            {translateX: Animated.add(step(come, SEAT_ENTER.x * dir, 0), step(go, 0, SEAT_LEAVE.x * dir))},
            {translateY: Animated.add(step(come, SEAT_ENTER.y, 0), step(go, 0, SEAT_LEAVE.y))},
            {rotate: tilt(come, SEAT_ENTER.deg * dir, 0)},
            {rotate: tilt(go, 0, SEAT_LEAVE.deg * dir)},
            {scale: Animated.multiply(step(come, SEAT_ENTER.scale, 1), step(go, 1, SEAT_LEAVE.scale))},
          ],
        },
      ]}>
      {children}
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  sitter: {position: 'absolute', left: 0, top: 0, width: ASK_LAYER.bot, height: ASK_LAYER.bot},
  plate: {position: 'absolute', left: (ASK_LAYER.bot - ASK_LAYER.plate) / 2, top: ASK_LAYER.plateTop},
  poke: {position: 'absolute', top: '16%', right: '12%', bottom: '15%', left: '18%'},
});
