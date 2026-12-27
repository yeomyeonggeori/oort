import { readFileSync } from "node:fs";
import { ChevronDown } from "lucide-react";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { resolveLocaleContext, supportedLocales } from "@momo/core/i18n";
import { createDeferredLocaleService } from "@momo/core/i18n/deferred";
import { catalog as en } from "@momo/core/i18n/generated/en-US";
import { catalog as es } from "@momo/core/i18n/generated/es-419";
import { catalog as fr } from "@momo/core/i18n/generated/fr-FR";
import { catalog as ja } from "@momo/core/i18n/generated/ja-JP";
import { catalog as ko } from "@momo/core/i18n/generated/ko-KR";
import { catalog as zhHans } from "@momo/core/i18n/generated/zh-Hans";
import { catalog as zhHant } from "@momo/core/i18n/generated/zh-Hant";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { wordOf } from "@/testkit/markup.browser";
import { Button } from "@/design/ui/button";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { memberFor, makeDirectory } from "@momo/core/features/workspace/directory";
import { AskRow } from "./Decisions";
import { HomeHeadActions } from "./HomeHeadActions";

// 좁은 창에서 프로젝트 화면이 잃으면 안 되는 것 (#8126): 설정과 보관으로 가는 ⋯, 서로 겹치지 않는 수와 날짜.
// 이름 칸의 클래스는 화면의 소스에서 읽는다. 거기에 줄지 않는 이름이 다시 들어오면 ⋯가 판 밖으로 나가 빨개진다.
const TITLE = /<h1 className="([^"]+)">/.exec(readFileSync(new URL("./ProjectPage.tsx", import.meta.url), "utf8"))![1]!;
const NAME = "2026년 하반기 결제와 정산 화면 새로 짓기";
const name = renderToStaticMarkup(h(Button, { variant: "ghost", size: "sm", className: "tap-target max-w-full px-2 text-title" }, h("span", { className: "truncate" }, NAME), h(ChevronDown, { className: "text-icon" })));
const icon = (id: string) => renderToStaticMarkup(h(Button, { id, variant: "ghost", size: "sm", className: "shrink-0" }, "⋯"));
const count = (word: string, n: number) => `<span class="project-count" data-numeric=""><span class="project-count-name">${word}</span>${n}</span>`;
const row = (date: string) => `<li class="project-row"><a class="project-open"></a><span class="project-name"><b class="truncate">Rebuild payments</b><span class="work-now">Payment approval server</span></span><span class="project-milestones"></span>${count("Response needed", 1)}${count("Blocked", 0)}${count("In progress", 2)}<span class="project-date"><b data-numeric="">${date}</b></span></li>`;
const BODY = `<div id="pane"><div class="work-head-row">${icon("back")}<h1 class="${TITLE}">${name}</h1><span class="work-goal">목표</span><a class="project-faces"><span style="width:144px">얼굴 여섯</span></a>${icon("menu")}</div>
<section class="work-home"><ul class="work-card project-rows" data-flows=""><li class="project-row" data-head=""><span></span></li>${row("December 29")}${row("January 12")}</ul></section></div>`;

