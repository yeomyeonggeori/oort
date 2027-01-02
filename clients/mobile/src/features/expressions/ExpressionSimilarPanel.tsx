import type {Expression} from '@momo/core/features/expressions/types';
import React, {useState} from 'react';
import {Image, Pressable, ScrollView, StyleSheet, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {Sentence} from '../../design/atoms';
import {CONV_ICON_SIZE, CONV_ICONS} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {WORD} from '../../lib/techWords';
import {SuggestCellFace} from './SuggestCellFace';
import {useExpressionMessages} from './useExpressionMessages';

// 고른 그림과 비슷한 것 - 폰 (#8110, 웹 `ComposerExpressionSimilar.tsx` 의 짝). 이모티콘 창과 같은 **키보드 자리**(`composerPanel`)에 선다: 시트를 새로 띄우지 않고, 줄과 판은
// 그 위에 그대로 있다. 칸을 누르면 바뀌고 키보드가 돌아온다. 고른 칸을 한 번 더 누르면 보낸다(추천 줄과 같다).

const COLUMNS = 4;
const CELL_PAD = 6;
const cellTestId = (name: string) => `expression-similar-item-${name}`;

export function ExpressionSimilarPanel({
  word,
  items,
  chosenId,
  onPick,
  onClose,
}: {
  word: string;
  items: readonly Expression[];
  chosenId: string | null;
  onPick: (item: Expression) => void;
  onClose: () => void;
}) {
  const formatMessage = useExpressionMessages();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const [width, setWidth] = useState(0);
  const cell = Math.floor((width - 2 * space.md) / COLUMNS);
  return (
    <View style={styles.root} accessibilityLabel={formatMessage('expressions.suggest.similar')} onAccessibilityEscape={onClose} testID="expression-similar">
      <View style={styles.head}>
        <Image source={CONV_ICONS.search} style={styles.search} importantForAccessibility="no" />
        <Sentence style={styles.word}>{word}</Sentence>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('expressions.sheet.close')}
          onPress={onClose}
          style={({pressed}) => [styles.close, pressed && styles.pressed]}
          testID="expression-similar-close">
          <Image source={CONV_ICONS.cross} style={styles.cross} importantForAccessibility="no" />
        </Pressable>
      </View>
      <ScrollView
        onLayout={event => setWidth(event.nativeEvent.layout.width)}
        contentContainerStyle={[styles.grid, {paddingBottom: insets.bottom + space.md}]}
        keyboardShouldPersistTaps="handled">
        {width === 0
          ? null
          : items.map(item => {
              const chosen = item.id === chosenId;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  accessibilityLabel={formatMessage(chosen ? 'expressions.suggest.sendAgain' : 'expressions.suggest.pick', {name: item.displayName})}
                  accessibilityState={{selected: chosen}}
                  onPress={() => onPick(item)}
                  style={({pressed}) => [styles.cell, {width: cell, height: cell}, pressed && styles.pressed]}
                  testID={cellTestId(item.name)}>
                  <SuggestCellFace item={item} side={cell - 2 * CELL_PAD} chosen={chosen} />
                </Pressable>
              );
            })}
      </ScrollView>
    </View>
  );
}

const SEARCH = 18;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1, backgroundColor: color.surface, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border},
    head: {flexDirection: WORD.row, alignItems: WORD.center, gap: space.sm, paddingLeft: space.lg, paddingRight: space.xs},
    search: {width: SEARCH, height: SEARCH, tintColor: color.icon},
    word: {flex: 1, fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    close: {width: TOUCH_TARGET, height: TOUCH_TARGET, borderRadius: radius.pill, alignItems: WORD.center, justifyContent: WORD.center},
    cross: {width: CONV_ICON_SIZE.cross, height: CONV_ICON_SIZE.cross, tintColor: color.icon},
    grid: {flexDirection: WORD.row, flexWrap: 'wrap', paddingHorizontal: space.md},
    cell: {borderRadius: radius.row, alignItems: WORD.center, justifyContent: WORD.center},
    pressed: {backgroundColor: color.surfacePressed},
  });
