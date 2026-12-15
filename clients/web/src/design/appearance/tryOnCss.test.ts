import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

// =============================================================================
// 세팅 입어 보기 빛줄기 · 알약 · 카드 · 출처 줄 CSS 계약 (#6245 디자인 검수 r1 · r2 수리).
//
// 1. 빛줄기(r1 B1 · H1): `h-1.5` 등 이 저장소 Tailwind 닫힌 척도 밖 클래스 0건.
//    실제 Tailwind v4 컴파일 결과로 모든 유틸리티가 규칙을 내는지 잰다.
// 2. 빛줄기 모양(r1 H1): 창 네 가장자리를 도는 conic-gradient(3.8s, 3px --spacing-meter),
//    동작 줄이기에서는 옅은 고정 테두리(2px --spacing-marker, opacity 0.4).
// 3. 레이아웃 밀림 0 + 겹침 금지(r2 H1 · r1 B3): 알약 · 되돌리기 줄(.try-on-dock)은
//    확정 장면 「가」대로 `position: fixed` 떠 있음으로 서서 앱 레이아웃을 밀지 않고(밀림 0),
//    관제 요약 줄(대기 중인 작업) · 대화 머리 · 설정 탭 줄 아래로 자리해 덮지 않는다.
// 4. 긴 이름 되돌리기 줄 잘림 금지(r2 B1): 이름 칸(.try-on-undo-name)만 min-inline-size: 0 +
//    줄임표를 받고, 「적용했어요」 동사와 단추는 줄지 않는다.
// 5. 터치 크기(r1 H2 · r2 H2): 600px 미만에서 알약 · 되돌리기 · 카드 단추뿐 아니라
//    접은 알약을 다시 여는 빛줄기 누름 영역(.try-on-beam-hit)도 최소 터치 크기 44px(--tap-target)을
//    확보하고, 보이는 빛줄기(3px 테두리) 모양은 그대로 유지한다.
// =============================================================================

const DESIGN_DIR = dirname(fileURLToPath(new URL("../tokens.css", import.meta.url)));
const require_ = createRequire(import.meta.url);
const TOKENS_CSS = readFileSync(new URL("../tokens.css", import.meta.url), "utf8");
const TRY_ON_CSS = readFileSync(new URL("./try-on.css", import.meta.url), "utf8");
const TRY_ON_BAR_TSX = readFileSync(
  new URL("../../features/settings/appearance/ThemeTryOnBar.tsx", import.meta.url),
  "utf8"
);
const CARD_BODY_TSX = readFileSync(
  new URL("../../features/timeline/ThemeFileCardBody.tsx", import.meta.url),
  "utf8"
);
const MY_THEMES_TSX = readFileSync(
  new URL("../../features/settings/appearance/MyThemesBody.tsx", import.meta.url),
  "utf8"
);

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id.replace(/^\.\//, "")}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

async function compileClasses(candidates: string[]): Promise<string> {
  const compiler = await compile(TOKENS_CSS, { base: DESIGN_DIR, loadStylesheet });
  return compiler.build(candidates);
}

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  expect(match, `${selector} 규칙이 없다`).not.toBeNull();
  return match![1];
}

function tokenPx(name: string): number {
  const match = new RegExp(`${name}:\\s*(\\d+)px;`).exec(TOKENS_CSS);
  expect(match, `${name} 토큰이 없다`).not.toBeNull();
  return Number(match![1]);
}

function mediaBlock(source: string, query: string): string {
  const start = source.indexOf(query);
  expect(start, `${query} 미디어 블록이 없다`).toBeGreaterThanOrEqual(0);
  const openBrace = source.indexOf("{", start);
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace + 1, i);
    }
  }
  throw new Error(`${query} 블록 닫는 괄호가 없다`);
}

function allMediaBlocks(source: string, query: string): string {
  const blocks: string[] = [];
  let from = 0;
  while (true) {
    const start = source.indexOf(query, from);
    if (start < 0) break;
    const openBrace = source.indexOf("{", start);
    let depth = 0;
    let end = openBrace;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    blocks.push(source.slice(openBrace + 1, end));
    from = end + 1;
  }
  expect(blocks.length, `${query} 미디어 블록이 없다`).toBeGreaterThan(0);
  return blocks.join("\n");
}

function escapedSelector(candidate: string): string {
  return "." + candidate.replace(/[:[\]=.!]/g, (ch) => "\\" + ch);
}

