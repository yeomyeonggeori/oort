// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { AccentSwatch } from "./AccentSwatch";
import { captureShot } from "@/testing/screenshot";

// =============================================================================
// 강조색 칩의 투명 라디오가 그림을 바꾸는지 잰다 (#7135, #7045 검수 후속).
//
// 칩의 라디오는 누르는 자리(44) 전체를 투명하게 덮는다(`radio-cover`). 세그먼트 컨트롤에서는 반투명 비활성 묶음 안의 이
// 라디오 때문에 리눅스 크로미엄의 픽셀이 달라졌다(#7045). 칩은 비활성일 때 원만 흐리다(`theme-gallery.css`의 0.5). 그래서 실제
// 부품이 그린 마크업을 출하 CSS(`tokens.css` 컴파일 + `swatches.css` · 칩 색 바인딩)와 함께 설치된 엔진에 올리고,
// 같은 엔진 · 같은 상태에서 **입력칸만 감춘 대조 화면**(`display: none`)과 비교한다.
//
// 지키는 것(밝게 · 어둡게 × 활성 · 비활성 네 상태, 엔진마다, 같은 조건으로 두 번):
//   (1) 실제 칩과 대조 화면의 픽셀이 같다(허용치 없음). 라벨(누르는 자리)과 원의 자리 · 크기도 같다.
//   (2) 양성 대조: 입력칸을 불투명하게(`opacity: 1`) 바꾸면 비교가 차이를 잡는다(빈 비교가 아니다).
//   (3) 두 번 잰 값(다른 픽셀 수 · 최대 차이 · 스크린숏)이 같다. 두 번 모두 다르면 「수리 대상」으로 실패 글에 남는다.
//   (4) 누름: 활성 칩을 누르면 한 번 골라지고(change 1회), 비활성 칩은 눌러도 골라지지 않는다(0회).
// 상태마다 잰 값(다른 픽셀 수 · 최대 채널 차이 · 라벨의 x · y · 폭 · 높이)은 표로 찍는다(CI 기록에서 리눅스 값을 읽는다).
// 사보타주: `AccentSwatch.tsx`의 라벨에서 `radio-cover`를 빼면 라디오가 자기 크기로 서서 (1)이 붉다.
// =============================================================================

const TARGET = "seongun";
const DESIGN = join(dirname(fileURLToPath(import.meta.url)), "../../../design");
const RAW_CSS = ["themes/swatches.css", "themes/dawn.css", "themes/seongun.css"].map((p) => readFileSync(join(DESIGN, p), "utf8"));

type Kind = "enabled" | "disabled";
const KINDS: readonly Kind[] = ["enabled", "disabled"];

/** 실제 부품을 jsdom에 그려 한 줄(고른 「새벽」 + 재는 칩)을 마크업으로 받는다. 누름 횟수도 함께 센다. */
function render(kind: Kind) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSelect = vi.fn();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  act(() =>
    root.render(
      createElement("div", { className: "flex flex-wrap" }, [
        createElement(AccentSwatch, { key: "dawn", id: "dawn", label: "새벽", checked: true, onSelect: () => undefined }),
        createElement(AccentSwatch, { key: TARGET, id: TARGET, label: "성운", checked: false, onSelect, disabled: kind === "disabled", describedBy: kind === "disabled" ? "why" : undefined }),
      ])
    )
  );
  act(() => (host.querySelector(`[data-testid="accent-swatch-${TARGET}"]`) as HTMLElement).click());
  const selected = onSelect.mock.calls.length;
  // React는 제어되는 라디오의 `checked`를 프로퍼티로 둔다: 옮겨 싣는 마크업에는 속성으로 적는다.
  host.querySelectorAll("input").forEach((input) => input.toggleAttribute("checked", input.value === "dawn"));
  const html = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return { html, selected };
}

/** 입력칸에만 인라인 모양을 단다(대조 화면 · 양성 대조). */
function withInput(html: string, style: string): string {
  const out = html.replaceAll("<input ", `<input style="${style}" `);
  if (out === html || html.includes("<input style=")) throw new Error("입력칸을 찾지 못했다: 마크업 모양이 바뀌었다");
  return out;
}

