// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hash, Power, Terminal } from "lucide-react";
import {
  DIALOG_BODY_MIN_HEIGHT_PX,
  DIALOG_CONTENT_VARIANT_CLASS,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFacts,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  DialogTitle,
  computeDialogScrollEdges,
  computeHeaderScrollFocusDelta,
  restoreDialogOpenerFocus,
  shouldScrollDialogHeader,
  useRestoreFocusOnClose,
  type DialogContentVariant,
  type DialogFocusTarget,
} from "./dialog";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { cn } from "@/design/lib/cn";
import { StatusChip } from "./status-chip";

const REPO_ROOT = resolve(process.cwd(), "../..");
const DIALOG_SOURCE_PATH = resolve(process.cwd(), "src/design/ui/dialog.tsx");
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
  vi.unstubAllGlobals();
});

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  mountedHost = document.createElement("div");
  document.body.append(mountedHost);
  mountedRoot = createRoot(mountedHost);
  act(() => mountedRoot?.render(element));
  return mountedHost;
}

describe("dialog focus restoration", () => {
  it("returns a closed programmatic dialog to its opener", () => {
    const focus = vi.fn();
    const opener: DialogFocusTarget = { isConnected: true, focus };
    expect(restoreDialogOpenerFocus(opener)).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
  });
});

describe("opener 선택 규칙 (4R H-2)", () => {
  // WebKit은 마우스 클릭으로 <button>에 포커스를 주지 않는다. 그래서 첫 렌더의
  // document.activeElement 추정은 <body>가 되고 돌려줄 자리가 사라진다 —
  // 데스크톱 셸이 WKWebView이므로 배포 대상의 절반이 그쪽이다. 호출부가 실제
  // 엘리먼트를 아는 경우 그것이 추정을 이겨야 한다.
  function chosen(explicit: DialogFocusTarget | null, estimated: DialogFocusTarget | null) {
    return explicit ?? estimated;
  }

  it("명시 opener가 activeElement 추정을 이긴다", () => {
    const explicitFocus = vi.fn();
    const estimatedFocus = vi.fn();
    const explicit: DialogFocusTarget = { isConnected: true, focus: explicitFocus };
    const estimated: DialogFocusTarget = { isConnected: true, focus: estimatedFocus };

    expect(restoreDialogOpenerFocus(chosen(explicit, estimated))).toBe(true);
    expect(explicitFocus).toHaveBeenCalledOnce();
    expect(estimatedFocus).not.toHaveBeenCalled();
  });

  it("명시 opener가 없으면 추정으로 폴백한다", () => {
    const estimatedFocus = vi.fn();
    const estimated: DialogFocusTarget = { isConnected: true, focus: estimatedFocus };
    expect(restoreDialogOpenerFocus(chosen(null, estimated))).toBe(true);
    expect(estimatedFocus).toHaveBeenCalledOnce();
  });

  it("사라진 opener에는 포커스를 주지 않는다", () => {
    const focus = vi.fn();
    expect(restoreDialogOpenerFocus({ isConnected: false, focus })).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });
});

describe("useRestoreFocusOnClose (#1865 H-3)", () => {
  it("restores after the trap effect, not on Radix's close-auto-focus tick", () => {
    const source = readFileSync(DIALOG_SOURCE_PATH, "utf8");
    expect(source).toContain("useRestoreFocusOnClose");
    expect(source).toContain("React.useEffect");
    expect(source).not.toContain("useLayoutEffect");
    expect(source).toContain("setTimeout(0)");
  });

  it("닫힘 복귀 뒤 직전 opener 참조를 비워 다음 null opener 열기·닫기가 이전 단추로 튀지 않는다", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const openerRef = useRef<DialogFocusTarget | null>(null);
      useRestoreFocusOnClose(open, openerRef);
      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "opener-a",
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
              openerRef.current = event.currentTarget;
              setOpen(true);
            },
          },
          "열기 A"
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "opener-null",
            onClick: () => {
              openerRef.current = null;
              setOpen(true);
            },
          },
          "열기 없음"
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "close-btn",
            onClick: () => setOpen(false),
          },
          "닫기"
        )
      );
    }

    const host = mount(createElement(Harness));
    const openerA = host.querySelector<HTMLButtonElement>('[data-testid="opener-a"]')!;
    const openerNull = host.querySelector<HTMLButtonElement>('[data-testid="opener-null"]')!;
    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="close-btn"]')!;

    act(() => {
      openerA.click();
    });
    act(() => {
      closeBtn.focus();
      closeBtn.click();
    });
    expect(document.activeElement).toBe(openerA);

    act(() => {
      openerNull.focus();
      openerNull.click();
    });
    act(() => {
      closeBtn.focus();
      closeBtn.click();
    });
    expect(document.activeElement).toBe(closeBtn);
  });
});

