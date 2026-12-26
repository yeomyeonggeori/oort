import {
  REPORT_NOTE_MAX,
  REPORT_REASONS,
  REPORT_REASON_KEYS,
  REPORT_REFUSAL_KEYS,
  reportNotice,
  type ReportOutcome,
  type ReportRefusal,
  type ReportScene,
  type ReportTargetKind,
} from '@momo/core/features/moderation/report';
import React, {useEffect, useState} from 'react';
import {AccessibilityInfo, Image, Linking, StyleSheet, View} from 'react-native';

import {OutlineButton, PrimaryButton, Sentence} from '../../design/atoms';
import {FeedChip} from '../../design/feedRowParts';
import {CONV_ICONS, SHEET_ICONS} from '../../design/icons';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {useArmed} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {Field} from '../../shell/sheetForm';
import {MOD} from './moderationDesign';
import type {Report} from './useReport';

// 신고 한 장의 속(ADR-0241 D11, 시안 「신고와 차단」 물음 1의 B). 사유 여섯 → 「기타」의 한 줄 → 누가 무엇을 보는지 → 「신고하기」. 보낸 뒤에는
// 같은 자리에서 결과를 말한다.

/** 문장마다 한 줄이다(시안). 나눌 뿐이고 글자는 하나도 버리지 않는다: 이름에 점이 있을 수 있다. */
export const byLine = (text: string): string => (text.match(/.+?(?:。|\.\s+|$)/gs) ?? []).map(part => part.trimEnd()).join('\n');

export function ReportForm({report, scene}: {report: Report; scene: ReportScene}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {nameHidden, refusal, sending} = report;
  const notice = nameHidden === undefined ? null : reportNotice(scene, nameHidden);
  const refused = refusal === null ? null : refusalLine(t, refusal, scene.target);
  // iOS에는 live region이 없다: 거절은 눈으로만 바뀌므로 읽어 준다.
  useEffect(() => {
    if (refused !== null) AccessibilityInfo.announceForAccessibility(refused);
  }, [refused]);
  return (
    <View style={styles.form} testID="report-form">
      <View accessibilityRole="radiogroup" accessibilityLabel={t('moderation.report.reasons')} style={styles.reasons}>
        {REPORT_REASONS.map(reason => (
          <FeedChip
            key={reason}
            accessibilityRole="radio"
            label={t(REPORT_REASON_KEYS[reason])}
            selected={report.reason === reason}
            onPress={() => {
              if (sending) return;
              if (report.reason !== reason) haptics.selection();
              report.pick(reason);
            }}
            testID={`report-reason-${reason}`}
          />
        ))}
      </View>
      {report.noteOpen ? (
        <Field
          autoFocus
          accessibilityLabel={t('moderation.report.note')}
          placeholder={t('moderation.report.note')}
          maxLength={REPORT_NOTE_MAX}
          value={report.note}
          onChangeText={report.setNote}
          editable={!sending}
          returnKeyType="done"
          testID="report-note"
        />
      ) : null}
      {nameHidden === undefined && refusal === 'retry' ? (
        <OutlineButton size="small" label={t('common.action.retry')} onPress={() => report.ask()} testID="report-ask-again" />
      ) : notice !== null || refusal === null ? (
        <Sentence style={styles.notice} testID="report-notice">
          {byLine(notice === null ? t('moderation.report.checking') : t(notice.key, notice.values as never))}
        </Sentence>
      ) : null}
      {refused === null ? null : <Sentence style={[styles.notice, styles.refused]} testID="report-refusal">{byLine(refused)}</Sentence>}
      <PrimaryButton
        label={t('moderation.report.action')}
        busyLabel={t('moderation.report.sending')}
        busy={sending}
        disabled={!report.ready}
        onPress={report.send}
        testID="report-send"
      />
    </View>
  );
}

