// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_THEME_CACHE_ENTRY } from "@momo/core/design/themeCache";
import { WEB_USER_THEMES_ENTRY, type UserTheme } from "@momo/core/design/userTheme";
import { APPEARANCE_STORAGE_KEY, getAppearance, reloadAppearanceForTest, updateAppearance } from "@/design/theme";
import { catalogEntries, catalogPresetOutcomes } from "@momo/core/design/deriveCatalog";
import { defaultSignalFor, lookVarsFor, presetsFor } from "@/design/themes/derived";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { getUserThemes, reloadUserThemesForTest } from "@/design/userThemes";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { MyThemesCard } from "./MyThemesCard";
import { SidebarColorRow } from "./SidebarColorRow";
import { ThemeCard } from "./ThemeCard";

// 「내 테마」 카드와 「사이드바 색」 줄(#6186): 키보드로 열 줄을 고치고 저장 · 21번째 거절 · 지우면 값 0 · 처음 값으로.

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  await Promise.all([import("./MyThemesBody"), import("./SidebarColorBody")]);
}, 60_000);

function reset() {
  localStorage.clear();
  reloadAppearanceForTest();
  reloadUserThemesForTest();
}
beforeEach(reset);
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  uninstallTabLocks();
  reset();
});

async function mount(node: React.ReactNode, ready: string): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(<LocaleProvider locale={korean}>{node}</LocaleProvider>));
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await vi.waitFor(() => expect(host?.querySelector(ready)).not.toBeNull(), { timeout: 15_000, interval: 10 });
  } finally {
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  }
  return host;
}

const q = <T extends HTMLElement = HTMLElement>(page: HTMLElement, id: string) => {
  const found = page.querySelector<T>(`[data-testid="${id}"]`);
  if (!found) throw new Error(`no ${id}`);
  return found;
};

/** 키보드로 적은 것처럼: 값을 바꾸고 input 이벤트를 보낸다(React가 듣는 길). */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const click = (el: HTMLElement) => act(() => el.click());

/** 타일의 ⋯ 메뉴를 키보드로 열고 `label` 항목을 고른다. */
async function pickFromMenu(page: HTMLElement, id: string, label: string) {
  const trigger = q(page, `my-theme-menu-${id}`);
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const item = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === label);
    if (!found) throw new Error("menu not open");
    return found;
  });
  click(item);
}

/** 이름 바꾸기 창에 이름을 적고 저장한다. */
async function renameFromMenu(page: HTMLElement, id: string, name: string) {
  await pickFromMenu(page, id, "이름 바꾸기");
  const dialog = await vi.waitFor(() => q(document.body, "my-theme-rename"));
  type(dialog.querySelector<HTMLInputElement>("input")!, name);
  click(q(document.body, "my-theme-rename-save"));
}

const theme = (n: number): UserTheme => ({ id: `mine-${n}`, name: `테마 ${n}`, base: "dawnsky", signal: null, overrides: { dark: { band: C.night } } });

function seed(list: UserTheme[]) {
  localStorage.setItem(WEB_USER_THEMES_ENTRY, JSON.stringify({ v: 1, themes: list }));
  reloadUserThemesForTest();
}

/** 시험 색(웹 린트가 색 글자를 막아 채널로 만든다). */
const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
const C = {
  night: hex(0x14, 0x1b, 0x2b),
  navy: hex(0x1c, 0x24, 0x40),
  slate: hex(0x5e, 0x6b, 0x85),
  blue: hex(0x2f, 0x5b, 0x8a),
  amber: hex(0xd4, 0xa7, 0x2c),
  paper: hex(0xff, 0xfd, 0xf8),
  ink: hex(0x11, 0x11, 0x11),
  coal: hex(0x0b, 0x0c, 0x0e),
};

/** 띠 거절 까닭 + 다음 길 한 줄. */
const BAND_REASON = "이 사이드바 색 위에서는 강조색이 잘 보이지 않아요. 강조색을 바꾸거나 더 밝거나 더 어두운 사이드바 색을 골라 보세요.";

