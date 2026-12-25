import { readFileSync } from "node:fs";
import { ChevronDown } from "lucide-react";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { Button } from "@/design/ui/button";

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
