import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { measureHoverToolbarOverlap } from "../../../scripts/lib/hoverToolbarOverlap.mjs";
import { TOOLBAR_CLASS } from "./MessageActions";

// 웹 말풍선 ①(ADR-0189 증보 8 D-2 · C-1b · C-2)의 값을 **엔진이 계산한 값**으로 잰다. 클래스 · 속성은 행이 찍는 그대로다.
const LONG = "배포 노트 초안 올려 뒀어요 ".repeat(12);
const row = (id: string, side: string, shape: string, join: string, text: string, avatar: boolean) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="${shape}"><div data-row-body class="min-w-0 flex-1">
  <div class="bubble-line">${avatar ? `<span class="bubble-avatar"><span id="${id}-face" class="size-bubble-avatar"></span></span>` : ""}<div class="bubble-anchor"><div id="${id}-shape" class="bubble-shape" data-bubble-join="${join}">${text}</div></div>
  <time id="${id}-time" class="bubble-time text-meta font-medium">10:41</time></div><div id="${id}-rest">답글</div></div></div>`;

async function html(): Promise<string> {
  const css = await compileTokensCss(["min-w-0", "flex-1", "size-bubble-avatar"]);
  return `<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px} #narrow{width:400px}</style></head><body>
${row("o", "other", "first", "bl", LONG, true)}${row("m", "mine", "middle", "tr br", "ㅋ", false)}<div id="narrow">${row("n", "other", "single", "", LONG, true)}</div></body></html>`;
}

// 웹 말풍선 ②(시안 D-3b · #6937 검수 M2 · M5): 클래스는 `MessageRow` · `Timeline` · `MessageBody` · `MessageEditor`가 찍는 그대로다.
const TWO = `<div id="lane" class="bubble-lane"><div>오늘</div></div>
<div id="f" class="bubble-row" data-bubble-side="other" data-bubble-shape="first" data-bubble-flush=""><div data-row-body class="min-w-0 flex-1">
  <div id="f-name" class="bubble-name font-semibold">상대</div><div class="bubble-line"><span class="bubble-avatar"></span><div class="bubble-anchor"><div id="f-shape" class="bubble-shape">글</div></div>
  <time id="f-time" class="bubble-time text-meta font-medium">16:12</time></div><div id="f-tail" class="mt-1 bubble-tail">답글 4개</div></div></div>
<div id="c" class="bubble-row" data-bubble-side="mine" data-bubble-shape="single"><div data-row-body class="min-w-0 flex-1">
  <div class="bubble-line"><div class="bubble-anchor"><div id="c-shape" class="bubble-shape"><a id="c-link" class="text-signal-text underline">링크</a>
  <span id="c-mention" class="rounded-sm px-1 font-semibold bg-signal-soft text-signal-text">@상대</span><span id="c-self" class="rounded-sm px-1 font-semibold bg-signal text-on-signal">@나</span></div></div>
  <time class="bubble-time">16:13</time></div><textarea id="c-editor" class="w-full bg-surface-raised text-body text-ink">고치는 중</textarea><div id="c-tail" class="mt-1 bubble-tail">답글 1개</div></div></div>
