import {comettoPlan} from '@momo/core/features/cometto/doing';
import {isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {Animated, Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {COMETTO_SMALL_ART} from '../../design/brand/comettoMotion';
import {ComettoSprite, type ComettoAct} from '../../design/brand/ComettoSprite';
import {ASK_ICON_SIZE, ASK_ICONS} from '../../design/icons';
import {ASK_RING_MS, ASK_RING_OPACITY} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {ASK_LAYER, ASK_SKY, homeLook, PRESSED_OPACITY, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLoop} from '../../lib/useLoop';
import {useComettoFloor} from '../agents/comettoFloor';
import {Avatar} from '../conversation/Avatar';

// =============================================================================
// 위쪽의 작은 얼굴과 이름 (#8126, 확정 시안 phone-1228 1 A). 누구에게 시키는지가 늘 여기 있고, 누르면 상대 목록이 펴진다.
//
// 코메토는 밤하늘 안에 온몸이 앉아 움직이고, 다른 에이전트는 제 얼굴이 동그라미를 채운다. 크기는 자판도 답도 바꾸지 않는다. 일하는 동안에는 둘레가
// 숨 쉰다. 고를 상대가 하나뿐이면 화살표도 목록도 없이 이름만 있고, 코메토는 톡 누르면 놀란다 — 장난이라 화면을 읽어 주는 기능에는 없다.
// =============================================================================

/** 일하는 동안에는 앉은 채로 톡톡 두드린다. 별을 굴리는 그림은 서 있는 자세라 동그라미 안에 서지 않는다. */
const WORKING = comettoPlan({doing: 'working', forMs: 0, handed: false});

export function AskTop({agent, directory, name, title, top, choosing, open, turn, fresh, working, off, act, onActEnd, moving, face, shown, spoken, onPress, onPoke, onNameHeight}: {
  agent: RosterMember;
  directory: Directory;
  name: string;
  title: string;
  /** 동그라미의 위 끝(창 좌표). */
  top: number;
  /** 고를 상대가 둘 이상이다. */
  choosing: boolean;
  /** 목록이 펴져 있다. */
  open: boolean;
  /** 목록이 펴진 만큼(0 ~ 1). 화살표가 함께 돈다. */
  turn: Animated.Value;
  /** 지금 고른 상대가 아닌 쪽에 안 본 답이 있다. */
  fresh: boolean;
  working: boolean;
  /** 지금은 시킬 수 없다. */
  off: boolean;
  /** 코메토가 한 번 하는 움직임. */
  act: ComettoAct | null;
  onActEnd: () => void;
  /** 되풀이해도 되는가. */
  moving: boolean;
  /** 동그라미가 하단 줄에서 여기까지 오는 움직임. */
  face: React.ComponentProps<typeof Animated.View>['style'];
  /** 이름의 투명도: 얼굴이 닿은 뒤에 보인다. */
  shown: Animated.AnimatedMultiplication<number>;
  /** 화면을 읽어 주는 기능이 층 안에서 시작할 자리. */
  spoken: React.Ref<View> | undefined;
  onPress: () => void;
  /** 톡 눌렀다. 지금 놀 때가 아니면 없다. */
  onPoke: (() => void) | undefined;
  onNameHeight: (height: number) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const cometto = isDefaultIdentity(agent);
  // 이 층이 서 있는 동안 아래 화면의 코메토는 가만히 있는다(#8097).
  useComettoFloor('ask', true);
  const ring = useLoop(moving && working, ASK_RING_MS, 'swing');
  const label = [formatMessage('quickAsk.agent.choose', {name}), fresh ? formatMessage('quickAsk.bar.answer') : null].filter(Boolean).join(', ');
  return (
    <View pointerEvents="box-none" style={[styles.place, {top}]}>
      <Pressable
        ref={choosing ? spoken : undefined}
        accessible={choosing}
        accessibilityRole={choosing ? 'button' : undefined}
        accessibilityLabel={choosing ? label : undefined}
        accessibilityState={choosing ? {expanded: open} : undefined}
        hitSlop={{left: ASK_LAYER.nameReach, right: ASK_LAYER.nameReach, bottom: ASK_LAYER.nameDrop}}
        onPress={choosing ? onPress : onPoke}
        style={({pressed}) => [styles.press, choosing && pressed && styles.pressed]}
        testID="quick-ask-who">
        <Animated.View style={[styles.face, face]} testID="quick-ask-seat">
          <View style={[styles.window, cometto && styles.sky, off && !cometto && styles.off]}>
            {cometto ? (
              <View style={styles.sprite} testID="quick-ask-cometto">
                <ComettoSprite
                  size={ASK_LAYER.sprite}
                  pad={0}
                  art={COMETTO_SMALL_ART}
                  doing={off ? 'asleep' : 'idle'}
                  plan={working ? WORKING : undefined}
                  act={act}
                  onActEnd={onActEnd}
                />
              </View>
            ) : (
              <Avatar directory={directory} memberId={agent.id} size={ASK_LAYER.face} squareRadius={ASK_LAYER.face / 2} />
            )}
          </View>
          {working ? (
            <Animated.View
              pointerEvents="none"
              style={[styles.ring, {opacity: ring.interpolate({inputRange: [0, 1], outputRange: [...ASK_RING_OPACITY]})}]}
              testID="quick-ask-working"
            />
          ) : null}
        </Animated.View>
        <Animated.View
          ref={choosing ? undefined : spoken}
          accessible={!choosing}
          accessibilityRole={choosing ? undefined : 'header'}
          accessibilityLabel={choosing ? undefined : title}
          onLayout={event => onNameHeight(event.nativeEvent.layout.height)}
          style={[styles.nameAt, {opacity: shown}]}
          testID="quick-ask-name">
          <View style={[styles.name, choosing && styles.nameOpen]}>
            <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.nameText}>
              {name}
            </Text>
            {choosing ? (
              <Animated.View style={{transform: [{rotate: turn.interpolate({inputRange: [0, 1], outputRange: ['0deg', '180deg']})}]}}>
                <Image source={ASK_ICONS.open} style={styles.chevron} testID="quick-ask-open" />
              </Animated.View>
            ) : null}
          </View>
          {/* 알약의 자식이 아니라 곁이다: 그림자로 그린 알약의 테두리는 제 자식 위에 그려져 점을 가른다. */}
          {choosing && fresh ? <View pointerEvents="none" style={styles.dot} testID="quick-ask-fresh" /> : null}
        </Animated.View>
      </Pressable>
    </View>
  );
}

const buildStyles = (color: Palette) => {
  const {lift, line} = homeLook(color);
  return StyleSheet.create({
    place: {position: 'absolute', left: 0, right: 0, alignItems: 'center'},
    press: {alignItems: 'center'},
    pressed: {opacity: PRESSED_OPACITY},
    face: {width: ASK_LAYER.face, height: ASK_LAYER.face, borderRadius: ASK_LAYER.face / 2, boxShadow: color.elevationRest},
    window: {width: ASK_LAYER.face, height: ASK_LAYER.face, borderRadius: ASK_LAYER.face / 2, overflow: 'hidden'},
    sky: {experimental_backgroundImage: ASK_SKY},
    off: {opacity: ASK_LAYER.off},
    sprite: {position: 'absolute', left: ASK_LAYER.spriteAt, top: ASK_LAYER.spriteAt},
    ring: {
      position: 'absolute',
      left: -ASK_LAYER.ring,
      right: -ASK_LAYER.ring,
      top: -ASK_LAYER.ring,
      bottom: -ASK_LAYER.ring,
      borderRadius: ASK_LAYER.face / 2 + ASK_LAYER.ring,
      borderWidth: ASK_LAYER.ringWidth,
      borderColor: color.agent,
    },
    nameAt: {marginTop: -ASK_LAYER.nameOverlap},
    name: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: ASK_LAYER.nameGap,
      minHeight: ASK_LAYER.name,
      paddingHorizontal: ASK_LAYER.namePad,
      borderRadius: ASK_LAYER.nameRadius,
      backgroundColor: lift,
      boxShadow: `${color.elevationRest}, 0px 0px 0px 0.5px ${line}`,
    },
    nameOpen: {paddingRight: ASK_LAYER.namePadOpen},
    nameText: {maxWidth: ASK_LAYER.nameMaxWidth, fontSize: ASK_LAYER.nameFont, lineHeight: ASK_LAYER.nameLine, fontWeight: '600', color: color.text},
    chevron: {width: ASK_ICON_SIZE.open, height: ASK_ICON_SIZE.open, tintColor: color.icon},
    dot: {
      position: 'absolute',
      right: -ASK_LAYER.dotOut,
      top: -ASK_LAYER.dotOut,
      width: ASK_LAYER.dot,
      height: ASK_LAYER.dot,
      borderRadius: ASK_LAYER.dot / 2,
      backgroundColor: color.accent,
      boxShadow: `0px 0px 0px 2px ${lift}`,
    },
  });
};
