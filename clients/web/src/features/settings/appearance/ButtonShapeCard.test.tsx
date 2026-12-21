// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadMessageCatalog } from "@momo/core/i18n";
import {
  BUTTON_SHAPES,
  BUTTON_SHAPE_ATTRIBUTE,
  BUTTON_SHAPE_STORAGE_KEY,
  resetButtonShape,
  setButtonShape,
} from "@/design/buttonShape";
import { reloadAppearanceForTest, setAccent, setTheme, setThemeRef } from "@/design/theme";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { ButtonShapeCard } from "./ButtonShapeCard";

// 카드 「부품 모양」 (#7661, ADR-0186 증보 v10 C10-16, 시안 8 C15).
// 각 단정은 제품의 실제 줄을 깨면 빨강이 된다:
// - 라디오 묶음/고른 것 1/←→ 이동: `handleRadioKeyDown`이나 `name`을 깨면 실패
// - 즉시 저장·적용 & 「처음 값으로」 뒤 저장 0개: `setButtonShape`/`resetButtonShape` 호출을 빼면 실패
// - 설명 문구 금칙어 0: 닿지 않는 부품 이름을 넣으면 실패
// - 영어 화면 한글 0 · 7개 언어 사전 키 완비: 손으로 적은 문구나 누락 키가 있으면 실패

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});

