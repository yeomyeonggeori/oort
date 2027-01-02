import React from 'react';
import {StyleSheet, Text, TextInput, View, type StyleProp, type TextStyle} from 'react-native';
import {useKeyboardAppearance} from './theme';

/**
 * 입력칸 글의 한 구간만 물들인다(#8110). 입력칸 안의 글자 일부만 칠하면 한글 자판에서 다시 그려지지 않아서(RN 은 글만 견준다) 투명한 글을 위에 겹치고 그 구간만 칠한다.
 *
 * 겹치는 것은 `Text` 가 아니라 **입력칸과 같은 부품**이다: 둘은 줄 높이를 다르게 나눠서, `Text` 로 겹치면 한 줄과 두 줄의 어긋남이 서로 다르다(시뮬레이터 실측).
 * `style` 에는 입력칸의 것을 그대로 준다. 누를 수도 읽을 수도 없고, 입력칸의 값과 캐럿은 건드리지 않는다.
 */
export function InputTint({
  text,
  range: [start, end],
  style,
  color,
  testID,
}: {
  text: string;
  range: readonly [number, number];
  style: StyleProp<TextStyle>;
  color: string;
  testID: string;
}) {
  const keyboardAppearance = useKeyboardAppearance();
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <TextInput
        key={`${start},${end}`}
        editable={false}
        multiline
        scrollEnabled={false}
        keyboardAppearance={keyboardAppearance}
        lineBreakStrategyIOS="hangul-word"
        textAlignVertical="top"
        style={[style, UNPAINTED]}
        testID={testID}>
        <Text>{text.slice(0, start)}</Text>
        <Text style={{color}}>{text.slice(start, end)}</Text>
        <Text>{text.slice(end)}</Text>
      </TextInput>
    </View>
  );
}

/** 겹친 글의 나머지는 비친다. 색이 아니라 「칠하지 않음」이라 팔레트가 없다. */
const UNPAINTED: TextStyle = {color: 'transparent'};
