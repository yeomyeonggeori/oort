import React, {forwardRef, isValidElement, useLayoutEffect, useReducer, useRef, useSyncExternalStore} from 'react';
import {ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewProps} from 'react-native';
import type {TimelineGeometry} from './Timeline';

// =============================================================================
// ## 중립 앵커 — 먼 「최신으로」 동안 `maintainVisibleContentPosition` 을 **떼지 않고** 무력화한다 (#4689)
//
// 증상: 멀리 올라간 채 「최신 메시지로 이동」을 누르면 첫 홉은 +1~2ms 에 진짜 끝에 닿는데(보임 40ms),
// +65~125ms 에 `release` 가 prop 을 다시 붙이는 순간 목록이 **방금 간 만큼 되밀린다**(16 Pro·Debug·300행
// 방: 중간 −14,854pt · 맨 위 근처 −2,631pt). 옛 내용이 번쩍이고, `holdLanding` 틱이 다시 끌어내려
// 안정까지 200~415ms 가 걸린다.
//
// 원인 — `RCTScrollViewComponentView.mm`(RN 0.86) 의 `_prepareForMaintainVisibleScrollPosition` /
// `_adjustForMaintainVisibleContentPosition`:
//
//   1. 앵커는 **prop 이 붙어 있을 때만** 기록한다(트랜잭션마다 `contentView.subviews[minIdx…]` 중
//      `frame.y + h > contentOffset.y` 인 첫 뷰).
//   2. 보정은 `앵커.frame.y − 기록한 frame.y` 를 `contentOffset.y` 에 **clamp 없이** 더한다.
//   3. 먼 이동 동안 prop 을 떼면 앵커가 갱신되지 않는다. 그동안 앵커였던 셀은 창이 끝으로 내려가며
//      언마운트·재활용돼 frame.y 가 0 이 된다 → 다시 붙는 커밋에서 보정 = 0 − (기록한 y) = −y.
//
// 그래서 prop 을 떼는 한 이 되밀림은 네이티브에서만 막을 수 있다. 여기서는 **prop 을 떼지 않고**, 대신 앵커가
// 언제나 같은 자리에 있는 뷰가 되게 한다 — 보정의 분자 `새 y − 옛 y` 가 0 이면 아무것도 움직이지 않는다.
//
// 보초(sentinel)는 네이티브 스캔이 시작하는 자리(쉬는 동안은 **헤더 바로 뒤** = 서브뷰 1번, 아래 「옛 쪽이 앞에 붙을 때」만 더 아래)에
// 끼운 항상 마운트된 빈 View 하나다. 스캔의 첫 후보라서, 창에 걸리기만 하면 앵커로 뽑힌다.
//
//   - 중립(`neutral`): `top:-ANCHOR_TOP, bottom:0` → 내용 전체 높이. `y + h = 컨테이너 높이 > offset` 이라
//     언제나 「보이는 첫 뷰」다. y 는 −ANCHOR_TOP 으로 **한 번도 안 변한다** → 보정 0 = 네이티브 MVCP 무력.
//   - 평상(`rest`): `top:-ANCHOR_TOP, height:0` → `y + h = −ANCHOR_TOP` 이라 맨 위 오버스크롤(offset < 0)에서도
//     창에 걸리지 않는다. 앵커는 지금까지처럼 첫 보이는 셀이다.
//
// **y 를 바꾸지 않고 높이만 바꾸는 이유**: 앵커인 뷰의 y 가 한 트랜잭션에서 바뀌면 그 차이가 그대로 되밀림이 된다
// (평상 y=0 → 치움 y=−1000 은 −1000pt 보정). 둘 다 같은 y 에 두면 중립↔평상의 어느 방향도, prop 이 빠진
// 전송·진입의 커밋 사이에서도 보정이 생기지 않는다. 컨텐츠 크기는 스크롤뷰의 직계 자식(내용 컨테이너)의 frame 으로
// 정해지므로(`ScrollViewShadowNode::updateStateIfNeeded`) 컨테이너 안의 보초는 스크롤 범위를 바꾸지 않는다.
//
// 이 자리는 **iOS 네이티브 앵커 규칙**에 기댄다(이 앱은 iOS 전용이다). 전송·진입의 prop 토글(`chasingTail`)은
// 그대로다 — 이 보초는 `latest` 이면서 먼 이동에만 중립이 된다(`Timeline.convergeToEnd`).
//
// ## 옛 쪽이 앞에 붙을 때 — 네이티브가 어느 줄을 붙드는가 (#5641, 아이폰 17 시뮬레이터로 잰 값)
//
// 쉬는 동안의 앵커는 「보이는 첫 줄」의 **위 끝**이다. 옛 쪽이 붙을 때는 그것으로 모자란 까닭이 넷이다:
//
//   1. 맨 위 가까이에서는 보이는 첫 줄이 날짜 줄이다. 같은 날의 쪽이 붙으면 날짜 줄은 제자리라 보정이 0 이고, 글은 한 쪽(4,000 ~ 6,100pt) 아래로 밀린다.
//   2. 첫 글은 앞에 같은 사람의 글이 붙으면 이름 줄을 잃는다. 위 끝을 붙들면 말풍선이 그만큼(32pt) 올라간다.
//   3. 붙은 뒤 목록은 옛 줄을 열 줄씩 그리며 어림값을 진짜 높이로 바꾼다. 화면 맨 위에 걸린 것이 아직 안 그린 빈칸이면 그 차이(62 ~ 132pt)가 그대로 샌다.
//   4. 처음 보는 글의 링크 카드는 글보다 늦게 온다. 머리글 밑에 걸린 옛 글이 자라면 그 아래의 보던 글이 밀린다(76pt).
//
// 그래서 옛 쪽을 부르는 동안에는 **첫 글의 다음 줄**부터 찾고(= 첫 글의 아래 끝을 붙드는 것과 같다), 붙은 뒤에도 그 줄을 이어 붙든다. 사람이 반 화면 넘게 옮겨
// 가면 놓는다: 그때부터는 보는 줄이 달라졌고, 그 줄과 붙든 줄 사이가 자라면 거꾸로 화면이 밀린다.
//
// 놓는 것은 **따로 커밋한 뒤에** 목록에게 알린다. 멀리 뛰는 이동(글을 가리켜 열기)에서 둘이 한 커밋에 들면, 네이티브는 놓기 전의 규칙으로 뽑은 줄이 바로 그
// 커밋에서 내려가는 것을 보고 엉뚱한 자리로 민다(위 3번과 같은 모양, −9,900pt).
//
// 붙이는 동안 밀려 있던 스크롤 보고는 버린다. 붙기 전의 자리를 새 목록의 자리로 읽으면 부품이 맨 위의 창을 다시 그리고 다음 쪽을 또 부른다.
//
// 붙어도 화면을 못 채우는 방은 글이 아래에 붙어 있어 네이티브가 옮길 것이 없다. 그런데 부품은 앞이 늘면 「옮겼다」는 보고가 올 때까지 창도 다음 쪽도 셈하지
// 않는다. 그래서 그 방에서는 바로 놓고 지금 자리를 대신 알린다. 길어졌다가 다시 못 채우게 된 방에서도 놓는다: 붙든 채로는 새 글이 와도 0 으로 돌아가지 않아 그
// 글이 85pt 아래(입력창 뒤)에 섰다.
// =============================================================================

