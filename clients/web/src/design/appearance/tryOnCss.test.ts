import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

// =============================================================================
// 세팅 입어 보기 빛줄기 · 대화 머리 안 알약 CSS · 구조 계약 (#6245, owner 2026-12-16 확정 ②).
//
// 1. 닫힌 Tailwind 척도 밖 클래스 0건 + 실제 Tailwind v4 컴파일 검증.
// 2. 빛줄기 모양: 창 네 가장자리 3px(--spacing-meter) 3.8초 conic-gradient,
//    동작 줄이기 2px(--spacing-marker) · opacity 0.4 · animation: none.
// 3. 빛줄기 누름(Q4 가): 넓은 창 왼 · 오른 · 아래 세 변(4px)만, 위 변(창 끌기) 없음,
//    폰 폭(< 600px) 안 보이는 누름 면 없음.
// 4. 떠 있는 dock(.try-on-dock)과 :root:has() 고정 셈 완전 제거(r1~r3 B1 · H1 해소).
// 5. 대화 머리 안 칸(.try-on-head-slot): 흐름 안 배치, 넓은 창 높이 32px + 상하 음수 여백으로
//    머리 높이 변화 0, 폰 칩 44×44(--tap-target), 아래 시트 단추 48px(transform: none).
// 6. 긴 이름 되돌리기 줄(r2 B1): 이름 칸(.try-on-undo-name)만 줄임표, 동사 · 단추는 줄지 않음.
// 7. 햄버거가 있는 머리 = 입어 보기 칸이 있는 머리(21곳) + 설정 머리 + 덮는 판 머리 5곳 전수 계약.
// =============================================================================

const DESIGN_DIR = dirname(fileURLToPath(new URL("../tokens.css", import.meta.url)));
const WEB_SRC = fileURLToPath(new URL("../..", import.meta.url));
const require_ = createRequire(import.meta.url);
const TOKENS_CSS = readFileSync(new URL("../tokens.css", import.meta.url), "utf8");
const TRY_ON_CSS = readFileSync(new URL("./try-on.css", import.meta.url), "utf8");
const TRY_ON_BAR_TSX = readFileSync(
  new URL("../../features/settings/appearance/ThemeTryOnBar.tsx", import.meta.url),
  "utf8"
);
const TRY_ON_SLOT_TSX = readFileSync(
  new URL("../../features/settings/appearance/TryOnHeadSlot.tsx", import.meta.url),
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

function escapedSelector(candidate: string): string {
  return "." + candidate.replace(/[:[\]=.!]/g, (ch) => "\\" + ch);
}

function walkTsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkTsx(full, out);
    else if (/\.tsx$/.test(full) && !/\.test\.tsx$/.test(full)) out.push(full);
  }
  return out;
}

