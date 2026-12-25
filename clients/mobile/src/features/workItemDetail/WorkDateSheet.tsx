import {localDay} from '@momo/core/features/projects/model';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React from 'react';
import {StyleSheet} from 'react-native';

import {QuietButton, Sentence} from '../../design/atoms';
import {calendarDayKey, MonthCalendar} from '../../design/MonthCalendar';
import {PageSheet, usePageSheetClose} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {calendarDayFromEpoch, compareCalendarDays, type CalendarDay} from '../conversation/conversationSearchModel';

// 업무의 날짜를 고르는 시트 (#8202). 달력은 날짜로 찾기와 한 부품(`MonthCalendar`)이고, 지난 날과 앞으로의 날을 모두 고른다. 날짜는 날짜만(`YYYY-MM-DD`)이다.

/** 날짜만 있는 값의 달력 날. 화면에 적을 때는 그날의 정오(`dateFilterToEpochMs`)로 적는다: 자정이면 표시 시간대가 기기와 다를 때 하루가 밀린다. */
export function calendarDayOf(date: string | null | undefined): CalendarDay | null {
  const day = date ? localDay(date) : null;
  return day === null ? null : calendarDayFromEpoch(day.getTime());
}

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
  const close = usePageSheetClose() ?? onClose;
  const today = calendarDayFromEpoch(Date.now());
  const chosen = calendarDayOf(value);
  const locked = busy || offline;
  const failed = offline ? 'workItems.offline.writeBlocked' : failure;
  const pick = async (date: string | null) => {
    if (date === value || (await onPick(date))) close();
  };
  return (
    <>
      <SheetHeader title={title} closeLabel={formatMessage('workItems.icon.close')} onClose={onClose} />
      <SheetScroll>
        {failed === null ? null : <Sentence style={styles.failed} testID="work-date-failure">{formatMessage(failed)}</Sentence>}
        <MonthCalendar
          today={today}
          openAt={chosen ?? today}
          mark={day => (chosen !== null && compareCalendarDays(chosen, day) === 0 ? 'on' : null)}
          onPick={day => void pick(calendarDayKey(day))}
          locked={locked}
          labels={{prev: formatMessage('common.calendar.prevMonth'), next: formatMessage('common.calendar.nextMonth')}}
          testIDs={{prev: 'work-date-prev', next: 'work-date-next', month: 'work-date-month', day: key => `work-date-${key}`}}
        />
        {value === null ? null : (
          <QuietButton label={formatMessage('workItems.project.clearDate')} disabled={locked} onPress={() => void pick(null)} testID="work-date-clear" />
        )}
      </SheetScroll>
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
  });
