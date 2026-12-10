// 오브제 첫 묶음 — 폰 (#6727). 웹 짝은 clients/web/src/design/objet/ObjetDrawing.test.tsx · objetArt.source.test.ts.
//
// 폰 그림은 원본(docs/brand/objets/)에서 생성기(clients/web/scripts/objets.mjs)가 떠낸 층 래스터다. 이 파일이 지키는 것:
//   1. 원본 ↔ 래스터: 목록(art/manifest.json)이 적은 원본 SVG 의 sha256 이 지금 원본과 같고, 래스터 파일의 sha256 ·
//      픽셀 크기(IHDR)가 목록과 같다. 원본을 한 글자라도 바꾸고 다시 만들지 않으면 빨갛다.
//   2. 크기 단마다 선 굵기가 목록(catalog.json sizes)과 같다.
//   3. 이름 스무 개가 코어 이름표 · 래스터 목록과 같다.
//   4. 자리에 서면 층 셋(종이 → 포인트 → 잉크)이 차례대로 서고, 층마다 지금 팔레트 색(면색 · 신호색 · 글자색)을
//      tintColor 로 받는다 — 밝게 · 어둡게 · 사용자 테마(카탈로그 테마) 모두. 기본은 낭독에서 빠진다.
// 빨강이 되는 경우: 원본만 고치고 다시 만들지 않거나, 층 차례 · 띠의 칸을 바꾸거나, 색을 팔레트가 아닌 곳에서 주면.
import {render, screen} from '@testing-library/react-native';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {Image, StyleSheet} from 'react-native';
import {
  OBJET_NAMES,
  OBJET_SIDE_PX,
  type ObjetName,
  type ObjetSize,
} from '@momo/core/design/objets';

import type {ThemeRef} from '@momo/core/design/themeResolve';

import {FixedScheme, usePalette, type ColorScheme} from '../src/design/theme';
import type {Palette} from '../src/design/tokens';
import {OBJET_LAYERS, OBJET_RASTER} from '../src/design/objet/objetArt.generated';
import {ObjetSlot} from '../src/design/objet/ObjetSlot';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SOURCE_DIR = path.join(REPO_ROOT, 'docs/brand/objets');
const ART_DIR = path.resolve(__dirname, '../src/design/objet/art');
const HIDDEN = {includeHiddenElements: true} as const;
const SIZES: ObjetSize[] = ['large', 'medium', 'small'];
const TIER: Record<'L' | 'M' | 'S', ObjetSize> = {L: 'large', M: 'medium', S: 'small'};

interface Manifest {
  layers: string[];
  scale: number;
  strokes: Record<ObjetSize, number>;
  sides: Record<ObjetSize, number>;
  objets: Record<
    string,
    {
      svgSha256: string;
      rasters: Record<ObjetSize, {file: string; width: number; height: number; sha256: string}>;
    }
  >;
}
const manifest = JSON.parse(
  fs.readFileSync(path.join(ART_DIR, 'manifest.json'), 'utf8'),
) as Manifest;
const catalog = JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, 'catalog.json'), 'utf8')) as {
  sizes: {id: 'L' | 'M' | 'S'; px: number; strokeWidth: number}[];
  objets: {name: string; file: string}[];
};
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** PNG 머리(IHDR)의 가로 · 세로 · 색 형식. */
function ihdr(bytes: Buffer): {width: number; height: number; colorType: number} {
  expect(bytes.subarray(12, 16).toString('latin1')).toBe('IHDR');
  return {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes[25]};
}

describe('오브제 래스터 — 원본에서 만든 그림 (폰)', () => {
  it('이름 스무 개가 목록 · 코어 이름표 · 래스터 목록에서 같다', () => {
    const names = catalog.objets.map(o => o.name).sort();
    expect(names).toHaveLength(20);
    expect([...OBJET_NAMES].sort()).toEqual(names);
    expect(Object.keys(manifest.objets).sort()).toEqual(names);
    expect(Object.keys(OBJET_RASTER).sort()).toEqual(names);
  });

  it('원본 SVG 가 래스터를 만든 그때의 원본과 같다(바꿨으면 생성기를 다시 돌린다)', () => {
    for (const o of catalog.objets) {
      const bytes = fs.readFileSync(path.join(SOURCE_DIR, o.file));
      expect({name: o.name, sha: sha256(bytes)}).toEqual({
        name: o.name,
        sha: manifest.objets[o.name]?.svgSha256,
      });
    }
  });

  it('크기 단마다 선 굵기 · 한 변이 목록과 같다', () => {
    for (const s of catalog.sizes) {
      expect(manifest.strokes[TIER[s.id]]).toBe(s.strokeWidth);
      expect(manifest.sides[TIER[s.id]]).toBe(s.px);
      expect(OBJET_SIDE_PX[TIER[s.id]]).toBe(s.px);
    }
    expect(manifest.layers).toEqual([...OBJET_LAYERS]);
  });

  it('래스터 예순 장: 파일 · sha256 · 픽셀 크기(층 셋 × 한 변 × 3)가 목록 그대로다', () => {
    const files = fs.readdirSync(ART_DIR).filter(f => f.endsWith('.png')).sort();
    const listed: string[] = [];
    for (const name of OBJET_NAMES) {
      for (const size of SIZES) {
        const entry = manifest.objets[name]?.rasters[size];
        expect(entry?.file).toBe(`${name}.${size}.png`);
        if (!entry) continue;
        listed.push(entry.file);
        const bytes = fs.readFileSync(path.join(ART_DIR, entry.file));
        const head = ihdr(bytes);
        const px = OBJET_SIDE_PX[size] * manifest.scale;
        expect({file: entry.file, ...head}).toEqual({
          file: entry.file,
          width: px * OBJET_LAYERS.length,
          height: px,
          colorType: 6,
        });
        expect({file: entry.file, sha: sha256(bytes)}).toEqual({file: entry.file, sha: entry.sha256});
      }
    }
    expect(files).toEqual(listed.sort());
  });
});

