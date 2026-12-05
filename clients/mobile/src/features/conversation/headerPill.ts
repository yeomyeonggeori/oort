import {BAR_CONTROL_MAX_SCALE, STACK_PILL_SCALE} from '../../design/atoms';
import {CONV_ICON_SIZE} from '../../design/icons';
import {estimateTextWidth, textEm} from '../../design/textEstimate';
import {font} from '../../design/tokens';
import {CONV} from './convDesign';

// =============================================================================
// 대화 머리 가운데 알약 — 무엇이 어디에 얼마나 서는가 (#4319, owner 10-27 「Buzz 처럼 가운데 이름 + 상태」).
//
// 머리는 **한 줄**이다(#4016, owner 「두 줄로 표시하니까 좀 구리네」) — 이름과 보조 글(DM 의 상태 낱말·채널의 멤버 수)이 알약 안에 나란히
// 서고, 줄이 모자라면 **이름이 이긴다**: 이름은 말줄임으로라도 읽혀야 하는 것이고 보조 글은 없어도 정보 페이지가 다 말한다. 그래서 보조 글은
// 줄어들지 않고 **통째로 숨는다**(잘린 보조 글은 거짓말이다 — 「응…」).
//
// Jest 에는 레이아웃 엔진이 없어 「이름이 몇 글자 남는가」를 잴 수 없다. 규칙을 **순수 함수**로 빼서(글자 폭은 `design/textEstimate.ts` 의 넉넉한
// 어림) 값으로 시험한다. 실제 폭이 어림보다 좁으면 이름이 `flexShrink` 로 줄어 말줄임이 되고(보조 글은 `flexShrink: 0`), 그것이 마지막 안전망이다.
// =============================================================================

/** 이름이 먼저 보장받는 폭 — 한글 몇 글자(제목 글꼴 기준). 이름이 이보다 짧으면 이름 전체가 바닥이다. */
const PILL_NAME_FLOOR_CHARS = 5;

/** DM 상태 낱말로 눈에 보일 수 있는 최대 폭(em). 넘으면(「깨웠지만 아직 안 가져감」) 눈에서는 빠지고 낭독·정보 페이지가 전문을 말한다. */
const PILL_STATUS_WORD_MAX_EM = 8;

/**
 * 머리 오른쪽의 단추 묶음 가로 (#6423, 시안 19 U9). 칸이 하나면 원(`circle` 42), 둘 이상이면 칸 44 를 이은 알약이다(칸 사이 간격 없음 —
 * 정할 것 22 「가름선 없음」: 아이콘 사이 빈자리가 칸을 나눈다). 칸이 없으면 0.
 */
export function actionGroupWidth(cells: number): number {
  if (cells <= 0) return 0;
  if (cells === 1) return CONV.circle;
  return cells * CONV.groupCell;
}

/** 칩 글자(인원 수 · 연결 중 「…」)의 폭 배율 — 머리 글자의 상한(`BAR_CONTROL_MAX_SCALE`)에서 멈춘다. 칩은 한 줄이라 더 자라지 않는다. */
function chipTextScale(fontScale: number): number {
  return Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
}

/**
 * 허들 칩의 가로(pt) — **정해서 칩에 박는다**(내용으로 늘어나게 두지 않는다). 이 값이 오른쪽 칸의 폭 → 이름 알약의 자리 규칙(`headerLayout`)과
 * 나오는 움직임의 시작 기하(묶음 안 칸 44 에서 이 폭까지 늘어난다)를 한꺼번에 먹이므로 한 곳에서만 센다. 안쪽: 좌우 여백 + 헤드폰 20 + 수(두 자리까지
 * 자란다) + 마이크 꺼짐 표지(켜져 있을 때만).
 */
export function huddleChipWidth({
  text,
  micOff,
  fontScale,
}: {
  /** 칩 안에 서는 글 — 인원 수(「4」 · 「12」) 또는 연결 중의 「…」. */
  text: string;
  micOff: boolean;
  fontScale: number;
}): number {
  const iconPt = CONV_ICON_SIZE.headphones;
  const textWidth = estimateTextWidth(text, font.meta, chipTextScale(fontScale));
  const mic = micOff ? CONV.chipInnerGap + CONV.chipMicOff : 0;
  return Math.ceil(2 * CONV.chipPadX + iconPt + CONV.chipInnerGap + textWidth + mic);
}

/**
 * 오른쪽 칸의 폭 = 묶음 + (칩이 서면) 간격 8 + 칩. 아무것도 없어도 원 하나 폭을 지킨다(뒤로 칸이 같은 폭을 비워 알약이 한쪽으로 쏠리지 않게 —
 * 이름 알약의 자리 규칙은 아래 `headerLayout`).
 */
export function headerEndWidth({cells, chipWidth = null}: {cells: number; chipWidth?: number | null}): number {
  const group = actionGroupWidth(cells);
  const chip = chipWidth === null ? 0 : chipWidth + (group > 0 ? CONV.chipGap : 0);
  return Math.max(CONV.circle, group + chip);
}

