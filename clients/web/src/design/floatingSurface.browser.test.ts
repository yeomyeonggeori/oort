import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { TOOLTIP_MOTION } from "@/design/motion";
import { TOOLTIP_CLASS, TOOLTIP_SIDE_CLASS } from "@/design/ui/tooltip";
import {
  COMPOSER_FORMAT_BAR_CLASS,
  COMPOSER_FORMAT_DIVIDER_CLASS,
  COMPOSER_FORMAT_ITEM_CLASS,
} from "@/features/chat/ComposerFormatTray";
import { TOOLBAR_CLASS } from "@/features/timeline/MessageActions";
import {
  UNREAD_PILL_BADGE_CLASS,
  UNREAD_PILL_CLASS,
} from "@/features/timeline/UnreadPill";

// =============================================================================
// 떠 있는 것 한 벌 ① 실제 엔진 계산값 시험 (#6505, 시안 7 D1 · D2 · D9).
//
// 컴포넌트가 실제로 쓰는 클래스 상수를 Tailwind v4 컴파일러에 먹여 Chromium · WebKit에서
// 밝게/어둡게 계산된 값(알약 높이 32 · 터치 44 · 완전 알약 · 테두리 --line 70% · shadow-sm ·
// 글자 12 굵기 600 · 잉크 수 배지 · 180ms 6px 오름 / 120ms 사라짐 / 동작 줄이기 0 · 서식 막대
// 완전 알약 · 안쪽 4 · 사이 2 · 단추 32 원 · 구분선 1×16 · 툴팁 자판 칩)을 잰다.
// =============================================================================

const split = (cls: string) => cls.split(/\s+/).filter(Boolean);

const CANDIDATES = [
  ...split(UNREAD_PILL_CLASS),
  ...split(UNREAD_PILL_BADGE_CLASS),
  ...split(COMPOSER_FORMAT_BAR_CLASS),
  ...split(COMPOSER_FORMAT_ITEM_CLASS),
  ...split(COMPOSER_FORMAT_DIVIDER_CLASS),
  ...split(TOOLBAR_CLASS),
  ...split(TOOLTIP_CLASS),
  ...split(TOOLTIP_SIDE_CLASS.top),
  ...split(TOOLTIP_MOTION),
  "inline-flex",
  "items-center",
  "gap-1",
  "gap-2",
  "tooltip-keycap",
  "bg-line",
  "bg-line-strong",
  "bg-surface",
  "bg-muted-soft",
  "bg-primary",
  "text-on-primary",
  "shadow-sm",
  "shadow-lg",
  "relative",
];

function parseColor(value: string): [number, number, number, number] {
  const body = value.startsWith("color(")
    ? value.slice("color(".length).replace(/^\s*[a-z0-9-]+\s+/i, "")
    : value;
  const nums = (body.match(/-?\d*\.?\d+(?:e-?\d+)?%?/g) ?? []).map((n) =>
    n.endsWith("%") ? Number.parseFloat(n) / 100 : Number.parseFloat(n)
  );
  if (value.startsWith("color(")) {
    return [nums[0], nums[1], nums[2], nums[3] ?? 1];
  }
  return [nums[0] / 255, nums[1] / 255, nums[2] / 255, nums[3] ?? 1];
}

function splitShadowLayers(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "none") return [];
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      layers.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  layers.push(trimmed.slice(start).trim());
  return layers.filter(Boolean);
}

/**
 * Tailwind v4 `.shadow-sm` 유틸리티는 합성용 빈 자리(`--tw-inset-shadow` 등 4개의 `0 0 #0000`)를
 * 앞에 붙여 직렬화하고, `--shadow-sm` 토큰도 반대 스킴 겹을 알파 0으로 둔다.
 * 실제로 보이는(알파 > 0) 겹만 남겨 같은 페이지의 `.shadow-sm` 견본과 1:1로 견준다.
 */
function visibleShadowLayers(raw: string): string {
  return splitShadowLayers(raw)
    .filter((layer) => {
      const color = layer.match(/(?:rgba?|hsla?|oklch|oklab|color)\([^)]+\)|transparent/i)?.[0];
      if (!color) return true;
      if (color.toLowerCase() === "transparent") return false;
      return parseColor(color)[3] > 0;
    })
    .join(", ");
}

const px = (value: string) => Number.parseFloat(value);

