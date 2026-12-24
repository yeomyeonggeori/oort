// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { cn } from "@/design/lib/cn";
import { buttonVariants } from "@/design/ui/button";

// 외부 연결 목록의 단추 셋이 한 줄에 서는가 (#8126). 작은 단추가 커지면서(ADR-0189 증보 9) 고정 열 216 에 한국어 세 단추(237)가
// 들지 않아 줄이 두 겹이 됐다. 맥 앱의 처음 창(1100)과 그보다 넓은 창에서 한 줄인지, 1024 창에서는 이름 몫을 지키려고 열이 216 인지 잰다.
// 열의 폭은 어디서나 재고, 줄 수는 글자 폭에 달렸으므로 맥 글꼴이 있는 맥에서만 단정한다(CI 리눅스의 대체 글꼴은 더 넓다).

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, "AgentCredentialsSection.tsx"), "utf8");
const KO = JSON.parse(
  readFileSync(join(HERE, "../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/settings.json"), "utf8")
) as Record<string, string>;
const LABELS = ["disconnect", "doorbellSettings", "regenerate"].map((key) => KO[`settings.agentCreds.${key}`]);
// 화면이 쓰는 클래스 그대로다. 소스에서 사라지면 첫 단정이 붉다.
const ROW = "credentials-row-grid";
const BAND = "flex min-w-0 flex-wrap content-center items-center gap-1 border-s border-line bg-surface px-2 py-1";

describe("외부 연결 목록의 단추 열", () => {
  it("화면이 이 시험과 같은 클래스를 쓴다", () => {
    expect(SOURCE).toContain(ROW);
    expect(SOURCE).toContain(BAND);
    expect(LABELS.every((label) => typeof label === "string" && label.length > 0)).toBe(true);
  });

  it.skipIf(ENGINES.length === 0)("열이 1024 에서 216, 1100 이상에서 240 이고, 맥에서는 세 단추가 한 줄이다", async () => {
    const cls = cn(buttonVariants({ variant: "secondary", size: "sm" }));
    const css = await compileTokensCss([ROW, "text-ink", ...BAND.split(" "), ...cls.split(/\s+/)]);
    const row = `<div class="${ROW}"><div>이름</div><div>시각</div><div id="band" class="${BAND}">${LABELS.map((l) => `<button class="${cls}">${l}</button>`).join("")}</div></div>`;
    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><html lang="ko"><head><style>${css}</style></head><body class="text-ink"><div style="width:700px">${row}</div></body></html>`);
        const seen: Record<number, { width: number; lines: number }> = {};
        for (const width of [1024, 1100, 1440]) {
          await page.setViewportSize({ width, height: 800 });
          seen[width] = await page.evaluate(() => {
            const band = document.querySelector("#band")!;
            const tops = [...band.querySelectorAll("button")].map((b) => Math.round(b.getBoundingClientRect().top));
            return { width: Math.round(band.getBoundingClientRect().width), lines: new Set(tops).size };
          });
        }
        expect(seen, engine).toMatchObject({ 1024: { width: 216 }, 1100: { width: 240 }, 1440: { width: 240 } });
        if (process.platform === "darwin") expect([seen[1100]?.lines, seen[1440]?.lines], engine).toEqual([1, 1]);
      } finally {
        await browser.close();
      }
    }
  }, 60_000);
});
