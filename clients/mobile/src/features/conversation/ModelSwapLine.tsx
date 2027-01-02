import React from 'react';
import {StyleSheet} from 'react-native';
import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';

/**
 * 다른 모델이나 다른 회사가 답했다는 조용한 한 줄 (#8099). 글은 웹과 같은 코어(`modelSwapText`)다. 키 화면은 웹과 맥에만 있어서 폰에서는
 * 누르는 자리가 아니고, 낭독은 행의 라벨이 읽는다.
 */
export function ModelSwapLine({text}: {text: string}): React.JSX.Element {
  const styles = useStyles(build);
  return (
    <Sentence style={styles.text} testID="model-swap-line">
      {text}
    </Sentence>
  );
}

const build = (color: Palette) =>
  StyleSheet.create({
    text: {marginTop: space.xs, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  });
