// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { Gallery } from "@/design/Gallery";
import {
  JUMP_LATEST_SHOW_DELAY_MS,
  UNREAD_PILL_EXIT_MS,
  UNREAD_PILL_MOTION,
} from "@/design/motion";
import {
  COMPOSER_FORMAT_BAR_CLASS,
  COMPOSER_FORMAT_DIVIDER_CLASS,
  COMPOSER_FORMAT_ITEM_CLASS,
  COMPOSER_FORMAT_TRAY_CLASS,
  formatItemClass,
} from "@/features/chat/ComposerFormatTray";
import { TOOLBAR_CLASS } from "@/features/timeline/MessageActions";
import {
  UNREAD_PILL_BADGE_CLASS,
  UNREAD_PILL_CLASS,
} from "@/features/timeline/UnreadPill";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// =============================================================================
// 떠 있는 것 한 벌 ① (#6505, 시안 7 D1 · D2 · D9).
//
// 한 시험이 셋(이동 알약 · 고른 글 서식 막대 · 줄 도구 막대)을 함께 훑어
// `--line-strong` 테두리 0개 · `toolbar-float` · 완전 알약 · 컴파일 치수/모션 ·
// D9 문서 표(8축 · 9줄) · 7개 언어 사전 키 · 갤러리 견본을 단정한다.
//
// 변조 증명: `UnreadPill.tsx`의 `UNREAD_PILL_CLASS`에 `border-line-strong`을
// 되돌리면 아래 「셋 중 --line-strong 0개」 단정이 즉시 빨개진다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(HERE, "..");
const REPO_ROOT = resolve(HERE, "../../../..");

const UNREAD_PILL_SRC = readFileSync(
  resolve(WEB_SRC, "features/timeline/UnreadPill.tsx"),
  "utf8"
);
const FORMAT_TRAY_SRC = readFileSync(
  resolve(WEB_SRC, "features/chat/ComposerFormatTray.tsx"),
  "utf8"
);
const MESSAGE_ACTIONS_SRC = readFileSync(
  resolve(WEB_SRC, "features/timeline/MessageActions.tsx"),
  "utf8"
);
const TOKENS_CSS = readFileSync(resolve(HERE, "tokens.css"), "utf8");
const MOTION_CSS = readFileSync(resolve(HERE, "motion.css"), "utf8");
const WALLPAPER_CSS = readFileSync(
  resolve(HERE, "appearance/conversationWallpaper.css"),
  "utf8"
);
const GALLERY_SRC = readFileSync(resolve(HERE, "Gallery.tsx"), "utf8");
const DS_README = readFileSync(
  resolve(REPO_ROOT, "docs/design-system/README.md"),
  "utf8"
);

const SEVEN_LOCALES = [
  "ko-KR",
  "en-US",
  "ja-JP",
  "es-419",
  "fr-FR",
  "zh-Hans",
  "zh-Hant",
] as const;

const NEW_TIMELINE_KEYS = ["timeline.unread.newLabel"] as const;
const NEW_COMMON_KEYS = [
  "common.floatingGallery.title",
  "common.floatingGallery.summary",
  "common.floatingGallery.pillsLabel",
  "common.floatingGallery.formatBarLabel",
  "common.floatingGallery.formatTriggerLabel",
] as const;

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(?<!:)\/\/.*$/gm, "");
}

function classTokens(cls: string): string[] {
  return cls.split(/\s+/).filter(Boolean);
}

function parseLightDarkHex(css: string, token: string): [string, string] {
  const match = css.match(
    new RegExp(`--${token}:\\s*light-dark\\(\\s*(#[0-9a-fA-F]{6})\\s*,\\s*(#[0-9a-fA-F]{6})\\s*\\);`)
  );
  if (!match) throw new Error(`tokens.css에 --${token} light-dark() 선언이 없다`);
  return [match[1], match[2]];
}

