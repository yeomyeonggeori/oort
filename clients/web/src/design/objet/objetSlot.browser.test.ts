import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OBJET_SIDE_PX, type ObjetSize } from "@momo/core/design/objets";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { ObjetFrame, ObjetSlot } from "./ObjetSlot";

// =============================================================================
// 오브제 자리 — 실제 엔진 실측 (#6726).
//
// 같은 장(자리 → 제목 → 설명 → 단추)을 여러 벌 세운다: A는 그림 층이 없는 빈 자리, B는 자리보다 훨씬
// 큰(440px) 그림을 든 자리, C는 실린 오브제 그림(#6727)을 든 자리, D는 C와 같되 둘레에서 --ink 를 다른 토큰으로
// 바꾼 자리(사용자 테마가 토큰을 다시 묶는 것과 같은 일). 크기 단 셋 × 밝게 · 어둡게 × 설치된 엔진마다 잰다:
//   (1) 두 자리 모두 한 변이 코어 OBJET_SIDE_PX(96 · 56 · 32)와 같다.
//   (2) 제목 · 설명 · 단추의 자리(장 안의 x · y · 폭 · 높이)가 A와 B에서 0px 다르다.
//   (3) 그림이 부르는 색 셋(--objet-ink · --objet-paper · --objet-accent)이 앱 토큰(--ink · --surface ·
//       --signal)과 같은 값으로 풀리고, 밝게 · 어둡게에서 선 색이 바뀐다(토큰을 따라간다).
//   (4) 실린 그림(C)의 svg 가 자리를 꽉 채우고(잘림 없이 자리 = 그림 상자), 선 · 면 · 포인트의 계산된 색이
//       --ink · --surface · --signal 이며, 둘레에서 --ink 를 바꾸면(D) 선 색이 그 값을 따라간다(손으로 적은 색 0).
//       C · D 의 둘레 자리도 A 와 0px 다르다.
// 빨강이 되는 경우: 크기 클래스를 빼거나 바꾸면 (1), 그림 층이 자리 밖으로 넘쳐 흐르거나 자리를 밀면 (2),
// objet-colors 유틸의 바인딩을 끊거나 색 값을 적으면 (3).
// OORT_CAPTURE_6726_DIR 이 있으면 두 벌을 나란히 찍은 캡처를 남긴다(화면 검수용 「있음 / 없음」 한 쌍).
// =============================================================================

const SIZES: ObjetSize[] = ["large", "medium", "small"];
const STACK_CLASS = "flex w-onboarding-col flex-col items-center gap-4 p-4";
const PROBES = ["title", "copy", "button"] as const;

/** 자리보다 큰 그림(옅은 신호색 면, 캡처에서 자리가 보이게). 자리가 막지 못하면 장을 민다. 안에 색 탐침 셋. */
function bigArt(): ReactElement {
  const swatch = (probe: string, token: string) =>
    createElement("i", {
      "data-probe": probe,
      style: { display: "block", width: 4, height: 4, backgroundColor: `var(${token})` },
    });
  return createElement(
    "div",
    { "data-probe": "art", className: "h-onboarding-col w-onboarding-col bg-signal-soft" },
    swatch("ink", "--objet-ink"),
    swatch("paper", "--objet-paper"),
    swatch("accent", "--objet-accent")
  );
}

function stack(id: string, slot: ReactElement): string {
  return renderToStaticMarkup(
    createElement(
      "section",
      { id, className: STACK_CLASS },
      slot,
      createElement("h2", { "data-probe": "title", className: "text-title" }, "제목 한 줄"),
      createElement("p", { "data-probe": "copy", className: "text-body" }, "설명 한 줄이 여기에 서요."),
      createElement("button", { type: "button", "data-probe": "button", className: "h-onboarding-control px-4" }, "계속")
    )
  );
}

const refs = renderToStaticMarkup(
  createElement(
    "div",
    null,
    ...(["--ink", "--surface", "--signal"] as const).map((token) =>
      createElement("i", {
        key: token,
        "data-ref": token,
        style: { display: "block", width: 4, height: 4, backgroundColor: `var(${token})` },
      })
    )
  )
);

function page(size: ObjetSize): string {
  return [
    '<main class="flex items-start">',
    stack("A", createElement(ObjetFrame, { name: "palette", size, art: null })),
    stack("B", createElement(ObjetFrame, { name: "palette", size, art: bigArt() })),
    stack("C", createElement(ObjetSlot, { name: "palette", size })),
    '<div style="--ink: var(--signal)">',
    stack("D", createElement(ObjetSlot, { name: "palette", size })),
    "</div>",
    "</main>",
    refs,
  ].join("");
}

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