const ROLES = ["signal", "canvas", "surface", "ink", "ink-muted", "agent", "ok", "warn", "danger", "band"];

describe("내 테마 카드", () => {
  beforeEach(() => {
    installWebLocks();
  });

  it("열 줄 모두 글자 입력(키보드로 닿는 input)이고, 고친 값을 저장하면 그 테마가 적용된다", async () => {
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    for (const role of ROLES) {
      const input = q<HTMLInputElement>(page, `my-theme-hex-${role}`);
      expect([input.tagName, input.tabIndex >= 0, input.disabled]).toEqual(["INPUT", true, false]);
    }
    type(q<HTMLInputElement>(page, "my-theme-hex-band"), C.navy);
    type(q<HTMLInputElement>(page, "my-theme-hex-ink-muted"), C.slate);
    expect(q(page, "my-theme-role-band").dataset.status).not.toBe("rejected");
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(getUserThemes()).toHaveLength(1));
    const saved = getUserThemes();
    expect(saved).toHaveLength(1);
    const mode = Object.keys(saved[0].overrides)[0] as "light" | "dark";
    expect(saved[0].overrides[mode]).toMatchObject({ band: C.navy, "ink-muted": C.slate });
    expect(getAppearance().theme).toBe(`user:${saved[0].id}`);
  });

  it("거절된 줄이 있으면 저장이 잠기고, 「처음 값으로」를 누르면 그 줄의 값이 저장소에 남지 않는다", async () => {
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    type(q<HTMLInputElement>(page, "my-theme-hex-danger"), C.blue);
    expect(q(page, "my-theme-role-danger").dataset.status).toBe("rejected");
    expect(q<HTMLButtonElement>(page, "my-theme-save").disabled).toBe(true);
    click(q(page, "my-theme-reset-danger"));
    type(q<HTMLInputElement>(page, "my-theme-hex-warn"), C.amber);
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(localStorage.getItem(WEB_USER_THEMES_ENTRY) ?? "").toContain(C.amber));
    const written = localStorage.getItem(WEB_USER_THEMES_ENTRY) ?? "";
    expect(written).not.toContain(C.blue);
    expect(written).toContain(C.amber);
  });

  it("21번째는 만들지 않고 까닭 문장이 선다", async () => {
    seed(Array.from({ length: 20 }, (_, i) => theme(i + 1)));
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    expect(q(page, "my-themes-count").textContent).toBe("20 / 20");
    click(q(page, "my-themes-create"));
    expect(page.querySelector('[data-testid="my-theme-editor"]')).toBeNull();
    expect(q(page, "my-themes-notice").textContent).toBe("내 테마가 20개예요. 하나를 지우고 다시 만들어 주세요.");
    expect(getUserThemes()).toHaveLength(20);
  });

  it("쓰는 중인 내 테마를 지우면 목록 · 외양 참조 · 부트 캐시 어디에도 그 테마의 값이 없다(그 테마에서 가져온 강조색 포함)", async () => {
    seed([theme(1), { ...theme(2), name: "밤바다", signal: { custom: C.blue }, overrides: { light: { surface: C.paper } } }]);
    updateAppearance({ theme: "user:mine-2", signal: { custom: C.blue } });
    localStorage.setItem(WEB_THEME_CACHE_ENTRY, JSON.stringify({ key: "4|user:mine-2|-", vars: { "--ink": C.ink } }));
    const page = await mount(<MyThemesCard />, '[data-testid="my-theme-menu-mine-2"]');
    // 메뉴(키보드로 연다) → 지우기 → 확인. 확인 단추는 선 뒤 잠깐(CONFIRM_ARM_MS) 눌림을 받지 않는다.
    const trigger = q(page, "my-theme-menu-mine-2");
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const item = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "지우기");
      if (!found) throw new Error("menu not open");
      return found;
    });
    click(item);
    await new Promise((resolve) => setTimeout(resolve, 600));
    click(await vi.waitFor(() => q(document.body, "my-theme-delete-confirm")));
    await vi.waitFor(() => expect(getUserThemes().map((entry) => entry.id)).toEqual(["mine-1"]));
    const stored = [WEB_USER_THEMES_ENTRY, APPEARANCE_STORAGE_KEY, WEB_THEME_CACHE_ENTRY].map((key) => localStorage.getItem(key) ?? "").join("\n");
    expect(["mine-2", "밤바다", C.paper, C.blue].filter((value) => stored.includes(value))).toEqual([]);
    expect(getAppearance().theme).toBe("dawnsky");
  });

  it("내 테마 지우기 확인 창에서 취소하면 창이 닫히고 테마·외양·부트 캐시가 그대로 남는다 (#7487)", async () => {
    seed([theme(1), { ...theme(2), name: "밤바다", signal: { custom: C.blue }, overrides: { light: { surface: C.paper } } }]);
    updateAppearance({ theme: "user:mine-2", signal: { custom: C.blue } });
    const bootCache = JSON.stringify({ key: "4|user:mine-2|-", vars: { "--ink": C.ink } });
    localStorage.setItem(WEB_THEME_CACHE_ENTRY, bootCache);
    const page = await mount(<MyThemesCard />, '[data-testid="my-theme-menu-mine-2"]');
    const trigger = q(page, "my-theme-menu-mine-2");
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const item = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "지우기");
      if (!found) throw new Error("menu not open");
      return found;
    });
    click(item);
    const cancel = await vi.waitFor(() => q(document.body, "my-theme-delete-cancel"));
    expect(document.querySelector('[data-testid="my-theme-delete"]')).not.toBeNull();
    click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="my-theme-delete"]')).toBeNull());
    expect(getUserThemes().map((entry) => entry.id)).toEqual(["mine-1", "mine-2"]);
    expect(getAppearance().theme).toBe("user:mine-2");
    expect(localStorage.getItem(WEB_THEME_CACHE_ENTRY)).toBe(bootCache);
  });
});

