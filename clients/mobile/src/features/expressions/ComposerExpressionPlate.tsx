import {expressionAltText} from '@momo/core/features/expressions/message';
import type {Expression} from '@momo/core/features/expressions/types';
import React, {useLayoutEffect, useRef} from 'react';
import {Animated, Image, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {GlassSurface, LiquidGlassAllowed} from '../../design/glass';
import {CONV_ICON_SIZE, CONV_ICONS, type ConvIconName} from '../../design/icons';
import {LiftedPressable} from '../../design/LiftedPress';
import {EASE_OUT, SUGGEST_GROW_MS} from '../../design/motion';
import {useTheme} from '../../design/theme';
import {expressionPlate, font, line, PRESSED_OPACITY, radius, slopTo, space} from '../../design/tokens';
import {WORD} from '../../lib/techWords';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {FittedExpression} from './FittedExpression';
import {useExpressionFavorites} from './useExpressionFavorites';
import {useExpressionMessages} from './useExpressionMessages';

// =============================================================================
// 보내려고 고른 이모티콘 - 폰 (#8110, 웹 `ComposerExpressionPlate.tsx` 의 짝. 앞 판 #5452 의 흐름 안 미리 보기를 대신한다).
//
// 대화와 확실히 갈리는 어두운 반투명 판에 그림이 판보다 조금 크게 선다(움직임 그대로, 동작 줄이기면 멈춘 그림). 단추는 셋이다: ☆ 즐겨찾기 · ✕ 그림 빼기 · 돋보기(비슷한 것).
// 보이는 글은 하나뿐이다: 고른 뒤 그 표현이 숨겨지거나 지워져 보낼 수 없을 때의 한 문장. 도크 밖에 떠 있어 서고 져도 입력창과 대화가 0pt 움직인다.
// 줄에서 골랐으면 그림이 그 칸에서 자란다(`from`: 누른 칸의 가운데가 판의 가운데에서 떨어진 거리).
// =============================================================================

/** 누른 칸: 판의 그림 가운데에서 떨어진 거리(pt)와 그 칸 그림의 한 변. */
export interface PlateGrowth {
  x: number;
  y: number;
  side: number;
}

const WIDTH = 232;
/** 키 큰 화면과 키 작은 화면(SE·mini: 머리 단추에 닿지 않게)의 판 높이와 그림 한 변. */
const TALL = {height: 142, picture: 160} as const;
const SHORT = {height: 128, picture: 144} as const;
const SHORT_WINDOW = 790;
export const plateSize = (windowHeight: number) => (windowHeight > SHORT_WINDOW ? TALL : SHORT);

const BUTTON = 28;

export function ComposerExpressionPlate({
  expression,
  unavailable,
  from,
  onDrop,
  onSimilar,
}: {
  expression: Expression;
  /** 고른 뒤 쓸 수 없게 되었다: 그림 자리에 한 문장이 선다. */
  unavailable: boolean;
  /** 한 번 쓰고 비운다. */
  from: React.MutableRefObject<PlateGrowth | null>;
  onDrop: () => void;
  /** 비슷한 것을 펼치고 접는다. 모을 것이 없으면 주지 않고, 그때는 단추가 없다. */
  onSimilar?: () => void;
}) {
  const formatMessage = useExpressionMessages();
  const {scheme} = useTheme();
  const reduceMotion = useReduceMotionRef();
  const {height: windowHeight} = useWindowDimensions();
  const {isFavorite, toggle} = useExpressionFavorites();
  const favorite = isFavorite(expression.id);
  const {height, picture} = plateSize(windowHeight);
  const grown = useRef(new Animated.Value(1)).current;
  const start = useRef<PlateGrowth>({x: 0, y: 0, side: picture});

  useLayoutEffect(() => {
    const cell = from.current;
    from.current = null;
    if (cell === null || reduceMotion.current) return;
    start.current = cell;
    grown.setValue(0);
    Animated.timing(grown, {toValue: 1, duration: SUGGEST_GROW_MS, easing: EASE_OUT, useNativeDriver: true}).start();
  }, [expression.id, from, grown, reduceMotion]);

  const growth = from.current ?? start.current;
  const between = (at: number, end: number) => grown.interpolate({inputRange: [0, 1], outputRange: [at, end]});
  return (
    <View
      accessibilityLabel={formatMessage('expressions.preview.group')}
      onAccessibilityEscape={onDrop}
      style={[styles.plate, {height}]}
      testID="composer-expression-preview">
      {/* 판은 어느 테마에서든 어두워야 해서 뒤의 밝기를 따라가는 리퀴드 유리를 쓰지 않는다. */}
      <LiquidGlassAllowed.Provider value={false}>
        <GlassSurface radius={radius.card} tone={expressionPlate[scheme]} style={StyleSheet.absoluteFill} />
      </LiquidGlassAllowed.Provider>
      {unavailable ? (
        <Text accessibilityRole="alert" style={styles.alert} testID="composer-expression-unavailable">
          {formatMessage('expressions.sheet.unavailable')}
        </Text>
      ) : (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.picture,
            {left: (WIDTH - picture) / 2, transform: [{translateX: between(growth.x, 0)}, {translateY: between(growth.y, 0)}, {scale: between(growth.side / picture, 1)}]},
          ]}>
          <FittedExpression key={expression.id} item={expression} size="large" side={picture} />
        </Animated.View>
      )}
      {unavailable ? null : (
        <PlateButton
          icon={favorite ? 'starOn' : 'star'}
          tint={favorite ? expressionPlate.on : expressionPlate.ink}
          label={formatMessage(favorite ? 'expressions.picker.favoriteRemove' : 'expressions.picker.favoriteAdd')}
          selected={favorite}
          onPress={() => void toggle(expression.id)}
          at={styles.topLeft}
          testID="composer-expression-preview-favorite"
        />
      )}
      <PlateButton
        icon="cross"
        label={formatMessage('expressions.preview.cancel', {name: expressionAltText(expression)})}
        onPress={onDrop}
        at={styles.topRight}
        testID="composer-expression-preview-clear"
      />
      {unavailable || onSimilar === undefined ? null : (
        <PlateButton icon="search" label={formatMessage('expressions.suggest.similar')} onPress={onSimilar} at={styles.bottomLeft} testID="composer-expression-preview-similar" />
      )}
    </View>
  );
}

