import { createElement, type ReactNode } from "react";
import type { ObjetName, ObjetSize } from "@momo/core/design/objets";
import { OBJET_PARTS, OBJET_STROKE, type ObjetPart, type ObjetRole } from "./objetArt.generated";

// =============================================================================
// 오브제 그림 — 웹 · 맥 앱 (#6727). icon-system-exception(ADR-0172): Lucide에 없는 oort 오브제(온보딩 ·
// 권한 안내의 큰 그림). 기능 아이콘 자리에는 쓰지 않는다. 오브제 스무 개를 이 부품 하나가 그린다.
//
// - 모양은 원본(docs/brand/objets/)에서 만든 도형 목록(objetArt.generated.ts) 그대로다. 손으로 고치지 않는다.
// - 색은 역할 이름(ink · paper · accent)을 자리의 토큰(--objet-ink · --objet-paper · --objet-accent)으로 칠한다.
//   그래서 밝게 · 어둡게 · 사용자 테마를 따라간다. 이 파일에 색 값은 없다.
// - 선 굵기는 크기 단마다 목록의 값(큰 2 · 중간 2.2 · 작은 2.8, 64 격자 단위)이다.
// - 늘 장식이다(aria-hidden). 뜻을 싣는 자리에서는 자리(ObjetSlot)가 이름을 준다.
// =============================================================================

const PAINT: Readonly<Record<ObjetRole, string>> = {
  ink: "var(--objet-ink)",
  paper: "var(--objet-paper)",
  accent: "var(--objet-accent)",
};

function paint(value: ObjetRole | "none" | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value === "none" ? "none" : PAINT[value];
}

function draw(part: ObjetPart, key: number): ReactNode {
  return createElement(
    part.tag,
    { key, ...part.attrs, fill: paint(part.fill), stroke: paint(part.stroke) },
    part.children?.map(draw)
  );
}

/** 오브제 그림 하나. 자리를 꽉 채운다(자리 크기는 ObjetSlot 이 맡는다). */
export function ObjetDrawing({ name, size }: { name: ObjetName; size: ObjetSize }) {
  return (
    <svg
      data-objet-drawing={name}
      viewBox="0 0 64 64"
      className="block size-full"
      fill="none"
      stroke={PAINT.ink}
      strokeWidth={OBJET_STROKE[size]}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {OBJET_PARTS[name].map(draw)}
    </svg>
  );
}
