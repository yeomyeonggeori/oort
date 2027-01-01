import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, Image, Pressable, StyleSheet, View, type LayoutChangeEvent} from 'react-native';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {CONV_ICONS, SHELL_ICONS} from '../../design/icons';
import {CARD_ICONS} from '../../design/icons/cardIcons';
import {
  EASE_OUT,
  SEND_BUBBLE_TONE_MS,
  SEND_MARK_LEAVE_MS,
  SEND_DOT_FILL_MS,
  SEND_DOT_STEP_MS,
  SEND_FAIL_APPEAR_MS,
  SEND_MARK_APPEAR_MS,
} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {DISABLED_OPACITY, PRESSED_OPACITY, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {deviceOnlineNow} from '../connection/deviceOnline';
import {listenSendLine, listenSendLineOnline, sendLineEntry} from './sendLine';
import {
  nextSendMarkAt,
  SEND_DOTS_WIDTH,
  SEND_MARK,
  SEND_MARK_WIDTH,
  SEND_UNTIMED_CLOCK_RIGHT,
  sendActionsPlacement,
  sendMarkOf,
  sendSideRoom,
  waitingDiscardable,
  type SendActionsPlacement,
  type SendMark,
} from './sendMark';

// =============================================================================
// 내 말풍선 왼쪽의 보내기 표시를 그리는 부품 (#6838, 시안 3판 P-1 ~ P-9). 자리 셈은 `sendMark.ts`, 줄의 사실은 `sendLine.ts` 다.
//
//   `useSendMark`       기다리는 글의 표시(시계 · 점 · 오프라인)와 길게 눌러 지울 수 있는지. 줄의 사건 · 기기 온라인 · 1.5초 · 10초에 다시 잰다.
//   `SendPendingMark`   [점 셋][4][시계 12] — 폭 29를 늘 차지한다(점이 서기 전에도: 10초에 시계가 줄을 옮기지 않게).
//   `SendFailSide`      실패한 말풍선 옆 칸. 칸의 폭을 재서 아이콘 둘을 말풍선 옆 마지막 글줄 가운데에 절대 배치로 세운다(줄 높이 0).
//                       옆자리가 모자라면(폭 320의 가장 긴 말풍선) 아무것도 그리지 않고 `onBelow` 로 알린다 — 그때는 `SendFailBelow`.
//   `SendFailBelow`     말풍선 아래 오른쪽의 아이콘 둘(말풍선과의 틈 2, 간격은 기준 그대로).
//   `SendFailOver`      덩어리(코드 블록)로 끝나는 글 아래 시각 줄 위에 겹쳐 선 아이콘 둘(줄 높이 0 — 시계 → 점 → 실패 높이 변화 0).
// =============================================================================

/** 기다리는 글의 표시. 실패한 글은 `none` 이다. */
export function useSendMark(pending: PendingMessage): {
  mark: SendMark;
  discard: {offered: boolean; enabled: boolean};
} {
  const [, setTick] = useState(0);
  const id = pending.clientMsgId;
  // 줄이 모르는 행의 시작: 보낸 때. 실패한 행을 다시 보내면 새 시도라 그때부터 다시 센다(#4455 `useSlowSend` 와 같은 규칙 — 보낸 시각을 그대로
  // 두는 재시도가 곧바로 시계를 띄우지 않는다). 줄이 아는 행은 줄의 이번 5분 시작(`firstSentAt`)이 이긴다.
  const localStart = useRef(pending.createdAtMs);
  const lastStatus = useRef(pending.status);
  if (lastStatus.current === 'failed' && pending.status !== 'failed') localStart.current = Date.now();
  lastStatus.current = pending.status;
  useEffect(() => {
    const bump = () => setTick(tick => tick + 1);
    const stopLine = listenSendLine(event => {
      if (event.clientMsgId === id) bump();
    });
    const stopOnline = listenSendLineOnline(bump);
    return () => {
      stopLine();
      stopOnline();
    };
  }, [id]);
  const now = Date.now();
  const entry = sendLineEntry(id);
  const row = {status: pending.status, createdAtMs: localStart.current};
  const mark = sendMarkOf(row, entry, now, deviceOnlineNow());
  const next = nextSendMarkAt(row, entry, now);
  useEffect(() => {
    if (next === null) return undefined;
    const timer = setTimeout(() => setTick(tick => tick + 1), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next]);
  return {mark, discard: pending.status === 'failed' ? {offered: false, enabled: false} : waitingDiscardable(entry, now)};
}

/** 확정본으로 교체되거나 실패할 때까지 그리던 표시를 그대로 지운다. */
export function useSendTransition(mark: SendMark, failed: boolean, settling: boolean, reduce: boolean) {
  const done = failed || settling;
  const [last, setLast] = useState(mark);
  const [wasDone, setWasDone] = useState(done);
  const [tone, setTone] = useState<Animated.Value>();
  if (!done && last !== mark) setLast(mark);
  if (done !== wasDone) {
    setWasDone(done);
    setTone(done && !reduce ? new Animated.Value(0) : undefined);
  }
  useEffect(() => {
    if (!tone) return undefined;
    if (reduce) {
      tone.setValue(1);
      return undefined;
    }
    const run = Animated.timing(tone, {toValue: 1, duration: SEND_BUBBLE_TONE_MS, easing: EASE_OUT, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [tone, reduce]);
  if (done && reduce && last !== 'none') setLast('none');
  const leaving = done && !reduce && last !== 'none';
  const finish = React.useCallback(() => setLast('none'), []);
  return {shown: done ? (leaving ? last : 'none') : mark, leaving, finish, tone};
}

/** 0 → 1, 동작 줄이기면 곧바로. */
function useFadeIn(ms: number, reduceMotion: boolean, leave?: () => void): Animated.Value {
  const [value] = useState(() => new Animated.Value(reduceMotion ? 1 : 0));
  useEffect(() => {
    if (reduceMotion) {
      value.setValue(1);
      return undefined;
    }
    const run = Animated.timing(value, {
      toValue: leave ? 0 : 1,
      duration: leave ? SEND_MARK_LEAVE_MS : ms,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    run.start(result => {
      if (result?.finished) leave?.();
    });
    return () => run.stop();
  }, [value, ms, reduceMotion, leave]);
  return value;
}

/** 점 셋. 시계 쪽 점부터 바깥(왼쪽)으로 0.4초마다 하나씩 켜지고(120ms), 셋이 다 차면 처음으로. 동작 줄이기면 셋이 가만히 서 있다. */
function SendDots({shown, reduceMotion}: {shown: boolean; reduceMotion: boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const [box] = useState(() => new Animated.Value(shown ? (reduceMotion ? 1 : 0) : 0));
  const [dots] = useState(() => [0, 1, 2].map(() => new Animated.Value(reduceMotion ? 1 : 0)));
  useEffect(() => {
    if (!shown) {
      box.setValue(0);
      return undefined;
    }
    if (reduceMotion) {
      box.setValue(1);
      for (const dot of dots) dot.setValue(1);
      return undefined;
    }
    const appear = Animated.timing(box, {toValue: 1, duration: SEND_MARK_APPEAR_MS, easing: EASE_OUT, useNativeDriver: true});
    const fill = (dot: Animated.Value) =>
      Animated.timing(dot, {toValue: 1, duration: SEND_DOT_FILL_MS, easing: EASE_OUT, useNativeDriver: true});
    const rest = Animated.delay(SEND_DOT_STEP_MS - SEND_DOT_FILL_MS);
    const cycle = Animated.loop(
      Animated.sequence([
        Animated.parallel(dots.map(dot => Animated.timing(dot, {toValue: 0, duration: 0, useNativeDriver: true}))),
        fill(dots[0]),
        rest,
        fill(dots[1]),
        rest,
        fill(dots[2]),
        rest,
      ]),
    );
    appear.start();
    cycle.start();
    return () => {
      appear.stop();
      cycle.stop();
    };
  }, [shown, reduceMotion, box, dots]);
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.dots, {opacity: box}]}
      testID={shown ? 'pending-dots' : 'pending-dots-hold'}>
      {dots.map((dot, index) => (
        <Animated.View key={index} style={[styles.dot, {opacity: dot}]} />
      ))}
    </Animated.View>
  );
}

/**
 * 시계 + 점(폭 29). 낭독: 시계는 「전송 중」(오프라인이면 「연결되면 보낼게요」), 점이 서는 순간 한 번 「다시 보내는 중」.
 * `float` 를 주면 시각이 없는 줄의 자리(다시 보내기 아이콘이 설 바로 그 자리 — 가운데가 같다)에 절대 배치로 선다.
 */
export function SendPendingMark({
  mark,
  reduceMotion,
  float,
  leave,
}: {
  leave?: () => void;
  mark: Exclude<SendMark, 'none'>;
  reduceMotion: boolean;
  /** 시각이 없는 줄: 옆 칸 아래 끝에서 마지막 글줄 가운데까지(pt). */
  float?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const opacity = useFadeIn(SEND_MARK_APPEAR_MS, reduceMotion, leave);
  const dotted = mark === 'dots';
  const announced = useRef(false);
  useEffect(() => {
    if (!dotted || announced.current) return;
    announced.current = true;
    AccessibilityInfo.announceForAccessibility(formatMessage('timeline.send.retrying'));
  }, [dotted, formatMessage]);
  return (
    <Animated.View
      style={[
        styles.mark,
        {opacity},
        float === undefined ? null : [styles.markFloat, {bottom: float - SEND_MARK.clock / 2}],
      ]}
      testID="pending-mark">
      <SendDots shown={dotted} reduceMotion={reduceMotion} />
      <Image
        accessible
        accessibilityLabel={formatMessage(mark === 'offline' ? 'timeline.send.waitingOnline' : 'chat.pending.sending')}
        source={CONV_ICONS.clock}
        style={styles.clock}
        testID="pending-slow"
      />
    </Animated.View>
  );
}

interface FailActionsProps {
  /** 실패 아이콘 쪽 한 칸: 거절된 글은 연필(「입력창으로」), 아니면 다시 보내기. */
  onResend?: () => void;
  onPencil?: () => void;
  pencilLabel?: string;
  /** 입력창에 쓰던 글이 있어 연필이 흐리게 막혔다. */
  pencilBlocked?: boolean;
  onDiscard?: () => void;
  reduceMotion: boolean;
}

function FailButtons({
  onResend,
  onPencil,
  pencilLabel,
  pencilBlocked = false,
  onDiscard,
  shift = 0,
}: Omit<FailActionsProps, 'reduceMotion'> & {shift?: number}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  // 누르는 자리만 말풍선 쪽으로 밀리고 아이콘은 제자리다: 누르는 자리 안에서 거꾸로 옮겨 선다.
  const glyphShift = shift === 0 ? null : {transform: [{translateX: -shift}]};
  return (
    <>
      {onDiscard ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('timeline.send.discard')}
          onPress={onDiscard}
          style={({pressed}) => [styles.hit, pressed && styles.pressed]}
          testID="pending-discard">
          <Image source={SHELL_ICONS.x} style={[styles.discardGlyph, glyphShift]} />
        </Pressable>
      ) : null}
      {onPencil ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pencilLabel ?? formatMessage('timeline.send.toComposer')}
          accessibilityHint={pencilBlocked ? formatMessage('timeline.send.toComposerBlocked') : undefined}
          accessibilityState={{disabled: pencilBlocked}}
          disabled={pencilBlocked}
          onPress={onPencil}
          style={({pressed}) => [styles.hit, pressed && styles.pressed]}
          testID="pending-pencil">
          <Image source={CARD_ICONS.pencil} style={[styles.resendGlyph, pencilBlocked && styles.blocked, glyphShift]} />
        </Pressable>
      ) : onResend ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage(CONNECTION_KEYS.resend)}
          onPress={onResend}
          style={({pressed}) => [styles.hit, pressed && styles.pressed]}
          testID="pending-resend">
          <Image source={CARD_ICONS.refresh} style={[styles.resendGlyph, glyphShift]} />
        </Pressable>
      ) : null}
    </>
  );
}

