import type { ComponentType } from "react";
import type { ObjetName } from "@momo/core/design/objets";

// =============================================================================
// 오브제 그림 목록 — 웹 · 맥 앱 (#6726). 지금은 비어 있다(그림 0장). 그림을 더하는 법:
// 1. 그림 부품을 이 폴더에 둔다. 자리를 꽉 채우고(`size-full`) 색은 var(--objet-ink | --objet-paper | --objet-accent)만 쓴다.
// 2. 아래 OBJET_ART에 오브제 이름으로 넣는다(벡터든 층을 나눈 그림이든 부품 하나면 된다).
// 3. packages/momo-core/src/design/objets.ts 표에서 그 이름을 true로 바꾼다(둘이 어긋나면 ObjetSlot 시험이 빨강).
// 4. 로컬 그림 닫힌 목록(design/iconSystem.test.ts)에 그 파일을 존치 사유와 함께 더한다. 화면 코드는 고치지 않는다.
// =============================================================================

/** 오브제 그림 부품. 자리(ObjetSlot)가 크기 · 색 · 낭독을 맡고, 그림은 자리를 채우기만 한다. */
export type ObjetArt = ComponentType;

/** 이름 → 그림. 표(OBJET_TABLE)에서 true인 이름만, 빠짐없이 들어 있다. */
export const OBJET_ART: Readonly<Partial<Record<ObjetName, ObjetArt>>> = {};
