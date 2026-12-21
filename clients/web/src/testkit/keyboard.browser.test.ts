import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { assertDialogKeyboard } from "./keyboard.browser";

async function fixture(page: Page, fault = "") {
  await page.setContent(`<!doctype html>
    <style>
      input, button { background:white }
      input:focus-visible, button:focus-visible { outline:2px solid black; outline-offset:-2px }
      ${fault === "faint" ? "#second:focus-visible { outline-color:darkgray }" : ""}
      ${fault === "missing" ? "#second:focus-visible { outline-width:0 }" : ""}
    </style>
    <button id="trigger">open</button>
    <div role="dialog" hidden><input id="first"><input id="second"><button id="last">cancel</button></div>
    <button id="outside">outside</button>`);
  await page.evaluate(problem => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const trigger = document.getElementById("trigger")!;
    const first = document.getElementById("first")!;
    const last = document.getElementById("last")!;
    trigger.onclick = () => {
      dialog.hidden = false;
      document.getElementById("second")!.focus();
    };
    dialog.onkeydown = event => {
      if (event.key === "Escape") {
        dialog.hidden = true;
        (problem === "opener" ? document.getElementById("outside")! : trigger).focus();
      }
      if (event.key !== "Tab") return;
      if (problem === "skip" && event.target === first && !event.shiftKey) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.shiftKey && event.target === first) {
        event.preventDefault();
        (problem === "reverse" ? first : last).focus();
      } else if (!event.shiftKey && event.target === last) {
        event.preventDefault();
        (problem === "escape" ? trigger : first).focus();
      }
    };
  }, fault);
  const opener = page.locator("#trigger");
  await opener.click();
  await assertDialogKeyboard(page, {
    dialog: page.getByRole("dialog"), opener,
    stops: ["second", "last", "first"].map(id => page.locator(`#${id}`)),
  });
}

describe.skipIf(!ENGINES.length)("assertDialogKeyboard", () => {
  it.each(ENGINES)("%s checks Tab, Shift+Tab, focus contrast and Escape", async engine => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage();
      await fixture(page);
      await expect(fixture(page, "skip")).rejects.toThrow("Unexpected Tab stop");
      await expect(fixture(page, "escape")).rejects.toThrow("Tab left the dialog");
      await expect(fixture(page, "reverse")).rejects.toThrow("Unexpected Tab stop");
      await expect(fixture(page, "missing")).rejects.toThrow("Missing :focus-visible");
      await expect(fixture(page, "faint")).rejects.toThrow("below 3:1");
      await expect(fixture(page, "opener")).rejects.toThrow("restore opener focus");
    } finally {
      await browser.close();
    }
  }, 60_000);
});