const classesOf = (html: string) => [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

const page = (css: string, body: string) =>
  `<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; }
#host { display: inline-block; padding: 16px; }
</style></head><body class="bg-canvas text-ink"><div id="host">${body}</div></body></html>`;

/** 두 스크린숏의 다른 픽셀 수 · 채널 차이의 최댓값 · 다른 픽셀을 감싸는 상자(`segmented-control.browser.test.ts`와 같은 셈). */
async function pixelDiff(p: Page, a: Buffer, b: Buffer): Promise<{ count: number; max: number; text: string }> {
  return p.evaluate(async ([left, right]) => {
    const pixels = async (src: string) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    };
    const [x, y] = [await pixels(left!), await pixels(right!)];
    if (x.width !== y.width || x.height !== y.height) return { count: Infinity, max: Infinity, text: `(크기 ${x.width}×${x.height} ≠ ${y.width}×${y.height})` };
    let count = 0;
    let max = 0;
    const box = { l: x.width, t: x.height, r: -1, b: -1 };
    for (let i = 0; i < x.data.length; i += 4) {
      let d = 0;
      for (let k = 0; k < 4; k += 1) d = Math.max(d, Math.abs(x.data[i + k]! - y.data[i + k]!));
      if (d === 0) continue;
      count += 1;
      max = Math.max(max, d);
      const px = (i / 4) % x.width;
      const py = Math.floor(i / 4 / x.width);
      box.l = Math.min(box.l, px);
      box.t = Math.min(box.t, py);
      box.r = Math.max(box.r, px);
      box.b = Math.max(box.b, py);
    }
    return { count, max, text: `(다른 픽셀 ${count}/${x.width * x.height} · 최대 차이 ${max} · 상자 x${box.l}~${box.r} y${box.t}~${box.b})` };
  }, [a.toString("base64"), b.toString("base64")] as const);
}