describe("오브제 자리 — 엔진 실측", () => {
  it.skipIf(ENGINES.length === 0)(
    "자리 한 변은 크기 단 그대로, 그림이 있든 없든 둘레 자리 이동 0px, 색은 앱 토큰",
    async () => {
      const css = await compileTokensCss(SIZES.flatMap((size) => classesOf(page(size))));
      const playwright = await import("playwright");
      const captureDir = process.env.OORT_CAPTURE_6726_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });
      const problems: string[] = [];
      const inks: Record<string, string> = {};
      let measured = 0;

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const colorScheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({ viewport: { width: 1800, height: 640 }, colorScheme });
            try {
              const tab = await ctx.newPage();
              for (const size of SIZES) {
                await tab.setContent(
                  `<!doctype html><html lang="ko"><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink">${page(size)}</body></html>`
                );
                const m = await tab.evaluate((probes) => {
                  const rel = (stackId: string, selector: string) => {
                    const root = document.getElementById(stackId)!.getBoundingClientRect();
                    const r = document.querySelector(`#${stackId} ${selector}`)!.getBoundingClientRect();
                    return { x: r.x - root.x, y: r.y - root.y, w: r.width, h: r.height };
                  };
                  const bg = (selector: string) => getComputedStyle(document.querySelector(selector)!).backgroundColor;
                  return {
                    slotA: rel("A", "[data-objet]"),
                    slotB: rel("B", "[data-objet]"),
                    around: probes.map((p) => ({ p, a: rel("A", `[data-probe=${p}]`), b: rel("B", `[data-probe=${p}]`) })),
                    aroundArt: ["C", "D"].flatMap((id) =>
                      probes.map((p) => ({ id, p, a: rel("A", `[data-probe=${p}]`), c: rel(id, `[data-probe=${p}]`) }))
                    ),
                    art: ["C", "D"].map((id) => {
                      const slot = document.querySelector(`#${id} [data-objet]`)!.getBoundingClientRect();
                      const svg = document.querySelector(`#${id} [data-objet] svg`)!;
                      const r = svg.getBoundingClientRect();
                      const fillOf = (sel: string) => getComputedStyle(svg.querySelector(sel)!).fill;
                      return {
                        id,
                        box: { x: r.x - slot.x, y: r.y - slot.y, w: r.width, h: r.height },
                        stroke: getComputedStyle(svg).stroke,
                        paper: fillOf('[fill="var(--objet-paper)"]'),
                        accent: fillOf('[fill="var(--objet-accent)"]'),
                      };
                    }),
                    stackA: document.getElementById("A")!.getBoundingClientRect().height,
                    stackB: document.getElementById("B")!.getBoundingClientRect().height,
                    ink: bg("[data-probe=ink]"),
                    paper: bg("[data-probe=paper]"),
                    accent: bg("[data-probe=accent]"),
                    refInk: bg('[data-ref="--ink"]'),
                    refSurface: bg('[data-ref="--surface"]'),
                    refSignal: bg('[data-ref="--signal"]'),
                  };
                }, PROBES);
                measured += 1;
                const at = `${engine}/${colorScheme}/${size}`;
                const side = OBJET_SIDE_PX[size];
                for (const [label, box] of [["A", m.slotA], ["B", m.slotB]] as const) {
                  if (Math.abs(box.w - side) > 0.01 || Math.abs(box.h - side) > 0.01) {
                    problems.push(`${at}: 자리 ${label} 크기 ${box.w}×${box.h}, 기대 ${side}`);
                  }
                }
                if (m.stackA !== m.stackB) problems.push(`${at}: 장 높이 ${m.stackA} ≠ ${m.stackB}`);
                for (const { p, a, b } of m.around) {
                  for (const k of ["x", "y", "w", "h"] as const) {
                    if (a[k] !== b[k]) problems.push(`${at}: ${p}.${k} 빈 자리 ${a[k]} ≠ 그림 ${b[k]}`);
                  }
                }
                for (const { id, p, a, c } of m.aroundArt) {
                  for (const k of ["x", "y", "w", "h"] as const) {
                    if (a[k] !== c[k]) problems.push(`${at}: ${id} ${p}.${k} 빈 자리 ${a[k]} ≠ 오브제 ${c[k]}`);
                  }
                }
                for (const art of m.art) {
                  const { x, y, w, h } = art.box;
                  if (Math.abs(x) > 0.01 || Math.abs(y) > 0.01 || Math.abs(w - side) > 0.01 || Math.abs(h - side) > 0.01) {
                    problems.push(`${at}: ${art.id} 그림 상자 ${x},${y} ${w}×${h}, 기대 0,0 ${side}×${side}`);
                  }
                  if (art.paper !== m.refSurface) problems.push(`${at}: ${art.id} 면 ${art.paper} ≠ --surface ${m.refSurface}`);
                  if (art.accent !== m.refSignal) problems.push(`${at}: ${art.id} 포인트 ${art.accent} ≠ --signal ${m.refSignal}`);
                }
                const [c, d] = m.art;
                if (c?.stroke !== m.refInk) problems.push(`${at}: C 선 ${c?.stroke} ≠ --ink ${m.refInk}`);
                if (d?.stroke !== m.refSignal) problems.push(`${at}: D 선 ${d?.stroke} ≠ 바꿔 묶은 --ink(--signal) ${m.refSignal}`);
                if (m.ink !== m.refInk) problems.push(`${at}: 선 색 ${m.ink} ≠ --ink ${m.refInk}`);
                if (m.paper !== m.refSurface) problems.push(`${at}: 면 색 ${m.paper} ≠ --surface ${m.refSurface}`);
                if (m.accent !== m.refSignal) problems.push(`${at}: 포인트 ${m.accent} ≠ --signal ${m.refSignal}`);
                inks[`${engine}/${colorScheme}`] = m.ink;
                if (captureDir) {
                  await tab.screenshot({ path: join(captureDir, `objet-${size}-${engine}-${colorScheme}.png`) });
                }
              }
            } finally {
              await ctx.close();
            }
          }
        } finally {
          await browser.close();
        }
        if (inks[`${engine}/light`] === inks[`${engine}/dark`]) {
          problems.push(`${engine}: 선 색이 밝게 · 어둡게에서 같다(${inks[`${engine}/light`]})`);
        }
      }

      expect(measured).toBe(ENGINES.length * 2 * SIZES.length);
      expect(problems).toEqual([]);
    },
    120_000
  );
});