describe.skipIf(ENGINES.length === 0)("좁은 프로젝트 화면 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 긴 이름에서도 ⋯가 판 안에 서고, 수와 날짜가 겹치지 않는다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
      // 판의 폭은 창에서 왼쪽 메뉴와 여백을 뺀 것이다.
      const classes = [...BODY.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/));
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${await compileTokensCss(classes)} body{margin:0} #pane{width:calc(100vw - 332px)}</style></head><body>${BODY}</body></html>`);
      // 넓은 데서 좁혀 간다. WebKit은 좁게 여는 것보다 좁혀 갈 때 줄의 높이를 놓친다.
      for (const [width, faces] of [[900, true], [760, false], [720, false]] as const) {
        await page.setViewportSize({ width, height: 800 });
        const seen = await page.evaluate(() => {
          const right = document.getElementById("pane")!.getBoundingClientRect().right;
          const rows = [...document.querySelectorAll<HTMLElement>(".project-row:not([data-head])")];
          return {
            menu: document.getElementById("menu")!.getBoundingClientRect().right <= right,
            faces: getComputedStyle(document.querySelector(".project-faces")!).display !== "none",
            overlaps: rows.flatMap((el) => {
              const parts = [...el.querySelectorAll(".project-count, .project-date")].map((part) => part.getBoundingClientRect());
              return parts.flatMap((a, i) => parts.slice(i + 1).filter((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1));
            }).length,
            stacked: rows[1]!.getBoundingClientRect().top >= rows[0]!.getBoundingClientRect().bottom - 1 && rows.every((el) => [...el.children].every((part) => part.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1)),
          };
        });
        expect({ width, ...seen }).toEqual({ width, menu: true, faces, overlaps: 0, stacked: true });
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 한눈에의 표 머리 (#8126 22번). 칸 사이가 8이면 「막힘 하고 있음」이 한 낱말처럼 읽힌다. 잰 자리의 폭은 창 1100(판 768)과 그 위아래다.
const TABLES = (["ko-KR", "en-US"] as const).map((lang) => {
  const names = (["needsReply", "blocked", "doing"] as const).map((state) => wordOf(lang, WORK_STATE_KEY[state]));
  const cells = names.map((name) => `<span class="project-count">${name}</span>`).join("");
  return `<section class="work-home"><ul class="work-card project-rows" data-flows=""><li class="project-row" data-head=""><span>${wordOf(lang, "workItems.flow.progress")}</span><span></span>${cells}<span class="project-date">29</span></li>${row("December 29")}</ul></section>`;
}).join("");

describe.skipIf(ENGINES.length === 0)("업무 첫 화면의 표 머리 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 어느 폭에서나 머리의 낱말 사이가 16 이상이고 표가 판을 넘지 않는다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const classes = [...TABLES.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.split(/\s+/));
      const widths = [948, 860, 859, 768, 700, 640];
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${await compileTokensCss(classes)} body{margin:0}</style></head><body>${widths.map((w) => `<div data-pane="${w}" style="width:${w}px">${TABLES}</div>`).join("")}</body></html>`);
      const seen = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-pane]")].map((pane) => {
        const right = pane.getBoundingClientRect().right;
        const heads = [...pane.querySelectorAll<HTMLElement>("[data-head]")].filter((head) => head.getBoundingClientRect().height > 0);
        const gaps = heads.flatMap((head) => {
          const boxes = [...head.querySelectorAll(".project-count")].map((el) => el.getBoundingClientRect());
          return boxes.slice(1).map((box, i) => box.left - boxes[i]!.right);
        });
        return { pane: pane.dataset.pane, heads: heads.length, apart: gaps.every((gap) => gap >= 15.5), out: [...pane.querySelectorAll(".project-row > *")].some((el) => el.getBoundingClientRect().right > right + 0.5) };
      }));
      expect(seen.filter((one) => one.heads > 0).length).toBeGreaterThan(3);
      for (const one of seen) expect(one).toEqual({ ...one, apart: true, out: false });
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 업무 첫 화면의 머리 (#8126). 제목의 클래스는 화면의 소스에서 읽고, 단추는 진짜 부품이 그린다. 일곱 언어의 말로 잰다: 길이가 두 배쯤 갈린다.
const HOME_TITLE = /<h1 className="([^"]+)">\{title\}<\/h1>/.exec(readFileSync(new URL("./ProjectHome.tsx", import.meta.url), "utf8"))![1]!;
const CATALOGS = { "ko-KR": ko, "en-US": en, "ja-JP": ja, "zh-Hans": zhHans, "zh-Hant": zhHant, "es-419": es, "fr-FR": fr };
const HEADS = supportedLocales.map((lang) => {
  const catalog = CATALOGS[lang];
  const service = createDeferredLocaleService({ ...resolveLocaleContext(lang, { languages: [lang] }), catalog, fallbackCatalog: catalog });
  const locale = { service, subscribe: () => () => undefined, getSnapshot: () => null } as unknown as AppLocale;
  const actions = h(HomeHeadActions, { projects: [{ id: "a", name: "A" }], picking: false, onPicking: () => undefined, onCreate: () => undefined });
  return `<div class="work-head-row" data-lang="${lang}"><h1 class="${HOME_TITLE}">${service.formatMessage("workItems.nav.title")}</h1>${renderToStaticMarkup(h(MemoryRouter, null, h(LocaleProvider, { locale, children: actions })))}</div>`;
}).join("");
// 판의 폭과 거기서 서는 단추 수. 600은 셋이 다 서는 가장 좁은 폭이고, 568과 428은 왼쪽 목록이 열린 창 900과 760이다.
const HEAD_PANES = { 948: 3, 600: 3, 568: 2, 428: 2 };
const headsIn = (panes: Record<string, number>) => Object.keys(panes).map((px) => `<div data-pane="${px}" style="width:${px}px">${HEADS}</div>`).join("");

describe.skipIf(ENGINES.length === 0)("좁은 업무 첫 화면의 머리 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 어느 언어에서도 제목이 다 보이고 단추가 판 안에 선다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const classes = [...HEADS.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/));
      const css = await compileTokensCss(classes);
      // 데스크탑의 판들을 한 창에서 재고, 폰 폭의 웹(단추가 커진다)은 창째 좁혀서 잰다.
      for (const [width, panes] of [[1280, HEAD_PANES], [360, { 360: 2 }]] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0}</style></head><body>${headsIn(panes)}</body></html>`);
        const seen = await page.evaluate(() =>
          Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-pane]")].map((pane) => [pane.dataset.pane, [...pane.querySelectorAll<HTMLElement>(".work-head-row")].map((row) => {
            const right = row.getBoundingClientRect().right;
            const title = row.querySelector("h1")!;
            const buttons = [...row.querySelectorAll<HTMLElement>("a, button")].filter((el) => el.getBoundingClientRect().width > 0);
            const cut = title.clientWidth === 0 || title.scrollWidth > title.clientWidth || buttons.some((el) => el.getBoundingClientRect().right > right || el.scrollWidth > el.clientWidth);
            return `${row.dataset.lang} ${buttons.length}${cut ? " 잘림" : ""}`;
          })]))
        );
        expect(seen).toEqual(Object.fromEntries(Object.entries(panes).map(([px, count]) => [px, supportedLocales.map((lang) => `${lang} ${count}`)])));
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 「처리할 일」의 줄은 좁은 칸(인박스는 352, 업무 첫 화면은 창 720에서 356)에 서면 영어로는 제목도 상태도 꼬리표 왼쪽에 한 줄로 못 선다. 줄이지 않고
// 두 줄로 내린다 (#8126).
const ASKER = memberFor(makeDirectory([]), "11111111-1111-4111-8111-111111111111");
const askRow = (faces: number) => `<ul class="work-card work-asks">${renderToStaticMarkup(h(MemoryRouter, null, h(AskRow, { number: 1, title: "Card registration screen", project: "Rebuild payments for 2027", to: "/work", pending: true, faces: Array.from({ length: faces }, () => ASKER), words: "It's your turn to confirm before this can move on", children: null })))}</ul>`;
// 글이 넓어지는 세 가지: 다른 글꼴(클라우드의 리눅스 서체는 영문이 이만큼 넓다) · 더 넓은 글꼴 · 브라우저의 글자 크기 125%.
const WIDER = [
  { text: "이 기계의 글꼴", css: "", lines: 2 },
  { text: "넓은 글꼴", css: ":root{--font-sans:Verdana,'DejaVu Sans',sans-serif} body{letter-spacing:.02em}", lines: 2 },
  { text: "더 넓은 글꼴", css: "body{letter-spacing:.2em}", lines: 2 },
  { text: "글자 125%", css: "html{font-size:20px}", lines: 3 },
];
const ASK = `<div style="width:352px"><section class="inbox-asks border-b border-line px-3 pb-3 pt-2">${askRow(1)}</section></div><div style="width:356px"><div class="work-home">${askRow(2)}</div></div>`;

