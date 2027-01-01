import type {Expression} from '@momo/core/features/expressions/types';
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  Animated,
  Image,
  PanResponder,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
  type GestureResponderEvent,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {LONG_PRESS_MS} from '@momo/core/features/timeline/longPressModel';
import {QuietButton, Sentence} from '../../design/atoms';
import {CONV_ICON_SIZE, CONV_ICONS} from '../../design/icons';
import {EASE_OUT, SUGGEST_PEEK_MS, SUGGEST_PEEK_START_SCALE, SUGGEST_ROW_ENTER_MS, SUGGEST_ROW_LEAVE_MS, SUGGEST_ROW_OFFSET} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {font, line, radius, slopTo, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {WORD} from '../../lib/techWords';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useHoldEdgeSwipe} from '../../nav/EdgeSwipeBack';
import {CONV} from '../conversation/convDesign';
import {ComposerExpressionPlate, plateSize, type PlateGrowth} from './ComposerExpressionPlate';
import {FittedExpression} from './FittedExpression';
import {SuggestCellFace} from './SuggestCellFace';
import {useExpressionMessages} from './useExpressionMessages';

// =============================================================================
// 입력창 위의 이모티콘 추천 줄 - 폰 (#5478 → #8110, 웹 `ComposerExpressionSuggest.tsx` #8109 의 짝).
//
// 입력창과 같은 폭의 알약 하나에 ⇄(다음 다섯) · 그림 다섯 칸 · 세로줄 · ✕ 가 선다: 안내 글이 없다(이름은 낭독용 접근성 이름에만). 언제 뜨고 지는지·고른 뒤 남는지는 코어
// `suggestPace` 와 `useExpressionSuggest` 가 정한다. 이 파일이 더하는 것은 자리와 모양과 손짓이다.
//
// 고른 뒤: 그림이 줄 위의 어두운 판에 크게 서고(`ComposerExpressionPlate`) **줄은 남는다**. 다른 칸을 누르면 바로 바뀌고, 고른 칸을 한 번 더 누르면 보낸다.
//
// 자리: **도크 밖으로 뜬다 - 흐름에 들지 않는다.** 멘션 목록(#3661)과 같은 자리·같은 규칙이라 줄이 서고 바뀌고 져도, 판과 크게 보기와 「되돌리기」가 서도 입력창과 대화가 0pt 움직인다
// (#4619·#5452). 바깥 칸은 `box-none` 이라 줄 둘레는 아래 목록이 그대로 받는다. 띠는 입력 알약 폭 전체다(#5492). 그림 수가 바뀌어도 칸 크기와 ✕ 의 자리가 그대로고, ⇄ 가 없을 때도 그 자리를 비워 둔다.
//
// 칸: 양 끝의 44 둘과 세로줄을 뺀 폭을 다섯으로 나눈다(`suggestCellWidth`, 72 까지, 바닥은 엄지 크기 44). 키는 66 이다. 줄의 그림은 멈춰 있다.
//
// 손짓 넷이 한 줄에 산다. 손가락이 닿아 있는 동안 줄은 바뀌지도 사라지지도 않는다(`onHold`).
//   · 누르기: 고른다(호출한 쪽이 판에 올린다). 고른 칸이면 보낸다. 그림이 바뀐 지 0.2초 안에 닿은 손가락은 앞 그림을 보고 누른 것이라 받지 않는다(`FRESH_MS`, 닿은 때로 잰다).
//   · 꾹 누르기: 그 그림이 위에 크게 서서 움직인다(동작 줄이기에서는 멈춘 그림: `ExpressionImage`). 누른 채 옆으로 밀면 다른 그림으로 바뀌고 떼면 닫힌다. 이 손가락은 **아무것도 고르지 않는다**:
//     `Pressable` 은 꾹 누른 뒤 칸을 나갔다 돌아온 손가락에 `onPress` 를 부르므로 여기서 따로 막는다(`held`). 그동안은 쓸어내리기도, 화면 가장자리 밀기(뒤로)도 쉰다
//     (`useHoldEdgeSwipe`): 첫 칸이 왼쪽 가장자리 24pt 안에서 시작해서, 막지 않으면 옆으로 미는 손가락이 대화를 닫는다.
//   · 아래로 쓸어내리기: 「이번만 닫기」다. 다음 말까지 닫아 두고 끄지는 않는다. 띠가 손가락을 따라 내려가고 놓을 때 `SWIPE_DISMISS_PT` 넘게 내렸거나 빠르게 튕겼으면 닫는다.
//   · ✕: 이 대화에서 비슷한 말까지 끈다. 5초 동안 「되돌리기」가 같은 자리에 선다.
// 고른 그림이 이미 크게 서 있는 동안에는 꾹 누르기가 쉰다.
// 낭독: 칸과 ✕ 는 단추이고 동작 목록에 「이번만 닫기」가 있다. 두 손가락 Z(나가기)도 같다. 크게 보기는 눈으로만 보는 것이라 낭독에서 빠진다.
// =============================================================================

