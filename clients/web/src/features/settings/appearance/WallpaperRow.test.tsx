// @vitest-environment jsdom

import { act, createElement, useSyncExternalStore, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANIMATED_WALLPAPER_REJECTION_COPY_KEYS,
  UNSUPPORTED_WALLPAPER_COPY_KEY,
  type WallpaperMotionDecision,
} from "@momo/core/design/animatedWallpaper";
import type { WallpaperRef } from "@momo/core/design/appearance";
import { THEMES } from "@momo/core/design/themes";
import {
  IMPORT_FAILURE_COPY,
  PRESET_IDS,
  SOLID_IDS,
  WALLPAPER_BAND_COPY,
  WALLPAPER_BLURRY_COPY,
  WALLPAPER_COPY,
  WALLPAPER_NARROW_COPY,
  WALLPAPER_OFF_COPY,
  wallpaperTokensOf,
  wallpaperTreatment,
  type PhotoPorts,
  type WallpaperOffReason,
  type WallpaperVerdict,
} from "@momo/core/design/wallpaper";
import { APPEARANCE_STORAGE_KEY, getAppearance, reloadAppearanceForTest, updateAppearance } from "@/design/theme";
import { planWallpaper, type WallpaperPlan } from "@/design/wallpaper/plan";
import type { PhotoStore, StoredPhoto } from "@/design/wallpaper/idb";
import { createWallpaperStore } from "@/design/wallpaper/store";
import { ConversationWallpaper } from "@/design/wallpaper/WallpaperSurface";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { ThemeCard } from "./ThemeCard";
import { BackdropCard } from "./BackdropCard";
import { SIDEBAR_COLOR_ROW_OPEN, SIDEBAR_COLOR_ROW_TEST_ID } from "./SidebarColorRow";
import { WALLPAPER_ROW_OPEN, WallpaperRow } from "./WallpaperRow";

// =============================================================================
// 배경화면 행 (AP-4 #4191). 소유 이슈가 `WALLPAPER_ROW_OPEN`을 켜면 **열린 상태의 구성을 자기 시험에서 단정**한다
// (#4217 인계): 상수만 켜고 컴포넌트가 비어 있으면 빈 「배경」 카드 껍데기가 나오고 슬롯 시험은 그 행을 면제하기 때문이다.
// 런타임(계획)은 가짜로 갈아 끼운다: 어떤 계획에서 어떤 문장이 서는지를 잰다. 계획 자체는 `plan.test.ts`·
// `runtime.test.ts`가 잰다.
// =============================================================================

const state = vi.hoisted(() => ({
  narrow: false,
  rowOpen: true,
  animatedOpen: true,
  clearCrashGuard: vi.fn(),
  plan: null as unknown,
  store: null as unknown as { subscribe(l: () => void): () => void; getView(): unknown },
}));

vi.mock("@/design/wallpaper/animatedFlag", () => ({
  get ANIMATED_WALLPAPER_OPEN() { return state.animatedOpen; },
}));

vi.mock("@/design/wallpaper/conversationRow", () => ({
  get WALLPAPER_BEHIND_CONVERSATION_ROW_OPEN() { return state.rowOpen; },
}));

vi.mock("@/design/wallpaper/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/design/wallpaper/runtime")>(),
  useWallpaperPlan: () => state.plan,
  useNarrowWindow: () => state.narrow,
  wallpaperRuntime: () => ({ clearCrashGuard: state.clearCrashGuard }),
}));

vi.mock("@/design/wallpaper/store", async () => {
  const actual = await vi.importActual<typeof import("@/design/wallpaper/store")>("@/design/wallpaper/store");
  return {
    ...actual,
    wallpaperStore: () => state.store,
    usePhotoView: () => useSyncExternalStore(state.store.subscribe, state.store.getView, state.store.getView),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

class MemoryPhotos implements PhotoStore {
  record: StoredPhoto | null = null;
  async read() {
    return this.record;
  }
  async write(photo: StoredPhoto) {
    this.record = photo;
  }
  async clear() {
    this.record = null;
  }
}

interface Fake {
  photos: MemoryPhotos;
  decode: "ok" | "null" | "hang";
  release(): void;
}
let fake: Fake;

const fileBytes = new WeakMap<File, Uint8Array>();

function makeTestFile(bytes: Uint8Array, name: string, type: string): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy], name, { type });
  fileBytes.set(file, copy);
  return file;
}

function newStore(): Fake {
  const photos = new MemoryPhotos();
  const f: Fake = { photos, decode: "ok", release: () => undefined };
  let hang: Promise<void> | null = null;
  const ports: PhotoPorts<File, string, string> = {
    async decode() {
      if (f.decode === "hang") {
        hang = new Promise<void>((resolve) => {
          f.release = resolve;
        });
        await hang;
      }
      return f.decode === "null" ? null : { handle: "bitmap", width: 3000, height: 2000 };
    },
    async encode(_h, { longSide }) {
      return { bytes: `jpeg-${longSide}`, size: 200_000, width: longSide, height: Math.round(longSide * 0.66) };
    },
    release() {},
    now: () => 1_800_000_000_000,
  };
  state.store = createWallpaperStore<File, string, string>({
    photos,
    ports,
    bytesOf: async (blob) => new Uint8Array(blob.length).buffer,
    dataUrlOf: async (blob) => `data:image/jpeg;base64,${blob.replace(/\W/g, "")}`,
    dataUrlOfBytes: async (buffer, mime = "image/jpeg") => `data:${mime};base64,stored${buffer.byteLength}`,
    sourceBytesOf: async (file) => fileBytes.get(file) ?? new Uint8Array(0),
    animatedOpen: () => state.animatedOpen,
    appearance: { get: getAppearance, update: updateAppearance },
  });
  return f;
}

