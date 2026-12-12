import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// 웹 말풍선 ①(ADR-0189 증보 8 D-2 · C-1b · C-2)의 값을 **엔진이 계산한 값**으로 잰다. 클래스 · 속성은 행이 찍는 그대로다.
const LONG = "배포 노트 초안 올려 뒀어요 ".repeat(12);
const row = (id: string, side: string, shape: string, join: string, text: string, avatar: boolean) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="${shape}"><div data-row-body class="min-w-0 flex-1">
  <div class="bubble-line">${avatar ? `<span class="bubble-avatar"><span id="${id}-face" class="size-bubble-avatar"></span></span>` : ""}<div id="${id}-shape" class="bubble-shape" data-bubble-join="${join}">${text}</div>
  <time id="${id}-time" class="bubble-time text-meta font-medium">10:41</time></div><div id="${id}-rest">답글</div></div></div>`;

async function html(): Promise<string> {
  const css = await compileTokensCss(["min-w-0", "flex-1", "size-bubble-avatar"]);
  return `<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px} #narrow{width:400px}</style></head><body>
${row("o", "other", "first", "bl", LONG, true)}${row("m", "mine", "middle", "tr br", "ㅋ", false)}<div id="narrow">${row("n", "other", "single", "", LONG, true)}</div></body></html>`;
}

// 웹 말풍선 ②(시안 D-3b · #6937 검수 M2 · M5): 클래스는 `MessageRow` · `Timeline` · `MessageBody` · `MessageEditor`가 찍는 그대로다.
const TWO = `<div id="lane" class="bubble-lane"><div>오늘</div></div>
<div id="f" class="bubble-row" data-bubble-side="other" data-bubble-shape="first" data-bubble-flush=""><div data-row-body class="min-w-0 flex-1">
  <div id="f-name" class="bubble-name font-semibold">상대</div><div class="bubble-line"><span class="bubble-avatar"></span><div id="f-shape" class="bubble-shape">글</div>
  <time id="f-time" class="bubble-time text-meta font-medium">16:12</time></div><div id="f-tail" class="mt-1 bubble-tail">답글 4개</div></div></div>
<div id="c" class="bubble-row" data-bubble-side="mine" data-bubble-shape="single"><div data-row-body class="min-w-0 flex-1">
  <div class="bubble-line"><div id="c-shape" class="bubble-shape"><a id="c-link" class="text-signal-text underline">링크</a>
  <span id="c-mention" class="rounded-sm px-1 font-semibold bg-signal-soft text-signal-text">@상대</span><span id="c-self" class="rounded-sm px-1 font-semibold bg-signal text-on-signal">@나</span></div>
  <time class="bubble-time">16:13</time></div><textarea id="c-editor" class="w-full bg-surface-raised text-body text-ink">고치는 중</textarea><div id="c-tail" class="mt-1 bubble-tail">답글 1개</div></div></div>
<div id="w" class="bubble-row" data-bubble-side="mine" data-bubble-shape="single" data-bubble-content="fullCard"><div data-row-body class="min-w-0 flex-1"><div id="w-card">승인</div></div></div>`;

describe.skipIf(ENGINES.length === 0)("웹 말풍선 ② 계산값 (시안 D-3b)", () => {
  it.each(ENGINES)("%s: 구분 줄 칸 720 · 위 0 · 이름 13 / 18 · 시각 12 · 답글 줄 글 시작 선 · 넓은 카드 · 내 말풍선 대비 4.5 · 편집 칸", async (engine) => {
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
          card: [box("w-card").left - box("w").left, box("w").right - box("w-card").right],
          contrast: ["c-link", "c-mention", "c-self", "c-editor"].map(contrast),
        };
      });
      for (const theme of ["light", "dark"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        const m = await measure();
        expect(m.lane).toEqual([720, 240]);
        expect(m.flushTop).toBe("0px");
        expect(m.name).toEqual(["13px", "18px"]);
        expect(m.time).toBe("12px");
        expect(m.tail).toEqual([64, 4, 28]);
        expect(m.card).toEqual([52, 16]);
        for (const ratio of m.contrast) expect([theme, ratio >= 4.5]).toEqual([theme, true]);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe.skipIf(ENGINES.length === 0)("웹 말풍선 ① 계산값 (시안 D-2 · C-1b · C-2)", () => {
  it.each(ENGINES)("%s: 칸 720 가운데 · 사진 28 아래 끝 · 왼쪽 52 · 오른쪽 16 · 간격 16 / 2 · 반경 18 / 4 · 폭 45 ~ min(75%%, 420) · 안 여백 12 × 8", async (engine) => {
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
      expect([m.rowWidth, m.rowLeft]).toEqual([720, 240]);
      expect([m.left, m.restLeft, m.right]).toEqual([52, 52, 16]);
      expect(m.widthWide).toBe(420);
      expect(m.face).toEqual([28, 28, 0]);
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
