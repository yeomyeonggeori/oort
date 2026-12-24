import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  StyleSheet,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {
  edgeSwipeStep,
  followX,
  IDLE,
  settleMs,
  settles,
  type EdgeSwipeState,
} from './edgeSwipe';
import {
  EASE_OUT,
  LAYER_POP_MS,
  LAYER_PUSH_MS,
  LAYER_RISE_MS,
  LAYER_SINK_MS,
} from '../design/motion';
import {type Palette} from '../design/tokens';
import {useStyles} from '../design/theme';
import {useReduceMotionRef} from '../lib/useReduceMotion';

// =============================================================================
// 셸 위로 push 된 화면을 좌측 엣지에서 밀어 닫는다.
//
// ## 화면이 손가락을 **따라** 움직인다 — 그것이 이 컴포넌트의 요점이다
//
// 임계를 넘겼을 때 화면을 툭 바꾸는 구현이 훨씬 짧고, 그것은 뒤로가기가 아니라
// 순간이동이다. 뒤로가기 제스처가 하는 일의 절반은 **되돌릴 수 있다는 것을 손가락에
// 계속 보여 주는 것**이다: 조금 밀면 조금 열리고, 거기서 멈추면 아직 아무 일도 일어나지
// 않았고, 놓으면 제자리로 돌아온다. 그 피드백이 없으면 사람은 이 제스처를 신뢰하지
// 않게 되고, 신뢰하지 않는 제스처는 없는 제스처다.
//
// 그래서 `onPanResponderMove` 는 손가락의 **page 좌표**를 그대로 위치로 쓴다
// (`followX`). PanResponder 의 `gestureState.dx` 를 쓰지 않는 이유는 사소하지 않다:
// `onResponderGrant` 가 `dx` 를 0 으로 되돌리므로, 화면을 가져간 시점에 손가락이
// 이미 가 있던 {@link ACTIVATE_PX} 만큼을 영영 잃는다. 화면이 손가락보다 12pt 뒤에서
// 따라오는 것은 「따라온다」가 아니라 「끌려온다」이고, 그 어긋남은 보인다.
//
// ## 왜 `react-navigation` 이 아닌가
//
// 이 배치의 범위 밖이다(패킷 명시). `nav/state.ts` 가 그 거래를 이미 적어 뒀다 —
// react-navigation 은 `react-native-screens` 와 `react-native-gesture-handler` 라는
// 네이티브 모듈 **둘**을 "탭 둘과 push 하나"를 위해 들여오고, 그것은 ADR-0137 D1 의
// 의존성 방침이 걸린 결정이라 네 번째 화면을 추가하는 사람의 몫이다. 이 제스처는
// 그 결정을 앞당길 이유가 되지 못한다: **새 의존성 0개로 끝났다.** `PanResponder` 와
// `Animated` 는 React Native 자신의 것이고, `ios/MomoMobile.xcodeproj` 는 열지도
// 않았다(그 파일에는 NSE 타깃이 있다).
//
// ## 어떻게 스크롤뷰를 이기는가 — capture 단계
//
// 판정은 `onMoveShouldSetPanResponderCapture` 에 있다. **capture 는 루트에서
// 타깃으로 내려가므로**, 사이에 있는 `FlatList` 의 스크롤뷰보다 이 래퍼가 **먼저**
// 질문을 받는다. bubble 단계(`onMoveShouldSetPanResponder`)에 두면 이미 responder 를
// 쥔 스크롤뷰에게 밀려 한 번도 불리지 않는다. `onShouldBlockNativeResponder` 가
// true 인 것이 나머지 절반이다 — 그것이 iOS 의 `UIScrollView` 에게 팬을 취소하라고
// 말한다.
//
// 다만 그 힘은 판정이 인색할 때만 안전하다. **터치가 내려앉는 순간에는 절대
// 가져가지 않는다**(`onStartShouldSetPanResponderCapture` 는 시작점만 적고 언제나
// false 를 준다). 거기서 true 를 주면 이 래퍼 아래의 모든 탭과 길게 누르기가 죽는다.
// 무엇을 가져가고 무엇을 두는지는 전부 `edgeSwipe.ts` 의 순수 함수에 있고,
// `__tests__/edgeSwipe.test.ts` 가 ①길게 누르기 ②세로 스크롤 ③컴포저의 실제 제스처
// 시퀀스를 재생해 **한 번도 가져가지 않는다**를 증명한다.
//
// ## 겹쳐 있으면 안쪽이 이긴다
//
// 스레드는 대화 **안에** 그려진다(`ConversationScreen` 의 지역 상태). 그래서 두
// 래퍼가 부모-자식으로 겹치고, capture 는 바깥이 먼저다 — 아무 조치가 없으면 스레드를
// 열어 둔 채 엣지를 밀었을 때 **대화가 통째로 닫힌다.** 사람이 요청한 것은 스레드를
// 닫는 것이었으므로 그것은 결함이다.
//
// 그래서 각 래퍼는 자기 자식들에게 컨텍스트를 하나 내려 주고, 그 안에서 새로 마운트된
// 래퍼는 부모에게 **자기가 있다는 것을 알린다**. 자식이 하나라도 있으면 부모는 무장을
// 풀고, capture 에서 false 를 돌려주므로 질문은 그대로 안쪽까지 내려간다. 전역 스택도
// 아니고 화면들이 서로를 알 필요도 없다 — 트리가 이미 알고 있는 것을 쓴다.
//
// ## 들어오고 나가는 움직임은 **옵트인**이다 (#4457)
//
// 앱의 층은 지금까지 모두 움직임 없이 서고(들어올 때) 가장자리 밀기로만 미끄러져 나갔다. 설정 페이지가 그 규칙에
// 예외를 처음 둔다(planner 결정): 첫 장은 모달 페이지처럼 **아래에서 올라오고**(`enter="rise"`), 그 위의 안쪽 장은
// 스택처럼 **오른쪽에서 밀려 들어온다**(`enter="push"`). `enter` 를 안 준 층은 한 줄도 달라지지 않는다.
// 대화 층과 스레드 층도 `push` 다(#6150, 시안 1 P4).
//
// 두 이음매가 그 둘을 위해 있다(#6150):
//   - `enterStill` — 들어올 때만 움직이지 않는다(처음부터 자리에 선다). 나감은 `enter` 의 길 그대로다. 알림을 눌러 들어온
//     대화·스레드가 쓴다: 알림은 앱 밖에서 오는 새 입구라 밀려 들어오지 않는다.
//   - `enterKey` — 층은 그대로 마운트된 채 **내용만 바뀌는** 층(대화 층은 다른 대화를 열면 같은 판이 새 대화를 그린다)이
//     「새로 들어왔다」를 알리는 값. 값이 바뀌면 들어옴을 한 번 더 돌린다(`enterStill` 이면 자리에 선다). 나가는 중이었으면
//     그 나감을 거둔다 — 물러나는 180ms 사이에 연 새 대화를 나감의 타이머가 닫지 않게.
//
// 들어옴은 마운트 때 한 번이다. **나감**은 머리의 X·‹ 와 VoiceOver escape 가 `useLayerClose()` 로 부른다 —
// 올라온 길의 반대로(올라온 층은 내려가고, 밀려 들어온 층은 오른쪽으로 물러난다). 안 그러면 들어올 때는 미끄러지고
// 나갈 때는 사라져서 한 쌍으로 읽히지 않는다. 가장자리 밀기는 그대로 손가락을 따라 오른쪽으로 나가는 별개의 길이다.
// 값(시간·곡선)은 `design/motion.ts` 의 `LAYER_*` 이고 사다리 안이다. 「동작 줄이기」면 움직임이 0 이다 — 처음부터
// 자리에 서고, 누르면 바로 걷힌다.
//
// **나가는 약속도 렌더러에 매달지 않는다**(위 「애니메이션은 장식」과 같은 이유): 층을 걷는 `onBack` 은 애니메이션의
// 완료 콜백이 아니라 같은 길이의 타이머가 부른다.
// =============================================================================