describe("내 테마 카드 — 저장한 값과 깨진 참조", () => {
  beforeEach(() => {
    installWebLocks();
  });

  async function openEdit(page: HTMLElement, id: string) {
    await pickFromMenu(page, id, "고치기");
    await vi.waitFor(() => q(page, "my-theme-editor"));
  }

  it("저장한 강조색은 다시 열어도 고친 줄이고, 「처음 값으로」를 누르고 저장하면 걷힌다", async () => {
    seed([{ ...theme(1), signal: { custom: C.blue } }]);
    updateAppearance({ theme: "user:mine-1", signal: { custom: C.blue } });
    const page = await mount(<MyThemesCard />, '[data-testid="my-theme-menu-mine-1"]');
    await openEdit(page, "mine-1");
    click(q(page, "my-theme-reset-signal"));
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(getUserThemes()[0].signal).toBeNull());
    expect(getAppearance().signal).toBeNull();
    expect(localStorage.getItem(WEB_USER_THEMES_ENTRY) ?? "").not.toContain(C.blue);
  });

  it("처음 값과 같은 글을 다시 적은 줄은 고친 줄이 아니다(덮어쓰기로 저장하지 않는다)", async () => {
    updateAppearance({ scheme: "light" });
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    const input = q<HTMLInputElement>(page, "my-theme-hex-ink");
    const start = input.value;
    type(input, C.ink);
    expect(page.querySelector('[data-testid="my-theme-reset-ink"]')).not.toBeNull();
    type(input, start.toLowerCase());
    expect(page.querySelector('[data-testid="my-theme-reset-ink"]')).toBeNull();
    expect(q(page, "my-theme-footer").textContent).toBe("고친 색 없음");
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(getUserThemes()).toHaveLength(1));
    expect(getUserThemes()[0].overrides).toEqual({});
  });

  it("내 테마를 쓰면서 색상 카드에서 고른 강조색은 「새로 만들기」가 그대로 옮겨 온다", async () => {
    seed([theme(1)]);
    updateAppearance({ theme: "user:mine-1", signal: { custom: C.blue } });
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(getUserThemes()).toHaveLength(2));
    expect(getUserThemes()[1].signal).toEqual({ custom: C.blue });
    expect(getAppearance().signal).toEqual({ custom: C.blue });
  });

  it("외양이 없어진 내 테마를 가리켜도 「새로 만들기」가 기본 테마에서 편집기를 연다", async () => {
    updateAppearance({ theme: "user:gone", signal: null });
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    expect(page.querySelectorAll('[data-testid^="my-theme-role-"]')).toHaveLength(ROLES.length);
    expect(q(page, "my-theme-preview")).toBeTruthy();
  });
});