function relativeLuminance(hex: string): number {
  const channel = (start: number) => {
    const srgb = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(a: string, b: string): number {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
const koLocale = await koreanLocale();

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
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("떠 있는 것 셋(알약 · 서식 막대 · 줄 도구 막대) — --line-strong 0개 (#6505)", () => {
  const FLOATING_SURFACES = [
    { name: "이동 알약 (UnreadPill)", className: UNREAD_PILL_CLASS, source: UNREAD_PILL_SRC },
    {
      name: "고른 글 서식 막대 (ComposerFormatTray)",
      className: COMPOSER_FORMAT_TRAY_CLASS,
      source: FORMAT_TRAY_SRC,
    },
    { name: "줄 도구 막대 (MessageHoverToolbar)", className: TOOLBAR_CLASS, source: MESSAGE_ACTIONS_SRC },
  ] as const;

  it("셋 가운데 border-line-strong 또는 shadow-lg 를 입은 것이 0개이고 모두 toolbar-float + rounded-full 이다", () => {
    const withLineStrong = FLOATING_SURFACES.filter(({ className }) =>
      /\bborder-line-strong\b/.test(className)
    ).map(({ name }) => name);
    expect(withLineStrong).toEqual([]);

    const withShadowLg = FLOATING_SURFACES.filter(({ className }) =>
      /\bshadow-lg\b/.test(className)
    ).map(({ name }) => name);
    expect(withShadowLg).toEqual([]);

    for (const { name, className } of FLOATING_SURFACES) {
      const tokens = classTokens(className);
      expect(tokens, `${name} toolbar-float`).toContain("toolbar-float");
      expect(tokens, `${name} rounded-full`).toContain("rounded-full");
    }
  });

  it("셋의 소스 코드에 손으로 적은 border-line-strong 이나 \\d+ms 리터럴이 없다", () => {
    for (const { name, source } of FLOATING_SURFACES) {
      const code = codeOnly(source);
      expect(code, `${name} 소스 border-line-strong`).not.toMatch(/\bborder-line-strong\b/);
      expect(code, `${name} 소스 손기입 ms`).not.toMatch(/\b\d+ms\b/);
    }
  });
});

describe("컴파일 CSS · 모션 사다리 · 대비 검증 (시안 7 D1 · D2)", () => {
  it("알약 · 서식 막대 · 툴팁 자판 칩 클래스가 기대 토큰으로 컴파일된다", async () => {
    const candidates = [
      ...classTokens(UNREAD_PILL_CLASS),
      ...classTokens(UNREAD_PILL_BADGE_CLASS),
      ...classTokens(COMPOSER_FORMAT_TRAY_CLASS),
      ...classTokens(COMPOSER_FORMAT_BAR_CLASS),
      ...classTokens(COMPOSER_FORMAT_ITEM_CLASS),
      ...classTokens(COMPOSER_FORMAT_DIVIDER_CLASS),
      ...classTokens(TOOLBAR_CLASS),
      "tooltip-surface",
      "tooltip-keycap",
    ];
    const css = await compileTokensCss(candidates);

    // 알약: 32px 높이 · 완전 알약 · 12px 굵게(600) · 재료 toolbar-float(= 맑은 유리 `glass-clear` #8126: 테는 유리 테 그림자가 그린다)
    expect(css).toMatch(/\.h-control\s*\{[^}]*height:\s*var\(--spacing-control\)/);
    expect(TOKENS_CSS).toMatch(/--spacing-control:\s*32px;/);
    expect(TOKENS_CSS).toMatch(/@media\s*\(hover:\s*none\)\s*\{\s*\[data-unread-pill\]\s*\{\s*min-block-size:\s*var\(--tap-target\);/);
    expect(css).toMatch(/--font-weight-semibold:\s*600/);
    expect(css).toMatch(
      /\.font-semibold\s*\{[^}]*font-weight:\s*(?:var\(--font-weight-semibold\)|600)/
    );
    expect(css).toMatch(/\.toolbar-float\s*\{\s*border:\s*0;\s*background-color:\s*var\(--glass-clear\);\s*box-shadow:\s*var\(--glass-clear-rim\);/);
    expect(css).toMatch(/\.toolbar-float\s*\{[^@]*[^-]backdrop-filter:\s*blur\(12px\) saturate\(1\.5\);/);
    // 투명도 줄이기 · 고대비: 불투명 면이고 흐림이 없다.
    for (const query of ["prefers-reduced-transparency: reduce", "prefers-contrast: more"]) {
      const block = new RegExp(`\\.toolbar-float\\s*\\{[\\s\\S]*?@media \\(${query}\\) \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      expect(block, query).toMatch(/background-color:\s*var\(--surface\);/);
      expect(block, query).toMatch(/[^-]backdrop-filter:\s*none;/);
    }
    expect(WALLPAPER_CSS).toContain(".toolbar-float");
    // 바탕 그림 위에서도 유리다. 흐린 글자만 그림에 맞춘 색으로 바꾼다.
    expect(WALLPAPER_CSS).toMatch(
      /\.timeline-inset:has\(>\s*\.wallpaper-surface\[data-fixed\]\)\s*\.toolbar-float,\s*:root\[data-wallpaper-live\]:has\(\.timeline-inset\s*>\s*\.wallpaper-surface\[data-fixed\]\)\s*\.composer-format-tray\.toolbar-float\s*\{\s*--ink-muted:\s*var\(--conversation-ink-muted\);\s*\}/
    );

    // 이동 알약의 가로 여백 13(px-float-pill). 서식 막대: 안쪽 5(p-float-bar) · 사이 2(gap-toolbar) · 단추 32 원(size-control rounded-full) · 구분선 1×16(w-px h-4 bg-line)
    expect(css).toMatch(/\.px-float-pill\s*\{[^}]*padding-inline:\s*var\(--spacing-float-pill\)/);
    expect(TOKENS_CSS).toMatch(/--spacing-float-pill:\s*13px;/);
    expect(css).toMatch(/\.p-float-bar\s*\{[^}]*padding:\s*var\(--spacing-float-bar\)/);
    expect(TOKENS_CSS).toMatch(/--spacing-float-bar:\s*5px;/);
    expect(css).toMatch(/\.gap-toolbar\s*\{[^}]*gap:\s*var\(--spacing-toolbar\)/);
    expect(TOKENS_CSS).toMatch(/--spacing-toolbar:\s*2px;/);
    expect(css).toMatch(/\.size-control\s*\{[^}]*width:\s*var\(--spacing-control\)/);
    expect(css).toMatch(/\.w-px\s*\{[^}]*width:\s*var\(--spacing-px\)/);
    expect(css).toMatch(/\.h-4\s*\{[^}]*height:\s*var\(--spacing-4\)/);

    // 서식 막대와 줄 도구 막대의 나타남: 같은 유틸(motion-fast-enter · --motion-fast 180ms) · 동작 줄이기 0ms
    const trayTokens = classTokens(COMPOSER_FORMAT_TRAY_CLASS);
    const hoverBarTokens = classTokens(TOOLBAR_CLASS);
    expect(trayTokens).toContain("motion-fast-enter");
    expect(hoverBarTokens).toContain("motion-fast-enter");
    expect(trayTokens).toContain("motion-reduce:animate-none");
    expect(hoverBarTokens).toContain("motion-reduce:animate-none");
    const fastMatch = MOTION_CSS.match(/--motion-fast:\s*(\d+)ms;/);
    expect(Number(fastMatch?.[1])).toBe(180);
    expect(MOTION_CSS).toMatch(
      /@utility motion-fast-enter\s*\{[\s\S]*motion-fade-in var\(--motion-fast\) var\(--motion-ease-standard\)\s*backwards/
    );
    const reducedBlock =
      MOTION_CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
    const reducedFastMatch = reducedBlock.match(/--motion-fast:\s*(\d+)ms;/);
    expect(Number(reducedFastMatch?.[1])).toBe(0);
    expect(css).toMatch(
      /\.motion-fast-enter\s*\{[^}]*animation:\s*motion-fade-in var\(--motion-fast\) var\(--motion-ease-standard\) backwards/
    );
    expect(css).toMatch(
      /@media \(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.motion-reduce\\:animate-none\s*\{[^}]*animation:\s*none/
    );

    // 알약 움직임: 240ms 뒤 180ms 6px 오름 / 120ms 사라짐 / 동작 줄이기 0
    expect(JUMP_LATEST_SHOW_DELAY_MS).toBe(240);
    expect(UNREAD_PILL_EXIT_MS).toBe(120);
    expect(UNREAD_PILL_MOTION).toContain("motion-pill-enter");
    expect(UNREAD_PILL_MOTION).toContain("motion-pill-exit");
    expect(UNREAD_PILL_MOTION).toContain("motion-reduce:animate-none");
    expect(MOTION_CSS).toMatch(/--motion-distance-pill:\s*6px;/);
    expect(MOTION_CSS).toMatch(
      /@utility motion-pill-enter\s*\{[\s\S]*motion-pill-in var\(--motion-fast\) var\(--motion-ease-standard\) backwards/
    );
    expect(MOTION_CSS).toMatch(
      /@utility motion-pill-exit\s*\{[\s\S]*motion-pill-out var\(--motion-instant\) var\(--motion-ease-standard\) both/
    );

    // 툴팁 자판 칩: --surface 면 + --radius-sm + --text-timestamp(11px) 모노
    expect(css).toMatch(/\.tooltip-keycap\s*\{[\s\S]*background-color:\s*var\(--surface\)/);
    expect(css).toMatch(/\.tooltip-keycap\s*\{[\s\S]*border-radius:\s*var\(--radius-sm\)/);
    expect(css).toMatch(/\.tooltip-keycap\s*\{[\s\S]*font-size:\s*var\(--text-timestamp\)/);
  });

  it("잉크 수 배지(--on-primary on --primary)와 툴팁 자판 칩(--ink on --surface)이 밝게·어둡게 모두 4.5:1 이상이다", () => {
    const primary = parseLightDarkHex(TOKENS_CSS, "primary");
    const onPrimary = parseLightDarkHex(TOKENS_CSS, "on-primary");
    const ink = parseLightDarkHex(TOKENS_CSS, "ink");
    const surface = parseLightDarkHex(TOKENS_CSS, "surface");
    for (const [scheme, idx] of [["light", 0], ["dark", 1]] as const) {
      expect(
        contrastRatio(onPrimary[idx], primary[idx]),
        `잉크 수 배지 (${scheme})`
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(ink[idx], surface[idx]),
        `툴팁 자판 칩 (${scheme})`
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("디자인 시스템 문서 「떠 있는 것」 표 (시안 7 D9) · 7개 언어 · 갤러리 견본", () => {
  it("docs/design-system/README.md §2.18 표가 시안 7 D9의 8축과 9개 표면 줄을 빠짐없이 담는다", () => {
    const start = DS_README.indexOf("### 2.18 떠 있는 것");
    expect(start).toBeGreaterThan(-1);
    const nextSection = DS_README.indexOf("\n---", start);
    const section = DS_README.slice(start, nextSection > start ? nextSection : undefined);

    const requiredColumns = [
      "모서리",
      "테두리",
      "면",
      "그림자 단",
      "유리 배경 위",
      "나타남 / 사라짐",
      "누르는 자리",
      "초점 고리",
      "폰 대응",
    ];
    const headerLine = section
      .split("\n")
      .find((line) => line.startsWith("| 표면 |"));
    expect(headerLine, "D9 표 머리줄").toBeDefined();
    for (const col of requiredColumns) {
      expect(headerLine, `D9 열 누락: ${col}`).toContain(col);
    }

    const requiredRows = [
      "위 · 아래 이동 알약",
      "고른 글 서식 막대",
      "줄 도구 막대",
      "공용 툴팁",
      "입력창 카드",
      "메뉴",
      "팝오버",
      "대화 상자",
      "입력창 위 띠",
    ];
    for (const row of requiredRows) {
      expect(section, `D9 줄 누락: ${row}`).toContain(`| ${row}`);
    }

    // 값 단정: 표가 줄과 축만 적지 않고 시안 7 D2 · D9 값을 실제로 지킨다.
    const parseCells = (line: string) =>
      line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim());
    const headers = parseCells(headerLine!);
    const rowMap = new Map<string, Record<string, string>>();
    for (const line of section.split("\n")) {
      if (!line.startsWith("| ") || line.startsWith("| 표면 |") || line.startsWith("|---")) continue;
      const cells = parseCells(line);
      const record: Record<string, string> = {};
      headers.forEach((col, i) => {
        record[col] = cells[i] ?? "";
      });
      rowMap.set(cells[0] ?? "", record);
    }

    const formatTrayRow = [...rowMap.entries()].find(([k]) => k.startsWith("고른 글 서식 막대"))?.[1];
    const hoverBarRow = [...rowMap.entries()].find(([k]) => k.startsWith("줄 도구 막대"))?.[1];
    expect(formatTrayRow, "서식 막대 줄").toBeDefined();
    expect(hoverBarRow, "줄 도구 막대 줄").toBeDefined();
    expect(formatTrayRow?.["나타남 / 사라짐"]).toBe(hoverBarRow?.["나타남 / 사라짐"]);
    expect(formatTrayRow?.["나타남 / 사라짐"]).toContain(`180${"ms"}`);
    expect(formatTrayRow?.["나타남 / 사라짐"]).toContain("motion-fast-enter");
    expect(formatTrayRow?.["나타남 / 사라짐"]).toContain("사라짐 즉시");
    expect(formatTrayRow?.["나타남 / 사라짐"]).toContain(`동작 줄이기 0${"ms"}`);

    const bandRow = [...rowMap.entries()].find(([k]) => k.startsWith("입력창 위 띠"))?.[1];
    expect(bandRow, "입력창 위 띠 줄").toBeDefined();
    expect(bandRow?.["테두리"]).toBe("없음");
    expect(bandRow?.["면"]).toContain("--surface-muted");
    expect(bandRow?.["나타남 / 사라짐"]).toBe("없음(자리를 차지하는 줄)");
    expect(bandRow?.["누르는 자리"]).toContain("「보기」 32");
    expect(bandRow?.["누르는 자리"]).toContain("띠 40");

    // §2.6 사다리 표가 §2.18(메뉴·팝오버 열림 240 / 닫힘 180)과 어긋나지 않는다.
    const fastLine = DS_README.split("\n").find((line) => line.startsWith("| `--motion-fast` |"));
    const standardLine = DS_README.split("\n").find((line) =>
      line.startsWith("| `--motion-standard` |")
    );
    expect(fastLine, "§2.6 --motion-fast 줄").toContain("메뉴·팝오버 닫힘");
    expect(standardLine, "§2.6 --motion-standard 줄").toContain("메뉴·팝오버 열림");
  });

  it("새로 더한 사전 키가 7개 언어 장부 모두에 비어 있지 않은 값으로 들어 있다", () => {
    for (const locale of SEVEN_LOCALES) {
      const timeline = JSON.parse(
        readFileSync(
          resolve(REPO_ROOT, `packages/momo-core/src/i18n/catalogs/${locale}/timeline.json`),
          "utf8"
        )
      ) as Record<string, string>;
      for (const key of NEW_TIMELINE_KEYS) {
        expect(timeline[key]?.trim().length ?? 0, `${locale} ${key}`).toBeGreaterThan(0);
      }

      const common = JSON.parse(
        readFileSync(
          resolve(REPO_ROOT, `packages/momo-core/src/i18n/catalogs/${locale}/common.json`),
          "utf8"
        )
      ) as Record<string, string>;
      for (const key of NEW_COMMON_KEYS) {
        expect(common[key]?.trim().length ?? 0, `${locale} ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("갤러리에 「떠 있는 것」 견본(알약 · 서식 막대 · 툴팁 자판 칩 · 도구 줄 Aa 단추)이 렌더된다", () => {
    mountedHost = document.createElement("div");
    document.body.append(mountedHost);
    mountedRoot = createRoot(mountedHost);
    act(() => {
      mountedRoot?.render(
        <LocaleProvider locale={koLocale}>
          <MemoryRouter>
            <Gallery />
          </MemoryRouter>
        </LocaleProvider>
      );
    });
    const section = mountedHost.querySelector('[data-testid="floating-surface-gallery"]');
    expect(section).not.toBeNull();

    const pillLatest = section?.querySelector('[data-testid="gallery-jump-latest"]');
    const pillCount = section?.querySelector('[data-testid="gallery-jump-latest-count"]');
    const pillUp = section?.querySelector('[data-testid="gallery-jump-unread"]');
    expect(pillLatest && pillCount && pillUp).toBeTruthy();
    expect(pillCount?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("3");
    expect(pillUp?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("5");

    const formatBar = section?.querySelector('[data-testid="gallery-format-bar"]');
    expect(formatBar).not.toBeNull();
    expect(formatBar?.querySelector("[data-format-divider]")).not.toBeNull();
    const formatButtons = [...(formatBar?.querySelectorAll("button") ?? [])];
    expect(formatButtons).toHaveLength(4);
    expect(formatButtons[0]?.className).toBe(formatItemClass(true, false));
    for (const restButton of formatButtons.slice(1)) {
      expect(restButton.className).toBe(formatItemClass(false, false));
    }
    const gallerySectionStart = GALLERY_SRC.indexOf("function FloatingSurfaceGallery()");
    expect(gallerySectionStart).toBeGreaterThan(-1);
    const gallerySectionEnd = GALLERY_SRC.indexOf("function GalleryBody()", gallerySectionStart);
    expect(gallerySectionEnd).toBeGreaterThan(gallerySectionStart);
    const galleryFloatingSrc = GALLERY_SRC.slice(gallerySectionStart, gallerySectionEnd);
    expect(galleryFloatingSrc).toContain("formatItemClass(true, false)");
    expect(galleryFloatingSrc).toContain("formatItemClass(false, false)");
    expect(galleryFloatingSrc).not.toContain("bg-accent-soft");
    const caps = [...(formatBar?.querySelectorAll('[data-testid="tooltip"] kbd') ?? [])].map(
      (node) => node.textContent
    );
    expect(caps).toEqual(["⌘", "B"]);

    const trigger = section?.querySelector('[data-testid="gallery-format-trigger"]');
    expect(trigger?.getAttribute("aria-label")).toBe("서식");
    expect(trigger?.querySelector("svg.lucide-case-sensitive")).not.toBeNull();
  });
});
