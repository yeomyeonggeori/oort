import type {ComponentType} from 'react';
import type {ObjetName} from '@momo/core/design/objets';

// =============================================================================
// 오브제 그림 목록 — 폰 (#6726). 지금은 비어 있다(그림 0장). 그림을 더하는 법:
// 1. 그림 부품을 이 폴더에 둔다. 받은 `side` 크기의 상자를 채우고, 색은 받은 ink · paper · accent만 쓴다(층 그림은 tintColor로).
// 2. 아래 OBJET_ART에 오브제 이름으로 넣는다(벡터든 층을 나눈 그림이든 부품 하나면 된다).
// 3. packages/momo-core/src/design/objets.ts 표에서 그 이름을 true로 바꾼다(둘이 어긋나면 objetSlot 시험이 빨강).
// 4. 그림 파일이 생기면 그 파일의 출처를 남긴다. 화면 코드는 고치지 않는다.
// =============================================================================

/** 그림이 받는 값. 크기는 자리의 한 변, 색 셋은 지금 팔레트(글자색 · 면색 · 신호색)에서 온다. */
export interface ObjetArtProps {
  side: number;
  ink: string;
  paper: string;
  accent: string;
}

/** 오브제 그림 부품. 자리(ObjetSlot)가 크기 · 낭독을 맡고, 그림은 상자를 채우기만 한다. */
export type ObjetArt = ComponentType<ObjetArtProps>;

/** 이름 → 그림. 표(OBJET_TABLE)에서 true인 이름만, 빠짐없이 들어 있다. */
export const OBJET_ART: Readonly<Partial<Record<ObjetName, ObjetArt>>> = {};