beforeEach(() => {
  resetButtonShape();
  localStorage.clear();
  reloadAppearanceForTest();
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  resetButtonShape();
  localStorage.clear();
  reloadAppearanceForTest();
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

const mountKorean = () =>
  mount(
    <LocaleProvider locale={korean}>
      <ButtonShapeCard />
    </LocaleProvider>
  );

const mountEnglish = () => mount(createElement(ButtonShapeCard));

describe("ButtonShapeCard — 구조 · 설명 · 라디오 묶음", () => {
  it("카드 「부품 모양」 · 줄 「단추 모양」과 견본 셋(알약 · 둥근 네모 · 각진)을 라디오 묶음으로 그린다", () => {
    const page = mountKorean();
    expect(page.querySelector("section > div h2")?.textContent).toBe("부품 모양");
    const row = page.querySelector<HTMLElement>('[data-testid="button-shape-row"]');
    expect(row).not.toBeNull();
    expect(row?.querySelector(":scope > div > div")?.textContent).toBe("단추 모양");

    const group = page.querySelector<HTMLFieldSetElement>('[data-testid="button-shape-group"]');
    expect(group?.tagName).toBe("FIELDSET");
    const radios = [...(group?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? [])];
    expect(radios.map((r) => r.value)).toEqual([...BUTTON_SHAPES]);
    expect(radios.map((r) => r.checked)).toEqual([true, false, false]);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);

    const names = [...page.querySelectorAll('[data-testid^="button-shape-name-"]')].map((el) => el.textContent);
    expect(names).toEqual(["알약", "둥근 네모", "각진"]);

    // 값을 고르지 않은 처음 상태에서는 저장 값 0, 루트 속성 없음.
    expect(localStorage.getItem(BUTTON_SHAPE_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBeNull();
  });

  it("설명 문장은 따라가는 부품만 말하고 닿지 않는 부품 이름은 0번 나온다", () => {
    const koPage = mountKorean();
    const koDesc = koPage.querySelector('[data-testid="button-shape-row"] > div > div:nth-child(2)')?.textContent ?? "";
    expect(koDesc).toContain("단추");
    expect(koDesc).toContain("아이콘 단추");
    expect(koDesc).toContain("보내기 단추");
    for (const forbidden of ["칩", "배지", "입력 그릇", "카드", "모달", "메뉴", "얼굴 사진"]) {
      expect(koDesc, forbidden).not.toContain(forbidden);
    }

    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;

    const enPage = mountEnglish();
    const enDesc = enPage.querySelector('[data-testid="button-shape-row"] > div > div:nth-child(2)')?.textContent ?? "";
    for (const forbidden of ["chip", "badge", "input", "card", "modal", "dialog", "menu", "avatar"]) {
      expect(enDesc.toLowerCase(), forbidden).not.toContain(forbidden);
    }
  });
});

describe("ButtonShapeCard — 즉시 적용 · 화살표 이동 · 「처음 값으로」 · 테마 독립", () => {
  it("견본을 고르면 저장과 루트 속성이 바로 바뀌고, 「처음 값으로」 뒤 저장 값은 0개 · 화면은 알약이다", () => {
    const page = mountKorean();
    const radio = (shape: (typeof BUTTON_SHAPES)[number]) =>
      page.querySelector<HTMLInputElement>(`[data-testid="button-shape-radio-${shape}"]`)!;

    act(() => radio("rounded").click());
    expect(localStorage.getItem(BUTTON_SHAPE_STORAGE_KEY)).toBe("rounded");
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBe("rounded");
    expect(radio("rounded").checked).toBe(true);
    expect(page.querySelector('[data-testid="button-shape-option-rounded"]')?.hasAttribute("data-selected")).toBe(true);

    act(() => radio("square").click());
    expect(localStorage.getItem(BUTTON_SHAPE_STORAGE_KEY)).toBe("square");
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBe("square");
    expect(radio("square").checked).toBe(true);

    // 아랫줄 문구와 「처음 값으로」
    expect(page.querySelector('[data-testid="button-shape-note"]')?.textContent).toBe(
      "테마를 바꿔도 단추 모양은 그대로 남아요."
    );
    const resetBtn = page.querySelector<HTMLButtonElement>('[data-testid="button-shape-reset"]')!;
    expect(resetBtn.textContent).toBe("처음 값으로");

    act(() => resetBtn.click());
    expect(localStorage.getItem(BUTTON_SHAPE_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBeNull();
    expect(radio("pill").checked).toBe(true);
    expect(page.querySelector('[data-testid="button-shape-option-pill"]')?.hasAttribute("data-selected")).toBe(true);
  });

  it("← → 화살표 키로 라디오 선택과 초점이 순환 이동한다", () => {
    const page = mountKorean();
    const pill = page.querySelector<HTMLInputElement>('[data-testid="button-shape-radio-pill"]')!;
    const rounded = page.querySelector<HTMLInputElement>('[data-testid="button-shape-radio-rounded"]')!;
    const square = page.querySelector<HTMLInputElement>('[data-testid="button-shape-radio-square"]')!;

    pill.focus();
    expect(document.activeElement).toBe(pill);

    act(() => {
      pill.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(rounded);
    expect(rounded.checked).toBe(true);
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBe("rounded");

    act(() => {
      rounded.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(square);
    expect(square.checked).toBe(true);
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBe("square");

    act(() => {
      square.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(rounded);
    expect(rounded.checked).toBe(true);
  });

  it("강조색 · 테마 · 색 모드를 바꿔도 고른 단추 모양이 그대로 남는다", () => {
    setButtonShape("rounded");
    const page = mountKorean();
    expect(page.querySelector<HTMLInputElement>('[data-testid="button-shape-radio-rounded"]')?.checked).toBe(true);

    setThemeRef("graphite");
    setAccent("gamram");
    setTheme("dark");

    expect(localStorage.getItem(BUTTON_SHAPE_STORAGE_KEY)).toBe("rounded");
    expect(document.documentElement.getAttribute(BUTTON_SHAPE_ATTRIBUTE)).toBe("rounded");
  });
});

describe("ButtonShapeCard — 다국어", () => {
  it("영어 화면에 한글이 0글자이고 일곱 언어 장부에 새 키가 모두 있다", async () => {
    const enPage = mountEnglish();
    expect(enPage.textContent ?? "").not.toMatch(/[가-힣]/);

    const keys = [
      "settings.buttonShape.title",
      "settings.buttonShape.label",
      "settings.buttonShape.description",
      "settings.buttonShape.groupLegend",
      "settings.buttonShape.pill",
      "settings.buttonShape.rounded",
      "settings.buttonShape.square",
      "settings.buttonShape.samplePrimary",
      "settings.buttonShape.persistNote",
      "settings.buttonShape.reset",
    ] as const;

    for (const locale of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const catalog = await loadMessageCatalog(locale);
      for (const key of keys) {
        expect(Object.hasOwn(catalog, key), `${locale} ${key}`).toBe(true);
      }
    }
  });
});