describe.skipIf(ENGINES.length === 0)("좁은 칸의 내 차례 한 줄 (실제 엔진, #8126)", () => {
  // 상태는 어느 글꼴에서도 다 보인다. 제목은 정한 줄 수까지 접히고 그보다 길면 말줄임이다(짧은 제목도 글꼴이 넓으면 세 줄이 된다).
  it.each(ENGINES)("%s: 영어로도, 글이 넓어져도 상태는 다 보이고 제목은 접힌다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const classes = [...ASK.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.split(/\s+/));
      const css = await compileTokensCss(classes);
      for (const { text, css: wider, lines } of WIDER) {
        await page.setContent(`<!doctype html><html lang="en"><head><style>${css} body{margin:0} ${wider}</style></head><body>${ASK}</body></html>`);
        const seen = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".work-ask")].map((row) => {
          const name = row.querySelector<HTMLElement>(".work-ask-name")!;
          const [title, says] = [...name.children] as HTMLElement[];
          const count = (el: HTMLElement, height: number) => Math.round(height / parseFloat(getComputedStyle(el).lineHeight));
          return {
            title: { shown: count(title!, title!.clientHeight), needs: count(title!, title!.scrollHeight), cut: title!.scrollWidth > title!.clientWidth },
            says: { wraps: count(says!, says!.clientHeight) > 1, cut: says!.scrollWidth > says!.clientWidth || says!.scrollHeight > says!.clientHeight + 1 },
            overlapsTag: name.getBoundingClientRect().right > row.querySelector(".work-tag")!.getBoundingClientRect().left,
          };
        }));
        expect(seen).toHaveLength(2);
        for (const one of seen) {
          expect(one, text).toEqual({ title: { shown: Math.min(one.title.needs, lines), needs: one.title.needs, cut: false }, says: { wraps: true, cut: false }, overlapsTag: false });
          expect(one.title.needs, text).toBeGreaterThan(1);
        }
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
