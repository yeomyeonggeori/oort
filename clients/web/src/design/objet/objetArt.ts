import { createElement, type ComponentType } from "react";
import type { ObjetName, ObjetSize } from "@momo/core/design/objets";
import { OBJET_PARTS } from "./objetArt.generated";
import { ObjetDrawing } from "./ObjetDrawing";

// =============================================================================
// 오브제 그림 목록 — 웹 · 맥 앱 (#6726 자리, #6727 첫 묶음 스무 장). 그림을 더하는 법:
// 1. 원본 SVG 를 docs/brand/objets/ 에 두고 catalog.json 에 이름 · 쓰임 · 장면을 적는다(64 격자, 색은 hex 셋).
// 2. `cd clients/web && node scripts/objets.mjs` 로 웹 도형 목록과 폰 래스터를 다시 만든다(이 목록은 그 표를 따라간다).
// 3. packages/momo-core/src/design/objets.ts 표에 그 이름을 true 로 넣는다(둘이 어긋나면 ObjetSlot 시험이 빨강).
// =============================================================================

/** 오브제 그림 부품. 자리(ObjetSlot)가 크기 · 색 · 낭독을 맡고, 그림은 크기 단(선 굵기)만 받아 자리를 채운다. */
export type ObjetArt = ComponentType<{ size: ObjetSize }>;

function artFor(name: ObjetName): ObjetArt {
  function Art({ size }: { size: ObjetSize }) {
    return createElement(ObjetDrawing, { name, size });
  }
  Art.displayName = `ObjetArt(${name})`;
  return Art;
}

/** 이름 → 그림. 생성된 도형 목록에 있는 이름 전부(표 OBJET_TABLE 에서 true 인 이름과 같아야 한다). */
export const OBJET_ART: Readonly<Partial<Record<ObjetName, ObjetArt>>> = Object.fromEntries(
  (Object.keys(OBJET_PARTS) as ObjetName[]).map((name) => [name, artFor(name)])
);