/** 안쪽 래퍼가 바깥 래퍼에게 자기 존재를 알리는 통로. */
interface Nesting {
  enter: () => void;
  leave: () => void;
}

const NestingContext = createContext<Nesting | null>(null);

/**
 * 참인 동안 이 층의 가장자리 밀기를 쉬게 한다 — 가장자리에서 시작했지만 뒤로가기가 아닌 손짓(이모티콘을 꾹 눌러 크게 본 채 옆으로 밀기, #8110)이 쓴다.
 * 안쪽 층이 자기를 알리는 길(위 「겹쳐 있으면 안쪽이 이긴다」)을 그대로 쓴다. 칸이 응답자를 안 내주는 것으로는 부족하다: RN 은 거절을 묻기 **전에** 새 응답자에게
 * grant 를 보내서, 거절당한 판이 문턱만큼 밀린 채 남는다(시뮬레이터 실측 12pt).
 */
export function useHoldEdgeSwipe(on: boolean): void {
  const nesting = useContext(NestingContext);
  useEffect(() => {
    if (!on || nesting === null) return undefined;
    nesting.enter();
    return () => nesting.leave();
  }, [on, nesting]);
}

/**
 * 층이 어떻게 들어오는가. 없으면 움직임 없이 선다(`enter` 를 안 준 층). `rise` 는 아래에서 올라오는 모달 페이지,
 * `push` 는 오른쪽에서 밀려 들어오는 스택의 안쪽 장.
 */
