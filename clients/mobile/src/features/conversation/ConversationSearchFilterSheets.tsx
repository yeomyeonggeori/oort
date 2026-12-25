import {AVATAR_SIZE} from '@momo/core/features/workspace/avatar';
import {
  memberNameParts,
  missingMemberLabelKey,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {useMemo, useState} from 'react';
import {FlatList, Image, ScrollView, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, OutlineButton, QuietButton} from '../../design/atoms';
import {FeedChip} from '../../design/feedRowParts';
import {HOME_ICONS, HOME_ICON_SIZE, SHELL_ICONS} from '../../design/icons';
import {MonthCalendar} from '../../design/MonthCalendar';
import {PageSheet, usePageSheetAction, usePageSheetScrollProps} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCardItem, InputPill} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {matchName} from '../search/localSearch';
import {Avatar} from './Avatar';
import {
  calendarDayFromEpoch,
  compareCalendarDays,
  normalizeDateRange,
  SEARCH_DATE_PRESETS,
  type CalendarDay,
  type SearchDateFilter,
  type SearchDatePreset,
} from './conversationSearchModel';

// =============================================================================
// 대화 안 검색의 좁히기 시트 둘 (#6028 · #7515) — 「사람으로 찾기」와 「날짜로 찾기」.
//
// `ConversationPickerSheet` 와 같은 가족이다(`PageSheet` + `SheetHeader` + `ChoiceRow`).
// 사람 시트에는 ‘모든 사람’과 나를 포함한 이 대화 멤버만 보여 주며 대화 밖 멤버는 0명이다.
// 날짜 시트는 오늘 · 어제 · 지난 7일 · 지난 30일 4개 빠른 선택과 순수 RN 달력(하루 · 기간)을 제공한다.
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
          <View style={[styles.listHeader, !withAll && styles.listHeaderAlone]}>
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

const PRESET_LABEL_KEY: Record<SearchDatePreset,
  | 'mobile.convSearch.datePresetToday'
  | 'mobile.convSearch.datePresetYesterday'
  | 'mobile.convSearch.datePresetLast7Days'
  | 'mobile.convSearch.datePresetLast30Days'
> = {
  today: 'mobile.convSearch.datePresetToday',
  yesterday: 'mobile.convSearch.datePresetYesterday',
  last7Days: 'mobile.convSearch.datePresetLast7Days',
  last30Days: 'mobile.convSearch.datePresetLast30Days',
};

