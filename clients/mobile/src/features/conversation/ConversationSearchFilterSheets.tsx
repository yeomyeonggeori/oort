import {AVATAR_SIZE} from '@momo/core/features/workspace/avatar';
import {
  memberNameParts,
  missingMemberLabelKey,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {useMemo, useState} from 'react';
import {FlatList, Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS, HOME_ICON_SIZE, SHELL_ICONS} from '../../design/icons';
import {PageSheet, usePageSheetAction, usePageSheetScrollProps} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCardItem, InputPill} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, PRESSED_OPACITY, SAFE_GUTTER, slopTo, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {matchName} from '../search/localSearch';
import {Avatar} from './Avatar';
import {buildMonthGrid, dateFilterToEpochMs, type SearchDateFilter} from './conversationSearchModel';

// =============================================================================
// 대화 안 검색의 좁히기 시트 둘 (#6028) — 「사람으로 찾기」와 「날짜로 찾기」.
//
// `ConversationPickerSheet` 와 같은 가족이다(`PageSheet` + `SheetHeader` + `ChoiceRow`).
// 외부 네이티브 날짜 선택기 의존을 늘리지 않고 순수 React Native 달력 격자로 그려 iOS · Android · Jest 가 같은 트리다.
// =============================================================================

export interface PersonChoice {
  memberId: string;
  name: string;
  isSelf: boolean;
}

export function ConversationSearchPersonSheet({
  memberIds,
  directory,
  selfMemberId,
  selectedMemberId,
  onPick,
  onClose,
}: {
  memberIds: readonly string[];
  directory: Directory;
  selfMemberId: string;
  selectedMemberId: string | null;
  onPick: (memberId: string | null) => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <PageSheet
      onClose={onClose}
      accessibilityLabel={formatMessage('mobile.convSearch.personPickerTitle')}
      scrimLabel={formatMessage('mobile.convSearch.personPickerClose')}
      testID="conversation-search-person-sheet">
      <PersonPickerBody
        memberIds={memberIds}
        directory={directory}
        selfMemberId={selfMemberId}
        selectedMemberId={selectedMemberId}
        onPick={onPick}
      />
    </PageSheet>
  );
}

function PersonPickerBody({
  memberIds,
  directory,
  selfMemberId,
  selectedMemberId,
  onPick,
}: {
  memberIds: readonly string[];
  directory: Directory;
  selfMemberId: string;
  selectedMemberId: string | null;
  onPick: (memberId: string | null) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const sheetScroll = usePageSheetScrollProps();
  const afterClose = usePageSheetAction();
  const [filter, setFilter] = useState('');

  const choices = useMemo<PersonChoice[]>(() => {
    const seen = new Set<string>();
    const list: PersonChoice[] = [];
    for (const id of memberIds) {
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const isSelf = uuidEq(id, selfMemberId);
      const name = memberNameParts(
        directory,
        id,
        formatMessage(missingMemberLabelKey(directory)),
      ).name;
      list.push({memberId: id, name, isSelf});
    }
    return list;
  }, [memberIds, directory, selfMemberId, formatMessage]);

  const shown = useMemo(() => {
    const needle = filter.trim();
    return needle === '' ? choices : choices.filter(item => matchName(needle, item.name, true) !== null);
  }, [choices, filter]);

  const withAll = filter.trim() === '';
  const totalCount = shown.length + (withAll ? 1 : 0);

  return (
    <View style={styles.body}>
      <SheetHeader
        title={formatMessage('mobile.convSearch.personPickerTitle')}
        closeLabel={formatMessage('mobile.convSearch.personPickerClose')}
        closeTestID="conversation-search-person-close"
      />
      <FlatList
        {...sheetScroll}
        data={shown}
        keyExtractor={item => item.memberId}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.listHeader}>
            <InputPill
              icon={SHELL_ICONS.search}
              value={filter}
              onChangeText={setFilter}
              placeholder={formatMessage('mobile.convSearch.personPickerPlaceholder')}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              accessibilityLabel={formatMessage('mobile.convSearch.personPickerPlaceholder')}
              testID="conversation-search-person-filter"
            />
            {withAll ? (
              <GroupCardItem index={0} count={totalCount} inset={AVATAR_SIZE}>
                <ChoiceRow
                  leading={
                    <View style={styles.allIconWrap}>
                      <Image
                        accessibilityElementsHidden
                        source={HOME_ICONS.user}
                        style={[styles.allIcon, {tintColor: palette.textMuted}]}
                      />
                    </View>
                  }
                  title={formatMessage('mobile.convSearch.personPickerAll')}
                  selected={selectedMemberId === null}
                  onPress={() => afterClose(() => onPick(null))}
                  testID="conversation-search-person-all"
                />
              </GroupCardItem>
            ) : null}
          </View>
        }
        renderItem={({item, index}) => (
          <GroupCardItem index={withAll ? index + 1 : index} count={totalCount} inset={AVATAR_SIZE}>
            <ChoiceRow
              leading={<Avatar directory={directory} memberId={item.memberId} size={AVATAR_SIZE} ground="muted" />}
              title={item.name}
              detail={item.isSelf ? formatMessage('mobile.convSearch.authorSelf') : undefined}
              selected={selectedMemberId !== null && uuidEq(selectedMemberId, item.memberId)}
              onPress={() => afterClose(() => onPick(item.memberId))}
              testID={`conversation-search-person-${item.memberId}`}
            />
          </GroupCardItem>
        )}
      />
    </View>
  );
}

