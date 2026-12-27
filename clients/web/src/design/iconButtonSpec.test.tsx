// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Search } from "lucide-react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TOOLTIP_DELAY_MS } from "@/design/motion";
import {
  ICON_BUTTON_SIZE_CLASS,
  ICON_BUTTON_VARIANTS,
  IconButton,
  type IconButtonProps,
} from "./ui/icon-button";

// =============================================================================
// 웹 아이콘 단추 규격 (DS-12, #6080)
//
// ① 부품 장부(components.md) 「아이콘 단추」 절의 크기 · 종류 표와 icon-button.tsx의
//    상수 표가 같은 이름을 든다. 한쪽에만 이름을 더하거나 빼면 빨개진다.
// ② 이름(`label`)은 타입으로 필수다: 아래 `@ts-expect-error` 단정은 `label`을 선택
//    속성으로 바꾸거나 `title`/`aria-label`을 열면 `tsc --noEmit`에서 즉시 실패한다.
// ③ 런타임 계약: 기본 type="button", aria-label=label, 기본 title 없음, 가리킴/키보드
//    초점에서 공용 Tooltip 표시, tooltip={false} 시 래퍼 없이 button 직접 반환 + ref 전달,
//    busy 시 DS-05와 동일하게 누름·폼 제출·바깥 클릭 0회(대조군 1회) + 초점 유지.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const LEDGER = readFileSync(
  join(HERE, "..", "..", "..", "..", "docs", "design-system", "components.md"),
  "utf8"
);

/** 「## 아이콘 단추」 절 안 `### <제목>` 표의 둘째 칸(코드 이름). */
function iconLedgerNames(heading: "크기" | "종류"): string[] {
  const section =
    /^## 아이콘 단추[^\n]*\n([\s\S]*?)(?=^## )/m.exec(LEDGER)?.[1] ?? "";
  const table =
    new RegExp(
      `^### ${heading}\\n([\\s\\S]*?)(?=^### |$(?![\\s\\S]))`,
      "m"
    ).exec(section)?.[1] ?? "";
  return table
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|[-| ]+\|$/.test(line))
    .slice(1)
    .map((line) => /^\|[^|]*\|\s*`([A-Za-z]+)`/.exec(line)?.[1])
    .filter((name): name is string => Boolean(name));
}

// 컴파일 시점 타입 계약(실행하지 않음 — `npm run typecheck`가 항상 검사한다).
export function _iconButtonTypeContracts() {
  const icon = createElement(Search, { "aria-hidden": "true" });

  // 양성 대조: label과 아이콘이 있으면 통과.
  const valid = createElement(IconButton, { label: "검색", children: icon });

  // 음성 대조 1: label이 빠지면 typecheck 실패(선택 속성으로 바뀌면 unused @ts-expect-error).
  // @ts-expect-error label is required on IconButton
  const missingLabel = createElement(IconButton, { children: icon });

  // 음성 대조 2: label에 undefined를 넘기면 typecheck 실패.
  // @ts-expect-error label must be a string, not undefined
  const undefinedLabel = createElement(IconButton, { label: undefined, children: icon });

  // 음성 대조 3: aria-label만으로 label을 대신하면 typecheck 실패.
  // @ts-expect-error aria-label cannot replace required label
  const ariaLabelOnly = createElement(IconButton, { "aria-label": "검색", children: icon });

  // 음성 대조 4: 네이티브 title 금지.
  // @ts-expect-error native title is forbidden on IconButton
  const nativeTitle = createElement(IconButton, { label: "검색", title: "검색", children: icon });

  // 음성 대조 5: 옛 변형 이름 outline은 새 공용 부품에서 허용하지 않는다.
  // @ts-expect-error outline legacy variant is not part of IconButton
  const legacyOutline = createElement(IconButton, { label: "검색", variant: "outline", children: icon });

  return [valid, missingLabel, undefinedLabel, ariaLabelOnly, nativeTitle, legacyOutline];
}

