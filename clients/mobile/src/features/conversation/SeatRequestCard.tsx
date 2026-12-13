import {
  hostedSeatCardModel,
  type HostedSeatCardNames,
  type HostedSeatRequestCard,
} from '@momo/core/features/hostedAgents/seatRequestCard';
import {
  GONE_AGENT_LABEL_KEY,
  memberFor,
  missingMemberLabelKey,
  type Directory,
} from '@momo/core/features/workspace/directory';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {SAFE_GUTTER, font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useOwnHostedSeatRequests} from '../hostedAgents/queries';

// 채널의 「추가 요청」 카드 (시안 E-5a4 · 2판 T-10p, ADR-0162 증보 13 PX2 · ADR-0229 R97). 결정 단추는 없다.
// 판정 · 보는 사람별 모형은 코어가 들고, 이 부품은 그리기와 명부의 이름(없으면 대체 이름)만 맡는다.
// 요청한 사람 = 머리 · 상태 · 값 줄 셋 · 꼬리, 그 밖의 사람 = 값 줄만(내 요청 목록을 읽지 않는다).
// 사전에 낱말이 없는 칸(기다리는 중 밖의 상태 · 그 밖의 사람의 머리 · 꼬리 · 에이전트 이름표)은 숨긴다.
// 상태는 내 요청 목록을 읽은 뒤에만 말한다 — 못 읽었으면 상태 칸 없이 값 줄만.

export function SeatRequestCard({
  card,
  directory,
  viewerMemberId,
}: {
  card: HostedSeatRequestCard;
  directory: Directory;
  viewerMemberId: string | undefined;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const agent = memberFor(directory, card.agentMemberId);
  const requester = memberFor(directory, card.requestedByMemberId);
  const viewer = memberFor(directory, viewerMemberId);
  const names: HostedSeatCardNames = {
    agentName:
      agent?.displayName ??
      formatMessage(directory.members.length > 0 ? GONE_AGENT_LABEL_KEY : missingMemberLabelKey(directory)),
    agentHandle: agent?.handle ?? '',
    requesterName: requester?.displayName ?? formatMessage(missingMemberLabelKey(directory)),
  };
  // 누가 요청한 사람인지는 코어 모형이 가른다 — 그 답이 「요청한 사람」일 때만 내 요청 목록을 읽는다.
  const asRequester =
    hostedSeatCardModel({card, viewerMemberId, ownRequests: undefined, names}).viewer === 'requester';
  const ownRequests = useOwnHostedSeatRequests(
    asRequester && viewer && viewerMemberId ? {workspaceId: viewer.workspaceId, id: viewerMemberId} : undefined,
    asRequester ? card.connectionId : undefined,
  );
  const model = hostedSeatCardModel({card, viewerMemberId, ownRequests, names});
  const mine = model.viewer === 'requester' ? model : null;
  const headline = mine ? formatMessage(mine.headline.key, mine.headline.values as never) : null;
  const status =
    mine && ownRequests !== undefined && mine.statusKey !== null ? formatMessage(mine.statusKey) : null;
  const tail = mine ? formatMessage(mine.tailKey) : null;
  const agentValue = !agent
    ? names.agentName
    : mine
      ? formatMessage('hostedAgents.entry.phoneAgent', {agent: names.agentName, handle: names.agentHandle})
      : `${names.agentName} @${names.agentHandle}`;
  const {rows} = model;
  const values: {label: string | null; value: string; testID: string}[] = [
    ...(mine
      ? []
      : [{label: formatMessage(rows.requester.labelKey), value: rows.requester.name, testID: 'seat-request-requester'}]),
    {label: null, value: agentValue, testID: 'seat-request-agent'},
    {label: formatMessage('hostedAgents.entry.scope'), value: formatMessage('hostedAgents.entry.scopeDetail'), testID: 'seat-request-scope'},
    {
      label: formatMessage(rows.callers.labelKey),
      value: formatMessage(rows.callers.value.key, rows.callers.value.values as never),
      testID: 'seat-request-callers',
    },
  ];
  const guests = rows.guestsKey !== null ? formatMessage(rows.guestsKey) : null;
  return (
    <View
      style={styles.card}
      accessible
      accessibilityRole="summary"
      accessibilityLabel={[headline, status, ...values.map(row => (row.label ? `${row.label}: ${row.value}` : row.value)), guests, tail]
        .filter(Boolean)
        .join('. ')}
      testID="seat-request-card">
      {headline !== null ? (
        <View style={styles.head}>
          <Sentence style={styles.headline} testID="seat-request-headline">{headline}</Sentence>
          {status !== null ? <Sentence style={styles.meta} testID="seat-request-status">{status}</Sentence> : null}
        </View>
      ) : null}
      <View style={styles.values}>
        {values.map(row => (
          <View key={row.testID} style={styles.value} testID={row.testID}>
            {row.label !== null ? <Text style={styles.meta}>{row.label}</Text> : null}
            <Sentence style={styles.sentence}>{row.value}</Sentence>
          </View>
        ))}
      </View>
      {guests !== null ? <Sentence style={styles.meta} testID="seat-request-guests">{guests}</Sentence> : null}
      {tail !== null ? <Sentence style={styles.meta} testID="seat-request-tail">{tail}</Sentence> : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {
      gap: space.sm,
      marginHorizontal: SAFE_GUTTER,
      marginVertical: space.sm,
      padding: space.md,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
    },
    head: {gap: space.xs},
    headline: {fontSize: font.label, lineHeight: line.label, color: color.text, fontWeight: '600'},
    sentence: {fontSize: font.label, lineHeight: line.label, color: color.text},
    meta: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    values: {gap: space.xs},
    value: {backgroundColor: color.surfaceMuted, borderRadius: radius.badge, padding: space.sm, gap: space.xs},
  });
