// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FontFamilyRows } from "./FontFamilyRows";
import {
  APPEARANCE_STORAGE_KEY,
  APPEARANCE_STORAGE_KEY_V1,
  getAppearance,
  reloadAppearanceForTest,
} from "@/design/theme";
import { setMissingUserFontNames } from "@/design/userFont";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let hostEl: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});
beforeEach(() => {
  localStorage.clear();
  setMissingUserFontNames({ sans: null, mono: null });
  reloadAppearanceForTest();
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  hostEl?.remove();
  hostEl = null;
  localStorage.clear();
  setMissingUserFontNames({ sans: null, mono: null });
  reloadAppearanceForTest();
  vi.unstubAllGlobals();
});

function mount(tree: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  hostEl = host;
  root = createRoot(host);
  act(() => root?.render(<LocaleProvider locale={korean}>{tree}</LocaleProvider>));
  return host;
}

function byId<T extends HTMLElement>(scope: ParentNode, id: string): T {
  const node = scope.querySelector<T>(`[data-testid="${id}"]`);
  expect(node, id).not.toBeNull();
  return node!;
}

function pickFromList(host: HTMLElement, prefix: "font-sans" | "font-mono", value: string) {
  act(() => byId<HTMLButtonElement>(host, `${prefix}-picker`).click());
  const listbox = byId<HTMLElement>(document, `${prefix}-listbox`);
  const option = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (el) => el.getAttribute("data-value") === value
  );
  expect(option, `${prefix} option ${value}`).not.toBeUndefined();
  act(() => option!.click());
}

const stored = () =>
  JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}") as Record<string, unknown>;

describe("FontFamilyRows: 목록에서 고르기", () => {
  it("starts on system fonts with no manual input controls, reset disabled, and no custom variable", () => {
    const host = mount(createElement(FontFamilyRows));
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-mono-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-sans-manual-toggle"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-mono-manual-toggle"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-sans-apply"]')).toBeNull();
    expect(host.querySelector("datalist")).toBeNull();
    expect(byId<HTMLButtonElement>(host, "font-reset").disabled).toBe(true);
    expect(document.documentElement.hasAttribute("data-font-sans")).toBe(false);
  });

  it("applies a chosen body font from the list, stores it, and falls back through var(--font-sans)", async () => {
    vi.stubGlobal("queryLocalFonts", async () => [{ family: "Pretendard" }, { family: "Menlo" }]);
    const host = mount(createElement(FontFamilyRows));
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    pickFromList(host, "font-sans", "Pretendard");
    expect(getAppearance().fontSans).toBe("Pretendard");
    expect(stored().fontSans).toBe("Pretendard");
    expect(document.documentElement.getAttribute("data-font-sans")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe(
      '"Pretendard", var(--font-sans)'
    );
    expect(byId<HTMLButtonElement>(host, "font-reset").disabled).toBe(false);
  });

  it("keeps the two fields independent", async () => {
    vi.stubGlobal("queryLocalFonts", async () => [{ family: "D2Coding" }, { family: "Menlo" }]);
    const host = mount(createElement(FontFamilyRows));
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    pickFromList(host, "font-mono", "D2Coding");
    expect(getAppearance().fontMono).toBe("D2Coding");
    expect(getAppearance().fontSans).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--font-user-mono")).toBe(
      '"D2Coding", var(--font-mono)'
    );
  });

  it("resets both fields to the system fonts, including clearing a missing saved font", async () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "system",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "LegacyMissingFont",
        fontMono: "D2Coding",
      })
    );
    reloadAppearanceForTest();
    vi.stubGlobal("queryLocalFonts", async () => [{ family: "D2Coding" }, { family: "Menlo" }]);
    const host = mount(createElement(FontFamilyRows));
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    expect(byId(host, "font-sans-missing").textContent).toContain("LegacyMissingFont");
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();

    act(() => byId<HTMLButtonElement>(host, "font-reset").click());
    expect(byId<HTMLButtonElement>(host, "font-sans-picker").getAttribute("data-value")).toBe("");
    expect(byId<HTMLButtonElement>(host, "font-mono-picker").getAttribute("data-value")).toBe("");
    expect(host.querySelector('[data-testid="font-sans-missing"]')).toBeNull();
    expect(stored().fontSans).toBeUndefined();
    expect(stored().fontMono).toBeUndefined();
    expect(document.documentElement.hasAttribute("data-font-sans")).toBe(false);
    expect(document.documentElement.hasAttribute("data-font-mono")).toBe(false);
  });

  it("restores a saved v2 font name in the picker trigger without rendering any manual input", () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "system",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "Pretendard",
      })
    );
    reloadAppearanceForTest();
    const host = mount(createElement(FontFamilyRows));
    expect(byId<HTMLButtonElement>(host, "font-sans-picker").getAttribute("data-value")).toBe(
      "Pretendard"
    );
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();
  });

  // AP-1a(#4186) AC 1: 저장이 v2로 옮겨 가도 **글꼴 설정이 사라지지 않는다**. v1 레코드를 읽어
  // 두 고르개에 그대로 채우고, 처음 바꾸는 순간 v2로 써서 이어 간다. v1 항목은 지우지 않는다.
  it("keeps both fonts when the person is still on the v1 record, and carries them into v2", async () => {
    const v1 = JSON.stringify({
      scheme: "dark",
      accent: "seongun",
      fontSans: "Pretendard",
      fontMono: "D2Coding",
    });
    localStorage.setItem(APPEARANCE_STORAGE_KEY_V1, v1);
    reloadAppearanceForTest();
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Pretendard" },
      { family: "D2Coding" },
      { family: "Menlo" },
    ]);
    const host = mount(createElement(FontFamilyRows));
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    expect(byId<HTMLButtonElement>(host, "font-sans-picker").getAttribute("data-value")).toBe(
      "Pretendard"
    );
    expect(byId<HTMLButtonElement>(host, "font-mono-picker").getAttribute("data-value")).toBe(
      "D2Coding"
    );
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe(
      '"Pretendard", var(--font-sans)'
    );

    // 한 칸을 바꾸면 v2가 처음 쓰이고, 바꾸지 않은 칸과 v1에서 온 나머지(스킴·신호)가 같이 간다.
    pickFromList(host, "font-mono", "Menlo");
    expect(stored()).toMatchObject({
      v: 2,
      scheme: "dark",
      signal: { preset: "seongun" },
      fontSans: "Pretendard",
      fontMono: "Menlo",
    });
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY_V1)).toBe(v1);
  });
});

