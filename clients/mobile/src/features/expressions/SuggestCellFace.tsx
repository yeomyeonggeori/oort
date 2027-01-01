import type {Expression} from '@momo/core/features/expressions/types';
import React from 'react';
import {Image, StyleSheet, View} from 'react-native';
import {CONV_ICONS} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {radius, type Palette} from '../../design/tokens';
import {WORD} from '../../lib/techWords';
import {FittedExpression} from './FittedExpression';

/** 추천 줄과 「비슷한 것」의 칸 안. 고른 칸은 테두리가 서고 작은 ↑ 가 붙는다: 한 번 더 누르면 보낸다. */
export function SuggestCellFace({item, side, chosen}: {item: Expression; side: number; chosen: boolean}) {
  const styles = useStyles(buildStyles);
  return (
    <>
      <FittedExpression item={item} size="tile" side={side} />
      {chosen ? (
        <>
          <View pointerEvents="none" style={styles.ring} />
          <View pointerEvents="none" style={styles.badge}>
            <Image source={CONV_ICONS.up} style={styles.glyph} importantForAccessibility="no" />
          </View>
        </>
      ) : null}
    </>
  );
}

const BADGE = 20;
const GLYPH = 12;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    ring: {position: WORD.absolute, left: 0, right: 0, top: 0, bottom: 0, borderRadius: radius.row, borderWidth: 2, borderColor: color.accent},
    badge: {
      position: WORD.absolute,
      right: 0,
      bottom: 0,
      width: BADGE,
      height: BADGE,
      borderRadius: radius.pill,
      borderWidth: 2,
      borderColor: color.surface,
      backgroundColor: color.accent,
      alignItems: WORD.center,
      justifyContent: WORD.center,
    },
    glyph: {width: GLYPH, height: GLYPH, tintColor: color.onAccent},
  });
