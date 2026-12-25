// @vitest-environment jsdom
// #8095: 접힌 꾸미기 제안 카드는 긴 언어 · 큰 글자에서도 제 자리(그릇)를 넘지 않는다. 실제 부품이 프랑스어로 그린 마크업을 출하 CSS
// (`tokens.css` 컴파일)와 함께 설치된 엔진에 올려 잰다. 「넘친다」는 jsdom이 재지 못한다.
import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { loadMessageCatalog } from "@momo/core/i18n";
import type { AppearanceSuggestionEnvelope } from "@momo/core/features/timeline/commandSuggest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { captureAppearance, reloadAppearanceForTest, updateAppearance } from "@/design/theme";
import { recordAppliedUndo, resetThemeTryOnForTest, suggestionKey } from "@/design/themeTryOn";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import { AppearanceSuggestCard } from "./AppearanceSuggestCard";

const HUMAN = "019f9a01-0000-7000-8000-000000000101", AGENT = "019f9a01-0000-7000-8000-000000000401";
afterEach(() => { cleanup(); resetThemeTryOnForTest(); localStorage.clear(); reloadAppearanceForTest(); });

const classesOf = (html: string) => [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

/** 밀도 「편하게」 제안을 적용한 뒤(접히고 「되돌리기」가 있는) 카드의 마크업. */
async function appliedCard(locale: "ko-KR" | "fr-FR"): Promise<string> {
  const catalog = await loadMessageCatalog(locale);
  const appLocale = await createAppLocale({ readPreference: () => "ko-KR", writePreference: () => undefined, readDevice: () => ({ languages: [locale], timeZone: "Asia/Seoul" }) }, { pseudo: async () => ({ locale, catalog }), applyLang: () => undefined });
  updateAppearance({ density: "compact" });
  const previous = captureAppearance();
  updateAppearance({ density: "comfortable" }, "agent-card");
  recordAppliedUndo({ sourceKey: suggestionKey("m1"), appliedName: "density", previous, showBar: false });
  const envelope = { commandId: "appearance.display", args: { density: "comfortable" }, forMemberId: HUMAN, agentName: "hermes" } as unknown as AppearanceSuggestionEnvelope;
  const card = createElement(AppearanceSuggestCard, { envelope, messageId: "m1", viewerMemberId: HUMAN, directory: makeDirectory([]), authorMemberId: AGENT });
  const { container } = render(
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(LocaleProvider, { locale: appLocale, children: createElement(MemoryRouter, null, card) }))
  );
  const html = container.innerHTML;
  cleanup(); resetThemeTryOnForTest(); localStorage.clear(); reloadAppearanceForTest();
  return html;
}

describe("접힌 꾸미기 제안 카드의 폭 (#8095)", () => {
  it.skipIf(ENGINES.length === 0)("프랑스어의 긴 줄도 카드 자리 안에서 줄을 바꾸고 「되돌리기」가 다 보이며, 짧은 한국어는 한 줄로 줄어든다", async () => {
    const html = { fr: await appliedCard("fr-FR"), ko: await appliedCard("ko-KR") };
    expect(html.fr).toContain("Densité des conversations");
    const css = await compileTokensCss(["bg-canvas", ...classesOf(html.fr), ...classesOf(html.ko)]);
    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        const page = await browser.newPage({ viewport: { width: 900, height: 400 }, reducedMotion: "reduce" });
        const measure = async (body: string, room: number, fontSize: string, times = 1) => {
          await page.setContent(`<!doctype html><html${fontSize === "larger" ? ' data-font-size="larger"' : ""}><head><style>${css} body { margin: 0; } #room { width: ${room}px; }</style></head><body><div id="room">${body}</div></body></html>`);
          return page.evaluate((repeat) => {
            const text = document.querySelector('[data-testid="appearance-suggest-device-note"]')!;
            text.textContent = Array.from({ length: repeat }, () => text.textContent).join(" ");
            const card = document.querySelector('[data-testid="appearance-suggest"]')!.getBoundingClientRect();
            const undo = document.querySelector('[data-testid="appearance-suggest-undo"]')!.getBoundingClientRect();
            const note = document.createRange();
            note.selectNodeContents(text);
            return { card: card.width, inset: card.right - undo.right, undoLines: undo.height, lines: new Set([...note.getClientRects()].map((r) => Math.round(r.top))).size };
          }, times);
        };
        // 창 880 · 900의 카드 자리(464 · 484px)와 가로 한 줄이 시작되는 자리(460px). 글자 폭은 기계의 글꼴마다 다르므로 두 배 긴 줄도 잰다.
        for (const fontSize of ["default", "larger"]) for (const room of [460, 464, 484]) for (const times of [1, 2]) {
          const fr = await measure(html.fr, room, fontSize, times), at = `${engine} ${fontSize} ${room} ×${times}`;
          expect(fr.card, at).toBeLessThanOrEqual(room);
          expect(fr.inset, at).toBeGreaterThanOrEqual(12);
          if (times === 2) expect(fr.lines, at).toBeGreaterThan(1);
        }
        const ko = await measure(html.ko, 464, "default");
        expect(ko, engine).toMatchObject({ lines: 1 });
        expect(ko.card, engine).toBeLessThan(400);
      } finally {
        await browser.close();
      }
    }
  }, 60_000);
});
