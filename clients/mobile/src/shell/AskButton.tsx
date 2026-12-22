import {askTarget} from '@momo/core/features/quickAsk/model';
import React, {useEffect, useRef} from 'react';
import {Animated, StyleSheet, useWindowDimensions} from 'react-native';

import {FaceButton} from '../design/FaceButton';
import {space} from '../design/tokens';
import {Avatar} from '../features/conversation/Avatar';
import {useChosenAskAgent} from '../features/quickAsk/askAgentStore';
import {useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {haptics} from '../lib/haptics';
import {useReduceMotion} from '../lib/useReduceMotion';
import {useSession} from '../session/useSession';
import {coveredProps, SHELL, shellGeometry} from './ShellChrome';

// =============================================================================
// 코메토 단추 (#8125, 확정 시안 폰 「가」): + 바로 위에 같은 크기(54)로 따로 선다. 누르면 말로 시키는 시트가 열린다.
//
// 얼굴은 지금 시킬 상대다(처음은 코메토). 시킬 상대가 없는 공간에서는 단추도 없다 — 눌러도 할 일이 없는 단추를 세우지 않는다.
// + 메뉴는 이 자리에 뜨므로 메뉴가 열린 동안은 물러난다. 꾹 누르면 말하기(#8098)는 아직이라 여기 아무 표시도 두지 않는다.
// =============================================================================

export const ASK_BUTTON = {
  size: SHELL.plus,
  /** + 의 윗변에서 단추까지. */
  above: 10,
  hideMs: 120,
} as const;

/** 목록 끝이 단추 밑에 숨지 않게 탭바의 여백(140)에 더 비우는 높이: 단추 윗변에서 16 위까지. */
export const ASK_CLEARANCE =
  SHELL.bottom + SHELL.barHeight + ASK_BUTTON.above + ASK_BUTTON.size + space.lg - SHELL.clearance;

/** 단추의 자리 — 렌더와 시험이 같은 식을 읽는다. 가로는 + 와 같은 줄이다. */
export function askButtonFrame(windowWidth: number): {left: number; bottom: number} {
  return {left: shellGeometry(windowWidth).plusLeft, bottom: SHELL.bottom + SHELL.barHeight + ASK_BUTTON.above};
}

/** 지금 이 사람이 시킬 수 있는 상대. 없으면 `null`. */
export function useAskAgent() {
  const {member, workspaceId} = useSession();
  const {directory} = useDirectory(workspaceId);
  const [chosen] = useChosenAskAgent(workspaceId, member.id);
  const target = askTarget(directory.members, member.id, chosen);
  return target.kind === 'ready' ? {agent: target.agent, directory} : null;
}

export function AskButton({
  onPress,
  hidden,
  covered,
}: {
  onPress: () => void;
  /** + 메뉴가 이 자리에 떠 있다. */
  hidden: boolean;
  covered: boolean;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotion(false);
  const frame = askButtonFrame(useWindowDimensions().width);
  const target = useAskAgent();
  const shown = useRef(new Animated.Value(hidden ? 0 : 1)).current;
  useEffect(() => {
    const toValue = hidden ? 0 : 1;
    if (reduceMotion) {
      shown.setValue(toValue);
      return;
    }
    Animated.timing(shown, {toValue, duration: ASK_BUTTON.hideMs, useNativeDriver: true}).start();
  }, [hidden, reduceMotion, shown]);
  if (target === null) return null;
  return (
    <Animated.View
      pointerEvents={hidden ? 'none' : 'box-none'}
      style={[styles.frame, frame, {opacity: shown}]}
      {...coveredProps(covered || hidden)}>
      <FaceButton
        size={ASK_BUTTON.size}
        accessibilityLabel={formatMessage('quickAsk.ask.row', {name: target.agent.displayName})}
        onPress={() => {
          haptics.light();
          onPress();
        }}
        testID="shell-ask">
        <Avatar directory={target.directory} memberId={target.agent.id} size={ASK_BUTTON.size} squareRadius={ASK_BUTTON.size / 2} />
      </FaceButton>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  frame: {position: 'absolute', width: ASK_BUTTON.size, height: ASK_BUTTON.size},
});
