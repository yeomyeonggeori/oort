import {mixOklab} from '@momo/core/design/color';
import React, {forwardRef, useEffect, useRef} from 'react';
import {ActivityIndicator, Animated, Easing, Image, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View, type TextInputProps} from 'react-native';

import {useReduceMotion} from '../lib/useReduceMotion';
import {Sentence, STACK_PILL_SCALE} from './atoms';
import {ASK_ICON_SIZE, ASK_ICONS, CONV_ICONS, CONV_ICON_SIZE} from './icons';
import {VOICE_LEVEL_MS} from './motion';
import {useKeyboardAppearance, usePalette, useStyles} from './theme';
import {ASK_LAYER, DISABLED_OPACITY, font, PRESSED_OPACITY, radius, slopTo, space, TOUCH_TARGET, VOICE_BAR, type Palette} from './tokens';

// =============================================================================
// 한 줄 보내기 막대 (#8125 · #8126): 한 줄 입력과 끝에 잉크 원의 ↑. 대화 입력창과 같은 알약(반경 27 · 원 36)이고 첨부 · 멘션 · 여러 줄이
// 필요 없는 자리가 쓴다. 자판의 보내기도 같은 `onSubmit` 을 부른다.
//
// 안내 글은 우리 글로 그린다(대화 입력창과 같다): 네이티브의 안내 글은 칸보다 길면 저 혼자 작아져서, 글자를 키운 사람에게만 작은 글이 된다(#8126). 큰 글자에서는
// 줄을 바꾸고 알약이 따라 커진다. 보통 크기에서는 전처럼 한 줄에 맞춘다. 쓰기 시작하면 쓰는 글이 칸의 높이를 정한다.
//
// `voice` 를 주면 ↑ 왼쪽에 마이크가 선다(#8098, 확정 시안 phone-1228 「말로 시킬 때」). 듣는 동안 칸은 물결과 들은 글이고, 입력칸은 자리에 그대로
// 있되 보이지 않는다. 무엇을 듣고 언제 붙이는지는 부르는 쪽(`useDictation`)이 안다.
// =============================================================================

/** 큰 글자에서 안내 글이 접히는 가장 많은 줄. 시킬 말의 긴 보기가 가장 큰 글자에서도 화면을 넘지 않는다. */
const HINT_LINES = 4;

/** 보내기 원(대화 입력창 `CONV.composerCircle` 과 같은 값). 누르는 자리는 44 다. */
const SEND_SIZE = 36;

export interface SendBarVoice {
  /** 듣는 중이거나 마이크를 여는 중이다. 단추는 멈춤이 된다. */
  readonly on: boolean;
  /** 마지막 말이 확정되는 중이다. 단추가 잠깐 잠긴다. */
  readonly settling: boolean;
  /** 지금까지 쓴 글과 들은 말. 듣는 동안에만 보인다. */
  readonly text: string;
  /** 아직 들은 말이 없을 때의 흐린 글. */
  readonly hint: string;
  /** 단추의 이름(말로 시키기 · 그만 듣기). */
  readonly label: string;
  /** 소리의 크기(0 ~ 1). */
  readonly level: Animated.Value;
  readonly onPress: () => void;
}

export const SendBar = forwardRef<
  TextInput,
  {
    value: string;
    onChangeText: (text: string) => void;
    onSubmit: (text: string) => void;
    placeholder: string;
    accessibilityLabel: string;
    sendLabel: string;
    /** 보낼 상대가 없으면 통째로 잠긴다. 쓰던 글은 흐려진 채 남는다. */
    locked?: boolean;
    /** 지금은 보내지 못한다. 쓰는 것은 그대로 되고 보내기만 꺼진다. */
    waiting?: boolean;
    busy?: boolean;
    /** 흐린 바탕 위에 떠 있다(「시키기」 층, #8126): 그림자를 진다. */
    raised?: boolean;
    /** 말로 쓰기. 이 기기에서 안 되면 주지 않는다: 마이크가 아예 서지 않는다. */
    voice?: SendBarVoice;
    autoFocus?: TextInputProps['autoFocus'];
    testID: string;
  }
