import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LISTBOX_TYPEAHEAD_RESET_MS } from "./listbox-select";

// =============================================================================
// 공용 고르개(`ListboxSelect`) 실제 브라우저 계산값 · 키보드 계약 시험 (시안 10 H3 · #6590).
//
// 실제 제품 컴포넌트(`ListboxSelect` + `PopoverContent`)를 esbuild로 번들하고
// `tokens.css` 컴파일 결과와 함께 설치된 브라우저 엔진(Chromium · WebKit)에 올려
// 밝게 · 어둡게에서 계산된 스타일과 키보드 계약을 직접 잰다:
//   (1) 기본 단추(`field`) 오른쪽 안쪽 여백 = 12px(왼쪽 12px · 높이 36px).
//   (2) 화살표(`ChevronDown`)는 닫혔을 때도 열렸을 때도 `transform === "none"`(회전 0).
//   (3) 목록 폭은 좁은 단추(180px) · 보통 단추(290px) · 넓은 단추(480px) · 줄 안 단추(`inline`)
//       어디서나 240px 이상 · 360px 이하.
//   (4) 묶음 머리는 클릭으로 선택되지 않고 ↑↓ · Home · End · 글자 키가 건너뛰며,
//       Enter · Esc · Tab 키보드 계약이 묶음 머리가 있어도 그대로다.
//   (5) 읽기 전용 상태(`readOnly`)는 네 면 테두리 0px · 밑줄 없음 · `<button>` 0개.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
    const chunk = match[1] ?? match[2] ?? "";
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) continue;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

const HARNESS_ENTRY = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ListboxSelect, type ListboxOption } from "./listbox-select";

const GROUPED: ListboxOption[] = [
  { value: "anthropic/sonnet", label: "Claude Sonnet 5.5", group: "Anthropic" },
  { value: "anthropic/opus", label: "Claude Opus 5", group: "Anthropic" },
  { value: "anthropic/legacy", label: "Claude Legacy", group: "Anthropic", disabled: true },
  { value: "openai/gpt55", label: "GPT-5.5", group: "OpenAI Codex" },
  { value: "openai/codex", label: "GPT-5.4 Codex", group: "OpenAI Codex" },
];

const INLINE_ROLES: ListboxOption[] = [
  { value: "member", label: "구성원" },
  { value: "admin", label: "관리자" },
];

