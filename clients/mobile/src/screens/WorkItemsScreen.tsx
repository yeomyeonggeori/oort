import {groupByActivity, type ActivityCalendar} from '@momo/core/features/workItems/activityView';
import {groupByStatus, WORK_ITEM_STATUS_KEY, type WorkItem} from '@momo/core/features/workItems/model';
import {workJobRow, type WorkJobRow} from '@momo/core/features/workbench/workJobs';
import {idKey} from '@momo/core/features/workspace/directory';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ScrollView, StyleSheet, View, type RefreshControlProps} from 'react-native';

import {
  EmptyState,
  ErrorState,
  FailureBanner,
  LoadingState,
  NoticeBlock,
  OutlineButton,
  Screen,
  ScreenHeader,
} from '../design/atoms';
import {CONV_ICONS} from '../design/icons';
import {PULL_FILL, usePullRefresh, type PullScrollProps} from '../design/refresh';
import {useStyles} from '../design/theme';
import {DISABLED_OPACITY, radius, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {useWorkJobsList} from '../features/work/jobs/useWorkJobs';
import {
  activityRowOf,
  deviceCalendar,
  filterActive,
  NO_FILTER,
  workItemListParams,
  type ActivityRow,
  type WorkItemsTab,
} from '../features/workItems/model';
import {NewWorkItemSheet} from '../features/workItems/NewWorkItemSheet';
import {useActivityViewPref, useWorkItemsGroup} from '../features/workItems/useWorkItems';
import {WorkItemFilterSheet} from '../features/workItems/WorkItemFilterSheet';
import {WorkItemsActivity} from '../features/workItems/WorkItemsActivity';
import {DOCK_CLEARANCE, RoundIconButton, WorkItemsDock} from '../features/workItems/WorkItemsDock';
import {GroupHeader, WorkItemRow, WorkItemsTabs} from '../features/workItems/WorkItemParts';
import {useChannels, useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useSession} from '../session/useSession';
import {queryFailureDetail} from './SidebarScreen';

// =============================================================================
// 폰 「업무」 — 하나의 원장(#7268, ADR-0222 D2 · 증보 H1 · H5 · H6 · H8 · H9, 시안 업무 화면 W13 · W13b · W15).
//
// 두 탭 칩(내 작업 · 팀 작업) 아래에 예정 · 진행 중 · 완료(완료는 접힘) 세 묶음, 아래에 떠 있는 단추 줄(검색 · 거르기 ·
// 눈). 눈을 켜면 같은 업무를 활동 순서로 읽고, 지금 「작업」 화면의 몫(업무에 붙지 않은 에이전트 작업)은 그 맨 아래
// 「업무 없는 작업」으로 온다. 보기 · 거르기는 서버가 하고(#7266), 완료 묶음은 따로 읽어 수는 서버 `counts`를 쓴다.
// 원장 표시(`WORK_ITEMS_LEDGER_ENABLED`)는 셸이 읽는다 — 이 화면은 표시를 모른다.
// =============================================================================

const MINUTE_MS = 60_000;

function useMinuteNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export default function WorkItemsScreen({
  active,
  onBack,
  onOpenConversation,
  onSearch,
  initialActivity,
}: {
  active: boolean;
  onBack?: () => void;
  onOpenConversation: (channelId: string, title: string) => void;
  onSearch: () => void;
  /** 캡처 하네스가 고르는 처음 눈 상태. 앱은 기기 기억을 쓴다. */
  initialActivity?: boolean;
}): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const online = useOnline();
  const formatMessage = useFormatMessage();
  const nowMs = useMinuteNow(active);
  const [tab, setTab] = useState<WorkItemsTab>('mine');
  const [activityOn, setActivityOn] = useActivityViewPref(initialActivity);
  const [filter, setFilter] = useState(NO_FILTER);
  const [sheet, setSheet] = useState<'new' | 'filter' | null>(null);
  const openQuery = useMemo(() => workItemListParams(tab, 'open', filter), [tab, filter]);
  const doneQuery = useMemo(() => workItemListParams(tab, 'done', filter), [tab, filter]);
  const open = useWorkItemsGroup(workspaceId, openQuery, active);
  const done = useWorkItemsGroup(workspaceId, doneQuery, active);
  const {directory} = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).groups.channels;
  const jobs = useWorkJobsList(workspaceId, tab, active && activityOn);
  const runs = useMemo(() => jobs.items.map(item => workJobRow(item, nowMs, formatMessage)), [jobs.items, nowMs, formatMessage]);

  const assigneeOf = useCallback(
    (memberId: string | null) => {
      if (memberId === null) return null;
      const name = directory.byId.get(idKey(memberId))?.displayName ?? null;
      if (name === null) return null;
      return idKey(memberId) === idKey(member.id) ? formatMessage('workItems.person.me', {name}) : name;
    },
    [directory, member.id, formatMessage],
  );
  const shown = useMemo(() => [...open.items, ...done.items], [open.items, done.items]);
  const filterChannels = useMemo(() => channels.map(c => ({id: c.id, name: c.name ?? ''})), [channels]);
  const calendar = useMemo(() => deviceCalendar(nowMs), [nowMs]);
  const activityRows = useMemo(() => shown.map(activityRowOf), [shown]);
  const hasData = open.data !== undefined;

  const refetchOpen = open.refetch;
  const refetchDone = done.refetch;
  const refetch = useCallback(() => Promise.all([refetchOpen(), refetchDone()]), [refetchOpen, refetchDone]);
  const {refreshControl, scrollProps, notice} = usePullRefresh(
    useCallback(() => refetch(), [refetch]),
    'work-items-refresh',
    {active, resetKey: tab},
  );

  return (
    <>
      <WorkItemsView
        tab={tab}
        onTab={setTab}
        items={shown}
        doneCount={open.doneCount ?? done.doneCount}
        activityRows={activityRows}
        runs={runs}
        calendar={calendar}
        nowMs={nowMs}
        activityOn={activityOn}
        onToggleActivity={() => setActivityOn(!activityOn)}
        // 「새 소식」의 뜻은 결정 문서 · 시안에 아직 없다 — 정해질 때까지 점을 세우지 않는다(단추 줄은 그릴 준비가 돼 있다).
        news={false}
        filterOn={filterActive(filter)}
        onFilter={() => setSheet('filter')}
        onSearch={onSearch}
        onNew={() => setSheet('new')}
        onBack={onBack}
        online={online}
        hasData={hasData}
        pending={open.isPending}
        failed={open.isError || done.isError}
        failureDetail={queryFailureDetail(formatMessage, open.error ?? done.error)}
        onRetry={() => void refetch()}
        assigneeOf={assigneeOf}
        onOpenRun={run => onOpenConversation(run.channelId, run.channel)}
        refreshControl={refreshControl}
        scrollProps={scrollProps}
        notice={notice}
      />
      {sheet === 'new' ? <NewWorkItemSheet onClose={() => setSheet(null)} /> : null}
      {sheet === 'filter' ? (
        <WorkItemFilterSheet filter={filter} channels={filterChannels} onChange={setFilter} onClose={() => setSheet(null)} />
      ) : null}
    </>
  );
}