>(function SendBarView(
  {
    value,
    onChangeText,
    onSubmit,
    placeholder,
    accessibilityLabel,
    sendLabel,
    locked = false,
    waiting = false,
    busy = false,
    raised = false,
    voice,
    autoFocus,
    testID,
  },
  ref,
) {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const large = fontScale >= STACK_PILL_SCALE;
  const keyboardAppearance = useKeyboardAppearance();
  const palette = usePalette();
  const canSend = !locked && !waiting && !busy && value.trim() !== '';
  const hearing = voice !== undefined && (voice.on || voice.settling);
  return (
    <View style={[styles.pill, raised && styles.raised]}>
      <View style={styles.field}>
        {value !== '' ? null : (
          <Sentence
            // 떠 있는 동안 글자 크기를 바꾸면 새 크기로 다시 잰다.
            key={fontScale}
            adjustsFontSizeToFit={!large}
            pointerEvents="none"
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            numberOfLines={large ? HINT_LINES : 1}
            style={[styles.placeholder, locked && styles.off, hearing && styles.behind]}
            testID={`${testID}-placeholder`}>
            {placeholder}
          </Sentence>
        )}
        <TextInput
          ref={ref}
          autoFocus={autoFocus}
          editable={!locked && !hearing}
          accessibilityState={{disabled: locked}}
          accessibilityElementsHidden={hearing}
          importantForAccessibility={hearing ? 'no-hide-descendants' : 'auto'}
          value={value}
          onChangeText={onChangeText}
          onSubmitEditing={event => onSubmit(event.nativeEvent.text)}
          submitBehavior="submit"
          returnKeyType="send"
          enablesReturnKeyAutomatically
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={value === '' ? placeholder : undefined}
          keyboardAppearance={keyboardAppearance}
          style={[styles.input, value === '' && styles.over, locked && styles.off, hearing && styles.behind]}
          testID={`${testID}-input`}
        />
      </View>
      {hearing ? (
        <View accessible pointerEvents="none" style={styles.hearing} testID={`${testID}-hearing`}>
          <Wave level={voice.level} />
          {/* 한 줄을 넘으면 방금 한 말이 보이게 앞을 줄인다. */}
          <Text ellipsizeMode="head" numberOfLines={1} style={[styles.heard, voice.text === '' && styles.hint]}>
            {voice.text === '' ? voice.hint : voice.text}
          </Text>
        </View>
      ) : null}
      {voice === undefined ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={voice.label}
          accessibilityState={{disabled: voice.settling}}
          disabled={voice.settling}
          hitSlop={slopTo(SEND_SIZE)}
          onPress={voice.onPress}
          style={({pressed}) => [styles.mic, hearing && styles.micOn, voice.settling && styles.off, pressed && styles.pressed]}
          testID={`${testID}-mic`}>
          {hearing ? <View style={styles.stop} /> : <Image source={ASK_ICONS.mic} style={styles.micGlyph} />}
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={sendLabel}
        accessibilityState={busy ? {disabled: !canSend, busy} : {disabled: !canSend}}
        disabled={!canSend}
        hitSlop={slopTo(SEND_SIZE)}
        onPress={() => onSubmit(value)}
        style={({pressed}) => [styles.send, !canSend && styles.off, pressed && styles.pressed]}
        testID={`${testID}-send`}>
        {busy ? <ActivityIndicator color={palette.onPrimary} /> : <Image source={CONV_ICONS.up} style={styles.sendGlyph} />}
      </Pressable>
    </View>
  );
});

/** 막대마다의 키(0 ~ 1). 소리가 커지면 저마다 다른 높이로 오른다. */
const TALL = Array.from({length: VOICE_BAR.bars}, (_, at) => 0.3 + 0.7 * (((at * 7) % 11) / 10));

/** 듣는 동안의 물결. 소리의 크기만큼 오르내린다 — 조용하면 낮게 서 있다. 막대는 네이티브가 움직이고 화면은 다시 그리지 않는다. */
function Wave({level}: {level: Animated.Value}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const still = useReduceMotion();
  const here = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const go = (toValue: number, duration: number) =>
      Animated.timing(here, {toValue, duration, easing: Easing.linear, isInteraction: false, useNativeDriver: true}).start();
    // 막대는 서자마자 네이티브로 넘긴다. 첫 소리에 넘기면, 그 소리가 물결이 걷히는 순간에 올 때 이을 곳이 없다.
    go(0, 0);
    if (still) return undefined;
    const heard = level.addListener(({value}) => go(value, VOICE_LEVEL_MS));
    return () => level.removeListener(heard);
  }, [level, here, still]);
  const {least} = VOICE_BAR;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.wave}>
      {TALL.map((tall, at) => (
        <Animated.View
          key={at}
          style={[styles.bar, {transform: [{scaleY: here.interpolate({inputRange: [0, 1], outputRange: [least, least + (1 - least) * tall], extrapolate: 'clamp'})}]}]}
        />
      ))}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      minHeight: radius.composer * 2,
      paddingLeft: ASK_LAYER.inputPad,
      paddingRight: space.sm,
      borderRadius: radius.composer,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
    },
    raised: {boxShadow: color.elevationFloat},
    field: {flex: 1, minHeight: TOUCH_TARGET, justifyContent: 'center'},
    placeholder: {fontSize: font.body, color: color.textMuted},
    input: {minHeight: TOUCH_TARGET, paddingVertical: 0, fontSize: font.body, color: color.text},
    // 안내 글이 여러 줄이면 커서는 첫 줄에 선다.
    over: {position: 'absolute', left: 0, right: 0, top: 0},
    behind: {opacity: 0},
    hearing: {position: 'absolute', left: 0, right: VOICE_BAR.end, top: 0, bottom: 0, justifyContent: 'center', paddingLeft: ASK_LAYER.inputPad},
    heard: {fontSize: font.body, color: color.text},
    hint: {color: color.textMuted},
    wave: {
      position: 'absolute',
      left: VOICE_BAR.start,
      right: 0,
      top: 0,
      bottom: 0,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      opacity: VOICE_BAR.opacity,
    },
    bar: {width: VOICE_BAR.thick, height: VOICE_BAR.high, borderRadius: VOICE_BAR.thick / 2, backgroundColor: mixOklab(color.agent, color.surface, 1 - VOICE_BAR.tint)},
    // 두 원의 가운데가 40 떨어져 선다(시안): 알약의 사이(8)보다 좁다.
    mic: {width: SEND_SIZE, height: SEND_SIZE, marginRight: space.xs - space.sm, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center'},
    micOn: {backgroundColor: color.agent},
    micGlyph: {width: ASK_ICON_SIZE.mic, height: ASK_ICON_SIZE.mic, tintColor: color.icon},
    stop: {width: VOICE_BAR.stop, height: VOICE_BAR.stop, borderRadius: VOICE_BAR.stopRadius, backgroundColor: color.surface},
    send: {
      width: SEND_SIZE,
      height: SEND_SIZE,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.primary,
    },
    off: {opacity: DISABLED_OPACITY},
    sendGlyph: {width: CONV_ICON_SIZE.up, height: CONV_ICON_SIZE.up, tintColor: color.onPrimary},
    pressed: {opacity: PRESSED_OPACITY},
  });