describe("사이드바 색 줄", () => {
  it("다크만 있는 바탕 위의 내 테마는 밝게를 골라도 다크 값을 고친다(적용기가 쓰는 모드)", async () => {
    seed([{ ...theme(1), base: "catalog:nord", overrides: {} }]);
    updateAppearance({ theme: "user:mine-1", signal: null, scheme: "light" });
    const page = await mount(<SidebarColorRow />, '[data-testid="sidebar-color-input"]');
    expect(page.querySelector('[data-testid="sidebar-color-mode"]')).toBeNull();
    type(q<HTMLInputElement>(page, "sidebar-color-input"), C.coal);
    expect(getAppearance().overrides).toEqual({ dark: { band: C.coal } });
    expect(lookVarsFor(getAppearance(), "dark")?.bands.dark?.band).toBe(C.coal.toLowerCase());
  });

  it("받아들인 띠는 적용기의 결과에 실제로 선다(고른 강조색이 거절되는 카탈로그)", async () => {
    const pick = catalogEntries().find((entry) => entry.dark && !entry.light && catalogPresetOutcomes(entry.id, "dark")?.hongyeom.ok === false);
    if (!pick) throw new Error("홍염을 거절하는 다크 단독 카탈로그 테마가 없다");
    updateAppearance({ theme: `catalog:${pick.id}`, signal: { preset: "hongyeom" }, scheme: "dark" });
    const page = await mount(<SidebarColorRow />, '[data-testid="sidebar-color-input"]');
    type(q<HTMLInputElement>(page, "sidebar-color-input"), C.coal);
    expect(page.querySelector('[data-testid="sidebar-color-reason"]')).toBeNull();
    expect(getAppearance().overrides).toEqual({ dark: { band: C.coal } });
    expect(lookVarsFor(getAppearance(), "dark")?.vars["--band"]).toBe(C.coal.toLowerCase());
  });

  it("띠를 깔고 「처음 값으로」를 누르면 외양 저장에 띠 값이 남지 않는다. 틀린 글은 저장하지 않고 까닭을 말한다", async () => {
    updateAppearance({ scheme: "light" });
    const page = await mount(<SidebarColorRow />, '[data-testid="sidebar-color-input"]');
    const input = q<HTMLInputElement>(page, "sidebar-color-input");
    type(input, C.navy.slice(0, 5));
    expect(q(page, "sidebar-color-reason").textContent).toBe("색은 #RRGGBB 형식으로 입력해 주세요.");
    expect(getAppearance().overrides).toBeUndefined();
    type(input, C.coal);
    expect(getAppearance().overrides).toEqual({ light: { band: C.coal } });
    click(q(page, "sidebar-color-reset"));
    expect(getAppearance().overrides).toBeUndefined();
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "").not.toContain(C.coal);
  });

  it("저장한 띠가 지금 강조색 위에서 서지 못하면(강조색 · 테마를 바꿨다) 입력 아래에 까닭을 말한다", async () => {
    updateAppearance({ scheme: "light", overrides: { light: { band: C.navy } } });
    const page = await mount(<SidebarColorRow />, '[data-testid="sidebar-color-input"]');
    expect(q<HTMLInputElement>(page, "sidebar-color-input").value).toBe(C.navy);
    expect(q(page, "sidebar-color-reason").textContent).toBe(BAND_REASON);
    expect(page.querySelector('[data-testid="sidebar-color-swatch"]')).toBeNull();
  });

  it("강조색이 띠 위에서 보이지 않는 띠는 저장하지 않는다", async () => {
    updateAppearance({ scheme: "light" });
    const page = await mount(<SidebarColorRow />, '[data-testid="sidebar-color-input"]');
    type(q<HTMLInputElement>(page, "sidebar-color-input"), C.navy);
    expect(q(page, "sidebar-color-reason").textContent).toBe(BAND_REASON);
    expect(getAppearance().overrides).toBeUndefined();
  });
});

