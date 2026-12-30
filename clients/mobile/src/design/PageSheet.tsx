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
  ActionSheetIOS,
  Animated,
  Keyboard,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PanResponderInstance,
} from 'react-native';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';

import {useDismissOnEntry} from '../lib/useDismissOnEntry';
import {useKeyboardHeight} from '../lib/useKeyboardHeight';
import {useReduceMotionRef} from '../lib/useReduceMotion';
import {EASE_OUT, FLING_OUT} from './motion';
import {
  SHEET_CROSSFADE_MS,
  SHEET_RUBBER_MAX,
  SHEET_SLIDE_MS,
  SHEET_STEP_MS,
  SHEET_TOP,
  claimsSheetDrag,
  claimsSheetTouchStart,
  estimatedSheetHeight,
  releaseSlideMs,
  releaseVelocity,
  scrollOverflows,
  sheetFollow,
  sheetFrame,
  sheetStepDelta,
  sheetStepSkirtHeight,
  shouldDismissSheet,
  type DragSample,
  type DragZone,
  type SheetHeight,
} from './sheetModel';
import {useStyles} from './theme';
import {ds2Radius, SHEET, type Palette} from './tokens';

// =============================================================================
// 페이지 시트 — 셸의 세 번째 부품 (ADR-0189 D1, DS2-2 #2714).
//
// 시안 A `.a-sheet`를 그대로 옮긴다: 화면 위 58에서 시작해 바닥까지, 위 두 모서리
// 반경 30, 바탕 `sheet`, 위로 번지는 그림자 `0 -10px 40px rgba(0,0,0,.18)`, 안쪽
// 여백 10·16, 맨 위 38×5 손잡이(잉크 22%). 뒤는 스크림(`scrim`)이 덮는다.
//
// iOS 네이티브 `pageSheet`를 쓰지 않는 이유: 그 모양은 시스템이 정한다(반경 약 10,
// 위 여백은 기기마다). 시안은 58·30을 **정했고**, owner가 고른 것이 그 모양이다.
// 대신 네이티브 시트가 거저 주던 것을 여기서 진다:
//
//   - 끌어내려 닫기(#4612): **머리 전체**(손잡이 띠·`SheetHeader`)와, **스크롤이 맨 위인 본문**을
//     아래로 끌면 손가락을 따라오고, 충분히 내리거나 빠르게 튕기면 닫힌다. 모자라면 제자리로
//     돌아간다. 아래 「끌기」 절.
//   - 스크림을 누르면 닫힌다. VoiceOver 「두 손가락 문지르기」(escape)도 닫는다.
//   - 동작 줄이기가 켜져 있으면 미끄러지지 않고 바로 서고 바로 사라진다.
//
// 내용은 이 파일의 일이 아니다. 프로필 시트(#2702)와 FAB 시트가 자식으로 준다.
//
// ## 높이 세 단 (#4318)
//
// `height` 가 시트가 화면을 얼마나 차지하는지 정한다 — `large`(위 58 에서 바닥까지, 기본이고
// 지금까지의 모양), `fit`(내용 높이, 화면의 85% 위로는 안에서 스크롤), `medium`(화면의 9/16 고정).
// 단계별 상자와 끌어 닫기의 문턱은 `sheetModel.ts` 의 순수 함수다. 머리(오른쪽 원형 X·제목·
// 선택적 ✓)는 `SheetChrome.tsx` 의 `SheetHeader` 를 자식 맨 위에 둔다 — 이 파일은 그릇이다.
//
// ## 키보드 (#4318)
//
// **내용 맞춤·중간 단**은 소프트 키보드가 올라오면 시트의 바닥이 키보드 윗면에 앉는다(`sheetFrame` 의 `bottom`) —
// 시트 안의 입력 칸은 시트 바닥보다 아래일 수 없으니 키보드에 가리지 않는다. 시트가 위로 자라 머리의 X 가 시계
// 뒤로 들어가지 않게 높이를 줄인다(큰 단의 위 끝이 상한). **큰 단은 올리지 않는다** — 큰 단의 몸은 스크롤이고 제
// 키보드 처리(`automaticallyAdjustKeyboardInsets`)를 이미 갖는다. 키보드 높이는 `useKeyboardHeight`(숫자만)이고,
// 시트는 이벤트에서 한 번에 선다 — 키보드의 곡선을 따라 미끄러지지 않는다(`MessageEditorSheet` 와 같은 이유로,
// 입력이 있는 모달 하나는 한 번 늦거나 이른 것이 결함이 아니다). 시트 안의 입력이 부른 키보드는 닫을 때 같이
// 내린다(시트가 서기 전에 올라와 있던 대화 입력창의 키보드는 건드리지 않는다).
//
// ## 행동은 닫은 뒤에 (#4318)
//
// 닫는 길은 하나(`slideOut`)이고 X·스크림·끌기·escape·행동 누름이 모두 지난다. 행동 누름은
// `usePageSheetAction()` 으로 「미끄러져 내린 뒤 `onClose`, 이어서 행동」을 한 번 부른다 — 부모가 행동
// 안에서 곧바로 언마운트해 시트가 스냅으로 사라지는 것을 막는다.
//
// ## 다른 시트·시스템 화면을 띄우는 행동은 시트가 **다 내려간 뒤에** (#5417)
//
// 슬라이드가 끝난 뒤 `onClose` 와 행동을 한 틱에 부르면, 부모가 이 시트를 언마운트하는 같은 화면 갱신에서 **다른 Modal 을 마운트**할 수 있다(「고치기」 -> 편집
// 시트). 내려가는 Modal 과 올라오는 Modal 이 겹치면 iOS 는 뒤의 제시를 거절하고 RN 은 이미 떴다고 믿는다 - 편집 시트가 영영 안 뜬다(검증 6a High). 시간을
// 늦추는 것(700ms)은 어림이라 기기·부하에 따라 다시 깨진다. 그래서 행동이 다른 Modal·시스템 화면을 띄운다면 `usePageSheetHandoff()` 로 보낸다: 슬라이드가
// 끝나면 **이 Modal 만 먼저 내리고**(`visible=false`, 자식은 그대로 마운트) iOS 가 「다 내렸다」고 알릴 때(`Modal` 의 `onDismiss`) 비로소 `onClose` -> 행동을 부른다.
// 언마운트로 내린 Modal 은 신호를 못 보낸다(Fabric 은 사라진 뷰의 이벤트를 버린다) - 그래서 부모의 언마운트가 아니라 **이 그릇이 쥐고** 있다가 내린다.
// iOS 가 끝내 알리지 않을 때를 위한 안전망 시계가 하나 있다(`HANDOFF_WATCHDOG_MS`) - 정상 경로는 신호이고, 이 시계는 재지 않는다.
//
// ## 끌기 (#4612) — 판정은 `sheetModel.ts`, 여기는 배선
//
// 끌기 응답자는 둘이다. 같은 `travel`·같은 닫는 길을 쓰고 **가져가는 조건만** 다르다.
//
//   머리   손잡이 띠와 `SheetHeader`(`usePageSheetDrag()` 로 핸들러를 받는다). 스크롤이 어디든 아래로 끌면 가져간다.
//   본문   스크롤이 **맨 위**일 때만 가져간다(스크롤 넘겨받기). 본문의 세로 스크롤은 스스로를 시트에 **등록**한다
//          (`usePageSheetScroll()` — `SheetScroll` 이 한다). 등록된 스크롤이 하나도 없으면 가져가지 않는다:
//          시트가 모르는 날 `FlatList` 를 위로 되감던 손가락이 시트를 끌어 내리는 회귀를 막는다(fail-closed).
//
// 응답자를 쥐는 길도 둘이다(`makePan` 머리말). **시작 응답자**와 **이동 가로채기**다. RN `Modal` 은 시작 터치에서 스스로 응답자를 쥐고
// (`Modal.js` `_shouldSetResponder`), 응답자 플러그인은 이동마다 현재 응답자의 **조상**에게만 가로채기를 묻는다. Modal 의 후손인 시트는
// 그래서 「이동에서 가져가기」만으로는 눌리지 않는 자리에서 시작한 터치에 닿지 못한다 — 시뮬레이터가 잡았다(jest 는 응답자 플러그인을
// 건너뛴다). 눌리지 않는 자리의 터치는 시트가 **시작에서** 얌전히 응답자를 쥐고(`claimsSheetTouchStart`) 이동이 조건을 채울 때 비로소
// 쥔다. 단추·행·입력 위에서 시작한 터치는 그쪽이 먼저 쥐고 시트가 조상으로서 이동에서 가로챈다.
//
// 단, 본문의 시작 응답자는 **내용이 뷰포트에 들어갈 때만** 선다. 본문 뿌리는 스크롤 뷰의 조상이고, iOS 는 조상이 JS 응답자인 터치의 네이티브
// 스크롤을 시작도 못 하게 막는다(`onResponderGrant` 의 차단 값은 iOS 에서 버려진다) — 넘치는 스크롤에서 시작 응답자를 잡으면 맨 위에서
// 위로 올리는 스크롤이 죽는다(시뮬레이터 실측, `claimsSheetTouchStart`·`scrollOverflows`). 넘치는 시트의 본문은 후손(행·단추)이 응답자인
// 터치를 이동에서 가로채는 길로만 끌리고, 눌리지 않는 본문 자리는 머리가 대신한다.
//
// 가져간 동안에는 본문 스크롤을 얼린다(`scrollEnabled=false`) — iOS 는 JS 응답자를 가져가도 네이티브 스크롤을 멈추지
// 않아서, 손가락이 되돌아올 때 시트와 내용이 같이 움직인다. 시트 안의 스크롤은 고무줄도 없다(`usePageSheetScrollProps`).
//
// 알려진 한계(런타임 미검증): **같은 손가락으로 스크롤하다 맨 위에 닿아 이어 끄는 것은 안 된다.** RN `ScrollView` 는 스크롤을
// 한 번 본 뒤 응답자 잠금을 쥐고 놓지 않는다(`ScrollView.js` `_handleResponderTerminationRequest`). 맨 위에서 **시작한**
// 끌기만 시트가 가져온다. 손가락을 뗐다 다시 끌면 된다.
//
// 놓을 때 둘(planner 결정, #4612 코멘트): (1) **속도 방향이 이긴다** — 거리 문턱을 넘게 내려 놓고도 놓는 순간 위로 튕겼으면
// 열린 채 둔다(`shouldDismissSheet`). (2) **놓고 닫는 슬라이드는 놓은 속도를 잇는다** — 길이는 남은 거리 ÷ 놓은 속도를
// 상하한 안에서(`releaseSlideMs`), 곡선은 시작 기울기 1 의 `FLING_OUT`. 동작 줄이기면 슬라이드 없이 즉시 닫힌다.
//
// ## 저장 안 한 입력 (#4612)
//
// `dirty` 가 참이면 **사용자가 부른 닫기**(X·스크림·끌기·escape)는 닫지 않고 「버릴까요?」를 묻는다(iOS
// `isModalInPresentation` 시트가 닫으려는 시도에 답하는 방식). 끌었다면 시트는 제자리로 돌아온 뒤 묻는다. 행동 누름
// (`closeThen`)은 묻지 않는다 — 저장·확정이 끝난 뒤의 닫기다.
// =============================================================================

