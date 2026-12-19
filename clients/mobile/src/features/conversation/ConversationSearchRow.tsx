import React, {useRef} from 'react';
import {Image, Pressable, StyleSheet, Text, TextInput, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE, QuietButton} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS} from '../../design/icons';
import {useKeyboardAppearance, usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, PRESSED_OPACITY, slopTo, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {CONV} from './convDesign';

// =============================================================================
// 대화 머리가 검색 줄로 바뀐 모습 (#5364 · #6028 · #7515) —
// 위에 검색 칸 + 「취소」, 바로 아래에 사람 → 날짜 칩 2개.
//
// 안전 영역 · 연결 띠 · 요약 줄은 머리(`ConversationHeader`)가 그대로 지며,
// `ConversationHeader` 의 `onLayout` 이 늘어난 칩 줄 높이까지 재서 목록의 `contentTopInset` 에 반영한다.
//
// 입력값은 **동기**다(`useConversationSearch` 머리말) — 한글 조합이 끊기지 않게 키 입력마다 그 자리에서 바뀐다.
// =============================================================================

/** 입력칸 지우기 단추의 지름. 눈에 보이는 원이고 엄지 44 는 `slopTo` 가 채운다. */
const CLEAR_SIZE = space.xl;
const CLEAR_SLOP = slopTo(CLEAR_SIZE);
const CHIP_SLOP = slopTo(line.label + space.xs * 2);
const CHIP_CLEAR_SLOP = slopTo(space.lg);

export function ConversationSearchRow({
  query,
  onChangeQuery,
  onSubmit,
  onFocus,
  onClose,
  isDm,
  authorLabel = null,
  dateLabel = null,
  onPickPerson,
  onPickDate,
  onClearPerson,
  onClearDate,
}: {
  query: string;
  onChangeQuery: (next: string) => void;
  onSubmit: () => void;
  onFocus?: () => void;
  onClose: () => void;
  /** 범위를 말하는 안내문이 갈린다 — 채널은 「이 채널에서 찾기」, DM 은 「이 대화에서 찾기」. 입력칸의 낭독 이름이기도 하다. */
  isDm: boolean;
  /** 선택된 사람 이름. 없으면 `null`. */
  authorLabel?: string | null;
  /** 선택된 날짜/기간 문구. 없으면 `null`. */
  dateLabel?: string | null;
  onPickPerson?: () => void;
  onPickDate?: () => void;
  onClearPerson?: () => void;
  onClearDate?: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  const formatMessage = useFormatMessage();
  const placeholder = formatMessage(isDm ? 'mobile.convSearch.placeholderDm' : 'mobile.convSearch.placeholderChannel');
  const cancelLabel = formatMessage('mobile.convSearch.cancel');
  const inputRef = useRef<TextInput | null>(null);

  const personSpoken =
    authorLabel !== null
      ? formatMessage('mobile.convSearch.filterPersonActive', {name: authorLabel})
      : formatMessage('mobile.convSearch.filterPerson');
  const dateSpoken =
    dateLabel !== null
      ? formatMessage('mobile.convSearch.filterDateActive', {date: dateLabel})
      : formatMessage('mobile.convSearch.filterDate');

  return (
    <View style={styles.root} testID="conversation-search-header">
      <View style={styles.row} testID="conversation-search-row">
        <View style={styles.field} testID="conversation-search-field">
          <Image
            accessibilityElementsHidden
            source={CONV_ICONS.search}
            style={[styles.searchIcon, {tintColor: palette.textMuted}]}
          />
          <TextInput
            ref={inputRef}
            style={styles.input}
            // 동기. `useConversationSearch` 머리말 — 늦는 것은 요청뿐이다.
            value={query}
            onChangeText={onChangeQuery}
            onSubmitEditing={onSubmit}
            onFocus={onFocus}
            placeholder={placeholder}
            placeholderTextColor={palette.textFaint}
            keyboardAppearance={keyboardAppearance}
            accessibilityLabel={placeholder}
            autoFocus
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            testID="conversation-search-input"
          />
          {query !== '' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('mobile.convSearch.clearInput')}
              onPress={() => {
                onChangeQuery('');
                inputRef.current?.focus();
              }}
              hitSlop={CLEAR_SLOP}
              style={styles.clear}
              testID="conversation-search-clear">
              <Image
                source={CONV_ICONS.cross}
                style={[styles.clearIcon, {tintColor: palette.bg}]}
              />
            </Pressable>
          ) : null}
        </View>
        <QuietButton
          label={cancelLabel}
          onPress={onClose}
          flush="end"
          testID="conversation-search-close"
        />
      </View>

      {/* 입력칸 바로 아래 칩 2개 — 사람 → 날짜 순(#7515). */}
      <View style={styles.chipsRow} testID="conversation-search-filter-chips">
        {authorLabel !== null ? (
          <View style={[styles.chip, styles.chipActive]} testID="conversation-search-chip-person">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={personSpoken}
              accessibilityState={{selected: true}}
              onPress={onPickPerson}
              hitSlop={CHIP_SLOP}
              style={({pressed}) => [styles.chipMain, pressed && styles.pressedOpacity]}
              testID="conversation-search-filter-person">
              <Image
                accessibilityElementsHidden
                source={HOME_ICONS.user}
                style={[styles.chipGlyph, {tintColor: palette.accentText}]}
              />
              <Text
                style={[styles.chipLabel, styles.chipLabelActive]}
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                {authorLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('mobile.convSearch.clearFilter', {label: authorLabel})}
              onPress={onClearPerson}
              hitSlop={CHIP_CLEAR_SLOP}
              style={({pressed}) => [styles.chipClearBtn, pressed && styles.pressedOpacity]}
              testID="conversation-search-chip-person-clear">
              <Image
                accessibilityElementsHidden
                source={CONV_ICONS.cross}
                style={[styles.chipCross, {tintColor: palette.accentText}]}
              />
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={personSpoken}
            accessibilityState={{selected: false}}
            onPress={onPickPerson}
            hitSlop={CHIP_SLOP}
            style={({pressed}) => [styles.chip, pressed && styles.pressedOpacity]}
            testID="conversation-search-filter-person">
            <Image
              accessibilityElementsHidden
              source={HOME_ICONS.user}
              style={[styles.chipGlyph, {tintColor: palette.textMuted}]}
            />
            <Text
              style={styles.chipLabel}
              numberOfLines={1}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
              {formatMessage('mobile.convSearch.chipPerson')}
            </Text>
          </Pressable>
        )}

        {dateLabel !== null ? (
          <View style={[styles.chip, styles.chipActive]} testID="conversation-search-chip-date">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={dateSpoken}
              accessibilityState={{selected: true}}
              onPress={onPickDate}
              hitSlop={CHIP_SLOP}
              style={({pressed}) => [styles.chipMain, pressed && styles.pressedOpacity]}
              testID="conversation-search-filter-date">
              <Image
                accessibilityElementsHidden
                source={CONV_ICONS.calendar}
                style={[styles.chipGlyph, {tintColor: palette.accentText}]}
              />
              <Text
                style={[styles.chipLabel, styles.chipLabelActive]}
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                {dateLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('mobile.convSearch.clearFilter', {label: dateLabel})}
              onPress={onClearDate}
              hitSlop={CHIP_CLEAR_SLOP}
              style={({pressed}) => [styles.chipClearBtn, pressed && styles.pressedOpacity]}
              testID="conversation-search-chip-date-clear">
              <Image
                accessibilityElementsHidden
                source={CONV_ICONS.cross}
                style={[styles.chipCross, {tintColor: palette.accentText}]}
              />
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={dateSpoken}
            accessibilityState={{selected: false}}
            onPress={onPickDate}
            hitSlop={CHIP_SLOP}
            style={({pressed}) => [styles.chip, pressed && styles.pressedOpacity]}
            testID="conversation-search-filter-date">
            <Image
              accessibilityElementsHidden
              source={CONV_ICONS.calendar}
              style={[styles.chipGlyph, {tintColor: palette.textMuted}]}
            />
            <Text
              style={styles.chipLabel}
              numberOfLines={1}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
              {formatMessage('mobile.convSearch.chipDate')}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {
      gap: space.xs,
      paddingBottom: space.xs,
    },
    // 머리 줄과 같은 높이·여백·간격이라 줄이 바뀌어도 입력칸 자리가 안정적이다(`ConversationHeader` 의 `row`).
    row: {
      minHeight: CONV.headHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: CONV.headGap,
      paddingHorizontal: CONV.headPadX,
    },
    field: {
      flex: 1,
      minWidth: 0,
      minHeight: CONV.circle,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingHorizontal: space.md,
      borderRadius: ds2Radius.pill,
      borderWidth: 1,
      borderColor: color.textFaint,
      backgroundColor: color.surface,
    },
    searchIcon: {width: CONV_ICON_SIZE.search, height: CONV_ICON_SIZE.search},
    input: {
      flex: 1,
      minWidth: 0,
      // 위아래 여백은 알약이 진다 — 입력칸 자신은 글 한 줄 높이만 갖는다.
      paddingVertical: 0,
      fontSize: font.body,
      color: color.text,
    },
    clear: {
      width: CLEAR_SIZE,
      height: CLEAR_SIZE,
      borderRadius: CLEAR_SIZE / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.textFaint,
    },
    clearIcon: {width: CONV_ICON_SIZE.cross, height: CONV_ICON_SIZE.cross},
    chipsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: space.xs,
      paddingHorizontal: CONV.headPadX,
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      maxWidth: '100%',
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: ds2Radius.pill,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
    },
    chipActive: {
      borderColor: color.accentSurface,
      backgroundColor: color.accentSurface,
    },
    chipMain: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      flexShrink: 1,
    },
    chipGlyph: {width: 14, height: 14},
    chipLabel: {
      flexShrink: 1,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
      fontWeight: '600',
    },
    chipLabelActive: {
      color: color.accentText,
    },
    chipClearBtn: {
      padding: 2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    chipCross: {width: 12, height: 12},
    pressedOpacity: {opacity: PRESSED_OPACITY},
  });
