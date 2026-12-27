import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { pressEscapeWhenReady, waitForFocusSettle } from "@/testing/pressEscapeWhenReady";
import { assertDialogKeyboard } from "@/testkit/keyboard.browser";

// =============================================================================
// 웹 공용 창 부품(DialogContent variant 4종 · DialogHeader · DialogBody · DialogFooter)
// 실제 브라우저 계산값 · 반응형(390 · 320 · 높이 600 · 글자 200%) · 키보드 Tab 완주 ·
// pressEscapeWhenReady 뒤 opener 초점 복귀 시험 (#7627).
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function collectSourceClasses(): string[] {
  const files = [
    join(SRC, "design/ui/dialog.tsx"),
    join(SRC, "design/ui/button.tsx"),
    join(SRC, "design/ui/icon-button.tsx"),
    join(SRC, "design/ui/tooltip.tsx"),
    join(SRC, "design/motion.ts"),
    join(SRC, "features/timeline/MessageActions.tsx"),
    join(SRC, "features/emoji/EmojiPickerDialog.tsx"),
    join(SRC, "features/attachments/ImageLightbox.tsx"),
    join(SRC, "features/decisionStage/DecisionStage.tsx"),
  ];
  const tokens = new Set<string>([
    "bg-pane",
    "text-ink",
    "p-4",
    "p-3",
    "gap-2",
    "gap-0",
    "max-h-pane-lg",
    "flex",
    "flex-col",
    "gap-3",
    "min-h-0",
    "w-full",
    "rounded-md",
    "border",
    "border-line",
    "px-3",
    "py-2",
    "text-body",
    "focus-visible:focus-ring",
  ]);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const match of src.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
      const chunk = match[1] ?? match[2] ?? "";
      if (chunk.includes("://") || chunk.includes(".tsx") || chunk.startsWith("./") || chunk.startsWith("@/")) {
        continue;
      }
      for (const word of chunk.split(/\s+/)) {
        if (word && /^[A-Za-z0-9_:[\]/%.-]+$/.test(word) && /[a-z]/.test(word)) {
          tokens.add(word);
        }
      }
    }
  }
  return [...tokens];
}