/** 보초가 있는 y(−). 맨 위 오버스크롤(offset 이 음수)에서도 `y + 0 > offset` 이 거짓이도록 충분히 멀리. */
const ANCHOR_TOP = 1000;

/** `VirtualizedList` 가 `ListHeaderComponent` 셀에 다는 키 — 보초는 그 바로 뒤에 낀다. */
const HEADER_CELL_KEY = '$header';

export const NEUTRAL_ANCHOR_TEST_ID = 'timeline-anchor';

type AnchorPhase = 'rest' | 'neutral';

interface NeutralAnchorStore {
  get(): AnchorPhase;
  set(next: AnchorPhase): void;
  subscribe(listener: () => void): () => void;
}

/**
 * 보초의 상태 하나. React state 가 아니라 작은 저장소인 이유: 보초만 다시 그려지게 하려는 것이다 — 상태로
 * 올리면 중립을 켜고 끌 때마다 `Timeline` 과 `FlatList` 전체가 다시 그려지고, 그 비용이 먼 이동 한가운데에 얹힌다.
 */
export function createNeutralAnchorStore(): NeutralAnchorStore {
  let phase: AnchorPhase = 'rest';
  const listeners = new Set<() => void>();
  return {
    get: () => phase,
    set(next) {
      if (next === phase) return;
      phase = next;
      listeners.forEach(listener => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// 색이 없는 배치 상수다. 모듈에서 즉시 만드는 스타일시트는 스킴을 못 따라가는 한 벌짜리 색이 새는 길이라 테마 규칙(`themeSwitch.test.tsx`)이
// 통째로 막는다 — 이 보초는 투명한 빈 뷰라 색이 없고, 배치 상수는 `Timeline.tsx` 의 `CONTENT_ALIGNMENT` 처럼 그냥 객체로 둔다.
const REST_STYLE = {position: 'absolute', top: -ANCHOR_TOP, left: 0, right: 0, height: 0} as const;
const NEUTRAL_STYLE = {position: 'absolute', top: -ANCHOR_TOP, left: 0, right: 0, bottom: 0} as const;

function NeutralAnchor({store}: {store: NeutralAnchorStore}): React.JSX.Element {
  const phase = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <View
      // 네이티브 뷰로 남는다 — 납작해지면 서브뷰 목록에 없어 앵커가 될 수 없다.
      collapsable={false}
      // 터치·접근성: 빈 투명 뷰일 뿐이다. 손도 VoiceOver 도 받지 않는다.
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      style={phase === 'neutral' ? NEUTRAL_STYLE : REST_STYLE}
      testID={NEUTRAL_ANCHOR_TEST_ID}
    />
  );
}

interface AnchoredScrollViewProps extends ScrollViewProps {
  anchorStore: NeutralAnchorStore;
  /** 네이티브의 보정만 뗀다(먼 전송 · 진입이 가는 동안). 목록 부품은 떼인 줄 모른다: `Timeline` 의 `KEEP_FROM_ROW` 주석이 까닭이다. */
  released: boolean;
  /** 옛 쪽을 부르는 중인가. 붙는 커밋에서 함께 꺼진다. */
  loadingOlder: boolean;
  /** 마지막으로 보고된 치수. */
  geometry: React.RefObject<TimelineGeometry>;
}

const keyOf = (cell: unknown): string | null => (isValidElement(cell) ? cell.key : null);
/** 글 줄의 키만 `m-<seq>` 다(코어의 `model.ts`). 날짜 줄 · 안 읽은 곳 · 이어 받은 곳 · 보내는 중인 글은 머리글자가 다르다. */
const isMessageCell = (cell: unknown): boolean => keyOf(cell)?.startsWith('m-') === true;

/** 붙은 뒤 이만큼 안에 **붙기 전의 내용 길이**를 싣고 온 스크롤 보고는 옛 보고다. 시한이 있는 까닭: 길어졌다가 다시 짧아진 방은 길이가 붙기 전(= 창)과 같아져 끝이 없다. */
const STALE_REPORT_MS = 500;
/** 붙은 뒤 창의 이만큼을 옮겨 가면 붙들던 줄을 놓는다. */
const LET_GO_SHARE = 0.5;

type ScrollReport = NativeSyntheticEvent<NativeScrollEvent>;

/** 내용의 지금 높이. 새 아키텍처에서는 커밋 바로 뒤에 그 자리에서 답한다. 답이 없으면(제스트) 잴 수 없는 곳이다. */
function heightOf(content: View | null): number | null {
  let height: number | null = null;
  content?.measure((_x, _y, _width, measured) => {
    height = measured;
  });
  return height;
}

/** 네이티브 스캔이 시작할 자리(`at`)를 정하고, 스크롤 보고를 거른다. 규칙과 까닭은 머리말 「옛 쪽이 앞에 붙을 때」다. */
function useHeldRow(
  cells: readonly React.ReactNode[],
  /** 화면을 못 채우는 방인가. */
  short: boolean,
  {loadingOlder, geometry, onScroll}: Pick<AnchoredScrollViewProps, 'loadingOlder' | 'geometry' | 'onScroll'>,
  content: React.RefObject<View>,
) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const held = useRef({
    /** 마지막 커밋의 첫 글 줄과, 스캔이 시작한 줄. */
    front: null as string | null,
    row: null as string | null,
    /** 옛 쪽이 붙은 뒤 `row` 를 이어 붙드는 중인가, 그 뒤로 옮겨 간 거리. */
    holding: false,
    moved: 0,
    short: false,
    /** 마지막 스크롤 보고의 자리와 내용 길이. */
    y: 0,
    length: 0,
    /** 마지막으로 붙은 시각과 그때까지의 내용 길이. */
    attachedAt: 0,
    lengthBefore: 0,
  });
  /** 놓은 것이 커밋되기를 기다리는 보고. */
  const waiting = useRef<ScrollReport | null>(null);
  const front = cells.findIndex(isMessageCell);
  const start = loadingOlder && front >= 0 ? front + 1 : keyOf(cells[0]) === HEADER_CELL_KEY ? 1 : 0;
  const frontKey = keyOf(cells[front]);
  const kept = held.current.row === null ? -1 : cells.findIndex(cell => keyOf(cell) === held.current.row);
  // 「앞에 더 없음」만 켜진 빈 쪽은 첫 글이 그대로라 붙은 것이 아니다.
  const attaches = frontKey !== held.current.front && kept > start;
  const shrank = short && !held.current.short;
  const at = attaches || (held.current.holding && !shrank) ? Math.max(start, kept) : start;

  useLayoutEffect(() => {
    const now = held.current;
    const {offsetY, contentHeight, viewportHeight} = geometry.current;
    const height = attaches ? heightOf(content.current) : null;
    const still = height !== null && Math.abs(height - contentHeight) < 1;
    if (attaches && !still) {
      now.moved = 0;
      now.attachedAt = Date.now();
      now.lengthBefore = contentHeight;
    }
    now.short = short;
    now.front = frontKey;
    now.holding = at > start && !still;
    if (!now.holding) now.row = keyOf(cells[start]);
    const event = waiting.current;
    waiting.current = null;
    if (event !== null) onScroll?.(event);
    if (still) {
      waiting.current = {
        nativeEvent: {contentOffset: {x: 0, y: offsetY}, contentSize: {width: 0, height: contentHeight}, layoutMeasurement: {width: 0, height: viewportHeight}, zoomScale: 1},
        timeStamp: Date.now(),
      } as ScrollReport;
      redraw();
    }
  });

  const report = (event: ScrollReport): void => {
    const now = held.current;
    const {contentOffset, contentSize, layoutMeasurement} = event.nativeEvent;
    if (Date.now() - now.attachedAt < STALE_REPORT_MS && Math.abs(contentSize.height - now.lengthBefore) < 1) return;
    // 내용 길이가 함께 바뀐 이동은 네이티브의 보정이다. 사람(또는 코드)이 옮긴 것만 센다.
    if (now.holding && Math.abs(contentSize.height - now.length) < 1) now.moved += contentOffset.y - now.y;
    now.y = contentOffset.y;
    now.length = contentSize.height;
    if (now.holding && Math.abs(now.moved) > layoutMeasurement.height * LET_GO_SHARE) {
      now.holding = false;
      // 값만 옮겨 담는다: React Native 는 처리기가 끝나면 이벤트 객체를 비워 다시 쓴다.
      waiting.current = {...event};
      redraw();
    } else onScroll?.(event);
  };
  return {at, holding: at > start, report};
}

/**
 * `FlatList` 의 `renderScrollComponent` 가 쓰는 스크롤뷰 — 받은 props·ref 를 `ScrollView` 에 넘기고, 자식(`VirtualizedList` 의 셀 배열) 가운데
 * 네이티브 스캔이 시작하는 자리에 보초 하나를 끼운다. 스캔의 시작 번호(`minIndexForVisible`)는 부품이 준 값이 아니라 그 자리다.
 */
export const AnchoredScrollView = forwardRef<ScrollView, AnchoredScrollViewProps>(
  ({anchorStore, released, loadingOlder, geometry, maintainVisibleContentPosition: keep, onScroll, children, ...scrollProps}, ref) => {
    const cells = Array.isArray(children) ? children : [children];
    const content = useRef<View>(null!);
    // `Timeline` 은 화면을 못 채우는 방에만 이 거리를 더한다(`SHORT_RESTS_AT_TOP`).
    const short = keep?.autoscrollToTopThreshold !== undefined;
    const {at, holding, report} = useHeldRow(cells, short, {loadingOlder, geometry, onScroll}, content);
    return (
      <ScrollView
        {...scrollProps}
        ref={ref}
        innerViewRef={content}
        // 붙드는 동안에는 짧은 대화의 「보정 뒤 0 으로」도 뺀다: 방금 붙은 옛 쪽의 맨 위로 데려간다.
        maintainVisibleContentPosition={released || !keep ? undefined : holding ? {minIndexForVisible: at} : {...keep, minIndexForVisible: at}}
        onScroll={report}
      >
        {[
          ...cells.slice(0, at),
          <NeutralAnchor key="$anchor" store={anchorStore} />,
          ...cells.slice(at),
        ]}
      </ScrollView>
    );
  },
);
AnchoredScrollView.displayName = 'AnchoredScrollView';
