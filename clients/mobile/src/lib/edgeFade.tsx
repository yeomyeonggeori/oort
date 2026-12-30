import {requireNativeViewManager, requireOptionalNativeModule} from 'expo-modules-core';
import React, {forwardRef, useImperativeHandle, useState} from 'react';
import {View, type ViewProps} from 'react-native';

// =============================================================================
// 굴러가는 내용의 잘리는 끝이 옅어지는 그릇 (#8126). 배경색으로 덮지 않고 내용 자체를 옅게 하므로(`modules/momo-edge-fade-native`) 뒤가 흐린 홈이든
// 고른 사진이든 이음새가 없다. 여기서는 얼마나 굴렸는지로 길이만 정한다: 끝에 닿아 있으면 옅어지지 않는다.
//
// 이 부품이 없는 옛 빌드에서는 옅어지지 않을 뿐 그대로 선다.
// =============================================================================

interface Edges {
  topFade: number;
  bottomFade: number;
}

interface Cutout {
  holeX: number;
  holeY: number;
  holeRadius: number;
}

type MaskedProps = ViewProps & Partial<Edges> & Partial<Cutout>;

const Fading: React.ComponentType<MaskedProps> =
  requireOptionalNativeModule('MomoEdgeFadeNative') === null
    ? (View as unknown as React.ComponentType<MaskedProps>)
    : requireNativeViewManager<MaskedProps>('MomoEdgeFadeNative');

const NONE: Edges = {topFade: 0, bottomFade: 0};

export interface EdgeFadeHandle {
  /** 굴린 거리 · 내용의 높이 · 보이는 높이. */
  follow: (scrolled: number, content: number, room: number) => void;
}

/** 굴릴 때 다시 그리는 것은 이 그릇뿐이다(`children` 은 그대로 지나간다). */
export const EdgeFade = forwardRef<EdgeFadeHandle, {length: number; style?: ViewProps['style']; children: React.ReactNode}>(
  function EdgeFadeView({length, style, children}, ref) {
    const [edges, setEdges] = useState(NONE);
    useImperativeHandle(
      ref,
      () => ({
        follow: (scrolled, content, room) => {
          const within = (left: number) => (content > room + 1 ? Math.round(Math.min(length, Math.max(0, left))) : 0);
          const next = {topFade: within(scrolled), bottomFade: within(content - room - scrolled)};
          setEdges(now => (now.topFade === next.topFade && now.bottomFade === next.bottomFade ? now : next));
        },
      }),
      [length],
    );
    return (
      <Fading {...edges} style={style}>
        {children}
      </Fading>
    );
  },
);

/** 원 모양 자리만큼 안쪽을 투명하게 파내는 그릇(#8126). 바탕색 테두리를 그리지 않으므로 뒤가 어떤 바닥이어도 이음새가 없다. */
export function CircleCutout({x, y, radius, style, testID, children}: {
  x: number;
  y: number;
  radius: number;
  style?: ViewProps['style'];
  testID?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Fading holeX={x} holeY={y} holeRadius={radius} style={style} testID={testID}>
      {children}
    </Fading>
  );
}