function planOf(options: {
  ref?: WallpaperRef;
  verdict?: WallpaperVerdict | null;
  reason?: WallpaperOffReason | null;
  live?: boolean;
  hasBand?: boolean;
  isAnimatedPhoto?: boolean;
  motion?: WallpaperMotionDecision;
  reduceMotion?: boolean;
  lowPower?: boolean;
  crashGuardTripped?: boolean;
  animateWallpaper?: boolean;
  paint?: WallpaperPlan["paint"];
  stillPaint?: WallpaperPlan["stillPaint"];
} = {}): WallpaperPlan {
  const treatment = options.verdict === null ? null : { ...wallpaperTreatment(wallpaperTokensOf(THEMES.dawnsky.light), "light"), verdict: options.verdict ?? "ok" };
  return {
    ref: options.ref,
    mode: "light",
    resolved: options.verdict !== null,
    treatment,
    paneTreatment: treatment,
    paneLockedOnMac: false,
    behindConversation: options.live === true && options.ref?.behindConversation === true,
    hasBand: options.hasBand ?? false,
    decision: { live: options.live ?? false, reason: options.reason ?? null },
    vars: {},
    paint: options.paint ?? null,
    stillPaint: options.stillPaint ?? options.paint ?? null,
    isAnimatedPhoto: options.isAnimatedPhoto ?? false,
    motion: options.motion ?? { play: false, stopReason: null },
    animateWallpaper: options.animateWallpaper ?? true,
    reduceMotion: options.reduceMotion ?? false,
    lowPower: options.lowPower ?? false,
    crashGuardTripped: options.crashGuardTripped ?? false,
  };
}

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});

beforeEach(() => {
  localStorage.clear();
  reloadAppearanceForTest();
  fake = newStore();
  state.plan = planOf();
  state.narrow = false;
  state.rowOpen = true;
  state.animatedOpen = true;
  state.clearCrashGuard.mockReset();
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
  localStorage.clear();
  reloadAppearanceForTest();
});

function mount(tree: ReactElement, locale: AppLocale | null = korean): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(locale ? <LocaleProvider locale={locale}>{tree}</LocaleProvider> : tree);
  });
  return host;
}

const q = (host: HTMLElement, testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const radio = (host: HTMLElement, testId: string) => q(host, testId) as HTMLInputElement;
/** 알림 영역의 문장. 영역은 늘 DOM에 있고(보조기기가 읽도록) 말할 것이 없으면 빈 문자열이다. */
const statusText = (host: HTMLElement) => q(host, "wallpaper-status")?.textContent ?? null;
/** 「기본으로」는 늘 그려지고(처음 고르는 순간 칩이 밀리지 않게), 고른 것이 없으면 잠긴다. */
const resetButton = (host: HTMLElement) => q(host, "wallpaper-reset") as HTMLButtonElement;
const stored = () =>
  JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "null") as {
    wallpaper?: WallpaperRef;
    animateWallpaper?: boolean;
  } | null;

function pick(host: HTMLElement, testId: string) {
  const input = radio(host, testId);
  expect(input, testId).not.toBeNull();
  act(() => {
    input.click();
  });
}

