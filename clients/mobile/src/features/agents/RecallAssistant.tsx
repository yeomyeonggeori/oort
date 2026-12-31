import {canOfferWake, wakeFailureText} from '@momo/core/features/agents/liveness';
import {DoorbellRingLimitedError, listHostedConnections, ringHostedDoorbell} from '@momo/core/features/hostedAgents/api';
import {parseHostedConnections} from '@momo/core/features/hostedAgents/model';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import {useMutation, useQueryClient} from '@tanstack/react-query';
import React, {useState} from 'react';
import {StyleSheet, View} from 'react-native';
import {useStyles} from '../../design/theme';
import {font, space, type Palette} from '../../design/tokens';
import {OutlineButton, Sentence} from '../../design/atoms';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {useRerenderAt} from './sheetClock';
import {agentLivenessQueryKey, useAgentLiveness} from './useAgentLiveness';

// 웹 WakeAgentButton과 같은 조건. 연결 주소 대신 보낼 수 있는 연결의 ID만 보관한다.
export function RecallAssistant({agentId, directory}: {agentId: string; directory: Directory}) {
  const {workspaceId, member} = useSession();
  const role = memberFor(directory, member.id)?.role;
  const {liveness} = useAgentLiveness(agentId);
  const wake = liveness?.wake;
  const offer = (role === 'admin' || role === 'owner') && !!liveness && canOfferWake(liveness.state)
    && !wake?.stopped && wake?.by !== 'look';
  const signal = wake?.by === 'signal';
  const connection = useGuardedCachedQuery({
    queryKey: ['assistant-recall', workspaceId, member.id, agentId, signal],
    enabled: offer,
    retry: false,
    queryFn: async () => parseHostedConnections(await listHostedConnections(workspaceId))
      .find(row => row.status === 'active' && uuidEq(row.agentMemberId, agentId) && (signal || !!row.doorbellUrl))?.id ?? null,
  });
  return offer && connection.data && !connection.isError ?
    <Ring key={connection.data} workspaceId={workspaceId} connectionId={connection.data} agentId={agentId} /> : null;
}

function Ring({workspaceId, connectionId, agentId}: {workspaceId: string; connectionId: string; agentId: string}) {
  const client = useQueryClient();
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const cacheKey = ['assistant-recall-until', workspaceId, connectionId];
  const [until, setUntil] = useState(() => client.getQueryData<number>(cacheKey) ?? 0);
  const wait = (deadline: number) => {
    client.setQueryData(cacheKey, deadline);
    setUntil(deadline);
  };
  const cooling = until > Date.now();
  useRerenderAt(cooling ? until : null);
  const ring = useMutation({
    mutationFn: () => ringHostedDoorbell(workspaceId, connectionId),
    onSuccess: result => {
      wait(Date.now() + result.nextAllowedAtMs - result.requestedAtMs);
      void client.invalidateQueries({queryKey: agentLivenessQueryKey(workspaceId, agentId)});
    },
    onError: error => {
      if (error instanceof DoorbellRingLimitedError) wait(Date.now() + error.retryAfterSeconds * 1000);
    },
  });
  const note = cooling ? t(ring.isSuccess ? 'timeline.agentRail.sent' : 'timeline.agentRail.retry')
    : ring.error && !(ring.error instanceof DoorbellRingLimitedError) ? wakeFailureText(ring.error, t) : null;
  return <View style={styles.action}>
    {!cooling && <OutlineButton size="small" testID="assistant-recall" label={t('timeline.agentRail.recall')}
      busy={ring.isPending} onPress={() => ring.mutate()} />}
    {note && <Sentence style={[styles.note, ring.isError && styles.error]} accessibilityLiveRegion="polite">{note}</Sentence>}
  </View>;
}

const buildStyles = (color: Palette) => StyleSheet.create({
  action: {maxWidth: '55%', gap: space.xs, alignItems: 'flex-start'},
  note: {fontSize: font.label, color: color.textMuted},
  error: {color: color.danger},
});
