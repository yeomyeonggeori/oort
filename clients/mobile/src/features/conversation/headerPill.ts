import {BAR_CONTROL_MAX_SCALE, STACK_PILL_SCALE} from '../../design/atoms';
import {estimateTextWidth, textEm} from '../../design/textEstimate';
import {DM_AGENTS, font, space} from '../../design/tokens';
import type {DmAgentTagSize} from '../agents/DmAgentTag';
import {CONV} from './convDesign';

// =============================================================================
// 대화 머리 가운데 알약 — 무엇이 어디에 얼마나 서는가 (#4319, Buzz 방식 가운데 이름 + 상태 배치).
//
// 머리는 **한 줄**이다(#4016, 두 줄 배치를 피하고 밀도를 정리) — 이름과 보조 글(DM 의 상태 낱말·채널의 멤버 수)이 알약 안에 나란히
// 서고, 줄이 모자라면 **이름이 이긴다**: 이름은 말줄임으로라도 읽혀야 하는 것이고 보조 글은 없어도 정보 페이지가 다 말한다. 그래서 보조 글은
// 줄어들지 않고 **통째로 숨는다**(잘린 보조 글은 거짓말이다 — 「응…」).
//
// 그래도 이름 다섯 글자의 자리가 없으면(폭 320 · 큰 글자) 차례로 비킨다(`pillFit`, #8126): 칸 사이와 알약 안쪽 여백이 좁아지고 → 얼굴 · `#` 이 비키고 →
// 이름 글자가 덜 커진다(기본 크기 아래로는 줄이지 않는다). 단추는 어느 때도 비키지 않는다.
//
// Jest 에는 레이아웃 엔진이 없어 「이름이 몇 글자 남는가」를 잴 수 없다. 규칙을 **순수 함수**로 빼서(글자 폭은 `design/textEstimate.ts` 의 넉넉한
// 어림) 값으로 시험한다. 실제 폭이 어림보다 좁으면 이름이 `flexShrink` 로 줄어 말줄임이 되고(보조 글은 `flexShrink: 0`), 그것이 마지막 안전망이다.
//
// 에이전트가 함께 있는 대화는 보조 글 자리에 이름표가 선다(`tag`, #8126). 이름표는 숨지 않는다: 제 이름이 먼저 줄어 얼굴과 「+1」만 남고, 그다음이 사람 이름이다.
//
// 알약 오른쪽에 에이전트를 더하는 ＋가 설 수 있다(`after` = `HEAD_ADD_ROOM`, #8126). 둘이 한 덩어리로 가운데에 서고, 모자랄 때 주는 것은 알약이다. ＋는 줄지 않고, 이름이 세 글자도 못 서는 자리에서만 비킨다(`headAddFits`).
// =============================================================================

/**
 * 이름이 먼저 보장받는 폭(em) — 한글 다섯 글자. 긴 이름은 띄어쓰기 하나와 말줄임까지 들어야 다섯 글자가 읽히므로 5 가 아니다(17pt 에서 89.3pt 를
 * 시뮬레이터에서 쟀다, #8126). 이름이 이보다 짧으면 이름 전체가 바닥이다.
 */
const PILL_NAME_FLOOR_EM = 5.4;

/** 이름 알약이 서는 모양. 자리가 모자랄수록 아래 칸으로 내려간다. */
export interface PillFit {
  /** 알약과 양쪽 칸 사이. */
  gap: number;
  /** 알약 안쪽 좌우 여백. */
  padX: number;
  /** 이름 앞에 서는 것(얼굴 · `#`)의 폭. 0 이면 비켰다. */
  leading: number;
  /** 이름 글자가 자랄 수 있는 배율의 끝. */
  nameScale: number;
}

/** 알약 오른쪽의 ＋가 가져가는 가로(사이의 틈까지). 이 값을 아래 함수들의 `after` 로 넘긴다. */
export const HEAD_ADD_ROOM = DM_AGENTS.addGap + DM_AGENTS.add;

function pillFits(leading: number): readonly Omit<PillFit, 'nameScale'>[] {
  return [
    {gap: CONV.headGap, padX: CONV.headPillPadX, leading},
    {gap: space.xs, padX: space.sm, leading},
    {gap: space.xs, padX: space.sm, leading: 0},
  ];
}

/** 이름 뒤에 이름표가 서면 그 몫의 가로. */
function tagRoom(tag: DmAgentTagSize | null | undefined, size: keyof DmAgentTagSize): number {
  return tag == null ? 0 : DM_AGENTS.tagBefore + tag[size];
}

