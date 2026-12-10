import type { ReactNode } from "react";
import { objetHasArt, type ObjetName, type ObjetSize } from "@momo/core/design/objets";
import { cn } from "@/design/lib/cn";
import { OBJET_ART } from "./objetArt";

// =============================================================================
// 오브제 자리 — 웹 · 맥 앱 (#6726). 화면은 오브제를 이름과 크기 단으로 부른다:
//
//   <ObjetSlot name="palette" size="large" />
//
// - 자리는 늘 정해진 크기(큰 96 · 중간 56 · 작은 32, 코어 OBJET_SIDE_PX)의 정사각이다. 그림은 자리
//   안의 절대 위치 층에 서서 자리 크기를 바꾸지 못한다. 그래서 그림이 있든 없든 둘레 글 · 단추가 같은 자리에 선다.
// - 그림이 없는 이름은 빈 자리다. 깨진 그림 · 자리 표시 무늬 · 글자를 그리지 않는다.
// - 기본은 장식이다(낭독이 읽지 않음). 옆에 글이 없는 자리에서만 `label`을 줘서 그림으로 읽게 한다.
// - 그림의 색은 `objet-colors` 유틸(tokens.css)이 앱 색 토큰에서 내린다. 이 부품에는 색 값이 없다.
// - 그림을 더하는 법은 `objetArt.ts` 머리에 있다.
// =============================================================================

/** 크기 단 → 이름 치수 클래스(tokens.css `--spacing-objet-*`). */
const OBJET_SIDE_CLASS: Readonly<Record<ObjetSize, string>> = {
  large: "size-objet-large",
  medium: "size-objet-medium",
  small: "size-objet-small",
};

interface ObjetSlotProps {
  name: ObjetName;
  size: ObjetSize;
  /** 옆에 글이 없는 자리에서만 준다. 주면 그림(`role="img"`)으로 읽히고, 없으면 장식이다. */
  label?: string;
}

/** 자리의 틀. 그림 노드를 직접 받는다(ObjetSlot이 이름으로 찾아 넘긴다). */
export function ObjetFrame({ name, size, label, art }: ObjetSlotProps & { art?: ReactNode }) {
  const spoken = label !== undefined && label.trim() !== "" ? label : undefined;
  const hasArt = art !== undefined && art !== null && art !== false;
  return (
    <div
      data-objet={name}
      data-objet-art={hasArt ? "on" : "off"}
      role={spoken ? "img" : undefined}
      aria-label={spoken}
      aria-hidden={spoken ? undefined : true}
      className={cn("objet-colors relative shrink-0 overflow-hidden", OBJET_SIDE_CLASS[size])}
    >
      {hasArt ? <div className="absolute inset-0">{art}</div> : null}
    </div>
  );
}

/** 이름으로 부르는 오브제 자리. 그 이름의 그림이 없으면 같은 크기의 빈 자리로 선다. */
export function ObjetSlot({ name, size, label }: ObjetSlotProps) {
  const Art = objetHasArt(name) ? OBJET_ART[name] : undefined;
  return <ObjetFrame name={name} size={size} label={label} art={Art ? <Art size={size} /> : null} />;
}
