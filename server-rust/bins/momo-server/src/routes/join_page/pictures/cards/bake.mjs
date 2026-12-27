// Makes the three pictures of the invite card (ADR-0243 D2): node bake.mjs
//
// card.html is what they look like; everything it is made of is beside it. A browser draws it and writes the JPEGs one
// folder up, where pictures.rs takes them into the server. It uses the browser of the web client's own tests
// (clients/web, npm ci); PLAYWRIGHT names another one.
import { fileURLToPath } from "node:url";

const here = new URL(".", import.meta.url);
const { chromium } = await import(process.env.PLAYWRIGHT ?? new URL("../../../../../../../../clients/web/node_modules/playwright/index.mjs", here).href);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
for (const [file, say] of [["card-ko.jpg", "ko"], ["card-en.jpg", "en"], ["card.jpg", ""]]) {
  await page.goto(new URL("card.html?say=" + say, here).href);
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
  await page.screenshot({ path: fileURLToPath(new URL("../" + file, here)), type: "jpeg", quality: 86 });
}
await browser.close();
