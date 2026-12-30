import {relativeLabel} from '@momo/core/features/inbox/model';
import {myWorkGroupOf, type MyWorkGroup} from '@momo/core/features/projects/work';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {WORK_STATE_KEY} from '@momo/core/features/workItems/workState';
import {idKey, memberFor} from '@momo/core/features/workspace/directory';
import React, {useCallback, useMemo, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, EmptyState, ErrorState, FailureBanner, LoadingState, NoticeBlock, Screen} from '../design/atoms';
import {FeedListRow, FeedSectionHeader, FeedWell, type FeedLeadSpec} from '../design/feedRowParts';
import {PULL_FILL, usePullRefresh} from '../design/refresh';
import {ListRow} from '../design/sheetParts';
import {useStyles} from '../design/theme';
import {COMETTO_WORK, FEED_ROW, font, line, SAFE_GUTTER, SHEET, space, type Palette} from '../design/tokens';
import {TopBandSpacer, useReportHeaderHeight} from '../design/topBandInset';
import {wearsCometto} from '../features/agents/ComettoSpot';
import {useOnline} from '../features/inbox/useOnline';
import {useWorkConfirmations} from '../features/inbox/useWorkConfirmations';
import {ComettoWorkCard} from '../features/workItems/ComettoWorkCard';
import {splitMyWork, useMyWork, useMyWorkOnReturn, useProjectList} from '../features/workItems/useWorkItems';
import {useWorkWords} from '../features/workItems/useWorkWords';
import {useChannels, useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useNow} from '../lib/useNow';
import {useSession} from '../session/useSession';
import {useTabBarClearance} from '../shell/ShellChrome';
import {queryFailureDetail} from './SidebarScreen';

// =============================================================================
// 「내 업무」 (#8202, owner 2026-12-24 확정 시안 B). 응답 필요 · 하고 있음 · 기다림. 비면 묶음째 서지 않는다.
// 하단 줄의 한 탭이다(#8126): 머리는 인박스와 같은 큰 제목이고, 업무 하나와 그 대화는 이 위에 층으로 선다.
//
// 어느 묶음인지와 지금의 말은 코어가 정한다(`groupMyWork` · `nowSays`): 내가 답할 차례인지는 서버의 `now.yourTurn`이다. 채널에서 만든 업무도 섞여 선다.
// 보관한 프로젝트의 업무는 웹 첫 화면처럼 세 묶음과 수에 들지 않고, 맨 아래 접힌 「보관한 프로젝트 N개」를 열어야 선다.
// 시각은 「응답 필요」에만 있다: 내 확인을 언제 부탁받았는지만 서버가 준다.
// =============================================================================

const LEAD: Record<MyWorkGroup, FeedLeadSpec> = {
  needsReply: {kind: 'tile', icon: 'work', tone: 'warn'},
  doing: {kind: 'tile', icon: 'workDoing', tone: 'agent'},
  waiting: {kind: 'tile', icon: 'workWaiting', tone: 'neutral'},
};