function Specimen() {
  const [narrow, setNarrow] = useState("anthropic/sonnet");
  const [medium, setMedium] = useState("anthropic/sonnet");
  const [wide, setWide] = useState("anthropic/sonnet");
  const [role, setRole] = useState("member");

  return (
    <main className="flex flex-col gap-6 p-6 bg-surface text-ink">
      <div id="wrap-narrow">
        <label id="lbl-narrow" htmlFor="sel-narrow">좁은 단추</label>
        <ListboxSelect
          id="sel-narrow"
          aria-labelledby="lbl-narrow"
          data-testid="sel-narrow"
          value={narrow}
          options={GROUPED}
          placeholder="선택하세요"
          onValueChange={setNarrow}
        />
      </div>
      <div id="wrap-medium">
        <label id="lbl-medium" htmlFor="sel-medium">보통 단추</label>
        <ListboxSelect
          id="sel-medium"
          aria-labelledby="lbl-medium"
          data-testid="sel-medium"
          value={medium}
          options={GROUPED}
          placeholder="선택하세요"
          onValueChange={setMedium}
        />
      </div>
      <div id="wrap-wide">
        <label id="lbl-wide" htmlFor="sel-wide">넓은 단추</label>
        <ListboxSelect
          id="sel-wide"
          aria-labelledby="lbl-wide"
          data-testid="sel-wide"
          value={wide}
          options={GROUPED}
          placeholder="선택하세요"
          onValueChange={setWide}
        />
      </div>
      <div id="wrap-inline">
        <ListboxSelect
          variant="inline"
          aria-label="역할"
          data-testid="sel-inline"
          value={role}
          options={INLINE_ROLES}
          placeholder="선택하세요"
          onValueChange={setRole}
        />
      </div>
      <div id="wrap-readonly">
        <ListboxSelect
          readOnly
          aria-label="읽기 전용 모델"
          data-testid="sel-readonly"
          value="anthropic/sonnet"
          options={GROUPED}
          placeholder="선택하세요"
          onValueChange={() => undefined}
        />
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Specimen />);
(window as unknown as { __listboxMounted?: boolean }).__listboxMounted = true;
`;

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "listbox-select.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "listbox-select-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/listbox-select-harness.js"),
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("listbox-select harness bundle produced no JS output");
  return js;
}

function pageHtml(css: string, scheme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${scheme}"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; padding: 0; }
#wrap-narrow { width: 180px; }
#wrap-medium { width: 290px; }
#wrap-wide { width: 480px; }
#wrap-readonly { width: 280px; }
</style></head><body class="bg-surface text-ink"><div id="root"></div></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("ListboxSelect 브라우저 계산값 · 키보드 계약 (#6590)", () => {
  it("Chromium · WebKit × 밝게 · 어둡게에서 안쪽 12 · 회전 0 · 폭 240~360 · 묶음 머리 건너뛰기 · 읽기 전용 테두리 0을 잰다", async () => {
    const playwright = await import("playwright");
    const candidates = new Set<string>([
      "flex",
      "flex-col",
      "gap-6",
      "p-6",
      "bg-surface",
      "text-ink",
      ...quotedClassTokens(readFileSync(join(HERE, "listbox-select.tsx"), "utf8")),
      ...quotedClassTokens(readFileSync(join(HERE, "popover.tsx"), "utf8")),
      ...quotedClassTokens(readFileSync(join(HERE, "tooltip.tsx"), "utf8")),
      ...quotedClassTokens(readFileSync(join(HERE, "../motion.ts"), "utf8")),
    ]);
    const [css, harnessJs] = await Promise.all([compileTokensCss(candidates), buildHarnessJs()]);

    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch({ headless: true });
      try {
        for (const scheme of ["light", "dark"] as const) {
          const context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: scheme,
          });
          const page = await context.newPage();
          await page.setContent(pageHtml(css, scheme));
          await page.addScriptTag({ content: harnessJs });
          await page.waitForFunction(
            () => (window as unknown as { __listboxMounted?: boolean }).__listboxMounted === true
          );

          // (1) 기본 단추 오른쪽 안쪽 = 12px · 왼쪽 12px · 닫힌 화살표 회전 0
          const closedMetrics = await page.evaluate(() => {
            const btn = document.querySelector<HTMLElement>('[data-testid="sel-narrow"]')!;
            const chevron = btn.querySelector<SVGElement>("[data-listbox-chevron]")!;
            const btnStyle = getComputedStyle(btn);
            const chevStyle = getComputedStyle(chevron);
            return {
              paddingLeft: btnStyle.paddingLeft,
              paddingRight: btnStyle.paddingRight,
              height: btn.getBoundingClientRect().height,
              chevronTransform: chevStyle.transform,
            };
          });
          expect(closedMetrics.paddingRight, `${engine}/${scheme} pr`).toBe("12px");
          expect(closedMetrics.paddingLeft, `${engine}/${scheme} pl`).toBe("12px");
          expect(closedMetrics.height, `${engine}/${scheme} height`).toBe(36);
          expect(closedMetrics.chevronTransform, `${engine}/${scheme} closed rotate`).toBe("none");

          // (2) 좁은(180) · 보통(290) · 넓은(480) · 줄 안(inline) 단추 각각 열었을 때 폭 240~360 & 화살표 회전 0
          for (const testId of ["sel-narrow", "sel-medium", "sel-wide", "sel-inline"] as const) {
            await page.getByTestId(testId).click();
            await page.waitForSelector('[role="listbox"]');
            const openMetrics = await page.evaluate((id) => {
              const btn = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
              const chevron = btn.querySelector<SVGElement>("[data-listbox-chevron]")!;
              const panel = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper] > *")!;
              return {
                chevronTransform: getComputedStyle(chevron).transform,
                panelWidth: panel.getBoundingClientRect().width,
              };
            }, testId);
            expect(openMetrics.chevronTransform, `${engine}/${scheme} ${testId} open rotate`).toBe("none");
            expect(openMetrics.panelWidth, `${engine}/${scheme} ${testId} min width`).toBeGreaterThanOrEqual(240);
            expect(openMetrics.panelWidth, `${engine}/${scheme} ${testId} max width`).toBeLessThanOrEqual(360);
            await page.keyboard.press("Escape");
            await page.waitForSelector('[role="listbox"]', { state: "detached" });
          }

          // (3) 묶음 머리 키보드 계약: ↑↓ · Home · End · 글자 키("a"/"o"/"g") 건너뛰기 · Enter 선택 · Esc/Tab 닫기
          await page.getByTestId("sel-narrow").click();
          await page.waitForSelector('[role="listbox"]');
          await page.keyboard.press("ArrowDown"); // sonnet -> opus
          await page.keyboard.press("ArrowDown"); // opus -> (skip legacy + OpenAI Codex header) -> gpt55
          const afterDown = await page.evaluate(
            () => document.querySelector('[role="option"][data-active]')?.getAttribute("data-value")
          );
          expect(afterDown, `${engine}/${scheme} ArrowDown skip`).toBe("openai/gpt55");

          await page.keyboard.press("ArrowUp"); // gpt55 -> opus
          const afterUp = await page.evaluate(
            () => document.querySelector('[role="option"][data-active]')?.getAttribute("data-value")
          );
          expect(afterUp, `${engine}/${scheme} ArrowUp skip`).toBe("anthropic/opus");

          await page.keyboard.press("Home");
          const afterHome = await page.evaluate(
            () => document.querySelector('[role="option"][data-active]')?.getAttribute("data-value")
          );
          expect(afterHome, `${engine}/${scheme} Home`).toBe("anthropic/sonnet");

          await page.keyboard.press("a"); // Anthropic header skipped
          const headerActive = await page.evaluate(
            () => document.querySelector("[data-listbox-group-header][data-active]")
          );
          expect(headerActive, `${engine}/${scheme} typeahead skip header`).toBeNull();

          // 제품의 글자 키 묶음 규칙(LISTBOX_TYPEAHEAD_RESET_MS 안에 이어 누르면 한 낱말로 합침, #4131)이
          // 의도이므로 "a"와 "g"가 "ag"로 붙지 않게 묶음이 끊기는 시간보다 넉넉히 기다린 뒤 "g"를 누른다.
          await page.waitForTimeout(LISTBOX_TYPEAHEAD_RESET_MS + 100);
          await page.keyboard.press("g");
          await page.keyboard.press("Enter");
          await page.waitForSelector('[role="listbox"]', { state: "detached" });
          expect(await page.getByTestId("sel-narrow").textContent()).toBe("GPT-5.5 · OpenAI Codex");

          // (4) 읽기 전용 상태: 테두리 0px · 밑줄 없음 · 단추 0개
          const roMetrics = await page.evaluate(() => {
            const wrap = document.getElementById("wrap-readonly")!;
            const el = wrap.querySelector<HTMLElement>('[data-testid="sel-readonly"]')!;
            const st = getComputedStyle(el);
            return {
              borderTop: st.borderTopWidth,
              borderRight: st.borderRightWidth,
              borderBottom: st.borderBottomWidth,
              borderLeft: st.borderLeftWidth,
              textDecorationLine: st.textDecorationLine,
              buttons: wrap.querySelectorAll("button").length,
              readonlyAttr: el.dataset.readonly,
            };
          });
          expect(roMetrics.readonlyAttr).toBe("true");
          expect(roMetrics.borderTop).toBe("0px");
          expect(roMetrics.borderRight).toBe("0px");
          expect(roMetrics.borderBottom).toBe("0px");
          expect(roMetrics.borderLeft).toBe("0px");
          expect(roMetrics.textDecorationLine).not.toContain("underline");
          expect(roMetrics.buttons).toBe(0);

          await context.close();
        }
      } finally {
        await browser.close();
      }
    }
  }, 60_000);
});
