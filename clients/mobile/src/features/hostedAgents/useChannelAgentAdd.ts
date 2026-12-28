import {channelAgents} from '@momo/core/features/agents/channelAgents';
import {canViewTeamQuickAdd, resolvePersonalAgentCardState, resolveQuickAddRestrictedState} from '@momo/core/features/hostedAgents/quickAdd';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Channel, type RosterMember} from '@momo/core/lib/api';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {AgentPickSay} from '../agents/AgentPickList';
import type {AgentAddDoor, AgentAddOutcome} from '../conversation/AgentAddDrop';
import {useOnline} from '../inbox/useOnline';
import {useMobileChannelAgentQuickAdd} from './useChannelAgentQuickAdd';
import {useChannelSeats} from './useChannelSeats';

/**
 * 채널의 이름 옆 ＋에서 에이전트를 더하는 일 (#8126). 누가 서는지는 코어(`channelAgents`)가, 관문과 문장은 멤버 추가 시트의 것이다(`useChannelSeats` ·
 * `useMobileChannelAgentQuickAdd`): 넣는 길도 읽는 범위의 한 줄도 추가 요청도 새로 만들지 않는다. 목록이 펴져 있는 동안에만 서서, 채널을 여는 것만으로는
 * 아무것도 읽지 않는다.
 *
 * 관리자가 아니면 팀 에이전트의 줄이 없고 한 줄로 말한다(시안 I2-Q3 가). 바로 넣을 수 없는 채널(게스트 · 기밀)에는 바깥 에이전트의 줄 대신 그 까닭이 선다.
 */
