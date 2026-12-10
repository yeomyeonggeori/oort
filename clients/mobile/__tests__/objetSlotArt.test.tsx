// 오브제 자리 — 폰 (#6726): 그림이 들어오면 화면 코드를 고치지 않고 선다.
//
// 그림 목록과 코어 표를 이 파일 안에서만 바꿔(그림 실은 칸을 흉내 낸다) 같은 <ObjetSlot name size />가
// 그림을 세우는지, 그림이 자리 크기와 지금 팔레트의 색 셋을 받는지 잰다.
// 빨강이 되는 경우: 자리가 목록을 보지 않거나, 표가 거짓인데도 그림을 세우거나, 색을 팔레트가 아닌 곳에서 주면.
import {render, screen} from '@testing-library/react-native';
import React from 'react';

import {FixedScheme, type ColorScheme} from '../src/design/theme';
import {darkPalette, lightPalette} from '../src/design/tokens';
import type {ObjetArtProps} from '../src/design/objet/objetArt';
import {ObjetSlot} from '../src/design/objet/ObjetSlot';

jest.mock('@momo/core/design/objets', () => {
  const actual = jest.requireActual('@momo/core/design/objets');
  return {...actual, objetHasArt: (name: string) => name === 'orbit' || name === 'flag'};
});

jest.mock('../src/design/objet/objetArt', () => {
  const {Text: MockText} = jest.requireActual('react-native');
  const art =
    (id: string) =>
    ({side, ink, paper, accent}: ObjetArtProps) =>
      <MockText testID={`art-${id}`}>{JSON.stringify({side, ink, paper, accent})}</MockText>;
  // bell 은 표가 거짓인데 목록에만 있는 그림: 세우지 않는다.
  return {OBJET_ART: {orbit: art('orbit'), bell: art('bell')}};
});

const HIDDEN = {includeHiddenElements: true} as const;

function wrap(node: React.ReactElement, scheme: ColorScheme) {
  return <FixedScheme scheme={scheme}>{node}</FixedScheme>;
}

describe('오브제 자리 — 그림이 들어온 뒤 (폰)', () => {
  it.each([
    ['light', lightPalette],
    ['dark', darkPalette],
  ] as const)('표가 참이고 목록에 그림이 있으면 그림이 크기와 팔레트 색을 받아 선다 (%s)', (scheme, palette) => {
    render(wrap(<ObjetSlot name="orbit" size="medium" />, scheme));
    const art = screen.getByTestId('art-orbit', HIDDEN);
    expect(JSON.parse(String(art.props.children))).toEqual({
      side: 56,
      ink: palette.text,
      paper: palette.surface,
      accent: palette.accent,
    });
    expect(screen.getByTestId('objet-orbit-art', HIDDEN)).toBeTruthy();
  });

  it('밝게 · 어둡게의 선 색이 다르다(팔레트를 따라간다)', () => {
    expect(lightPalette.text).not.toBe(darkPalette.text);
  });

  it('표가 참이어도 목록에 그림이 없으면 빈 자리다', () => {
    render(wrap(<ObjetSlot name="flag" size="large" />, 'light'));
    expect(screen.getByTestId('objet-flag', HIDDEN).children).toHaveLength(0);
  });

  it('목록에 그림이 있어도 표가 거짓이면 빈 자리다', () => {
    render(wrap(<ObjetSlot name="bell" size="large" />, 'light'));
    expect(screen.getByTestId('objet-bell', HIDDEN).children).toHaveLength(0);
    expect(screen.queryByTestId('art-bell', HIDDEN)).toBeNull();
  });
});