/** 칸의 시험 열쇠. 파생 열쇠는 JSX 밖에서 만든다: 직접 문구 장부는 JSX 표현식 안의 문자열 조각을 문구로 센다. */
const itemTestId = (name: string) => `composer-expression-suggest-item-${name}`;
const TRAY_TEST_ID = 'composer-expression-suggest';

/** 알약의 키와 안쪽 여백, 칸의 키. */
const TRAY_HEIGHT = 72;
const TRAY_PAD = space.xs;
const CELL_HEIGHT = 66;
/** 칸이 넓은 화면에서 자랄 수 있는 끝. */
const CELL_MAX = 72;
/** 그림의 한 변은 이보다 크지 않고, 칸 가로에서 둘레 여백을 뺀 만큼이다. */
const PICTURE_MAX = 60;
const CELL_PAD = 3;
const CELLS = 5;
/** 양 끝의 자리(⇄ · ✕): 눌림 면 그대로다. */
const END = TOUCH_TARGET;
/** ✕ 의 보이는 지름. */
const MUTE_SIZE = 28;
const MUTE_SLOP = slopTo(MUTE_SIZE);
/** 칸과 ✕ 사이의 세로줄. */
const RULE = {width: 1, height: 28} as const;

/** ⇄ 의 자리. 다섯 칸을 엄지 크기로 두고도 양 끝이 들어갈 때만 있다: 가장 좁은 폰(320)에서는 돋보기가 나머지를 보인다. */
export const suggestTurnWidth = (trayWidth: number): number => (trayWidth >= 2 * TRAY_PAD + 2 * END + RULE.width + CELLS * TOUCH_TARGET ? END : 0);
/** 칸의 가로(pt): 이 폭의 띠에 다섯 칸과 양 끝이 다 들어가는 가장 큰 값, 44~72. 그림 수로 바뀌지 않는다(칸의 크기가 흔들리지 않게). */
export function suggestCellWidth(trayWidth: number): number {
  return Math.max(TOUCH_TARGET, Math.min(CELL_MAX, Math.floor((trayWidth - 2 * TRAY_PAD - END - suggestTurnWidth(trayWidth) - RULE.width) / CELLS)));
}
const pictureSide = (cell: number) => Math.min(PICTURE_MAX, cell - 2 * CELL_PAD);

/** 크게 보기 카드의 한 변과 안쪽 여백. */
const PEEK_SIZE = 176;
const PEEK_PAD = space.md;
/** 위에 자리가 모자라도(작은 화면 + 키보드) 이보다 작아지지 않는다: 줄의 그림보다는 늘 크다. */
const PEEK_MIN = 112;

/** 그림이 바뀐 지 이만큼 안에 닿은 손가락은 고르기로 치지 않는다(밀리초). */
export const FRESH_MS = 200;

