import type {Expression} from '@momo/core/features/expressions/types';
import React from 'react';
import {StyleSheet, View} from 'react-native';
import {WORD} from '../../lib/techWords';
import {EXPRESSION_POINTS, type PhoneExpressionSize} from './expressionBox';
import {ExpressionImage} from './ExpressionImage';

/** 표현 그림을 한 변 `side` 의 칸 가운데에 비율대로 채운다. 그림 부품의 크기 표는 그대로 두고 그려진 칸을 줄이거나 늘린다: 큰 그림 파일이 그대로 쓰여 흐려지지 않는다. */
export function FittedExpression({
  item,
  size,
  side,
  onReady,
}: {
  item: Expression;
  size: Extract<PhoneExpressionSize, 'tile' | 'large'>;
  side: number;
  onReady?: () => void;
}) {
  const points = EXPRESSION_POINTS[size] ?? side;
  const offset = (side - points) / 2;
  return (
    // 둘레의 이름이 그림의 이름을 대신한다 - 그림 부품의 낭독 이름이 한 번 더 읽히지 않게 숨긴다.
    <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden pointerEvents="none" style={{width: side, height: side}}>
      <View style={[layout.fitted, {left: offset, top: offset, width: points, height: points, transform: [{scale: side / points}]}]}>
        <ExpressionImage expression={item} size={size} visible onReady={onReady} />
      </View>
    </View>
  );
}

const layout = StyleSheet.create({
  fitted: {position: WORD.absolute, alignItems: WORD.center, justifyContent: WORD.center},
});