export default function WorkItemsScreen({active, onOpenItem}: {
  active: boolean;
  onOpenItem: (number: number) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {workspaceId, member} = useSession();
  const online = useOnline();
  const formatMessage = useFormatMessage();
  const nowMs = useNow();
  const clearance = useTabBarClearance();
  const work = useMyWork({polls: active});
  const projects = useProjectList();
  useMyWorkOnReturn(active);
  const confirmations = useWorkConfirmations();
  const {directory} = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).groups.channels;
  const {nowWords} = useWorkWords(directory, member.id);
  const onHeaderLayout = useReportHeaderHeight(SHEET.headerRow);

  const [storedOpen, setStoredOpen] = useState(false);
  const {groups, archived, archivedProjects} = useMemo(() => splitMyWork(work.data ?? [], projects.data, member.id), [work.data, projects.data, member.id]);
  const projectOf = useMemo(() => new Map((projects.data ?? []).map(p => [idKey(p.id), p])), [projects.data]);
  const channelOf = useMemo(() => new Map(channels.map(c => [idKey(c.id), c.name ?? ''])), [channels]);
  const askedAt = useMemo(() => new Map(confirmations.rows.map(row => [idKey(row.stepId), row.requestedAtMs])), [confirmations.rows]);

  const refetchWork = work.refetch;
  const refetchProjects = projects.refetch;
  const refetchConfirmations = confirmations.refetch;
  const refetch = useCallback(
    () => Promise.all([refetchWork(), refetchProjects(), refetchConfirmations()]),
    [refetchWork, refetchProjects, refetchConfirmations],
  );
  const {refreshControl, scrollProps, notice} = usePullRefresh(refetch, 'work-items-refresh', {active});

  /** 「하고 있음」에서 코메토가 쥔 맨 앞의 업무. 한 화면에 큰 코메토는 하나다(#8097). */
  const comettoItem = groups.find(({key}) => key === 'doing')?.items.find(item => item.now?.holderMemberId && wearsCometto(memberFor(directory, item.now.holderMemberId)));

  const row = (item: WorkItem, group: MyWorkGroup) => {
    const project = item.projectId ? projectOf.get(idKey(item.projectId)) : undefined;
    const channel = item.homeChannelId === null ? undefined : channelOf.get(idKey(item.homeChannelId));
    const source = project?.name ?? (channel ? `#${channel}` : undefined);
    const says = nowWords(item, item.now?.waitsFor, {archived: project?.archived});
    const since = group === 'needsReply' && item.flow?.stepId ? askedAt.get(idKey(item.flow.stepId)) : undefined;
    const time = since === undefined ? undefined : relativeLabel(formatMessage, since, nowMs);
    const accessibilityLabel = [item.title, source, says, time].filter(Boolean).join(', ');
    if (group === 'doing' && item === comettoItem) {
      return <ComettoWorkCard key={item.id} item={item} workspaceId={workspaceId} source={source} says={says} live={active} accessibilityLabel={accessibilityLabel} onPress={() => onOpenItem(item.number)} />;
    }
    return (
      <FeedListRow
        key={item.id}
        lead={LEAD[group]}
        title={item.title}
        source={source}
        time={time}
        preview={<Text lineBreakStrategyIOS="hangul-word" numberOfLines={2} style={styles.says}>{says}</Text>}
        unread={group === 'needsReply'}
        chevron
        onPress={() => onOpenItem(item.number)}
        accessibilityLabel={accessibilityLabel}
        testID={`work-item-row-${item.number}`}
      />
    );
  };

  const retry = () => void refetch();
  const known = work.data !== undefined;
  let body: React.ReactNode;
  if (!known && !online) {
    // 연결이 없으면 읽기가 멈춰 「불러오는 중」에 갇힌다. 받은 것이 없으면 다시 하기를 세운다.
    body = <ErrorState headline={formatMessage('workItems.error.load')} retryLabel={formatMessage('workItems.error.retry')} onRetry={retry} testID="work-items-offline-empty" />;
  } else if (!known && work.isError) {
    body = <ErrorState headline={formatMessage('workItems.error.load')} detail={queryFailureDetail(formatMessage, work.error)} retryLabel={formatMessage('workItems.error.retry')} onRetry={retry} testID="work-items-error" />;
  } else if (!known) {
    body = <LoadingState label={formatMessage('common.state.loading')} testID="work-items-loading" />;
  } else if (groups.length === 0 && archived.length === 0) {
    body = (
      <EmptyState
        headline={formatMessage('workItems.empty.mine')}
        gutter={FEED_ROW.padX}
        refreshControl={refreshControl}
        scrollProps={scrollProps}
        testID="work-items-empty"
      />
    );
  } else {
    body = (
      <ScrollView
        refreshControl={refreshControl}
        {...scrollProps}
        contentContainerStyle={[{paddingBottom: space.lg + clearance}, PULL_FILL]}
        testID="work-items-list">
        {groups.map(({key, items}) => {
          const name = formatMessage(WORK_STATE_KEY[key]);
          return (
            <View key={key} testID={`work-items-group-${key}`}>
              <FeedSectionHeader title={name} count={items.length} headerAccessibilityLabel={`${name} ${items.length}`} testID={`work-items-head-${key}`} />
              {key === 'doing' && comettoItem !== undefined ? <FeedWell style={items.length > 1 && styles.cometto}>{row(comettoItem, key)}</FeedWell> : null}
              {items.every(item => item === comettoItem) ? null : <FeedWell>{items.filter(item => item !== comettoItem).map(item => row(item, key))}</FeedWell>}
            </View>
          );
        })}
        {archived.length === 0 ? null : (
          <View style={styles.stored} testID="work-items-archived">
            <FeedWell>
              <ListRow
                title={formatMessage('workItems.project.archivedCount', {count: archivedProjects})}
                accessory="expand"
                expanded={storedOpen}
                onPress={() => setStoredOpen(!storedOpen)}
                testID="work-items-archived-fold"
              />
              {/* 답할 차례의 표지는 서지 않는다: 아무도 답할 수 없다. */}
              {storedOpen ? archived.map(item => row(item, myWorkGroupOf(item, member.id) === 'doing' ? 'doing' : 'waiting')) : null}
            </FeedWell>
          </View>
        )}
      </ScrollView>
    );
  }

  return (
    <Screen onCanvas>
      <View style={styles.header} onLayout={onHeaderLayout}>
        <Text
          accessibilityRole="header"
          ellipsizeMode="tail"
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={styles.largeTitle}
          testID="work-items-title">
          {formatMessage('mobile.home.myWork')}
        </Text>
      </View>
      <TopBandSpacer />
      {!online && known ? (
        <NoticeBlock headline={formatMessage('workItems.offline.lastList')} testID="work-items-offline" />
      ) : work.isError && known ? (
        <View style={styles.banner}>
          <FailureBanner message={formatMessage('workItems.error.loadPull')} retryLabel={formatMessage('workItems.error.retry')} onRetry={retry} testID="work-items-stale-error" />
        </View>
      ) : notice}
      <View style={styles.body}>{body}</View>
    </Screen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 인박스의 머리와 같은 자리 · 같은 글자다.
    header: {flexDirection: 'row', alignItems: 'center', paddingTop: space.sm, paddingHorizontal: FEED_ROW.padX, minHeight: SHEET.headerRow},
    largeTitle: {flex: 1, minWidth: 0, fontSize: font.display, lineHeight: line.display, fontWeight: '700', letterSpacing: FEED_ROW.largeTitleTracking, color: color.text},
    banner: {paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
    body: {flex: 1},
    cometto: {marginBottom: COMETTO_WORK.cardBelow},
    stored: {paddingTop: space.lg},
    // 지금의 말은 어느 묶음에서나 또렷하다. 흐려지는 것은 읽은 알림의 규칙이다.
    says: {fontSize: font.label, lineHeight: line.label, color: color.text},
  });
