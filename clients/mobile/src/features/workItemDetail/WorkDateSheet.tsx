import {localDay} from '@momo/core/features/projects/model';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useMemo, useState} from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, QuietButton, Sentence} from '../../design/atoms';
import {CONV_ICON_SIZE, CONV_ICONS} from '../../design/icons';
import {PageSheet, usePageSheetClose} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, radius, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {buildMonthGrid, calendarDayFromEpoch, compareCalendarDays, dateFilterToEpochMs, type CalendarDay} from '../conversation/conversationSearchModel';

// 업무의 날짜를 고르는 달력 (#8202). 날짜로 찾기(#6028)의 달력과 같은 칸 · 같은 셈이고, 지난 날과 앞으로의 날을 모두 고른다. 날짜는 날짜만(`YYYY-MM-DD`)이다.

/** 날짜만 있는 값의 달력 날. 화면에 적을 때는 그날의 정오(`dateFilterToEpochMs`)로 적는다: 자정이면 표시 시간대가 기기와 다를 때 하루가 밀린다. */
export function calendarDayOf(date: string | null | undefined): CalendarDay | null {
  const day = date ? localDay(date) : null;
  return day === null ? null : calendarDayFromEpoch(day.getTime());
}

const dayKey = ({year, month, day}: CalendarDay) => [String(year), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');

interface DateProps {
  title: string;
  value: string | null;
  busy: boolean;
  offline: boolean;
  failure: PlainMessageKey | null;
  onPick: (date: string | null) => Promise<boolean>;
}

export function WorkDateSheet({onClose, ...rest}: DateProps & {onClose: () => void}): React.JSX.Element {
  return (
    <PageSheet height="fit" onClose={onClose} accessibilityLabel={rest.title} testID="work-date-sheet">
      <DateBody {...rest} onClose={onClose} />
    </PageSheet>
  );
}

function DateBody({title, value, busy, offline, failure, onPick, onClose}: DateProps & {onClose: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const close = usePageSheetClose() ?? onClose;
  const today = calendarDayFromEpoch(Date.now());
  const chosen = calendarDayOf(value);
  const [month, setMonth] = useState(() => ({year: (chosen ?? today).year, month: (chosen ?? today).month}));
  const {weekStartsOn} = locale.context;
  const cells = useMemo(() => buildMonthGrid(month.year, month.month, weekStartsOn), [month, weekStartsOn]);
  const weekdays = useMemo(
    // 2026-11-01은 일요일이다.
    () => Array.from({length: 7}, (_, i) => locale.formatDate(new Date(2026, 10, 1 + ((weekStartsOn + i) % 7), 12).getTime(), {weekday: 'short'})),
    [locale, weekStartsOn],
  );
  const turn = (by: 1 | -1) =>
    setMonth(({year, month: at}) => {
      const next = new Date(year, at - 1 + by, 1);
      return {year: next.getFullYear(), month: next.getMonth() + 1};
    });
  const locked = busy || offline;
  const failed = offline ? 'workItems.offline.writeBlocked' : failure;
  const pick = async (date: string | null) => {
    if (date === value || (await onPick(date))) close();
  };
  const arrow = (by: 1 | -1) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={formatMessage(by === -1 ? 'common.calendar.prevMonth' : 'common.calendar.nextMonth')}
      onPress={() => turn(by)}
      style={({pressed}) => [styles.arrow, pressed && styles.pressed]}
      testID={by === -1 ? 'work-date-prev' : 'work-date-next'}>
      <Image source={CONV_ICONS.left} style={[styles.arrowIcon, by === 1 && styles.flip]} accessibilityElementsHidden />
    </Pressable>
  );
  return (
    <>
      <SheetHeader title={title} closeLabel={formatMessage('workItems.icon.close')} onClose={onClose} />
      <SheetScroll>
        {failed === null ? null : <Sentence style={styles.failed} testID="work-date-failure">{formatMessage(failed)}</Sentence>}
        <View>
          <View style={styles.bar}>
            {arrow(-1)}
            <Text accessibilityRole="header" style={styles.month} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="work-date-month">
              {locale.formatDate(new Date(month.year, month.month - 1, 15, 12).getTime(), {year: 'numeric', month: 'long'})}
            </Text>
            {arrow(1)}
          </View>
          <View style={styles.grid} accessibilityElementsHidden>
            {weekdays.map((name, i) => (
              <View key={i} style={styles.cell}>
                <Text style={styles.weekday} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{name}</Text>
              </View>
            ))}
          </View>
          <View style={styles.grid}>
            {cells.map((cell, i) => {
              if (cell === null) return <View key={`empty-${i}`} style={styles.cell} />;
              const key = dayKey(cell);
              const selected = chosen !== null && compareCalendarDays(chosen, cell) === 0;
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityLabel={locale.formatDate(dateFilterToEpochMs(cell), {year: 'numeric', month: 'long', day: 'numeric'})}
                  accessibilityState={{selected, disabled: locked}}
                  disabled={locked}
                  onPress={() => void pick(key)}
                  style={({pressed}) => [styles.cell, pressed && styles.pressed]}
                  testID={`work-date-${key}`}>
                  <View style={[styles.pill, compareCalendarDays(today, cell) === 0 && !selected && styles.today, selected && styles.chosen]}>
                    <Text style={[styles.day, selected && styles.dayChosen]} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{cell.day}</Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>
        {value === null ? null : (
          <QuietButton label={formatMessage('workItems.project.clearDate')} disabled={locked} onPress={() => void pick(null)} testID="work-date-clear" />
        )}
      </SheetScroll>
    </>
  );
}

const PILL = 36;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
    bar: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between'},
    arrow: {width: TOUCH_TARGET, height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    arrowIcon: {width: CONV_ICON_SIZE.left, height: CONV_ICON_SIZE.left, tintColor: color.text},
    flip: {transform: [{rotate: '180deg'}]},
    month: {fontSize: font.heading, lineHeight: line.heading, color: color.text, fontWeight: '700'},
    grid: {flexDirection: 'row', flexWrap: 'wrap'},
    cell: {width: '14.2857%', height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    weekday: {fontSize: font.label, lineHeight: line.label, color: color.textMuted, fontWeight: '600'},
    pill: {width: PILL, height: PILL, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center'},
    today: {borderWidth: 1, borderColor: color.accentText},
    chosen: {backgroundColor: color.accent},
    day: {fontSize: font.body, lineHeight: line.body, color: color.text},
    dayChosen: {color: color.onAccent, fontWeight: '700'},
    pressed: {opacity: PRESSED_OPACITY},
  });
