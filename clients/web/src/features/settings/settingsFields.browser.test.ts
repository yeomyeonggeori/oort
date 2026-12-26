import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { Input } from "@/design/ui/input";
import { onEngine } from "@/testkit/markup.browser";
import { Field, SelectField } from "./SettingsFields";

// 설정의 고르는 칸은 옆에 선 입력칸과 같은 그릇이다 (#8126 30번). 「프로젝트」 · 「만료」만 높이 28에 각진 모서리여서 한 폼 안에서 두 벌로 보였다. 웹훅 ·
// GitHub · 터미널 로그인의 고르는 칸도 같은 부품이다.
const FORM = renderToStaticMarkup(
  h("div", { className: "flex min-w-0 flex-col gap-3" },
    h(Field, { label: "이름", htmlFor: "name", children: h(Input, { id: "name", defaultValue: "데스크탑" }) }),
    h(SelectField, { id: "expiry", label: "만료", value: "30", choices: [{ id: "30", label: "30일" }], onChange: () => undefined }))
);

describe.skipIf(ENGINES.length === 0)("설정의 고르는 칸 (#8126)", () => {
  it.each(ENGINES)("%s: 입력칸과 높이 · 모서리 · 글자 크기 · 왼쪽 글 자리 · 테두리가 같다", async (engine) => {
    await onEngine(engine, FORM, async (page) => {
      const [name, expiry] = await page.evaluate(() => ["name", "expiry"].map((id) => {
        const el = document.getElementById(id)!;
        const css = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        return { height: box.height, width: box.width, left: box.left, radius: css.borderTopLeftRadius, text: css.fontSize, pad: css.paddingLeft, border: `${css.borderTopWidth} ${css.borderTopColor}`, ground: css.backgroundColor };
      }));
      expect(expiry).toEqual(name);
      expect([expiry!.height, expiry!.radius]).toEqual([36, "14px"]);
    });
  }, 60_000);
});
