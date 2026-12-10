// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { TERMINAL_APP_BINDINGS } from "@momo/core/features/workbench/keymap";
import { resetShortcutBindingsForTest, setBinding } from "@/app/shortcutBindings";
import { OnboardingDoneStep } from "./OnboardingDoneStep";

// 끝 장(O5)의 단축키 줄은 단축키 정본에서 읽는다(#6816). 사람이 키를 바꾸면 이 줄도 바뀌고,
// 맥 앱에만 있는 터미널 줄은 브라우저에서 서지 않는다.
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  resetShortcutBindingsForTest();
  localStorage.clear();
});

function render(desktop: boolean, platform: "mac" | "other" = "mac"): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(OnboardingDoneStep, {
        headingId: "done-heading",
        desktop,
        connectedHandle: null,
        platform,
      })
    )
  );
  return host;
}

function rows(el: HTMLElement): { id: string | null; label: string; keys: string[] }[] {
  return [...el.querySelectorAll<HTMLElement>("[data-shortcut]")].map((row) => ({
    id: row.getAttribute("data-shortcut"),
    label: row.querySelector("dt")?.textContent ?? "",
    keys: [...row.querySelectorAll("kbd")].map((kbd) => kbd.textContent ?? ""),
  }));
}

describe("끝 장의 단축키 줄 (#6816)", () => {
  it("맥 앱: 검색과 이동 · 사이드바 · 터미널 셋, 키 글자는 정본의 것", () => {
    const dock = TERMINAL_APP_BINDINGS.find((binding) => binding.id === "toggle-dock");
    expect(rows(render(true))).toEqual([
      { id: "search", label: "Search and jump", keys: ["⌘K"] },
      { id: "sidebar", label: "Collapse or expand the sidebar", keys: ["⌘B"] },
      { id: "terminal", label: "Open the terminal", keys: [...(dock?.keycaps ?? [])] },
    ]);
  });

  it("브라우저: 맥 앱에만 있는 터미널 줄이 서지 않는다", () => {
    expect(rows(render(false)).map((row) => row.id)).toEqual(["search", "sidebar"]);
  });

  it("사람이 바꾼 키를 따라간다(글자를 따로 적지 않았다는 증거)", () => {
    setBinding("open-quick-switcher", { code: "KeyJ", shift: false, alt: false });
    expect(rows(render(true))[0]?.keys).toEqual(["⌘J"]);
  });

  it("맥이 아닌 곳에서는 ⌘를 Ctrl로 적는다", () => {
    expect(rows(render(false, "other"))[0]?.keys).toEqual(["Ctrl+K"]);
  });

  it("제목은 낭독이 읽고 초점을 받을 수 있다(장이 바뀌면 틀이 초점을 보낸다)", () => {
    const el = render(true);
    const heading = el.querySelector("h1");
    expect(heading?.id).toBe("done-heading");
    expect(heading?.tabIndex).toBe(-1);
    expect(el.querySelector("section")?.getAttribute("aria-labelledby")).toBe("done-heading");
  });
});
