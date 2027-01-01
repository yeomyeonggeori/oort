import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { COMPOSER_TEXTAREA_CLASS, ComposerTextArea } from "./ComposerCard";

// 물드는 낱말(#8110)은 textarea 위에 겹친 글이다. 두 글이 한 픽셀이라도 어긋나면 캐럿이 글자 밖에 서고, 줄바꿈이 갈리면 물든 낱말이 딴 줄에 선다.
// 같은 색으로 한쪽씩만 그려 찍고 두 장이 똑같은지 본다. 사보타주: 겹친 글의 `data-field-adornment` 를 빼면 폰 폭(입력 칸 글자의 바닥 16px)에서 붉다.

const LONG = "어제 늦게까지 남아서 창고 정리를 같이 해 주셔서 오늘 아침에 들어온 물건을 바로 놓을 수 있었어요 deploy-runbook-2027 정말 고마워";

it.skipIf(ENGINES.length === 0)("겹친 글과 입력칸의 글이 똑같은 자리에 선다 (폰 폭 · 넓은 창, 한 줄 · 여러 줄)", async () => {
  const css = await compileTokensCss(`${COMPOSER_TEXTAREA_CLASS} composer-marked composer-mark text-ink text-signal-text relative min-w-0`.split(" "));
  const playwright = await import("playwright");
  const shifted: string[] = [];
  for (const engine of ENGINES) {
    const browser = await playwright[engine].launch();
    try {
      for (const width of [402, 1280]) for (const [name, text] of [["한 줄", "고마워"], ["여러 줄", LONG]] as const) {
        const page = await browser.newPage({ viewport: { width, height: 400 } });
        const field = renderToStaticMarkup(createElement(ComposerTextArea, { className: COMPOSER_TEXTAREA_CLASS, value: text, readOnly: true, rows: 6, mark: [text.length - 3, text.length] }));
        await page.setContent(`<!doctype html><html lang="ko"><head><style>${css}\nhtml, body { margin: 0; background: Canvas; }\n#slot { width: 340px; }</style></head><body><div id="slot">${field}</div></body></html>`);
        const only = async (style: string) => {
          const tag = await page.addStyleTag({ content: style });
          const shot = await page.screenshot();
          await tag.evaluate((node) => (node as Element).remove());
          return shot;
        };
        const over = await only("[data-composer-mark], [data-composer-mark] * { color: CanvasText !important; }");
        const under = await only("[data-composer-mark] { visibility: hidden !important; } textarea { -webkit-text-fill-color: CanvasText !important; }");
        const none = await only("[data-composer-mark] { visibility: hidden !important; }");
        expect(none.equals(under), "글이 실제로 찍혔다").toBe(false);
        if (!over.equals(under)) shifted.push(`${engine} ${width} ${name}`);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
  expect(shifted).toEqual([]);
}, 120_000);
