import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {fetchMyBlocks, myBlocksKey, type MemberBlock} from '@momo/core/features/moderation/blocks';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect} from 'react';
import {AccessibilityInfo, ScrollView, StyleSheet, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {LoadingState, OutlineButton, Screen, Sentence} from '../../design/atoms';
import {PageHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLayerClose} from '../../nav/EdgeSwipeBack';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {LoadFailureBox} from '../connection/LoadFailureBox';
import {useReadFailureOf} from '../connection/readFailure';
import {Avatar} from '../conversation/Avatar';
import {useHidden} from './hiddenContext';
import {MOD} from './moderationDesign';
import {useBlock} from './useBlock';

// 설정 › 차단한 사람 (ADR-0241 D6 · D11). 새로 차단한 사람이 위다. 「차단 풀기」는 한 번 더 묻지 않는다.

/** 차단이 있는 서버에서만 선다. 옛 서버면 차단하는 메뉴도, 이 줄도 없다. */
export function BlockedPeopleSettingRow({onPress}: {onPress: () => void}): React.JSX.Element | null {
  const t = useFormatMessage();
  if (!useHidden().canBlock) return null;
  return <ListRow title={t('settings.navD.sectionBlocked')} accessory="chevron" onPress={onPress} testID="settings-blocked-row" />;
}

export function BlockedPeoplePage({workspaceId, memberId, directory, onBack}: {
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
  const query = useGuardedCachedQuery({queryKey: myBlocksKey(workspaceId, memberId), queryFn: () => fetchMyBlocks(workspaceId), keepPrevious: true});
  return (
    <View onAccessibilityEscape={goBack} style={styles.root} testID="settings-blocked-page">
      <Screen>
        <PageHeader
          back={{label: t('mobile.locale.backToSettings'), onPress: goBack, testID: 'settings-back'}}
          testID="settings-sub-header"
          title={t('settings.navD.sectionBlocked')}
          titleTestID="settings-sub-title"
        />
        <ScrollView contentContainerStyle={[styles.content, {paddingBottom: Math.max(insets.bottom, space.lg) + space.lg}]}>
          {query.data === undefined ? (
            query.isError ? (
              <LoadFailureBox titleKey={CONNECTION_KEYS.loadBlocksTitle} failure={failureOf(query.error)} onRetry={() => void query.refetch()} testID="blocked-failed" />
            ) : (
              <LoadingState label={t('moderation.report.checking')} testID="blocked-loading" />
            )
          ) : (
            <GroupCard>
              {(query.data ?? []).length === 0 ? (
                <ListRow title={t('moderation.block.empty')} testID="blocked-empty" />
              ) : (
                (query.data ?? []).map(block => <BlockedRow key={block.memberId} block={block} directory={directory} />)
              )}
            </GroupCard>
          )}
        </ScrollView>
      </Screen>
    </View>
  );
}

function BlockedRow({block: {memberId}, directory}: {block: MemberBlock; directory: Directory}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {unblock, busy, error} = useBlock(memberId);
  const member = memberFor(directory, memberId);
  const name = member?.displayName ?? t('moderation.block.left');
  const undo = t('moderation.block.undo');
  useEffect(() => {
    if (error !== null) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);
  return (
    <View testID="blocked-person">
      <View style={styles.row}>
        <Avatar directory={directory} memberId={memberId} size={MOD.face} />
        <View style={styles.who}>
          <Sentence style={styles.name}>{name}</Sentence>
          {member === null ? null : <Sentence style={styles.handle}>{`@${member.handle}`}</Sentence>}
        </View>
        <OutlineButton
          size="small"
          label={undo}
          busyLabel={t('moderation.block.undoBusy')}
          busy={busy}
          accessibilityLabel={`${name}, ${undo}`}
          onPress={() => unblock()}
          testID="blocked-undo"
        />
      </View>
      {error === null ? null : <Sentence accessibilityRole="alert" style={styles.error} testID="blocked-error">{error}</Sentence>}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    content: {paddingTop: space.md, paddingHorizontal: SAFE_GUTTER, gap: space.lg},
    row: {flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: SHEET.cardInset, paddingVertical: space.md},
    who: {flex: 1, minWidth: 0},
    name: {fontSize: font.body, lineHeight: line.heading, color: color.text},
    handle: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    error: {paddingHorizontal: SHEET.cardInset, paddingBottom: space.md, fontSize: font.label, lineHeight: line.label, color: color.danger},
  });
