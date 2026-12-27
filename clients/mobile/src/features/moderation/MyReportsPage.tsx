import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {agoWords} from '@momo/core/features/moderation/desk';
import {fetchMyReports, myReportsKey} from '@momo/core/features/moderation/mine';
import {myReports, myReportStateKey, type MyReport} from '@momo/core/features/moderation/myReports';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React from 'react';
import {ScrollView, StyleSheet, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {LoadingState, Screen} from '../../design/atoms';
import {PageHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {SAFE_GUTTER, SHEET, space} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {useNow} from '../../lib/useNow';
import {useLayerClose} from '../../nav/EdgeSwipeBack';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {LoadFailureBox} from '../connection/LoadFailureBox';
import {useReadFailureOf} from '../connection/readFailure';
import {useHidden} from './hiddenContext';
import {OperatorContact} from './ReportForm';

// 설정 › 내가 한 신고 (ADR-0241 D5 · D11). 무엇을 · 언제 신고했고 지금 어떤지만 말한다. 무엇을 했는지는 서버가 알려 주지 않고, 신고한 글의 말도 여기서
// 다시 보이지 않는다. 볼 사람이 없었거나 하루가 지나도 안 끝난 것에는 서버를 둔 사람의 문의처가 함께 선다.

/** 신고를 받는 서버에서만 선다. 옛 서버면 신고하는 메뉴도, 이 줄도 없다. */
export function MyReportsSettingRow({onPress}: {onPress: () => void}): React.JSX.Element | null {
  const t = useFormatMessage();
  if (!useHidden().canReport) return null;
  return <ListRow title={t('settings.navD.sectionMyReports')} accessory="chevron" onPress={onPress} testID="settings-my-reports-row" />;
}

export function MyReportsPage({workspaceId, memberId, directory, onBack}: {
  workspaceId: string;
  memberId: string;
  directory: Directory;
  onBack: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const t = useFormatMessage();
  const goBack = useLayerClose() ?? onBack;
  const failureOf = useReadFailureOf();
  const query = useGuardedCachedQuery({
    queryKey: myReportsKey(workspaceId, memberId),
    queryFn: () => fetchMyReports(workspaceId),
    select: answer => (answer === null ? [] : myReports(answer)),
    keepPrevious: true,
  });
  return (
    <View onAccessibilityEscape={goBack} style={styles.root} testID="settings-my-reports-page">
      <Screen>
        <PageHeader
          back={{label: t('mobile.locale.backToSettings'), onPress: goBack, testID: 'settings-back'}}
          testID="settings-sub-header"
          title={t('settings.navD.sectionMyReports')}
          titleTestID="settings-sub-title"
        />
        <ScrollView contentContainerStyle={[styles.content, {paddingBottom: Math.max(insets.bottom, space.lg) + space.lg}]}>
          {query.data === undefined ? (
            query.isError ? (
              <LoadFailureBox titleKey={CONNECTION_KEYS.loadReportsTitle} failure={failureOf(query.error)} onRetry={() => void query.refetch()} testID="my-reports-failed" />
            ) : (
              <LoadingState label={t('moderation.report.checking')} testID="my-reports-loading" />
            )
          ) : (
            <GroupCard>
              {query.data.length === 0 ? (
                <ListRow title={t('moderation.mine.empty')} testID="my-reports-empty" />
              ) : (
                query.data.map(report => <ReportRow key={`${report.kind}:${report.targetId}:${report.reportedAtMs}`} report={report} directory={directory} />)
              )}
            </GroupCard>
          )}
        </ScrollView>
      </Screen>
    </View>
  );
}

function ReportRow({report, directory}: {report: MyReport; directory: Directory}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const t = locale.formatMessage;
  const now = useNow();
  const {kind, targetId, operatorContactUrl} = report;
  const what =
    kind === 'member'
      ? (memberFor(directory, targetId)?.displayName ?? t('workItems.person.unknown'))
      : t(kind === 'expression' ? 'moderation.desk.expression' : 'moderation.mine.message');
  const when = t('moderation.mine.when', {when: agoWords(locale, report.reportedAtMs, now)});
  const state = t(myReportStateKey(report.state));
  return (
    <View>
      <ListRow title={what} detail={when} value={state} accessibilityLabel={[what, when, state].join(', ')} testID="my-report" />
      {operatorContactUrl === undefined ? null : <View style={styles.contact}><OperatorContact size="small" url={operatorContactUrl} /></View>}
    </View>
  );
}

const buildStyles = () =>
  StyleSheet.create({
    root: {flex: 1},
    content: {paddingTop: space.md, paddingHorizontal: SAFE_GUTTER, gap: space.lg},
    contact: {alignItems: 'flex-start', paddingHorizontal: SHEET.cardInset, paddingBottom: space.md},
  });
