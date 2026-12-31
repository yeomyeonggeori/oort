import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import React from 'react';
import {ActionSheetIOS, Image, Pressable, StyleSheet, Text, View} from 'react-native';
import {Sentence} from '../../design/atoms';
import {CARD_ICONS} from '../../design/icons/cardIcons';
import {useStyles} from '../../design/theme';
import {ds2Radius, font, line, PRESSED_OPACITY, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {ROW_FACE} from './rowFace';

// =============================================================================
// 보내지 못한 글이 여럿일 때의 가벼운 알약 (#5222 → #6838, 보내기 시안 3판 P-8 · P-8 ②).
//
// 마지막 실패 줄 아래 오른쪽에 「N개를 보내지 못했어요」 한 줄과 알약 하나: [다시 보내기 아이콘 + M개 모두 다시 보내기] | [모두 지우기].
// 거절된 글은 M에 세지 않는다(다시 보내도 같은 답이다). 다시 보낼 글이 없으면(M = 0) 「모두 지우기」만 선다.
// 「모두 지우기」는 아래에서 올라오는 시트(iOS 액션 시트)로 한 번 확인을 받는다 — 하나 지우기는 지금처럼 확인이 없다.
// 보내는 규칙(보낸 순서 · 같은 멱등 키 · 한 번씩)은 `useTimeline.resendAll` 이 지고, 이 부품은 그리기와 확인만 한다.
//
// 알약은 32 높이이고 누르는 자리는 위아래로 6씩 더해 44(`TOUCH_TARGET`)다 — 줄 간격에 알약이 끼어들지 않게 보이는 몸은 작게 둔다.
// =============================================================================

/** 알약의 보이는 높이(시안 `.pbp{height:32px}`). */
const PILL_HEIGHT = 32;
/** 누르는 자리가 알약 위아래로 넘는 거리 — 알약 + 2 × 이것 = 44. */
const PILL_SLOP = (TOUCH_TARGET - PILL_HEIGHT) / 2;
const GLYPH = 16;

export function ResendAllBar({
  count,
  resendable = count,
  onPress,
  onDiscardAll,
}: {
  /** 실패한 글의 수(N). */
  count: number;
  /** 다시 보낼 수 있는 글의 수(M). */
  resendable?: number;
  onPress: () => void;
  /** 없으면 「모두 지우기」를 그리지 않는다. */
  onDiscardAll?: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const resendLabel = formatMessage(CONNECTION_KEYS.resendAll, {count: resendable});
  const discardLabel = formatMessage('timeline.send.discardAll');
  const confirmDiscard = (): void => {
    if (onDiscardAll === undefined) return;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: formatMessage('timeline.send.discardAllTitle', {count}),
        message: formatMessage('timeline.send.discardAllBody'),
        options: [formatMessage('timeline.send.discardAllConfirm', {count}), formatMessage('timeline.send.cancel')],
        destructiveButtonIndex: 0,
        cancelButtonIndex: 1,
      },
      index => {
        if (index === 0) onDiscardAll();
      },
    );
  };
  return (
    <View style={styles.wrap} testID="resend-all-bar">
      <Sentence style={styles.count} testID="resend-all-count">
        {formatMessage('timeline.send.failedCount', {count})}
      </Sentence>
      <View style={styles.pill} testID="resend-all-pill">
        {resendable > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={resendLabel}
            hitSlop={{top: PILL_SLOP, bottom: PILL_SLOP}}
            onPress={onPress}
            style={({pressed}) => [styles.segment, pressed && styles.pressed]}
            testID="resend-all">
            <Image source={CARD_ICONS.refresh} style={styles.glyph} />
            <Text style={styles.label}>{resendLabel}</Text>
          </Pressable>
        ) : null}
        {onDiscardAll !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={discardLabel}
            hitSlop={{top: PILL_SLOP, bottom: PILL_SLOP}}
            onPress={confirmDiscard}
            style={({pressed}) => [styles.segment, resendable > 0 && styles.segmentSplit, pressed && styles.pressed]}
            testID="discard-all">
            <Text style={[styles.label, styles.danger]}>{discardLabel}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 행의 안쪽 가장자리에 맞춘다(행 바깥 여백 + 행 안쪽 여백) — 위 실패 줄의 말풍선과 같은 오른쪽 선이다.
    wrap: {
      alignItems: 'flex-end',
      marginHorizontal: ROW_FACE.outer + ROW_FACE.inner,
      marginTop: space.sm,
    },
    count: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    pill: {
      flexDirection: 'row',
      alignItems: 'stretch',
      height: PILL_HEIGHT,
      marginVertical: PILL_SLOP,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.accentSurface,
      overflow: 'hidden',
    },
    segment: {flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.md},
    segmentSplit: {borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: color.border},
    pressed: {opacity: PRESSED_OPACITY},
    glyph: {width: GLYPH, height: GLYPH, tintColor: color.accentText},
    label: {fontSize: font.label, color: color.accentText, fontWeight: '600'},
    danger: {color: color.danger},
  });
