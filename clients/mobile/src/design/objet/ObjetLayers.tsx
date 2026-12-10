import React from 'react';
import {Image, StyleSheet, View} from 'react-native';
import type {ObjetName} from '@momo/core/design/objets';

import type {ObjetArtProps} from './objetArt';
import {OBJET_LAYERS, OBJET_RASTER} from './objetArt.generated';

// =============================================================================
// 오브제 그림 — 폰 (#6727). 웹 `design/objet/ObjetDrawing`의 짝이다. 오브제 스무 개를 이 부품 하나가 그린다.
//
// 폰에는 SVG를 그릴 길이 없어서, 원본(docs/brand/objets/)에서 떠낸 층 래스터(objetArt.generated.ts, 옮겨 담은
// 그림을 생성기가 뜬 것)를 겹친다. 래스터 한 장은 알파만 있는 층 셋(종이 · 포인트 · 잉크)을 옆으로 이은 띠고,
// 층마다 자리 크기의 창으로 제 칸만 보이게 한 뒤 `tintColor`로 지금 팔레트 색(면색 · 신호색 · 글자색)을 입힌다.
// 그래서 밝게 · 어둡게 · 사용자 테마를 따라가고, 이 파일과 래스터에 색 값은 없다. 크기 단마다 선 굵기가 달라
// (큰 2 · 중간 2.2 · 작은 2.8) 래스터도 크기 단마다 한 장이다.
// =============================================================================

const clip = StyleSheet.create({
  layer: {overflow: 'hidden'},
});

/** 이름 하나의 층 셋. 자리(ObjetSlot)가 크기 · 낭독을 맡고, 이 부품은 상자를 채우기만 한다. */
export function ObjetLayers({
  name,
  size,
  side,
  ink,
  paper,
  accent,
}: ObjetArtProps & {name: ObjetName}): React.JSX.Element {
  const tint = {paper, accent, ink};
  return (
    <>
      {OBJET_LAYERS.map((layer, index) => (
        <View key={layer} testID={`objet-${name}-layer-${layer}`} style={[StyleSheet.absoluteFill, clip.layer]}>
          <Image
            source={OBJET_RASTER[name][size]}
            resizeMode="stretch"
            style={{
              width: side * OBJET_LAYERS.length,
              height: side,
              marginLeft: -index * side,
              tintColor: tint[layer],
            }}
          />
        </View>
      ))}
    </>
  );
}
