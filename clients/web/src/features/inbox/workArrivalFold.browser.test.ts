import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { memberFor, makeDirectory } from "@momo/core/features/workspace/directory";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { AskRow } from "@/features/projects/Decisions";
import { onEngine } from "@/testkit/markup.browser";
import { FOLD_MS } from "./useWorkArrivals";

// 받은 줄은 접히며 빠진다 (#8126 10번). 툭 빠지면 다음 줄이 한 번에 뛰어 올라온다. 접힘은 사다리의 180이고 줄은 `FOLD_MS` 동안 남는다.
const ASKER = memberFor(makeDirectory([]), "11111111-1111-4111-8111-111111111111");
const row = (n: number, folding: boolean) => h(AskRow, { key: n, number: n, title: "초대장 쓰기", project: "랜딩", to: "/work", pending: !folding, faces: [ASKER], words: "받았어요", className: "work-arrival", folding, children: null });
const LIST = (folding: boolean) => `<div style="width:352px"><section class="inbox-asks border-b border-line px-3 pb-3 pt-2"><ul class="work-card work-asks">${renderToStaticMarkup(h(MemoryRouter, null, row(1, folding), row(2, false)))}</ul></section></div>`;

describe.skipIf(ENGINES.length === 0)("받은 줄의 접힘 (실제 엔진, #8126)", () => {
  it.each(ENGINES.flatMap((engine) => [[engine, true], [engine, false]] as const))("%s(움직임 %s): 높이가 제 높이에서 0까지 줄고, 다음 줄이 그만큼 이어서 올라온다", async (engine, motion) => {
    expect(FOLD_MS).toBeGreaterThan(180);
    await onEngine(engine, LIST(false), async (page) => {
      const seen = await page.evaluate(async () => {
        const [first, second] = document.querySelectorAll<HTMLElement>(".work-ask");
        const full = first!.getBoundingClientRect().height;
        const top = second!.getBoundingClientRect().top;
        first!.classList.add("fold-away");
        first!.style.setProperty("--fold-from", `${full}px`);
        const [play] = first!.getAnimations();
        const at = (ms: number) => {
          if (play) { play.pause(); play.currentTime = ms; }
          return { tall: first!.getBoundingClientRect().height, up: top - second!.getBoundingClientRect().top, faded: getComputedStyle(first!).opacity };
        };
        const start = at(0);
        const mid = at(90);
        const end = at(play ? 180 : 0);
        return { full, start, mid, end, lasts: play ? play.effect!.getComputedTiming().endTime : 0, clicks: getComputedStyle(first!.querySelector("a")!).pointerEvents };
      });
      expect(seen.clicks).toBe("none");
      expect(seen.end).toEqual({ tall: 0, up: seen.full, faded: "0" });
      if (!motion) {
        expect(seen.start.tall).toBe(0);
        return;
      }
      expect(seen.lasts).toBe(180);
      expect(seen.start).toEqual({ tall: seen.full, up: 0, faded: "1" });
      expect(seen.mid.tall).toBeGreaterThan(0);
      expect(seen.mid.tall).toBeLessThan(seen.full);
      expect(Math.abs(seen.mid.up + seen.mid.tall - seen.full)).toBeLessThan(0.5);
    }, { motion });
  }, 60_000);
});