/** 알약에서 이름과 보조 글이 아닌 가로 — 안쪽 여백과 앞에 서는 것. */
function pillChrome({padX, leading}: Pick<PillFit, 'padX' | 'leading'>): number {
  return 2 * padX + (leading > 0 ? leading + CONV.headPillGap : 0);
}

/**
 * 이름 다섯 글자(짧으면 이름 전체)가 읽히는 첫 모양. 뒤로 칸이 뒤로 단추만큼만 남은 가장 넓은 자리로 잰다. 끝까지 모자라면 이름 글자가 그 자리에
 * 다섯 글자가 드는 데까지만 커진다.
 */
export function pillFit({
  name,
  leading,
  windowWidth,
  fontScale,
  endWidth,
  tag,
  after = 0,
}: {
  name: string;
  leading: number;
  windowWidth: number;
  fontScale: number;
  endWidth: number;
  /** 이름 뒤의 이름표. 가장 작아진 폭으로 잰다. */
  tag?: DmAgentTagSize | null;
  after?: number;
}): PillFit {
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  const floor = Math.min(textEm(name), PILL_NAME_FLOOR_EM) * CONV.titleSize;
  const room = (fit: Omit<PillFit, 'nameScale'>) => pillContainerWidth(windowWidth, CONV.circle, endWidth, fit.gap) - after - pillChrome(fit) - tagRoom(tag, 'least');
  // 이름표가 서면 이름과 이름표가 다 들어갈 때만 넉넉한 모양이다. 글이 줄기 전에 여백이 먼저 준다.
  const whole = tag == null || room(pillFits(leading)[0]) >= estimateTextWidth(name, CONV.titleSize, scale) + tag.natural - tag.least;
  const fits = whole ? pillFits(leading) : pillFits(leading).slice(1);
  const enough = fits.find(each => room(each) >= floor * scale);
  if (enough !== undefined) return {...enough, nameScale: BAR_CONTROL_MAX_SCALE};
  const last = fits[fits.length - 1];
  return {...last, nameScale: Math.max(room(last) / floor, 1)};
}

/** ＋가 섰을 때 이름에 남아야 하는 가장 적은 폭(em) — 한글 세 글자와 말줄임. 이름이 더 짧으면 이름 전체다. */
const ADD_NAME_LEAST_EM = 3.4;

/**
 * 알약 오른쪽에 ＋가 설 자리가 있는가 (#8126). 가장 좁힌 모양에 이름표를 얼굴과 「+1」만 남겨도 이름 세 글자가 안 남으면(폭 375 에서 에이전트 둘의 이름표와
 * 허들 칩이 함께 선 때) ＋가 비킨다. 누구와의 대화인지가 먼저이고, 그때도 이름을 누르면 「에이전트 추가」가 있다.
 */
export function headAddFits({
  name,
  leading,
  windowWidth,
  fontScale,
  endWidth,
  tag,
}: {
  name: string;
  leading: number;
  windowWidth: number;
  fontScale: number;
  endWidth: number;
  tag?: DmAgentTagSize | null;
}): boolean {
  const fit = pillFit({name, leading, windowWidth, fontScale, endWidth, tag, after: HEAD_ADD_ROOM});
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE, fit.nameScale);
  const room = pillContainerWidth(windowWidth, CONV.circle, endWidth, fit.gap) - HEAD_ADD_ROOM - pillChrome(fit) - tagRoom(tag, 'least');
  return room >= Math.min(textEm(name), ADD_NAME_LEAST_EM) * CONV.titleSize * scale;
}

/** DM 상태 낱말로 눈에 보일 수 있는 최대 폭(em). 넘으면(「깨웠지만 아직 안 가져감」) 눈에서는 빠지고 낭독·정보 페이지가 전문을 말한다. */
const PILL_STATUS_WORD_MAX_EM = 8;

/**
 * 머리 오른쪽의 단추 묶음 가로 (#6423, 시안 19 U9). 칸이 하나면 원(`circle`), 둘 이상이면 칸 44 를 이은 알약이다(칸 사이 간격 없음 —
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
 * 나오는 움직임의 시작 기하(묶음 안 칸 44 에서 이 폭까지 늘어난다)를 한꺼번에 먹이므로 한 곳에서만 센다. 안쪽: 좌우 여백 + 헤드폰 + 수(두 자리까지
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
  const iconPt = CONV.glyph;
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
export function pillContainerWidth(windowWidth: number, startWidth: number, endWidth: number = startWidth, gap: number = CONV.headGap): number {
  return windowWidth - 2 * CONV.headPadX - startWidth - endWidth - 2 * gap;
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
 *   2. 보조 글을 세우고 남는 폭이 **이름의 바닥**(다섯 글자 `PILL_NAME_FLOOR_EM`, 이름이 더 짧으면 이름 전체)에 못 미친다.
 */
