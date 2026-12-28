import {agentNameParts} from '@momo/core/features/agents/agentOwner';
import {removableDmAgents} from '@momo/core/features/agents/dmAdmission';
import {canAddDmAgent} from '@momo/core/features/agents/dmAgents';
import {openDmErrorMessage} from '@momo/core/features/directory/model';
import {agentInviteJosa} from '@momo/core/features/hostedAgents/agentInvite';
import type {Directory} from '@momo/core/features/workspace/directory';
import {openDirectMessage, uuidEq, type Channel, type RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  findNodeHandle,
  Image,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {ASK_MENU, EASE_OUT} from '../../design/motion';
import {CONFIRM_ARM_MS, ConfirmStep, ListRow} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {DM_AGENTS, font, homeLook, line, radius, SAFE_GUTTER, SHEET, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {AgentPickList} from '../agents/AgentPickList';
import {Avatar} from './Avatar';
import {CONV} from './convDesign';
import type {MenuOrigin} from './MoreMenu';
import {PressModal, usePressControl} from './pressLayer';
import type {DmAgentCalls, DmAnswerHand} from './useDmAgents';

// =============================================================================
// 대화 머리의 이름을 누르면 바로 아래에 뜨는 판 (#8126, 확정 시안 phone-1228 2 B, ADR-0217 증보 3). 시트가 아니다. 웹 · 맥의 판(`DmAgentsPanel.tsx`)과 같은
// 순서이고 무엇이 서는지는 코어(`dmAgents.ts`)가 정한다.
//
//   에이전트마다 한 줄   얼굴 · 이름 · 「1:1 열기」 · 내보내기(그 자리에서 한 번 묻는다)
//   에이전트 추가        고르는 목록이 이 판에서 펴지고, 고르면 끝이다. 글 없이 부르는 길이 없는 서버면 입력칸에 `@이름` 을 남긴다
//   태그 없이도 답하기   에이전트가 여럿이어도 하나이고 모두에게 적용된다. 바꿀 수 없는 대화와 옛 서버에는 없다
//
// 사람의 프로필은 여기에 없다. 머리의 얼굴과 ⋮ 의 「대화 정보」가 연다. 줄의 차례는 명단 그대로다: 이름표처럼 말한 차례를 따르면 판이 열려 있는 동안 줄이 손 밑에서
// 바뀐다.
// =============================================================================

type Stage = {kind: 'agents'} | {kind: 'pick'} | {kind: 'remove'; agentId: string};
const AGENTS: Stage = {kind: 'agents'};

export interface DmAgentsPanelProps {
  workspaceId: string;
  channel: Channel;
  directory: Directory;
  /** 함께 있는 에이전트들(`dmPanelAgents`). */
  agents: readonly RosterMember[];
  calls: DmAgentCalls;
  answers: DmAnswerHand;
  /** 누른 이름 알약의 자리(창 좌표). 재지 못했으면 `null` 이고 머리 줄 아래 가운데에 선다. */
  pill: MenuOrigin['anchor'] | null;
  /** 내보내고 대화와 명부를 다시 읽는다. */
  onRemove: (agentId: string) => Promise<void>;
  onEnterDm: (channel: Channel) => void;
  /** 옛 서버: 입력칸에 부름을 남겼다. 판이 다 내려간 뒤 초점을 준다. */
  onWritten: () => void;
  onClose: () => void;
}

export function DmAgentsPanel(panel: DmAgentsPanelProps): React.JSX.Element {
  return (
    <PressModal testID="dm-agents-modal" onClose={panel.onClose}>
      {lower => <Panel {...panel} lower={lower} />}
    </PressModal>
  );
}

function Panel({
  workspaceId, channel, directory, agents, calls, answers, pill, onRemove, onEnterDm, onWritten, onClose, lower,
}: DmAgentsPanelProps & {lower: (run: () => void) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const {width, height, fontScale} = useWindowDimensions();
  const [stage, setStage] = useState<Stage>(AGENTS);
  const [opening, setOpening] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = removing || calls.pendingId !== null;

  // ---- 자리 -------------------------------------------------------------------
  const grown = Math.min(BAR_CONTROL_MAX_SCALE, Math.max(1, fontScale));
  const wide = Math.min(width - 2 * SAFE_GUTTER, DM_AGENTS.panelWidth * grown);
  const middle = pill === null ? width / 2 : pill.x + pill.width / 2;
  const left = Math.min(Math.max(middle - wide / 2, SAFE_GUTTER), width - SAFE_GUTTER - wide);
  const rowBottom = pill === null ? insets.top + CONV.headHeight : pill.y + pill.height / 2 + CONV.headHeight / 2;
  const top = rowBottom + DM_AGENTS.panelGap;
  const room = Math.max(DM_AGENTS.agentRow, height - top - Math.max(insets.bottom, SAFE_GUTTER) - 2 * DM_AGENTS.panelPad);

  // ---- 움직임 -----------------------------------------------------------------
  const reduceMotion = useReduceMotionRef();
  const open = useRef(new Animated.Value(0)).current;
  const {control, leaving} = usePressControl({
    play: done => {
      if (reduceMotion.current) return done();
      Animated.timing(open, {toValue: 0, duration: ASK_MENU.closeMs, easing: EASE_OUT, useNativeDriver: true}).start(done);
    },
    onClose,
    lower,
  });
  useEffect(() => {
    Keyboard.dismiss();
    if (reduceMotion.current) {
      open.setValue(1);
      return undefined;
    }
    const rise = Animated.timing(open, {toValue: 1, duration: ASK_MENU.openMs, easing: EASE_OUT, useNativeDriver: true});
    rise.start();
    return () => rise.stop();
  }, [open, reduceMotion]);
  // 단계가 바뀌면 높이가 따라간다. 처음에는 잰 높이로 바로 선다.
  const tall = useRef(new Animated.Value(0)).current;
  const [measured, setMeasured] = useState<number | null>(null);
  const onContent = (natural: number) => {
    if (natural === measured) return;
    const next = Math.min(natural, room);
    if (measured === null || reduceMotion.current) tall.setValue(next);
    else Animated.timing(tall, {toValue: next, duration: ASK_MENU.openMs, easing: EASE_OUT, useNativeDriver: false}).start();
    setMeasured(natural);
  };

  // ---- 단계 -------------------------------------------------------------------
  const target = stage.kind === 'remove' ? agents.find(agent => uuidEq(agent.id, stage.agentId)) : undefined;
  // 묻는 사이 그 에이전트가 나갔으면 물을 것이 없다.
  const at = stage.kind === 'remove' && target === undefined ? 'agents' : stage.kind;
  const go = (next: Stage) => {
    setError(null);
    calls.clearError();
    setStage(next);
  };
  const back = () => {
    if (locked) return;
    if (at === 'agents') control.close();
    else go(AGENTS);
  };
  // 화면을 읽어 주는 기능은 단계마다 그 첫 줄에서 시작한다.
  const first = useRef<View>(null);
  useEffect(() => {
    const node = first.current === null ? null : findNodeHandle(first.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, [at]);

  const nameOf = (agent: RosterMember) => agentNameParts(directory, agent);
  const spokenName = (agent: RosterMember) => {
    const {name, handle} = nameOf(agent);
    // 「뮤즈 (이서연)와 1:1 열기」: 조사는 이름을 따르고, 누구의 것인지는 곁에 선다(#8092).
    return handle ? `${name} (${handle})` : name;
  };

  const openDm = async (agent: RosterMember) => {
    if (opening !== null) return;
    setOpening(agent.id);
    setError(null);
    try {
      const opened = await openDirectMessage(workspaceId, agent.id);
      // 여는 사이 판을 닫았으면 들어가지 않는다.
      if (!leaving.current) control.closeThen(() => onEnterDm(opened.channel));
    } catch (refused) {
      setError(openDmErrorMessage(formatMessage, refused, agent.displayName));
    } finally {
      setOpening(null);
    }
  };
  const add = async (agent: RosterMember) => {
    haptics.selection();
    const outcome = await calls.call(agent);
    if (outcome === 'written') control.handoff(onWritten);
    else if (outcome === 'waiting') {
      const waiting = formatMessage('hostedAgents.entry.waiting');
      AccessibilityInfo.announceForAccessibility(`${spokenName(agent)}, ${waiting}`);
    }
  };
  const remove = async (agent: RosterMember) => {
    setRemoving(true);
    setError(null);
    try {
      await onRemove(agent.id);
      setStage(AGENTS);
    } catch {
      setError(formatMessage('chat.dmAgents.removeFailed'));
    } finally {
      setRemoving(false);
    }
  };
  const answer = async (next: boolean) => {
    haptics.selection();
    setError(null);
    if (!(await answers.set(next))) setError(formatMessage('chat.dmAgents.answerFailed'));
  };

  const removable = removableDmAgents(channel, directory);
  const failure = error ?? calls.error;
  const addLabel = formatMessage('hostedAgents.quickAdd.mentionAddRow');

  return (
    <View style={styles.root} accessibilityViewIsModal onAccessibilityEscape={back} accessibilityLabel={formatMessage('chat.dmAgents.panel')}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.veil, {opacity: open.interpolate({inputRange: [0, 1], outputRange: [0, DM_AGENTS.veil]})}]} testID="dm-agents-veil" />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={formatMessage('common.action.close')}
        accessibilityState={locked ? {disabled: true} : undefined}
        // 화면을 읽어 주는 기능의 두 번 톡은 이 자리의 가운데를 누른 것이 되는데, 거기에는 판이 서 있다. 닫기를 바로 받는다.
        onAccessibilityTap={locked ? undefined : control.close}
        onPress={locked ? undefined : control.close}
        style={StyleSheet.absoluteFill}
        testID="dm-agents-away"
      />
      <Animated.View
        style={[
          styles.panel,
          {
            top,
            left,
            width: wide,
            opacity: open,
            transform: [
              {translateY: open.interpolate({inputRange: [0, 1], outputRange: [ASK_MENU.y, 0]})},
              {scale: open.interpolate({inputRange: [0, 1], outputRange: [ASK_MENU.scale, 1]})},
            ],
            transformOrigin: [middle - left, 0, 0],
          },
        ]}
        testID="dm-agents-panel">
        <Animated.View style={[styles.window, measured === null ? null : {height: tall}]}>
          <ScrollView
            bounces={false}
            keyboardShouldPersistTaps="handled"
            scrollEnabled={measured !== null && measured > room}
            showsVerticalScrollIndicator={measured !== null && measured > room}>
            <View key={at} ref={first} onLayout={event => onContent(event.nativeEvent.layout.height)} testID={`dm-agents-stage-${at}`}>
              {at === 'remove' && target !== undefined ? (
                <ConfirmStep
                  inMenu
                  confirmArmMs={CONFIRM_ARM_MS}
                  headline={formatMessage('hostedAgents.invite.evictTitle', {name: target.displayName, josa: agentInviteJosa(target.displayName)})}
                  detail={formatMessage('chat.dmAgents.removeBody')}
                  error={error}
                  confirmLabel={formatMessage('hostedAgents.invite.evict')}
                  pendingLabel={formatMessage('hostedAgents.invite.evicting')}
                  cancelLabel={formatMessage('common.action.cancel')}
                  pending={removing}
                  cancelDisabled={removing}
                  onCancel={back}
                  onConfirm={() => void remove(target)}
                  testID="dm-agent-evict"
                  errorTestID="dm-agent-evict-error"
                  cancelTestID="dm-agent-evict-cancel"
                  confirmTestID="dm-agent-evict-confirm"
                />
              ) : at === 'pick' ? (
                <>
                  <SignRow icon={CONV_ICONS.back} label={addLabel} hint={formatMessage('chat.pressMenu.back')} strong onPress={back} testID="dm-agents-pick-back" />
                  <AgentPickList
                    picks={calls.picks}
                    directory={directory}
                    actionLabel={formatMessage('chat.dmAgents.call')}
                    actionSpoken={name => formatMessage('chat.dmAgents.callAria', {name})}
                    pendingId={calls.pendingId}
                    onPick={agent => void add(agent)}
                  />
                </>
              ) : (
                <>
                  {agents.map(agent => {
                    const {name, handle} = nameOf(agent);
                    return (
                      <View key={agent.id} style={styles.pair} testID={`dm-agents-row-${agent.handle}`}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={formatMessage('hostedAgents.entry.dmAction', {agent: spokenName(agent), agentJosa: agentInviteJosa(agent.displayName)})}
                          accessibilityState={{busy: opening === agent.id}}
                          onPress={() => void openDm(agent)}
                          style={({pressed}) => [styles.row, pressed && styles.pressed]}
                          testID={`dm-agents-open-${agent.handle}`}>
                          <Avatar directory={directory} memberId={agent.id} size={DM_AGENTS.face} squareRadius={radius.pill} />
                          <View style={styles.words}>
                            <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.name}>{name}</Text>
                            {handle ? <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.handle}>{handle}</Text> : null}
                          </View>
                          {opening === agent.id ? (
                            <ActivityIndicator color={palette.accentText} size="small" />
                          ) : (
                            <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.openDm}>{formatMessage('chat.dmAgents.openDm')}</Text>
                          )}
                        </Pressable>
                        {removable.some(other => uuidEq(other.id, agent.id)) ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={formatMessage('hostedAgents.invite.evictAria', {name: spokenName(agent)})}
                            onPress={() => go({kind: 'remove', agentId: agent.id})}
                            style={({pressed}) => [styles.out, pressed && styles.pressed]}
                            testID={`dm-agents-evict-${agent.handle}`}>
                            <Image source={CONV_ICONS.leave} style={[styles.icon, {tintColor: palette.icon}]} />
                          </Pressable>
                        ) : null}
                      </View>
                    );
                  })}
                  {canAddDmAgent(calls.picks) ? (
                    <SignRow icon={CONV_ICONS.plus} filled label={addLabel} onPress={() => go({kind: 'pick'})} testID="dm-agents-add" />
                  ) : null}
                  {answers.on === null ? null : (
                    <>
                      <View style={styles.rule} />
                      <View style={styles.switchRow}>
                        <ListRow
                          title={formatMessage('chat.dmAgents.answerAll')}
                          accessory="toggle"
                          toggle={{value: answers.on, onValueChange: next => void answer(next)}}
                          busy={answers.busy}
                          testID="dm-agents-answer-all"
                        />
                      </View>
                    </>
                  )}
                </>
              )}
              {at !== 'remove' && failure !== null ? (
                <Sentence accessibilityRole="alert" style={styles.error} testID="dm-agents-error">{failure}</Sentence>
              ) : null}
            </View>
          </ScrollView>
        </Animated.View>
      </Animated.View>
    </View>
  );
}

