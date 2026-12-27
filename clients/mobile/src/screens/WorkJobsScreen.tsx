import {haptics} from '../lib/haptics';
import type {SharedWorkSession} from '@momo/core/lib/api';
import {uuidEq} from '@momo/core/lib/api';
import {
  channelLabel,
  isRunItem,
  stateChipLabel,
} from '@momo/core/features/workbench/teamBoard';
import {
  WORK_JOBS_COPY,
  WORK_JOBS_FILTER_KEYS,
  awaitingMeItem,
  inProgressCount,
  inProgressLabel,
  reportedSummary,
  requesterToAgent,
  workJobAnsweredKey,
  workJobResultKind,
  workJobRow,
  workJobSections,
  type WorkFilter,
  type WorkJobRow,
} from '@momo/core/features/workbench/workJobs';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  Image,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  EmptyState,
  ErrorState,
  FailureBanner,
  LoadingState,
  NoticeBlock,
  OutlineButton,
  Screen,
  ScreenHeader,
  SectionLabel,
  TapRow,
} from '../design/atoms';
import {WORK_ITEM_ICON_SIZE, WORK_ITEM_ICONS} from '../design/icons';
import type {ConversationAnchor} from '../nav/state';
import {PULL_FILL, usePullRefresh} from '../design/refresh';
import {useStyles} from '../design/theme';
import {
  font,
  line,
  PRESSED_OPACITY,
  radius,
  SAFE_GUTTER,
  slopTo,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {StatusDot} from '../features/presence/StatusDot';
import {ReportedTag} from '../features/work/jobs/WorkJobParts';
import {
  isMyHostSessionRow,
  useMacSessionFacts,
  type MacOfRow,
} from '../features/work/jobs/useMacSessionFacts';
import {macHostDot} from '@momo/core/features/presence/statusDot';
import {useWorkFilter, useWorkJobsList} from '../features/work/jobs/useWorkJobs';
import {TeamBoardDetailSheet} from '../features/work/teamBoard/TeamBoardDetailSheet';
import {StateChip} from '../features/work/teamBoard/TeamBoardParts';
import {
  useBoardForegroundRefresh,
  useTeamBoardItem,
  useTeamBoardRail,
} from '../features/work/teamBoard/useTeamBoard';
import {useSession} from '../session/useSession';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {queryFailureDetail} from './SidebarScreen';

// =============================================================================
// 폰 「작업」 — 결과 중심 한 열 (ADR-0202 D1·D2·D6, U1 #3842, 웹 `WorkJobsRoute`의 짝).
//
// 줄 하나 = 맡긴 일 하나. 줄이 말하는 것은 결과다: 누가 어느 에이전트에게 맡겼나, 상태, 결과
// (PR·에이전트 보고), 걸린 시간, 채널. 진행(단계)은 줄을 열면 읽기 전용 시트에서만 본다.
// 「내 것 / 팀 전체」는 서버에 묻는 보기다(`who`). 기본은 「내 것」이고 기기에 기억한다.
// 이 화면에는 승인 단추가 없다: 승인 대기 줄은 카드가 있는 채널로 간다(D5).
//
// 내 맥 세션의 줄(#5593, ADR-0188)은 시트가 아니라 **그 세션 화면**을 연다 — 허락·지시·멈추기가 있는 곳이다(세션
// 화면의 문이 설 때만, `onOpenAgentSession`). 그 세션이 권한 요청에 답을 기다리면 맨 위 「응답 필요」 구간에 서고,
// 세션 줄에는 그 맥이 켜져 있는지 점이 선다(`useMacSessionFacts`).
// =============================================================================


const MINUTE_MS = 60_000;
const FOCUS_RETURN_MS = 60;

function useActiveMinuteNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export default function WorkJobsScreen({
  active,
  onOpenConversation,
  onOpenAgentSession,
  onBack,
  initialFilter,
}: {
  /** False while this visited layer is hidden; disables its reads, signals and clock. */
  active: boolean;
  onOpenConversation: (channelId: string, title: string, anchor?: ConversationAnchor) => void;
  /** 내가 시킨 에이전트 세션의 기존 화면(허락 서명 컨트롤이 있는 곳)으로 이동한다. */
  onOpenAgentSession?: (sessionId: string) => void;
  onBack?: () => void;
  /** 캡처 하네스가 고르는 처음 필터. 앱은 기기 기억 → 「내 것」을 쓴다. */
  initialFilter?: WorkFilter;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {workspaceId, member} = useSession();
  const online = useOnline();
  const formatMessage = useFormatMessage();
  const nowMs = useActiveMinuteNow(active);
  const [filter, setFilter] = useWorkFilter(initialFilter);
  const [openId, setOpenId] = useState<string | null>(null);
  const [goneNotice, setGoneNotice] = useState(false);
  const lastOpenedRef = useRef<string | null>(null);
  const rowRefs = useRef(new Map<string, React.ElementRef<typeof Pressable>>());

  const list = useWorkJobsList(workspaceId, filter, active);
  useTeamBoardRail(workspaceId, list.items, active);
  useBoardForegroundRefresh(workspaceId, active);

  const rows = useMemo<WorkJobRow[]>(
    () => list.items.map(item => workJobRow(item, nowMs, formatMessage)),
    [list.items, nowMs, formatMessage],
  );
  const facts = useMacSessionFacts(workspaceId, member.id, list.items, active);
  // 「응답 필요」: 내 맥 세션의 권한 요청, 그리고 내 대기 승인이 걸린 run(#5593 수리 M1 — 인박스 알약과 같은 원장).
  const sections = useMemo(
    () =>
      workJobSections(
        rows,
        row => facts.permissionWaiting(row.id) || facts.approvalWaiting(row.id),
      ),
    [rows, facts],
  );
  const running = inProgressCount(rows);

  const fromList =
    openId === null
      ? null
      : (list.items.find(item => uuidEq(item.sessionId, openId)) ?? null);
  const single = useTeamBoardItem(
    workspaceId,
    openId,
    fromList === null || !isRunItem(fromList),
  );
  const openItem: SharedWorkSession | null = single.data ?? fromList;
  const sheetGone = openId !== null && single.gone && fromList === null;

  useEffect(() => {
    if (!sheetGone) return;
    setGoneNotice(true);
    setOpenId(null);
  }, [sheetGone]);
  useEffect(() => {
    if (openId !== null) setGoneNotice(false);
  }, [openId]);

  const refetchList = list.refetch;
  // 이 화면에는 이미 지속 실패 배너(`staleFailure`)와 오프라인 고지가 있다: 같은 일을 두 번 말하지 않게, 당김의 실패
  // 안내(`notice`)는 그 둘이 없을 때의 **대체**로만 선다(아래 고지 자리). 필터를 바꾸면(`resetKey`) 다른 목록의 일이다.
  const {refreshControl, scrollProps, notice} = usePullRefresh(
    useCallback(() => refetchList(), [refetchList]),
    'work-jobs-refresh',
    {active, resetKey: filter},
  );

  const hasData = list.data !== undefined;
  const initialOffline = !online && !hasData;
  const initialFailure = list.isError && !hasData;
  const staleFailure = list.isError && hasData;

  const closeSheet = useCallback(() => setOpenId(null), []);
  useEffect(() => {
    if (!active || openId !== null || lastOpenedRef.current === null) return;
    const timer = setTimeout(() => {
      const key = lastOpenedRef.current?.toLowerCase();
      lastOpenedRef.current = null;
      if (key === undefined) return;
      const node = findNodeHandle(rowRefs.current.get(key) ?? null);
      if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
    }, FOCUS_RETURN_MS);
    return () => clearTimeout(timer);
  }, [active, openId]);

  return (
    <Screen>
      <ScreenHeader
        title={WORK_JOBS_COPY.title}
        subtitle={hasData ? inProgressLabel(running, list.hasNextPage) : undefined}
        onBack={onBack}
        backLabel="작업 닫기"
        titleTestID="work-title"
      />
      <FilterBar filter={filter} onChange={setFilter} />

      {!online && hasData ? (
        <NoticeBlock
          headline="오프라인이에요."
          detail="마지막으로 본 목록을 보여 드려요. 연결되면 당겨서 새로고침하세요."
          testID="work-jobs-offline-cached"
        />
      ) : staleFailure ? (
        <View style={styles.bannerWrap}>
          <FailureBanner
            message={WORK_JOBS_COPY.staleError}
            onRetry={() => void list.refetch()}
            testID="work-jobs-stale-error"
          />
        </View>
      ) : (
        notice
      )}
      {goneNotice ? (
        <NoticeBlock
          headline="이 작업은 더 이상 보이지 않아요"
          detail="공유가 꺼졌거나 이 채널의 멤버가 아니에요."
          testID="work-jobs-gone"
        />
      ) : null}

      {initialOffline ? (
        <ErrorState
          headline="오프라인이에요."
          detail={WORK_JOBS_COPY.offlineEmpty}
          onRetry={() => void list.refetch()}
          testID="work-jobs-offline-empty"
        />
      ) : list.isPending && !hasData ? (
        <LoadingState label="작업을 불러와요." testID="work-jobs-loading" />
      ) : initialFailure ? (
        <ErrorState
          headline={WORK_JOBS_COPY.errorTitle}
          detail={queryFailureDetail(formatMessage, list.error) ?? WORK_JOBS_COPY.errorBody}
          onRetry={() => void list.refetch()}
          testID="work-jobs-error"
        />
      ) : sections.length === 0 ? (
        <EmptyState
          headline={filter === 'mine' ? WORK_JOBS_COPY.emptyMineTitle : WORK_JOBS_COPY.emptyTeamTitle}
          detail={filter === 'mine' ? WORK_JOBS_COPY.emptyMineBody : WORK_JOBS_COPY.emptyTeamBody}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="work-jobs-empty"
        />
      ) : (
        <SectionList
          sections={sections.map(section => ({...section, data: section.rows}))}
          keyExtractor={row => row.id.toLowerCase()}
          stickySectionHeadersEnabled={false}
          initialNumToRender={24}
          renderSectionHeader={({section}) => (
            <SectionLabel label={`${section.label} ${section.rows.length}`} />
          )}
          renderItem={({item: row}) => (
            <JobRow
              row={row}
              mac={facts.macOf(row.id)}
              permissionWaiting={!row.finished && facts.permissionWaiting(row.id)}
              rowRef={node => {
                const key = row.id.toLowerCase();
                if (node === null) rowRefs.current.delete(key);
                else rowRefs.current.set(key, node);
              }}
              onPress={() => {
                lastOpenedRef.current = row.id;
                // 내 맥 세션은 그 세션 화면으로(#5593). 돌아오면 초점은 위의 효과가 이 줄로 되돌린다(`active`가 다시 참).
                if (onOpenAgentSession !== undefined && isMyHostSessionRow(row.item, member.id)) {
                  onOpenAgentSession(row.id);
                  return;
                }
                setOpenId(row.id);
              }}
              onOpenAnswer={messageId => {
                lastOpenedRef.current = row.id;
                onOpenConversation(row.channelId, row.channel, {messageId, origin: 'answer'});
              }}
            />
          )}
          ListFooterComponent={
            list.hasNextPage ? (
              <View style={styles.more}>
                <OutlineButton
                  label={WORK_JOBS_COPY.loadMore}
                  busy={list.isFetchingNextPage}
                  busyLabel={WORK_JOBS_COPY.loadingMore}
                  onPress={() => void list.fetchNextPage()}
                  testID="work-jobs-more"
                />
              </View>
            ) : null
          }
          contentContainerStyle={styles.listContent}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="work-jobs-list"
        />
      )}

      {openId !== null && openItem !== null ? (
        <TeamBoardDetailSheet
          item={openItem}
          nowMs={nowMs}
          onClose={closeSheet}
          onOpenChannel={channelId => {
            closeSheet();
            onOpenConversation(channelId, channelLabel(openItem));
          }}
          onOpenAgentSession={
            onOpenAgentSession !== undefined && uuidEq(openItem.owner.memberId, member.id)
              ? sessionId => {
                  closeSheet();
                  onOpenAgentSession(sessionId);
                }
              : undefined
          }
        />
      ) : null}
    </Screen>
  );
}

function FilterBar({
  filter,
  onChange,
}: {
  filter: WorkFilter;
  onChange: (filter: WorkFilter) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={formatMessage(WORK_JOBS_FILTER_KEYS.group)}
      style={styles.filters}>
      {(['mine', 'team'] as const).map(value => {
        const label = formatMessage(WORK_JOBS_FILTER_KEYS[value]);
        const selected = value === filter;
        return (
          <Pressable
            key={value}
            accessibilityRole="tab"
            accessibilityState={{selected}}
            accessibilityLabel={label}
            onPress={() => { if (!selected) haptics.event('filterChanged'); onChange(value); }}
            style={({pressed}) => [
              styles.filter,
              selected && styles.filterSelected,
              pressed && styles.pressed,
            ]}
            testID={`work-jobs-filter-${value}`}>
            <Text style={[styles.filterLabel, selected && styles.filterLabelSelected]}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function JobRow({
  row,
  mac,
  permissionWaiting,
  rowRef,
  onPress,
  onOpenAnswer,
}: {
  row: WorkJobRow;
  /** 그 세션의 맥(#5593). 모르면 null — 점을 그리지 않는다. */
  mac: MacOfRow | null;
  /** 내 맥 세션이 권한 요청에 답을 기다린다(#5593). 칩도 「응답 필요」다(수리 M2). */
  permissionWaiting: boolean;
  rowRef: React.Ref<React.ElementRef<typeof Pressable>>;
  onPress: () => void;
  /** 결과 칸의 답을 누르면 대화의 그 글로 간다(#8126, 웹 「답 보기」와 같은 길). */
  onOpenAnswer: (messageId: string) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const answerId = workJobResultKind(row, false) === 'answered' ? row.answerMessageId : null;
  const reported = reportedSummary(row.reported);
  const who = requesterToAgent(row);
  const result =
    reported ??
    row.pr?.number ??
    (answerId !== null
      ? formatMessage(workJobAnsweredKey(row))
      : row.finished
        ? WORK_JOBS_COPY.noResultReported
        : WORK_JOBS_COPY.noResultYet);
  const macName = mac !== null && mac.name !== '' ? mac.name : null;
  const meta = [row.durationText, row.channel].filter(
    (part): part is string => part !== null && part !== '',
  );
  // 칩은 서버가 본 보드 상태다. 주인에게 열린 권한 요청이 있으면 「응답 필요」(수리 M2, 세션 머리와 같은 코어 낱말).
  const chipItem = permissionWaiting ? awaitingMeItem(row.item) : row.item;
  // 점은 낭독에서 빠진다(`StatusDot`): 줄 라벨이 맥의 상태를 말로 한다(「도현 맥북 연결됨」).
  const macDot = mac === null ? null : macHostDot(mac.online);
  // 맥 줄(수리 L1·M5): 맥 이름은 자기 줄에 서서 긴 이름이 채널·걸린 시간을 밀어내지 않는다. 꺼진 맥은 「꺼짐」을 글로도 말한다 —
  // 속 빈 고리는 같은 줄 「○ 대기」 칩의 고리와 모양이 같아서 모양만으로는 「대기 중인 맥」으로 읽힐 수 있다.
  const macText =
    macDot === null
      ? null
      : [macName, mac?.online === true ? null : macDot.label]
          .filter((part): part is string => part !== null)
          .join(' · ');
  const macSpoken =
    macDot === null
      ? null
      : [macName, macDot.label]
          .filter((part): part is string => part !== null)
          .join(' ');
  return (
    <TapRow
      rowRef={rowRef}
      onPress={onPress}
      accessibilityLabel={[
        row.title,
        stateChipLabel(chipItem),
        permissionWaiting ? WORK_JOBS_COPY.permissionHint : null,
        who,
        reported !== null ? `${WORK_JOBS_COPY.reportedTag}, ${reported}` : result,
        macSpoken,
        row.durationText,
        row.channel,
        row.awaitingApproval ? WORK_JOBS_COPY.approvalHint : null,
      ]
        .filter((part): part is string => part !== null && part !== '')
        .join(', ')}
      accessibilityActions={
        answerId === null ? undefined : [{name: 'openAnswer', label: formatMessage('activity.workJobs.openAnswer')}]
      }
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'openAnswer' && answerId !== null) onOpenAnswer(answerId);
      }}
      testID={`work-job-row-${row.id}`}>
      <View style={styles.rowBody}>
        <Text style={styles.rowTitle} numberOfLines={2}>
          {row.title}
        </Text>
        <Text
          style={[styles.rowWho, row.agentIsMember && styles.rowWhoAgent]}
          numberOfLines={1}
          testID={`work-job-who-${row.id}`}>
          {who}
        </Text>
        {/* 상태 칩 줄은 서버가 본 사실만. 에이전트가 스스로 알린 말은 꼬리표와 한 덩어리로
            아래 줄에 선다(design-review H-1, 웹 결과 칸과 같은 묶음). */}
        <View style={styles.chipLine}>
          <StateChip item={chipItem} testID={`work-job-state-${row.id}`} />
        </View>
        {answerId === null ? (
          <View style={styles.resultLine}>
            {reported !== null ? <ReportedTag testID={`work-job-reported-tag-${row.id}`} /> : null}
            <Text
              style={[styles.rowResult, reported === null && row.pr === null && styles.rowResultMuted]}
              numberOfLines={2}
              testID={`work-job-result-${row.id}`}>
              {result}
            </Text>
          </View>
        ) : (
          <Pressable
            accessible={false}
            hitSlop={slopTo(line.label)}
            onPress={() => onOpenAnswer(answerId)}
            style={({pressed}) => [styles.answer, pressed && styles.answerPressed]}
            testID={`work-job-answer-${row.id}`}>
            <Text style={styles.rowResult} numberOfLines={2} testID={`work-job-result-${row.id}`}>
              {result}
            </Text>
            <Image source={WORK_ITEM_ICONS.arrow} style={styles.answerArrow} />
          </Pressable>
        )}
        {row.awaitingApproval ? (
          <Text style={styles.rowApproval} testID={`work-job-approval-${row.id}`}>
            {WORK_JOBS_COPY.approvalHint}
          </Text>
        ) : null}
        {permissionWaiting ? (
          <Text style={styles.rowApproval}>{WORK_JOBS_COPY.permissionHint}</Text>
        ) : null}
        {macDot !== null ? (
          <View style={styles.metaLine}>
            <StatusDot tone={macDot.tone} />
            <Text style={styles.rowMeta} numberOfLines={1}>
              {macText}
            </Text>
          </View>
        ) : null}
        <Text style={styles.rowMeta} numberOfLines={1}>
          {meta.join(' · ')}
        </Text>
      </View>
      <Text accessibilityElementsHidden style={styles.chevron}>
        ›
      </Text>
    </TapRow>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    filters: {
      flexDirection: 'row',
      gap: space.sm,
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: color.border,
    },
    filter: {
      minHeight: TOUCH_TARGET,
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: color.textFaint,
      backgroundColor: color.surface,
    },
    filterSelected: {borderColor: color.accent, backgroundColor: color.accentSurface},
    filterLabel: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    filterLabelSelected: {color: color.accentText, fontWeight: '700'},
    listContent: {paddingBottom: space.lg, ...PULL_FILL},
    more: {marginHorizontal: SAFE_GUTTER, marginTop: space.md},
    bannerWrap: {paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
    rowBody: {flex: 1, gap: space.xs, paddingVertical: space.xs},
    rowTitle: {fontSize: font.body, lineHeight: line.body, color: color.text, fontWeight: '600'},
    rowWho: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    rowWhoAgent: {color: color.agent},
    chipLine: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm},
    resultLine: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm},
    rowResult: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, color: color.text},
    rowResultMuted: {color: color.textMuted},
    answer: {flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: space.xs},
    answerPressed: {opacity: PRESSED_OPACITY},
    answerArrow: {width: WORK_ITEM_ICON_SIZE, height: WORK_ITEM_ICON_SIZE, tintColor: color.textMuted},
    rowApproval: {fontSize: font.meta, lineHeight: line.meta, color: color.text, fontWeight: '600'},
    metaLine: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    rowMeta: {flexShrink: 1, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    chevron: {
      fontSize: font.heading,
      lineHeight: line.body,
      color: color.textFaint,
      alignSelf: 'center',
    },
    pressed: {backgroundColor: color.surfacePressed},
  });