/** 쓸어내리기를 가져가기 시작하는 문턱(pt). 이보다 덜 움직인 손가락은 탭이거나 떨림이다(사진 뷰어 `CLAIM_SLOP_PT` 와 같은 값). */
const SWIPE_CLAIM_PT = 8;
/** 놓을 때 이만큼(pt) **넘게** 내렸으면 닫는다: 엄지 크기의 반. 띠가 입력창 바로 위라 짧은 거리로 정한다. */
export const SWIPE_DISMISS_PT = TOUCH_TARGET / 2;
/** 놓는 순간 아래로 이 속도(pt/ms, `PanResponder` 의 `vy` 단위)를 **넘게** 움직였으면 거리와 무관하게 닫는다. 사진 뷰어의 700pt/s 와 같다. */
const SWIPE_DISMISS_VELOCITY = 0.7;
/** 끄는 동안 띠가 밀려 내려가는 최대 거리(pt). */
const SWIPE_TRAVEL_PT = TOUCH_TARGET;

/** 이 손가락을 쓸어내리기로 가져가는가: 아래로, 문턱을 넘게, 세로가 가로보다 크게. */
function claimsSuggestSwipe(dx: number, dy: number): boolean {
  return dy > SWIPE_CLAIM_PT && dy > Math.abs(dx);
}

/** 놓을 때 닫는가: 문턱 넘게 내렸거나 아래로 빠르게 튕겼다. */
function dismissesSuggestSwipe(dy: number, vy: number): boolean {
  return dy > SWIPE_DISMISS_PT || vy > SWIPE_DISMISS_VELOCITY;
}

/** 칸·✕ 의 접근성 동작 이름(「이번만 닫기」). 이름은 코드의 값이고 읽히는 이름은 사전의 `expressions.suggest.dismiss` 다. */
const DISMISS_ACTION = 'momoSuggest:dismiss';

/** 줄에 닿은 손가락 하나. 화면의 다른 곳(대화 목록)에 얹힌 손가락과 섞이지 않게 번호로 따라간다. */
interface Touch {
  /** 손가락 번호. 아무도 없으면 `null`. */
  id: string | null;
  /** 그림이 바뀐 직후에 닿았다: 아무것도 고르지 않는다. */
  stale: boolean;
  /** 꾹 눌러 크게 보는 중(또는 보고 난 뒤 아직 안 뗐다): 아무것도 고르지 않는다. */
  held: boolean;
  /** 닿은 자리(화면 좌표)와, 거기서 칸 하나 넘게 벗어났는가: 벗어나면 고르기를 거둔다. */
  x: number;
  y: number;
  strayed: boolean;
  /** 첫 칸의 왼쪽 끝(화면 좌표). */
  left: number;
  /** 누른 칸의 위 끝(화면 좌표). */
  top: number;
}
const NO_TOUCH: Touch = {id: null, stale: false, held: false, x: 0, y: 0, strayed: false, left: 0, top: 0};
const NONE: readonly Expression[] = [];

/** 이 알림에서 우리가 따라가는 손가락. 다른 손가락의 알림이면 없다. */
const mine = (touch: Touch, event: GestureResponderEvent) => event.nativeEvent.changedTouches.find(finger => finger.identifier === touch.id);
/** 새로 닿은 손가락을 따라가는가: 따라가던 손가락이 아직 닿아 있으면 아니다. 떼는 알림을 놓친 손가락은 목록에 없으니 넘겨받는다. */
const takesOver = (touch: Touch, event: GestureResponderEvent) =>
  touch.id === null || touch.id === event.nativeEvent.changedTouches[0].identifier || !event.nativeEvent.touches.some(finger => finger.identifier === touch.id);

