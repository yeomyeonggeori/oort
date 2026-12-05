import {cancelAgentRun} from '@momo/core/lib/api';
import {
  cancelSucceeded,
  STOP_WORDING,
  type CancelOutcome,
  type CancelWording,
} from '@momo/core/features/agents/runCancel';
import React, {useCallback, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {font, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {CONFIRM_GUARD_MS} from '../inbox/ApprovalDecision';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';

// =============================================================================
// 「멈춰라」 — 사람이 도는 실행을 세운다 (goal RN-C1, ADR-0132 D1).
//
// ## 확인은 한 겹이고, 그 한 겹은 승인의 것과 크기가 다르다
//
// 승인은 되돌릴 수 없는 쪽으로 되돌릴 수 없다: 예라고 하면 에이전트가 세상에
// 무언가를 하고, 두 번째 탭으로 취소되지 않는다. 중단도 비가역이지만 **잃는 것이
// 다시 만들 수 있는 종류**다 — 이 실행은 여기서 끝나고 하던 것은 이어지지 않지만,
// 같은 일을 다시 시킬 수 있다. 그래서 확인은 정확히 한 겹이고, 문장이 그 차이를
// 말한다(`CANCEL_CONFIRM_SENTENCE`). 행위보다 무거운 경고는 사람에게 경고를
// 무시하는 법을 가르친다.
//
// ## 그런데 폰의 구멍은 승인과 똑같다
//
// 확정 버튼이 방금 누른 버튼 **그 자리**에 뜬다. 엄지에게 그 둘은 같은 지점이고,
// 빠른 두 번 탭은 확인 단계를 통째로 건너뛴다. `ApprovalDecision`이 이미 그 값을
// 재고 상수로 뒀으므로(`CONFIRM_GUARD_MS`) 여기서는 그것을 **가져다 쓴다** — 두
// 번째 숫자를 두면 두 확인 단계가 서로 다른 마찰을 갖게 되고, 어느 쪽이 옳은지
// 아무도 다시 재지 않는다.
//
// ## 판단은 하나도 여기 없다
//
// 무엇을 보내고(`cancelAgentRun`), 409를 어떻게 읽고, 실패를 무슨 문장으로 말할지는
// 전부 `@momo/core/features/agents/runCancel`에 있다. 특히 **409는 오류가 아니다**:
// 배지를 그린 순간과 엄지가 닿은 순간 사이에 실행이 스스로 끝났다는 뜻이고, 사람이
// 원한 것(이 실행이 돌지 않는 것)은 참이 됐다. 그것을 빨간 글씨와 재시도로 그리면
// 이미 이긴 경주를 다시 뛰라고 시키는 것이다.
// =============================================================================

// 컨트롤(첫 탭 낱말·「그대로 두기」·「취소 확정」)의 글자는 바 단추의 상한(`BAR_CONTROL_MAX_SCALE`)을 지킨다: 가장 큰 글씨(AX5)에서
// 단추가 3배로 자라 「취소 확 / 정」으로 꺾이고 결정 줄이 화면 밖으로 밀려나던 것(design-review #4285 r1 H1 — 홈 카드와 대화 아래
// 활동 줄이 같은 컨트롤을 쓴다). **읽는 글자인 확인 문장은 상한 밖이다**(`BAR_CONTROL_MAX_SCALE` 주석: 본문은 끝까지 자란다).
export function StopTurnControl({
  runId,
  agentName,
  runCount,
  onOutcome,
  testIDPrefix = 'turn-stop',
  initialArmed = false,
  wording = STOP_WORDING,
  armStyle,
  confirmStyle,
}: {
  runId: string;
  /**
   * 영수증이 부를 이름 (2R M2). 문장이 여러 에이전트의 줄 아래 서므로, 이름이
   * 없으면 바로 위 줄에 대한 말로 읽힌다.
   */
  agentName: string;
  /**
   * 이 줄로 합쳐진 동시 실행의 수 (2R M3). `runId`는 그중 **가장 먼저 시작한**
   * 하나이므로, 둘 이상이면 확인 문장이 그 사실을 미리 말한다.
   */
  runCount?: number;
  /**
   * 결과를 화면에 알린다. 영수증·이미 끝남·실패를 **부르는 쪽이** 그리는 이유는,
   * 이 컨트롤이 한 줄 안에 들어앉은 작은 버튼이고 문장은 그 줄보다 길기 때문이다.
   */
  onOutcome: (outcome: CancelOutcome) => void;
  testIDPrefix?: string;
  /**
   * 낱말·문장 한 벌(`cancelWordingFor`). 아직 아무도 가져가지 않은 요청은 「취소」, 가져간 뒤는
   * 「중단」이다(#4285). 보내는 호출과 409·오류를 읽는 규칙은 둘이 같다.
   */
  wording?: CancelWording;
  /**
   * 첫 탭(묻는 단추)의 상자에 더하는 스타일. 단추의 글자가 가로 여백 `space.sm`을 갖고 있어 글자 기둥에
   * 맞추려면 상자를 그만큼 왼쪽으로 밀어야 하는 자리(홈 카드, #4285)가 쓴다 — 밀리는 것은 상자뿐이고
   * 확인 줄(문장·두 단추)은 기둥에 그대로 선다.
   */
  armStyle?: StyleProp<ViewStyle>;
  /** 확인 줄(문장·두 단추)의 상자에 더하는 스타일. 줄이 서는 자리가 아래 여백을 정할 때 쓴다(홈 카드, #4285). */
  confirmStyle?: StyleProp<ViewStyle>;
  /**
   * 확인 단계에서 시작한다. **`measure/` 하네스 전용** — 근거와 규칙은
   * `features/inbox/ApprovalDecision.tsx` 의 같은 이름 prop 주석에 있고,
   * `__tests__/fillTokens.test.ts` 가 `src/` 전수에서 사용을 0 으로 단정한다.
   */
  initialArmed?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const [armed, setArmed] = useState(initialArmed);
  const [busy, setBusy] = useState(false);
  /** 가드 창 안에서 확정 탭이 실제로 있었는가. 죽은 버튼처럼 보이지 않게. */
  const [tooFast, setTooFast] = useState(false);
  const armedAtMs = useRef(0);

  const consequence = wording.consequence(runCount);

  const arm = useCallback(() => {
    setArmed(true);
    setTooFast(false);
    armedAtMs.current = Date.now();
    // 엄지 밑의 버튼이 방금 의미를 바꿨다. 화면을 보지 않는 사람에게 그 변화는
    // 소리로만 전달된다 — RN에는 포커스를 옮길 웹의 `focus()`가 없다.
    AccessibilityInfo.announceForAccessibility(wording.announce(consequence));
  }, [consequence, wording]);

  const commit = useCallback(async () => {
    // 무장하지 않은 중단은 전송되지 않는다. `armed`가 false면 확정 버튼이
    // 그려지지도 않았다는 뜻이므로, 이 줄은 방어가 아니라 계약의 진술이다.
    if (!armed || busy) return;
    // 방금 무장한 그 탭의 꼬리다. 확정 버튼이 앞선 버튼 자리에 떴으므로, 이 창
    // 안의 탭은 확인이 아니라 같은 한 번의 동작으로 본다. 조용히 무시하지는
    // 않는다: 아무 일도 일어나지 않는 버튼은 고장난 버튼과 구별되지 않는다.
    if (Date.now() - armedAtMs.current < CONFIRM_GUARD_MS) {
      setTooFast(true);
      return;
    }
    setTooFast(false);
    setBusy(true);
    try {
      const result = await cancelAgentRun(workspaceId, runId);
      setArmed(false);
      const receipt = cancelSucceeded(result, agentName, wording);
      // 결과는 말로도 알린다: iOS VoiceOver는 `accessibilityLiveRegion`을 읽지 않고(Android 전용), 성공하면 눌린
      // 컨트롤이 사라져 포커스가 갈 곳을 잃는다. 컨트롤 한 곳에서 낭독하므로 홈 카드와 대화 아래 활동 줄이 같다
      // (design-review #4285 r1 H2·r2 N3; 확인 문장은 첫 탭이 낭독한다).
      AccessibilityInfo.announceForAccessibility(receipt.sentence);
      onOutcome(receipt);
    } catch (error) {
      // 실패 문장도 낱말 한 벌을 따른다: 「취소」 버튼 뒤에 「중단하지 못했어요」가 서지 않는다.
      const outcome = wording.failure(formatMessage, error);
      // 이미 끝난 실행은 더 물어볼 것이 없다. 확인 단계를 접는다 — 남겨 두면
      // 존재하지 않는 실행을 다시 멈추라고 권하는 버튼이 화면에 남는다.
      if (outcome.kind === 'alreadyOver') setArmed(false);
      AccessibilityInfo.announceForAccessibility(outcome.sentence);
      onOutcome(outcome);
    } finally {
      setBusy(false);
    }
  }, [agentName, armed, busy, formatMessage, onOutcome, runId, wording, workspaceId]);

  if (!armed) {
    return (
      <Pressable
        accessibilityRole="button"
        // 이 탭은 중단하지 않는다 — 중단할지 묻는다. 라벨이 행동을 약속하면
        // 화면을 보지 않는 사람은 이미 멈춘 줄 알고 손을 뗀다.
        accessibilityLabel={wording.armName}
        accessibilityHint={wording.armHint}
        onPress={arm}
        hitSlop={8}
        style={({pressed}) => [styles.quiet, armStyle, pressed && styles.pressed]}
        testID={`${testIDPrefix}-arm`}>
        <Text style={styles.quietLabel} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
          {wording.action}
        </Text>
      </Pressable>
    );
  }

  return (
    <View style={[styles.confirm, confirmStyle]} testID={`${testIDPrefix}-confirm`}>
      {/* 문장이라 어절에서 끊는다(`Sentence`): 좁은 카드에서 「있어 / 요.」로 끊기지 않게. */}
      <Sentence style={styles.consequence} testID={`${testIDPrefix}-consequence`}>
        {consequence}
      </Sentence>
      <View style={styles.buttons}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={wording.dismissName}
          accessibilityState={{disabled: busy}}
          disabled={busy}
          onPress={() => setArmed(false)}
          style={({pressed}) => [
            styles.button,
            styles.buttonQuiet,
            busy && styles.inert,
            pressed && !busy && styles.pressed,
          ]}
          testID={`${testIDPrefix}-dismiss`}>
          <Text style={styles.quietLabel} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
            그대로 두기
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={wording.commit}
          accessibilityState={{disabled: busy, busy}}
          disabled={busy}
          onPress={() => void commit()}
          style={({pressed}) => [
            styles.button,
            styles.buttonCommit,
            busy && styles.inert,
            pressed && !busy && styles.pressed,
          ]}
          testID={`${testIDPrefix}-commit`}>
          <Text style={styles.commitLabel} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
            {busy ? wording.busy : wording.commit}
          </Text>
        </Pressable>
      </View>
      {tooFast ? (
        <Sentence style={styles.hint} testID={`${testIDPrefix}-too-fast`}>
          방금 누른 탭과 이어진 동작이라 보내지 않았어요. 문장을 확인하고 다시
          눌러 주세요.
        </Sentence>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  quiet: {
    minHeight: TOUCH_TARGET,
    justifyContent: 'center',
    paddingHorizontal: space.sm,
  },
  quietLabel: {fontSize: font.meta, color: color.accentText, fontWeight: '600'},
  confirm: {flexBasis: '100%', gap: space.xs, paddingTop: space.xs},
  consequence: {fontSize: font.meta, color: color.text, lineHeight: 18},
  buttons: {flexDirection: 'row', gap: space.sm},
  button: {
    flex: 1,
    minHeight: TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    paddingHorizontal: space.md,
  },
  buttonQuiet: {borderWidth: 1, borderColor: color.border},
  // `dangerBorder` 를 채움으로 쓰던 두 자리 중 하나였다 (#1210 D2 — 다른 하나는
  // `features/inbox/ApprovalDecision.tsx`). 여기서 확정하는 것은 진행 중인 턴의
  // 중단이고, 그 버튼이 다크에서 카드 위 1.64:1 이면(고친 뒤 5.83:1) 사람이 무엇을
  // 누르는지 화면이 말하지 않는 것이다. 라벨도 `onAccent` 에서 `onDangerFill` 로
  // 간다 — 채움이 바뀌었으므로 그 위의 잉크도 그 채움에 매인 값이어야 한다
  // (옛 조합은 어두운 잉크가 어두운 바탕에 앉아 다크 1.80:1 이었다).
  buttonCommit: {backgroundColor: color.dangerFill},
  commitLabel: {fontSize: font.label, fontWeight: '600', color: color.onDangerFill},
  inert: {opacity: 0.6},
  hint: {fontSize: font.meta, color: color.textMuted, lineHeight: 18},
  pressed: {backgroundColor: color.surfacePressed},
});
