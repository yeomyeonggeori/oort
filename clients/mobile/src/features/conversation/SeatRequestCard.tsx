import {
  hostedSeatCardModel,
  SEAT_STATUS_KEY,
  type HostedSeatCardNames,
  type HostedSeatRequestCard,
} from '@momo/core/features/hostedAgents/seatRequestCard';
import {
  GONE_AGENT_LABEL_KEY,
  memberFor,
  missingMemberLabelKey,
  type Directory,
} from '@momo/core/features/workspace/directory';
import React, {useContext, useEffect, useRef} from 'react';
import {QueryClientContext} from '@tanstack/react-query';
import {hostedSeatRequestsQueryKey} from '@momo/core/features/hostedAgents/api';
import {SessionContext} from '../../session/useSession';
import {workspaceKeys} from '../workspace/queries';
import {StyleSheet, Text, View} from 'react-native';
import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {SAFE_GUTTER, font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useOwnHostedSeatRequests} from '../hostedAgents/queries';

// 채널의 「추가 요청」 카드 (시안 E-5a4 · 2판 T-10p, ADR-0162 증보 13 PX2 · ADR-0229 R97). 결정 단추는 없다.
// 판정 · 보는 사람별 모형은 코어가 들고, 이 부품은 그리기와 명부의 이름(없으면 대체 이름)만 맡는다.
// 결정된 카드는 서버가 고친 상태를 쓴다. 대기 중에는 요청한 사람만 자기 목록을 읽는다.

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
  const client = useContext(QueryClientContext);
  const workspaceId = useContext(SessionContext)?.workspaceId ?? viewer?.workspaceId ?? requester?.workspaceId;
  const askedFor = useRef('');
  useEffect(() => {
    const id = `${workspaceId}:${viewerMemberId}:${card.agentMemberId}`;
    if (agent || !client || !workspaceId || askedFor.current === id) return;
    askedFor.current = id;
    void client.refetchQueries({queryKey: workspaceKeys.roster(workspaceId), type: 'active'}, {cancelRefetch: false});
  }, [agent, card.agentMemberId, client, viewerMemberId, workspaceId]);
  const names: HostedSeatCardNames = {
    agentName: agent?.status === 'deleted' ? formatMessage(GONE_AGENT_LABEL_KEY)
      : agent?.displayName || formatMessage('hostedAgents.entry.agentLabel'),
    agentHandle: agent?.handle ?? '',
    requesterName: requester?.displayName ?? formatMessage(missingMemberLabelKey(directory)),
  };
  // 누가 요청한 사람인지는 코어 모형이 가른다 — 그 답이 「요청한 사람」일 때만 내 요청 목록을 읽는다.
  const asRequester =
    hostedSeatCardModel({card, viewerMemberId, ownRequests: undefined, names}).viewer === 'requester';
  const ownRequests = useOwnHostedSeatRequests(
    asRequester && workspaceId && viewerMemberId ? {workspaceId, id: viewerMemberId} : undefined,
    asRequester ? card.connectionId : undefined,
  );
  const model = hostedSeatCardModel({card, viewerMemberId, ownRequests, names});
  const mine = model.viewer === 'requester' ? model : null;
  const headline = mine ? formatMessage(mine.headline.key, mine.headline.values as never) : null;
  const state = card.settled ?? (mine && ownRequests !== undefined ? mine.status : null);
  const status = state && formatMessage(SEAT_STATUS_KEY[state]);
  const tail = mine && (!state || state === 'pending') ? formatMessage(mine.tailKey) : null;
  useEffect(() => {
    if (asRequester && card.settled && client && viewerMemberId && workspaceId) {
      void client.invalidateQueries({queryKey: hostedSeatRequestsQueryKey(workspaceId, viewerMemberId, card.connectionId)});
    }
  }, [asRequester, card.settled, card.connectionId, client, viewerMemberId, workspaceId]);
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
    {label: formatMessage('hostedAgents.entry.scope'), value: formatMessage('hostedAgents.seat.granted'), testID: 'seat-request-scope'},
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
      {headline !== null || status !== null ? (
        <View style={styles.head}>
          {headline !== null && <Sentence style={styles.headline} testID="seat-request-headline">{headline}</Sentence>}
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