export interface ComposerExpressionSuggestProps {
  /** 지금 줄에 선 그림들(1~5). */
  items: readonly Expression[];
  /** 넘길 묶음이 더 있다. */
  turns: boolean;
  /** 보내려고 고른 그림. 없으면 `null`. */
  picked: Expression | null;
  /** 고른 그림을 더는 쓸 수 없다(숨김·삭제). */
  unavailable: boolean;
  /** 방금 끈 낱말(되돌릴 수 있는 동안). */
  muted: string | null;
  /** 그림을 눌렀다. 고른 칸이면 보내기다. */
  onPick: (item: Expression) => void;
  /** ⇄: 다음 다섯. */
  onTurn: () => void;
  /** 판의 ✕: 고른 그림을 뺀다. */
  onDrop: () => void;
  /** 돋보기. 모을 것이 없으면 주지 않는다. */
  onSimilar?: () => void;
  /** ✕: 이 대화에서 비슷한 말까지 끈다. */
  onMute: () => void;
  onUnmute: () => void;
  /** 「이번만 닫기」(쓸어내리기·접근성 동작): 다음 말까지 닫아 둔다. 끄지 않는다. */
  onDismiss: () => void;
  /** 줄에 손가락이 있다/없다. */
  onHold: (on: boolean) => void;
  /** 알약이 화면 가장자리에서 뜬 거리. 띠의 양끝이 알약의 양쪽 가장자리와 맞는다. */
  marginHorizontal: number;
}

/** 늘 마운트되어 있다: 줄이 지는 짧은 움직임(마지막 그림이 옅어진다)을 이 부품이 쥔다. 아무것도 없으면 아무것도 그리지 않는다. */
export function ComposerExpressionSuggest({
  items,
  turns,
  picked,
  unavailable,
  muted,
  marginHorizontal,
  onUnmute,
  onPick,
  onTurn,
  onDrop,
  onSimilar,
  onMute,
  onDismiss,
  onHold,
}: ComposerExpressionSuggestProps) {
  const formatMessage = useExpressionMessages();
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const from = useRef<PlateGrowth | null>(null);
  const open = items.length > 0;
  const [held, setHeld] = useState(items);
  if (open && items !== held) setHeld(items);
  const shown = open ? items : held;
  const leaving = !open && held.length > 0;
  // 사람이 닫았으면(보내기·끄기·쓸어내리기) 지는 움직임이 없다: 그 자리에 「되돌리기」가 바로 선다.
  const byHand = useRef(false);
  const presence = useRef(new Animated.Value(0)).current;

  useLayoutEffect(() => {
    if (open) {
      byHand.current = false;
      if (reduceMotion.current) presence.setValue(1);
      else Animated.timing(presence, {toValue: 1, duration: SUGGEST_ROW_ENTER_MS, easing: EASE_OUT, useNativeDriver: true}).start();
      return undefined;
    }
    const clear = () => {
      presence.stopAnimation();
      presence.setValue(0);
      setHeld(NONE);
    };
    if (byHand.current || reduceMotion.current) {
      clear();
      return undefined;
    }
    Animated.timing(presence, {toValue: 0, duration: SUGGEST_ROW_LEAVE_MS, easing: EASE_OUT, useNativeDriver: true}).start();
    const gone = setTimeout(clear, SUGGEST_ROW_LEAVE_MS);
    return () => clearTimeout(gone);
  }, [open, presence, reduceMotion]);

  // 눌린 ✕ 가 사라지고 iOS 에는 live region 이 없다 - 무엇이 꺼졌는지 소리로 알린다(미리 보기 ✕ 와 같은 길).
  const mutedText = muted === null ? null : formatMessage('expressions.suggest.muted', {word: muted});
  useEffect(() => {
    if (mutedText !== null) AccessibilityInfo.announceForAccessibility(mutedText);
  }, [mutedText]);

  if (shown.length === 0 && mutedText === null && picked === null) return null;
  const closing =
    <Args extends unknown[]>(act: (...args: Args) => void) =>
    (...args: Args) => {
      byHand.current = true;
      act(...args);
    };
  return (
    <View style={[styles.host, {paddingHorizontal: marginHorizontal}]} pointerEvents="box-none" testID="composer-expression-suggest-host">
      {mutedText !== null ? (
        <View style={styles.undo} testID="composer-expression-suggest-undo">
          <Sentence style={styles.undoText}>{mutedText}</Sentence>
          <QuietButton
            size="small"
            label={formatMessage('expressions.suggest.unmute')}
            onPress={() => onUnmute()}
            testID="composer-expression-suggest-unmute"
          />
        </View>
      ) : null}
      {picked !== null ? (
        <ComposerExpressionPlate expression={picked} unavailable={unavailable} from={from} onDrop={onDrop} onSimilar={onSimilar} />
      ) : null}
      {shown.length > 0 ? (
        <Tray
          items={shown}
          turns={turns}
          chosenId={picked?.id ?? null}
          leaving={leaving}
          presence={presence}
          from={from}
          onPick={item => {
            byHand.current = item.id === picked?.id;
            onPick(item);
          }}
          onTurn={onTurn}
          onMute={closing(onMute)}
          onDismiss={closing(onDismiss)}
          onHold={onHold}
          marginHorizontal={marginHorizontal}
        />
      ) : null}
    </View>
  );
}