const HARNESS_ENTRY = `
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogContentVariant,
} from "@/design/ui/dialog";

const PARAGRAPHS = Array.from({ length: 14 }, (_, idx) => (
  "문단 " + (idx + 1) + ": 긴 본문이 짧은 창과 글자 200%에서도 본문 영역 안에서 안전하게 스크롤되어야 합니다."
));

function Harness() {
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [variant, setVariant] = useState<DialogContentVariant>("modal");
  const [longTitle, setLongTitle] = useState(false);

  const openVariant = (next: DialogContentVariant, useLongTitle = false) => {
    setVariant(next);
    setLongTitle(useLongTitle);
    setOpen(true);
  };

  return (
    <LocaleProvider value={koreanLocale}>
      <div className="flex flex-wrap gap-2 p-4">
        <button
          ref={openerRef}
          type="button"
          data-testid="open-modal"
          className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
          onClick={() => openVariant("modal", false)}
        >
          모달 열기
        </button>
        <button
          type="button"
          data-testid="open-modal-long"
          className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
          onClick={() => openVariant("modal", true)}
        >
          긴 제목 모달 열기
        </button>
        <button
          type="button"
          data-testid="open-sheet"
          className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
          onClick={() => openVariant("sheet")}
        >
          시트 열기
        </button>
        <button
          type="button"
          data-testid="open-lightbox"
          className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
          onClick={() => openVariant("lightbox")}
        >
          라이트박스 열기
        </button>
        <button
          type="button"
          data-testid="open-full"
          className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
          onClick={() => openVariant("full")}
        >
          전폭 창 열기
        </button>

        <Dialog open={open} onOpenChange={setOpen}>
          {variant === "modal" ? (
            <DialogContent
              variant="modal"
              opener={openerRef.current}
              data-testid="dialog-surface"
            >
              <DialogHeader
                title={
                  longTitle
                    ? "SupercalifragilisticexpialidociousWorkspaceConfigurationAndLongKoreanTitleHeading"
                    : "모달 제목"
                }
                description="설명 문장이 좁은 화면과 글자 확대에서도 자연스럽게 줄바꿈됩니다."
              />
              <DialogBody data-testid="dialog-body">
                <label className="flex flex-col gap-2">
                  <span className="text-body">이름</span>
                  <input
                    type="text"
                    data-testid="dialog-input"
                    className="w-full rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
                    defaultValue="기본값"
                  />
                </label>
                {PARAGRAPHS.map((text, idx) => (
                  <p key={idx} className="text-body">{text}</p>
                ))}
              </DialogBody>
              <DialogFooter
                cancelLabel="취소"
                cancelTestId="dialog-cancel"
                primaryLabel="저장"
                primaryTestId="dialog-primary"
                onPrimary={() => setOpen(false)}
              />
            </DialogContent>
          ) : variant === "sheet" ? (
            <DialogContent
              variant="sheet"
              opener={openerRef.current}
              data-testid="dialog-surface"
              className="gap-2 p-3"
            >
              <DialogTitle>메시지 동작</DialogTitle>
              <DialogDescription>시트는 아래 가장자리에 붙고 가로 여백이 0입니다.</DialogDescription>
              <button
                type="button"
                data-testid="sheet-action"
                className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
                onClick={() => setOpen(false)}
              >
                동작 실행
              </button>
            </DialogContent>
          ) : variant === "lightbox" ? (
            <DialogContent
              variant="lightbox"
              opener={openerRef.current}
              motion=""
              data-testid="dialog-surface"
              className="gap-0"
            >
              <DialogTitle className="sr-only">미리보기</DialogTitle>
              <DialogDescription className="sr-only">전체 화면 뷰어</DialogDescription>
              <div className="flex flex-1 items-center justify-center">
                <button
                  type="button"
                  data-testid="lightbox-close"
                  className="rounded-md border border-line px-3 py-2 text-body focus-visible:focus-ring"
                  onClick={() => setOpen(false)}
                >
                  닫기
                </button>
              </div>
            </DialogContent>
          ) : (
            <DialogContent
              variant="full"
              opener={openerRef.current}
              data-testid="dialog-surface"
            >
              <DialogHeader title="전폭 창" showClose />
              <DialogBody>
                <p className="text-body">좁은 화면에서는 폭 100%, 넓은 화면에서는 512px 상한입니다.</p>
              </DialogBody>
            </DialogContent>
          )}
        </Dialog>
      </div>
    </LocaleProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
`;

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const result = await esbuild.build({
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
    },
    bundle: true,
    format: "iife",
    write: false,
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": "{}",
    },
  });
  return result.outputFiles[0].text;
}

