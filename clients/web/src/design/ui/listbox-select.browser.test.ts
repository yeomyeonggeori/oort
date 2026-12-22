import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import type { Browser, Page } from "playwright";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { browserLaunchBlocked } from "@/testing/agentSandbox";
import { LISTBOX_TYPEAHEAD_RESET_MS } from "./listbox-select";

// =============================================================================
// 공용 `listbox-select` 프리미티브 브라우저 실측 시험 (#6603 · #6590).
//
// 1. 긴 목록(80줄, 묶음 없음 · 묶음 있음 두 꼴) Chromium 실측 (#6603):
//    - 끝 쪽 줄을 고른 뒤 마우스 · 키보드로 다시 열면 활성 줄의 위 · 아래 변이 목록 창 안.
//    - ↑ · ↓ · Home · End · 글자 키(타이프어헤드) 이동 뒤에도 활성 줄이 창 안(묶음 있음에서
//      Home이면 첫 묶음 머리까지 보임, End면 마지막 줄 아랫변 잘림 0).
//    - 열린 목록에서 Tab · Shift+Tab을 누르면 닫히고 앞 · 뒤 초점 대상으로 이어짐.
// 2. 시안 10 H3 계산값 · 키보드 계약 (Chromium · WebKit × 밝게 · 어둡게, #6590):
//    - 기본 단추(`field`) 오른쪽 안쪽 여백 = 12px(왼쪽 12px · 높이 36px).
//    - 화살표(`ChevronDown`)는 닫혔을 때도 열렸을 때도 `transform === "none"`(회전 0).
//    - 목록 폭은 좁은 단추(180px) · 보통 단추(290px) · 넓은 단추(480px) · 줄 안 단추(`inline`)
//      어디서나 240px 이상 · 360px 이하.
//    - 묶음 머리는 클릭으로 선택되지 않고 ↑↓ · Home · End · 글자 키가 건너뛰며,
//      Enter · Esc · Tab 키보드 계약이 묶음 머리가 있어도 그대로다.
//    - 읽기 전용 상태(`readOnly`)는 네 면 테두리 0px · 밑줄 없음 · `<button>` 0개.
// =============================================================================

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function chromiumMissing(): string | null {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return blocked;
  try {
    const exe = (require_("playwright") as typeof import("playwright")).chromium.executablePath();
    return existsSync(exe) ? null : exe;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const longListMissing = chromiumMissing();
if (longListMissing !== null) {
  console.warn(`listbox-select browser test: Playwright chromium missing (${longListMissing})`);
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "__mocks__" || entry.name === "fixtures") continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.[jt]sx?$/.test(entry.name) && !/\.(?:test|spec|stories)\.[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function quotedLongListClassTokens(source: string, fileName = "source.tsx"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const tokens: string[] = [];
  const pushChunk = (chunk: string) => {
    if (chunk.includes("://") || chunk.includes(".tsx")) return;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]()/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      pushChunk(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tokens;
}

function quotedH3ClassTokens(source: string): string[] {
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

const LONG_LIST_HARNESS_ENTRY = `
import * as React from "react";
import { createRoot } from "react-dom/client";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  ListboxSelect,
  ListboxTrigger,
  moveFocusAdjacentTo,
  useRevealActiveOption,
  type ListboxOption,
} from "@/design/ui/listbox-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";

declare global {
  interface Window {
    __listboxHarnessReady?: boolean;
  }
}

function buildLongOptions(prefix: string): ListboxOption[] {
  const list: ListboxOption[] = [];
  for (let i = 1; i <= 80; i += 1) {
    const num = String(i).padStart(2, "0");
    let word = "Delta";
    if (i <= 20) word = "Alpha";
    else if (i <= 40) word = "Beta";
    else if (i === 55) word = "Mango";
    else if (i <= 74) word = "Delta";
    else if (i === 75) word = "Gamma";
    else if (i === 76) word = "Locked";
    else if (i <= 78) word = "Omega";
    else if (i === 79) word = "Zebra";
    else word = "Zulu";
    list.push({
      value: \`\${prefix}-\${num}\`,
      label: \`\${word} \${num}\`,
      disabled: i === 76,
    });
  }
  return list;
}

const FLAT_OPTIONS = buildLongOptions("flat");
const GROUPED_OPTIONS = buildLongOptions("grp");

function GroupedLongListbox({
  value,
  onValueChange,
}: {
  value: string;
  onValueChange: (next: string) => void;
}) {
  const reactId = React.useId();
  const listId = \`\${reactId}-list\`;
  const firstHeadingId = \`\${reactId}-g1\`;
  const secondHeadingId = \`\${reactId}-g2\`;
  const optionId = (index: number) => \`\${reactId}-opt-\${index}\`;

  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const suppressCloseAutoFocusRef = React.useRef(false);
  const typeahead = React.useRef({ text: "", at: 0 });

  const selectedIndex = GROUPED_OPTIONS.findIndex((o) => o.value === value);
  const selected = selectedIndex >= 0 ? GROUPED_OPTIONS[selectedIndex] : null;
  const enabled = (i: number) => Boolean(GROUPED_OPTIONS[i] && !GROUPED_OPTIONS[i].disabled);
  const step = (from: number, dir: 1 | -1) => {
    for (let i = from + dir; i >= 0 && i < GROUPED_OPTIONS.length; i += dir) {
      if (enabled(i)) return i;
    }
    return from;
  };
  const edge = (dir: 1 | -1) => step(dir === 1 ? -1 : GROUPED_OPTIONS.length, dir);

  const openList = () => {
    suppressCloseAutoFocusRef.current = false;
    typeahead.current = { text: "", at: 0 };
    setActive(selectedIndex >= 0 && enabled(selectedIndex) ? selectedIndex : edge(1));
    setOpen(true);
  };

  const choose = (index: number) => {
    if (!enabled(index)) return;
    onValueChange(GROUPED_OPTIONS[index].value);
    setOpen(false);
  };

  useRevealActiveOption(
    open,
    active,
    (index) => document.getElementById(optionId(index)),
    contentRef
  );

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((a) => step(a, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive((a) => step(a, -1));
        break;
      case "Home":
        event.preventDefault();
        setActive(edge(1));
        break;
      case "End":
        event.preventDefault();
        setActive(edge(-1));
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        choose(active);
        break;
      case "Tab": {
        event.preventDefault();
        suppressCloseAutoFocusRef.current = true;
        const direction: 1 | -1 = event.shiftKey ? -1 : 1;
        setOpen(false);
        moveFocusAdjacentTo(triggerRef.current, direction, contentRef.current);
        break;
      }
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          const now = Date.now();
          const prev = typeahead.current;
          const text = (now - prev.at < 500 ? prev.text : "") + event.key.toLowerCase();
          typeahead.current = { text, at: now };
          const repeated = text.length > 1 && [...text].every((c) => c === text[0]);
          const needle = repeated ? text[0] : text;
          const start = repeated || text.length === 1 ? active + 1 : Math.max(active, 0);
          for (let offset = 0; offset < GROUPED_OPTIONS.length; offset += 1) {
            const idx = (start + offset) % GROUPED_OPTIONS.length;
            if (enabled(idx) && GROUPED_OPTIONS[idx].label.toLowerCase().startsWith(needle)) {
              setActive(idx);
              break;
            }
          }
        }
        break;
    }
  };

  const renderRow = (opt: ListboxOption, index: number) => (
    <div
      key={opt.value}
      id={optionId(index)}
      role="option"
      aria-selected={index === selectedIndex}
      aria-disabled={opt.disabled || undefined}
      data-value={opt.value}
      data-active={index === active ? "" : undefined}
      onClick={() => choose(index)}
      className={cn(
        "tap-target flex min-h-control cursor-default select-none items-center gap-2 rounded-md px-2 py-1 text-label text-ink",
        index === active && "bg-surface-hover",
        opt.disabled && "pointer-events-none opacity-50"
      )}
    >
      <span className="min-w-0 flex-1">{opt.label}</span>
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) openList();
        else setOpen(false);
      }}
    >
      <PopoverTrigger asChild>
        <ListboxTrigger
          ref={triggerRef}
          open={open}
          listId={listId}
          aria-label="묶음 긴 선택"
          data-testid="grouped-long-trigger"
          data-value={value}
          hasValue={Boolean(selected)}
          displayText={selected ? selected.label : "고르세요"}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              openList();
            }
          }}
        />
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        side="bottom"
        align="start"
        sideOffset={4}
        className="max-h-pane-md-fit w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-lg p-1"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          listRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          if (suppressCloseAutoFocusRef.current) {
            suppressCloseAutoFocusRef.current = false;
            event.preventDefault();
          }
        }}
      >
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-label="묶음 긴 선택"
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          data-testid="grouped-long-listbox"
          onKeyDown={onListKeyDown}
          className="flex flex-col gap-px rounded-md outline-none focus-visible:focus-ring"
        >
          <div
            role="group"
            aria-labelledby={firstHeadingId}
            data-testid="grouped-first-group"
            className="flex flex-col gap-px"
          >
            <div
              id={firstHeadingId}
              role="presentation"
              className="px-2 py-1 text-meta font-semibold text-ink-muted"
            >
              자주 쓰는 항목
            </div>
            {GROUPED_OPTIONS.slice(0, 4).map((opt, idx) => renderRow(opt, idx))}
          </div>
          <div
            role="group"
            aria-labelledby={secondHeadingId}
            data-testid="grouped-second-group"
            className="mt-1 flex flex-col gap-px border-t border-line pt-1"
          >
            <div
              id={secondHeadingId}
              role="presentation"
              className="px-2 py-1 text-meta font-semibold text-ink-muted"
            >
              전체 항목
            </div>
            {GROUPED_OPTIONS.slice(4).map((opt, offset) => renderRow(opt, offset + 4))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function HarnessApp() {
  const [flatVal, setFlatVal] = React.useState("flat-01");
  const [groupedVal, setGroupedVal] = React.useState("grp-01");
  return (
    <div className="mx-auto flex max-w-pane-lg flex-col gap-6 p-6">
      <div className="flex items-center gap-2">
        <Button type="button" variant="secondary" size="sm" data-testid="flat-before-btn">
          평면 앞 단추
        </Button>
        <div className="w-pane">
          <ListboxSelect
            aria-label="평면 긴 선택"
            value={flatVal}
            placeholder="고르세요"
            options={FLAT_OPTIONS}
            onValueChange={setFlatVal}
            data-testid="flat-long-trigger"
          />
        </div>
        <Button type="button" variant="secondary" size="sm" data-testid="flat-after-btn">
          평면 뒤 단추
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" variant="secondary" size="sm" data-testid="grouped-before-btn">
          묶음 앞 단추
        </Button>
        <div className="w-pane">
          <GroupedLongListbox value={groupedVal} onValueChange={setGroupedVal} />
        </div>
        <Button type="button" variant="secondary" size="sm" data-testid="grouped-after-btn">
          묶음 뒤 단추
        </Button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
window.__listboxHarnessReady = true;
`;

type LongListAssets = { js: string; css: string };

async function buildLongListAssets(): Promise<LongListAssets> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: LONG_LIST_HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "listboxSelect.harness.tsx",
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
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  const extraCss = bundled.outputFiles
    .filter((file) => file.path.endsWith(".css"))
    .map((file) => file.text)
    .join("\n");
  if (!js) throw new Error("esbuild produced no listbox-select harness");

  const sources = collectSourceFiles(join(SRC, "design"));
  const candidates = [
    ...quotedLongListClassTokens(LONG_LIST_HARNESS_ENTRY, "listboxSelect.harness.tsx"),
    ...sources.flatMap((file) => quotedLongListClassTokens(readFileSync(file, "utf8"), file)),
  ];
  const css = `${await compileTokensCss(candidates)}\n${extraCss}`;
  return { js, css };
}

interface ActiveMetrics {
  activeValue: string | null;
  scrollTop: number;
  maxScrollTop: number;
  top: number;
  bottom: number;
  viewTop: number;
  viewBottom: number;
  innerTop: number;
  innerBottom: number;
  firstHeadingTop: number | null;
}

async function measureOpenListbox(page: Page, firstGroupSelector?: string): Promise<ActiveMetrics> {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const result = await page.evaluate((groupSel) => {
    const box = document.querySelector<HTMLElement>('[role="listbox"]');
    if (!box || !box.parentElement) return null;
    const scroller = box.parentElement;
    const style = getComputedStyle(scroller);
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    const activeId = box.getAttribute("aria-activedescendant");
    const activeEl = activeId ? document.getElementById(activeId) : null;
    if (!activeEl) return null;
    const cRect = scroller.getBoundingClientRect();
    const viewTop = cRect.top + scroller.clientTop;
    const viewBottom = viewTop + scroller.clientHeight;
    const oRect = activeEl.getBoundingClientRect();
    let firstHeadingTop: number | null = null;
    if (groupSel) {
      const groupEl = document.querySelector<HTMLElement>(groupSel);
      const heading = groupEl?.firstElementChild as HTMLElement | null;
      if (heading) firstHeadingTop = heading.getBoundingClientRect().top;
    }
    return {
      activeValue: activeEl.getAttribute("data-value"),
      scrollTop: scroller.scrollTop,
      maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
      top: oRect.top,
      bottom: oRect.bottom,
      viewTop,
      viewBottom,
      innerTop: viewTop + padTop,
      innerBottom: viewBottom - padBottom,
      firstHeadingTop,
    };
  }, firstGroupSelector ?? null);
  expect(result).not.toBeNull();
  return result!;
}

function assertInsideViewport(m: ActiveMetrics): void {
  expect(m.maxScrollTop).toBeGreaterThan(0);
  expect(m.top).toBeGreaterThanOrEqual(m.innerTop - 1);
  expect(m.bottom).toBeLessThanOrEqual(m.innerBottom + 1);
  expect(m.top).toBeGreaterThanOrEqual(m.viewTop);
  expect(m.bottom).toBeLessThanOrEqual(m.viewBottom);
}

describe.skipIf(longListMissing !== null)("shared listbox-select long list browser contract", () => {
  let longListAssets: LongListAssets | null = null;
  let longListBrowser: Browser | null = null;

  beforeAll(async () => {
    if (longListMissing !== null) return;
    longListAssets = await buildLongListAssets();
    const playwright = await import("playwright");
    longListBrowser = await playwright.chromium.launch();
  }, 120_000);

  afterAll(async () => {
    await longListBrowser?.close();
    longListBrowser = null;
  }, 30_000);

  async function openLongListHarness(): Promise<{
    page: Page;
    requests: string[];
    errors: string[];
    close: () => Promise<void>;
  }> {
    const context = await longListBrowser!.newContext({
      viewport: { width: 800, height: 520 },
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const requests: string[] = [];
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
    page.on("request", (req) => {
      const url = req.url();
      if (!url.startsWith("data:") && !url.startsWith("about:")) requests.push(url);
    });

    // Fractional top padding forces fractional popover available-height so subpixel rounding is tested.
    await page.setContent(
      `<!doctype html><html lang="ko" data-theme="light"><head><meta charset="utf-8"><style>${longListAssets!.css}\n#root { padding-top: 14.4px; }</style></head><body><div id="root"></div></body></html>`,
      { waitUntil: "domcontentloaded" }
    );
    await page.addScriptTag({ content: longListAssets!.js });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __listboxHarnessReady?: boolean }).__listboxHarnessReady),
      undefined,
      { timeout: 10_000 }
    );
    if (errors.length > 0) {
      await context.close();
      throw new Error(`listbox-select harness pageerror: ${errors.join("; ")}`);
    }
    return { page, requests, errors, close: () => context.close() };
  }

  const variants = [
    {
      name: "flat 80-row ListboxSelect",
      triggerTestId: "flat-long-trigger",
      beforeTestId: "flat-before-btn",
      afterTestId: "flat-after-btn",
      prefix: "flat",
      firstGroupSelector: undefined,
    },
    {
      name: "grouped 80-row listbox on shared primitives",
      triggerTestId: "grouped-long-trigger",
      beforeTestId: "grouped-before-btn",
      afterTestId: "grouped-after-btn",
      prefix: "grp",
      firstGroupSelector: '[data-testid="grouped-first-group"]',
    },
  ] as const;

  for (const variant of variants) {
    it(`${variant.name}: reveals near-end selection on mouse/keyboard reopen, keeps arrows/Home/End/typeahead inside viewport, and hands off Tab focus`, async () => {
      const { page, requests, errors, close } = await openLongListHarness();
      try {
        const trigger = page.locator(`[data-testid="${variant.triggerTestId}"]`);
        const listbox = page.locator('[role="listbox"]');

        // 1) Open, move to near the end (row 78), choose it, and verify mouse & keyboard reopen.
        await trigger.click();
        await listbox.waitFor({ state: "visible" });
        await page.keyboard.press("End");
        const endMetrics = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(endMetrics.activeValue).toBe(`${variant.prefix}-80`);
        expect(endMetrics.scrollTop).toBeGreaterThan(0);
        assertInsideViewport(endMetrics);

        // Move up 2 rows (80 -> 79 -> 78) and select.
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowUp");
        const nearEndMetrics = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(nearEndMetrics.activeValue).toBe(`${variant.prefix}-78`);
        assertInsideViewport(nearEndMetrics);
        await page.keyboard.press("Enter");
        await listbox.waitFor({ state: "hidden" });

        // Mouse reopen reveals row 78 inside viewport.
        await trigger.click();
        await listbox.waitFor({ state: "visible" });
        const mouseReopen = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(mouseReopen.activeValue).toBe(`${variant.prefix}-78`);
        expect(mouseReopen.scrollTop).toBeGreaterThan(0);
        assertInsideViewport(mouseReopen);
        await pressEscapeWhenReady(page);
        await listbox.waitFor({ state: "hidden" });
        await page.waitForFunction(
          (testId) => document.activeElement?.getAttribute("data-testid") === testId,
          variant.triggerTestId
        );

        // Keyboard reopen reveals row 78 inside viewport.
        await page.keyboard.press("ArrowDown");
        await listbox.waitFor({ state: "visible" });
        const keyReopen = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(keyReopen.activeValue).toBe(`${variant.prefix}-78`);
        expect(keyReopen.scrollTop).toBeGreaterThan(0);
        assertInsideViewport(keyReopen);
        const focusedRoleAfterKeyReopen = await page.evaluate(() => ({
          role: document.activeElement?.getAttribute("role"),
          testId: document.activeElement?.getAttribute("data-testid"),
          tag: document.activeElement?.tagName,
        }));
        expect(focusedRoleAfterKeyReopen.role).toBe("listbox");

        // 2) ArrowUp / ArrowDown across disabled row 76 stays inside viewport.
        for (let i = 0; i < 4; i += 1) {
          await page.keyboard.press("ArrowUp");
        }
        const afterUp = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(afterUp.activeValue).toBe(`${variant.prefix}-73`);
        assertInsideViewport(afterUp);

        for (let i = 0; i < 3; i += 1) {
          await page.keyboard.press("ArrowDown");
        }
        const afterDown = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(afterDown.activeValue).toBe(`${variant.prefix}-77`);
        assertInsideViewport(afterDown);

        // 3) Home reveals first row (and first group heading when grouped) with zero clipping.
        await page.keyboard.press("Home");
        const homeMetrics = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(homeMetrics.activeValue).toBe(`${variant.prefix}-01`);
        expect(homeMetrics.scrollTop).toBe(0);
        assertInsideViewport(homeMetrics);
        if (variant.firstGroupSelector) {
          expect(homeMetrics.firstHeadingTop).not.toBeNull();
          expect(homeMetrics.firstHeadingTop!).toBeGreaterThanOrEqual(homeMetrics.innerTop - 1);
          expect(homeMetrics.firstHeadingTop!).toBeGreaterThanOrEqual(homeMetrics.viewTop);
        }

        // 4) Character key (typeahead) jumps to bottom ("z"), middle ("m"), and back to top ("a").
        await page.keyboard.press("z");
        const afterZ = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(afterZ.activeValue).toBe(`${variant.prefix}-79`);
        expect(afterZ.scrollTop).toBeGreaterThan(0);
        assertInsideViewport(afterZ);

        await page.waitForTimeout(550);
        await page.keyboard.press("m");
        const afterM = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(afterM.activeValue).toBe(`${variant.prefix}-55`);
        assertInsideViewport(afterM);

        await page.waitForTimeout(550);
        await page.keyboard.press("a");
        const afterA = await measureOpenListbox(page, variant.firstGroupSelector);
        expect(afterA.activeValue).toBe(`${variant.prefix}-01`);
        assertInsideViewport(afterA);

        // 5) Tab and Shift+Tab close the list and continue focus order around the trigger.
        await page.keyboard.press("Tab");
        await listbox.waitFor({ state: "hidden" });
        expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
          variant.afterTestId
        );

        await trigger.click();
        await listbox.waitFor({ state: "visible" });
        await page.keyboard.press("Shift+Tab");
        await listbox.waitFor({ state: "hidden" });
        expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
          variant.beforeTestId
        );

        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }, 30_000);
  }
});

const H3_HARNESS_ENTRY = `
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

async function buildH3HarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: H3_HARNESS_ENTRY,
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

function h3PageHtml(css: string, scheme: "light" | "dark"): string {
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
      ...quotedH3ClassTokens(readFileSync(join(HERE, "listbox-select.tsx"), "utf8")),
      ...quotedH3ClassTokens(readFileSync(join(HERE, "popover.tsx"), "utf8")),
      ...quotedH3ClassTokens(readFileSync(join(HERE, "tooltip.tsx"), "utf8")),
      ...quotedH3ClassTokens(readFileSync(join(HERE, "../motion.ts"), "utf8")),
    ]);
    const [css, harnessJs] = await Promise.all([compileTokensCss(candidates), buildH3HarnessJs()]);

    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch({ headless: true });
      try {
        for (const scheme of ["light", "dark"] as const) {
          const context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: scheme,
          });
          const page = await context.newPage();
          await page.setContent(h3PageHtml(css, scheme));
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

          // (2) 좁은(180) · 보통(290) · 넓은(480) · 줄 안(inline) 단추 각각 열었을 때
          //     폭 240~360 & 화살표 회전 0 & 열림 표식(aria-expanded · 목록 판 면/테두리/그림자/4px 간격 · 초점 이동, #6624)
          for (const testId of ["sel-narrow", "sel-medium", "sel-wide", "sel-inline"] as const) {
            await page.getByTestId(testId).click();
            await page.waitForSelector('[role="listbox"]');
            // 클릭 뒤 마우스가 단추 위에 남으면 hover:bg-surface-hover 가 열림 배경을 덮는다(검수 r1) —
            // 포인터를 판 · 단추 밖으로 옮기고 배경 전환이 끝난 뒤에 잰다.
            await page.mouse.move(1, 1);
            await page.waitForFunction((id) => {
              const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
              const probe = document.createElement("div");
              probe.className = "bg-transparent";
              document.body.appendChild(probe);
              const transparent = getComputedStyle(probe).backgroundColor;
              probe.remove();
              return getComputedStyle(el).backgroundColor === transparent;
            }, testId, { timeout: 2000 });
            const openMetrics = await page.evaluate((id) => {
              const btn = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
              const chevron = btn.querySelector<SVGElement>("[data-listbox-chevron]")!;
              const panel = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper] > *")!;
              const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
              const probe = document.createElement("div");
              probe.className = "bg-surface-raised";
              document.body.appendChild(probe);
              const expectedSurfaceRaised = getComputedStyle(probe).backgroundColor;
              probe.className = "bg-transparent";
              const expectedTransparent = getComputedStyle(probe).backgroundColor;
              probe.remove();
              const btnRect = btn.getBoundingClientRect();
              const panelRect = panel.getBoundingClientRect();
              const panelStyle = getComputedStyle(panel);
              return {
                ariaExpanded: btn.getAttribute("aria-expanded"),
                dataState: btn.getAttribute("data-state"),
                btnBg: getComputedStyle(btn).backgroundColor,
                expectedTransparent,
                chevronTransform: getComputedStyle(chevron).transform,
                panelWidth: panelRect.width,
                panelBg: panelStyle.backgroundColor,
                expectedSurfaceRaised,
                panelBorderTop: panelStyle.borderTopWidth,
                panelBoxShadow: panelStyle.boxShadow,
                gapPx: Math.round(
                  panelRect.top >= btnRect.bottom
                    ? panelRect.top - btnRect.bottom
                    : btnRect.top - panelRect.bottom
                ),
                focusInList: document.activeElement === list,
              };
            }, testId);
            expect(openMetrics.ariaExpanded, `${engine}/${scheme} ${testId} aria-expanded`).toBe("true");
            expect(openMetrics.dataState, `${engine}/${scheme} ${testId} data-state`).toBe("open");
            expect(openMetrics.btnBg, `${engine}/${scheme} ${testId} trigger bg`).toBe(
              openMetrics.expectedTransparent
            );
            expect(openMetrics.chevronTransform, `${engine}/${scheme} ${testId} open rotate`).toBe("none");
            expect(openMetrics.panelWidth, `${engine}/${scheme} ${testId} min width`).toBeGreaterThanOrEqual(240);
            expect(openMetrics.panelWidth, `${engine}/${scheme} ${testId} max width`).toBeLessThanOrEqual(360);
            expect(openMetrics.panelBg, `${engine}/${scheme} ${testId} panel surface`).toBe(
              openMetrics.expectedSurfaceRaised
            );
            expect(openMetrics.panelBorderTop, `${engine}/${scheme} ${testId} panel border`).toBe("1px");
            expect(openMetrics.panelBoxShadow, `${engine}/${scheme} ${testId} panel shadow`).not.toBe("none");
            expect(openMetrics.gapPx, `${engine}/${scheme} ${testId} sideOffset`).toBe(4);
            expect(openMetrics.focusInList, `${engine}/${scheme} ${testId} focus listbox`).toBe(true);
            await pressEscapeWhenReady(page);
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

          // (4) 읽기 전용 상태: 테두리 0px · 밑줄 없음 · 단추 0개 · 키보드 초점 & 낭독 이름/못 고침 상태 & 초점 공용 툴팁 (#6590 · #6624)
          // 닫힘 뒤 초점 복원(여는 단추로)이 부하로 늦으면 곧바로 부른 focus() 를 덮어쓰므로,
          // 복원이 끝난 것을 확인한 뒤에 옮기고 Tab 도착을 기다린다.
          await page.waitForFunction(
            () => document.activeElement === document.querySelector('[data-testid="sel-narrow"]'),
            undefined,
            { timeout: 2000 }
          );
          await page.getByTestId("sel-inline").focus();
          await page.waitForFunction(
            () => document.activeElement === document.querySelector('[data-testid="sel-inline"]')
          );
          await page.keyboard.press("Tab");
          await page.waitForFunction(
            () => document.activeElement === document.querySelector('[data-testid="sel-readonly"]'),
            undefined,
            { timeout: 2000 }
          );
          const roMetrics = await page.evaluate(() => {
            const wrap = document.getElementById("wrap-readonly")!;
            const el = wrap.querySelector<HTMLElement>('[data-testid="sel-readonly"]')!;
            const tip = document.querySelector<HTMLElement>('[data-testid="tooltip"]');
            const st = getComputedStyle(el);
            return {
              borderTop: st.borderTopWidth,
              borderRight: st.borderRightWidth,
              borderBottom: st.borderBottomWidth,
              borderLeft: st.borderLeftWidth,
              textDecorationLine: st.textDecorationLine,
              outlineWidth: st.outlineWidth,
              buttons: wrap.querySelectorAll("button").length,
              readonlyAttr: el.dataset.readonly,
              role: el.getAttribute("role"),
              ariaReadOnly: el.getAttribute("aria-readonly"),
              ariaLabel: el.getAttribute("aria-label"),
              tabIndex: el.tabIndex,
              isFocused: document.activeElement === el,
              tooltipText: tip?.textContent ?? null,
            };
          });
          expect(roMetrics.readonlyAttr).toBe("true");
          expect(roMetrics.role, `${engine}/${scheme} ro role`).toBe("textbox");
          expect(roMetrics.ariaReadOnly, `${engine}/${scheme} ro aria-readonly`).toBe("true");
          expect(roMetrics.ariaLabel, `${engine}/${scheme} ro aria-label`).toBe("읽기 전용 모델");
          expect(roMetrics.tabIndex, `${engine}/${scheme} ro tabIndex`).toBe(0);
          expect(roMetrics.isFocused, `${engine}/${scheme} ro keyboard focus`).toBe(true);
          expect(roMetrics.outlineWidth, `${engine}/${scheme} ro focus-ring`).toBe("2px");
          expect(roMetrics.tooltipText, `${engine}/${scheme} ro focus tooltip`).toBe(
            "Claude Sonnet 5.5 · Anthropic"
          );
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