describe("아이콘 단추 규격 표 ↔ icon-button.tsx 상수 표", () => {
  it("크기 표와 ICON_BUTTON_SIZE_CLASS 키가 같다", () => {
    const code = Object.keys(ICON_BUTTON_SIZE_CLASS);
    const doc = iconLedgerNames("크기");
    expect(code.length).toBeGreaterThan(0);
    expect(doc.length).toBeGreaterThan(0);
    expect([...doc].sort()).toEqual([...code].sort());
  });

  it("종류 표와 ICON_BUTTON_VARIANTS가 같다(옛 이름 outline 제외)", () => {
    const code = [...ICON_BUTTON_VARIANTS];
    const doc = iconLedgerNames("종류");
    expect(code).not.toContain("outline");
    expect(doc.length).toBeGreaterThan(0);
    expect([...doc].sort()).toEqual([...code].sort());
  });

  it("부품 장부 메인 표에 아이콘 단추 줄이 있고 공용 부품 없음 목록에서 빠졌다", () => {
    expect(LEDGER).toMatch(/^\| 아이콘 단추 \| `IconButton` \(`ui\/icon-button\.tsx`\)/m);
    const missingLine = /^이 밖에 .*공용 부품이 \*\*없는\*\* 일은 .*$/m.exec(LEDGER)?.[0] ?? "";
    expect(missingLine.length).toBeGreaterThan(0);
    expect(missingLine).not.toContain("이름 붙은 아이콘 단추");
  });
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

function mountIconButton(props: Omit<IconButtonProps, "children">) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <IconButton {...props}>
        <Search aria-hidden="true" />
      </IconButton>
    )
  );
  const button = host.querySelector<HTMLButtonElement>("button")!;
  return { host, button };
}

