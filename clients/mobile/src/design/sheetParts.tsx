import React, {useEffect, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  ActivityIndicator,
  Image,
  PixelRatio,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type ImageSourcePropType,
  type ImageStyle,
  type LayoutChangeEvent,
  type ScrollViewProps,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {ROW_GLYPH_MAX_SCALE, Sentence, STACK_PILL_SCALE} from './atoms';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS, HOME_ICON_SIZE, SHEET_ICON_SIZE, SHEET_ICONS} from './icons';
import {usePageSheetAction, usePageSheetKeyboard, usePageSheetScrollProps} from './PageSheet';
import {cardPosition, cardRing, dividerIndent, menuPairLayout, type CardInset} from './sheetModel';
import {useKeyboardAppearance, usePalette, useStyles, useTheme} from './theme';
import {
  ds2Radius,
  font,
  line,
  radius,
  SAFE_GUTTER,
  SHEET,
  controlLook,
  DANGER_DISABLED_OPACITY,
  space,
  TOUCH_TARGET,
  type Palette,
} from './tokens';

// =============================================================================
// 시트·페이지 안쪽 부품 (#4318, Buzz 「상태 설정」 시트·설정 페이지 비공개 캡처).
//
// 바탕(시트 `sheet`·페이지 `bg`) 위에 **카드·원이 `surface` 로 선다.** 입력 알약만 채움이 없이 외곽선
// (`textFaint` 3:1, ADR-0189 D6)으로 선다 — 바탕 위에 직접 놓는다(카드 안에 넣지 않는다). 부품은 색을 새로
// 짓지 않고 `Palette` 역할만 읽는다. 구조는 Buzz 의 `AppListCard`·`AppListRow`·`BuzzActionTile`·
// `BuzzSearchField` 를 RN 으로 다시 짠 것이다(코드는 가져오지 않았다).
//
//   GroupLabel     섹션 라벨 — 회색 작은 글씨, 카드 위
//   GroupCard      둥근 묶음 카드, 행 사이는 안쪽으로 들여 쓴 구분선
//   GroupCardItem  가상화 목록(FlatList)의 한 줄을 같은 카드로 보이게 하는 틀
//   ListRow        행: 앞 아이콘·이모지 · 이름 · 보조 줄 · 오른쪽 값 · 셰브론/펼침/복사/토글, 위험
//   ChoiceRow      라디오 행: 앞 표지 · 이름 · 보조 줄 · 오른쪽 ✓ — 고른 줄은 강조색·굵게·✓ 셋 (#4457 이 올렸다)
//   InputPill      입력 알약: 앞 아이콘 + 입력(ADR-0189 D6: 외곽선은 텍스트 입력에만 남는다) · 잠기면 잠긴 행처럼 흐려진다
//   ActionTile     큰 행동 타일(아이콘 위, 이름 아래) · ActionTileRow 는 같은 폭으로 나란히
//   SheetScroll    시트 몸의 스크롤 — 머리 아래 숨 쉴 틈·안전 영역·키보드 탭·큰 글씨에서도 끝까지 닿는다
//   ConfirmStep    시트 안의 확인 단계(되돌릴 수 없는 일 앞의 한 번 더): 카드 + 「취소」·위험 단추
//
// **가로 여백은 이 부품들이 주지 않는다.** `GroupCard`·`ListRow`·`InputPill`·`ActionTileRow` 는 폭 전체로 서고,
// 바깥 16(`SAFE_GUTTER`)은 호스트가 진다 — `SheetScroll` 이 주고, 날 `ScrollView`·`FlatList` 는 제 콘텐츠 스타일에서
// 준다(옛 `GroupSection` 은 스스로 졌다). 호스트가 안 주면 카드가 화면 가장자리까지 번진다.
// 낡은 `atoms.tsx` 의 `GroupSection`·`GroupRow`(반경 8·테두리 카드)는 설정 페이지(본 페이지와 안쪽 장 다섯)가 모두 새
// 가족으로 옮긴 뒤로 거기서는 쓰이지 않는다(#4457). 다른 화면은 #4458·#4319 가 옮기는 날 지운다. 여기가 새 가족이다.
// =============================================================================

/** 섹션 라벨. 카드 위의 회색 작은 글씨 — `textMuted`(AA). `textFaint` 는 글자 대비 4.5 를 못 지난다. */
export function GroupLabel({
  children,
  testID,
}: {
  children: string;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Sentence accessibilityRole="header" style={styles.label} testID={testID}>
      {children}
    </Sentence>
  );
}

function Divider({inset}: {inset: CardInset}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View
      style={[
        styles.divider,
        {marginLeft: dividerIndent(inset), marginRight: SHEET.cardInset},
      ]}
      testID="group-divider"
    />
  );
}

/**
 * 둥근 묶음 카드. 자식 사이에 안쪽으로 들여 쓴 구분선이 선다(자식이 `null` 이면 선도 없다).
 * `inset="icon"` 이면 선이 앞 아이콘 칸을 비켜 글자 열에서 시작하고, 숫자면 그 폭의 앞 요소(아바타)를 비킨다.
 */