const MONTH_BTN_SLOP = slopTo(TOUCH_TARGET);

export function ConversationSearchDateSheet({
  selectedDate,
  nowMs,
  onPick,
  onClose,
}: {
  selectedDate: SearchDateFilter | null;
  nowMs: number;
  onPick: (date: SearchDateFilter | null) => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <PageSheet
      onClose={onClose}
      accessibilityLabel={formatMessage('mobile.convSearch.datePickerTitle')}
      scrimLabel={formatMessage('mobile.convSearch.datePickerClose')}
      testID="conversation-search-date-sheet">
      <DatePickerBody selectedDate={selectedDate} nowMs={nowMs} onPick={onPick} />
    </PageSheet>
  );
}

function DatePickerBody({
  selectedDate,
  nowMs,
  onPick,
}: {
  selectedDate: SearchDateFilter | null;
  nowMs: number;
  onPick: (date: SearchDateFilter | null) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const afterClose = usePageSheetAction();

  const today = useMemo<SearchDateFilter>(() => {
    const d = new Date(nowMs);
    return {year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate()};
  }, [nowMs]);

  const [cursor, setCursor] = useState<{year: number; month: number}>(() => ({
    year: selectedDate?.year ?? today.year,
    month: selectedDate?.month ?? today.month,
  }));

  const weekStartsOn = locale.context.weekStartsOn;
  const cells = useMemo(
    () => buildMonthGrid(cursor.year, cursor.month, weekStartsOn),
    [cursor.year, cursor.month, weekStartsOn],
  );

  // 요일 머리글 7개(해당 로케일의 짧은 요일 이름).
  const weekdays = useMemo(() => {
    const startDay = ((weekStartsOn % 7) + 7) % 7;
    // 2026-11-01 은 일요일(getDay() === 0).
    return Array.from({length: 7}, (_, offset) => {
      const dayOfMonth = 1 + ((startDay + offset) % 7);
      const ms = new Date(2026, 10, dayOfMonth, 12, 0, 0).getTime();
      return locale.formatDate(ms, {weekday: 'short'});
    });
  }, [locale, weekStartsOn]);

  const monthTitle = locale.formatDate(
    new Date(cursor.year, cursor.month - 1, 15, 12, 0, 0).getTime(),
    {year: 'numeric', month: 'long'},
  );

  const canNextMonth =
    cursor.year < today.year || (cursor.year === today.year && cursor.month < today.month);

  const prevMonth = () => {
    setCursor(cur =>
      cur.month === 1 ? {year: cur.year - 1, month: 12} : {year: cur.year, month: cur.month - 1},
    );
  };
  const nextMonth = () => {
    if (!canNextMonth) return;
    setCursor(cur =>
      cur.month === 12 ? {year: cur.year + 1, month: 1} : {year: cur.year, month: cur.month + 1},
    );
  };

  return (
    <View style={styles.dateBody}>
      <SheetHeader
        title={formatMessage('mobile.convSearch.datePickerTitle')}
        closeLabel={formatMessage('mobile.convSearch.datePickerClose')}
        closeTestID="conversation-search-date-close"
      />
      <View style={styles.monthBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('mobile.convSearch.datePickerPrevMonth')}
          onPress={prevMonth}
          hitSlop={MONTH_BTN_SLOP}
          style={({pressed}) => [styles.monthBtn, pressed && styles.pressedOpacity]}
          testID="conversation-search-date-prev-month">
          <Image
            source={CONV_ICONS.left}
            style={[styles.monthIcon, {tintColor: palette.text}]}
          />
        </Pressable>
        <Text style={styles.monthTitle} testID="conversation-search-date-month">
          {monthTitle}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('mobile.convSearch.datePickerNextMonth')}
          accessibilityState={{disabled: !canNextMonth}}
          disabled={!canNextMonth}
          onPress={nextMonth}
          hitSlop={MONTH_BTN_SLOP}
          style={({pressed}) => [styles.monthBtn, pressed && styles.pressedOpacity]}
          testID="conversation-search-date-next-month">
          <Image
            source={CONV_ICONS.left}
            style={[
              styles.monthIcon,
              styles.monthIconFlip,
              {tintColor: canNextMonth ? palette.text : palette.textFaint},
            ]}
          />
        </Pressable>
      </View>

      <View style={styles.weekRow}>
        {weekdays.map((label, idx) => (
          <View key={idx} style={styles.dayCell}>
            <Text style={styles.weekLabel} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
              {label}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.grid}>
        {cells.map((cell, idx) => {
          if (cell === null) {
            return <View key={`empty-${idx}`} style={styles.dayCell} />;
          }
          const isSelected =
            selectedDate !== null &&
            selectedDate.year === cell.year &&
            selectedDate.month === cell.month &&
            selectedDate.day === cell.day;
          const isToday =
            today.year === cell.year && today.month === cell.month && today.day === cell.day;
          const isFuture =
            cell.year > today.year ||
            (cell.year === today.year && cell.month > today.month) ||
            (cell.year === today.year && cell.month === today.month && cell.day > today.day);
          const dateKey = `${cell.year}-${String(cell.month).padStart(2, '0')}-${String(cell.day).padStart(2, '0')}`;
          const spoken = locale.formatDate(dateFilterToEpochMs(cell), {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          });
          return (
            <Pressable
              key={dateKey}
              accessibilityRole="button"
              accessibilityLabel={spoken}
              accessibilityState={{selected: isSelected, disabled: isFuture}}
              disabled={isFuture}
              onPress={() => afterClose(() => onPick(cell))}
              style={({pressed}) => [styles.dayCell, pressed && styles.pressedOpacity]}
              testID={`conversation-search-date-day-${dateKey}`}>
              <View
                style={[
                  styles.dayPill,
                  isToday && !isSelected && styles.dayToday,
                  isSelected && styles.daySelected,
                ]}>
                <Text
                  style={[
                    styles.dayText,
                    isFuture && styles.dayFuture,
                    isSelected && styles.dayTextSelected,
                  ]}
                  maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                  {String(cell.day)}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.dateFooter}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('mobile.convSearch.datePickerToday')}
          onPress={() => afterClose(() => onPick(today))}
          style={({pressed}) => [styles.footerBtn, pressed && styles.pressedOpacity]}
          testID="conversation-search-date-today">
          <Text style={styles.footerBtnLabel}>
            {formatMessage('mobile.convSearch.datePickerToday')}
          </Text>
        </Pressable>
        {selectedDate !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('mobile.convSearch.datePickerClear')}
            onPress={() => afterClose(() => onPick(null))}
            style={({pressed}) => [styles.footerBtn, pressed && styles.pressedOpacity]}
            testID="conversation-search-date-clear">
            <Text style={styles.footerClearLabel}>
              {formatMessage('mobile.convSearch.datePickerClear')}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {flex: 1},
    list: {paddingHorizontal: SAFE_GUTTER, paddingBottom: space.xl},
    listHeader: {gap: space.md, paddingBottom: space.sm},
    allIconWrap: {
      width: AVATAR_SIZE,
      height: AVATAR_SIZE,
      borderRadius: AVATAR_SIZE / 2,
      backgroundColor: color.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    allIcon: {width: HOME_ICON_SIZE.user, height: HOME_ICON_SIZE.user},
    dateBody: {paddingHorizontal: SAFE_GUTTER, paddingBottom: space.xl, gap: space.md},
    monthBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: space.xs,
    },
    monthBtn: {
      width: TOUCH_TARGET,
      height: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
    },
    monthIcon: {width: CONV_ICON_SIZE.left, height: CONV_ICON_SIZE.left},
    monthIconFlip: {transform: [{rotate: '180deg'}]},
    monthTitle: {fontSize: font.heading, lineHeight: line.heading, color: color.text, fontWeight: '700'},
    weekRow: {flexDirection: 'row'},
    grid: {flexDirection: 'row', flexWrap: 'wrap'},
    dayCell: {
      width: '14.2857%',
      height: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
    },
    weekLabel: {fontSize: font.label, lineHeight: line.label, color: color.textMuted, fontWeight: '600'},
    dayPill: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dayToday: {borderWidth: 1, borderColor: color.accentText},
    daySelected: {backgroundColor: color.accent},
    dayText: {fontSize: font.body, lineHeight: line.body, color: color.text},
    dayFuture: {color: color.textFaint},
    dayTextSelected: {color: color.onAccent, fontWeight: '700'},
    dateFooter: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingTop: space.xs,
    },
    footerBtn: {
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.md,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    footerBtnLabel: {fontSize: font.label, lineHeight: line.label, color: color.accentText, fontWeight: '600'},
    footerClearLabel: {fontSize: font.label, lineHeight: line.label, color: color.textMuted, fontWeight: '600'},
    pressedOpacity: {opacity: PRESSED_OPACITY},
  });
