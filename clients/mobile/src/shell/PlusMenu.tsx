import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useEffect, useRef} from 'react';
import {
  Animated,
  Image,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../design/atoms';
import {MENU_ICONS, type MenuIconName} from '../design/icons';
import {usePalette, useStyles} from '../design/theme';
import {
  ds2Radius,
  font,
  line,
  PLUS_MENU_CHROME,
  SAFE_GUTTER,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../design/tokens';
import {useReduceMotionRef} from '../lib/useReduceMotion';
import {PLUS_LABEL_KEY, SHELL, shellGeometry, type BarSlots} from './ShellChrome';
import {useFormatMessage} from '../i18n/useFormatMessage';

// =============================================================================
// + 메뉴 — + 원 바로 위에 뜨는 작은 팝오버 (#7514 IFS-4, 12-15 확정 시안 P3-M1~M2 · Q15).
//
// ## 사양 표 (12-15 확정 시안 P3-M1 · P3-M2)
//
//   | 항목        | 이전(#2750 · #5329)               | 이 파일 (#7514 IFS-4)                 |
//   |-------------|-----------------------------------|---------------------------------------|
//   | 가로        | 좌우 20 전폭 판                   | 기본 폭 236 · 오른쪽 끝을 + 원에 맞춤 |
//   | + 원과 틈   | 8 (bottom 92)                     | 8 (bottom 92)                         |
//   | 그릇        | surface · 반경 20 · 패딩 8        | surface · 반경 20 · 패딩 6 · 1px 선   |
//   | 줄          | 최소 54 · 회색 타일(text 8%) · 틈 8 | 최소 48 · 회색 타일 0 · 틈 0          |
//   | 눌림        | text 16%                          | surfacePressed                        |
//   | 아이콘·글자 | 22 · 17 600 · text                | 20 · 16/22 600 · text                 |
//   | 열림        | 140ms 투명도 + 이동               | 140ms 원 쪽에서 커짐(줄이기면 즉시)   |
//
// ## 색은 고른 테마를 따른다 (#5329 · #7514)
//
// 떠 있는 판은 주 행동 색(`primary`)이 아니라 `surface` + `border`(1px) + `elevationFloat` 다.
// 각 줄은 회색 타일 없이 `surface` 위에 바로 서고, 눌릴 때만 `surfacePressed` 가 깔린다.
// 글자와 아이콘은 `text` 다. 옆의 + 원은 주 행동이라 계속 `primary` 다.
//
// ## 닫힘과 초점 복귀
//
// 바깥(투명 스크림)을 누르면 실행 0회로 닫히고 VoiceOver 초점이 + 로 돌아간다(`AppShell`).
// 항목을 고르면 닫고 목적지 시트/층을 연다. VoiceOver escape(두 손가락 Z)도 같다.
// `accessibilityViewIsModal` 은 레이어 뿌리에 두어 메뉴가 열린 동안 형제(탭바·+·목록)를 가린다.
// =============================================================================

export interface PlusMenuItem {
  key: 'dm' | 'channel' | 'ai' | 'work';
  icon: MenuIconName;
  labelKey: PlainMessageKey;
  hintKey: PlainMessageKey;
  onPress: () => void;
}

/** 사양 수치. 캡처와 시험이 같은 이름을 읽는다(정본은 `design/tokens.ts` 의 `PLUS_MENU_CHROME`). */
export const PLUS_MENU = PLUS_MENU_CHROME;

/**
 * + 메뉴의 화면 좌표 — 렌더 트리와 시험이 같은 식을 읽는다.
 *
 * 기본 폭 236pt, 오른쪽 끝을 + 원의 오른쪽 끝(`shellGeometry(w).plusRight`)에 맞춘다.
 * 390pt에서 `left = 96`, `right = 58`, `bottom = 92`. 창이 좁아도 양옆 최소 여백
 * (`SAFE_GUTTER` 16) 안에 들어온다.
 */
export function plusMenuGeometry(windowWidth: number, slots: BarSlots = 3): {
  width: number;
  left: number;
  right: number;
  bottom: number;
} {
  const maxWidth = Math.max(TOUCH_TARGET, windowWidth - SAFE_GUTTER * 2);
  const width = Math.min(PLUS_MENU.width, maxWidth);
  const anchorRight = shellGeometry(windowWidth, slots).plusRight;
  const left = Math.max(
    SAFE_GUTTER,
    Math.min(anchorRight - width, windowWidth - SAFE_GUTTER - width),
  );
  return {
    width,
    left,
    right: windowWidth - (left + width),
    bottom: SHELL.bottom + SHELL.barHeight + PLUS_MENU.gap,
  };
}

export function PlusMenu({
  items,
  slots = 3,
  onClose,
}: {
  items: readonly PlusMenuItem[];
  /** 하단 칸의 수 — + 원의 자리가 함께 움직인다. */
  slots?: BarSlots;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const {width: windowWidth, fontScale} = useWindowDimensions();
  const frame = plusMenuGeometry(windowWidth, slots);
  const reduceMotion = useReduceMotionRef();
  const appear = useRef(new Animated.Value(0)).current;
  // 기본 글자(1.0)에서 16/22, 큰 글자(AX5)에서는 상한(1.6)까지 줄 높이도 비례해 잘리지 않는다.
  const scaledLineHeight = Math.round(
    line.heading * Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE),
  );

  useEffect(() => {
    if (reduceMotion.current) {
      appear.setValue(1);
      return;
    }
    Animated.timing(appear, {
      toValue: 1,
      duration: PLUS_MENU.appearMs,
      useNativeDriver: true,
    }).start();
  }, [appear, reduceMotion]);

  return (
    <View
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      style={StyleSheet.absoluteFill}
      testID="plus-menu-layer">
      <Pressable
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onPress={onClose}
        style={StyleSheet.absoluteFill}
        testID="plus-menu-scrim"
      />
      <Animated.View
        accessibilityLabel={formatMessage(PLUS_LABEL_KEY)}
        style={[
          styles.menu,
          {
            width: frame.width,
            left: frame.left,
            bottom: frame.bottom,
            opacity: appear,
            transform: [
              {
                translateY: appear.interpolate({
                  inputRange: [0, 1],
                  outputRange: [8, 0],
                }),
              },
              {
                scale: appear.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0.94, 1],
                }),
              },
            ],
          },
        ]}
        testID="plus-menu">
        {items.map(item => (
          <Pressable
            key={item.key}
            accessibilityRole="menuitem"
            accessibilityLabel={formatMessage(item.labelKey)}
            accessibilityHint={formatMessage(item.hintKey)}
            onPress={() => {
              onClose();
              item.onPress();
            }}
            style={({pressed}) => [styles.row, pressed && styles.rowPressed]}
            testID={`plus-menu-${item.key}`}>
            <Image
              source={MENU_ICONS[item.icon]}
              style={{
                width: PLUS_MENU.iconSize,
                height: PLUS_MENU.iconSize,
                tintColor: palette.text,
              }}
              testID={`plus-menu-${item.key}-icon`}
            />
            <Text
              style={[styles.label, {lineHeight: scaledLineHeight}]}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
              numberOfLines={2}>
              {formatMessage(item.labelKey)}
            </Text>
          </Pressable>
        ))}
      </Animated.View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    menu: {
      position: 'absolute',
      padding: PLUS_MENU.padding,
      borderRadius: ds2Radius.card,
      // 떠 있는 판은 `surface` + 1px `border` + `elevationFloat` 다(P3-M1 · #5329).
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.border,
      boxShadow: color.elevationFloat,
    },
    row: {
      minHeight: PLUS_MENU.rowHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
      borderRadius: ds2Radius.row,
    },
    rowPressed: {backgroundColor: color.surfacePressed},
    label: {
      flex: 1,
      fontSize: font.body,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
    },
  });
