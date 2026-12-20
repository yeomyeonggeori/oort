import React from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  BUTTON_SHAPES,
  DEFAULT_BUTTON_SHAPE,
  buttonShapeRadius,
  type ButtonShape,
} from '@momo/core/design/buttonShape';
import type {MessageKey} from '@momo/core/i18n';

import {useFormatMessage} from '../i18n/useFormatMessage';
import {STACK_PILL_SCALE, Sentence} from './atoms';
import {CONV_ICONS} from './icons';
import {GroupCard, GroupLabel, ListRow} from './sheetParts';
import {usePalette, useStyles, useTheme} from './theme';
import {
  SAFE_GUTTER,
  TOUCH_TARGET,
  font,
  line,
  radius,
  space,
  type Palette,
} from './tokens';

// =============================================================================
// 단추 모양 묶음 (ADR-0186 증보 v10 C10-16 · 시안 8 C15 · #7703).
//
// 폰 설정 › 보기 › 테마의 「단추 모양」 묶음이다.
// - 한 카드 안에 고르는 칸 셋(알약 · 둥근 네모 · 각진)이 한 줄로 같은 폭
// - 칸 안에 그 모양의 견본 조각(주 단추 + 보내기 단추), 반경은 코어 표(`buttonShapeRadius`)에서 읽는다
// - 고른 칸은 안쪽 고리(`borderColor: color.text`)
// - 그 아래 「처음 값으로」 줄 (알약이면 비활성, 누르면 기기 저장 키를 지우고 알약으로 복귀)
// - 카드 아래 설명 한 줄 (머리의 둥근 유리 단추와 말풍선은 그대로)
// =============================================================================

const SHAPE_LABEL_KEY = {
  pill: 'settings.buttonShape.pill',
  rounded: 'settings.buttonShape.rounded',
  square: 'settings.buttonShape.square',
} as const satisfies Record<ButtonShape, MessageKey>;

/** 견본 조각 치수: 주 단추 36 × 24pt + 보내기 24 × 24pt (세 칸 한 줄 안에서 여유 있게 선다). */
const SAMPLE_PRIMARY_WIDTH = 36;
const SAMPLE_HEIGHT = 24;
const SAMPLE_GLYPH = 12;

export function ButtonShapeControl(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const {buttonShape, setButtonShape, resetButtonShape} = useTheme();
  const {fontScale} = useWindowDimensions();
  const stackWide = fontScale >= STACK_PILL_SCALE;

  const groupTitle = formatMessage('settings.buttonShape.label');
  const isDefault = buttonShape === DEFAULT_BUTTON_SHAPE;

  return (
    <View style={styles.group} testID="appearance-button-shape-section">
      <GroupLabel>{groupTitle}</GroupLabel>
      <GroupCard testID="appearance-button-shape-card">
        <View style={styles.block} testID="appearance-button-shape-block">
          <View
            style={[styles.row, stackWide && styles.rowStacked]}
            accessibilityRole="radiogroup"
            accessibilityLabel={formatMessage('settings.buttonShape.groupLegend')}
            testID="appearance-button-shape-group">
            {BUTTON_SHAPES.map(shape => {
              const selected = buttonShape === shape;
              const label = formatMessage(SHAPE_LABEL_KEY[shape]);
              const sampleRadius = buttonShapeRadius(shape, 'small', radius.pill);
              return (
                <Pressable
                  key={shape}
                  accessibilityRole="radio"
                  accessibilityState={{selected}}
                  accessibilityLabel={label}
                  onPress={() => setButtonShape(shape)}
                  style={[
                    styles.option,
                    stackWide && styles.optionStacked,
                    selected && styles.optionSelected,
                  ]}
                  testID={`appearance-button-shape-${shape}`}>
                  <View
                    style={styles.sample}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    testID={`appearance-button-shape-sample-${shape}`}>
                    <View
                      style={[
                        styles.samplePrimary,
                        {borderRadius: sampleRadius},
                      ]}
                      testID={`appearance-button-shape-sample-primary-${shape}`}
                    />
                    <View
                      style={[
                        styles.sampleSend,
                        {borderRadius: sampleRadius},
                      ]}
                      testID={`appearance-button-shape-sample-send-${shape}`}>
                      <Image
                        source={CONV_ICONS.up}
                        style={[
                          styles.sampleGlyph,
                          {tintColor: palette.onPrimary},
                        ]}
                      />
                    </View>
                  </View>
                  <Sentence
                    style={[
                      styles.optionLabel,
                      selected && styles.optionLabelSelected,
                    ]}>
                    {label}
                  </Sentence>
                </Pressable>
              );
            })}
          </View>
        </View>
        <ListRow
          title={formatMessage('settings.buttonShape.reset')}
          disabled={isDefault}
          onPress={resetButtonShape}
          testID="appearance-button-shape-reset"
        />
      </GroupCard>
      <Sentence style={styles.note} testID="appearance-button-shape-note">
        {formatMessage('settings.buttonShape.phoneNote')}
      </Sentence>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    group: {gap: space.sm},
    block: {
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
    },
    row: {
      flexDirection: 'row',
      gap: space.sm,
    },
    rowStacked: {
      flexDirection: 'column',
    },
    option: {
      flex: 1,
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.xs,
      paddingVertical: space.sm,
      borderRadius: radius.row,
      borderWidth: 2,
      borderColor: 'transparent',
      backgroundColor: color.surfaceMuted,
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.xs,
    },
    optionStacked: {
      flex: 0,
      flexDirection: 'row',
      justifyContent: 'flex-start',
      paddingHorizontal: space.md,
      gap: space.sm,
    },
    optionSelected: {
      borderColor: color.text,
    },
    sample: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.xs,
    },
    samplePrimary: {
      width: SAMPLE_PRIMARY_WIDTH,
      height: SAMPLE_HEIGHT,
      backgroundColor: color.primary,
    },
    sampleSend: {
      width: SAMPLE_HEIGHT,
      height: SAMPLE_HEIGHT,
      backgroundColor: color.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sampleGlyph: {
      width: SAMPLE_GLYPH,
      height: SAMPLE_GLYPH,
    },
    optionLabel: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    optionLabelSelected: {
      fontWeight: '600',
    },
    note: {
      paddingHorizontal: space.xs,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
  });