describe("입어 보기 빛줄기 · 알약 · 카드 · 출처 줄 CSS 계약 (#6245)", () => {
  it("닫힌 Tailwind 척도 밖 클래스(h-1.5 · py-1.5 · max-w-44 · max-w-52 · mt-0.5)와 옛 별칭(bg-surface-raised)이 없다", () => {
    const forbidden = ["h-1.5", "py-1.5", "max-w-44", "max-w-52", "mt-0.5"];
    for (const bad of forbidden) {
      expect(TRY_ON_BAR_TSX, `ThemeTryOnBar: ${bad}`).not.toContain(bad);
      expect(CARD_BODY_TSX, `ThemeFileCardBody: ${bad}`).not.toContain(bad);
      expect(MY_THEMES_TSX, `MyThemesBody: ${bad}`).not.toContain(bad);
    }
    expect(TRY_ON_BAR_TSX).not.toContain("bg-surface-raised");
  });

  it("ThemeTryOnBar · ThemeFileCardBody · MyThemesBody 출처 줄에 쓴 모든 Tailwind 유틸리티가 실제로 컴파일된다", async () => {
    const utilities = [
      "shrink-0",
      "h-2",
      "px-3",
      "py-1",
      "active:bg-surface-pressed",
      "focus-visible:focus-ring",
      "rounded-full",
      "border",
      "border-line",
      "bg-surface",
      "shadow-lg",
      "flex",
      "min-w-0",
      "flex-1",
      "items-baseline",
      "items-center",
      "gap-1",
      "gap-2",
      "text-meta",
      "font-semibold",
      "text-ink",
      "text-ink-muted",
      "text-danger",
      "whitespace-nowrap",
      "break-keep",
      "break-words",
      "tap-target",
      "min-h-control",
      "flex-wrap",
      "flex-col",
    ];
    const css = await compileClasses(utilities);
    for (const candidate of utilities) {
      expect(css.includes(escapedSelector(candidate)), `${candidate} 이 컴파일되지 않았다`).toBe(true);
    }
  });

  it("빛줄기는 고정 간격 토큰으로 높이를 갖고(--spacing-2 = 8px), 창 네 가장자리를 3.8초 주기로 돈다(시안 C20 · S5)", () => {
    expect(tokenPx("--spacing-2")).toBe(8);
    expect(tokenPx("--spacing-meter")).toBe(3);
    expect(tokenPx("--spacing-marker")).toBe(2);

    // 창 네 가장자리를 도는 빛줄기(시안 8b C20 · 시안 20 S5 그대로)
    expect(TRY_ON_CSS).toContain("@property --try-on-beam-angle");
    expect(TRY_ON_CSS).toContain("@keyframes try-on-beam-travel");
    const frame = ruleBody(TRY_ON_CSS, ".try-on-beam-frame");
    expect(frame).toContain("position: fixed");
    expect(frame).toContain("inset: 0");
    expect(frame).toContain("z-index: var(--layer-content-float)");
    expect(frame).toContain("padding: var(--spacing-meter)");
    expect(frame).toContain("conic-gradient(");
    expect(frame).toContain("mask-composite: exclude");
    expect(frame).toContain("animation: try-on-beam-travel 3.8s linear infinite");
    expect(TRY_ON_CSS).not.toContain("--motion-arrival");

    // 동작 줄이기: 움직임 없음 · 2px(--spacing-marker) 고정 테두리 · opacity 0.4
    const reduceBlock = mediaBlock(TRY_ON_CSS, "@media (prefers-reduced-motion: reduce)");
    expect(reduceBlock).toContain("animation: none");
    expect(reduceBlock).toContain("opacity: 0.4");
    expect(reduceBlock).toContain("padding: var(--spacing-marker)");

    // 넓은 창 누름 띠 높이 = --spacing-2 (8px, 절대 0이 되지 않는다) + 키보드 초점 표시
    const hit = ruleBody(TRY_ON_CSS, ".try-on-beam-hit");
    expect(hit).toContain("block-size: var(--spacing-2)");
    expect(hit).toContain("z-index: var(--layer-content-float)");
    expect(TRY_ON_CSS).toContain(':root:not([data-focus-modality="pointer"]) .try-on-beam-hit:focus-visible');
  });

  it("알약 · 되돌리기 줄(.try-on-dock)은 확정 장면 「가」대로 떠 있고(레이아웃 밀림 0), 대기 중인 작업 · 대화 머리를 덮지 않는다(r2 H1)", () => {
    const dock = ruleBody(TRY_ON_CSS, ".try-on-dock");
    // 앱을 밀어 내리는 in-flow 띠가 아니라 떠 있는 고정 층(레이아웃 밀림 0).
    expect(dock).toContain("position: fixed");
    expect(dock).toContain("inset-block-start: var(--try-on-dock-top)");
    expect(dock).toContain("z-index: var(--layer-content-float)");
    expect(dock).toContain("pointer-events: none");
    expect(dock).not.toContain("background-color");
    expect(dock).not.toContain("border-block-end");

    // 알약과 오류 줄만 포인터를 받는다.
    expect(ruleBody(TRY_ON_CSS, ".try-on-pill")).toContain("pointer-events: auto");
    expect(ruleBody(TRY_ON_CSS, ".try-on-error")).toContain("pointer-events: auto");

    // 모바일 블록에서도 배경 띠 · 아래 선이 붙지 않고 떠 있다.
    const mobileBlocks = allMediaBlocks(TRY_ON_CSS, "@media (width < 600px)");
    const mobileDock = ruleBody(mobileBlocks, ".try-on-dock");
    expect(mobileDock).toContain("align-items: center");
    expect(mobileDock).not.toContain("background-color");
    expect(mobileDock).not.toContain("border-block-end");

    // 1280 · 900(>=600)에서 대기 중인 작업(8..44) · 대화 머리(44..104) 아래로 내려와 겹치지 않는다.
    const desktopBlocks = allMediaBlocks(TRY_ON_CSS, "@media (width >= 600px)");
    expect(desktopBlocks).toContain(':root:has([data-testid="ade-summary"])');
    expect(desktopBlocks).toContain(":root:has(.channel-head)");
    expect(desktopBlocks).toContain(':root:has([data-testid="ade-summary"]):has(.channel-head)');
    const controlLg = tokenPx("--spacing-control-lg");
    const spacing3 = tokenPx("--spacing-3");
    const spacing6 = tokenPx("--spacing-6");
    const spacing8 = tokenPx("--spacing-8");
    const spacingField = tokenPx("--spacing-field");
    const tap = tokenPx("--tap-target");
    const spacing1 = tokenPx("--spacing-1");
    const spacing2 = tokenPx("--spacing-2");
    // 데스크탑: ade만(52 > 44), head만(76 > 68), ade+head(112 > 104).
    expect(controlLg + spacing3).toBeGreaterThan(44);
    expect(controlLg + spacingField).toBeGreaterThan(68);
    expect(controlLg + controlLg + spacing8).toBeGreaterThan(104);
    // 모바일(390): ade만(52 > 44), settings-nav(56 > 48), head만(64 > 57), ade+head(112 > 101).
    expect(tap + spacing2).toBeGreaterThan(44);
    expect(tap + spacing3).toBeGreaterThan(48);
    expect(controlLg + spacing6).toBeGreaterThan(57);
    expect(tap + controlLg + spacing6 + spacing1).toBeGreaterThan(101);
    expect(mobileBlocks).toContain(':root:has([data-testid="ade-summary"]):has(.channel-head)');
    expect(mobileBlocks).toContain(":root:has(.settings-nav)");
  });

  it("되돌리기 줄은 긴 이름에서도 이름 칸(.try-on-undo-name)만 줄이고 「적용했어요」 동사 · 단추는 줄이지 않는다(r2 B1)", () => {
    // 입어 보기 알약 이름 칸은 기존 폭 토큰(--spacing-pane-sm = 192) 유지.
    expect(tokenPx("--spacing-pane-sm")).toBe(192);
    expect(ruleBody(TRY_ON_CSS, ".try-on-pill-subject")).toContain("max-inline-size: var(--spacing-pane-sm)");

    // 되돌리기 줄은 전체 라벨에 240px 상한이나 ellipsis를 걸지 않고, 이름 칸만 줄임표를 받는다.
    const undoLabel = ruleBody(TRY_ON_CSS, ".try-on-undo-label");
    expect(undoLabel).toContain("min-inline-size: 0");
    expect(undoLabel).not.toContain("max-inline-size");
    expect(undoLabel).not.toContain("text-overflow: ellipsis");

    const undoName = ruleBody(TRY_ON_CSS, ".try-on-undo-name");
    expect(undoName).toContain("min-inline-size: 0");
    expect(undoName).toContain("overflow: hidden");
    expect(undoName).toContain("text-overflow: ellipsis");
    expect(undoName).toContain("white-space: nowrap");

    // 동사 칸(theme-undo-bar-status)은 shrink-0 + whitespace-nowrap으로 절대 잘리지 않는다.
    const statusMatches = [...TRY_ON_BAR_TSX.matchAll(/<span[^>]*data-testid="theme-undo-bar-status"[^>]*>/g)];
    expect(statusMatches.length).toBe(2);
    for (const m of statusMatches) {
      expect(m[0]).toContain("shrink-0");
      expect(m[0]).toContain("whitespace-nowrap");
    }
  });

  it("폰 폭(390 < 600)에서 접은 알약을 다시 여는 누름 영역과 모든 단추가 최소 터치 크기(44px, tap-target)를 확보한다(r1 H2 · r2 H2)", async () => {
    expect(tokenPx("--tap-target")).toBe(44);
    const built = await compileClasses(["tap-target"]);
    expect(built).toContain("@media (width < 600px)");
    expect(built).toContain("min-block-size: var(--tap-target)");
    expect(built).toContain("min-inline-size: var(--tap-target)");

    // 390px에서 접은 알약 다시 열기(.try-on-beam-hit): 보이는 테두리(.try-on-beam-frame)는 3px 그대로 두고,
    // 누름 영역만 44×44(--tap-target)로 넓히며 머리 줄 아래에 자리해 대기 중인 작업 줄을 가로채지 않는다.
    const mobileBlocks = allMediaBlocks(TRY_ON_CSS, "@media (width < 600px)");
    const mobileBeamHit = ruleBody(mobileBlocks, ".try-on-beam-hit");
    expect(mobileBeamHit).toContain("inline-size: var(--tap-target)");
    expect(mobileBeamHit).toContain("block-size: var(--tap-target)");
    expect(mobileBeamHit).toContain("min-inline-size: var(--tap-target)");
    expect(mobileBeamHit).toContain("min-block-size: var(--tap-target)");
    expect(mobileBeamHit).toContain("inset-block-start: var(--try-on-dock-top)");
    expect(mobileBlocks).not.toContain(".try-on-beam-frame");

    const beamIdx = TRY_ON_BAR_TSX.indexOf('data-testid="theme-try-on-beam"');
    expect(beamIdx).toBeGreaterThan(0);
    const beamTagEnd = TRY_ON_BAR_TSX.indexOf(">", beamIdx);
    expect(TRY_ON_BAR_TSX.slice(beamIdx, beamTagEnd)).toContain("tap-target");

    // 390px 폭 예산: 좌우 여백(8×2) 안쪽 374px 안에 단추 둘(44px 이상) + 여백이 넉넉히 들어간다.
    const spacing2 = tokenPx("--spacing-2");
    const spacing3 = tokenPx("--spacing-3");
    const spacing1 = tokenPx("--spacing-1");
    const tap = tokenPx("--tap-target");
    const innerAt390 = 390 - 2 * spacing2 - spacing3 - spacing1 - 2;
    expect(innerAt390).toBeGreaterThan(2 * tap + 180);

    // 알약 · 되돌리기 단추 4개와 카드 단추 5개 모두 tap-target을 단다.
    for (const id of [
      "theme-try-on-apply",
      "theme-try-on-revert",
      "theme-undo-bar-revert",
      "theme-undo-bar-close",
    ]) {
      const idx = TRY_ON_BAR_TSX.indexOf(`data-testid="${id}"`);
      expect(idx, id).toBeGreaterThan(0);
      const tagStart = TRY_ON_BAR_TSX.lastIndexOf("<Button", idx);
      expect(TRY_ON_BAR_TSX.slice(tagStart, idx), `${id} tap-target`).toContain("tap-target");
    }
    for (const id of [
      "theme-file-card-try-on",
      "theme-file-card-apply",
      "theme-file-card-revert",
      "theme-file-card-more",
      "theme-file-card-undo",
    ]) {
      const idx = CARD_BODY_TSX.indexOf(`data-testid="${id}"`);
      expect(idx, id).toBeGreaterThan(0);
      const tagStart = CARD_BODY_TSX.lastIndexOf("<Button", idx);
      expect(CARD_BODY_TSX.slice(tagStart, idx), `${id} tap-target`).toContain("tap-target");
    }
  });
});
