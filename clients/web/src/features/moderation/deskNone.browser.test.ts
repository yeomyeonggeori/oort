import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { onEngine } from "@/testkit/markup.browser";

// 처리함이 비었을 때와 못 불러왔을 때는 같은 가운데 칸이다 (#8126). 공용 실패 상자는 왼쪽 정렬이라 그대로 두면 한 자리의 두 모습이 갈린다.
const css = readFileSync(new URL("./desk.css", import.meta.url), "utf8");
const failed = renderToStaticMarkup(h(LoadFailureBox, { titleKey: CONNECTION_KEYS.loadReportsTitle, cause: null, onRetry: () => undefined, testId: "desk-failed" }));
const PAGE = `<div class="desk"><div class="desk-none" id="empty"><p>${"a".repeat(20)}</p></div></div><div class="desk"><div class="desk-none" id="failed">${failed}</div></div>`;

describe.skipIf(ENGINES.length === 0)("신고 처리함의 빈 칸 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 못 불러온 글과 단추도 빈 화면의 글과 같은 가운데 줄에, 같은 높이에서 시작한다", async (engine) => {
    await onEngine(engine, PAGE, async (page) => {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const at = await page.evaluate(() => {
          const place = (el: Element) => { const range = document.createRange(); range.selectNodeContents(el); const box = range.getBoundingClientRect(); return Math.round((box.left + box.right) / 2); };
          const top = (id: string) => Math.round(document.querySelector(`#${id} p`)!.getBoundingClientRect().top - document.getElementById(id)!.getBoundingClientRect().top);
          return { empty: place(document.querySelector("#empty p")!), failed: [...document.querySelectorAll("#failed :is(p, button)")].map(place), tops: [top("empty"), top("failed")] };
        });
        expect(at.failed).toHaveLength(3);
        for (const x of at.failed) expect(Math.abs(x - at.empty)).toBeLessThanOrEqual(1);
        expect(at.tops[1]).toBe(at.tops[0]);
      }
    }, { css });
  }, 60_000);
});