<div id="w" class="bubble-row" data-bubble-side="mine" data-bubble-shape="single" data-bubble-content="fullCard"><div data-row-body class="min-w-0 flex-1"><div id="w-card">승인</div></div></div>`;

describe.skipIf(ENGINES.length === 0)("웹 말풍선 ② 계산값 (시안 D-3b)", () => {
  it.each(ENGINES)("%s: 구분 줄은 판 전체 · 위 0 · 이름 13 / 18 · 시각 12 · 답글 줄 글 시작 선 · 넓은 카드 · 내 말풍선 대비 4.5 · 편집 칸", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const css = await compileTokensCss(["min-w-0", "flex-1", "font-semibold", "font-medium", "text-meta", "text-body", "mt-1", "underline", "rounded-sm", "px-1", "w-full", "text-signal-text", "bg-signal-soft", "bg-signal", "text-on-signal", "bg-surface-raised", "text-ink"]);
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px}</style></head><body>${TWO}</body></html>`);
      const measure = () => page.evaluate(() => {
        const el = (id: string) => document.getElementById(id)!;
        const box = (id: string) => el(id).getBoundingClientRect();
        const ctx = document.createElement("canvas").getContext("2d")!;
        const pixelOf = (color: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return Array.from(ctx.getImageData(0, 0, 1, 1).data); };
        const lum = (c: number[]) => { const [r, g, b] = c.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const ground = (node: Element): number[] => { for (let n: Element | null = node; n; n = n.parentElement) { const c = pixelOf(getComputedStyle(n).backgroundColor); if (c[3] > 0) return c; } return [255, 255, 255, 255]; };
        const contrast = (id: string) => { const a = lum(pixelOf(getComputedStyle(el(id)).color)), b = lum(ground(el(id))); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
        const s = (id: string) => getComputedStyle(el(id));
        return {
          lane: [box("lane").width, box("lane").left], flushTop: s("f").paddingTop, name: [s("f-name").fontSize, s("f-name").lineHeight], time: s("f-time").fontSize,
          tail: [box("f-tail").left - box("f").left, box("f-tail").top - box("f-shape").bottom, box("c").right - box("c-tail").right],
          card: [box("w-card").left - box("w").left, box("w-card").width],
          contrast: ["c-link", "c-mention", "c-self", "c-editor"].map(contrast),
        };
      });
      for (const theme of ["light", "dark"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        const m = await measure();
        expect(m.lane).toEqual([1200, 0]);
        expect(m.flushTop).toBe("0px");
        expect(m.name).toEqual(["13px", "18px"]);
        expect(m.time).toBe("12px");
        expect(m.tail).toEqual([72, 4, 28]);
        expect(m.card).toEqual([60, 644]);
        for (const ratio of m.contrast) expect([theme, ratio >= 4.5]).toEqual([theme, true]);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe.skipIf(ENGINES.length === 0)("웹 말풍선 ① 계산값 (시안 D-2 · C-1b · C-2)", () => {
  it.each(ENGINES)("%s: 칸은 판 전체 · 사진 36 아래 끝 · 왼쪽 60 · 오른쪽 16 · 간격 16 / 2 · 반경 18 / 4 · 폭 45 ~ min(75%%, 560) · 안 여백 12 × 8", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.setContent(await html());
      const m = await page.evaluate(() => {
        const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
        const css = (id: string) => getComputedStyle(document.getElementById(id)!);
        const o = box("o"), os = box("o-shape"), m = box("m"), ms = box("m-shape"), mt = box("m-time"), n = box("n"), ns = box("n-shape");
        return {
          rowWidth: o.width, rowLeft: o.left, left: os.left - o.left, restLeft: box("o-rest").left - o.left, widthWide: os.width, widthNarrow: ns.width,
          narrowContent: n.width - 32, face: [box("o-face").width, box("o-face").height, box("o-face").bottom - os.bottom], right: m.right - ms.right, timeBeforeMine: mt.right <= ms.left, minWidth: ms.width,
          padTop: [css("o").paddingTop, css("m").paddingTop], pad: [css("o-shape").paddingLeft, css("o-shape").paddingTop],
          other: [css("o-shape").borderTopLeftRadius, css("o-shape").borderBottomLeftRadius, css("o-shape").borderBottomRightRadius],
          mine: [css("m-shape").borderTopLeftRadius, css("m-shape").borderTopRightRadius, css("m-shape").borderBottomRightRadius],
        };
      });
      expect([m.rowWidth, m.rowLeft]).toEqual([1200, 0]);
      expect([m.left, m.restLeft, m.right]).toEqual([60, 60, 16]);
      expect(m.widthWide).toBe(560);
      expect(m.face).toEqual([36, 36, 0]);
      expect(m.widthNarrow).toBeCloseTo(m.narrowContent * 0.75, 0);
      expect(m.minWidth).toBeGreaterThanOrEqual(45);
      expect(m.timeBeforeMine).toBe(true);
      expect(m.padTop).toEqual(["16px", "2px"]);
      expect(m.pad).toEqual(["12px", "8px"]);
      expect(m.other).toEqual(["18px", "4px", "18px"]);
      expect(m.mine).toEqual(["18px", "4px", "4px"]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 칸이 판 전체여도 늘어나는 것은 말풍선의 글뿐이다(ADR-0189 증보 11). 나머지는 칸이 720이던 때의 폭이 상한이고, 내 글에 딸린 것은 오른쪽 끝에, 받은 글에
// 딸린 것과 넓은 카드는 받은 글의 왼쪽 선에 선다. 제 폭이 있는 카드(620)는 그 값 그대로다. 사보타주: `bubbles.css`의 `@layer components`를 벗기면 카드 620이
// 644로 자라고, 층을 지우면 딸린 줄이 판 끝까지 가고, 칸의 `inline-size: 100%`를 지우면 진행 줄의 폭이 0이 된다.
const LINES = "긴 안내 글 한 줄이에요 ".repeat(60);
const under = (id: string, side: string, tag: string, inner: string) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="single" ${tag}><div data-row-body class="min-w-0 flex-1"><div class="bubble-line"><div class="bubble-anchor"><div id="${id}-shape" class="bubble-shape">${LONG}</div></div></div>${inner}</div></div>`;
const parts = (id: string) => `<div id="${id}-own" class="conversation-card">${LINES}</div><p id="${id}-free">${LINES}</p>
  <div id="${id}-slot" data-testid="message-run-status-slot" class="flex min-w-0 flex-col"><div id="${id}-ask" class="request-card">일</div></div>
  <div id="${id}-thought" data-testid="request-thought-slot" class="flex h-6 min-w-0 shrink-0 items-center @container"><span id="${id}-says">읽는 중</span></div>`;
const bareRow = (id: string, side: string) =>
  `<div class="bubble-row" data-bubble-side="${side}" data-bubble-shape="single"><div data-row-body class="min-w-0 flex-1"><div class="bubble-line"><div class="bubble-anchor"><div id="${id}" class="bubble-shape" data-bubble-bare=""><svg id="${id}-pic" class="block h-auto max-w-full" width="2072" height="110" viewBox="0 0 2072 110"></svg></div></div><time id="${id}-time" class="bubble-time">10:41</time></div></div></div>`;
// 출처 줄은 부품이 단 클래스를 그대로 읽어 세운다: `max-w-full`이 돌아오면 층을 이겨 판 끝까지 늘어나므로 여기서 어긋난다.
const HERE = dirname(fileURLToPath(import.meta.url));
const ORIGIN = (/const cls = cn\("([^"]+)", bubble \? "([^"]+)"/.exec(readFileSync(join(HERE, "OriginRefLine.tsx"), "utf8")) ?? []).slice(1).join(" ").split(" ");
const WIDE = under("r", "other", "", `${parts("r")}<div id="origin" class="${ORIGIN.join(" ")}"><span class="min-w-0 truncate">${LINES}</span></div>`) + under("s", "mine", "", parts("s")) + `<div class="bubble-row" data-bubble-side="other" data-bubble-shape="single" data-bubble-content="fullCard" id="t"><div data-row-body class="min-w-0 flex-1">${parts("t")}</div></div>`
  + bareRow("rb", "other") + bareRow("sb", "mine") + `<div class="bubble-row" data-bubble-side="other" data-bubble-shape="single"><div data-row-body class="min-w-0 flex-1"><div class="bubble-line"><div class="bubble-anchor"><div id="code" class="bubble-shape">${LONG}<pre id="pre" class="overflow-x-auto p-3">${"const wait = 50; ".repeat(40)}</pre></div></div></div></div></div>`
  + `<div class="bubble-lane"><div id="sys" data-testid="system-line" class="@container flex justify-center px-4"><div id="sys-in" class="min-w-0"><p class="text-balance text-center">${LINES}</p></div></div></div>`
  + `<div class="bubble-lane"><section data-testid="ai-connect-card" class="flex gap-2 px-4"><div class="shrink-0 w-message-avatar"></div><div id="connect" class="ai-card min-w-0 flex-1">${LINES}</div></section></div>`;

describe.skipIf(ENGINES.length === 0)("판이 넓어도 글과 카드는 늘어나지 않는다 (ADR-0189 증보 11)", () => {
  it.each(ENGINES)("%s: 말풍선 560(그 안의 코드 536) · 첨부 420 · 카드 620 · 딸린 줄 688 / 644(출처 줄도) · 시스템 줄의 글 688은 가운데 · 대화 끝의 연결 카드도 받은 글의 선 · 창 599에서 말풍선은 420", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const css = await compileTokensCss(["min-w-0", "flex-1", "flex", "flex-col", "h-6", "shrink-0", "items-center", "@container", "conversation-card", "request-card", "block", "h-auto", "max-w-full", "overflow-x-auto", "p-3", "justify-center", "px-4", "text-balance", "text-center", "gap-2", "w-message-avatar", "ai-card", "truncate", ...ORIGIN]);
      const page = await browser.newPage({ viewport: { width: 1720, height: 1600 } });
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0}</style></head><body>${WIDE}</body></html>`);
      const measure = () => page.evaluate(() => {
        const el = (id: string) => document.getElementById(id)!.getBoundingClientRect();
        const round = (v: number) => Math.round(v * 100) / 100;
        /** 줄의 왼쪽 끝에서 · 줄의 오른쪽 끝에서 · 폭 */
        const at = (id: string) => { const r = el(id); return [r.left, innerWidth - r.right, r.width].map(round); };
        return {
          text: [at("r-shape"), at("s-shape")], own: [at("r-own"), at("s-own"), at("t-own")], free: [at("r-free"), at("s-free"), at("t-free")],
          slot: [at("r-slot"), at("s-slot"), at("t-slot")], ask: [at("r-ask"), at("s-ask"), at("t-ask")], thought: [at("r-thought"), at("s-thought"), at("t-thought")],
          says: [round(el("r-says").left - el("r-thought").left), round(el("s-thought").right - el("s-says").right), el("s-says").width > 0],
          bare: [at("rb"), at("sb")], beside: [round(el("rb-time").left - el("rb-pic").right), round(el("sb-pic").left - el("sb-time").right)],
          code: [at("code")[2], at("pre")[2]], origin: at("origin"), system: at("sys-in"), connect: at("connect"), over: document.documentElement.scrollWidth - innerWidth,
        };
      });
      const wide = await measure();
      // 줄 안쪽은 좌우 16이다. 사진 칸이 없는 고정물이라 받은 말풍선은 16에서 시작하고, 딸린 것은 사진 자리(36 + 8)를 비운 60에서 시작한다.
      expect(wide.text).toEqual([[16, 1144, 560], [1144, 16, 560]]);
      expect(wide.own).toEqual([[60, 1040, 620], [1084, 16, 620], [60, 1040, 620]]);
      expect(wide.free).toEqual([[60, 1016, 644], [1016, 16, 688], [60, 1016, 644]]);
      expect(wide.slot).toEqual(wide.free);
      expect(wide.ask).toEqual([[60, 1190, 470], [1234, 16, 470], [60, 1190, 470]]);
      expect(wide.thought).toEqual(wide.free);
      expect(wide.says).toEqual([0, 0, true]);
      expect(wide.bare).toEqual([[16, 1284, 420], [1284, 16, 420]]);
      expect(wide.beside).toEqual([4, 4]);
      expect(wide.code).toEqual([560, 536]);
      expect(wide.origin).toEqual([72, 1004, 644]);
      expect(wide.system).toEqual([516, 516, 688]);
      expect(wide.connect).toEqual([60, 1040, 620]);
      expect(wide.over).toBe(0);
      await page.setViewportSize({ width: 599, height: 1600 });
      const narrow = await measure();
      expect(narrow.text).toEqual([[16, 163, 420], [163, 16, 420]]);
      expect(narrow.bare).toEqual([[16, 163, 420], [163, 16, 420]]);
      expect(narrow.over).toBe(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe.skipIf(ENGINES.length === 0)("대화는 옆으로 밀리지 않는다 (ADR-0189 증보 11)", () => {
  it.each(ENGINES)("%s: 판 밖으로 나간 것이 있어도 옆으로 굴린 만큼 밀리지 않는다. 표지가 없는 목록은 밀려서 이 시험이 헛돌지 않는다", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const css = await compileTokensCss(["timeline-scroller", "overflow-y-auto"]);
      const list = (id: string) => `<div id="${id}" class="timeline-scroller overflow-y-auto" style="width:300px;height:200px"><div style="width:360px;height:600px">글</div></div>`;
      const page = await browser.newPage({ viewport: { width: 700, height: 300 } });
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0;display:flex}</style></head><body><div data-talk-lane="">${list("talk")}</div>${list("other")}</body></html>`);
      const slid = async (id: string, x: number) => {
        await page.mouse.move(x, 100);
        await page.mouse.wheel(60, 0);
        await page.waitForTimeout(300);
        return page.evaluate((name) => document.getElementById(name)!.scrollLeft, id);
      };
      expect(await slid("other", 450)).toBeGreaterThan(0);
      expect(await slid("talk", 150)).toBe(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 얼굴 36(#8126 증보 10): 사진 옆에 서는 것은 모두 한 값(`--spacing-bubble-avatar`)에서 자리를 센다. 하나라도 옛 28을 세면 글의 시작 선이 갈라진다.
// 폰 폭(600 미만)은 폰 앱과 같은 28이고, 사진이 없을 때의 한 글자도 사진을 따라간다.
const START = (id: string, tag: string) => `<div id="${id}" class="bubble-row" data-bubble-side="other" data-bubble-shape="single" ${tag}><div data-row-body class="min-w-0 flex-1">
  <div id="${id}-name" class="bubble-name font-semibold">상대</div><div class="bubble-line"><span class="bubble-avatar"><span id="${id}-face" class="flex size-bubble-avatar text-meta">상</span></span><div class="bubble-anchor"><div id="${id}-shape" class="bubble-shape">글</div></div></div>
  <div id="${id}-origin" class="bubble-origin">스레드에서</div><div id="${id}-rest">알림 한 줄</div><div id="${id}-tail" class="mt-1 bubble-tail">답글 4개</div></div></div>`;

describe.skipIf(ENGINES.length === 0)("말풍선 글의 시작 자리 (#8126 증보 10)", () => {
  it.each(ENGINES)("%s: 이름 · 글 · 갈래 줄 · 답글 줄이 한 선에 서고, 카드와 딸린 줄은 말풍선의 왼쪽 끝에 선다", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const css = await compileTokensCss(["min-w-0", "flex-1", "flex", "font-semibold", "text-meta", "mt-1", "size-bubble-avatar"]);
      const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0}</style></head><body>${START("a", "")}${START("k", 'data-bubble-content="fullCard"')}</body></html>`);
      const measure = () => page.evaluate(() => {
        const el = (id: string) => document.getElementById(id)!;
        // 글자가 실제로 시작하는 자리: 상자가 아니라 글자의 범위를 잰다.
        const text = (id: string) => { const range = document.createRange(); range.selectNodeContents(el(id)); return Math.round(range.getBoundingClientRect().left - el(id.split("-")[0]).getBoundingClientRect().left); };
        const left = (id: string) => el(id).getBoundingClientRect().left - el(id.split("-")[0]).getBoundingClientRect().left;
        const face = el("a-face").getBoundingClientRect();
        return {
          face: [face.width, face.height, left("a-face")],
          initial: getComputedStyle(el("a-face")).fontSize,
          text: ["a-name", "a-shape", "a-origin", "a-tail"].map(text),
          edge: ["a-shape", "a-rest", "k-rest", "k-tail"].map(left),
        };
      });
      const wide = await measure();
      expect(wide.face).toEqual([36, 36, 16]);
      expect(wide.initial).toBe("15px");
      expect(wide.text).toEqual([72, 72, 72, 72]);
      expect(wide.edge).toEqual([60, 60, 60, 60]);
      await page.setViewportSize({ width: 500, height: 700 });
      const narrow = await measure();
      expect(narrow.face).toEqual([28, 28, 16]);
      expect(narrow.initial).toBe("12px");
      expect(narrow.text).toEqual([64, 64, 64, 64]);
      expect(narrow.edge).toEqual([52, 52, 52, 52]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 웹 말풍선 ③(#6966 · 시안 D-3b · L-2): 막대 닻 · 보내는 중 칸 · 답글 줄 다음 14 · 넓은 카드 아래 답글 줄(M-5) · 내 말풍선 안 코드 · 인용 대비(M-4) · 폭 400 넘침 0
// (폭 400의 막대는 올렸을 때만 서고 창 끝 안으로 비끼는 계산이 JS라 `MessageHoverToolbar.flip.test.tsx`가 잰다).
const bar = (id: string) => `<div id="${id}" role="toolbar" class="absolute right-3 hover-toolbar-straddle">👍 ✅ 🙏 · 반응 · 답장 · 더 보기</div>`;
const line = (id: string, side: string, inner: string, extra = "", hovered = true) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="single" ${extra}><div data-row-body class="min-w-0 flex-1"><div class="bubble-line">${side === "other" ? '<span class="bubble-avatar"></span>' : ""}
  <div id="${id}-anchor" class="bubble-anchor" data-bubble-anchor><div id="${id}-shape" class="bubble-shape">${inner}</div>${hovered ? bar(`${id}-bar`) : ""}</div><span id="${id}-slot" class="bubble-send-slot"><span data-send-pending>●●●</span></span><time class="bubble-time" data-shown>10:41</time></div></div></div>`;
const card = (id: string, side: string) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="single" data-bubble-content="fullCard"><div data-row-body class="min-w-0 flex-1"><div id="${id}-card">승인</div><div id="${id}-tail" class="mt-1 bubble-tail">답글 2개</div></div></div>`;
const THREE = line("o", "other", "짧은 글") + line("m", "mine", `<code id="m-code" class="rounded-sm bg-surface-hover font-mono text-meta px-1">x = 1</code><div class="quote-card"><div data-quote-head><span id="m-quote" class="text-ink-muted">인용 글</span></div></div>`, "data-bubble-after-thread")
  + card("w", "other") + card("v", "mine") + `<div id="narrow">${line("no", "other", LONG, "", false)}${line("nm", "mine", LONG, "", false)}</div>`;

describe.skipIf(ENGINES.length === 0)("웹 말풍선 ③ 계산값 (시안 D-3b · L-2)", () => {
  it.each(ENGINES)("%s: 막대는 말풍선 위 모서리 28 안쪽에서 가운데 쪽으로 · 보내는 중 칸은 말풍선 옆 · 답글 다음 14 · 카드 아래 답글 줄 · 코드 · 인용 4.5 · 폭 400 넘침 0", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const css = await compileTokensCss(["min-w-0", "flex-1", "absolute", "right-3", "hover-toolbar-straddle", "rounded-sm", "bg-surface-hover", "font-mono", "text-meta", "px-1", "quote-card", "text-ink-muted", "mt-1", "tap-target", "inline-flex", "size-6", "shrink-0"]);
      // 테마를 바꾼 직후에 재므로 색 바뀜 움직임(인용 카드의 `transition`)은 끈다.
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px} #narrow{width:400px} *{transition:none!important}</style></head><body>${THREE}</body></html>`);
      const measure = () => page.evaluate(() => {
        const el = (id: string) => document.getElementById(id)!;
        const box = (id: string) => el(id).getBoundingClientRect();
        const ctx = document.createElement("canvas").getContext("2d")!;
        const pixelOf = (color: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return Array.from(ctx.getImageData(0, 0, 1, 1).data); };
        const lum = (c: number[]) => { const [r, g, b] = c.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const ground = (node: Element): number[] => { for (let n: Element | null = node; n; n = n.parentElement) { const c = pixelOf(getComputedStyle(n).backgroundColor); if (c[3] > 0) return c; } return [255, 255, 255, 255]; };
        const contrast = (id: string) => { const a = lum(pixelOf(getComputedStyle(el(id)).color)), b = lum(ground(el(id))); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
        return {
          bar: [box("o-bar").left - box("o-anchor").right, box("m-anchor").left - box("m-bar").right, box("o-bar").top < box("o-anchor").top && box("o-bar").bottom > box("o-anchor").top],
          // 막대 밑단은 말풍선 위 여백의 끝에 맞춘다(#7054).
          depth: [box("o-bar").bottom - box("o-shape").top, box("m-bar").bottom - box("m-shape").top],
          slot: [box("m-anchor").left - document.querySelector("#m .bubble-time")!.getBoundingClientRect().right, document.querySelector("#m .bubble-time")!.getBoundingClientRect().left - box("m-slot").right], afterThread: getComputedStyle(el("m")).paddingTop,
          tail: [box("w-tail").left - box("w-card").left, box("v-tail").left - box("v-card").left],
          contrast: ["m-code", "m-quote"].map(contrast), overflow: el("narrow").scrollWidth - 400,
        };
      });
      for (const theme of ["light", "dark"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        const m = await measure();
        expect(m.bar).toEqual([-28, -28, true]);
        expect(m.depth).toEqual([8, 8]);
        // 시각이 보이는 보내는 중 줄(#7051): 시각은 말풍선 옆 4 그대로, 시계 칸은 시각 바깥 6.
        expect(m.slot).toEqual([4, 6]);
        expect(m.afterThread).toBe("14px");
        expect(m.tail).toEqual([0, 0]);
        for (const ratio of m.contrast) expect([theme, ratio >= 4.5]).toEqual([theme, true]);
        expect(m.overflow).toBe(0);
      }
      // 실제 창 400(600 미만 규칙: 누르는 자리 44 · 사이 0)에서 실패한 내 글: 말풍선 옆 칸에 아이콘 둘이 서도 넘침 0.
      const narrow = await browser.newPage({ viewport: { width: 400, height: 600 } });
      const fail = '<span data-send-actions><button class="tap-target inline-flex size-6 shrink-0">↻</button><button class="tap-target inline-flex size-6 shrink-0">×</button></span>';
      await narrow.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0}</style></head><body>${line("f", "mine", LONG, "", false).replace("●●●", "").replace("<span data-send-pending></span>", fail)}${line("s", "mine", LONG, "", false)}</body></html>`);
      const n = await narrow.evaluate(() => ({ overflow: document.documentElement.scrollWidth - 400, anchors: ["f", "s"].map((id) => { const a = document.getElementById(`${id}-anchor`)!.getBoundingClientRect(), s = document.getElementById(`${id}-shape`)!.getBoundingClientRect(); return [a.top - s.top, a.left - s.left, a.right - s.right]; }), seat: Math.round(document.querySelector(".tap-target")!.getBoundingClientRect().width) }));
      expect(n.overflow).toBe(0);
      expect(n.seat).toBe(44);
      // 막대 닻의 좌표 = 말풍선 상자(위 모서리 · 양 끝): 막대 자리(`left` / `right: 100% − 28` · 위 모서리 걸침)가 말풍선 기준이다(#6966 검수 L-2).
      expect(n.anchors).toEqual([[0, 0, 0], [0, 0, 0]]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// #6999 실측과 같은 기본 자리에서 캡처용 자로 막대와 글자별 Range의 교차를 잰다.
describe.skipIf(ENGINES.length === 0)("말풍선 위 모서리의 막대 (#7054)", () => {
  it.each(ENGINES)("%s: 세 폭에서 받은 글과 내 글의 첫 줄을 가리지 않는다 (짧은 한 줄 포함)", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage();
      const css = await compileTokensCss(["min-w-0", "flex-1", "size-control", "flex", ...TOOLBAR_CLASS.split(" "), "hover-toolbar-straddle"]);
      const items = '<span class="flex size-control"></span>'.repeat(3);
      const texts = [LONG, "가".repeat(200), "W".repeat(200), "a".repeat(400), "배포 노트 초안 올려 뒀어요"];
      for (const width of [1200, 700, 400]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [index, text] of texts.entries()) {
          for (const side of ["other", "mine"]) {
            const seq = `${width}-${side}-${index}`;
            await page.setContent(`<!doctype html><html lang="ko"><head><style>${css}
              body{margin:0;padding-top:80px} *{animation:none!important;transition:none!important}</style></head><body>
              <div data-testid="timeline-message" data-seq="${seq}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="single">
                <div data-row-body class="min-w-0 flex-1"><div class="bubble-line">
                  ${side === "other" ? '<span class="bubble-avatar"></span>' : ""}
                  <div class="bubble-anchor" data-bubble-anchor>
                    <div class="bubble-shape">${text}</div>
                    <div data-testid="message-hover-toolbar" role="toolbar" class="${TOOLBAR_CLASS} hover-toolbar-straddle">${items}</div>
                  </div><time class="bubble-time" data-shown>10:41</time>
                </div></div>
              </div></body></html>`);
            const measured = await measureHoverToolbarOverlap(page);
            expect.soft(measured, seq).toMatchObject([{
              looked: [{ where: "self", kind: "row", seq }],
              chars: 0,
              area: 0,
            }]);
          }
        }
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 반응 알약(#6974 · 시안 R-1 · R-5 · R-7): 클래스는 `ReactionChips` · `MessageRow`가 찍는 그대로, px은 `bubbleReactionPlan`이 건네는 값을 스크립트처럼 넣는다.
const pill = (id: string, w: number) => `<button id="${id}" class="reaction-pill bg-surface-pressed text-ink-muted" data-pill-w="${w}"><span class="text-code">👍</span>${w > 25 ? '<span class="text-timestamp font-semibold">2</span>' : ""}</button>`;
const rxRow = (id: string, side: string, rows: string, tail: boolean) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="single" data-bubble-rx><div data-row-body class="min-w-0 flex-1"><div id="${id}-line" class="bubble-line">${side === "other" ? '<span class="bubble-avatar"></span>' : ""}<div class="bubble-anchor" data-bubble-anchor><div id="${id}-shape" class="bubble-shape">글</div><div id="${id}-rx" class="bubble-rx" data-rx-side="${side}">${rows}</div></div><time id="${id}-time" class="bubble-time" data-shown>10:41</time></div>${tail ? `<div id="${id}-tail" class="mt-1 bubble-tail">답글 1개</div>` : ""}</div></div>`;
const FOUR = rxRow("a", "other", `<div class="bubble-rx-row">${pill("a-p1", 25)}${pill("a-p2", 33)}</div>`, true)
  + rxRow("b", "mine", `<div class="bubble-rx-row">${pill("b-p1", 33)}</div><div class="bubble-rx-row">${pill("b-p2", 41)}</div>`, false)
  + '<div class="bubble-row" data-bubble-side="other" data-bubble-shape="single" data-bubble-after-reactions><div data-row-body class="min-w-0 flex-1"><div class="bubble-line"><div class="bubble-anchor"><div id="c-shape" class="bubble-shape">다음 글</div></div></div></div></div>';

describe.skipIf(ENGINES.length === 0)("반응 알약 계산값 (시안 R-1 · R-5 · R-7)", () => {
  it.each(ENGINES)("%s: 면 25 / 33 / 41 × 20 · 틈 2는 대화 바닥색 · 아래 모서리 6 겹침 · 첫 면 7 / 10 · 면 사이 6 · 줄 사이 8 · 답글 줄 6 · 다음 글 14 · 넘치면 시각 10 올림", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const css = await compileTokensCss(["min-w-0", "flex-1", "mt-1", "bg-surface-pressed", "text-ink-muted", "text-code", "text-timestamp", "font-semibold"]);
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px}</style></head><body>${FOUR}</body></html>`);
      const m = await page.evaluate(() => {
        const el = (id: string) => document.getElementById(id)!;
        const box = (id: string) => el(id).getBoundingClientRect();
        el("a-rx").style.setProperty("--rx-edge", "7px");
        el("a-line").style.setProperty("--rx-hang", "16px");
        el("b-rx").style.setProperty("--rx-edge", "10px");
        el("b-line").style.setProperty("--rx-hang", "44px");
        el("b-line").style.setProperty("--rx-lift", "10px");
        const probe = document.body.appendChild(document.createElement("div"));
        probe.style.setProperty("color", "var(--pane)");
        const a1 = box("a-p1"), a2 = box("a-p2"), as = box("a-shape"), b1 = box("b-p1"), b2 = box("b-p2"), bs = box("b-shape");
        return {
          faces: [a1.width, a1.height, a2.width, b2.width], ring: getComputedStyle(el("a-p1")).boxShadow.includes(`${getComputedStyle(probe).color} 0px 0px 0px 2px`),
          other: [a1.left - as.left, a1.top - as.bottom, a2.left - a1.right], mine: [bs.right - b1.right, bs.right - b2.right, b2.top - b1.bottom],
          tail: box("a-tail").top - a1.bottom, next: box("c-shape").top - b2.bottom, lift: bs.bottom - box("b-time").bottom, unlifted: as.bottom - box("a-time").bottom,
        };
      });
      expect(m.faces).toEqual([25, 20, 33, 41]);
      expect(m.ring).toBe(true);
      // 어둡게에서도 틈은 대화 바닥색이다(밝게에서는 바닥 · 면 토큰 몇이 같은 값이라 어둡게로 가른다).
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      expect(await page.evaluate(() => getComputedStyle(document.getElementById("a-p1")!).boxShadow.includes(`${getComputedStyle(document.body.lastElementChild!).color} 0px 0px 0px 2px`))).toBe(true);
      expect(m.other).toEqual([7, -6, 6]);
      expect(m.mine).toEqual([10, 10, 8]);
      expect(m.tail).toBe(8);
      expect(m.next).toBe(16);
      expect([m.lift, m.unlifted]).toEqual([10, 0]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 첨부 덩어리(A-1 ~ A-3, #6992): 클래스 · 변수는 `AttachmentList`가 찍는 그대로다(변수 값은 코어 `attachmentLayout`의 px).
const ATT = `<div class="bubble-row" data-bubble-side="mine" data-bubble-shape="single"><div data-row-body class="min-w-0 flex-1"><div class="bubble-line">
  <div class="bubble-anchor"><div class="bubble-shape" data-bubble-bare=""><ul id="a-list" class="bubble-att-list" data-after-text="">
  <li><img id="a-pic" class="bubble-att-picture" width="200" height="40" style="--att-tl:10px;--att-tr:4px;--att-br:10px;--att-bl:10px"></li>
  <li><div id="a-file" class="bubble-att-file border border-transparent text-ink" style="--att-tl:18px;--att-tr:4px;--att-br:18px;--att-bl:18px">견적.pdf <span id="a-meta" class="text-ink-muted">PDF · 9KB</span></div></li>
  <li><div id="a-grid" class="grid w-fit bubble-att-grid grid-cols-2"><figure class="bubble-att-wide col-start-1"><img class="block size-full" width="4000" height="10"></figure>
  <figure class="size-inline-image-tile col-start-1"></figure><figure class="size-inline-image-tile col-start-2"></figure></div></li></ul></div></div></div></div></div>`;

describe.skipIf(ENGINES.length === 0)("첨부 덩어리 계산값 (A-1 ~ A-3)", () => {
  it.each(ENGINES)("%s: 틈 · 위 2, 그림 반경은 변수 + 변의 25% 막이, 내 파일 칸은 중립 채움 위 글자 · 흐린 글자 대비 4.5 · 넓은 첫 장 354", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const css = await compileTokensCss(["min-w-0", "flex-1", "border", "border-transparent", "text-ink", "text-ink-muted", "grid", "w-fit", "grid-cols-2", "col-start-1", "col-start-2", "block", "size-full", "size-inline-image-tile"]);
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px}</style></head><body>${ATT}</body></html>`);
      for (const theme of ["light", "dark"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        const m = await page.evaluate(() => {
          const s = (id: string) => getComputedStyle(document.getElementById(id)!);
          const ctx = document.createElement("canvas").getContext("2d")!;
          const lum = (color: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
          const ground = lum(s("a-file").backgroundColor);
          const contrast = (id: string) => { const a = lum(s(id).color); return (Math.max(a, ground) + 0.05) / (Math.min(a, ground) + 0.05); };
          return { gap: [s("a-list").rowGap, s("a-list").marginTop], pic: [s("a-pic").borderTopLeftRadius, s("a-pic").borderTopRightRadius],
            file: [s("a-file").borderTopRightRadius, s("a-file").borderBottomLeftRadius, s("a-file").borderTopColor.endsWith(", 0)")], contrast: [contrast("a-file"), contrast("a-meta")], grid: document.getElementById("a-grid")!.getBoundingClientRect().width };
        });
        expect(m.gap).toEqual(["2px", "2px"]);
        // 퍼센트는 계산값에 남는다(엔진이 그릴 때 렌더된 변으로 푼다): 변수가 닿았는지와 25% 막이가 함께 있는지만 잰다.
        expect(m.pic).toEqual(["min(10px, 25%)", "min(4px, 25%)"]);
        // 테두리 없음: 두께는 남기고(실패 때 위험 색 테두리가 서도 칸이 움직이지 않게) 색은 투명이다.
        expect(m.file).toEqual(["4px", "18px", true]);
        for (const value of m.contrast) expect(value).toBeGreaterThanOrEqual(4.5);
        // 넓은 첫 장은 176 × 2 + 2: 그림의 자연 폭(4000)이 격자를 늘리지 않는다.
        expect(m.grid).toBe(354);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// 보내는 중 줄의 보내기 표시(#7051, 보내기 시안 3판 「말풍선 옆 16 · 마지막 글줄 가운데」 — 폰과 같은 자리). 클래스는 `PendingRow` ·
// `PendingMark` · `SendFailureActions` · `MessageBody`가 찍는 그대로이고, 글리프(svg)와 말풍선 · 시각 상자를 좌표로 잰다.
const glyph = (id: string) => `<svg id="${id}" class="size-4" viewBox="0 0 16 16" aria-hidden="true"></svg>`;
const sendMarkHtml = (id: string) => `<span data-send-pending><span class="flex rounded-full">${glyph(`${id}-g1`)}</span><span id="${id}-dots" data-send-dots><i></i><i></i><i></i></span></span>`;
const sendFailHtml = (id: string) => ["g1", "g2"].map((g, i) => `<button id="${id}-b${i + 1}" type="button" class="tap-target inline-flex size-6 shrink-0 items-center justify-center rounded-full">${glyph(`${id}-${g}`)}</button>`).join("");
const sendRow = (id: string, text: string, mark: "none" | "clock" | "fail", opts: { shown?: boolean; shape?: string; stacked?: boolean } = {}) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="mine" data-bubble-shape="${opts.shape ?? "single"}" data-send-row${mark === "fail" ? ' data-send-fail-place="below"' : ""}${opts.stacked ? " data-send-stacked" : ""}><div data-row-body class="min-w-0 flex-1"><div class="bubble-line">` +
  `<div class="bubble-anchor" data-bubble-anchor><div id="${id}-shape" class="bubble-shape"><div data-send-body><p id="${id}-text" class="whitespace-pre-wrap break-words text-body leading-relaxed">${text}</p></div></div></div>` +
  (mark === "none" ? "" : `<span class="bubble-send-slot">${mark === "clock" ? sendMarkHtml(id) : `<span data-send-actions>${sendFailHtml(id)}</span>`}</span>`) +
  `<time id="${id}-time" class="bubble-time text-meta font-medium"${opts.shown === false ? "" : " data-shown"}>10:41</time></div></div></div>`;
const SEND_ROWS = ["short", "long"].flatMap((kind) => {
  const text = kind === "short" ? "올렸어요" : LONG;
  return [...(["none", "clock", "fail"] as const).map((mark) => sendRow(`${kind}-${mark}`, text, mark)), sendRow(`${kind}-quiet`, text, "clock", { shown: false })];
}).join("");
// 잇단 실패 셋(한 줄): 둘째 줄부터 `data-send-stacked`(Timeline `stackedFailedIds`), 묶음 안이라 위 여백 2.
const STACK_ROWS = [1, 2, 3].map((n) => sendRow(`stk${n}`, "올렸어요", "fail", { shape: n === 1 ? "first" : n === 2 ? "middle" : "last", stacked: n > 1 })).join("");

describe.skipIf(ENGINES.length === 0)("보내는 중 줄의 보내기 표시 자리 (#7051 · 보내기 3판)", () => {
  it.each(ENGINES)("%s: 말풍선 ↔ 첫 아이콘 16 · 아이콘 사이 28 · 마지막 글줄 가운데 · 시각은 말풍선 옆 4 그대로(밀림 0) · 시계는 시각 바깥 6 · 실패 중 시각 숨김 · 줄 높이 · 말풍선 폭 그대로 · 면 24 / 44 · 잇단 실패 면 겹침 0 · 넘침 0", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const css = await compileTokensCss(["min-w-0", "flex-1", "size-4", "flex", "rounded-full", "tap-target", "inline-flex", "size-6", "shrink-0", "items-center", "justify-center", "whitespace-pre-wrap", "break-words", "text-body", "leading-relaxed", "text-meta", "font-medium"]);
      for (const viewport of [{ width: 1200, hit: 24, hitGap: 12 }, { width: 400, hit: 44, hitGap: 2 }]) {
        const page = await browser.newPage({ viewport: { width: viewport.width, height: 1400 } });
        await page.setContent(`<!doctype html><html lang="ko"><head><style>${css} body{margin:0} *{animation:none!important}</style></head><body>${SEND_ROWS}${STACK_ROWS}</body></html>`);
        const m = await page.evaluate(() => {
          const el = (id: string) => document.getElementById(id)!;
          const box = (id: string) => el(id).getBoundingClientRect();
          const textBox = (id: string) => {
            const range = document.createRange();
            range.selectNodeContents(el(id).firstChild!);
            const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
            return rects[rects.length - 1]!;
          };
          const mid = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
          // Range의 글자 상자는 글꼴에 따라 줄 가운데와 어긋난다. 이 본문은 안 여백 없이 같은 높이의 글줄만 담는다.
          const lastLineCenter = (id: string) => {
            const paragraph = el(id);
            return paragraph.getBoundingClientRect().bottom - parseFloat(getComputedStyle(paragraph).lineHeight) / 2;
          };
          const shown = (id: string) => getComputedStyle(el(id)).visibility === "visible" && el(id).hasAttribute("data-shown");
          const rows = ["short", "long"].map((kind) => {
            const fail = box(`${kind}-fail-shape`), quiet = box(`${kind}-quiet-shape`);
            const clock = box(`${kind}-clock-g1`), still = box(`${kind}-quiet-g1`), time = textBox(`${kind}-clock-time`);
            const g1 = box(`${kind}-fail-g1`), g2 = box(`${kind}-fail-g2`), b1 = box(`${kind}-fail-b1`), b2 = box(`${kind}-fail-b2`);
            return {
              // 시각: 말풍선 ↔ 시각 4, 표시가 서도 x 그대로, 실패 중에는 보이지 않는다.
              time: ["none", "clock", "fail"].map((mark) => box(`${kind}-${mark}-shape`).left - box(`${kind}-${mark}-time`).right),
              timeShown: ["none", "clock", "fail"].map((mark) => shown(`${kind}-${mark}-time`)),
              // 시각이 보이는 줄의 시계: 시각 글자 바깥 6 · 시각 줄 가운데 · 점은 시계 바깥 4.
              clock: [time.left - clock.right, clock.left - box(`${kind}-clock-dots`).right, clock.width, mid(clock) - mid(time)],
              // 시각이 없는 줄의 시계: 말풍선에서 16(다시 보내기 자리) · 마지막 글줄 가운데.
              quiet: [quiet.left - still.right, mid(still) - lastLineCenter(`${kind}-quiet-text`)],
              fail: [fail.left - g1.right, g1.left - g2.right, g1.width, mid(g1) - lastLineCenter(`${kind}-fail-text`), mid(g2) - mid(g1)],
              hit: [Math.round(b1.width), Math.round(b1.height), fail.left - b1.right, b1.left - b2.right, mid(b1) - mid(g1), (b1.left + b1.right) / 2 - (g1.left + g1.right) / 2],
              heights: ["none", "clock", "fail", "quiet"].map((mark) => box(`${kind}-${mark}`).height),
              widths: ["none", "clock", "fail", "quiet"].map((mark) => box(`${kind}-${mark}-shape`).width),
              // 누르는 면 가운데를 누르면 그 단추다(덮이지 않음 · 창 안).
              pointHits: [b1, b2].map((rect, n) => document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)?.closest("button")?.id === `${kind}-fail-b${n + 1}`),
            };
          });
          // 잇단 실패: 아래 줄 면 위 끝 − 위 줄 면 아래 끝(겹침이면 음수), 말풍선 높이, 둘째 줄의 위 여백.
          const stack = {
            gaps: [1, 2].map((n) => box(`stk${n + 1}-b1`).top - box(`stk${n}-b1`).bottom),
            shapes: [1, 2, 3].map((n) => box(`stk${n}-shape`).height),
            pad: parseFloat(getComputedStyle(el("stk2")).paddingTop),
          };
          return { rows, stack, overflow: document.documentElement.scrollWidth - innerWidth };
        });
        for (const [i, row] of m.rows.entries()) {
          const at = `${viewport.width} ${i === 0 ? "한 줄" : "여러 줄"}`;
          expect([at, ...row.time]).toEqual([at, 4, 4, 4]);
          expect([at, ...row.timeShown]).toEqual([at, true, true, false]);
          expect([at, Math.abs(row.clock[0] - 6) <= 0.5, row.clock[1], row.clock[2], Math.abs(row.clock[3]) <= 0.5]).toEqual([at, true, 4, 16, true]);
          expect([at, row.quiet[0], Math.abs(row.quiet[1]) <= 0.5]).toEqual([at, 16, true]);
          expect([at, row.fail[0], row.fail[1], row.fail[2], row.fail[4]]).toEqual([at, 16, 28, 16, 0]);
          expect([at, Math.abs(row.fail[3]) <= 0.5]).toEqual([at, true]);
          expect([at, ...row.hit]).toEqual([at, viewport.hit, viewport.hit, viewport.hitGap, viewport.hit === 24 ? 20 : 0, 0, 0]);
          // 표시가 서고 실패로 바뀌어도 줄 높이 · 말풍선 폭이 그대로다(칸 폭 0 · 표시는 절대 배치).
          expect([at, ...row.heights.map((h) => h - row.heights[0])]).toEqual([at, 0, 0, 0, 0]);
          expect([at, ...row.widths.map((w) => w - row.widths[0])]).toEqual([at, 0, 0, 0, 0]);
          expect([at, ...row.pointHits]).toEqual([at, true, true]);
        }
        // 잇단 실패: 면끼리 겹침 0(맞닿음까지), 말풍선은 그대로. 넓은 창은 면 24라 위 여백을 더하지 않는다.
        // 600 미만은 맞닿음(더한 여백이 겹침을 없앨 만큼만이라 틈 1 미만).
        for (const gap of m.stack.gaps) expect([viewport.width, gap >= -0.01, viewport.width === 1200 || gap < 1]).toEqual([viewport.width, true, true]);
        expect(new Set(m.stack.shapes).size).toBe(1);
        if (viewport.width === 1200) expect(m.stack.pad).toBe(2);
        expect([viewport.width, m.overflow]).toEqual([viewport.width, 0]);
        // 키보드: Tab 두 번이 다시 보내기 → 지우기(첫 실패 줄). WebKit은 기본 설정에서 Tab이 단추를 건너뛰어 Chromium에서만 잰다.
        if (engine === "chromium") {
          await page.keyboard.press("Tab");
          const first = await page.evaluate(() => document.activeElement?.id);
          await page.keyboard.press("Tab");
          const second = await page.evaluate(() => document.activeElement?.id);
          expect([first, second]).toEqual(["short-fail-b1", "short-fail-b2"]);
        }
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe.skipIf(ENGINES.length === 0)("말풍선 CSS 분리 뒤 좁은 창과 큰 글자", () => {
  it.each(ENGINES)("%s: 밝고 어두운 모드에서 반응·첨부 크기와 동작 줄이기를 유지한다", async (engine) => {
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 900 }, reducedMotion: "reduce" });
      const css = await compileTokensCss(["min-w-0", "flex-1", "text-body", "bg-surface-pressed", "text-ink-muted"]);
      for (const theme of ["light", "dark"]) {
        await page.setContent(`<!doctype html><html lang="ko" data-theme="${theme}" data-font-size="larger">
          <head><style>${css}</style></head><body class="text-body">${FOUR}${ATT}</body></html>`);
        const values = await page.evaluate(() => {
          const style = (id: string) => getComputedStyle(document.getElementById(id)!);
          return {
            body: style("b-shape").fontSize,
            motion: style("b-shape").transitionDuration,
            pill: [style("a-p1").width, style("a-p1").height],
            file: [style("a-file").borderTopRightRadius, style("a-file").borderBottomLeftRadius],
            sameFill: style("a-file").backgroundColor === style("a-shape").backgroundColor,
            gap: style("a-list").rowGap,
          };
        });
        expect(values, theme).toEqual({
          body: "16px", motion: "0s", pill: ["25px", "20px"],
          file: ["4px", "18px"], sameFill: true, gap: "2px",
        });
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