describe("강조색 칩의 투명 라디오가 그림을 바꾸지 않는다 (#7135)", () => {
  const rendered = { enabled: render("enabled"), disabled: render("disabled") };

  it("부품의 누름: 활성 칩은 한 번 골라지고 비활성 칩은 0회다", () => {
    expect(rendered.enabled.selected).toBe(1);
    expect(rendered.disabled.selected).toBe(0);
    expect(rendered.disabled.html).toContain('aria-disabled="true"');
    expect(rendered.enabled.html).toContain("radio-cover");
  });

  it.skipIf(ENGINES.length === 0)(
    "밝게 · 어둡게 × 활성 · 비활성에서 입력칸만 감춘 대조 화면과 픽셀 · 자리가 같고, 두 번 재도 같으며, 불투명한 입력칸은 잡힌다",
    async () => {
      const html = { enabled: rendered.enabled.html, disabled: rendered.disabled.html };
      // `swatches.css`는 테마 변수(`--spacing-control`)를 읽기만 한다: 그 변수를 쓰는 유틸리티 하나를 후보에 넣어 컴파일 결과에 싣는다.
      const compiled = await compileTokensCss(["bg-canvas", "text-ink", "size-control", ...classesOf(html.enabled), ...classesOf(html.disabled)]);
      const css = [compiled, ...RAW_CSS].join("\n");
      expect(css).toContain(".accent-swatch-chip");
      expect(css).toContain('.accent-swatch[aria-disabled="true"] .accent-swatch-chip');
      expect(css).toContain(`[data-accent-swatch="${TARGET}"]`);
      const playwright = await import("playwright");
      const problems: string[] = [];
      const table: string[] = [];
      let compared = 0;

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const runs: Record<string, { count: number; max: number; shot: Buffer }>[] = [];
          for (const run of [1, 2]) {
            const seen: Record<string, { count: number; max: number; shot: Buffer }> = {};
            for (const colorScheme of ["light", "dark"] as const) {
              const ctx = await browser.newContext({ viewport: { width: 320, height: 200 }, colorScheme, reducedMotion: "reduce" });
              try {
                const p = await ctx.newPage();
                for (const kind of KINDS) {
                  const at = `${engine} ${colorScheme} ${kind} ${run}회`;
                  const shoot = async (body: string) => {
                    await p.setContent(page(css, body));
                    await p.mouse.move(319, 199);
                    const geo = await p.evaluate((target) => {
                      const label = document.querySelector(`[data-testid="accent-swatch-${target}"]`)!;
                      const chip = label.querySelector(".accent-swatch-chip")!;
                      const input = label.querySelector("input")!;
                      const r = (el: Element) => {
                        const b = el.getBoundingClientRect();
                        return [b.x, b.y, b.width, b.height];
                      };
                      return { label: r(label), chip: r(chip), inputOpacity: getComputedStyle(input).opacity, chipOpacity: getComputedStyle(chip).opacity, chipBg: getComputedStyle(chip).backgroundColor };
                    }, TARGET);
                    return { geo, shot: await captureShot(p.locator("#host"), { animations: "disabled" }) };
                  };
                  const product = await shoot(html[kind]);
                  const hidden = await shoot(withInput(html[kind], "display:none"));
                  const opaque = await shoot(withInput(html[kind], "opacity:1"));
                  compared += 1;
                  const diff = product.shot.equals(hidden.shot) ? { count: 0, max: 0, text: "" } : await pixelDiff(p, product.shot, hidden.shot);
                  const positive = await pixelDiff(p, opaque.shot, hidden.shot);
                  seen[`${colorScheme} ${kind}`] = { count: diff.count, max: diff.max, shot: product.shot };
                  table.push(`${at}: 다른 픽셀 ${diff.count} · 최대 차이 ${diff.max} · 라벨 ${product.geo.label.join(",")} · 원 ${product.geo.chip.join(",")} · 불투명 대조 ${positive.count}/${positive.max}`);
                  if (diff.count !== 0) problems.push(`${at}: 입력칸만 감춘 화면과 픽셀이 다르다 ${diff.text}`);
                  if (positive.count === 0) problems.push(`${at}: 입력칸을 불투명하게 해도 비교가 차이를 잡지 못했다(빈 비교)`);
                  for (const part of ["label", "chip"] as const) {
                    if (product.geo[part].some((v, k) => Math.abs(v - hidden.geo[part][k]!) > 0.01)) problems.push(`${at}: ${part} 상자 ${product.geo[part]} ≠ 대조 ${hidden.geo[part]}`);
                  }
                  if (product.geo.label[2]! < 44 || product.geo.label[3]! < 44) problems.push(`${at}: 누르는 자리가 44보다 작다 ${product.geo.label}`);
                  if (product.geo.chip[2] !== 32 || product.geo.chip[3] !== 32) problems.push(`${at}: 원이 32 원이 아니다 ${product.geo.chip}`);
                  if (product.geo.inputOpacity !== "0") problems.push(`${at}: 라디오 불투명도 ${product.geo.inputOpacity}(기대 0)`);
                  if (product.geo.chipOpacity !== (kind === "disabled" ? "0.5" : "1")) problems.push(`${at}: 원 불투명도 ${product.geo.chipOpacity}`);
                  if (/^(transparent|rgba\(0, 0, 0, 0\))$/.test(product.geo.chipBg)) problems.push(`${at}: 원에 색이 없다(칩 색 바인딩이 빠졌다)`);

                  // (4) 실제 엔진의 누름: 라벨 가운데를 포인터로 누른다(비활성 라벨은 Playwright 동작 대기에 걸리므로 좌표로).
                  await p.setContent(page(css, html[kind]));
                  await p.evaluate(() => {
                    (window as unknown as { changes: number }).changes = 0;
                    document.querySelectorAll("input").forEach((i) => i.addEventListener("change", () => ((window as unknown as { changes: number }).changes += 1)));
                  });
                  const box = (await p.getByTestId(`accent-swatch-${TARGET}`).boundingBox())!;
                  await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
                  const picked = await p.evaluate((target) => ({ changes: (window as unknown as { changes: number }).changes, checked: (document.querySelector(`input[value="${target}"]`) as HTMLInputElement).checked }), TARGET);
                  const want = kind === "enabled" ? { changes: 1, checked: true } : { changes: 0, checked: false };
                  if (picked.changes !== want.changes || picked.checked !== want.checked) problems.push(`${at}: 누름 ${JSON.stringify(picked)}(기대 ${JSON.stringify(want)})`);
                }
              } finally {
                await ctx.close();
              }
            }
            runs.push(seen);
          }
          // (3) 두 번 잰 값이 같다. 두 번 모두 다르면 재현된 차이다: 수리 대상으로 따로 적는다.
          const [first, second] = runs as [(typeof runs)[0], (typeof runs)[0]];
          for (const state of Object.keys(first)) {
            const [a, b] = [first[state]!, second[state]!];
            if (a.count !== b.count || a.max !== b.max || !a.shot.equals(b.shot)) problems.push(`${engine} ${state}: 두 번 잰 값이 다르다 ${a.count}/${a.max} ≠ ${b.count}/${b.max}`);
            else if (a.count !== 0) problems.push(`수리 대상(두 번 재현) ${engine} ${state}: 다른 픽셀 ${a.count} · 최대 차이 ${a.max}`);
          }
          for (const kind of KINDS) {
            if (first[`light ${kind}`]!.shot.equals(first[`dark ${kind}`]!.shot)) problems.push(`${engine} ${kind}: 밝게 · 어둡게가 같은 그림이다(모드가 먹지 않았다)`);
          }
        } finally {
          await browser.close();
        }
      }
      console.info(`AccentSwatch #7135 잰 값\n${table.join("\n")}`);
      expect(problems).toEqual([]);
      expect(compared).toBe(ENGINES.length * 2 * 2 * 2);
    },
    120_000
  );
});