async function chooseFile(host: HTMLElement, file: File) {
  const input = q(host, "wallpaper-file-input") as HTMLInputElement;
  await act(async () => {
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const jpeg = () => makeTestFile(new Uint8Array(1000), "photo.jpg", "image/jpeg");

describe("열린 상태의 구성 (슬롯 시험이 면제하는 자리를 이 시험이 맡는다)", () => {
  function solidPlan(behindConversation: boolean, macDesktop = false) {
    const { light, dark } = THEMES.dawnsky;
    return planWallpaper({
      ref: { kind: "solid", id: "sky", behindConversation: behindConversation || undefined },
      mode: "light",
      dom: {
        byMode: { light: wallpaperTokensOf(light), dark: wallpaperTokensOf(dark) },
        pane: [light.color.surface, dark.canvas[1]],
        hasBand: false,
      },
      reduceTransparency: false, increaseContrast: false, photo: { status: "none" }, macDesktop,
    });
  }

  it("닫힌 빌드에서는 저장된 선택이 있어도 대화 뒤 배경 줄과 대화의 그림이 없다", () => {
    state.rowOpen = false;
    const plan = solidPlan(true);
    updateAppearance({ wallpaper: plan.ref });
    state.plan = plan;
    const host = mount(<><WallpaperRow /><main><ConversationWallpaper /></main></>);
    expect(q(host, "conversation-backdrop-row")).toBeNull();
    expect(host.querySelectorAll("main .wallpaper-surface")).toHaveLength(0);
    expect(plan.vars["--conversation-scrim"]).toBeUndefined();
    expect(stored()?.wallpaper?.behindConversation).toBe(true);
  });

  it.each([
    { enabled: true, narrow: false, locked: false, visible: true },
    { enabled: false, narrow: false, locked: false, visible: false },
    { enabled: true, narrow: true, locked: false, visible: false },
    { enabled: true, narrow: false, locked: true, visible: false },
  ])("색상 미리보기와 대화 판은 같은 면을 쓴다 ($enabled, $narrow, $locked)", ({ enabled, narrow, locked, visible }) => {
    state.narrow = narrow;
    state.plan = solidPlan(enabled, locked);
    const host = mount(<><ThemeCard /><main><ConversationWallpaper /></main></>);
    const preview = q(host, "theme-preview")!;
    const picture = preview.querySelector(".wallpaper-surface");
    const conversation = host.querySelector("main .wallpaper-surface");
    expect(Boolean(picture)).toBe(visible);
    expect(Boolean(conversation)).toBe(visible);
    if (visible) {
      expect(picture?.getAttribute("data-scrim")).toBe("pane");
      expect(picture?.getAttribute("style")).toBe(conversation?.getAttribute("style"));
    } else {
      expect(preview.querySelector("[data-preview-mode]")).not.toBeNull();
    }
  });

  it("저장한 사진에서 방향키는 선택을 유지하고 초점만 옮긴다", async () => {
    const host = mount(createElement(WallpaperRow));
    await chooseFile(host, jpeg());
    const photo = radio(host, "wallpaper-photo");
    photo.focus();
    const bytes = fake.photos.record;
    expect(bytes).not.toBeNull();
    for (const [key, destination] of [
      ["ArrowRight", "wallpaper-none"], ["ArrowLeft", "wallpaper-photo"],
      ["ArrowUp", "wallpaper-preset-jinju"], ["ArrowDown", "wallpaper-photo"],
    ]) {
      const arrow = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(arrow);
      expect(arrow.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(radio(host, destination));
      expect(photo.checked).toBe(true);
      expect(fake.photos.record).toBe(bytes);
    }
  });

  it.each(["pane", "mac"] as const)("창 배경을 쓸 수 있어도 %s 제한이면 대화 스위치가 잠긴다", (lock) => {
    const ref = { kind: "preset" as const, id: "bam", behindConversation: true as const };
    updateAppearance({ wallpaper: ref });
    const plan = planOf({ live: true, ref });
    state.plan = {
      ...plan,
      behindConversation: false,
      paneLockedOnMac: lock === "mac",
      paneTreatment: lock === "pane" ? { ...plan.paneTreatment!, verdict: "unavailable" } : plan.paneTreatment,
    };
    const host = mount(createElement(WallpaperRow), null);
    const toggle = q(host, "conversation-backdrop-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("#behind-hint")?.textContent).toContain(lock === "mac" ? "Mac" : "behind the sidebar");
    expect(stored()?.wallpaper).toEqual(ref);
  });

  it("스위치를 누르면 선택한 참조에만 대화 뒤 배치가 저장되고 다시 끄면 기본값으로 돌아간다", () => {
    const ref = { kind: "preset" as const, id: "bam" };
    updateAppearance({ wallpaper: ref });
    state.plan = planOf({ live: true, ref });
    const host = mount(createElement(WallpaperRow));
    pick(host, "conversation-backdrop-toggle");
    expect(stored()?.wallpaper).toEqual({ ...ref, behindConversation: true });
    state.plan = planOf({ live: true, ref: stored()!.wallpaper });
    act(() => mountedRoot!.render(createElement(WallpaperRow)));
    pick(host, "conversation-backdrop-toggle");
    expect(stored()?.wallpaper).toEqual(ref);
  });

  it("이 행은 열려 있다", () => {
    expect(WALLPAPER_ROW_OPEN).toBe(true);
  });

  it("카드 「배경」은 빈 껍데기가 아니다: 제목과 배경화면 행이 그려지고 사이드바 색 행(AP-5)은 아직 비어 있다", () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <BackdropCard />
      </LocaleProvider>
    );
    expect(host.querySelector("h2")?.textContent).toBe("배경");
    expect(q(host, "wallpaper-row")).not.toBeNull();
    expect(q(host, "wallpaper-choices")).not.toBeNull();
    // AP-5의 행은 닫혀 있는 동안 아무것도 그리지 않고, 열리면(#6186) 함께 그려진다.
    if (SIDEBAR_COLOR_ROW_OPEN) {
      expect(q(host, SIDEBAR_COLOR_ROW_TEST_ID)).not.toBeNull();
      expect(host.textContent).toContain("사이드바 색");
    } else {
      expect(host.textContent).not.toContain("사이드바 색");
    }
  });

  it("고를 수 있는 것: 없음 하나, 단색 여덟, 기본 제공 여섯이 한 라디오 묶음이고 사진 · 움직이는 그림 단추가 있다", () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(1 + SOLID_IDS.length + PRESET_IDS.length);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.filter((r) => r.checked).map((r) => r.dataset.testid)).toEqual(["wallpaper-none"]);
    expect(host.textContent).toContain("내 사진 · 움직이는 그림");
    expect(q(host, "wallpaper-pick-photo")?.textContent).toContain("사진 · 움직이는 그림 고르기");
    expect(host.textContent).toContain("움직이는 GIF · WebP를 받아요. 이 기기에만 저장되고 서버로는 올라가지 않아요.");
    expect(resetButton(host).disabled).toBe(true);
  });

  it("「기본」은 단색이 아니다: 단색 묶음 머리글 아래가 아니라 자기 줄에 서고, 폰처럼 설명 한 줄이 곁에 있다 (패리티)", () => {
    const host = mount(createElement(WallpaperRow));
    const none = q(host, "wallpaper-none") as HTMLElement;
    const solidGroup = [...host.querySelectorAll("p")].find((p) => p.textContent === WALLPAPER_COPY.solid)?.parentElement;
    expect(solidGroup, "단색 묶음").toBeTruthy();
    expect(solidGroup?.contains(none), "「기본」이 단색 묶음 안에 있지 않다").toBe(false);
    expect(none.closest("label")?.textContent).toContain(WALLPAPER_COPY.none);
    expect(WALLPAPER_COPY.none).toBe("기본");
    expect(host.textContent).toContain(WALLPAPER_COPY.noneDetail);
    // 선택 순서: 기본 → 단색 → 기본 제공.
    const order = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((r) => r.dataset.testid?.replace(/-.*$/, "") + ":" + (r.dataset.testid ?? "").split("-")[1]);
    expect(order[0]).toBe("wallpaper:none");
    expect(order[1]).toBe("wallpaper:solid");
  });

  it("모든 선택은 이름이 있고 보조기술이 읽는다", () => {
    const host = mount(createElement(WallpaperRow));
    for (const input of host.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
      expect(input.getAttribute("aria-label"), input.dataset.testid).toBeTruthy();
    }
    const fieldset = q(host, "wallpaper-choice") as HTMLFieldSetElement;
    expect(fieldset.tagName).toBe("FIELDSET");
    expect(fieldset.querySelector("legend")?.textContent).toBe(WALLPAPER_COPY.label);
    // 파일 입력은 화면에서 숨겨져 있고 탭 순서에 없다(단추가 그 자리다).
    const file = q(host, "wallpaper-file-input") as HTMLInputElement;
    expect(file.getAttribute("aria-hidden")).toBe("true");
    expect(file.tabIndex).toBe(-1);
    expect(file.accept).toBe("image/*");
  });
});

describe("단색·기본 제공을 고른다", () => {
  it("단색: 레코드에 참조가 저장되고 루트에 종류가 찍히고 「기본으로」가 생긴다", () => {
    const host = mount(createElement(WallpaperRow));
    pick(host, "wallpaper-solid-slate");
    expect(stored()?.wallpaper).toEqual({ kind: "solid", id: "slate" });
    expect(document.documentElement.getAttribute("data-wallpaper")).toBe("solid");
    expect(radio(host, "wallpaper-solid-slate").checked).toBe(true);
    expect(radio(host, "wallpaper-none").checked).toBe(false);
    expect(q(host, "wallpaper-reset")?.textContent).toBe("기본으로");
  });

  it("기본 제공으로 바꾸면 선택이 옮겨 간다", () => {
    const host = mount(createElement(WallpaperRow));
    pick(host, "wallpaper-solid-rose");
    pick(host, "wallpaper-preset-bam");
    expect(stored()?.wallpaper).toEqual({ kind: "preset", id: "bam" });
    expect(radio(host, "wallpaper-preset-bam").checked).toBe(true);
    expect(radio(host, "wallpaper-solid-rose").checked).toBe(false);
    expect(document.documentElement.getAttribute("data-wallpaper")).toBe("preset");
  });

  it("「기본으로」는 선택을 지우고 기본으로 돌아가며 단추는 잠긴다", () => {
    const host = mount(createElement(WallpaperRow));
    pick(host, "wallpaper-preset-bam");
    act(() => {
      q(host, "wallpaper-reset")?.click();
    });
    expect(stored()?.wallpaper).toBeUndefined();
    expect(radio(host, "wallpaper-none").checked).toBe(true);
    expect(document.documentElement.hasAttribute("data-wallpaper")).toBe(false);
    expect(resetButton(host).disabled, "돌아오면 단추는 잠긴다(사라지지 않는다)").toBe(true);
  });

  it("「없음」을 누르면 선택이 풀린다", () => {
    const host = mount(createElement(WallpaperRow));
    pick(host, "wallpaper-solid-sage");
    pick(host, "wallpaper-none");
    expect(stored()?.wallpaper).toBeUndefined();
  });

  it("모르는 id가 저장돼 있어도 「없음」으로 그려진다 (화면을 잠그지 않는다)", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, scheme: "system", theme: "dawnsky", signal: null, density: "comfortable", wallpaper: { kind: "solid", id: "future-color" } }));
    reloadAppearanceForTest();
    const host = mount(createElement(WallpaperRow));
    expect(radio(host, "wallpaper-none").checked).toBe(true);
    expect(resetButton(host).disabled).toBe(true);
  });
});

