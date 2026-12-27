import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { onEngine, wordOf } from "@/testkit/markup.browser";
import { SettingsSection } from "./SettingsSection";

// 설정 구역의 머리 (#8126 6번). 오른쪽의 것에 글 칸이 눌려 영어 「Connections」가 폭 390에서 두 줄, 360에서 다섯 줄이었다. 글 칸이 144보다 좁아지면
// 오른쪽의 것이 아래로 내려온다. 재는 자리는 명령줄 · AI 도구 › 연결 목록이고, 여덟 구역이 같은 부품을 쓴다.
const LANGS = ["ko-KR", "en-US"] as const;
const HEADS = LANGS.map((lang) => {
  const say = (key: PlainMessageKey) => wordOf(lang, key);
  const options = (["auth.devAccessList.mine", "auth.devAccessList.all"] as const).map((key) => ({ value: key, label: say(key) }));
  const action = h(SegmentedControl, { legend: say("settings.devAccess.listScopeLegend"), name: `scope-${lang}`, options, value: options[1]!.value, onValueChange: () => undefined });
  return `<div data-lang="${lang}">${renderToStaticMarkup(h(SettingsSection, { title: say("settings.devAccess.listTitle"), description: say("settings.devAccess.listDescAll"), action, children: h("p", { className: "p-4" }, "맥 터미널") }))}</div>`;
}).join("");

describe.skipIf(ENGINES.length === 0)("설정 구역의 머리 (#8126)", () => {
  it.each(ENGINES)("%s: 폭 390과 360에서 제목이 한 줄이고, 넓으면 오른쪽의 것이 제목 옆에 선다", async (engine) => {
    await onEngine(engine, `<div class="p-4">${HEADS}</div>`, async (page) => {
      for (const width of [1280, 390, 360]) {
        await page.setViewportSize({ width, height: 900 });
        const seen = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-lang]")].map((el) => {
          const title = el.querySelector("h2")!;
          const text = title.parentElement!.getBoundingClientRect();
          const action = el.querySelector("fieldset")!.getBoundingClientRect();
          return {
            lang: el.dataset.lang,
            lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)),
            out: action.right > innerWidth || text.right > innerWidth,
            floor: text.width >= 144,
            beside: action.left >= text.right,
          };
        }));
        const want = { lines: 1, out: false, floor: true };
        expect({ width, seen: seen.map(({ beside, ...one }) => (width === 1280 ? { ...one, beside } : one)) }).toEqual({ width, seen: LANGS.map((lang) => ({ lang, ...want, ...(width === 1280 ? { beside: true } : {}) })) });
      }
    });
  }, 60_000);
});
