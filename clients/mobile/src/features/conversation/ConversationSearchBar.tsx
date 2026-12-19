import type {SearchPhase} from '@momo/core/features/search/searchModel';
import React from 'react';
import {Image, Pressable, StyleSheet, Text, View, type ViewStyle} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {GlassSurface} from '../../design/glass';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS, HOME_ICON_SIZE} from '../../design/icons';
import {usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, PRESSED_OPACITY, slopTo, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {CONV} from './convDesign';
import type {SearchPosition} from './conversationSearchModel';

// =============================================================================
// 대화 안 검색의 키보드 위 띠 (#5364 · #6028) — 「사람으로 찾기」 · 「날짜로 찾기」 · 「1/204」 · ▲ ▼.
//
// `ConversationLayout` 의 `composer` 슬롯에 서므로 네이티브 `KeyboardPane` 을 컴포저와 그대로 공유한다:
// 키보드가 올라오면 키보드 위에, 내려가면 홈 표시줄 위에 정확히 붙어 어긋남이 0pt 다.
// 검색 중에는 컴포저 묶음에 `COMPOSER_HIDDEN` 을 입혀 마운트를 유지한 채 숨긴다.
// =============================================================================

/**
 * 대화 안 검색이 열린 동안 컴포저 묶음에 입히는 스타일(#5364). 걷지 않고 **숨긴다** — 마운트가 유지돼서 쓰던 글·첨부·답글 머리말이 그대로고, 검색을 끝내면 그 자리에서
 * 돌아온다.
 */
export const COMPOSER_HIDDEN: ViewStyle = {display: 'none'};

/** 알약 안쪽 여백 — 알약의 선(헤어라인)을 던 값이라 원이 바깥 가장자리에서 사방 `composerGap` 이다(`Composer` 의 `BAR_PAD_X` 와 같은 식). */
const BAR_PAD = CONV.composerGap - StyleSheet.hairlineWidth;
const CIRCLE_SLOP = slopTo(CONV.composerCircle);
const CHIP_SLOP = slopTo(line.label);

export function ConversationSearchBar({
  phase,
  position,
  canOlder,
  canNewer,
  loadingMore,
  canContinueSearch = false,
  authorLabel,
  dateLabel,
  onPickPerson,
  onPickDate,
  onClearPerson,
  onClearDate,
  onOlder,
  onNewer,
  onContinueSearch,
  onRetry,
}: {
  phase: SearchPhase;
  position: SearchPosition | null;
  canOlder: boolean;
  canNewer: boolean;
  /** ▲ 가 다음 쪽을 불러오는 중. */
  loadingMore: boolean;
  /** 자동 조회 한도 뒤에도 확인할 쪽·이력이 남았는가 — 「계속 찾기」 단추를 세운다. */
  canContinueSearch?: boolean;
  /** 선택된 사람 이름. 없으면 `null`. */
  authorLabel: string | null;
  /** 선택된 날짜 문구. 없으면 `null`. */
  dateLabel: string | null;
  onPickPerson: () => void;
  onPickDate: () => void;
  onClearPerson: () => void;
  onClearDate: () => void;
  onOlder: () => void;
  onNewer: () => void;
  onContinueSearch?: () => void;
  onRetry: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();

  const positionArgs =
    position !== null
      ? {index: String(position.index), total: String(position.total)}
      : null;
  const positionLabel =
    position !== null && positionArgs !== null
      ? formatMessage(
          position.more ? 'mobile.convSearch.positionMore' : 'mobile.convSearch.position',
          positionArgs,
        )
      : null;
  const positionSpoken =
    position !== null && positionArgs !== null
      ? formatMessage(
          position.more ? 'mobile.convSearch.positionSpokenMore' : 'mobile.convSearch.positionSpoken',
          positionArgs,
        )
      : undefined;

  const personLabel =
    authorLabel !== null
      ? formatMessage('mobile.convSearch.filterPersonActive', {name: authorLabel})
      : formatMessage('mobile.convSearch.filterPerson');
  const dateButtonLabel =
    dateLabel !== null
      ? formatMessage('mobile.convSearch.filterDateActive', {date: dateLabel})
      : formatMessage('mobile.convSearch.filterDate');

  let center: React.ReactNode = null;
  if (positionLabel !== null) {
    center = (
      <View
        accessible
        accessibilityRole="text"
        accessibilityLabel={positionSpoken}
        accessibilityLiveRegion="polite"
        style={styles.center}
        testID="conversation-search-position">
        <Text
          style={styles.position}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          testID="conversation-search-position-text">
          {positionLabel}
        </Text>
      </View>
    );
  } else if (phase === 'searching') {
    center = (
      <View style={styles.center} testID="conversation-search-position">
        <Text
          style={styles.status}
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          testID="conversation-search-status">
          {formatMessage('mobile.convSearch.searching')}
        </Text>
      </View>
    );
  } else if (phase === 'error') {
    center = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={formatMessage('mobile.convSearch.retryShort')}
        onPress={onRetry}
        hitSlop={CHIP_SLOP}
        style={({pressed}) => [styles.center, pressed && styles.pressedOpacity]}
        testID="conversation-search-retry">
        <Text style={styles.retry} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
          {formatMessage('mobile.convSearch.retryShort')}
        </Text>
      </Pressable>
    );
  } else if (canContinueSearch && onContinueSearch !== undefined) {
    center = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={formatMessage('mobile.convSearch.continueSearch')}
        onPress={onContinueSearch}
        hitSlop={CHIP_SLOP}
        style={({pressed}) => [styles.center, pressed && styles.pressedOpacity]}
        testID="conversation-search-continue">
        <Text style={styles.retry} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
          {formatMessage('mobile.convSearch.continueSearch')}
        </Text>
      </Pressable>
    );
  } else if (phase === 'empty') {
    center = (
      <View style={styles.center} testID="conversation-search-position">
        <Text
          style={styles.status}
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          testID="conversation-search-empty-inline">
          {formatMessage('mobile.convSearch.noMatches')}
        </Text>
      </View>
    );
  } else if (phase === 'tooShort') {
    center = (
      <View style={styles.center} testID="conversation-search-position">
        <Text
          style={styles.status}
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          testID="conversation-search-too-short-inline">
          {formatMessage('mobile.convSearch.tooShortShort')}
        </Text>
      </View>
    );
  } else {
    center = <View style={styles.center} testID="conversation-search-position" />;
  }

  return (
    <View style={styles.dock} testID="conversation-search-bar">
      {authorLabel !== null || dateLabel !== null ? (
        <View style={styles.chips} testID="conversation-search-chips">
          {authorLabel !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('mobile.convSearch.clearFilter', {label: authorLabel})}
              onPress={onClearPerson}
              hitSlop={CHIP_SLOP}
              style={({pressed}) => [styles.chip, pressed && styles.pressedOpacity]}
              testID="conversation-search-chip-person">
              <Image
                accessibilityElementsHidden
                source={HOME_ICONS.user}
                style={[styles.chipGlyph, {tintColor: palette.accentText}]}
              />
              <Text style={styles.chipLabel} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                {authorLabel}
              </Text>
              <Image
                accessibilityElementsHidden
                source={CONV_ICONS.cross}
                style={[styles.chipCross, {tintColor: palette.accentText}]}
              />
            </Pressable>
          ) : null}
          {dateLabel !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('mobile.convSearch.clearFilter', {label: dateLabel})}
              onPress={onClearDate}
              hitSlop={CHIP_SLOP}
              style={({pressed}) => [styles.chip, pressed && styles.pressedOpacity]}
              testID="conversation-search-chip-date">
              <Image
                accessibilityElementsHidden
                source={CONV_ICONS.calendar}
                style={[styles.chipGlyph, {tintColor: palette.accentText}]}
              />
              <Text style={styles.chipLabel} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                {dateLabel}
              </Text>
              <Image
                accessibilityElementsHidden
                source={CONV_ICONS.cross}
                style={[styles.chipCross, {tintColor: palette.accentText}]}
              />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <GlassSurface radius={CONV.composerRadius} style={styles.pill} testID="conversation-search-bar-pill">
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={personLabel}
            accessibilityState={{selected: authorLabel !== null}}
            onPress={onPickPerson}
            hitSlop={CIRCLE_SLOP}
            style={({pressed}) => [
              styles.circle,
              authorLabel !== null && styles.circleActive,
              pressed && styles.circlePressed,
            ]}
            testID="conversation-search-filter-person">
            <Image
              source={HOME_ICONS.user}
              style={[
                styles.iconSmall,
                {tintColor: authorLabel !== null ? palette.accentText : palette.text},
              ]}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={dateButtonLabel}
            accessibilityState={{selected: dateLabel !== null}}
            onPress={onPickDate}
            hitSlop={CIRCLE_SLOP}
            style={({pressed}) => [
              styles.circle,
              dateLabel !== null && styles.circleActive,
              pressed && styles.circlePressed,
            ]}
            testID="conversation-search-filter-date">
            <Image
              source={CONV_ICONS.calendar}
              style={[
                styles.iconSmall,
                {tintColor: dateLabel !== null ? palette.accentText : palette.text},
              ]}
            />
          </Pressable>
          {center}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('mobile.convSearch.barOlder')}
            accessibilityState={{disabled: !canOlder, busy: loadingMore}}
            disabled={!canOlder || loadingMore}
            onPress={onOlder}
            hitSlop={CIRCLE_SLOP}
            style={({pressed}) => [styles.circle, pressed && styles.circlePressed]}
            testID="conversation-search-older">
            <Image
              source={CONV_ICONS.chevronUp}
              style={[styles.icon, {tintColor: canOlder ? palette.text : palette.textFaint}]}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('mobile.convSearch.barNewer')}
            accessibilityState={{disabled: !canNewer}}
            disabled={!canNewer}
            onPress={onNewer}
            hitSlop={CIRCLE_SLOP}
            style={({pressed}) => [styles.circle, pressed && styles.circlePressed]}
            testID="conversation-search-newer">
            <Image
              source={HOME_ICONS.down}
              style={[styles.iconDown, {tintColor: canNewer ? palette.text : palette.textFaint}]}
            />
          </Pressable>
        </View>
      </GlassSurface>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 컴포저 도크와 같은 바깥 여백(`Composer` 의 `floatInset`).
    dock: {
      paddingHorizontal: CONV.composerDockInset,
      paddingTop: CONV.composerTopAir,
      gap: space.xs,
    },
    chips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.xs,
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.accentSurface,
    },
    chipGlyph: {width: 14, height: 14},
    chipLabel: {
      maxWidth: 160,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.accentText,
      fontWeight: '600',
    },
    chipCross: {width: 12, height: 12},
    pill: {
      borderRadius: CONV.composerRadius,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.glassLine,
      boxShadow: color.elevationRest,
    },
    bar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      padding: BAR_PAD,
    },
    circle: {
      width: CONV.composerCircle,
      height: CONV.composerCircle,
      borderRadius: CONV.composerCircle / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.surfaceMuted,
    },
    circleActive: {backgroundColor: color.accentSurface},
    circlePressed: {backgroundColor: color.surfacePressed},
    pressedOpacity: {opacity: PRESSED_OPACITY},
    icon: {width: CONV_ICON_SIZE.chevronUp, height: CONV_ICON_SIZE.chevronUp},
    iconSmall: {width: HOME_ICON_SIZE.user, height: HOME_ICON_SIZE.user},
    iconDown: {width: HOME_ICON_SIZE.down, height: HOME_ICON_SIZE.down},
    center: {flex: 1, minWidth: 0, alignItems: 'center', justifyContent: 'center'},
    position: {fontSize: font.heading, lineHeight: line.heading, color: color.text, fontWeight: '700'},
    status: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    retry: {fontSize: font.label, lineHeight: line.label, color: color.accentText, fontWeight: '600'},
  });
