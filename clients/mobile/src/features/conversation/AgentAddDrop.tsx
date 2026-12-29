import type {DmAgentPick} from '@momo/core/features/agents/dmAgents';
import {agentInviteJosa} from '@momo/core/features/hostedAgents/agentInvite';
import {memberNameParts, type Directory} from '@momo/core/features/workspace/directory';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, StyleSheet, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {ASK_MENU, EASE_OUT} from '../../design/motion';
import {TapAway} from '../../design/TapAway';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {useKeyboardHeight} from '../../lib/useKeyboardHeight';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {AgentPickList, type AgentPickSay} from '../agents/AgentPickList';
import {useChannelAgentAdd} from '../hostedAgents/useChannelAgentAdd';
import {HeadDrop, useHeadDropPlace} from './HeadDrop';
import type {MenuOrigin} from './MoreMenu';
import type {DmAgentCalls} from './useDmAgents';

// =============================================================================
// 이름 옆의 ＋를 누르면 머리 바로 아래에 펴지는 고르는 목록 (#8126, ADR-0217 증보 4). 목록은 에이전트 판 · 대화 정보와 같은 부품
// (`AgentPickList`)이고 여기는 문이다.
//
//   사람과의 대화   「부르기」. 이 화면이 든 부름(`useDmAgentCalls`)을 그대로 써서, 여기서 부른 것이 판에서도 「승인 기다리는 중」이다
//   채널            「추가」. 관문과 문장은 있는 채널 추가의 것이다(`useChannelAgentAdd`)
//
// 시트도 `Modal` 도 아니다: 자판이 떠 있으면 그대로 있고, 목록은 자판 위의 남은 자리에 선다. 고르면 걷힌다. 고르지 못했으면 까닭이 목록 아래에 서고 남는다.
// =============================================================================

/**
 * 고른 뒤. `done` 걷는다 · `seen` 그 줄이 「여기 있어요」로 바뀐 것을 보여 주고 걷는다(채널에는 들어왔다는 줄이 남지 않는다) · `written` 옛 서버라 입력칸에
 * `@이름` 을 남겼다 · `stay` 남는다. `said` 는 화면을 읽어 주는 기능이 말할 결과다.
 */
export interface AgentAddOutcome {
  kind: 'done' | 'seen' | 'written' | 'stay';
  said?: string;
}

export interface AgentAddDoor {
  picks: readonly DmAgentPick[];
  actionLabel: string;
  actionSpoken: (name: string) => string;
  say?: (agent: RosterMember) => AgentPickSay;
  pendingId: string | null;
  /** 목록 아래 한 줄: 관리자만 넣을 수 있는 까닭처럼, 고를 수 없는 것을 말한다. */
  notice: string | null;
  error: string | null;
  pick: (agent: RosterMember) => Promise<AgentAddOutcome>;
}

/** 넣은 줄이 바뀐 것을 보여 주는 길이. */
export const ADDED_SEEN_MS = 700;

interface DropProps {
  directory: Directory;
  /** 누른 ＋ 단추의 자리. 재지 못했으면 `null` 이다. */
  head: MenuOrigin['anchor'] | null;
  /** 입력칸에 부름을 남겼다. 목록이 걷힌 뒤 초점을 준다. */
  onWritten: () => void;
  onClose: () => void;
}

export function AgentAddDrop({workspaceId, channel, selfMemberId, calls, onSeated, ...drop}: DropProps & {
  workspaceId: string;
  channel: Channel;
  selfMemberId: string;
  calls: DmAgentCalls;
  /** 채널에 넣었다. 채널의 사람 수를 다시 읽는다. */
  onSeated: () => void;
}): React.JSX.Element {
  return channel.kind === 'dm' ? (
    <CallDrop calls={calls} {...drop} />
  ) : (
    <SeatDrop workspaceId={workspaceId} channel={channel} selfMemberId={selfMemberId} onSeated={onSeated} {...drop} />
  );
}

function CallDrop({calls, ...drop}: DropProps & {calls: DmAgentCalls}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  // 앞에 다른 문에서 부르다 남은 까닭은 따라오지 않는다.
  const {clearError} = calls;
  useEffect(() => clearError(), []); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = async (agent: RosterMember): Promise<AgentAddOutcome> => {
    const outcome = await calls.call(agent);
    if (outcome === 'failed') return {kind: 'stay'};
    if (outcome === 'written') return {kind: 'written'};
    return {
      kind: 'done',
      said: outcome === 'waiting' ? formatMessage('hostedAgents.entry.waiting') : formatMessage('hostedAgents.invite.enteredTitle', {name: agent.displayName, josa: agentInviteJosa(agent.displayName)}),
    };
  };
  return (
    <Drop
      door={{
        picks: calls.picks, pendingId: calls.pendingId, error: calls.error, notice: null, pick,
        actionLabel: formatMessage('chat.dmAgents.call'), actionSpoken: name => formatMessage('chat.dmAgents.callAria', {name}),
      }}
      {...drop}
    />
  );
}