function html(css: string): string {
  return `<!doctype html><html lang="ko"><head><style>${css}
body { margin: 0; padding: 80px 40px; }
</style></head><body>
<div id="line-ref" class="bg-line"></div>
<div id="line-strong-ref" class="bg-line-strong"></div>
<div id="surface-ref" class="bg-surface"></div>
<div id="muted-soft-ref" class="bg-muted-soft"></div>
<div id="primary-ref" class="bg-primary text-on-primary"></div>
<div id="shadow-sm-ref" class="shadow-sm"></div>
<div id="shadow-lg-ref" class="shadow-lg"></div>

<button id="pill-open" type="button" data-unread-pill="" data-state="open" class="${UNREAD_PILL_CLASS}">
  <span>새 메시지</span>
  <span id="pill-badge" class="${UNREAD_PILL_BADGE_CLASS}" data-numeric>3</span>
</button>
<button id="pill-closed" type="button" data-unread-pill="" data-state="closed" class="${UNREAD_PILL_CLASS}">
  <span>최신 메시지로 이동</span>
</button>

<div id="format-bar" role="toolbar" class="${COMPOSER_FORMAT_BAR_CLASS}">
  <button id="format-item" type="button" class="${COMPOSER_FORMAT_ITEM_CLASS}">B</button>
  <div id="format-divider" class="${COMPOSER_FORMAT_DIVIDER_CLASS}"></div>
</div>

<div style="position:relative;margin-top:80px;display:inline-flex">
  <span id="tip" data-side="top" class="${TOOLTIP_CLASS} inline-flex items-center gap-2 ${TOOLTIP_SIDE_CLASS.top} ${TOOLTIP_MOTION}">
    <span>굵게</span>
    <span class="inline-flex items-center gap-1"><kbd id="tip-kbd" class="tooltip-keycap">⌘</kbd><kbd class="tooltip-keycap">B</kbd></span>
  </span>
</div>
</body></html>`;
}