describe("내 사진", () => {
  it("고르면 저장되고 사진 칩과 「다른 사진 · 움직이는 그림 고르기」와 지워진다는 안내가 선다", async () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    await chooseFile(host, jpeg());
    expect(stored()?.wallpaper).toEqual({ kind: "image", width: 2560, height: 1690, rev: 1_800_000_000_000 });
    expect(fake.photos.record?.rev).toBe(1_800_000_000_000);
    expect(radio(host, "wallpaper-photo").checked).toBe(true);
    expect(q(host, "wallpaper-pick-photo")?.textContent).toContain("다른 사진 · 움직이는 그림 고르기");
    expect(host.textContent).toContain("다른 배경을 고르면 이 기기에 저장한 그림은 지워져요.");
    expect(q(host, "wallpaper-motion-badge")).toBeNull();
    expect(statusText(host)).toBe("");
  });

  it("같은 사진을 다시 골라도 변경 이벤트가 오도록 입력을 비운다", async () => {
    const host = mount(createElement(WallpaperRow));
    const input = q(host, "wallpaper-file-input") as HTMLInputElement;
    const spy = vi.fn();
    Object.defineProperty(input, "value", { get: () => "x", set: spy, configurable: true });
    await chooseFile(host, jpeg());
    expect(spy).toHaveBeenCalledWith("");
  });

  it("줄이는 동안에는 단추가 잠기고 상태를 말한다 (진행 낱말 없이)", async () => {
    fake.decode = "hang";
    const host = mount(createElement(WallpaperRow));
    const input = q(host, "wallpaper-file-input") as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, "files", { value: [jpeg()], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const button = q(host, "wallpaper-pick-photo") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.textContent).toContain(WALLPAPER_COPY.busyPhoto);
    await act(async () => {
      fake.release();
    });
    expect((q(host, "wallpaper-pick-photo") as HTMLButtonElement).disabled).toBe(false);
  });

  it("읽지 못한 사진: 이유를 한 줄로 말하고 앞의 선택은 그대로다", async () => {
    fake.decode = "null";
    const host = mount(createElement(WallpaperRow));
    pick(host, "wallpaper-solid-slate");
    await chooseFile(host, jpeg());
    expect(q(host, "wallpaper-status")?.textContent).toBe(IMPORT_FAILURE_COPY.unreadable);
    expect(q(host, "wallpaper-status")?.getAttribute("role")).toBe("status");
    expect(stored()?.wallpaper).toEqual({ kind: "solid", id: "slate" });
  });

  it("다음 선택은 오류 문장을 지운다", async () => {
    fake.decode = "null";
    const host = mount(createElement(WallpaperRow));
    await chooseFile(host, jpeg());
    expect(statusText(host)).not.toBe("");
    pick(host, "wallpaper-preset-bam");
    expect(statusText(host)).toBe("");
  });

  it("파일 선택을 취소하면(파일 없음) 아무 일도 없다", async () => {
    const host = mount(createElement(WallpaperRow));
    const input = q(host, "wallpaper-file-input") as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, "files", { value: [], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(stored()?.wallpaper).toBeUndefined();
    expect(statusText(host)).toBe("");
  });

  it("사진 선택에서 단색으로 바꾸면 사진 칩과 안내가 사라지고 저장된 사진이 지워진다", async () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    await chooseFile(host, jpeg());
    expect(fake.photos.record).not.toBeNull();
    pick(host, "wallpaper-solid-slate");
    await act(async () => undefined);
    expect(q(host, "wallpaper-photo")).toBeNull();
    expect(host.textContent).not.toContain("다른 배경을 고르면 이 기기에 저장한 그림은 지워져요.");
    expect(fake.photos.record).toBeNull();
  });
});