/** 알약이 쓸 수 있는 가로(pt) — 창 폭에서 머리의 좌우 여백·양쪽 칸·칸 사이 간격을 뺀 것. 양쪽 칸이 같지 않을 수 있다(`headerLayout`). */
export function pillContainerWidth(windowWidth: number, startWidth: number, endWidth: number = startWidth): number {
  return windowWidth - 2 * CONV.headPadX - startWidth - endWidth - 2 * CONV.headGap;
}

/**
 * DM 상태 낱말의 **눈에 보이는** 형태. 코어의 상태 문장은 긴 판정이다(「조용함 · 마지막 응답 5분 전」·「살아 있음 · 대기 중」) — 알약에는
 * ` · ` 앞의 낱말만 서고, 그래도 길면(`PILL_STATUS_WORD_MAX_EM`) 서지 않는다. 낭독 이름과 정보 페이지의 칩은 전문 그대로다.
 */
export function pillStatusWord(label: string | undefined): string | null {
  if (label === undefined) return null;
  const word = label.split(' · ')[0].trim();
  if (word === '' || textEm(word) > PILL_STATUS_WORD_MAX_EM) return null;
  return word;
}

/**
 * 보조 글을 알약에 세우는가. 둘 중 하나라도 어긋나면 숨긴다:
 *   1. 큰 글씨(`STACK_PILL_SCALE` 부터) — 이름이 먼저 자란다.
 *   2. 보조 글을 세우고 남는 폭이 **이름의 바닥**(`PILL_NAME_FLOOR_CHARS` 글자, 이름이 더 짧으면 이름 전체)에 못 미친다.
 */
export function pillShowsSecondary({
  name,
  secondary,
  leading,
  windowWidth,
  fontScale,
  startWidth,
  endWidth,
}: {
  name: string;
  secondary: string;
  /** 이름 앞에 서는 것의 폭(DM 얼굴 28·채널 `#` 16). */
  leading: number;
  windowWidth: number;
  fontScale: number;
  /** 뒤로 칸의 폭. */
  startWidth: number;
  /** 오른쪽 칸(묶음 + 칩)의 폭. */
  endWidth: number;
}): boolean {
  if (secondary === '' || fontScale >= STACK_PILL_SCALE) return false;
  // 여기까지 오면 배율은 1.5 미만이다 — 머리 글자의 상한(`BAR_CONTROL_MAX_SCALE` 1.6)에 닿기 전이라 그대로 곱한다.
  const scale = fontScale;
  const container = pillContainerWidth(windowWidth, startWidth, endWidth);
  const chrome = 2 * CONV.headPillPadX + leading + CONV.headPillGap;
  const secondaryWidth = estimateTextWidth(secondary, font.meta, scale);
  const nameWidth = estimateTextWidth(name, font.heading, scale);
  const nameFloor = Math.min(nameWidth, PILL_NAME_FLOOR_CHARS * font.heading * scale);
  return container - chrome - CONV.headPillGap - secondaryWidth >= nameFloor;
}

/**
 * 이름 알약의 자리 (#6423, 시안 19 정할 것 28 「들어가면 가운데, 모자라면 왼쪽으로 비킴」). 옛 규칙은 양쪽 칸을 **늘 같은 폭**으로 비워 알약이 정말
 * 가운데에 서게 했지만(그래서 오른쪽에 단추가 늘면 이름이 두 배로 줄었다), 묶음 + 칩이 서면 폭 390 에서 이름이 1글자까지 줄었다.
 *
 *   · 이름(과 설 수 있는 보조 글)이 **양쪽 같은 폭**(= 오른쪽 칸)으로도 들어가면 → 뒤로 칸도 그 폭 → 알약은 화면 가운데.
 *   · 안 들어가면 → 뒤로 칸은 **뒤로 단추만큼만**(`circle` 42) → 비운 폭이 알약에 돌아가 알약은 남는 칸의 가운데로, 곧 왼쪽으로 비킨다.
 *
 * 순수 함수다 — Jest 에는 레이아웃 엔진이 없어 값으로 시험한다. 실제 폭이 어림보다 좁으면 이름이 `flexShrink` 로 줄어 말줄임이 되고(보조 글은 줄지
 * 않는다) 그것이 마지막 안전망이다.
 */
export function headerLayout({
  name,
  secondary,
  leading,
  windowWidth,
  fontScale,
  endWidth,
}: {
  name: string;
  /** 설 수 있는 보조 글(없으면 null). */
  secondary: string | null;
  leading: number;
  windowWidth: number;
  fontScale: number;
  endWidth: number;
}): {startWidth: number; showSecondary: boolean} {
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  const chrome = 2 * CONV.headPillPadX + leading + CONV.headPillGap;
  const show = (startWidth: number) =>
    secondary !== null &&
    pillShowsSecondary({name, secondary, leading, windowWidth, fontScale, startWidth, endWidth});
  const symmetric = Math.max(endWidth, CONV.circle);
  const showSym = show(symmetric);
  const natural =
    chrome +
    estimateTextWidth(name, font.heading, scale) +
    (showSym && secondary !== null ? CONV.headPillGap + estimateTextWidth(secondary, font.meta, scale) : 0);
  if (natural <= pillContainerWidth(windowWidth, symmetric, endWidth)) {
    return {startWidth: symmetric, showSecondary: showSym};
  }
  return {startWidth: CONV.circle, showSecondary: show(CONV.circle)};
}