describe("창 부품 6종 계약 (#7486, M2 · M4)", () => {
  it("DialogDescription 기본 글자는 text-label(14/20)이고, Q7 주석이 옛 X 금지 문구를 대체한다", () => {
    const source = readFileSync(DIALOG_SOURCE_PATH, "utf8");
    expect(source).not.toContain("no built-in");
    expect(source).toContain("Q7 close X rule");

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogTitle, null, "제목"),
          createElement(DialogDescription, { id: "d1-desc" }, "부제")
        )
      )
    );
    const desc = document.getElementById("d1-desc");
    expect(desc).not.toBeNull();
    const classes = desc?.className.split(/\s+/) ?? [];
    expect(classes).toContain("text-label");
    expect(classes).not.toContain("text-body");
  });

  it("보기 창(Q7): 정체 타일 40px·아이콘 16px·종류 칩·닫기 X 1개(34px 원·툴팁)에 초점이 가고, 왼쪽 위험 입구는 채움 없는 빨강 글자다", async () => {
    const onDelete = vi.fn();
    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, {
            icon: createElement(Terminal, { "aria-hidden": "true" }),
            title: "노트북 Claude Code",
            chip: createElement(StatusChip, { tone: "neutral", children: "카드 토큰" }),
            description: "이 연결이 할 수 있는 일이에요.",
            showClose: true,
          }),
          createElement(
            DialogBody,
            null,
            createElement(DialogFacts, {
              items: [
                {
                  icon: createElement(Hash, { "aria-hidden": "true" }),
                  label: "채널",
                  value: "모든 채널",
                },
              ],
            })
          ),
          createElement(DialogFooter, {
            dangerEntry: { label: "연결 지우기", onClick: onDelete },
          })
        )
      )
    );

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    // 제목·설명 ARIA 연결 유지
    const labelledBy = dialog?.getAttribute("aria-labelledby");
    const describedBy = dialog?.getAttribute("aria-describedby");
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(labelledBy ?? "")?.textContent).toBe("노트북 Claude Code");
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      "이 연결이 할 수 있는 일이에요."
    );

    // 머리 여백 24·24·0, 정체 타일 40px + 아이콘 16px, 제목은 자르지 않고 끝까지 줄바꿈
    const header = dialog?.querySelector("[data-dialog-header]");
    expect(header?.className).toContain("px-6");
    expect(header?.className).toContain("pt-6");
    expect(header?.className).toContain("pb-0");
    expect(header?.className).not.toContain("border-b");
    const tile = header?.querySelector("[data-dialog-header-tile]");
    expect(tile?.className).toContain("size-control-lg");
    expect(tile?.className).toContain("rounded-md");
    expect(tile?.className).toContain("[&_svg]:size-4");
    const titleEl = document.getElementById(labelledBy ?? "");
    expect(titleEl?.className).not.toMatch(/\bline-clamp-/);
    expect(titleEl?.className).not.toContain("truncate");
    expect(titleEl?.className).toContain("break-keep");
    expect(titleEl?.className).toContain("[overflow-wrap:anywhere]");

    // X 1개(데스크탑 34px 원 · 폰 폭 44px tap-target, 16px 아이콘, aria-label, title 없음) + 초점이 X에 들어간다
    const closeBtns = dialog?.querySelectorAll("[data-dialog-close]") ?? [];
    expect(closeBtns.length).toBe(1);
    const closeBtn = closeBtns[0] as HTMLButtonElement;
    expect(closeBtn.className).toContain("size-icon-button");
    expect(closeBtn.className).toContain("tap-target");
    expect(closeBtn.hasAttribute("title")).toBe(false);
    expect((closeBtn.getAttribute("aria-label") ?? "").length).toBeGreaterThan(0);
    expect(closeBtn.querySelector("svg")?.getAttribute("class")).toContain("size-4");
    await vi.waitFor(() => expect(document.activeElement).toBe(closeBtn));
    const closeCss = await compileTokensCss(["size-icon-button", "tap-target"]);
    expect(closeCss).toMatch(/@media\s*\(width\s*<\s*600px\)\s*\{[\s\S]*min-block-size:\s*var\(--tap-target\)/);
    expect(closeCss).toMatch(/@media\s*\(width\s*<\s*600px\)\s*\{[\s\S]*min-inline-size:\s*var\(--tap-target\)/);

    // 발 여백 사방 24px, 고정 선 0, 위험 입구는 빨강 글자 + 채움 없음
    const footer = dialog?.querySelector("[data-dialog-footer]");
    expect(footer?.className).toContain("p-6");
    expect(footer?.className).not.toContain("border-t");
    const danger = footer?.querySelector("[data-dialog-danger-entry]") as HTMLButtonElement | null;
    expect(danger).not.toBeNull();
    expect(danger?.className).toContain("text-danger");
    expect(danger?.className).not.toContain("bg-danger-fill");
    expect(danger?.querySelector("svg")).not.toBeNull();
    act(() => danger?.click());
    expect(onDelete).toHaveBeenCalledOnce();
  });

  it("확인·입력 창(Q7·Q8): X는 0개이고 열리면 보조 채움 취소 단추에 초점이 가며, 닫히면 opener로 복귀한다", async () => {
    const opener = document.createElement("button");
    opener.textContent = "열기";
    document.body.append(opener);
    opener.focus();

    function Harness() {
      const [open, setOpen] = useState(true);
      return createElement(
        Dialog,
        { open, onOpenChange: setOpen },
        createElement(
          DialogContent,
          { opener },
          createElement(DialogHeader, {
            title: "채널을 나갈까요?",
            description: "사이드바에서 사라져요.",
          }),
          createElement(DialogFooter, {
            footnote: "언제든 다시 들어올 수 있어요.",
            footnoteIcon: createElement(Power, { "aria-hidden": "true" }),
            cancelLabel: "취소",
            onCancel: () => setOpen(false),
            primaryLabel: "채널 나가기",
            primaryTone: "destructive",
            onPrimary: () => setOpen(false),
          })
        )
      );
    }

    try {
      mount(createElement(Harness));
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.querySelectorAll("[data-dialog-close]").length).toBe(0);

      const cancel = dialog?.querySelector("[data-dialog-cancel]") as HTMLButtonElement | null;
      const primary = dialog?.querySelector("[data-dialog-primary]") as HTMLButtonElement | null;
      expect(cancel).not.toBeNull();
      expect(primary).not.toBeNull();
      expect(cancel?.className).toContain("bg-control");
      expect(primary?.className).toContain("bg-danger-fill");
      const footnote = dialog?.querySelector("[data-dialog-footnote]");
      expect(footnote?.className).toContain("text-meta");
      expect(footnote?.querySelector("svg")).not.toBeNull();

      await vi.waitFor(() => expect(document.activeElement).toBe(cancel));

      act(() => cancel?.click());
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    } finally {
      opener.remove();
    }
  });

  it("DialogBody(Q10): 감지점 2개와 dialog-scroll-edge가 4상태(0/0 · 0/1 · 1/1 · 1/0)를 정확히 반영한다", async () => {
    expect(computeDialogScrollEdges({ scrollTop: 0, clientHeight: 300, scrollHeight: 240 })).toEqual(
      { top: false, bottom: false }
    );
    expect(computeDialogScrollEdges({ scrollTop: 0, clientHeight: 300, scrollHeight: 600 })).toEqual(
      { top: false, bottom: true }
    );
    expect(computeDialogScrollEdges({ scrollTop: 150, clientHeight: 300, scrollHeight: 600 })).toEqual(
      { top: true, bottom: true }
    );
    expect(computeDialogScrollEdges({ scrollTop: 300, clientHeight: 300, scrollHeight: 600 })).toEqual(
      { top: true, bottom: false }
    );

    let observerCallback: IntersectionObserverCallback | null = null;
    const observed: Element[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          observerCallback = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
      }
    );

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, { title: "긴 내용" }),
          createElement(DialogBody, null, createElement("p", null, "본문")),
          createElement(DialogFooter, { cancelLabel: "취소" })
        )
      )
    );

    const body = document.querySelector("[data-dialog-body]") as HTMLElement;
    const scrollport = document.querySelector("[data-dialog-scrollport]") as HTMLElement;
    const topSentinel = body.querySelector('[data-dialog-sentinel="top"]') as HTMLElement;
    const bottomSentinel = body.querySelector('[data-dialog-sentinel="bottom"]') as HTMLElement;

    expect(body.className).toContain("dialog-scroll-edge");
    expect(body.className).toContain("pt-4");
    expect(scrollport.className).toContain("px-6");
    expect(scrollport.className).toContain("pb-1");
    expect(body.className).toContain("-mb-1");
    expect(scrollport.className).toContain("focus-visible:focus-ring");
    expect(observed).toEqual([topSentinel, bottomSentinel]);

    const fireIO = (topVisible: boolean, bottomVisible: boolean) => {
      act(() => {
        observerCallback?.(
          [
            {
              target: topSentinel,
              isIntersecting: topVisible,
            } as unknown as IntersectionObserverEntry,
            {
              target: bottomSentinel,
              isIntersecting: bottomVisible,
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver
        );
      });
    };

    // 1) 넘침 없음: 0/0 — 넘치지 않을 때는 불필요한 Tab 정류장을 만들지 않는다
    fireIO(true, true);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["false", "false"]);
    expect(scrollport.hasAttribute("tabindex")).toBe(false);
    expect(scrollport.hasAttribute("role")).toBe(false);

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const dialogTitleId = dialog.getAttribute("aria-labelledby");
    expect(dialogTitleId).toBeTruthy();

    // 2) 맨 위: 0/1 — 넘치면 WebKit에서도 Tab으로 닿도록 tabIndex=0 + role=region + 접근 이름 부여 (#7486 r2 M2)
    fireIO(true, false);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["false", "true"]);
    expect(scrollport.getAttribute("tabindex")).toBe("0");
    expect(scrollport.getAttribute("role")).toBe("region");
    expect(scrollport.getAttribute("aria-labelledby")).toBe(dialogTitleId);
    expect(document.getElementById(scrollport.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("긴 내용");

    // 3) 중간: 1/1
    fireIO(false, false);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["true", "true"]);
    expect(scrollport.getAttribute("tabindex")).toBe("0");
    // 4) 맨 아래: 1/0
    fireIO(false, true);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["true", "false"]);
    expect(scrollport.getAttribute("tabindex")).toBe("0");

    // CSS 규칙 자체가 절대 위치 가상 요소라 머리·발 위치 변화 0px이고, 스크롤 칸은 집 초점 고리를 쓴다
    const css = await compileTokensCss([
      "dialog-scroll-edge",
      "dialog-panel",
      "dialog-panel-width",
      "dialog-facts-grid",
      "focus-visible:focus-ring",
    ]);
    expect(css).toContain("position: absolute");
    expect(css).toContain("background-color: var(--line)");
    expect(css).toContain("calc(100% - var(--spacing-4) * 2)");
    expect(css).toContain("var(--spacing-dialog-fact-min)");
    expect(css).toMatch(/outline:\s*2px solid var\(--focus-ring-ink,\s*var\(--accent\)\)/);
    expect(css).toMatch(/outline-offset:\s*var\(--focus-ring-offset,\s*-2px\)/);
  });

  it("DialogHeader 긴 이름 · 320 · 390 · 큰 글자: 제목을 자르지 않고 줄바꿈하며, 머리가 높아져도 몸이 스크롤된다 (#7486 r1 H1)", async () => {
    const cases = [
      {
        label: "긴 한국어·영어 혼합 이름 + 320 + 크게",
        viewport: 320,
        fontSize: "larger" as const,
        title:
          "알렉산드라 몽고메리-김 (Alexandria Montgomery-Kim) 님을 워크스페이스에서 내보낼까요?",
        mustKeepVerb: "내보낼까요?",
      },
      {
        label: "긴 영어 에이전트 이름 + 390 + 크게",
        viewport: 390,
        fontSize: "larger" as const,
        title: "Allow team memory for External Analysis & Operations Assistant?",
        mustKeepVerb: "Assistant?",
      },
      {
        label: "긴 한국어 이름 + 390 + 기본",
        viewport: 390,
        fontSize: "default" as const,
        title: "한지후 님을 워크스페이스에서 내보낼까요?",
        mustKeepVerb: "내보낼까요?",
      },
    ];

    const previousFontSize = document.documentElement.dataset.fontSize;
    try {
      for (const sample of cases) {
        if (sample.fontSize === "larger") {
          document.documentElement.dataset.fontSize = "larger";
        } else {
          delete document.documentElement.dataset.fontSize;
        }

        if (mountedRoot) act(() => mountedRoot?.unmount());
        mountedRoot = null;
        mountedHost?.remove();
        mountedHost = null;

        mount(
          createElement(
            Dialog,
            { open: true },
            createElement(
              DialogContent,
              null,
              createElement(DialogHeader, {
                title: sample.title,
                description: "이 작업은 즉시 적용돼요.",
                showClose: true,
              }),
              createElement(
                DialogBody,
                null,
                createElement("p", null, "긴 본문 내용이 들어가는 스크롤 영역이에요.")
              ),
              createElement(DialogFooter, {
                cancelLabel: "취소",
                primaryLabel: "내보내기",
                primaryTone: "destructive",
              })
            )
          )
        );

        const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
        const header = dialog.querySelector("[data-dialog-header]") as HTMLElement;
        const body = dialog.querySelector("[data-dialog-body]") as HTMLElement;
        const scrollport = dialog.querySelector("[data-dialog-scrollport]") as HTMLElement;
        const footer = dialog.querySelector("[data-dialog-footer]") as HTMLElement;
        const titleEl = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "") as HTMLElement;

        // 1) 전문 유지 + 자르기 클래스 금지 + 줄바꿈 클래스 필수
        expect(titleEl.textContent, sample.label).toBe(sample.title);
        expect(titleEl.textContent, sample.label).toContain(sample.mustKeepVerb);
        const titleClasses = titleEl.className.split(/\s+/);
        expect(titleClasses, sample.label).toContain("break-keep");
        expect(titleClasses, sample.label).toContain("[overflow-wrap:anywhere]");
        expect(titleClasses.some((c) => c.startsWith("line-clamp-")), sample.label).toBe(false);
        expect(titleClasses, sample.label).not.toContain("truncate");
        expect(titleClasses, sample.label).not.toContain("overflow-hidden");

        // 2) 실제 컴파일된 CSS에서 제목 클래스의 선언만 읽어 word-break: keep-all · overflow-wrap: anywhere, 자르기 선언 0 확인
        const titleCss = await compileTokensCss(titleClasses);
        const titleDecls = titleClasses.flatMap((cls) => {
          const cssSelector = `.${cls.replace(/[[\]:/]/g, "\\$&")}`;
          const pattern = cssSelector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const block = new RegExp(`${pattern}\\s*\\{([^}]*)\\}`).exec(titleCss);
          if (!block) return [];
          return [...block[1].matchAll(/([a-z-]+):\s*([^;]+);/g)].map((m) => ({
            prop: m[1],
            value: m[2].trim(),
          }));
        });
        expect(titleDecls, sample.label).toContainEqual({ prop: "word-break", value: "keep-all" });
        expect(titleDecls, sample.label).toContainEqual({ prop: "overflow-wrap", value: "anywhere" });
        expect(
          titleDecls.filter((d) =>
            ["-webkit-line-clamp", "line-clamp", "text-overflow", "overflow"].includes(d.prop)
          ),
          sample.label
        ).toEqual([]);

        // 3) 머리 높이가 늘어도(여러 줄·큰 글자) 판은 max-block-size 안에 있고 몸이 축소·스크롤된다
        expect(dialog.className, sample.label).toContain("dialog-panel");
        expect(dialog.className, sample.label).toContain("flex-col");
        expect(header.className, sample.label).toContain("shrink-0");
        expect(footer.className, sample.label).toContain("shrink-0");
        expect(body.className, sample.label).toContain("min-h-0");
        expect(body.className, sample.label).toContain("flex-1");
        expect(scrollport.className, sample.label).toContain("min-h-0");
        expect(scrollport.className, sample.label).toContain("flex-1");
        expect(scrollport.className, sample.label).toContain("overflow-y-auto");

        // 320·390 짧은 화면 + 큰 글자로 머리가 4줄(약 196px)까지 커져 몸 높이가 줄어도 스크롤이 작동한다
        const panelCap = sample.viewport === 320 ? 416 : 536;
        const headerHeight = sample.fontSize === "larger" ? 196 : 132;
        const footerHeight = 112;
        const bodyClientHeight = panelCap - headerHeight - footerHeight;
        const contentHeight = 420;
        expect(bodyClientHeight, sample.label).toBeGreaterThan(0);
        expect(
          computeDialogScrollEdges({ scrollTop: 0, clientHeight: bodyClientHeight, scrollHeight: contentHeight }),
          sample.label
        ).toEqual({ top: false, bottom: true });
        expect(
          computeDialogScrollEdges({
            scrollTop: Math.floor((contentHeight - bodyClientHeight) / 2),
            clientHeight: bodyClientHeight,
            scrollHeight: contentHeight,
          }),
          sample.label
        ).toEqual({ top: true, bottom: true });
        expect(
          computeDialogScrollEdges({
            scrollTop: contentHeight - bodyClientHeight,
            clientHeight: bodyClientHeight,
            scrollHeight: contentHeight,
          }),
          sample.label
        ).toEqual({ top: true, bottom: false });
      }
    } finally {
      if (previousFontSize === undefined) {
        delete document.documentElement.dataset.fontSize;
      } else {
        document.documentElement.dataset.fontSize = previousFontSize;
      }
    }
  });

  it("DialogBody(r2 M2): 명시 scrollLabel을 주면 넘치는 스크롤 칸이 aria-label로 접근 이름을 갖고, 넘치지 않으면 tabIndex를 걷는다", () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, { title: "권한 상세" }),
          createElement(DialogBody, { scrollLabel: "권한 세부 내용" }, createElement("p", null, "긴 본문")),
          createElement(DialogFooter, { cancelLabel: "취소" })
        )
      )
    );

    const scrollport = document.querySelector("[data-dialog-scrollport]") as HTMLElement;
    const currentClientHeight = 180;
    let currentScrollHeight = 420;
    Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => currentClientHeight });
    Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => currentScrollHeight });

    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(scrollport.getAttribute("tabindex")).toBe("0");
    expect(scrollport.getAttribute("role")).toBe("region");
    expect(scrollport.getAttribute("aria-label")).toBe("권한 세부 내용");
    expect(scrollport.hasAttribute("aria-labelledby")).toBe(false);

    // 내용이 줄어 넘침이 없어지면 Tab 정류장과 region 역할을 걷는다
    currentScrollHeight = 160;
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(scrollport.hasAttribute("tabindex")).toBe(false);
    expect(scrollport.hasAttribute("role")).toBe(false);
    expect(scrollport.hasAttribute("aria-label")).toBe(false);
  });

  it("좁은 폭(320) · 크게 글자 · 아주 긴 영어 제목(r2 M6): 본문 최소 높이(120px) 아래로 눌리면 머리도 스크롤 영역으로 들어가고 발은 판 안에 남는다", async () => {
    expect(DIALOG_BODY_MIN_HEIGHT_PX).toBe(120);

    // 순수 계산 경계: 320×568 크게 긴 영어 제목(r2 실측: 판 504, 머리 241, 발 252, 본문 420, pt 16)
    expect(
      shouldScrollDialogHeader({
        panelHeight: 504,
        headerHeight: 241,
        bodyContentHeight: 420,
        footerHeight: 252,
        bodyPaddingTop: 16,
      })
    ).toBe(true);
    // 본문 없는 확인 창에서도 루트 20px 긴 제목(머리 450 + 발 86 > 판 504)이면 머리 스크롤로 발이 판 안에 남는다
    expect(
      shouldScrollDialogHeader({
        panelHeight: 504,
        headerHeight: 450,
        bodyContentHeight: 0,
        footerHeight: 86,
      })
    ).toBe(true);
    // 정확히 120px 확보되면 일반 본문 스크롤 유지, 118px로 내려가면 머리 스크롤 전환
    expect(
      shouldScrollDialogHeader({
        panelHeight: 504,
        headerHeight: 160,
        bodyContentHeight: 420,
        footerHeight: 208,
        bodyPaddingTop: 16,
      })
    ).toBe(false);
    expect(
      shouldScrollDialogHeader({
        panelHeight: 504,
        headerHeight: 162,
        bodyContentHeight: 420,
        footerHeight: 208,
        bodyPaddingTop: 16,
      })
    ).toBe(true);
    // 짧은 본문(60px)이 충분히 들어가면 불필요하게 전환하지 않는다
    expect(
      shouldScrollDialogHeader({
        panelHeight: 286,
        headerHeight: 92,
        bodyContentHeight: 60,
        footerHeight: 86,
        bodyPaddingTop: 16,
      })
    ).toBe(false);

    // 실제 DialogContent + ResizeObserver 전환 검증
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, {
            title:
              "Allow team memory for External Analysis & Cross-Workspace Operations Assistant with Extended Audit Logging?",
            description: "This agent runs outside the server.",
          }),
          createElement(
            DialogBody,
            null,
            createElement("p", null, "Long body content with facts and groups.")
          ),
          createElement(DialogFooter, {
            footnote: "You can turn this off at any time in workspace memory settings.",
            cancelLabel: "Cancel",
            primaryLabel: "Confirm and turn on",
          })
        )
      )
    );

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const header = dialog.querySelector("[data-dialog-header]") as HTMLElement;
    const body = dialog.querySelector("[data-dialog-body]") as HTMLElement;
    const bodyContent = dialog.querySelector("[data-dialog-body-content]") as HTMLElement;
    const scrollport = dialog.querySelector("[data-dialog-scrollport]") as HTMLElement;
    const footer = dialog.querySelector("[data-dialog-footer]") as HTMLElement;

    let metrics = { panel: 504, header: 241, bodyContent: 420, footer: 252, scrollHeight: 420, scrollClient: 0 };
    Object.defineProperty(dialog, "clientHeight", { configurable: true, get: () => metrics.panel });
    Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => metrics.scrollClient });
    Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => metrics.scrollHeight });
    vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.header }) as DOMRect);
    vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.bodyContent }) as DOMRect);
    vi.spyOn(footer, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.footer }) as DOMRect);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el) =>
        ({
          paddingTop: el === body ? "16px" : "0px",
          getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
        }) as unknown as CSSStyleDeclaration
    );

    // 320×568 크게: 머리 241 + 발 252 + pt 16 → 본문 공간 < 120 → 머리 스크롤 모드로 전환
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(dialog.getAttribute("data-dialog-header-scroll")).toBe("true");
    expect(dialog.getAttribute("tabindex")).toBe("0");
    expect(dialog.className).toContain("dialog-panel-header-scroll");
    expect(dialog.className).toContain("focus-visible:focus-ring");
    // 판 자체가 단일 스크롤 영역이 되므로 안쪽 scrollport는 이중 정류장이 되지 않는다
    expect(scrollport.hasAttribute("tabindex")).toBe(false);

    // 컴파일된 CSS가 머리+본문 단일 스크롤, 본문 최소 높이(120px), 발 sticky 고정을 선언한다
    const compiled = await compileTokensCss(["dialog-panel-header-scroll"]);
    expect(compiled).toContain('[data-dialog-header-scroll="true"]');
    expect(compiled).toContain("overflow-y: auto");
    expect(compiled).toContain("min-block-size: min(var(--spacing-dialog-body-min), 100%)");
    expect(compiled).toContain("overflow-y: visible");
    expect(compiled).toContain("position: sticky");
    expect(compiled).toContain("inset-block-end: 0");

    // 1280×800으로 넓어지면 일반 본문 스크롤로 복귀하고 scrollport가 키보드 정류장을 되찾는다
    metrics = { panel: 736, header: 92, bodyContent: 420, footer: 86, scrollHeight: 420, scrollClient: 360 };
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(dialog.getAttribute("data-dialog-header-scroll")).toBeNull();
    expect(dialog.getAttribute("tabindex")).toBe("-1");
    expect(scrollport.getAttribute("tabindex")).toBe("0");
    expect(scrollport.getAttribute("role")).toBe("region");
  });

  it("DialogContent(headerScroll): 검색 줄·오프라인 띠 같은 고정 형제 높이까지 빼서 본문 바닥(120px)을 판정하고 data-dialog-body-shell의 잘림을 푼다", async () => {
    // 머리+발만 빼면 140px(>=120px)이라 전환되지 않지만, 검색 줄(56px)을 빼면 84px(<120px)이라 머리 스크롤로 전환된다.
    expect(
      shouldScrollDialogHeader({
        panelHeight: 340,
        headerHeight: 108,
        footerHeight: 76,
        bodyPaddingTop: 16,
        bodyContentHeight: 960,
      })
    ).toBe(false);
    expect(
      shouldScrollDialogHeader({
        panelHeight: 340,
        headerHeight: 108,
        extraChromeHeight: 56,
        footerHeight: 76,
        bodyPaddingTop: 16,
        bodyContentHeight: 960,
      })
    ).toBe(true);

    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, { title: "채널 둘러보기", description: "공개 채널을 찾아요." }),
          createElement("div", { "data-testid": "search-chrome", className: "shrink-0 px-6 pt-4" }, "검색"),
          createElement(
            "div",
            { "data-dialog-body-shell": "", className: "flex h-pane min-h-0 flex-col overflow-hidden" },
            createElement("div", { "data-testid": "offline-chrome", className: "mt-4 shrink-0 px-6" }, "오프라인"),
            createElement(DialogBody, null, createElement("p", null, "긴 채널 목록"))
          ),
          createElement(DialogFooter, { cancelLabel: "닫기" })
        )
      )
    );

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const header = dialog.querySelector("[data-dialog-header]") as HTMLElement;
    const searchChrome = dialog.querySelector('[data-testid="search-chrome"]') as HTMLElement;
    const offlineChrome = dialog.querySelector('[data-testid="offline-chrome"]') as HTMLElement;
    const body = dialog.querySelector("[data-dialog-body]") as HTMLElement;
    const bodyContent = dialog.querySelector("[data-dialog-body-content]") as HTMLElement;
    const footer = dialog.querySelector("[data-dialog-footer]") as HTMLElement;

    let metrics = { panel: 380, header: 108, search: 56, offline: 40, offlineMarginTop: 16, bodyContent: 960, footer: 76 };
    Object.defineProperty(dialog, "clientHeight", { configurable: true, get: () => metrics.panel });
    vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.header }) as DOMRect);
    vi.spyOn(searchChrome, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.search }) as DOMRect);
    vi.spyOn(offlineChrome, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.offline }) as DOMRect);
    vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.bodyContent }) as DOMRect);
    vi.spyOn(footer, "getBoundingClientRect").mockImplementation(() => ({ height: metrics.footer }) as DOMRect);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el) =>
        ({
          display: "flex",
          position: "static",
          paddingTop: el === body ? "16px" : "0px",
          marginTop: el === offlineChrome ? `${metrics.offlineMarginTop}px` : "0px",
          marginBottom: "0px",
          getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
        }) as unknown as CSSStyleDeclaration
    );

    // 380 - 108 - 76 - 16 = 180(>=120)이지만 검색(56) + 오프라인(40+16) = 112를 빼면 68(<120) → 머리 스크롤 전환
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(dialog.getAttribute("data-dialog-header-scroll")).toBe("true");

    // 컴파일된 CSS가 [data-dialog-body-shell]의 고정 높이와 overflow-hidden을 풀어 바깥 창 스크롤에서 잘리지 않게 한다
    const compiled = await compileTokensCss(["dialog-panel-header-scroll"]);
    expect(compiled).toContain("[data-dialog-body-shell]");
    expect(compiled).toContain("block-size: auto");
    expect(compiled).toContain("overflow: visible");

    // 창이 커지면(700) 일반 본문 스크롤로 복귀한다
    metrics = { ...metrics, panel: 700 };
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(dialog.getAttribute("data-dialog-header-scroll")).toBeNull();
  });

  it("DialogContent(headerScroll r2 M1): 바깥 판 스크롤 선 4상태를 감지하고 고정 발에 가린 초점을 자동 노출하며 발 없는 창·창 확대 복귀도 동작한다", async () => {
    // 순수 계산: 고정 발 위/판 위/이미 보임/발 없음/너무 큰 대상
    expect(
      computeHeaderScrollFocusDelta({
        panelTop: 32,
        panelBottom: 372,
        footerTop: 296,
        targetTop: 270,
        targetBottom: 304,
      })
    ).toBe(16);
    expect(
      computeHeaderScrollFocusDelta({
        panelTop: 32,
        panelBottom: 372,
        footerTop: 296,
        targetTop: 18,
        targetBottom: 52,
      })
    ).toBe(-22);
    expect(
      computeHeaderScrollFocusDelta({
        panelTop: 32,
        panelBottom: 372,
        footerTop: 296,
        targetTop: 120,
        targetBottom: 154,
      })
    ).toBe(0);
    expect(
      computeHeaderScrollFocusDelta({
        panelTop: 32,
        panelBottom: 372,
        footerTop: null,
        targetTop: 350,
        targetBottom: 384,
      })
    ).toBe(20);
    // visibleHeight(264)보다 큰 대상이 아래로 넘쳐도 위쪽을 판 위로 더 밀어내지 않는다
    expect(
      computeHeaderScrollFocusDelta({
        panelTop: 32,
        panelBottom: 372,
        footerTop: 296,
        targetTop: 20,
        targetBottom: 320,
      })
    ).toBe(0);

    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, { title: "낮은 창 스크롤 선", description: "바깥 판이 굴러간다." }),
          createElement(
            DialogBody,
            null,
            createElement("button", { type: "button", "data-testid": "row-top" }, "첫 줄"),
            createElement("button", { type: "button", "data-testid": "row-bottom" }, "끝 줄")
          ),
          createElement(DialogFooter, { cancelLabel: "닫기", cancelTestId: "dlg-footer-close" })
        )
      )
    );

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const header = dialog.querySelector("[data-dialog-header]") as HTMLElement;
    const body = dialog.querySelector("[data-dialog-body]") as HTMLElement;
    const bodyContent = dialog.querySelector("[data-dialog-body-content]") as HTMLElement;
    const scrollport = dialog.querySelector("[data-dialog-scrollport]") as HTMLElement;
    const footer = dialog.querySelector("[data-dialog-footer]") as HTMLElement;
    const rowTop = dialog.querySelector('[data-testid="row-top"]') as HTMLButtonElement;
    const rowBottom = dialog.querySelector('[data-testid="row-bottom"]') as HTMLButtonElement;
    const footerClose = dialog.querySelector('[data-testid="dlg-footer-close"]') as HTMLButtonElement;

    let panelHeight = 300;
    const panelScrollHeight = 1200;
    let panelScrollTop = 0;
    let innerScrollHeight = 1200;
    let innerClientHeight = 1200;
    Object.defineProperty(dialog, "clientHeight", { configurable: true, get: () => panelHeight });
    Object.defineProperty(dialog, "scrollHeight", { configurable: true, get: () => panelScrollHeight });
    Object.defineProperty(dialog, "scrollTop", {
      configurable: true,
      get: () => panelScrollTop,
      set: (v: number) => {
        panelScrollTop = v;
      },
    });
    // 안쪽 scrollport는 headerScroll 시 자연 높이로 펼쳐져 내부 넘침이 0이다.
    Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => innerClientHeight });
    Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => innerScrollHeight });
    vi.spyOn(dialog, "getBoundingClientRect").mockImplementation(
      () => ({ top: 32, bottom: 32 + panelHeight, height: panelHeight, width: 358 }) as DOMRect
    );
    vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: 112 }) as DOMRect);
    vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: 960 }) as DOMRect);
    vi.spyOn(footer, "getBoundingClientRect").mockImplementation(
      () => ({ top: 32 + panelHeight - 76, bottom: 32 + panelHeight, height: 76, width: 358 }) as DOMRect
    );
    // 각 행의 화면 위치는 panelScrollTop 이동에 따라 실제로 위아래로 움직인다.
    vi.spyOn(rowTop, "getBoundingClientRect").mockImplementation(
      () => ({ top: 160 - panelScrollTop, bottom: 194 - panelScrollTop, height: 34, width: 310 }) as DOMRect
    );
    vi.spyOn(rowBottom, "getBoundingClientRect").mockImplementation(
      () => ({ top: 270 - panelScrollTop, bottom: 304 - panelScrollTop, height: 34, width: 310 }) as DOMRect
    );
    vi.spyOn(footerClose, "getBoundingClientRect").mockImplementation(
      () => ({ top: 32 + panelHeight - 58, bottom: 32 + panelHeight - 24, height: 34, width: 72 }) as DOMRect
    );
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el) =>
        ({
          display: "flex",
          position: "static",
          paddingTop: el === body ? "16px" : "0px",
          marginTop: "0px",
          marginBottom: "0px",
          getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
        }) as unknown as CSSStyleDeclaration
    );

    // 300 - 112 - 76 - 16 = 96(<120) → 머리 스크롤 전환. 맨 위에서는 아래 선만 켜진다(0/1).
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(dialog.getAttribute("data-dialog-header-scroll")).toBe("true");
    expect(dialog.getAttribute("data-scroll-top")).toBe("false");
    expect(dialog.getAttribute("data-scroll-bottom")).toBe("true");
    expect(body.getAttribute("data-scroll-top")).toBe("false");
    expect(body.getAttribute("data-scroll-bottom")).toBe("true");

    // 고정 발(top=256)에 가린 행(top=270, bottom=304)으로 초점이 가면 바깥 판이 자동 스크롤해 발 위로 드러낸다.
    act(() => {
      rowBottom.focus();
    });
    const footerTop = footer.getBoundingClientRect().top;
    expect(panelScrollTop).toBeGreaterThan(0);
    expect(rowBottom.getBoundingClientRect().bottom).toBeLessThanOrEqual(footerTop - 8);
    expect(dialog.getAttribute("data-scroll-top")).toBe("true");
    expect(dialog.getAttribute("data-scroll-bottom")).toBe("true");
    expect(body.getAttribute("data-scroll-top")).toBe("true");
    expect(body.getAttribute("data-scroll-bottom")).toBe("true");

    // 휠·터치로 중간(400)과 끝(900)까지 스크롤하면 위·아래 선이 1/1 → 1/0으로 바뀐다.
    panelScrollTop = 400;
    act(() => {
      dialog.dispatchEvent(new Event("scroll"));
    });
    expect(dialog.getAttribute("data-scroll-top")).toBe("true");
    expect(dialog.getAttribute("data-scroll-bottom")).toBe("true");

    // 고정 발 안의 닫기 단추로 초점이 가도 본문 스크롤이 튀지 않는다.
    act(() => {
      footerClose.focus();
    });
    expect(panelScrollTop).toBe(400);

    // 위쪽 잘린 행으로 초점이 돌아오면 바깥 판이 위로 스크롤해 판 상단 아래로 드러낸다.
    act(() => {
      rowTop.focus();
    });
    expect(rowTop.getBoundingClientRect().top).toBeGreaterThanOrEqual(dialog.getBoundingClientRect().top + 8);

    // 맨 끝(scrollTop = 900)에서는 위 선만 켜지고 아래 선은 꺼진다(1/0).
    panelScrollTop = panelScrollHeight - panelHeight;
    act(() => {
      dialog.dispatchEvent(new Event("scroll"));
    });
    expect(dialog.getAttribute("data-scroll-top")).toBe("true");
    expect(dialog.getAttribute("data-scroll-bottom")).toBe("false");
    expect(body.getAttribute("data-scroll-top")).toBe("true");
    expect(body.getAttribute("data-scroll-bottom")).toBe("false");

    // 컴파일된 CSS가 바깥 판 상단 선, 고정 발 위 선, 발 없는 창 하단 선, 발 scroll-padding, 안쪽 선 중복 숨김을 선언한다.
    const compiled = await compileTokensCss(["dialog-panel-header-scroll", "dialog-scroll-edge"]);
    expect(compiled).toContain("scroll-padding-block-end:");
    expect(compiled).toContain("scroll-padding-block-start:");
    expect(compiled).toContain('[data-scroll-top="true"]::before');
    expect(compiled).toContain('[data-scroll-bottom="true"] [data-dialog-footer]::before');
    expect(compiled).toContain(":not(:has([data-dialog-footer]))::after");
    expect(compiled).toMatch(
      /\[data-dialog-body\][\s\S]*?&::before,\s*&::after\s*\{\s*opacity:\s*0;\s*\}/
    );

    // 창이 커지면(720) 바깥 판 스크롤이 0으로 복귀하고 안쪽 scrollport가 다시 선을 감지한다.
    panelHeight = 720;
    innerClientHeight = 360;
    innerScrollHeight = 960;
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(dialog.getAttribute("data-dialog-header-scroll")).toBeNull();
    expect(dialog.getAttribute("data-scroll-top")).toBeNull();
    expect(dialog.getAttribute("data-scroll-bottom")).toBeNull();
    expect(panelScrollTop).toBe(0);
    expect(body.getAttribute("data-scroll-top")).toBe("false");
    expect(body.getAttribute("data-scroll-bottom")).toBe("true");

    // 발 없는 보기 창(예: 새 DM · 채널 주제)도 바깥 판 스크롤 선과 판 하단 기준 초점 노출이 동작한다.
    if (mountedRoot) act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    mountedHost = null;
    resizeCallbacks.length = 0;

    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, { title: "발 없는 보기 창", showClose: true }),
          createElement(
            DialogBody,
            null,
            createElement("button", { type: "button", "data-testid": "no-footer-row" }, "아래 줄")
          )
        )
      )
    );

    const viewDialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const viewHeader = viewDialog.querySelector("[data-dialog-header]") as HTMLElement;
    const viewBody = viewDialog.querySelector("[data-dialog-body]") as HTMLElement;
    const viewBodyContent = viewDialog.querySelector("[data-dialog-body-content]") as HTMLElement;
    const viewRow = viewDialog.querySelector('[data-testid="no-footer-row"]') as HTMLButtonElement;
    let viewScrollTop = 0;
    Object.defineProperty(viewDialog, "clientHeight", { configurable: true, get: () => 220 });
    Object.defineProperty(viewDialog, "scrollHeight", { configurable: true, get: () => 780 });
    Object.defineProperty(viewDialog, "scrollTop", {
      configurable: true,
      get: () => viewScrollTop,
      set: (v: number) => {
        viewScrollTop = v;
      },
    });
    vi.spyOn(viewDialog, "getBoundingClientRect").mockImplementation(
      () => ({ top: 32, bottom: 252, height: 220, width: 358 }) as DOMRect
    );
    vi.spyOn(viewHeader, "getBoundingClientRect").mockImplementation(() => ({ height: 112 }) as DOMRect);
    vi.spyOn(viewBodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: 640 }) as DOMRect);
    vi.spyOn(viewRow, "getBoundingClientRect").mockImplementation(
      () => ({ top: 240 - viewScrollTop, bottom: 274 - viewScrollTop, height: 34, width: 310 }) as DOMRect
    );
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el) =>
        ({
          display: "flex",
          position: "static",
          paddingTop: el === viewBody ? "16px" : "0px",
          marginTop: "0px",
          marginBottom: "0px",
          getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
        }) as unknown as CSSStyleDeclaration
    );

    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(viewDialog.querySelector("[data-dialog-footer]")).toBeNull();
    expect(viewDialog.getAttribute("data-dialog-header-scroll")).toBe("true");
    expect(viewDialog.getAttribute("data-scroll-top")).toBe("false");
    expect(viewDialog.getAttribute("data-scroll-bottom")).toBe("true");

    act(() => {
      viewRow.focus();
    });
    expect(viewScrollTop).toBeGreaterThan(0);
    expect(viewRow.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewDialog.getBoundingClientRect().bottom - 8
    );
    expect(viewDialog.getAttribute("data-scroll-top")).toBe("true");
  });

  it("DialogContent는 headerScroll이 꺼져 있을 때도 Radix FocusScope 기본 tabindex=-1을 유지해 onOpenAutoFocus의 패널 직접 초점이 동작한다", () => {
    let contentNode: HTMLDivElement | null = null;
    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          {
            ref: (node: HTMLDivElement | null) => {
              contentNode = node;
            },
            onOpenAutoFocus: (event: Event) => {
              event.preventDefault();
              contentNode?.focus({ preventScroll: true });
            },
          },
          createElement(DialogTitle, null, "업데이트 소식"),
          createElement("button", { type: "button" }, "닫기")
        )
      )
    );
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(dialog);
  });

  it("DialogGroup · DialogFacts · DialogNote: bg-sheet + rounded-lg, 안쪽 그림자 0, 대기·모름 경고색, 회색 안내 상자 0", () => {
    mount(
      createElement(
        Dialog,
        { open: true },
        createElement(
          DialogContent,
          null,
          createElement(DialogHeader, { title: "묶음 시험" }),
          createElement(
            DialogBody,
            null,
            createElement(DialogFacts, {
              items: [
                {
                  icon: createElement(Hash, { "aria-hidden": "true" }),
                  label: "주인",
                  value: "지정 안 됨",
                  muted: true,
                },
                {
                  icon: createElement(Terminal, { "aria-hidden": "true" }),
                  label: "도구",
                  value: "Claude Code",
                },
              ],
            }),
            createElement(
              DialogGroup,
              { title: "켜면", summary: "2건" },
              createElement(DialogNote, { kind: "send" }, "기억 항목을 보내요."),
              createElement(DialogNote, { kind: "wait" }, "운영자 대기가 필요해요."),
              createElement(DialogNote, { kind: "unknown" }, "분류 확인 전이에요.")
            )
          ),
          createElement(DialogFooter, { cancelLabel: "취소" })
        )
      )
    );

    const facts = document.querySelector("[data-dialog-facts]") as HTMLElement;
    expect(facts.tagName).toBe("DL");
    expect(facts.className).toContain("bg-sheet");
    expect(facts.className).toContain("rounded-lg");
    expect(facts.className).toContain("dialog-facts-grid");
    expect(facts.className).not.toMatch(/\bshadow-/);

    const factItems = [...facts.querySelectorAll("[data-dialog-fact]")];
    expect(factItems.length).toBe(2);
    expect(factItems[1].className).toContain("p-3");
    expect(factItems[1].querySelector("dt")?.className).toContain("text-meta");
    expect(factItems[1].querySelector("dd")?.className).toContain("text-body");
    expect(factItems[1].querySelector("dd")?.className).toContain("font-medium");

    const group = document.querySelector("[data-dialog-group]") as HTMLElement;
    expect(group.className).toContain("gap-2");
    const well = group.querySelector("[data-dialog-well]") as HTMLElement;
    expect(well.className).toContain("bg-sheet");
    expect(well.className).toContain("rounded-lg");
    expect(well.className).toContain("divide-y");
    expect(well.className).toContain("divide-line");
    expect(well.className).not.toMatch(/\bshadow-/);

    const notes = [...well.querySelectorAll("[data-dialog-note]")] as HTMLElement[];
    expect(notes.length).toBe(3);
    expect(notes[0].dataset.dialogNoteTone).toBe("default");
    expect(notes[1].dataset.dialogNoteTone).toBe("warn");
    expect(notes[2].dataset.dialogNoteTone).toBe("warn");
    expect(notes[1].querySelector("[data-dialog-note-icon]")?.className).toContain("text-warn");
    expect(notes[2].querySelector("[data-dialog-note-icon]")?.className).toContain("text-warn");
    for (const note of notes) {
      expect(note.className).not.toContain("bg-surface-muted");
      expect(note.querySelector("[data-dialog-note-icon]")?.className).toContain("[&_svg]:size-4");
    }
  });

  it("일곱 언어 사전과 디자인 시스템 안내(README ⑥ 창 부품)가 새 키와 규격을 담고 있다", () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"];
    const requiredKeys = [
      "common.dialogGroup.whenEnabled",
      "common.dialogGroup.sends",
      "common.dialogGroup.write",
      "common.dialogScope.readChannels",
      "common.dialogScope.react",
      "common.dialogScope.summary",
      "common.dialogScope.unselected",
      "common.dialogGallery.heading",
    ];
    for (const locale of locales) {
      const catalog = JSON.parse(
        readFileSync(
          resolve(REPO_ROOT, `packages/momo-core/src/i18n/catalogs/${locale}/common.json`),
          "utf8"
        )
      ) as Record<string, string>;
      for (const key of requiredKeys) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
      const timelineCatalog = JSON.parse(
        readFileSync(
          resolve(REPO_ROOT, `packages/momo-core/src/i18n/catalogs/${locale}/timeline.json`),
          "utf8"
        )
      ) as Record<string, string>;
      expect(timelineCatalog["timeline.workRecord.kindRead"], `${locale}:timeline.workRecord.kindRead`).toBeTruthy();
    }

    const readme = readFileSync(resolve(REPO_ROOT, "docs/design-system/README.md"), "utf8");
    const confirmIdx = readme.indexOf("**⑤ 확인 창");
    const dialogPartsIdx = readme.indexOf("**⑥ 창 부품");
    expect(confirmIdx).toBeGreaterThan(-1);
    expect(dialogPartsIdx).toBeGreaterThan(confirmIdx);
    for (const name of [
      "DialogHeader",
      "DialogBody",
      "DialogFooter",
      "DialogGroup",
      "DialogFacts",
      "DialogNote",
      "ChannelMemberPanel",
      "dialog-panel-full",
      "dialog-panel-width",
      "dialog-panel-header-scroll",
      "--spacing-dialog-body-min",
      "tap-target",
      "focus-visible:focus-ring",
    ]) {
      expect(readme.slice(dialogPartsIdx)).toContain(name);
    }
    expect(readme.slice(dialogPartsIdx, readme.indexOf("**기계가 재는 것", dialogPartsIdx))).not.toContain(
      "line-clamp-2"
    );
  });
});