function Probe({onPalette}: {onPalette: (p: Palette) => void}): null {
  onPalette(usePalette());
  return null;
}

function drawIn(scheme: ColorScheme, theme: ThemeRef | undefined, name: ObjetName, size: ObjetSize) {
  let palette: Palette | null = null;
  const view = render(
    <FixedScheme scheme={scheme} {...(theme ? {theme} : {})}>
      <Probe onPalette={p => (palette = p)} />
      <ObjetSlot name={name} size={size} />
    </FixedScheme>,
  );
  if (!palette) throw new Error('팔레트를 읽지 못했다');
  return {view, palette: palette as Palette};
}

describe('오브제 자리에 선 그림 — 층 · 색 (폰)', () => {
  it.each([
    ['light', undefined],
    ['dark', undefined],
    ['dark', 'catalog:nord'],
  ] as const)('층 셋이 종이 → 포인트 → 잉크 차례로 서고 팔레트 색을 받는다 (%s %s)', (scheme, theme) => {
    for (const name of OBJET_NAMES) {
      for (const size of SIZES) {
        const {view, palette} = drawIn(scheme, theme, name, size);
        const side = OBJET_SIDE_PX[size];
        const want = {paper: palette.surface, accent: palette.accent, ink: palette.text};
        const art = screen.getByTestId(`objet-${name}-art`, HIDDEN);
        const layers = art.findAll(
          (node: {props: {testID?: unknown}}) =>
            typeof node.props.testID === 'string' && node.props.testID.startsWith(`objet-${name}-layer-`),
          {deep: false},
        );
        expect(layers.map((l: {props: {testID?: unknown}}) => l.props.testID)).toEqual(
          OBJET_LAYERS.map(layer => `objet-${name}-layer-${layer}`),
        );
        OBJET_LAYERS.forEach((layer, index) => {
          const box = screen.getByTestId(`objet-${name}-layer-${layer}`, HIDDEN);
          const boxStyle = StyleSheet.flatten(box.props.style);
          expect(boxStyle.position).toBe('absolute');
          expect(boxStyle.overflow).toBe('hidden');
          const image = box.findByType(Image);
          expect(image.props.source).toBe(OBJET_RASTER[name][size]);
          const style = StyleSheet.flatten(image.props.style);
          expect({name, size, layer, ...style}).toEqual({
            name,
            size,
            layer,
            width: side * OBJET_LAYERS.length,
            height: side,
            marginLeft: -index * side,
            tintColor: want[layer],
          });
        });
        view.unmount();
      }
    }
  });

  it('사용자 테마의 색이 기본 테마와 다를 때 그림이 그 색을 받는다(테마를 따라간다)', () => {
    const base = drawIn('dark', undefined, 'bell', 'large');
    const baseInk = StyleSheet.flatten(
      screen.getByTestId('objet-bell-layer-ink', HIDDEN).findByType(Image).props.style,
    ).tintColor;
    base.view.unmount();
    const themed = drawIn('dark', 'catalog:nord', 'bell', 'large');
    const themedInk = StyleSheet.flatten(
      screen.getByTestId('objet-bell-layer-ink', HIDDEN).findByType(Image).props.style,
    ).tintColor;
    expect(themedInk).toBe(themed.palette.text);
    expect(themedInk).not.toBe(baseInk);
  });

  it('그림은 장식이라 낭독에서 빠진다(층 안에 읽을 것 0)', () => {
    render(
      <FixedScheme scheme="light">
        <ObjetSlot name="laptop" size="large" />
      </FixedScheme>,
    );
    expect(screen.queryByTestId('objet-laptop')).toBeNull();
    const box = screen.getByTestId('objet-laptop', HIDDEN);
    expect(box.props.importantForAccessibility).toBe('no-hide-descendants');
    for (const image of box.findAllByType(Image)) {
      expect(image.props.accessibilityLabel).toBeUndefined();
      expect(image.props.accessible).not.toBe(true);
    }
  });
});