describe("IconButton 런타임 계약", () => {
  it("접근 이름(aria-label)과 기본 type=button을 세우고 네이티브 title을 두지 않는다", () => {
    const { button } = mountIconButton({ label: "검색 열기" });
    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("검색 열기");
    expect(button.hasAttribute("title")).toBe(false);
    expect(button.className).toContain("size-icon-button");
    expect(button.className).toContain("shrink-0");
  });

  it("크기 넷(xs · sm · md · default)이 각자 규격 크기 클래스를 입는다", () => {
    for (const [size, cls] of Object.entries(ICON_BUTTON_SIZE_CLASS) as [
      keyof typeof ICON_BUTTON_SIZE_CLASS,
      string,
    ][]) {
      const { button } = mountIconButton({ label: "검색", size });
      expect(button.className, size).toContain(cls);
      act(() => root?.unmount());
      host?.remove();
      root = null;
      host = null;
    }
  });

  it("가리킴 · 키보드 초점에서 공용 Tooltip이 label을 띄우고, tooltip 문자열로 덮을 수 있다", () => {
    vi.useFakeTimers();
    const { button } = mountIconButton({ label: "보고서.pdf 내려받기", tooltip: "내려받기" });
    expect(button.getAttribute("aria-label")).toBe("보고서.pdf 내려받기");
    const over = new MouseEvent("pointerover", { bubbles: true });
    Object.defineProperty(over, "pointerType", { value: "mouse" });
    act(() => {
      button.dispatchEvent(over);
    });
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
    });
    expect(host?.querySelector('[data-testid="tooltip"]')?.textContent).toBe("내려받기");
  });

  it("tooltip={false}면 Tooltip 래퍼 없이 button을 직접 반환하고 ref를 버튼으로 넘긴다", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const ref = createRef<HTMLButtonElement>();
    act(() =>
      root?.render(
        <IconButton ref={ref} label="행 메뉴" tooltip={false}>
          <Search aria-hidden="true" />
        </IconButton>
      )
    );
    expect(host.firstElementChild?.tagName).toBe("BUTTON");
    expect(ref.current).toBe(host.firstElementChild);
    expect(ref.current?.getAttribute("aria-label")).toBe("행 메뉴");
  });

  it("진행 중(busy)은 누름 · 폼 제출 · 바깥 클릭 0회(대조군 1회)이고 초점이 남으며 돌림 표시가 글리프를 대신한다", () => {
    const runInForm = (busy: boolean) => {
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      const onClick = vi.fn();
      const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
      const onOuterClick = vi.fn();
      act(() =>
        root?.render(
          <form onSubmit={onSubmit} onClick={onOuterClick}>
            <IconButton type="submit" label="저장" busy={busy} onClick={onClick}>
              <Search aria-hidden="true" data-testid="glyph" />
            </IconButton>
          </form>
        )
      );
      const button = host.querySelector<HTMLButtonElement>("button")!;
      return { button, onClick, onSubmit, onOuterClick };
    };

    const busyRun = runInForm(true);
    expect(busyRun.button.getAttribute("aria-busy")).toBe("true");
    expect(busyRun.button.getAttribute("aria-disabled")).toBe("true");
    expect(busyRun.button.disabled).toBe(false);
    act(() => {
      busyRun.button.focus();
    });
    expect(document.activeElement).toBe(busyRun.button);
    expect(busyRun.button.querySelector("[data-button-busy-spinner]")?.getAttribute("aria-hidden")).toBe("true");
    expect(busyRun.button.querySelector('[data-testid="glyph"]')).toBeNull();
    act(() => busyRun.button.click());
    expect(busyRun.onClick).not.toHaveBeenCalled();
    expect(busyRun.onSubmit).not.toHaveBeenCalled();
    expect(busyRun.onOuterClick).not.toHaveBeenCalled();

    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;

    const idleRun = runInForm(false);
    expect(idleRun.button.querySelector('[data-testid="glyph"]')).not.toBeNull();
    act(() => idleRun.button.click());
    expect(idleRun.onClick).toHaveBeenCalledTimes(1);
    expect(idleRun.onSubmit).toHaveBeenCalledTimes(1);
    expect(idleRun.onOuterClick).toHaveBeenCalledTimes(1);
  });

  it("빈 이름(빈 문자열 · 공백)은 개발 모드에서 경고하고, 정상 이름은 경고하지 않는다 (#6673)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cleanupMount = () => {
      act(() => root?.unmount());
      host?.remove();
      root = null;
      host = null;
    };
    try {
      mountIconButton({ label: "검색 열기" });
      expect(warn).not.toHaveBeenCalled();
      cleanupMount();

      mountIconButton({ label: "" });
      expect(warn).toHaveBeenCalledTimes(1);
      cleanupMount();

      mountIconButton({ label: "   " });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("넘겨받은 속성(...props)이 label(aria-label)을 덮거나 네이티브 title을 붙이지 못한다 (#6673)", () => {
    const injected = {
      label: "원래 이름",
      "aria-label": "덮어쓴 이름",
      title: "기본 툴팁",
    } as unknown as Omit<IconButtonProps, "children">;
    const { button } = mountIconButton(injected);
    expect(button.getAttribute("aria-label")).toBe("원래 이름");
    expect(button.hasAttribute("title")).toBe(false);
  });

  it("규격 문서 상태 절에 진행 중(busy) 낭독의 「사용할 수 없음」 동작이 적혀 있다 (#6673)", () => {
    const section = /^## 아이콘 단추[^\n]*\n([\s\S]*?)(?=^## )/m.exec(LEDGER)?.[1] ?? "";
    const statusSection = /^### 상태\n([\s\S]*?)(?=^### )/m.exec(section)?.[1] ?? "";
    expect(statusSection).toContain("사용할 수 없음");
  });

  it("규격 문서 크기 절에 기본 원과 자리별 허용 반경 토큰이 적혀 있다 (#6673)", () => {
    const section = /^## 아이콘 단추[^\n]*\n([\s\S]*?)(?=^## )/m.exec(LEDGER)?.[1] ?? "";
    const sizeSection = /^### 크기\n([\s\S]*?)(?=^### )/m.exec(section)?.[1] ?? "";
    expect(sizeSection).toContain("rounded-full");
    expect(sizeSection).toContain("rounded-sm");
    expect(sizeSection).toContain("rounded-md");
    expect(sizeSection).toContain("rounded-lg");
  });
});
