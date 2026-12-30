// @vitest-environment jsdom

import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import type { InviteShare } from "@momo/core/features/settings/inviteShare";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { InviteHandoverButtons } from "./InviteShareCard";

// 「초대 복사」를 누르면 글이 「복사했어요」로 바뀐다. 단추의 폭도 옆 단추의 자리도 그대로여야 한다 (#8126, 영어 390에서 줄이 접히며 단추가 달아났다).

afterEach(cleanup);

function markup(locale: AppLocale, kind: "page" | "app", footer: boolean, copied: boolean): string {
  const share = { kind, mailto: "mailto:", text: "" } as unknown as InviteShare;
  const handover = { share, copied, failed: false, copy: () => undefined } as unknown as Parameters<typeof InviteHandoverButtons>[0]["handover"];
  const { container } = render(createElement(LocaleProvider, { locale, children: createElement(InviteHandoverButtons, { handover, admin: false, footer }) }));
  const html = container.innerHTML;
  cleanup();
  return html;
}

describe.skipIf(ENGINES.length === 0)("초대를 건네는 단추 (#8126)", () => {
  it.each(ENGINES)("%s: 복사한 뒤에도 단추의 폭과 자리가 같다", async (engine) => {
    const en = await createAppLocale(
      { readPreference: () => "en-US", writePreference: () => undefined, readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }) },
      { loadCatalog: async () => enCatalog, applyLang: () => undefined }
    );
    const cases = ([["한국어", await koreanLocale()], ["영어", en]] as const).flatMap(([name, locale]) =>
      (["page", "app"] as const).flatMap((kind) => [true, false].map((footer) => ({
        name: `${name} · ${kind} · ${footer ? "바닥 줄" : "카드 안"}`, before: markup(locale, kind, footer, false), after: markup(locale, kind, footer, true),
      }))));
    const css = await compileTokensCss(cases.flatMap((c) => [...`${c.before}${c.after}`.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/))).filter(Boolean));
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage();
      for (const width of [390, 900]) {
        await page.setViewportSize({ width, height: 400 });
        for (const c of cases) {
          const at = async (html: string) => {
            await page.setContent(`<!doctype html><html><head><style>${css} body{margin:0} #row{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;width:340px}</style></head><body><div id="row">${html}</div></body></html>`);
            return page.evaluate(() => [...document.querySelectorAll("#row > *")].map((el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }));
          };
          const before = await at(c.before);
          expect(before.length).toBeGreaterThan(0);
          expect([width, c.name, await at(c.after)]).toEqual([width, c.name, before]);
        }
      }
    } finally {
      await browser.close();
    }
  }, 120_000);
});