export {SHEET_TOP};
/** 시안 `border-radius:30px 30px 0 0` — 폰 반경 사다리의 맨 위(themes-2.0 §5). */
export const SHEET_RADIUS = ds2Radius.sheet;
/** 시안 `.a-grab` 38×5. */
const GRAB = {width: 38, height: 5} as const;
/**
 * 「다 내린 뒤에 연다」(`usePageSheetHandoff`, #5417)의 안전망. iOS 가 Modal 을 내렸다는 신호(`onDismiss`)를 끝내 안 보낼 때만 닿는다 - 신호는 보통
 * 한두 프레임 안에 온다. 이 시간이 지나면 행동을 부른다: 늦게라도 열리는 편이 영영 안 열리는 것보다 낫다.
 */
export const HANDOFF_WATCHDOG_MS = 2000;
/**
 * 놓고 제자리로 돌아가는 스프링(`settle`). 끌어내려 놓아 단이 바뀌는 길(#6151 H1 r4)에서는 `travel`(네이티브)과 단 오프셋(JS)이 **이 같은 설정**으로 같은 JS
 * 블록에서 함께 출발한다 — 속도 0 에서 출발한 같은 스프링은 출발값에 비례해 움직이므로(선형) 둘의 합(위 끝)이 한 곡선 · 한 방향이다.
 */
const SETTLE_SPRING = {toValue: 0, useNativeDriver: true, bounciness: 0} as const;
/** `Modal` 의 `onDismiss`(iOS 가 Modal 을 다 내렸다는 신호)는 iOS 만 부른다. */
const HAS_DISMISS_SIGNAL = Platform.select({ios: true, default: false});

type DragHandlers = PanResponderInstance['panHandlers'];

/** 시트가 자식에게 쥐여 주는 것. 시트 밖에서는 `null` 이다. */
interface SheetControl {
  /** 미끄러져 내린 뒤 `onClose`. X·스크림·끌기와 같은 길이다. 저장 안 한 입력이 있으면 먼저 묻는다(`dirty`). */
  close: () => void;
  /** 미끄러져 내린 뒤 `onClose` 를 부르고, 이어서 `action` 을 **한 번** 부른다. 묻지 않는다. */
  closeThen: (action: () => void) => void;
  /** `closeThen` 과 같되 **iOS 가 Modal 을 다 내렸다고 알린 뒤에** 부른다(#5417) - 행동이 다른 Modal·시스템 화면을 띄울 때. */
  handoff: (action: () => void) => void;
  /** 소프트 키보드가 가린 높이(내려가 있으면 0). */
  keyboardHeight: number;
  /** 머리 끌기 핸들러. 머리의 뿌리 `View` 에 펼친다(`SheetHeader`). */
  dragHandlers: DragHandlers;
  /** 시트가 닫히는 중이거나 이미 사라졌는가 — 부르는 때의 값을 읽는다(`usePageSheetGone`). */
  isGone: () => boolean;
  /** 지금 시트의 높이 단. `SheetCrossfade` 가 본문 층의 flex 규칙(`fit` vs 고정 높이)을 맞추는 데 쓴다. */
  sheetHeight: SheetHeight;
}

const SheetControlContext = createContext<SheetControl | null>(null);

/**
 * 본문의 세로 스크롤이 시트와 주고받는 것. 값은 `frozen` 이 바뀔 때만 새로 만들어지고(`scrolls` 는 늘 같은 `Map`),
 * 그래서 이 문맥의 소비자(`SheetScroll`)만 다시 그려진다.
 */
interface SheetScrollPort {
  /** 스크롤마다 한 칸 — 맨 위인지 판정할 오프셋(pt). 마운트하면 0, 언마운트하면 지운다. */
  scrolls: Map<symbol, number>;
  /** 스크롤마다 한 칸 — 내용이 뷰포트를 넘치는가(`scrollOverflows`). 크기를 알리기 전에는 `true`(모르면 넘친다고 본다). `scrolls` 와 같은 열쇠. */
  overflows: Map<symbol, boolean>;
  /** 시트가 끌기를 쥐고 있다 — 이 동안 본문 스크롤은 얼어 있어야 한다. */
  frozen: boolean;
}

const SheetScrollContext = createContext<SheetScrollPort | null>(null);

/**
 * 머리의 뿌리 `View` 에 펼칠 끌기 핸들러. 시트 밖(페이지 머리)에서는 `null` 이다.
 * `SheetHeader` 가 쓴다 — 손잡이 띠만이 아니라 제목 줄 어디서든 시트가 내려간다.
 */
export function usePageSheetDrag(): DragHandlers | null {
  return useContext(SheetControlContext)?.dragHandlers ?? null;
}

/**
 * 시트 안의 **세로 스크롤**이 자기를 시트에 알리는 길. 돌려주는 `report` 에 `contentOffset.y` 를 알리면 시트가 「맨
 * 위인가」를 안다. `frozen` 은 시트가 끌기를 쥐고 있다는 뜻이라 스크롤을 얼려야 한다. 시트 밖에서는 `null` 이다.
 *
 * `SheetScroll` 이 이 일을 한다. 날 `ScrollView`·`FlatList` 를 시트 안에 두면 **알리지 않는 한 본문 끌기는 꺼져 있다**
 * (머리 끌기만 선다) — 모르는 스크롤을 시트가 가져가지 않는 쪽이 안전하다.
 */
export function usePageSheetScroll(): {
  report: (offsetY: number) => void;
  /** 스크롤의 **내용 높이**(`onContentSizeChange`). 뷰포트 높이와 함께 알려야 시트가 「넘치는가」를 안다. */
  reportContentHeight: (height: number) => void;
  /** 스크롤 뷰 자신의 **뷰포트 높이**(`onLayout`). */
  reportViewportHeight: (height: number) => void;
  frozen: boolean;
} | null {
  const port = useContext(SheetScrollContext);
  const scrolls = port?.scrolls;
  const overflows = port?.overflows;
  const key = useMemo(() => Symbol('sheet-scroll'), []);
  // 크기는 두 사건(레이아웃·내용 크기)으로 따로 온다 — 둘을 함께 들고 있다가 둘 다 알면 판정한다(`scrollOverflows`: 모르면 넘친다).
  const sizes = useRef({content: Number.NaN, viewport: Number.NaN});
  useEffect(() => {
    if (!scrolls || !overflows) return undefined;
    scrolls.set(key, 0);
    overflows.set(key, scrollOverflows(sizes.current.content, sizes.current.viewport));
    return () => {
      scrolls.delete(key);
      overflows.delete(key);
    };
  }, [scrolls, overflows, key]);
  const report = useCallback(
    (offsetY: number) => {
      scrolls?.set(key, offsetY);
    },
    [scrolls, key],
  );
  // 등록된 뒤에만 쓴다 — 언마운트 뒤에 늦게 온 크기 사건이 지워진 열쇠를 되살려 「넘침」으로 시트를 영영 막지 않게.
  const settleSize = useCallback(() => {
    if (scrolls?.has(key)) overflows?.set(key, scrollOverflows(sizes.current.content, sizes.current.viewport));
  }, [scrolls, overflows, key]);
  const reportContentHeight = useCallback(
    (height: number) => {
      sizes.current.content = height;
      settleSize();
    },
    [settleSize],
  );
  const reportViewportHeight = useCallback(
    (height: number) => {
      sizes.current.viewport = height;
      settleSize();
    },
    [settleSize],
  );
  return port ? {report, reportContentHeight, reportViewportHeight, frozen: port.frozen} : null;
}

type ScrollEventHandler = (event: NativeSyntheticEvent<NativeScrollEvent>) => void;

/**
 * `usePageSheetScroll()` 의 배선을 **스크롤 뷰에 펼칠 props 로** 돌려준다 — `SheetScroll` 과 시트 안의 날 `FlatList`·`ScrollView` 가
 * 같은 코드를 쓴다(#4612). 스크롤·끌기 끝·관성 끝마다 오프셋을 시트에 알리고, 시트가 끌기를 쥐는 동안은 스크롤을 얼린다.
 * `scrollEventThrottle` 은 16 이다 — 0(기본)이면 iOS 는 스크롤이 시작할 때 한 번만 알려서 시트가 낡은 오프셋을 믿는다.
 *
 * 호출자가 이미 가진 `onScroll`·`onScrollEndDrag`·`onMomentumScrollEnd`·`scrollEnabled` 는 지우지 않고 겹쳐 쓴다(`own`). 시트 밖에서는
 * 알릴 곳이 없으니 호출자의 값 그대로 동작한다.
 *
 * `bounces: false` 도 함께 준다 — 시트 몸의 표준이고(`SheetScroll`), 맨 위에서 아래로 끄는 손가락이 네이티브 스크롤을 위로 당겨 시트와
 * 내용이 같이 움직이는 이중 이동을 구조적으로 막는다(맨 위의 `UIScrollView` 는 고무줄이 없으면 아래로 끄는 손가락에 움직일 곳이 없다).
 * 호출자가 스크롤 뷰에 `bounces` 를 따로 주면 그쪽이 이긴다(이 객체를 먼저 펼친다).
 */
export function usePageSheetScrollProps(
  own: {
    onScroll?: ScrollEventHandler;
    onScrollEndDrag?: ScrollEventHandler;
    onMomentumScrollEnd?: ScrollEventHandler;
    onLayout?: (event: LayoutChangeEvent) => void;
    onContentSizeChange?: (width: number, height: number) => void;
    scrollEnabled?: boolean;
  } = {},
): {
  bounces: boolean;
  scrollEventThrottle: number;
  scrollEnabled: boolean;
  onScroll: ScrollEventHandler;
  onScrollEndDrag: ScrollEventHandler;
  onMomentumScrollEnd: ScrollEventHandler;
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
} {
  const sheet = usePageSheetScroll();
  const {onScroll, onScrollEndDrag, onMomentumScrollEnd, onLayout, onContentSizeChange, scrollEnabled = true} = own;
  return {
    bounces: false,
    scrollEventThrottle: 16,
    scrollEnabled: scrollEnabled && !sheet?.frozen,
    // 크기를 알린다 — 내용이 뷰포트를 넘치면 본문은 시작 응답자를 잡지 않는다(`claimsSheetTouchStart`).
    onLayout: event => {
      sheet?.reportViewportHeight(event.nativeEvent.layout.height);
      onLayout?.(event);
    },
    onContentSizeChange: (width, height) => {
      sheet?.reportContentHeight(height);
      onContentSizeChange?.(width, height);
    },
    onScroll: event => {
      sheet?.report(event.nativeEvent.contentOffset.y);
      onScroll?.(event);
    },
    onScrollEndDrag: event => {
      sheet?.report(event.nativeEvent.contentOffset.y);
      onScrollEndDrag?.(event);
    },
    onMomentumScrollEnd: event => {
      sheet?.report(event.nativeEvent.contentOffset.y);
      onMomentumScrollEnd?.(event);
    },
  };
}

