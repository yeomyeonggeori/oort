import React from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {HEADER_CELL_COUNT_MAX_SCALE} from './atoms';
import {GlassSurface} from './glass';
import {CONV_ICONS, type ConvIconName} from './icons';
import {usePalette, useStyles} from './theme';
import {ds2Radius, font, slopTo, space, type Palette} from './tokens';
import {formatHuddleCount, HEADER_PARTS} from './headerParts';

// =============================================================================
// 머리 오른쪽의 단추 묶음 — 폰 대화 · 스레드 머리의 **한 부품** (#6423, 시안 19 U9-1 · U9-7 · 정할 것 29).
//
//   단추가 하나면 **원**(지름 `circle`), 둘 이상이면 **알약 하나**(칸 44 · 높이 `circle`, 칸 사이 가름선 없음 — 정할 것 22).
//   차례는 부르는 쪽이 정한다(대화 머리: 허들 → 찾기 → ⋮, 스레드 머리: 따라가기 하나). 넷이 서는 화면은 지금 없다 — 생기면 셋째부터
//   ⋮ 시트로 보내는 것이 규칙(시안 U9-7)이고 이 부품은 칸 수를 막지 않는다.
//
// 만드는 길에서 지킨 것:
//   · **칸마다 따로 눌리고 따로 읽힌다.** 묶음 껍데기는 `accessible` 이 아니다 — 껍데기가 낭독 요소가 되면 iOS 가 칸을 한 덩어리로 접는다.
//   · **누르는 자리 44 × 44 를 칸 자신이 진다.** 유리 면(높이 `circle`)은 칸 줄 **안쪽의** 바탕 층이지 부모가 아니다 — `hitSlop` 은 부모 경계를 넘지 못해서
//     (RN 문서, `features/conversation/ConversationHeader` 의 `BANNER_SLOP` 주석과 같은 사정) 알약이 부모면 칸이 면의 높이에서 멈춘다. 원 하나일 때는 `hitSlop` 이 모자란 몫을 채운다.
//   · 눌리면 **그 칸 안에만** 둥근 눌림 면이 선다(원일 때는 옛 테두리 색).
//   · 허들이 열렸지만 내가 안 들어갔을 때(`live`)는 칸 안쪽에 초록 바탕 + 작은 인원 수(U9-2). 색만으로 말하지 않도록 수가 같이 선다.
// =============================================================================

/** 묶음의 칸 하나. */
export interface HeaderAction {
  /** 안정된 키 — 칸 수가 바뀌어도 같은 칸이 같은 자리를 지킨다. */
  key: string;
  /** 누르는 단추의 testID. 원 하나일 때 유리는 `${testID}-glass` 다. */
  testID: string;
  /** 낭독 이름 — 행동이다(「허들 참가」 · 「검색」). 글은 부르는 쪽이 사전에서 준다. */
  label: string;
  icon: ConvIconName;
  onPress: () => void;
  /** 낭독 값(지금 상태). 이름은 행동, 값은 상태다(예: 「3명 통화 중」). */
  value?: string;
  /** 허들이 열렸고 내가 안 들어갔다 — 초록 바탕 + 작은 수. */
  live?: {count: number};
  /** 아이콘을 낮춘다(꺼진 상태를 말하는 아이콘, 예: 따라가기 꺼짐). */
  dim?: boolean;
  /** 요청이 나가 있다. 흐리게 하지 않고 낭독으로만 알린다. */
  busy?: boolean;
  /** 다시 확인 중 등 잠깐 누름만 막는다(#6545). 자리 · 모양은 유지하고 눌림 면 · 호출만 막는다. */
  disabled?: boolean;
  iconTestID?: string;
}

function actionAccessibilityState(action: Pick<HeaderAction, 'busy' | 'disabled'>) {
  if (action.busy === undefined && action.disabled === undefined) return undefined;
  return {
    ...(action.busy !== undefined ? {busy: action.busy} : {}),
    ...(action.disabled !== undefined ? {disabled: action.disabled} : {}),
  };
}

/** 원이 누르는 자리(44)보다 작을 때 한 변에 모자란 몫. */
const CIRCLE_SLOP = slopTo(HEADER_PARTS.circle);

