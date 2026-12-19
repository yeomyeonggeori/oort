// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPEARANCE_LAYOUT, type AppearanceCardId } from "@momo/core/design/customizeMap";
import { reloadAppearanceForTest } from "@/design/theme";
import { reloadLinkPreviewPreferenceForTest } from "@/features/timeline/linkPreviewPreference";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { AppearanceSection } from "../AppearanceSection";
import { SettingsSection } from "../shell/SettingsSection";
import { AppearanceJumpBar } from "./AppearanceJumpBar";
import { APPEARANCE_JUMP_ITEMS, APPEARANCE_SECTION_ID, focusAppearanceSection } from "./appearanceSections";

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let originalScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  await Promise.all([import("./ThemeGallery"), import("./AccentGroup")]);
}, 60_000);

beforeEach(() => {
  localStorage.clear();
  reloadAppearanceForTest();
  reloadLinkPreviewPreferenceForTest(localStorage);
  originalScrollIntoView = Element.prototype.scrollIntoView;
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  if (originalScrollIntoView === undefined) {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  } else {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
  vi.unstubAllGlobals();
  localStorage.clear();
  reloadAppearanceForTest();
  reloadLinkPreviewPreferenceForTest(localStorage);
});

function mount(tree: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(tree);
  });
  return host;
}

function mountKorean(): HTMLElement {
  return mount(
    <LocaleProvider locale={korean}>
      <AppearanceSection />
    </LocaleProvider>
  );
}