/**
 * 시트 안의 「닫기」가 부를 것. 시트가 쥔 닫기를 부르면 스크림·끌기와 같이
 * 미끄러져 나간다. 시트 밖에서 부르면 `null`이다.
 */
export function usePageSheetClose(): (() => void) | null {
  return useContext(SheetControlContext)?.close ?? null;
}

const notGone = (): boolean => false;

/**
 * 시트가 **닫히는 중이거나 이미 사라졌는가**를 부르는 때마다 읽는 함수(#5058). 시트 안에서 요청을 보내 놓고 기다리던 일이
 * 끝났을 때 「이제 다른 곳으로 이동해도 되는가」를 묻는 데 쓴다 — 새 채널 만들기가 끝난 뒤 새 채널로 데려가는 길이 그렇다.
 * 알림이 시트를 걷고 목적지에 세웠는데 요청이 뒤늦게 끝났다고 사람을 다른 방으로 끌고 가면 안 된다.
 *
 * 렌더에서 값을 읽지 않는 이유: 기다리던 일의 뒷부분(`await` 뒤·`onSuccess`)은 그 일을 시작한 렌더의 닫힌 값을 쥐고 있다. 그래서 함수를
 * 주고 **끝난 때** 읽게 한다. 두 경우를 함께 센다 — 닫는 슬라이드가 도는 동안(아직 마운트돼 있다)과 부모가 시트를 걷어 버린 뒤.
 * 시트 밖에서는 늘 거짓이다(사라질 시트가 없다).
 */
export function usePageSheetGone(): () => boolean {
  return useContext(SheetControlContext)?.isGone ?? notGone;
}

const runNow = (action: () => void): void => action();

/**
 * 시트 안의 **행동**이 부를 것: 시트를 미끄러뜨려 내린 **뒤에** 행동을 한 번 부른다(#4318).
 *
 * 행동 누름을 부모의 `setOpen(false)` 에 바로 맡기면 시트가 언마운트되며 스냅으로 사라진다 —
 * 옛 `animationType="fade"` Modal 은 언마운트에도 부드럽게 나갔지만 이 그릇은 제 슬라이드가 닫는
 * 길의 전부다. 그래서 행동 누름도 X·스크림·끌기와 같은 닫기 길로 보내고 슬라이드가 끝나면 부른다.
 *
 *   - 순서는 **`onClose` 먼저, 행동 나중**이다. 행동이 시트를 다시 열 수 있고(`setActive(target)`) 그
 *     마지막 말이 `onClose` 에 지워지면 안 된다. `onClose` 를 건너뛰지도 않는다 — 행동 쪽이 시트를
 *     닫지 않는 부모에서는 투명한 모달이 화면 위에 남아 손을 가로챈다.
 *   - 이미 닫는 중이면(두 번 누름·끌기 도중의 누름) 아무것도 하지 않는다. 행동은 한 번이다. 닫는 중에는 손잡이를
 *     잡아도 시트가 끼어들지 않는다(슬라이드가 끊기면 행동이 앞당겨 불리므로).
 *   - 슬라이드 도중 부모가 시트를 걷어 버리면(행이 사라짐·로그아웃) 애니메이션이 끊긴 채 끝나므로 행동은 그
 *     언마운트 **뒤에** 한 번 불린다. 「불리지 않음」은 없다.
 *   - 동작 줄이기가 켜져 있으면 미끄러지지 않으므로 바로 부른다.
 *   - 시트 **밖**에서 부르면 바로 부른다(닫을 시트가 없다).
 *
 * 쓰지 않는 때: 시트가 **진행·영수증·실패를 스스로 보이는** 행동(대화 행 시트의 읽음 처리·알림·복사,
 * 지우기 확인). 그 면은 행동이 끝날 때까지 떠 있어야 한다 — 코어 `channelActionKeepsMenuOpen` 이
 * 같은 이유로 그 항목들을 「열어 둔다」고 정한다.
 */
export function usePageSheetAction(): (action: () => void) => void {
  return useContext(SheetControlContext)?.closeThen ?? runNow;
}

/**
 * 시트 안의 **다른 시트·시스템 화면을 띄우는 행동**이 부를 것(#5417): 시트를 미끄러뜨려 내리고, iOS 가 이 Modal 을 **완전히 내렸다고 알린 뒤에**
 * `onClose`, 이어서 행동을 한 번 부른다. `usePageSheetAction` 과 같은 계약(`onClose` 먼저, 행동 나중, 닫는 중이면 아무것도 안 함, 시트 밖이면 바로 부름,
 * 동작 줄이기여도 신호를 기다린다)이고 **기다리는 것 하나**만 다르다.
 *
 * 쓰는 때: 행동이 곧바로 다른 `Modal`(편집 시트)이나 시스템 화면(공유·picker)을 띄운다. `usePageSheetAction` 으로 보내면 내려가는 Modal 과 올라오는 Modal 이 한
 * 화면 갱신에 겹쳐 iOS 가 뒤의 제시를 거절한다. 그 밖의 행동(입력칸 열기·화면 이동·복사)은 `usePageSheetAction` 이면 된다 - 이쪽은 한 신호만큼 늦다.
 */
export function usePageSheetHandoff(): (action: () => void) => void {
  return useContext(SheetControlContext)?.handoff ?? runNow;
}

/** 키보드가 가린 높이. 시트 몸(`SheetScroll`)이 홈 인디케이터 여백을 걷을지 정한다. 시트 밖에서는 0. */
export function usePageSheetKeyboard(): number {
  return useContext(SheetControlContext)?.keyboardHeight ?? 0;
}

/**
 * 시트 안에서 높이 단과 함께 본문이 바뀔 때(`fit` ↔ `large`, 예: 행동 목록 ↔ 반응·이모지 고르개)
 * 나가는 쪽이 옅어지고(1→0) 들어오는 쪽이 서서히 나타나는(0→1) 교차 전환(#6151).
 *
 * - 길이: `SHEET_CROSSFADE_MS`(180ms), 곡선 `EASE_OUT`, `useNativeDriver: true`(불투명도만).
 * - 「동작 줄이기」에서는 나가는 층을 세우지 않고 0ms 로 바로 바뀐다.
 * - 각 층을 자기 `viewKey` 를 키로 한 배열에 담아 나가는 쪽이 리마운트되지 않고 상태(찾기 글 · 스크롤) 그대로 옅어진다.
 * - 나가는 층은 `SheetScrollContext` 를 끊고(`null`) 터치·접근성에서 숨겨 끌기 판정과 낭독을 건드리지 않는다.
 */
