import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 대화가 떠 있는 머리와 입력칸 뒤로 지나가는 기하 (#8126 B, `talk-bleed` · `talkInsets.ts`).
//
//   가리지 않는다   맨 위 · 맨 아래 줄은 머리 아래 · 입력칸 위에 선다. 스크롤 상자의 `scroll-padding`이 덮은 높이와 같아 초점과
//                   `scrollIntoView`가 줄을 알약 뒤에 두지 않는다.
//   밀리지 않는다   안쪽 어디에 초점이 가도 목록을 담은 상자는 스크롤되지 않는다(`overflow: hidden`이면 입력칸 뒤로 들어간 몫만큼 밀렸다).
//   눌린다          빈 작업 띠 자리에 선 이동 알약을 독이 가로막지 않는다. 카드 자신은 누름을 받는다.
//   폰 폭           600 미만에서는 아무것도 겹치지 않는다.
//   읽힌다          짙은 단추가 입력칸 뒤로 지나가도 안내 줄(`data-composer-meta-slot`)의 대비가 4.5 아래로 내려가지 않는다.
// =============================================================================

const HEAD = 64;
const DOCK = 150;

const html = (css: string) => `<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; height: 100%; }
.chat-region { position: relative; display: flex; flex-direction: column; height: 600px; }
.row { height: 60px; }
</style></head><body class="bg-pane text-ink">
<div class="chat-region" style="--talk-head-size: ${HEAD}px; --talk-foot-size: ${DOCK}px">
  <header class="channel-head shrink-0" style="height: ${HEAD}px"></header>
  <div id="box" class="talk-bleed timeline-inset flex-1 overflow-clip timeline-strip">
    <div class="relative talk-fill">
      <div id="list" class="timeline-scroller overflow-y-auto h-full">
        <div class="talk-head-space" data-talk-space></div>
        ${Array.from({ length: 30 }, (_, i) => `<div class="row" tabindex="-1" id="r${i}">${i}</div>`).join("")}
        <div class="talk-foot-space" data-talk-space></div>
      </div>
      <button id="pill" class="layer-content-float absolute talk-pill-bottom right-3 h-control rounded-full toolbar-float">↓</button>
    </div>
  </div>
  <div id="dock" class="composer-dock shrink-0" data-composer-shell style="height: ${DOCK}px">
    <div id="rail" class="h-composer-banner" data-dock-bare data-state="idle"></div>
    <form class="relative p-3 pb-0 data-rail:pt-0" data-rail data-dock-body><div id="card" class="composer-card" style="height: 90px"><p id="hint" class="text-ink-muted" data-composer-meta-slot></p></div></form>
  </div>
</div></body></html>`;

const CLASSES = [
  "bg-pane", "text-ink", "text-ink-muted", "channel-head", "shrink-0", "talk-bleed", "timeline-inset", "flex-1", "overflow-clip", "timeline-strip",
  "relative", "talk-fill", "timeline-scroller", "overflow-y-auto", "h-full", "talk-head-space", "talk-foot-space",
  "layer-content-float", "absolute", "talk-pill-bottom", "right-3", "h-control", "rounded-full", "toolbar-float",
  "composer-dock", "h-composer-banner", "composer-card", "p-3", "pb-0", "data-rail:pt-0",
];

const engines = new Map<EngineName, Browser>();
let css = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  css = await compileTokensCss(CLASSES);
  const playwright = await import("playwright");
  for (const name of ENGINES) engines.set(name, await playwright[name].launch());
}, 60_000);

afterAll(async () => {
  for (const browser of engines.values()) await browser.close();
});

async function open(engine: EngineName, width: number): Promise<Page> {
  const page = await engines.get(engine)!.newPage({ viewport: { width, height: 600 } });
  await page.setContent(html(css));
  return page;
}

const measure = (page: Page) =>
  page.evaluate(() => {
    const rect = (id: string) => document.getElementById(id)!.getBoundingClientRect();
    const list = document.getElementById("list")!;
    const box = document.getElementById("box")!;
    const pill = rect("pill");
    const card = rect("card");
    const at = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("[id]")?.id ?? null;
    return {
      list: { top: rect("list").top, bottom: rect("list").bottom },
      first: rect("r0").top,
      last: rect("r29").bottom,
      dockTop: rect("dock").top,
      padding: [getComputedStyle(list).scrollPaddingTop, getComputedStyle(list).scrollPaddingBottom],
      boxScroll: box.scrollTop,
      gap: list.scrollHeight - list.scrollTop - list.clientHeight,
      pillToCard: card.top - pill.bottom,
      onPill: at(pill.left + pill.width / 2, pill.top + pill.height / 2),
      onCard: at(card.left + 40, card.top + 45),
    };
  });