export function HeaderActionGroup({
  actions,
  testID = 'conversation-header-group',
}: {
  actions: readonly HeaderAction[];
  /** 묶음(둘 이상일 때) 유리 면의 testID 뿌리. */
  testID?: string;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  if (actions.length === 0) return null;

  if (actions.length === 1) {
    // 원 하나 — 옛 머리의 원과 한 픽셀도 다르지 않다(스레드 머리의 따라가기).
    const only = actions[0];
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={only.label}
        accessibilityValue={only.value === undefined ? undefined : {text: only.value}}
        accessibilityState={actionAccessibilityState(only)}
        disabled={only.disabled}
        onPress={only.disabled ? undefined : only.onPress}
        hitSlop={CIRCLE_SLOP}
        style={({pressed}) => [styles.circle, pressed && !only.disabled && styles.circlePressed]}
        testID={only.testID}>
        <GlassSurface radius={HEADER_PARTS.circle / 2} style={StyleSheet.absoluteFill} testID={`${only.testID}-glass`} />
        {only.live !== undefined ? (
          <>
            <View pointerEvents="none" style={[styles.cellFill, styles.cellLive]} testID={`${only.testID}-fill`} />
            <View pointerEvents="none" style={styles.cellBody}>
              <Image
                source={CONV_ICONS[only.icon]}
                style={[LIVE_ICON_BOX, {tintColor: palette.ok}]}
                testID={only.iconTestID}
              />
              <Text
                style={styles.liveCount}
                numberOfLines={1}
                maxFontSizeMultiplier={HEADER_CELL_COUNT_MAX_SCALE}
                testID={`${only.testID}-count`}>
                {formatHuddleCount(only.live.count)}
              </Text>
            </View>
          </>
        ) : (
          <Image
            source={CONV_ICONS[only.icon]}
            style={[ICON_BOX, {tintColor: only.dim ? palette.textMuted : palette.text}]}
            testID={only.iconTestID}
          />
        )}
      </Pressable>
    );
  }

  return (
    <View pointerEvents="box-none" style={styles.group} testID={testID}>
      {/* 유리 면은 칸 줄 안쪽의 바탕 층이다 — 부모가 아니라서 칸이 44 를 지킨다. */}
      <View pointerEvents="none" style={styles.face} testID={`${testID}-face`}>
        <GlassSurface radius={HEADER_PARTS.circle / 2} style={StyleSheet.absoluteFill} testID={`${testID}-glass`} />
      </View>
      {actions.map(action => (
        <Pressable
          key={action.key}
          accessibilityRole="button"
          accessibilityLabel={action.label}
          accessibilityValue={action.value === undefined ? undefined : {text: action.value}}
          accessibilityState={actionAccessibilityState(action)}
          disabled={action.disabled}
          onPress={action.disabled ? undefined : action.onPress}
          style={styles.cell}
          testID={action.testID}>
          {({pressed}) => (
            <>
              {/* 눌림과 초록 바탕은 칸 **안쪽의** 둥근 면이다 — 칸 44 의 가장자리까지 번지지 않는다. */}
              {(pressed && !action.disabled) || action.live !== undefined ? (
                <View
                  pointerEvents="none"
                  style={[styles.cellFill, action.live !== undefined ? styles.cellLive : styles.cellPressed]}
                  testID={`${action.testID}-fill`}
                />
              ) : null}
              <View pointerEvents="none" style={styles.cellBody}>
                <Image
                  source={CONV_ICONS[action.icon]}
                  style={[
                    action.live !== undefined ? LIVE_ICON_BOX : ICON_BOX,
                    {tintColor: action.live !== undefined ? palette.ok : action.dim ? palette.textMuted : palette.text},
                  ]}
                  testID={action.iconTestID}
                />
                {action.live !== undefined ? (
                  <Text
                    style={styles.liveCount}
                    numberOfLines={1}
                    maxFontSizeMultiplier={HEADER_CELL_COUNT_MAX_SCALE}
                    testID={`${action.testID}-count`}>
                    {formatHuddleCount(action.live.count)}
                  </Text>
                ) : null}
              </View>
            </>
          )}
        </Pressable>
      ))}
    </View>
  );
}

const ICON_BOX = {width: HEADER_PARTS.glyph, height: HEADER_PARTS.glyph} as const;
const LIVE_ICON_BOX = {width: HEADER_PARTS.liveGlyph, height: HEADER_PARTS.liveGlyph} as const;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 원 하나 — `ConversationHeader` 의 옛 `circle` 과 같은 값이다.
    circle: {
      width: HEADER_PARTS.circle,
      height: HEADER_PARTS.circle,
      borderRadius: ds2Radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationRest,
    },
    circlePressed: {borderColor: color.textFaint},
    // 묶음 — 칸 줄은 누르는 자리의 높이, 유리 면은 그 안쪽의 원 높이.
    group: {flexDirection: 'row', alignItems: 'center', height: HEADER_PARTS.cellHeight},
    face: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: HEADER_PARTS.faceInset,
      bottom: HEADER_PARTS.faceInset,
      borderRadius: ds2Radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationRest,
    },
    cell: {
      width: HEADER_PARTS.groupCell,
      height: HEADER_PARTS.cellHeight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cellFill: {
      position: 'absolute',
      width: HEADER_PARTS.cellFillW,
      height: HEADER_PARTS.cellFillH,
      borderRadius: ds2Radius.pill,
    },
    cellPressed: {backgroundColor: color.surfaceMuted},
    cellLive: {backgroundColor: color.okSurface},
    cellBody: {flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs / 2},
    liveCount: {fontSize: font.meta, fontWeight: '700', color: color.ok},
  });