export function SheetCrossfade({
  viewKey,
  children,
}: {
  viewKey: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const sheetHeight = useContext(SheetControlContext)?.sheetHeight ?? 'large';
  const inheritedScroll = useContext(SheetScrollContext);
  const reduceMotion = useReduceMotionRef();
  const animRef = useRef<Animated.CompositeAnimation | null>(null);
  const genRef = useRef(0);
  const committedRef = useRef<{key: string; node: React.ReactNode}>({key: viewKey, node: children});
  if (committedRef.current.key === viewKey) {
    committedRef.current.node = children;
  }
  // 층마다 자기 `viewKey` 로 전용 `Animated.Value` 를 쥔다. 한 층이 들어오는 쪽에서 나가는 쪽으로 바뀌어도
  // 같은 `Animated.View` 가 같은 값을 계속 쓰므로 네이티브 구동 값이 바뀌지 않는다.
  const opacities = useRef(new Map<string, Animated.Value>()).current;
  const opacityOf = (key: string, initial: number): Animated.Value => {
    let value = opacities.get(key);
    if (!value) {
      value = new Animated.Value(initial);
      opacities.set(key, value);
    }
    return value;
  };
  const [leaving, setLeaving] = useState<{key: string; node: React.ReactNode; gen: number} | null>(null);

  // 키가 막 바뀐 렌더(레이아웃 이펙트가 상태를 올리기 전)에도 나가는 층을 **같은 자리(키)** 로 계속 그려
  // 언마운트·리마운트가 없게 한다. 「동작 줄이기」에서는 나가는 층을 세우지 않는다.
  const switching = committedRef.current.key !== viewKey && !reduceMotion.current;
  const outgoingLayer = switching
    ? committedRef.current
    : leaving !== null && leaving.key !== viewKey
      ? leaving
      : null;
  const enteringOpacity = opacityOf(viewKey, switching ? 0 : 1);

  useLayoutEffect(() => {
    const outgoing = committedRef.current;
    if (outgoing.key === viewKey) return;
    committedRef.current = {key: viewKey, node: children};
    animRef.current?.stop();
    animRef.current = null;
    genRef.current += 1;
    const gen = genRef.current;
    for (const key of [...opacities.keys()]) {
      if (key !== viewKey && key !== outgoing.key) opacities.delete(key);
    }
    if (reduceMotion.current) {
      opacities.delete(outgoing.key);
      opacityOf(viewKey, 1).setValue(1);
      setLeaving(null);
      return;
    }
    setLeaving({key: outgoing.key, node: outgoing.node, gen});
    // `children` 은 같은 `viewKey` 안에서 매 렌더마다 바뀌므로 의존성에 넣지 않는다 — `viewKey` 가 바뀔 때만 교차한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, reduceMotion]);

  useEffect(() => {
    if (leaving === null) return;
    const {gen, key} = leaving;
    const anim = Animated.parallel([
      Animated.timing(opacityOf(key, 1), {
        toValue: 0,
        duration: SHEET_CROSSFADE_MS,
        easing: EASE_OUT,
        useNativeDriver: true,
      }),
      Animated.timing(opacityOf(viewKey, 0), {
        toValue: 1,
        duration: SHEET_CROSSFADE_MS,
        easing: EASE_OUT,
        useNativeDriver: true,
      }),
    ]);
    animRef.current = anim;
    anim.start(() => {
      if (genRef.current !== gen) return;
      animRef.current = null;
      opacities.delete(key);
      setLeaving(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving]);

  useEffect(
    () => () => {
      animRef.current?.stop();
      animRef.current = null;
    },
    [],
  );

  const bodyStyle = sheetHeight === 'fit' ? styles.bodyFit : styles.body;

  // 층은 `key={viewKey}` 로 같은 부모(`View`) 아래 이어진다 — 들어오는 층이던 것이 나가는 층이 돼도
  // `Animated.View` · `Provider` · 본문의 자리가 그대로라 React 가 본문을 다시 마운트하지 않는다(찾기 글 · 스크롤 보존).
  const layer = (
    key: string,
    node: React.ReactNode,
    role: 'in' | 'out',
    opacity: Animated.Value,
  ): React.JSX.Element =>
    role === 'out' ? (
      <Animated.View
        key={key}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[StyleSheet.absoluteFill, styles.crossfadeOut, {opacity}]}
        testID="page-sheet-content-out">
        <SheetScrollContext.Provider value={null}>{node}</SheetScrollContext.Provider>
      </Animated.View>
    ) : (
      <Animated.View key={key} style={[bodyStyle, {opacity}]} testID="page-sheet-content-in">
        <SheetScrollContext.Provider value={inheritedScroll}>{node}</SheetScrollContext.Provider>
      </Animated.View>
    );

  // 한 배열(같은 슬롯)에 두 층을 담아야 키로 짝지어진다 — 따로 두 슬롯에 두면 자리가 바뀔 때 다시 마운트된다.
  const layers: React.JSX.Element[] = [];
  if (outgoingLayer) {
    layers.push(layer(outgoingLayer.key, outgoingLayer.node, 'out', opacityOf(outgoingLayer.key, 1)));
  }
  layers.push(layer(viewKey, children, 'in', enteringOpacity));
  return <View style={bodyStyle}>{layers}</View>;
}

/**
 * 저장 안 한 입력을 버릴지 묻는다 — iOS 시트가 `isModalInPresentation` 일 때 닫으려는 시도에 답하는 방식(액션 시트)이다.
 * `discard` 는 「버리기」를 골랐을 때만 불린다. 시트가 직접 쥔 묻기를 바꾸려면 `onDiscardPrompt` 를 준다.
 */
function askDiscardDefault(discard: () => void): void {
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: '버릴까요?',
      message: '저장하지 않은 내용이 있어요.',
      options: ['버리기', '계속 편집'],
      destructiveButtonIndex: 0,
      cancelButtonIndex: 1,
    },
    index => {
      if (index === 0) discard();
    },
  );
}

export function PageSheet({
  onClose,
  onShow,
  onNavigateBack,
  accessibilityLabel,
  children,
  testID,
  height = 'large',
  scrimTestID = 'page-sheet-scrim',
  scrimLabel = '시트 닫기',
  dirty = false,
  onDiscardPrompt,
  keepOnEntry = false,
}: {
  onClose: () => void;
  /** iOS 가 이 시트를 정말 띄웠을 때 한 번. 다른 Modal 과 겹쳐 거절되면 오지 않는다(#5417). */
  onShow?: () => void;
  /** A nested picker replaces this sheet's content (#4322). Dismiss gestures
   * return to its editor without dismissing the Modal or losing its draft.
   * Committed actions (`usePageSheetAction`) still dismiss the whole sheet. */
  onNavigateBack?: () => void;
  /** 시트가 무엇인지. 보조기술이 모달에 들어설 때 읽는다. */
  accessibilityLabel: string;
  children: React.ReactNode;
  testID?: string;
  /** 화면을 얼마나 차지하는가. 기본 `large` 는 이 그릇이 처음부터 그리던 모양이다. */
  height?: SheetHeight;
  /** 스크림(배경)의 testID — 옛 시트들이 제 이름으로 쓰던 것을 이어받는다. */
  scrimTestID?: string;
  /** 스크림의 보조기술 이름. 「… 닫기」 문장은 시트마다 다르다(「대화 액션 닫기」). */
  scrimLabel?: string;
  /**
   * 저장 안 한 입력이 있는가(편집 중 시트). 참이면 X·스크림·끌기·escape 로 닫으려 할 때 닫지 않고 「버릴까요?」를 묻는다.
   * 행동 누름(`usePageSheetAction`)은 묻지 않는다.
   */
  dirty?: boolean;
  /**
   * `dirty` 일 때 닫으려는 시도에 불린다. 「버리기」를 고르면 `discard()` 를 부른다 — 부르지 않으면 시트는 그대로다.
   * 생략하면 iOS 액션 시트(「버릴까요?」)다.
   */
  onDiscardPrompt?: (discard: () => void) => void;
  /**
   * 알림이 새 입구로 들어와도 **걷히지 않는** 시트(#5058). 기본(거짓)은 걷힌다(#4667) — 알림의 목적지를 시트가 덮은 채로 두지
   * 않기 위해서다. 참은 둘이 모두 맞는 시트뿐이다: ① 사람이 연 것이 아니라 앱이 한 번 세운 것이라 걷히면 다시 열 문이 없고,
   * ② 걷히면 그 시트가 기다리던 일이 함께 멈춘다. 사람이 연 시트는 걷혀도 연 문이 그대로 남아 있으니 해당하지 않는다. 참인 시트는
   * 목적지 위에 남고 사람이 X 로 닫아야 메시지가 보인다 — 그 값을 치를 만한 시트만 쓴다. 지금은 `DeviceKeyLinkGate` 하나이고
   * 고른 이유·뺀 이유는 `docs/design-system/phone-sheets.md` §2 에 있다.
   */
  keepOnEntry?: boolean;
}): React.JSX.Element {
  // 다른 Modal·시스템 화면을 띄우는 행동(`usePageSheetHandoff`, #5417)은 이 Modal 이 iOS 에서 **다 내려간 뒤에** 불려야 한다. 신호(`onDismiss`)는 Modal 이 **마운트된 채**
  // `visible=false` 가 될 때만 온다(부모가 언마운트하면 Fabric 이 사라진 뷰의 이벤트를 버린다) - 그래서 슬라이드가 끝나면 이 그릇이 먼저 Modal 만 내리고(`shown`),
  // 신호가 오면 그때 `onClose` -> 행동을 부른다. 기다리는 뒷일(`handoff`)은 한 번만 불린다: 신호·안전망 시계·언마운트 중 먼저 오는 쪽이 부르고 나머지는 빈손이다.
  const [shown, setShown] = useState(true);
  const handoff = useRef<(() => void) | null>(null);
  // 뒷일이 한 번이라도 시작됐는가. 안전망 시계가 먼저 부른 뒤에 늦게 온 신호가 `onClose` 를 또 부르지 않게 한다.
  const handedOff = useRef(false);
  // 이 Modal 이 정말 떴는가. 다른 Modal 이 내려가는 화면 갱신에서 서면, iOS 가 앞의 것을 다 내렸다는 말이 이 Modal 로 온다(#4289: 목록이 걷히며 선 물음이 곧바로 닫혔다).
  const risen = useRef(false);
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishHandoff = useCallback(() => {
    if (watchdog.current !== null) {
      clearTimeout(watchdog.current);
      watchdog.current = null;
    }
    const run = handoff.current;
    handoff.current = null;
    run?.();
  }, []);
  const beginHandoff = useCallback(
    (run: () => void) => {
      handoff.current = run;
      handedOff.current = true;
      // 신호가 없는 플랫폼은 기다릴 것이 없다. 그 밖에는 신호가 먼저이고 이 시계는 안전망이다.
      if (!HAS_DISMISS_SIGNAL) {
        finishHandoff();
        return;
      }
      watchdog.current = setTimeout(finishHandoff, HANDOFF_WATCHDOG_MS);
      setShown(false);
    },
    [finishHandoff],
  );
  // 기다리는 도중 부모가 시트를 걷으면(행이 사라짐·로그아웃) 신호는 오지 않는다. 뒷일은 그 언마운트에서 한 번 부른다(`usePageSheetAction` 의 「불리지 않음은 없다」와 같다).
  useEffect(() => finishHandoff, [finishHandoff]);

  return (
    <Modal
      visible={shown}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onNavigateBack ?? onClose}
      onShow={() => {
        risen.current = true;
        onShow?.();
      }}
      onDismiss={() => {
        if (handoff.current !== null) finishHandoff();
        else if (risen.current && !handedOff.current) onClose();
      }}
      testID={testID}>
      <SafeAreaProvider>
        <SheetFrame
          onClose={onClose}
          onHandoff={beginHandoff}
          onNavigateBack={onNavigateBack}
          accessibilityLabel={accessibilityLabel}
          height={height}
          scrimTestID={scrimTestID}
          scrimLabel={scrimLabel}
          dirty={dirty}
          onDiscardPrompt={onDiscardPrompt}
          keepOnEntry={keepOnEntry}>
          {children}
        </SheetFrame>
      </SafeAreaProvider>
    </Modal>
  );
}

/** 터치 이벤트의 시각(ms). 속도 창이 이것으로 잰다. */
const stamp = (event: {nativeEvent: {timestamp?: number}}): number => event.nativeEvent.timestamp ?? Date.now();

/** 속도 표본은 창(100ms)보다 길게 들고 있을 이유가 없다 — 이만큼만 쥔다. */
const MAX_SAMPLES = 24;

function SheetFrame({
  onClose,
  onHandoff,
  onNavigateBack,
  accessibilityLabel,
  height: sheetHeight,
  scrimTestID,
  scrimLabel,
  dirty,
  onDiscardPrompt,
  keepOnEntry,
  children,
}: {
  onClose: () => void;
  /** 슬라이드가 끝났을 때 `run`(= `onClose` -> 행동)을 **Modal 이 다 내려간 뒤로** 미룬다(`usePageSheetHandoff`). */
  onHandoff: (run: () => void) => void;
  onNavigateBack?: () => void;
  accessibilityLabel: string;
  height: SheetHeight;
  scrimTestID: string;
  scrimLabel: string;
  dirty: boolean;
  onDiscardPrompt?: (discard: () => void) => void;
  keepOnEntry: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const {height} = useWindowDimensions();
  const reduceMotion = useReduceMotionRef();
  const keyboardRaw = useKeyboardHeight();
  // 시트가 스스로 키보드를 내리며 단을 바꾸는 길(고르개 X → 행동 목록, #6151 H2)에서는 키보드 이벤트(`keyboardWillHide`)가 오기 전의
  // 이 렌더부터 도착점(키보드 없음)을 기준으로 선다 — 안 그러면 「키보드가 아직 떠 있다」고 보고 출발 오프셋·바닥 자리를 잡고, 키보드가 내려간 뒤에
  // 시트가 한 번 더 툭 내려앉는다. 키보드 높이가 다음에 바뀌면(내려감·다시 오름) 풀린다.
  const keyboardDismissing = useRef(false);
  useEffect(() => {
    keyboardDismissing.current = false;
  }, [keyboardRaw]);
  const keyboardHeight = keyboardDismissing.current ? 0 : keyboardRaw;
  // 시트가 서기 **전에** 이미 올라와 있던 키보드는 시트의 것이 아니다 — 대화 입력창의 키보드다. 닫을 때 그것을
  // 접으면 「답글 달기」를 누른 사람의 키보드를 닫아 주고 마는 화면이 된다(`messageTap.test`). 시트가 선 뒤에
  // 올라온 키보드는 시트 안의 입력이 부른 것이라 시트와 같이 내린다. 키보드가 한 번 내려가면 그 뒤에 올라오는 것은 더
  // 이상 「서기 전부터」가 아니다. (iOS 는 Modal 을 띄울 때 보통 키보드를 접으므로 이 구분은 드문 경우의 안전망이다.)
  const keyboardWasUp = useRef(keyboardRaw > 0);
  useEffect(() => {
    if (keyboardRaw === 0) keyboardWasUp.current = false;
  }, [keyboardRaw]);
  // 닫는 길의 정체성을 고정한다: `onClose`(부모가 렌더마다 새 화살표를 줄 수 있다)와 키보드 높이를 ref 로 읽는다.
  // 안 그러면 부모가 리렌더될 때마다 `close` 가 새로 만들어져 끌기 응답자(`pan`)가 새 인스턴스로 갈리고(끄는
  // 도중이면 제스처가 리셋된다) `usePageSheetClose()` 를 의존성으로 든 소비자의 효과가 다시 돈다.
  // 같은 이유로 `dirty`·묻기·시트 높이·스크롤 오프셋도 ref/Map 으로 읽는다 — 응답자의 의존성에 넣지 않는다.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onHandoffRef = useRef(onHandoff);
  onHandoffRef.current = onHandoff;
  const backRef = useRef(onNavigateBack);
  backRef.current = onNavigateBack;
  const keyboardRef = useRef(keyboardRaw);
  keyboardRef.current = keyboardRaw;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const promptRef = useRef(onDiscardPrompt);
  promptRef.current = onDiscardPrompt;
  const travel = useRef(new Animated.Value(height)).current;
  // 높이 단 전환(`fit` ↔ `large` 등) 전용 이동 값(#6151). 닫기·끌기(`travel`)와 따로 두어
  // 단이 바뀌는 동안 뒤 어둠(`scrimOpacityValue`)의 불투명도가 흔들리지 않는다.
  // 단 전환마다 **새 값**을 만든다: 출발 오프셋(delta)을 높이가 바뀌는 바로 그 렌더에서 값의 초기값으로 심어, 새 높이와 같은 커밋에
  // 실린다. 이 값은 네이티브 값이 없는 감싸개(`page-sheet-step`)에만 쓰고 JS 로 움직인다 — 시트 자신의 변환에 두면 `travel`(네이티브)과 함께
  // 네이티브 모듈로 올라가 커밋보다 먼저 그려졌다(r2 실측, JSX 의 감싸개 머리말).
  // 예전에는 커밋 뒤 `useLayoutEffect` 에서 `setValue(delta)` 를 보내 새 높이보다 먼저(또는 늦게) 적용돼
  // 첫 프레임에 시트가 반대쪽으로 튀었다(#6151 H1). 위 끝 = 바닥 기준 (높이 − 이동) 이라, 새 높이 + 출발 오프셋이 한 커밋이면
  // 첫 프레임의 위 끝은 직전 프레임과 같은 자리다.
  const stepPlanRef = useRef<{
    step: SheetHeight;
    delta: number;
    value: Animated.Value;
    active: boolean;
  } | null>(null);
  const stepAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  // 단 움직임의 시작을 미뤄 둔 화면 프레임 콜백(아래 단 전환 이펙트). 시작 전에 단이 또 바뀌거나 시트가 사라지면 지운다.
  const stepFrameRef = useRef<number | null>(null);
  const prevStepRef = useRef(sheetHeight);
  const sheetHeightRef = useRef(sheetHeight);
  sheetHeightRef.current = sheetHeight;
  // 내용 맞춤 단의 잰 높이는 **바닥 자리(키보드로 뜬 높이)마다** 따로 둔다 — 키보드가 떠 있는 동안의 높이는 큰 단의 위 끝에 눌려 줄어 있어서,
  // 키보드 없이 돌아오는 전환(글 칸 키보드 → 이모지 칸 → X)이 그 값을 쓰면 출발 오프셋이 커져 첫 프레임에 위로 튄다(r3 실측 한 프레임).
  const fitHeightByLift = useRef(new Map<number, number>());
  // `prevH`/`nextLifted`: 단이 바뀐 순간의 이전 시트 높이와 새 단의 바닥 자리(키보드로 뜬 높이).
  const pendingStepRef = useRef<{
    prevH: number;
    prevLifted: number;
    nextLifted: number;
    appliedDelta: number;
    startedAt: number;
    /** 끌어 놓은 `travel` 과 함께 출발할 단 움직임(아래 `releaseHold`). 출발 전의 실측 재조정은 값만 고치고, 출발한 뒤에는 고치지 않는다(`travel` 과 짝). */
    joined?: boolean;
  } | null>(null);
  const [stepSkirt, setStepSkirt] = useState(0);
  const closing = useRef(false);
  // 끌어내려 놓아 단이 바뀌는 길(#6151 H1 r4 — 짧게 튕기거나 닫힘 문턱을 갓 넘겨 놓아 목록으로). 예전에는 놓는 순간 `travel` 스프링(네이티브, 위로)이
  // 출발하고 단 오프셋(JS, `EASE_OUT`, 아래로)이 따로 돌아 **두 시계**가 반대로 갔다 — 출발이 빠른 단 오프셋이 이겨 시트가 놓은 자리보다 35~44pt 가라앉았다가
  // 올라왔고(9/9), JS 가 멈추면 긴 놓기도 되돌아갔다. 이제 놓을 때 `travel` 을 **움직이지 않고 붙잡는다**(`held`). 새 높이는 출발 오프셋을 실은 새 값과 한 커밋에
  // 그려지니(놓은 자리 그대로), 그다음 프레임에 단 오프셋과 `travel` 을 같은 스프링(`SETTLE_SPRING`)으로 같은 JS 블록에서 함께 보낸다 — 한 곡선.
  // 놓은 뒤 새 높이가 그려질 때까지 JS 가 멈추는 동안에는 시트가 놓은 자리에 서 있을 뿐 반대로 가지 않는다. `claimed` 는 단 전환 이펙트가 그 일을 맡았다는 뜻이고, 맡지 않으면(단이 그대로인
  // 되돌아가기) 다음 프레임에 보통 `settle` 로 돌아간다.
  const releaseHold = useRef({held: false, claimed: false});
  // 시트가 사라졌는가. 부모가 슬라이드 없이 시트를 걷어 버리면(`closing` 이 거짓인 채로) 언마운트만 남으므로 따로 센다.
  // 값을 읽는 쪽은 `usePageSheetGone` — 닫는 슬라이드가 도는 동안과 사라진 뒤를 함께 말한다.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const isGone = useCallback(() => closing.current || gone.current, []);
  // 본문의 세로 스크롤들이 알려 온 오프셋. 시트의 본문 끌기는 이 값이 전부 맨 위일 때만 선다.
  const scrolls = useMemo(() => new Map<symbol, number>(), []);
  // 같은 열쇠로, 그 스크롤의 내용이 뷰포트를 넘치는가. 넘치는(또는 모르는) 스크롤이 하나라도 있으면 본문은 시작 응답자를 잡지 않는다.
  const overflows = useMemo(() => new Map<symbol, boolean>(), []);
  // 시트가 끌기를 쥐고 있는 동안 본문 스크롤을 얼린다(`SheetScroll` 이 읽는다).
  const [frozen, setFrozen] = useState(false);
  // 시트가 실제로 선 높이 — 레이아웃이 알려 준 값. 아직 모르면 상자에서 어림한 값을 쓴다(아래 `sheetBox`).
  const [measured, setMeasured] = useState(0);
  const measuredRef = useRef(0);

  // 단계별 상자. 큰 단은 상태 막대가 58보다 깊은 기기(다이내믹 아일랜드)에서 그 아래 4pt 에서
  // 시작한다 — 58 은 시안 기기(390×844, 상태 막대 54)의 값이라 그 위에 올리면 시계와 겹친다.
  // 내용 맞춤·중간 단은 키보드가 올라와 있으면 시트의 바닥이 키보드 윗면에 앉는다(`sheetFrame` 머리말).
  const frame = sheetFrame(sheetHeight, height, insets.top, keyboardHeight);
  // 시트가 실제로 올라간 높이. 큰 단은 올리지 않으므로 0 이다(몸 스크롤이 안전 영역 여백을 걷을지 정한다).
  const lifted = sheetHeight === 'large' ? 0 : keyboardHeight;
  const prevLiftedRef = useRef(lifted);
  if (stepPlanRef.current === null) {
    stepPlanRef.current = {step: sheetHeight, delta: 0, value: new Animated.Value(0), active: false};
  } else if (stepPlanRef.current.step !== sheetHeight) {
    // 단이 바뀐 렌더: 출발 오프셋을 지금 셈해 새 값의 초기값으로 둔다(렌더 중 ref 갱신은 같은 단에 멱등이다).
    const prevStep = stepPlanRef.current.step;
    const prevH =
      measuredRef.current > 0
        ? measuredRef.current
        : estimatedSheetHeight(sheetFrame(prevStep, height, insets.top, prevLiftedRef.current), height);
    const fitMeasured = sheetHeight === 'fit' ? (fitHeightByLift.current.get(lifted) ?? 0) : 0;
    const nextH = fitMeasured > 0 ? fitMeasured : estimatedSheetHeight(frame, height);
    // 위 끝의 화면 바닥 기준 높이 = 바닥 자리(키보드로 뜬 높이) + 시트 높이. 키보드가 떠 있는 채 `fit`(바닥이 키보드 윗면)
    // ↔ `large`(바닥 0)로 바뀌면 높이 차뿐 아니라 바닥 자리 차이도 위 끝 출발 오프셋에 들어간다(#6151 M1).
    const delta = reduceMotion.current ? 0 : sheetStepDelta(prevH + prevLiftedRef.current, nextH + lifted);
    stepPlanRef.current = {step: sheetHeight, delta, value: new Animated.Value(delta), active: delta !== 0};
  }
  const stepPlan = stepPlanRef.current;
  // 줄어드는 단의 바닥 아래 치마는 단이 바뀐 바로 그 커밋에 서야 한다(상태 갱신을 기다리면 한 프레임 빈 띠가 보인다).
  const stepSkirtNow = stepPlan.active ? sheetStepSkirtHeight(stepPlan.delta) : stepSkirt;
  // 문턱·스크림이 나누는 높이: 잰 값이 이기고, 레이아웃이 오기 전에는 상자에서 어림한다.
  const sheetBox = measured > 0 ? measured : estimatedSheetHeight(frame, height);
  const boxRef = useRef(sheetBox);
  boxRef.current = sheetBox;

  useEffect(() => {
    if (reduceMotion.current) {
      travel.setValue(0);
      return;
    }
    Animated.timing(travel, {
      toValue: 0,
      duration: SHEET_SLIDE_MS,
      useNativeDriver: true,
    }).start();
  }, [travel, reduceMotion]);

  // 높이 단이 바뀌면(`fit` ↔ `large` 등) 위 끝이 260ms 동안 부드럽게 자라고 준다(#6151).
  // 틀 값(height/top)을 직접 움직이지 않고 `stepShift` 변환(`translateY`)만 움직이며,
  // `travel` 과 분리돼 있어 스크림 불투명도는 변하지 않는다. 「동작 줄이기」에서는 0ms.
  useLayoutEffect(() => {
    const prevStep = prevStepRef.current;
    if (prevStep === sheetHeight) return;
    prevStepRef.current = sheetHeight;
    // 출발 오프셋과 새 값은 렌더에서 이미 셈해 새 높이와 같은 커밋에 붙었다. 여기서는 그 값을 0 으로 움직이기만 한다.
    const plan = stepPlanRef.current!;
    const stepShift = plan.value;
    const delta = plan.delta;
    const prevLifted = prevLiftedRef.current;
    const prevH =
      measuredRef.current > 0
        ? measuredRef.current
        : estimatedSheetHeight(sheetFrame(prevStep, height, insets.top, prevLifted), height);
    stepAnimRef.current?.stop();
    stepAnimRef.current = null;
    if (stepFrameRef.current !== null) cancelAnimationFrame(stepFrameRef.current);
    stepFrameRef.current = null;
    pendingStepRef.current = null;
    // 끌어 놓은 `travel` 이 붙잡혀 기다리고 있으면 이 단 전환이 함께 데려간다(`releaseHold` 머리말).
    const joined = releaseHold.current.held;
    if (joined) releaseHold.current.claimed = true;
    if (reduceMotion.current || delta === 0) {
      stepShift.setValue(0);
      plan.active = false;
      setStepSkirt(0);
      if (joined) {
        releaseHold.current = {held: false, claimed: false};
        if (reduceMotion.current) travel.setValue(0);
        else Animated.spring(travel, SETTLE_SPRING).start();
      }
      return;
    }
    setStepSkirt(sheetStepSkirtHeight(delta));
    if (sheetHeight === 'fit') {
      pendingStepRef.current = {
        prevH,
        prevLifted,
        nextLifted: lifted,
        appliedDelta: delta,
        startedAt: Date.now(),
        joined,
      };
    }
    // 붙잡힌 `travel` 과 함께 가는 단 움직임은 놓기 스프링과 **같은 설정**이다(`EASE_OUT` 260ms 가 아니다). 구동만 JS 로 둔다 — 이 값을 출발 때 네이티브로
    // 올리면 그 감싸개가 네이티브에 이어지는 첫 프레임에 변환이 0 으로 한 번 그려졌다(시뮬레이터 실측, 놓은 자리 +145pt 한 프레임 7/7). 그 밖의 단 전환은
    // 그대로 JS 구동 `EASE_OUT` 260ms 다.
    const anim = joined
      ? Animated.spring(stepShift, {...SETTLE_SPRING, useNativeDriver: false})
      : Animated.timing(stepShift, {
          toValue: 0,
          duration: SHEET_STEP_MS,
          easing: EASE_OUT,
          // JS 구동(#6151 H1) — 네이티브로 올리면 출발 오프셋이 새 높이를 실은 커밋보다 먼저 화면에 닿는다(JSX 의 감싸개 머리말).
          useNativeDriver: false,
        });
    stepAnimRef.current = anim;
    const pending = pendingStepRef.current;
    // 시계는 새 높이가 화면에 붙은 **뒤에** 건다(#6151 H1 r3). 무거운 본문(처음 여는 고르개)은 커밋 뒤 마운트가 100ms 남짓 걸리고, 그동안 이
    // 시계가 돌면 첫 프레임이 이미 끝자리 가까이라 260ms 움직임 없이 한 번에 건너뛴다(r3 실측 211 → 79pt). 다음 화면 프레임 콜백은 그 마운트가
    // 끝난 뒤에 온다 — 그때까지 시트는 출발 오프셋(직전 자리)에 서 있다.
    const frame = requestAnimationFrame(() => {
      if (stepAnimRef.current !== anim) return;
      if (pending !== null && pendingStepRef.current === pending) {
        pending.startedAt = Date.now();
        // 함께 가는 움직임은 출발하면 `travel` 과 짝이다 — 뒤늦은 실측 재조정으로 단 오프셋만 따로 고치지 않는다.
        if (joined) pendingStepRef.current = null;
      }
      // 같은 스프링 설정으로 같은 JS 블록에서 출발시킨다 — 둘이 같은 프레임에 시작해 출발값에 비례해 함께 줄어든다.
      // 그 사이 손가락이 다시 잡았으면(`held` 풀림) `travel` 은 손가락의 것이라 단 움직임만 간다.
      const withTravel = joined && releaseHold.current.held;
      if (joined) releaseHold.current = {held: false, claimed: false};
      const run = () => anim.start(({finished}) => {
        if (stepAnimRef.current === anim) {
          stepAnimRef.current = null;
          pendingStepRef.current = null;
          if (finished) {
            stepShift.setValue(0);
            plan.active = false;
            setStepSkirt(0);
          }
        }
      });
      if (!withTravel) {
        run();
        return;
      }
      // `travel`(네이티브)은 다음 화면 프레임부터 움직이고 JS 로 그리는 단 오프셋은 이 프레임에 바로 닿는다 — 같이 출발시키면 단 오프셋이 한 프레임 앞서
      // 시트가 놓은 자리보다 3~7pt 가라앉았다(시뮬레이터 실측). 단 오프셋을 한 화면 프레임 늦게 출발시켜 `travel` 이 앞서게 한다(같은 스프링, 셈: 되돌아감 ≤ 1.2pt).
      Animated.spring(travel, SETTLE_SPRING).start();
      stepFrameRef.current = requestAnimationFrame(() => {
        stepFrameRef.current = null;
        if (stepAnimRef.current === anim) run();
      });
    });
    stepFrameRef.current = frame;
    // `sheetHeight` 가 바뀔 때만 발화한다 — 키보드 높이·창 크기 변화에 단 전환을 오작동시키지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetHeight, reduceMotion]);

  // 바닥 자리(키보드로 뜬 높이)를 **매 커밋** 기록한다 — 단 전환 이펙트가 「직전 커밋의 값」을 읽도록 그 뒤에 둔다.
  // (단이 안 바뀐 채 키보드만 오르내린 값도 담겨야 키보드가 떠 있는 채 바뀌는 단 전환의 출발 오프셋이 맞다.)
  useLayoutEffect(() => {
    prevLiftedRef.current = lifted;
  });

  useEffect(
    () => () => {
      stepAnimRef.current?.stop();
      stepAnimRef.current = null;
      if (stepFrameRef.current !== null) cancelAnimationFrame(stepFrameRef.current);
      stepFrameRef.current = null;
    },
    [],
  );

  // 닫는 길은 하나다 — X·스크림·끌기·escape·행동 누름이 전부 여기를 지난다. `after` 는 행동 누름만
  // 싣는다. 이 함수를 `onPress` 에 직접 걸지 않는다(Pressable 이 첫 인자로 이벤트를 넘긴다):
  // 아래 `close`·`closeThen` 이 인자를 못 박아 감싼다. `release` 는 손가락을 **놓아** 닫는 때만 있다 — 놓은 자리와 속도를
  // 이어 간다: 시간은 남은 거리를 그 속도로 가는 만큼(`releaseSlideMs`, 상하한 안), 곡선은 시작 기울기가 1 이라 첫 순간의
  // 속도가 손가락의 속도인 `FLING_OUT`. 정지에서 출발하는 기본 곡선(`inOut`)은 튕긴 손가락의 속도를 잇지 못하고 멈칫하고,
  // 강한 ease-out(`EASE_OUT`)은 손가락보다 4 배 빠르게 튀어 나간다. 없으면(X·스크림·행동 누름) 기본 길이·기본 곡선이다.
  const slideOut = useCallback(
    (after?: () => void, release?: {offset: number; velocity: number}, afterDismissed = false) => {
      if (closing.current) return;
      closing.current = true;
      // 붙잡힌 `travel` 은 이제 닫는 슬라이드의 것이다.
      releaseHold.current = {held: false, claimed: false};
      const stepRunning = stepAnimRef.current !== null;
      if (stepRunning) {
        stepAnimRef.current?.stop();
        stepAnimRef.current = null;
        pendingStepRef.current = null;
        stepPlanRef.current!.active = false;
        setStepSkirt(0);
      }
      // 시트 안의 입력이 부른 키보드는 시트와 같이 내려간다. 안 그러면 시트가 다 나간 뒤에야(언마운트 때)
      // 키보드가 혼자 내려간다.
      if (keyboardRef.current > 0 && !keyboardWasUp.current) Keyboard.dismiss();
      const finish = () => {
        const run = () => {
          // `onClose` 가 먼저다: 행동이 시트를 다시 열 수 있고, 그 말이 마지막이어야 한다.
          onCloseRef.current();
          after?.();
        };
        // 다른 Modal·시스템 화면을 띄우는 행동은 이 Modal 이 iOS 에서 다 내려간 뒤에 부른다(#5417). 나머지는 곧바로.
        if (afterDismissed) onHandoffRef.current(run);
        else run();
      };
      const stepShift = stepPlanRef.current!.value;
      if (reduceMotion.current) {
        stepShift.setValue(0);
        finish();
        return;
      }
      const duration = release
        ? releaseSlideMs(height - release.offset, release.velocity)
        : SHEET_SLIDE_MS;
      const travelAnim = Animated.timing(travel, {
        toValue: height,
        duration,
        ...(release ? {easing: FLING_OUT} : {}),
        useNativeDriver: true,
      });
      // 단 전환 중에 닫히면 `stepShift` 도 함께 0 으로 내려 시트가 화면 안에 멈춘 채 남지 않게 한다(#6151).
      if (stepRunning) {
        Animated.parallel([
          travelAnim,
          Animated.timing(stepShift, {
            toValue: 0,
            duration,
            useNativeDriver: true,
          }),
        ]).start(finish);
      } else {
        travelAnim.start(finish);
      }
    },
    [height, reduceMotion, travel],
  );
  // 저장 안 한 입력이 있으면 닫지 않고 묻는다. 「버리기」는 슬라이드로 닫는 같은 길이다.
  const askDiscard = useCallback(() => {
    (promptRef.current ?? askDiscardDefault)(() => slideOut());
  }, [slideOut]);
  // 사용자가 부른 닫기(X·스크림·escape·끌기)가 지나는 문. 행동 누름(`closeThen`)은 이 문을 지나지 않는다.
  const close = useCallback(() => {
    if (backRef.current && !closing.current) {
      if (keyboardRef.current > 0) keyboardDismissing.current = true;
      Keyboard.dismiss();
      backRef.current();
      return;
    }
    if (dirtyRef.current && !closing.current) {
      askDiscard();
      return;
    }
    slideOut();
  }, [askDiscard, slideOut]);
  const closeThen = useCallback(
    (action: () => void) => slideOut(action),
    [slideOut],
  );
  const handoff = useCallback(
    (action: () => void) => slideOut(action, undefined, true),
    [slideOut],
  );
  // 알림이 새 입구로 들어왔다(#4667) — 사람이 부른 닫기가 아니다. `close()` 가 아니라 `slideOut()` 이 곧바로 닫는다:
  // `close()` 는 저장 안 한 입력이 있으면 「버릴까요?」를 묻고(`dirty`) 중첩 선택기가 있으면 한 겹만 벗기는데(`onNavigateBack`),
  // 알림을 누른 사람에게 그 물음은 자기가 한 적 없는 닫기에 대한 것이고 목적지는 그 뒤에 서 있다. 쓰던 글은 입력이 든 시트가
  // 같은 방송을 받으며 맡긴다(`lib/entryDrafts.ts`). 이미 닫는 중이면 `slideOut` 이 알아서 무시한다. 이 그릇을 쓰는 모든
  // 시트가 한꺼번에 덮이는 이유가 이 한 줄이다 — 시트마다 구독하지 않는다. 걷히면 안 되는 시트(`keepOnEntry`, #5058)는 구독은
  // 두고 부를 때 값을 본다: 값이 바뀌어도 구독이 갈리지 않는다(방송 도중에 구독이 갈리면 그 표면이 방송을 놓친다).
  const keepRef = useRef(keepOnEntry);
  keepRef.current = keepOnEntry;
  useDismissOnEntry(() => {
    if (!keepRef.current) slideOut();
  });

  // 제자리로. 동작 줄이기가 켜져 있으면 미끄러지지 않고 바로 선다.
  const settle = useCallback(() => {
    releaseHold.current = {held: false, claimed: false};
    if (reduceMotion.current) {
      travel.setValue(0);
      return;
    }
    Animated.spring(travel, SETTLE_SPRING).start();
  }, [reduceMotion, travel]);
  // 끌어 놓아 되돌아가기(`onNavigateBack`) — 단이 바뀔 수 있는 놓기. `travel` 을 놓은 자리에 붙잡아 두고 단 전환과 한 시계로 데려가게 한다(`releaseHold`).
  // 단 전환 이펙트가 맡지 않으면(단이 그대로) 다음 화면 프레임에 보통 `settle` 이다. 동작 줄이기면 바로 선다.
  const holdForStep = useCallback(() => {
    if (reduceMotion.current) {
      settle();
      return;
    }
    const hold = {held: true, claimed: false};
    releaseHold.current = hold;
    requestAnimationFrame(() => {
      if (releaseHold.current === hold && hold.held && !hold.claimed) settle();
    });
  }, [reduceMotion, settle]);

  // 끌기 응답자 둘: 가져가는 조건(`claimsSheetDrag`·`claimsSheetTouchStart`)만 다르고 따라가기·놓기는 같다. 응답자를 쥐는 길은 둘이다.
  //
  //   시작 응답자   누를 것이 아닌 자리(머리의 제목·손잡이 띠, 스크롤이 맨 위인 본문의 빈 자리)에서 시작한 터치. RN `Modal` 이 시작
  //                 응답자를 쥐고 플러그인이 시트(Modal 의 후손)에는 이동을 묻지 않으므로, 시트가 **시작에서** 잡아야 닿는다
  //                 (`claimsSheetTouchStart` 머리말). 잡은 뒤에는 얌전히 기다리다가 이동이 조건을 채우면 쥔다.
  //   이동 가로채기 단추·행·입력 위에서 시작한 터치(후손이 응답자다). 시트가 조상으로서 이동에서 가로챈다 — 그 눌림이 취소된다.
  const makePan = useCallback(
    (zone: DragZone) => {
      // 응답자마다 제 상태를 든다(머리·본문이 서로의 상태를 건드리지 않게). 응답자는 `useMemo` 로 한 번 만들어 끌기 내내 같은 것이다.
      //   engaged   끌기를 **실제로 쥐었는가**. 시작 응답자는 터치가 시작될 때 얌전히 응답자를 쥐고(armed) 이동이 조건을 채울 때 비로소 쥔다.
      //   dyBase    쥔 순간의 터치 시작부터의 이동 — 그때까지의 이동(첫 문턱)은 흡수한다.
      //   dyOffset  grant 가 `g.dy` 를 0 으로 되돌리기 전에 이미 움직인 거리(이동 가로채기 길). 시작 응답자 길은 0 이다.
      //   lastDy    가장 최근 이동 협상에서 본 `g.dy` — 가로채서 grant 가 오면 `dyOffset` 이 된다.
      //   stolen    이동 가로채기(`onMoveShouldSet…`)가 참을 돌려줬다 — 곧 오는 grant 는 이미 조건을 통과했으니 바로 쥔다.
      //   samples   놓는 속도를 잴 표본. **터치 시작부터** 모은다(쥐기 전의 이동 포함) — 빠른 튕김은 쥐는 첫 이벤트가 전체 이벤트의 상당수라,
      //             쥔 뒤의 표본만으로는 `VELOCITY_MIN_SAMPLES` 에 못 미쳐 속도가 0 으로 읽히고 「짧아도 빠르면 닫힘」이 꺼진다
      //             (시뮬레이터 실측: 100pt/100ms 튕김의 표본 2 → 속도 0, #4612 2단계). 응답자마다 따로 둔다 — 조상 응답자가 같은 이동을
      //             또 적어 표본 수를 부풀리지 않게.
      const state = {
        engaged: false,
        dyBase: 0,
        dyOffset: 0,
        lastDy: 0,
        stolen: false,
        samples: [] as DragSample[],
      };
      /** 터치 시작부터의 누적 이동(pt, 아래가 양수) — 어느 길로 쥐었든 같은 기준이다. */
      const travelled = (g: {dy: number}) => g.dy + state.dyOffset;
      const record = (e: Parameters<typeof stamp>[0], g: {dy: number}) => {
        state.samples.push({y: travelled(g), t: stamp(e)});
        if (state.samples.length > MAX_SAMPLES) state.samples.shift();
      };
      // 지금 이 이동이 끌기를 쥘 만한가(판정은 순수 함수).
      const wants = (g: {dx: number; dy: number; numberActiveTouches: number}) =>
        claimsSheetDrag({
          zone,
          dx: g.dx,
          dy: g.dy,
          touches: g.numberActiveTouches,
          closing: closing.current,
          scrollOffsets: [...scrolls.values()],
        });
      const engage = (g: {dy: number}) => {
        // 손가락이 다시 잡았다 — 붙잡혀 기다리던 `travel` 은 이제 손가락의 것이다.
        releaseHold.current = {held: false, claimed: false};
        state.engaged = true;
        state.dyBase = travelled(g);
        setFrozen(true);
      };
      return PanResponder.create({
        // 새 터치(첫 손가락)마다 상태를 비운다. 캡처 길은 모든 후보를 지나므로 늘 돈다 — 쥐지는 않는다. 둘째 손가락의 시작은 끌기를 끊지 않는다.
        onStartShouldSetPanResponderCapture: e => {
          if (e.nativeEvent.touches.length === 1) {
            state.engaged = false;
            state.stolen = false;
            state.dyOffset = 0;
            state.lastDy = 0;
            state.samples = [{y: 0, t: stamp(e)}];
          }
          return false;
        },
        // 시작 응답자: 머리는 늘, 본문은 스크롤이 맨 위일 때만. 닫는 중에는 잡지 않는다(슬라이드를 끊으면 행동이 앞당겨 불린다).
        onStartShouldSetPanResponder: () =>
          claimsSheetTouchStart({
            zone,
            closing: closing.current,
            scrollOffsets: [...scrolls.values()],
            scrollsOverflow: [...overflows.values()].some(Boolean),
          }),
        // 이동 가로채기. 캡처 길이 먼저다: 단추·행 위에서 시작한 끌기를 가져와야 그 눌림이 취소된다.
        onMoveShouldSetPanResponderCapture: (e, g) => {
          // 쥐기 전의 이동도 속도 표본이다(캡처 길은 이동마다 한 번 돈다 — 같은 이벤트를 또 적지 않는다).
          state.lastDy = g.dy;
          record(e, g);
          const claim = wants(g);
          if (claim) state.stolen = true;
          return claim;
        },
        // 머리는 버블 길도 같은 판정이다(옛 손잡이 띠가 이 길이었다). 본문은 캡처 길뿐이다.
        onMoveShouldSetPanResponder: (_e, g) => {
          const claim = zone === 'header' && wants(g);
          if (claim) state.stolen = true;
          return claim;
        },
        // 끌기를 쥔 동안 다른 응답자(스크롤)가 가져가지 못하게 한다. 기다리는 동안에도 내주지 않는다 — 조상의 가로채기가 끌기를 둘로 쪼개지 않게.
        onPanResponderTerminationRequest: () => false,
        // 가로채서 쥔 길은 이미 조건을 통과했으니 바로 쥔다(`g.dy` 는 grant 가 0 으로 되돌렸다). 시작 응답자는 기다린다.
        onPanResponderGrant: (_e, g) => {
          if (state.stolen) {
            // 이미 움직인 거리(`lastDy`)는 grant 가 0 으로 되돌렸으니 기준에 더해 둔다. 그 이동은 위에서 표본으로 적혔다.
            state.stolen = false;
            state.dyOffset = state.lastDy;
            engage(g);
          } else {
            state.engaged = false;
            state.dyOffset = 0;
          }
        },
        onPanResponderMove: (e, g) => {
          record(e, g);
          if (!state.engaged) {
            // 기다리는 응답자: 탭·가로 쓸기·위로 쓸기는 시트가 할 일이 없다. 아래로 문턱을 넘고 세로가 앞서면 그때 쥔다.
            if (!wants({...g, dy: travelled(g)})) return;
            engage(g);
          }
          travel.setValue(sheetFollow(travelled(g) - state.dyBase));
        },
        onPanResponderRelease: (e, g) => {
          // 쥐지 않은 채 끝났다(탭·스크롤) — 시트가 할 일이 없다.
          if (!state.engaged) return;
          state.engaged = false;
          setFrozen(false);
          const offset = sheetFollow(travelled(g) - state.dyBase);
          const velocity = releaseVelocity(state.samples, stamp(e));
          if (!shouldDismissSheet(offset, velocity, boxRef.current)) {
            settle();
            return;
          }
          // 저장 안 한 입력이 있으면 제자리로 돌아온 뒤에 묻는다.
          if (backRef.current) {
            holdForStep();
            if (keyboardRef.current > 0) keyboardDismissing.current = true;
            Keyboard.dismiss();
            backRef.current();
            return;
          }
          if (dirtyRef.current) {
            settle();
            askDiscard();
            return;
          }
          slideOut(undefined, {offset, velocity});
        },
        // 시스템이 끌기를 거둬 갔다(알림·제스처): 어중간한 자리에 남지 않게 제자리로. 쥐지 않았으면 할 일이 없다.
        onPanResponderTerminate: () => {
          state.stolen = false;
          if (!state.engaged) return;
          state.engaged = false;
          setFrozen(false);
          settle();
        },
      });
    },
    [askDiscard, holdForStep, overflows, scrolls, settle, slideOut, travel],
  );
  const headerPan = useMemo(() => makePan('header'), [makePan]);
  const bodyPan = useMemo(() => makePan('body'), [makePan]);

  const control = useMemo<SheetControl>(
    () => ({
      close,
      closeThen,
      handoff,
      keyboardHeight: lifted,
      dragHandlers: headerPan.panHandlers,
      isGone,
      sheetHeight,
    }),
    [close, closeThen, handoff, lifted, headerPan, isGone, sheetHeight],
  );
  const scrollPort = useMemo<SheetScrollPort>(() => ({scrolls, overflows, frozen}), [scrolls, overflows, frozen]);

  // 스크림은 시트가 내려간 만큼 **비례해** 옅어진다 — 시트가 제 높이만큼 내려 화면을 나가는 순간 0 이다.
  // 위로 늘어난(고무줄) 때는 clamp 로 더 짙어지지 않는다. 같은 두 점이 `scrimOpacity` 다.
  const scrimOpacityValue = travel.interpolate({
    inputRange: [0, Math.max(1, sheetBox)],
    outputRange: [1, 0],
    extrapolate: 'clamp',
  });

  const onSheetLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const next = Math.round(event.nativeEvent.layout.height);
      const step = sheetHeightRef.current;
      const plan = stepPlanRef.current!;
      const stepShift = plan.value;
      // 이 레이아웃이 그려진 커밋의 바닥 자리(`prevLiftedRef` 는 매 커밋 레이아웃 이펙트가 적는다).
      if (step === 'fit') fitHeightByLift.current.set(prevLiftedRef.current, next);
      const pending = pendingStepRef.current;
      if (pending && step === 'fit' && !closing.current) {
        pendingStepRef.current = null;
        const trueDelta = sheetStepDelta(pending.prevH + pending.prevLifted, next + pending.nextLifted);
        if (pending.joined && Math.abs(trueDelta - pending.appliedDelta) > 1 && !reduceMotion.current) {
          // 끌어 놓은 `travel` 과 함께 출발하기 전이다(출발하면 `pendingStepRef` 가 비워진다) — 출발값만 실측으로 고친다. 시계는 그대로 하나다.
          stepShift.setValue(trueDelta);
          plan.delta = trueDelta;
          setStepSkirt(sheetStepSkirtHeight(trueDelta));
        } else if (Math.abs(trueDelta - pending.appliedDelta) > 1 && !reduceMotion.current) {
          const elapsed = Math.max(0, Date.now() - pending.startedAt);
          const remaining = Math.max(0, SHEET_STEP_MS - elapsed);
          stepAnimRef.current?.stop();
          stepAnimRef.current = null;
          if (remaining > 0 && trueDelta !== 0) {
            const currentDelta = trueDelta * (1 - elapsed / SHEET_STEP_MS);
            stepShift.setValue(currentDelta);
            plan.delta = currentDelta;
            setStepSkirt(sheetStepSkirtHeight(currentDelta));
            const anim = Animated.timing(stepShift, {
              toValue: 0,
              duration: remaining,
              easing: EASE_OUT,
              // 감싸개(`page-sheet-step`)의 값은 네이티브로 올리지 않는다 — 새 높이와 같은 커밋에 실려야 한다(JSX 의 감싸개 머리말).
              useNativeDriver: false,
            });
            stepAnimRef.current = anim;
            anim.start(({finished}) => {
              if (stepAnimRef.current === anim) {
                stepAnimRef.current = null;
                if (finished) {
                  stepShift.setValue(0);
                  plan.active = false;
                  setStepSkirt(0);
                }
              }
            });
          } else {
            stepShift.setValue(0);
            plan.active = false;
            setStepSkirt(0);
          }
        }
      }
      if (next === measuredRef.current) return;
      measuredRef.current = next;
      setMeasured(next);
    },
    [reduceMotion],
  );

  return (
    <View style={styles.fill}>
      <Animated.View
        style={[StyleSheet.absoluteFill, {opacity: scrimOpacityValue}]}
        testID={`${scrimTestID}-fade`}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={scrimLabel}
          onPress={close}
          style={[StyleSheet.absoluteFill, styles.scrim]}
          testID={scrimTestID}
        />
      </Animated.View>
      {/*
        높이 단 전환의 출발 오프셋(`stepPlan.value`)은 시트가 아니라 이 감싸개에 둔다(#6151 H1). 네이티브로 구동되는 `travel`(열림 · 끌기 · 닫기)과
        같은 변환 배열에 든 값은 붙는 순간 네이티브 움직임 모듈로 올라가 새 높이를 실은 Fabric 커밋보다
        먼저 화면에 닿는다(옛 높이 + 새 오프셋 = 커질 때 아래로 떨어짐 · 줄 때 위로 튐, 무거운 고르개를 처음 열 때는 70~132ms). 이 감싸개에는
        네이티브 값이 하나도 없으므로 출발 오프셋은 보통 prop 으로 새 높이와 **같은 커밋**에 실려 한 프레임에 함께 그려진다. 그래서 단 움직임은
        JS 구동이다(`useNativeDriver: false` — Fabric 에서 프레임마다 `setNativeProps`, 역시 같은 커밋 길). 스크림의 형제는 이 감싸개라
        `accessibilityViewIsModal` 을 여기에도 둔다(스크림이 낭독에서 빠지는 것은 그대로).
      */}
      <Animated.View
        accessibilityViewIsModal
        pointerEvents="box-none"
        style={[StyleSheet.absoluteFill, {transform: [{translateY: stepPlan.value}]}]}
        testID="page-sheet-step">
        {/*
          `travel`(네이티브)은 크기가 바뀌지 않는 이 감싸개(화면 전체)에 둔다 — 시트(`page-sheet`) 자신에는 변환을 두지 않는다(#6151 H1 r3).
          iOS Fabric 의 뷰는 **크기가 바뀌면** 변환을 저장된 props 에서 다시 푼다(`RCTViewComponentView` `updateLayoutMetrics`). 그 props 는 커밋이
          준 그림자 값이라, 네이티브 움직임이 도는 동안의 `travel` 은 JS 가 마지막으로 넣은 값(끌기를 놓은 자리)이다. 끌어내려 놓아 단이 바뀌는 길에서
          놓기 스프링(네이티브)이 시트를 올리기 시작한 뒤 새 높이 커밋이 닿으면, 그 한 프레임 시트가 놓은 자리로 되돌아갔다(r3 실측 666 → 690 → 641,
          8/8). 이 감싸개의 크기는 늘 화면이라 다시 풀 일이 없고, 시트의 높이가 바뀌어도 `travel` 이 든 변환은 건드려지지 않는다.
        */}
        <Animated.View
          pointerEvents="box-none"
          style={[StyleSheet.absoluteFill, {transform: [{translateY: travel}]}]}
          testID="page-sheet-travel">
          <View
            accessibilityViewIsModal
            accessibilityLabel={accessibilityLabel}
            onAccessibilityEscape={close}
            onLayout={onSheetLayout}
            style={[styles.sheet, frame]}
            testID="page-sheet">
            <View {...headerPan.panHandlers} style={styles.handleZone} testID="page-sheet-handle">
              <View style={styles.grab} />
            </View>
            <SheetControlContext.Provider value={control}>
              <SheetScrollContext.Provider value={scrollPort}>
                <View
                  {...bodyPan.panHandlers}
                  style={sheetHeight === 'fit' ? styles.bodyFit : styles.body}
                  testID="page-sheet-body">
                  {children}
                </View>
              </SheetScrollContext.Provider>
            </SheetControlContext.Provider>
            {stepSkirtNow > 0 ? (
              // 높이 단이 줄어드는 동안(`stepShift < 0`) 시트가 위로 올라가 생기는 바닥 아래 틈을 메운다(#6151).
              <View
                pointerEvents="none"
                style={[styles.stepSkirt, {bottom: -stepSkirtNow, height: stepSkirtNow}]}
                testID="page-sheet-step-skirt"
              />
            ) : null}
            {lifted > 0 ? (
              // 키보드 윗변은 모서리가 둥글다 — 시트 바닥(= 키보드 윗면) 바깥 좌우로 스크림이 쐐기 모양으로 비친다.
              // 시트 바탕을 키보드 뒤로 더 깔아 가린다(시트와 같이 미끄러져 나가도록 시트의 자식이다).
              <View pointerEvents="none" style={styles.keyboardCorner} testID="page-sheet-keyboard-corner" />
            ) : (
              // 위로 고무줄이 늘어나면 시트 바닥이 떠서 그 밑으로 스크림이 비친다. 늘어나는 상한만큼 시트 바탕을 밑에 깐다.
              // 평소에는 화면 밖이라 보이지 않는다.
              <View pointerEvents="none" style={styles.rubberSkirt} testID="page-sheet-skirt" />
            )}
          </View>
        </Animated.View>
      </Animated.View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    fill: {flex: 1},
    scrim: {backgroundColor: color.scrim},
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      borderTopLeftRadius: SHEET_RADIUS,
      borderTopRightRadius: SHEET_RADIUS,
      backgroundColor: color.sheet,
      // 시안 `.a-sheet{box-shadow:0 -10px 40px rgba(0,0,0,.18)}`.
      boxShadow: '0 -10px 40px rgba(0,0,0,.18)',
    },
    // 손잡이를 잡을 띠. 시안의 손잡이는 5pt 막대이고(여백 10 위·8 아래), 손가락이
    // 잡는 것은 그 막대가 아니라 이 띠다.
    handleZone: {
      paddingTop: 10,
      paddingBottom: 8,
      alignItems: 'center',
    },
    // 시안 `.a-grab{width:38px;height:5px;border-radius:3px;
    // background:color-mix(in srgb,var(--ink) 22%,transparent)}`.
    grab: {
      width: GRAB.width,
      height: GRAB.height,
      // 시안 3 은 높이 5 의 절반을 넘어 브라우저가 2.5 로 자른다 — 둥근 끝의 산수다.
      borderRadius: GRAB.height / 2,
      backgroundColor: `${color.text}38`,
    },
    // 가로 여백은 자식이 진다. 시안 `.a-sheet{padding:10px 16px 0}`의 16 은 자식의
    // `SAFE_GUTTER`(16)가 이미 들고 있고, 여기서 한 번 더 주면 묶음 카드가 32 로
    // 들어간다(design-review M1).
    body: {flex: 1},
    // 내용 맞춤 단은 높이가 정해져 있지 않다 — `flex: 1` 은 바탕 0 이라 내용이 0 으로 접힌다.
    // 줄어들 수만 있으면(스크롤뷰가 최대 높이 안으로 들어온다) 된다.
    bodyFit: {flexShrink: 1},
    // 시트 바닥 아래(키보드 뒤)로 나가 있다 — 키보드가 덮으므로 모서리 쐐기 말고는 보이지 않는다.
    keyboardCorner: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: -SHEET.keyboardCorner,
      height: SHEET.keyboardCorner,
      backgroundColor: color.sheet,
    },
    // 시트 바닥 아래 화면 밖에 깔린 바탕 — 위로 늘어나는 고무줄(`SHEET_RUBBER_MAX`)의 틈을 메운다.
    rubberSkirt: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: -SHEET_RUBBER_MAX,
      height: SHEET_RUBBER_MAX,
      backgroundColor: color.sheet,
    },
    // 높이 단이 줄어드는 동안 바닥 아래 틈을 메우는 바탕(#6151). 높이와 bottom 은 전환 크기에 맞춰 인라인으로 준다.
    stepSkirt: {
      position: 'absolute',
      left: 0,
      right: 0,
      backgroundColor: color.sheet,
    },
    // 교차 전환에서 나가는 본문 층(#6151) — 줄어드는 단 밖으로 넘치지 않게 자른다.
    crossfadeOut: {
      overflow: 'hidden',
    },
  });
