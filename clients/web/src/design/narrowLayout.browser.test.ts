import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { SettingsNav } from "@/features/settings/shell/SettingsNav";
import { SETTINGS_SECTIONS } from "@/features/settings/settingsNav";
import { UnfurlCards } from "@/features/timeline/UnfurlCards";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";

// 폰 폭에서 화면 밖으로 나가거나 가려지지 않던 것들을 실제 엔진에서 잰다 (#8057). 마크업은 진짜 컴포넌트가 그린다.
const locale = await koreanLocaleForTest();
const html = (node: ReactElement) => renderToStaticMarkup(h(LocaleProvider, { locale, children: node }));
const noop = () => undefined;
const CARD = html(
  h(UnfurlCards, {
    unfurls: [{ id: "u", messageId: "m", url: "https://example.com/guide", status: "ok", title: "게이트웨이 오류 대응 런북과 재시작 순서를 정리한 문서", description: "502가 반복될 때 요청 경로와 워커 상태를 확인하는 순서입니다. 마지막에 되돌리는 길도 있어요.", domain: "example.com" }],
    preference: "compact",
    canRemove: true,
    onRemove: async () => undefined,
  })
);
const NAV = html(h(SettingsNav, { sections: SETTINGS_SECTIONS, current: "devTools", onSelect: noop, onBack: noop, onKeyDown: noop, registerRef: noop }));
const BODY = `<div id="row" class="bubble-row" data-bubble-side="mine" data-bubble-shape="single"><div data-row-body class="min-w-0 flex-1">${CARD}</div></div>
<div id="nav">${NAV}</div>
<div class="app-shell" style="height:300px"><div id="drawer" class="sidebar-drawer" data-open></div></div>
<div id="scrim" class="fixed inset-0 bg-scrim layer-overlay-scrim"></div>`;

describe.skipIf(ENGINES.length === 0)("폰 폭 배치 (실제 엔진, #8057)", () => {
  it.each(ENGINES)("%s: 내 글의 링크 카드 · 설정에서 나가는 단추 · 창 뒤 서랍", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
      const classes = [...BODY.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/));
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${await compileTokensCss(classes)} body{margin:0}</style></head><body>${BODY}</body></html>`);
      const m = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        document.querySelector('[data-testid="settings-nav-devTools"]')!.scrollIntoView({ inline: "nearest" });
        const card = box('[data-testid="unfurl-group"]');
        const back = box('[data-testid="settings-back-to-app"]');
        const chosen = box('[data-testid="settings-nav-devTools"]');
        const drawer = box("#drawer");
        return {
          card: [card.left >= 0, card.right <= 390],
          back: [back.left >= 0, back.right <= chosen.left],
          chosen: chosen.right <= 390,
          overDrawer: document.elementFromPoint(drawer.left + 20, drawer.top + 20)?.id,
        };
      });
      expect(m).toEqual({ card: [true, true], back: [true, true], chosen: true, overDrawer: "scrim" });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