let cachedHtml: string | null = null;
async function harnessHtml(): Promise<string> {
  if (cachedHtml) return cachedHtml;
  const [css, js] = await Promise.all([
    compileTokensCss(collectSourceClasses()),
    buildHarnessJs(),
  ]);
  cachedHtml = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<style>
${css}
html[data-text-scale="200"] { font-size: 200%; }
</style>
</head>
<body class="bg-pane text-ink">
<div id="root"></div>
<script>${js}</script>
</body>
</html>`;
  return cachedHtml;
}

describe.skipIf(ENGINES.length === 0)("DialogContent 브라우저 계약 검증 (#7627)", () => {
  for (const engineName of ENGINES) {
    describe(engineName, () => {
      it(
        "390 · 320 폭, 높이 600, 글자 200%, 키보드 Tab 완주, pressEscapeWhenReady 뒤 opener 초점 복귀를 지킨다",
        async () => {
          const t0 = Date.now();
          const mark = (what: string) => console.log(`[n3 dialog ${engineName}] ${what} ${Date.now() - t0}ms`);
          const html = await harnessHtml();
          mark("묶음");
          const playwright = await import("playwright");
          const browser = await playwright[engineName].launch();
          mark("띄움");
          try {
            const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
            await page.setContent(html, { waitUntil: "load" });
            mark("쪽");

            // 1) 390 × 600에서 모달 열기 -> 좌우 16px, 높이 600 안, 본문 스크롤, 발 노출
            const opener = page.getByTestId("open-modal");
            await opener.focus();
            await opener.click();
            const dialog = page.getByTestId("dialog-surface");
            await dialog.waitFor({ state: "visible" });
            await waitForFocusSettle(page);

            const m390 = await page.evaluate(() => {
              const panel = document.querySelector('[data-testid="dialog-surface"]')!;
              const scrollport = panel.querySelector("[data-dialog-scrollport]")!;
              const footer = panel.querySelector("[data-dialog-footer]")!;
              const pr = panel.getBoundingClientRect();
              const fr = footer.getBoundingClientRect();
              return {
                variant: panel.getAttribute("data-dialog-variant"),
                left: Math.round(pr.left),
                rightGap: Math.round(window.innerWidth - pr.right),
                width: Math.round(pr.width),
                top: Math.round(pr.top),
                bottom: Math.round(pr.bottom),
                footerBottom: Math.round(fr.bottom),
                scrollHeight: scrollport.scrollHeight,
                clientHeight: scrollport.clientHeight,
                docOverflow: document.documentElement.scrollWidth - window.innerWidth,
              };
            });
            expect(m390.variant).toBe("modal");
            expect(m390.left).toBeGreaterThanOrEqual(15);
            expect(m390.left).toBeLessThanOrEqual(17);
            expect(m390.rightGap).toBeGreaterThanOrEqual(15);
            expect(m390.rightGap).toBeLessThanOrEqual(17);
            expect(m390.width).toBeGreaterThanOrEqual(357);
            expect(m390.width).toBeLessThanOrEqual(359);
            expect(m390.top).toBeGreaterThanOrEqual(0);
            expect(m390.bottom).toBeLessThanOrEqual(600);
            expect(m390.footerBottom).toBeLessThanOrEqual(600);
            expect(m390.scrollHeight).toBeGreaterThan(m390.clientHeight);
            expect(m390.docOverflow).toBeLessThanOrEqual(0);

            mark("첫 잼");
            // 2) 키보드 Tab/Shift+Tab 양방향 완주(WebKit Alt+Tab · 순환 경계 Tab),
            //    초점 링 대비, pressEscapeWhenReady 뒤 opener 초점 복귀
            await assertDialogKeyboard(page, {
              dialog,
              opener,
              stops: [
                page.getByTestId("dialog-cancel"),
                page.getByTestId("dialog-primary"),
                dialog.locator("[data-dialog-scrollport]"),
                page.getByTestId("dialog-input"),
              ],
            });

            mark("자판 완주");
            // 4) 320 × 600 + 글자 200% + 긴 제목: 문서 가로 넘침 0, headerScroll 전환, 발이 판 안에 남음
            await page.setViewportSize({ width: 320, height: 600 });
            await page.evaluate(() => {
              document.documentElement.setAttribute("data-text-scale", "200");
            });
            await page.getByTestId("open-modal-long").click();
            await dialog.waitFor({ state: "visible" });
            await page.waitForTimeout(80);

            const m320Zoom = await page.evaluate(() => {
              const panel = document.querySelector('[data-testid="dialog-surface"]')!;
              const footer = panel.querySelector("[data-dialog-footer]")!;
              const pr = panel.getBoundingClientRect();
              const fr = footer.getBoundingClientRect();
              return {
                left: Math.round(pr.left),
                rightGap: Math.round(window.innerWidth - pr.right),
                width: Math.round(pr.width),
                bottom: Math.round(pr.bottom),
                footerBottom: Math.round(fr.bottom),
                docOverflow: document.documentElement.scrollWidth - window.innerWidth,
                headerScroll: panel.getAttribute("data-dialog-header-scroll"),
                panelScrollable: panel.scrollHeight > panel.clientHeight,
              };
            });
            expect(m320Zoom.left).toBeGreaterThanOrEqual(15);
            expect(m320Zoom.left).toBeLessThanOrEqual(17);
            expect(m320Zoom.rightGap).toBeGreaterThanOrEqual(15);
            expect(m320Zoom.rightGap).toBeLessThanOrEqual(17);
            expect(m320Zoom.width).toBeGreaterThanOrEqual(287);
            expect(m320Zoom.width).toBeLessThanOrEqual(289);
            expect(m320Zoom.bottom).toBeLessThanOrEqual(600);
            expect(m320Zoom.footerBottom).toBeLessThanOrEqual(600);
            expect(m320Zoom.docOverflow).toBeLessThanOrEqual(0);
            expect(m320Zoom.headerScroll).toBe("true");
            expect(m320Zoom.panelScrollable).toBe(true);

            mark("200% 잼");
            await pressEscapeWhenReady(page);
            await dialog.waitFor({ state: "hidden" });
            mark("닫음");
            await page.evaluate(() => {
              document.documentElement.removeAttribute("data-text-scale");
            });
          } finally {
            await browser.close();
          }
        },
        // 진짜 그리기로 여섯 번을 다시 잰다. 느린 기계의 WebKit 은 다른 시험과 함께 돌 때 30초를 넘긴다(#8126).
        90_000
      );

      it(
        "sheet · lightbox · full 변형이 모달 폭 유틸과 충돌 없이 화면 경계를 정확히 채운다",
        async () => {
          const html = await harnessHtml();
          const playwright = await import("playwright");
          const browser = await playwright[engineName].launch();
          try {
            const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
            await page.setContent(html, { waitUntil: "load" });
            const dialog = page.getByTestId("dialog-surface");

            // 1) sheet: 390 폭에서 left=0, width=390, bottom=600 (바닥 밀착, 오른쪽 여백 0)
            await page.getByTestId("open-sheet").click();
            await dialog.waitFor({ state: "visible" });
            const sheetRect = await page.evaluate(() => {
              const el = document.querySelector('[data-testid="dialog-surface"]')!;
              const r = el.getBoundingClientRect();
              return {
                variant: el.getAttribute("data-dialog-variant"),
                classes: el.className.split(/\s+/),
                left: Math.round(r.left),
                width: Math.round(r.width),
                bottom: Math.round(r.bottom),
              };
            });
            expect(sheetRect.variant).toBe("sheet");
            expect(sheetRect.classes).not.toContain("dialog-panel-width");
            expect(sheetRect.left).toBe(0);
            expect(sheetRect.width).toBe(390);
            expect(sheetRect.bottom).toBe(600);
            await pressEscapeWhenReady(page);
            await dialog.waitFor({ state: "hidden" });

            // 2) lightbox: 390 × 600에서 0, 0, 390 × 600 전체 화면
            await page.getByTestId("open-lightbox").click();
            await dialog.waitFor({ state: "visible" });
            const lbRect = await page.evaluate(() => {
              const el = document.querySelector('[data-testid="dialog-surface"]')!;
              const r = el.getBoundingClientRect();
              return {
                variant: el.getAttribute("data-dialog-variant"),
                classes: el.className.split(/\s+/),
                left: Math.round(r.left),
                top: Math.round(r.top),
                width: Math.round(r.width),
                height: Math.round(r.height),
              };
            });
            expect(lbRect.variant).toBe("lightbox");
            expect(lbRect.classes).not.toContain("dialog-panel");
            expect(lbRect.classes).not.toContain("dialog-panel-width");
            expect(lbRect.left).toBe(0);
            expect(lbRect.top).toBe(0);
            expect(lbRect.width).toBe(390);
            expect(lbRect.height).toBe(600);
            await pressEscapeWhenReady(page);
            await dialog.waitFor({ state: "hidden" });

            // 3) full: 320 폭에서 width=320, 1280 폭에서 width=512
            await page.setViewportSize({ width: 320, height: 600 });
            await page.getByTestId("open-full").click();
            await dialog.waitFor({ state: "visible" });
            const full320 = await page.evaluate(() => {
              const el = document.querySelector('[data-testid="dialog-surface"]')!;
              const r = el.getBoundingClientRect();
              return {
                variant: el.getAttribute("data-dialog-variant"),
                classes: el.className.split(/\s+/),
                left: Math.round(r.left),
                width: Math.round(r.width),
              };
            });
            expect(full320.variant).toBe("full");
            expect(full320.classes).not.toContain("dialog-panel-width");
            expect(full320.left).toBe(0);
            expect(full320.width).toBe(320);

            await page.setViewportSize({ width: 1280, height: 800 });
            const full1280Width = await page.evaluate(() =>
              Math.round(document.querySelector('[data-testid="dialog-surface"]')!.getBoundingClientRect().width)
            );
            expect(full1280Width).toBe(512);
            await pressEscapeWhenReady(page);
            await dialog.waitFor({ state: "hidden" });
          } finally {
            await browser.close();
          }
        },
        30_000
      );
    });
  }
});
