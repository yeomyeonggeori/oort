import React, {type ComponentType} from 'react';
import type {ObjetName, ObjetSize} from '@momo/core/design/objets';

import {OBJET_RASTER} from './objetArt.generated';
import {ObjetLayers} from './ObjetLayers';

// =============================================================================
// 오브제 그림 목록 — 폰 (#6726 자리, #6727 첫 묶음 스무 장). 그림을 더하는 법:
// 1. 원본 SVG 를 docs/brand/objets/ 에 두고 catalog.json 에 이름 · 쓰임 · 장면을 적는다(64 격자, 색은 hex 셋).
// 2. `cd clients/web && node scripts/objets.mjs` 로 폰 래스터 · 목록을 다시 만든다(이 목록은 그 표를 따라간다).
// 3. packages/momo-core/src/design/objets.ts 표에 그 이름을 true 로 넣는다(둘이 어긋나면 objetSlot 시험이 빨강).
// =============================================================================

/** 그림이 받는 값. 크기는 자리의 한 변과 크기 단, 색 셋은 지금 팔레트(글자색 · 면색 · 신호색)에서 온다. */
export interface ObjetArtProps {
  side: number;
  size: ObjetSize;
  ink: string;
  paper: string;
  accent: string;
}

/** 오브제 그림 부품. 자리(ObjetSlot)가 크기 · 낭독을 맡고, 그림은 상자를 채우기만 한다. */
export type ObjetArt = ComponentType<ObjetArtProps>;

function artFor(name: ObjetName): ObjetArt {
  function Art(props: ObjetArtProps): React.JSX.Element {
    return React.createElement(ObjetLayers, {...props, name});
  }
  Art.displayName = `ObjetArt(${name})`;
  return Art;
}

/** 이름 → 그림. 생성된 래스터 목록에 있는 이름 전부(표 OBJET_TABLE 에서 true 인 이름과 같아야 한다). */
export const OBJET_ART: Readonly<Partial<Record<ObjetName, ObjetArt>>> = Object.fromEntries(
  (Object.keys(OBJET_RASTER) as ObjetName[]).map(name => [name, artFor(name)]),
);