describe("적용기는 닫히지 않게 연다", () => {
  it("고른 강조색이 이 카탈로그 테마에서 거절되고 사이드바 띠가 있어도, 루트 변수는 그 테마의 색으로 선다(빈 파생 팔레트로 무너지지 않는다)", () => {
    const pick = catalogEntries().find((entry) => entry.dark && catalogPresetOutcomes(entry.id, "dark")?.hongyeom.ok === false);
    if (!pick) throw new Error("홍염을 거절하는 다크 카탈로그 테마가 없다");
    const out = lookVarsFor({ theme: `catalog:${pick.id}`, signal: { preset: "hongyeom" }, overrides: { dark: { band: C.navy } } }, "dark");
    expect(out?.vars["--ink"]).toBeDefined();
  });
});

describe("내 테마 위의 강조색 칩", () => {
  it("칩은 그 내 테마의 파생 결과로 그린다: 바탕에서 거절되는 프리셋은 고를 수 없는 칩이다", () => {
    const pick = catalogEntries().find((entry) => entry.dark && !entry.light && catalogPresetOutcomes(entry.id, "dark")?.hongyeom.ok === false);
    if (!pick) throw new Error("홍염을 거절하는 다크 단독 카탈로그 테마가 없다");
    seed([{ ...theme(1), base: `catalog:${pick.id}` as UserTheme["base"], overrides: {} }]);
    const presets = presetsFor("user:mine-1", "dark");
    expect(presets?.hongyeom.ok).toBe(false);
    expect(Object.values(presets ?? {}).some((outcome) => outcome.ok)).toBe(true);
    expect(defaultSignalFor("user:mine-1", "light")).toEqual(defaultSignalFor("user:mine-1", "dark"));
  });
});

describe("기본 테마를 쓰는 사람", () => {
  it("첫 파티 + 띠 없음이면 적용기가 꽂을 변수가 없다(화면 변화 0)", () => {
    for (const mode of ["light", "dark"] as const) expect(lookVarsFor({ theme: "dawnsky", signal: null }, mode)).toBeNull();
  });
});

