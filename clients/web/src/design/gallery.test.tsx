// @vitest-environment jsdom
/**
 * DS-2 `#/design` gallery guards (#1956).
 *
 * red proof:
 *   - `src/design/ui/` 에 PascalCase export 를 하나 더하면 렌더 기하 단정이 붉다
 *   - 그 export 를 `.sr-only` 에 숨겨도 붉다 (속성 존재만으로는 통과하지 않는다)
 *   - tokens.css 에서 `@media (hover: hover)` 가드를 빼면 붉다
 *   - production CSS 에 gallery-preview.css 가 컴파일한 :is(:hover, [preview]) 규칙이 있으면 붉다
 *   - preview 속성=값 선언이 `:hover` 선언과 다르면 붉다
 *   - production `vite build` 산출물에 "design-gallery" 가 있으면 붉다
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import ts from "typescript";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Gallery, GALLERY_TEXT_FIXTURE } from "./Gallery";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, "..", "..");
const UI_DIR = join(HERE, "ui");
const APP_SRC = readFileSync(join(HERE, "..", "app", "App.tsx"), "utf8");
const GALLERY_SRC = readFileSync(join(HERE, "Gallery.tsx"), "utf8");
const DIALOG_SRC = readFileSync(join(HERE, "ui", "dialog.tsx"), "utf8");
const TOKENS_CSS = readFileSync(join(HERE, "tokens.css"), "utf8");
const PREVIEW_PATH = join(HERE, "gallery-preview.css");
const PREVIEW_SRC = readFileSync(PREVIEW_PATH, "utf8");
const AUTH_DIR = join(HERE, "..", "features", "auth");
const CAPTURE_SRC = readFileSync(
  join(HERE, "..", "..", "scripts", "capture-screens.mjs"),
  "utf8"
);
const require_ = createRequire(import.meta.url);

const ZERO_RECT: DOMRect = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  toJSON() {
    return this;
  },
};

function pascalComponentExports(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const names = new Set<string>();

  function isPascal(name: string): boolean {
    return /^[A-Z][A-Za-z0-9]*$/.test(name);
  }

  function visit(node: ts.Node) {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      return;
    }
    if (
      ts.isFunctionDeclaration(node) &&
      node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword) &&
      node.name &&
      isPascal(node.name.text)
    ) {
      names.add(node.name.text);
    }
    if (
      ts.isVariableStatement(node) &&
      node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && isPascal(decl.name.text)) {
          names.add(decl.name.text);
        }
      }
    }
    if (
      ts.isExportAssignment(node) &&
      !node.isExportEquals &&
      ts.isIdentifier(node.expression) &&
      isPascal(node.expression.text)
    ) {
      names.add(node.expression.text);
    }
    if (
      ts.isExportDeclaration(node) &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause) &&
      !node.isTypeOnly
    ) {
      for (const spec of node.exportClause.elements) {
        if (spec.isTypeOnly) continue;
        const exported = spec.name.text;
        if (isPascal(exported)) names.add(exported);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return [...names].sort();
}

function uiComponentExports(): { file: string; name: string }[] {
  const out: { file: string; name: string }[] = [];
  for (const file of readdirSync(UI_DIR).filter((name) => name.endsWith(".tsx")).sort()) {
    const names = pascalComponentExports(
      readFileSync(join(UI_DIR, file), "utf8"),
      file
    );
    for (const name of names) out.push({ file, name });
  }
  return out;
}

function sourceMentions(src: string, name: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(src);
}

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

async function buildCss(candidates: string[], source = TOKENS_CSS): Promise<string> {
  const compiler = await compile(source, { base: HERE, loadStylesheet });
  return compiler.build(candidates);
}

function nestSelector(parent: string, child: string): string {
  const trimmed = child.trim();
  if (!parent) return trimmed;
  if (trimmed.includes("&")) return trimmed.replace(/&/g, parent);
  return `${parent} ${trimmed}`;
}

function parseRules(css: string): { selector: string; decls: string }[] {
  const rules: { selector: string; decls: string }[] = [];
  function walk(chunk: string, parentSelector: string) {
    let index = 0;
    while (index < chunk.length) {
      const brace = chunk.indexOf("{", index);
      if (brace < 0) break;
      const selector = chunk.slice(index, brace).trim();
      let depth = 1;
      let cursor = brace + 1;
      while (cursor < chunk.length && depth > 0) {
        if (chunk[cursor] === "{") depth += 1;
        else if (chunk[cursor] === "}") depth -= 1;
        cursor += 1;
      }
      const body = chunk.slice(brace + 1, cursor - 1);
      const combined = nestSelector(parentSelector, selector);
      if (body.includes("{")) walk(body, combined);
      else if (selector && !selector.startsWith("@") && body.trim()) {
        rules.push({ selector: combined, decls: body.trim() });
      }
      index = cursor;
    }
  }
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""), "");
  return rules;
}

function normalizeDecls(body: string): string {
  return body
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .sort()
    .join(";");
}

function declarationLists(
  rules: { selector: string; decls: string }[],
  selectorPart: RegExp
): string[] {
  return rules
    .filter((rule) => selectorPart.test(rule.selector))
    .map((rule) => normalizeDecls(rule.decls))
    .sort();
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkFiles(path, out);
    else out.push(path);
  }
  return out;
}

/** Attribute gallery-preview.css actually stamps. Derived, not copied. */
function previewAttributeName(src: string): string {
  const match = src.match(/\[(data-[a-z0-9-]*preview[a-z0-9-]*)[=[\s\]]/i);
  if (!match) {
    throw new Error("gallery-preview.css 에서 preview 속성 이름을 못 찾았다");
  }
  return match[1];
}

/**
 * Forced-preview rules share one declaration list via :is(:hover, [attr]).
 * Production tokens.css uses `.hover\\:...:hover`, never this form.
 */
function forcedPreviewRulePattern(previewSrc: string): RegExp {
  const attr = previewAttributeName(previewSrc);
  const isBlock = previewSrc.match(/:is\(([^)]+)\)/);
  if (!isBlock || !isBlock[1].includes(attr)) {
    throw new Error(
      "gallery-preview.css 의 :is() 규칙이 preview 속성을 담지 않는다"
    );
  }
  const escaped = attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`:is\\(\\s*:hover\\s*,\\s*\\[${escaped}=["']?hover["']?\\]`);
}

