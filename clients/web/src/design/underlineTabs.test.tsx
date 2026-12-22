// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { User } from "lucide-react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTokensCss } from "./appearance/compileTokensTestKit";
import { UnderlineTabs, type UnderlineTabItem } from "./ui/underline-tabs";

function parseLightDarkTokens(source: string): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {};
  const re = /--([a-z0-9-]+):\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)/gi;
  for (const m of source.matchAll(re)) out[m[1]] = [m[2], m[3]];
  const aliases = [...source.matchAll(/--([a-z-]+):\s*var\(--([a-z-]+)\);/g)];
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [, name, target] of aliases) {
      if (!out[name] && out[target]) out[name] = out[target];
    }
  }
  return out;
}

function luminanceHex(hex: string): number {
  const v = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(v.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const la = luminanceHex(a);
  const lb = luminanceHex(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// =============================================================================
// 관리 화면 한 줄 밑줄 탭 공용 부품 단위 · 계약 시험 (시안 10 H1, #6488)
//
// 지키는 것:
//   (1) 고른 탭은 정확히 하나이고 `aria-current="page"`가 그 탭에만 선다.
//       고른 탭/안 고른 탭을 가르는 분기(밑줄 2px vs 0px · 굵기 600 vs 500)를
//       지우면 이 시험이 빨개진다.
//   (2) 알약 꼴(완전 둥근 모서리 + 면 채움) 0개, 단추 · 칩 클래스를 빌려 쓰지 않는다.
//   (3) 챙길 것 점(6×6)은 켜면 낭독 이름에 뜻이 들어가고, 끄면 점 요소와 뜻이 모두 빠진다.
//   (4) 줄 끝 칸은 구분선 뒤에 아이콘과 함께 서고, 줄 끝 탭을 고르면 그 탭만 고른 탭이 된다.
//   (5) 컴파일된 CSS에서 높이 36(손가락 기기 44) · 좌우 안쪽 12 · 밑줄 2/0 · 굵기 500/600 ·
//       점 6×6 · 가로 스크롤 줄 · 안쪽 초점 고리(밝게 · 어둡게 대비 3:1 이상)가 실재한다.
//   (6) 부품 장부(components.md) 「탭」 줄과 일곱 언어 사전 장부가 코드와 맞물린다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const TOKENS_CSS = readFileSync(join(HERE, "tokens.css"), "utf8");
const GALLERY_PREVIEW_CSS = readFileSync(join(HERE, "gallery-preview.css"), "utf8");
const COMPONENT_SRC = readFileSync(join(HERE, "ui", "underline-tabs.tsx"), "utf8");
const LEDGER_MD = readFileSync(join(REPO_ROOT, "docs", "design-system", "components.md"), "utf8");

type TabId = "overview" | "agents" | "models" | "external" | "memory" | "personal";

const ITEMS: readonly UnderlineTabItem<TabId>[] = [
  { id: "overview", to: "/admin", label: "개요" },
  { id: "agents", to: "/admin/agents", label: "에이전트" },
  { id: "models", to: "/admin/models", label: "모델과 키" },
  { id: "external", to: "/admin/external", label: "외부 연결" },
  { id: "memory", to: "/admin/memory", label: "기억" },
];

const TRAILING: UnderlineTabItem<TabId> = {
  id: "personal",
  to: "/admin/tools",
  label: "내 도구",
  Icon: User,
};

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

function unmountTabs() {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
}

afterEach(unmountTabs);

function renderTabs(props: {
  activeId: TabId;
  items?: readonly UnderlineTabItem<TabId>[];
  trailing?: UnderlineTabItem<TabId>;
  onSelect?: (id: TabId, event: React.MouseEvent<HTMLAnchorElement>) => void;
}) {
  unmountTabs();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(
        MemoryRouter,
        null,
        createElement(UnderlineTabs<TabId>, {
          label: "관리 구획",
          items: props.items ?? ITEMS,
          activeId: props.activeId,
          trailing: props.trailing,
          onSelect: props.onSelect,
          testId: "tabs",
        })
      )
    );
  });
  return host;
}

function allTabLinks(container: ParentNode): HTMLAnchorElement[] {
  return [...container.querySelectorAll<HTMLAnchorElement>("a[data-underline-tab]")];
}