type LayerEnter = 'rise' | 'push';

const LayerCloseContext = createContext<(() => void) | null>(null);

/**
 * 이 층을 **움직임과 함께** 닫는다 — 층 안의 머리 단추(X·‹)와 VoiceOver escape 가 부른다. 들어온 길의 반대로
 * 나간 뒤(`enter` 가 없거나 동작 줄이기면 바로) 층의 `onBack` 을 한 번 부른다. 이미 나가는 중이면 아무 일도 없다.
 * 층 밖(하네스·시험)에서는 `null` 이라 부르는 쪽이 제 `onBack` 으로 물러선다: `useLayerClose() ?? onBack`.
 */
export function useLayerClose(): (() => void) | null {
  return useContext(LayerCloseContext);
}

/**
 * 이 층이 있는 자리를 층 밖에서 함께 읽는 두 값(#8126): 손가락이 민 만큼(`drag`)과 들어오고 나가는 만큼(`enter`). 더한 것이 층의 왼쪽 끝이다 — 폭만큼이면 층이
 * 없는 것과 같다. 셸의 하단 줄이 이것으로 대화가 들어온 만큼 내려가고 뒤로 미는 손가락을 따라 올라온다. 층이 없는 동안의 값(0 · 폭)은 부르는 쪽이 지킨다.
 */
export interface LayerTrack {
  drag: Animated.Value;
  enter: Animated.Value;
}

/** `push` 층 하나의 자리. 층이 걷히면(움직임 없이 걷혀도) 「없다」로 돌아간다. */
export function useLayerTrack(open: boolean): LayerTrack {
  const {width} = useWindowDimensions();
  const [track] = useState<LayerTrack>(() => ({drag: new Animated.Value(0), enter: new Animated.Value(width)}));
  useLayoutEffect(() => {
    if (open) return;
    track.drag.setValue(0);
    track.enter.setValue(width);
  }, [open, width, track]);
  return track;
}

/** 테스트가 화면의 위치를 읽는 이음매. `Timeline` 의 `metricsRef` 와 같은 성격. */
type EdgeSwipeProgressRef = React.MutableRefObject<number | null>;