function cssHasForcedPreviewRule(css: string, previewSrc: string): boolean {
  return forcedPreviewRulePattern(previewSrc).test(css);
}

function captureDesignGallerySource(): string {
  const start = CAPTURE_SRC.indexOf("async function captureDesignGallery");
  const end = CAPTURE_SRC.indexOf("\nasync function main(");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return CAPTURE_SRC.slice(start, end);
}

function captureFnSource(name: string): string {
  const start = CAPTURE_SRC.indexOf(`async function ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const from = CAPTURE_SRC.slice(start);
  const next = from.slice("async function ".length).search(/\nasync function /);
  return next === -1 ? from : from.slice(0, next + "async function ".length);
}

function visibleExportBox(root: ParentNode, name: string): DOMRect | null {
  const nodes = [...root.querySelectorAll(`[data-gallery-export="${name}"]`)];
  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.closest(".sr-only")) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width * rect.height > 0) return rect;
  }
  return null;
}

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function renderGallery(): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mountedRoot = root;
  mountedHost = host;
  act(() => {
    root.render(createElement(MemoryRouter, null, createElement(Gallery)));
  });
  act(() => undefined);
  act(() => undefined);
  return host;
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (!this.isConnected) return ZERO_RECT;
    if (this.closest(".sr-only")) return ZERO_RECT;
    if (this.hidden) return ZERO_RECT;
    if (this.getAttribute("data-state") === "closed") return ZERO_RECT;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 80,
      bottom: 24,
      width: 80,
      height: 24,
      toJSON() {
        return this;
      },
    };
  };
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("갤러리 픽스처", () => {
  it("텍스트 픽스처는 한국어·영문·숫자·이모지 혼합이고 80자 상한을 넘지 않는다", () => {
    const length = [...GALLERY_TEXT_FIXTURE].length;
    expect(length).toBeGreaterThan(40);
    expect(length).toBeLessThanOrEqual(80);
    expect(length).not.toBe(80);
    expect(GALLERY_TEXT_FIXTURE).toMatch(/[가-힣]/);
    expect(GALLERY_TEXT_FIXTURE).toMatch(/[A-Za-z]/);
    expect(GALLERY_TEXT_FIXTURE).toMatch(/\d/);
    expect(GALLERY_TEXT_FIXTURE).toMatch(/🔥/);
    expect(GALLERY_TEXT_FIXTURE).not.toMatch(/ship-notes ok/);
  });
});

describe("src/design/ui export 전수", () => {
  it("sr-only 안에 숨기면 면적 0 으로 붉다", () => {
    const host = document.createElement("div");
    host.innerHTML =
      '<span class="sr-only"><button data-gallery-export="ProbeSabotage">숨김</button></span>';
    document.body.append(host);
    try {
      expect(visibleExportBox(host, "ProbeSabotage")).toBeNull();
    } finally {
      host.remove();
    }
  });

  it("갤러리가 ui/ PascalCase export 전부를 면적 있는 상자로 렌더한다", () => {
    const exports = uiComponentExports();
    expect(exports.length).toBeGreaterThan(0);
    const host = renderGallery();
    const root = host.ownerDocument ?? document;
    const missing = exports
      .map((entry) => entry.name)
      .filter((name) => visibleExportBox(root, name) === null);
    expect(missing, `갤러리 누락 또는 비가시: ${missing.join(", ")}`).toEqual([]);
  });

  it("Gallery.tsx 소스가 같은 export 이름을 단어 경계로 든다", () => {
    expect(sourceMentions("CardHeader", "Card")).toBe(false);
    expect(sourceMentions("CardHeader", "CardHeader")).toBe(true);
    const exports = uiComponentExports();
    const missing = exports
      .map((entry) => entry.name)
      .filter((name) => !sourceMentions(GALLERY_SRC, name));
    expect(missing, `Gallery.tsx 소스 누락: ${missing.join(", ")}`).toEqual([]);
  });

  it("떠 있는 표면은 실제 프리미티브이고 FloatPanel 흉내가 없다", () => {
    expect(GALLERY_SRC).not.toMatch(/\bFloatPanel\b/);
    expect(GALLERY_SRC).toMatch(/container=\{/);
    expect(GALLERY_SRC).not.toMatch(/캡처가 실제 열림을 만들고/);
    expect(GALLERY_SRC).not.toMatch(/정적 판/);
    expect(GALLERY_SRC).not.toMatch(/`shadow-lg`/);
  });

  it("Dialog 는 문서를 잠그지 않는다", () => {
    expect(GALLERY_SRC).toMatch(/<Dialog[^>]*modal=\{false\}/);
  });

  it("무대 높이는 pane 가로 토큰을 세로로 빌리지 않는다", () => {
    expect(GALLERY_SRC).not.toMatch(/min-h-pane-|h-pane-/);
  });

  it("ContextMenu 는 마운트 좌표로 contextmenu 를 쏘지 않는다", () => {
    expect(GALLERY_SRC).not.toMatch(/dispatchEvent\([\s\S]*contextmenu/);
    expect(GALLERY_SRC).toMatch(
      /<DropdownMenuContent[^>]*onOpenAutoFocus=\{preventAutoFocus\}/
    );
    expect(GALLERY_SRC).toMatch(
      /<ContextMenuContent[^>]*onOpenAutoFocus=\{preventAutoFocus\}/
    );
    expect(GALLERY_SRC).not.toMatch(/active\.blur\(\)/);
  });

  it("Dialog 스크림은 대역이라고 이름 붙인다", () => {
    expect(GALLERY_SRC).toMatch(/data-gallery-replica=["']DialogOverlay["']/);
    expect(GALLERY_SRC).toMatch(/갤러리 대역/);
    expect(GALLERY_SRC).toMatch(
      /className=\{cn\("relative border border-line bg-surface p-4"/
    );
    expect(GALLERY_SRC).toMatch(/className="mt-2 w-max max-w-full p-8"/);
  });

  it("오버레이 무대는 data-gallery-stage 다", () => {
    expect(GALLERY_SRC).toMatch(/data-gallery-stage/);
  });

  it("출하 Dialog 프리미티브에 갤러리 마커가 없다", () => {
    expect(DIALOG_SRC).not.toMatch(/data-gallery-export/);
  });

  it("창 부품 견본 넷(보기·입력·짧은 확인·긴 몸)이 Q7·Q8·Q10 규격으로 렌더된다 (#7486)", () => {
    const host = renderGallery();
    const section = host.querySelector('[data-testid="dialog-components-gallery"]');
    expect(section).not.toBeNull();

    const view = section?.querySelector('[data-testid="gallery-dialog-view"]');
    const input = section?.querySelector('[data-testid="gallery-dialog-input"]');
    const confirm = section?.querySelector('[data-testid="gallery-dialog-confirm"]');
    const scroll = section?.querySelector('[data-testid="gallery-dialog-scroll"]');
    expect(view).not.toBeNull();
    expect(input).not.toBeNull();
    expect(confirm).not.toBeNull();
    expect(scroll).not.toBeNull();

    // Q7: 보기 창만 X 1개, 입력·짧은 확인·긴 몸은 X 0개
    expect(view?.querySelectorAll("[data-dialog-close]").length).toBe(1);
    expect(input?.querySelectorAll("[data-dialog-close]").length).toBe(0);
    expect(confirm?.querySelectorAll("[data-dialog-close]").length).toBe(0);
    expect(scroll?.querySelectorAll("[data-dialog-close]").length).toBe(0);

    // Q8: 보기 창 위험 입구는 빨강 글자 + 채움 없음, 짧은 확인만 빨강 채움
    const dangerEntry = view?.querySelector("[data-dialog-danger-entry]");
    expect(dangerEntry).not.toBeNull();
    expect(dangerEntry?.className).toContain("text-danger");
    expect(dangerEntry?.className).not.toContain("bg-danger-fill");
    const confirmPrimary = confirm?.querySelector("[data-dialog-primary]");
    expect(confirmPrimary?.className).toContain("bg-danger-fill");

    // Q10: 긴 몸 창은 감지점 2개와 dialog-scroll-edge · 공용 초점 고리를 갖는다
    const scrollBody = scroll?.querySelector("[data-dialog-body]");
    expect(scrollBody?.className).toContain("dialog-scroll-edge");
    expect(scrollBody?.querySelectorAll("[data-dialog-sentinel]").length).toBe(2);
    const scrollport = scrollBody?.querySelector("[data-dialog-scrollport]");
    expect(scrollport?.className).toContain("focus-visible:focus-ring");

    // 긴 몸 견본은 판 전체 높이를 360px로 자르지 않고 몸 스크롤 칸을 제한해 발이 판 밖으로 나가지 않는다
    const previewCss = readFileSync(PREVIEW_PATH, "utf8");
    expect(previewCss).toMatch(
      /\.gallery-dialog-scroll-panel\s*\{\s*max-block-size:\s*none;\s*\}/
    );
    expect(previewCss).toMatch(
      /\.gallery-dialog-scroll-panel\s+\[data-dialog-scrollport\]\s*\{\s*max-block-size:\s*\d+px;\s*\}/
    );

    // 창 제목은 두 줄 자르기 없이 끝까지 줄바꿈한다
    for (const heading of section?.querySelectorAll('[data-dialog-header] h2') ?? []) {
      expect(heading.className).not.toMatch(/\bline-clamp-/);
      expect(heading.className).toContain("break-keep");
      expect(heading.className).toContain("[overflow-wrap:anywhere]");
    }

    // 보기 창 닫기 X는 폰 폭 44px tap-target을 갖는다
    const closeBtn = view?.querySelector("[data-dialog-close]");
    expect(closeBtn?.className).toContain("tap-target");

    // 회색 안내 상자 0개
    // 안내가 0개여도 통과하지 않게 개수(갤러리 견본 5개)와 뜻 종류를 먼저 센다.
    const notes = [...(section?.querySelectorAll("[data-dialog-note]") ?? [])];
    expect(notes.length).toBe(5);
    expect(notes.filter((note) => note.getAttribute("data-dialog-note-tone") === "warn").length).toBe(2);
    for (const note of notes) {
      expect(note.className).not.toContain("bg-surface-muted");
    }
  });
});

describe("단추 종류 × 상태 (DS-05 #6074)", () => {
  it("종류 4 × 상태 6 = 24칸이 서고, 진행 중 칸만 aria-busy다", () => {
    const host = renderGallery();
    const grid = host.querySelector('[data-testid="button-kind-state-grid"]');
    const cells = [...(grid?.querySelectorAll("[data-button-cell]") ?? [])];
    const kinds = ["default", "secondary", "ghost", "destructive"];
    const states = ["rest", "hover", "active", "focus", "disabled", "busy"];
    const expected = kinds.flatMap((kind) => states.map((state) => `${kind}|${state}`));
    expect(cells.map((cell) => cell.getAttribute("data-button-cell")).sort()).toEqual(
      [...expected].sort()
    );
    for (const cell of cells) {
      const busy = cell.querySelector("button")?.getAttribute("aria-busy") === "true";
      expect(busy, cell.getAttribute("data-button-cell") ?? "").toBe(
        cell.getAttribute("data-button-cell")?.endsWith("|busy")
      );
    }
  });
});

describe("아이콘 단추 크기 × 상태 (DS-12 #6080)", () => {
  it("크기 4 × 상태 6 = 24칸과 종류 4가 서고, 모든 단추에 aria-label이 있고 title은 0개다", () => {
    const host = renderGallery();
    const grid = host.querySelector('[data-testid="icon-button-size-state-grid"]');
    const cells = [...(grid?.querySelectorAll("[data-icon-button-cell]") ?? [])];
    const sizes = ["xs", "sm", "md", "default"];
    const states = ["rest", "hover", "active", "focus", "disabled", "busy"];
    const expected = sizes.flatMap((size) => states.map((state) => `${size}|${state}`));
    expect(cells.map((cell) => cell.getAttribute("data-icon-button-cell")).sort()).toEqual(
      [...expected].sort()
    );
    for (const cell of cells) {
      const buttons = [...cell.querySelectorAll("button")];
      expect(buttons.length).toBeGreaterThanOrEqual(1);
      const expectBusy = cell.getAttribute("data-icon-button-cell")?.endsWith("|busy") ?? false;
      for (const button of buttons) {
        expect(button.getAttribute("aria-busy") === "true").toBe(expectBusy);
        expect((button.getAttribute("aria-label") ?? "").trim().length).toBeGreaterThan(0);
        expect(button.hasAttribute("title")).toBe(false);
      }
    }
    const variants = [
      ...(grid?.querySelectorAll("[data-icon-button-variant]") ?? []),
    ].map((node) => node.getAttribute("data-icon-button-variant"));
    expect(variants.sort()).toEqual(["default", "destructive", "ghost", "secondary"]);
    expect(
      grid?.querySelector('[data-testid="icon-button-variants"] [data-testid="tooltip"]')
    ).not.toBeNull();
  });
});

describe("production hover 변이", () => {
  it("@media (hover: hover) 가 hover 변이를 지키고 강제 미리보기 규칙은 없다", async () => {
    const css = await buildCss(["hover:bg-surface-hover", "touch-only"]);
    const attr = previewAttributeName(PREVIEW_SRC);
    expect(
      cssHasForcedPreviewRule(css, PREVIEW_SRC),
      "production tokens 에 강제 미리보기 :is(:hover) 규칙 금지"
    ).toBe(false);
    expect(css, "production tokens 에 preview 속성 금지").not.toMatch(
      new RegExp(attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    );
    expect(TOKENS_CSS).not.toMatch(/@custom-variant\s+hover\b/);
    const media = /@media\s*\(\s*hover\s*:\s*hover\s*\)/;
    expect(css, "hover 미디어 가드").toMatch(media);
    const mediaIdx = css.search(media);
    const utilIdx = css.indexOf(".hover\\:bg-surface-hover:hover");
    expect(utilIdx, "hover:bg-surface-hover:hover 규칙").toBeGreaterThan(-1);
    expect(utilIdx, "hover 변이가 미디어 가드 안에 있어야 한다").toBeGreaterThan(mediaIdx);
    expect(css).not.toMatch(/hover\\:bg-surface-hover:is\(/);
  });
});

describe("강제 미리보기 선언 공유", () => {
  it("gallery-preview.css 의 :is() 가 실제 :hover/:active/:focus-visible 선언과 같다", async () => {
    expect(existsSync(PREVIEW_PATH), "gallery-preview.css").toBe(true);
    const previewSrc = PREVIEW_SRC;
    const attr = previewAttributeName(previewSrc);
    expect(previewSrc).toMatch(/\[data-gallery-root\]/);
    expect(GALLERY_SRC).toMatch(/gallery-preview\.css/);
    expect(GALLERY_SRC).toMatch(new RegExp(attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(TOKENS_CSS).not.toMatch(/gallery-preview\.css/);

    const liveCss = await buildCss([
      "hover:bg-surface-hover",
      "active:opacity-90",
      "focus-visible:focus-ring",
      "press",
    ]);
    const escaped = attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const previewCss = await buildCss([], previewSrc);
    expect(
      cssHasForcedPreviewRule(previewCss, previewSrc),
      "정본 산출물에 강제 미리보기 :is(:hover) 규칙"
    ).toBe(true);
    const liveRules = parseRules(liveCss);
    const previewRules = parseRules(previewCss);

    const pairs: { live: RegExp; preview: RegExp; label: string }[] = [
      {
        live: /hover\\:bg-surface-hover:hover\b/,
        preview: new RegExp(`\\[${escaped}=["']hover["']\\]`),
        label: "hover",
      },
      {
        live: /active\\:opacity-90:active\b/,
        preview: new RegExp(`\\[${escaped}=["']active["']\\]`),
        label: "active",
      },
      {
        live: /focus-visible\\:focus-ring:focus-visible\b/,
        preview: new RegExp(`\\[${escaped}=["']focus["']\\]`),
        label: "focus-visible",
      },
    ];

    for (const pair of pairs) {
      const liveDecls = declarationLists(liveRules, pair.live);
      const previewDecls = declarationLists(previewRules, pair.preview);
      expect(liveDecls.length, `${pair.label} live 규칙`).toBeGreaterThan(0);
      expect(previewDecls.length, `${pair.label} preview 규칙`).toBeGreaterThan(0);
      expect(
        previewDecls,
        `${pair.label}: gallery-preview 선언이 실제 :${pair.label} 선언과 같아야 한다`
      ).toEqual(expect.arrayContaining(liveDecls));
      const shared = previewRules.filter(
        (rule) =>
          pair.preview.test(rule.selector) &&
          /:is\(/.test(rule.selector) &&
          /data-gallery-root/.test(rule.selector)
      );
      expect(
        shared.length,
        `${pair.label} 는 갤러리 스코프 :is() 한 몸이어야 한다`
      ).toBeGreaterThan(0);
    }

    const hoverPreview = previewRules.filter((rule) =>
      new RegExp(`\\[${escaped}=["']hover["']\\]`).test(rule.selector)
    );
    expect(
      hoverPreview.every((rule) => /@media\s*\(\s*hover\s*:\s*hover\s*\)/.test(rule.selector)),
      "gallery hover 미리보기도 @media (hover: hover) 안에"
    ).toBe(true);
  });
});

