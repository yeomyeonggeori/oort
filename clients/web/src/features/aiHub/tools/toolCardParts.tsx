import {
  VERIFIED_TOOL_LOGOS,
  resolveToolLogo,
  type ToolLogoRegistry,
} from "./toolLogoCatalog";

// =============================================================================
// 코딩 도구 공식 표식 · 글자 대체 칸 (ADR-0193 온보딩 3판 D28, #7818).
// icon-system-exception(ADR-0172): Lucide에 없는 외부 코딩 도구 공식 표식을 이 부품
// 하나에서 `currentColor` 단색 `<svg>`로 그린다. 기능 아이콘 자리에는 쓰지 않는다.
//
// - 자리: 도구를 가리키는 자리에만 쓰고 로그인 단추 · 제품 이름 · 시작 카드 AI 붙이기에는 0.
// - 꼴: 글자색(`currentColor`, `text-ink` on `bg-surface-muted`) 한 가지, 원래 모양 · 둘레 여백
//   (`size-4` inside `size-admin-tile` 36×36) 유지, 색 판 · 그라데이션 금지. 표식 없음 · 모름은 글자 대체.
// - 출처 · 판 · 라이선스: `legal/THIRD_PARTY_NOTICES.md` 「Coding tool marks (ADR-0193 D28)」.
//   출처·사용 조건 미확인 파일은 넣지 않는다(`toolLogoCatalog.ts`, 현재 4종 확인 대기 → null).
// =============================================================================

export interface ToolMarkTileProps {
  /** 공용 도구 목록(`LOCAL_TOOL_IDS`) 식별자. 모르거나 표식이 없으면 `mark` 글자로 돌아간다. */
  tool?: string;
  /** 그림을 쓸 수 없거나 모르는 도구일 때 보여 줄 글자 표식. */
  mark: string;
  /** 단독 표식(옆에 도구 이름 글이 없는 자리)에서만 넘기는 낭독 이름. 기본은 장식(`aria-hidden`). */
  label?: string;
  /** 시험 주입용(기본값은 `VERIFIED_TOOL_LOGOS`). */
  logos?: ToolLogoRegistry;
}

export function ToolMarkTile({ tool, mark, label, logos = VERIFIED_TOOL_LOGOS }: ToolMarkTileProps) {
  const logo = resolveToolLogo(tool, logos);
  const standalone = Boolean(label && label.trim() !== "");
  return (
    <span
      role={standalone ? "img" : undefined}
      aria-label={standalone ? label : undefined}
      aria-hidden={standalone ? undefined : "true"}
      data-tool-mark={tool ?? ""}
      data-tool-mark-kind={logo ? "logo" : "text"}
      className="flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-surface-muted text-meta font-bold text-ink"
    >
      {logo ? (
        <svg
          viewBox={logo.viewBox}
          fill="currentColor"
          fillRule={logo.fillRule}
          className="block size-4 shrink-0"
          aria-hidden="true"
          focusable="false"
          data-tool-logo={tool}
        >
          {logo.paths.map((d, index) => (
            <path key={index} d={d} />
          ))}
        </svg>
      ) : (
        mark
      )}
    </span>
  );
}