/**
 * 실패한 말풍선의 옆 칸. 칸의 폭을 재서 아이콘 둘을 세운다.
 * 칸 자체는 흐름에 높이가 없다: 아이콘 줄은 절대 배치이고 시각은 내려놓았다(실패한 동안 시각은 보이지 않는다).
 */
export function SendFailSide({
  center,
  bubblePadX,
  onPlacement,
  ...actions
}: FailActionsProps & {
  /** 칸 아래 끝(= 말풍선 아래 끝)에서 마지막 글줄 가운데까지. */
  center: number;
  bubblePadX: number;
  onPlacement?: (placement: SendActionsPlacement) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  // 재기 전에는 기준 꼴(옆, 밀림 0)로 선다 — 첫 프레임은 240ms 페이드의 0이라 보이지 않고, 재면 곧바로 제자리(또는 아래)로 간다.
  const [placement, setPlacement] = useState<SendActionsPlacement | null>(null);
  const shown = placement ?? UNMEASURED;
  const opacity = useFadeIn(SEND_FAIL_APPEAR_MS, actions.reduceMotion);
  const onLayout = (event: LayoutChangeEvent) => {
    const next = sendActionsPlacement(sendSideRoom(event.nativeEvent.layout.width), bubblePadX);
    if (placement !== null && placement.below === next.below && placement.shift === next.shift) return;
    setPlacement(next);
    onPlacement?.(next);
  };
  return (
    <View onLayout={onLayout} style={styles.side} testID="pending-fail-side">
      {!shown.below ? (
        // 절대 배치의 기준은 이 옆 칸이다(말풍선 아래 끝과 같은 높이) — 감싸개를 두면 그 감싸개(칸의 맨 위)가 기준이 되어 아이콘이 말풍선 높이만큼 뜬다.
        <Animated.View
          style={[
            styles.sideActions,
            {opacity, right: -(SEND_MARK.sideGap - SEND_MARK.hitGap) - shown.shift, bottom: center - SEND_MARK.hit / 2},
          ]}
          testID="pending-fail-actions">
          <FailButtons {...actions} shift={shown.shift} />
        </Animated.View>
      ) : null}
    </View>
  );
}

const UNMEASURED: SendActionsPlacement = {below: false, shift: 0};

/**
 * 덩어리(코드 블록)로 끝나는 글 아래 한 줄의 아이콘 둘(#6898, Acceptance 3). 시각을 내려놓은 줄(`line` — 기다림 · 확정본과 같은 높이)
 * 위에 겹쳐 서서 줄 높이를 보태지 않는다: 시계 → 점 → 실패 내내 그 줄은 확정본의 시각 줄과 같은 높이다. 누르는 자리 44는 그대로이고
 * 줄 가운데에 맞춰 위아래로 넘친다(`SendFailSide` 와 같은 길).
 */
export function SendFailOver({line, reduceMotion, ...buttons}: FailActionsProps & {line: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const opacity = useFadeIn(SEND_FAIL_APPEAR_MS, reduceMotion);
  return (
    <View testID="pending-fail-over">
      {line}
      <Animated.View pointerEvents="box-none" style={[styles.overActions, {opacity}]} testID="pending-fail-over-actions">
        <FailButtons {...buttons} />
      </Animated.View>
    </View>
  );
}

/** 말풍선 아래 오른쪽의 아이콘 둘(폭 320의 가장 긴 말풍선). */
export function SendFailBelow({reduceMotion, ...buttons}: FailActionsProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <FadeIn reduceMotion={reduceMotion}>
      <View style={styles.below} testID="pending-fail-below">
        <FailButtons {...buttons} />
      </View>
    </FadeIn>
  );
}

function FadeIn({reduceMotion, children}: {reduceMotion: boolean; children: React.ReactNode}): React.JSX.Element {
  const opacity = useFadeIn(SEND_FAIL_APPEAR_MS, reduceMotion);
  return <Animated.View style={{opacity}}>{children}</Animated.View>;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    mark: {
      width: SEND_MARK_WIDTH,
      height: SEND_MARK.clock,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: SEND_MARK.dotsGap,
    },
    // 시각이 없는 줄: 옆 칸 오른쪽 끝에서 14 — 시계의 가운데가 다시 보내기 아이콘이 설 자리의 가운데다. 절대 배치라 줄 높이 0.
    markFloat: {position: 'absolute', right: SEND_UNTIMED_CLOCK_RIGHT},
    clock: {width: SEND_MARK.clock, height: SEND_MARK.clock, tintColor: color.textMuted},
    // 시계 쪽 점이 먼저 켜진다: 줄의 순서를 뒤집어 첫 점이 시계 곁에 선다.
    dots: {width: SEND_DOTS_WIDTH, flexDirection: 'row-reverse', alignItems: 'center', gap: SEND_MARK.dotGap},
    dot: {
      width: SEND_MARK.dot,
      height: SEND_MARK.dot,
      borderRadius: SEND_MARK.dot / 2,
      backgroundColor: color.textMuted,
    },
    // 실패 칸: 말풍선 옆 남는 자리를 다 받아 폭을 잰다. 흐름에 높이가 없다.
    side: {flexGrow: 1, flexShrink: 1, minWidth: 0, alignSelf: 'stretch'},
    sideActions: {position: 'absolute', flexDirection: 'row'},
    below: {flexDirection: 'row', justifyContent: 'flex-end', paddingTop: SEND_MARK.hitGap},
    // 덩어리 아래 줄 위의 아이콘 줄: 줄 상자를 다 덮고 가운데에 선다 — 44 칸이 줄보다 높아 위아래로 같게 넘친다. 흐름에 높이가 없다.
    overActions: {position: 'absolute', top: 0, bottom: 0, right: 0, flexDirection: 'row', alignItems: 'center'},
    hit: {
      width: SEND_MARK.hit,
      height: SEND_MARK.hit,
      alignItems: 'center',
      justifyContent: 'center',
    },
    resendGlyph: {width: SEND_MARK.icon, height: SEND_MARK.icon, tintColor: color.textMuted},
    discardGlyph: {width: SEND_MARK.icon, height: SEND_MARK.icon, tintColor: color.danger},
    blocked: {opacity: DISABLED_OPACITY},
    pressed: {opacity: PRESSED_OPACITY},
  });
