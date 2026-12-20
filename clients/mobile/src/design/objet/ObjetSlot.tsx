import React from 'react';
import {StyleSheet, View} from 'react-native';
import {
  OBJET_SIDE_PX,
  objetHasArt,
  type ObjetName,
  type ObjetSize,
} from '@momo/core/design/objets';

import {usePalette} from '../theme';
import {OBJET_ART} from './objetArt';

// =============================================================================
// 오브제 자리 — 폰 (#6726). 웹 `design/objet/ObjetSlot`의 짝이다. 화면은 이름과 크기 단으로 부른다:
//
//   <ObjetSlot name="bell" size="large" />
//
// - 자리는 늘 정해진 크기(큰 96 · 중간 56 · 작은 32, 코어 OBJET_SIDE_PX)의 정사각이다. 그림은 자리를
//   채우는 절대 위치 층에 서서 자리 크기를 바꾸지 못한다. 그래서 그림이 있든 없든 둘레 글 · 단추가 같은 자리에 선다.
// - 그림이 없는 이름은 빈 자리다. 깨진 그림 · 자리 표시 무늬 · 글자를 그리지 않는다.
// - 기본은 장식이다(VoiceOver가 읽지 않음). 옆에 글이 없는 자리에서만 `label`을 줘서 그림으로 읽게 한다.
// - 그림의 색은 지금 팔레트(글자색 · 면색 · 신호색)에서 내려 준다. 이 부품에는 색 값이 없다.
// - 그림을 더하는 법은 `objetArt.ts` 머리에 있다.
// =============================================================================

const sides = StyleSheet.create({
  large: {width: OBJET_SIDE_PX.large, height: OBJET_SIDE_PX.large},
  medium: {width: OBJET_SIDE_PX.medium, height: OBJET_SIDE_PX.medium},
  small: {width: OBJET_SIDE_PX.small, height: OBJET_SIDE_PX.small},
});

// 색이 없는 틀 스타일뿐이라 스킴마다 다시 만들 것이 없다(색은 그림에 팔레트로 넘긴다). 그래서 팩토리가 아닌
// 상수로 두되, 색을 담는 `styles` 한 벌과 헷갈리지 않게 이름을 따로 둔다(다른 폰 부품의 `layout` · `inset`과 같은 꼴).
const frame = StyleSheet.create({
  box: {flexShrink: 0, overflow: 'hidden'},
});

interface ObjetSlotProps {
  name: ObjetName;
  size: ObjetSize;
  /** 옆에 글이 없는 자리에서만 준다. 주면 그림으로 읽히고, 없으면 장식이다. */
  label?: string;
}

/** 자리의 틀. 그림 노드를 직접 받는다(ObjetSlot이 이름으로 찾아 넘긴다). */
export function ObjetFrame({
  name,
  size,
  label,
  art,
}: ObjetSlotProps & {art?: React.ReactNode}) {
  const spoken = label !== undefined && label.trim() !== '' ? label : undefined;
  const hasArt = art !== undefined && art !== null && art !== false;
  return (
    <View
      testID={`objet-${name}`}
      pointerEvents="none"
      style={[frame.box, sides[size]]}
      accessible={spoken !== undefined}
      accessibilityRole={spoken !== undefined ? 'image' : undefined}
      accessibilityLabel={spoken}
      accessibilityElementsHidden={spoken === undefined}
      importantForAccessibility={spoken !== undefined ? 'yes' : 'no-hide-descendants'}>
      {hasArt ? (
        <View testID={`objet-${name}-art`} style={StyleSheet.absoluteFill}>
          {art}
        </View>
      ) : null}
    </View>
  );
}

/** 이름으로 부르는 오브제 자리. 그 이름의 그림이 없으면 같은 크기의 빈 자리로 선다. */
export function ObjetSlot({name, size, label}: ObjetSlotProps) {
  const palette = usePalette();
  const Art = objetHasArt(name) ? OBJET_ART[name] : undefined;
  return (
    <ObjetFrame
      name={name}
      size={size}
      label={label}
      art={
        Art ? (
          <Art
            side={OBJET_SIDE_PX[size]}
            size={size}
            ink={palette.text}
            paper={palette.surface}
            accent={palette.accent}
          />
        ) : null
      }
    />
  );
}
