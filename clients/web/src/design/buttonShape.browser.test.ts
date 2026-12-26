// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { cn } from "@/design/lib/cn";
import { buttonVariants } from "@/design/ui/button";
import { ICON_BUTTON_SIZE_CLASS } from "@/design/ui/icon-button";
import { captureShot } from "@/testing/screenshot";

// 단추 모양의 계산된 값 (ADR-0186 증보 v10 C10-16 3 · 4 · 불변식 14 · 수용 기준 30 · 32, 시안 8 C15). 공용 단추의 진짜 클래스와
// 컴파일한 tokens.css를 설치된 엔진에 올린다. (1) 속성 없음: 반경이 `rounded-full` 상자와 같고 옛 클래스 판과 캡처가 픽셀까지 같다
// (밝게 · 어둡게). (2) 둥근 네모 10 · 작게 8 · 아이콘 단추 10, 각진 4, 초점 고리는 outline(모서리를 따라 그려진다). (3) 모양 셋 사이
// 높이 · 폭 · 글자 자리 차이 0px. (4) 단추가 아닌 반경(알약 칩 · 배지 · 얼굴 · 스위치, 메뉴 항목, 입력 그릇, 카드 · 대화 상자, 입력창
// 카드)은 같다. (5) 온보딩 틀이 문서에 있으면 틀 안 · 밖(포털) 단추 모두 알약. 폴백을 바꾸면 (1)이, 가드를 걷으면 (5)가 붉다.

const VARIANTS = ["default", "secondary", "ghost", "destructive"] as const;
const SIZES = ["default", "sm", "lg", "icon"] as const;
const WANT = { rounded: { default: 10, sm: 8, lg: 10, icon: 10 }, square: { default: 4, sm: 4, lg: 4, icon: 4 } } as const;
const OTHERS = ["rounded-full size-6", "rounded-md h-control-sm", "rounded-lg h-control", "rounded-2xl size-8", "composer-card"];

function buttons(): string {
  const cells = VARIANTS.flatMap((variant) =>
    SIZES.map((size) => {
      const cls = cn(buttonVariants({ variant, size }), "focus-ring");
      const body = size === "icon" ? '<svg width="16" height="16"></svg>' : "<span>저장</span>";
      return `<button data-k="${variant}.${size}" data-size="${size}" class="${cls}">${body}</button>`
        + `<button data-ref="${variant}.${size}" class="${cls.replace(/rounded-button(-sm)?/, "rounded-full")}">${body}</button>`;
    })
  );
  const icons = Object.entries(ICON_BUTTON_SIZE_CLASS).map(
    ([size, sizeClass]) => `<button data-k="iconButton.${size}" data-size="icon" class="${cn(buttonVariants({ variant: "ghost", size: "icon" }), "shrink-0", sizeClass, "focus-ring")}"><svg width="16" height="16"></svg></button>`
  );
  const others = OTHERS.map((cls, i) => `<div data-other="${i}" class="${cls}"></div>`);
  return `<div id="host" class="flex flex-wrap gap-2">${[...cells, ...icons, ...others].join("")}</div>`;
}

describe("단추 모양: 계산된 반경 · 크기 (C10-16)", () => {
  it.skipIf(ENGINES.length === 0)("기본은 지금 그대로, 둥근 네모 10 · 작게 8, 각진 4, 크기 · 글자 자리 0px, 다른 부품 · 온보딩 틀은 그대로", async () => {
    const html = buttons();
    const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1]!.split(/\s+/));
    const css = await compileTokensCss(["flex", "flex-wrap", "gap-2", "bg-canvas", "text-ink", ...classes]);
    const doc = (markup: string) => `<!doctype html><html lang="ko"><head><style>${css}</style></head><body class="bg-canvas text-ink">${markup}</body></html>`;
    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        // 전 · 후 캡처: 단추 모서리 유틸을 옛 `rounded-full`로 되돌린 판과 픽셀이 같다(고르지 않은 기기, 밝게 · 어둡게).
        for (const colorScheme of ["light", "dark"] as const) {
          const shots: Buffer[] = [];
          for (const markup of [html, html.replace(/rounded-button(-sm)?/g, "rounded-full")]) {
            const p = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme });
            await p.setContent(doc(markup));
            shots.push(await captureShot(p.locator("#host")));
            await p.close();
          }
          expect(Buffer.compare(shots[0]!, shots[1]!), `${engine} ${colorScheme} 전 · 후 캡처`).toBe(0);
        }
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        await page.setContent(doc(html));
        const measure = (shape: string | null, frame: boolean) =>
          page.evaluate(([shape, frame]) => {
            const root = document.documentElement;
            if (shape) root.setAttribute("data-button-shape", shape);
            else root.removeAttribute("data-button-shape");
            document.querySelector(".onboarding-frame")?.remove();
            const copy = document.querySelector('[data-k="default.default"]')!.outerHTML;
            if (frame) document.body.insertAdjacentHTML("beforeend", `<div class="onboarding-frame">${copy}</div>`);
            const out: Record<string, { r: string; w: number; h: number; tx: number; ty: number; outline: string }> = {};
            for (const el of document.querySelectorAll<HTMLElement>("[data-k], [data-ref], [data-other], .onboarding-frame > *")) {
              const key = el.closest(".onboarding-frame")
                ? "frame"
                : (el.dataset.k ?? (el.dataset.ref !== undefined ? `ref:${el.dataset.ref}` : `other:${el.dataset.other}`));
              const box = el.getBoundingClientRect();
              const glyph = (el.firstElementChild ?? el).getBoundingClientRect();
              const style = getComputedStyle(el);
              out[key] = { r: style.borderTopLeftRadius, w: box.width, h: box.height, tx: glyph.x - box.x, ty: glyph.y - box.y, outline: style.outlineStyle };
            }
            return out;
          }, [shape, frame] as const);

        const none = await measure(null, false);
        expect(Object.keys(none).filter((k) => !k.startsWith("ref:")), `${engine} 잰 상자 수`).toHaveLength(16 + 4 + OTHERS.length);
        for (const k of Object.keys(none).filter((k) => !k.startsWith("ref:") && !k.startsWith("other:") && !k.startsWith("iconButton"))) {
          expect(none[k]!.r, `${engine} 기본 ${k}`).toBe(none[`ref:${k}`]!.r);
        }
        for (const shape of ["rounded", "square"] as const) {
          const got = await measure(shape, false);
          for (const [k, m] of Object.entries(got)) {
            if (k.startsWith("ref:") || k.startsWith("other:")) {
              if (k.startsWith("other:")) expect(m.r, `${engine} ${shape} ${k}`).toBe(none[k]!.r);
              continue;
            }
            const size = k.startsWith("iconButton") ? "icon" : (k.split(".")[1] as keyof (typeof WANT)["rounded"]);
            expect(m.r, `${engine} ${shape} ${k}`).toBe(`${WANT[shape][size]}px`);
            expect(m.outline, `${engine} ${shape} ${k} 초점 고리`).toBe("solid");
            expect([m.w, m.h, m.tx, m.ty], `${engine} ${shape} ${k} 크기 · 글자 자리`).toEqual([none[k]!.w, none[k]!.h, none[k]!.tx, none[k]!.ty]);
          }
          const framed = await measure(shape, true);
          expect(framed.frame!.r, `${engine} ${shape} 온보딩 틀 안`).toBe(none["default.default"]!.r);
          expect(framed["default.sm"]!.r, `${engine} ${shape} 온보딩 틀이 있을 때 틀 밖(포털)`).toBe(none["default.sm"]!.r);
        }
      } finally {
        await browser.close();
      }
    }
  }, 120_000);
});