describe.skipIf(ENGINES.length === 0)("대화는 떠 있는 머리와 입력칸 뒤로 지나가되 가려지지 않는다", () => {
  it.each(ENGINES)("%s: 목록은 판 전체이고, 첫 줄은 머리 아래 · 끝 줄은 입력칸 위에 선다", async (engine) => {
    const page = await open(engine, 1000);
    const top = await measure(page);
    expect(top.list).toEqual({ top: 0, bottom: 600 });
    expect(top.first).toBe(HEAD);
    // 위는 머리에 딱 붙지 않게 16을 더 둔다(초점 테두리와 줄 도구가 흐려지는 띠에 묻히지 않는다).
    expect(top.padding).toEqual([`${HEAD + 16}px`, `${DOCK}px`]);
    await page.evaluate(() => {
      const list = document.getElementById("list")!;
      list.scrollTop = list.scrollHeight;
    });
    const end = await measure(page);
    expect(end.gap).toBe(0);
    // 에이전트가 있는 대화는 입력창 위에 서는 코메토의 머리만큼(14) 더 비켜 선다. 없는 대화는 입력칸에 바로 닿는다(#8126).
    expect(end.dockTop - end.last).toBe(14);
    await page.evaluate(() => {
      document.querySelector("form")!.removeAttribute("data-rail");
      const list = document.getElementById("list")!;
      list.scrollTop = list.scrollHeight;
    });
    const plain = await measure(page);
    expect([plain.gap, plain.dockTop - plain.last]).toEqual([0, 0]);
    await page.close();
  });

  it.each(ENGINES)("%s: 끝 줄로 초점을 옮겨도 목록을 담은 상자가 밀리지 않고, 줄은 입력칸 위에 보인다", async (engine) => {
    const page = await open(engine, 1000);
    await page.evaluate(() => document.getElementById("r29")!.focus());
    await page.evaluate(() => document.getElementById("r29")!.scrollIntoView({ block: "end" }));
    await page.evaluate(() => document.getElementById("pill")!.scrollIntoView({ block: "center" }));
    const at = await measure(page);
    expect(at.boxScroll).toBe(0);
    expect(at.list).toEqual({ top: 0, bottom: 600 });
    expect(at.last).toBeLessThanOrEqual(at.dockTop + 0.5);
    await page.close();
  });

  it.each(ENGINES)("%s: 작업 띠가 비면 이동 알약은 카드 12 위에 서고, 그 자리에서 눌린다", async (engine) => {
    const page = await open(engine, 1000);
    const at = await measure(page);
    expect(at.pillToCard).toBe(12);
    expect(at.onPill).toBe("pill");
    expect(at.onCard).toBe("card");
    await page.close();
  });

  // 배포 빌드의 크로미움에서 재 둔, 단추가 바로 뒤에 섰을 때 유리의 상대 휘도다(밝게 0.603 · 어둡게 0.070). 규칙을 빼면 4.16 · 3.63이다.
  it.each(ENGINES)("%s: 짙은 단추가 유리 뒤로 지나가도 안내 줄은 읽힌다", async (engine) => {
    const page = await open(engine, 1000);
    for (const [colorScheme, glass] of [["light", 0.603], ["dark", 0.07]] as const) {
      await page.emulateMedia({ colorScheme });
      const ink = await page.evaluate(() => {
        const context = document.createElement("canvas").getContext("2d")!;
        context.fillStyle = getComputedStyle(document.getElementById("hint")!).color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((byte) => {
          const c = byte / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      });
      const [light, dark] = [Math.max(ink, glass), Math.min(ink, glass)];
      expect((light + 0.05) / (dark + 0.05), colorScheme).toBeGreaterThanOrEqual(4.5);
    }
    await page.close();
  });

  it.each(ENGINES)("%s: 폰 폭(600 미만)에서는 목록이 머리와 입력칸 사이에만 선다", async (engine) => {
    const page = await open(engine, 390);
    const at = await measure(page);
    // 에이전트가 있는 대화는 코메토의 머리만큼(6) 목록이 짧다(#8126).
    expect(at.list).toEqual({ top: HEAD, bottom: 600 - DOCK - 6 });
    expect(at.first).toBe(HEAD);
    expect(at.padding).toEqual(["0px", "0px"]);
    await page.close();
  });
});
