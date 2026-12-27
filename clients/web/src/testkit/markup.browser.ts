import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { compileTokensCss, type EngineName } from "@/design/appearance/compileTokensTestKit";

const CATALOGS = new URL("../../../../packages/momo-core/src/i18n/catalogs/", import.meta.url);

/** 사전에 적힌 말 그대로. 폭을 잴 때는 짐작한 글이 아니라 화면에 서는 글로 잰다. */
export function wordOf(lang: "ko-KR" | "en-US", key: PlainMessageKey): string {
  const word = (JSON.parse(readFileSync(new URL(`${lang}/${key.split(".")[0]}.json`, CATALOGS), "utf8")) as Record<string, string>)[key];
  if (word === undefined) throw new Error(`사전에 없는 말: ${lang} ${key}`);
  return word;
}

/** 마크업에 쓰인 클래스 전부. `renderToStaticMarkup`이 바꿔 적은 글자를 되돌린다. */
export const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/)).filter(Boolean);

/** 그려 둔 마크업을 진짜 `tokens.css`로 한 엔진에 올리고 `run`에 넘긴다. 창은 1280 × 900이고 여백은 없다. 움직임을 재지 않으면 줄임 모션이다. */
export async function onEngine(engine: EngineName, html: string, run: (page: Page) => Promise<void>, { css = "", motion = false, dark = false } = {}): Promise<void> {
  const browser = await (await import("playwright"))[engine].launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: motion ? "no-preference" : "reduce", colorScheme: dark ? "dark" : "light" });
    await page.setContent(`<!doctype html><html lang="ko"><head><style>${await compileTokensCss(classesOf(html))} body{margin:0} ${css}</style></head><body class="bg-pane text-ink">${html}</body></html>`);
    await run(page);
  } finally {
    await browser.close();
  }
}
