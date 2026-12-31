import type {RailAgent} from '@momo/core/features/agents/activityRail';
import {recallAgentRun, recallRefused, recallSent, recallTarget, recallView, restsAgent, servesRecall, type RecallAnswer} from '@momo/core/features/agents/recall';
import {canOfferWake, wakeFailureText} from '@momo/core/features/agents/liveness';
import {DoorbellRingLimitedError, listHostedConnections, ringHostedDoorbell} from '@momo/core/features/hostedAgents/api';
import {parseHostedConnections} from '@momo/core/features/hostedAgents/model';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type AgentRunProgress} from '@momo/core/lib/api';
import {useMutation, useQueryClient} from '@tanstack/react-query';
import React, {useRef, useState} from 'react';
import {StyleSheet, View} from 'react-native';
import {useStyles} from '../../design/theme';
import {font, space, type Palette} from '../../design/tokens';
import {OutlineButton, Sentence} from '../../design/atoms';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {nudgeRunProgress, useServerRecalls} from './agentRunProgressStore';
import {useRerenderAt} from './sheetClock';
import {agentLivenessQueryKey, useAgentLiveness} from './useAgentLiveness';

/** 「다시 부르기」(#8092). 새 길을 아는 서버면 진행 답이 말한 대로 서고, 모르는 서버에서만 예전 길(초인종 연결의 관리자)이다. 둘이 함께 서지 않는다. */
export function RecallAssistant({lead, runs, directory}: {lead: RailAgent; runs: readonly AgentRunProgress[]; directory: Directory}) {
  const known = useServerRecalls();
  if (!known && !servesRecall(runs)) return <RingAgain agentId={lead.memberId} directory={directory} />;
  const run = recallTarget(runs, lead);
  return run ? <Recall run={run} /> : null;
}

/** 누가 · 언제 누를 수 있는지는 서버가 정했다(`recallView`). 여기서는 역할도 연결도 보지 않는다. */
function Recall({run}: {run: AgentRunProgress}) {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  // 덮이거나 앱이 뒤에 가면 이 자리가 내려간다. 돌아왔을 때 쉬는 시간과 한 말을 잊지 않게 비서마다 하나 적어 둔다.
  const kept = ['assistant-recall-answer', workspaceId, run.agentMemberId];
  const [answer, setAnswer] = useState(() => client.getQueryData<RecallAnswer>(kept) ?? null);
  const flying = useRef(false);
  const settle = (next: RecallAnswer) => {
    flying.current = false;
    if (restsAgent(next)) client.setQueryData(kept, next);
    setAnswer(next);
    // 그사이 가져갔거나 깨울 길이 없어졌으면 줄이 달라진다. 다음 박자(30초)를 기다리지 않는다.
    nudgeRunProgress(run.channelId);
  };
  const call = useMutation({
    mutationFn: (runId: string) => recallAgentRun(workspaceId, runId),
    onSuccess: (sent, runId) => settle(recallSent(runId, sent, Date.now())),
    onError: (error, runId) => settle(recallRefused(runId, error, Date.now())),
  });
  const {offer, note, redrawAtMs} = recallView(run, answer, Date.now());
  useRerenderAt(redrawAtMs);
  if (!offer && !note) return null;
  return <View style={styles.action}>
    {offer && <OutlineButton size="small" testID="assistant-recall" label={t('timeline.agentRail.recall')} busy={call.isPending}
      onPress={() => {
        if (flying.current) return;
        flying.current = true;
        call.mutate(run.id);
      }} />}
    {note && <Sentence style={[styles.note, note.failed && styles.error]} accessibilityLiveRegion="polite" testID="assistant-recall-note">{t(note.key)}</Sentence>}
  </View>;
}

// 웹 WakeAgentButton과 같은 조건. 연결 주소 대신 보낼 수 있는 연결의 ID만 보관한다.
function RingAgain({agentId, directory}: {agentId: string; directory: Directory}) {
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