describe("색 모드 라디오와 내 테마", () => {
  it("다크만 있는 바탕 위의 내 테마에서 「라이트」를 누르면 기본 테마로 옮기고 한 줄로 알린다", async () => {
    const pick = catalogEntries().find((entry) => entry.dark && !entry.light);
    if (!pick) throw new Error("다크 단독 카탈로그 항목이 없다");
    seed([{ ...theme(1), base: `catalog:${pick.id}` as UserTheme["base"], overrides: {} }]);
    updateAppearance({ theme: "user:mine-1", signal: null, scheme: "dark" });
    const page = await mount(<ThemeCard />, '[data-testid="theme-choice-light"]');
    click(q(page, "theme-choice-light"));
    expect(getAppearance()).toMatchObject({ scheme: "light", theme: "dawnsky" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(q(page, "theme-mode-notice").textContent).not.toBe("");
  });
});

describe("강조색 칩 — 내 테마", () => {
  it("한 모드에서만 서는 프리셋은 고를 수 있는 칩이 아니다(적용기는 두 모드가 서야 그 강조색을 쓴다)", () => {
    const presets = ["seongun", "hongyeom", "dawn"] as const;
    let found: { id: string; preset: (typeof presets)[number] } | null = null;
    for (const entry of catalogEntries()) {
      if (!entry.light || !entry.dark) continue;
      const light = catalogPresetOutcomes(entry.id, "light");
      const dark = catalogPresetOutcomes(entry.id, "dark");
      const preset = presets.find((p) => (light as Record<string, { ok: boolean }> | null)?.[p]?.ok && (dark as Record<string, { ok: boolean }> | null)?.[p]?.ok === false);
      if (preset) {
        found = { id: entry.id, preset };
        break;
      }
    }
    if (!found) throw new Error("밝게에서만 서는 프리셋이 있는 두 모드 카탈로그 테마가 없다");
    seed([{ ...theme(1), base: `catalog:${found.id}` as UserTheme["base"], overrides: {} }]);
    expect((presetsFor("user:mine-1", "light") as Record<string, { ok: boolean }>)[found.preset].ok).toBe(false);
  });
});

describe("내 테마 카드 — 저장 차례", () => {
  /** 저장소를 쓸 수 없는 브라우저에서 저장 · 이름 바꾸기 · 지우기가 끝난 뒤 카드가 하는 말. */
  const TAB_ONLY = "이 기기에 저장할 수 없어서 이 탭에서만 유지돼요.";

  it("저장을 기다리는 동안 다음 초안을 열어도 앞 저장이 끝날 때 그 편집기를 닫지 않는다(기다리는 초안은 「저장 중」으로 잠긴다)", async () => {
    const lock = installWebLocks();
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    const release = lock.hold();
    click(q(page, "my-theme-save"));
    const pending = { footer: q(page, "my-theme-footer").textContent, nameLocked: q<HTMLInputElement>(page, "my-theme-name").disabled };
    click(q(page, "my-theme-discard"));
    click(q(page, "my-themes-create"));
    type(q<HTMLInputElement>(page, "my-theme-name"), "두 번째");
    release();
    await vi.waitFor(() => expect(getUserThemes()).toHaveLength(1));
    await lock.idle();
    expect({
      pending,
      editor: page.querySelector('[data-testid="my-theme-editor"]') !== null,
      name: page.querySelector<HTMLInputElement>('[data-testid="my-theme-name"]')?.value,
    }).toEqual({ pending: { footer: "저장 중", nameLocked: true }, editor: true, name: "두 번째" });
  });

  it("이름 바꾸기를 기다리는 동안 그 창은 Esc · 취소로 닫히지 않고(늦게 끝난 저장이 다른 창을 닫지 않게), 끝나면 닫힌다", async () => {
    const lock = installWebLocks();
    seed([theme(1), theme(2)]);
    const page = await mount(<MyThemesCard />, '[data-testid="my-theme-menu-mine-1"]');
    const release = lock.hold();
    await renameFromMenu(page, "mine-1", "새 이름");
    const dialog = q(document.body, "my-theme-rename");
    act(() => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    const cancel = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "취소");
    if (cancel) click(cancel);
    const heldOpen = document.querySelector('[data-testid="my-theme-rename"]') !== null;
    release();
    await vi.waitFor(() => expect(getUserThemes()[0].name).toBe("새 이름"));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="my-theme-rename"]')).toBeNull());
    expect(heldOpen).toBe(true);
  });

  it("「새로 만들기」는 지금 서 있는 모양(띠 포함)에서 실제로 서는 강조색으로 시작한다: 열자마자 고칠 곳이 없다", async () => {
    installWebLocks();
    seed([{ ...theme(1), signal: { preset: "hongyeom" }, overrides: { light: { band: C.coal } } }]);
    updateAppearance({ theme: "user:mine-1", signal: { preset: "hongyeom" }, scheme: "light" });
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    expect({ footer: q(page, "my-theme-footer").textContent?.startsWith("고칠 곳"), saveLocked: q<HTMLButtonElement>(page, "my-theme-save").disabled }).toEqual({
      footer: false,
      saveLocked: false,
    });
  });

  it("같은 탭에서 이름을 바꾼 뒤 열려 있던 편집기로 저장해도 「다른 창에서 고쳤어요」로 막히지 않는다", async () => {
    installWebLocks();
    seed([theme(1)]);
    const page = await mount(<MyThemesCard />, '[data-testid="my-theme-menu-mine-1"]');
    await pickFromMenu(page, "mine-1", "고치기");
    await vi.waitFor(() => q(page, "my-theme-editor"));
    await renameFromMenu(page, "mine-1", "종이 바꿈");
    await vi.waitFor(() => expect(getUserThemes()[0].name).toBe("종이 바꿈"));
    type(q<HTMLInputElement>(page, "my-theme-hex-warn"), C.amber);
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(page.querySelector('[data-testid="my-theme-editor"]')).toBeNull());
    expect(getUserThemes()[0].name).toBe("종이 바꿈");
    expect(JSON.stringify(getUserThemes()[0].overrides)).toContain(C.amber);
  });

  it("이 기기의 저장소를 쓸 수 없으면 이름을 바꿔도 「이 탭에서만 유지돼요」를 말한다", async () => {
    seed([theme(1)]);
    const page = await mount(<MyThemesCard />, '[data-testid="my-theme-menu-mine-1"]');
    const blocked = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    try {
      await renameFromMenu(page, "mine-1", "새 이름");
      await vi.waitFor(() => expect(q(page, "my-themes-notice").textContent).toBe(TAB_ONLY));
      expect(getUserThemes()[0].name).toBe("새 이름");
    } finally {
      blocked.mockRestore();
    }
  });
});

