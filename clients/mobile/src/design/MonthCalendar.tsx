import React, {useMemo, useState} from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {buildMonthGrid, compareCalendarDays, dateFilterToEpochMs, type CalendarDay} from '../features/conversation/conversationSearchModel';
import {useLocaleService} from '../i18n/useLocaleService';
import {BAR_CONTROL_MAX_SCALE} from './atoms';
import {CONV_ICON_SIZE, CONV_ICONS} from './icons';
import {useStyles} from './theme';
import {font, line, PRESSED_OPACITY, radius, TOUCH_TARGET, type Palette} from './tokens';

// =============================================================================
// 폰의 한 달 달력 (#8126). 「날짜로 찾기」(#7515)와 업무의 날짜(#8202)가 같은 칸 · 같은 셈으로 따로 그리던 것을 하나로 모았다.
//
// 달 이름과 화살표, 요일, 날 칸만 그린다. 빠른 선택 · 기간 · 지우기는 부르는 시트의 몫이다. 고른 날은 신호색이 차고 오늘은 가는 테다.
// 「직접 고르기」(`PauseUntilCustom`)의 달력은 시각 칩과 한 몸이고 날을 `YYYY-MM-DD` 로 다뤄 여기 들지 않는다.
// =============================================================================

export interface MonthCalendarProps {
  today: CalendarDay;
  /** 이 날이 든 달부터 펼친다. */
  openAt: CalendarDay;
  /** `on` 은 고른 날, `between` 은 고른 두 날 사이다. */
  mark: (day: CalendarDay) => 'on' | 'between' | null;
  onPick: (day: CalendarDay) => void;
  /** 이 날 뒤는 흐리고 눌리지 않는다. 그 달 뒤로도 넘기지 않는다. */
  firstDay?: CalendarDay;
  lastDay?: CalendarDay;
  /** 저장하는 동안과 오프라인. 달은 넘겨 볼 수 있다. */
  locked?: boolean;
  labels: {prev: string; next: string};
  testIDs: {prev: string; next: string; month: string; day: (key: string) => string};
}

/** `YYYY-MM-DD` */
export const calendarDayKey = ({year, month, day}: CalendarDay): string =>
  [String(year), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');

export function MonthCalendar({today, openAt, mark, onPick, firstDay, lastDay, locked = false, labels, testIDs}: MonthCalendarProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const [month, setMonth] = useState(() => ({year: openAt.year, month: openAt.month}));
  const {weekStartsOn} = locale.context;
  const cells = useMemo(() => buildMonthGrid(month.year, month.month, weekStartsOn), [month, weekStartsOn]);
  const weekdays = useMemo(
    // 2026-11-01은 일요일이다.
    () => Array.from({length: 7}, (_, i) => locale.formatDate(new Date(2026, 10, 1 + ((weekStartsOn + i) % 7), 12).getTime(), {weekday: 'short'})),
    [locale, weekStartsOn],
  );
  const atEnd = lastDay !== undefined && compareCalendarDays({...month, day: 1}, {...lastDay, day: 1}) >= 0;
  const turn = (by: 1 | -1) =>
    setMonth(({year, month: at}) => {
      const next = new Date(year, at - 1 + by, 1);
      return {year: next.getFullYear(), month: next.getMonth() + 1};
    });
  const arrow = (by: 1 | -1) => {
    const off = by === 1 ? atEnd : firstDay !== undefined &&
      compareCalendarDays({...month, day: 1}, {...firstDay, day: 1}) <= 0;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={by === -1 ? labels.prev : labels.next}
        accessibilityState={{disabled: off}}
        disabled={off}
        onPress={() => turn(by)}
        style={({pressed}) => [styles.arrow, pressed && styles.pressed]}
        testID={by === -1 ? testIDs.prev : testIDs.next}>
        <Image source={CONV_ICONS.left} style={[styles.arrowIcon, by === 1 && styles.flip, off && styles.arrowOff]} accessibilityElementsHidden />
      </Pressable>
    );
  };
  return (
    <View>
      <View style={styles.bar}>
        {arrow(-1)}
        <Text accessibilityRole="header" style={styles.month} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID={testIDs.month}>
          {locale.formatDate(new Date(month.year, month.month - 1, 15, 12).getTime(), {year: 'numeric', month: 'long'})}
        </Text>
        {arrow(1)}
      </View>
      {/* 날마다 온 날짜로 읽히므로 요일 줄은 따로 읽지 않는다. */}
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
          const key = calendarDayKey(cell);
          const marked = mark(cell);
          const late = (lastDay !== undefined && compareCalendarDays(cell, lastDay) > 0) ||
            (firstDay !== undefined && compareCalendarDays(cell, firstDay) < 0);
          const off = locked || late;
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={locale.formatDate(dateFilterToEpochMs(cell), {year: 'numeric', month: 'long', day: 'numeric'})}
              accessibilityState={{selected: marked !== null, disabled: off}}
              disabled={off}
              onPress={() => onPick(cell)}
              style={({pressed}) => [styles.cell, pressed && styles.pressed]}
              testID={testIDs.day(key)}>
              <View style={[styles.pill, compareCalendarDays(today, cell) === 0 && marked !== 'on' && styles.today, marked === 'between' && styles.between, marked === 'on' && styles.on]}>
                <Text style={[styles.day, late && styles.dayLate, marked === 'between' && styles.dayBetween, marked === 'on' && styles.dayOn]} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                  {cell.day}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const PILL = 36;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    bar: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between'},
    arrow: {width: TOUCH_TARGET, height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    arrowIcon: {width: CONV_ICON_SIZE.left, height: CONV_ICON_SIZE.left, tintColor: color.text},
    arrowOff: {tintColor: color.textFaint},
    flip: {transform: [{rotate: '180deg'}]},
    month: {fontSize: font.heading, lineHeight: line.heading, color: color.text, fontWeight: '700'},
    grid: {flexDirection: 'row', flexWrap: 'wrap'},
    cell: {width: '14.2857%', height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    weekday: {fontSize: font.label, lineHeight: line.label, color: color.textMuted, fontWeight: '600'},
    pill: {width: PILL, height: PILL, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center'},
    today: {borderWidth: 1, borderColor: color.accentText},
    between: {backgroundColor: color.accentSurface},
    on: {backgroundColor: color.accent},
    day: {fontSize: font.body, lineHeight: line.body, color: color.text},
    dayLate: {color: color.textFaint},
    dayBetween: {color: color.accentText, fontWeight: '600'},
    dayOn: {color: color.onAccent, fontWeight: '700'},
    pressed: {opacity: PRESSED_OPACITY},
  });
