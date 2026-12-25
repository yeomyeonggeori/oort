import React from 'react';
import {Image, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {OutlineButton, PrimaryButton, Sentence, STACK_PILL_SCALE} from '../../design/atoms';
import {SHEET_ICONS} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {BUTTON, font, line, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';

/**
 * 「앱이 꺼진 횟수를 보내요」 (#8174, 확정 시안 crash-notice A · ADR-0238 증보 2). 답하기 전에는 사라지지 않고, 답하기 전에는 아무것도
 * 보내지 않는다. `off` 면 「끄기」를 누른 뒤 잠깐 서는 한 줄이다.
 */
export function AppRunsCard({off, inset, onOff, onOk}: {
  off: boolean;
  /** 목록이 가로 여백을 주지 않으면 카드가 준다. */
  inset: boolean;
  onOff: () => void;
  onOk: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  // 큰 글자에서는 단추가 위아래로 선다. 주 단추가 위다(ADR-0189 증보 9).
  const stack = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  if (off) {
    return (
      <View style={[styles.card, inset && styles.inset, styles.receipt]} testID="home-app-runs-off-done">
        <Image source={SHEET_ICONS.check} style={styles.check} accessible={false} />
        {/* 새 글이다. 같은 자리의 글을 물려받으면 앞 문장이 있던 곳에서 미끄러져 온다. */}
        <Sentence key="done" style={styles.title}>{formatMessage('appRuns.notice.offDone')}</Sentence>
      </View>
    );
  }
  const turnOff = <OutlineButton key="off" size="small" label={formatMessage('appRuns.notice.off')} onPress={onOff} testID="home-app-runs-off" />;
  const ok = <PrimaryButton key="ok" size="small" label={formatMessage('appRuns.notice.ok')} onPress={onOk} testID="home-app-runs-ok" />;
  return (
    <View style={[styles.card, inset && styles.inset]} testID="home-app-runs">
      <Text accessibilityRole="header" lineBreakStrategyIOS="hangul-word" style={[styles.title, styles.head]}>{formatMessage('appRuns.notice.title')}</Text>
      <Sentence style={styles.body}>{formatMessage('appRuns.notice.who')}</Sentence>
      <Sentence style={styles.body}>{formatMessage('appRuns.notice.not')}</Sentence>
      <View style={[styles.act, stack && styles.actStack]}>{stack ? [ok, turnOff] : [turnOff, ok]}</View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {
      marginBottom: space.md,
      paddingVertical: space.md,
      paddingHorizontal: space.lg,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    inset: {marginHorizontal: SAFE_GUTTER},
    title: {flexShrink: 1, fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    head: {marginBottom: space.xs},
    body: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    act: {flexDirection: 'row', justifyContent: 'flex-end', gap: space.sm, paddingTop: space.md},
    actStack: {flexDirection: 'column', alignItems: 'stretch'},
    receipt: {minHeight: BUTTON.smallHeight + 2 * space.md, flexDirection: 'row', alignItems: 'center', gap: space.sm},
    check: {width: 18, height: 18, tintColor: color.ok},
  });