// -----------------------------------------------------------------------------
// 폭 · 여백 계산값 (#7486 r1 H1 · M4). className 포함 검사가 아니라 컴파일된 CSS의 캐스케이드를
// 읽어 뷰포트 폭마다 실제 폭과 좌우 여백을 센다. 가운데 창은 좁은 화면에서 양쪽 16px,
// 아래 시트(`left-0 max-w-none`)는 화면 폭 전체(오른쪽 여백 0)여야 한다.
// -----------------------------------------------------------------------------
describe("창 폭 · 여백 계산값", () => {
  const tokensCss = readFileSync(resolve(process.cwd(), "src/design/tokens.css"), "utf8");
  const px = (name: string): number => {
    const found = new RegExp(`--${name}:\\s*(\\d+)px`).exec(tokensCss);
    if (!found) throw new Error(`token --${name} not found`);
    return Number(found[1]);
  };

  /** 소스의 호출부 className 문자열(따옴표 안)을 클래스 목록으로 읽는다. */
  const classesAfter = (source: string, anchor: RegExp): string[] => {
    const found = anchor.exec(source);
    if (!found) throw new Error(`anchor not found: ${anchor}`);
    return found[1].split(/\s+/).filter(Boolean);
  };

  const declarationsOf = (css: string, className: string): Array<{ prop: string; value: string; at: number }> => {
    const cssSelector = `.${className.replace(/[[\]:/]/g, "\\$&")}`;
    const pattern = cssSelector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const block = new RegExp(`${pattern}\\s*\\{([^}]*)\\}`).exec(css);
    if (!block) return [];
    return [...block[1].matchAll(/([a-z-]+):\s*([^;]+);/g)].map((m) => ({
      prop: m[1],
      value: m[2].trim(),
      at: (block.index ?? 0) + (m.index ?? 0),
    }));
  };

  const evaluate = (expression: string, viewport: number): number => {
    const substituted = expression
      .replace(/var\(--spacing-(\d+)\)/g, (_, n: string) => String(px(`spacing-${n}`)))
      .replace(/var\(--spacing-([a-z][a-z-]*)\)/g, (_, name: string) => String(px(`spacing-${name}`)))
      .replace(/100%/g, String(viewport))
      .replace(/calc/g, "");
    if (!/^[\d\s+\-*/().]+$/.test(substituted)) throw new Error(`not evaluable: ${expression}`);
    return Function(`"use strict"; return (${substituted});`)() as number;
  };

  /** 같은 우선순위 유틸리티끼리는 CSS에서 나중에 나온 선언이 이긴다. */
  const winning = (css: string, classes: string[], props: string[]) => {
    const all = classes.flatMap((name) => declarationsOf(css, name)).filter((d) => props.includes(d.prop));
    return all.sort((a, b) => a.at - b.at).at(-1);
  };

  const geometry = (css: string, classes: string[], viewport: number) => {
    const width = winning(css, classes, ["width", "inline-size"]);
    const maxWidth = winning(css, classes, ["max-width", "max-inline-size"]);
    const left = winning(css, classes, ["left"]);
    if (!width || !left) throw new Error("width/left not resolved");
    const rawWidth = evaluate(width.value, viewport);
    const capped = maxWidth && maxWidth.value !== "none" ? Math.min(rawWidth, evaluate(maxWidth.value, viewport)) : rawWidth;
    const leftPx = left.value.includes("%") ? evaluate(left.value.replace("calc(1 / 2 * 100%)", "(1 / 2 * 100%)"), viewport) : evaluate(left.value, viewport);
    return { width: capped, left: leftPx };
  };

  const sheetSources = [
    ["MessageActions", "src/features/timeline/MessageActions.tsx", /<DialogContent[^>]*variant="sheet"[\s\S]*?className="([^"]*)"/],
    ["EmojiPickerDialog", "src/features/emoji/EmojiPickerDialog.tsx", /<DialogContent[^>]*variant="sheet"[\s\S]*?className="([^"]*)"/],
  ] as const;

  it("가운데 창: 좁은 화면 320 · 390 · 512+32에서 양쪽 16px, 넓은 화면은 512 상한", async () => {
    const base = DIALOG_CONTENT_VARIANT_CLASS.modal.split(/\s+/).filter(Boolean);
    const css = await compileTokensCss(base);
    for (const viewport of [320, 390, 544]) {
      const { width, left } = geometry(css, base, viewport);
      const gapLeft = left - width / 2; // left-1/2 + -translate-x-1/2
      const gapRight = viewport - (left + width / 2);
      expect(width).toBe(viewport - 32);
      expect([gapLeft, gapRight]).toEqual([16, 16]);
    }
    const wide = geometry(css, base, 1280);
    expect(wide.width).toBe(512);
    expect(1280 - wide.width).toBeGreaterThan(32 * 2);
  });

  it.each(sheetSources)("아래 시트 %s: variant=sheet로 dialog-panel-width가 아예 들어가지 않고 모든 좁은 화면 폭을 다 채운다", async (_name, file, anchor) => {
    const caller = classesAfter(readFileSync(resolve(process.cwd(), file), "utf8"), anchor);
    const merged = cn(DIALOG_CONTENT_VARIANT_CLASS.sheet, caller).split(/\s+/).filter(Boolean);
    expect(merged).toContain("sheet-panel");
    expect(merged).not.toContain("dialog-panel-width");
    expect(merged).not.toContain("max-w-pane-md");
    const css = await compileTokensCss(merged);
    for (const viewport of [320, 390, 428, 768]) {
      const { width, left } = geometry(css, merged, viewport);
      expect(left).toBe(0);
      expect(width).toBe(viewport);
      expect(viewport - (left + width)).toBe(0);
    }
  });

  it("전폭 창(variant=full): 320 · 390에서 화면 폭 전체, 넓은 화면은 512 상한 (#7627)", async () => {
    const fullClasses = DIALOG_CONTENT_VARIANT_CLASS.full.split(/\s+/).filter(Boolean);
    expect(fullClasses).toContain("dialog-panel-full");
    expect(fullClasses).not.toContain("dialog-panel-width");
    const css = await compileTokensCss(fullClasses);
    for (const viewport of [320, 390]) {
      const { width, left } = geometry(css, fullClasses, viewport);
      expect(width).toBe(viewport);
      expect(left - width / 2).toBe(0);
      expect(viewport - (left + width / 2)).toBe(0);
    }
    expect(geometry(css, fullClasses, 1280).width).toBe(512);
  });

  it("DialogContent variant 4종(modal · sheet · lightbox · full)은 배타적 클래스를 렌더한다 (#7627)", () => {
    const cases: Array<{
      variant?: DialogContentVariant;
      expectedAttr: DialogContentVariant;
      mustHave: string[];
      mustNotHave: string[];
    }> = [
      {
        variant: undefined,
        expectedAttr: "modal",
        mustHave: ["dialog-panel", "dialog-panel-width", "max-w-pane-md"],
        mustNotHave: ["sheet-panel", "lightbox-panel", "dialog-panel-full"],
      },
      {
        variant: "sheet",
        expectedAttr: "sheet",
        mustHave: ["dialog-panel", "sheet-panel", "safe-area-bottom", "origin-bottom", "bottom-0", "left-0", "max-w-none"],
        mustNotHave: ["dialog-panel-width", "lightbox-panel", "dialog-panel-full", "max-w-pane-md", "left-1/2", "-translate-x-1/2"],
      },
      {
        variant: "lightbox",
        expectedAttr: "lightbox",
        mustHave: ["lightbox-panel", "left-0", "top-0", "h-full", "max-w-none", "rounded-none", "border-0", "bg-transparent", "shadow-lg"],
        mustNotHave: ["dialog-panel", "dialog-panel-width", "sheet-panel", "dialog-panel-full", "max-w-pane-md", "dialog-panel-header-scroll"],
      },
      {
        variant: "full",
        expectedAttr: "full",
        mustHave: ["dialog-panel", "dialog-panel-full", "max-w-pane-md"],
        mustNotHave: ["dialog-panel-width", "sheet-panel", "lightbox-panel"],
      },
    ];

    for (const item of cases) {
      if (mountedRoot) act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;

      mount(
        createElement(
          Dialog,
          { open: true },
          createElement(
            DialogContent,
            item.variant ? { variant: item.variant } : {},
            createElement(DialogTitle, null, item.expectedAttr)
          )
        )
      );
      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      expect(dialog.getAttribute("data-dialog-variant")).toBe(item.expectedAttr);
      const classes = dialog.className.split(/\s+/).filter(Boolean);
      for (const cls of item.mustHave) {
        expect(classes, `${item.expectedAttr} must have ${cls}`).toContain(cls);
      }
      for (const cls of item.mustNotHave) {
        expect(classes, `${item.expectedAttr} must not have ${cls}`).not.toContain(cls);
      }
    }
  });

  it("채널 멤버 패널(옆 패널 예외): 320 · 390에서 화면 폭 전체, 넓은 화면은 512 상한", async () => {
    const memberPanel = classesAfter(
      readFileSync(resolve(process.cwd(), "src/features/channels/ChannelContextControls.tsx"), "utf8"),
      /className="(dialog-panel-full[^"]*)"/
    );
    const centerBase = DIALOG_CONTENT_VARIANT_CLASS.modal.split(/\s+/).filter(Boolean);
    const merged = cn(centerBase, memberPanel).split(/\s+/);
    expect(merged).not.toContain("dialog-panel-width");
    expect(merged).toContain("dialog-panel-full");
    const css = await compileTokensCss(merged);
    for (const viewport of [320, 390]) {
      const { width, left } = geometry(css, merged, viewport);
      expect(width).toBe(viewport);
      expect(left - width / 2).toBe(0);
      expect(viewport - (left + width / 2)).toBe(0);
    }
    expect(geometry(css, merged, 1280).width).toBe(512);
  });

  it("호출부가 w-* 폭 클래스를 넘기면 cn()이 dialog-panel-width를 교체해 폭이 조용히 사라지지 않는다 (#7486 r1 M4)", async () => {
    const overrides = [
      { className: "w-pane-sm", viewport: 1280, expectedWidth: px("spacing-pane-sm") },
      { className: "w-pane-md", viewport: 1280, expectedWidth: px("spacing-pane-md") },
      { className: "w-full", viewport: 390, expectedWidth: 390 },
    ];
    for (const { className, viewport, expectedWidth } of overrides) {
      if (mountedRoot) act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;

      mount(
        createElement(
          Dialog,
          { open: true },
          createElement(
            DialogContent,
            { className },
            createElement(DialogTitle, null, "폭 시험")
          )
        )
      );
      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      const classes = dialog.className.split(/\s+/);
      expect(classes, className).toContain("dialog-panel");
      expect(classes, className).toContain(className);
      expect(classes, className).not.toContain("dialog-panel-width");

      const css = await compileTokensCss(classes);
      expect(geometry(css, classes, viewport).width, className).toBe(expectedWidth);
    }
  });

  const readStaticStrings = (expr: ts.Expression): string[] => {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return [expr.text];
    }
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
      return readStaticStrings(expr.expression);
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return readStaticStrings(expr.right);
    }
    if (ts.isConditionalExpression(expr)) {
      return [...readStaticStrings(expr.whenTrue), ...readStaticStrings(expr.whenFalse)];
    }
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "cn") {
      return expr.arguments.flatMap((arg) => readStaticStrings(arg));
    }
    throw new Error(`DialogContent className expression must be statically readable: ${expr.getText()}`);
  };

  const readCallerDialogContent = (
    file: string,
    filter?: { testId?: string }
  ): { variant: DialogContentVariant; className: string | undefined; motion: string | undefined } => {
    const src = readFileSync(resolve(process.cwd(), file), "utf8");
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found: Array<{
      variant: DialogContentVariant;
      className: string | undefined;
      motion: string | undefined;
      testId: string | undefined;
    }> = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        ts.isIdentifier(node.tagName) &&
        node.tagName.text === "DialogContent"
      ) {
        let variant: DialogContentVariant = "modal";
        let className: string | undefined;
        let motion: string | undefined;
        let testId: string | undefined;
        for (const prop of node.attributes.properties) {
          if (ts.isJsxSpreadAttribute(prop)) {
            throw new Error(`${file}: DialogContent spread attribute cannot be verified statically`);
          }
          if (!ts.isIdentifier(prop.name)) continue;
          const attrName = prop.name.text;
          if (attrName === "variant" && prop.initializer) {
            if (ts.isStringLiteral(prop.initializer)) {
              variant = prop.initializer.text as DialogContentVariant;
            } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
              const values = readStaticStrings(prop.initializer.expression);
              if (values.length !== 1) throw new Error(`${file}: non-static variant`);
              variant = values[0] as DialogContentVariant;
            }
          }
          if (attrName === "className" && prop.initializer) {
            if (ts.isStringLiteral(prop.initializer)) {
              className = prop.initializer.text;
            } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
              className = readStaticStrings(prop.initializer.expression).join(" ");
            }
          }
          if (attrName === "motion" && prop.initializer) {
            if (ts.isStringLiteral(prop.initializer)) {
              motion = prop.initializer.text;
            } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
              motion = readStaticStrings(prop.initializer.expression).join(" ");
            }
          }
          if (attrName === "data-testid" && prop.initializer && ts.isStringLiteral(prop.initializer)) {
            testId = prop.initializer.text;
          }
        }
        found.push({ variant, className, motion, testId });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    const matched = filter?.testId ? found.filter((entry) => entry.testId === filter.testId) : found;
    expect(matched.length, `${file} must render exactly one matching DialogContent`).toBe(1);
    return matched[0]!;
  };

  it("전체 화면 뷰어(ImageLightbox · DecisionStage): variant=lightbox로 dialog-panel과 dialog-panel-width 없이 화면 전체(100dvh × 100%)를 채우고 shadow-lg를 유지한다 (#7486 r2 H1 · #7627)", async () => {
    const evaluateHeight = (expression: string, viewportHeight: number): number => {
      const substituted = expression
        .replace(/var\(--spacing-(\d+)\)/g, (_, n: string) => String(px(`spacing-${n}`)))
        .replace(/var\(--spacing-([a-z][a-z-]*)\)/g, (_, name: string) => String(px(`spacing-${name}`)))
        .replace(/100dvh/g, String(viewportHeight))
        .replace(/100%/g, String(viewportHeight))
        .replace(/calc/g, "");
      if (!/^[\d\s+\-*/().]+$/.test(substituted)) throw new Error(`not evaluable height: ${expression}`);
      return Function(`"use strict"; return (${substituted});`)() as number;
    };

    const fullViewportSources = [
      ["ImageLightbox", "src/features/attachments/ImageLightbox.tsx"],
      ["DecisionStage", "src/features/decisionStage/DecisionStage.tsx"],
    ] as const;

    for (const [name, file] of fullViewportSources) {
      const caller = readCallerDialogContent(file);
      expect(caller.variant, name).toBe("lightbox");

      if (mountedRoot) act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;

      mount(
        createElement(
          Dialog,
          { open: true },
          createElement(
            DialogContent,
            {
              variant: caller.variant,
              ...(caller.motion !== undefined ? { motion: caller.motion } : {}),
              ...(caller.className !== undefined ? { className: caller.className } : {}),
            },
            createElement(DialogTitle, null, name)
          )
        )
      );

      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      const merged = dialog.className.split(/\s+/).filter(Boolean);
      expect(dialog.getAttribute("data-dialog-variant"), name).toBe("lightbox");
      expect(merged, name).toContain("lightbox-panel");
      expect(merged, name).toContain("shadow-lg");
      expect(merged, name).not.toContain("dialog-panel");
      expect(merged, name).not.toContain("dialog-panel-width");
      expect(merged, name).not.toContain("max-w-pane-md");

      // dialog-panel을 같은 스타일시트에 함께 컴파일해 실제 번들과 같은 CSS 환경을 만든다.
      const css = await compileTokensCss([...merged, "dialog-panel", "dialog-panel-width"]);
      const heightDecl = winning(css, merged, ["height", "block-size"]);
      const maxHeightDecl = winning(css, merged, ["max-height", "max-block-size"]);
      const maxWidthDecl = winning(css, merged, ["max-width", "max-inline-size"]);
      expect(heightDecl, name).toBeTruthy();
      expect(maxHeightDecl?.value, name).toBe("100dvh");
      expect(maxWidthDecl?.value, name).toBe("none");

      for (const [vw, vh] of [
        [1280, 800],
        [390, 844],
      ] as const) {
        const { width, left } = geometry(css, merged, vw);
        expect(left, `${name} ${vw}x${vh}`).toBe(0);
        expect(width, `${name} ${vw}x${vh}`).toBe(vw);

        const rawHeight = evaluateHeight(heightDecl!.value, vh);
        const capHeight = evaluateHeight(maxHeightDecl!.value, vh);
        expect(Math.min(rawHeight, capHeight), `${name} ${vw}x${vh} must fill 100dvh`).toBe(vh);
      }
    }
  });

  it("시트 줌 원점 회귀: 이모지 시트는 origin-center, 메시지 시트는 origin-bottom이며 data-dialog-variant는 호출부 prop으로 덮어쓸 수 없다 (#7627)", () => {
    const sheetCases: Array<{
      name: string;
      file: string;
      testId?: string;
      mustHave: string;
      mustNotHave: string;
    }> = [
      {
        name: "EmojiPickerDialog",
        file: "src/features/emoji/EmojiPickerDialog.tsx",
        mustHave: "origin-center",
        mustNotHave: "origin-bottom",
      },
      {
        name: "MessageActions",
        file: "src/features/timeline/MessageActions.tsx",
        testId: "message-action-sheet",
        mustHave: "origin-bottom",
        mustNotHave: "origin-center",
      },
    ];

    for (const item of sheetCases) {
      const caller = readCallerDialogContent(item.file, item.testId ? { testId: item.testId } : undefined);
      expect(caller.variant, item.name).toBe("sheet");

      if (mountedRoot) act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;

      mount(
        createElement(
          Dialog,
          { open: true },
          createElement(
            DialogContent,
            {
              variant: caller.variant,
              ...(caller.motion !== undefined ? { motion: caller.motion } : {}),
              ...(caller.className !== undefined ? { className: caller.className } : {}),
              ...({ "data-dialog-variant": "modal" } as Record<string, string>),
            },
            createElement(DialogTitle, null, item.name)
          )
        )
      );

      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      const merged = dialog.className.split(/\s+/).filter(Boolean);
      expect(dialog.getAttribute("data-dialog-variant"), item.name).toBe("sheet");
      expect(merged, item.name).toContain(item.mustHave);
      expect(merged, item.name).not.toContain(item.mustNotHave);
    }
  });
});