function PlateButton({
  icon,
  tint = expressionPlate.ink,
  label,
  selected,
  onPress,
  at,
  testID,
}: {
  icon: ConvIconName;
  tint?: string;
  label: string;
  selected?: boolean;
  onPress: () => void;
  at: object;
  testID: string;
}) {
  const side = Math.min(GLYPH, CONV_ICON_SIZE[icon]);
  return (
    <LiftedPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selected === undefined ? undefined : {selected}}
      hitSlop={slopTo(BUTTON)}
      onPress={onPress}
      style={({pressed}) => [styles.button, at, pressed && styles.pressed]}
      testID={testID}>
      <Image source={CONV_ICONS[icon]} style={{width: side, height: side, tintColor: tint}} importantForAccessibility="no" />
    </LiftedPressable>
  );
}
const GLYPH = 16;

// 판은 어느 테마에서든 어두운 면이라 색이 팔레트가 아니라 `expressionPlate` 에서 온다.
const styles = StyleSheet.create({
  plate: {width: WIDTH, borderRadius: radius.card, alignSelf: WORD.center},
  picture: {position: WORD.absolute, bottom: 0},
  button: {
    position: WORD.absolute,
    width: BUTTON,
    height: BUTTON,
    borderRadius: radius.pill,
    alignItems: WORD.center,
    justifyContent: WORD.center,
    backgroundColor: expressionPlate.button,
  },
  topLeft: {top: space.sm, left: space.sm},
  topRight: {top: space.sm, right: space.sm},
  bottomLeft: {bottom: space.sm, left: space.sm},
  pressed: {opacity: PRESSED_OPACITY},
  alert: {
    flex: 1,
    marginTop: BUTTON + space.md,
    marginHorizontal: space.lg,
    fontSize: font.meta,
    lineHeight: line.meta,
    color: expressionPlate.ink,
    textAlign: WORD.center,
  },
});
