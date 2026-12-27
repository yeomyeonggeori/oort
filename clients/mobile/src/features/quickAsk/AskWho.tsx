import type {AskRest, AskSeat} from '@momo/core/features/quickAsk/model';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useRef} from 'react';
import {Animated, Pressable, ScrollView, StyleSheet, Text, View, type LayoutRectangle} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {ASK_SHAKE_MS, ASK_SHAKE_X, EASE_OUT, WHO_RING_MS, WHO_RING_OPACITY} from '../../design/motion';
import {useReduceTransparency} from '../../design/glass';
import {useStyles} from '../../design/theme';
import {ASK_LAYER, font, homeLook, line, PRESSED_OPACITY, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {useLoop} from '../../lib/useLoop';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {Avatar} from '../conversation/Avatar';
import {deskKey} from './askBook';

/** 쉬는 까닭. 명부가 아는 만큼만이다: 연결이 끊겼는지는 시켜 봐야 안다(`QuickAskLayer`). */
export const REST_WHY = {
  paused: 'quickAsk.who.paused',
  asleep: 'quickAsk.who.asleep',
  unavailable: 'quickAsk.who.unavailable',
} as const satisfies Record<AskRest, string>;

/**
 * 누구에게 시킬지 고르는 얼굴 줄 (#8126, 확정 시안 ask-other 1 C 「얼굴 줄」). 입력칸 바로 위에 얼굴이 서고 고른 얼굴만 이름을 단다. 자판이 떠 있는 채로
 * 고른다. 고를 상대가 하나면 줄이 없다(부르는 쪽이 정한다).
 *
 * - 쉬거나 끊긴 에이전트는 흐리게 선다(`off`). 누르면 고르지 않고 고개만 저으며, 이름과 까닭이 잠깐 펼쳐진다(`nearKey`).
 * - 일하는 얼굴은 둘레가 숨 쉬고, 안 본 답이 있으면 점이 선다.
 */
export function AskWho({seats, chosenId, off, nearKey, directory, busy, fresh, moving, onChoose, onNope}: {
  seats: readonly AskSeat[];
  chosenId: string;
  /** 지금은 시킬 수 없는 얼굴과 그 까닭. */
  off: ReadonlyMap<string, string>;
  /** 까닭을 펼친 흐린 얼굴. */
  nearKey: string | null;
  directory: Directory;
  busy: ReadonlySet<string>;
  fresh: ReadonlySet<string>;
  /** 되풀이해도 되는가. */
  moving: boolean;
  onChoose: (agent: RosterMember) => void;
  onNope: (key: string, why: string) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  // 뒤가 흐려지지 않으면 펼친 까닭이 홈의 글 위에 겹쳐 선다. 그때는 면을 깐다.
  const solid = useReduceTransparency();
  const now = seats.find(({agent}) => deskKey(agent) === chosenId)?.agent.displayName ?? '';
  const ringing = busy.size > 0;
  const ring = useLoop(moving && ringing, WHO_RING_MS, 'swing');
  const shake = useRef(new Animated.Value(0)).current;
  const row = useRef<ScrollView>(null);
  const spots = useRef(new Map<string, LayoutRectangle>());
  // 고른 얼굴이 줄 밖에 있으면 누구에게 시키는지가 화면 어디에도 없다: 이름은 이 줄에만 선다. 줄이 처음 설 때는 움직임 없이 옮겨 둔다.
  const span = useRef(0);
  const scrolled = useRef(0);
  const stood = useRef(false);
  const reveal = (key: string) => {
    const spot = spots.current.get(key);
    if (key !== chosenId || nearKey !== null || spot === undefined || span.current === 0) return;
    const over = spot.x + spot.width + SAFE_GUTTER - span.current;
    const to = over > scrolled.current ? over : Math.max(0, spot.x - SAFE_GUTTER) < scrolled.current ? Math.max(0, spot.x - SAFE_GUTTER) : null;
    if (to !== null) row.current?.scrollTo({x: to, animated: stood.current && moving});
    stood.current = true;
  };
  useEffect(() => {
    if (nearKey === null) return;
    // 줄 끝의 얼굴이면 펼친 까닭이 화면 밖이다.
    const wait = requestAnimationFrame(() => row.current?.scrollTo({x: Math.max(0, (spots.current.get(nearKey)?.x ?? 0) - ASK_LAYER.who), animated: moving}));
    if (moving) {
      shake.setValue(0);
      Animated.timing(shake, {toValue: 1, duration: ASK_SHAKE_MS, easing: EASE_OUT, useNativeDriver: true}).start();
    }
    return () => cancelAnimationFrame(wait);
  }, [nearKey, moving, shake]);
  return (
    <ScrollView
      ref={row}
      horizontal
      showsHorizontalScrollIndicator={false}
      onLayout={event => {
        span.current = event.nativeEvent.layout.width;
        reveal(chosenId);
      }}
      onScroll={event => {
        scrolled.current = event.nativeEvent.contentOffset.x;
      }}
      scrollEventThrottle={16}
      keyboardShouldPersistTaps="always"
      accessibilityRole="radiogroup"
      accessibilityLabel={formatMessage('quickAsk.agent.choose', {name: now})}
      style={styles.scroll}
      contentContainerStyle={styles.row}
      testID="quick-ask-choose">
      {seats.map(({agent}) => {
        const key = deskKey(agent);
        const chosen = key === chosenId;
        const near = key === nearKey;
        const why = off.get(key);
        // 이름은 한 번에 하나만 펼친다.
        const named = nearKey === null ? chosen : near;
        return (
          <Pressable
            key={key}
            accessibilityRole="radio"
            accessibilityState={{checked: chosen, disabled: why !== undefined}}
            accessibilityLabel={why === undefined ? agent.displayName : `${agent.displayName}, ${why}`}
            onLayout={event => {
              spots.current.set(key, event.nativeEvent.layout);
              reveal(key);
            }}
            onPress={() => {
              if (why !== undefined) {
                haptics.warning();
                onNope(key, why);
                return;
              }
              if (chosen) return;
              haptics.selection();
              onChoose(agent);
            }}
            style={({pressed}) => [styles.face, named && styles.named, (chosen || (named && solid)) && styles.chosen, pressed && styles.pressed]}
            testID={`quick-ask-agent-${agent.handle}`}>
            <Animated.View
              style={near ? {transform: [{translateX: shake.interpolate({inputRange: ASK_SHAKE_X.map((_, at) => at / (ASK_SHAKE_X.length - 1)), outputRange: [...ASK_SHAKE_X]})}]} : null}>
              <View style={why !== undefined && styles.off} testID={why === undefined ? undefined : `quick-ask-off-${agent.handle}`}>
                <Avatar directory={directory} memberId={agent.id} size={ASK_LAYER.whoFace} squareRadius={radius.badge} />
              </View>
              {busy.has(key) && why === undefined ? (
                <Animated.View
                  pointerEvents="none"
                  style={[styles.ring, {opacity: ring.interpolate({inputRange: [0, 1], outputRange: [...WHO_RING_OPACITY]})}]}
                  testID={`quick-ask-busy-${agent.handle}`}
                />
              ) : null}
              {fresh.has(key) ? <View pointerEvents="none" style={styles.dot} testID={`quick-ask-fresh-${agent.handle}`} /> : null}
            </Animated.View>
            {named ? (
              <View>
                <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.name}>
                  {agent.displayName}
                </Text>
                {near && why !== undefined ? (
                  <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.why} testID="quick-ask-why">
                    {why}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 그림자와 둘레의 빛이 잘리지 않게 위아래로 넓히고 그만큼 당긴다.
    scroll: {flexGrow: 0, marginTop: -space.sm, marginBottom: ASK_LAYER.whoBottom - space.sm},
    row: {gap: ASK_LAYER.whoGap, paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
    face: {
      minWidth: ASK_LAYER.who,
      minHeight: ASK_LAYER.who,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.sm,
      borderRadius: radius.row,
    },
    named: {paddingLeft: space.xs, paddingRight: space.md},
    chosen: {backgroundColor: homeLook(color).lift, boxShadow: color.elevationRest},
    pressed: {opacity: PRESSED_OPACITY},
    off: {opacity: ASK_LAYER.whoOff},
    ring: {
      position: 'absolute',
      left: -ASK_LAYER.whoRing,
      right: -ASK_LAYER.whoRing,
      top: -ASK_LAYER.whoRing,
      bottom: -ASK_LAYER.whoRing,
      borderRadius: radius.badge + ASK_LAYER.whoRing,
      borderWidth: 2,
      borderColor: color.agent,
    },
    dot: {
      position: 'absolute',
      right: -ASK_LAYER.whoDotOut,
      top: -ASK_LAYER.whoDotOut,
      width: ASK_LAYER.whoDot,
      height: ASK_LAYER.whoDot,
      borderRadius: ASK_LAYER.whoDot / 2,
      backgroundColor: color.accent,
      boxShadow: `0 0 0 2px ${homeLook(color).lift}`,
    },
    name: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    why: {fontSize: font.caption, lineHeight: line.caption, color: color.textMuted},
  });