describe("테마 미리보기 사이드바 띠 (#6491)", () => {
  beforeEach(() => {
    installWebLocks();
  });

  const bandPropsOf = (paintNode: HTMLElement | null) => ({
    band: paintNode?.style.getPropertyValue("--band") ?? "",
    onBand: paintNode?.style.getPropertyValue("--on-band") ?? "",
    onBandMuted: paintNode?.style.getPropertyValue("--on-band-muted") ?? "",
  });

  it("밝게 · 어둡게 띠 색을 치는 동안 저장 전에 편집기 미리보기가 바뀌고, 저장 뒤 타일과 실제 사이드바 띠 · 글자 색이 같다", async () => {
    updateAppearance({ scheme: "light" });
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));

    const editorPaint = () => q(page, "my-theme-preview").closest<HTMLElement>(".theme-tile-paint");
    // 띠를 넣기 전(새벽하늘 바탕): 견본의 띠는 0겹.
    expect(bandPropsOf(editorPaint())).toEqual({ band: "", onBand: "", onBandMuted: "" });

    // 밝게에서 띠 색 입력 → 저장 전에 미리보기가 바로 따라 바뀐다.
    type(q<HTMLInputElement>(page, "my-theme-hex-band"), C.coal);
    const lightDraft = bandPropsOf(editorPaint());
    expect(lightDraft.band).toBe(C.coal.toLowerCase());
    expect(lightDraft.onBand).not.toBe("");
    expect(lightDraft.onBandMuted).not.toBe("");
    expect(getUserThemes()).toHaveLength(0);

    // 어둡게로 전환 → 아직 어둡게 띠가 없으므로 앞 모드의 띠 변수가 남지 않는다.
    click(q<HTMLInputElement>(page, "my-theme-mode-dark"));
    expect(bandPropsOf(editorPaint())).toEqual({ band: "", onBand: "", onBandMuted: "" });

    // 어둡게에서 다른 띠 색 입력 → 저장 전에 어둡게 미리보기가 따라 바뀐다.
    type(q<HTMLInputElement>(page, "my-theme-hex-band"), C.navy);
    const darkDraft = bandPropsOf(editorPaint());
    expect(darkDraft.band).toBe(C.navy.toLowerCase());
    expect(darkDraft.onBand).not.toBe("");
    expect(darkDraft.onBandMuted).not.toBe("");

    // 저장 뒤: 적용기가 실제 사이드바(루트)에 세우는 띠 · 글자 색과 내 테마 타일이 받는 색이 밝게 · 어둡게 모두 같다.
    click(q(page, "my-theme-save"));
    await vi.waitFor(() => expect(getUserThemes()).toHaveLength(1));
    const savedId = getUserThemes()[0].id;
    const tile = page.querySelector<HTMLElement>(`[data-testid="theme-tile-user-${savedId}"]`);
    expect(tile).not.toBeNull();

    // 밝게 타일 대조
    const lightLook = lookVarsFor(getAppearance(), "light")!.bands.light!;
    const lightTilePaint = tile!.querySelector<HTMLElement>(".theme-tile-paint");
    expect(bandPropsOf(lightTilePaint)).toEqual({
      band: lightLook.band,
      onBand: lightLook["on-band"],
      onBandMuted: lightLook["on-band-muted"],
    });
    expect(lightDraft).toEqual(bandPropsOf(lightTilePaint));

    // 어둡게 타일 대조
    act(() => updateAppearance({ scheme: "dark" }));
    const darkLook = lookVarsFor(getAppearance(), "dark")!.bands.dark!;
    const darkTilePaint = tile!.querySelector<HTMLElement>(".theme-tile-paint");
    expect(bandPropsOf(darkTilePaint)).toEqual({
      band: darkLook.band,
      onBand: darkLook["on-band"],
      onBandMuted: darkLook["on-band-muted"],
    });
    expect(darkDraft).toEqual(bandPropsOf(darkTilePaint));
    // 견본의 사이드바 자리는 층마다 1개(1겹)다.
    expect(tile!.querySelectorAll(".theme-preview-sidebar")).toHaveLength(1);
  });

  it("편집기에서 띠를 입력했다가 「처음 값으로」를 누르면 저장 전에 미리보기의 띠가 바로 걷힌다", async () => {
    updateAppearance({ scheme: "light" });
    const page = await mount(<MyThemesCard />, '[data-testid="my-themes-create"]');
    click(q(page, "my-themes-create"));
    const editorPaint = () => q(page, "my-theme-preview").closest<HTMLElement>(".theme-tile-paint");
    type(q<HTMLInputElement>(page, "my-theme-hex-band"), C.coal);
    expect(bandPropsOf(editorPaint()).band).toBe(C.coal.toLowerCase());
    click(q(page, "my-theme-reset-band"));
    expect(bandPropsOf(editorPaint())).toEqual({ band: "", onBand: "", onBandMuted: "" });
  });

  it("띠가 없는 내 테마 타일에는 띠 변수가 0겹이고, 「미리보기에는 보이지 않아요」 문구는 어디에도 없다", async () => {
    seed([{ id: "plain-1", name: "띠 없는 테마", base: "dawnsky", signal: null, overrides: {} }]);
    updateAppearance({ scheme: "light" });
    const page = await mount(<MyThemesCard />, '[data-testid="theme-tile-user-plain-1"]');
    const tile = q(page, "theme-tile-user-plain-1");
    expect(bandPropsOf(tile.querySelector<HTMLElement>(".theme-tile-paint"))).toEqual({
      band: "",
      onBand: "",
      onBandMuted: "",
    });
    click(q(page, "my-themes-create"));
    expect(q(page, "my-theme-role-band").textContent).not.toContain("미리보기에는 보이지 않아요");
    expect(page.textContent).not.toContain("미리보기에는 보이지 않아요");
  });
});