export function pillShowsSecondary({
  name,
  secondary,
  leading,
  windowWidth,
  fontScale,
  startWidth,
  endWidth,
  after = 0,
}: {
  name: string;
  secondary: string;
  /** 이름 앞에 서는 것의 폭(DM 얼굴 · 채널 `#`). */
  leading: number;
  windowWidth: number;
  fontScale: number;
  /** 뒤로 칸의 폭. */
  startWidth: number;
  /** 오른쪽 칸(묶음 + 칩)의 폭. */
  endWidth: number;
  after?: number;
}): boolean {
  if (secondary === '' || fontScale >= STACK_PILL_SCALE) return false;
  // 여기까지 오면 배율은 1.5 미만이다 — 머리 글자의 상한(`BAR_CONTROL_MAX_SCALE` 1.6)에 닿기 전이라 그대로 곱한다.
  const scale = fontScale;
  const container = pillContainerWidth(windowWidth, startWidth, endWidth);
  const chrome = pillChrome({padX: CONV.headPillPadX, leading});
  const secondaryWidth = estimateTextWidth(secondary, font.meta, scale);
  const nameWidth = estimateTextWidth(name, CONV.titleSize, scale);
  const nameFloor = Math.min(nameWidth, PILL_NAME_FLOOR_EM * CONV.titleSize * scale);
  return container - after - chrome - CONV.headPillGap - secondaryWidth >= nameFloor;
}

/** 이름 알약(앞 표지 · 이름 · 이름표 · 보조 글)의 자연 가로(pt) 어림. */
export function pillNaturalWidth({
  name,
  secondary,
  leading,
  fontScale,
  padX = CONV.headPillPadX,
  nameScale = BAR_CONTROL_MAX_SCALE,
  tag,
}: {
  name: string;
  secondary: string | null;
  leading: number;
  fontScale: number;
  padX?: number;
  nameScale?: number;
  tag?: DmAgentTagSize | null;
}): number {
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  return (
    pillChrome({padX, leading}) +
    estimateTextWidth(name, CONV.titleSize, Math.min(scale, nameScale)) +
    tagRoom(tag, 'natural') +
    (secondary !== null ? CONV.headPillGap + estimateTextWidth(secondary, font.meta, scale) : 0)
  );
}

/**
 * 이름 알약의 자리 (#6423, 시안 19 정할 것 28 「들어가면 가운데, 모자라면 왼쪽으로 비킴」). 옛 규칙은 양쪽 칸을 **늘 같은 폭**으로 비워 알약이 정말
 * 가운데에 서게 했지만(그래서 오른쪽에 단추가 늘면 이름이 두 배로 줄었다), 묶음 + 칩이 서면 폭 390 에서 이름이 1글자까지 줄었다.
 *
 *   · 이름(과 설 수 있는 보조 글)이 **양쪽 같은 폭**(= 오른쪽 칸)으로도 들어가면 → 뒤로 칸도 그 폭 → 알약은 화면 가운데.
 *   · 안 들어가면 → 뒤로 칸은 **뒤로 단추만큼만**(`circle`) → 비운 폭이 알약에 돌아가 알약은 남는 칸의 가운데로, 곧 왼쪽으로 비킨다.
 *   · 그 칸에도 이름 다섯 글자가 안 들어가면 → 알약의 모양이 바뀐다(`pillFit`). 보조 글은 첫 모양에서만 선다.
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
  tag,
  after = 0,
}: {
  name: string;
  /** 설 수 있는 보조 글(없으면 null). */
  secondary: string | null;
  leading: number;
  windowWidth: number;
  fontScale: number;
  endWidth: number;
  /** 이름 뒤의 이름표. 있으면 보조 글은 주지 않는다. */
  tag?: DmAgentTagSize | null;
  /** 알약 오른쪽에 붙어 서는 것(＋)의 가로. 알약과 한 덩어리로 자리를 잡는다. */
  after?: number;
}): HeaderLayout {
  const fit = pillFit({name, leading, windowWidth, fontScale, endWidth, tag, after});
  const shownTag = tagInRoom({
    tag,
    fontScale,
    room: pillContainerWidth(windowWidth, CONV.circle, endWidth, fit.gap) - after - pillChrome(fit) - tagRoom(tag, 'least') - estimateTextWidth(name, CONV.titleSize, Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE, fit.nameScale)),
  });
  const roomy = fit.gap === CONV.headGap;
  const show = (startWidth: number) =>
    roomy &&
    secondary !== null &&
    pillShowsSecondary({name, secondary, leading, windowWidth, fontScale, startWidth, endWidth, after});
  const symmetric = Math.max(endWidth, CONV.circle);
  const showSym = show(symmetric);
  const natural = pillNaturalWidth({
    ...fit,
    name,
    secondary: showSym ? secondary : null,
    fontScale,
    tag: shownTag,
  });
  if (natural + after <= pillContainerWidth(windowWidth, symmetric, endWidth, fit.gap)) {
    return {startWidth: symmetric, showSecondary: showSym, fit, tag: shownTag};
  }
  return {startWidth: CONV.circle, showSecondary: show(CONV.circle), fit, tag: shownTag};
}

