import type {AskRest, AskSeat} from '@momo/core/features/quickAsk/model';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {blend} from '@momo/core/design/scrim';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, findNodeHandle, Image, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {ASK_ICON_SIZE, ASK_ICONS} from '../../design/icons';
import {ASK_MENU, EASE_OUT} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {ASK_LAYER, font, homeLook, line, PRESSED_OPACITY, SAFE_GUTTER, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {Avatar} from '../conversation/Avatar';
import {deskKey} from './askBook';

/** 쉬는 까닭. 명부가 아는 만큼만이다: 연결이 끊겼는지는 시켜 봐야 안다(`QuickAskLayer`). */
export const REST_WHY = {
  paused: 'quickAsk.who.paused',
  asleep: 'quickAsk.who.asleep',
  unavailable: 'quickAsk.who.unavailable',
} as const satisfies Record<AskRest, string>;

export interface AskDrop {
  /** 펴져 있다(펴지는 중이거나). */
  readonly open: boolean;
  /** 화면에 서 있다: 걷히는 동안도 참이다. */
  readonly stands: boolean;
  /** 펴진 만큼(0 ~ 1). */
  readonly at: Animated.Value;
  readonly set: (open: boolean) => void;
}

/** 목록이 펴지고 걷히는 상태. 「동작 줄이기」면 바로 서고 바로 걷힌다. */
export function useAskDrop(calm: boolean): AskDrop {
  const [at] = useState(() => new Animated.Value(0));
  const [open, setOpen] = useState(false);
  const [stands, setStands] = useState(false);
  const still = useRef(calm);
  still.current = calm;
  const set = useCallback((next: boolean) => {
    setOpen(next);
    if (next) setStands(true);
    Animated.timing(at, {
      toValue: next ? 1 : 0,
      duration: still.current ? 0 : next ? ASK_MENU.openMs : ASK_MENU.closeMs,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start(({finished}) => {
      // 걷히는 사이 다시 펴면 그쪽이 이어받는다.
      if (finished && !next) setStands(false);
    });
  }, [at]);
  useEffect(() => () => at.stopAnimation(), [at]);
  return useMemo(() => ({open, stands, at, set}), [open, stands, at, set]);
}

/**
 * 누구에게 시킬지 고르는 목록 (#8126, 확정 시안 phone-1228 1 A). 이름 알약 바로 아래에 떠서 펴진다. 시트도 `Modal` 도 아니다: 자판이 그대로 있어야 한다.
 * 여섯 줄을 넘거나 자판 위에 다 들어가지 않으면 안에서 구른다. 바깥을 누르거나 고르면 걷힌다.
 *
 * 지금은 시킬 수 없는 에이전트는 흐리게 서고 까닭이 그 줄에 있다. 눌러도 고르지 않고 까닭을 읽어 준다.
 */
export function AskMenu({drop, seats, chosenId, off, fresh, busy, directory, top, room, onChoose, onAway}: {
  drop: AskDrop;
  seats: readonly AskSeat[];
  chosenId: string;
  /** 지금은 시킬 수 없는 얼굴과 그 까닭. */
  off: ReadonlyMap<string, string>;
  /** 안 본 답이 있는 얼굴 · 지금 일하는 얼굴. */
  fresh: ReadonlySet<string>;
  busy: ReadonlySet<string>;
  directory: Directory;
  /** 목록의 위 끝(창 좌표)과 가장 큰 높이. */
  top: number;
  room: number;
  onChoose: (agent: RosterMember) => void;
  /** 고를 수 없는 줄을 눌렀다. */
  onAway: (why: string) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {width, fontScale} = useWindowDimensions();
  // 큰 글자면 폭도 줄도 함께 자란다. 이름이 두 글자만 남지 않게.
  const grown = Math.min(BAR_CONTROL_MAX_SCALE, Math.max(1, fontScale));
  const wide = Math.min(width - 2 * SAFE_GUTTER, ASK_LAYER.menuWidth * grown);
  const rowHigh = Math.round(ASK_LAYER.menuRow * grown);
  const high = Math.min(room, Math.min(seats.length, ASK_LAYER.menuRows) * rowHigh + 2 * ASK_LAYER.menuPad);
  const rolls = seats.length * rowHigh + 2 * ASK_LAYER.menuPad > high;
  const list = useRef<ScrollView>(null);
  // 고른 얼굴이 아래에 있으면 그 줄이 보이게 선다. 더 있다는 것은 막대가 한 번 비춘다.
  const [from] = useState(() => {
    const end = (seats.findIndex(({agent}) => deskKey(agent) === chosenId) + 1) * rowHigh + 2 * ASK_LAYER.menuPad;
    return Math.max(0, end - high);
  });
  useEffect(() => {
    if (rolls) list.current?.flashScrollIndicators();
  }, [rolls]);
  // 화면을 읽어 주는 기능은 지금 고른 줄에서 시작하고, 펴져 있는 동안 이 목록 안에만 있다.
  const here = useRef<View>(null);
  useEffect(() => {
    const handle = findNodeHandle(here.current);
    if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
  }, []);
  return (
    <View
      accessibilityViewIsModal={drop.open}
      onAccessibilityEscape={() => drop.set(false)}
      pointerEvents={drop.open ? 'auto' : 'none'}
      style={StyleSheet.absoluteFill}
      testID="quick-ask-menu">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={formatMessage('common.action.close')}
        onPress={() => drop.set(false)}
        style={StyleSheet.absoluteFill}
        testID="quick-ask-menu-away"
      />
      <Animated.View
        style={[
          styles.menu,
          {
            top,
            left: (width - wide) / 2,
            width: wide,
            height: high,
            opacity: drop.at,
            transform: [
              {translateY: drop.at.interpolate({inputRange: [0, 1], outputRange: [ASK_MENU.y, 0]})},
              {scale: drop.at.interpolate({inputRange: [0, 1], outputRange: [ASK_MENU.scale, 1]})},
            ],
          },
        ]}>
        <ScrollView
          ref={list}
          accessibilityRole="radiogroup"
          contentContainerStyle={styles.body}
          contentOffset={{x: 0, y: from}}
          keyboardShouldPersistTaps="always"
          scrollEnabled={rolls}
          showsVerticalScrollIndicator={rolls}
          style={styles.list}
          testID="quick-ask-choose">
          {seats.map(({agent}) => {
            const key = deskKey(agent);
            const chosen = key === chosenId;
            const why = off.get(key);
            // 바깥에서 붙은 에이전트가 한동안 오지 않았다. 끊긴 것이 아니라 시킬 수 있다.
            const note = why ?? (agent.hostOnline === false && !busy.has(key) ? formatMessage('quickAsk.who.idle') : null);
            const unseen = fresh.has(key);
            return (
              <Pressable
                key={key}
                ref={chosen ? here : undefined}
                accessibilityRole="radio"
                accessibilityState={{checked: chosen, disabled: why !== undefined}}
                accessibilityLabel={[agent.displayName, note, unseen ? formatMessage('quickAsk.bar.answer') : null].filter(Boolean).join(', ')}
                onPress={() => {
                  if (why !== undefined) {
                    haptics.warning();
                    onAway(why);
                    return;
                  }
                  drop.set(false);
                  if (chosen) return;
                  haptics.selection();
                  onChoose(agent);
                }}
                style={({pressed}) => [styles.row, {height: rowHigh}, chosen && styles.chosen, pressed && styles.pressed]}
                testID={`quick-ask-agent-${agent.handle}`}>
                <View style={why !== undefined && styles.off} testID={why === undefined ? undefined : `quick-ask-off-${agent.handle}`}>
                  <Avatar directory={directory} memberId={agent.id} size={ASK_LAYER.menuFace} squareRadius={ASK_LAYER.menuFace / 2} />
                </View>
                <View style={styles.words}>
                  <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={[styles.name, why !== undefined && styles.off]}>
                    {agent.displayName}
                  </Text>
                  {note === null ? null : (
                    <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.note} testID={`quick-ask-note-${agent.handle}`}>
                      {note}
                    </Text>
                  )}
                </View>
                {chosen ? (
                  <Image source={ASK_ICONS.chosen} style={styles.check} />
                ) : unseen ? (
                  <View style={styles.dot} testID={`quick-ask-fresh-${agent.handle}`} />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

const buildStyles = (color: Palette) => {
  const {lift, line: edge} = homeLook(color);
  return StyleSheet.create({
    menu: {
      position: 'absolute',
      borderRadius: ASK_LAYER.menuRadius,
      backgroundColor: lift,
      boxShadow: `${color.elevationFloat}, 0px 0px 0px 0.5px ${edge}`,
      transformOrigin: ['50%', 0, 0],
    },
    // 그림자는 바깥 상자가 지고, 구르는 줄은 안쪽이 자른다.
    list: {borderRadius: ASK_LAYER.menuRadius, overflow: 'hidden'},
    body: {padding: ASK_LAYER.menuPad},
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: ASK_LAYER.menuFaceGap,
      paddingLeft: ASK_LAYER.menuRowStart,
      paddingRight: ASK_LAYER.menuRowEnd,
      borderRadius: ASK_LAYER.menuRowRadius,
    },
    chosen: {backgroundColor: blend(color.text, lift, 0.06)},
    pressed: {opacity: PRESSED_OPACITY},
    off: {opacity: ASK_LAYER.off},
    words: {flex: 1, minWidth: 0},
    name: {fontSize: font.body, lineHeight: ASK_LAYER.menuNameLine, fontWeight: '600', color: color.text},
    note: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    check: {width: ASK_ICON_SIZE.chosen, height: ASK_ICON_SIZE.chosen, tintColor: color.text},
    dot: {width: ASK_LAYER.dot, height: ASK_LAYER.dot, borderRadius: ASK_LAYER.dot / 2, backgroundColor: color.accent},
  });
};
