import type { Locator, Page } from "playwright";
import { contrast } from "@momo/core/design/color";
import { pressEscapeWhenReady, waitForFocusSettle } from "@/testing/pressEscapeWhenReady";

/** Runs inside the page. Composite translucent outline and solid background layers in sRGB. */
function focusColors(el: Element) {
  if (el !== document.activeElement) throw new Error("Unexpected Tab stop");
  const style = getComputedStyle(el);
  if (!el.matches(":focus-visible") || style.outlineStyle === "none" || parseFloat(style.outlineWidth) <= 0) {
    throw new Error("Missing :focus-visible outline");
  }
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const paint = (color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  };
  const pixel = () => "#" + Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
    .map(channel => channel.toString(16).padStart(2, "0")).join("");
  const layers: string[] = [];
  // The product's inset ring sits on the control. Outset rings sit on its parent.
  let layer: Element | null = parseFloat(style.outlineOffset) < 0 ? el : el.parentElement;
  while (layer) {
    layers.push(getComputedStyle(layer).backgroundColor);
    layer = layer.parentElement;
  }
  paint("white");
  layers.reverse().forEach(paint);
  const background = pixel();
  paint(style.outlineColor);
  return { background, ring: pixel() };
}

export function assertFocusContrast(background: string, ring: string, index: number): void {
  const ratio = contrast(background, ring);
  if (ratio < 3) throw new Error(`Tab stop ${index} focus contrast ${ratio} below 3:1`);
}

interface DialogPath {
  dialog: Locator;
  opener: Locator;
  /** Every expected stop in Tab order, starting at the opening focus. */
  stops: readonly Locator[];
}

/** Start with the dialog open. Visit every stop by keyboard, wrap both ways, then dismiss. */
export async function assertDialogKeyboard(page: Page, { dialog, opener, stops }: DialogPath): Promise<void> {
  if (!stops.length) throw new Error("Missing Tab stops");
  await dialog.waitFor({ state: "visible" });
  await waitForFocusSettle(page);
  if (!await stops[0].evaluate(el => el === document.activeElement)) {
    throw new Error("Unexpected initial focus");
  }
  const isWebKit = page.context().browser()?.browserType().name() === "webkit";
  for (const direction of [1, -1]) {
    for (let step = 1; step <= stops.length; ++step) {
      const index = (stops.length + direction * step) % stops.length;
      // Opening focus can be mid-dialog. WebKit needs Option for controls, but
      // FocusScope only loops on unmodified Tab or Shift+Tab at the DOM edges.
      const wraps = isWebKit && await stops[index].evaluate((next, forward) => {
        const current = document.activeElement!;
        const position = current.compareDocumentPosition(next);
        return current === next || Boolean(position & (forward ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING));
      }, direction === 1);
      const tab = isWebKit && !wraps ? "Alt+Tab" : "Tab";
      await page.keyboard.press(direction === 1 ? tab : `Shift+${tab}`);
      if (!await dialog.evaluate(el => el.contains(document.activeElement))) {
        throw new Error("Tab left the dialog");
      }
      const { background, ring } = await stops[index].evaluate(focusColors);
      assertFocusContrast(background, ring, index);
    }
  }
  await pressEscapeWhenReady(page);
  await dialog.waitFor({ state: "hidden" });
  await waitForFocusSettle(page);
  if (!await opener.evaluate(el => el === document.activeElement)) {
    throw new Error("Escape did not restore opener focus");
  }
}