export function EdgeSwipeBack({
  onBack,
  children,
  style,
  enabled = true,
  accessibilityViewIsModal,
  progressRef,
  track,
  enter,
  enterStill = false,
  enterKey,
  testID = 'edge-swipe-pane',
}: {
  /** 제스처가 끝까지 갔을 때 부르는 것. 화면을 실제로 닫는 쪽의 몫이다. */
  onBack: () => void;
  children: React.ReactNode;
  /** 이 화면이 셸 위에서 차지하던 자리. 움직이는 것은 이 뷰 자신이다. */
  style?: StyleProp<ViewStyle>;
  /**
   * 끌 수 있다. 지금은 겹침 판정이 자동이라 앱에서 넘길 일이 없지만, 제스처를
   * 꺼야 하는 화면(전체화면 캔버스 같은)이 생기면 여기다.
   */
  enabled?: boolean;
  /** iOS VoiceOver modal boundary; it must live on this actual overlay sibling. */
  accessibilityViewIsModal?: boolean;
  progressRef?: EdgeSwipeProgressRef;
  /** 이 층의 자리를 함께 읽는 값(`useLayerTrack`). 마운트할 때 한 번 받는다. */
  track?: LayerTrack;
  /** 들어오는 움직임(위 「옵트인」). 안 주면 지금까지처럼 움직임 없이 선다. */
  enter?: LayerEnter;
  /** 들어올 때만 움직이지 않는다 — 나감은 `enter` 의 길 그대로다(위 「두 이음매」). 알림 입구가 쓴다. */
  enterStill?: boolean;
  /** 내용이 새로 들어왔다는 값. 마운트 뒤에 바뀌면 들어옴을 다시 돌리고 나가던 중이면 거둔다(위 「두 이음매」). */
  enterKey?: string;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {width, height} = useWindowDimensions();
  const translateX = useRef(track?.drag ?? new Animated.Value(0)).current;
  // 들어오고 나가는 오프셋(`enter` 가 있을 때만 0 이 아니다): `rise` 는 세로, `push` 는 가로 한 축이다. 가장자리
  // 밀기의 `translateX` 와는 별개 값이라 둘이 서로를 덮지 않는다.
  const reduceMotion = useReduceMotionRef();
  const enterStillRef = useRef(enterStill);
  enterStillRef.current = enterStill;
  const enterOffset = useRef(
    track?.enter ?? new Animated.Value(
      enter === undefined || enterStill || reduceMotion.current
        ? 0
        : enter === 'rise'
          ? height
          : width,
    ),
  ).current;
  const pushX = useMemo(
    () => Animated.add(translateX, enterOffset),
    [translateX, enterOffset],
  );

  // ---- 겹침: 자식이 있으면 물러난다 ------------------------------------------
  const parent = useContext(NestingContext);
  const [nestedCount, setNestedCount] = useState(0);
  useEffect(() => {
    if (!parent) return;
    parent.enter();
    return () => parent.leave();
  }, [parent]);
  const nesting = useMemo<Nesting>(
    () => ({
      enter: () => setNestedCount(count => count + 1),
      leave: () => setNestedCount(count => count - 1),
    }),
    [],
  );

  // ---- 핸들러가 읽는 최신 값 --------------------------------------------------
  // PanResponder 는 **한 번만** 만든다. 이 컴포넌트는 화면 전체를 감싸므로, 렌더마다
  // 핸들러 신원이 바뀌면 그 churn 이 가장 비싼 자리다 — `useLongPress` 가 같은 이유로
  // 같은 선택을 했다.
  const armedRef = useRef(true);
  armedRef.current = enabled && nestedCount === 0;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const widthRef = useRef(width);
  widthRef.current = width;
  const heightRef = useRef(height);
  heightRef.current = height;

  const stateRef = useRef<EdgeSwipeState>(IDLE);
  /** 화면이 마지막으로 「가 있으라」고 들은 위치. 남은 거리를 재는 데 쓴다. */
  const atRef = useRef(0);
  /** 놓은 뒤 미끄러지는 중. 그 사이에 다시 잡히지 않는다. */
  const settlingRef = useRef(false);
  /** `useLayerClose` 로 나가는 중. 그 사이에는 가장자리도 다시 잡히지 않고, 두 번째 부름은 무시된다. */
  const closingRef = useRef(false);
  const mountedRef = useRef(true);
  const commitRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exitRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const write = useCallback(
    (value: number) => {
      atRef.current = value;
      translateX.setValue(value);
      if (progressRef) progressRef.current = value;
    },
    [translateX, progressRef],
  );

  useEffect(
    () => () => {
      mountedRef.current = false;
      if (commitRef.current !== undefined) clearTimeout(commitRef.current);
      if (exitRef.current !== undefined) clearTimeout(exitRef.current);
    },
    [],
  );

  // 함께 읽는 값은 층이 없는 동안 「폭만큼 밖」이다. 움직이지 않고 서는 층은 그리기 전에 제자리로 옮긴다.
  useLayoutEffect(() => {
    if (track !== undefined && (reduceMotion.current || enterStillRef.current)) enterOffset.setValue(0);
    // 마운트할 때 한 번이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 들어옴: 마운트 때 한 번. 동작 줄이기면 처음부터 자리에 선다 ----------------------
  useEffect(() => {
    if (enter === undefined) return undefined;
    if (reduceMotion.current || enterStillRef.current) {
      enterOffset.setValue(0);
      return undefined;
    }
    // 다음 프레임에 떠난다. 네이티브 움직임은 이 자리에서 시작하면 무거운 층이 화면에 붙기 전에 혼자 끝나서, 대화가 밀려 들어오지 않고 툭 나타났다 —
    // 하단 줄만 먼저 빠지는 것이 그대로 보인다(#8126).
    const frame = requestAnimationFrame(() => {
      if (closingRef.current) return;
      Animated.timing(enterOffset, {
        toValue: 0,
        duration: enter === 'rise' ? LAYER_RISE_MS : LAYER_PUSH_MS,
        easing: EASE_OUT,
        useNativeDriver: true,
      }).start();
    });
    return () => cancelAnimationFrame(frame);
  }, [enter, enterOffset, reduceMotion]);

  // ---- 나감: 들어온 길의 반대로 나간 뒤 `onBack` ------------------------------------------
  // 움직임은 장식이고 `onBack` 은 사실이다 — 완료 콜백이 아니라 같은 길이의 타이머가 부른다.
  const close = useCallback(() => {
    if (closingRef.current) return;
    if (enter === undefined || reduceMotion.current) {
      onBackRef.current();
      return;
    }
    closingRef.current = true;
    const duration = enter === 'rise' ? LAYER_SINK_MS : LAYER_POP_MS;
    Animated.timing(enterOffset, {
      toValue: enter === 'rise' ? heightRef.current : widthRef.current,
      duration,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
    exitRef.current = setTimeout(() => {
      exitRef.current = undefined;
      closingRef.current = false;
      if (!mountedRef.current) return;
      onBackRef.current();
      // `onBack` 이 층을 걷어내지 않으면 화면이 밖에 나간 채 남는다 — 다음 프레임에 제자리로 돌린다
      // (걷어내면 이미 언마운트라 아무 일도 하지 않는다. 가장자리 밀기 쪽과 같은 방어).
      requestAnimationFrame(() => {
        if (mountedRef.current) enterOffset.setValue(0);
      });
    }, duration);
  }, [enter, enterOffset, reduceMotion]);

  // ---- 내용이 새로 들어왔다(`enterKey`): 나가던 길을 거두고 들어옴을 한 번 더 ---------------------
  // 그리기 전에(`useLayoutEffect`) 오프셋을 화면 밖으로 옮긴다 — 새 내용이 제자리에 한 프레임 보였다가 밖으로 튀지 않게.
  // 나감의 타이머를 거두는 것이 먼저다: 물러나는 동안 연 새 대화를 그 타이머의 `onBack` 이 닫으면 안 된다.
  const shownKey = useRef(enterKey);
  useLayoutEffect(() => {
    if (shownKey.current === enterKey) return;
    shownKey.current = enterKey;
    if (exitRef.current !== undefined) {
      clearTimeout(exitRef.current);
      exitRef.current = undefined;
    }
    closingRef.current = false;
    if (enter !== 'push' || enterStillRef.current || reduceMotion.current) {
      enterOffset.setValue(0);
      return;
    }
    enterOffset.setValue(widthRef.current);
    Animated.timing(enterOffset, {
      toValue: 0,
      duration: LAYER_PUSH_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
  }, [enter, enterKey, enterOffset, reduceMotion]);

  // ===========================================================================
  // 놓은 뒤: 애니메이션은 **장식**이고, 네비게이션은 **사실**이다
  //
  // 둘을 분리해 둔다. 화면을 미끄러뜨리는 것은 `Animated`(네이티브 드라이버 —
  // transform 이므로 자격이 되고, 그 자격을 지키는 것이 이 앱의 오래된 규칙이다)이고,
  // `onBack` 을 부르는 것은 같은 길이의 타이머다.
  //
  // 애니메이션의 완료 콜백에 `onBack` 을 걸지 않는 이유: 네이티브 드라이버로 도는
  // 애니메이션의 완료는 **네이티브가 알려 줄 때** 오고, 그것이 오지 않는 환경(테스트가
  // 그렇다)에서는 화면이 영영 닫히지 않는다. 화면을 닫는 것은 이 제스처가 하기로 한
  // 유일한 약속이므로, 그 약속을 렌더러의 사정에 매달아 두지 않는다. 어긋나 봐야 한
  // 프레임이고, 그때 화면은 이미 화면 밖에 있다.
  // ===========================================================================
  const settle = useCallback(
    (outcome: 'back' | 'cancel') => {
      const screenWidth = widthRef.current;
      const to = outcome === 'back' ? screenWidth : 0;
      const duration = settleMs(Math.abs(to - atRef.current), screenWidth);
      settlingRef.current = true;
      atRef.current = to;
      if (progressRef) progressRef.current = to;
      Animated.timing(translateX, {
        toValue: to,
        duration,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start();
      if (outcome === 'cancel') {
        commitRef.current = setTimeout(() => {
          commitRef.current = undefined;
          settlingRef.current = false;
        }, duration);
        return;
      }
      commitRef.current = setTimeout(() => {
        commitRef.current = undefined;
        settlingRef.current = false;
        if (!mountedRef.current) return;
        onBackRef.current();
        // `onBack` 이 이 화면을 걷어내는 것이 세 호출부 모두의 동작이지만, 걷어내지
        // **않는** 상위 구현이 생기면 화면은 밖에 나간 채로 남는다. 다음 프레임에
        // 제자리로 돌려 두는 것이 그 경우의 유일한 방어이고, 걷어내는 경우에는
        // 이미 언마운트되어 아무 일도 하지 않는다.
        requestAnimationFrame(() => {
          if (mountedRef.current) write(0);
        });
      }, duration);
    },
    [translateX, progressRef, write],
  );

  const responder = useRef(
    PanResponder.create({
      // 시작점만 적는다. **언제나 false** — 여기서 가져가면 이 래퍼 아래의 탭과
      // 길게 누르기가 전부 죽는다.
      onStartShouldSetPanResponderCapture: event => {
        const {pageX, pageY, touches} = event.nativeEvent;
        const {state} = edgeSwipeStep(
          stateRef.current,
          {
            kind: 'down',
            touches: touches?.length ?? 1,
            point: {x: pageX, y: pageY},
          },
          {
            enabled:
              armedRef.current && !settlingRef.current && !closingRef.current,
          },
        );
        stateRef.current = state;
        return false;
      },
      onMoveShouldSetPanResponderCapture: event => {
        const {pageX, pageY} = event.nativeEvent;
        const {state, claims} = edgeSwipeStep(
          stateRef.current,
          {kind: 'move', point: {x: pageX, y: pageY}},
          {
            enabled:
              armedRef.current && !settlingRef.current && !closingRef.current,
          },
        );
        stateRef.current = state;
        return claims;
      },
      onPanResponderGrant: event => {
        // 가져온 순간 손가락은 이미 문턱만큼 가 있다. **거기서부터** 그린다 —
        // 0 에서 시작하면 첫 프레임에 화면이 손가락보다 뒤에 있다가 따라붙는 것이
        // 보이고, 그 한 번의 어긋남이 "따라온다"를 "끌려온다"로 바꾼다.
        const origin = stateRef.current.origin;
        if (origin === null) return;
        write(followX(event.nativeEvent.pageX - origin.x, widthRef.current));
      },
      onPanResponderMove: event => {
        const origin = stateRef.current.origin;
        if (origin === null) return;
        write(followX(event.nativeEvent.pageX - origin.x, widthRef.current));
      },
      // 잡았으면 놓지 않는다. 여기서 양보하면 밑의 스크롤뷰가 스와이프 도중에
      // 화면을 되가져간다.
      onPanResponderTerminationRequest: () => false,
      onPanResponderRelease: (event, gesture) => {
        const origin = stateRef.current.origin;
        stateRef.current = IDLE;
        if (origin === null) {
          settle('cancel');
          return;
        }
        settle(
          settles(
            {dx: event.nativeEvent.pageX - origin.x, vx: gesture.vx},
            widthRef.current,
          ),
        );
      },
      // 빼앗겼다(전화가 왔거나, OS 가 제스처를 취소했거나). 사람이 놓은 것이
      // 아니므로 아무 데도 가지 않는다.
      onPanResponderTerminate: () => {
        stateRef.current = IDLE;
        settle('cancel');
      },
      // iOS 의 UIScrollView 에게 팬을 취소하라고 말하는 것이 이 한 줄이다.
      onShouldBlockNativeResponder: () => true,
    }),
  ).current;

  // `enter` 가 없으면 변환 배열이 지금까지와 한 글자도 다르지 않다.
  const transform =
    enter === 'push'
      ? [{translateX: pushX}]
      : enter === 'rise'
        ? [{translateX}, {translateY: enterOffset}]
        : [{translateX}];

  return (
    <NestingContext.Provider value={nesting}>
      <LayerCloseContext.Provider value={close}>
        <Animated.View
          accessibilityViewIsModal={accessibilityViewIsModal}
          style={[style, styles.pane, {transform}]}
          testID={testID}
          {...responder.panHandlers}>
          {children}
        </Animated.View>
      </LayerCloseContext.Provider>
    </NestingContext.Provider>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  pane: {
    // 밀려나는 동안 이것이 **위에 얹힌 카드**로 읽히게 하는 그림자. 제자리(x=0)에서는
    // 화면 왼쪽 바깥에 떨어지므로 보이지 않고, 따라서 평소에는 아무것도 바꾸지 않는다.
    shadowColor: color.shadow,
    shadowOffset: {width: -3, height: 0},
    shadowOpacity: 0.4,
    shadowRadius: 12,
  },
});