describe("고른 탭과 aria-current 분기", () => {
  it("고른 탭은 정확히 하나이고 aria-current='page' · 밑줄 2 · 굵기 600이 그 탭에만 선다", () => {
    const container = renderTabs({ activeId: "models", trailing: TRAILING });
    const links = allTabLinks(container);
    expect(links).toHaveLength(6);

    const current = links.filter((link) => link.getAttribute("aria-current") === "page");
    expect(current).toHaveLength(1);
    expect(current[0]?.getAttribute("data-underline-tab")).toBe("models");

    for (const link of links) {
      const selected = link.getAttribute("data-underline-tab") === "models";
      const tokens = link.className.split(/\s+/);
      if (selected) {
        expect(tokens).toContain("border-b-2");
        expect(tokens).toContain("border-ink");
        expect(tokens).toContain("font-semibold");
        expect(tokens).not.toContain("border-b-0");
        expect(tokens).not.toContain("font-medium");
      } else {
        expect(link.getAttribute("aria-current")).toBeNull();
        expect(tokens).toContain("border-b-0");
        expect(tokens).toContain("font-medium");
        expect(tokens).not.toContain("border-b-2");
        expect(tokens).not.toContain("font-semibold");
      }
    }
  });

  it("줄 끝 탭을 고르면 줄 끝 탭에만 aria-current='page'와 밑줄 2가 서고 앞 다섯 탭은 안 고른 꼴이다", () => {
    const container = renderTabs({ activeId: "personal", trailing: TRAILING });
    const links = allTabLinks(container);
    const current = links.filter((link) => link.getAttribute("aria-current") === "page");
    expect(current).toHaveLength(1);
    expect(current[0]?.getAttribute("data-underline-tab")).toBe("personal");
    expect(current[0]?.getAttribute("data-underline-tab-role")).toBe("trailing");
    expect(current[0]?.className.split(/\s+/)).toContain("border-b-2");

    for (const link of links.filter((l) => l !== current[0])) {
      expect(link.getAttribute("aria-current")).toBeNull();
      expect(link.className.split(/\s+/)).toContain("border-b-0");
    }
  });

  it("onSelect 콜백이 고른 탭의 id를 전달한다", () => {
    const onSelect = vi.fn((_id: TabId, event: React.MouseEvent<HTMLAnchorElement>) =>
      event.preventDefault()
    );
    const container = renderTabs({ activeId: "overview", trailing: TRAILING, onSelect });
    const agents = container.querySelector<HTMLAnchorElement>('[data-underline-tab="agents"]')!;
    act(() => agents.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]).toBe("agents");
  });
});

