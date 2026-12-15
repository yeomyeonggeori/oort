import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

// =============================================================================
// 세팅 입어 보기 빛줄기 · 알약 · 카드 · 출처 줄 CSS 계약 (#6245 디자인 검수 r1 수리).
//
// 1. 빛줄기(B1 · H1): `h-1.5` 등 이 저장소 Tailwind 닫힌 척도 밖 클래스 0건.
//    실제 Tailwind v4 컴파일 결과로 모든 유틸리티가 규칙을 내는지 잰다.
// 2. 빛줄기 모양(H1): 창 네 가장자리를 도는 conic-gradient(3.8s, 3px --spacing-meter),
//    동작 줄이기에서는 옅은 고정 테두리(2px --spacing-marker, opacity 0.4).
// 3. 겹침 금지(B3): 알약 · 되돌리기 줄은 in-flow `.try-on-dock`으로 셸 위에 서서
//    관제 요약 줄(대기 중인 작업)과 대화 머리를 덮지 않는다.
// 4. 터치 크기(H2): 알약 · 되돌리기 · 카드 단추는 모두 `tap-target`(600px 미만 44px)을 든다.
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
    const reduceAt = TRY_ON_CSS.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(reduceAt).toBeGreaterThanOrEqual(0);
    const reduceBlock = TRY_ON_CSS.slice(reduceAt, TRY_ON_CSS.indexOf("\n}\n", reduceAt));
    expect(reduceBlock).toContain("animation: none");
    expect(reduceBlock).toContain("opacity: 0.4");
    expect(reduceBlock).toContain("padding: var(--spacing-marker)");

    // 누름 띠 높이 = --spacing-2 (8px, 절대 0이 되지 않는다) + 키보드 초점 표시
    const hit = ruleBody(TRY_ON_CSS, ".try-on-beam-hit");
    expect(hit).toContain("block-size: var(--spacing-2)");
    expect(hit).toContain("z-index: var(--layer-content-float)");
    expect(TRY_ON_CSS).toContain(':root:not([data-focus-modality="pointer"]) .try-on-beam-hit:focus-visible');
  });

  it("알약 · 되돌리기 줄(.try-on-dock)은 in-flow로 서서 대기 중인 작업 줄을 덮지 않고, 위 여백이 빛줄기 높이 이상이다", () => {
    const dock = ruleBody(TRY_ON_CSS, ".try-on-dock");
    expect(dock).not.toContain("position: fixed");
    expect(dock).not.toContain("position: absolute");
    expect(dock).toContain("flex-shrink: 0");
    expect(dock).toContain("padding-block: var(--spacing-2) var(--spacing-1)");
    // 600px 미만 폰 폭에서도 in-flow 중앙 배치
    const mobileAt = TRY_ON_CSS.indexOf("@media (width < 600px)");
    expect(mobileAt).toBeGreaterThanOrEqual(0);
    const mobileBlock = TRY_ON_CSS.slice(mobileAt, TRY_ON_CSS.indexOf("\n}\n", mobileAt));
    expect(mobileBlock).toContain(".try-on-dock");
    expect(mobileBlock).toContain("align-items: center");

    // 이름 줄임 폭이 실제 토큰(--spacing-pane-sm = 192 · --spacing-action-band = 240)을 읽는다
    expect(tokenPx("--spacing-pane-sm")).toBe(192);
    expect(tokenPx("--spacing-action-band")).toBe(240);
    expect(ruleBody(TRY_ON_CSS, ".try-on-pill-subject")).toContain("max-inline-size: var(--spacing-pane-sm)");
    expect(ruleBody(TRY_ON_CSS, ".try-on-undo-label")).toContain("max-inline-size: var(--spacing-action-band)");
  });

  it("폰 폭(390 < 600)에서 알약 · 되돌리기 · 카드 단추가 모두 최소 터치 크기(44px, tap-target)를 확보한다", async () => {
    expect(tokenPx("--tap-target")).toBe(44);
    const built = await compileClasses(["tap-target"]);
    expect(built).toContain("@media (width < 600px)");
    expect(built).toContain("min-block-size: var(--tap-target)");
    expect(built).toContain("min-inline-size: var(--tap-target)");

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
