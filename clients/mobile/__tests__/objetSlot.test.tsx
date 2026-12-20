// 오브제 자리 — 폰 (#6726). 웹 짝은 clients/web/src/design/objet/.
//
// jest 는 레이아웃을 돌리지 않는다. 그래서 「그림이 있든 없든 둘레가 0px 움직인다」를 자리가 잡는 크기의
// 출처로 잰다: 자리 상자의 크기는 크기 단의 고정값뿐이고, 그림은 상자를 채우는 절대 위치 층에만 서며,
// 같은 장을 빈 자리 / 그림 자리로 그렸을 때 둘레 노드의 스타일이 한 글자도 다르지 않다.
// 빨강이 되는 경우: 상자 크기를 그림에 맡기거나(크기 단 스타일을 빼면), 그림 층이 절대 위치가 아니거나,
// 빈 자리에 무엇이든 그리거나, 기본에서 낭독에 드러나거나, 그림 목록과 코어 표가 어긋나면.
// 실린 그림(#6727)의 층 · 색 · 래스터는 objetArtRaster.test.tsx 가 잰다.
import {render, screen} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {
  OBJET_NAMES,
  OBJET_SIDE_PX,
  objetHasArt,
  type ObjetName,
  type ObjetSize,
} from '@momo/core/design/objets';

import {FixedScheme} from '../src/design/theme';
import {OBJET_ART} from '../src/design/objet/objetArt';
import {ObjetFrame, ObjetSlot} from '../src/design/objet/ObjetSlot';

const SIZES: ObjetSize[] = ['large', 'medium', 'small'];
const HIDDEN = {includeHiddenElements: true} as const;
const sizes = StyleSheet.create({big: {width: 440, height: 440}});

function wrap(node: React.ReactElement) {
  return <FixedScheme scheme="light">{node}</FixedScheme>;
}

describe('오브제 자리 (폰)', () => {
  it('그림 층이 없는 자리는 크기 단 그대로의 빈 자리다: 자식 0', () => {
    // #6727 부터 표의 스무 이름이 모두 그림을 싣는다. 그래서 빈 자리 계약은 그림 층 없이 세운 틀로 같은 이름 × 크기를
    // 전수로 잰다(표 · 목록이 어긋날 때 ObjetSlot 이 이 틀로 떨어지는 길은 objetSlotArt.test.tsx 가 잰다).
    let checked = 0;
    for (const name of OBJET_NAMES) {
      for (const size of SIZES) {
        checked += 1;
        const view = render(wrap(<ObjetFrame name={name} size={size} art={null} />));
        const box = screen.getByTestId(`objet-${name}`, HIDDEN);
        const style = StyleSheet.flatten(box.props.style);
        expect({name, size, width: style.width, height: style.height}).toEqual({
          name,
          size,
          width: OBJET_SIDE_PX[size],
          height: OBJET_SIDE_PX[size],
        });
        expect(style.overflow).toBe('hidden');
        expect(box.children).toHaveLength(0);
        expect(screen.queryByTestId(`objet-${name}-art`, HIDDEN)).toBeNull();
        expect(view.toJSON()).not.toBeNull();
        view.unmount();
      }
    }
    expect(checked).toBe(OBJET_NAMES.length * SIZES.length);
  });

  it('기본은 장식이라 VoiceOver 가 읽지 않는다', () => {
    render(wrap(<ObjetSlot name="bell" size="large" />));
    const box = screen.getByTestId('objet-bell', HIDDEN);
    expect(box.props.accessible).toBe(false);
    expect(box.props.accessibilityElementsHidden).toBe(true);
    expect(box.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(box.props.accessibilityLabel).toBeUndefined();
    expect(screen.queryByTestId('objet-bell')).toBeNull();
  });

  it('이름을 주면 그림으로 읽힌다(옆에 글이 없는 자리)', () => {
    render(wrap(<ObjetSlot name="bell" size="medium" label="알림" />));
    const box = screen.getByTestId('objet-bell');
    expect(box.props.accessible).toBe(true);
    expect(box.props.accessibilityRole).toBe('image');
    expect(box.props.accessibilityLabel).toBe('알림');
    expect(box.props.accessibilityElementsHidden).toBe(false);

    render(wrap(<ObjetSlot name="flag" size="small" label="  " />));
    expect(screen.getByTestId('objet-flag', HIDDEN).props.accessible).toBe(false);
  });

  it('그림은 상자를 채우는 절대 위치 층에 서고, 둘레의 스타일은 빈 자리와 한 글자도 다르지 않다', () => {
    function page(art: React.ReactNode) {
      return wrap(
        <View testID="page">
          <ObjetFrame name="palette" size="large" art={art} />
          <Text testID="title">제목 한 줄</Text>
          <Text testID="copy">설명 한 줄이 여기에 서요.</Text>
          <View testID="button" />
        </View>,
      );
    }
    const probe = (id: string) => StyleSheet.flatten(screen.getByTestId(id, HIDDEN).props.style) ?? {};

    const a = render(page(null));
    const emptyBox = probe('objet-palette');
    const emptyAround = ['page', 'title', 'copy', 'button'].map(probe);
    a.unmount();

    // 자리보다 훨씬 큰 그림. 자리가 막지 못하면 상자를 키운다.
    render(page(<View testID="big" style={sizes.big} />));
    expect(probe('objet-palette')).toEqual(emptyBox);
    expect(['page', 'title', 'copy', 'button'].map(probe)).toEqual(emptyAround);
    const layer = probe('objet-palette-art');
    expect(layer).toEqual(StyleSheet.flatten(StyleSheet.absoluteFill));
    expect(layer.position).toBe('absolute');
  });

  it('그림 목록은 코어 표에서 그림이 있다고 한 이름과 정확히 같다', () => {
    const listed = Object.keys(OBJET_ART).sort();
    const flagged = OBJET_NAMES.filter(name => objetHasArt(name)).sort();
    expect(listed).toEqual(flagged);
  });

  it('표에 없는 이름은 타입 오류다', () => {
    // @ts-expect-error 표에 없는 이름은 부를 수 없다.
    const bad = <ObjetSlot name="not-an-objet" size="large" />;
    // @ts-expect-error 크기 단은 셋뿐이다.
    const badSize = <ObjetSlot name="orbit" size="huge" />;
    const ok: ObjetName = 'terminal-window';
    expect([bad, badSize, ok]).toHaveLength(3);
  });
});