describe("알약 금지 · 단추/칩 클래스 미사용 · 키보드 링크", () => {
  it("탭 링크 중 알약 꼴(rounded-full · 면 채움)이나 단추/칩 클래스를 쓰는 탭은 0개다", () => {
    const container = renderTabs({ activeId: "overview", trailing: TRAILING });
    for (const link of allTabLinks(container)) {
      const tokens = link.className.split(/\s+/);
      expect(tokens).not.toContain("rounded-full");
      expect(tokens).not.toContain("rounded-button");
      expect(tokens).not.toContain("bg-primary");
      expect(tokens).not.toContain("bg-surface-muted");
      expect(tokens).not.toContain("bg-accent-soft");
      expect(tokens).not.toContain("h-pill");
      // 가리켜도 눌러도 배경을 깔지 않는다(#8127).
      expect(tokens.filter((token) => /(^|:)bg-/.test(token))).toEqual([]);
      expect(tokens).toContain("focus-visible:focus-ring");
      // 링크는 Tab으로 차례대로 닿아야 하므로 tabIndex=-1을 달지 않는다.
      expect(link.getAttribute("href")).toBeTruthy();
      expect(link.getAttribute("tabindex")).toBeNull();
    }
    expect(COMPONENT_SRC).not.toMatch(/buttonVariants|CHIP_CLASS|from\s+["']\.\/button["']/);
  });
});

describe("챙길 것 점과 낭독 이름 · 줄 끝 구분선", () => {
  it("점을 켜면 6×6 점과 낭독 뜻이 함께 서고, 끄면 둘 다 빠진다", () => {
    const withDot = ITEMS.map((item) =>
      item.id === "models" ? { ...item, attention: true, attentionLabel: "키 확인 필요" } : item
    );
    const container = renderTabs({ activeId: "overview", items: withDot, trailing: TRAILING });

    const modelsTab = container.querySelector<HTMLAnchorElement>('[data-underline-tab="models"]')!;
    const dot = modelsTab.querySelector<HTMLElement>("[data-underline-tab-dot]");
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
    expect(dot?.className.split(/\s+/)).toContain("size-tab-dot");
    expect(modelsTab.textContent).toContain("키 확인 필요");

    // 기본 사전 문구 대조 (attentionLabel 생략 시에도 낭독 이름이 들어간다)
    const withDefaultDot = ITEMS.map((item) =>
      item.id === "models" ? { ...item, attention: true } : item
    );
    const defaultContainer = renderTabs({ activeId: "overview", items: withDefaultDot });
    const defaultModelsTab = defaultContainer.querySelector<HTMLAnchorElement>(
      '[data-underline-tab="models"]'
    )!;
    expect(defaultModelsTab.querySelector("[data-underline-tab-dot]")).not.toBeNull();
    expect(defaultModelsTab.textContent?.replace("모델과 키", "").trim().length).toBeGreaterThan(0);

    // 점을 끄면 점 요소와 낭독 뜻이 모두 빠진다
    const offContainer = renderTabs({ activeId: "overview", items: ITEMS });
    const offModelsTab = offContainer.querySelector<HTMLAnchorElement>(
      '[data-underline-tab="models"]'
    )!;
    expect(offModelsTab.querySelector("[data-underline-tab-dot]")).toBeNull();
    expect(offModelsTab.textContent).toBe("모델과 키");
  });

  it("줄 끝 칸은 구분선 뒤에 아이콘과 함께 서고, 줄 끝 칸이 없으면 구분선도 없다", () => {
    const withTrailing = renderTabs({ activeId: "overview", trailing: TRAILING });
    const endGroup = withTrailing.querySelector("[data-underline-tab-end]");
    const divider = endGroup?.querySelector("[data-underline-tab-divider]");
    const icon = endGroup?.querySelector("svg");
    expect(endGroup).not.toBeNull();
    expect(divider?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");

    const withoutTrailing = renderTabs({ activeId: "overview" });
    expect(withoutTrailing.querySelector("[data-underline-tab-end]")).toBeNull();
    expect(withoutTrailing.querySelector("[data-underline-tab-divider]")).toBeNull();
  });
});

describe("가로 스크롤 선언(data-scroll-x)과 가장자리 흐림(data-fade)", () => {
  it("탭 줄이 캡처 레인 규칙대로 data-scroll-x를 선언한다", () => {
    const container = renderTabs({ activeId: "overview", trailing: TRAILING });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]");
    expect(strip).not.toBeNull();
    expect(strip?.hasAttribute("data-scroll-x")).toBe(true);
  });

  it("넘치지 않으면 data-fade 속성과 갈매기가 0개이고, 스크롤 위치에 따라 end · both · start와 갈매기가 함께 바뀐다 (H2'' · #6528)", () => {
    const onSelect = vi.fn((_id: TabId, event: React.MouseEvent<HTMLAnchorElement>) =>
      event.preventDefault()
    );
    const container = renderTabs({ activeId: "overview", trailing: TRAILING, onSelect });
    const nav = container.querySelector<HTMLElement>("nav")!;
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;

    expect(nav.className.split(/\s+/)).toContain("isolate");
    // 기본 jsdom(0/0)에서는 넘침이 없으므로 data-fade 속성도 갈매기 요소도 없다.
    expect(strip.hasAttribute("data-fade")).toBe(false);
    expect(container.querySelectorAll("[data-underline-tab-overflow]")).toHaveLength(0);

    let scrollLeft = 0;
    let clientWidth = 320;
    let scrollWidth = 440;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });

    act(() => {
      strip.dispatchEvent(new Event("scroll"));
    });
    expect(strip.getAttribute("data-fade")).toBe("end");
    const endChevron = container.querySelector<HTMLElement>('[data-underline-tab-overflow="end"]');
    expect(endChevron).not.toBeNull();
    expect(container.querySelector('[data-underline-tab-overflow="start"]')).toBeNull();
    expect(endChevron?.getAttribute("aria-hidden")).toBe("true");
    expect(endChevron?.getAttribute("tabindex")).toBeNull();
    expect(endChevron?.tagName).toBe("SPAN");
    const endTokens = endChevron?.className.split(/\s+/) ?? [];
    expect(endTokens).toEqual(
      expect.arrayContaining([
        "pointer-events-auto",
        "z-10",
        "w-4",
        "touch-pan-y",
        "cursor-default",
        "text-ink-muted",
      ])
    );
    expect(endTokens).not.toContain("pointer-events-none");
    // 꾸밈 갈매기는 탭 줄 바깥 형제이며 눌러도 탭 선택 콜백이 불리지 않는다(#6528 Acceptance 1-가).
    expect(strip.contains(endChevron)).toBe(false);
    act(() => {
      endChevron?.click();
    });
    expect(onSelect).not.toHaveBeenCalled();
    const endSvg = endChevron?.querySelector("svg");
    expect(endSvg?.getAttribute("aria-hidden")).toBe("true");
    expect(endSvg?.getAttribute("class")?.split(/\s+/)).toContain("size-4");

    scrollLeft = 60;
    act(() => {
      strip.dispatchEvent(new Event("scroll"));
    });
    expect(strip.getAttribute("data-fade")).toBe("both");
    expect(container.querySelector('[data-underline-tab-overflow="start"]')).not.toBeNull();
    expect(container.querySelector('[data-underline-tab-overflow="end"]')).not.toBeNull();

    scrollLeft = 120;
    act(() => {
      strip.dispatchEvent(new Event("scroll"));
    });
    expect(strip.getAttribute("data-fade")).toBe("start");
    expect(container.querySelector('[data-underline-tab-overflow="start"]')).not.toBeNull();
    expect(container.querySelector('[data-underline-tab-overflow="end"]')).toBeNull();

    // 넓은 그릇이 되면 속성과 갈매기가 모두 사라진다.
    clientWidth = 600;
    scrollWidth = 440;
    scrollLeft = 0;
    act(() => {
      strip.dispatchEvent(new Event("scroll"));
    });
    expect(strip.hasAttribute("data-fade")).toBe(false);
    expect(container.querySelectorAll("[data-underline-tab-overflow]")).toHaveLength(0);
  });

  it("갤러리 올림 미리보기가 채움뿐 아니라 hover:text-ink 글자 색도 함께 그린다", () => {
    expect(GALLERY_PREVIEW_CSS).toMatch(
      /\[data-gallery-root\]\s+\.hover\\:text-ink:is\(:hover,\s*\[data-gallery-preview="hover"\]\)/
    );
  });

  it("키보드 초점(:focus-visible)에서만 넘치는 쪽 흐림 폭까지 비켜 밀고, 마우스 초점에서는 밀지 않는다 (B1 · B2)", () => {
    const container = renderTabs({ activeId: "overview", trailing: TRAILING });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
    const links = allTabLinks(container);

    let scrollLeft = 0;
    const clientWidth = 320;
    const scrollWidth = 680;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });

    const ranges: Record<string, [number, number]> = {
      overview: [0, 84],
      agents: [84, 154],
      models: [154, 308],
      external: [308, 471],
      memory: [471, 551],
      personal: [568, 680],
    };

    const makeRect = (left: number, right: number): DOMRect =>
      ({
        left,
        right,
        top: 0,
        bottom: 36,
        width: right - left,
        height: 36,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    let keyboardFocusVisible = false;
    vi.spyOn(strip, "getBoundingClientRect").mockImplementation(() => makeRect(0, clientWidth));
    for (const link of links) {
      const id = link.getAttribute("data-underline-tab")!;
      const [start, end] = ranges[id]!;
      vi.spyOn(link, "getBoundingClientRect").mockImplementation(() =>
        makeRect(start - scrollLeft, end - scrollLeft)
      );
      const origMatches = link.matches.bind(link);
      link.matches = (selector: string) =>
        selector === ":focus-visible" ? keyboardFocusVisible : origMatches(selector);
    }

    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const base = origGetComputedStyle(el, pseudo);
      if (el === strip) {
        return new Proxy(base, {
          get(target, prop) {
            if (prop === "scrollPaddingLeft") return "24px";
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return base;
    });

    try {
      const external = container.querySelector<HTMLAnchorElement>('[data-underline-tab="external"]')!;
      const personal = container.querySelector<HTMLAnchorElement>('[data-underline-tab="personal"]')!;
      const overview = container.querySelector<HTMLAnchorElement>('[data-underline-tab="overview"]')!;

      // B2: 마우스 누름으로 생긴 초점(:focus-visible=false)에서는 줄을 밀지 않아 첫 클릭이 유지된다
      keyboardFocusVisible = false;
      act(() => {
        external.focus();
      });
      expect(scrollLeft).toBe(0);

      // 클릭이 끝나 activeId가 바뀌면 고른 탭 노출 효과가 흐림 밖까지 민다
      act(() => {
        root?.render(
          createElement(
            MemoryRouter,
            null,
            createElement(UnderlineTabs<TabId>, {
              label: "관리 구획",
              items: ITEMS,
              activeId: "external",
              trailing: TRAILING,
              testId: "tabs",
            })
          )
        );
      });
      expect(scrollLeft).toBe(175);

      // 원래 자리로 돌려놓은 뒤, B1: 키보드 초점(:focus-visible=true)에서는 즉시 민다
      scrollLeft = 0;
      act(() => {
        root?.render(
          createElement(
            MemoryRouter,
            null,
            createElement(UnderlineTabs<TabId>, {
              label: "관리 구획",
              items: ITEMS,
              activeId: "overview",
              trailing: TRAILING,
              testId: "tabs",
            })
          )
        );
      });
      expect(scrollLeft).toBe(0);

      keyboardFocusVisible = true;
      external.blur();
      act(() => {
        external.focus();
      });
      expect(scrollLeft).toBe(175);
      expect(strip.getAttribute("data-fade")).toBe("both");

      // 마지막 탭(personal, 568..680)에 키보드 초점이 서면 끝까지 밀어 끝 흐림 · 끝 갈매기를 끈다
      act(() => {
        personal.focus();
      });
      expect(scrollLeft).toBe(360);
      expect(strip.getAttribute("data-fade")).toBe("start");
      expect(container.querySelector('[data-underline-tab-overflow="end"]')).toBeNull();
      expect(container.querySelector('[data-underline-tab-overflow="start"]')).not.toBeNull();

      // 첫 탭(overview, 0..84)에 키보드 초점이 서면 0으로 되밀어 시작 흐림 · 시작 갈매기를 끈다
      act(() => {
        overview.focus();
      });
      expect(scrollLeft).toBe(0);
      expect(strip.getAttribute("data-fade")).toBe("end");
      expect(container.querySelector('[data-underline-tab-overflow="start"]')).toBeNull();
      expect(container.querySelector('[data-underline-tab-overflow="end"]')).not.toBeNull();
    } finally {
      styleSpy.mockRestore();
    }
  });

  it("이미 고른 탭이 시작 · 끝 흐림 밑에 들어간 뒤 다시 누르면 통째로 보이게 scrollLeft를 즉시 민다 (#6528)", () => {
    const container = renderTabs({ activeId: "overview", trailing: TRAILING });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
    const links = allTabLinks(container);

    let scrollLeft = 0;
    const clientWidth = 320;
    const scrollWidth = 680;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });

    const ranges: Record<string, [number, number]> = {
      overview: [0, 84],
      agents: [84, 154],
      models: [154, 308],
      external: [308, 471],
      memory: [471, 551],
      personal: [568, 680],
    };

    const makeRect = (left: number, right: number): DOMRect =>
      ({
        left,
        right,
        top: 0,
        bottom: 36,
        width: right - left,
        height: 36,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    vi.spyOn(strip, "getBoundingClientRect").mockImplementation(() => makeRect(0, clientWidth));
    for (const link of links) {
      const id = link.getAttribute("data-underline-tab")!;
      const [start, end] = ranges[id]!;
      vi.spyOn(link, "getBoundingClientRect").mockImplementation(() =>
        makeRect(start - scrollLeft, end - scrollLeft)
      );
    }

    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const base = origGetComputedStyle(el, pseudo);
      if (el === strip) {
        return new Proxy(base, {
          get(target, prop) {
            if (prop === "scrollPaddingLeft") return "24px";
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return base;
    });

    try {
      const overview = container.querySelector<HTMLAnchorElement>('[data-underline-tab="overview"]')!;
      // (1) onSelect가 없어도 사용자가 줄을 밀어 이미 고른 첫 탭(overview)이 시작 흐림 밑에 들어가면
      // 다시 눌렀을 때 scrollLeft=0으로 통째로 보이게 밀고 시작 흐림 · 갈매기를 끈다.
      scrollLeft = 40;
      act(() => {
        strip.dispatchEvent(new Event("scroll"));
      });
      expect(strip.getAttribute("data-fade")).toBe("both");

      act(() => {
        overview.click();
      });
      expect(scrollLeft).toBe(0);
      expect(strip.getAttribute("data-fade")).toBe("end");
      expect(container.querySelector('[data-underline-tab-overflow="start"]')).toBeNull();

      // (2) 끝 흐림 쪽: models(154..308)가 이미 고른 탭일 때 사용자가 왼쪽으로 밀어 끝 흐림(296..320)에
      // 걸리게 만든 뒤 다시 누르면 onSelect를 호출하고 끝 흐림 밖(scrollLeft=12)까지 통째로 민다.
      const onSelect = vi.fn((_id: TabId, event: React.MouseEvent<HTMLAnchorElement>) =>
        event.preventDefault()
      );
      act(() => {
        root?.render(
          createElement(
            MemoryRouter,
            null,
            createElement(UnderlineTabs<TabId>, {
              label: "관리 구획",
              items: ITEMS,
              activeId: "models",
              trailing: TRAILING,
              onSelect,
              testId: "tabs",
            })
          )
        );
      });
      scrollLeft = 0;
      act(() => {
        strip.dispatchEvent(new Event("scroll"));
      });
      expect(strip.getAttribute("data-fade")).toBe("end");

      const models = container.querySelector<HTMLAnchorElement>('[data-underline-tab="models"]')!;
      // 보조키 클릭(새 창 열기 등)은 현재 줄 스크롤을 가로채지 않는다.
      act(() => {
        models.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })
        );
      });
      expect(scrollLeft).toBe(0);

      // 일반 재클릭은 끝 흐림(24px) 밖까지 즉시 민다(308 + 24 - 320 = 12).
      act(() => {
        models.click();
      });
      expect(onSelect).toHaveBeenCalledWith("models", expect.anything());
      expect(scrollLeft).toBe(12);
      expect(strip.getAttribute("data-fade")).toBe("both");
    } finally {
      styleSpy.mockRestore();
    }
  });

  it("넘칠 때만 세로 휠로 탭 줄을 가로로 밀고, 넘치지 않거나 끝에서는 가로채지 않는다 (M2)", () => {
    const container = renderTabs({ activeId: "overview", trailing: TRAILING });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;

    let scrollLeft = 0;
    let clientWidth = 600;
    const scrollWidth = 520;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });

    const wheel = (init: WheelEventInit) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
      act(() => {
        strip.dispatchEvent(event);
      });
      return event;
    };

    // 넘치지 않으면 페이지 스크롤 그대로 둔다
    expect(wheel({ deltaY: 80 }).defaultPrevented).toBe(false);
    expect(scrollLeft).toBe(0);

    // 좁아져 넘치면 세로 휠을 가로 이동으로 바꾸고 흐림도 갱신한다
    clientWidth = 320;
    expect(wheel({ deltaY: 80 }).defaultPrevented).toBe(true);
    expect(scrollLeft).toBe(80);
    expect(strip.getAttribute("data-fade")).toBe("both");

    // 가로 제스처 · 핀치(ctrlKey)는 가로채지 않는다
    expect(wheel({ deltaX: 60, deltaY: 10 }).defaultPrevented).toBe(false);
    expect(wheel({ deltaY: 60, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(scrollLeft).toBe(80);

    // 끝에 닿으면 더 이상 가로채지 않는다
    scrollLeft = 200;
    expect(wheel({ deltaY: 80 }).defaultPrevented).toBe(false);
    expect(scrollLeft).toBe(200);
  });

  it("갈매기 자리 위에서 시작한 세로 · 가로 휠과 손가락 가로 밀기가 탭 줄을 움직인다 (#6582)", () => {
    const onSelect = vi.fn((_id: TabId, event: React.MouseEvent<HTMLAnchorElement>) =>
      event.preventDefault()
    );
    const container = renderTabs({ activeId: "overview", trailing: TRAILING, onSelect });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;

    let scrollLeft = 0;
    const clientWidth = 320;
    const scrollWidth = 520;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });

    act(() => {
      strip.dispatchEvent(new Event("scroll"));
    });
    const endChevron = container.querySelector<HTMLElement>('[data-underline-tab-overflow="end"]')!;
    expect(endChevron).not.toBeNull();

    // (1) 끝 갈매기 위 세로 휠 → 오른쪽으로 이동
    const verticalWheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 60 });
    act(() => {
      endChevron.dispatchEvent(verticalWheel);
    });
    expect(verticalWheel.defaultPrevented).toBe(true);
    expect(scrollLeft).toBe(60);
    expect(strip.getAttribute("data-fade")).toBe("both");

    // (2) 시작 갈매기 위 가로 휠(트랙패드) → 왼쪽으로 이동
    const startChevron = container.querySelector<HTMLElement>('[data-underline-tab-overflow="start"]')!;
    expect(startChevron).not.toBeNull();
    const horizontalWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: -40,
      deltaY: 0,
    });
    act(() => {
      startChevron.dispatchEvent(horizontalWheel);
    });
    expect(horizontalWheel.defaultPrevented).toBe(true);
    expect(scrollLeft).toBe(20);

    // (3) 끝 갈매기 위 손가락 가로 밀기(touch pointer) → 왼쪽으로 끌면 scrollLeft 증가
    const dispatchPointer = (
      target: EventTarget,
      type: "pointerdown" | "pointermove" | "pointerup",
      clientX: number,
      clientY: number
    ) => {
      const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
      const evt = new EventCtor(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
      });
      Object.defineProperty(evt, "pointerType", { value: "touch" });
      act(() => {
        target.dispatchEvent(evt);
      });
    };

    dispatchPointer(endChevron, "pointerdown", 312, 18);
    dispatchPointer(window, "pointermove", 262, 20);
    dispatchPointer(window, "pointerup", 262, 20);
    expect(scrollLeft).toBe(70);

    // (4) 세로 손가락 밀기는 가로 스크롤을 가로채지 않는다
    dispatchPointer(endChevron, "pointerdown", 312, 18);
    dispatchPointer(window, "pointermove", 310, 68);
    dispatchPointer(window, "pointerup", 310, 68);
    expect(scrollLeft).toBe(70);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("챙길 것 점이 흐림 띠(16..24px)에 걸리면 해당 쪽만 data-fade-tight로 한 단계 물린다 (#6582)", () => {
    const withDot = ITEMS.map((item) =>
      item.id === "models" ? { ...item, attention: true } : item
    );
    const container = renderTabs({ activeId: "overview", items: withDot, trailing: TRAILING });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
    const dot = container.querySelector<HTMLElement>("[data-underline-tab-dot]")!;

    let scrollLeft = 0;
    const clientWidth = 320;
    const scrollWidth = 680;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });

    const makeRect = (left: number, right: number): DOMRect =>
      ({
        left,
        right,
        top: 0,
        bottom: 36,
        width: right - left,
        height: 36,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    let dotRange: [number, number] = [270, 276];
    vi.spyOn(strip, "getBoundingClientRect").mockImplementation(() => makeRect(0, clientWidth));
    vi.spyOn(dot, "getBoundingClientRect").mockImplementation(() => makeRect(dotRange[0], dotRange[1]));

    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const base = origGetComputedStyle(el, pseudo);
      if (el === strip) {
        return new Proxy(base, {
          get(target, prop) {
            if (prop === "scrollPaddingLeft") return "24px";
            if (prop === "getPropertyValue") {
              return (name: string) =>
                name === "--strip-chevron" ? "16px" : target.getPropertyValue(name);
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return base;
    });

    try {
      // (1) 점이 끝 흐림(296..320) 밖에 충분히 떨어져 있으면 data-fade-tight 없음
      act(() => {
        strip.dispatchEvent(new Event("scroll"));
      });
      expect(strip.getAttribute("data-fade")).toBe("end");
      expect(strip.getAttribute("data-fade-tight")).toBeNull();

      // (2) 점이 끝 흐림 띠(296..304)에 걸리면 data-fade-tight="end"로 한 단계 물림
      dotRange = [294, 300];
      act(() => {
        strip.dispatchEvent(new Event("scroll"));
      });
      expect(strip.getAttribute("data-fade-tight")).toBe("end");

      // (3) 점이 갈매기(304..320) 바깥으로 완전히 밀려나가면 data-fade-tight 해제
      dotRange = [340, 346];
      act(() => {
        strip.dispatchEvent(new Event("scroll"));
      });
      expect(strip.getAttribute("data-fade-tight")).toBeNull();

      // (4) 시작 쪽 흐림 띠(16..24)에 걸리면 data-fade-tight="start"
      scrollLeft = 100;
      dotRange = [18, 24];
      act(() => {
        strip.dispatchEvent(new Event("scroll"));
      });
      expect(strip.getAttribute("data-fade")).toBe("both");
      expect(strip.getAttribute("data-fade-tight")).toBe("start");
    } finally {
      styleSpy.mockRestore();
    }
  });

  it("챙길 것 점이 켜지고 꺼져도 사용자가 밀어 둔 scrollLeft를 고른 탭으로 되돌리지 않되 흐림은 다시 잰다 (L5)", () => {
    const container = renderTabs({ activeId: "overview", items: ITEMS, trailing: TRAILING });
    const strip = container.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
    const overview = container.querySelector<HTMLAnchorElement>('[data-underline-tab="overview"]')!;

    let scrollLeft = 120;
    let scrollWidth = 520;
    const clientWidth = 320;
    Object.defineProperties(strip, {
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });
    const makeRect = (left: number, right: number): DOMRect =>
      ({
        left,
        right,
        top: 0,
        bottom: 36,
        width: right - left,
        height: 36,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(strip, "getBoundingClientRect").mockImplementation(() => makeRect(0, clientWidth));
    vi.spyOn(overview, "getBoundingClientRect").mockImplementation(() =>
      makeRect(0 - scrollLeft, 60 - scrollLeft)
    );

    act(() => {
      strip.dispatchEvent(new Event("scroll"));
    });
    expect(strip.getAttribute("data-fade")).toBe("both");

    // 점을 켠다 → scrollLeft(120)가 고른 탭(overview, 0)으로 끌려가면 안 된다
    const withDot = ITEMS.map((item) => (item.id === "models" ? { ...item, attention: true } : item));
    act(() => {
      root?.render(
        createElement(
          MemoryRouter,
          null,
          createElement(UnderlineTabs<TabId>, {
            label: "관리 구획",
            items: withDot,
            activeId: "overview",
            trailing: TRAILING,
            testId: "tabs",
          })
        )
      );
    });
    expect(scrollLeft).toBe(120);

    // 점을 끄면서 줄 너비가 그릇 안으로 줄어든 상황을 모의 → 흐림은 다시 재서 사라지고, scrollLeft는 건드리지 않는다
    scrollWidth = 300;
    scrollLeft = 0;
    act(() => {
      root?.render(
        createElement(
          MemoryRouter,
          null,
          createElement(UnderlineTabs<TabId>, {
            label: "관리 구획",
            items: ITEMS,
            activeId: "overview",
            trailing: TRAILING,
            testId: "tabs",
          })
        )
      );
    });
    expect(strip.hasAttribute("data-fade")).toBe(false);
  });
});

describe("컴파일된 CSS 값과 밝게 · 어둡게 초점 대비", () => {
  it("치수 · 밑줄 · 굵기 · 점 · 가로 스크롤 · 손가락 44px 규칙이 tokens.css에서 실제 컴파일된다", async () => {
    const css = await compileTokensCss([
      "underline-tab-height",
      "underline-tab-strip",
      "tray-strip",
      "touch-pan-y",
      "px-3",
      "border-b-2",
      "border-b-0",
      "border-ink",
      "font-medium",
      "font-semibold",
      "text-label",
      "size-tab-dot",
      "underline-tab-hint",
      "focus-visible:focus-ring",
    ]);
    // 가리킴은 배경이 아니라 고르지 않은 탭의 옅은 밑줄이다(#8127).
    expect(css).toMatch(/\.underline-tab-hint(?:[\s\S]*&)?:not\(\[aria-current\]\):hover::after \{[\s\S]*?opacity:\s*1/);

    expect(TOKENS_CSS).toMatch(/--spacing-tab:\s*36px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-tab-dot:\s*6px;/);
    expect(css).toMatch(/\.underline-tab-height[\s\S]*min-block-size:\s*var\(--spacing-tab\)/);
    expect(css).toMatch(/hover:\s*none[\s\S]*min-block-size:\s*var\(--tap-target\)/);
    expect(css).toMatch(/\.underline-tab-strip[\s\S]*--strip-chevron:\s*var\(--spacing-4\)/);
    expect(css).toMatch(/\.underline-tab-strip[\s\S]*--strip-fade:\s*var\(--spacing-6\)/);
    expect(css).toMatch(/\.underline-tab-strip[\s\S]*--strip-fade-start:\s*var\(--strip-fade\)/);
    expect(css).toMatch(/\.underline-tab-strip[\s\S]*--strip-fade-end:\s*var\(--strip-fade\)/);
    expect(css).toMatch(
      /\[data-fade-tight="start"\][\s\S]*--strip-fade-start:\s*var\(--strip-chevron\)/
    );
    expect(css).toMatch(
      /\[data-fade-tight="end"\][\s\S]*--strip-fade-end:\s*var\(--strip-chevron\)/
    );
    expect(css).toMatch(/\.underline-tab-strip[\s\S]*scroll-padding-inline:\s*var\(--strip-fade\)/);
    expect(css).toMatch(/\.underline-tab-strip[\s\S]*overflow-x:\s*auto/);
    expect(css).toMatch(
      /\.underline-tab-strip[\s\S]*\[data-fade="start"\][\s\S]*mask-image:\s*linear-gradient\([^)]*transparent\s+var\(--strip-chevron\),\s*var\(--ink\)\s+var\(--strip-fade-start\)/
    );
    expect(css).toMatch(
      /\.underline-tab-strip[\s\S]*\[data-fade="end"\][\s\S]*mask-image:\s*linear-gradient\([^)]*transparent\s+var\(--strip-chevron\),\s*var\(--ink\)\s+var\(--strip-fade-end\)/
    );
    expect(css).toMatch(
      /\.underline-tab-strip[\s\S]*\[data-fade="both"\][\s\S]*mask-image:\s*linear-gradient\([^)]*transparent\s+var\(--strip-chevron\),\s*var\(--ink\)\s+var\(--strip-fade-start\)[\s\S]*transparent\s+calc\(100%\s*-\s*var\(--strip-chevron\)\)/
    );
    expect(css).toMatch(/\.touch-pan-y[\s\S]*--tw-pan-y:\s*pan-y/);
    // 첨부 줄(tray-strip)의 16px 흐림은 그대로 유지된다.
    expect(css).toMatch(/\.tray-strip[\s\S]*--strip-fade:\s*var\(--spacing-4\)/);
    expect(css).toMatch(/\.px-3[\s\S]*padding-inline:\s*var\(--spacing-3\)/);
    expect(css).toMatch(/\.border-b-2[\s\S]*border-bottom-width:\s*2px/);
    expect(css).toMatch(/\.border-b-0[\s\S]*border-bottom-width:\s*0px/);
    expect(css).toMatch(/\.font-medium[\s\S]*font-weight:\s*500/);
    expect(css).toMatch(/\.font-semibold[\s\S]*font-weight:\s*600/);
    expect(css).toMatch(/\.size-tab-dot[\s\S]*width:\s*var\(--spacing-tab-dot\)/);
    expect(css).toMatch(/\.size-tab-dot[\s\S]*height:\s*var\(--spacing-tab-dot\)/);
    expect(css).toMatch(/outline:\s*2px solid var\(--focus-ring-ink,\s*var\(--accent\)\)/);
  });

  it("초점 고리(--accent)는 밝게 · 어둡게 모두 바탕(--surface · --surface-hover)과 대비 3:1 이상이다", () => {
    const tokens = parseLightDarkTokens(TOKENS_CSS);
    for (const [scheme, index] of [
      ["light", 0],
      ["dark", 1],
    ] as const) {
      const ring = tokens.accent[index];
      const surface = tokens.surface[index];
      const hover = tokens["surface-hover"][index];
      expect(contrast(ring, surface), `${scheme} ring on surface`).toBeGreaterThanOrEqual(3);
      expect(contrast(ring, hover), `${scheme} ring on surface-hover`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("부품 장부(components.md)와 일곱 언어 사전 장부", () => {
  it("components.md의 「탭」 줄이 부품 파일 · 견본 · 시험을 가리키고 「공용 부품이 없는 일」에서 빠졌다", () => {
    const tabRow = LEDGER_MD.split("\n").find((line) => line.startsWith("| 탭 |"));
    expect(tabRow).toBeDefined();
    expect(tabRow).toContain("ui/underline-tabs.tsx");
    expect(tabRow).toContain("Gallery.tsx");
    expect(tabRow).toContain("underlineTabs.test.tsx");
    expect(tabRow).toContain("underline-tabs.browser.test.ts");

    const missingLine = LEDGER_MD.split("\n").find((line) =>
      line.includes("공용 부품이 **없는** 일은")
    );
    expect(missingLine).toBeDefined();
    expect(missingLine).not.toMatch(/·\s*탭\s*·/);

    // 「규격 없음의 수」 요약의 칸별 수와 표 16줄 × (웹 · 폰)의 칸별 집계 및 합계가 일치하는지 검산한다.
    const countSection =
      /^## 규격 없음의 수\n([\s\S]*?)(?=^## )/m.exec(LEDGER_MD)?.[1] ?? "";
    const summaryCounts: Record<string, number> = {};
    for (const match of countSection.matchAll(
      /^\|\s*(?:\*\*)?([^|*]+?)(?:\*\*)?\s*\|\s*(?:\*\*)?(\d+)(?:\*\*)?\s*\|/gm
    )) {
      const label = match[1]?.trim();
      if (label) summaryCounts[label] = Number(match[2]);
    }
    const total = Object.values(summaryCounts).reduce((acc, n) => acc + n, 0);

    const tableSection =
      /^## 일 → 부품 → 규격 → 견본 → 시험\n([\s\S]*?)(?=^## )/m.exec(LEDGER_MD)?.[1] ?? "";
    const dataRows = tableSection
      .split("\n")
      .filter((line) => line.startsWith("|") && !/^\|[-| ]+\|$/.test(line))
      .slice(1);

    const tableCounts: Record<string, number> = {
      없음: 0,
      부분: 0,
      있음: 0,
      "해당 없음": 0,
    };
    for (const row of dataRows) {
      const cols = row
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim());
      for (const specCell of [cols[3] ?? "", cols[4] ?? ""]) {
        const matched = /^(해당 없음|없음|부분|있음)(?:\s|—|$)/.exec(specCell);
        expect(matched, `규격 칸 판정 해석 실패: ${specCell}`).not.toBeNull();
        const key = matched![1]!;
        tableCounts[key] = (tableCounts[key] ?? 0) + 1;
      }
    }

    expect(summaryCounts).toEqual(tableCounts);
    expect(total).toBe(dataRows.length * 2);
  });

  it("새 사전 키가 일곱 언어 장부 모두에 비어 있지 않은 글로 들어 있다", () => {
    const locales = ["en-US", "ko-KR", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const;
    const requiredKeys = [
      "common.tabs.needsAttention",
      "common.galleryTabs.heading",
      "common.galleryTabs.navLabel",
      "common.galleryTabs.selected",
      "common.galleryTabs.hovered",
      "common.galleryTabs.attention",
      "common.galleryTabs.trailing",
      "common.galleryTabs.narrow580",
      "common.galleryTabs.narrow320",
      "common.galleryTabs.tabOverview",
      "common.galleryTabs.tabAgents",
      "common.galleryTabs.tabModels",
      "common.galleryTabs.tabExternal",
      "common.galleryTabs.tabMemory",
      "common.galleryTabs.tabPersonal",
    ] as const;

    for (const locale of locales) {
      const path = join(REPO_ROOT, "packages", "momo-core", "src", "i18n", "catalogs", locale, "common.json");
      const json = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
      for (const key of requiredKeys) {
        expect(typeof json[key], `${locale} ${key}`).toBe("string");
        expect(json[key].trim().length, `${locale} ${key}`).toBeGreaterThan(0);
      }
    }
  });
});
