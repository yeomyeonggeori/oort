import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// 웹 말풍선 ①(ADR-0189 증보 8 D-2 · C-1b · C-2)의 값을 **엔진이 계산한 값**으로 잰다. 클래스 · 속성은 행이 찍는 그대로다.
const LONG = "배포 노트 초안 올려 뒀어요 ".repeat(12);
const row = (id: string, side: string, shape: string, join: string, text: string, avatar: boolean) =>
  `<div id="${id}" class="bubble-row" data-bubble-side="${side}" data-bubble-shape="${shape}"><div data-row-body class="min-w-0 flex-1">
  <div class="bubble-line">${avatar ? `<span class="bubble-avatar"><span id="${id}-face" class="size-bubble-avatar"></span></span>` : ""}<div id="${id}-shape" class="bubble-shape" data-bubble-join="${join}">${text}</div>
  <time id="${id}-time" class="bubble-time">10:41</time></div><div id="${id}-rest">답글</div></div></div>`;

async function html(): Promise<string> {
  const css = await compileTokensCss(["min-w-0", "flex-1", "size-bubble-avatar"]);
  return `<!doctype html><html lang="ko"><head><style>${css} body{margin:0;width:1200px} #narrow{width:400px}</style></head><body>
${row("o", "other", "first", "bl", LONG, true)}${row("m", "mine", "middle", "tr br", "ㅋ", false)}<div id="narrow">${row("n", "other", "single", "", LONG, true)}</div></body></html>`;
}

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