export interface WorkItemsViewProps {
  tab: WorkItemsTab;
  onTab: (tab: WorkItemsTab) => void;
  items: readonly WorkItem[];
  /** 완료 묶음의 수 — 서버 `counts.done`. 없으면(남의 담당으로 거른 보기) 받은 줄 수. */
  doneCount?: number | null;
  activityRows: readonly ActivityRow[];
  runs: readonly WorkJobRow[];
  calendar: ActivityCalendar;
  nowMs: number;
  activityOn: boolean;
  onToggleActivity: () => void;
  news: boolean;
  filterOn: boolean;
  onFilter: () => void;
  onSearch: () => void;
  /** 새 업무 시트를 연다. 없으면 머리 + · 빈 화면 단추가 서지 않는다. */
  onNew?: () => void;
  onBack?: () => void;
  online: boolean;
  hasData: boolean;
  pending: boolean;
  failed: boolean;
  failureDetail?: string;
  onRetry: () => void;
  assigneeOf: (memberId: string | null) => string | null;
  onOpenRun: (run: WorkJobRow) => void;
  refreshControl?: React.ReactElement<RefreshControlProps>;
  scrollProps?: PullScrollProps;
  notice?: React.ReactNode;
}

/** 그리기만 한다 — 값은 위 화면(또는 시험)이 넘긴다. */
export function WorkItemsView(view: WorkItemsViewProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [doneOpen, setDoneOpen] = useState(false);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const {tab, items, online, hasData, activityOn} = view;
  const team = tab === 'team';
  const still = !online;
  // 눈 켬에서 그릴 구간도 업무 없는 작업도 없으면 백지 대신 빈 문장을 세운다(관련 작업이 아직 없다).
  const activityEmpty =
    activityOn &&
    view.runs.length === 0 &&
    groupByActivity(view.activityRows, view.calendar).every(group => group.rows.length === 0);

  let body: React.ReactNode;
  if (!hasData && !online) {
    body = <ErrorState headline={formatMessage('workItems.error.load')} onRetry={view.onRetry} testID="work-items-offline-empty" />;
  } else if (!hasData && view.failed) {
    body = <ErrorState headline={formatMessage('workItems.error.load')} detail={view.failureDetail} onRetry={view.onRetry} testID="work-items-error" />;
  } else if (!hasData) {
    body = <LoadingState label={formatMessage('common.state.loading')} testID="work-items-loading" />;
  } else if (!activityOn && items.length === 0 && !(view.doneCount ?? 0)) {
    body = (
      <View style={styles.empty}>
        <EmptyState
          headline={formatMessage(EMPTY_KEY[tab])}
          refreshControl={view.refreshControl}
          scrollProps={view.scrollProps}
          testID="work-items-empty"
        />
        {view.onNew ? (
          <OutlineButton label={formatMessage('workItems.list.new')} onPress={view.onNew} testID="work-items-empty-new" />
        ) : null}
      </View>
    );
  } else if (activityEmpty) {
    body = (
      <EmptyState
        headline={formatMessage('workItems.section.relatedRunsEmpty')}
        refreshControl={view.refreshControl}
        scrollProps={view.scrollProps}
        testID="work-items-activity-empty"
      />
    );
  } else {
    body = (
      <ScrollView
        refreshControl={view.refreshControl}
        {...view.scrollProps}
        contentContainerStyle={[styles.list, PULL_FILL]}
        testID="work-items-list">
        <View style={[styles.groups, still && styles.dim]} testID={still ? 'work-items-dimmed' : undefined}>
          {activityOn ? (
            <WorkItemsActivity
              rows={view.activityRows}
              runs={view.runs}
              calendar={view.calendar}
              nowMs={view.nowMs}
              team={team}
              assigneeOf={view.assigneeOf}
              still={still}
              onOpenRun={view.onOpenRun}
            />
          ) : (
            groupByStatus(items)
              .map(group => ({...group, count: group.group === 'done' ? (view.doneCount ?? group.items.length) : group.items.length}))
              .filter(group => group.count > 0)
              .map(group => {
                const expanded = group.group === 'done' ? doneOpen : !closed[group.group];
                const toggle = () =>
                  group.group === 'done' ? setDoneOpen(!doneOpen) : setClosed(prev => ({...prev, [group.group]: expanded}));
                return (
                  <View key={group.group} style={styles.group}>
                    <GroupHeader
                      label={formatMessage(WORK_ITEM_STATUS_KEY[group.group] as PlainMessageKey)}
                      count={group.count}
                      expanded={expanded}
                      onToggle={toggle}
                      testID={`work-items-head-${group.group}`}
                    />
                    {expanded ? (
                      <View style={styles.card}>
                        {group.items.map((item, index) => (
                          <View key={item.id} style={index > 0 && styles.divider}>
                            <WorkItemRow item={item} team={team} assignee={view.assigneeOf(item.assigneeMemberId)} still={still} />
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                );
              })
          )}
        </View>
      </ScrollView>
    );
  }

  return (
    <Screen>
      <ScreenHeader
        title={formatMessage('workItems.nav.title')}
        onBack={view.onBack}
        backLabel={formatMessage('workItems.icon.close')}
        titleTestID="work-items-title"
        right={
          view.onNew === undefined ? undefined : (
            <RoundIconButton
              icon={CONV_ICONS.plus}
              iconSize={20}
              label={formatMessage('workItems.list.new')}
              onPress={view.onNew}
              testID="work-items-new"
            />
          )
        }
      />
      <WorkItemsTabs tab={tab} onTab={view.onTab} />
      {!online && hasData ? (
        <NoticeBlock headline={formatMessage('workItems.offline.lastList')} testID="work-items-offline" />
      ) : view.failed && hasData ? (
        <View style={styles.banner}>
          <FailureBanner
            message={formatMessage('workItems.error.loadPull')}
            retryLabel={formatMessage('workItems.error.retry')}
            onRetry={view.onRetry}
            testID="work-items-stale-error"
          />
        </View>
      ) : (
        view.notice ?? null
      )}
      <View style={styles.body}>{body}</View>
      <WorkItemsDock
        activityOn={activityOn}
        news={view.news}
        filterOn={view.filterOn}
        onSearch={view.onSearch}
        onFilter={view.onFilter}
        onToggleActivity={view.onToggleActivity}
      />
    </Screen>
  );
}

const EMPTY_KEY = {mine: 'workItems.empty.mine', team: 'workItems.empty.team'} as const satisfies Record<WorkItemsTab, PlainMessageKey>;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    banner: {paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
    body: {flex: 1},
    empty: {alignItems: 'center', gap: space.md},
    list: {paddingHorizontal: space.md, paddingBottom: DOCK_CLEARANCE + space.xl},
    groups: {gap: space.sm},
    dim: {opacity: DISABLED_OPACITY},
    group: {gap: space.xs},
    card: {borderRadius: radius.card, backgroundColor: color.surface, boxShadow: color.elevationRest, overflow: 'hidden'},
    divider: {borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border},
  });
