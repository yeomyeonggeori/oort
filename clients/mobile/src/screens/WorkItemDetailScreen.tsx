import {REQUEST_MARKER_KEY, requestMarker} from '@momo/core/features/workItems/cards';
import {WORK_ITEM_STATUS_KEY, type WorkItem, type WorkItemEvent} from '@momo/core/features/workItems/model';
import {idKey} from '@momo/core/features/workspace/directory';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useMemo, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';

import {EmptyState, ErrorState, LoadingState, NoticeBlock, Screen, Sentence} from '../design/atoms';
import {PageHeader} from '../design/SheetChrome';
import {GroupCard, GroupLabel, ListRow} from '../design/sheetParts';
import {useStyles} from '../design/theme';
import {font, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {
  activityEntries,
  DETAIL_FIELD_LABEL,
  DETAIL_FIELD_ORDER,
  EMPTY_DETAIL_EXTRAS,
  EVENT_KIND_KEY,
  eventTagKey,
  fieldMode,
  isWorkItemNotFound,
  viewerRole,
  workItemRights,
  type DetailFieldKey,
  type WorkItemDetailExtras,
  type WorkItemRights,
} from '../features/workItemDetail/detailModel';
import {useWorkItem, useWorkItemEvents} from '../features/workItemDetail/useWorkItemDetail';
import {WorkItemDetailCards} from '../features/workItemDetail/WorkItemCards';
import {WorkItemAssigneeSheet, WorkItemStatusSheet} from '../features/workItemDetail/WorkItemSheets';
import {useChannels, useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useSession} from '../session/useSession';

// =============================================================================
// 폰 업무 상세(#7267, ADR-0222 D2 · D3 · D4 · 증보 H3 · H4, 시안 업무 화면 W14 · W15).
//
// 위에는 제목 · 설명 · 칸(상태 · 담당 · 함께 · 기한 · 요청 · 채널 — 「진행」 칸은 없다), 아래로 밀면 활동(중간 과정 접힘).
// 담당 없는 업무의 허락 카드와 계획 초안 카드는 맨 위에 서되 서버 길이 서기 전까지 `WORK_ITEM_CARDS_ENABLED`로 가린다.
// 볼 수 없는 번호와 없는 번호는 같은 「찾을 수 없어요」 한 줄이다. 화살표가 선 칸만 누르면 시트가 열린다.
// =============================================================================

type Sheet = 'status' | 'assignee' | null;

export default function WorkItemDetailScreen({
  number,
  active,
  onBack,
  extras = EMPTY_DETAIL_EXTRAS,
}: {
  number: number;
  active: boolean;
  onBack: () => void;
  /** 서버가 아직 싣지 않는 칸(설명 · 기한 · 카드). 시험 · 캡처가 넘긴다. */
  extras?: WorkItemDetailExtras;
}): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const online = useOnline();
  const formatMessage = useFormatMessage();
  const item = useWorkItem(workspaceId, number, active);
  const events = useWorkItemEvents(workspaceId, number, active && item.data != null);
  const {directory} = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).groups.channels;
  const [sheet, setSheet] = useState<Sheet>(null);
  const styles = useStyles(buildStyles);

  const nameOf = (memberId: string | null): string | null => {
    if (memberId === null) return null;
    const name = directory.byId.get(idKey(memberId))?.displayName ?? null;
    if (name === null) return null;
    return idKey(memberId) === idKey(member.id) ? formatMessage('workItems.person.me', {name}) : name;
  };

  let body: React.ReactNode;
  const data = item.data;
  if (data === null || (data === undefined && isWorkItemNotFound(item.error))) {
    // 모르는 상태의 업무(코어가 null)와 404는 같은 한 줄 — 있다는 사실도 흘리지 않는다.
    body = <EmptyState headline={formatMessage('workItems.detail.notFound')} testID="work-item-not-found" />;
  } else if (data === undefined && !online) {
    // 연결이 없으면 쿼리가 멈춰 「받는 중」에 갇힌다 — 받은 것이 없으면 먼저 실패 칸(다시 시도)을 세운다.
    body = <ErrorState headline={formatMessage('workItems.error.load')} onRetry={() => void item.refetch()} testID="work-item-offline-empty" />;
  } else if (item.isPending && data === undefined) {
    body = <LoadingState label={formatMessage('common.state.loading')} testID="work-item-loading" />;
  } else if (data === undefined) {
    body = (
      <ErrorState
        headline={formatMessage('workItems.error.load')}
        onRetry={() => void item.refetch()}
        testID="work-item-error"
      />
    );
  } else {
    const values = fieldValues(data, extras, homeChannelName(channels, data), nameOf, directory, formatMessage);
    body = (
      <WorkItemDetailBody
        item={data}
        extras={extras}
        values={values}
        online={online}
        events={events.data?.events ?? []}
        rights={workItemRights(data, member.id, viewerRole(directory.members, member.id))}
        onOpen={key => setSheet(key === 'status' || key === 'assignee' ? key : null)}
        nameOf={id => nameOf(id) ?? ''}
      />
    );
  }

  return (
    <Screen>
      <PageHeader
        title={formatMessage('workItems.detail.crumbLabel', {number: String(number)})}
        titleTestID="work-item-title"
        back={{label: formatMessage('workItems.icon.close'), onPress: onBack, testID: 'work-item-back'}}
      />
      {!online && data ? <NoticeBlock headline={formatMessage('workItems.offline.writeBlocked')} testID="work-item-offline" /> : null}
      <View style={styles.fill}>{body}</View>
      {sheet === 'status' && data ? (
        <WorkItemStatusSheet
          item={data}
          rights={workItemRights(data, member.id, viewerRole(directory.members, member.id))}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {sheet === 'assignee' && data ? (
        <WorkItemAssigneeSheet item={data} roster={directory.members} channelName={homeChannelName(channels, data)} onClose={() => setSheet(null)} />
      ) : null}
    </Screen>
  );
}

function homeChannelName(channels: readonly {id: string; name?: string | null}[], item: WorkItem): string {
  const home = item.homeChannelId;
  return home === null ? '' : channels.find(c => idKey(c.id) === idKey(home))?.name ?? '';
}

type Format = ReturnType<typeof useFormatMessage>;

function fieldValues(
  item: WorkItem,
  extras: WorkItemDetailExtras,
  channelName: string,
  nameOf: (id: string | null) => string | null,
  directory: ReturnType<typeof useDirectory>['directory'],
  formatMessage: Format,
): Record<DetailFieldKey, string> {
  const people = item.participants.map(p => nameOf(p.memberId)).filter((n): n is string => n !== null);
  const requester = directory.byId.get(idKey(item.requestedByMemberId));
  const marker = requestMarker({
    startedFrom: extras.startedFrom ?? item.startedFrom ?? null,
    createdVia: item.createdVia,
    requesterIsAgent: requester?.kind === 'agent',
    onBehalfOfMemberId: item.onBehalfOfMemberId,
  });
  return {
    status: formatMessage(WORK_ITEM_STATUS_KEY[item.status] as PlainMessageKey),
    assignee: nameOf(item.assigneeMemberId) ?? formatMessage('workItems.field.assigneeNone'),
    participants:
      people.length === 0
        ? formatMessage('workItems.field.participantsNone')
        : people.length === 1
          ? people[0]
          : formatMessage('workItems.field.participantsMore', {name: people[0], count: people.length - 1}),
    due: extras.dueMs === null ? formatMessage('workItems.field.dueNone') : new Date(extras.dueMs).toLocaleDateString(),
    request:
      marker.kind === 'onBehalf'
        ? formatMessage('workItems.request.onBehalf', {name: nameOf(marker.memberId) ?? ''})
        : formatMessage(REQUEST_MARKER_KEY[marker.kind] as PlainMessageKey),
    channel: channelName,
  };
}

/** 그리기만 한다 — 값은 위 화면(또는 시험)이 넘긴다. */
export function WorkItemDetailBody({
  item,
  extras,
  values,
  online,
  events,
  onOpen,
  nameOf,
  rights,
}: {
  item: WorkItem;
  /** 이 사람이 고를 수 있는 쓰기 — 없는 줄은 흐리고 눌리지 않는다. */
  rights: WorkItemRights;
  nameOf: (memberId: string) => string;
  extras: WorkItemDetailExtras;
  values: Record<DetailFieldKey, string>;
  online: boolean;
  events: readonly WorkItemEvent[];
  onOpen: (key: DetailFieldKey) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const entries = useMemo(() => activityEntries(events, open), [events, open]);
  return (
    <ScrollView contentContainerStyle={styles.content} testID="work-item-detail">
      <WorkItemDetailCards item={item} extras={extras} nameOf={nameOf} />
      <Text accessibilityRole="header" style={styles.title} testID="work-item-heading">
        {item.title}
      </Text>
      {extras.description ? <Sentence style={styles.description}>{extras.description}</Sentence> : null}
      <GroupCard testID="work-item-fields">
        {DETAIL_FIELD_ORDER.map(key => {
          // 채널 없는 업무(#8084)는 채널 줄을 세우지 않는다. 이름을 아직 모르는 채널은 줄이 그대로 선다.
          if (key === 'channel' && item.homeChannelId === null) return null;
          const mode = fieldMode(key, item, online, rights);
          return (
            <ListRow
              key={key}
              title={formatMessage(DETAIL_FIELD_LABEL[key])}
              value={values[key]}
              accessory={mode === 'open' ? 'chevron' : 'none'}
              // 권한이 없는 칸도 눌리는 줄의 모양(흐림 · 잠김 낭독)으로 세운다 — 눌림은 `disabled`가 막는다.
              onPress={mode === 'plain' ? undefined : () => onOpen(key)}
              disabled={mode === 'locked'}
              testID={`work-item-field-${key}`}
            />
          );
        })}
      </GroupCard>
      <GroupLabel>{formatMessage('workItems.section.activity')}</GroupLabel>
      {entries.length === 0 ? null : (
        <GroupCard testID="work-item-activity">
          {entries.map(entry => {
            if (entry.kind === 'fold') {
              return (
                <ListRow
                  key={`fold-${entry.at}`}
                  title={formatMessage('workItems.log.expandIntermediate', {count: entry.count})}
                  accessory="expand"
                  expanded={false}
                  onPress={() => setOpen(prev => new Set(prev).add(entry.at))}
                  testID={`work-item-fold-${entry.at}`}
                />
              );
            }
            const tag = eventTagKey(entry.event);
            return (
              <ListRow
                key={`event-${entry.index}`}
                // 에이전트 글은 믿지 않는 일반 글로 그린다(D3) — 링크 · 명령으로 바꾸지 않는다.
                title={entry.event.body ?? formatMessage(EVENT_KIND_KEY[entry.event.kind])}
                // 꼬리표는 오른쪽 흐린 값 — 낭독 이름에도 함께 든다(`ListRow` 의 기본 이름).
                value={tag === null ? undefined : formatMessage(tag)}
                testID={`work-item-event-${entry.index}`}
              />
            );
          })}
        </GroupCard>
      )}
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    content: {paddingHorizontal: SAFE_GUTTER, paddingBottom: space.xl, gap: space.md},
    title: {fontSize: font.title, fontWeight: '700', color: color.text},
    description: {fontSize: font.body, color: color.textMuted},
    fill: {flex: 1},
  });
