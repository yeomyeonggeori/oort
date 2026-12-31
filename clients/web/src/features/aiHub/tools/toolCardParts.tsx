import {
  VERIFIED_TOOL_LOGOS,
  resolveToolLogo,
  type ToolLogoAsset,
  type ToolLogoRegistry,
} from "./toolLogoCatalog";

// =============================================================================
// 코딩 도구 공식 표식 · 글자 대체 칸 (ADR-0193 온보딩 3판 D28, #7818, 2026-12-21 owner 결정).
// icon-system-exception(ADR-0172): Lucide에 없는 외부 코딩 도구 공식 표식 파일을
// 받은 그대로 `<img>`로 그린다(인라인 `<svg>` · `currentColor` 재채색 없음). 기능 아이콘
// 자리에는 쓰지 않는다.
//
// - 자리: 도구를 가리키는 자리에만 쓰고 로그인 단추 · 제품 이름 · 시작 카드 AI 붙이기에는 0.
// - 꼴: `size-admin-tile`(36×36) 칸 안 `size-4`(16px) `object-contain`으로 원래 viewBox · 여백과
//   공식 색을 그대로 유지한다. 밝음 · 어두움 전환은 `tokens.css`의 `.tool-mark-light`/`.tool-mark-dark`가
//   루트 스킴(`data-theme` · 시스템 스킴)으로 고른다. 모르는 도구는 글자 대체.
//   이미 둥근 판을 가진 그림(`plated`, Codex)은 회색 칸을 깔지 않고 36×36을 채운다(판이 겹치지 않게).
// - 출처 · 판 · 받은 날(2026-12-21) · 사용 조건: `legal/THIRD_PARTY_NOTICES.md` 「Coding tool marks (ADR-0193 D28, #7818)」.
//   - claude: `claude-mark-clay.svg` — Anthropic press-kit (`3 Claude Spark/SVG/Claude Spark - Clay.svg`, file 2025-10-07, sha256 `6d53db4b…219`), 밝음 · 어두움 공용
//   - codex: 밝음 `codex-light.png` · 어두움 `codex-dark.png` — ChatGPT 맥 앱 26.1218.102019 (49173) 묶음의 `icon-codex-light.png` · `icon-codex-dark-color.png`, 2026-12-31, 1024에서 256으로 줄임
//   - grok: 밝음 `grok.svg` (`https://grok.com/images/favicon.svg`, Last-Modified 2026-12-20, sha256 `c3db0dfa…179`) · 어두움 `grok-mono-white.png` (`https://grok.com/images/android-chrome-monochrome-512x512.png`, Last-Modified 2026-12-20, sha256 `66879272…d95`)
//   - antigravity: 밝음 `antigravity-dark.svg` (`https://antigravity.google/assets/image/brand/antigravity-icon__one-color.svg`, press kit file 2026-10-02, sha256 `5b5d0cfd…240`) · 어두움 `antigravity-light.svg` (`https://antigravity.google/assets/image/brand/antigravity-icon__white.svg`, ETag `6b28700a-1b1`, sha256 `5b812113…e81`)
// =============================================================================

/** 공식 표식 그림 조각. 색을 덮어쓰지 않고 받은 파일의 원래 viewBox · 여백을 그대로 그린다. */
export function ToolMarkGraphic({ tool, logo, fill = false }: { tool: string; logo: ToolLogoAsset; fill?: boolean }) {
  const size = fill ? "size-full" : "size-4";
  if (logo.light === logo.dark) {
    return (
      <img
        src={logo.light}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={`block ${size} shrink-0 object-contain`}
        data-tool-logo={tool}
        data-tool-logo-scheme="both"
      />
    );
  }
  return (
    <>
      <img
        src={logo.light}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={`tool-mark-light ${size} shrink-0 object-contain`}
        data-tool-logo={tool}
        data-tool-logo-scheme="light"
      />
      <img
        src={logo.dark}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={`tool-mark-dark ${size} shrink-0 object-contain`}
        data-tool-logo={tool}
        data-tool-logo-scheme="dark"
      />
    </>
  );
}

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
      className={`flex size-admin-tile shrink-0 items-center justify-center rounded-md ${logo?.plated ? "" : "bg-surface-muted "}text-meta font-bold text-ink`}
    >
      {logo && tool ? <ToolMarkGraphic tool={tool} logo={logo} fill={logo.plated} /> : mark}
    </span>
  );
}