function Tray({
  items,
  turns,
  chosenId,
  leaving,
  presence,
  from,
  onPick,
  onTurn,
  onMute,
  onDismiss,
  onHold,
  marginHorizontal,
}: Pick<ComposerExpressionSuggestProps, 'items' | 'turns' | 'onPick' | 'onTurn' | 'onMute' | 'onDismiss' | 'onHold' | 'marginHorizontal'> & {
  chosenId: string | null;
  leaving: boolean;
  presence: Animated.Value;
  from: React.MutableRefObject<PlateGrowth | null>;
}) {
  const formatMessage = useExpressionMessages();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const {width: windowWidth, height: windowHeight} = useWindowDimensions();
  // 띠의 폭은 첫 프레임부터 안다(창 폭 - 양쪽 여백). 창보다 좁은 자리(넓은 화면의 옆 칸)에서만 잰 값이 다르다.
  const [measured, setMeasured] = useState<number | null>(null);
  const trayWidth = measured ?? windowWidth - 2 * marginHorizontal;
  const cell = suggestCellWidth(trayWidth);
  const side = pictureSide(cell);
  /** 첫 칸의 왼쪽 끝. 칸들은 양 끝 사이의 가운데에 선다. */
  const turnWidth = suggestTurnWidth(trayWidth);
  const firstCell = TRAY_PAD + turnWidth + (trayWidth - 2 * TRAY_PAD - END - turnWidth - RULE.width - items.length * cell) / 2;
  const middleOf = (index: number) => firstCell + (index + 0.5) * cell;
  const {picture} = plateSize(windowHeight);
  const [peeked, setPeeked] = useState<string | null>(null);
  const [room, setRoom] = useState(PEEK_SIZE);
  const peek = leaving || chosenId !== null ? undefined : items.find(item => item.id === peeked);
  useHoldEdgeSwipe(peek !== undefined);

  const touch = useRef(NO_TOUCH);
  const settling = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const changedAt = useRef(0);
  useLayoutEffect(() => {
    changedAt.current = performance.now();
  }, [items]);
  useEffect(() => () => clearTimeout(settling.current), []);

  // 손가락은 응답자가 누구든 띠까지 올라오는 날 터치로 본다(`composer-bar` 와 같은 길): 관찰만 하고 가져가지 않는다.
  const onTouchStart = (event: GestureResponderEvent) => {
    if (!takesOver(touch.current, event)) return;
    clearTimeout(settling.current);
    const {identifier: id, pageX, pageY} = event.nativeEvent.changedTouches[0];
    touch.current = {...touch.current, id, stale: performance.now() - changedAt.current < FRESH_MS, held: false, x: pageX, y: pageY, strayed: false};
    onHold(true);
  };
  const onCellTouchStart = (index: number) => (event: GestureResponderEvent) => {
    if (!takesOver(touch.current, event)) return;
    // 칸이 띠보다 먼저 듣는다: 번호는 여기서 적고 나머지는 띠의 `onTouchStart` 가 채운다.
    const {identifier: id, pageX, pageY, locationX, locationY} = event.nativeEvent.changedTouches[0];
    touch.current = {...touch.current, id, left: pageX - locationX - index * cell, top: pageY - locationY};
  };
  const onTouchMove = (event: GestureResponderEvent) => {
    const finger = mine(touch.current, event);
    if (finger === undefined) return;
    const {pageX, pageY} = finger;
    if (Math.hypot(pageX - touch.current.x, pageY - touch.current.y) > cell) touch.current = {...touch.current, strayed: true};
    if (!touch.current.held) return;
    const at = Math.floor((pageX - touch.current.left) / cell);
    const over = items[Math.max(0, Math.min(items.length - 1, at))];
    if (over.id !== peeked) setPeeked(over.id);
  };
  const onTouchEnd = (event: GestureResponderEvent) => {
    if (mine(touch.current, event) === undefined) return;
    setPeeked(null);
    // 같은 손가락의 `onPress` 가 이 알림보다 늦게 와도 막히도록 한 틱 뒤에 놓는다.
    clearTimeout(settling.current);
    settling.current = setTimeout(() => {
      touch.current = NO_TOUCH;
      onHold(false);
    }, 0);
  };
  const onLongPress = (item: Expression) => () => {
    touch.current = {...touch.current, held: true};
    // 위쪽 끝은 대화의 머리 줄이다: 그 아래에 들어갈 만큼만 크게 선다.
    setRoom(touch.current.top - TRAY_PAD - space.sm - insets.top - CONV.headHeight);
    setPeeked(item.id);
  };
  const press = (act: () => void) => () => {
    const {stale, held, strayed} = touch.current;
    if (!stale && !held && !strayed) act();
  };
  // `Pressable` 은 손가락이 조금이라도 움직이면 그것이 누른 칸 안인지를 JS 가 아는 자리로 본다. 그런데 키보드가 올라온 동안 도크는 **네이티브 변환**으로 키보드 높이만큼 떠 있어서
  // (`keyboardPane.tsx`) 그 자리가 실제보다 아래다: 1pt 만 떨려도 「칸을 벗어났다」가 되어 누르기도 꾹 누르기도 끊긴다(시뮬레이터 실측). 세로는 창 높이만큼 놓아주고,
  // 정말로 벗어난 손가락은 위 `strayed` 가 화면 좌표로 거른다.
  const retention = {top: windowHeight, bottom: windowHeight, left: cell, right: cell};

  // 쓸어내리는 동안 띠가 손가락을 따라 내려가는 거리. `transform` 만 바꾼다 - 자리를 먹지 않아 도크·대화가 움직이지 않는다.
  const drag = useRef(new Animated.Value(0)).current;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const swipe = useMemo(
    () =>
      PanResponder.create({
        // 캡처 단계에서 묻는다: 칸(`Pressable`)이 먼저 응답자가 되어도 아래로 끄는 손가락은 줄이 가져간다. 탭은 문턱 안이라 칸의 것이고, 크게 보는 동안에는 가져가지 않는다.
        onMoveShouldSetPanResponderCapture: (_event, gesture) => !touch.current.held && claimsSuggestSwipe(gesture.dx, gesture.dy),
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_event, gesture) => drag.setValue(Math.min(Math.max(gesture.dy, 0), SWIPE_TRAVEL_PT)),
        onPanResponderRelease: (_event, gesture) => {
          drag.setValue(0);
          if (dismissesSuggestSwipe(gesture.dy, gesture.vy)) onDismissRef.current();
        },
        onPanResponderTerminate: () => drag.setValue(0),
      }),
    [drag],
  );
  const lift = useMemo(
    () => Animated.add(drag, presence.interpolate({inputRange: [0, 1], outputRange: [SUGGEST_ROW_OFFSET, 0]})),
    [drag, presence],
  );
  const dismissActions = [{name: DISMISS_ACTION, label: formatMessage('expressions.suggest.dismiss')}];
  const onDismissAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === DISMISS_ACTION) onDismiss();
  };
  const peekSize = Math.max(PEEK_MIN, Math.min(PEEK_SIZE, Math.floor(room)));
  const peekLeft = (index: number) => {
    return marginHorizontal + Math.max(0, Math.min(trayWidth - peekSize, middleOf(index) - peekSize / 2));
  };

  return (
    <>
      <Animated.View
        accessibilityRole="toolbar"
        accessibilityLabel={formatMessage('expressions.suggest.group')}
        accessibilityElementsHidden={leaving}
        onAccessibilityEscape={onDismiss}
        onLayout={event => setMeasured(event.nativeEvent.layout.width)}
        pointerEvents={leaving ? 'none' : 'auto'}
        style={[styles.tray, {opacity: presence, transform: [{translateY: lift}]}]}
        testID={leaving ? undefined : TRAY_TEST_ID}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        {...swipe.panHandlers}>
        <View style={[styles.end, {width: turnWidth}]}>
          {turns && turnWidth > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('expressions.suggest.next')}
              accessibilityActions={dismissActions}
              onAccessibilityAction={onDismissAction}
              pressRetentionOffset={retention}
              onPress={press(onTurn)}
              style={({pressed}) => [styles.turn, pressed && styles.pressed]}
              testID="composer-expression-suggest-turn">
              <Image source={CONV_ICONS.swap} style={styles.swap} importantForAccessibility="no" />
            </Pressable>
          ) : null}
        </View>
        <View style={styles.cells}>
          {items.map((item, index) => {
            const chosen = item.id === chosenId;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={formatMessage(chosen ? 'expressions.suggest.sendAgain' : 'expressions.suggest.pick', {name: item.displayName})}
                accessibilityState={{selected: chosen}}
                accessibilityActions={dismissActions}
                onAccessibilityAction={onDismissAction}
                pressRetentionOffset={retention}
                delayLongPress={LONG_PRESS_MS}
                onLongPress={chosenId === null ? onLongPress(item) : undefined}
                onPress={press(() => {
                  from.current = {x: middleOf(index) - trayWidth / 2, y: picture / 2 + space.sm + TRAY_HEIGHT / 2, side};
                  onPick(item);
                })}
                onTouchStart={onCellTouchStart(index)}
                style={({pressed}) => [styles.cell, {width: cell}, (peek === undefined ? pressed : peek === item) && styles.pressed]}
                testID={itemTestId(item.name)}>
                <SuggestCellFace item={item} side={side} chosen={chosen} />
              </Pressable>
            );
          })}
        </View>
        <View style={styles.rule} />
        <View style={styles.end}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('expressions.suggest.muteSimilar')}
            accessibilityActions={dismissActions}
            onAccessibilityAction={onDismissAction}
            hitSlop={MUTE_SLOP}
            pressRetentionOffset={retention}
            onPress={press(onMute)}
            style={({pressed}) => [styles.mute, pressed && styles.pressed]}
            testID="composer-expression-suggest-mute">
            <Image source={CONV_ICONS.cross} style={styles.glyph} importantForAccessibility="no" />
          </Pressable>
        </View>
      </Animated.View>
      {peek !== undefined ? <Peek item={peek} side={peekSize} left={peekLeft(items.indexOf(peek))} bottom={TRAY_HEIGHT + space.sm} /> : null}
    </>
  );
}