describe("입어 보기 빛줄기 · 대화 머리 안 알약 CSS · 구조 계약 (#6245)", () => {
  it("닫힌 Tailwind 척도 밖 클래스와 옛 별칭(bg-surface-raised)이 없다", () => {
    const forbidden = ["h-1.5", "py-1.5", "max-w-44", "max-w-52", "mt-0.5"];
    for (const bad of forbidden) {
      expect(TRY_ON_BAR_TSX, `ThemeTryOnBar: ${bad}`).not.toContain(bad);
      expect(TRY_ON_SLOT_TSX, `TryOnHeadSlot: ${bad}`).not.toContain(bad);
      expect(CARD_BODY_TSX, `ThemeFileCardBody: ${bad}`).not.toContain(bad);
      expect(MY_THEMES_TSX, `MyThemesBody: ${bad}`).not.toContain(bad);
    }
    expect(TRY_ON_BAR_TSX).not.toContain("bg-surface-raised");
    expect(TRY_ON_SLOT_TSX).not.toContain("bg-surface-raised");
  });

  it("ThemeTryOnBar · TryOnHeadSlot · ThemeFileCardBody · MyThemesBody의 모든 Tailwind 유틸리티가 컴파일된다", async () => {
    const utilities = [
      "shrink-0",
      "px-3",
      "py-1",
      "pt-1",
      "active:bg-surface-pressed",
      "focus-visible:focus-ring",
      "rounded-full",
      "border",
      "border-line",
      "bg-surface",
      "shadow-sm",
      "shadow-lg",
      "flex",
      "min-w-0",
      "flex-1",
      "items-baseline",
      "items-center",
      "gap-1",
      "gap-2",
      "gap-3",
      "text-meta",
      "font-semibold",
      "text-ink",
      "text-ink-muted",
      "text-signal-text",
      "text-danger",
      "whitespace-nowrap",
      "break-keep",
      "break-words",
      "truncate",
      "tap-target",
      "min-h-control",
      "flex-wrap",
      "flex-col",
      "relative",
      "size-4",
      "bottom-0",
      "left-0",
      "top-auto",
      "max-w-none",
      "origin-bottom",
      "translate-x-0",
      "safe-area-bottom",
      "sr-only",
    ];
    const css = await compileClasses(utilities);
    for (const candidate of utilities) {
      expect(css.includes(escapedSelector(candidate)), `${candidate} 이 컴파일되지 않았다`).toBe(true);
    }
  });

  it("빛줄기는 3px 3.8초로 창 네 가장자리를 돌고, 넓은 창 세 변(왼 · 오른 · 아래 4px)만 누름 면을 둔다(Q4 가)", () => {
    expect(tokenPx("--spacing-1")).toBe(4);
    expect(tokenPx("--spacing-2")).toBe(8);
    expect(tokenPx("--spacing-meter")).toBe(3);
    expect(tokenPx("--spacing-marker")).toBe(2);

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

    // 동작 줄이기: 움직임 없음 · 2px(--spacing-marker) · opacity 0.4
    const reduceBlock = mediaBlock(TRY_ON_CSS, "@media (prefers-reduced-motion: reduce)");
    expect(reduceBlock).toContain("animation: none");
    expect(reduceBlock).toContain("opacity: 0.4");
    expect(reduceBlock).toContain("padding: var(--spacing-marker)");

    // 넓은 창 누름 면: 아래 변(4px) + 왼/오른 변(4px), 위 변 없음(데스크탑 창 끌기 보호)
    const hit = ruleBody(TRY_ON_CSS, ".try-on-beam-hit");
    expect(hit).toContain("inset-block-end: 0");
    expect(hit).toContain("block-size: var(--spacing-1)");
    expect(hit).not.toContain("inset-block-start");
    expect(TRY_ON_CSS).not.toContain(".try-on-beam-side-top");
    expect(ruleBody(TRY_ON_CSS, ".try-on-beam-side-left")).toContain("inline-size: var(--spacing-1)");
    expect(ruleBody(TRY_ON_CSS, ".try-on-beam-side-right")).toContain("inline-size: var(--spacing-1)");

    // 폰 폭(< 600px): 안 보이는 누름 면 없음
    const mobileBlock = mediaBlock(TRY_ON_CSS, "@media (width < 600px)");
    expect(ruleBody(mobileBlock, ".try-on-beam-hit")).toContain("display: none");
  });

  it("r1 ~ r3의 떠 있는 dock(.try-on-dock)과 :root:has() 고정 셈이 완전히 사라지고, 머리 안 칸이 높이 변화 0 · 390 누름 44를 지킨다", () => {
    expect(TRY_ON_CSS).not.toContain(".try-on-dock");
    expect(TRY_ON_CSS).not.toContain("--try-on-dock-top");
    expect(TRY_ON_CSS).not.toContain(':root:has([data-testid="ade-summary"])');
    expect(TRY_ON_BAR_TSX).not.toContain("try-on-dock");

    // 머리 안 칸은 흐름 안 배치(position: relative)이고 넓은 창에서 32px 높이를 상하 6px 음수 여백으로 눌러 머리 높이 변화 0.
    const slot = ruleBody(TRY_ON_CSS, ".try-on-head-slot");
    expect(slot).toContain("position: relative");
    expect(slot).not.toContain("position: fixed");
    expect(tokenPx("--spacing-control")).toBe(32);
    expect(tokenPx("--spacing-row-fixed")).toBe(6);
    expect(ruleBody(TRY_ON_CSS, ".try-on-head-pill")).toContain("block-size: var(--spacing-control)");
    expect(ruleBody(TRY_ON_CSS, ".try-on-head-chip")).toContain("block-size: var(--spacing-control)");

    // 넓은 창에서 입어 보기 칸이 있는 동안 대화 머리는 줄바꿈 0(flex-wrap: nowrap)과 3rem 바닥을 지켜 한 줄을 유지한다(r4 High 1).
    const wideBlock = mediaBlock(TRY_ON_CSS, "@media (width >= 600px)");
    expect(ruleBody(wideBlock, ".channel-head:has([data-try-on-slot])")).toContain("flex-wrap: nowrap");
    expect(ruleBody(wideBlock, ".channel-head:has([data-try-on-slot]) .channel-head-body")).toContain(
      "min-inline-size: 3rem"
    );

    // 넓은 창 아이콘 전용 칩: 32×32(--spacing-control), 패딩 0.
    const iconChip = ruleBody(TRY_ON_CSS, ".try-on-head-chip-icon");
    expect(iconChip).toContain("inline-size: var(--spacing-control)");
    expect(iconChip).toContain("block-size: var(--spacing-control)");
    expect(iconChip).toContain("min-inline-size: var(--spacing-control)");
    expect(iconChip).toContain("padding: 0");

    // 폰 원형 칩: 보이는 면 = 누름 면 = 44×44(--tap-target), 아래 시트 단추 = 48px(transform: none).
    expect(tokenPx("--tap-target")).toBe(44);
    const phoneChip = ruleBody(TRY_ON_CSS, ".try-on-head-chip-phone");
    expect(phoneChip).toContain("inline-size: var(--tap-target)");
    expect(phoneChip).toContain("block-size: var(--tap-target)");
    expect(phoneChip).toContain("min-inline-size: var(--tap-target)");
    expect(phoneChip).toContain("min-block-size: var(--tap-target)");
    expect(ruleBody(TRY_ON_CSS, ".try-on-sheet-action")).toContain(
      "min-block-size: calc(var(--tap-target) + var(--spacing-1))"
    );
    expect(ruleBody(TRY_ON_CSS, ".try-on-sheet-action:active")).toContain("transform: none");
  });

  it("되돌리기 줄은 긴 이름에서도 이름 칸(.try-on-undo-name)만 줄이고 「적용했어요」 동사 · 단추는 줄이지 않는다(r2 B1)", () => {
    expect(tokenPx("--spacing-pane-sm")).toBe(192);
    expect(ruleBody(TRY_ON_CSS, ".try-on-pill-subject")).toContain("max-inline-size: var(--spacing-pane-sm)");

    const undoLabel = ruleBody(TRY_ON_CSS, ".try-on-undo-label");
    expect(undoLabel).toContain("min-inline-size: 0");
    expect(undoLabel).not.toContain("max-inline-size");
    expect(undoLabel).not.toContain("text-overflow: ellipsis");

    const undoName = ruleBody(TRY_ON_CSS, ".try-on-undo-name");
    expect(undoName).toContain("min-inline-size: 0");
    expect(undoName).toContain("overflow: hidden");
    expect(undoName).toContain("text-overflow: ellipsis");
    expect(undoName).toContain("white-space: nowrap");

    const statusMatches = [...TRY_ON_SLOT_TSX.matchAll(/<span[^>]*data-testid="theme-undo-bar-status"[^>]*>/g)];
    expect(statusMatches.length).toBe(2);
    for (const m of statusMatches) {
      expect(m[0]).toContain("shrink-0");
      expect(m[0]).toContain("whitespace-nowrap");
    }

    // 카드 단추 5개도 tap-target 유지.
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

  it("햄버거(SidebarDrawerToggle)가 있는 모든 머리와 설정 머리 · 덮는 판 머리에 TryOnHeadSlot이 빠짐없이 들어 있다", () => {
    const featureFiles = walkTsx(join(WEB_SRC, "features"));
    const withHamburger = featureFiles.filter((file) =>
      readFileSync(file, "utf8").includes("<SidebarDrawerToggle")
    );
    expect(withHamburger.length).toBeGreaterThanOrEqual(21);

    const missing = withHamburger
      .filter((file) => !readFileSync(file, "utf8").includes("<TryOnHeadSlot"))
      .map((file) => relative(WEB_SRC, file));
    expect(missing).toEqual([]);

    // 설정 머리 + 덮는 판 머리 5곳(스레드 · 작업 패널 · 작업 세션 · 관제 서랍 · 터미널 도크)도 모두 TryOnHeadSlot을 가진다.
    for (const rel of [
      "features/settings/shell/SettingsPageHeader.tsx",
      "features/timeline/ThreadPanel.tsx",
      "features/agents/AgentWorkPanel.tsx",
      "features/work/WorkPanel.tsx",
      "features/ade/AdeDrawer.tsx",
      "features/workbench/local/LocalTerminalDock.tsx",
    ]) {
      const src = readFileSync(join(WEB_SRC, rel), "utf8");
      expect(src, `${rel} 에 TryOnHeadSlot이 없다`).toContain("<TryOnHeadSlot");
    }
  });
});
