import {historyOf, type WorkStep} from '@momo/core/features/projects/steps';
import {actorOf, STEP_OUTCOME_KEY} from '@momo/core/features/projects/words';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useState} from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {WORK_ITEM_ICON_SIZE, WORK_ITEM_ICONS} from '../../design/icons';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {Avatar} from '../conversation/Avatar';
import type {WorkWords} from '../workItems/useWorkWords';
import {NoteWords} from './WorkEvidence';

// 단계 기록 (#8202, 확정 시안 B): 누가 어느 단계를 어떻게 끝냈나. 남긴 글이 있는 줄만 눌리고, 아래 시트가 까닭과 쪽지를 보인다. 시각은 서버가 그 줄의 본인에게만 준다.

const DAY = {month: 'short', day: 'numeric'} as const;

export function WorkHistory({steps, words, directory}: {steps: readonly WorkStep[]; words: WorkWords; directory: Directory}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {formatDate} = useLocaleService();
  const [reading, setReading] = useState<string | null>(null);
  const rows = historyOf(steps);
  if (rows.length === 0) return null;
  const whoOf = (step: WorkStep) => {
    const actor = actorOf(step);
    return actor === null ? null : !step.person && step.holderMemberId !== null ? words.holderName(actor) : words.nameOf(actor);
  };
  // 까닭이 있는 되돌림은 서버가 닫은 줄이다. 아무도 돌려보내지 않았으니 무슨 일이었는지 말한다.
  const outcomeOf = (step: WorkStep) =>
    formatMessage(step.reasonCode === null ? STEP_OUTCOME_KEY[step.outcome] : step.reasonCode === 'flow_changed' ? 'workItems.flow.flowChanged' : 'workItems.flow.reviewerChanged');
  const opened = rows.find(step => step.id === reading);
  return (
    <>
      <GroupCard label={formatMessage('workItems.flow.history')} testID="work-history">
        {rows.map(step => {
          const actor = actorOf(step);
          const who = whoOf(step);
          const outcome = outcomeOf(step);
          const day = step.endedAtMs === null ? undefined : formatDate(step.endedAtMs, DAY);
          const says = step.redacted || step.reason !== null || Object.keys(step.note).length > 0;
          return (
            <ListRow
              key={step.id}
              leading={actor === null ? undefined : <Avatar directory={directory} memberId={actor} size={SHEET.iconSlot} squareRadius={SHEET.iconSlot / 4} ground="muted" />}
              title={who ?? step.stageName}
              titleNote={
                <View style={styles.note}>
                  {who === null ? null : <Text style={styles.noteText}>{step.stageName}</Text>}
                  <Image source={WORK_ITEM_ICONS.arrow} style={styles.arrow} accessibilityElementsHidden />
                  <Text style={styles.noteText}>{outcome}</Text>
                </View>
              }
              trailing={day === undefined ? undefined : <Text style={styles.noteText}>{day}</Text>}
              accessory={says ? 'chevron' : 'none'}
              onPress={says ? () => setReading(step.id) : undefined}
              accessibilityLabel={[who, step.stageName, outcome, day].filter(Boolean).join(', ')}
              testID={`work-history-${step.id}`}
            />
          );
        })}
      </GroupCard>
      {opened === undefined ? null : (
        <PageSheet height="fit" onClose={() => setReading(null)} accessibilityLabel={opened.stageName} testID="work-history-sheet">
          <SheetHeader title={opened.stageName} closeLabel={formatMessage('workItems.icon.close')} onClose={() => setReading(null)} />
          <SheetScroll>
            <GroupCard>
              <View style={styles.sheet}>
                <Sentence style={styles.noteText}>{[opened.agentReport ? null : whoOf(opened), outcomeOf(opened)].filter(Boolean).join(' · ')}</Sentence>
                {opened.reason === null || opened.redacted ? null : <Sentence style={styles.reason} testID="work-history-reason">{opened.reason}</Sentence>}
                {opened.redacted || Object.keys(opened.note).length > 0 ? <NoteWords note={opened} holder={whoOf(opened)} testID="work-history-note" /> : null}
              </View>
            </GroupCard>
          </SheetScroll>
        </PageSheet>
      )}
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    note: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm},
    noteText: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    arrow: {width: WORK_ITEM_ICON_SIZE, height: WORK_ITEM_ICON_SIZE, tintColor: color.icon},
    sheet: {gap: space.md, paddingHorizontal: SHEET.cardInset, paddingVertical: space.lg},
    reason: {fontSize: font.body, lineHeight: line.body, color: color.text},
  });