/** 크게 보기. 칸의 바로 위 가운데에 서고 띠의 좌우를 넘지 않는다. 보기만 하는 것이라 누를 수도 읽을 것도 없다. */
function Peek({item, side, left, bottom}: {item: Expression; side: number; left: number; bottom: number}) {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const presence = useRef(new Animated.Value(reduceMotion.current ? 1 : 0)).current;
  // 움직이는 원본이 오기 전에는 이미 받은 멈춘 그림이 같은 자리에 선다: 빈 카드가 번쩍이지 않는다.
  const [readyId, setReadyId] = useState<string | null>(null);
  const ready = readyId === item.id;
  useEffect(() => {
    if (reduceMotion.current) return;
    Animated.timing(presence, {toValue: 1, duration: SUGGEST_PEEK_MS, easing: EASE_OUT, useNativeDriver: true}).start();
  }, [presence, reduceMotion]);
  const scale = presence.interpolate({inputRange: [0, 1], outputRange: [SUGGEST_PEEK_START_SCALE, 1]});
  const inner = side - 2 * PEEK_PAD;
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[styles.peek, {width: side, height: side, left, bottom, opacity: presence, transform: [{scale}]}]}
      testID="composer-expression-suggest-peek">
      {ready ? null : (
        <View style={styles.art}>
          <FittedExpression key={item.id} item={item} size="tile" side={inner} />
        </View>
      )}
      <View style={[styles.art, !ready && styles.unseen]}>
        <FittedExpression key={item.id} item={item} size="large" side={inner} onReady={() => setReadyId(item.id)} />
      </View>
    </Animated.View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 도크 밖으로 뜨는 칸: 멘션 목록과 같은 앵커(`bottom: 100%`)다. 알약과의 틈은 아래 `marginBottom`. 바깥 칸은 눌림을 받지 않고(`box-none`) 안쪽만 받는다.
    host: {position: WORD.absolute, left: 0, right: 0, bottom: '100%', zIndex: 1, marginBottom: space.sm, gap: space.sm},
    // 폭을 가두지 않는다: 바깥 칸의 폭에서 양쪽 여백을 뺀 만큼, 곧 입력 알약의 폭 전체다(#5492). 그림은 가운데, ⇄ 는 왼쪽 끝, ✕ 는 오른쪽 끝이다.
    tray: {
      flexDirection: WORD.row,
      alignItems: WORD.center,
      height: TRAY_HEIGHT,
      paddingHorizontal: TRAY_PAD - StyleSheet.hairlineWidth,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      backgroundColor: color.surface,
      boxShadow: color.elevationFloat,
    },
    end: {width: END, height: END, alignItems: WORD.center, justifyContent: WORD.center},
    turn: {width: END, height: END, borderRadius: radius.pill, alignItems: WORD.center, justifyContent: WORD.center},
    swap: {width: CONV_ICON_SIZE.swap, height: CONV_ICON_SIZE.swap, tintColor: color.icon},
    cells: {flex: 1, flexDirection: WORD.row, justifyContent: WORD.center},
    cell: {height: CELL_HEIGHT, borderRadius: radius.row, alignItems: WORD.center, justifyContent: WORD.center},
    rule: {...RULE, backgroundColor: color.border},
    pressed: {backgroundColor: color.surfacePressed},
    mute: {
      width: MUTE_SIZE,
      height: MUTE_SIZE,
      borderRadius: radius.pill,
      alignItems: WORD.center,
      justifyContent: WORD.center,
      backgroundColor: color.surfaceMuted,
    },
    glyph: {width: CONV_ICON_SIZE.cross, height: CONV_ICON_SIZE.cross, tintColor: color.icon},
    peek: {
      position: WORD.absolute,
      borderRadius: radius.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      backgroundColor: color.surface,
      boxShadow: color.elevationFloat,
    },
    /** 멈춘 그림과 움직이는 그림이 겹쳐 서는 자리. */
    art: {position: WORD.absolute, left: PEEK_PAD - StyleSheet.hairlineWidth, top: PEEK_PAD - StyleSheet.hairlineWidth},
    unseen: {opacity: 0},
    undo: {
      alignSelf: 'flex-start',
      flexDirection: WORD.row,
      alignItems: WORD.center,
      maxWidth: '100%',
      minHeight: TOUCH_TARGET,
      paddingLeft: space.lg,
      borderRadius: TOUCH_TARGET / 2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      backgroundColor: color.surface,
      boxShadow: color.elevationFloat,
    },
    undoText: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, color: color.text},
  });