describe("FontFamilyRows: 설치된 글꼴 목록", () => {
  it("explains the limited choices and hides the load button when queryLocalFonts is missing", () => {
    const host = mount(createElement(FontFamilyRows));
    expect(host.querySelector('[data-testid="font-list-load"]')).toBeNull();
    const listRowText = byId(host, "font-list").textContent ?? "";
    expect(listRowText).toContain("설치된 글꼴 목록을 읽을 수 없어");
    expect(listRowText).toContain("시스템 서체와 목록에 보이는 글꼴만 고를 수 있어요");
  });

  it("loads families into the picker and updates the browser hint copy", async () => {
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Menlo" },
      { family: "Pretendard" },
      { family: "Menlo" },
    ]);
    const host = mount(createElement(FontFamilyRows));
    expect(byId(host, "font-list").textContent).toContain("위 목록에 보여 줘요");
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    expect(byId(host, "font-list").textContent).toContain("설치된 글꼴 2개를 불러왔어요");
    expect(byId(host, "font-list").textContent).toContain("위 목록에서 고를 수 있어요");
    expect(byId(host, "font-list").textContent).not.toContain("이름으로 적");

    pickFromList(host, "font-sans", "Pretendard");
    expect(getAppearance().fontSans).toBe("Pretendard");
  });

  it("tells a denied permission in a sentence without referencing manual typing", async () => {
    vi.stubGlobal("queryLocalFonts", async () => {
      const error = new Error("denied");
      error.name = "NotAllowedError";
      throw error;
    });
    const host = mount(createElement(FontFamilyRows));
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    const text = byId(host, "font-list").textContent ?? "";
    expect(text).toContain("권한이 없어요");
    expect(text).not.toContain("직접 입력");
  });

  it("tells an unexpected failure apart from a denial", async () => {
    vi.stubGlobal("queryLocalFonts", async () => {
      throw new TypeError("boom");
    });
    const host = mount(createElement(FontFamilyRows));
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    const text = byId(host, "font-list").textContent ?? "";
    expect(text).toContain("불러오지 못했어요");
    expect(text).not.toContain("직접 입력");
  });

  it("disables the button and says it is loading while the call is pending", async () => {
    let finish: (value: { family: string }[]) => void = () => {};
    vi.stubGlobal("queryLocalFonts", () => new Promise((resolve) => (finish = resolve)));
    const host = mount(createElement(FontFamilyRows));
    act(() => byId<HTMLButtonElement>(host, "font-list-load").click());
    expect(byId<HTMLButtonElement>(host, "font-list-load").disabled).toBe(true);
    expect(byId(host, "font-list").textContent).toContain("불러오고 있어요");
    await act(async () => finish([{ family: "Menlo" }]));
    expect(byId<HTMLButtonElement>(host, "font-list-load").disabled).toBe(false);
  });
});