const refusalLine = (t: ReturnType<typeof useFormatMessage>, refusal: ReportRefusal, target: ReportTargetKind): string =>
  refusal === 'gone' || refusal === 'yours' ? t(REPORT_REFUSAL_KEYS[refusal], {target}) : t(REPORT_REFUSAL_KEYS[refusal]);

/** 보낸 뒤 (D11). 볼 사람이 없었으면 그렇게 말하고 문의처를 준다. */
export function ReportResult({outcome, target}: {outcome: ReportOutcome; target: ReportTargetKind}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {sent} = outcome;
  const title = t(sent ? 'moderation.report.sent' : 'moderation.report.notSent');
  const lines = sent
    ? [outcome.nameHidden && t('moderation.report.nameHidden'), outcome.noteDropped && t('moderation.report.noteDropped')].filter(text => text !== false)
    : [t('moderation.report.nobody', {target})];
  const spoken = [title, ...lines].join('. ');
  // 누른 단추가 결과로 바뀐다. 듣는 사람에게는 바뀐 것을 말해 준다.
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(spoken);
  }, [spoken]);
  return (
    <View style={styles.form} testID="report-result">
      <View accessible accessibilityLabel={spoken} style={styles.result} testID={sent ? 'report-sent' : 'report-not-sent'}>
        <View style={[styles.mark, sent ? styles.markOk : styles.markWarn]}>
          <Image source={sent ? SHEET_ICONS.check : CONV_ICONS.mail} style={[styles.markIcon, sent ? styles.okIcon : styles.warnIcon]} />
        </View>
        <View style={styles.resultText}>
          <Sentence style={styles.resultTitle}>{title}</Sentence>
          {lines.map(text => <Sentence key={text} style={styles.notice}>{byLine(text)}</Sentence>)}
        </View>
      </View>
      {sent ? null : <OperatorContact url={outcome.operatorContactUrl} primary />}
    </View>
  );
}

/** 서버를 둔 사람이 적은 문의처. 열 수 없으면(메일 앱이 없는 폰) 주소를 그대로 보인다. */
export function OperatorContact({url, primary = false, size: buttonSize}: {
  url: string | undefined;
  primary?: boolean;
  /** 목록의 줄에 딸린 것은 작다. */
  size?: 'small';
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const t = useFormatMessage();
  const [stuck, setStuck] = useState(false);
  // 「신고하기」를 두 번 누른 손이 그 자리에 선 이 단추로 앱 밖에 나가지 않게.
  const armed = useArmed();
  if (url === undefined || stuck) {
    return (
      <Sentence selectable style={styles.notice} testID="report-contact-address">
        {url === undefined ? t('moderation.report.noContact') : url.replace(/^mailto:/i, '')}
      </Sentence>
    );
  }
  const Button = primary ? PrimaryButton : OutlineButton;
  const size = MODERATION_ICON_SIZE.external;
  return (
    <Button
      size={buttonSize}
      label={t('moderation.report.contact')}
      icon={<Image source={MODERATION_ICONS.external} style={{width: size, height: size, tintColor: primary ? palette.onPrimary : palette.text}} />}
      onPress={armed(() => void Linking.openURL(url).catch(() => setStuck(true)))}
      testID="report-contact"
    />
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    form: {gap: space.md},
    reasons: {flexDirection: 'row', flexWrap: 'wrap', gap: space.sm},
    notice: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    refused: {color: color.danger},
    result: {flexDirection: 'row', alignItems: 'center', gap: space.md},
    mark: {width: MOD.resultMark, height: MOD.resultMark, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center'},
    markOk: {backgroundColor: color.okSurface},
    markWarn: {backgroundColor: color.warnSurface},
    markIcon: {width: 20, height: 20},
    okIcon: {tintColor: color.ok},
    warnIcon: {tintColor: color.warn},
    resultText: {flex: 1, minWidth: 0},
    resultTitle: {fontSize: font.body, lineHeight: line.heading, fontWeight: '700', color: color.text},
  });