function buttonOf(container: HTMLElement, id: AppearanceCardId): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="appearance-jump-${id}"]`);
  expect(button, id).not.toBeNull();
  return button!;
}

function sectionHeadingOf(container: HTMLElement, id: AppearanceCardId): HTMLElement {
  const heading = container.querySelector<HTMLElement>(`section[id="${APPEARANCE_SECTION_ID[id]}"] > div h2`);
  expect(heading, id).not.toBeNull();
  return heading!;
}

describe("AppearanceJumpBar — 구조와 사전", () => {
  it("건너뛰기 줄 차례와 id가 꾸미기 지도(APPEARANCE_LAYOUT)와 일치한다", () => {
    expect(APPEARANCE_JUMP_ITEMS.map((item) => item.id)).toEqual(APPEARANCE_LAYOUT.map((card) => card.card));
  });

  it("한국어·영어 사전을 읽고 첫 묶음을 현재 위치로 표시한다", () => {
    const koHost = mountKorean();
    const nav = koHost.querySelector<HTMLElement>('[data-testid="appearance-jump-bar"]');
    expect(nav?.tagName).toBe("NAV");
    expect(nav?.getAttribute("aria-label")).toBe("모양 설정 건너뛰기");
    const koLabels = [...koHost.querySelectorAll('button[data-testid^="appearance-jump-"]')].map((el) => el.textContent);
    expect(koLabels).toEqual(["이 세팅", "색상", "배경", "글꼴", "대화 표시", "부품 모양", "내 테마"]);
    expect(buttonOf(koHost, "thisSetting").getAttribute("aria-current")).toBe("location");
    expect(buttonOf(koHost, "myThemes").getAttribute("aria-current")).toBeNull();

    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;

    const enHost = mount(createElement(AppearanceSection));
    const enNav = enHost.querySelector<HTMLElement>('[data-testid="appearance-jump-bar"]');
    expect(enNav?.getAttribute("aria-label")).toBe("Jump to appearance section");
    const enLabels = [...enHost.querySelectorAll('button[data-testid^="appearance-jump-"]')].map((el) => el.textContent);
    expect(enLabels).toEqual(["This setup", "Colors", "Background", "Font", "Display", "Component shape", "My themes"]);
  });

  it("한국어 화면에서 일곱 묶음의 제목이 정해진 글자 그대로다", () => {
    const koHost = mountKorean();
    const ids: AppearanceCardId[] = ["thisSetting", "color", "backdrop", "font", "display", "componentShape", "myThemes"];
    const headings = ids.map((id) => sectionHeadingOf(koHost, id).textContent);
    expect(headings).toEqual(["이 세팅", "색상", "배경", "글꼴", "대화 표시", "부품 모양", "내 테마"]);
  });

  it("영어 화면에서 건너뛰기 줄의 알약 이름과 도착한 묶음 제목의 말이 모두 같다", () => {
    const enHost = mount(createElement(AppearanceSection));
    const ids: AppearanceCardId[] = ["thisSetting", "color", "backdrop", "font", "display", "componentShape", "myThemes"];
    for (const id of ids) {
      const btn = buttonOf(enHost, id);
      act(() => {
        btn.click();
      });
      const heading = sectionHeadingOf(enHost, id);
      expect(document.activeElement, `activeElement after clicking ${id}`).toBe(heading);
      expect(heading.textContent, `english title matches jump pill for ${id}`).toBe(btn.textContent);
    }
    const enHeadings = ids.map((id) => sectionHeadingOf(enHost, id).textContent);
    expect(enHeadings).toEqual(["This setup", "Colors", "Background", "Font", "Display", "Component shape", "My themes"]);
  });

  it("항목이 비어 있으면 건너뛰기 줄을 그리지 않는다", () => {
    const emptyHost = mount(<AppearanceJumpBar items={[]} active="color" onJump={() => {}} />);
    expect(emptyHost.querySelector('[data-testid="appearance-jump-bar"]')).toBeNull();
  });
});

describe("AppearanceJumpBar — 포인터와 자판 도착 · 처음·마지막 초점 경계", () => {
  it("포인터 클릭으로 처음·중간·마지막 모든 묶음에 스크롤하고 해당 제목(h2)으로 초점을 옮긴다", () => {
    const scrolled: Array<{ id: string; options: unknown }> = [];
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled.push({ id: this.id, options });
    };

    const page = mountKorean();
    const ids: AppearanceCardId[] = ["thisSetting", "color", "backdrop", "font", "display", "componentShape", "myThemes"];
    for (const id of ids) {
      const btn = buttonOf(page, id);
      act(() => {
        btn.click();
      });
      const heading = sectionHeadingOf(page, id);
      expect(document.activeElement, `activeElement after clicking ${id}`).toBe(heading);
      expect(btn.getAttribute("aria-current")).toBe("location");
      const currentButtons = [...page.querySelectorAll('button[data-testid^="appearance-jump-"][aria-current="location"]')];
      expect(currentButtons).toHaveLength(1);
    }
    expect(scrolled).toEqual(
      ids.map((id) => ({ id: APPEARANCE_SECTION_ID[id], options: { block: "start", behavior: "smooth" } }))
    );
  });

  it("동작 줄이기(prefers-reduced-motion: reduce)에서는 smooth 대신 auto로 스크롤한다", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const calls: unknown[] = [];
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      calls.push(options);
    };

    const page = mountKorean();
    act(() => {
      buttonOf(page, "myThemes").click();
    });
    expect(calls).toEqual([{ block: "start", behavior: "auto" }]);
    expect(document.activeElement).toBe(sectionHeadingOf(page, "myThemes"));
  });

  it("방향키 · Home · End는 처음과 마지막 항목에서 밖으로 새지 않고 목록 안에서만 이동한다", () => {
    const page = mountKorean();
    const first = buttonOf(page, "thisSetting");
    const second = buttonOf(page, "color");
    const last = buttonOf(page, "myThemes");

    first.focus();
    expect(document.activeElement).toBe(first);

    // 처음 항목에서 ←/↑는 마지막 항목으로 순환(body나 엉뚱한 요소로 새지 않는다).
    act(() => {
      first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(last);

    // 마지막 항목에서 →/↓는 처음 항목으로 순환.
    act(() => {
      last.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(first);

    act(() => {
      first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(second);

    act(() => {
      second.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(first);

    // End -> 마지막, Home -> 처음.
    act(() => {
      first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(last);

    act(() => {
      last.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(first);

    // 수정 키(Alt/Meta/Ctrl)와 함께 누른 화살표는 가로채지 않는다.
    const altLeft = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true });
    act(() => {
      first.dispatchEvent(altLeft);
    });
    expect(altLeft.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it("묶음 안 컨트롤에 초점이 들어가면 건너뛰기 줄의 현재 위치 표시가 그 묶음을 따른다", () => {
    const page = mountKorean();
    const fontPicker = page.querySelector<HTMLButtonElement>('[data-testid="font-sans-picker"]');
    expect(fontPicker).not.toBeNull();
    act(() => {
      fontPicker!.focus();
    });
    expect(buttonOf(page, "font").getAttribute("aria-current")).toBe("location");
    expect(buttonOf(page, "thisSetting").getAttribute("aria-current")).toBeNull();
  });

  it("제목이 없는 묶음이 생겨도 묶음 자체(section[tabindex=-1])로 초점이 도착한다", () => {
    const page = mount(
      <div>
        <AppearanceJumpBar
          items={[{ id: "backdrop", sectionId: APPEARANCE_SECTION_ID.backdrop, labelKey: "settings.appearance.jumpBackdrop" }]}
          active="backdrop"
          onJump={(id) => {
            if (host) focusAppearanceSection(host, id);
          }}
        />
        <SettingsSection id={APPEARANCE_SECTION_ID.backdrop}>
          <button type="button">컨트롤</button>
        </SettingsSection>
      </div>
    );
    const section = page.querySelector<HTMLElement>(`section[id="${APPEARANCE_SECTION_ID.backdrop}"]`)!;
    expect(section.querySelector("h2")).toBeNull();
    expect(section.getAttribute("tabindex")).toBe("-1");
    act(() => {
      buttonOf(page, "backdrop").click();
    });
    expect(document.activeElement).toBe(section);
  });
});
