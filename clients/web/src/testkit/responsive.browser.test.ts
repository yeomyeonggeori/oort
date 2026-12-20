import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { assertResponsive } from "./responsive.browser";

describe.skipIf(!ENGINES.length)("assertResponsive", () => {
  it.each(ENGINES)("%s checks all six large-text layouts, horizontal overflow and clipping", async engine => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const seen: string[] = [];
      await assertResponsive(browser, async (page, locale) => {
        await page.setContent(`<!doctype html><html lang="${locale}">
          <style>main { overflow-wrap:anywhere; max-height: 4rem; overflow-y:auto }</style>
          <main>${locale.repeat(40)}</main></html>`);
        seen.push(await page.evaluate(() => `${innerWidth}×${innerHeight} ${navigator.language}`));
        return page.locator("main");
      });
      expect(seen).toEqual([
        "390×600 ko-KR", "390×600 en-US", "320×600 ko-KR",
        "320×600 en-US", "1280×600 ko-KR", "1280×600 en-US",
      ]);

      const broken = (css: string) => assertResponsive(browser, async page => {
        await page.setContent(`<!doctype html><style>body{margin:0} div{${css}}</style>
          <main><div>fixture</div></main>`);
        return page.locator("main");
      });
      await expect(broken("width:100vw; padding-left:1px")).rejects.toThrow("horizontal overflow");
      await expect(broken("width:1px; overflow:hidden")).rejects.toThrow("clipped: DIV (width)");
      // One line fits at the default size and is clipped only at 200%.
      await expect(broken("line-height:1rem; height:24px; overflow:hidden")).rejects.toThrow("clipped: DIV (height)");
      expect(browser.contexts()).toHaveLength(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
