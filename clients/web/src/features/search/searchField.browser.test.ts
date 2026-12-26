import { readFileSync } from "node:fs";
import { Search } from "lucide-react";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { Input } from "@/design/ui/input";
import { onEngine } from "@/testkit/markup.browser";

// 검색 화면의 돋보기 (#8126 12번). 위에서 8 자리에 못박혀 있어서, 폰 폭에서 입력칸이 44로 커지면 돋보기만 위에 남았다. 돋보기와 입력칸의 클래스는
// 화면의 소스에서 읽는다.
const SOURCE = readFileSync(new URL("./SearchRoute.tsx", import.meta.url), "utf8");
const icon = /<Search\s+className="([^"]+)"/.exec(SOURCE)![1]!;
const field = /<Input[\s\S]*?className="([^"]+)"/.exec(SOURCE)![1]!;
const FORM = renderToStaticMarkup(h("div", { className: "px-4 py-3" }, h("div", { className: "relative" }, h(Search, { id: "icon", className: icon }), h(Input, { id: "field", type: "search", className: field, defaultValue: "배포" }))));

describe.skipIf(ENGINES.length === 0)("검색 화면의 돋보기 (#8126)", () => {
  it.each(ENGINES)("%s: 폰 폭에서도 돋보기가 입력칸의 한가운데 높이에 선다", async (engine) => {
    await onEngine(engine, FORM, async (page) => {
      for (const [width, height] of [[1280, 36], [390, 44]] as const) {
        await page.setViewportSize({ width, height: 900 });
        const [off, tall] = await page.evaluate(() => {
          const [a, b] = ["icon", "field"].map((id) => document.getElementById(id)!.getBoundingClientRect());
          return [Math.abs((a!.top + a!.bottom) / 2 - (b!.top + b!.bottom) / 2), b!.height];
        });
        expect({ width, off, tall }).toEqual({ width, off: 0, tall: height });
      }
    });
  }, 60_000);
});
