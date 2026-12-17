// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { assertFocusContrast } from "./keyboard.browser";
import { measureOverflow } from "./responsive.browser";

afterEach(() => { vi.restoreAllMocks(); });

it("uses the unrounded focus ratio on both sides of 3:1", () => {
  const gray = (channel: number) => "#" + channel.toString(16).repeat(3);
  expect(() => assertFocusContrast(gray(255), gray(148), 1)).not.toThrow();
  expect(() => assertFocusContrast(gray(255), gray(149), 1)).toThrow("below 3:1");
});

it("distinguishes document overflow, hidden content and reachable vertical scrolling", () => {
  // Supply dimensions directly. Real browser geometry is covered in responsive.browser.test.
  const doc = document.implementation.createHTMLDocument();
  Object.defineProperties(doc.documentElement, {
    clientWidth: { value: 320 }, scrollWidth: { value: 320, writable: true },
  });
  const panel = doc.createElement("main");
  doc.body.append(panel);
  const style = vi.spyOn(window, "getComputedStyle");
  style.mockReturnValue({ overflowX: "hidden", overflowY: "auto" } as CSSStyleDeclaration);
  Object.defineProperties(panel, {
    getClientRects: { value: () => [panel.getBoundingClientRect()] },
    clientWidth: { value: 320 }, scrollWidth: { value: 320, writable: true },
    clientHeight: { value: 600 }, scrollHeight: { value: 601 },
  });
  expect(measureOverflow(panel)).toEqual({ overflow: 0, clipped: [] });
  style.mockReturnValue({ overflowX: "hidden", overflowY: "hidden" } as CSSStyleDeclaration);
  expect(measureOverflow(panel).clipped).toEqual(["MAIN (height)"]);
  Object.defineProperty(panel, "scrollWidth", { value: 321 });
  expect(measureOverflow(panel).clipped).toEqual(["MAIN (width)"]);
  Object.defineProperty(doc.documentElement, "scrollWidth", { value: 321 });
  expect(measureOverflow(panel).overflow).toBe(1);
});

it.each([0.25, 0.5, 0.51])("checks viewport and clipping edges at %spx", delta => {
  const doc = document.implementation.createHTMLDocument();
  const panel = doc.createElement("main");
  doc.body.append(panel);
  Object.defineProperties(doc.documentElement, {
    clientWidth: { value: 320 }, scrollWidth: { value: 320 + delta },
    clientHeight: { value: 600 },
  });
  Object.defineProperties(panel, {
    getClientRects: { value: () => [panel.getBoundingClientRect()] },
    clientWidth: { value: 320 }, scrollWidth: { value: 320 + delta },
    clientHeight: { value: 600 }, scrollHeight: { value: 600 + delta },
  });
  const style = vi.spyOn(window, "getComputedStyle");
  style.mockReturnValue({ position: "fixed", overflowX: "visible", overflowY: "visible" } as CSSStyleDeclaration);
  const rect = vi.spyOn(panel, "getBoundingClientRect");
  for (const edge of [new DOMRect(-delta, 0), new DOMRect(320 + delta, 0), new DOMRect(0, -delta), new DOMRect(0, 600 + delta)]) {
    rect.mockReturnValue(edge);
    const result = measureOverflow(panel);
    expect(result.overflow).toBeCloseTo(delta > 0.5 ? delta : 0);
    expect(result.clipped).toEqual(delta > 0.5 ? ["MAIN (viewport)"] : []);
  }
  rect.mockRestore();
  style.mockReturnValue({ overflowX: "hidden", overflowY: "visible" } as CSSStyleDeclaration);
  expect(measureOverflow(panel).clipped).toEqual(delta > 0.5 ? ["MAIN (width)"] : []);
  style.mockReturnValue({ overflowX: "visible", overflowY: "clip" } as CSSStyleDeclaration);
  expect(measureOverflow(panel).clipped).toEqual(delta > 0.5 ? ["MAIN (height)"] : []);
});
