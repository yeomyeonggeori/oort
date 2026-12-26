import type {WorkExecutionLocation} from '@momo/core/features/work/workLocation';
import type {WorkSessionStatus} from '@momo/core/features/work/workSessionModel';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';

const LOCATION_MARK: Readonly<Record<WorkExecutionLocation['key'], string>> = {
  t1: '▣',
  t2: '▤',
  t3: '☁',
  unknown: '?',
};

/** Text + shape: no execution tier relies on colour or an icon alone. */
export function WorkLocationBadge({
  location,
  testID,
}: {
  location: WorkExecutionLocation;
  testID?: string;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const spokenLocation =
    location.key === 'unknown'
      ? formatMessage('work.badge.locationUnknown')
      : formatMessage('work.badge.location', {place: location.label});
  const tone =
    location.key === 't1'
      ? styles.locationT1
      : location.key === 't2'
        ? styles.locationT2
        : location.key === 't3'
          ? styles.locationT3
          : styles.locationUnknown;
  const textTone =
    location.key === 't2'
      ? styles.locationTextT2
      : location.key === 'unknown'
        ? styles.locationTextUnknown
        : styles.locationTextAccent;
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={spokenLocation}
      style={[styles.location, tone]}
      testID={testID}>
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={[styles.locationMark, textTone]}>
        {LOCATION_MARK[location.key]}
      </Text>
      <Text style={[styles.locationText, textTone]}>{location.label}</Text>
    </View>
  );
}

/**
 * 수명주기 칩. 색을 버는 상태는 **지금 무언가가 벌어지고 있는** 상태(실행 중)와
 * **사람을 기다리는** 상태(호스트 연결 끊김)뿐이고, 끝난 세션은 낱말로만 말한다.
 *
 * 종료됨은 `okSurface` 위의 초록이었다(#1491 이전). 웹의 코어 역할표
 * (`SESSION_STATUS_CLASS`)가 같은 자리를 muted 로 내린 것과 같은 이유로 여기서도
 * 내렸다: 「멈췄다」는 이 행에서 가장 정보가 없는 사실인데 가장 눈에 띄는 색을
 * 지고 있었고, 게이트 결과가 이 표면에 서게 되면 벌어서 든 초록과 나란히 놓인다.
 * 폰과 웹이 같은 상태를 다른 색으로 부르면 한 원장에 두 어휘가 생긴다.
 *
 * 호스트 응답 없음(`unavailable`)은 #1503 까지 호스트 연결 끊김과 **한 분기**로
 * 묶여 강조를 들고 있었다(#1500 이탈 2 — 「근거 없이 색을 옮기지 않는다」로 그때는
 * 남겼다). 코어 표는 그 칸을 muted 로 두고, 강조를 드는 상태를 `orphaned` 하나로
 * 못 박는다. 근거는 두 상태가 사람에게 **다른 것**을 요구한다는 데 있다: 고아 세션은
 * 원장이 호스트를 잃었다고 확정한 상태라 지금 사람이 할 일이 있고(다른 호스트로
 * 이어받기 — `workSessionResumeTargets` 가 그 자리에만 후보를 낸다), 응답 없음은
 * 원장이 아직 실행 중이라 부르는 세션에 대해 **레지스트리가 최근 신호를 못 봤다**는
 * 관측일 뿐이라 사람이 누를 것이 없다. 그 자리에 warn 을 주면 「지금 무언가가
 * 벌어지고 있다」는 거짓이 되고, 강조를 주면 할 일이 없는 행이 할 일 있는 행과
 * 같은 색으로 선다. 역할 정본은 웹/코어 표이고, 폰은 그 표를 따른다.
 */
export function WorkStatusBadge({
  status,
  testID,
}: {
  status: WorkSessionStatus;
  testID?: string;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  // 「응답 필요」(주인에게 열린 권한 요청, #5593 수리 M2)는 실행 중(경고 톤)과 갈리게 주목 톤이다.
  const attention = status.key === 'orphaned' || status.key === 'waiting';
  const tone =
    status.key === 'running'
      ? styles.statusRunning
      : attention
        ? styles.statusAttention
        : styles.statusNeutral;
  const textTone =
    status.key === 'running'
      ? styles.statusTextRunning
      : attention
        ? styles.statusTextAttention
        : styles.statusTextNeutral;
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={formatMessage('work.badge.status', {status: status.label})}
      style={[styles.status, tone]}
      testID={testID}>
      <Text style={[styles.statusText, textTone]}>{status.label}</Text>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    location: {
      alignSelf: 'flex-start',
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
    },
    locationT1: {backgroundColor: color.accentSurface},
    locationT2: {backgroundColor: color.agentSurface},
    locationT3: {backgroundColor: color.accentSurface},
    locationUnknown: {backgroundColor: color.warnSurface},
    locationMark: {fontSize: font.label, lineHeight: line.label, fontWeight: '700'},
    locationText: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600'},
    locationTextAccent: {color: color.accentText},
    locationTextT2: {color: color.agent},
    locationTextUnknown: {color: color.warn},
    status: {
      alignSelf: 'flex-start',
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
    },
    statusRunning: {backgroundColor: color.warnSurface},
    statusAttention: {backgroundColor: color.accentSurface},
    statusNeutral: {backgroundColor: color.tagFill},
    statusText: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600'},
    statusTextRunning: {color: color.warn},
    statusTextAttention: {color: color.accentText},
    statusTextNeutral: {color: color.textMuted},
  });
