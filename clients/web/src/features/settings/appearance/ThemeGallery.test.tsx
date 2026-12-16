// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGNAL_REJECTION_COPY } from "@momo/core/design/signal";
import { THEMES } from "@momo/core/design/themes";
import {
  ACCENT_THEMES,
  APPEARANCE_STORAGE_KEY,
  getAccent,
  getAppearance,
  getThemeRef,
  reloadAppearanceForTest,
  updateAppearance,
} from "@/design/theme";
import { paintFor, presetsFor, defaultSignalFor } from "@/design/themes/derived";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AppearanceSection } from "../AppearanceSection";
import { tileTestId } from "./tileIds";

// =============================================================================
// 테마 스타일 행과 갤러리, 색 모드 규칙, 강조색 칩 (AP-1b #4188, AC 3·6 · #5783 QA 8). 진짜 외양 저장소 · 진짜 엔진 ·
// 진짜 지연 청크(`React.lazy` 경계 포함) 위에서 잰다. 규칙 표 자체(단일 모드 세 규칙, 목록 수)는 core 시험이 재고, 여기서는
// 그 규칙이 화면 경로에서 실제로 불리는지를 잰다. #5783부터 격자는 늘 펴져 있고(접힌 행·트리거가 없다) 타일 안은 글자 없는
// 미니어처이며, 강조색 칩은 이름 없는 원 한 줄이다(이름은 낭독·툴팁).
// =============================================================================

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let ko: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  // 지연 청크의 첫 `import()`는 vite-node가 카탈로그·엔진을 변환하는 동안 느리다. 시험마다 기다리지 않게 미리 데운다.
  await Promise.all([import("./ThemeGallery"), import("./AccentGroup")]);
}, 60_000);

beforeEach(() => {
  localStorage.clear();
  reloadAppearanceForTest();
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
  localStorage.clear();
  reloadAppearanceForTest();
  vi.restoreAllMocks();
});

const q = (host: HTMLElement, testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
/** 라디오 입력. 색 모드 세그먼트는 입력 자신이 testid를 들고(`theme-choice-light`), 타일·칩은 라벨이 들고 입력을 품는다. */
const radio = (host: HTMLElement, testId: string) => {
  const node = q(host, testId);
  return node instanceof HTMLInputElement ? node : (node?.querySelector<HTMLInputElement>("input") ?? null);
};

/**
 * 지연 청크가 도착해 선 화면을 기다린다. **act 밖에서** 기다린다: `act` 범위 안에서는 React가 Suspense의 재시도를
 * 큐에만 쌓고 범위가 끝나야 비우므로, 그 범위 안에서 결과를 기다리면 영영 안 온다(RTL의 `asyncWrapper`와 같은 이유로
 * 기다리는 동안만 act 환경을 끈다).
 */
async function settled(host: HTMLElement) {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await vi.waitFor(
      () => {
        expect(q(host, "theme-style-group")).not.toBeNull();
        // 강조색 칩: 지연 청크가 도착하면 칩 요소에 푼 색이 꽂힌다.
        expect(
          host.querySelector<HTMLElement>('[data-testid="accent-swatch-dawn"]')?.style.getPropertyValue("--signal")
        ).toBeTruthy();
      },
      { timeout: 15_000, interval: 10 }
    );
  } finally {
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  }
}

function mountOnly(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(createElement(LocaleProvider, { locale: ko, children: createElement(AppearanceSection) }));
  });
  return host;
}

async function mountSection(): Promise<HTMLElement> {
  const host = mountOnly();
  await settled(host);
  return host;
}

/** 마운트된 화면 아래에서 저장소를 바꾼다(구독자의 상태 갱신이 act 안에서 일어나게). */
function change(patch: Parameters<typeof updateAppearance>[0]) {
  act(() => updateAppearance(patch));
}

function click(node: Element | null) {
  expect(node).not.toBeNull();
  act(() => {
    (node as HTMLElement).click();
  });
}

const tiles = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(".theme-tile")];
/** 고른 타일 아래 이름(글자로 보이는 지금 테마의 이름, 설계 리뷰 M1). */
const selectedName = (host: HTMLElement) =>
  host.querySelector<HTMLElement>(".theme-tile[data-selected] .theme-tile-name")?.textContent ?? null;
const tileRefs = (host: HTMLElement) =>
  tiles(host).map((tile) => tile.querySelector<HTMLInputElement>("input")!.value);