export function GroupCard({
  label,
  inset = 'plain',
  children,
  style,
  testID,
}: {
  label?: string;
  inset?: CardInset;
  children: React.ReactNode;
  /** 바깥 상자의 스타일 — 호스트가 가로 여백을 주지 않는 자리에서 카드가 스스로 `SAFE_GUTTER` 를 질 때 쓴다. */
  style?: StyleProp<ViewStyle>;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const items = React.Children.toArray(children);
  return (
    <View style={[styles.group, style]} testID={testID}>
      {label ? <GroupLabel>{label}</GroupLabel> : null}
      <View style={styles.card} testID={testID ? `${testID}-card` : undefined}>
        {items.map((child, index) => (
          <React.Fragment key={index}>
            {index > 0 ? <Divider inset={inset} /> : null}
            {child}
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

/**
 * 가상화 목록의 한 줄. `GroupCard` 는 자식을 한꺼번에 들지만 긴 목록은 줄마다 그려지므로, 첫 줄은
 * 위 모서리·끝 줄은 아래 모서리를 둥글게 하고 줄 사이에 같은 구분선을 둔다.
 */
export function GroupCardItem({
  index,
  count,
  inset = 'plain',
  children,
  testID,
}: {
  index: number;
  count: number;
  inset?: CardInset;
  children: React.ReactNode;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const position = cardPosition(index, count);
  const top = position === 'only' || position === 'first';
  const bottom = position === 'only' || position === 'last';
  return (
    <View
      style={[
        styles.item,
        top && styles.itemTop,
        bottom && styles.itemBottom,
      ]}
      testID={testID}>
      {top ? null : <Divider inset={inset} />}
      {children}
    </View>
  );
}

/** 행 앞 아이콘 칸의 PNG 아이콘(글자 없는 아이콘 22). */
export function RowIcon({source}: {source: ImageSourcePropType}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Image source={source} style={styles.rowIcon} accessibilityElementsHidden />;
}

/**
 * 행 앞 칸의 이모지 — **데이터**(고른 상태·반응)에만 쓴다. 기능을 말하는 앞 칸은 선 글리프(`RowIcon`)다.
 * 보조기술에는 이름이 이미 있으므로 읽히지 않는다. 칸이 22pt 로 고정이라 글자 배율을 따라가지 않는다
 * (`ROW_GLYPH_MAX_SCALE`) — 따라가면 AX5 에서 글리프가 칸에 잘린다.
 */
export function RowEmoji({emoji}: {emoji: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Text
      style={styles.rowEmoji}
      maxFontSizeMultiplier={ROW_GLYPH_MAX_SCALE}
      accessibilityElementsHidden
      importantForAccessibility="no">
      {emoji}
    </Text>
  );
}

// ---- 줄 끝 열 (#5791) ---------------------------------------------------------
// 줄 끝 글리프(셰브론 › · 펼침 ⌄ · 복사 · ✓ · 종 · 빗금 종)는 **그림 칸이 아니라 잉크**로 한 세로 줄에 선다: 잉크 오른쪽 끝은 줄
// 안쪽 여백 끝에서 `ROW_END_INK_INSET` 안쪽, 잉크 세로 가운데는 줄 가운데다. 그림마다 칸 안의 잉크 여백이 달라서(셰브론 18 칸의 오른쪽
// 6pt · 복사 1pt …) 칸 끝을 맞추면 잉크가 최대 5pt 어긋났다(에이전트 DM 「대화 정보」, #5776 검수 M4). 부르는 쪽은 이웃 줄의
// 글리프를 몰라도 된다 — 부품이 글리프마다의 여백을 들고 스스로 선다.

/** 줄 끝 열: 잉크 오른쪽 끝이 줄 안쪽 여백 끝에서 안쪽으로 떨어진 거리(pt). 글자의 옆 여백과 비슷하고, 복사 줄이 원래 서던 자리다. */
export const ROW_END_INK_INSET = 1;

type AssetScale = 2 | 3;
/** 그림 칸 가장자리에서 잉크(알파 ≥ 50%)까지의 거리, 화소. */
type InkGapsPx = {left: number; right: number; top: number; bottom: number};

/**
 * 줄 끝 글리프와 그 그림의 잉크 여백(@2x·@3x, 화소). **그림 파일에서 잰 값**이다 — `__tests__/endGlyphColumn.test.tsx` 가 PNG 를
 * 디스크에서 읽어 알파 경계를 재고 이 표와 화소 단위로 대조한다(그림을 다시 구우면 이 표를 같이 고치기 전까지 붉다). 배율별로 두는
 * 까닭: 같은 그림도 2배·3배 래스터의 가장자리가 1/6~1/3pt 다르다(종 2배 2.0 · 3배 1.67pt).
 */
export const ROW_END_GLYPHS = {
  chevron: {
    source: SHEET_ICONS.chevron,
    ink: {2: {left: 12, right: 12, top: 8, bottom: 8}, 3: {left: 18, right: 18, top: 11, bottom: 11}},
  },
  expand: {
    source: HOME_ICONS.down,
    ink: {2: {left: 9, right: 9, top: 14, bottom: 14}, 3: {left: 13, right: 13, top: 20, bottom: 20}},
  },
  copy: {
    source: SHEET_ICONS.copy,
    ink: {2: {left: 2, right: 2, top: 2, bottom: 2}, 3: {left: 3, right: 3, top: 3, bottom: 3}},
  },
  check: {
    source: SHEET_ICONS.check,
    ink: {2: {left: 6, right: 6, top: 9, bottom: 11}, 3: {left: 8, right: 8, top: 14, bottom: 17}},
  },
  bell: {
    source: CONV_ICONS.bell,
    ink: {2: {left: 4, right: 4, top: 2, bottom: 2}, 3: {left: 5, right: 5, top: 3, bottom: 3}},
  },
  'bell-off': {
    source: CONV_ICONS.bellOff,
    ink: {2: {left: 2, right: 2, top: 2, bottom: 2}, 3: {left: 3, right: 3, top: 3, bottom: 3}},
  },
} as const satisfies Record<string, {source: ImageSourcePropType; ink: Record<AssetScale, InkGapsPx>}>;

type RowEndGlyph = keyof typeof ROW_END_GLYPHS;

/**
 * 줄 끝 글리프를 열에 세우는 여백·이동(pt). 그림 배율은 RN 이 고르는 그림과 같다(기기 배율 이상 중 가장 작은 것 — iOS 는 2배·3배뿐).
 * 값은 화소의 정수배라 그림이 화소 격자를 벗어나지 않는다(흐려지지 않는다). 180° 돈 그림(펼친 ⌃)은 왼쪽·오른쪽, 위·아래 여백이 바뀐다.
 */
function rowEndPlacement(glyph: RowEndGlyph, flipped = false): {marginRight: number; translateY: number} {
  const scale: AssetScale = PixelRatio.get() > 2 ? 3 : 2;
  const ink = ROW_END_GLYPHS[glyph].ink[scale];
  const right = flipped ? ink.left : ink.right;
  const top = flipped ? ink.bottom : ink.top;
  const bottom = flipped ? ink.top : ink.bottom;
  return {
    marginRight: (ROW_END_INK_INSET * scale - right) / scale,
    translateY: Math.round((bottom - top) / 2) / scale,
  };
}

/**
 * 줄 끝 열에 서는 글리프 그림. `transform` 은 움직일 것이 있을 때만 둔다(접힌 ⌄ 에는 없다). 줄의 **마지막 요소**로 둔다 — 보정은 줄
 * 안쪽 여백 끝에 붙어 선 자리를 전제한다. 공용 줄 밖에서 같은 줄을 그리는 얇은 부품(설정의 `ActionRow`)도 이것으로 그린다.
 */
export function RowEndImage({
  glyph,
  style,
  flipped = false,
  importantForAccessibility,
  testID,
}: {
  glyph: RowEndGlyph;
  style: StyleProp<ImageStyle>;
  flipped?: boolean;
  importantForAccessibility?: 'no';
  testID?: string;
}): React.JSX.Element {
  const {marginRight, translateY} = rowEndPlacement(glyph, flipped);
  const transform = [
    ...(translateY !== 0 ? [{translateY}] : []),
    ...(flipped ? [{rotate: '180deg'}] : []),
  ];
  return (
    <Image
      source={ROW_END_GLYPHS[glyph].source}
      style={[style, transform.length > 0 ? {marginRight, transform} : {marginRight}]}
      accessibilityElementsHidden
      importantForAccessibility={importantForAccessibility}
      testID={testID}
    />
  );
}

/**
 * 행 오른쪽 끝의 **상태 표지** 아이콘(알림 켜짐·꺼짐의 종, #5776). 20pt 그림을 키우지 않고(키우면 흐려진다) 그대로 그린다.
 * `ListRow` 의 `trailing` 으로 주고 뒤에 `accessory` 를 두지 않는다 — 줄의 마지막 요소로서 줄 끝 열에 스스로 선다(#5791). 부르는 쪽은
 * 이웃 줄의 글리프(셰브론·복사)를 알 필요가 없다. 색은 줄 끝의 다른 글리프와 같은 아이콘 색이다. 보조기술에는 이름(「알림 켜짐」)이
 * 이미 있으므로 읽히지 않는다.
 */
export function RowStatusIcon({name}: {name: 'bell' | 'bell-off'}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <RowEndImage glyph={name} style={styles.statusIcon} importantForAccessibility="no" />;
}

type RowAccessory = 'none' | 'chevron' | 'expand' | 'copy' | 'toggle';

/**
 * 행. 오른쪽 한 자리(`accessory`)가 그 행이 무엇인지 말한다 — 셰브론은 「더 들어간다」, 펼침은 「이
 * 자리에서 고른다」, 복사는 「값을 가져간다」, 토글은 「켜고 끈다」. 토글 행은 행 전체가 스위치이고
 * (`accessibilityRole="switch"`) 안쪽의 `Switch` 는 보조기술에서 숨는다 — 한 행에 요소가 하나다.
 */
export function ListRow({
  title,
  titleNote,
  detail,
  detailTone = 'default',
  value,
  leading,
  leadingWidth = SHEET.iconSlot,
  accessory = 'none',
  toggle,
  expanded,
  tone = 'default',
  onPress,
  closesSheet = false,
  disabled = false,
  busy = false,
  accessibilityLabel,
  accessibilityHint,
  accessibilityRole,
  checked,
  trailing,
  valueLines = 2,
  testID,
}: {
  title: string;
  /** 제목 바로 뒤에 이어 서는 흐린 말(단계 기록의 「정하기 → 넘김」). 넘치면 아래 줄로 내려간다. 낭독 이름에 들지 않으니 `accessibilityLabel` 을 함께 준다. */
  titleNote?: React.ReactNode;
  /** 이름 아래 보조 줄(회색). */
  detail?: string;
  /** 보조 줄 강조 톤(예: 다시 알리기 까닭 `warn`). */
  detailTone?: 'default' | 'warn';
  /** 오른쪽 회색 값. */
  value?: string;
  /**
   * 값이 차지할 수 있는 줄 수(기본 2, 넘으면 말줄임). `0` 은 줄 수를 막지 않는다 — 끝의 낱말이 뜻을 가르는 값
   * (「… · 주인 컴퓨터」)을 쓰는 쪽이 말줄임 없이 다 보이려고 쓴다.
   */
  valueLines?: number;
  /** 앞 아이콘·이모지·아바타. `RowIcon`·`RowEmoji` 를 쓴다. */
  leading?: React.ReactNode;
  /** 앞 칸의 폭. 기본은 아이콘 칸(22)이고 아바타는 자기 크기를 준다. 카드의 `inset` 과 같은 값이어야 선이 맞는다. */
  leadingWidth?: number;
  accessory?: RowAccessory;
  /** `accessory="toggle"` 일 때 필수. */
  toggle?: {value: boolean; onValueChange: (next: boolean) => void; rowPressOnly?: boolean};
  /**
   * 제자리 펼침 행(`accessory="expand"`)이 보조기술에 말하는 상태이고, 펼치면 ⌄ 가 뒤집힌다(⌃). **주지 않으면 상태에
   * 넣지 않는다**(`false` 도 상태에 섞이는 `Pressable` 관용구 — 펼침이 아닌 행은 이 말을 하지 않는다).
   */
  expanded?: boolean;
  /** 파괴 행(나가기·지우기)은 글자가 위험색이다. */
  tone?: 'default' | 'danger' | 'agent';
  onPress?: () => void;
  /**
   * 누르면 시트를 **먼저 미끄러뜨려 내리고** 그 뒤에 `onPress` 를 한 번 부른다(`usePageSheetAction`).
   * 「행동을 고르면 시트가 사라지는」 목록 행(메시지 행동·길게 누르기)이 쓴다. 시트가 진행·실패를
   * 스스로 보이는 행에는 쓰지 않는다. 시트 밖(페이지)에서는 그냥 `onPress` 다. 토글 행에는 듣지 않는다.
   */
  closesSheet?: boolean;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /**
   * 눌리는 행이 보조기술에 말하는 역할. 기본은 `button`이고, 이 앱 밖(브라우저)으로 나가는 행은 `link` 다(옛 PR 이동 행이
   * 그랬다). 토글 행은 늘 `switch` 이고 이 값은 듣지 않는다. 눌리지 않는 행에는 역할이 없다.
   */
  accessibilityRole?: React.ComponentProps<typeof Pressable>['accessibilityRole'];
  checked?: boolean;
  /**
   * 오른쪽 임의 노드 — 값(`value`) 뒤·셰브론 앞에 서는 칩·배지 같은 **표식**(AI 시트의 「내 맥 켜짐」·「개인」). 글자만
   * 이면 `value` 를 쓴다. **보조기술 이름에 들어가지 않는다**(`value` 만 기본 이름에 들어간다): 표식의 글자를 읽혀야 하면
   * `accessibilityLabel` 에 넣는다. 표식은 색만으로 말하지 않는다 — 글자가 상태를 말한다.
   */
  trailing?: React.ReactNode;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const afterClose = usePageSheetAction();
  const isToggle = accessory === 'toggle' && toggle !== undefined;
  // 큰 글씨(`STACK_PILL_SCALE` 부터)에서는 「제목 … 값」이 한 줄에 안 들어간다. 값이 오른쪽에서 50% 상한에 눌려 「지우…」로
  // 잘리거나 제목 상자만 키가 커진다(#4457 AX5 캡처). iOS 접근성 레이아웃처럼 값을 제목 **아래**로 내려 한 줄 전체를 쓴다.
  const {fontScale} = useWindowDimensions();
  const stackValue = Boolean(value) && fontScale >= STACK_PILL_SCALE;
  // 눌리는 행의 기본 이름: 제목만 읽으면 오른쪽 값(「회의 중」)과 보조 줄이 낭독에서 빠진다. 값 행투성이인 설정
  // 페이지가 이 부품을 쓴다. 이름을 직접 주면 그것이 이긴다.
  const spokenName = [title, detail, value].filter(Boolean).join(', ');
  const press = isToggle
    ? () => toggle.onValueChange(!toggle.value)
    : onPress && closesSheet
      ? () => afterClose(onPress)
      : onPress;
  const titleText = (
    <Text
      lineBreakStrategyIOS="hangul-word"
      style={[styles.rowTitle, tone === 'danger' && styles.rowTitleDanger, tone === 'agent' && styles.rowTitleAgent]}>
      {title}
    </Text>
  );
  const body = (
    <>
      {leading ? (
        <View
          style={[styles.rowLead, {width: leadingWidth}]}
          testID={testID ? `${testID}-lead` : undefined}>
          {leading}
        </View>
      ) : null}
      <View style={styles.rowText}>
        {titleNote ? (
          <View style={styles.rowTitleLine}>
            {titleText}
            {titleNote}
          </View>
        ) : titleText}
        {stackValue ? (
          <Text
            lineBreakStrategyIOS="hangul-word"
            style={styles.rowValueStacked}
            testID={testID ? `${testID}-value` : undefined}>
            {value}
          </Text>
        ) : null}
        {detail ? (
          // 문장이다 — 어절 가운데서 끊기지 않는다(옛 `GroupRow.detail` 도 `Sentence` 였다).
          <Sentence
            style={[styles.rowDetail, detailTone === 'warn' && styles.rowDetailWarn]}
            testID={testID ? `${testID}-detail` : undefined}>
            {detail}
          </Sentence>
        ) : null}
      </View>
      {value && !stackValue ? (
        <Text
          style={styles.rowValue}
          // 두 줄까지 — 한 줄이면 「지금대로 · 10월 27일 16:11까지」 같은 긴 값이 50% 상한에서 말줄임으로 잘린다(r1 M5). 그보다
          // 길면(80자 상태 글) 말줄임이고, 그 글은 호스트가 따로 전문을 보인다. **줄바꿈은 어절 단위다**(`hangul-word`) — 제목과
          // 쌓인 값(아래)이 이미 그러하고, 두 줄을 허용한 값이 그 규칙 없이 「온보/딩」 으로 어절 가운데서 끊겼다(r2 H1).
          lineBreakStrategyIOS="hangul-word"
          numberOfLines={valueLines}
          testID={testID ? `${testID}-value` : undefined}>
          {value}
        </Text>
      ) : null}
      {trailing}
      {accessory === 'chevron' ? <RowEndImage glyph="chevron" style={styles.chevron} /> : null}
      {accessory === 'expand' ? (
        // 펼친 행의 ⌄ 는 뒤집힌다(⌃) — 눌렀을 때 무슨 일이 일어났는지 눈에도 말한다.
        <RowEndImage
          glyph="expand"
          style={styles.expand}
          flipped={expanded === true}
          testID={testID ? `${testID}-expand` : undefined}
        />
      ) : null}
      {accessory === 'copy' ? <RowEndImage glyph="copy" style={styles.copy} /> : null}
      {isToggle ? (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
          pointerEvents={toggle.rowPressOnly ? 'none' : 'auto'}>
          <Switch
            value={toggle.value}
            onValueChange={toggle.onValueChange}
            disabled={disabled}
            // 꺼짐 트랙은 컨트롤 경계라 비텍스트 3:1(`textFaint`) — `border` 는 카드 위에서 1.3~2.1:1 이었다.
            trackColor={{false: palette.textFaint, true: palette.ok}}
            ios_backgroundColor={palette.textFaint}
          />
        </View>
      ) : null}
    </>
  );
  if (!press) {
    return (
      <View accessible accessibilityLabel={accessibilityLabel} style={styles.row} testID={testID}>
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole={isToggle ? 'switch' : accessibilityRole ?? 'button'}
      accessibilityLabel={accessibilityLabel ?? spokenName}
      accessibilityHint={accessibilityHint}
      accessibilityState={{
        disabled,
        busy,
        ...(isToggle ? {checked: toggle.value} : checked !== undefined ? {checked} : null),
        ...(expanded !== undefined ? {expanded} : null),
      }}
      disabled={disabled}
      onPress={press}
      style={({pressed}) => [
        styles.row,
        pressed && styles.rowPressed,
        disabled && styles.rowDisabled,
      ]}
      testID={testID}>
      {body}
    </Pressable>
  );
}

/**
 * 라디오 행: 서로 배타적인 **설정값**(테마·화면 모드·내 상태…)을 한 줄씩 고른다. 오른쪽 ✓ 는 고른 줄에만 서고 자리는
 * 늘 지킨다(고른 줄이 바뀔 때 글자가 옆으로 움찔하지 않는다).
 *
 * **고른 줄은 세 신호가 함께 바뀐다 — 강조색 글자 · 굵기 · ✓.** ✓ 하나만 바꾸면 그것을 손가락이 덮는 동안 신호가 없다
 * (`ThemeControl` 머리말, #2702). 앱의 라디오가 모두 이 규칙이었고(옛 `GroupRow tone="accent"`) 그래서 한 부품이 쥔다.
 * 보조기술에는 `radio` + `selected` 로 읽힌다(「3개 중」은 부모의 `radiogroup`).
 *
 * `leading` 은 **고르는 값의 모습을 미리 보이는 표지**다(테마 견본·강조색 점·사진 썸네일 — 읽히지 않는다). 아이콘 같은 장식
 * 앞 칸이 아니다: 앞 칸의 폭은 표지 종류가 정하고(견본 44·점 20·썸네일 36), 표지가 있는 카드가 한 표면에 둘 이상이면 같은 폭을
 * 써서 한 열이 된다(테마 견본 44 에 강조색 점을 맞춘다 — `phone-sheets.md` §4 예외). 표지가 값에 따라 있을 때만 서는 줄(고른 사진의
 * 썸네일)은 그 열 규칙에 못 든다. 기본은 제목 첫 줄 높이의 22pt 칸이고(설명 줄이 붙으면
 * 행이 위로 붙어 점·✓ 가 제목 첫 줄 옆에 선다), 칸이 더 크면 `leadingWidth` 와 `leadingAlign="center"` 로 가운데에 세운다 —
 * 이때 카드의 `inset` 은 같은 폭이어야 구분선이 글자 열에서 시작한다. **표지가 없는 값(상태 이름처럼 색이 이미 다른 곳에서
 * 말해지는 것)에는 주지 않는다**(`phone-sheets.md` §4 의 앞 칸 규칙).
 */
export function ChoiceRow({
  title,
  titleNote,
  detail,
  selected,
  many = false,
  leading,
  leadingWidth = SHEET.iconSlot,
  leadingAlign = 'first-line',
  onPress,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  accessibilityLanguage,
  testID,
  checkTestID,
}: {
  title: string;
  /** 제목 바로 뒤에 이어 서는 표시. 넘치면 아래 줄로 내려간다. 낭독 이름에 들지 않으니 `accessibilityLabel` 을 함께 준다. */
  titleNote?: React.ReactNode;
  detail?: string;
  selected: boolean;
  /** 여럿을 함께 고르는 목록이다. 모양은 같고 보조기술에 체크 칸으로 읽힌다. */
  many?: boolean;
  /** 앞 표지(장식). 낭독에서 빠진다. */
  leading?: React.ReactNode;
  /** 앞 칸의 폭. 카드의 `inset`(숫자)과 같아야 구분선이 맞는다. */
  leadingWidth?: number;
  /** `first-line`: 제목 첫 줄 높이 칸(작은 점) · `center`: 행 가운데(견본·썸네일처럼 줄보다 큰 것). */
  leadingAlign?: 'first-line' | 'center';
  onPress: () => void;
  /** 쓰는 중(다른 선택이 날아가는 동안). 눌리지 않고 흐려진다. */
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** Autonyms retain their own spoken language regardless of the current UI language. */
  accessibilityLanguage?: string;
  testID?: string;
  /** 고른 줄의 ✓ 에만 붙는다 — 고르지 않은 줄에는 ✓ 가 그려지지 않는다. */
  checkTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const firstLine = leadingAlign === 'first-line';
  // ✓ 도 줄 끝 열에 선다(#5791). 여백은 늘 서는 칸이 진다 — 고르지 않은 줄도 같은 자리를 지켜 고를 때 제목 폭이 움찔하지 않는다.
  const check = rowEndPlacement('check');
  const words = (
    <Text lineBreakStrategyIOS="hangul-word" style={[styles.rowTitle, !!titleNote && styles.choiceTitle, selected && styles.rowTitleSelected]}>
      {title}
    </Text>
  );
  return (
    <Pressable
      accessibilityRole={many ? 'checkbox' : 'radio'}
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint}
      accessibilityLanguage={accessibilityLanguage}
      // `false` 를 넘기지 않는다 — Pressable 은 그것도 접근성 상태에 섞는다(옛 `GroupRow` 와 같은 관용구).
      accessibilityState={{...(many ? {checked: selected} : {selected}), ...(disabled ? {disabled: true} : null)}}
      disabled={disabled ? true : undefined}
      onPress={onPress}
      style={({pressed}) => [
        styles.row,
        // 설명 줄이 붙은 행은 위로 붙인다 — 점과 ✓ 가 제목 첫 줄 옆에 선다(설명 줄 쪽으로 쏠리지 않게).
        detail && firstLine ? styles.rowTop : null,
        pressed && !disabled && styles.rowPressed,
        disabled && styles.rowDisabled,
      ]}
      testID={testID}>
      {leading ? (
        <View
          style={[
            styles.choiceLead,
            {width: leadingWidth},
            firstLine && styles.choiceLeadFirstLine,
          ]}
          importantForAccessibility="no"
          testID={testID ? `${testID}-lead` : undefined}>
          {leading}
        </View>
      ) : null}
      <View style={styles.rowText}>
        {titleNote ? <View style={styles.choiceTitleLine}>{words}{titleNote}</View> : words}
        {detail ? <Sentence style={styles.rowDetail}>{detail}</Sentence> : null}
      </View>
      <View style={[styles.choiceCheckSlot, {marginRight: check.marginRight}]}>
        {selected ? (
          // 장식이다 — 행 자신이 접근성 요소(`radio`)라 안의 글리프는 따로 읽히지 않는다. `accessibilityElementsHidden` 은
          // 주지 않는다: 시험이 `getByTestId` 로 「고른 줄에만 ✓ 가 선다」를 잴 수 있어야 한다.
          <Image
            source={ROW_END_GLYPHS.check.source}
            style={[
              styles.choiceCheck,
              check.translateY !== 0 ? {transform: [{translateY: check.translateY}]} : null,
            ]}
            importantForAccessibility="no"
            testID={checkTestID}
          />
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * 입력 알약: 앞 아이콘 + 한 줄 입력. 외곽선은 `textFaint`(3:1) — ADR-0189 D6 이 값을 받는 그릇에만
 * 남긴 선이다. Buzz 의 가는 선이 아니라 우리 규칙을 따른다.
 *
 * **잠기면**(`editable={false}` — 보내는 중·저장 중) 같은 시트의 잠긴 행(`ListRow`·`ChoiceRow` 의 `rowDisabled`)처럼 알약 전체가
 * 흐려지고 접근성 상태가 `disabled` 가 된다(#5132 — `shell/sheetForm.tsx` 의 `Field`·`TextArea` 에 #5099 가 준 규칙과 같다). 흐림만
 * 없으면 눌러도 자판이 안 오르는 칸이 고칠 수 있는 칸처럼 보인다. `editable` 은 생략하면 켜진 것이라 **`false` 를 줬을 때만** 잠긴
 * 것이다(`!editable` 로 읽으면 평소 칸이 전부 흐려진다). 부르는 쪽이 이미 준 `accessibilityState` 는 지우지 않고 `disabled` 만 더한다.
 */
export function InputPill({
  icon,
  accessibilityLabel,
  style,
  ...input
}: Omit<TextInputProps, 'keyboardAppearance'> & {
  /** 앞 아이콘(PNG, 글자 없는 아이콘 색으로 칠한다). */
  icon?: ImageSourcePropType;
  /** 입력 칸의 이름 — 플레이스홀더만으로는 이름이 되지 않는다. */
  accessibilityLabel: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  const locked = input.editable === false;
  return (
    <View
      // 흐림은 잠긴 행과 **같은 스타일**이다(값을 따로 두지 않는다) — 한 화면이 잠김을 두 가지로 그리지 않는다.
      style={[styles.pill, locked && styles.rowDisabled]}
      testID={input.testID ? `${input.testID}-pill` : undefined}>
      {icon ? <Image source={icon} style={styles.pillIcon} accessibilityElementsHidden /> : null}
      <TextInput
        accessibilityLabel={accessibilityLabel}
        placeholderTextColor={palette.textMuted}
        {...input}
        // 펼친 props 뒤에 둔다 — 잠기면 호출자가 준 상태(`busy` …)는 두고 `disabled` 만 더한다(`ChoiceRow` 와 같은 문법).
        accessibilityState={
          locked ? {...input.accessibilityState, disabled: true} : input.accessibilityState
        }
        // 호출자의 `style` 은 알약 입력 스타일(`flex: 1` 포함)을 **덮지 않고 이어 붙는다**.
        style={[styles.pillInput, style]}
        // 키보드 모양은 앱의 스킴이 정한다(#4526). 펼친 props 뒤에 두고 타입에서도 뺐다 — 호출자가 바꿀 수 없다.
        keyboardAppearance={keyboardAppearance}
      />
    </View>
  );
}

/** 큰 행동 타일 안의 PNG 글리프. */
export function TileIcon({source}: {source: ImageSourcePropType}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Image source={source} style={styles.tileIcon} accessibilityElementsHidden />;
}

/** 큰 행동 타일(Buzz 「Message」·「Copy」). 위 아이콘, 아래 이름. `ActionTileRow` 안에서 같은 폭이 된다. */
export function ActionTile({
  icon,
  label,
  onPress,
  closesSheet = false,
  disabled = false,
  busy = false,
  testID,
}: {
  icon: React.ReactNode;
  label: string;
  onPress: () => void;
  /** 누르면 시트를 먼저 내리고 `onPress` 를 한 번 부른다(`ListRow` 의 같은 이름). 프로필 시트의 「메시지」처럼 다른 화면으로 가는 타일. */
  closesSheet?: boolean;
  disabled?: boolean;
  busy?: boolean;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const afterClose = usePageSheetAction();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{disabled, busy}}
      disabled={disabled || busy}
      onPress={closesSheet ? () => afterClose(onPress) : onPress}
      style={({pressed}) => [
        styles.tile,
        pressed && styles.tilePressed,
        disabled && styles.rowDisabled,
      ]}
      testID={testID}>
      {busy ? <ActivityIndicator color={palette.text} /> : icon}
      <Text style={styles.tileLabel} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

export function ActionTileRow({children}: {children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <View style={styles.tileRow}>{children}</View>;
}

/**
 * 시트 안의 **확인 단계** — 되돌릴 수 없는 일(지우기·나가기) 앞의 한 번 더 (#4318).
 *
 * 카드(머리말 + 설명 + 실패 한 줄) 아래에 「취소」(보조)와 위험 단추(빨강 채움, 오른쪽)가 한 줄로 선다. 두 시트(메시지 행동·대화 행 행동)에
 * 같은 블록이 복사돼 있던 것을 부품으로 모았다 — 확인 단계는 #4458 이 더 만난다. 규칙:
 *   - **실패는 확인 단계 안에서 말한다**(`error`, 시트를 닫지 않는다). 토스트가 아니다. 새로 서면 보조기술이 읽어
 *     준다(iOS 는 `alert` 역할만으로는 나타날 때 낭독하지 않는다).
 *   - 왕복 중에는 위험 단추가 잠기고 낱말(`pendingLabel`)과 `accessibilityState.busy` 가 진행을 말한다.
 *   - 머리말·설명·실패는 모두 문장이라 어절 가운데서 끊기지 않는다(`Sentence`). 단 `hangul-word` 는 **닫는 괄호 뒤의
 *     조사**를 못 붙잡는다(「…」가 → 줄 머리의 「가」) — 문구에 「괄호 + 조사」 조합을 쓰지 않는다(시험이 렌더된 문장을 훑는다).
 */
/** 확인 단계가 선 뒤 위험 단추가 눌림을 받지 않는 시간(ms). 웹 공용 확인 창의 `CONFIRM_ARM_MS` 와 같은 값이다. */
export const CONFIRM_ARM_MS = 500;
/**
 * 단추가 막 선 자리에 이어 떨어진 누름을 거른다: 이 부품이 선 뒤 `CONFIRM_ARM_MS`가 지나야 받는다. `place`는 단추가 선 자리를 가리키는 글이고, 바뀌면
 * 그때부터 다시 잰다. 단추를 `key`로 새로 세우는 것과 달리 낭독 초점이 남는다.
 */
export function useArmed(place = ''): (act: () => void) => () => void {
  const since = useRef({place, at: Date.now()});
  if (since.current.place !== place) since.current = {place, at: Date.now()};
  return act => () => {
    if (Date.now() - since.current.at >= CONFIRM_ARM_MS) act();
  };
}
/** 판 안의 확인 단추가 위아래로 서는 글자 배율. 그 아래에서는 「지우는 중…」도 반쪽 폭에 한 줄로 들어간다. */
const MENU_STACK_SCALE = 1.3;

/** 폭을 반씩 나누는 두 단추(ADR-0189 증보 9). 나란하면 주 단추가 오른쪽 끝, 큰 글자에서 쌓이면 맨 위다. 낭독 차례도 같다. */
export function ButtonPair({
  secondary,
  primary,
}: {
  secondary: React.ReactElement;
  primary: React.ReactElement;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const stacked = useWindowDimensions().fontScale > MENU_STACK_SCALE;
  const half = stacked ? undefined : styles.pairHalf;
  const first = <View key="secondary" style={half}>{secondary}</View>;
  const last = <View key="primary" style={half}>{primary}</View>;
  return <View style={[styles.pair, stacked && styles.menuStack]}>{stacked ? [last, first] : [first, last]}</View>;
}

export function ConfirmStep({
  headline,
  detail,
  error,
  confirmLabel,
  pendingLabel,
  pending = false,
  confirmDisabled = false,
  confirmArmMs = 0,
  focusCancel = false,
  cancelDisabled = false,
  detailReserve,
  cancelLabel = '취소',
  inMenu = false,
  onCancel,
  onConfirm,
  testID,
  errorTestID,
  cancelTestID,
  confirmTestID,
}: {
  headline: string;
  detail: string;
  /** 지난 시도의 실패 문장(코어가 옮긴 한국어). 없으면 줄이 없다. */
  error?: string | null;
  /** 위험 단추의 낱말(「지우기」·「채널 나가기」). */
  confirmLabel: string;
  /** 왕복 중의 낱말(「지우는 중…」). */
  pendingLabel: string;
  pending?: boolean;
  /**
   * 위험 단추를 잠근다(끊긴 동안처럼 지금은 눌러도 소용없을 때). `pending` 과 달리 낱말은 그대로이고 단추가 흐려지며
   * `accessibilityState.disabled` 가 선다. 왜 잠겼는지는 `error` 가 말한다(눌러도 반응 없는 단추를 살아 있는 듯
   * 두지 않는다).
   */
  confirmDisabled?: boolean;
  /**
   * 단계가 선 뒤 이 시간(ms) 동안 위험 단추는 눌림을 받지 않는다(#5818 검수 High). 목록 줄을 누른 자리에 위험 단추가 서면
   * 더블탭이나 떨리는 손의 둘째 누름(250~400ms 뒤)이 읽기 전에 확정을 누른다. 모양은 그대로다(흐림·잠김 표시 없음 —
   * 읽고 누르는 데는 이보다 오래 걸린다). 취소는 처음부터 받는다. 기본 0 = 지금까지처럼 바로 받는다.
   */
  confirmArmMs?: number;
  focusCancel?: boolean;
  /**
   * 「취소」를 잠근다 - 되돌릴 수 없는 요청이 떠 있어 취소가 소용없는 동안(1:1 대화 나가기 진행 중, #5826). 단추가 흐려지고
   * `accessibilityState.disabled` 가 서며 눌려도 `onCancel` 이 불리지 않는다. 진행은 위험 단추의 낱말·`busy` 가 말한다.
   */
  cancelDisabled?: boolean;
  /**
   * 설명 글이 **다른 문장으로 바뀔 수 있을 때**(1:1 나가기의 「예약 N개」 자리: 확인 중… · 불러오지 못했어요 · N개 문장) 그 후보 전체(설명 글 전문).
   * 가장 큰 접근성 글자에서는 후보마다 줄 수가 달라 문장이 바뀔 때 카드와 그 아래 단추가 한두 줄만큼 움직였다(#5903 M1).
   * 숨은 사본(`opacity: 0` · 낭독 제외)을 같은 폭에 그려 가장 큰 높이를 재고, 진짜 글에 그 높이를 최소 높이로 깐다 —
   * 줄 수를 어림하지 않고 화면이 실제로 꺾은 높이를 쓴다. 생략하면 지금까지처럼 글 그대로의 높이다.
   */
  detailReserve?: readonly string[];
  cancelLabel?: string;
  /**
   * 이미 선 판(꾹 누르기 메뉴 · 설정의 계정 카드) 안에 선다(#8126, 확정 시안 phone-ui-a). 판이 곧 카드라 카드를 한 겹 더 두지 않고, 단추는 다른 확인과
   * 같은 알약 둘이다. 큰 글자에서, 그리고 말이 길어 좁은 판에 나란히 들어가지 않으면 위아래로 선다(`menuPairLayout`).
   */
  inMenu?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  /** 카드의 testID — 설명은 `<testID>-detail` 이다. */
  testID?: string;
  errorTestID?: string;
  cancelTestID?: string;
  confirmTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const large = useWindowDimensions().fontScale > MENU_STACK_SCALE;
  const pair = !inMenu ? 'halves' : large ? 'stacked' : menuPairLayout(cancelLabel, [confirmLabel, pendingLabel]);
  const stacked = pair === 'stacked';
  const shape = stacked ? styles.menuStackButton : pair === 'natural' ? styles.menuNaturalButton : null;
  // 후보 글의 실제 높이(후보마다 하나) 가운데 가장 큰 값 — 설명 글의 최소 높이(#5903).
  const reserveHeights = useRef<Record<number, number>>({});
  const [reserveHeight, setReserveHeight] = useState(0);
  const onReserveLayout = (index: number) => (event: LayoutChangeEvent) => {
    reserveHeights.current[index] = event.nativeEvent.layout.height;
    const tallest = Math.max(0, ...Object.values(reserveHeights.current));
    setReserveHeight((prev) => (prev === tallest ? prev : tallest));
  };
  // 서는 순간 한 번 시계를 건다(다시 그려져도 다시 걸리지 않는다).
  const [armed, setArmed] = useState(confirmArmMs <= 0);
  useEffect(() => {
    if (confirmArmMs <= 0) return undefined;
    const timer = setTimeout(() => setArmed(true), confirmArmMs);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 서는 순간 한 번만
  }, []);
  // 실패 문장이 새로 서면 읽어 준다. iOS 에는 live region 이 없어 `accessibilityRole="alert"` 만으로는 나타날 때
  // 낭독되지 않는다(`DeviceKeyPanel` 이 같은 이유로 같은 호출을 한다). 같은 문장이 남아 있는 동안은 다시 읽지 않는다.
  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);
  const cancelRef = useRef<View>(null);
  useEffect(() => {
    if (!focusCancel || !cancelRef.current) return;
    const node = findNodeHandle(cancelRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, [focusCancel]);
  const Frame = inMenu ? View : GroupCard;
  const cancel = (
    <Pressable
      key="cancel"
      ref={cancelRef}
      accessibilityRole="button"
      accessibilityLabel={cancelLabel}
      accessibilityState={cancelDisabled ? {disabled: true} : undefined}
      disabled={cancelDisabled}
      onPress={onCancel}
      style={({pressed}) => [
        styles.secondary,
        shape,
        pressed && styles.confirmPressed,
        cancelDisabled && styles.rowDisabled,
      ]}
      testID={cancelTestID}>
      <Sentence style={styles.secondaryLabel}>{cancelLabel}</Sentence>
    </Pressable>
  );
  const destructive = (
    <Pressable
      key="confirm"
      accessibilityRole="button"
      // 진행 중에는 보이는 낱말(「나가는 중…」)을 읽는다(#5903 M2) — 눈과 낭독이 같은 말을 한다.
      accessibilityLabel={pending ? pendingLabel : confirmLabel}
      accessibilityState={{busy: pending, disabled: pending || confirmDisabled}}
      disabled={pending || confirmDisabled}
      onPress={() => {
        if (armed) onConfirm();
      }}
      style={({pressed}) => [
        styles.destructive,
        shape,
        pressed && styles.confirmPressed,
        confirmDisabled && !pending && styles.destructiveLocked,
      ]}
      testID={confirmTestID}>
      <Sentence style={styles.destructiveLabel}>{pending ? pendingLabel : confirmLabel}</Sentence>
    </Pressable>
  );
  return (
    <>
      <Frame testID={testID}>
        <View style={[styles.confirmBody, inMenu && styles.menuBody]}>
          <Sentence style={styles.confirmHeadline} testID={testID ? `${testID}-headline` : undefined}>
            {headline}
          </Sentence>
          {!detail ? null : detailReserve && detailReserve.length > 0 ? (
            <View>
              <Sentence
                style={[styles.confirmDetail, reserveHeight > 0 && {minHeight: reserveHeight}]}
                testID={testID ? `${testID}-detail` : undefined}>
                {detail}
              </Sentence>
              {detailReserve.map((candidate, index) => (
                <Sentence
                  key={index}
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  pointerEvents="none"
                  onLayout={onReserveLayout(index)}
                  style={[styles.confirmDetail, styles.reserveCopy]}
                  testID={testID ? `${testID}-detail-reserve-${index}` : undefined}>
                  {candidate}
                </Sentence>
              ))}
            </View>
          ) : (
            <Sentence
              style={styles.confirmDetail}
              testID={testID ? `${testID}-detail` : undefined}>
              {detail}
            </Sentence>
          )}
          {error ? (
            <Sentence accessibilityRole="alert" style={styles.confirmError} testID={errorTestID}>
              {error}
            </Sentence>
          ) : null}
        </View>
      </Frame>
      {/* 나란하면 위험 단추가 오른쪽 끝, 쌓이면 맨 위다. 낭독 차례도 같다(ADR-0189 증보 9). */}
      <View
        style={[styles.confirmRow, inMenu && styles.menuRow, stacked && styles.menuStack]}
        testID={testID ? `${testID}-actions` : undefined}>
        {stacked ? [destructive, cancel] : [cancel, destructive]}
      </View>
    </>
  );
}

/**
 * 시트 몸의 스크롤. 안전 영역(홈 인디케이터) 아래까지 여백을 주고, 입력에서 탭이 키보드를 접지 않으며,
 * 큰 글씨에서 내용이 시트 높이를 넘어도 스크롤로 끝까지 닿는다 — 머리의 X 는 스크롤 밖이라 언제나 보인다.
 *
 * - 키보드가 올라와 시트 바닥이 키보드 윗면에 앉으면 홈 인디케이터는 이미 키보드 뒤라서 안전 영역 여백을 걷는다
 *   (또 주면 입력과 키 사이에 죽은 띠가 생긴다 — `useKeyboard` 머리말). 남는 것은 끝 카드 아래 숨 쉴 틈 16 뿐이다:
 *   「안전 영역 또는 16 중 큰 값 + 16」(32)을 그대로 두면 내용이 다 보이는 중간 단 시트가 키보드 위 칸에 안 들어가
 *   9pt 헛스크롤했다(design-review #4318 r4 L1).
 * - **내용이 시트를 넘치면** 처음 선 직후 스크롤 막대를 한 번 보인다(`flashScrollIndicators`). 접힌 행(SE 기본 크기의
 *   메시지 시트의 「지우기」)이 있다는 단서가 접힘선이 카드 모서리에 우연히 걸리는 데만 달려 있지 않게 한다(r4 M1).
 *   시트마다 한 번이고, 넘치지 않으면 부르지 않는다. 문턱(`레이아웃 > 0 && 내용 > 레이아웃 + 1`)은 사진 카드
 *   (`photoCardDesign.scrollNeedsHint`)와 같다.
 * - **막대의 색은 앱의 모양을 따른다.** UIKit 은 막대 색을 **시스템** 모양으로 정해서, 앱에서 다크를 고르고 시스템이
 *   라이트면 어두운 시트에 검은 막대가 서 단서가 안 보인다(대비 1.07 — design-review r6 M1, 사진 카드가 먼저 푼 문제).
 */
export function SheetScroll({
  children,
  testID,
  onLayout,
  onContentSizeChange,
  onScroll,
  onScrollEndDrag,
  onMomentumScrollEnd,
  scrollEnabled = true,
  contentContainerStyle,
  scrollToTopWhen,
  ...scroll
}: ScrollViewProps & {
  children: React.ReactNode;
  testID?: string;
  /**
   * 이 값이 **바뀔 때** 스크롤을 맨 위로 돌린다. 가장 큰 글자에서는 메뉴 아래쪽 줄을 누르려고 밀어 둔 위치가 그대로 남아, 확인 단계가 서면
   * 제목이 위로 밀려 본문 중간부터 보인다(#5826 design-review r1 M2) - 단계가 설 때 제목부터 보이게 한다. 생략하면 건드리지 않는다.
   */
  scrollToTopWhen?: unknown;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {scheme} = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardHeight = usePageSheetKeyboard();
  const bottom =
    (keyboardHeight > 0 ? 0 : Math.max(insets.bottom, space.lg)) + space.lg;
  const ref = useRef<ScrollView>(null);
  useEffect(() => {
    if (scrollToTopWhen === undefined) return;
    ref.current?.scrollTo?.({y: 0, animated: false});
  }, [scrollToTopWhen]);
  const measured = useRef({viewport: 0, content: 0, flashed: false});
  const flashWhenCut = () => {
    const sizes = measured.current;
    if (sizes.flashed || sizes.viewport <= 0 || sizes.content <= sizes.viewport + 1) return;
    sizes.flashed = true;
    ref.current?.flashScrollIndicators?.();
  };
  const handleLayout = (event: LayoutChangeEvent) => {
    measured.current.viewport = event.nativeEvent.layout.height;
    flashWhenCut();
    onLayout?.(event);
  };
  const handleContentSize = (width: number, height: number) => {
    measured.current.content = height;
    flashWhenCut();
    onContentSizeChange?.(width, height);
  };
  // 시트에 자기를 알린다(#4612): 맨 위일 때만 시트가 본문 끌기를 가져가고, 시트가 끌기를 쥐는 동안은 스크롤을 얼린다. 크기(레이아웃·내용
  // 크기)도 함께 알린다 — 내용이 뷰포트를 넘치면 본문은 시작 응답자를 잡지 않는다(스크롤을 죽이지 않으려고, `claimsSheetTouchStart`).
  const sheetScroll = usePageSheetScrollProps({
    onScroll,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onLayout: handleLayout,
    onContentSizeChange: handleContentSize,
    scrollEnabled,
  });
  return (
    <ScrollView
      ref={ref}
      showsVerticalScrollIndicator
      indicatorStyle={scheme === 'light' ? 'black' : 'white'}
      keyboardShouldPersistTaps="handled"
      testID={testID}
      {...sheetScroll}
      {...scroll}
      // 호출자의 몸 스타일은 기본(가로 여백·위 여백·gap)과 키보드를 아는 바닥 여백 **위에 얹는다** — 덮어쓰지 않는다. 카드가 스스로
      // 가로 여백을 지는 몸(지시 기기 패널)은 `paddingHorizontal: 0` 만 얹어 위·바닥 여백과 키보드 처리는 그대로 받는다.
      contentContainerStyle={[styles.scrollContent, {paddingBottom: bottom}, contentContainerStyle]}>
      {children}
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    label: {
      fontSize: font.label,
      fontWeight: '600',
      color: color.textMuted,
      paddingHorizontal: space.xs,
    },
    group: {gap: space.sm},
    card: {
      borderRadius: ds2Radius.card,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: cardRing(color),
      overflow: 'hidden',
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      // 글자색에 12% 를 얹는다 — 스킴의 `border` 는 카드 채움과 몇 단 차이라 카드 위에서 안 보인다.
      backgroundColor: `${color.text}${SHEET.dividerAlpha}`,
    },
    item: {
      backgroundColor: color.surface,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderRightWidth: StyleSheet.hairlineWidth,
      borderColor: cardRing(color),
      overflow: 'hidden',
    },
    itemTop: {
      borderTopLeftRadius: ds2Radius.card,
      borderTopRightRadius: ds2Radius.card,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    itemBottom: {
      borderBottomLeftRadius: ds2Radius.card,
      borderBottomRightRadius: ds2Radius.card,
      borderBottomWidth: StyleSheet.hairlineWidth,
    },
    row: {
      minHeight: SHEET.rowMinHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: space.md,
    },
    rowPressed: {backgroundColor: color.surfacePressed},
    rowDisabled: {opacity: 0.55},
    // 아이콘 칸 22 + 오른쪽 8 + 행의 gap 8 = 글자까지 16(`SHEET.iconGap`).
    rowLead: {
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: space.sm,
    },
    rowIcon: {
      width: SHEET_ICON_SIZE.copy,
      height: SHEET_ICON_SIZE.copy,
      tintColor: color.textMuted,
    },
    statusIcon: {
      width: CONV_ICON_SIZE.bell,
      height: CONV_ICON_SIZE.bell,
      // 줄 끝의 다른 글리프(셰브론·복사)와 같은 아이콘 색 — 상태는 제목 글자(「알림 켜짐/꺼짐」)와 모양(빗금)이 말한다(#5776 검수 M1).
      tintColor: color.icon,
    },
    rowEmoji: {fontSize: font.heading, lineHeight: line.heading, textAlign: 'center'},
    rowText: {flex: 1},
    choiceTitleLine: {flexDirection: 'row', alignItems: 'baseline', gap: space.xs},
    choiceTitle: {flexShrink: 1},
    rowTitleLine: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space.sm},
    rowTitle: {fontSize: font.body, lineHeight: line.body, color: color.text},
    rowTitleAgent: {color: color.agent},
    rowTitleDanger: {color: color.danger, fontWeight: '600'},
    // 라디오 행(`ChoiceRow`): 고른 줄은 강조색 + 굵게(✓ 와 함께 세 신호).
    rowTitleSelected: {color: color.accentText, fontWeight: '600'},
    rowTop: {alignItems: 'flex-start'},
    choiceLead: {
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: space.sm,
    },
    // 앞 칸은 제목 한 줄 높이라(`rowTop` 과 함께) 점이 설명 줄이 붙은 행에서도 제목 첫 줄 옆에 선다.
    choiceLeadFirstLine: {height: line.body},
    choiceCheckSlot: {
      width: SHEET_ICON_SIZE.check,
      height: SHEET_ICON_SIZE.check,
      alignItems: 'center',
      justifyContent: 'center',
    },
    choiceCheck: {
      width: SHEET_ICON_SIZE.check,
      height: SHEET_ICON_SIZE.check,
      tintColor: color.accentText,
    },
    rowDetail: {
      marginTop: space.xs,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
    rowDetailWarn: {
      color: color.warn,
    },
    rowValue: {
      flexShrink: 1,
      maxWidth: '50%',
      textAlign: 'right',
      fontSize: font.body,
      color: color.textMuted,
    },
    // 큰 글씨에서 제목 아래로 내려온 값 — 오른쪽 상한도 말줄임도 없이 한 줄 전체를 쓴다.
    rowValueStacked: {
      marginTop: space.xs,
      fontSize: font.body,
      color: color.textMuted,
    },
    chevron: {
      width: SHEET_ICON_SIZE.chevron,
      height: SHEET_ICON_SIZE.chevron,
      tintColor: color.icon,
    },
    expand: {
      width: HOME_ICON_SIZE.down,
      height: HOME_ICON_SIZE.down,
      tintColor: color.icon,
    },
    copy: {
      width: SHEET_ICON_SIZE.copy,
      height: SHEET_ICON_SIZE.copy,
      tintColor: color.icon,
    },
    pill: {
      minHeight: SHEET.pillMinHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      paddingHorizontal: space.lg,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: color.textFaint,
    },
    pillIcon: {
      width: SHEET_ICON_SIZE.copy,
      height: SHEET_ICON_SIZE.copy,
      tintColor: color.icon,
    },
    pillInput: {
      flex: 1,
      paddingVertical: space.sm,
      fontSize: font.body,
      color: color.text,
    },
    tileRow: {flexDirection: 'row', gap: space.sm},
    tile: {
      flex: 1,
      minHeight: SHEET.tileMinHeight,
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.sm,
      paddingVertical: space.sm,
      borderRadius: ds2Radius.card,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: cardRing(color),
    },
    tilePressed: {backgroundColor: color.surfacePressed},
    tileIcon: {
      width: SHEET_ICON_SIZE.copy,
      height: SHEET_ICON_SIZE.copy,
      tintColor: color.text,
    },
    tileLabel: {fontSize: font.label, fontWeight: '600', color: color.text},
    confirmBody: {
      gap: space.sm,
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: space.md,
    },
    confirmHeadline: {fontSize: font.body, color: color.text, fontWeight: '700'},
    confirmDetail: {fontSize: font.label, color: color.textMuted, lineHeight: line.label},
    // 높이만 재는 숨은 사본 — 같은 폭의 겹친 층이라 레이아웃 높이를 더하지 않는다.
    reserveCopy: {position: 'absolute', top: 0, left: 0, right: 0, opacity: 0},
    confirmError: {fontSize: font.label, color: color.danger, lineHeight: line.label},
    confirmRow: {flexDirection: 'row', gap: space.sm},
    secondary: {
      flex: 1,
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      // r6-M2: 라벨이 테두리에 붙지 않게 가로 여백을 준다(큰 글씨에서 두 줄이 될 때).
      paddingHorizontal: space.sm,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: controlLook(color).line,
      backgroundColor: controlLook(color).fill,
    },
    // r6-M2: `Sentence`(hangul-word)라 AX5 에서 「채널 나 / 가기」가 아니라 「채널 / 나가기」로 어절 단위로 접는다.
    secondaryLabel: {fontSize: font.label, color: color.text, fontWeight: '600', textAlign: 'center'},
    destructive: {
      flex: 1,
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: space.sm,
      borderRadius: radius.pill,
      backgroundColor: color.dangerFill,
    },
    // 채움과 낱말이 함께 흐려져도 낱말 대비 3:1 을 지킨다(`DangerButton` 의 잠김과 같은 값).
    destructiveLocked: {opacity: DANGER_DISABLED_OPACITY},
    destructiveLabel: {fontSize: font.label, color: color.onDangerFill, fontWeight: '600', textAlign: 'center'},
    confirmPressed: {opacity: 0.6},
    // 판 안의 확인(`inMenu`): 여백은 메뉴 줄의 글자 열(`space.lg`)에 맞춘다.
    menuBody: {gap: space.xs, paddingHorizontal: space.lg, paddingTop: space.lg},
    menuRow: {paddingHorizontal: space.md, paddingBottom: space.md},
    menuStack: {flexDirection: 'column'},
    pair: {flexDirection: 'row', gap: space.sm},
    // 한쪽 낱말만 두 줄로 접혀도(「Request changes」) 두 단추의 가운데가 맞는다.
    pairHalf: {flex: 1, alignSelf: 'center'},
    menuStackButton: {flex: 0, paddingVertical: space.sm},
    // 제 글자 폭에서 시작해 남는 자리만 나눈다.
    menuNaturalButton: {flex: 0, flexGrow: 1, flexShrink: 1},
    scrollContent: {
      paddingHorizontal: SAFE_GUTTER,
      // 머리 줄 아래 숨 쉴 틈 — 원 아래 끝에서 첫 내용까지 6 + 12 = 18(`SHEET.bodyTop`).
      paddingTop: SHEET.bodyTop,
      gap: space.lg,
    },
  });