export function useChannelAgentAdd({workspaceId, channel, directory, selfMemberId, onSeated}: {
  workspaceId: string;
  channel: Channel;
  directory: Directory;
  selfMemberId: string;
  onSeated: () => void;
}): AgentAddDoor {
  const t = useFormatMessage();
  const offline = !useOnline();
  const channelId = channel.id;
  const channelName = channel.name ?? '';
  const viewerRole = memberFor(directory, selfMemberId)?.role;
  const isAdmin = canViewTeamQuickAdd(viewerRole);
  const seats = useChannelSeats({workspaceId, channelId, channelName, isAdmin, directory});
  const quick = useMobileChannelAgentQuickAdd({workspaceId, channelId, viewerId: selfMemberId, viewerRole, directory, offline, query: ''});

  const rowOf = (agent: RosterMember) => quick.personalRows.find(row => uuidEq(row.agent.id, agent.id));
  const viewOf = (agent: RosterMember) => {
    const row = rowOf(agent);
    return row === undefined ? null : resolvePersonalAgentCardState(row, quick.personalStates.get(agent.id));
  };
  const waiting = new Set(quick.personalRows.filter(row => viewOf(row.agent)?.isWaiting).map(row => row.agent.id));
  const {picks: all, adminOnly} = channelAgents(channel, directory, selfMemberId, {waiting, adding: seats.pendingIds});

  // 바깥 에이전트는 이어져 있는지와 이 채널에 바로 넣을 수 있는지를 읽은 뒤에 눌린다. 읽는 동안에는 줄이 자리를 지킨다.
  const reading = quick.loading || seats.loading;
  const restricted = resolveQuickAddRestrictedState(quick.teamData, channelName);
  const shut = quick.teamFailed || quick.teamUnsupported || restricted !== null;
  const reachable = seats.outside([], '');
  const picks = all.filter(({way, member}) => way !== 'outside' || reading || (!shut && reachable.some(one => uuidEq(one.id, member.id))));
  const wayOf = (agent: RosterMember) => picks.find(({member}) => uuidEq(member.id, agent.id))?.way ?? null;

  const say = (agent: RosterMember): AgentPickSay => {
    const way = wayOf(agent);
    const named = {name: agent.displayName, handle: agent.handle};
    if (way === null) {
      // 방금 넣었는데 아직 허락되지 않은 바깥 에이전트만 한 줄이 더 있다. 들어온 것은 「여기 있어요」가 말한다.
      const line = seats.seated(agent.id) ? seats.line(agent) : null;
      return {note: line !== null && line !== 'loading' && line.key === 'hostedAgents.quickAdd.seatedAsks' ? t(line.key) : null};
    }
    const add = {label: t('channels.memberAdd.addAction'), spoken: t('hostedAgents.quickAdd.addActionAria', named)};
    if (way !== 'request') {
      const line = way === 'outside' ? seats.line(agent) : null;
      const wait = way === 'outside' && (reading || line === 'loading');
      return {note: line === null || line === 'loading' ? null : t(line.key, line.values as never), reading: wait, action: offline ? null : add};
    }
    const view = viewOf(agent);
    if (view === null || quick.loading) return {reading: true};
    if (view.isWaiting) return {note: quick.otherAdminPresent ? null : t('hostedAgents.quickAdd.noApproverInChannel', {channel: channelName})};
    if (view.isDisconnected) return {note: t('hostedAgents.quickAdd.disconnected'), action: null};
    if (view.isUnconfirmed) {
      return {note: t('hostedAgents.quickAdd.requestUnconfirmed'), reading: view.isRechecking, action: {label: t('hostedAgents.quickAdd.recheck'), spoken: t('hostedAgents.quickAdd.recheckAria', named)}};
    }
    const again = view.isDeclined;
    return {
      note: [
        again ? t('hostedAgents.entry.statusDeclined') : t('hostedAgents.quickAdd.permPersonal'),
        quick.channelHasGuests ? t('hostedAgents.entry.guests') : null,
        quick.channelIsConfidential ? t('hostedAgents.quickAdd.confidentialPersonalNotice') : null,
      ].filter(Boolean).join('\n'),
      action: offline ? null : {
        label: t(again ? 'hostedAgents.quickAdd.requestAgain' : 'hostedAgents.quickAdd.requestAction'),
        spoken: t(again ? 'hostedAgents.quickAdd.requestAgainAria' : 'hostedAgents.quickAdd.requestActionAria', named),
      },
    };
  };

  const pick = async (agent: RosterMember): Promise<AgentAddOutcome> => {
    if (wayOf(agent) !== 'request') {
      const outcome = await seats.add(agent.id);
      if (outcome === 'failed') return {kind: 'stay'};
      onSeated();
      return outcome === 'seated'
        ? {kind: 'seen', said: t('hostedAgents.quickAdd.addedToChannel', {channel: channelName})}
        : {kind: 'stay', said: t('hostedAgents.quickAdd.seatedAsks')};
    }
    const row = rowOf(agent);
    if (row === undefined) return {kind: 'stay'};
    if (viewOf(agent)?.isUnconfirmed) {
      await quick.recheckPersonal(row);
      return {kind: 'stay'};
    }
    return (await quick.requestPersonal(row)) ? {kind: 'done', said: t('hostedAgents.entry.waiting')} : {kind: 'stay'};
  };

  const refused = [...quick.personalStates.values()].find(state => state.kind === 'error');
  const notice = (): string | null => {
    if (offline) return t('hostedAgents.quickAdd.offline');
    if (adminOnly) return t('hostedAgents.quickAdd.teamAdminOnly');
    if (reading) return null;
    if (shut && all.some(({way}) => way === 'outside')) {
      if (quick.teamFailed) return t('hostedAgents.quickAdd.teamLoadFailed');
      return restricted === null ? t('hostedAgents.quickAdd.serverUnsupportedPhone') : t(restricted.banner.key, restricted.banner.values as never);
    }
    return picks.every(({state}) => state === 'here') && !picks.some(({member}) => seats.seated(member.id)) ? t('hostedAgents.quickAdd.emptyHeadline') : null;
  };
  return {
    picks,
    actionLabel: t('channels.memberAdd.addAction'),
    actionSpoken: name => name,
    say,
    pendingId: [...seats.pendingIds, ...quick.pendingPersonalIds][0] ?? null,
    notice: notice(),
    error: seats.failure?.message ?? (refused?.kind === 'error' ? t(refused.messageKey) : null),
    pick,
  };
}
