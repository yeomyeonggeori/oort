import React, {forwardRef} from 'react';
import {Image, StyleSheet, Text, View, type AccessibilityActionEvent, type AccessibilityActionInfo, type ImageSourcePropType} from 'react-native';

import {Sentence} from './atoms';
import {LiftedPressable} from './LiftedPress';
import {useStyles} from './theme';
import {DISABLED_OPACITY, font, line, SHEET, WORKSPACE_PANE, type Palette} from './tokens';

/**
 * 워크스페이스 시트와 「추가」 장의 한 줄 (#4289, 확정 시안 phone-home-3 의 `hm-pick`). `ListRow` 와 갈리는 것은 40 그림의 자리 · 60 높이 · 꾹 누르기뿐이다.
 * `GroupCard` 안에 선다.
 */
export const PickRow = forwardRef<View, {
  lead: React.ReactNode;
  title: string;
  /** 이름 아래의 경고 한 줄(「다시 로그인해 주세요」). */
  warning?: string;
  /** 지금 보는 곳이다. 이름을 굵게 하고 고른 것으로 읽힌다. */
  selected?: boolean;
  trailing?: React.ReactNode;
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
  accessibilityLabel?: string;
  accessibilityActions?: readonly AccessibilityActionInfo[];
  onAccessibilityAction?: (event: AccessibilityActionEvent) => void;
  /** 꾹 누르기(`useLongPress` 의 손잡이 · 때 · 부름). */
  hold?: Omit<React.ComponentProps<typeof LiftedPressable>, 'children' | 'onPress' | 'style'>;
  testID: string;
}>(function PickRowView(
  {lead, title, warning, selected, trailing, disabled = false, busy = false, onPress, accessibilityLabel, accessibilityActions, onAccessibilityAction, hold, testID},
  ref,
) {
  const styles = useStyles(buildStyles);
  return (
    <LiftedPressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? [title, warning].filter(Boolean).join(', ')}
      accessibilityState={{disabled, busy, ...(selected === undefined ? null : {selected})}}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
      disabled={disabled}
      {...hold}
      onPress={onPress}
      style={({pressed}) => [styles.row, pressed && styles.pressed, disabled && styles.disabled]}
      testID={testID}>
      <PickRowBody lead={lead} title={title} warning={warning} selected={selected} trailing={trailing} />
    </LiftedPressable>
  );
});

/** 줄의 속. 꾹 누른 줄이 흐린 바탕 위에 한 번 더 선다. */
export function PickRowBody({lead, title, warning, selected, trailing}: {
  lead: React.ReactNode;
  title: string;
  warning?: string;
  selected?: boolean;
  trailing?: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <>
      {lead}
      <View style={styles.words}>
        <Text numberOfLines={3} lineBreakStrategyIOS="hangul-word" style={[styles.title, selected === true && styles.titleOn]}>
          {title}
        </Text>
        {warning === undefined ? null : <Sentence style={styles.warning}>{warning}</Sentence>}
      </View>
      {trailing}
    </>
  );
}

/** 점선 네모에 담긴 표지. 「워크스페이스 추가」 하나가 쓴다: 위 줄들의 그림과 같은 자리에 선다. */
export function DashedLead({source, size}: {source: ImageSourcePropType; size: number}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.dashed}>
      <PickIcon source={source} size={size} />
    </View>
  );
}

/** 네모 없는 표지. */
export function PickIcon({source, size}: {source: ImageSourcePropType; size: number}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Image accessibilityElementsHidden source={source} style={[styles.icon, {width: size, height: size}]} />;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      minHeight: WORKSPACE_PANE.rowHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: WORKSPACE_PANE.rowGap,
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: WORKSPACE_PANE.rowPadY,
    },
    pressed: {backgroundColor: color.surfacePressed},
    disabled: {opacity: DISABLED_OPACITY},
    words: {flex: 1, minWidth: 0},
    title: {fontSize: font.body, lineHeight: line.body, fontWeight: '500', color: color.text},
    titleOn: {fontWeight: '700'},
    warning: {fontSize: font.label, lineHeight: line.label, color: color.warn},
    dashed: {
      width: WORKSPACE_PANE.logo,
      height: WORKSPACE_PANE.logo,
      borderRadius: WORKSPACE_PANE.logoRadius,
      borderWidth: WORKSPACE_PANE.dash,
      borderStyle: 'dashed',
      borderColor: color.textFaint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    icon: {tintColor: color.textMuted},
  });