/** 이름표의 이름이 이 폭(em)도 못 얻으면 이름을 빼고 얼굴과 「+1」만 세운다. 빈자리를 남기지 않는다. */
const TAG_NAME_LEAST_EM = 1.6;

/** 남은 자리(`room`)에 설 이름표. 이름이 비키면 폭이 가장 작은 폭으로 준다. */
function tagInRoom({tag, room, fontScale}: {tag: DmAgentTagSize | null | undefined; room: number; fontScale: number}): DmAgentTagSize | null {
  if (tag == null) return null;
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  const enough = Math.min(tag.natural - tag.least, TAG_NAME_LEAST_EM * font.meta * scale);
  return room >= enough ? tag : {least: tag.least, natural: tag.least};
}

export interface HeaderLayout {
  /** 뒤로 칸의 폭. */
  startWidth: number;
  showSecondary: boolean;
  fit: PillFit;
  /** 이 자리에 서는 이름표. 이름이 비켰으면 `natural` 이 `least` 와 같다. */
  tag: DmAgentTagSize | null;
}

/**
 * 허들 칩 진입·퇴장 동안 이름 알약이 1프레임에 8pt(또는 가운데↔비킴 폭만큼) 튀지 않도록 `progress = 0`(묶음 안 자리)에서의
 * 가운데 칸 가로 이동량(pt)을 계산한다(#6423).
 *
 *   · 칩이 붙은 뒤 묶음에 헤드폰 칸이 돌아오고(`hasRestHuddleCell`) 알약이 두 상태 모두 말줄임 없이 들어가며 보조 글 유무가 같을 때만 값을 돌려준다.
 *   · 알약이 두 상태의 양 끝에서 모두 제 칸 안에 들어가고, 칩의 왼쪽 끝과 알약의 오른쪽 끝이 모두 `progress` 의 선형 함수이므로 0..1 모든 지점에서 겹침이 0 이다.
 *   · 말줄임 중이거나 보조 글이나 알약의 모양(`pillFit`)이 바뀌거나 헤드폰 칸이 돌아오지 않을 때(허들 꺼짐)는 0 을 돌려줘 제자리를 지키고 칩이 끝난 뒤 한꺼번에 바꾼다.
 */
export function huddleTransitionPillShift({
  name,
  secondary,
  leading,
  windowWidth,
  fontScale,
  groupCells,
  chipWidth,
  hasRestHuddleCell,
  tag,
  after = 0,
}: {
  name: string;
  secondary: string | null;
  leading: number;
  windowWidth: number;
  fontScale: number;
  tag?: DmAgentTagSize | null;
  after?: number;
  /** 칩이 서 있는 동안 묶음의 칸 수(보통 찾기 · ⋮ = 2). */
  groupCells: number;
  chipWidth: number;
  /** 칩이 붙은 뒤 묶음에 헤드폰 칸이 서는가(`open`/`idle` 이면 true, 서버 꺼짐이면 false). */
  hasRestHuddleCell: boolean;
}): number {
  if (!hasRestHuddleCell || groupCells <= 0) return 0;
  const joinedEndWidth = headerEndWidth({cells: groupCells, chipWidth});
  const restEndWidth = headerEndWidth({cells: groupCells + 1});
  const joinedLayout = headerLayout({name, secondary, leading, windowWidth, fontScale, endWidth: joinedEndWidth, tag, after});
  const restLayout = headerLayout({name, secondary, leading, windowWidth, fontScale, endWidth: restEndWidth, tag, after});
  const {fit} = restLayout;
  if (joinedLayout.showSecondary !== restLayout.showSecondary) return 0;
  if (joinedLayout.fit.gap !== fit.gap || joinedLayout.fit.leading !== fit.leading || joinedLayout.fit.nameScale !== fit.nameScale || joinedLayout.tag?.natural !== restLayout.tag?.natural) return 0;
  const natural = pillNaturalWidth({
    ...fit,
    name,
    secondary: joinedLayout.showSecondary ? secondary : null,
    fontScale,
    tag: restLayout.tag,
  });
  const joinedContainer = pillContainerWidth(windowWidth, joinedLayout.startWidth, joinedEndWidth, fit.gap);
  const restContainer = pillContainerWidth(windowWidth, restLayout.startWidth, restEndWidth, fit.gap);
  if (natural + after > joinedContainer || natural + after > restContainer) return 0;
  const joinedCenter = (windowWidth + joinedLayout.startWidth - joinedEndWidth) / 2;
  const restCenter = (windowWidth + restLayout.startWidth - restEndWidth) / 2;
  return restCenter - joinedCenter;
}