// ---- 움직이는 배경 UI · 거절 · 스위치 · 빠져나갈 길 (#6628) -----------------------

function makeGifFile(options: { width?: number; height?: number; frameCount?: number; delayCs?: number } = {}, name = "loop.gif"): File {
  const w = options.width ?? 64;
  const h = options.height ?? 48;
  const frameCount = options.frameCount ?? 2;
  const delayCs = options.delayCs ?? 5;
  const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  const u16 = (n: number) => [n & 0xff, (n >>> 8) & 0xff];
  const parts: number[][] = [
    [...asc("GIF89a"), ...u16(w), ...u16(h), 0x80, 0x00, 0x00],
    [0, 0, 0, 255, 255, 255],
    [0x21, 0xff, 0x0b, ...asc("NETSCAPE2.0"), 0x03, 0x01, 0x00, 0x00, 0x00],
  ];
  for (let i = 0; i < frameCount; i += 1) {
    parts.push([0x21, 0xf9, 0x04, 0x00, ...u16(delayCs), 0x00, 0x00]);
    parts.push([0x2c, 0, 0, 0, 0, ...u16(Math.min(w, 8)), ...u16(Math.min(h, 8)), 0x00, 0x02, 0x02, 0x44, 0x01, 0x00]);
  }
  parts.push([0x3b]);
  const bytes = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return makeTestFile(bytes, name, "image/gif");
}

