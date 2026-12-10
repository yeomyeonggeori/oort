// =============================================================================
// 「내 도구」 카드의 글자 칸 (시안 10 H8 · H9, #6752).
//
// 카드 머리의 아이콘 칸과 같은 36 × 36 · 모서리 10 · `--surface-muted`(`CardHead`와 한 벌). 회사 로고 자산은 쓰지 않고
// 도구 이름의 글자(C · X · G · Ge)를 싣는다. 칩 톤 표는 `toolCardTone.ts`.
// =============================================================================

export function ToolMarkTile({ mark }: { mark: string }) {
  return (
    <span
      aria-hidden="true"
      data-tool-mark=""
      className="flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-surface-muted text-meta font-bold text-ink"
    >
      {mark}
    </span>
  );
}
