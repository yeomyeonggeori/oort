import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { onEngine } from "@/testkit/markup.browser";
import { isOneColumn } from "./useStacked";

// 「사람과 에이전트」의 읽는 차례와 Tab 차례는 보이는 차례다 (#8126 21번). 나란히 서면 에이전트가 왼쪽이고, 한 줄로 쌓이면 단계 · 사람이 먼저다. 화면은
// 그려진 칸의 수로 DOM의 차례를 고르므로(`useStacked`), 그 판정이 폭마다 보이는 차례와 맞는지를 잰다.
const left = '<section data-part="agents">에이전트<button>켜기</button></section>';
const right = '<div class="project-team-side project-team-right" data-part="stages">단계와 사람<button>고르기</button></div>';
const team = (width: number, stacked: boolean, mine = false) => `<div style="width:${width}px"><div class="work-ground"><div class="project-team"${stacked ? ' data-stacked=""' : ""}${mine ? ' data-mine=""' : ""}>${stacked ? right + left : left + right}</div></div></div>`;
const WIDTHS = [1040, 860, 760, 759, 600, 390, 320];

describe.skipIf(ENGINES.length === 0)("프로젝트 「사람과 에이전트」의 차례 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 어느 폭에서나 DOM의 차례가 보이는 차례다", async (engine) => {
    await onEngine(engine, WIDTHS.flatMap((w) => [team(w, false), team(w, true)]).join(""), async (page) => {
      const teams = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".project-team")].map((el) => {
        const parts = [...el.children] as HTMLElement[];
        const seen = [...parts].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        return { columns: getComputedStyle(el).gridTemplateColumns, stacked: el.dataset.stacked !== undefined, dom: parts.map((p) => p.dataset.part), seen: seen.map((p) => p.dataset.part) };
      }));
      // 화면이 고르는 쪽만 남긴다. 고르지 않는 쪽은 폭이 막 바뀐 한 그림이고, 그때도 보이는 차례는 같다.
      const chosen = teams.filter((t) => isOneColumn(t.columns) === t.stacked);
      expect(chosen).toHaveLength(WIDTHS.length);
      for (const [i, t] of chosen.entries()) expect({ width: WIDTHS[i], order: t.dom }).toEqual({ width: WIDTHS[i], order: t.seen });
      // 넓으면 에이전트가, 좁으면 단계가 앞선다. 둘 다 잰 폭 안에 있다.
      expect([chosen[0]!.dom[0], chosen.at(-1)!.dom[0]]).toEqual(["agents", "stages"]);
      for (let i = 0; i < teams.length; i += 2) expect(teams[i]!.seen).toEqual(teams[i + 1]!.seen);
    });
  }, 60_000);

  // 「내 컴퓨터」가 서면 어느 폭에서나 에이전트와 그것이 앞이다(확정 화면, #8080). 붙이는 칸이 곁에 서서 좁아져도 방금 누른 줄이 제자리에 있다.
  it.each(ENGINES)("%s: 「내 컴퓨터」가 서면 좁아져도 에이전트가 앞이다", async (engine) => {
    await onEngine(engine, WIDTHS.map((w) => team(w, false, true)).join(""), async (page) => {
      const seen = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".project-team")].map((el) => {
        const [a, b] = ([...el.children] as HTMLElement[]).map((part) => ({ part: part.dataset.part, ...part.getBoundingClientRect().toJSON() as { top: number; left: number } }));
        return [a!.part, a!.top < b!.top || (a!.top === b!.top && a!.left < b!.left)];
      }));
      expect(seen).toEqual(WIDTHS.map(() => ["agents", true]));
    });
  }, 60_000);
});
