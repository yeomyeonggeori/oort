// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hash, Power, Terminal } from "lucide-react";
import {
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
  restoreDialogOpenerFocus,
  type DialogFocusTarget,
} from "./dialog";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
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

    // 머리 여백 24·24·0, 정체 타일 40px + 아이콘 16px, 제목 2줄 제한
    const header = dialog?.querySelector("[data-dialog-header]");
    expect(header?.className).toContain("px-6");
    expect(header?.className).toContain("pt-6");
    expect(header?.className).toContain("pb-0");
    expect(header?.className).not.toContain("border-b");
    const tile = header?.querySelector("[data-dialog-header-tile]");
    expect(tile?.className).toContain("size-control-lg");
    expect(tile?.className).toContain("rounded-md");
    expect(tile?.className).toContain("[&_svg]:size-4");
    expect(document.getElementById(labelledBy ?? "")?.className).toContain("line-clamp-2");

    // X 1개(34px 원, 16px 아이콘, aria-label, title 없음) + 초점이 X에 들어간다
    const closeBtns = dialog?.querySelectorAll("[data-dialog-close]") ?? [];
    expect(closeBtns.length).toBe(1);
    const closeBtn = closeBtns[0] as HTMLButtonElement;
    expect(closeBtn.className).toContain("size-icon-button");
    expect(closeBtn.hasAttribute("title")).toBe(false);
    expect((closeBtn.getAttribute("aria-label") ?? "").length).toBeGreaterThan(0);
    expect(closeBtn.querySelector("svg")?.getAttribute("class")).toContain("size-4");
    await vi.waitFor(() => expect(document.activeElement).toBe(closeBtn));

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
      expect(cancel?.className).toContain("bg-surface-muted");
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
    expect(scrollport.className).toContain("pb-0");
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

    // 1) 넘침 없음: 0/0
    fireIO(true, true);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["false", "false"]);
    // 2) 맨 위: 0/1
    fireIO(true, false);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["false", "true"]);
    // 3) 중간: 1/1
    fireIO(false, false);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["true", "true"]);
    // 4) 맨 아래: 1/0
    fireIO(false, true);
    expect([body.dataset.scrollTop, body.dataset.scrollBottom]).toEqual(["true", "false"]);

    // CSS 규칙 자체가 절대 위치 가상 요소라 머리·발 위치 변화 0px
    const css = await compileTokensCss(["dialog-scroll-edge", "dialog-panel", "dialog-facts-grid"]);
    expect(css).toContain("position: absolute");
    expect(css).toContain("background-color: var(--line)");
    expect(css).toContain("calc(100% - var(--spacing-4) * 2)");
    expect(css).toContain("var(--spacing-dialog-fact-min)");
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
    ]) {
      expect(readme.slice(dialogPartsIdx)).toContain(name);
    }
  });
});