function paintOf(host: HTMLElement, testId: string): Record<string, string>[] {
  return [...(q(host, testId)?.querySelectorAll<HTMLElement>(".theme-tile-paint") ?? [])].map((node) =>
    Object.fromEntries(Array.from({ length: node.style.length }, (_, i) => [node.style.item(i), node.style.getPropertyValue(node.style.item(i))]))
  );
}

describe("행: 늘 펴진 격자 (#5783)", () => {
  it("청크를 받는 동안은 같은 라벨의 행과 펴진 격자 높이만큼의 중립 판이 서고, 강조색 칩은 같은 부품의 정적 칩이다", async () => {
    const host = mountOnly();
    // 같은 틱: 아직 아무 청크도 오지 않았다.
    const pending = q(host, "theme-style-row-pending");
    expect(pending).not.toBeNull();
    expect(pending?.textContent).toContain("테마 스타일");
    expect(pending?.getAttribute("data-stack")).toBe("");
    expect(pending?.querySelector(".theme-gallery-region .theme-gallery-skeleton-hint")).not.toBeNull();
    expect(pending?.querySelector(".theme-gallery-region .theme-gallery-skeleton")).not.toBeNull();
    expect(q(host, "theme-style-group")).toBeNull();
    expect(host.querySelectorAll('[data-testid^="accent-swatch-"]')).toHaveLength(5);
    // 정적 칩과 지연 청크의 칩은 같은 부품이다: 청크가 와도 칩 줄의 모양(클래스·자식 구조)이 같다.
    const shape = () =>
      [...host.querySelectorAll<HTMLElement>('[data-testid^="accent-swatch-"]')].map((chip) =>
        [chip.className, ...[...chip.children].map((child) => `${child.tagName}.${child.getAttribute("class")}`)].join("|")
      );
    const before = shape();
    // 청크가 도착해 선 뒤까지 기다려서 다음 시험으로 갱신이 새지 않게 한다.
    await settled(host);
    expect(shape()).toEqual(before);
  });

  it("격자가 처음부터 서 있다: 펼치는 단추·chevron·aria-expanded가 없고, 격자는 행 안(라벨·설명 아래)에 있다", async () => {
    const host = await mountSection();
    const row = q(host, "theme-style-row")!;
    expect(row.getAttribute("data-stack")).toBe("");
    expect(row.contains(q(host, "theme-style-options"))).toBe(true);
    expect(q(host, "theme-style-trigger")).toBeNull();
    expect(row.querySelector("[aria-expanded], [aria-controls], button")).toBeNull();
    expect(tiles(host)).toHaveLength(19);
  });

  it("타일 안에는 글자가 없다 (선·점 미니어처): 모든 모드의 모든 타일, 이름은 타일 아래 한 줄뿐이다", async () => {
    const host = await mountSection();
    for (const mode of ["system", "light", "dark"] as const) {
      click(radio(host, `theme-choice-${mode}`));
      const all = tiles(host);
      expect(all.length).toBeGreaterThan(0);
      for (const tile of all) {
        const frame = tile.querySelector<HTMLElement>(".theme-tile-frame")!;
        expect(frame.textContent, `${mode} ${tile.textContent}`).toBe("");
        expect(frame.querySelectorAll("[data-bare]").length).toBe(frame.querySelectorAll(".theme-preview-layer").length);
        // 타일의 글자는 이름 한 줄이 전부다.
        expect(tile.textContent).toBe(tile.querySelector(".theme-tile-name")!.textContent);
      }
    }
  });

  it("맨 아래 큰 미리보기에는 글자가 남는다 (글자·알약 대비를 읽는 자리)", async () => {
    const host = await mountSection();
    const card = q(host, "theme-preview")!;
    expect(card.querySelector("[data-bare]")).toBeNull();
    expect(q(card, "theme-preview-title")?.textContent).toBe("오늘 배포");
    expect(q(card, "theme-preview-pill")?.textContent).toBe("새 글 3");
    expect(q(card, "theme-preview-muted")?.textContent).toBe("김인턴 답장");
  });

  it("지금 고른 테마의 이름이 글자로 보인다: 고른 타일 아래 잉크색 이름 (aria-label에만 있지 않다, 설계 리뷰 M1)", async () => {
    let host = await mountSection();
    expect(selectedName(host)).toBe("새벽하늘");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    updateAppearance({ theme: "catalog:github", scheme: "dark" });
    host = await mountSection();
    expect(selectedName(host)).toBe("GitHub");
    change({ theme: "catalog:nord" });
    expect(selectedName(host)).toBe("Nord");
  });

  it("고정 스킴이면 고른 타일이 그 모드 한 장이고, 단일 모드 테마는 그 모드 한 장이다", async () => {
    updateAppearance({ scheme: "dark" });
    let host = await mountSection();
    const kindOf = (h: HTMLElement) =>
      h.querySelector(".theme-tile[data-selected] [data-tile-kind]")!.getAttribute("data-tile-kind");
    expect(kindOf(host)).toBe("dark");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    updateAppearance({ theme: "catalog:snazzy-light", scheme: "light" });
    host = await mountSection();
    expect(selectedName(host)).toBe("Snazzy Light");
    expect(kindOf(host)).toBe("light");
  });
});