export function datePresetLabelKey(preset: SearchDatePreset) {
  return PRESET_LABEL_KEY[preset];
}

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
  const formatMessage = useFormatMessage();
  const sheetScroll = usePageSheetScrollProps();
  const afterClose = usePageSheetAction();

  const today = useMemo<CalendarDay>(() => calendarDayFromEpoch(nowMs), [nowMs]);

  const initialAnchor = useMemo<CalendarDay>(() => {
    if (selectedDate === null) return today;
    if (selectedDate.kind === 'day') return selectedDate.day;
    if (selectedDate.kind === 'range') return selectedDate.end;
    return today;
  }, [selectedDate, today]);

  const [rangeMode, setRangeMode] = useState(() => selectedDate?.kind === 'range');
  const [draftStart, setDraftStart] = useState<CalendarDay | null>(null);

  const normalizedSelectedRange =
    selectedDate?.kind === 'range'
      ? normalizeDateRange(selectedDate.start, selectedDate.end)
      : null;

  /** 기간의 첫날을 다시 고르는 동안에는 앞서 고른 기간을 칠하지 않는다. */
  const markOf = (day: CalendarDay): 'on' | 'between' | null => {
    if (selectedDate?.kind === 'day' && compareCalendarDays(selectedDate.day, day) === 0) return 'on';
    if (draftStart !== null) return compareCalendarDays(draftStart, day) === 0 ? 'on' : null;
    if (normalizedSelectedRange === null) return null;
    const {start, end} = normalizedSelectedRange;
    if (compareCalendarDays(start, day) === 0 || compareCalendarDays(end, day) === 0) return 'on';
    return compareCalendarDays(day, start) > 0 && compareCalendarDays(day, end) < 0 ? 'between' : null;
  };

  const handleDayPress = (cell: CalendarDay) => {
    if (!rangeMode) {
      afterClose(() => onPick({kind: 'day', day: cell}));
      return;
    }
    if (draftStart === null) {
      setDraftStart(cell);
      return;
    }
    const {start, end} = normalizeDateRange(draftStart, cell);
    afterClose(() => onPick({kind: 'range', start, end}));
  };

  return (
    <View style={styles.body}>
      <SheetHeader
        title={formatMessage('mobile.convSearch.datePickerTitle')}
        closeLabel={formatMessage('mobile.convSearch.datePickerClose')}
        closeTestID="conversation-search-date-close"
      />
      <ScrollView
        {...sheetScroll}
        contentContainerStyle={styles.dateBody}
        keyboardShouldPersistTaps="handled">
        {/* 빠른 선택 4개: 오늘 · 어제 · 지난 7일 · 지난 30일 (#7515). */}
        <View style={styles.presetsRow} testID="conversation-search-date-presets">
          {SEARCH_DATE_PRESETS.map(preset => {
            const active = selectedDate?.kind === 'preset' && selectedDate.preset === preset;
            const label = formatMessage(PRESET_LABEL_KEY[preset]);
            return (
              <FeedChip
                key={preset}
                label={label}
                selected={active}
                tone={active ? 'signal' : 'default'}
                accessibilityRole="button"
                accessibilityLabel={label}
                onPress={() => afterClose(() => onPick({kind: 'preset', preset}))}
                testID={`conversation-search-date-preset-${preset}`}
              />
            );
          })}
        </View>

        <View style={styles.rangeBar}>
          <FeedChip
            label={formatMessage('mobile.convSearch.dateRangeToggle')}
            selected={rangeMode}
            tone={rangeMode ? 'signal' : 'default'}
            accessibilityRole="button"
            onPress={() => {
              setRangeMode(prev => !prev);
              setDraftStart(null);
            }}
            testID="conversation-search-date-range-toggle"
          />
          {rangeMode ? (
            <Text
              style={styles.rangeHint}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
              testID="conversation-search-date-range-hint">
              {formatMessage(
                draftStart === null
                  ? 'mobile.convSearch.dateRangeStartHint'
                  : 'mobile.convSearch.dateRangeEndHint',
              )}
            </Text>
          ) : null}
        </View>

        <MonthCalendar
          today={today}
          openAt={initialAnchor}
          mark={markOf}
          onPick={handleDayPress}
          lastDay={today}
          labels={{prev: formatMessage('mobile.convSearch.datePickerPrevMonth'), next: formatMessage('mobile.convSearch.datePickerNextMonth')}}
          testIDs={{
            prev: 'conversation-search-date-prev-month',
            next: 'conversation-search-date-next-month',
            month: 'conversation-search-date-month',
            day: key => `conversation-search-date-day-${key}`,
          }}
        />

        <View style={styles.dateFooter}>
          {selectedDate !== null ? (
            <QuietButton
              label={formatMessage('mobile.convSearch.datePickerClear')}
              onPress={() => afterClose(() => onPick(null))}
              flush="start"
              testID="conversation-search-date-clear"
            />
          ) : null}
          <View style={styles.dateToday}>
            <OutlineButton
              label={formatMessage('mobile.convSearch.datePickerToday')}
              onPress={() => afterClose(() => onPick({kind: 'preset', preset: 'today'}))}
              testID="conversation-search-date-today"
            />
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {flex: 1},
    list: {paddingHorizontal: SAFE_GUTTER, paddingBottom: space.xl},
    // 「모든 사람」은 아래 사람들과 한 묶음이라 사이를 띄우지 않는다. 이름을 치면 그 줄이 빠지고 입력칸만 남아 같은 틈을 여기서 준다.
    listHeader: {gap: space.md},
    listHeaderAlone: {paddingBottom: space.md},
    allIconWrap: {
      width: AVATAR_SIZE,
      height: AVATAR_SIZE,
      borderRadius: AVATAR_SIZE / 2,
      backgroundColor: color.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    allIcon: {width: HOME_ICON_SIZE.user, height: HOME_ICON_SIZE.user},
    dateBody: {paddingHorizontal: SAFE_GUTTER, paddingTop: SHEET.bodyTop, paddingBottom: space.xl, gap: space.md},
    presetsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.xs,
    },
    rangeBar: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: space.sm,
    },
    rangeHint: {
      flexShrink: 1,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
    dateFooter: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: space.sm,
      paddingTop: space.xs,
    },
    // 지울 날짜가 없어도 「오늘」은 오른쪽 끝에 머문다.
    dateToday: {marginLeft: 'auto'},
  });