export interface HeaderBoxX {
  x: number;
  width: number;
  right: number;
}

export interface HeaderRowGeometry {
  back: HeaderBoxX;
  pillContainer: HeaderBoxX;
  pill: HeaderBoxX;
  /** 알약 오른쪽의 ＋(그림의 상자). 서지 않으면 `null`. */
  add: HeaderBoxX | null;
  chip: HeaderBoxX | null;
  group: HeaderBoxX;
}

/**
 * 머리 한 줄의 가로 좌표(pt)를 순수 함수로 계산한다(#6423).
 * `ConversationHeader` 의 Flex 배치와 `HuddleChip` 의 `transformOrigin: 'right center'` · `translateX` · `scaleX` · `scale` 식을 그대로 따른다.
 */
export function headerRowGeometry({
  name,
  secondary,
  leading,
  windowWidth,
  fontScale,
  groupCells,
  chipWidth,
  progress = 1,
  swell = 0,
  swellScale = 1,
  pillShift = 0,
  tag,
  after = 0,
}: {
  name: string;
  tag?: DmAgentTagSize | null;
  after?: number;
  secondary: string | null;
  leading: number;
  windowWidth: number;
  fontScale: number;
  groupCells: number;
  chipWidth: number | null;
  /** 칩 진행값(0 = 묶음 칸 자리, 1 = 간격 8 바깥 제자리). `chipWidth === null` 이면 쓰지 않는다. */
  progress?: number;
  /** 부풂 진행값(0..1). */
  swell?: number;
  /** 부풂 최대 배율(`HUDDLE_CHIP_SWELL_SCALE`). */
  swellScale?: number;
  /** `huddleTransitionPillShift` 값. */
  pillShift?: number;
}): HeaderRowGeometry {
  const endWidth = headerEndWidth({cells: groupCells, chipWidth});
  const {startWidth, showSecondary, fit, tag: shownTag} = headerLayout({name, secondary, leading, windowWidth, fontScale, endWidth, tag, after});
  const back: HeaderBoxX = {x: CONV.headPadX, width: startWidth, right: CONV.headPadX + startWidth};
  const containerX = CONV.headPadX + startWidth + fit.gap;
  const containerW = pillContainerWidth(windowWidth, startWidth, endWidth, fit.gap);
  const clamped = Math.min(Math.max(progress, 0), 1);
  const shift = chipWidth === null ? 0 : pillShift * (1 - clamped);
  const pillContainer: HeaderBoxX = {x: containerX + shift, width: containerW, right: containerX + shift + containerW};
  const natural = pillNaturalWidth({...fit, name, secondary: showSecondary ? secondary : null, fontScale, tag: shownTag});
  const pillW = Math.min(natural, containerW - after);
  const pillX = pillContainer.x + (containerW - pillW - after) / 2;
  const pill: HeaderBoxX = {x: pillX, width: pillW, right: pillX + pillW};
  const addRight = pill.right + after;
  const add: HeaderBoxX | null = after === 0 ? null : {x: addRight - DM_AGENTS.add, width: DM_AGENTS.add, right: addRight};

  const rowRight = windowWidth - CONV.headPadX;
  const groupW = actionGroupWidth(groupCells);
  const groupX = rowRight - groupW;
  const group: HeaderBoxX = {x: groupX, width: groupW, right: rowRight};

  if (chipWidth === null) {
    return {back, pillContainer, pill, add, chip: null, group};
  }
  const layoutRight = groupW > 0 ? groupX - CONV.chipGap : rowRight;
  const translateX = CONV.chipGap * (1 - progress);
  const tuckScale = CONV.groupCell / chipWidth;
  const scaleX = tuckScale + (1 - tuckScale) * progress;
  const s = 1 + (swellScale - 1) * swell;
  const visualW = chipWidth * scaleX * s;
  const visualRight = layoutRight + translateX;
  const visualX = visualRight - visualW;
  return {back, pillContainer, pill, add, chip: {x: visualX, width: visualW, right: visualRight}, group};
}