describe("캡처 장면", () => {
  it("DOM 을 고치지 않고 단정을 붙이며 data-theme 을 덧찍지 않는다", () => {
    const scene = captureDesignGallerySource();
    expect(scene).not.toMatch(/replaceChildren/);
    // 소스가 루트에 data-theme 을 찍지 않는다는 뜻이다. 갤러리 토글은
    // 런타임에 찍을 수 있고, 사용성 단정이 에뮬레이션 스킴으로 되돌린다.
    expect(scene).not.toMatch(/data-theme/);
    expect(scene).toMatch(/assertNoHorizontalOverflow/);
    expect(scene).toMatch(/setViewportSize/);
    expect(scene).toMatch(/assertGalleryUsable/);
    expect(scene).toMatch(/assertOverlayProductGeometry/);
    expect(scene).toMatch(/assertGalleryScrollOwnership/);
    expect(scene).toMatch(/assertGalleryLoadFocus/);
    expect(scene).toMatch(/assertOverlayVisibleInStageAtScroll/);
  });

  it("오버레이 기하는 무대 칸을 재고 잘림을 네 변에서 본다", () => {
    const geo = captureFnSource("assertOverlayProductGeometry");
    expect(geo).toMatch(/data-gallery-stage/);
    expect(geo).toMatch(/visibleFraction/);
    expect(geo).toMatch(/unoccludedFraction/);
    expect(geo).toMatch(/bgAlpha/);
    expect(geo).toMatch(/pastTop/);
    expect(geo).toMatch(/pastLeft/);
    expect(geo).not.toMatch(/const cell = el\.parentElement/);
    const stay = captureFnSource("assertOverlayVisibleInStageAtScroll");
    expect(stay).toMatch(/wheelGalleryTo/);
    expect(stay).toMatch(/0\.9/);
    const wheel = captureFnSource("wheelGalleryTo");
    expect(wheel).toMatch(/mouse\.wheel/);
    expect(wheel).not.toMatch(/el\.scrollTop = next/);
    const focus = captureFnSource("assertGalleryLoadFocus");
    expect(focus).toMatch(/keyboard\.press\(["']Tab["']\)/);
    expect(focus).toMatch(/scrollTop/);
    expect(focus).not.toMatch(/outside specimens/);
  });
});

describe("프로덕션 번들", () => {
  it("App.tsx 는 design 모드 또는 VITE_DESIGN_GALLERY 뒤에서만 lazy 한다", () => {
    expect(APP_SRC).toMatch(/import\.meta\.env\.MODE === ["']design["']/);
    expect(APP_SRC).toMatch(/VITE_DESIGN_GALLERY/);
    expect(APP_SRC).toMatch(/lazy\s*\(/);
    expect(APP_SRC).not.toMatch(/design-gallery/);
  });

  it("features/auth 는 react-router 를 import 하지 않는다", () => {
    const hits: string[] = [];
    for (const file of walkFiles(AUTH_DIR)) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      if (/\.test\./.test(file)) continue;
      const src = readFileSync(file, "utf8");
      if (/from\s+["']react-router(?:-dom)?["']/.test(src)) {
        hits.push(file.slice(AUTH_DIR.length + 1));
      }
    }
    expect(hits, `auth 가 react-router 를 import: ${hits.join(", ")}`).toEqual([]);
  });

  it(
    "production vite build dist 에 design-gallery 와 강제 미리보기 규칙이 0건이다",
    () => {
      const viteBin = resolve(WEB_ROOT, "node_modules/.bin/vite");
      expect(existsSync(viteBin), "clients/web/node_modules/.bin/vite").toBe(true);
      const rule = forcedPreviewRulePattern(PREVIEW_SRC);
      const attr = previewAttributeName(PREVIEW_SRC);
      const outDir = mkdtempSync(join(tmpdir(), "momo-gallery-prod-"));
      try {
        execFileSync(viteBin, ["build", "--outDir", outDir, "--emptyOutDir"], {
          cwd: WEB_ROOT,
          env: { ...process.env, VITE_DESIGN_GALLERY: "" },
          stdio: "pipe",
          timeout: 180_000,
        });
        const galleryHits: string[] = [];
        const previewHits: string[] = [];
        const markerHits: string[] = [];
        for (const file of walkFiles(outDir)) {
          const bytes = readFileSync(file);
          const rel = file.slice(outDir.length + 1);
          if (bytes.includes("design-gallery")) galleryHits.push(rel);
          if (file.endsWith(".css")) {
            const css = bytes.toString("utf8");
            if (rule.test(css)) previewHits.push(rel);
          }
          if (bytes.includes("data-gallery-export")) markerHits.push(rel);
        }
        expect(
          galleryHits,
          `production dist 에 design-gallery: ${galleryHits.join(", ")}`
        ).toEqual([]);
        expect(
          previewHits,
          `production CSS 에 강제 미리보기 규칙 (${attr} :is(:hover)): ${previewHits.join(", ")}`
        ).toEqual([]);
        expect(
          markerHits,
          `production dist 에 data-gallery-export: ${markerHits.join(", ")}`
        ).toEqual([]);
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    },
    240_000
  );
});
