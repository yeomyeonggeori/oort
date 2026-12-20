import type { Browser, Locator, Page } from "playwright";

type Locale = "ko-KR" | "en-US";

/** Runs inside the page. The root scopes clipping checks, the document must also fit. */
export function measureOverflow(root: Element) {
  const tolerance = 0.5; // CSS pixels, including fractional centering offsets.
  const doc = root.ownerDocument.documentElement;
  const overflow = doc.scrollWidth - doc.clientWidth;
  const clipped: string[] = [];
  const elements = [root, ...root.querySelectorAll("*")];
  // A non-scrolling wrapper can cut off the whole surface.
  for (let parent = root.parentElement; parent; parent = parent.parentElement) elements.push(parent);
  for (const el of elements) {
    if (!el.getClientRects().length || el.closest(".sr-only")) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    const outside = rect.left < -tolerance || rect.right > doc.clientWidth + tolerance ||
      (style.position === "fixed" && (rect.top < -tolerance || rect.bottom > doc.clientHeight + tolerance));
    const wide = style.overflowX !== "visible" && el.scrollWidth > el.clientWidth + tolerance;
    const short = (style.overflowY === "hidden" || style.overflowY === "clip") &&
      el.scrollHeight > el.clientHeight + tolerance;
    if (outside || wide || short) {
      clipped.push(`${el.id || el.tagName} (${outside ? "viewport" : wide ? "width" : "height"})`);
    }
  }
  return { overflow: overflow > tolerance ? overflow : 0, clipped };
}

/** Render with the supplied app locale and return the visible surface to inspect. */
export async function assertResponsive(
  browser: Browser,
  render: (page: Page, locale: Locale) => Promise<Locator>
): Promise<void> {
  for (const width of [390, 320, 1280]) {
    for (const locale of ["ko-KR", "en-US"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 600 }, locale, reducedMotion: "reduce",
      });
      try {
        const root = await render(page, locale);
        await root.waitFor({ state: "visible" });
        await page.addStyleTag({ content: "html { font-size: 200% !important }" });
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        });
        const tag = `${width}×600 ${locale} 200%`;
        if (!await root.isVisible()) throw new Error(`${tag} surface disappeared`);
        const { overflow, clipped } = await root.evaluate(measureOverflow);
        if (overflow > 0) throw new Error(`${tag} horizontal overflow: ${overflow}px`);
        if (clipped.length) throw new Error(`${tag} clipped: ${clipped.join(", ")}`);
      } finally {
        await page.close();
      }
    }
  }
}
