// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CUSTOMIZE_MAP } from "@momo/core/design/customizeMap";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import type { AppIconName } from "@/lib/tauri";
import { AppearanceSection } from "../AppearanceSection";
import { AppIconCard } from "./AppIconCard";

// 맥 셸 흉내: 지금 입은 아이콘 하나, 부른 기록, 거절 스위치. `late`를 켜면 답을 바로 주지 않고 `waiting`에 부른 차례대로 쌓는다.
const shell = vi.hoisted(() => ({
  mac: true,
  worn: "night",
  refuse: false,
  asked: [] as string[],
  late: false,
  waiting: [] as { call: string; answer: (value: unknown) => void }[],
}));
const later = vi.hoisted(() => <T,>(call: string) =>
  new Promise<T>((answer) => shell.waiting.push({ call, answer: answer as (value: unknown) => void })),
);
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isMacDesktop: () => shell.mac,
  readAppIcon: async () => (shell.late ? later<AppIconName | null>("read") : (shell.worn as AppIconName)),
  setAppIcon: async (icon: AppIconName) => {
    shell.asked.push(icon);
    if (shell.late) return later<boolean>(icon);
    if (shell.refuse) return false;
    shell.worn = icon;
    return true;
  },
}));

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const ICONS = CUSTOMIZE_MAP.appIcon.shape.options;
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  await Promise.all([import("./ThemeGallery"), import("./AccentGroup")]);
}, 60_000);

beforeEach(() => {
  Object.assign(shell, { mac: true, worn: "night", refuse: false, asked: [], late: false, waiting: [] });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

async function mount(page: "card" | "section") {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<LocaleProvider locale={korean}>{page === "card" ? <AppIconCard /> : <AppearanceSection />}</LocaleProvider>);
  });
}

const radio = (name: string) => host.querySelector<HTMLInputElement>(`[data-testid="app-icon-radio-${name}"]`)!;
const chosen = () => ICONS.filter((name) => radio(name).checked);
const ringed = () => [...host.querySelectorAll("[data-selected]")].map((tile) => tile.textContent);

describe("앱 아이콘 카드가 서는 곳", () => {
  it("맥 앱: 「이 세팅」 다음에 서고 건너뛰기 줄에도 그 자리에 있다", async () => {
    await mount("section");
    const headings = [...host.querySelectorAll("section h2")].map((h) => h.textContent);
    expect(headings.slice(0, 3)).toEqual(["이 세팅", "앱 아이콘", "색상"]);
    const pills = [...host.querySelectorAll('[data-testid^="appearance-jump-"] button, button[data-testid^="appearance-jump-"]')];
    expect(pills.map((pill) => pill.textContent).slice(0, 3)).toEqual(["이 세팅", "앱 아이콘", "색상"]);
  });

  it.each([
    ["웹", { mac: false, narrow: false }],
    ["폰 폭으로 좁은 창", { mac: true, narrow: true }],
  ])("%s: 카드도 건너뛰기 자리도 없다", async (_name, { mac, narrow }) => {
    shell.mac = mac;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: narrow && query === "(width < 600px)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    await mount("section");
    expect(host.querySelector('[data-testid="appearance-jump-color"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="appearance-jump-appIcon"]')).toBeNull();
    expect(host.querySelector('[data-testid="app-icon-card"]')).toBeNull();
  });
});

describe("앱 아이콘 고르기", () => {
  it("여섯이 한 라디오 묶음이고, 지금 셸이 입은 것에 테가 선다", async () => {
    shell.worn = "ring2";
    await mount("card");
    const group = host.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("앱 아이콘");
    expect([...group.querySelectorAll("label")].map((tile) => tile.textContent)).toEqual([
      "밤하늘", "밝은 바탕", "어두운 바탕", "고리", "두 색 고리", "투명",
    ]);
    expect(new Set([...group.querySelectorAll("input")].map((input) => input.name)).size).toBe(1);
    // 이름마다 그 이름의 그림이다: 두 고리는 눈으로 봐야만 갈려서, 뒤바뀌어도 여섯은 여섯이다.
    for (const name of ICONS) {
      expect(radio(name).closest("label")!.querySelector("img")!.getAttribute("src")).toContain(`/app-icon-${name}.png`);
    }
    expect(chosen()).toEqual(["ring2"]);
    expect(ringed()).toEqual(["두 색 고리"]);
    expect(shell.asked).toEqual([]);
  });

  it("누르면 바로 바뀐다: 저장 단추가 없고 셸에 한 번 부른다", async () => {
    await mount("card");
    await act(async () => radio("light").click());
    expect(shell.asked).toEqual(["light"]);
    expect(chosen()).toEqual(["light"]);
    expect(host.querySelector("button")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("방향키로 옮기고 끝에서 돈다. ⌘와 함께 누른 것은 가로채지 않는다", async () => {
    await mount("card");
    const press = async (from: string, init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      await act(async () => void radio(from).dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(await press("night", { key: "ArrowLeft" })).toBe(true);
    expect(document.activeElement).toBe(radio("clear"));
    expect(await press("clear", { key: "ArrowDown" })).toBe(true);
    expect(await press("night", { key: "ArrowRight" })).toBe(true);
    expect(await press("light", { key: "ArrowRight", metaKey: true })).toBe(false);
    expect(shell.asked).toEqual(["clear", "night", "light"]);
    expect(document.activeElement).toBe(radio("light"));
    expect(chosen()).toEqual(["light"]);
  });

  it("셸이 거절하면 입고 있던 것으로 돌아가 말하고, 다음에 되면 그 말을 거둔다", async () => {
    shell.worn = "dark";
    shell.refuse = true;
    await mount("card");
    await act(async () => radio("ring").click());
    expect(chosen()).toEqual(["dark"]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("앱 아이콘을 바꾸지 못했어요. 다시 눌러 주세요.");
    shell.refuse = false;
    await act(async () => radio("ring").click());
    expect(chosen()).toEqual(["ring"]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("늦게 온 답은 그새 새로 고른 것을 덮지 않는다", async () => {
    shell.late = true;
    await mount("card");
    // 가장 오래 기다린 `call`에 답한다.
    const answer = (call: string, value: unknown) =>
      act(async () => {
        const at = shell.waiting.findIndex((one) => one.call === call);
        shell.waiting.splice(at, 1)[0]!.answer(value);
      });
    // 처음 읽은 답이 누른 다음에 온다.
    await act(async () => radio("ring").click());
    await answer("read", "night");
    expect(chosen()).toEqual(["ring"]);
    // 앞에서 고른 것의 실패가 뒤에 고른 것의 성공보다 늦게 온다.
    await act(async () => radio("dark").click());
    await answer("dark", true);
    await answer("ring", false);
    await answer("read", "night");
    expect(shell.waiting).toEqual([]);
    expect(chosen()).toEqual(["dark"]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
