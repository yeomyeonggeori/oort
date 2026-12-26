import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { ChoiceList } from "@/features/hostedAgents/ChoiceList";
import { ChoiceRadios } from "@/features/settings/SettingsFields";
import { onEngine } from "@/testkit/markup.browser";

// 보이는 라디오는 앱이 그린다 (#8126 20번). 맥이 그리는 라디오는 창이 뒤에 있으면 어두운 화면에서 테두리가 사라지고 점만 남는다. 창이 뒤에 있는 모습은
// 여기서 만들 수 없어서, 그리는 쪽이 앱인지(`appearance: none`)와 테두리 · 점의 색이 토큰인지를 잰다.
const SRC = join(dirname(fileURLToPath(import.meta.url)), "../..");
const choices = [{ id: "a", label: "읽기만", detail: "글을 읽어요" }, { id: "b", label: "읽고 쓰기", detail: "글을 읽고 써요" }];
const ROWS = `<div id="settings">${renderToStaticMarkup(h(ChoiceRadios, { name: "s", legend: "범위", value: "b", choices, onChange: () => undefined }))}</div>
<div id="hosted">${renderToStaticMarkup(h(ChoiceList, { multiple: false, name: "h", legend: "연결 방법", items: choices, selected: ["b"], onChange: () => undefined }))}</div>
<i id="line" style="color:var(--line-strong)"></i><i id="ink" style="color:var(--ink)"></i>`;

describe("라디오를 그리는 쪽", () => {
  it("라디오마다 앱이 그리거나(ai-connect-radio) 숨긴다(sr-only · 감싼 이름표의 radio-cover)", () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [join(dir, e.name)] : []));
    const IS_RADIO = /\stype=(?:"radio"|\{[^}]*"radio"\})/g;
    const has = (code: string, name: string) => new RegExp(`(?<![\\w:-])${name}(?![\\w-])`).test(code);
    const seen = files(SRC).map((path) => {
      const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
      const radios = [...code.matchAll(/<input\b(?:[^>]|=>)*?\/>/g)].filter((m) => m[0].search(IS_RADIO) >= 0);
      const undrawn = radios.filter((m) => {
        const label = code.slice(code.lastIndexOf("<label", m.index), m.index);
        return !has(m[0], "ai-connect-radio") && !has(m[0], "sr-only") && !(has(label, "radio-cover") && !label.includes("</label>"));
      });
      return { file: path.slice(SRC.length + 1), radios: radios.length, said: code.match(IS_RADIO)?.length ?? 0, undrawn: undrawn.length };
    });
    // 라디오를 하나도 놓치지 않고 읽었다.
    expect(seen.filter((f) => f.radios !== f.said)).toEqual([]);
    expect(seen.reduce((n, f) => n + f.radios, 0)).toBeGreaterThan(15);
    expect(seen.filter((f) => f.undrawn > 0).map((f) => f.file)).toEqual([]);
  });

  it.skipIf(ENGINES.length === 0).each(ENGINES.flatMap((engine) => [[engine, false], [engine, true]] as const))("%s(어둡게 %s): 고른 것은 먹색 테두리와 점, 고르지 않은 것은 진한 선이고, 첫 줄의 가운데에 선다. 고른 칸의 면은 남는다", async (engine, dark) => {
    await onEngine(engine, ROWS, async (page) => {
      const seen = await page.evaluate(() => {
        const color = (id: string) => getComputedStyle(document.getElementById(id)!).color;
        const read = (box: string) => [...document.querySelectorAll<HTMLInputElement>(`#${box} input`)].map((el) => {
          const css = getComputedStyle(el);
          const at = el.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents([...el.closest("label")!.querySelectorAll("span")].find((s) => s.childElementCount === 0)!);
          const first = text.getClientRects()[0]!;
          return {
            drawn: css.appearance, size: [at.width, at.height], round: css.borderTopLeftRadius,
            border: css.borderTopColor === color("ink") ? "ink" : css.borderTopColor === color("line") ? "line" : css.borderTopColor,
            dot: getComputedStyle(el, "::after").content === "none" ? null : getComputedStyle(el, "::after").backgroundColor === color("ink"),
            middle: Math.abs((at.top + at.bottom) / 2 - (first.top + first.bottom) / 2) <= 1,
          };
        });
        const faces = (box: string) => [...document.querySelectorAll<HTMLElement>(`#${box} label`)].map((l) => getComputedStyle(l, "::before").backgroundColor);
        return { settings: read("settings"), hosted: read("hosted"), faces: ["settings", "hosted"].map((b) => new Set(faces(b)).size) };
      });
      const off = { drawn: "none", size: [18, 18], round: "50%", border: "line", dot: null, middle: true };
      const on = { ...off, border: "ink", dot: true };
      expect(seen).toEqual({ settings: [off, on], hosted: [off, on], faces: [2, 2] });
    }, { dark });
  }, 60_000);
});
