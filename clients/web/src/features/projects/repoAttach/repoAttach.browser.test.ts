import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { onEngine, wordOf } from "@/testkit/markup.browser";

// 「내 컴퓨터」의 단추가 있는 줄과 붙이는 칸의 도는 표시 (#8080). 붙이는 칸이 곁에 서면 카드가 360까지, 두 칸으로 나란하면 그보다 더 좁아진다. 그때 줄어드는
// 것은 글이 아니라 단추의 자리다.
const css = readFileSync(new URL("./repoAttach.css", import.meta.url), "utf8");
const LONG = "2026-holiday-delivery-landing-page-renewal";
const row = (name: string, lang: "ko-KR" | "en-US") => `<li data-attach-row="${name}"><span class="attach-tile"></span><span class="attach-body"><span class="attach-text"><b class="attach-name"><span class="truncate">${name}</span><em>Codex CLI</em></b><span class="attach-said"><span>${wordOf(lang, "workItems.attach.codexOnce")}</span></span></span><button style="flex-shrink:0;height:32px;padding:0 12px;white-space:nowrap">${wordOf(lang, "workItems.attach.codexShow")}</button></span><i style="flex-shrink:0;width:28px;height:28px"></i></li>`;
const card = (width: number) => `<div style="width:${width}px"><ul class="work-card project-seats">${(["ko-KR", "en-US"] as const).flatMap((lang) => ["morning-app", LONG].map((name) => row(name, lang))).join("")}</ul></div>`;
const WIDTHS = [560, 360, 294];

describe.skipIf(ENGINES.length === 0)("「내 컴퓨터」의 줄과 붙이는 칸 (실제 엔진, #8080)", () => {
  it.each(ENGINES)("%s: 좁아도 폴더 이름과 글이 잘리지 않고, 단추는 자리가 모자랄 때만 글 아래로 간다", async (engine) => {
    await onEngine(engine, WIDTHS.map(card).join(""), async (page) => {
      const rows = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-attach-row]")].map((li) => {
        const box = (at: string) => li.querySelector(at)!.getBoundingClientRect();
        const cut = [...li.querySelectorAll<HTMLElement>(".attach-name > span, .attach-said > span")].filter((el) => el.scrollWidth > el.clientWidth + 1).length;
        const [edge, text, button, more] = [li.getBoundingClientRect(), box(".attach-text"), box("button"), box("i")];
        return {
          name: li.dataset.attachRow, width: Math.round(edge.width), cut, below: button.top >= text.bottom, over: button.top < text.bottom && button.left < text.right,
          // 「…」는 글과 단추의 오른쪽 열이다. 보이는 차례가 Tab 차례와 같다.
          inOrder: more.left >= Math.max(text.right, button.right) && more.right <= edge.right,
        };
      }));
      expect(rows).toHaveLength(WIDTHS.length * 4);
      expect(rows.filter((one) => one.cut > 0 || one.over || !one.inOrder)).toEqual([]);
      const below = (width: number, name: string) => rows.filter((one) => one.width === width && one.name === name).map((one) => one.below);
      expect([below(560, "morning-app"), below(360, "morning-app"), below(360, LONG), below(294, LONG)]).toEqual([[false, false], [true, true], [true, true], [true, true]]);
    }, { css });
  }, 60_000);

  it.each(ENGINES)("%s: 도는 표시는 돌고, 움직임을 줄이면 멈춰 선다", async (engine) => {
    const line = '<div class="attach-pane"><p class="attach-pane-running"><svg class="spinner-busy" viewBox="0 0 24 24"></svg><span>로그인 중</span></p></div>';
    for (const motion of [true, false]) {
      await onEngine(engine, line, async (page) => {
        const mark = await page.evaluate(() => { const el = document.querySelector("svg")!; const style = getComputedStyle(el); return [style.animationName, el.getAnimations().length, style.width, style.height]; });
        expect(mark).toEqual(motion ? ["momo-spin", 1, "12px", "12px"] : ["none", 0, "12px", "12px"]);
      }, { css, motion });
    }
  }, 60_000);
});