function SeatDrop({workspaceId, channel, selfMemberId, onSeated, ...drop}: DropProps & {workspaceId: string; channel: Channel; selfMemberId: string; onSeated: () => void}): React.JSX.Element {
  const door = useChannelAgentAdd({workspaceId, channel, directory: drop.directory, selfMemberId, onSeated});
  return <Drop door={door} {...drop} />;
}

function Drop({door, directory, head, onWritten, onClose}: DropProps & {door: AgentAddDoor}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const place = useHeadDropPlace(head, DM_AGENTS.pickWidth, useKeyboardHeight());
  const [open] = useState(() => new Animated.Value(0));
  const [leaving, setLeaving] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    if (reduceMotion.current) open.setValue(1);
    else Animated.timing(open, {toValue: 1, duration: ASK_MENU.openMs, easing: EASE_OUT, useNativeDriver: true}).start();
    return () => {
      alive.current = false;
      open.stopAnimation();
    };
  }, [open, reduceMotion]);
  useDismissOnEntry(onClose);

  const locked = leaving || door.pendingId !== null;
  const leave = (then?: () => void) => {
    setLeaving(true);
    const end = () => {
      if (!alive.current) return;
      onClose();
      then?.();
    };
    if (reduceMotion.current) end();
    else Animated.timing(open, {toValue: 0, duration: ASK_MENU.closeMs, easing: EASE_OUT, useNativeDriver: true}).start(end);
  };
  const away = locked ? undefined : () => leave();

  return (
    <View
      accessibilityViewIsModal
      accessibilityLabel={formatMessage('hostedAgents.quickAdd.mentionAddRow')}
      onAccessibilityEscape={away}
      pointerEvents={leaving ? 'none' : 'auto'}
      style={StyleSheet.absoluteFill}
      testID="agent-add-layer">
      <TapAway onPress={away} testID="agent-add-away" />
      <HeadDrop place={place} open={open} stage="pick" stageTestID="agent-add-list" testID="agent-add-drop">
        <PickRows door={door} directory={directory} onDone={leave} onSeen={() => setLeaving(true)} onWritten={onWritten} />
      </HeadDrop>
    </View>
  );
}

function PickRows({door, directory, onDone, onWritten, onSeen}: {
  door: AgentAddDoor;
  directory: Directory;
  onDone: (then?: () => void) => void;
  onWritten?: () => void;
  onSeen?: () => void;
}) {
  const styles = useStyles(buildStyles);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const pick = async (agent: RosterMember) => {
    haptics.selection();
    const {kind, said} = await door.pick(agent);
    if (!alive.current) return;
    if (said !== undefined) {
      const {name, handle} = memberNameParts(directory, agent.id, agent.displayName);
      AccessibilityInfo.announceForAccessibility(`${handle ? `${name} ${handle}` : name}, ${said}`);
    }
    if (kind === 'stay') return;
    if (kind === 'seen') {
      onSeen?.();
      await new Promise(resolve => setTimeout(resolve, ADDED_SEEN_MS));
      if (!alive.current) return;
    }
    onDone(kind === 'written' ? onWritten : undefined);
  };

  return (
    <>
      <AgentPickList
        picks={door.picks}
        directory={directory}
        actionLabel={door.actionLabel}
        actionSpoken={door.actionSpoken}
        say={door.say}
        pendingId={door.pendingId}
        onPick={agent => void pick(agent)}
      />
      {door.notice === null ? null : <Sentence maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.notice} testID="agent-add-notice">{door.notice}</Sentence>}
      {door.error === null ? null : <Sentence accessibilityRole="alert" maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.error} testID="agent-add-error">{door.error}</Sentence>}
    </>
  );
}

/** 채널 판에서 추가 단계를 펼칠 때만 초대 권한과 대기 중인 요청을 읽는다. */
export function ChannelAgentPicker({onClose, ...options}: Parameters<typeof useChannelAgentAdd>[0] & {onClose: () => void}) {
  const door = useChannelAgentAdd(options);
  return <View testID="agent-add-drop"><PickRows directory={options.directory} door={door} onDone={onClose} /></View>;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    notice: {paddingHorizontal: DM_AGENTS.switchPad, paddingVertical: space.sm, fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    error: {paddingHorizontal: DM_AGENTS.switchPad, paddingVertical: space.sm, fontSize: font.label, lineHeight: line.label, color: color.dangerText},
  });