describe("갤러리: 색 모드가 목록을 정한다 (탭이 모드를 따른다)", () => {
  it("시스템 19 · 라이트 20 · 다크 43 타일, 첫 파티가 먼저다", async () => {
    const host = await mountSection();
    expect(tiles(host)).toHaveLength(19);
    expect(tileRefs(host).slice(0, 3)).toEqual(["dawnsky", "graphite", "noeul"]);
    click(radio(host, "theme-choice-light"));
    expect(tiles(host)).toHaveLength(20);
    click(radio(host, "theme-choice-dark"));
    expect(tiles(host)).toHaveLength(43);
    expect(tileRefs(host).slice(0, 3)).toEqual(["dawnsky", "graphite", "noeul"]);
    click(radio(host, "theme-choice-system"));
    expect(tiles(host)).toHaveLength(19);
  });

  it("시스템에서는 짝이 있는 테마만 (한 장이 분할), 탭마다 안 보이는 테마가 어디서 보이는지 안내 한 줄이 선다", async () => {
    const host = await mountSection();
    expect(q(host, "theme-style-hint")?.textContent).toBe(
      "라이트와 다크를 모두 가진 테마만 보여요. 한쪽만 있는 테마는 라이트나 다크에서 골라요."
    );
    expect(tileRefs(host)).not.toContain("catalog:nord");
    expect(tileRefs(host)).not.toContain("catalog:snazzy-light");
    for (const tile of tiles(host)) expect(tile.querySelector("[data-tile-kind]")?.getAttribute("data-tile-kind")).toBe("split");
    click(radio(host, "theme-choice-dark"));
    expect(q(host, "theme-style-hint")?.textContent).toBe("다크가 있는 테마만 보여요. 라이트 전용 테마는 라이트에서 골라요.");
    expect(tileRefs(host)).toContain("catalog:nord");
    expect(tileRefs(host)).not.toContain("catalog:snazzy-light");
    for (const tile of tiles(host)) expect(tile.querySelector("[data-tile-kind]")?.getAttribute("data-tile-kind")).toBe("dark");
    click(radio(host, "theme-choice-light"));
    expect(q(host, "theme-style-hint")?.textContent).toBe("라이트가 있는 테마만 보여요. 다크 전용 테마는 다크에서 골라요.");
    expect(tileRefs(host)).toContain("catalog:snazzy-light");
    expect(tileRefs(host)).not.toContain("catalog:nord");
  });

  it("고른 타일이 보이게 격자 안쪽만 스크롤한다: 페이지는 움직이지 않는다 (43장 가운데 어디에 있든, 설계 리뷰 M1)", async () => {
    // jsdom에는 레이아웃이 없어 상자 위치를 심는다: 격자 안쪽 스크롤 상자는 위 100~580, 고른 타일은 그 아래 1,200~1,330이다.
    const pageMoves: Element[] = [];
    const originalScroll = Element.prototype.scrollIntoView;
    const originalRect = Element.prototype.getBoundingClientRect;
    Element.prototype.scrollIntoView = function (this: Element) {
      pageMoves.push(this);
    };
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const at = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
      if (this.classList.contains("theme-gallery-scroll")) return at(100, 580);
      if (this.matches(".theme-tile[data-selected]")) return at(1200, 1330);
      return at(0, 0);
    };
    try {
      updateAppearance({ theme: "catalog:github", scheme: "dark" });
      const host = await mountSection();
      const box = q(host, "theme-style-scroll")!;
      // 타일 아래 끝(1,330)이 상자 아래 끝(580)에 오도록 상자 안만 750 내린다.
      expect(box.scrollTop).toBe(750);
      expect(pageMoves).toHaveLength(0);
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
      Element.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("고른 타일이 이미 보이면 격자 안쪽도 움직이지 않는다", async () => {
    const host = await mountSection();
    expect(q(host, "theme-style-scroll")!.scrollTop).toBe(0);
  });

  it("라디오 그룹이다: fieldset + 보이지 않는 legend, 한 이름, 고른 칸은 하나", async () => {
    const host = await mountSection();
    const group = q(host, "theme-style-group")!;
    expect(group.tagName).toBe("FIELDSET");
    expect(group.querySelector("legend")?.textContent).toBe("테마 스타일");
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(19);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.filter((r) => r.checked).map((r) => r.value)).toEqual(["dawnsky"]);
  });

  it("타일마다 자기 테마의 색으로 칠해진다: 첫 파티도 카탈로그도 같은 길, 분할은 두 층이 다르다", async () => {
    const host = await mountSection();
    const dawn = paintOf(host, tileTestId("dawnsky"));
    expect(dawn).toHaveLength(2);
    expect(dawn[0]["--canvas-mid"]).toBe(THEMES.dawnsky.light.canvas[1]);
    expect(dawn[1]["--canvas-mid"]).toBe(THEMES.dawnsky.dark.canvas[1]);
    const github = paintOf(host, tileTestId("catalog:github"));
    expect(github[0]).toEqual(paintFor("catalog:github", "light", null));
    expect(github[1]).toEqual(paintFor("catalog:github", "dark", null));
    expect(github[0]["--canvas-mid"]).not.toBe(github[1]["--canvas-mid"]);
    expect(paintOf(host, tileTestId("graphite"))[1]["--canvas-mid"]).toBe(THEMES.graphite.dark.canvas[1]);
    click(radio(host, "theme-choice-dark"));
    const nord = paintOf(host, tileTestId("catalog:nord"));
    expect(nord).toHaveLength(1);
    expect(nord[0]).toEqual(paintFor("catalog:nord", "dark", null));
  });

  it("띠가 있는 첫 파티(노을띠) 타일은 띠 · 위 글자 변수를 받고, 띠가 없는 테마(새벽하늘 · 흑연 · 카탈로그)는 받지 않는다 (#6491)", async () => {
    const host = await mountSection();
    const noeul = paintOf(host, tileTestId("noeul"));
    expect(noeul).toHaveLength(2);
    expect([noeul[0]["--band"], noeul[0]["--on-band"], noeul[0]["--on-band-muted"]]).toEqual([
      THEMES.noeul.light.band!.band,
      THEMES.noeul.light.band!["on-band"],
      THEMES.noeul.light.band!["on-band-muted"],
    ]);
    expect([noeul[1]["--band"], noeul[1]["--on-band"], noeul[1]["--on-band-muted"]]).toEqual([
      THEMES.noeul.dark.band!.band,
      THEMES.noeul.dark.band!["on-band"],
      THEMES.noeul.dark.band!["on-band-muted"],
    ]);
    for (const ref of ["dawnsky", "graphite", "catalog:github"] as const) {
      for (const layer of paintOf(host, tileTestId(ref))) {
        expect(layer["--band"], ref).toBeUndefined();
        expect(layer["--on-band"], ref).toBeUndefined();
        expect(layer["--on-band-muted"], ref).toBeUndefined();
      }
    }
  });

  it("타일의 알약은 고른 강조색을 그 테마에 올린 색이다 (거절되면 그 테마의 기본 신호)", async () => {
    updateAppearance({ scheme: "dark", signal: { preset: "hyeseong" } });
    const host = await mountSection();
    const github = paintOf(host, tileTestId("catalog:github"))[0];
    expect(github["--signal"]).toBe(paintFor("catalog:github", "dark", { preset: "hyeseong" })!["--signal"]);
    expect(github["--signal"]).not.toBe(paintFor("catalog:github", "dark", null)!["--signal"]);
    // 거절되는 조합(홍염 × catppuccin-frappe 다크)은 그 테마의 기본 신호다.
    change({ signal: { preset: "hongyeom" } });
    const frappe = paintOf(host, tileTestId("catalog:catppuccin-frappe"))[0];
    expect(frappe["--signal"]).toBe(paintFor("catalog:catppuccin-frappe", "dark", null)!["--signal"]);
  });

  it("네 상태: 목록은 로컬 데이터라 빈 상태가 없고, 모든 모드의 모든 타일이 칠해진다 (파생이 던지는 테마가 없다)", async () => {
    const host = await mountSection();
    for (const mode of ["system", "light", "dark"] as const) {
      click(radio(host, `theme-choice-${mode}`));
      expect(tiles(host).length).toBeGreaterThan(0);
      for (const tile of tiles(host)) {
        for (const paint of tile.querySelectorAll<HTMLElement>(".theme-tile-paint")) {
          expect(paint.style.getPropertyValue("--canvas-mid"), `${mode} ${tile.textContent}`).toMatch(/^#[0-9a-fA-F]{6}$/);
        }
      }
    }
  });
});

describe("고르면 앱 전체가 바뀐다 (AC 3)", () => {
  it("카탈로그 테마를 고르면 저장소·루트 스탬프·저장(localStorage)·접힌 트리거가 따라온다", async () => {
    const host = await mountSection();
    click(radio(host, tileTestId("catalog:github")));
    expect(getThemeRef()).toBe("catalog:github");
    expect(document.documentElement.getAttribute("data-palette")).toBe("derived");
    expect(document.documentElement.getAttribute("data-theme-ref")).toBe("catalog:github");
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").theme).toBe("catalog:github");
    expect(selectedName(host)).toBe("GitHub");
    expect(q(host, tileTestId("catalog:github"))!.hasAttribute("data-selected")).toBe(true);
    expect(radio(host, tileTestId("catalog:github"))!.checked).toBe(true);
    expect(tiles(host).filter((tile) => tile.hasAttribute("data-selected"))).toHaveLength(1);
    // 쌍 테마를 시스템에서 골랐으니 색 모드는 그대로다.
    expect(getAppearance().scheme).toBe("system");
  });

  it("다크 단독 테마를 다크 목록에서 고르면 색 모드는 다크 그대로이고 안내는 없다 (이미 그 모드다)", async () => {
    updateAppearance({ scheme: "dark" });
    const host = await mountSection();
    click(radio(host, tileTestId("catalog:nord")));
    expect(getThemeRef()).toBe("catalog:nord");
    expect(getAppearance().scheme).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(q(host, "theme-style-notice")?.textContent).toBe("");
  });

  it("새로고침 뒤에도 남는다: 저장된 레코드를 다시 읽으면 같은 테마가 선택된 타일이다", async () => {
    updateAppearance({ scheme: "light" });
    let host = await mountSection();
    click(radio(host, tileTestId("catalog:solarized")));
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    reloadAppearanceForTest();
    host = await mountSection();
    expect(selectedName(host)).toBe("Solarized");
    expect(radio(host, tileTestId("catalog:solarized"))!.checked).toBe(true);
  });

  it("첫 파티를 다시 고르면 되돌아온다", async () => {
    const host = await mountSection();
    click(radio(host, tileTestId("catalog:github")));
    click(radio(host, tileTestId("graphite")));
    expect(getThemeRef()).toBe("graphite");
    expect(document.documentElement.getAttribute("data-palette")).toBe("graphite");
  });
});

describe("색 모드를 바꿀 때 단일 모드 규칙 2·3이 화면 경로에서 불린다", () => {
  it("규칙 3: 다크 단독 테마에서 라이트로 바꾸면 새벽하늘로 옮기고 한 줄로 알린다 (스킴과 테마는 한 번에)", async () => {
    updateAppearance({ theme: "catalog:nord", scheme: "dark" });
    const host = await mountSection();
    click(radio(host, "theme-choice-light"));
    expect(getAppearance().scheme).toBe("light");
    expect(getThemeRef()).toBe("dawnsky");
    expect(q(host, "theme-mode-notice")?.textContent).toBe("이 테마에는 라이트가 없어서 새벽하늘로 바꿨어요.");
  });

  it("규칙 2: 짝 없는 테마에서 시스템으로 바꾸면 새벽하늘로 옮기고 한 줄로 알린다", async () => {
    updateAppearance({ theme: "catalog:snazzy-light", scheme: "light" });
    const host = await mountSection();
    click(radio(host, "theme-choice-system"));
    expect(getAppearance().scheme).toBe("system");
    expect(getThemeRef()).toBe("dawnsky");
    expect(q(host, "theme-mode-notice")?.textContent).toBe("이 테마는 한쪽 모드만 있어서 새벽하늘로 바꿨어요.");
  });

  it("옮길 필요가 없으면 테마도 안내도 그대로다 (쌍 테마·첫 파티·같은 모드)", async () => {
    updateAppearance({ theme: "catalog:github", scheme: "dark" });
    const host = await mountSection();
    click(radio(host, "theme-choice-light"));
    click(radio(host, "theme-choice-system"));
    expect(getThemeRef()).toBe("catalog:github");
    expect(q(host, "theme-mode-notice")?.textContent).toBe("");
    change({ theme: "catalog:nord", scheme: "dark" });
    click(radio(host, "theme-choice-dark"));
    expect(getThemeRef()).toBe("catalog:nord");
    expect(q(host, "theme-mode-notice")?.textContent).toBe("");
  });

  it("안내는 다음 색 모드 변경에서 걷힌다", async () => {
    updateAppearance({ theme: "catalog:nord", scheme: "dark" });
    const host = await mountSection();
    click(radio(host, "theme-choice-light"));
    expect(q(host, "theme-mode-notice")?.textContent).not.toBe("");
    click(radio(host, "theme-choice-dark"));
    expect(q(host, "theme-mode-notice")?.textContent).toBe("");
  });

  it("읽어 주는 영역은 안내가 생기기 전부터 있다: 같은 노드의 내용만 바뀐다 (설계 리뷰 M7)", async () => {
    updateAppearance({ theme: "catalog:nord", scheme: "dark" });
    const host = await mountSection();
    const region = q(host, "theme-mode-notice")!;
    expect(region.getAttribute("role")).toBe("status");
    expect(region.textContent).toBe("");
    click(radio(host, "theme-choice-light"));
    expect(q(host, "theme-mode-notice")).toBe(region); // 새로 붙은 노드가 아니다
    expect(region.textContent).not.toBe("");
  });
});

describe("고른 카드로 따라가기: 사람이 고른 순간(change)에만 (#5783 검수 r4 B-1d)", () => {
  // jsdom에는 `scrollIntoView`가 없다: 부른 요소와 인자를 센다. 실제 배치(WebKit·Chromium)는 캡처 `follow` 장면이 잰다.
  const calls: { node: Element; options: unknown }[] = [];
  const original = Element.prototype.scrollIntoView;
  beforeEach(() => {
    calls.length = 0;
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      calls.push({ node: this, options });
    };
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = original;
  });

  it("마운트·초점·색 모드가 테마를 옮길 때는 부르지 않고, 타일을 고르면 그 카드 하나를 가장 가까운 자리로 한 번 부른다", async () => {
    // 다크 단독 테마에서 연다: 라이트로 바꾸면 규칙 3이 테마를 새벽하늘로 옮긴다(테마가 바뀌는 효과에 걸었다면 여기서 불린다).
    updateAppearance({ theme: "catalog:nord", scheme: "dark" });
    const host = await mountSection();
    expect(calls, "마운트").toHaveLength(0);
    const nord = radio(host, tileTestId("catalog:nord"))!;
    act(() => nord.focus());
    expect(document.activeElement).toBe(nord);
    expect(calls, "초점(Tab 도착)").toHaveLength(0);
    click(radio(host, "theme-choice-light"));
    expect(getThemeRef()).toBe("dawnsky");
    expect(calls, "색 모드가 테마를 옮김").toHaveLength(0);
    click(radio(host, tileTestId("catalog:github")));
    expect(getThemeRef()).toBe("catalog:github");
    expect(calls).toHaveLength(1);
    expect(calls[0].node).toBe(q(host, tileTestId("catalog:github")));
    expect(calls[0].options).toEqual({ block: "nearest", inline: "nearest" });
  });

  it("강조색 칩도 같다: 초점에서는 부르지 않고, 고르면 그 칩의 라디오(초점 링 여유 `scroll-margin`을 가진 상자)를 한 번 부른다", async () => {
    updateAppearance({ theme: "catalog:catppuccin-frappe", scheme: "dark" });
    const host = await mountSection();
    expect(calls, "마운트").toHaveLength(0);
    const dawn = radio(host, "accent-swatch-dawn")!;
    act(() => dawn.focus());
    expect(document.activeElement).toBe(dawn);
    expect(calls, "초점(Tab 도착)").toHaveLength(0);
    click(radio(host, "accent-swatch-gamram"));
    expect(getAccent()).toBe("gamram");
    expect(calls).toHaveLength(1);
    expect(calls[0].node).toBe(radio(host, "accent-swatch-gamram"));
    expect(calls[0].options).toEqual({ block: "nearest", inline: "nearest" });
  });
});

describe("강조색 칩: 그 테마·모드에서 푼 색과 쓸 수 있는지 (AC 6)", () => {
  const chip = (host: HTMLElement, id: string) => q(host, `accent-swatch-${id}`)!;

  it("첫 파티(흑연)에서도 칩 색은 그 테마의 값이다 (새벽하늘 값에 묶이지 않는다)", async () => {
    updateAppearance({ theme: "graphite", scheme: "light" });
    const host = await mountSection();
    const dflt = defaultSignalFor("graphite", "light")!;
    expect(chip(host, "dawn").style.getPropertyValue("--signal")).toBe(dflt.signal);
    expect(dflt.signal).not.toBe(defaultSignalFor("dawnsky", "light")!.signal);
    const presets = presetsFor("graphite", "light")!;
    for (const id of ["seongun", "hongyeom", "hyeseong", "gamram"] as const) {
      const outcome = presets[id];
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(chip(host, id).style.getPropertyValue("--signal")).toBe(outcome.signal);
    }
  });

  it("「기본」 칩의 이름: 새벽하늘이면 「새벽」, 다른 테마면 「기본」이고 설명도 그에 맞는다", async () => {
    let host = await mountSection();
    expect(chip(host, "dawn").textContent).toContain("새벽");
    expect(host.textContent).toContain("기본은 새벽이에요.");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    updateAppearance({ theme: "catalog:github" });
    host = await mountSection();
    expect(chip(host, "dawn").textContent).toContain("기본");
    expect(chip(host, "dawn").textContent).not.toContain("새벽");
    expect(host.textContent).toContain("기본은 이 테마의 색이에요.");
  });

  it("거절되는 조합(catppuccin-frappe 다크)은 비활성이고 이유 한 줄이 선다: core의 문구 그대로", async () => {
    updateAppearance({ theme: "catalog:catppuccin-frappe", scheme: "dark" });
    const host = await mountSection();
    const outcomes = presetsFor("catalog:catppuccin-frappe", "dark")!;
    const rejected = (["seongun", "hongyeom", "hyeseong", "gamram"] as const).filter((id) => !outcomes[id].ok);
    expect(rejected).toContain("hongyeom");
    for (const id of rejected) {
      expect(chip(host, id).getAttribute("aria-disabled")).toBe("true");
      expect(radio(host, `accent-swatch-${id}`)!.disabled).toBe(true);
    }
    const reason = q(host, "accent-unavailable")!;
    // 같은 이유(위험색과 겹침)로 거절된 두 칩은 한 줄로 묶인다: 같은 문장을 칩마다 되풀이하지 않는다.
    expect(rejected).toEqual(["seongun", "hongyeom"]);
    expect(reason.textContent).toBe(`성운·홍염: ${SIGNAL_REJECTION_COPY["near-danger"]}`);
    expect(reason.id).toBe("appearance-accent-unavailable");
    expect(radio(host, "accent-swatch-hongyeom")!.getAttribute("aria-describedby")).toBe(reason.id);
    // 서는 조합은 활성이다.
    for (const id of ["dawn", "hyeseong", "gamram"] as const) {
      if (id === "dawn" || outcomes[id].ok) expect(chip(host, id).hasAttribute("aria-disabled")).toBe(false);
    }
  });

  it("비활성 칩을 눌러도 아무것도 바뀌지 않는다 (신호 저장이 그대로)", async () => {
    updateAppearance({ theme: "catalog:catppuccin-frappe", scheme: "dark" });
    const host = await mountSection();
    const before = JSON.stringify(getAppearance().signal);
    click(radio(host, "accent-swatch-hongyeom"));
    expect(JSON.stringify(getAppearance().signal)).toBe(before);
    expect(getAccent()).toBe("dawn");
  });

  it("서 있던 칩이 테마를 바꿔 거절되면 앞 테마가 꽂은 색을 걷는다 (흐린 칩이 늘 같은 정적 색이다)", async () => {
    // 홍염이 서는 테마·모드에서 거절되는 테마·모드로: 같은 화면 마운트 안에서 바꾼다.
    expect(presetsFor("catalog:github", "light")!.hongyeom.ok).toBe(true);
    expect(presetsFor("catalog:catppuccin-frappe", "dark")!.hongyeom.ok).toBe(false);
    change({ theme: "catalog:github", scheme: "light" });
    const host = await mountSection();
    expect(chip(host, "hongyeom").style.getPropertyValue("--signal")).not.toBe("");
    expect(chip(host, "hongyeom").hasAttribute("aria-disabled")).toBe(false);
    change({ theme: "catalog:catppuccin-frappe", scheme: "dark" });
    expect(chip(host, "hongyeom").getAttribute("aria-disabled")).toBe("true");
    expect(chip(host, "hongyeom").style.getPropertyValue("--signal")).toBe("");
    expect(chip(host, "hongyeom").style.getPropertyValue("--on-signal")).toBe("");
    // 서는 칩은 그대로 새 테마의 색이다.
    const outcome = presetsFor("catalog:catppuccin-frappe", "dark")!.gamram;
    expect(outcome.ok && chip(host, "gamram").style.getPropertyValue("--signal")).toBe(outcome.ok ? outcome.signal : "");
  });

  it("서는 조합은 눌러서 고른다 (칩 색은 그 테마·모드의 값)", async () => {
    updateAppearance({ theme: "catalog:catppuccin-frappe", scheme: "dark" });
    const host = await mountSection();
    click(radio(host, "accent-swatch-gamram"));
    expect(getAccent()).toBe("gamram");
    expect(radio(host, "accent-swatch-gamram")!.checked).toBe(true);
    const outcome = presetsFor("catalog:catppuccin-frappe", "dark")!.gamram;
    expect(outcome.ok && chip(host, "gamram").style.getPropertyValue("--signal")).toBe(outcome.ok ? outcome.signal : "");
  });

  it("저장된 프리셋이 이 테마에서 거절되면 「기본」 칩이 골라진 것으로 보이고 저장은 그대로다", async () => {
    updateAppearance({ theme: "catalog:catppuccin-frappe", scheme: "dark", signal: { preset: "hongyeom" } });
    const host = await mountSection();
    expect(radio(host, "accent-swatch-dawn")!.checked).toBe(true);
    expect(radio(host, "accent-swatch-hongyeom")!.checked).toBe(false);
    expect(getAccent()).toBe("hongyeom"); // 저장된 선택은 건드리지 않는다
    // 화면이 왜 기본 색인지 문장이 말한다(폰도 같은 말을 한다).
    expect(q(host, "accent-unavailable")!.textContent).toContain("고른 강조색은 이 테마에서 쓸 수 없어 기본 색으로 보여요.");
  });

  it("칩은 이름 없는 원 한 줄이다: 보이는 글자가 없고 이름은 라디오의 낭독 이름과 툴팁에 있다 (#5783)", async () => {
    const host = await mountSection();
    const row = q(host, "accent-chip-row")!;
    const chips = [...row.querySelectorAll<HTMLElement>('[data-testid^="accent-swatch-"]')];
    expect(chips.map((c) => c.getAttribute("data-accent-swatch"))).toEqual(ACCENT_THEMES.map((t) => t.id));
    for (const [index, chipNode] of chips.entries()) {
      const name = ACCENT_THEMES[index].label;
      // 보이는 글자: sr-only를 걷은 사본에는 글자가 하나도 없다.
      const shown = chipNode.cloneNode(true) as HTMLElement;
      for (const hidden of shown.querySelectorAll(".sr-only")) hidden.remove();
      expect(shown.textContent, name).toBe("");
      // 낭독 이름: 라디오를 품은 라벨의 글자가 곧 이름이다.
      expect(chipNode.tagName).toBe("LABEL");
      expect(chipNode.textContent).toBe(name);
      expect(chipNode.querySelector("input")?.type).toBe("radio");
      // 네이티브 title은 두지 않는다(툴팁과 같이 뜬다).
      expect(chipNode.closest("[title]")).toBeNull();
    }
    // 키보드 초점이 가면 우리 툴팁이 이름을 띄운다(보조기술에는 숨김: 이름을 두 번 읽히지 않는다).
    const input = radio(host, "accent-swatch-hyeseong")!;
    act(() => input.focus());
    const tip = chips[3].parentElement!.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tip?.textContent).toBe("혜성");
    expect(tip?.getAttribute("aria-hidden")).toBe("true");
    act(() => input.blur());
    expect(chips[3].parentElement!.querySelector('[data-testid="tooltip"]')).toBeNull();
  });

  it("다른 테마에서 첫 칩의 낭독 이름·툴팁은 「기본」이다", async () => {
    updateAppearance({ theme: "graphite", scheme: "light" });
    const host = await mountSection();
    const input = radio(host, "accent-swatch-dawn")!;
    expect(chip(host, "dawn").textContent).toBe("기본");
    act(() => input.focus());
    expect(chip(host, "dawn").parentElement!.querySelector('[data-testid="tooltip"]')?.textContent).toBe("기본");
  });

  it("모든 프리셋이 서는 테마에서는 이유 줄이 없다", async () => {
    updateAppearance({ theme: "catalog:github", scheme: "light" });
    const host = await mountSection();
    expect(q(host, "accent-unavailable")).toBeNull();
    for (const id of ["dawn", "seongun", "hongyeom", "hyeseong", "gamram"]) expect(chip(host, id).hasAttribute("aria-disabled")).toBe(false);
  });
});