describe("떠 있는 것 계산된 값 (시안 7 D1 · D2 · D9)", () => {
  it("Tailwind v4 shadow-sm의 빈 합성 겹을 걷어내면 toolbar-float의 --shadow-sm과 보이는 겹이 일치한다", async () => {
    const css = await compileTokensCss(["toolbar-float", "shadow-sm", "shadow-lg"]);
    const varSm = css.match(/--shadow-sm:\s*([\s\S]*?);/)?.[1] ?? "";
    const varLg = css.match(/--shadow-lg:\s*([\s\S]*?);/)?.[1] ?? "";
    const twSmRaw = css.match(/\.shadow-sm\s*\{[\s\S]*?--tw-shadow:\s*([\s\S]*?);/)?.[1] ?? "";
    const resolveScheme = (value: string, scheme: "light" | "dark") =>
      value
        .replace(/var\(--tw-shadow-color,\s*(light-dark\([^)]+\([^)]+\)[^)]+\([^)]+\)\))\)/g, "$1")
        .replace(/light-dark\(\s*([^)]+\))\s*,\s*([^)]+\))\s*\)/g, (_, light: string, dark: string) =>
          scheme === "light" ? light : dark
        )
        .replace(/\s+/g, " ")
        .trim();
    const twEmptySlots = Array.from({ length: 4 }, () => "transparent 0px 0px 0px 0px").join(", ");

    for (const scheme of ["light", "dark"] as const) {
      const fromVar = visibleShadowLayers(resolveScheme(varSm, scheme));
      const fromUtility = visibleShadowLayers(`${twEmptySlots}, ${resolveScheme(twSmRaw, scheme)}`);
      const fromLg = visibleShadowLayers(resolveScheme(varLg, scheme));
      expect(fromVar, `${scheme} --shadow-sm 비어 있지 않음`).not.toBe("");
      expect(fromVar, `${scheme} --shadow-sm === .shadow-sm`).toBe(fromUtility);
      expect(fromVar, `${scheme} --shadow-sm !== --shadow-lg`).not.toBe(fromLg);
    }
    expect(visibleShadowLayers("none")).toBe("");
  });

  it.skipIf(ENGINES.length === 0)(
    "알약 32(터치 44) · 알약 테두리 --line 70% · shadow-sm · 12 굵기 600 · 모션 180/120/0 · 서식 막대 4/2/32/구분선 · 툴팁 칩",
    async () => {
      const css = await compileTokensCss(CANDIDATES);
      const playwright = await import("playwright");
      const problems: string[] = [];
      const eq = (label: string, actual: number, want: number, tol = 0.51) => {
        if (!(Math.abs(actual - want) <= tol)) {
          problems.push(`${label}: ${actual}, 기대 ${want}`);
        }
      };

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const colorScheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({
              viewport: { width: 900, height: 600 },
              colorScheme,
            });
            try {
              const page = await ctx.newPage();
              await page.setContent(html(css));
              const m = await page.evaluate(() => {
                const g = (id: string) => getComputedStyle(document.getElementById(id)!);
                const r = (id: string) => document.getElementById(id)!.getBoundingClientRect();
                return {
                  lineRef: g("line-ref").backgroundColor,
                  lineStrongRef: g("line-strong-ref").backgroundColor,
                  surfaceRef: g("surface-ref").backgroundColor,
                  mutedSoftRef: g("muted-soft-ref").backgroundColor,
                  primaryBgRef: g("primary-ref").backgroundColor,
                  onPrimaryColorRef: g("primary-ref").color,
                  shadowSmRef: g("shadow-sm-ref").boxShadow,
                  shadowLgRef: g("shadow-lg-ref").boxShadow,
                  pill: {
                    h: r("pill-open").height,
                    radius: g("pill-open").borderTopLeftRadius,
                    borderWidth: g("pill-open").borderTopWidth,
                    borderColor: g("pill-open").borderTopColor,
                    boxShadow: g("pill-open").boxShadow,
                    bg: g("pill-open").backgroundColor,
                    backdrop: g("pill-open").backdropFilter,
                    fontSize: g("pill-open").fontSize,
                    fontWeight: g("pill-open").fontWeight,
                    padLeft: g("pill-open").paddingLeft,
                    padRight: g("pill-open").paddingRight,
                    animName: g("pill-open").animationName,
                    animDuration: g("pill-open").animationDuration,
                    pillDistance: g("pill-open").getPropertyValue("--motion-distance-pill").trim(),
                  },
                  pillClosed: {
                    animName: g("pill-closed").animationName,
                    animDuration: g("pill-closed").animationDuration,
                    pointerEvents: g("pill-closed").pointerEvents,
                  },
                  badge: {
                    h: r("pill-badge").height,
                    radius: g("pill-badge").borderTopLeftRadius,
                    bg: g("pill-badge").backgroundColor,
                    color: g("pill-badge").color,
                  },
                  bar: {
                    h: r("format-bar").height,
                    radius: g("format-bar").borderTopLeftRadius,
                    borderWidth: g("format-bar").borderTopWidth,
                    borderColor: g("format-bar").borderTopColor,
                    boxShadow: g("format-bar").boxShadow,
                    padTop: g("format-bar").paddingTop,
                    padLeft: g("format-bar").paddingLeft,
                    gap: g("format-bar").columnGap,
                    backdrop: g("format-bar").backdropFilter,
                  },
                  item: {
                    w: r("format-item").width,
                    h: r("format-item").height,
                    radius: g("format-item").borderTopLeftRadius,
                  },
                  divider: {
                    w: r("format-divider").width,
                    h: r("format-divider").height,
                  },
                  tip: {
                    bg: g("tip").backgroundColor,
                    radius: g("tip").borderTopLeftRadius,
                    fontSize: g("tip").fontSize,
                    padTop: g("tip").paddingTop,
                    padLeft: g("tip").paddingLeft,
                  },
                  kbd: {
                    bg: g("tip-kbd").backgroundColor,
                    radius: g("tip-kbd").borderTopLeftRadius,
                    fontSize: g("tip-kbd").fontSize,
                    fontWeight: g("tip-kbd").fontWeight,
                  },
                };
              });

              const at = `${engine} ${colorScheme}`;
              const line = parseColor(m.lineRef);
              const pillBorder = parseColor(m.pill.borderColor);
              const barBorder = parseColor(m.bar.borderColor);
              const shadowSmVisible = visibleShadowLayers(m.shadowSmRef);
              const shadowLgVisible = visibleShadowLayers(m.shadowLgRef);
              const pillShadowVisible = visibleShadowLayers(m.pill.boxShadow);
              const barShadowVisible = visibleShadowLayers(m.bar.boxShadow);

              if (!shadowSmVisible) {
                problems.push(`${at} shadow-sm 견본 그림자가 비어 있음: 잰 값 "${m.shadowSmRef}"`);
              }

              // 알약 (포인터 32)
              eq(`${at} 알약 높이`, m.pill.h, 32);
              if (px(m.pill.radius) < m.pill.h / 2) {
                problems.push(`${at} 알약이 완전 알약 아님: 잰 값 "${m.pill.radius}", 기대 ≥ ${m.pill.h / 2}px`);
              }
              eq(`${at} 알약 테두리 두께`, px(m.pill.borderWidth), 1);
              eq(`${at} 알약 테두리 알파(--line 70%)`, pillBorder[3], 0.7 * line[3], 0.02);
              if (m.pill.borderColor === m.lineStrongRef) {
                problems.push(`${at} 알약에 --line-strong 사용: 잰 값 "${m.pill.borderColor}", 금지 "${m.lineStrongRef}"`);
              }
              if (pillShadowVisible !== shadowSmVisible) {
                problems.push(
                  `${at} 알약 그림자가 shadow-sm 아님: 잰 값 "${pillShadowVisible}" (원본 "${m.pill.boxShadow}"), 기대 "${shadowSmVisible}" (shadow-sm 원본 "${m.shadowSmRef}")`
                );
              }
              if (shadowLgVisible && pillShadowVisible === shadowLgVisible) {
                problems.push(
                  `${at} 알약에 shadow-lg 사용: 잰 값 "${pillShadowVisible}", shadow-lg "${shadowLgVisible}"`
                );
              }
              eq(`${at} 알약 글자 크기`, px(m.pill.fontSize), 12);
              eq(`${at} 알약 글자 굵기`, Number(m.pill.fontWeight), 600, 0);
              eq(`${at} 알약 왼쪽 안쪽`, px(m.pill.padLeft), 12);
              eq(`${at} 알약 오른쪽 안쪽`, px(m.pill.padRight), 12);
              if (m.pill.animName !== "motion-pill-in") {
                problems.push(`${at} 알약 나타남: 잰 값 "${m.pill.animName}", 기대 "motion-pill-in"`);
              }
              eq(`${at} 알약 나타남 시간(s)`, Number.parseFloat(m.pill.animDuration), 0.18, 0.005);
              eq(`${at} 알약 오름 거리`, px(m.pill.pillDistance), 6, 0);
              if (m.pillClosed.animName !== "motion-pill-out") {
                problems.push(`${at} 알약 사라짐: 잰 값 "${m.pillClosed.animName}", 기대 "motion-pill-out"`);
              }
              eq(`${at} 알약 사라짐 시간(s)`, Number.parseFloat(m.pillClosed.animDuration), 0.12, 0.005);
              if (m.pillClosed.pointerEvents !== "none") {
                problems.push(`${at} 사라짐 중 pointer-events: 잰 값 "${m.pillClosed.pointerEvents}", 기대 "none"`);
              }

              // 잉크 수 배지
              eq(`${at} 잉크 배지 높이`, m.badge.h, 19);
              if (m.badge.bg !== m.primaryBgRef) {
                problems.push(`${at} 배지 바탕이 --primary 아님: 잰 값 "${m.badge.bg}", 기대 "${m.primaryBgRef}"`);
              }
              if (m.badge.color !== m.onPrimaryColorRef) {
                problems.push(`${at} 배지 글자가 --on-primary 아님: 잰 값 "${m.badge.color}", 기대 "${m.onPrimaryColorRef}"`);
              }

              // 서식 막대
              eq(`${at} 서식 막대 높이(32+8+2)`, m.bar.h, 42);
              if (px(m.bar.radius) < m.bar.h / 2) {
                problems.push(`${at} 서식 막대가 완전 알약 아님: 잰 값 "${m.bar.radius}", 기대 ≥ ${m.bar.h / 2}px`);
              }
              eq(`${at} 서식 막대 안쪽 위`, px(m.bar.padTop), 4);
              eq(`${at} 서식 막대 안쪽 왼쪽`, px(m.bar.padLeft), 4);
              eq(`${at} 서식 막대 단추 사이`, px(m.bar.gap), 2);
              eq(`${at} 서식 막대 테두리 두께`, px(m.bar.borderWidth), 1);
              eq(`${at} 서식 막대 테두리 알파(--line 70%)`, barBorder[3], 0.7 * line[3], 0.02);
              if (barShadowVisible !== shadowSmVisible) {
                problems.push(
                  `${at} 서식 막대 그림자가 shadow-sm 아님: 잰 값 "${barShadowVisible}" (원본 "${m.bar.boxShadow}"), 기대 "${shadowSmVisible}" (shadow-sm 원본 "${m.shadowSmRef}")`
                );
              }
              if (shadowLgVisible && barShadowVisible === shadowLgVisible) {
                problems.push(
                  `${at} 서식 막대에 shadow-lg 사용: 잰 값 "${barShadowVisible}", shadow-lg "${shadowLgVisible}"`
                );
              }
              eq(`${at} 서식 단추 폭`, m.item.w, 32);
              eq(`${at} 서식 단추 높이`, m.item.h, 32);
              if (px(m.item.radius) < 16) {
                problems.push(`${at} 서식 단추가 원 아님: 잰 값 "${m.item.radius}", 기대 ≥ 16px`);
              }
              eq(`${at} 서식 구분선 폭`, m.divider.w, 1);
              eq(`${at} 서식 구분선 높이`, m.divider.h, 16);

              // 툴팁 자판 칩
              if (m.tip.bg !== m.mutedSoftRef) {
                problems.push(`${at} 툴팁 면 변경됨: 잰 값 "${m.tip.bg}", 기대 "${m.mutedSoftRef}"`);
              }
              eq(`${at} 툴팁 반경`, px(m.tip.radius), 10);
              eq(`${at} 툴팁 글자`, px(m.tip.fontSize), 12);
              if (m.kbd.bg !== m.surfaceRef) {
                problems.push(`${at} 자판 칩 바탕이 --surface 아님: 잰 값 "${m.kbd.bg}", 기대 "${m.surfaceRef}"`);
              }
              if (m.kbd.bg === m.tip.bg) {
                problems.push(`${at} 자판 칩이 툴팁 면과 같음: 잰 값 "${m.kbd.bg}", 툴팁 면 "${m.tip.bg}"`);
              }
              eq(`${at} 자판 칩 반경`, px(m.kbd.radius), 6);
              eq(`${at} 자판 칩 글자`, px(m.kbd.fontSize), 11);
              eq(`${at} 자판 칩 굵기`, Number(m.kbd.fontWeight), 600, 0);

              // 동작 줄이기(ADR-0179 D9): 알약 나타남·사라짐 모두 움직임 0(duration 0s 또는 animation none)
              await page.emulateMedia({ reducedMotion: "reduce", colorScheme });
              const reduced = await page.evaluate(() => ({
                openAnim: getComputedStyle(document.getElementById("pill-open")!).animationName,
                openDur: Number.parseFloat(getComputedStyle(document.getElementById("pill-open")!).animationDuration),
                closedAnim: getComputedStyle(document.getElementById("pill-closed")!).animationName,
                closedDur: Number.parseFloat(getComputedStyle(document.getElementById("pill-closed")!).animationDuration),
              }));
              if (reduced.openAnim !== "none" && reduced.openDur !== 0) {
                problems.push(`${at} 정지인데 알약 나타남 ${reduced.openAnim} (${reduced.openDur}s)`);
              }
              if (reduced.closedAnim !== "none" && reduced.closedDur !== 0) {
                problems.push(`${at} 정지인데 알약 사라짐 ${reduced.closedAnim} (${reduced.closedDur}s)`);
              }

              // 좁은 화면(폭 390, tap-target): 알약 높이 44 그대로
              await page.setViewportSize({ width: 390, height: 844 });
              const narrowHeight = await page.evaluate(
                () => document.getElementById("pill-open")!.getBoundingClientRect().height
              );
              eq(`${at} 좁은 화면(390) 알약 높이`, narrowHeight, 44);
            } finally {
              await ctx.close();
            }
          }

          // 넓은 손가락 기기(1024, hasTouch → hover: none): [data-unread-pill] 높이 44 그대로
          const touchCtx = await browser.newContext({
            viewport: { width: 1024, height: 768 },
            hasTouch: true,
          });
          try {
            const touchPage = await touchCtx.newPage();
            await touchPage.setContent(html(css));
            const touchProbe = await touchPage.evaluate(() => ({
              hoverNone: matchMedia("(hover: none)").matches,
              height: document.getElementById("pill-open")!.getBoundingClientRect().height,
            }));
            if (touchProbe.hoverNone) {
              eq(`${engine} 넓은 손가락(hover:none) 알약 높이`, touchProbe.height, 44);
            }
          } finally {
            await touchCtx.close();
          }
        } finally {
          await browser.close();
        }
      }
      expect(problems).toEqual([]);
    },
    120_000
  );
});
