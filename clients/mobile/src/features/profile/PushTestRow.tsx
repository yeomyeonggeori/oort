import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React from 'react';
import {StyleSheet, View} from 'react-native';

import {OutlineButton, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {PushTestView} from '../../push/usePushTest';

const LINE: Readonly<Record<PushTestView, PlainMessageKey | null>> = {
  idle: null,
  sending: 'settings.pushTest.sending',
  arrived: 'settings.pushTest.arrived',
  missed: 'settings.pushTest.missed',
};

/** 「알림 확인 · 보내 보기」(#4342). 안 왔을 때 무엇을 볼지는 바로 위 「푸시 알림」 줄이 말한다. */
export function PushTestRow({view, onSend}: {view: PushTestView; onSend: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const told = LINE[view];
  return (
    <View style={styles.row} testID="profile-push-test-row">
      <View style={styles.words}>
        <Sentence style={styles.title}>{formatMessage('settings.pushTest.title')}</Sentence>
        {told === null ? null : (
          <Sentence
            accessibilityLiveRegion="polite"
            style={[styles.told, view === 'missed' && styles.missed]}
            testID="profile-push-test-status">
            {formatMessage(told)}
          </Sentence>
        )}
      </View>
      <OutlineButton
        size="small"
        label={formatMessage(view === 'arrived' || view === 'missed' ? 'settings.pushTest.again' : 'settings.pushTest.send')}
        busy={view === 'sending'}
        onPress={onSend}
        testID="profile-push-test-send"
      />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      minHeight: SHEET.rowMinHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: space.sm,
    },
    words: {flex: 1},
    title: {fontSize: font.body, lineHeight: line.body, color: color.text},
    told: {marginTop: space.xs, fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    missed: {color: color.dangerText},
  });
