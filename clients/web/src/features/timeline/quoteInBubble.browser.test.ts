import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { onEngine } from "@/testkit/markup.browser";
import { QuoteCard } from "./QuoteBlock";

// 말풍선 배치의 답장 (#8126, 확정 시안): 인용만 작은 카드고, 내 말은 말풍선 면에 선다. 줄 배치는 한 덩어리 카드 그대로다(#5381).
// 어느 면에 섰는지는 글자에서 바깥으로 나가며 처음 만나는 칠한 면으로 잰다.

const block = { kind: "ready" as const, targetId: "00000000-0000-7000-8000-000000000001", targetSeq: 1, authorMemberId: "x", lines: ["a".repeat(30)], truncated: false, quotesAnother: false, edited: false } satisfies Parameters<typeof QuoteCard>[0]["block"];
const reply = renderToStaticMarkup(h(QuoteCard, { block, directory: makeDirectory([]), onJump: () => undefined, children: h("p", { "data-answer": "" }, "a".repeat(12)) }));
const bubble = (side: string) => `<div class="bubble-row row-hover" data-bubble-side="${side}" data-bubble-shape="single" data-place="${side}"><div data-row-body class="min-w-0 flex-1"><div class="bubble-line"><div class="bubble-anchor"><div class="bubble-shape">${reply}</div></div></div></div></div>`;
const PAGE = bubble("mine") + bubble("other") + `<div class="row-hover" data-place="row">${reply}</div>`;

describe.skipIf(ENGINES.length === 0)("말풍선 안의 답장 (실제 엔진, #8126)", () => {
  it.each(ENGINES.flatMap((engine) => [[engine, false], [engine, true]] as const))("%s · 어둡게 %s: 인용만 카드고 답은 말풍선 면에 선다", async (engine, dark) => {
    await onEngine(engine, PAGE, async (page) => {
      const read = (place: string) => page.evaluate((name) => {
        const root = document.querySelector(`[data-place="${name}"]`)!;
        const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
        const pixel = (color: string, under: string) => { ctx.fillStyle = under; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)]; };
        const alpha = (color: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return ctx.getImageData(0, 0, 1, 1).data[3]!; };
        const stand = (el: Element) => { let at: Element | null = el; while (at && alpha(getComputedStyle(at).backgroundColor) === 0) at = at.parentElement; return at; };
        const ground = (el: Element) => getComputedStyle(stand(el)!).backgroundColor;
        const light = (c: number[]) => c.map((v) => v / 255).map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
        const contrast = (el: Element) => { const under = ground(el); const [a, b] = [light(pixel(getComputedStyle(el).color, under)), light(pixel(under, "white"))]; return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
        const answer = root.querySelector("[data-answer]")!;
        const quote = root.querySelector('[data-testid="quote-head-label"]')!;
        const head = root.querySelector("[data-quote-head]")!;
        const box = (el: Element) => el.getBoundingClientRect();
        return {
          answer: stand(answer)!.classList.contains("bubble-shape") ? "bubble" : stand(answer)!.classList.contains("quote-card") ? "card" : "other",
          apart: ground(answer) !== ground(quote) && !stand(quote)!.classList.contains("bubble-shape"),
          readable: [contrast(answer), contrast(quote)].map((ratio) => ratio >= 4.5),
          // 답은 말풍선의 글 자리에서 시작한다: 카드의 안 여백만큼 더 들어가지 않는다.
          inset: Math.round(box(answer).left - box(head).left),
          round: Number.parseFloat(getComputedStyle(head).borderTopLeftRadius) > 0,
        };
      }, place);
      const bubbleReply = { answer: "bubble", apart: true, readable: [true, true], inset: 0, round: true };
      for (const place of ["mine", "other"]) {
        expect([place, await read(place)]).toEqual([place, bubbleReply]);
        // 줄을 가리키거나 인용을 누르러 가도 답의 면은 말풍선 그대로다.
        await page.locator(`[data-place="${place}"] [data-testid="quote-block"]`).hover();
        expect([place, await read(place)]).toEqual([place, bubbleReply]);
        await page.locator(`[data-place="${place}"] [data-testid="quote-block"]`).focus();
        expect([place, await read(place)]).toEqual([place, bubbleReply]);
      }
      await page.mouse.move(1270, 890);
      expect(await read("row")).toEqual({ answer: "card", apart: false, readable: [true, true], inset: 12, round: false });
    }, { dark });
  }, 60_000);
});
