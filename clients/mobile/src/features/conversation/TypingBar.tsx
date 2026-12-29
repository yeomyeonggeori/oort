import {
  typingLeadCells,
  type TypingLeadCell,
  type TypingLineParts,
} from '@momo/core/features/chat/typing';
import React, {useEffect, useRef, useState} from 'react';
import {
  Animated,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {GlassSurface, useGlassMaterial} from '../../design/glass';
import {
  EASE_OUT,
  TYPING_BAND_ENTER_MS,
  TYPING_BAND_ENTER_OFFSET,
} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {
  font,
  line as lineScale,
  radius,
  space,
  type Palette,
} from '../../design/tokens';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {RESPONDING_DOTS_WIDTH, RespondingDots} from '../agents/RespondingDots';
import {CONV} from './convDesign';

// =============================================================================
// 「작성 중」 — 사람이 지금 무언가 치고 있다 (ADR-0149 · #6149 시안 1 P1 · P2).
//
// ## 어휘 경계: 사람은 작성 중, 에이전트는 작업 중
//
// 이 대화 화면에는 이미 「작업 중」(`ConversationActivityRail`)이 있다. 에이전트의 열린
// 턴은 도크 맨 위에 따로 서고, 이 컴포넌트는 사람의 휘발 신호만 그린다. 문구는 전부
// 코어 `typingLineParts` 와 일곱 언어 사전(`chat.typing.*`)에서 온다 — 이 파일은
// 문장을 짓지 않고 조각(`lead` · `tail` · `label`)을 받는다.
//
// ## 자리와 이동 0: 도크에서 빼 목록 칸 아래 끝에 겹쳐 띄운다 (#6149)
//
// 앞 판은 도크 흐름에 빈 띠(`TYPING_RESERVE`)를 늘 예약했다. 스크롤을 올려 읽으면 말풍선이
// 그 빈 띠 위에서 잘리고, 빈 띠에 선 글자가 말풍선을 덮은 것처럼 보였다. 이제 그 12pt 는
// 목록 꼬리(`CONV.conversationTail`)로 돌아가고, 이 줄은 도크 밖 — 목록 칸(`Timeline`)의
// 아래 끝(`bottom: 0`)에 절대 배치로 겹쳐 뜬다.
//
//   - 아무도 치지 않으면 `null` 이다(빈 띠 높이 0). 목록은 알약 위 8pt 까지 그려진다.
//   - 흐름 밖(절대 배치)이라 줄이 서고 져도 입력창 · 보내기 단추 · 마지막 행의 이동은 0pt 다.
//   - 올려 읽는 중(`scrolledUp`): 목록 칸 왼쪽 아래(`left: 12`, 최대 폭 `칸 폭 − 24`)에 뜨는
//     작은 유리 알약(`GlassSurface`, 높이 24 · 글줄 16 + 위아래 4 · 큰 글자 상한 1.6, 좌우 안쪽 8,
//     모서리 10, 1px 유리 선 + 작은 그림자). 시스템 「투명도 줄이기」에서는 같은 모양의 불투명 면으로 바뀐다.
//   - 맨 아래(`!scrolledUp`): 띠 바탕 없이 같은 왼쪽 12 자리에 글자 한 줄(16 × min(배율, 1.6))만 선다 —
//     24pt 바탕을 깔면 마지막 말풍선 밑동을 덮기 때문이다(시안 1 P1 추천).
//   - 「아래로」 단추는 이 줄이 서 있는 동안만 유리 알약 위로 비켜 선다(`JumpLatestDock`, #8126). 폭 390 에서도 겹침 0 이다.
//
// ## 움직임: 불투명도 애니메이션 0건
//
// 유리 조상에 알파를 걸면 iOS 26 `GlassView` 가 효과를 건너뛴다(`glass.tsx`). 그래서
// 띠가 설 때는 `translateY` 의 짧은 이동만 쓰고(유리 알약 그림자가 잘리지 않도록 바깥 틀은
// 자르지 않는다), 불투명도는 건드리지 않는다. 「동작 줄이기」에서는 애니메이션 없이 바로 선다.
// =============================================================================

/** 올려 읽는 중 유리 알약의 위아래 안쪽 여백(글줄 16 + 위아래 4 = 24). */
export const TYPING_BAND_PAD_Y = space.xs;
/** 올려 읽는 중 유리 알약의 1px 유리 선 두께(리퀴드 글래스에서도 두께는 유지하고 색만 투명으로 둔다). */
const TYPING_PILL_BORDER = 1;

/**
 * 글줄 상자의 높이 (#5645). 줄 상자 하나(`line.meta` 16)에 글자 배율을 곱하고 바 단추 상한(1.6)에서 멈춘다 —
 * 줄의 글이 모두 같은 상한(`maxFontSizeMultiplier`)을 달아 글 상자도 정확히 이만큼이다. 레일 칸(`railSlotHeight`)과 같은 식.
 */
export function typingSlotHeight(fontScale: number): number {
  return lineScale.meta * Math.min(fontScale, BAR_CONTROL_MAX_SCALE);
}

/**
 * 대화 화면의 목록 꼬리 높이(`Timeline` 의 `tailGap`, #6149 · #8126).
 *
 * 모든 대화 · 모든 글자 크기에서 `CONV.conversationTail`(12pt) 이다. 컴포저 위 여백(`CONV.composerTopAir` 8pt)과
 * 합쳐 마지막 행 → 입력 알약 간격이 늘 20pt 다. 큰 글자에서 맨 아래 「작성 중」 줄이 자라는 몫(최대 8pt)은
 * `TypingBar` 가 입력칸 위 투명 여백(`CONV.composerTopAir`) 안으로 내려와 받아, 꼬리를 늘리지 않고도 마지막 행과 겹침 0 을 지킨다.
 */
export function conversationTailHeight(_fontScale?: number): number {
  return CONV.conversationTail;
}

/**
 * 맨 아래(`!scrolledUp`) 「작성 중」 글줄이 큰 글자에서 입력칸 위 투명 여백(`CONV.composerTopAir`)으로
 * 내려앉는 거리(0 이하, pt). 배율 1 이하에서는 0, 상한 1.6 에서 -8pt 라 20pt 간격을 유지하면서도
 * 마지막 행과 겹치지 않는다.
 */
export function typingBottomOffset(fontScale: number, scrolledUp: boolean): number {
  if (scrolledUp) return 0;
  return 0 - Math.min(
    CONV.composerTopAir,
    Math.max(0, typingSlotHeight(fontScale) - typingSlotHeight(1)),
  );
}

/**
 * 올려 읽는 중 유리 알약의 높이(#6149): 글줄(`typingSlotHeight`) + 위아래 패딩(`TYPING_BAND_PAD_Y` × 2).
 * 배율 1 에서 16 + 8 = 24, 가장 큰 글자(배율 상한 1.6)에서 25.6 + 8 = 33.6 이다.
 */
export function typingBandHeight(fontScale: number): number {
  return typingSlotHeight(fontScale) + 2 * TYPING_BAND_PAD_Y;
}

/**
 * 목록 칸 폭에서 「작성 중」 띠·알약이 가질 수 있는 최대 폭(#6149): 좌우 `space.md`(12)씩 비운 `칸 폭 − 24`.
 */
export function typingMaxWidth(columnWidth: number): number {
  return Math.max(0, columnWidth - 2 * space.md);
}

// =============================================================================
// 두 이름이 넘칠 때 — 짧은 이름은 온전히 남는다 (#5645, #5582 검수 M1)
//
// Yoga 에는 grid 가 없고 flex 줄임은 늘 글 폭 비례라 짧은 이름도 함께 줄어든다. 그래서 두 이름일 때만
// 숨은 거울로 조각마다 제 폭을 재고, 줄 폭에서 고정 조각을 뺀 몫을 웹 `typing-names` 와 같은 규칙
// (`shareTypingNameWidths`)으로 나눠 이름 칸에 명시 폭을 준다. 한 이름(1명 · 3명 이상)은 줄어드는 칸이
// 하나라 재지 않는다.
// =============================================================================

/**
 * 두 이름이 넘칠 때 이름마다 받을 폭. 남는 폭(`room`)을 이름 수로 똑같이 나누되 자기 글 폭(`naturals`)에서 멈추고, 멈춘
 * 이름이 남긴 몫은 나머지 이름이 다시 나눈다(웹 `minmax(0, max-content)` 칸과 같은 규칙). 다 들어가면 null(줄일 칸 없음).
 */
export function shareTypingNameWidths(
  naturals: readonly number[],
  room: number,
): number[] | null {
  const total = naturals.reduce((sum, width) => sum + width, 0);
  if (total <= room) return null;
  const widths = naturals.map(() => 0);
  let left = Math.max(0, room);
  let count = naturals.length;
  const ascending = naturals
    .map((width, index) => ({width, index}))
    .sort((a, b) => a.width - b.width);
  for (const {width, index} of ascending) {
    const take = Math.min(width, left / count);
    widths[index] = take;
    left -= take;
    count -= 1;
  }
  return widths;
}

/**
 * 이름 칸들이 나눠 가질 폭: 띠 최대 폭(`칸 폭 − 24`)에서 올려 읽는 중 알약의 안쪽 좌우 여백(`space.sm` × 2)과
 * 1px 유리 선 양쪽(2), 점 뒤 틈(`space.xs`), 점(`RESPONDING_DOTS_WIDTH`), 꼬리(앞 빈칸 포함),
 * 이름 아닌 칸(쉼표 뒤 빈칸 · 영어 ` and `)을 뺀 것. 아래 `frame` · `glassPill` · `rowPill` · `dotsWrap` 스타일과 같은 수에서 나온다.
 */
export function typingNameRoom(
  lineWidth: number,
  tailWidth: number,
  textCellWidths: readonly number[],
  scrolledUp = false,
): number {
  const fixed = textCellWidths.reduce((sum, width) => sum + width, 0);
  const pillChrome = scrolledUp ? 2 * (space.sm + TYPING_PILL_BORDER) : 0;
  return (
    typingMaxWidth(lineWidth) -
    pillChrome -
    space.xs -
    RESPONDING_DOTS_WIDTH -
    tailWidth -
    fixed
  );
}

/** 거울이 재는 조각의 옷: 이름 칸 · 이름 아닌 칸 · 꼬리. 옷이 다르면 같은 글이어도 폭이 다르다. */
const NAME_PIECE = 0;
const TEXT_PIECE = 1;
const TAIL_PIECE = 2;

/** 거울의 시험 표지 꼬리(`<testID>` 뒤에 붙는다): 거울 · 꼬리 조각. */
const MEASURE_SUFFIX = '-measure';
const MEASURE_TAIL_SUFFIX = '-tail';

/** 거울이 잰 폭을 기억하는 열쇠. 같은 글 · 같은 옷이면 폭이 같다. */
function pieceKey(kind: number, text: string): string {
  return `${kind}:${text}`;
}

/** 칸의 글(이름 + 거기 붙은 쉼표 · 조사 같은 것). */
function cellText(cell: TypingLeadCell): string {
  return cell.pieces.map(piece => piece.text).join('');
}

/** 칸 안의 조각들 — 이름만 굵은 사람 잉크다(M-4). 보이는 칸과 거울이 **같은 것**을 그려야 잰 폭이 맞는다. */
function cellPieces(
  cell: TypingLeadCell,
  nameStyle: StyleProp<TextStyle>,
): React.JSX.Element[] {
  return cell.pieces.map((piece, at) => (
    <Text key={at} style={piece.name ? nameStyle : undefined}>
      {piece.text}
    </Text>
  ));
}

/**
 * 칸마다 줄 명시 폭(이름 칸만, 이름 아닌 칸은 undefined). 아직 못 잰 조각이 있거나 줄 폭을 모르거나 다 들어가면 null —
 * 그때는 앞 판 배치 그대로다.
 */
function measuredNameWidths(
  cells: readonly TypingLeadCell[],
  keys: readonly string[],
  tailText: string,
  tailKey: string,
  natural: Readonly<Record<string, number>>,
  lineWidth: number,
  scrolledUp: boolean,
): (number | undefined)[] | null {
  const tailWidth = tailText === '' ? 0 : natural[tailKey];
  if (lineWidth <= 0 || tailWidth === undefined) return null;
  const widths = keys.map(key => natural[key]);
  if (widths.some(width => width === undefined)) return null;
  const nameIndexes = cells.flatMap((cell, index) => (cell.name ? [index] : []));
  const textWidths = cells.flatMap((cell, index) =>
    cell.name ? [] : [widths[index] ?? 0],
  );
  const shares = shareTypingNameWidths(
    nameIndexes.map(index => widths[index] ?? 0),
    typingNameRoom(lineWidth, tailWidth, textWidths, scrolledUp),
  );
  if (shares === null) return null;
  const out: (number | undefined)[] = cells.map(() => undefined);
  nameIndexes.forEach((cellIndex, at) => {
    out[cellIndex] = shares[at];
  });
  return out;
}

/** 올려 읽는 중 작은 유리 알약 그릇. `scrolledUp` 일 때만 마운트되어 맨 아래에서는 투명도 조회·리렌더를 일으키지 않는다. */
function TypingGlassPill({
  testID,
  children,
}: {
  testID: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const glassMaterial = useGlassMaterial();
  return (
    <GlassSurface
      radius={radius.badge}
      style={[
        styles.glassPill,
        glassMaterial === 'liquid' && styles.glassPillLiquid,
      ]}
      testID={testID}>
      {children}
    </GlassSurface>
  );
}

/** 아직 잰 조각이 없을 때 쓰는 빈 사전. */
const EMPTY_NATURAL: Readonly<Record<string, number>> = {};

interface NaturalWidthCache {
  scale: number;
  widths: Readonly<Record<string, number>>;
}

/**
 * 목록 칸 아래 끝에 겹쳐 뜨는 「작성 중」 한 줄.
 *
 * 코어 `typingLineParts` 가 사전 문장을 나눈 조각(`lead` · `tail` · `label`)을 받는다.
 * 아무도 치지 않으면 `null` 을 돌려줘 빈 띠 높이가 0 이다.
 * 올려 읽는 중(`scrolledUp`)에는 유리 띠가 뒤를 받치고, 맨 아래에서는 바탕 없이 글자만 선다.
 */
export function TypingBar({
  parts,
  scrolledUp = false,
  testID = 'composer-typing',
}: {
  /** 코어 `typingLineParts` 가 만든 조각과 낭독 문장. 아무도 치지 않으면 `null`. */
  parts: TypingLineParts | null;
  /** 목록을 올려 읽는 중인가(`!atBottom`). 참이면 유리 띠(높이 24), 거짓이면 바탕 없이 글자만 선다. */
  scrolledUp?: boolean;
  testID?: string;
}): React.JSX.Element | null {
  const reduceMotion = useReduceMotion();
  const {fontScale} = useWindowDimensions();
  const effectiveScale = Math.min(fontScale, BAR_CONTROL_MAX_SCALE);
  // 줄 폭과 거울이 잰 조각 폭(#5645 · #6560). 줄이 진(`parts === null`) 동안에도 간직해
  // 같은 사람들이 다시 설 때 첫 프레임부터 같은 이름 칸 폭으로 선다(한두 프레임 튐 0).
  // 글자 배율 상한 안의 배율이 바뀌면 예전 배율의 폭은 쓰지 않는다.
  const [lineWidth, setLineWidth] = useState(0);
  const [naturalCache, setNaturalCache] = useState<NaturalWidthCache>({
    scale: effectiveScale,
    widths: EMPTY_NATURAL,
  });
  const natural =
    naturalCache.scale === effectiveScale ? naturalCache.widths : EMPTY_NATURAL;
  if (parts === null) return null;
  return (
    <TypingBarContent
      parts={parts}
      scrolledUp={scrolledUp}
      reduceMotion={reduceMotion}
      fontScale={fontScale}
      effectiveScale={effectiveScale}
      lineWidth={lineWidth}
      onLineWidth={setLineWidth}
      natural={natural}
      onNaturalCache={setNaturalCache}
      testID={testID}
    />
  );
}

/**
 * 실제 그려지는 「작성 중」 줄 본문(#6506).
 *
 * 아무도 치지 않으면 언마운트되고 다시 설 때 새로 마운트되므로, 처음 설 때와 다시 설 때 모두
 * 첫 그림부터 시작 자리(`translateY = TYPING_BAND_ENTER_OFFSET`, 동작 줄이기에서는 `0`)로 선다 —
 * `useEffect` 안에서 0 → 시작 자리 → 0 으로 한 프레임 튀지 않는다.
 */
function TypingBarContent({
  parts,
  scrolledUp,
  reduceMotion,
  fontScale,
  effectiveScale,
  lineWidth,
  onLineWidth,
  natural,
  onNaturalCache,
  testID,
}: {
  parts: TypingLineParts;
  scrolledUp: boolean;
  reduceMotion: boolean;
  fontScale: number;
  effectiveScale: number;
  lineWidth: number;
  onLineWidth: React.Dispatch<React.SetStateAction<number>>;
  natural: Readonly<Record<string, number>>;
  onNaturalCache: React.Dispatch<React.SetStateAction<NaturalWidthCache>>;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const translateY = useRef(
    new Animated.Value(reduceMotion ? 0 : TYPING_BAND_ENTER_OFFSET),
  ).current;
  const enteredRef = useRef(false);

  useEffect(() => {
    if (reduceMotion) {
      enteredRef.current = true;
      translateY.stopAnimation();
      translateY.setValue(0);
      return;
    }
    if (enteredRef.current) return;
    enteredRef.current = true;
    const anim = Animated.timing(translateY, {
      toValue: 0,
      duration: TYPING_BAND_ENTER_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [reduceMotion, translateY]);

  const cells = typingLeadCells(parts.lead);
  const tailText = parts.tail;
  const keys = cells.map(cell =>
    pieceKey(cell.name ? NAME_PIECE : TEXT_PIECE, cellText(cell)),
  );
  const tailKey = pieceKey(TAIL_PIECE, tailText);
  const measureTestID = `${testID}${MEASURE_SUFFIX}`;
  // 재는 것은 두 이름일 때뿐이다(한 이름은 줄어드는 칸이 하나라 앞 판 그대로가 같은 답이다).
  const measuring = cells.filter(cell => cell.name).length >= 2;
  const widths = measuring
    ? measuredNameWidths(cells, keys, tailText, tailKey, natural, lineWidth, scrolledUp)
    : null;
  const onLine = (event: LayoutChangeEvent): void => {
    const next = event.nativeEvent.layout.width;
    onLineWidth(previous => (previous === next ? previous : next));
  };
  // 잰 폭을 기억한다. 지금 줄에 있는 조각만 남겨 기억이 쌓이지 않는다(이름이 바뀌면 바뀐 조각만 다시 잰다).
  const remember = (key: string, width: number): void =>
    onNaturalCache(previous => {
      const prevWidths =
        previous.scale === effectiveScale ? previous.widths : EMPTY_NATURAL;
      if (previous.scale === effectiveScale && prevWidths[key] === width) {
        return previous;
      }
      const next: Record<string, number> = {[key]: width};
      for (const kept of [...keys, tailKey]) {
        if (kept !== key && prevWidths[kept] !== undefined) {
          next[kept] = prevWidths[kept];
        }
      }
      return {scale: effectiveScale, widths: next};
    });
  const nameCellTestID = `${testID}-name`;
  const height = scrolledUp
    ? typingBandHeight(fontScale)
    : typingSlotHeight(fontScale);

  const rowContent = (
    <View style={[styles.row, scrolledUp && styles.rowPill]} testID={`${testID}-row`}>
      {/* 사람의 줄이라 점은 글자와 같은 흐린 잉크다(#5645). 어순과 무관하게 문장 앞에 둔다. */}
      <View style={styles.dotsWrap}>
        <RespondingDots human />
      </View>
      <View style={styles.lead}>
        {cells.map((cell, index) => {
          const width = widths?.[index];
          return (
            <Text
              key={index}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
              numberOfLines={1}
              style={[
                cell.name ? styles.nameCell : styles.textCell,
                width !== undefined && {width},
              ]}
              testID={cell.name ? nameCellTestID : undefined}>
              {cellPieces(cell, styles.name)}
            </Text>
          );
        })}
      </View>
      {tailText !== '' ? (
        <Text
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={styles.tail}
          testID={`${testID}-tail`}>
          {tailText}
        </Text>
      ) : null}
    </View>
  );

  const bottom = typingBottomOffset(fontScale, scrolledUp);

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={parts.label}
      // 누르는 것이 없는 띠다. 아래 목록의 스크롤 · 탭을 가로채지 않게 한다.
      pointerEvents="none"
      style={[styles.frame, {height, bottom}]}
      onLayout={onLine}
      testID={testID}>
      <Animated.View
        style={[styles.motion, {transform: [{translateY}]}]}
        testID={`${testID}-motion`}>
        {scrolledUp ? (
          <TypingGlassPill testID={`${testID}-glass`}>{rowContent}</TypingGlassPill>
        ) : (
          rowContent
        )}
      </Animated.View>
      {measuring ? (
        // 거울: 같은 글 · 같은 옷 · 같은 상한으로 그린 숨은 조각들. 흐름 밖(절대 배치)이라 줄을 밀지 않고,
        // 보이지도 읽히지도 눌리지도 않는다. 알약 폭에 눌리지 않도록 바깥 틀(`frame`) 직속에서 제 폭을 잰다.
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, styles.mirror]}
          testID={measureTestID}>
          {cells.map((cell, index) => (
            <Text
              key={`${index}:${keys[index]}`}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
              numberOfLines={1}
              onLayout={event =>
                remember(keys[index], event.nativeEvent.layout.width)
              }
              style={[
                cell.name ? styles.nameCell : styles.textCell,
                styles.mirrorPiece,
              ]}
              testID={`${measureTestID}-${index}`}>
              {cellPieces(cell, styles.name)}
            </Text>
          ))}
          {tailText !== '' ? (
            <Text
              key={tailKey}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
              numberOfLines={1}
              onLayout={event =>
                remember(tailKey, event.nativeEvent.layout.width)
              }
              style={[styles.tail, styles.mirrorPiece]}
              testID={`${measureTestID}${MEASURE_TAIL_SUFFIX}`}>
              {tailText}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    /**
     * 목록 칸 아래 끝에 겹쳐 뜨는 바깥 틀. 좌우 `space.md`(12)를 비워 알약 · 맨 아래 글자 모두
     * 왼쪽 12 자리에 서고, 가장 넓어도 `칸 폭 − 24`를 넘지 않는다. 그림자가 잘리지 않게 `overflow`는 열려 있다.
     */
    frame: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingHorizontal: space.md,
      alignItems: 'flex-start',
    },
    motion: {
      flex: 1,
      maxWidth: '100%',
    },
    /** 올려 읽는 중 작은 유리 알약: 모서리 10 + 1px 유리 선 + 작은 그림자(리퀴드 글래스에서는 이중선 방지로 선만 투명). */
    glassPill: {
      flex: 1,
      maxWidth: '100%',
      borderRadius: radius.badge,
      borderWidth: TYPING_PILL_BORDER,
      borderColor: color.glassLine,
      boxShadow: color.elevationRest,
    },
    glassPillLiquid: {
      borderColor: 'transparent',
    },
    /**
     * meta 크기, 가장 흐린 글자. 이 줄은 대화에 대한 서술이지 대화가 아니다.
     * 맨 아래에서는 바깥 틀 왼쪽 12에 바탕 없이 글자만 서고, 올려 읽는 중에는 유리 알약 안에서 좌우 8을 더한다.
     * 알약 높이는 `typingBandHeight`(16 + 4×2)이고 1px 테두리가 안에 들므로 세로 중앙 정렬로 위아래 4를 지킨다.
     */
    row: {
      flex: 1,
      maxWidth: '100%',
      flexDirection: 'row',
      alignItems: 'center',
    },
    rowPill: {
      paddingHorizontal: space.sm,
    },
    dotsWrap: {
      marginRight: space.xs,
    },
    // 앞부분: 이름 칸들이 한 줄로 선다. 줄어드는 것은 이 묶음이고, 그 안에서 이름 칸마다 줄어든다(`typingLeadCells`).
    lead: {flexDirection: 'row', flexShrink: 1, minWidth: 0},
    // 이름 칸: 넘치면 자기 안에서 말줄임된다. 두 이름이 넘치면 셈한 명시 폭을 더 받는다(#5645).
    nameCell: {
      flexShrink: 1,
      fontSize: font.meta,
      lineHeight: lineScale.meta,
      color: color.textMuted,
    },
    // 이름 아닌 칸(쉼표 뒤 빈칸 · 영어 ` and `): 줄지 않는다.
    textCell: {
      flexShrink: 0,
      fontSize: font.meta,
      lineHeight: lineScale.meta,
      color: color.textMuted,
    },
    // 서술어 꼬리(「 작성 중」 · 「 외 2명 작성 중」 등): 줄지 않고 숫자는 자릿폭을 고정한다(N-2).
    tail: {
      flexShrink: 0,
      fontSize: font.meta,
      lineHeight: lineScale.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    // 이름만 한 급 밝다 (M-4).
    name: {color: color.text, fontWeight: '700'},
    // 재는 거울(#5645): 흐름 밖에 서고 보이지 않는다. 조각마다 제 글 폭으로 서도록 세로로 쌓고 왼쪽에 붙인다.
    mirror: {opacity: 0, alignItems: 'flex-start'},
    // 거울 조각은 줄지 않는다 — 칸 높이에 묶인 그릇에서 이름 조각이 세로로 0 으로 눌리지 않게 한다.
    mirrorPiece: {flexShrink: 0},
  });