describe("움직이는 배경 카드 · 스위치 · 거절 · 빠져나갈 길 · 대화 뒤 멈춤 (#6628)", () => {
  it("움직이는 그림을 올리면 타일 오른쪽 아래에 움직임 표식(낭독 이름 포함)이 서고, 공용 설정 줄 · 스위치로 배경 움직이기를 켜고 끈다", async () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    await chooseFile(host, makeGifFile());
    expect(fake.photos.record?.animated?.format).toBe("gif");

    const badge = q(host, "wallpaper-motion-badge");
    expect(badge).not.toBeNull();
    expect(badge?.className).toContain("wallpaper-chip-motion");
    expect(badge?.getAttribute("role")).toBe("img");
    expect(badge?.getAttribute("aria-label")).toBe("움직이는 그림");
    expect(badge?.querySelector("svg")).not.toBeNull();

    const row = q(host, "wallpaper-motion-row");
    expect(row?.className).toContain("settings-row");
    expect(row?.textContent).toContain("배경 움직이기");
    expect(row?.textContent).toContain("끄면 멈춘 첫 장으로 깔려요. 시스템의 「동작 줄이기」나 저전력 모드에서는 늘 멈춰요.");

    const toggle = q(host, "wallpaper-motion-toggle") as HTMLButtonElement;
    expect(toggle.getAttribute("role")).toBe("switch");
    expect(toggle.className).toContain("switch-track");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.disabled).toBe(false);

    // 끄기 → 저장 반영, 고른 배경은 그대로 유지
    act(() => toggle.click());
    expect(stored()?.animateWallpaper).toBe(false);
    expect(stored()?.wallpaper?.kind).toBe("image");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    // 다시 켜기
    act(() => toggle.click());
    expect(stored()?.animateWallpaper).toBeUndefined();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("시스템 「동작 줄이기」에서는 사용자 값(켜짐)을 유지한 채 스위치가 흐려지고(disabled:opacity-50) 까닭 한 줄이 선다", () => {
    state.plan = planOf({ reduceMotion: true });
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    const toggle = q(host, "wallpaper-motion-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.className).toContain("disabled:opacity-50");
    // 사용자가 켜 둔 값(기본 true)이 흐린 채 그대로 읽힌다(#6635).
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    const reason = q(host, "wallpaper-motion-reason");
    expect(reason?.textContent).toContain("동작 줄이기");

    // 반대로 사용자가 꺼 둔 상태면 꺼진 채 흐려진다.
    act(() => {
      updateAppearance({ animateWallpaper: false });
    });
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("영어 화면(en-US)에서는 배경 카드의 옛 문구·단색/기본 제공 이름·낭독 이름에 한글이 0자 남는다", () => {
    const host = mount(<WallpaperRow />, null);
    const visibleText = host.textContent ?? "";
    expect(visibleText).not.toMatch(/[가-힣]/);
    expect(visibleText).toContain("Wallpaper");
    expect(visibleText).toContain("Reset to default");
    expect(visibleText).toContain("Solid colors");
    expect(visibleText).toContain("Slate");
    expect(visibleText).toContain("Built-in");
    expect(visibleText).toContain("Dawn");
    const ariaLabels = Array.from(host.querySelectorAll("[aria-label]")).map(
      (el) => el.getAttribute("aria-label") ?? ""
    );
    expect(ariaLabels.length).toBeGreaterThan(0);
    for (const label of ariaLabels) {
      expect(label, `aria-label should not contain Hangul: ${label}`).not.toMatch(/[가-힣]/);
    }
  });

  it("빠져나갈 길: 표시가 남은 채 시작하면 배경 줄에 까닭 1줄과 「움직임 끄기」 1개가 서고 누르면 꺼진다", () => {
    state.plan = planOf({ crashGuardTripped: true });
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    expect(q(host, "wallpaper-crash-guard-reason")?.textContent).toContain("지난번에 움직이는 배경을 그리다 멈춰서");
    const button = q(host, "wallpaper-crash-guard-turn-off") as HTMLButtonElement;
    expect(button?.textContent).toBe("움직임 끄기");
    act(() => button.click());
    expect(stored()?.animateWallpaper).toBe(false);
    expect(state.clearCrashGuard).toHaveBeenCalledTimes(1);
  });

  it("닫힌 둘 밖 파일(MP4 · APNG · SVG)은 거절이고 저장소 변화 0이며 「멈춘 사진으로 쓰기」가 서지 않는다", async () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const mp4 = makeTestFile(Uint8Array.from([0, 0, 0, 24, ...asc("ftypmp42"), 0, 0, 0, 0, ...asc("mp42isom")]), "clip.mp4", "video/mp4");
    await chooseFile(host, mp4);
    expect(fake.photos.record).toBeNull();
    expect(q(host, "wallpaper-status")?.textContent).toBe(korean.service.formatMessage(UNSUPPORTED_WALLPAPER_COPY_KEY));
    expect(q(host, "wallpaper-use-as-still")).toBeNull();
  });

  it("상한 초과 움직이는 GIF는 저장 전에 거절되고 까닭 1줄과 「멈춘 사진으로 쓰기」가 서며, 누르면 멈춘 사진으로 저장된다", async () => {
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    await chooseFile(host, makeGifFile({ width: 1921, height: 100 }));
    expect(fake.photos.record).toBeNull();
    expect(q(host, "wallpaper-status")?.textContent).toBe(
      korean.service.formatMessage(ANIMATED_WALLPAPER_REJECTION_COPY_KEYS["dimensions-too-large"])
    );
    const stillBtn = q(host, "wallpaper-use-as-still") as HTMLButtonElement;
    expect(stillBtn).not.toBeNull();
    expect(stillBtn.textContent).toBe("멈춘 사진으로 쓰기");

    await act(async () => {
      stillBtn.click();
    });
    expect(fake.photos.record).not.toBeNull();
    expect(fake.photos.record?.type).toBe("image/jpeg");
    expect(fake.photos.record?.animated).toBeUndefined();
    expect(q(host, "wallpaper-use-as-still")).toBeNull();
  });

  it("대화 뒤에도 깔기를 켠 대화 판과 미리보기의 대화 판은 항상 멈춘 첫 장만 그린다(원본 요소 0)", () => {
    const ref: WallpaperRef = { kind: "image", width: 64, height: 48, rev: 5, behindConversation: true };
    updateAppearance({ wallpaper: ref });
    const animPaint = { backgroundColor: "", backgroundImage: 'url("data:image/gif;base64,ANIM")', key: "image-anim:5", animated: true };
    const stillPaint = { backgroundColor: "", backgroundImage: 'url("data:image/jpeg;base64,STILL")', key: "image:5" };
    state.plan = planOf({
      ref,
      live: true,
      isAnimatedPhoto: true,
      motion: { play: true, stopReason: null },
      paint: animPaint,
      stillPaint,
    });
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
        <main>
          <ConversationWallpaper />
        </main>
      </LocaleProvider>
    );
    // 실제 대화 판 뒤: 멈춘 첫 장 1 · 원본 0
    const conv = host.querySelector<HTMLElement>("main .wallpaper-surface");
    expect(conv?.getAttribute("data-wallpaper-frame")).toBe("still");
    expect(conv?.style.backgroundImage).toContain("data:image/jpeg");
    expect(conv?.style.backgroundImage).not.toContain("data:image/gif");

    // 「지금 이렇게 보여요」 미리보기: 바깥 셸은 움직이는 원본, 안쪽 대화 판은 멈춘 첫 장
    const preview = q(host, "wallpaper-preview-row")!;
    const canvasSurface = preview.querySelector<HTMLElement>('.wallpaper-surface[data-scrim="canvas"]');
    const paneSurface = preview.querySelector<HTMLElement>('.wallpaper-surface[data-scrim="pane"]');
    expect(canvasSurface?.getAttribute("data-wallpaper-frame")).toBe("animated");
    expect(canvasSurface?.style.backgroundImage).toContain("data:image/gif");
    expect(paneSurface?.getAttribute("data-wallpaper-frame")).toBe("still");
    expect(paneSurface?.style.backgroundImage).toContain("data:image/jpeg");
  });

  it("끄는 상수를 닫으면 배경 움직이기 줄이 숨고 움직이는 파일도 멈춘 한 장으로 저장된다", async () => {
    state.animatedOpen = false;
    const host = mount(
      <LocaleProvider locale={korean}>
        <WallpaperRow />
      </LocaleProvider>
    );
    expect(q(host, "wallpaper-motion-row")).toBeNull();
    await chooseFile(host, makeGifFile());
    expect(fake.photos.record?.type).toBe("image/jpeg");
    expect(fake.photos.record?.animated).toBeUndefined();
  });
});

describe("지금 배경이 왜 안 보이는지 한 줄로 말한다", () => {
  const solid: WallpaperRef = { kind: "solid", id: "slate" };

  function withChosen(plan: WallpaperPlan): HTMLElement {
    updateAppearance({ wallpaper: solid });
    state.plan = plan;
    return mount(createElement(WallpaperRow));
  }

  it.each<[WallpaperOffReason]>([["reduce-transparency"], ["increase-contrast"], ["unresolved"], ["no-photo"]])("꺼진 이유 %s는 그 문장이다", (reason) => {
    const host = withChosen(planOf({ ref: solid, reason, live: false, verdict: reason === "unresolved" ? null : "ok" }));
    expect(q(host, "wallpaper-status")?.textContent).toBe(WALLPAPER_OFF_COPY[reason]);
    // 선택은 지우지 않는다.
    expect(radio(host, "wallpaper-solid-slate").checked).toBe(true);
    expect(q(host, "wallpaper-reset")).not.toBeNull();
  });

  it("이 테마에서 쓸 수 없으면 선택지가 잠기고 이유를 말한다 (「기본으로」는 계속 누를 수 있다)", () => {
    const host = withChosen(planOf({ ref: solid, verdict: "unavailable", reason: "unavailable", live: false }));
    expect((q(host, "wallpaper-choice") as HTMLFieldSetElement).disabled).toBe(true);
    const status = q(host, "wallpaper-status")!;
    expect(status.textContent).toBe(WALLPAPER_OFF_COPY.unavailable);
    expect(q(host, "conversation-backdrop-toggle")?.getAttribute("aria-describedby")).toBe(status.id);
    const reset = q(host, "wallpaper-reset") as HTMLButtonElement;
    expect(reset.disabled).toBe(false);
  });

  it("고른 것이 없어도 못 쓰는 테마면 미리 막고 이유를 말한다", () => {
    state.plan = planOf({ verdict: "unavailable" });
    const host = mount(createElement(WallpaperRow));
    expect((q(host, "wallpaper-choice") as HTMLFieldSetElement).disabled).toBe(true);
    expect(q(host, "wallpaper-status")?.textContent).toBe(WALLPAPER_OFF_COPY.unavailable);
  });

  it("쓸 수는 있지만 범위가 좁은 테마는 흐림 힌트를 보이고 선택지는 열려 있다", () => {
    state.plan = planOf({ verdict: "blurry" });
    const host = mount(createElement(WallpaperRow));
    expect((q(host, "wallpaper-choice") as HTMLFieldSetElement).disabled).toBe(false);
    expect(q(host, "wallpaper-status")?.textContent).toBe(WALLPAPER_BLURRY_COPY);
  });

  it("띠가 있는 테마에서 깔려 있으면 사진이 가장자리에만 보인다고 말한다 (깔려 있지 않으면 말하지 않는다)", () => {
    const live = withChosen(planOf({ ref: solid, live: true, hasBand: true }));
    expect(q(live, "wallpaper-status")?.textContent).toBe(WALLPAPER_BAND_COPY);
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    state.plan = planOf({ ref: solid, live: false, hasBand: true });
    const off = mount(createElement(WallpaperRow));
    expect(statusText(off)).toBe("");
  });

  it("창이 좁으면(폰 폭) 고른 배경이 보이지 않는다고 말한다: 아무것도 고르지 않았으면 말하지 않고, 선택지는 열려 있고 선택은 저장된다", () => {
    state.narrow = true;
    const host = mount(createElement(WallpaperRow));
    // 고른 것이 없으면 안 보이는 것이 정상이다(design-review L-2: 「지금은 배경화면이 보이지 않아요」가 뜨던 자리).
    expect(statusText(host)).toBe("");
    expect((q(host, "wallpaper-choice") as HTMLFieldSetElement).disabled).toBe(false);
    pick(host, "wallpaper-solid-slate");
    expect(stored()?.wallpaper).toEqual({ kind: "solid", id: "slate" });
    expect(q(host, "wallpaper-status")?.textContent).toBe(WALLPAPER_NARROW_COPY);
    expect(WALLPAPER_NARROW_COPY).not.toContain("넓히");
  });

  it("창 폭과 무관하게 참인 이유가 좁은 창 문장보다 먼저다: 좁은 창에서도 대비 높이기·테마 불가를 말한다 (창을 넓혀도 안 보이는데 「넓은 창에서는 보여요」라고 하지 않는다)", () => {
    state.narrow = true;
    // 고른 것이 있어야 좁은 창 문장이 후보가 된다(고르지 않았으면 안 보이는 것이 정상이다). 그 상태에서 이유가 있으면 이유가 이긴다.
    updateAppearance({ wallpaper: solid });
    state.plan = planOf({ ref: solid, live: false, reason: "increase-contrast" });
    const contrast = mount(createElement(WallpaperRow));
    expect(statusText(contrast)).toBe(WALLPAPER_OFF_COPY["increase-contrast"]);
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    state.plan = planOf({ ref: solid, live: false, verdict: "unavailable" });
    const unusable = mount(createElement(WallpaperRow));
    expect(statusText(unusable)).toBe(WALLPAPER_OFF_COPY.unavailable);
    // 이유가 없을 때만 좁은 창 문장이다.
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    state.plan = planOf({ ref: solid, live: true });
    const plain = mount(createElement(WallpaperRow));
    expect(statusText(plain)).toBe(WALLPAPER_NARROW_COPY);
  });

  it("폰 폭에서 자기 줄을 갖는 단추 둘(「기본으로」·「사진 고르기」)은 44px 하한을 단다 (sm은 조밀한 컨트롤이라 tap-target을 직접 단다)", () => {
    const host = mount(createElement(WallpaperRow));
    for (const id of ["wallpaper-reset", "wallpaper-pick-photo"]) {
      expect(q(host, id)?.className, id).toContain("tap-target");
    }
  });

  it("말할 것이 없으면 문장이 없다", () => {
    const host = mount(createElement(WallpaperRow));
    expect(statusText(host)).toBe("");
  });

  it("알림 영역은 말할 것이 없을 때도 DOM에 있고 자리를 차지하지 않는다 (없던 영역이 내용과 함께 생기면 보조기기가 읽지 않는 일이 잦다)", () => {
    const host = mount(createElement(WallpaperRow));
    const region = q(host, "wallpaper-status");
    expect(region).not.toBeNull();
    expect(region?.getAttribute("role")).toBe("status");
    expect(region?.childNodes.length).toBe(0);
    expect(region?.className).toContain("empty:hidden");
  });

  it("저장한 사진을 찾지 못했다는 사실은 선택이 거둬진 뒤에도 한 번 말한다", async () => {
    // 참조는 사진인데 저장소에 바이트가 없다: 스토어가 참조를 거두고 status를 missing으로 남긴다.
    updateAppearance({ wallpaper: { kind: "image", width: 10, height: 8, rev: 5 } });
    const host = mount(createElement(WallpaperRow));
    await act(async () => {
      await (state.store as unknown as { ensureLoaded(): Promise<void> }).ensureLoaded();
    });
    expect(getAppearance().wallpaper).toBeUndefined();
    expect(q(host, "wallpaper-status")?.textContent).toBe(WALLPAPER_OFF_COPY["no-photo"]);
  });
});