/** 앞에 원 하나가 선 줄: 「에이전트 추가」와, 고르는 목록의 머리(누르면 돌아간다). */
function SignRow({icon, label, hint, filled = false, strong = false, onPress, testID}: {
  icon: ImageSourcePropType; label: string; hint?: string; filled?: boolean; strong?: boolean; onPress: () => void; testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint} onPress={onPress} style={({pressed}) => [styles.addRow, pressed && styles.pressed]} testID={testID}>
      <View style={[styles.sign, filled && styles.signFill]}>
        <Image source={icon} style={[styles.icon, {tintColor: filled ? palette.text : palette.icon}]} />
      </View>
      <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.addWord, strong && styles.strong]}>{label}</Text>
    </Pressable>
  );
}

const buildStyles = (color: Palette) => {
  const {lift, line: edge} = homeLook(color);
  const row = {
    flexDirection: 'row',
    alignItems: 'center',
    gap: DM_AGENTS.faceGap,
    paddingLeft: DM_AGENTS.rowStart,
    paddingRight: DM_AGENTS.rowEnd,
    paddingVertical: space.xs,
    borderRadius: DM_AGENTS.rowRadius,
  } as const;
  return StyleSheet.create({
    root: {flex: 1},
    veil: {backgroundColor: color.bg},
    panel: {
      position: 'absolute',
      padding: DM_AGENTS.panelPad,
      borderRadius: DM_AGENTS.panelRadius,
      backgroundColor: lift,
      boxShadow: `${color.elevationFloat}, 0px 0px 0px 0.5px ${edge}`,
    },
    window: {overflow: 'hidden', borderRadius: DM_AGENTS.rowRadius},
    pair: {flexDirection: 'row', alignItems: 'center'},
    row: {...row, flex: 1, minWidth: 0, minHeight: DM_AGENTS.agentRow},
    addRow: {...row, minHeight: DM_AGENTS.addRow},
    pressed: {backgroundColor: color.surfacePressed},
    words: {flex: 1, minWidth: 0},
    name: {fontSize: font.body, lineHeight: line.heading, fontWeight: '600', color: color.text},
    handle: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    openDm: {flexShrink: 0, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.accentText},
    out: {width: TOUCH_TARGET, minHeight: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center', borderRadius: DM_AGENTS.rowRadius},
    icon: {width: CONV_ICON_SIZE.leave, height: CONV_ICON_SIZE.leave},
    sign: {width: DM_AGENTS.face, height: DM_AGENTS.face, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center'},
    signFill: {backgroundColor: color.tagFill},
    addWord: {flex: 1, fontSize: font.body, lineHeight: line.heading, fontWeight: '500', color: color.text},
    strong: {fontWeight: '600'},
    rule: {height: 1, marginVertical: DM_AGENTS.lineGap, marginHorizontal: DM_AGENTS.switchPad, backgroundColor: edge},
    // 시트의 토글 줄 그대로다. 그 줄의 가로 여백은 카드의 것이라, 판의 선과 같은 자리에 서게 당긴다.
    switchRow: {marginHorizontal: DM_AGENTS.switchPad - SHEET.cardInset},
    error: {paddingHorizontal: DM_AGENTS.switchPad, paddingVertical: space.sm, fontSize: font.label, lineHeight: line.label, color: color.dangerText},
  });
};
